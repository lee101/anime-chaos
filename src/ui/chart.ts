import type { Unit } from '../army/squad'
import { gateWidth, gateX, gateZ, leafZ } from '../city/drydock'
import type { TerrainGrid } from '../core/scene'
import { BAY, STEP, STOREY, type BuildingSpec } from '../core/world'
import type { Slice } from '../play/slice'
import { crane, type DockStatus } from './dock-status'
import './chart.css'

type Pen = CanvasRenderingContext2D
interface Survey {
  land: Path2D
  coast: Path2D
}
const SIDE = 216
const HALF = SIDE / 2
const EDGE = HALF - 10
const INK = '#081921'
const FOAM = '#fff8e7'
const SIGNAL = '#ff583d'
const GLINT = '#91dedf'
const BRASS = '#ffd687'
const running = new Path2D('M0 0 L4 -5 H-4 Z')
const FONT = 'Bahnschrift, "Arial Narrow", "Segoe UI", sans-serif'
const TICKS = Math.ceil(0.1 / STEP)

const titan = new Path2D('M0 -10 L7 7 L0 4 L-7 7 Z')
const jet = new Path2D('M0 -9 L2 -2 L7 3 V5 L1.5 3 L2 7 H-2 L-1.5 3 L-7 5 V3 L-2 -2 Z')
const rotor = new Path2D('M-6 -1 H-2 L0 -5 L2 -1 H6 V1 H2 L1 6 H-1 L-2 1 H-6 Z')
const tank = new Path2D('M-4 -3 H4 V3 H-4 Z')
const patrol = new Path2D('M-2 -3 H2 V3 H-2 Z')
const missile = new Path2D('M0 -6 L3 4 L0 2 L-3 4 Z')
const wreck = new Path2D('M-3 -3 L3 3 M3 -3 L-3 3')
const notch = new Path2D('M-8 -7 L0 -4 L8 -7 L0 0 Z')
const wing = new Path2D('M-16 -6 L-4 -3 L0 0 L4 -3 L16 -6 L11 0 L4 2 L0 7 L-4 2 L-11 0 Z')
const repeater = new Path2D()
repeater.arc(0, 0, 5, 0, 2 * Math.PI)

function stroke(c: Pen, path: Path2D, color: string, width: number): void {
  c.lineWidth = width
  c.strokeStyle = color
  c.stroke(path)
}

function stamp(c: Pen, path: Path2D, color: string, key = 3): void {
  stroke(c, path, INK, key)
  c.fillStyle = color
  c.fill(path)
}

function letter(c: Pen, text: string, x: number, y: number): void {
  c.lineWidth = 4
  c.strokeStyle = INK
  c.strokeText(text, x, y)
  c.fillStyle = FOAM
  c.fillText(text, x, y)
}

// The charted grid reserves 255 for submerged posts, even in a storm. Trace
// both banks of every inlet and keep the original survey through later floods.
function survey(g: TerrainGrid): Survey {
  const land = new Path2D(),
    coast = new Path2D()
  const { cols, rows, wetness, step, dry } = g
  for (let j = 1; j < rows; j++) {
    const z = g.z + (j - 0.5) * step
    let start = 0
    for (let i = 1, k = j * cols + 1; i < cols; i++, k++) {
      const sea = wetness[k] === 255 && !dry?.[k]
      const x = g.x + (i - 0.5) * step
      if (sea !== (wetness[k - 1] === 255 && !dry?.[k - 1])) {
        if (sea) land.rect(start, z, x - start, step)
        else start = x
        coast.moveTo(x, z)
        coast.lineTo(x, z + step)
      }
      if (sea !== (wetness[k - cols] === 255 && !dry?.[k - cols])) {
        coast.moveTo(x, z)
        coast.lineTo(x + step, z)
      }
    }
  }
  return { land, coast }
}

function engrave(c: Pen, w: Slice, chart: Survey, scale: number): void {
  const { land, coast } = chart
  c.save()
  c.scale(scale, scale)
  c.lineCap = 'round'
  // Successive shallow-water contours, with the final key at the quay itself.
  stroke(c, coast, '#06192350', 69)
  stroke(c, coast, '#0c2935a3', 48)
  stroke(c, coast, '#8bc4c770', 33)
  stroke(c, coast, '#102e39', 28)
  stroke(c, coast, '#071922b0', 15)
  c.fillStyle = '#112931d9'
  c.fill(land)
  stroke(c, coast, '#a0d2ce', 4)
  c.clip(land)
  // Roads cross the canals in the routing graph. Only a physical deck can
  // complete the line over the water; the relief layer supplies that deck.
  for (const road of w.city.roads) {
    c.beginPath()
    c.moveTo(road.a.x, road.a.z)
    c.lineTo(road.b.x, road.b.z)
    c.lineWidth = road.width * 0.38
    c.strokeStyle = road.width >= 16 ? '#c7d8d4' : '#849fa2'
    c.stroke()
  }
  c.restore()

  c.font = `700 16px ${FONT}`
  letter(c, 'N', 0, -94)
  const ticks = new Path2D()
  for (let i = -2; i <= 2; i++) {
    const p = i * 100 * scale
    const length = i === 0 ? 8 : 4
    ticks.moveTo(-HALF + 1, p)
    ticks.lineTo(-HALF + 1 + length, p)
    ticks.moveTo(HALF - 1, p)
    ticks.lineTo(HALF - 1 - length, p)
    if (i) {
      ticks.moveTo(p, -102)
      ticks.lineTo(p, -98)
    }
    ticks.moveTo(p, HALF - 1)
    ticks.lineTo(p, HALF - 1 - length)
  }
  stroke(c, ticks, '#06151dbb', 3)
  stroke(c, ticks, '#fff8e7c9', 1.5)
}

// Draw both parapets, breaking each course at the actual missing bays.
function span(c: Pen, w: Slice, s: BuildingSpec, damaged: boolean): void {
  const cos = Math.cos(s.yaw),
    sin = Math.sin(s.yaw)
  const grade = s.baseY + STOREY
  for (let j = 0; j < s.baysZ; j++) {
    const z = (j - s.baysZ / 2) * BAY
    c.fillStyle = !j || j === s.baysZ - 1 ? '#f4ebd3' : '#425459'
    for (let i = 0; i < s.baysX; i++) {
      const x = (i - s.baysX / 2) * BAY
      if (damaged) {
        const dx = x + BAY / 2,
          dz = z + BAY / 2
        const y = w.structures.bearingHeight(
          s.x + dx * cos - dz * sin,
          s.z + dx * sin + dz * cos,
          grade + 0.4,
        )
        if (y < grade - 0.4) continue
      }
      c.fillRect(x, z, BAY + 0.8, BAY + 0.8)
    }
  }
}

function relief(c: Pen, w: Slice, loss: Float64Array): void {
  const g = w.city.grid
  // A four-post swatch is about two screen pixels at 1080p. Use the permanent
  // road cuts and scorch map, not the transient fire and dust effects.
  const pitch = 4 * g.step
  c.fillStyle = '#a55540c9'
  for (let row = 0; row < g.rows; row += 4) {
    for (let col = 0, k = row * g.cols; col < g.cols; col += 4, k += 4) {
      if (g.scorch[k] > 110 || (g.heights[k] < -0.4 && g.wetness[k] !== 255 && !g.dry?.[k]))
        c.fillRect(g.x + col * g.step - pitch / 2, g.z + row * g.step - pitch / 2, pitch, pitch)
    }
  }
  for (let i = 0; i < loss.length; i++) {
    const s = w.catalog[i]
    c.save()
    c.translate(s.x, s.z)
    c.rotate(s.yaw)
    if (s.style === 'bridge') span(c, w, s, loss[i] > 0)
    else {
      const width = s.baysX * BAY,
        depth = s.baysZ * BAY
      const x = -width / 2,
        z = -depth / 2
      if (loss[i] >= 0.5) {
        c.fillStyle = '#442d2b'
        c.fillRect(x, z, width, depth)
        c.strokeStyle = '#ec9274'
        c.lineWidth = 3
        c.beginPath()
        c.moveTo(x, -z)
        c.lineTo(-x, z)
        c.stroke()
      } else {
        const lift = Math.min(6, s.floors * 0.4) * (1 - loss[i])
        c.fillStyle = '#071b22c9'
        c.fillRect(x, z + lift, width, depth)
        c.fillStyle = loss[i] > 0.1 ? '#976857' : s.floors >= 14 ? '#799190' : '#526f74'
        c.fillRect(x, z, width, depth)
        c.fillStyle = '#ecebd57a'
        c.fillRect(x, z, width, Math.min(3, lift))
      }
    }
    c.restore()
  }
}

// Magnify the gate teeth to chart weight but keep their centres on the
// actual leaves. A pressure gap cuts its tooth back towards the sea.
function crossing(c: Pen, dock: DockStatus, scale: number): void {
  const x = gateX * scale
  const pitch = gateWidth * scale
  c.fillStyle = INK
  c.fillRect(x - 7, gateZ * scale - 1.5 * pitch - 1, 9, 3 * pitch + 2)
  for (let i = 0; i < 3; i++) {
    const open = dock.gaps & (1 << i)
    c.fillStyle = open ? GLINT : BRASS
    c.fillRect(x - 5.5, leafZ(i) * scale - pitch * 0.37, open ? 2 : 6, pitch * 0.74)
  }

  // Read each end in its own direction of travel: continuous arrow,
  // notched arrow for tanks only, broken line and stop bar for tank denial.
  const { tanks, police, depth } = dock.road
  for (let direction = 1; direction <= 2; direction++) {
    const north = direction === 1
    const length = (north ? gateZ - crane.north : crane.south - gateZ) * scale
    c.save()
    c.translate(crane.x * scale, gateZ * scale)
    if (north) c.scale(1, -1)
    c.fillStyle = INK
    c.fillRect(-3, 0, 6, length)
    if (tanks & direction) {
      c.fillStyle = SIGNAL
      for (let y = 1; y < length - 4; y += 5) c.fillRect(-1.6, y, 3.2, 3)
      c.fillStyle = INK
      c.fillRect(-6, length - 4, 12, 5)
      c.fillStyle = '#ff9973'
      c.fillRect(-4.5, length - 3, 9, 2.7)
    } else {
      const color = depth > 0 ? GLINT : BRASS
      c.fillStyle = color
      c.fillRect(-1.5, 0, 3, length - 4)
      if (police & direction) {
        c.fillStyle = INK
        c.fillRect(-2, (length - 5) / 2, 4, 2)
      }
      c.translate(0, length)
      stamp(c, running, color, 2.5)
    }
    c.restore()
  }
}

function layer(root: HTMLElement): Pen {
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-hidden', 'true')
  root.append(canvas)
  return canvas.getContext('2d')!
}

export class Chart {
  private readonly coast: Pen
  private readonly blocks: Pen
  private readonly plot: Pen
  private chart!: Survey
  private cone!: CanvasGradient
  private scale = 1
  private loss!: Float64Array
  private revision = -1
  private groundAt = 0
  private lastTick = -1
  private px = 0
  private pz = 0

  constructor(root: HTMLElement) {
    root.setAttribute('role', 'img')
    root.setAttribute('aria-label', 'North-up coastal chart, objectives and approaching forces')
    this.coast = layer(root)
    this.blocks = layer(root)
    this.plot = layer(root)
  }

  connect(w: Slice): void {
    const b = w.city.bounds
    this.scale = (SIDE - 28) / Math.max(b.maxX - b.minX, b.maxZ - b.minZ)
    this.chart = survey(w.city.grid)
    this.loss = new Float64Array(w.catalog.length)
    this.resize(w, this.size(w))
  }

  // Slice tracks the native backing dimensions, including device pixel ratio.
  private size(w: Slice): number {
    return Math.max(
      1,
      Math.round(SIDE * Math.min(w.viewport.height / 1080, w.viewport.width / 1536)),
    )
  }

  private resize(w: Slice, size: number): void {
    for (const c of [this.coast, this.blocks, this.plot]) {
      c.canvas.width = c.canvas.height = size
      c.setTransform(size / SIDE, 0, 0, size / SIDE, size / 2, size / 2)
      c.lineJoin = 'round'
      c.textAlign = 'center'
    }
    engrave(this.coast, w, this.chart, this.scale)
    this.plot.font = `800 20px ${FONT}`
    this.cone = this.plot.createRadialGradient(0, 0, 5, 0, 0, 57)
    this.cone.addColorStop(0, '#96ffff9c')
    this.cone.addColorStop(1, '#91dedf00')
    this.revision = this.lastTick = -1
    this.groundAt = 0
  }

  private refresh(w: Slice): void {
    this.groundAt = w.tick + TICKS
    let dirty = this.revision !== w.city.grid.revision
    this.revision = w.city.grid.revision
    for (let i = 0; i < this.loss.length; i++) {
      const fraction = w.structures.detachedFraction(w.catalog[i].id)
      if (fraction === this.loss[i]) continue
      this.loss[i] = fraction
      dirty = true
    }
    if (!dirty) return
    const c = this.blocks
    c.clearRect(-HALF, -HALF, SIDE, SIDE)
    c.save()
    c.scale(this.scale, this.scale)
    relief(c, w, this.loss)
    c.restore()
  }

  // Pin an offshore contact on its bearing from the titan, not from the map
  // centre. The glyph still turns with the real flight or projectile heading.
  private locate(x: number, z: number): void {
    x *= this.scale
    z *= this.scale
    if (Math.abs(x) > EDGE || Math.abs(z) > EDGE) {
      const dx = x - this.px,
        dz = z - this.pz
      const t = Math.min(
        dx ? (Math.sign(dx) * EDGE - this.px) / dx : Infinity,
        dz ? (Math.sign(dz) * EDGE - this.pz) / dz : Infinity,
      )
      x = this.px + dx * t
      z = this.pz + dz * t
    }
    this.plot.translate(x, z)
  }

  private contact(u: Unit): void {
    const c = this.plot
    const { kind, mode, position } = u
    const approach = mode === 'dive' || mode === 'launch' || mode === 'pass'
    if (
      kind === 'jet' &&
      !approach &&
      Math.max(Math.abs(position.x), Math.abs(position.z)) * this.scale > EDGE
    )
      return
    c.save()
    this.locate(position.x, position.z)
    if (u.hp <= 0) {
      if (mode === 'fall' && (kind === 'jet' || kind === 'helicopter' || kind === 'bastion')) {
        stroke(c, wreck, INK, 4)
        stroke(c, wreck, '#f3ab78', 2)
      }
    } else if (kind === 'bastion') {
      c.scale(0.76, 0.76)
      stamp(c, wing, FOAM, 5)
      if (mode === 'aim' || mode === 'launch') {
        c.translate(0, 15)
        stamp(c, notch, SIGNAL)
      }
    } else {
      c.rotate(u.yaw)
      const hot = mode === 'aim' || mode === 'strafe' || u.flash > 0
      if (kind === 'jet') {
        if (approach) {
          c.fillStyle = '#ff9973b0'
          c.fillRect(-1, 6, 2, 13)
        }
        stamp(c, jet, approach ? SIGNAL : '#decab5')
      } else if (kind === 'helicopter') stamp(c, rotor, hot ? SIGNAL : '#ffd7ad')
      else if (kind === 'tank') {
        stamp(c, tank, hot ? SIGNAL : '#ff9968')
        c.rotate(u.turret)
        c.fillStyle = hot ? FOAM : '#ff9968'
        c.fillRect(-1, -7, 2, 7)
        if (hot) c.fillRect(-1, -16, 2, 6)
      } else stamp(c, patrol, hot ? SIGNAL : '#f7b899', 2.5)
    }
    c.restore()
  }

  update(w: Slice, dock: DockStatus | null): void {
    const size = this.size(w)
    if (this.plot.canvas.width !== size) this.resize(w, size)
    if (this.lastTick === w.tick) return
    this.lastTick = w.tick
    if (w.tick >= this.groundAt) this.refresh(w)
    const c = this.plot,
      camera = w.frame.camera,
      response = w.response
    this.px = w.player.position.x * this.scale
    this.pz = w.player.position.z * this.scale
    c.clearRect(-HALF, -HALF, SIDE, SIDE)
    c.save()
    c.translate(this.px, this.pz)
    c.rotate(camera.yaw)
    const arc = Math.atan(Math.tan(camera.fovY / 2) * camera.aspect)
    c.beginPath()
    c.moveTo(0, 0)
    c.arc(0, 0, 57, -Math.PI / 2 - arc, -Math.PI / 2 + arc)
    c.closePath()
    c.fillStyle = this.cone
    c.fill()
    c.fillStyle = GLINT
    c.fillRect(-0.85, -45, 1.7, 33)
    c.restore()

    if (dock) crossing(c, dock, this.scale)
    if (response && w.run.phase !== 'roam') {
      for (const u of response.units) this.contact(u)
      for (const relay of response.mission.relays) {
        if (relay.hp <= 0) continue
        c.save()
        this.locate(relay.position.x, relay.position.z)
        if (relay.key === 'repeater') {
          stroke(c, repeater, INK, 6)
          stroke(c, repeater, FOAM, 2.6)
        } else {
          stamp(c, notch, SIGNAL)
          letter(c, relay.key === 'west' ? 'A' : 'B', 0, -8)
        }
        c.restore()
      }
      for (const m of response.rockets.inbound) {
        c.save()
        this.locate(m.position.x, m.position.z)
        c.rotate(Math.atan2(m.heading.x, -m.heading.z))
        c.fillStyle = m.locked ? SIGNAL : '#c9d6cb88'
        c.fillRect(-1.5, 1, 3, 12)
        stamp(c, missile, m.locked ? FOAM : '#acb7b6')
        c.restore()
      }
    }
    if (w.rival && w.rival.player.hp > 0) {
      const other = w.rival.player
      c.save()
      this.locate(other.position.x, other.position.z)
      c.rotate(other.yaw)
      c.scale(1.15, 1.15)
      stamp(c, titan, SIGNAL, 4)
      c.restore()
    }
    c.save()
    c.translate(this.px, this.pz)
    c.rotate(w.player.yaw)
    stroke(c, titan, INK, 6)
    stroke(c, titan, FOAM, 2.5)
    c.fillStyle = GLINT
    c.fill(titan)
    c.restore()
  }
}
