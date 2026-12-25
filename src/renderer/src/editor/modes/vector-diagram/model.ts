// Pure model, inspection, formatting, and sanitization helpers for the
// Live Split SVG & Mermaid Studio (`vector-diagram` editor mode).
// Zero DOM or CSS imports so Node's native test runner can unit-test every function directly.

import type { SelectionRangeInfo } from '../../modes.ts'

export type VectorDiagramKind = 'svg' | 'mermaid'
export type VectorDiagramViewMode = 'visual' | 'split' | 'source'
export type StageBackdrop = 'checker' | 'dark' | 'light'

export interface SvgViewBox {
  minX: number
  minY: number
  width: number
  height: number
  raw: string
}

export interface SvgMetadata {
  hasRootSvg: boolean
  syntaxWarning: string | null
  viewBox: SvgViewBox | null
  declaredWidth: string | null
  declaredHeight: string | null
  resolvedWidth: number
  resolvedHeight: number
  title: string | null
  desc: string | null
  xmlns: string | null
  elementCount: number
  elementCounts: Record<string, number>
  colors: string[]
  securityWarnings: string[]
  byteLength: number
}

export interface MermaidMetadata {
  diagramType: string
  lineCount: number
  nonEmptyLines: number
  commentLines: number
  estimatedEdges: number
  byteLength: number
}

export interface DomPurifyLike {
  sanitize(source: string, config?: Record<string, unknown>): string
}

const SVG_EXTS = new Set(['svg'])
const MERMAID_EXTS = new Set(['mmd', 'mermaid'])

const UNIT_TO_PX: Record<string, number> = {
  '': 1,
  px: 1,
  pt: 96 / 72,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4
}

export function extractExtension(path: string): string {
  const base = path.split(/[/\\]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

export function isVectorDiagramExtension(ext: string): boolean {
  const lower = ext.trim().toLowerCase().replace(/^\./, '')
  return SVG_EXTS.has(lower) || MERMAID_EXTS.has(lower)
}

export function detectVectorDiagramKind(path: string): VectorDiagramKind | null {
  const ext = extractExtension(path)
  if (SVG_EXTS.has(ext)) return 'svg'
  if (MERMAID_EXTS.has(ext)) return 'mermaid'
  return null
}

/** Parses an SVG numeric length attribute (e.g. `240`, `240px`, `10cm`) into CSS pixels. */
export function parseSvgLengthPx(raw: string | null | undefined): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.endsWith('%')) return null
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(px|pt|pc|in|cm|mm)?$/i.exec(trimmed)
  if (!m) return null
  const num = Number(m[1])
  if (!Number.isFinite(num) || num <= 0) return null
  const unit = (m[2] ?? '').toLowerCase()
  const factor = UNIT_TO_PX[unit]
  if (!factor) return null
  return Math.round(num * factor * 100) / 100
}

export function parseViewBox(raw: string | null | undefined): SvgViewBox | null {
  if (!raw) return null
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null
  const [minX, minY, width, height] = parts
  if (width <= 0 || height <= 0) return null
  return { minX, minY, width, height, raw: raw.trim() }
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function readAttr(openTag: string, name: string): string | null {
  const re = new RegExp(`(?:^|[\\s])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = re.exec(openTag)
  if (!m) return null
  return decodeXmlEntities(m[1] ?? m[2] ?? '').trim()
}

function normalizeColorToken(raw: string): string | null {
  const c = raw.trim()
  if (!c) return null
  const lower = c.toLowerCase()
  if (
    lower === 'none' ||
    lower === 'transparent' ||
    lower === 'currentcolor' ||
    lower === 'inherit' ||
    lower.startsWith('url(') ||
    lower.startsWith('var(')
  ) {
    return null
  }
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c)) {
    return c.toUpperCase()
  }
  if (/^(?:rgba?|hsla?)\([^)]+\)$/i.test(c)) {
    return c
  }
  if (/^[a-z]{3,20}$/i.test(c)) {
    return lower
  }
  return null
}

/** Pure structural, dimensional, palette, and security audit of an SVG string. */
export function inspectSvgMetadata(source: string): SvgMetadata {
  const byteLength = new TextEncoder().encode(source).byteLength
  const trimmed = source.trim()
  const openMatch = /<svg\b([^>]*)>/i.exec(trimmed)
  const hasRootSvg = !!openMatch

  let syntaxWarning: string | null = null
  if (!trimmed) {
    syntaxWarning = 'SVG file is empty.'
  } else if (!hasRootSvg) {
    syntaxWarning = 'Missing root <svg> element.'
  } else if (!/<\/svg\s*>/i.test(trimmed) && !/<svg\b[^>]*\/\s*>/i.test(trimmed)) {
    syntaxWarning = 'Unclosed </svg> root tag.'
  }

  const openAttrs = openMatch?.[1] ?? ''
  const viewBox = parseViewBox(readAttr(openAttrs, 'viewBox'))
  const declaredWidth = readAttr(openAttrs, 'width')
  const declaredHeight = readAttr(openAttrs, 'height')
  const xmlns = readAttr(openAttrs, 'xmlns')

  const wPx = parseSvgLengthPx(declaredWidth)
  const hPx = parseSvgLengthPx(declaredHeight)
  let resolvedWidth = wPx ?? viewBox?.width ?? 300
  let resolvedHeight = hPx ?? viewBox?.height ?? 150
  if (wPx && !hPx && viewBox) {
    resolvedHeight = Math.round((wPx * (viewBox.height / viewBox.width)) * 100) / 100
  } else if (!wPx && hPx && viewBox) {
    resolvedWidth = Math.round((hPx * (viewBox.width / viewBox.height)) * 100) / 100
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(trimmed)
  const descMatch = /<desc\b[^>]*>([\s\S]*?)<\/desc>/i.exec(trimmed)
  const title = titleMatch ? decodeXmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) || null : null
  const desc = descMatch ? decodeXmlEntities(descMatch[1].replace(/\s+/g, ' ').trim()) || null : null

  // Strip comments & CDATA before counting tags/colors
  const stripped = trimmed
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')

  const elementCounts: Record<string, number> = {}
  let elementCount = 0
  const tagRe = /<([a-zA-Z][\w:-]*)(?=[\s/>])/g
  let tm: RegExpExecArray | null
  while ((tm = tagRe.exec(stripped)) !== null) {
    const tag = tm[1].toLowerCase()
    if (tag === 'svg') continue
    elementCount++
    elementCounts[tag] = (elementCounts[tag] ?? 0) + 1
  }

  // Extract unique palette colors from attributes and inline style declarations
  const colorSet = new Set<string>()
  const attrColorRe = /\b(?:fill|stroke|stop-color|flood-color)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
  let cm: RegExpExecArray | null
  while ((cm = attrColorRe.exec(stripped)) !== null && colorSet.size < 24) {
    const tok = normalizeColorToken(cm[1] ?? cm[2] ?? '')
    if (tok) colorSet.add(tok)
  }
  const styleColorRe = /\b(?:fill|stroke|stop-color)\s*:\s*([^;}"']+)/gi
  while ((cm = styleColorRe.exec(stripped)) !== null && colorSet.size < 24) {
    const tok = normalizeColorToken(cm[1] ?? '')
    if (tok) colorSet.add(tok)
  }

  const securityWarnings: string[] = []
  if (/<script\b/i.test(stripped)) {
    securityWarnings.push('Contains <script> tag (stripped in preview).')
  }
  if (/\son[a-z]+\s*=/i.test(stripped)) {
    securityWarnings.push('Contains inline event handler attributes (stripped in preview).')
  }
  if (/<foreignobject\b/i.test(stripped)) {
    securityWarnings.push('Contains <foreignObject> (stripped for preview safety).')
  }
  if (/\b(?:xlink:)?href\s*=\s*["']\s*(?:javascript:|https?:\/\/)/i.test(stripped)) {
    securityWarnings.push('References external or script href URI.')
  }
  if (hasRootSvg && !viewBox) {
    securityWarnings.push('No viewBox attribute declared (scaling may crop).')
  }

  return {
    hasRootSvg,
    syntaxWarning,
    viewBox,
    declaredWidth,
    declaredHeight,
    resolvedWidth,
    resolvedHeight,
    title,
    desc,
    xmlns,
    elementCount,
    elementCounts,
    colors: [...colorSet],
    securityWarnings,
    byteLength
  }
}

const MERMAID_TYPE_MAP: Array<[RegExp, string]> = [
  [/^flowchart\b/i, 'Flowchart'],
  [/^graph\b/i, 'Graph'],
  [/^sequenceDiagram\b/i, 'Sequence Diagram'],
  [/^classDiagram(?:-v2)?\b/i, 'Class Diagram'],
  [/^stateDiagram(?:-v2)?\b/i, 'State Diagram'],
  [/^erDiagram\b/i, 'ER Diagram'],
  [/^gantt\b/i, 'Gantt Chart'],
  [/^pie\b/i, 'Pie Chart'],
  [/^mindmap\b/i, 'Mindmap'],
  [/^timeline\b/i, 'Timeline'],
  [/^gitGraph\b/i, 'Git Graph'],
  [/^journey\b/i, 'User Journey'],
  [/^quadrantChart\b/i, 'Quadrant Chart'],
  [/^requirementDiagram\b/i, 'Requirement Diagram'],
  [/^sankey-beta\b/i, 'Sankey Diagram'],
  [/^xychart-beta\b/i, 'XY Chart'],
  [/^block-beta\b/i, 'Block Diagram'],
  [/^packet-beta\b/i, 'Packet Diagram'],
  [/^kanban\b/i, 'Kanban Board'],
  [/^architecture-beta\b/i, 'Architecture Diagram'],
  [/^C4(?:Context|Container|Component|Dynamic|Deployment)\b/i, 'C4 Diagram'],
  [/^zenuml\b/i, 'ZenUML']
]

/** Extracts diagram type and compact metrics from Mermaid source text. */
export function inspectMermaidMetadata(source: string): MermaidMetadata {
  const byteLength = new TextEncoder().encode(source).byteLength
  const lines = source.split(/\r?\n/)
  let nonEmptyLines = 0
  let commentLines = 0
  let estimatedEdges = 0
  let diagramType = 'Mermaid Diagram'
  let foundType = false
  let inFrontmatter = false

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    nonEmptyLines++

    if (i === 0 && trimmed === '---') {
      inFrontmatter = true
      continue
    }
    if (inFrontmatter) {
      if (trimmed === '---' || trimmed === '...') inFrontmatter = false
      continue
    }
    if (trimmed.startsWith('%%')) {
      commentLines++
      continue
    }
    if (!foundType) {
      foundType = true
      for (const [re, label] of MERMAID_TYPE_MAP) {
        if (re.test(trimmed)) {
          diagramType = label
          break
        }
      }
      continue
    }
    if (/(?:-->|---|-\.-|==>|->|->>|-->>|<--|<->|\|\|--|\}o--|\.\.>|\*--)/.test(trimmed)) {
      estimatedEdges++
    }
  }

  return {
    diagramType,
    lineCount: lines.length,
    nonEmptyLines,
    commentLines,
    estimatedEdges,
    byteLength
  }
}

/**
 * DOMPurify `ALLOWED_URI_REGEXP` for sandboxed SVG & Mermaid previews.
 * Includes DOMPurify's non-URI attribute branches (`[^a-z]` and `[a-z+.\-]+(?:[^a-z+.\-:]|$)`)
 * so geometry/paint attributes (`viewBox`, `width`, `height`, `d`, `transform`, `fill="url(#bg)"`,
 * `marker-end`, etc.) are preserved while external `http(s):` and `javascript:`/`data:text/html`
 * URIs are blocked.
 */
export const SVG_ALLOWED_URI_RE =
  /^(?:data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

export const VECTOR_SVG_SANITIZE_CONFIG: Record<string, unknown> = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed', 'audio', 'video'],
  FORBID_ATTR: [
    'onload',
    'onerror',
    'onclick',
    'onmouseover',
    'onmouseout',
    'onfocus',
    'onblur',
    'onanimationstart',
    'onbegin',
    'onend'
  ],
  ALLOWED_URI_REGEXP: SVG_ALLOWED_URI_RE
}

/** Sanitizes SVG markup with DOMPurify and ensures `xmlns` & concrete dimensions for Blob/Image rendering. */
export function sanitizeSvgMarkup(rawSvg: string, purify: DomPurifyLike): string {
  const cleaned = purify.sanitize(rawSvg, VECTOR_SVG_SANITIZE_CONFIG)
  return ensureSvgNamespaces(cleaned, { resolveViewBoxSize: true })
}

/** Ensures `<svg>` declares `xmlns` and optionally concrete width/height for Image/Canvas2D rendering. */
export function ensureSvgNamespaces(
  svgMarkup: string,
  opts: { explicitSize?: { width: number; height: number }; resolveViewBoxSize?: boolean } = {}
): string {
  const openRe = /<svg\b([^>]*)>/i
  const m = openRe.exec(svgMarkup)
  if (!m) return svgMarkup
  let attrs = m[1]
  if (!/\bxmlns\s*=/i.test(attrs)) {
    attrs += ' xmlns="http://www.w3.org/2000/svg"'
  }
  if (/\bxlink:/i.test(svgMarkup) && !/\bxmlns:xlink\s*=/i.test(attrs)) {
    attrs += ' xmlns:xlink="http://www.w3.org/1999/xlink"'
  }

  let targetSize = opts.explicitSize
  if (!targetSize && opts.resolveViewBoxSize) {
    const vb = parseViewBox(readAttr(attrs, 'viewBox'))
    if (vb) {
      targetSize = { width: Math.ceil(vb.width), height: Math.ceil(vb.height) }
    }
  }

  if (targetSize) {
    const w = Math.max(1, Math.round(targetSize.width))
    const h = Math.max(1, Math.round(targetSize.height))
    const widthVal = readAttr(attrs, 'width')
    const heightVal = readAttr(attrs, 'height')
    if (!widthVal) {
      attrs += ` width="${w}"`
    } else if (widthVal.endsWith('%')) {
      attrs = attrs.replace(/(\bwidth\s*=\s*)(?:"[^"]*"|'[^']*')/i, `$1"${w}"`)
    }
    if (!heightVal) {
      attrs += ` height="${h}"`
    } else if (heightVal.endsWith('%')) {
      attrs = attrs.replace(/(\bheight\s*=\s*)(?:"[^"]*"|'[^']*')/i, `$1"${h}"`)
    }
  }
  return svgMarkup.slice(0, m.index) + `<svg${attrs}>` + svgMarkup.slice(m.index + m[0].length)
}

/** Lightweight, zero-dependency XML/SVG pretty-formatter preserving `<text>`/`<style>`/`CDATA`. */
export function formatSvgSource(source: string, tabSize = 2): string {
  const trimmed = source.trim()
  if (!trimmed) return ''
  const indentUnit = ' '.repeat(Math.max(1, Math.min(8, Math.round(tabSize))))

  // Protect raw-text blocks (`<style>`, `<text>`, `<tspan>`, `<title>`, `<desc>`, CDATA, comments)
  const protectedBlocks: string[] = []
  const tokenized = trimmed.replace(
    /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<(style|text|title|desc)\b[^>]*>[\s\S]*?<\/\1>/gi,
    (match) => {
      const idx = protectedBlocks.length
      protectedBlocks.push(match)
      return `__VD_BLOCK_${idx}__`
    }
  )

  const compact = tokenized
    .replace(/>\s*</g, '>\n<')
    .replace(/>\s*(__VD_BLOCK_\d+__)/g, '>\n$1')
    .replace(/(__VD_BLOCK_\d+__)\s*</g, '$1\n<')
  const rawLines = compact
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  const out: string[] = []
  let depth = 0

  for (const line of rawLines) {
    const isClosing = /^<\//.test(line)
    const isSelfOrSpecial =
      /\/>$/.test(line) ||
      /^<\?/.test(line) ||
      /^<!/.test(line) ||
      /^__VD_BLOCK_\d+__$/.test(line) ||
      /^<([a-zA-Z][\w:-]*)\b[^>]*>[\s\S]*<\/\1>$/.test(line)

    if (isClosing) depth = Math.max(0, depth - 1)
    out.push(`${indentUnit.repeat(depth)}${line}`)
    if (!isClosing && !isSelfOrSpecial && /^<[a-zA-Z][\w:-]*\b/.test(line)) {
      depth++
    }
  }

  let result = out.join('\n')
  for (let i = 0; i < protectedBlocks.length; i++) {
    result = result.replace(`__VD_BLOCK_${i}__`, protectedBlocks[i])
  }
  return result + '\n'
}

export function buildVectorAgentReference(
  relPath: string,
  _kind: VectorDiagramKind,
  sel: SelectionRangeInfo | null
): string {
  const clean = relPath.replace(/\\/g, '/')
  if (sel && !sel.isEmpty) {
    return sel.startLine === sel.endLine
      ? `@${clean}#L${sel.startLine}`
      : `@${clean}#L${sel.startLine}-L${sel.endLine}`
  }
  return `@${clean}`
}
