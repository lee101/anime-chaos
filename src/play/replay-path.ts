import { clamp, copy, DEG, distance, lerp, lerp3, madd, set, smoothstep, v3, type V3 } from '../core/math'
import type { CameraFrame } from '../core/scene'
import { STOREY, type BuildingSpec } from '../core/world'
import type { FrontView } from '../sim/pressure-lock'
import { FlightCover } from './flight-cover'
import { blocked, covered, fit, location, silhouettes, type Trajectory } from './flight-view'
import type { Footage } from './footage'

// A backdraft is much smaller than a collapsing tower. Look along the
// street at the mouth AND the path across the lane. If neither side has
// a clear exposure, fall back to the wider obstruction-tested crane.
export class VentPath {
  private constructor(
    private readonly site: V3,
    private readonly axis: V3,
    private readonly peak: number,
    private readonly eye: V3,
  ) {}

  static scout(site: V3, axis: V3, peak: number, lots: readonly BuildingSpec[], history: Footage['history']) {
    const subject = history.findLast((frame) => frame.tick <= peak)!
    const actors = silhouettes(subject)
    const lip = madd(site, axis, -5)
    const edge = madd(site, axis, 8)
    const eye = v3()
    for (const outward of [0, 5, -3]) {
      for (const run of [-25, 25, -19, 19]) {
        set(eye, site.x + axis.x * outward - run * axis.z, site.y + 5.6,
          site.z + axis.z * outward + run * axis.x)
        if (covered(lots, eye, lip, 0.7) || covered(lots, eye, edge, 1.4)) continue
        if (blocked(actors, eye, lip) || blocked(actors, eye, edge)) continue
        return new VentPath(site, axis, peak, eye)
      }
    }
  }

  compose(c: CameraFrame, cursor: number): void {
    const dt = cursor - this.peak
    // A small head follows the advancing flame; the mount stays behind
    // cover and does not move with the subsequent vehicle detonation.
    copy(this.eye, c.eye)
    madd(this.site, this.axis, -2 + 4.2 * smoothstep(-5, 29, dt), c.focus)
    c.focus.y += 1.9 + 2.3 * smoothstep(18, 79, dt)
    const x = c.focus.x - c.eye.x, z = c.focus.z - c.eye.z
    c.yaw = Math.atan2(x, -z)
    c.pitch = Math.atan2(c.eye.y - c.focus.y, Math.hypot(x, z))
    c.fovY = 2 * Math.atan(Math.max(10, 12 / c.aspect) / Math.hypot(x, z))
    c.roll = c.cutawayRadius = 0
  }
}

type FrontMark = Pick<FrontView, 'a' | 'b' | 'at' | 'radius'>

// Posed outlets can be tens of metres in front of their pelvis tracks.
// Keep the actual compression point too: it runs up *either* beam. After
// rupture the solver holds its last outlets, but the heads recoil away.
export class PressureTrack {
  private readonly data: Float32Array
  start = 0
  peak = 0

  constructor(history: number) {
    this.data = new Float32Array(history * 10)
  }

  record(tick: number, front: FrontView, player: V3, rival: V3): void {
    const d = this.data, i = (tick * 10) % d.length
    const live = front.active || front.end === tick
    const a = live ? front.a : player, b = live ? front.b : rival
    d[i] = a.x
    d[i + 1] = a.y
    d[i + 2] = a.z
    d[i + 3] = b.x
    d[i + 4] = b.y
    d[i + 5] = b.z
    d[i + 6] = front.at.x
    d[i + 7] = front.at.y
    d[i + 8] = front.at.z
    // The rupture flash stays at the last contact for 0.24 seconds.
    d[i + 9] = live || tick - front.end <= 14 ? front.radius : 0
  }

  at(tick: number): FrontMark | undefined {
    if (tick < this.start) return
    const d = this.data, i = (tick * 10) % d.length
    return {
      a: v3(d[i], d[i + 1], d[i + 2]),
      b: v3(d[i + 3], d[i + 4], d[i + 5]),
      at: v3(d[i + 6], d[i + 7], d[i + 8]),
      radius: d[i + 9],
    }
  }
}

// A crane moves on one continuous arc around the action. Pan with the
// subjects, but don't bolt the carriage to a moving jaw or a bouncing slab.
export class ReplayPath {
  private readonly center = v3()
  private readonly aims: V3[] = []
  private readonly radius: number
  private readonly sweep: number
  private readonly height: number
  private readonly rise: number
  private readonly lens: number
  private bearing = 0
  private lift = 0

  constructor(
    private readonly start: number,
    private readonly end: number,
    p: Float32Array,
    lots: readonly BuildingSpec[],
    yaw: number,
    aspect: number,
    mode: 'Flyover' | 'Ringside' | 'Orbit',
    pair: boolean,
    site?: V3,
    perch?: V3,
    flight?: Trajectory,
    pressure?: PressureTrack,
    history?: Footage['history'],
  ) {
    const orbit = mode === 'Orbit', low = mode === 'Ringside'
    const lift = perch && flight?.lift
    const count = lift ? lift.length - 1 : Math.max(orbit ? 24 : 6, Math.ceil((end - start) / 12))
    const a = [], b = [], load: V3[] = []
    const fronts = pressure && new Array<FrontMark | undefined>(count + 1)
    const apex = pressure && Math.round((pressure.peak - start) * count / Math.max(1, end - start))
    const center = this.center
    let spread = 0
    for (let k = 0; k <= count; k++) {
      const tick = Math.round(lerp(start, end, k / count))
      if (pressure) fronts![k] = pressure.at(k === apex ? pressure.peak : tick)
      const i = (6 * tick) % p.length
      if (flight && tick >= flight.launch && tick <= flight.finish) load[k] = location(flight, tick, v3())
      const actor = v3(p[i], p[i + 1], p[i + 2])
      const other = site ?? (pair ? v3(p[i + 3], p[i + 4], p[i + 5]) : actor)
      const mark = lift?.[k]
      const focus = mark ? lerp3(mark.chest, other, 0.32) : lerp3(actor, other, pair ? 0.5 : low ? 0.94 : 0.67)
      if (mark) {
        // Hold a full-height silhouette while the load travels from the
        // deck to the shoulder. Don't tip up with every metre of the hoist.
        const top = Math.max(mark.face.y + 11, mark.chest.y + 14, mark.wrist.y + 6)
        focus.y = (top + mark.foot.y - 3) * 0.5
      } else if (!site || pair) focus.y = Math.max(focus.y, 19) + 3
      a.push(actor)
      b.push(other)
      this.aims.push(focus)
      center.x += focus.x / (count + 1)
      center.y += focus.y / (count + 1)
      center.z += focus.z / (count + 1)
      spread = Math.max(spread, Math.hypot(actor.x - other.x, actor.z - other.z))
    }
    if (site && !pair && low) spread *= 0.18
    const narrow = clamp((1.35 - aspect) / 0.8, 0, 1)
    const travel = Math.min(1, (end - start) / 180)
    const side = perch && (perch.x - center.x) * Math.cos(yaw) + (perch.z - center.z) * Math.sin(yaw) < 0 ? -1 : 1
    let preferred: number
    if (lift) {
      // Come up from the apron on the same side as the release lens.
      this.radius = 69 + spread * (0.24 + narrow * 0.45)
      this.sweep = -side * 0.42 * travel
      this.height = Math.max(14, center.y - 15)
      this.rise = 7 * travel
      preferred = yaw - side * 1.55
    } else {
      this.radius = (low ? 96 : orbit ? 103 : 112) + spread * (0.45 + narrow * 0.55)
      this.sweep = (orbit ? 3.25 : low ? 0.4 : -0.64) * travel
      // A long sideline through the resort can start inside the palms.
      // Keep the low cut just above the canopy, not at street height.
      this.height = low ? Math.max(pressure ? 30 : 9, center.y - 15) : center.y + this.radius * (orbit ? 0.42 : 0.69)
      this.rise = (low ? 11 : orbit ? 0 : -this.radius * 0.32) * travel
      preferred = yaw + (orbit ? 0.34 : low ? -1.6 : -side * (1.23 - 0.3 * travel))
    }
    const eye = v3(), prior = v3()
    let best = Infinity
    // Reject an obstructed *sweep*, not just a bad opening frame. The
    // extra margin covers the sagitta between adjacent chord endpoints.
    const margin = 4 + this.radius * (1 - Math.cos(this.sweep / (2 * count)))
    const grove = history && new FlightCover(history, start, end, center, this.radius + margin)
    // The second focus eases from the pelvis. The physical slab is
    // already at the roof edge on the first shutter after seizure.
    let grip: { tick: number; at: V3; wall: FlightCover } | undefined
    if (lift && history) {
      const { positions, slot } = flight
      for (let i = history.findLastIndex(s => s.tick <= start); i < history.length; i++) {
        const { tick } = history[i]
        if (tick >= end) break
        const j = (tick * 6) % positions.length + slot
        if (!positions[j] && !positions[j + 1] && !positions[j + 2]) continue
        const at = v3(positions[j], positions[j + 1], positions[j + 2])
        grip = { tick, at, wall: FlightCover.structure(history, tick, at) }
        break
      }
    }
    const offsets = orbit ? [0, 1.6, 3.2, -1.6] : [0, 0.42, -0.42, Math.PI, Math.PI + 0.5, Math.PI - 0.5]
    for (const rise of [0, 17, 40, 72]) {
      for (const offset of offsets) {
        let cost = rise * 0.008 + Math.abs(offset) * 0.04
        if (cost >= best || perch && offset > 2) continue
        const bearing = preferred + offset
        if (grip) {
          const { tick, at, wall } = grip
          this.place(eye, Math.max(0, tick - start) / (end - start), bearing, rise)
          if (wall.blocks(eye, at, tick, tick, 0.2, 1 - 3 / distance(eye, at))) cost += 1.5
          if (cost >= best) continue
        }
        for (let k = 0; k <= count; k++) {
          this.place(eye, k / count, bearing, rise)
          const t = lerp(start, end, k / count)
          if (k && (covered(lots, prior, eye, margin, 1) ||
              grove?.blocks(prior, eye, lerp(start, end, (k - 1) / count), t, margin))) {
            cost = Infinity
            break
          }
          copy(eye, prior)
          const weight = 1 / (count + 1)
          const front = fronts?.[k]
          if (front) {
            // Same two sightlines per station. Alternate outlets while
            // the seam is live; after rupture price both recoiling heads.
            const seam = front.radius > 0
            const near = seam && k % 2 ? front.b : front.a
            if (covered(lots, eye, near, 3)) cost += weight
            if (seam ? covered(lots, eye, front.at, front.radius * 0.6) : covered(lots, eye, front.b, 3))
              cost += (k === apex ? 5 : 2) * weight
          } else if (lift) {
            const { pose, face, chest, wrist } = lift[k]
            if (covered(lots, eye, face, 3) || covered(lots, eye, chest, 3) ||
                grove?.blocks(eye, face, t) || grove?.blocks(eye, chest, t)) cost += 2 * weight
            cost += weight * (covered(lots, eye, wrist, 1) || grove?.blocks(eye, wrist, t) ? 2 : blocked(pose, eye, wrist))
            cost += weight * blocked(pose, eye, b[k])
          } else if ((!site || pair || !low) && (covered(lots, eye, a[k], 2) || grove?.blocks(eye, a[k], t))) cost += weight
          if (!front && b[k] !== a[k] && (covered(lots, eye, b[k], 2, site ? 0.87 : 0.965) ||
              grove?.blocks(eye, b[k], t))) cost += 1.5 * weight
          if (load[k] && (covered(lots, eye, load[k], 1.2) || grove?.blocks(eye, load[k], t))) cost += 2 * weight
          if (cost >= best) break
        }
        if (cost < best) {
          this.bearing = bearing
          this.lift = rise
          best = cost
        }
      }
    }
    if (best === Infinity) {
      this.bearing = preferred
      if (grove) this.lift = Math.max(0, grove.top + margin - this.height - Math.min(0, this.rise))
      for (const b of lots) this.lift = Math.max(this.lift,
        b.baseY + b.floors * STOREY + margin - this.height - Math.min(0, this.rise))
    }
    if (lift) {
      // Price the closest foot and forward-leaning crown in angle. Lock
      // one focal length for the whole sweep, including on a phone.
      let glass = 0
      for (let k = 0; k <= count; k++) {
        const { foot, chest, face, wrist } = lift[k]
        this.place(eye, k / count, this.bearing, this.lift)
        const aim = this.aims[k]
        glass = Math.max(glass, fit(eye, aim, foot, 3, aspect), fit(eye, aim, chest, 12, aspect),
          fit(eye, aim, face, 11, aspect), fit(eye, aim, wrist, 5, aspect), fit(eye, aim, b[k], 7, aspect))
      }
      this.lens = 2 * Math.atan(glass)
      return
    }
    // Trade reach for focal length only when the crane had to rise.
    const h = this.height + this.rise * 0.5 - center.y
    let glass = Math.tan((low ? 24 : 23) * DEG) * Math.hypot(this.radius, h) / Math.hypot(this.radius, h + this.lift)
    if (fronts) {
      // One lens through the cut, including the widening separation
      // *after* the blast. Leave room behind the mouths for both bodies.
      for (let k = 0; k <= count; k++) {
        this.place(eye, k / count, this.bearing, this.lift)
        const aim = this.aims[k], front = fronts[k]
        glass = Math.max(glass, fit(eye, aim, a[k], 12, aspect), fit(eye, aim, b[k], 12, aspect))
        if (!front) continue
        glass = Math.max(glass, fit(eye, aim, front.a, 11, aspect), fit(eye, aim, front.b, 11, aspect))
        if (front.radius) glass = Math.max(glass, fit(eye, aim, front.at, front.radius * 1.5, aspect))
      }
    }
    this.lens = 2 * Math.atan(glass)
  }

  private place(eye: V3, t: number, bearing: number, lift: number): void {
    const yaw = bearing + this.sweep * t
    set(eye, this.center.x - Math.sin(yaw) * this.radius, this.height + this.rise * t + lift,
      this.center.z + Math.cos(yaw) * this.radius)
  }

  compose(c: CameraFrame, cursor: number): void {
    const t = clamp((cursor - this.start) / Math.max(1, this.end - this.start), 0, 1)
    this.place(c.eye, t, this.bearing, this.lift)
    // Quadratic spline in source time: no pan-velocity steps when a load
    // starts or stops, even after a seek or during the slow shutter.
    const last = this.aims.length - 1, u = t * last, i = Math.round(u)
    const left = 0.5 * (i - u + 0.5) ** 2, right = 0.5 * (u - i + 0.5) ** 2
    const focus = this.aims[i]
    set(c.focus, focus.x * (1 - left - right), focus.y * (1 - left - right), focus.z * (1 - left - right))
    madd(c.focus, this.aims[Math.max(0, i - 1)], left, c.focus)
    madd(c.focus, this.aims[Math.min(last, i + 1)], right, c.focus)
    const x = c.focus.x - c.eye.x, z = c.focus.z - c.eye.z
    c.yaw = Math.atan2(x, -z)
    c.pitch = Math.atan2(c.eye.y - c.focus.y, Math.hypot(x, z))
    c.fovY = this.lens
    c.roll = c.cutawayRadius = 0
  }
}
