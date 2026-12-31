import { railX, southStop } from '../city/freight-line'
import { segmentDistanceSq } from '../core/damage'
import { distanceSq, hash32, length, lerp3, scale, set, sub, v3, type V3 } from '../core/math'
import type { StreetMark } from '../core/reportage'
import { Bone } from '../core/rig'
import { BAY, RayHit, STOREY, waterLevel, type BodyView } from '../core/world'
import type { Prop } from '../sim/fixtures'
import { wideGate } from './field-lens'
import type { Slice } from './slice'

interface Station {
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  span: number
  cost: number
}

// Rank the two pavements of every approach before asking the collision index
// for sight lines. All subsequent penalties are positive, so once we have a
// clear composition we can stop at its cost without a fixed shortlist.
function survey(w: Slice, a: V3, b: V3, contact: V3): Station[] {
  const { city, terrain } = w
  const { minX, maxX, minZ, maxZ } = city.bounds
  const { hero, cpu } = w.rival!
  const vertical = wideGate(w.camera.aspect)
  const horizontal = vertical * w.camera.aspect
  const heads = [a, b]
  const chests = [hero.chest, cpu.chest]
  const stations: Station[] = []
  for (const { a: from, b: to, width } of city.roads) {
    if (segmentDistanceSq(from, to, contact) > 270 ** 2) continue
    const run = Math.hypot(to.x - from.x, to.z - from.z)
    const dx = (to.x - from.x) / run, dz = (to.z - from.z) / run
    for (let side = -1; side <= 1; side += 2) {
      const offset = side * (width / 2 + 1.13)
      for (let s = 2; s < run - 2; s += 1.5) {
        const x = from.x + s * dx - offset * dz, z = from.z + s * dz + offset * dx
        if (x < minX + 4 || x > maxX - 4 || z < minZ + 4 || z > maxZ - 4 ||
            (x - contact.x) ** 2 + (z - contact.z) ** 2 > 245 ** 2) continue
        if (w.railway && z < southStop + 5 && Math.abs(x - railX(z)) < 5) continue
        const y = terrain.height(x, z), eye = y + 1.66
        const ax = a.x - x, az = a.z - z, bx = b.x - x, bz = b.z - z
        const ra = ax * ax + az * az, rb = bx * bx + bz * bz
        // Stay outside the diameter of the duel: between the fighters a
        // head (or its chest) can be *behind* the tilted image plane.
        if (Math.min(ra, rb) < 44 ** 2 || ax * bx + az * bz <= 0) continue
        const da = Math.sqrt(ra + (a.y - eye) ** 2), db = Math.sqrt(rb + (b.y - eye) ** 2)

        // Bisect the two *bearings*, not the world-space baseline. Tilt down
        // from the heads to retain breastplates, street and human scale.
        const u = ax / da + bx / db, v = az / da + bz / db
        const flat = Math.sqrt(u * u + v * v)
        const fx = u / flat, fz = v / flat
        const rise = Math.min(0.8 * vertical, 0.75 * ((a.y - eye) / da + (b.y - eye) / db) / flat)
        const cos = 1 / Math.sqrt(1 + rise * rise), sin = rise * cos
        let span = 0, high = 0
        for (const head of heads) {
          const px = head.x - x, pz = head.z - z, py = head.y - eye
          const along = px * fx + pz * fz
          const depth = cos * along + sin * py
          span = Math.max(span, Math.abs(px * fz - pz * fx) / (horizontal * depth))
          high = Math.max(high, (cos * py - sin * along) / (vertical * depth))
        }
        if (high > 0.86) continue
        let cost = 1.65 * Math.abs(span - 0.48) + 12 * Math.max(0, span - 0.74) +
          36 * Math.max(0, span - 0.95) +
          3 * Math.max(0, high - 0.62) + 0.009 * Math.abs(Math.min(da, db) - 88) +
          0.004 * Math.abs(da - db)
        for (const chest of chests) {
          const px = chest.x - x, pz = chest.z - z
          const depth = cos * (px * fx + pz * fz) + sin * (chest.y - eye)
          if (depth <= 0) {
            cost = Infinity
            break
          }
          cost += 0.8 * Math.max(0, Math.abs(px * fz - pz * fx) / (horizontal * depth) - 0.83)
        }
        if (cost === Infinity) continue
        // A small, spatially stable tie-break never consumes a battle RNG.
        cost += 0.13 * hash32(w.options.seed ^ Math.round(x * 17 + z * 1111)) / 4294967296
        stations.push({ x, y, z, yaw: Math.atan2(fx, -fz), pitch: -Math.atan(rise), span, cost })
      }
    }
  }
  return stations.sort((a, b) => a.cost - b.cost)
}

export function streetMark(w: Slice): StreetMark {
  const { hero, cpu } = w.rival!
  const a = hero.pilot.volumes.find(v => v.bone === Bone.Head)!.center
  const b = cpu.pilot.volumes.find(v => v.bone === Bone.Head)!.center
  const contact = lerp3(hero.chest, cpu.chest, 0.5)
  const runIn = [lerp3(a, b, 0.25), contact, lerp3(a, b, 0.75)]
  const eye = v3(), target = v3()
  const ray = { origin: eye, direction: v3(), range: 0 }
  const hit = new RayHit()
  const actors = [hero, cpu]
  const heads = [a, b]
  const { terrain } = w
  let blocked = false
  const obstacle = (body: BodyView) => {
    if (blocked) return
    if (body.kind === 'player') {
      const fighter = body.id === hero.id ? hero : cpu
      for (const v of fighter.pilot.volumes)
        if (distanceSq(eye, v.center) < (v.radius + 4) ** 2) blocked = true
    } else if (body.kind === 'prop') {
      // The sphere around a canopy can cover both footways. Reserve actual
      // headroom and space to back up, not the entire tree's shadow.
      for (const { lo, hi } of (body as Prop).members) {
        if (lo.y > eye.y + 1.6 || hi.y < eye.y - 1.51 || lo.x > eye.x + 1.8 ||
            hi.x < eye.x - 1.8 || lo.z > eye.z + 1.8 || hi.z < eye.z - 1.8) continue
        blocked = true
        break
      }
    } else blocked = true
  }
  // A thin post can pass the centre ray yet split a face on the first
  // crouch or as the subject turns. Reserve room for a small pan and about
  // one pace on either side of the two bearings, not a prop-free street.
  let intrusion = 0
  const foreground = (body: BodyView) => {
    if (body.kind !== 'prop' || intrusion >= 1) return
    const { anchor, visible } = body as Prop
    if (visible.hi.y < eye.y + 1.2) return
    const x = anchor.x - eye.x, z = anchor.z - eye.z
    for (const head of heads) {
      const dx = head.x - eye.x, dz = head.z - eye.z
      const range = Math.sqrt(dx * dx + dz * dz)
      const along = (x * dx + z * dz) / range
      if (along < 0 || along > 22 || eye.y + (head.y - eye.y - 7) * along / range > visible.hi.y + 0.7) continue
      const lateral = Math.abs(x * dz - z * dx) / range
      intrusion = Math.max(intrusion, 1 - lateral / (2.1 + 9 * along / range))
    }
  }
  function sight(p: V3) {
    const d = sub(p, eye, ray.direction)
    ray.range = length(d)
    scale(d, 1 / ray.range, d)
    w.raycast(ray, hit)
    return hit
  }
  let best = Infinity, choice: Station | undefined
  station: for (const candidate of survey(w, a, b, contact)) {
    const { x, y, z, yaw } = candidate
    let cost = candidate.cost
    if (cost >= best) break
    if (terrain.surface(x, z) === 'sand' || waterLevel(w, x, z) >= y ||
        Math.abs(terrain.height(x - 2, z) - y) > 0.55 || Math.abs(terrain.height(x + 2, z) - y) > 0.55 ||
        Math.abs(terrain.height(x, z - 2) - y) > 0.55 || Math.abs(terrain.height(x, z + 2) - y) > 0.55)
      continue
    // A crossing road cancels this kerb. Keep clear of setbacks and the
    // whole bridge footprint, not merely its centre or a gap between piers.
    set(target, x, 0, z)
    for (const road of w.city.roads)
      if (segmentDistanceSq(road.a, road.b, target) < (road.width / 2 + 0.7) ** 2) continue station
    set(eye, x, y + 1.66, z)
    for (const site of w.catalog) {
      const u = x - site.x, v = z - site.z, c = Math.cos(site.yaw), s = Math.sin(site.yaw)
      const halfX = BAY * site.baysX / 2, halfZ = BAY * site.baysZ / 2
      if (Math.abs(u * c + v * s) < halfX + 3 && Math.abs(v * c - u * s) < halfZ + 3)
        continue station
      // A sightline through an entire block cannot follow a moving head.
      // Cull the inscribed core below the roof before paying for detailed
      // traces of balconies, loose props, individual leaves and body parts.
      const height = site.baseY + STOREY * site.floors - eye.y
      if (height <= 0 || site.style === 'gantry' || site.style === 'bridge') continue
      const core = Math.min(halfX, halfZ)
      for (const head of heads) {
        const dx = head.x - x, dz = head.z - z
        const along = -u * dx - v * dz
        if (along <= 0) continue
        const t = Math.min(1, along / (dx * dx + dz * dz), height / (head.y - eye.y))
        if ((u + t * dx) ** 2 + (v + t * dz) ** 2 < core * core) continue station
      }
    }
    blocked = false
    w.nearby(eye, 3, obstacle, 'targets')
    if (blocked || w.residents.blocksFootstep(null, x, y, z)) continue
    for (const actor of actors) {
      sight(actor === hero ? a : b)
      if (hit.id !== actor.id) cost += 16
      else if (hit.part !== Bone.Head && hit.part !== Bone.Jaw) cost += 7
      if (cost >= best) continue station
    }
    for (const actor of actors) if (sight(actor.chest).id !== actor.id) cost += 0.54
    // Prefer a continuous lane through the run-in, not just two peekholes.
    for (const p of runIn) {
      if (cost >= best) continue station
      sight(p)
      if (hit.kind !== 'player' && hit.kind !== 'miss') cost += 0.55
    }
    const fx = Math.sin(yaw), fz = -Math.cos(yaw)
    for (let side = -1; side <= 1; side++) {
      if (cost >= best) continue station
      set(target, x + fx * 14 - side * fz * 5, eye.y + 3, z + fz * 14 + side * fx * 5)
      if (sight(target).kind !== 'miss') cost += 0.39
    }
    if (cost >= best) continue
    intrusion = 0
    w.nearby(eye, 22, foreground, 'wayside')
    cost += 1.7 * intrusion
    if (cost < best) {
      best = cost
      choice = candidate
    }
  }
  if (!choice) throw new Error('No clear public kerb in this district')
  const { x, y, z, yaw, pitch } = choice
  // On an exceptionally narrow split screen both bearings may fall outside
  // the image. Open on an actual subject rather than empty space between them.
  if (choice.span >= 1) {
    set(eye, x, y + 1.66, z)
    const p = sight(a).id === hero.id ? a : b
    return {
      point: v3(x, y, z),
      yaw: Math.atan2(p.x - x, z - p.z),
      pitch: Math.atan2(eye.y - p.y, Math.hypot(p.x - x, p.z - z)),
    }
  }
  return { point: v3(x, y, z), yaw, pitch }
}
