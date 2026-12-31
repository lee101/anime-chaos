import { leaves } from '../city/canopy'
import { madd, normalizeQuat, quat, quatMul, rotate, set, sub, v3 } from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Batch, Material, Shape, type IndexedMesh } from '../core/scene'
import type { Prop } from './fixtures'

// Primitive pages already bind the nursery spray. A terminal palm length
// additionally carries a feather crown, on the same mesh as the live tree.
export class PalmHead extends Batch {
  readonly fronds: Batch

  constructor(capacity: number, crown: IndexedMesh) {
    super(capacity)
    this.fronds = new Batch(1, crown)
  }
}

// Scratch borrowed only during fracture. The log alone is solid. Its attached
// leaves keep their original wind field, cutouts, ageing and shadow geometry.
export class TreeFall {
  private readonly selected: Prop['members'] = []
  private readonly center = v3()
  private readonly turn = quat()
  private readonly socket = v3()

  select(p: Prop, member: number, low: number, high: number): Batch {
    const palm = p.fixture.parts.length === 2
    let attached = member === p.offset && high === Infinity
    let records = 5 // stem, two cross-sections and two torn fibres
    let crown: IndexedMesh | undefined
    for (const part of p.members) {
      const { batch, offset: i } = part
      const d = batch.data, leaf = batch.words[i + 7] >>> 28 === Shape.Mesh
      const leader = leaf ? -d[i + 3] * 16777216 : 0
      if (palm) {
        if (batch === p.member && (i === p.offset || i === p.second)) continue
        const head = leaf || d[i + 1] > p.member.data[p.offset + 1]
        attached = head ? member === p.second && high === Infinity
          : member === p.offset && low === -Infinity
      } else if (!leaf) {
        // A cut above a low fork must leave its shoots on the stump.
        if (i === p.offset) continue
        if (i === p.second) {
          attached = member === i && high === Infinity
          continue
        }
        const root = d[i + 1] - (0.5 - d[i + 8] ** 2 - d[i + 10] ** 2) * d[i + 5]
        attached = member === p.offset && root >= low && root < high
      } else if (leader & 0xff00ff) {
        // World-axis signed bytes locate an upright shoot on the trunk.
        // A flower's vertical stalk belongs to the preceding shoot.
        const root = d[i + 1] + ((leader << 16) >> 24) * Math.max(d[i + 4], d[i + 5], d[i + 6]) / 127
        attached = member === p.offset && root >= low && root < high
      }
      if (!attached) continue
      this.selected.push(part)
      if (leaf && batch.mesh !== leaves) crown = batch.mesh!
      else records += leader ? 2 : 1
    }
    return crown ? new PalmHead(records, crown) : new Batch(records)
  }

  attach(skin: Batch, pos: V3, inv: Quat): void {
    const { center, turn, socket } = this
    for (const { batch, offset: i } of this.selected) {
      const d = batch.data, tag = batch.words[i + 7]
      const x = d[i + 4], y = d[i + 5], z = d[i + 6]
      set(center, d[i], d[i + 1], d[i + 2])
      rotate(inv, sub(center, pos, center), center)
      set(turn, d[i + 8], d[i + 9], d[i + 10])
      turn.w = d[i + 11]
      quatMul(inv, normalizeQuat(turn, turn), turn)
      const tint = tag & 0xffffff
      if (tag >>> 28 !== Shape.Mesh) {
        skin.shape(Shape.Cylinder, center.x, center.y, center.z, x, y, z, tint, Material.Wood, turn)
        continue
      }
      // The nursery shader's leader is fixed in world axes. Build that stem
      // once in log space so it turns with both sockets after separation.
      const leader = -d[i + 3] * 16777216
      if (leader) {
        set(socket, (leader << 24) >> 24, (leader << 16) >> 24, (leader << 8) >> 24)
        madd(center, rotate(inv, socket, socket), Math.max(x, y, z) / 127, socket)
        skin.beamBetween(socket, center, Math.min(x, z) * 0.019, 0x564331, Material.Wood)
      }
      const out = skin instanceof PalmHead && batch.mesh !== leaves ? skin.fronds : skin
      out.shape(Shape.Mesh, center.x, center.y, center.z, x, y, z, tint, Material.Leaf, turn)
    }
    this.selected.length = 0
  }
}
