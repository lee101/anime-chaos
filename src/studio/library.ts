import type { Shot } from './view'
import audit from './peaks.json' with { type: 'json' }

export const motions: Record<string, string> = {
  'intro-vesper': 'Rift stance',
  'intro-caldera': 'Magma stance',
  'intro-nacre': 'Gravity stance',
  idle: 'Idle',
  walk: 'Walk',
  sprint: 'Sprint',
  turn: 'Turn',
  brake: 'Hard stop',
  strafe: 'Strafe',
  backstep: 'Backstep',
  carry: 'Carry',
  left: 'Left jab',
  right: 'Right cross',
  bite: 'Finisher',
  smash: 'Overhead smash',
  tail: 'Spin sweep',
  stomp: 'Stomp',
  runningStomp: 'Running stomp',
  roar: 'Roar',
  vesper: 'Rift Beam',
  caldera: 'Magma Breath',
  nacre: 'Gravity Well',
  defeat: 'Defeat',
}

export const motionGroups = {
  'Signature poses': ['intro-vesper', 'intro-caldera', 'intro-nacre'],
  Combat: ['left', 'right', 'bite', 'smash', 'tail', 'stomp', 'runningStomp', 'roar'],
  Movement: ['idle', 'walk', 'sprint', 'turn', 'brake', 'strafe', 'backstep', 'carry'],
  Powers: ['vesper', 'caldera', 'nacre'],
  Recovery: ['defeat'],
}

export const expressions: Record<string, string> = {
  auto: 'Follow motion',
  neutral: 'Neutral',
  happy: 'Happy',
  angry: 'Angry',
  relaxed: 'Relaxed',
  sad: 'Sad',
  surprised: 'Surprised',
  blink: 'Blink',
  blinkLeft: 'Left wink',
  blinkRight: 'Right wink',
  lookLeft: 'Look left',
  lookRight: 'Look right',
  lookUp: 'Look up',
  lookDown: 'Look down',
  aa: 'Ah',
  ih: 'Ih',
  ou: 'Ou',
  ee: 'Ee',
  oh: 'Oh',
}

export const faceGroups = {
  Expression: ['auto', 'neutral', 'happy', 'angry', 'sad', 'surprised', 'relaxed'],
  Gaze: ['blink', 'blinkLeft', 'blinkRight', 'lookLeft', 'lookRight', 'lookUp', 'lookDown'],
  'Mouth shapes': ['aa', 'ih', 'ou', 'ee', 'oh'],
}

export type Metric = keyof typeof audit.peaks
type Measure = [Metric, string, string, Shot]
export const measures: Record<string, Measure[]> = {
  'Reach & height': [
    ['right-reach-mm', 'Right reach', 'mm', { yaw: 68 }],
    ['left-reach-mm', 'Left reach', 'mm', { yaw: -47 }],
    ['knee-mm', 'Knee height', 'mm', { yaw: -32 }],
    ['lift-mm', 'Foot lift', 'mm', { yaw: 51 }],
    ['hip-mm', 'Hip offset', 'mm', { yaw: -71, lift: -0.26, span: 1.6 }],
  ],
  'Secondary motion': [
    ['pony-mm', 'Ponytail swing', 'mm', { yaw: -146, focus: 'head', span: 1.58, lift: -0.25 }],
    ['hem-mm', 'Skirt hem', 'mm', { yaw: 84, focus: 'hips', span: 1.32, lift: -0.073, pitch: 10 }],
    ['hair-speed', 'Hair tip speed', 'm/s', { yaw: 54 }],
    ['fringe-deg', 'Fringe', '°', { yaw: -22, focus: 'head', span: 0.59, lift: 0.058 }],
    ['pendant-deg', 'Earring', '°', { yaw: -77, focus: 'rightEarring0', span: 0.49 }],
    ['support-deg', 'Bodice support', '°', { yaw: 32, focus: 'chest', span: 0.97, lift: 0.084 }],
    ['flex-pct', 'Muscle expansion', '%', { yaw: -81, focus: 'rightBicep', span: 0.75 }],
    ['blink', 'Blink', '', { yaw: -5, focus: 'head', span: 0.51, lift: 0.039 }],
  ],
  'Joint rotation': [
    ['elbow-deg', 'Elbow bend', '°', { yaw: -54, focus: 'rightLowerArm', span: 0.64 }],
    ['knee-deg', 'Knee bend', '°', { yaw: -71, focus: 'rightLowerLeg', span: 0.59 }],
    ['hip-deg', 'Hip rotation', '°', { yaw: 117, focus: 'leftUpperLeg', span: 0.98 }],
    ['shoulder-deg', 'Shoulder', '°', { yaw: -46, focus: 'rightUpperArm', span: 0.72 }],
    ['clavicle-deg', 'Clavicle', '°', { yaw: -139, focus: 'rightShoulder', span: 0.82, pitch: 16 }],
    ['wrist-deg', 'Wrist rotation', '°', { yaw: -129, focus: 'rightHand', span: 0.46, pitch: 14 }],
    ['ankle-deg', 'Ankle rotation', '°', { yaw: 74, focus: 'leftFoot', span: 0.59, lift: -0.094 }],
    ['slew-deg-tick', 'Fastest joint', '°/tick', { yaw: 37 }],
  ],
  'Surface checks': [
    ['stretch', 'Longest edge ratio', '×', { yaw: 134, focus: 'leftUpperArm', span: 0.89 }],
    [
      'compression',
      'Shortest edge ratio',
      '×',
      { yaw: 95, focus: 'leftHand', span: 0.38, pitch: 56 },
    ],
    ['seam-mm', 'Seam drift', 'mm', { yaw: -25, focus: 'head', span: 0.47, lift: 0.06 }],
    [
      'heel-drift-mm',
      'Planted heel drift',
      'mm',
      { yaw: -85, focus: 'hips', span: 1.52, lift: -0.48 },
    ],
    [
      'kneel-error-mm',
      'Kneel clearance',
      'mm',
      { yaw: 79, focus: 'rightLowerLeg', span: 0.84, lift: 0.21 },
    ],
  ],
}
type Reading = { tick: number; value: number; trace: string; joint?: string }
const clips: Record<string, Record<Metric, Reading>> = audit.clips
const fields = Object.values(measures).flat()

// Global shots are individually framed. A local maximum can be on the
// opposite limb, or on an entirely different part of the body.
function camera(id: Metric, shot: Shot, clip: string, joint?: string): Shot {
  if (clip === audit.peaks[id]) return shot
  if (id === 'stretch' || id === 'compression' || id === 'hip-mm') return { yaw: 32 }
  if (id === 'seam-mm') return { yaw: -20, focus: 'head', span: 0.89 }
  if (joint && shot.focus?.match(/^(left|right)/)) {
    const mirrored = joint.startsWith('left') !== shot.focus.startsWith('left')
    return { ...shot, focus: joint, yaw: mirrored ? -shot.yaw : shot.yaw }
  }
  return shot
}

export function marksFor(name?: string) {
  return fields.map(([id, label, unit, shot]) => {
    const clip = name ?? audit.peaks[id]
    const reading = clips[clip][id]
    const digits = reading.value < 1 ? 3 : reading.value < 10 ? 2 : 1
    return {
      id,
      label,
      clip,
      scoped: !!name,
      ...reading,
      shot: camera(id, shot, clip, reading.joint),
      value: reading.value.toFixed(digits) + (unit === 'mm' || unit === 'm/s' ? ' ' : '') + unit,
    }
  })
}

export type Peak = ReturnType<typeof marksFor>[number]
