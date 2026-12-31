import { Material, type TerrainGrid } from '../core/scene'

// Until the first dry sand, the forward sweep can only produce zero.
// Clear even pre-painted wet sand, but leave every other street byte alone.
function clearRow(grid: TerrainGrid, field: Uint8Array, start: number): boolean {
  const { material, wetness, cols } = grid
  for (let i = start; i < start + cols; i++) {
    if (material[i] !== Material.Sand) continue
    if (wetness[i] !== 255) return false
    field[i] = 0
  }
  return true
}

// Slide the three supplies in the completed row together. Dry sand
// seeds a route, other solids stop it; neither owns a survey byte.
function surveyRow(grid: TerrainGrid, field: Uint8Array, start: number, step: number): void {
  const { material, wetness, cols } = grid
  const pitch = step * cols, prior = start - pitch, end = start + pitch
  const hasPrior = prior >= 0 && prior < field.length
  const keep = step > 0 ? 0 : 255 // Only the return sweep inherits a distance.
  let side = 0, diagonal = 0, ahead = 0
  if (hasPrior && material[prior] === Material.Sand)
    ahead = wetness[prior] === 255 ? field[prior] : 255
  for (let i = start; i !== end; i += step) {
    const j = i - pitch + step
    let next = 0
    if (hasPrior && i + step !== end && material[j] === Material.Sand)
      next = wetness[j] === 255 ? field[j] : 255
    if (material[i] !== Material.Sand) side = 0
    else if (wetness[i] !== 255) side = 255
    else {
      side = Math.max(field[i] & keep, Math.max(side, ahead) - 5, Math.max(diagonal, next) - 7)
      field[i] = side
    }
    diagonal = ahead
    ahead = next
  }
}

// Two in-place chamfer sweeps, five counts per post, seven on a diagonal.
// Like offshore fetch this belongs to the original shoreline, not to a
// retreating wave. Live and replay grids share the same survey upload.
export function waterSurvey(grid: TerrainGrid, field: Uint8Array): void {
  const { cols } = grid
  let first = 0
  while (first < field.length && clearRow(grid, field, first)) first += cols
  if (first === field.length) return
  for (let start = first; start < field.length; start += cols) surveyRow(grid, field, start, 1)
  for (let start = field.length - 1; start >= 0; start -= cols) surveyRow(grid, field, start, -1)
}
