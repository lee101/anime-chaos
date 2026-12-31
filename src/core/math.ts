// Right handed, metres, Y up. Angles are radians; yaw turns -Z towards +X,
// pitch looks down. Matrices are column-major and act on column vectors.
export interface V3 {
  x: number
  y: number
  z: number
}
export interface Quat extends V3 {
  w: number
}
export type M4 = Float32Array

export const DEG = Math.PI / 180
export const TAU = Math.PI * 2
export const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x))
export const saturate = (x: number) => clamp(x, 0, 1)
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t
export function smoothstep(lo: number, hi: number, x: number): number {
  const t = saturate((x - lo) / (hi - lo))
  return t * t * (3 - 2 * t)
}
export function angleDelta(from: number, to: number): number {
  const d = to - from
  return d - TAU * Math.floor((d + Math.PI) / TAU)
}

// Optional outputs can alias an input; omit them for values that escape a hot loop.
export const v3 = (x = 0, y = 0, z = 0): V3 => ({ x, y, z })
export function set(out: V3, x: number, y: number, z: number): V3 {
  out.x = x
  out.y = y
  out.z = z
  return out
}
export const copy = (a: V3, out = v3()) => set(out, a.x, a.y, a.z)
export const add = (a: V3, b: V3, out = v3()) => set(out, a.x + b.x, a.y + b.y, a.z + b.z)
export const sub = (a: V3, b: V3, out = v3()) => set(out, a.x - b.x, a.y - b.y, a.z - b.z)
export const scale = (a: V3, k: number, out = v3()) => set(out, a.x * k, a.y * k, a.z * k)
export const madd = (a: V3, b: V3, k: number, out = v3()) =>
  set(out, a.x + b.x * k, a.y + b.y * k, a.z + b.z * k)
export const lerp3 = (a: V3, b: V3, t: number, out = v3()) =>
  set(out, lerp(a.x, b.x, t), lerp(a.y, b.y, t), lerp(a.z, b.z, t))
export const dot = (a: V3, b: V3) => a.x * b.x + a.y * b.y + a.z * b.z
export const lengthSq = (a: V3) => dot(a, a)
export const length = (a: V3) => Math.sqrt(lengthSq(a))
export function distanceSq(a: V3, b: V3): number {
  const x = a.x - b.x,
    y = a.y - b.y,
    z = a.z - b.z
  return x * x + y * y + z * z
}
export const distance = (a: V3, b: V3) => Math.sqrt(distanceSq(a, b))
export function cross(a: V3, b: V3, out = v3()): V3 {
  return set(out, a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x)
}
export function normalize(a: V3, out = v3()): V3 {
  const n = lengthSq(a)
  return n > 1e-24 && Number.isFinite(n) ? scale(a, 1 / Math.sqrt(n), out) : set(out, 0, 0, 0)
}
export function forward(yaw: number, pitch = 0, out = v3()): V3 {
  const c = Math.cos(pitch)
  return set(out, Math.sin(yaw) * c, -Math.sin(pitch), -Math.cos(yaw) * c)
}
export function right(yaw: number, out = v3()): V3 {
  return set(out, Math.cos(yaw), 0, Math.sin(yaw))
}

export const quat = (x = 0, y = 0, z = 0, w = 1): Quat => ({ x, y, z, w })
function setQuat(out: Quat, x: number, y: number, z: number, w: number): Quat {
  out.x = x
  out.y = y
  out.z = z
  out.w = w
  return out
}
export function normalizeQuat(q: Quat, out = quat()): Quat {
  const n = dot(q, q) + q.w * q.w
  if (!(n > 1e-24 && Number.isFinite(n))) return setQuat(out, 0, 0, 0, 1)
  const k = 1 / Math.sqrt(n)
  return setQuat(out, q.x * k, q.y * k, q.z * k, q.w * k)
}
// axisAngle uses the mathematical right-hand rule. Game yaw is about -Y.
export function axisAngle(axis: V3, angle: number, out = quat()): Quat {
  const n = lengthSq(axis)
  if (n <= 1e-24) return setQuat(out, 0, 0, 0, 1)
  const k = Math.sin(angle * 0.5) / Math.sqrt(n)
  return setQuat(out, axis.x * k, axis.y * k, axis.z * k, Math.cos(angle * 0.5))
}
export function yawQuat(yaw: number, out = quat()): Quat {
  return setQuat(out, 0, -Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5))
}
// Rotate a local +Y axis along (x,y,z), including directly down. Avoid
// subtracting almost equal lengths when a strut is nearly vertical.
export function alignY(x: number, y: number, z: number, out = quat()): Quat {
  const r2 = x * x + z * z
  if (r2 === 0) return y < 0 ? setQuat(out, 1, 0, 0, 0) : setQuat(out, 0, 0, 0, 1)
  const n = Math.sqrt(r2 + y * y)
  const w = y < 0 ? r2 / (n - y) : n + y
  const k = 1 / Math.sqrt(r2 + w * w)
  return setQuat(out, z * k, 0, -x * k, w * k)
}
export function quatMul(a: Quat, b: Quat, out = quat()): Quat {
  return setQuat(
    out,
    a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    a.w * b.w - dot(a, b),
  )
}
export function rotate(q: Quat, v: V3, out = v3()): V3 {
  const x = 2 * (q.y * v.z - q.z * v.y)
  const y = 2 * (q.z * v.x - q.x * v.z)
  const z = 2 * (q.x * v.y - q.y * v.x)
  return set(
    out,
    v.x + q.w * x + q.y * z - q.z * y,
    v.y + q.w * y + q.z * x - q.x * z,
    v.z + q.w * z + q.x * y - q.y * x,
  )
}

// The three local axes of a body. Keep rotate()'s subtraction order on
// the diagonal: these doubles feed narrow contacts, not the skin palette.
export function rotationAxes(q: Quat, a: V3, b: V3, c: V3): void {
  const xx = 2 * q.x * q.x,
    yy = 2 * q.y * q.y,
    zz = 2 * q.z * q.z
  const xy = 2 * q.x * q.y,
    xz = 2 * q.x * q.z,
    yz = 2 * q.y * q.z
  const wx = 2 * q.w * q.x,
    wy = 2 * q.w * q.y,
    wz = 2 * q.w * q.z
  set(a, 1 - yy - zz, wz + xy, xz - wy)
  set(b, xy - wz, 1 - zz - xx, wx + yz)
  set(c, wy + xz, yz - wx, 1 - xx - yy)
}

export function identity(out: M4 = new Float32Array(16)): M4 {
  out.fill(0, 0, 16)
  out[0] = out[5] = out[10] = out[15] = 1
  return out
}
// Write a unit quaternion and translation directly into a skin matrix palette.
export function rigid(position: V3, q: Quat, out: M4 = new Float32Array(16), offset = 0): M4 {
  const x = q.x * 2,
    y = q.y * 2,
    z = q.z * 2
  const xx = q.x * x,
    xy = q.x * y,
    xz = q.x * z,
    yy = q.y * y,
    yz = q.y * z,
    zz = q.z * z
  const wx = q.w * x,
    wy = q.w * y,
    wz = q.w * z
  out[offset] = 1 - yy - zz
  out[offset + 1] = xy + wz
  out[offset + 2] = xz - wy
  out[offset + 3] = 0
  out[offset + 4] = xy - wz
  out[offset + 5] = 1 - xx - zz
  out[offset + 6] = yz + wx
  out[offset + 7] = 0
  out[offset + 8] = xz + wy
  out[offset + 9] = yz - wx
  out[offset + 10] = 1 - xx - yy
  out[offset + 11] = 0
  out[offset + 12] = position.x
  out[offset + 13] = position.y
  out[offset + 14] = position.z
  out[offset + 15] = 1
  return out
}
// out = a * b. Cache the left side so either operand can be overwritten.
export function mul(a: M4, b: M4, out: M4 = new Float32Array(16)): M4 {
  const a0 = a[0]!,
    a1 = a[1]!,
    a2 = a[2]!,
    a3 = a[3]!
  const a4 = a[4]!,
    a5 = a[5]!,
    a6 = a[6]!,
    a7 = a[7]!
  const a8 = a[8]!,
    a9 = a[9]!,
    a10 = a[10]!,
    a11 = a[11]!
  const a12 = a[12]!,
    a13 = a[13]!,
    a14 = a[14]!,
    a15 = a[15]!
  for (let i = 0; i < 16; i += 4) {
    const x = b[i]!,
      y = b[i + 1]!,
      z = b[i + 2]!,
      w = b[i + 3]!
    out[i] = a0 * x + a4 * y + a8 * z + a12 * w
    out[i + 1] = a1 * x + a5 * y + a9 * z + a13 * w
    out[i + 2] = a2 * x + a6 * y + a10 * z + a14 * w
    out[i + 3] = a3 * x + a7 * y + a11 * z + a15 * w
  }
  return out
}
export function transformPoint(m: M4, p: V3, out = v3()): V3 {
  const x = p.x,
    y = p.y,
    z = p.z
  const iw = 1 / (m[3]! * x + m[7]! * y + m[11]! * z + m[15]!)
  return set(
    out,
    (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) * iw,
    (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) * iw,
    (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) * iw,
  )
}

// WebGPU clip depth: camera space -near -> 0, -far -> 1.
export function perspective(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
  out: M4 = new Float32Array(16),
): M4 {
  const f = 1 / Math.tan(fovY * 0.5)
  out.fill(0, 0, 16)
  out[0] = f / aspect
  out[5] = f
  out[10] = far === Infinity ? -1 : far / (near - far)
  out[11] = -1
  out[14] = near * out[10]!
  return out
}
export function ortho(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
  out: M4 = new Float32Array(16),
): M4 {
  out.fill(0, 0, 16)
  out[0] = 2 / (right - left)
  out[5] = 2 / (top - bottom)
  out[10] = 1 / (near - far)
  out[12] = -(right + left) / (right - left)
  out[13] = -(top + bottom) / (top - bottom)
  out[14] = near / (near - far)
  out[15] = 1
  return out
}
function viewBasis(
  eye: V3,
  rx: number,
  ry: number,
  rz: number,
  bx: number,
  by: number,
  bz: number,
  out: M4,
): M4 {
  const ux = by * rz - bz * ry,
    uy = bz * rx - bx * rz,
    uz = bx * ry - by * rx
  out[0] = rx
  out[1] = ux
  out[2] = bx
  out[3] = 0
  out[4] = ry
  out[5] = uy
  out[6] = by
  out[7] = 0
  out[8] = rz
  out[9] = uz
  out[10] = bz
  out[11] = 0
  out[12] = -(rx * eye.x + ry * eye.y + rz * eye.z)
  out[13] = -(ux * eye.x + uy * eye.y + uz * eye.z)
  out[14] = -(bx * eye.x + by * eye.y + bz * eye.z)
  out[15] = 1
  return out
}
const UP = v3(0, 1, 0)
export function lookAt(eye: V3, target: V3, up = UP, out: M4 = new Float32Array(16)): M4 {
  let x = eye.x - target.x,
    y = eye.y - target.y,
    z = eye.z - target.z
  const d = Math.sqrt(x * x + y * y + z * z)
  if (d === 0) return viewBasis(eye, 1, 0, 0, 0, 0, 1, out)
  x /= d
  y /= d
  z /= d
  let rx = up.y * z - up.z * y,
    ry = up.z * x - up.x * z,
    rz = up.x * y - up.y * x
  if (rx * rx + ry * ry + rz * rz < 1e-16) {
    if (Math.abs(z) < 0.9) {
      rx = y
      ry = -x
      rz = 0
    } else {
      rx = z
      ry = 0
      rz = -x
    }
  }
  const k = 1 / Math.sqrt(rx * rx + ry * ry + rz * rz)
  return viewBasis(eye, rx * k, ry * k, rz * k, x, y, z, out)
}
export function cameraView(
  eye: V3,
  yaw: number,
  pitch: number,
  roll = 0,
  out: M4 = new Float32Array(16),
): M4 {
  const sy = Math.sin(yaw),
    cy = Math.cos(yaw),
    sp = Math.sin(pitch),
    cp = Math.cos(pitch)
  const sr = Math.sin(roll),
    cr = Math.cos(roll)
  return viewBasis(
    eye,
    cy * cr + sy * sp * sr,
    cp * sr,
    sy * cr - cy * sp * sr,
    -sy * cp,
    sp,
    cy * cp,
    out,
  )
}
// NDC (+Y up), not CSS pixels. Construct directly from lens and orientation to
// avoid precision loss when unprojecting a distant depth through an f32 inverse.
export function screenRay(
  x: number,
  y: number,
  fovY: number,
  aspect: number,
  yaw: number,
  pitch: number,
  roll = 0,
  out = v3(),
): V3 {
  const sy = Math.sin(yaw),
    cy = Math.cos(yaw),
    sp = Math.sin(pitch),
    cp = Math.cos(pitch)
  const sr = Math.sin(roll),
    cr = Math.cos(roll),
    t = Math.tan(fovY * 0.5)
  const u = t * (x * aspect * cr - y * sr),
    v = t * (x * aspect * sr + y * cr)
  const f = cp + sp * v
  return normalize(set(out, sy * f + cy * u, cp * v - sp, sy * u - cy * f), out)
}

// Rays return the first nonnegative parameter (metres for unit directions),
// zero inside, Infinity on a miss. Explicit parallel slabs include grazing rays.
export function rayAabb(origin: V3, dir: V3, min: V3, max: V3, limit = Infinity): number {
  let lo = 0,
    hi = limit
  if (dir.x === 0) {
    if (origin.x < min.x || origin.x > max.x) return Infinity
  } else {
    const a = (min.x - origin.x) / dir.x,
      b = (max.x - origin.x) / dir.x
    lo = Math.max(lo, Math.min(a, b))
    hi = Math.min(hi, Math.max(a, b))
    if (lo > hi) return Infinity
  }
  if (dir.y === 0) {
    if (origin.y < min.y || origin.y > max.y) return Infinity
  } else {
    const a = (min.y - origin.y) / dir.y,
      b = (max.y - origin.y) / dir.y
    lo = Math.max(lo, Math.min(a, b))
    hi = Math.min(hi, Math.max(a, b))
    if (lo > hi) return Infinity
  }
  if (dir.z === 0) {
    if (origin.z < min.z || origin.z > max.z) return Infinity
  } else {
    const a = (min.z - origin.z) / dir.z,
      b = (max.z - origin.z) / dir.z
    lo = Math.max(lo, Math.min(a, b))
    hi = Math.min(hi, Math.max(a, b))
  }
  return lo <= hi ? lo : Infinity
}
export function raySphere(
  origin: V3,
  dir: V3,
  center: V3,
  radius: number,
  limit = Infinity,
): number {
  const x = center.x - origin.x,
    y = center.y - origin.y,
    z = center.z - origin.z
  const c = x * x + y * y + z * z - radius * radius
  if (c <= 0) return 0
  const b = x * dir.x + y * dir.y + z * dir.z
  if (b <= 0) return Infinity
  const det = b * b - lengthSq(dir) * c
  if (det < 0) return Infinity
  const t = c / (b + Math.sqrt(det))
  return t <= limit ? t : Infinity
}

// Independent deterministic streams. Hash the stream key, not the number of
// preceding calls, so adding cosmetic detail cannot advance the physics RNG.
export function hash32(n: number): number {
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d)
  n = Math.imul(n ^ (n >>> 15), 0x846ca68b)
  return (n ^ (n >>> 16)) >>> 0
}
export function rng(seed: number, stream = 0): () => number {
  let state = seed ^ hash32(stream)
  return () => {
    state = (state + 0x9e3779b9) | 0
    return hash32(state) / 0x100000000
  }
}
