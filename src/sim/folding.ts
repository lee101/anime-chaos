import { add, copy, cross, dot, madd, rotate, scale, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { BAY, STEP, STOREY } from '../core/world'
import type { Bellows } from './bellows'
import type { Compound } from './compound'
import { CRACK, DECK, EDGE_STEEL, EXPOSED, YIELD_TURN } from './support'
import type { Bay } from './support'
import { LEAF_SIZE } from './wreckage'

// The compressive return already paid for part of this collar's plastic
// turn. A later shear front has only the remaining anchorage to pull out.
function postWork(c: Bay, lower: Bay): number {
  const reserve = Math.max(0, YIELD_TURN - (c.bow?.turn ?? 0))
  return reserve * c.collarMoment(lower)
}

function edgeWork(a: Bay, b: Bay): number {
  return YIELD_TURN * EDGE_STEEL * Math.min(a.flexure, b.flexure) * (a.section(b) / 84)
}

function part(c: Bay, lower: Bay): void {
  c.parted = true
  c.flags |= CRACK | EXPOSED
  lower.flags |= CRACK | EXPOSED
}

// A short shear fan in the original frame, not a plane through the tower.
// Grow along intact joints in order of load-path length. Keep a running
// price for the *boundary*: a tie that becomes internal remains unbroken.
// No graph edits until a coherent arm can actually be released.
export class ShearWedge {
  private readonly ribbon: Bay[] = []
  private readonly front: Bay[] = []
  // Zero = unseen, positive = distance to front, negative = inside.
  private distance = new Float64Array(0)
  private readonly angular = v3()
  private readonly center = v3()
  private readonly arm = v3()
  private readonly force = v3()
  private readonly torque = v3()
  private readonly loaded = v3()
  private readonly moment = v3()
  private overload = 0
  private bend = 0

  // Recover the most stretched corner of the live section. Each post
  // contributes its own square as well as its parallel-axis term: the
  // last post can still bend, and a diagonal cut need not open on X or Z.
  // Force and moment act on the upper arm at (0, floor * STOREY, 0).
  private fibre(body: Compound, floor: number, force: V3, moment: V3): Bay | undefined {
    const { cells, stride } = body.grid
    const start = floor * stride,
      end = start + stride
    let area = 0,
      x = 0,
      z = 0,
      xx = 0,
      zz = 0,
      xz = 0
    for (let i = start; i < end; i++) {
      const c = cells[i]
      if (c.owner !== body.id || !c.column || c.parted || c.below?.owner !== body.id) continue
      const a = c.width * c.width * (c.column / c.legStrength)
      const own = (c.width * c.width) / 12
      area += a
      x += a * c.x
      z += a * c.z
      xx += a * (c.x * c.x + own)
      zz += a * (c.z * c.z + own)
      xz += a * c.x * c.z
    }
    if (!area) return
    x /= area
    z /= area
    xx -= area * x * x
    zz -= area * z * z
    xz -= area * x * z
    const mx = x * force.y - moment.z,
      mz = z * force.y + moment.x
    const det = xx * zz - xz * xz
    const gx = (mx * zz - mz * xz) / det,
      gz = (mz * xx - mx * xz) / det
    const corner = (Math.abs(gx) + Math.abs(gz)) / 2
    const compression = force.y / area
    let worst: Bay | undefined
    for (let i = start; i < end; i++) {
      const c = cells[i]
      if (c.owner !== body.id || !c.column || c.parted || c.below?.owner !== body.id) continue
      const tension = gx * (c.x - x) + gz * (c.z - z) + corner * c.width - compression
      if (tension <= 0) continue
      const reserve = 1 - (c.bow?.turn ?? 0) / YIELD_TURN
      const strength = 0.15 * c.capacity * (0.48 + (0.52 * Math.min(c.slab, c.below.slab)) / 84)
      const a = c.width * c.width * (c.column / c.legStrength)
      const excess = (tension * a) / strength - reserve
      if (excess <= this.overload) continue
      this.overload = excess
      worst = c
    }
    if (worst) this.bend = Math.hypot(mx, mz)
    return worst
  }

  // An impact on one arm of a kink asks the crossing posts to accelerate
  // the OTHER arm. Recover that wrench from its pre-impact mass moments
  // and the carrier's rigid velocity change, not from the falling speed.
  // Gravity cancels. Only courses which actually yielded can unzip.
  parting(
    body: Compound,
    floor: number,
    point: V3,
    normal: V3,
    impulse: number,
    work: number,
    bellows: Bellows,
  ): number {
    const courses = body.courses!
    const { angular, center, arm, force, torque, loaded, moment } = this
    const acceleration = impulse / (STEP * body.mass)
    cross(sub(point, body.position, arm), normal, angular)
    scale(angular, 1 / body.inertia, angular)
    let mass = 0,
      x = 0,
      y = 0,
      z = 0,
      polar = 0
    this.overload = 0
    let tip: Bay | undefined
    for (let j = courses.length - 1; j > 0; j--) {
      const row = courses[j]
      if (!row?.mass) continue
      mass += row.mass
      x += row.mx
      y += row.my
      z += row.mz
      polar += row.polar
      // A single free lip already has a leaf failure mode. Both returns
      // must have depth to develop bending across a whole diaphragm.
      if (!row.angle || !courses[j + 1]?.mass || !courses[j - 2]?.mass) continue
      const above = floor < j
      const m = above ? mass : body.mass - mass
      const c = body.centroid
      if (above) set(center, x, y, z)
      else set(center, c.x * body.mass - x, c.y * body.mass - y, c.z * body.mass - z)
      scale(center, 1 / m, center)
      const second = above
        ? polar
        : body.mass * (body.inertia + dot(c, c) - (BAY * BAY) / 6) - polar
      const inertia = Math.max(1, second / m - dot(center, center) + (BAY * BAY) / 6)
      rotate(body.rotation, sub(center, c, arm), arm)
      add(normal, cross(angular, arm, force), force)
      scale(force, (above ? m : -m) * acceleration, force)
      add(body.position, arm, center)
      row.world(set(arm, 0, j * STOREY, 0), arm)
      sub(center, arm, arm)
      cross(arm, force, torque)
      madd(torque, angular, (above ? m : -m) * acceleration * inertia, torque)
      rotate(row.inverse, force, force)
      rotate(row.inverse, torque, torque)
      const next = this.fibre(body, j, force, torque)
      if (!next) continue
      tip = next
      copy(force, loaded)
      copy(torque, moment)
    }
    if (!tip) return 0
    // Partition the residual patch work by bending versus incident force
    // over one storey. Re-centre on surviving fibres after every pullout;
    // a compressed ligament can arrest a tear with energy still available.
    const budget = work * (this.bend / (this.bend + (STOREY * impulse) / STEP))
    let spent = 0
    while (tip && spent < budget) {
      const lower = tip.below!
      const cost = postWork(tip, lower)
      const left = budget - spent
      if (left < cost) {
        // Only a yielded shank holds permanent set. Return an elastic
        // remainder on a sound seat to the normal patch transfer.
        if (tip.bow) {
          tip.bow.turn = Math.min(YIELD_TURN, (tip.bow.turn ?? 0) + left / tip.collarMoment(lower))
          spent = budget
          if (!(tip.flags & CRACK)) body.dirty = true
          tip.flags |= CRACK
        }
        break
      }
      spent += cost
      part(tip, lower)
      body.topology = body.dirty = true
      bellows.fracture(body, tip, cost)
      this.overload = 0
      tip = this.fibre(body, tip.floor, loaded, moment)
    }
    return spent
  }

  // Work to release a connected return, excluding the tooth whose
  // perimeter has already been paid for. Count only crossing joints.
  peelWork(leaf: Bay[], tooth: Bay): number {
    let work = 0
    for (const c of leaf) {
      for (const n of c.sides) {
        if (n !== tooth && n.owner === c.owner && n.slab && !leaf.includes(n))
          work += edgeWork(c, n)
      }
      const lower = c.below,
        upper = c.above
      if (
        c.column &&
        !c.parted &&
        lower?.owner === c.owner &&
        (lower !== tooth || tooth.column) &&
        !leaf.includes(lower)
      )
        work += postWork(c, lower)
      if (upper?.owner === c.owner && upper.column && !upper.parted && !leaf.includes(upper))
        work += postWork(upper, c)
    }
    return work
  }

  // A notch around a facade return can prise the post out of the
  // adjacent room. Partition the reaction by the actual torn perimeter;
  // a single edge or a diagonal near miss cannot grip the return.
  shoulder(leaf: Bay[], seed: Bay): Bay | undefined {
    if (!seed.faces || leaf.length < 3) return
    for (const c of seed.sides) {
      if (
        !(c.faces & seed.faces) ||
        !c.slab ||
        !c.column ||
        c.parted ||
        c.owner !== seed.owner ||
        leaf.includes(c)
      )
        continue
      for (const n of c.sides) {
        if (n !== seed && n.ix !== seed.ix && n.iz !== seed.iz && leaf.includes(n)) return c
      }
    }
  }

  grip(leaf: Bay[], shoulder: Bay): number {
    let load = 0,
      total = 0
    for (const c of leaf) {
      for (const n of c.sides) {
        if (n.owner !== c.owner || !n.slab || leaf.includes(n)) continue
        const stiffness = c.section(n)
        if (n === shoulder) load += stiffness
        total += stiffness
      }
    }
    return load / total
  }

  postShear(c: Bay): number {
    const foot = c.below
    return c.crushForce * DECK + (foot?.owner === c.owner ? postWork(c, foot) : 0)
  }

  // Only the ties directly below the two loaded arms of the notch
  // cross the shear plane. Keep the backspan for the support flood.
  prise(c: Bay, lower: Bay, leaf: Bay[], budget: number): number {
    if (!lower.slab || !lower.column || lower.parted || lower.owner !== c.owner) return 0
    let cost = this.postShear(lower)
    for (const n of lower.sides) {
      if (n.owner === lower.owner && n.slab && n.above && leaf.includes(n.above))
        cost += edgeWork(lower, n)
    }
    return cost <= budget ? cost : 0
  }

  // Split plastic work by live section and by the lever to the opposing
  // face. Spread a rim hit over one deck thickness. If a joint pulls out,
  // only its unspent share reaches the remaining ties (at most four).
  private pull(body: Compound, c: Bay, point: V3, work: number, ties: number): void {
    let x = 0,
      z = 0
    if (work < ties) {
      const p = (body.courses?.[c.floor] ?? body).local(point, this.loaded)
      const half = BAY / 2
      x = Math.max(-half, Math.min(half, p.x - c.x))
      z = Math.max(-half, Math.min(half, p.z - c.z))
    }
    const span = BAY / 2 + DECK
    while (work > 0) {
      let weighted = 0
      if (work < ties) {
        for (const n of c.sides) {
          if (n.owner !== body.id || !n.slab) continue
          weighted += edgeWork(c, n) * (span + (n.ix - c.ix) * x + (n.iz - c.iz) * z)
        }
      }
      const draw = weighted ? work / weighted : 0
      let excess = 0
      for (let i = c.sides.length - 1; i >= 0; i--) {
        const n = c.sides[i]
        if (n.owner !== body.id || !n.slab) continue
        const share = weighted ? draw * (span + (n.ix - c.ix) * x + (n.iz - c.iz) * z) : 1
        if (share >= 1) {
          excess += (share - 1) * edgeWork(c, n)
          c.drawBond(n, 1)
          body.grid.severTie(c, n)
          body.topology = body.dirty = true
        } else {
          c.drawBond(n, share)
          if (!(n.flags & CRACK)) {
            n.flags |= CRACK
            body.dirty = true
          }
        }
      }
      work = excess
    }
  }

  // Price in kJ, not damage points. First pull the transfer steel,
  // then punch through one deck thickness. An interrupted opening
  // remains a weaker load path in both the flood and the shear fan.
  // The caller removes material only when the whole price was met.
  fracture(body: Compound, c: Bay, plate: boolean, work: number, point: V3): number {
    const lower = c.below
    const joined = !c.parted && lower?.owner === body.id
    let ties = 0
    if (plate) {
      for (const n of c.sides) {
        if (n.owner === body.id && n.slab) ties += edgeWork(c, n)
      }
    }
    const concrete = plate
      ? c.punchForce * DECK
      : c.crushForce * Math.max(0, Math.min(DECK, c.stroke - c.shortening))
    const collar = !plate && joined ? postWork(c, lower) : 0
    const upper = c.above
    const last = plate ? !c.column : !c.slab
    // If this is the last material below the upper shoe, the remaining
    // area of that anchorage also falls with each partial breakthrough.
    const head =
      last && upper?.owner === body.id && upper.column && !upper.parted
        ? postWork(upper, c) * (plate ? c.slab / 84 : c.column / c.legStrength)
        : 0
    const cost = ties + concrete + collar + head
    if (work >= cost) return cost
    if (!(c.flags & CRACK)) body.dirty = true
    c.flags |= CRACK
    if (!plate) {
      c.column *= 1 - work / cost
      if (joined && !(lower.flags & CRACK)) {
        lower.flags |= CRACK
        body.dirty = true
      }
      return cost
    }
    if (ties) {
      this.pull(body, c, point, work, ties)
      work -= ties
    }
    if (work > 0) {
      const loss = work / (concrete + head)
      const fold = body.fold
      if (fold?.lip === c) {
        // A landing crushes the toe first. Partition local punching work
        // like the reactions of a two-ended strip: the far-end share still
        // weakens the slab but does not strip cover at its opposite seat.
        const p = (body.courses?.[c.floor] ?? body).local(point, this.loaded)
        const dx = (p.x - c.x) * (c.ix - fold.seat.ix)
        const dz = (p.z - c.z) * (c.iz - fold.seat.iz)
        const toe = Math.min(1, Math.max(0, 0.5 + (dx + dz) / BAY))
        fold.toeLoss += c.slab * loss * toe
      }
      c.slab *= 1 - loss
      c.flags |= EXPOSED
      body.dirty = true
    }
    return cost
  }

  private offer(c: Bay, path: number, reach: number): void {
    if (!c.slab || c.bearing || c.toe || path > reach) return
    const old = this.distance[c.index]
    if (old && old <= path) return
    if (!old) this.front.push(c)
    this.distance[c.index] = path
  }

  cut(body: Compound, seed: Bay, normal: V3, work: number): number {
    const { id, grid } = body
    if (this.distance.length < grid.cells.length)
      this.distance = new Float64Array(grid.cells.length)
    const { distance, front, ribbon } = this
    const reach = Math.min(3.5 * BAY, (body.max.y - body.min.y) * 0.48)
    const slope = Math.hypot(normal.x, normal.z)
    // The floor spreads load along the front more readily than through
    // successive rows of posts. The less confined end can peel farther.
    const alongX = BAY * (0.8 + (0.26 * Math.abs(normal.x)) / slope)
    const alongZ = BAY * (0.8 + (0.26 * Math.abs(normal.z)) / slope)
    const above = seed.y >= body.centroid.y
    const up = STOREY * (above ? 1 : 1.4)
    const down = STOREY * (above ? 1.4 : 1)
    let low = seed.floor,
      high = low,
      spent = 0,
      posts = 0,
      ties = 0
    this.offer(seed, 0.001, reach)
    while (front.length && ribbon.length < body.decks * 0.45) {
      let first = 0
      for (let i = 1; i < front.length; i++) {
        if (distance[front[i].index] < distance[front[first].index]) first = i
      }
      const c = front[first],
        path = distance[c.index]
      let cost = 0,
        legs = 0,
        edges = 0
      const lower = c.column && !c.parted && c.below?.owner === id ? c.below : undefined
      const upper = c.above?.owner === id && c.above.column && !c.above.parted ? c.above : undefined
      if (lower) {
        const sign = distance[lower.index] < 0 ? -1 : 1
        cost += sign * postWork(c, lower)
        legs += sign
      }
      if (upper) {
        const sign = distance[upper.index] < 0 ? -1 : 1
        cost += sign * postWork(upper, c)
        legs += sign
      }
      for (const n of c.sides) {
        if (n.owner !== id || !n.slab) continue
        const sign = distance[n.index] < 0 ? -1 : 1
        cost += sign * edgeWork(c, n)
        edges += sign
      }
      if (spent + cost >= work) break
      spent += cost
      posts += legs
      ties += edges
      low = Math.min(low, c.floor)
      high = Math.max(high, c.floor)
      front[first] = front[front.length - 1]
      front.pop()
      distance[c.index] = -1
      ribbon.push(c)
      if (lower) this.offer(lower, path + down * (0.7 + 0.3 * (c.column / c.legStrength)), reach)
      if (upper)
        this.offer(upper, path + up * (0.7 + 0.3 * (upper.column / upper.legStrength)), reach)
      for (const n of c.sides) {
        if (n.owner !== id || !n.slab || distance[n.index] < 0) continue
        const span = c.ix === n.ix ? alongZ : alongX
        this.offer(n, path + span * (0.7 + 0.3 * (Math.min(c.slab, n.slab) / 84)), reach)
      }
    }
    // Small returns already have a leaf failure mode. Never take a full
    // horizontal seam or a single-course strip as a bending failure.
    if (ribbon.length >= 2 * LEAF_SIZE && high - low >= 2 && posts && ties) {
      for (const c of ribbon) {
        const lower = c.below,
          upper = c.above
        if (lower?.owner === id && c.column && !c.parted && distance[lower.index] >= 0)
          part(c, lower)
        if (upper?.owner === id && upper.column && !upper.parted && distance[upper.index] >= 0)
          part(upper, c)
        for (let i = c.sides.length - 1; i >= 0; i--) {
          const n = c.sides[i]
          if (n.owner === id && n.slab && distance[n.index] >= 0) grid.severTie(c, n)
        }
      }
      body.topology = body.dirty = true
    } else spent = 0
    for (const c of front) distance[c.index] = 0
    for (const c of ribbon) distance[c.index] = 0
    front.length = ribbon.length = 0
    return spent
  }
}
