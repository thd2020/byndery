// Multi-format presentation exports:
// - Standalone Vector SVG (`renderSlideToSvgString`)
// - High-DPI 2x PNG (`renderSlideToPngBytes`)
// - Multi-Page Landscape PDF (`exportDeckToPdfBytes` via `@cantoo/pdf-lib`)

import { PDFDocument, rgb, StandardFonts } from '@cantoo/pdf-lib'
import { dashArrayFor, renderChartSvgMarkup, renderShapeSvgMarkup } from './charts-svg.ts'
import {
  plainTextOfParagraphs,
  type PresentationDeck,
  type RichParagraph,
  type SlideElement,
  type SlideModel,
  type VerticalAlign
} from './model.ts'
import { parseDataUrl, toOoxmlHex } from './pptx-io.ts'
import { escAttr, escXml } from './xml.ts'

function stripOuterSvgTag(svgMarkup: string): { viewBox: string; inner: string } {
  const vbMatch = /viewBox="([^"]+)"/.exec(svgMarkup)
  const viewBox = vbMatch ? vbMatch[1] : '0 0 100 100'
  const start = svgMarkup.indexOf('>')
  const end = svgMarkup.lastIndexOf('</svg>')
  const inner = start >= 0 && end > start ? svgMarkup.slice(start + 1, end) : svgMarkup
  return { viewBox, inner }
}

function wrapLineApprox(text: string, maxChars: number): string[] {
  if (!text) return ['']
  const cap = Math.max(4, Math.floor(maxChars))
  const out: string[] = []
  for (const rawLine of text.split('\n')) {
    if (rawLine.length <= cap) {
      out.push(rawLine)
      continue
    }
    const words = rawLine.split(/(\s+)/)
    let cur = ''
    for (const w of words) {
      if ((cur + w).length > cap && cur.trim().length > 0) {
        out.push(cur.trimEnd())
        cur = w.trimStart()
      } else {
        cur += w
      }
    }
    if (cur.length > 0) out.push(cur)
  }
  return out.length > 0 ? out : ['']
}

function renderParagraphsSvg(
  paragraphs: readonly RichParagraph[],
  boxW: number,
  boxH: number,
  padding: number,
  vAlign: VerticalAlign
): string {
  const innerW = Math.max(12, boxW - padding * 2)
  interface VisualLine {
    text: string
    fontSize: number
    fontFamily: string
    bold: boolean
    italic: boolean
    underline: boolean
    strike: boolean
    color: string
    align: 'left' | 'center' | 'right'
    lineHeightPx: number
    indentPx: number
  }

  const lines: VisualLine[] = []
  let numCounter = 0

  for (const p of paragraphs) {
    const firstRun = p.runs[0]
    const fs = firstRun?.fontSize ?? 18
    const ff = firstRun?.fontFamily || 'Segoe UI, system-ui, sans-serif'
    const bold = p.runs.some((r) => !!r.bold)
    const italic = p.runs.some((r) => !!r.italic)
    const underline = p.runs.some((r) => !!r.underline)
    const strike = p.runs.some((r) => !!r.strike)
    const color = firstRun?.color || '#0F172A'
    const lh = (p.lineHeight || 1.28) * fs
    const indent = (p.level ?? 0) * 18

    let rawText = p.runs.map((r) => r.text).join('')
    let prefix = ''
    if (p.listType === 'bullet') {
      numCounter = 0
      prefix = '•  '
    } else if (p.listType === 'number') {
      numCounter++
      prefix = `${numCounter}.  `
    } else {
      numCounter = 0
    }

    if (!rawText && paragraphs.length === 1) continue
    rawText = prefix + rawText

    const avgCharW = Math.max(4.5, fs * 0.54)
    const wrapped = wrapLineApprox(rawText, (innerW - indent) / avgCharW)
    wrapped.forEach((wl, idx) => {
      lines.push({
        text: idx > 0 && prefix ? '   ' + wl : wl,
        fontSize: fs,
        fontFamily: ff,
        bold,
        italic,
        underline,
        strike,
        color,
        align: p.align || 'left',
        lineHeightPx: lh,
        indentPx: indent
      })
    })
  }

  if (lines.length === 0) return ''

  const totalH = lines.reduce((acc, l) => acc + l.lineHeightPx, 0)
  let curY =
    vAlign === 'middle'
      ? Math.max(padding, (boxH - totalH) / 2)
      : vAlign === 'bottom'
        ? Math.max(padding, boxH - padding - totalH)
        : padding

  const out: string[] = []
  for (const ln of lines) {
    const baselineY = curY + ln.fontSize * 0.88
    const x =
      ln.align === 'center'
        ? boxW / 2
        : ln.align === 'right'
          ? boxW - padding
          : padding + ln.indentPx
    const anchor = ln.align === 'center' ? 'middle' : ln.align === 'right' ? 'end' : 'start'
    const deco = [ln.underline ? 'underline' : '', ln.strike ? 'line-through' : '']
      .filter(Boolean)
      .join(' ')
    out.push(
      `<text x="${x.toFixed(1)}" y="${baselineY.toFixed(1)}" text-anchor="${anchor}" ` +
        `font-family="${escAttr(ln.fontFamily)}" font-size="${ln.fontSize}" ` +
        `font-weight="${ln.bold ? '700' : '400'}" font-style="${ln.italic ? 'italic' : 'normal'}" ` +
        `${deco ? `text-decoration="${deco}" ` : ''}fill="${escAttr(ln.color)}">${escXml(ln.text)}</text>`
    )
    curY += ln.lineHeightPx
  }

  return out.join('')
}

function renderElementSvg(el: SlideElement, idxPrefix: string, defs: string[]): string {
  const cx = el.x + el.width / 2
  const cy = el.y + el.height / 2
  const transforms: string[] = []
  if (el.rotation) {
    transforms.push(`rotate(${el.rotation.toFixed(2)} ${cx.toFixed(2)} ${cy.toFixed(2)})`)
  }
  transforms.push(`translate(${el.x.toFixed(2)} ${el.y.toFixed(2)})`)
  const opAttr = el.opacity < 0.999 ? ` opacity="${el.opacity.toFixed(3)}"` : ''

  let inner = ''

  if (el.type === 'text') {
    const hasFill = el.fill && el.fill !== 'transparent'
    const hasStroke = el.strokeWidth > 0 && el.strokeColor && el.strokeColor !== 'transparent'
    if (hasFill || hasStroke) {
      const dash = dashArrayFor(el.strokeDash, el.strokeWidth)
      inner +=
        `<rect x="0" y="0" width="${el.width}" height="${el.height}" rx="${el.cornerRadius || 0}" ry="${el.cornerRadius || 0}" ` +
        `fill="${escAttr(hasFill ? el.fill : 'none')}"${hasFill && el.fillOpacity < 1 ? ` fill-opacity="${el.fillOpacity.toFixed(3)}"` : ''} ` +
        `stroke="${escAttr(hasStroke ? el.strokeColor : 'none')}" stroke-width="${el.strokeWidth}"${dash ? ` stroke-dasharray="${escAttr(dash)}"` : ''}/>`
    }
    inner += renderParagraphsSvg(el.paragraphs, el.width, el.height, el.padding, el.vAlign)
  } else if (el.type === 'shape') {
    const shapeSvg = renderShapeSvgMarkup(el)
    const { viewBox, inner: shapeInner } = stripOuterSvgTag(shapeSvg)
    inner += `<svg x="0" y="0" width="${el.width}" height="${el.height}" viewBox="${escAttr(viewBox)}" preserveAspectRatio="none" overflow="visible">${shapeInner}</svg>`
    if (el.shapeKind !== 'line' && el.paragraphs.length > 0) {
      inner += renderParagraphsSvg(el.paragraphs, el.width, el.height, el.padding, el.vAlign)
    }
  } else if (el.type === 'image') {
    const clipId = `clip-${idxPrefix}`
    const r = Math.max(0, el.cornerRadius || 0)
    defs.push(
      `<clipPath id="${clipId}"><rect x="0" y="0" width="${el.width}" height="${el.height}" rx="${r}" ry="${r}"/></clipPath>`
    )
    const par = el.objectFit === 'cover' ? 'xMidYMid slice' : 'xMidYMid meet'
    inner += `<image href="${escAttr(el.dataUrl)}" x="0" y="0" width="${el.width}" height="${el.height}" preserveAspectRatio="${par}" clip-path="url(#${clipId})"/>`
    if (el.strokeWidth > 0 && el.strokeColor && el.strokeColor !== 'transparent') {
      const dash = dashArrayFor(el.strokeDash, el.strokeWidth)
      inner += `<rect x="0" y="0" width="${el.width}" height="${el.height}" rx="${r}" ry="${r}" fill="none" stroke="${escAttr(el.strokeColor)}" stroke-width="${el.strokeWidth}"${dash ? ` stroke-dasharray="${escAttr(dash)}"` : ''}/>`
    }
  } else if (el.type === 'table') {
    const rowCount = Math.max(1, el.rows.length)
    const colCount = Math.max(1, ...el.rows.map((r) => r.length))
    const colSum = el.colWidths.reduce((a, b) => a + (b || 0), 0)
    const colW = Array.from({ length: colCount }, (_, c) =>
      colSum > 0 && el.colWidths[c] ? (el.colWidths[c] / colSum) * el.width : el.width / colCount
    )
    const rowH = el.height / rowCount
    let yCursor = 0
    for (let r = 0; r < rowCount; r++) {
      let xCursor = 0
      const isHdr = el.headerRow && r === 0
      const rowBg = isHdr
        ? el.headerFill
        : el.stripedRows && r % 2 === 1
          ? el.stripeFill
          : el.cellFill
      const rowInk = isHdr ? el.headerColor : el.textColor

      for (let c = 0; c < colCount; c++) {
        const cw = colW[c]
        const cell = el.rows[r]?.[c] ?? { text: '' }
        const bg = cell.fill || rowBg || '#FFFFFF'
        const ink = cell.color || rowInk || '#0F172A'
        const align = cell.align || 'left'
        const tx = align === 'center' ? xCursor + cw / 2 : align === 'right' ? xCursor + cw - 8 : xCursor + 8
        const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start'
        const ty = yCursor + rowH / 2 + (el.fontSize || 13) * 0.36
        inner +=
          `<rect x="${xCursor.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${cw.toFixed(1)}" height="${rowH.toFixed(1)}" fill="${escAttr(bg)}" stroke="${escAttr(el.borderColor || '#CBD5E1')}" stroke-width="0.8"/>` +
          `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" font-family="Segoe UI, system-ui, sans-serif" font-size="${el.fontSize || 13}" font-weight="${cell.bold || isHdr ? '600' : '400'}" fill="${escAttr(ink)}">${escXml((cell.text || '').replace(/\n/g, ' '))}</text>`
        xCursor += cw
      }
      yCursor += rowH
    }
  } else if (el.type === 'chart') {
    const chartSvg = renderChartSvgMarkup(el)
    const { viewBox, inner: chartInner } = stripOuterSvgTag(chartSvg)
    inner += `<svg x="0" y="0" width="${el.width}" height="${el.height}" viewBox="${escAttr(viewBox)}">${chartInner}</svg>`
  }

  return `<g transform="${transforms.join(' ')}"${opAttr}>${inner}</g>`
}

/**
 * Renders a `SlideModel` to a crisp, self-contained vector SVG document string.
 */
export function renderSlideToSvgString(slide: SlideModel, deck: PresentationDeck): string {
  const w = deck.widthPt || 960
  const h = deck.heightPt || 540
  const defs: string[] = []
  let bgMarkup = ''

  if (slide.background.kind === 'solid') {
    bgMarkup = `<rect x="0" y="0" width="${w}" height="${h}" fill="${escAttr(slide.background.color || '#FFFFFF')}"/>`
  } else if (slide.background.kind === 'gradient' && slide.background.stops.length >= 2) {
    const angRad = ((slide.background.angleDeg - 90) * Math.PI) / 180
    const x1 = 50 - Math.cos(angRad) * 50
    const y1 = 50 - Math.sin(angRad) * 50
    const x2 = 50 + Math.cos(angRad) * 50
    const y2 = 50 + Math.sin(angRad) * 50
    const stops = slide.background.stops
      .map(
        (st) =>
          `<stop offset="${Math.round(st.offset * 100)}%" stop-color="${escAttr(st.color)}"/>`
      )
      .join('')
    defs.push(
      `<linearGradient id="sld-bg-grad" x1="${x1.toFixed(1)}%" y1="${y1.toFixed(1)}%" x2="${x2.toFixed(1)}%" y2="${y2.toFixed(1)}%">${stops}</linearGradient>`
    )
    bgMarkup = `<rect x="0" y="0" width="${w}" height="${h}" fill="url(#sld-bg-grad)"/>`
  } else if (slide.background.kind === 'image' && slide.background.dataUrl) {
    const op = slide.background.opacity ?? 1
    bgMarkup =
      `<rect x="0" y="0" width="${w}" height="${h}" fill="#FFFFFF"/>` +
      `<image href="${escAttr(slide.background.dataUrl)}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice" opacity="${op.toFixed(3)}"/>`
  } else {
    bgMarkup = `<rect x="0" y="0" width="${w}" height="${h}" fill="#FFFFFF"/>`
  }

  const bodyItems: string[] = []
  if (slide.layoutElements) {
    slide.layoutElements.forEach((el, idx) => {
      bodyItems.push(renderElementSvg(el, `le-${idx}`, defs))
    })
  }
  slide.elements.forEach((el, idx) => {
    bodyItems.push(renderElementSvg(el, `el-${idx}`, defs))
  })

  const defsBlock = defs.length > 0 ? `<defs>${defs.join('')}</defs>` : ''
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">` +
    `${defsBlock}${bgMarkup}${bodyItems.join('')}` +
    `</svg>`
  )
}

/**
 * Rasterizes a slide at high-DPI (`scale = 2` -> `1920×1080` for 16:9) into PNG bytes in browser webviews.
 */
export async function renderSlideToPngBytes(
  slide: SlideModel,
  deck: PresentationDeck,
  scale = 2
): Promise<Uint8Array> {
  if (typeof document === 'undefined') {
    throw new Error('PNG rasterization requires a browser canvas context')
  }
  const svgStr = renderSlideToSvgString(slide, deck)
  const w = Math.round((deck.widthPt || 960) * scale)
  const h = Math.round((deck.heightPt || 540) * scale)

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx2d = canvas.getContext('2d')
  if (!ctx2d) throw new Error('Could not initialize 2D canvas context')

  const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgStr)}`
  await new Promise<void>((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      ctx2d.drawImage(img, 0, 0, w, h)
      resolve()
    }
    img.onerror = () => reject(new Error('Failed to rasterize SVG slide onto canvas'))
    img.src = svgDataUrl
  })

  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'))
  if (!blob) throw new Error('Failed to encode slide PNG')
  return new Uint8Array(await blob.arrayBuffer())
}

function hexToPdfRgb(color: string | undefined, fallbackHex = '0F172A') {
  const { hex } = toOoxmlHex(color, fallbackHex)
  const r = Number.parseInt(hex.slice(0, 2), 16) / 255
  const g = Number.parseInt(hex.slice(2, 4), 16) / 255
  const b = Number.parseInt(hex.slice(4, 6), 16) / 255
  return rgb(r, g, b)
}

/**
 * Exports all visible slides of `deck` into a multi-page landscape PDF via `@cantoo/pdf-lib`.
 * Uses 2x crisp canvas/SVG rasterization in the browser, with a pure pdf-lib vector fallback in Node 24.
 */
export async function exportDeckToPdfBytes(deck: PresentationDeck): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create()
  pdfDoc.setCreator('byndery Presentation Studio')
  pdfDoc.setProducer('byndery')

  const visibleSlides = deck.slides.filter((s) => !s.hidden)
  const slidesToRender = visibleSlides.length > 0 ? visibleSlides : deck.slides
  const pageW = deck.widthPt || 960
  const pageH = deck.heightPt || 540

  if (typeof document !== 'undefined') {
    for (const slide of slidesToRender) {
      const pngBytes = await renderSlideToPngBytes(slide, deck, 2)
      const embedded = await pdfDoc.embedPng(pngBytes)
      const page = pdfDoc.addPage([pageW, pageH])
      page.drawImage(embedded, { x: 0, y: 0, width: pageW, height: pageH })
    }
    return await pdfDoc.save()
  }

  // Headless Node 24 pure-vector fallback using @cantoo/pdf-lib primitives
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold)

  for (const slide of slidesToRender) {
    const page = pdfDoc.addPage([pageW, pageH])
    const bgColor =
      slide.background.kind === 'solid'
        ? slide.background.color
        : slide.background.kind === 'gradient' && slide.background.stops[0]
          ? slide.background.stops[0].color
          : '#FFFFFF'
    page.drawRectangle({
      x: 0,
      y: 0,
      width: pageW,
      height: pageH,
      color: hexToPdfRgb(bgColor, 'FFFFFF')
    })

    for (const el of slide.elements) {
      const pdfY = pageH - el.y - el.height
      if (el.type === 'text' || el.type === 'shape') {
        if (el.fill && el.fill !== 'transparent') {
          page.drawRectangle({
            x: el.x,
            y: pdfY,
            width: el.width,
            height: el.height,
            color: hexToPdfRgb(el.fill, 'F4F6F9'),
            opacity: el.fillOpacity * el.opacity
          })
        }
        const txt = plainTextOfParagraphs(el.paragraphs).replace(/[^\x20-\x7E\n]/g, '?')
        if (txt.trim()) {
          const fs = el.paragraphs[0]?.runs[0]?.fontSize ?? 16
          const isBold = el.paragraphs.some((p) => p.runs.some((r) => r.bold))
          const ink = el.paragraphs[0]?.runs[0]?.color ?? '#0F172A'
          let lineY = pageH - el.y - el.padding - fs
          for (const ln of txt.split('\n')) {
            if (lineY < pdfY) break
            page.drawText(ln, {
              x: el.x + el.padding,
              y: lineY,
              size: fs,
              font: isBold ? fontBold : fontRegular,
              color: hexToPdfRgb(ink, '0F172A')
            })
            lineY -= fs * 1.25
          }
        }
      } else if (el.type === 'image') {
        const parsed = parseDataUrl(el.dataUrl)
        if (parsed && (parsed.ext === 'png' || parsed.ext === 'jpg')) {
          try {
            const img =
              parsed.ext === 'png'
                ? await pdfDoc.embedPng(parsed.bytes)
                : await pdfDoc.embedJpg(parsed.bytes)
            page.drawImage(img, { x: el.x, y: pdfY, width: el.width, height: el.height })
          } catch {
            // Skip malformed image bytes in fallback
          }
        }
      } else if (el.type === 'table') {
        page.drawRectangle({
          x: el.x,
          y: pdfY,
          width: el.width,
          height: el.height,
          borderColor: hexToPdfRgb(el.borderColor, 'CBD5E1'),
          borderWidth: 1
        })
      } else if (el.type === 'chart') {
        page.drawRectangle({
          x: el.x,
          y: pdfY,
          width: el.width,
          height: el.height,
          color: hexToPdfRgb(el.backgroundColor !== 'transparent' ? el.backgroundColor : '#F4F6F9', 'F4F6F9'),
          borderColor: hexToPdfRgb(el.borderColor, 'CBD5E1'),
          borderWidth: 1
        })
      }
    }
  }

  return await pdfDoc.save()
}
