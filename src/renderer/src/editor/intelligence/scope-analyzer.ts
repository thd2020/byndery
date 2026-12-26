// Universal AST + Highlight-Tag + Lexical Stream Scope & Symbol Engine.
//
// Works 100% natively out-of-the-box with zero external LSP processes across all
// Lezer grammars, StreamLanguage / declarative grammars, config, markup, data,
// Markdown, SVG, and delimited text files. Caches per `state.doc` for O(1) reads.

import { syntaxTree } from '@codemirror/language'
import type { EditorState, Text } from '@codemirror/state'
import { classHighlighter, getStyleTags, highlightTree } from '@lezer/highlight'
import type {
  LspHoverResult,
  LspLocation,
  LspSignatureHelp,
  LspWorkspaceEdit,
  ReadResult,
  WorkspaceReferenceMatch,
  WorkspaceSymbolMatch
} from '../../../../shared/api.ts'
import { basename } from '../../../../shared/paths.ts'

export const MAX_DEEP_ANALYZE_CHARS = 250_000

export type ScopeKind =
  | 'module'
  | 'class'
  | 'struct'
  | 'interface'
  | 'impl'
  | 'namespace'
  | 'function'
  | 'method'
  | 'arrow'
  | 'block'
  | 'rule'
  | 'section'

export interface ScopeNode {
  id: number
  parentId: number | null
  children: number[]
  name: string
  kind: ScopeKind
  from: number
  to: number
  /** 1-based line of scope opening */
  headerLine: number
  /** Clean single-line declaration header for Sticky Scroll & Breadcrumbs */
  headerText: string
}

export type SymbolKind =
  | 'variable'
  | 'constant'
  | 'parameter'
  | 'function'
  | 'method'
  | 'class'
  | 'struct'
  | 'interface'
  | 'type'
  | 'enum'
  | 'import'
  | 'property'
  | 'css-var'
  | 'selector'
  | 'html-id'
  | 'heading'
  | 'config-key'
  | 'column'

export interface SymbolParameter {
  name: string
  type?: string
  defaultValue?: string
  doc?: string
  from?: number
  to?: number
}

export interface ParsedDocComment {
  summary: string
  params: Record<string, string>
  returns?: string
  deprecated?: boolean | string
  raw: string
}

export interface SymbolReference {
  from: number
  to: number
  /** 1-based line */
  line: number
  kind: 'read' | 'write' | 'call' | 'type'
}

export interface SymbolBinding {
  id: number
  name: string
  kind: SymbolKind
  /** Identifier span */
  declFrom: number
  declTo: number
  /** Enclosing declaration statement or block span */
  statementFrom: number
  statementTo: number
  /** 1-based line & col of identifier */
  line: number
  col: number
  scopeId: number
  bodyScopeId?: number
  mutable: boolean
  typeAnnotation: string | null
  inferredType: boolean
  valuePreview: string | null
  signature: string
  parameters: SymbolParameter[]
  returnType?: string | null
  docComment: string | null
  parsedDoc: ParsedDocComment | null
  deprecated: boolean | string
  exported: boolean
  isAmbient?: boolean
  importSource?: string
  importedName?: string
  references: SymbolReference[]
}

export interface DocumentLinkSpan {
  from: number
  to: number
  target: string
  kind: 'import' | 'markdown-link' | 'anchor' | 'url-ref' | 'asset'
  label?: string
}

export type ColorFormatKind =
  | 'hex3'
  | 'hex4'
  | 'hex6'
  | 'hex8'
  | 'rgb'
  | 'rgba'
  | 'hsl'
  | 'hsla'

export interface ColorLiteralSpan {
  from: number
  to: number
  raw: string
  r: number
  g: number
  b: number
  /** 0..1 */
  a: number
  format: ColorFormatKind
  cssColor: string
}

export interface CallSiteInfo {
  calleeName: string
  calleeFrom: number
  calleeTo: number
  argIndex: number
  openParenPos: number
  closeParenPos: number | null
  argSpans: Array<{ from: number; to: number; text: string }>
}

export interface CsvHoverContext {
  row: number
  col: number
  colLetter: string
  headerName: string
  cellValue: string
  inferredType: string
  totalColumns: number
  nonEmptySamples: number
  from: number
  to: number
}

export interface ResolvedSymbolAt {
  binding: SymbolBinding | null
  word: string
  from: number
  to: number
  isDeclaration: boolean
  refKind?: SymbolReference['kind']
  link?: DocumentLinkSpan
  csvCell?: CsvHoverContext
}

export interface TriviaScan {
  comments: Array<{ from: number; to: number; startLine: number; endLine: number; raw: string }>
  strings: Array<{ from: number; to: number; quote: string }>
  /** Non-code intervals `[from, to)` sorted ascending (excludes `${...}` / `{...}` template interpolations!) */
  maskedIntervals: Array<[number, number]>
  bracePairs: Map<number, number>
}

export interface ScopeAnalysis {
  langId: string
  path: string
  scopes: ScopeNode[]
  bindings: SymbolBinding[]
  links: DocumentLinkSpan[]
  colors: ColorLiteralSpan[]
  trivia: TriviaScan
  headingsBySlug: Map<string, SymbolBinding>
  footnotesByName: Map<string, SymbolBinding>
  htmlIdsByName: Map<string, SymbolBinding>
  cssVarsByName: Map<string, SymbolBinding>
}

/** Optional runtime bridge injected by `intelligence/index.ts` (allows pure Node testing without `window`). */
export interface IntelligenceBridge {
  platform?: string
  clipboard?: {
    write(text: string): void
  }
  fs?: {
    read(path: string): Promise<ReadResult>
    write?(path: string, text: string): Promise<number>
  }
  lsp?: {
    isActive?(path: string): boolean
    hover?(path: string, line1: number, col1: number): Promise<LspHoverResult | null>
    definition?(path: string, line1: number, col1: number): Promise<LspLocation[]>
    references?(path: string, line1: number, col1: number): Promise<LspLocation[]>
    signatureHelp?(path: string, line1: number, col1: number): Promise<LspSignatureHelp | null>
    rename?(path: string, line1: number, col1: number, newName: string): Promise<LspWorkspaceEdit | null>
  }
  symbols?: {
    lookupDefinitions?(
      root: string,
      symbol: string,
      fromPath?: string | null,
      limit?: number
    ): Promise<WorkspaceSymbolMatch[]>
    findReferences?(root: string, symbol: string, limit?: number): Promise<WorkspaceReferenceMatch[]>
    resolveImport?(root: string, fromPath: string, specifier: string): Promise<string | null>
  }
}

// ── Per-Document WeakMap Cache ───────────────────────────────────────────────

const analysisCache = new WeakMap<Text, Map<string, ScopeAnalysis>>()

export function analyzeDocumentScope(
  state: EditorState,
  langId: string,
  path = ''
): ScopeAnalysis {
  const normLang = normalizeLangId(langId, path)
  const key = `${normLang}::${path}`
  let perDoc = analysisCache.get(state.doc)
  if (perDoc) {
    const hit = perDoc.get(key)
    if (hit) return hit
  } else {
    perDoc = new Map()
    analysisCache.set(state.doc, perDoc)
  }

  const built = buildScopeAnalysis(state, normLang, path)
  perDoc.set(key, built)
  return built
}

export function normalizeLangId(langId: string, path = ''): string {
  const lower = (langId || '').toLowerCase()
  if (lower === 'csv' || lower === 'tsv' || lower === 'psv' || lower === 'ssv') return lower
  const base = basename(path || '').toLowerCase()
  if (base.endsWith('.psv')) return 'psv'
  if (base.endsWith('.svg')) return 'svg'
  if (base.endsWith('.tsx')) return 'typescriptreact'
  if (base.endsWith('.jsx')) return 'javascriptreact'
  if (base.endsWith('.ts') || base.endsWith('.mts') || base.endsWith('.cts')) {
    return lower || 'typescript'
  }
  if (base.endsWith('.py') || base.endsWith('.pyi')) return 'python'
  if (base.endsWith('.rs')) return 'rust'
  if (base.endsWith('.md') || base.endsWith('.markdown') || base.endsWith('.mdx')) return 'markdown'
  if (base.endsWith('.csv')) return 'csv'
  if (base.endsWith('.tsv') || base.endsWith('.tab')) return 'tsv'
  if (lower === 'ts') return 'typescript'
  if (lower === 'js') return 'javascript'
  if (lower === 'py') return 'python'
  if (lower === 'rs') return 'rust'
  if (lower === 'md') return 'markdown'
  if (lower === 'sh' || lower === 'bash' || lower === 'zsh') return 'shellscript'
  return lower || 'plaintext'
}

// ── String Similarity & Heading Slugs ────────────────────────────────────────

export function slugifyHeading(raw: string): string {
  return raw
    .trim()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~]+/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
}

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const prev = new Uint16Array(b.length + 1)
  const curr = new Uint16Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    prev.set(curr)
  }
  return prev[b.length]
}

export function findClosestMatch(
  target: string,
  candidates: readonly string[],
  maxDist = 4
): string | null {
  const t = target.toLowerCase()
  let best: string | null = null
  let bestDist = maxDist + 1
  for (const c of candidates) {
    if (!c) continue
    const d = levenshteinDistance(t, c.toLowerCase())
    if (d < bestDist) {
      bestDist = d
      best = c
    }
  }
  return best
}

// ── Color Literal Parsing & Format-Preserving Serialization ──────────────────

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)))
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(n) ? n : 1))
}

export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = (((h % 360) + 360) % 360) / 360
  const sat = clamp01(s / 100)
  const lig = clamp01(l / 100)
  if (sat === 0) {
    const v = clampByte(lig * 255)
    return [v, v, v]
  }
  const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat
  const p = 2 * lig - q
  const hue2rgb = (t: number): number => {
    let tt = t
    if (tt < 0) tt += 1
    if (tt > 1) tt -= 1
    if (tt < 1 / 6) return p + (q - p) * 6 * tt
    if (tt < 1 / 2) return q
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6
    return p
  }
  return [
    clampByte(hue2rgb(hue + 1 / 3) * 255),
    clampByte(hue2rgb(hue) * 255),
    clampByte(hue2rgb(hue - 1 / 3) * 255)
  ]
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return [0, 0, Math.round(l * 100)]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return [Math.round(h * 60), Math.round(s * 100), Math.round(l * 100)]
}

export function parseCssColorLiteral(raw: string): Omit<ColorLiteralSpan, 'from' | 'to'> | null {
  const s = raw.trim()
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      return { raw, r, g, b, a: 1, format: 'hex3', cssColor: `rgb(${r}, ${g}, ${b})` }
    }
    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      const a = Number((parseInt(hex[3] + hex[3], 16) / 255).toFixed(3))
      return { raw, r, g, b, a, format: 'hex4', cssColor: `rgba(${r}, ${g}, ${b}, ${a})` }
    }
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      return { raw, r, g, b, a: 1, format: 'hex6', cssColor: `rgb(${r}, ${g}, ${b})` }
    }
    if (/^[0-9a-fA-F]{8}$/.test(hex)) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      const a = Number((parseInt(hex.slice(6, 8), 16) / 255).toFixed(3))
      return { raw, r, g, b, a, format: 'hex8', cssColor: `rgba(${r}, ${g}, ${b}, ${a})` }
    }
    return null
  }

  const rgbMatch = /^rgba?\(\s*([0-9.]+%?)\s*(?:,|\s)\s*([0-9.]+%?)\s*(?:,|\s)\s*([0-9.]+%?)(?:\s*(?:,|\/)\s*([0-9.]+%?))?\s*\)$/i.exec(s)
  if (rgbMatch) {
    const parseChan = (v: string): number =>
      v.endsWith('%') ? clampByte(( parseFloat(v) / 100 ) * 255) : clampByte(parseFloat(v))
    const r = parseChan(rgbMatch[1])
    const g = parseChan(rgbMatch[2])
    const b = parseChan(rgbMatch[3])
    let a = 1
    if (rgbMatch[4] !== undefined) {
      a = rgbMatch[4].endsWith('%')
        ? clamp01(parseFloat(rgbMatch[4]) / 100)
        : clamp01(parseFloat(rgbMatch[4]))
    }
    const isRgba = /^rgba/i.test(s) || rgbMatch[4] !== undefined
    return {
      raw,
      r,
      g,
      b,
      a,
      format: isRgba ? 'rgba' : 'rgb',
      cssColor: a < 1 ? `rgba(${r}, ${g}, ${b}, ${a})` : `rgb(${r}, ${g}, ${b})`
    }
  }

  const hslMatch = /^hsla?\(\s*(-?[0-9.]+)(?:deg)?\s*(?:,|\s)\s*([0-9.]+)%\s*(?:,|\s)\s*([0-9.]+)%(?:\s*(?:,|\/)\s*([0-9.]+%?))?\s*\)$/i.exec(s)
  if (hslMatch) {
    const [r, g, b] = hslToRgb(
      parseFloat(hslMatch[1]),
      parseFloat(hslMatch[2]),
      parseFloat(hslMatch[3])
    )
    let a = 1
    if (hslMatch[4] !== undefined) {
      a = hslMatch[4].endsWith('%')
        ? clamp01(parseFloat(hslMatch[4]) / 100)
        : clamp01(parseFloat(hslMatch[4]))
    }
    const isHsla = /^hsla/i.test(s) || hslMatch[4] !== undefined
    return {
      raw,
      r,
      g,
      b,
      a,
      format: isHsla ? 'hsla' : 'hsl',
      cssColor: a < 1 ? `rgba(${r}, ${g}, ${b}, ${a})` : `rgb(${r}, ${g}, ${b})`
    }
  }

  return null
}

export function formatColorPreservingStyle(
  r: number,
  g: number,
  b: number,
  a: number,
  format: ColorFormatKind
): string {
  const rb = clampByte(r)
  const gb = clampByte(g)
  const bb = clampByte(b)
  const alpha = Number(clamp01(a).toFixed(2))
  const hex2 = (n: number): string => n.toString(16).padStart(2, '0')

  if (format === 'rgb' || format === 'rgba') {
    if (alpha < 1 || format === 'rgba') {
      return `rgba(${rb}, ${gb}, ${bb}, ${alpha})`
    }
    return `rgb(${rb}, ${gb}, ${bb})`
  }
  if (format === 'hsl' || format === 'hsla') {
    const [h, s, l] = rgbToHsl(rb, gb, bb)
    if (alpha < 1 || format === 'hsla') {
      return `hsla(${h}, ${s}%, ${l}%, ${alpha})`
    }
    return `hsl(${h}, ${s}%, ${l}%)`
  }
  if (alpha < 1 || format === 'hex8' || format === 'hex4') {
    return `#${hex2(rb)}${hex2(gb)}${hex2(bb)}${hex2(clampByte(alpha * 255))}`
  }
  return `#${hex2(rb)}${hex2(gb)}${hex2(bb)}`
}

const COLOR_RE =
  /(?<![A-Za-z0-9_$-])(?:#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b|rgba?\(\s*[0-9.]+%?\s*(?:,|\s)\s*[0-9.]+%?\s*(?:,|\s)\s*[0-9.]+%?(?:\s*(?:,|\/)\s*[0-9.]+%?)?\s*\)|hsla?\(\s*-?[0-9.]+(?:deg)?\s*(?:,|\s)\s*[0-9.]+%\s*(?:,|\s)\s*[0-9.]+%(?:\s*(?:,|\/)\s*[0-9.]+%?)?\s*\))/g

export function extractColorLiteralsInRange(
  fullText: string,
  from: number,
  to: number,
  langId: string
): ColorLiteralSpan[] {
  const safeFrom = Math.max(0, from)
  const safeTo = Math.min(fullText.length, to)
  if (safeTo <= safeFrom) return []

  const slice = fullText.slice(safeFrom, safeTo)
  const out: ColorLiteralSpan[] = []
  const isMarkupOrStyle =
    langId === 'css' ||
    langId === 'scss' ||
    langId === 'less' ||
    langId === 'html' ||
    langId === 'xml' ||
    langId === 'svg' ||
    langId === 'json' ||
    langId === 'jsonc' ||
    langId === 'yaml' ||
    langId === 'toml' ||
    langId === 'ini' ||
    langId === 'dotenv' ||
    langId === 'csv' ||
    langId === 'tsv' ||
    langId === 'psv' ||
    langId === 'ssv' ||
    langId === 'markdown'

  COLOR_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = COLOR_RE.exec(slice)) !== null) {
    const raw = m[0]
    const absFrom = safeFrom + m.index
    const absTo = absFrom + raw.length

    // In programming languages without quotes around `#abc`, avoid treating unquoted `#` comments as hex colors
    if (!isMarkupOrStyle && raw.startsWith('#')) {
      const prevCh = absFrom > 0 ? fullText[absFrom - 1] : ''
      const nextCh = absTo < fullText.length ? fullText[absTo] : ''
      const quoted =
        (prevCh === '"' || prevCh === "'" || prevCh === '`' || prevCh === ':' || prevCh === ' ') &&
        (nextCh === '"' || nextCh === "'" || nextCh === '`' || nextCh === ';' || nextCh === ',')
      if (!quoted) continue
    }
    // Avoid Markdown `#123` issue numbers unless 6/8 hex digits or preceded by quote/backtick/colon/equals
    if (langId === 'markdown' && raw.startsWith('#') && raw.length <= 5) {
      const prevCh = absFrom > 0 ? fullText[absFrom - 1] : ''
      if (prevCh !== '`' && prevCh !== '"' && prevCh !== "'" && prevCh !== ':' && prevCh !== '=') {
        continue
      }
    }

    const parsed = parseCssColorLiteral(raw)
    if (!parsed) continue
    out.push({
      from: absFrom,
      to: absTo,
      ...parsed
    })
    if (out.length >= 250) break
  }
  return out
}

// ── Trivia, Comment, String & Interpolation Scanner ──────────────────────────

const HASH_COMMENT_LANG_SET = new Set([
  'python',
  'ruby',
  'yaml',
  'toml',
  'ini',
  'dotenv',
  'shellscript',
  'powershell',
  'dockerfile',
  'makefile',
  'nix',
  'perl',
  'r'
])

const DASH_COMMENT_LANG_SET = new Set(['sql', 'lua', 'haskell'])

const SLASH_COMMENT_LANG_SET = new Set([
  'javascript',
  'javascriptreact',
  'typescript',
  'typescriptreact',
  'rust',
  'go',
  'c',
  'cpp',
  'java',
  'csharp',
  'kotlin',
  'swift',
  'php',
  'zig',
  'jsonc',
  'css',
  'scss',
  'less',
  'protobuf',
  'solidity'
])

function isMaskedOffset(intervals: ReadonlyArray<[number, number]>, pos: number): boolean {
  let lo = 0
  let hi = intervals.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [s, e] = intervals[mid]
    if (pos < s) hi = mid - 1
    else if (pos >= e) lo = mid + 1
    else return true
  }
  return false
}

function scanTriviaAndBraces(state: EditorState, text: string, langId: string): TriviaScan {
  const comments: TriviaScan['comments'] = []
  const strings: TriviaScan['strings'] = []
  const maskedIntervals: Array<[number, number]> = []
  const bracePairs = new Map<number, number>()
  const openStack: Array<{ ch: string; pos: number }> = []

  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const useHash = HASH_COMMENT_LANG_SET.has(langId)
  const useDash = DASH_COMMENT_LANG_SET.has(langId)
  const useSlash = SLASH_COMMENT_LANG_SET.has(langId)
  const isPython = langId === 'python'
  const isRust = langId === 'rust'
  const isJsFamily =
    langId === 'javascript' ||
    langId === 'javascriptreact' ||
    langId === 'typescript' ||
    langId === 'typescriptreact'
  const isMarkup = langId === 'html' || langId === 'xml' || langId === 'svg'

  const pushMask = (from: number, to: number): void => {
    if (to <= from) return
    const last = maskedIntervals[maskedIntervals.length - 1]
    if (last && from <= last[1]) {
      last[1] = Math.max(last[1], to)
    } else {
      maskedIntervals.push([from, to])
    }
  }

  let prevNonSpaceChar = ''
  let prevWord = ''

  // Stack for template literal `${ ... }` or Python f-string `{ ... }`
  const interpStack: Array<{ kind: 'backtick' | 'py-f'; braceDepth: number; triple?: string }> = []

  let i = 0
  while (i < len) {
    const ch = text[i]

    // HTML / XML / SVG / Markdown comments `<!-- ... -->`
    if ((isMarkup || langId === 'markdown') && ch === '<' && text.startsWith('<!--', i)) {
      const endIdx = text.indexOf('-->', i + 4)
      const end = endIdx === -1 ? len : endIdx + 3
      const startLine = state.doc.lineAt(i).number
      const endLine = state.doc.lineAt(Math.min(end, len)).number
      comments.push({ from: i, to: end, startLine, endLine, raw: text.slice(i, end) })
      pushMask(i, end)
      i = end
      continue
    }

    // Markdown fenced code blocks? In Markdown we let the dedicated markdown analyzer parse lines cleanly.
    if (langId === 'markdown') {
      break
    }

    // Line comments `//`
    if (useSlash && ch === '/' && text[i + 1] === '/' && langId !== 'css') {
      const nl = text.indexOf('\n', i + 2)
      const end = nl === -1 ? len : nl
      const lineNum = state.doc.lineAt(i).number
      comments.push({ from: i, to: end, startLine: lineNum, endLine: lineNum, raw: text.slice(i, end) })
      pushMask(i, end)
      i = end
      continue
    }

    // Block comments `/* ... */`
    if ((useSlash || langId === 'sql') && ch === '/' && text[i + 1] === '*') {
      const endIdx = text.indexOf('*/', i + 2)
      const end = endIdx === -1 ? len : endIdx + 2
      const startLine = state.doc.lineAt(i).number
      const endLine = state.doc.lineAt(Math.min(end, len)).number
      comments.push({ from: i, to: end, startLine, endLine, raw: text.slice(i, end) })
      pushMask(i, end)
      i = end
      continue
    }

    // `#` line comments
    if (useHash && ch === '#') {
      const nl = text.indexOf('\n', i + 1)
      const end = nl === -1 ? len : nl
      const lineNum = state.doc.lineAt(i).number
      comments.push({ from: i, to: end, startLine: lineNum, endLine: lineNum, raw: text.slice(i, end) })
      pushMask(i, end)
      i = end
      continue
    }

    // `--` line comments
    if (useDash && ch === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i + 2)
      const end = nl === -1 ? len : nl
      const lineNum = state.doc.lineAt(i).number
      comments.push({ from: i, to: end, startLine: lineNum, endLine: lineNum, raw: text.slice(i, end) })
      pushMask(i, end)
      i = end
      continue
    }

    // Returning from template / f-string `{ ... }` interpolation back into string body!
    if (ch === '}' && interpStack.length > 0) {
      const topInterp = interpStack[interpStack.length - 1]
      if (topInterp.braceDepth === 0) {
        interpStack.pop()
        if (topInterp.kind === 'backtick') {
          const segStart = i
          i++
          while (i < len) {
            if (text[i] === '\\') {
              i += 2
              continue
            }
            if (text[i] === '$' && text[i + 1] === '{') {
              pushMask(segStart, i + 2)
              interpStack.push({ kind: 'backtick', braceDepth: 0 })
              i += 2
              break
            }
            if (text[i] === '`') {
              i++
              pushMask(segStart, i)
              break
            }
            i++
          }
          continue
        } else {
          // Resume Python f-string
          const q = topInterp.triple!
          const segStart = i
          i++
          while (i < len) {
            if (text[i] === '\\') {
              i += 2
              continue
            }
            if (text.startsWith(q, i)) {
              i += q.length
              pushMask(segStart, i)
              break
            }
            if (text[i] === '{' && text[i + 1] !== '{') {
              pushMask(segStart, i + 1)
              interpStack.push({ kind: 'py-f', braceDepth: 0, triple: q })
              i++
              break
            }
            if (q.length === 1 && text[i] === '\n') break
            i++
          }
          continue
        }
      } else {
        topInterp.braceDepth--
      }
    } else if (ch === '{' && interpStack.length > 0) {
      interpStack[interpStack.length - 1].braceDepth++
    }

    // Python triple-quoted or f-strings
    if (isPython && (ch === '"' || ch === "'")) {
      const preWindow = text.slice(Math.max(0, i - 3), i)
      const prefixMatch = /(?:^|[^A-Za-z0-9_])([frbuFRBU]{1,2})$/.exec(preWindow)
      const isFString = !!prefixMatch && prefixMatch[1].toLowerCase().includes('f')
      const delim =
        text.startsWith('"""', i) || text.startsWith("'''", i) ? text.slice(i, i + 3) : ch
      const strStart = i
      i += delim.length
      let enteredInterp = false
      while (i < len) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text.startsWith(delim, i)) {
          i += delim.length
          break
        }
        if (isFString && text[i] === '{' && text[i + 1] !== '{') {
          pushMask(strStart, i + 1)
          interpStack.push({ kind: 'py-f', braceDepth: 0, triple: delim })
          i++
          enteredInterp = true
          break
        }
        if (delim.length === 1 && text[i] === '\n') break
        i++
      }
      if (!enteredInterp) {
        strings.push({ from: strStart, to: i, quote: delim })
        pushMask(strStart, i)
      }
      prevNonSpaceChar = '"'
      continue
    }

    // JS/TS template literal `` `...` `` with `${...}` expression support
    if (ch === '`' && (isJsFamily || langId === 'go' || langId === 'shellscript')) {
      const strStart = i
      i++
      let enteredInterp = false
      while (i < len) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (isJsFamily && text[i] === '$' && text[i + 1] === '{') {
          pushMask(strStart, i + 2)
          interpStack.push({ kind: 'backtick', braceDepth: 0 })
          i += 2
          enteredInterp = true
          break
        }
        if (text[i] === '`') {
          i++
          break
        }
        i++
      }
      if (!enteredInterp) {
        strings.push({ from: strStart, to: i, quote: '`' })
        pushMask(strStart, i)
      }
      prevNonSpaceChar = '`'
      continue
    }

    // Standard single/double quoted strings
    if (ch === '"' || ch === "'") {
      // Skip Rust lifetime `'a`, `'static`, `'_`
      if (isRust && ch === "'" && /[A-Za-z_]/.test(text[i + 1] ?? '')) {
        let k = i + 2
        while (k < len && /[A-Za-z0-9_]/.test(text[k])) k++
        if (text[k] !== "'") {
          i = k
          prevNonSpaceChar = "'"
          continue
        }
      }
      const q = ch
      const strStart = i
      i++
      while (i < len) {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === q) {
          i++
          break
        }
        if (text[i] === '\n' && !isMarkup) break
        i++
      }
      strings.push({ from: strStart, to: i, quote: q })
      pushMask(strStart, i)
      prevNonSpaceChar = q
      continue
    }

    // JS/TS regex literal `/pattern/flags`
    if (
      isJsFamily &&
      ch === '/' &&
      text[i + 1] !== '/' &&
      text[i + 1] !== '*' &&
      text[i + 1] !== ' ' &&
      text[i + 1] !== '=' &&
      (prevNonSpaceChar === '' ||
        '=(,[{:;!&|?+-~^%<>'.includes(prevNonSpaceChar) ||
        prevWord === 'return' ||
        prevWord === 'throw' ||
        prevWord === 'case' ||
        prevWord === 'typeof' ||
        prevWord === 'void')
    ) {
      const regStart = i
      i++
      let inCharClass = false
      let validRegex = false
      while (i < len && text[i] !== '\n') {
        if (text[i] === '\\') {
          i += 2
          continue
        }
        if (text[i] === '[') inCharClass = true
        else if (text[i] === ']') inCharClass = false
        else if (text[i] === '/' && !inCharClass) {
          i++
          while (i < len && /[dgimsuvy]/.test(text[i])) i++
          validRegex = true
          break
        }
        i++
      }
      if (validRegex) {
        pushMask(regStart, i)
        prevNonSpaceChar = '/'
        continue
      }
      i = regStart + 1
      continue
    }

    // Braces / Parens / Brackets
    if (ch === '{' || ch === '(' || ch === '[') {
      openStack.push({ ch, pos: i })
      prevNonSpaceChar = ch
      prevWord = ''
      i++
      continue
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      const want = ch === '}' ? '{' : ch === ')' ? '(' : '['
      for (let s = openStack.length - 1; s >= 0; s--) {
        if (openStack[s].ch === want) {
          bracePairs.set(openStack[s].pos, i)
          openStack.length = s
          break
        }
      }
      prevNonSpaceChar = ch
      prevWord = ''
      i++
      continue
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const wStart = i
      i++
      while (i < len && /[A-Za-z0-9_$]/.test(text[i])) i++
      prevWord = text.slice(wStart, i)
      prevNonSpaceChar = text[i - 1]
      continue
    }

    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      prevNonSpaceChar = ch
      prevWord = ''
    }
    i++
  }

  return { comments, strings, maskedIntervals, bracePairs }
}

// ── Docstring Extraction & Parsing ───────────────────────────────────────────

export function parseDocCommentText(raw: string): ParsedDocComment {
  const cleanedLines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      let s = line.trim()
      if (s.startsWith('/**')) s = s.slice(3)
      else if (s.startsWith('/*')) s = s.slice(2)
      if (s.endsWith('*/')) s = s.slice(0, -2)
      s = s.trim()
      if (s.startsWith('///') || s.startsWith('//!')) s = s.slice(3)
      else if (s.startsWith('*')) s = s.slice(1)
      else if (s.startsWith('#')) s = s.slice(1)
      else if (s.startsWith('--')) s = s.slice(2)
      if (s.startsWith('"""') || s.startsWith("'''")) s = s.slice(3)
      if (s.endsWith('"""') || s.endsWith("'''")) s = s.slice(0, -3)
      return s.trim()
    })

  const summaryLines: string[] = []
  const params: Record<string, string> = {}
  let returns: string | undefined
  let deprecated: boolean | string | undefined
  let section: 'none' | 'args' | 'returns' = 'none'

  for (const line of cleanedLines) {
    if (!line) {
      if (summaryLines.length > 0 && summaryLines[summaryLines.length - 1] !== '') {
        summaryLines.push('')
      }
      continue
    }

    // JSDoc @deprecated
    const depMatch = /^@deprecated(?:\s+(.*))?$/i.exec(line)
    if (depMatch) {
      deprecated = depMatch[1]?.trim() || true
      section = 'none'
      continue
    }
    const pyDepMatch = /^deprecated:\s*(.*)$/i.exec(line)
    if (pyDepMatch) {
      deprecated = pyDepMatch[1]?.trim() || true
      continue
    }

    // JSDoc @param {Type} name - desc OR @param name desc
    const paramMatch =
      /^@param\s+(?:\{[^}]*\}\s+)?(?:\[)?([A-Za-z_$][\w$]*)(?:=[^\]]*)?(?:\])?\s*(?:-\s*)?(.*)$/i.exec(
        line
      )
    if (paramMatch) {
      params[paramMatch[1]] = paramMatch[2].trim()
      section = 'none'
      continue
    }

    // Sphinx :param name: desc
    const sphinxParam = /^:param\s+(?:[\w\[\]]+\s+)?([A-Za-z_]\w*)\s*:\s*(.*)$/i.exec(line)
    if (sphinxParam) {
      params[sphinxParam[1]] = sphinxParam[2].trim()
      continue
    }

    // JSDoc / Sphinx returns
    const retMatch = /^(?:@returns?|@result|:returns?:)\s*(?:\{[^}]*\}\s*)?(.*)$/i.exec(line)
    if (retMatch) {
      returns = retMatch[1].trim()
      section = 'none'
      continue
    }

    if (/^(?:Args|Arguments|Parameters):$/i.test(line)) {
      section = 'args'
      continue
    }
    if (/^Returns?:$/i.test(line)) {
      section = 'returns'
      continue
    }

    if (section === 'args') {
      const argLine = /^([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*:\s*(.*)$/.exec(line)
      if (argLine) {
        params[argLine[1]] = argLine[2].trim()
        continue
      }
    }
    if (section === 'returns') {
      returns = returns ? `${returns} ${line}` : line
      continue
    }

    if (line.startsWith('@')) continue
    summaryLines.push(line)
  }

  while (summaryLines.length > 0 && summaryLines[summaryLines.length - 1] === '') {
    summaryLines.pop()
  }

  return {
    summary: summaryLines.join('\n').trim(),
    params,
    returns,
    deprecated,
    raw: raw.trim()
  }
}

function findPrecedingDocComment(
  state: EditorState,
  trivia: TriviaScan,
  declLine: number
): { docComment: string | null; parsedDoc: ParsedDocComment | null; deprecated: boolean | string } {
  let targetLine = declLine - 1
  let attrDeprecated: boolean | string = false

  // Walk upward over decorator / attribute lines (`@decorator`, `#[...]`)
  while (targetLine >= 1) {
    const t = state.doc.line(targetLine).text.trim()
    if (!t) break
    const rustDep = /^#\[\s*deprecated(?:\(\s*(?:since\s*=\s*"[^"]*"\s*,\s*)?(?:note\s*=\s*"([^"]*)")?[^)]*\))?\s*\]/.exec(t)
    if (rustDep) {
      attrDeprecated = rustDep[1] || true
      targetLine--
      continue
    }
    if (/^@(?:Deprecated|deprecated)(?:\(\s*["']([^"']*)["']\s*\))?/.test(t)) {
      const m = /^@(?:Deprecated|deprecated)(?:\(\s*["']([^"']*)["']\s*\))?/.exec(t)
      attrDeprecated = m?.[1] || true
      targetLine--
      continue
    }
    if (t.startsWith('#[') || (t.startsWith('@') && !t.startsWith('@param'))) {
      targetLine--
      continue
    }
    break
  }

  if (targetLine < 1) {
    return { docComment: null, parsedDoc: null, deprecated: attrDeprecated }
  }

  // Collect contiguous comment spans ending on `targetLine`
  const collected: string[] = []
  let curEnd = targetLine
  for (let idx = trivia.comments.length - 1; idx >= 0; idx--) {
    const c = trivia.comments[idx]
    if (c.endLine > curEnd) continue
    if (c.endLine === curEnd) {
      const rawTrim = c.raw.trim()
      // Only treat `/**`, `///`, `//!`, `#`, `--`, or multi-line `//` right above declaration as doc comments
      collected.unshift(rawTrim)
      curEnd = c.startLine - 1
    } else if (c.endLine < curEnd) {
      break
    }
  }

  if (collected.length === 0) {
    return { docComment: null, parsedDoc: null, deprecated: attrDeprecated }
  }

  const rawJoined = collected.join('\n')
  const parsed = parseDocCommentText(rawJoined)
  const dep = parsed.deprecated ?? attrDeprecated
  const docStr = parsed.summary || rawJoined
  return {
    docComment: docStr || null,
    parsedDoc: parsed,
    deprecated: dep || false
  }
}

// ── Initializer Type & Value Inference ───────────────────────────────────────

export function inferInitializerTypeAndValue(
  rawRhs: string,
  langId: string
): { type: string | null; valuePreview: string | null } {
  const rhs = rawRhs.trim().replace(/;+\s*$/, '').trim()
  if (!rhs) return { type: null, valuePreview: null }

  // Remove TS `as const` / `as Type` suffix
  const asMatch = /\s+as\s+([A-Za-z_$][\w$<>,.\[\]\s|&]*)$/.exec(rhs)
  if (asMatch && asMatch[1].trim() !== 'const') {
    const explicit = asMatch[1].trim()
    const base = rhs.slice(0, asMatch.index).trim()
    const inner = inferInitializerTypeAndValue(base, langId)
    return { type: explicit, valuePreview: inner.valuePreview }
  }

  // Color literal
  if (parseCssColorLiteral(rhs.replace(/^["'`]|["'`]$/g, ''))) {
    const unquoted = rhs.replace(/^["'`]|["'`]$/g, '')
    const isQuoted = rhs !== unquoted
    return {
      type: isQuoted ? 'string' : 'color',
      valuePreview: unquoted
    }
  }

  // Quoted string
  if (
    (rhs.startsWith('"') && rhs.endsWith('"')) ||
    (rhs.startsWith("'") && rhs.endsWith("'")) ||
    (rhs.startsWith('`') && rhs.endsWith('`')) ||
    (/^[frbu]{1,2}["']/i.test(rhs) && (rhs.endsWith('"') || rhs.endsWith("'")))
  ) {
    const preview = rhs.length > 48 ? `${rhs.slice(0, 45)}…${rhs[rhs.length - 1]}` : rhs
    return { type: langId === 'rust' ? '&str' : 'string', valuePreview: preview }
  }

  // Boolean
  if (rhs === 'true' || rhs === 'false' || rhs === 'True' || rhs === 'False') {
    return { type: langId === 'rust' || langId === 'python' ? 'bool' : 'boolean', valuePreview: rhs }
  }

  // Null / undefined / None
  if (rhs === 'null' || rhs === 'undefined' || rhs === 'None' || rhs === 'nil') {
    return { type: rhs, valuePreview: rhs }
  }

  // BigInt
  if (/^-?\d[\d_]*n$/.test(rhs)) {
    return { type: 'bigint', valuePreview: rhs }
  }

  // Numeric literal
  if (/^-?(?:0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)(?:_[A-Za-z0-9]+)?$/.test(rhs)) {
    const rustNumSuffix = /_(i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize|f32|f64)$/.exec(rhs)
    const numType = rustNumSuffix
      ? rustNumSuffix[1]
      : langId === 'python'
        ? rhs.includes('.') ? 'float' : 'int'
        : langId === 'rust'
          ? rhs.includes('.') ? 'f64' : 'i32'
          : 'number'
    return { type: numType, valuePreview: rhs }
  }

  // RegExp
  if (/^\/.+\/[dgimsuvy]*$/.test(rhs)) {
    return { type: 'RegExp', valuePreview: rhs.length > 42 ? `${rhs.slice(0, 39)}…` : rhs }
  }

  // Array / List / Vec
  if ((rhs.startsWith('[') && rhs.endsWith(']')) || (rhs.startsWith('vec![') && rhs.endsWith(']'))) {
    const inner = rhs.startsWith('vec![') ? rhs.slice(5, -1).trim() : rhs.slice(1, -1).trim()
    const count = inner ? splitTopLevelCommas(inner).length : 0
    const arrType = langId === 'python' ? 'list' : langId === 'rust' ? 'Vec' : 'Array'
    return {
      type: arrType,
      valuePreview: count === 0 ? '[]' : `[${count} item${count === 1 ? '' : 's'}]`
    }
  }

  // Object / Record / Dict
  if (rhs.startsWith('{') && rhs.endsWith('}')) {
    const inner = rhs.slice(1, -1).trim()
    if (!inner) {
      return { type: langId === 'python' ? 'dict' : 'Record', valuePreview: '{}' }
    }
    const parts = splitTopLevelCommas(inner)
    const keys: string[] = []
    for (const p of parts) {
      const km = /^(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))\s*(?::|$)/.exec(p.trim())
      if (km) keys.push(km[1] || km[2])
    }
    const preview =
      keys.length > 0
        ? `{ ${keys.slice(0, 4).join(', ')}${keys.length > 4 ? ', …' : ''} }`
        : `{ ${parts.length} entries }`
    return {
      type: langId === 'python' ? 'dict' : 'Record',
      valuePreview: preview
    }
  }

  // `new ClassName(...)`
  const newMatch = /^new\s+([A-Za-z_$][\w$.]*(?:<[^>]+>)?)\s*\(/.exec(rhs)
  if (newMatch) {
    return {
      type: newMatch[1].trim(),
      valuePreview: rhs.length <= 44 ? rhs : `new ${newMatch[1].trim()}(…)`
    }
  }

  // `await ...`
  if (rhs.startsWith('await ')) {
    return {
      type: null,
      valuePreview: rhs.length <= 44 ? rhs : `${rhs.slice(0, 41)}…`
    }
  }

  // Rust constructors `String::from("...")` / `Vec::new()` / `HashMap::new()`
  const rustCtor = /^([A-Z][A-Za-z0-9_]*)::(?:new|from|with_capacity|default)\s*\((.*)\)$/.exec(rhs)
  if (rustCtor) {
    return {
      type: rustCtor[1],
      valuePreview: rhs.length <= 44 ? rhs : `${rustCtor[1]}::…`
    }
  }

  // Well-known conversion calls
  if (/^(?:Number|parseInt|parseFloat|Math\.\w+)\s*\(/.test(rhs)) {
    return { type: 'number', valuePreview: rhs.length <= 40 ? rhs : null }
  }
  if (/^String\s*\(/.test(rhs)) {
    return { type: 'string', valuePreview: rhs.length <= 40 ? rhs : null }
  }
  if (/^Boolean\s*\(/.test(rhs)) {
    return { type: 'boolean', valuePreview: rhs.length <= 40 ? rhs : null }
  }

  return {
    type: null,
    valuePreview: rhs.length <= 42 && !rhs.includes('\n') ? rhs : null
  }
}

export function splitTopLevelCommas(input: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < input.length; i++) {
    const c = input[i]
    if (quote) {
      if (c === '\\') {
        i++
        continue
      }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      continue
    }
    if (c === '(' || c === '[' || c === '{' || c === '<') {
      // Only treat `<` as generic angle bracket when preceded by identifier char
      if (c !== '<' || (i > 0 && /[A-Za-z0-9_$]/.test(input[i - 1]))) depth++
    } else if (c === ')' || c === ']' || c === '}' || (c === '>' && depth > 0 && input[i - 1] !== '=')) {
      depth = Math.max(0, depth - 1)
    } else if (c === ',' && depth === 0) {
      const seg = input.slice(start, i).trim()
      if (seg) out.push(seg)
      start = i + 1
    }
  }
  const tail = input.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

// ── Parameter List Parser (TS/JS, Python, Rust, Go, C-family) ────────────────

function parseParameterList(
  rawParams: string,
  paramsOpenOffset: number,
  langId: string,
  parsedDoc: ParsedDocComment | null
): Array<SymbolParameter & { mutable?: boolean; isReceiver?: boolean }> {
  if (!rawParams.trim()) return []
  const out: Array<SymbolParameter & { mutable?: boolean; isReceiver?: boolean }> = []

  // Split top-level commas while tracking exact offsets inside `rawParams`
  let depth = 0
  let quote: string | null = null
  let segStart = 0
  const segments: Array<{ raw: string; relOffset: number }> = []

  for (let i = 0; i <= rawParams.length; i++) {
    const c = rawParams[i]
    if (i === rawParams.length || (c === ',' && depth === 0 && !quote)) {
      const slice = rawParams.slice(segStart, i)
      const trimLeft = slice.length - slice.trimStart().length
      const trimmed = slice.trim()
      if (trimmed) {
        segments.push({ raw: trimmed, relOffset: segStart + trimLeft })
      }
      segStart = i + 1
      continue
    }
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      continue
    }
    if (c === '(' || c === '[' || c === '{' || (c === '<' && i > 0 && /[\w$]/.test(rawParams[i - 1]))) {
      depth++
    } else if (c === ')' || c === ']' || c === '}' || (c === '>' && depth > 0 && rawParams[i - 1] !== '=')) {
      depth = Math.max(0, depth - 1)
    }
  }

  for (const seg of segments) {
    let s = seg.raw
    if (s === '/' || s === '*') continue // Python positional-only / keyword-only markers

    // Strip leading comments inside parameter list
    s = s.replace(/^\/\*[\s\S]*?\*\/\s*/, '')

    // Rust receivers: `self`, `&self`, `&mut self`, `mut self`
    if (/^(?:&\s*(?:mut\s+)?|mut\s+)?self\b/.test(s)) {
      const idx = seg.raw.indexOf('self')
      out.push({
        name: 'self',
        isReceiver: true,
        mutable: /\bmut\b/.test(s),
        from: paramsOpenOffset + 1 + seg.relOffset + Math.max(0, idx),
        to: paramsOpenOffset + 1 + seg.relOffset + Math.max(0, idx) + 4
      })
      continue
    }

    // Python `self` / `cls`
    if (langId === 'python' && (s === 'self' || s === 'cls')) {
      out.push({
        name: s,
        isReceiver: true,
        from: paramsOpenOffset + 1 + seg.relOffset,
        to: paramsOpenOffset + 1 + seg.relOffset + s.length
      })
      continue
    }

    // Separate default value `= ...` at top level
    let defaultVal: string | undefined
    let headPart = s
    let d = 0
    let q: string | null = null
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]
      if (q) {
        if (ch === '\\') i++
        else if (ch === q) q = null
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') q = ch
      else if (ch === '(' || ch === '[' || ch === '{' || ch === '<') d++
      else if (ch === ')' || ch === ']' || ch === '}' || (ch === '>' && s[i - 1] !== '=')) d = Math.max(0, d - 1)
      else if (ch === '=' && d === 0 && s[i + 1] !== '>' && s[i - 1] !== '!' && s[i + 1] !== '=') {
        headPart = s.slice(0, i).trim()
        defaultVal = s.slice(i + 1).trim()
        break
      }
    }

    // Separate `: Type` at top level
    let typeStr: string | undefined
    let lhsPart = headPart
    d = 0
    for (let i = 0; i < headPart.length; i++) {
      const ch = headPart[i]
      if (ch === '(' || ch === '[' || ch === '{' || ch === '<') d++
      else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') d = Math.max(0, d - 1)
      else if (ch === ':' && d === 0 && headPart[i + 1] !== ':') {
        lhsPart = headPart.slice(0, i).trim()
        typeStr = headPart.slice(i + 1).trim()
        break
      }
    }

    if (!typeStr && defaultVal) {
      typeStr = inferInitializerTypeAndValue(defaultVal, langId).type ?? undefined
    }

    // Object destructuring parameter `{ a, b = 1 }`
    if (lhsPart.startsWith('{') && lhsPart.endsWith('}')) {
      const inner = lhsPart.slice(1, -1)
      for (const prop of splitTopLevelCommas(inner)) {
        const clean = prop.split('=')[0].trim()
        const parts = clean.split(':').map((x) => x.trim())
        const boundName = (parts[1] || parts[0]).replace(/^\.\.\./, '').trim()
        if (/^[A-Za-z_$][\w$]*$/.test(boundName)) {
          const idx = seg.raw.indexOf(boundName)
          out.push({
            name: boundName,
            type: typeStr,
            doc: parsedDoc?.params[boundName],
            from: idx >= 0 ? paramsOpenOffset + 1 + seg.relOffset + idx : undefined,
            to: idx >= 0 ? paramsOpenOffset + 1 + seg.relOffset + idx + boundName.length : undefined
          })
        }
      }
      continue
    }

    // Strip modifiers (`public`, `private`, `protected`, `readonly`, `mut`, `...`, `*`, `**`)
    const isMut = /\bmut\s+/.test(lhsPart)
    const cleanedLhs = lhsPart
      .replace(/^(?:(?:public|private|protected|readonly|override|final|mut)\s+)+/, '')
      .replace(/^(?:\.\.\.|\*\*?)/, '')
      .replace(/\?$/, '')
      .trim()

    // Go / C / Java style `Type name` or `name Type`
    let paramName = cleanedLhs
    if (!/^[A-Za-z_$][\w$]*$/.test(paramName)) {
      const tokens = cleanedLhs.split(/\s+/).filter(Boolean)
      if (tokens.length >= 2) {
        if (langId === 'go') {
          paramName = tokens[0]
          typeStr = typeStr ?? tokens.slice(1).join(' ')
        } else {
          paramName = tokens[tokens.length - 1].replace(/^[*&]+/, '')
          typeStr = typeStr ?? tokens.slice(0, -1).join(' ')
        }
      }
    }

    if (!/^[A-Za-z_$][\w$]*$/.test(paramName)) continue
    const nameIdx = seg.raw.indexOf(paramName)
    out.push({
      name: paramName,
      type: typeStr,
      defaultValue: defaultVal,
      doc: parsedDoc?.params[paramName],
      mutable: isMut || (langId !== 'rust'),
      from: nameIdx >= 0 ? paramsOpenOffset + 1 + seg.relOffset + nameIdx : undefined,
      to: nameIdx >= 0 ? paramsOpenOffset + 1 + seg.relOffset + nameIdx + paramName.length : undefined
    })
  }

  return out
}

// ── Core Scope & Binding Builder ─────────────────────────────────────────────

const RESERVED_WORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
  'return', 'throw', 'try', 'catch', 'finally', 'new', 'delete', 'typeof', 'instanceof',
  'void', 'in', 'of', 'const', 'let', 'var', 'function', 'class', 'extends', 'implements',
  'interface', 'type', 'enum', 'namespace', 'module', 'import', 'export', 'from', 'as',
  'async', 'await', 'yield', 'static', 'public', 'private', 'protected', 'readonly',
  'abstract', 'override', 'declare', 'true', 'false', 'null', 'undefined', 'NaN', 'Infinity',
  'this', 'super', 'fn', 'pub', 'mut', 'struct', 'trait', 'impl', 'use', 'mod', 'crate',
  'where', 'match', 'loop', 'move', 'ref', 'unsafe', 'extern', 'dyn', 'def', 'elif',
  'except', 'lambda', 'pass', 'raise', 'with', 'nonlocal', 'global', 'True', 'False',
  'None', 'and', 'or', 'not', 'is', 'func', 'package', 'defer', 'go', 'chan', 'select',
  'fallthrough', 'range'
])

function buildScopeAnalysis(state: EditorState, langId: string, path: string): ScopeAnalysis {
  const doc = state.doc
  const fullText = doc.toString()
  const trivia = scanTriviaAndBraces(state, fullText, langId)

  const scopes: ScopeNode[] = [
    {
      id: 0,
      parentId: null,
      children: [],
      name: basename(path) || 'module',
      kind: 'module',
      from: 0,
      to: doc.length,
      headerLine: 1,
      headerText: basename(path) || 'module'
    }
  ]

  const bindings: SymbolBinding[] = []
  const links: DocumentLinkSpan[] = []
  const headingsBySlug = new Map<string, SymbolBinding>()
  const footnotesByName = new Map<string, SymbolBinding>()
  const htmlIdsByName = new Map<string, SymbolBinding>()
  const cssVarsByName = new Map<string, SymbolBinding>()

  const colors = extractColorLiteralsInRange(
    fullText,
    0,
    Math.min(fullText.length, MAX_DEEP_ANALYZE_CHARS),
    langId
  )

  const addScope = (
    parentId: number,
    name: string,
    kind: ScopeKind,
    from: number,
    to: number,
    headerLine: number,
    headerText: string
  ): ScopeNode => {
    const id = scopes.length
    const node: ScopeNode = {
      id,
      parentId,
      children: [],
      name,
      kind,
      from,
      to: Math.max(from, to),
      headerLine,
      headerText: headerText.trim().slice(0, 140)
    }
    scopes.push(node)
    scopes[parentId]?.children.push(id)
    return node
  }

  const addBinding = (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>): SymbolBinding => {
    const safePos = Math.max(0, Math.min(spec.declFrom, doc.length))
    const lineObj = doc.lineAt(safePos)
    const b: SymbolBinding = {
      ...spec,
      id: bindings.length,
      line: lineObj.number,
      col: safePos - lineObj.from + 1,
      references: []
    }
    bindings.push(b)
    return b
  }

  // Dispatch specialized analyzers
  if (langId === 'markdown') {
    analyzeMarkdown(state, fullText, addScope, addBinding, links, headingsBySlug, footnotesByName)
    return {
      langId,
      path,
      scopes,
      bindings,
      links,
      colors,
      trivia,
      headingsBySlug,
      footnotesByName,
      htmlIdsByName,
      cssVarsByName
    }
  }

  if (langId === 'css' || langId === 'scss' || langId === 'less') {
    analyzeCss(state, fullText, trivia, addScope, addBinding, links, cssVarsByName)
    return {
      langId,
      path,
      scopes,
      bindings,
      links,
      colors,
      trivia,
      headingsBySlug,
      footnotesByName,
      htmlIdsByName,
      cssVarsByName
    }
  }

  if (langId === 'html' || langId === 'xml' || langId === 'svg') {
    analyzeMarkup(state, fullText, addScope, addBinding, links, htmlIdsByName)
    return {
      langId,
      path,
      scopes,
      bindings,
      links,
      colors,
      trivia,
      headingsBySlug,
      footnotesByName,
      htmlIdsByName,
      cssVarsByName
    }
  }

  if (
    langId === 'json' ||
    langId === 'jsonc' ||
    langId === 'yaml' ||
    langId === 'toml' ||
    langId === 'ini' ||
    langId === 'dotenv'
  ) {
    analyzeConfig(state, fullText, langId, trivia, addScope, addBinding)
    return {
      langId,
      path,
      scopes,
      bindings,
      links,
      colors,
      trivia,
      headingsBySlug,
      footnotesByName,
      htmlIdsByName,
      cssVarsByName
    }
  }

  if (langId === 'csv' || langId === 'tsv' || langId === 'psv' || langId === 'ssv') {
    const delim = langId === 'tsv' ? '\t' : langId === 'psv' ? '|' : langId === 'ssv' ? ';' : ','
    analyzeDelimited(state, fullText, delim, addBinding)
    return {
      langId,
      path,
      scopes,
      bindings,
      links,
      colors,
      trivia,
      headingsBySlug,
      footnotesByName,
      htmlIdsByName,
      cssVarsByName
    }
  }

  if (langId === 'python') {
    analyzePython(state, fullText, trivia, scopes, addScope, addBinding, links)
    resolveLexicalReferences(state, fullText, langId, trivia, scopes, bindings)
    return {
      langId,
      path,
      scopes,
      bindings,
      links,
      colors,
      trivia,
      headingsBySlug,
      footnotesByName,
      htmlIdsByName,
      cssVarsByName
    }
  }

  // Universal Brace / Code Analyzer (JS/TS/JSX/TSX, Rust, Go, C/C++, Java, C#, PHP, Shell, SQL, etc.)
  analyzeCodeUniversal(state, fullText, langId, path, trivia, scopes, addScope, addBinding, links)
  resolveLexicalReferences(state, fullText, langId, trivia, scopes, bindings)

  return {
    langId,
    path,
    scopes,
    bindings,
    links,
    colors,
    trivia,
    headingsBySlug,
    footnotesByName,
    htmlIdsByName,
    cssVarsByName
  }
}

// ── Markdown Analyzer ────────────────────────────────────────────────────────

function analyzeMarkdown(
  state: EditorState,
  _fullText: string,
  addScope: (
    parentId: number,
    name: string,
    kind: ScopeKind,
    from: number,
    to: number,
    headerLine: number,
    headerText: string
  ) => ScopeNode,
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding,
  links: DocumentLinkSpan[],
  headingsBySlug: Map<string, SymbolBinding>,
  footnotesByName: Map<string, SymbolBinding>
): void {
  const doc = state.doc
  let inFence: string | null = null
  const headingStack: Array<{ level: number; scope: ScopeNode }> = []
  const slugCounts = new Map<string, number>()

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text
    const trimmed = text.trim()

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!inFence) inFence = marker
      else if (inFence === marker) inFence = null
      continue
    }
    if (inFence) continue

    // ATX Heading `# Title`
    const hMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(text)
    if (hMatch) {
      const level = hMatch[1].length
      const title = hMatch[2].trim()
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        const closed = headingStack.pop()!
        closed.scope.to = Math.max(closed.scope.from, lineObj.from - 1)
      }
      const parentId = headingStack.length > 0 ? headingStack[headingStack.length - 1].scope.id : 0
      const scope = addScope(parentId, title, 'section', lineObj.from, doc.length, ln, text)
      headingStack.push({ level, scope })

      const baseSlug = slugifyHeading(title)
      const prevCount = slugCounts.get(baseSlug) ?? 0
      slugCounts.set(baseSlug, prevCount + 1)
      const slug = prevCount === 0 ? baseSlug : `${baseSlug}-${prevCount}`

      const titleOffset = text.indexOf(title, hMatch[1].length)
      const declFrom = lineObj.from + Math.max(0, titleOffset)
      const b = addBinding({
        name: title,
        kind: 'heading',
        declFrom,
        declTo: declFrom + title.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: parentId,
        bodyScopeId: scope.id,
        mutable: false,
        typeAnnotation: `H${level} Heading`,
        inferredType: false,
        valuePreview: `#${slug}`,
        signature: text.trim(),
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: true
      })
      if (baseSlug && !headingsBySlug.has(baseSlug)) headingsBySlug.set(baseSlug, b)
      if (slug) headingsBySlug.set(slug, b)
      continue
    }

    // Footnote definition `[^id]: content`
    const fnDef = /^\s*(\[\^([^\]]+)\]):\s*(.*)$/.exec(text)
    if (fnDef) {
      const rawTag = fnDef[1]
      const idx = text.indexOf(rawTag)
      const b = addBinding({
        name: rawTag,
        kind: 'property',
        declFrom: lineObj.from + idx,
        declTo: lineObj.from + idx + rawTag.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: 0,
        mutable: false,
        typeAnnotation: 'Footnote',
        inferredType: false,
        valuePreview: fnDef[3].trim().slice(0, 60) || null,
        signature: text.trim(),
        parameters: [],
        docComment: fnDef[3].trim() || null,
        parsedDoc: null,
        deprecated: false,
        exported: false
      })
      footnotesByName.set(fnDef[2].toLowerCase(), b)
      continue
    }
  }

  // Second pass: links `[label](target)` and footnote references `[^id]`
  inFence = null
  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text
    const trimmed = text.trim()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!inFence) inFence = marker
      else if (inFence === marker) inFence = null
      continue
    }
    if (inFence) continue

    const linkRe = /!?\[([^\]]*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/g
    let lm: RegExpExecArray | null
    while ((lm = linkRe.exec(text)) !== null) {
      const label = lm[1]
      const target = lm[2].trim()
      const parenIdx = lm[0].indexOf('](') + 2
      const targetFrom = lineObj.from + lm.index + parenIdx
      const targetTo = targetFrom + lm[2].length
      links.push({
        from: targetFrom,
        to: Math.max(targetFrom, targetTo),
        target,
        kind: target.startsWith('#') ? 'anchor' : 'markdown-link',
        label
      })
      if (target.startsWith('#') && target.length > 1) {
        const slug = decodeURIComponent(target.slice(1)).toLowerCase()
        const hb = headingsBySlug.get(slug)
        if (hb) {
          hb.references.push({
            from: targetFrom,
            to: targetTo,
            line: ln,
            kind: 'read'
          })
        }
      }
    }

    const fnRefRe = /\[\^([^\]]+)\](?!:)/g
    let fm: RegExpExecArray | null
    while ((fm = fnRefRe.exec(text)) !== null) {
      if (fm.index > 0 && text[fm.index - 1] === '\\') continue
      const def = footnotesByName.get(fm[1].toLowerCase())
      if (def) {
        def.references.push({
          from: lineObj.from + fm.index,
          to: lineObj.from + fm.index + fm[0].length,
          line: ln,
          kind: 'read'
        })
      }
    }
  }
}

// ── CSS / SCSS / Less Analyzer ───────────────────────────────────────────────

function analyzeCss(
  state: EditorState,
  fullText: string,
  trivia: TriviaScan,
  addScope: (
    parentId: number,
    name: string,
    kind: ScopeKind,
    from: number,
    to: number,
    headerLine: number,
    headerText: string
  ) => ScopeNode,
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding,
  links: DocumentLinkSpan[],
  cssVarsByName: Map<string, SymbolBinding>
): void {
  const doc = state.doc
  const len = Math.min(fullText.length, MAX_DEEP_ANALYZE_CHARS)

  // `@import "..."`
  const importRe = /@import\s+(?:url\(\s*)?(["'])([^"']+)\1/g
  let im: RegExpExecArray | null
  while ((im = importRe.exec(fullText)) !== null) {
    if (im.index >= len) break
    const qIdx = im[0].indexOf(im[1]) + 1
    links.push({
      from: im.index + qIdx,
      to: im.index + qIdx + im[2].length,
      target: im[2],
      kind: 'import'
    })
  }

  // Rule blocks via `trivia.bracePairs`
  const sortedOpens = [...trivia.bracePairs.entries()].sort((a, b) => a[0] - b[0])
  const scopeStack: ScopeNode[] = []

  for (const [openPos, closePos] of sortedOpens) {
    while (scopeStack.length > 0 && openPos > scopeStack[scopeStack.length - 1].to) {
      scopeStack.pop()
    }
    const lineObj = doc.lineAt(openPos)
    // Find selector text before `{`
    let selStart = openPos - 1
    while (selStart > 0 && !';{}'.includes(fullText[selStart])) selStart--
    if (';{}'.includes(fullText[selStart])) selStart++
    const rawSel = fullText
      .slice(selStart, openPos)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (!rawSel) continue

    const parentId = scopeStack.length > 0 ? scopeStack[scopeStack.length - 1].id : 0
    const headerLine = doc.lineAt(Math.min(doc.length, selStart + (fullText.slice(selStart).search(/\S/) || 0))).number
    const ruleScope = addScope(
      parentId,
      rawSel,
      rawSel.startsWith('@') ? 'section' : 'rule',
      selStart,
      closePos + 1,
      headerLine,
      `${rawSel} {`
    )
    scopeStack.push(ruleScope)

    const selOffset = fullText.indexOf(rawSel.split(' ')[0], selStart)
    const declFrom = selOffset >= 0 ? selOffset : lineObj.from
    addBinding({
      name: rawSel,
      kind: 'selector',
      declFrom,
      declTo: Math.min(openPos, declFrom + rawSel.length),
      statementFrom: selStart,
      statementTo: closePos + 1,
      scopeId: parentId,
      bodyScopeId: ruleScope.id,
      mutable: false,
      typeAnnotation: rawSel.startsWith('@') ? 'At-Rule' : 'CSS Selector',
      inferredType: false,
      valuePreview: null,
      signature: `${rawSel} { … }`,
      parameters: [],
      docComment: null,
      parsedDoc: null,
      deprecated: false,
      exported: true
    })
  }

  // Custom properties `--foo: value;`
  const propDefRe = /(^|[{;\s])(--[A-Za-z0-9_-]+)\s*:\s*([^;}\n]+)/g
  let pm: RegExpExecArray | null
  while ((pm = propDefRe.exec(fullText)) !== null) {
    const varFrom = pm.index + pm[1].length
    if (varFrom >= len || isMaskedOffset(trivia.maskedIntervals, varFrom)) continue
    const varName = pm[2]
    const val = pm[3].replace(/\/\*[\s\S]*?\*\//g, '').trim()
    const lineObj = doc.lineAt(varFrom)
    const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)

    if (!cssVarsByName.has(varName)) {
      const b = addBinding({
        name: varName,
        kind: 'css-var',
        declFrom: varFrom,
        declTo: varFrom + varName.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: 0,
        mutable: true,
        typeAnnotation: 'CSS Custom Property',
        inferredType: false,
        valuePreview: val || null,
        signature: `${varName}: ${val};`,
        parameters: [],
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: docInfo.deprecated,
        exported: true
      })
      cssVarsByName.set(varName, b)
    }
  }

  // Custom property references `var(--foo)`
  const varRefRe = /\bvar\(\s*(--[A-Za-z0-9_-]+)/g
  let vm: RegExpExecArray | null
  while ((vm = varRefRe.exec(fullText)) !== null) {
    const refFrom = vm.index + vm[0].indexOf(vm[1])
    if (refFrom >= len || isMaskedOffset(trivia.maskedIntervals, refFrom)) continue
    const target = cssVarsByName.get(vm[1])
    if (target) {
      target.references.push({
        from: refFrom,
        to: refFrom + vm[1].length,
        line: doc.lineAt(refFrom).number,
        kind: 'read'
      })
    }
  }
}

// ── HTML / XML / SVG Analyzer ────────────────────────────────────────────────

function analyzeMarkup(
  state: EditorState,
  fullText: string,
  addScope: (
    parentId: number,
    name: string,
    kind: ScopeKind,
    from: number,
    to: number,
    headerLine: number,
    headerText: string
  ) => ScopeNode,
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding,
  links: DocumentLinkSpan[],
  htmlIdsByName: Map<string, SymbolBinding>
): void {
  const doc = state.doc
  const len = Math.min(fullText.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = fullText.slice(0, len)

  // Extract `<tag ... id="foo" ...>` definitions
  const tagIdRe = /<([A-Za-z][\w:-]*)\b([^>]*?)>/g
  let tm: RegExpExecArray | null
  while ((tm = tagIdRe.exec(slice)) !== null) {
    const tagName = tm[1]
    const attrs = tm[2]
    const attrBase = tm.index + 1 + tagName.length

    if (tagName === 'defs' || tagName === 'g' || tagName === 'svg' || tagName === 'section' || tagName === 'main') {
      const ln = doc.lineAt(tm.index).number
      addScope(0, `<${tagName}>`, 'section', tm.index, Math.min(doc.length, tm.index + tm[0].length), ln, tm[0].split('\n')[0])
    }

    const idMatch = /\bid\s*=\s*(["'])([^"']+)\1/.exec(attrs)
    if (idMatch) {
      const idVal = idMatch[2]
      const valStartInAttr = idMatch.index + idMatch[0].indexOf(idMatch[1]) + 1
      const declFrom = attrBase + valStartInAttr
      const declTo = declFrom + idVal.length
      const b = addBinding({
        name: idVal,
        kind: 'html-id',
        declFrom,
        declTo,
        statementFrom: tm.index,
        statementTo: tm.index + tm[0].length,
        scopeId: 0,
        mutable: false,
        typeAnnotation: `<${tagName}>#id`,
        inferredType: false,
        valuePreview: `#${idVal}`,
        signature: tm[0].replace(/\s+/g, ' ').slice(0, 120),
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: true
      })
      if (!htmlIdsByName.has(idVal)) {
        htmlIdsByName.set(idVal, b)
      }
    }
  }

  // Extract `url(#id)`, `href="#id"`, `xlink:href="#id"`, `src="..."`
  const urlRefRe = /\burl\(\s*["']?#([A-Za-z0-9_.:-]+)["']?\s*\)/g
  let um: RegExpExecArray | null
  while ((um = urlRefRe.exec(slice)) !== null) {
    const idName = um[1]
    const hashIdx = um[0].indexOf('#')
    const refFrom = um.index + hashIdx + 1
    const refTo = refFrom + idName.length
    links.push({
      from: um.index + hashIdx,
      to: refTo,
      target: `#${idName}`,
      kind: 'url-ref'
    })
    const b = htmlIdsByName.get(idName)
    if (b) {
      b.references.push({
        from: refFrom,
        to: refTo,
        line: doc.lineAt(refFrom).number,
        kind: 'read'
      })
    }
  }

  const hrefRe = /\b(?:xlink:href|href|src|for|aria-labelledby)\s*=\s*(["'])([^"']+)\1/g
  let hm: RegExpExecArray | null
  while ((hm = hrefRe.exec(slice)) !== null) {
    const val = hm[2].trim()
    if (!val) continue
    const qIdx = hm[0].indexOf(hm[1]) + 1
    const valFrom = hm.index + qIdx
    const valTo = valFrom + hm[2].length
    if (val.startsWith('#') && val.length > 1) {
      const idName = val.slice(1)
      links.push({ from: valFrom, to: valTo, target: val, kind: 'url-ref' })
      const b = htmlIdsByName.get(idName)
      if (b) {
        b.references.push({
          from: valFrom + 1,
          to: valTo,
          line: doc.lineAt(valFrom).number,
          kind: 'read'
        })
      }
    } else if (!hm[0].startsWith('for') && !hm[0].startsWith('aria-')) {
      links.push({ from: valFrom, to: valTo, target: val, kind: 'asset' })
    } else {
      const b = htmlIdsByName.get(val)
      if (b) {
        b.references.push({
          from: valFrom,
          to: valTo,
          line: doc.lineAt(valFrom).number,
          kind: 'read'
        })
      }
    }
  }
}

// ── JSON / YAML / TOML / INI / Dotenv Config Analyzer ────────────────────────

function analyzeConfig(
  state: EditorState,
  fullText: string,
  langId: string,
  trivia: TriviaScan,
  addScope: (
    parentId: number,
    name: string,
    kind: ScopeKind,
    from: number,
    to: number,
    headerLine: number,
    headerText: string
  ) => ScopeNode,
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding
): void {
  const doc = state.doc
  if (langId === 'json' || langId === 'jsonc') {
    const len = Math.min(fullText.length, MAX_DEEP_ANALYZE_CHARS)
    const objStack: number[] = [0]
    for (let i = 0; i < len; i++) {
      const c = fullText[i]
      if (c === '/' && (fullText[i + 1] === '/' || fullText[i + 1] === '*')) {
        if (fullText[i + 1] === '/') {
          const nl = fullText.indexOf('\n', i + 2)
          i = nl === -1 ? len : nl
        } else {
          const end = fullText.indexOf('*/', i + 2)
          i = end === -1 ? len : end + 1
        }
        continue
      }
      if (c === '"') {
        const start = i
        i++
        while (i < len) {
          if (fullText[i] === '\\') {
            i += 2
            continue
          }
          if (fullText[i] === '"') break
          i++
        }
        const keyEnd = i + 1
        let j = keyEnd
        while (j < len && (fullText[j] === ' ' || fullText[j] === '\t')) j++
        if (fullText[j] === ':') {
          const keyName = fullText.slice(start + 1, i)
          let vStart = j + 1
          while (vStart < len && /\s/.test(fullText[vStart])) vStart++
          const lineObj = doc.lineAt(start)
          const parentScopeId = objStack[objStack.length - 1] ?? 0

          let valType = 'unknown'
          let valPreview: string | null = null
          let bodyScopeId: number | undefined

          if (fullText[vStart] === '{') {
            valType = 'Object'
            const closeBrace = trivia.bracePairs.get(vStart) ?? lineObj.to
            const sc = addScope(
              parentScopeId,
              keyName,
              'section',
              start,
              closeBrace + 1,
              lineObj.number,
              lineObj.text.trim()
            )
            bodyScopeId = sc.id
            valPreview = '{ … }'
          } else if (fullText[vStart] === '[') {
            valType = 'Array'
            valPreview = '[ … ]'
          } else {
            const lineRest = fullText.slice(vStart, lineObj.to).replace(/,\s*$/, '').trim()
            const inferred = inferInitializerTypeAndValue(lineRest, 'json')
            valType = inferred.type ?? 'value'
            valPreview = inferred.valuePreview
          }

          addBinding({
            name: keyName,
            kind: 'config-key',
            declFrom: start + 1,
            declTo: Math.max(start + 1, i),
            statementFrom: lineObj.from,
            statementTo: lineObj.to,
            scopeId: parentScopeId,
            bodyScopeId,
            mutable: true,
            typeAnnotation: valType,
            inferredType: true,
            valuePreview: valPreview,
            signature: lineObj.text.trim(),
            parameters: [],
            docComment: null,
            parsedDoc: null,
            deprecated: false,
            exported: false
          })

          if (bodyScopeId !== undefined) {
            objStack.push(bodyScopeId)
            i = vStart // Advance past `{` so loop continues inside object
          }
        }
        continue
      }
      if (c === '}' && objStack.length > 1) {
        objStack.pop()
      }
    }
    return
  }

  // TOML / INI / Dotenv / YAML line-oriented config keys
  let currentSectionScope = 0
  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    const text = lineObj.text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue

    if ((langId === 'toml' || langId === 'ini') && trimmed.startsWith('[')) {
      const m = /^\[\[?([^\]]+)\]\]?/.exec(trimmed)
      if (m) {
        const sec = addScope(0, m[1].trim(), 'section', lineObj.from, doc.length, ln, trimmed)
        currentSectionScope = sec.id
      }
      continue
    }

    if (langId === 'yaml') {
      const ym = /^(\s*)(?:-\s+)?("[^"]+"|'[^']+'|[A-Za-z0-9_./@-]+)\s*:(?:\s*(.*))?$/.exec(text)
      if (ym) {
        const rawKey = ym[2].replace(/^["']|["']$/g, '')
        const keyIdx = text.indexOf(rawKey)
        const rhs = (ym[3] ?? '').replace(/\s+#.*$/, '').trim()
        const inf = rhs ? inferInitializerTypeAndValue(rhs, 'yaml') : { type: 'section', valuePreview: null }
        addBinding({
          name: rawKey,
          kind: 'config-key',
          declFrom: lineObj.from + Math.max(0, keyIdx),
          declTo: lineObj.from + Math.max(0, keyIdx) + rawKey.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: 0,
          mutable: true,
          typeAnnotation: inf.type ?? 'string',
          inferredType: true,
          valuePreview: inf.valuePreview ?? (rhs || null),
          signature: trimmed,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: false
        })
      }
      continue
    }

    const eqIdx = text.indexOf('=')
    if (eqIdx > 0) {
      const rawKey = text.slice(0, eqIdx).replace(/^\s*export\s+/, '').trim()
      if (!rawKey) continue
      const keyPos = text.indexOf(rawKey)
      const rhs = text.slice(eqIdx + 1).replace(/\s+#.*$/, '').trim()
      const inf = inferInitializerTypeAndValue(rhs, langId)
      addBinding({
        name: rawKey,
        kind: 'config-key',
        declFrom: lineObj.from + Math.max(0, keyPos),
        declTo: lineObj.from + Math.max(0, keyPos) + rawKey.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: currentSectionScope,
        mutable: true,
        typeAnnotation: inf.type ?? 'string',
        inferredType: true,
        valuePreview: inf.valuePreview ?? (rhs || null),
        signature: trimmed,
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: false
      })
    }
  }
}

// ── CSV / TSV Delimited Analyzer ─────────────────────────────────────────────

export function splitDelimitedRow(
  lineText: string,
  delimiter: ',' | '\t' | '|' | ';'
): Array<{ value: string; startCol: number; endCol: number }> {
  const cells: Array<{ value: string; startCol: number; endCol: number }> = []
  let i = 0
  const len = lineText.length

  while (i <= len) {
    const startCol = i
    if (i === len) {
      if (len > 0 && lineText[len - 1] === delimiter) {
        cells.push({ value: '', startCol: i, endCol: i })
      }
      break
    }
    if (lineText[i] === '"') {
      i++
      let val = ''
      while (i < len) {
        if (lineText[i] === '"') {
          if (lineText[i + 1] === '"') {
            val += '"'
            i += 2
            continue
          }
          i++
          break
        }
        val += lineText[i]
        i++
      }
      const endCol = i
      while (i < len && lineText[i] !== delimiter) i++
      cells.push({ value: val, startCol, endCol })
      if (i < len && lineText[i] === delimiter) {
        i++
        if (i === len) {
          cells.push({ value: '', startCol: i, endCol: i })
          break
        }
      }
    } else {
      const next = lineText.indexOf(delimiter, i)
      if (next === -1) {
        cells.push({ value: lineText.slice(i), startCol, endCol: len })
        break
      }
      cells.push({ value: lineText.slice(i, next), startCol, endCol: next })
      i = next + 1
      if (i === len) {
        cells.push({ value: '', startCol: i, endCol: i })
        break
      }
    }
  }
  return cells
}

export function columnIndexToLetters(idx: number): string {
  let n = idx + 1
  let s = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    s = String.fromCharCode(65 + rem) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

function analyzeDelimited(
  state: EditorState,
  _fullText: string,
  delimiter: ',' | '\t' | '|' | ';',
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding
): void {
  const doc = state.doc
  if (doc.lines === 0) return
  let headerLineNum = 1
  while (headerLineNum <= doc.lines && !doc.line(headerLineNum).text.trim()) headerLineNum++
  if (headerLineNum > doc.lines) return

  const headerLine = doc.line(headerLineNum)
  const headers = splitDelimitedRow(headerLine.text, delimiter)
  const sampleMax = Math.min(doc.lines, headerLineNum + 80)

  const colSamples: string[][] = headers.map(() => [])
  for (let ln = headerLineNum + 1; ln <= sampleMax; ln++) {
    const rowText = doc.line(ln).text
    if (!rowText.trim()) continue
    const cells = splitDelimitedRow(rowText, delimiter)
    for (let c = 0; c < headers.length; c++) {
      const v = cells[c]?.value?.trim()
      if (v) colSamples[c].push(v)
    }
  }

  for (let c = 0; c < headers.length; c++) {
    const h = headers[c]
    const samples = colSamples[c]
    let inferred = 'string'
    if (samples.length > 0) {
      if (samples.every((v) => /^-?\d+(?:\.\d+)?$/.test(v))) inferred = 'number'
      else if (samples.every((v) => /^(?:true|false|yes|no)$/i.test(v))) inferred = 'boolean'
    }
    const letter = columnIndexToLetters(c)
    const name = h.value.trim() || `Column ${letter}`
    addBinding({
      name,
      kind: 'column',
      declFrom: headerLine.from + h.startCol,
      declTo: headerLine.from + Math.max(h.startCol + 1, h.endCol),
      statementFrom: headerLine.from + h.startCol,
      statementTo: headerLine.from + h.endCol,
      scopeId: 0,
      mutable: true,
      typeAnnotation: `${inferred} · Col ${letter} (#${c + 1})`,
      inferredType: true,
      valuePreview: samples.length > 0 ? samples.slice(0, 3).join(', ') : '(empty column)',
      signature: `Column ${letter} (#${c + 1}): ${name}`,
      parameters: [],
      docComment: null,
      parsedDoc: null,
      deprecated: false,
      exported: true
    })
  }
}

export function resolveCsvCellAt(
  state: EditorState,
  pos: number,
  delimiter: ',' | '\t' | '|' | ';'
): CsvHoverContext | null {
  const doc = state.doc
  if (doc.length === 0) return null
  const safePos = Math.max(0, Math.min(pos, doc.length))
  const lineObj = doc.lineAt(safePos)
  if (!lineObj.text.trim()) return null

  const headerLine = doc.line(1)
  const headers = splitDelimitedRow(headerLine.text, delimiter)
  const cells = splitDelimitedRow(lineObj.text, delimiter)
  const rel = safePos - lineObj.from

  let colIdx = 0
  for (let i = 0; i < cells.length; i++) {
    if (rel >= cells[i].startCol && rel <= cells[i].endCol) {
      colIdx = i
      break
    }
  }
  const cell = cells[colIdx]
  if (!cell) return null

  const samples: string[] = []
  const maxScan = Math.min(doc.lines, 80)
  for (let ln = 2; ln <= maxScan; ln++) {
    const t = doc.line(ln).text
    if (!t.trim()) continue
    const rCells = splitDelimitedRow(t, delimiter)
    const v = rCells[colIdx]?.value?.trim()
    if (v) samples.push(v)
  }
  let inferredType = 'string'
  if (samples.length > 0) {
    if (samples.every((v) => /^-?\d+(?:\.\d+)?$/.test(v))) inferredType = 'number'
    else if (samples.every((v) => /^(?:true|false)$/i.test(v))) inferredType = 'boolean'
  }

  const colLetter = columnIndexToLetters(colIdx)
  const headerName = headers[colIdx]?.value?.trim() || `Column ${colLetter}`

  return {
    row: lineObj.number,
    col: colIdx + 1,
    colLetter,
    headerName,
    cellValue: cell.value,
    inferredType,
    totalColumns: headers.length,
    nonEmptySamples: samples.length,
    from: lineObj.from + cell.startCol,
    to: lineObj.from + Math.max(cell.startCol + 1, cell.endCol)
  }
}

// ── Python Indentation-Scoped Analyzer ───────────────────────────────────────

function extractPythonBodyDocstring(
  state: EditorState,
  startLine: number,
  endLine: number
): { docComment: string | null; parsedDoc: ParsedDocComment | null } {
  for (let ln = startLine; ln <= Math.min(endLine, startLine + 4); ln++) {
    const lineObj = state.doc.line(ln)
    const trimmed = lineObj.text.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const q = trimmed.startsWith('"""') ? '"""' : trimmed.startsWith("'''") ? "'''" : null
    if (!q) return { docComment: null, parsedDoc: null }

    if (trimmed.length >= 6 && trimmed.endsWith(q)) {
      const parsed = parseDocCommentText(trimmed)
      return { docComment: parsed.summary || trimmed.slice(3, -3).trim(), parsedDoc: parsed }
    }
    const lines = [lineObj.text]
    for (let k = ln + 1; k <= Math.min(endLine, ln + 40); k++) {
      const nextText = state.doc.line(k).text
      lines.push(nextText)
      if (nextText.includes(q)) break
    }
    const raw = lines.join('\n')
    const parsed = parseDocCommentText(raw)
    return { docComment: parsed.summary || raw, parsedDoc: parsed }
  }
  return { docComment: null, parsedDoc: null }
}

function analyzePython(
  state: EditorState,
  fullText: string,
  trivia: TriviaScan,
  scopes: ScopeNode[],
  addScope: (
    parentId: number,
    name: string,
    kind: ScopeKind,
    from: number,
    to: number,
    headerLine: number,
    headerText: string
  ) => ScopeNode,
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding,
  links: DocumentLinkSpan[]
): void {
  const doc = state.doc
  const indentStack: Array<{ indent: number; scope: ScopeNode }> = []
  const declaredByScope = new Map<number, Set<string>>()
  declaredByScope.set(0, new Set())

  const indentOf = (s: string): number => {
    let cols = 0
    for (const ch of s) {
      if (ch === ' ') cols++
      else if (ch === '\t') cols += 4
      else break
    }
    return cols
  }

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= MAX_DEEP_ANALYZE_CHARS) break
    const text = lineObj.text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (isMaskedOffset(trivia.maskedIntervals, lineObj.from + (text.length - text.trimStart().length))) {
      continue
    }

    const indent = indentOf(text)
    while (indentStack.length > 0 && indent <= indentStack[indentStack.length - 1].indent) {
      const closed = indentStack.pop()!
      closed.scope.to = Math.max(closed.scope.from, lineObj.from - 1)
    }
    const currentScope = indentStack.length > 0 ? indentStack[indentStack.length - 1].scope : scopes[0]

    // `from pkg.mod import a, b as c`
    const fromImp = /^from\s+([A-Za-z0-9_.]+)\s+import\s+\(?([^)#]+)\)?/.exec(trimmed)
    if (fromImp) {
      const modName = fromImp[1]
      const modIdx = text.indexOf(modName)
      links.push({
        from: lineObj.from + modIdx,
        to: lineObj.from + modIdx + modName.length,
        target: modName,
        kind: 'import'
      })
      for (const item of fromImp[2].split(',')) {
        const clean = item.trim()
        if (!clean || clean === '*') continue
        const parts = clean.split(/\s+as\s+/)
        const orig = parts[0].trim()
        const local = (parts[1] || parts[0]).trim()
        if (!/^[A-Za-z_]\w*$/.test(local)) continue
        const posInLine = text.lastIndexOf(local)
        addBinding({
          name: local,
          kind: 'import',
          declFrom: lineObj.from + Math.max(0, posInLine),
          declTo: lineObj.from + Math.max(0, posInLine) + local.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: currentScope.id,
          mutable: false,
          typeAnnotation: null,
          inferredType: false,
          valuePreview: null,
          signature: trimmed,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: false,
          importSource: modName,
          importedName: orig
        })
        declaredByScope.get(currentScope.id)?.add(local)
      }
      continue
    }

    // `import os, sys as s`
    const impMatch = /^import\s+([^#]+)/.exec(trimmed)
    if (impMatch) {
      for (const item of impMatch[1].split(',')) {
        const clean = item.trim()
        if (!clean) continue
        const parts = clean.split(/\s+as\s+/)
        const modName = parts[0].trim()
        const local = (parts[1] || modName.split('.')[0]).trim()
        const modIdx = text.indexOf(modName)
        if (modIdx >= 0) {
          links.push({
            from: lineObj.from + modIdx,
            to: lineObj.from + modIdx + modName.length,
            target: modName,
            kind: 'import'
          })
        }
        if (!/^[A-Za-z_]\w*$/.test(local)) continue
        const posInLine = text.indexOf(local, Math.max(0, modIdx))
        addBinding({
          name: local,
          kind: 'import',
          declFrom: lineObj.from + Math.max(0, posInLine),
          declTo: lineObj.from + Math.max(0, posInLine) + local.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: currentScope.id,
          mutable: false,
          typeAnnotation: 'module',
          inferredType: true,
          valuePreview: modName,
          signature: trimmed,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: false,
          importSource: modName
        })
        declaredByScope.get(currentScope.id)?.add(local)
      }
      continue
    }

    // `class Foo(Base):`
    const clsMatch = /^class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/.exec(trimmed)
    if (clsMatch) {
      const clsName = clsMatch[1]
      const nameIdx = text.indexOf(clsName)
      const sc = addScope(currentScope.id, clsName, 'class', lineObj.from, doc.length, ln, trimmed)
      declaredByScope.set(sc.id, new Set())
      indentStack.push({ indent, scope: sc })

      const preDoc = findPrecedingDocComment(state, trivia, ln)
      const bodyDoc = extractPythonBodyDocstring(state, ln + 1, doc.lines)
      const parsedDoc = bodyDoc.parsedDoc ?? preDoc.parsedDoc
      const docComment = bodyDoc.docComment ?? preDoc.docComment

      addBinding({
        name: clsName,
        kind: 'class',
        declFrom: lineObj.from + nameIdx,
        declTo: lineObj.from + nameIdx + clsName.length,
        statementFrom: lineObj.from,
        statementTo: sc.to,
        scopeId: currentScope.id,
        bodyScopeId: sc.id,
        mutable: false,
        typeAnnotation: clsMatch[2] ? `class(${clsMatch[2].trim()})` : 'class',
        inferredType: false,
        valuePreview: null,
        signature: trimmed.replace(/:$/, ''),
        parameters: [],
        docComment,
        parsedDoc,
        deprecated: parsedDoc?.deprecated ?? preDoc.deprecated,
        exported: !clsName.startsWith('_')
      })
      declaredByScope.get(currentScope.id)?.add(clsName)
      continue
    }

    // `def fn(a: int, b = 1) -> str:` (supports multi-line parameter lists!)
    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed)
    if (defMatch) {
      const fnName = defMatch[1]
      const nameIdx = text.indexOf(fnName)
      const openParenOffset = lineObj.from + text.indexOf('(', nameIdx)
      const closeParenOffset = trivia.bracePairs.get(openParenOffset) ?? lineObj.to
      const closeLineObj = doc.lineAt(Math.min(doc.length, closeParenOffset))
      const afterClose = fullText.slice(closeParenOffset + 1, closeLineObj.to)
      const retMatch = /^\s*->\s*([^:]+):/.exec(afterClose)
      const returnType = retMatch ? retMatch[1].trim() : null

      const sc = addScope(currentScope.id, fnName, currentScope.kind === 'class' ? 'method' : 'function', lineObj.from, doc.length, ln, fullText.slice(lineObj.from, closeLineObj.to).replace(/\s+/g, ' ').trim())
      declaredByScope.set(sc.id, new Set())
      indentStack.push({ indent, scope: sc })

      const preDoc = findPrecedingDocComment(state, trivia, ln)
      const bodyDoc = extractPythonBodyDocstring(state, closeLineObj.number + 1, doc.lines)
      const parsedDoc = bodyDoc.parsedDoc ?? preDoc.parsedDoc
      const docComment = bodyDoc.docComment ?? preDoc.docComment

      const rawParams = fullText.slice(openParenOffset + 1, closeParenOffset)
      const params = parseParameterList(rawParams, openParenOffset, 'python', parsedDoc)
      const sigHeader = fullText
        .slice(lineObj.from + (text.length - text.trimStart().length), closeLineObj.to)
        .replace(/\s+/g, ' ')
        .replace(/:$/, '')
        .trim()

      addBinding({
        name: fnName,
        kind: currentScope.kind === 'class' ? 'method' : 'function',
        declFrom: lineObj.from + nameIdx,
        declTo: lineObj.from + nameIdx + fnName.length,
        statementFrom: lineObj.from,
        statementTo: sc.to,
        scopeId: currentScope.id,
        bodyScopeId: sc.id,
        mutable: false,
        typeAnnotation: `(${params.filter((p) => !p.isReceiver).map((p) => (p.type ? `${p.name}: ${p.type}` : p.name)).join(', ')}) -> ${returnType ?? 'Any'}`,
        inferredType: !returnType,
        valuePreview: null,
        signature: sigHeader,
        parameters: params,
        returnType,
        docComment,
        parsedDoc,
        deprecated: parsedDoc?.deprecated ?? preDoc.deprecated,
        exported: currentScope.id === 0 && !fnName.startsWith('_')
      })
      declaredByScope.get(currentScope.id)?.add(fnName)

      for (const p of params) {
        if (p.from === undefined || p.to === undefined) continue
        addBinding({
          name: p.name,
          kind: 'parameter',
          declFrom: p.from,
          declTo: p.to,
          statementFrom: p.from,
          statementTo: p.to,
          scopeId: sc.id,
          mutable: true,
          typeAnnotation: p.type ?? null,
          inferredType: !p.type,
          valuePreview: p.defaultValue ?? null,
          signature: `${p.name}${p.type ? `: ${p.type}` : ''}${p.defaultValue ? ` = ${p.defaultValue}` : ''}`,
          parameters: [],
          docComment: p.doc ?? null,
          parsedDoc: null,
          deprecated: false,
          exported: false,
          isAmbient: p.isReceiver
        })
        declaredByScope.get(sc.id)?.add(p.name)
      }
      continue
    }

    // `for x in items:`
    const forMatch = /^(?:async\s+)?for\s+([A-Za-z_]\w*)\s+in\b/.exec(trimmed)
    if (forMatch) {
      const vName = forMatch[1]
      const scopeVars = declaredByScope.get(currentScope.id)
      if (scopeVars && !scopeVars.has(vName)) {
        const idx = text.indexOf(vName, text.indexOf('for') + 3)
        addBinding({
          name: vName,
          kind: 'variable',
          declFrom: lineObj.from + idx,
          declTo: lineObj.from + idx + vName.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: currentScope.id,
          mutable: true,
          typeAnnotation: null,
          inferredType: true,
          valuePreview: null,
          signature: trimmed,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: false
        })
        scopeVars.add(vName)
      }
      continue
    }

    // Variable / Constant assignment `name: Type = rhs` or `name = rhs`
    const assignMatch = /^([A-Za-z_]\w*)\s*(?::\s*([^=]+?))?\s*=\s*(?!=)(.+)$/.exec(trimmed)
    if (assignMatch) {
      const vName = assignMatch[1]
      const explicitType = assignMatch[2]?.trim() || null
      const rhs = assignMatch[3].replace(/\s+#.*$/, '').trim()
      const scopeVars = declaredByScope.get(currentScope.id)!
      if (!scopeVars.has(vName)) {
        scopeVars.add(vName)
        const idx = text.indexOf(vName)
        const inf = inferInitializerTypeAndValue(rhs, 'python')
        const isConst = /^[A-Z][A-Z0-9_]*$/.test(vName)
        const preDoc = findPrecedingDocComment(state, trivia, ln)
        addBinding({
          name: vName,
          kind: isConst ? 'constant' : currentScope.kind === 'class' ? 'property' : 'variable',
          declFrom: lineObj.from + idx,
          declTo: lineObj.from + idx + vName.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: currentScope.id,
          mutable: !isConst,
          typeAnnotation: explicitType ?? inf.type,
          inferredType: !explicitType && !!inf.type,
          valuePreview: inf.valuePreview,
          signature: trimmed,
          parameters: [],
          docComment: preDoc.docComment,
          parsedDoc: preDoc.parsedDoc,
          deprecated: preDoc.deprecated,
          exported: currentScope.id === 0 && !vName.startsWith('_')
        })
      }
    }
  }
}

// ── Universal Brace & Multi-Language Code Analyzer ───────────────────────────

function analyzeCodeUniversal(
  state: EditorState,
  fullText: string,
  langId: string,
  path: string,
  trivia: TriviaScan,
  scopes: ScopeNode[],
  addScope: (
    parentId: number,
    name: string,
    kind: ScopeKind,
    from: number,
    to: number,
    headerLine: number,
    headerText: string
  ) => ScopeNode,
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding,
  links: DocumentLinkSpan[]
): void {
  const doc = state.doc
  const len = Math.min(fullText.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = fullText.slice(0, len)
  const isAmbientFile = path.endsWith('.d.ts')
  const isJsTs =
    langId === 'javascript' ||
    langId === 'javascriptreact' ||
    langId === 'typescript' ||
    langId === 'typescriptreact'
  const isRust = langId === 'rust'
  const isGo = langId === 'go'
  const isShell = langId === 'shellscript' || langId === 'powershell'
  const isSql = langId === 'sql'

  // 1. Build lexical `{ ... }` block scope tree first so every offset maps to its exact enclosing scope!
  const sortedBraces = [...trivia.bracePairs.entries()]
    .filter(([open]) => fullText[open] === '{' && open < len)
    .sort((a, b) => a[0] - b[0])

  const braceToScope = new Map<number, ScopeNode>()
  const scopeStack: ScopeNode[] = [scopes[0]]

  for (const [openPos, closePos] of sortedBraces) {
    while (scopeStack.length > 1 && openPos >= scopeStack[scopeStack.length - 1].to) {
      scopeStack.pop()
    }
    const parent = scopeStack[scopeStack.length - 1]
    // Inspect header text right before `{` (stopping at `;`, `{`, `}`, or comment end `*/`, and isolating the last declaration line)
    const lookbackStart = Math.max(0, openPos - 260)
    const beforeRaw = fullText.slice(lookbackStart, openPos)
    const lastBoundary = Math.max(
      beforeRaw.lastIndexOf(';'),
      beforeRaw.lastIndexOf('{'),
      beforeRaw.lastIndexOf('}'),
      beforeRaw.lastIndexOf('*/') >= 0 ? beforeRaw.lastIndexOf('*/') + 1 : -1
    )
    const rawSegment = beforeRaw.slice(lastBoundary + 1)
    // Trim leading unrelated statements separated by newlines (keep only lines belonging to this block header)
    const segLines = rawSegment.split('\n')
    let keepFromLine = segLines.length - 1
    let parenBalance = 0
    for (let li = segLines.length - 1; li >= 0; li--) {
      const lnTxt = segLines[li].replace(/\/\/.*$/, '')
      for (let ci = lnTxt.length - 1; ci >= 0; ci--) {
        if (lnTxt[ci] === ')') parenBalance++
        else if (lnTxt[ci] === '(') parenBalance--
      }
      keepFromLine = li
      if (parenBalance <= 0 && lnTxt.trim().length > 0) break
    }
    const headerSlice = segLines.slice(keepFromLine).join('\n')
    const headerSliceOffsetInRaw = rawSegment.length - headerSlice.length
    const headerRaw = headerSlice
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\s+/g, ' ')
      .trim()

    let kind: ScopeKind = 'block'
    let name = 'block'
    let m: RegExpExecArray | null

    if ((m = /\b(?:class|record)\s+([A-Za-z_$][\w$]*)/.exec(headerRaw))) {
      kind = 'class'
      name = m[1]
    } else if ((m = /\bstruct\s+([A-Za-z_$][\w$]*)/.exec(headerRaw)) || (m = /\btype\s+([A-Za-z_]\w*)\s+struct\b/.exec(headerRaw))) {
      kind = 'struct'
      name = m[1]
    } else if (
      (m = /\b(?:interface|trait|protocol)\s+([A-Za-z_$][\w$]*)/.exec(headerRaw)) ||
      (m = /\btype\s+([A-Za-z_]\w*)\s+interface\b/.exec(headerRaw))
    ) {
      kind = 'interface'
      name = m[1]
    } else if ((m = /\bimpl(?:<[^>]*>)?\s+(.+)$/.exec(headerRaw))) {
      kind = 'impl'
      name = `impl ${m[1].trim()}`
    } else if ((m = /\b(?:namespace|mod|module)\s+([A-Za-z_$][\w$.:]*)/.exec(headerRaw))) {
      kind = 'namespace'
      name = m[1]
    } else if ((m = /\benum\s+(?:class\s+)?([A-Za-z_$][\w$]*)/.exec(headerRaw))) {
      kind = 'class'
      name = m[1]
    } else if ((m = /\b(?:function\s*\*?|fn|func|def)\s+(?:\([^)]+\)\s*)?([A-Za-z_$][\w$]*)/.exec(headerRaw))) {
      kind = parent.kind === 'class' || parent.kind === 'struct' || parent.kind === 'impl' ? 'method' : 'function'
      name = m[1]
    } else if (headerRaw.endsWith('=>')) {
      const assignFn = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?/.exec(headerRaw)
      kind = assignFn ? 'function' : 'arrow'
      name = assignFn ? assignFn[1] : 'arrow'
    } else if (
      (parent.kind === 'class' || parent.kind === 'impl') &&
      (m = /(?:^|\s)([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?$/.exec(headerRaw)) &&
      !RESERVED_WORDS.has(m[1])
    ) {
      kind = 'method'
      name = m[1]
    }

    // skip plain object literal `{ key: value }` unless it's a statement block or arrow body
    const prevNonWs = beforeRaw.trimEnd().slice(-1)
    if (
      kind === 'block' &&
      (prevNonWs === '=' || prevNonWs === ':' || prevNonWs === ',' || prevNonWs === '(' || prevNonWs === '[') &&
      !headerRaw.endsWith('=>') &&
      !/\b(?:if|else|for|while|switch|try|catch|finally|do|match|loop|unsafe)\b/.test(headerRaw)
    ) {
      continue
    }

    const headerStartPos = lookbackStart + lastBoundary + 1 + headerSliceOffsetInRaw
    const firstNonWsRel = fullText.slice(headerStartPos, openPos + 1).search(/\S/)
    const actualHeaderPos = firstNonWsRel >= 0 ? headerStartPos + firstNonWsRel : openPos
    const headerLine = doc.lineAt(Math.min(doc.length, actualHeaderPos)).number
    const headerLineText = doc.line(headerLine).text.trim()

    // Lexical body starts at `{` (`openPos`) so statements & the declaration name itself before `{` belong to `parent`!
    const sc = addScope(parent.id, name, kind, openPos, closePos + 1, headerLine, headerLineText)
    braceToScope.set(openPos, sc)
    scopeStack.push(sc)
  }

  const findScopeAt = (pos: number): ScopeNode => {
    let best = scopes[0]
    for (let i = 1; i < scopes.length; i++) {
      const s = scopes[i]
      if (pos >= s.from && pos < s.to && s.to - s.from <= best.to - best.from) {
        best = s
      }
    }
    return best
  }

  // 2. Imports & Links
  if (isJsTs) {
    const esImportRe =
      /(?:^|\n)\s*(import|export)\s+(?:(type)\s+)?(?:([\w$*,\s{}]+?)\s+from\s+)?(["'])([^"'\n]+)\4/g
    let im: RegExpExecArray | null
    while ((im = esImportRe.exec(slice)) !== null) {
      const stmtStart = im.index + (im[0].startsWith('\n') ? 1 : 0)
      if (isMaskedOffset(trivia.maskedIntervals, stmtStart + 2)) continue
      const kw = im[1]
      const clause = im[3]?.trim() ?? ''
      const spec = im[5]
      const specQuoteIdx = im[0].lastIndexOf(im[4] + spec + im[4])
      const specFrom = im.index + specQuoteIdx + 1
      links.push({ from: specFrom, to: specFrom + spec.length, target: spec, kind: 'import' })

      if (kw === 'import' && clause) {
        const lineEnd = doc.lineAt(Math.min(doc.length, im.index + im[0].length)).to
        const clauseOffsetInMatch = im[0].indexOf(clause)
        const clauseAbsStart = im.index + Math.max(0, clauseOffsetInMatch)

        // Default import, namespace `* as ns`, and named `{ a, b as c }`
        const braceStart = clause.indexOf('{')
        const braceEnd = clause.lastIndexOf('}')
        const outsidePart =
          braceStart >= 0
            ? (clause.slice(0, braceStart) + ' ' + clause.slice(braceEnd + 1)).trim()
            : clause

        for (const part of outsidePart.split(',')) {
          const p = part.trim()
          if (!p) continue
          const nsMatch = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(p)
          const localName = nsMatch ? nsMatch[1] : /^[A-Za-z_$][\w$]*$/.test(p) ? p : null
          if (!localName) continue
          const relIdx = clause.indexOf(localName)
          const declFrom = clauseAbsStart + Math.max(0, relIdx)
          addBinding({
            name: localName,
            kind: 'import',
            declFrom,
            declTo: declFrom + localName.length,
            statementFrom: doc.lineAt(stmtStart).from,
            statementTo: lineEnd,
            scopeId: 0,
            mutable: false,
            typeAnnotation: nsMatch ? `module "${spec}"` : null,
            inferredType: false,
            valuePreview: spec,
            signature: im[0].trim(),
            parameters: [],
            docComment: null,
            parsedDoc: null,
            deprecated: false,
            exported: false,
            importSource: spec,
            importedName: nsMatch ? '*' : 'default'
          })
        }

        if (braceStart >= 0 && braceEnd > braceStart) {
          const namedBody = clause.slice(braceStart + 1, braceEnd)
          const namedBase = clauseAbsStart + braceStart + 1
          let searchCursor = 0
          for (const rawSpec of namedBody.split(',')) {
            const clean = rawSpec.trim().replace(/^type\s+/, '')
            if (!clean) continue
            const asParts = clean.split(/\s+as\s+/)
            const imported = asParts[0].trim()
            const local = (asParts[1] || asParts[0]).trim()
            if (!/^[A-Za-z_$][\w$]*$/.test(local)) continue
            const relIdx = namedBody.indexOf(local, searchCursor)
            if (relIdx >= 0) searchCursor = relIdx + local.length
            const declFrom = namedBase + Math.max(0, relIdx)
            addBinding({
              name: local,
              kind: 'import',
              declFrom,
              declTo: declFrom + local.length,
              statementFrom: doc.lineAt(stmtStart).from,
              statementTo: lineEnd,
              scopeId: 0,
              mutable: false,
              typeAnnotation: null,
              inferredType: false,
              valuePreview: spec,
              signature: im[0].trim(),
              parameters: [],
              docComment: null,
              parsedDoc: null,
              deprecated: false,
              exported: false,
              importSource: spec,
              importedName: imported
            })
          }
        }
      }
    }

    // `require('...')` & dynamic `import('...')`
    const reqRe = /\b(?:require|import)\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g
    let rm: RegExpExecArray | null
    while ((rm = reqRe.exec(slice)) !== null) {
      if (isMaskedOffset(trivia.maskedIntervals, rm.index)) continue
      const qIdx = rm[0].indexOf(rm[1]) + 1
      links.push({
        from: rm.index + qIdx,
        to: rm.index + qIdx + rm[2].length,
        target: rm[2],
        kind: 'import'
      })
    }
  } else if (isRust) {
    const useRe = /(?:^|\n)\s*(pub\s+)?use\s+([^;]+);/g
    let um: RegExpExecArray | null
    while ((um = useRe.exec(slice)) !== null) {
      const stmtStart = um.index + (um[0].startsWith('\n') ? 1 : 0)
      if (isMaskedOffset(trivia.maskedIntervals, stmtStart + 2)) continue
      const isPub = !!um[1]
      const expr = um[2].trim()
      const exprBase = um.index + um[0].indexOf(expr)
      const braceOpen = expr.indexOf('{')
      const braceClose = expr.lastIndexOf('}')
      if (braceOpen >= 0 && braceClose > braceOpen) {
        const prefix = expr.slice(0, braceOpen).replace(/::\s*$/, '')
        const listStr = expr.slice(braceOpen + 1, braceClose)
        let cur = 0
        for (const item of listStr.split(',')) {
          const clean = item.trim()
          if (!clean || clean === 'self' || clean === '*') continue
          const parts = clean.split(/\s+as\s+/)
          const local = (parts[1] || parts[0].split('::').pop() || '').trim()
          if (!/^[A-Za-z_]\w*$/.test(local)) continue
          const rel = listStr.indexOf(local, cur)
          if (rel >= 0) cur = rel + local.length
          const declFrom = exprBase + braceOpen + 1 + Math.max(0, rel)
          addBinding({
            name: local,
            kind: 'import',
            declFrom,
            declTo: declFrom + local.length,
            statementFrom: doc.lineAt(stmtStart).from,
            statementTo: um.index + um[0].length,
            scopeId: 0,
            mutable: false,
            typeAnnotation: null,
            inferredType: false,
            valuePreview: prefix,
            signature: um[0].trim(),
            parameters: [],
            docComment: null,
            parsedDoc: null,
            deprecated: false,
            exported: isPub,
            importSource: prefix
          })
        }
      } else {
        const parts = expr.split(/\s+as\s+/)
        const local = (parts[1] || parts[0].split('::').pop() || '').trim()
        if (/^[A-Za-z_]\w*$/.test(local) && local !== '*') {
          const rel = expr.lastIndexOf(local)
          const declFrom = exprBase + Math.max(0, rel)
          addBinding({
            name: local,
            kind: 'import',
            declFrom,
            declTo: declFrom + local.length,
            statementFrom: doc.lineAt(stmtStart).from,
            statementTo: um.index + um[0].length,
            scopeId: 0,
            mutable: false,
            typeAnnotation: null,
            inferredType: false,
            valuePreview: parts[0].trim(),
            signature: um[0].trim(),
            parameters: [],
            docComment: null,
            parsedDoc: null,
            deprecated: false,
            exported: isPub,
            importSource: parts[0].trim()
          })
        }
      }
    }

    const modDeclRe = /(?:^|\n)\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*;/g
    let mm: RegExpExecArray | null
    while ((mm = modDeclRe.exec(slice)) !== null) {
      const nameIdx = mm[0].lastIndexOf(mm[1])
      links.push({
        from: mm.index + nameIdx,
        to: mm.index + nameIdx + mm[1].length,
        target: `./${mm[1]}.rs`,
        kind: 'import'
      })
    }
  } else if (langId === 'c' || langId === 'cpp') {
    const incRe = /(?:^|\n)\s*#\s*include\s*(["<])([^">\n]+)[">]/g
    let cm: RegExpExecArray | null
    while ((cm = incRe.exec(slice)) !== null) {
      const qIdx = cm[0].indexOf(cm[1]) + 1
      links.push({
        from: cm.index + qIdx,
        to: cm.index + qIdx + cm[2].length,
        target: cm[2],
        kind: 'import'
      })
    }
  } else if (isGo) {
    const goImpRe = /"([^"\n]+)"/g
    for (let ln = 1; ln <= Math.min(doc.lines, 80); ln++) {
      const lineObj = doc.line(ln)
      if (/^\s*import\b/.test(lineObj.text) || (ln > 1 && /^\s*"[^"]+"/.test(lineObj.text))) {
        goImpRe.lastIndex = 0
        let gm: RegExpExecArray | null
        while ((gm = goImpRe.exec(lineObj.text)) !== null) {
          links.push({
            from: lineObj.from + gm.index + 1,
            to: lineObj.from + gm.index + 1 + gm[1].length,
            target: gm[1],
            kind: 'import'
          })
        }
      }
    }
  }

  // 3. Classes, Structs, Interfaces, Types, Enums
  const typeDeclRe =
    /(?:^|[;\n{}])\s*((?:export\s+(?:default\s+)?|pub(?:\([^)]*\))?\s+|declare\s+|abstract\s+|final\s+|public\s+|private\s+|protected\s+|internal\s+|const\s+|unsafe\s+)*)(class|struct|interface|trait|enum|type)\s+([A-Za-z_$][\w$]*)/g
  let tdm: RegExpExecArray | null
  while ((tdm = typeDeclRe.exec(slice)) !== null) {
    const kwIdx = tdm.index + tdm[0].indexOf(tdm[2])
    if (isMaskedOffset(trivia.maskedIntervals, kwIdx)) continue
    const mods = tdm[1] || ''
    const kw = tdm[2]
    const name = tdm[3]
    const nameFrom = tdm.index + tdm[0].lastIndexOf(name)
    const nameTo = nameFrom + name.length
    const lineObj = doc.lineAt(nameFrom)
    const parentScope = findScopeAt(kwIdx > 0 ? kwIdx - 1 : 0)
    const exported = /\b(?:export|pub)\b/.test(mods) || (isGo && /^[A-Z]/.test(name))

    let kind: SymbolKind =
      kw === 'class'
        ? 'class'
        : kw === 'struct'
          ? 'struct'
          : kw === 'interface' || kw === 'trait'
            ? 'interface'
            : kw === 'enum'
              ? 'enum'
              : 'type'

    // Go `type Foo struct` / `type Bar interface`
    if (isGo && kw === 'type') {
      const restLine = lineObj.text.slice(nameTo - lineObj.from).trim()
      if (restLine.startsWith('struct')) kind = 'struct'
      else if (restLine.startsWith('interface')) kind = 'interface'
    }

    // Find matching brace body if any
    let stmtEnd = lineObj.to
    let bodyScopeId: number | undefined
    const nextBrace = fullText.indexOf('{', nameTo)
    const nextSemi = fullText.indexOf(';', nameTo)
    if (
      nextBrace !== -1 &&
      nextBrace - nameTo < 220 &&
      (kw !== 'type' || isGo || nextSemi === -1 || nextBrace < nextSemi)
    ) {
      const closeBrace = trivia.bracePairs.get(nextBrace)
      if (closeBrace !== undefined) stmtEnd = closeBrace + 1
      bodyScopeId = braceToScope.get(nextBrace)?.id
    } else if (nextSemi !== -1 && nextSemi - nameTo < 400) {
      stmtEnd = nextSemi + 1
    }

    const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
    addBinding({
      name,
      kind,
      declFrom: nameFrom,
      declTo: nameTo,
      statementFrom: lineObj.from,
      statementTo: stmtEnd,
      scopeId: parentScope.id,
      bodyScopeId,
      mutable: false,
      typeAnnotation: kind,
      inferredType: false,
      valuePreview: null,
      signature: lineObj.text.trim().replace(/\s*\{\s*$/, ''),
      parameters: [],
      docComment: docInfo.docComment,
      parsedDoc: docInfo.parsedDoc,
      deprecated: docInfo.deprecated,
      exported,
      isAmbient: isAmbientFile || /\bdeclare\b/.test(mods) || kind === 'interface' || kind === 'type'
    })
  }

  // 4. Named Functions (`function`, `fn`, `func`, `def`, SQL `CREATE FUNCTION/TABLE`, Shell `foo()`)
  if (isSql) {
    const sqlRe =
      /\bcreate\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(table|view|function|procedure|index|trigger)\s+(?:if\s+not\s+exists\s+)?([`"\[\]\w.]+)/gi
    let sm: RegExpExecArray | null
    while ((sm = sqlRe.exec(slice)) !== null) {
      if (isMaskedOffset(trivia.maskedIntervals, sm.index)) continue
      const objKind = sm[1].toLowerCase()
      const rawName = sm[2].replace(/[`"\[\]]/g, '')
      const nameFrom = sm.index + sm[0].lastIndexOf(sm[2])
      const lineObj = doc.lineAt(nameFrom)
      addBinding({
        name: rawName,
        kind: objKind === 'function' || objKind === 'procedure' ? 'function' : 'struct',
        declFrom: nameFrom,
        declTo: nameFrom + sm[2].length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: 0,
        mutable: false,
        typeAnnotation: objKind.toUpperCase(),
        inferredType: false,
        valuePreview: null,
        signature: lineObj.text.trim(),
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: true
      })
    }
    return
  }

  if (isShell) {
    for (let ln = 1; ln <= doc.lines; ln++) {
      const lineObj = doc.line(ln)
      if (lineObj.from >= len) break
      const text = lineObj.text
      const trimmed = text.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      let m: RegExpExecArray | null
      if ((m = /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)/.exec(trimmed)) || (m = /^function\s+([A-Za-z_][\w:-]*)/i.exec(trimmed))) {
        const idx = text.indexOf(m[1])
        const docInfo = findPrecedingDocComment(state, trivia, ln)
        addBinding({
          name: m[1],
          kind: 'function',
          declFrom: lineObj.from + idx,
          declTo: lineObj.from + idx + m[1].length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: 0,
          mutable: false,
          typeAnnotation: 'shell function',
          inferredType: false,
          valuePreview: null,
          signature: trimmed.replace(/\s*\{\s*$/, ''),
          parameters: [],
          docComment: docInfo.docComment,
          parsedDoc: docInfo.parsedDoc,
          deprecated: docInfo.deprecated,
          exported: true
        })
        continue
      }
      if ((m = /^(?:export\s+|local\s+|readonly\s+)?(\$?[A-Za-z_]\w*)\s*=\s*(.*)$/.exec(trimmed))) {
        const rawVar = m[1].replace(/^\$/, '')
        const idx = text.indexOf(m[1]) + (m[1].startsWith('$') ? 1 : 0)
        const inf = inferInitializerTypeAndValue(m[2], langId)
        addBinding({
          name: rawVar,
          kind: /\breadonly\b/.test(trimmed) ? 'constant' : 'variable',
          declFrom: lineObj.from + idx,
          declTo: lineObj.from + idx + rawVar.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: 0,
          mutable: !/\breadonly\b/.test(trimmed),
          typeAnnotation: inf.type ?? 'string',
          inferredType: true,
          valuePreview: inf.valuePreview,
          signature: trimmed,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: /\bexport\b/.test(trimmed)
        })
      }
    }
  }

  const fnDeclRe =
    /(?:^|[;\n{}()])\s*((?:export\s+(?:default\s+)?|pub(?:\([^)]*\))?\s+|declare\s+|async\s+|unsafe\s+|const\s+|extern\s+"[^"]+"\s+)*)(function\s*\*?|fn|func|def)\s+(?:\(([^)]*)\)\s*)?([A-Za-z_$][\w$]*)\s*(?:<([^{();=]*)>)?\s*\(/g
  let fm: RegExpExecArray | null
  while ((fm = fnDeclRe.exec(slice)) !== null) {
    const kwIdx = fm.index + fm[0].indexOf(fm[2])
    if (isMaskedOffset(trivia.maskedIntervals, kwIdx)) continue
    const mods = fm[1] || ''
    const fnName = fm[4]
    const openParenPos = fm.index + fm[0].length - 1
    const closeParenPos = trivia.bracePairs.get(openParenPos)
    if (closeParenPos === undefined) continue

    const nameFrom = fm.index + fm[0].lastIndexOf(fnName, fm[0].length - 2)
    const nameTo = nameFrom + fnName.length
    const lineObj = doc.lineAt(nameFrom)
    const parentScope = findScopeAt(kwIdx > 0 ? kwIdx - 1 : 0)

    // Extract return type & body `{`
    const afterParen = fullText.slice(closeParenPos + 1, Math.min(len, closeParenPos + 200))
    let returnType: string | null = null
    let bodyOpenBrace = -1
    let stmtEnd = closeParenPos + 1

    const braceRel = afterParen.indexOf('{')
    const semiRel = afterParen.indexOf(';')
    const hasBody = braceRel !== -1 && (semiRel === -1 || braceRel < semiRel)
    if (hasBody) {
      bodyOpenBrace = closeParenPos + 1 + braceRel
      const closeBrace = trivia.bracePairs.get(bodyOpenBrace)
      if (closeBrace !== undefined) stmtEnd = closeBrace + 1
      const retRaw = afterParen
        .slice(0, braceRel)
        .replace(/\bwhere\b[\s\S]*$/, '')
        .trim()
      if (retRaw.startsWith(':') || retRaw.startsWith('->')) {
        returnType = retRaw.replace(/^(?::|->)\s*/, '').trim() || null
      } else if (isGo && retRaw) {
        returnType = retRaw
      }
    } else if (semiRel !== -1) {
      stmtEnd = closeParenPos + 1 + semiRel + 1
      const retRaw = afterParen.slice(0, semiRel).trim()
      if (retRaw.startsWith(':') || retRaw.startsWith('->')) {
        returnType = retRaw.replace(/^(?::|->)\s*/, '').trim() || null
      }
    }

    const bodyScope = bodyOpenBrace >= 0 ? braceToScope.get(bodyOpenBrace) : undefined
    const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
    const rawParams = fullText.slice(openParenPos + 1, closeParenPos)
    const params = parseParameterList(rawParams, openParenPos, langId, docInfo.parsedDoc)
    const isMethod =
      parentScope.kind === 'class' ||
      parentScope.kind === 'struct' ||
      parentScope.kind === 'impl' ||
      parentScope.kind === 'interface' ||
      !!fm[3]
    const isAmbient =
      isAmbientFile || !hasBody || /\bdeclare\b/.test(mods) || parentScope.kind === 'interface'

    const sigEnd = bodyOpenBrace >= 0 ? bodyOpenBrace : Math.min(stmtEnd, closeParenPos + 80)
    const signature = fullText
      .slice(lineObj.from + (lineObj.text.length - lineObj.text.trimStart().length), sigEnd)
      .replace(/\s+/g, ' ')
      .trim()

    const exported = /\b(?:export|pub)\b/.test(mods) || (isGo && /^[A-Z]/.test(fnName))
    addBinding({
      name: fnName,
      kind: isMethod ? 'method' : 'function',
      declFrom: nameFrom,
      declTo: nameTo,
      statementFrom: lineObj.from,
      statementTo: stmtEnd,
      scopeId: parentScope.id,
      bodyScopeId: bodyScope?.id,
      mutable: false,
      typeAnnotation: `(${params.filter((p) => !p.isReceiver).map((p) => (p.type ? `${p.name}: ${p.type}` : p.name)).join(', ')}) => ${returnType ?? 'void'}`,
      inferredType: !returnType,
      valuePreview: null,
      signature,
      parameters: params,
      returnType,
      docComment: docInfo.docComment,
      parsedDoc: docInfo.parsedDoc,
      deprecated: docInfo.deprecated,
      exported,
      isAmbient
    })

    if (bodyScope && !isAmbient) {
      for (const p of params) {
        if (p.from === undefined || p.to === undefined) continue
        addBinding({
          name: p.name,
          kind: 'parameter',
          declFrom: p.from,
          declTo: p.to,
          statementFrom: p.from,
          statementTo: p.to,
          scopeId: bodyScope.id,
          mutable: p.mutable ?? true,
          typeAnnotation: p.type ?? null,
          inferredType: !p.type,
          valuePreview: p.defaultValue ?? null,
          signature: `${p.name}${p.type ? `: ${p.type}` : ''}${p.defaultValue ? ` = ${p.defaultValue}` : ''}`,
          parameters: [],
          docComment: p.doc ?? null,
          parsedDoc: null,
          deprecated: false,
          exported: false,
          isAmbient: p.isReceiver
        })
      }
    }
  }

  // 5. Class / Interface Methods (JS/TS/Java/C#/C++)
  for (const sc of scopes) {
    if (sc.kind !== 'class' && sc.kind !== 'interface') continue
    const classBody = fullText.slice(sc.from, Math.min(len, sc.to))
    const methodRe =
      /(?:^|\n)\s*((?:(?:public|private|protected|static|readonly|async|override|abstract|get|set|virtual)\s+)*)([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\s*\(/g
    let cm: RegExpExecArray | null
    while ((cm = methodRe.exec(classBody)) !== null) {
      const methodName = cm[2]
      if (RESERVED_WORDS.has(methodName) || methodName === 'function' || methodName === 'fn') continue
      const absOpenParen = sc.from + cm.index + cm[0].length - 1
      if (isMaskedOffset(trivia.maskedIntervals, absOpenParen)) continue
      // Only direct members of this class/interface scope!
      const encl = findScopeAt(absOpenParen - 1)
      if (encl.id !== sc.id) continue

      const closeParen = trivia.bracePairs.get(absOpenParen)
      if (closeParen === undefined) continue
      const nameFrom = sc.from + cm.index + cm[0].lastIndexOf(methodName, cm[0].length - 2)
      const nameTo = nameFrom + methodName.length
      const lineObj = doc.lineAt(nameFrom)

      const afterParen = fullText.slice(closeParen + 1, Math.min(len, closeParen + 160))
      const braceRel = afterParen.indexOf('{')
      const semiRel = afterParen.indexOf(';')
      const nlRel = afterParen.indexOf('\n')
      const hasBody =
        sc.kind === 'class' &&
        braceRel !== -1 &&
        (semiRel === -1 || braceRel < semiRel)
      let returnType: string | null = null
      let stmtEnd = lineObj.to
      let bodyScope: ScopeNode | undefined

      if (hasBody) {
        const absBrace = closeParen + 1 + braceRel
        bodyScope = braceToScope.get(absBrace)
        const closeBrace = trivia.bracePairs.get(absBrace)
        if (closeBrace !== undefined) stmtEnd = closeBrace + 1
        const retSlice = afterParen.slice(0, braceRel).trim()
        if (retSlice.startsWith(':')) returnType = retSlice.slice(1).trim() || null
      } else {
        const endRel = semiRel !== -1 ? semiRel : nlRel !== -1 ? nlRel : 40
        stmtEnd = closeParen + 1 + endRel + 1
        const retSlice = afterParen.slice(0, endRel).trim()
        if (retSlice.startsWith(':')) returnType = retSlice.slice(1).trim() || null
      }

      const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
      const params = parseParameterList(
        fullText.slice(absOpenParen + 1, closeParen),
        absOpenParen,
        langId,
        docInfo.parsedDoc
      )
      const isAmbient = sc.kind === 'interface' || !hasBody || /\babstract\b/.test(cm[1])

      addBinding({
        name: methodName,
        kind: 'method',
        declFrom: nameFrom,
        declTo: nameTo,
        statementFrom: lineObj.from,
        statementTo: stmtEnd,
        scopeId: sc.id,
        bodyScopeId: bodyScope?.id,
        mutable: false,
        typeAnnotation: `(${params.map((p) => (p.type ? `${p.name}: ${p.type}` : p.name)).join(', ')}) => ${returnType ?? 'void'}`,
        inferredType: !returnType,
        valuePreview: null,
        signature: `${sc.name}.${methodName}(${params.map((p) => (p.type ? `${p.name}: ${p.type}` : p.name)).join(', ')})${returnType ? `: ${returnType}` : ''}`,
        parameters: params,
        returnType,
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: docInfo.deprecated,
        exported: true,
        isAmbient
      })

      if (bodyScope && !isAmbient) {
        for (const p of params) {
          if (p.from === undefined || p.to === undefined) continue
          addBinding({
            name: p.name,
            kind: 'parameter',
            declFrom: p.from,
            declTo: p.to,
            statementFrom: p.from,
            statementTo: p.to,
            scopeId: bodyScope.id,
            mutable: true,
            typeAnnotation: p.type ?? null,
            inferredType: !p.type,
            valuePreview: p.defaultValue ?? null,
            signature: `${p.name}${p.type ? `: ${p.type}` : ''}`,
            parameters: [],
            docComment: p.doc ?? null,
            parsedDoc: null,
            deprecated: false,
            exported: false
          })
        }
      }
    }
  }

  // 6. Variables, Constants, Arrow Functions, Destructuring, Loop & Catch Variables
  const varDeclRe =
    /(?:^|[;\n{(])\s*((?:export\s+|pub(?:\([^)]*\))?\s+|declare\s+)*)(const|let\s+mut|let|var|static\s+mut|static|val)\s+/g
  let vm: RegExpExecArray | null
  while ((vm = varDeclRe.exec(slice)) !== null) {
    const kwStart = vm.index + vm[0].indexOf(vm[2])
    if (isMaskedOffset(trivia.maskedIntervals, kwStart)) continue
    // Ensure `const enum` was already handled as enum
    const afterKw = vm.index + vm[0].length
    if (/^enum\b/.test(slice.slice(afterKw, afterKw + 8))) continue

    const mods = vm[1] || ''
    const kw = vm[2].replace(/\s+/g, ' ')
    const isConst = kw === 'const' || kw === 'val' || (isRust && kw === 'let') || kw === 'static'
    const isMutable = !isConst
    const exported = /\b(?:export|pub)\b/.test(mods)
    const isAmbient = isAmbientFile || /\bdeclare\b/.test(mods)
    const lineObj = doc.lineAt(kwStart)
    const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)

    // Find end of declaration statement (respecting balanced brackets/braces/parens)
    let endPos = afterKw
    let depth = 0
    while (endPos < len) {
      if (isMaskedOffset(trivia.maskedIntervals, endPos)) {
        endPos++
        continue
      }
      const ch = fullText[endPos]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) break
        depth--
      } else if (ch === ';' && depth === 0) {
        endPos++
        break
      } else if (ch === '\n' && depth === 0) {
        // Check if next non-empty line continues with `=` or `=>` or `.` or `?`
        const nextSlice = fullText.slice(endPos + 1, Math.min(len, endPos + 60)).trimStart()
        if (!/^(?:=>|[.?+-]|&&|\|\|)/.test(nextSlice)) {
          break
        }
      }
      // `for (const x of list)` / `for (let x in obj)` stops at ` of ` / ` in `
      if (
        depth === 0 &&
        (fullText.startsWith(' of ', endPos) || fullText.startsWith(' in ', endPos))
      ) {
        break
      }
      endPos++
    }

    // Determine lexical scope (if inside `for (let i = 0; ...)` header, bind inside the `for` body block if one follows!)
    let targetScope = findScopeAt(kwStart)
    if (vm[0].trimStart().startsWith('(')) {
      const openForParen = vm.index + vm[0].indexOf('(')
      const beforeParen = fullText.slice(Math.max(0, openForParen - 24), openForParen).trimEnd()
      if (/\bfor(?:\s+await)?$/.test(beforeParen)) {
        const closeForParen = trivia.bracePairs.get(openForParen)
        if (closeForParen !== undefined) {
          const afterFor = fullText.slice(closeForParen + 1, Math.min(len, closeForParen + 30))
          const braceRel = afterFor.indexOf('{')
          if (braceRel !== -1) {
            const loopScope = braceToScope.get(closeForParen + 1 + braceRel)
            if (loopScope) targetScope = loopScope
          }
        }
      }
    }

    const declBody = fullText.slice(afterKw, endPos).replace(/;\s*$/, '')
    // Split multi-declarator `let a = 1, b = 2` at top level
    let d = 0
    let segStart = 0
    for (let k = 0; k <= declBody.length; k++) {
      const c = declBody[k]
      const absK = afterKw + k
      if (k < declBody.length && isMaskedOffset(trivia.maskedIntervals, absK)) continue
      if (k === declBody.length || (c === ',' && d === 0)) {
        const seg = declBody.slice(segStart, k)
        const segAbsStart = afterKw + segStart
        registerVarDeclarator(
          seg,
          segAbsStart,
          lineObj.from,
          endPos,
          targetScope.id,
          kw,
          isMutable,
          exported,
          isAmbient,
          langId,
          fullText,
          trivia,
          braceToScope,
          docInfo,
          addScope,
          addBinding,
          doc
        )
        segStart = k + 1
        continue
      }
      if (c === '(' || c === '[' || c === '{' || (c === '<' && k > 0 && /[\w$]/.test(declBody[k - 1]))) {
        d++
      } else if (c === ')' || c === ']' || c === '}' || (c === '>' && d > 0 && declBody[k - 1] !== '=')) {
        d = Math.max(0, d - 1)
      }
    }
  }

  // Go short variable declarations `x := expr` & Rust `for item in iter {` & JS/TS `catch (err) {`
  if (isGo) {
    const goShortRe = /(?:^|[;\n{])\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:=\s*([^\n;]+)/g
    let gm: RegExpExecArray | null
    while ((gm = goShortRe.exec(slice)) !== null) {
      const lhsPos = gm.index + gm[0].indexOf(gm[1])
      if (isMaskedOffset(trivia.maskedIntervals, lhsPos)) continue
      const sc = findScopeAt(lhsPos)
      const inf = inferInitializerTypeAndValue(gm[2], 'go')
      const lineObj = doc.lineAt(lhsPos)
      let cur = 0
      for (const rawName of gm[1].split(',')) {
        const vName = rawName.trim()
        const rel = gm[1].indexOf(vName, cur)
        cur = rel + vName.length
        addBinding({
          name: vName,
          kind: 'variable',
          declFrom: lhsPos + rel,
          declTo: lhsPos + rel + vName.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: sc.id,
          mutable: true,
          typeAnnotation: inf.type,
          inferredType: !!inf.type,
          valuePreview: inf.valuePreview,
          signature: lineObj.text.trim(),
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: false
        })
      }
    }
  }

  if (isRust) {
    const rustForRe = /\bfor\s+(mut\s+)?([A-Za-z_]\w*)\s+in\s+[^{]+\{/g
    let rfm: RegExpExecArray | null
    while ((rfm = rustForRe.exec(slice)) !== null) {
      if (isMaskedOffset(trivia.maskedIntervals, rfm.index)) continue
      const bracePos = rfm.index + rfm[0].length - 1
      const loopScope = braceToScope.get(bracePos) ?? findScopeAt(bracePos)
      const vName = rfm[2]
      const nameFrom = rfm.index + rfm[0].indexOf(vName, 3)
      const lineObj = doc.lineAt(nameFrom)
      addBinding({
        name: vName,
        kind: 'variable',
        declFrom: nameFrom,
        declTo: nameFrom + vName.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: loopScope.id,
        mutable: !!rfm[1],
        typeAnnotation: null,
        inferredType: true,
        valuePreview: null,
        signature: lineObj.text.trim(),
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: false
      })
    }
  }

  // `catch (err) {`
  const catchRe = /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)\s*(?::\s*([^)]+))?\)\s*\{/g
  let ctm: RegExpExecArray | null
  while ((ctm = catchRe.exec(slice)) !== null) {
    if (isMaskedOffset(trivia.maskedIntervals, ctm.index)) continue
    const bracePos = ctm.index + ctm[0].length - 1
    const catchScope = braceToScope.get(bracePos) ?? findScopeAt(bracePos)
    const errName = ctm[1]
    const nameFrom = ctm.index + ctm[0].indexOf(errName, 5)
    addBinding({
      name: errName,
      kind: 'parameter',
      declFrom: nameFrom,
      declTo: nameFrom + errName.length,
      statementFrom: nameFrom,
      statementTo: nameFrom + errName.length,
      scopeId: catchScope.id,
      mutable: true,
      typeAnnotation: ctm[2]?.trim() || 'unknown',
      inferredType: !ctm[2],
      valuePreview: null,
      signature: `catch (${errName}${ctm[2] ? `: ${ctm[2].trim()}` : ''})`,
      parameters: [],
      docComment: null,
      parsedDoc: null,
      deprecated: false,
      exported: false
    })
  }
}

function registerVarDeclarator(
  seg: string,
  segAbsStart: number,
  stmtFrom: number,
  stmtTo: number,
  scopeId: number,
  kw: string,
  isMutable: boolean,
  exported: boolean,
  isAmbient: boolean,
  langId: string,
  _fullText: string,
  trivia: TriviaScan,
  braceToScope: Map<number, ScopeNode>,
  docInfo: { docComment: string | null; parsedDoc: ParsedDocComment | null; deprecated: boolean | string },
  addScope: (
    parentId: number,
    name: string,
    kind: ScopeKind,
    from: number,
    to: number,
    headerLine: number,
    headerText: string
  ) => ScopeNode,
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding,
  doc: Text
): void {
  const trimLead = seg.length - seg.trimStart().length
  const trimmed = seg.trim()
  if (!trimmed) return
  const basePos = segAbsStart + trimLead

  // Split top-level `=` (ignoring `=>`, `==`, `!=`, `<=`, `>=`)
  let eqIdx = -1
  let d = 0
  for (let i = 0; i < trimmed.length; i++) {
    const absI = basePos + i
    if (isMaskedOffset(trivia.maskedIntervals, absI)) continue
    const ch = trimmed[i]
    if (ch === '(' || ch === '[' || ch === '{' || (ch === '<' && i > 0 && /[\w$]/.test(trimmed[i - 1]))) {
      d++
    } else if (ch === ')' || ch === ']' || ch === '}' || (ch === '>' && d > 0 && trimmed[i - 1] !== '=')) {
      d = Math.max(0, d - 1)
    } else if (
      ch === '=' &&
      d === 0 &&
      trimmed[i + 1] !== '>' &&
      trimmed[i + 1] !== '=' &&
      trimmed[i - 1] !== '!' &&
      trimmed[i - 1] !== '<' &&
      trimmed[i - 1] !== '>'
    ) {
      eqIdx = i
      break
    }
  }

  const lhs = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim()
  const rhs = eqIdx >= 0 ? trimmed.slice(eqIdx + 1).trim() : ''
  const rhsAbsStart = eqIdx >= 0 ? basePos + eqIdx + 1 + (trimmed.slice(eqIdx + 1).length - rhs.length) : -1

  // Split explicit `: Type` on LHS
  let colonIdx = -1
  d = 0
  for (let i = 0; i < lhs.length; i++) {
    const ch = lhs[i]
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') d++
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') d = Math.max(0, d - 1)
    else if (ch === ':' && d === 0 && lhs[i + 1] !== ':') {
      colonIdx = i
      break
    }
  }

  const pattern = (colonIdx >= 0 ? lhs.slice(0, colonIdx) : lhs).replace(/!$/, '').trim()
  const explicitType = colonIdx >= 0 ? lhs.slice(colonIdx + 1).trim() || null : null

  // Object or Array destructuring `const { a, b: alias = 1 } = obj` / `const [x, y] = arr`
  if (
    (pattern.startsWith('{') && pattern.endsWith('}')) ||
    (pattern.startsWith('[') && pattern.endsWith(']'))
  ) {
    const isObj = pattern.startsWith('{')
    const inner = pattern.slice(1, -1)
    let searchCur = 1
    for (const part of splitTopLevelCommas(inner)) {
      const noDefault = part.split('=')[0].trim()
      if (!noDefault) continue
      const bound = isObj
        ? (noDefault.includes(':') ? noDefault.split(':').pop()! : noDefault).replace(/^\.\.\./, '').trim()
        : noDefault.replace(/^\.\.\./, '').trim()
      if (!/^[A-Za-z_$][\w$]*$/.test(bound)) continue
      const rel = pattern.indexOf(bound, searchCur)
      if (rel >= 0) searchCur = rel + bound.length
      const declFrom = basePos + Math.max(0, rel)
      addBinding({
        name: bound,
        kind: isMutable ? 'variable' : 'constant',
        declFrom,
        declTo: declFrom + bound.length,
        statementFrom: stmtFrom,
        statementTo: stmtTo,
        scopeId,
        mutable: isMutable,
        typeAnnotation: explicitType,
        inferredType: false,
        valuePreview: rhs ? `${rhs.slice(0, 32)}` : null,
        signature: `${kw} ${trimmed.split('\n')[0]}`,
        parameters: [],
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: docInfo.deprecated,
        exported,
        isAmbient
      })
    }
    return
  }

  if (!/^[A-Za-z_$][\w$]*$/.test(pattern)) return
  const declFrom = basePos + lhs.indexOf(pattern)
  const declTo = declFrom + pattern.length

  // Check if RHS is an arrow function `(a: string, b = 1): Ret => ...` or `x => x + 1`
  const arrowCheck = rhs ? parseArrowInitializer(rhs, rhsAbsStart, trivia, langId, docInfo.parsedDoc) : null
  if (arrowCheck) {
    let bodyScopeId = arrowCheck.braceOpenPos >= 0 ? braceToScope.get(arrowCheck.braceOpenPos)?.id : undefined
    if (bodyScopeId === undefined) {
      // Expression-bodied arrow function `(x) => x + 1` -> create scope covering RHS!
      const ln = doc.lineAt(declFrom).number
      const exprScope = addScope(
        scopeId,
        pattern,
        'arrow',
        rhsAbsStart,
        stmtTo,
        ln,
        `${kw} ${pattern} = ${arrowCheck.headerPreview}`
      )
      bodyScopeId = exprScope.id
    }

    addBinding({
      name: pattern,
      kind: 'function',
      declFrom,
      declTo,
      statementFrom: stmtFrom,
      statementTo: stmtTo,
      scopeId,
      bodyScopeId,
      mutable: isMutable,
      typeAnnotation:
        explicitType ??
        `(${arrowCheck.params.map((p) => (p.type ? `${p.name}: ${p.type}` : p.name)).join(', ')}) => ${arrowCheck.returnType ?? 'unknown'}`,
      inferredType: !explicitType,
      valuePreview: null,
      signature: `${exported ? 'export ' : ''}${kw} ${pattern} = ${arrowCheck.headerPreview}`,
      parameters: arrowCheck.params,
      returnType: arrowCheck.returnType,
      docComment: docInfo.docComment,
      parsedDoc: docInfo.parsedDoc,
      deprecated: docInfo.deprecated,
      exported,
      isAmbient
    })

    for (const p of arrowCheck.params) {
      if (p.from === undefined || p.to === undefined) continue
      addBinding({
        name: p.name,
        kind: 'parameter',
        declFrom: p.from,
        declTo: p.to,
        statementFrom: p.from,
        statementTo: p.to,
        scopeId: bodyScopeId,
        mutable: true,
        typeAnnotation: p.type ?? null,
        inferredType: !p.type,
        valuePreview: p.defaultValue ?? null,
        signature: `${p.name}${p.type ? `: ${p.type}` : ''}${p.defaultValue ? ` = ${p.defaultValue}` : ''}`,
        parameters: [],
        docComment: p.doc ?? null,
        parsedDoc: null,
        deprecated: false,
        exported: false
      })
    }
    return
  }

  const inf = inferInitializerTypeAndValue(rhs, langId)
  const sigFirstLine = `${exported ? 'export ' : ''}${kw} ${trimmed.split('\n')[0].trim()}`
  addBinding({
    name: pattern,
    kind: isMutable ? 'variable' : 'constant',
    declFrom,
    declTo,
    statementFrom: stmtFrom,
    statementTo: stmtTo,
    scopeId,
    mutable: isMutable,
    typeAnnotation: explicitType ?? inf.type,
    inferredType: !explicitType && !!inf.type,
    valuePreview: inf.valuePreview,
    signature: sigFirstLine.length > 140 ? `${sigFirstLine.slice(0, 137)}…` : sigFirstLine,
    parameters: [],
    docComment: docInfo.docComment,
    parsedDoc: docInfo.parsedDoc,
    deprecated: docInfo.deprecated,
    exported,
    isAmbient
  })
}

function parseArrowInitializer(
  rhs: string,
  rhsAbsStart: number,
  trivia: TriviaScan,
  langId: string,
  parsedDoc: ParsedDocComment | null
): {
  params: SymbolParameter[]
  returnType: string | null
  braceOpenPos: number
  headerPreview: string
} | null {
  let idx = 0
  if (/^async\b/.test(rhs)) {
    idx = 5
    while (idx < rhs.length && /\s/.test(rhs[idx])) idx++
  }
  // Skip optional `<T>` generic
  if (rhs[idx] === '<') {
    let gd = 1
    idx++
    while (idx < rhs.length && gd > 0) {
      if (rhs[idx] === '<') gd++
      else if (rhs[idx] === '>') gd--
      idx++
    }
    while (idx < rhs.length && /\s/.test(rhs[idx])) idx++
  }

  if (rhs[idx] === '(') {
    const absOpen = rhsAbsStart + idx
    const absClose = trivia.bracePairs.get(absOpen)
    if (absClose === undefined) return null
    const relClose = absClose - rhsAbsStart
    const afterClose = rhs.slice(relClose + 1)
    const arrowIdx = afterClose.indexOf('=>')
    if (arrowIdx === -1 || arrowIdx > 120) return null
    const between = afterClose.slice(0, arrowIdx).trim()
    if (between && !between.startsWith(':')) return null
    const returnType = between.startsWith(':') ? between.slice(1).trim() || null : null
    const afterArrow = afterClose.slice(arrowIdx + 2).trimStart()
    const afterArrowOffset =
      rhsAbsStart + relClose + 1 + arrowIdx + 2 + (afterClose.slice(arrowIdx + 2).length - afterArrow.length)
    const braceOpenPos = afterArrow.startsWith('{') ? afterArrowOffset : -1
    const params = parseParameterList(rhs.slice(idx + 1, relClose), absOpen, langId, parsedDoc)
    const headerPreview = rhs.slice(0, relClose + 1 + arrowIdx + 2).replace(/\s+/g, ' ').trim()
    return { params, returnType, braceOpenPos, headerPreview }
  }

  // Single unparenthesized parameter `x => x * 2`
  const singleMatch = /^([A-Za-z_$][\w$]*)\s*=>/.exec(rhs.slice(idx))
  if (singleMatch) {
    const pName = singleMatch[1]
    const pFrom = rhsAbsStart + idx
    const afterArrow = rhs.slice(idx + singleMatch[0].length).trimStart()
    const braceOpenPos = afterArrow.startsWith('{')
      ? rhsAbsStart + idx + singleMatch[0].length + (rhs.slice(idx + singleMatch[0].length).length - afterArrow.length)
      : -1
    return {
      params: [{ name: pName, from: pFrom, to: pFrom + pName.length, doc: parsedDoc?.params[pName] }],
      returnType: null,
      braceOpenPos,
      headerPreview: `${pName} =>`
    }
  }
  return null
}

// ── Lexical Reference Resolution Pass (Read / Write / Call / Type) ───────────

function resolveLexicalReferences(
  state: EditorState,
  fullText: string,
  langId: string,
  trivia: TriviaScan,
  scopes: ScopeNode[],
  bindings: SymbolBinding[]
): void {
  if (bindings.length === 0) return
  const doc = state.doc
  const len = Math.min(fullText.length, MAX_DEEP_ANALYZE_CHARS)

  // Map declaration start offset -> binding so we skip the declaration token itself
  const declByFrom = new Map<number, SymbolBinding>()
  // Map scopeId -> name -> SymbolBinding[]
  const byScopeAndName = new Map<number, Map<string, SymbolBinding[]>>()

  for (const b of bindings) {
    declByFrom.set(b.declFrom, b)
    let nameMap = byScopeAndName.get(b.scopeId)
    if (!nameMap) {
      nameMap = new Map()
      byScopeAndName.set(b.scopeId, nameMap)
    }
    let list = nameMap.get(b.name)
    if (!list) {
      list = []
      nameMap.set(b.name, list)
    }
    list.push(b)
  }

  // Pre-sort scopes by span size ascending for fast innermost-scope lookup
  const sortedScopes = [...scopes].sort((a, b) => (a.to - a.from) - (b.to - b.from))
  const scopeById = new Map<number, ScopeNode>(scopes.map((s) => [s.id, s]))

  const findInnermostScopeId = (pos: number): number => {
    for (const s of sortedScopes) {
      if (pos >= s.from && pos < s.to) return s.id
    }
    return 0
  }

  const lookupInLexicalChain = (scopeId: number, name: string, pos: number): SymbolBinding | null => {
    let cur: number | null = scopeId
    while (cur !== null) {
      const candidates = byScopeAndName.get(cur)?.get(name)
      if (candidates && candidates.length > 0) {
        // Prefer hoisted declarations (function/class/type/import) or variables declared before `pos`
        for (let i = candidates.length - 1; i >= 0; i--) {
          const c = candidates[i]
          const hoisted =
            c.kind === 'function' ||
            c.kind === 'method' ||
            c.kind === 'class' ||
            c.kind === 'struct' ||
            c.kind === 'interface' ||
            c.kind === 'type' ||
            c.kind === 'enum' ||
            c.kind === 'import'
          if (hoisted || c.declFrom <= pos) return c
        }
        return candidates[0]
      }
      cur = scopeById.get(cur)?.parentId ?? null
    }
    return null
  }

  // Optional Lezer style tag helper for accurate type-position classification when tree is available
  const tree = syntaxTree(state)
  const hasRichTree = tree.length > 0

  const identRe = /\$?[A-Za-z_][\w$]*/g
  let m: RegExpExecArray | null
  while ((m = identRe.exec(fullText)) !== null) {
    if (m.index >= len) break
    let tokFrom = m.index
    let rawName = m[0]
    if ((langId === 'shellscript' || langId === 'powershell' || langId === 'php') && rawName.startsWith('$') && rawName.length > 1) {
      tokFrom += 1
      rawName = rawName.slice(1)
    }
    const tokTo = tokFrom + rawName.length
    if (RESERVED_WORDS.has(rawName)) continue
    if (isMaskedOffset(trivia.maskedIntervals, tokFrom)) continue
    if (declByFrom.has(tokFrom)) continue

    // Check previous non-whitespace char: skip property access `obj.prop` (unless `this.prop` / `self.prop`) and object literal key `{ key: val }`
    let p = tokFrom - 1
    while (p >= 0 && (fullText[p] === ' ' || fullText[p] === '\t')) p--
    const prevCh = p >= 0 ? fullText[p] : ''
    if (prevCh === '.' || (prevCh === ':' && fullText[p - 1] === ':')) {
      // Allow `this.member` / `self.member` if `member` is a class method/property in an enclosing class scope
      const beforeDot = fullText.slice(Math.max(0, p - 5), p)
      if (!/(?:this|self)$/.test(beforeDot)) {
        continue
      }
    }

    // Look ahead past spaces
    let n = tokTo
    while (n < len && (fullText[n] === ' ' || fullText[n] === '\t')) n++
    const nextCh = n < len ? fullText[n] : ''
    const nextTwo = fullText.slice(n, n + 2)

    // Skip object literal property label `{ key: value }` (where `prevCh` is `{` or `,` or `\n` and `nextCh === ':'` and `nextTwo !== '::'`)
    if (
      nextCh === ':' &&
      nextTwo !== '::' &&
      (prevCh === '{' || prevCh === ',' || prevCh === '\n' || prevCh === '')
    ) {
      continue
    }

    const scopeId = findInnermostScopeId(tokFrom)
    const target = lookupInLexicalChain(scopeId, rawName, tokFrom)
    if (!target) continue

    // Classify reference kind: `'write' | 'call' | 'type' | 'read'`
    let refKind: SymbolReference['kind'] = 'read'
    if (
      (nextCh === '=' && nextTwo !== '==' && nextTwo !== '=>') ||
      nextTwo === '+=' ||
      nextTwo === '-=' ||
      nextTwo === '*=' ||
      nextTwo === '/=' ||
      nextTwo === '%=' ||
      nextTwo === '|=' ||
      nextTwo === '&=' ||
      nextTwo === '??' && fullText[n + 2] === '=' ||
      nextTwo === '++' ||
      nextTwo === '--' ||
      fullText.slice(Math.max(0, tokFrom - 2), tokFrom) === '++' ||
      fullText.slice(Math.max(0, tokFrom - 2), tokFrom) === '--'
    ) {
      refKind = 'write'
    } else if (nextCh === '(' || nextCh === '!' && fullText[n + 1] === '(') {
      refKind = 'call'
    } else if (prevCh === '<' && /^[A-Z]/.test(rawName)) {
      // JSX `<MyComponent />` or generic `<MyType>`
      const lineText = doc.lineAt(tokFrom).text
      refKind = /<\/|\/>/.test(lineText) ? 'call' : 'type'
    } else if (
      target.kind === 'type' ||
      target.kind === 'interface' ||
      (prevCh === ':' && /^[A-Z]/.test(rawName))
    ) {
      refKind = 'type'
    } else if (hasRichTree) {
      const node = tree.resolveInner(tokFrom, 1)
      if (node.parent && /Type|Heritage|Implements/.test(node.parent.name)) {
        refKind = 'type'
      }
    }

    // Track `export { foo, bar }` as exported!
    const lineObj = doc.lineAt(tokFrom)
    if (/^\s*export\s+(?:default\s+|\{)/.test(lineObj.text)) {
      target.exported = true
    }

    target.references.push({
      from: tokFrom,
      to: tokTo,
      line: lineObj.number,
      kind: refKind
    })
  }
}

// ── Cursor & Hover Resolution Helpers ────────────────────────────────────────

export function findEnclosingScopesAt(analysis: ScopeAnalysis, pos: number): ScopeNode[] {
  const chain: ScopeNode[] = []
  for (const s of analysis.scopes) {
    if (pos >= s.from && pos <= s.to) {
      chain.push(s)
    }
  }
  chain.sort((a, b) => a.from - b.from || (b.to - b.from) - (a.to - a.from))
  return chain
}

export function resolveSymbolAt(
  analysis: ScopeAnalysis,
  state: EditorState,
  pos: number
): ResolvedSymbolAt | null {
  const doc = state.doc
  if (doc.length === 0) return null
  const safePos = Math.max(0, Math.min(pos, doc.length))

  // 0. CSV / TSV / PSV / SSV cell hover & column binding resolution
  if (
    analysis.langId === 'csv' ||
    analysis.langId === 'tsv' ||
    analysis.langId === 'psv' ||
    analysis.langId === 'ssv'
  ) {
    const delim =
      analysis.langId === 'tsv'
        ? '\t'
        : analysis.langId === 'psv'
          ? '|'
          : analysis.langId === 'ssv'
            ? ';'
            : ','
    const csvCell = resolveCsvCellAt(state, safePos, delim)
    if (!csvCell) return null
    const colBinding = analysis.bindings[csvCell.col - 1] ?? null
    return {
      binding: colBinding,
      word: csvCell.headerName,
      from: csvCell.from,
      to: csvCell.to,
      isDeclaration: csvCell.row === 1,
      csvCell
    }
  }

  // 1. Check DocumentLinkSpan at `pos`
  const link = analysis.links.find((l) => safePos >= l.from && safePos <= l.to)

  // 2. Check exact declaration span or reference span at `pos`
  for (const b of analysis.bindings) {
    if (safePos >= b.declFrom && safePos <= b.declTo) {
      return {
        binding: b,
        word: b.name,
        from: b.declFrom,
        to: b.declTo,
        isDeclaration: true,
        link
      }
    }
    for (const ref of b.references) {
      if (safePos >= ref.from && safePos <= ref.to) {
        return {
          binding: b,
          word: b.name,
          from: ref.from,
          to: ref.to,
          isDeclaration: false,
          refKind: ref.kind,
          link
        }
      }
    }
  }

  if (link) {
    // Anchor link `#slug` -> resolve to heading or HTML ID if present
    if (link.target.startsWith('#') && link.target.length > 1) {
      const idOrSlug = link.target.slice(1)
      const hb =
        analysis.headingsBySlug.get(idOrSlug.toLowerCase()) ??
        analysis.htmlIdsByName.get(idOrSlug) ??
        null
      return {
        binding: hb,
        word: link.target,
        from: link.from,
        to: link.to,
        isDeclaration: false,
        link
      }
    }
    return {
      binding: null,
      word: link.target,
      from: link.from,
      to: link.to,
      isDeclaration: false,
      link
    }
  }

  // 3. Extract identifier / CSS `--var` / `#id` word at `pos` (for cross-file / LSP lookup)
  const lineObj = doc.lineAt(safePos)
  const rel = safePos - lineObj.from
  const txt = lineObj.text
  const isWordChar = (ch: string): boolean => /[A-Za-z0-9_$-]/.test(ch)
  let s = rel
  let e = rel
  while (s > 0 && isWordChar(txt[s - 1])) s--
  while (e < txt.length && isWordChar(txt[e])) e++

  // Trim leading `-` unless `--css-var`
  let word = txt.slice(s, e)
  if (word.startsWith('-') && !word.startsWith('--')) {
    const trimDash = word.replace(/^-+/, '')
    s += word.length - trimDash.length
    word = trimDash
  }
  if (!word.startsWith('--') && word.includes('-')) {
    // In non-CSS/HTML/Markdown languages, `-` is subtraction, not part of identifier
    if (
      analysis.langId !== 'css' &&
      analysis.langId !== 'scss' &&
      analysis.langId !== 'less' &&
      analysis.langId !== 'html' &&
      analysis.langId !== 'svg' &&
      analysis.langId !== 'xml' &&
      analysis.langId !== 'yaml' &&
      analysis.langId !== 'toml'
    ) {
      let s2 = rel
      let e2 = rel
      while (s2 > 0 && /[A-Za-z0-9_$]/.test(txt[s2 - 1])) s2--
      while (e2 < txt.length && /[A-Za-z0-9_$]/.test(txt[e2])) e2++
      s = s2
      e = e2
      word = txt.slice(s, e)
    }
  }

  if (!word || /^\d/.test(word) || RESERVED_WORDS.has(word)) return null
  return {
    binding: null,
    word,
    from: lineObj.from + s,
    to: lineObj.from + e,
    isDeclaration: false
  }
}

// ── Call-Site & Active Parameter Helper (`findEnclosingCallAt`) ──────────────

const NON_CALL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'fn', 'func', 'def', 'return', 'typeof'
])

export function findEnclosingCallAt(
  state: EditorState,
  pos: number,
  _langId?: string
): CallSiteInfo | null {
  const doc = state.doc
  const safePos = Math.max(0, Math.min(pos, doc.length))
  const windowStart = Math.max(0, safePos - 2000)
  const windowEnd = Math.min(doc.length, safePos + 600)
  const slice = doc.sliceString(windowStart, windowEnd)
  const cursorRel = safePos - windowStart

  // Tokenize forward across `[windowStart, windowEnd]` so strings & comments are respected accurately
  const openParens: Array<{ relPos: number; commas: number[] }> = []
  const closedArgs = new Map<number, { closeRel: number; commas: number[] }>()
  let i = 0
  let activeOpenAtCursor: { relPos: number; argIndex: number } | null = null

  while (i < slice.length) {
    if (i === cursorRel && openParens.length > 0 && !activeOpenAtCursor) {
      const top = openParens[openParens.length - 1]
      activeOpenAtCursor = { relPos: top.relPos, argIndex: top.commas.length }
    }
    const ch = slice[i]
    if (ch === '/' && slice[i + 1] === '/') {
      const nl = slice.indexOf('\n', i + 2)
      const nextI = nl === -1 ? slice.length : nl + 1
      if (i < cursorRel && cursorRel < nextI) return null
      i = nextI
      continue
    }
    if (ch === '/' && slice[i + 1] === '*') {
      const end = slice.indexOf('*/', i + 2)
      const nextI = end === -1 ? slice.length : end + 2
      if (i < cursorRel && cursorRel < nextI) return null
      i = nextI
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch
      i++
      while (i < slice.length) {
        if (i === cursorRel && openParens.length > 0 && !activeOpenAtCursor) {
          const top = openParens[openParens.length - 1]
          activeOpenAtCursor = { relPos: top.relPos, argIndex: top.commas.length }
        }
        if (slice[i] === '\\') {
          i += 2
          continue
        }
        if (slice[i] === q) {
          i++
          break
        }
        i++
      }
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      openParens.push({ relPos: i, commas: [] })
    } else if (ch === ')' || ch === ']' || ch === '}') {
      const popped = openParens.pop()
      if (popped && slice[popped.relPos] === '(') {
        closedArgs.set(popped.relPos, { closeRel: i, commas: popped.commas })
      }
    } else if (ch === ',' && openParens.length > 0) {
      openParens[openParens.length - 1].commas.push(i)
    }
    i++
  }

  if (cursorRel === slice.length && openParens.length > 0 && !activeOpenAtCursor) {
    const top = openParens[openParens.length - 1]
    activeOpenAtCursor = { relPos: top.relPos, argIndex: top.commas.length }
  }

  if (!activeOpenAtCursor) return null
  const openRel = activeOpenAtCursor.relPos
  if (slice[openRel] !== '(') return null

  // Extract callee identifier right before `(` (skipping optional generic `<...>`)
  let k = openRel - 1
  while (k >= 0 && /\s/.test(slice[k])) k--
  if (slice[k] === '>') {
    let gd = 1
    k--
    while (k >= 0 && gd > 0) {
      if (slice[k] === '>') gd++
      else if (slice[k] === '<') gd--
      k--
    }
    while (k >= 0 && /\s/.test(slice[k])) k--
  }

  const nameEnd = k + 1
  while (k >= 0 && /[A-Za-z0-9_$]/.test(slice[k])) k--
  const nameStart = k + 1
  const calleeName = slice.slice(nameStart, nameEnd)
  if (!calleeName || /^\d/.test(calleeName) || NON_CALL_KEYWORDS.has(calleeName)) {
    return null
  }
  // Ensure this isn't a `function foo(|)` declaration header!
  const beforeName = slice.slice(Math.max(0, nameStart - 16), nameStart).trimEnd()
  if (/\b(?:function|fn|func|def)$/.test(beforeName)) {
    return null
  }

  const closed = closedArgs.get(openRel)
  const stillOpen = openParens.find((o) => o.relPos === openRel)
  const commas = closed ? closed.commas : stillOpen ? stillOpen.commas : []
  const endRel = closed ? closed.closeRel : slice.length
  const argSpans: CallSiteInfo['argSpans'] = []

  let segStart = openRel + 1
  const splitPoints = [...commas, endRel]
  for (const pt of splitPoints) {
    const rawSeg = slice.slice(segStart, pt)
    const lead = rawSeg.length - rawSeg.trimStart().length
    const trimmed = rawSeg.trim()
    if (trimmed || commas.length > 0) {
      argSpans.push({
        from: windowStart + segStart + lead,
        to: windowStart + segStart + lead + trimmed.length,
        text: trimmed
      })
    }
    segStart = pt + 1
  }

  return {
    calleeName,
    calleeFrom: windowStart + nameStart,
    calleeTo: windowStart + nameEnd,
    argIndex: activeOpenAtCursor.argIndex,
    openParenPos: windowStart + openRel,
    closeParenPos: closed ? windowStart + closed.closeRel : null,
    argSpans
  }
}

// ── Syntax Highlighting Token Builder (Lezer Tree + Universal Fallback) ──────

export interface HighlightTokenSpan {
  text: string
  cls: string
}

const UNIVERSAL_KEYWORDS = new Set([
  'import', 'export', 'from', 'as', 'default', 'const', 'let', 'var', 'function', 'async',
  'await', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue',
  'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'implements', 'interface',
  'type', 'enum', 'namespace', 'public', 'private', 'protected', 'readonly', 'static', 'declare',
  'fn', 'pub', 'mut', 'struct', 'trait', 'impl', 'use', 'mod', 'crate', 'where', 'match', 'loop',
  'def', 'elif', 'except', 'raise', 'with', 'yield', 'lambda', 'pass', 'in', 'of', 'is', 'not',
  'and', 'or', 'func', 'package', 'defer', 'go', 'select', 'create', 'table', 'view'
])

const UNIVERSAL_TYPES = new Set([
  'string', 'number', 'boolean', 'bigint', 'symbol', 'void', 'any', 'unknown', 'never', 'object',
  'Promise', 'Array', 'Record', 'Map', 'Set', 'ReadonlyArray', 'Partial', 'Required',
  'i8', 'i16', 'i32', 'i64', 'i128', 'isize', 'u8', 'u16', 'u32', 'u64', 'u128', 'usize',
  'f32', 'f64', 'bool', 'str', 'String', 'Vec', 'Option', 'Result', 'Box', 'int', 'float',
  'dict', 'list', 'tuple', 'Optional', 'Any'
])

export function highlightCodeSnippet(
  code: string,
  langId = 'typescript',
  state?: EditorState,
  sliceFrom?: number,
  sliceTo?: number
): HighlightTokenSpan[] {
  if (!code) return []

  // 1. Use genuine `@lezer/highlight` `highlightTree` + `getStyleTags` when `state` covers `[sliceFrom, sliceTo]`!
  if (
    state &&
    typeof sliceFrom === 'number' &&
    typeof sliceTo === 'number' &&
    sliceTo > sliceFrom &&
    sliceFrom >= 0 &&
    sliceTo <= state.doc.length
  ) {
    const tree = syntaxTree(state)
    if (tree && tree.length >= sliceTo) {
      const spans: HighlightTokenSpan[] = []
      let pos = sliceFrom
      highlightTree(
        tree,
        classHighlighter,
        (from, to, classes) => {
          if (from > pos) {
            spans.push({ text: state.doc.sliceString(pos, from), cls: '' })
          }
          spans.push({ text: state.doc.sliceString(from, to), cls: mapLezerClassToSyn(classes) })
          pos = to
        },
        sliceFrom,
        sliceTo
      )
      if (pos < sliceTo) {
        spans.push({ text: state.doc.sliceString(pos, sliceTo), cls: '' })
      }
      // Verify at least one styled token was produced (not a plain untagged tree)
      if (spans.some((s) => s.cls.length > 0)) {
        return spans
      }
      // Also probe getStyleTags on first child as secondary check
      const probe = tree.resolveInner(sliceFrom, 1)
      if (getStyleTags(probe)) {
        return spans
      }
    }
  }

  // 2. Universal fast lexical syntax highlighter (works across all 100+ languages & external Peek files!)
  return tokenizeSyntaxLine(code, langId)
}

function mapLezerClassToSyn(lezerCls: string): string {
  if (lezerCls.includes('tok-keyword') || lezerCls.includes('tok-modifier')) return 'ci-tok-kw'
  if (lezerCls.includes('tok-typeName') || lezerCls.includes('tok-className')) return 'ci-tok-type'
  if (lezerCls.includes('tok-string') || lezerCls.includes('tok-regexp')) return 'ci-tok-str'
  if (lezerCls.includes('tok-number') || lezerCls.includes('tok-bool') || lezerCls.includes('tok-atom')) return 'ci-tok-num'
  if (lezerCls.includes('tok-comment')) return 'ci-tok-com'
  if (lezerCls.includes('tok-propertyName')) return 'ci-tok-prop'
  if (lezerCls.includes('tok-variableName') && lezerCls.includes('tok-definition')) return 'ci-tok-fn'
  return lezerCls
}

export function tokenizeSyntaxLine(code: string, langId = 'typescript'): HighlightTokenSpan[] {
  const out: HighlightTokenSpan[] = []
  let i = 0
  const len = code.length
  const useHash = HASH_COMMENT_LANG_SET.has(langId)

  const push = (text: string, cls: string): void => {
    if (!text) return
    const last = out[out.length - 1]
    if (last && last.cls === cls) last.text += text
    else out.push({ text, cls })
  }

  while (i < len) {
    const ch = code[i]
    if ((ch === '/' && code[i + 1] === '/') || (useHash && ch === '#')) {
      const nl = code.indexOf('\n', i)
      const end = nl === -1 ? len : nl
      push(code.slice(i, end), 'ci-tok-com')
      i = end
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      const endIdx = code.indexOf('*/', i + 2)
      const end = endIdx === -1 ? len : endIdx + 2
      push(code.slice(i, end), 'ci-tok-com')
      i = end
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch
      const s = i
      i++
      while (i < len) {
        if (code[i] === '\\') {
          i += 2
          continue
        }
        if (code[i] === q) {
          i++
          break
        }
        if (code[i] === '\n' && q !== '`') break
        i++
      }
      push(code.slice(s, i), 'ci-tok-str')
      continue
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z_$]/.test(code[i - 1]))) {
      const s = i
      i++
      while (i < len && /[0-9a-fA-FxXoObB._n]/.test(code[i])) i++
      push(code.slice(s, i), 'ci-tok-num')
      continue
    }
    if (ch === '-' && code[i + 1] === '-' && /[A-Za-z]/.test(code[i + 2] ?? '')) {
      const s = i
      i += 2
      while (i < len && /[A-Za-z0-9_-]/.test(code[i])) i++
      push(code.slice(s, i), 'ci-tok-prop')
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const s = i
      i++
      while (i < len && /[A-Za-z0-9_$]/.test(code[i])) i++
      const word = code.slice(s, i)
      let k = i
      while (k < len && code[k] === ' ') k++
      if (UNIVERSAL_KEYWORDS.has(word)) {
        push(word, 'ci-tok-kw')
      } else if (word === 'true' || word === 'false' || word === 'null' || word === 'undefined' || word === 'True' || word === 'False' || word === 'None') {
        push(word, 'ci-tok-num')
      } else if (UNIVERSAL_TYPES.has(word) || /^[A-Z][A-Za-z0-9]*$/.test(word)) {
        push(word, 'ci-tok-type')
      } else if (code[k] === '(') {
        push(word, 'ci-tok-fn')
      } else if (s > 0 && code[s - 1] === '.') {
        push(word, 'ci-tok-prop')
      } else {
        push(word, '')
      }
      continue
    }
    push(ch, '')
    i++
  }
  return out
}
