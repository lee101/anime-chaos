import { Vector3 } from 'three'
import type { DrawFrame } from '../core/scene'
import type { Titan } from '../core/world'

function layers(yaw: number) {
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  return (origin: Vector3, x: number, y: number, z: number) =>
    new Vector3(origin.x + c * x - s * z, origin.y + y, origin.z + s * x + c * z)
}

// Use the same animated centers for both the visible filaments and their
// reflected light. The light list is uploaded before the beam pass.
export function seals(power: Titan, left: Vector3, right: Vector3, time: number, yaw: number) {
  const layer = layers(yaw)
  const pulse = 0.5 + 0.5 * Math.sin(3 * time)
  if (power === 'caldera') return [layer(left, -0.2, 0.08, 1.12), layer(right, 0.2, 0.08, 1.12)]
  if (power === 'vesper') return [layer(right, -0.34, 3.06 + 0.34 * pulse, 0)]
  return [layer(right, -1.11, 2.85 + 0.16 * pulse, 0.29)]
}

// Light filaments on the selection screen. All marks stay attached to the
// animated palms; none of these beams enter the simulation or replay log.
export function crest(frame: DrawFrame, left: Vector3, right: Vector3) {
  const { beams, camera, skin, time: t } = frame
  const power = skin?.hero?.signature
  if (!power || !skin) return
  const centers = seals(power, left, right, t, camera.yaw)
  const pulse = 0.5 + 0.5 * Math.sin(3 * t)
  const layer = layers(camera.yaw)
  function line(a: Vector3, b: Vector3, width = 0.084, strength = 1, color = skin!.color) {
    beams.add(a, b, width, color, strength)
  }
  function orbit(
    origin: Vector3,
    r: number,
    tilt: number,
    start: number,
    sweep: number,
    axis: number,
    width: number,
  ) {
    const a = Math.sin(axis),
      b = Math.cos(axis)
    const curve = (angle: number) => {
      const x = r * Math.cos(angle),
        y = r * Math.sin(angle)
      const d = y * Math.cos(tilt)
      return layer(origin, b * x - a * d, b * d + a * x, y * Math.sin(tilt))
    }
    let previous = curve(start)
    const segments = Math.ceil(Math.abs(sweep) * 4.2)
    for (let i = 1; i <= segments; i++) {
      const mark = curve(start + (sweep * i) / segments)
      line(previous, mark, width, 0.79 + 0.66 * (i / segments) ** 4)
      previous = mark
    }
    return previous
  }
  function star(p: Vector3, r: number, axis: number) {
    const a = Math.sin(axis),
      b = Math.cos(axis)
    const point = (x: number, y: number) => layer(p, r * (b * x - a * y), r * (b * y + a * x), 0)
    line(point(0, -1), point(0, 1), 0.19 * r, 2.1)
    line(point(-0.67, 0), point(0.67, 0), 0.14 * r, 1.3, 0xffcc82)
    line(point(0, -0.29), point(0, 0.29), 0.47 * r, 2.9)
  }
  if (power === 'caldera') {
    for (const [i, center] of centers.entries()) {
      const side = i ? 1 : -1
      for (let n = 0; n < 2; n++) {
        const end = orbit(
          center,
          1.38 + n * 0.46,
          0.81 + n * 0.26,
          side * t * 1.8 + n * Math.PI,
          4.6,
          side * 1.06,
          0.117,
        )
        star(end, 0.42 + 0.19 * pulse, 0.23)
      }
    }
  } else if (power === 'vesper') {
    const center = centers[0]
    star(center, 1.42 + 0.11 * pulse, 0.14 * Math.sin(t))
    for (let i = 0; i < 3; i++) {
      const start = 0.67 * t + (2 * Math.PI * i) / 3
      const end = orbit(center, 1.83, 0.39, start, 1.69, -0.2, 0.091)
      star(end, 0.31, start)
    }
    orbit(center, 2.54, 1.31, -t, 2 * Math.PI, 0.65, 0.061)
  } else {
    const center = centers[0]
    for (let i = 0; i < 3; i++) {
      const end = orbit(
        center,
        1.74 + 0.37 * i,
        0.95,
        1.4 * t + i * 2,
        5.98,
        t * 0.35 + 1.1 * i,
        0.105,
      )
      star(end, 0.41 + i * 0.14, t * 0.1)
    }
    star(center, 0.9 + 0.29 * pulse, 0)
  }
}
