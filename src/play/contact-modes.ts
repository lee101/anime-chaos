import type { SoundCue, Surface } from '../core/world'

// Contact forces, not new world events. Times run on the same source clock
// as the corresponding take. A wider pressure patch excites less of the top
// of a mode bank; a reversing slip can also arrest a still-ringing mode.
interface Excitation {
  // Fractional mode shift under load; relative strength of micro-slips.
  strain: number
  slip: number
  // onset (ms), signed impulse, force width (microseconds)
  forces: [number, number, number][]
  // frequency, amplitude decay time (ms), pickup at the contact
  modes: [number, number, number][]
}

// Loss of a restraint changes which modes radiate. The released piece
// takes up the load on the same clock, while the old support rings down.
interface Contact extends Excitation {
  peak: number
  durationMs?: number
  release?: Excitation
}

// The steel flexural ratios follow a free bar, not a harmonic stack. The
// embedded end dies away much faster during a scrape than after a break.
const bar: Contact = {
  peak: 0.34, durationMs: 660, strain: 0.024, slip: 0.74,
  forces: [[3, 0.63, 180], [8.4, -0.42, 85], [24, 1, 24], [27.7, -0.53, 33],
    [46, 0.28, 48], [78, 0.46, 58], [119, -0.22, 97]],
  // Two exposed lengths in the same reinforcement cage.
  modes: [[227, 57, 0.43], [625, 47, -0.54], [1226, 45, 0.48], [2028, 31, 0.53],
    [3029, 19, -0.69], [4233, 16, 0.79], [5638, 9, 0.63],
    [398, 39, 0.29], [1095, 31, -0.39], [2149, 23, 0.47], [3555, 14, -0.62]],
  // Bond slips along the floor before the tension face unzips. A short
  // free end springs back, then strikes the remaining cage in opposition.
  release: {
    strain: 0.052, slip: 0.42,
    forces: [[298, 0.32, 91], [337, -0.47, 51], [366, 0.89, 17], [369.6, -0.62, 26],
      [383, 0.41, 35], [426, -0.52, 31], [457, 0.24, 59]],
    modes: [[417, 65, 0.48], [1150, 48, -0.76], [2254, 41, 0.87], [3726, 32, 0.93],
      [5567, 21, -0.72], [7775, 11, 0.48]],
  },
}
const slip: Contact = {
  peak: 0.25, strain: 0.12, slip: 0.92,
  forces: [[5, 0.47, 188], [19, -0.59, 77], [38, 0.5, 103], [48, -0.82, 55],
    [67, 0.76, 51], [72, -1, 32], [105, 0.44, 62], [144, -0.26, 84]],
  modes: [[335, 26, 0.82], [923, 17, -0.54], [1810, 12, 0.65], [2993, 9, 0.74],
    [4470, 6, -0.69], [6246, 4, 0.49]],
}
// Before release the anchored section works against the whole floor.
// The intermittent rub is brightest at the reversals, not the load crest.
const flex: Contact = {
  peak: 0.29, durationMs: 350, strain: 0.17, slip: 0.77,
  forces: [[5, 0.45, 310], [21, -0.42, 95], [32, 0.51, 160], [57, -0.84, 64],
    [70, 1, 230], [84, -0.61, 99], [109, 0.46, 75], [142, -0.32, 128]],
  modes: [[138, 29, 0.73], [231, 22, -0.67], [371, 17, 0.47], [642, 11, 0.69],
    [1338, 8, -0.9], [2157, 7, 0.73], [3930, 4, -0.59]],
  // A yielding post sheds bearing in steps. The unloaded side recoils
  // against a softer, lower register; only the crush front stays sharp.
  release: {
    strain: 0.21, slip: 0.61,
    forces: [[126, -0.43, 415], [148, 0.9, 340], [152.3, -0.57, 42],
      [161, 0.52, 83], [186, -0.44, 315], [208, 0.28, 62]],
    modes: [[93, 34, 0.91], [154, 26, -0.89], [273, 17, 0.63], [526, 12, -0.45],
      [1780, 4, 0.71], [3260, 3, -0.58]],
  },
}
// The surround takes a broad slap; small pieces caught in the seal
// chatter at shorter wavelengths. Finish well before the recorded
// shower: its landing time and surface belong to the ballistic path.
const pane: Contact = {
  peak: 0.38, durationMs: 230, strain: 0.09, slip: 0.56,
  forces: [[2, 0.76, 206], [6.1, -0.65, 112], [11.3, 1, 29], [17, -0.63, 44],
    [26, 0.46, 83], [40, -0.35, 92]],
  modes: [[387, 13, 0.62], [712, 9, -0.73], [1314, 7, 0.74], [2630, 5, -0.85],
    [4210, 4, 0.81]],
  release: {
    strain: 0.008, slip: 0.32,
    forces: [[48, 0.55, 26], [68, -0.49, 34], [83.4, 0.72, 14], [87, -0.36, 24],
      [117, 0.52, 17], [129.7, -0.31, 25], [163, 0.35, 19], [176, -0.24, 32]],
    modes: [[2640, 14, 0.49], [3892, 11, -0.78], [5106, 10, 0.84],
      [6839, 8, -0.87], [8472, 5, 0.61]],
  },
}
// Only the seated grip: hard tips bind first, then the broader heel of
// the pad takes up the load. Finish before the air sweep reaches its crest.
// The much heavier slab or bar still travels by its own airborne path.
const grip: Contact = {
  peak: 0.39, durationMs: 145, strain: 0.17, slip: 0.62,
  forces: [[1.4, 0.94, 43], [4.8, -0.76, 32], [11, 0.48, 80], [16.6, -0.36, 118],
    [36, -1, 215], [41, 0.59, 175], [56, -0.32, 327]],
  modes: [[154, 15, 0.54], [279, 12, -0.66], [418, 10, 0.8], [657, 9, -0.82],
    [922, 6, 0.84], [1380, 5, -0.81], [2320, 3, 0.82], [3460, 2, -0.63]],
}
const shell: Contact = {
  peak: 0.46, strain: 0.15, slip: 0.73,
  forces: [[2, 0.78, 290], [11.5, 0.82, 120], [15, -0.37, 66], [45, 0.68, 156],
    [89, -1, 45], [96, 0.46, 37], [136, -0.34, 73]],
  modes: [[176, 17, 0.58], [267, 15, 0.94], [416, 11, -0.87], [753, 10, 0.8],
    [1550, 7, -0.68], [2480, 4, 0.89], [3737, 2.6, 0.76]],
}
const stone: Contact = {
  peak: 0.36, strain: 0.21, slip: 0.9,
  forces: [[3, 0.87, 100], [6.7, 0.43, 56], [13, -1, 34], [17, 0.72, 40],
    [29, -0.61, 25], [51, 0.44, 34], [59, 0.38, 40], [92, 0.43, 29]],
  modes: [[361, 9, 0.53], [692, 7, -0.74], [1188, 4, 0.57], [2060, 3, 0.7],
    [3213, 2.4, -0.81], [4803, 1.9, 0.83], [6765, 1.5, -0.74]],
}
// A breach runs from a single punch through the connected web. The
// backing stays under load after the face has shed its brittle chips.
const web: Contact = {
  peak: 0.36, strain: 0.1, slip: 0.85,
  forces: [[2, 0.88, 55], [8, -0.75, 47], [16, 1, 116], [31, -0.68, 82],
    [49, 0.51, 46], [57, -0.43, 75], [91, 0.36, 129], [108, -0.23, 45]],
  modes: [[185, 17, 0.54], [342, 13, -0.71], [571, 9, 0.78], [1030, 7, -0.72],
    [2170, 5, 0.85], [3475, 3, 0.92], [5800, 2, -0.83]],
}
// The pad already struck. Broad, successive compression through the trunk
// follows the initial buckle instead of doubling the heel's leading edge.
const body: Contact = {
  peak: 0.33, strain: 0.27, slip: 0.42,
  forces: [[17, 0.52, 520], [28, 1, 970], [41, -0.72, 310], [69, 0.46, 170],
    [86, -0.35, 415], [115, 0.22, 690]],
  modes: [[82, 22, 0.91], [143, 18, -0.78], [246, 13, 1], [453, 9, 0.83], [985, 5, -0.59]],
}

// A thrown member seats over a much wider patch than a loose stone or
// a strand being pulled from a wall. The concrete corner crushes quickly;
// the lower flexural modes of the intact steel section survive the blow.
const slab: Contact = {
  peak: 0.48, strain: 0.14, slip: 0.57,
  forces: [[1.8, 0.82, 77], [5.1, -0.47, 58], [11, 1, 325], [18.6, -0.64, 174],
    [29, 0.57, 210], [43.5, -0.52, 65], [61, 0.38, 48], [85, -0.22, 98]],
  modes: [[95, 39, 1], [159, 33, -0.92], [284, 18, 0.78], [493, 13, -0.67],
    [816, 8, 0.62], [1843, 5, 0.82], [3540, 3, -0.64], [5340, 2, 0.58]],
}
const girder: Contact = {
  peak: 0.58, durationMs: 350, strain: 0.043, slip: 0.74,
  forces: [[2, 1, 59], [6.7, -0.55, 47], [12.2, 0.86, 160], [26, -0.46, 33],
    [48, 0.26, 68], [83, -0.39, 43], [127, 0.26, 96]],
  modes: [[111, 53, 0.98], [249, 38, 0.53], [306, 59, -0.82], [600, 43, 0.69],
    [992, 42, 0.55], [1480, 33, -0.66], [2071, 23, 0.89], [3659, 15, 1], [4882, 11, -0.8]],
}

export const contacts: Partial<Record<SoundCue, Contact>> = {
  rebar: bar, stress: flex, glass: pane, scrape: slip, chitin: shell, claw: grip, rubble: stone,
  smash: stone, wall: web, landing: body, slab, girder,
}

export function firmness(surface: Surface, film: number): number {
  const transfer = surface === 'concrete' ? 1 : surface === 'road' ? 0.83 :
    surface === 'rubble' ? 0.65 : surface === 'earth' ? 0.32 : 0.18
  return transfer * (1 - 0.67 * film)
}

// Print once per device, not per collision. Integrate the damped modes
// across all impulses, including those arriving before a previous ring has
// died. The Fourier response of a Gaussian pressure pulse is exp(-ω²σ²/2).
function excite(profile: Excitation, samples: Float32Array, patch: number): void {
  // A broad patch takes longer to unload. Anchor each separate piece
  // at its own first bite; stretch the slip train, not its mode periods.
  const span = 48 * (1 + 0.16 * patch)
  const origin = (48 - span) * profile.forces[0][0]
  for (const [hz, decay, pickup] of profile.modes) {
    const free = (2 * Math.PI * hz) / 48000
    const loss = Math.exp(-1 / (48 * decay))
    let x = 0, v = 0, seed = 1 + patch * 7919
    for (let j = 0; j < profile.forces.length; j++) {
      const [ms, impulse, contact] = profile.forces[j]
      const width = contact * (1 + 0.38 * patch)
      const end = j + 1 < profile.forces.length
        ? Math.min(samples.length, Math.round(origin + profile.forces[j + 1][0] * span)) : samples.length
      // Successive asperities let go under the same load. Use the same
      // irregular spacings for every mode; wider patches drag for longer.
      let i = Math.round(origin + ms * span), push = impulse, spacing = 13 + width * 0.09
      for (let k = 0; i < end; k++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        const step = seed / 0x80000000 - 1
        const stop = k === 6 ? end : Math.min(end, i + Math.round(spacing * (1.2 + 0.6 * step)))
        const load = k === 6 ? 0 : profile.strain * push
        const angle = free * (1 + load)
        const c = Math.cos(angle) * loss, s = Math.sin(angle) * loss
        const sigma = angle * 0.048 * width
        v += pickup * push * Math.exp(-0.5 * sigma * sigma)
        // Rotate both quadratures: a change in stiffness must not reset
        // the phase of a ringing bar or add energy to the pressure pulse.
        for (; i < stop; i++) {
          const y = x * c + v * s
          v = v * c - x * s
          samples[i] += y
          x = y
        }
        push = impulse * profile.slip * step / (1 + k * 0.35)
        spacing *= 1.45
      }
    }
  }
}

export function printContact(profile: Contact, samples: Float32Array, patch = 0): void {
  excite(profile, samples, patch)
  if (profile.release) excite(profile.release, samples, patch)
  // One peak budget for both pieces; one voice, envelope and pair of
  // reflected paths even when the second impulse overlaps the first.
  let peak = 0
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]))
  const level = profile.peak / peak
  for (let i = 0; i < samples.length; i++)
    samples[i] *= level * Math.min(1, (samples.length - i - 1) / 720)
}

export type ContactBank = ReadonlyMap<Contact, readonly AudioBuffer[]>

export function contactBank(context: AudioContext): ContactBank {
  const bank = new Map<Contact, AudioBuffer[]>()
  for (const profile of Object.values(contacts)) {
    if (bank.has(profile)) continue
    const spread = profile === pane || profile === stone || profile === bar || profile === shell || profile === flex ? 1 : 0
    const patches: AudioBuffer[] = []
    for (let patch = -spread; patch <= spread; patch++) {
      const buffer = context.createBuffer(1, (profile.durationMs ?? 200) * 48, 48000)
      printContact(profile, buffer.getChannelData(0), patch)
      patches.push(buffer)
    }
    bank.set(profile, patches)
  }
  return bank
}
