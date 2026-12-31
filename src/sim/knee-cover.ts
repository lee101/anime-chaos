import { add, clamp, hash32, length, madd, rotate, scale, set, sub, v3 } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { BuildingSpec } from '../core/world'
import type { FoldBox } from './compound'
import { quay } from './industry'
import { CHARRED, isFlue, type Bay } from './support'

// Part space, +Y along the shaft. A live fold and its two freed ends
// have the same sockets. Scratch is per builder, never retained by a shard.
export class KneeCover {
  readonly model = new Batch(6)
  readonly shift = v3()
  private readonly seat = v3()
  private readonly nose = v3()
  private readonly left = v3()
  private readonly right = v3()

  fit(out: Batch, spec: BuildingSpec, c: Bay, box: FoldBox, sign: number): void {
    const { half, inverse } = box
    const { width, shortening } = c
    const { x, z } = c.bow!
    const seed = hash32(c.index * 7 + sign)
    const damage = clamp((shortening - 0.035) / (0.46 * width), 0, 1)
    const knee = -sign * half
    if (isFlue(spec, c.ix, c.iz)) {
      out.shape(Shape.Cylinder, 0, 0, 0, width, 2 * half, width, 0xad9b7c, Material.Metal)
      // The old flange belongs to the lower can. Rolling beads form one
      // at a time as the shell consumes each successive pitch of metal.
      if (sign < 0) {
        out.shape(Shape.Cylinder, 0, -half + Math.min(0.34, half * 0.5), 0,
          width + 0.16, 0.17, width + 0.16, 0x88492f, Material.Metal)
      }
      const pitch = 0.44
      const step = Math.min(0.18, 0.36 * half)
      for (let i = 0; i < 3; i++) {
        const take = clamp(shortening / pitch - 2 * i - (sign > 0 ? 1 : 0), 0, 1)
        if (!take) break
        const diameter = width + 0.38 * Math.sqrt(take * (2 - take))
        out.shape(Shape.Cylinder, 0, knee + sign * (i + 0.5) * step, 0, diameter,
          step * (1 - 0.46 * take), diameter, i & 1 ? 0x714634 : 0x83533e, Material.Metal)
      }
      return
    }
    if (spec.style === 'gantry') {
      // The welded box folds out on two opposing flats. The plates
      // remain attached to their own web, not the grounded diaphragm.
      const enamel = c.flags & CHARRED ? 0x603c2c : quay[spec.id & 3]
      out.box(0, 0, 0, width, 2 * half, width, enamel, Material.Metal)
      if (damage < 0.07) return
      const across = Math.abs(x) < Math.abs(z)
      const crease = 0.17 * width * damage
      for (let side = -1; side <= 1; side += 2) {
        const face = side * (width / 2 - 0.018)
        const crest = face + side * crease
        set(this.nose, across ? crest : 0, knee + sign * 0.16, across ? 0 : crest)
        for (let end = 0; end < 2; end++) {
          const y = end * 0.36
          set(this.seat, across ? face : 0, knee + sign * y, across ? 0 : face)
          out.beamBetween(this.seat, this.nose, across ? 0.035 : width,
            y ? enamel : 0x854329, Material.Metal, Shape.Box, 0, across ? width : 0.035)
        }
      }
      return
    }
    const gap = Math.min(half * 0.68, width * (0.44 + (seed & 7) * 0.023) * damage)
    out.box(0, sign * gap / 2, 0, width, half * 2 - gap, width,
      sign < 0 ? 0xb4a28b : 0xd3c5ad, Material.Concrete)
    if (!gap) return

    // Only the short hinge loses cover. A confined core remains on
    // the compression side, with a broken shoulder back into formwork.
    const core = width - 0.16 * damage
    const offset = 0.046 * damage
    out.box(-x * offset, knee + sign * gap * 0.51, -z * offset,
      core, gap * 1.03, core, 0x837260, Material.Ruin)
    out.shape(Shape.Rock, 0, knee + sign * gap * 0.82, 0,
      core + 0.22 * damage, gap * 1.28, core + 0.21 * damage, 0xad9e86, Material.Ruin)
    if (damage < 0.16) return
    const across = Math.abs(x) >= Math.abs(z)
    const edge = width * 0.5 - 0.065
    const lap = Math.min(half * 1.8, gap + 0.073)
    const { seat, nose, left, right } = this
    // Follow the actual two corners on the opening face of the square,
    // including on diagonally folding posts. Both halves target the
    // same material point until this end exhausts its embedment.
    for (let side = -1; side <= 1; side += 2) {
      const sx = (across ? Math.sign(x) : side) * edge
      const sz = (across ? side : Math.sign(z)) * edge
      const runout = 0.055 + (side < 0 ? 0.068 : 0.104)
      const flare = damage * (0.105 + 0.08 * damage)
      set(seat, sx, knee + sign * lap, sz)
      rotate(inverse, set(nose, sx + x * flare, 0, sz + z * flare), nose)
      nose.y += knee
      sub(nose, seat, nose)
      const span = length(nose)
      // Plastic strain plus bond slip, not a rubber band across an open break.
      const available = lap * 1.08 + runout
      if (span > available) scale(nose, (lap + runout * 0.71) / span, nose)
      madd(seat, nose, 0.47, side < 0 ? left : right)
      add(seat, nose, nose)
      out.beamBetween(seat, nose, 0.032, side < 0 ? 0x743e2b : 0x925537, Material.Metal, Shape.Box)
    }
    out.beamBetween(left, right, 0.021, 0x98684a, Material.Metal, Shape.Box)
  }
}
