// Unified Rich Document AST, geometry helpers, base64 codecs, outline/stats
// extractors, and legacy .doc adapter. Pure TypeScript with zero DOM globals
// so Node 24 `node --test` and WebView2 share 100% identical behavior.

import type { JSONContent } from '@tiptap/core'
import type { LegacyDocPayload } from '../../../../../shared/api.ts'

export type DocJson = JSONContent

export type PageSizePreset = 'A4' | 'Letter'
export type PageOrientation = 'portrait' | 'landscape'
export type DocumentWorkflowMode = 'edit' | 'suggest' | 'read'
export type DocumentLayoutMode = 'paginated' | 'pageless'
export type DocumentCanvasTheme = 'adaptive' | 'paper'

export interface PageMarginsPt {
  top: number
  right: number
  bottom: number
  left: number
}

export interface PageSetup {
  size: PageSizePreset
  orientation: PageOrientation
  marginsPt: PageMarginsPt
  defaultFontFamily?: string
  defaultFontSizePt?: number
}

export interface DocCommentReply {
  id: string
  author: string
  date: string
  text: string
}

export interface DocComment {
  id: string
  author: string
  date: string
  text: string
  resolved?: boolean
  replies?: DocCommentReply[]
}

export interface RichDocument {
  content: DocJson
  pageSetup: PageSetup
  headerText: string
  footerText: string
  comments: DocComment[]
  /** Preserved original ZIP entry map for lossless .docx / .dotx / .docm roundtrip. */
  docxContainer?: Record<string, Uint8Array>
  /** Preserved original ZIP entry map for lossless .odt roundtrip. */
  odtContainer?: Record<string, Uint8Array>
  /** Non-fatal warnings collected while importing legacy or malformed files. */
  warnings?: string[]
}

export interface DocOutlineHeading {
  level: number
  text: string
  slug: string
  /** 0-based top-level block index in `doc.content` (or ProseMirror pos when live). */
  blockIndex: number
  pos?: number
  approxPage: number
}

export interface TrackedChangeSummary {
  id: string
  kind: 'insertion' | 'deletion'
  author: string
  date: string
  text: string
  blockIndex: number
  from?: number
  to?: number
}

export interface DocumentStats {
  words: number
  chars: number
  pages: number
  trackedChanges: number
  unresolvedComments: number
}

// ---------------------------------------------------------------------------
// Page Geometry & Unit Conversions (Points, Twips, EMUs, CSS Pixels @ 96 DPI)
// ---------------------------------------------------------------------------

export const PAGE_SIZES_PT: Record<PageSizePreset, { widthPt: number; heightPt: number }> = {
  A4: { widthPt: 595.3, heightPt: 841.9 },
  Letter: { widthPt: 612, heightPt: 792 }
}

export const DEFAULT_MARGINS_PT: PageMarginsPt = {
  top: 72,
  right: 72,
  bottom: 72,
  left: 72
}

export function createDefaultPageSetup(): PageSetup {
  return {
    size: 'A4',
    orientation: 'portrait',
    marginsPt: { ...DEFAULT_MARGINS_PT }
  }
}

export function createBlankRichDocument(): RichDocument {
  return {
    content: {
      type: 'doc',
      content: [{ type: 'paragraph' }]
    },
    pageSetup: createDefaultPageSetup(),
    headerText: '',
    footerText: '',
    comments: []
  }
}

export function pageDimensionsPt(setup: PageSetup): { widthPt: number; heightPt: number } {
  const base = PAGE_SIZES_PT[setup.size] ?? PAGE_SIZES_PT.A4
  return setup.orientation === 'landscape'
    ? { widthPt: base.heightPt, heightPt: base.widthPt }
    : { widthPt: base.widthPt, heightPt: base.heightPt }
}

export function pageDimensionsPx(setup: PageSetup): {
  widthPx: number
  heightPx: number
  padTopPx: number
  padRightPx: number
  padBottomPx: number
  padLeftPx: number
} {
  const { widthPt, heightPt } = pageDimensionsPt(setup)
  return {
    widthPx: Math.round(ptToPx(widthPt)),
    heightPx: Math.round(ptToPx(heightPt)),
    padTopPx: Math.round(ptToPx(setup.marginsPt.top)),
    padRightPx: Math.round(ptToPx(setup.marginsPt.right)),
    padBottomPx: Math.round(ptToPx(setup.marginsPt.bottom)),
    padLeftPx: Math.round(ptToPx(setup.marginsPt.left))
  }
}

/** 1 pt = 20 twips (1 inch = 72 pt = 1440 twips). */
export const ptToTwips = (pt: number): number => Math.round(pt * 20)
export const twipsToPt = (twips: number): number => Math.round((twips / 20) * 100) / 100

/** 96 CSS px = 72 pt => 1 pt = 4/3 px. */
export const ptToPx = (pt: number): number => (pt * 96) / 72
export const pxToPt = (px: number): number => (px * 72) / 96

/** 1 inch = 914400 EMU = 96 px => 1 px = 9525 EMU. */
export const pxToEmu = (px: number): number => Math.max(9525, Math.round(px * 9525))
export const emuToPx = (emu: number): number => Math.max(1, Math.round(emu / 9525))

/** Parses CSS/ODF length strings (`12cm`, `210mm`, `8.5in`, `72pt`, `160px`) to points. */
export function lengthToPt(raw: string | null | undefined, fallbackPt = 0): number {
  if (!raw) return fallbackPt
  const m = /^(-?\d+(?:\.\d+)?)\s*(pt|px|in|cm|mm)?$/i.exec(raw.trim())
  if (!m) return fallbackPt
  const val = parseFloat(m[1])
  if (!Number.isFinite(val)) return fallbackPt
  const unit = (m[2] ?? 'pt').toLowerCase()
  switch (unit) {
    case 'pt':
      return val
    case 'px':
      return pxToPt(val)
    case 'in':
      return val * 72
    case 'cm':
      return (val / 2.54) * 72
    case 'mm':
      return (val / 25.4) * 72
    default:
      return val
  }
}

export function lengthToPx(raw: string | null | undefined, fallbackPx = 0): number {
  if (!raw) return fallbackPx
  return Math.round(ptToPx(lengthToPt(raw, pxToPt(fallbackPx))))
}

// ---------------------------------------------------------------------------
// Universal Base64 & Image Data-URL Helpers (Zero DOM/Buffer runtime coupling)
// ---------------------------------------------------------------------------

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_LOOKUP = new Uint8Array(128)
B64_LOOKUP.fill(255)
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i
}

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength
  const parts: string[] = []
  let i = 0
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    parts.push(
      B64_CHARS[(n >> 18) & 63],
      B64_CHARS[(n >> 12) & 63],
      B64_CHARS[(n >> 6) & 63],
      B64_CHARS[n & 63]
    )
  }
  const rem = len - i
  if (rem === 1) {
    const n = bytes[i] << 16
    parts.push(B64_CHARS[(n >> 18) & 63], B64_CHARS[(n >> 12) & 63], '==')
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    parts.push(B64_CHARS[(n >> 18) & 63], B64_CHARS[(n >> 12) & 63], B64_CHARS[(n >> 6) & 63], '=')
  }
  return parts.join('')
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\s\r\n]+/g, '')
  if (!clean) return new Uint8Array(0)
  let pad = 0
  if (clean.endsWith('==')) pad = 2
  else if (clean.endsWith('=')) pad = 1
  const outLen = Math.max(0, Math.floor((clean.length * 3) / 4) - pad)
  const out = new Uint8Array(outLen)
  let outIdx = 0
  let acc = 0
  let bits = 0
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i)
    if (code === 61 /* '=' */) break
    const v = code < 128 ? B64_LOOKUP[code] : 255
    if (v === 255) continue
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      if (outIdx < outLen) {
        out[outIdx++] = (acc >> bits) & 0xff
      }
    }
  }
  return outIdx === outLen ? out : out.subarray(0, outIdx)
}

export function sniffImageMime(bytes: Uint8Array, pathHint = ''): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp'
  }
  const lower = pathHint.toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.bmp')) return 'image/bmp'
  return 'image/png'
}

export function mimeToExt(mime: string): string {
  const m = mime.toLowerCase()
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpeg'
  if (m.includes('gif')) return 'gif'
  if (m.includes('webp')) return 'webp'
  if (m.includes('svg')) return 'svg'
  if (m.includes('bmp')) return 'bmp'
  return 'png'
}

export function extToMime(ext: string): string {
  const e = ext.replace(/^\./, '').toLowerCase()
  if (e === 'jpg' || e === 'jpeg') return 'image/jpeg'
  if (e === 'gif') return 'image/gif'
  if (e === 'webp') return 'image/webp'
  if (e === 'svg') return 'image/svg+xml'
  if (e === 'bmp') return 'image/bmp'
  return 'image/png'
}

export function bytesToDataUrl(bytes: Uint8Array, mime?: string, pathHint = ''): string {
  const resolvedMime = mime || sniffImageMime(bytes, pathHint)
  return `data:${resolvedMime};base64,${bytesToBase64(bytes)}`
}

export function parseDataUrl(dataUrl: string): { mime: string; ext: string; bytes: Uint8Array } | null {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i.exec(dataUrl.trim())
  if (!m) return null
  const mime = m[1].toLowerCase()
  return {
    mime,
    ext: mimeToExt(mime),
    bytes: base64ToBytes(m[2])
  }
}

/** Normalizes any CSS/hex color string (`#abc`, `#112233`, `rgb(1,2,3)`, `112233`) into 6-digit uppercase hex (`112233`) or null. */
export function normalizeHex6(raw: string | null | undefined): string | null {
  if (!raw) return null
  const s = raw.trim()
  if (!s || s === 'auto' || s === 'transparent' || s === 'none' || s === 'inherit') return null
  const h6 = /^#?([0-9a-fA-F]{6})$/.exec(s)
  if (h6) return h6[1].toUpperCase()
  const h3 = /^#?([0-9a-fA-F]{3})$/.exec(s)
  if (h3) {
    const [r, g, b] = h3[1].split('')
    return `${r}${r}${g}${g}${b}${b}`.toUpperCase()
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(s)
  if (rgb) {
    const to2 = (v: string): string => Math.max(0, Math.min(255, parseInt(v, 10))).toString(16).padStart(2, '0')
    return `${to2(rgb[1])}${to2(rgb[2])}${to2(rgb[3])}`.toUpperCase()
  }
  return null
}

// ---------------------------------------------------------------------------
// Heading Slugs, Outline Extraction, Tracked Change Summaries & CJK Word Stats
// ---------------------------------------------------------------------------

export function slugifyDocHeading(title: string, seen?: Map<string, number>): string {
  const base =
    title
      .toLowerCase()
      .trim()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section'
  if (!seen) return base
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count === 0 ? base : `${base}-${count}`
}

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g
const LATIN_WORD_RE = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu

export function countCjkAwareWords(text: string): { words: number; chars: number } {
  if (!text) return { words: 0, chars: 0 }
  const chars = [...text.replace(/\s+/g, '')].length
  const cjkMatches = text.match(CJK_CHAR_RE)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const stripped = cjkCount > 0 ? text.replace(CJK_CHAR_RE, ' ') : text
  const latinMatches = stripped.match(LATIN_WORD_RE)
  const latinCount = latinMatches ? latinMatches.length : 0
  return {
    words: cjkCount + latinCount,
    chars
  }
}

/** Collects visible plain text of a node (excluding `trackDeletion` text by default). */
export function extractVisibleText(node: DocJson | undefined | null, includeDeletions = false): string {
  if (!node) return ''
  if (node.type === 'text') {
    if (!includeDeletions && node.marks?.some((m) => m.type === 'trackDeletion')) {
      return ''
    }
    return node.text ?? ''
  }
  if (node.type === 'hardBreak') return '\n'
  if (!node.content || node.content.length === 0) return ''
  const sep =
    node.type === 'doc' ||
    node.type === 'bulletList' ||
    node.type === 'orderedList' ||
    node.type === 'taskList' ||
    node.type === 'blockquote' ||
    node.type === 'callout' ||
    node.type === 'table' ||
    node.type === 'tableRow'
      ? '\n'
      : ''
  return node.content.map((c) => extractVisibleText(c, includeDeletions)).join(sep)
}

function estimateBlockUnits(block: DocJson): { units: number; explicitBreak: boolean } {
  if (block.type === 'pageBreak') return { units: 0, explicitBreak: true }
  if (block.type === 'image') {
    const h = Number(block.attrs?.height) || 220
    return { units: Math.max(4, Math.ceil(h / 24)), explicitBreak: false }
  }
  if (block.type === 'table') {
    const rows = block.content?.length ?? 1
    return { units: Math.max(3, rows * 2), explicitBreak: false }
  }
  const text = extractVisibleText(block, false)
  const lines = Math.max(1, Math.ceil([...text].length / 72) + (text.match(/\n/g)?.length ?? 0))
  const headingExtra = block.type === 'heading' ? 1.5 : 0.6
  return { units: lines + headingExtra, explicitBreak: false }
}

function maxUnitsPerPage(setup?: PageSetup): number {
  const s = setup ?? createDefaultPageSetup()
  const { heightPt } = pageDimensionsPt(s)
  const usablePt = Math.max(240, heightPt - s.marginsPt.top - s.marginsPt.bottom)
  return Math.max(16, Math.round(usablePt / 18))
}

export function extractDocumentOutline(doc: DocJson, setup?: PageSetup): DocOutlineHeading[] {
  const out: DocOutlineHeading[] = []
  const seen = new Map<string, number>()
  const blocks = doc.content ?? []
  const pageCap = maxUnitsPerPage(setup)
  let page = 1
  let accUnits = 0

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    const { units, explicitBreak } = estimateBlockUnits(b)
    if (explicitBreak) {
      page++
      accUnits = 0
      continue
    }
    if (accUnits + units > pageCap && accUnits > 0) {
      page++
      accUnits = 0
    }
    accUnits += units

    if (b.type === 'heading') {
      const text = extractVisibleText(b, false).trim()
      if (text) {
        const level = Math.max(1, Math.min(6, Number(b.attrs?.level) || 1))
        out.push({
          level,
          text,
          slug: slugifyDocHeading(text, seen),
          blockIndex: i,
          approxPage: page
        })
      }
    } else if (b.type === 'paragraph' && b.attrs?.role === 'title') {
      const text = extractVisibleText(b, false).trim()
      if (text) {
        out.push({
          level: 1,
          text,
          slug: slugifyDocHeading(text, seen),
          blockIndex: i,
          approxPage: page
        })
      }
    }
  }
  return out
}

export function collectTrackedChanges(doc: DocJson): TrackedChangeSummary[] {
  const grouped = new Map<string, TrackedChangeSummary>()
  const blocks = doc.content ?? []

  const walk = (node: DocJson, topBlockIdx: number): void => {
    if (node.type === 'text' && node.text && node.marks) {
      for (const m of node.marks) {
        if (m.type === 'trackInsertion' || m.type === 'trackDeletion') {
          const kind = m.type === 'trackInsertion' ? 'insertion' : 'deletion'
          const rawId = String(m.attrs?.id ?? `${kind}-${topBlockIdx}`)
          const key = `${kind}:${rawId}`
          const existing = grouped.get(key)
          if (existing) {
            existing.text += node.text
          } else {
            grouped.set(key, {
              id: rawId,
              kind,
              author: String(m.attrs?.author ?? 'Author'),
              date: String(m.attrs?.date ?? ''),
              text: node.text,
              blockIndex: topBlockIdx
            })
          }
        }
      }
    }
    if (node.content) {
      for (const child of node.content) walk(child, topBlockIdx)
    }
  }

  for (let i = 0; i < blocks.length; i++) {
    walk(blocks[i], i)
  }

  return [...grouped.values()]
}

export function computeDocumentStats(
  doc: DocJson,
  comments: DocComment[] = [],
  setup?: PageSetup
): DocumentStats {
  const blocks = doc.content ?? []
  const pageCap = maxUnitsPerPage(setup)
  let page = 1
  let accUnits = 0
  const textParts: string[] = []

  for (const b of blocks) {
    const { units, explicitBreak } = estimateBlockUnits(b)
    if (explicitBreak) {
      page++
      accUnits = 0
      continue
    }
    if (accUnits + units > pageCap && accUnits > 0) {
      page++
      accUnits = 0
    }
    accUnits += units
    const t = extractVisibleText(b, false)
    if (t) textParts.push(t)
  }

  const { words, chars } = countCjkAwareWords(textParts.join('\n'))
  const trackedChanges = collectTrackedChanges(doc).length
  const unresolvedComments = comments.filter((c) => !c.resolved).length

  return {
    words,
    chars,
    pages: Math.max(1, page),
    trackedChanges,
    unresolvedComments
  }
}

// ---------------------------------------------------------------------------
// Legacy Word 97-2003 (.doc) Payload -> RichDocument Hydration
// ---------------------------------------------------------------------------

export function legacyPayloadToRichDocument(payload: LegacyDocPayload): RichDocument {
  const blocks: DocJson[] = []

  for (const item of payload.blocks) {
    if (item.type === 'pageBreak') {
      blocks.push({ type: 'pageBreak' })
      continue
    }
    if (item.type === 'image') {
      if (item.dataUrl) {
        blocks.push({
          type: 'image',
          attrs: { src: item.dataUrl, alt: 'Embedded image' }
        })
      }
      continue
    }
    if (item.type === 'table') {
      if (item.rows.length > 0) {
        const colCount = Math.max(1, ...item.rows.map((r) => r.length))
        const tableRows: DocJson[] = item.rows.map((row, rowIdx) => {
          const cells: DocJson[] = []
          for (let c = 0; c < colCount; c++) {
            const cellText = row[c] ?? ''
            cells.push({
              type: rowIdx === 0 ? 'tableHeader' : 'tableCell',
              content: [
                {
                  type: 'paragraph',
                  content: cellText ? [{ type: 'text', text: cellText }] : []
                }
              ]
            })
          }
          return { type: 'tableRow', content: cells }
        })
        blocks.push({ type: 'table', content: tableRows })
      }
      continue
    }
    if (item.type === 'paragraph') {
      const text = item.text ?? ''
      const content: DocJson[] = text ? [{ type: 'text', text }] : []
      if (item.heading && item.heading >= 1 && item.heading <= 6) {
        blocks.push({
          type: 'heading',
          attrs: { level: item.heading },
          content
        })
      } else {
        blocks.push({
          type: 'paragraph',
          content
        })
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: 'paragraph' })
  }

  return {
    content: { type: 'doc', content: blocks },
    pageSetup: createDefaultPageSetup(),
    headerText: '',
    footerText: '',
    comments: [],
    warnings: payload.warnings?.length ? [...payload.warnings] : undefined
  }
}
