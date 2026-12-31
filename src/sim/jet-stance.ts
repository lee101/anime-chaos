import type { V3 } from '../core/math'
import { Bone } from '../core/rig'
import { STEP } from '../core/world'

// All rotations are changes in *absolute* attitude. The ankle solve still
// owns the feet, and the head and upper neck still own the shot.
export class JetStance {
  private drive = 0
  private squat = 0
  private torque = 0
  private hip = 0
  private speed = 0
  private heave = 0
  private pitchRate = 0
  private twistRate = 0
  private x = 0
  private z = 0
  drop = 0
  ribs = 0
  twist = 0

  constructor(private readonly broad: boolean) {}

  load(moment: number, plant: number, eccentricity: number): void {
    // Compliant near neutral, increasingly stiff near the end of travel.
    const strain = moment / (0.52 + 0.48 * moment)
    const push = strain * plant, loose = strain - push
    this.drive = push - loose
    this.squat = 5.1 * push + 1.5 * loose
    this.torque = this.drive * eccentricity
  }

  // A horizontal ground impulse takes up the legs and sends the base of
  // the spine forward under the ribs. Only relative motion here; the motor
  // and the jaw already got their share. Model the upper body as a rod
  // hinged at the hip: angular impulse / inertia = (m dv L/2)/(m L²/3).
  kick(speed: number): void {
    this.speed += speed
    this.heave += 2 * speed
    // ribs is normalized: one unit sweeps about five metres at the
    // collar (19 m × .265 rad standing, 38 m × .103 on four legs).
    this.pitchRate -= 1.5 * speed / (this.broad ? 3.9 : 5)
  }

  advance(yaw: number): boolean {
    // Semi-implicit springs. Weight settles into the knees before the
    // slower pelvic drive. Recoil can start the ribs back immediately
    // but their counter-thrust only comes through the loaded pelvis.
    this.heave += STEP * (222 * (this.squat - this.drop) - 23 * this.heave)
    this.drop += STEP * this.heave
    if (this.drop < 0) this.drop = this.heave = 0
    this.speed += STEP * (152 * (3.2 * this.drive - this.hip) - 19 * this.speed)
    this.hip += STEP * this.speed
    this.pitchRate += STEP * (295 * (this.hip / 3.2 - this.ribs) - 23 * this.pitchRate)
    this.ribs += STEP * this.pitchRate
    this.twistRate += STEP * (188 * (this.torque - this.twist) - 21 * this.twistRate)
    this.twist += STEP * this.twistRate
    this.drive = this.squat = this.torque = 0
    if (this.drop + Math.abs(this.hip) + Math.abs(this.ribs) + Math.abs(this.twist) < 0.001 &&
        Math.abs(this.speed) + Math.abs(this.pitchRate) + Math.abs(this.twistRate) < 0.01) return false
    const s = Math.sin(yaw), c = Math.cos(yaw)
    this.x = this.hip * s + 1.2 * this.twist * c
    this.z = -this.hip * c + 1.2 * this.twist * s
    return true
  }

  bend(bone: Bone, pivot: V3): number {
    // Caldera's back spans both pairs of prints. Resolve a smaller pitch
    // on the long, nearly horizontal links to avoid burying the collar.
    if (bone === Bone.Pelvis) {
      pivot.x += this.x
      pivot.z += this.z
      this.x = this.z = 0 // a compression pass repeats the rotation only
      return (this.broad ? -0.013 : -0.039) * this.hip
    }
    if (bone === Bone.Spine) return (this.broad ? -0.056 : -0.19) * this.ribs
    if (bone === Bone.Chest) return (this.broad ? -0.103 : -0.265) * this.ribs
    return 0.235 * this.ribs
  }
}
