import { lerp3, transformPoint, v3 } from '../core/math'
import { Bone } from '../core/rig'
import { renderView } from '../core/scene'
import { Action, STEP, type RayHit } from '../core/world'
import type { Slice } from '../play/slice'

function onMouth(hit: RayHit): boolean {
  return hit.kind === 'player' && (hit.part === Bone.Head || hit.part === Bone.Jaw)
}

// One introduction per fight. The hold can be set during wind-up, but
// only the simulation gets to call the jets joined or the feet braced.
export class BraceCue {
  private readonly view = new Float32Array(16)
  private readonly point = v3()
  private until = Infinity
  x = 0
  y = 0

  locate(w: Slice, pixelRatio: number): '' | 'stop' | 'hold' {
    const { player, rival, camera, input, tick } = w
    if (!rival || tick >= this.until || w.run.phase !== 'playing') return ''
    const { front, player: foe } = rival
    if (front.end >= 0 || front.bracing) {
      this.until = 0
      return ''
    }
    const moving = input.moveForward || input.moveRight
    if (!moving && input.held & Action.Sprint) return ''
    if (player.launched || foe.launched || !player.charge || !foe.charge) return ''
    // The two emitter traces (not the camera pick) account for cover and
    // reach. Two fully live jets that failed to couple aren't a preview.
    if (!front.active && (
      (player.power !== 'charging' && foe.power !== 'charging') ||
      !onMouth(w.aim.hit) || !onMouth(rival.aim.hit)
    )) return ''

    const a = player.mouth, b = foe.mouth
    const view = renderView(camera, this.view)
    const height = w.viewport.height / pixelRatio
    const width = w.viewport.width / pixelRatio
    const focal = height / (2 * Math.tan(camera.fovY / 2))
    // Keep the whole label above both jets, even in a steep shoulder view.
    // If the overhead lane is occupied, leave the ordinary corner cue alone.
    const p = transformPoint(view, a, this.point)
    if (p.z >= -camera.near) return ''
    const ay = p.y / -p.z
    transformPoint(view, b, p)
    if (p.z >= -camera.near) return ''
    const by = p.y / -p.z
    transformPoint(view, front.active ? front.at : lerp3(a, b, 0.5, p), p)
    if (p.z >= -camera.near) return ''
    const scale = focal / -p.z
    const x = width / 2 + p.x * scale
    const y = height / 2 - Math.max(ay * focal, by * focal, p.y * scale) -
      Math.max(0.08 * height, front.active ? 1.2 * front.radius * scale : 0)
    // The compact arena and landscape pressure strip end 70px below
    // --inset (4vmin); the 14px chord needs another 32px above its anchor.
    const clear = 0.04 * Math.min(width, height) + Math.max(70 + 32, 0.2 * height)
    if (x < 0 || x > width || y < clear || y > 0.55 * height) return ''
    this.x = Math.round(x)
    this.y = Math.round(y)
    if (this.until === Infinity) this.until = tick + 2 / STEP
    return moving ? 'stop' : 'hold'
  }
}
