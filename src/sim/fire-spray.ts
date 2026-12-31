import { copy, dot, hash32, lerp3, madd, scale, smoothstep, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { ParticleKind as P } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { STEP } from '../core/world'
import type { RayHit } from '../core/world'
import { beamTint, WallFlow } from './ablation'
import type { WeaponView } from './combat'

// Rim centres on the baked basalt stacks, from the low rear pair to the nape.
const VENTS = [
  { bone: B.Spine, at: v3(0, 55.4, 17.1), charge: 0.06 },
  { bone: B.Spine, at: v3(0, 64, 10.9), charge: 0.21 },
  { bone: B.Chest, at: v3(-0.4, 69.2, 3.6), charge: 0.36 },
  { bone: B.Chest, at: v3(0, 68.4, -5.6), charge: 0.5 },
  { bone: B.Chest, at: v3(0, 64.1, -12.9), charge: 0.64 },
]

// A few travelling sources follow actual launched fuel, not an unbroken line
// to the current cursor. Old tongues retain their light through a turn.
class Coal {
  readonly origin = v3()
  readonly velocity = v3()
  born = -Infinity
  life = 0
}

export class FireSpray {
  // Four shear stations on the departing core, the last 28 ticks out.
  // Retain the launch frame, not a line to today's cursor or hit point.
  private readonly flight = Array.from({ length: 32 }, () => ({
    origin: v3(),
    axis: v3(),
    across: v3(),
    up: v3(),
    tick: -Infinity,
    range: 0,
    speed: 0,
    share: 0,
  }))
  private lastShot = -Infinity
  private readonly at = v3()
  private readonly velocity = v3()
  private readonly flow = new WallFlow()
  private readonly coals = Array.from({ length: 4 }, () => new Coal())
  private next = 0
  private lastSteam = -Infinity
  private lastFoam = -Infinity
  private lastSplash = -Infinity
  private lastFlare = -Infinity
  private burning = false
  private vented = -Infinity

  step(s: WeaponView): void {
    const { world: w, firing, particles } = s
    const { time, tick, player, effects } = w
    const { at, velocity: v } = this
    // As pressure vents through the mouth, leave the travelling band in
    // the basalt seams visible without clipping the stack rims to white.
    if (s.glow) s.pose.skin.emissive *= 0.29 - 0.16 * smoothstep(0.65, 1, s.wave)
    if (firing === 1) {
      effects.sound('flame', player.mouth, 1.2)
      effects.flash(player.mouth, 0xffbe65, 26, 10, 0.14)
      effects.shake(player.mouth, 0.84)
    } else if (!firing && this.burning) {
      // A last low-pressure spit as the jaw closes, never another heat hit.
      this.vented = time
      madd(player.velocity, s.axis, 12, v)
      particles.spawn(time, P.Spark, player.mouth, v, 16, hash32(tick), 0.095, 0.53, 7, 0.7, 1.2)
    }
    this.burning = firing > 0
    // The rear of a short spit keeps overtaking the mixing layer after
    // the mouth closes. No new contacts, light sources or damage here.
    if (tick - this.lastShot <= 28) this.mix(s)
    if (!firing && player.power !== 'charging') return
    if (tick % 3 !== 0) return
    const vent = VENTS[(tick / 3) % VENTS.length]
    if (s.wave < vent.charge) return
    s.pose.point(vent.bone, vent.at, at)
    copy(player.velocity, v)
    if (firing) {
      v.y += 8
      particles.spawn(time, P.Spark, at, v, 4, hash32(tick + 73), 0.063, 0.49, 5, 0.68, 1.25)
      if (tick % 2 === 0)
        particles.spawn(time, P.Flame, at, v, 1, hash32(tick + 99), 2.45, 0.31, 1.3, 0.34, 0.85)
    } else {
      // Small cinders draw down into the vents before the pressure reverses.
      at.y += 4.3
      v.y -= 17
      particles.spawn(time, P.Spark, at, v, 6, hash32(tick + 91), 0.066, 0.28, 3, 1.4, s.glow)
    }
  }

  shear(s: WeaponView, across: V3, up: V3): void {
    const { tick, player, aim } = s.world
    const shot = this.flight[tick & 31]
    shot.tick = this.lastShot = tick
    shot.range = aim.hit.distance
    shot.share = s.share
    copy(player.mouth, shot.origin)
    copy(s.axis, shot.axis)
    copy(across, shot.across)
    copy(up, shot.up)
  }

  private mix(s: WeaponView): void {
    const { time, tick } = s.world
    const { at, velocity: v } = this
    const { particles } = s
    for (let i = 0; i < 4; i++) {
      // The wide far rolls overlap even at half rate. Stagger them so
      // there is no beat in emission cost or synchronous ring of fire.
      if (i >= 2 && ((tick + i) & 1)) continue
      const lag = 4 + 8 * i
      const shot = this.flight[(tick - lag) & 31]
      if (shot.tick !== tick - lag) continue
      const { axis, across, up, share } = shot
      const age = lag * STEP
      const along = shot.speed * age
      const room = shot.range - along
      if (room < 6) continue
      // Follow the pressure wave on this parcel. Axial momentum is
      // retained, but the shoulder peels off and slows as it mixes.
      const phase = 20 * time - 12.5 * age
      const roll = Math.sin(phase)
      const lift = Math.sin(1.37 * phase)
      const width = Math.min(room * 0.53, (6.2 + 0.079 * along) * (1 + 0.14 * lift))
      const seed = hash32(tick * 4 + i + 0x14ac)
      madd(shot.origin, axis, along, at)
      madd(at, across, width * 0.28 * roll, at)
      madd(at, up, width * 0.22 * lift, at)
      // Fuel-rich shoulders leave a cooler fold above the fast stream.
      // Spend one of the shear packets, not another jet, and reserve
      // clearance for the expanding roll against this launch's blocker.
      if (i > 0 && (tick + 3 * i) % 7 === 0 && room > width + 10) {
        const size = 0.65 * width
        const speed = 46 + 7 * roll
        const life = Math.min(0.86, (room - 1.2 * size) / (speed + 12))
        madd(at, up, 0.24 * width, at)
        scale(axis, speed, v)
        madd(v, across, 8 * roll, v)
        v.y += 10 + 4 * lift
        particles.spawn(time, P.Soot, at, v, 1, seed, size, life, 0, 0, 0.87 * share, 0xd8ccc3)
        continue
      }
      const speed = 187 + 9 * roll
      // Allow for the longest prolate nose and its growth up to expiry.
      const life = Math.min(0.18, (room - 1.04 * width) / (speed + 2.85 * width))
      scale(axis, speed, v)
      madd(v, across, 16 * roll, v)
      madd(v, up, 7 + 12 * lift, v)
      const heat = 0.65 + 0.23 * Math.cos(1.37 * phase)
      particles.spawn(time, P.Breath, at, v, 1, seed, width, life, 0, 0, heat * share, 0xff932b)
      if (i === (tick & 3) && life > 0.05)
        particles.spawn(time, P.Spark, at, v, 3, seed ^ 0xc353, 0.12, life, 19, 1, 1.5, 0xffcb74)
    }
  }

  jet(s: WeaponView, d: V3, hit: RayHit, stream: number): void {
    const { world: w, particles } = s
    const { at, velocity: v } = this
    const { time, tick, player } = w
    const core = stream === 0
    const range = hit.distance
    if (range < 0.1) return
    const seed = hash32(tick * 7 + stream)
    const pulse = Math.sin(17 * time + 2.4 * stream)
    // Keep d(v * age)/d(birth) below the core speed throughout flight.
    // Otherwise faster releases pile up at the tip in stationary beads.
    const speed = (core ? 237 : 193) + (core ? 4 : 8) * pulse
    if (core) this.flight[tick & 31].speed = speed
    const grain = seed / 4294967296
    const diameter = core ? 6.35 + 0.62 * pulse : 4.55 + 0.78 * pulse + grain
    const width = Math.min(diameter, range * 0.35)
    const atRim = smoothstep(0.006, 0.034, 1 - dot(d, s.axis))
    copy(player.mouth, at)
    scale(d, speed, v)
    // Narrow tongues that escape the target shred sooner in clean air.
    // Those intercepted by a real wall or the sea use the full traced path.
    const diffuse = hit.kind === 'miss' && !core ? 0.78 + 0.22 * grain - 0.32 * atRim : 1
    const flight = (range * diffuse) / speed
    // Reserve the prolate parcel's nose at the end of each traced path,
    // including its entrainment growth. Contact splash takes over there.
    const tip = 1.04 * width * (1 + 1.19 * Math.min(1, 2.3 * flight))
    const life = hit.kind === 'miss' ? flight : flight - tip / speed
    // The exposed tongues share the mouth but thin into a cone. Do not
    // add two more white cores when both folds pinch in on the axis.
    const power = core ? 2.48 + 0.47 * pulse : (0.46 + 0.16 * grain) * (1 - 0.61 * atRim)
    particles.spawn(
      time,
      P.Breath,
      at,
      v,
      1,
      seed,
      width,
      life,
      0,
      0,
      power * s.share,
      core ? 0xfff8e9 : 0xffc577,
    )

    if (core && (s.firing - 1) % 10 === 0 && range > 14) {
      const coal = this.coals[this.next]
      this.next = (this.next + 1) % this.coals.length
      copy(at, coal.origin)
      copy(v, coal.velocity)
      coal.born = time
      coal.life = life
    }
    if (core && range > 9 && !(tick & 1)) {
      // Thin incandescent ligaments convect down the measured spine.
      // Air drag shortens their flight; never inherit a sideways aim jump.
      particles.spawn(time, P.Spark, at, v, 3, seed ^ 0x7853, 0.144, life, 4.3, 0.53, 2, 0xffe79d)
    }
    if (stream !== 2 || range < 9) return
    // Dense drops leave the gas stream, inheriting the moving jaw's momentum.
    // The ballistic shader applies wind drag and gravity to each streak.
    madd(player.velocity, d, 86 + 9 * pulse, v)
    v.y += 4
    particles.spawn(
      time,
      P.Spark,
      at,
      v,
      3,
      seed ^ 0x9a75,
      0.108,
      Math.min(0.83, life * 1.6),
      7.5,
      0.38,
      0.93,
      0xffad54,
    )
  }

  steam(s: WeaponView, d: V3, hit: RayHit, core: boolean): void {
    const { tick, effects } = s.world
    const incidence = this.flow.sample(hit, d, tick, core)
    if (tick - this.lastSteam < 8) return
    this.lastSteam = tick
    const v = madd(this.flow.slide, hit.normal, 0.55 + 1.15 * incidence, this.velocity)
    const load = (core ? 1 : 0.48) * s.share
    effects.burst('steam', hit.point, (0.82 + 0.55 * incidence) * load, v)
    if (tick - this.lastFoam < 24) return
    this.lastFoam = tick
    effects.burst('splash', hit.point, (0.91 + 0.32 * incidence + 0.23 * this.flow.sweep) * load, v)
  }

  splash(s: WeaponView, d: V3, hit: RayHit, core: boolean): void {
    const { particles, world: w } = s
    const { tick, time } = w
    const { at, velocity: v } = this
    const n = hit.normal
    const seed = hash32(tick + 0xf1a4)
    const swirl = Math.sin(31 * time)
    const incidence = this.flow.sample(hit, d, tick, core)
    if (core && hit.distance > 9 && s.firing % 6 === 3) {
      // The spent fraction peels off the wall, retaining the motion of
      // the plate. Carbon rises behind the luminous head on its own clock.
      madd(hit.point, n, 0.82, at)
      scale(this.flow.slide, 10, v)
      madd(v, n, 5 + 7 * incidence, v)
      madd(v, hit.velocity, 0.74, v)
      v.y += 11
      particles.spawn(
        time, P.Soot, at, v, 1, seed ^ 0x3524, 6.3, 1.52, 1, 0.27, 1.08 * s.share, 0xdccfc7,
      )
    } else if (core && hit.distance > 9 && s.firing & 1) {
      // The returning gas bridges the cooling tips to the stagnation
      // point without starting on the far side of a thin struck panel.
      // Only the stagnating fraction can reverse. A grazing shot runs
      // along the struck face; it cannot jet straight back up the bore.
      const speed = 23 + 46 * incidence
      const life = Math.min(0.17, (hit.distance * 0.24) / speed)
      const diameter = Math.min(5.7 + 0.9 * swirl, hit.distance * 0.26)
      madd(hit.point, n, 0.36 * diameter, at)
      scale(n, speed, v)
      madd(v, this.flow.slide, 26, v)
      madd(v, hit.velocity, 0.68, v)
      particles.spawn(
        time,
        P.Breath,
        at,
        v,
        1,
        seed ^ 0x3524,
        diameter,
        life,
        0,
        0,
        (1.03 + 0.93 * incidence + 0.31 * swirl) * s.share,
        0xffe096,
      )
    }
    if (tick - this.lastSplash < 2 || (core && tick - this.lastSplash === 2 && tick % 4 !== 0))
      return
    this.lastSplash = tick
    // The normal component stagnates. The remainder skims the struck surface
    // and curls upward; shed drops arc away faster than the adhering flame.
    madd(hit.point, n, 0.48, at)
    scale(this.flow.slide, 18 + 4 * swirl, v)
    // A square hit divides into two lateral wall jets. Shed alternately
    // from the faster bank; glancing contacts keep their incident slip.
    const side = (core ? 22 : 12) * incidence * Math.sin(13 * time)
    v.x += side * n.z
    v.z -= side * n.x
    madd(v, n, 3.7 + (core ? 7 * incidence : 0), v)
    madd(v, hit.velocity, 0.64, v)
    v.y += 4
    particles.spawn(
      time,
      P.Flame,
      at,
      v,
      1,
      seed,
      core ? 5.8 : 3.9,
      0.34,
      4,
      0.35,
      (core ? 2.38 + 0.51 * swirl : 1.06) * s.share,
      0xffdb93,
    )
    madd(v, n, 6, v)
    particles.spawn(
      time,
      P.Spark,
      at,
      v,
      core ? 4 : 2,
      seed ^ 0xa724,
      0.094,
      0.47 + 0.13 * swirl,
      14,
      0.37,
      1.25,
      0xffbb63,
    )
    if (tick - this.lastFlare >= 11) {
      this.lastFlare = tick
      w.effects.flash(at, 0xff8834, core ? 16 : 11, core ? 8 : 5, 0.17)
    }
  }

  draw(s: WeaponView, frame: DrawFrame): void {
    const { world: w, glow, wave, pose, firing } = s
    const { time, player, aim } = w
    const { lights } = frame
    const p = this.at
    for (const coal of this.coals) {
      const age = time - coal.born
      if (age >= coal.life) continue
      const strength = smoothstep(0, 0.08, age) * (1 - smoothstep(0.5, 1, age / coal.life))
      madd(coal.origin, coal.velocity, age, p)
      lights.add(p.x, p.y, p.z, 19 + 6 * age, 0xff7022, 4 * strength)
    }
    const age = time - this.vented
    if (glow <= 0 && age >= 0.57) return
    const pulse = Math.sin(29 * time) + 0.45 * Math.sin(47 * time)
    for (let i = 0; i < VENTS.length; i += 2) {
      const vent = VENTS[i]
      const rise = glow * smoothstep(0, 0.19, wave - vent.charge)
      const coal = 1 - smoothstep(0.04, 0.57 - 0.052 * i, age)
      if (!rise && !coal) continue
      pose.point(vent.bone, vent.at, p)
      const flicker = Math.sin(18 * time - i * 1.7)
      const heat = Math.max(rise, coal * 0.76) * (3.6 + flicker + 0.4 * pulse)
      lights.add(p.x, p.y, p.z, 10, rise >= coal ? 0xff640d : 0xff2507, heat)
    }
    if (glow <= 0) return
    const pressure = glow * smoothstep(0.62, 1, wave)
    const mouth = player.mouth
    if (pressure > 0) {
      lerp3(pose.pivots[B.Jaw], mouth, 0.66, p)
      if (firing) {
        // Two semicircles across the actual bore. Their luminous areas
        // add to the jet disc and each can clear a different lip or tooth.
        // Sample at each half-disc centroid on the jaw's lateral axis.
        const radius = 2.4 + 0.13 * pulse
        const offset = radius * (4 / (3 * Math.PI))
        const span = 14 * Math.SQRT1_2 * radius
        const palette = pose.skin.matrices
        const k = 16 * B.Jaw
        const dx = palette[k] * offset, dy = palette[k + 1] * offset, dz = palette[k + 2] * offset
        const heat = 5.9 * pressure * Math.sqrt(2.4 * s.share * (1 + 0.13 * pulse))
        lights.add(p.x - dx, p.y - dy, p.z - dz, span, 0xff9d42, heat)
        lights.add(p.x + dx, p.y + dy, p.z + dz, span, 0xff9d42, heat)
      } else lights.add(p.x, p.y, p.z, 16, 0xff9d42, pressure * 4)
    }
    if (!firing) return
    const { hit } = aim
    const { beams } = frame
    // Depth-tested incandescence inside the volume. Follow the actual
    // hinge through the split jaw, then turn at the traced aperture. The
    // tusks still occlude the stream, even in a side view during recoil.
    const heat = s.share * (1 + 0.13 * pulse)
    lerp3(pose.pivots[B.Jaw], mouth, 0.24, p)
    // At a closed aperture the fuel is still venting. Give the true
    // strike to the inner segment; there is no downstream pilot to carry
    // it. Never put a cap on the internal join of a free stream.
    const closed = hit.distance < 0.1
    const solid = hit.kind !== 'miss' && hit.kind !== 'water'
    const stop = closed && solid
    beams.add(p, stop ? hit.point : mouth, 4.8 + 0.26 * pulse,
      stop ? beamTint(0xff9e32, hit) : 0xff9e32, 2.4 * heat)
    const seated = solid ? 1 - smoothstep(0, 6.4, hit.distance) : 0
    if (seated) {
      // Moment match the same stagnation sheet as fxFan. The first
      // moment carries the incoming tangential motion. Sample the two
      // lobes across the jaw, *in* the receiving tangent plane, so a
      // cheek or knuckle can shadow one outlet without killing both.
      const n = hit.normal, r = 1.9
      const m = pose.skin.matrices, k = 16 * B.Head
      const incident = -dot(s.axis, n)
      const lean = m[k] * n.x + m[k + 1] * n.y + m[k + 2] * n.z
      const along = (0.82 + 0.58 * incident) * r
      madd(hit.point, n, along, p)
      madd(p, s.axis, 0.58 * r, p)
      const dx = 1.48 * r * (m[k] - lean * n.x)
      const dy = 1.48 * r * (m[k + 1] - lean * n.y)
      const dz = 1.48 * r * (m[k + 2] - lean * n.z)
      const energy = seated * heat * (0.45 + 0.55 * Math.max(0, incident))
      // An oblate sheet with a bright core; each station accounts for
      // half the projected hot area, not the full smoky outer diameter.
      lights.add(p.x + dx, p.y + dy, p.z + dz, 14 * r, 0xff9b49, 3.9 * energy)
      lights.add(p.x - dx, p.y - dy, p.z - dz, 14 * r, 0xff9b49, 3.9 * energy)
    }
    if (closed) return
    const hot = Math.min(hit.distance, 39 + 4 * pulse)
    madd(mouth, s.axis, hot, p)
    const rim = hot === hit.distance ? beamTint(0xff8b1e, hit) : 0xff8b1e
    beams.add(mouth, p, 6.4 + 0.48 * pulse, rim, 1.85 * heat)
    // A much fainter, narrower pilot keeps the contact connected on the
    // very first tick and through fast turns. In open air only the cooling
    // fuel travels beyond the white throat, without a luminous end cap.
    if (hit.kind !== 'miss' && hit.distance > hot)
      beams.add(p, hit.point, 4.4 + 0.41 * pulse, beamTint(0xff6811, hit), 0.16 * heat)
    const open = 1 - seated
    madd(mouth, s.axis, Math.min(13, hot * 0.5), p)
    lights.add(p.x, p.y, p.z, 22, 0xff8a25, 7 * heat * open)
    if (!solid) return
    madd(hit.point, hit.normal, 1.45, p)
    lights.add(p.x, p.y, p.z, 15, 0xff7923, (10 + pulse) * s.share * open)
  }
}
