import type { District, SceneOptions, Titan } from '../core/world'

// A crown is a first conquest, not a count of plays. Keep the bit positions
// stable across menu reordering, rematches and replays of the same knockout.
export const cities: Record<District, number> = { lido: 1, sable: 2, crown: 4 }
export const rivals: Record<Titan, number> = { vesper: 8, caldera: 16, nacre: 32 }
export const ranks = [
  { crowns: 0, title: 'Awakened', hide: 'Original' },
  { crowns: 1, title: 'Ravager', hide: 'Emberhide' },
  { crowns: 3, title: 'Dreadnought', hide: 'Rime' },
  { crowns: 6, title: 'Apex', hide: 'Eclipse' },
] as const

export class Career {
  private marks = 0
  private equipped = 0

  // One byte is enough to take a local career through the LAN stream: two
  // bits for the chosen hide and one bit per city or opponent. No player ID.
  constructor(code = 0) {
    if (!Number.isInteger(code) || code < 0 || code > 255) return
    this.marks = code >>> 2
    if ((code & 3) <= this.rank) this.equipped = code & 3
  }

  get code(): number {
    return (this.marks << 2) | this.equipped
  }

  get hide(): number {
    return this.equipped
  }

  get count(): number {
    let n = 0
    for (let m = this.marks; m; m &= m - 1) n++
    return n
  }

  get rank(): number {
    const n = this.count
    return ranks.findLastIndex((r) => n >= r.crowns)
  }

  has(mark: number): boolean {
    return !!(this.marks & mark)
  }

  equip(index: number): void {
    if (Number.isInteger(index) && index >= 0 && index <= this.rank) this.equipped = index
  }

  result(options: SceneOptions, phase: 'victory' | 'defeat'): number {
    if (phase !== 'victory' || options.scene !== 'play') return 0
    if (options.mode === 'sandbox' || options.mode === 'dispatch') return 0
    const mark = options.mode === 'battle' ? rivals[options.rival!] : cities[options.district]
    if (this.has(mark)) return 0
    this.marks |= mark
    return mark
  }
}
