import { axisAngle, quat, quatMul, set, v3, yawQuat } from '../core/math'
import type { Quat } from '../core/math'
import { Batch, contactFinish, Material, Shape } from '../core/scene'
import type { Light } from '../core/world'
import { fixture } from './dressing'
import type { Fixture } from './dressing'

const white = 0xeeeae2
const iron = 0x414a4f
const zinc = 0xa1a9a5
const teak = 0xb99472
const ink = 0x203846
const rubber = 0x282e32
const signal = 0xd64a29
const oxideHull = 0x8a352b
const sides = [-1, 1]
const halfTurn = Math.PI / 2
const vertical = axisAngle(v3(0, 0, 1), halfTurn)
const stem = sides.map((side) =>
  quatMul(yawQuat(-halfTurn), axisAngle(v3(0, 0, 1), side * halfTurn)),
)
const flag = quatMul(yawQuat(halfTurn), vertical)
const tire = axisAngle(v3(1, 0, 0), halfTurn)

// Transverse station and height above the waterline, in metres. Keep these
// with the fitting, not the landmark: a launch can shift within its slip.
type Lead =
  | { kind: 'bitt'; edge: number; height: number; station: number }
  | { kind: 'rail'; edge: number; height: number }
export const fairleads = new WeakMap<Fixture, Lead>()

// All work is in the mark's frame: +X is forward, +Z starboard. Emit directly
// into world space and close each range before starting the next load path.
export class Berth {
  readonly light: number
  private first = 0
  private readonly heading = quat()
  private readonly rotation = quat()
  private readonly a = v3()
  private readonly b = v3()
  private x = 0
  private y = 0
  private z = 0
  private c = 1
  private s = 0

  constructor(
    readonly out: Batch,
    private readonly fixtures: Fixture[],
    light: Light,
  ) {
    this.light = light === 'night' ? 1 : light === 'sunset' ? 0.58 : light === 'storm' ? 0.42 : 0.04
  }

  place(x: number, z: number, yaw: number, afloat = false): void {
    this.x = x
    this.z = z
    this.y = afloat ? -1.8 : 0
    this.c = Math.cos(yaw)
    this.s = Math.sin(yaw)
    yawQuat(yaw, this.heading)
  }

  box(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: number,
    material = Material.Paint,
    light = 0,
    shape = Shape.Box,
    rotation?: Quat,
  ): void {
    this.out.shape(
      shape,
      this.x + x * this.c - z * this.s,
      this.y + y,
      this.z + x * this.s + z * this.c,
      w,
      h,
      d,
      color,
      material,
      rotation ? quatMul(this.heading, rotation, this.rotation) : this.heading,
      light < 0 ? light : light * this.light,
    )
  }

  drum(
    x: number,
    y: number,
    z: number,
    diameter: number,
    h: number,
    color: number,
    material = Material.Metal,
  ): void {
    this.box(x, y, z, diameter, h, diameter, color, material, 0, Shape.Cylinder)
  }

  rod(
    x: number,
    y: number,
    z: number,
    u: number,
    v: number,
    w: number,
    width: number,
    color: number,
    material = Material.Metal,
    shape = Shape.Cylinder,
  ): void {
    set(this.a, this.x + x * this.c - z * this.s, this.y + y, this.z + x * this.s + z * this.c)
    set(this.b, this.x + u * this.c - w * this.s, this.y + v, this.z + u * this.s + w * this.c)
    this.out.beamBetween(this.a, this.b, width, color, material, shape)
  }

  end(
    x: number,
    y: number,
    z: number,
    radius: number,
    material: Fixture['material'] = 'steel',
    fuel = 0,
    lead?: Lead,
  ): Fixture | undefined {
    const item = fixture(
      this.fixtures,
      this.out,
      this.first,
      material,
      this.x + x * this.c - z * this.s,
      this.y + y,
      this.z + x * this.s + z * this.c,
      radius,
    )
    if (item) {
      if (this.y < 0) item.afloat = true
      if (fuel) item.fuel = fuel
      if (lead) fairleads.set(item, lead)
    }
    this.first = this.out.count
    return item
  }

  // A short box fits between the pins of one six-metre rail panel. Its
  // underside is the datum, whether in a cell guide or under a spreader.
  twenty(x: number, y: number, z: number, paint: number): void {
    this.box(x, y + 1.295, z, 5.92, 2.59, 2.44, paint, Material.Metal)
    this.box(x, y + 0.09, z, 5.98, 0.18, 2.47, iron, Material.Metal)
    for (const s of sides) {
      this.box(x + 2.96, y + 1.29, z + s * 0.57, 0.06, 2.37, 0.08, zinc, Material.Metal)
      this.box(x - 1.84, y + 1.86, z + s * 1.22, 1.49, 0.46, 0.04, white)
    }
  }

  lantern(x: number, y: number, z: number, height: number): void {
    this.drum(x, y + height * 0.5, z, 0.15, height, iron)
    this.box(x, y + height + 0.22, z, 0.32, 0.44, 0.32, 0xffc076, Material.Glass, 3.4)
    this.drum(x, y + height + 0.47, z, 0.44, 0.08, iron)
  }

  bit(x: number, y: number, z: number): void {
    const rub = contactFinish(7, Math.round((this.x + x) * 7 + (this.z + z) * 29))
    this.box(x, y + 0.21, z, 0.34, 0.42, 0.34, iron, Material.Metal, rub, Shape.Cylinder)
    this.box(x, y + 0.44, z, 0.63, 0.12, 0.4, 0xdaa04d, Material.Metal)
  }
}

// The folded sling narrows to the gunwale; the barrel below it bears
// against the rub rail. Keep the compressed section inside the stem lip.
const fold = sides.map((s) => axisAngle(v3(1, 0, 0), Math.atan2(-0.32, -s * 0.1)))
function fender(b: Berth, x: number, rail: number, z: number, color: number): void {
  const s = Math.sign(z)
  b.box(
    x,
    rail - 0.16,
    z + s * 0.02,
    0.22,
    0.02,
    Math.hypot(0.32, 0.1),
    ink,
    Material.Rubber,
    0,
    Shape.Triangle,
    fold[s > 0 ? 1 : 0],
  )
  b.box(x, rail - 0.6, z + s * 0.01, 0.28, 0.61, 0.16, color, Material.Rubber, 0, Shape.Cylinder)
}

// The two spring eyes sit at 83% aft and 97% forward of the waterline
// box's half length. Fit both hands: either face can come alongside.
function cleats(b: Berth, aft: number, shoulder: number, edge: number, height: number): void {
  const mid = (aft + shoulder) / 2
  const half = (shoulder - aft) / 2
  for (const s of sides) {
    const z = s * (edge - 0.04)
    b.box(mid - 0.83 * half, height + 0.045, z, 0.37, 0.11, 0.16, iron, Material.Metal)
    b.box(mid + 0.97 * half - 0.07, height + 0.045, z, 0.29, 0.11, 0.16, iron, Material.Metal)
  }
}

// A slack turn from drum to bitt. Both ends are on this six-metre float;
// even the sag is above the deck. Tilt the narrow tape to show its edge.
const turn = sides.map((s) =>
  quatMul(
    axisAngle(v3(0, 0, 1), s * Math.atan2(0.18, 0.925)),
    quatMul(axisAngle(v3(1, 0, 0), 0.64), yawQuat(-s * halfTurn)),
  ),
)
function reel(b: Berth, x: number, z: number, color: number): void {
  b.drum(x, 0.76, z, 0.58, 0.19, iron)
  b.drum(x, 1.04, z, 0.45, 0.39, 0xb88a50)
  b.drum(x, 1.28, z, 0.58, 0.11, color)
  b.drum(x, 1.36, z, 0.18, 0.09, zinc)
  const mid = x + Math.sign(z) * 0.925
  for (let i = 0; i < 2; i++)
    b.box(
      mid + sides[i] * 0.4625,
      0.95,
      z,
      0.105,
      0.02,
      Math.hypot(0.925, 0.18),
      0xe9bd7f,
      Material.Paint,
      0,
      Shape.Triangle,
      turn[i],
    )
}

const decking = [0x967456, 0x938b7d, teak, 0xc4a888]
function pontoon(b: Berth, n: number): void {
  const side = n & 1 ? -1 : 1
  const finger = !!(n & 2)
  const shelter = !finger && !!(n & 4)
  const timber = decking[(n >>> 5) & 3]
  const service = n & 256 ? 0x207070 : n & 512 ? signal : 0x335675
  const repair = (((n >>> 10) % 3) - 1) * 6
  for (const x of [-6, 0, 6]) {
    // Same waterline section through all three joints. On narrow fingers
    // the boarding head flares out over the rub rails to meet the side ramp.
    const width = finger && x !== 6 ? 1.91 : 2.89
    const edge = width / 2 - 0.31
    const station = 1.85
    b.box(x, 0.01, 0, 5.96, 0.96, finger ? 1.76 : 2.71, iron, Material.Metal)
    b.box(x, 0.57, 0, 5.98, 0.19, width, timber, Material.Wood)
    for (const s of sides) {
      b.box(x, 0.39, s * (width / 2 - 0.04), 5.96, 0.22, 0.18, rubber, Material.Rubber)
      b.bit(x + s * station, 0.66, s * edge)
    }
    // A single renewed plank, or the inspection hatch between two seams.
    // Leave the pole sockets and both ends of the gangway unobstructed.
    for (let i = -1; i <= 1; i++) {
      const replaced = x === repair && i === (n & 128 ? 1 : -1)
      b.box(
        x + i * 1.5,
        0.664,
        0,
        replaced ? 0.32 : 0.045,
        0.02,
        width - 0.06,
        replaced ? 0xe0b880 : 0x69513e,
        Material.Wood,
      )
    }
    if (x && x !== repair && (x > 0 || n & 16)) {
      const hatch = x - side * 0.76
      b.box(hatch, 0.675, 0, 1.28, 0.03, 1.09, iron, Material.Metal)
      b.box(hatch, 0.694, 0, 1.13, 0.024, 0.96, zinc, Material.Metal)
      b.box(hatch + 0.37, 0.71, 0, 0.11, 0.02, 0.33, rubber, Material.Rubber)
    }
    if (!x && shelter) {
      for (const s of sides) {
        for (const end of sides) b.drum(end * 2.23, 1.82, s * 1.06, 0.13, 2.35, zinc)
        b.box(0, 2.91, s * 1.26, 4.54, 0.23, 0.17, n & 8 ? signal : ink)
      }
      b.box(0, 3.04, 0, 4.64, 0.16, 2.71, n & 16 ? white : service, Material.Roof)
      b.box(0, 1.02, side * 0.93, 2.91, 0.73, 0.56, iron, Material.Metal)
      for (const s of sides)
        b.box(s * 0.72, 1.01, side * 0.65, 1.35, 0.58, 0.06, service, Material.Metal)
      b.box(0, 1.42, side * 0.93, 3.03, 0.11, 0.68, teak, Material.Wood)
    } else if (!x) {
      // Power pedestal on a private finger; a broad, low pump cabinet
      // on the serviced pontoons. Sockets face the boarding lane.
      const wide = !finger && !!(n & 64)
      const w = wide ? 1.96 : 0.74
      const top = wide ? 1.51 : 1.89
      const face = side * (edge - 0.28)
      b.box(0, (0.66 + top) / 2, side * edge, w, top - 0.66, 0.56, service, Material.Metal)
      b.box(0, top, side * edge, w + 0.08, 0.09, 0.61, white)
      b.box(0, top - 0.39, face, w - 0.14, 0.54, 0.04, ink, Material.Metal)
      for (const s of sides) {
        const u = s * w * 0.18
        b.box(u, top - 0.37, face - side * 0.025, w * 0.31, 0.4, 0.035, zinc, Material.Metal)
        b.box(
          u,
          top - 0.34,
          face - side * 0.062,
          0.14,
          0.17,
          0.09,
          s > 0 ? signal : ink,
          Material.Rubber,
        )
      }
    } else {
      if (x > 0 || n & 8) b.lantern(x + Math.sign(x) * 2.53, 0.66, -side * edge, 1.66)
      if (x === (n & 16 ? 6 : -6)) reel(b, x, side * edge, service)
      else if (!shelter) {
        b.drum(x, 1.03, side * edge, 0.47, 0.75, white)
        b.drum(x, 1.36, side * edge, 0.52, 0.11, service)
      }
    }
    b.end(x, 0.65, 0, 4, 'steel', 0, { kind: 'bitt', edge, height: 0.98, station })
  }
}

// Keel to top strake in one box through the waterline. Two opposed half
// wedges close the stem on the centreline without a square bow or overhang.
function hull(
  b: Berth,
  aft: number,
  front: number,
  bow: number,
  beam: number,
  draft: number,
  deck: number,
  color: number,
  floor: number,
): void {
  const length = front - aft - bow
  const center = aft + length * 0.5
  const h = deck - 0.12 + draft
  // Paint wraps the immersed box and both cheeks without changing the
  // surveyed displacement. Separate the boot top from the heavier rail.
  const ship = beam > 4
  const boot = color === oxideHull ? 0xd5ae73 : 0xad5139
  const band = deck * 0.21
  b.box(center, h * 0.5 - draft, 0, length, h, beam, color)
  b.box(
    center,
    deck - 0.06,
    0,
    length,
    0.12,
    beam,
    floor,
    floor === teak ? Material.Wood : Material.Paint,
  )
  for (const s of sides) {
    const edge = (s * beam) / 2
    b.box(center, deck * 0.59, edge, length, ship ? 0.22 : 0.11, 0.12, rubber, Material.Rubber)
    if (ship) b.box(center, band, edge, length, 0.17, 0.055, boot)
    if (!bow) continue
    const nose = front - bow * 0.5
    const q = stem[s > 0 ? 1 : 0]
    b.box(
      nose,
      h * 0.5 - draft,
      s * beam * 0.25,
      h,
      beam / 2,
      bow,
      color,
      Material.Paint,
      0,
      Shape.Wedge,
      q,
    )
    b.box(
      nose,
      deck - 0.06,
      s * beam * 0.25,
      0.12,
      beam / 2,
      bow,
      floor,
      Material.Paint,
      0,
      Shape.Wedge,
      q,
    )
    if (ship) b.rod(front - bow, band, edge, front, band, 0, 0.15, boot, Material.Paint)
    b.rod(front - bow, deck + 0.07, edge, front, deck + 0.07, 0, 0.18, white)
    b.rod(
      front - bow,
      deck * 0.59,
      (s * beam) / 2,
      front,
      deck * 0.59,
      0,
      0.14,
      rubber,
      Material.Rubber,
    )
  }
}

// Painted load line in real metres. The ring and bar sit together on
// one flat plate, above the boot top and clear of the rubbing strake.
function loadLine(b: Berth, x: number, y: number, edge: number, paint: number): void {
  for (const s of sides) {
    b.box(x, y, s * edge, 0.36, 0.026, 0.36, white, Material.Paint, 0, Shape.Cylinder, tire)
    b.box(x, y, s * (edge + 0.01), 0.25, 0.026, 0.25, paint, Material.Paint, 0, Shape.Cylinder, tire)
    b.box(x, y, s * (edge + 0.022), 0.64, 0.057, 0.021, white)
  }
}

// Fixtures consumes the stern sheet at bind time to locate the engine.
// The water solver carries both rails; no train of hull-bound foam.
function wake(b: Berth, stern: number, beam: number): void {
  b.box(
    stern - 0.44,
    0.019,
    0,
    beam,
    0.02,
    0.88,
    0xd5e2da,
    Material.Paint,
    0,
    Shape.Triangle,
    backlight,
  )
}

function mast(
  b: Berth,
  x: number,
  base: number,
  top: number,
  width: number,
  sidelights = 2.4,
): void {
  b.drum(x, (base + top) / 2, 0, 0.14, top - base, zinc)
  b.box(x, top + 0.11, 0, 0.24, 0.26, 0.24, 0xffebbc, Material.Glass, 2.8)
  b.box(
    x - 0.81,
    top - 0.54,
    0,
    0.87,
    0.02,
    1.66,
    0xfa4a23,
    Material.Paint,
    0,
    Shape.Triangle,
    flag,
  )
  b.box(x, top - 1.21, 0, 0.12, 0.1, width, white, Material.Metal)
  for (const s of sides)
    b.box(
      x,
      top - 1.1,
      s * (width * 0.5 - 0.07),
      0.18,
      0.2,
      0.18,
      s < 0 ? 0xff301b : 0x24ff92,
      Material.Glass,
      sidelights,
    )
}

const paint = [0xe7ded1, 0x244555, 0xc5d9db, 0x345d6e, 0xf1e9d9, 0xefe7d9, 0x99412e, 0x466967]

const canvas = [0x1c4254, 0xb44d2b, 0x21796f, 0xd69f55]
const upholstery = [0xc4d3cc, 0xab693b, 0x45797c, 0xe9cfa2]
const rake = axisAngle(v3(0, 0, 1), 0.53)
const skeg = quatMul(yawQuat(halfTurn), axisAngle(v3(1, 0, 0), Math.PI))
const prop = axisAngle(v3(1, 0, 0), 0.61)

// Trimmed up at the berth. Set the drive from the clearance datum (water
// or tender cradle), not the height of the cowling on the transom.
function outboard(
  b: Berth,
  x: number,
  y: number,
  z: number,
  w: number,
  color: number,
  floor = 0,
): void {
  const shaft = floor + 0.24
  b.box(x, y + 0.16, z, w, 0.49, w, color, Material.Metal)
  b.box(x - w * 0.48, y + 0.2, z, 0.05, 0.09, w * 0.82, zinc, Material.Metal)
  b.rod(x + 0.055, y, z, x - 0.05, shaft, z, 0.18, iron, Material.Metal, Shape.Box)
  b.rod(x - w * 0.44, shaft, z, x + w * 0.24, shaft, z, 0.135, iron)
  b.box(x - 0.05, shaft - 0.105, z, 0.055, 0.19, 0.22, rubber, Material.Metal, 0, Shape.Wedge, skeg)
  b.box(x - w * 0.37, shaft, z, 0.056, 0.39, 0.105, zinc, Material.Metal, 0, Shape.Box, prop)
}

// Short outboard launches can tie up at either cleat within a full slip.
// Move the real waterline box and its anchor together, not just the cabin.
function launch(b: Berth, n: number): void {
  const x = (n & 8 ? -1 : 1) * (1.12 + ((n >>> 6) & 7) * 0.15)
  const w = 2.58
  const fishing = !!(n & 512)
  const shade = canvas[(n >>> 10) & 3]
  const seat = upholstery[(n >>> 12) & 3]
  const side = n & 32 ? 1 : -1
  const screen = fishing ? 0.97 : 2.02
  hull(
    b,
    x - 3.61,
    x + 3.84,
    1.92,
    w,
    0.53,
    0.73,
    paint[n % paint.length],
    fishing ? 0x64777a : teak,
  )
  for (const s of sides) {
    b.box(x - 0.85, 0.94, s * 1.19, 5.52, 0.43, 0.19, fishing ? shade : white)
    b.box(x - 0.84, 0.89, s * 1.29, 5.49, 0.11, 0.06, fishing ? white : shade)
    b.rod(x + 0.93, 1.2, (s * screen) / 2, x + 0.55, 1.83, (s * screen) / 2, 0.08, zinc)
    if (!fishing) {
      b.box(x - 0.49, 0.92, s * 0.56, 0.68, 0.39, 0.66, seat)
      b.box(x - 0.76, 1.23, s * 0.56, 0.15, 0.31, 0.66, seat)
    }
  }
  b.box(x + 0.87, 1.02, 0, 0.79, 0.58, screen + 0.1, white)
  b.box(x + 0.72, 1.55, 0, 0.1, 0.61, screen, ink, Material.Glass, 0, Shape.Box, rake)
  if (fishing) {
    // Walk-around console, leaning post and offset livewell with a lift lid.
    b.box(x - 0.52, 1.01, 0, 0.51, 0.56, 1.14, iron, Material.Metal)
    b.box(x - 0.52, 1.32, 0, 0.64, 0.13, 1.24, seat)
    b.box(x - 2.87, 0.97, side * 0.37, 1.11, 0.49, 1.39, white)
    b.box(x - 2.87, 1.22, side * 0.37, 0.94, 0.06, 1.21, shade)
    b.box(x - 3.19, 1.26, side * 0.37, 0.09, 0.04, 0.32, zinc, Material.Metal)
  } else {
    b.box(x - 2.82, 0.91, 0, 1.25, 0.37, 2.14, seat)
    b.box(x - 3.35, 1.18, 0, 0.23, 0.29, 2.14, shade)
  }
  cleats(b, x - 3.61, x + 1.92, w / 2, 1.13)
  outboard(b, x - 3.86, 0.69, 0, 0.64, rubber)
  fender(b, x - 1.63, 1.15, side * 1.29, white)
  if (n & 16) {
    const root = x - (fishing ? 0.34 : 1.32)
    for (const s of sides) b.drum(root, 1.78, s * 1.16, 0.09, 1.33, zinc)
    b.box(root, 2.47, 0, fishing ? 1.92 : 2.51, 0.13, 2.48, shade)
  }
  b.end(x, 0.94, 0, 4.6, 'steel', 160, { kind: 'rail', edge: w / 2, height: 1.13 })
}

function yacht(b: Berth, n: number): void {
  if (n % 3 === 1) return launch(b, n)
  const sail = n % 3 === 0
  const w = sail ? 3.28 : 3.78
  hull(b, -6.18, 6.41, 3.34, w, 0.89, 1.06, paint[n % paint.length], teak)
  // Low coachroof on the sloops; a longer forward windscreen and canvas
  // over the well on the motor cruisers. Both stay inside the same slip.
  const roof = sail ? 2.29 : 2.55
  const glass = sail ? 0.49 : 0.75
  const length = sail ? 3.88 : n & 32 ? 4.84 : 4.06
  b.box(-0.1, 1.41, 0, 5.92, 0.71, w - 0.71, white)
  const brow = sail ? 0.35 : 0.73
  const front = length - 2.35
  const eye = 1.73 + glass / 2
  b.box(-2.35 + length / 2, 1.77, 0, length + brow, 0.095, w - 0.83, iron, Material.Metal)
  b.box(-2.35 + (length - brow) / 2, eye, 0, length - brow, glass, w - 1, ink, Material.Glass)
  b.box(
    front - brow / 2,
    eye,
    0,
    w - 1,
    glass,
    brow,
    screen,
    Material.Glass,
    0,
    Shape.Wedge,
    windscreen,
  )
  const shade = canvas[(n >>> 11) & 3]
  const seat = upholstery[(n >>> 13) & 3]
  const side = n & 16 ? -1 : 1
  const wood = sail && !!(n & 8)
  b.box(
    -2.51 + length / 2 - brow / 4,
    roof,
    0,
    length + 0.75 - brow / 2,
    0.17,
    w - 0.7,
    wood ? teak : white,
    wood ? Material.Wood : Material.Roof,
  )
  // Companionway and shaded footwell between raised cockpit benches.
  b.box(-3.07, 1.42, 0, 0.08, 0.69, 0.91, ink, Material.Glass)
  b.box(-4.23, 1.07, 0, 2.28, 0.04, w - 1.46, 0x684839, Material.Wood)
  b.box(-5.72, 1.29, 0, 0.76, 0.48, w - 0.52, seat)
  b.box(
    -6,
    1.62,
    0,
    0.18,
    0.24,
    w - 0.52,
    sail ? teak : shade,
    sail ? Material.Wood : Material.Paint,
  )
  for (const s of sides) {
    b.box(-1.51, 1.17, s * (w / 2 - 0.08), 9.18, 0.24, 0.15, white)
    if (sail || s === side) b.box(-4.2, 1.28, s * (w / 2 - 0.45), 2.24, 0.45, 0.56, seat)
    b.box(front - brow, eye, s * (w / 2 - 0.48), 0.12, glass + 0.09, 0.09, white)
    const lit = b.light > 0.1 && !!(n & (s > 0 ? 64 : 128))
    b.box(
      -1.6,
      1.73 + glass / 2,
      s * (w / 2 - 0.483),
      0.87,
      glass * 0.76,
      0.05,
      lit ? 0xfac47e : ink,
      Material.Glass,
      lit ? 0.83 : 0,
    )
    b.rod(3.05, 1.25, (s * w) / 2, 6.32, 1.22, 0, 0.07, zinc)
  }
  cleats(b, -6.18, 3.07, w / 2, 1.28)
  fender(b, -3.68, 1.29, (side * w) / 2, white)
  fender(b, n & 256 ? 1.74 : 0.28, 1.29, (side * w) / 2, n & 512 ? signal : white)
  if (sail) {
    b.drum(-4.83, 1.38, 0, 0.23, 0.62, zinc)
    b.rod(-4.83, 1.68, 0, -3.89, 1.83, 0, 0.12, teak, Material.Wood)
    b.drum(-3.47, 1.62, side * 1.21, 0.36, 0.27, iron)
    const top = 12.6 + ((n >>> 8) & 7) * 0.45
    mast(b, 1.3, roof + 0.07, top, 2.76)
    b.box(-1.31, 3.52, 0, 5.26, 0.43, 0.41, n & 8 ? 0x344e69 : oxideHull)
    for (const x of [-5.9, 6.28]) b.rod(1.3, top - 0.08, 0, x, 1.09, 0, 0.042, zinc)
  } else {
    const open = !!(n & 1024)
    const post = open ? -3.31 : -4.98
    b.box((post - 2.45) / 2, 2.49, 0, -post - 2.29, 0.11, 2.84, shade)
    for (const s of sides) {
      b.drum(post, 1.75, s * 1.28, 0.09, 1.39, zinc)
      outboard(b, -6.21, 0.97, s * 0.54, 0.53, n & 8 ? ink : iron)
    }
    if (n & 4) {
      b.box(-0.37, 2.88, 0, 2.76, 0.52, 2.59, white)
      b.box(0.05, 3.35, 0, 1.99, 0.43, 2.29, ink, Material.Glass)
      b.box(0.05, 3.61, 0, 2.21, 0.12, 2.44, white)
      b.drum(0.35, 3.86, 0, 0.72, 0.41, zinc)
    } else {
      // Twin smoked hatches with the spine of the roof visible between.
      for (const s of sides)
        b.box(0.32, roof + 0.1, s * 0.59, length * 0.52, 0.06, 0.93, ink, Material.Glass)
    }
    mast(b, -1.44, n & 4 ? 3.12 : 2.62, n & 4 ? 5.38 : 4.43, 1.44)
  }
  wake(b, -6.17, w)
  b.end(0, sail ? 6.4 : 1.52, 0, sail ? 9.8 : 7.2, 'steel', sail ? 180 : 490, {
    kind: 'rail',
    edge: w / 2,
    height: 1.28,
  })
}

// Hung tyres, not wheels on a common axle. The broad shoulder and dark
// centre share the old outboard limit; the strop lands on this bulwark.
function tyre(b: Berth, x: number, s: number, height: number, diameter: number): void {
  const y = height - 0.47 - diameter / 2
  b.rod(x + 0.25, height, s * 3.02, x, y + 0.4, s * 3.35, 0.09, 0x899c87, Material.Metal, Shape.Box)
  b.box(x, y, s * 3.21, diameter, 0.42, diameter, 0x393d3e, Material.Rubber, 0, Shape.Cylinder, tire)
  const bore = diameter * 0.49
  b.box(x, y, s * 3.22, bore, 0.43, bore, 0x111617, Material.Rubber, 0, Shape.Cylinder, tire)
}

// Three reverse-raked front lights. The side posts lap the returns so
// there is no view through the corners between sill and overhanging cap.
function tugBridge(b: Berth, accent: number): void {
  b.box(2.03, 4.33, 0, 6.21, 0.31, 5.14, accent)
  b.box(2.05, 4.88, 0, 3.98, 0.81, 3.47, white)
  b.box(2.11, 5.25, 0, 4.34, 0.15, 3.91, iron, Material.Metal)
  b.box(1.91, 5.97, 0, 3.66, 1.38, 3.64, ink, Material.Glass)
  b.box(4, 5.97, 0, 0.15, 1.41, 3.66, screen, Material.Glass, 0, Shape.Box, pilotRake)
  for (const s of sides) {
    const z = s * 1.82
    b.box(3.82, 5.97, z, 0.59, 1.42, 0.19, white, Material.Paint, 0, Shape.Box, pilotRake)
    b.box(4, 5.97, s * 0.61, 0.2, 1.41, 0.13, white, Material.Paint, 0, Shape.Box, pilotRake)
    for (const x of [0.13, 1.21, 2.41]) b.box(x, 5.97, z, 0.14, 1.41, 0.16, white)
    // Outside bridge walk with forward-angled stays.
    b.box(2.02, 5.39, s * 2.47, 5.82, 0.086, 0.09, white)
    for (const x of [-0.83, 4.86]) b.rod(x, 4.48, s * 2.47, x, 5.39, s * 2.47, 0.093, white)
    b.rod(1.96, 4.48, s * 2.47, 2.45, 5.39, s * 2.47, 0.082, zinc)
  }
  b.box(0.08, 5.97, 0, 0.16, 1.41, 0.15, white)
  b.box(2.11, 6.77, 0, 4.94, 0.24, 4.33, white)
  b.box(2.11, 6.91, 0, 4.59, 0.075, 4.01, 0x8b503b)
  mast(b, 1.24, 6.91, 10.48, 3.54)
  b.drum(3.32, 7.16, 0, 0.56, 0.45, iron)
  b.box(3.32, 7.45, 0, 0.32, 0.18, 2.51, white)
}

function tug(b: Berth, n: number): void {
  const paint = n & 1 ? 0x883b30 : 0x24435f
  const accent = n & 1 ? 0x274a59 : signal
  const deck = 0x94634b
  hull(b, -9.5, -1.9, 0, 6.3, 1.83, 1.73, paint, deck)
  b.box(-5.39, 1.97, 0, 6.54, 0.49, 4.87, iron, Material.Metal)
  for (const s of sides) {
    b.bit(-8.83, 1.73, s * 2.49)
    b.drum(-2.9, 3.87, s * 1.83, 1.04, 3.7, accent, Material.Paint)
    b.drum(-2.9, 5.47, s * 1.83, 1.06, 0.19, white, Material.Paint)
    b.drum(-2.9, 5.93, s * 1.83, 1.12, 0.59, iron)
    b.drum(-2.9, 6.23, s * 1.83, 0.79, 0.025, rubber, Material.Rubber)
    b.box(-5.69, 2.15, s * 3, 7.56, 0.85, 0.21, paint)
    b.box(-5.69, 2.56, s * 3, 7.56, 0.11, 0.31, iron, Material.Metal)
    tyre(b, -8.13, s, 2.56, 1.08)
    tyre(b, -3.54, s, 2.56, 1.32)
  }
  b.rod(-5.69, 2.87, -1.52, -5.69, 2.87, 1.52, 1.46, 0x997356)
  for (const s of sides) {
    b.box(-5.69, 2.79, s * 1.48, 1.81, 1.76, 0.24, 0xd48232, Material.Metal)
    b.box(-8.06, 2.64, s * 0.64, 0.38, 0.91, 0.29, zinc, Material.Metal)
  }
  b.rod(-8.06, 2.81, -0.63, -8.06, 2.81, 0.63, 0.36, iron)
  wake(b, -9.5, 6.3)
  b.end(-5.7, 1.73, 0, 6.7, 'steel', 2400 + (n % 800))

  hull(b, -1.9, 9.5, 3.59, 6.3, 1.83, 1.73, paint, deck)
  b.box(1.69, 2.95, 0, 5.67, 2.46, 4.1, white)
  tugBridge(b, accent)
  loadLine(b, 1.31, 0.68, 3.15, paint)
  // A second, smaller towing winch on the foredeck. Leave clearance to
  // haul over the stem roller rather than through the bridge bulkhead.
  b.rod(6.12, 2.28, -1, 6.12, 2.28, 1, 1.05, 0x987e56)
  b.rod(8.31, 2.46, -0.61, 8.31, 2.46, 0.61, 0.42, iron)
  for (const s of sides) {
    b.box(6.12, 2.32, s * 0.94, 1.22, 1.21, 0.23, accent)
    b.drum(8.31, 2.12, s * 0.52, 0.21, 0.79, iron)
    b.box(-0.43, 2.85, s * 2.06, 0.94, 2.15, 0.14, zinc, Material.Metal)
    b.box(-0.43, 3.32, s * 2.14, 0.57, 0.62, 0.065, ink, Material.Glass)
    b.box(2.42, 3.27, s * 2.05, 3.12, 0.76, 0.13, iron)
    for (const x of [1.66, 3.17]) {
      const lit = x > 2 && b.light > 0.1
      b.box(
        x,
        3.27,
        s * 2.12,
        1.33,
        0.59,
        0.055,
        lit ? 0xffc07c : screen,
        Material.Glass,
        lit ? 0.82 : 0,
      )
    }
    b.box(2.01, 2.07, s * 3.01, 7.78, 0.71, 0.18, paint)
    b.box(2.01, 2.42, s * 3.01, 7.78, 0.11, 0.31, iron, Material.Metal)
    tyre(b, -0.69, s, 2.42, 1.28)
    tyre(b, 4.46, s, 2.42, 1.42)
    b.rod(5.86, 2.03, s * 3.05, 9.23, 2.14, 0, 0.69, paint, Material.Paint, Shape.Box)
    b.rod(5.86, 1.39, s * 3.05, 9.23, 1.39, 0, 0.52, rubber, Material.Rubber)
  }
  b.end(3.8, 3.42, 0, 8.5)
}

const cargo = [0x8f3729, 0x3b6077, 0xc8c3b1, 0xaf5730, 0x235762, 0x8f472d]

// Rolled-back covers expose a dusty bulk hatch between the two cell guides.
function grainHatch(b: Berth, x: number): void {
  b.box(x, 3.06, 0, 6.06, 0.88, 7.92, 0xab8d5e, Material.Sand)
  b.box(x, 3.48, 0, 5.82, 0.85, 7.67, 0xc9a675, Material.Sand, 0, Shape.Ellipsoid)
  for (const s of sides) {
    b.box(x + s * 3.1, 3.51, 0, 0.24, 1.82, 8.32, oxideHull, Material.Metal)
    b.box(x, 3.51, s * 4.08, 6.07, 1.82, 0.24, oxideHull, Material.Metal)
    b.box(x, 4.46, s * 4.08, 6.41, 0.18, 0.38, zinc, Material.Metal)
    for (let i = 0; i < 3; i++)
      b.box(x + s * (3.39 + 0.28 * i), 3.45, 0, 0.23, 2.56, 8.03, iron, Material.Metal)
  }
}

// A short-sea feeder on the same 38 x 11 m berth as the passenger boat.
// The wheelhouse rides the engine room; container guides and all the cargo
// locked into them go with the local hold, never a neighbouring bulkhead.
function feeder(b: Berth, n: number, grain: boolean): void {
  hull(b, -19, -10, 0, 10.62, 2.31, 2.18, oxideHull, iron)
  b.box(-14.3, 4.77, 0, 6.84, 5.18, 7.84, white)
  b.box(-13.1, 7.47, 0, 5.45, 0.28, 9.93, zinc, Material.Metal)
  b.box(-13.1, 8.24, 0, 4.85, 1.3, 9.34, ink, Material.Glass)
  b.box(-13.1, 9.03, 0, 5.42, 0.31, 9.87, white)
  for (let j = -3; j <= 3; j++) b.box(-10.67, 8.26, j * 1.36, 0.12, 1.32, 0.13, white)
  for (const s of sides) {
    b.bit(-18.02, 2.18, s * 4.56)
    b.box(-16.73, 8.08, s * 2.75, 1.57, 2.73, 1.48, signal, Material.Metal)
    b.box(-16.73, 9.6, s * 2.75, 1.66, 0.42, 1.57, iron, Material.Metal)
    // Steel uprights through the two tiers of mess and berth lights.
    const lit = b.light > 0.1
    for (const y of [3.84, 6.02]) {
      b.box(-13.87, y - 0.37, s * 3.93, 5.05, 0.11, 0.22, iron)
      b.box(
        -13.87,
        y,
        s * 3.93,
        4.87,
        0.72,
        0.09,
        lit ? 0xffcf8a : screen,
        Material.Glass,
        lit ? 0.64 : 0,
      )
    }
    for (const u of [-14.68, -13.06]) {
      b.box(u, 4.95, s * 3.95, 0.16, 3.21, 0.13, white)
      b.box(u, 8.24, s * 4.67, 0.17, 1.33, 0.16, white)
    }
  }
  mast(b, -14, 9.13, 14.27, 5.86)
  b.end(-14.5, 5.94, 0, 10.9, 'steel', 3500)

  for (let i = 0; i < 3; i++) {
    const aft = -10 + i * 9
    const bow = i === 2
    const x = aft + (bow ? 3.2 : 4.5)
    hull(b, aft, bow ? 19 : aft + 9, bow ? 4.6 : 0, 10.62, 2.31, 2.18, oxideHull, iron)
    if (i === 0) loadLine(b, -2.54, 0.87, 5.31, oxideHull)
    b.box(x, 2.4, 0, 6.36, 0.44, 8.47, zinc, Material.Metal)
    if (grain && i === 1) grainHatch(b, x)
    else
      for (let row = 0; row < 3; row++) {
        const z = (row - 1) * 2.65
        const tiers = bow || (n >>> (i * 3 + row)) & 1 ? 1 : 2
        for (let tier = 0; tier < tiers; tier++) {
          const y = 2.62 + tier * 2.59
          const paint = cargo[(n + 3 * i + 5 * row + tier) % cargo.length]
          b.twenty(x, y, z, paint)
        }
      }
    for (const s of sides) {
      b.box(x, 2.66, s * 5.13, bow ? 6.38 : 8.98, 0.96, 0.28, oxideHull, Material.Metal)
      b.bit(x, 2.18, s * 4.67)
      if (bow)
        b.rod(14.34, 2.65, s * 5.12, 18.9, 2.65, 0, 0.82, oxideHull, Material.Metal, Shape.Box)
    }
    if (bow) b.lantern(16.7, 2.18, 0, 2.75)
    b.end(bow ? 13.5 : x, 2.59, 0, 9.3)
  }
}

const nonSkid = 0x507773
const ochre = 0xe4a83f
const screen = 0x385966
const windscreen = yawQuat(-halfTurn)
const backlight = yawQuat(halfTurn)

// Two lanes, with a walk past the outside mirrors. The tyre pairs bear
// on the actual 2.18 m deck; the wedge at each end is the sloping glass.
function car(b: Berth, x: number, side: number, n: number): void {
  const van = (n & 3) === 0
  const wagon = (n & 3) === 1
  const z = side * 2.34
  const color = van ? white : paint[(n >>> 3) % paint.length]
  const h = van ? 0.91 : wagon ? 0.66 : 0.56
  const rear = van ? -2.16 : wagon ? -1.83 : -1.28
  const width = van ? 1.83 : 1.73
  const y = 3.14 + h / 2
  b.box(x, 2.82, z, 4.54, 0.65, 1.87, color)
  const cabin = x + (rear + 0.69) / 2
  b.box(
    cabin,
    y,
    z,
    0.69 - rear,
    h,
    width,
    van ? color : screen,
    van ? Material.Paint : Material.Glass,
  )
  b.box(x + 1.06, y, z, width, h, 0.75, screen, Material.Glass, 0, Shape.Wedge, windscreen)
  if (van) b.box(x + 0.11, y, z, 1.16, h, 1.86, screen, Material.Glass)
  else
    b.box(x + rear - 0.24, y, z, width, h, 0.49, screen, Material.Glass, 0, Shape.Wedge, backlight)
  b.box(cabin, y + h / 2 + 0.05, z, 0.83 - rear, 0.11, width + 0.04, color)
  b.box(x - 0.46, y, z, 0.12, h, width + 0.05, rubber, Material.Rubber)
  b.box(x - 2.27, 2.64, z, 0.12, 0.19, 1.88, rubber, Material.Rubber)
  for (const s of sides) {
    b.box(x - 2.27, 3.01, z + s * 0.72, 0.08, 0.18, 0.36, 0xae261f, Material.Glass)
    const axle = x + 1.49 * s
    b.box(axle, 2.53, z, 0.7, 1.93, 0.7, rubber, Material.Rubber, 0, Shape.Cylinder, tire)
    b.box(axle, 2.53, z, 0.4, 1.96, 0.4, zinc, Material.Metal, 0, Shape.Cylinder, tire)
  }
}

const gateRake = axisAngle(v3(0, 0, 1), -0.27)

function transom(b: Berth, stripe: number): void {
  // Stowed, leaning inboard against the hydraulic arms. Leave the open
  // well between the gate and the end of the passenger deck.
  b.box(-18.38, 3.49, 0, 0.23, 2.71, 7.94, 0x697471, Material.Metal, 0, Shape.Box, gateRake)
  for (let j = -3; j <= 3; j++)
    b.box(-18.54, 3.54, j * 1.23, 0.15, 2.69, 0.18, stripe, Material.Metal, 0, Shape.Box, gateRake)
  b.box(-18.05, 4.8, 0, 0.41, 0.19, 8.06, ochre)
  b.rod(-18.73, 2.31, -4.3, -18.73, 2.31, 4.3, 0.44, iron)
  for (const s of sides) {
    b.box(-18.86, 1.55, s * 4.63, 0.29, 2.21, 0.64, rubber, Material.Rubber)
    b.rod(-15.14, 2.28, s * 4.28, -18.12, 4.56, s * 3.96, 0.19, zinc)
    b.rod(-15.14, 2.28, s * 4.28, -16.92, 3.64, s * 4.09, 0.32, ochre)
    b.bit(-17.68, 2.18, s * 4.69)
  }
}

// A continuous weather deck, cut at the hull joints. Recess the saloon
// far enough for the promenade to run *outside* its lights and doors.
function promenade(
  b: Berth,
  i: number,
  aft: number,
  end: number,
  cabin: number,
  stripe: number,
): void {
  const x = (aft + end) / 2
  const length = end - aft
  b.box(x, 5.56, 0, length, 0.36, 10.46, white)
  b.box(x, 5.75, 0, length, 0.08, 10.21, nonSkid)
  const bays = Math.ceil(length / 2.36)
  for (const s of sides) {
    b.box(x, 5.59, s * 5.21, length, 0.46, 0.14, stripe)
    b.box(x, 6.32, s * 5.03, length, 0.065, 0.065, zinc, Material.Metal)
    b.box(x, 6.81, s * 5.03, length, 0.105, 0.11, white)
    for (let j = 0; j <= bays; j++) {
      const u = aft + 0.09 + j * (length - 0.18) / bays
      b.box(u, 6.28, s * 5.03, 0.09, 1.04, 0.09, white)
    }
    // Deep frames at the ends of the well, with knees instead of a row
    // of square posts obscuring the vehicle silhouettes.
    const back = aft + 0.32
    const front = end - 0.32
    const z = s * 4.89
    b.box(front, 3.79, z, 0.4, 3.22, 0.44, white)
    if (i === 0)
      b.rod(back + 0.91, 2.38, z, back, 5.48, z, 0.47, white, Material.Paint, Shape.Box)
    else {
      b.box(x, 3.79, z, 0.31, 3.22, 0.4, white)
      b.rod(aft + 0.22, 2.41, z, aft + 1.99, 5.46, z, 0.32, white, Material.Paint, Shape.Box)
    }
    if (i === 1) {
      // Buoyant apparatus clipped inboard of the rail, clear of the door.
      b.box(x + 2.74, 6.26, s * 4.85, 1.57, 0.79, 0.32, signal)
      for (const k of sides)
        b.box(x + 2.74 + k * 0.44, 6.26, s * 4.85, 0.13, 0.81, 0.34, white)
    } else if (!i) {
      const seat = (aft + cabin) / 2
      b.box(seat, 6.04, s * 2.81, cabin - aft - 0.6, 0.53, 0.77, white)
      b.box(seat, 6.39, s * 3.13, cabin - aft - 0.6, 0.58, 0.15, stripe)
    }
  }
  if (!i) {
    b.box(aft + 0.08, 6.81, 0, 0.11, 0.11, 10.07, white)
    b.box(aft + 0.08, 6.32, 0, 0.07, 0.07, 10.07, zinc, Material.Metal)
    for (let j = -1; j <= 1; j++) b.box(aft + 0.08, 6.28, j * 2.52, 0.1, 1.04, 0.1, white)
  } else if (i === 2) {
    for (const s of sides) b.box(end - 0.09, 6.28, s * 4.31, 0.14, 1.04, 1.44, white)
  }
}

function saloon(b: Berth, aft: number, end: number, roof: number, n: number, i: number): void {
  const x = (aft + end) / 2
  const length = end - aft
  const express = !!(n & 2)
  const h = express ? 1.32 : 1.47
  const y = roof - 0.35 - h / 2
  const sill = y - h / 2
  const bays = Math.round(length / 1.8)
  const pitch = length / bays
  b.box(x, (5.78 + sill) / 2, 0, length, sill - 5.78, 7.31, white)
  b.box(x, y, 0, length - 0.13, h, 7.14, 0xc8d4cc)
  b.box(x, sill, 0, length, 0.115, 7.44, iron, Material.Metal)
  b.box(x, roof - 0.25, 0, length, 0.21, 8.41, white)
  b.box(x, roof - 0.08, 0, length, 0.16, 8.09, nonSkid)
  for (const s of sides) {
    const door = i === 1 && s === (n & 16 ? 1 : -1)
    for (let j = 0; j < bays; j++) {
      const u = aft + (j + 0.5) * pitch
      const entry = door && j === 1
      if (entry) {
        b.box(u, 6.83, s * 3.68, 1.22, 2.11, 0.15, zinc, Material.Metal)
        b.box(u + 0.42, 6.72, s * 3.79, 0.08, 0.43, 0.105, iron, Material.Metal)
      }
      // Unlit marine panes use the canopy finish. Above 1.55 m the
      // architectural shader would put entire office suites on the ship.
      const lit = b.light > 0.1 && (entry || !!(n & (1 << (i * 5 + j + (s > 0 ? 15 : 0)))))
      b.box(
        u,
        y,
        s * (entry ? 3.78 : 3.59),
        entry ? 0.84 : pitch - 0.14,
        entry ? 0.96 : h,
        0.1,
        lit ? (n & 32 ? 0xf6c68b : 0xbad5d9) : screen,
        Material.Glass,
        lit ? (entry ? 1.85 : 0.68) : 0,
      )
    }
    if (s < 0 ? i === (express ? 1 : 0) : i === 2) {
      const face = (s < 0 ? aft : end) - s * 0.056
      for (let j = -2; j <= 2; j++)
        b.box(face, y, j * 1.37, 0.11, h, 1.23, screen, Material.Glass)
    }
  }
}

// Liferaft capsules in paired chocks to starboard; a rigid inflatable
// with its own outboard, cradle and slewing davit on the opposite side.
function boatDeck(b: Berth, roof: number): void {
  const y = roof + 0.65
  for (const x of [-7.36, -4.38]) {
    b.box(x, roof + 0.16, -2.71, 0.29, 0.32, 1.86, iron, Material.Metal)
    b.box(x, roof + 0.14, 2.73, 2.31, 0.28, 0.84, iron, Material.Metal)
    b.rod(x - 1.14, y, 2.73, x + 1.14, y, 2.73, 0.94, white, Material.Paint)
    for (const s of sides) {
      const u = x + s * 0.61
      b.rod(u - 0.067, y, 2.73, u + 0.067, y, 2.73, 0.99, iron)
    }
  }
  b.box(-6.1, y - 0.24, -2.71, 3.72, 0.28, 1.58, iron)
  for (const s of sides) {
    const z = -2.71 + s * 0.76
    b.rod(-8.19, y, z, -4.27, y, z, 0.57, signal, Material.Rubber)
    b.rod(-4.39, y, z, -3.31, y + 0.26, -2.71, 0.57, signal, Material.Rubber)
  }
  b.box(-5.48, y + 0.09, -2.71, 0.49, 0.58, 0.72, white)
  outboard(b, -8.17, y + 0.12, -2.71, 0.69, iron, roof)
  b.drum(-8.97, roof + 0.81, -1.53, 0.31, 1.62, white)
  b.rod(-8.97, roof + 1.53, -1.53, -5.94, roof + 2.16, -2.71, 0.23, white, Material.Paint, Shape.Box)
  b.rod(-5.94, roof + 2.16, -2.71, -5.94, y - 0.12, -2.71, 0.066, iron)
}

const funnelRake = axisAngle(v3(0, 0, 1), 0.24)

function exhaust(b: Berth, stripe: number, roof: number, express: boolean): void {
  const h = express ? 1.93 : 2.96
  const x = -5.45
  b.box(x, roof + 0.3, 0, 3.79, 0.6, 3.12, 0xb8c2ba, Material.Metal)
  for (const s of sides) {
    const z = s * (express ? 0.57 : 0.83)
    const width = express ? 1.13 : 1.21
    const duct = (y: number, height: number, length: number, d: number, color: number) =>
      b.box(
        x - y * 0.238,
        roof + 0.39 + y * 0.971,
        z,
        length,
        height,
        d,
        color,
        Material.Paint,
        0,
        Shape.Box,
        funnelRake,
      )
    duct(h / 2, h, 2.58, width, stripe)
    duct(h - 0.38, 0.21, 2.61, width + 0.04, white)
    duct(h + 0.21, 0.44, 2.76, width + 0.08, rubber)
    b.drum(x - h * 0.24 - 0.45, roof + h + 0.9, z, 0.74, 0.63, iron)
    b.drum(x - h * 0.24 - 0.45, roof + h + 1.22, z, 0.56, 0.03, rubber, Material.Rubber)
  }
  for (let j = 0; j < 3; j++)
    b.box(x + 1.89, roof + 0.14 + j * 0.16, 0, 0.08, 0.08, 2.73, rubber)
}

// The bridge roof follows the clipped plan of the windscreen, not the
// rectangular saloon below. The two quarter lights look down the sides.
function visor(b: Berth, y: number, h: number, color: number): void {
  b.box(3.72, y, 0, 5.04, h, 8.27, color)
  b.box(7.11, y, 0, 1.74, h, 4.79, color)
  for (const s of sides) {
    const q = stem[s > 0 ? 1 : 0]
    b.box(7.11, y, s * 3.265, h, 1.74, 1.74, color, Material.Paint, 0, Shape.Wedge, q)
  }
}

const pilotRake = axisAngle(v3(0, 0, 1), -0.21)
const cheeks = sides.map((s) => quatMul(yawQuat(s * Math.PI / 4), pilotRake))

function wheelhouse(b: Berth, roof: number, express: boolean, stripe: number): void {
  const base = express ? 0.81 : 1.36
  const eye = roof + base + 0.77
  b.box(4.27, roof + base / 2, 0, 5.27, base, 6.02, white)
  visor(b, eye - 0.74, 0.22, stripe)
  visor(b, eye + 0.9, 0.31, white)
  b.box(3.74, eye, 0, 4.52, 1.49, 7.15, screen, Material.Glass)
  const y = eye + 0.06
  b.box(7.32, y, 0, 0.14, 1.5, 4.66, screen, Material.Glass, 0, Shape.Box, pilotRake)
  for (let j = -2; j <= 2; j++)
    b.box(7.33, y, j * 1.15, 0.24, 1.51, 0.11, white, Material.Paint, 0, Shape.Box, pilotRake)
  for (const s of sides) {
    const q = cheeks[s > 0 ? 1 : 0]
    b.box(6.64, y, s * 2.94, 0.15, 1.5, 1.92, screen, Material.Glass, 0, Shape.Box, q)
    b.box(5.99, y, s * 3.58, 0.26, 1.48, 0.31, white)
    for (const u of [1.55, 3.06, 4.55]) b.box(u, y, s * 3.58, 0.15, 1.48, 0.19, white)
    b.box(1.47, y, s * 1.24, 0.12, 1.48, 0.14, white)
    b.rod(1.87, eye + 1.03, s * 1.35, 2.89, eye + 2.64, 0, 0.11, iron)
    b.box(5.18, eye + 1.39, s * 1.96, 0.99, 0.82, 0.99, white, Material.Paint, 0, Shape.Ellipsoid)
  }
  mast(b, 2.89, eye + 1.03, eye + (express ? 3.63 : 5.17), 4.25, 0.96)
  b.drum(5.26, eye + 1.35, 0, 0.56, 0.62, iron)
  b.box(5.26, eye + 1.77, 0, 0.4, 0.22, 2.83, white)
}

const flare = sides.map((s) => yawQuat(-s * Math.atan2(5.14, 4.54)))

function forecastle(b: Berth, stripe: number, n: number): void {
  b.box(8.23, 3.91, 0, 0.46, 3.46, 9.66, white)
  b.box(8.5, 3.26, 0, 0.12, 2.16, 1.26, zinc, Material.Metal)
  b.box(8.57, 3.87, 0, 0.08, 0.56, 0.63, ink, Material.Glass)
  b.box(10.43, 2.32, 0, 1.99, 0.28, 3.12, iron, Material.Metal)
  b.box(10.43, 2.5, 0, 1.87, 0.11, 2.99, zinc, Material.Metal)
  b.drum(13.46, 2.38, 0, 2.13, 0.41, stripe)
  b.box(13.46, 2.92, 0, 1.44, 0.78, 1.44, iron, Material.Metal, contactFinish(7, n), Shape.Cylinder)
  b.drum(13.46, 3.36, 0, 1.89, 0.21, ochre)
  b.drum(13.46, 3.53, 0, 0.76, 0.17, zinc)
  for (const s of sides) {
    // Sheer starts at the last bulkhead. The top rail keeps climbing
    // above the hawse plates all the way to the centreline stem post.
    const z = s * 5.14
    b.rod(8.19, 5.44, s * 4.8, 10.34, 2.48, s * 4.8, 0.39, white, Material.Paint, Shape.Box)
    b.box(11.18, 3.06, z, 0.3, 0.6, 6.34, white, Material.Paint, 0, Shape.Wedge, backlight)
    b.rod(8.04, 2.79, z, 14.36, 3.39, z, 0.14, stripe)
    const q = flare[s > 0 ? 1 : 0]
    b.box(16.63, 2.77, z / 2, 6.87, 1.18, 0.24, white, Material.Paint, 0, Shape.Box, q)
    b.rod(14.36, 3.85, z, 18.9, 4.11, 0, 0.11, white)
    b.drum(14.36, 3.56, z, 0.13, 0.61, white)
    b.drum(16.63, 3.65, z / 2, 0.12, 0.72, white)
    b.bit(12.44, 2.18, s * 3.96)
    b.box(16.26, 2.31, s * 1.21, 0.81, 0.28, 0.69, iron, Material.Metal)
    b.rod(13.41, 2.69, s * 0.69, 16.26, 2.47, s * 1.21, 0.17, rubber)
  }
  b.drum(18.89, 3.71, 0, 0.16, 0.89, white)
}

function ferry(
  b: Berth,
  n: number,
  service: 'passenger' | 'freight' | 'liner' = 'passenger',
): void {
  if (service !== 'passenger') return feeder(b, n, service === 'freight')
  const express = !!(n & 2)
  const stripe = n & 1 ? 0xb63826 : express ? 0x17677b : 0x355986
  const roof = express ? 8.23 : 8.64
  // Preserve the four waterplanes, fuel section and running stern. No
  // railing, car, deck or fitting spans the breaks at -10, -1 and +8.
  for (let i = 0; i < 4; i++) {
    const aft = -19 + i * 9
    const x = aft + 4.5
    const end = i === 3 ? 14.36 : aft + 9
    const center = (aft + end) / 2
    hull(b, aft, i === 3 ? 19 : end, i === 3 ? 4.6 : 0, 10.62, 2.31, 2.18, ink, 0x687774)
    if (i === 1) loadLine(b, -2.54, 0.87, 5.31, ink)
    for (const s of sides) {
      // Leave a real freeing port low in the bulwark. Rust bleeds
      // from the drain sill down to the heavy rubbing strake.
      const drain = center - 1.21
      const side = s * 5.14
      b.box(center, 2.61, side, end - aft, 0.3, 0.29, white)
      b.box((aft + drain - 0.52) / 2, 2.32, side, drain - 0.52 - aft, 0.28, 0.29, white)
      b.box((drain + 0.52 + end) / 2, 2.32, side, end - drain - 0.52, 0.28, 0.29, white)
      b.box(center, 2.13, s * 5.31, end - aft, 0.17, 0.1, stripe)
      b.box(drain, 2.17, s * 5.21, 1.09, 0.09, 0.31, 0x995a3c, Material.Metal)
      b.box(drain + 0.34, 1.75, s * 5.31, 0.13, 0.73, 0.04, 0x784837, Material.Metal)
      b.box(center + 0.96, 1.78, s * 5.31, 0.47, 1.48, 0.12, rubber, Material.Rubber)
      if (i < 3) {
        b.box(x, 2.185, s * 3.65, 8.99, 0.024, 0.13, ochre)
        b.box(x, 2.18, s * 3.11, 8.99, 0.029, 0.38, 0x515c59)
        b.box(x, 2.18, s * 1.57, 8.99, 0.029, 0.38, 0x515c59)
        car(b, x + s * 0.37, s, n + i * 13 + s * 5)
      }
    }
    if (!i) {
      wake(b, -19, 10.62)
      transom(b, stripe)
    }
    if (i === 3) forecastle(b, stripe, n)
    else {
      const start = !i ? (express ? -13.7 : -16.91) : aft
      const cabin = !i ? (express ? -10 : -14.5) : aft
      promenade(b, i, start, end, cabin, stripe)
      if (cabin < end) saloon(b, cabin, end, roof, n, i)
      if (i === 1) {
        exhaust(b, stripe, roof, express)
        boatDeck(b, roof)
      } else if (i === 2) wheelhouse(b, roof, express, stripe)
    }
    b.end(
      i === 3 ? 13.5 : x,
      i === 2 ? 6.3 : 3.4,
      0,
      i === 2 ? 10.8 : 9.3,
      'steel',
      i === 1 ? 3500 : 0,
    )
  }
}

export const marina = { dock: pontoon, yacht, tug, ferry }
