import { loadRig, type Rig } from './core/rig'
import { DEFAULT_SCENE, isDuel } from './core/world'
import type { Scene, SceneOptions, Titan } from './core/world'
import type { Renderer } from './gpu/renderer'
import { AudioEngine } from './play/audio'
import { Career, ranks } from './play/career'
import { Controls } from './play/input'
import { Navigation } from './play/navigation'
import { Touch } from './play/touch'
import type { Session } from './play/session'
import type { Showcase } from './play/showcase'
import { Debrief } from './ui/debrief'
import { coasts, flagship, lights, modes, opponent, roster, titans } from './ui/display'
import type { Decision, Device, Intent, Selection } from './ui/display'
import { Hud } from './ui/hud'
import { masthead } from './ui/masthead'
import { SelectionScreen } from './ui/selection'

const canvas = document.querySelector<HTMLCanvasElement>('#sea')!
const notice = document.querySelector<HTMLElement>('#notice')!
const query = new URLSearchParams(location.search)
const manual = query.get('manual') === '1'
const benchmark = query.get('bench') === '1'
const quality = query.get('quality')
const scenes: Scene[] = [
  'play',
  'slice',
  'view',
  'tower',
  'beam',
  'stride',
  'moves',
  'stomp',
  'jet',
  'carrier',
  'peak',
  'surge',
  'span',
]
const titan = roster.find((t) => t === query.get('titan')) ?? DEFAULT_SCENE.titan
const scene = scenes.find((scene) => scene === query.get('scene')) ?? (benchmark ? 'peak' : 'play')
const mode =
  scene === 'play' && !benchmark
    ? ((['battle', 'sandbox', 'dispatch'] as const).find((m) => m === query.get('mode')) ?? 'rampage')
    : 'rampage'
const district = (['lido', 'sable', 'crown'] as const).find((d) => query.get('district') === d)
const light = (['afternoon', 'sunset', 'night', 'storm'] as const).find(
  (s) => query.get('light') === s,
)
const angles = ['chase', 'profile', 'street', 'overhead'] as const
const seed = Number(query.get('seed') || DEFAULT_SCENE.seed)
const options: SceneOptions = {
  ...DEFAULT_SCENE,
  titan,
  district: district ?? DEFAULT_SCENE.district,
  districtView: query.get('scene') === 'view' && !!district,
  light: light ?? coasts[district ?? DEFAULT_SCENE.district].light,
  scene,
  mode,
  rival: isDuel(mode) ? opponent(titan, query.get('rival')) : undefined,
  seed: Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff ? seed : DEFAULT_SCENE.seed,
  vantage: angles.find((v) => v === query.get('vantage')) ?? 'chase',
}
// A stepped recording can still use real browser input. Automatic replays
// and benchmarks never consult attached controllers or pointer lock.
const interactive =
  !benchmark &&
  (!manual || query.get('input') === '1') &&
  (options.scene === 'slice' || options.scene === 'play')
const direct = benchmark || scenes.includes(query.get('scene') as Scene)
const campaign = interactive || (!direct && options.scene === 'play')
const node = (id: string) => document.getElementById(id)!
const title = node('selection'),
  results = node('debrief'),
  overlay = node('hud'),
  movie = node('replay')
const careerKey = 'kaiju.career.1'
function loadCareer(): Career {
  try {
    return new Career(Number(localStorage.getItem(careerKey)))
  } catch (error) {
    if (!(error instanceof DOMException)) throw error
    return new Career()
  }
}
const career = loadCareer()
function saveCareer(): void {
  window.gameCareer?.(career.code)
  try {
    localStorage.setItem(careerKey, String(career.code))
  } catch (error) {
    if (!(error instanceof DOMException)) throw error
  }
}
const audio = new AudioEngine()
const hud =
  options.scene === 'view' || options.scene === 'tower' || options.scene === 'stride'
    ? null
    : new Hud()
let display: Renderer | undefined
const selection = campaign
  ? new SelectionScreen(title, start, changePreview, toggleSound, career, saveCareer)
  : null
const debrief = campaign ? new Debrief(results, choose) : null
node('banner').innerHTML = masthead
const gameTitle = document.title
let current: SceneOptions = options
// Keep the player's choice across rematches and city changes in this tab.
let adaptive = !manual && (benchmark ? quality === 'auto' : scene === 'play' && quality !== 'native')
let active: Session | null = null
let showcase: Showcase | undefined
let state: 'selection' | 'loading' | 'run' | 'dialog' | 'replay' | 'error' = 'loading'
let returnTo: 'run' | 'dialog' | 'result' = 'run'
let earned = ''
let best: number | undefined
let device: Device = 'mouse'
let lastPhase: 'playing' | 'roam' = 'playing'
let muted = false
let locked = false
let pauseOnReady = false
let soundHint = 0
let frameRequest = 0
const nav = campaign
  ? new Navigation(intent, deviceChanged, () =>
      state === 'replay' ? 'replay' : state === 'run' && !active?.decided ? 'play' : 'menu',
    )
  : null
const touch = interactive
  ? new Touch(canvas, intent, () => {
      hud?.device(device)
      if (state === 'replay') reelLabels()
    })
  : null
const controls = nav ? new Controls(canvas, nav, import.meta.env.PROD && !manual, touch) : null
controls?.enable(false)

function deviceChanged(next: Device): void {
  device = next
  if (next === 'pad') touch?.hardware()
  selection?.device(next)
  debrief?.device(next)
  hud?.device(next)
  if (state === 'replay') reelLabels()
}
function intent(value: Intent): void {
  if (state === 'replay') {
    const director = active!.director!
    if (value === 'left' || value === 'right') director.angle(value === 'left' ? -1 : 1)
    else if (value === 'up' || value === 'down') director.tempo(value === 'up' ? 1 : -1)
    else if (value !== 'career') return endReplay()
    reelLabels()
  } else if (state === 'selection') selection!.input(value)
  else if (value === 'replay' && (state === 'dialog' || state === 'run')) beginReplay(state)
  else if (state === 'dialog') debrief!.input(value)
  else if (state === 'loading' && (value === 'pause' || value === 'back')) pause()
  else if (state === 'run') {
    if (active?.decided && (value === 'confirm' || value === 'back' || value === 'pause'))
      finish(true)
    else if (value === 'pause' || value === 'back') pause()
  }
}

function reelLabels(): void {
  const d = active!.director!
  node('replay-title').textContent = d.title
  if (touch?.active) {
    node('replay-angle').textContent = d.shot
    node('replay-speed').textContent = `${d.rate}×`
    node('replay-exit').textContent = 'Close'
    return
  }
  node('replay-angle').textContent = `${device === 'pad' ? 'D-pad' : '← →'}  ${d.shot}`
  node('replay-speed').textContent = `↑ ↓  ${d.rate}×`
  node('replay-exit').textContent = device === 'pad' ? 'A   Close' : 'V   Close'
}

function beginReplay(from: typeof returnTo): void {
  if (!active?.director?.ready) return
  returnTo = from
  state = 'replay'
  if (from === 'run') controls?.replay(true)
  else controls?.enable(false)
  results.hidden = overlay.hidden = node('aftermath').hidden = true
  movie.hidden = false
  canvas.focus({ preventScroll: true })
  active.beginReplay()
  reelLabels()
  node('replay-progress').style.transform = 'scaleX(0)'
}

function endReplay(): void {
  if (state !== 'replay' || !active) return
  active.endReplay()
  movie.hidden = true
  if (returnTo === 'dialog') {
    state = 'dialog'
    results.hidden = false
    debrief!.refocus()
    return
  }
  state = 'run'
  if (returnTo === 'result' || active.decided) return finish(true)
  overlay.hidden = false
  controls?.replay(false)
  canvas.focus({ preventScroll: true })
}
function reelButton(id: string, action: () => void): void {
  const button = node(id)
  button.onclick = action
  button.onpointerup = event => {
    if (event.pointerType === 'touch' && !event.isPrimary &&
      button.contains(document.elementFromPoint(event.clientX, event.clientY))) action()
  }
}
reelButton('replay-exit', endReplay)
reelButton('replay-angle', () => intent('right'))
reelButton('replay-speed', () => {
  const d = active!.director!
  d.tempo(d.rate === 1.5 ? -2 : 1)
  reelLabels()
})

function scoreRecord(score: number): number {
  // A new game still works in a browser which forbids persistent storage.
  const category = current.mode === 'dispatch' ? 'dispatch' : 'vs'
  const pair = current.rival ? `.${category}.${current.rival}` : ''
  const key = `breakwater.best.${current.district}.${current.titan}${pair}`
  try {
    const old = Number(localStorage.getItem(key))
    if (Number.isFinite(old) && old >= score) return old
    localStorage.setItem(key, String(score))
  } catch (error) {
    if (!(error instanceof DOMException)) throw error
  }
  return score
}
function takeCamera(): void {
  if (touch?.active) return
  // A streamed game owns the camera here, but the mouse belongs to its receiver.
  if (window.gameCamera) window.gameCamera(true)
  else if (device === 'mouse') void controls?.capture()
}
function release(): void {
  controls?.enable(false)
  window.gameCamera?.(false)
  locked = false
  if (document.pointerLockElement === canvas) document.exitPointerLock()
  overlay.hidden = true
  node('aftermath').hidden = true
}
function dismiss(): void {
  node('metrics').hidden = true
  results.hidden = movie.hidden = true
  active?.destroy()
  active = null
}
function showTitle(): void {
  state = 'loading'
  release()
  dismiss()
  document.title = gameTitle
  notice.hidden = false
  node('message').textContent = 'Loading city'
  window.breakwater.ready = openTitle()
  void window.breakwater.ready.catch(failure)
}

async function openDisplay(): Promise<Renderer> {
  if (display) return display
  if (!isSecureContext)
    throw new Error('WebGPU requires a secure connection. Open the game on localhost or HTTPS.')
  if (!navigator.gpu)
    throw new Error(
      'WebGPU is unavailable. Use a current desktop browser with hardware acceleration enabled.',
    )

  // Each skin has specialized shaders. Compile the menu roster concurrently
  // with the city instead of making an arrow press wait on the GPU compiler.
  const ids = campaign ? roster : options.rival ? [options.titan, options.rival] : [options.titan]
  const rigs = new Map<Titan, Rig>()
  const [{ Renderer }] = await Promise.all([
    import('./gpu/renderer'),
    Promise.all(ids.map(async (id) => rigs.set(id, await loadRig(id)))),
  ])
  display = await Renderer.create(canvas, rigs, options.titan)
  return display
}

async function openTitle(): Promise<void> {
  const [renderer, { Showcase }] = await Promise.all([openDisplay(), import('./play/showcase')])
  showcase ??= new Showcase(current, renderer)
  resizeCanvas()
  showcase.select(current, career.hide, canvas.width / canvas.height)
  await renderer.flush()
  canvas.setAttribute('aria-label', gameTitle)
  state = 'selection'
  notice.hidden = true
  title.hidden = false
  selection!.show(current)
  selection!.device(device)
}

function changePreview(choice: Selection): void {
  showcase!.select({ ...options, ...choice }, career.hide, canvas.width / canvas.height)
}
function start(choice: Selection): void {
  if (state !== 'selection') return
  current = {
    ...options,
    ...choice,
    rival: isDuel(choice.mode) ? choice.rival : undefined,
    scene: 'play',
    vantage: 'chase',
  }
  takeCamera()
  enter()
}
function pause(): void {
  if (state === 'replay') endReplay()
  if (state === 'loading') {
    pauseOnReady = true
    release()
    return
  }
  if (state !== 'run' || !debrief || !active) return
  if (active.decided) {
    finish(true)
    return
  }
  const { phase } = active.slice.run
  if (phase !== 'playing' && phase !== 'roam') return
  lastPhase = phase
  active.slice.run.phase = 'paused'
  audio.pause(true)
  showDialog('paused')
}
function showDialog(mode: 'paused' | 'victory' | 'defeat'): void {
  const w = active!.slice
  state = 'dialog'
  release()
  results.hidden = false
  const adjustable = !manual && current.scene === 'play'
  debrief!.show(w, mode, !!active!.director?.ready, best, earned, adjustable ? adaptive : undefined)
  debrief!.device(device)
  touch?.dialog()
}
function finish(skip = false): void {
  if (!debrief || !active || state !== 'run' || current.scene !== 'play') return
  const { run: { phase }, dispatch } = active.slice
  if (phase !== 'victory' && phase !== 'defeat') return
  if (best === undefined) {
    best = scoreRecord(active.slice.run.score)
    const rank = career.rank
    if (career.result(current, phase)) {
      earned = `Crown earned  ·  ${career.count} / 6`
      if (career.rank > rank) earned += `  ·  ${ranks[career.rank].hide} unlocked`
      saveCareer()
    }
  }
  if (active.settled || skip) {
    // Stepped analysis captures control their own camera and time. Keep V
    // available in those sessions without hijacking a scripted end frame.
    if (
      !skip &&
      !manual &&
      !dispatch &&
      active.director?.ready &&
      !matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return beginReplay('result')
    showDialog(dispatch ? (dispatch.complete ? 'victory' : 'defeat') : phase)
    return
  }
  const aftermath = node('aftermath')
  if (aftermath.hidden) {
    overlay.hidden = true
    aftermath.textContent = dispatch
      ? `Time's up   /   ${dispatch.count} of 3 filed`
      : phase === 'victory'
        ? `${current.rival ? titans[current.rival].name : flagship} down`
        : `${titans[current.titan].name} fallen`
    aftermath.hidden = false
  }
}
function choose(action: Decision): void {
  if (state !== 'dialog' || !active) return
  if (action === 'replay') return beginReplay('dialog')
  if (action === 'resolution') {
    adaptive = !adaptive
    active.setAdaptive(adaptive)
    debrief!.resolution(adaptive)
    return
  }
  if (action === 'select') {
    showTitle()
    return
  }
  takeCamera()
  if (action === 'restart') {
    enter()
    return
  }
  const w = active.slice
  w.run.phase = action === 'roam' ? 'roam' : lastPhase
  results.hidden = true
  overlay.hidden = false
  audio.pause(false)
  controls!.enable(true)
  active.resume()
  state = 'run'
  canvas.focus({ preventScroll: true })
}

function resizeCanvas(): void {
  const width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio))
  const height = Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio))
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
}
async function load(): Promise<void> {
  const [renderer, { Session }] = await Promise.all([openDisplay(), import('./play/session')])
  const rig = renderer.rigs.get(current.titan)!
  const rivalRig = current.rival ? renderer.rigs.get(current.rival) : undefined
  renderer.select(current.titan, current.rival, current.scene === 'play' ? career.hide : 0)
  resizeCanvas()
  active = new Session(
    canvas,
    rig,
    current,
    renderer,
    audio,
    controls,
    hud,
    manual,
    benchmark,
    adaptive,
    rivalRig,
  )
  await active.advance(0)
  notice.hidden = true
  active.reset()
  controls?.enable(true)
  state = 'run'
  if (controls) {
    canvas.focus({ preventScroll: true })
    if (pauseOnReady || document.hidden || !document.hasFocus()) pause()
  }
}
function enter(): void {
  state = 'loading'
  best = undefined
  earned = ''
  pauseOnReady = false
  dismiss()
  title.hidden = true
  const districtName =
    current.scene === 'view' && !current.districtView ? 'Rift Block' : coasts[current.district].name
  document.title = `${gameTitle} · ${districtName}`
  canvas.setAttribute('aria-label', `${titans[current.titan].name} · ${districtName}`)
  notice.hidden = false
  const card = current.mode === 'dispatch'
    ? modes.dispatch.name
    : current.rival
      ? `${titans[current.titan].name} vs ${titans[current.rival].name}`
      : current.mode === 'sandbox'
        ? modes.sandbox.name
        : lights[current.light]
  node('message').textContent = `${districtName}   /   ${card}`
  window.breakwater.ready = load()
  void window.breakwater.ready.catch(failure)
}
function failure(error: unknown): void {
  state = 'error'
  console.error(error)
  release()
  dismiss()
  display?.destroy()
  title.hidden = true
  notice.hidden = false
  notice.setAttribute('role', 'alert')
  node('message').textContent = error instanceof Error ? error.message : String(error)
  node('retry').hidden = false
  node('retry').onclick = () => location.reload()
}
function frame(now: number): void {
  try {
    if (state !== 'loading') nav?.poll()
    if (state === 'selection') showcase!.draw(now)
    else if (state === 'run') {
      active!.frame(now)
      finish()
    } else if (state === 'replay' && !manual) {
      if (active!.replayFrame(now))
        node('replay-progress').style.transform = `scaleX(${active!.director!.progress})`
      else endReplay()
    }
    if (state === 'error') return
    frameRequest = requestAnimationFrame(frame)
  } catch (error) {
    failure(error)
  }
}

function toggleSound(): void {
  muted = !muted
  audio.mute(muted)
  selection?.sound(muted)
  const hint = node('sound')
  hint.hidden = state === 'selection'
  hint.textContent = muted ? 'Sound off' : 'Sound on'
  window.clearTimeout(soundHint)
  soundHint = window.setTimeout(() => {
    hint.hidden = true
  }, 1500)
}

function unlock(): void {
  window.removeEventListener('pointerdown', unlock, true)
  window.removeEventListener('keydown', unlock, true)
  void audio.unlock().catch((error) => console.warn('Audio device unavailable', error))
}
window.addEventListener('pointerdown', unlock, true)
window.addEventListener('keydown', unlock, true)
window.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.altKey || event.metaKey) return
  if (event.code === 'F3') {
    event.preventDefault()
    if (!event.repeat) active?.toggleMetrics()
  }
  if (event.code === 'KeyM' && !event.repeat) toggleSound()
})
document.addEventListener('pointerlockchange', () => {
  const hadLock = locked
  locked = document.pointerLockElement === canvas
  const capturing = state === 'run' || state === 'replay' || (state === 'loading' && !pauseOnReady)
  if (locked && (touch?.active || !capturing)) document.exitPointerLock()
  if (!locked && hadLock && !touch?.active) pause()
  hud?.prompt()
})
window.addEventListener('blur', pause)
document.addEventListener('visibilitychange', () => {
  active?.reset()
  if (document.hidden) pause()
})
window.addEventListener('resize', () => {
  resizeCanvas()
  active?.resize(canvas.width, canvas.height)
  if (state === 'selection') showcase!.resize(canvas.width / canvas.height)
})
window.addEventListener('pagehide', (event) => {
  if (event.persisted) return
  cancelAnimationFrame(frameRequest)
  // On navigation pagehide may precede blur and visibilitychange. Detach
  // the session before either handler can redraw the just-destroyed replay.
  dismiss()
  controls?.dispose()
  nav?.dispose()
  display?.destroy()
  audio.destroy()
})

declare global {
  interface Window {
    gameCamera?: (playing: boolean) => void
    gameCareer?: (code: number) => void
    breakwater: {
      ready: Promise<void>
      pause(): void
      advance(seconds: number): Promise<void>
      snapshot(): Record<string, unknown>
      recordGpu: Session['recordGpu']
    }
  }
}
window.breakwater = {
  ready: Promise.resolve(),
  pause,
  async advance(seconds) {
    await window.breakwater.ready
    if (!active) throw new Error('Select a titan before advancing')
    if (state === 'run') {
      await active.advance(seconds)
      finish()
    } else if (state === 'replay') {
      if (await active.advanceReplay(seconds))
        node('replay-progress').style.transform = `scaleX(${active.director!.progress})`
      else endReplay()
    }
  },
  snapshot: () => ({
    screen: state,
    device: touch?.active ? 'touch' : device,
    preview: state === 'selection' ? showcase?.snapshot() : undefined,
    career: { crowns: career.count, hide: ranks[career.hide].hide, rank: ranks[career.rank].title },
    ...active?.snapshot(),
  }),
  recordGpu() {
    if (!benchmark || !active) throw new Error('GPU capture requires a running benchmark')
    return active.recordGpu()
  },
}
deviceChanged(device)
if (direct) enter()
else showTitle()
frameRequest = requestAnimationFrame(frame)
