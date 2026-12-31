import { clamp, copy, normalize, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { STEP } from '../core/world'
import type { StreetDraft, World } from '../core/world'

const LIFE = Math.round(1.5 / STEP)
const CELL = 10
// Each of the 48 travelling fronts can leave at most one sample per step.
const CAPACITY = 48 * LIFE

class Gust {
  readonly at = v3()
  readonly direction = v3()
  tick = 0
  strength = 0
  inverseArea = 0
  previous = 0
}

function bucket(x: number, z: number): number {
  return ((z & 127) << 7) | (x & 127)
}

export class Draft implements StreetDraft {
  lastTick = -Infinity
  private readonly heads = new Float64Array(128 * 128)
  private readonly history: Gust[] = []
  private serial = 0

  constructor(private readonly clock: Pick<World, 'tick'>) {}

  gust(at: Readonly<V3>, direction: Readonly<V3>, strength: number, radius: number): void {
    if (strength <= 0) return
    const key = bucket(Math.floor(at.x / CELL), Math.floor(at.z / CELL))
    const slot = this.serial % CAPACITY
    const g = (this.history[slot] ??= new Gust())
    copy(at, g.at)
    normalize(direction, g.direction)
    this.lastTick = g.tick = this.clock.tick
    g.strength = Math.min(1, strength)
    g.inverseArea = 1 / clamp(radius, 2, CELL) ** 2
    g.previous = this.heads[key]
    this.heads[key] = ++this.serial
  }

  sample(at: Readonly<V3>, direction?: V3): number {
    const tick = this.clock.tick
    if (tick - this.lastTick >= LIFE) return 0
    const x = Math.floor(at.x / CELL)
    const z = Math.floor(at.z / CELL)
    let best = 0
    let source: Gust | undefined
    // Serial numbers, not ring indices: an old link can never follow a
    // recycled slot into an unrelated front. Each chain is newest first.
    const limit = Math.max(0, this.serial - CAPACITY)
    for (let j = z - 1; j <= z + 1; j++) {
      for (let i = x - 1; i <= x + 1; i++) {
        let id = this.heads[bucket(i, j)]
        while (id > limit) {
          const g = this.history[(id - 1) % CAPACITY]
          const age = tick - g.tick
          if (age >= LIFE) break
          id = g.previous
          const peak = g.strength * (1 - age / LIFE)
          if (peak <= best) continue
          // The dust travels at chest height. A pavement anchor feels it;
          // an intact floor immediately above it does not.
          const dy = Math.abs(at.y - g.at.y)
          if (dy >= 2.2) continue
          const dx = at.x - g.at.x
          const dz = at.z - g.at.z
          const r2 = (dx * dx + dz * dz) * g.inverseArea
          if (r2 >= 1) continue
          const value = peak * (1 - r2) * Math.min(1, 2.2 - dy)
          if (value > best) {
            best = value
            source = g
          }
        }
      }
    }
    if (direction && source) copy(source.direction, direction)
    return best
  }
}
