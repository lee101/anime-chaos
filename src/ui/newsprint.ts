import { DEG } from '../core/math'
import type { Assignment, Exposure } from '../core/reportage'
import { STEP, type SceneOptions } from '../core/world'
import { wideGate } from '../play/field-lens'
import { coasts, lights, subjectName } from './display'
import { gutter, layout, measure, type Plate } from './newsprint-layout'

const paper = '#f8f4e9'
const ink = '#11191d'
const red = '#b62c1c'
const hairline = '#918e82'
const roman = '"Times New Roman", Times, serif'
const sans = 'Arial, Helvetica, sans-serif'
const display = `bold 220px Impact, "Arial Black", ${sans}`
const margin = 96
const top = 638

type Press = OffscreenCanvasRenderingContext2D

// The paper's device: a split pupil above three breakers, cut out of a
// single disc of red ink. No part of the imprint touches a photograph.
function imprint(c: Press, x: number, y: number, radius: number): void {
  c.save()
  c.translate(x, y)
  c.scale(radius / 100, radius / 100)
  c.fillStyle = red
  c.beginPath()
  c.arc(0, 0, 100, 0, 2 * Math.PI)
  c.fill()
  c.clip()
  c.fillStyle = paper
  c.beginPath()
  c.moveTo(-77, -24)
  c.quadraticCurveTo(0, -111, 77, -24)
  c.quadraticCurveTo(0, 52, -77, -24)
  c.moveTo(0, -64)
  c.lineTo(14, -24)
  c.lineTo(0, 12)
  c.lineTo(-14, -24)
  c.fill('evenodd')
  for (let y = 32; y < 100; y += 26) {
    c.beginPath()
    c.moveTo(-105, y)
    c.bezierCurveTo(-22, y + 28, 23, y - 31, 105, y)
    c.lineTo(105, y + 12)
    c.bezierCurveTo(30, y - 8, -31, y + 42, -105, y + 12)
    c.fill()
  }
  c.restore()
}

// Fit the actual ink, not the em box. A substitution on a phone can change
// both the width and cap height of the condensed headline dramatically.
function banner(c: Press, text: string, x: number, y: number, w: number, h: number): void {
  const m = c.measureText(text)
  c.save()
  c.translate(x, y)
  c.scale(
    w / (m.actualBoundingBoxLeft + m.actualBoundingBoxRight),
    h / (m.actualBoundingBoxAscent + m.actualBoundingBoxDescent),
  )
  c.fillText(text, m.actualBoundingBoxLeft, m.actualBoundingBoxAscent)
  c.restore()
}

function masthead(c: Press, scene: SceneOptions, plates: Plate[]): void {
  const city = coasts[scene.district].name.toUpperCase()
  const preposition = scene.district === 'crown' ? 'IN' : 'AT'
  const names = new Set<string>()
  for (const { photo } of plates) if (photo.subject) names.add(subjectName(photo.subject, scene.titan))
  const span = (plates[plates.length - 1].photo.tick - plates[0].photo.tick) * STEP
  const who = names.size ? ` of ${[...names].join(' and ')}` : ''
  const interval = span === 1 ? 'one second' : `${span.toFixed(2)} seconds`

  c.save()
  imprint(c, 93, 164, 93)
  c.fillStyle = ink
  c.font = `bold 240px ${roman}`
  c.letterSpacing = '-9px'
  banner(c, 'The Breakwater', 221, 83, 1377, 163)
  c.fillRect(1639, 85, 3, 159)
  c.fillRect(0, 289, measure, 11)
  c.fillRect(0, 310, measure, 3)
  c.fillStyle = red
  c.font = display
  c.letterSpacing = '25px'
  banner(c, 'FIELD', 1681, 91, 239, 64)
  c.letterSpacing = '6px'
  banner(c, 'REPORT', 1681, 174, 239, 64)
  c.fillStyle = ink
  c.letterSpacing = '-2px'
  banner(c, `DUEL ${preposition} ${city}`, 0, 354, measure, 161)
  c.letterSpacing = '0px'
  c.textAlign = 'center'
  c.font = `italic 60px ${roman}`
  const deck = `Three street-level views${who}, ${interval} from first to last`
  c.fillText(deck, measure / 2, 594, measure - 12)
  c.restore()
}

function cutline(c: Press, scene: SceneOptions, { assignment, photo, aspect, x, y, w, h }: Plate): void {
  // The lens records magnification, not bearing. Convert the captured gate
  // to its horizontal angle of view, never the current viewport's angle.
  const angle = Math.round((2 * Math.atan(wideGate(aspect) * aspect / photo.zoom)) / DEG)
  const subject = photo.subject && subjectName(photo.subject, scene.titan)
  const range = photo.distance === undefined ? '' : `${Math.round(photo.distance)} m`
  const detail = [subject, range].filter(Boolean).join(' at ')
  const optics = `${photo.zoom.toFixed(1)}×   ·   ${angle}° horizontal view`
  const number = String(photo.serial).padStart(2, '0')
  const time = (photo.tick * STEP).toFixed(2)
  const full = w === measure

  c.save()
  c.translate(x, y + h)
  c.fillStyle = red
  c.font = `bold 34px ${sans}`
  c.letterSpacing = '3px'
  c.fillText(assignment.toUpperCase(), 0, 57, w * 0.41)
  c.textAlign = 'right'
  c.letterSpacing = '0px'
  c.fillStyle = ink
  c.font = `bold 32px ${sans}`
  c.fillText(`FRAME ${number}   /   ${time} s`, w, 57, w * 0.55)
  c.textAlign = 'left'
  c.font = `bold ${full ? 92 : 65}px ${roman}`
  c.fillText(photo.caption, 0, full ? 160 : 129, full ? w * 0.54 : w)
  c.fillStyle = '#323b3d'
  c.font = `38px ${sans}`
  if (full) c.textAlign = 'right'
  const line = detail ? `${detail}   ·   ${optics}` : optics
  c.fillText(line, full ? w : 0, full ? 157 : 193, full ? w * 0.43 : w)
  c.restore()
}

export async function frontPage(
  scene: SceneOptions,
  picks: Readonly<Record<Assignment, Exposure>>,
): Promise<Blob> {
  const { plates, height } = layout(picks)
  const canvas = new OffscreenCanvas(measure + 2 * margin, top + height + 170)
  const c = canvas.getContext('2d', { alpha: false })
  if (!c) throw new Error('Cannot open the newspaper print surface')
  try {
    c.fillStyle = paper
    c.fillRect(0, 0, canvas.width, canvas.height)
    c.translate(margin, 0)
    masthead(c, scene, plates)
    c.translate(0, top)
    c.imageSmoothingQuality = 'high'
    c.fillStyle = hairline
    // The album owns the URLs. Decode one at a time rather than pinning
    // three additional full-size bitmaps alongside the print surface.
    const image = new Image()
    for (const p of plates) {
      image.src = p.photo.url!
      await image.decode()
      if (p.x) c.fillRect(p.x - gutter / 2, p.y, 2, p.h + 193)
      if (p.y) c.fillRect(p.x, p.y - gutter / 2, p.w, 2)
      c.drawImage(image, p.x, p.y, p.w, p.h)
      cutline(c, scene, p)
    }
    c.translate(0, height)
    c.fillStyle = ink
    c.fillRect(0, 22, measure, 8)
    c.font = `bold 36px ${sans}`
    c.letterSpacing = '4px'
    c.fillText('ANIME CHAOS', 0, 100)
    c.textAlign = 'right'
    c.fillText(`${lights[scene.light].toUpperCase()} EDITION`, measure, 100)
    imprint(c, measure / 2, 87, 32)
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.965 })
  } finally {
    canvas.width = 0
  }
}
