import { clamp, distanceSq, set, v3, type V3 } from '../core/math'
import { INSTANCE_WORDS, Material, type Batch, type DrawFrame } from '../core/scene'

const SIDE = 64
const CELL = 3
const HALF = (SIDE * CELL) / 2
const SOLID = (1 << Material.Facade) | (1 << Material.Roof) | (1 << Material.Concrete) |
  (1 << Material.Glass) | (1 << Material.Metal)

// Slabs, walls and roofs belong to the exposure. Voxelise only the receiver's
// neighbourhood. A bit per four metres of height keeps an overpass hollow.
export class ReplayStreet {
  private readonly posts = new Uint32Array(SIDE * SIDE)
  // Only a locked-off lens needs a second layer. Its district can stay
  // rasterised while traffic, debris and the collapse are surveyed afresh.
  private district?: Uint32Array
  // A travelling listener cannot reuse the voxel columns, but can reuse
  // the location-independent material and size tests on an immutable shot.
  private solids?: WeakMap<NonNullable<Batch['recorded']>, Uint32Array>
  private readonly fixed: Batch['recorded'][] = []
  private readonly centre = v3()
  private survey = -Infinity
  private pending?: DrawFrame
  private requested = 0
  readonly point = v3()

  // An opening shot may be replaced before any arrival or shore survey.
  // Borrow only the current draw; project it on the first actual ray.
  update(frame: DrawFrame, now: number): void {
    this.pending = frame
    this.requested = now
  }

  private measure(frame: DrawFrame): void {
    this.pending = undefined
    const { eye } = frame.camera
    if (this.requested < this.survey && distanceSq(eye, this.centre) < 12 ** 2) return
    const locked = this.survey !== -Infinity && eye.x === this.centre.x && eye.z === this.centre.z
    if (!locked && this.survey !== -Infinity) this.solids ??= new WeakMap()
    this.survey = this.requested + 0.2
    set(this.centre, eye.x, eye.y, eye.z)
    const { retained } = frame
    const { fixed, posts } = this
    if (locked) {
      // A film page includes bounds, visibility and revision. Check the
      // actual exposure, not a batch shell that may have been rebound.
      for (let i = 0; i < fixed.length; i++) {
        if (fixed[i] && retained[i]?.recorded !== fixed[i]) {
          fixed.length = 0
          break
        }
      }
      if (!fixed.length) {
        posts.fill(0)
        fixed.length = retained.length
        for (let i = retained.length - 1; i >= 0; i--) {
          const page = retained[i], shot = page.recorded
          // Only predict stability for pages unchanged up to live time.
          // A future cut or reverse seek still checks the identity above.
          if (!shot || shot.revision !== shot.source.revision || !page.visible || !page.count) continue
          fixed[i] = shot
          this.nearby(page)
        }
        ;(this.district ??= new Uint32Array(posts.length)).set(posts)
      } else posts.set(this.district!)
    } else {
      fixed.length = 0
      posts.fill(0)
    }
    for (let i = retained.length - 1; i >= 0; i--) {
      const page = retained[i]
      if (!fixed[i] && page.visible && page.count) this.nearby(page)
    }
    this.project(frame.dynamic)
  }

  private nearby(page: Batch): void {
    const b = page.bounds
    if (b && (Math.abs(b.center.x - this.centre.x) > HALF + b.radius ||
      Math.abs(b.center.z - this.centre.z) > HALF + b.radius)) return
    // No index on the opening cut, for small meshes or for a changing
    // exposure. One bit per instance on large, still-standing city plates.
    const { recorded, count } = page
    if (!this.solids || count < 512 || !recorded || recorded.revision !== recorded.source.revision)
      return this.project(page)
    let mask = this.solids.get(recorded)
    if (!mask) {
      mask = new Uint32Array((count + 31) >>> 5)
      this.solids.set(recorded, mask)
      return this.project(page, mask)
    }
    const d = page.data
    for (let j = 0; j < mask.length; j++) {
      let bits = mask[j]
      while (bits) {
        const bit = Math.clz32(bits)
        bits ^= 0x80000000 >>> bit
        const i = (j * 32 + bit) * INSTANCE_WORDS
        this.place(d, i, d[i + 1], d[i + 4], d[i + 5], d[i + 6])
      }
    }
  }

  private project(page: Batch, mask?: Uint32Array): void {
    const { data: d, words, count } = page
    for (let j = 0, i = 0; j < count; j++, i += INSTANCE_WORDS) {
      const material = (words[i + 7] >>> 24) & 15
      if (!(SOLID & (1 << material))) continue
      const a = d[i + 4], b = d[i + 5], c = d[i + 6]
      if (a * b + b * c + c * a < 15) continue
      const y = d[i + 1]
      if (y + b * 0.5 < 0.7 || (b < 1 && y < 2.5)) continue
      if (mask) mask[j >>> 5] |= 0x80000000 >>> j
      this.place(d, i, y, a, b, c)
    }
  }

  private place(d: Float32Array, i: number, y: number, a: number, b: number, c: number): void {
    const reach = HALF + (a + b + c) * 0.5
    const x = d[i] - this.centre.x, z = d[i + 2] - this.centre.z
    if (x > reach || x < -reach || z > reach || z < -reach) return
    this.stamp(d, i, x, y, z, a, b, c)
  }

  // Keep rotation and the nested coverage loops out of the cold scan of
  // the whole city. Most pages never contribute a single occupied post.
  private stamp(
    d: Float32Array, i: number, x: number, y: number, z: number,
    a: number, b: number, c: number,
  ): void {
    const q = d[i + 8], r = d[i + 9], s = d[i + 10], w = d[i + 11]
    let dx, dy, dz
    if (q === 0 && s === 0) {
      // Most recorded walls and floor plates are still upright.
      const along = Math.abs(0.5 - r * r), across = Math.abs(r * w)
      dx = along * a + across * c
      dy = b * 0.5
      dz = across * a + along * c
    } else {
      dy = Math.abs(q * r + s * w) * a + Math.abs(0.5 - q * q - s * s) * b + Math.abs(r * s - q * w) * c
      dx = Math.abs(0.5 - r * r - s * s) * a + Math.abs(q * r - s * w) * b + Math.abs(q * s + r * w) * c
      dz = Math.abs(q * s - r * w) * a + Math.abs(r * s + q * w) * b + Math.abs(0.5 - q * q - r * r) * c
    }
    if (y + dy < 0.7 || y - dy >= 128) return
    const mask = (-1 << Math.max(0, (y - dy) >> 2)) & (0xffffffff >>> (31 - Math.min(31, (y + dy) >> 2)))
    const left = Math.max(0, Math.floor((x - dx + HALF) / CELL))
    const right = Math.min(SIDE - 1, Math.floor((x + dx + HALF) / CELL))
    const front = Math.max(0, Math.floor((z - dz + HALF) / CELL))
    const back = Math.min(SIDE - 1, Math.floor((z + dz + HALF) / CELL))
    const { posts } = this
    for (let row = front; row <= back; row++)
      for (let k = row * SIDE + left; k <= row * SIDE + right; k++) posts[k] |= mask
  }

  private column(x: number, z: number): number {
    const u = Math.floor((x - this.centre.x + HALF) / CELL)
    const v = Math.floor((z - this.centre.z + HALF) / CELL)
    return u < 0 || u >= SIDE || v < 0 || v >= SIDE ? 0 : this.posts[v * SIDE + u]
  }

  shelter(x: number, z: number): number {
    if (this.pending) this.measure(this.pending)
    const column = this.column(x, z)
    return clamp((32 - Math.clz32(column)) / 10, 0, 1)
  }

  // Return path length to the first occupied cell, leaving clearance at
  // both ends for wall thickness and the source's own storey.
  trace(ear: V3, x: number, y: number, z: number, margin: number): number {
    if (this.pending) this.measure(this.pending)
    const dx = x - ear.x, dy = y - ear.y, dz = z - ear.z
    const distance = Math.sqrt(dx * dx + dy * dy + dz * dz)
    const end = Math.min(155, distance - margin)
    for (let d = 3.5; d < end; d += 2) {
      const u = d / distance
      const py = ear.y + u * dy
      if (py < 0 || py >= 128) continue
      const px = ear.x + u * dx, pz = ear.z + u * dz
      if (this.column(px, pz) & (1 << (py >> 2))) {
        set(this.point, px, py, pz)
        return d
      }
    }
    return 0
  }
}
