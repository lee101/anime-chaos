// Sections measured in the bind elevations, not in texture space. Positive
// X is distance from the dorsal axis. The second coordinate is Z on a roof,
// Y on a rear elevation. Advance/lift peel a free edge away from its seat;
// its binding stays on this fold, not on the next one behind it.
type Cut = readonly [
  x: number,
  v: number,
  halfBeam: number,
  rise: number,
  cant: number,
  advance?: number,
  lift?: number,
]
export interface Margins {
  rear?: boolean
  depth: number
  limit: number
  section: readonly (readonly [number, number])[]
  paths: readonly (readonly Cut[])[]
}

// A folded strip of cuticle. The three points are a quadratic trace in
// the front elevation (X,Y) or on the underside of the palm (X,Z). Use
// the hand's own horn and hide islands, not the dorsal armour material:
// in particular Caldera's fault displacement would unseat a thin fold.
type Grain = readonly [u: number, v: number]
type Fold = readonly [
  grain: Grain, halfWidth: number,
  x0: number, y0: number, cx: number, cy: number, x1: number, y1: number,
]
const enamel: Grain = [0.1427, 0.443]
const dentine: Grain = [0.105, 0.3974]
const rind: Grain = [0.7537, 0.0874]
const pearl: Grain = [0.0921, 0.7004]
const shell: Grain = [0.6251, 0.9824]
const horn: Grain = [0.9834, 0.0816]
const split: Grain = [0.962, 0.0313]
const palm: Grain = [0.1117, 0.1736]

// Two differently worn banks on the working face; stop before the
// terminal point. The short ridges radiate from the existing saw roots.
const sickle: Fold[] = [
  [dentine, 0.25, 16.53, 25.33, 17.54, 22.34, 16.34, 19.29],
  [enamel, 0.18, 16.28, 19.22, 15.57, 16.4, 14.19, 14.48],
  [rind, 0.14, 15.28, 23.94, 16.21, 23.1, 16.4, 21.69],
  [rind, 0.19, 15.49, 21.34, 16.1, 20.8, 16.34, 19.84],
  [dentine, 0.16, 15.59, 19.18, 16.07, 18.63, 16.15, 17.54],
  [rind, 0.12, 15.64, 17.6, 15.82, 17.24, 15.92, 16.74],
  [rind, 0.17, 15.06, 25.97, 15.45, 25.31, 16.34, 25.25],
  [enamel, 0.12, 15.32, 25.98, 15.88, 25.54, 16.58, 25.63],
]

// Caldera's loaded middle digit turns *out* on the left forefoot. Keep
// growth checks on that nail, not across the gap to its shorter neighbour.
const port: Fold[] = [
  [horn, 0.26, 16.04, 4.53, 16.98, 3.65, 16.88, 1.14],
  [split, 0.23, 17.35, 4.7, 17.92, 3.82, 17.84, 2.43],
  [horn, 0.12, 16.89, 2.22, 17.23, 2.64, 17.61, 2.72],
  [split, 0.16, 16.84, 3.63, 17.17, 3.96, 17.48, 4.28],
  [split, 0.22, 20.09, 4.24, 20.78, 3.42, 20.69, 1.05],
  [horn, 0.18, 20.58, 2.41, 21.06, 2.64, 21.43, 2.56],
  [palm, 0.18, 21.84, 3.79, 22.48, 3.15, 22.84, 1.21],
]
const starboard: Fold[] = [
  [split, 0.24, 16.69, 4.93, 15.84, 3.45, 16.03, 1.13],
  [horn, 0.22, 17.05, 4.41, 17.29, 3.07, 16.85, 1.77],
  [horn, 0.16, 16.19, 2.32, 16.56, 2.65, 16.92, 2.67],
  [split, 0.11, 16.13, 2.86, 16.28, 3.11, 16.59, 3.17],
  [horn, 0.26, 19.89, 4.14, 20.02, 2.62, 20.21, 1.09],
  [split, 0.16, 19.76, 3.34, 20.15, 3.78, 20.92, 3.6],
  [split, 0.21, 22.75, 4.18, 23.53, 3.33, 23.58, 1.38],
]
const callus: Fold[] = [
  [palm, 0.24, 12.59, -20.35, 13.9, -19.01, 16.77, -19.28],
  [palm, 0.18, 12.71, -19.25, 13.76, -18.31, 15.36, -18.48],
  [palm, 0.29, 15.64, -18.61, 18.51, -18.04, 20.27, -20.35],
  [palm, 0.19, 17.96, -17.87, 19.54, -18.08, 20.44, -19.15],
  [palm, 0.2, 13.72, -17.63, 15.53, -16.45, 18.12, -16.99],
  [palm, 0.23, 14.59, -16.45, 16.36, -15.8, 17.47, -16.12],
]

export function handFolds(id: string, side: number, sole: boolean): Fold[] {
  // The horn returns under each nail, stopping behind the worn toe.
  // The more pliant pad bunches into opposed arcs behind that return.
  if (sole) return side < 0 ? [
    [split, 0.21, 16.08, -23.12, 16.66, -24.57, 17.24, -26.05],
    [palm, 0.17, 17.59, -23.85, 17.42, -24.57, 17.74, -25.46],
    [horn, 0.14, 19.94, -22.33, 20.29, -22.72, 20.67, -23.23],
    ...callus,
  ] : [
    [split, 0.19, 15.62, -23.42, 15.81, -24.95, 15.65, -26.22],
    [palm, 0.16, 16.97, -23.73, 16.39, -24.58, 16.68, -25.69],
    [horn, 0.17, 19.62, -22.69, 19.54, -23.69, 20.21, -24.82],
    ...callus,
  ]
  if (id === 'vesper') return sickle
  if (id === 'caldera') {
    return [
      ...(side < 0 ? port : starboard),
      [palm, 0.21, 11.84, 2.28, 12.58, 3.48, 13.76, 3.18],
      [palm, 0.16, 12.52, 1.68, 12.89, 2.39, 13.7, 2.51],
      [palm, 0.19, 14.17, 4.24, 14.76, 3.63, 14.67, 2.08],
    ]
  }
  // The mobile spur opposes the long shell. Its root and the rearmost
  // digit are staggered between sides; leave both apertures open.
  const drift = side < 0 ? 0.24 : 0
  return [
    [pearl, 0.18, 18.09, 21.57, 18.32, 17.4, 17.59, 14.35],
    [shell, 0.15, 18.23, 14.11, 17.56 + drift, 10.34, 15.63 + drift, 7.28],
    [shell, 0.13, 17.62, 20.29, 17.39, 18.57, 17.32, 16.24],
    [pearl, 0.1, 17.49, 14.83, 17.51, 12.86, 16.84 + drift, 10.71],
    [pearl, 0.13, 14.62 - drift, 22.67, 14.26 - drift, 20.96, 14.62 - drift, 19.45],
    [shell, 0.15, 16.44, 23.07, 17.09, 22.67, 17.82, 22.87],
    [pearl, 0.12, 16.94, 22.35, 17.36, 22.05, 17.59, 21.65],
  ]
}

// Lower point of each chevron, outer shoulder of its arris, prominence.
// The growth front changes direction twice as it crosses the scapula.
// Stop on the first turn of the tail, before the axis sweeps to port.
const chevrons = [
  [54, 1.54, 54.62, 0.61],
  [52.5, 1.68, 53.23, 0.83],
  [50.63, 1.93, 51.68, 1.02],
  [47.89, 2.24, 49.77, 1.24],
  [45.11, 2.32, 47.34, 1.46],
  [42.55, 2.35, 45.1, 1.21],
  [40.45, 2.26, 42.81, 1.08],
  [38.42, 2.04, 40.67, 0.99],
  [36.5, 1.92, 38.84, 0.83],
  [34.66, 2.13, 36.37, 0.96],
  [32.74, 2.32, 34.51, 1.07],
  [30.68, 2.44, 32.53, 1.24],
  [28.34, 2.06, 29.86, 1.08],
  [25.95, 1.96, 27.38, 0.91],
  [23.58, 1.8, 24.97, 0.86],
  [21.16, 1.68, 22.34, 0.68],
  [18.95, 1.54, 19.93, 0.53],
]

// A pair of swept enamel lips on each silver scute. Thin inboard return,
// high convex shoulder and a rebated edge. Leave the axial strip of living
// enamel and the underside of each overhang exposed to the charge wave.
export const lips: Margins = {
  rear: true,
  depth: 2.6,
  limit: 16,
  section: [
    [0, -0.69], [0.88, -0.24], [1, 0.12], [0.68, 0.26], [0.61, 0.53],
    [0.24, 0.94], [0.02, 1], [-0.2, 0.87], [-0.75, 0.23], [-1, -0.14],
  ],
  paths: chevrons.map(([tip, x, y, rise], row) => {
    const width = 0.15 + 0.23 * rise
    const heel = 0.65 + 0.12 * Math.cos(row * 1.67)
    const end = tip + 0.57 + 0.33 * rise
    const check = 0.73 + 0.17 * Math.sin(row * 2.31)
    const cut = (t: number, w: number, h: number, cant: number, run = 0, lift = 0): Cut => [
      x + (heel - x) * t,
      y + 0.42 + (end - y - 0.42) * t + 0.81 * t * (1 - t),
      w * width, h * rise, cant * width, run, lift * rise,
    ]
    return [
      cut(0, 0, -0.22, 0),
      cut(0.21, 0.54, 0.32, 0.03),
      cut(0.39, 0.89, 0.71, 0.14),
      cut(0.52, 1, 0.92, 0.29),
      cut(0.62, check, 0.81, 0.38),
      cut(0.71, 0.94, 1.02, 0.43, 0.05, 0.14),
      cut(0.84, 0.79, 0.88, 0.34, 0.13, 0.52),
      cut(0.96, 0.48, 0.54, 0.16, 0.24, 0.81),
      cut(1, 0, 0.14, 0.04, 0.41, 1.03),
    ]
  }),
}

// Overlapping basalt bucklers at the junction of the high, vented crust
// and the moving haunch. Each row runs *away* from the flues. Broad parting
// plane, broken shelf to one side of the keel and a blunt exposed toe.
function buckler(
  x: number, z: number, dx: number, dz: number, w: number, h: number, toe: number,
): Cut[] {
  const cut = (t: number, b: number, r: number, run = 0, lift = 0): Cut => [
    x + t * dx, z + t * dz, b * w, h * r, w * 0.24 * r, toe * run, lift * h,
  ]
  return [
    cut(0, 0, -0.17),
    cut(0.21, 0.63, 0.26),
    cut(0.41, 1.04, 0.67),
    cut(0.54, 1.08, 0.82),
    cut(0.63, 0.82, 0.72),
    cut(0.73, 1.06, 1.1, 0.19),
    cut(0.89, 0.95, 1.04, 0.49, 0.15),
    cut(0.97, 0.64, 0.68, 0.76, 0.33),
    cut(1, 0, 0.12, 1, 0.49),
  ]
}
export const bucklers: Margins = {
  depth: 30,
  limit: 55,
  section: [
    [0, -0.98], [0.92, -0.52], [1, 0.22], [0.91, 0.31], [0.48, 0.39],
    [0.38, 0.89], [0.21, 1], [-0.32, 0.93], [-0.45, 0.85], [-0.98, 0.23], [-0.94, -0.36],
  ],
  paths: [
    buckler(10.72, 9.8, 3.69, 5.37, 1.83, 2.34, 1.51),
    buckler(12.87, 12.81, 2.08, 7.84, 2.19, 3.07, 2.54),
    buckler(8.77, 12.29, 2.44, 6.62, 1.85, 2.28, 1.45),
    buckler(7.72, 17.15, 4.83, 5.63, 2.12, 2.76, 2.15),
    buckler(8.25, 21.94, 2.89, 4.65, 1.77, 1.94, 2.71),
    buckler(6.14, 24.1, 1.68, 4.41, 1.42, 1.55, 2.36),
    buckler(3.45, 15.86, 2.76, 4.99, 1.52, 1.96, 1.21),
    buckler(3.12, 19.47, 2.88, 4.8, 1.94, 2.32, 1.88),
    buckler(2.69, 23.09, 2.47, 4.8, 1.75, 1.91, 1.96),
    buckler(2.28, 27.36, 2.79, 4.64, 1.38, 1.72, 1.61),
    buckler(1.96, 30.91, 1.92, 3.9, 1.16, 1.41, 1.24),
    buckler(10.4, -22.1, 2.73, 6.65, 1.72, 1.81, 1.79),
    buckler(8.44, -23.2, 1.3, 5.71, 1.61, 1.98, 1.48),
    buckler(5.23, -28.46, 0.91, 4.25, 1.38, 1.43, 1.11),
    buckler(13.38, -20.48, 4.14, 4.06, 1.51, 2.41, 2.31),
    buckler(17.12, -18.11, 3.26, 4.23, 1.82, 2.07, 2.75),
    buckler(18.15, -11.93, 3.24, 4.13, 1.71, 2.53, 2.92),
    buckler(15.53, -7.91, 3.23, 5.73, 1.86, 2.8, 2.01),
  ],
}

// A fluted outer wall with two returning edges. On the high shell trace a
// raised rib up the dry face, turning away from the blue resonator wells;
// on the bracer follow the radius, clear of the wrist and claw.
export const flutes: Margins = {
  rear: true,
  depth: -7,
  limit: 19,
  section: [
    [0, -0.65], [0.84, -0.32], [1, 0.21], [0.83, 0.6], [0.52, 0.81],
    [0.29, 0.66], [0.05, 0.83], [-0.22, 1], [-0.55, 0.89], [-0.89, 0.54], [-0.99, 0.03],
  ],
  paths: [
    [
      [4.51, 58.96, 0, -0.18, 0], [5.07, 59.85, 0.41, 0.32, 0],
      [5.62, 60.75, 0.73, 0.6, 0.07], [6.25, 61.65, 0.85, 0.97, 0.19],
      [6.98, 62.4, 0.89, 1.26, 0.29], [7.41, 62.91, 0.78, 1.23, 0.36],
      [7.74, 63.33, 0.84, 1.47, 0.39, 0.11], [7.96, 63.62, 0.67, 1.14, 0.26, 0.56, 0.34],
      [8.07, 63.86, 0.39, 0.85, 0.15, 1.15, 0.62], [8.1, 64.12, 0, 0.37, 0.08, 1.62, 0.81],
    ],
    [
      [9.31, 54.73, 0, -0.21, 0], [9.85, 54.78, 0.41, 0.42, 0.02],
      [10.43, 54.67, 0.71, 0.74, 0.18], [10.96, 54.49, 0.83, 1.13, 0.36],
      [11.44, 54.2, 0.89, 1.25, 0.47, 0.14], [11.71, 53.92, 0.73, 1.15, 0.32, 0.66, 0.27],
      [11.88, 53.7, 0.52, 0.74, 0.02, 1.19, 0.68], [11.92, 53.44, 0, 0.34, -0.18, 1.57, 0.75],
    ],
    [
      [5.8, 48.87, 0, -0.15, 0], [6.32, 48.81, 0.45, 0.41, 0.08],
      [6.96, 48.67, 0.63, 0.83, 0.15], [7.59, 48.43, 0.77, 1.07, 0.27],
      [8.12, 48.12, 0.84, 1.21, 0.34], [8.47, 47.78, 0.76, 1.04, 0.24, 0.21],
      [8.69, 47.56, 0.59, 0.83, 0.13, 0.76, 0.23], [8.82, 47.34, 0, 0.37, -0.24, 1.48, 0.52],
    ],
    [
      [4.62, 45.23, 0, -0.11, 0], [5.16, 45.28, 0.41, 0.33, 0.05],
      [5.67, 45.19, 0.6, 0.62, 0.13], [6.28, 44.93, 0.73, 0.94, 0.29],
      [6.59, 44.78, 0.74, 1.1, 0.31, 0.21], [6.75, 44.61, 0.61, 0.92, 0.19, 0.84],
      [6.91, 44.45, 0.44, 0.69, 0.05, 1.51, 0.26], [7.02, 44.34, 0, 0.23, -0.12, 2.04, 0.61],
    ],
    [
      [13.39, 34.74, 0, -0.14, 0], [13.76, 34.09, 0.48, 0.37, 0],
      [14.25, 33.21, 0.77, 0.68, 0.12], [14.67, 32.35, 0.91, 0.99, 0.26],
      [14.87, 31.83, 0.77, 0.91, 0.38], [15.1, 31.2, 0.82, 1.17, 0.39, 0.16],
      [15.28, 30.69, 0.71, 0.99, 0.29, 0.56], [15.49, 30.19, 0.48, 0.71, 0.19, 1.03, 0.24],
      [15.58, 29.93, 0, 0.27, -0.05, 1.34, 0.38],
    ],
    [
      [11.61, 38.54, 0, -0.13, 0], [12.13, 38.1, 0.49, 0.45, 0.09],
      [12.74, 37.63, 0.76, 0.78, 0.21], [13.32, 37.02, 0.87, 1.14, 0.36],
      [13.84, 36.21, 0.9, 1.27, 0.43], [14.14, 35.52, 0.84, 1.1, 0.42, 0.14],
      [14.44, 34.94, 0.73, 1.12, 0.34, 0.53, 0.12], [14.67, 34.46, 0.43, 0.64, 0.21, 1.03, 0.37],
      [14.82, 34.17, 0, 0.29, 0.11, 1.36, 0.49],
    ],
  ],
}
