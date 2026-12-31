import {
  angleDelta,
  axisAngle,
  clamp,
  copy,
  cross,
  distance,
  dot,
  forward,
  length,
  lerp3,
  madd,
  quat,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import type { WagonView } from '../core/rail-stock'
import { Bone } from '../core/rig'
import { isDuel, PLAYER_ID, RayHit, STEP, type World } from '../core/world'
import type { Pose } from './pose'

// A rake is a reach for a free edge, not a long-range pick. The sight
// decides preference; the swept, posed claw still has to break the bearing.
export class Rake {
  private readonly ray = { origin: v3(), direction: v3(), range: 50, ignore: PLAYER_ID }
  private readonly hit = new RayHit()
  private readonly normal = v3()
  private readonly goal = v3()
  private readonly point = v3()
  private readonly arm = v3()
  private readonly across = v3()
  private readonly turn = quat()
  private wagon?: WagonView
  private railScore = Infinity
  private along = 0
  private flank = 0
  private readonly tooth = v3()
  private contact = 0
  private compression = 0
  private bend = 0
  readonly edge = v3()
  found = false
  coil = 0

  get freightTarget(): WagonView | undefined {
    return this.wagon
  }

  choose(w: World, windup: number, preview = false): 0 | 1 {
    const { player, aim, options } = w
    const { yaw, position: p } = player
    const { ray, hit, edge } = this
    const broad = options.titan === 'caldera'
    const shoulder = broad ? 39 : 44
    const span = broad ? 44 : options.titan === 'nacre' ? 43 : 37
    const side = broad ? 13 : 7
    // The target is a pad centre. Zairax has long descending hooks,
    // Orynth a low thumb, and Volkrag takes weight on the knuckle itself.
    const lip = broad ? -1.2 : options.titan === 'vesper' ? 3.6 : 0.8
    const sight = angleDelta(yaw, aim.yaw)
    const offset = clamp(sight, -1.2, 1.2)
    this.found = false
    this.coil = 0
    this.wagon = undefined
    // Reject distant and obstructed cars before paying for a facade survey.
    // A wall under the crosshair has priority; otherwise the better scored
    // reach wins, with equal scores still going to the stationary surface.
    const rail = w.railway && this.freight(w, w.railway.cars, windup, sight)
    if (preview && rail === undefined) return 0
    let right = rail ?? (offset > 0)
    let best = rail !== undefined && aim.hit.kind !== 'structure' ? this.railScore : Infinity
    ray.range = 50
    // Cast real surfaces: openings in a ruin, lost corners and missing floors count.
    for (let i = -6; i <= 6; i++) {
      const angle = i * 0.22
      // Don't turn a missed lock-on lunge into a grab behind the camera
      // while the body is still reversing its stride.
      if (isDuel(options.mode) && Math.abs(angle - sight) > Math.PI / 2) continue
      const sine = Math.sin(angle), cosine = Math.cos(angle)
      for (let band = 0; band < 2; band++) {
        set(ray.origin, p.x, p.y + (band ? 20 : broad ? 27 : 32), p.z)
        const d = forward(yaw + angle, band ? 0.22 : 0.33, ray.direction)
        if (!w.raycast(ray, hit, 'architecture') || hit.kind !== 'structure') continue
        const q = madd(hit.point, d, 1.2, this.point)
        const y = w.structures.bearingHeight(q.x, q.z, p.y + (broad ? 25 : 31))
        if (y < p.y + 6) continue
        const reach = Math.hypot(
          Math.abs(sine * hit.distance) - side,
          cosine * hit.distance - (broad ? 15 : 7),
          p.y + shoulder - y,
        )
        if (reach > span + 1) continue
        const score = 14 * Math.abs(angle - offset) + 0.6 * reach + 0.24 * hit.distance
        if (score > best || (score === best && !this.wagon)) continue
        best = score
        this.wagon = undefined
        right = angle > 0
        set(edge, q.x, y + lip, q.z)
        copy(hit.normal, this.normal)
        // The knuckle walker's heavy heel engages a metre before its
        // fingertip. Seat against the outside, not inside the next bay.
        if (broad) madd(edge, this.normal, 1, edge)
        this.found = true
      }
    }
    return right ? 1 : 0
  }

  // A passing wagon offers its long top edge, not the coupler or the
  // nearest end of its bounding sphere. Prefer the middle of a load so
  // there is some steel beyond the finger on both sides of the grip.
  private freight(w: World, cars: readonly WagonView[], windup: number, sight: number) {
    let best = Infinity
    const { player: p, options: { titan } } = w
    const { point, arm, ray, hit } = this
    const broad = titan === 'caldera'
    const side = broad ? 14 : 8, ahead = broad ? 16 : 10
    const c = Math.cos(p.yaw), s = Math.sin(p.yaw)
    const lead = windup * STEP
    let right: boolean | undefined
    for (const car of cars) {
      if (!car.alive || !car.load) continue
      const { size } = car.load
      const a = car.axes
      madd(car.freight, car.velocity, lead, point)
      sub(point, p.position, arm)
      const lateral = arm.x * c + arm.z * s
      const hand = lateral > 0 ? 1 : -1
      const flank = dot(arm, a[0]) > 0 ? -1 : 1
      set(ray.origin, p.position.x + s * ahead + c * hand * side,
        p.position.y + (broad ? 39 : 37), p.position.z - c * ahead + s * hand * side)
      const along = clamp(dot(sub(ray.origin, point, arm), a[2]), -size.z * 0.32, size.z * 0.32)
      madd(point, a[2], along, point)
      this.lip(car, flank, point)
      sub(point, p.position, arm)
      const angle = angleDelta(p.yaw, Math.atan2(arm.x, -arm.z))
      if (Math.abs(angle) > 1.35 || Math.abs(angle - sight) > Math.PI / 2) continue
      const d = sub(point, ray.origin, ray.direction)
      const span = length(d)
      if (span > (broad ? 44 : titan === 'nacre' ? 43 : 37)) continue
      const score = 14 * Math.abs(angle - sight) + 0.6 * span +
        0.24 * Math.hypot(arm.x, arm.z) + 0.36 * Math.abs(along)
      if (score >= best) continue
      ray.range = span
      scale(d, 1 / span, d)
      if (w.raycast(ray, hit, 'architecture')) continue
      this.wagon = car
      this.contact = w.tick + windup
      this.compression = broad ? 2 : titan === 'vesper' ? 6.4 : 4
      this.bend = 0
      this.along = along
      this.flank = flank
      this.found = true
      best = score
      right = hand > 0
      copy(point, this.edge)
    }
    if (right !== undefined) {
      this.railScore = best
      // Present the distal hook rather than the much shorter pad that
      // works a high facade. The forearm keeps its ordinary IK limits.
      const tooth = this.tooth
      if (titan === 'vesper') set(tooth, right ? 12.2 : -12.1, 12.9, -8.4)
      else if (titan === 'nacre') set(tooth, right ? 14.5 : -15.1, right ? 5.6 : 6.2, right ? -13 : -10)
      else set(tooth, right ? 16.5 : -17.4, right ? 1.3 : 0.9, right ? -27.6 : -27)
    }
    return right
  }

  private lip(car: WagonView, flank: number, point: V3): void {
    // On the cylinder use the actual 3:4:5 radial, not a box corner.
    const { size } = car.load!
    madd(point, car.axes[0], flank * size.x * 0.3, point)
    madd(point, car.axes[1], size.y * (car.role === 'tank' ? 0.4 : 0.5), point)
  }

  crouch(tick: number, grounded: boolean): number {
    if (!this.wagon) return 0
    const dt = tick - this.contact
    // Losing a foot over a kerb interrupts compression; it cannot snap
    // the knee straight, or restore all the lost travel on landing.
    const goal = this.compression * smoothstep(-20, -1, dt) * (1 - smoothstep(2, 17, dt))
    this.bend += clamp(goal - this.bend, -0.65, grounded ? 0.53 : 0)
    return this.bend
  }

  // Pull back from the chosen face until the last part of the stroke.
  // The last metre of inward velocity is what fractures the actual slab.
  approach(pose: Pose, claw: Bone, rest: V3, offset: number): void {
    const weight = smoothstep(-20, -3, offset) * (1 - smoothstep(6, 16, offset))
    const car = this.wagon
    if (car) {
      // Follow the same station on the rolling shell as its trucks
      // negotiate the bend. Commit the final downswing before contact.
      const { edge, normal, goal, tooth } = this
      const { axes, freight, velocity } = car
      if (car.alive && offset <= -3) {
        madd(freight, velocity, -offset * STEP, edge)
        madd(edge, axes[2], this.along, edge)
        this.lip(car, this.flank, edge)
      }
      scale(axes[0], this.flank * 0.6, normal)
      madd(normal, axes[1], 0.8, normal)
      madd(edge, normal, 9 * (1 - smoothstep(-4, 2, offset)) - 1.6, goal)
      this.place(pose, claw, tooth, goal, weight)
    } else {
      const goal = madd(this.edge, this.normal, 8 * (1 - smoothstep(-4, 2, offset)), this.goal)
      this.place(pose, claw, rest, goal, weight)
    }
  }

  // A three-link chain. The distal blade can be longer than the forearm.
  // On approach it points into the tear; while carrying, turn it only as
  // far as the wrist needs to stay inside the elbow's working shell.
  place(pose: Pose, claw: Bone, rest: V3, goal: V3, approach?: number): void {
    const { point, arm, across } = this
    const wrist = pose.pivots[claw]
    const upper = claw - 2
    if (approach === undefined) pose.braceArm(upper)
    else pose.adoptArm(upper)
    const tip = pose.point(claw, rest, point)
    sub(tip, wrist, tip)
    sub(goal, pose.pivots[upper], arm)
    cross(tip, arm, across)
    const angle = Math.atan2(length(across), dot(tip, arm))
    let turn: number
    if (approach === undefined) {
      const bind = pose.rest
      const span = distance(bind[upper], bind[upper + 1]) + distance(bind[upper + 1], bind[claw])
      const d = length(arm), hook = length(tip)
      const range = clamp(distance(arm, tip), span * 0.51, span * 0.973)
      const cosine = (d * d + hook * hook - range * range) / Math.max(1e-6, 2 * d * hook)
      turn = clamp(angle - Math.acos(clamp(cosine, -1, 1)), -0.14, 0.14)
    } else turn = approach * Math.min(1.95, angle)
    pose.turn(claw, claw, axisAngle(across, turn, this.turn))
    pose.point(claw, rest, point)
    sub(point, wrist, arm)
    sub(goal, arm, point)
    if (approach !== undefined) lerp3(wrist, point, approach, point)
    pose.reachArm(upper, point)
  }
}
