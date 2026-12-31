import { hash32, yawQuat } from '../core/math'
import { gauge } from '../core/rail-stock'
import { Batch, IndexedMesh, Material, Shape } from '../core/scene'
import { Chainage, crossings, northStop, railHeight, railX, southStop } from './freight-line'
import type { Berth } from './marina'

const sides = [-1, 1]
const half = gauge / 2
// The stock diagram measures tread centres. Gauge is measured between
// running faces 16 mm below the crown: 1.500 - 2 * 0.0325 = 1.435 m.
const face = 0.0325
const crown = 0.019
const guardCentre = half - face - 0.076 - 0.032
const timbers = [0x69594c, 0x786959, 0x62584d, 0x817260, 0x504741, 0x887c6f, 0x645b50, 0x705e52]

function deckClearance(z: number): number {
  let d = Infinity
  for (const c of crossings) d = Math.min(d, Math.abs(z - c.z) - c.half - 1)
  return d
}

interface Section {
  x: number
  y: number
  z: number
  angle: number
  c: number
  s: number
}

// A cross section normal to the survey, not a constant world-X offset.
// Use the same section for the two heads, their webs and the crossing seat.
function section(z: number): Section {
  const angle = -Math.atan2(railX(z + 0.01) - railX(z - 0.01), 0.02)
  return { x: railX(z), y: railHeight(z), z, angle, c: Math.cos(angle), s: Math.sin(angle) }
}

// Sweep one face from left to right. Sharing each pair with the next metre
// keeps a continuous crown even on the reverse curve. The terrain shader
// displaces these vertices and strips the surface on a fresh fracture.
class Strip {
  private last = -1
  constructor(private readonly mesh: IndexedMesh, private readonly roll = 0) {}

  end(): void {
    this.last = -1
  }

  row(f: Section, left: number, y: number, right: number, top = y, panelV?: number): void {
    const m = this.mesh
    const ny = right - left
    const a = y - top - this.roll * ny
    const b = y - top + this.roll * ny
    // Only the precast modules have tooled edges. Keep continuous runs
    // inside a single chart so the paving finish never cuts across them.
    const v = panelV ?? 0.5 + f.z / 512
    const start = panelV === undefined ? 0.35 : 0
    const end = panelV === undefined ? 0.4 : 1
    const i = m.vertex(f.x + f.c * left, y, f.z + f.s * left, f.c * a, ny, f.s * a, start, v)
    m.vertex(f.x + f.c * right, top, f.z + f.s * right, f.c * b, ny, f.s * b, end, v)
    if (this.last >= 0) m.quad(this.last, i, i + 1, this.last + 1)
    this.last = i
  }
}

// Rolled toe, neck, gauge face and rounded shoulder. Share the folds
// along a flank; only the wheel contact band gets the bright finish.
class Flank {
  private last = -1
  constructor(private readonly mesh: IndexedMesh, private readonly side: number) {}

  private point(f: Section, u: number, y: number, nx: number, ny: number): void {
    this.mesh.vertex(f.x + f.c * u, y, f.z + f.s * u, f.c * nx, ny, f.s * nx)
  }

  row(f: Section, u: number): void {
    const m = this.mesh, i = m.count, s = this.side
    this.point(f, u + s * 0.077, f.y * 0.39, s * 0.22, 1)
    this.point(f, u + s * 0.014, f.y * 0.47, s, 0.21)
    this.point(f, u + s * face, f.y - 0.016, s, 0.05)
    this.point(f, u + s * crown, f.y, s * 0.48, 1)
    if (this.last >= 0) {
      for (let k = 0; k < 3; k++) {
        const j = this.last + k, t = i + k
        if (s < 0) m.quad(j, t, t + 1, j + 1)
        else m.quad(j, j + 1, t + 1, t)
      }
    }
    this.last = i
  }
}

// Embedded plates, not individual scene objects.
function plate(m: IndexedMesh, f: Section, u: number, y: number, w: number, d: number): void {
  const i = m.count
  for (const side of sides) {
    const x = u + side * w
    for (const z of sides)
      m.vertex(f.x + f.c * x - f.s * z * d, y, f.z + f.s * x + f.c * z * d, 0, 1, 0)
  }
  m.quad(i, i + 1, i + 3, i + 2)
}

// Reinforced approach seats: folded steel from the field-side socket
// over the toe. The inboard flangeway stays clear down the entire ramp.
function clip(m: IndexedMesh, f: Section, side: number): void {
  const i = m.count
  for (let k = -1; k <= 1; k++) {
    const x = side * (half + 0.09) + k * 0.045
    const y = f.y * (!k ? 0.63 : k === side ? 0.375 : 0.425)
    for (const end of sides) {
      const z = end * (k ? 0.038 : 0.029)
      m.vertex(f.x + f.c * x - f.s * z, y, f.z + f.s * x + f.c * z, f.c * k, 1, f.s * k)
    }
  }
  m.quad(i, i + 1, i + 3, i + 2)
  m.quad(i + 2, i + 3, i + 5, i + 4)
  m.triangle(i, i + 2, i + 4)
  m.triangle(i + 1, i + 5, i + 3)
}

// Coarser chips work up around the foot of a tamped sleeper. Embed the
// open bottom in the bed, with unequal frost-broken faces catching light.
function ballast(m: IndexedMesh, f: Section, u: number, n: number): void {
  const x = f.x + f.c * u,
    z = f.z + f.s * u
  const r = 0.031 + (n & 15) * 0.0024
  const y = 0.17 * f.y
  const a = m.vertex(x - r, y, z - 0.7 * r, -0.6, 1, -0.5)
  m.vertex(x - 0.6 * r, y, z + r, -0.5, 1, 0.6)
  m.vertex(x + r, y, z + 0.3 * r, 0.7, 1, 0.3)
  m.vertex(x + 0.3 * r, y + 0.49 * r, z - 0.28 * r, 0.2, 1, -0.4)
  m.triangle(a, a + 1, a + 3)
  m.triangle(a + 1, a + 2, a + 3)
  m.triangle(a + 2, a, a + 3)
}

function ties(paint: Batch, iron: IndexedMesh, web: IndexedMesh, bed: IndexedMesh): void {
  const chain = new Chainage()
  const pitch = 0.65
  const turn = yawQuat(0)
  for (let i = 0; (i + 0.5) * pitch < chain.length; i++) {
    const f = section(chain.station((i + 0.5) * pitch))
    const clear = deckClearance(f.z)
    if (clear < 0.12) continue
    const n = hash32(i)
    const h = f.y * 0.36
    const width = 2.57 + (n & 15) * 0.009
    paint.rotatedBox(
      f.x,
      h / 2,
      f.z,
      width,
      h,
      0.211 + ((n >>> 18) & 7) * 0.003,
      yawQuat(f.angle, turn),
      timbers[n >>> 29],
      Material.Marking,
    )
    for (const side of sides) {
      plate(iron, f, side * half, f.y * 0.39, 0.155, 0.092)
      if (clear < 8) clip(bed, f, side)
    }
    // Coarse pockets are concentrated where the tamp ends at a road.
    // Leave intact stretches of fines instead of one stone per bay.
    if (!i || clear < 0.53 || (clear > 10 && (n & 3) < 2)) continue
    const gap = section(chain.station(i * pitch + ((n >>> 21) & 15) * 0.014 - 0.105))
    const side = n & 16 ? 1 : -1
    const u = side * (0.96 + ((n >>> 5) & 15) * 0.026)
    ballast(n & 512 ? iron : web, gap, u, n)
    ballast(bed, gap, u + side * 0.086, n >>> 11)
    if (clear < 10) ballast(n & 1024 ? web : bed, gap, -u, n >>> 15)
  }
  // Thirty sleepers per rail. A pair of heavy joint bars laps the web;
  // the wheel still rides the same thin, uninterrupted bearing surface.
  for (let s = pitch * 30; s < chain.length - 0.5; s += pitch * 30) {
    const f = section(chain.station(s))
    if (deckClearance(f.z) < 0.5) continue
    for (const side of sides) {
      const u = side * half
      paint.rotatedBox(
        f.x + f.c * u,
        f.y * 0.62,
        f.z + f.s * u,
        0.127,
        f.y * 0.39,
        0.84,
        yawQuat(f.angle, turn),
        0x4c3932,
        Material.Marking,
      )
    }
  }
}

// Precast crossings have pale replaceable panels over a tarred recess.
// The inner 76 mm slot takes the wheel flange. Flare the guard away from
// the wheel beyond the last panel, not out into the road tyre path.
function decks(concrete: IndexedMesh, iron: IndexedMesh, oxide: IndexedMesh): void {
  for (const c of crossings) {
    const a = c.z - c.half - 1,
      b = c.z + c.half + 1
    const tar = new Strip(iron), westEdge = new Strip(iron), eastEdge = new Strip(iron)
    for (let z = a; z <= b; z++) {
      const f = section(z)
      tar.row(f, -1.89, 0.03, 1.89)
      westEdge.row(f, -1.98, 0.002, -1.89, 0.045)
      eastEdge.row(f, 1.89, 0.045, 1.98, 0.002)
    }
    for (const side of sides) {
      const guard = new Strip(oxide),
        left = new Strip(iron),
        right = new Strip(iron)
      for (let z = a - 1; z <= b + 1; z++) {
        const f = section(z)
        const u = side * (guardCentre - (z < a || z > b ? 0.13 : 0))
        guard.row(f, u - 0.032, 0.051, u + 0.032)
        left.row(f, u - 0.032, 0.01, u - 0.032, 0.051)
        right.row(f, u + 0.032, 0.051, u + 0.032, 0.01)
      }
    }
    // Divide each road into complete casts. The 24 mm through joints
    // meet across the track, with paired steel lifting inserts set back
    // from the seams on each panel, never over a running or check rail.
    const count = Math.round((b - a) / 1.7)
    const pitch = (b - a) / count
    const centreEdge = guardCentre - 0.046
    for (let i = 0; i < count; i++) {
      const z = a + i * pitch
      const west = new Strip(concrete),
        centre = new Strip(concrete),
        east = new Strip(concrete)
      for (let j = 0; j <= 2; j++) {
        const f = section(z + 0.012 + (pitch - 0.024) * j / 2)
        west.row(f, -1.89, 0.045, -half - 0.085, 0.045, j / 2)
        centre.row(f, -centreEdge, 0.045, centreEdge, 0.045, j / 2)
        east.row(f, half + 0.085, 0.045, 1.89, 0.045, j / 2)
      }
      for (const end of sides) {
        const f = section(z + pitch / 2 + end * (pitch / 2 - 0.31))
        for (const side of sides) {
          plate(iron, f, side * (centreEdge - 0.19), 0.047, 0.032, 0.057)
          plate(iron, f, side * (half + 0.27), 0.047, 0.032, 0.057)
          plate(iron, f, side * 1.7, 0.047, 0.032, 0.057)
        }
      }
    }
  }
}

// A single supported stop beyond each travel limit. Both shoes and the
// raking struts go with the beam when the foundation breaks away.
function buffer(yard: Berth, z: number, heading: number): void {
  yard.place(railX(z), z, heading)
  for (const side of sides) {
    const x = side * half
    yard.box(x, 0.088, 0.9, 0.31, 0.19, 1.72, 0x7b4937, Material.Metal)
    yard.box(x, 0.68, 0.4, 0.22, 1.08, 0.25, 0x543a31, Material.Metal)
    yard.rod(x, 0.16, 1.57, x, 1.14, 0.4, 0.18, 0x8d5138, Material.Metal, Shape.Box)
    yard.box(x, 1.16, 0.105, 0.43, 0.34, 0.16, 0x302d2a, Material.Rubber)
  }
  yard.box(0, 1.16, 0.297, 2.71, 0.39, 0.24, 0xb83b28, Material.Metal)
  for (const x of [-1.19, 0, 1.19]) yard.box(x, 1.16, 0.17, 0.26, 0.35, 0.025, 0xede4ca)
  yard.end(0, 0.65, 0.89, 1.77)
}

function surface(mesh: IndexedMesh, tint: number): Batch {
  const out = new Batch(1, mesh)
  out.castShadow = false
  out.shape(Shape.Mesh, 0, 0, 0, 1, 1, 1, tint, Material.Marking)
  return out
}

export function permanentWay(yard: Berth, paint: Batch): Batch[] {
  const head = new IndexedMesh(1300, 3900)
  const web = new IndexedMesh(6700, 26700)
  const bed = new IndexedMesh(4500, 11500)
  const iron = new IndexedMesh(8500, 16400)
  const left = new Strip(bed),
    right = new Strip(bed),
    stone = new Strip(web),
    stain = new Strip(iron)
  const rails = sides.map((side) => ({
    u: side * half,
    tread: new Strip(head, 0.14),
    west: new Flank(web, -1),
    east: new Flank(web, 1),
  }))
  for (let z = northStop; z <= southStop; z++) {
    const f = section(z)
    const clear = deckClearance(z)
    // Keep metre resolution through grades and both bends. The level
    // tangents need only every other section, including both stop faces.
    if (z !== southStop && z !== northStop && (z & 1) && !f.s && clear > 11) continue
    const h = f.y
    for (const r of rails) {
      r.west.row(f, r.u)
      r.east.row(f, r.u)
      r.tread.row(f, r.u - crown, h, r.u + crown)
    }
    if (clear < 0) {
      left.end()
      right.end()
      stone.end()
      stain.end()
      continue
    }
    // Crushed shoulder feathering into the apron. Oil collects in the
    // four-foot under the stopped engines, biased towards the service side.
    const n = hash32(z)
    const lip = h * 0.21
    const l = -1.32 - ((n >>> 14) & 15) * 0.012
    const r = 1.32 + ((n >>> 18) & 15) * 0.012
    left.row(f, -1.82 - (n & 31) * 0.011, 0.002, l, lip)
    stone.row(f, l, lip, r)
    right.row(f, r, lip, 1.81 + ((n >>> 5) & 31) * 0.01, 0.002)
    const end = Math.max(0, 1 - Math.min(z - northStop, southStop - z) / 42)
    const west = -0.09 - end * 0.4 - ((n >>> 10) & 15) * 0.009
    stain.row(f, west, lip + 0.004, 0.08 + (n >>> 28) * 0.011)
  }
  ties(paint, iron, web, bed)
  decks(bed, iron, web)
  buffer(yard, northStop, Math.PI)
  buffer(yard, southStop, 0)
  return [
    surface(bed, 0xafa99f),
    surface(iron, 0x353331),
    surface(web, 0x765b49),
    surface(head, 0xc4d3de),
  ]
}
