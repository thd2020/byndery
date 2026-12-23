// Standards-compliant ECMA-376 (.pptx / .ppsx / .pptm / .potx) Reader, Lossless Partial Patcher,
// and Full Archive Writer.
//
// - Parses existing .pptx via `pptxtojson` + `fflate.unzipSync`, preserving original ZIP entries,
//   speaker notes (`ppt/notesSlides/notesSlide*.xml`), hidden slide flags (`show="0"`), and exact EMU size.
// - On save of an existing .pptx, keeps untouched slides (`!slide.dirty`) byte-for-byte intact
//   (preserving SmartArt, animations, 3D models, audio/video, and custom slide layouts!) while
//   regenerating modified/new slides, charts, images, notesSlides, and presentation slide order.
// - On brand-new decks or Save As .pptx from .odp/.ppt, builds a complete ECMA-376 package
//   opening cleanly in Microsoft PowerPoint, Apple Keynote, LibreOffice Impress, and Google Slides.

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import {
  parse as parsePptxToJson,
  type Chart as PptxJsonChart,
  type Element as PptxJsonElement,
  type Fill as PptxJsonFill,
  type Shape as PptxJsonShape,
  type Table as PptxJsonTable,
  type Text as PptxJsonText
} from 'pptxtojson/dist/index.js'
import type { LegacyPptPayload } from '../../../../../shared/api.ts'
import {
  createNewDefaultDeck,
  EMU_PER_PT,
  getDeckTheme,
  makeParagraph,
  makeShapeElement,
  makeTextElement,
  plainTextOfParagraphs,
  uid,
  type ChartElement,
  type ChartKind,
  type DeckThemeId,
  type ImageElement,
  type LineCapKind,
  type PresentationDeck,
  type RichParagraph,
  type RichTextRun,
  type ShapeElement,
  type ShapeKind,
  type SlideBackground,
  type SlideElement,
  type SlideModel,
  type StrokeDash,
  type TableCellModel,
  type TableElement,
  type TextAlign,
  type TextElement,
  type VerticalAlign
} from './model.ts'
import {
  attr,
  decodeXmlEntities,
  escAttr,
  escXml,
  findChild,
  findChildren,
  findDescendants,
  parseXml,
  textContent,
  type XmlElement
} from './xml.ts'

// ---------------------------------------------------------------------------
// Helpers: Base64 <-> Uint8Array & Color Normalization (Node 24 + Browser)
// ---------------------------------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '')
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(clean, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const bin = atob(clean)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function parseDataUrl(dataUrl: string): { mime: string; ext: string; bytes: Uint8Array } | null {
  const m = /^data:([^;,]+)(?:;base64)?,(.*)$/s.exec(dataUrl)
  if (!m) return null
  const mime = m[1].toLowerCase()
  const ext =
    mime.includes('jpeg') || mime.includes('jpg')
      ? 'jpg'
      : mime.includes('gif')
        ? 'gif'
        : mime.includes('webp')
          ? 'webp'
          : mime.includes('svg')
            ? 'svg'
            : 'png'
  if (dataUrl.includes(';base64,')) {
    return { mime, ext, bytes: base64ToBytes(m[2]) }
  }
  return { mime, ext, bytes: strToU8(decodeURIComponent(m[2])) }
}

/** Converts CSS hex / rgb / rgba color strings to 6-digit uppercase OOXML hex (`RRGGBB`) + alpha (`0..1`). */
export function toOoxmlHex(raw: string | undefined, fallback = '0F172A'): { hex: string; alpha: number } {
  if (!raw || raw === 'transparent' || raw === 'none') return { hex: fallback, alpha: 0 }
  const s = raw.trim()
  if (s.startsWith('#')) {
    const hexPart = s.slice(1)
    if (hexPart.length === 3) {
      const expanded = hexPart
        .split('')
        .map((c) => c + c)
        .join('')
        .toUpperCase()
      return { hex: expanded, alpha: 1 }
    }
    if (hexPart.length === 6) {
      return { hex: hexPart.toUpperCase(), alpha: 1 }
    }
    if (hexPart.length === 8) {
      const a = Number.parseInt(hexPart.slice(6, 8), 16) / 255
      return { hex: hexPart.slice(0, 6).toUpperCase(), alpha: Number.isFinite(a) ? a : 1 }
    }
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i.exec(s)
  if (rgbMatch) {
    const r = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1]))))
    const g = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2]))))
    const b = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3]))))
    const a = rgbMatch[4] !== undefined ? Math.max(0, Math.min(1, Number(rgbMatch[4]))) : 1
    const hex = [r, g, b]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
    return { hex, alpha: a }
  }
  return { hex: fallback, alpha: 1 }
}

function normalizeCssColor(raw: string | undefined, fallback = '#0F172A'): string {
  if (!raw) return fallback
  const s = raw.trim()
  if (!s) return fallback
  if (s === 'transparent' || s === 'none') return 'transparent'
  if (s.startsWith('#') || s.startsWith('rgb')) return s
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toUpperCase()}`
  return s
}

export function resolveZipRelPath(baseFilePath: string, relTarget: string): string {
  if (relTarget.startsWith('/')) return relTarget.slice(1)
  const dirParts = baseFilePath.split('/').slice(0, -1)
  for (const seg of relTarget.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') dirParts.pop()
    else dirParts.push(seg)
  }
  return dirParts.join('/')
}

function relsPathFor(partPath: string): string {
  const idx = partPath.lastIndexOf('/')
  if (idx < 0) return `_rels/${partPath}.rels`
  return `${partPath.slice(0, idx)}/_rels/${partPath.slice(idx + 1)}.rels`
}

// ---------------------------------------------------------------------------
// HTML (from pptxtojson) -> RichParagraph[] Converter
// ---------------------------------------------------------------------------

interface InheritedRunStyle {
  fontFamily?: string
  fontSize: number
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  color: string
  highlight?: string
}

function parseInlineCss(styleAttr: string | undefined): Record<string, string> {
  const map: Record<string, string> = {}
  if (!styleAttr) return map
  for (const decl of styleAttr.split(';')) {
    const colon = decl.indexOf(':')
    if (colon <= 0) continue
    const k = decl.slice(0, colon).trim().toLowerCase()
    const v = decl.slice(colon + 1).trim()
    if (k && v) map[k] = v
  }
  return map
}

function parseCssPt(val: string | undefined, fallbackPt: number): number {
  if (!val) return fallbackPt
  const num = Number.parseFloat(val)
  if (!Number.isFinite(num) || num <= 0) return fallbackPt
  if (val.endsWith('px')) return Math.round((num * 72) / 96 * 10) / 10
  return Math.round(num * 10) / 10
}

function applyCssToRunStyle(base: InheritedRunStyle, css: Record<string, string>): InheritedRunStyle {
  const next: InheritedRunStyle = { ...base }
  if (css['font-family']) {
    next.fontFamily = css['font-family'].replace(/['"]/g, '').split(',')[0]?.trim() || base.fontFamily
  }
  if (css['font-size']) {
    next.fontSize = parseCssPt(css['font-size'], base.fontSize)
  }
  if (css['font-weight']) {
    const fw = css['font-weight'].toLowerCase()
    next.bold = fw === 'bold' || fw === 'bolder' || Number.parseInt(fw, 10) >= 600
  }
  if (css['font-style']) {
    next.italic = css['font-style'].toLowerCase().includes('italic')
  }
  if (css['text-decoration'] || css['text-decoration-line']) {
    const td = `${css['text-decoration'] ?? ''} ${css['text-decoration-line'] ?? ''}`.toLowerCase()
    if (td.includes('underline')) next.underline = true
    if (td.includes('line-through')) next.strike = true
  }
  if (css['color']) {
    next.color = normalizeCssColor(css['color'], base.color)
  }
  if (css['background-color'] && css['background-color'] !== 'transparent') {
    next.highlight = normalizeCssColor(css['background-color'], '')
  }
  return next
}

export function parsePptxHtmlToParagraphs(
  html: string,
  defaults: { fontSize?: number; color?: string; align?: TextAlign; bold?: boolean } = {}
): RichParagraph[] {
  const trimmed = (html ?? '').trim()
  if (!trimmed) return []

  // Normalize HTML void tags like `<br>` so XML parser walks cleanly
  const safeXml = `<root>${trimmed.replace(/<br\s*>/gi, '<br/>').replace(/&nbsp;/gi, ' ')}</root>`
  const doc = parseXml(safeXml)
  const root = findChild(doc, 'root')
  if (!root) return []

  const baseStyle: InheritedRunStyle = {
    fontSize: defaults.fontSize ?? 18,
    color: defaults.color ?? '#0F172A',
    bold: defaults.bold ?? false
  }

  const paragraphs: RichParagraph[] = []

  const collectRuns = (node: XmlElement, inherited: InheritedRunStyle, runs: RichTextRun[]): void => {
    const css = parseInlineCss(node.attrs.style)
    let cur = applyCssToRunStyle(inherited, css)
    const tag = node.localName.toLowerCase()
    if (tag === 'b' || tag === 'strong') cur = { ...cur, bold: true }
    if (tag === 'i' || tag === 'em') cur = { ...cur, italic: true }
    if (tag === 'u') cur = { ...cur, underline: true }
    if (tag === 's' || tag === 'strike' || tag === 'del') cur = { ...cur, strike: true }

    if (tag === 'br') {
      runs.push({ ...cur, text: '\n' })
      return
    }

    for (const ch of node.children) {
      if (ch.kind === 'text') {
        if (ch.text) {
          const prev = runs[runs.length - 1]
          if (
            prev &&
            prev.fontSize === cur.fontSize &&
            prev.fontFamily === cur.fontFamily &&
            !!prev.bold === !!cur.bold &&
            !!prev.italic === !!cur.italic &&
            !!prev.underline === !!cur.underline &&
            !!prev.strike === !!cur.strike &&
            prev.color === cur.color &&
            prev.highlight === cur.highlight
          ) {
            prev.text += ch.text
          } else {
            runs.push({ ...cur, text: ch.text })
          }
        }
      } else {
        collectRuns(ch, cur, runs)
      }
    }
  }

  const pushParagraphFromElement = (
    el: XmlElement,
    listType: 'none' | 'bullet' | 'number' = 'none',
    level = 0
  ): void => {
    const css = parseInlineCss(el.attrs.style)
    const alignRaw = (css['text-align'] || '').toLowerCase()
    const align: TextAlign =
      alignRaw === 'center'
        ? 'center'
        : alignRaw === 'right' || alignRaw === 'end'
          ? 'right'
          : (defaults.align ?? 'left')
    const pStyle = applyCssToRunStyle(baseStyle, css)
    const runs: RichTextRun[] = []
    collectRuns(el, pStyle, runs)
    if (runs.length === 0) {
      runs.push({ ...pStyle, text: '' })
    }
    paragraphs.push({
      align,
      listType,
      level,
      lineHeight: 1.25,
      runs
    })
  }

  const walkBlock = (container: XmlElement, listType: 'none' | 'bullet' | 'number', level: number): void => {
    for (const ch of container.children) {
      if (ch.kind === 'text') {
        const t = ch.text.trim()
        if (t) {
          paragraphs.push({
            align: defaults.align ?? 'left',
            listType,
            level,
            lineHeight: 1.25,
            runs: [{ ...baseStyle, text: decodeXmlEntities(t) }]
          })
        }
        continue
      }
      const tag = ch.localName.toLowerCase()
      if (tag === 'ul') {
        walkBlock(ch, 'bullet', level)
      } else if (tag === 'ol') {
        walkBlock(ch, 'number', level)
      } else if (tag === 'li') {
        const dataLvl = Number.parseInt(ch.attrs['data-pptx-level'] ?? '', 10)
        const effLvl = Number.isFinite(dataLvl) ? dataLvl : level
        const nestedLists = ch.children.filter(
          (n): n is XmlElement => n.kind === 'element' && (n.localName === 'ul' || n.localName === 'ol')
        )
        const inlineClone: XmlElement = {
          ...ch,
          children: ch.children.filter(
            (n) => !(n.kind === 'element' && (n.localName === 'ul' || n.localName === 'ol'))
          )
        }
        const subParas = findChildren(inlineClone, 'p')
        if (subParas.length > 0) {
          for (const sp of subParas) pushParagraphFromElement(sp, listType === 'none' ? 'bullet' : listType, effLvl)
        } else {
          pushParagraphFromElement(inlineClone, listType === 'none' ? 'bullet' : listType, effLvl)
        }
        for (const nl of nestedLists) {
          walkBlock(nl, nl.localName === 'ol' ? 'number' : 'bullet', effLvl + 1)
        }
      } else if (tag === 'p' || tag === 'div') {
        pushParagraphFromElement(ch, listType, level)
      } else {
        pushParagraphFromElement(ch, listType, level)
      }
    }
  }

  walkBlock(root, 'none', 0)
  // Drop completely blank trailing paragraphs if there are non-empty ones
  if (paragraphs.length > 1 && paragraphs.some((p) => p.runs.some((r) => r.text.trim().length > 0))) {
    while (
      paragraphs.length > 1 &&
      paragraphs[paragraphs.length - 1].runs.every((r) => r.text.length === 0)
    ) {
      paragraphs.pop()
    }
  }
  return paragraphs
}

// ---------------------------------------------------------------------------
// Mapping pptxtojson Slide & Elements -> SlideModel
// ---------------------------------------------------------------------------

function convertFillToBackground(fill: PptxJsonFill | null | undefined): SlideBackground {
  if (!fill) return { kind: 'solid', color: '#FFFFFF' }
  if (fill.type === 'color') {
    return { kind: 'solid', color: normalizeCssColor(fill.value, '#FFFFFF') }
  }
  if (fill.type === 'gradient' && fill.value?.colors?.length >= 2) {
    const stops = fill.value.colors.map((c, idx, arr) => {
      const pct = Number.parseFloat(c.pos)
      const offset = Number.isFinite(pct) ? pct / 100 : idx / Math.max(1, arr.length - 1)
      return { offset: Math.max(0, Math.min(1, offset)), color: normalizeCssColor(c.color, '#FFFFFF') }
    })
    return {
      kind: 'gradient',
      angleDeg: Number(fill.value.rot) || 135,
      stops
    }
  }
  if (fill.type === 'image' && fill.value?.base64) {
    return {
      kind: 'image',
      dataUrl: fill.value.base64,
      opacity: fill.value.opacity ?? 1,
      mediaPath: fill.value.ref
    }
  }
  return { kind: 'solid', color: '#FFFFFF' }
}

function mapVAlign(raw?: string): VerticalAlign {
  if (raw === 'mid' || raw === 'ctr' || raw === 'middle') return 'middle'
  if (raw === 'down' || raw === 'b' || raw === 'bottom') return 'bottom'
  return 'top'
}

function mapOoxmlShapeType(shapType: string, strokeOnly?: boolean): {
  kind: ShapeKind
  preserveCustomPath: boolean
} {
  const s = (shapType || '').toLowerCase()
  if (strokeOnly || s === 'line' || s.includes('connector')) {
    return { kind: 'line', preserveCustomPath: false }
  }
  if (s === 'rect') return { kind: 'rect', preserveCustomPath: false }
  if (s === 'roundrect') return { kind: 'roundRect', preserveCustomPath: false }
  if (s === 'flowchartterminator') return { kind: 'pill', preserveCustomPath: false }
  if (s === 'ellipse' || s === 'oval') return { kind: 'ellipse', preserveCustomPath: false }
  if (s === 'triangle' || s === 'rttriangle') return { kind: 'triangle', preserveCustomPath: s === 'rttriangle' }
  if (s === 'diamond') return { kind: 'diamond', preserveCustomPath: false }
  if (s.includes('callout')) return { kind: 'callout', preserveCustomPath: false }
  if (s === 'rightarrow' || s === 'notchedrightarrow') return { kind: 'rightArrow', preserveCustomPath: false }
  if (s.startsWith('star')) return { kind: 'star', preserveCustomPath: false }
  return { kind: 'rect', preserveCustomPath: true }
}

function mapLineCap(end?: { type: string }): LineCapKind {
  if (!end || end.type === 'none') return 'none'
  if (end.type === 'oval') return 'dot'
  return 'arrow'
}

function extractFillColorAndOpacity(
  fill: PptxJsonFill | null | undefined,
  defaultColor = 'transparent'
): { fill: string; fillOpacity: number } {
  if (!fill) return { fill: defaultColor, fillOpacity: 1 }
  if (fill.type === 'color') {
    if (!fill.value) return { fill: 'transparent', fillOpacity: 1 }
    const c = normalizeCssColor(fill.value, defaultColor)
    if (c.startsWith('#') && c.length === 9) {
      const alpha = Number.parseInt(c.slice(7, 9), 16) / 255
      return { fill: c.slice(0, 7), fillOpacity: Number.isFinite(alpha) ? alpha : 1 }
    }
    return { fill: c, fillOpacity: 1 }
  }
  if (fill.type === 'gradient' && fill.value?.colors?.length) {
    return { fill: normalizeCssColor(fill.value.colors[0].color, defaultColor), fillOpacity: 1 }
  }
  return { fill: defaultColor, fillOpacity: 1 }
}

function convertPptxJsonText(el: PptxJsonText, offsetX = 0, offsetY = 0, groupId?: string): TextElement {
  const paras = parsePptxHtmlToParagraphs(el.content || '')
  const { fill, fillOpacity } = extractFillColorAndOpacity(el.fill, 'transparent')
  const maxFs = Math.max(0, ...paras.flatMap((p) => p.runs.map((r) => r.fontSize)))
  return makeTextElement({
    id: uid('txt'),
    name: el.name,
    role: maxFs >= 28 ? 'title' : undefined,
    x: Math.round((el.left + offsetX) * 100) / 100,
    y: Math.round((el.top + offsetY) * 100) / 100,
    width: Math.max(24, Math.round(el.width * 100) / 100),
    height: Math.max(18, Math.round(el.height * 100) / 100),
    rotation: el.rotate || 0,
    opacity: 1,
    groupId,
    paragraphs: paras.length > 0 ? paras : [makeParagraph('')],
    fill,
    fillOpacity,
    strokeColor: el.borderWidth > 0 ? normalizeCssColor(el.borderColor, '#CBD5E1') : 'transparent',
    strokeWidth: el.borderWidth || 0,
    strokeDash: (el.borderType as StrokeDash) || 'solid',
    padding: el.textInset ? Math.round((el.textInset.l + el.textInset.t) / 2) : 6,
    vAlign: mapVAlign(el.vAlign)
  })
}

function convertPptxJsonShape(el: PptxJsonShape, offsetX = 0, offsetY = 0, groupId?: string): ShapeElement {
  const mapped = mapOoxmlShapeType(el.shapType, el.strokeOnly)
  const { fill, fillOpacity } = extractFillColorAndOpacity(
    el.fill,
    mapped.kind === 'line' ? 'transparent' : 'transparent'
  )
  const paras = parsePptxHtmlToParagraphs(el.content || '', { align: 'center' })
  const theme = getDeckTheme('slate-light')
  const isLine = mapped.kind === 'line'
  const rawW = Math.round(el.width * 100) / 100
  const rawH = Math.round(el.height * 100) / 100

  // Convert diagonal OOXML line box (x,y,w,h + flipH/flipV) into our horizontal line + rotation when needed
  let x = Math.round((el.left + offsetX) * 100) / 100
  let y = Math.round((el.top + offsetY) * 100) / 100
  let width = Math.max(16, rawW)
  let height = isLine ? Math.max(20, rawH) : Math.max(12, rawH)
  let rotation = el.rotate || 0

  if (isLine && (rawH > 4 || rawW < 4) && !el.rotate) {
    const dx = el.isFlipH ? -rawW : rawW
    const dy = el.isFlipV ? -rawH : rawH
    const len = Math.max(16, Math.hypot(dx, dy))
    const cx = x + rawW / 2
    const cy = y + rawH / 2
    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI
    x = Math.round((cx - len / 2) * 100) / 100
    y = Math.round((cy - 12) * 100) / 100
    width = Math.round(len * 100) / 100
    height = 24
    rotation = Math.round(((angleDeg % 360) + 360) % 360 * 10) / 10
  }

  return makeShapeElement(
    mapped.kind,
    { x, y, width, height },
    theme,
    {
      id: uid('shp'),
      name: el.name,
      rotation,
      groupId,
      fill: isLine ? 'transparent' : fill,
      fillOpacity,
      strokeColor:
        el.borderWidth > 0 || isLine
          ? normalizeCssColor(el.borderColor, theme.accent)
          : 'transparent',
      strokeWidth: isLine ? Math.max(1.5, el.borderWidth || 2) : (el.borderWidth || 0),
      strokeDash: (el.borderType as StrokeDash) || 'solid',
      cornerRadius:
        mapped.kind === 'roundRect'
          ? Math.round(
              Math.min(width, height) *
                (typeof el.keypoints?.adj === 'number' ? Math.min(0.5, Math.max(0.04, el.keypoints.adj)) : 0.16)
            )
          : 0,
      lineStartCap: mapLineCap(el.headEnd),
      lineEndCap: mapLineCap(el.tailEnd),
      customSvgPath: mapped.preserveCustomPath && el.path ? el.path : undefined,
      customViewBox: mapped.preserveCustomPath && el.pathViewBox ? el.pathViewBox : undefined,
      paragraphs: paras,
      vAlign: mapVAlign(el.vAlign),
      padding: el.textInset ? Math.round((el.textInset.l + el.textInset.t) / 2) : 8
    }
  )
}

function convertPptxJsonTable(el: PptxJsonTable, offsetX = 0, offsetY = 0, groupId?: string): TableElement {
  const theme = getDeckTheme('slate-light')
  const rows: TableCellModel[][] = el.data.map((srcRow, rIdx) =>
    srcRow
      .filter((c) => !c.hMerge && !c.vMerge)
      .map((cell) => {
        const paras = parsePptxHtmlToParagraphs(cell.text || '')
        const txt = plainTextOfParagraphs(paras)
        const firstAlign = paras[0]?.align ?? 'left'
        const hasBold = cell.fontBold || paras.some((p) => p.runs.some((r) => r.bold))
        return {
          text: txt,
          align: firstAlign,
          bold: hasBold || rIdx === 0,
          color: cell.fontColor ? normalizeCssColor(cell.fontColor) : undefined,
          fill: cell.fillColor ? normalizeCssColor(cell.fillColor) : undefined,
          rowSpan: cell.rowSpan && cell.rowSpan > 1 ? cell.rowSpan : undefined,
          colSpan: cell.colSpan && cell.colSpan > 1 ? cell.colSpan : undefined
        }
      })
  )

  const headerCellFill = el.data[0]?.[0]?.fillColor
  const headerCellText = el.data[0]?.[0]?.fontColor

  return {
    id: uid('tbl'),
    type: 'table',
    x: Math.round((el.left + offsetX) * 100) / 100,
    y: Math.round((el.top + offsetY) * 100) / 100,
    width: Math.max(80, Math.round(el.width * 100) / 100),
    height: Math.max(48, Math.round(el.height * 100) / 100),
    rotation: 0,
    opacity: 1,
    groupId,
    rows: rows.length > 0 ? rows : [[{ text: '' }]],
    colWidths: el.colWidths?.length ? [...el.colWidths] : [el.width],
    rowHeights: el.rowHeights?.length ? [...el.rowHeights] : [el.height],
    headerRow: true,
    stripedRows: !headerCellFill,
    borderColor:
      el.borders?.top?.borderColor
        ? normalizeCssColor(el.borders.top.borderColor, theme.border)
        : theme.border,
    headerFill: headerCellFill ? normalizeCssColor(headerCellFill, theme.accent) : theme.accent,
    headerColor: headerCellText ? normalizeCssColor(headerCellText, '#FFFFFF') : '#FFFFFF',
    cellFill: '#FFFFFF',
    stripeFill: theme.surface,
    textColor: theme.bodyColor,
    fontSize: 13
  }
}

function convertPptxJsonChart(el: PptxJsonChart, offsetX = 0, offsetY = 0, groupId?: string): ChartElement {
  const theme = getDeckTheme('slate-light')
  let chartKind: ChartKind = 'column'
  const ct = el.chartType
  if (ct === 'pieChart' || ct === 'pie3DChart') chartKind = 'pie'
  else if (ct === 'doughnutChart') chartKind = 'doughnut'
  else if (ct === 'lineChart' || ct === 'line3DChart' || ct === 'areaChart' || ct === 'area3DChart') {
    chartKind = 'line'
  } else if ((ct === 'barChart' || ct === 'bar3DChart') && 'barDir' in el && el.barDir === 'bar') {
    chartKind = 'bar'
  }

  let categories: string[] = []
  const series: { name: string; values: number[]; color?: string }[] = []
  const rawColors = (el.colors || []).filter(Boolean).map((c) => normalizeCssColor(c, ''))

  if (el.chartType === 'comboChart') {
    for (const grp of el.groups || []) {
      if ('data' in grp && Array.isArray(grp.data)) {
        for (const item of grp.data) {
          if ('xlabels' in item && item.xlabels) {
            if (categories.length === 0) {
              categories = item.values.map((pt) => item.xlabels[String(pt.x)] ?? String(pt.x))
            }
            series.push({
              name: String(item.key ?? `Series ${series.length + 1}`),
              values: item.values.map((pt) => Number(pt.y) || 0)
            })
          }
        }
      }
    }
  } else if (el.chartType === 'scatterChart' || el.chartType === 'bubbleChart') {
    chartKind = 'line'
    const first = el.data?.[0]
    categories = first ? first.values.map((pt) => String(pt.x)) : ['1']
    for (const s of el.data || []) {
      series.push({
        name: String(s.key ?? `Series ${series.length + 1}`),
        values: s.values.map((pt) => Number(pt.y) || 0)
      })
    }
  } else if ('data' in el && Array.isArray(el.data)) {
    for (const item of el.data) {
      if (categories.length === 0) {
        categories = item.values.map((pt) => item.xlabels?.[String(pt.x)] ?? String(pt.x))
      }
      series.push({
        name: String(item.key ?? `Series ${series.length + 1}`),
        values: item.values.map((pt) => Number(pt.y) || 0)
      })
    }
  }

  if (categories.length === 0) categories = ['Q1', 'Q2', 'Q3', 'Q4']
  if (series.length === 0) series.push({ name: 'Series 1', values: categories.map(() => 10) })

  return {
    id: uid('cht'),
    type: 'chart',
    x: Math.round((el.left + offsetX) * 100) / 100,
    y: Math.round((el.top + offsetY) * 100) / 100,
    width: Math.max(140, Math.round(el.width * 100) / 100),
    height: Math.max(100, Math.round(el.height * 100) / 100),
    rotation: 0,
    opacity: 1,
    groupId,
    chartKind,
    title: '',
    categories,
    series,
    palette: rawColors.length >= 2 ? rawColors : [...theme.chartPalette],
    showLegend: true,
    showGrid: true,
    showValues: false,
    backgroundColor: 'transparent',
    borderColor: theme.border,
    textColor: theme.titleColor
  }
}

function convertPptxJsonElements(
  rawElements: readonly PptxJsonElement[],
  offsetX = 0,
  offsetY = 0,
  inheritedGroupId?: string
): SlideElement[] {
  const sorted = [...rawElements].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  const out: SlideElement[] = []

  for (const el of sorted) {
    if (el.type === 'group') {
      const gid = inheritedGroupId ?? uid('grp')
      const children = convertPptxJsonElements(
        el.elements || [],
        offsetX + (el.left || 0),
        offsetY + (el.top || 0),
        gid
      )
      out.push(...children)
    } else if (el.type === 'text') {
      out.push(convertPptxJsonText(el, offsetX, offsetY, inheritedGroupId))
    } else if (el.type === 'shape') {
      out.push(convertPptxJsonShape(el, offsetX, offsetY, inheritedGroupId))
    } else if (el.type === 'image') {
      if (el.base64) {
        const mimeMatch = /^data:([^;,]+)/.exec(el.base64)
        const img: ImageElement = {
          id: uid('img'),
          type: 'image',
          x: Math.round((el.left + offsetX) * 100) / 100,
          y: Math.round((el.top + offsetY) * 100) / 100,
          width: Math.max(16, Math.round(el.width * 100) / 100),
          height: Math.max(16, Math.round(el.height * 100) / 100),
          rotation: el.rotate || 0,
          opacity: el.opacity ?? 1,
          groupId: inheritedGroupId,
          dataUrl: el.base64,
          mimeType: mimeMatch?.[1] ?? 'image/png',
          mediaName: el.ref ? el.ref.split('/').pop() : undefined,
          objectFit: 'contain',
          cornerRadius: el.geom === 'roundRect' ? 12 : 0,
          strokeColor: el.borderWidth > 0 ? normalizeCssColor(el.borderColor, '#CBD5E1') : 'transparent',
          strokeWidth: el.borderWidth || 0,
          strokeDash: (el.borderType as StrokeDash) || 'solid'
        }
        out.push(img)
      }
    } else if (el.type === 'table') {
      out.push(convertPptxJsonTable(el, offsetX, offsetY, inheritedGroupId))
    } else if (el.type === 'chart') {
      out.push(convertPptxJsonChart(el, offsetX, offsetY, inheritedGroupId))
    } else if (el.type === 'diagram') {
      const gid = inheritedGroupId ?? uid('grp')
      const children = convertPptxJsonElements(
        el.elements || [],
        offsetX + (el.left || 0),
        offsetY + (el.top || 0),
        gid
      )
      out.push(...children)
    } else if (el.type === 'math') {
      if (el.picBase64) {
        out.push({
          id: uid('img'),
          type: 'image',
          x: Math.round((el.left + offsetX) * 100) / 100,
          y: Math.round((el.top + offsetY) * 100) / 100,
          width: Math.max(24, el.width),
          height: Math.max(18, el.height),
          rotation: 0,
          opacity: 1,
          groupId: inheritedGroupId,
          dataUrl: el.picBase64,
          mimeType: 'image/png',
          alt: el.latex || 'Equation',
          objectFit: 'contain',
          cornerRadius: 0,
          strokeColor: 'transparent',
          strokeWidth: 0,
          strokeDash: 'solid'
        })
      } else if (el.latex) {
        out.push(
          makeTextElement({
            x: el.left + offsetX,
            y: el.top + offsetY,
            width: Math.max(60, el.width),
            height: Math.max(28, el.height),
            groupId: inheritedGroupId,
            paragraphs: [makeParagraph(el.latex, { fontFamily: 'Cascadia Mono', fontSize: 16 })]
          })
        )
      }
    }
  }

  return out
}

// ---------------------------------------------------------------------------
// Direct OOXML Metadata Extraction (Slide Order, EMU Size, Hidden Flag, Speaker Notes)
// ---------------------------------------------------------------------------

interface RawSlideZipMeta {
  slidePath: string
  slideId: number
  hidden: boolean
  notesPath?: string
  notesText?: string
  chartTitles: string[]
}

function extractNotesTextFromXml(notesXml: string): string {
  const doc = parseXml(notesXml)
  const spList = findDescendants(doc, 'sp')
  const paragraphs: string[] = []

  for (const sp of spList) {
    // Skip slide number (`sldNum`), header (`hdr`), footer (`ftr`), or slide image (`sldImg`) placeholders
    const ph = findDescendants(sp, 'ph')[0]
    const phType = ph ? attr(ph, 'type') : undefined
    if (phType && phType !== 'body') continue

    const txBody = findChild(sp, 'txBody')
    if (!txBody) continue
    for (const p of findChildren(txBody, 'p')) {
      const runs = findDescendants(p, 't').map((t) => textContent(t))
      paragraphs.push(runs.join(''))
    }
  }

  return paragraphs.join('\n').trim()
}

function extractChartTitleFromXml(chartXml: string): string {
  const doc = parseXml(chartXml)
  const chartNode = findDescendants(doc, 'chart')[0]
  const titleNode = findChild(chartNode, 'title')
  if (!titleNode) return ''
  return findDescendants(titleNode, 't')
    .map((t) => textContent(t))
    .join('')
    .trim()
}

function inspectPptxZipMetadata(zip: Record<string, Uint8Array>): {
  widthPt?: number
  heightPt?: number
  slidesMeta: RawSlideZipMeta[]
} {
  const presBytes = zip['ppt/presentation.xml']
  if (!presBytes) return { slidesMeta: [] }

  const presDoc = parseXml(strFromU8(presBytes))
  const sldSz = findDescendants(presDoc, 'sldSz')[0]
  let widthPt: number | undefined
  let heightPt: number | undefined
  if (sldSz) {
    const cx = Number.parseInt(attr(sldSz, 'cx') ?? '', 10)
    const cy = Number.parseInt(attr(sldSz, 'cy') ?? '', 10)
    if (Number.isFinite(cx) && cx > 0 && Number.isFinite(cy) && cy > 0) {
      widthPt = Math.round((cx / EMU_PER_PT) * 100) / 100
      heightPt = Math.round((cy / EMU_PER_PT) * 100) / 100
    }
  }

  // Map rId -> target in ppt/_rels/presentation.xml.rels
  const relMap = new Map<string, string>()
  const presRelsBytes = zip['ppt/_rels/presentation.xml.rels']
  if (presRelsBytes) {
    const relsDoc = parseXml(strFromU8(presRelsBytes))
    for (const rel of findDescendants(relsDoc, 'Relationship')) {
      const id = attr(rel, 'Id')
      const target = attr(rel, 'Target')
      if (id && target) {
        relMap.set(id, resolveZipRelPath('ppt/presentation.xml', target))
      }
    }
  }

  const slidesMeta: RawSlideZipMeta[] = []
  const sldIdLst = findDescendants(presDoc, 'sldIdLst')[0]
  const sldIds = sldIdLst ? findChildren(sldIdLst, 'sldId') : []

  for (const sldIdEl of sldIds) {
    const rId = attr(sldIdEl, 'r:id') ?? attr(sldIdEl, 'id')
    const numId = Number.parseInt(attr(sldIdEl, 'id') ?? '256', 10)
    const slidePath = rId ? relMap.get(rId) : undefined
    if (!slidePath || !zip[slidePath]) continue

    const sldXmlStr = strFromU8(zip[slidePath])
    const sldDoc = parseXml(sldXmlStr)
    const sldRoot = findChild(sldDoc, 'sld')
    const showAttr = attr(sldRoot, 'show')
    const hidden = showAttr === '0' || showAttr === 'false'

    let notesPath: string | undefined
    let notesText: string | undefined
    const chartTitles: string[] = []

    const slideRelsPath = relsPathFor(slidePath)
    if (zip[slideRelsPath]) {
      const sRelsDoc = parseXml(strFromU8(zip[slideRelsPath]))
      for (const rel of findDescendants(sRelsDoc, 'Relationship')) {
        const type = attr(rel, 'Type') ?? ''
        const target = attr(rel, 'Target')
        if (!target) continue
        const resolved = resolveZipRelPath(slidePath, target)
        if (type.endsWith('/notesSlide') && zip[resolved]) {
          notesPath = resolved
          notesText = extractNotesTextFromXml(strFromU8(zip[resolved]))
        } else if (type.endsWith('/chart') && zip[resolved]) {
          chartTitles.push(extractChartTitleFromXml(strFromU8(zip[resolved])))
        }
      }
    }

    slidesMeta.push({
      slidePath,
      slideId: Number.isFinite(numId) ? numId : 256 + slidesMeta.length,
      hidden,
      notesPath,
      notesText,
      chartTitles
    })
  }

  return { widthPt, heightPt, slidesMeta }
}

// ---------------------------------------------------------------------------
// Public Reader: parsePptxBytes & deckFromLegacyPpt
// ---------------------------------------------------------------------------

export async function parsePptxBytes(bytes: Uint8Array | null | undefined): Promise<PresentationDeck> {
  if (!bytes || bytes.byteLength === 0) {
    return createNewDefaultDeck('slate-light')
  }

  const zip = unzipSync(bytes)
  const meta = inspectPptxZipMetadata(zip)

  // Slice an exact ArrayBuffer for pptxtojson
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const parsed = await parsePptxToJson(ab, { imageMode: 'base64' })

  const widthPt = meta.widthPt ?? parsed.size?.width ?? 960
  const heightPt = meta.heightPt ?? parsed.size?.height ?? 540

  const slides: SlideModel[] = parsed.slides.map((rawSlide, idx) => {
    const zipMeta = meta.slidesMeta[idx]
    const elements = convertPptxJsonElements(rawSlide.elements || [])
    const layoutElements = rawSlide.layoutElements?.length
      ? convertPptxJsonElements(rawSlide.layoutElements)
      : undefined

    // Attach chart titles extracted from ppt/charts/chart*.xml when present
    if (zipMeta?.chartTitles.length) {
      let cIdx = 0
      for (const el of elements) {
        if (el.type === 'chart' && cIdx < zipMeta.chartTitles.length) {
          if (!el.title && zipMeta.chartTitles[cIdx]) {
            el.title = zipMeta.chartTitles[cIdx]
          }
          cIdx++
        }
      }
    }

    const notes =
      zipMeta?.notesText !== undefined && zipMeta.notesText.length > 0
        ? zipMeta.notesText
        : (rawSlide.note ?? '').trim()

    return {
      id: uid('sld'),
      layout: 'blank',
      background: convertFillToBackground(rawSlide.fill),
      elements,
      layoutElements,
      notes,
      hidden: zipMeta?.hidden ?? false,
      dirty: false,
      sourceSlidePath: zipMeta?.slidePath,
      sourceNotesPath: zipMeta?.notesPath,
      sourceSlideId: zipMeta?.slideId
    }
  })

  if (slides.length === 0) {
    const fallback = createNewDefaultDeck('slate-light')
    fallback.widthPt = widthPt
    fallback.heightPt = heightPt
    return fallback
  }

  // Detect whether first slide looks dark to pick matching theme palette
  const firstBg = slides[0].background
  let themeId: DeckThemeId = 'slate-light'
  if (firstBg.kind === 'solid') {
    const { hex } = toOoxmlHex(firstBg.color, 'FFFFFF')
    const r = Number.parseInt(hex.slice(0, 2), 16)
    const g = Number.parseInt(hex.slice(2, 4), 16)
    const b = Number.parseInt(hex.slice(4, 6), 16)
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    if (lum < 75) themeId = 'obsidian-mint'
    else if (hex === 'FAF7F2') themeId = 'warm-editorial'
  }

  return {
    format: 'pptx',
    widthPt,
    heightPt,
    themeId,
    slides,
    originalZip: zip
  }
}

export function deckFromLegacyPpt(payload: LegacyPptPayload): PresentationDeck {
  const theme = getDeckTheme('slate-light')
  const widthPt = payload.widthPt > 100 ? payload.widthPt : 960
  const heightPt = payload.heightPt > 100 ? payload.heightPt : 540
  const padX = Math.round(widthPt * 0.075)
  const padY = Math.round(heightPt * 0.095)
  const contentW = widthPt - padX * 2

  const slides: SlideModel[] = (payload.slides || []).map((s, idx) => {
    const elements: SlideElement[] = []
    const hasImage = !!s.imageDataUrl
    const hasBullets = s.bullets && s.bullets.some((b) => b.trim().length > 0)

    if (idx === 0 && !hasImage && (!s.bullets || s.bullets.length <= 1)) {
      elements.push(
        makeTextElement({
          role: 'title',
          x: padX,
          y: Math.round(heightPt * 0.3),
          width: contentW,
          height: Math.round(heightPt * 0.24),
          vAlign: 'bottom',
          paragraphs: [
            makeParagraph(s.title || 'Slide 1', {
              fontSize: 40,
              bold: true,
              color: theme.titleColor,
              align: 'center'
            })
          ]
        })
      )
      if (s.bullets?.[0]) {
        elements.push(
          makeTextElement({
            role: 'subtitle',
            x: Math.round(widthPt * 0.16),
            y: Math.round(heightPt * 0.56),
            width: Math.round(widthPt * 0.68),
            height: Math.round(heightPt * 0.16),
            paragraphs: [
              makeParagraph(s.bullets[0], {
                fontSize: 20,
                color: theme.mutedColor,
                align: 'center'
              })
            ]
          })
        )
      }
    } else {
      const leftW = hasImage ? Math.round(contentW * 0.5) : contentW
      if (s.title) {
        elements.push(
          makeTextElement({
            role: 'title',
            x: padX,
            y: padY,
            width: contentW,
            height: 64,
            paragraphs: [
              makeParagraph(s.title, {
                fontSize: 30,
                bold: true,
                color: theme.titleColor
              })
            ]
          })
        )
      }
      if (hasBullets) {
        elements.push(
          makeTextElement({
            role: 'body',
            x: padX,
            y: padY + 78,
            width: leftW,
            height: heightPt - padY * 2 - 78,
            paragraphs: s.bullets
              .filter((b) => b.trim().length > 0)
              .map((b) =>
                makeParagraph(b, {
                  fontSize: 19,
                  color: theme.bodyColor,
                  listType: 'bullet',
                  lineHeight: 1.35
                })
              )
          })
        )
      }
      if (s.imageDataUrl) {
        const imgX = hasBullets ? padX + leftW + 24 : padX
        const imgW = hasBullets ? contentW - leftW - 24 : contentW
        const imgY = s.title ? padY + 78 : padY
        const imgH = heightPt - padY - imgY
        elements.push({
          id: uid('img'),
          type: 'image',
          x: imgX,
          y: imgY,
          width: imgW,
          height: imgH,
          rotation: 0,
          opacity: 1,
          dataUrl: s.imageDataUrl,
          mimeType: 'image/png',
          objectFit: 'contain',
          cornerRadius: 8,
          strokeColor: 'transparent',
          strokeWidth: 0,
          strokeDash: 'solid'
        })
      }
    }

    return {
      id: uid('sld'),
      layout: hasImage ? 'title-visual' : idx === 0 ? 'title' : 'title-content',
      background: { kind: 'solid', color: theme.background },
      elements,
      notes: s.notes || '',
      hidden: false,
      dirty: true
    }
  })

  if (slides.length === 0) {
    slides.push(...createNewDefaultDeck('slate-light').slides)
  }

  return {
    format: 'ppt',
    widthPt,
    heightPt,
    themeId: 'slate-light',
    slides,
    warnings: payload.warnings
  }
}

// ---------------------------------------------------------------------------
// ECMA-376 (.pptx) OOXML Serializer & Lossless Partial Patcher
// ---------------------------------------------------------------------------

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'

const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const NS_C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
const NS_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types'

function ptToEmu(pt: number): number {
  return Math.round((Number.isFinite(pt) ? pt : 0) * EMU_PER_PT)
}

function degToOoxmlRot(deg: number): number {
  if (!deg) return 0
  return Math.round((((deg % 360) + 360) % 360) * 60000)
}

function solidFillXml(color: string, opacity = 1): string {
  if (!color || color === 'transparent' || color === 'none' || opacity <= 0) {
    return '<a:noFill/>'
  }
  const { hex, alpha } = toOoxmlHex(color, '0F172A')
  const effAlpha = Math.max(0, Math.min(1, alpha * opacity))
  if (effAlpha <= 0) return '<a:noFill/>'
  const alphaChild =
    effAlpha < 0.999 ? `<a:alpha val="${Math.round(effAlpha * 100000)}"/>` : ''
  return `<a:solidFill><a:srgbClr val="${hex}">${alphaChild}</a:srgbClr></a:solidFill>`
}

function strokeLineXml(
  color: string,
  widthPt: number,
  dash: StrokeDash,
  startCap?: LineCapKind,
  endCap?: LineCapKind
): string {
  if (widthPt <= 0 || !color || color === 'transparent' || color === 'none') {
    return '<a:ln><a:noFill/></a:ln>'
  }
  const prstDash = dash === 'dashed' ? 'dash' : dash === 'dotted' ? 'sysDot' : 'solid'
  const headXml =
    startCap === 'arrow'
      ? '<a:headEnd type="triangle" w="med" len="med"/>'
      : startCap === 'dot'
        ? '<a:headEnd type="oval" w="med" len="med"/>'
        : ''
  const tailXml =
    endCap === 'arrow'
      ? '<a:tailEnd type="triangle" w="med" len="med"/>'
      : endCap === 'dot'
        ? '<a:tailEnd type="oval" w="med" len="med"/>'
        : ''
  return `<a:ln w="${ptToEmu(widthPt)}">${solidFillXml(color)}<a:prstDash val="${prstDash}"/>${headXml}${tailXml}</a:ln>`
}

function serializeParagraphsToTxBody(
  paragraphs: readonly RichParagraph[],
  vAlign: VerticalAlign,
  paddingPt: number
): string {
  const anchor = vAlign === 'middle' ? 'ctr' : vAlign === 'bottom' ? 'b' : 't'
  const ins = ptToEmu(Math.max(0, paddingPt))
  const bodyPr = `<a:bodyPr wrap="square" rtlCol="0" anchor="${anchor}" lIns="${ins}" tIns="${ins}" rIns="${ins}" bIns="${ins}"><a:noAutofit/></a:bodyPr>`

  const pList =
    paragraphs.length > 0
      ? paragraphs
      : [{ align: 'left' as const, listType: 'none' as const, runs: [] }]

  const pXml = pList
    .map((p) => {
      const algn = p.align === 'center' ? 'ctr' : p.align === 'right' ? 'r' : 'l'
      const lvl = Math.max(0, Math.min(8, p.level ?? 0))
      const isList = p.listType === 'bullet' || p.listType === 'number'
      const marL = isList ? ` marL="${ptToEmu(18 + lvl * 18)}" indent="${-ptToEmu(14)}"` : ''
      const buXml =
        p.listType === 'bullet'
          ? '<a:buChar char="•"/>'
          : p.listType === 'number'
            ? '<a:buAutoNum type="arabicPeriod"/>'
            : '<a:buNone/>'
      const lnSpc =
        p.lineHeight && p.lineHeight > 0
          ? `<a:lnSpc><a:spcPct val="${Math.round(p.lineHeight * 100000)}"/></a:lnSpc>`
          : ''
      const pPr = `<a:pPr algn="${algn}" lvl="${lvl}"${marL}>${lnSpc}${buXml}</a:pPr>`

      const runsXml: string[] = []
      for (const r of p.runs) {
        const sz = Math.round(Math.max(6, r.fontSize || 18) * 100)
        const bAttr = r.bold ? ' b="1"' : ''
        const iAttr = r.italic ? ' i="1"' : ''
        const uAttr = r.underline ? ' u="sng"' : ''
        const sAttr = r.strike ? ' strike="sngStrike"' : ''
        const hlXml = r.highlight
          ? `<a:highlight><a:srgbClr val="${toOoxmlHex(r.highlight, 'FDE047').hex}"/></a:highlight>`
          : ''
        const fontXml = r.fontFamily
          ? `<a:latin typeface="${escAttr(r.fontFamily)}"/><a:ea typeface="${escAttr(r.fontFamily)}"/>`
          : ''
        const rPr = `<a:rPr lang="en-US" sz="${sz}"${bAttr}${iAttr}${uAttr}${sAttr} dirty="0">${solidFillXml(r.color || '#0F172A')}${hlXml}${fontXml}</a:rPr>`

        const lines = (r.text ?? '').split('\n')
        lines.forEach((seg, lIdx) => {
          if (lIdx > 0) runsXml.push(`<a:br>${rPr}</a:br>`)
          if (seg.length > 0 || lines.length === 1) {
            const preserve = /^\s|\s$/.test(seg) ? ' xml:space="preserve"' : ''
            runsXml.push(`<a:r>${rPr}<a:t${preserve}>${escXml(seg)}</a:t></a:r>`)
          }
        })
      }

      if (runsXml.length === 0) {
        runsXml.push('<a:endParaRPr lang="en-US" sz="1800" dirty="0"/>')
      }

      return `<a:p>${pPr}${runsXml.join('')}</a:p>`
    })
    .join('')

  return `<p:txBody>${bodyPr}<a:lstStyle/>${pXml}</p:txBody>`
}

function shapeKindToOoxmlPrst(
  kind: ShapeKind,
  width: number,
  height: number,
  cornerRadius: number
): { prst: string; avLst: string } {
  switch (kind) {
    case 'rect':
      if (cornerRadius > 0) {
        const adj = Math.round(Math.min(0.5, cornerRadius / Math.max(1, Math.min(width, height))) * 100000)
        return { prst: 'roundRect', avLst: `<a:gd name="adj" fmla="val ${adj}"/>` }
      }
      return { prst: 'rect', avLst: '' }
    case 'roundRect': {
      const r = cornerRadius || 12
      const adj = Math.round(Math.min(0.5, r / Math.max(1, Math.min(width, height))) * 100000)
      return { prst: 'roundRect', avLst: `<a:gd name="adj" fmla="val ${adj}"/>` }
    }
    case 'pill':
      return { prst: 'roundRect', avLst: '<a:gd name="adj" fmla="val 50000"/>' }
    case 'ellipse':
      return { prst: 'ellipse', avLst: '' }
    case 'triangle':
      return { prst: 'triangle', avLst: '' }
    case 'diamond':
      return { prst: 'diamond', avLst: '' }
    case 'callout':
      return { prst: 'wedgeRoundRectCallout', avLst: '' }
    case 'rightArrow':
      return { prst: 'rightArrow', avLst: '' }
    case 'star':
      return { prst: 'star5', avLst: '' }
    case 'line':
      return { prst: 'line', avLst: '' }
  }
}

function buildChartXml(chart: ChartElement): string {
  const categories = chart.categories.length > 0 ? chart.categories : ['Q1']
  const series = chart.series.length > 0 ? chart.series : [{ name: 'Series 1', values: [0] }]
  const palette =
    chart.palette && chart.palette.length > 0
      ? chart.palette
      : ['#0D9488', '#2563EB', '#D97706', '#E11D48']

  const buildSerList = (isPie: boolean): string =>
    series
      .slice(0, isPie ? 1 : series.length)
      .map((s, sIdx) => {
        const serColorHex = toOoxmlHex(s.color || palette[sIdx % palette.length], '0D9488').hex
        const dPtXml = isPie
          ? categories
              .map((_, cIdx) => {
                const sliceHex = toOoxmlHex(palette[cIdx % palette.length], '0D9488').hex
                return `<c:dPt><c:idx val="${cIdx}"/><c:spPr><a:solidFill><a:srgbClr val="${sliceHex}"/></a:solidFill></c:spPr></c:dPt>`
              })
              .join('')
          : ''
        const spPr = isPie
          ? ''
          : `<c:spPr><a:solidFill><a:srgbClr val="${serColorHex}"/></a:solidFill><a:ln w="25400"><a:solidFill><a:srgbClr val="${serColorHex}"/></a:solidFill></a:ln></c:spPr>`
        const catPts = categories
          .map((cat, cIdx) => `<c:pt idx="${cIdx}"><c:v>${escXml(cat)}</c:v></c:pt>`)
          .join('')
        const valPts = categories
          .map((_, cIdx) => `<c:pt idx="${cIdx}"><c:v>${Number(s.values[cIdx]) || 0}</c:v></c:pt>`)
          .join('')
        return (
          `<c:ser>` +
          `<c:idx val="${sIdx}"/><c:order val="${sIdx}"/>` +
          `<c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${escXml(s.name || `Series ${sIdx + 1}`)}</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
          spPr +
          dPtXml +
          `<c:cat><c:strLit><c:ptCount val="${categories.length}"/>${catPts}</c:strLit></c:cat>` +
          `<c:val><c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="${categories.length}"/>${valPts}</c:numLit></c:val>` +
          `</c:ser>`
        )
      })
      .join('')

  let plotChartXml = ''
  let axesXml = ''
  if (chart.chartKind === 'pie') {
    plotChartXml = `<c:pieChart><c:varyColors val="1"/>${buildSerList(true)}</c:pieChart>`
  } else if (chart.chartKind === 'doughnut') {
    plotChartXml = `<c:doughnutChart><c:varyColors val="1"/>${buildSerList(true)}<c:holeSize val="55"/></c:doughnutChart>`
  } else if (chart.chartKind === 'line') {
    plotChartXml =
      `<c:lineChart><c:grouping val="standard"/>${buildSerList(false)}` +
      `<c:axId val="101"/><c:axId val="102"/></c:lineChart>`
    axesXml =
      `<c:catAx><c:axId val="101"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="102"/></c:catAx>` +
      `<c:valAx><c:axId val="102"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="101"/></c:valAx>`
  } else {
    const barDir = chart.chartKind === 'bar' ? 'bar' : 'col'
    plotChartXml =
      `<c:barChart><c:barDir val="${barDir}"/><c:grouping val="clustered"/>${buildSerList(false)}` +
      `<c:axId val="101"/><c:axId val="102"/></c:barChart>`
    axesXml =
      `<c:catAx><c:axId val="101"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${barDir === 'bar' ? 'l' : 'b'}"/><c:crossAx val="102"/></c:catAx>` +
      `<c:valAx><c:axId val="102"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${barDir === 'bar' ? 'b' : 'l'}"/><c:majorGridlines/><c:crossAx val="101"/></c:valAx>`
  }

  const titleXml = chart.title.trim()
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${escXml(chart.title.trim())}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : '<c:autoTitleDeleted val="1"/>'
  const legendXml = chart.showLegend
    ? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>'
    : ''

  return (
    `${XML_HEADER}` +
    `<c:chartSpace xmlns:c="${NS_C}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">` +
    `<c:chart>${titleXml}<c:plotArea><c:layout/>${plotChartXml}${axesXml}</c:plotArea>${legendXml}<c:plotVisOnly val="1"/></c:chart>` +
    `</c:chartSpace>`
  )
}

interface SlideBuildResult {
  slideXml: string
  slideRelsXml: string
  mediaAdditions: { path: string; ext: string; mime: string; bytes: Uint8Array }[]
  chartAdditions: { path: string; xml: string }[]
}

function buildSlideXmlAndRels(
  slide: SlideModel,
  opts: {
    layoutRelTarget: string
    notesRelTarget?: string
    allocMediaIndex: () => number
    allocChartIndex: () => number
  }
): SlideBuildResult {
  const rels: { id: string; type: string; target: string }[] = [
    {
      id: 'rId1',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout',
      target: opts.layoutRelTarget
    }
  ]
  let nextRId = 2
  const allocRId = (type: string, target: string): string => {
    const id = `rId${nextRId++}`
    rels.push({ id, type, target })
    return id
  }

  if (opts.notesRelTarget) {
    allocRId(
      'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide',
      opts.notesRelTarget
    )
  }

  const mediaAdditions: SlideBuildResult['mediaAdditions'] = []
  const chartAdditions: SlideBuildResult['chartAdditions'] = []

  const embedDataUrlAsMedia = (dataUrl: string): string | null => {
    const parsed = parseDataUrl(dataUrl)
    if (!parsed) return null
    const mIdx = opts.allocMediaIndex()
    const fileName = `image${mIdx}.${parsed.ext}`
    const zipPath = `ppt/media/${fileName}`
    mediaAdditions.push({ path: zipPath, ext: parsed.ext, mime: parsed.mime, bytes: parsed.bytes })
    return allocRId(
      'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
      `../media/${fileName}`
    )
  }

  // Slide background
  let bgXml = ''
  if (slide.background.kind === 'solid') {
    bgXml = `<p:bg><p:bgPr>${solidFillXml(slide.background.color)}<a:effectLst/></p:bgPr></p:bg>`
  } else if (slide.background.kind === 'gradient' && slide.background.stops.length >= 2) {
    const gs = slide.background.stops
      .map(
        (st) =>
          `<a:gs pos="${Math.round(Math.max(0, Math.min(1, st.offset)) * 100000)}"><a:srgbClr val="${toOoxmlHex(st.color, 'FFFFFF').hex}"/></a:gs>`
      )
      .join('')
    const ang = degToOoxmlRot(slide.background.angleDeg)
    bgXml = `<p:bg><p:bgPr><a:gradFill rotWithShape="1"><a:gsLst>${gs}</a:gsLst><a:lin ang="${ang}" scaled="1"/></a:gradFill><a:effectLst/></p:bgPr></p:bg>`
  } else if (slide.background.kind === 'image' && slide.background.dataUrl) {
    const bgRId = embedDataUrlAsMedia(slide.background.dataUrl)
    if (bgRId) {
      bgXml = `<p:bg><p:bgPr><a:blipFill dpi="0" rotWithShape="1"><a:blip r:embed="${bgRId}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>`
    }
  }

  let shapeObjId = 2
  const spTreeItems: string[] = []

  for (const el of slide.elements) {
    const objId = shapeObjId++
    const rotAttr = el.rotation ? ` rot="${degToOoxmlRot(el.rotation)}"` : ''

    if (el.type === 'text') {
      const xfrm = `<a:xfrm${rotAttr}><a:off x="${ptToEmu(el.x)}" y="${ptToEmu(el.y)}"/><a:ext cx="${ptToEmu(el.width)}" cy="${ptToEmu(el.height)}"/></a:xfrm>`
      const { prst, avLst } = shapeKindToOoxmlPrst('rect', el.width, el.height, el.cornerRadius)
      const fillXml = solidFillXml(el.fill, el.fillOpacity * el.opacity)
      const lnXml = strokeLineXml(el.strokeColor, el.strokeWidth, el.strokeDash)
      const txBody = serializeParagraphsToTxBody(el.paragraphs, el.vAlign, el.padding)
      spTreeItems.push(
        `<p:sp>` +
          `<p:nvSpPr><p:cNvPr id="${objId}" name="${escAttr(el.name || `TextBox ${objId}`)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
          `<p:spPr>${xfrm}<a:prstGeom prst="${prst}"><a:avLst>${avLst}</a:avLst></a:prstGeom>${fillXml}${lnXml}</p:spPr>` +
          txBody +
          `</p:sp>`
      )
    } else if (el.type === 'shape') {
      const isLine = el.shapeKind === 'line'
      const lineY = isLine ? el.y + el.height / 2 : el.y
      const lineH = isLine ? 0 : el.height
      const xfrm = `<a:xfrm${rotAttr}><a:off x="${ptToEmu(el.x)}" y="${ptToEmu(lineY)}"/><a:ext cx="${ptToEmu(el.width)}" cy="${ptToEmu(lineH)}"/></a:xfrm>`
      const { prst, avLst } = shapeKindToOoxmlPrst(el.shapeKind, el.width, el.height, el.cornerRadius)
      const fillXml = isLine ? '<a:noFill/>' : solidFillXml(el.fill, el.fillOpacity * el.opacity)
      const lnXml = strokeLineXml(
        el.strokeColor,
        isLine ? Math.max(1.5, el.strokeWidth) : el.strokeWidth,
        el.strokeDash,
        isLine ? el.lineStartCap : undefined,
        isLine ? el.lineEndCap : undefined
      )
      const hasText = !isLine && el.paragraphs.some((p) => p.runs.some((r) => r.text.length > 0))
      const txBody = hasText
        ? serializeParagraphsToTxBody(el.paragraphs, el.vAlign, el.padding)
        : '<p:txBody><a:bodyPr rtlCol="0" anchor="ctr"/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody>'

      if (isLine) {
        spTreeItems.push(
          `<p:cxnSp>` +
            `<p:nvCxnSpPr><p:cNvPr id="${objId}" name="${escAttr(el.name || `Connector ${objId}`)}"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>` +
            `<p:spPr>${xfrm}<a:prstGeom prst="line"><a:avLst/></a:prstGeom>${lnXml}</p:spPr>` +
            `</p:cxnSp>`
        )
      } else {
        spTreeItems.push(
          `<p:sp>` +
            `<p:nvSpPr><p:cNvPr id="${objId}" name="${escAttr(el.name || `Shape ${objId}`)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
            `<p:spPr>${xfrm}<a:prstGeom prst="${prst}"><a:avLst>${avLst}</a:avLst></a:prstGeom>${fillXml}${lnXml}</p:spPr>` +
            txBody +
            `</p:sp>`
        )
      }
    } else if (el.type === 'image') {
      const rId = embedDataUrlAsMedia(el.dataUrl)
      if (!rId) continue
      const xfrm = `<a:xfrm${rotAttr}><a:off x="${ptToEmu(el.x)}" y="${ptToEmu(el.y)}"/><a:ext cx="${ptToEmu(el.width)}" cy="${ptToEmu(el.height)}"/></a:xfrm>`
      const { prst, avLst } = shapeKindToOoxmlPrst('rect', el.width, el.height, el.cornerRadius)
      const alphaXml =
        el.opacity < 0.999 ? `<a:alphaModFix amt="${Math.round(el.opacity * 100000)}"/>` : ''
      const lnXml = strokeLineXml(el.strokeColor, el.strokeWidth, el.strokeDash)
      spTreeItems.push(
        `<p:pic>` +
          `<p:nvPicPr><p:cNvPr id="${objId}" name="${escAttr(el.mediaName || `Picture ${objId}`)}" descr="${escAttr(el.alt || '')}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
          `<p:blipFill><a:blip r:embed="${rId}">${alphaXml}</a:blip><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
          `<p:spPr>${xfrm}<a:prstGeom prst="${prst}"><a:avLst>${avLst}</a:avLst></a:prstGeom>${lnXml}</p:spPr>` +
          `</p:pic>`
      )
    } else if (el.type === 'table') {
      const rowCount = Math.max(1, el.rows.length)
      const colCount = Math.max(1, ...el.rows.map((r) => r.length))
      const rawColSum = el.colWidths.reduce((a, b) => a + (b || 0), 0)
      const colPts = Array.from({ length: colCount }, (_, c) =>
        rawColSum > 0 && el.colWidths[c]
          ? (el.colWidths[c] / rawColSum) * el.width
          : el.width / colCount
      )
      const gridCols = colPts.map((w) => `<a:gridCol w="${ptToEmu(w)}"/>`).join('')
      const rowH = el.height / rowCount
      const borderLn = (side: string): string =>
        `<a:ln${side} w="${ptToEmu(0.75)}" cap="flat" cmpd="sng" algn="ctr">${solidFillXml(el.borderColor || '#CBD5E1')}<a:prstDash val="solid"/></a:ln${side}>`

      const trsXml = el.rows
        .map((row, rIdx) => {
          const isHdr = el.headerRow && rIdx === 0
          const defaultRowFill = isHdr
            ? el.headerFill
            : el.stripedRows && rIdx % 2 === 1
              ? el.stripeFill
              : el.cellFill
          const defaultRowText = isHdr ? el.headerColor : el.textColor

          const tcs = Array.from({ length: colCount }, (_, cIdx) => {
            const cell = row[cIdx] ?? { text: '' }
            const algn = cell.align === 'center' ? 'ctr' : cell.align === 'right' ? 'r' : 'l'
            const boldAttr = cell.bold || isHdr ? ' b="1"' : ''
            const sz = Math.round((el.fontSize || 13) * 100)
            const txtColor = cell.color || defaultRowText || '#0F172A'
            const cellBg = cell.fill || defaultRowFill || '#FFFFFF'
            const cellLines = (cell.text ?? '').split('\n')
            const cellParas = cellLines
              .map(
                (ln) =>
                  `<a:p><a:pPr algn="${algn}"/><a:r><a:rPr lang="en-US" sz="${sz}"${boldAttr} dirty="0">${solidFillXml(txtColor)}</a:rPr><a:t>${escXml(ln)}</a:t></a:r></a:p>`
              )
              .join('')
            return (
              `<a:tc>` +
              `<a:txBody><a:bodyPr/><a:lstStyle/>${cellParas}</a:txBody>` +
              `<a:tcPr marL="76200" marR="76200" marT="45720" marB="45720" anchor="ctr">` +
              `${borderLn('L')}${borderLn('R')}${borderLn('T')}${borderLn('B')}` +
              `${solidFillXml(cellBg)}` +
              `</a:tcPr>` +
              `</a:tc>`
            )
          }).join('')

          return `<a:tr h="${ptToEmu(el.rowHeights[rIdx] || rowH)}">${tcs}</a:tr>`
        })
        .join('')

      const xfrm = `<p:xfrm><a:off x="${ptToEmu(el.x)}" y="${ptToEmu(el.y)}"/><a:ext cx="${ptToEmu(el.width)}" cy="${ptToEmu(el.height)}"/></p:xfrm>`
      spTreeItems.push(
        `<p:graphicFrame>` +
          `<p:nvGraphicFramePr><p:cNvPr id="${objId}" name="Table ${objId}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
          xfrm +
          `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
          `<a:tbl><a:tblPr firstRow="${el.headerRow ? '1' : '0'}" bandRow="${el.stripedRows ? '1' : '0'}"/><a:tblGrid>${gridCols}</a:tblGrid>${trsXml}</a:tbl>` +
          `</a:graphicData></a:graphic>` +
          `</p:graphicFrame>`
      )
    } else if (el.type === 'chart') {
      const cIdx = opts.allocChartIndex()
      const chartFileName = `chart${cIdx}.xml`
      chartAdditions.push({ path: `ppt/charts/${chartFileName}`, xml: buildChartXml(el) })
      const cRId = allocRId(
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart',
        `../charts/${chartFileName}`
      )
      const xfrm = `<p:xfrm><a:off x="${ptToEmu(el.x)}" y="${ptToEmu(el.y)}"/><a:ext cx="${ptToEmu(el.width)}" cy="${ptToEmu(el.height)}"/></p:xfrm>`
      spTreeItems.push(
        `<p:graphicFrame>` +
          `<p:nvGraphicFramePr><p:cNvPr id="${objId}" name="${escAttr(el.title || `Chart ${objId}`)}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
          xfrm +
          `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">` +
          `<c:chart xmlns:c="${NS_C}" xmlns:r="${NS_R}" r:id="${cRId}"/>` +
          `</a:graphicData></a:graphic>` +
          `</p:graphicFrame>`
      )
    }
  }

  const showAttr = slide.hidden ? ' show="0"' : ''
  const slideXml =
    `${XML_HEADER}` +
    `<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"${showAttr}>` +
    `<p:cSld>${bgXml}` +
    `<p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `${spTreeItems.join('')}` +
    `</p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
    `</p:sld>`

  const relEntries = rels
    .map(
      (r) =>
        `<Relationship Id="${escAttr(r.id)}" Type="${escAttr(r.type)}" Target="${escAttr(r.target)}"/>`
    )
    .join('')
  const slideRelsXml = `${XML_HEADER}<Relationships xmlns="${NS_RELS}">${relEntries}</Relationships>`

  return { slideXml, slideRelsXml, mediaAdditions, chartAdditions }
}

function buildNotesSlideXmlAndRels(
  notesText: string,
  slideRelTarget: string,
  notesMasterRelTarget?: string
): { notesXml: string; notesRelsXml: string } {
  const paras = notesText
    .split(/\r?\n/)
    .map(
      (line) =>
        `<a:p><a:r><a:rPr lang="en-US" sz="1200" dirty="0"/><a:t>${escXml(line)}</a:t></a:r></a:p>`
    )
    .join('')

  const notesXml =
    `${XML_HEADER}` +
    `<p:notes xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    `<p:cSld><p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `<p:sp>` +
    `<p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="685800" y="4343400"/><a:ext cx="5486400" cy="4114800"/></a:xfrm></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody>` +
    `</p:sp>` +
    `</p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
    `</p:notes>`

  const rels: string[] = [
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="${escAttr(slideRelTarget)}"/>`
  ]
  if (notesMasterRelTarget) {
    rels.push(
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster" Target="${escAttr(notesMasterRelTarget)}"/>`
    )
  }
  const notesRelsXml = `${XML_HEADER}<Relationships xmlns="${NS_RELS}">${rels.join('')}</Relationships>`
  return { notesXml, notesRelsXml }
}

function buildTheme1Xml(deck: PresentationDeck): string {
  const theme = getDeckTheme(deck.themeId)
  const dk1 = toOoxmlHex(theme.dark ? '#090A0C' : theme.titleColor, '0F172A').hex
  const lt1 = toOoxmlHex(theme.dark ? theme.titleColor : theme.background, 'FFFFFF').hex
  const dk2 = toOoxmlHex(theme.bodyColor, '334155').hex
  const lt2 = toOoxmlHex(theme.surface, 'F4F6F9').hex
  const acc = Array.from({ length: 6 }, (_, i) =>
    toOoxmlHex(theme.chartPalette[i] || theme.accent, '0D9488').hex
  )

  return (
    `${XML_HEADER}` +
    `<a:theme xmlns:a="${NS_A}" name="${escAttr(theme.name)}">` +
    `<a:themeElements>` +
    `<a:clrScheme name="${escAttr(theme.name)}">` +
    `<a:dk1><a:srgbClr val="${dk1}"/></a:dk1>` +
    `<a:lt1><a:srgbClr val="${lt1}"/></a:lt1>` +
    `<a:dk2><a:srgbClr val="${dk2}"/></a:dk2>` +
    `<a:lt2><a:srgbClr val="${lt2}"/></a:lt2>` +
    `<a:accent1><a:srgbClr val="${acc[0]}"/></a:accent1>` +
    `<a:accent2><a:srgbClr val="${acc[1]}"/></a:accent2>` +
    `<a:accent3><a:srgbClr val="${acc[2]}"/></a:accent3>` +
    `<a:accent4><a:srgbClr val="${acc[3]}"/></a:accent4>` +
    `<a:accent5><a:srgbClr val="${acc[4]}"/></a:accent5>` +
    `<a:accent6><a:srgbClr val="${acc[5]}"/></a:accent6>` +
    `<a:hlink><a:srgbClr val="${acc[0]}"/></a:hlink>` +
    `<a:folHlink><a:srgbClr val="${acc[1]}"/></a:folHlink>` +
    `</a:clrScheme>` +
    `<a:fontScheme name="Studio">` +
    `<a:majorFont><a:latin typeface="${escAttr(theme.headingFont)}"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="${escAttr(theme.bodyFont)}"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>` +
    `</a:fontScheme>` +
    `<a:fmtScheme name="Studio">` +
    `<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
    `<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
    `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
    `</a:fmtScheme>` +
    `</a:themeElements>` +
    `<a:objectDefaults/><a:extraClrSchemeLst/>` +
    `</a:theme>`
  )
}

function buildFreshBasePackage(deck: PresentationDeck): Record<string, Uint8Array> {
  const entries: Record<string, Uint8Array> = {}
  const nowIso = new Date().toISOString()

  entries['_rels/.rels'] = strToU8(
    `${XML_HEADER}` +
      `<Relationships xmlns="${NS_RELS}">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
      `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>` +
      `</Relationships>`
  )

  entries['docProps/core.xml'] = strToU8(
    `${XML_HEADER}` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      `<dc:title>Presentation</dc:title>` +
      `<dc:creator>byndery</dc:creator>` +
      `<cp:lastModifiedBy>byndery</cp:lastModifiedBy>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>` +
      `<dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified>` +
      `</cp:coreProperties>`
  )

  entries['docProps/app.xml'] = strToU8(
    `${XML_HEADER}` +
      `<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">` +
      `<Application>byndery Presentation Studio</Application>` +
      `<PresentationFormat>Widescreen</PresentationFormat>` +
      `<Slides>${deck.slides.length}</Slides>` +
      `<Notes>${deck.slides.filter((s) => s.notes.trim().length > 0).length}</Notes>` +
      `<HiddenSlides>${deck.slides.filter((s) => s.hidden).length}</HiddenSlides>` +
      `</Properties>`
  )

  entries['ppt/presProps.xml'] = strToU8(
    `${XML_HEADER}<p:presentationPr xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"/>`
  )
  entries['ppt/viewProps.xml'] = strToU8(
    `${XML_HEADER}<p:viewPr xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:normalViewPr/><p:slideViewPr/></p:viewPr>`
  )
  entries['ppt/tableStyles.xml'] = strToU8(
    `${XML_HEADER}<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`
  )
  entries['ppt/theme/theme1.xml'] = strToU8(buildTheme1Xml(deck))

  entries['ppt/slideMasters/slideMaster1.xml'] = strToU8(
    `${XML_HEADER}` +
      `<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
      `<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>` +
      `<p:spTree>` +
      `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      `</p:spTree></p:cSld>` +
      `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
      `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
      `<p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles>` +
      `</p:sldMaster>`
  )

  entries['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = strToU8(
    `${XML_HEADER}` +
      `<Relationships xmlns="${NS_RELS}">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>` +
      `</Relationships>`
  )

  entries['ppt/slideLayouts/slideLayout1.xml'] = strToU8(
    `${XML_HEADER}` +
      `<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" type="blank" preserve="1">` +
      `<p:cSld name="Blank"><p:spTree>` +
      `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      `</p:spTree></p:cSld>` +
      `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
      `</p:sldLayout>`
  )

  entries['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = strToU8(
    `${XML_HEADER}` +
      `<Relationships xmlns="${NS_RELS}">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
      `</Relationships>`
  )

  entries['ppt/notesMasters/notesMaster1.xml'] = strToU8(
    `${XML_HEADER}` +
      `<p:notesMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
      `<p:cSld><p:spTree>` +
      `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
      `</p:spTree></p:cSld>` +
      `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
      `<p:notesStyle/>` +
      `</p:notesMaster>`
  )

  entries['ppt/notesMasters/_rels/notesMaster1.xml.rels'] = strToU8(
    `${XML_HEADER}` +
      `<Relationships xmlns="${NS_RELS}">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>` +
      `</Relationships>`
  )

  return entries
}

function highestNumberMatching(paths: Iterable<string>, re: RegExp): number {
  let max = 0
  for (const p of paths) {
    const m = re.exec(p)
    if (m) {
      const n = Number.parseInt(m[1], 10)
      if (Number.isFinite(n) && n > max) max = n
    }
  }
  return max
}

function findFirstExistingLayoutRelTarget(zip: Record<string, Uint8Array>): string {
  for (const k of Object.keys(zip)) {
    if (/^ppt\/slideLayouts\/slideLayout\d+\.xml$/i.test(k)) {
      return `../slideLayouts/${k.split('/').pop()}`
    }
  }
  return '../slideLayouts/slideLayout1.xml'
}

function findFirstExistingNotesMasterPath(zip: Record<string, Uint8Array>): string | null {
  for (const k of Object.keys(zip)) {
    if (/^ppt\/notesMasters\/notesMaster\d+\.xml$/i.test(k)) {
      return k
    }
  }
  return null
}

/**
 * Serializes a `PresentationDeck` to a standards-compliant ECMA-376 `.pptx` archive (`Uint8Array`).
 * When `deck.originalZip` is present (and `opts.forceFreshPackage` is not set), untouched slides
 * (`!slide.dirty`) keep their original `ppt/slides/slideN.xml` and `_rels` byte-for-byte intact!
 */
export function serializePptxBytes(
  deck: PresentationDeck,
  opts: { forceFreshPackage?: boolean } = {}
): Uint8Array {
  const canPatchOriginal =
    !opts.forceFreshPackage &&
    !!deck.originalZip &&
    !!deck.originalZip['ppt/presentation.xml'] &&
    !!deck.originalZip['[Content_Types].xml']

  const entries: Record<string, Uint8Array> = canPatchOriginal
    ? { ...deck.originalZip! }
    : buildFreshBasePackage(deck)

  let nextSlideNum = highestNumberMatching(Object.keys(entries), /^ppt\/slides\/slide(\d+)\.xml$/i) + 1
  let nextNotesNum =
    highestNumberMatching(Object.keys(entries), /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/i) + 1
  let nextMediaNum = highestNumberMatching(Object.keys(entries), /^ppt\/media\/image(\d+)\./i) + 1
  let nextChartNum = highestNumberMatching(Object.keys(entries), /^ppt\/charts\/chart(\d+)\.xml$/i) + 1

  if (!canPatchOriginal) {
    nextSlideNum = 1
    nextNotesNum = 1
    nextMediaNum = 1
    nextChartNum = 1
  }

  const defaultLayoutRel = findFirstExistingLayoutRelTarget(entries)
  const notesMasterPath = findFirstExistingNotesMasterPath(entries)
  const notesMasterRelFromNotes = notesMasterPath
    ? `../notesMasters/${notesMasterPath.split('/').pop()}`
    : undefined

  const usedSourceSlidePaths = new Set<string>()
  const activeSlideEntries: { slidePath: string; slideId: number }[] = []
  const newSlideOverrides = new Set<string>()
  const newNotesOverrides = new Set<string>()
  const newChartOverrides = new Set<string>()
  const mediaExts = new Set<string>()

  let nextSlideId = 256
  for (const s of deck.slides) {
    if (s.sourceSlideId && s.sourceSlideId >= nextSlideId) {
      nextSlideId = s.sourceSlideId + 1
    }
  }

  for (const slide of deck.slides) {
    const canKeepByteForByte =
      canPatchOriginal &&
      !slide.dirty &&
      !!slide.sourceSlidePath &&
      !!entries[slide.sourceSlidePath] &&
      !usedSourceSlidePaths.has(slide.sourceSlidePath)

    if (canKeepByteForByte) {
      const sp = slide.sourceSlidePath!
      usedSourceSlidePaths.add(sp)
      activeSlideEntries.push({
        slidePath: sp,
        slideId: slide.sourceSlideId ?? nextSlideId++
      })
      continue
    }

    // Reuse original slide path if modifying in place and not yet claimed; otherwise allocate a new slideN.xml
    let targetSlidePath: string
    if (
      canPatchOriginal &&
      slide.sourceSlidePath &&
      !usedSourceSlidePaths.has(slide.sourceSlidePath)
    ) {
      targetSlidePath = slide.sourceSlidePath
      usedSourceSlidePaths.add(targetSlidePath)
    } else {
      targetSlidePath = `ppt/slides/slide${nextSlideNum++}.xml`
    }

    const hasNotes = slide.notes.trim().length > 0
    let targetNotesPath: string | undefined
    if (hasNotes) {
      if (canPatchOriginal && slide.sourceNotesPath) {
        targetNotesPath = slide.sourceNotesPath
      } else {
        targetNotesPath = `ppt/notesSlides/notesSlide${nextNotesNum++}.xml`
      }
    }

    const notesRelTarget = targetNotesPath
      ? `../notesSlides/${targetNotesPath.split('/').pop()}`
      : undefined

    const built = buildSlideXmlAndRels(slide, {
      layoutRelTarget: defaultLayoutRel,
      notesRelTarget,
      allocMediaIndex: () => nextMediaNum++,
      allocChartIndex: () => nextChartNum++
    })

    entries[targetSlidePath] = strToU8(built.slideXml)
    entries[relsPathFor(targetSlidePath)] = strToU8(built.slideRelsXml)
    newSlideOverrides.add(`/${targetSlidePath}`)

    for (const m of built.mediaAdditions) {
      entries[m.path] = m.bytes
      mediaExts.add(m.ext)
    }
    for (const ch of built.chartAdditions) {
      entries[ch.path] = strToU8(ch.xml)
      newChartOverrides.add(`/${ch.path}`)
    }

    if (targetNotesPath) {
      const slideFileName = targetSlidePath.split('/').pop()!
      const builtNotes = buildNotesSlideXmlAndRels(
        slide.notes.trim(),
        `../slides/${slideFileName}`,
        notesMasterRelFromNotes
      )
      entries[targetNotesPath] = strToU8(builtNotes.notesXml)
      entries[relsPathFor(targetNotesPath)] = strToU8(builtNotes.notesRelsXml)
      newNotesOverrides.add(`/${targetNotesPath}`)
    }

    activeSlideEntries.push({
      slidePath: targetSlidePath,
      slideId: slide.sourceSlideId ?? nextSlideId++
    })
  }

  // Reconcile ppt/presentation.xml, ppt/_rels/presentation.xml.rels, and [Content_Types].xml
  if (canPatchOriginal) {
    patchExistingPresentationManifests(
      entries,
      deck,
      activeSlideEntries,
      newSlideOverrides,
      newNotesOverrides,
      newChartOverrides,
      mediaExts
    )
  } else {
    buildFreshPresentationManifests(
      entries,
      deck,
      activeSlideEntries,
      newSlideOverrides,
      newNotesOverrides,
      newChartOverrides,
      mediaExts
    )
  }

  return zipSync(entries, { level: 6 })
}

function buildFreshPresentationManifests(
  entries: Record<string, Uint8Array>,
  deck: PresentationDeck,
  activeSlides: { slidePath: string; slideId: number }[],
  slideOverrides: Set<string>,
  notesOverrides: Set<string>,
  chartOverrides: Set<string>,
  mediaExts: Set<string>
): void {
  const presRels: { id: string; type: string; target: string }[] = [
    {
      id: 'rId1',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
      target: 'slideMasters/slideMaster1.xml'
    },
    {
      id: 'rId2',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster',
      target: 'notesMasters/notesMaster1.xml'
    },
    {
      id: 'rId3',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps',
      target: 'presProps.xml'
    },
    {
      id: 'rId4',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps',
      target: 'viewProps.xml'
    },
    {
      id: 'rId5',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
      target: 'theme/theme1.xml'
    },
    {
      id: 'rId6',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles',
      target: 'tableStyles.xml'
    }
  ]

  let nextRId = 7
  const sldIdTags: string[] = []
  for (const s of activeSlides) {
    const rId = `rId${nextRId++}`
    const relTarget = s.slidePath.startsWith('ppt/') ? s.slidePath.slice(4) : s.slidePath
    presRels.push({
      id: rId,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
      target: relTarget
    })
    sldIdTags.push(`<p:sldId id="${s.slideId}" r:id="${rId}"/>`)
  }

  const cx = ptToEmu(deck.widthPt)
  const cy = ptToEmu(deck.heightPt)

  entries['ppt/presentation.xml'] = strToU8(
    `${XML_HEADER}` +
      `<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" saveSubsetFonts="1">` +
      `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
      `<p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst>` +
      `<p:sldIdLst>${sldIdTags.join('')}</p:sldIdLst>` +
      `<p:sldSz cx="${cx}" cy="${cy}"/>` +
      `<p:notesSz cx="6858000" cy="9144000"/>` +
      `</p:presentation>`
  )

  entries['ppt/_rels/presentation.xml.rels'] = strToU8(
    `${XML_HEADER}<Relationships xmlns="${NS_RELS}">` +
      presRels
        .map(
          (r) =>
            `<Relationship Id="${escAttr(r.id)}" Type="${escAttr(r.type)}" Target="${escAttr(r.target)}"/>`
        )
        .join('') +
      `</Relationships>`
  )

  const extDefaults: Record<string, string> = {
    rels: 'application/vnd.openxmlformats-package.relationships+xml',
    xml: 'application/xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml'
  }
  const neededExts = new Set<string>(['rels', 'xml', ...mediaExts])

  const overrides: string[] = [
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
    `<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>`,
    `<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>`,
    `<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>`,
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
    `<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>`,
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`,
    `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`
  ]

  for (const sp of slideOverrides) {
    overrides.push(
      `<Override PartName="${escAttr(sp)}" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    )
  }
  for (const np of notesOverrides) {
    overrides.push(
      `<Override PartName="${escAttr(np)}" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`
    )
  }
  for (const cp of chartOverrides) {
    overrides.push(
      `<Override PartName="${escAttr(cp)}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`
    )
  }

  const defaultsXml = [...neededExts]
    .filter((e) => extDefaults[e])
    .map((e) => `<Default Extension="${escAttr(e)}" ContentType="${escAttr(extDefaults[e])}"/>`)
    .join('')

  entries['[Content_Types].xml'] = strToU8(
    `${XML_HEADER}<Types xmlns="${NS_CT}">${defaultsXml}${overrides.join('')}</Types>`
  )
}

function patchExistingPresentationManifests(
  entries: Record<string, Uint8Array>,
  deck: PresentationDeck,
  activeSlides: { slidePath: string; slideId: number }[],
  slideOverrides: Set<string>,
  notesOverrides: Set<string>,
  chartOverrides: Set<string>,
  mediaExts: Set<string>
): void {
  // 1. Update ppt/_rels/presentation.xml.rels (keep non-slide relationships intact, rebuild slide relationships cleanly)
  const presRelsPath = 'ppt/_rels/presentation.xml.rels'
  const existingRelsDoc = entries[presRelsPath]
    ? parseXml(strFromU8(entries[presRelsPath]))
    : parseXml('<Relationships/>')
  const nonSlideRels: { id: string; type: string; target: string; targetMode?: string }[] = []
  let maxRIdNum = 0

  for (const rel of findDescendants(existingRelsDoc, 'Relationship')) {
    const id = attr(rel, 'Id') ?? ''
    const type = attr(rel, 'Type') ?? ''
    const target = attr(rel, 'Target') ?? ''
    const targetMode = attr(rel, 'TargetMode')
    const m = /^rId(\d+)$/i.exec(id)
    if (m) maxRIdNum = Math.max(maxRIdNum, Number.parseInt(m[1], 10))
    if (!type.endsWith('/slide')) {
      nonSlideRels.push({ id, type, target, targetMode })
    }
  }

  const sldIdTags: string[] = []
  const slideRels: { id: string; type: string; target: string }[] = []
  for (const s of activeSlides) {
    const rId = `rId${++maxRIdNum}`
    const relTarget = s.slidePath.startsWith('ppt/') ? s.slidePath.slice(4) : s.slidePath
    slideRels.push({
      id: rId,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
      target: relTarget
    })
    sldIdTags.push(`<p:sldId id="${s.slideId}" r:id="${rId}"/>`)
  }

  const allRelsXml = [
    ...nonSlideRels.map(
      (r) =>
        `<Relationship Id="${escAttr(r.id)}" Type="${escAttr(r.type)}" Target="${escAttr(r.target)}"${r.targetMode ? ` TargetMode="${escAttr(r.targetMode)}"` : ''}/>`
    ),
    ...slideRels.map(
      (r) =>
        `<Relationship Id="${escAttr(r.id)}" Type="${escAttr(r.type)}" Target="${escAttr(r.target)}"/>`
    )
  ].join('')
  entries[presRelsPath] = strToU8(
    `${XML_HEADER}<Relationships xmlns="${NS_RELS}">${allRelsXml}</Relationships>`
  )

  // 2. Patch <p:sldIdLst> and <p:sldSz> inside ppt/presentation.xml without clobbering other tags
  let presXml = strFromU8(entries['ppt/presentation.xml'])
  const newSldIdLst = `<p:sldIdLst>${sldIdTags.join('')}</p:sldIdLst>`
  if (/<p:sldIdLst\b[^>]*>[\s\S]*?<\/p:sldIdLst>/.test(presXml)) {
    presXml = presXml.replace(/<p:sldIdLst\b[^>]*>[\s\S]*?<\/p:sldIdLst>/, newSldIdLst)
  } else if (/<p:sldIdLst\b[^>]*\/>/.test(presXml)) {
    presXml = presXml.replace(/<p:sldIdLst\b[^>]*\/>/, newSldIdLst)
  } else {
    presXml = presXml.replace(/<\/p:sldMasterIdLst>/, `</p:sldMasterIdLst>${newSldIdLst}`)
  }

  const cx = ptToEmu(deck.widthPt)
  const cy = ptToEmu(deck.heightPt)
  if (/<p:sldSz\b[^>]*\/>/.test(presXml)) {
    presXml = presXml.replace(
      /<p:sldSz\b[^>]*\/>/,
      `<p:sldSz cx="${cx}" cy="${cy}"/>`
    )
  }
  entries['ppt/presentation.xml'] = strToU8(presXml)

  // 3. Patch [Content_Types].xml with any newly added slide, notesSlide, chart, or media extensions
  const ctDoc = parseXml(strFromU8(entries['[Content_Types].xml']))
  const defaultsMap = new Map<string, string>()
  const overridesMap = new Map<string, string>()

  for (const d of findDescendants(ctDoc, 'Default')) {
    const ext = attr(d, 'Extension')
    const ct = attr(d, 'ContentType')
    if (ext && ct) defaultsMap.set(ext.toLowerCase(), ct)
  }
  for (const ov of findDescendants(ctDoc, 'Override')) {
    const pn = attr(ov, 'PartName')
    const ct = attr(ov, 'ContentType')
    if (pn && ct) overridesMap.set(pn, ct)
  }

  const extMime: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml'
  }
  for (const ext of mediaExts) {
    if (!defaultsMap.has(ext) && extMime[ext]) {
      defaultsMap.set(ext, extMime[ext])
    }
  }

  for (const sp of slideOverrides) {
    overridesMap.set(sp, 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml')
  }
  for (const np of notesOverrides) {
    overridesMap.set(np, 'application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml')
  }
  for (const cp of chartOverrides) {
    overridesMap.set(cp, 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml')
  }

  const defaultsXml = [...defaultsMap.entries()]
    .map(([ext, ct]) => `<Default Extension="${escAttr(ext)}" ContentType="${escAttr(ct)}"/>`)
    .join('')
  const overridesXml = [...overridesMap.entries()]
    .map(([pn, ct]) => `<Override PartName="${escAttr(pn)}" ContentType="${escAttr(ct)}"/>`)
    .join('')

  entries['[Content_Types].xml'] = strToU8(
    `${XML_HEADER}<Types xmlns="${NS_CT}">${defaultsXml}${overridesXml}</Types>`
  )
}
