import { v3 } from '../core/math'
import type { V3 } from '../core/math'
import type { Batch } from '../core/scene'

export interface Fixture {
  at: V3
  radius: number
  material: 'wood' | 'steel' | 'concrete' | 'glass'
  fuel?: number // litres
  afloat?: boolean
  // Batch stations, in support order. The block hangs from the jib head;
  // the spreader hangs from the block; only the locks support the box.
  hoist?: {
    jib: number
    chord: number
    falls: number
    block: number
    sling: number
    spreader: number
    cargo: number
  }
  parts: { batch: Batch; first: number; count: number }[]
}

// Only the lab shares a registry with its static skyline. On a full-size
// district the whole near shore, including moored craft, participates.
const districts = new WeakSet<Fixture[]>()
export function districtFixtures(): Fixture[] {
  const fixtures: Fixture[] = []
  districts.add(fixtures)
  return fixtures
}

// The deformable mainland plus its waterfront slips. The opposite shore and
// skyline reuse the same builders without populating the physics index.
export function localToQuay(x: number, z: number): boolean {
  return x >= -126 && x <= 148 && Math.abs(z) <= 144
}

// Seal the range immediately after construction. Keep indices, not views:
// later appends may grow the retained batch and replace its backing store.
export function fixture(
  fixtures: Fixture[] | undefined,
  batch: Batch,
  first: number,
  material: Fixture['material'],
  x: number,
  y: number,
  z: number,
  radius: number,
): Fixture | undefined {
  if (!fixtures || (!districts.has(fixtures) && !localToQuay(x, z))) return
  const item = {
    at: v3(x, y, z),
    radius,
    material,
    parts: [{ batch, first, count: batch.count - first }],
  }
  fixtures.push(item)
  return item
}
