import { add, axisAngle, quat, quatMul, rotate, v3 } from '../core/math'
import { Batch, type Cabin, Material, Shape } from '../core/scene'

const X = v3(1, 0, 0), Y = v3(0, 1, 0), Z = v3(0, 0, 1)
const across = axisAngle(Z, Math.PI / 2), facing = axisAngle(X, Math.PI / 2)
const rubber = Material.Rubber, metal = Material.Metal, paint = Material.Paint
const recess = 0x101114, seal = 0x191b1d, vinyl = 0x303438, satin = 0x868481

// Adjust the glass for the observer on the passenger side. The middle
// station bisects the sightline from that seat and the rear window, not
// the driver's sightline (which shows the B-post from the passenger seat).
export const cabMirrors = [
  { centre: v3(-0.07, 0.602, -0.408), turn: quatMul(axisAngle(Y, 0.25), axisAngle(X, 0.247)) },
  { centre: v3(-1.014, 0.216, -0.783), turn: quatMul(axisAngle(Y, 0.428), axisAngle(X, -0.024)) },
  { centre: v3(1.014, 0.216, -0.783), turn: quatMul(axisAngle(Y, -0.327), axisAngle(X, -0.027)) },
] as const
const column = axisAngle(X, -0.329)
const spindle = v3(-0.402, 0.054, -0.294)
const purchase = v3(0.18, 0, 0)
export const gloveBand = {
  centre: v3(-0.014, -0.038, 0.069),
  turn: quatMul(axisAngle(Z, -0.56), axisAngle(X, -0.46)),
  size: v3(0.069, 0.02, 0.065),
  snap: v3(0.024, 0, 0.023),
}
const sleeveLead = rotate(gloveBand.turn, v3(0, -1, 0))

// Shared by the posed geometry and the finish on the resolved surface.
// The rim feeds through the hand at lock. The wrist can also rock about
// the tangent at the purchase without dragging the knuckles off the rim.
export function wheelAngle(cab: Cabin): number {
  return cab.stage ? 0 : -14.2 * Math.max(-0.51, Math.min(0.51, Math.atan(2.75 * cab.curvature)))
}

export function gripAngle(turn: number): number {
  // Follow the wood exactly through small corrections. Ease the hand
  // to rest over the last part of its reach as the rim feeds through.
  const limit = turn < 0 ? 0.58 : 0.4
  const remaining = Math.max(0, limit + 0.1 - Math.abs(turn))
  return 0.81 + (remaining >= 0.2 ? turn : Math.sign(turn) * (limit - 2.5 * remaining ** 2))
}

export function wristRoll(cab: Cabin, grip: number): number {
  // Fast brace, then the signed load and rebound. Both signals come
  // from the reel, not the interval since the previous draw.
  return 0.16 * (0.81 - grip) + 0.2 * cab.swayBack + 0.12 * cab.swayRight - 0.13 * cab.jolt
}

// Retrim only when the shell changes. The handwheel and suspended weight
// are separate rigid parts, driven by the same exposure as the body.
export class Cockpit extends Batch {
  private die = -1
  private readonly pointer = quat()
  private readonly tilt = quat()
  private readonly rotor = new Batch(52)
  private readonly glove = new Batch(16)
  private readonly tendons: { offset: number; depth: number }[] = []
  private readonly knuckle = v3()
  private readonly wrist = v3()
  private readonly elbow = v3()
  private readonly pendant = new Batch(6)
  private readonly knot = v3(0.194, 0, -0.419)

  constructor() {
    super(305)
    this.handwheel()
    this.driver()
    const bob = this.pendant
    bob.shape(Shape.Cylinder, 0, -0.033, 0, 0.0023, 0.068, 0.0023, 0x7e341c, rubber)
    bob.shape(Shape.Ellipsoid, 0, -0.066, 0, 0.009, 0.011, 0.009, 0xb58d50, metal)
    bob.shape(Shape.Cylinder, 0, -0.074, 0, 0.013, 0.008, 0.013, 0x8c2f17, paint)
    bob.shape(Shape.Ellipsoid, 0, -0.089, 0, 0.024, 0.029, 0.024, 0x378b84, paint)
    bob.shape(Shape.Cylinder, 0, -0.09, 0, 0.0245, 0.003, 0.0245, 0xbc934a, metal)
    bob.shape(Shape.Ellipsoid, 0, -0.103, 0, 0.01, 0.009, 0.01, 0x96341f, paint)
  }

  draw(out: Batch, cab: Cabin, coat: number): void {
    const strike = cab.buckle + 1 + 3 * (cab.struckSide + 1)
    const key = coat + 0x1000000 * (cab.stage + 3 * strike + 27 * cab.scorch)
    if (key !== this.die) {
      this.clear()
      this.die = key
      this.bonnet(cab, coat)
      this.surround(cab, coat)
      this.dash(cab)
    }
    const powered = !cab.scorch && !cab.stage
    const fixed = this.count
    const turn = wheelAngle(cab), grip = gripAngle(turn)
    axisAngle(Z, turn, this.pointer)
    this.appendTransformed(this.rotor, spindle, quatMul(column, this.pointer, this.pointer))
    axisAngle(Z, grip, this.pointer)
    quatMul(column, this.pointer, this.pointer)
    add(spindle, rotate(this.pointer, purchase, this.knuckle), this.knuckle)
    quatMul(this.pointer, axisAngle(Y, wristRoll(cab, grip), this.tilt), this.pointer)
    // The raised backs of the fingers take up the slack in the hide
    // on a squeeze. Keep both faces of every curled pad on the wood.
    const load = Math.min(1, cab.jolt + 0.78 * Math.max(0, -cab.swayBack) + 0.36 * Math.abs(cab.swayRight))
    for (let i = 0; i < this.tendons.length; i++) {
      const { offset, depth } = this.tendons[i]
      this.glove.data[offset] = depth * (1 + 0.24 * load)
    }
    this.glove.touch()
    this.appendTransformed(this.glove, this.knuckle, this.pointer)
    // Only the transverse pull of the shoulder bends the wrist.
    // Limit its slope smoothly: even at lock on a side hit the 58 mm
    // sleeve cap must fit under the 20 mm strap (sin angle < 20/58).
    const { wrist, elbow } = this
    add(this.knuckle, rotate(this.pointer, gloveBand.centre, wrist), wrist)
    rotate(this.pointer, sleeveLead, elbow)
    const dx = -0.216 + 0.055 * cab.swayRight - wrist.x
    const dy = -0.075 - 0.042 * cab.jolt - wrist.y
    const dz = -0.048 + 0.076 * cab.swayBack - wrist.z
    const along = dx * elbow.x + dy * elbow.y + dz * elbow.z
    const x = dx - along * elbow.x, y = dy - along * elbow.y, z = dz - along * elbow.z
    const pull = 1 / Math.sqrt(0.24 ** 2 + 9 * (x * x + y * y + z * z))
    elbow.x += x * pull
    elbow.y += y * pull
    elbow.z += z * pull
    const reach = 0.294 / Math.sqrt(elbow.x ** 2 + elbow.y ** 2 + elbow.z ** 2)
    elbow.x = wrist.x + reach * elbow.x
    elbow.y = wrist.y + reach * elbow.y
    elbow.z = wrist.z + reach * elbow.z
    this.beamBetween(wrist, elbow, 0.058, 0x353940, rubber)
    axisAngle(Z, cab.swayRight, this.pointer)
    axisAngle(X, -cab.swayBack, this.tilt)
    this.appendTransformed(this.pendant, this.knot, quatMul(this.pointer, this.tilt, this.pointer))
    const angle = 2.2 - 4.4 * Math.min(1, Math.abs(cab.speed) / 50)
    this.rotatedBox(-0.315 - 0.03 * Math.sin(angle), 0.105 + 0.03 * Math.cos(angle), -0.428,
      0.003, 0.073, 0.002, axisAngle(Z, angle, this.pointer), 0xde6735, rubber, powered ? 0.62 : 0)
    out.appendTransformed(this, cab.position, cab.rotation)
    this.count = fixed
    this.touch()
  }

  // The rear hem stays on its hinges. A frontal strike shortens the run
  // on the struck side and throws the crease upwards, exposing the return.
  private bonnet(cab: Cabin, coat: number): void {
    this.box(0, 0.047, -1.195, 1.67, 0.086, 0.213, seal, rubber)
    this.shape(Shape.Cylinder, 0, 0.099, -1.123, 0.032, 1.655, 0.024, seal, rubber, across)
    this.box(0, -0.035, -1.63, 1.73, 0.11, 0.93, recess, rubber)
    // One uninterrupted crown between the shut lines until it folds.
    // Roll the skin over the nose instead of ending two plates on a knife edge.
    const folded = cab.buckle < 0 && cab.stage > 0
    if (!folded) {
      this.shape(Shape.Cylinder, 0, 0.022, -1.609, 0.203, 1.298, 1.162, coat, paint, across)
    }
    for (const side of [-1, 1]) {
      if (!folded) {
        this.shape(Shape.Cylinder, side * 0.653, 0.013, -1.609, 0.206, 0.011, 1.162, recess, rubber, across)
        this.shape(Shape.Cylinder, side * 0.748, 0.013, -1.609, 0.215, 0.18, 1.162, coat, paint, across)
        this.shape(Shape.Ellipsoid, side * 0.817, 0.017, -1.609, 0.166, 0.205, 1.162, coat, paint)
        this.shape(Shape.Ellipsoid, side * 0.569, 0.084, -1.591, 0.151, 0.103, 1.04, coat, paint)
        this.shape(Shape.Ellipsoid, side * 0.392, 0.106, -1.288, 0.033, 0.019, 0.049, seal, rubber)
        this.shape(Shape.Cylinder, side * 0.392, 0.111, -1.273, 0.01, 0.011, 0.005, satin, metal, facing)
        continue
      }
      const hit = cab.stage * (cab.struckSide === side ? 1 : cab.struckSide ? 0.2 : 0.8)
      const knee = -1.69 + hit * 0.044, lift = 0.105 + hit * 0.083
      const end = -2.12 + hit * 0.144
      const press = (z0: number, h0: number, z1: number, h1: number) => {
        const slope = axisAngle(X, Math.atan2(h1 - h0, z0 - z1))
        const span = Math.hypot(z1 - z0, h1 - h0) + 0.005
        const z = (z0 + z1) / 2, h = (h0 + h1) / 2
        this.rotatedBox(side * 0.324, h - 0.018, z, 0.648, 0.036, span, slope, coat, paint)
        this.rotatedBox(side * 0.652, h - 0.012, z, 0.022, 0.02, span, slope, recess, rubber)
        this.rotatedBox(side * 0.771, h - 0.037, z, 0.228, 0.066, span, slope, coat, paint)
        this.shape(Shape.Cylinder, side * 0.603, h - 0.008, z, 0.095, span, 0.039, coat,
          paint, quatMul(slope, facing))
      }
      press(-1.221, 0.112, knee, lift)
      press(knee, lift, end, 0.053 - hit * 0.02)
      if (hit) this.beamBetween(v3(0, lift, knee), v3(side * 0.659, lift - 0.008, knee), 0.013, satin)
      this.shape(Shape.Ellipsoid, side * 0.392, 0.119, -1.288, 0.047, 0.024, 0.065, seal, rubber)
    }
  }

  private mirrors(coat: number): void {
    for (let i = 0; i < cabMirrors.length; i++) {
      const { centre, turn } = cabMirrors[i]
      const round = quatMul(turn, facing)
      const at = (x: number, y: number, z: number) => {
        return add(centre, rotate(turn, v3(x, y, z)))
      }
      if (i) {
        const side = i === 1 ? -1 : 1
        const shell = at(0, 0.003, -0.052), rim = at(0, 0, -0.014)
        // Seat the rubber foot in the door waist. The pivot tucks behind
        // the glass instead of truncating the lower corner of the sightline.
        this.shape(Shape.Cylinder, side * 0.865, 0.121, -0.853, 0.109, 0.057, 0.144, seal, rubber)
        this.shape(Shape.Ellipsoid, side * 0.885, 0.141, -0.853, 0.117, 0.059, 0.132, vinyl, rubber)
        this.beamBetween(v3(side * 0.892, 0.144, -0.853), shell, 0.052, seal, rubber)
        this.shape(Shape.Ellipsoid, shell.x, shell.y, shell.z, 0.229, 0.143, 0.097, coat, paint, turn)
        this.shape(Shape.Cylinder, rim.x, rim.y, rim.z, 0.222, 0.028, 0.133, seal, rubber, round)
      } else {
        this.beamBetween(v3(0, 0.681, -0.457), at(0.034, 0.014, -0.023), 0.022, seal, rubber)
        const box = at(0, 0, -0.017)
        this.rotatedBox(box.x, box.y, box.z, 0.185, 0.072, 0.034, turn, seal, rubber)
        for (const s of [-1, 1]) {
          const cap = at(s * 0.092, 0, -0.017)
          this.shape(Shape.Cylinder, cap.x, cap.y, cap.z, 0.072, 0.034, 0.072, seal, rubber, round)
        }
        const lever = at(0, -0.039, -0.004)
        this.rotatedBox(lever.x, lever.y, lever.z, 0.031, 0.016, 0.014, turn, vinyl, rubber)
      }
    }
  }

  private surround(cab: Cabin, coat: number): void {
    const cloth = cab.scorch ? 0x423931 : 0x777167
    this.mirrors(coat)
    const pad = cab.scorch ? 0x38302b : 0x5e5a53
    // Sweep a stepped A-post section along the actual glass edge. Its
    // local Z points into the compartment, normal to the rake of the pane.
    const rake = axisAngle(X, Math.atan2(0.635, 0.593))
    const lean = Math.atan2(0.11, Math.hypot(0.635, 0.593))
    // Run each moulding past the corner and bury its end in the roof rail.
    for (const s of [-1, 1]) {
      const post = quatMul(rake, axisAngle(Z, s * lean))
      const strip = (x: number, depth: number, w: number, d: number, rgb: number, round = false) => {
        this.shape(round ? Shape.Cylinder : Shape.Box, s * (0.758 + x), 0.429 - depth * 0.731,
          -0.762 + depth * 0.683, w, 1.02, d, rgb, rubber, post)
      }
      strip(0.009, 0.001, 0.04, 0.033, recess)
      strip(0.047, 0.025, 0.075, 0.054, seal)
      strip(0.031, 0.05, 0.052, 0.038, pad, true)
      strip(0.052, 0.05, 0.054, 0.05, cloth)
      strip(0.079, 0.056, 0.034, 0.038, cloth, true)
      strip(0.088, 0.033, 0.02, 0.052, seal, true)
      this.shape(Shape.Cylinder, s * 0.748, 0.689, -0.004, 0.139, 0.786, 0.076, cloth, rubber, facing)
      // Door waist and rolled window channel.
      this.box(s * 0.845, -0.095, -0.339, 0.115, 0.4, 1.54, vinyl, rubber)
      this.box(s * 0.849, 0.117, -0.339, 0.057, 0.028, 1.54, seal, rubber)
      this.box(s * 0.81, 0.102, -0.339, 0.013, 0.012, 1.54, satin, metal)

      // Padded visors riding the headlining. A folded roof pulls one
      // mount down, not the whole windshield or the occupant's horizon.
      const drop = !cab.buckle ? cab.stage * (cab.struckSide === s ? 0.045 : cab.struckSide ? 0 : 0.024) : 0
      const y = 0.688 - drop
      this.box(s * 0.395, 0.697 - drop / 2, -0.43, 0.485, 0.038 + drop, 0.061, seal, rubber)
      this.box(s * 0.398, y, -0.319, 0.467, 0.035, 0.198, pad, rubber)
      this.shape(Shape.Cylinder, s * 0.398, y, -0.417, 0.036, 0.468, 0.039, cloth, rubber, across)
      this.shape(Shape.Cylinder, s * 0.398, y, -0.222, 0.036, 0.468, 0.037, cloth, rubber, across)
      this.box(s * 0.398, y - 0.017, -0.319, 0.456, 0.005, 0.181, cloth, rubber)
      this.box(s * this.knot.x, y - 0.006, this.knot.z, 0.026, 0.041, 0.035, pad, rubber)
      if (s > 0) {
        // Tie the cord under the passenger visor clip, clear of the mirror
        // and its dipping lever even at full swing.
        this.knot.y = y - 0.026
        // A worn parking stub tucked under the visor's elastic keeper.
        const skew = axisAngle(Y, -0.095)
        this.rotatedBox(0.429, y - 0.02, -0.361, 0.143, 0.002, 0.066, skew, 0xb4a58b, rubber)
        this.rotatedBox(0.483, y - 0.021, -0.356, 0.018, 0.001, 0.066, skew, 0x4e6964, rubber)
        this.rotatedBox(0.416, y - 0.021, -0.381, 0.101, 0.001, 0.006, skew, 0x7d4c3a, rubber)
        this.box(0.397, y - 0.022, -0.319, 0.034, 0.006, 0.202, pad, rubber)
      }
    }
    this.box(0, 0.722, -0.067, 1.524, 0.053, 0.836, cloth, rubber)
    this.shape(Shape.Cylinder, 0, 0.694, -0.484, 0.033, 1.497, 0.048, recess, rubber, across)
    this.shape(Shape.Cylinder, 0, 0.698, -0.455, 0.027, 1.469, 0.035, pad, rubber, across)
    this.box(0, 0.686, -0.341, 0.302, 0.058, 0.228, pad, rubber)
    this.box(0, 0.659, -0.336, 0.281, 0.017, 0.211, seal, rubber)
    this.box(0, 0.655, -0.335, 0.275, 0.014, 0.206, vinyl, rubber)
    for (const s of [-1, 1]) {
      this.box(s * 0.086, 0.647, -0.362, 0.074, 0.008, 0.09, recess, rubber)
      this.box(s * 0.086, 0.645, -0.362, 0.067, 0.007, 0.083, 0x8b877c, paint)
      this.box(s * 0.021, 0.646, -0.363, 0.033, 0.014, 0.045, seal, rubber)
      this.box(s * 0.021, 0.639, -0.371, 0.024, 0.003, 0.005, satin, metal)
    }
  }

  private dash(cab: Cabin): void {
    const pad = cab.scorch ? 0x27211f : 0x393d41
    const tilt = axisAngle(X, -0.021)
    this.rotatedBox(0, 0.028, -0.81, 1.66, 0.182, 0.56, tilt, pad, rubber)
    this.shape(Shape.Cylinder, 0, 0.059, -0.531, 0.132, 1.637, 0.118, pad, rubber, across)
    this.box(0, 0.045, -0.517, 1.63, 0.108, 0.106, seal, rubber)
    this.box(0, 0.09, -0.461, 1.591, 0.008, 0.009, satin, metal)
    this.box(0, 0.066, -0.464, 1.591, 0.037, 0.012, 0x614430, Material.Wood)
    this.registers(pad)
    // Crown the passenger bolster between the demister and the rolled
    // edge. Its shallow welt sits proud of the curve, not on the flat deck.
    this.shape(Shape.Cylinder, 0.407, 0.078, -0.622, 0.136, 0.468, 0.385, seal, rubber, across)
    this.shape(Shape.Cylinder, 0.407, 0.079, -0.622, 0.138, 0.461, 0.372, pad, rubber, across)
    this.shape(Shape.Cylinder, 0.407, 0.144, -0.571, 0.006, 0.46, 0.009, seal, rubber, across)
    this.shape(Shape.Cylinder, 0.407, 0.144, -0.564, 0.004, 0.46, 0.005, 0x73675b, rubber, across)
    this.box(0.407, 0.093, -0.485, 0.114, 0.031, 0.034, recess, rubber)
    this.box(0.407, 0.094, -0.467, 0.084, 0.015, 0.008, satin, metal)
    for (const s of [-1, 1]) {
      const x = s * 0.306
      this.box(x, 0.115, -0.974, 0.488, 0.006, 0.058, 0x515355, rubber)
      this.box(x, 0.118, -0.974, 0.47, 0.003, 0.043, recess, rubber)
      this.box(x, 0.12, -0.974, 0.47, 0.004, 0.005, vinyl, rubber)
      for (let i = -4; i <= 4; i++)
        this.box(x + 0.049 * i, 0.12, -0.974, 0.003, 0.005, 0.045, vinyl, rubber)
      // Shallow circular grille let into each corner of the crash pad.
      this.shape(Shape.Cylinder, s * 0.697, 0.12, -0.822, 0.122, 0.006, 0.122, 0x585854, rubber, tilt)
      this.shape(Shape.Cylinder, s * 0.697, 0.122, -0.822, 0.115, 0.005, 0.115, recess, rubber, tilt)
      for (let i = -4; i <= 4; i++) {
        const z = 0.012 * i
        this.rotatedBox(s * 0.697, 0.125 + z * 0.021, -0.822 + z,
          2 * Math.sqrt(0.055 ** 2 - z * z), 0.004, 0.007, tilt, vinyl, rubber)
      }
    }
    // Soft binnacle, hood lip and two deeply shaded dials. The passenger
    // lens catches their upper arcs past the outboard edge of the wheel.
    this.shape(Shape.Ellipsoid, -0.402, 0.098, -0.728, 0.581, 0.218, 0.475, vinyl, rubber)
    this.shape(Shape.Cylinder, -0.402, 0.093, -0.558, 0.555, 0.19, 0.234, vinyl, rubber, facing)
    this.shape(Shape.Cylinder, -0.402, 0.087, -0.453, 0.532, 0.028, 0.223, seal, rubber, facing)
    this.shape(Shape.Cylinder, -0.402, 0.082, -0.449, 0.512, 0.023, 0.212, recess, rubber, facing)
    const glow = cab.scorch || cab.stage ? 0 : 0.42
    for (const x of [-0.489, -0.315]) {
      this.shape(Shape.Cylinder, x, 0.105, -0.438, 0.152, 0.01, 0.152, satin, metal, facing)
      this.shape(Shape.Cylinder, x, 0.105, -0.434, 0.146, 0.006, 0.146, recess, rubber, facing)
      this.shape(Shape.Cylinder, x, 0.105, -0.427, 0.018, 0.009, 0.018, vinyl, metal, facing)
      for (let i = -10; i <= 10; i++) {
        const a = 0.22 * i
        this.rotatedBox(x - 0.063 * Math.sin(a), 0.105 + 0.063 * Math.cos(a), -0.43,
          0.0024, i % 2 ? 0.005 : 0.012, 0.002, axisAngle(Z, a), 0xc9c3ab, rubber, glow)
      }
    }
    // The rolled rim returns to the column through the horn bar.
    this.beamBetween(v3(-0.402, -0.045, -0.536), v3(-0.402, 0.054, -0.294), 0.091, seal, rubber)
  }

  // The rising centre duct ends in two louvred registers. Lay out the
  // face in its own canted plane; the far end dies into the dash top.
  private registers(pad: number): void {
    const rake = axisAngle(X, -0.225), end = quatMul(rake, facing)
    const origin = v3(0.018, 0.152, -0.577)
    const at = (x: number, y: number, z: number) => {
      const p = rotate(rake, v3(x, y, z))
      return add(origin, p, p)
    }
    const panel = (span: number, h: number, d: number, z: number, color: number, finish = rubber) => {
      const p = at(0, 0, z)
      this.rotatedBox(p.x, p.y, p.z, span, h, d, rake, color, finish)
      for (const s of [-1, 1])
        this.shape(Shape.Cylinder, p.x + s * span / 2, p.y, p.z, h, d, h, color, finish, end)
    }
    panel(0.242, 0.086, 0.34, -0.17, pad)
    panel(0.242, 0.076, 0.009, 0.004, seal)
    panel(0.242, 0.066, 0.004, 0.01, 0x827c72, metal)
    panel(0.242, 0.061, 0.004, 0.013, recess)
    const vane = quatMul(rake, axisAngle(X, 0.22))
    for (const side of [-1, 1]) {
      for (let i = -2; i <= 2; i++) {
        const w = 0.123 - 0.003 * i * i
        const p = at(side * (0.025 + w / 2), i * 0.011, 0.02)
        this.rotatedBox(p.x, p.y, p.z, w, 0.003, 0.011, vane, 0x444648, rubber)
      }
      const tab = at(side * 0.078, 0, 0.027)
      this.rotatedBox(tab.x, tab.y, tab.z, 0.03, 0.01, 0.01, rake, seal, rubber)
      const grip = at(side * 0.078, 0, 0.033)
      this.rotatedBox(grip.x, grip.y, grip.z, 0.026, 0.004, 0.003, rake, satin, metal)
    }
    const button = at(0, 0, 0.021)
    this.shape(Shape.Cylinder, button.x, button.y, button.z, 0.043, 0.014, 0.043, vinyl, rubber, end)
    const key = at(0, 0, 0.03)
    this.shape(Shape.Cylinder, key.x, key.y, key.z, 0.036, 0.007, 0.036, 0x99251c, paint, end)
    const a = at(-0.01, -0.006, 0.034), b = at(0, 0.011, 0.034), c = at(0.01, -0.006, 0.034)
    this.beamBetween(a, b, 0.002, 0xf5c3a4, rubber, Shape.Box)
    this.beamBetween(b, c, 0.002, 0xf5c3a4, rubber, Shape.Box)
    this.beamBetween(c, a, 0.002, 0xf5c3a4, rubber, Shape.Box)
  }

  // +X is radially out, +Y runs toward the index finger and +Z faces
  // the driver. Build on the rim centreline, not on the column axis.
  private driver(): void {
    const g = this.glove, hide = 0x594940, suede = 0x352e29
    const back = axisAngle(Y, Math.PI / 4)
    g.shape(Shape.Ellipsoid, -0.023, 0.017, 0.017, 0.026, 0.082, 0.027, suede, rubber,
      quatMul(axisAngle(Y, 0.46), axisAngle(X, -0.76)))
    // Fan the metacarpals from the heel to a staggered arch. The index
    // climbs over the thumb web; the little finger turns under early.
    const finger = (y: number, width: number, rise: number, curl: number, fan: number) => {
      const x = Math.sqrt(purchase.x ** 2 - y * y) - purchase.x
      const depth = width + 0.006
      const ridge = g.shape(Shape.Ellipsoid, x + 0.008, y - 0.022 * Math.tan(fan), 0.03 + rise,
        0.074, width + 0.01, depth, hide, rubber, quatMul(back, axisAngle(Z, fan)))
      this.tendons.push({ offset: ridge * g.stride + 6, depth })
      g.shape(Shape.Ellipsoid, x + 0.0245, y, rise, width, width, 0.05 + 2 * rise,
        hide, rubber, axisAngle(Y, curl))
      g.shape(Shape.Ellipsoid, x + 0.006, y, -0.0145 - 0.5 * width, 0.048, width * 0.95, width,
        suede, rubber, axisAngle(Y, -0.31))
    }
    finger(0.03, 0.022, 0.005, -0.23, 0.45)
    finger(0.009, 0.023, 0.007, -0.18, 0.32)
    finger(-0.011, 0.021, 0.005, -0.13, 0.18)
    finger(-0.029, 0.018, 0.002, -0.06, 0.025)
    const { centre: cuff, turn: band, size } = gloveBand
    g.shape(Shape.Ellipsoid, -0.009, -0.023, 0.054, 0.061, 0.05, 0.033,
      hide, rubber, quatMul(back, axisAngle(Z, 0.62)))
    g.shape(Shape.Cylinder, cuff.x, cuff.y, cuff.z, size.x, size.y, size.z, 0x251f1b, rubber, band)
    const snap = add(cuff, rotate(band, gloveBand.snap))
    g.shape(Shape.Cylinder, snap.x, snap.y, snap.z, 0.01, 0.004, 0.01, 0x967962, metal,
      quatMul(band, quatMul(axisAngle(Y, 0.74), facing)))
  }

  private handwheel(): void {
    const wheel = this.rotor
    // The spokes land in the inner quadrant, clear of the thumb as the
    // wheel slides through the grip. Keep the hub on the column.
    wheel.box(0, 0, -0.006, 0.339, 0.035, 0.021, seal, rubber)
    wheel.box(0, -0.084, -0.006, 0.038, 0.171, 0.021, seal, rubber)
    wheel.box(0, 0, 0.023, 0.163, 0.069, 0.038, vinyl, rubber)
    wheel.box(0, 0, 0.043, 0.044, 0.012, 0.003, satin, metal)
    // Carry each round section out to the mitre at its *outer* radius.
    // End-to-end centre lines leave daylight between the grips at every turn.
    const half = Math.PI / 40
    const radius = 0.18 * Math.cos(half)
    for (let i = 0; i < 40; i++) {
      const a = (2 * i + 1) * half
      const grip = Math.abs(Math.sin(a)) < 0.59
      const width = grip ? 0.038 : 0.035
      const span = (2 * radius + width) * Math.tan(half)
      wheel.shape(Shape.Cylinder, -radius * Math.cos(a), radius * Math.sin(a), 0, width, span, width,
        grip ? 0x2e2c2b : 0x48332a, grip ? rubber : Material.Wood, axisAngle(Z, -a))
      // Bound leather returns and narrow ferrules at the four wood joints.
      if (i % 20 === 4 || i % 20 === 16) {
        const b = 2 * i * half
        const x = -0.18 * Math.cos(b), y = 0.18 * Math.sin(b)
        const turn = axisAngle(Z, -b)
        wheel.shape(Shape.Cylinder, x, y, 0, 0.04, 0.009, 0.04, seal, rubber, turn)
        wheel.shape(Shape.Cylinder, x, y, 0, 0.0406, 0.0024, 0.0406, 0x998671, metal, turn)
      }
    }
  }
}
