// Lossless PDF serialization, AcroForm filling/flattening, structural page surgery,
// vector highlight/underline/strikeout/ink baking, PNG/JPEG stamp embedding, and
// WinAnsi-safe FreeText (with automatic HiDPI PNG raster fallback for CJK characters!)
// powered by @cantoo/pdf-lib.

import {
  BlendMode,
  LineCapStyle,
  PDFBool,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFFont,
  PDFHexString,
  PDFImage,
  PDFName,
  PDFNumber,
  PDFOptionList,
  PDFPage,
  PDFRadioGroup,
  PDFTextField,
  StandardFonts,
  degrees,
  rgb
} from '@cantoo/pdf-lib'
import { zlibSync } from 'fflate'
import {
  effectivePageRotation,
  intrinsicPointToPdf,
  intrinsicRectToPdfBox,
  intrinsicToVisualRect,
  subdivideSmoothStroke,
  visualToIntrinsicPoint,
  type PdfBox
} from './coords.ts'
import {
  PDF_INK_COLORS,
  PDF_MARKUP_COLORS,
  type AcroFieldValue,
  type PageRotation,
  type PdfAnnotation,
  type PdfFreeTextAnnotation,
  type PdfInkAnnotation,
  type PdfPageDescriptor,
  type PdfStampAnnotation,
  type PdfStickyNoteAnnotation,
  type PdfTextMarkupAnnotation
} from './types.ts'

export interface RasterizeTextRequest {
  text: string
  fontSizePt: number
  colorHex: string
  widthPt: number
  heightPt: number
}

export type TextRasterizer = (req: RasterizeTextRequest) => Promise<Uint8Array> | Uint8Array

export interface SerializePdfOptions {
  /** Original raw PDF bytes (never mutated or detached). */
  originalBytes: Uint8Array
  /** Optional password if original PDF was encrypted. */
  password?: string
  /** Current ordered logical page descriptors. */
  pages: readonly PdfPageDescriptor[]
  /** External merged PDF byte sources keyed by `mergedSourceId`. */
  mergedSources?: ReadonlyMap<string, Uint8Array> | Readonly<Record<string, Uint8Array>>
  /** Placed annotations keyed by `pageId`. */
  annotations: readonly PdfAnnotation[]
  /** Updated AcroForm field values keyed by fully-qualified field name. */
  formValues?: Readonly<Record<string, AcroFieldValue>>
  /** When true, flattens interactive AcroForm widgets onto page content streams. */
  flattenForms?: boolean
  /**
   * Optional HiDPI offscreen `<canvas>` PNG rasterizer for non-WinAnsi / CJK FreeText.
   * When omitted (e.g. in headless Node unit tests), a pure-TS PNG encoder fallback is used
   * so CJK strings NEVER crash `StandardFonts.Helvetica` encoding!
   */
  rasterizeTextToPng?: TextRasterizer
}

export interface ExtractPagesOptions {
  originalBytes: Uint8Array
  password?: string
  pages: readonly PdfPageDescriptor[]
  mergedSources?: ReadonlyMap<string, Uint8Array> | Readonly<Record<string, Uint8Array>>
  annotations?: readonly PdfAnnotation[]
  rasterizeTextToPng?: TextRasterizer
}

/**
 * Checks whether `text` contains any character outside `StandardFonts.Helvetica` (WinAnsi)
 * by testing against `font.encodeText` or the fast non-Latin1 regex `[^\u0000-\u00ff]`.
 */
export function hasNonWinAnsiChars(text: string, font?: PDFFont): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue
    if (code > 0x00ff) return true
  }
  if (font) {
    try {
      const sanitized = text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
      for (const line of sanitized.split('\n')) {
        if (line) font.encodeText(line)
      }
      return false
    } catch {
      return true
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// Pure-TS Valid RGBA PNG Encoder (using fflate.zlibSync) for headless fallback
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function writeU32BE(out: Uint8Array, offset: number, val: number): void {
  out[offset] = (val >>> 24) & 0xff
  out[offset + 1] = (val >>> 16) & 0xff
  out[offset + 2] = (val >>> 8) & 0xff
  out[offset + 3] = val & 0xff
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length)
  writeU32BE(chunk, 0, data.length)
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i)
  chunk.set(data, 8)
  const crcInput = chunk.subarray(4, 8 + data.length)
  writeU32BE(chunk, 8 + data.length, crc32(crcInput))
  return chunk
}

export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  const raw = new Uint8Array(h * (1 + w * 4))
  for (let y = 0; y < h; y++) {
    const rowStart = y * (1 + w * 4)
    raw[rowStart] = 0 // Filter type 0 (None)
    const srcStart = y * w * 4
    raw.set(rgba.subarray(srcStart, srcStart + w * 4), rowStart + 1)
  }
  const compressed = zlibSync(raw, { level: 6 })

  const ihdr = new Uint8Array(13)
  writeU32BE(ihdr, 0, w)
  writeU32BE(ihdr, 4, h)
  ihdr[8] = 8 // Bit depth 8
  ihdr[9] = 6 // Color type 6 (RGBA)
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const cIhdr = makePngChunk('IHDR', ihdr)
  const cIdat = makePngChunk('IDAT', compressed)
  const cIend = makePngChunk('IEND', new Uint8Array(0))

  const total = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length)
  let off = 0
  total.set(sig, off)
  off += sig.length
  total.set(cIhdr, off)
  off += cIhdr.length
  total.set(cIdat, off)
  off += cIdat.length
  total.set(cIend, off)
  return total
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '')
  if (clean.length === 6) {
    return [
      parseInt(clean.slice(0, 2), 16) || 0,
      parseInt(clean.slice(2, 4), 16) || 0,
      parseInt(clean.slice(4, 6), 16) || 0
    ]
  }
  return [28, 27, 25]
}

/**
 * Headless fallback rasterizer when running outside a browser DOM (e.g. Node unit tests).
 * Generates a crisp deterministic glyph-strip PNG matching the exact PDF point dimensions.
 */
export function headlessFallbackRasterizeText(req: RasterizeTextRequest): Uint8Array {
  const scale = 2
  const w = Math.max(16, Math.min(2048, Math.round(req.widthPt * scale)))
  const h = Math.max(16, Math.min(2048, Math.round(req.heightPt * scale)))
  const rgba = new Uint8Array(w * h * 4)
  const [r, g, b] = parseHexRgb(req.colorHex)

  const lines = req.text.replace(/\r\n?/g, '\n').split('\n')
  const glyphH = Math.max(8, Math.round(req.fontSizePt * scale * 0.78))
  const lineStep = Math.max(glyphH + 4, Math.round(req.fontSizePt * scale * 1.25))

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]
    const y0 = 4 + li * lineStep
    if (y0 >= h) break
    let xCursor = 4
    for (let ci = 0; ci < line.length; ci++) {
      const code = line.charCodeAt(ci)
      if (code === 32) {
        xCursor += Math.max(4, Math.round(glyphH * 0.4))
        continue
      }
      const isWide = code > 0xff
      const gw = isWide ? glyphH : Math.max(5, Math.round(glyphH * 0.56))
      if (xCursor + gw >= w) break
      // Deterministic 5x5 hash pattern per character code so distinct CJK chars produce distinct pixels
      let bits = ((code * 2654435761) >>> 0) | 0x11111
      for (let py = 0; py < glyphH && y0 + py < h; py++) {
        const gy = Math.floor((py * 5) / glyphH)
        for (let px = 0; px < gw && xCursor + px < w; px++) {
          const gx = Math.floor((px * 5) / gw)
          const on = (bits >>> ((gy * 5 + gx) % 25)) & 1
          if (on) {
            const idx = ((y0 + py) * w + (xCursor + px)) * 4
            rgba[idx] = r
            rgba[idx + 1] = g
            rgba[idx + 2] = b
            rgba[idx + 3] = 235
          }
        }
      }
      bits ^= code
      xCursor += gw + 2
    }
  }

  return encodeRgbaPng(w, h, rgba)
}

/** Browser HiDPI `<canvas>` text rasterizer for crisp CJK / Unicode FreeText baking. */
export function browserCanvasRasterizeText(req: RasterizeTextRequest): Promise<Uint8Array> {
  if (typeof document === 'undefined') {
    return Promise.resolve(headlessFallbackRasterizeText(req))
  }
  const dpr = 3 // 216 DPI crisp vector-like print fidelity
  const wPx = Math.max(16, Math.min(4096, Math.round(req.widthPt * dpr)))
  const hPx = Math.max(16, Math.min(4096, Math.round(req.heightPt * dpr)))
  const canvas = document.createElement('canvas')
  canvas.width = wPx
  canvas.height = hPx
  const ctx = canvas.getContext('2d')
  if (!ctx) return Promise.resolve(headlessFallbackRasterizeText(req))

  ctx.clearRect(0, 0, wPx, hPx)
  ctx.scale(dpr, dpr)
  const fontSize = Math.max(8, req.fontSizePt)
  ctx.font = `500 ${fontSize}px 'Segoe UI Variable', 'Segoe UI', -apple-system, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif`
  ctx.fillStyle = req.colorHex
  ctx.textBaseline = 'top'

  const maxW = Math.max(20, req.widthPt - 6)
  const lineHeight = fontSize * 1.28
  let y = 2

  for (const rawLine of req.text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!rawLine) {
      y += lineHeight
      continue
    }
    // Character-aware soft wrap supporting both CJK and space-delimited Latin words
    let cur = ''
    const tokens = rawLine.match(/[\u3040-\uffef]|[^\s\u3040-\uffef]+|\s+/g) ?? [rawLine]
    for (const tok of tokens) {
      const candidate = cur + tok
      if (cur && ctx.measureText(candidate).width > maxW) {
        ctx.fillText(cur.trimEnd(), 3, y)
        y += lineHeight
        cur = tok.trimStart()
      } else {
        cur = candidate
      }
    }
    if (cur) {
      ctx.fillText(cur, 3, y)
      y += lineHeight
    }
  }

  return new Promise<Uint8Array>((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        resolve(headlessFallbackRasterizeText(req))
        return
      }
      void blob.arrayBuffer().then(
        (ab) => resolve(new Uint8Array(ab)),
        () => resolve(headlessFallbackRasterizeText(req))
      )
    }, 'image/png')
  })
}

// ---------------------------------------------------------------------------
// Internal Serialization Helpers
// ---------------------------------------------------------------------------

function lookupMergedBytes(
  sources: SerializePdfOptions['mergedSources'],
  id: string | undefined
): Uint8Array | undefined {
  if (!sources || !id) return undefined
  if (sources instanceof Map) return sources.get(id)
  return (sources as Readonly<Record<string, Uint8Array>>)[id]
}

function isJpegBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

function getEffectiveBox(page: PDFPage): PdfBox {
  const crop = page.getCropBox()
  if (crop && crop.width > 0 && crop.height > 0) return crop
  return page.getMediaBox()
}

function preserveInheritableLeafAttributes(page: PDFPage): void {
  for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate'] as const) {
    const name = PDFName.of(key)
    if (!page.node.get(name)) {
      const inherited = page.node.getInheritableAttribute(name)
      if (inherited) page.node.set(name, inherited)
    }
  }
}

function applyAcroFormUpdates(
  pdfDoc: PDFDocument,
  helvetica: PDFFont,
  formValues: Readonly<Record<string, AcroFieldValue>> | undefined,
  flattenForms: boolean
): void {
  const entries = formValues ? Object.entries(formValues) : []
  if (entries.length === 0 && !flattenForms) return

  let form
  try {
    form = pdfDoc.getForm()
  } catch {
    return
  }

  for (const [fieldName, value] of entries) {
    const field = form.getFieldMaybe(fieldName)
    if (!field) continue

    try {
      if (field instanceof PDFTextField) {
        const textVal = value == null ? '' : String(value)
        if (hasNonWinAnsiChars(textVal, helvetica)) {
          // Safely store UTF-16BE hex string & set /NeedAppearances so StandardFonts.Helvetica never throws!
          field.acroField.setValue(PDFHexString.fromText(textVal))
          form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True)
          form.markFieldAsClean(field.ref)
        } else {
          field.setText(textVal)
        }
      } else if (field instanceof PDFCheckBox) {
        const checked =
          value === true ||
          (typeof value === 'string' && value !== '' && value.toLowerCase() !== 'off' && value !== 'false')
        if (checked) field.check()
        else field.uncheck()
      } else if (field instanceof PDFDropdown) {
        const strVal = Array.isArray(value) ? (value[0] ?? '') : String(value ?? '')
        if (!strVal) {
          field.clear()
        } else if (hasNonWinAnsiChars(strVal, helvetica)) {
          field.acroField.setValues([PDFHexString.fromText(strVal)])
          form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True)
          form.markFieldAsClean(field.ref)
        } else {
          field.select(strVal)
        }
      } else if (field instanceof PDFOptionList) {
        const arr = Array.isArray(value) ? value : value ? [String(value)] : []
        if (arr.length === 0) field.clear()
        else field.select(arr.filter((item) => !hasNonWinAnsiChars(item, helvetica)))
      } else if (field instanceof PDFRadioGroup) {
        const strVal = String(value ?? '')
        if (!strVal || strVal === 'Off') {
          field.clear()
        } else {
          const opts = field.getOptions()
          if (opts.includes(strVal)) {
            field.select(strVal)
          } else if (/^\d+$/.test(strVal) && Number(strVal) < opts.length) {
            field.select(opts[Number(strVal)])
          }
        }
      }
    } catch {
      // Resilient to malformed third-party AcroForm dictionaries.
    }
  }

  if (flattenForms) {
    try {
      form.flatten()
    } catch {
      // Keep unflattened values if a non-standard widget lacks flatten support.
    }
  }
}

function attachEmptyAppearanceStream(pdfDoc: PDFDocument): ReturnType<typeof pdfDoc.context.register> {
  const stream = pdfDoc.context.flateStream('', {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, 0, 0],
    Resources: {}
  })
  return pdfDoc.context.register(stream)
}

function bakeTextMarkup(
  pdfDoc: PDFDocument,
  page: PDFPage,
  box: PdfBox,
  annot: PdfTextMarkupAnnotation,
  emptyApRef: ReturnType<typeof attachEmptyAppearanceStream>
): void {
  const colorDef = PDF_MARKUP_COLORS[annot.color] ?? PDF_MARKUP_COLORS.yellow
  const pdfColor = rgb(colorDef.rgb[0], colorDef.rgb[1], colorDef.rgb[2])

  let unionMinX = Infinity
  let unionMinY = Infinity
  let unionMaxX = -Infinity
  let unionMaxY = -Infinity
  const quadPoints: number[] = []

  for (const r of annot.rects) {
    const pb = intrinsicRectToPdfBox(r, box)
    unionMinX = Math.min(unionMinX, pb.x)
    unionMinY = Math.min(unionMinY, pb.y)
    unionMaxX = Math.max(unionMaxX, pb.x + pb.width)
    unionMaxY = Math.max(unionMaxY, pb.y + pb.height)
    quadPoints.push(
      pb.x,
      pb.y + pb.height,
      pb.x + pb.width,
      pb.y + pb.height,
      pb.x,
      pb.y,
      pb.x + pb.width,
      pb.y
    )

    if (annot.kind === 'highlight') {
      page.drawRectangle({
        x: pb.x,
        y: pb.y,
        width: pb.width,
        height: pb.height,
        color: pdfColor,
        opacity: colorDef.fillAlpha,
        blendMode: BlendMode.Multiply
      })
    } else {
      // Compute line start/end in visual reading space so rotated pages underline the true baseline!
      const vis = intrinsicToVisualRect(r, annot.quadRotation)
      const yFactor = annot.kind === 'underline' ? 0.9 : 0.54
      const vy = vis.y + vis.h * yFactor
      const pStart = intrinsicPointToPdf(
        visualToIntrinsicPoint(vis.x, vy, annot.quadRotation),
        box
      )
      const pEnd = intrinsicPointToPdf(
        visualToIntrinsicPoint(vis.x + vis.w, vy, annot.quadRotation),
        box
      )
      const lineSpanPt = Math.hypot(pEnd.x - pStart.x, pEnd.y - pStart.y)
      const rectHeightPt = Math.min(pb.width, pb.height)
      const thickness = Math.max(1.1, Math.min(2.6, rectHeightPt * 0.11))
      if (lineSpanPt > 0.5) {
        page.drawLine({
          start: pStart,
          end: pEnd,
          thickness,
          color: pdfColor,
          opacity: 0.92,
          lineCap: LineCapStyle.Round
        })
      }
    }
  }

  // Also register a semantic PDF annotation dictionary so external PDF readers & Zotero see comments & quotes!
  if (Number.isFinite(unionMinX) && (annot.comment.trim() || annot.quotedText.trim())) {
    const subtype =
      annot.kind === 'highlight'
        ? 'Highlight'
        : annot.kind === 'underline'
          ? 'Underline'
          : 'StrikeOut'
    const contentsText = annot.comment.trim() || annot.quotedText.trim()
    const annotDict = pdfDoc.context.obj({
      Type: 'Annot',
      Subtype: subtype,
      Rect: [unionMinX, unionMinY, unionMaxX, unionMaxY],
      QuadPoints: quadPoints,
      C: colorDef.rgb,
      CA: annot.kind === 'highlight' ? colorDef.fillAlpha : 0.9,
      F: 4, // Print flag
      T: PDFHexString.fromText('byndery'),
      Contents: PDFHexString.fromText(contentsText),
      AP: { N: emptyApRef }
    })
    page.node.addAnnot(pdfDoc.context.register(annotDict))
  }
}

function rotatedTopLeftAnchorInPdf(
  rectBox: PdfBox,
  placedRotation: PageRotation
): {
  /** Bottom-left anchor for drawImage with `rotate: degrees(placedRotation)` so image fills `rectBox`. */
  imgX: number
  imgY: number
  /** Visual width & height in PDF points. */
  visWidthPt: number
  visHeightPt: number
  /** First-line text baseline origin for `drawText` with `rotate: degrees(placedRotation)`. */
  textOrigin: (padX: number, topOffsetPt: number) => { x: number; y: number }
} {
  switch (placedRotation) {
    case 0:
      return {
        imgX: rectBox.x,
        imgY: rectBox.y,
        visWidthPt: rectBox.width,
        visHeightPt: rectBox.height,
        textOrigin: (px, py) => ({
          x: rectBox.x + px,
          y: rectBox.y + rectBox.height - py
        })
      }
    case 90:
      // At 90 CW: visual width = rectBox.height (+Y), visual height = rectBox.width (+X)
      return {
        imgX: rectBox.x + rectBox.width,
        imgY: rectBox.y,
        visWidthPt: rectBox.height,
        visHeightPt: rectBox.width,
        textOrigin: (px, py) => ({
          x: rectBox.x + py,
          y: rectBox.y + px
        })
      }
    case 180:
      return {
        imgX: rectBox.x + rectBox.width,
        imgY: rectBox.y + rectBox.height,
        visWidthPt: rectBox.width,
        visHeightPt: rectBox.height,
        textOrigin: (px, py) => ({
          x: rectBox.x + rectBox.width - px,
          y: rectBox.y + py
        })
      }
    case 270:
      // At 270 CW: visual width = rectBox.height (-Y), visual height = rectBox.width (-X)
      return {
        imgX: rectBox.x,
        imgY: rectBox.y + rectBox.height,
        visWidthPt: rectBox.height,
        visHeightPt: rectBox.width,
        textOrigin: (px, py) => ({
          x: rectBox.x + rectBox.width - py,
          y: rectBox.y + rectBox.height - px
        })
      }
  }
}

async function bakeFreeText(
  pdfDoc: PDFDocument,
  page: PDFPage,
  box: PdfBox,
  helvetica: PDFFont,
  annot: PdfFreeTextAnnotation,
  rasterizer: TextRasterizer
): Promise<void> {
  const trimmed = annot.text.trim()
  if (!trimmed) return

  const rectBox = intrinsicRectToPdfBox(annot.rect, box)
  const colorDef = PDF_INK_COLORS[annot.color] ?? PDF_INK_COLORS.ink
  const anchor = rotatedTopLeftAnchorInPdf(rectBox, annot.placedRotation)

  if (hasNonWinAnsiChars(annot.text, helvetica)) {
    // Non-WinAnsi / CJK FreeText: rasterize crisply to transparent PNG and embed at exact PDF point dimensions!
    const pngBytes = await rasterizer({
      text: annot.text,
      fontSizePt: annot.fontSizePt,
      colorHex: colorDef.hex,
      widthPt: Math.max(24, anchor.visWidthPt),
      heightPt: Math.max(16, anchor.visHeightPt)
    })
    const pngImg = await pdfDoc.embedPng(pngBytes)
    page.drawImage(pngImg, {
      x: anchor.imgX,
      y: anchor.imgY,
      width: anchor.visWidthPt,
      height: anchor.visHeightPt,
      rotate: degrees(annot.placedRotation)
    })
    return
  }

  const fontSize = Math.max(8, Math.min(72, annot.fontSizePt))
  const lineHeight = fontSize * 1.25
  const maxLineW = Math.max(20, anchor.visWidthPt - 6)
  const wrappedLines: string[] = []

  for (const rawLine of annot.text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').split('\n')) {
    if (!rawLine) {
      wrappedLines.push('')
      continue
    }
    const words = rawLine.split(' ')
    let cur = ''
    for (const word of words) {
      const cand = cur ? `${cur} ${word}` : word
      if (cur && helvetica.widthOfTextAtSize(cand, fontSize) > maxLineW) {
        wrappedLines.push(cur)
        cur = word
      } else {
        cur = cand
      }
    }
    if (cur) wrappedLines.push(cur)
  }

  const pdfColor = rgb(colorDef.rgb[0], colorDef.rgb[1], colorDef.rgb[2])
  for (let i = 0; i < wrappedLines.length; i++) {
    const line = wrappedLines[i]
    if (!line) continue
    const topOffset = 2 + fontSize * 0.86 + i * lineHeight
    if (topOffset > anchor.visHeightPt + lineHeight * 0.5) break
    const pt = anchor.textOrigin(3, topOffset)
    page.drawText(line, {
      x: pt.x,
      y: pt.y,
      font: helvetica,
      size: fontSize,
      color: pdfColor,
      rotate: degrees(annot.placedRotation)
    })
  }
}

function bakeInk(page: PDFPage, box: PdfBox, annot: PdfInkAnnotation): void {
  const colorDef = PDF_INK_COLORS[annot.color] ?? PDF_INK_COLORS.ink
  const pdfColor = rgb(colorDef.rgb[0], colorDef.rgb[1], colorDef.rgb[2])
  const thickness = Math.max(0.75, annot.strokeWidthPt)

  for (const rawStroke of annot.strokes) {
    if (rawStroke.length === 0) continue
    if (rawStroke.length === 1) {
      const p = intrinsicPointToPdf(rawStroke[0], box)
      page.drawCircle({
        x: p.x,
        y: p.y,
        size: thickness * 0.5,
        color: pdfColor,
        opacity: 0.94
      })
      continue
    }
    const smoothed = subdivideSmoothStroke(rawStroke, 2)
    for (let i = 0; i < smoothed.length - 1; i++) {
      const start = intrinsicPointToPdf(smoothed[i], box)
      const end = intrinsicPointToPdf(smoothed[i + 1], box)
      page.drawLine({
        start,
        end,
        thickness,
        color: pdfColor,
        opacity: 0.94,
        lineCap: LineCapStyle.Round
      })
    }
  }
}

async function bakeStamp(
  pdfDoc: PDFDocument,
  page: PDFPage,
  box: PdfBox,
  annot: PdfStampAnnotation,
  imageCache: Map<Uint8Array, PDFImage>
): Promise<void> {
  if (!annot.imageBytes || annot.imageBytes.byteLength === 0) return
  let img = imageCache.get(annot.imageBytes)
  if (!img) {
    img =
      annot.mimeType === 'image/jpeg' || isJpegBytes(annot.imageBytes)
        ? await pdfDoc.embedJpg(annot.imageBytes)
        : await pdfDoc.embedPng(annot.imageBytes)
    imageCache.set(annot.imageBytes, img)
  }
  const rectBox = intrinsicRectToPdfBox(annot.rect, box)
  const anchor = rotatedTopLeftAnchorInPdf(rectBox, annot.placedRotation)
  page.drawImage(img, {
    x: anchor.imgX,
    y: anchor.imgY,
    width: anchor.visWidthPt,
    height: anchor.visHeightPt,
    rotate: degrees(annot.placedRotation)
  })
}

function bakeStickyNote(
  pdfDoc: PDFDocument,
  page: PDFPage,
  box: PdfBox,
  annot: PdfStickyNoteAnnotation
): void {
  const colorDef = PDF_MARKUP_COLORS[annot.color] ?? PDF_MARKUP_COLORS.yellow
  const pdfColor = rgb(colorDef.rgb[0], colorDef.rgb[1], colorDef.rgb[2])
  const pt = intrinsicPointToPdf(annot.point, box)
  const r = 7

  // Crisp subtle marker dot on page + standard PDF /Text comment popup annotation
  page.drawCircle({
    x: pt.x,
    y: pt.y,
    size: r,
    color: pdfColor,
    opacity: 0.88,
    borderColor: rgb(0.15, 0.15, 0.15),
    borderWidth: 0.75,
    borderOpacity: 0.45
  })

  const annotDict = pdfDoc.context.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Name: 'Comment',
    Rect: [pt.x - r, pt.y - r, pt.x + r, pt.y + r],
    C: colorDef.rgb,
    F: 4,
    Open: false,
    T: PDFHexString.fromText('byndery'),
    Contents: PDFHexString.fromText(annot.comment || '')
  })
  page.node.addAnnot(pdfDoc.context.register(annotDict))
}

async function bakeAnnotationsOntoPages(
  pdfDoc: PDFDocument,
  finalPages: readonly PDFPage[],
  pageDescriptors: readonly PdfPageDescriptor[],
  annotations: readonly PdfAnnotation[],
  helvetica: PDFFont,
  rasterizer: TextRasterizer
): Promise<void> {
  if (annotations.length === 0) return

  const byPageId = new Map<string, PdfAnnotation[]>()
  for (const a of annotations) {
    let list = byPageId.get(a.pageId)
    if (!list) {
      list = []
      byPageId.set(a.pageId, list)
    }
    list.push(a)
  }

  const imageCache = new Map<Uint8Array, PDFImage>()
  let emptyApRef: ReturnType<typeof attachEmptyAppearanceStream> | null = null

  for (let i = 0; i < pageDescriptors.length; i++) {
    const desc = pageDescriptors[i]
    const pageAnnots = byPageId.get(desc.id)
    if (!pageAnnots || pageAnnots.length === 0) continue

    const page = finalPages[i]
    const box = getEffectiveBox(page)

    for (const annot of pageAnnots) {
      if (annot.kind === 'highlight' || annot.kind === 'underline' || annot.kind === 'strikeout') {
        emptyApRef ??= attachEmptyAppearanceStream(pdfDoc)
        bakeTextMarkup(pdfDoc, page, box, annot, emptyApRef)
      } else if (annot.kind === 'freetext') {
        await bakeFreeText(pdfDoc, page, box, helvetica, annot, rasterizer)
      } else if (annot.kind === 'ink') {
        bakeInk(page, box, annot)
      } else if (annot.kind === 'stamp') {
        await bakeStamp(pdfDoc, page, box, annot, imageCache)
      } else if (annot.kind === 'note') {
        bakeStickyNote(pdfDoc, page, box, annot)
      }
    }
  }
}

/**
 * Serializes the full current PDF Studio state (AcroForm edits, page rotations,
 * page reordering/deletions/blank insertions/external PDF merges, and all annotations)
 * losslessly into valid `%PDF-` bytes via `@cantoo/pdf-lib`.
 */
export async function serializePdfDocument(opts: SerializePdfOptions): Promise<Uint8Array> {
  const rasterizer = opts.rasterizeTextToPng ?? headlessFallbackRasterizeText

  const pdfDoc =
    opts.originalBytes.byteLength > 0
      ? await PDFDocument.load(opts.originalBytes.slice(), {
          ignoreEncryption: true,
          ...(opts.password ? { password: opts.password } : {})
        })
      : await PDFDocument.create()

  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica)

  // 1. Apply AcroForm values (before page tree restructuring or optional flattening)
  applyAcroFormUpdates(pdfDoc, helvetica, opts.formValues, !!opts.flattenForms)

  // 2. Preserve inheritable attributes on original pages before any page tree rearrangement
  const origPages = pdfDoc.getPages()
  for (const p of origPages) {
    preserveInheritableLeafAttributes(p)
  }

  // 3. Load any external merged PDF documents once per mergedSourceId
  const loadedMergedDocs = new Map<string, PDFDocument>()
  for (const desc of opts.pages) {
    if (desc.source === 'merged' && desc.mergedSourceId && !loadedMergedDocs.has(desc.mergedSourceId)) {
      const srcBytes = lookupMergedBytes(opts.mergedSources, desc.mergedSourceId)
      if (srcBytes && srcBytes.byteLength > 0) {
        const mDoc = await PDFDocument.load(srcBytes.slice(), { ignoreEncryption: true })
        loadedMergedDocs.set(desc.mergedSourceId, mDoc)
      }
    }
  }

  // 4. Build final ordered PDFPage list (supporting reorder, delete, blank insert, and merged pages)
  const usedOrigIndices = new Set<number>()
  const finalPages: PDFPage[] = []

  for (const desc of opts.pages) {
    let page: PDFPage | undefined
    if (desc.source === 'original') {
      const orig = origPages[desc.sourcePageIndex]
      if (orig && !usedOrigIndices.has(desc.sourcePageIndex)) {
        usedOrigIndices.add(desc.sourcePageIndex)
        page = orig
      } else if (orig) {
        const [dup] = await pdfDoc.copyPages(pdfDoc, [desc.sourcePageIndex])
        page = dup
      }
    } else if (desc.source === 'merged' && desc.mergedSourceId) {
      const mDoc = loadedMergedDocs.get(desc.mergedSourceId)
      if (mDoc && desc.sourcePageIndex >= 0 && desc.sourcePageIndex < mDoc.getPageCount()) {
        const [copied] = await pdfDoc.copyPages(mDoc, [desc.sourcePageIndex])
        page = copied
      }
    }

    if (!page) {
      page = PDFPage.create(pdfDoc)
      page.setSize(Math.max(72, desc.widthPt || 595.28), Math.max(72, desc.heightPt || 841.89))
    }

    const targetRot = effectivePageRotation(desc)
    if (normalizeAngle(page.getRotation().angle) !== targetRot) {
      page.setRotation(degrees(targetRot))
    }

    finalPages.push(page)
  }

  // Ensure PDF always contains at least 1 valid page
  if (finalPages.length === 0) {
    const fallback = PDFPage.create(pdfDoc)
    fallback.setSize(595.28, 841.89)
    finalPages.push(fallback)
  }

  // Check if page order or count changed vs untouched origPages
  const structureChanged =
    finalPages.length !== origPages.length ||
    finalPages.some((p, idx) => p !== origPages[idx])

  if (structureChanged) {
    const pagesRef = pdfDoc.catalog.get(PDFName.of('Pages'))
    const rootTree = pdfDoc.catalog.Pages()
    rootTree.set(PDFName.of('Kids'), pdfDoc.context.obj(finalPages.map((p) => p.ref)))
    rootTree.set(PDFName.of('Count'), PDFNumber.of(finalPages.length))
    if (pagesRef) {
      for (const p of finalPages) {
        p.node.setParent(pagesRef as Parameters<typeof p.node.setParent>[0])
        ;(pdfDoc as unknown as { pageMap?: Map<unknown, PDFPage> }).pageMap?.set(p.node, p)
      }
    }
    // Delete unreferenced removed original pages
    origPages.forEach((origPage, idx) => {
      if (!usedOrigIndices.has(idx)) {
        pdfDoc.context.delete(origPage.ref)
      }
    })
    const internalDoc = pdfDoc as unknown as {
      pageCache?: { invalidate: () => void }
      pageCount?: number
    }
    internalDoc.pageCache?.invalidate()
    internalDoc.pageCount = finalPages.length
  }

  // 5. Bake all annotations onto their respective pages
  await bakeAnnotationsOntoPages(
    pdfDoc,
    finalPages,
    opts.pages,
    opts.annotations,
    helvetica,
    rasterizer
  )

  const saved = await pdfDoc.save()
  return new Uint8Array(saved)
}

/**
 * Extracts a subset of page descriptors (with their rotations and annotations)
 * into a clean standalone PDF document.
 */
export async function extractPagesToNewPdf(opts: ExtractPagesOptions): Promise<Uint8Array> {
  const rasterizer = opts.rasterizeTextToPng ?? headlessFallbackRasterizeText
  const outDoc = await PDFDocument.create()
  const helvetica = await outDoc.embedFont(StandardFonts.Helvetica)

  const origDoc =
    opts.originalBytes.byteLength > 0
      ? await PDFDocument.load(opts.originalBytes.slice(), {
          ignoreEncryption: true,
          ...(opts.password ? { password: opts.password } : {})
        })
      : null

  const loadedMergedDocs = new Map<string, PDFDocument>()
  const finalPages: PDFPage[] = []

  for (const desc of opts.pages) {
    let page: PDFPage | undefined
    if (desc.source === 'original' && origDoc && desc.sourcePageIndex < origDoc.getPageCount()) {
      const [copied] = await outDoc.copyPages(origDoc, [desc.sourcePageIndex])
      page = copied
    } else if (desc.source === 'merged' && desc.mergedSourceId) {
      let mDoc = loadedMergedDocs.get(desc.mergedSourceId)
      if (!mDoc) {
        const srcBytes = lookupMergedBytes(opts.mergedSources, desc.mergedSourceId)
        if (srcBytes && srcBytes.byteLength > 0) {
          mDoc = await PDFDocument.load(srcBytes.slice(), { ignoreEncryption: true })
          loadedMergedDocs.set(desc.mergedSourceId, mDoc)
        }
      }
      if (mDoc && desc.sourcePageIndex < mDoc.getPageCount()) {
        const [copied] = await outDoc.copyPages(mDoc, [desc.sourcePageIndex])
        page = copied
      }
    }

    if (!page) {
      page = outDoc.addPage([Math.max(72, desc.widthPt || 595.28), Math.max(72, desc.heightPt || 841.89)])
    } else {
      outDoc.addPage(page)
    }

    const targetRot = effectivePageRotation(desc)
    if (normalizeAngle(page.getRotation().angle) !== targetRot) {
      page.setRotation(degrees(targetRot))
    }
    finalPages.push(page)
  }

  if (finalPages.length === 0) {
    finalPages.push(outDoc.addPage([595.28, 841.89]))
  }

  if (opts.annotations && opts.annotations.length > 0) {
    await bakeAnnotationsOntoPages(
      outDoc,
      finalPages,
      opts.pages,
      opts.annotations,
      helvetica,
      rasterizer
    )
  }

  const saved = await outDoc.save()
  return new Uint8Array(saved)
}

function normalizeAngle(deg: number): PageRotation {
  const m = ((Math.round(deg / 90) * 90) % 360 + 360) % 360
  if (m === 90 || m === 180 || m === 270) return m
  return 0
}
