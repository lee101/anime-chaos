import type { Response } from '../army/response'
import type { Seeker } from '../army/squad'
import {
  add,
  clamp,
  distanceSq,
  length,
  madd,
  normalize,
  scale,
  transformPoint,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { renderView } from '../core/scene'
import { Action, GRAVITY, RayHit, STEP, waterLevel } from '../core/world'
import type { Slice } from '../play/slice'
import { ROAR } from '../sim/combat'
import { FirstBreach } from './breach'
import { flagship, tiers } from './display'
import type { Device } from './display'
import './signals.css'

const number = new Intl.NumberFormat('en-US')
const wing =
  '<svg viewBox="0 0 32 16"><path d="M0 2L12 5L16 8L20 5L32 2L27 8L20 10L16 15L12 10L5 8Z"/></svg>'
// Keep chart rings independent of the sight's fading charge circles.
const loop = 'M4 12a8 8 0 1 0 16 0a8 8 0 1 0 -16 0Z'
const ring = `<svg viewBox="0 0 24 24"><g fill="none"><path d="${loop}" stroke="#081b22" stroke-width="6"/><path d="${loop}" stroke="currentColor" stroke-width="3"/></g></svg>`
const glyphs = {
  west: 'A',
  east: 'B',
  repeater: ring,
  bastion: wing,
  jet: '<svg viewBox="0 0 32 24"><path d="M16 1L19 9L31 18L19 15L16 23L13 15L1 18L13 9Z"/></svg>',
  tank: '<svg viewBox="0 0 32 24"><path d="M2 19V11H7L11 6H15V1H17V6H21L25 11H30V19H25V15H7V19Z"/></svg>',
  helicopter: '<svg viewBox="0 0 32 24"><path d="M1 3H31V6H18V9L24 14V19H8V14L14 9V6H1Z"/></svg>',
  missile: '<svg viewBox="0 0 32 24"><path fill="#041921" d="M-2 0L16 7L34 0L25 13L16 18L7 13Z"/><path d="M2 3L16 9L30 3L23 12L16 15L9 12Z"/></svg>',
}
type Mark = keyof typeof glyphs

function show(element: HTMLElement, on: boolean): void {
  if (element.hidden === on) element.hidden = !on
}

function text(element: HTMLElement, content: string): void {
  if (element.textContent !== content) element.textContent = content
}

// The press is sampled next tick (stroke age zero). Reserve a throat length
// for head travel between inhaling and releasing; the origin at contact is
// the posed mouth, not the one under the sight when the key was pressed.
const pulseLead = (1 + ROAR.contact) * STEP
const leadRadius = ROAR.radius - 10
// Inside this distance even a slow crossing is too late for a reliable press.
// This is a cue cutoff, not the physical radius of the shock.
const lastPress = 40
const previewSeconds = 1.05

// One sample per simulation tick, shared by the projected marks and the input
// strip. A seeker that lost lock (including a scattered round) is not a cue.
class MissileLock {
  tick = -1
  count = 0
  metres = 0
  near = false
  counter = false
  committed = false
  crossing = false
  sprint = false
  nearest?: Seeker
  lead = 0
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly hit = new RayHit()
  private readonly mouth = v3()
  private readonly end = v3()

  get preview(): boolean {
    return this.lead > 0
  }

  get position(): V3 {
    return this.ray.origin
  }

  update(w: Slice, rounds: readonly Seeker[]): void {
    this.tick = w.tick
    this.count = 0
    let nearest: Seeker | undefined
    let best = Infinity
    for (const m of rounds) {
      if (!m.locked) continue
      this.count++
      const d2 = distanceSq(m.position, w.player.mouth)
      if (d2 < best) {
        best = d2
        nearest = m
      }
    }
    if (!nearest) return
    const same = this.nearest === nearest
    this.nearest = nearest
    this.lead = 0
    this.ray.origin = nearest.position
    this.metres = Math.ceil(Math.sqrt(best))
    this.near = best <= lastPress ** 2
    const arsenal = w.pilot?.arsenal
    this.committed = arsenal?.active?.move === 'roar' && arsenal.active.age < ROAR.contact * STEP

    // Measure real motion across the flight line, not a held key against a wall.
    // A small deadband keeps a working dodge steady as the seeker steers.
    const v = w.player.velocity
    const m = nearest.velocity
    const lateral = Math.abs(v.x * m.z - v.z * m.x)
    const threshold = same && this.crossing ? 2 : 4
    this.crossing = !!(w.input.held & Action.Sprint) && lateral > threshold * Math.hypot(m.x, m.z)
    // From rest the titan needs more than a jet round's flight to cross a
    // shoulder width. Advertise the sprint on the dive, not at the last instant.
    this.sprint = !this.near && best > (2.4 * length(m)) ** 2 && (!same || this.sprint)
    // A fresh special press cancels a power hold, but not a committed stroke.
    this.counter =
      !this.crossing &&
      !this.near &&
      !!arsenal &&
      !arsenal.active &&
      !(w.input.held & Action.Roar) &&
      arsenal.fraction(Action.Roar) === 1 &&
      this.canScatter(w, nearest)
    if (this.preview || this.counter || this.committed) this.sprint = false
  }

  private canScatter(w: Slice, m: Seeker): boolean {
    // Lead the shock, not the keypress. On final approach the motor cuts
    // out; project the coasting round and the moving mouth to the same tick.
    const { ray } = this
    const mouth = madd(w.player.mouth, w.player.velocity, pulseLead, this.mouth)
    const travel = scale(m.velocity, pulseLead, ray.direction)
    travel.y -= 0.5 * GRAVITY * pulseLead * (pulseLead + STEP)
    const end = add(m.position, travel, this.end)
    const gap = distanceSq(end, mouth) - leadRadius ** 2
    if (gap >= 0) {
      // Lead-in only: project the relative tangent at pulse time to the
      // first crossing of the sphere. A passing shot has no countdown.
      // Never promote this estimate to a press without the live sweep below.
      const vx = m.velocity.x - w.player.velocity.x
      const vy = m.velocity.y - w.player.velocity.y - GRAVITY * pulseLead
      const vz = m.velocity.z - w.player.velocity.z
      const closing = (mouth.x - end.x) * vx + (mouth.y - end.y) * vy + (mouth.z - end.z) * vz
      const discriminant = closing ** 2 - (vx * vx + vy * vy + vz * vz) * gap
      if (closing > 0 && discriminant > 0) {
        const seconds = gap / (closing + Math.sqrt(discriminant))
        if (seconds <= previewSeconds) this.lead = Math.max(STEP, seconds)
      }
      return false
    }
    // An end inside the pulse can also be a round that has already passed
    // the mouth. Leave room for the nose and reject earlier hits on cover
    // or the titan's hull. Keep the bearing until the actual lock drops.
    ray.range = length(travel) + m.radius
    if (distanceSq(m.position, mouth) <= ray.range ** 2) return false
    ray.ignore = m.id
    normalize(travel, ray.direction)
    return !w.raycast(ray, this.hit)
  }
}

const locks = new WeakMap<Slice, MissileLock>()

export function missileLock(w: Slice): MissileLock | null {
  const rounds = w.response?.rockets.inbound
  if (!rounds?.length || w.run.phase !== 'playing' || w.player.hp <= 0) return null
  let lock = locks.get(w)
  if (!lock) {
    lock = new MissileLock()
    locks.set(w, lock)
  }
  if (lock.tick !== w.tick) lock.update(w, rounds)
  return lock.count ? lock : null
}

// A short outer bearing rotates independently of the upright chart symbol.
// Each tag is retained across waves. All positions are in CSS --unit space.
class Tag {
  readonly node = document.createElement('div')
  private readonly glyph = document.createElement('b')
  private readonly caption = document.createElement('small')
  private readonly needle = document.createElement('span')
  private readonly gauge = document.createElement('i')
  kind?: Mark
  x = NaN
  y = NaN
  left = 0
  right = 0
  bottom = 0
  private angle = NaN
  private label: string | number = ''
  private fill = -1

  constructor(root: HTMLElement) {
    this.needle.innerHTML = '<svg viewBox="0 0 16 7"><path d="M0 0L8 3L16 0L8 7Z"/></svg>'
    this.gauge.hidden = true
    this.node.append(this.glyph, this.caption, this.needle, this.gauge)
    root.append(this.node)
  }

  place(
    kind: Mark,
    x: number,
    y: number,
    angle: number,
    label: string | number,
    fill: number,
  ): void {
    if (this.kind !== kind) {
      this.node.className = `sig-tag sig-${kind}`
      this.glyph.innerHTML = glyphs[kind]
      this.kind = kind
      this.angle = NaN
    }
    if (x !== this.x || y !== this.y) {
      this.x = x
      this.y = y
      this.node.style.transform = `translate3d(calc(${x} * var(--unit)),calc(${y} * var(--unit)),0)`
    }
    if (angle !== this.angle) {
      this.angle = angle
      this.glyph.style.rotate = kind === 'missile' ? `${angle}deg` : ''
      this.needle.style.transform = `rotate(${angle}deg)`
    }
    if (this.label !== label) {
      this.label = label
      this.caption.textContent = typeof label === 'number' ? `${label} m` : label
    }
    if (fill !== this.fill) {
      this.fill = fill
      show(this.gauge, fill >= 0)
      if (fill >= 0) this.gauge.style.transform = `scaleX(${fill})`
    }
  }
}

// A mark is the union of two finite gun-to-load capsules, not a strip
// through the ship's centre. Don't engrave their interior seam as an exit.
function interior(x: number, z: number, other: V3, radius: number): boolean {
  const t = clamp((x * other.x + z * other.z) / Math.max(1, other.x ** 2 + other.z ** 2), 0, 1)
  return (x - t * other.x) ** 2 + (z - t * other.z) ** 2 < radius ** 2 - 0.01
}

class Bearings {
  private readonly view = new Float32Array(16)
  private readonly local = v3()
  private readonly tags: Tag[] = []
  private used = 0
  private width = 0
  private height = 0
  private fx = 0
  private fy = 0
  private sightY = 0
  private stopX = NaN
  private stopY = NaN
  private arcX = NaN
  private arcY = NaN
  private radius = 0
  private bearing = NaN
  private readonly pen: CanvasRenderingContext2D
  private readonly other = v3()
  private near = 0
  private readonly warning: HTMLElement
  private readonly key: HTMLElement
  private lead = -1
  private incoming = false
  pad = false
  touch = false

  constructor(private readonly root: HTMLElement) {
    this.pen = root.querySelector('canvas')!.getContext('2d')!
    this.warning = root.querySelector<HTMLElement>('.sig-inbound')!
    this.key = this.warning.querySelector('b')!
  }

  // Clip a stitch in eye space before the perspective divide. The canvas
  // trims the other four edges; never pin a receding rail to the perimeter.
  private plot(x: number, y: number, z: number, join = false): void {
    const p = this.local
    const ax = p.x,
      ay = p.y,
      a = -p.z
    p.x = x
    p.y = y
    p.z = z
    transformPoint(this.view, p, p)
    const b = -p.z
    if (!join || (a < this.near && b < this.near)) return
    const start = a < this.near ? (this.near - a) / (b - a) : 0
    const end = b < this.near ? (this.near - b) / (a - b) : 0
    const cx = this.width / 2,
      cy = this.height / 2
    const dx = p.x - ax,
      dy = p.y - ay
    this.pen.moveTo(
      cx + ((ax + start * dx) * this.fx) / Math.max(a, this.near),
      cy - ((ay + start * dy) * this.fy) / Math.max(a, this.near),
    )
    this.pen.lineTo(
      cx + ((p.x - end * dx) * this.fx) / Math.max(b, this.near),
      cy - ((p.y - end * dy) * this.fy) / Math.max(b, this.near),
    )
  }

  private surface(w: Slice, x: number, z: number, join: boolean): void {
    this.plot(x, Math.max(w.terrain.height(x, z), waterLevel(w, x, z)), z, join)
  }

  private course(
    w: Slice,
    at: V3,
    gun: V3,
    sibling: V3,
    r: number,
    live: boolean,
    cross: boolean,
  ): void {
    const dx = gun.x - at.x,
      dz = gun.z - at.z
    const distance = Math.hypot(dx, dz)
    if (distance < 0.01) return
    const ux = dx / distance,
      uz = dz / distance
    this.other.x = sibling.x - at.x
    this.other.z = sibling.z - at.z
    const steps = Math.ceil(distance / 3)
    for (let side = -1; side <= 1; side += 2) {
      const nx = -side * uz,
        nz = side * ux
      const x = at.x + r * nx,
        z = at.z + r * nz
      // The shoulder lens often crops the feet. Carry just the two gate
      // corners to the actual load height; double cuts identify the next rake.
      if (!interior(r * nx, r * nz, this.other, r)) {
        this.plot(x, at.y - 3.5, z)
        this.plot(x, at.y, z, true)
        this.plot(x - 2 * nx, at.y, z - 2 * nz, true)
        if (cross) {
          this.plot(x, at.y - 1.3, z)
          this.plot(x - 2 * nx, at.y - 1.3, z - 2 * nz, true)
        }
      }
      // Index the breaks in metres from the committed end. A banking or
      // approaching mount must not send the dashes swimming down the street.
      let visible = false
      for (let i = 0; i <= steps + 8; i++) {
        const angle = Math.max(0, i - steps) * (Math.PI / 16)
        const along = i <= steps ? Math.min(distance, i * 3) : distance + r * Math.sin(angle)
        const across = i <= steps ? r : r * Math.cos(angle)
        const rx = ux * along + nx * across,
          rz = uz * along + nz * across
        const outside = !interior(rx, rz, this.other, r)
        if (outside) this.surface(w, at.x + rx, at.z + rz, visible && (live || i % 3 !== 0))
        visible = outside
      }
    }
    // Short witness on the live trunnion, not on the deck's centre or
    // forward along a predicted shot. Keep the beam itself unobscured.
    this.plot(gun.x, gun.y + 0.8, gun.z)
    this.plot(gun.x, gun.y + 2.6, gun.z, true)
  }

  private contour(w: Slice, b: Response['bastion']['battery'], cross: boolean): void {
    const { fore, aft, radius } = b
    const at = cross ? b.cross : b.lock
    const live = w.tick >= (cross ? b.crossAt : b.fireAt)
    const risk = cross ? b.crossDanger : b.primaryDanger
    const c = this.pen
    c.beginPath()
    this.course(w, at, fore, aft, radius, live, cross)
    this.course(w, at, aft, fore, radius, live, cross)
    // Only the rear arc common to both capsules is exposed at the load.
    const a = Math.atan2(fore.z - at.z, fore.x - at.x)
    const d = Math.atan2(aft.z - at.z, aft.x - at.x) - a
    const turn = Math.atan2(Math.sin(d), Math.cos(d))
    const start = a + Math.max(0, turn) + Math.PI / 2
    for (let i = 0; i <= 18; i++) {
      const angle = start + ((Math.PI - Math.abs(turn)) * i) / 18
      this.surface(
        w,
        at.x + radius * Math.cos(angle),
        at.z + radius * Math.sin(angle),
        i > 0 && (live || i % 3 !== 0),
      )
    }
    // A trailing limb can stay exposed after the pivot crosses a contour.
    // Never award the instrument strip's clear colour on geometry alone.
    c.globalAlpha = risk ? 0.94 : 0.58
    c.lineWidth = live ? 5.5 : 4.5
    c.strokeStyle = '#041921cc'
    c.stroke()
    c.lineWidth = live ? 2.8 : 2.1
    c.strokeStyle = risk
      ? live
        ? '#ff6744'
        : cross
          ? '#ffe29a'
          : '#ffad79'
      : b.danger
        ? '#ccd4da'
        : '#95ffef'
    c.stroke()
  }

  private corridors(w: Slice, response: Response | null): void {
    const c = this.pen
    const { canvas } = c
    const ship = response?.bastion.unit
    const b = response?.bastion.battery
    if (
      !b ||
      b.mode === 'idle' ||
      !ship ||
      ship.hp <= 0 ||
      w.player.hp <= 0 ||
      w.run.phase !== 'playing'
    ) {
      show(canvas, false)
      return
    }
    const t = w.tick
    const first = t >= b.started && t < b.primaryEnd
    const next = b.noted >= 0 && t >= b.noted && t < b.crossEnd
    show(canvas, first || next)
    if (!first && !next) return
    const width = this.width,
      height = this.height
    const k = Math.min(1280 / width, 720 / height)
    const cols = Math.round(width * k),
      rows = Math.round(height * k)
    if (canvas.width !== cols || canvas.height !== rows) {
      canvas.width = cols
      canvas.height = rows
      c.lineCap = 'round'
    }
    c.setTransform(cols / width, 0, 0, rows / height, 0, 0)
    c.clearRect(0, 0, width, height)
    this.near = Math.max(1, w.frame.camera.near)
    // Never bury a threatened lane under a second, already evaded one.
    if (next && !b.crossDanger) this.contour(w, b, true)
    if (first) this.contour(w, b, false)
    if (next && b.crossDanger) this.contour(w, b, true)

    // Reserve the same apertures as the bearing solver, including the
    // displaced impact point and the missile key on its chosen arc.
    c.clearRect(0, 0, width * 0.4, height * 0.19)
    c.clearRect(width * 0.6, 0, width * 0.4, height * 0.19)
    c.clearRect(0, height * 0.96 - 234, width * 0.033 + 234, height)
    c.clearRect(width * 0.6, height * 0.68, width, height)
    c.clearRect(width / 2 - 43, this.sightY - 43, 368, 134)
    if (Number.isFinite(this.stopX)) c.clearRect(this.stopX - 22, this.stopY - 22, 287, 106)
    if (Number.isFinite(this.arcX)) c.clearRect(this.arcX - 90, this.arcY - 75, 180, 150)
    for (let i = 0; i < this.used; i++) {
      const tag = this.tags[i]
      if (!tag.node.hidden)
        c.clearRect(tag.left, tag.y - 27, tag.right - tag.left, tag.bottom - tag.y + 27)
    }
  }

  private blocked(x: number, y: number, reach: number, pad = 24): boolean {
    const left = x - pad
    const right = x + reach
    const cx = this.width / 2
    if (
      (right > cx - 43 &&
        left < cx + 325 &&
        y + pad > this.sightY - 43 &&
        y - pad < this.sightY + 91) ||
      (right > this.stopX - 22 &&
        left < this.stopX + 265 &&
        y + pad > this.stopY - 22 &&
        y - pad < this.stopY + 84) ||
      (right > this.arcX - 90 && left < this.arcX + 90 && Math.abs(y - this.arcY) < pad + 75)
    )
      return true
    for (let i = 0; i < this.used; i++) {
      const tag = this.tags[i]
      if (y + pad > tag.y - 27 && y - pad < tag.bottom && right > tag.left && left < tag.right)
        return true
    }
    return false
  }

  // Slide along the true bearing, never round it. Preserve the chosen lane
  // until a moving silhouette, the elevated sight or its stop would overlap.
  private lane(yaw: number): void {
    const dx = Math.sin(yaw)
    const dy = -Math.cos(yaw)
    for (let i = 0; i < 4; i++) {
      const r = i === 0 ? this.radius : i === 1 ? 286 : i === 2 ? 418 : 155
      if (!r) continue
      const x = this.width / 2 + r * dx
      const y = this.height / 2 + r * dy
      if (this.blocked(x, y, 90, 90)) continue
      this.arcX = x
      this.arcY = y
      show(this.warning, true)
      if (this.radius !== r) {
        this.radius = r
        this.warning.style.setProperty('--radius', String(r))
      }
      return
    }
    // The warning strip remains authoritative in a crowded crossing.
    show(this.warning, false)
  }

  private mark(w: Slice, kind: Mark, at: V3, rise: number, fill = -1, targeted = false): void {
    const p = transformPoint(this.view, at, this.local)
    const depth = -p.z
    const cx = this.width / 2,
      cy = this.height / 2
    const dx = p.x * this.fx
    // Never divide by negative depth. Ease a receding contact round the
    // lower perimeter instead of reflecting it across the sight line.
    const dy = (depth > 0 ? -p.y : Math.abs(p.y) - depth + 0.01) * this.fy
    const edge = Math.max(Math.abs(dx) / (cx - 48), Math.abs(dy) / (cy - 56))
    const scale = 1 / Math.max(depth, edge)
    const tx = cx + dx * scale,
      ty = cy + dy * scale
    const corner = tx < this.width * 0.22 || tx > this.width * 0.6
    const top = corner ? this.height * 0.19 : 56
    // Leave the entire toast lane above the lower-right instruments free,
    // even with the minimum-size text on compact desktops.
    const bottom = corner ? this.height * 0.68 : this.height - 56
    const jet = kind === 'jet' && depth >= edge
    const outside = !jet && (edge > depth || ty < top || ty > bottom)
    const lift = outside ? 0 : 29 + Math.min(jet ? 15 : 72, rise * this.fy * scale)
    let x = Math.round(tx),
      y = Math.round(jet ? ty - lift : clamp(ty - lift, top, bottom))
    // Keep airborne marks attached to the real silhouette. At the sight,
    // suppress the tag instead of moving the dart onto a different target.
    const blocked = this.blocked(x, y, 24)
    if (jet) {
      if (y < 24 || (corner && (y < top || y > bottom))) return
    } else if (blocked) {
      if (kind === 'missile' && !outside) return
      // Stack on the same bearing if one tower eclipses another.
      for (let i = 1; ; i++) {
        const offset = Math.ceil(i / 2) * 52 * (i % 2 ? -1 : 1)
        if (y + offset >= top && y + offset <= bottom && !this.blocked(x, y + offset, 24)) {
          y += offset
          break
        }
        if (
          outside &&
          x + offset >= this.width * 0.23 &&
          x + offset <= this.width * 0.59 &&
          !this.blocked(x + offset, y, 24)
        ) {
          x += offset
          break
        }
        if (i >= 20) return
      }
    }
    // Keep distant spires to a single letter. Show the benefit on approach
    // or focus, and let the sight own the range when aiming directly.
    let label: string | number = ''
    let reach = 24
    const station = kind === 'west' || kind === 'east'
    if (!outside && !this.incoming && (station || kind === 'repeater' || kind === 'bastion')) {
      const focus = targeted || (Math.abs(tx - cx) < 115 && Math.abs(ty - this.sightY) < 105)
      const d2 = distanceSq(w.player.mouth, at)
      // After tier II the air wing sends fighters rather than replacing
      // helicopters. Don't promise a benefit that B can no longer deliver.
      if (station && (kind === 'west' || w.run.threat < 60) && (focus || d2 < 95 ** 2)) {
        label = kind === 'west' ? 'Stops tanks' : 'Stops helicopters'
        reach = kind === 'west' ? 132 : 174
      } else if (kind === 'repeater' && (focus || d2 < 95 ** 2)) {
        label = 'Relay · 3 → 1 missiles'
        reach = 190
      } else if (!focus && kind !== 'repeater' && w.player.power === 'charging') {
        label = Math.round(Math.sqrt(d2))
        reach = 96
      }
      if (
        label !== '' &&
        (x + reach > this.width - 8 ||
          (x + reach > this.width * 0.6 && (y < this.height * 0.19 || y > this.height * 0.68)) ||
          this.blocked(x, y, reach))
      ) {
        label = ''
        reach = 24
      }
    }
    const tag = (this.tags[this.used] ??= new Tag(this.root))
    this.used++
    // Protect the silhouette as well as the needle from later route text.
    const span = jet ? clamp(6 * this.fx * scale, 24, 80) : 24
    tag.left = x - span
    tag.right = x + (jet ? span : reach)
    tag.bottom = jet ? ty + span : y + 27
    const angle = outside ? Math.atan2(-dx, dy) : y > ty ? Math.PI : 0
    tag.place(kind, x, y, Math.round((angle * 180) / Math.PI), label, fill)
    show(tag.node, !jet || !blocked)
  }

  update(w: Slice, response: Response | null, lock: MissileLock | null): void {
    this.used = 0
    this.incoming = !!lock
    this.arcX = this.arcY = this.stopX = this.stopY = NaN
    if (!lock) show(this.warning, false)
    this.root.classList.toggle('sig-counter', !!lock?.counter)
    if (response && w.run.phase === 'playing') {
      const c = w.frame.camera
      const { width, height } = w.viewport
      const scale = Math.max(1536 / width, 1080 / height)
      this.width = width * scale
      this.height = height * scale
      this.fy = (0.5 * this.height) / Math.tan(c.fovY * 0.5)
      this.fx = (this.fy * this.width) / (this.height * c.aspect)
      this.sightY = this.height / 2 - this.fy * Math.tan(c.pitch - w.aim.pitch)
      renderView(c, this.view)
      if (
        w.aim.hit.kind !== 'miss' &&
        (w.player.power === 'channeling' || (w.player.power === 'charging' && w.aim.obstructed))
      ) {
        const stop = transformPoint(this.view, w.aim.hit.point, this.local)
        if (stop.z < -c.near) {
          this.stopX = this.width / 2 - (stop.x * this.fx) / stop.z
          this.stopY = this.height / 2 + (stop.y * this.fy) / stop.z
        }
      }
      if (lock) {
        // Show one dart per volley; its distance, bearing and counter all
        // follow the same round, even during staggered Bastion launches.
        const nearest = lock.position
        this.mark(w, 'missile', nearest, 0)
        const player = w.player.position
        const yaw = Math.atan2(nearest.x - player.x, player.z - nearest.z) - c.yaw - c.shake.y
        const bearing = Math.round((yaw * 180) / Math.PI)
        if (this.bearing !== bearing) {
          this.bearing = bearing
          this.warning.style.setProperty('--bearing', `${bearing}deg`)
        }
        this.warning.classList.toggle('sig-near', lock.near)
        this.warning.classList.toggle('sig-preview', lock.preview)
        show(this.key, lock.counter || (lock.sprint && !lock.crossing))
        if (lock.counter) text(this.key, this.touch ? 'Roar now' : this.pad ? 'X  Roar now' : 'R  Roar now')
        else if (lock.sprint) text(this.key, this.touch ? 'Sprint' : this.pad ? 'L3' : 'Shift')
        if (lock.preview) {
          const lead = Math.round((lock.lead / previewSeconds) * 37)
          if (lead !== this.lead) {
            this.lead = lead
            this.warning.style.setProperty('--lead', `${lead}px`)
          }
        }
      }
      // Reserve the dart first, so a launcher tag yields to its own round.
      for (const u of response.units) {
        if (
          u.kind === 'jet' &&
          u.hp > 0 &&
          (u.mode === 'dive' || u.mode === 'pass' || u.mode === 'launch')
        )
          this.mark(w, 'jet', u.position, 3)
      }
      if (lock) this.lane((this.bearing * Math.PI) / 180)
      if (w.options.scene === 'play') {
        const boss = response.bastion.unit
        const target = w.aim.hit.id
        if (boss && boss.hp > 0) this.mark(w, 'bastion', boss.position, 13, -1, target === boss.id)
        for (const r of response.mission.relays) {
          if (r.hp <= 0) continue
          this.mark(
            w,
            r.key,
            r.position,
            4.5,
            r.hp < r.maxHp ? r.hp / r.maxHp : -1,
            target === r.id || target === r.site,
          )
        }
      }
      for (const u of response.units) {
        if (u.hp <= 0) continue
        if (u.kind === 'tank' && (u.mode === 'aim' || u.flash > 0))
          this.mark(
            w,
            'tank',
            u.position,
            2,
            u.mode === 'aim' ? clamp((w.tick - u.entered) / 60, 0, 1) : 1,
          )
        else if (u.kind === 'helicopter' && (u.mode === 'aim' || u.mode === 'strafe'))
          this.mark(w, 'helicopter', u.position, 3)
      }
    }
    this.corridors(w, response)
    for (let i = this.used; i < this.tags.length; i++) show(this.tags[i].node, false)
  }
}

export class Signals {
  private readonly bearings: Bearings
  private readonly tally: HTMLElement
  private readonly level: HTMLElement
  private readonly numeral: HTMLElement
  private readonly tides: NodeListOf<HTMLElement>
  private readonly scoreLabel: HTMLElement
  private readonly score: HTMLElement
  private readonly credit: HTMLElement
  private readonly orders: HTMLElement
  private readonly action: HTMLElement
  private readonly progress: HTMLElement
  private readonly instruction: HTMLElement
  private readonly hull: HTMLElement
  private readonly remaining: HTMLElement
  private points = -1
  private unitPoints = 0
  private buildings = 0
  private threat = -1
  private earned = 0
  private until = 0
  private hp = -1
  private orderThreat = -1
  private readonly openings = new WeakMap<Slice, FirstBreach>()
  private orderHint = ''
  private roam = false

  constructor(root: HTMLElement) {
    root.innerHTML = `
      <div class="sig-tally">
        <div class="sig-score"><strong></strong><b>Pts</b><span hidden></span></div>
        <div class="sig-level"><span><span class="sig-tides" aria-hidden="true"><i></i><i></i><i></i><i></i></span>Chaos</span><b></b></div>
      </div>
      <div class="sig-orders">
        <div class="sig-task"><b></b><strong></strong></div>
        <div class="sig-hull" hidden><i></i></div>
        <div class="sig-hint" role="status"></div>
      </div>
      <div class="sig-bearings" aria-hidden="true">
        <canvas class="sig-courses" hidden></canvas>
        <div class="sig-inbound" hidden>
          <svg viewBox="0 0 120 30">
            <path fill="#041921" d="M0 10Q60 -11 120 10V13L76 10L60 19L44 10L0 13Z"/>
            <path d="M4 10Q60 -7 116 10L76 8L60 17L44 8Z"/>
            <g class="sig-close">
              <path fill="#041921" d="M40 10L60 19L80 10L60 31Z"/>
              <path d="M45 14L60 21L75 14L60 28Z"/>
            </g>
            <g class="sig-notch"><path d="M36 3L47 10L36 17L39 10Z"/><path d="M84 3L73 10L84 17L81 10Z"/></g>
          </svg>
          <b></b>
        </div>
      </div>`
    const get = (selector: string) => root.querySelector<HTMLElement>(selector)!
    this.bearings = new Bearings(get('.sig-bearings'))
    this.tally = get('.sig-tally')
    this.level = get('.sig-level > span')
    this.numeral = get('.sig-level b')
    this.tides = root.querySelectorAll('.sig-tides i')
    this.scoreLabel = get('.sig-score b')
    this.score = get('.sig-score strong')
    this.credit = get('.sig-score span')
    this.orders = get('.sig-orders')
    this.action = get('.sig-task b')
    this.progress = get('.sig-task strong')
    this.instruction = get('.sig-hint')
    this.hull = get('.sig-hull')
    this.remaining = get('.sig-hull i')
  }

  device(value: Device): void {
    this.bearings.pad = value === 'pad'
    this.bearings.touch = document.documentElement.classList.contains('touch-play')
  }

  connect(w: Slice): void {
    if (w.options.scene === 'play' && w.response && w.run.phase === 'playing')
      this.openings.set(w, new FirstBreach(w))
    this.points = this.threat = this.hp = this.orderThreat = -1
    this.until = this.earned = this.buildings = 0
    this.update(w)
  }

  update(w: Slice): void {
    const { response, run } = w
    const lock = missileLock(w)
    this.bearings.update(w, response, lock)
    const active = run.phase === 'playing'
    const roam = run.phase === 'roam'
    show(this.tally, !!response && (active || roam))
    show(this.orders, active && w.options.scene === 'play' && !!response)
    if (!response) return
    const { mission } = response
    if (this.roam !== roam) {
      this.roam = roam
      show(this.level, !roam)
      text(this.scoreLabel, roam ? 'Banked' : 'Pts')
      if (roam) text(this.numeral, 'Free roam')
      this.threat = -1
    }
    if (!roam && this.threat !== run.threat) {
      this.threat = run.threat
      text(this.numeral, tiers[mission.tier - 1])
      for (let i = 0; i < this.tides.length; i++) {
        const fraction = clamp(1 + run.threat / 30 - i, 0, 1)
        this.tides[i].style.setProperty('--rise', `${fraction * 100}%`)
      }
    }
    if (this.points !== run.score) {
      if (this.points >= 0 && run.score > this.points) {
        // A vehicle kill is a separate receipt, not part of the preceding
        // collapse. Both deltas come from the actual capped mission credits.
        const unit = mission.payout.units.points - this.unitPoints
        const other = run.score - this.points - unit
        this.earned = (this.until > w.time && !unit ? this.earned : 0) + other
        const first = !this.buildings && mission.payout.buildings.count > 0
        this.until = w.time + (first ? 2.2 : 1.05)
        const bonus = this.earned ? `+${number.format(this.earned)}` : ''
        const receipt = unit ? `+${number.format(unit)}${bonus ? ` · ${bonus}` : ''}` : bonus
        text(this.credit, first ? `${receipt} · +${mission.escalation.buildings} chaos` : receipt)
      }
      this.buildings = mission.payout.buildings.count
      this.unitPoints = mission.payout.units.points
      this.points = run.score
      text(this.score, number.format(run.score))
    }
    show(this.credit, active && w.time < this.until)
    if (this.orders.hidden) return
    const boss = response.bastion.unit
    // Every relay loss advances threat. Arrival, hull and firing cues can
    // still change independently once both resonators have stopped.
    this.orders.classList.toggle('sig-quiet', !!lock)
    const opening = mission.payout.resonators.count < 2 ? this.openings.get(w) : undefined
    const hint = opening?.hint(this.bearings.pad, this.bearings.touch) ?? ''
    if (!boss && this.orderThreat === run.threat && this.orderHint === hint) return
    if (this.orderHint !== hint) {
      this.orderHint = hint
      this.instruction.classList.toggle('sig-confirm', !!opening?.confirmed)
    }
    this.orderThreat = run.threat
    let standing = 0
    let remaining = ''
    for (const r of mission.relays) {
      if (r.hp <= 0 || r.key === 'repeater') continue
      standing++
      remaining = r.key
    }
    show(this.hull, !!boss)
    if (boss) {
      text(this.action, flagship)
      const hp = Math.ceil(boss.hp)
      if (this.hp !== hp) {
        this.hp = hp
        text(this.progress, `${number.format(hp)} HP`)
        this.remaining.style.transform = `scaleX(${hp / boss.maxHp})`
      }
      text(
        this.instruction,
        boss.mode === 'aim'
          ? mission.payout.repeater.count
            ? 'Single missile armed'
            : 'Salvo armed'
          : 'Engines · 2× damage',
      )
    } else if (standing) {
      text(
        this.action,
        standing === 2
          ? 'Destroy spires'
          : remaining === 'west'
            ? 'Destroy spire A'
            : 'Destroy spire B',
      )
      text(this.progress, standing === 2 ? '0 / 2' : '1 / 2')
      text(this.instruction, hint)
    } else if (mission.tier < 4) {
      text(this.action, 'Reach Chaos IV')
      text(this.progress, `${run.threat} / ${mission.escalation.target}`)
      text(this.instruction, `Collapse buildings · +${mission.escalation.buildings} each`)
    } else {
      text(this.action, `${flagship} inbound`)
      text(this.progress, '')
      text(this.instruction, '')
    }
  }
}
