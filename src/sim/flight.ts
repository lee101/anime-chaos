import {
  axisAngle,
  clamp,
  cross,
  distance,
  length,
  lerp3,
  quat,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { STEP, waterLevel } from '../core/world'
import type { World } from '../core/world'
import { Caldera } from './caldera'
import type { Animal } from './combat'

// Caldera's hanging breastplate, below and behind the neck pivot.
const KEEL = v3(0, 24.8, -3.4)

function pulse(t: number, peak: number, end: number): number {
  return smoothstep(0, peak, t) * (1 - smoothstep(peak, end, t))
}

// The motor owns translation and yaw. These are the remaining two angular
// degrees of freedom of the suspended trunk, and the free limbs' lag behind it.
export class Flight {
  private readonly broad?: Caldera['supports']
  private readonly lag = v3()
  private readonly tilt = v3()
  private readonly arrest = v3()
  private readonly momentum = v3()
  private readonly rate = v3()
  private readonly strain = v3()
  private readonly wave = v3()
  private readonly target = v3()
  private readonly turn = quat()
  private launchTick = -Infinity
  private landTick = -Infinity
  private wallTick = -Infinity
  private lift = 0
  private side = 0
  private speed = 0
  private bank = 0
  private flare = 0
  private prepare = 0
  private landing = 0
  private slam = 0
  private shield = 0
  private readonly period: number
  private readonly spring: number
  private readonly damping: number
  private plant = 0
  private purchase = 1
  private skid = 0
  private braking = 0
  private lead = 0
  private twist = 0
  private shear = 0
  private tailDrop = 0
  private tailCheck = 0
  private load = 0
  private shoulder = 0
  private sight = 0
  private drag = 0
  private shifted = -Infinity
  tailFree = true

  constructor(
    private readonly w: World,
    private readonly animal: Animal,
  ) {
    if (animal instanceof Caldera) this.broad = animal.supports
    // A long forequarter has to unload two pairs of bearings in sequence.
    this.period = this.broad ? 1.65 : w.options.titan === 'nacre' ? 1.05 : 1.28
    const frequency = 8 / this.period
    this.spring = frequency * frequency * STEP
    this.damping = Math.exp(-1.22 * frequency * STEP)
  }

  launch(at: V3, j: V3, share: number): void {
    const { player: p, tick } = this.w
    const { pivots } = this.animal.pose
    this.launchTick = tick
    this.landTick = this.wallTick = -Infinity
    this.load = this.shoulder = this.drag = this.slam = this.twist = this.shear = this.plant = 0
    this.lift = p.velocity.y
    this.purchase = 1
    this.skid = this.braking = this.lead = 0
    set(this.rate, 0, 0, 0)
    set(this.strain, 0, 0, 0)
    this.bank = this.flare = this.prepare = this.landing = 0
    // The haunches and legs initially hang back. Measure leverage from
    // their centre of resistance, not from the origin on the pavement.
    const r = lerp3(pivots[B.Pelvis], pivots[B.Spine], 0.42, this.target)
    r.y -= 0.4 * (r.y - p.position.y)
    sub(at, r, r)
    const dv = scale(j, share, this.lag)
    dv.y = this.lift
    const m = cross(r, dv, this.tilt)
    // Exchange has already transferred m.y into the root spin. The short
    // elastic recoil in the ribs is distinct from this free angular motion.
    m.y = 0
    const moment = length(m)
    this.speed = moment / (this.broad ? 390 : 245)
    scale(m, 1 / Math.max(0.01, moment), m)
    dv.y = 0
    scale(dv, -1 / Math.max(1, length(dv)), dv)
    const c = Math.cos(p.yaw),
      s = Math.sin(p.yaw)
    this.side = Math.sign(r.x * c + r.z * s || dv.x * c + dv.z * s || 1)
  }

  // Project the arriving momentum onto the actual support polygon. A pad
  // still descending over a hole, or a palm stopped by a wall, has no vote.
  // In particular Caldera's grips measure the *previous* tick, so at first
  // contact test the solved print rather than choosing the first of four zeros.
  private bearing(dx: number, dz: number): number {
    const { pose, supports } = this.animal
    const { position, yaw } = this.w.player
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const span = this.broad ? 17 : 7
    let total = 0,
      side = 0,
      moment = 0,
      grip = 0
    for (let i = 0; i < supports.length; i++) {
      const { at, bearingWeight } = supports[i]
      let weight = bearingWeight
      if (this.broad) {
        const pad = this.broad[i]
        if (!pad.seated || pad.support === -Infinity) continue
        const pin = pose.point(pad.bone + 2, pad.marker, this.target)
        weight = 1 - smoothstep(0.04, 0.42, distance(pin, at))
      }
      if (!weight) continue
      const x = at.x - position.x,
        z = at.z - position.z
      const edge = (x * dx + z * dz) / span
      weight *= clamp(1 + edge + 0.24 * (at.y - position.y), 0.1, 2.4)
      const terrain = this.w.terrain
      const bed = terrain.height(at.x, at.z)
      const surface = at.y > bed + 0.6 ? 'deck' : terrain.surface(at.x, at.z)
      const soft = surface === 'sand' || waterLevel(this.w, at.x, at.z) > at.y
      grip += weight * (soft ? 0.52 : surface === 'rubble' ? 0.73 : 1)
      side += weight * clamp((x * c + z * s) / span, -1, 1)
      moment += weight * (x * dz - z * dx)
      total += weight
    }
    if (!total) return 0
    this.plant = side / total
    this.purchase = grip / total
    return moment / total
  }

  land(at: Readonly<V3>, shock: number, velocity = this.w.player.velocity): void {
    const { position, yaw } = this.w.player
    this.landTick = this.w.tick
    this.plant = Math.sign(
      (at.x - position.x) * Math.cos(yaw) + (at.z - position.z) * Math.sin(yaw),
    )
    const speed = Math.hypot(velocity.x, velocity.z)
    const gain = 1 / Math.max(10, speed)
    const v = set(this.momentum, velocity.x * gain, 0, velocity.z * gain)
    // A downward hammer loads the pad below the patch even when there
    // is no horizontal impulse. For a free fall the lateral reaction acts
    // through the pressure centre, not whichever foot won a height tie.
    const down = this.lift ? 0 : clamp(-velocity.y / 8, 0, 1) / (this.broad ? 17 : 7)
    let lever = this.bearing(v.x + down * (at.x - position.x), v.z + down * (at.z - position.z))
    if (!this.lift) {
      this.side = Math.sign(this.plant || 1)
      const { x, z } = this.animal.pose.pivots[B.Spine]
      lever = (at.z - z) * v.x - (at.x - x) * v.z
    }
    this.shear = clamp(lever / (this.broad ? 24 : 13), -1, 1)
    this.landing = Math.min(1, shock * (this.broad ? 0.74 : 0.6))
    // Friction at touchdown can check at most mu times the normal impulse.
    // The residual carries the joints over the print as the pad takes load.
    // This is only the extra normal impulse from arresting the descent.
    // The motor already pays for braking under ordinary body weight.
    this.braking = this.lift ? clamp(-velocity.y * this.purchase, 0, speed) : 0
    this.skid = this.lift ? Math.min(1, (speed - this.braking) / 14) : 0
    this.lead = this.plant
    this.tailDrop = v.x * Math.cos(yaw) + v.z * Math.sin(yaw) + this.shear
  }

  wall(nx: number, nz: number, shock: number): void {
    this.wallTick = this.w.tick
    set(this.arrest, nx, 0, nz)
    const { yaw } = this.w.player
    this.tailCheck = nx * Math.cos(yaw) + nz * Math.sin(yaw)
    if (this.animal.grounded) this.bearing(nx, nz)
    if (!this.lift) this.side = Math.sign(this.plant || 1)
    this.slam = Math.min(1, shock * 0.56)
  }

  // Signed eccentricity of the patch which actually checked the motor.
  // This is elastic shear in the shoulders; the root already received J.
  contact(at: V3): void {
    const { pivots } = this.animal.pose
    const { x, z } = pivots[B.Spine]
    const lever = (at.x - x) * this.arrest.z - (at.z - z) * this.arrest.x
    this.twist = clamp(lever / (this.broad ? 24 : 13), -1, 1)
    // A low parapet trips the trunk over it; a high lintel holds the
    // shoulders back. The yaw impulse already went into the motor.
    const kick = this.slam * clamp((pivots[B.Chest].y - at.y) / 14, -1, 1) * 1.75
    this.rate.x += this.arrest.z * kick
    this.rate.z -= this.arrest.x * kick
  }

  // Transfer the finite touchdown impulse through the pads as they take
  // load. Never pay an airborne share later, or restore a component of
  // velocity that a wall has already removed. Called once per gait tick.
  private catchStep(age: number, weight: number): void {
    const { rate, strain, period } = this
    const stroke = (this.broad ? 0.2 : 0.15) * period
    if (this.braking && weight && age <= stroke + STEP) {
      const v = this.w.player.velocity
      const speed = Math.hypot(v.x, v.z)
      const closing = v.x * this.momentum.x + v.z * this.momentum.z
      if (closing > 0) {
        // A biped can vault over one foot. Caldera's trailing haunches
        // cannot also spend the share of a forepaw held off by a wall.
        const load = this.broad ? weight / this.broad.length : Math.min(1, weight)
        const take = smoothstep(0, stroke, age) - smoothstep(0, stroke, age - STEP)
        const debit = Math.min(closing, this.braking * load * take)
        const dx = (v.x / speed) * debit,
          dz = (v.z / speed) * debit
        v.x -= dx
        v.z -= dz
        // Angular velocity from the braking couple h*dv / radius².
        const height = this.animal.pose.rest[B.Spine].y
        const gain = height / (this.broad ? 390 : 245)
        rate.x += dz * gain
        rate.z -= dx * gain
      }
    }
    // The upper mass continues past the pins, then the opposing shoulder
    // unwinds. Leave the elastic recoil at the impact patch to Articulation.
    const { spring, damping } = this
    rate.x = (rate.x - strain.x * spring) * damping
    rate.z = (rate.z - strain.z * spring) * damping
    strain.x += rate.x * STEP
    strain.z += rate.z * STEP
  }

  // Called before gait IK. Vertical and horizontal arrests may be on
  // adjacent ticks. Load the same knees, not two additive displacements.
  get compression(): number {
    const ground = (this.w.tick - this.landTick) * STEP
    const wall = (this.w.tick - this.wallTick) * STEP
    const release = this.period * (1.15 - 0.15 * this.purchase + 0.12 * this.skid)
    const stroke = Math.min(6, (5.9 + this.skid) * this.landing)
    // Start compression with incoming velocity, not a second ease-in
    // from rest. Keep the same peak, unloading curve and drive threshold.
    const peak = this.broad ? 0.21 : 0.18
    const drop = stroke * this.stroke(ground, peak, release)
    const check = 5.4 * this.slam * this.stroke(wall, 0.255, release)
    // Elastic work scales with deflection squared. As the knees close,
    // only the remaining fraction of their stroke can absorb a second hit.
    return Math.sqrt(drop * drop + check * check * (1 - (drop / 6) ** 2))
  }

  private stroke(age: number, peak: number, release: number): number {
    return age < peak ? Math.sin((Math.PI * 0.5 * age) / peak) : 1 - smoothstep(peak, release, age)
  }

  hipRoll(yaw: number, pelvis: V3): number {
    // On the contact frame the gait has cleared launched but Poise.land
    // still awaits the solved print. Carry the last bank through that frame.
    const age = (this.w.tick - this.landTick) * STEP
    const coast = this.launchTick > this.landTick ? 1 : 1 - smoothstep(0, 0.21, age)
    const bank = this.tilt.z * Math.cos(yaw) - this.tilt.x * Math.sin(yaw)
    const { tick, player } = this.w
    if (this.shifted !== tick) {
      // The common suspension can run the pelvis solve twice. Translate
      // only on its first pass, before either leg's reach is evaluated.
      this.shifted = tick
      const wall = (tick - this.wallTick) * STEP
      const c = Math.cos(player.yaw),
        s = Math.sin(player.yaw)
      const drop = this.landing * pulse(age, 0.23, this.period)
      const check = this.slam * pulse(wall, 0.25, this.period)
      this.load = Math.max(drop, check)
      let left = 0,
        right = 0
      if (this.load && this.animal.grounded) {
        // Transfer to the remaining print as the other foot peels off.
        for (let i = 0; i < this.animal.supports.length; i++) {
          const weight = this.animal.supports[i].bearingWeight
          if (i & 1) right += weight
          else left += weight
        }
        const carry = (right - left) / Math.max(1, left + right)
        const follow = 0.095 * smoothstep(0.12, 0.43, Math.min(age, wall))
        this.plant += follow * (carry - this.plant)
        const shift = (this.broad ? 2.05 : 1.45) * this.plant * this.load
        const travel = 1.35 - 0.6 * this.purchase
        const slide = drop * (travel + 1.6 * this.skid)
        pelvis.x += shift * c + slide * this.momentum.x + travel * check * this.arrest.x
        pelvis.z += shift * s + slide * this.momentum.z + travel * check * this.arrest.z
      }
      if (this.braking || this.slam) this.catchStep(age, left + right)
    }
    // The feet square up to land while the upper body is still rotating.
    const square = 1 - (this.broad ? 0.97 : 0.58) * this.prepare
    return 0.27 * this.bank * square * coast * bank - 0.14 * this.plant * this.load
  }

  knee(side: number): number {
    return this.load * (0.16 * side + (0.115 + 0.12 * this.skid) * this.plant)
  }

  // Bias muscle targets, not the solved tail. Each link keeps the gait's
  // bounded slew and any deflection imposed by the ground or a facade.
  trail(bone: B): V3 | undefined {
    if (!this.tailFree || this.w.player.launched) return
    const u = (bone - B.Tail0) / (B.Paddle - B.Tail0)
    const lag = (0.08 + 0.57 * u) * this.period
    const ground = (this.w.tick - this.landTick) * STEP - lag
    const wall = (this.w.tick - this.wallTick) * STEP - lag
    const drop = this.landing * pulse(ground, 0.26, this.period)
    const check = this.slam * pulse(wall, 0.27, this.period)
    if (!drop && !check) return
    // Keep the impact azimuth, not the heading of a later recovery step.
    const shear = this.tailDrop * drop + (this.tailCheck + this.twist) * check
    const gain = (0.45 + 0.55 * u) * (this.broad ? 0.8 : 1) * (1 + 0.4 * this.skid)
    return set(
      this.wave,
      -0.105 * gain * Math.max(drop, check),
      -0.19 * gain * shear,
      0.16 * gain * shear,
    )
  }

  // The uncoiling of the shield cannot hit a rival a second time. Resolve
  // the physical overlap as usual but price only the approaching body.
  approach(speed: number, normal: V3): number {
    if (!this.load && !this.drag) return speed
    const v = this.w.player.velocity
    return Math.min(speed, -(v.x * normal.x + v.y * normal.y + v.z * normal.z))
  }

  // A loaded knuckle is a support constraint, not a swinging weapon.
  // The measured weight already excludes missed pins and blocked wrists.
  seated(upper: B): boolean {
    if (!this.broad || !this.animal.grounded) return false
    return this.broad[upper === B.LeftUpperArm ? 0 : 1].bearingWeight > 0.95
  }

  // A wall can hold the forearm metres away from its planned print. Keep
  // that unweighted hand above the deck under it, not the missed pin.
  clearPalm(upper: B): void {
    if (!this.broad) return
    const pad = this.broad[upper === B.LeftUpperArm ? 0 : 1]
    const { pose } = this.animal
    const wrist = upper + 2
    const { x, y, z } = pose.point(wrist, pad.marker, this.target)
    const floor = Math.max(
      this.w.terrain.height(x, z),
      this.w.structures.bearingHeight(x, z, Math.min(y + 1.5, this.w.player.position.y + 0.75)),
    )
    if (y >= floor) return
    const hand = pose.pivots[wrist]
    pose.reachArm(upper, set(this.target, hand.x, hand.y + floor - y, hand.z))
  }

  // Both gaits advance gravity before solving the leg. Withdraw the
  // offsets before the nominal touchdown; a higher bearing takes ownership
  // immediately. Never displace the gait's world pins or extend a link.
  private gather(side: number): number {
    const phase = 1 - this.w.player.velocity.y / this.lift
    const near = side === this.side
    return this.lift * (near ? 0.71 : 0.32) * pulse(phase, near ? 0.88 : 1.05, near ? 1.91 : 1.73)
  }

  leg(thigh: B, target: V3, yaw: number): void {
    const side = thigh === B.LeftThigh ? -1 : 1
    if (!this.w.player.launched) {
      if (!this.broad && this.skid && this.animal.grounded) this.dragToe(side, target, yaw)
      return
    }
    let fold = this.gather(side)
    if (this.w.player.velocity.y < 0 && fold) {
      // A raised roof may catch the animal earlier than the release
      // elevation predicts. Unfold against the remaining fall distance.
      const { x, z } = target
      const sole = target.y - this.animal.pose.rest[thigh + 2].y
      const bed = Math.max(this.w.terrain.height(x, z), this.w.structures.bearingHeight(x, z, sole))
      fold = Math.min(fold, 3.2 * Math.max(0, sole - bed))
    }
    const spread = side * 0.38 * fold
    target.x += this.lag.x * fold + spread * Math.cos(yaw)
    target.y += fold
    target.z += this.lag.z * fold + spread * Math.sin(yaw)
  }

  // The first unweighted recovery step is a low drag, not a sprint
  // stride. Work in ankle-target space before the two-link solve. Probe
  // both ends of the displaced print; keep the normal arc over a lip.
  private dragToe(side: number, target: V3, yaw: number): void {
    const pad = this.animal.supports[side < 0 ? 0 : 1]
    if (pad.bearingWeight) return
    const { w } = this
    const age = (w.tick - this.landTick) * STEP
    const drag = this.skid * pulse(age, 0.16, 0.53 * this.period)
    if (!drag) return
    const lift = pad.at.y - w.player.position.y
    const travel = drag * smoothstep(0, 3, lift)
    if (!travel) return
    const x = pad.at.x - 2.6 * travel * this.momentum.x
    const z = pad.at.z - 2.6 * travel * this.momentum.z
    const s = Math.sin(yaw),
      c = Math.cos(yaw)
    const back = w.options.titan === 'nacre' ? -3 : -1.7
    const tip = w.options.titan === 'nacre' ? 2.5 : 9
    let floor = w.player.position.y
    for (let i = 0; i < 2; i++) {
      const d = i ? tip : back
      const px = x + d * s,
        pz = z - d * c
      floor = Math.max(
        floor,
        w.terrain.height(px, pz),
        w.structures.supportHeight(px, pz, pad.at.y + 1),
      )
    }
    const room = pad.at.y - floor
    const slip = travel * smoothstep(0.3, 1.3, room)
    target.x -= 2.6 * slip * this.momentum.x
    target.z -= 2.6 * slip * this.momentum.z
    target.y -= 0.78 * slip * room
  }

  // The long jaw can sweep into the road faster than the neck alone
  // can yield. Reserve its depth before the two spine swings and wrist IK.
  // Project only the down-going component, preserving twist and side roll.
  private clearance(axis: V3, point: V3, radius: number): void {
    const { position } = this.w.player
    const { pivots } = this.animal.pose
    const hinge = lerp3(pivots[B.Spine], pivots[B.Chest], 0.25, this.wave)
    const arm = sub(point, hinge, hinge)
    const rise = axis.z * arm.x - axis.x * arm.z
    // Second-order arc: yaw can turn a side bank into additional pitch.
    const curve =
      axis.y * (axis.x * arm.x + axis.z * arm.z) - arm.y * (axis.x * axis.x + axis.z * axis.z)
    const x = point.x + axis.y * arm.z - axis.z * arm.y
    const z = point.z + axis.x * arm.y - axis.y * arm.x
    const floor = Math.max(
      this.w.terrain.height(x, z),
      this.w.structures.bearingHeight(x, z, position.y + 0.75),
    )
    const depth = floor + radius - point.y - rise - 0.5 * curve
    if (depth <= 0) return
    const turn = depth / Math.max(25, arm.x * arm.x + arm.z * arm.z)
    axis.x -= arm.z * turn
    axis.z += arm.x * turn
  }

  // The free trunk already receives the full angular impulse. A rib
  // bending mode needs time to propagate past the heavy forequarter;
  // blending at the hinge avoids applying the initial kick twice there.
  transfer(): number {
    return smoothstep(0, 0.13 * this.period, (this.w.tick - this.launchTick) * STEP)
  }

  // Called after the gait has resolved any real bearing. The claws open
  // behind the impulse, then reach out to catch the falling mass. The head
  // and shoulders keep travelling after the knees have taken the first load.
  trunk(axis: V3): number {
    const { player: p, tick } = this.w
    const ground = (tick - this.landTick) * STEP
    const wall = (tick - this.wallTick) * STEP
    if (!p.launched && Math.min(ground, wall) >= 1.65 * this.period) {
      this.animal.pose.flight = undefined
      return 0
    }
    if (p.launched) {
      const age = (tick - this.launchTick) * STEP
      const cap = this.broad ? 0.47 : 0.86
      // A reach for the ground is not an angular arrest. Keep integrating
      // the release moment until a real bearing starts to brake the trunk.
      const fall = -p.velocity.y / this.lift
      this.prepare = smoothstep(-0.1, 0.83, fall)
      this.bank = cap * Math.tanh(this.speed * age / cap)
      this.flare = smoothstep(0.03, 0.48, age) * Math.min(1, this.lift / 5)
    }
    const air = p.launched ? 1 : 1 - smoothstep(0, 0.32, ground)
    const carry = p.launched ? 1 : 1 - smoothstep(0.04, 0.38 + 0.12 * this.skid, ground)
    // Reach down with the leading shoulder. Caldera needs more pitch
    // correction for its long forequarter, not a level pair of knuckles.
    const lean = carry * this.bank * (1 - 0.14 * this.prepare)
    const fold = this.landing * pulse(ground - 0.055, 0.27, this.period)
    const slam = this.slam * pulse(wall, 0.31, this.period)
    const sag = Math.max(fold, slam)
    this.shoulder = sag * this.plant
    this.drag = Math.max(
      this.landing * pulse(ground - 0.14, 0.33, this.period),
      this.slam * pulse(wall - 0.105, 0.37, this.period),
    )
    const c = Math.cos(p.yaw),
      s = Math.sin(p.yaw)
    // The sternum overruns the hips, then turns out of the loaded shoulder.
    // Leave the free recoil on the normal to Yield; do not pay it twice.
    const reach = this.bank * carry * this.prepare
    const level = (this.tilt.x * c + this.tilt.z * s) * reach
    // A banking thorax sweeps the snout sideways. Keep the skull tracking
    // ahead of the landing pad as the near shoulder rolls underneath it.
    this.sight = (this.tilt.z * c - this.tilt.x * s) * reach * 0.08
    // Let the forequarter buckle into its long wheelbase as the first
    // bearings take up the landing. No extra moment before contact.
    const brace = this.broad ? this.skid * pulse(ground, 0.18, 0.54 * this.period) : 0
    const pitch = this.broad
      ? -0.135 * brace - 0.195 * sag - 0.45 * level
      : -0.4 * sag - 0.22 * level
    const roll = -(0.19 + 0.18 * this.skid + 0.09 * slam) * this.shoulder
    axis.x += this.tilt.x * lean + pitch * c - roll * s + this.strain.x
    axis.z += this.tilt.z * lean + pitch * s + roll * c + this.strain.z
    // Keep winding about the original support as the other knee comes
    // through, then counterturn over the new centre of pressure.
    const wind = this.skid * (this.lead * fold - this.plant * this.drag)
    axis.y +=
      this.twist * slam * 0.32 +
      this.shear * fold * 0.24 -
      this.plant * this.drag * 0.16 +
      0.3 * wind
    if (this.broad && (lean || sag)) {
      // Leave room for the tusks and the collar's independent wall
      // deflection (a 20 m neck with up to 0.27 rad of travel).
      const collar = this.slam * pulse(wall, 0.16, this.period)
      this.clearance(axis, p.mouth, 10.5 + 5.4 * collar)
      this.clearance(axis, this.animal.pose.point(B.Chest, KEEL, this.target), 11.25)
    }
    this.shield = Math.max(air * this.flare, 0.79 * sag, 0.65 * this.drag)
    return lean + 0.18 * brace + 0.31 * sag
  }

  // Stabilise the eye line over a rolling shoulder. The head dips after
  // the hip checks, then lifts to sight the opponent before the hips rise.
  balance(axis: V3): void {
    axis.y -= this.sight
    if (!this.load && !this.drag) return
    const { yaw } = this.w.player
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const lift = 0.25 * this.drag - 0.11 * this.load
    const level = 0.125 * this.shoulder
    axis.x += lift * c - level * s
    axis.z += lift * s + level * c
  }

  arm(upper: B, side: number): void {
    const { target, w } = this
    if (!this.shield) return
    const { pose } = this.animal
    const wrist = pose.pivots[upper + 2]
    const { yaw } = w.player
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    if (this.broad) {
      if (!w.player.launched) {
        // The elbow folds out around the shoulder-wrist line. Rotating
        // only the two links leaves the seated digits completely still.
        if ((this.load || this.drag) && this.seated(upper)) {
          sub(wrist, pose.pivots[upper], target)
          // The leading knuckle takes weight first; the far elbow follows
          // when the pressure wave crosses the still-seated forequarter.
          const lead = side * this.lead
          const age = (w.tick - this.landTick) * STEP - 0.09 * (1 - lead)
          const catchLoad = this.skid * pulse(age, 0.16, 0.7 * this.period) * (1 + lead)
          const spread = -side * (0.24 * this.drag + 0.12 * side * this.shoulder + 0.23 * catchLoad)
          pose.turn(upper, upper + 1, axisAngle(target, spread, this.turn))
        }
        return
      }
      // Opposite pairs: the long forequarter trails with the other hind
      // leg. Keep the palm level so the existing pad solve can take over.
      const lift = this.gather(-side)
      target.x = wrist.x + lift * (this.lag.x + side * c)
      target.y = wrist.y + 1.75 * lift
      target.z = wrist.z + lift * (this.lag.z + side * s)
      pose.reachArm(upper, target)
      return
    }
    const shoulder = pose.pivots[upper]
    const guard = side === this.side
    const catchUp = this.lift ? this.prepare : 1
    const spread = side * ((guard ? 2 + 7 * catchUp : 15) + 3 * this.drag)
    const forward = (guard ? 15 - 5 * catchUp : 4 + 7 * catchUp) - side * this.shoulder * 6
    const trail = (guard ? 3 : 8) * (1 - catchUp)
    // Keep Nacre's longer hooks clear of the floor through the squat.
    const drop = w.options.titan === 'nacre' ? 8 : 13
    set(
      target,
      shoulder.x + c * spread + s * forward + trail * this.lag.x,
      shoulder.y + (guard ? 3 : -3) - drop * catchUp - 5 * side * this.shoulder,
      shoulder.z + s * spread - c * forward + trail * this.lag.z,
    )
    pose.reachArm(upper, lerp3(wrist, target, this.shield, target))
    // Curl the guard blade up across the throat, not through the elbow.
    const curl = this.shield * (guard ? 0.92 : 0.42) * (1 - 0.7 * catchUp)
    pose.turn(upper + 2, upper + 2, axisAngle(set(target, c, 0, s), curl, this.turn))
  }
}
