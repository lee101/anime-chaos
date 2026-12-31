import { copy, dot, length, madd, scale, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import type { Move } from './combat'
import type { Pilot } from './pilot'
import type { World } from '../core/world'

export interface Body {
  readonly world: World
  readonly mass: number
  readonly pilot: Pilot
  readonly chest: Readonly<V3>
}

// Fraction carried by the striking chain before the planted mass catches
// up. This is not a damage table. Armour and HP never enter the solver.
export const DRIVE: Record<Move, number> = {
  left: 0.14,
  right: 0.14,
  bite: 0.29,
  tail: 0.11,
  smash: 0.4,
  stomp: 0.52,
  roar: 0,
}

function inverse(body: Body, p: V3, n: V3, share: number): number {
  // Feet carry vertical load. Include yaw leverage about the support axis;
  // a hit on the end of a long tail spends most of its impulse turning it.
  const { position: hip } = body.world.player
  const x = p.x - (hip.x + body.chest.x) * 0.5
  const z = p.z - (hip.z + body.chest.z) * 0.5
  const arm = z * n.x - x * n.z
  const radiusSq = body.world.options.titan === 'caldera' ? 470 : 285
  return (1 / share + (arm * arm) / radiusSq) / body.mass
}

function apply(body: Body, bone: B, at: V3, j: V3, sign: number): void {
  const { velocity } = body.world.player
  const k = sign / body.mass
  velocity.x += k * j.x
  velocity.z += k * j.z
  // Pass the vertical component to the angular modes too: a descending
  // hammer can buckle a shoulder without launching the attacker skyward.
  body.pilot.rig.load(at, j, k, bone)
}

export class Exchange {
  readonly impulse = v3()
  private readonly slip = v3()

  // n points from A into B. The two poses can have different point speeds
  // even with stationary roots. Use the measured closing speed exactly once.
  resolve(
    a: Body,
    b: Body,
    bone: B,
    part: B,
    at: V3,
    n: V3,
    closing: number,
    share: number,
    relative?: V3,
  ): number {
    if (closing <= 0) return 0
    const distal = part >= B.Tail0 || (part >= B.LeftUpperArm && part <= B.RightClaw)
    const yieldShare = distal ? 0.38 : 1
    const k = inverse(a, at, n, share) + inverse(b, at, n, yieldShare)
    const j = Math.min((1.04 * closing) / k, Math.min(a.mass, b.mass) * 15)
    scale(n, j, this.impulse)
    const t = this.slip
    if (relative) {
      // Tangential slip is between two moving surfaces. Edges travelling
      // sideways together do not drag each other, even on a steep rake.
      copy(relative, t)
    } else {
      sub(a.world.player.velocity, b.world.player.velocity, t)
      t.y = 0
    }
    madd(t, n, -dot(t, n), t)
    const speed = length(t)
    if (speed > 0.001) {
      scale(t, 1 / speed, t)
      const kt = inverse(a, at, t, share) + inverse(b, at, t, yieldShare)
      madd(this.impulse, t, Math.min(speed / kt, j * 0.36), this.impulse)
    }
    apply(a, bone, at, this.impulse, -1)
    apply(b, part, at, this.impulse, 1)
    return j
  }

  // A soft joint can pull too. Apply both reactions through a common
  // patch: separating the lines of action by the residual IK error would
  // inject an unearned couple, especially on the frame of release.
  couple(a: Body, b: Body, bone: B, part: B, hand: V3, grip: V3, j: V3): void {
    const at = set(
      this.slip,
      (hand.x + grip.x) * 0.5,
      (hand.y + grip.y) * 0.5,
      (hand.z + grip.z) * 0.5,
    )
    apply(a, bone, at, j, -1)
    apply(b, part, at, j, 1)
  }

  // Overlap recovery is not an impact. Never turn it into a fresh stagger,
  // damage or a wall-breaking impulse on every tick of a clinch.
  separate(a: Body, b: Body, n: V3, depth: number): void {
    const u = a.world.player.velocity,
      v = b.world.player.velocity
    const release = Math.min(4, Math.max(0, depth - 0.08) * 4)
    const remaining = Math.max(0, release + (u.x - v.x) * n.x + (u.z - v.z) * n.z)
    if (!remaining) return
    const j = remaining / (1 / a.mass + 1 / b.mass)
    const impulse = set(this.impulse, n.x * j, 0, n.z * j)
    madd(u, impulse, -1 / a.mass, u)
    madd(v, impulse, 1 / b.mass, v)
  }
}
