import { clamp, smoothstep } from '../core/math'
import { Bone as B } from '../core/rig'
import { Action, STEP } from '../core/world'
import type { Opponent } from './articulation'
import { ROAR } from './combat'
import type { Pilot } from './pilot'

interface Combatant extends Opponent {
  readonly pilot: Pilot
}

// Ground-pivot landmarks sampled on the driving frames of the posed weapons.
// The light hooks cross the midline; Caldera's knuckles stay on their own side.
// These are planning envelopes only. Strikes still has to find a closing edge.
const ARC = {
  vesper: { claw: 40, cross: 9, high: 43, jaw: 25, teeth: 44, drop: 26, heel: 4, club: 51 },
  caldera: { claw: 46, cross: -4, high: 33, jaw: 47, teeth: 33, drop: 34, heel: 29, club: 77 },
  nacre: { claw: 47, cross: 13, high: 51, jaw: 32, teeth: 45, drop: 27, heel: 4, club: 57 },
}

function fit(x: number, y: number, z: number, radius: number): number {
  return Math.max(0, 1 - (x * x + y * y + z * z) / (radius * radius))
}

export class Tactics {
  static readonly warning = 12
  opener: 'left' | 'right' | 'bite' = 'left'
  private action = 0
  private score = 0
  private last = 0
  private left = 0
  private right = 0
  private bite = 0
  private smash = 0
  private stomp = 0

  // Project the occupied surfaces onto a rake, a closing jaw and two downward
  // strokes at their own delivery times. When reading a visible windup use
  // time remaining to contact instead; never read a queued move or the stick.
  private paths(self: Combatant, foe: Combatant, contact?: number): void {
    const a = self.world.player, b = foe.world.player
    const arc = ARC[self.world.options.titan]
    const broad = self.world.options.titan === 'caldera'
    const s = Math.sin(a.yaw), c = Math.cos(a.yaw)
    const vx = b.velocity.x - a.velocity.x, vz = b.velocity.z - a.velocity.z
    const across = vx * c + vz * s, forward = vx * s - vz * c
    const rake = contact ?? (Tactics.warning + 21) * STEP
    const clampTime = contact ?? (Tactics.warning + 30) * STEP
    const drop = contact ?? (Tactics.warning + 45) * STEP
    const plant = (Tactics.warning + 51) * STEP
    this.left = this.right = this.bite = this.smash = this.stomp = 0
    for (const v of foe.surface) {
      const x = v.center.x - a.position.x, z = v.center.z - a.position.z
      const side = x * c + z * s, depth = x * s - z * c
      const y = v.center.y - a.position.y, r = v.radius
      if (y - r < 16 && contact === undefined) {
        // Only the right pad stamps. The ground wave attenuates from there,
        // not from the centre of either titan.
        const offset = side + across * plant - (broad ? 16 : 8)
        this.stomp = Math.max(this.stomp, fit(offset, y, depth + forward * plant - arc.heel, r + 18))
      }
      if (!v.braced && v.bone > B.Jaw) continue
      if (y - r < 35) {
        const half = broad ? 13 : 7
        const d = arc.drop - clamp(y / 38, 0, 1) * 17
        const offset = Math.abs(side + across * drop) - half
        this.smash = Math.max(this.smash, fit(offset, Math.max(0, y - 32), depth + forward * drop - d, r + 5))
      }
      if (y + r < 24) continue
      this.bite = Math.max(this.bite, fit(
        side + across * clampTime, y - arc.teeth, depth + forward * clampTime - arc.jaw, r + 5,
      ))
      // Test the nearest depth on the forearm-to-tip line. An unswept
      // shoulder, or a target just alongside the tip, isn't a claw hit.
      const d = depth + forward * rake
      const along = clamp(d, arc.claw - 21, arc.claw)
      const t = (arc.claw - along) / 21
      const lane = arc.cross - (arc.cross + (broad ? 16 : 6)) * t
      const lateral = side + across * rake
      const vertical = y - arc.high + (arc.high - (broad ? 28 : 43)) * t
      const reach = r + 6
      this.left = Math.max(this.left, fit(lateral - lane, vertical, d - along, reach))
      this.right = Math.max(this.right, fit(lateral + lane, vertical, d - along, reach))
    }
  }

  // Time available to plant against an incoming upper-body strike. A wave
  // goes around a guard; bracing against it would only pin us to the street.
  threat(self: Combatant, foe: Combatant): number {
    const { arsenal } = foe.pilot
    const stroke = arsenal.active
    const ticks = -arsenal.contactOffset
    if (!stroke || stroke.age < 0.11 || ticks < 10 || arsenal.bound || arsenal.releasing) return 0
    const { move } = stroke
    if (move !== 'left' && move !== 'right' && move !== 'smash' && move !== 'bite') return 0
    this.paths(foe, self, ticks * STEP)
    return this[move] > 0.18 ? ticks : 0
  }

  private offer(self: Combatant, action: Action, score: number): void {
    if (this.last === action) score *= 0.72
    if (score <= this.score || score < 0.1 || self.pilot.arsenal.fraction(action) < 1) return
    this.action = action
    this.score = score
  }

  select(self: Combatant, foe: Combatant, distance: number, bearing: number): number {
    this.action = this.score = 0
    const a = self.world.player, b = foe.world.player
    const { arsenal, poise } = self.pilot
    if ((arsenal.active && arsenal.recovery <= 1) || poise!.staggered || a.launched) return 0
    const titan = self.world.options.titan
    const reach = ARC[titan]
    const facing = Math.cos(bearing - a.yaw)
    const vx = b.velocity.x - a.velocity.x, vz = b.velocity.z - a.velocity.z
    const s = Math.sin(bearing), c = Math.cos(bearing)
    const rush = smoothstep(3, 16, vz * c - vx * s)
    const crossing = smoothstep(3, 12, Math.abs(vx * c + vz * s))
    const exposed = Math.cos(bearing - b.yaw) > 0.2
    const guarded = foe.pilot.poise!.guard * smoothstep(0.27, 0.84, -Math.cos(bearing - b.yaw))
    const power = b.power === 'charging' || b.power === 'channeling'
    const threat = foe.pilot.arsenal
    const winding = threat.active && threat.contactOffset < 0
    const opening = foe.pilot.poise!.staggered || (threat.recovery > 0 && !threat.driving)
    if (facing < 0.3) {
      // Mid-sweep, not windup: a fast pass can be beyond the club by then.
      const time = (Tactics.warning + 36 + 15) * STEP
      const x = b.position.x - a.position.x + vx * time
      const z = b.position.z - a.position.z + vz * time
      const range = Math.hypot(x, z)
      const rear = z * Math.cos(a.yaw) - x * Math.sin(a.yaw)
      if (range < reach.club + 8 && range > reach.club * 0.36 && rear > range * 0.18)
        this.offer(self, Action.Tail, 1.1 + crossing * 0.4)
    }
    if (facing > 0.68) {
      this.paths(self, foe)
      const direct = guarded > 0.6 ? 0 : 1 - guarded
      // If both blades can reach, keep the spent side back and work the
      // other shoulder. A single clear lane still wins over empty air.
      if (this.last === Action.Combo) {
        if (this.opener === 'left') this.left *= 0.65
        else if (this.opener === 'right') this.right *= 0.65
        else this.bite *= 0.65
      }
      const hook = Math.max(this.left, this.right) * (titan === 'vesper' ? 1.2 : 1)
      const claw = hook * (1 + 0.42 * crossing + (winding ? 0.24 : 0))
      const bite = this.bite * (titan === 'caldera' ? 1.26 : 0.92) * (opening || exposed ? 1.4 : 1)
      const hammer = this.smash * (opening || power ? 1.6 : 0.93) * (1 - 0.55 * crossing)
      this.offer(self, Action.Combo, Math.max(claw, bite) * direct)
      this.offer(self, Action.Smash, hammer * direct)
      this.offer(self, Action.Stomp, this.stomp * (0.85 + 0.7 * rush + guarded))
      if (this.action === Action.Combo) {
        this.opener = bite > claw ? 'bite' : this.left > this.right ? 'left' : 'right'
      }
    }
    if (power || winding || guarded > 0.5 || facing < 0.35 || rush > 0.72) {
      // Pressure starts at the raised mouth. Caldera's long neck leaves
      // a much larger dead sector astern than the two upright animals.
      const time = (Tactics.warning + ROAR.contact) * STEP
      const x = foe.chest.x - a.mouth.x + vx * time
      const z = foe.chest.z - a.mouth.z + vz * time
      const range = Math.hypot(x, foe.chest.y - a.mouth.y, z)
      if (range < ROAR.radius && distance < ROAR.radius + reach.jaw) {
        const interrupt = power || guarded > 0.5 ? 1.8 : winding ? 1.05 : 0.65
        this.offer(self, Action.Roar, interrupt * (1 - range / ROAR.radius))
      }
    }
    if (this.action) this.last = this.action
    return this.action
  }
}
