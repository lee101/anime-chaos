import type { V3 } from './math'

// High byte of Beams.tint is unused by sRGB conversion. Preserve it on
// record so an arc crossing the same ray as a weapon keeps its own optics.
export const ARC_TINT = 0x80d6e3ff

export interface Flash {
  readonly cloud: Readonly<V3>
  readonly foot: Readonly<V3>
  readonly flux: number
}

export type CircuitState = 'quiet' | 'rising' | 'diverted' | 'caught' | 'grounded'

// Ages are source ticks. The faint descending leader takes about 50 ms;
// one weaker return reuses the established channel after the first pulse.
export function strokeFlux(age: number): number {
  switch (age) {
    case 0: return 1
    case 1: return 0.53
    case 2: return 0.23
    case 3: return 0.46
    case 4: return 0.29
    case 5: return 0.17
    case 6: return 0.09
    case 7: return 0.045
    case 8: return 0.022
    default: return 0
  }
}
