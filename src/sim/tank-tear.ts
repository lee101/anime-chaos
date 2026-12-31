import {
  add, alignY, clamp, cross, dot, length, lengthSq, madd, quat, quatMul, rotate, scale, set, smoothstep,
  sub, TAU, v3, yawQuat,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { DamageCause, World } from '../core/world'
import type { Prop } from './fixtures'

// Scratch in the drum frame. Only the immutable, chunk-local skins escape.
class Plate {
  readonly arm = v3()
  readonly turn = quat()
  readonly localSpin = v3()
  readonly localVelocity = v3()
  readonly hinge = v3()
  drive = 0
  skin?: Batch
}

// The four quadrants are fixed to the roof fabrication frame, not the
// impact azimuth. Both halves of an axial breather ride the same sheet.
function quadrant(x: number, z: number, distance: number): number {
  if (distance < 0.01) return 0
  return Math.abs(x) > Math.abs(z) ? (x < 0 ? 1 : 3) : (z < 0 ? 2 : 0)
}

class Band {
  bottom = 0
  top = 0
  rise = 0
  tag = 0
  finish = 0
}

export class TankTear {
  private readonly plates: Plate[] = []
  private readonly bands: Band[] = []
  private readonly hit = v3()
  private readonly push = v3()
  private readonly moment = v3()
  private readonly roll = v3()
  private readonly point = v3()
  private readonly velocity = v3()
  private readonly spin = v3()
  private readonly size = v3()
  private readonly sheet = v3()
  private readonly normal = v3()
  private readonly inverse = quat()
  private readonly rotation = quat()
  private readonly fitting = quat()
  private readonly facetPitch = quat()

  constructor(private readonly gauge: number) {}

  release(
    world: World, p: Prop, center: V3, frame: Quat, drum: V3, at: V3, retained: V3,
    footprint: number, cause: DamageCause,
  ): void {
    const { inverse, hit, push, point, moment, roll, spin, velocity, rotation, size, plates } = this
    scale(frame, -1, inverse)
    inverse.w = frame.w
    rotate(inverse, sub(at, center, point), hit)
    rotate(inverse, retained, push)
    const radius = drum.x / 2, height = drum.y
    const columns = Math.max(6, Math.ceil(TAU * radius / 4))
    const rows = Math.min(3, Math.ceil(height / 5)), count = columns * rows
    const angle = TAU / columns, pitch = height / rows
    const roof = this.cutRoof(p, center, radius, height, count)
    const wallPart = (1 - roof) / count, roofPart = roof / 4
    const total = roof ? count + 4 : count
    const distance = Math.hypot(hit.x, hit.z)
    const crown = roof && hit.y > height / 2 && distance < radius
    const leaf = roof ? count + quadrant(hit.x, hit.z, distance) : -1
    const focus = (crown ? 1 : smoothstep(0, radius, distance)) * (1 - smoothstep(0, radius, footprint))
    const seam = focus && !crown ? Math.atan2(-hit.x, hit.z) : 0
    // Bound the rolled surface, not a solid wedge. Inset the corners at the
    // inner radius so neighbouring proxies aren't born interpenetrating.
    const inside = radius * Math.cos(angle / 2) - 0.04
    const depth = radius + 0.04 - inside, reach = inside + depth * 0.5
    set(size, 2 * inside * Math.tan(angle / 2) - 0.03, pitch * 0.996, depth)
    const xx = size.x ** 2 / 12, yy = size.y ** 2 / 12, zz = depth ** 2 / 12
    // The head moves the dry centroid upwards. The four tilted squares
    // cancel products of inertia, but not the parallel-axis terms.
    let axial = reach ** 2 + xx + zz
    let transverse = axial / 2 + yy + (height ** 2 - pitch ** 2) / 12
    let cy = 0
    if (roof) {
      const { arm } = plates[count]
      cy = roof * arm.y
      const a = this.sheet.x ** 2 / 12, b = this.sheet.y ** 2 / 12
      const polar = a + b + (a - b) * this.normal.y ** 2
      const across = (4 * a + 2 * b - polar + arm.z ** 2) / 2
      axial += roof * (polar + arm.z ** 2 - axial)
      transverse += roof * (across - transverse) + cy * (arm.y - cy)
    }
    cross(set(point, hit.x, hit.y - cy, hit.z), push, moment)
    set(roll, moment.x / transverse, moment.y / axial, moment.z / transverse)
    const speed2 = lengthSq(push), rigid = speed2 + dot(roll, moment)
    const rowAt = clamp((hit.y + height / 2) / pitch - 0.5, 0, rows - 1)
    for (let column = 0; column < columns; column++) {
      const bearing = seam + (column + 0.5) * angle
      const edge = column === 0 || column === columns - 1
      for (let row = 0; row < rows; row++) {
        const plate = (plates[column * rows + row] ??= new Plate())
        const { arm, turn } = plate
        yawQuat(bearing, turn)
        const y = pitch * (row + 0.5) - height / 2
        rotate(turn, set(arm, 0, y, reach), arm)
        // The second response puts the SAME impulse at the two torn lips.
        // Share it between adjoining courses when the blow spans a weld.
        plate.drive = edge && focus && !crown ? 0.5 * Math.max(0, 1 - Math.abs(row - rowAt)) : 0
      }
    }
    let direct = 0, fastest = 0, twist = 0
    if (focus && speed2) {
      if (crown) plates[leaf].drive = 1
      for (let i = 0; i < total; i++) {
        const plate = plates[i]
        const { drive, localVelocity, localSpin } = plate
        if (!drive && i !== leaf) continue
        const part = i < count ? wallPart : roofPart
        scale(push, drive / part, localVelocity)
        if (!drive) {
          set(localSpin, 0, 0, 0)
          continue
        }
        cross(sub(hit, plate.arm, point), localVelocity, moment)
        this.angular(plate, i < count ? size : this.sheet, localSpin)
        direct += part * (lengthSq(localVelocity) + dot(moment, localSpin))
      }
      if (roof && !crown && plates[rows - 1].drive) {
        direct -= this.unseat(
          plates[rows - 1], plates[count - 1], plates[leaf], wallPart, roofPart, radius, height,
        )
      }
      for (let i = 0; i < total; i++) {
        const plate = plates[i]
        if (!plate.drive && i !== leaf) continue
        fastest = Math.max(fastest, length(plate.localVelocity))
        twist = Math.max(twist, length(plate.localSpin))
      }
    }
    const rings = this.dress(p, center, radius, height, seam, columns, rows, roof)
    // A projecting steel hoop resists a local hinge. Weight its additional
    // plastic section (depth squared) by the intercepted fraction of the
    // strike. Paint alone follows the dent without stiffening the wall.
    let resistance = 1
    if (focus) {
      const patch = Math.max(footprint, this.gauge)
      for (let i = 0; i < rings; i++) {
        const band = this.bands[i]
        if (((band.tag >>> 24) & 15) !== Material.Metal) continue
        const overlap = Math.min(hit.y + patch, band.top) - Math.max(hit.y - patch, band.bottom)
        if (overlap > 0) resistance += (overlap / (2 * patch)) * (band.rise / this.gauge) ** 2
      }
    }
    const dent = focus / Math.sqrt(resistance)
    // Both fields have identical P and L. Their difference is orthogonal
    // to rigid motion, so its energy scales as blend². Spend at most two
    // translation energies on denting (the fixed foot retained 1/4 speed).
    // Limit the whole mode, never clamp one lip and unbalance the shell.
    let blend = 0
    if (direct > rigid) {
      const speed = Math.sqrt(speed2)
      const extent = Math.max(Math.hypot(reach, (height - pitch) / 2 + cy),
        roof ? Math.hypot(plates[count].arm.z, plates[count].arm.y - cy) : 0)
      const maxRigid = speed + length(roll) * extent
      blend = dent * Math.min(
        1, Math.sqrt((2 * speed2) / (direct - rigid)),
        Math.max(0, 26 - maxRigid) / fastest,
        Math.max(0, 6 - length(roll)) / Math.max(1, twist),
      )
    }
    const tag = p.member.words[p.offset + 7], finish = p.member.data[p.offset + 3]
    const outward = hit.x * push.x + hit.z * push.z > 0
    for (let i = 0; i < total; i++) {
      const plate = plates[i]
      const { arm, turn, drive, localSpin, localVelocity } = plate
      const skin = plate.skin ?? new Batch(7 + 3 * rings)
      plate.skin = undefined
      if (i < count) {
        const fold = dent * (i < rows ? 1 : -1) * (2 * drive)
        this.rollPlate(skin, tag, finish, rings, radius, reach, angle, arm.y, size.y, fold, outward,
          i % rows === rows - 1)
      }
      set(point, arm.x, arm.y - cy, arm.z)
      add(push, cross(roll, point, velocity), velocity)
      scale(velocity, 1 - blend, velocity)
      scale(roll, 1 - blend, spin)
      if (blend && (drive || i === leaf)) {
        madd(velocity, localVelocity, blend, velocity)
        madd(spin, localSpin, blend, spin)
      }
      world.spawnDebris({
        material: 'steel', skin, size: i < count ? size : this.sheet, cause,
        mass: p.dryMass * (i < count ? wallPart : roofPart),
        position: add(center, rotate(frame, arm, point), point),
        rotation: quatMul(frame, turn, rotation),
        velocity: rotate(frame, velocity, velocity), spin: rotate(frame, spin, spin),
      })
    }
  }

  private angular(plate: Plate, s: V3, out: V3): void {
    const { turn } = plate
    scale(turn, -1, this.rotation)
    this.rotation.w = turn.w
    rotate(this.rotation, this.moment, out)
    out.x *= 12 / (s.y ** 2 + s.z ** 2)
    out.y *= 12 / (s.x ** 2 + s.z ** 2)
    out.z *= 12 / (s.x ** 2 + s.y ** 2)
    rotate(turn, out, out)
  }

  // One inelastic impulse normal to the eave, before the seam parts.
  // Match the sheet to the mean closing speed of the two torn lips.
  // Equal and opposite loads at the same weld preserve the wrench.
  private unseat(
    a: Plate, b: Plate, leaf: Plate, wall: number, roof: number, radius: number, height: number,
  ): number {
    const { hit, normal, point, moment, velocity } = this
    const r = radius / Math.hypot(hit.x, hit.z)
    set(velocity, r * hit.x, height / 2, r * hit.z)
    rotate(leaf.turn, set(normal, 0, 1, 0), normal)
    let closing = 0, inverse = 0
    for (let i = 0; i < 3; i++) {
      const plate = i === 0 ? a : i === 1 ? b : leaf
      const weight = i < 2 ? 0.5 : -1
      cross(sub(velocity, plate.arm, point), normal, moment)
      this.angular(plate, i < 2 ? this.size : this.sheet, plate.hinge)
      closing += weight * (dot(plate.localVelocity, normal) + dot(plate.localSpin, moment))
      inverse += weight ** 2 * (1 + dot(plate.hinge, moment)) / (i < 2 ? wall : roof)
    }
    for (let i = 0; i < 3; i++) {
      const plate = i === 0 ? a : i === 1 ? b : leaf
      const kick = (closing / inverse) * (i < 2 ? -0.5 / wall : 1 / roof)
      madd(plate.localVelocity, normal, kick, plate.localVelocity)
      madd(plate.localSpin, plate.hinge, kick, plate.localSpin)
    }
    // Dissipated energy in the same units as direct (2E / dry mass).
    return closing ** 2 / inverse
  }

  // A cone is a thin fixed roof, not another rolled course. Preserve the
  // original sixteen generators in four leaves, with inclined contact
  // squares inscribed clear of the rim, the ladder and each other.
  private cutRoof(p: Prop, center: V3, radius: number, height: number, first: number): number {
    const { point, inverse, rotation, fitting, normal, plates, sheet } = this
    for (const { batch, offset: i, half, axes } of p.solids) {
      const tag = batch.words[i + 7], data = batch.data
      if (tag >>> 28 !== Shape.Cone || Math.abs(half.x - radius) > 0.08 * radius ||
        Math.abs(half.z - half.x) > 0.01 || rotate(inverse, axes[1], point).y < 0.9999) continue
      set(point, data[i] - center.x, data[i + 1] - center.y, data[i + 2] - center.z)
      const { x, y, z } = rotate(inverse, point, point)
      if (Math.hypot(x, z) > 0.01 || y - half.y < height / 2 - 0.01) continue
      const r = half.x, rise = 2 * half.y, span = r * Math.SQRT1_2 - 0.04
      set(sheet, span, 0.054, span)
      alignY(0, r, rise, rotation)
      rotate(rotation, set(normal, 0, 1, 0), normal)
      quatMul(rotation, yawQuat(TAU / 8, fitting), rotation)
      for (let k = 0; k < 4; k++) {
        const plate = (plates[first + k] ??= new Plate())
        plate.drive = 0
        plate.skin = new Batch(7)
        yawQuat(k * TAU / 4, plate.turn)
        rotate(plate.turn, set(point, 0, y, r / 2), plate.arm)
        quatMul(plate.turn, rotation, plate.turn)
      }
      const turn = plates[first].turn
      scale(turn, -1, rotation)
      rotation.w = turn.w
      const chord = r * Math.cos(TAU / 32), width = 2 * r * Math.sin(TAU / 32)
      const slope = alignY(0, chord, -rise, this.facetPitch)
      const length = Math.hypot(chord, rise)
      for (let j = 0; j < 4; j++) {
        const angle = (j - 1.5) * TAU / 16
        set(point, -Math.sin(angle) * chord / 2, 0, (Math.cos(angle) * chord - r) / 2)
        rotate(rotation, point, point)
        quatMul(yawQuat(angle + Math.PI, fitting), slope, fitting)
        quatMul(rotation, fitting, fitting)
        for (let k = 0; k < 4; k++)
          plates[first + k].skin!.shape(Shape.Triangle, point.x, point.y, point.z,
            width, this.gauge, length, tag, (tag >>> 24) & 15, fitting, data[i + 3])
      }
      // Apportion the existing dry steel by developed plate area, including
      // the bottom in the standing courses. No second mass for fittings.
      const area = r * Math.hypot(r, rise)
      return area / (area + radius * (2 * height + radius))
    }
    return 0
  }

  // Read only this prop's live ranges, before Fixtures retires them. A
  // coaxial jacket is a rolled band; off-axis pipework belongs to one arc.
  private dress(
    p: Prop, center: V3, radius: number, height: number, seam: number, columns: number, rows: number,
    roof: number,
  ): number {
    const { point, inverse, rotation, fitting, plates, bands } = this
    const pitch = height / rows
    let rings = 0
    for (const { batch, offset: i, half, axes, round } of p.solids) {
      if (!round || (batch === p.member && i === p.offset)) continue
      const tag = batch.words[i + 7], data = batch.data
      const material = (tag >>> 24) & 15
      if (material !== Material.Metal && material !== Material.Paint) continue
      const upright = Math.abs(rotate(inverse, axes[1], point).y) > 0.9999
      set(point, data[i] - center.x, data[i + 1] - center.y, data[i + 2] - center.z)
      const { x, y, z } = rotate(inverse, point, point)
      const d = Math.hypot(x, z)
      if (upright && d < 0.01 && Math.abs(half.x - radius) < 0.08 * radius &&
        Math.abs(half.z - radius) < 0.08 * radius) {
        const ring = (bands[rings++] ??= new Band())
        ring.bottom = y - half.y
        ring.top = y + half.y
        ring.rise = clamp(half.x - radius, 0.012, 0.11)
        ring.tag = tag
        ring.finish = data[i + 3]
        continue
      }
      // The breather, rain cap and access hatch sit on the cone. Keep
      // the catwalk and riser on the shell; split only at moving joints.
      const mounted = roof && d < radius * 0.8 && y > height / 2 && half.x < radius * 0.25
      if (!mounted && (d < radius * 0.8 || d > radius * 1.1 || half.x > radius * 0.1)) continue
      const start = mounted ? columns * rows + quadrant(x, z, d)
        : (Math.floor((Math.atan2(-x, z) - seam + TAU) * columns / TAU) % columns) * rows
      const bottom = y - (upright ? half.y : 0), top = y + (upright ? half.y : 0)
      const first = mounted ? 0 : clamp(Math.floor((bottom + height / 2) / pitch), 0, rows - 1)
      const last = mounted ? 0 : clamp(Math.floor((top + height / 2) / pitch), 0, rows - 1)
      set(fitting, data[i + 8], data[i + 9], data[i + 10])
      fitting.w = data[i + 11]
      quatMul(inverse, fitting, fitting)
      for (let row = first; row <= last; row++) {
        const plate = plates[start + row]
        const skin = (plate.skin ??= new Batch(24))
        const lo = row === first ? bottom : row * pitch - height / 2
        const hi = row === last ? top : (row + 1) * pitch - height / 2
        if (upright && hi <= lo) continue
        scale(plate.turn, -1, rotation)
        rotation.w = plate.turn.w
        sub(set(point, x, (lo + hi) * 0.5, z), plate.arm, point)
        rotate(rotation, point, point)
        skin.shape(Shape.Cylinder, point.x, point.y, point.z, 2 * half.x,
          upright ? hi - lo : 2 * half.y, 2 * half.z, tag, material,
          quatMul(rotation, fitting, rotation), data[i + 3])
      }
    }
    return rings
  }

  // Three connected flats follow the rolled course; a torn outer flat
  // hinges about its weld. The inset enamel exposes dark steel returns.
  private rollPlate(
    skin: Batch, tag: number, finish: number, rings: number, radius: number, reach: number,
    angle: number, y: number, height: number, fold: number, outward: boolean, upper: boolean,
  ): void {
    const half = radius * Math.sin(angle / 6), crown = radius * Math.cos(angle / 6) - reach
    for (let side = -1; side <= 1; side++) {
      const curl = side * fold > 0 ? (outward ? -fold : fold) : 0
      const bend = side * angle / 3 + curl * 0.24
      const s = Math.sin(bend), c = Math.cos(bend)
      const lip = half * 0.4 * Math.abs(curl)
      const width = 2 * half - Math.abs(side) * 0.016 - lip
      const x = side * (half + width * c / 2), z = crown - side * width * s / 2
      if (lip > 0.01) {
        const tip = bend + Math.sign(curl) * 0.86
        skin.rotatedBox(
          x + side * (width * c + lip * Math.cos(tip)) / 2, 0,
          z - side * (width * s + lip * Math.sin(tip)) / 2,
          lip, height, 0.045, yawQuat(-tip, this.rotation), 0x8e908a, Material.Metal,
        )
      }
      const q = yawQuat(-bend, this.rotation)
      skin.rotatedBox(x, 0, z, width, height, 0.054, q, 0x515659, Material.Metal)
      skin.rotatedBox(x + 0.027 * s, 0, z + 0.027 * c, width - 0.026, height * 0.99,
        0.012, q, tag, (tag >>> 24) & 15, finish)
      for (let i = 0; i < rings; i++) {
        const band = this.bands[i]
        const low = Math.max(-height / 2, band.bottom - y)
        // The eave angle projects above the last course to meet the cone.
        const high = upper ? band.top - y : Math.min(height / 2, band.top - y)
        if (high <= low) continue
        const lift = 0.032 + band.rise / 2
        skin.rotatedBox(x + lift * s, (low + high) / 2, z + lift * c, width, high - low,
          band.rise, q, band.tag, (band.tag >>> 24) & 15, band.finish)
      }
    }
  }
}
