// Pure geometry, smart snap guides, resize, rotation, alignment & distribution math
// for the Presentation & Slide Studio canvas. Fully unit-tested in Node 24.

export interface BoxRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PositionedBox extends BoxRect {
  id: string
  rotation?: number
}

export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

export type AlignKind = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'

export interface SnapGuide {
  orientation: 'vertical' | 'horizontal'
  /** Coordinate in slide pt (x for vertical, y for horizontal). */
  position: number
  /** Start extent along the perpendicular axis in slide pt. */
  from: number
  /** End extent along the perpendicular axis in slide pt. */
  to: number
  /** 'slide-center' renders magenta; 'object' renders mint/accent. */
  source: 'slide-center' | 'slide-margin' | 'object'
}

export interface SnapResult {
  x: number
  y: number
  dx: number
  dy: number
  snappedX: boolean
  snappedY: boolean
  guides: SnapGuide[]
}

export function roundPt(n: number): number {
  return Math.round(n * 100) / 100
}

export function normalizeAngleDeg(deg: number): number {
  let a = deg % 360
  if (a < 0) a += 360
  return Math.round(a * 10) / 10
}

export function boundingBoxOf(boxes: readonly BoxRect[]): BoxRect | null {
  if (boxes.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const b of boxes) {
    if (b.x < minX) minX = b.x
    if (b.y < minY) minY = b.y
    if (b.x + b.width > maxX) maxX = b.x + b.width
    if (b.y + b.height > maxY) maxY = b.y + b.height
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY)
  }
}

export function boxesIntersect(a: BoxRect, b: BoxRect): boolean {
  return (
    a.x <= b.x + b.width &&
    a.x + a.width >= b.x &&
    a.y <= b.y + b.height &&
    a.y + a.height >= b.y
  )
}

/**
 * Computes smart alignment & snap guides while dragging `moving` across a slide
 * of size `slideWidth × slideHeight` with other `candidates` on the slide.
 */
export function computeSnapGuides(
  moving: BoxRect,
  candidates: readonly BoxRect[],
  slideWidth: number,
  slideHeight: number,
  thresholdPt = 5
): SnapResult {
  const mLeft = moving.x
  const mCenter = moving.x + moving.width / 2
  const mRight = moving.x + moving.width

  const mTop = moving.y
  const mMid = moving.y + moving.height / 2
  const mBottom = moving.y + moving.height

  interface XTarget {
    pos: number
    source: SnapGuide['source']
    minY: number
    maxY: number
  }
  interface YTarget {
    pos: number
    source: SnapGuide['source']
    minX: number
    maxX: number
  }

  const marginX = Math.round(slideWidth * 0.0625) // 60pt on 960pt
  const marginY = Math.round(slideHeight * 0.0889) // ~48pt on 540pt

  const xTargets: XTarget[] = [
    { pos: slideWidth / 2, source: 'slide-center', minY: 0, maxY: slideHeight },
    { pos: 0, source: 'slide-margin', minY: 0, maxY: slideHeight },
    { pos: slideWidth, source: 'slide-margin', minY: 0, maxY: slideHeight },
    { pos: marginX, source: 'slide-margin', minY: 0, maxY: slideHeight },
    { pos: slideWidth - marginX, source: 'slide-margin', minY: 0, maxY: slideHeight }
  ]

  const yTargets: YTarget[] = [
    { pos: slideHeight / 2, source: 'slide-center', minX: 0, maxX: slideWidth },
    { pos: 0, source: 'slide-margin', minX: 0, maxX: slideWidth },
    { pos: slideHeight, source: 'slide-margin', minX: 0, maxX: slideWidth },
    { pos: marginY, source: 'slide-margin', minX: 0, maxX: slideWidth },
    { pos: slideHeight - marginY, source: 'slide-margin', minX: 0, maxX: slideWidth }
  ]

  for (const c of candidates) {
    xTargets.push(
      { pos: c.x, source: 'object', minY: c.y, maxY: c.y + c.height },
      { pos: c.x + c.width / 2, source: 'object', minY: c.y, maxY: c.y + c.height },
      { pos: c.x + c.width, source: 'object', minY: c.y, maxY: c.y + c.height }
    )
    yTargets.push(
      { pos: c.y, source: 'object', minX: c.x, maxX: c.x + c.width },
      { pos: c.y + c.height / 2, source: 'object', minX: c.x, maxX: c.x + c.width },
      { pos: c.y + c.height, source: 'object', minX: c.x, maxX: c.x + c.width }
    )
  }

  let bestDx = 0
  let bestAbsDx = thresholdPt + 0.001
  let bestXTarget: XTarget | null = null

  for (const anchor of [mCenter, mLeft, mRight]) {
    for (const t of xTargets) {
      // Slide margins only snap outer edges, whereas slide center & object anchors snap all
      if (t.source === 'slide-margin' && anchor === mCenter) continue
      const delta = t.pos - anchor
      const abs = Math.abs(delta)
      if (abs <= thresholdPt && abs < bestAbsDx - 0.001) {
        bestAbsDx = abs
        bestDx = delta
        bestXTarget = t
      }
    }
  }

  let bestDy = 0
  let bestAbsDy = thresholdPt + 0.001
  let bestYTarget: YTarget | null = null

  for (const anchor of [mMid, mTop, mBottom]) {
    for (const t of yTargets) {
      if (t.source === 'slide-margin' && anchor === mMid) continue
      const delta = t.pos - anchor
      const abs = Math.abs(delta)
      if (abs <= thresholdPt && abs < bestAbsDy - 0.001) {
        bestAbsDy = abs
        bestDy = delta
        bestYTarget = t
      }
    }
  }

  const finalX = roundPt(moving.x + (bestXTarget ? bestDx : 0))
  const finalY = roundPt(moving.y + (bestYTarget ? bestDy : 0))
  const guides: SnapGuide[] = []

  if (bestXTarget) {
    const fromY =
      bestXTarget.source === 'object'
        ? Math.min(finalY, bestXTarget.minY) - 8
        : 0
    const toY =
      bestXTarget.source === 'object'
        ? Math.max(finalY + moving.height, bestXTarget.maxY) + 8
        : slideHeight
    guides.push({
      orientation: 'vertical',
      position: roundPt(bestXTarget.pos),
      from: Math.max(0, roundPt(fromY)),
      to: Math.min(slideHeight, roundPt(toY)),
      source: bestXTarget.source
    })
  }

  if (bestYTarget) {
    const fromX =
      bestYTarget.source === 'object'
        ? Math.min(finalX, bestYTarget.minX) - 8
        : 0
    const toX =
      bestYTarget.source === 'object'
        ? Math.max(finalX + moving.width, bestYTarget.maxX) + 8
        : slideWidth
    guides.push({
      orientation: 'horizontal',
      position: roundPt(bestYTarget.pos),
      from: Math.max(0, roundPt(fromX)),
      to: Math.min(slideWidth, roundPt(toX)),
      source: bestYTarget.source
    })
  }

  return {
    x: finalX,
    y: finalY,
    dx: bestXTarget ? roundPt(bestDx) : 0,
    dy: bestYTarget ? roundPt(bestDy) : 0,
    snappedX: bestXTarget !== null,
    snappedY: bestYTarget !== null,
    guides
  }
}

/**
 * Computes resized bounding box for any of the 8 handles (`nw`..`w`),
 * supporting Shift aspect-ratio lock and minimum dimensions.
 */
export function resizeBoxWithHandle(
  initial: BoxRect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  opts: {
    lockAspect?: boolean
    minWidth?: number
    minHeight?: number
    rotationDeg?: number
  } = {}
): BoxRect {
  const minW = opts.minWidth ?? 16
  const minH = opts.minHeight ?? 12

  // Project screen delta into element-local axes when rotated
  let ldx = dx
  let ldy = dy
  if (opts.rotationDeg) {
    const rad = (-opts.rotationDeg * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    ldx = dx * cos - dy * sin
    ldy = dx * sin + dy * cos
  }

  let left = initial.x
  let top = initial.y
  let right = initial.x + initial.width
  let bottom = initial.y + initial.height

  const movesLeft = handle === 'nw' || handle === 'w' || handle === 'sw'
  const movesRight = handle === 'ne' || handle === 'e' || handle === 'se'
  const movesTop = handle === 'nw' || handle === 'n' || handle === 'ne'
  const movesBottom = handle === 'sw' || handle === 's' || handle === 'se'

  if (movesLeft) left = Math.min(right - minW, left + ldx)
  if (movesRight) right = Math.max(left + minW, right + ldx)
  if (movesTop) top = Math.min(bottom - minH, top + ldy)
  if (movesBottom) bottom = Math.max(top + minH, bottom + ldy)

  let width = right - left
  let height = bottom - top

  if (opts.lockAspect && initial.width > 0 && initial.height > 0) {
    const ratio = initial.width / initial.height
    if (handle === 'e' || handle === 'w') {
      height = Math.max(minH, width / ratio)
      const cy = initial.y + initial.height / 2
      top = cy - height / 2
    } else if (handle === 'n' || handle === 's') {
      width = Math.max(minW, height * ratio)
      const cx = initial.x + initial.width / 2
      left = cx - width / 2
    } else {
      // Corner handle: pick dominant scale factor
      const scaleW = width / initial.width
      const scaleH = height / initial.height
      const scale = Math.max(scaleW, scaleH)
      width = Math.max(minW, initial.width * scale)
      height = Math.max(minH, initial.height * scale)
      if (movesLeft) left = right - width
      if (movesTop) top = bottom - height
    }
  }

  return {
    x: roundPt(left),
    y: roundPt(top),
    width: roundPt(width),
    height: roundPt(height)
  }
}

/**
 * Computes rotation angle in degrees (`0..360`, where straight up = `0°`)
 * from element center to pointer, optionally snapping to 15° increments.
 */
export function computeRotationAngle(
  centerX: number,
  centerY: number,
  pointerX: number,
  pointerY: number,
  snap15 = false
): number {
  const rad = Math.atan2(pointerX - centerX, -(pointerY - centerY))
  let deg = (rad * 180) / Math.PI
  if (deg < 0) deg += 360
  if (snap15) {
    deg = Math.round(deg / 15) * 15
  }
  return normalizeAngleDeg(deg)
}

/**
 * Aligns 1 element relative to the slide stage, or 2+ elements relative to their shared bounds.
 */
export function alignBoxes<T extends PositionedBox>(
  boxes: readonly T[],
  kind: AlignKind,
  slideWidth: number,
  slideHeight: number
): Map<string, { x: number; y: number }> {
  const updates = new Map<string, { x: number; y: number }>()
  if (boxes.length === 0) return updates

  const ref: BoxRect =
    boxes.length === 1
      ? { x: 0, y: 0, width: slideWidth, height: slideHeight }
      : (boundingBoxOf(boxes) ?? { x: 0, y: 0, width: slideWidth, height: slideHeight })

  for (const b of boxes) {
    let x = b.x
    let y = b.y
    switch (kind) {
      case 'left':
        x = ref.x
        break
      case 'center':
        x = ref.x + (ref.width - b.width) / 2
        break
      case 'right':
        x = ref.x + ref.width - b.width
        break
      case 'top':
        y = ref.y
        break
      case 'middle':
        y = ref.y + (ref.height - b.height) / 2
        break
      case 'bottom':
        y = ref.y + ref.height - b.height
        break
    }
    updates.set(b.id, { x: roundPt(x), y: roundPt(y) })
  }
  return updates
}

/**
 * Distributes 3+ elements evenly along the horizontal or vertical axis.
 */
export function distributeBoxes<T extends PositionedBox>(
  boxes: readonly T[],
  axis: 'horizontal' | 'vertical'
): Map<string, { x: number; y: number }> {
  const updates = new Map<string, { x: number; y: number }>()
  if (boxes.length < 3) return updates

  if (axis === 'horizontal') {
    const sorted = [...boxes].sort((a, b) => a.x - b.x)
    const minX = sorted[0].x
    const maxRight = Math.max(...sorted.map((b) => b.x + b.width))
    const totalWidths = sorted.reduce((acc, b) => acc + b.width, 0)
    const gap = (maxRight - minX - totalWidths) / (sorted.length - 1)
    let cursor = minX
    for (const b of sorted) {
      updates.set(b.id, { x: roundPt(cursor), y: b.y })
      cursor += b.width + gap
    }
  } else {
    const sorted = [...boxes].sort((a, b) => a.y - b.y)
    const minY = sorted[0].y
    const maxBottom = Math.max(...sorted.map((b) => b.y + b.height))
    const totalHeights = sorted.reduce((acc, b) => acc + b.height, 0)
    const gap = (maxBottom - minY - totalHeights) / (sorted.length - 1)
    let cursor = minY
    for (const b of sorted) {
      updates.set(b.id, { x: b.x, y: roundPt(cursor) })
      cursor += b.height + gap
    }
  }
  return updates
}
