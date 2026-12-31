import { v3 } from '../core/math'
import { type Batch, Material, Shape } from '../core/scene'

// Half a joint, common to the pilot and both freight headstocks. The
// opposing hands overlap in plan through the free travel of the draft gear.
// Each half (including the hose below it) stays with its own chassis.
export function drawgear(out: Batch, end: number, tip: number): void {
  const y = 0.844, metal = Material.Metal
  out.box(0, y, end * (tip - 0.418), 0.213, 0.198, 0.552, 0x483a33, metal)
  out.box(-end * 0.025, y, end * (tip - 0.204), 0.404, 0.274, 0.216, 0x624a3c, metal)
  out.box(end * 0.092, y, end * (tip - 0.014), 0.182, 0.235, 0.32, 0x766053, metal)
  out.shape(Shape.Cylinder, end * 0.094, y, end * (tip - 0.157), 0.134, 0.314, 0.134, 0x8d7864, metal)

  // Opposite angle cocks feed one low union. Run the crimp across the
  // track: on a reverse curve the ends of the body chords sweep sideways.
  const neck = v3(end * 0.375, 0.74, end * (tip - 0.409))
  const bend = v3(end * 0.241, 0.461, end * (tip - 0.213))
  const cuff = v3(end * 0.128, 0.396, end * (tip - 0.018))
  out.beamBetween(v3(end * 0.423, 0.985, end * (tip - 0.75)), neck, 0.103, 0x786652, metal)
  out.beamBetween(neck, bend, 0.059, 0x242323, Material.Rubber)
  out.beamBetween(bend, cuff, 0.059, 0x242323, Material.Rubber)
  out.beamBetween(cuff, v3(-end * 0.128, 0.375, end * (tip + 0.039)), 0.114, 0x938f82, metal)
}
