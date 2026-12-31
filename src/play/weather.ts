import { DEG, forward, rng, set, v3 } from '../core/math'
import type { DrawFrame } from '../core/scene'
import { STEP, type Effects, type SceneOptions } from '../core/world'
import { registerLamps } from '../gpu/post'

// The unmodified frame sky is the calibrated 35° afternoon. All presets use
// the same HDR scale as the fire, charge and flash passes. The low moon sits
// out over the water, opposite the copper evening key.
export class Weather {
  private readonly random: () => number
  private untilStrike = 0
  private discharge = 0
  private afterstroke = 0
  private readonly thunder = v3()

  constructor(
    options: SceneOptions,
    private readonly frame: DrawFrame,
  ) {
    const sky = frame.sky
    this.random = rng(options.seed, 0x736b79)
    switch (options.light) {
      case 'afternoon':
        // Southeast light reaches the south-facing hotel fronts across the
        // canal. Match the 35° roof irradiance, stretching the shadow of a
        // 68 m hotel to 153 m without raising the exposure of the street.
        if (frame.water[0]?.charted) {
          forward(129 * DEG, -24 * DEG, sky.sun)
          sky.sunColor = 0xffe5c8
          sky.sunPower = 5.9
          sky.zenith = 0x788fc3
          sky.horizon = 0xfff4ed
          sky.haze = 0.00082
          sky.cloud = 0.34
          sky.exposure = 1.1
        }
        return
      case 'sunset':
        forward(31 * DEG, -12 * DEG, sky.sun)
        sky.sunColor = 0xffac68
        sky.sunPower = 4.05
        sky.zenith = 0x6b7abe
        sky.horizon = 0xffad79
        sky.haze = 0.00059
        sky.cloud = 0.43
        sky.dusk = 1
        set(sky.wind, 4.1, 0, -1.6)
        break
      case 'night':
        forward(-18 * DEG, -3.25 * DEG, sky.sun)
        sky.sunColor = 0xc5ddff
        sky.sunPower = 0.59
        sky.zenith = 0x182848
        sky.horizon = 0x465b78
        sky.haze = 0.00039
        sky.cloud = 0.19
        sky.night = 1
        set(sky.wind, 2.5, 0, 1.3)
        break
      case 'storm':
        forward(22 * DEG, -32 * DEG, sky.sun)
        sky.sunColor = 0xd7e4ff
        sky.sunPower = 0.48
        sky.zenith = 0x43546c
        sky.horizon = 0x9badc2
        sky.haze = 0.00113
        sky.cloud = 0.94
        sky.rain = 1
        set(sky.wind, 8.4, 0, -3.6)
        this.untilStrike = 3.5 + 3 * this.random()
        break
    }
    registerLamps(frame)
  }

  step(effects: Effects): boolean {
    if (!this.frame.sky.rain) return false
    this.untilStrike -= STEP
    this.discharge *= 0.785
    if (this.untilStrike <= 0) {
      this.untilStrike += 10 + 15 * this.random()
      this.discharge = 0.66 + 0.34 * this.random()
      this.afterstroke = 5 + Math.floor(7 * this.random())
      // Primary stroke only. Propagation through air produces the delay;
      // a second strobe of the same fork doesn't repeat the thunder.
      // Distant, in-cloud report. Changing lenses must not move the storm.
      const x = 320 * Math.sin(this.untilStrike)
      set(this.thunder, x, 218, -195 - 98 * Math.cos(this.untilStrike))
      effects.sound('thunder', this.thunder, 1.8, 0.82 + 0.17 * this.discharge)
      return true
    } else if (this.afterstroke > 0 && --this.afterstroke === 0) {
      this.discharge += 0.13 + 0.29 * this.random()
    }
    return false
  }

  draw(): void {
    const sky = this.frame.sky
    if (!sky.rain) return
    // The discharge is a light source behind the clouds, not a camera
    // exposure event. Never overwrite the blast pulse or meter the beam out.
    const flash = this.discharge
    sky.sunPower = 0.48 + 1.45 * flash
    sky.zenith = 0x43546c + Math.round(54 * flash) * 0x010101
    sky.horizon = 0x9badc2 + Math.round(45 * flash) * 0x010101
  }
}
