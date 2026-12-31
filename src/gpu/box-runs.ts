// The primitive starts -Z,-Y,+Z,+X,-X,+Y. Pack the two opposite
// corners first; every pair of axes is now a contiguous run as well.
export function orderBox(indices: Uint32Array): void {
  for (let i = 12; i < 18; i++) {
    const index = indices[i]
    indices[i] = indices[i + 6]
    indices[i + 6] = index
  }
}

// First quad, count. Full corners use commands 0 and 1. Partial corners
// use 1 + the surviving axis mask (X=1, Y=2, Z=4), regardless of octant.
export const boxRuns = [
  [0, 3], [3, 3],
  [2, 1], [1, 1], [1, 2], [0, 1], [2, 2], [0, 2],
] as const

// geoTurn encodes X,Y flips; Z must be their XOR to retain winding.
// Starting from +X,-Y,-Z, an odd flip requires the opposite corner
// (invert both bits) or, for a partial run, a change on an unused axis.
// XZ straddles the two corners and already uses +Z, reversing parity.
// Pack the two-bit corrections by face mask, then by parity, for WGSL.
function corrections(): number {
  let result = 0
  for (let mask = 1; mask <= 7; mask++) {
    const parity = mask === 5 ? 0 : 1
    const unused = (mask + 1) & ~mask
    const toggle = mask === 7 ? 3 : unused & 3
    result |= toggle << (16 * parity + 2 * mask)
  }
  return result >>> 0
}

export const boxTurnFix = corrections()
