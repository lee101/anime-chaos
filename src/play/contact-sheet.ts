import { rayBox } from '../core/damage'
import {
  clamp, copy, distance, distanceSq, dot, length, lerp3, quat, rotate, saturate, scale, set, smoothstep, sub,
  transformPoint, v3,
} from '../core/math'
import type { V3 } from '../core/math'
import type { Assignment, Review } from '../core/reportage'
import { Bone } from '../core/rig'
import { type Batch, INSTANCE_WORDS, renderView, Shape } from '../core/scene'
import { RayHit, TERRAIN_ID, waterLevel } from '../core/world'
import type { DamageEvent, DamageReceiver, Titan } from '../core/world'
import type { FrontView } from '../sim/pressure-lock'
import { foregroundCrowd } from '../sim/resident-film'
import type { Rival } from '../sim/rival'
import type { Slice } from './slice'

type Fighter = Rival['hero']
const FACE_SAMPLES = 6 // disc and jaw
const PORTRAIT = 0.06 // legible head diameter relative to the geometric mean of the print dimensions
const ACTION = 0.02 // visible span relative to the short side
const POWER = { vesper: 'Rift Beam', caldera: 'Magma Breath', nacre: 'Gravity Well' }
const STRIKE = {
  left: 'Raking blow', right: 'Raking blow', bite: 'Bite', tail: 'Tail strike',
  smash: 'Hammer blow', stomp: 'Stomp', roar: 'Roar',
}

// A contact belongs to the point where it happened, never to where the
// attacker is now. Only continuously visible actions renew their timestamp.
class Moment {
  readonly at = v3()
  tick = -Infinity
  span = 0
  strength = 0
  caption = ''
  owner?: Fighter
  target = 0
  radius = 0

  mark(tick: number, at: V3, caption: string, strength: number, span: number, owner?: Fighter,
    target = 0, radius = 4): void {
    copy(at, this.at)
    this.tick = tick
    this.span = span
    this.strength = strength
    this.caption = caption
    this.owner = owner
    this.target = target
    this.radius = radius
  }

  weight(tick: number): number {
    const age = tick - this.tick
    return age > this.span ? 0 : this.strength * (1 - 0.88 * age / Math.max(1, this.span))
  }

  snapshot() {
    if (!Number.isFinite(this.tick)) return
    return {
      tick: this.tick, until: this.tick + this.span, position: copy(this.at),
      subject: this.owner?.world.options.titan, caption: this.caption,
    }
  }
}

class Subject {
  readonly head
  readonly jaw
  readonly trunk
  readonly power = new Moment()
  readonly burn = new Moment()
  readonly landing = new Moment()
  readonly pads
  readonly titan: Titan
  face = 0
  body = 0
  size = 0
  clarity = 0
  distance = 0
  portrait = false

  get anchor(): number {
    return Math.max(this.face, this.body)
  }

  constructor(readonly actor: Fighter) {
    const { volumes } = actor.pilot
    // The largest head sphere excludes horns and the lateral shell lobes.
    const landmark = (bone: Bone) => volumes.filter(v => v.bone === bone)
      .reduce((a, b) => a.radius >= b.radius ? a : b)
    this.titan = actor.world.options.titan
    this.head = landmark(Bone.Head)
    this.jaw = landmark(Bone.Jaw).center
    this.pads = volumes.filter(v => v.bone === Bone.LeftFoot || v.bone === Bone.RightFoot ||
      v.bone === Bone.LeftToes || v.bone === Bone.RightToes ||
      (this.titan === 'caldera' && (v.bone === Bone.LeftClaw || v.bone === Bone.RightClaw)))
    this.trunk = [actor.chest, landmark(Bone.Neck).center, landmark(Bone.Spine).center,
      landmark(Bone.Pelvis).center]
  }

  action(front: FrontView): void {
    const { actor: f, power } = this
    const { hurl, pilot, world: { tick, player: p } } = f
    const { arsenal } = pilot
    const flying = hurl.flying
    const grip = arsenal.clinch
    if (f.poise.landingTick === tick)
      this.landing.mark(tick, f.poise.landing, 'Touchdown', 1, 17, f, f.id)
    if (front.active)
      power.mark(tick, front.at, 'Pressure Lock', 0.78 + 0.22 * front.pressure, 0, f, 0, front.radius)
    else if (flying)
      power.mark(tick, flying.position, 'In flight', 1, 0, f, flying.id, flying.radius)
    else if (p.launched) power.mark(tick, f.chest, 'Airborne', 1, 0, f, f.id)
    else if (hurl.active && hurl.body && (hurl.winding || hurl.load > 0.07))
      power.mark(tick, hurl.body.position, hurl.winding ? 'Windup' : 'Heave',
        0.62 + 0.32 * saturate(hurl.load), 0, f, hurl.body.id, hurl.body.radius)
    else if (grip?.active && grip.load > 0.1) power.mark(tick, grip.goal, 'Clinch', 0.92, 0, f)
    else if (p.power === 'channeling' && front.end !== tick)
      power.mark(tick, p.mouth, POWER[this.titan], 1, 0, f)
    else if (!f.poise.staggered && arsenal.active?.move === 'roar' &&
      arsenal.contactOffset >= -7 && arsenal.contactOffset <= 39)
      power.mark(tick, p.mouth, 'Roar', 1 - Math.abs(arsenal.contactOffset - 5) / 115, 0, f)
    else if (p.power === 'charging' && p.charge > 0.68)
      power.mark(tick, p.mouth, 'Charging', 0.38 + 0.34 * p.charge, 0, f, f.id, this.head.radius)
  }
}

export class ContactSheet implements DamageReceiver {
  private readonly subjects: Subject[]
  private readonly hits = Array.from({ length: 12 }, () => new Moment())
  private readonly blowback = new Moment()
  // A shower of downward transfers must not evict the blow that caused it.
  private readonly falls = Array.from({ length: 6 }, () => new Moment())
  private nextFall = 0
  private readonly impacts: Moment[]
  private nextHit = 0
  private readonly view = new Float32Array(16)
  private readonly local = v3()
  private readonly point = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0 }
  private readonly hit = new RayHit()
  private street?: Batch
  private readonly inverse = quat()
  private readonly garment = { origin: v3(), direction: v3(), range: 0 }
  private readonly low = v3()
  private readonly high = v3()
  private focal = 1
  private steady = 0
  private hint = ''
  private advice?: string
  private salience = 0
  private focus = 0
  private rank = 0
  private short = 1
  private printScale = 1
  private last?: Review & { tick: number; eventTick?: number }

  constructor(private readonly w: Slice) {
    const { hero, cpu } = w.rival!
    this.subjects = [new Subject(hero), new Subject(cpu)]
    const [a, b] = this.subjects
    this.impacts = [this.blowback, a.burn, b.burn, a.landing, b.landing, ...this.hits]
  }

  private contact(at: V3, caption: string, strength: number, span: number, owner?: Fighter,
    radius = 4, target = 0): void {
    this.hits[this.nextHit].mark(this.w.tick, at, caption, strength, span, owner, target, radius)
    this.nextHit = (this.nextHit + 1) % this.hits.length
  }

  applyDamage(e: DamageEvent): void {
    const a = this.subjects[0], b = this.subjects[1]
    const s = e.source === a.actor.id ? a : e.source === b.actor.id ? b : undefined
    const f = s?.actor
    if (e.kind === 'blast' && e.amount > 0 && e.radius >= 4) {
      const front = this.w.rival!.front
      if (front.end === this.w.tick && distanceSq(e.from, front.at) < 0.01)
        this.blowback.mark(this.w.tick, front.at, 'Blowback', 0.72 + 0.28 * front.pressure,
          13, f, 0, front.radius)
      else if (f || this.nearDuel(e.from))
        this.contact(e.from, f ? 'Rupture' : 'Explosion', 0.95, 18, f, Math.min(10, 0.45 * e.radius))
    } else if (!s && e.source !== TERRAIN_ID && e.kind === 'kinetic' && !e.to && e.direction && e.direction.y < 0 &&
      e.amount >= 90 && e.impulse > 0 && this.nearDuel(e.from)) {
      // The structure solver queues the point that arrested the falling
      // section. Check its source identity in the lens, not on every tick.
      this.falls[this.nextFall].mark(this.w.tick, e.from, 'Floor collapse', 0.9, 14, undefined,
        e.source, e.radius)
      this.nextFall = (this.nextFall + 1) % this.falls.length
    } else if (s && f && e.kind === 'kinetic') {
      // An attack button, an empty swing, ordinary foot pressure and the
      // broad radius of a neighbouring fracture aren't articulated hits.
      const patch = f.pilot.arsenal.contact(e.id)
      if (patch && patch.closing > 0) {
        const duel = patch.kind === 'player'
        this.contact(patch.at, STRIKE[patch.move], duel ? 1 : 0.84, duel ? 15 : 12, f,
          clamp(e.radius, 1.8, 5), duel ? (s === a ? b : a).actor.id : 0)
      } else if (e.to && f.poise.wallTick === this.w.tick) {
        this.contact(e.to, 'Wall slam', 1, 17, f)
      }
    } else if (s && f && (e.kind === 'beam' || e.kind === 'thermal') && e.amount > 0) {
      const { hit } = f.world.aim
      // CPU aim uses exchanged player IDs. The camera sees district IDs.
      if (hit.kind === 'player' && distanceSq(e.from, hit.point) < 1)
        s.burn.mark(this.w.tick, e.from, 'Direct hit', 1, 7, f,
          (s === a ? b : a).actor.id, clamp(e.radius, 2.2, 5))
    }
  }

  // Keep a distant chain reaction from evicting the impact in the fight.
  private nearDuel(p: V3): boolean {
    return distanceSq(this.subjects[0].actor.chest, p) <= 63 ** 2 ||
      distanceSq(this.subjects[1].actor.chest, p) <= 63 ** 2
  }

  step(): void {
    const { tick, rival } = this.w
    // A spray packet, airborne slab or wind-blown dust cloud is not by
    // itself evidence of a collision. Only record physical receipts.
    for (let i = 0; i < this.subjects.length; i++) {
      const s = this.subjects[i]
      s.action(rival!.front)
      const { hurl } = s.actor
      if (hurl.impactTick === tick && hurl.impactEnergy > 0)
        this.contact(hurl.landing, 'Heavy landing', 1, 16, s.actor, hurl.body?.radius ?? 4)
    }
  }

  // Coordinates in the submitted frame, including roll and the current
  // presentation kick. The lens's own aspect handles portrait phones.
  private project(at: V3): number {
    const { camera } = this.w
    const p = transformPoint(this.view, at, this.local)
    if (-p.z < camera.near || -p.z > camera.far) return 0
    p.x *= -this.focal / (p.z * camera.aspect)
    p.y *= -this.focal / p.z
    const edge = Math.max(Math.abs(p.x), Math.abs(p.y))
    // Keep the thirds usable. Beyond them, penalize both the lost
    // margin and wandering into a corner on the second axis.
    return (1 - smoothstep(0.43, 1, edge)) * (1 - 0.19 * (p.x * p.x + p.y * p.y))
  }

  // People are not weapon targets. Test only the photographic sightline,
  // against posed clothing, limbs and bags nearer than the visible surface.
  private screened(batch: Batch, far: number): boolean {
    const { origin: eye, direction: d } = this.ray
    const { inverse, garment, low, high } = this
    const { data, words, count } = batch
    const near = this.w.camera.near
    garment.range = far - near
    for (let i = 0; i < count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
      const x = data[i] - eye.x, y = data[i + 1] - eye.y, z = data[i + 2] - eye.z
      const u = data[i + 4], v = data[i + 5], w = data[i + 6]
      const along = clamp(x * d.x + y * d.y + z * d.z, near, far)
      const gap = (x - along * d.x) ** 2 + (y - along * d.y) ** 2 + (z - along * d.z) ** 2
      if (4 * gap > u * u + v * v + w * w || !(u && v && w)) continue
      set(inverse, -data[i + 8], -data[i + 9], -data[i + 10])
      inverse.w = data[i + 11]
      const o = garment.origin
      set(o, near * d.x - x, near * d.y - y, near * d.z - z)
      rotate(inverse, o, o)
      const a = rotate(inverse, d, garment.direction)
      if (words[i + 7] >>> 28 === Shape.Box) {
        set(high, 0.5 * u, 0.5 * v, 0.5 * w)
        if (rayBox(garment, scale(high, -1, low), high) !== Infinity) return true
      } else {
        // A fitted ellipsoid, not the enclosing box around a bent arm.
        set(o, o.x / u, o.y / v, o.z / w)
        set(a, a.x / u, a.y / v, a.z / w)
        const t = clamp(-dot(o, a) / dot(a, a), 0, garment.range)
        if ((o.x + a.x * t) ** 2 + (o.y + a.y * t) ** 2 + (o.z + a.z * t) ** 2 <= 0.25) return true
      }
    }
    return false
  }

  private trace(at: V3, beyond = 0): RayHit | undefined {
    const { ray } = this
    const meters = length(sub(at, ray.origin, ray.direction))
    ray.range = meters + beyond
    scale(ray.direction, 1 / meters, ray.direction)
    this.w.raycast(ray, this.hit)
    if (this.street && this.screened(this.street, Math.min(this.hit.distance, ray.range))) return
    return this.hit
  }

  // Centre and four shoulders of a disc in the plane of the print.
  private spot(center: V3, radius: number, i: number): V3 {
    const m = this.view
    const dx = i === 1 ? -0.65 * radius : i === 2 ? 0.65 * radius : 0
    const dy = i === 3 ? 0.65 * radius : i === 4 ? -0.65 * radius : 0
    return set(this.point, center.x + dx * m[0] + dy * m[1],
      center.y + dx * m[4] + dy * m[5], center.z + dx * m[8] + dy * m[9])
  }

  // A slit through foliage or along a bus roof has length but no area.
  // Require an opening on both axes beside the centre. The struck surface
  // can curve into the flash; a different object in front cannot.
  private opening(m: Moment): number {
    let across = 0, vertical = 0
    for (let i = 1; i <= 4; i++) {
      if (i === 3 && !across) return 0
      const p = this.spot(m.at, m.radius, i)
      if (!this.project(p)) continue
      const hit = this.trace(p)
      if (!hit) continue
      const gap = this.ray.range - hit.distance
      if (gap > 0.12 && (!m.target || hit.id !== m.target || gap > m.radius)) continue
      if (i <= 2) across++
      else vertical++
    }
    return vertical ? Math.sqrt((across + vertical) / 4) : 0
  }

  private hintAt(focus: number, caption: string): void {
    if (focus < this.focus) return
    this.focus = focus
    this.hint = caption
  }

  private measure(s: Subject): void {
    const { head, actor, jaw } = s
    const { center, radius } = head
    const aim = this.project(center)
    const { y, z } = this.local
    s.face = s.body = 0
    s.distance = distance(this.ray.origin, center)
    // A head diameter as a fraction of the short side of the print.
    // A tight, legible profile earns more than either a distant speck
    // or a crop in which even the jaw and crown cannot fit together.
    const diameter = radius * this.short / -z
    const print = diameter * this.printScale
    let visible = 0, framing = 0, profile = 0
    if (-z > this.w.camera.near && print >= 0.025 && diameter < 1.25) {
      // Sample the projected patch, not just its centre. A rooftop can
      // hide the lower face without hiding the silhouette above it.
      for (let i = 0; i < FACE_SAMPLES; i++) {
        const p = i === FACE_SAMPLES - 1 ? jaw : this.spot(center, radius, i)
        const frame = this.project(p)
        if (!frame) continue
        const hit = this.trace(p)
        if (hit?.id !== actor.id || (hit.part !== Bone.Head && hit.part !== Bone.Jaw)) continue
        visible++
        framing += frame
        if (p === jaw && hit.part === Bone.Jaw) profile = 1
      }
      if (visible >= 2) s.face = framing / visible
    }
    const exposed = diameter * Math.sqrt(visible / FACE_SAMPLES)
    s.size = smoothstep(0.03, 0.46, exposed) * (1 - smoothstep(0.64, 1.15, diameter))
    let trunk = 0
    for (const p of s.trunk) {
      const frame = this.project(p)
      if (!frame) continue
      const hit = this.trace(p)
      if (hit?.id !== actor.id || hit.part > Bone.Nape) continue
      trunk++
      s.body = Math.max(s.body, frame)
    }
    if (!s.face && trunk < 2) s.body = 0
    if (s.body && !s.face) {
      s.distance = distance(this.ray.origin, actor.chest)
      const span = 13 * this.short / s.distance
      if (span * this.printScale < 0.05) s.body = 0
      s.size = 0.65 * smoothstep(0.04, 0.36, span)
    }
    s.clarity = 0.66 * visible / FACE_SAMPLES + 0.16 * profile + 0.18 * saturate(trunk / 2)
    // A face can identify the source of a much larger jet without being a
    // portrait. Judge its readable detail against the whole print, so that
    // rotating to a narrow gate doesn't turn a distant figure into a close-up.
    s.portrait = s.face * s.clarity * print >= PORTRAIT
    if (s.portrait || -z <= 0) return
    if (!aim) this.hintAt(s.anchor, y > 0.97 ? 'Tilt up' : y < -0.97 ? 'Tilt down' : 'Reframe')
    else if (diameter >= 1.25) this.hintAt(aim, 'Widen out')
    else if (print >= 0.025 && visible < 2) this.hintAt(aim, 'Behind cover')
    else this.hintAt(aim, print * s.clarity >= PORTRAIT ? 'Reframe' : 'Zoom in')
  }

  private offer(s: Subject, category: Assignment, caption: string, framing: number,
    timing = 1, eventTick?: number, extent = 1): void {
    if (framing < 0.08 || extent < ACTION || timing < 0.19) return
    // Size and exposure quality multiply: a steady lens cannot supply
    // detail that is missing, clipped, occluded or already dissipating.
    const action = category !== 'portrait'
    const resolved = smoothstep(0, 0.13, extent)
    const size = action ? 0.5 * (s.size + resolved) : s.size
    const points = Math.round(100 * (0.3 + 0.7 * size) * (0.55 + 0.45 * framing) *
      (0.66 + 0.34 * this.steady) * (0.62 + 0.38 * s.clarity) * (0.5 + 0.5 * timing))
    // Priority is earned by *resolved* action. A tiny or late hit cannot
    // displace the main subject merely by falling inside the viewfinder.
    const priority = category === 'impact' ? 46 : category === 'power' ? 30 : 0
    const rank = points + priority * timing * framing * Math.sqrt(resolved)
    if (rank <= this.rank) return
    this.rank = rank
    this.last = { tick: this.w.tick, eventTick, category, points, caption, subject: s.titan,
      distance: Math.round(s.distance) }
  }

  private airborne(s: Subject): number {
    // Seeing a chest above a roof says nothing about flight. Require
    // daylight under a visible foot, measured against the support below.
    const w = this.w
    let best = 0
    for (const pad of s.pads) {
      const { center: p, radius } = pad
      const frame = this.project(p)
      if (!frame) continue
      const y = this.local.y
      const hit = this.trace(p)
      if (hit?.id !== s.actor.id || hit.part !== pad.bone) continue
      const floor = Math.max(w.terrain.height(p.x, p.z), waterLevel(w, p.x, p.z),
        w.structures.bearingHeight(p.x, p.z, p.y))
      const gap = p.y - radius - floor
      if (gap < 0.6) continue
      const below = set(this.point, p.x, floor + gap * 0.45, p.z)
      const base = this.project(below)
      if (base && this.trace(below)?.kind === 'miss') {
        const separation = (y - this.local.y) * gap / (gap + 2 * radius)
        best = Math.max(best, Math.min(frame, base) * smoothstep(0, 0.06, separation))
      }
    }
    return best
  }

  // Judge each uninterrupted stretch separately: a bus can hide the
  // source or cut the stream in two. Never borrow framing from one gap
  // and length from another, or count a lone point of light as a jet.
  private channel(s: Subject): void {
    const { player, aim: { hit } } = s.actor.world
    const run = hit.distance
    if (run < 2) return
    const { aspect } = this.w.camera
    const diameter = s.titan === 'vesper' ? 3 : 6
    let start = -1, x = 0, y = 0, peak = 0, support = 0, extent = 0
    for (let i = 0; i <= 6; i++) {
      const t = i === 1 ? Math.min(0.145, 7 / run) : i * 0.145
      const jet = i ? lerp3(player.mouth, hit.point, t, this.point) : player.mouth
      const frame = this.project(jet)
      if (frame && this.trace(jet)?.kind === 'miss') {
        const p = this.local
        if (start < 0) {
          start = t
          x = p.x
          y = p.y
        } else {
          // A short, pinched flame between overlapping jaws cannot
          // display its full diameter. A long end-on jet still can.
          support = saturate((t - start) * run / diameter)
          const width = diameter * support * this.focal / -p.z
          extent = 0.5 * Math.hypot((x - p.x) * aspect, y - p.y, width) / Math.min(1, aspect)
        }
        peak = Math.max(peak, frame)
        if (i < 6) continue
      }
      if (extent) {
        const anchor = (s.face || s.body) * (start === 0 ? 1 : 0.5)
        this.offer(s, 'power', s.power.caption, Math.sqrt(peak * anchor) * support,
          s.power.strength, s.power.tick, extent)
      }
      start = -1
      peak = extent = 0
    }
  }

  private action(s: Subject): void {
    const { actor, power } = s
    if (power.tick !== this.w.tick) return
    const { player } = actor.world
    const front = this.w.rival!.front
    if (!front.active && player.power === 'channeling' && !power.target) return this.channel(s)
    let framing = this.project(power.at)
    let extent = power.radius * this.short / -this.local.z
    if (front.active) {
      if (!framing || this.trace(front.at)?.kind !== 'miss') return
      extent *= this.opening(power)
    } else {
      if (!framing) return
      const hit = this.trace(power.at)
      if (!hit) return
      if (power.target && power.target !== actor.id) {
        if (hit.id !== power.target) return
      } else if (player.launched) {
        if (hit.id !== actor.id) return
        framing = Math.min(framing, this.airborne(s))
        extent = s.head.radius * this.short / s.distance
      } else if (actor.pilot.arsenal.clinch?.active) {
        if (hit.kind !== 'player' || this.ray.range - hit.distance > 5) return
      } else if (!s.face || (hit.kind !== 'miss' && !(hit.id === actor.id &&
        (hit.part === Bone.Head || hit.part === Bone.Jaw)))) return
    }
    const anchor = s.face || s.body
    this.offer(s, 'power', power.caption, Math.sqrt(framing * anchor), power.strength, power.tick, extent)
  }

  // Preserve the winning subject and caption. If the photographer also
  // framed a hit, explain the strongest rejected one at this exposure.
  private missed(weight: number, advice: string): void {
    if (weight <= this.salience) return
    this.salience = weight
    this.advice = advice
  }

  private impact(m: Moment): void {
    // The compressed fan stays visible for the first tenth of a second.
    // Follow its decay, not the first tick the continuing beam reappears.
    const age = this.w.tick - m.tick
    const timing = m === this.blowback && age < m.span
      ? m.strength * (1 - 0.88 * smoothstep(5, m.span, age))
      : m.weight(this.w.tick)
    if (!timing) return
    let framing = this.project(m.at)
    const weight = timing * Math.max(0.08, framing)
    if (framing < 0.08) {
      const { x, y, z } = this.local
      if (-z >= this.w.camera.near && -z <= this.w.camera.far && Math.max(Math.abs(x), Math.abs(y)) < 1.6)
        this.missed(weight, Math.abs(x) > Math.abs(y)
          ? x < 0 ? 'Impact left · Pan left' : 'Impact right · Pan right'
          : y < 0 ? 'Impact low · Tilt down' : 'Impact high · Tilt up')
      return
    }
    if (timing < 0.19) return this.missed(weight, 'Impact fading · Shoot earlier')
    let extent = m.radius * this.short / -this.local.z
    if (extent < ACTION) return this.missed(weight, 'Impact too small · Zoom in')
    const [a, b] = this.subjects
    const owner = m.owner === a.actor ? a : m.owner === b.actor ? b : undefined
    // A visible victim can't stand in for an attacker hidden behind a bus.
    // Only an unowned collapse or explosion can take context from either.
    if (owner && owner.anchor < 0.08) {
      this.hintAt(framing, 'Show the attacker')
      return this.missed(weight, 'Impact · Include the attacker')
    }
    const hit = this.trace(m.at, m.target ? 1 : 0)
    if (!hit) {
      this.hintAt(framing, 'Behind cover')
      return this.missed(weight, 'Impact blocked · Step sideways')
    }
    const gap = this.ray.range - hit.distance - (m.target ? 1 : 0)
    const touchdown = m === a.landing ? a : m === b.landing ? b : undefined
    if (touchdown) {
      // The loaded pad can hide its own print. Conversely, with the
      // print exposed we still need to see the limb beside it, not just
      // an empty patch of pavement after the animal has moved away.
      const padFirst = hit.id === m.target
      if (gap > (padFirst ? 6 : 0.25)) return this.missed(weight, 'Landing hidden · Step sideways')
      let seen = false
      for (const pad of touchdown.pads) {
        if (distanceSq(pad.center, m.at) > (pad.radius + 2.7) ** 2) continue
        if (padFirst) seen = hit.part === pad.bone
        else if (this.project(pad.center)) {
          const foot = this.trace(pad.center)
          seen = foot?.id === m.target && foot.part === pad.bone
        }
        if (seen) break
      }
      if (!seen) return this.missed(weight, 'Landing · Include the foot')
    } else if (m.target) {
      if (hit.id !== m.target || gap > Math.min(m.radius, 3.5) || (!owner && hit.kind !== 'structure')) {
        if (hit.kind === 'miss') return this.missed(weight, 'Contact gone · Shoot earlier')
        this.hintAt(framing, 'Behind cover')
        return this.missed(weight, 'Impact hidden · Step sideways')
      }
    } else if (hit.kind !== 'miss' && gap > (owner && hit.kind === 'player' ? 2 : 0.12)) {
      this.hintAt(framing, 'Behind cover')
      return this.missed(weight, 'Impact hidden · Step sideways')
    }
    if (!touchdown) {
      const opening = this.opening(m)
      if (!opening) {
        this.hintAt(framing, 'Behind cover')
        return this.missed(weight, 'Impact blocked · Step sideways')
      }
      extent *= opening
      framing *= opening
    }
    this.missed(weight, timing < 0.5 ? 'Impact fading · Shoot earlier' : 'Impact · Frame the contact tighter')
    if (owner) {
      this.offer(owner, 'impact', m.caption, Math.sqrt(owner.anchor * framing), timing, m.tick, extent)
      return
    }
    for (const s of this.subjects) {
      if (s.anchor < 0.08 || distanceSq(s.actor.chest, m.at) > 63 ** 2) continue
      this.offer(s, 'impact', m.caption, Math.sqrt(s.anchor * framing), timing, m.tick, extent)
    }
  }

  grade(steady: number): Review {
    const { w } = this
    renderView(w.camera, this.view)
    this.street = foregroundCrowd(w.frame)
    copy(w.camera.eye, this.ray.origin)
    this.focal = 1 / Math.tan(0.5 * w.camera.fovY)
    this.short = this.focal / Math.min(1, w.camera.aspect)
    this.printScale = Math.sqrt(Math.min(w.camera.aspect, 1 / w.camera.aspect))
    this.steady = saturate(steady)
    this.hint = ''
    this.advice = undefined
    this.salience = 0
    this.focus = 0
    this.rank = 0
    for (const s of this.subjects) {
      this.measure(s)
      if (s.anchor < 0.08) continue
      if (s.portrait) this.offer(s, 'portrait', s.actor.poise.staggered ? 'Off balance' :
        s.body ? 'Head and shoulders' : 'Close-up', s.face)
      this.action(s)
    }
    const [a, b] = this.subjects
    if (a.face || a.body || b.face || b.body) {
      for (const m of this.impacts) this.impact(m)
      for (const m of this.falls) this.impact(m)
    }
    if (!this.rank) this.last = { tick: w.tick, category: null, points: 0,
      caption: this.hint || 'Find a titan' }
    if (this.last!.category !== 'impact' && this.advice) this.last!.advice = this.advice
    const { category, points, caption, subject, distance, advice } = this.last!
    return { category, points, caption, subject, distance, advice }
  }

  snapshot() {
    const { tick } = this.w
    const [a, b] = this.subjects
    const power = a.power.tick > b.power.tick || (a.power.tick === b.power.tick &&
      a.power.strength > b.power.strength) ? a.power : b.power
    let impact = this.hits[0]
    for (const m of this.impacts) if (m.weight(tick) > impact.weight(tick) ||
      (!impact.weight(tick) && m.tick > impact.tick)) impact = m
    return { tick, last: this.last, power: power.snapshot(), impact: impact.snapshot() }
  }
}
