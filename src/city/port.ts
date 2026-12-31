import { axisAngle, hash32, TAU, v3, yawQuat } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { TerrainGrid } from '../core/scene'
import { BAY } from '../core/world'
import { gateWidth, gateX, gateZ } from './drydock'
import { headwall } from './headwall'
import { Berth, marina } from './marina'
import { permanentWay } from './permanent-way'
import type { Landmark, Plan } from './plan'
import type { Gardens } from './streets'
import type { Freight } from './works'

const white = 0xe9e4d6
const zinc = 0x929d9c
const steel = 0x4e5659
const iron = 0x343a3b
const safety = 0xe7aa42
const oxide = 0x9b4631
const red = 0xc23d24
const sides = [-1, 1]
const freight = [0x864236, 0xaf4d34, 0x3c6082, 0x6c7769, 0x275563, 0xc2b8a0, 0xc07a37, 0x984235]

function chassis(b: Berth): void {
  // Open down the middle even when uncoupled. Keep the twistlock bolsters,
  // landing legs, axles and underride bar on the same steel frame.
  for (const x of [-5.81, -3.44, 5.81]) b.box(x, 1.05, 0, 0.32, 0.26, 2.44, oxide, Material.Metal)
  b.box(-4.8, 1.02, 0, 1.71, 0.13, 1.28, steel, Material.Metal)
  b.box(5.77, 0.46, 0, 0.15, 0.19, 2.33, white, Material.Metal)
  for (const x of [2.39, 3.5, 4.61]) {
    b.rod(x, 0.49, -0.64, x, 0.49, 0.64, 0.19, steel)
    for (const side of sides) {
      b.rod(x, 0.49, 0.61 * side, x, 0.49, 1.18 * side, 0.98, iron, Material.Rubber)
      b.rod(x, 0.49, 1.18 * side, x, 0.49, 1.21 * side, 0.52, zinc)
    }
  }
  for (const side of sides) {
    b.box(3.5, 0.72, side * 0.52, 2.58, 0.32, 0.16, steel, Material.Metal)
    b.box(0, 1.01, side * 0.52, 11.69, 0.31, 0.22, oxide, Material.Metal)
    b.box(5.77, 0.74, side * 0.78, 0.14, 0.46, 0.14, steel, Material.Metal)
    b.box(5.97, 1.04, side * 0.86, 0.04, 0.14, 0.43, red)
    b.box(-3.44, 0.47, side * 0.88, 0.18, 0.96, 0.18, steel, Material.Metal)
    b.box(-3.44, 0.05, side * 0.88, 0.42, 0.1, 0.36, iron, Material.Metal)
  }
}

// Pipe consignments ride an ISO flat rack. The bearers, stanchions and
// lashings belong to the twistlocked load, not the pavement underneath.
function pipeRack(b: Berth, x: number, y: number, length: number, paint: number): void {
  b.box(x, y + 0.12, 0, length, 0.24, 2.43, paint, Material.Metal)
  const end = length / 2 - 0.24
  for (const s of sides) {
    const u = x + s * end * 0.65
    b.box(x + s * (end + 0.15), y + 0.96, 0, 0.16, 1.92, 2.43, paint, Material.Metal)
    b.box(u, y + 0.31, 0, 0.28, 0.14, 2.37, 0x937349, Material.Wood)
    b.rod(x - end, y + 0.89, s * 0.51, x + end, y + 0.89, s * 0.51, 1.02, zinc)
    for (const side of sides)
      b.rod(u, y + 0.22, side * 1.16, u, y + 2.32, 0, 0.09, safety, Material.Metal, Shape.Box)
  }
  b.rod(x - end, y + 1.77, 0, x + end, y + 1.77, 0, 1.02, steel)
}

// A set-down box is paint, not another slab or damage receiver. Follow the
// terrain with short chords, tracing the two different radii of the bogie.
function setDown(b: Berth, m: Freight): void {
  b.place(m.x, m.z, m.yaw)
  const color = m.duty === 'lift' ? white : safety
  for (const side of sides) {
    for (const end of sides) {
      b.box(end * 5.21, 0.038, side * 1.48, 1.94, 0.012, 0.19, color, Material.Marking)
      b.box(end * 6.09, 0.038, side * 1.04, 0.18, 0.012, 0.72, color, Material.Marking)
      b.box(end * 3, 0.023, side * 0.94, 6, 0.01, 0.39, 0x514c48, Material.Marking)
    }
  }
  if (!m.turn) return
  const r = Math.abs(m.turn),
    sign = Math.sign(m.turn)
  const count = Math.ceil((r * Math.PI) / 5)
  const half = Math.PI / (4 * count)
  const turn = yawQuat(0)
  for (let i = 0; i < count; i++) {
    const a = half * (2 * i + 1)
    yawQuat(-sign * a, turn)
    for (const side of sides) {
      const radius = r + side * 0.94
      const mid = radius * Math.cos(half)
      b.box(
        -6 - mid * Math.sin(a),
        0.023,
        sign * (r - mid * Math.cos(a)),
        2 * radius * Math.sin(half) + 0.05,
        0.01,
        side < 0 ? 0.54 : 0.4,
        side < 0 ? 0x464342 : 0x544f4b,
        Material.Marking,
        0,
        Shape.Box,
        turn,
      )
    }
  }
}

function container(b: Berth, p: Plan, m: Freight, n: number): void {
  if (m.duty === 'bay' || m.duty === 'lift') return
  if (m.duty === 'frame') {
    chassis(b)
    b.end(0, 0.59, 0, 6.14)
    return
  }
  const industrial = p.options.district === 'sable'
  const trailer =
    m.duty === 'reefer' ||
    (industrial && !m.duty && p.inSite(m.x + 8 * Math.cos(m.yaw), m.z + 8 * Math.sin(m.yaw)))
  const pad = industrial && !trailer && p.shore(m.x, m.z) === 'paving'
  const bonded = pad && m.duty === 'bonded'
  const tiers = bonded ? 2 + (n & 1) : pad ? (n % 7 < 2 ? 3 : n % 7 < 6 ? 2 : 1) : 1
  const count = !trailer && !bonded && n % 5 === 0 ? 2 : 1
  const length = 12 / count - 0.08
  if (trailer) chassis(b)
  // Twistlocks join the tiers into one vertical load path. Paired twenties
  // have separate feet and separate damage owners all the way to the top.
  for (let i = 0; i < count; i++) {
    const x = ((i + 0.5) * 12) / count - 6
    const door = x + length * 0.5
    let base = trailer ? 1.18 : 0
    for (let tier = 0; tier < tiers; tier++) {
      const seed = tier ? hash32(n + tier) : n
      if (
        industrial &&
        !trailer &&
        !bonded &&
        tier === tiers - 1 &&
        ((seed >>> (8 + i * 2)) & 3) === 0
      ) {
        pipeRack(b, x, base, length, seed & 1 ? oxide : 0x255560)
        base += 2.37
        break
      }
      const cold = industrial && (trailer || (!bonded && (seed & 15) === 7))
      const paint = cold ? white : freight[(seed + i * 3) % freight.length]
      const h = (seed >> 4) & 1 ? 2.86 : 2.58
      const mid = base + h / 2
      const inset = cold ? 0.51 : 0
      b.box(x + inset / 2, mid, 0, length - 0.12 - inset, h, 2.36, paint, Material.Metal)
      // In a dense block the lower cells present their door bars and the
      // dark joint between courses. Only the top box has exposed roof ribs.
      if (bonded && tier < tiers - 1) {
        b.box(x, base + 0.085, 0, length, 0.17, 2.46, steel, Material.Metal)
        for (const s of sides) {
          b.box(door - 0.031, mid, s * 0.54, 0.08, h - 0.16, 0.085, zinc, Material.Metal)
          b.box(x - 4.1, mid + 0.42, s * 1.18, 1.8, 0.48, 0.05, seed & 1 ? white : safety)
        }
        base += h
        continue
      }
      if (cold) {
        // The chiller faces the tractor, opposite the doors and dock seal.
        const back = x - length / 2
        b.box(back + 0.32, mid, 0, 0.52, h, 2.28, zinc, Material.Metal)
        b.box(back + 0.05, mid + 0.17, 0, 0.08, 1.71, 2.02, steel, Material.Metal)
        for (let j = 0; j < 3; j++)
          b.box(back + 0.02, mid - 0.39 + j * 0.48, 0, 0.04, 0.09, 2, white, Material.Metal)
      }
      for (const s of sides) {
        b.box(x, base + 0.07, s * 1.18, length, 0.14, 0.12, steel, Material.Metal)
        b.box(door - 0.071, mid, s * 0.6, 0.095, h - 0.16, 1.16, paint, Material.Metal)
        b.box(door - 0.015, mid, s * 0.38, 0.054, h - 0.1, 0.059, zinc, Material.Metal)
        if (cold) {
          b.box(x, base + 0.48, s * 1.181, length - 0.3, 0.23, 0.036, 0x237885)
          b.box(door - 1.63, base + h * 0.68, s * 1.181, 1.48, 0.43, 0.036, 0x365268)
        } else {
          b.box(
            door - 1.63,
            base + h * 0.68,
            s * 1.181,
            1.48,
            0.43,
            0.036,
            seed & 1 ? white : safety,
          )
          for (let a = 0.18; a < length; a += pad ? 2.92 : 1.44)
            b.box(x - length / 2 + a, mid, s * 1.185, 0.145, h - 0.21, 0.11, paint, Material.Metal)
        }
      }
      base += h
      if (tier !== tiers - 1) continue
      b.box(x, base - 0.02, 0, length - 0.18, 0.09, 2.28, paint, Material.Roof)
      for (const s of sides)
        b.box(x, base - 0.05, s * 1.18, length, 0.13, 0.12, paint, Material.Metal)
      if (cold) b.box(x - length / 2 + 0.35, base + 0.05, 0, 0.57, 0.12, 2.27, zinc, Material.Metal)
      else
        for (let a = 0.18; a < length; a += 1.73)
          b.box(x - length / 2 + a, base + 0.035, 0, 0.145, 0.073, 2.24, paint, Material.Metal)
    }
    b.end(x, base / 2, 0, Math.hypot(length / 2, base / 2, 1.25))
  }
}

const deck = 13.6
const outreach = 18

function marineRail(p: Plan, m: Freight): boolean {
  if (m.type !== 'rail' || m.duty === 'through' || p.options.district !== 'sable') return false
  const c = Math.cos(m.yaw),
    s = Math.sin(m.yaw)
  return (
    p.inSite(m.x - 13 * c, m.z - 13 * s) &&
    p.shore(m.x + (6 + outreach) * c, m.z + (6 + outreach) * s) === 'sea'
  )
}

// Only roll the covers back for a loader whose spout reaches the open hold.
function feeds(p: Plan, rail: Landmark, ship: Landmark): boolean {
  if (!marineRail(p, rail)) return false
  const dx = rail.x + (6 + outreach) * Math.cos(rail.yaw) - ship.x
  const dz = rail.z + (6 + outreach) * Math.sin(rail.yaw) - ship.z
  const c = Math.cos(ship.yaw),
    s = Math.sin(ship.yaw)
  return Math.abs(dx * c + dz * s - 3.5) < 1.9 && Math.abs(dz * c - dx * s) < 2.8
}

// The outreach and its counterweight stay with the outer portal, never
// with the ship. Keep the spout clear of the coaming even at full drop.
function shipLoader(b: Berth, x: number): void {
  const head = x + outreach
  b.box(x - 3.7, deck + 2.8, 0, 4.2, 2.16, 4.32, steel, Material.Metal)
  b.box(x - 3.7, deck + 3.94, 0, 4.29, 0.2, 4.44, white, Material.Roof)
  for (const side of sides) {
    const z = side * 1.89
    b.rod(x - 5, deck + 4, z, x, deck + 9, z, 0.37, oxide, Material.Metal, Shape.Box)
    b.rod(x, deck, z, x, deck + 9, z, 0.52, red, Material.Metal, Shape.Box)
    b.rod(x, deck + 9, z, head, deck + 1.36, z, 0.15, steel)
    b.rod(x, deck + 9, z, x + 10, deck + 1.36, z, 0.12, steel)
    b.box(x + 12, deck, z, 12, 0.49, 0.34, oxide, Material.Metal)
    b.box(x + 12, deck + 1.36, z, 12, 0.26, 0.26, safety, Material.Metal)
    for (let i = 0; i < 6; i++) {
      const u = x + 6 + i * 2
      const y = i % 2 ? 1.36 : 0
      b.rod(u, deck + y, z, u + 2, deck + 1.36 - y, z, 0.18, oxide, Material.Metal, Shape.Box)
    }
  }
  b.box(x, deck + 9, 0, 0.68, 0.54, 4.25, red, Material.Metal)
  b.box(x, deck + 9.44, 0, 0.29, 0.36, 0.29, 0xff4920, Material.Glass, 2.6)
  b.box(x + 12, deck + 0.48, 0, 12, 1.22, 3.62, zinc, Material.Metal)
  b.box(head, deck + 0.51, 0, 2.82, 2.56, 4.12, white, Material.Metal)
  b.box(head, deck + 1.88, 0, 3.01, 0.22, 4.24, oxide, Material.Roof)
  b.drum(head, 10.48, 0, 1.93, 4.84, steel)
  b.drum(head, 6.24, 0, 1.42, 3.92, zinc)
  b.drum(head, 4.36, 0, 2.16, 0.51, safety)
  b.end(x + 6, 11.6, 0, 16)
}

// Each 12 m conveyor panel is carried by its own portal straddling the track.
// The braces clear the loading gauge and stop at the joint in the gallery.
function conveyor(b: Berth, x: number, discharge: boolean, feed = 0, marine = false): void {
  for (const side of sides) {
    const z = side * 2.1
    b.box(x, 0.24, z, 1.48, 0.52, 0.75, 0xb7afa1, Material.Concrete)
    b.box(x, deck / 2, z, 0.54, deck, 0.47, oxide, Material.Metal)
    for (const end of sides)
      b.rod(x, 7.5, z, x + end * 4, deck, z, 0.27, oxide, Material.Metal, Shape.Box)
    b.box(x, deck, z, 11.98, 0.45, 0.34, steel, Material.Metal)
    b.box(x, deck + 1.76, z, 11.98, 0.29, 0.28, safety, Material.Metal)
    for (let i = 0; i < 6; i++) {
      const u = x - 6 + 2 * i
      const y = i % 2 ? 1.76 : 0
      b.rod(u, deck + y, z, u + 2, deck + 1.76 - y, z, 0.15, oxide, Material.Metal, Shape.Box)
    }
    b.box(x, deck - 0.39, side * 1.55, 1.47, 0.19, 0.41, 0xffd185, Material.Glass, 2.7)
  }
  b.box(x, deck - 0.25, 0, 1.54, 0.3, 4.38, steel, Material.Metal)
  b.box(x, deck, 0, 11.99, 0.32, 4.34, zinc, Material.Metal)
  b.box(x, deck + 0.7, 0, 11.99, 1.08, 2.59, 0xb8b3a2, Material.Metal)
  b.box(x, deck + 1.3, 0, 11.99, 0.22, 2.78, 0xc7c5b9, Material.Roof)
  if (marine) return shipLoader(b, x)
  if (feed) {
    // Lap the curved bin wall. Brace the take-off on this portal so a
    // lost silo leaves a supported, severed stub.
    const side = Math.sign(feed)
    const length = Math.abs(feed) + 0.85
    const mid = side * length * 0.5
    b.box(x, deck + 0.77, mid, 2.15, 1.26, length, zinc, Material.Metal)
    b.box(x, deck + 1.49, mid, 2.39, 0.19, length, white, Material.Roof)
    b.rod(x, 10, side * 2.1, x, deck + 0.16, feed, 0.26, oxide, Material.Metal, Shape.Box)
  }
  if (discharge) {
    b.box(x, deck + 0.99, 0, 2.68, 2.35, 3.15, white, Material.Metal)
    b.box(x, deck + 2.22, 0, 2.93, 0.19, 3.4, oxide, Material.Roof)
    b.box(x, 11.94, 0, 1.83, 3.19, 1.95, steel, Material.Metal)
    b.drum(x, 8.36, 0, 1.17, 4.08, zinc)
    b.drum(x, 6.44, 0, 1.38, 0.34, safety)
  }
  b.end(x, 7.95, 0, 10.4)
}

// A 12 m grain car is chocked over two scale panels. A break between
// them takes one bogie and its hopper, not the far end of the siding.
function hopper(b: Berth, x: number, paint: number, loaded: boolean): void {
  const end = x < 6 ? -1 : 1
  for (const dx of [0.38, 1.96])
    b.rod(x + end * dx, 0.8, -0.88, x + end * dx, 0.8, 0.88, 0.92, iron)
  b.box(x, 1.36, 0, 5.95, 0.25, 2.88, steel, Material.Metal)
  b.box(x, 1.86, 0, 4.86, 0.79, 1.97, paint, Material.Metal)
  b.box(x + end * 2.86, 3.14, 0, 0.17, 2.15, 2.88, paint, Material.Metal)
  for (const side of sides) {
    b.box(x, 3.14, side * 1.35, 5.9, 2.15, 0.18, paint, Material.Metal)
    b.box(x, 4.24, side * 1.35, 5.96, 0.13, 0.26, zinc, Material.Metal)
    b.box(x, 2.84, side * 1.46, 0.17, 2.93, 0.14, steel, Material.Metal)
  }
  b.box(x, 2.18, 0, 5.92, 0.19, 2.64, iron, Material.Metal)
  if (loaded) b.box(x - end * 0.1, 3.1, 0, 5.77, 1.71, 2.54, 0xc4a26c, Material.Sand)
}

// Like the hopper, split the well at the scale joint. Each half carries a
// twenty on its own pins and a two-axle bogie directly above the railheads.
function flatcar(b: Berth, x: number, paint: number): void {
  const end = Math.sign(x - 6 * Math.sign(x))
  for (const dx of [0.45, 2.02]) {
    const u = x + end * dx
    b.rod(u, 0.8, -0.91, u, 0.8, 0.91, 0.92, iron)
  }
  b.box(x, 1.38, 0, 5.98, 0.24, 2.62, oxide, Material.Metal)
  for (const s of sides) b.box(x, 1.27, s * 1.34, 5.98, 0.53, 0.17, safety, Material.Metal)
  b.twenty(x, 1.5, 0, paint)
}

function rail(b: Berth, p: Plan, m: Freight, n: number, paint?: Berth): void {
  const c = Math.cos(m.yaw),
    s = Math.sin(m.yaw)
  // A transverse run from a bin wall to open water carries only the belt;
  // the inland runs also take standard-gauge freight beneath the portals.
  if (marineRail(p, m)) {
    conveyor(b, -6, false)
    conveyor(b, 6, false, 0, true)
    return
  }
  // Only load under the elevator spout. Keep the same owner order:
  // four scale panels followed by the two independent conveyor portals.
  let gallery = false,
    first = 0,
    last = 0
  for (const site of p.buildings) {
    if (p.options.district !== 'sable') break
    if (site.style !== 'silo') continue
    const dx = site.x - m.x,
      dz = site.z - m.z
    const along = c * dx + s * dz
    const across = c * dz - s * dx
    const u = Math.abs(Math.cos(m.yaw - site.yaw)),
      v = Math.abs(Math.sin(m.yaw - site.yaw))
    const half = (BAY / 2) * (u * site.baysX + v * site.baysZ)
    const gap = Math.abs(across) - (BAY / 2) * (v * site.baysX + u * site.baysZ)
    if (Math.abs(along) > 12 + half || gap > 7) continue
    const feed = Math.sign(across) * gap
    gallery = true
    if (along < 0 && Math.abs(along + 6) < half - 1) first = feed
    if (along >= 0 && Math.abs(along - 6) < half - 1) last = feed
    break
  }
  if (m.duty === 'through') {
    // The weigh-house portals were cut down flush with the slab. Leave
    // the bolt pockets and rust shadows at their original foot centres.
    if (gallery && paint) {
      paint.place(m.x, m.z, m.yaw)
      for (const end of sides)
        for (const side of sides) {
          const x = end * 6,
            z = side * 2.1
          paint.box(x, 0.012, z, 1.48, 0.024, 0.75, 0x9e9281, Material.Marking)
          paint.box(x, 0.027, z, 0.64, 0.008, 0.54, 0x794934, Material.Marking)
          for (const bolt of sides)
            paint.box(x + bolt * 0.44, 0.027, z, 0.11, 0.009, 0.15, iron, Material.Marking)
        }
    }
    return
  }
  const loading = gallery && (n & 3) !== 0
  for (let x = -9; x <= 9; x += 6) {
    b.box(x, 0.028, 0, 5.99, 0.085, 4.1, 0x817b6d, Material.Stone)
    for (let j = 0; j < 8; j++)
      b.box(
        x + (j - 3.5) * 0.75,
        0.115,
        0,
        0.27,
        0.14,
        2.68,
        (n + j) % 3 ? 0x64554a : 0x514742,
        Material.Wood,
      )
    for (const s of sides) {
      b.box(x, 0.24, s * 0.75, 5.995, 0.15, 0.125, 0x74564a, Material.Metal)
      b.box(x, 0.319, s * 0.75, 5.995, 0.045, 0.087, 0xc2bdad, Material.Metal)
    }
    if (loading && x > 0) hopper(b, x, n & 4 ? 0x58726f : oxide, !!(n & 8))
    if (m.duty === 'train') {
      flatcar(b, x, freight[(n + (x + 9) / 2) % freight.length])
      b.end(x, 2.04, 0, 4.19)
    } else b.end(x, 0.18, 0, 3.65)
  }
  if (gallery) {
    conveyor(b, -6, false, first)
    conveyor(b, 6, true, last)
  }
}

function pump(b: Berth, n: number, transfer: boolean): void {
  const color = n & 1 ? red : 0x18746c
  for (const s of sides) {
    const x = 3 * s
    // Two free-standing canopy bays with a joint on centre. The pump island
    // is not a roof support and can blow out before the posts are severed.
    b.box(x, 2.25, -0.82, 0.58, 4.51, 0.62, white, Material.Metal)
    b.box(x, 0.54, -0.82, 0.68, 1.08, 0.72, steel, Material.Metal)
    for (const z of sides) {
      b.rod(x, 3.32, -0.82, x, 4.59, z * 2.67, 0.19, steel, Material.Metal, Shape.Box)
      b.box(x, 4.42, z * 2.46, 0.68, 0.14, 0.4, n & 1 ? 0xffe5b4 : 0x8bcfff, Material.Glass, 3.2)
      b.box(x, 4.89, z * 3.83, 5.99, 0.47, 0.18, color)
      b.box(x, 4.68, z * 3.91, 5.99, 0.07, 0.055, 0xffd185, Material.Glass, 0.94)
    }
    b.box(x, 4.73, 0, 5.99, 0.51, 7.61, white, Material.Metal)
    b.box(x, 5.01, 0, 5.89, 0.12, 7.36, 0xbab7ad, Material.Roof)
    b.box(s * 5.92, 4.87, 0, 0.16, 0.5, 7.85, color)
    if (transfer) {
      // A paired truck rack, fed up the back of the post. Split the
      // pipe at the canopy joint so one lost bay leaves a severed end.
      b.drum(x, 2.99, -1.3, 0.36, 6, zinc)
      b.rod(x, 5.83, -1.3, x, 5.83, 0.74, 0.36, zinc)
      b.rod(0, 5.83, 0.74, x, 5.83, 0.74, 0.36, color)
      b.box(x, 5.36, 0.74, 0.72, 0.61, 0.68, steel, Material.Metal)
      b.drum(x, 3.97, 0.74, 0.28, 1.23, zinc)
      const tip = x + s * (n & 2 ? 1.51 : 0.53)
      b.rod(x, 3.42, 0.74, tip, 3.42, 2.82, 0.25, safety)
      b.drum(tip, 2.67, 2.82, 0.18, 1.65, iron, Material.Rubber)
      b.drum(tip, 1.9, 2.82, 0.36, 0.26, red)
    }
    b.end(x, 2.57, 0, 5.61)

    b.box(x, 0.09, 0.61, 3.76, 0.19, 1.78, 0xb7ab99, Material.Concrete)
    b.box(x, 0.69, 0.61, 1.42, 1.08, 0.84, color, Material.Metal)
    b.box(x, 1.53, 0.61, 1.54, 0.77, 0.86, white)
    b.box(x, 1.64, 1.04, 1.1, 0.41, 0.04, 0x204851, Material.Glass)
    b.box(x, 1.69, 1.07, 0.67, 0.13, 0.03, 0xc6fac9, Material.Glass, 0.92)
    for (const side of sides) {
      const dx = x + side * 0.73
      b.rod(dx, 1.81, 0.6, dx + side * 0.4, 0.47, 0.6, 0.074, iron, Material.Rubber)
      b.rod(dx + side * 0.4, 0.47, 0.6, dx, 1.17, 0.83, 0.074, iron, Material.Rubber)
      b.drum(x + side * 1.54, 0.62, 0.62, 0.2, 0.9, safety)
      b.drum(x + side * 1.54, 0.9, 0.62, 0.21, 0.14, iron)
    }
    b.end(x, 0.97, 0.61, 2.32, 'steel', 1800 + (n % 7) * 100)
  }
}

function tank(b: Berth, n: number): void {
  const h = 7.6 + (n % 4) * 0.64
  const paint = n & 1 ? 0xdcdcd1 : 0xb1b9b8
  const stripe = n & 2 ? oxide : 0xcf842f
  b.drum(0, 0.16, 0, 8.68, 0.34, 0xa1998b, Material.Concrete)
  b.drum(0, 0.31 + h / 2, 0, 8.12, h, paint)
  b.drum(0, 0.53, 0, 8.19, 0.34, steel)
  b.drum(0, h - 0.74, 0, 8.17, 0.58, stripe)
  for (let i = 1; i <= 3; i++) b.drum(0, 0.3 + (h * i) / 4, 0, 8.19, 0.067, zinc)
  b.drum(0, h + 0.31, 0, 8.33, 0.15, white)
  b.box(0, h + 0.72, 0, 8.13, 0.72, 8.13, paint, Material.Metal, 0, Shape.Cone)
  b.drum(0, h + 1.25, 0, 0.86, 0.6, steel)
  b.drum(0, h + 1.59, 0, 1.21, 0.12, white)
  b.drum(-2.74, h + 0.81, -0.28, 0.96, 0.47, zinc)
  // A perimeter catwalk, hatch and riser, all attached to this shell.
  for (let i = 0; i < 10; i++) {
    const a = (TAU * i) / 10,
      next = (TAU * (i + 1)) / 10
    const x = Math.cos(a) * 3.92,
      z = Math.sin(a) * 3.92
    b.drum(x, h + 0.85, z, 0.074, 1.01, steel)
    b.rod(x, h + 1.35, z, Math.cos(next) * 3.92, h + 1.35, Math.sin(next) * 3.92, 0.082, safety)
  }
  b.drum(-4.18, h * 0.5 + 0.43, 0, 0.32, h + 0.86, stripe)
  b.rod(-4.18, h + 0.86, 0, -3, h + 0.86, -0.28, 0.32, stripe)
  b.end(0, h / 2 + 0.67, 0, Math.hypot(h / 2 + 1, 4.34), 'steel', 30000 + (n % 20001))

  // The independently footed access ladder and transfer manifold can be
  // stripped by a near miss without turning the whole rack into one target.
  for (const s of sides) b.drum(4.48, (h + 1.39) / 2, s * 0.46, 0.123, h + 1.4, safety)
  for (let y = 0.43; y < h + 0.5; y += 0.46)
    b.box(4.48, y, 0, 0.12, 0.092, 0.9, steel, Material.Metal)
  b.box(4.45, h + 0.35, 0, 0.91, 0.14, 1.12, zinc, Material.Metal)
  // Supply and return turn down inside the containment pad; keep the
  // valve station clear of the rungs and accessible from the apron.
  b.box(4.48, 0.27, 2.46, 0.96, 0.56, 4.21, 0x9f9686, Material.Concrete)
  const y = n & 4 ? 2.78 : 1.67
  for (const z of [1.32, 4.14]) {
    b.drum(4.48, (y + 0.53) / 2, z, 0.44, y - 0.48, stripe)
    b.drum(4.48, 0.82, z, 0.66, 0.17, steel)
  }
  b.rod(4.48, y, 1.24, 4.48, y, 4.23, 0.44, zinc)
  b.rod(4.48, y, 2.2, 3.27, y, 2.2, 0.38, stripe)
  b.drum(4.48, y + 0.41, 2.95, 0.22, 0.54, steel)
  b.drum(4.48, y + 0.69, 2.95, 0.67, 0.11, red)
  b.end(4.48, h / 2 + 0.64, 1.41, h / 2 + 1.4)
}

// Only a ferry lying alongside a crane's working face takes freight. The
// same pairing determines the boom reach and whether it needs a spreader.
function workingBerth(crane: Landmark, vessel: Landmark): boolean {
  if (crane.type !== 'crane' || vessel.type !== 'ferry') return false
  const c = Math.cos(crane.yaw),
    s = Math.sin(crane.yaw)
  const x = vessel.x - crane.x,
    z = vessel.z - crane.z
  const forward = x * c + z * s
  return forward > 9 && forward < 30 && Math.abs(z * c - x * s) < 16
}

function crane(b: Berth, p: Plan, m: Landmark, n: number): void {
  const paint = n & 1 ? 0xc8612f : 0xd78a30
  const c = Math.cos(m.yaw),
    s = Math.sin(m.yaw)
  // Luff the arm higher where the berth backs on to a shed. Its foot and
  // counterweight stay over the carriage, not over the waterside service lane.
  let reach = 5
  const loading =
    p.options.district === 'sable' && p.landmarks.some((ship) => workingBerth(m, ship))
  // An inboard exchange box is surveyed on the crane centreline. Keep the
  // shoes fixed; slew only the machinery above the bearing to that box.
  const landing =
    loading &&
    p.landmarks.find((slot: Freight) => {
      if (slot.duty !== 'lift') return false
      const dx = m.x - slot.x,
        dz = m.z - slot.z
      const back = dx * c + dz * s
      return back > 6 && back < 20 && Math.abs(dx * s - dz * c) < 0.01
    })
  if (landing) reach = Math.hypot(m.x - landing.x, m.z - landing.z)
  else {
    const limit = loading ? 20 : 13 + (n % 5)
    while (reach < limit && !p.inSite(m.x + (reach + 1) * c, m.z + (reach + 1) * s, 1.85)) reach++
  }
  const lift = Math.sqrt(21 * 21 - (reach - 1) ** 2)
  const tip = 12.6 + lift
  for (const side of sides) {
    const z = side * 4.69
    b.box(0, 0.13, z, 9.82, 0.26, 0.61, steel, Material.Metal)
    b.box(0, 0.84, z, 9.47, 1.19, 1.57, paint, Material.Metal)
    for (const end of sides) {
      b.rod(end * 3.61, 1.37, z, end * 2.21, 9.84, z, 0.72, paint, Material.Metal, Shape.Box)
      b.rod(end * 3.61, 1.38, z, -end * 2.21, 9.69, z, 0.26, oxide)
      b.box(end * 3.61, 1.64, z, 1.64, 0.51, 1.76, iron, Material.Metal)
    }
    b.box(0, 9.86, z, 7.87, 0.55, 1.86, paint, Material.Metal)
    b.box(0, 10.37, z, 7.5, 0.57, 1.62, zinc, Material.Metal)
    b.box(0, 10.41, z + side * 0.83, 6.97, 0.21, 0.075, white)
    b.end(0, 5.28, z, 7.34)
  }

  // Central trestle carries the slewing ring and everything rotating with it.
  // Each flanking outrigger above remains on its own shoes if this bay tears.
  for (const side of sides) {
    const z = side * 2.18
    b.box(0, 0.39, z, 8.21, 0.81, 1.26, steel, Material.Metal)
    for (const end of sides) {
      b.rod(end * 3.32, 0.71, z, end * 1.82, 10.16, z, 0.92, paint, Material.Metal, Shape.Box)
      b.rod(end * 3.32, 0.71, z, -end * 1.82, 10.16, z, 0.31, paint)
    }
  }
  b.box(0, 9.99, 0, 7.82, 0.96, 7.58, paint, Material.Metal)
  b.drum(0, 10.86, 0, 6.13, 0.87, iron)
  if (landing) b.place(m.x, m.z, m.yaw + Math.PI)
  b.box(0, 11.63, 0, 9.86, 0.82, 6.69, paint, Material.Metal)
  b.box(-3.39, 13.58, 0, 2.96, 3.12, 6.18, 0x5b5b55, Material.Metal)
  b.box(-3.39, 15.18, 0, 3.07, 0.25, 6.27, zinc, Material.Roof)
  b.box(3.13, 12.59, 2.24, 3.12, 1.14, 2.09, white)
  b.box(3.13, 14.03, 2.24, 3.15, 1.77, 2.12, 0x274651, Material.Glass)
  b.box(3.13, 15.03, 2.24, 3.38, 0.26, 2.31, white)
  b.box(4.72, 14.04, 2.23, 0.05, 1.48, 1.21, 0xffc376, Material.Glass, 0.66)
  for (const side of sides) {
    const z = side * 0.87
    b.rod(-4.37, 15.22, z, -1.32, 23.4, z, 0.42, paint)
    b.rod(0.51, 12, z, -1.32, 23.4, z, 0.48, paint)
    b.box(3.84, 11.18, side * 2.36, 0.68, 0.14, 0.4, 0x8bcfff, Material.Glass, 3.2)
    if (loading) {
      b.box(-3.41, 13.73, side * 3.1, 2.37, 1.84, 0.11, iron, Material.Metal)
      for (let i = 0; i < 4; i++) {
        const slat = i === 0 ? oxide : zinc
        b.box(-3.41, 13.19 + i * 0.4, side * 3.19, 2.28, 0.16, 0.21, slat, Material.Metal)
      }
    }
  }
  b.box(-1.32, 23.42, 0, 0.69, 0.61, 2.24, paint, Material.Metal)

  // Keep each fabrication contiguous in the yard batch. The luffing
  // pendants terminate at the head, not on the free hook below.
  const jib = b.out.count
  for (const side of sides)
    b.rod(-1.32, 23.4, side * 0.87, reach, tip, side * 0.87, 0.11, steel)
  const chord = b.out.count
  for (const side of sides) {
    const z = side * 0.87
    b.rod(1, 12.04, z, reach, tip - 0.56, z, 0.37, paint)
    b.rod(0.29, 13.18, z, reach - 0.71, tip + 0.58, z, 0.37, paint)
    for (let i = 0; i < 10; i++) {
      const a = i % 2,
        u = 1 + ((reach - 1) * i) / 10,
        v = 12.04 + (lift * i) / 10
      b.rod(
        u - 0.71 * a,
        v + 1.14 * a,
        z,
        u + (reach - 1) / 10 - 0.71 * (1 - a),
        v + lift / 10 + 1.14 * (1 - a),
        z,
        0.19,
        paint,
      )
    }
  }
  b.box(reach - 0.33, tip, 0, 1.36, 1.43, 2.29, oxide, Material.Metal)
  b.box(reach, tip + 0.86, 0, 0.27, 0.35, 0.27, 0xff4319, Material.Glass, 2.4)
  if (loading) {
    // Outside cheeks of the hoist block. The polished rims stand proud
    // of the red lead on the jib head, in line with the two falls.
    for (const side of sides) {
      const z = side * 1.13
      b.rod(reach, tip, z, reach, tip, z + side * 0.21, 1.14, iron)
      b.rod(reach, tip, z + side * 0.2, reach, tip, z + side * 0.26, 0.92, zinc)
      b.rod(reach, tip, z + side * 0.25, reach, tip, z + side * 0.34, 0.48, safety)
    }
  }
  const falls = b.out.count
  for (const side of sides)
    b.rod(reach, tip, side * 0.87, reach, 12.7, side * 0.46, 0.09, iron)
  const block = b.out.count
  b.box(reach, 12.42, 0, 1.09, 0.82, 1.68, safety, Material.Metal)
  if (!loading) {
    b.rod(reach, 12.03, 0, reach, 11.07, 0, 0.18, iron)
    b.rod(reach, 11.07, 0, reach + 0.49, 11.42, 0, 0.18, iron)
  }
  const sling = b.out.count
  if (loading)
    for (const side of sides)
      for (const end of sides)
        b.rod(reach, 12.18, side * 0.47, reach + end, 9.29, side * 2.9, 0.09, iron)
  const spreader = b.out.count
  if (loading) {
    b.box(reach, 9.14, 0, 1.26, 0.58, 6.02, safety, Material.Metal)
    for (const side of sides) {
      b.box(reach, 9.08, side * 2.9, 2.43, 0.68, 0.39, safety, Material.Metal)
      for (const end of sides)
        b.box(reach + end, 8.64, side * 2.9, 0.31, 0.37, 0.32, iron, Material.Metal)
    }
  }
  const cargo = b.out.count
  if (landing) {
    b.place(landing.x, landing.z, landing.yaw)
    b.twenty(0, 8.455 - 2.59, 0, freight[n % freight.length])
    b.place(m.x, m.z, m.yaw + Math.PI)
  }
  const item = b.end((reach - 5) * 0.5, tip * 0.5, 0, Math.hypot((reach + 6) * 0.5, tip * 0.5 + 1.1, 4))
  if (item) item.hoist = { jib, chord, falls, block, sling, spreader, cargo }
}

interface Landing {
  x: number
  z: number
  c: number
  s: number
  service: 'davit' | 'charge' | 'locker' | undefined
}
interface Quay {
  x: number
  z: number
  yaw: number
  bays: number
  occupied: boolean
}

// Only serve craft lying alongside the finger, not a vessel passing its
// head. Require overlap along the dock and a short gap between rub rails.
function service(p: Plan, dock: Landmark): Landing['service'] {
  const c = Math.cos(dock.yaw),
    s = Math.sin(dock.yaw)
  for (const m of p.landmarks) {
    if (m.type !== 'ferry' && m.type !== 'tug' && m.type !== 'yacht') continue
    const dx = m.x - dock.x,
      dz = m.z - dock.z
    const beam = m.type === 'ferry' ? 11 : m.type === 'tug' ? 7 : 4
    const length = m.type === 'ferry' ? 38 : m.type === 'tug' ? 19 : 13
    const gap = Math.abs(dz * c - dx * s) - (beam + 3) / 2
    if (gap < 0 || gap > 5.1 || Math.abs(dx * c + dz * s) > (length + 18) / 2 - 4) continue
    if (Math.abs(Math.cos(m.yaw - dock.yaw)) < 0.96) continue
    if (p.options.district === 'sable' || m.type === 'tug') return 'davit'
    return m.type === 'ferry' ? 'charge' : 'locker'
  }
  return undefined
}

// A finger pointing ashore takes the ramp on its end. Alongside berths take
// it on their inboard side, away from the electrical pedestal. The hinge and
// its driven piles support the short cantilever even if the float is lost.
function gangway(b: Berth, p: Plan, m: Landmark, landings: Landing[]): void {
  for (let i = 0; i < 4; i++) {
    const yaw = m.yaw + (i < 2 ? i * Math.PI : (sides[i - 2] * Math.PI) / 2)
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const start = i < 2 ? 9 : 1.5
    const x = m.x + start * c + (i < 2 ? 0 : Math.cos(m.yaw) * 3.25)
    const z = m.z + start * s + (i < 2 ? 0 : Math.sin(m.yaw) * 3.25)
    let gap = 0
    while (gap < 6 && p.shore(x + gap * c, z + gap * s) === 'sea') gap += 0.25
    if (gap >= 6) continue
    const length = gap + 0.53
    const root = length + 1.19
    const u = x + root * c,
      v = z + root * s
    if (!p.clear(u, v, 1.23)) continue
    b.place(x, z, yaw)
    const slope = axisAngle(v3(0, 0, 1), Math.atan2(1.34, length))
    b.box(
      length / 2,
      -0.36,
      0,
      Math.hypot(length, 1.34),
      0.14,
      1.48,
      zinc,
      Material.Metal,
      0,
      Shape.Box,
      slope,
    )
    b.box(root - 0.38, 0.17, 0, 1.73, 0.36, 1.92, 0xd6c7aa, Material.Concrete)
    for (const side of sides) {
      const z = side * 0.69
      b.drum(root, -0.18, z, 0.21, 2.89, steel)
      b.drum(0, -0.56, z, 0.081, 0.98, zinc)
      b.rod(0, -0.07, z, length, 1.27, z, 0.09, zinc)
      b.rod(length, 1.27, z, root, 1.27, z, 0.09, zinc)
    }
    b.end(root / 2, -0.16, 0, Math.hypot(root / 2 + 0.5, 1.81))
    landings.push({ x: u, z: v, c, s, service: service(p, m) })
    return
  }
}

// The short shoulders of the old mole don't make a full run of quay bays.
// A vertical roller takes the tug's quarter instead. Both journals return
// into one pile behind the edge; neither hangs off the gate or the tug.
function rollers(b: Berth, step: number): void {
  for (const side of sides) {
    const z = gateZ + side * (1.5 * gateWidth + 0.93)
    b.place(gateX - 2 * step, z, 0)
    b.box(0.12, -1.38, 0, 0.59, 3.36, 1.31, oxide, Material.Metal)
    b.box(0.24, 0.23, 0, 1.05, 0.46, 1.52, steel, Material.Metal)
    for (const s of sides) {
      b.drum(0.54, 0.49, s * 0.53, 0.19, 0.11, zinc)
      const y = s > 0 ? 0.36 : -2.77
      b.box(-0.68, y, 0, 1.47, 0.17, 0.63, s > 0 ? safety : oxide, Material.Metal)
      b.drum(-0.97, y, 0, 0.73, 0.22, iron)
      b.drum(-0.97, y + s * 0.13, 0, 0.32, 0.13, zinc)
    }
    b.drum(-0.97, -1.2, 0, 0.24, 3.05, zinc)
    b.drum(-0.97, -1.2, 0, 0.83, 2.78, iron, Material.Rubber)
    for (let i = 0; i < 4; i++) {
      const y = -0.177 - i * 0.68
      const rubbed = i === (side > 0 ? 1 : 2)
      b.drum(
        -0.97,
        y,
        0,
        rubbed ? 0.91 : 1.01,
        0.56,
        rubbed ? 0x535450 : i === 3 ? 0x36483e : 0x232b2c,
        Material.Rubber,
      )
    }
    b.drum(-0.97, 0.087, 0, 1.03, 0.085, safety)
    b.end(-0.36, -1.19, 0, 2.25)
  }
}

// One occupied coping, including its fittings, goes with one wall bay.
// The missing arris exposes the horizontal bar below the crumbling cover.
// Even the rubbed face stays inside the ordinary 745 mm fender projection.
function workingCap(b: Berth, kind: NonNullable<Landing['service']>, n: number): void {
  const edge = kind === 'davit' ? safety : white
  const cut = -1.07 + (n & 3) * 0.11
  b.box(0, -1.41, -0.08, 5.98, 2.84, 1.14, 0xb4a993, Material.Stone)
  b.box(0, -1.71, 0.45, 5.98, 0.72, 0.15, 0x596757, Material.Stone)
  b.box(0, 0.103, -0.37, 5.98, 0.215, 1.34, 0xd2bfa2, Material.Concrete)
  for (const s of sides) {
    const end = cut + s * 0.49
    const width = 2.99 - s * end
    b.box(end + (s * width) / 2, 0.103, 0.45, width, 0.215, 0.3, edge, Material.Concrete)
  }
  b.box(cut, 0.074, 0.426, 0.98, 0.16, 0.26, 0x84715e, Material.Stone, 0, Shape.Wedge)
  b.rod(cut - 0.51, 0.112, 0.49, cut + 0.51, 0.112, 0.49, 0.054, oxide)
  b.box(cut - 0.35, -0.56, 0.501, 0.18, 1.14, 0.036, 0x925b3b)
  b.box(cut - 0.21, -0.32, 0.5, 0.09, 0.66, 0.03, 0xaf7751)
  b.bit(-1.99, 0.21, -0.32)
  b.box(2.23, -1.09, 0.548, 1.22, 2.41, 0.15, oxide, Material.Metal)
  for (const s of sides) {
    const x = 2.23 + s * 0.26
    b.box(x, -1.08, 0.661, 0.39, 2.27, 0.14, 0x222d31, Material.Rubber)
    b.box(x, -0.71 + s * 0.15, 0.73, 0.32, 0.89, 0.029, 0x565a52, Material.Rubber)
  }

  if (kind === 'davit') {
    // Swing the repair hoist home along the wall. The hauling fall returns
    // over the nose roller to a shackle dogged down to the same sole plate.
    b.box(0.46, 0.31, -0.26, 3.71, 0.21, 1.05, steel, Material.Metal)
    b.drum(1.66, 0.71, -0.26, 0.96, 0.61, oxide)
    b.drum(1.66, 1.64, -0.26, 0.58, 1.46, safety)
    b.drum(1.66, 2.22, -0.26, 0.76, 0.21, steel)
    b.rod(1.72, 2.38, -0.26, -1.09, 3.33, -0.26, 0.38, safety, Material.Metal, Shape.Box)
    b.rod(1.58, 1.13, -0.26, 0.22, 2.8, -0.26, 0.18, zinc)
    b.rod(-1.09, 3.33, -0.56, -1.09, 3.33, 0.04, 0.61, iron)
    for (const s of sides) {
      b.rod(-1.09, 3.33, -0.26 + s * 0.29, -1.09, 3.33, -0.26 + s * 0.39, 0.38, oxide)
      b.box(0.36, 0.78, -0.26 + s * 0.42, 0.71, 0.76, 0.11, safety, Material.Metal)
    }
    b.rod(0.36, 0.86, -0.66, 0.36, 0.86, 0.14, 0.67, iron)
    b.rod(0.07, 0.93, -0.26, -1.32, 3.49, -0.26, 0.068, steel)
    b.drum(-1.37, 2.02, -0.26, 0.074, 2.66, iron)
    b.box(-1.31, 0.57, -0.26, 0.31, 0.34, 0.34, red, Material.Metal)
  } else if (kind === 'charge') {
    // Ferry shore power: a folded pickup with its plug parked in the
    // cabinet. No cable crosses the gangway or follows a departing hull.
    const navy = 0x20485d
    b.box(0.59, 0.31, -0.24, 3.49, 0.21, 1.21, steel, Material.Metal)
    b.box(1.45, 1.68, -0.24, 1.49, 2.54, 1.06, navy, Material.Metal)
    b.box(1.45, 2.97, -0.24, 1.54, 0.18, 1.13, white, Material.Metal)
    b.box(-0.54, 1.08, -0.24, 1.12, 1.36, 0.92, white, Material.Metal)
    b.box(-0.54, 1.77, -0.24, 0.66, 0.11, 0.7, iron, Material.Rubber)
    b.drum(-0.54, 2.07, -0.24, 0.51, 0.56, safety)
    b.rod(1.35, 2.92, -0.24, -0.54, 3.57, -0.24, 0.31, white, Material.Metal, Shape.Box)
    b.drum(-0.54, 2.89, -0.24, 0.18, 1.29, zinc)
    for (const s of sides) {
      const z = -0.24 + 0.54 * s
      b.box(1.45, 2.25, z, 1.03, 0.72, 0.052, iron, Material.Metal)
      b.box(1.45, 2.44, z + 0.032 * s, 0.83, 0.11, 0.029, 0x68f4d9, Material.Glass, 2.1)
      b.box(1.45, 1.16, z, 1.11, 0.13, 0.049, white)
    }
    b.rod(0.74, 2.17, -0.24, 0.23, 1.24, -0.24, 0.112, iron, Material.Rubber)
    b.rod(0.23, 1.24, -0.24, -0.52, 2.11, -0.24, 0.112, iron, Material.Rubber)
  } else {
    // Paired yacht lockers and a hand-wound washdown hose on a cradle.
    const enamel = n & 4 ? 0x147879 : 0x336687
    b.box(1.21, 0.89, -0.26, 2.24, 1.37, 1.06, enamel, Material.Metal)
    b.box(1.21, 1.59, -0.26, 2.34, 0.14, 1.15, white, Material.Metal)
    for (const s of sides) {
      const x = 1.21 + s * 0.54
      b.box(x, 0.91, -0.8, 1.02, 1.16, 0.068, white, Material.Metal)
      b.box(x - s * 0.33, 1.01, -0.854, 0.092, 0.31, 0.047, iron, Material.Metal)
      b.box(x, 0.93, 0.283, 0.71, 0.57, 0.049, 0x173c49)
      b.box(-0.71, 0.65, -0.26 + s * 0.46, 0.55, 0.89, 0.11, steel, Material.Metal)
      b.rod(-0.71, 1.02, -0.26 + s * 0.29, -0.71, 1.02, -0.26 + s * 0.42, 1.19, enamel)
    }
    b.rod(-0.71, 1.02, -0.83, -0.71, 1.02, 0.31, 0.27, zinc)
    for (let i = 0; i < 4; i++) {
      const z = -0.56 + 0.15 * i
      const hose = i & 1 ? 0xb87338 : safety
      b.rod(-0.71, 1.02, z, -0.71, 1.02, z + 0.15, i & 1 ? 0.94 : 0.99, hose, Material.Rubber)
    }
  }
}

// March the actual raster rather than testing the analytic coastline at a
// guessed offset. A cap meets the last dry vertex; its fender reaches beyond
// the steep bank at the waterline. Never run a curb across a bridge mouth.
function quays(b: Berth, p: Plan, grid: TerrainGrid, landings: Landing[], budget: number): void {
  const { cols, rows, heights, material, dry, step } = grid
  const runs: Quay[] = []
  function edge(index: number, face: number): boolean {
    return (
      heights[index] === 0 &&
      heights[index + face] < 0 &&
      !dry?.[index + face] &&
      heights[index - face] === 0 &&
      (material[index] === Material.Concrete || material[index] === Material.Road)
    )
  }
  // The shortest quay spans two four-step bays, including both endpoints.
  // Probe its last vertex first: a miss rules out every start since the
  // previous miss. On a hit, recover the entire run in the original order.
  const minimum = 9
  for (const alongX of [true, false]) {
    const across = alongX ? cols : 1,
      along = alongX ? 1 : cols
    const lines = alongX ? rows : cols,
      length = alongX ? cols : rows
    for (const sign of sides) {
      const face = sign * across
      const yaw = alongX ? (sign > 0 ? 0 : Math.PI) : (-sign * Math.PI) / 2
      for (let line = 1; line < lines - 1; line++) {
        const base = line * across
        for (let j = minimum; j < length; j += minimum) {
          if (!edge(base + j * along, face)) continue
          let start = j
          while (start > 1 && edge(base + (start - 1) * along, face)) start--
          j++
          while (j < length && edge(base + j * along, face)) j++
          if (j < length && j - start >= minimum) {
            const middle = (j - 1 + start) * 0.5
            const x = grid.x + (alongX ? middle : line) * step
            const z = grid.z + (alongX ? line : middle) * step
            const bays = Math.floor((j - 1 - start) / 4)
            // A long new breakwater can have a single occupied end. Keep
            // the twelve-bay limit but centre that run on a real landing.
            let focus = Infinity
            for (const a of landings) {
              if (!a.service || sign * (alongX ? a.s : a.c) > -0.9) continue
              const across = alongX ? a.z - z : a.x - x
              const along = alongX ? a.x - x : a.z - z
              if (Math.abs(across) > 3 || Math.abs(along) > bays * 2 * step) continue
              if (Math.abs(along) < Math.abs(focus)) focus = along
            }
            const room = Math.max(0, bays - 12) * 2 * step
            const shift =
              focus === Infinity
                ? 0
                : Math.max(-room, Math.min(room, Math.round(focus / step) * step))
            runs.push({
              x: alongX ? x + shift : x,
              z: alongX ? z : z + shift,
              yaw,
              bays,
              occupied: focus !== Infinity,
            })
          }
        }
      }
    }
  }
  runs.sort((a, b) => +b.occupied - +a.occupied || b.bays - a.bays)
  let built = 0
  for (const run of runs) {
    const bays = Math.min(12, run.bays),
      c = Math.cos(run.yaw),
      s = Math.sin(run.yaw)
    for (let j = 0; j < bays; j++) {
      if (built >= 144 || b.out.count + 22 > budget) return
      const d = (j - (bays - 1) / 2) * step * 4
      const x = run.x + c * d,
        z = run.z + s * d
      if (
        !p.clear(x, z, 1.15) ||
        !p.clear(x - 2.51 * c, z - 2.51 * s, 1.15) ||
        !p.clear(x + 2.51 * c, z + 2.51 * s, 1.15)
      )
        continue
      let gap = Infinity
      let berth: Landing | undefined
      for (const a of landings) {
        const dx = x - a.x,
          dz = z - a.z
        const d2 = dx * dx + dz * dz
        if (d2 >= gap) continue
        gap = d2
        berth = a
      }
      if (gap < 4.6 ** 2) continue
      b.place(x, z, run.yaw)
      if (
        berth?.service &&
        gap < 11.8 ** 2 &&
        berth.s * c - berth.c * s < -0.9 &&
        Math.abs((z - berth.z) * c - (x - berth.x) * s) < 3 &&
        Math.abs((x - berth.x) * c + (z - berth.z) * s) > 5.4 &&
        b.out.count + 40 <= budget
      ) {
        workingCap(b, berth.service, hash32(Math.round(17 * x + 31 * z)))
        berth.service = undefined
        b.end(0, 0.19, -0.08, 4.8, 'concrete')
        built++
        continue
      }
      b.box(0, -1.34, -0.08, 5.98, 2.98, 1.14, 0xb4a993, Material.Stone)
      b.box(0, -1.71, 0.45, 5.98, 0.72, 0.15, 0x596757, Material.Stone)
      b.box(0, 0.103, -0.22, 5.98, 0.215, 1.64, 0xe0ccb0, Material.Concrete)
      b.box(2.27, -1.04, 0.59, 0.42, 2.48, 0.31, 0x3d4140, Material.Rubber)
      b.bit(-1.99, 0.21, -0.32)
      if (j % 3 === 0) {
        b.box(0.41, -0.96, 0.53, 0.43, 2.11, 0.093, white)
        for (let t = 0; t < 8; t++)
          b.box(0.41, -0.08 - t * 0.23, 0.59, t % 2 ? 0.21 : 0.42, 0.114, 0.04, red)
        b.lantern(1.18, 0.21, -0.51, 2.91)
      } else {
        b.bit(1.99, 0.21, -0.32)
        for (const end of sides)
          b.rod(1.99 * end, 0.59, -0.32, 0, 0.29, -0.32, 0.086, 0x9a784e, Material.Wood)
      }
      b.end(0, 0.19, -0.08, j % 3 === 0 ? 4.8 : 4.32, 'concrete')
      built++
    }
  }
}

export function port(p: Plan, grid: TerrainGrid, gardens: Gardens): Batch[] {
  const ships = new Berth(new Batch(2048), gardens.fixtures, p.options.light)
  const yard = new Berth(new Batch(2048), gardens.fixtures, p.options.light)
  const landings: Landing[] = []
  const paint =
    p.options.district === 'sable'
      ? new Berth(new Batch(512), gardens.fixtures, p.options.light)
      : undefined
  for (const m of p.landmarks) {
    const n = hash32(
      p.options.seed ^
        Math.imul(Math.round(m.x * 10), 73856093) ^
        Math.imul(Math.round(m.z * 10), 19349663),
    )
    switch (m.type) {
      case 'dock':
      case 'yacht':
      case 'tug':
      case 'ferry':
        // Slack at the cleat, not a displaced slip. Even at maximum yaw
        // a launch stays inside its 13 × 4 m marked water rectangle.
        if (m.type === 'yacht' && n % 3 === 1) {
          const across = (n & 32 ? 1 : -1) * (0.28 + ((n >>> 11) & 3) * 0.06)
          ships.place(
            m.x - across * Math.sin(m.yaw),
            m.z + across * Math.cos(m.yaw),
            m.yaw + ((n >>> 16) / 65535 - 0.5) * 0.068,
            true,
          )
        } else ships.place(m.x, m.z, m.yaw, true)
        if (
          m.type === 'ferry' &&
          p.options.district === 'sable' &&
          p.landmarks.some((other) => workingBerth(other, m))
        ) {
          const grain = p.landmarks.some((rail) => feeds(p, rail, m))
          marina.ferry(ships, n, grain ? 'freight' : 'liner')
        } else marina[m.type](ships, n)
        if (m.type === 'dock') gangway(yard, p, m, landings)
        break
      case 'rail':
      case 'container':
      case 'crane':
      case 'pump':
      case 'tank':
        yard.place(m.x, m.z, m.yaw)
        if (m.type === 'crane') crane(yard, p, m, n)
        else if (m.type === 'container') {
          const slot: Freight = m
          if (paint && slot.duty && slot.duty !== 'bonded') setDown(paint, slot)
          container(yard, p, slot, n)
        } else if (m.type === 'rail') rail(yard, p, m, n, paint)
        else if (m.type === 'tank') tank(yard, n)
        else pump(yard, n, p.options.district === 'sable')
        break
    }
  }
  if (p.options.district === 'sable' && grid.dry) {
    const first = gardens.fixtures.length
    headwall(yard, grid)
    rollers(yard, grid.step)
    // Foundation steel stays pinned to its original bed even below tide.
    for (let i = first; i < gardens.fixtures.length; i++) gardens.fixtures[i].afloat = false
  }
  const way = paint ? permanentWay(yard, paint.out) : []
  quays(yard, p, grid, landings, 20000 - ships.out.count - (paint?.out.count ?? 0))
  if (!paint) return [ships.out, yard.out]
  paint.out.castShadow = false
  return [ships.out, yard.out, paint.out, ...way]
}
