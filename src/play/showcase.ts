import { DEG, lerp, set, smoothstep } from '../core/math'
import { isAster } from '../core/heroine'
import { Bone as B, type Rig } from '../core/rig'
import { Batch, createSky, type DrawFrame } from '../core/scene'
import { isDuel, type District, type Light, type SceneOptions, type Titan } from '../core/world'
import type { Renderer } from '../gpu/renderer'
import { TUNING } from '../sim/combat'
import { Pose } from '../sim/pose'
import { coasts } from '../ui/display'
import { Slice } from './slice'
import { Weather } from './weather'

// Bake the actual undamaged streets once. Retain only their render data: no
// traffic updates, AI, combat, replay recorder or running simulation on title.
class Waterfront {
  readonly frame: DrawFrame
  readonly x: number
  readonly z: number
  light: Light

  constructor(options: SceneOptions, rig: Rig) {
    const world = new Slice(options, rig, 1920, 1080)
    const frame = (this.frame = world.draw())
    this.x = world.city.spawn.x
    this.z = world.city.spawn.z - (options.district === 'lido' ? 0 : 9)
    this.light = options.light
    frame.retained.push(frame.dynamic)
    frame.dynamic = new Batch(0)
    frame.skin = null
    frame.camera.cutawayRadius = 0
  }

  illuminate(options: SceneOptions): void {
    if (options.light === this.light) return
    const f = this.frame
    const rain = options.light === 'storm'
    if (rain !== (this.light === 'storm')) {
      // Same two land wetness levels as createDistrict. Preserve the water mask.
      const grid = f.terrain!
      const wet = grid.wetness
      for (let i = 0; i < wet.length; i++) {
        if (wet[i] !== 255) wet[i] = rain ? 180 : 0
      }
      for (let i = 0; i < wet.length; i += grid.cols) {
        grid.mark(i)
        grid.mark(i + grid.cols - 1)
      }
      grid.revision++
      f.water[0].waves = rain ? 0.36 : 0.16
    }
    this.light = options.light
    f.sky = createSky()
    new Weather(options, f)
  }
}

// Three-quarter views from the seaward side of each street. A longer lens
// keeps the hands and head of the low, long quadruped inside the same frame.
const stance = {
  vesper: { distance: 110, turn: 16, period: 4.6 },
  caldera: { distance: 132, turn: 21, period: 5.3 },
  nacre: { distance: 122, turn: 13, period: 4.1 },
}
const bearing = { lido: 8, sable: -12, crown: 7 }

// Look across the long axis of the coast road, freight apron and promenade.
// Both feet and the camera are in one world, so light, shadows and reflections
// stay continuous across the centre of the matchup.
const aprons = {
  lido: { x: -74, z: 242, bearing: -3 },
  sable: { x: 14, z: 233, bearing: 5 },
  crown: { x: -17, z: 225, bearing: 2 },
}

export class Showcase {
  private readonly cities = new Map<District, Waterfront>()
  private readonly models = new Map<Titan, Pose>()
  private city!: Waterfront
  private selection!: SceneOptions
  private last = -Infinity
  private since = 0
  private readonly reduced = matchMedia('(prefers-reduced-motion: reduce)')

  constructor(
    options: SceneOptions,
    private readonly display: Renderer,
  ) {
    // Subsequent city changes never construct a world on input.
    const rig = display.rigs.get(options.titan)!
    for (const district of Object.keys(coasts) as District[]) {
      const street = new Waterfront(
        {
          ...options,
          district,
          scene: 'play',
          mode: 'sandbox',
          rival: undefined,
          light: coasts[district].light,
        },
        rig,
      )
      this.cities.set(district, street)
    }
  }

  private model(titan: Titan): Pose {
    let actor = this.models.get(titan)
    if (!actor) {
      actor = new Pose(this.display.rigs.get(titan)!)
      actor.skin.color = TUNING[titan].rgb
      this.models.set(titan, actor)
    }
    return actor
  }

  select(options: SceneOptions, hide: number, aspect: number): void {
    const now = performance.now()
    const rival = isDuel(options.mode) ? options.rival : undefined
    // Changing one member of a pair shouldn't restart the other one's idle
    // or repeat the pullback. Solo and paired shots have different marks.
    if (this.selection?.district !== options.district || !!this.selection.rival !== !!rival)
      this.since = now
    this.selection = { ...options, rival }
    this.city = this.cities.get(options.district)!
    this.city.illuminate(options)
    const { frame } = this.city
    frame.skin = this.model(options.titan).skin
    frame.rival = rival ? this.model(rival).skin : null
    this.display.select(options.titan, rival, hide)
    this.resize(aspect)
    this.draw(now)
  }

  resize(aspect: number): void {
    this.city.frame.camera.aspect = aspect
    this.last = -Infinity
  }

  draw(now: number): void {
    const still = this.reduced.matches
    if (this.last !== -Infinity && (still || now - this.last < 1000 / 30 - 1)) return
    this.last = now
    const { frame, x, z } = this.city
    const { titan, district, rival } = this.selection
    const c = frame.camera
    const t = (frame.time = still ? 0 : Math.max(0, now - this.since) / 1000)
    const reveal = still ? 0 : Math.max(0, 1 - t / 0.55) ** 3
    const portrait = c.aspect <= 1.2 ? 1 : 0
    const drift = Math.sin(t * 0.24)
    const lift = 0.85 * Math.sin(0.36 * t)
    c.fovY = 47 * DEG
    frame.lights.count = 0
    let range: number
    let eyeY: number
    if (rival) {
      const apron = aprons[district]
      const arc = apron.bearing * DEG
      const compact = 1 - smoothstep(0.56, 1.52, c.aspect)
      this.fighter(titan, 1, arc, apron.x, apron.z, compact, t)
      this.fighter(rival, -1, arc, apron.x, apron.z, compact, t + 1.7)

      // Fit the wider of the pair's body envelope and the vertical shot.
      // The portrait dock takes a third of the viewport; aim above its edge.
      const broad = titan === 'caldera' || rival === 'caldera'
      const width = lerp(broad ? 178 : 154, broad ? 118 : 106, compact)
      const span = Math.max(portrait ? 163 : 129, width / c.aspect)
      const aimY = portrait ? 31 - span * lerp(0.17, 0.13, compact) : 19
      if (this.selection.mode === 'dispatch') {
        // Stay at eye level. Open wide and zoom in from a fixed mark instead
        // of flying over the waterfront as in the fighter introduction.
        eyeY = 1.65
        c.yaw = arc
        set(c.focus, apron.x, aimY, apron.z)
        range = span / (2 * Math.tan(61 * DEG * 0.5))
        c.fovY = (61 + 7 * reveal) * DEG
      } else {
        range = (span / (2 * Math.tan(c.fovY * 0.5))) * (1 - reveal * 0.08)
        eyeY = 18 + 12 * portrait + lift
        c.yaw = arc + 0.026 * drift - 0.05 * reveal
        set(c.focus, apron.x - reveal * (12 - 7 * portrait), aimY, apron.z)
      }
    } else if (isAster) {
      const arc = bearing[district] * DEG
      const compact = 1 - smoothstep(0.58, 1.28, c.aspect)
      const turn = { vesper: 18, caldera: -28, nacre: 30 }[titan]
      this.pose(titan, x, z, Math.PI + arc - turn * DEG, t, 1)
      // Keep the eyes above the power dock, not at the centre of a
      // quadruped-sized shot. Zoom the lens rather than crossing rooftops.
      const span = Math.max(53 + compact * 27, 40 / c.aspect)
      const aim = 62 - span * lerp(0.375, 0.288, compact)
      const shift = lerp(7, 0, compact)
      c.yaw = arc + 0.071 * drift - 0.06 * reveal
      set(c.focus, x - shift * Math.cos(c.yaw), aim, z - shift * Math.sin(c.yaw))
      eyeY = 34 + lift
      range = 81 + 6 * compact
      c.fovY = 2 * Math.atan((span * (1 + 0.14 * reveal)) / (2 * range))
    } else {
      const profile = stance[titan]
      const arc = bearing[district] * DEG
      const yaw = Math.PI + arc - (profile.turn - 8 * portrait) * DEG
      this.pose(titan, x, z, yaw, t, 1)
      range =
        profile.distance *
        (1 + 0.29 * portrait + reveal * 0.09) *
        Math.max(1, (titan === 'caldera' ? 0.56 : 0.44) / c.aspect)
      const shift = (titan === 'caldera' ? 2 : 6) * (1 - portrait)
      const aimY = (titan === 'nacre' ? 29.5 : 27) - 10 * portrait
      eyeY = 16 + 3 * portrait + lift
      c.yaw = arc + 0.055 * (drift - reveal)
      set(c.focus, x - shift * Math.cos(c.yaw), aimY, z - shift * Math.sin(c.yaw))
    }
    c.pitch = Math.atan2(eyeY - c.focus.y, range)
    set(c.eye, c.focus.x - range * Math.sin(c.yaw), eyeY, c.focus.z + range * Math.cos(c.yaw))
    this.display.render(frame)
  }

  private fighter(
    titan: Titan,
    side: number,
    arc: number,
    x: number,
    z: number,
    compact: number,
    t: number,
  ): void {
    const wide = titan === 'caldera'
    const mark = side * lerp(wide ? 42 : 37, wide ? 29 : 25, compact)
    const turn = lerp(wide ? 52 : 61, wide ? 27 : 36, compact)
    this.pose(
      titan,
      x - mark * Math.cos(arc),
      z - mark * Math.sin(arc),
      Math.PI + arc - side * turn * DEG,
      t,
      side,
    )
  }

  private pose(
    titan: Titan,
    x: number,
    z: number,
    yaw: number,
    t: number,
    direction: number,
  ): void {
    const model = this.models.get(titan)!
    const quad = titan === 'caldera'
    const phase = (t * 2 * Math.PI) / stance[titan].period
    const breath = Math.sin(phase)
    const glance = direction * (Math.sin(t * 0.62) * 0.12 + (this.selection.rival ? -0.18 : 0.095))
    const pelvis = model.rest[B.Pelvis]
    set(
      model.pivots[B.Pelvis],
      x - pelvis.z * Math.sin(yaw),
      pelvis.y,
      z + pelvis.z * Math.cos(yaw),
    )
    model.absolute(B.Pelvis, yaw)
    // Keep ground anchors in bind orientation. Do not let a breathing cycle
    // slide the soles or the weight-bearing front knuckles across the quay.
    model.local(B.Spine, 0, quad ? 0 : 0.022 * breath)
    model.local(B.Chest, quad ? 0 : 0.19 * glance, quad ? 0 : -0.04 + 0.026 * breath)
    model.local(B.Neck, 0.35 * glance, (quad ? 0.19 : -0.08) + 0.036 * Math.sin(phase - 0.5))
    model.local(B.Nape, 0.29 * glance, 0.019 * Math.sin(phase - 1))
    model.local(
      B.Head,
      0.36 * glance,
      (quad ? -0.08 : 0) + 0.04 * Math.sin(t * 0.83),
      0.03 * Math.sin(phase * 0.48),
    )
    model.local(B.Jaw, 0, -0.09 - 0.045 * breath - 0.14 * Math.max(0, Math.sin(phase * 0.45)) ** 6)
    for (let b = B.LeftUpperArm; b < B.LeftThigh; b++) {
      const side = b < B.RightUpperArm ? -1 : 1
      const lift = b === B.LeftForearm || b === B.RightForearm ? 0.1 : -0.08
      model.absolute(
        b,
        yaw,
        quad ? 0 : lift + 0.036 * Math.sin(phase - 0.42 * b),
        quad ? 0 : side * 0.032,
      )
    }
    for (let b = B.LeftThigh; b < B.Tail0; b++) model.absolute(b, yaw)
    for (let b = B.Tail0; b <= B.Paddle; b++) {
      const link = b - B.Tail0
      model.absolute(
        b,
        yaw + (0.055 + 0.023 * link) * Math.sin(phase * 0.68 - link * 0.34),
        -0.044 - 0.023 * Math.sin(phase - link * 0.32),
      )
    }
    model.skin.hero = {
      x,
      y: 0,
      z,
      yaw,
      speed: 0,
      stride: 0,
      progress: 0,
      grip: false,
      fallen: false,
      showroom: true,
      signature: this.selection.rival ? undefined : titan,
    }
    model.skin.charge = 1
    model.skin.emissive = 1.15 + 0.38 * breath

    // Bounce light from the quay and a cool edge on the outside of each
    // silhouette. The city sky still supplies the shared key light.
    const { sky, lights } = this.city.frame
    const fill = (sky.night * (isAster ? 7 : 11) + sky.rain * 7.5 + sky.dusk * 2) * (titan === 'nacre' ? 0.45 : 1)
    const quay = isAster && sky.dusk < 0.25 ? 0xddeaff : 0xffe3c9
    lights.add(x + direction * 23, 49, z + 37, 86, quay, 1.85 + fill)
    lights.add(x - direction * 29, 54, z - 8, 65, 0x98d9ff, 2.6 + sky.night * 3 + sky.rain * 2)
  }

  snapshot() {
    const { camera, sky, skin, rival, time } = this.city.frame
    const actor = (titan: Titan) => {
      const joints = this.models.get(titan)!.pivots
      const { x, z } = joints[B.Pelvis]
      return { x, z, head: { ...joints[B.Head] } }
    }
    return {
      titan: skin!.id,
      rival: rival?.id,
      district: this.selection.district,
      light: this.city.light,
      time,
      camera: {
        eye: { ...camera.eye },
        focus: { ...camera.focus },
        fovY: camera.fovY,
        yaw: camera.yaw,
        pitch: camera.pitch,
        aspect: camera.aspect,
      },
      actor: actor(this.selection.titan),
      opponent: this.selection.rival && actor(this.selection.rival),
      sky: { night: sky.night, dusk: sky.dusk, rain: sky.rain },
      gpu: { ...this.display.stats },
    }
  }
}
