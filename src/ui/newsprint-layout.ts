import { assignments, type Assignment, type Exposure } from '../core/reportage'

// Work in the live area inside the page margins. Size the columns to the
// negatives, not vice versa: every edge of each exposure goes to press.
export const measure = 1920
export const gutter = 56
const caption = 216

export interface Plate {
  assignment: Assignment
  photo: Exposure
  aspect: number
  x: number
  y: number
  w: number
  h: number
}

export function layout(picks: Readonly<Record<Assignment, Exposure>>) {
  const plates: Plate[] = assignments.map(assignment => {
    const photo = picks[assignment]
    return { assignment, photo, aspect: photo.width / photo.height, x: 0, y: 0, w: 0, h: 0 }
  })
  const lead = plates[0]
  const narrow = plates.reduce((a, b) => a.aspect <= b.aspect ? a : b)
  const span = plates.reduce((n, p) => n + p.aspect, 0)
  plates.sort((a, b) => a.photo.tick - b.photo.tick)

  // Justified row: a common print height makes the widths proportional to
  // aspect. Round at the joins rather than accumulating a rounding error.
  function row(group: Plate[], y: number, sum: number): number {
    const height = (measure - (group.length - 1) * gutter) / sum
    let x = 0
    for (const p of group) {
      p.x = Math.round(x)
      p.y = y
      x += height * p.aspect
      p.w = Math.round(x) - p.x
      p.h = Math.round(height)
      x += gutter
    }
    return y + Math.round(height) + caption
  }

  let height: number
  if (narrow.aspect >= 1.16) {
    // On a wide roll, lead with the unobstructed face, full measure.
    const pair = plates.filter(p => p !== lead)
    lead.w = measure
    lead.h = Math.round(measure / lead.aspect)
    height = row(pair, lead.h + caption + gutter, span - lead.aspect)
  } else if (span <= 1.95 && (measure - 2 * gutter) * narrow.aspect / span >= 480) {
    // Upright triptych, provided even the narrowest cutline has room.
    height = row(plates, 0, span)
  } else {
    // A rotation mid-roll or a squarer gate. Solve for equal column depths,
    // including the extra caption and gutter on the two-picture side.
    const [a, b] = plates.filter(p => p !== narrow)
    const depth = 1 / a.aspect + 1 / b.aspect
    const joint = caption + gutter
    const h = ((measure - gutter) * depth + joint) / (1 + narrow.aspect * depth)
    narrow.h = Math.round(h)
    narrow.w = Math.round(h * narrow.aspect)
    a.x = b.x = narrow.w + gutter
    a.w = b.w = measure - a.x
    a.h = Math.round(a.w / a.aspect)
    b.y = a.h + joint
    b.h = narrow.h - b.y
    height = narrow.h + caption
  }
  return { plates, height }
}
