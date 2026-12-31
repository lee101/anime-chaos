import { printContact } from './contact-modes'
import type { Clip } from './mix'

// These are points on the recorded force envelope, not more collisions.
// Source ms, pressure below the split, surface detail above it. Print into
// the original mono take at decode so every view shares the same motion,
// including a replay that enters partway through a release.
type Shape = [ms: number, body: number, edge: number][]
// The frame takes the first pressure, not the whole falling shower.
const glazing: Shape = [[0, 0.58, 1], [130, 0.58, 1], [230, 0.28, 1], [425, 0.2, 0.95]]
// Chips lose the backing slab as they separate. Keep their last hard
// bounces without sustaining a second low roar beneath the collapse.
const fragments: Shape = [[0, 0.81, 1], [85, 0.74, 1], [210, 0.39, 0.89], [920, 0.36, 1]]
const envelopes: Partial<Record<Clip, Shape>> = {
  glass: glazing, glassb: glazing, rubble: fragments, rubbleb: fragments,
  // Three different transfers from the first pad to the toes. The step's
  // surface/film filter still acts on the result at the instant of contact.
  step: [[0, 0.93, 1.66], [18, 1.04, 1.18], [60, 1.06, 0.57], [116, 1.12, 0.65],
    [140, 0.79, 1.47], [169, 1.08, 0.77], [221, 0.8, 0.48], [243, 0.95, 1.22], [321, 0.83, 0.56]],
  stepb: [[0, 0.92, 1.14], [12, 1.07, 1.61], [48, 1.1, 0.64], [114, 1.06, 0.55],
    [125, 1.06, 1.43], [176, 1.12, 0.54], [208, 0.72, 0.57], [231, 1.07, 1.18],
    [287, 0.74, 0.42], [306, 0.96, 1.12], [340, 0.8, 0.68]],
  stepc: [[0, 1, 1.76], [27, 1.09, 1.02], [78, 0.88, 0.53], [108, 1.08, 0.64],
    [141, 0.86, 1.61], [164, 1.1, 0.72], [228, 0.86, 0.51], [253, 1, 1.16], [326, 0.8, 0.5]],
  // Air passes the separated tips even on a miss. No tooth, skin or
  // ground contact in the swing. Its pressure maximum is at 140 ms.
  claw: [[0, 0.82, 0.69], [96, 1.28, 1.14], [116, 0.97, 0.55], [141, 1.31, 1.24],
    [162, 1.12, 0.59], [180, 1.13, 1.21], [201, 0.74, 0.51], [221, 0.96, 1.28],
    [247, 0.84, 0.64], [268, 0.92, 1.12], [310, 0.81, 0.58]],
  bite: [[0, 0.88, 1.42], [35, 1.09, 1.29], [61, 1.12, 0.69], [83, 0.87, 0.54],
    [96, 1.17, 1.47], [128, 1.09, 0.74], [153, 0.82, 0.62], [179, 1, 1.17], [231, 0.9, 0.63]],
  chitin: [[0, 1.07, 1.44], [43, 1.18, 0.86], [74, 0.89, 0.51], [91, 1.07, 1.46],
    [128, 1.21, 0.69], [166, 0.89, 0.56], [189, 1.13, 1.39], [215, 1.17, 0.96],
    [253, 0.82, 0.47], [272, 0.94, 1.16], [325, 0.56, 0.47]],
  // Loaded section, then the short reversals as concrete lets the bar go.
  stress: [[0, 1, 0.82], [256, 1.15, 1.26], [378, 0.92, 0.56], [482, 1.06, 1.17],
    [713, 0.8, 0.48], [847, 0.5, 0.36], [899, 0.68, 1.08], [1140, 0.54, 0.4],
    [1204, 0.71, 1.03], [1423, 0.47, 0.41], [1461, 0.68, 1.02], [1886, 0.52, 0.46]],
  rebar: [[0, 1.19, 0.74], [210, 1.27, 0.68], [376, 1.08, 1.38], [435, 1, 0.58],
    [519, 1.23, 1.22], [650, 1.07, 0.63], [704, 1.12, 1.34], [818, 1.17, 0.76],
    [935, 0.95, 0.55], [994, 1.18, 1.22], [1118, 1.09, 0.84], [1275, 0.78, 0.69], [1410, 1, 1]],
}

// Round the newly exposed crests only. Leave the recorded floor, air
// between releases, and the mixer's gain calibration alone.
function crest(x: number, peak: number): number {
  const knee = peak * 0.88
  const over = Math.abs(x) - knee
  return over <= 0 ? x : Math.sign(x) * (knee + over / (1 + over / (peak - knee)))
}

// One pressure release, in the same 48 kHz source time as the impact
// pickups. The pad springs back first. Successively shorter stretches
// of the lip scrape over the hooked teeth before the free tip flexes.
export const snapSeconds = 0.24

export function printSnap(data: Float32Array): void {
  printContact({
    // Pressure leaves the narrow gripping ridge first. Resolve that
    // release above the coincident arm sweep before the whole pad folds.
    peak: 0.65, strain: 0.23, slip: 0.94,
    forces: [[1, 0.67, 130], [7, -0.54, 370], [15, 0.48, 150], [33, -0.72, 92],
      [46, 0.56, 63], [55, -1, 38], [59.4, 0.51, 46], [72, 0.44, 195], [96, -0.29, 330]],
    modes: [[118, 24, 0.93], [209, 18, -0.74], [377, 13, 0.9], [616, 11, -0.64],
      [1053, 8, 0.91], [1694, 6, -0.79], [2771, 4, 0.93], [4383, 2.4, 0.71]],
  }, data)
  // Grain follows the sliding speed of the loaded edge, not a separate
  // white-noise hit. Remove static deflection and roll off both the grit
  // and the newly exposed crests above the shell's last useful mode.
  let seed = 0x285ab219, last = 0, slip = 0, dc = 0, pole = 0, smooth = 0
  for (let i = 0; i < data.length; i++) {
    const x = data[i]
    slip += 0.024 * (Math.abs(x - last) - slip)
    last = x
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    const rub = crest(1.36 * x + 7 * slip * (seed / 0x80000000), 0.69)
    dc += 0.006 * (rub - dc)
    pole += 0.49 * (rub - dc - pole)
    smooth += 0.49 * (pole - smooth)
    data[i] = smooth * Math.min(1, (data.length - 1 - i) / 480)
  }
}

function shape(data: Float32Array, rate: number, points: Shape): void {
  const split = 1 - Math.exp(-2 * Math.PI * 610 / rate)
  let low = 0, i = 0
  let [, body, edge] = points[0]
  for (let j = 1; j <= points.length; j++) {
    const hold = j === points.length
    const [ms, b, e] = points[hold ? j - 1 : j]
    const end = hold ? data.length : Math.round(ms * rate / 1000)
    const db = (b - body) / (end - i), de = (e - edge) / (end - i)
    for (; i < end; i++) {
      low += split * (data[i] - low)
      data[i] = crest(low * body + (data[i] - low) * edge, 0.69)
      body += db
      edge += de
    }
  }
}

// Steel under load and flexing plates both have a very strong sustained
// squeal. Trade part of that register for the motion of the backing:
// a floor, a dragging edge or the much more heavily damped hide.
type Shear = [
  squealHz: number, q: number, loss: number, yieldPoint: number,
  backingHz: number, damping: number, coupling: number, grit: number,
]
const surfaces: Partial<Record<Clip, Shear>> = {
  stress: [785, 3, 0.74, 0.095, 265, 0.27, 0.45, 6],
  scrape: [940, 3, 0.54, 0.08, 465, 0.3, 0.45, 4],
  chitin: [810, 1.5, 0.67, 0.13, 370, 0.43, 0.81, 4.5],
}

function shear(data: Float32Array, rate: number, surface: Shear): void {
  const [hz, q, loss, yieldPoint, backing, damping, coupling, grit] = surface
  // Unity-peak bandpass. Only this component loads the sliding joint.
  const angle = 2 * Math.PI * hz / rate
  const width = Math.sin(angle) / (2 * q)
  const feed = width / (1 + width)
  const feedback = 2 * Math.cos(angle) / (1 + width)
  const drag = (1 - width) / (1 + width)
  const high = 1 / (1 + Math.tan(Math.PI * 1520 / rate))
  const ms = 1000 / rate, relax = Math.exp(-22 / rate)
  const tune = 2 * Math.PI * backing / rate
  let a = 0, b = 0, low = 0, travel = 0, step = tune, velocity = 0, bend = 0
  for (let i = 0; i < data.length; i++) {
    const x = data[i]
    const ring = feed * x + a
    a = feedback * ring + b
    b = -feed * x - drag * ring
    const rest = x - loss * ring
    const grain = high * (rest - low)
    low = 2 * (rest - grain) - low

    // A crest in the recorded texture breaks static friction only after
    // enough travel. Let strain leak away in pauses. A loaded joint is
    // stiffer; successive slips can also interrupt a previous recoil.
    travel = travel * relax + ms * Math.abs(ring)
    if (travel * Math.abs(grain) > yieldPoint) {
      const load = Math.min(1, travel * 0.58 + Math.abs(grain))
      step = tune * (0.64 + 0.72 * load)
      velocity += Math.sign(grain) * coupling * load
      travel = 0
    }
    velocity -= step * (bend + damping * velocity)
    bend += step * velocity
    data[i] = crest(rest + bend + grain * grit * Math.abs(bend), 0.69)
  }
}

// A second, heavier fold catches only after sufficient air has passed and
// the primary flow reverses. The recording supplies both that impulse and
// its spacing. The released pressure excites a lossy throat; no free-running
// pitch, repeated grain or noise bed when the animal runs out of air.
type Tract = [chestHz: number, fill: number, closure: number, peak: number]
const throats: Partial<Record<Clip, Tract>> = {
  caldera: [82, 2.3, 0.76, 0.69], vesper: [156, 1.35, 0.58, 0.69], nacre: [107, 1.95, 0.94, 0.52],
  hurt: [145, 1.16, 0.78, 0.6], hurtb: [99, 1.6, 0.88, 0.47], hurtc: [115, 1.44, 0.82, 0.68],
}

function voice(data: Float32Array, rate: number, [hz, fill, closure, peak]: Tract): void {
  const split = 1 - Math.exp(-2 * Math.PI * 430 / rate)
  const follow = 1 - Math.exp(-185 / rate)
  const tune = 2 * Math.PI * hz / rate
  const threshold = fill * rate / 1000
  let flow = 0, air = 0, pressure = 0, chest = 0, velocity = 0
  for (let i = 0; i < data.length; i++) {
    const x = data[i], last = flow
    flow += split * (x - flow)
    const drive = Math.abs(x)
    pressure += follow * (drive - pressure)
    air += drive
    if (air >= threshold && flow < 0 && last >= 0) {
      velocity += closure * pressure * 1.9
      air = 0
    }
    // Tension rises with pressure. Keep the flutter in the upper tract;
    // the body still carries through a brief closure of the airway.
    const step = tune * (0.91 + pressure)
    velocity -= step * (chest + 0.33 * velocity)
    chest += step * velocity
    const pinch = Math.min(0.62, Math.max(-0.48, 2.7 * chest))
    const wet = velocity * 0.79 - (x - flow) * pinch
    data[i] = crest(x * 0.99 + wet * Math.min(1, pressure * 13), peak)
  }
}

export function articulate(cue: Clip, buffer: AudioBuffer): void {
  const points = envelopes[cue], surface = surfaces[cue], throat = throats[cue]
  if (!points && !surface && !throat) return
  const data = buffer.getChannelData(0)
  if (points) shape(data, buffer.sampleRate, points)
  if (surface) shear(data, buffer.sampleRate, surface)
  if (throat) voice(data, buffer.sampleRate, throat)
}
