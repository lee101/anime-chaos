import { set, v3 } from '../core/math'
import { Batch, INSTANCE_WORDS, type DrawFrame } from '../core/scene'
import { drawPedestrian, type Activity, type Pedestrian } from './pedestrian'
import { tailoring } from './resident-tailor'

export const SIGHT = 205
export const PART_LIMIT = 5000

// The same lens gate on the live street and after a cut. Include a margin
// for an extended hand or a falling body; never use it to advance a pose.
export class StreetLens {
  private x = 0
  private y = 0
  private z = 0
  private c = 1
  private s = 0
  private a = 1
  private b = 0
  private horizontal = 0
  private vertical = 0
  private yaw = 0
  private pitch = 0
  private fov = 0
  private aspect = 0
  scale = 1

  focus({ eye, yaw, pitch, fovY, aspect }: DrawFrame['camera']): boolean {
    if (
      this.x === eye.x && this.y === eye.y && this.z === eye.z &&
      this.yaw === yaw && this.pitch === pitch && this.fov === fovY && this.aspect === aspect
    ) return false
    this.x = eye.x
    this.y = eye.y
    this.z = eye.z
    this.c = Math.cos((this.yaw = yaw))
    this.s = Math.sin(yaw)
    this.a = Math.cos((this.pitch = pitch))
    this.b = Math.sin(pitch)
    this.fov = fovY
    this.aspect = aspect
    const tangent = Math.tan(fovY / 2)
    this.vertical = tangent + 0.07
    this.horizontal = this.vertical * aspect
    // Projected height relative to the normal 57-degree lens. A telephoto
    // shot can promote a face without pulling the whole district into IK.
    this.scale = Math.max(0.5, Math.min(1.5, tangent / 0.543)) ** 2
    return true
  }

  visible(x: number, y: number, z: number): boolean {
    x -= this.x
    z -= this.z
    if (x * x + z * z > SIGHT * SIGHT) return false
    y += 0.85 - this.y
    const ahead = x * this.s - z * this.c
    const d = ahead * this.a - y * this.b
    return d >= -2 && Math.abs(this.c * x + this.s * z) <= d * this.horizontal + 3 &&
      Math.abs(y * this.a + ahead * this.b) <= d * this.vertical + 3
  }
}

const STRIDE = 28
const CAPACITY = 312 // under 38 KiB, including one immutable reference per witness
const activities: Activity[] = ['walk', 'run', 'hide', 'fall', 'down']
const code = { walk: 0, run: 1, hide: 2, fall: 3, down: 4 }
type Pose = { -readonly [K in Exclude<keyof Pedestrian, 'site' | 'path'>]-?: NonNullable<Pedestrian[K]> } & {
  site: Pedestrian['site']
  path: Pedestrian['path']
}

type Identity = Readonly<Pick<Pose, 'id' | 'seed' | 'path' | 'site' | 'height' | 'refuge'>>

// Signed unit pairs, including exact zero. Keep the root, both unrolled
// contacts, the gait clock and the actual velocities at full precision.
function pair(x: number, y: number): number {
  if (!x && !y) return 0
  return (Math.round(32767 * x) & 0xffff) | (Math.round(32767 * y) << 16)
}

function first(word: number): number {
  return ((word << 16) >> 16) / 32767
}

function second(word: number): number {
  return (word >> 16) / 32767
}

// Fixed-step outputs only: no live residents, contacts, zone links or borrowed
// bodies in history. The survey and immutable building spec can be shared.
export class ResidentTake {
  private readonly data: Float32Array
  private readonly words: Uint32Array
  private readonly identities: Identity[]
  private prefix?: Uint32Array
  count = 0
  index = -1

  constructor(private readonly capacity = CAPACITY) {
    this.data = new Float32Array(STRIDE * capacity)
    this.words = new Uint32Array(this.data.buffer)
    this.identities = new Array(capacity)
  }

  get bytes(): number {
    return 384 + this.count * (STRIDE * 4 + 8)
  }

  snapshot(spare?: ResidentTake): ResidentTake {
    const copy = spare?.capacity === this.count ? spare : new ResidentTake(this.count)
    copy.index = this.index
    copy.count = this.count
    // Neighbouring exposures usually have the same witness count. Reuse
    // the exact source window, never a view into a retiring history slot.
    const length = this.count * STRIDE
    if (length === this.words.length) copy.words.set(this.words)
    else {
      if (this.prefix?.length !== length) this.prefix = this.words.subarray(0, length)
      copy.words.set(this.prefix)
    }
    for (let i = 0; i < this.count; i++) copy.identities[i] = this.identities[i]
    return copy
  }

  store(p: Pose & { readonly identity: Identity }): boolean {
    const n = this.count++
    this.identities[n] = p.identity
    const d = this.data, w = this.words
    let i = n * STRIDE
    d[i++] = p.position.x
    d[i++] = p.position.y
    d[i++] = p.position.z
    w[i++] = code[p.activity] | (code[p.previous] << 3) | (+p.wading << 6) |
      (+(p.supportSide > 0) << 7) | ((p.tumble + 1) << 8) | (+!!p.site << 10) |
      (p.floor << 11) | (Math.round(p.squeeze * 2047) << 20)
    d[i++] = p.phase
    d[i++] = p.age
    d[i++] = p.yaw
    d[i++] = p.vx
    d[i++] = p.vy
    d[i++] = p.vz
    d[i++] = p.leftFoot.x
    d[i++] = p.leftFoot.y
    d[i++] = p.leftFoot.z
    d[i++] = p.leftFoot.yaw
    d[i++] = p.rightFoot.x
    d[i++] = p.rightFoot.y
    d[i++] = p.rightFoot.z
    d[i++] = p.rightFoot.yaw
    w[i++] = pair(p.leftFoot.grade, p.rightFoot.grade)
    w[i++] = pair(p.lean, p.startle)
    w[i++] = pair(p.waveX, p.waveZ)
    w[i++] = pair(p.gustX, p.gustZ)
    w[i++] = pair(p.stride, p.thrust)
    w[i++] = pair(p.yawRate / 12, p.span / 2)
    // Keep the target bearing at full angular precision below. These
    // three smooth blends and the palm cue share a single existing word.
    w[i++] = (Math.round(p.stair * 511) & 1023) | ((Math.round(p.beckon * 1023) & 2047) << 10) |
      ((Math.round(p.attention * 511) & 1023) << 21) | (+!!p.signal << 31)
    // Falling bodies use the three route/attention slots for slab release.
    if (p.activity === 'fall') {
      d[i++] = p.catchWeight
      d[i++] = p.tread
      d[i] = p.slip
    } else {
      w[i++] = pair(p.watch / Math.PI, p.elevation)
      d[i++] = p.s
      d[i] = p.wait
    }
    return this.count < this.capacity
  }

  draw(frame: DrawFrame, batch: Batch, lens: StreetLens, p: Pose): void {
    const d = this.data
    for (let n = 0; n < this.count; n++) {
      let i = n * STRIDE
      if (!lens.visible(d[i], d[i + 1], d[i + 2])) continue
      const identity = this.identities[n], w = this.words
      set(p.position, d[i++], d[i++], d[i++])
      const bits = w[i++]
      p.id = identity.id
      p.seed = identity.seed
      p.path = identity.path
      p.site = bits & 1024 ? identity.site : undefined
      p.height = identity.height
      p.refuge = identity.refuge
      p.activity = activities[bits & 7]
      p.previous = activities[(bits >>> 3) & 7]
      p.wading = !!(bits & 64)
      p.supportSide = bits & 128 ? 1 : -1
      p.tumble = ((bits >>> 8) & 3) - 1
      p.floor = (bits >>> 11) & 511
      p.squeeze = (bits >> 20) / 2047
      p.phase = d[i++]
      p.age = d[i++]
      p.yaw = d[i++]
      p.vx = d[i++]
      p.vy = d[i++]
      p.vz = d[i++]
      p.leftFoot.x = d[i++]
      p.leftFoot.y = d[i++]
      p.leftFoot.z = d[i++]
      p.leftFoot.yaw = d[i++]
      p.rightFoot.x = d[i++]
      p.rightFoot.y = d[i++]
      p.rightFoot.z = d[i++]
      p.rightFoot.yaw = d[i++]
      p.leftFoot.grade = first(w[i])
      p.rightFoot.grade = second(w[i++])
      p.lean = first(w[i])
      p.startle = second(w[i++])
      p.waveX = first(w[i])
      p.waveZ = second(w[i++])
      p.gustX = first(w[i])
      p.gustZ = second(w[i++])
      p.stride = first(w[i])
      p.thrust = second(w[i++])
      p.yawRate = first(w[i]) * 12
      p.span = second(w[i++]) * 2
      const cue = w[i++]
      p.stair = ((cue << 22) >> 22) / 511
      p.beckon = ((cue << 11) >> 21) / 1023
      p.attention = ((cue << 1) >> 22) / 511
      p.signal = cue >>> 31
      if (p.activity === 'fall') {
        p.catchWeight = d[i++]
        p.tread = d[i++]
        p.slip = d[i]
      } else {
        p.watch = first(w[i]) * Math.PI
        p.elevation = second(w[i++])
        p.s = d[i++]
        p.wait = d[i]
      }
      drawPedestrian(frame, p, batch, lens.scale)
      if (batch.count >= PART_LIMIT) break
    }
  }
}

const exposures = new WeakMap<DrawFrame, ResidentExposure>()

// Registration is constant work on ordinary frames. Only an actual film
// sample asks for the street behind the camera or packs any contact history.
export class ResidentExposure {
  readonly batch = new Batch(512, tailoring)
  readonly lens = new StreetLens()
  index = -1
  time = -Infinity
  take?: ResidentTake

  constructor(readonly collect: (take: ResidentTake) => void) {}

  begin(frame: DrawFrame): void {
    if (frame.retained[this.index] !== this.batch) {
      this.index = frame.retained.indexOf(this.batch)
      if (this.index < 0) this.index = frame.retained.push(this.batch) - 1
      exposures.set(frame, this)
    }
    this.time = frame.time
    this.lens.focus(frame.camera)
    this.batch.clear()
  }
}

function submitted(frame: DrawFrame): ResidentExposure | undefined {
  const live = exposures.get(frame)
  if (live && live.time === frame.time && frame.retained[live.index] === live.batch) return live
}

// The optical mask uses only the actual rendered poses. A resident outside
// the lens or displaced by the part budget cannot block a photograph.
export function foregroundCrowd(frame: DrawFrame): Batch | undefined {
  return submitted(frame)?.batch
}

export function recordedResidents(frame: DrawFrame): ResidentTake | undefined {
  const live = submitted(frame)
  if (!live) return
  const take = (live.take ??= new ResidentTake())
  take.index = live.index
  take.count = 0
  live.collect(take)
  if (take.count) return take
}

export class ResidentPlayback {
  // One reusable batch, including doubling on growth and the last whole pose.
  static readonly allowance = 2 * (PART_LIMIT + 128) * INSTANCE_WORDS * 4 + 2048
  readonly batch = new Batch(0, tailoring)
  private readonly lens = new StreetLens()
  // Give the decoder a fixed layout. Adding dozens of properties on
  // first use leaves every later joint read on a dictionary-backed pose.
  private readonly pose: Pose = {
    id: 0, seed: 0, path: undefined, site: undefined, height: 0, refuge: 0,
    position: v3(),
    leftFoot: { x: 0, y: 0, z: 0, yaw: 0, grade: 0 },
    rightFoot: { x: 0, y: 0, z: 0, yaw: 0, grade: 0 },
    activity: 'walk', previous: 'walk', wading: false, supportSide: 1,
    tumble: 0, floor: 0, squeeze: 0, phase: 0, age: 0, yaw: 0,
    vx: 0, vy: 0, vz: 0, lean: 0, startle: 0, waveX: 0, waveZ: 0, gustX: 0, gustZ: 0,
    stride: 0, thrust: 0, yawRate: 0, span: 0, stair: 0, beckon: 0, attention: 0, signal: 0,
    catchWeight: 0, tread: 0, slip: 0, watch: 0, elevation: 0, s: 0, wait: 0,
  }
  active?: ResidentTake

  get bytes(): number {
    return this.batch.words.byteLength + 2048
  }

  project(frame: DrawFrame, take: ResidentTake): boolean {
    if (!this.lens.focus(frame.camera) && this.active === take) return false
    this.active = take
    this.batch.clear()
    take.draw(frame, this.batch, this.lens, this.pose)
    return true
  }
}
