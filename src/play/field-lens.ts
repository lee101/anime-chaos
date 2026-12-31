import {
  DEG,
  angleDelta,
  clamp,
  dot,
  forward,
  length,
  lerp,
  lerp3,
  madd,
  saturate,
  scale,
  set,
  smoothstep,
  sub,
  v3,
  type V3,
} from '../core/math'
import type { Finder, OperatorState, StreetMark } from '../core/reportage'
import { Bone } from '../core/rig'
import { Action, RayHit, STEP, type InputFrame } from '../core/world'
import type { Rival } from '../sim/rival'
import type { Slice } from './slice'

const WIDE = Math.tan(30 * DEG)
const UPRIGHT = Math.tan(38 * DEG)
const TELE = Math.log(2.7)
const RING = 1 - Math.exp(-STEP / 0.065)
const PAN = 1 - Math.exp(-STEP / 0.23)
const SETTLE = 1 - Math.exp(-STEP / 0.12)
const LIMIT = 86 * DEG

// Vertical extent at unit depth, shared by the street survey and live optics.
export function wideGate(aspect: number): number {
  return lerp(WIDE, UPRIGHT, smoothstep(0, 0.36, 1 - aspect))
}

// Keep live skin landmarks, not a height above the ground pivot. In particular,
// Caldera's head can lead its chest by the width of an entire intersection.
class Subject {
  readonly head!: V3
  landmark?: V3
  range = 0
  framed = false

  constructor(readonly fighter: Rival['hero']) {
    // The largest skull sample excludes horns and side lobes.
    let radius = 0
    for (const v of fighter.pilot.volumes) {
      if (v.bone === Bone.Head && v.radius > radius) {
        this.head = v.center
        radius = v.radius
      }
    }
  }
}

export class FieldLens implements Finder {
  zoom = 1
  steady = 0.93
  private yaw: number
  private pitch: number
  private height: number
  private vx = 0
  private vz = 0
  private breath = 0
  private gait = 0
  private flinch = 0
  private gate = WIDE
  private ring = 0
  private glass = 0
  private readonly subjects: Subject[]
  private readonly axis = v3()
  private readonly ray
  private readonly hit = new RayHit()
  private lock?: Subject
  private partner?: V3
  private seam?: V3
  private framed?: V3
  private alongside?: V3
  private lead = 0
  private lift = 0
  private recall = false
  private screened = 0
  private following = 0
  private manual = 0

  constructor(
    private readonly w: Slice,
    start: StreetMark,
  ) {
    const c = w.camera
    const { hero, cpu } = w.rival!
    this.subjects = [new Subject(hero), new Subject(cpu)]
    c.yaw = this.yaw = start.yaw
    c.pitch = this.pitch = start.pitch
    c.roll = c.cutawayRadius = 0
    c.near = 0.12
    this.height = start.point.y + 1.66
    set(c.eye, start.point.x, this.height, start.point.z)
    this.ray = { origin: c.eye, direction: v3(), range: 0 }
    this.resize()
  }

  // Rotation while paused changes only the gate, even mid focal pull.
  resize(): void {
    this.gate = wideGate(this.w.camera.aspect)
    this.compose()
  }

  private compose(): void {
    const c = this.w.camera
    c.fovY = 2 * Math.atan(this.gate / this.zoom)
    // Centre the fine shadow cascade on the street between here and the fight.
    madd(c.eye, forward(c.yaw, c.pitch, this.axis), 60, c.focus)
  }

  private sight(point: Readonly<V3>): RayHit | undefined {
    const { ray, hit } = this
    ray.range = length(sub(point, ray.origin, ray.direction))
    if (!ray.range) return
    scale(ray.direction, 1 / ray.range, ray.direction)
    this.w.raycast(ray, hit)
    return hit
  }

  // Meter the visible bearings, not the fighters' orders. A change of
  // attack or score mustn't make a photographer whip round to someone else.
  private survey(): void {
    const { camera, rival } = this.w
    const front = rival?.front
    this.seam = front?.active && this.sight(front.at)?.kind === 'miss' ? front.at : undefined
    const axis = forward(this.yaw, this.pitch, this.axis)
    const sn = Math.sin(this.yaw), cs = Math.cos(this.yaw)
    const vertical = this.gate / this.zoom
    const cos = Math.cos(this.pitch)
    let best = -Infinity
    let next: Subject | undefined
    for (let i = 0; i < this.subjects.length; i++) {
      const s = this.subjects[i]
      const { id, chest } = s.fighter
      const face = this.seam ? (i ? front!.b : front!.a) : s.head
      const hit = this.sight(face)
      const clear = (hit?.id === id && (hit.part === Bone.Head || hit.part === Bone.Jaw)) ||
        (this.seam && hit?.kind === 'miss')
      if (clear) s.landmark = face
      else {
        const trunk = this.sight(chest)
        s.landmark = trunk?.id === id && trunk.part <= Bone.Nape ? chest : undefined
      }
      if (!s.landmark) continue
      const d = this.ray.direction // unit bearing to the last surface tested
      s.range = this.ray.range
      const depth = dot(axis, d)
      const across = cs * d.x + sn * d.z
      const up = cos * d.y - axis.y * (sn * d.x - cs * d.z)
      s.framed = Math.abs(across) < depth * vertical * camera.aspect &&
        Math.abs(up) < depth * vertical
      // A fresh Track press can find the action off screen. Panning away
      // while holding it is a deliberate composition, not a request to seek.
      if (!s.framed && !this.recall && s !== this.lock) continue
      const rank = depth + (s.framed ? 0.18 : 0) + (clear ? 0.035 : 0) + (s === this.lock ? 0.04 : 0)
      if (rank > best) {
        best = rank
        next = s
      }
    }
    this.recall = false
    this.partner = undefined
    // Let a passing bus or swinging forearm clear before changing sides.
    if (this.lock && !this.lock.landmark && ++this.screened < 3) return
    this.screened = 0
    this.lock = next
    if (!next) return
    const mate = next === this.subjects[0] ? this.subjects[1] : this.subjects[0]
    if (!mate.landmark) return
    if (!this.seam) {
      if (!next.framed || !mate.framed) return
      // The bisector meets the line between the heads at the ratio of
      // their distances. Don't aim into a building between two peepholes.
      const fraction = next.range / (next.range + mate.range)
      const gap = this.sight(lerp3(next.landmark!, mate.landmark, fraction, this.axis))
      if (gap?.kind !== 'miss' && gap?.kind !== 'player') return
    }
    this.partner = mate.landmark
  }

  // Bisect unit bearings, not world positions: at pavement level the near
  // jaw and far skull can differ enormously in range and elevation. Test
  // both image dimensions on that oblique plane. Never change the zoom.
  private guide(at: V3, beside?: V3): boolean {
    const { eye, aspect } = this.w.camera
    const a = sub(at, eye, this.axis)
    const vertical = this.gate / this.zoom, horizontal = vertical * aspect
    let width = 0, height = 0
    if (beside) {
      const b = sub(beside, eye, this.ray.direction)
      scale(a, 1 / length(a), a)
      scale(b, 1 / length(b), b)
      const x = a.x + b.x, y = a.y + b.y, z = a.z + b.z
      const flat = Math.hypot(x, z)
      if (flat < 0.1) return false
      // Both bearings have depth |a + b|/2 and opposite image offsets.
      const depth = 0.5 * Math.sqrt(flat * flat + y * y)
      width = Math.abs(a.z * x - a.x * z) / (flat * depth * horizontal)
      height = Math.abs(a.y - b.y) / (flat * vertical)
      if (width > 0.94 || height > 0.88) return false
      set(a, x, y, z)
    }
    const ground = Math.hypot(a.x, a.z)
    const pan = angleDelta(this.yaw, Math.atan2(a.x, -a.z))
    const pitch = Math.atan2(-a.y, ground)
    // Remember lead room and headroom in fractions of the frame. Carry
    // that composition with the subject, trimming only as the pair spreads
    // or the gate narrows. A hand pan takes a fresh reading on release.
    const room = clamp((0.9 - width) * 0.55, 0, 0.22)
    const rise = clamp(0.78 - height, 0, this.seam ? 0.07 : 0.23)
    const slack = clamp(0.85 - height - rise, 0, 0.14)
    const cosine = Math.cos(pitch)
    const field = horizontal / Math.max(0.15, cosine)
    const tilt = pitch + Math.atan(vertical * rise) - this.pitch
    if (this.framed !== at || this.alongside !== beside) {
      this.framed = at
      this.alongside = beside
      this.lead = clamp(pan / field, -room, room)
      this.lift = clamp(tilt / vertical, -slack, slack)
    }
    const turn = pan - field * clamp(this.lead, -room, room)
    const nod = tilt - vertical * clamp(this.lift, -slack, slack)
    const rate = 82 * DEG * STEP / Math.sqrt(this.zoom)
    const gain = smoothstep(0, 11, this.following)
    this.yaw += clamp(turn * PAN, -rate, rate) * gain * smoothstep(0, 0.2, cosine)
    this.pitch += clamp(nod * PAN, -rate, rate) * gain
    return true
  }

  private track(): void {
    const front = this.w.rival?.front
    if (this.following++ % 6 === 0 || front?.start === this.w.tick || front?.end === this.w.tick)
      this.survey()
    const point = this.lock?.landmark
    if (!point) return
    if (this.partner && this.guide(point, this.partner)) return
    // Too tight for the whole exchange: keep the near mouth and moving
    // collision together if they still fit. A portrait remains a portrait.
    if (this.seam && this.guide(point, this.seam)) return
    this.guide(point)
  }

  step(input: Readonly<InputFrame>, op: OperatorState): void {
    const c = this.w.camera
    const { position, velocity, stride, exertion, crouch } = op
    // Two coupled lags in log focal length: a half-press reversal carries the
    // glass through its existing speed. Perspective, not a crop or a dolly.
    this.ring = lerp(this.ring, input.held & Action.Power ? 1 : 0, RING)
    const travel = (this.ring - this.glass) * RING
    this.glass += travel
    this.zoom = Math.exp(TELE * this.glass)
    if (input.lookYaw || input.lookPitch) {
      this.manual = 12
      this.recall = false
    } else if (input.pressed & Action.Watch) {
      this.recall = true
      this.manual = 0
    } else if (this.manual) this.manual--
    this.yaw += input.lookYaw / this.zoom
    this.pitch += input.lookPitch / this.zoom

    // The sole takes a kerb immediately; the operator bends at the knees.
    // Horizontal acceleration instead rocks the lens against the shoulder.
    const height = position.y + op.eyeHeight
    this.height = height + clamp((this.height - height) * 0.72, -0.12, 0.08)
    this.vx = lerp(this.vx, velocity.x, SETTLE)
    this.vz = lerp(this.vz, velocity.z, SETTLE)
    const dx = velocity.x - this.vx, dz = velocity.z - this.vz
    const sn = Math.sin(this.yaw), cs = Math.cos(this.yaw)
    const brake = clamp(cs * dz - sn * dx, -4, 4)
    const lean = clamp(cs * dx + sn * dz, -4, 4)
    const speed = Math.hypot(velocity.x, velocity.z)
    this.gait = lerp(this.gait, saturate(speed / 1.8) + saturate((speed - 2) / 4), SETTLE)
    this.flinch = lerp(this.flinch, op.shock, 0.28)
    this.breath += STEP * (1.64 + 2.6 * exertion)
    const loose = 1 - 0.78 * crouch
    const breath = Math.sin(this.breath) * (1 + 1.6 * exertion) * loose
    const shock = this.flinch * (1 - 0.48 * crouch)
    const sway = Math.sin(stride) * this.gait * loose
    const rise = -Math.cos(2 * stride - 0.48) * this.gait * loose
    const side = 0.019 * sway - 0.005 * lean
    const y = this.height + 0.026 * rise + 0.006 * breath - 0.085 * shock
    set(c.eye, position.x + cs * side, Math.max(y, position.y + op.depth + c.near), position.z + sn * side)

    if (input.held & Action.Watch && !this.manual) this.track()
    else {
      this.lock = this.framed = undefined
      this.following = this.screened = 0
      this.recall = false
    }
    this.yaw = angleDelta(0, this.yaw)
    this.pitch = clamp(this.pitch, -LIMIT, LIMIT)
    const yaw = this.yaw + 0.003 * sway + 0.0012 * loose * Math.sin(0.67 * this.breath)
    const pitch = this.pitch + 0.003 * brake + 0.004 * rise - 0.002 * breath + 0.036 * shock
    const roll = 0.006 * sway - 0.004 * lean + 0.016 * shock
    // Settle after a pan, stance change or focal pull. The same angular rate
    // traverses more of the image at the long end. Never feed sway into aim.
    const sweep = Math.hypot(angleDelta(c.yaw, yaw) * Math.cos(pitch), pitch - c.pitch, roll - c.roll)
    const motion =
      12 * sweep * this.zoom + 2.7 * Math.abs(travel) + 0.32 * Math.abs(c.eye.y - height) +
      0.08 * speed + 0.52 * op.shock
    const rest = loose * (0.07 + 0.12 * exertion) * Math.sqrt(this.zoom)
    const stable = saturate(1 - rest - motion)
    this.steady = lerp(this.steady, stable, stable < this.steady ? 0.62 : SETTLE)
    c.yaw = yaw
    c.pitch = pitch
    c.roll = roll
    this.compose()
  }
}
