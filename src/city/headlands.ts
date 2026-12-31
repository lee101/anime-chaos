import { axisAngle, quatMul, rng, v3, yawQuat } from '../core/math'
import { Batch, IndexedMesh, Material, Shape } from '../core/scene'
import { STOREY } from '../core/world'
import type { District } from '../core/world'
import { districtLimit } from './plan'
import type { Plan } from './plan'
import { causeway, suburb } from './suburbs'
import type { Bank } from './suburbs'

// Fronts in metres, +local Z seaward. Fit the two turns around Lido's
// nine-block west quay: the junctions are 60 m beyond each playable corner.
// Project the diagonal road end (half island + 150 m grade, 20 m inland)
// onto both axes, then put the receiving promenade 20 m ahead of the road.
const quarter = Math.PI / 4
const corner = districtLimit + 60 + (200 + 150 - 20) * Math.SQRT1_2
function turn(half: number) {
  return {
    station: corner - (half + 150 - 20) * Math.SQRT1_2,
    front: corner + (half + 150 + 20) * Math.SQRT1_2 - 20,
  }
}
const hotels = turn(200)
const works = turn(150)
const ferry = turn(250)
// Zero-based avenues include the missing columns at the shipping cuts.
// The reserved alignment starts at the REAR cross street, never on the
// playable side of the promenade. The receiving frontage belongs to it.
type Crossing = { from: Bank; avenue: number; to: Bank; landing: number }
const north: Record<District, Crossing> = {
  lido: {
    from: [350 - hotels.station, -hotels.front, 0, 7, 4, 21, 0.22],
    avenue: 4,
    to: [70, -1580, -0.05, 18, 6, 49, 0.23, 11],
    landing: 8,
  },
  sable: {
    from: [550 - works.station, -works.front, 0, 11, 4, 19, 0.31, 5],
    avenue: 3,
    to: [-108, -1682, -0.14, 17, 6, 51, 0.61],
    landing: 8,
  },
  crown: {
    from: [750 - ferry.station, -ferry.front, 0, 15, 4, 21, 0.61, 3],
    avenue: 6,
    to: [90, -1715, -0.22, 14, 6, 58, 0.57],
    landing: 8,
  },
}
const bluff: Bank = [815, -650, quarter, 6, 4, 19, 0.64]
const banks: Record<District, Bank[]> = {
  lido: [
    // Hotel boulevard turns twice, out over the inlets behind the two
    // garden islands, then ends at the south-facing yacht basin.
    north.lido.from,
    [-corner, -corner, -quarter, 4, 1, 21, 0.31],
    [-hotels.front, 0, -2 * quarter, 9, 3, 17, 0.71],
    [-corner, corner, -3 * quarter, 4, 1, 10, 0.78],
    [300 - hotels.station, hotels.front, Math.PI, 6, 3, 17, 0.66],
    // The inner arm turns towards the yacht basin but stops short of the
    // eastern point. Keep the pass between them and the ocean to the SE.
    bluff,
    [-1360, -1140, -0.51, 11, 5, 41, 0.66],
    north.lido.to,
    // A long, low frontage behind the oblique inlet. The taller office
    // shore beyond the pass is farther back and turns towards the open sea.
    [1330, -1400, 0.86, 10, 4, 28, 0.32],
    [690, -2700, 0.18, 24, 5, 57, 0.43],
    [-1580, -2630, -0.31, 18, 4, 37, 0.56],
    [-1990, -30, -1.31, 19, 5, 53, 0.61],
    [-1130, 858, -2.18, 12, 5, 21, 0.66],
    [-1550, 2130, -2.6, 19, 5, 42, 0.46, 10],
    [-245, 1400, 3.07, 9, 4, 29, 0.3],
    [945, 240, 2 * quarter, 7, 4, 21, 0.22],
    [2240, -125, 1.27, 18, 5, 54, 0.6],
  ],
  sable: [
    // The yards wrap around to port. Keep the sun lane east of the
    // breakwater clear, with the tall town behind the low rail cut.
    north.sable.from,
    [-corner, -corner, -quarter, 3, 1, 13, 0.21],
    [-works.front, 450 - works.station, -2 * quarter, 9, 4, 13, 0.24],
    north.sable.to,
    [2250, -1390, 0.78, 11, 4, 47, 0.46],
    [1070, -352, 1.35, 9, 4, 20, 0.32],
    [2640, 96, 1.66, 18, 5, 55, 0.51],
    [1220, 920, 2.28, 10, 4, 28, 0.37],
    [60, 932, 3.05, 13, 5, 24, 0.66, 6],
    [-600, 2320, -2.98, 22, 6, 48, 0.64],
    [-1370, 1110, -2.1, 13, 5, 35, 0.44],
    [-2380, 120, -1.65, 17, 5, 44, 0.38],
    [-1680, -1240, -0.84, 13, 5, 29, 0.34],
    [-980, -2720, -0.23, 20, 4, 53, 0.29],
  ],
  crown: [
    // The ferry coast runs low beneath the moon. The banking towers
    // step back behind it across the floodlit arch.
    north.crown.from,
    [-corner, -corner, -quarter, 5, 1, 18, 0.26],
    [-ferry.front, 250 - ferry.station, -2 * quarter, 5, 4, 14, 0.25],
    [938, 44, 1.55, 8, 4, 16, 0.27],
    [1240, 1140, 2.29, 12, 5, 33, 0.29],
    [2150, 230, 1.68, 18, 6, 52, 0.73],
    [1540, -1870, 0.44, 14, 5, 36, 0.67],
    north.crown.to,
    [480, -2850, -0.1, 25, 5, 49, 0.64],
    [-2140, -800, -1.06, 17, 5, 48, 0.42],
    [-1340, 925, -2.26, 16, 5, 44, 0.26, 8],
    [-130, 940, 3.08, 8, 4, 22, 0.58],
    [600, 2330, 2.94, 22, 5, 55, 0.39],
  ],
}

// Circle bound including the light: distance from centre to play minus
// half the patch diagonal. Tightest is Sable east: 522 - hypot(137,33)
// > 381 m. Lido's inlet stays north of z=-860 including the end drums;
// the three river crossings start beyond z=-1280 and run farther north.
type Key = [x: number, z: number, yaw: number, width: number, depth: number]
const keys: Record<District, Key[]> = {
  lido: [
    [364, -1004, -0.72, 171, 68],
    [-961, -928, -quarter, 287, 91],
    [1230, -968, 0.88, 326, 78],
  ],
  sable: [
    [829, -1000, -1.36, 259, 72],
    [-725, 815, -0.48, 198, 96],
    [912, 309, 1.1, 274, 66],
  ],
  crown: [
    [-660, -1065, -1.05, 208, 87],
    [392, 947, -0.42, 294, 72],
    [-900, 350, -1.3, 207, 89],
  ],
}

// Carry the north road over the final inlet to the oblique hotel bluff.
// Use the ends of the 100 m blocks, 20 m behind each promenade. The next
// channel, south of the bluff, is for deep-draught ships and stays open.
function inlet(): Batch {
  function end([x, z, yaw, cols]: Bank, side: number) {
    const u = side * cols * 50
    return v3(
      x + u * Math.cos(yaw) + 20 * Math.sin(yaw),
      0,
      z + u * Math.sin(yaw) - 20 * Math.cos(yaw),
    )
  }
  const a = end(north.lido.from, 1)
  const b = end(bluff, -1)
  const dx = b.x - a.x,
    dz = b.z - a.z
  const run = Math.hypot(dx, dz)
  const heading = yawQuat(Math.atan2(dz, dx))
  const out = new Batch(32)
  // Include the full boxes of the two 28 m end drums, not just their radii.
  out.bounds = { center: v3(a.x + dx / 2, 0, a.z + dz / 2), radius: run / 2 + 21 }
  const stone = 0xbdb7a9
  const levels = [0, 3, 5.5, 7, 7, 5.5, 3, 0]
  const spans = levels.length - 1
  for (const p of [a, b]) {
    out.shape(Shape.Cylinder, p.x, -3, p.z, 28, 6, 28, stone, Material.Stone)
    out.shape(Shape.Cylinder, p.x, 0.09, p.z, 26, 0.2, 26, 0x4d5154, Material.Road)
    // The first bent on either shore stands on a low stone training wall.
    const t = (p === a ? 1 : -1) / (2 * spans)
    out.rotatedBox(p.x + dx * t, -3.3, p.z + dz * t, run / spans + 6, 6.4, 24, heading, stone)
  }
  for (let i = 0; i < spans; i++) {
    const y = levels[i],
      rise = levels[i + 1] - y
    const x = a.x + (dx * i) / spans,
      z = a.z + (dz * i) / spans
    if (i) {
      out.rotatedBox(x, y / 2 - 5, z, 3.8, y + 5, 8, heading, stone)
      out.rotatedBox(x, y - 2.8, z, 5, 1.8, 16, heading, stone)
    }
    const q = quatMul(heading, axisAngle(v3(0, 0, 1), Math.atan2(rise, run / spans)))
    const length = Math.hypot(run / spans, rise)
    const u = x + dx / (2 * spans),
      v = z + dz / (2 * spans),
      h = y + rise / 2
    out.rotatedBox(u, h - 1, v, length + 0.3, 2.4, 17, q, stone)
    out.rotatedBox(u, h + 0.2, v, length, 0.25, 15, q, 0x4d5154, Material.Road)
  }
  return out
}

// Bearing, angular breadth, distance to the foothills, relief. Long backing
// ranges rather than a ring of identically spaced islands.
type Spur = [x: number, z: number, yaw: number, width: number, height: number, depth: number]
type Range = [number, number, number, number, Spur?]
const ranges: Record<District, Range[]> = {
  lido: [
    [-1.66, 1.48, 3470, 155],
    [-0.28, 1.02, 4010, 215, [1720, -2200, 0.65, 1230, 109, 735]],
    [0.95, 0.92, 3640, 125],
    [-2.72, 0.58, 4170, 172],
  ],
  sable: [
    [-1.27, 1.32, 3600, 330],
    [-0.12, 0.93, 4190, 229, [1170, -2360, 0.34, 1420, 175, 910]],
    [1.69, 1.25, 3670, 266],
    [-2.84, 1.29, 3860, 173],
  ],
  crown: [
    [-1.16, 0.92, 3700, 242, [-1260, -2450, -0.49, 1650, 364, 890]],
    [0.36, 1.14, 3940, 372],
    [1.62, 0.84, 3490, 206],
    [2.93, 1.52, 3970, 302],
  ],
}

// The same folded bedrock runs out under the keys. Crown has steep ribs
// and hanging valleys, Sable a long tilted scarp, Lido a low double shelf.
// Bend the drainage lines on the flanks, not just the ridge silhouette.
const nx = 40
const nz = 16
const stride = nx + 1
function divide(x: number): number {
  return 0.074 * Math.sin(11 * x) + 0.034 * Math.sin(27 * x)
}

function ridge(district: District): IndexedMesh {
  const mesh = new IndexedMesh(stride * (nz + 1), nx * nz * 6)
  const rock = district === 'crown' ? 1 : district === 'sable' ? 0.72 : 0.4
  const tilt = district === 'sable' ? -0.27 : 0.12
  for (let row = 0; row <= nz; row++) {
    const z = row / nz - 0.5
    for (let col = 0; col <= nx; col++) {
      const x = col / nx - 0.5
      const run = z - divide(x)
      const seam = x + 0.24 * run + 0.051 * Math.sin(8 * run + 6 * x)
      const ravine = Math.abs(Math.sin(16 * seam - 0.9) + 0.35 * Math.cos(41 * seam))
      const ribs = 0.104 * ravine + 0.027 * Math.sin(83 * seam + 5 * z)
      const spine = 0.29 + tilt * x + 0.058 * Math.sin(17 * x) - 1.88 * x * x
      const flank = Math.abs(run) * (0.48 + 0.39 * rock) + (run < 0 ? 2.6 : 1.38) * run * run
      const y = spine + rock * (ribs - 0.04) - flank
      // Drop every rim below the sea even on the highest, longest slope.
      const beach = 2.4 * (0.46 - Math.max(Math.abs(x), Math.abs(z)))
      const i = mesh.vertex(x, Math.max(-0.22, Math.min(beach, y)), z, 0, 1, 0, x, z)
      if (row && col) mesh.quad(i - stride - 1, i - 1, i, i - stride)
    }
  }
  const data = mesh.data
  for (let i = 0; i < mesh.count; i++) {
    const col = i % stride,
      row = Math.floor(i / stride)
    const j = i * mesh.stride + 1
    const a = mesh.stride,
      b = a * stride
    const dx = ((data[col ? j - a : j] - data[col < nx ? j + a : j]) * nx) / 2
    const dz = ((data[row ? j - b : j] - data[row < nz ? j + b : j]) * nz) / 2
    const len = Math.hypot(dx, 1, dz)
    data[j + 2] = dx / len
    data[j + 3] = 1 / len
    data[j + 4] = dz / len
  }
  return mesh
}

const hillsideWalls = [0x647676, 0x837d72, 0x526973, 0x928d80, 0x6d7069]

// The ridge splits each cell NW–SE. Inset a terrace by the same fraction
// on both axes: its diagonal still follows that edge, so the extrema over
// the entire footprint occur at its four corners. Their heights are the
// original four scaled about the diagonal's midpoint.
function hillside(out: Batch, mesh: IndexedMesh, p: Plan, [x, z, yaw, w, h, d]: Spur): void {
  const { district, light, seed } = p.options
  const r = rng(seed, 0x68696c6c)
  const q = yawQuat(yaw)
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  const dense = district === 'crown'
  const glow = light === 'night' ? 1.7 : light === 'sunset' ? 0.63 : 0
  out.shape(Shape.Mesh, x, -3, z, w, h, d, dense ? 0x354c44 : 0x526049, Material.Leaf, q)
  const dx = w / nx,
    dz = d / nz
  const step = mesh.stride,
    line = step * stride
  for (let col = 3; col < nx - 3; col++) {
    const u = (col + 0.5 - nx / 2) * dx
    for (let row = nz / 2; row < nz - 1; row++) {
      const i = row * line + col * step + 1
      const nw = mesh.data[i],
        se = mesh.data[i + line + step]
      const level = (nw + se) / 2
      const base = h * level - 3
      if (base < 1) continue
      const v = (row + 0.5 - nz / 2) * dz
      const a = x + u * c - v * s,
        b = z + u * s + v * c
      if (level > 0.25) {
        if (r() < 0.38)
          out.shape(Shape.Rock, a, base - 3, b, dx, 19 + 12 * r(), dz * 0.8, 0x394d3c, Material.Leaf, q)
        continue
      }
      const spur = Math.sin(col * 0.48 + row * 0.35) + 0.47 * Math.cos(col * 0.93)
      if (level > 0.2 + 0.035 * spur || spur + 0.3 * r() < (dense ? -0.44 : -0.04)) continue
      const ne = mesh.data[i + step],
        sw = mesh.data[i + line]
      const high = h * (Math.max(nw, ne, sw, se) - level)
      const low = h * (Math.min(nw, ne, sw, se) - level)
      const relief = high - low
      // Leave steep gullies wooded. Limit grade change under a bench
      // to 20 m and start the occupied floors above its uphill corner.
      if (relief > 60) continue
      const scale = Math.min(0.56 + 0.17 * r(), 20 / Math.max(1, relief))
      const width = dx * scale,
        depth = dz * scale
      const toe = base + low * scale - 0.6
      const deck = Math.ceil((base + high * scale + 0.3) / STOREY) * STOREY
      const estate = dense && deck < 52 && spur > 0.2
      const floors = (estate ? 6 : 2) + Math.floor(r() * (estate ? 7 : 4))
      const top = deck + floors * STOREY
      const wall = dense
        ? hillsideWalls[Math.floor(r() * hillsideWalls.length)]
        : r() > 0.4 ? 0xbcb09d : 0x927f71
      // On Crown the podium is a dark stone bench, not windows running
      // into the cliff. Step back from its seaward edge to leave a walk.
      let bottom = toe,
        span = width,
        run = depth
      if (dense) {
        out.rotatedBox(a, (deck + toe) / 2, b, width, deck - toe, depth, q, 0x5d6861, Material.Stone)
        bottom = deck
        span *= estate ? 0.76 : 0.9
        run *= estate ? 0.68 : 0.51
      }
      const setback = (depth - run) * 0.34
      const cx = a + s * setback,
        cz = b - c * setback
      out.rotatedBox(cx, (top + bottom) / 2, cz, span, top - bottom, run, q, wall, Material.Facade)
      // A second, lower frontage on the deeper benches. Return along
      // one side only, leaving the other half open to the shore.
      if (dense && depth > 24 && floors >= 3) {
        const lower = Math.floor(floors * 0.57) * STOREY
        const end = (spur < 0 ? -1 : 1) * span * 0.18
        const length = (depth - run) * 0.64
        const front = (run + length) / 2
        out.rotatedBox(
          cx + c * end - s * front, deck + lower / 2, cz + s * end + c * front,
          span * 0.64, lower, length, q, estate ? 0x887868 : 0x526561, Material.Facade,
        )
      }
      if (r() < 0.46 && glow)
        out.rotatedBox(cx, top - 3, cz, span + 0.5, 1.8, run + 0.5, q, 0xffc889, Material.Paint, glow)
    }
  }
}

// The light is serviced from a short sheltered quay. Keep the entire
// apron, including the sloping armour below the coping, inside the key.
function lightLanding(out: Batch, [x, z, yaw, w, d]: Key, district: District): void {
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  const q = yawQuat(yaw)
  const stone = district === 'sable' ? 0x756e61 : 0x938e7d
  const u = w * 0.31
  const end = d * 0.29
  const width = w * 0.22
  const centre = x + c * u,
    north = z + s * u
  const bx = centre - s * end,
    bz = north + c * end
  out.rotatedBox(
    centre - (s * end) / 2,
    -2,
    north + (c * end) / 2,
    13,
    6,
    end,
    q,
    stone,
    Material.Stone,
  )
  out.rotatedBox(bx, -2.6, bz, width, 6.6, 9, q, stone, Material.Stone)
  out.rotatedBox(bx, 0.89, bz, width + 1, 0.45, 9.6, q, 0xcbc5b3)
  // Broad masonry steps from the access walk to the 3.5 m plinth.
  for (let i = 0; i < 5; i++) {
    const v = 12.5 - i * 1.25
    const h = (i + 1) * 0.5
    out.rotatedBox(centre - s * v, 1 + h / 2, north + c * v, 5, h, 1.25, q, 0xc5bbaa)
  }
  for (let side = -1; side <= 1; side += 2) {
    const a = side * width * 0.38
    out.rotatedBox(
      bx + c * a - s * 4.5,
      -0.9,
      bz + s * a + c * 4.5,
      2,
      5,
      1.6,
      q,
      0x3a3731,
      Material.Wood,
    )
    out.shape(
      Shape.Rock,
      bx + c * (a * 1.22) + s * 3,
      -2.3,
      bz + s * (a * 1.22) - c * 3,
      13,
      5,
      17,
      0x58584f,
      Material.Stone,
      q,
    )
  }
}

function sound(p: Plan, batches: Batch[]): void {
  const district = p.options.district
  const mesh = ridge(district)
  const r = rng(p.options.seed, 0x68656164)
  // Keep each islet entirely within its own charted patch. No repeated sea
  // geometry: these shore profiles meet the same water as the active port.
  const islets = keys[district]
  for (let index = 0; index < islets.length; index++) {
    const [x, z, yaw, w, d] = islets[index]
    const out = new Batch(index ? 30 : 48, mesh)
    out.bounds = { center: v3(x, 8, z), radius: Math.hypot(w / 2, d / 2, 25) }
    const q = yawQuat(yaw),
      c = Math.cos(yaw),
      s = Math.sin(yaw)
    // Leave a strand on the sheltered side of each spit. The lower sand
    // crest carries two separate drifts of scrub, not a continuous hedge.
    const lee = (index % 2 ? -1 : 1) * d * 0.08
    // Narrow dry berm over a darker wave-cut bench. The latter breaks
    // surface at the projecting shoulders rather than encircling the key.
    out.shape(Shape.Mesh, x, -1.98, z, w, 5.2, d, 0x56594e, Material.Stone, q)
    out.shape(
      Shape.Mesh,
      x,
      -2.26,
      z,
      w * 0.92,
      13,
      d * 0.82,
      district === 'lido' ? 0xb6ab8a : 0x827c68,
      Material.Sand,
      q,
    )
    out.shape(
      Shape.Mesh,
      x + s * lee,
      -1.7,
      z - c * lee,
      w * 0.9,
      23,
      d * 0.68,
      0x526042,
      Material.Leaf,
      q,
    )
    // Follow the divide of the narrower turf mesh; on Sable the
    // eastern scarp drops away before the end of the stone bench.
    const east = district === 'sable' ? 0.025 : 0.09
    for (let i = 0; i < 26; i++) {
      const t = r() - 0.5
      const u = w * ((i < 16 ? east : -0.19) + t * (i < 16 ? 0.3 : 0.2))
      const v = d * 0.68 * (divide(u / (w * 0.9)) + (r() - 0.5) * 0.13) - lee
      const h = (7 + 12 * r()) * (1 - 1.9 * t * t)
      out.shape(
        Shape.Rock,
        x + c * u - s * v,
        h * 0.29 - 1.1,
        z + s * u + c * v,
        10 + r() * 16,
        h,
        9 + r() * 9,
        i % 3 ? 0x394d3c : 0x5a6646,
        Material.Leaf,
        q,
      )
    }
    batches.push(out)
    // Only the entrance key carries a sector light. The outlying rocks
    // remain undeveloped and low against the flank silhouettes.
    if (index !== 0) continue
    lightLanding(out, islets[index], district)
    const u = w * 0.31,
      bx = x + c * u,
      bz = z + s * u
    out.shape(Shape.Cylinder, bx, -1, bz, 17, 9, 16, 0x99968a, Material.Stone)
    out.shape(Shape.Cylinder, bx, 11, bz, 5.4, 15, 5.4, 0xe6dfcd)
    out.shape(Shape.Cylinder, bx, 14, bz, 5.6, 3.5, 5.6, 0x9e3e30, Material.Paint)
    out.shape(Shape.Cylinder, bx, 18.8, bz, 7.1, 1, 7.1, 0x474b4d, Material.Metal)
    out.shape(Shape.Cylinder, bx, 20.4, bz, 3.8, 2.2, 3.8, 0xffd197, Material.Paint, q, 3.8)
    out.shape(Shape.Cone, bx, 22.6, bz, 6, 2.2, 6, 0x923b2c, Material.Metal)
  }
  const low = district === 'sable' ? 0x756f5b : district === 'crown' ? 0x324b48 : 0x50634b
  const high = district === 'sable' ? 0x645f59 : 0x526467
  for (const [angle, breadth, foot, relief, spur] of ranges[district]) {
    const count = Math.ceil(breadth / 0.22)
    const out = new Batch(count + (spur ? (district === 'crown' ? 144 : 96) : 0), mesh)
    out.castShadow = false
    out.bounds = {
      center: v3(foot * Math.sin(angle), 0, -foot * Math.cos(angle)),
      radius: (foot + 840) * breadth * 0.5 + 2360,
    }
    for (let k = 0; k < count; k++) {
      // A low shelf crosses the foot of two overlapping high spurs.
      // Separate their planes in depth so haze picks out the valleys.
      const shelf = k % 3 === 1
      const a = angle + ((k + 0.34 + 0.32 * r()) / count - 0.5) * breadth
      const distance = foot + (shelf ? 0 : 535) + 305 * r()
      const h = relief * (shelf ? 0.48 + 0.34 * r() : 0.85 + 0.62 * r())
      out.shape(
        Shape.Mesh,
        distance * Math.sin(a),
        -3,
        -distance * Math.cos(a),
        (shelf ? 1160 : 1680) + r() * 780,
        h,
        720 + r() * 920,
        shelf ? low : high,
        Material.Leaf,
        yawQuat(a + (k % 2 ? Math.PI : 0) + r() * 0.87 - 0.43),
      )
    }
    if (spur) hillside(out, mesh, p, spur)
    batches.push(out)
  }
}

export function headlands(p: Plan): Batch[] {
  const batches: Batch[] = []
  const district = p.options.district
  const { from, avenue, to, landing } = north[district]
  for (const bank of banks[district]) {
    batches.push(suburb(p.options, bank, bank === to ? landing : -1))
  }
  causeway(p.options, batches, from, avenue, to, landing)
  if (p.options.district === 'lido') batches.push(inlet())
  sound(p, batches)
  return batches
}
