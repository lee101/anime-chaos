import { axisAngle, quatMul, rng, set, v3, yawQuat } from '../core/math'
import { Batch, IndexedMesh, Material, Shape } from '../core/scene'
import { STOREY } from '../core/world'
import type { District, SceneOptions } from '../core/world'
import { districtLimit } from './plan'

// Front promenade at local Z=0, with the avenues running inland towards -Z.
// The gap, when present, removes three entire columns including their land.
export type Bank = [
  x: number,
  z: number,
  bearing: number,
  columns: number,
  rows: number,
  peakFloors: number,
  peakPosition: number,
  channelAfter?: number,
]

const stucco = {
  lido: [0xe4d3b8, 0xc99983, 0xd6d4c8, 0xa2afa9, 0xf4e9d1, 0xb69b8b, 0xe4c4a3],
  sable: [0xc2bcb0, 0x877164, 0x908f89, 0xa59783, 0xe4dcc7, 0xb4bdbc, 0xaf8071],
  crown: [0xb3b9be, 0x9d9188, 0xc9bdae, 0xded8cb, 0x848f97, 0xaca59c, 0xd1bb9c],
}
const glazing = [0x284555, 0x688185, 0x485465, 0x475e62, 0x759097, 0x374251]
const leaf = [0x263f35, 0x526348, 0x3a523c, 0x374838, 0x676a47]
const roofs = [0x948e7f, 0xb1aba3, 0xc0bfb4, 0x6e767b, 0x8d8780]
const paint = [0x944632, 0xc5a15c, 0xbcb9aa, 0x365869, 0x62433c]
const trim = 0xe5dfcf
const steel = 0x818b91
const road = 0x4d5154
const amber = 0xffba69
const block = 100
const depth = 88
const boulevard = 40
// Extended jaw + a full 320 m shot, with 2 m spare at shoreline tips.
const clearance = 374

// One wind-sheared stand per distant garden. The two rims share normals
// through the folds of the crown; the skirt runs into the ground. Fewer
// triangles than even one of the hard-edged rock shapes.
function grove(): IndexedMesh {
  const n = 9
  const mesh = new IndexedMesh(2 * n + 2, 12 * n)
  mesh.vertex(0, -0.5, 0, 0, -1, 0)
  mesh.vertex(-0.12, 0.46, 0.06, -0.26, 1, 0)
  for (let i = 0; i < n; i++) {
    const a = (i * Math.PI * 2) / n
    const x = Math.cos(a),
      z = Math.sin(a)
    const r = 0.43 + 0.07 * Math.sin(5 * a)
    const top = 0.27 + 0.12 * Math.sin(3 * a) - 0.1 * x
    mesh.vertex(r * x, -0.16, r * z, x, -0.42, z, x, z)
    mesh.vertex(r * x * 0.7, top, r * z * 0.66, x, 0.44 + top, z, x, z)
  }
  for (let i = 0; i < n; i++) {
    const a = 2 + 2 * i,
      b = 2 + 2 * ((i + 1) % n)
    mesh.triangle(0, a, b)
    mesh.quad(a, a + 1, b + 1, b)
    mesh.triangle(1, b + 1, a + 1)
  }
  return mesh
}

const canopyMesh = grove()

// Banks and their connecting quays use the same local-to-world frame.
// Along a crossing +X is station and +Z is the eastern shoulder.
abstract class Front {
  abstract readonly out: Batch
  readonly district: District
  readonly random: () => number
  readonly lights: number
  readonly rotation
  readonly cos: number
  readonly sin: number

  constructor(
    options: SceneOptions,
    readonly x: number,
    readonly z: number,
    yaw: number,
  ) {
    this.rotation = yawQuat(yaw)
    this.cos = Math.cos(yaw)
    this.sin = Math.sin(yaw)
    this.random = rng(options.seed, x * 7919 + z * 3571)
    this.district = options.district
    this.lights = options.light === 'night' ? 3.8 : options.light === 'sunset' ? 1.35 : 0
  }

  pick(colors: number[]): number {
    return colors[Math.floor(this.random() * colors.length)]
  }

  put(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: number,
    material = Material.Concrete,
    shape = Shape.Box,
    glow = 0,
  ): void {
    this.out.shape(
      shape,
      this.x + x * this.cos - z * this.sin,
      y,
      this.z + x * this.sin + z * this.cos,
      w,
      h,
      d,
      color,
      material,
      this.rotation,
      glow,
    )
  }
}

class Shore extends Front {
  readonly out: Batch
  readonly close: boolean
  readonly inner: boolean
  readonly reach: number
  private readonly a = v3()
  private readonly b = v3()

  constructor(options: SceneOptions, bank: Bank) {
    const [x, z, yaw, cols, rows, peak, , channel] = bank
    super(options, x, z, yaw)
    const distance = Math.hypot(x, z)
    this.inner = distance < districtLimit + 700
    this.close = distance < 1800
    const land = cols - (channel ? 3 : 0)
    // Subtract the square's support along the shore normal. All straight
    // multi-row fronts clear it by >= 484 m (the oblique hotel bluff);
    // fixed freight piers and cranes project at most 107 m. Cap the deeper
    // garden lots, skirting dunes and ferry berths at the remaining reach.
    const play = districtLimit * (Math.abs(this.sin) + Math.abs(this.cos))
    this.reach = Math.min(176, x * this.sin - z * this.cos - play - clearance)
    // The corner expressways carry a second row of lighting. The outer
    // blocks spend more at the quay and less on low street furniture.
    const street = rows === 1 ? 48 : this.inner ? (this.district === 'sable' ? 25 : 40) : this.close ? 22 : 12
    const lots = this.inner ? 14 : this.close ? 11 : this.district === 'crown' ? 5 : 6
    const lamps = rows === 1 ? 20 : this.inner ? 9 : this.close ? 8 : 5
    const crossings = rows === 1 ? 112 : channel ? 148 : 0
    const out = (this.out = new Batch(
      land * (rows * lots + street + (this.lights ? lamps : 0)) + crossings,
      canopyMesh,
    ))
    out.castShadow = distance < 1250
    // Envelope includes causeway landings, seaward fingers and radio spars.
    const shoulder = rows === 1 ? 164 : 40
    const back = boulevard + depth * rows
    const front = this.inner && rows > 1 ? 180 : 112
    const mid = (front - back) / 2
    const top = peak * STOREY * 1.1 + 56
    out.bounds = {
      center: v3(x - mid * this.sin, (top - 12) / 2, z + mid * this.cos),
      radius: Math.hypot((cols * block) / 2 + shoulder, (back + front) / 2, (top + 12) / 2),
    }
  }

  // A jet can be anywhere along either tangent turn between passes, at
  // 103–120 m. Leave air over even the outside turn from a corner gate.
  flightLimit(x: number, z: number, floors: number): number {
    if (floors <= 22) return floors
    const dx = Math.max(0, Math.abs(this.x + x * this.cos - z * this.sin) - districtLimit)
    const dz = Math.max(0, Math.abs(this.z + x * this.sin + z * this.cos) - districtLimit)
    return dx * dx + dz * dz < 1050 * 1050 ? 22 : floors
  }

  beam(
    x: number,
    y: number,
    z: number,
    u: number,
    v: number,
    t: number,
    width: number,
    color: number,
  ): void {
    set(this.a, this.x + x * this.cos - z * this.sin, y, this.z + x * this.sin + z * this.cos)
    set(this.b, this.x + u * this.cos - t * this.sin, v, this.z + u * this.sin + t * this.cos)
    this.out.beamBetween(this.a, this.b, width, color, Material.Metal, Shape.Box)
  }

  ramp(x: number, z: number, side: number, run = 228, rise = 16.5, width = 15): void {
    // Roll about the local transverse axis so the deck has zero crossfall.
    const q = quatMul(this.rotation, axisAngle(v3(0, 0, 1), -side * Math.atan2(rise, run)))
    const length = Math.hypot(run, rise)
    const u = this.x + x * this.cos - z * this.sin
    const v = this.z + x * this.sin + z * this.cos
    this.out.rotatedBox(u, rise / 2 - 1.5, v, length, 3, width, q, 0x989da2)
    this.out.rotatedBox(u, rise / 2, v, length, 0.5, width - 1.6, q, road, Material.Road)
  }

  beacon(x: number, y: number, z: number): void {
    this.put(x, y, z, 1.7, 1.55, 1.7, 0xff4128, Material.Paint, Shape.Cylinder, 3 + this.lights)
  }
}

// The inland end of the crossing gets one civic address, on the avenue
// rather than the water. Keep even the widest cantilevers inside one lot.
function weatherStation(s: Shore, x: number, z: number, h: number): void {
  // A slender slip-formed core inside two splayed legs. The dark underside
  // of the instrument gallery separates the white rim from the vanes below.
  s.put(x, 10, z, 36, 20, 28, 0xd6bda4, Material.Facade)
  s.put(x, h / 2, z, 9, h, 10, 0xbcc1b8)
  for (let side = -1; side <= 1; side += 2) {
    s.beam(x + side * 15, 19, z, x + side * 4, h - 32, z, 5, trim)
    s.beam(x + side * 4, h - 32, z, x + side * 16, h - 10, z, 4, trim)
  }
  s.put(x, h - 10, z, 36, 5, 27, 0x42545b, Material.Metal, Shape.Cylinder)
  s.put(x, h - 6, z, 39, 3, 31, trim, Material.Concrete, Shape.Cylinder)
  s.put(x, h, z, 36, 9, 30, 0x284c5c, Material.Glass, Shape.Cylinder)
  s.put(x, h + 6, z, 40, 3, 31, trim, Material.Concrete, Shape.Cylinder)
  s.put(x, h + 12, z, 20, 10, 18, 0x829293, Material.Metal, Shape.Cylinder)
  s.put(x, h + 25, z, 5, 18, 5, trim, Material.Metal)
  s.put(x, h + 33, z, 17, 2, 11, 0x995545, Material.Metal)
  s.put(x, h + 45, z, 2.3, 24, 2.3, trim, Material.Metal)
  s.beacon(x, h + 57, z)
}

function exchange(s: Shore, x: number, z: number, h: number): void {
  // The trading room bridges the two halves below an open, split crown.
  // Asymmetric silver ribs keep the slot legible against the sunset.
  const blue = 0x294352
  const silver = 0xc5ced1
  s.put(x, 10, z, 37, 20, 30, 0x91887a, Material.Facade)
  s.put(x, h * 0.4, z, 33, h * 0.8, 27, blue, Material.Facade)
  s.put(x, h * 0.89, z, 27, h * 0.18, 22, 0x49616e, Material.Facade)
  for (const y of [h * 0.46, h * 0.8]) {
    s.put(x, y - 3, z, 34, 7, 28, 0x23323b, Material.Metal)
    s.put(x, y, z, 35, 2.4, 29, 0xd1e5eb, Material.Paint, Shape.Box, s.lights * 0.57)
  }
  for (let side = -1; side <= 1; side += 2) {
    const u = x + side * 15
    const end = h + (side > 0 ? 44 : 25)
    s.put(u, h * 0.4, z, 4, h * 0.8, 29, silver, Material.Metal)
    s.put(x + side * 11, (h * 0.8 + end) / 2, z, 6, end - h * 0.8, 24, blue, Material.Facade)
    for (let face = -1; face <= 1; face += 2)
      s.beam(u, h * 0.8, z + face * 12, x + side * 10, end, z + face * 11, 3, silver)
    s.put(x + side * 11, end, z, 7, 2.6, 25, silver, Material.Paint, Shape.Box, s.lights * 0.7)
  }
  s.put(x, h + 1, z, 21, 11, 18, 0x53636a, Material.Glass)
  s.put(x, h + 7, z, 23, 2.6, 20, amber, Material.Paint, Shape.Box, s.lights * 0.62)
  s.beacon(x + 11, h + 46, z)
}

function recoveryPlant(s: Shore, x: number, z: number, h: number): void {
  const oxide = 0x904834
  const soot = 0x494442
  const boiler = h * 0.46
  s.put(x, 9, z, 36, 18, 29, 0x7d695a, Material.Facade)
  s.put(x - 5, boiler / 2, z, 23, boiler, 21, 0x8b8a81, Material.Metal)
  s.put(x - 5, boiler, z, 26, 7, 23, 0xb9a98a, Material.Facade)
  for (let i = 0; i < 2; i++) {
    const u = x + (i ? -12 : 11)
    const top = h * (i ? 0.78 : 1.16)
    const w = i ? 8 : 11
    s.put(u, top / 2, z, w, top, w, i ? 0xb6aea0 : 0x8f8576, Material.Concrete, Shape.Cylinder)
    for (let k = 0; k < 2; k++) {
      const y = top - 10 - k * 19
      s.put(u, y, z, w + 0.3, 9, w + 0.3, oxide, Material.Paint, Shape.Cylinder)
      s.put(u, y - 5, z, w + 2, 1.8, w + 2, soot, Material.Metal, Shape.Cylinder)
    }
    s.put(u, top, z, w + 0.6, 5, w + 0.6, soot, Material.Metal, Shape.Cylinder)
    s.beacon(u, top + 3, z)
  }
  s.beam(x - 12, boiler + 11, z, x + 11, boiler + 31, z, 4, steel)
  for (let i = 1; i <= 3; i++) {
    const y = 18 + ((boiler - 18) * i) / 3
    s.put(x, y, z, 35, 2.4, 24, soot, Material.Metal)
    s.put(x - 5, y + 1, z + 12, 21, 1.5, 1, amber, Material.Paint, Shape.Box, s.lights * 0.66)
  }
}

// The older financial centres have a narrow trading floor at the last
// setback. Expose the lift bank up one elevation and carry it through
// the plant screen; the roof aerial lands on it, not on the glazing.
function countingHouse(s: Shore, x: number, z: number, h: number, side: number): void {
  const lower = Math.floor((0.61 * h) / STOREY) * STOREY
  const upper = Math.floor((0.86 * h) / STOREY) * STOREY
  const core = x + side * 10
  s.put(x, lower / 2, z, 32, lower, 26, 0x4b6571, Material.Facade)
  s.put(x + side * 2, (lower + upper) / 2, z, 28, upper - lower, 23, 0x2b4856, Material.Facade)
  s.put(x + side * 4, (upper + h) / 2, z, 21, h - upper, 19, 0x697e85, Material.Facade)
  s.put(x, lower, z, 33, 4.6, 27, 0xc4bdb0, Material.Metal)
  s.put(x + side * 2, upper, z, 29, 4.6, 24, 0x293946, Material.Metal)
  s.put(x + side * 2, upper + 2, z, 29.5, 2, 25, trim, Material.Paint, Shape.Box, s.lights * 0.36)
  s.put(core, h / 2 + 4, z, 5, h + 8, 28, 0xb4b5ac, Material.Metal)
  s.put(core, h / 2 + 6, z, 2, h + 12, 29, 0x36404c, Material.Metal)
  s.put(x, h + 3, z, 14, 6, 13, 0x828885, Material.Metal)
  s.put(core, h + 20, z, 1.6, 17, 1.6, trim, Material.Metal)
  s.beacon(core, h + 28.5, z)
}

// Consolidate both leases on one side of an avenue. The promenade is at
// +Z; 36 x 68 m fits between the wide avenue and both cross streets.
// The hotel steps down towards the water in complete suites. Its shorter
// wing turns across the end of the bar, enclosing a garden on the podium.
function resort(s: Shore, x: number, z: number, levels: number, side: number): void {
  const deck = (levels > 22 ? 4 : 2) * STOREY
  const top = levels * STOREY
  const wall = s.pick(stucco.lido)
  const u = x + side * 6
  const face = z - 17
  const step = Math.max(2, Math.floor(levels * (0.13 + 0.08 * s.random()))) * STOREY
  s.put(x, deck / 2, z, 36, deck, 68, wall, Material.Facade)
  s.put(x, deck, z, 37, 1.4, 69, trim)
  // The long elevation is a thin blade. At an end-on view the pale
  // lift wall and seaward stair of terraces separate it from the return.
  for (let i = 0; i < 3; i++) {
    const h = top - step * i
    const d = i === 0 ? 28 : 12
    const v = i === 0 ? face : face + 8 + i * 12
    s.put(u, (h + deck) / 2, v, 20, h - deck, d, 0x53757b, Material.Facade)
    s.put(u, h, v, 22, 1.6, d + 1.2, trim)
  }
  const wing = Math.max(deck + STOREY, Math.round(levels * 0.41) * STOREY)
  s.put(x, (wing + deck) / 2, z + 26.5, 34, wing - deck, 11, wall, Material.Facade)
  s.put(x, wing, z + 26.5, 36, 1.5, 13, trim)
  s.put(u - side * 10, (top + deck + 6) / 2, face, 6, top - deck + 6, 24, trim)
  s.put(u, top + 2.6, face - 4, 15, 5.2, 11, 0xb9b7ad, Material.Metal)
  if (s.close) {
    const edge = u + side * 9
    s.put(edge, (top + deck) / 2, face - 10, 3, top - deck, 7, trim)
    s.put(x - side * 10, deck + 0.7, z + 6, 10, 1.6, 23, 0x487879, Material.Glass)
    for (let y = top - 4 * STOREY; y > deck + STOREY; y -= 4 * STOREY) {
      if (Math.abs(y - top + step) < 1 || Math.abs(y - top + 2 * step) < 1) continue
      const reach = y < top - 2 * step ? 24 : y < top - step ? 12 : 0
      s.put(u, y, face + reach / 2, 22, 1.3, 30 + reach, trim)
    }
  }
}

// A pair of unequal office plates on one trading floor. The harbour tower
// occupies only the front of the site; from across the strait its neighbour
// reads as a shoulder, but along the bank there is sky between the two.
function financialCourt(s: Shore, x: number, z: number, levels: number, side: number): void {
  const h = levels * STOREY
  const plinth = Math.min(5, Math.floor(levels / 4)) * STOREY
  const shoulder = Math.floor(levels * (0.49 + 0.28 * s.random())) * STOREY
  const u = x + side * 4
  const v = z + 16
  const dark = 0x253e50
  const silver = 0xb4c5ce
  s.put(x, plinth / 2, z, 36, plinth, 66, 0x817970, Material.Facade)
  const rear = x - side * 6
  s.put(rear, (plinth + shoulder) / 2, z - 18, 22, shoulder - plinth, 24, 0x61737e, Material.Facade)
  s.put(rear, shoulder + 2, z - 18, 19, 4, 20, steel, Material.Metal)
  const neck = Math.floor(levels * 0.82) * STOREY
  s.put(u, (neck + plinth) / 2, v, 26, neck - plinth, 28, dark, Material.Facade)
  s.put(u + side * 2, (neck + h) / 2, v, 21, h - neck, 23, 0x3b5b69, Material.Facade)
  s.put(u + side * 10, (h + plinth) / 2, v, 4, h - plinth, 29, silver, Material.Metal)
  s.put(u - side * 10, (neck + plinth) / 2, v, 3, neck - plinth, 29, silver, Material.Metal)
  for (let i = 1; i <= 2; i++) {
    const y = i === 2 ? neck : Math.round(levels * 0.39) * STOREY
    s.put(u, y, v, 27, 4.8, 29, 0x212f39, Material.Metal)
    if (s.lights)
      s.put(u, y + 2, v, 28, 1.6, 30, 0xcce7ee, Material.Paint, Shape.Box, s.lights * 0.42)
  }
  s.put(u + side * 2, h + 2, v, 18, 4, 20, silver, Material.Metal)
  s.put(u + side * 2, h + 6, v, 12, 5, 15, trim, Material.Paint, Shape.Box, s.lights * 0.44)
  s.beacon(u + side * 6, h + 9, v)
}

// Hotel terraces, glazed shoulders and mechanical crowns read in silhouette
// even when the individual 3.4 m window rows have filtered out in the haze.
function tower(
  s: Shore,
  x: number,
  z: number,
  w: number,
  d: number,
  floors: number,
  address = 0,
  shoulder = 1,
  primary = false,
): void {
  const r = s.random
  const side = r() < 0.5 ? 1 : -1
  const hotel = s.district === 'lido' && (r() < 0.69 || primary)
  const color = hotel ? s.pick(stucco.lido) : s.pick(glazing)
  // Sample the whole parcel before choosing its silhouette. A new roof
  // must not move later piers, change the channel or reseed another street.
  const style = r()
  const round = style > 0.87
  const spar =
    !hotel && floors > 29 && (style < 0.26 || round)
      ? 12 + r() * (s.district === 'crown' ? 28 : 11)
      : 0
  if (address) {
    const top = address * STOREY
    if (s.district === 'lido') weatherStation(s, x, z, top)
    else if (s.district === 'crown') exchange(s, x, z, top)
    else recoveryPlant(s, x, z, top)
    return
  }
  const levels = Math.round(floors * shoulder)
  const h = levels * STOREY
  if (primary && levels >= 29 && s.district === 'crown' && s.close) {
    countingHouse(s, x, z, h, side)
    return
  }
  if (hotel) {
    const wing = Math.floor(levels * (0.38 + style * 0.4)) * STOREY
    const shaft = x + w * side * 0.12
    s.put(shaft, h / 2, z, w * 0.76, h, d, color, Material.Facade)
    s.put(x - w * side * 0.38, wing / 2, z, w * 0.24, wing, d * 0.84, color, Material.Facade)
    s.put(shaft, h, z, w * 0.76 + 1.6, 1.2, d + 1.6, trim)
    s.put(
      shaft + side * w * 0.21,
      h / 2 + 3,
      z + d * 0.44,
      4.8,
      h + 6,
      6,
      style < 0.52 ? trim : 0xb6bbba,
      Material.Metal,
      s.close && style > 0.52 ? Shape.Cylinder : Shape.Box,
    )
    s.put(shaft, h + 2.3, z - d * 0.2, w * 0.45, 4.6, d * 0.39, 0xbab5a6)
    if (levels >= 21 || primary) {
      // Glazed upper lounge and deeper service terraces. The balcony
      // courses below wrap in groups; do not draw every single floor.
      s.put(shaft, h - 2 * STOREY, z, w * 0.76 + 1, STOREY, d + 1, 0x385463, Material.Facade)
      s.put(shaft, wing, z, w * 0.76 + 1.6, 1.6, d + 1.6, trim)
      if (primary) {
        s.put(
          shaft, h + 5, z, w * 0.62, 2, d * 0.84,
          trim, Material.Paint, Shape.Box, s.lights * 0.34,
        )
        for (let i = -1; i <= 1; i++)
          s.put(shaft + 4 * i, h + 8, z - 2, 2.2, 4, 9, 0x828881, Material.Metal)
      }
    }
    if ((!s.close || style <= 0.49) && (levels >= 16 || primary)) {
      const step = (s.close ? 5 : 8) * STOREY
      for (let y = h - step; y > 10; y -= step) {
        if (Math.abs(y - wing) < STOREY) continue
        s.put(shaft, y, z, w * 0.76 + 2, 1.65, d + 2.4, trim)
      }
    }
    if (style > 0.49 && s.close) {
      // Rounded ocean return and overhanging sun decks of the older hotels.
      const nose = shaft - side * w * 0.1
      const face = z + d * 0.41
      s.put(nose, h / 2, face, w * 0.57, h, 9, 0x4c7379, Material.Facade, Shape.Cylinder)
      for (let floor = levels; floor > 2; floor -= 4)
        s.put(nose, floor * STOREY, face, w * 0.64, 1.4, 11, trim, Material.Concrete, Shape.Cylinder)
    }
    if (s.inner) {
      // Recessed loggia under the main cornice and two deep sun decks
      // on the stepped wing. Keep a strongly lit stair blade between them.
      s.put(shaft, h - 2.1, z, w * 0.77, 2.7, d + 0.8, 0x365665, Material.Glass)
      const u = x - w * side * 0.38
      s.put(u, wing, z, w * 0.26, 1, d * 0.94, trim)
      s.put(u, wing - 2 * STOREY, z, w * 0.26, 0.9, d * 0.94, trim)
    }
    return
  }
  const setback = style < 0.43 ? Math.round(levels * (0.12 + 0.27 * style)) * STOREY : 0
  const body = h - setback
  const shape = round ? Shape.Cylinder : Shape.Box
  // On split leases the service end becomes a lower office bar. Both
  // halves stay inside the original lot; the transfer floor and cap
  // belong to the narrower shaft, not to the air over the other roof.
  const wing = !setback && style <= 0.68 ? w * (0.18 + 0.29 * style) : 0
  const span = w - wing
  const shaft = x - side * wing / 2
  s.put(shaft, body / 2, z, span, body, d, color, Material.Facade, shape)
  // A glass curtain wall loses individual windows at two kilometres.
  // Leave a legible notch at the transfer floors and a contrasting end
  // wall on residential slabs. Carry the material around both returns.
  if (!round && levels >= (s.close ? 15 : 21)) {
    const y = Math.floor(levels * (0.39 + 0.22 * style)) * STOREY
    s.put(shaft, y, z, span + 0.8, 4.8, d + 0.8, style < 0.56 ? 0x222e38 : 0xbfb8a8, Material.Metal)
    if (levels > 24 || primary)
      s.put(shaft, y + 2.2, z, span + 1.4, 1.7, d + 1.4, trim, Material.Paint, Shape.Box, s.lights * 0.19)
    if (s.district === 'crown' && !setback && !wing)
      s.put(x - side * 0.4 * w, h / 2, z, w * 0.17, h, d + 2, 0xb1a59b, Material.Facade)
  }
  if (setback) {
    s.put(
      x + side * 0.09 * w,
      body + setback / 2,
      z,
      w * 0.72,
      setback,
      d * 0.83,
      color,
      Material.Facade,
    )
    s.put(x, body, z, w + 1, 1.3, d + 1, steel, Material.Metal)
    s.put(x + side * 0.12 * w, h + 3.1, z, w * 0.54, 6.2, d * 0.61, steel, Material.Metal)
  } else if (round) {
    s.put(x, h + 1.2, z, w + 2, 2.4, d + 2, trim, Material.Concrete, shape)
    const cone = style > 0.965
    s.put(x, h + 8.4, z, w * 0.81, 12, d * 0.81, steel, Material.Metal, cone ? Shape.Cone : shape)
  } else if (wing) {
    const lower = Math.round(levels * (style + 0.08)) * STOREY
    const u = x + side * span / 2
    const stone = side < 0 ? 0x918d83 : 0x779098
    s.put(u, lower / 2, z - d * 0.07, wing, lower, d * 0.79, stone, Material.Facade)
    s.put(shaft, h + 2.5, z, span * 0.78, 5, d * 0.68, 0x4c5960, Material.Metal)
  } else {
    s.put(x + side * 0.37 * w, h / 2 + 4, z, w * 0.19, h + 8, d + 1.2, 0xb7b9b6)
    s.put(x - side * w * 0.11, h + 4, z, w * 0.65, 8, d * 0.9, steel, Material.Metal, Shape.Wedge)
  }
  if (setback && levels >= 28) {
    const spine = x - side * w * 0.32
    s.put(spine, h / 2 + 2, z, w * 0.14, h + 4, d + 1.8, 0xbdc3c5)
    s.put(spine, h + 4.5, z, w * 0.19, 1.2, d + 2.2, trim)
  }
  if (s.lights && levels > 25 && style < 0.6) {
    // A resolved sky-lobby band survives beyond the window shader's fade.
    s.put(
      shaft,
      body - 2.5 * STOREY,
      z,
      span + 0.38,
      1.65,
      d + 0.38,
      style < 0.34 ? 0xffce8d : 0xbbd9e9,
      Material.Paint,
      Shape.Box,
      s.lights * 0.32,
    )
  }
  if (spar && levels > 27) {
    const base = round ? 12 : 6
    s.put(x, h + base + spar / 2, z, 1.4, spar, 1.4, trim, Material.Metal)
    s.beacon(x, h + base + spar, z)
  }
}

function tenement(
  s: Shore,
  x: number,
  z: number,
  w: number,
  d: number,
  floors: number,
  front: boolean,
): void {
  const r = s.random
  const color = s.pick(stucco[s.district])
  // Whole runs of older shore lots sit low, not a random low roof every
  // few buildings. Carry the gardens across adjoining party walls.
  const garden =
    s.district !== 'sable' &&
    z < -40 &&
    z > -235 &&
    floors <= 8 &&
    Math.sin((x + s.z) / 115) + Math.cos((z + s.x) / 83) > 0.96
  const levels = garden ? Math.min(floors, 3) : floors
  const h = levels * STOREY
  const plan = r()
  if (garden) {
    const crown = 10 + plan * 12
    const edge = x + (plan < 0.5 ? -1 : 1) * w * 0.26
    s.put(
      edge,
      crown * 0.33,
      z + 12,
      23,
      crown,
      11,
      leaf[Math.floor(plan * leaf.length)],
      Material.Leaf,
      Shape.Mesh,
    )
    d *= 0.69
    z -= 4
  }
  if ((front || floors > 6) && plan < 0.38) {
    const side = r() < 0.5 ? -1 : 1
    const wing = Math.ceil(levels * (0.31 + 0.78 * plan)) * STOREY
    if (plan < 0.18 && levels >= 5 && s.district !== 'sable') {
      // Turn some end courts across the block instead of repeating the
      // same L in plan. The dark stair wing sits back from the street.
      const end = w * (0.29 + 0.54 * plan)
      const u = x - side * (w - end) / 2
      s.put(u, wing / 2, z - d * 0.12, end, wing, d * 0.56, 0x556a6c, Material.Facade)
      x += side * end / 2
      w -= end
      d *= 0.86
      s.put(x, h / 2, z, w, h, d, color, Material.Facade)
    } else {
      s.put(x, h / 2, z - d * 0.16, w, h, d * 0.68, color, Material.Facade)
      s.put(x + side * w * 0.29, wing / 2, z + d * 0.34, w * 0.42, wing, d * 0.32, color, Material.Facade)
      z -= d * 0.16
      d *= 0.68
    }
  } else s.put(x, h / 2, z, w, h, d, color, Material.Facade)
  if (front || (s.close && plan > 0.62) || floors > 9) {
    const tile = plan > 0.82 && s.district === 'lido'
    const roof = tile ? 0xa85b42 : s.pick(roofs)
    // The roof finish already covers the horizontal face. Only spend a
    // second slab on overhanging eaves facing the water or a sun court.
    if (front || garden || tile)
      s.put(x, h, z, w + 1, 0.83, d + 1, roof, Material.Roof)
    const offset = (r() - 0.5) * w * 0.38
    const plant = w * (0.19 + r() * 0.42)
    if (tile) {
      // Broad clay pent roofs, with the service core breaking the high end.
      s.put(x, h + 2, z, w + 1, 3.7, d + 1, roof, Material.Roof, Shape.Wedge)
      if (front) s.put(x + offset, h + 2.7, z - d * 0.3, 5, 5.4, 5, trim)
    } else if (s.district === 'sable' && front) {
      for (let j = -1; j <= 1; j++) {
        s.put(x, h + 1.5, z + (j * d) / 3, w, 2.6, d / 3, steel, Material.Metal, Shape.Wedge)
      }
    } else {
      s.put(x + offset, h + 1.8, z - d * 0.17, plant, 3.1, d * 0.32, plan < 0.58 ? 0x999a97 : trim)
    }
    if (front && plan < 0.6) {
      const glow = plan < 0.22 ? s.lights * 0.38 : 0
      s.put(x, 3.65, z + d / 2, w * 0.87, 0.82, 4.8, s.pick(paint), Material.Paint, Shape.Box, glow)
    }
    if (s.district === 'crown' && s.close && !garden && (front || floors >= 8)) {
      // Narrow street-facing lease over a deeper retail arcade. Its
      // stairwell projects above the old adjoining roofs on one return.
      if (plan < 0.47) {
        const u = x + w * 0.38
        s.put(u, h / 2 + 1.7, z, 5, h + 3.4, d + 1.9, 0x817868)
        s.put(u, h + 3.5, z + 1, 5.8, 1.2, 6, 0xb8b3a9)
      } else {
        const b = Math.min(h - STOREY, 2 * STOREY)
        s.put(x, b / 2, z, w + 1.2, b, d + 1.6, 0x304854, Material.Facade)
        if (front) s.put(x, b, z, w + 2, 1.1, d + 2.4, trim, Material.Paint, Shape.Box, s.lights * 0.15)
      }
    }
    if (front && floors >= 5 && !tile) {
      // A deep return breaks up the blank end wall when looking along
      // the boulevard. Repeat the courses on the warehouse clerestory,
      // not the sawtooth roof, so the upper lights sit below its eaves.
      const works = s.district === 'sable'
      const side = plan < 0.5 ? 1 : -1
      const tint = works ? 0xb3b7a9 : s.district === 'crown' ? 0x455261 : 0x446870
      const width = w * (works ? 1.04 : 0.78)
      const u = x + (works ? 0 : w * side * 0.14)
      s.put(u, h - 1.8, z, width, 2.3, d + 1.3, tint, Material.Glass)
      if (floors >= 7 || works) {
        s.put(u, h - 3.1, z, width + 0.5, 0.94, d + 2, works ? steel : trim)
        if (!works) s.put(u, 2 * STOREY, z, width + 0.5, 1.2, d + 2, trim)
      }
    }
    if (front && s.inner && floors >= 4) {
      // Wrap one end of a hotel or office in a bowed, projecting stair
      // tower. Lower parapets and stairs break up the flat-roofed courts.
      if (plan > 0.6 && !tile && s.district !== 'sable') {
        const u = x - w * 0.29
        const v = z + d * 0.44
        const tint = s.district === 'crown' ? 0x43596b : 0x759994
        s.put(u, h / 2 + 1, v, w * 0.39, h + 2, 8, tint, Material.Facade, Shape.Cylinder)
        s.put(u, h + 2, v, w * 0.41, 1, 9, trim, Material.Concrete, Shape.Cylinder)
      } else if (!tile && s.district !== 'sable') {
        const u = x - w * 0.35
        s.put(u, h + 1.5, z + d * 0.26, w * 0.22, 2.8, 4, steel, Material.Metal)
        if (plan < 0.27) {
          const v = z + d * 0.45
          s.put(u, h / 2 + 1.1, v, 4.1, h + 2.2, 5, trim)
        }
      }
    }
  }
}

// A ship-to-shore pump house, insulated product tanks and a common
// overhead line into the valve shed. Keep it inside one 38 x 30 m pad.
function tankFarm(s: Shore, x: number, z: number): void {
  const h = 14 + s.random() * 8
  const head = h + 4
  for (let side = -1; side <= 1; side += 2) {
    const u = x + side * 9
    s.put(u, h / 2, z - 4, 16, h, 16, 0xd7d3c9, Material.Metal, Shape.Cylinder)
    s.put(u, h, z - 4, 16.5, 1.5, 16.5, 0x6a6c69, Material.Metal, Shape.Cylinder)
    s.put(u, h + 2, z - 4, 1.9, 4, 1.9, steel, Material.Metal)
  }
  s.put(x, head, z - 4, 20, 1.7, 2.1, steel, Material.Metal)
  s.put(x, head, z + 3, 2.1, 1.7, 14, steel, Material.Metal)
  s.put(x, head / 2, z + 9, 4, head, 4, 0x9e5037, Material.Metal)
  s.put(x, 4, z + 10, 27, 8, 8, 0x796855, Material.Facade)
  s.put(x, 8, z + 10, 29, 1.2, 9, trim, Material.Metal)
  s.put(x, 6, z + 14, 18, 1.5, 1, amber, Material.Paint, Shape.Box, s.lights * 0.4)
}

// Working shore: grain batteries and dust galleries alternate with low mill
// halls. Paired striped flues stand well clear of the waterfront cranes.
function mill(s: Shore, x: number, z: number, bins: boolean): void {
  const h = 22 + s.random() * 15
  if (bins) {
    for (let i = -2; i <= 2; i++) {
      s.put(x + 7.5 * i, h / 2, z, 7.5, h, 12, 0xc5bdae, Material.Concrete, Shape.Cylinder)
    }
    s.put(x, h + 1.7, z, 37, 3.4, 5, 0x777c80, Material.Metal)
    s.put(x - 13, h + 5, z, 9, 4.4, 7, 0xd4ccbf, Material.Facade)
    const head = h + 15
    s.put(x - 13, head / 2, z - 9, 8, head, 7, 0x827466, Material.Metal)
    s.put(x - 13, head, z - 9, 11, 5, 10, 0xabb0ab, Material.Facade)
    s.beam(x - 13, head, z - 9, x + 12, h + 2, z, 3.1, steel)
  } else {
    s.put(x, 7.2, z, 36, 14.4, 26, s.pick(stucco.sable), Material.Facade)
    s.put(x, 14.6, z, 38, 1.3, 28, 0x81898b, Material.Roof)
    for (let i = -1; i <= 1; i += 2) {
      const y = h + (i < 0 ? 21 : 36)
      s.put(x + i * 8, y / 2, z, 4, y, 4, 0x94544a, Material.Concrete, Shape.Cylinder)
      s.put(x + i * 8, y - 6, z, 4.2, 5, 4.2, trim, Material.Concrete, Shape.Cylinder)
      s.beacon(x + i * 8, y, z)
    }
  }
}

// The wet sill, dry beach and turf run progressively farther inland.
// Keep all three courses inside the plot, including at the ferry cuts.
function dune(s: Shore, x: number, w: number, back: number, front: number, rise: number): void {
  const d = front - back
  const sand = s.district === 'lido' ? 0xb3a282 : 0x827d69
  const grass = s.district === 'sable' ? 0x726e50 : 0x596844
  s.put(x, -1.94, back + d * 0.5, w, 3.4, d, 0x56564b, Material.Stone, Shape.Mesh)
  s.put(x, -1.45, back + d * 0.46, w * 0.91, 3.6, d * 0.89, sand, Material.Sand, Shape.Mesh)
  s.put(x, -0.68, back + d * 0.39, w * 0.83, rise, d * 0.72, grass, Material.Earth, Shape.Mesh)
}

// Outside a working berth the water can come right up to the promenade.
// Two overlapping drifts share a root but only one hooks out into the bay.
// Keep the planting on the elevated part of each drift, not the tidal skirt.
function cove(s: Shore, x: number, reach: number): void {
  const r = s.random
  const hook = r() < 0.5 ? -1 : 1
  for (let side = -1; side <= 1; side += 2) {
    const u = x + side * 19
    const end = side === hook ? reach : reach * (0.31 + 0.37 * r())
    const rise = 5 + end * 0.09
    dune(s, u, 62, -6, end, rise)
    const count = s.inner ? (side === hook ? 5 : 3) : side === hook ? 2 : 1
    for (let i = 0; i < count; i++) {
      const t = (i + 0.5) / count
      const z = end * (0.21 + 0.25 * r())
      const h = (6 + 11 * r()) * (1.12 - t * 0.48)
      s.put(
        u + side * (t - 0.5) * 32,
        h * 0.29 + rise * 0.12,
        z,
        15 + r() * 15,
        h,
        Math.min(23, end * 0.48),
        s.pick(leaf),
        Material.Leaf,
        Shape.Mesh,
      )
    }
  }
}

// At the near shore the boulevard runs *through* the neighbourhood. The
// seaward lots shorten into a park, then break off at a ferry landing.
// Contiguous ground here matters when looking lengthwise along a bank.
function point(s: Shore, x: number, reach: number): void {
  const r = s.random
  if (reach <= 54) {
    cove(s, x, Math.min(s.reach, reach * (1.2 + r())))
    return
  }
  const end = Math.min(reach - 12, s.reach - 23)
  const peninsula = end > 89
  s.put(x, -3.1, end / 2, block, 6.2, end, 0x999688, Material.Stone)
  // Short runs terminate at a single pair of courts. On long arms the
  // boulevard-side properties rise above a second, lower waterfront row.
  const street = end - 6
  s.put(x, 0.05, (street - 6) / 2, 10, 0.17, street + 6, road, Material.Road)
  s.put(x, 0.08, street - 3, 18, 0.2, 16, road, Material.Road, Shape.Cylinder)
  for (let side = -1; side <= 1; side += 2) {
    const u = x + side * (25 + r() * 5)
    const w = 22 + r() * 10
    const d = Math.min(end - 21, 18 + r() * 12)
    const rear = peninsula ? 46 : 6
    const z = rear + d * 0.5 + (end - d - rear - 14) * r()
    const floors = 2 + Math.floor(4 * r())
    tenement(s, u, z, w, d, floors, true)
    if (peninsula) {
      const h = 6 + Math.floor(r() * 8)
      const v = x + side * 27
      if (side < 0 && reach > 129) tower(s, v, 22, 32, 26, h + 6)
      else tenement(s, v, 22, 28 + 7 * r(), 24, h, true)
      s.put(v, 4.5, 40, 35, 15, 11, s.pick(leaf), Material.Leaf, Shape.Mesh)
      if (end > 115) {
        const y = 9 + 6 * r()
        s.put(v + side * 16, y * 0.35, z - 10, 14, y, 32, s.pick(leaf), Material.Leaf, Shape.Mesh)
      }
    }
    // A pair of dune gardens flank the turning circle. The protected
    // pocket between their toes is open to the water, not a sand slab.
    const front = Math.min(s.reach, end + 8 + 35 * r())
    dune(s, u, 44, end - 12, front, 5 + 3 * r())
    for (let i = -1; i <= 1; i++) {
      const h = 8 + (i === 0 ? 11 : 6) * r()
      const v = end - 6 + (front - end) * (i === 0 ? 0.37 : 0.11 * r())
      s.put(u + i * 11, h * 0.32, v, 16 + 9 * r(), h, 15, s.pick(leaf), Material.Leaf, Shape.Mesh)
    }
  }
}

// Occupy two adjoining 100 m frontages, not the intervening fairway.
// The hull draws below water; its sheer, aft house and the ends of the
// container runs remain separate silhouettes under the horizontal booms.
function coaster(s: Shore, x: number): void {
  const hull = 0x293a44
  s.put(x - 6, -0.5, 75, 150, 14, 28, hull, Material.Metal)
  s.put(x + 74, -0.5, 75, 10, 14, 21, hull, Material.Metal)
  s.put(x + 83, 0.5, 75, 8, 16, 13, hull, Material.Metal)
  s.put(x - 6, 6.7, 75, 150, 0.8, 28, 0xa5563b, Material.Metal)
  s.put(x - 66, 14, 75, 14, 14, 22, trim, Material.Facade)
  s.put(x - 65, 22, 75, 12, 3, 29, 0x3c545e, Material.Glass)
  s.put(x - 65, 24, 75, 13, 1.3, 30, trim)
  s.put(x - 76, 15, 75, 6, 17, 9, 0x983e30, Material.Metal)
  for (let i = 0; i < 5; i++) {
    const u = x - 42 + 25 * i
    const h = 2.6 * (i === 0 || i === 4 ? 2 : i === 2 ? 5 : 3)
    s.put(u, 7 + h / 2, 75, 24, h, 24, paint[i], Material.Paint)
    s.put(u, 8.3 + h, 74, 24, 2.6, 20, paint[(i + 3) % 5], Material.Paint)
  }
}

function pier(s: Shore, x: number, crane: boolean, tide: number, alongside: boolean): void {
  const r = s.random
  if (s.district === 'sable') {
    const length = crane ? 57 : 17 + (s.inner ? 90 : 45) * r()
    const width = crane ? block : 85
    s.put(x, -3.5, length / 2, width, 7, length, 0x827f76, Material.Stone)
    // Leave the vertical berth face clear of the return revetments.
    // The two middle stacks stop short of the shore crane bogies.
    s.put(x, -1.7, length - 1.1, width, 3.8, 2.2, 0xc0b8a7, Material.Stone)
    s.put(x, -3.3, length * 0.42, 92, 4.3, length * 0.83, 0x57574e, Material.Stone)
    for (let i = 0; i < 5; i++) {
      const height = 2.6 * (1 + Math.floor(3 * r()))
      const under = crane && (i === 2 || i === 3)
      s.put(
        x - 34 + 15 * i,
        height / 2,
        under ? 14 : length * 0.47,
        12,
        height,
        under ? 21 : length * 0.73,
        s.pick(paint),
        Material.Paint,
      )
    }
    if (crane) {
      // A travelling portal straddles the quay. The boom hinges above
      // the seaward rail; raised and working booms share one backreach.
      const frame = alongside ? 0xa53f32 : 0xbac3bf
      const raised = !alongside && tide > 0
      const tip = raised ? 72 : 105
      const high = raised ? 94 : 43
      for (let side = -1; side <= 1; side += 2) {
        const u = x + side * 10
        s.beam(u, 0, 27, u, 42, 39, 3.1, frame)
        s.beam(u, 0, 52, u, 42, 48, 3.1, frame)
        s.beam(u, 42, 48, u, 71, 35, 2.7, frame)
        s.beam(u, 71, 35, x, high, tip, 1.35, steel)
        s.beam(u, 71, 35, x, 43, 5, 1.5, steel)
        s.beam(x + side * 3, 43, 48, x + side * 3, high, tip, 3, frame)
      }
      s.put(x, 71, 35, 22, 3, 4, frame, Material.Metal)
      s.put(x, 42, 39, 23, 3.8, 21, frame, Material.Metal)
      s.put(x, 43, 26, 9, 4, 43, frame, Material.Metal)
      s.put(x, 48, 16, 12, 6, 19, 0xe0d9c9, Material.Facade)
      s.put(x, 40, raised ? 35 : 75, 9, 3.8, 8, 0x354653, Material.Metal)
      s.put(x, high, tip, 9, 3, 3, 0xd7a65c, Material.Paint, Shape.Box, s.lights * 0.49)
      s.beacon(x, 71, 35)
    }
    return
  }
  if (s.inner && tide > -0.65) {
    point(s, x, Math.min(s.reach, 57 + 46 * tide + 59 * Math.max(0, tide) + 12 * r()))
    return
  }
  if (s.inner || tide < -0.83) {
    const end = s.inner ? Math.min(s.reach - 19, 58 + 66 * r()) : 44 + 32 * r()
    s.put(x, -2.5, end / 2, 14, 5, end, 0xbcb6a6, Material.Stone)
    s.put(x, -2, end, 57, 4, 10, 0xb9b6af, Material.Concrete)
    if (s.district === 'crown') {
      // Open boarding galleries below a verdigris roof. The stair bay
      // reaches the upper deck from the landward stem of the T.
      s.put(x, 4.5, end - 2, 47, 9, 5, 0x385359, Material.Facade)
      for (let i = -3; i <= 3; i++) s.put(x + i * 7.5, 4.5, end + 4, 1.4, 9, 1.6, trim)
      s.put(x, 4.3, end, 49, 0.9, 10, trim)
      s.put(x, 9, end, 51, 1.2, 12, trim)
      s.put(x, 10.5, end, 50, 2.8, 12, 0x386763, Material.Roof, Shape.Wedge)
      s.put(x, 7, end - 3, 9, 14, 12, 0xc3b797, Material.Facade)
      s.put(x, 14, end - 3, 11, 1.5, 14, 0x386763, Material.Roof)
      if (s.lights) s.put(x, 7, end + 0.6, 46, 1.7, 0.6, amber, Material.Paint, Shape.Box, s.lights)
    } else {
      s.put(x, 3.4, end, 28, 6.8, 9, trim, Material.Facade)
      s.put(x, 7, end, 32, 0.9, 11, steel, Material.Roof)
      if (s.lights) s.put(x, 4.6, end + 4.6, 26, 0.9, 0.4, amber, Material.Paint, Shape.Box, s.lights)
    }
    if (s.inner) {
      // Low passenger catamaran lying alongside the T.
      for (const offset of [10, 16])
        s.put(x - 5, -0.7, end + offset, 39, 3.7, 3, 0x294254, Material.Metal)
      s.put(x - 5, 1.6, end + 13, 39, 1.2, 10, trim)
      s.put(x - 4, 3.6, end + 13, 28, 3.4, 9, 0x435969, Material.Facade)
      s.put(x - 4, 5.5, end + 13, 31, 0.8, 10, trim)
      s.put(x + 5, 7.2, end + 13, 7, 3, 8, trim, Material.Facade)
    }
    return
  }
  cove(s, x, 47 + 32 * tide + 16 * r())
}

// The corner islands have a single block between the rear canal and the
// boulevard. Split the seaward side again into 50 m garden plots. At the
// centre the front is 414.85 m from the playable corner. For a plot whose
// nearest edge is u metres alongshore, keep normal separation >= R-u²/2R:
// squared corner distance >= u²+(R-u²/2R)² >= R². Keep entire crowns in
// that plot too. Beyond the corner sector one axis alone exceeds R.
function tip(s: Shore, inset: number): number {
  return s.reach + (inset * inset) / (2 * clearance)
}
function strand(s: Shore, x: number): void {
  const r = s.random
  const freight = s.district === 'sable'
  for (let side = -1; side <= 1; side += 2) {
    const u = x + side * 25
    const inset = Math.max(0, Math.abs(u) - 25)
    const limit = tip(s, inset)
    const end = limit - 16 + 5 * r()
    if (freight) {
      s.put(u, -3, end / 2, 50, 6, end, 0x989185, Material.Earth)
      s.put(u, -2.9, end, 50, 6.2, 8, 0xb2a996, Material.Stone)
      const shed = end - 7
      s.put(u, 5, shed / 2 + 2, 42, 10, shed, s.pick(stucco.sable), Material.Facade)
      s.put(u, 10, shed / 2 + 2, 44, 1.3, shed + 1, steel, Material.Roof)
      for (let i = -1; i <= 1; i++) {
        const h = 2.6 * (1 + Math.floor(2 * r()))
        s.put(u + i * 13, h / 2 + 0.2, end, 12, h, 5, s.pick(paint), Material.Paint)
      }
      continue
    }
    const garden = r() < 0.32
    if (garden) {
      dune(s, u, 50, -6, limit * (0.63 + 0.37 * r()), 9 + 5 * r())
    } else {
      s.put(u, -3, end / 2, 50, 6, end, 0x6a754f, Material.Earth)
      dune(s, u, 50, end - 3, limit, 4.5)
      const d = Math.min(24, end - 6)
      tenement(s, u - side * 5, 2 + d / 2, 23 + r() * 10, d, 2 + Math.floor(r() * 4), true)
      s.put(u + side * 18, 0.07, end / 2, 5, 0.2, end, 0xb9b29d, Material.Stone)
    }
    // Break the light roof line with taller, overlapping stands. Keep the
    // leading crowns over the beach, never on the through carriageway.
    const count = garden ? 6 : 3
    for (let i = 0; i < count; i++) {
      const v = u + ((i + r()) / count - 0.5) * (garden ? 25 : 29)
      const z = garden ? limit * (0.15 + 0.18 * r()) : end - 4 + r() * 4
      const h = 8 + r() * (garden ? 15 : 10)
      s.put(v, h * 0.32, z, 11 + r() * 10, h, 14, s.pick(leaf), Material.Leaf, Shape.Mesh)
    }
  }
}

// Wooded returns grow out of the corner lots, alongside (not under) the
// causeway ramps. In these coordinates the adjacent quay starts on the
// diagonal u + z ≈ 129 m from the end lot. Stop short of both that wall
// and the clearance arc, whichever comes first.
function headland(s: Shore, half: number, side: number): void {
  const r = s.random
  for (let i = 0; i < 5; i++) {
    const u = 14 + i * 19
    const x = side * (half + u)
    const w = 54 - i * 5
    const inset = half + u - w / 2
    const limit = Math.min(tip(s, inset), 125 - u - w / 2)
    const front = limit * (0.82 + 0.18 * r())
    const back = i ? front * 0.32 * r() : 0
    const d = front - back
    const rise = Math.min(d * 0.42, 10 + 9 * r())
    dune(s, x, w, back, front, rise)
    // Some toes expose the stone sill; others run out to fine beaches.
    if (r() < 0.55) {
      s.put(
        x + (r() - 0.5) * w * 0.45,
        -1.72,
        front - d * 0.09,
        w * 0.49,
        3 + 3 * r(),
        d * 0.18,
        0x716d5f,
        Material.Stone,
        Shape.Rock,
      )
    }
    // Cluster the high crowns on the sheltered slope. The last outcrop
    // carries scrub only. Reuse this shore's mesh, shadows and cull page.
    const count = Math.ceil(d / 21)
    for (let j = 0; j < count; j++) {
      const v = back + d * (0.23 + (0.46 * (j + r())) / count)
      const h = Math.min(9 + 13 * r(), d * 0.48)
      s.put(
        x + (r() - 0.5) * w * 0.38,
        h * 0.31 + rise * 0.12,
        v,
        w * (0.28 + 0.32 * r()),
        h,
        Math.min(d * 0.42, 14 + 9 * r()),
        s.pick(leaf),
        Material.Leaf,
        Shape.Mesh,
      )
    }
  }
}

// One continuous elevated arterial over the island's local promenade.
// The two 150 m grades reach datum at the neighbouring coast roads.
// Cross streets pass between the hammerheads below the flat section.
function expressway(s: Shore, half: number): void {
  const z = -20
  const rise = 10
  const run = 150
  const color = s.district === 'sable' ? 0xae503a : 0xcdd0c9
  s.put(0, rise - 1.5, z, 2 * half, 3, 20, 0x92999d)
  s.put(0, rise, z, 2 * half, 0.5, 18.4, road, Material.Road)
  s.put(0, rise + 0.55, z, 2 * half, 0.9, 0.8, trim)
  for (let i = -half + block / 2; i < half; i += block) {
    for (let j = -1; j <= 1; j += 2) {
      s.put(i + j * 24, 3.5, z, 3, 7, 4, trim)
      s.put(i + j * 24, 6.4, z, 4, 1.6, 17, trim)
    }
  }
  for (let side = -1; side <= 1; side += 2) {
    const edge = side * half
    const end = edge + side * run
    s.put(end, -3, z, 27, 6, 27, 0xa9a79f, Material.Stone, Shape.Cylinder)
    s.put(end, 0.1, z, 25, 0.22, 25, road, Material.Road, Shape.Cylinder)
    s.ramp((edge + end) / 2, z, side, run, rise, 20)
    s.beam(edge, rise + 0.55, z, end, 0.55, z, 0.8, trim)
    for (let k = 0; k < 5; k++) {
      const u = edge + side * 30 * k
      const y = rise * (1 - k / 5)
      if (side < 0 || k % 2 === 0) {
        s.put(u, y / 2 - 5, z, k === 2 ? 7 : 4, y + 4.5, 15, 0xc6c3b5)
        s.put(u, y - 3.3, z, 6, 1.4, 19, trim)
      }
    }
    s.put(0, rise + 0.58, z + side * 9.5, 2 * half, 1.6, 1, trim)
    for (let rail = -1; rail <= 1; rail += 2) {
      const v = z + rail * 9.5
      s.beam(edge, rise + 0.66, v, end, 0.66, v, 1.4, trim)
    }
    if (s.lights) {
      for (let d = 12; d < half + run; d += 32) {
        const y = rise * Math.min(1, (half + run - d) / run)
        s.put(side * d, y + 4, z - 9.5, 0.55, 8, 0.55, steel, Material.Metal)
        s.put(side * d, y + 8, z - 9.5, 2, 1.3, 1.6, amber, Material.Paint, Shape.Box, s.lights)
      }
    }
  }
  // Two fans rise from a common river pier. Land the stays on the grade,
  // not at the constant height of the inland carriageway.
  const tower = half + 60
  const foot = rise * 0.6
  const top = 58
  for (let side = -1; side <= 1; side += 2) {
    const v = z + side * 9.5
    s.beam(tower, foot - 3, v, tower, top, z, 3.1, color)
    for (let i = 1; i <= 4; i++) {
      const h = top - 4 * (4 - i)
      const mount = z + (v - z) * ((top - h) / (top - foot + 3))
      const dy = (rise * 15 * i) / run
      s.beam(tower, h, mount, tower - 15 * i, foot + dy, v, 0.9, trim)
      s.beam(tower, h, mount, tower + 15 * i, foot - dy, v, 0.9, trim)
    }
  }
  s.beacon(tower, top, z)
}

// Tied arch with zig-zag webs. Deck rises on both banks, with the through
// boulevard continuing on either side of the footings below the ramps.
function flyover(s: Shore, center: number): void {
  const color = s.district === 'sable' ? 0xb45737 : s.district === 'crown' ? 0xc9d2d4 : 0x698080
  const half = 1.5 * block
  const z = -20
  s.put(center, 15, z, 2 * half, 3, 15, 0x989da2)
  s.put(center, 16.5, z, 2 * half, 0.5, 13.4, road, Material.Road)
  for (let side = -1; side <= 1; side += 2) {
    const start = center + side * half
    s.ramp(start + side * 114, z, side)
    for (let k = 0; k < 6; k++) {
      const y = 15 - (16.5 * k) / 6
      s.put(start + side * k * 38, y / 2 - 3, z, k ? 4 : 9, y + 6, 10, 0xbdbbb3)
    }
    const edge = z + side * 7
    s.put(center, 17.4, edge, 2 * half, 2, 1.5, color, Material.Metal)
    const rise = s.district === 'crown' ? 53 : 37
    let a = center - half
    let y = 17
    for (let k = 1; k <= 20; k++) {
      const b = a + 15
      const top = 17 + (rise * k * (20 - k)) / 100
      s.beam(a, y, edge, b, top, edge, 2.7, color)
      if (k % 2) s.beam(a, 17, edge, b, top, edge, 1.4, color)
      else {
        s.beam(a, y, edge, b, 17, edge, 1.4, color)
        if (k < 20 && side > 0) s.put(b, top, z, 1.5, 1.5, 14, color, Material.Metal)
      }
      if (s.lights && k % 2)
        s.put(b, 18.6, edge, 2, 1.2, 1.4, amber, Material.Paint, Shape.Box, s.lights)
      a = b
      y = top
    }
    s.beacon(center, 18.6 + rise, edge)
  }
}

// Reclaimed strips stop short of the high span. Each pair of figures is
// the extent west and east of the centreline, not a uniform ribbon. The
// west side of Crown stays inside the 50 m shoulder of the shipping cut.
type Strip = [west: number, east: number]
type Quays = { pitch: number; near: [Strip, Strip]; far: [Strip, Strip] }
const quays: Record<District, Quays> = {
  lido: {
    pitch: 32,
    near: [
      [74, 49],
      [48, 81],
    ],
    far: [
      [38, 47],
      [34, 55],
    ],
  },
  sable: {
    pitch: 54,
    near: [
      [86, 71],
      [86, 71],
    ],
    far: [
      [27, 53],
      [27, 53],
    ],
  },
  crown: {
    pitch: 47,
    near: [
      [40, 86],
      [35, 65],
    ],
    far: [
      [27, 53],
      [25, 61],
    ],
  },
}

// A separate retained page per landing and one for the superstructure.
// Bounds include the submerged sills, the quay returns and the lit crowns.
class Approach extends Front {
  readonly out: Batch

  constructor(
    options: SceneOptions,
    x: number,
    z: number,
    yaw: number,
    start: number,
    end: number,
    breadth: number,
    capacity: number,
  ) {
    super(options, x, z, yaw)
    this.out = new Batch(capacity, canopyMesh)
    const mid = (start + end) / 2
    this.out.bounds = {
      center: v3(x + mid * this.cos, 10, z + mid * this.sin),
      radius: Math.hypot((end - start) / 2 + 4, breadth, 24),
    }
  }
}

function trees(s: Front, x: number, z: number, length: number, count: number): void {
  for (let i = 0; i < count; i++) {
    const u = x + ((i + s.random() * 0.4 + 0.3) / count - 0.5) * length
    const h = 10 + s.random() * 8
    s.put(
      u,
      h * 0.34,
      z + s.random() * 3 - 1.5,
      12 + 7 * s.random(),
      h,
      13,
      s.pick(leaf),
      Material.Leaf,
      Shape.Mesh,
    )
  }
}

// Along Biscayne-style garden keys the courts open onto the water, not
// onto the viaduct. A low return encloses one side of each roof garden.
function court(s: Front, x: number, side: number, width: number): void {
  const wing = s.random() < 0.5 ? -1 : 1
  const h = (2 + Math.floor(4 * s.random())) * STOREY
  const d = Math.min(16, width - 23)
  const z = side * (19 + d / 2)
  const color = s.pick(stucco.lido)
  s.put(x, h / 2, z, 22, h, d, color, Material.Facade)
  s.put(x, h, z, 23, 0.95, d + 1, s.random() < 0.38 ? 0xb36348 : trim, Material.Roof)
  s.put(x - wing * 6, h + 1.6, z, 6, 3, 5, 0xb6b4ac)
  s.put(x, 3.6, side * 18, 17, 0.7, 3, s.pick(paint), Material.Paint)
  const extra = Math.min(15, width - 21 - d)
  if (extra > 6) {
    const u = x + 6 * wing
    const v = side * (19 + d + extra / 2)
    const low = h - STOREY
    s.put(u, low / 2, v, 10, low, extra, color, Material.Facade)
    s.put(u, low, v, 11, 0.9, extra + 1, trim, Material.Roof)
    s.put(x - 6 * wing, 0.12, v, 9, 0.4, extra, 0xa4c3bc, Material.Glass)
  }
  if (width > 58) {
    trees(s, x, side * (width - 15), 27, 4)
    trees(s, x + 5, side * (width - 5), 18, 3)
  } else trees(s, x - 11 * wing, side * (width - 4), 8, 2)
}

// Two long loading aprons flank the sheds. Keep the same pair of sidings
// across the plot line; stacks and rail cars sit on opposite sides of it.
function depot(s: Front, x: number, side: number, width: number): void {
  const h = 9 + 5 * s.random()
  const d = Math.min(26, width - 33)
  const z = side * (20 + d / 2)
  s.put(x, h / 2, z, 44, h, d, s.pick(stucco.sable), Material.Facade)
  s.put(x, h, z, 46, 1.1, d + 2, s.pick(roofs), Material.Roof)
  s.put(x, 5, side * 18, 41, 0.85, 5, steel, Material.Metal)
  for (let j = -1; j <= 1; j++) {
    s.put(x + j * 13, h + 1, z, 4, 1.1, d - 4, 0xb6c2c3, Material.Metal)
    if (width > 60) {
      const high = 2.6 * (1 + Math.floor(3 * s.random()))
      s.put(x + j * 13, high / 2, side * 52, 12, high, 7.3, s.pick(paint), Material.Paint)
    }
  }
}

function siding(s: Front, x: number, z: number, length: number): void {
  s.put(x, 0.03, z, length, 0.24, 10, 0x69645a, Material.Stone)
  for (let j = -1; j <= 1; j += 2) {
    const v = z + j * 2.5
    for (let rail = -1; rail <= 1; rail += 2) {
      s.put(x, 0.25, v + rail * 0.75, length, 0.22, 0.25, steel, Material.Metal)
    }
    for (let i = 0; i < (j < 0 ? 4 : 2); i++) {
      const u = x - j * (i * 14 - 22)
      s.put(u, 0.91, v, 13.7, 1.16, 2.9, 0x484744, Material.Metal)
      s.put(u, 2.78, v, 12.2, 2.6, 2.45, s.pick(paint), Material.Paint)
    }
  }
}

// Double-height ferry concourse with an office setback. The waterside
// stair climbs from quay datum to the public gallery at +3.6 m.
function terminal(s: Front, x: number, side: number, width: number): void {
  const d = Math.min(30, width - 28)
  const z = side * (19 + d / 2)
  const h = (3 + Math.floor(4 * s.random())) * STOREY
  s.put(x, 3.6, z, 37, 7.2, d, 0x536b74, Material.Facade)
  s.put(x, 3.35, z, 40, 0.5, d + 3, trim)
  s.put(x, 7.2, z, 40, 1, d + 3, trim, Material.Roof)
  s.put(x - 4, 7.2 + h / 2, z, 24, h, d - 4, s.pick(glazing), Material.Facade)
  s.put(x - 4, 7.2 + h, z, 25, 1.2, d - 3, steel, Material.Roof)
  s.put(x - 9, 9 + h, z, 9, 3.5, 6, 0xadb4ad)
  if (s.lights) {
    s.put(x, 5.7, z, 37.4, 1.3, d + 0.5, amber, Material.Paint, Shape.Box, s.lights * 0.48)
    s.put(x - 4, h + 5, z, 24.4, 1, d - 3.6, 0xc3e1ed, Material.Paint, Shape.Box, s.lights * 0.34)
  }
  if (width < 51) {
    trees(s, x, side * (width - 4), 35, 5)
    return
  }
  const edge = 20.5 + d
  for (let i = 0; i < 20; i++) {
    const height = (20 - i) * 0.18
    s.put(x + 9, height / 2, side * (edge + (i + 0.5) * 0.32), 9, height, 0.32, 0xbfbba9)
  }
  const v = side * (width - 5)
  s.put(x - 7, 5.3, v, 21, 0.8, 8, 0x698282, Material.Roof)
  for (let i = -1; i <= 1; i++) {
    s.put(x - 7 + i * 9, 2.45, v, 1.1, 4.9, 4, trim)
    s.put(x + i * 17, -1.7, side * width, 2, 5, 1.2, 0x404445, Material.Rubber)
  }
  if (width > 65) trees(s, x, side * (width - 18), 34, 4)
}

function landing(s: Approach, plan: Quays, end: number, sign: number): void {
  const far = sign < 0
  const strips = far ? plan.far : plan.near
  const pitch = plan.pitch
  // The narrow throat crosses the skew seawall before the plots fan out.
  // It overlaps the existing stone below grade, never the asphalt above.
  const throat = far ? 32 : 7
  const start = end + sign * throat
  s.put(end + sign * (throat / 2 - 1), -3.3, 0, throat + 2, 6.5, 23, 0xbdb7a9, Material.Stone)
  for (let i = 0; i < 2; i++) {
    const [west, east] = strips[i]
    const x = start + sign * (i + 0.5) * pitch
    const industrial = s.district === 'sable'
    const lawn = s.district === 'lido'
    s.put(x, -3.25, (east - west) / 2, pitch, 6.5, east + west, 0x9c9688, Material.Stone)
    for (let side = -1; side <= 1; side += 2) {
      const width = side < 0 ? west : east
      const v = side * (width - 0.8)
      s.put(x, -1.8, v, pitch, 4, 1.7, 0xbdb7a9, Material.Stone)
      if (lawn || width < 33) {
        s.put(
          x,
          0.02,
          (side * (width + 17)) / 2,
          pitch - 1,
          0.16,
          width - 19,
          0x67744b,
          Material.Earth,
        )
      }
      if (width < 33) trees(s, x, side * 21, pitch - 12, 5)
      else if (lawn) court(s, x, side, width)
      else if (industrial) depot(s, x, side, width)
      else terminal(s, x, side, width)
    }
  }
  // Frontage streets branch off at datum, before the ramp begins.
  const mid = start + sign * pitch
  s.put(start + sign * 5, 0.08, 0, 8, 0.18, 28, road, Material.Road)
  for (let side = -1; side <= 1; side += 2) {
    s.put(mid, 0.05, side * 13, pitch * 2 - 3, 0.16, 7, road, Material.Road)
    const width = side < 0 ? strips[0][0] : strips[0][1]
    if (s.district === 'sable' && width > 50) siding(s, mid, side * (width - 7), pitch * 2 - 6)
  }
}

function viaduct(s: Approach, run: number, pitch: number): void {
  const a = 7 + pitch * 0.62
  const b = run - 32 - pitch * 0.62
  const spans = s.district === 'lido' ? 3 : 4
  const clear = s.district === 'lido' ? 44 : 58
  const grade = (b - a - clear) / 2
  const rise = grade * 0.065
  const bay = grade / spans
  const girder = s.district === 'sable' ? 0xa34e36 : 0x888f94
  s.put(a / 2, 0.08, 0, a, 0.18, 12, road, Material.Road)
  s.put((b + run) / 2, 0.08, 0, run - b, 0.18, 12, road, Material.Road)
  // The two toes sit on the fill. Hammerheads carry every change of span
  // in between, leaving a single clear fairway below the level crest.
  for (let i = 0; i <= 2 * spans; i++) {
    const centre = i === spans
    const start = a + i * bay + (i > spans ? clear - bay : 0)
    const y = (rise * Math.min(i, 2 * spans + 1 - i)) / spans
    const dx = centre ? clear : bay
    const dy = centre ? 0 : (i < spans ? rise : -rise) / spans
    if (i) {
      s.put(start, y / 2 - 4.4, 0, 3.8, y + 2.8, 7, 0xbcbab1)
      s.put(start, y - 2.45, 0, 5, 1.6, 13, trim)
    }
    const station = start + dx / 2
    const q = quatMul(s.rotation, axisAngle(v3(0, 0, 1), Math.atan2(dy, dx)))
    const length = Math.hypot(dx, dy)
    const x = s.x + s.cos * station
    const z = s.z + s.sin * station
    const h = y + dy / 2
    s.out.rotatedBox(x, h - 1, z, length + 0.28, 2, 15, q, 0xc5c2b6)
    s.out.rotatedBox(x, h + 0.08, z, length, 0.18, 12, q, road, Material.Road)
    for (let side = -1; side <= 1; side += 2) {
      const u = x - s.sin * side * 6.8
      const v = z + s.cos * side * 6.8
      s.out.rotatedBox(u, h + 0.48, v, length, 1.1, 1.1, q, trim)
      s.out.rotatedBox(u, h - 1.23, v, length, 1.25, 1.6, q, girder, Material.Metal)
    }
    if (s.lights) {
      const v = i % 2 ? -6.8 : 6.8
      s.put(station, h + 4, v, 0.55, 8, 0.55, steel, Material.Metal)
      s.put(station, h + 8, v, 1.7, 1.2, 2, amber, Material.Paint, Shape.Box, s.lights)
    }
  }
}

function avenueEnd([x, z, yaw, cols, rows]: Bank, column: number, rear: boolean) {
  const u = (column + 0.5 - cols / 2) * block
  const v = rear ? -boulevard - rows * depth : -boulevard / 2
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  return v3(x + u * c - v * s, 0, z + u * s + v * c)
}

export function causeway(
  options: SceneOptions,
  pages: Batch[],
  from: Bank,
  avenue: number,
  to: Bank,
  arrival: number,
): void {
  const a = avenueEnd(from, avenue, true)
  const b = avenueEnd(to, arrival, false)
  const yaw = Math.atan2(b.z - a.z, b.x - a.x)
  const run = Math.hypot(b.x - a.x, b.z - a.z)
  const plan = quays[options.district]
  const near = new Approach(options, a.x, a.z, yaw, 0, 7 + 2 * plan.pitch, 92, 160)
  const far = new Approach(options, a.x, a.z, yaw, run - 32 - 2 * plan.pitch, run, 68, 160)
  const bridge = new Approach(options, a.x, a.z, yaw, 0, run, 12, 96)
  landing(near, plan, 0, 1)
  landing(far, plan, run, -1)
  viaduct(bridge, run, plan.pitch)
  pages.push(near.out, far.out, bridge.out)
}

// Behind the harbour, rail sheds become process halls in short runs.
// One dust collector takes both lines through an elevated gallery.
function processHall(s: Shore, x: number, z: number, h: number, rise: number): void {
  const u = x - 32
  const top = h + 16 + (rise - 0.76) * 109
  const high = top + 7
  s.put(u, top / 2, z, 14, top, 16, 0x867968, Material.Metal)
  s.put(u, top, z, 16, 5, 19, 0xb4b7b1, Material.Facade)
  s.put(u, high - 3, z, 9, 7, 8, steel, Material.Metal)
  s.put(x + 29, h + 4, z, 10, 8, 15, 0x9a8770, Material.Metal)
  s.beam(u, high, z, x + 29, h + 6, z, 3.6, 0x9f9a91)
  if (rise > 0.94) {
    s.put(u - 9, high / 2 + 6, z, 4, high + 12, 4, 0xb2afa6, Material.Metal)
    s.put(u - 9, high + 8, z, 4.3, 5, 4.3, 0x984b36, Material.Paint)
    s.beacon(u - 9, high + 12, z)
  }
}

// Away from the high street, two shallow parcels become one deep lot
// between cross streets. Preserve the avenue through its middle; loading
// halls, apartment bars and old garden courts turn end-on to the sea.
function backStreet(s: Shore, x: number, z: number, rise: number): void {
  const r = s.random
  const works = s.district === 'sable'
  const crown = s.district === 'crown'
  const base = works ? 3 : crown ? 3 + 4 * rise : 3 + 3 * rise
  const finish = s.pick(stucco[s.district])
  for (let side = -1; side <= 1; side += 2) {
    const w = works ? 34 : 18 + 12 * r()
    const d = 42 + 20 * r()
    const h = STOREY * Math.floor(base + r() * (works ? 2 : 4))
    const u = x + side * (works ? 27 : 25 + 6 * r())
    const v = z + (r() - 0.5) * 10 + 4
    const wall = side < 0 || crown ? finish : s.pick(stucco[s.district])
    s.put(u, h / 2, v, w, h, d, wall, Material.Facade)
    if (works) {
      if (s.close) s.put(u, h + 1.8, v, 9, 3.6, d * 0.82, steel, Material.Metal)
      if (side > 0 && rise > 0.79) processHall(s, x, z, h, rise)
    } else if (crown) {
      // A few estates repeat a point block on opposite ends of a common
      // podium. Pairs turn in depth instead of making a continuous wall.
      if (rise > 0.84) {
        const extra = (side > 0 ? 6 : 3) + Math.floor((rise - 0.84) * 42)
        const top = h + extra * STOREY
        const end = v + side * (d / 2 - 13)
        s.put(u, (top + h) / 2, end, w * 0.77, top - h, 22, 0x778489, Material.Facade)
        s.put(u + side * 5, top + 2, end, 6, 4, 17, 0xbcb7ae)
        if (s.close) s.put(u, h, v, w + 1, 2.6, d + 1, 0x484d50, Material.Metal)
      } else if (s.close) s.put(u + side * 5, h + 2, v + 8, 8, 4, 17, steel)
    } else {
      if (rise > 0.88) {
        const end = v - side * (d / 2 - 12)
        s.put(u, h + 8.5, end, w * 0.84, 17, 20, wall, Material.Facade)
        s.put(u, h + 17, end, w * 0.84 + 2, 1.8, 22, trim)
      }
      if (s.close && side < 0)
        s.put(u, 4, v + d / 2, w, 12, 10, s.pick(leaf), Material.Leaf, Shape.Mesh)
    }
  }
}

// A low belt at the waterline catches light in front of the unshadowed
// outer town. Stay inside one frontage and leave the fairways open.
function outerQuay(s: Shore, x: number, tide: number): void {
  const end = 14 + 26 * tide
  if (s.district === 'sable') {
    s.put(x, -2.3, end / 2, 92, 4.6, end, 0x878072, Material.Stone)
    s.put(x - 9, 5, end / 2, 63, 10, end - 5, 0x8b785f, Material.Facade)
    s.put(x - 9, 10, end / 2, 65, 1.8, end - 3, steel, Material.Roof)
    s.put(x + 33, 4, end / 2, 12, 8, end - 5, 0x834438, Material.Paint)
  } else if (s.district === 'crown') {
    s.put(x, -3, end / 2, 92, 6, end, 0x756e62, Material.Stone)
    s.put(x + 11, 3.7, end / 2, 55, 7.4, end - 6, 0x34525a, Material.Facade)
    s.put(x + 11, 7.5, end / 2, 58, 2.4, end - 4, 0x658780, Material.Roof)
    s.put(x - 28, 4.4, 8, 29, 14, 16, 0x415641, Material.Leaf, Shape.Mesh)
  } else {
    s.put(x, -1.1, end * 0.42, 100, 9, end * 1.13, 0xa39872, Material.Sand, Shape.Mesh)
    s.put(x + 12, 3.4, end * 0.38, 54, 16, end * 0.64, 0x42563b, Material.Leaf, Shape.Mesh)
    s.put(x - 21, 5, end * 0.27, 35, 22, end * 0.65, 0x596645, Material.Leaf, Shape.Mesh)
  }
}

// A single large site opposite the smaller properties along the avenue.
// The open half is as important as the tower: at oblique angles it reveals
// the full depth of the terraces, instead of four almost coincident roofs.
function junction(s: Shore, x: number, z: number, floors: number, side: number): void {
  const u = x + side * 28
  const v = x - side * 28
  const levels = s.flightLimit(u, z, floors)
  if (s.district === 'lido') resort(s, u, z, levels, side)
  else financialCourt(s, u, z, levels, side)
  const wing = Math.round(levels * (s.district === 'lido' ? 0.24 : 0.46)) * STOREY
  s.put(v, wing / 2, z - 17, 31, wing, 29, s.pick(stucco[s.district]), Material.Facade)
  s.put(v, wing, z - 17, 32, 2, 30, steel, Material.Roof)
  if (s.close) trees(s, v, z + 19, 27, 3)
}

export function suburb(options: SceneOptions, bank: Bank, arrival = -1): Batch {
  const [, , , cols, rows, peak, position, gap] = bank
  const s = new Shore(options, bank)
  // Row decisions have their own stream. A new balcony or a different
  // dock layout must not change the leases along the commercial spine.
  const r = rng(options.seed, (s.x * 7919 + s.z * 3571) ^ 0x6c6f7473)
  const back = rows * depth + boulevard
  // One continuous reclaimed surface on each side of the cut. The more
  // distant road grids filter out to a few pixels, so keep just their
  // waterfront boulevard and the silhouette of the blocks there.
  const phase = s.random() * Math.PI * 2
  // Towers follow an inland avenue, with a second, lower commercial
  // junction a few blocks along it. Change both the depth of the avenue
  // and the length of its high-rise frontage from one bank to the next.
  const focus = cols * block * (position - 0.5)
  const setback = boulevard + rows * depth * (0.54 + 0.23 * Math.cos(phase))
  const pitch = 0.32 * Math.sin(phase)
  // Snap the highest intersection to one of the four building pads.
  // Choose before jitter so two adjacent lots can never both claim it.
  const summit = Math.floor(2 * cols * position)
  const summitRow = Math.floor((2 * (setback - boulevard)) / depth)
  const civic = arrival >= 0 || (s.district === 'sable' && !s.close && peak < 36)
  const span = s.inner ? 220 : 340 + 130 * Math.sin(phase)
  const branch = (position < 0.5 ? 1 : -1) * Math.min(cols * block * 0.39, span + 95)
  const cut = gap ?? cols
  for (let side = 0; side < (gap ? 2 : 1); side++) {
    const a = side ? cut + 3 : 0
    const b = side ? cols : cut
    const center = ((a + b - cols) * block) / 2
    const width = (b - a) * block
    s.put(center, -5, -back / 2, width, 10, back, s.inner ? 0x777768 : 0x8a8880, Material.Stone)
    s.put(center, 0.06, -20, width, 0.16, 28, road, Material.Road)
    if (!s.inner) {
      // Open the coping at the skew crossing, not along the whole block.
      if (arrival >= a && arrival < b) {
        const left = (arrival - a + 0.5) * block - 14
        const right = width - left - 28
        s.put(center - (width - left) / 2, 0.14, -1, left, 0.42, 2, 0xcac3af)
        s.put(center + (width - right) / 2, 0.14, -1, right, 0.42, 2, 0xcac3af)
      } else s.put(center, 0.14, -1, width, 0.42, 2, 0xcac3af)
    }
    if (!s.close) continue
    for (let j = 1; j <= rows; j++)
      s.put(center, 0.05, -boulevard - depth * j + 4, width, 0.14, 8, road, Material.Road)
    if (!s.inner || rows === 1) continue
    // Wooded shoulders down the return walls, not sheer rectangular
    // platform ends. Leave the full clear width under the arch.
    for (let sign = -1; sign <= 1; sign += 2) {
      if ((sign < 0 && a > 0) || (sign > 0 && b < cols)) continue
      const edge = center + sign * (width / 2)
      // Scallop the returns in three unequal lobes. Keep the boulevard
      // clear for the causeways and root each stand inside its own lobe.
      for (let j = 0; j < 3; j++) {
        const z = -boulevard - ((j + 0.5) * (back - boulevard)) / 3
        const w = 17 + 22 * s.random()
        const d = (back - boulevard) * (j === 1 ? 0.47 : 1 / 3)
        s.put(edge, -1.15, z, 2 * w, 4.1, d, 0x82795d, Material.Earth, Shape.Mesh)
        for (let k = 0; k < 4; k++) {
          const u = edge + sign * w * (0.12 + 0.35 * s.random())
          const h = 7 + 12 * s.random()
          s.put(
            u,
            h * 0.23,
            z + (k - 1.5) * d * 0.17,
            24,
            h,
            40,
            s.pick(leaf),
            Material.Leaf,
            Shape.Mesh,
          )
        }
      }
    }
  }
  // Reserve the first uninterrupted double berth on each inner working
  // shore. A cut or a road landing cannot take either half of the ship.
  const works = s.district === 'sable'
  let berth = -2
  for (let i = 0; i < cols; i++) {
    if (gap && i >= gap && i < gap + 3) continue
    const x = (i + 0.5 - cols / 2) * block
    const tide = Math.sin(i * 1.18 + phase)
    const crane = works && tide > 0.36
    if (s.close) {
      s.put(x, 0.06, -(back + 34) / 2, i % 4 ? 10 : 16, 0.16, back - 34, road, Material.Road)
      if (rows === 1) strand(s, x)
      else if (i !== arrival) {
        if (
          crane &&
          s.inner &&
          berth < 0 &&
          i + 1 < cols &&
          i + 1 !== gap &&
          i + 1 !== arrival &&
          Math.sin((i + 1) * 1.18 + phase) > 0.36
        ) {
          berth = i
          coaster(s, x + block / 2)
        }
        pier(s, x, crane, crane ? Math.cos(i * 1.18 + phase) : tide, i === berth || i === berth + 1)
      }
    } else if (i !== arrival && tide > 0.21) outerQuay(s, x, tide)
    if (s.lights) {
      const lamps = s.inner ? 4 : s.close ? 3 : 2
      for (let j = 0; j < lamps; j++) {
        const u = x + block * ((j + 0.5) / lamps - 0.5)
        if (i === arrival && Math.abs(u - x) < 14) continue
        s.put(u, 3.8, -5, 0.5, 7.6, 0.5, steel, Material.Metal)
        s.put(u, 7.8, -5, 1.6, 1, 1.6, amber, Material.Paint, Shape.Box, s.lights)
      }
    }
  }

  const direction = Math.sign(branch)
  const centreRow = Math.floor(summitRow / 2)
  const centreCol = Math.floor(summit / 2)
  const nextRow = Math.min(rows - 1, Math.max(0, centreRow + Math.sign(pitch * direction)))
  const nextStation = s.inner || pitch < 0 ? 2 : 3
  for (let i = 0; i < cols; i++) {
    if (gap && i >= gap && i < gap + 3) continue
    const x = (i + 0.5 - cols / 2) * block
    const tide = Math.sin(i * 1.18 + phase)
    const low = s.inner && r() < 0.58
    const station = (i - centreCol) * direction
    for (let j = 0; j < rows; j++) {
      const z = -boulevard - depth * (j + 0.5)
      const density = 0.5 + 0.5 * Math.sin(phase + i * 0.76 - j * 0.57)
      const alongStreet = x - focus
      const acrossStreet = z + setback + pitch * alongStreet
      // New construction follows the higher side of the avenue. Some
      // banks have one hotel at the crossing, others a second centre two
      // or three streets away. Keep civic and landing parcels intact.
      if (!works && rows > 1 && i !== arrival) {
        const hotel = s.district === 'lido'
        const head = station === 0 && j === centreRow && !civic
        const next = station === nextStation && j === nextRow
        if ((head && (hotel ? s.close || pitch > 0 : !s.close)) || (next && peak >= 19)) {
          const floors = head ? peak : Math.round(peak * (hotel ? 0.65 + 0.21 * density : 0.81))
          junction(s, x, z, floors, head ? direction : -direction)
          continue
        }
      }
      if (rows > 1 && j === 0 && i !== arrival && j !== centreRow) {
        // Transit sheds behind working cranes; the other wharves keep
        // their grain silos and tank farms. In Lido it is garden streets
        // that open a view onto the long return walls of the hotels.
        if (works && s.close && tide > 0.36) {
          backStreet(s, x, z, density * 0.7)
          continue
        }
        if (s.district === 'lido' && (tide > 0.22 || station < -1)) {
          backStreet(s, x, z, density * 0.53)
          if (s.close) trees(s, x + 28, z + 36, 26, 3)
          continue
        }
        // At Crown the T-shaped landings face a low customs hall across
        // the promenade. Keep its neighbouring parade ground open to the
        // water, so the towers behind don't all disappear into one wall.
        if (s.district === 'crown' && s.close && tide < (s.inner ? -0.65 : -0.83)) {
          const u = x + direction * 28
          s.put(u, 6, z + 3, 33, 12, 60, 0x426066, Material.Facade)
          s.put(u, 12, z + 3, 35, 2.4, 63, 0x658780, Material.Roof)
          s.put(u, 15, z + 3, 12, 4, 50, trim)
          s.put(x - direction * 28, 0.1, z, 36, 0.3, 71, 0x495c45, Material.Earth)
          trees(s, x - direction * 28, z - 26, 31, 3)
          continue
        }
      }
      if (
        !s.inner &&
        j > 0 &&
        (Math.abs(alongStreet) > span * 0.75 || Math.abs(acrossStreet) > 153) &&
        (Math.abs(alongStreet - branch) > 146 || Math.abs(acrossStreet - 75) > 126)
      ) {
        backStreet(s, x, z, density)
        continue
      }
      for (let k = 0; k < 4; k++) {
        // Set back the two corners facing the landing. Keep the junction
        // clear of the mill batteries, overhangs and mature street trees.
        if (i === arrival && j === 0 && k < 2) {
          tenement(s, x + (k ? 31 : -31), z + 15, 24, 21, 4, true)
          continue
        }
        const offset = i % 4 ? 25.5 + r() * 3 : 28 + r()
        const u = x + (k % 2 ? offset : -offset)
        const v = z + (k < 2 ? 20 + 5 * (density - 0.5) : -17) + (r() - 0.5) * 4
        const front = s.close && j === 0 && k < 2
        if (front && works && k === 0 && tide <= 0.36) {
          if (tide < -0.74) tankFarm(s, u, v)
          else mill(s, u, v, tide < -0.18)
          continue
        }
        // A few lots tower over a broken line of offices rather than
        // every block climbing the same conical envelope to the centre.
        const dx = u - focus
        const dz = v + setback + pitch * dx
        const main = (1 - Math.min(1, Math.abs(dx) / span)) * (1 - Math.abs(dz) / 183)
        const spur = 0.64 * (1 - Math.max(Math.abs(dx - branch) / 153, Math.abs(dz - 75) / 139))
        const along = 2 * i + (k % 2) - summit
        const axis = 2 * j + Math.floor(k / 2) === summitRow
        const primary = along === 0 && axis
        const base = 2 + Math.floor((low ? 1 : s.close ? 4 : 5) * density + r() * 4)
        const corner = Math.abs(dx) < 38 && Math.abs(dz) < 36
        // Demand continues along the diagonal interchange, not just in
        // the single nearest lot. Keep the other side of the street low.
        const lease = r()
        const ribbon = Math.abs(dz) < 67 && dx * branch > 0 && !s.inner
        const lift = corner
          ? 0.82 + 0.18 * lease
          : axis && ribbon && s.district === 'crown' && Math.abs(along) === 2
            ? 0.71 + 0.13 * lease
            : Math.max(main, spur) * (ribbon ? 0.69 + 0.35 * lease : 0.28 + 0.75 * lease)
        const height = s.flightLimit(u, v, primary ? peak : Math.max(base, Math.round(peak * lift)))
        const w = (low && height < 6 ? 16 : 22) + 13 * r()
        const d = 18 + 11 * r()
        if (height > 12) {
          // A low side street next to the summit, a longer high shoulder
          // on the other side. Preserve the flight envelope above the port.
          const step = along * direction
          const shoulder = primary ? 1 : (step <= 0 ? 0.53 : 0.8) + 0.19 * density
          tower(s, u, v, w, d, height, civic && primary ? peak : 0, shoulder, primary)
        } else tenement(s, u, v, w, d, height, front)
        if (front || (s.close && k === 0)) {
          const canopy = (s.inner ? 8 : 6) + r() * (low ? 10 : 6)
          s.put(
            u + (r() - 0.5) * 16,
            canopy * 0.34,
            v + d / 2 + 2,
            8 + r() * 13,
            canopy,
            s.inner ? 9 : 5.4,
            s.pick(leaf),
            Material.Leaf,
            Shape.Mesh,
          )
        }
      }
    }
  }
  if (gap) flyover(s, (gap + 1.5 - cols / 2) * block)
  if (rows === 1) {
    const half = (cols * block) / 2
    expressway(s, half)
    headland(s, half, -1)
    headland(s, half, 1)
  }
  return s.out
}
