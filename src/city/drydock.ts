// The west gate crosses six 3 m hydraulic faces. Neither junction nor
// keeper is a grid address: all consumers use the same world survey.
export const gateX = -151.5
export const gateZ = 73.5
export const gateWidth = 6
export const gateBed = -4.8
export const gateTop = 0.6
export const gateThickness = 0.54

export function leafZ(index: number): number {
  return gateZ + (index - 1) * gateWidth
}
