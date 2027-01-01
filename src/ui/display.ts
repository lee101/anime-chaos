import type { District, Light, SceneOptions, Titan } from '../core/world'
import { avatar } from '../core/heroine'
export const titans: Record<Titan, { name: string; attack: string; short: string }> = {
  vesper: { name: 'Zairax', attack: 'Rift Beam', short: 'Beam' },
  caldera: { name: 'Volkrag', attack: 'Magma Breath', short: 'Breath' },
  nacre: { name: 'Orynth', attack: 'Gravity Well', short: 'Pull' },
}
export const heroine = avatar.name
export function subjectName(subject: Titan, player: Titan): string {
  return subject === player ? heroine : titans[subject].name
}
export const coasts: Record<District, { name: string; light: Light }> = {
  lido: { name: 'Shiosaka Bay', light: 'afternoon' },
  sable: { name: 'Port Kurogane', light: 'sunset' },
  crown: { name: 'Hoshinami', light: 'night' },
}
export const lights: Record<Light, string> = {
  afternoon: 'Daylight',
  sunset: 'Sunset',
  night: 'Nightfall',
  storm: 'Storm',
}
export const flagship = 'Skyrend'
export const modes = {
  rampage: { name: 'Rampage', launch: 'Start rampage' },
  battle: { name: 'Rival Battle', launch: 'Fight' },
  sandbox: { name: 'Sandbox', launch: 'Enter sandbox' },
  dispatch: { name: 'Field Report', launch: 'Take photos' },
} as const
export const roster = Object.keys(titans) as Titan[]
export function opponent(titan: Titan, preferred?: string | null): Titan {
  return (
    roster.find((t) => t !== titan && t === preferred) ??
    roster[(roster.indexOf(titan) + 1) % roster.length]
  )
}
export type Selection = Pick<SceneOptions, 'titan' | 'district' | 'light' | 'mode' | 'rival'>
export type Device = 'mouse' | 'pad'
export type Intent =
  'up' | 'down' | 'left' | 'right' | 'confirm' | 'back' | 'pause' | 'replay' | 'career'
export type Decision = 'resume' | 'restart' | 'select' | 'roam' | 'replay' | 'resolution'
export const tiers = ['I', 'II', 'III', 'IV'] as const
export interface Navigator {
  input(intent: Intent): void
  device(value: Device): void
}
