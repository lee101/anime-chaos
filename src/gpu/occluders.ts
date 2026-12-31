import { Bone as B } from '../core/rig'
import type { SkinPose } from '../core/scene'
import type { Titan } from '../core/world'
import { hull, type Volume } from '../sim/hulls'

// Keep the extremities even on the lightest body. Selecting only by radius
// misses the planted toes and fingers exactly where they touch the street.
const bones = [
  B.Pelvis, B.Spine, B.Chest, B.Head,
  B.LeftThigh, B.LeftShin, B.LeftFoot, B.LeftToes,
  B.RightThigh, B.RightShin, B.RightFoot, B.RightToes,
  B.LeftUpperArm, B.LeftForearm, B.LeftClaw,
  B.RightUpperArm, B.RightForearm, B.RightClaw,
  B.Tail6, B.Tail9,
]
export const OCCLUDER_STRIDE = bones.length + 1
const samples = new Map<string, Volume[]>()

function bind(id: Titan): Volume[] {
  const { body, left, right, tail } = hull(id)
  const broadest: Volume[] = []
  for (const group of [body, left, right, tail]) {
    for (const part of group) {
      if (!broadest[part.bone] || broadest[part.bone].radius < part.radius) broadest[part.bone] = part
    }
  }
  const rest = bones.map(bone => broadest[bone])
  samples.set(id, rest)
  return rest
}

// Derive world positions from the actual rendered palette, not the next
// physics state. This also works for joint interpolation and arbitrary seeks.
export function occluders(d: Float32Array, start: number, skin: SkinPose | null): void {
  if (!skin) {
    d[start + 3] = 0
    return
  }
  const sites = samples.get(skin.id) ?? bind(skin.id as Titan)
  const m = skin.matrices
  let at = start + 4
  let extent = 0
  for (let i = 0; i < sites.length; ++i) {
    const { bone, rest, radius } = sites[i]
    const j = bone * 16
    const { x, y, z } = rest
    for (let k = 0; k < 3; k++) {
      d[at + k] = m[j + k] * x + m[j + k + 4] * y + m[j + k + 8] * z + m[j + k + 12]
    }
    d[at + 3] = radius * radius
    if (i === 0) {
      d[start] = d[at]
      d[start + 1] = d[at + 1]
      d[start + 2] = d[at + 2]
    }
    const dx = d[at] - d[start], dy = d[at + 1] - d[start + 1], dz = d[at + 2] - d[start + 2]
    extent = Math.max(extent, Math.sqrt(dx * dx + dy * dy + dz * dz) + 4 * radius)
    at += 4
  }
  d[start + 3] = extent * extent
}
