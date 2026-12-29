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
  | 'trait'
  | 'type'
  | 'enum'
  | 'enum-member'
  | 'namespace'
  | 'macro'
  | 'decorator'
  | 'label'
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
  throws?: string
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
  containerName?: string
  isAsync?: boolean
  isStatic?: boolean
  visibility?: 'public' | 'private' | 'protected' | 'internal'
  throwsDoc?: string | null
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

export type ResolvedTokenCategory =
  | 'symbol'
  | 'keyword'
  | 'decorator'
  | 'color'
  | 'number'
  | 'regex'
  | 'url'
  | 'cmdlet-flag'
  | 'env-var'
  | 'batch-modifier'
  | 'shell-expansion'

export interface ResolvedSymbolAt {
  binding: SymbolBinding | null
  word: string
  from: number
  to: number
  isDeclaration: boolean
  refKind?: SymbolReference['kind']
  link?: DocumentLinkSpan
  csvCell?: CsvHoverContext
  tokenCategory?: ResolvedTokenCategory
  colorLiteral?: ColorLiteralSpan
  literalRaw?: string
}

export interface TriviaScan {
  comments: Array<{ from: number; to: number; startLine: number; endLine: number; raw: string }>
  strings: Array<{ from: number; to: number; quote: string }>
  regexes: Array<{ from: number; to: number }>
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
  if (base.endsWith('.ps1') || base.endsWith('.psm1') || base.endsWith('.psd1')) return 'powershell'
  if (base.endsWith('.bat') || base.endsWith('.cmd') || base.endsWith('.btm')) return 'bat'
  if (base.endsWith('.vbs') || base.endsWith('.vbe')) return 'vbscript'
  if (base.endsWith('.wsf')) return 'wsf'
  if (
    base.endsWith('.log') ||
    base.endsWith('.out') ||
    base.endsWith('.err') ||
    base.endsWith('.trace') ||
    base.endsWith('.syslog') ||
    /\.log\.\d+$/.test(base)
  ) {
    return 'log'
  }
  if (base.endsWith('.jsonl') || base.endsWith('.ndjson')) return 'jsonl'
  if (
    base.endsWith('.ini') ||
    base.endsWith('.cfg') ||
    base.endsWith('.conf') ||
    base.endsWith('.inf') ||
    base.endsWith('.reg') ||
    base.endsWith('.properties') ||
    base === '.editorconfig' ||
    base === '.gitconfig' ||
    base === '.npmrc'
  ) {
    return lower === 'nginx' || lower === 'apache' || lower === 'haproxy' ? lower : 'ini'
  }
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base === 'containerfile') return 'dockerfile'
  if (
    base.endsWith('.sh') ||
    base.endsWith('.bash') ||
    base.endsWith('.zsh') ||
    base.endsWith('.ksh') ||
    base.endsWith('.fish') ||
    base.endsWith('.ash') ||
    base.endsWith('.dash') ||
    /^\.(bashrc|bash_profile|bash_aliases|bash_logout|zshrc|zshenv|zprofile|zlogin|zlogout|profile|shrc|kshrc|envrc)$/.test(base)
  ) {
    return 'shellscript'
  }
  if (lower === 'ts') return 'typescript'
  if (lower === 'js') return 'javascript'
  if (lower === 'py') return 'python'
  if (lower === 'rs') return 'rust'
  if (lower === 'md') return 'markdown'
  if (lower === 'sh' || lower === 'bash' || lower === 'zsh' || lower === 'ksh' || lower === 'fish' || lower === 'ash' || lower === 'shell') {
    return 'shellscript'
  }
  if (lower === 'ps1' || lower === 'psm1' || lower === 'psd1' || lower === 'pwsh' || lower === 'powershell') {
    return 'powershell'
  }
  if (lower === 'bat' || lower === 'cmd' || lower === 'batch' || lower === 'dos' || lower === 'btm') {
    return 'bat'
  }
  if (lower === 'vbs' || lower === 'vbe' || lower === 'vbscript') {
    return 'vbscript'
  }
  if (lower === 'wsf') return 'wsf'
  if (lower === 'cfg' || lower === 'conf' || lower === 'inf' || lower === 'reg' || lower === 'properties') return 'ini'
  if (lower === 'out' || lower === 'err' || lower === 'syslog') return 'log'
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
  const regexes: TriviaScan['regexes'] = []
  const maskedIntervals: Array<[number, number]> = []
  const bracePairs = new Map<number, number>()
  const openStack: Array<{ ch: string; pos: number }> = []

  const len = Math.min(text.length, MAX_DEEP_ANALYZE_CHARS)
  const useHash = HASH_COMMENT_LANG_SET.has(langId)
  const useDash = DASH_COMMENT_LANG_SET.has(langId)
  const useSlash = SLASH_COMMENT_LANG_SET.has(langId)
  const isPython = langId === 'python'
  const isRust = langId === 'rust'
  const isPowerShell = langId === 'powershell'
  const isShell = langId === 'shellscript'
  const isVBScript = langId === 'vbscript'
  const isBatch = langId === 'bat'
  const isJsFamily =
    langId === 'javascript' ||
    langId === 'javascriptreact' ||
    langId === 'typescript' ||
    langId === 'typescriptreact'
  const isMarkup = langId === 'html' || langId === 'xml' || langId === 'svg' || langId === 'wsf'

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

  /** Scans PowerShell double-quoted body until closing delimiter, masking literal segments while leaving `$var`, `$scope:var`, `${var}`, and `$(...)` unmasked! */
  const scanPowerShellDoubleBody = (start: number, isHere: boolean): number => {
    let segStart = start
    let k = start
    while (k < len) {
      if (isHere) {
        if ((k === 0 || text[k - 1] === '\n') && text.startsWith('"@', k)) {
          const after = text[k + 2]
          if (after === undefined || after === '\r' || after === '\n' || after === ' ' || after === '\t') {
            k += 2
            pushMask(segStart, k)
            return k
          }
        }
      } else {
        if (text[k] === '"') {
          if (text[k + 1] === '"') {
            k += 2
            continue
          }
          k++
          pushMask(segStart, k)
          return k
        }
      }
      if (text[k] === '`') {
        k += 2
        continue
      }
      if (text[k] === '$') {
        if (text[k + 1] === '(') {
          // Un-mask subexpression `$(...)`
          pushMask(segStart, k + 2)
          let depth = 1
          let p = k + 2
          while (p < len && depth > 0) {
            if (text[p] === '`') {
              p += 2
              continue
            }
            if (text[p] === '(') depth++
            else if (text[p] === ')') depth--
            else if (text[p] === "'") {
              p++
              while (p < len) {
                if (text[p] === "'" && text[p + 1] === "'") { p += 2; continue }
                if (text[p] === "'") { p++; break }
                p++
              }
              continue
            } else if (text[p] === '"') {
              p++
              while (p < len) {
                if (text[p] === '`') { p += 2; continue }
                if (text[p] === '"') { p++; break }
                p++
              }
              continue
            }
            p++
          }
          segStart = Math.max(k + 2, p - 1)
          k = p
          continue
        }
        const braced = /^\$\{([^}\r\n]+)\}/.exec(text.slice(k, Math.min(len, k + 80)))
        if (braced) {
          pushMask(segStart, k + 2)
          segStart = k + 2 + braced[1].length
          k += braced[0].length
          continue
        }
        const scopedOrPlain = /^\$(?:([A-Za-z_][A-Za-z0-9_]*):)?([A-Za-z_][A-Za-z0-9_]*)/.exec(
          text.slice(k, Math.min(len, k + 80))
        )
        if (scopedOrPlain) {
          pushMask(segStart, k)
          segStart = k + scopedOrPlain[0].length
          k = segStart
          continue
        }
      }
      k++
    }
    pushMask(segStart, k)
    return k
  }

  /** Scans Shell double-quoted string `"..."`, masking literal text while leaving `$var`, `${var...}`, and `$(...)` unmasked! */
  const scanShellDoubleBody = (start: number): number => {
    let segStart = start
    let k = start
    while (k < len) {
      if (text[k] === '\\') {
        k += 2
        continue
      }
      if (text[k] === '"') {
        k++
        pushMask(segStart, k)
        return k
      }
      if (text[k] === '$') {
        if (text[k + 1] === '(') {
          pushMask(segStart, k + 2)
          let depth = 1
          let p = k + 2
          while (p < len && depth > 0) {
            if (text[p] === '\\') { p += 2; continue }
            if (text[p] === '(') depth++
            else if (text[p] === ')') depth--
            p++
          }
          segStart = Math.max(k + 2, p - 1)
          k = p
          continue
        }
        if (text[k + 1] === '{') {
          const closeBrace = text.indexOf('}', k + 2)
          if (closeBrace !== -1 && closeBrace - k < 160) {
            // Leave `${var}` variable name unmasked
            const inner = text.slice(k + 2, closeBrace)
            const vm = /^[#!]?([A-Za-z_][A-Za-z0-9_]*)/.exec(inner)
            if (vm) {
              const nameRel = inner.indexOf(vm[1])
              pushMask(segStart, k + 2 + nameRel)
              segStart = k + 2 + nameRel + vm[1].length
            }
            k = closeBrace + 1
            continue
          }
        }
        const vm = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(k, Math.min(len, k + 80)))
        if (vm) {
          pushMask(segStart, k)
          segStart = k + vm[0].length
          k = segStart
          continue
        }
      }
      k++
    }
    pushMask(segStart, k)
    return k
  }

  let i = 0
  while (i < len) {
    const ch = text[i]

    // HTML / XML / SVG / WSF / Markdown comments `<!-- ... -->`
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

    // PowerShell `<# ... #>` block comment
    if (isPowerShell && ch === '<' && text[i + 1] === '#') {
      const endIdx = text.indexOf('#>', i + 2)
      const end = endIdx === -1 ? len : endIdx + 2
      const startLine = state.doc.lineAt(i).number
      const endLine = state.doc.lineAt(Math.min(end, len)).number
      comments.push({ from: i, to: end, startLine, endLine, raw: text.slice(i, end) })
      pushMask(i, end)
      i = end
      continue
    }

    // PowerShell here-strings `@"..."@` and `@'...'@`
    if (isPowerShell && ch === '@' && (text[i + 1] === '"' || text[i + 1] === "'")) {
      const q = text[i + 1]
      const restLineEnd = text.indexOf('\n', i + 2)
      const afterHere = restLineEnd === -1 ? text.slice(i + 2) : text.slice(i + 2, restLineEnd)
      if (/^[ \t\r]*$/.test(afterHere)) {
        const strStart = i
        if (q === "'") {
          const closeRe = /\r?\n'@(?=[ \t]*(?:\r?\n|$))/g
          closeRe.lastIndex = i + 2
          const cm = closeRe.exec(text)
          const end = cm ? cm.index + cm[0].length : len
          strings.push({ from: strStart, to: end, quote: "@'" })
          pushMask(strStart, end)
          i = end
        } else {
          const bodyStart = restLineEnd === -1 ? len : restLineEnd + 1
          pushMask(strStart, bodyStart)
          const end = scanPowerShellDoubleBody(bodyStart, true)
          strings.push({ from: strStart, to: end, quote: '@"' })
          i = end
        }
        prevNonSpaceChar = q
        continue
      }
    }

    // VBScript `'` and `REM` line comments + `""` string escaping (NEVER treat `'` as string!)
    if (isVBScript) {
      if (ch === "'") {
        const nl = text.indexOf('\n', i + 1)
        const end = nl === -1 ? len : nl
        const lineNum = state.doc.lineAt(i).number
        comments.push({ from: i, to: end, startLine: lineNum, endLine: lineNum, raw: text.slice(i, end) })
        pushMask(i, end)
        i = end
        continue
      }
      if (
        (ch === 'r' || ch === 'R') &&
        (prevNonSpaceChar === '' || prevNonSpaceChar === ':' || prevNonSpaceChar === '\n') &&
        /^rem(?=$|[\s:\r\n])/i.test(text.slice(i, i + 6))
      ) {
        const nl = text.indexOf('\n', i + 3)
        const end = nl === -1 ? len : nl
        const lineNum = state.doc.lineAt(i).number
        comments.push({ from: i, to: end, startLine: lineNum, endLine: lineNum, raw: text.slice(i, end) })
        pushMask(i, end)
        i = end
        continue
      }
      if (ch === '"') {
        const strStart = i
        i++
        while (i < len && text[i] !== '\n') {
          if (text[i] === '"') {
            if (text[i + 1] === '"') {
              i += 2
              continue
            }
            i++
            break
          }
          i++
        }
        strings.push({ from: strStart, to: i, quote: '"' })
        pushMask(strStart, i)
        prevNonSpaceChar = '"'
        continue
      }
    }

    // Batch `::` and `REM` line comments, `^` escape, and `"..."` with unmasked `%VAR%`/`!VAR!`
    if (isBatch) {
      if (ch === '^') {
        i += Math.min(2, len - i)
        continue
      }
      if (ch === ':' && text[i + 1] === ':') {
        const lineObj = state.doc.lineAt(i)
        if (/^[ \t]*$/.test(text.slice(lineObj.from, i))) {
          const end = lineObj.to
          comments.push({ from: i, to: end, startLine: lineObj.number, endLine: lineObj.number, raw: text.slice(i, end) })
          pushMask(i, end)
          i = end
          continue
        }
      }
      if (
        (ch === 'r' || ch === 'R') &&
        (prevNonSpaceChar === '' || prevNonSpaceChar === '\n' || prevNonSpaceChar === '@' || prevNonSpaceChar === '&' || prevNonSpaceChar === '|' || prevNonSpaceChar === '(') &&
        /^rem(?=$|[\s/.,;:=])/i.test(text.slice(i, i + 6))
      ) {
        const nl = text.indexOf('\n', i + 3)
        const end = nl === -1 ? len : nl
        const lineNum = state.doc.lineAt(i).number
        comments.push({ from: i, to: end, startLine: lineNum, endLine: lineNum, raw: text.slice(i, end) })
        pushMask(i, end)
        i = end
        continue
      }
      if (ch === '"') {
        const strStart = i
        let segStart = i
        i++
        while (i < len && text[i] !== '\n') {
          if (text[i] === '"') {
            i++
            break
          }
          if (text[i] === '%' || text[i] === '!') {
            const slice80 = text.slice(i, Math.min(len, i + 80))
            const vm =
              text[i] === '%'
                ? /^(?:%{1,2}~[fdpnxsatz$]*(?:\$[A-Za-z0-9_]+:)?[0-9*A-Za-z]|%%[A-Za-z]|%[0-9*]|%([A-Za-z_][A-Za-z0-9_.-]*)(?::[^%\r\n]+)?%)/i.exec(slice80)
                : /^!([A-Za-z_][A-Za-z0-9_.-]*)(?::[^!\r\n]+)?!/.exec(slice80)
            if (vm) {
              pushMask(segStart, i)
              segStart = i + vm[0].length
              i = segStart
              continue
            }
          }
          i++
        }
        pushMask(segStart, i)
        strings.push({ from: strStart, to: i, quote: '"' })
        prevNonSpaceChar = '"'
        continue
      }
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

    // `#` line comments (in shell, only when not `$#` / `${#...}` or mid-word)
    if (useHash && ch === '#') {
      const prevRaw = i > 0 ? text[i - 1] : ''
      if (isShell && prevRaw !== '' && !/[\s;|&()]/.test(prevRaw)) {
        i++
        continue
      }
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

    // PowerShell multiline single/double-quoted strings (backtick escape + unmasked interpolation!)
    if (isPowerShell && (ch === '"' || ch === "'")) {
      const strStart = i
      if (ch === "'") {
        i++
        while (i < len) {
          if (text[i] === "'") {
            if (text[i + 1] === "'") {
              i += 2
              continue
            }
            i++
            break
          }
          i++
        }
        strings.push({ from: strStart, to: i, quote: "'" })
        pushMask(strStart, i)
      } else {
        pushMask(strStart, strStart + 1)
        const end = scanPowerShellDoubleBody(strStart + 1, false)
        strings.push({ from: strStart, to: end, quote: '"' })
        i = end
      }
      prevNonSpaceChar = ch
      continue
    }

    // Shell double-quoted strings with unmasked `$var` / `${...}` / `$(...)`
    if (isShell && ch === '"') {
      const strStart = i
      pushMask(strStart, strStart + 1)
      const end = scanShellDoubleBody(strStart + 1)
      strings.push({ from: strStart, to: end, quote: '"' })
      i = end
      prevNonSpaceChar = '"'
      continue
    }

    // Standard single/double quoted strings (skip VBScript `'`, already handled above)
    if ((ch === '"' || ch === "'") && !(isVBScript && ch === "'")) {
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
        if (text[i] === '\\' && !(isShell && q === "'")) {
          i += 2
          continue
        }
        if (text[i] === q) {
          i++
          break
        }
        if (text[i] === '\n' && !isMarkup && !(isShell && q === "'")) break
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
        regexes.push({ from: regStart, to: i })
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

    if (ch === '\n') {
      prevNonSpaceChar = '\n'
      prevWord = ''
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      prevNonSpaceChar = ch
      prevWord = ''
    }
    i++
  }

  return { comments, strings, regexes, maskedIntervals, bracePairs }
}

// ── Docstring Extraction & Parsing ───────────────────────────────────────────

export function parseDocCommentText(raw: string): ParsedDocComment {
  const cleanedLines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      let s = line.trim()
      if (s.startsWith('<#')) s = s.slice(2)
      if (s.endsWith('#>')) s = s.slice(0, -2)
      if (s.startsWith('/**')) s = s.slice(3)
      else if (s.startsWith('/*')) s = s.slice(2)
      if (s.endsWith('*/')) s = s.slice(0, -2)
      s = s.trim()
      if (s.startsWith('///') || s.startsWith('//!')) s = s.slice(3)
      else if (s.startsWith('*')) s = s.slice(1)
      else if (s.startsWith('#')) s = s.slice(1)
      else if (s.startsWith('--')) s = s.slice(2)
      else if (s.startsWith("'")) s = s.slice(1)
      if (s.startsWith('"""') || s.startsWith("'''")) s = s.slice(3)
      if (s.endsWith('"""') || s.endsWith("'''")) s = s.slice(0, -3)
      return s.trim()
    })

  const summaryLines: string[] = []
  const params: Record<string, string> = {}
  let returns: string | undefined
  let throwsDoc: string | undefined
  let deprecated: boolean | string | undefined
  let section: 'none' | 'args' | 'returns' | 'throws' | 'ps-synopsis' | 'ps-desc' | 'ps-param' | 'ps-outputs' | 'ps-skip' = 'none'
  let psActiveParam = ''

  for (const line of cleanedLines) {
    if (!line) {
      if (
        (section === 'none' || section === 'ps-synopsis' || section === 'ps-desc') &&
        summaryLines.length > 0 &&
        summaryLines[summaryLines.length - 1] !== ''
      ) {
        summaryLines.push('')
      }
      continue
    }

    // PowerShell comment-based help directives (.SYNOPSIS, .DESCRIPTION, .PARAMETER Name, .OUTPUTS, .EXAMPLE, .NOTES)
    const psDir = /^\.(SYNOPSIS|DESCRIPTION|PARAMETER|OUTPUTS|INPUTS|EXAMPLE|NOTES|LINK|COMPONENT|ROLE|FUNCTIONALITY)\b(?:\s+(.*))?$/i.exec(line)
    if (psDir) {
      const tag = psDir[1].toUpperCase()
      const rest = (psDir[2] ?? '').trim()
      if (tag === 'SYNOPSIS') {
        section = 'ps-synopsis'
        if (rest) summaryLines.push(rest)
      } else if (tag === 'DESCRIPTION') {
        section = 'ps-desc'
        if (rest) summaryLines.push(rest)
      } else if (tag === 'PARAMETER') {
        section = 'ps-param'
        psActiveParam = rest.replace(/^\$/, '').split(/\s+/)[0] || ''
      } else if (tag === 'OUTPUTS') {
        section = 'ps-outputs'
        if (rest) returns = returns ? `${returns} ${rest}` : rest
      } else {
        section = 'ps-skip'
      }
      continue
    }

    if (section === 'ps-skip') continue
    if (section === 'ps-param' && psActiveParam) {
      params[psActiveParam] = params[psActiveParam] ? `${params[psActiveParam]} ${line}` : line
      continue
    }
    if (section === 'ps-outputs') {
      returns = returns ? `${returns} ${line}` : line
      continue
    }
    if (section === 'ps-synopsis' || section === 'ps-desc') {
      summaryLines.push(line)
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

    // JSDoc @throws / @exception / Sphinx :raises:
    const throwsMatch = /^(?:@throws|@exception|:raises(?:\s+[\w.]+)?:)\s*(?:\{([^}]*)\}\s*)?(.*)$/i.exec(line)
    if (throwsMatch) {
      const tType = throwsMatch[1]?.trim()
      const tBody = throwsMatch[2]?.trim()
      const combined = [tType, tBody].filter(Boolean).join(' — ')
      if (combined) throwsDoc = throwsDoc ? `${throwsDoc}; ${combined}` : combined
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
    if (/^(?:Raises|Throws):$/i.test(line)) {
      section = 'throws'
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
    if (section === 'throws') {
      throwsDoc = throwsDoc ? `${throwsDoc} ${line}` : line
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
    throws: throwsDoc,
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

  // PowerShell booleans & null (`$true`, `$false`, `$null`) and collections (`@(...)`, `@{...}`)
  if (langId === 'powershell') {
    const lowerPs = rhs.toLowerCase()
    if (lowerPs === '$true' || lowerPs === '$false') return { type: 'bool', valuePreview: rhs }
    if (lowerPs === '$null') return { type: 'null', valuePreview: rhs }
    if (rhs.startsWith('@(') && rhs.endsWith(')')) {
      return { type: 'Array', valuePreview: rhs.length <= 44 ? rhs : '@(…)' }
    }
    if (rhs.startsWith('@{') && rhs.endsWith('}')) {
      return { type: 'Hashtable', valuePreview: rhs.length <= 44 ? rhs : '@{…}' }
    }
    const newObjM = /^New-Object\s+(?:-TypeName\s+)?["']?([A-Za-z_][A-Za-z0-9_.]*)["']?/i.exec(rhs)
    if (newObjM) {
      return { type: newObjM[1], valuePreview: rhs.length <= 44 ? rhs : `New-Object ${newObjM[1]}` }
    }
    const psNewM = /^\[([A-Za-z_][A-Za-z0-9_.]*(?:\[[^\]]*\])?)\]::new\s*\(/i.exec(rhs)
    if (psNewM) {
      return { type: psNewM[1], valuePreview: rhs.length <= 44 ? rhs : `[${psNewM[1]}]::new(…)` }
    }
    if (/^\[(?:System\.)?IO\.Path\]::(?:Combine|GetFileName|GetDirectoryName|GetExtension|GetFullPath|ChangeExtension)\s*\(/i.test(rhs)) {
      return { type: 'string', valuePreview: rhs.length <= 44 ? rhs : null }
    }
  }

  // Quoted string / bytes
  if (
    (rhs.startsWith('"') && rhs.endsWith('"')) ||
    (rhs.startsWith("'") && rhs.endsWith("'")) ||
    (rhs.startsWith('`') && rhs.endsWith('`')) ||
    (/^[frbu]{1,2}["']/i.test(rhs) && (rhs.endsWith('"') || rhs.endsWith("'")))
  ) {
    const preview = rhs.length > 48 ? `${rhs.slice(0, 45)}…${rhs[rhs.length - 1]}` : rhs
    const isPyBytes = langId === 'python' && /^[rb]{1,2}["']/i.test(rhs) && rhs.toLowerCase().includes('b') && !rhs.startsWith('"') && !rhs.startsWith("'")
    const strType = langId === 'rust' ? '&str' : langId === 'python' ? (isPyBytes ? 'bytes' : 'str') : 'string'
    return { type: strType, valuePreview: preview }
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

  // Object / Record / Dict / Python Set
  if (rhs.startsWith('{') && rhs.endsWith('}')) {
    const inner = rhs.slice(1, -1).trim()
    if (!inner) {
      return { type: langId === 'python' ? 'dict' : 'Record', valuePreview: '{}' }
    }
    const parts = splitTopLevelCommas(inner)
    if (langId === 'python' && parts.every((p) => !p.includes(':'))) {
      return {
        type: 'set',
        valuePreview: `{ ${parts.length} item${parts.length === 1 ? '' : 's'} }`
      }
    }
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

  // Python tuple literals, stdlib attributes, and constructors (`os.environ`, `Path(...)`, `open(...)`, `re.compile(...)`, `dict()`, `set()`, `ClassName(...)`)
  if (langId === 'python') {
    if (rhs.startsWith('(') && rhs.endsWith(')') && splitTopLevelCommas(rhs.slice(1, -1)).length >= 2) {
      return { type: 'tuple', valuePreview: rhs.length <= 44 ? rhs : '(…)' }
    }
    if (rhs === 'os.environ') return { type: 'os._Environ', valuePreview: 'os.environ' }
    if (/^os\.environ\.copy\s*\(\s*\)$/.test(rhs)) return { type: 'dict[str, str]', valuePreview: rhs }
    if (rhs === 'os.path') return { type: 'os.path', valuePreview: 'os.path' }
    if (rhs === 'sys.stdout' || rhs === 'sys.stderr' || rhs === 'sys.stdin') return { type: 'TextIO', valuePreview: rhs }
    if (rhs === 'sys.argv') return { type: 'list[str]', valuePreview: 'sys.argv' }
    if (/^(?:io\.)?open\s*\(/.test(rhs) || /\.open\s*\(/.test(rhs)) {
      return { type: 'TextIO', valuePreview: rhs.length <= 44 ? rhs : 'open(…)' }
    }
    if (/^re\.compile\s*\(/.test(rhs)) {
      return { type: 're.Pattern', valuePreview: rhs.length <= 44 ? rhs : 're.compile(…)' }
    }
    const pyBuiltinCtor = /^(dict|list|set|frozenset|tuple|str|bytes|bytearray|int|float|bool)\s*\(/.exec(rhs)
    if (pyBuiltinCtor) {
      return { type: pyBuiltinCtor[1], valuePreview: rhs.length <= 44 ? rhs : `${pyBuiltinCtor[1]}(…)` }
    }
    const pyCollCtor = /^(?:collections\.)?(defaultdict|deque|OrderedDict|ChainMap)\s*\(/.exec(rhs)
    if (pyCollCtor) {
      return { type: pyCollCtor[1], valuePreview: rhs.length <= 44 ? rhs : `${pyCollCtor[1]}(…)` }
    }
    const pyClassCtor = /^((?:[A-Za-z_]\w*\.)*[A-Z][A-Za-z0-9_]*)\s*\(/.exec(rhs)
    if (pyClassCtor) {
      return { type: pyClassCtor[1], valuePreview: rhs.length <= 44 ? rhs : `${pyClassCtor[1]}(…)` }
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

  if (langId === 'html' || langId === 'xml' || langId === 'svg' || langId === 'wsf') {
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

  if (langId === 'log') {
    analyzeLogDocument(state, addScope, addBinding)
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
    langId === 'jsonl' ||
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

  if (langId === 'powershell') {
    analyzePowerShell(state, fullText, path, trivia, scopes, addScope, addBinding)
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

  if (langId === 'shellscript') {
    analyzeShell(state, fullText, trivia, scopes, addScope, addBinding)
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

  if (langId === 'bat') {
    analyzeBatch(state, fullText, trivia, addScope, addBinding)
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

  if (langId === 'vbscript') {
    analyzeVBScript(state, fullText, trivia, scopes, addScope, addBinding)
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

  // Universal Brace / Code Analyzer (JS/TS/JSX/TSX, Rust, Go, C/C++, Java, C#, PHP, SQL, etc.)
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

// ── Log Document Analyzer ────────────────────────────────────────────────────

function analyzeLogDocument(
  state: EditorState,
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
  const maxLines = Math.min(doc.lines, 15_000)
  let currentErrorScope: ScopeNode | null = null

  for (let ln = 1; ln <= maxLines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= MAX_DEEP_ANALYZE_CHARS) break
    const text = lineObj.text
    const trimmed = text.trim()
    if (!trimmed) continue

    const isFatalOrErr =
      /(?:^|[\s\[(|])(?:FATAL|CRITICAL|CRIT|EMERG|PANIC|ERROR|ERR|SEVERE|Traceback \(most recent call last\):|Unhandled exception)/i.test(
        trimmed
      )
    const isStackFrame =
      /^\s+(?:at\s+|File\s+"|in\s+|\.\.\.\s+\d+\s+more)/i.test(text) || /^Caused by:/i.test(trimmed)

    if (isFatalOrErr) {
      if (currentErrorScope) {
        currentErrorScope.to = Math.max(currentErrorScope.from, lineObj.from - 1)
      }
      const label = trimmed.slice(0, 72)
      currentErrorScope = addScope(0, label, 'section', lineObj.from, lineObj.to, ln, label)
      addBinding({
        name: label,
        kind: 'heading',
        declFrom: lineObj.from,
        declTo: lineObj.to,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: 0,
        bodyScopeId: currentErrorScope.id,
        mutable: false,
        typeAnnotation: /\b(?:FATAL|CRITICAL|PANIC)\b/i.test(trimmed) ? 'FATAL' : 'ERROR',
        inferredType: false,
        valuePreview: null,
        signature: label,
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: false
      })
    } else if (isStackFrame && currentErrorScope) {
      currentErrorScope.to = lineObj.to
    } else if (currentErrorScope) {
      currentErrorScope = null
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

  const countLineBracketDelta = (lineFrom: number, lineText: string): number => {
    let delta = 0
    for (let i = 0; i < lineText.length; i++) {
      const absPos = lineFrom + i
      if (isMaskedOffset(trivia.maskedIntervals, absPos)) continue
      const ch = lineText[i]
      if (ch === '#') break
      if (ch === '(' || ch === '[' || ch === '{') delta++
      else if (ch === ')' || ch === ']' || ch === '}') delta--
    }
    return delta
  }

  const findEnclosingClassScope = (): ScopeNode | null => {
    for (let i = indentStack.length - 1; i >= 0; i--) {
      if (indentStack[i].scope.kind === 'class') return indentStack[i].scope
    }
    return null
  }

  let parenDepth = 0
  let skipUntilLine = 0

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= MAX_DEEP_ANALYZE_CHARS) break
    const text = lineObj.text
    const trimmed = text.trim()

    const lineStartsInParens = parenDepth > 0
    const nextParenDepth = Math.max(0, parenDepth + countLineBracketDelta(lineObj.from, text))
    parenDepth = nextParenDepth

    if (ln <= skipUntilLine) continue
    if (!trimmed || trimmed.startsWith('#')) continue
    if (isMaskedOffset(trivia.maskedIntervals, lineObj.from + (text.length - text.trimStart().length))) {
      continue
    }

    // NEVER pop indentStack or treat `key=value` as local variable declarations while inside `()` / `[]` / `{}`!
    if (lineStartsInParens) continue

    const indent = indentOf(text)
    while (indentStack.length > 0 && indent <= indentStack[indentStack.length - 1].indent) {
      const closed = indentStack.pop()!
      closed.scope.to = Math.max(closed.scope.from, lineObj.from - 1)
    }
    const currentScope = indentStack.length > 0 ? indentStack[indentStack.length - 1].scope : scopes[0]

    // `from pkg.mod import a, b as c` (single-line AND multi-line `from pkg import (\n  A,\n  B,\n)`)
    const fromImp = /^from\s+([A-Za-z0-9_.]+)\s+import\s+(.*)$/.exec(trimmed)
    if (fromImp) {
      const modName = fromImp[1]
      const fromKwPos = text.search(/\bfrom\b/)
      const modIdx = text.indexOf(modName, Math.max(0, fromKwPos + 4))
      if (modIdx >= 0) {
        links.push({
          from: lineObj.from + modIdx,
          to: lineObj.from + modIdx + modName.length,
          target: modName,
          kind: 'import'
        })
      }

      const rhsStartInLine = text.indexOf('import', Math.max(0, modIdx + modName.length)) + 6
      const rhsRaw = fromImp[2].trim()
      let stmtEndPos = lineObj.to
      const importLines: Array<{ lineObj: typeof lineObj; segment: string; segOffset: number }> = []

      if (rhsRaw.startsWith('(') && !rhsRaw.includes(')')) {
        const openIdx = text.indexOf('(', Math.max(0, rhsStartInLine))
        importLines.push({
          lineObj,
          segment: text.slice(openIdx + 1),
          segOffset: openIdx + 1
        })
        for (let k = ln + 1; k <= Math.min(doc.lines, ln + 80); k++) {
          const kl = doc.line(k)
          const closeIdx = kl.text.indexOf(')')
          if (closeIdx >= 0) {
            importLines.push({ lineObj: kl, segment: kl.text.slice(0, closeIdx), segOffset: 0 })
            stmtEndPos = kl.to
            skipUntilLine = k
            break
          }
          importLines.push({ lineObj: kl, segment: kl.text, segOffset: 0 })
          stmtEndPos = kl.to
        }
      } else {
        const cleanRhs = rhsRaw.replace(/#.*$/, '')
        const stripped = cleanRhs.startsWith('(') ? cleanRhs.slice(1).replace(/\)\s*$/, '') : cleanRhs
        const segOff = text.indexOf(stripped, Math.max(0, rhsStartInLine))
        importLines.push({
          lineObj,
          segment: stripped,
          segOffset: Math.max(0, segOff)
        })
      }

      for (const entry of importLines) {
        const noComment = entry.segment.replace(/#.*$/, '')
        let searchCursor = 0
        for (const item of noComment.split(',')) {
          const clean = item.trim()
          if (!clean || clean === '*') continue
          const parts = clean.split(/\s+as\s+/)
          const orig = parts[0].trim()
          const local = (parts[1] || parts[0]).trim()
          if (!/^[A-Za-z_]\w*$/.test(local)) continue
          const relIdx = noComment.indexOf(local, searchCursor)
          if (relIdx >= 0) searchCursor = relIdx + local.length
          const declFrom = entry.lineObj.from + entry.segOffset + Math.max(0, relIdx)
          addBinding({
            name: local,
            kind: 'import',
            declFrom,
            declTo: declFrom + local.length,
            statementFrom: lineObj.from,
            statementTo: stmtEndPos,
            scopeId: currentScope.id,
            mutable: false,
            typeAnnotation: null,
            inferredType: false,
            valuePreview: null,
            signature: `from ${modName} import ${clean}`,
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
      }
      continue
    }

    // `import os, sys as s`
    const impMatch = /^import\s+([^#]+)/.exec(trimmed)
    if (impMatch) {
      const impKwEnd = Math.max(0, text.search(/\bimport\b/) + 6)
      let cursor = impKwEnd
      for (const item of impMatch[1].split(',')) {
        const clean = item.trim()
        if (!clean) continue
        const parts = clean.split(/\s+as\s+/)
        const modName = parts[0].trim()
        const local = (parts[1] || modName.split('.')[0]).trim()
        const modIdx = text.indexOf(modName, cursor)
        if (modIdx >= 0) {
          links.push({
            from: lineObj.from + modIdx,
            to: lineObj.from + modIdx + modName.length,
            target: modName,
            kind: 'import'
          })
          cursor = modIdx + modName.length
        }
        if (!/^[A-Za-z_]\w*$/.test(local)) continue
        const posInLine = text.indexOf(local, Math.max(impKwEnd, modIdx))
        if (posInLine >= 0) cursor = Math.max(cursor, posInLine + local.length)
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
        exported: !clsName.startsWith('_'),
        visibility: clsName.startsWith('_') ? 'private' : 'public'
      })
      declaredByScope.get(currentScope.id)?.add(clsName)
      continue
    }

    // `def fn(a: int, b = 1) -> str:` (supports multi-line parameter lists!)
    const defMatch = /^(async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed)
    if (defMatch) {
      const isAsync = !!defMatch[1]
      const fnName = defMatch[2]
      const nameIdx = text.indexOf(fnName)
      const openParenOffset = lineObj.from + text.indexOf('(', nameIdx)
      const closeParenOffset = trivia.bracePairs.get(openParenOffset) ?? lineObj.to
      const closeLineObj = doc.lineAt(Math.min(doc.length, closeParenOffset))
      const afterClose = fullText.slice(closeParenOffset + 1, closeLineObj.to)
      const retMatch = /^\s*->\s*([^:]+):/.exec(afterClose)
      const returnType = retMatch ? retMatch[1].trim() : null

      const isMethod = currentScope.kind === 'class'
      const sc = addScope(
        currentScope.id,
        fnName,
        isMethod ? 'method' : 'function',
        lineObj.from,
        doc.length,
        ln,
        fullText.slice(lineObj.from, closeLineObj.to).replace(/\s+/g, ' ').trim()
      )
      declaredByScope.set(sc.id, new Set())
      indentStack.push({ indent, scope: sc })
      if (closeLineObj.number > ln) skipUntilLine = closeLineObj.number

      // Inspect preceding decorators for @staticmethod / @classmethod
      let isStatic = false
      for (let dln = ln - 1; dln >= Math.max(1, ln - 5); dln--) {
        const dt = doc.line(dln).text.trim()
        if (!dt.startsWith('@')) break
        if (/^@(?:staticmethod|classmethod)\b/.test(dt)) isStatic = true
      }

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
        kind: isMethod ? 'method' : 'function',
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
        exported: currentScope.id === 0 && !fnName.startsWith('_'),
        containerName: isMethod ? currentScope.name : undefined,
        isAsync,
        isStatic,
        visibility: fnName.startsWith('__') && !fnName.endsWith('__') ? 'private' : fnName.startsWith('_') ? 'protected' : 'public',
        throwsDoc: parsedDoc?.throws ?? null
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

    // `for x in items:` or `for k, v in items:`
    const forMatch = /^(?:async\s+)?for\s+([A-Za-z_][\w,\s()]*?)\s+in\b/.exec(trimmed)
    if (forMatch) {
      const scopeVars = declaredByScope.get(currentScope.id)
      const searchBase = text.indexOf('for') + 3
      let cur = searchBase
      for (const rawTarget of forMatch[1].replace(/[()]/g, '').split(',')) {
        const vName = rawTarget.trim()
        if (!/^[A-Za-z_]\w*$/.test(vName) || RESERVED_WORDS.has(vName)) continue
        const idx = text.indexOf(vName, cur)
        if (idx >= 0) cur = idx + vName.length
        if (scopeVars && !scopeVars.has(vName)) {
          addBinding({
            name: vName,
            kind: 'variable',
            declFrom: lineObj.from + Math.max(0, idx),
            declTo: lineObj.from + Math.max(0, idx) + vName.length,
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
      }
      continue
    }

    // `with ctx() as name:` (supports multiple `with a() as x, b() as y:` and infers context types like `open(...)` -> `TextIO`)
    if (/^(?:async\s+)?with\b/.test(trimmed)) {
      const scopeVars = declaredByScope.get(currentScope.id)
      const asRe = /([^,:]+?)\bas\s+([A-Za-z_]\w*)\b/g
      let am: RegExpExecArray | null
      while ((am = asRe.exec(text)) !== null) {
        const vName = am[2]
        if (RESERVED_WORDS.has(vName)) continue
        const namePos = am.index + am[0].lastIndexOf(vName)
        if (isMaskedOffset(trivia.maskedIntervals, lineObj.from + namePos)) continue
        if (scopeVars && !scopeVars.has(vName)) {
          scopeVars.add(vName)
          const ctxExpr = am[1].replace(/^\s*(?:async\s+)?with\s+/, '').trim()
          const inf = inferInitializerTypeAndValue(ctxExpr, 'python')
          addBinding({
            name: vName,
            kind: 'variable',
            declFrom: lineObj.from + namePos,
            declTo: lineObj.from + namePos + vName.length,
            statementFrom: lineObj.from,
            statementTo: lineObj.to,
            scopeId: currentScope.id,
            mutable: true,
            typeAnnotation: inf.type,
            inferredType: true,
            valuePreview: inf.valuePreview,
            signature: trimmed,
            parameters: [],
            docComment: null,
            parsedDoc: null,
            deprecated: false,
            exported: false
          })
        }
      }
      continue
    }

    // `except SomeError as err:`
    const exceptMatch = /^except\b[^#]*\bas\s+([A-Za-z_]\w*)\s*:/.exec(trimmed)
    if (exceptMatch) {
      const errName = exceptMatch[1]
      const scopeVars = declaredByScope.get(currentScope.id)
      const nameIdx = text.lastIndexOf(errName)
      const errTypeMatch = /^except\s+([^#\n]+?)\s+as\b/.exec(trimmed)
      if (scopeVars && !scopeVars.has(errName) && nameIdx >= 0) {
        scopeVars.add(errName)
        addBinding({
          name: errName,
          kind: 'variable',
          declFrom: lineObj.from + nameIdx,
          declTo: lineObj.from + nameIdx + errName.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: currentScope.id,
          mutable: true,
          typeAnnotation: errTypeMatch ? errTypeMatch[1].trim() : 'BaseException',
          inferredType: !errTypeMatch,
          valuePreview: null,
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

    // `self.attr = rhs` / `self.attr: Type = rhs` inside class methods
    const selfAttrMatch = /^self\.([A-Za-z_]\w*)\s*(?::\s*([^=]+?))?\s*=\s*(?!=)(.+)$/.exec(trimmed)
    if (selfAttrMatch) {
      const classScope = findEnclosingClassScope()
      if (classScope) {
        const propName = selfAttrMatch[1]
        const classVars = declaredByScope.get(classScope.id)
        if (classVars && !classVars.has(`self.${propName}`)) {
          classVars.add(`self.${propName}`)
          const attrIdx = text.indexOf(`self.${propName}`) + 5
          const explicitType = selfAttrMatch[2]?.trim() || null
          const rhs = selfAttrMatch[3].replace(/\s+#.*$/, '').trim()
          const inf = inferInitializerTypeAndValue(rhs, 'python')
          addBinding({
            name: propName,
            kind: 'property',
            declFrom: lineObj.from + attrIdx,
            declTo: lineObj.from + attrIdx + propName.length,
            statementFrom: lineObj.from,
            statementTo: lineObj.to,
            scopeId: classScope.id,
            mutable: true,
            typeAnnotation: explicitType ?? inf.type,
            inferredType: !explicitType && !!inf.type,
            valuePreview: inf.valuePreview,
            signature: trimmed,
            parameters: [],
            docComment: null,
            parsedDoc: null,
            deprecated: false,
            exported: !propName.startsWith('_'),
            containerName: classScope.name,
            visibility: propName.startsWith('__') ? 'private' : propName.startsWith('_') ? 'protected' : 'public'
          })
        }
      }
      continue
    }

    // Tuple unpacking assignment `a, b = expr` (outside parens)
    const tupleAssign = /^([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)+)\s*=\s*(?!=)(.+)$/.exec(trimmed)
    if (tupleAssign) {
      const scopeVars = declaredByScope.get(currentScope.id)!
      let cur = text.length - text.trimStart().length
      for (const rawName of tupleAssign[1].split(',')) {
        const vName = rawName.trim()
        if (!/^[A-Za-z_]\w*$/.test(vName) || RESERVED_WORDS.has(vName)) continue
        const idx = text.indexOf(vName, cur)
        if (idx >= 0) cur = idx + vName.length
        if (!scopeVars.has(vName)) {
          scopeVars.add(vName)
          addBinding({
            name: vName,
            kind: currentScope.kind === 'class' ? 'property' : 'variable',
            declFrom: lineObj.from + Math.max(0, idx),
            declTo: lineObj.from + Math.max(0, idx) + vName.length,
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
            exported: currentScope.id === 0 && !vName.startsWith('_'),
            containerName: currentScope.kind === 'class' ? currentScope.name : undefined
          })
        }
      }
      continue
    }

    // Variable / Constant assignment `name: Type = rhs` or `name = rhs`
    const assignMatch = /^([A-Za-z_]\w*)\s*(?::\s*([^=]+?))?\s*=\s*(?!=)(.+)$/.exec(trimmed)
    if (assignMatch) {
      const vName = assignMatch[1]
      if (RESERVED_WORDS.has(vName)) continue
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
          exported: currentScope.id === 0 && !vName.startsWith('_'),
          containerName: currentScope.kind === 'class' ? currentScope.name : undefined
        })
      }
      continue
    }

    // Type-only variable or dataclass field annotation `name: Type` (without `=`)
    const annOnlyMatch = /^([A-Za-z_]\w*)\s*:\s*([^=#:\r\n]+?)(?:\s*#.*)?$/.exec(trimmed)
    if (annOnlyMatch) {
      const vName = annOnlyMatch[1]
      const typeStr = annOnlyMatch[2].trim()
      if (!RESERVED_WORDS.has(vName) && typeStr && !/^(?:else|finally|try|match|case)$/.test(vName)) {
        const scopeVars = declaredByScope.get(currentScope.id)!
        if (!scopeVars.has(vName)) {
          scopeVars.add(vName)
          const idx = text.indexOf(vName)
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
            typeAnnotation: typeStr,
            inferredType: false,
            valuePreview: null,
            signature: `${vName}: ${typeStr}`,
            parameters: [],
            docComment: preDoc.docComment,
            parsedDoc: preDoc.parsedDoc,
            deprecated: preDoc.deprecated,
            exported: currentScope.id === 0 && !vName.startsWith('_'),
            containerName: currentScope.kind === 'class' ? currentScope.name : undefined
          })
        }
      }
    }
  }
}

// ── Dedicated PowerShell Analyzer ────────────────────────────────────────────

function parsePowerShellParamBlock(
  rawParams: string,
  openParenOffset: number,
  parsedDoc: ParsedDocComment | null
): Array<SymbolParameter & { from: number; to: number }> {
  if (!rawParams.trim()) return []
  const out: Array<SymbolParameter & { from: number; to: number }> = []

  // Split top-level commas respecting `(...)`, `[...]`, `{...}`, strings
  let depth = 0
  let quote: '"' | "'" | null = null
  let segStart = 0
  const segments: Array<{ raw: string; relOffset: number }> = []

  for (let i = 0; i <= rawParams.length; i++) {
    const c = rawParams[i]
    if (i === rawParams.length || (c === ',' && depth === 0 && !quote)) {
      const slice = rawParams.slice(segStart, i)
      const lead = slice.length - slice.trimStart().length
      const trimmed = slice.trim()
      if (trimmed) segments.push({ raw: trimmed, relOffset: segStart + lead })
      segStart = i + 1
      continue
    }
    if (quote) {
      if (quote === '"' && c === '`') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") { quote = c; continue }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1)
  }

  for (const seg of segments) {
    // Strip leading comments & `[Attribute(...)]` decorators while capturing final `[Type]`
    const varMatch = /\$([A-Za-z_][A-Za-z0-9_]*)/.exec(seg.raw)
    if (!varMatch) continue
    const name = varMatch[1]
    const dollarIdx = varMatch.index
    const beforeVar = seg.raw.slice(0, dollarIdx)
    const afterVar = seg.raw.slice(dollarIdx + varMatch[0].length)

    // Pick the type annotation immediately before `$name` (e.g. `[string]`, `[int[]]`, `[switch]`)
    const typeMatches = [...beforeVar.matchAll(/\[([A-Za-z_][A-Za-z0-9_.]*(?:\[\])*)\]/g)]
    const typeAnnotation = typeMatches.length > 0 ? typeMatches[typeMatches.length - 1][1] : undefined

    const eqMatch = /^\s*=\s*([^\r\n]+)/.exec(afterVar)
    const defaultValue = eqMatch ? eqMatch[1].replace(/\s+#.*$/, '').trim() : undefined

    const docLookup =
      parsedDoc?.params[name] ??
      Object.entries(parsedDoc?.params ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1]

    const absFrom = openParenOffset + 1 + seg.relOffset + dollarIdx + 1
    out.push({
      name,
      type: typeAnnotation,
      defaultValue,
      doc: docLookup,
      from: absFrom,
      to: absFrom + name.length
    })
  }
  return out
}

function analyzePowerShell(
  state: EditorState,
  fullText: string,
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
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding
): void {
  const doc = state.doc
  const len = Math.min(fullText.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = fullText.slice(0, len)
  const isModule = path.toLowerCase().endsWith('.psm1')

  // Check explicit `Export-ModuleMember` names if present
  const exportedMembers = new Set<string>()
  const exportRe = /\bExport-ModuleMember\b[^\r\n]*/gi
  let em: RegExpExecArray | null
  while ((em = exportRe.exec(slice)) !== null) {
    if (isMaskedOffset(trivia.maskedIntervals, em.index)) continue
    for (const tok of em[0].matchAll(/\b([A-Za-z_][\w-]*)\b/g)) {
      exportedMembers.add(tok[1].toLowerCase())
    }
  }

  // 1. Build `{ ... }` scopes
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
    // Skip hashtable literals `@{ ... }`
    if (openPos > 0 && fullText[openPos - 1] === '@') continue

    const lookbackStart = Math.max(0, openPos - 260)
    const beforeRaw = fullText.slice(lookbackStart, openPos)
    const lastBoundary = Math.max(
      beforeRaw.lastIndexOf(';'),
      beforeRaw.lastIndexOf('{'),
      beforeRaw.lastIndexOf('}'),
      beforeRaw.lastIndexOf('#>') >= 0 ? beforeRaw.lastIndexOf('#>') + 1 : -1
    )
    const rawSegment = beforeRaw.slice(lastBoundary + 1)
    const segLines = rawSegment.split('\n')
    let keepFromLine = segLines.length - 1
    let parenBal = 0
    for (let li = segLines.length - 1; li >= 0; li--) {
      const lnTxt = segLines[li].replace(/#.*$/, '')
      for (let ci = lnTxt.length - 1; ci >= 0; ci--) {
        if (lnTxt[ci] === ')') parenBal++
        else if (lnTxt[ci] === '(') parenBal--
      }
      keepFromLine = li
      if (parenBal <= 0 && lnTxt.trim().length > 0) break
    }
    const headerSlice = segLines.slice(keepFromLine).join('\n')
    const headerRaw = headerSlice.replace(/#[^\n]*/g, '').replace(/\s+/g, ' ').trim()

    let kind: ScopeKind = 'block'
    let name = 'block'
    let m: RegExpExecArray | null

    if ((m = /\bclass\s+([A-Za-z_]\w*)/i.exec(headerRaw))) {
      kind = 'class'
      name = m[1]
    } else if ((m = /\benum\s+([A-Za-z_]\w*)/i.exec(headerRaw))) {
      kind = 'class'
      name = m[1]
    } else if ((m = /\b(?:function|filter|workflow)\s+(?:(?:global|script|local|private):)?([A-Za-z_][\w-]*)/i.exec(headerRaw))) {
      kind = 'function'
      name = m[1]
    } else if (
      parent.kind === 'class' &&
      (m = /([A-Za-z_]\w*)\s*\([^)]*\)\s*$/.exec(headerRaw))
    ) {
      kind = 'method'
      name = m[1]
    }

    const headerStartPos = lookbackStart + lastBoundary + 1 + (rawSegment.length - headerSlice.length)
    const firstNonWsRel = fullText.slice(headerStartPos, openPos + 1).search(/\S/)
    const actualHeaderPos = firstNonWsRel >= 0 ? headerStartPos + firstNonWsRel : openPos
    const headerLine = doc.lineAt(Math.min(doc.length, actualHeaderPos)).number
    const headerLineText = doc.line(headerLine).text.trim()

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

  const findBodyHelpComment = (bodyOpen: number, bodyClose: number): { docComment: string | null; parsedDoc: ParsedDocComment | null } => {
    for (const c of trivia.comments) {
      if (c.from > bodyOpen && c.to < bodyClose && c.raw.trimStart().startsWith('<#')) {
        const between = fullText.slice(bodyOpen + 1, c.from).trim()
        if (!between) {
          const parsed = parseDocCommentText(c.raw)
          return { docComment: parsed.summary || c.raw, parsedDoc: parsed }
        }
        break
      }
    }
    return { docComment: null, parsedDoc: null }
  }

  const declaredVarsByScope = new Map<number, Set<string>>()
  const markDeclared = (scopeId: number, name: string): boolean => {
    let set = declaredVarsByScope.get(scopeId)
    if (!set) {
      set = new Set()
      declaredVarsByScope.set(scopeId, set)
    }
    const key = name.toLowerCase()
    if (set.has(key)) return false
    set.add(key)
    return true
  }

  // 2. Classes & Enums (supports BOTH K&R `class Foo {` and Allman `class Foo\n{`)
  const psTypeRe = /(?:^|[;\n}])\s*(class|enum)\s+([A-Za-z_]\w*)[^{\n]*(?:\r?\n\s*)?\{/gi
  let ptm: RegExpExecArray | null
  while ((ptm = psTypeRe.exec(slice)) !== null) {
    const kwIdx = ptm.index + ptm[0].search(/\b(?:class|enum)\b/i)
    if (isMaskedOffset(trivia.maskedIntervals, kwIdx)) continue
    const kw = ptm[1].toLowerCase()
    const name = ptm[2]
    const kwEnd = ptm[0].search(/\b(?:class|enum)\b/i) + kw.length
    const nameFrom = ptm.index + ptm[0].indexOf(name, kwEnd)
    const bracePos = ptm.index + ptm[0].length - 1
    const closeBrace = trivia.bracePairs.get(bracePos) ?? doc.lineAt(nameFrom).to
    const bodyScope = braceToScope.get(bracePos)
    const lineObj = doc.lineAt(nameFrom)
    const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)

    addBinding({
      name,
      kind: kw === 'enum' ? 'enum' : 'class',
      declFrom: nameFrom,
      declTo: nameFrom + name.length,
      statementFrom: lineObj.from,
      statementTo: closeBrace + 1,
      scopeId: findScopeAt(kwIdx > 0 ? kwIdx - 1 : 0).id,
      bodyScopeId: bodyScope?.id,
      mutable: false,
      typeAnnotation: kw,
      inferredType: false,
      valuePreview: null,
      signature: lineObj.text.trim().replace(/\s*\{\s*$/, ''),
      parameters: [],
      docComment: docInfo.docComment,
      parsedDoc: docInfo.parsedDoc,
      deprecated: docInfo.deprecated,
      exported: isModule
    })

    if (kw === 'enum' && bodyScope) {
      const bodySlice = fullText.slice(bracePos + 1, closeBrace)
      const memRe = /(?:^|\n)\s*([A-Za-z_]\w*)(?:\s*=\s*([^\r\n#]+))?/g
      let mm: RegExpExecArray | null
      while ((mm = memRe.exec(bodySlice)) !== null) {
        const mFrom = bracePos + 1 + mm.index + mm[0].indexOf(mm[1])
        if (isMaskedOffset(trivia.maskedIntervals, mFrom)) continue
        addBinding({
          name: mm[1],
          kind: 'enum-member',
          declFrom: mFrom,
          declTo: mFrom + mm[1].length,
          statementFrom: doc.lineAt(mFrom).from,
          statementTo: doc.lineAt(mFrom).to,
          scopeId: bodyScope.id,
          mutable: false,
          typeAnnotation: name,
          inferredType: false,
          valuePreview: mm[2]?.trim() || null,
          signature: `${name}::${mm[1]}${mm[2] ? ` = ${mm[2].trim()}` : ''}`,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: isModule,
          containerName: name
        })
      }
    } else if (kw === 'class' && bodyScope) {
      // Class properties `[type]$Prop` & methods `[type] Method($a) {` (supports Allman braces)
      const bodySlice = fullText.slice(bracePos + 1, closeBrace)
      const propRe = /(?:^|\n)\s*((?:(?:hidden|static)\s+)*)(?:\[([^\]]+)\]\s*)?\$([A-Za-z_]\w*)(?:\s*=\s*([^\r\n#]+))?/gi
      let pm: RegExpExecArray | null
      while ((pm = propRe.exec(bodySlice)) !== null) {
        const absDollar = bracePos + 1 + pm.index + pm[0].indexOf('$')
        if (isMaskedOffset(trivia.maskedIntervals, absDollar)) continue
        if (findScopeAt(absDollar).id !== bodyScope.id) continue
        const pName = pm[3]
        const mods = (pm[1] || '').toLowerCase()
        const lineP = doc.lineAt(absDollar)
        if (!markDeclared(bodyScope.id, pName)) continue
        addBinding({
          name: pName,
          kind: 'property',
          declFrom: absDollar + 1,
          declTo: absDollar + 1 + pName.length,
          statementFrom: lineP.from,
          statementTo: lineP.to,
          scopeId: bodyScope.id,
          mutable: true,
          typeAnnotation: pm[2]?.trim() || null,
          inferredType: !pm[2],
          valuePreview: pm[4]?.trim() || null,
          signature: lineP.text.trim(),
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: !mods.includes('hidden'),
          containerName: name,
          isStatic: mods.includes('static'),
          visibility: mods.includes('hidden') ? 'private' : 'public'
        })
      }

      const methodRe = /(?:^|\n)\s*((?:(?:hidden|static)\s+)*)(?:\[([^\]]+)\]\s*)?([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?:\r?\n\s*)?\{/gi
      let mth: RegExpExecArray | null
      while ((mth = methodRe.exec(bodySlice)) !== null) {
        const mName = mth[3]
        if (/^(?:if|elseif|while|for|foreach|switch|catch|trap|param)$/i.test(mName)) continue
        const absStart = bracePos + 1 + mth.index
        const nameRel = mth[0].indexOf(mName, (mth[1]?.length ?? 0) + (mth[2] ? mth[2].length + 2 : 0))
        const mFrom = absStart + Math.max(0, nameRel)
        if (isMaskedOffset(trivia.maskedIntervals, mFrom)) continue
        if (findScopeAt(mFrom).id !== bodyScope.id) continue
        const mBrace = absStart + mth[0].length - 1
        const mClose = trivia.bracePairs.get(mBrace) ?? doc.lineAt(mFrom).to
        const mScope = braceToScope.get(mBrace)
        const mods = (mth[1] || '').toLowerCase()
        const openParen = absStart + mth[0].indexOf('(')
        const params = parsePowerShellParamBlock(mth[4] || '', openParen, null)
        const lineM = doc.lineAt(mFrom)
        addBinding({
          name: mName,
          kind: 'method',
          declFrom: mFrom,
          declTo: mFrom + mName.length,
          statementFrom: lineM.from,
          statementTo: mClose + 1,
          scopeId: bodyScope.id,
          bodyScopeId: mScope?.id,
          mutable: false,
          typeAnnotation: mth[2]?.trim() || 'void',
          inferredType: !mth[2],
          valuePreview: null,
          signature: `${name}.${mName}(${params.map((p) => `$${p.name}`).join(', ')})`,
          parameters: params,
          returnType: mth[2]?.trim() || null,
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: !mods.includes('hidden'),
          containerName: name,
          isStatic: mods.includes('static'),
          visibility: mods.includes('hidden') ? 'private' : 'public'
        })
      }
    }
  }

  // 3. Functions, Filters & Workflows (`function Verb-Noun {` AND Allman `function Verb-Noun\n{`)
  const psFnRe =
    /(?:^|[;\n}])\s*(function|filter|workflow)\s+(?:(global|script|local|private):)?([A-Za-z_][\w-]*)(?:\s*\(([^)]*)\))?\s*(?:\r?\n\s*)*\{/gi
  let fnm: RegExpExecArray | null
  while ((fnm = psFnRe.exec(slice)) !== null) {
    const kwIdx = fnm.index + fnm[0].search(/\b(?:function|filter|workflow)\b/i)
    if (isMaskedOffset(trivia.maskedIntervals, kwIdx)) continue
    const kw = fnm[1].toLowerCase()
    const scopePrefix = fnm[2]?.toLowerCase() ?? ''
    const fnName = fnm[3]
    const nameRel = fnm[0].indexOf(fnName, fnm[0].search(/\b(?:function|filter|workflow)\b/i) + kw.length)
    const nameFrom = fnm.index + nameRel
    const nameTo = nameFrom + fnName.length
    const bracePos = fnm.index + fnm[0].length - 1
    const closeBrace = trivia.bracePairs.get(bracePos) ?? doc.lineAt(nameFrom).to
    const bodyScope = braceToScope.get(bracePos)
    const parentScope = findScopeAt(kwIdx > 0 ? kwIdx - 1 : 0)
    const lineObj = doc.lineAt(nameFrom)

    const preDoc = findPrecedingDocComment(state, trivia, lineObj.number)
    const bodyHelp = findBodyHelpComment(bracePos, closeBrace)
    const parsedDoc = bodyHelp.parsedDoc ?? preDoc.parsedDoc
    const docComment = bodyHelp.docComment ?? preDoc.docComment

    // Extract parameters from inline `function Foo($a, $b)` OR `param(...)` inside body
    let params: Array<SymbolParameter & { from: number; to: number }> = []
    if (fnm[4] !== undefined) {
      const openParen = fnm.index + fnm[0].indexOf('(')
      params = parsePowerShellParamBlock(fnm[4], openParen, parsedDoc)
    } else if (bodyScope) {
      const headWindow = fullText.slice(bracePos + 1, Math.min(closeBrace, bracePos + 1200))
      const paramBlockRe = /\bparam\s*\(/gi
      let pbm: RegExpExecArray | null
      while ((pbm = paramBlockRe.exec(headWindow)) !== null) {
        const absOpen = bracePos + 1 + pbm.index + pbm[0].length - 1
        if (isMaskedOffset(trivia.maskedIntervals, absOpen)) continue
        if (findScopeAt(absOpen).id !== bodyScope.id) continue
        const absClose = trivia.bracePairs.get(absOpen)
        if (absClose !== undefined && absClose < closeBrace) {
          params = parsePowerShellParamBlock(fullText.slice(absOpen + 1, absClose), absOpen, parsedDoc)
        }
        break
      }
    }

    const exported =
      scopePrefix === 'global' ||
      exportedMembers.has(fnName.toLowerCase()) ||
      (isModule && scopePrefix !== 'private' && scopePrefix !== 'local' && exportedMembers.size === 0)

    const paramSig = params.map((p) => `${p.type ? `[${p.type}]` : ''}$${p.name}${p.defaultValue ? ` = ${p.defaultValue}` : ''}`).join(', ')
    const signature = paramSig ? `${kw} ${fnName}(${paramSig})` : `${kw} ${fnName}`

    addBinding({
      name: fnName,
      kind: 'function',
      declFrom: nameFrom,
      declTo: nameTo,
      statementFrom: lineObj.from,
      statementTo: closeBrace + 1,
      scopeId: parentScope.id,
      bodyScopeId: bodyScope?.id,
      mutable: false,
      typeAnnotation: kw === 'filter' ? 'PowerShell filter' : 'PowerShell function',
      inferredType: false,
      valuePreview: null,
      signature,
      parameters: params,
      returnType: parsedDoc?.returns ?? null,
      docComment,
      parsedDoc,
      deprecated: parsedDoc?.deprecated ?? preDoc.deprecated,
      exported,
      visibility: scopePrefix === 'private' ? 'private' : 'public'
    })

    if (bodyScope) {
      for (const p of params) {
        markDeclared(bodyScope.id, p.name)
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
          signature: `${p.type ? `[${p.type}]` : ''}$${p.name}${p.defaultValue ? ` = ${p.defaultValue}` : ''}`,
          parameters: [],
          docComment: p.doc ?? null,
          parsedDoc: null,
          deprecated: false,
          exported: false
        })
      }
    }
  }

  // 4. Top-level script `param(...)` block
  const topParamRe = /(?:^|\n)\s*param\s*\(/gi
  let tpm: RegExpExecArray | null
  while ((tpm = topParamRe.exec(slice)) !== null) {
    const absOpen = tpm.index + tpm[0].length - 1
    if (isMaskedOffset(trivia.maskedIntervals, absOpen)) continue
    if (findScopeAt(absOpen).id !== 0) continue
    const absClose = trivia.bracePairs.get(absOpen)
    if (absClose === undefined) continue
    const params = parsePowerShellParamBlock(fullText.slice(absOpen + 1, absClose), absOpen, null)
    for (const p of params) {
      if (!markDeclared(0, p.name)) continue
      addBinding({
        name: p.name,
        kind: 'parameter',
        declFrom: p.from,
        declTo: p.to,
        statementFrom: p.from,
        statementTo: p.to,
        scopeId: 0,
        mutable: true,
        typeAnnotation: p.type ?? null,
        inferredType: !p.type,
        valuePreview: p.defaultValue ?? null,
        signature: `${p.type ? `[${p.type}]` : ''}$${p.name}${p.defaultValue ? ` = ${p.defaultValue}` : ''}`,
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: false
      })
    }
    break
  }

  // 5. `foreach ($item in $list)` loop variables
  const foreachRe = /\bforeach\s*\(\s*\$([A-Za-z_]\w*)\s+in\b/gi
  let fem: RegExpExecArray | null
  while ((fem = foreachRe.exec(slice)) !== null) {
    if (isMaskedOffset(trivia.maskedIntervals, fem.index)) continue
    const vName = fem[1]
    const absDollar = fem.index + fem[0].indexOf('$')
    const sc = findScopeAt(fem.index)
    if (!markDeclared(sc.id, vName)) continue
    const lineObj = doc.lineAt(absDollar)
    addBinding({
      name: vName,
      kind: 'variable',
      declFrom: absDollar + 1,
      declTo: absDollar + 1 + vName.length,
      statementFrom: lineObj.from,
      statementTo: lineObj.to,
      scopeId: sc.id,
      mutable: true,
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

  // 6. Variable assignments (`$var = expr`, `[string]$var = expr`, `$script:var = expr`, `$global:var = expr`)
  const psAssignRe =
    /(?:^|[;\n{(])\s*(?:\[([A-Za-z_][A-Za-z0-9_.]*(?:\[\])*)\]\s*)?\$(?:(global|script|local|private):)?([A-Za-z_]\w*)\s*=\s*(?!=)([^\r\n;]+)/gi
  let pam: RegExpExecArray | null
  while ((pam = psAssignRe.exec(slice)) !== null) {
    const absDollar = pam.index + pam[0].indexOf('$')
    if (isMaskedOffset(trivia.maskedIntervals, absDollar)) continue
    const explicitType = pam[1]?.trim() || null
    const scopeQual = pam[2]?.toLowerCase() ?? ''
    const vName = pam[3]
    const vLower = vName.toLowerCase()
    // Skip automatic/env/special read-only vars as local declarations
    if (
      vLower === 'true' ||
      vLower === 'false' ||
      vLower === 'null' ||
      vLower === '_' ||
      vLower === 'psitem'
    ) {
      continue
    }
    const targetScopeId = scopeQual === 'global' || scopeQual === 'script' ? 0 : findScopeAt(absDollar).id
    if (!markDeclared(targetScopeId, vName)) continue

    const nameFrom = absDollar + 1 + (scopeQual ? scopeQual.length + 1 : 0)
    const rhs = pam[4].replace(/\s+#.*$/, '').trim()
    const inf = inferInitializerTypeAndValue(rhs, 'powershell')
    const lineObj = doc.lineAt(nameFrom)
    const preDoc = findPrecedingDocComment(state, trivia, lineObj.number)
    addBinding({
      name: vName,
      kind: 'variable',
      declFrom: nameFrom,
      declTo: nameFrom + vName.length,
      statementFrom: lineObj.from,
      statementTo: lineObj.to,
      scopeId: targetScopeId,
      mutable: true,
      typeAnnotation: explicitType ?? inf.type,
      inferredType: !explicitType && !!inf.type,
      valuePreview: inf.valuePreview,
      signature: lineObj.text.trim(),
      parameters: [],
      docComment: preDoc.docComment,
      parsedDoc: preDoc.parsedDoc,
      deprecated: preDoc.deprecated,
      exported: scopeQual === 'global'
    })
  }
}

// ── Dedicated Bash / Shell Analyzer ──────────────────────────────────────────

function analyzeShell(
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
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding
): void {
  const doc = state.doc
  const len = Math.min(fullText.length, MAX_DEEP_ANALYZE_CHARS)
  const slice = fullText.slice(0, len)

  // Check `export -f funcname`
  const exportedFns = new Set<string>()
  for (const m of slice.matchAll(/(?:^|[;\n])\s*export\s+-f\s+([^\r\n;#]+)/g)) {
    for (const tok of m[1].trim().split(/\s+/)) {
      if (tok) exportedFns.add(tok)
    }
  }

  // Build function `{ ... }` scopes
  const sortedBraces = [...trivia.bracePairs.entries()]
    .filter(([open]) => fullText[open] === '{' && open < len)
    .sort((a, b) => a[0] - b[0])
  const braceToScope = new Map<number, ScopeNode>()

  for (const [openPos, closePos] of sortedBraces) {
    const lineObj = doc.lineAt(openPos)
    const beforeOnLine = fullText.slice(lineObj.from, openPos).trim()
    const fnHead =
      /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*$/.exec(beforeOnLine) ??
      /^function\s+([A-Za-z_][\w-]*)\s*$/.exec(beforeOnLine)
    if (fnHead) {
      const sc = addScope(0, fnHead[1], 'function', openPos, closePos + 1, lineObj.number, lineObj.text.trim())
      braceToScope.set(openPos, sc)
    }
  }

  const findScopeAt = (pos: number): ScopeNode => {
    let best = scopes[0]
    for (let i = 1; i < scopes.length; i++) {
      const s = scopes[i]
      if (pos >= s.from && pos < s.to && s.to - s.from <= best.to - best.from) best = s
    }
    return best
  }

  const declaredByScope = new Map<number, Set<string>>()
  const markDeclared = (scopeId: number, name: string): boolean => {
    let set = declaredByScope.get(scopeId)
    if (!set) {
      set = new Set()
      declaredByScope.set(scopeId, set)
    }
    if (set.has(name)) return false
    set.add(name)
    return true
  }

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= len) break
    const text = lineObj.text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (isMaskedOffset(trivia.maskedIntervals, lineObj.from + (text.length - text.trimStart().length))) continue

    // Function definitions: `foo() {` or `function foo {` or `function foo() {`
    let m =
      /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*(\{?)/.exec(trimmed) ??
      /^function\s+([A-Za-z_][\w-]*)\s*(\{?)/.exec(trimmed)
    if (m) {
      const fnName = m[1]
      const idx = text.indexOf(fnName)
      const braceIdx = text.indexOf('{', idx + fnName.length)
      const bodyScope = braceIdx >= 0 ? braceToScope.get(lineObj.from + braceIdx) : undefined
      const docInfo = findPrecedingDocComment(state, trivia, ln)
      addBinding({
        name: fnName,
        kind: 'function',
        declFrom: lineObj.from + idx,
        declTo: lineObj.from + idx + fnName.length,
        statementFrom: lineObj.from,
        statementTo: bodyScope ? bodyScope.to : lineObj.to,
        scopeId: 0,
        bodyScopeId: bodyScope?.id,
        mutable: false,
        typeAnnotation: 'shell function',
        inferredType: false,
        valuePreview: null,
        signature: trimmed.replace(/\s*\{\s*$/, ''),
        parameters: [],
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: docInfo.deprecated,
        exported: exportedFns.has(fnName)
      })
      continue
    }

    // `for var in ...`
    const forM = /^for\s+([A-Za-z_]\w*)\s+in\b/.exec(trimmed)
    if (forM) {
      const sc = findScopeAt(lineObj.from)
      if (markDeclared(sc.id, forM[1])) {
        const idx = text.indexOf(forM[1], text.indexOf('for') + 3)
        addBinding({
          name: forM[1],
          kind: 'variable',
          declFrom: lineObj.from + idx,
          declTo: lineObj.from + idx + forM[1].length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: sc.id,
          mutable: true,
          typeAnnotation: 'string',
          inferredType: true,
          valuePreview: null,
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

    // `local`, `export`, `readonly`, `declare`, `typeset`, or plain `VAR=value`
    const assignM =
      /^(?:(export|local|readonly|declare|typeset)(?:\s+-[A-Za-z]+)*\s+)?([A-Za-z_]\w*)(?:=(.*)|$)/.exec(trimmed)
    if (assignM && (assignM[1] || assignM[3] !== undefined)) {
      const kw = assignM[1] || ''
      const varName = assignM[2]
      if (!kw && RESERVED_WORDS.has(varName)) continue
      const sc = kw === 'local' ? findScopeAt(lineObj.from) : scopes[0]
      if (!markDeclared(sc.id, varName)) continue
      const idx = text.indexOf(varName, kw ? text.indexOf(kw) + kw.length : 0)
      const rhs = (assignM[3] ?? '').replace(/\s+#.*$/, '').trim()
      const inf = rhs ? inferInitializerTypeAndValue(rhs, 'shellscript') : { type: 'string', valuePreview: null }
      const isReadonly = kw === 'readonly' || /\bdeclare\s+-[A-Za-z]*r/.test(trimmed)
      addBinding({
        name: varName,
        kind: isReadonly ? 'constant' : 'variable',
        declFrom: lineObj.from + idx,
        declTo: lineObj.from + idx + varName.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: sc.id,
        mutable: !isReadonly,
        typeAnnotation: inf.type ?? 'string',
        inferredType: true,
        valuePreview: inf.valuePreview,
        signature: trimmed,
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: kw === 'export'
      })
    }
  }
}

// ── Dedicated Windows Batch / CMD Analyzer ───────────────────────────────────

function analyzeBatch(
  state: EditorState,
  _fullText: string,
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
  const declaredVars = new Set<string>()
  const declaredLabels = new Set<string>()
  let activeLabelScope: ScopeNode | null = null

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= MAX_DEEP_ANALYZE_CHARS) break
    const text = lineObj.text
    const trimmed = text.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('::') || /^@?rem(?=$|\s|[/.,;:=])/i.test(trimmed)) continue

    // `:label` definition (NOT `::` comment)
    const labelM = /^:([A-Za-z0-9_.-]+)(?:\s|$)/.exec(trimmed)
    if (labelM && !trimmed.startsWith('::')) {
      const labelName = labelM[1]
      if (activeLabelScope) {
        activeLabelScope.to = Math.max(activeLabelScope.from, lineObj.from - 1)
      }
      activeLabelScope = addScope(0, `:${labelName}`, 'function', lineObj.from, doc.length, ln, trimmed)
      if (!declaredLabels.has(labelName.toLowerCase())) {
        declaredLabels.add(labelName.toLowerCase())
        const colonIdx = text.indexOf(':')
        const docInfo = findPrecedingDocComment(state, trivia, ln)
        addBinding({
          name: labelName,
          kind: 'label',
          declFrom: lineObj.from + colonIdx + 1,
          declTo: lineObj.from + colonIdx + 1 + labelName.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: 0,
          bodyScopeId: activeLabelScope.id,
          mutable: false,
          typeAnnotation: 'Batch label',
          inferredType: false,
          valuePreview: null,
          signature: `:${labelName}`,
          parameters: [],
          docComment: docInfo.docComment,
          parsedDoc: docInfo.parsedDoc,
          deprecated: false,
          exported: false
        })
      }
      continue
    }

    // `set "VAR=val"`, `set VAR=val`, `set /a VAR=...`, `set /p VAR=...`
    const setRe = /\bset\s+(?:\/([apAP])\s+)?(?:"([A-Za-z_][A-Za-z0-9_.-]*)=([^"]*)"|([A-Za-z_][A-Za-z0-9_.-]*)\s*(?:[+\-*/%&|^]?=)\s*([^&|)\r\n]*))/gi
    let sm: RegExpExecArray | null
    while ((sm = setRe.exec(text)) !== null) {
      const flag = (sm[1] || '').toLowerCase()
      const varName = sm[2] || sm[4]
      const rawVal = (sm[3] ?? sm[5] ?? '').trim()
      if (!varName) continue
      const key = varName.toLowerCase()
      if (declaredVars.has(key)) continue
      declaredVars.add(key)
      const nameRel = sm[0].indexOf(varName)
      const declFrom = lineObj.from + sm.index + Math.max(0, nameRel)
      addBinding({
        name: varName,
        kind: 'variable',
        declFrom,
        declTo: declFrom + varName.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: 0,
        mutable: true,
        typeAnnotation: flag === 'a' ? 'integer' : 'string',
        inferredType: true,
        valuePreview: rawVal || null,
        signature: trimmed,
        parameters: [],
        docComment: null,
        parsedDoc: null,
        deprecated: false,
        exported: false
      })
    }

    // `for ... %%i in (...)`
    const forM = /\bfor\b[^(\r\n]*?(%%[A-Za-z])\s+in\b/i.exec(text)
    if (forM) {
      const loopVar = forM[1]
      const idx = text.indexOf(loopVar)
      addBinding({
        name: loopVar,
        kind: 'variable',
        declFrom: lineObj.from + idx,
        declTo: lineObj.from + idx + loopVar.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: activeLabelScope?.id ?? 0,
        mutable: true,
        typeAnnotation: 'FOR variable',
        inferredType: true,
        valuePreview: null,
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

// ── Dedicated VBScript Analyzer ──────────────────────────────────────────────

function analyzeVBScript(
  state: EditorState,
  _fullText: string,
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
  addBinding: (spec: Omit<SymbolBinding, 'id' | 'line' | 'col' | 'references'>) => SymbolBinding
): void {
  const doc = state.doc
  const scopeStack: ScopeNode[] = [scopes[0]]
  const declaredByScope = new Map<number, Set<string>>()
  declaredByScope.set(0, new Set())

  const markDeclared = (scopeId: number, name: string): boolean => {
    let set = declaredByScope.get(scopeId)
    if (!set) {
      set = new Set()
      declaredByScope.set(scopeId, set)
    }
    const key = name.toLowerCase()
    if (set.has(key)) return false
    set.add(key)
    return true
  }

  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineObj = doc.line(ln)
    if (lineObj.from >= MAX_DEEP_ANALYZE_CHARS) break
    const text = lineObj.text
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith("'") || /^rem(?=$|\s|:)/i.test(trimmed)) continue

    const curScope = scopeStack[scopeStack.length - 1]

    // `End Class` / `End Sub` / `End Function` / `End Property`
    if (/^end\s+(?:class|sub|function|property)\b/i.test(trimmed)) {
      if (scopeStack.length > 1) {
        const closed = scopeStack.pop()!
        closed.to = lineObj.to
      }
      continue
    }

    // `Class Name`
    const clsM = /^class\s+([A-Za-z_]\w*)/i.exec(trimmed)
    if (clsM) {
      const name = clsM[1]
      const idx = text.indexOf(name)
      const sc = addScope(curScope.id, name, 'class', lineObj.from, doc.length, ln, trimmed)
      declaredByScope.set(sc.id, new Set())
      scopeStack.push(sc)
      const docInfo = findPrecedingDocComment(state, trivia, ln)
      addBinding({
        name,
        kind: 'class',
        declFrom: lineObj.from + idx,
        declTo: lineObj.from + idx + name.length,
        statementFrom: lineObj.from,
        statementTo: sc.to,
        scopeId: curScope.id,
        bodyScopeId: sc.id,
        mutable: false,
        typeAnnotation: 'Class',
        inferredType: false,
        valuePreview: null,
        signature: trimmed,
        parameters: [],
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: false,
        exported: true
      })
      markDeclared(curScope.id, name)
      continue
    }

    // `[Public|Private] [Default] Sub|Function|Property Get/Let/Set Name(params)`
    const procM =
      /^(?:(public|private)\s+)?(?:default\s+)?(sub|function|property\s+(?:get|let|set))\s+([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?/i.exec(
        trimmed
      )
    if (procM) {
      const vis = (procM[1] || 'public').toLowerCase() as 'public' | 'private'
      const rawKind = procM[2].toLowerCase()
      const name = procM[3]
      const rawParams = procM[4] ?? ''
      const idx = text.indexOf(name, text.toLowerCase().indexOf(rawKind) + rawKind.length)
      const isMethod = curScope.kind === 'class'
      const sc = addScope(curScope.id, name, isMethod ? 'method' : 'function', lineObj.from, doc.length, ln, trimmed)
      declaredByScope.set(sc.id, new Set())
      scopeStack.push(sc)

      const docInfo = findPrecedingDocComment(state, trivia, ln)
      const params: Array<SymbolParameter & { from?: number; to?: number }> = []
      if (rawParams.trim()) {
        const parenStart = text.indexOf('(', idx)
        let curSearch = parenStart + 1
        for (const seg of rawParams.split(',')) {
          const clean = seg.trim().replace(/^(?:byval|byref)\s+/i, '').replace(/\(\s*\)$/, '').trim()
          if (!/^[A-Za-z_]\w*$/.test(clean)) continue
          const pIdx = text.indexOf(clean, curSearch)
          if (pIdx >= 0) curSearch = pIdx + clean.length
          params.push({
            name: clean,
            from: pIdx >= 0 ? lineObj.from + pIdx : undefined,
            to: pIdx >= 0 ? lineObj.from + pIdx + clean.length : undefined
          })
        }
      }

      addBinding({
        name,
        kind: isMethod ? 'method' : 'function',
        declFrom: lineObj.from + Math.max(0, idx),
        declTo: lineObj.from + Math.max(0, idx) + name.length,
        statementFrom: lineObj.from,
        statementTo: sc.to,
        scopeId: curScope.id,
        bodyScopeId: sc.id,
        mutable: false,
        typeAnnotation: rawKind.startsWith('property') ? 'Property' : rawKind === 'sub' ? 'Sub' : 'Function',
        inferredType: false,
        valuePreview: null,
        signature: trimmed,
        parameters: params,
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: false,
        exported: vis !== 'private',
        containerName: isMethod ? curScope.name : undefined,
        visibility: vis
      })
      markDeclared(curScope.id, name)

      for (const p of params) {
        if (p.from === undefined || p.to === undefined) continue
        markDeclared(sc.id, p.name)
        addBinding({
          name: p.name,
          kind: 'parameter',
          declFrom: p.from,
          declTo: p.to,
          statementFrom: p.from,
          statementTo: p.to,
          scopeId: sc.id,
          mutable: true,
          typeAnnotation: 'Variant',
          inferredType: true,
          valuePreview: null,
          signature: p.name,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: false
        })
      }
      continue
    }

    // `[Public|Private] Const NAME = value`
    const constM = /^(?:(public|private)\s+)?const\s+([A-Za-z_]\w*)\s*=\s*([^\r\n']+)/i.exec(trimmed)
    if (constM) {
      const vis = (constM[1] || 'public').toLowerCase() as 'public' | 'private'
      const name = constM[2]
      if (markDeclared(curScope.id, name)) {
        const idx = text.indexOf(name)
        const val = constM[3].trim()
        const inf = inferInitializerTypeAndValue(val, 'vbscript')
        addBinding({
          name,
          kind: 'constant',
          declFrom: lineObj.from + idx,
          declTo: lineObj.from + idx + name.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: curScope.id,
          mutable: false,
          typeAnnotation: inf.type ?? 'Variant',
          inferredType: true,
          valuePreview: inf.valuePreview ?? val,
          signature: trimmed,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: curScope.id === 0 && vis !== 'private',
          visibility: vis
        })
      }
      continue
    }

    // `Dim a, b(10), c` / `ReDim [Preserve] arr(n)` / class `Public x` / `Private y`
    const dimM = /^(dim|redim(?:\s+preserve)?|public|private)\s+([^'\r\n:]+)/i.exec(trimmed)
    if (dimM && !/^(?:public|private)\s+(?:default\s+)?(?:sub|function|property|const)\b/i.test(trimmed)) {
      const kw = dimM[1].toLowerCase()
      let curSearch = text.toLowerCase().indexOf(kw) + kw.length
      for (const seg of splitTopLevelCommas(dimM[2])) {
        const nm = /^([A-Za-z_]\w*)/.exec(seg.trim())
        if (!nm) continue
        const vName = nm[1]
        const pIdx = text.indexOf(vName, curSearch)
        if (pIdx >= 0) curSearch = pIdx + vName.length
        if (!markDeclared(curScope.id, vName)) continue
        const isProp = curScope.kind === 'class'
        addBinding({
          name: vName,
          kind: isProp ? 'property' : 'variable',
          declFrom: lineObj.from + Math.max(0, pIdx),
          declTo: lineObj.from + Math.max(0, pIdx) + vName.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: curScope.id,
          mutable: true,
          typeAnnotation: /\(/.test(seg) ? 'Array' : 'Variant',
          inferredType: true,
          valuePreview: null,
          signature: trimmed,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported: false,
          containerName: isProp ? curScope.name : undefined,
          visibility: kw === 'private' ? 'private' : 'public'
        })
      }
      continue
    }

    // `For i = 1 To 10` / `For Each item In col`
    const forM = /^for\s+(?:each\s+)?([A-Za-z_]\w*)\s+(?:=|in\b)/i.exec(trimmed)
    if (forM) {
      const vName = forM[1]
      if (markDeclared(curScope.id, vName)) {
        const idx = text.indexOf(vName, text.toLowerCase().indexOf('for') + 3)
        addBinding({
          name: vName,
          kind: 'variable',
          declFrom: lineObj.from + idx,
          declTo: lineObj.from + idx + vName.length,
          statementFrom: lineObj.from,
          statementTo: lineObj.to,
          scopeId: curScope.id,
          mutable: true,
          typeAnnotation: 'Variant',
          inferredType: true,
          valuePreview: null,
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
  const isSql = langId === 'sql'
  const isCFamily = langId === 'c' || langId === 'cpp' || langId === 'java' || langId === 'csharp'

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
    } else if (
      (m = /\b(?:function\s*\*?|filter|fn|func|def)\s+(?:\([^)]+\)\s*)?([A-Za-z_$][\w$-]*)/i.exec(headerRaw))
    ) {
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

  // 3. Classes, Structs, Interfaces, Traits, Types, Enums, Namespaces, Macros
  if (isRust) {
    // Rust `macro_rules! name { ... }`
    const rustMacroRe = /(?:^|[;\n}])\s*macro_rules!\s+([A-Za-z_]\w*)/g
    let rmm: RegExpExecArray | null
    while ((rmm = rustMacroRe.exec(slice)) !== null) {
      if (isMaskedOffset(trivia.maskedIntervals, rmm.index)) continue
      const mName = rmm[1]
      const nameFrom = rmm.index + rmm[0].lastIndexOf(mName)
      const lineObj = doc.lineAt(nameFrom)
      const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
      addBinding({
        name: mName,
        kind: 'macro',
        declFrom: nameFrom,
        declTo: nameFrom + mName.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: findScopeAt(rmm.index).id,
        mutable: false,
        typeAnnotation: 'macro_rules!',
        inferredType: false,
        valuePreview: null,
        signature: `macro_rules! ${mName}`,
        parameters: [],
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: docInfo.deprecated,
        exported: /#\[macro_export\]/.test(doc.sliceString(Math.max(0, lineObj.from - 80), lineObj.from))
      })
    }
  } else if (langId === 'c' || langId === 'cpp') {
    // C/C++ `#define NAME` / `#define NAME(args)`
    const defineRe = /(?:^|\n)\s*#\s*define\s+([A-Za-z_]\w*)(?:\(([^)]*)\))?(?:[ \t]+([^\r\n]*))?/g
    let dm: RegExpExecArray | null
    while ((dm = defineRe.exec(slice)) !== null) {
      const mName = dm[1]
      const nameFrom = dm.index + dm[0].indexOf(mName)
      if (isMaskedOffset(trivia.maskedIntervals, nameFrom)) continue
      const lineObj = doc.lineAt(nameFrom)
      const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
      const params: SymbolParameter[] = dm[2]
        ? dm[2].split(',').map((p) => ({ name: p.trim() })).filter((p) => !!p.name)
        : []
      addBinding({
        name: mName,
        kind: 'macro',
        declFrom: nameFrom,
        declTo: nameFrom + mName.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: 0,
        mutable: false,
        typeAnnotation: dm[2] !== undefined ? 'function macro' : 'macro',
        inferredType: false,
        valuePreview: dm[3]?.trim().slice(0, 48) || null,
        signature: lineObj.text.trim(),
        parameters: params,
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: docInfo.deprecated,
        exported: true
      })
    }
  }

  // Namespaces / Rust inline `mod name {`
  const nsDeclRe =
    /(?:^|[;\n{}])\s*((?:export\s+|pub(?:\([^)]*\))?\s+|declare\s+)*)(namespace|mod)\s+([A-Za-z_$][\w$.:]*)\s*\{/g
  let nsm: RegExpExecArray | null
  while ((nsm = nsDeclRe.exec(slice)) !== null) {
    const kwIdx = nsm.index + nsm[0].indexOf(nsm[2])
    if (isMaskedOffset(trivia.maskedIntervals, kwIdx)) continue
    const mods = nsm[1] || ''
    const nsName = nsm[3]
    const nameFrom = nsm.index + nsm[0].indexOf(nsName, nsm[0].indexOf(nsm[2]) + nsm[2].length)
    const bracePos = nsm.index + nsm[0].length - 1
    const closeBrace = trivia.bracePairs.get(bracePos) ?? doc.lineAt(nameFrom).to
    const lineObj = doc.lineAt(nameFrom)
    const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
    addBinding({
      name: nsName,
      kind: 'namespace',
      declFrom: nameFrom,
      declTo: nameFrom + nsName.length,
      statementFrom: lineObj.from,
      statementTo: closeBrace + 1,
      scopeId: findScopeAt(kwIdx > 0 ? kwIdx - 1 : 0).id,
      bodyScopeId: braceToScope.get(bracePos)?.id,
      mutable: false,
      typeAnnotation: nsm[2],
      inferredType: false,
      valuePreview: null,
      signature: lineObj.text.trim().replace(/\s*\{\s*$/, ''),
      parameters: [],
      docComment: docInfo.docComment,
      parsedDoc: docInfo.parsedDoc,
      deprecated: docInfo.deprecated,
      exported: /\b(?:export|pub)\b/.test(mods)
    })
  }

  const parseVisibility = (mods: string): 'public' | 'private' | 'protected' | 'internal' | undefined => {
    if (/\bprivate\b/.test(mods)) return 'private'
    if (/\bprotected\b/.test(mods)) return 'protected'
    if (/\binternal\b/.test(mods)) return 'internal'
    if (/\b(?:public|pub|export)\b/.test(mods)) return 'public'
    return undefined
  }

  const typeDeclRe =
    /(?:^|[;\n{}])\s*((?:export\s+(?:default\s+)?|pub(?:\([^)]*\))?\s+|declare\s+|abstract\s+|final\s+|sealed\s+|partial\s+|public\s+|private\s+|protected\s+|internal\s+|const\s+|unsafe\s+)*)(class|struct|interface|trait|enum|type)\s+(?:class\s+)?([A-Za-z_$][\w$]*)/g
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
          : kw === 'trait'
            ? 'trait'
            : kw === 'interface'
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
    let bodyOpenBrace = -1
    let bodyCloseBrace = -1
    const nextBrace = fullText.indexOf('{', nameTo)
    const nextSemi = fullText.indexOf(';', nameTo)
    if (
      nextBrace !== -1 &&
      nextBrace - nameTo < 220 &&
      (kw !== 'type' || isGo || nextSemi === -1 || nextBrace < nextSemi)
    ) {
      bodyOpenBrace = nextBrace
      const closeBrace = trivia.bracePairs.get(nextBrace)
      if (closeBrace !== undefined) {
        bodyCloseBrace = closeBrace
        stmtEnd = closeBrace + 1
      }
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
      isAmbient: isAmbientFile || /\bdeclare\b/.test(mods) || kind === 'interface' || kind === 'trait' || kind === 'type',
      visibility: parseVisibility(mods)
    })

    // Extract enum members inside `enum Foo { Bar, Baz = 1 }`
    if (kind === 'enum' && bodyOpenBrace >= 0 && bodyCloseBrace > bodyOpenBrace && bodyScopeId !== undefined) {
      const enumBody = fullText.slice(bodyOpenBrace + 1, bodyCloseBrace)
      const memRe = /(?:^|[\n,])\s*([A-Za-z_$][\w$]*)(?:\s*=\s*([^,\r\n}]+))?/g
      let emm: RegExpExecArray | null
      while ((emm = memRe.exec(enumBody)) !== null) {
        const mName = emm[1]
        if (RESERVED_WORDS.has(mName)) continue
        const mFrom = bodyOpenBrace + 1 + emm.index + emm[0].indexOf(mName)
        if (isMaskedOffset(trivia.maskedIntervals, mFrom)) continue
        if (findScopeAt(mFrom).id !== bodyScopeId) continue
        const mLine = doc.lineAt(mFrom)
        addBinding({
          name: mName,
          kind: 'enum-member',
          declFrom: mFrom,
          declTo: mFrom + mName.length,
          statementFrom: mLine.from,
          statementTo: mLine.to,
          scopeId: bodyScopeId,
          mutable: false,
          typeAnnotation: name,
          inferredType: false,
          valuePreview: emm[2]?.trim() || null,
          signature: `${name}.${mName}${emm[2] ? ` = ${emm[2].trim()}` : ''}`,
          parameters: [],
          docComment: null,
          parsedDoc: null,
          deprecated: false,
          exported,
          containerName: name
        })
      }
    }
  }

  // 4. Named Functions (`function`, `fn`, `func`, `def`, SQL `CREATE FUNCTION/TABLE`)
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

  const fnDeclRe =
    /(?:^|[;\n{}()])\s*((?:export\s+(?:default\s+)?|pub(?:\([^)]*\))?\s+|declare\s+|async\s+|unsafe\s+|const\s+|static\s+|extern\s+"[^"]+"\s+)*)(function\s*\*?|fn|func|def)\s+(?:\(([^)]*)\)\s*)?([A-Za-z_$][\w$]*)\s*(?:<([^{();=]*)>)?\s*\(/g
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
    const goRecvType = fm[3]?.trim().split(/\s+/).pop()?.replace(/^\*/, '')
    const containerName = isMethod
      ? goRecvType || parentScope.name.replace(/^impl\s+/, '')
      : undefined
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
      isAmbient,
      containerName,
      isAsync: /\basync\b/.test(mods),
      isStatic: /\bstatic\b/.test(mods) || (isRust && isMethod && !params.some((p) => p.isReceiver)),
      visibility: parseVisibility(mods),
      throwsDoc: docInfo.parsedDoc?.throws ?? null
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

  // 5. Class / Struct / Interface Methods & Fields/Properties (TS/JS/Java/C#/C/C++/Rust/Go)
  const seenMemberOffsets = new Set<number>()
  for (const sc of scopes) {
    if (sc.kind !== 'class' && sc.kind !== 'interface' && sc.kind !== 'struct') continue
    const classBody = fullText.slice(sc.from, Math.min(len, sc.to))

    // 5a. Methods: JS/TS style `async foo(a: T): R {` AND C/C++/Java/C# style `public async Task<string> Fetch(int id) {`
    const methodRe = isCFamily
      ? /(?:^|\n)\s*((?:(?:public|private|protected|internal|static|readonly|async|override|abstract|virtual|sealed|final|inline|constexpr|extern)\s+)*)(?:([A-Za-z_][\w:<>*&\[\],?\s]*?)\s+)?([A-Za-z_~]\w*)\s*(?:<[^>\n]*>)?\s*\(/g
      : /(?:^|\n)\s*((?:(?:public|private|protected|static|readonly|async|override|abstract|get|set|virtual)\s+)*)([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\s*\(/g

    let cm: RegExpExecArray | null
    while ((cm = methodRe.exec(classBody)) !== null) {
      const mods = cm[1] || ''
      const explicitLeadingRet = isCFamily ? (cm[2]?.trim() || null) : null
      const methodName = isCFamily ? cm[3] : cm[2]
      if (!methodName || RESERVED_WORDS.has(methodName) || methodName === 'function' || methodName === 'fn') continue
      const absOpenParen = sc.from + cm.index + cm[0].length - 1
      if (isMaskedOffset(trivia.maskedIntervals, absOpenParen)) continue
      const encl = findScopeAt(absOpenParen - 1)
      if (encl.id !== sc.id) continue

      const closeParen = trivia.bracePairs.get(absOpenParen)
      if (closeParen === undefined) continue
      const nameFrom = sc.from + cm.index + cm[0].lastIndexOf(methodName, cm[0].length - 2)
      if (seenMemberOffsets.has(nameFrom)) continue
      seenMemberOffsets.add(nameFrom)
      const nameTo = nameFrom + methodName.length
      const lineObj = doc.lineAt(nameFrom)

      const afterParen = fullText.slice(closeParen + 1, Math.min(len, closeParen + 160))
      const braceRel = afterParen.indexOf('{')
      const semiRel = afterParen.indexOf(';')
      const nlRel = afterParen.indexOf('\n')
      const hasBody =
        (sc.kind === 'class' || sc.kind === 'struct') &&
        braceRel !== -1 &&
        (semiRel === -1 || braceRel < semiRel)
      let returnType: string | null = explicitLeadingRet
      let stmtEnd = lineObj.to
      let bodyScope: ScopeNode | undefined

      if (hasBody) {
        const absBrace = closeParen + 1 + braceRel
        bodyScope = braceToScope.get(absBrace)
        const closeBrace = trivia.bracePairs.get(absBrace)
        if (closeBrace !== undefined) stmtEnd = closeBrace + 1
        const retSlice = afterParen.slice(0, braceRel).trim()
        if (!returnType && retSlice.startsWith(':')) returnType = retSlice.slice(1).trim() || null
      } else {
        const endRel = semiRel !== -1 ? semiRel : nlRel !== -1 ? nlRel : 40
        stmtEnd = closeParen + 1 + endRel + 1
        const retSlice = afterParen.slice(0, endRel).trim()
        if (!returnType && retSlice.startsWith(':')) returnType = retSlice.slice(1).trim() || null
      }

      const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
      const params = parseParameterList(
        fullText.slice(absOpenParen + 1, closeParen),
        absOpenParen,
        langId,
        docInfo.parsedDoc
      )
      const isAmbient = sc.kind === 'interface' || !hasBody || /\babstract\b/.test(mods)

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
        exported: !/\bprivate\b/.test(mods),
        isAmbient,
        containerName: sc.name,
        isAsync: /\basync\b/.test(mods),
        isStatic: /\bstatic\b/.test(mods),
        visibility: parseVisibility(mods),
        throwsDoc: docInfo.parsedDoc?.throws ?? null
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

    // 5b. Fields / Properties inside classes, structs, and interfaces (TS/JS/Rust/Go/Java/C#/C/C++)
    const fieldRe = isCFamily
      ? /(?:^|\n)\s*((?:(?:public|private|protected|internal|static|readonly|final|const|volatile)\s+)*)([A-Za-z_][\w:<>*&\[\],?]*)\s+([A-Za-z_]\w*)\s*(?:=\s*([^;\r\n]+))?\s*(?:;|\{\s*get\b)/g
      : isGo
        ? /(?:^|\n)\s*([A-Za-z_]\w*)\s+([*\[\]A-Za-z0-9_.]+)(?:\s+`[^`]*`)?\s*(?=\/\/|\r?\n|$)/g
        : /(?:^|\n)\s*((?:(?:public|private|protected|pub(?:\([^)]*\))?|static|readonly|override|declare)\s+)*)([A-Za-z_$#][\w$]*)\??\s*(?::\s*([^=;\r\n,]+?))?(?:\s*=\s*([^;\r\n]+))?\s*(?:;|,|\r?\n|$)/g

    let flm: RegExpExecArray | null
    while ((flm = fieldRe.exec(classBody)) !== null) {
      let mods = ''
      let fieldName = ''
      let fieldType: string | null = null
      let defaultVal: string | null = null

      if (isCFamily) {
        mods = flm[1] || ''
        fieldType = flm[2]?.trim() || null
        fieldName = flm[3]
        defaultVal = flm[4]?.trim() || null
      } else if (isGo) {
        fieldName = flm[1]
        fieldType = flm[2]?.trim() || null
      } else {
        mods = flm[1] || ''
        fieldName = flm[2]
        fieldType = flm[3]?.trim() || null
        defaultVal = flm[4]?.trim() || null
        // Require either a type annotation, initializer, or modifier so bare words/statements aren't misread as fields!
        if (!fieldType && !defaultVal && !mods.trim()) continue
      }

      if (!fieldName || RESERVED_WORDS.has(fieldName) || fieldName === 'function' || fieldName === 'fn') continue
      const matchRel = flm[0].indexOf(fieldName, mods.length)
      const nameFrom = sc.from + flm.index + Math.max(0, matchRel)
      if (isMaskedOffset(trivia.maskedIntervals, nameFrom)) continue
      if (seenMemberOffsets.has(nameFrom)) continue
      if (findScopeAt(nameFrom).id !== sc.id) continue
      // Skip methods (already handled) or return/control statements
      const afterName = fullText.slice(nameFrom + fieldName.length, Math.min(len, nameFrom + fieldName.length + 4)).trimStart()
      if (afterName.startsWith('(')) continue

      seenMemberOffsets.add(nameFrom)
      const lineObj = doc.lineAt(nameFrom)
      const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
      const inf = defaultVal ? inferInitializerTypeAndValue(defaultVal, langId) : { type: null, valuePreview: null }
      const isReadonly = /\b(?:readonly|const|final)\b/.test(mods)
      addBinding({
        name: fieldName,
        kind: 'property',
        declFrom: nameFrom,
        declTo: nameFrom + fieldName.length,
        statementFrom: lineObj.from,
        statementTo: lineObj.to,
        scopeId: sc.id,
        mutable: !isReadonly,
        typeAnnotation: fieldType ?? inf.type,
        inferredType: !fieldType && !!inf.type,
        valuePreview: inf.valuePreview,
        signature: lineObj.text.trim(),
        parameters: [],
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: docInfo.deprecated,
        exported: !/\bprivate\b/.test(mods),
        isAmbient: sc.kind === 'interface',
        containerName: sc.name,
        isStatic: /\bstatic\b/.test(mods),
        visibility: parseVisibility(mods) ?? (fieldName.startsWith('#') ? 'private' : undefined)
      })
    }
  }

  // 5c. C/C++ top-level functions (e.g. `static int compute_sum(int a, int b) {`)
  if (langId === 'c' || langId === 'cpp') {
    const cFnRe =
      /(?:^|\n)\s*((?:(?:static|inline|extern|virtual|constexpr|const)\s+)*)([A-Za-z_][\w:<>*&\s]*?)\s+([A-Za-z_~]\w*(?:::[A-Za-z_~]\w*)?)\s*\(/g
    let cfm: RegExpExecArray | null
    while ((cfm = cFnRe.exec(slice)) !== null) {
      const mods = cfm[1] || ''
      const retType = cfm[2]?.trim() || null
      const fullName = cfm[3]
      const fnName = fullName.includes('::') ? fullName.split('::').pop()! : fullName
      const container = fullName.includes('::') ? fullName.slice(0, fullName.lastIndexOf('::')) : undefined
      if (RESERVED_WORDS.has(fnName) || (retType && RESERVED_WORDS.has(retType.split(/\s+/)[0]) && retType !== 'void' && !/^(?:unsigned|signed|long|short|const|struct|enum)$/.test(retType.split(/\s+/)[0]))) {
        continue
      }
      const openParenPos = cfm.index + cfm[0].length - 1
      if (isMaskedOffset(trivia.maskedIntervals, openParenPos)) continue
      const parentScope = findScopeAt(cfm.index)
      if (parentScope.id !== 0 && parentScope.kind !== 'namespace') continue
      const closeParenPos = trivia.bracePairs.get(openParenPos)
      if (closeParenPos === undefined) continue
      const afterParen = fullText.slice(closeParenPos + 1, Math.min(len, closeParenPos + 80))
      const braceRel = afterParen.indexOf('{')
      const semiRel = afterParen.indexOf(';')
      if (braceRel === -1 || (semiRel !== -1 && semiRel < braceRel)) continue
      const absBrace = closeParenPos + 1 + braceRel
      const bodyScope = braceToScope.get(absBrace)
      const closeBrace = trivia.bracePairs.get(absBrace) ?? closeParenPos + 1
      const nameFrom = cfm.index + cfm[0].lastIndexOf(fnName, cfm[0].length - 2)
      if (seenMemberOffsets.has(nameFrom)) continue
      seenMemberOffsets.add(nameFrom)
      const lineObj = doc.lineAt(nameFrom)
      const docInfo = findPrecedingDocComment(state, trivia, lineObj.number)
      const params = parseParameterList(fullText.slice(openParenPos + 1, closeParenPos), openParenPos, langId, docInfo.parsedDoc)
      addBinding({
        name: fnName,
        kind: container ? 'method' : 'function',
        declFrom: nameFrom,
        declTo: nameFrom + fnName.length,
        statementFrom: lineObj.from,
        statementTo: closeBrace + 1,
        scopeId: parentScope.id,
        bodyScopeId: bodyScope?.id,
        mutable: false,
        typeAnnotation: `(${params.map((p) => (p.type ? `${p.type} ${p.name}` : p.name)).join(', ')}) -> ${retType ?? 'void'}`,
        inferredType: !retType,
        valuePreview: null,
        signature: fullText.slice(lineObj.from + (lineObj.text.length - lineObj.text.trimStart().length), absBrace).replace(/\s+/g, ' ').trim(),
        parameters: params,
        returnType: retType,
        docComment: docInfo.docComment,
        parsedDoc: docInfo.parsedDoc,
        deprecated: docInfo.deprecated,
        exported: !/\bstatic\b/.test(mods),
        containerName: container,
        isStatic: /\bstatic\b/.test(mods)
      })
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

function findCommentContaining(
  comments: TriviaScan['comments'],
  pos: number
): TriviaScan['comments'][number] | null {
  let lo = 0
  let hi = comments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const c = comments[mid]
    if (pos < c.from) hi = mid - 1
    else if (pos >= c.to) lo = mid + 1
    else return c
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
  const isCaseInsensitive = langId === 'powershell' || langId === 'bat' || langId === 'vbscript'
  const normKey = (name: string): string => (isCaseInsensitive ? name.toLowerCase() : name)

  // Map declaration start offset -> binding so we skip the declaration token itself
  const declByFrom = new Map<number, SymbolBinding>()
  // Map scopeId -> normalizedName -> SymbolBinding[]
  const byScopeAndName = new Map<number, Map<string, SymbolBinding[]>>()

  for (const b of bindings) {
    declByFrom.set(b.declFrom, b)
    let nameMap = byScopeAndName.get(b.scopeId)
    if (!nameMap) {
      nameMap = new Map()
      byScopeAndName.set(b.scopeId, nameMap)
    }
    const key = normKey(b.name)
    let list = nameMap.get(key)
    if (!list) {
      list = []
      nameMap.set(key, list)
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
    const key = normKey(name)
    let cur: number | null = scopeId
    while (cur !== null) {
      const candidates = byScopeAndName.get(cur)?.get(key)
      if (candidates && candidates.length > 0) {
        // Prefer hoisted declarations (function/class/type/import/label) or variables declared before `pos`
        for (let i = candidates.length - 1; i >= 0; i--) {
          const c = candidates[i]
          const hoisted =
            c.kind === 'function' ||
            c.kind === 'method' ||
            c.kind === 'class' ||
            c.kind === 'struct' ||
            c.kind === 'interface' ||
            c.kind === 'trait' ||
            c.kind === 'type' ||
            c.kind === 'enum' ||
            c.kind === 'namespace' ||
            c.kind === 'macro' ||
            c.kind === 'label' ||
            c.kind === 'import'
          if (hoisted || c.declFrom <= pos) return c
        }
        return candidates[0]
      }
      cur = scopeById.get(cur)?.parentId ?? null
    }
    return null
  }

  // Dedicated Batch reference pass (`%VAR%`, `!VAR!`, `%%i`, `goto label`, `call :label`, `set VAR=...`)
  if (langId === 'bat') {
    const slice = fullText.slice(0, len)
    // 1. `%VAR%` and `!VAR!` expansions
    const varExpRe = /([%!])([A-Za-z_][A-Za-z0-9_.-]*)(?::[^%!\r\n]+)?\1/g
    let vm: RegExpExecArray | null
    while ((vm = varExpRe.exec(slice)) !== null) {
      const tokFrom = vm.index + 1
      if (isMaskedOffset(trivia.maskedIntervals, tokFrom) || declByFrom.has(tokFrom)) continue
      const target = lookupInLexicalChain(findInnermostScopeId(tokFrom), vm[2], tokFrom)
      if (!target || target.kind === 'label') continue
      target.references.push({
        from: tokFrom,
        to: tokFrom + vm[2].length,
        line: doc.lineAt(tokFrom).number,
        kind: 'read'
      })
    }
    // 2. `%%i` / `%%~dpi` FOR loop variables
    const forRefRe = /%%(?:~[fdpnxsatz$]*)?([A-Za-z])/gi
    let fm: RegExpExecArray | null
    while ((fm = forRefRe.exec(slice)) !== null) {
      const tokFrom = fm.index
      if (isMaskedOffset(trivia.maskedIntervals, tokFrom) || declByFrom.has(tokFrom)) continue
      const target = lookupInLexicalChain(findInnermostScopeId(tokFrom), `%%${fm[1]}`, tokFrom)
      if (!target) continue
      target.references.push({
        from: tokFrom,
        to: tokFrom + fm[0].length,
        line: doc.lineAt(tokFrom).number,
        kind: 'read'
      })
    }
    // 3. `goto label` / `call :label`
    const jumpRe = /\b(goto|call)\s+(:?)([A-Za-z0-9_.-]+)/gi
    let jm: RegExpExecArray | null
    while ((jm = jumpRe.exec(slice)) !== null) {
      if (isMaskedOffset(trivia.maskedIntervals, jm.index)) continue
      if (jm[1].toLowerCase() === 'call' && !jm[2]) continue
      const lbl = jm[3]
      if (lbl.toLowerCase() === 'eof') continue
      const tokFrom = jm.index + jm[0].length - lbl.length
      if (declByFrom.has(tokFrom)) continue
      const target = lookupInLexicalChain(0, lbl, tokFrom)
      if (!target || target.kind !== 'label') continue
      target.references.push({
        from: tokFrom,
        to: tokFrom + lbl.length,
        line: doc.lineAt(tokFrom).number,
        kind: 'call'
      })
    }
    // 4. Subsequent `set VAR=...` writes
    const setWriteRe = /\bset\s+(?:\/[apAP]\s+)?(?:"([A-Za-z_][A-Za-z0-9_.-]*)=|([A-Za-z_][A-Za-z0-9_.-]*)\s*[+\-*/%&|^]?=)/gi
    let swm: RegExpExecArray | null
    while ((swm = setWriteRe.exec(slice)) !== null) {
      const vName = swm[1] || swm[2]
      if (!vName) continue
      const tokFrom = swm.index + swm[0].indexOf(vName)
      if (isMaskedOffset(trivia.maskedIntervals, tokFrom) || declByFrom.has(tokFrom)) continue
      const target = lookupInLexicalChain(0, vName, tokFrom)
      if (!target || target.kind === 'label') continue
      target.references.push({
        from: tokFrom,
        to: tokFrom + vName.length,
        line: doc.lineAt(tokFrom).number,
        kind: 'write'
      })
    }
    return
  }

  // Pre-collect `(...)` pairs for Python keyword-argument guard so `foo(model=val)` NEVER marks `model` as a write!
  const parenRanges: Array<[number, number]> = []
  if (langId === 'python') {
    for (const [openPos, closePos] of trivia.bracePairs) {
      if (fullText[openPos] === '(') parenRanges.push([openPos, closePos])
    }
  }
  const isInsideParens = (pos: number): boolean => {
    for (const [s, e] of parenRanges) {
      if (pos > s && pos < e) return true
    }
    return false
  }

  // Optional Lezer style tag helper for accurate type-position classification when tree is available
  const tree = syntaxTree(state)
  const hasRichTree = tree.length > 0

  const identRe =
    langId === 'powershell'
      ? /[$@](?:(?:global|script|local|private):)?[A-Za-z_]\w*|[A-Za-z_][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*/g
      : langId === 'shellscript'
        ? /\$[A-Za-z_]\w*|[A-Za-z_][A-Za-z0-9_-]*/g
        : /\$?[A-Za-z_][\w$]*/g

  let m: RegExpExecArray | null
  while ((m = identRe.exec(fullText)) !== null) {
    if (m.index >= len) break
    let tokFrom = m.index
    let rawName = m[0]
    let hadDollar = false
    if (langId === 'powershell' && (rawName.startsWith('$') || rawName.startsWith('@')) && rawName.length > 1) {
      // Only treat `@params` as PowerShell splatting when preceded by whitespace / delimiter (not `user@host`)
      if (rawName.startsWith('@')) {
        const beforeAt = tokFrom > 0 ? fullText[tokFrom - 1] : ''
        if (beforeAt !== '' && !/[\s({;|]/.test(beforeAt)) continue
      }
      hadDollar = true
      const colonIdx = rawName.indexOf(':')
      if (colonIdx > 0) {
        tokFrom += colonIdx + 1
        rawName = rawName.slice(colonIdx + 1)
      } else {
        tokFrom += 1
        rawName = rawName.slice(1)
      }
    } else if ((langId === 'shellscript' || langId === 'php') && rawName.startsWith('$') && rawName.length > 1) {
      hadDollar = true
      tokFrom += 1
      rawName = rawName.slice(1)
    }
    const tokTo = tokFrom + rawName.length
    if (!hadDollar && RESERVED_WORDS.has(rawName)) continue
    if (isMaskedOffset(trivia.maskedIntervals, tokFrom)) continue
    if (declByFrom.has(tokFrom)) continue

    // Check previous non-whitespace char: skip property access `obj.prop` (unless `this.prop` / `self.prop`) and PowerShell `-Param` flags
    let p = tokFrom - 1
    while (p >= 0 && (fullText[p] === ' ' || fullText[p] === '\t')) p--
    const prevCh = p >= 0 ? fullText[p] : ''
    if (!hadDollar && langId === 'powershell' && prevCh === '-') {
      continue
    }
    if (prevCh === '.' || (prevCh === ':' && fullText[p - 1] === ':')) {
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

    // Python keyword argument guard: `ClaudeAgentOptions(model=val, effort="high")` -> `model` is a kwarg name, NOT a local write!
    // Skip `# ...` comments while walking backward across newlines so `foo(\n  a=1, # comment\n  b=2\n)` works too.
    if (langId === 'python' && nextCh === '=' && nextTwo !== '==' && isInsideParens(tokFrom)) {
      let back = tokFrom - 1
      while (back >= 0) {
        const bch = fullText[back]
        if (bch === ' ' || bch === '\t' || bch === '\n' || bch === '\r') {
          back--
          continue
        }
        const comment = findCommentContaining(trivia.comments, back)
        if (comment) {
          back = comment.from - 1
          continue
        }
        break
      }
      const prevNonWsAll = back >= 0 ? fullText[back] : ''
      if (prevNonWsAll === '(' || prevNonWsAll === ',') {
        continue
      }
    }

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
    // In PowerShell, variables MUST have `$` prefix while functions/classes/enums do NOT
    if (langId === 'powershell') {
      const isVarTarget = target.kind === 'variable' || target.kind === 'parameter' || target.kind === 'property'
      if (isVarTarget && !hadDollar && prevCh !== '.') continue
      if (!isVarTarget && hadDollar) continue
    }
    // In Shell, plain variable reads outside assignments require `$` or `${...}` (unless inside `((...))`)
    if (langId === 'shellscript') {
      const isVarTarget = target.kind === 'variable' || target.kind === 'constant'
      const isBracedVar = tokFrom >= 2 && fullText[tokFrom - 1] === '{' && fullText[tokFrom - 2] === '$'
      const isBracedPrefix = tokFrom >= 3 && (fullText[tokFrom - 1] === '#' || fullText[tokFrom - 1] === '!') && fullText[tokFrom - 2] === '{' && fullText[tokFrom - 3] === '$'
      const isWriteAssign = nextCh === '=' && nextTwo !== '=='
      if (isVarTarget && !hadDollar && !isBracedVar && !isBracedPrefix && !isWriteAssign) {
        continue
      }
    }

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
      (nextTwo === '??' && fullText[n + 2] === '=') ||
      nextTwo === '++' ||
      nextTwo === '--' ||
      fullText.slice(Math.max(0, tokFrom - 2), tokFrom) === '++' ||
      fullText.slice(Math.max(0, tokFrom - 2), tokFrom) === '--'
    ) {
      refKind = 'write'
    } else if (
      nextCh === '(' ||
      (nextCh === '!' && fullText[n + 1] === '(') ||
      ((langId === 'powershell' || langId === 'shellscript' || langId === 'vbscript') &&
        target.kind === 'function')
    ) {
      refKind = 'call'
    } else if (prevCh === '<' && /^[A-Z]/.test(rawName)) {
      const lineText = doc.lineAt(tokFrom).text
      refKind = /<\/|\/>/.test(lineText) ? 'call' : 'type'
    } else if (
      target.kind === 'type' ||
      target.kind === 'interface' ||
      target.kind === 'trait' ||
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

const SCRIPT_KEYWORDS_BY_LANG: Record<string, ReadonlySet<string>> = {
  powershell: new Set([
    'begin', 'break', 'catch', 'class', 'clean', 'continue', 'data', 'do', 'dynamicparam',
    'else', 'elseif', 'end', 'enum', 'exit', 'filter', 'finally', 'for', 'foreach',
    'function', 'hidden', 'if', 'in', 'param', 'process', 'return', 'static', 'switch',
    'throw', 'trap', 'try', 'until', 'using', 'while'
  ]),
  bat: new Set([
    'if', 'else', 'for', 'in', 'do', 'goto', 'call', 'exit', 'not', 'exist', 'defined',
    'errorlevel', 'equ', 'neq', 'lss', 'leq', 'gtr', 'geq', 'setlocal', 'endlocal',
    'enabledelayedexpansion', 'disabledelayedexpansion', 'shift', 'rem'
  ]),
  vbscript: new Set([
    'option', 'explicit', 'dim', 'redim', 'preserve', 'const', 'set', 'let', 'call',
    'sub', 'function', 'class', 'property', 'get', 'end', 'if', 'then', 'else', 'elseif',
    'select', 'case', 'for', 'to', 'step', 'each', 'in', 'next', 'do', 'while', 'until',
    'loop', 'wend', 'with', 'exit', 'on', 'error', 'resume', 'goto', 'public', 'private',
    'default', 'byval', 'byref', 'new', 'erase', 'execute', 'executeglobal', 'eval',
    'and', 'or', 'not', 'xor', 'mod', 'is', 'nothing', 'null', 'empty', 'true', 'false', 'me'
  ]),
  shellscript: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'for', 'in', 'do', 'done',
    'while', 'until', 'select', 'function', 'time', 'coproc', 'local', 'export',
    'readonly', 'declare', 'typeset', 'unset', 'return', 'exit', 'break', 'continue'
  ])
}

export function resolveSymbolAt(
  analysis: ScopeAnalysis,
  state: EditorState,
  pos: number
): ResolvedSymbolAt | null {
  const doc = state.doc
  if (doc.length === 0) return null
  const safePos = Math.max(0, Math.min(pos, doc.length))
  const langId = analysis.langId

  // 0. CSV / TSV / PSV / SSV cell hover & column binding resolution
  if (
    langId === 'csv' ||
    langId === 'tsv' ||
    langId === 'psv' ||
    langId === 'ssv'
  ) {
    const delim =
      langId === 'tsv'
        ? '\t'
        : langId === 'psv'
          ? '|'
          : langId === 'ssv'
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
      csvCell,
      tokenCategory: 'symbol'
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
        link,
        tokenCategory: 'symbol'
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
          link,
          tokenCategory: 'symbol'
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
        link,
        tokenCategory: 'symbol'
      }
    }
    return {
      binding: null,
      word: link.target,
      from: link.from,
      to: link.to,
      isDeclaration: false,
      link,
      tokenCategory: 'symbol'
    }
  }

  // 2b. Color literal under cursor (works in CSS, strings, JSON, code, Markdown)
  const colorHit = analysis.colors.find((c) => safePos >= c.from && safePos <= c.to)
  if (colorHit) {
    return {
      binding: null,
      word: colorHit.raw,
      from: colorHit.from,
      to: colorHit.to,
      isDeclaration: false,
      tokenCategory: 'color',
      colorLiteral: colorHit,
      literalRaw: colorHit.raw
    }
  }

  // 2c. Regex literal under cursor (JS/TS `/pattern/flags`)
  const regexHit = analysis.trivia.regexes.find((r) => safePos >= r.from && safePos <= r.to)
  if (regexHit) {
    const raw = doc.sliceString(regexHit.from, regexHit.to)
    return {
      binding: null,
      word: raw,
      from: regexHit.from,
      to: regexHit.to,
      isDeclaration: false,
      tokenCategory: 'regex',
      literalRaw: raw
    }
  }

  const lineObj = doc.lineAt(safePos)
  const rel = safePos - lineObj.from
  const txt = lineObj.text

  // 2d. URL inside strings or comments (`https://...` / `http://...`)
  const urlRe = /https?:\/\/[^\s"'`<>)\]]+/g
  let um: RegExpExecArray | null
  while ((um = urlRe.exec(txt)) !== null) {
    const uStart = um.index
    const uEnd = uStart + um[0].replace(/[.,;:!?]+$/, '').length
    if (rel >= uStart && rel <= uEnd) {
      const rawUrl = txt.slice(uStart, uEnd)
      return {
        binding: null,
        word: rawUrl,
        from: lineObj.from + uStart,
        to: lineObj.from + uEnd,
        isDeclaration: false,
        tokenCategory: 'url',
        literalRaw: rawUrl
      }
    }
  }

  // Stop resolving code tokens (script variables, decorators, numbers, keywords, symbols)
  // when inside a comment or masked literal string (double-quoted interpolated vars are unmasked).
  if (isMaskedOffset(analysis.trivia.maskedIntervals, safePos)) {
    return null
  }

  // 2e. Script-specific tokens (PowerShell, Batch, VBScript, Shell)
  if (langId === 'powershell') {
    // PowerShell splatting `@params` / `@script:params` -> resolve to `$params` variable
    const psSplatRe = /(?:^|[\s({;|])(@(?:(?:([A-Za-z_][A-Za-z0-9_]*):)?([A-Za-z_][A-Za-z0-9_]*)))/g
    let psm: RegExpExecArray | null
    while ((psm = psSplatRe.exec(txt)) !== null) {
      const sStart = psm.index + psm[0].indexOf(psm[1])
      const sEnd = sStart + psm[1].length
      if (rel >= sStart && rel <= sEnd) {
        const varName = psm[3]
        const varNameLower = varName.toLowerCase()
        const matchedBinding =
          analysis.bindings.find(
            (b) =>
              (b.kind === 'variable' || b.kind === 'parameter' || b.kind === 'property') &&
              b.name.toLowerCase() === varNameLower
          ) ?? null
        const dollarWord = psm[2] ? `$${psm[2]}:${varName}` : `$${varName}`
        return {
          binding: matchedBinding,
          word: matchedBinding ? matchedBinding.name : dollarWord,
          from: lineObj.from + sStart,
          to: lineObj.from + sEnd,
          isDeclaration: false,
          tokenCategory: 'symbol'
        }
      }
    }
    // `${braced var}`, `$env:NAME`, `$script:NAME`, `$_`, `$?`, `$PSScriptRoot`, etc.
    const psVarRe = /\$(?:\{[^}\r\n]+\}|([A-Za-z_][A-Za-z0-9_]*):([A-Za-z0-9_.-]+)|([?^$]|[A-Za-z_][A-Za-z0-9_]*))/g
    let pvm: RegExpExecArray | null
    while ((pvm = psVarRe.exec(txt)) !== null) {
      if (rel >= pvm.index && rel <= pvm.index + pvm[0].length) {
        const isEnv = pvm[1]?.toLowerCase() === 'env'
        return {
          binding: null,
          word: pvm[0],
          from: lineObj.from + pvm.index,
          to: lineObj.from + pvm.index + pvm[0].length,
          isDeclaration: false,
          tokenCategory: isEnv ? 'env-var' : 'symbol'
        }
      }
    }
    // PowerShell .NET type expressions (`[System.IO.Path]`, `[string[]]`) — resolve full qualified type name cleanly!
    const psTypeRe = /\[([A-Za-z_][A-Za-z0-9_.]*)(?:\[\])*\]/g
    let ptm: RegExpExecArray | null
    while ((ptm = psTypeRe.exec(txt)) !== null) {
      const tStart = ptm.index + 1
      const tEnd = tStart + ptm[1].length
      if (rel >= tStart && rel <= tEnd) {
        return {
          binding: null,
          word: ptm[1],
          from: lineObj.from + tStart,
          to: lineObj.from + tEnd,
          isDeclaration: false,
          tokenCategory: 'symbol'
        }
      }
    }
    // PowerShell `-eq`, `-match`, `-Verb`, `-FilePath`, `-Confirm:$false`
    const psFlagRe = /(?:^|[\s(|{;,])(-[A-Za-z_][A-Za-z0-9_]*)(?=$|[\s:;,|)}])/g
    let pfm: RegExpExecArray | null
    while ((pfm = psFlagRe.exec(txt)) !== null) {
      const fStart = pfm.index + pfm[0].indexOf(pfm[1])
      const fEnd = fStart + pfm[1].length
      if (rel >= fStart && rel <= fEnd) {
        return {
          binding: null,
          word: pfm[1],
          from: lineObj.from + fStart,
          to: lineObj.from + fEnd,
          isDeclaration: false,
          tokenCategory: 'cmdlet-flag'
        }
      }
    }
  }

  if (langId === 'bat') {
    // Batch parameter modifiers `%~dp0`, `%~nx1`, `%%~fni`, `%~$PATH:1`
    const modRe = /%{1,2}~[fdpnxsatz$]*(?:\$[A-Za-z0-9_]+:)?[0-9*A-Za-z]/gi
    let mm: RegExpExecArray | null
    while ((mm = modRe.exec(txt)) !== null) {
      if (rel >= mm.index && rel <= mm.index + mm[0].length) {
        return {
          binding: null,
          word: mm[0],
          from: lineObj.from + mm.index,
          to: lineObj.from + mm.index + mm[0].length,
          isDeclaration: false,
          tokenCategory: 'batch-modifier',
          literalRaw: mm[0]
        }
      }
    }
    // `%VAR%` / `!VAR!` environment or dynamic variables
    const batVarRe = /([%!])([A-Za-z_][A-Za-z0-9_.-]*)(?::[^%!\r\n]+)?\1/g
    let bvm: RegExpExecArray | null
    while ((bvm = batVarRe.exec(txt)) !== null) {
      if (rel >= bvm.index && rel <= bvm.index + bvm[0].length) {
        return {
          binding: null,
          word: bvm[0],
          from: lineObj.from + bvm.index,
          to: lineObj.from + bvm.index + bvm[0].length,
          isDeclaration: false,
          tokenCategory: 'env-var'
        }
      }
    }
    // `%%i` FOR variable
    const batForRe = /%%[A-Za-z]/g
    let bfm: RegExpExecArray | null
    while ((bfm = batForRe.exec(txt)) !== null) {
      if (rel >= bfm.index && rel <= bfm.index + bfm[0].length) {
        return {
          binding: null,
          word: bfm[0],
          from: lineObj.from + bfm.index,
          to: lineObj.from + bfm.index + bfm[0].length,
          isDeclaration: false,
          tokenCategory: 'symbol'
        }
      }
    }
    // Batch switches (`/f`, `/r`, `/d`, `/s`, `/q`, `/i`, `/a`, `/p`, `/mir`)
    const batFlagRe = /(?:^|[\s(])(\/[A-Za-z0-9?][A-Za-z0-9_-]*)(?=$|[\s:;,|&")])/g
    let bsw: RegExpExecArray | null
    while ((bsw = batFlagRe.exec(txt)) !== null) {
      const fStart = bsw.index + bsw[0].indexOf(bsw[1])
      const fEnd = fStart + bsw[1].length
      if (rel >= fStart && rel <= fEnd) {
        return {
          binding: null,
          word: bsw[1],
          from: lineObj.from + fStart,
          to: lineObj.from + fEnd,
          isDeclaration: false,
          tokenCategory: 'cmdlet-flag'
        }
      }
    }
    // `:label`
    const batLblRe = /(?:^|\s)(:[A-Za-z0-9_.-]+)/g
    let blm: RegExpExecArray | null
    while ((blm = batLblRe.exec(txt)) !== null) {
      if (blm[1].startsWith('::')) continue
      const lStart = blm.index + blm[0].indexOf(blm[1])
      const lEnd = lStart + blm[1].length
      if (rel >= lStart && rel <= lEnd) {
        return {
          binding: null,
          word: blm[1],
          from: lineObj.from + lStart,
          to: lineObj.from + lEnd,
          isDeclaration: false,
          tokenCategory: 'symbol'
        }
      }
    }
  }

  if (langId === 'vbscript') {
    // `WScript.Echo`, `Err.Number`, etc.
    const vbsDotRe = /\b(WScript|Err)\.([A-Za-z_]\w*)\b/gi
    let vdm: RegExpExecArray | null
    while ((vdm = vbsDotRe.exec(txt)) !== null) {
      if (rel >= vdm.index && rel <= vdm.index + vdm[0].length) {
        return {
          binding: null,
          word: vdm[0],
          from: lineObj.from + vdm.index,
          to: lineObj.from + vdm.index + vdm[0].length,
          isDeclaration: false,
          tokenCategory: 'symbol'
        }
      }
    }
  }

  if (langId === 'shellscript') {
    // `${var:-default}`, `${#var}`, `${var##*/}`
    const shExpRe = /\$\{[^}\r\n]+\}/g
    let sem: RegExpExecArray | null
    while ((sem = shExpRe.exec(txt)) !== null) {
      if (rel >= sem.index && rel <= sem.index + sem[0].length) {
        return {
          binding: null,
          word: sem[0],
          from: lineObj.from + sem.index,
          to: lineObj.from + sem.index + sem[0].length,
          isDeclaration: false,
          tokenCategory: 'shell-expansion',
          literalRaw: sem[0]
        }
      }
    }
    // Special params `$?`, `$@`, `$*`, `$#`, `$$`, `$!`, `$-`, `$0`..`$9`, `$IFS`, `$PIPESTATUS`
    const shSpRe = /\$(?:[?@*#$!\-0-9]|[A-Za-z_][A-Za-z0-9_]*)/g
    let ssm: RegExpExecArray | null
    while ((ssm = shSpRe.exec(txt)) !== null) {
      if (rel >= ssm.index && rel <= ssm.index + ssm[0].length) {
        return {
          binding: null,
          word: ssm[0],
          from: lineObj.from + ssm.index,
          to: lineObj.from + ssm.index + ssm[0].length,
          isDeclaration: false,
          tokenCategory: 'env-var'
        }
      }
    }
    // Shell CLI flags & test operators (`-euo`, `-rf`, `-f`, `-d`, `-z`, `--amend`, `--rm`)
    const shFlagRe = /(?:^|[\s\[(|;])(--[A-Za-z0-9][A-Za-z0-9_-]*|-[A-Za-z0-9]+)(?=$|[\s=;,|)\]])/g
    let sfm: RegExpExecArray | null
    while ((sfm = shFlagRe.exec(txt)) !== null) {
      const fStart = sfm.index + sfm[0].indexOf(sfm[1])
      const fEnd = fStart + sfm[1].length
      if (rel >= fStart && rel <= fEnd) {
        return {
          binding: null,
          word: sfm[1],
          from: lineObj.from + fStart,
          to: lineObj.from + fEnd,
          isDeclaration: false,
          tokenCategory: 'cmdlet-flag'
        }
      }
    }
  }

  // 2f. Decorators (`@name`) and Rust attributes (`#[attr]` / `#![attr]`)
  if (langId === 'rust') {
    const rustAttrRe = /#!?\[\s*([A-Za-z_][A-Za-z0-9_:]*)/g
    let ram: RegExpExecArray | null
    while ((ram = rustAttrRe.exec(txt)) !== null) {
      if (rel >= ram.index && rel <= ram.index + ram[0].length) {
        return {
          binding: null,
          word: `#[${ram[1]}]`,
          from: lineObj.from + ram.index,
          to: lineObj.from + ram.index + ram[0].length,
          isDeclaration: false,
          tokenCategory: 'decorator'
        }
      }
    }
  } else if (langId !== 'bat' && langId !== 'powershell') {
    const decRe = /@([A-Za-z_][A-Za-z0-9_.]*)/g
    let dcm: RegExpExecArray | null
    while ((dcm = decRe.exec(txt)) !== null) {
      if (rel >= dcm.index && rel <= dcm.index + dcm[0].length) {
        return {
          binding: null,
          word: dcm[0],
          from: lineObj.from + dcm.index,
          to: lineObj.from + dcm.index + dcm[0].length,
          isDeclaration: false,
          tokenCategory: 'decorator'
        }
      }
    }
  }

  // 2g. Numeric literals (`0xFF`, `0b1010`, `0o755`, Unix timestamps, integers/floats)
  const numRe = /(?<![A-Za-z0-9_$.])(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)(?:[nLuU]|_[A-Za-z0-9]+)?\b/g
  let nm: RegExpExecArray | null
  while ((nm = numRe.exec(txt)) !== null) {
    if (rel >= nm.index && rel <= nm.index + nm[0].length) {
      const raw = nm[0]
      return {
        binding: null,
        word: raw,
        from: lineObj.from + nm.index,
        to: lineObj.from + nm.index + raw.length,
        isDeclaration: false,
        tokenCategory: 'number',
        literalRaw: raw
      }
    }
  }

  // 3. Extract identifier / CSS `--var` / PowerShell hyphenated cmdlet / Rust `macro!` / keyword
  const allowHyphen =
    langId === 'powershell' ||
    langId === 'shellscript' ||
    langId === 'css' ||
    langId === 'scss' ||
    langId === 'less' ||
    langId === 'html' ||
    langId === 'svg' ||
    langId === 'xml' ||
    langId === 'yaml' ||
    langId === 'toml'

  const isWordChar = (ch: string): boolean => (allowHyphen ? /[A-Za-z0-9_$-]/.test(ch) : /[A-Za-z0-9_$]/.test(ch))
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
  // Trim trailing `-`
  while (word.endsWith('-')) {
    word = word.slice(0, -1)
    e--
  }

  // Include Rust macro `!` suffix (`println!`, `vec!`, `assert_eq!`)
  if (langId === 'rust' && word && txt[e] === '!') {
    word += '!'
    e++
  }

  // Include PowerShell provider drive colon (`HKLM:`, `HKCU:`, `Env:`, `Cert:`)
  if (
    langId === 'powershell' &&
    word &&
    txt[e] === ':' &&
    txt[e + 1] !== ':' &&
    /^(?:HKLM|HKCU|HKCR|HKU|HKCC|Env|Cert|Alias|Function|Variable|WSMan)$/i.test(word)
  ) {
    word += ':'
    e++
  }

  if (!word || /^\d/.test(word)) return null

  const scriptKwSet = SCRIPT_KEYWORDS_BY_LANG[langId]
  const isKeyword =
    RESERVED_WORDS.has(word) ||
    (scriptKwSet !== undefined && scriptKwSet.has(word.toLowerCase())) ||
    (langId === 'sql' &&
      /^(?:select|from|where|join|inner|left|right|outer|on|group|order|by|having|insert|into|values|update|set|delete|create|alter|drop|table|view|index|with|as|and|or|not|null|distinct|limit|offset|union|case|when|then|else|end)$/i.test(
        word
      ))

  return {
    binding: null,
    word,
    from: lineObj.from + s,
    to: lineObj.from + e,
    isDeclaration: false,
    tokenCategory: isKeyword ? 'keyword' : 'symbol'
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
  if (lezerCls.includes('tok-keyword') || lezerCls.includes('tok-modifier')) return 'ci-syn-kw'
  if (
    lezerCls.includes('tok-typeName') ||
    lezerCls.includes('tok-className') ||
    lezerCls.includes('tok-namespace')
  ) {
    return 'ci-syn-type'
  }
  if (lezerCls.includes('tok-regexp')) return 'ci-syn-regexp'
  if (lezerCls.includes('tok-string') || lezerCls.includes('tok-escape')) return 'ci-syn-str'
  if (lezerCls.includes('tok-bool')) return 'ci-syn-bool'
  if (lezerCls.includes('tok-atom') || lezerCls.includes('tok-null')) return 'ci-syn-atom'
  if (lezerCls.includes('tok-number')) return 'ci-syn-num'
  if (lezerCls.includes('tok-comment')) return 'ci-syn-comment'
  if (lezerCls.includes('tok-macroName')) return 'ci-syn-macro'
  if (lezerCls.includes('tok-attributeName')) return 'ci-syn-attr'
  if (lezerCls.includes('tok-propertyName')) return 'ci-syn-prop'
  if (lezerCls.includes('tok-meta')) return 'ci-syn-meta'
  if (lezerCls.includes('tok-tagName')) return 'ci-syn-tag'
  if (lezerCls.includes('tok-labelName') || lezerCls.includes('tok-definition')) return 'ci-syn-fn'
  if (lezerCls.includes('tok-variableName')) return 'ci-syn-var'
  if (lezerCls.includes('tok-operator')) return 'ci-syn-op'
  if (lezerCls.includes('tok-punctuation')) return 'ci-syn-punct'
  return ''
}

export function tokenizeSyntaxLine(code: string, langId = 'typescript'): HighlightTokenSpan[] {
  const out: HighlightTokenSpan[] = []
  let i = 0
  const len = code.length
  const useHash = HASH_COMMENT_LANG_SET.has(langId)
  const isPS = langId === 'powershell'
  const isBat = langId === 'bat'
  const isVbs = langId === 'vbscript'
  const isSh = langId === 'shellscript'

  const push = (text: string, cls: string): void => {
    if (!text) return
    const last = out[out.length - 1]
    if (last && last.cls === cls) last.text += text
    else out.push({ text, cls })
  }

  while (i < len) {
    const ch = code[i]
    if (isPS && ch === '<' && code[i + 1] === '#') {
      const endIdx = code.indexOf('#>', i + 2)
      const end = endIdx === -1 ? len : endIdx + 2
      push(code.slice(i, end), 'ci-tok-com')
      i = end
      continue
    }
    if (isVbs && ch === "'") {
      const nl = code.indexOf('\n', i)
      const end = nl === -1 ? len : nl
      push(code.slice(i, end), 'ci-tok-com')
      i = end
      continue
    }
    if (isBat && ch === ':' && code[i + 1] === ':') {
      const nl = code.indexOf('\n', i)
      const end = nl === -1 ? len : nl
      push(code.slice(i, end), 'ci-tok-com')
      i = end
      continue
    }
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
    if (isBat && (ch === '%' || ch === '!')) {
      const m =
        /^(?:%{1,2}~[fdpnxsatz$]*(?:\$[A-Za-z0-9_]+:)?[0-9*A-Za-z]|%%[A-Za-z]|%[A-Za-z_][A-Za-z0-9_.-]*(?::[^%\r\n]+)?%|![A-Za-z_][A-Za-z0-9_.-]*(?::[^!\r\n]+)?!|%[0-9*])/i.exec(
          code.slice(i)
        )
      if (m) {
        push(m[0], 'ci-tok-type')
        i += m[0].length
        continue
      }
    }
    if ((isPS || isSh) && ch === '$') {
      const m = /^\$(?:\{[^}\r\n]+\}|[A-Za-z_][A-Za-z0-9_]*:[A-Za-z0-9_.-]+|[?@*#$!\-^0-9]|[A-Za-z_][A-Za-z0-9_]*)/.exec(
        code.slice(i)
      )
      if (m) {
        const lower = m[0].toLowerCase()
        push(m[0], lower === '$true' || lower === '$false' || lower === '$null' ? 'ci-tok-num' : 'ci-tok-type')
        i += m[0].length
        continue
      }
    }
    if (ch === '"' || (ch === "'" && !isVbs) || ch === '`') {
      const q = ch
      const s = i
      i++
      while (i < len) {
        if (code[i] === (isPS ? '`' : '\\')) {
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
    if (isPS && ch === '-' && /[A-Za-z]/.test(code[i + 1] ?? '')) {
      const s = i
      i++
      while (i < len && /[A-Za-z0-9_]/.test(code[i])) i++
      push(code.slice(s, i), 'ci-tok-prop')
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
      const allowHyphen = isPS || isSh
      while (i < len && (allowHyphen ? /[A-Za-z0-9_$-]/.test(code[i]) : /[A-Za-z0-9_$]/.test(code[i]))) i++
      const word = code.slice(s, i)
      const lower = word.toLowerCase()
      let k = i
      while (k < len && code[k] === ' ') k++
      const scriptKw = SCRIPT_KEYWORDS_BY_LANG[langId]
      if (UNIVERSAL_KEYWORDS.has(word) || (scriptKw && scriptKw.has(lower))) {
        push(word, 'ci-tok-kw')
      } else if (word === 'true' || word === 'false' || word === 'null' || word === 'undefined' || word === 'True' || word === 'False' || word === 'None') {
        push(word, 'ci-tok-num')
      } else if (isPS && /^[A-Za-z]+-[A-Za-z]/.test(word)) {
        push(word, 'ci-tok-fn')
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
