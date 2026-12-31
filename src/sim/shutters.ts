import { gateBed, gateThickness, gateTop, gateWidth, gateX, leafZ } from '../city/drydock'
import { damageWeight, rayBox, recordHit, segmentDistanceSq } from '../core/damage'
import { clamp, distanceSq, quat, rotate, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import type { DrawFrame } from '../core/scene'
import { GRAVITY, STEP, waterLevel } from '../core/world'
import type {
  BodyView,
  DamageCause,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  Ray,
  RayHit,
  RaySource,
  World,
} from '../core/world'
import { RHO } from './basin'
import { shutterArt } from './shutter-art'

const HEIGHT = gateTop - gateBed
const X = gateThickness / 2
const Y = HEIGHT / 2
const Z = gateWidth / 2
const HALF = v3(X, Y, Z)
const MIN = v3(-X, -Y, -Z)
const SIZE = v3(gateThickness, HEIGHT, gateWidth)
const RADIUS = Math.hypot(X, Y, Z)

// Two 14 mm skins and the equivalent of 16 mm in welded webs and shoes.
// The compartments vent as the sill tears away; only steel displaces water.
const STEEL = HEIGHT * gateWidth * (2 * 0.014 + 0.016)
const MASS = STEEL * 7.85
// The shoe rocks on either outer toe of its bed casting. The near corner
// lifts through a 16 mm compression seal; the shoe clears its 320 mm return
// when that same corner rises past the lip. No hinge remains after that.
const TOE = X + 0.72
const SEAL = 0.016
const EXIT = Math.asin(0.32 / (TOE - X))
const INERTIA = MASS * ((HEIGHT * HEIGHT) / 3 + (X * X) / 3 + TOE * TOE)

// M24 tensile area, 355 MPa steel, 450 mm free length in the anchor pocket.
// The shoe draws the studs over a sector of radius (toe - stud). A yielded
// shank goes slack on unloading. Only new draw spends more of its ductility.
const YIELD = 353e-6 * 355000
const DRAW = 0.45 * 0.16
class Stud {
  drawn = 0
  limit = DRAW

  constructor(
    readonly x: number,
    readonly z: number,
  ) {}
}

class Caisson implements BodyView {
  readonly kind = 'structure'
  readonly mass = MASS
  readonly radius = RADIUS
  readonly clearanceBox = v3(X, Y, Z)
  readonly position: V3
  readonly velocity = v3()
  readonly rotation = quat()
  readonly inverse = quat()
  readonly cause = { id: 0, instigator: 0 }
  readonly studs: Stud[] = []
  readonly clean
  skin
  crest = gateTop
  angle = 0 // positive opens to +X, i.e. clockwise about Z
  speed = 0
  sin = 0
  cos = 1

  constructor(
    readonly index: number,
    readonly id: number,
  ) {
    this.position = v3(gateX, (gateTop + gateBed) / 2, leafZ(index))
    this.clean = this.skin = shutterArt(index, false)
    for (let z = -1; z <= 1; z++) {
      this.studs.push(new Stud(-0.19, z * 2.4), new Stud(0.19, z * 2.4))
    }
  }

  fit(): void {
    const { angle, speed, position, rotation, inverse } = this
    const toe = Math.sign(angle) * TOE
    const s = (this.sin = Math.sin(angle))
    const c = (this.cos = Math.cos(angle))
    this.clearanceBox.x = X * c + Y * Math.abs(s)
    this.clearanceBox.y = Y * c + X * Math.abs(s)
    position.x = gateX + toe * (1 - c) + Y * s
    position.y = gateBed + toe * s + Y * c
    set(this.velocity, speed * (position.y - gateBed), speed * (gateX + toe - position.x), 0)
    rotation.z = -(inverse.z = Math.sin(angle / 2))
    rotation.w = inverse.w = Math.cos(angle / 2)
  }

  local(p: Readonly<V3>, out: V3): V3 {
    return rotate(this.inverse, sub(p, this.position, out), out)
  }
}

// Moment of normal pressure on one three-metre strip about the bed toe.
// Integrate rho*g*(head - u*cos(angle))*u along the wetted plate. A wave
// above the crown still loads the whole skin; a dry post contributes zero.
function moment(level: number, bottom: number, cos: number): number {
  const head = level - bottom
  if (head <= 0) return 0
  const length = Math.min(HEIGHT, head / cos)
  return RHO * GRAVITY * Z * length * length * (head / 2 - (cos * length) / 3)
}

// Between consecutive slab crossings the squared distance from the swept
// axis to this box is quadratic. Minimise distance / tapered radius there,
// rather than testing the centre of the leaf or scoring every crossed rib.
function nextPlane(p: number, d: number, half: number, t: number): number {
  if (!d) return 1
  const near = ((d > 0 ? -half : half) - p) / d
  if (near > t) return near
  const far = ((d > 0 ? half : -half) - p) / d
  return far > t ? far : 1
}

function sweep(a: V3, d: V3, radius: number, dr: number): number {
  let best = Infinity
  let time = 0
  let t = 0
  while (t < 1) {
    const end = Math.min(
      1,
      nextPlane(a.x, d.x, X, t),
      nextPlane(a.y, d.y, Y, t),
      nextPlane(a.z, d.z, Z, t),
    )
    const middle = (t + end) / 2
    let aa = 0,
      ab = 0,
      bb = 0
    for (let i = 0; i < 3; i++) {
      const k = i === 0 ? 'x' : i === 1 ? 'y' : 'z'
      const p = a[k] + d[k] * middle
      if (Math.abs(p) <= HALF[k]) continue
      const delta = a[k] - Math.sign(p) * HALF[k]
      aa += delta * delta
      ab += delta * d[k]
      bb += d[k] * d[k]
    }
    if (!aa && !bb) return t
    const slope = bb * radius - ab * dr
    const mid = slope > 0 ? (aa * dr - ab * radius) / slope : t
    for (let i = 0; i < 3; i++) {
      const u = i === 0 ? t : i === 1 ? end : mid
      if (i === 2 && (u <= t || u >= end)) continue
      const gap = aa + u * (2 * ab + u * bb)
      if (gap <= 0) return u
      const ratio = gap / (radius + dr * u) ** 2
      if (ratio < best) {
        time = u
        best = ratio
      }
    }
    t = end
  }
  return time
}

export class Shutters implements RaySource, DamageReceiver {
  revision = 0
  private readonly leaves: Caisson[]
  private readonly ray = { origin: v3(), direction: v3(), range: 0 }
  private readonly normal = v3()
  private readonly point = v3()
  private readonly impulse = v3()
  private readonly bolt = v3()

  constructor(private readonly world: World) {
    this.leaves = [0, 1, 2].map((index) => new Caisson(index, world.allocateId()))
  }

  id(index: number): number {
    return this.leaves[index].id
  }

  crest(index: number): number {
    return this.leaves[index].crest
  }

  cause(index: number): Readonly<DamageCause> {
    return this.leaves[index].cause
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    const reach = (radius + RADIUS) ** 2
    for (const leaf of this.leaves) {
      if (leaf.crest !== -Infinity && distanceSq(center, leaf.position) <= reach) visit(leaf)
    }
  }

  trace(ray: Ray, nearest: RayHit): void {
    const local = this.ray
    for (const leaf of this.leaves) {
      if (leaf.crest === -Infinity || ray.ignore === leaf.id) continue
      local.range = Math.min(ray.range, nearest.distance)
      if (distanceSq(ray.origin, leaf.position) > (local.range + RADIUS) ** 2) continue
      leaf.local(ray.origin, local.origin)
      rotate(leaf.inverse, ray.direction, local.direction)
      const d = rayBox(local, MIN, HALF, this.normal)
      if (d !== Infinity) {
        rotate(leaf.rotation, this.normal, this.normal)
        recordHit(ray, nearest, d, leaf.id, 'structure', 0, this.normal, leaf)
        if (nearest.id !== leaf.id || nearest.distance !== d) continue
        // The toe constrains translation. A hit just above the bed sees
        // more resistance than a blow high on the same rocking leaf.
        // firstHit writes the accepted world point only after every
        // receiver has run. The old point belongs to the previous cast.
        const arm = ray.origin.y + ray.direction.y * d - gateBed
        const dx = ray.origin.x + ray.direction.x * d - gateX
        const inward = dx * this.normal.y - arm * this.normal.x
        const side = Math.sign(leaf.angle || leaf.speed || inward)
        const dy = side * TOE - dx
        const lever = inward - side * TOE * this.normal.y
        set(nearest.velocity, arm * leaf.speed, dy * leaf.speed, 0)
        nearest.mass =
          !leaf.angle && !leaf.speed && side * lever <= 0 ? Infinity : INERTIA / (lever * lever)
      }
    }
  }

  draw(frame: DrawFrame): void {
    for (const leaf of this.leaves) {
      if (leaf.crest !== -Infinity)
        frame.dynamic.appendTransformed(leaf.skin, leaf.position, leaf.rotation)
    }
  }

  private rupture(leaf: Caisson, stud: Stud): void {
    stud.limit = 0
    const at = set(this.bolt, gateX + stud.x, gateBed + stud.drawn, leaf.position.z + stud.z)
    this.world.effects.burst('sparks', at, 0.32)
  }

  private wear(leaf: Caisson): void {
    if (leaf.skin !== leaf.clean) return
    leaf.skin = shutterArt(leaf.index, true)
    this.world.effects.sound('stress', leaf.position, 0.68)
  }

  applyDamage(event: DamageEvent, _damage: DamageSink): void {
    // A bearing packet is a spend from an arrested body. Unlike a pure
    // signed draw, zero work here leaves no mechanical drive to transfer.
    if (event.bearingWork === 0) return
    const end = event.to ?? event.from
    const reach = (RADIUS + Math.max(event.radius, event.endRadius)) ** 2
    const { point, impulse } = this
    for (const leaf of this.leaves) {
      if (
        leaf.crest === -Infinity ||
        leaf.id === event.source ||
        (event.bearingId !== undefined && event.bearingId !== leaf.id) ||
        segmentDistanceSq(event.from, end, leaf.position) > reach
      )
        continue
      const a = leaf.local(event.from, this.ray.origin)
      if (event.to) {
        const d = leaf.local(end, this.ray.direction)
        sub(d, a, d)
        const t = sweep(a, d, event.radius, event.endRadius - event.radius)
        a.x += t * d.x
        a.y += t * d.y
        a.z += t * d.z
      }
      const x = clamp(a.x, -X, X),
        y = clamp(a.y, -Y, Y),
        z = clamp(a.z, -Z, Z)
      const touching = (a.x - x) ** 2 + (a.y - y) ** 2 + (a.z - z) ** 2 < 1e-16
      rotate(leaf.rotation, set(point, x, y, z), point)
      point.x += leaf.position.x
      point.y += leaf.position.y
      point.z += leaf.position.z
      const weight = damageWeight(event, point, 0, impulse)
      if (!weight) continue
      // Radial source on the skin: resolve the singular ray into the nearest
      // face, not out of it, and never invent a direction at the mid-plane.
      if (touching && !event.direction && event.impulse) {
        const ix = X - Math.abs(x),
          iy = Y - Math.abs(y),
          iz = Z - Math.abs(z)
        const j = -weight * event.impulse
        set(
          impulse,
          ix <= iy && ix <= iz ? Math.sign(x) * j : 0,
          iy < ix && iy <= iz ? Math.sign(y) * j : 0,
          0,
        )
        rotate(leaf.rotation, impulse, impulse)
      }

      // Generalised impulse at the actual witness. A downward hit on a
      // seated shoe loads the casting in compression, not a phantom hinge.
      const torque = (point.y - gateBed) * impulse.x - (point.x - gateX) * impulse.y
      const side = Math.sign(leaf.angle || leaf.speed || torque)
      const push = torque + side * TOE * impulse.y
      const before = leaf.speed
      let after = before + push / INERTIA
      if (!leaf.angle && after * side < 0) after = 0
      let work = weight * (event.bearingWork ?? event.amount)
      // A signed pull supplies impulse alone. When the blow also quotes
      // work, first pay for the change of kinetic energy from that one bill.
      const gain = 0.5 * INERTIA * (after * after - before * before)
      if (work > 0 && gain > work)
        after = Math.sign(after) * Math.sqrt(before * before + (2 * work) / INERTIA)
      work -= Math.max(0, gain)
      leaf.speed = after
      let effective = before !== after
      // Only direct contact can cut the welded seat. The two end frames
      // and centre web share a third of the residual work (the skins take
      // the rest); the eccentric reaction biases the near row. Never spend
      // a spent stud's share again on its neighbour.
      if (touching && work > 0) {
        for (const stud of leaf.studs) {
          if (!stud.limit) continue
          const share = (1 + (z * stud.z) / (Z * 2.4)) / leaf.studs.length
          if (share <= 0) continue
          stud.limit -= (share * work) / (3 * YIELD)
          if (stud.drawn >= stud.limit) this.rupture(leaf, stud)
          effective = true
        }
        if (effective) this.wear(leaf)
      }
      if (effective) {
        leaf.cause.id = event.id
        leaf.cause.instigator = event.instigator
      }
    }
  }

  // Piecewise constant torque in the fixed step. Split only at a physical
  // transition: slack taken up, fracture, arrest, seating or shoe exit.
  // Integrating to each boundary charges exactly F * new draw, even if a
  // single closing impulse is large enough to tear every anchor in one tick.
  private rock(leaf: Caisson, pressure: number): void {
    const side = Math.sign(leaf.angle || leaf.speed || pressure)
    if (!side) return
    let angle = Math.abs(leaf.angle)
    let speed = side * leaf.speed
    const drive = side * pressure + MASS * GRAVITY * (Y * Math.abs(leaf.sin) - TOE * leaf.cos)
    let time = STEP
    while (time > 0) {
      const opening = speed > 0 || (!speed && drive > 0)
      let stop = opening ? EXIT : 0
      let torque = drive
      if (opening) {
        for (const stud of leaf.studs) {
          if (!stud.limit) continue
          const arm = TOE - side * stud.x
          if (angle * arm + 1e-12 < stud.drawn) stop = Math.min(stop, stud.drawn / arm)
          else {
            torque -= YIELD * arm
            stop = Math.min(stop, stud.limit / arm)
          }
        }
      }
      if (!speed && (opening ? torque <= 0 : !angle || torque >= 0)) break
      const acceleration = torque / INERTIA
      const arrest = acceleration * speed < 0 ? -speed / acceleration : Infinity
      const dt = Math.min(time, arrest)
      const next = dt === arrest ? 0 : speed + acceleration * dt
      const advance = ((speed + next) * dt) / 2
      if (Math.abs(advance) >= Math.abs(stop - angle)) {
        const exit = Math.sqrt(Math.max(0, speed * speed + 2 * acceleration * (stop - angle)))
        time -= (2 * Math.abs(stop - angle)) / (Math.abs(speed) + exit)
        speed = opening ? exit : -exit
        angle = stop
      } else {
        speed = next
        angle += advance
        time -= dt
      }
      if (!angle) {
        speed = 0 // inelastic return to the seat, no bounce onto the other toe
        break
      }
      if (opening) {
        for (const stud of leaf.studs) {
          if (!stud.limit) continue
          stud.drawn = Math.max(stud.drawn, angle * (TOE - side * stud.x))
          if (stud.drawn >= stud.limit - 1e-12) this.rupture(leaf, stud)
        }
        if (angle * (TOE - X) > SEAL) this.wear(leaf)
        if (angle === EXIT) break
      }
    }
    if (!leaf.angle && !angle && !leaf.speed) return
    leaf.angle = side * angle
    leaf.speed = side * speed
    leaf.fit()
  }

  step(): void {
    const w = this.world
    for (const leaf of this.leaves) {
      if (leaf.crest === -Infinity) continue
      const z = leaf.position.z
      const westN = waterLevel(w, gateX - 1.5, z - 1.5)
      const westS = waterLevel(w, gateX - 1.5, z + 1.5)
      const eastN = waterLevel(w, gateX + 1.5, z - 1.5)
      const eastS = waterLevel(w, gateX + 1.5, z + 1.5)
      const base = gateBed + TOE * Math.abs(leaf.sin)
      const c = leaf.cos
      const pressure =
        moment(westN, base, c) -
        moment(eastN, base, c) +
        moment(westS, base, c) -
        moment(eastS, base, c)
      this.rock(leaf, pressure)
      let crest = gateTop
      if (Math.abs(leaf.angle) === EXIT) {
        crest = -Infinity
        w.spawnDebris({
          material: 'steel',
          skin: leaf.skin,
          mass: MASS,
          displacement: STEEL,
          size: SIZE,
          position: leaf.position,
          rotation: leaf.rotation,
          velocity: leaf.velocity,
          spin: v3(0, 0, -leaf.speed),
          cause: leaf.cause,
        })
        w.effects.sound('rebar', leaf.position, 0.94)
      } else if (leaf.angle) {
        const s = Math.abs(leaf.sin)
        const crown = gateBed + (TOE + X) * s + HEIGHT * leaf.cos
        const head = Math.min(crown, Math.max(westN, westS, eastN, eastS))
        const gap = (TOE - X) * s - SEAL
        // The solver sees an equivalent submerged depth over its crest.
        // A dry throat has no submerged slot; a partly wet one cannot pass
        // more than the water actually above the bed. No volume is emitted.
        crest = gap > 0 && head > gateBed ? Math.max(gateBed, head - gap) : crown
      }
      if (crest !== leaf.crest) {
        leaf.crest = crest
        this.revision++
      }
    }
  }
}
