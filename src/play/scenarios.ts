import type { Response } from '../army/response'
import { DEG, angleDelta, forward, madd, set, smoothstep, v3 } from '../core/math'
import { createCamera } from '../core/scene'
import type { CameraFrame } from '../core/scene'
import { Action, BAY, PLAYER_ID, RayHit, STEP, STOREY } from '../core/world'
import type { BuildingSpec, InputFrame, World } from '../core/world'
import { pierRow } from '../sim/support'
import { SKULL_HEIGHT, SHOULDER } from './camera'

// Test fixtures supply the approach, not the outcome. Separate bay, bearing
// and projectile simulations decide which sectors are still there at impact.
const passes = {
  lido: { x: 170, z: 150, towerX: 141, towerZ: 53 },
  sable: { x: -44, z: 102, towerX: -101, towerZ: -4 },
  crown: { x: 43, z: 150, towerX: 82, towerZ: -2 },
}

export function replaySetup(w: Pick<World, 'options' | 'aim' | 'player'>): void {
  const { scene, district } = w.options
  if (scene === 'peak' || scene === 'surge') {
    const { x, z, towerX, towerZ } = passes[district]
    set(w.player.position, x, 0, z)
    const dx = towerX - x,
      dz = towerZ - z
    const depth = Math.sqrt(dx * dx + dz * dz - SHOULDER * SHOULDER)
    w.aim.yaw = w.player.yaw = Math.atan2(dx, -dz) - Math.atan2(SHOULDER, depth)
    w.aim.pitch = Math.atan2(SKULL_HEIGHT - 27, depth)
  } else if (scene === 'carrier') {
    set(w.player.position, 64, -9, 68)
    w.aim.yaw = w.player.yaw = 171 * DEG
    w.aim.pitch = 20 * DEG
  } else if (scene === 'stomp') w.aim.pitch = 55 * DEG
  else if (scene === 'jet') {
    // Follow the last part of the cross-quay arc, not the empty sky from
    // which it came. The aircraft should not pass behind the titan on impact.
    w.aim.pitch = 23.8 * DEG
    w.aim.yaw = w.player.yaw = -39 * DEG
  } else if (scene === 'moves') w.aim.pitch = 23.8 * DEG
}

export function stageAttack(w: World, response: Response): void {
  const { scene, district } = w.options
  if (scene === 'carrier') {
    // The broadside control isolates a hit to one drive and a hull strike.
    // The exact time, orientation, materials and extent of impact are free.
    if (w.tick === 1) {
      const ship = response.deploy('bastion', v3(68, 44, 177), 0)
      ship.mode = 'broadside'
      ship.flap = 0.61
      ship.throttle = 0.78
    }
    if (w.tick === 27 || w.tick === 72) {
      const engine = w.tick === 27
      const ship = response.units.find((u) => u.kind === 'bastion')!
      const p = ship.position
      const spot = engine ? v3(p.x + 26.48, p.y, p.z + 4) : v3(p.x, p.y + 3, p.z - 8)
      w.damage.enqueue({
        kind: 'beam',
        source: PLAYER_ID,
        from: spot,
        radius: 6,
        falloff: 'flat',
        amount: engine ? 425 : ship.maxHp,
        impulse: 190,
        groundCoupling: 0,
      })
      w.effects.burst('beamHit', spot, 1.7)
    }
    return
  }
  if (scene === 'jet') {
    if (w.tick !== 1) return
    // Reproducible failure above the quay. Hit the loaded aircraft, not
    // the ground. Neither the impact point nor the crash time is supplied.
    const { x, z } = w.player.position
    const jet = response.deploy('jet', v3(x + 156, 39, z - 74), -Math.PI / 2)
    jet.mode = 'pass'
    jet.throttle = 1
    set(jet.velocity, -108, -4, 0)
    w.damage.enqueue({
      source: PLAYER_ID,
      kind: 'beam',
      from: jet.position,
      radius: 3.4,
      amount: 130,
      impulse: 34,
      direction: v3(-0.22, -1, -0.18),
    })
    w.effects.burst('sparks', jet.position, 1.5)
    w.effects.flash(jet.position, 0xff9220, 13, 12, 0.18)
    w.effects.sound('jet', jet.position)
    return
  }

  const { x, z, towerX, towerZ } = passes[district]
  if (w.tick === 39) {
    const tower = w.structures.buildings.find((b) => b.x === towerX && b.z === towerZ)!
    undermine(w, tower, 1)
  }
  if (w.tick === 155 || w.tick === 335) {
    const side = w.tick === 155 ? 1 : -1
    response.wings.approach(v3(x + side * 6, 76, z - 384), Math.PI)
  }
}

// A stationary observation point for comparing the silhouette against the street.
// Look a little east of north to show both the wound and the near facade.
export function observationCamera(world: World, camera: CameraFrame): void {
  if (world.options.scene === 'span') {
    const span = causeway(world)
    const above = world.options.vantage === 'overhead'
    const street = world.options.vantage === 'street'
    camera.yaw = world.aim.yaw = span.yaw + (street ? 47 : 19) * DEG
    camera.pitch = world.aim.pitch = (above ? 83 : street ? 10 : 32) * DEG
    set(camera.focus, span.x, span.baseY + STOREY - 1, span.z)
    const axis = forward(camera.yaw, camera.pitch)
    madd(camera.focus, axis, street ? -43 : above ? -71 : -61, camera.eye)
    madd(camera.focus, axis, -32, camera.focus)
    camera.cutawayRadius = 0
    return
  }
  const [tower, neighbor] = world.structures.buildings
  const height = tower.floors * STOREY
  const center = set(
    world.aim.target,
    neighbor ? (tower.x + neighbor.x) * 0.5 : tower.x,
    tower.baseY + height * 0.46,
    tower.z,
  )
  camera.yaw = world.aim.yaw = (neighbor ? 9 : 26) * DEG
  camera.pitch = world.aim.pitch = 21 * DEG
  const axis = forward(camera.yaw, camera.pitch)
  const distance = Math.max(height * 1.46, BAY * Math.max(tower.baysX, tower.baysZ) * 2.1)
  madd(center, axis, -distance, camera.eye)
  // End the foreground cut well before the nearest occupied bay.
  madd(center, axis, -BAY * tower.baysZ, camera.focus)
  camera.cutawayRadius = 30
}

// A separate witness camera lets the same input stream be examined from the
// side or from the pavement. The player, pick and emitter never use this view.
function streetBearing(w: World, c: CameraFrame, distance: number, subject: number): number {
  // A low witness cannot use the player's shoulder cut: it would remove
  // windscreens while leaving wheels visible on the street. Choose a real
  // line of sight once, before the first strike, and leave the tripod there.
  const origin = v3(),
    direction = v3(),
    hit = new RayHit()
  const ray = { origin, direction, range: 0, ignore: PLAYER_ID }
  let best = -Infinity,
    bearing = c.yaw
  const span = distance * Math.cos(c.pitch)
  for (let i = -12; i <= 24; i++) {
    const yaw = c.yaw + i * 4 * DEG
    const cos = Math.cos(yaw),
      sin = Math.sin(yaw)
    set(origin, c.focus.x - sin * span, 3.5, c.focus.z + cos * span)
    const h = w.terrain.height(origin.x, origin.z)
    if (h > 3 || w.structures.supportHeight(origin.x, origin.z, Infinity) > origin.y) continue
    let score = -Math.abs(i) * 0.07 - (w.terrain.water(origin.x, origin.z) > h ? 1 : 0)
    for (let lane = -1; lane <= 1; lane++) {
      for (let row = 0; row <= 2; row++) {
        const x = c.focus.x + cos * lane * 13 - origin.x
        const z = c.focus.z + sin * lane * 13 - origin.z
        const y = (row === 0 ? 2 : c.focus.y * row) - origin.y
        ray.range = Math.hypot(x, y, z)
        set(direction, x / ray.range, y / ray.range, z / ray.range)
        if (!w.raycast(ray, hit) || hit.id === subject || hit.distance > ray.range - 16)
          score += row === 0 ? 2 : 1
      }
    }
    if (score > best) {
      best = score
      bearing = yaw
    }
  }
  return bearing
}

export function replayView(world: World, main: CameraFrame): CameraFrame {
  const { scene, vantage = 'chase' } = world.options
  if (
    vantage === 'chase' ||
    scene === 'slice' ||
    scene === 'view' ||
    scene === 'play' ||
    scene === 'span'
  )
    return main
  const c = createCamera(main.aspect)
  const { x, y, z } = world.player.position
  const mark = passes[world.options.district]
  const tower =
    scene === 'peak' || scene === 'surge'
      ? world.structures.buildings.find((b) => b.x === mark.towerX && b.z === mark.towerZ)!
      : world.structures.buildings[0]
  if (vantage === 'profile') {
    set(c.focus, x, y + 32, z - 17)
    c.yaw = -Math.PI / 2
    c.pitch = 3 * DEG
    c.cutawayRadius = 51
    const axis = forward(c.yaw, c.pitch)
    madd(c.focus, axis, -88, c.eye)
    // Include street props, moving shards and ground contacts on the near
    // side of the feet in the profile witness.
    madd(c.focus, axis, -20, c.focus)
  } else {
    const building = scene === 'tower' || scene === 'beam' || scene === 'peak' || scene === 'surge'
    const height = building ? tower.floors * STOREY : 70
    const west = scene === 'tower' ? 21 : 0
    const px = building ? tower.x - west : scene === 'carrier' ? 68 : x
    const pz = building ? tower.z : scene === 'carrier' ? 177 : z - (scene === 'jet' ? 74 : 14)
    const above = vantage === 'overhead'
    set(c.focus, px, above ? 0 : 0.4 * height, pz)
    c.yaw = (above ? 0 : -28) * DEG
    const distance = Math.max(78, height * (above ? 1.9 : 1.28))
    c.pitch = above ? 85 * DEG : -Math.asin((c.focus.y - 3.5) / distance)
    if (!above) c.yaw = streetBearing(world, c, distance, building ? tower.id : PLAYER_ID)
    const axis = forward(c.yaw, c.pitch)
    madd(c.focus, axis, -distance, c.eye)
    if (above) madd(c.focus, axis, -height - 6, c.focus)
    c.cutawayRadius = above ? 46 : 0
  }
  return c
}

// One line charge under the outer bays. No force on the neighbour or the
// upper storeys; the remaining load paths decide how the tower moves.
function undermine(world: World, tower: BuildingSpec, side = -1): void {
  const along = side * BAY * (tower.baysX - 3) * 0.5
  const c = Math.cos(tower.yaw),
    s = Math.sin(tower.yaw)
  const x = tower.x + along * c,
    z = tower.z + along * s
  const y = tower.baseY + STOREY * 1.5
  const span = (tower.baysZ - 1) * BAY * 0.5
  const from = v3(x - span * s, y, z + span * c)
  world.damage.enqueue({
    kind: 'blast',
    source: PLAYER_ID,
    from,
    to: v3(x + span * s, y, z - span * c),
    radius: BAY * 1.75,
    amount: 340,
    impulse: 95,
  })
  world.effects.burst('blast', from, 2)
  world.effects.flash(from, 0xffca78, 38, 12, 0.18)
  world.effects.sound('blast', from)
  world.effects.shake(from, 2)
}

const PRESS = Math.round(0.2 / STEP)
const RELEASE = Math.round(4.15 / STEP)

function cut(world: World, tower: BuildingSpec, out: InputFrame): void {
  if (world.tick === RELEASE) out.released = Action.Power
  if (world.tick < PRESS || world.tick >= RELEASE) return
  if (world.tick === PRESS) out.pressed = Action.Power
  out.held = Action.Power

  // Pan onto the west column during ignition, traverse one storey line at
  // mid-height, then dwell on the east edge. Solve the *parallel* shoulder
  // offset: dot(target - pivot, right(yaw)) = SHOULDER. The axial boom cancels.
  const t = world.time
  const width = (tower.baysX - 1) * BAY
  const offset = width * (smoothstep(1.08, 3.96, t) - 0.5 * smoothstep(0.2, 0.92, t))
  const pivot = world.player.position
  const dx = tower.x + offset - pivot.x
  const dz = tower.z - pivot.z
  // The replay starts level with the tower's footing. Don't steer the input
  // in response to a settling stance, material flying by or a moving wall.
  const dy = SKULL_HEIGHT - (tower.floors / 2 - 1) * STOREY
  const depth = Math.sqrt(dx * dx + dz * dz - SHOULDER * SHOULDER)
  const yaw = Math.atan2(dx, -dz) - Math.atan2(SHOULDER, depth)
  out.lookYaw = angleDelta(world.aim.yaw, yaw)
  out.lookPitch = Math.atan2(dy, depth) - world.aim.pitch
}

// One controller trace doubles as the motion contact sheet. Casting and
// reacting to a shoulder strike follow the exact same code as live play.
const choreography: readonly [number, Action][] = [
  [15, Action.Combo],
  [60, Action.Combo],
  [105, Action.Combo],
  [180, Action.Smash],
  [290, Action.Stomp],
  [400, Action.Tail],
  [510, Action.Roar],
]
function moves(w: World, out: InputFrame): void {
  for (const [tick, action] of choreography) {
    if (tick === w.tick) out.pressed = out.held = action
    if (tick + 1 === w.tick) out.released = action
  }
  if (w.tick === 635) out.pressed = Action.Power
  if (w.tick >= 635 && w.tick < 879) out.held = Action.Power
  if (w.tick === 879) out.released = Action.Power
  if (w.tick === 932) {
    const p = w.player.position
    const at = v3(p.x + 7, p.y + 37, p.z)
    w.damage.enqueue({
      kind: 'blast',
      source: w.allocateId(),
      from: at,
      radius: 14,
      amount: 45,
      impulse: 95,
    })
    w.effects.burst('blast', at, 0.75)
  }
}

// Same charges, setting, jets and lens as peak, but the player fights from
// underneath the falling roof. This replay supplies only controller input.
// The camera and simulation still use the real ground and pressure contacts.
function surge(w: World, out: InputFrame): void {
  const tick = w.tick
  if (tick >= 122 && tick < 426) {
    if (tick === 122) out.pressed = Action.Power
    out.held = Action.Power
    const side = w.options.district === 'sable' ? 1 : -1
    const arc = smoothstep(122, 198, tick) * -0.27 + smoothstep(194, 426, tick) * 1.21
    const previous = smoothstep(122, 198, tick - 1) * -0.27 + smoothstep(194, 426, tick - 1) * 1.21
    out.lookYaw = side * (arc - previous)
    out.lookPitch = (25 + 5 * Math.sin(w.time * 1.6)) * DEG - w.aim.pitch
  } else if (tick === 426) out.released = Action.Power
  else if (tick >= 440 && tick < 627) {
    if (tick === 440) out.pressed = Action.Sprint
    out.held = Action.Sprint
    out.moveForward = 1
    out.lookPitch = (smoothstep(440, 600, tick) - smoothstep(440, 600, tick - 1)) * 19 * DEG
  } else if (tick === 627) out.released = Action.Sprint
  else if (tick === 639) out.pressed = out.held = Action.Stomp
  else if (tick === 640) out.released = Action.Stomp
  else if (tick === 781) out.pressed = out.held = Action.Tail
  else if (tick === 782) out.released = Action.Tail
}

function causeway(w: World): BuildingSpec {
  return w.structures.buildings.find((b) => b.style === 'bridge' && b.baseY < 0)!
}

// A submerged cut takes one bent, leaving the road and both approaches
// untouched. Nothing cues the failure, rotation or water entry of the deck.
function severBent(w: World): void {
  const span = causeway(w)
  const n = span.baysX
  let ix = Math.floor(n / 2)
  while (!pierRow(ix, n)) ix++
  const along = BAY * (ix + 0.5 - n / 2)
  const width = (BAY * (span.baysZ - 1)) / 2
  const c = Math.cos(span.yaw),
    s = Math.sin(span.yaw)
  const x = span.x + c * along,
    z = span.z + s * along
  w.damage.enqueue({
    kind: 'kinetic',
    source: PLAYER_ID,
    radius: 1.1,
    amount: 215,
    falloff: 'flat',
    from: v3(x + s * width, -5, z - c * width),
    to: v3(x - s * width, -5, z + c * width),
  })
}

export function sampleScenario(world: World, input: InputFrame, out: InputFrame): void {
  const scene = world.options.scene
  if (scene === 'slice' || scene === 'play') {
    Object.assign(out, input)
    return
  }
  out.moveForward = out.moveRight = out.lookPitch = out.lookYaw = 0
  out.held = out.pressed = out.released = 0
  if (scene === 'span') {
    if (world.tick === 60) severBent(world)
    return
  }
  if (scene === 'moves') return moves(world, out)
  if (scene === 'surge') return surge(world, out)
  if (scene === 'stomp') {
    if (world.tick === 24) out.held = out.pressed = Action.Stomp
    if (world.tick === 25) out.released = Action.Stomp
    // Preserve the first 8 s for A/B comparison. Leave the crater by the
    // boulevard, then turn back. A street/overhead tripod stays at the site.
    const n = world.tick
    if (n >= 480 && n < 737) {
      out.held = Action.Sprint
      if (n === 480) out.pressed = Action.Sprint
      out.moveForward = 1
    } else if (n === 737) out.released = Action.Sprint
    if (n > 737 && n <= 854) {
      const turn = smoothstep(737, 854, n) - smoothstep(737, 854, n - 1)
      out.lookYaw = turn * 166 * DEG
      out.lookPitch = turn * -14 * DEG
    }
  }
  if (scene === 'stride') {
    // Acceleration, two full-speed contacts and a three-second held shot.
    const tick = world.tick
    if (tick >= 12 && tick < 210) {
      out.moveForward = 1
      out.held = Action.Sprint
      if (tick === 12) out.pressed = Action.Sprint
    } else if (tick >= 210 && tick < 390) {
      if (tick === 210) {
        out.released = Action.Sprint
        out.pressed = Action.Power
      }
      out.held = Action.Power
    } else if (tick === 390) out.released = Action.Power
  }
  if (scene === 'beam') cut(world, world.structures.buildings[0], out)
  if (scene === 'tower' && world.tick === Math.round(0.65 / STEP)) {
    undermine(world, world.structures.buildings[0])
  }
}
