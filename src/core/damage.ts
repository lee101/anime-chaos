import type { V3 } from './math'
import type {
  BlastExposure,
  BodyView,
  DamageCause,
  DamageEvent,
  DamageKind,
  DamageReceiver,
  DamageRequest,
  DamageSink,
  EntityId,
  Falloff,
  HitKind,
  Ray,
  RayHit,
  RaySource,
} from './world'

function copy(out: V3, value: Readonly<V3>): void {
  out.x = value.x
  out.y = value.y
  out.z = value.z
}

// Recycle storage by wave, not by receiver. A producer can reuse its input vectors
// immediately, even to emit several different contacts during one callback.
class Slot implements DamageEvent {
  id = 0
  parentId = 0
  exposure: BlastExposure | undefined
  source = 0
  instigator = 0
  kind: DamageKind = 'kinetic'
  readonly from = { x: 0, y: 0, z: 0 }
  private readonly end = { x: 0, y: 0, z: 0 }
  private readonly axis = { x: 0, y: 0, z: 0 }
  to: V3 | undefined
  direction: V3 | undefined
  radius = 0
  endRadius = 0
  amount = 0
  playerLimit = Infinity
  groundCoupling = 1
  bearingWork: number | undefined
  bearingId: number | undefined
  impulse = 0
  falloff: Falloff = 'linear'

  set(id: number, request: DamageRequest, parent: DamageCause | undefined): void {
    this.id = id
    this.parentId = parent?.id ?? 0
    this.source = request.source
    this.instigator = parent?.instigator ?? request.instigator ?? request.source
    this.kind = request.kind
    copy(this.from, request.from)
    this.to = request.to ? this.end : undefined
    if (request.to) copy(this.end, request.to)
    this.direction = request.direction ? this.axis : undefined
    if (request.direction) copy(this.axis, request.direction)
    this.radius = request.radius
    this.endRadius = request.endRadius ?? request.radius
    this.amount = request.amount
    this.playerLimit = request.playerLimit ?? Infinity
    this.groundCoupling = request.groundCoupling ?? 1
    this.bearingWork = request.bearingWork
    this.bearingId = request.bearingId
    this.impulse = request.impulse ?? 0
    this.falloff = request.falloff ?? 'linear'
  }
}

/** One queue per run. FIFO events × fixed receiver order. Dispatch once per tick;
 * children precede the next tick's fresh inputs and never interrupt the current wave. */
export class DamageQueue implements DamageSink {
  private incoming: Slot[] = []
  private spare: Slot[] = []
  private count = 0
  private sequence = 0
  private active: DamageEvent | undefined

  constructor(private readonly cover?: { capture(event: DamageRequest): BlastExposure | undefined }) {}

  get pending(): number {
    return this.count
  }

  enqueue(request: DamageRequest, cause?: DamageCause): number {
    const slot = (this.incoming[this.count++] ??= new Slot())
    slot.set(++this.sequence, request, cause ?? this.active)
    return slot.id
  }

  dispatch(receivers: readonly DamageReceiver[]): number {
    if (this.active) throw new Error('Cannot dispatch damage inside a damage receiver')
    const count = this.count
    if (!count) return 0
    const wave = this.incoming
    this.incoming = this.spare
    this.spare = wave
    this.count = 0
    try {
      for (let i = 0; i < count; i++) {
        const event = wave[i]!
        this.active = event
        // Freeze once before any receiver breaks cover. A later FIFO event
        // can use that breach; a line charge has no single pressure origin.
        event.exposure =
          event.kind === 'blast' && !event.to && (event.amount || event.impulse)
            ? this.cover?.capture(event)
            : undefined
        for (let j = 0; j < receivers.length; j++) receivers[j]!.applyDamage(event, this)
      }
    } finally {
      this.active = undefined
    }
    return count
  }
}

/** Closest parameter on the closed segment. Degenerate segments pick the start. */
export function segmentT(from: Readonly<V3>, to: Readonly<V3>, point: Readonly<V3>): number {
  const x = to.x - from.x,
    y = to.y - from.y,
    z = to.z - from.z
  const lengthSq = x * x + y * y + z * z
  if (!lengthSq) return 0
  const dot = x * (point.x - from.x) + y * (point.y - from.y) + z * (point.z - from.z)
  return Math.max(0, Math.min(1, dot / lengthSq))
}

export function segmentDistanceSq(
  from: Readonly<V3>,
  to: Readonly<V3>,
  point: Readonly<V3>,
): number {
  const t = segmentT(from, to, point)
  const x = point.x - from.x - t * (to.x - from.x)
  const y = point.y - from.y - t * (to.y - from.y)
  const z = point.z - from.z - t * (to.z - from.z)
  return x * x + y * y + z * z
}

/** Peak influence [0,1] over a swept sphere. Sample each target once, multiplying
 * amount by this weight. Optional out receives the already weighted impulse vector.
 * targetRadius expands the field for sphere contacts; use zero at a known surface. */
export function damageWeight(
  hit: DamageRequest | DamageEvent,
  point: Readonly<V3>,
  targetRadius = 0,
  impulseOut?: V3,
): number {
  const from = hit.from
  let x = point.x - from.x,
    y = point.y - from.y,
    z = point.z - from.z
  let radius = hit.radius + targetRadius
  const to = hit.to
  if (to) {
    const dx = to.x - from.x,
      dy = to.y - from.y,
      dz = to.z - from.z
    const end = (hit.endRadius ?? hit.radius) + targetRadius
    const dr = end - radius
    const a = dx * dx + dy * dy + dz * dz
    const b = x * dx + y * dy + z * dz
    let t: number
    if (dr === 0) {
      t = a ? Math.max(0, Math.min(1, b / a)) : 0
    } else {
      // Minimize (a*t² - 2*b*t + c)/(radius + dr*t)². Axis projection alone
      // misses the flanks of a widening fan. A non-minimum leaves only the caps.
      const c = x * x + y * y + z * z
      const slope = a * radius + b * dr
      if (slope > 0) t = Math.max(0, Math.min(1, (b * radius + c * dr) / slope))
      else {
        const cap = (x - dx) ** 2 + (y - dy) ** 2 + (z - dz) ** 2
        t = cap === 0 || c * end * end > cap * radius * radius ? 1 : 0
      }
      radius += t * dr
    }
    x -= t * dx
    y -= t * dy
    z -= t * dz
  }
  const d2 = x * x + y * y + z * z
  let weight = 0
  if (d2 <= radius * radius) {
    weight = d2 === 0 || hit.falloff === 'flat' ? 1 : 1 - Math.sqrt(d2) / radius
    if (hit.falloff === 'quadratic') weight *= weight
    if (weight && hit.kind === 'blast' && 'exposure' in hit && hit.exposure)
      weight *= hit.exposure.transmission(x, y, z, targetRadius)
  }
  if (impulseOut) {
    if (hit.direction) {
      x = hit.direction.x
      y = hit.direction.y
      z = hit.direction.z
    }
    const strength = weight * (hit.impulse ?? 0)
    const norm2 = hit.direction ? x * x + y * y + z * z : d2
    const scale = strength && norm2 ? strength / Math.sqrt(norm2) : 0
    impulseOut.x = x * scale
    impulseOut.y = y * scale
    impulseOut.z = z * scale
  }
  return weight
}

function opposite(out: V3, direction: Readonly<V3>): void {
  out.x = -direction.x
  out.y = -direction.y
  out.z = -direction.z
}

/** Closed finite ray. Infinity on miss, zero from inside (cover cannot be skipped). */
export function rayBox(ray: Ray, min: Readonly<V3>, max: Readonly<V3>, normal?: V3): number {
  let near = 0,
    far = ray.range
  let face: keyof V3 | undefined
  for (let i = 0; i < 3; i++) {
    const axis = i === 0 ? 'x' : i === 1 ? 'y' : 'z'
    const o = ray.origin[axis],
      d = ray.direction[axis]
    if (d === 0) {
      if (o < min[axis] || o > max[axis]) return Infinity
      continue
    }
    const entry = ((d > 0 ? min[axis] : max[axis]) - o) / d
    const exit = ((d > 0 ? max[axis] : min[axis]) - o) / d
    if (entry > near) {
      near = entry
      face = axis
    }
    far = Math.min(far, exit)
    if (near > far) return Infinity
  }
  if (normal) {
    if (face) {
      normal.x = normal.y = normal.z = 0
      normal[face] = ray.direction[face] > 0 ? -1 : 1
    } else opposite(normal, ray.direction)
  }
  return near
}

export function raySphere(ray: Ray, center: Readonly<V3>, radius: number, normal?: V3): number {
  const x = center.x - ray.origin.x,
    y = center.y - ray.origin.y,
    z = center.z - ray.origin.z
  const c = x * x + y * y + z * z - radius * radius
  const d = ray.direction
  if (c <= 0) {
    if (normal) opposite(normal, d)
    return 0
  }
  // A short panel sweep is commonly inside the *group* bound but many
  // metres from each limb or wheel. Even a head-on hit must reach the shell.
  if (c > ray.range * (2 * radius + ray.range)) return Infinity
  const b = x * d.x + y * d.y + z * d.z
  const discriminant = b * b - c
  if (b <= 0 || discriminant < 0) return Infinity
  const distance = c / (b + Math.sqrt(discriminant))
  if (distance > ray.range) return Infinity
  if (normal) {
    if (radius > 0) {
      normal.x = (d.x * distance - x) / radius
      normal.y = (d.y * distance - y) / radius
      normal.z = (d.z * distance - z) / radius
    } else opposite(normal, d)
  }
  return distance
}

/** Settle ties by stable entity/part ID, not broad-phase enumeration order.
 * Use a scratch normal for each test, never write directly into nearest.normal. */
export function recordHit(
  ray: Ray,
  nearest: RayHit,
  distance: number,
  id: EntityId,
  kind: HitKind,
  part = 0,
  normal?: Readonly<V3>,
  body?: BodyView,
): void {
  if (
    id === ray.ignore ||
    distance === Infinity ||
    !(distance >= 0 && distance <= ray.range && distance <= nearest.distance)
  )
    return
  if (
    distance === nearest.distance &&
    nearest.id !== -1 &&
    (id > nearest.id || (id === nearest.id && part >= nearest.part))
  )
    return
  nearest.striking = false
  nearest.mass = body?.mass ?? Infinity
  if (body) {
    copy(nearest.velocity, body.velocity)
    copy(nearest.center, body.position)
  } else {
    nearest.velocity.x = nearest.velocity.y = nearest.velocity.z = 0
    nearest.center.x = nearest.center.y = nearest.center.z = 0
  }
  nearest.id = id
  nearest.part = part
  nearest.kind = kind
  nearest.distance = distance
  if (normal) copy(nearest.normal, normal)
  else opposite(nearest.normal, ray.direction)
}

/** Aggregate all subsystems, with no camera visibility or render LOD filtering. */
export function firstHit(ray: Ray, sources: readonly RaySource[], out: RayHit): boolean {
  out.mass = Infinity
  out.velocity.x = out.velocity.y = out.velocity.z = 0
  out.center.x = out.center.y = out.center.z = 0
  out.id = out.part = -1
  out.kind = 'miss'
  out.striking = false
  out.distance = ray.range
  out.normal.x = out.normal.y = out.normal.z = 0
  for (let i = 0; i < sources.length; i++) sources[i]!.trace(ray, out)
  out.point.x = ray.origin.x + ray.direction.x * out.distance
  out.point.y = ray.origin.y + ray.direction.y * out.distance
  out.point.z = ray.origin.z + ray.direction.z * out.distance
  return out.id !== -1
}
