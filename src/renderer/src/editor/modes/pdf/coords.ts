// Pure coordinate, rotation, rectangle-merging, and Bezier ink geometry helpers.
// Matches PDF.js PageViewport & @cantoo/pdf-lib MediaBox user-space conventions across 0/90/180/270 deg.

import type {
  NormalizedPoint,
  NormalizedRect,
  PageRotation,
  PdfPageDescriptor
} from './types.ts'

export function normalizeRotation(deg: number): PageRotation {
  const mod = ((Math.round(deg / 90) * 90) % 360 + 360) % 360
  if (mod === 90 || mod === 180 || mod === 270) return mod
  return 0
}

export function effectivePageRotation(
  page: Pick<PdfPageDescriptor, 'baseRotation' | 'deltaRotation'>
): PageRotation {
  return normalizeRotation(page.baseRotation + page.deltaRotation)
}

export function displayedPageSizePt(
  page: Pick<PdfPageDescriptor, 'widthPt' | 'heightPt' | 'baseRotation' | 'deltaRotation'>
): { widthPt: number; heightPt: number } {
  const rot = effectivePageRotation(page)
  if (rot === 90 || rot === 270) {
    return { widthPt: page.heightPt, heightPt: page.widthPt }
  }
  return { widthPt: page.widthPt, heightPt: page.heightPt }
}

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.max(0, Math.min(1, v))
}

/**
 * Maps a visual top-left normalized point (u, v) on a page displayed at `rotation` CW
 * into 0-degree intrinsic top-left normalized coordinates (nx, ny).
 *
 * Intrinsic (nx, ny) relates to unrotated PDF MediaBox (X, Y) via:
 *   X = mb.x + nx * mb.width
 *   Y = mb.y + (1 - ny) * mb.height
 */
export function visualToIntrinsicPoint(
  u: number,
  v: number,
  rotation: PageRotation
): NormalizedPoint {
  switch (rotation) {
    case 0:
      return { x: u, y: v }
    case 90:
      // Visual TL -> PDF (0,0) => nx=0, ny=1; Visual TR -> PDF (0,H) => nx=0, ny=0; Visual BL -> PDF (W,0) => nx=1, ny=1
      return { x: v, y: 1 - u }
    case 180:
      return { x: 1 - u, y: 1 - v }
    case 270:
      // Visual TL -> PDF (W,H) => nx=1, ny=0; Visual TR -> PDF (W,0) => nx=1, ny=1; Visual BL -> PDF (0,H) => nx=0, ny=0
      return { x: 1 - v, y: u }
  }
}

/**
 * Maps a 0-degree intrinsic top-left normalized point (nx, ny)
 * into visual top-left normalized coordinates (u, v) at `rotation` CW.
 */
export function intrinsicToVisualPoint(
  nx: number,
  ny: number,
  rotation: PageRotation
): NormalizedPoint {
  switch (rotation) {
    case 0:
      return { x: nx, y: ny }
    case 90:
      return { x: 1 - ny, y: nx }
    case 180:
      return { x: 1 - nx, y: 1 - ny }
    case 270:
      return { x: ny, y: 1 - nx }
  }
}

export function visualToIntrinsicRect(
  rect: NormalizedRect,
  rotation: PageRotation
): NormalizedRect {
  const c1 = visualToIntrinsicPoint(rect.x, rect.y, rotation)
  const c2 = visualToIntrinsicPoint(rect.x + rect.w, rect.y + rect.h, rotation)
  const minX = Math.min(c1.x, c2.x)
  const maxX = Math.max(c1.x, c2.x)
  const minY = Math.min(c1.y, c2.y)
  const maxY = Math.max(c1.y, c2.y)
  return {
    x: clamp01(minX),
    y: clamp01(minY),
    w: Math.max(0.001, Math.min(1 - clamp01(minX), maxX - minX)),
    h: Math.max(0.001, Math.min(1 - clamp01(minY), maxY - minY))
  }
}

export function intrinsicToVisualRect(
  rect: NormalizedRect,
  rotation: PageRotation
): NormalizedRect {
  const c1 = intrinsicToVisualPoint(rect.x, rect.y, rotation)
  const c2 = intrinsicToVisualPoint(rect.x + rect.w, rect.y + rect.h, rotation)
  const minX = Math.min(c1.x, c2.x)
  const maxX = Math.max(c1.x, c2.x)
  const minY = Math.min(c1.y, c2.y)
  const maxY = Math.max(c1.y, c2.y)
  return {
    x: minX,
    y: minY,
    w: Math.max(0.0005, maxX - minX),
    h: Math.max(0.0005, maxY - minY)
  }
}

export interface PdfBox {
  x: number
  y: number
  width: number
  height: number
}

/** Converts a 0-deg intrinsic normalized rect into bottom-left PDF user-space points. */
export function intrinsicRectToPdfBox(rect: NormalizedRect, mediaBox: PdfBox): PdfBox {
  const x = mediaBox.x + rect.x * mediaBox.width
  const topY = mediaBox.y + (1 - rect.y) * mediaBox.height
  const width = rect.w * mediaBox.width
  const height = rect.h * mediaBox.height
  return {
    x,
    y: topY - height,
    width,
    height
  }
}

/** Converts a 0-deg intrinsic normalized point into bottom-left PDF user-space points. */
export function intrinsicPointToPdf(
  pt: NormalizedPoint,
  mediaBox: PdfBox
): { x: number; y: number } {
  return {
    x: mediaBox.x + pt.x * mediaBox.width,
    y: mediaBox.y + (1 - pt.y) * mediaBox.height
  }
}

/**
 * Converts a raw PDF annotation `/Rect [x1, y1, x2, y2]` (in unrotated PDF user space)
 * into a visual top-left normalized rect `[0..1]` for the page's current `rotation`.
 */
export function pdfRectToVisualNormalized(
  pdfRect: readonly number[],
  mediaBox: PdfBox,
  rotation: PageRotation
): NormalizedRect {
  const xMin = Math.min(pdfRect[0] ?? 0, pdfRect[2] ?? 0)
  const xMax = Math.max(pdfRect[0] ?? 0, pdfRect[2] ?? 0)
  const yMin = Math.min(pdfRect[1] ?? 0, pdfRect[3] ?? 0)
  const yMax = Math.max(pdfRect[1] ?? 0, pdfRect[3] ?? 0)

  const bw = mediaBox.width || 1
  const bh = mediaBox.height || 1

  const intrinsic: NormalizedRect = {
    x: (xMin - mediaBox.x) / bw,
    y: 1 - (yMax - mediaBox.y) / bh,
    w: Math.max(0, (xMax - xMin) / bw),
    h: Math.max(0, (yMax - yMin) / bh)
  }
  return intrinsicToVisualRect(intrinsic, rotation)
}

export interface ClientBox {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Merges adjacent or overlapping selection ClientRects that lie on the same text line
 * so multi-span PDF text selections create clean, continuous highlight strips.
 */
export function mergeClientRectsOnLines(rawRects: readonly ClientBox[]): ClientBox[] {
  const valid = rawRects.filter((r) => r.width > 0.5 && r.height > 0.5)
  if (valid.length <= 1) return valid.map((r) => ({ ...r }))

  const sorted = valid
    .map((r) => ({ ...r }))
    .sort((a, b) => {
      const midDiff = a.top + a.height * 0.5 - (b.top + b.height * 0.5)
      if (Math.abs(midDiff) > Math.min(a.height, b.height) * 0.45) return midDiff
      return a.left - b.left
    })

  const merged: ClientBox[] = []
  for (const cur of sorted) {
    const last = merged[merged.length - 1]
    if (!last) {
      merged.push(cur)
      continue
    }
    const minH = Math.min(last.height, cur.height)
    const sameLine =
      Math.abs(last.top + last.height * 0.5 - (cur.top + cur.height * 0.5)) <= minH * 0.5
    const horizGap = cur.left - (last.left + last.width)
    if (sameLine && horizGap <= Math.max(4, minH * 0.35)) {
      const top = Math.min(last.top, cur.top)
      const bottom = Math.max(last.top + last.height, cur.top + cur.height)
      const left = Math.min(last.left, cur.left)
      const right = Math.max(last.left + last.width, cur.left + cur.width)
      last.left = left
      last.top = top
      last.width = right - left
      last.height = bottom - top
    } else {
      merged.push(cur)
    }
  }
  return merged
}

export function computeStrokeBounds(
  strokes: readonly (readonly NormalizedPoint[])[],
  padNorm = 0.006
): NormalizedRect {
  let minX = 1
  let minY = 1
  let maxX = 0
  let maxY = 0
  let count = 0
  for (const stroke of strokes) {
    for (const pt of stroke) {
      minX = Math.min(minX, pt.x)
      minY = Math.min(minY, pt.y)
      maxX = Math.max(maxX, pt.x)
      maxY = Math.max(maxY, pt.y)
      count++
    }
  }
  if (count === 0) return { x: 0, y: 0, w: 0.01, h: 0.01 }
  const x = clamp01(minX - padNorm)
  const y = clamp01(minY - padNorm)
  const r = clamp01(maxX + padNorm)
  const b = clamp01(maxY + padNorm)
  return {
    x,
    y,
    w: Math.max(0.004, r - x),
    h: Math.max(0.004, b - y)
  }
}

/** Builds a smooth quadratic-midpoint Bezier SVG path (`d`) from a sequence of points. */
export function smoothInkSvgPath(points: readonly { x: number; y: number }[]): string {
  if (points.length === 0) return ''
  const fmt = (n: number): string => (Math.round(n * 100) / 100).toString()
  if (points.length === 1) {
    const p = points[0]
    return `M ${fmt(p.x)} ${fmt(p.y)} L ${fmt(p.x + 0.1)} ${fmt(p.y + 0.1)}`
  }
  if (points.length === 2) {
    return `M ${fmt(points[0].x)} ${fmt(points[0].y)} L ${fmt(points[1].x)} ${fmt(points[1].y)}`
  }
  const parts: string[] = [`M ${fmt(points[0].x)} ${fmt(points[0].y)}`]
  for (let i = 1; i < points.length - 1; i++) {
    const cur = points[i]
    const next = points[i + 1]
    const mx = (cur.x + next.x) * 0.5
    const my = (cur.y + next.y) * 0.5
    parts.push(`Q ${fmt(cur.x)} ${fmt(cur.y)} ${fmt(mx)} ${fmt(my)}`)
  }
  const last = points[points.length - 1]
  parts.push(`L ${fmt(last.x)} ${fmt(last.y)}`)
  return parts.join(' ')
}

/** Chaikin corner-cutting smoothing for baking silky vector ink strokes into PDF streams. */
export function subdivideSmoothStroke(
  points: readonly NormalizedPoint[],
  iterations = 2
): NormalizedPoint[] {
  if (points.length < 3 || iterations <= 0) return points.map((p) => ({ x: p.x, y: p.y }))
  let cur = points.map((p) => ({ x: p.x, y: p.y }))
  for (let it = 0; it < iterations; it++) {
    if (cur.length > 260) break
    const next: NormalizedPoint[] = [cur[0]]
    for (let i = 0; i < cur.length - 1; i++) {
      const p0 = cur[i]
      const p1 = cur[i + 1]
      next.push(
        { x: 0.75 * p0.x + 0.25 * p1.x, y: 0.75 * p0.y + 0.25 * p1.y },
        { x: 0.25 * p0.x + 0.75 * p1.x, y: 0.25 * p0.y + 0.75 * p1.y }
      )
    }
    next.push(cur[cur.length - 1])
    cur = next
  }
  return cur
}
