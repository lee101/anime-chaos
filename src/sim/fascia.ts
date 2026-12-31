import { hash32, yawQuat } from '../core/math'
import { Material, type Batch } from '../core/scene'

// Letterpress atlas in reading order. The glass tin and the stencil belong
// to the same bay, including after a shear or disconnection of the riser.
const enamel = [
  0x076777, 0x983c28, 0x263c57, 0x3b7562, 0xa83728, 0x284958, 0x26728b, 0x966021,
  0xa93425, 0x31546b, 0x426546, 0x7b463b, 0x155e67, 0xac552a, 0x3c4068, 0x554738,
  0x176764, 0x245567, 0x643d37, 0x283452, 0x6a5738, 0x713848, 0x175371, 0x343c46,
  0x314d59, 0x394954, 0x82401d, 0x295c70, 0x3b625e, 0x274e79, 0x2d615d, 0x624834,
]
const guild = { shop: 0, hotel: 16, industrial: 24, civic: 28 }
const variety = { shop: 15, hotel: 7, industrial: 3, civic: 3 }

export function fascia(
  out: Batch,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
  yaw: number,
  family: keyof typeof guild,
  seed: number,
): number {
  const index = guild[family] + (hash32(seed) & variety[family])
  // Emission on paint: [-0.75, -0.5] is a mains-fed shop. Subtracting
  // 1/4 disconnects the lamp without losing the physical lettering.
  out.rotatedBox(
    x + 0.057 * Math.sin(yaw), y, z + 0.057 * Math.cos(yaw),
    width, height, 0.114, yawQuat(-yaw), enamel[index], Material.Paint, -0.5 - index / 128,
  )
  return index
}
