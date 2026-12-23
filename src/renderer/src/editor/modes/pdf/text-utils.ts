// Smart PDF text de-hyphenation, paragraph reflow, paper-size detection,
// Zotero-style Markdown annotation export, and full-document search helpers.

import { intrinsicToVisualPoint, intrinsicToVisualRect, effectivePageRotation } from './coords.ts'
import {
  PDF_INK_COLORS,
  PDF_MARKUP_COLORS,
  type PdfAnnotation,
  type PdfPageDescriptor,
  type PdfSearchMatch
} from './types.ts'

const LIGATURE_MAP: Record<string, string> = {
  '\ufb00': 'ff',
  '\ufb01': 'fi',
  '\ufb02': 'fl',
  '\ufb03': 'ffi',
  '\ufb04': 'ffl',
  '\ufb05': 'st',
  '\ufb06': 'st'
}

// Common compound prefixes where a hyphen at EOL is usually intentional (`high-performance`, `self-contained`).
const COMPOUND_HYPHEN_PREFIXES = new Set([
  'self',
  'well',
  'non',
  'anti',
  'auto',
  'semi',
  'multi',
  'cross',
  'inter',
  'intra',
  'over',
  'under',
  'super',
  'hyper',
  'ultra',
  'quasi',
  'pseudo',
  'high',
  'low',
  'long',
  'short',
  'full',
  'half',
  'open',
  'closed',
  'real',
  'user',
  'client',
  'server',
  'read',
  'write',
  'zero',
  'one',
  'two',
  'three',
  'four',
  'single',
  'double',
  'dual',
  'side'
])

const LIST_OR_STRUCTURAL_LINE_RE =
  /^\s*(?:[-*•◦▪▸‣–—]\s+|\(?\d{1,3}[.)]\s+|[a-zA-Z][.)]\s+|[IVXLCDM]{1,6}\.\s+|#{1,6}\s+|>\s+|(?:Table|Figure|Fig\.|Section|Chapter|Appendix|Theorem|Lemma|Proof|Note|Warning|Important)\b[:\s\d])/

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

function isStructuralEnd(prevTrimmed: string, nextTrimmed: string): boolean {
  if (!prevTrimmed || !nextTrimmed) return true
  if (LIST_OR_STRUCTURAL_LINE_RE.test(nextTrimmed)) return true
  // Short standalone heading-like line without terminal sentence punctuation followed by Uppercase
  if (
    prevTrimmed.length <= 52 &&
    !/[,;:\-–—(]$/.test(prevTrimmed) &&
    !/[.!?。！？)"'\]]$/.test(prevTrimmed) &&
    /^[A-Z0-9\u4e00-\u9fff]/.test(prevTrimmed) &&
    prevTrimmed.split(/\s+/).length <= 7
  ) {
    // Only treat as standalone heading if it starts with numbered section or Title Case
    if (/^(?:\d+(?:\.\d+)*\s+[A-Z\u4e00-\u9fff]|[A-Z][A-Z0-9\s/&:-]{3,}$)/.test(prevTrimmed)) {
      return true
    }
  }
  return false
}

/**
 * Joins end-of-line hyphenations (`archi-\ntecture` -> `architecture`), normalizes
 * PDF ligatures, reflows wrapped prose lines into clean paragraphs, and preserves
 * intentional paragraph breaks, bullet/numbered lists, and section headings.
 */
export function cleanPdfExtractedText(raw: string): string {
  if (!raw) return ''

  let normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\ufb00-\ufb06]/g, (m) => LIGATURE_MAP[m] ?? m)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+$/gm, '')

  // Explicit Unicode soft hyphen (\u00ad) at end of line is always a broken word.
  normalized = normalized.replace(/\u00ad[ \t]*\n[ \t]*/g, '')

  const rawLines = normalized.split('\n')
  const paragraphs: string[] = []
  let buf = ''
  let prevRawTrimmed = ''

  const flushParagraph = (): void => {
    if (buf.trim().length > 0) {
      paragraphs.push(buf.trim())
    }
    buf = ''
    prevRawTrimmed = ''
  }

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim()
    if (!trimmed) {
      flushParagraph()
      continue
    }

    if (!buf) {
      buf = trimmed
      prevRawTrimmed = trimmed
      continue
    }

    if (isStructuralEnd(prevRawTrimmed, trimmed)) {
      buf += '\n' + trimmed
      prevRawTrimmed = trimmed
      continue
    }

    // Check for word-break hyphenation at end of `buf`: e.g. `archi-` + `tecture`
    const hyphenMatch = /([A-Za-z]{2,})-$/.exec(buf)
    if (hyphenMatch && /^[a-z][A-Za-z]*/.test(trimmed)) {
      const stemLower = hyphenMatch[1].toLowerCase()
      if (COMPOUND_HYPHEN_PREFIXES.has(stemLower)) {
        // Keep intentional compound hyphen (`high-` + `performance` -> `high-performance`)
        buf = buf + trimmed
      } else {
        // Remove soft line-wrap hyphen (`archi-` + `tecture` -> `architecture`)
        buf = buf.slice(0, -1) + trimmed
      }
      prevRawTrimmed = trimmed
      continue
    }

    // Join adjacent CJK characters without inserting spurious Latin spaces.
    const lastChar = buf[buf.length - 1] ?? ''
    const firstChar = trimmed[0] ?? ''
    if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
      buf += trimmed
    } else {
      buf += ' ' + trimmed
    }
    prevRawTrimmed = trimmed
  }

  flushParagraph()
  return paragraphs.join('\n\n')
}

export function countPdfWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  const cjkMatches = trimmed.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const nonCjk = trimmed
    .replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g, ' ')
    .trim()
  const latinWords = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0
  return cjkCount + latinWords
}

interface StandardPaperSize {
  name: string
  wPt: number
  hPt: number
  detail: string
}

const STANDARD_PAPER_SIZES: StandardPaperSize[] = [
  { name: 'A4', wPt: 595.28, hPt: 841.89, detail: '210 × 297 mm' },
  { name: 'A3', wPt: 841.89, hPt: 1190.55, detail: '297 × 420 mm' },
  { name: 'A5', wPt: 419.53, hPt: 595.28, detail: '148 × 210 mm' },
  { name: 'Letter', wPt: 612, hPt: 792, detail: '8.5 × 11 in' },
  { name: 'Legal', wPt: 612, hPt: 1008, detail: '8.5 × 14 in' },
  { name: 'Tabloid', wPt: 792, hPt: 1224, detail: '11 × 17 in' },
  { name: 'B5', wPt: 498.9, hPt: 708.66, detail: '176 × 250 mm' },
  { name: '16:9 Slide', wPt: 960, hPt: 540, detail: '339 × 191 mm' },
  { name: '16:9 Slide', wPt: 720, hPt: 405, detail: '254 × 143 mm' }
]

export function formatPageDimensionsLabel(widthPt: number, heightPt: number): string {
  if (!(widthPt > 0 && heightPt > 0)) return ''
  const tol = 4.5
  for (const std of STANDARD_PAPER_SIZES) {
    const portraitMatch =
      Math.abs(widthPt - std.wPt) <= tol && Math.abs(heightPt - std.hPt) <= tol
    const landscapeMatch =
      Math.abs(widthPt - std.hPt) <= tol && Math.abs(heightPt - std.wPt) <= tol
    if (portraitMatch) {
      return `${std.name} (${std.detail})`
    }
    if (landscapeMatch) {
      if (std.name.includes('Slide')) return `${std.name} (${std.detail})`
      const [a, b] = std.detail.split(' × ')
      const swapped = b ? `${b.replace(/\s*(mm|in)$/, '')} × ${a} ${b.match(/(mm|in)$/)?.[1] ?? ''}`.trim() : std.detail
      return `${std.name} Landscape (${swapped})`
    }
  }
  const wMm = Math.round((widthPt * 25.4) / 72)
  const hMm = Math.round((heightPt * 25.4) / 72)
  return `${wMm} × ${hMm} mm`
}

export function buildAgentReference(relPath: string, startPage: number, endPage?: number): string {
  const cleanRel = relPath.trim()
  const quoted = /\s/.test(cleanRel) ? `"${cleanRel}"` : cleanRel
  const p1 = Math.max(1, Math.round(startPage || 1))
  const p2 = endPage ? Math.max(p1, Math.round(endPage)) : p1
  return p2 > p1 ? `@${quoted}#p${p1}-${p2}` : `@${quoted}#p${p1}`
}

export function buildCitationSnippet(
  docName: string,
  pageNumber: number,
  quotedText: string
): string {
  const cleaned = cleanPdfExtractedText(quotedText)
  const blockquoted = cleaned
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n')
  return `${blockquoted}\n> — *${docName}*, p. ${Math.max(1, pageNumber)}`
}

function annotationSortPos(annot: PdfAnnotation, page: PdfPageDescriptor): { y: number; x: number } {
  const rot = effectivePageRotation(page)
  switch (annot.kind) {
    case 'highlight':
    case 'underline':
    case 'strikeout': {
      const first = annot.rects[0] ?? { x: 0, y: 0, w: 0, h: 0 }
      const vis = intrinsicToVisualRect(first, rot)
      return { y: vis.y, x: vis.x }
    }
    case 'freetext':
    case 'ink':
    case 'stamp': {
      const vis = intrinsicToVisualRect(annot.rect, rot)
      return { y: vis.y, x: vis.x }
    }
    case 'note': {
      const vis = intrinsicToVisualPoint(annot.point.x, annot.point.y, rot)
      return { y: vis.y, x: vis.x }
    }
  }
}

export interface ExportAnnotationsMarkdownOptions {
  docTitle: string
  fileName?: string
  relPath?: string
  pages: readonly PdfPageDescriptor[]
  annotations: readonly PdfAnnotation[]
}

/**
 * Formats all PDF highlights, underlines, strikeouts, FreeText notes, and sticky notes
 * as a clean Zotero-style citable Markdown document grouped by current page order.
 */
export function formatAnnotationsAsMarkdown(opts: ExportAnnotationsMarkdownOptions): string {
  const { docTitle, fileName, relPath, pages, annotations } = opts
  const pageOrder = new Map<string, { pageNumber: number; page: PdfPageDescriptor }>()
  pages.forEach((p, idx) => pageOrder.set(p.id, { pageNumber: idx + 1, page: p }))

  const activeAnnots = annotations.filter((a) => pageOrder.has(a.pageId))
  const lines: string[] = [`# Annotations — ${docTitle}`, '']

  if (activeAnnots.length === 0) {
    lines.push('_No annotations or highlights recorded in this document._', '')
    return lines.join('\n')
  }

  const touchedPages = new Set(activeAnnots.map((a) => a.pageId)).size
  const citeFile = relPath || fileName || `${docTitle}.pdf`
  lines.push(
    `**Source:** \`${citeFile}\` · **${activeAnnots.length}** ${activeAnnots.length === 1 ? 'annotation' : 'annotations'} across **${touchedPages}** ${touchedPages === 1 ? 'page' : 'pages'}`,
    ''
  )

  const sorted = [...activeAnnots].sort((a, b) => {
    const pa = pageOrder.get(a.pageId)!
    const pb = pageOrder.get(b.pageId)!
    if (pa.pageNumber !== pb.pageNumber) return pa.pageNumber - pb.pageNumber
    const posA = annotationSortPos(a, pa.page)
    const posB = annotationSortPos(b, pb.page)
    if (Math.abs(posA.y - posB.y) > 0.008) return posA.y - posB.y
    if (Math.abs(posA.x - posB.x) > 0.008) return posA.x - posB.x
    return a.createdAt - b.createdAt
  })

  let currentSectionPage = -1
  for (const annot of sorted) {
    const info = pageOrder.get(annot.pageId)!
    const pageNum = info.pageNumber
    const refTag = buildAgentReference(citeFile, pageNum)

    if (pageNum !== currentSectionPage) {
      if (currentSectionPage !== -1) lines.push('')
      lines.push(`## Page ${pageNum}`, '')
      currentSectionPage = pageNum
    }

    if (annot.kind === 'highlight' || annot.kind === 'underline' || annot.kind === 'strikeout') {
      const colorLabel = PDF_MARKUP_COLORS[annot.color]?.label ?? annot.color
      const kindTag =
        annot.kind === 'highlight'
          ? 'Highlight'
          : annot.kind === 'underline'
            ? 'Underline'
            : 'Strikeout'
      const quote = cleanPdfExtractedText(annot.quotedText)
      if (quote) {
        const quoteLines = quote.split('\n')
        quoteLines.forEach((ql, idx) => {
          const suffix = idx === quoteLines.length - 1 ? ` ([p. ${pageNum}](${refTag}))` : ''
          lines.push(ql.trim() ? `> "${idx === 0 ? '' : ''}${ql}"${suffix}` : '>')
        })
        // Clean single-quote wrapping on multi-line blockquotes
        if (quoteLines.length > 1) {
          const startIdx = lines.length - quoteLines.length
          for (let k = 0; k < quoteLines.length; k++) {
            const ql = quoteLines[k].trim()
            if (!ql) {
              lines[startIdx + k] = '>'
              continue
            }
            const prefix = k === 0 ? '> "' : '> '
            const end =
              k === quoteLines.length - 1 ? `" ([p. ${pageNum}](${refTag}))` : ''
            lines[startIdx + k] = `${prefix}${ql}${end}`
          }
        }
      } else {
        lines.push(`- **${kindTag}** (${colorLabel}, [p. ${pageNum}](${refTag}))`)
      }
      if (annot.comment.trim()) {
        lines.push(`- **Note** (${colorLabel}): ${annot.comment.trim()}`)
      }
      lines.push('')
    } else if (annot.kind === 'freetext') {
      const text = annot.text.trim()
      if (text) {
        lines.push(`- **Text** ([p. ${pageNum}](${refTag})): ${text}`, '')
      }
    } else if (annot.kind === 'note') {
      const colorLabel = PDF_MARKUP_COLORS[annot.color]?.label ?? annot.color
      const comment = annot.comment.trim() || '_(Empty sticky note)_'
      lines.push(`- **Sticky Note** (${colorLabel}, [p. ${pageNum}](${refTag})): ${comment}`, '')
    } else if (annot.kind === 'stamp') {
      const label = annot.label?.trim() || 'Signature / Stamp'
      lines.push(`- **${label}** placed on [p. ${pageNum}](${refTag})`, '')
    } else if (annot.kind === 'ink') {
      const colorLabel = PDF_INK_COLORS[annot.color]?.label ?? annot.color
      lines.push(`- **Freehand Ink** (${colorLabel}, ${annot.strokes.length} ${annot.strokes.length === 1 ? 'stroke' : 'strokes'}) on [p. ${pageNum}](${refTag})`, '')
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

export function formatFullTextAsMarkdown(opts: {
  docTitle: string
  pageTexts: ReadonlyArray<{ pageNumber: number; text: string }>
}): string {
  const lines: string[] = [`# ${opts.docTitle}`, '']
  for (const entry of opts.pageTexts) {
    lines.push(`## Page ${entry.pageNumber}`, '')
    const cleaned = cleanPdfExtractedText(entry.text)
    lines.push(cleaned || '_(No extractable text on this page)_', '')
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

/** Case-insensitive search across a single page's normalized text. */
export function findSearchMatchesInPageText(
  pageText: string,
  query: string,
  pageIndex: number
): PdfSearchMatch[] {
  const q = query.trim().toLowerCase()
  if (!q || !pageText) return []
  const hay = pageText.toLowerCase()
  const matches: PdfSearchMatch[] = []
  let from = 0
  let matchIdx = 0
  while (from <= hay.length - q.length) {
    const idx = hay.indexOf(q, from)
    if (idx < 0) break
    const snippetStart = Math.max(0, idx - 24)
    const snippetEnd = Math.min(pageText.length, idx + q.length + 32)
    const prefix = snippetStart > 0 ? '…' : ''
    const suffix = snippetEnd < pageText.length ? '…' : ''
    const snippet =
      prefix + pageText.slice(snippetStart, snippetEnd).replace(/\s+/g, ' ').trim() + suffix
    matches.push({
      pageIndex,
      matchIndexOnPage: matchIdx++,
      startOffset: idx,
      length: q.length,
      snippet
    })
    from = idx + Math.max(1, q.length)
  }
  return matches
}
