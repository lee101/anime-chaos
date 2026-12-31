import { v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import type { Titan } from '../core/world'

// Metres in the baked rig's bind frame. Every sample follows its own skin
// matrix, including the mobile jaw, toe hinges and the ends of the blades.
// Pressure is the share of a passive blow carried by this part. Only braced
// armour can stop the motor; the distal links yield at their hinges instead.
export class Volume {
  readonly center = v3()
  readonly previous = v3()
  readonly velocity = v3()
  readonly rest: V3

  constructor(
    readonly bone: B,
    x: number,
    y: number,
    z: number,
    readonly radius: number,
    readonly pressure = 0,
    readonly braced = false,
  ) {
    this.rest = v3(x, y, z)
  }
}

// Bind-space edge between the pressure spheres, from the heel around each
// tine. These follow the bank of the rigid blade, not the world axes of the
// sphere probes. Never bridge the opening between the two points.
export const VESPER_RIM = [
  v3(-10, 6, 41),
  v3(-12.3, 7.9, 46.15),
  v3(-13.55, 9.85, 49.25),
  v3(-14.25, 12.85, 50.95),
  v3(-14.5, 15, 51.5),
  v3(-9.85, 8.65, 40.2),
  v3(-10.25, 12.65, 40.6),
  v3(-10.75, 16.55, 41.45),
  v3(-11.3, 19.7, 43.35),
  v3(-11.8, 21.6, 46.3),
  v3(-12, 22, 48),
] as const

function vesper() {
  const body = [
    new Volume(B.Pelvis, 0, 29, 0, 8.1, 1, true),
    new Volume(B.Spine, 0, 36, 0, 7.4, 0.95, true),
    new Volume(B.Chest, 0, 43, 0.8, 8.25, 1, true),
    new Volume(B.Neck, 0, 49, 0.4, 4.5),
    new Volume(B.Head, 0, 54, -2.8, 4.8, 0.7),
    new Volume(B.Jaw, 0, 49.6, -7.4, 1.5, 0.36),
  ]
  const left: Volume[] = [],
    right: Volume[] = []
  for (let side = -1; side <= 1; side += 2) {
    const arm = side < 0 ? B.LeftUpperArm : B.RightUpperArm
    const leg = side < 0 ? B.LeftThigh : B.RightThigh
    body.push(
      new Volume(B.Head, side * 4.8, 58.2, 1.6, 2.1),
      new Volume(B.Head, side * 6.4, 61.4, 3.4, 1.6),
      new Volume(B.Head, side * 6.8, 64.1, 5.7, 1.3),
      new Volume(B.Chest, side * 8.8, 50.5, 5, 2.4, 0.6),
      new Volume(B.Chest, side * 10.8, 53, 7.4, 1.7, 0.45),
      new Volume(arm, side * 9.4, 45, 1, 4.2, 0.72, true),
      new Volume(arm, side * 11.1, 39.4, 1.6, 3.1),
      new Volume(leg, side * 6.3, 24, -1.3, 5, 0.95, true),
      new Volume(leg + 1, side * 6.4, 16, -1.2, 4.4, 0.88),
      new Volume(leg + 1, side * 6.5, 9, 0, 3.4, 0.84),
      new Volume(leg + 2, side * 7, 3, -0.3, 3.05, 0.88),
      new Volume(leg + 3, side * 8, 1.6, -5.2, 1.75, 0.6),
    )
    const hand = side < 0 ? left : right
    hand.push(
      new Volume(arm + 1, side * 13, 33, -2, 3.3, 0.48),
      new Volume(arm + 2, side * 15, 26, -6.8, 2.4, 0.42),
      new Volume(arm + 2, side * 15.5, 21, -7.5, 2, 0.4),
      new Volume(arm + 2, side * 14.8, 17.8, -6.8, 1.75, 0.36),
      new Volume(arm + 2, side * 13, 14.9, -7.8, 1.25, 0.3),
    )
  }
  // Trace each tine of the crescent without filling the hollow between them.
  const tail = [
    new Volume(B.Tail0, 0, 27.4, 6.4, 4.8),
    new Volume(B.Tail1, 0, 23.6, 8.8, 4.5),
    new Volume(B.Tail2, 0, 19.7, 10.7, 4),
    new Volume(B.Tail3, -0.3, 15.9, 12.7, 3.3),
    new Volume(B.Tail4, -1.1, 12.4, 15.8, 3),
    new Volume(B.Tail5, -2.3, 9.5, 19.4, 2.8),
    new Volume(B.Tail6, -3.9, 7.2, 23.6, 2.6),
    new Volume(B.Tail7, -5.6, 5.7, 27.9, 2.5, 0.18),
    new Volume(B.Tail8, -7, 5.2, 32.2, 2.4),
    new Volume(B.Tail9, -8.3, 5.5, 36.3, 2.2),
    new Volume(B.Paddle, -9.7, 6.7, 40, 2.6, 0.16),
    new Volume(B.Paddle, -11.5, 7.3, 44.3, 2.5),
    new Volume(B.Paddle, -13.1, 8.5, 48, 2.1),
    new Volume(B.Paddle, -14, 11.2, 50.5, 1.8),
    new Volume(B.Paddle, -14.5, 14.5, 51.4, 1.6, 0.1),
    new Volume(B.Paddle, -10, 10.6, 40.4, 2.6),
    new Volume(B.Paddle, -10.5, 14.7, 40.8, 2.5),
    new Volume(B.Paddle, -11, 18.4, 42.1, 2.2),
    new Volume(B.Paddle, -11.6, 21, 44.6, 1.9),
    new Volume(B.Paddle, -12, 22.2, 48, 1.7, 0.1),
  ]
  return { body, left, right, tail }
}

function caldera() {
  // The pelvis is well behind the ground pivot. The hanging belly and
  // shoulder mantle meet quite different floors on a forward charge.
  const body = [
    new Volume(B.Pelvis, 0, 32, 20, 12.4, 1, true),
    new Volume(B.Pelvis, 0, 41, 16, 8.5),
    new Volume(B.Spine, 0, 33, 7, 14, 1, true),
    new Volume(B.Spine, 0, 45, 7, 10.5),
    new Volume(B.Chest, 0, 24.8, -3.4, 10.9, 0.98, true),
    new Volume(B.Chest, 0, 37, -9, 13.5, 1, true),
    new Volume(B.Chest, 0, 49, -8, 10, 0.8, true),
    new Volume(B.Chest, 0, 59, -5, 4.1),
    new Volume(B.Chest, 0, 65, -5.6, 3, 0.44),
    new Volume(B.Chest, 0, 64, 3.3, 2.7),
    new Volume(B.Spine, 0, 59, 11, 3),
    new Volume(B.Neck, 0, 39, -19.8, 9.8, 0.96, true),
    new Volume(B.Nape, 0, 41, -25.6, 8.8, 0.86),
    new Volume(B.Head, 0, 38.5, -32, 8.8, 0.86),
    new Volume(B.Head, 0, 35.2, -38, 4.2, 0.65),
    new Volume(B.Jaw, 0, 29.9, -36.6, 5.6, 0.6),
  ]
  const left: Volume[] = [],
    right: Volume[] = []
  for (let side = -1; side <= 1; side += 2) {
    const arm = side < 0 ? B.LeftUpperArm : B.RightUpperArm
    const leg = side < 0 ? B.LeftThigh : B.RightThigh
    const lead = side < 0 ? 0 : 4.5
    const wrist = side < 0 ? -17.6 : -18.4
    body.push(
      new Volume(B.Spine, side * 9.5, 35, 4, 8, 1, true),
      new Volume(B.Chest, side * 12, 43, -9, 9.2, 1, true),
      new Volume(B.Chest, side * 8, 51, -10, 5.8, 0.78),
      new Volume(B.Chest, side * 6.9, 61.8, -1.8, 2.3),
      new Volume(B.Jaw, side * 6.7, 31.9, -40, 2.6, 0.58),
      new Volume(B.Jaw, side * 7.3, 34.7, side < 0 ? -42 : -43.3, 1.5, 0.46),
      new Volume(arm, side * 15.6, 36.8, -11.4, 8.35, 1, true),
      new Volume(arm, side * 16.7, 27, -8.5, 7, 0.95),
      new Volume(leg, side * 11.5, 30, 19.8 - lead, 8.6, 1, true),
      new Volume(leg, side * 13.4, 22.9, 17 - lead, 6.6, 0.96),
      new Volume(leg + 1, side * 13.1, 15, 20 - lead, 6.25, 0.94),
      new Volume(leg + 1, side * 13.2, 10.4, 24 - lead, 5.5),
      new Volume(leg + 2, side * 14, 5, 23.4 - lead, 4.65, 0.95),
      new Volume(leg + 3, side * 15, 3.4, 17 - lead, 3.1, 0.84),
    )
    const hand = side < 0 ? left : right
    hand.push(
      new Volume(arm + 1, side * 17.4, 20.8, -9.6, 6.8, 0.89),
      new Volume(arm + 1, side * 17.7, 14.4, -13.6, 6.6, 0.84),
      new Volume(arm + 1, side * 16.7, 9.1, wrist + 1.4, 5.5, 0.77),
      new Volume(arm + 2, side * 17, 4.5, wrist, 4.2, 0.73),
      new Volume(arm + 2, side * 20.7, 3.4, wrist - 2, 3.1, 0.75),
      new Volume(arm + 2, side * 13.2, 3.6, wrist - 2.8, 3.1, 0.69),
      new Volume(arm + 2, side * 17, 2.6, wrist - 6.6, 2.3, 0.64),
    )
  }
  const tail = [
    new Volume(B.Tail0, 0, 33, 28.6, 8.2),
    new Volume(B.Tail1, 0, 29, 32.8, 7.9),
    new Volume(B.Tail2, -0.3, 26.9, 36.6, 6.7),
    new Volume(B.Tail3, -0.3, 24.6, 40.3, 5.6),
    new Volume(B.Tail4, 0, 21.8, 43.7, 5.1),
    new Volume(B.Tail5, 0.6, 18.9, 47.3, 4.6, 0.36),
    new Volume(B.Tail6, 1.6, 16.4, 50.8, 4.2),
    new Volume(B.Tail7, 3, 14.4, 54.6, 3.9),
    new Volume(B.Tail8, 4.9, 12.8, 58.5, 3.55, 0.29),
    new Volume(B.Tail9, 7, 11.6, 62.5, 3.2),
    new Volume(B.Paddle, 9.5, 10.9, 66.7, 3.7, 0.36),
    new Volume(B.Paddle, 11.8, 10.4, 71, 5.35, 0.54),
    new Volume(B.Paddle, 13.5, 9.8, 75.4, 2.8, 0.39),
  ]
  return { body, left, right, tail }
}

function nacre() {
  const body = [
    new Volume(B.Pelvis, 0.2, 29, 0, 7.6, 0.9, true),
    new Volume(B.Spine, 0.2, 35.5, -1.5, 7.25, 0.88, true),
    new Volume(B.Chest, 0.2, 43.6, -1.4, 8, 0.97, true),
    new Volume(B.Neck, 0.2, 51.7, -2.3, 4.6),
    new Volume(B.Nape, 0.2, 58.4, -2.9, 4.1, 0.5),
    new Volume(B.Nape, 0.2, 63.1, -4.9, 3.8),
    new Volume(B.Head, 0.2, 65.7, -9.5, 4, 0.62),
    new Volume(B.Head, 0.2, 65.1, -14.3, 3.4, 0.55),
    new Volume(B.Head, 0.2, 62.3, -16.9, 1.75),
    new Volume(B.Jaw, 0.2, 61.2, -15.6, 2.1, 0.4),
  ]
  const left: Volume[] = [],
    right: Volume[] = []
  for (let side = -1; side <= 1; side += 2) {
    const arm = side < 0 ? B.LeftUpperArm : B.RightUpperArm
    const leg = side < 0 ? B.LeftThigh : B.RightThigh
    const x = 0.2,
      z = side < 0 ? -5.15 : -8.35,
      lead = side < 0 ? 0 : 0.85
    // The two shell lobes are offset behind the neck; leave the sightline
    // through the gap above the spine and below the hammerhead open.
    body.push(
      new Volume(B.Pelvis, x + side * 3.3, 29.7, 9, 4.5),
      new Volume(B.Spine, x + side * 4.2, 35.8, 10.8, 5.8, 0.74),
      new Volume(B.Chest, x + side * 5, 43.6, 10.6, 7, 0.84, true),
      new Volume(B.Chest, x + side * 6.3, 50.1, 9.4, 6.25, 0.88, true),
      new Volume(B.Chest, x + side * 7.8, 56.1, 9.1, 4.4, 0.75),
      new Volume(B.Chest, x + side * 7.8, 61.1, 8.5, 2.65, 0.55),
      new Volume(B.Head, x + side * 4.5, 67.4, -10.1, 2.2),
      new Volume(B.Head, x + side * 7.3, 67.3, -9.7, 1.9),
      new Volume(B.Head, x + side * 9.5, 67.2, -9.4, 1.55, 0.4),
      new Volume(arm, x + side * 9, 46.6, -1.8, 4.1, 0.78, true),
      new Volume(arm, x + side * 10.7, 41.7, -0.2 - lead, 2.75),
      new Volume(leg, x + side * 5.6, 25.2, -1.6 - lead, 3.95, 0.93, true),
      new Volume(leg, x + side * 6.3, 19.6, -3.1 - lead, 3.25, 0.88),
      new Volume(leg + 1, x + side * 6.2, 15, -2.7 - lead, 3.1, 0.83),
      new Volume(leg + 1, x + side * 6.2, 11.5, 0.6 - lead, 2.7),
      new Volume(leg + 2, x + side * 6.7, 7.5, 1.1 - lead, 2.75, 0.78),
      new Volume(leg + 2, x + side * 7.3, 3.4, -0.1 - lead, 2.8, 0.73),
      new Volume(leg + 3, x + side * 7.7, 1.65, -4.6 - lead, 1.65, 0.58),
    )
    const hand = side < 0 ? left : right
    hand.push(
      new Volume(arm + 1, x + side * 11.9, 37.5, 1.1 - 2 * lead, 2.5, 0.5),
      new Volume(arm + 1, x + side * 14.2, 33.3, z + 4.1, 2.7, 0.48),
      new Volume(arm + 1, x + side * 16, 29, z + 1.7, 2.25),
      new Volume(arm + 2, x + side * 16.7, 25, z - 0.8, 2.1, 0.42),
      new Volume(arm + 2, x + side * 17.6, 21.7, z - 2.1, 1.65),
      new Volume(arm + 2, x + side * 18, 18.6, z - 3.4, 1.6, 0.36),
      new Volume(arm + 2, x + side * 17.9, 15.6, z - 4.4, 1.5),
      new Volume(arm + 2, x + side * 17.4, 12.8, z - 5.1, 1.4, 0.32),
      new Volume(arm + 2, x + side * 16.5, 10.3, z - 5.25, 1.25),
      new Volume(arm + 2, x + side * 15.6, 8.2, z - 5.1, 1.1, 0.3),
      new Volume(arm + 2, side < 0 ? -15.1 : 14.7, side < 0 ? 6.7 : 6.1, z - 4.8, 0.74),
    )
  }
  // Twice or three times per hinge along the narrow whip: thickening one
  // sphere to fill a whole link would push the resting tip off the street.
  const tail = [
    new Volume(B.Tail0, 0.25, 27.3, 7, 4.1),
    new Volume(B.Tail1, 0.32, 23, 11, 3.4),
    new Volume(B.Tail2, 0.37, 18.4, 14.9, 2.9),
    new Volume(B.Tail3, 0.43, 14.8, 18, 2.45),
    new Volume(B.Tail3, 0.47, 12.3, 20.3, 2.31),
    new Volume(B.Tail4, 0.5, 10.4, 22.4, 2.1),
    new Volume(B.Tail4, 0.55, 8.6, 24.7, 1.95),
    new Volume(B.Tail5, 0.64, 6.9, 27, 1.8, 0.18),
    new Volume(B.Tail5, 0.74, 5.3, 29.5, 1.7),
    new Volume(B.Tail6, 0.86, 4.1, 32, 1.55),
    new Volume(B.Tail6, 0.98, 3.1, 34.7, 1.44, 0.17),
    new Volume(B.Tail7, 1.1, 2.42, 36.9, 1.32),
    new Volume(B.Tail7, 1.2, 2, 38.8, 1.3),
    new Volume(B.Tail7, 1.27, 1.7, 40.7, 1.22, 0.15),
    new Volume(B.Tail8, 1.33, 1.65, 42.5, 1.15),
    new Volume(B.Tail8, 1.39, 1.67, 44.4, 1.07),
    new Volume(B.Tail8, 1.45, 1.8, 46.2, 1, 0.14),
    new Volume(B.Tail9, 1.49, 2.1, 48, 0.91),
    new Volume(B.Tail9, 1.52, 2.5, 49.7, 0.86),
    new Volume(B.Tail9, 1.55, 3, 51.4, 0.81, 0.12),
    new Volume(B.Paddle, 1.58, 3.6, 52.9, 0.75),
    new Volume(B.Paddle, 1.6, 4.2, 54.3, 0.7),
    new Volume(B.Paddle, 1.63, 4.8, 55.6, 0.62, 0.11),
    new Volume(B.Paddle, 1.65, 5.2, 56.7, 0.5),
  ]
  return { body, left, right, tail }
}

export function hull(titan: Titan) {
  switch (titan) {
    case 'vesper':
      return vesper()
    case 'caldera':
      return caldera()
    case 'nacre':
      return nacre()
  }
}
