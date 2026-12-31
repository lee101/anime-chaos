import { clamp, smoothstep } from '../core/math'

// Sable. Join the weigh house, the freight apron and the old cutting.
// Stations increase southward. Shoes and rails share this same survey;
// a damaged bed is sampled separately at the actual axle positions.
export const northStop = -202
export const southStop = 187
export const crossings = [
  { z: -92, half: 11 },
  { z: -36, half: 6 },
  { z: 34, half: 8 },
  { z: 128, half: 8 },
] as const

function transition(t: number): number {
  return t * t * t * (10 + t * (6 * t - 15))
}

export function railX(z: number): number {
  if (z <= -120) return 2
  if (z < -73) return 2 + transition((z + 120) / 47)
  if (z <= 79) return 3
  if (z < 148) return 3 - 13.5 * transition((z - 79) / 69)
  return -10.5
}

export function railHeight(z: number): number {
  // Inset rails at the four road crossings. The check rail disappears
  // back into the ballast shoulder beyond the outer edge of the kerb.
  for (const c of crossings) {
    const d = Math.abs(z - c.z) - c.half
    if (d < 12) return 0.055 + 0.115 * smoothstep(1, 12, d)
  }
  return 0.17
}

// Convert train travel to map coordinates. A rigid wheelbase follows a
// chord between two stations, not a translation in Z on the reverse curve.
export class Chainage {
  private readonly lengths = new Float64Array((southStop - northStop) * 4 + 1)
  readonly length: number

  constructor() {
    let x = railX(northStop), y = railHeight(northStop), s = 0
    for (let i = 1; i < this.lengths.length; i++) {
      const z = northStop + i * 0.25
      const a = railX(z), b = railHeight(z)
      this.lengths[i] = s += Math.hypot(a - x, b - y, 0.25)
      x = a
      y = b
    }
    this.length = s
  }

  metres(z: number): number {
    const u = (z - northStop) * 4
    const i = clamp(Math.floor(u), 0, this.lengths.length - 2)
    return this.lengths[i] + (u - i) * (this.lengths[i + 1] - this.lengths[i])
  }

  station(s: number): number {
    const d = this.lengths
    // Total runout of the curves is under two metres. Start at the
    // projection, then walk back just the residual instead of bisecting.
    let i = clamp(Math.floor(s * 4), 0, d.length - 2)
    while (i && d[i] > s) i--
    return northStop + 0.25 * (i + (s - d[i]) / (d[i + 1] - d[i]))
  }
}
