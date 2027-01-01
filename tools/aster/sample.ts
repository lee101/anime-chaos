// Offline sampler. Use the same motion API, skeleton order, tick and action timings as the game.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { load } from './skeleton'
import { smoothstep } from '../../src/core/math'
import type { HeroMotion } from '../../src/core/scene'
import { STEP, type Titan } from '../../src/core/world'
import { Costume } from '../../src/sim/costume'
import { LINKS, PLEATS } from '../../src/sim/fabric'
import { beat, GAIT } from '../../src/sim/choreography'
import { MOVES, TUNING, type Move } from '../../src/sim/combat'

const folder = process.argv[2]
const { rig, root, bones } = load(readFileSync(join(folder, 'aster.glb')))
const restY = root.position.y
const slides = bones.filter((b) => /Deltoid|Elbow/.test(b.name))
const bind = slides.map((b) => b.position.clone())
const frames: object[] = []
const matrices: Buffer[] = []
const lattice: Buffer[] = []
const still = new Float32Array(3 * LINKS * PLEATS)
const channels = [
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
const samples: number[] = []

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

function clip(name: string, length: number, test: Clip = {}) {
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
    const face = rig.pose(motion, t, charge)
    root.updateMatrixWorld(true)
    rig.mesh.skeleton.update()
    const angles = bones.flatMap((b) => b.quaternion.toArray())
    const scales = bones.flatMap((b) => b.scale.toArray())
    const data = [
      root.position.y - restY,
      ...face,
      ...angles,
      ...scales,
      root.position.x,
      root.position.z,
      ...slides.flatMap((b, i) => b.position.clone().sub(bind[i]).toArray()),
    ]
    if (!data.every(Number.isFinite)) throw new Error('Invalid pose: ' + name + ' ' + tick)
    samples.push(...data)
    lattice.push(Buffer.from((motion.costume?.fabric ?? still).buffer))
    matrices.push(Buffer.from(new Float32Array(rig.mesh.skeleton.boneMatrices!).buffer))
    frames.push({
      name,
      tick,
      contact,
      speed,
      stride,
      charge,
      travel: test.travel,
      sweep: beat(stroke?.move, motion.progress).sweep,
    })
  }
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

writeFileSync(
  join(folder, 'motion.json'),
  JSON.stringify({
    step: STEP,
    frames,
    channels,
    bones: bones.map((b) => b.name),
    slides: slides.map((b) => b.name),
  }),
)
writeFileSync(join(folder, 'motion.f32'), Buffer.from(new Float32Array(samples).buffer))
writeFileSync(join(folder, 'skin.f32'), Buffer.concat(matrices))
writeFileSync(join(folder, 'wind.f32'), Buffer.concat(lattice))
console.log(frames.length + ' motion samples at ' + 1 / STEP + 'Hz')
