import { v3 } from '../core/math'
import { PLAYER_ID, RayHit } from '../core/world'
import type { BodyView, InputFrame, PlayerState, Titan, World } from '../core/world'

export interface RivalWorld extends World {
  readonly input: InputFrame
}

// Pilot's weapons and gait refer to their owner as PLAYER_ID. Exchange the two
// tokens only at this boundary. The district, including delayed collapse and
// water work, sees real IDs; the two pilots never share intent or aim results.
export function rivalWorld(w: World, id: number, titan: Titan, player: PlayerState): RivalWorld {
  const swap = (value: number) => (value === PLAYER_ID ? id : value === id ? PLAYER_ID : value)
  const ray = { origin: v3(), direction: v3(), range: 0, ignore: id, ignoreDebris: false }
  const water = w.hydraulics
  let self: BodyView | undefined, opponent: BodyView | undefined
  return {
    options: { ...w.options, titan, rival: w.options.titan },
    player,
    input: {
      moveRight: 0,
      moveForward: 0,
      lookYaw: 0,
      lookPitch: 0,
      held: 0,
      pressed: 0,
      released: 0,
    },
    aim: {
      yaw: player.yaw,
      pitch: 0,
      target: v3(),
      targetFound: true,
      hit: new RayHit(),
      obstructed: false,
    },
    run: { phase: 'playing', score: 0, threat: 0 },
    get tick() {
      return w.tick
    },
    get time() {
      return w.time
    },
    viewport: w.viewport,
    structures: w.structures,
    terrain: w.terrain,
    effects: w.effects,
    draft: w.draft,
    squall: w.squall,
    get spout() {
      return w.spout
    },
    get railway() {
      return w.railway
    },
    allocateId: () => w.allocateId(),
    spawnDebris: (fragment) => w.spawnDebris(fragment),
    damage: {
      enqueue(request, cause) {
        return w.damage.enqueue(
          {
            ...request,
            source: swap(request.source),
            instigator: swap(request.instigator ?? request.source),
          },
          cause,
        )
      },
    },
    hydraulics: water && {
      get active() {
        return water.active
      },
      get high() {
        return water.high
      },
      level: (x, z) => water.level(x, z),
      film: (x, z) => water.film(x, z),
      sample: (x, z, out) => water.sample(x, z, out),
      trace: (ray, out) => water.trace(ray, out),
      exchange: (x, z, jx, jz, work) => water.exchange(x, z, jx, jz, work),
      plunge: (x, z, r, speed, lost, source, instigator) =>
        water.plunge(x, z, r, speed, lost, swap(source), swap(instigator)),
      drawIn: (x, z, strength, source) => water.drawIn(x, z, strength, swap(source)),
    },
    raycast(query, out, group) {
      // A wall penetration ray ignores the wall, not the pilot. Don't replace
      // that exclusion with the shooter's or a bore can pass through cover.
      const ignore = query.ignore
      if (ignore === PLAYER_ID || ignore === id) {
        ray.origin = query.origin
        ray.direction = query.direction
        ray.range = query.range
        ray.ignore = swap(ignore)
        ray.ignoreDebris = !!query.ignoreDebris
        query = ray
      }
      const found = w.raycast(query, out, group)
      if (out.kind === 'player') out.id = swap(out.id)
      return found
    },
    nearby(center, radius, visit, group) {
      if (group === 'wreckage' || group === 'roadside' || group === 'wayside') {
        w.nearby(center, radius, visit, group)
        return
      }
      w.nearby(
        center,
        radius,
        (body) => {
          // Both pilots' pelvis and velocity vectors are live for the run.
          if (body.id === PLAYER_ID) visit((opponent ??= { ...body, id }))
          else if (body.id === id) visit((self ??= { ...body, id: PLAYER_ID }))
          else visit(body)
        },
        group,
      )
    },
  }
}
