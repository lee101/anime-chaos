import { clamp } from '../core/math'
import { STEP } from '../core/world'

export const PLEATS = 20
export const LINKS = 4

// Free response in the pelvis frame, in metres. Position and velocity are
// integrated together on the simulation clock. The first (pinned) ring is
// implicit. The posed leg contacts are resolved separately in Drape.
export class Fabric {
  private offset = new Float32Array(PLEATS * LINKS * 3)
  private velocity = new Float32Array(this.offset.length)
  private age = 0
  private waves = Array.from({ length: PLEATS }, (_, i) => {
    const a = (i * 2 * Math.PI) / PLEATS
    return { x: Math.sin(a), z: Math.cos(a), phase: 3 * a }
  })

  step(
    run: number,
    stride: number,
    turn: number,
    inertia: number,
    impulse: number,
    lift: number,
    torque: number,
  ) {
    const p = this.offset
    const v = this.velocity
    const rowSize = PLEATS * 3
    const spin = turn ** 2
    const sway = Math.sin(stride)
    this.age = (this.age + STEP) % (Math.PI * 20)
    for (let s = 0; s < PLEATS; s++) {
      const { x, z, phase } = this.waves[s]
      const flutter =
        run * Math.sin(stride * 2 + phase) * 1.55 + 0.89 * Math.sin(3.2 * this.age + phase)
      const knee = Math.max(0, 0.41 * x + 0.91 * z) ** 8 * lift
      const load = impulse * (1 + 0.46 * z + 0.21 * x)
      const pressure = 8 * spin + load * 16 + flutter + Math.max(0, run * x * z * sway) * 6
      const torqueForce = turn * 5.4 + torque * 3
      const ax = x * pressure + z * torqueForce - turn * 3.4 + 0.92 * run * sway
      const ay = load * 17 + spin * 2.9 + flutter + knee * 6.5 - 1.28
      const az = z * pressure - x * torqueForce - run * 4.6 - inertia * 6 + knee * 6.8
      for (let r = 0; r < LINKS; r++) {
        const w = (r + 1) / LINKS
        const at = r * rowSize + 3 * s
        const prev = s === 0 ? at + rowSize - 3 : at - 3
        const next = s === PLEATS - 1 ? at - rowSize + 3 : at + 3
        for (let k = 0; k < 3; k++) {
          const i = at + k
          const m = p[i]
          const across = p[prev + k] + p[next + k] - 2 * m
          const down = r === LINKS - 1 ? m : p[i + rowSize]
          const up = r ? p[i - rowSize] : 0
          const force = (k === 0 ? ax : k === 1 ? ay : az) * w * w
          const accel =
            force +
            114 * across +
            159 * (up + down - 2 * m) -
            (210 - 101 * w) * m -
            (16 - 7 * w) * v[i]
          v[i] += STEP * accel
        }
      }
    }
    for (let i = 0; i < p.length; i++) {
      const limit = (0.095 * (1 + Math.floor(i / rowSize))) / LINKS
      const value = p[i] + STEP * v[i]
      p[i] = clamp(value, -limit, limit)
      if (Math.abs(value) > limit) v[i] = 0
    }
  }

  sample() {
    return this.offset.slice()
  }
}
