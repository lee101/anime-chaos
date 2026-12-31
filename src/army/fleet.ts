import {
  add,
  axisAngle,
  distanceSq,
  dot,
  forward,
  quat,
  quatMul,
  rotate,
  saturate,
  set,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import type { V3 } from '../core/math'
import { INSTANCE_WORDS, Material, Shape } from '../core/scene'
import type { Batch, DrawFrame } from '../core/scene'
import { drawAircraft } from './aircraft'
import { drawBastion } from './flagship'
import { airframe, buckling, yieldedRail } from './flight-deck'
import { drawGround } from './ground'
import type { Unit } from './squad'

// Both parts are modelled about the trunnion. Rotation order is the same as
// the firing solution: body, traverse about local -Y, elevation about local X.
export interface Gun {
  pivot: V3
  traverse: Batch
  barrel: Batch
  reach: number
  flare: number
}

const X = v3(1, 0, 0)
const pivot = v3(),
  muzzle = v3(),
  turn = quat(),
  aim = quat()
const view = v3(),
  relative = v3()

function drawGun(frame: DrawFrame, u: Unit, gun: Gun): void {
  const out = frame.dynamic
  add(u.position, rotate(u.orientation, gun.pivot, pivot), pivot)
  quatMul(u.orientation, yawQuat(u.turret, turn), turn)
  out.appendTransformed(gun.traverse, pivot, turn)
  quatMul(turn, axisAngle(X, u.gun, aim), aim)
  out.appendTransformed(gun.barrel, pivot, aim)
  if (u.flash <= 0 || u.hp <= 0) return

  const f = saturate(u.flash * 20)
  const size = gun.flare * (0.4 + 0.6 * f)
  rotate(aim, set(muzzle, 0, 0, -gun.reach - size * 0.35), muzzle)
  const x = pivot.x + muzzle.x,
    y = pivot.y + muzzle.y,
    z = pivot.z + muzzle.z
  out.shape(
    Shape.Ellipsoid,
    x,
    y,
    z,
    size,
    size,
    1.65 * size,
    0xffbc53,
    Material.Paint,
    aim,
    22 * f,
  )
  out.rotatedBox(
    x,
    y,
    z,
    2.4 * size,
    0.18 * size,
    0.24 * size,
    aim,
    0xff8532,
    Material.Paint,
    11 * f,
  )
  frame.lights.add(x, y, z, 5 + 7 * size, 0xff952d, 8 * f)
}

// Only modify this instance's freshly transformed coating. Leave the master
// paintwork, optical glass and dark running gear of its squad mates untouched.
function damageFinish(out: Batch, first: number, u: Unit): void {
  const dead = u.hp <= 0
  const heat = saturate(u.hurt * 9)
  const { words, data } = out
  for (let i = first * INSTANCE_WORDS; i < out.count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
    const tag = words[i + 7]
    if (dead) data[i + 3] = 0
    if (((tag >>> 24) & 15) !== Material.Paint) continue
    if (dead) {
      words[i + 7] = (tag & 0xff000000) | (((tag & 0xfefefe) >>> 1) + 0x120b06)
    } else if (data[i + 3] === 0) {
      const r = (tag >> 16) & 255,
        g = (tag >> 8) & 255,
        b = tag & 255
      const cool = 1 - 0.45 * heat
      words[i + 7] =
        (tag & 0xff000000) | ((r + (255 - r) * heat) << 16) | ((g * cool) << 8) | (b * cool)
      data[i + 3] = 0.65 * heat
    }
  }
}

export function drawFleet(frame: DrawFrame, units: readonly Unit[], time: number): void {
  const { dynamic: out, camera } = frame
  let cutDepth = 0,
    halfHeight = 0
  if (camera.cutawayRadius > 0) {
    forward(camera.yaw + camera.shake.y, camera.pitch + camera.shake.x, view)
    cutDepth = dot(sub(camera.focus, camera.eye, relative), view)
    halfHeight = Math.tan(camera.fovY * 0.5)
  }
  buckling.get(units)?.drawDeck(out)
  for (let i = 0; i < units.length; i++) {
    const u = units[i]
    if (u.mode === 'scrap') continue
    if (u.kind === 'bastion') {
      drawBastion(frame, u, time)
      if (u.mode === 'fall') {
        quatMul(u.orientation, axisAngle(X, 0.12 + 1.14 * u.flap, turn), turn)
        const motors = u.scars!.motors
        for (let j = 0; j < motors.length; j++) {
          rotate(u.orientation, motors[j].pivot, pivot)
          airframe.hotRim(out, u, j, time, add(u.position, pivot, pivot), turn)
        }
      }
      if (u.scars!.count) {
        for (let side = -1; side <= 1; side += 2) {
          for (let z = -24; z <= 24; z += 12) {
            const rail = yieldedRail(u, side, z, time)
            if (!rail) continue
            rotate(u.orientation, set(pivot, 7.18 * side, 2.69, z), pivot)
            out.appendTransformed(rail, add(pivot, u.position, pivot), u.orientation)
          }
        }
      }
      continue
    }
    const first = out.count
    const near = distanceSq(u.position, camera.eye) < 215 * 215
    const aircraft = u.kind === 'jet' || u.kind === 'helicopter'
    const gun = aircraft ? drawAircraft(frame, u, time, near) : drawGround(frame, u, time, near)
    if (gun) drawGun(frame, u, gun)
    const damaged = u.hp <= 0 || u.hurt > 0
    if (damaged) damageFinish(out, first, u)

    // Decide once for the complete silhouette, including the articulated gun.
    // Keep the normal cut when the aircraft fills the frame or crosses the eye.
    // The jet's hot plume reaches just beyond the broad-phase sphere.
    if (aircraft && cutDepth > 0) {
      const depth = dot(sub(u.position, camera.eye, relative), view)
      const extent = u.radius + 1
      if (
        depth * halfHeight > u.radius &&
        depth - extent > camera.near &&
        depth - extent < cutDepth
      ) {
        // Reserve negative emission for the cut exemption. Encode only the
        // final dynamic records, never the shared models or detached parts.
        const end = out.count * INSTANCE_WORDS
        for (let j = first * INSTANCE_WORDS + 3; j < end; j += INSTANCE_WORDS)
          out.data[j] = -1 - out.data[j]
        out.touch()
        continue
      }
    }
    if (damaged) out.touch()
  }
}
