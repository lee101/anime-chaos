import { DEG, clamp, cross, forward, madd, right, screenRay, set, v3 } from '../core/math'
import { BAY, PLAYER_ID, RayHit, STOREY } from '../core/world'
import { Compound } from '../sim/compound'
import type { Bay, StructureGrid } from '../sim/support'
import { coasts } from '../ui/display'
import type { Slice } from './slice'

/** Operates on the actual scene: picking resolves against what is still standing or falling. */
export class Viewer {
  private readonly selection = document.querySelector<HTMLSelectElement>('#structure')!
  private readonly radius = document.querySelector<HTMLInputElement>('#radius')!
  private readonly detached = document.querySelector<HTMLElement>('#detached')!
  private readonly gauge = document.querySelector<HTMLElement>('#bay')!
  private readonly load = this.gauge.children[1]
  private readonly faces = this.gauge.children[2]
  private readonly heat = this.gauge.children[3]
  private delta = 0
  private tool = 'strike'
  private selectionBay?: {
    grid: StructureGrid; cell: Bay; mass: number; fixed: boolean; post: number; capacity: number; panels: number
  }
  private readonly target = v3()
  private readonly hit = new RayHit()
  private readonly direction = v3()
  private readonly across = v3()
  private readonly up = v3()
  private yaw = 0
  private pitch = 0
  private distance = 0
  private zoom = 1
  private pointer = -1
  private x = 0
  private y = 0
  private drag = false
  private pan = false
  private percent = -1

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private slice: Slice,
    replace: (index: number) => Slice,
    private readonly invalidate: () => void,
  ) {
    const catalog = document.querySelector<HTMLSelectElement>('#district-catalog')!
    for (const [id, city] of Object.entries(coasts)) catalog.add(new Option(city.name, id))
    catalog.value = slice.options.districtView ? slice.options.district : 'lab'
    catalog.onchange = () => {
      const url = new URL(location.href)
      if (catalog.value === 'lab') url.searchParams.delete('district')
      else url.searchParams.set('district', catalog.value)
      location.assign(url)
    }
    for (const [index, spec] of slice.catalog.entries()) {
      const kind = spec.style ? `${spec.style} · ` : ''
      const label = `#${spec.id} · ${kind}${spec.floors}F · ${spec.baysX} × ${spec.baysZ} bays`
      this.selection.add(new Option(label, String(index)))
    }
    const load = (reframe: boolean) => {
      this.selectionBay = undefined
      this.gauge.hidden = true
      this.slice = replace(this.selection.selectedIndex)
      if (reframe) this.fit()
      else this.placeCamera()
    }
    this.selection.onchange = () => load(true)
    document.querySelector<HTMLButtonElement>('#restore')!.onclick = () => load(false)
    document.querySelector<HTMLButtonElement>('#fit')!.onclick = () => this.fit()
    const metres = document.querySelector<HTMLOutputElement>('#metres')!
    const labelRadius = () => {
      metres.value = `${this.radius.value} m`
    }
    this.radius.oninput = labelRadius
    labelRadius()
    const radius = document.querySelector<HTMLElement>('#impact-radius')!
    const tip = document.querySelector<HTMLElement>('#lab-tip')!
    for (const radio of document.querySelectorAll<HTMLInputElement>('.lab-tools input')) {
      const choose = () => {
        this.tool = radio.value
        radius.hidden = this.tool !== 'strike'
        tip.hidden = !radius.hidden
        tip.textContent =
          this.tool === 'inspect'
            ? 'Select a bay to watch it carry weight, without damaging it.'
            : this.tool === 'ignite'
              ? 'Ignite a room. Watch the temperature gap between the glass and its rim.'
              : 'Tap one pane to crack it. Tap again to knock it out.'
      }
      if (radio.checked) choose()
      radio.onchange = choose
    }
    canvas.classList.add('inspect')
    canvas.addEventListener('contextmenu', (event) => event.preventDefault())
    canvas.addEventListener('pointerdown', (event) => {
      if (this.pointer !== -1 || (event.button !== 0 && event.button !== 2)) return
      canvas.focus({ preventScroll: true })
      canvas.setPointerCapture(event.pointerId)
      this.pointer = event.pointerId
      this.drag = false
      this.pan = event.button === 2 || event.shiftKey
      this.x = event.clientX
      this.y = event.clientY
    })
    canvas.addEventListener('pointermove', (event) => this.move(event))
    canvas.addEventListener('pointerup', (event) => {
      if (event.pointerId !== this.pointer) return
      this.move(event)
      if (!this.drag && !this.pan) this.contact(event.clientX, event.clientY)
    })
    canvas.addEventListener('lostpointercapture', (event) => {
      if (event.pointerId !== this.pointer) return
      this.pointer = -1
      canvas.classList.remove('dragging')
    })
    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault()
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1
        this.zoom = clamp(this.zoom * Math.exp(event.deltaY * unit * 0.001), 0.05, 6)
        this.placeCamera()
      },
      { passive: false },
    )
    document.querySelector<HTMLElement>('#viewer')!.hidden = false
    this.fit()
  }

  private get building() {
    return this.slice.structures.buildings[0]
  }

  private fit(): void {
    const b = this.building
    set(this.target, b.x, b.baseY + (b.floors * STOREY + STOREY) * 0.5, b.z)
    this.pitch = (b.style === 'bridge' ? 33 : 14) * DEG
    this.yaw = b.yaw + 26 * DEG
    this.zoom = 1
    this.placeCamera()
  }

  placeCamera(): void {
    const b = this.building
    const c = this.slice.camera
    const radius = Math.hypot(b.baysX * BAY, b.baysZ * BAY, (b.floors + 1) * STOREY) * 0.5
    const halfAngle = Math.atan(Math.tan(c.fovY / 2) * Math.min(1, c.aspect))
    this.distance = Math.max(3, (this.zoom * radius * 1.08) / Math.sin(halfAngle))
    const minPitch = Math.asin(clamp((b.baseY + 1.5 - this.target.y) / this.distance, -1, 1))
    c.yaw = this.yaw
    c.pitch = this.pitch = clamp(this.pitch, minPitch, 89 * DEG)
    c.roll = 0
    c.cutawayRadius = 0
    set(c.focus, this.target.x, this.target.y, this.target.z)
    madd(c.focus, forward(c.yaw, c.pitch, this.direction), -this.distance, c.eye)
    this.invalidate()
  }

  private move(event: PointerEvent): void {
    if (event.pointerId !== this.pointer) return
    const dx = event.clientX - this.x
    const dy = event.clientY - this.y
    if (!this.drag) {
      if (dx * dx + dy * dy < 16) return
      this.drag = true
      this.canvas.classList.add('dragging')
    }
    this.x = event.clientX
    this.y = event.clientY
    const height = this.canvas.clientHeight
    if (this.pan) {
      const unit = (2 * this.distance * Math.tan(this.slice.camera.fovY * 0.5)) / height
      right(this.yaw, this.across)
      cross(this.across, forward(this.yaw, this.pitch, this.direction), this.up)
      madd(this.target, this.across, -dx * unit, this.target)
      madd(this.target, this.up, dy * unit, this.target)
      this.target.y = Math.max(this.building.baseY, this.target.y)
    } else {
      this.yaw += (dx * Math.PI) / height
      this.pitch += (dy * Math.PI) / height
    }
    this.placeCamera()
  }

  private contact(x: number, y: number): void {
    const rect = this.canvas.getBoundingClientRect()
    const c = this.slice.camera
    const direction = screenRay(
      (2 * (x - rect.left)) / rect.width - 1,
      1 - (2 * (y - rect.top)) / rect.height,
      c.fovY,
      c.aspect,
      c.yaw + c.shake.y,
      c.pitch + c.shake.x,
      c.roll + c.shake.z,
      this.direction,
    )
    const ray = { origin: c.eye, direction, range: c.far, ignore: PLAYER_ID }
    const hit = this.hit
    this.selectionBay = undefined
    this.gauge.hidden = true
    if (!this.slice.raycast(ray, hit)) return
    if (hit.kind === 'structure') {
      this.slice.structures.nearby(hit.point, 0, (body) => {
        if (body.id !== hit.id || !(body instanceof Compound)) return
        // The grid and address stay with the room as it changes owners.
        const cell = body.grid.cells[hit.part]
        this.selectionBay = { grid: body.grid, cell, mass: -1, fixed: false, post: -1, capacity: -1, panels: -1 }
        this.gauge.children[0].textContent =
          `Floor ${cell.floor + 1} · Bay ${cell.ix + 1}, ${cell.iz + 1}`
        this.gauge.hidden = false
        this.measure()
      })
    }
    if (this.tool === 'ignite' && hit.kind === 'structure') {
      this.slice.damage.enqueue({
        kind: 'thermal', source: PLAYER_ID, from: hit.point, direction, radius: 0.2, amount: 0.5,
      })
    } else if (this.tool === 'tap') this.slice.shoot(hit.point, 0.18, 1.6)
    else if (this.tool === 'strike') this.slice.shoot(hit.point, this.radius.valueAsNumber, 300)
  }

  private measure(): void {
    const previous = this.selectionBay!
    const { grid, cell } = previous
    const mass = cell.mass
    const fixed = cell.owner === grid.spec.id
    const post = Math.round(grid.postReaction(cell))
    const capacity = Math.round(cell.capacity)
    if (previous.mass !== mass || previous.fixed !== fixed || previous.post !== post || previous.capacity !== capacity) {
      previous.mass = mass
      previous.fixed = fixed
      previous.post = post
      previous.capacity = capacity
      const state = !mass ? 'Destroyed' : !fixed ? 'Detached' : post ? `Post ${post} / ${capacity} kN`
        : !cell.slab ? 'Post only' : 'Standing'
      this.load.textContent = `${mass.toFixed(2)} t · ${state}`
    }
    const delta = this.slice.structures.paneDifferential(cell)
    if (delta !== this.delta) {
      this.delta = delta
      this.heat.textContent = delta ? `Glass − rim  ·  ${delta} K` : ''
    }
    const scars = grid.crazing?.[cell.index] ?? 0
    const key = cell.walls | (cell.glass << 4) | ((scars & 15) << 8)
    if (previous.panels === key) return
    previous.panels = key
    let panels = ''
    for (let bits = cell.faces; bits; bits &= bits - 1) {
      const bit = bits & -bits
      const face = bit === 1 ? '−X' : bit === 2 ? '+X' : bit === 4 ? '−Z' : '+Z'
      const status = !(cell.walls & bit)
        ? 'Wall gone'
        : cell.glass & bit
          ? scars & bit ? 'Cracked' : 'Glazed'
          : cell.lostGlass & bit ? 'Pane out' : 'Frame'
      panels += `${panels ? ' · ' : ''}${face} ${status}`
    }
    this.faces.textContent = panels
  }

  present(): void {
    if (this.selectionBay) this.measure()
    const percent = Math.round(100 * this.slice.structures.detachedFraction(this.building.id))
    if (this.percent !== percent) {
      this.percent = percent
      this.detached.textContent = `${percent}% detached`
    }
  }
}
