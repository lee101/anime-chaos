import {
  add,
  axisAngle,
  distanceSq,
  quat,
  quatMul,
  rotate,
  saturate,
  set,
  smoothstep,
  v3,
  yawQuat,
} from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { STEP } from '../core/world'
import { airframe, strippedMotor } from './flight-deck'
import type { Unit } from './squad'

const X = v3(1, 0, 0),
  Z = v3(0, 0, 1)
const intake = axisAngle(X, -Math.PI / 2),
  exhaust = axisAngle(X, Math.PI / 2)
const hub = axisAngle(Z, Math.PI / 2),
  port = yawQuat(Math.PI)
const pivot = v3(),
  runout = v3(),
  hinge = quat(),
  joint = quat(),
  spin = quat()
const core = new Batch(19),
  glints = new Batch(4),
  deck = new Batch(40),
  assembly = new Batch(48),
  tear = new Batch(16)
const peel = axisAngle(X, 0.48),
  fold = axisAngle(Z, -0.43),
  split = yawQuat(0.29),
  slash = yawQuat(-0.19)
const paint = Material.Paint,
  red = 0xff3216,
  arc = 0x12caff,
  carbon = 0x20292e

// Six flared lip panels, each ending at a radial stator. The bevel runs
// from the back of the fan to the leading edge, not across the fan face.
const cowl = Array.from({ length: 6 }, (_, i) => {
  const a = (i * Math.PI) / 3
  const mid = a + Math.PI / 6
  return {
    x: 3.6 * Math.cos(mid),
    y: 3.6 * Math.sin(mid),
    bevel: quatMul(axisAngle(Z, mid + Math.PI / 2), intake),
    sx: 3.12 * Math.cos(a),
    sy: 3.12 * Math.sin(a),
    tooth: axisAngle(Z, a),
    c: Math.cos(2 * a),
    s: Math.sin(2 * a),
  }
})

// On the leading face of every third blade of flight-deck's twelve-blade fan.
const spokes = Array.from({ length: 4 }, (_, i) => {
  const a = (i * Math.PI) / 2
  return {
    x: 2.03 * Math.cos(a),
    y: 2.03 * Math.sin(a),
    face: quatMul(axisAngle(Z, a + Math.PI / 2 - 0.27), intake),
  }
})

// Borrowed until the next mount. Body attitude includes both the flying
// controller's bank and the wreck's subsequent free rotation.
function mount(u: Unit, x: number, y: number, z: number) {
  rotate(u.orientation, set(pivot, x, y, z), pivot)
  return add(pivot, u.position, pivot)
}

// Borrowed by both presentation and the one-time transfer into a salvage skin.
export function hotSection(heat: number, thrust: number, failed: boolean, phase = 0): Batch {
  const band = heat ? arc : carbon
  const glow = heat ? 0x86faff : 0x445259
  core.clear()
  // Leave a steady, narrower pilot band for the edge-on part of the turn.
  core.shape(Shape.Cylinder, 0, 0, 0, 7.99, 2.65, 7.99, carbon, Material.Metal, exhaust)
  core.shape(Shape.Cylinder, 0, 0, 0, 8.04, 1.34, 8.04, band, paint, exhaust, heat * 0.64)
  core.shape(Shape.Cylinder, 0, 0, -7.48, 7.61, 0.09, 7.61, 0x0c151c, Material.Rubber, intake)
  core.shape(Shape.Cone, 0, 0, -7.94, 2.04, 0.52, 2.04, glow, paint, intake, heat * 0.85)

  // Opposed poles brighten in sequence. Their total flux stays constant;
  // neither the floor of the intake nor the light under the wing strobes.
  const c = heat * Math.cos(phase)
  const s = heat * Math.sin(phase)
  for (let i = 0; i < cowl.length; i++) {
    if (failed && (i === 1 || i === 4)) continue
    const panel = cowl[i]
    core.shape(
      Shape.Wedge,
      panel.x,
      panel.y,
      -7.82,
      2.96,
      0.94,
      0.7,
      failed ? 0x554741 : 0x76868b,
      Material.Metal,
      panel.bevel,
    )
    const flux = 1.12 * heat + 0.8 * (c * panel.c + s * panel.s)
    core.rotatedBox(panel.sx, panel.sy, -8.06, 1.74, 1.02, 0.42, panel.tooth, band, paint, flux)
  }
  core.shape(Shape.Cylinder, 0, 0, 7.35, 6.72, 0.09, 6.72, band, paint, exhaust, heat * 0.74)
  core.shape(Shape.Cylinder, 0, 0, 7.55, 4.4, 0.11, 4.4, band, paint, exhaust, 3 * thrust)
  core.shape(Shape.Cone, 0, 0, 7.77, 3.07, 0.42, 3.07, glow, paint, exhaust, 6 * thrust)
  return core
}

const winding = [1, -1, -1, 1] as const

export function motorPhase(u: Unit, i: number, age: number): number {
  const { loss, slip } = u.scars!.motors[i]
  const coast = u.hp > 0 ? 0 : 5 * (1 - Math.exp(-2.5 * age))
  return (u.rotor - slip + coast * (1 - 0.94 * loss)) * winding[i]
}

function turbines(frame: DrawFrame, u: Unit, age: number): void {
  const out = frame.dynamic
  const motors = u.scars!.motors
  const alive = u.hp > 0
  const thrust = alive ? 0.53 + u.throttle * 0.6 : 0
  const heat = alive ? 1.86 + 1.5 * u.flap : 0
  // Angular travel during one shutter interval, including the derivative
  // of motorPhase's coast. Slip is integrated at this same rate in flight.
  const coast = alive ? 1 : Math.exp(-2.5 * age)
  const sweep = STEP * (alive ? 5 + u.throttle * 11 : 12.5 * coast)
  const tilt = 0.12 + 1.14 * u.flap
  quatMul(u.orientation, axisAngle(X, tilt, hinge), joint)
  for (let side = -1; side <= 1; side += 2) {
    let bank = 0
    for (let motor = -1; motor <= 1; motor += 2) {
      const i = (side < 0 ? 0 : 2) + (motor < 0 ? 0 : 1)
      const { pivot: axis, loss } = motors[i]
      const failed = loss > 0.44
      const parts = failed ? strippedMotor : airframe
      const speed = 1 - 0.94 * loss
      const drive = failed ? 0 : speed * (1 - 0.68 * loss)
      const phase = motorPhase(u, i, age)
      const p = mount(u, axis.x, axis.y, axis.z)
      out.appendTransformed(parts.pod, p, joint)
      out.appendTransformed(hotSection(heat * drive, thrust * drive, failed, phase), p, joint)
      quatMul(joint, axisAngle(Z, phase, spin), spin)
      if (loss) {
        // Precess around the bearing at z=-7.64, never the pod pivot.
        // The jacket, scar anchors and hit volume stay on the trunnion.
        const bend = loss * 0.085 * coast
        set(runout, 0, -7.64 * Math.sin(bend), 7.64 * (Math.cos(bend) - 1))
        add(p, rotate(spin, runout, runout), p)
        quatMul(spin, axisAngle(X, bend, hinge), spin)
      }
      out.appendTransformed(parts.fan, p, spin)
      const travel = sweep * speed
      if (travel > 0.045) {
        // Taper the shutter footprint to zero at the root. The stripped
        // fan has lost blades 3 and 9, leaving just the opposite pair.
        glints.clear()
        for (let j = 0; j < spokes.length; j += failed ? 2 : 1) {
          const blade = spokes[j]
          glints.shape(
            Shape.Triangle,
            blade.x,
            blade.y,
            -7.73,
            0.36 + 3.35 * travel,
            0.01,
            2.66,
            failed || !alive ? 0x536064 : 0x72c7dc,
            Material.Metal,
            blade.face,
            heat * drive * 0.37,
          )
        }
        quatMul(spin, axisAngle(Z, -0.5 * travel * winding[i], hinge), spin)
        out.appendTransformed(glints, p, spin)
      }
      bank += drive * 0.5
    }
    if (u.hp > 0) {
      const rotation = side < 0 ? quatMul(u.orientation, port, spin) : u.orientation
      out.appendTransformed(airframe.cap, mount(u, 40.35 * side, 0, 4), rotation)
      deck.shape(
        Shape.Cylinder,
        41 * side,
        0,
        4,
        2.08,
        0.14,
        2.08,
        bank ? arc : carbon,
        paint,
        hub,
        heat * bank,
      )
    }
    if (thrust * bank > 0) {
      const p = mount(u, side * 31, -10 * Math.sin(tilt), 4 + 10 * Math.cos(tilt))
      frame.lights.add(p.x, p.y, p.z, 23, 0x40caff, thrust * 2.6 * bank)
    }
  }
}

// Make the char, open ribs, folded lip and two broken edges in the tangent
// plane of the struck metal. Only the inner split stays hot after contact.
export function breachSkin(u: Unit, i: number, time: number, frame?: DrawFrame): Batch {
  const site = u.scars!.sites[i]
  const pod = site.motor >= 0
  const depth = Math.sqrt(saturate(site.damage / (pod ? 100 : 155)))
  const r = pod ? 0.47 + 1.61 * depth : 0.63 + 3.34 * depth
  const heat = frame ? smoothstep(0, 1.56, site.hotUntil - time) : 0
  const side = i & 1 ? 1 : -1
  const metal = Material.Metal
  tear.clear()
  tear.shape(Shape.Rock, 0, 0, 0, 2.23 * r, 0.57, 1.37 * r, 0x4a3730, Material.Ruin, split)
  tear.shape(
    Shape.Rock,
    0.18 * r,
    0.08,
    0,
    1.93 * r,
    0.54,
    1.46 * r,
    0x272121,
    Material.Ruin,
    slash,
  )
  tear.shape(Shape.Slab, 0, 0.19, 0, 1.78 * r, 0.42, 0.89 * r, 0x100f12, Material.Rubber)
  if (depth > 0.34) {
    // One curled skin and the remaining twisted brackets above the dark
    // cavity. The two sides of the slit have different fracture lengths.
    tear.rotatedBox(0.14 * r, 0.37, -0.41 * r, 1.08 * r, 0.14, 0.4 * r, peel, 0x746860, metal)
    tear.rotatedBox(-0.68 * r, 0.38, 0.1 * r, 0.52 * r, 0.18, 0.65 * r, fold, 0x453d39, metal)
    for (let rib = -1; rib <= 1; rib++) {
      const x = (0.39 * rib + 0.04) * r
      const length = (rib === side ? 0.84 : 0.54) * r
      tear.rotatedBox(x, 0.45, 0.12 * r, 0.14, 0.19, length, rib ? slash : split, 0x907e6f, metal)
    }
  }
  const flux = heat ? heat * (4 + depth * 5 + Math.sin(time * 22 + i * 3.2)) : 0
  const ember = 0x57261c + ((168 * heat) << 16) + ((52 * heat) << 8)
  tear.rotatedBox(-0.31 * r, 0.42, 0, 0.8 * r, 0.16, 0.16 * r, split, ember, paint, flux)
  tear.rotatedBox(
    0.32 * r,
    0.41,
    0.04 * r,
    0.62 * r,
    0.13,
    0.1 * r,
    slash,
    ember,
    paint,
    0.6 * flux,
  )
  if (heat > 0) {
    const coreColor = ember + ((91 * heat) << 8) + Math.floor(65 * heat)
    tear.shape(Shape.Rock, 0, 0.5, 0, 0.53 * r, 0.26, 0.17 * r, coreColor, paint, split, flux * 1.8)
    if (depth > 0.46) frame?.lights.add(pivot.x, pivot.y, pivot.z, r * 2.8, 0xff641f, flux * 0.64)
  }
  return tear
}

function battery(out: Batch, u: Unit, charge: number, power: number): void {
  // Uncover the wells before the elevators rise. The firing controller
  // launches at y=10, one metre clear of the fully raised muzzle.
  assembly.clear()
  airframe.well(assembly, charge, power)
  const y = airframe.wellY(charge)
  for (let x = -7; x <= 7; x += 7)
    out.appendTransformed(assembly, mount(u, x, y, -13), u.orientation)
  if (u.flash > 0 && u.hp > 0) {
    const lip = airframe.tubeLip(charge)
    const f = saturate(u.flash / 0.18)
    deck.shape(
      Shape.Cone,
      u.gun,
      lip + 2.8 * f,
      -13,
      3.1,
      5.8 * f,
      3.1,
      0xffad44,
      paint,
      undefined,
      18 * f,
    )
    deck.shape(
      Shape.Ellipsoid,
      u.gun,
      lip,
      -13,
      5.6 * f,
      2,
      5.6 * f,
      0xffebaf,
      paint,
      undefined,
      21 * f,
    )
  }
}

function transmitter(out: Batch, u: Unit, time: number, charge: number, power: number): void {
  assembly.clear()
  airframe.pad(assembly, charge, power, time)
  out.appendTransformed(assembly, mount(u, 0, airframe.padY(charge), 14), u.orientation)
  quatMul(u.orientation, yawQuat(1.87 * time, joint), joint)
  out.appendTransformed(airframe.aerial, mount(u, 10.4, 8.22, 4), joint)
}

export function drawBastion(frame: DrawFrame, unit: Unit, time: number): void {
  if (unit.mode === 'scrap') return
  const { position, orientation } = unit
  const age = Math.max(0, time - unit.entered * STEP)
  const out = frame.dynamic
  out.appendTransformed(airframe.hull, position, orientation)
  if (distanceSq(position, frame.camera.eye) < 265 * 265)
    out.appendTransformed(airframe.fittings, position, orientation)

  const alive = unit.hp > 0
  const damage = 1 - smoothstep(0, 0.42, unit.hp / unit.maxHp)
  const flicker = saturate(Math.sin(time * 27) + Math.sin(time * 14) - 0.62)
  const power = alive ? 1 - 0.72 * damage * flicker : 1 - smoothstep(0, 0.42, age)
  const charge = airframe.deployment(unit, time)
  deck.clear()
  turbines(frame, unit, age)
  battery(out, unit, charge, power)
  transmitter(out, unit, alive ? time : time - age, charge, power)

  if (alive) {
    const beacon = 1.3 + 12 * smoothstep(0.85, 1, Math.cos(time * 7.7))
    deck.box(10.4, 8.99, 4, 0.48, 0.47, 0.48, red, paint, beacon)
    deck.box(10.4, 6.2, -1.48, 4.6, 0.23, 0.09, 0x9be4ed, paint, 0.9 * power)
    for (let s = -1; s <= 1; s += 2) {
      deck.box(s * 40.31, 0, 1.58, 0.9, 0.6, 0.27, s < 0 ? red : 0x52f5be, paint, beacon)
      deck.box(s * 8.87, 3.58, -30, 2.9, 0.32, 0.11, 0xfff4ce, paint, 4 + 8 * charge)
      for (let i = -2; i <= 2; i++) {
        const flux = power * (1.35 + 3 * charge * (1 + Math.cos(i - 13 * time)))
        deck.box(s * 14.68, 4.16, i * 10.8, 0.59, 0.25, 1.94, 0xffb962, paint, flux)
      }
    }
  }
  out.appendTransformed(deck, position, orientation)
  const scars = unit.scars!
  for (let i = 0; i < scars.count; i++) {
    scars.mount(unit, i, pivot, joint)
    out.appendTransformed(breachSkin(unit, i, time, frame), pivot, joint)
  }
}
