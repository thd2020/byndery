// Generates crisp 24-bit Windows BMP brand art for the NSIS installer wizard:
//   - packaging/assets/sidebar.bmp            (164x314, Welcome & Finish sidebar)
//   - packaging/assets/header.bmp             (150x57,  Installer page header)
//   - packaging/assets/uninstaller-header.bmp (150x57,  Uninstaller page header)
//
// Zero external dependencies: renders 4x4 supersampled SDF vector geometry in
// byndery's Holarky plum (#5B3593) + emerald mint (#1D9470 / #2BB68B) visual
// language and writes standard uncompressed 24-bit BGR Windows BMP files.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const outDir = join(root, 'packaging', 'assets')

const clamp = (v, lo = 0, hi = 1) => (v < lo ? lo : v > hi ? hi : v)
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0))
  return t * t * (3 - 2 * t)
}
const mix = (a, b, t) => a + (b - a) * t
const mixRgb = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]

function blendOver(dst, src, alpha) {
  const a = clamp(alpha)
  return [
    dst[0] * (1 - a) + src[0] * a,
    dst[1] * (1 - a) + src[1] * a,
    dst[2] * (1 - a) + src[2] * a
  ]
}

// Signed distance to a convex polygon given in clockwise order (screen coords: y down).
function sdConvexPoly(px, py, pts) {
  let maxDist = -Infinity
  let minSq = Infinity
  let inside = true
  for (let i = 0; i < pts.length; i++) {
    const [ax, ay] = pts[i]
    const [bx, by] = pts[(i + 1) % pts.length]
    const ex = bx - ax
    const ey = by - ay
    const wx = px - ax
    const wy = py - ay
    // Outward normal for CW polygon in y-down screen coordinates is (ey, -ex).
    const cross = ex * wy - ey * wx
    if (cross < 0) inside = false
    const eLenSq = ex * ex + ey * ey
    const t = clamp((wx * ex + wy * ey) / eLenSq)
    const dx = wx - ex * t
    const dy = wy - ey * t
    const dSq = dx * dx + dy * dy
    if (dSq < minSq) minSq = dSq
    const signedEdge = -cross / Math.sqrt(eLenSq)
    if (signedEdge > maxDist) maxDist = signedEdge
  }
  const dist = Math.sqrt(minSq)
  return inside ? -dist : dist
}

// Signed distance to an axis-aligned rounded box centered at (cx, cy).
function sdRoundBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r)
  const qy = Math.abs(py - cy) - (hh - r)
  const ox = Math.max(qx, 0)
  const oy = Math.max(qy, 0)
  return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(qx, qy), 0) - r
}

// Signed distance to a circle centered at (cx, cy).
function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r
}

// Signed distance to a line segment from (ax, ay) to (bx, by).
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax
  const pay = py - ay
  const bax = bx - ax
  const bay = by - ay
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay))
  return Math.hypot(pax - bax * h, pay - bay * h)
}

// Approximate signed distance to an ellipse centered at (cx, cy) with radii (rx, ry).
function sdEllipse(px, py, cx, cy, rx, ry) {
  const nx = (px - cx) / rx
  const ny = (py - cy) / ry
  const k0 = Math.hypot(nx, ny)
  if (k0 < 1e-6) return -Math.min(rx, ry)
  const k1 = Math.hypot(nx / rx, ny / ry)
  return (k0 * (k0 - 1)) / k1
}

// Evaluates the iconic byndery slanted `b` mark in normalized [0, 1] x [0, 1] coordinates.
// Returns { stemCov, loopCov } in [0, 1] for crisp layered compositing.
function sampleBynderyMark(u, v, pxScale) {
  const aa = 1.0 / Math.max(pxScale, 16)

  // Slanted vertical plum stem (matching README.assets/byndery-icon.png geometry).
  const stemPoly = [
    [0.370, 0.214],
    [0.484, 0.162],
    [0.342, 0.836],
    [0.240, 0.836]
  ]
  const dStem = sdConvexPoly(u, v, stemPoly)

  // Right-hand outlined mint loop: a smooth curved ribbon tucked behind the stem
  // and ending cleanly with a matching slanted cut along the bottom-left.
  const cx = 0.536
  const cy = 0.598
  const dOuter = sdEllipse(u, v, cx, cy, 0.220, 0.198)
  const dInner = sdEllipse(u, v, cx - 0.014, cy + 0.004, 0.132, 0.112)
  // Ring band: inside outer ellipse AND outside inner ellipse.
  let dBand = Math.max(dOuter, -dInner)

  // Unit vector pointing perpendicular-RIGHT of the slanted stem (~12 deg lean).
  const leanDx = 0.484 - 0.342
  const leanDy = 0.162 - 0.836
  const leanLen = Math.hypot(leanDx, leanDy)
  const rx = -leanDy / leanLen // > 0 (points right)
  const ry = leanDx / leanLen  // > 0 (slightly down-right)

  // Keep only the portion of the loop emerging to the right of the stem interior.
  const stemRight = (u - 0.365) * rx + (v - 0.520) * ry
  dBand = Math.max(dBand, -stemRight)

  // Cut the lower-left opening notch (v > 0.605 AND left of slanted foot line)
  // so the lower ribbon arm terminates cleanly parallel to the stem.
  const footRight = (u - 0.456) * rx + (v - 0.748) * ry
  const dNotch = Math.max(0.605 - v, footRight)
  dBand = Math.max(dBand, -dNotch)

  // Outlined ribbon stroke: contour of `dBand` with crisp uniform stroke width.
  const strokeHalf = 0.0175
  const dLoopOutline = Math.abs(dBand) - strokeHalf

  const stemCov = 1 - smoothstep(-aa, aa, dStem)
  // Stem sits cleanly in front of the loop where they meet.
  const loopCov = (1 - smoothstep(-aa, aa, dLoopOutline)) * (1 - stemCov)
  return { stemCov, loopCov }
}

// 4x4 stratified supersampling renderer -> 24-bit Windows BMP buffer.
function renderBmp(width, height, samplePixel) {
  const rowStride = (width * 3 + 3) & ~3
  const pixelBytes = rowStride * height
  const headerSize = 14 + 40
  const fileSize = headerSize + pixelBytes
  const buf = Buffer.alloc(fileSize)

  // BITMAPFILEHEADER (14 bytes)
  buf.write('BM', 0, 2, 'ascii')
  buf.writeUInt32LE(fileSize, 2)
  buf.writeUInt16LE(0, 6)
  buf.writeUInt16LE(0, 8)
  buf.writeUInt32LE(headerSize, 10)

  // BITMAPINFOHEADER (40 bytes)
  buf.writeUInt32LE(40, 14) // biSize
  buf.writeInt32LE(width, 18) // biWidth
  buf.writeInt32LE(height, 22) // biHeight (>0 = bottom-up DIB)
  buf.writeUInt16LE(1, 26) // biPlanes
  buf.writeUInt16LE(24, 28) // biBitCount (24-bit RGB)
  buf.writeUInt32LE(0, 30) // biCompression (BI_RGB)
  buf.writeUInt32LE(pixelBytes, 34) // biSizeImage
  buf.writeInt32LE(3780, 38) // biXPelsPerMeter (~96 DPI)
  buf.writeInt32LE(3780, 42) // biYPelsPerMeter (~96 DPI)
  buf.writeUInt32LE(0, 46) // biClrUsed
  buf.writeUInt32LE(0, 50) // biClrImportant

  const offsets = [0.125, 0.375, 0.625, 0.875]

  for (let y = 0; y < height; y++) {
    // Windows bottom-up BMP stores row (height - 1) first.
    const rowOffset = headerSize + (height - 1 - y) * rowStride
    for (let x = 0; x < width; x++) {
      let r = 0
      let g = 0
      let b = 0
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const [sr, sg, sb] = samplePixel(x + offsets[sx], y + offsets[sy], width, height)
          r += sr
          g += sg
          b += sb
        }
      }
      const idx = rowOffset + x * 3
      buf[idx] = Math.round(clamp(b / 16) * 255)
      buf[idx + 1] = Math.round(clamp(g / 16) * 255)
      buf[idx + 2] = Math.round(clamp(r / 16) * 255)
    }
  }
  return buf
}

// Palette constants (normalized [0..1] RGB)
const C_OBSIDIAN_DEEP = [0x12 / 255, 0x10 / 255, 0x19 / 255]
const C_OBSIDIAN_TOP = [0x1f / 255, 0x18 / 255, 0x31 / 255]
const C_PLUM = [0x5b / 255, 0x35 / 255, 0x93 / 255]
const C_PLUM_BRIGHT = [0x82 / 255, 0x57 / 255, 0xc4 / 255]
const C_MINT = [0x1d / 255, 0x94 / 255, 0x70 / 255]
const C_MINT_BRIGHT = [0x33 / 255, 0xc7 / 255, 0x99 / 255]
const C_IVORY = [0xf5 / 255, 0xf3 / 255, 0xee / 255]
const C_IVORY_BORDER = [0xe0 / 255, 0xdb / 255, 0xd2 / 255]
const C_WHITE = [1, 1, 1]
const C_SOFT_PLUM_TINT = [0xf2 / 255, 0xee / 255, 0xfa / 255]
const C_SOFT_MINT_TINT = [0xe8 / 255, 0xf6 / 255, 0xf1 / 255]
const C_MUTED_PLUM = [0x52 / 255, 0x49 / 255, 0x62 / 255]
const C_MUTED_MINT = [0x5d / 255, 0x85 / 255, 0x7a / 255]
const C_MUTED_AMBER = [0xc4 / 255, 0x7b / 255, 0x42 / 255]

// 1. Sidebar bitmap: 164 x 314 (Welcome & Finish pages)
function sampleSidebar(x, y, w, h) {
  const nx = x / w
  const ny = y / h

  // Rich vertical-diagonal obsidian-plum gradient.
  let col = mixRgb(C_OBSIDIAN_TOP, C_OBSIDIAN_DEEP, clamp(ny * 0.85 + (1 - nx) * 0.2))

  // Ambient plum studio glow behind upper emblem.
  const dPlumGlow = Math.hypot((nx - 0.34) * 1.15, (ny - 0.24) * 1.5)
  col = blendOver(col, C_PLUM, Math.exp(-dPlumGlow * dPlumGlow * 4.2) * 0.36)

  // Ambient mint accent glow along lower-right architectural card.
  const dMintGlow = Math.hypot((nx - 0.78) * 1.1, (ny - 0.68) * 1.4)
  col = blendOver(col, C_MINT_BRIGHT, Math.exp(-dMintGlow * dMintGlow * 5.0) * 0.22)

  // Subtle geometric dot-matrix pattern (architectural terminal canvas feel).
  const gx = ((x - 10) % 14 + 14) % 14 - 7
  const gy = ((y - 10) % 14 + 14) % 14 - 7
  const dotD = Math.hypot(gx, gy) - 0.65
  const dotMask = (1 - smoothstep(-0.35, 0.35, dotD)) * smoothstep(0.05, 0.92, ny) * (1 - smoothstep(0.86, 0.98, ny))
  col = blendOver(col, C_WHITE, dotMask * 0.055)

  // Top plum-to-mint hairline accent bar (3px tall).
  if (y < 3.5) {
    const barCol = mixRgb(C_PLUM_BRIGHT, C_MINT_BRIGHT, nx)
    col = blendOver(col, barCol, 1 - smoothstep(2.4, 3.2, y))
  }

  // Hero squircle emblem tile holding the iconic byndery mark.
  const tileCx = 82
  const tileCy = 84
  const tileHalf = 38
  const tileR = 14
  const dTile = sdRoundBox(x, y, tileCx, tileCy, tileHalf, tileHalf, tileR)

  // Soft drop shadow beneath tile.
  const dShadow = sdRoundBox(x, y, tileCx, tileCy + 5, tileHalf + 1, tileHalf + 1, tileR + 1)
  col = blendOver(col, [0.03, 0.02, 0.06], (1 - smoothstep(-2, 14, dShadow)) * 0.45)

  // Warm ivory emblem card surface + crisp rim.
  const tileCov = 1 - smoothstep(-0.7, 0.7, dTile)
  if (tileCov > 0) {
    const tileGrad = mixRgb([0xf9 / 255, 0xf8 / 255, 0xf5 / 255], [0xef / 255, 0xec / 255, 0xe4 / 255], clamp((y - (tileCy - tileHalf)) / (tileHalf * 2)))
    col = blendOver(col, tileGrad, tileCov)
  }
  const tileBorder = 1 - smoothstep(0, 1.0, Math.abs(dTile) - 0.35)
  col = blendOver(col, C_WHITE, tileBorder * 0.42)

  // Render the byndery `b` mark inside the ivory squircle.
  const markSize = 70
  const u = (x - (tileCx - markSize / 2)) / markSize
  const v = (y - (tileCy - markSize / 2)) / markSize
  if (u > -0.1 && u < 1.1 && v > -0.1 && v < 1.1) {
    const { stemCov, loopCov } = sampleBynderyMark(u, v, markSize)
    if (stemCov > 0) {
      const stemColor = mixRgb(C_PLUM_BRIGHT, C_PLUM, clamp((v - 0.16) / 0.68))
      col = blendOver(col, stemColor, stemCov)
    }
    if (loopCov > 0) {
      const loopColor = mixRgb(C_MINT_BRIGHT, C_MINT, clamp((v - 0.38) / 0.42))
      col = blendOver(col, loopColor, loopCov)
    }
  }

  // Minimalist split-pane workspace card motif (terminal + markdown document) below emblem.
  const cardCx = 82
  const cardCy = 204
  const cardHw = 58
  const cardHh = 44
  const dCard = sdRoundBox(x, y, cardCx, cardCy, cardHw, cardHh, 8)
  const cardCov = 1 - smoothstep(-0.7, 0.7, dCard)
  if (cardCov > 0) {
    const cardFill = mixRgb([0x1c / 255, 0x19 / 255, 0x28 / 255], [0x15 / 255, 0x13 / 255, 0x1e / 255], clamp((y - (cardCy - cardHh)) / (cardHh * 2)))
    col = blendOver(col, cardFill, cardCov * 0.92)

    // Titlebar strip at top of mini window card.
    const tbY = cardCy - cardHh + 13
    if (y < tbY + 1) {
      col = blendOver(col, [0x24 / 255, 0x20 / 255, 0x33 / 255], cardCov * (1 - smoothstep(tbY - 0.6, tbY + 0.6, y)) * 0.85)
    }
    // Hairline divider under mini titlebar.
    const dTbLine = Math.abs(y - tbY) - 0.35
    col = blendOver(col, C_WHITE, cardCov * (1 - smoothstep(-0.4, 0.4, dTbLine)) * 0.12)

    // 3 subtle window dots in top-left of mini card.
    const dotY = cardCy - cardHh + 6.5
    const dotColors = [
      [0x82 / 255, 0x57 / 255, 0xc4 / 255],
      [0x33 / 255, 0xc7 / 255, 0x99 / 255],
      [0x56 / 255, 0x53 / 255, 0x68 / 255]
    ]
    for (let i = 0; i < 3; i++) {
      const dd = sdCircle(x, y, cardCx - cardHw + 10 + i * 7.5, dotY, 2.0)
      col = blendOver(col, dotColors[i], (1 - smoothstep(-0.5, 0.5, dd)) * 0.85)
    }

    // Vertical split pane divider inside mini card (left: terminal, right: markdown).
    const splitX = cardCx + 4
    if (y > tbY) {
      const dSplit = Math.abs(x - splitX) - 0.35
      col = blendOver(col, C_WHITE, cardCov * (1 - smoothstep(-0.4, 0.4, dSplit)) * 0.1)
    }

    // Left pane: crisp mint terminal chevron `>_` and prompt lines.
    const lx = cardCx - cardHw + 11
    const ly = tbY + 14
    const dChev1 = sdSegment(x, y, lx, ly - 3.5, lx + 4.5, ly) - 0.9
    const dChev2 = sdSegment(x, y, lx + 4.5, ly, lx, ly + 3.5) - 0.9
    const dCursor = sdRoundBox(x, y, lx + 12, ly + 2.8, 3.6, 0.9, 0.4)
    col = blendOver(col, C_MINT_BRIGHT, 1 - smoothstep(-0.45, 0.45, Math.min(dChev1, dChev2)))
    col = blendOver(col, C_MINT_BRIGHT, (1 - smoothstep(-0.45, 0.45, dCursor)) * 0.78)

    // Terminal output bars.
    const tBars = [
      [lx + 14, ly + 13, 14, 1.4, [0x92 / 255, 0x8f / 255, 0xa8 / 255], 0.55],
      [lx + 20, ly + 22, 20, 1.4, [0x6f / 255, 0x6b / 255, 0x85 / 255], 0.48],
      [lx + 11, ly + 31, 11, 1.4, C_PLUM_BRIGHT, 0.65],
      [lx + 24, ly + 40, 16, 1.4, [0x6f / 255, 0x6b / 255, 0x85 / 255], 0.42]
    ]
    for (const [bx, by, bhw, bhh, bc, ba] of tBars) {
      const db = sdRoundBox(x, y, bx, by, bhw, bhh, 1.1)
      col = blendOver(col, bc, (1 - smoothstep(-0.45, 0.45, db)) * ba)
    }

    // Right pane: sleek Markdown heading + prose lines.
    const rx = splitX + 9
    const mBars = [
      [rx + 14, tbY + 14, 14, 2.0, C_IVORY, 0.78],
      [rx + 18, tbY + 24, 18, 1.2, [0x9e / 255, 0x9b / 255, 0xb2 / 255], 0.45],
      [rx + 15, tbY + 32, 15, 1.2, [0x9e / 255, 0x9b / 255, 0xb2 / 255], 0.38],
      [rx + 17, tbY + 42, 17, 4.5, [0x2a / 255, 0x25 / 255, 0x3b / 255], 0.95],
      [rx + 12, tbY + 54, 12, 1.2, C_MINT_BRIGHT, 0.6]
    ]
    for (const [bx, by, bhw, bhh, bc, ba] of mBars) {
      const db = sdRoundBox(x, y, bx, by, bhw, bhh, bhh > 2 ? 2.2 : 1.0)
      col = blendOver(col, bc, (1 - smoothstep(-0.45, 0.45, db)) * ba)
    }
  }
  // Crisp glass rim around mini workspace card.
  const cardBorder = 1 - smoothstep(0, 0.9, Math.abs(dCard) - 0.35)
  col = blendOver(col, C_WHITE, cardBorder * 0.16)

  // Bottom decorative plum->mint accent pill.
  const dPill = sdRoundBox(x, y, 82, 282, 34, 1.5, 1.5)
  const pillCov = 1 - smoothstep(-0.5, 0.5, dPill)
  if (pillCov > 0) {
    const pillCol = mixRgb(C_PLUM_BRIGHT, C_MINT_BRIGHT, clamp((x - 48) / 68))
    col = blendOver(col, pillCol, pillCov * 0.85)
  }

  // Clean 1px right-edge seam border against the white wizard content area.
  if (x > w - 1.2) {
    col = blendOver(col, [0x3b / 255, 0x34 / 255, 0x50 / 255], smoothstep(w - 1.2, w - 0.4, x) * 0.7)
  }

  return col
}

// 2 & 3. Header bitmap: 150 x 57 (right-aligned on white MUI2 header bar)
function sampleHeader(x, y, w, h, uninstaller) {
  let col = C_WHITE

  // Smooth right-biased soft ribbon wash that fades completely to #FFFFFF on the left edge
  // so there is zero harsh rectangular boundary where the 150px bitmap meets the header.
  const fadeX = smoothstep(0.06, 0.88, x / w)
  const diag = (x / w) * 0.75 + (1 - y / h) * 0.35
  if (!uninstaller) {
    const plumWash = smoothstep(0.35, 1.0, diag) * fadeX * 0.72
    col = blendOver(col, C_SOFT_PLUM_TINT, plumWash)
    const mintWash = smoothstep(0.55, 1.05, (x / w) * 0.65 + (y / h) * 0.45) * fadeX * 0.85
    col = blendOver(col, C_SOFT_MINT_TINT, mintWash)
  } else {
    const slateWash = smoothstep(0.25, 1.0, diag) * fadeX * 0.65
    col = blendOver(col, [0xf3 / 255, 0xf2 / 255, 0xf5 / 255], slateWash)
  }

  // Subtle decorative horizontal accent streaks leading gently into the right emblem.
  const streak1 = sdRoundBox(x, y, 76, 22, 18, 1.2, 1.2)
  const streak2 = sdRoundBox(x, y, 82, 30, 12, 1.2, 1.2)
  const streak3 = sdRoundBox(x, y, 79, 38, 15, 1.2, 1.2)
  const s1Col = uninstaller ? C_MUTED_PLUM : C_PLUM_BRIGHT
  const s2Col = uninstaller ? C_MUTED_MINT : C_MINT_BRIGHT
  const s3Col = uninstaller ? [0xb5 / 255, 0xb0 / 255, 0xbd / 255] : [0xcd / 255, 0xc6 / 255, 0xd8 / 255]
  col = blendOver(col, s1Col, (1 - smoothstep(-0.45, 0.45, streak1)) * 0.34)
  col = blendOver(col, s2Col, (1 - smoothstep(-0.45, 0.45, streak2)) * 0.45)
  col = blendOver(col, s3Col, (1 - smoothstep(-0.45, 0.45, streak3)) * 0.32)

  // Right-aligned rounded brand badge (40 x 40) matching the desktop app icon.
  const badgeCx = 120
  const badgeCy = 28.5
  const badgeHalf = 19.5
  const badgeR = 8.5
  const dBadge = sdRoundBox(x, y, badgeCx, badgeCy, badgeHalf, badgeHalf, badgeR)

  // Subtle drop shadow.
  const dShadow = sdRoundBox(x, y, badgeCx, badgeCy + 1.8, badgeHalf, badgeHalf, badgeR)
  col = blendOver(col, [0x1c / 255, 0x1b / 255, 0x19 / 255], (1 - smoothstep(-1, 4.5, dShadow)) * 0.1)

  const badgeCov = 1 - smoothstep(-0.6, 0.6, dBadge)
  if (badgeCov > 0) {
    col = blendOver(col, C_IVORY, badgeCov)
  }
  const badgeRim = 1 - smoothstep(0, 0.85, Math.abs(dBadge) - 0.3)
  col = blendOver(col, C_IVORY_BORDER, badgeRim * 0.95)

  // Render the byndery `b` mark inside the header badge.
  const markSize = 36
  const u = (x - (badgeCx - markSize / 2)) / markSize
  const v = (y - (badgeCy - markSize / 2)) / markSize
  if (u > -0.1 && u < 1.1 && v > -0.1 && v < 1.1) {
    const { stemCov, loopCov } = sampleBynderyMark(u, v, markSize)
    if (stemCov > 0) {
      const stemColor = uninstaller ? C_MUTED_PLUM : mixRgb(C_PLUM_BRIGHT, C_PLUM, clamp((v - 0.16) / 0.68))
      col = blendOver(col, stemColor, stemCov)
    }
    if (loopCov > 0) {
      const loopColor = uninstaller ? C_MUTED_MINT : mixRgb(C_MINT_BRIGHT, C_MINT, clamp((v - 0.38) / 0.42))
      col = blendOver(col, loopColor, loopCov)
    }
  }

  // Subtle top-right corner indicator dot on uninstaller header so uninstall state is immediately distinct.
  if (uninstaller) {
    const dDot = sdCircle(x, y, badgeCx + badgeHalf - 4.5, badgeCy - badgeHalf + 4.5, 3.0)
    col = blendOver(col, C_WHITE, 1 - smoothstep(-0.5, 0.5, dDot - 1.1))
    col = blendOver(col, C_MUTED_AMBER, 1 - smoothstep(-0.5, 0.5, dDot))
  }

  // Bottom 1px soft divider line matching MUI2 header border.
  if (y > h - 1.2) {
    col = blendOver(col, C_IVORY_BORDER, smoothstep(h - 1.2, h - 0.3, y) * fadeX * 0.55)
  }

  return col
}

mkdirSync(outDir, { recursive: true })

const assets = [
  ['sidebar.bmp', 164, 314, sampleSidebar],
  ['header.bmp', 150, 57, (x, y, w, h) => sampleHeader(x, y, w, h, false)],
  ['uninstaller-header.bmp', 150, 57, (x, y, w, h) => sampleHeader(x, y, w, h, true)]
]

for (const [name, width, height, sampler] of assets) {
  const bmp = renderBmp(width, height, sampler)
  const dest = join(outDir, name)
  writeFileSync(dest, bmp)
  console.log(`[installer-art] wrote ${name} (${width}x${height}, 24-bit BMP, ${bmp.length} bytes)`)
}
