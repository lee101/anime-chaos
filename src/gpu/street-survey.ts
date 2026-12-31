import { Material, Shape, type Batch, type TerrainGrid } from '../core/scene'

// The width of a row of blacktop measures neither the direction nor the
// width of a street. Project onto the same finite strips used by traffic.
// Store class and signed metres in the old weather byte: four increments
// per 1.5 m post, enough for the 24 m freight boulevard. Class 1 never
// reaches -12 m, so code 64 can hold a contested junction until all its
// legs have arrived. At a corner, two posts can belong to opposite
// shoulders without either centre being in the overlap. Include the
// half-diagonal of each cell in the veto, never in the wheel coverage.
function carriageways(grid: TerrainGrid, weather: Uint8Array): void {
  const { cols, rows, step, material, wetness } = grid
  const junction = 64, guard = step * Math.SQRT1_2
  for (const { a, b, width } of grid.survey) {
    const x = b.x - a.x, z = b.z - a.z
    const length = Math.hypot(x, z)
    const dx = x / length, dz = z / length
    const half = width * 0.5, run = length * 0.5
    const kind = width >= 19 ? 3 : width >= 14 ? 2 : 1
    const cx = a.x + 0.5 * x - grid.x, cz = a.z + 0.5 * z - grid.z
    const rx = Math.abs(dx) * (run + step) + Math.abs(dz) * (half + guard)
    const rz = Math.abs(dz) * (run + step) + Math.abs(dx) * (half + guard)
    const left = Math.max(0, Math.ceil((cx - rx) / step))
    const right = Math.min(cols - 1, Math.floor((cx + rx) / step))
    const top = Math.max(0, Math.ceil((cz - rz) / step))
    const bottom = Math.min(rows - 1, Math.floor((cz + rz) / step))
    for (let row = top; row <= bottom; row++) {
      const v = row * step - cz
      for (let col = left, k = row * cols + left; col <= right; col++, k++) {
        if (material[k] !== Material.Road || wetness[k] === 255) continue
        const u = col * step - cx
        const t = dx * v - dz * u
        if (Math.abs(t) > half + guard) continue
        const s = Math.abs(dx * u + dz * v)
        if (s > run + step) continue
        if (weather[k] || s > run || Math.abs(t) > half) weather[k] = junction
        else weather[k] = (kind << 6) | Math.min(63, 32 + Math.round(t / 0.375))
      }
    }
  }
  for (let k = weather.indexOf(junction); k >= 0; k = weather.indexOf(junction, k + 1)) weather[k] = 0
}

// The road raster is coarser than the entire gutter, and in the port the
// loading yard and carriageway can be one unbroken sheet of asphalt. Survey
// the actual raised edges and transverse paint once per original district.
// 0..31: braking near a stop bar. 32..255: signed 2 cm steps from the foot
// of the kerb, positive into the road. Store enough apron on BOTH sides to
// interpolate the distance on an oblique SW–NE triangle before banding it.
// The rear face can be more than a post away from the nose. Dry concrete
// has neither fetch nor tyre wear; store another signed chart in that byte,
// positive out onto the plaza. Both outputs start clear on their own sites.
export function streetSurvey(
  grid: TerrainGrid,
  pages: readonly Batch[],
  field: Uint8Array,
  weather: Uint8Array,
): void {
  const { cols, rows, step, material, wetness } = grid
  carriageways(grid, weather)
  for (const page of pages) {
    if (page.castShadow) continue
    const { data: d, words, stride, count } = page
    for (let i = 0; i < count * stride; i += stride) {
      const tag = words[i + 7]
      if (((tag >>> 24) & 15) !== Material.Marking || Math.abs(d[i + 1]) > 0.2) continue
      const shape = tag >>> 28
      const length = d[i + 4], height = d[i + 5], width = d[i + 6]
      const kerb = shape === Shape.Box && height > 0.055 && width < 0.55 && length > width
      const stop =
        shape === Shape.Mesh && length >= 2.25 && width >= 0.36 && width <= 0.38 &&
        (tag & 255) >= 160 && height < 0.055
      if (!kerb && !stop) continue
      const x = d[i] - grid.x, z = d[i + 2] - grid.z
      // The dropped nose rotates about its long axis after yaw. Keep that
      // axis fixed across the ramp; a yaw-only quaternion shortcut moves
      // the gutter by a full survey increment at the end of a long pour.
      const cosine = 1 - 2 * (d[i + 9] ** 2 + d[i + 10] ** 2)
      const sine = 2 * (d[i + 8] * d[i + 10] - d[i + 9] * d[i + 11])
      let hand = 1, back = 0
      if (kerb) {
        // Avenue lays the wide walk and its narrow nose together. The
        // backing determines the inward normal, even on a dropped ramp.
        const j = i - stride
        if (j < 0 || words[j + 7] >>> 24 !== ((Shape.Box << 4) | Material.Marking) || d[j + 6] <= width)
          continue
        const side = (d[i + 2] - d[j + 2]) * cosine - (d[i] - d[j]) * sine
        if (Math.abs(side) > d[j + 6] || !side) continue
        hand = Math.sign(side)
        back = Math.abs(side) + 0.5 * d[j + 6]
      }
      const run = length * 0.5 + (kerb ? step * 0.53 : 0.75)
      const span = kerb ? 2.54 + back : 9
      const rx = Math.abs(cosine) * run + Math.abs(sine) * span
      const rz = Math.abs(sine) * run + Math.abs(cosine) * span
      const left = Math.max(0, Math.ceil((x - rx) / step))
      const right = Math.min(cols - 1, Math.floor((x + rx) / step))
      const top = Math.max(0, Math.ceil((z - rz) / step))
      const bottom = Math.min(rows - 1, Math.floor((z + rz) / step))
      for (let row = top; row <= bottom; row++) {
        const dz = row * step - z
        for (let col = left; col <= right; col++) {
          const dx = col * step - x
          const along = Math.abs(dx * cosine + dz * sine)
          if (along > run) continue
          const across = dz * cosine - dx * sine
          const k = row * cols + col
          if (kerb) {
            if (material[k] === Material.Concrete && wetness[k] !== 255) {
              const rear = Math.round(50 * (-hand * across - back))
              if (Math.abs(rear) < Math.abs(weather[k] - 128)) weather[k] = 128 + rear
            }
            const delta = Math.round(50 * (hand * across - width * 0.5))
            if (delta < -96 || delta > 127) continue
            if (field[k] < 32 || Math.abs(delta) < Math.abs(field[k] - 128)) field[k] = 128 + delta
          } else if (field[k] < 32 && material[k] === Material.Road && Math.abs(across) < span) {
            // Rubber builds on the approach. Release it in the crossing,
            // rather than mirroring a second skid inside the junction.
            const lane = weather[k]
            // The bar's local +X is the surveyed +t; +Z points back
            // along the positive lane, even on a 45 degree approach.
            const approach = lane >= 64 ? Math.sign((lane & 63) - 32) : 0
            const fall = approach * across > 0 ? span : 2.1
            const reach = Math.min(1, run - along) * (1 - Math.abs(across) / fall)
            field[k] = Math.max(field[k], Math.round(31 * reach))
          }
        }
      }
    }
  }
}
