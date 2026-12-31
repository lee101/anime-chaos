import { hash32 } from '../core/math'
import type { BuildingSpec } from '../core/world'

// Fabrication, collision and failure use the same building-local plan.
export function buildingPlan(spec: BuildingSpec): number {
  return spec.style ? hash32(spec.id ^ (spec.floors << 16) ^ (spec.baysZ << 8) ^ spec.baysX) : 0
}

export function stairIndex(spec: BuildingSpec): number {
  return spec.baysX < 3 ? -1 : Math.max(1, Math.floor((spec.baysX - 1) / 3))
}

export function parkingDeck(s: BuildingSpec): boolean {
  return s.style === 'garage' || (!s.style && s.baysX === 5 && s.baysZ === 5 && s.floors === 6)
}

export function deckShop(plan: number, floor: number, x: number, z: number, corner: boolean): boolean {
  return !floor && corner && z > 0 && (plan & 2 ? -x : x) > 0
}

// In a one- or two-bay wing the upper walk turns across the end light.
export function crossWalk(s: BuildingSpec, bit: number, bay: number): boolean {
  const depth = bit < 4 ? s.baysX : s.baysZ
  const run = bit < 4 ? s.baysZ : s.baysX
  return depth <= 2 && (bay === 0 || bay === run - 1)
}

export function ticketHall(s: BuildingSpec): boolean {
  return s.style === 'office' && s.floors <= 6 && Math.min(s.baysX, s.baysZ) <= 2
}

export function loadingDoor(s: BuildingSpec, bit: number, bay: number): boolean {
  // Keep the centre of a shallow boarding hall open for the passenger gate.
  const across = s.baysX >= 3
  const run = across ? s.baysX : s.baysZ
  return s.baysZ > 1 && bit === (across ? 4 : 1) && bay === (run >> 1) - +ticketHall(s)
}

// Air and all later sections carry no glass mass.
export enum Opening { Light, Stair, Door, Lobby, Ticket, Shop, Air, Roller, Riser }

// Closed industrial profiles and bridges have their own section. On mixed
// corners the returns are independent: one can be open and the other sealed.
export function opening(s: BuildingSpec, ix: number, floor: number, iz: number, bit: number): Opening {
  if (bit === 8 && ix === stairIndex(s)) return Opening.Stair
  const x = 2 * ix + 1 - s.baysX, z = 2 * iz + 1 - s.baysZ
  const along = bit < 4 ? z : x
  const run = bit < 4 ? s.baysZ : s.baysX
  const corner = !!along && Math.abs(along) === run - 1
  if (parkingDeck(s))
    return !floor && deckShop(buildingPlan(s), floor, x, z, corner) ? Opening.Shop : Opening.Air
  const bay = bit < 4 ? iz : ix
  if (floor >= 2 || s.floors > 6) {
    if (!s.style && s.floors === 3 && s.baysZ !== 4 && !corner && bit === 4 && ix === 1)
      return Opening.Riser
    return Opening.Light
  }
  if (floor) return s.style && crossWalk(s, bit, bay) ? Opening.Air : Opening.Light
  if (corner) return Opening.Light
  if (s.style && loadingDoor(s, bit, bay)) return Opening.Roller
  const middle = bay === run >> 1
  if (s.style === 'office' || s.style === 'spire') return middle ? Opening.Ticket : Opening.Light
  return s.style === 'hotel' && s.baysZ > 1 && (bit >= 4 || s.baysX < 3) && middle
    ? Opening.Lobby : Opening.Door
}

export function installedPanes(s: BuildingSpec, ix: number, floor: number, iz: number, sides: number): number {
  let glass = 0
  for (let mask = sides; mask; mask &= mask - 1) {
    const bit = mask & -mask
    if (opening(s, ix, floor, iz, bit) < Opening.Air) glass |= bit
  }
  return glass
}
