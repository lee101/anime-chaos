import { crossings, railX } from '../city/freight-line'
import { damageWeight, rayBox, raySphere, recordHit, segmentDistanceSq } from '../core/damage'
import {
  DEG, add, alignY, axisAngle, clamp, cross, length, madd, quat, quatMul, rotate, scale,
  set, smoothstep, sub, v3,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { stock, type CrossingState, type WagonView } from '../core/rail-stock'
import { Batch, Material, Shape, type DrawFrame } from '../core/scene'
import { STEP, TERRAIN_ID } from '../core/world'
import type {
  BodyView, DamageCause, DamageEvent, DamageReceiver, DamageSink, Ray, RayHit, RaySource, World,
} from '../core/world'

const X = v3(1, 0, 0)
const RAISED = 88 * DEG
const HINGE = 1.16
const SOCKET = 0.2 // frangible joint beyond the shaft
const WARNING = 20
const PRELIGHT = 3
const DROP = 7
const LIFT = 5
const MARGIN = 5
const CENTRES = 0.762
const UNSUPPORTED = { id: 0, instigator: TERRAIN_ID }
const metal = Material.Metal
const paint = Material.Paint
const black = 0x25282a
const red = 0xc92f21
const ivory = 0xeee9d9
const lens = 0x641310

// Each local skin also travels with its own released body. Lamps are cold
// here: only the bolted assembly in the retained page gets a live circuit.
class Piece implements BodyView {
  readonly kind = 'prop'
  readonly position = v3()
  readonly velocity = v3()
  readonly spin = v3()
  readonly rotation = quat()
  readonly inverse = quat()
  readonly half: V3
  readonly low: V3
  readonly radius: number
  readonly skin = new Batch(32)
  gone = false

  constructor(
    readonly id: number,
    readonly size: V3,
    readonly mass: number,
    public strength: number,
  ) {
    this.half = scale(size, 0.5)
    this.low = scale(this.half, -1)
    this.radius = length(this.half)
  }

  place(base: V3, pose: Quat, along: number, speed: number): void {
    const p = this.position, q = this.rotation, inv = this.inverse
    set(q, pose.x, pose.y, pose.z)
    scale(pose, -1, inv)
    q.w = inv.w = pose.w
    rotate(q, set(p, 0, 0, along), p)
    set(this.spin, speed, 0, 0)
    cross(this.spin, p, this.velocity)
    add(base, p, p)
  }

  local(p: V3, out: V3): V3 {
    return rotate(this.inverse, sub(p, this.position, out), out)
  }

  release(w: World, cause: DamageCause, at?: V3, impulse?: V3): void {
    this.gone = true
    if (at && impulse) {
      // Tip from the actual lever, not from the bounding sphere's centre.
      const kick = scale(impulse, 1 / Math.max(this.mass, length(impulse) / 18))
      add(this.velocity, kick, this.velocity)
      const torque = cross(sub(at, this.position), kick)
      madd(this.spin, torque, 3 / (this.radius * this.radius), this.spin)
    }
    w.spawnDebris({
      material: 'steel', skin: this.skin, mass: this.mass, size: this.size,
      position: this.position, rotation: this.rotation, velocity: this.velocity,
      spin: this.spin, cause: { id: cause.id, instigator: cause.instigator },
    })
  }
}

// Local +X faces the arriving driver and +Z runs from the kerb towards
// the centre line. The eastbound lane is on the south half of the road.
class Gate {
  readonly pedestal: Piece
  readonly mast: Piece
  readonly heel: Piece
  readonly blade: Piece
  readonly pieces: Piece[]
  readonly pivot: V3
  readonly head = [0, 0]
  readonly markers = [0, 0, 0]
  private readonly turn = quat()

  constructor(w: World, x: number, z: number, half: number, readonly side: number) {
    const px = x + side * 6.8, pz = z - side * (half + 0.8)
    const y = w.terrain.height(px, pz), id = w.allocateId()
    this.pivot = v3(px + side * 0.48, y + HINGE, pz)
    const base = this.pedestal = new Piece(id, v3(0.58, 1.5, 0.68), 0.34, 12)
    const mast = this.mast = new Piece(id, v3(0.16, 3, 0.16), 0.074, 5)
    const span = half + 0.48 - SOCKET
    this.heel = new Piece(id, v3(0.25, 0.32, 1.16), span * span * 0.0016, 5)
    this.blade = new Piece(id, v3(0.11, 0.17, span), span * 0.0022, 1.8)
    this.pieces = [base, mast, this.heel, this.blade]
    const facing = side > 0 ? quat() : quat(0, 1, 0, 0)
    base.place(v3(px, y + 0.61, pz), facing, 0, 0)
    mast.place(v3(px, y + 2.86, pz), facing, 0, 0)
    this.pose(0, 0)

    const b = base.skin
    b.box(0, -0.61, 0, 0.67, 0.28, 0.77, 0x918977)
    b.box(0, -0.42, 0, 0.58, 0.1, 0.68, 0x705342, metal)
    b.box(0, 0.17, 0, 0.51, 1.08, 0.61, 0x848d89, metal)
    b.box(0, 0.73, 0, 0.58, 0.065, 0.68, 0xb5bbb4, metal)
    b.box(0.265, -0.03, 0, 0.032, 0.64, 0.52, 0xb4b5a8, metal)
    b.box(0.29, -0.02, -0.19, 0.038, 0.155, 0.035, black, metal)
    for (let i = 0; i < 3; i++) b.box(0.285, -0.26 + i * 0.046, 0.04, 0.023, 0.022, 0.3, 0x515958, metal)
    const shaft = alignY(1, 0, 0)
    b.shape(Shape.Cylinder, 0.42, HINGE - 0.61, 0, 0.155, 0.37, 0.155, 0x515250, metal, shaft)

    const m = mast.skin
    m.shape(Shape.Cylinder, 0, 0, 0, 0.16, 3, 0.16, 0xaeb1a9, metal)
    m.shape(Shape.Cylinder, 0, 1.46, 0, 0.27, 0.17, 0.27, 0x4c5658, metal)
    m.box(0, -0.2, 0, 0.1, 0.1, 1.1, 0x747974, metal)
    // The thin crossbuck and optics don't turn the gaps around the post
    // into a vehicle barrier or a two-metre-wide bullet shield.
    for (let i = 0; i < 2; i++) {
      const d = i * 2 - 1, a = d * 33 * DEG, q = axisAngle(X, a)
      const face = 0.108 + i * 0.047
      m.rotatedBox(face, 0.87, 0, 0.048, 0.205, 1.98, q, ivory, paint)
      for (const end of [-0.825, 0.825])
        m.rotatedBox(face + 0.028, 0.87 - Math.sin(a) * end, Math.cos(a) * end, 0.014, 0.205, 0.26, q, red, paint)
      const l = d * CENTRES / 2
      m.shape(Shape.Cylinder, 0.046, 0, l, 0.55, 0.1, 0.55, black, metal, shaft)
      m.shape(Shape.Cylinder, 0.135, 0, l, 0.36, 0.12, 0.36, 0x13181b, metal, shaft)
      m.box(0.226, 0.178, l, 0.25, 0.032, 0.35, black, metal)
      this.head[i] = m.shape(Shape.Cylinder, 0.202, 0, l, 0.305, 0.032, 0.305, lens, paint, shaft)
    }
    const h = this.heel.skin
    h.box(0, 0, 0, 0.135, 0.2, 1.16, 0x9a9b8e, metal)
    h.box(0, 0, -0.32, 0.25, 0.32, 0.48, 0x484942, metal)
    h.shape(Shape.Cylinder, 0.077, 0, 0.38, 0.25, 0.066, 0.25, 0xbdbcae, metal, shaft)
    const a = this.blade.skin, cuts = Math.round(span / 0.4064)
    for (let i = 0; i < cuts; i++)
      a.box(0, 0, span * ((i + 0.5) / cuts - 0.5), 0.11, 0.17, span / cuts, i & 1 ? red : ivory, paint)
    for (let i = 0; i < 3; i++) {
      const at = span * ((i + 1) / 3 - 0.5) - 0.12
      a.box(0, 0.096, at, 0.143, 0.044, 0.19, black, metal)
      this.markers[i] = a.shape(Shape.Cylinder, 0, 0.166, at, 0.11, 0.16, 0.11, lens, paint, shaft)
    }
  }

  pose(arm: number, rate: number): void {
    const q = this.turn
    axisAngle(X, (arm - 1) * RAISED, q)
    quatMul(this.pedestal.rotation, q, q)
    const speed = this.side * rate * RAISED
    this.heel.place(this.pivot, q, -0.38, speed)
    if (!this.blade.gone) this.blade.place(this.pivot, q, SOCKET + this.blade.half.z, speed)
  }

  unseat(w: World, cause: DamageCause): boolean {
    const p = this.pedestal.position
    if (this.pedestal.gone || w.terrain.height(p.x, p.z) >= p.y - this.pedestal.half.y) return false
    for (const piece of this.pieces) if (!piece.gone) piece.release(w, cause)
    return true
  }

  append(page: Batch, flash: number): void {
    for (const p of this.pieces) {
      if (p.gone) continue
      const start = page.count
      page.appendTransformed(p.skin, p.position, p.rotation)
      if (flash < 0) continue
      if (p === this.mast) page.data[(start + this.head[flash]) * page.stride + 3] = 66
      if (p === this.blade) {
        page.data[(start + this.markers[flash]) * page.stride + 3] = 50
        page.data[(start + this.markers[2]) * page.stride + 3] = 50
      }
    }
  }
}

class Circuit implements CrossingState {
  readonly x: number
  readonly gates: Gate[]
  readonly page = new Batch(144)
  readonly bounds: { center: V3; radius: number }
  active = false
  occupied = false
  distance = Infinity
  arm = 0
  dirty = true
  flash = -1
  private travel = 0
  private elapsed = 0
  private clear = 0

  constructor(w: World, readonly z: number, readonly half: number) {
    this.x = railX(z)
    this.gates = [new Gate(w, this.x, z, half, -1), new Gate(w, this.x, z, half, 1)]
    this.page.bounds = this.bounds = { center: v3(this.x, 5, z), radius: half + 10 }
  }

  step(w: World, cars: readonly WagonView[]): void {
    let distance = Infinity, demand = false, warningAge = 0
    for (const car of cars) {
      if (!car.alive) continue
      // Project the actual stock onto the street normal. On the reverse
      // curve the outer shoulder reaches the pavement before the drawbar.
      const axes = car.axes
      const reach = car.clearanceBox?.z ?? 0.5 * (
        Math.abs(axes[2].z) * stock[car.role].length + Math.abs(axes[0].z) * stock[car.role].width +
        Math.abs(axes[1].z) * car.height
      )
      const dz = this.z - car.position.z, gap = Math.abs(dz) - this.half - reach
      const speed = Math.abs(car.speed * axes[2].z)
      if (gap <= 0) {
        distance = Math.min(distance, gap)
        demand = true
        warningAge = PRELIGHT + DROP
      } else if (speed > 0.05 && car.speed * dz > 0) {
        distance = Math.min(distance, gap)
        // Cover cruising time, a 0.8 m/s² service stop, and the distance
        // under power through the entire light, stroke and clearance window.
        const pickup = 0.5 * Math.max(0, 1 - car.braking)
        const window = PRELIGHT + DROP + MARGIN
        const lead = Math.max(
          speed * WARNING, speed * (2 + speed / 1.6), window * (speed + 0.5 * pickup * window),
        )
        if (gap <= lead + (this.active ? 3 : 0)) {
          demand = true
          if (w.tick === 0) warningAge = Math.max(warningAge, (lead - gap) / speed)
        }
      } else if (this.active && speed > 0.05 && gap < 2) demand = true
    }
    this.distance = distance
    this.occupied = distance <= 0
    const before = this.arm
    if (demand) this.clear = 0.75
    else this.clear = Math.max(0, this.clear - STEP)
    if (w.tick === 0) {
      // Reconstruct the running-in phase: never start with a raised arm
      // through a consist already on the island, even while stationary.
      this.elapsed = warningAge
      this.travel = clamp((warningAge - PRELIGHT) / DROP, 0, 1)
    } else if (this.clear > 0) {
      this.elapsed += STEP
      if (this.elapsed > PRELIGHT) this.travel = Math.min(1, this.travel + STEP / DROP)
    } else this.travel = Math.max(0, this.travel - STEP / LIFT)
    this.active = this.clear > 0 || this.travel > 0
    if (!this.active) this.elapsed = 0
    this.arm = smoothstep(0, 1, this.travel)
    const flash = this.active ? Math.floor(w.tick / 30) & 1 : -1
    if (flash !== this.flash || before !== this.arm) this.dirty = true
    this.flash = flash
    const rate = w.tick ? (this.arm - before) / STEP : 0
    for (const gate of this.gates) {
      if (gate.unseat(w, UNSUPPORTED)) this.dirty = true
      if (!gate.blade.gone && (before !== this.arm || gate.heel.spin.x)) gate.pose(this.arm, rate)
    }
  }
}

// Locate a witness on a thin member even for a fast transverse sweep. The
// distance to a convex box divided by a positive linear radius has a single
// minimum interval. Bisect its derivative only after both broad phases pass.
function witness(p: Piece, event: DamageEvent, a: V3, d: V3, point: V3): void {
  p.local(event.from, a)
  if (event.to) sub(p.local(event.to, d), a, d)
  else set(d, 0, 0, 0)
  const h = p.half, dr = event.endRadius - event.radius
  let lo = 0, hi = 1
  for (let i = 0; i < 18; i++) {
    const t = (lo + hi) / 2
    const x = a.x + t * d.x, y = a.y + t * d.y, z = a.z + t * d.z
    set(point, clamp(x, -h.x, h.x), clamp(y, -h.y, h.y), clamp(z, -h.z, h.z))
    if (!event.to) break
    const u = x - point.x, v = y - point.y, w = z - point.z
    const gap = u * u + v * v + w * w
    if (!gap) break
    if ((u * d.x + v * d.y + w * d.z) * (event.radius + dr * t) > gap * dr) hi = t
    else lo = t
  }
  add(rotate(p.rotation, point, point), p.position, point)
}

export class Crossings implements RaySource, DamageReceiver {
  private readonly circuits: Circuit[]
  readonly crossings: readonly CrossingState[]
  private readonly ray = { origin: v3(), direction: v3(), range: 0 }
  private readonly point = v3()
  private readonly impulse = v3()
  private retained?: Batch[]

  constructor(private readonly w: World) {
    this.crossings = this.circuits = crossings.map(({ z, half }) => new Circuit(w, z, half))
  }

  step(cars: readonly WagonView[]): void {
    for (const c of this.circuits) c.step(this.w, cars)
  }

  trace(ray: Ray, nearest: RayHit): void {
    const local = this.ray, normal = this.point
    for (const c of this.circuits) {
      const { bounds } = c
      if (raySphere(ray, bounds.center, bounds.radius) > nearest.distance) continue
      for (const gate of c.gates) {
        if (gate.pedestal.gone || gate.pedestal.id === ray.ignore) continue
        for (let i = 0; i < gate.pieces.length; i++) {
          const p = gate.pieces[i]
          if (p.gone || raySphere(ray, p.position, p.radius) > nearest.distance) continue
          local.range = Math.min(ray.range, nearest.distance)
          p.local(ray.origin, local.origin)
          rotate(p.inverse, ray.direction, local.direction)
          const d = rayBox(local, p.low, p.half, normal)
          if (d !== Infinity) recordHit(ray, nearest, d, p.id, 'prop', i, rotate(p.rotation, normal, normal), p)
        }
      }
    }
  }

  applyDamage(event: DamageEvent, _damage: DamageSink): void {
    if (event.bearingWork === 0) return
    const radius = Math.max(event.radius, event.endRadius), end = event.to ?? event.from
    const { point, impulse, w } = this
    for (const c of this.circuits) {
      const { bounds } = c
      if (segmentDistanceSq(event.from, end, bounds.center) > (radius + bounds.radius) ** 2) continue
      for (const g of c.gates) {
        const id = g.pedestal.id
        if (g.pedestal.gone || id === event.source) continue
        if (event.bearingId === undefined || event.bearingId === id) {
          for (const p of g.pieces) {
            if (p.gone || segmentDistanceSq(event.from, end, p.position) > (radius + p.radius) ** 2) continue
            witness(p, event, this.ray.origin, this.ray.direction, point)
            const weight = damageWeight(event, point, 0, impulse)
            if (!weight) continue
            p.strength -= event.amount * weight + 6 * length(impulse)
            if (p.strength > 0) continue
            p.release(w, event, point, impulse)
            if (p === g.blade && !g.heel.gone) {
              set(g.heel.velocity, 0, 0, 0)
              set(g.heel.spin, 0, 0, 0)
            }
            w.effects.burst('chips', point, 0.25)
            c.dirty = true
          }
        }
        // Losing the common bed releases everything. Snapping the blade
        // alone leaves a braked counterweight and a working signal head.
        if (g.pedestal.gone) {
          for (const p of g.pieces) if (!p.gone) p.release(w, event)
        } else if (g.unseat(w, event)) c.dirty = true
        else if (g.heel.gone && !g.blade.gone) g.blade.release(w, event)
      }
    }
  }

  draw(frame: DrawFrame): void {
    for (const c of this.circuits) {
      if (this.retained !== frame.retained) frame.retained.push(c.page)
      if (c.dirty) {
        c.page.clear()
        for (const g of c.gates) g.append(c.page, c.flash)
        c.dirty = false
      }
      if (c.flash >= 0 && frame.sky.night > 0) {
        for (const g of c.gates) {
          if (g.mast.gone) continue
          const p = g.mast.position
          frame.lights.add(
            p.x + g.side * 0.39, p.y, p.z + g.side * (c.flash - 0.5) * CENTRES,
            4, 0xff1808, 0.85 * frame.sky.night,
          )
        }
      }
    }
    this.retained = frame.retained
  }
}
