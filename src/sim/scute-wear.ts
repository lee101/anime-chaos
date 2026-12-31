import { clamp, copy, cross, distanceSq, dot, lengthSq, madd, normalize, rotate, set, smoothstep, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone, RIG_VERTEX_STRIDE, type Rig } from '../core/rig'
import type { Titan } from '../core/world'
import type { Clinch } from './clinch'
import type { Chunk } from './debris'
import type { Volume } from './hulls'
import type { Pose } from './pose'

// Three vec4s per split in SkinUniform: bind point + inverse span, outward
// normal + rake, work + contact time + thermal load + heating time (seconds).
// Entries are contiguous. Zero inverse span terminates the injured prefix.
export const SCUTE_LIMIT = 8
export const SCUTE_WORDS = 12

const STRIDE = RIG_VERTEX_STRIDE / 4
const CELL = 6
// One signed cell coordinate per byte; even the longest tail fits well inside.
const cell = (x: number, y: number, z: number) =>
  Math.floor(x / CELL) + 256 * Math.floor(y / CELL) + 65536 * Math.floor(z / CELL)

// Oriented half-space tests in the joint's bind frame. A fence rail may
// touch five metres from its centre, but its two thin axes still have to fit.
interface Socket {
  axes: V3[]
  half: V3
}

// A finger changes its material frame, not the identity of the wrist
// taking the load. Count its share even across a soft hinge seam.
function bearing(link: number): Bone {
  return link <= Bone.Paddle ? link : link < Bone.Paddle + 5 ? Bone.LeftClaw : Bone.RightClaw
}

function seated(v: Uint8Array, start: number, bone: Bone): boolean {
  if (bearing(v[start]) !== bone) return false
  let load = v[start + 4]
  if (load >= 145) return true
  if (bone !== Bone.LeftClaw && bone !== Bone.RightClaw) return false
  for (let i = start + 1; i < start + 4 && v[i + 4]; i++) {
    if (bearing(v[i]) === bone) load += v[i + 4]
  }
  return load >= 145
}

function skinNormal(rig: Rig, p: Float32Array, i: number, m: Float32Array, out: V3): V3 {
  const x = p[i + 3], y = p[i + 4], z = p[i + 5]
  const v = rig.vertices
  set(out, 0, 0, 0)
  for (let k = i * 4 + 48; k < i * 4 + 52 && v[k + 4]; k++) {
    const j = v[k] * 16, w = v[k + 4]
    out.x += w * (m[j] * x + m[j + 4] * y + m[j + 8] * z)
    out.y += w * (m[j + 1] * x + m[j + 5] * y + m[j + 9] * z)
    out.z += w * (m[j + 2] * x + m[j + 6] * y + m[j + 10] * z)
  }
  return normalize(out, out)
}

// Same palette blend as skinTransform. The second and third influences can
// move a shin vertex farther than the thickness of a steel sheet.
function skin(rig: Rig, p: Float32Array, i: number, m: Float32Array, out: V3): V3 {
  const x = p[i], y = p[i + 1], z = p[i + 2]
  const bytes = rig.vertices
  set(out, 0, 0, 0)
  for (let k = i * 4 + 48; k < i * 4 + 52 && bytes[k + 4]; k++) {
    const j = bytes[k] * 16
    const weight = bytes[k + 4] / 255
    out.x += weight * (m[j] * x + m[j + 4] * y + m[j + 8] * z + m[j + 12])
    out.y += weight * (m[j + 1] * x + m[j + 5] * y + m[j + 9] * z + m[j + 13])
    out.z += weight * (m[j + 2] * x + m[j + 6] * y + m[j + 10] * z + m[j + 14])
  }
  return out
}

// A material point on a posed triangle. Keep the barycentrics through
// transport and release; it is not a rigid offset from a pressure sphere.
export class ScutePatch {
  face = 0
  vertex = -1
  readonly weights = v3()
  readonly site = v3()
  readonly normal = v3()

  adopt(hit: ScutePatch): void {
    this.face = hit.face
    this.vertex = hit.vertex
    copy(hit.weights, this.weights)
    copy(hit.site, this.site)
    copy(hit.normal, this.normal)
  }

  point(rig: Rig, m: Float32Array, out: V3, temp: V3): V3 {
    const p = hides.get(rig)!.points
    if (this.vertex >= 0) return skin(rig, p, this.vertex, m, out)
    const { face, weights } = this
    set(out, 0, 0, 0)
    for (let j = 0; j < 3; j++) {
      const w = j === 0 ? weights.x : j === 1 ? weights.y : weights.z
      if (w) madd(out, skin(rig, p, rig.indices[face + j] * STRIDE, m, temp), w, out)
    }
    return out
  }

  // n enters as relative centre velocity and leaves as the surface normal.
  strike(pose: Pose, bone: Bone, a: Chunk, at: V3, n: V3): boolean {
    return hides.get(pose.rig)?.strike(this, pose, bone, a, at, n) ?? false
  }
}

// Clip a triangle against the six planes of the moving fragment. Each
// clipped corner is stored as two barycentric coordinates. A thin rotated
// edge can cross the middle of a facet without enclosing a single vertex.
class Facet {
  private input = new Float64Array(18)
  private output = new Float64Array(18)
  private count = 0

  reset(): void {
    this.count = 6
    const p = this.input
    p[0] = p[3] = 1
    p[1] = p[2] = p[4] = p[5] = 0
  }

  clip(a: number, b: number, c: number): boolean {
    if (a >= 0 && b >= 0 && c >= 0) return true
    if (a < 0 && b < 0 && c < 0) return false
    const p = this.input, q = this.output
    let x = p[this.count - 2], y = p[this.count - 1]
    let d = c + (a - c) * x + (b - c) * y
    let n = 0
    for (let i = 0; i < this.count; i += 2) {
      const u = p[i], v = p[i + 1]
      const e = c + (a - c) * u + (b - c) * v
      if ((d >= 0) !== (e >= 0)) {
        const t = d / (d - e)
        q[n++] = x + (u - x) * t
        q[n++] = y + (v - y) * t
      }
      if (e >= 0) {
        q[n++] = u
        q[n++] = v
      }
      x = u
      y = v
      d = e
    }
    this.input = q
    this.output = p
    this.count = n
    return n > 0
  }

  centre(out: V3): void {
    let u = 0, v = 0
    for (let i = 0; i < this.count; i += 2) {
      u += this.input[i]
      v += this.input[i + 1]
    }
    u *= 2 / this.count
    v *= 2 / this.count
    set(out, u, v, 1 - u - v)
  }
}

// Consecutive runs in a cell's original search order. Bound only the bind
// point tested for distance (the first corner for faces), not the animated
// triangle. Never reorder candidates: equal scores keep the first one.
class Batch {
  head = -1
  count = 0
  minX = Infinity
  minY = Infinity
  minZ = Infinity
  maxX = -Infinity
  maxY = -Infinity
  maxZ = -Infinity

  constructor(readonly next?: Batch) {}

  static push(map: Map<number, Batch>, key: number, entry: number, p: Float32Array, i: number): number {
    let batch = map.get(key)
    if (!batch || batch.count === 32) {
      batch = new Batch(batch)
      map.set(key, batch)
    }
    batch.minX = Math.min(batch.minX, p[i])
    batch.minY = Math.min(batch.minY, p[i + 1])
    batch.minZ = Math.min(batch.minZ, p[i + 2])
    batch.maxX = Math.max(batch.maxX, p[i])
    batch.maxY = Math.max(batch.maxY, p[i + 1])
    batch.maxZ = Math.max(batch.maxZ, p[i + 2])
    const previous = batch.head
    batch.head = entry
    batch.count++
    return previous
  }

  distanceSq(at: V3): number {
    const x = Math.max(0, this.minX - at.x, at.x - this.maxX)
    const y = Math.max(0, this.minY - at.y, at.y - this.maxY)
    const z = Math.max(0, this.minZ - at.z, at.z - this.maxZ)
    return x * x + y * y + z * z
  }
}

class Corner {
  readonly offset = v3()
  u = 0
  v = 0
  w = 0
  outside = 0

  project(a: Chunk): void {
    const u = this.u = dot(this.offset, a.axes[0])
    const v = this.v = dot(this.offset, a.axes[1])
    const w = this.w = dot(this.offset, a.axes[2])
    const x = a.half.x + 0.06, y = a.half.y + 0.06, z = a.half.z + 0.06
    this.outside = (u > x ? 1 : u < -x ? 2 : 0) |
      (v > y ? 4 : v < -y ? 8 : 0) | (w > z ? 16 : w < -z ? 32 : 0)
  }
}

// The collision skin is deliberately rounder than the visible one. Index the
// real bind surface once per shared rig, never while a beam is tracing it.
class Hide {
  private readonly heads = new Map<number, Batch>()
  private readonly next: Int32Array
  readonly points: Float32Array
  private readonly surfaces = new Map<number, Batch>()
  private readonly seams = new Map<number, Batch>()
  private readonly collar = [this.surfaces, this.seams]
  private readonly adjacent: Int32Array
  private readonly samples = Array.from({ length: 256 }, () => new Corner())
  private readonly tags = new Int32Array(this.samples.length)
  private readonly spill = [new Corner(), new Corner()]
  private readonly corners = new Array<Corner>(3)
  private readonly facet = new Facet()
  private readonly weights = v3()
  private readonly axis = v3()
  private readonly offset = v3()
  private readonly centre = v3()
  private readonly centreNormal = v3()
  private readonly bestNormal = v3()
  private readonly tooth = v3()
  private readonly approach = v3()

  constructor(private readonly rig: Rig) {
    // A few centimetres of non-load-bearing keratin follow the socket;
    // they must not add a second set of grasp or impact candidates.
    const { vertices, contactVertexCount: vertexCount = rig.vertexCount } = rig
    const p = new Float32Array(vertices.buffer, vertices.byteOffset, vertexCount * STRIDE)
    this.points = p
    this.next = new Int32Array(vertexCount)
    for (let i = 0; i < p.length; i += STRIDE) {
      if (p[i + 6] < 0 && p[i + 6] > -4.5) continue // eyes, gums and teeth
      const key = cell(p[i], p[i + 1], p[i + 2])
      this.next[i / STRIDE] = Batch.push(this.heads, key, i, p, i)
    }
    // Index once per rig, by dominant link as well as position. Hurl and
    // pressure damage keep their original nearest-vertex chart below.
    const { indices, contactIndexCount: indexCount = rig.indexCount } = rig
    this.adjacent = new Int32Array(indexCount / 3)
    for (let j = 0; j < indexCount; j += 3) {
      const i = indices[j] * STRIDE
      const bone = bearing(vertices[i * 4 + 48])
      let eligible = true
      for (let k = 0; k < 3; k++) {
        const f = indices[j + k] * STRIDE
        if ((p[f + 6] < 0 && p[f + 6] > -4.5) || !seated(vertices, 4 * f + 48, bone)) {
          eligible = false
          break
        }
      }
      // A triangle blending the neck into the nape can't anchor a rigid
      // load but still yields under a finger. Keep these faces out of the
      // strike index; each owns an otherwise unused adjacency slot.
      if (!eligible && ((bone !== Bone.Neck && bone !== Bone.Nape) || p[i + 6] < 0)) continue
      const key = bone * 16777216 + cell(p[i], p[i + 1], p[i + 2])
      this.adjacent[j / 3] = Batch.push(eligible ? this.surfaces : this.seams, key, j, p, i)
    }
  }

  strike(hit: ScutePatch, pose: Pose, bone: Bone, a: Chunk, at: V3, n: V3): boolean {
    const centre = pose.unpoint(bone, a.position, this.centre)
    const key = bone * 16777216 + cell(centre.x, centre.y, centre.z)
    const { rig, points: p, samples, tags, corners, facet, weights, axis, offset } = this
    const { indices } = rig
    const hand = bone === Bone.LeftClaw || bone === Bone.RightClaw
    const range = (a.radius + (hand ? 4 : 2)) ** 2
    const frame = pose.attitude(bone)
    // Share skinned projections only within this strike. Even a second
    // query in the same tick can have a new palette or fragment transform.
    tags.fill(-1)
    let score = Infinity
    for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++)
    for (let batch = this.surfaces.get(key + x + y * 256 + z * 65536); batch; batch = batch.next) {
      if (batch.distanceSq(centre) > range) continue
      for (let j = batch.head; j >= 0; j = this.adjacent[j / 3]) {
        const i = indices[j] * STRIDE
        if ((centre.x - p[i]) ** 2 + (centre.y - p[i + 1]) ** 2 + (centre.z - p[i + 2]) ** 2 > range)
          continue
        for (let k = 0; k < 3; k++) {
          const id = indices[j + k], slot = id & (samples.length - 1)
          let c = samples[slot]
          if (tags[slot] !== id) {
            // A cache collision must not overwrite a corner of this face.
            if ((k > 0 && corners[0] === c) || (k === 2 && corners[1] === c)) c = this.spill[k - 1]
            else tags[slot] = id
            skin(rig, p, id * STRIDE, pose.skin.matrices, c.offset)
            sub(c.offset, a.position, c.offset)
            c.project(a)
          }
          corners[k] = c
        }
        const b = corners[0], c = corners[1], d = corners[2]
        if (b.outside & c.outside & d.outside) continue
        // Prefer a real tooth in the contact band over an interpolated
        // patch. Interior crossings must fit the exact box, with no band.
        const vertex = (b.outside ? 0 : 1) | (c.outside ? 0 : 2) | (d.outside ? 0 : 4)
        if (vertex) {
          let best = Infinity
          for (let k = 0; k < 3; k++) {
            if (!(vertex & (1 << k))) continue
            const d = lengthSq(corners[k].offset)
            if (d >= best) continue
            best = d
            set(weights, +(k === 0), +(k === 1), +(k === 2))
          }
        } else {
          const { x, y, z } = a.half
          facet.reset()
          if (!facet.clip(x - b.u, x - c.u, x - d.u) || !facet.clip(x + b.u, x + c.u, x + d.u) ||
              !facet.clip(y - b.v, y - c.v, y - d.v) || !facet.clip(y + b.v, y + c.v, y + d.v) ||
              !facet.clip(z - b.w, z - c.w, z - d.w) || !facet.clip(z + b.w, z + c.w, z + d.w)) continue
          facet.centre(weights)
        }
        set(axis, 0, 0, 0)
        set(offset, 0, 0, 0)
        if (hand) set(this.centreNormal, 0, 0, 0)
        for (let k = 0; k < 3; k++) {
          const f = indices[j + k] * STRIDE
          const w = k === 0 ? weights.x : k === 1 ? weights.y : weights.z
          axis.x += w * p[f + 3]
          axis.y += w * p[f + 4]
          axis.z += w * p[f + 5]
          madd(offset, corners[k].offset, w, offset)
          if (hand && w) madd(this.centreNormal, skinNormal(rig, p, f, pose.skin.matrices, this.tooth), w, this.centreNormal)
        }
        normalize(axis, axis)
        if (hand) normalize(this.centreNormal, this.centreNormal)
        else rotate(frame, axis, this.centreNormal)
        // A tumbling slab can have a rising edge and a falling edge over
        // the same link. Rank with the motion of this edge, not its centre.
        const approach = sub(n, cross(a.spin, offset, this.approach), this.approach)
        const closing = dot(approach, this.centreNormal)
        if (closing <= 0 || dot(offset, this.centreNormal) > 0.06) continue
        const facing = closing / Math.sqrt(lengthSq(approach))
        const error = lengthSq(offset) + 3 * (1 - facing) ** 2 + (vertex ? 0 : 0.25)
        if (error >= score) continue
        score = error
        hit.face = j
        hit.vertex = -1
        copy(this.centreNormal, this.bestNormal)
        copy(weights, hit.weights)
        copy(axis, hit.normal)
        set(hit.site, 0, 0, 0)
        for (let k = 0; k < 3; k++) {
          const f = indices[j + k] * STRIDE
          const w = k === 0 ? weights.x : k === 1 ? weights.y : weights.z
          hit.site.x += w * p[f]
          hit.site.y += w * p[f + 1]
          hit.site.z += w * p[f + 2]
        }
        madd(a.position, offset, 1, at)
      }
    }
    if (score === Infinity) return false
    copy(this.bestNormal, n)
    return true
  }

  // The sweep pads are round and the hook isn't. Find the actual loaded
  // edge of the closing digit, with a lateral penalty to stay over the
  // purchase rather than jumping to another tine wrapped around the jaw.
  pad(pose: Pose, { claw, goal, normal }: Clinch): V3 | undefined {
    const { rig, points, centre, offset, tooth, axis } = this
    pose.unpoint(claw, goal, centre)
    const key = cell(centre.x, centre.y, centre.z)
    let best = Infinity
    for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++)
    for (let batch = this.heads.get(key + x + y * 256 + z * 65536); batch; batch = batch.next) {
      for (let i = batch.head; i >= 0; i = this.next[i / STRIDE]) {
        if (!seated(rig.vertices, i * 4 + 48, claw)) continue
        skin(rig, points, i, pose.skin.matrices, offset)
        const d2 = distanceSq(goal, offset)
        if (d2 > 2.7 ** 2) continue
        const along = dot(sub(offset, goal, axis), normal)
        const score = along + 0.11 * (d2 - along * along)
        if (score >= best || dot(skinNormal(rig, points, i, pose.skin.matrices, axis), normal) >= 0) continue
        best = score
        copy(offset, tooth)
      }
    }
    return best < Infinity ? tooth : undefined
  }

  // Cast OUT of the captive along the line of pressure. Only a front
  // facing, pierced triangle can yield. Keep its barycentric bind point:
  // a rigid inverse of the nape doesn't follow the moving neck blend.
  indent(pose: Pose, tip: V3, hold: Clinch, out: Float32Array): boolean {
    const { rig, points: p, centre, samples, axis, offset, bestNormal } = this
    const { indices } = rig, { matrices } = pose.skin, n = hold.normal
    const a = samples[0].offset, ab = samples[1].offset, ac = samples[2].offset
    let depth = 2.4
    for (let bone = Bone.Neck; bone <= Bone.Nape; bone++) {
      pose.unpoint(bone, tip, centre)
      const key = bone * 16777216 + cell(centre.x, centre.y, centre.z)
      for (const surface of this.collar)
      for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++)
      for (let batch = surface.get(key + x + y * 256 + z * 65536); batch; batch = batch.next) {
        if (batch.distanceSq(centre) > 25) continue
        for (let j = batch.head; j >= 0; j = this.adjacent[j / 3]) {
          const i = indices[j] * STRIDE
          if (p[i + 6] < 0) continue
          skin(rig, p, i, matrices, a)
          if (distanceSq(tip, a) > 4 ** 2) continue
          const b = indices[j + 1] * STRIDE, c = indices[j + 2] * STRIDE
          sub(skin(rig, p, b, matrices, ab), a, ab)
          sub(skin(rig, p, c, matrices, ac), a, ac)
          const face = cross(ab, ac, bestNormal)
          const det = dot(face, n)
          if (det <= 0 || det * det < 0.16 * lengthSq(face)) continue
          sub(tip, a, offset)
          const t = -dot(offset, face) / det
          if (t <= 0 || t >= depth) continue
          cross(offset, n, axis)
          const u = -dot(axis, ac) / det, v = dot(axis, ab) / det
          if (u < 0 || v < 0 || u + v > 1) continue
          depth = t
          for (let k = 0; k < 3; k++)
            out[k] = (1 - u - v) * p[i + k] + u * p[b + k] + v * p[c + k]
        }
      }
    }
    if (depth === 2.4) return false
    // Never push the bank past the tooth. Fade out a through-stroke
    // rather than dragging a pocket with the withdrawing hand.
    const travel = Math.min(1.15, depth) * hold.curl * Math.sqrt(hold.load) * (1 - smoothstep(1.5, 2.4, depth))
    out[3] = 1 / (3.1 + 0.9 * travel) ** 2
    out[4] = n.x
    out[5] = n.y
    out[6] = n.z
    out[7] = travel
    return true
  }

  seat(bone: Bone, at: V3, outward: V3, pose?: Pose, socket?: Socket, pin?: ScutePatch): boolean {
    const p = this.points
    const hand = pose && (bone === Bone.LeftClaw || bone === Bone.RightClaw)
    const { rig, tooth, axis, bestNormal, centre } = this
    const key = cell(at.x, at.y, at.z)
    let best = -1
    let score = Infinity
    for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++)
    for (let batch = this.heads.get(key + x + 256 * y + 65536 * z); batch; batch = batch.next) {
      // Wrist-space distances can shrink as the fingers close. Only prune
      // by bind bounds when the original distance test is in bind space.
      if (!hand && batch.distanceSq(at) >= score) continue
      for (let i = batch.head; i >= 0; i = this.next[i / STRIDE]) {
        const start = 4 * i + 48
        if (pose && !seated(rig.vertices, start, bone)) continue
        if (hand) {
          // Bring the moving tips into the socket's wrist frame.
          pose.unpoint(bone, skin(rig, p, i, pose.skin.matrices, tooth), tooth)
        } else set(tooth, p[i], p[i + 1], p[i + 2])
        const dx = at.x - tooth.x, dy = at.y - tooth.y, dz = at.z - tooth.z
        const d = dx * dx + dy * dy + dz * dz
        if (d >= score) continue
        if (hand) {
          const m = pose.skin.matrices, j = 16 * bone
          const { x, y, z } = skinNormal(rig, p, i, m, axis)
          set(axis, m[j] * x + m[j + 1] * y + m[j + 2] * z,
            m[j + 4] * x + m[j + 5] * y + m[j + 6] * z,
            m[j + 8] * x + m[j + 9] * y + m[j + 10] * z)
        } else set(axis, p[i + 3], p[i + 4], p[i + 5])
        const facing = dot(outward, axis)
        if (pose && facing <= 0) continue
        if (socket) {
          if (dx * axis.x + dy * axis.y + dz * axis.z < -0.06) continue
          const { axes, half } = socket
          const u = axes[0], v = axes[1], w = axes[2]
          if (Math.abs(dx * u.x + dy * u.y + dz * u.z) > half.x + 0.06 ||
              Math.abs(dx * v.x + dy * v.y + dz * v.z) > half.y + 0.06 ||
              Math.abs(dx * w.x + dy * w.y + dz * w.z) > half.z + 0.06) continue
        }
        const other = bearing(rig.vertices[start]) !== bone
        const error = d + 3 * (1 - facing) ** 2 + (other ? 5 : 0)
        if (error >= score) continue
        score = error
        best = i
        copy(tooth, centre)
        copy(axis, bestNormal)
      }
    }
    if (best < 0) return false
    copy(centre, at)
    copy(bestNormal, outward)
    if (pin) {
      pin.vertex = best
      set(pin.site, p[best], p[best + 1], p[best + 2])
      set(pin.normal, p[best + 3], p[best + 4], p[best + 5])
    }
    return true
  }
}

const hides = new WeakMap<Rig, Hide>()
export function indexScutes(rig: Rig): void {
  if (rig.vertexCount && !hides.has(rig)) hides.set(rig, new Hide(rig))
}

// Presentation only. Re-sample both final palettes on every exposure;
// a slipping grasp may still be live with clear air under the claw.
export function neckPressure(hand: Pose, body: Pose, hold: Clinch, out: Float32Array): boolean {
  if (!hold.load || hold.curl < 0.5) return false
  const tip = hides.get(hand.rig)?.pad(hand, hold)
  return !!tip && !!hides.get(body.rig)?.indent(body, tip, hold, out)
}

// Convert an incoming direction into the local hide chart. Only a socket
// dominated by this joint can support a rigid fragment through a bend.
export function contactScute(pose: Pose, bone: Bone, at: V3, normal: V3, socket?: Socket, pin?: ScutePatch): boolean {
  const hide = hides.get(pose.rig)
  if (!hide) return false
  pose.unpoint(bone, at, at)
  const m = pose.skin.matrices
  const i = bone * 16
  const { x, y, z } = normal
  set(normal,
    m[i] * x + m[i + 1] * y + m[i + 2] * z,
    m[i + 4] * x + m[i + 5] * y + m[i + 6] * z,
    m[i + 8] * x + m[i + 9] * y + m[i + 10] * z,
  )
  if (!hide.seat(bone, at, normal, pose, socket, pin)) return false
  pose.point(bone, at, at)
  rotate(pose.attitude(bone), normal, normal)
  return true
}

// An edge may arrive before the pilot has taken damage. Both kinds of injury
// share one packed history; never discard a cold cut on the first beam hit.
function split(pose: Pose, p: V3, n: V3, time: number, strength: number, rake?: number): number {
  const a = (pose.skin.scars ??= new Float32Array(SCUTE_LIMIT * SCUTE_WORDS))
  const merge = rake === undefined ? Infinity : 0.24
  let slot = 0
  let retention = Infinity
  let nearest = Infinity
  for (let i = 0; i < a.length; i += SCUTE_WORDS) {
    if (!a[i + 3]) {
      if (nearest === Infinity) slot = i
      break
    }
    const d = (a[i] - p.x) ** 2 + (a[i + 1] - p.y) ** 2 + (a[i + 2] - p.z) ** 2
    if (
      d < nearest &&
      d < Math.min(merge, 0.58 / a[i + 3]) ** 2 &&
      a[i + 4] * n.x + a[i + 5] * n.y + a[i + 6] * n.z > 0
    ) {
      nearest = d
      slot = i
    }
    // A passing volley displaces superficial dust before a fresh split.
    const value = a[i + 9] + 18 * a[i + 8]
    if (nearest === Infinity && value < retention) {
      retention = value
      slot = i
    }
  }
  if (nearest === Infinity) {
    // Compare the incoming cut with the weakest *existing* cut, too.
    // A shower of light scratches must not cycle through every deep split.
    if (a[slot + 3] && time + 18 * strength < retention) return -1
    a[slot] = p.x
    a[slot + 1] = p.y
    a[slot + 2] = p.z
    a[slot + 3] = Infinity
    a[slot + 4] = n.x
    a[slot + 5] = n.y
    a[slot + 6] = n.z
    a[slot + 7] = rake ?? 0.92 * Math.sin(p.x * 0.34 + p.y * 0.71 + p.z * 0.29)
    a[slot + 8] = a[slot + 10] = a[slot + 11] = 0
  }
  return slot
}

// The socket is already on the bind surface. Re-locating through a pressure
// sphere can move this cut to the other side of a shin. Encode the slope
// in fractures()'s tangent frame (Y pole, Z near the caps), not world yaw.
export function scoreScute(
  pose: Pose,
  site: V3,
  n: V3,
  drag: V3,
  radius: number,
  energy: number,
  time: number,
  tear = false,
): void {
  const cap = Math.abs(n.y) > 0.88
  const u = cap ? drag.y * n.x - drag.x * n.y : drag.x * n.z - drag.z * n.x
  const v = cap ? drag.z - n.z * dot(drag, n) : drag.y - n.y * dot(drag, n)
  const lateral = Math.abs(u) + Math.abs(v) > 0.001
  const rake = lateral ? clamp(v / (u || 1e-6), -12, 12) : 0
  const work = Math.min(0.36, 0.034 * Math.sqrt(energy))
  const i = split(pose, site, n, time, work, rake)
  if (i < 0) return
  const a = pose.skin.scars!
  // Open the puncture along the true slide direction, but never swing a
  // thermal fracture or a neighbouring scar around with the shard.
  if (
    tear && lateral && !a[i + 10] &&
    a[i] === Math.fround(site.x) &&
    a[i + 1] === Math.fround(site.y) &&
    a[i + 2] === Math.fround(site.z)
  )
    a[i + 7] = rake
  a[i + 8] = Math.min(1, a[i + 8] + work)
  a[i + 3] = Math.min(a[i + 3], 1 / (1 + Math.min(2.4, radius) + 3.2 * Math.sqrt(a[i + 8])))
  a[i + 9] = time
}

export class ScuteWear {
  private readonly point = v3()
  private readonly normal = v3()
  private readonly hide?: Hide

  constructor(
    private readonly pose: Pose,
    private readonly volumes: readonly Volume[],
    private readonly titan: Titan,
  ) {
    indexScutes(pose.rig)
    this.hide = hides.get(pose.rig)
  }

  private locate(at: Readonly<V3>): Volume {
    let part = this.volumes[0]
    let gap = Infinity
    for (let i = 0; i < this.volumes.length; i++) {
      const v = this.volumes[i]
      const d = distanceSq(v.center, at)
      if (d < 1e-6) {
        part = v
        break
      }
      const edge = Math.abs(Math.sqrt(d) - v.radius)
      if (edge < gap) {
        part = v
        gap = edge
      }
    }
    const { bone, center, rest, radius } = part
    const { point, normal } = this
    // The sampled centre and its rest point already supply the translation.
    // Apply the transposed rigid rotation, not the pelvis heading.
    const m = this.pose.skin.matrices
    const j = 16 * bone
    const x = at.x - center.x,
      y = at.y - center.y,
      z = at.z - center.z
    const d = Math.sqrt(x * x + y * y + z * z)
    if (d < 0.001) {
      // Radial damage can report only a pressure centre. Bias lateral lobes
      // outboard, and the axial volumes toward their exposed dorsal flank.
      const aft = bone >= Bone.Tail0 || rest.z > (this.titan === 'caldera' ? 6 : 1)
      set(normal, clamp(rest.x / radius, -1, 1), aft ? 0.64 : 0.23, aft ? 0.81 : -0.72)
    } else {
      normal.x = x * m[j] + y * m[j + 1] + z * m[j + 2]
      normal.y = x * m[j + 4] + y * m[j + 5] + z * m[j + 6]
      normal.z = x * m[j + 8] + y * m[j + 9] + z * m[j + 10]
    }
    normalize(normal, normal)
    const reach = clamp(d, 0.89 * radius, 1.08 * radius)
    set(point, rest.x + normal.x * reach, rest.y + normal.y * reach, rest.z + normal.z * reach)
    this.hide?.seat(bone, point, normal)
    return part
  }

  mark(at: Readonly<V3>, loss: number, time: number, heat: boolean): void {
    if (loss <= 0) return
    const part = this.locate(at)
    const slot = split(this.pose, this.point, this.normal, time, loss / 120 + (heat ? loss / 24 : 0))
    if (slot < 0) return
    const a = this.pose.skin.scars!
    const work = Math.min(1, a[slot + 8] + loss / 120)
    const span = Math.min(2.3 + 1.16 * part.radius, 2.6 + 6.5 * Math.sqrt(work))
    // Crossing to a smaller pressure sphere must not close a longer split.
    a[slot + 3] = Math.min(a[slot + 3], 1 / span)
    a[slot + 8] = work
    a[slot + 9] = time
    if (heat) {
      const residual = a[slot + 10] * 2 ** (a[slot + 11] - time)
      a[slot + 10] = Math.min(1, residual + loss / 24)
      a[slot + 11] = time
    }
  }
}
