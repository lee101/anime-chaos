import { STEP } from '../core/world'
import { takes, type Take } from './clips'
import {
  expressions,
  faceGroups,
  marksFor,
  measures,
  motionGroups,
  motions,
  type Peak,
} from './library'
import { portrait, view, type Shot } from './view'

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const button = (id: string) => byId<HTMLButtonElement>(id)
const stage = byId('stage')
const canvas = byId<HTMLCanvasElement>('model')
const status = byId('status')
const library = byId('library')
const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('nav button'))
const seek = byId<HTMLInputElement>('seek')
const clock = byId('time')
const speed = byId<HTMLSelectElement>('speed')
const range = byId<HTMLSelectElement>('range')
const trace = document.querySelector<SVGSVGElement>('#trace')!
const light = byId<HTMLSelectElement>('light')
const play = button('play')
const jump = button('jump')
const pin = byId('pin')

function message(text: string) {
  status.hidden = !text
  status.textContent = text
}
function disable(value: boolean) {
  for (const el of document.querySelectorAll<
    HTMLInputElement | HTMLSelectElement | HTMLButtonElement
  >('input,select,button')) {
    el.disabled = value
  }
}

async function start() {
  disable(true)
  const studio = await view(canvas)
  const prefersStill = matchMedia('(prefers-reduced-motion: reduce)').matches
  let take: Take
  let activePeak: Peak | undefined
  let expression = 'auto'
  let playing = false
  let mark: number | undefined
  let progress = 0
  let frame = 0
  let mode = ''
  let pivot: 'peak' | 'portrait' | 'full' = 'full'
  const rows = new Map<string, HTMLButtonElement>()

  function updateSelection() {
    const key =
      mode === 'motion'
        ? take?.name
        : mode === 'face'
          ? expression
          : activePeak?.scoped === (range.value === 'one')
            ? activePeak?.id
            : undefined
    for (const [id, row] of rows) row.setAttribute('aria-pressed', String(key === id))
  }
  function item(id: string, name: string, value: string, click: () => void) {
    const row = document.createElement('button')
    row.type = 'button'
    row.textContent = name
    const detail = document.createElement('small')
    detail.textContent = value
    row.append(detail)
    row.onclick = click
    rows.set(id, row)
    library.append(row)
    return row
  }
  function note(text: string, tag = 'p') {
    const p = document.createElement(tag)
    p.textContent = text
    library.append(p)
  }
  function browse(tab: string) {
    mode = tab
    for (const el of tabs) el.setAttribute('aria-pressed', String(el.dataset.mode === tab))
    byId('scope').hidden = tab !== 'peaks' || !studio.reviewed
    library.replaceChildren()
    rows.clear()
    if (tab === 'motion') {
      for (const [group, ids] of Object.entries(motionGroups)) {
        note(group, 'h2')
        for (const name of ids) {
          const clip = takes.find((t) => t.name === name)!
          item(name, motions[name], (clip.length * STEP).toFixed(2) + ' s', () =>
            choose(clip, 0, true),
          )
        }
      }
    } else if (tab === 'peaks') {
      if (!studio.reviewed) {
        note(
          'The VRM has changed. Repeat the motion audit and review its peaks before using these marks.',
        )
        return
      }
      const scoped = range.value === 'one'
      const peaks = marksFor(scoped ? take.name : undefined)
      note(
        scoped
          ? 'Extreme frames of the current move. The curve shows relative values over time.'
          : 'Extremes across 3,060 frames. Measurements use avatar scale and local joint rotations.',
      )
      for (const [group, entries] of Object.entries(measures)) {
        note(group, 'h2')
        for (const [id] of entries) {
          const peak = peaks.find((p) => p.id === id)!
          if (
            scoped &&
            ((id === 'kneel-error-mm' && take.name !== 'defeat') ||
              (id === 'heel-drift-mm' && !Number.parseFloat(peak.value)))
          )
            continue
          const row = item(id, peak.label, peak.value, () =>
            choose(
              takes.find((t) => t.name === peak.clip)!,
              peak.tick,
              false,
              peak,
            ),
          )
          row.title = [motions[peak.clip], 'frame ' + peak.tick, peak.joint]
            .filter(Boolean)
            .join(' · ')
        }
      }
    } else {
      for (const [group, ids] of Object.entries(faceGroups)) {
        note(group, 'h2')
        for (const id of ids) {
          if (id !== 'auto' && id !== 'neutral' && !studio.expressions.includes(id)) continue
          item(id, expressions[id], id === 'auto' || id === 'neutral' ? '' : id, () => face(id))
        }
      }
    }
    updateSelection()
    library.scrollTop = 0
    library.querySelector('button[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }

  function focus(shot: Shot, angles?: string | null) {
    setOrbit(false)
    pivot = shot === portrait ? 'portrait' : shot === activePeak?.shot ? 'peak' : 'full'
    studio.aim(shot, angles)
  }
  function at(tick: number) {
    frame = tick
    seek.value = String(tick)
    seek.style.setProperty('--progress', (100 * tick) / take.length + '%')
    clock.textContent = String(tick).padStart(3, '0') + ' / ' + String(take.length).padStart(3, '0')
    studio.pose(tick, expression === 'auto' ? undefined : expression)
  }
  function setPlay(on: boolean) {
    playing = on
    play.dataset.playing = String(playing)
    play.title = on ? 'Pause' : 'Play'
    play.setAttribute('aria-label', play.title)
  }
  function scrub(tick: number) {
    setPlay(false)
    progress = Math.max(0, Math.min(take.length, tick))
    at(progress)
  }
  function face(id: string) {
    expression = id
    studio.pose(frame, id === 'auto' ? undefined : id)
    focus(portrait)
    updateSelection()
  }
  function choose(clip: Take, tick: number, run: boolean, peak?: Peak) {
    expression = 'auto'
    take = clip
    activePeak = peak
    range.options[1].textContent = motions[clip.name]
    trace.toggleAttribute('hidden', !peak)
    byId('measure').textContent = peak ? peak.label + ' · ' + peak.value : ''
    if (peak) {
      const points = Array.from(
        peak.trace,
        (v, i) => ((100 * i) / take.length).toFixed(3) + ',' + (35 - parseInt(v, 36)),
      )
      trace.querySelector('polyline')!.setAttribute('points', points.join(' '))
    }
    const contact = studio.rehearse(take)
    mark = peak?.tick ?? contact
    jump.hidden = pin.hidden = mark === undefined
    jump.textContent = peak ? 'Peak' : 'Impact'
    if (mark !== undefined) {
      jump.title = 'Jump to ' + (peak ? peak.label : 'impact') + ' at frame ' + mark
      jump.setAttribute('aria-label', jump.title)
      const f = mark / take.length
      pin.style.left = 'calc(' + f * 100 + '% + ' + (6.5 - 13 * f) + 'px)'
    }
    byId('now').textContent = motions[clip.name]
    seek.max = String(take.length)
    scrub(tick)
    focus(peak?.shot ?? { yaw: clip.signature ? -19 : clip.move === 'right' ? -38 : 28 })
    setPlay(run)
    updateSelection()
  }
  function setOrbit(value: boolean) {
    studio.rotate(value)
    button('orbit').setAttribute('aria-pressed', String(value))
  }
  function toggle(id: string) {
    const el = button(id)
    const on = el.getAttribute('aria-pressed') !== 'true'
    el.setAttribute('aria-pressed', String(on))
    return on
  }
  for (const tab of tabs) tab.onclick = () => browse(tab.dataset.mode!)
  range.onchange = () => browse('peaks')
  button('front').onclick = () => focus({ yaw: 0 })
  button('side').onclick = () => focus({ yaw: 90 })
  button('back').onclick = () => focus({ yaw: 180 })
  button('portrait').onclick = () => focus(portrait)
  button('orbit').onclick = () => studio.rotate(toggle('orbit'))
  button('bones').onclick = () => studio.skeleton(toggle('bones'))
  button('capture').onclick = () =>
    studio.save(take.name + '-' + frame + (expression === 'auto' ? '' : '-' + expression))
  let timeout = 0
  button('share').onclick = async () => {
    // Share just the reviewed pose and lens, not arbitrary query strings,
    // tokens, fragments or the current contents of the clipboard.
    const url = new URL(location.href)
    url.username = url.password = url.search = url.hash = ''
    const params = url.searchParams
    if (activePeak) params.set('peak', activePeak.id)
    if (!activePeak || activePeak.scoped) params.set('clip', take.name)
    params.set('frame', String(frame))
    if (expression !== 'auto') params.set('face', expression)
    if (light.value !== 'studio') params.set('light', light.value)
    if (button('bones').getAttribute('aria-pressed') === 'true') params.set('bones', '1')
    params.set('view', pivot)
    params.set('camera', studio.angles())
    history.replaceState(null, '', url)
    const notice = byId('notice')
    try {
      await navigator.clipboard.writeText(url.href)
      notice.textContent = 'Pose link copied'
    } catch {
      notice.textContent = 'Copy the link in the address bar'
    }
    window.clearTimeout(timeout)
    timeout = window.setTimeout(() => (notice.textContent = ''), 3000)
  }
  button('prev').onclick = () => scrub(frame === 0 ? take.length : frame - 1)
  button('next').onclick = () => scrub(frame === take.length ? 0 : frame + 1)
  jump.onclick = () => {
    if (mark !== undefined) scrub(mark)
    if (activePeak) focus(activePeak.shot)
  }
  function relight() {
    stage.dataset.light = light.value
    studio.style(light.value)
  }
  light.onchange = relight
  play.onclick = () => setPlay(!playing)
  seek.oninput = () => scrub(seek.valueAsNumber)
  canvas.addEventListener('pointerdown', () => setOrbit(false))
  canvas.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (['KeyA', 'KeyD', 'KeyW', 'KeyS'].includes(e.code)) setOrbit(false)
    switch (e.code) {
      case 'Space':
        setPlay(!playing)
        break
      case 'ArrowRight':
        button('next').click()
        break
      case 'ArrowLeft':
        button('prev').click()
        break
      case 'KeyA':
        studio.turn(-15, 0)
        break
      case 'KeyD':
        studio.turn(15, 0)
        break
      case 'KeyW':
        studio.turn(0, -8)
        break
      case 'KeyS':
        studio.turn(0, 8)
        break
      default:
        return
    }
    e.preventDefault()
  })

  let last = performance.now()
  function draw(t: number) {
    const dt = Math.min(0.1, Math.max(0, (t - last) / 1000))
    last = t
    if (playing) {
      progress = (progress + (dt * Number(speed.value)) / STEP) % (take.length + 1)
      const tick = Math.floor(progress)
      if (tick !== frame) at(tick)
    }
    studio.draw(dt)
    requestAnimationFrame(draw)
  }
  const query = new URLSearchParams(location.search)
  const local = takes.find((t) => t.name === query.get('clip'))
  const peak = studio.reviewed
    ? marksFor(local?.name).find((p) => p.id === query.get('peak'))
    : undefined
  if (peak?.scoped) range.value = 'one'
  const clip =
    takes.find((t) => t.name === (peak?.clip ?? query.get('clip'))) ??
    takes.find((t) => t.name === 'intro-vesper')!
  const requested = Number(query.get('frame'))
  const tick = query.has('frame') && Number.isInteger(requested) ? requested : (peak?.tick ?? 0)
  const startFace = query.get('face')
  choose(clip, tick, !peak && !prefersStill && !query.has('frame'), peak)
  if (startFace && (startFace === 'neutral' || studio.expressions.includes(startFace))) {
    face(startFace)
    browse('face')
  } else browse(peak ? 'peaks' : 'motion')
  const target = query.get('view')
  if (target === 'portrait') focus(portrait, query.get('camera'))
  if (target === 'peak' && peak) focus(peak.shot, query.get('camera'))
  if (target === 'full') focus({ yaw: 0 }, query.get('camera'))
  const illumination = query.get('light')
  if (illumination && Array.from(light.options).some((option) => option.value === illumination)) {
    light.value = illumination
    relight()
  }
  if (query.get('bones') === '1') studio.skeleton(toggle('bones'))
  studio.draw()
  disable(false)
  message('')
  requestAnimationFrame(draw)
  canvas.addEventListener('webglcontextlost', () => {
    disable(true)
    message('3D preview interrupted. Reload this page to try again.')
  })
}
start().catch((error) => {
  console.error(error)
  message(
    'Preview unavailable. Check WebGL 2 and the local Aster VRM. You can still download the model.',
  )
})
