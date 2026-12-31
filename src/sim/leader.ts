import { ARC_TINT, strokeFlux } from '../core/arc'
import { hash32, rng, set, smoothstep, TAU, v3, type V3 } from '../core/math'
import type { DrawFrame } from '../core/scene'

const RISE = 27

// A positive channel has to form at each conductor independently. A broken
// supply kills pickup immediately, but its luminous trail takes time to cool.
// Lengths are metres; growth is stretched over the playable warning interval.
export class Streamer {
  readonly path = Array.from({ length: RISE + 1 }, () => v3())
  readonly root = this.path[0]
  private readonly fork = v3()
  private readonly tip = v3()
  private seed = 0
  private formation = 0
  private field = 0
  private height = 0
  private glow = 0
  private pulse = 0
  links = 0

  reset(seed: number): void {
    this.seed = seed
    this.formation = this.field = this.height = this.glow = this.links = this.pulse = 0
  }

  excite(field: number): void {
    this.field += (field - this.field) * (field > 0 ? 0.16 : 0.42)
    this.formation = field > 0 ? Math.min(1, this.formation + 0.17 + 0.08 * field) : 0
    if (!this.formation) this.glow *= 0.7
  }

  get pickup(): number {
    // Ionized air left by earlier steps shortens the remaining gap. A
    // single stronger sample can't steal a well established channel.
    return this.formation === 1 ? this.field * (1 + 0.0035 * this.height) : 0
  }

  get committed(): boolean {
    return this.formation === 1 && this.height >= 15
  }

  grow(core: V3, load: number, leading: boolean): void {
    if (!this.formation && !this.links) return
    const stress = Math.min(1, 0.63 + 0.28 * this.field) * this.formation
    const reach = (3 + (RISE - 3) * load * load) * stress * (leading ? 1 : 0.53)
    this.height += (reach - this.height) * 0.32
    this.glow += (stress * (leading ? 1 : 0.54) - this.glow) * 0.34
    this.links = Math.round(this.height)
    this.pulse = this.pulse > this.links + 3 ? -2 : this.pulse + 0.9 + 0.8 * this.field
    // Repeat the same bends as the tip advances. A sustained lean toward
    // the lower charge pocket is interrupted by short, correlated kinks.
    const { root, path, seed } = this
    let dx = 0, dz = 0, step = 1
    for (let i = 1; i <= this.links; i++) {
      const bits = hash32(seed + i)
      if (i === step) {
        // The first few metres leave the electrode steeply. Successive
        // avalanches explore wider angles; no independent per-frame noise.
        const spread = i === 1 ? 0.0018 : 0.0046
        dx = (core.x - root.x) * 0.002 + ((bits >>> 24) - 128) * spread
        dz = (core.z - root.z) * 0.002 + ((bits >> 16 & 255) - 128) * spread
        step += 2 + (bits & 3)
      }
      const p = path[i - 1]
      set(path[i], p.x + dx + ((bits & 255) - 128) * 0.0024, p.y + 1,
        p.z + dz + ((bits >> 8 & 255) - 128) * 0.0024)
    }
  }

  draw(frame: DrawFrame, fade: number): void {
    const { path, root, links } = this
    const light = this.glow * fade
    if (!links || light < 0.04) return
    const width = 0.045 + 0.095 * light
    let split = 2
    for (let i = 1; i <= links; i++) {
      const pulse = Math.max(0, 1 - Math.abs(this.pulse - i) * 0.32)
      const power = (i === links ? 4 : 2.5) + 3.6 * pulse
      const taper = 0.96 - 0.28 * i / links
      frame.beams.add(path[i - 1], path[i], width * (taper + 0.3 * pulse), ARC_TINT, light * power)
      if (i < split || i === links) continue
      // A losing tip coasts along the incoming heading as the brighter
      // channel turns away. Dim progressively instead of ending in a barb.
      const p = path[i], a = path[i - 1], b = path[i + 1]
      let dx = 2 * p.x - a.x - b.x, dz = 2 * p.z - a.z - b.z
      const bend = dx * dx + dz * dz
      if (bend < 0.24) continue
      const seed = hash32(this.seed ^ (i * 733))
      const reach = 3 + (seed & 3)
      const emitted = Math.min(reach, links - i)
      const scale = 0.69 / Math.sqrt(bend)
      dx = dx * scale + 0.36 * (p.x - a.x)
      dz = dz * scale + 0.36 * (p.z - a.z)
      let from = p, to = this.fork
      for (let j = 1; j <= emitted; j++) {
        const bits = hash32(seed + j)
        const u = j / reach
        set(to, from.x + dx + ((bits & 255) - 128) * 0.0036,
          from.y + 0.45 + (bits >>> 24) * 0.002, from.z + dz + ((bits >> 8 & 255) - 128) * 0.0036)
        frame.beams.add(from, to, width * (0.72 - 0.46 * u), ARC_TINT,
          light * (2.15 + 1.6 * pulse) * (1 - 0.88 * u * u))
        from = to
        to = to === this.fork ? this.tip : this.fork
      }
      split = i + reach + 2 + (seed >> 2 & 3)
    }
    if (light > 0.29) frame.lights.add(root.x, root.y + 1, root.z, 7 + 8 * light, 0x9cb4ff, 1.75 * light)
  }
}

// Each edge ends at a node, except along the trunk which is stored from
// the attachment up. A fork shares the actual node its charge came from.
interface Node extends V3 {
  parent: number
  arrival: number
  diameter: number
  power: number
}

export class Leader {
  private readonly nodes: Node[] = []
  private count = 0
  private trunk = 0
  private joined = 0

  private append(x: number, y: number, z: number, parent: number, arrival: number,
    diameter: number, power: number): void {
    const i = this.count++
    const p = this.nodes[i]
    if (!p) {
      this.nodes.push({ x, y, z, parent, arrival, diameter, power })
      return
    }
    p.x = x
    p.y = y
    p.z = z
    p.parent = parent
    p.arrival = arrival
    p.diameter = diameter
    p.power = power
  }

  build(cloud: Readonly<V3>, foot: Readonly<V3>, seed: number, streamer?: Streamer): void {
    const random = rng(seed, 0x617263)
    const height = cloud.y - foot.y
    const join = 32 + 22 * random()
    this.count = 0
    this.joined = streamer?.links ?? 0
    this.append(foot.x, foot.y, foot.z, -1, this.joined ? 0 : 0.57, 0, 0)
    // The return retraces the winning brush, not a new path to the same
    // actor. Anchor it at the measured skin even if the pose has shifted.
    if (streamer) {
      for (let i = 1; i <= this.joined; i++) {
        const p = streamer.path[i]
        this.append(p.x, foot.y + i, p.z, i - 1, 0, 0.17, 18 + 7 * (1 - smoothstep(0, 9, i)))
      }
    }

    // Short persistent runs on top of the much longer steps of the leader.
    // Integrate headings, not independent position noise: a small kink can
    // permanently divert the channel. Resolve finer bends near the strike.
    let h = this.joined, x = this.nodes[this.joined].x, z = this.nodes[this.joined].z
    let step = 0, dx = 0, dz = 0, pinch = 1
    let bendX = 0, bendZ = 0
    while (h < height) {
      if (h >= step) {
        const heading = TAU * random()
        const tilt = (0.19 + 0.68 * random()) * (h < join ? 0.54 : 1)
        dx = Math.cos(heading) * tilt
        dz = Math.sin(heading) * tilt
        step = h + (h < join ? 6 + 13 * random() : 16 + 48 * random())
      }
      if (random() < 0.3) {
        bendX = 1.24 * (random() - 0.5)
        bendZ = 1.24 * (random() - 0.5)
        pinch = 0.74 + random() * 0.46
      }
      const stride = (0.54 + 0.0058 * h) * (0.49 + random())
      const dy = h + 1.36 * stride >= height ? height - h : stride
      const kink = random() < 0.13 ? 2.28 : 0.82
      x += (dx + bendX + kink * (random() - 0.5)) * dy
      z += (dz + bendZ + kink * (random() - 0.5)) * dy
      h += dy
      // In units of the 50 ms approach. A positive streamer comes up late,
      // leaving an insulating gap until the tick of the return stroke.
      const arrival = h < join
        ? 0.57 + 0.64 * (h - this.joined) / (join - this.joined)
        : 1.02 * (height - h) / (height - join)
      const contact = 1 - smoothstep(0, 9, h)
      const air = 0.09 + 0.91 * smoothstep(0, 52, height - h)
      this.append(x, foot.y + h, z, this.count - 1, arrival,
        0.156 * pinch + 0.043 * contact, (18 + 7 * contact) * air * (0.44 + 0.56 * pinch))
    }
    this.trunk = this.count

    // Condition the random walk on the other terminal without straightening
    // the final metres, or steering the upward streamer towards the cloud.
    for (let i = 1; i < this.trunk - 1; i++) {
      const p = this.nodes[i]
      const f = smoothstep(join, height, p.y - foot.y)
      p.x += f * (cloud.x - x)
      p.z += f * (cloud.z - z)
    }
    const top = this.nodes[this.trunk - 1]
    top.x = cloud.x
    top.y = cloud.y
    top.z = cloud.z

    // Losing streamers grow out of the same conductor, not points in air.
    const streamers = this.joined ? 0 : 2 + Math.floor(random() * 3)
    for (let i = 0; i < streamers; i++) {
      this.fork(random, i === 0 ? 0 : Math.floor(12 * random()), 5 + 16 * random(),
        1, TAU * random(), 0.069, 2.9, 0.34 / join, 1)
    }
    let next = join + 6 + 8 * random()
    for (let i = 1; i < this.trunk - 1; i++) {
      const p = this.nodes[i]
      const rise = p.y - foot.y
      if (rise < next) continue
      const reach = 0.14 + 0.86 * random()
      // Even a vertical branch falling for its full arc length must stop
      // above the terminal. Sub-forks obey the same bound independently.
      const run = Math.min(0.94 * rise, 21 + 195 * reach * reach)
      this.fork(random, i, run, -1, TAU * random(), 0.08 + 0.038 * reach,
        3.3 + 2.4 * random(), 1.15 / height, 2)
      next = rise + 14 + (rise < 115 ? 30 : 79) * random()
    }

    // The field concentrates on the outside of sharp turns. Grow short
    // failed leaders there, after the main tree so their draws cannot
    // change either the attachment path or the long forks.
    next = 4 + 5 * random()
    for (let i = 1; i < this.trunk - 1; i++) {
      const p = this.nodes[i]
      const rise = p.y - foot.y
      if (rise > 115) break
      if (rise < next) continue
      const a = this.nodes[i - 1], b = this.nodes[i + 1]
      const tx = (p.x - a.x) / (p.y - a.y) - (b.x - p.x) / (b.y - p.y)
      const tz = (p.z - a.z) / (p.y - a.y) - (b.z - p.z) / (b.y - p.y)
      if (tx * tx + tz * tz < 0.49) continue
      const reach = random()
      const run = 2.5 + 7.5 * reach * reach
      const upward = rise < join
      this.fork(random, i, run, upward ? 1 : -1, Math.atan2(tz, tx),
        0.034 + 0.029 * reach, 1.7 + 1.4 * reach, upward ? 0.34 / join : 1.15 / height, 0)
      next = rise + run + 3 + 15 * random()
    }
  }

  private fork(random: () => number, root: number, run: number, sign: number, angle: number,
    diameter: number, power: number, delay: number, splits: number): void {
    let parent = root
    let tilt = 0.42 + 0.99 * random()
    const stride = Math.max(run / 52, 0.67 + 0.0058 * (this.nodes[root].y - this.nodes[0].y))
    let split = 0.16 + 0.43 * random()
    let s = 0, charge = 1
    while (s < run) {
      if (random() < 0.23) {
        angle += 1.92 * (random() - 0.5)
        tilt += (0.84 - tilt) * 0.48 + 0.65 * (random() - 0.5)
      }
      const p = this.nodes[parent]
      const step = stride * (0.47 + random())
      const next = s + 1.36 * step >= run ? run : s + step
      const ds = next - s
      const dx = tilt * Math.cos(angle) + 1.05 * (random() - 0.5)
      const dz = tilt * Math.sin(angle) + 1.05 * (random() - 0.5)
      const dy = sign * (0.14 + 1.18 * random())
      const k = ds / Math.sqrt(dx * dx + dy * dy + dz * dz)
      s = next
      const u = s / run
      // Long insulating gaps drain the head. Short steps rebuild a
      // pocket over several links rather than flashing individual edges.
      charge += 0.54 * (1.97 - step / stride - charge)
      const width = diameter * (1 - 0.66 * u * u) * (0.29 + 0.71 * charge)
      const light = power * (1 - 0.96 * u * u) * charge
      this.append(p.x + dx * k, p.y + dy * k, p.z + dz * k, parent,
        p.arrival + ds * delay, width, light)
      parent = this.count - 1
      if (splits && run > 12 && u >= split && u < 0.9) {
        const rise = this.nodes[parent].y - this.nodes[0].y
        const length = Math.min(0.87 * rise, run * (0.15 + 0.38 * random()))
        const turn = (random() < 0.5 ? -1 : 1) * (0.55 + random())
        this.fork(random, parent, length, sign, angle + turn, width * 0.69, light * 0.75, delay, splits - 1)
        split += 0.31 + 0.63 * random()
      }
    }
  }

  draw(frame: DrawFrame, age: number, energy: number): void {
    const stepping = age < 0
    const front = age === -3 ? 0.33 : age === -2 ? 0.68 : 1
    const flux = strokeFlux(age)
    const scale = stepping ? 0.47 : 0.35 + 0.65 * Math.sqrt(flux)
    // Branches empty into the first return only. The dart retraces just
    // the ionized trunk; neither stroke changes the geometry of that path.
    const fork = stepping ? 0.17 : age === 0 ? 1 : age === 1 ? 0.16 : 0
    const { beams } = frame
    beams.reserve(beams.count + (fork ? this.count : this.trunk))
    // The still-growing positive channel is drawn by the conductor until
    // the first return; never double its exposure or light a losing tip.
    const bottom = stepping ? this.joined : 0
    for (let i = this.trunk - 1; i > bottom; i--) {
      const a = this.nodes[i], b = this.nodes[i - 1]
      const arrival = Math.max(a.arrival, b.arrival)
      if (stepping && arrival > front) continue
      const pulse = stepping ? 0.078 + 0.16 * smoothstep(front - 0.07, front, arrival) : flux
      const cooling = stepping ? 1 : flux + (1 - flux) * smoothstep(0.085, 0.167, a.diameter)
      beams.add(a, b, a.diameter * scale, ARC_TINT, a.power * pulse * cooling * energy)
    }
    if (!fork) return
    for (let i = this.trunk; i < this.count; i++) {
      const p = this.nodes[i]
      if (stepping && p.arrival > front) continue
      const residual = age === 1 ? smoothstep(0.016, 0.104, p.diameter) : 1
      if (residual > 0) beams.add(this.nodes[p.parent], p, p.diameter, ARC_TINT, p.power * fork * residual * energy)
    }
  }
}
