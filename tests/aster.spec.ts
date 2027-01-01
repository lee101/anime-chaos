import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { Vector3 } from 'three'
import { Beams, type HeroMotion } from '../src/core/scene'
import { STEP } from '../src/core/world'
import { seals } from '../src/gpu/crest'
import { ASTER_HEIGHT_SCALE } from '../src/sim/aster'
import { MOVES, type Move } from '../src/sim/combat'
import { beat, GAIT } from '../src/sim/choreography'
import { Costume } from '../src/sim/costume'
import { channels, perform, takes } from '../src/studio/clips'
import { faceGroups, marksFor, motionGroups, motions } from '../src/studio/library'
import audit from '../src/studio/peaks.json' with { type: 'json' }
import { load } from '../tools/aster/skeleton'

const vrm = readFileSync('public/aster.vrm')

test('showroom light centers follow the palms through a change of view', () => {
  const left = new Vector3(-3, 11, 0)
  const right = new Vector3(9, 16, 12)
  const move = new Vector3(-20, 2, 7)
  for (const power of ['vesper', 'nacre', 'caldera'] as const) {
    const before = seals(power, left, right, 3, 0)
    const turned = seals(power, left, right, 3, 1.4)
    const after = seals(power, left.clone().add(move), right.clone().add(move), 3, 1.4)
    expect(before.length).toBe(power === 'caldera' ? 2 : 1)
    for (const [i, p] of before.entries()) {
      const hand = power === 'caldera' && i === 0 ? left : right
      expect(p.distanceTo(hand)).toBeLessThan(4)
      expect(turned[i].distanceTo(hand)).toBeCloseTo(p.distanceTo(hand), 6)
      expect(after[i].sub(move).distanceTo(turned[i])).toBeLessThan(1e-6)
    }
  }
})

test('the studio indexes every clip, facial shape and measured extreme on the shipped model', () => {
  expect(createHash('sha256').update(vrm).digest('hex')).toBe(audit.model)
  const doc = JSON.parse(vrm.toString('utf8', 20, 20 + vrm.readUInt32LE(12)))
  const joints = doc.skins[0].joints.map((i: number) => doc.nodes[i].name)
  const targets: string[] = doc.meshes[0].extras.targetNames
  expect(Object.values(faceGroups).flat().sort()).toEqual([...targets, 'auto', 'neutral'].sort())
  expect(targets).toEqual(expect.arrayContaining(channels))
  const names = takes.map((t) => t.name).sort()
  expect(names).toEqual(Object.keys(motions).sort())
  expect(names).toEqual(Object.keys(audit.clips).sort())
  expect(names).toEqual(Object.values(motionGroups).flat().sort())
  expect(
    marksFor()
      .map((p) => p.id)
      .sort(),
  ).toEqual(Object.keys(audit.peaks).sort())
  let count = 0
  for (const take of takes) {
    const rehearsal = Array.from(perform(take))
    count += rehearsal.length
    expect(rehearsal.length).toBe(take.length + 1)
    expect(rehearsal.every((frame, tick) => frame.info.tick === tick)).toBe(true)
    for (const mark of marksFor(take.name)) {
      const { tick, trace, shot, joint } = mark
      expect(rehearsal[tick].info.name).toEqual(take.name)
      if (shot.focus) expect(joints).toContain(shot.focus)
      if (joint) expect(joints).toContain(joint)
      expect(trace).toMatch(/^[a-z0-9]+$/)
      expect(trace.length).toBe(take.length + 1)
      const curve = Array.from(trace, (v) => parseInt(v, 36))
      expect(curve[tick]).toEqual((mark.id === 'compression' ? Math.min : Math.max)(...curve))
    }
  }
  expect(count).toBe(3060)
})

test('the playable file is a skinned VRM 1.0 avatar with real expression and spring bindings', () => {
  expect(vrm.toString('ascii', 0, 4)).toBe('glTF')
  expect(vrm.readUInt32LE(8)).toBe(vrm.byteLength)
  const doc = JSON.parse(vrm.toString('utf8', 20, 20 + vrm.readUInt32LE(12)))
  const { VRMC_vrm: avatar, VRMC_springBone: physics } = doc.extensions
  expect(avatar.specVersion).toBe('1.0')
  expect(avatar.meta.name).toBe('Aster')
  expect(avatar.lookAt.type).toBe('expression')
  const joints = new Set(doc.skins[0].joints)
  expect(Object.keys(avatar.humanoid.humanBones)).toHaveLength(54)
  for (const [name, { node }] of Object.entries(avatar.humanoid.humanBones) as [
    string,
    { node: number },
  ][]) {
    expect(joints.has(node)).toBeTruthy()
    expect(doc.nodes[node].name).toBe(name)
  }
  const names = doc.meshes[0].extras.targetNames
  expect(doc.meshes[0].primitives[0].targets.length).toBe(names.length)
  for (const key of [
    'blink',
    'aa',
    'ih',
    'ou',
    'ee',
    'oh',
    'angry',
    'happy',
    'lookLeft',
    'lookRight',
    'lookUp',
    'lookDown',
  ]) {
    const bind = avatar.expressions.preset[key].morphTargetBinds[0]
    expect(doc.nodes[bind.node].mesh).toBe(0)
    expect(names[bind.index]).toBe(key)
  }
  expect(physics.springs.length).toBeGreaterThanOrEqual(23)
  for (const spring of physics.springs) {
    for (const [i, node] of spring.joints.entries()) {
      expect(joints.has(node.node)).toBeTruthy()
      if (i) expect(doc.nodes[spring.joints[i - 1].node].children).toContain(node.node)
    }
    for (const group of spring.colliderGroups ?? [])
      expect(physics.colliderGroups[group].colliders.length).toBeGreaterThan(0)
  }
})

test('downloaded VRM bend and twist helpers also work without the game solver', () => {
  const doc = JSON.parse(vrm.toString('utf8', 20, 20 + vrm.readUInt32LE(12)))
  expect(doc.extensionsUsed).toContain('VRMC_node_constraint')
  const { humanBones } = doc.extensions.VRMC_vrm.humanoid
  const nodes = doc.nodes as {
    name: string
    children?: number[]
    extensions?: Record<string, unknown>
  }[]
  for (const side of ['left', 'right']) {
    for (const [name, driver, weight, roll] of [
      ['Deltoid', 'UpperArm', 0.45, false],
      ['Elbow', 'LowerArm', 0.5, false],
      ['Knee', 'LowerLeg', 0.5, false],
      ['Pronation', 'Hand', 0.44, true],
      ['Radius', 'Hand', 0.85, true],
    ] as const) {
      const source = humanBones[side + driver].node
      const destination = nodes.findIndex((n) => n.name === side + name)
      expect(nodes.find((n) => n.children?.includes(source))?.children).toContain(destination)
      expect(nodes[destination].extensions?.VRMC_node_constraint).toEqual({
        specVersion: '1.0',
        constraint: roll
          ? { roll: { source, weight, rollAxis: 'X' } }
          : { rotation: { source, weight } },
      })
    }
  }
})

const base: HeroMotion = {
  x: 0,
  y: 0,
  z: 0,
  yaw: Math.PI,
  stride: 0,
  speed: 0,
  progress: 0,
  grip: false,
  fallen: false,
}

test('contact poses, secondary motion and corrective muscles are stable when replayed out of order', () => {
  const { rig, root, bones } = load(vrm)
  const costume = new Costume()
  const history: { motion: HeroMotion; t: number; matrices: Float32Array; face: number[] }[] = []
  const evaluate = (motion: HeroMotion, t: number) => {
    const face = rig.pose(motion, t, 0)
    root.updateMatrixWorld(true)
    rig.mesh.skeleton.update()
    const matrices = rig.mesh.skeleton.boneMatrices!.slice()
    return { motion, t, matrices, face }
  }
  let stride = 0
  const next = (move: Move, tick: number) => {
    const settings = MOVES[move]
    const stroke = { move, age: tick * STEP, duration: settings.duration }
    stride += STEP * 8 * GAIT
    costume.advance(8, 8, 1, stride, 0, stroke)
    return {
      ...base,
      stride,
      speed: 8,
      move,
      progress: stroke.age / stroke.duration,
      costume: costume.sample(),
    }
  }
  const muscles = bones.filter((b) => /Bicep|Quad|Calf/.test(b.name))
  expect(muscles).toHaveLength(6)
  let flex = 0,
    deflection = 0
  for (const move of Object.keys(MOVES) as Move[]) {
    const { contact, duration } = MOVES[move]
    expect(beat(move, (contact * STEP) / duration).contact).toBeCloseTo(1)
    for (let tick = 0; tick <= duration / STEP; tick++) {
      const motion = next(move, tick)
      const pose = evaluate(motion, tick * STEP)
      if (!pose.matrices.every(Number.isFinite)) throw new Error(move + ' bad skin at ' + tick)
      for (const b of muscles) {
        flex = Math.max(flex, b.scale.x, b.scale.y)
        if (Math.abs(b.scale.x * b.scale.y * b.scale.z - 1) > 1e-6)
          throw new Error(b.name + ' changed volume')
      }
      deflection = Math.max(deflection, ...motion.costume.supportL.map(Math.abs))
      if (tick === contact || tick === contact + 7) history.push(pose)
    }
  }
  expect(flex).toBeGreaterThan(1.035)
  expect(flex).toBeLessThan(1.105)
  expect(deflection).toBeGreaterThan(0.025)
  expect(deflection).toBeLessThan(0.088)
  for (const saved of history.reverse()) {
    const replay = evaluate(saved.motion, saved.t)
    expect(replay.face).toEqual(saved.face)
    expect(
      Buffer.from(replay.matrices.buffer).equals(Buffer.from(saved.matrices.buffer)),
    ).toBeTruthy()
  }
})

test('a steady walk stays grounded without skating and casts start on the palms', () => {
  const { rig, root, bones } = load(vrm)
  const feet = ['leftFoot', 'rightFoot'].map((name) => bones.find((b) => b.name === name)!)
  const previous = new Map<string, Vector3>()
  let maxGap = 0,
    drift = 0,
    planted = 0
  for (let tick = 0; tick < 155; tick++) {
    const t = tick * STEP
    const speed = 10.5
    rig.pose({ ...base, speed, stride: t * speed * GAIT }, t, 0)
    root.updateMatrixWorld(true)
    let floor = Infinity
    for (const foot of feet) {
      const heel = foot.localToWorld(new Vector3(0, -157 / 720, -32 / 720))
      const toe = foot.localToWorld(new Vector3(0, -157 / 720, 115 / 720))
      floor = Math.min(floor, heel.y, toe.y)
      if (Math.abs(heel.y) > 1e-6 || Math.abs(toe.y) > 1e-6) {
        previous.delete(foot.name)
        continue
      }
      heel.z += (t * speed) / ASTER_HEIGHT_SCALE
      const last = previous.get(foot.name)
      if (last) {
        drift = Math.max(drift, last.distanceTo(heel))
        planted++
      }
      previous.set(foot.name, heel)
    }
    maxGap = Math.max(maxGap, Math.abs(floor))
  }
  expect(maxGap).toBeLessThan(0.0001)
  expect(planted).toBeGreaterThan(135)
  expect(drift).toBeLessThan(0.0002)
  const focus = { x: 3.6, y: 30.2, z: 39.5 }
  const hero = { ...base, focus }
  rig.pose(hero, 2, 1)
  root.updateMatrixWorld(true)
  const beams = new Beams()
  rig.cast(
    beams,
    { hero, id: 'caldera', charge: 1, matrices: new Float32Array(), emissive: 1, color: 0xff4400 },
    2,
  )
  expect(beams.count).toBe(26)
  for (const [i, sign] of [1, -1].entries()) {
    const wrist = bones.find((b) => b.name === (sign === 1 ? 'leftHand' : 'rightHand'))!
    const palm = wrist.localToWorld(new Vector3(sign * 0.062, 0, 0))
    expect(palm.distanceTo(new Vector3().fromArray(beams.data, 12 * i))).toBeLessThan(1e-5)
    expect(new Vector3().fromArray(beams.data, 12 * i + 4).distanceTo(focus)).toBeLessThan(1e-5)
  }
})
