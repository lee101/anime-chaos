import { smoothstep, type V3 } from './math'

// The foot of the column moves with the squall line. A positive circulation
// carries +X towards +Z. The upper levels lag a deflection at the surface.
export interface Spout {
  x: number
  z: number
  y: number // surface under the pressure minimum
  radius: number // radius of maximum wind, metres
  speed: number // peak tangential speed, m/s
  wet: number // ocean fraction of the inflow ring
  descent: number // visible cloud to surface connection, 0..1
  phase: number // accumulated angle at peak wind, radians
  shearX: number // horizontal drift per metre of height
  shearZ: number
  vx: number // translation of the pressure minimum, m/s
  vz: number
}

// Kept flat so a replay sample owns the contact patch as well as the flow.
export interface Condensation extends Spout {
  age: number
  heatX: number
  heatY: number
  heatZ: number
  flash: number
  shock: number
  depletion: number
}

// Finite-core vortex with boundary-layer inflow. Horizontal velocity rises
// linearly at the axis and tends towards conserved circulation outside it.
// Use relative AIR velocity for drag; never force a body onto the streamline.
// Returns false without touching out when the parcel is outside the column.
export function sampleSpout(s: Readonly<Spout>, at: Readonly<V3>, out: V3): boolean {
  const h = at.y - s.y
  if (s.speed <= 0 || h < -1 || h > 360) return false
  const x = (at.x - s.x - s.shearX * h) / s.radius
  const z = (at.z - s.z - s.shearZ * h) / s.radius
  const r2 = x * x + z * z
  if (r2 >= 16) return false
  const fade = (1 - smoothstep(4, 16, r2)) * (1 - smoothstep(240, 360, h))
  const swirl = (2 * s.speed * fade) / (1 + r2)
  const inflow = 0.12 + 0.41 * (1 - smoothstep(1, 36, h))
  out.x = (-z - x * inflow) * swirl
  out.z = (x - z * inflow) * swirl
  // Convergence is strongest just inside the eyewall. At deck level the
  // vertical velocity vanishes; exposed objects roll before they can loft.
  out.y = swirl * (0.19 + 0.5 * r2) * (1 - smoothstep(1.1, 5, r2)) * smoothstep(0, 5, h)
  return true
}
