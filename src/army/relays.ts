import {
  damageWeight,
  rayBox,
  raySphere,
  recordHit,
  segmentDistanceSq,
  segmentT,
} from '../core/damage'
import {
  add,
  alignY,
  axisAngle,
  clamp,
  copy,
  distanceSq,
  length,
  quat,
  quatMul,
  rng,
  rotate,
  scale,
  set,
  sub,
  TAU,
  v3,
  yawQuat,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { STOREY } from '../core/world'
import type { BodyView, BuildingSpec, DamageEvent, Ray, RayHit, World } from '../core/world'
import { Compound } from '../sim/compound'
import type { Battery, Relay } from './squad'

const METAL = Material.Metal,
  PAINT = Material.Paint
const SHELL = 0xdedbd0,
  SIGNAL = 0xe13e1e,
  IRON = 0x3d4749,
  ZINC = 0xa2a499
const COPPER = 0xbb5b33,
  INSULATOR = 0x241f21,
  AMBER = 0xff8a26
const HEIGHT = 4.5
const Z = v3(0, 0, 1)

interface Member {
  position: V3
  rotation: Quat
  size: V3
  mass: number
}

interface Head {
  model: Batch
  members: Member[]
}

let head: Head | undefined

// The welded sections serve three purposes: visible iron, occupied hit boxes
// and the individual bodies released on failure. Windings and trim ride them.
function buildHead(): Head {
  const model = new Batch(384)
  const members: Member[] = []
  function member(position: V3, size: V3, rotation: Quat, color: number, mass: number) {
    members.push({ position, size, rotation, mass })
    model.rotatedBox(
      position.x,
      position.y,
      position.z,
      size.x,
      size.y,
      size.z,
      rotation,
      color,
      color === SHELL ? PAINT : METAL,
    )
  }

  // Two exposed copper runs on each face, separated by a black dielectric.
  // The centre remains open except for the pickup and its mounting cross.
  const n = 24
  const pitch = TAU / n
  for (let i = 0; i < n; i++) {
    const t = i * pitch,
      x = Math.cos(t),
      y = Math.sin(t)
    const q = axisAngle(Z, t)
    const rim = (r: number, width: number, z: number, depth: number, color: number) => {
      model.rotatedBox(
        x * r,
        y * r,
        z,
        width,
        2 * r * Math.tan(pitch / 2) + 0.025,
        depth,
        q,
        color,
        color === INSULATOR ? Material.Rubber : METAL,
      )
    }
    member(v3(x * 3.72, y * 3.72, 0), v3(1.13, 1.03, 1.58), q, 0x753523, 0.82)
    rim(4.29, 0.11, 0, 1.2, SIGNAL)
    rim(3.15, 0.11, 0, 1.24, ZINC)
    for (let s = -1; s <= 1; s += 2) {
      rim(3.72, 0.98, s * 0.82, 0.15, INSULATOR)
      rim(3.46, 0.31, s * 0.91, 0.26, COPPER)
      rim(3.99, 0.32, s * 0.91, 0.26, 0xe27342)
      if (i % 3 === 0) {
        model.rotatedBox(x * 3.72, y * 3.72, s * 1.08, 1.23, 0.19, 0.16, q, ZINC, METAL)
        model.rotatedBox(x * 3.72, y * 3.72, s * 1.18, 0.37, 0.23, 0.12, q, IRON, METAL)
      }
    }
  }

  member(v3(), v3(1.86, 1.86, 1.84), quat(), IRON, 2.1)
  member(v3(0, -2.01, 0), v3(0.67, 2.2, 0.88), quat(), ZINC, 0.76)
  for (let s = -1; s <= 1; s += 2) {
    member(v3(s * 2.03, 0, 0), v3(2.24, 0.32, 0.48), quat(), IRON, 0.31)
    model.shape(Shape.Cylinder, 0, 0, s * 0.98, 1.83, 0.28, 1.83, SHELL, PAINT, alignY(0, 0, s))
    model.shape(Shape.Cylinder, 0, 0, s * 1.12, 1.48, 0.15, 1.48, SIGNAL, PAINT, alignY(0, 0, s))
    // The load is carried through a central bed, with outriggers clearing
    // the station's existing red perimeter collar at six metres.
    member(v3(s * 1.36, -4.13, 0), v3(2.72, 0.74, 4.82), quat(), IRON, 2.3)
    for (let k = -1; k <= 1; k += 2) {
      const x = s * 4.16,
        z = k * 2.09
      member(v3(x, -4.19, z), v3(2.88, 0.62, 1.56), quat(), ZINC, 1.35)
      model.box(x, -3.81, z, 2.86, 0.16, 1.58, SIGNAL, PAINT)
      const foot = v3(s * 4.92, -3.78, z)
      const joint = v3(s * 3.69, -0.48, k * 1.41)
      const d = sub(joint, foot)
      const q = alignY(d.x, d.y, d.z)
      const mid = scale(add(foot, joint), 0.5)
      member(mid, v3(0.88, length(d) + 0.2, 0.82), q, SHELL, 1.28)
      model.rotatedBox(mid.x, mid.y, mid.z, 0.92, 0.4, 0.87, q, SIGNAL, PAINT)
      model.box(joint.x, -0.34, k * 1.18, 1.05, 1.39, 1.13, SHELL, PAINT)
      model.box(joint.x, -0.37, k * 1.78, 0.72, 0.8, 0.1, IRON, METAL)
      model.box(joint.x, 0.41, k * 1.4, 0.66, 0.17, 0.54, IRON, METAL)
      // Pair of insulated return hoses, bent through a bus block at the bed.
      for (let j = 0; j < 2; j++) {
        const line = k * (1.48 + 0.34 * j)
        const bend = v3(s * (2.01 + 0.3 * j), -3.18, line)
        model.beamBetween(v3(s * 3.5, -0.78, k * 1.31), bend, 0.23, INSULATOR, Material.Rubber)
        model.beamBetween(bend, v3(s * 0.68, -3.43, line), 0.24, COPPER)
      }
      model.box(2.17 * s, -3.52, 1.66 * k, 0.95, 0.62, 0.84, IRON, METAL)
      model.box(s * 0.66, -3.56, k * 1.69, 0.48, 0.45, 0.87, ZINC, METAL)
    }
    for (let j = -4; j <= 4; j++) model.box(j * 0.54, -4.1, s * 2.44, 0.34, 0.42, 0.1, ZINC, METAL)
  }
  return { model, members }
}

class Section implements Member {
  readonly position: V3
  readonly rotation: Quat
  readonly inverse: Quat
  readonly size: V3
  readonly mass: number
  readonly lo: V3
  readonly hi: V3

  constructor(member: Member, center: V3, yaw: Quat) {
    this.position = add(rotate(yaw, member.position), center)
    const q = (this.rotation = quatMul(yaw, member.rotation))
    this.inverse = quat(-q.x, -q.y, -q.z, q.w)
    this.size = member.size
    this.mass = member.mass
    this.lo = scale(member.size, -0.5)
    this.hi = scale(member.size, 0.5)
  }

  local(point: Readonly<V3>, out: V3): V3 {
    return rotate(this.inverse, sub(point, this.position, out), out)
  }
}

export class Coil implements Relay, BodyView {
  readonly id: number
  readonly site: number
  readonly position: V3
  readonly velocity = v3()
  readonly kind = 'prop'
  readonly radius = 7.9
  readonly mass: number
  readonly maxHp: number
  hp: number
  private readonly roof: number
  private readonly anchors: V3[] = []
  private readonly lamps: V3[] = []
  private readonly lenses: V3[] = []
  private readonly face: Quat
  private readonly parts: Section[]
  private readonly body: Batch
  private readonly probe = { origin: v3(), direction: v3(), range: 0 }
  private readonly sample = v3()
  private readonly normal = v3()
  private readonly impulse = v3()
  private readonly cause = { id: 0, instigator: 0 }

  constructor(
    private readonly world: World,
    site: BuildingSpec,
    readonly key: Battery,
  ) {
    this.id = world.allocateId()
    this.site = site.id
    this.hp = this.maxHp = key === 'repeater' ? 600 : 900
    this.roof = site.baseY + site.floors * STOREY
    const p = (this.position = v3(site.x, this.roof + HEIGHT, site.z))
    const yaw = yawQuat(site.yaw)
    this.face = quatMul(yaw, alignY(0, 0, 1))
    const at = (x: number, y: number, z: number) => add(p, rotate(yaw, v3(x, y, z)))
    // A centreline can sit on a joint. Probe each distinct tile under the
    // four tie-downs rather than rounding toward an arbitrary side of it.
    for (let x = -1; x <= 1; x += 2) {
      this.lenses.push(at(0, 0, x * 1.21))
      for (let z = -1; z <= 1; z += 2) {
        this.lamps.push(at(x * 3.69, 0.69, z * 1.4))
        if ((x < 0 || site.baysX % 2 === 0) && (z < 0 || site.baysZ % 2 === 0))
          this.anchors.push(at(x * 1.56, -HEIGHT, z * 1.56))
      }
    }
    const { model, members } = (head ??= buildHead())
    this.parts = members.map((m) => new Section(m, p, yaw))
    this.mass = this.parts.reduce((sum, part) => sum + part.mass, 0)
    this.body = new Batch(model.count)
    this.body.bounds = { center: p, radius: this.radius }
    this.body.appendTransformed(model, p, yaw)
  }

  overlaps(center: Readonly<V3>, radius: number): boolean {
    return this.hp > 0 && distanceSq(this.position, center) <= (radius + this.radius) ** 2
  }

  trace(ray: Ray, nearest: RayHit): void {
    if (!this.hp || ray.ignore === this.id) return
    const r = this.probe
    r.range = Math.min(nearest.distance, ray.range)
    const entry = raySphere(ray, this.position, this.radius)
    if (entry === Infinity || entry > r.range) return
    for (let i = 0; i < this.parts.length; i++) {
      const part = this.parts[i]
      part.local(ray.origin, r.origin)
      rotate(part.inverse, ray.direction, r.direction)
      const distance = rayBox(r, part.lo, part.hi, this.normal)
      if (distance === Infinity) continue
      r.range = distance
      rotate(part.rotation, this.normal, this.normal)
      recordHit(ray, nearest, distance, this.id, this.kind, i, this.normal, this)
    }
  }

  strike(event: DamageEvent): void {
    if (!this.hp || event.source === this.id) return
    const radius = this.radius + Math.max(event.radius, event.endRadius)
    if (segmentDistanceSq(event.from, event.to ?? event.from, this.position) > radius * radius)
      return
    // Closest point on each occupied section. A direct hit on a face gets
    // full strength, not distance falloff from the middle of the assembly.
    const { origin: a, direction: b } = this.probe
    const p = this.sample
    let strongest = 0
    for (const part of this.parts) {
      part.local(event.from, a)
      if (event.to) part.local(event.to, b)
      else copy(a, b)
      set(p, 0, 0, 0)
      for (let j = 0; j < (event.to ? 2 : 1); j++) {
        const t = event.to ? segmentT(a, b, p) : 0
        p.x = clamp(a.x + (b.x - a.x) * t, part.lo.x, part.hi.x)
        p.y = clamp(a.y + (b.y - a.y) * t, part.lo.y, part.hi.y)
        p.z = clamp(a.z + (b.z - a.z) * t, part.lo.z, part.hi.z)
      }
      add(rotate(part.rotation, p, p), part.position, p)
      const weight = damageWeight(event, p, 0, this.normal)
      if (weight > strongest) {
        strongest = weight
        copy(this.normal, this.impulse)
        if (weight === 1) break
      }
    }
    if (!strongest) return
    this.cause.id = event.id
    this.cause.instigator = event.instigator
    const before = this.hp
    this.hp -= strongest * event.amount
    if (this.hp < 1e-6) this.hp = 0
    else if (Math.ceil(this.hp / 300) < Math.ceil(before / 300)) {
      this.world.effects.burst('sparks', this.position, 1.1)
      this.world.effects.sound('stress', this.position, 0.85, 1.25)
    }
  }

  // Called after support transfers, once per wave. A falling slab crossing
  // the old roof elevation cannot hold the live aerial up for another tick.
  settle(): boolean {
    if (!this.body.visible) return false
    if (this.hp > 0) {
      for (const p of this.anchors) {
        if (this.world.structures.bearingHeight(p.x, p.z, this.roof + 0.01) >= this.roof - 0.01)
          continue
        this.hp = 0
        set(this.impulse, 0, 0, 0)
        // Use the actual severed site's damage chain, not a player ID or a
        // fresh root for every piece. The compound ID may already have changed.
        this.world.nearby(
          p,
          HEIGHT,
          (body) => {
            if (
              body instanceof Compound &&
              body.grid.spec.id === this.site &&
              body.cause.id > this.cause.id
            ) {
              this.cause.id = body.cause.id
              this.cause.instigator = body.cause.instigator
            }
          },
          'wreckage',
        )
        break
      }
      if (this.hp > 0) return false
    }
    this.body.visible = false
    this.release()
    return true
  }

  private release(): void {
    const { world, position, cause, impulse } = this
    const random = rng(world.options.seed, this.id)
    const velocity = v3(),
      spin = v3()
    scale(impulse, 1 / this.mass, impulse)
    for (const part of this.parts) {
      sub(part.position, position, velocity)
      scale(velocity, 0.8 + 0.55 * random(), velocity)
      velocity.y = 1.4 + 3.4 * random() + Math.max(0, velocity.y)
      velocity.z += (random() - 0.5) * 5
      add(velocity, impulse, velocity)
      set(spin, random() * 5 - 2.5, random() * 3 - 1.5, random() * 5 - 2.5)
      world.spawnDebris({
        material: 'steel',
        position: part.position,
        rotation: part.rotation,
        mass: part.mass,
        size: part.size,
        velocity,
        spin,
        cause,
      })
    }
    world.effects.burst('sparks', position, 2.4)
    world.effects.burst('blast', position, 0.95)
    world.effects.flash(position, 0xffcb83, 24, 12, 0.2)
    world.effects.shake(position, 1.6)
    world.effects.sound('crash', position, 1, 0.85)
  }

  draw(frame: DrawFrame): void {
    if (!this.hp) return
    if (!frame.retained.includes(this.body)) frame.retained.push(this.body)
    const phase = this.world.run.phase
    if (phase === 'roam' || phase === 'victory') return
    const t = frame.time * (this.hp <= 300 ? 15 : 7) + this.site
    const pulse = 0.5 + 0.5 * Math.cos(t)
    const color = this.key === 'repeater' ? AMBER : 0xff3816
    for (const p of this.lenses)
      frame.dynamic.shape(
        Shape.Cylinder,
        p.x,
        p.y,
        p.z,
        1.24,
        0.12,
        1.24,
        color,
        PAINT,
        this.face,
        4 + 8 * pulse,
      )
    for (let i = 0; i < this.lamps.length; i++) {
      const p = this.lamps[i]
      const warm = (i & 1) === 0
      frame.dynamic.shape(
        Shape.Ellipsoid,
        p.x,
        p.y,
        p.z,
        0.53,
        0.54,
        0.53,
        warm ? AMBER : SIGNAL,
        PAINT,
        undefined,
        1 + 13 * (warm ? pulse : 1 - pulse),
      )
    }
    const p = this.position
    frame.lights.add(p.x, p.y, p.z, 11, color, 2 + 4 * pulse)
  }
}
