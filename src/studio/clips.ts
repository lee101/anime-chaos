// A single set of rehearsals drives the browser studio, Blender proofs and motion checks.
import { smoothstep } from '../core/math'
import type { HeroMotion } from '../core/scene'
import { STEP, type Titan } from '../core/world'
import { Costume } from '../sim/costume'
import { beat, GAIT } from '../sim/choreography'
import { MOVES, TUNING, type Move } from '../sim/combat'

export const channels = [
  'blink',
  'aa',
  'happy',
  'angry',
  'sad',
  'lookLeft',
  'lookRight',
  'lookUp',
  'lookDown',
]

interface Clip {
  speed?: number
  move?: Move
  travel?: HeroMotion['travel']
  turn?: boolean
  stop?: boolean
  grip?: boolean
  power?: Titan
  signature?: Titan
  defeat?: boolean
  contact?: number
}

const foci = {
  vesper: [-8.4, 44.7, 15.6],
  caldera: [3.6, 30.2, 39.5],
  nacre: [2.7, 51, 22.9],
}

export interface Take extends Clip {
  name: string
  length: number
}
export const takes: Take[] = []
function clip(name: string, length: number, test: Clip = {}) {
  takes.push({ name, length, ...test })
}

clip('idle', 222)
clip('walk', 128, { speed: TUNING.vesper.cruise })
clip('sprint', 80, { speed: TUNING.nacre.sprint })
clip('turn', 120, { speed: TUNING.vesper.sprint, turn: true })
clip('brake', 100, { speed: TUNING.nacre.sprint, stop: true, contact: 27 })
for (const move of Object.keys(MOVES) as Move[]) {
  clip(move, Math.ceil(MOVES[move].duration / STEP) + 24, { move })
}
clip('runningStomp', 112, { move: 'stomp', speed: 8 })
clip('strafe', 116, { speed: 10, travel: { lateral: 1, forward: 0 } })
clip('backstep', 116, { speed: 10, travel: { lateral: 0, forward: -1 } })
clip('carry', 100, { grip: true, speed: 10 })
for (const power of Object.keys(foci) as Titan[]) clip(power, 128, { power })
for (const signature of Object.keys(foci) as Titan[]) clip('intro-' + signature, 236, { signature })
clip('defeat', 180, { defeat: true, contact: 68 })

export function* perform(test: Take) {
  const { name, length } = test
  const costume = new Costume()
  const { move, power } = test
  let stride = 0
  let previous = test.speed ?? 0
  const duration = move ? MOVES[move].duration : 0
  const contact = move ? MOVES[move].contact : test.contact
  for (let tick = -90; tick <= length; tick++) {
    const t = tick * STEP
    const speed = (test.speed ?? 0) * (test.stop ? 1 - smoothstep(18, 27, tick) : 1)
    const yawRate = test.turn ? 6 * Math.sin(3.5 * t) : 0
    stride += speed * STEP * GAIT
    const stroke = move && t >= 0 && t <= duration ? { move, age: t, duration } : undefined
    const landing = test.defeat
      ? Math.abs(t - 1.13) < STEP
        ? 8
        : 0
      : !move && tick === contact
        ? 12
        : 0
    const grip = Boolean(test.grip && tick > 10 && tick < length - 12)
    const charge = power
      ? smoothstep(0, TUNING[power].charge, t) * (1 - smoothstep(1.55, 1.96, t))
      : 0
    costume.advance(speed, previous, yawRate, stride, landing, stroke, grip, charge)
    previous = speed
    if (tick < 0) continue
    const [x, y, z] = power ? foci[power] : [0, 0, 0]
    const motion: HeroMotion = {
      x: 0,
      y: 0,
      z: 0,
      yaw: Math.PI,
      speed,
      stride,
      travel: test.travel,
      progress: stroke ? t / duration : 0,
      move: stroke?.move,
      grip,
      fallen: !!test.defeat,
      fallAge: test.defeat ? t : undefined,
      costume: test.signature ? undefined : costume.sample(),
      showroom: !!test.signature,
      signature: test.signature,
      focus: power ? { x, y, z } : undefined,
    }

    yield {
      motion,
      t,
      info: {
        name,
        tick,
        contact,
        speed,
        stride,
        charge,
        travel: test.travel,
        sweep: beat(stroke?.move, motion.progress).sweep,
      },
    }
  }
}
