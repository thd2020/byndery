// Cutting-Edge Desktop IDE Hover Cards (JetBrains / Zed / Xcode / Pylance 4-Zone Anatomy):
//   1. Pretty Diagnostic Card (3px severity accent, SVG icon, source(rule), inline code spans, Quick Fix, Copy)
//   2. Variable & Constant Card (no double-boxing, inline swatch chip, clean metadata strip, syntax well)
//   3. Definition Card (symbol icon, container breadcrumb, modifiers, signature well, 2-col @param grid,
//      @returns / @throws / @deprecated callouts, rich markdown + secondary code blocks, cross-file & LSP merge)
//   4. Built-in / Keyword / Cmdlet / Decorator Cards (via `builtin-hover-catalog.ts`, no irrelevant F12/Rename)
//   5. Specialized Literal Cards: Color (swatch + HEX/RGB/HSL + WCAG contrast), Number (base conversions / Unix epoch),
//      Regex (flag breakdown + capture groups), and URL (Open Link + Copy URL)

import { forEachDiagnostic, type Action, type Diagnostic } from '@codemirror/lint'
import type { EditorState, Extension } from '@codemirror/state'
import { EditorView, closeHoverTooltips, hoverTooltip, type Tooltip } from '@codemirror/view'
import type { WorkspaceSymbolMatch } from '../../../../shared/api.ts'
import { basename } from '../../../../shared/paths.ts'
import {
  lookupBuiltinHover,
  type BuiltinHoverInfo,
  type BuiltinHoverParam
} from './builtin-hover-catalog.ts'
import {
  goToDefinitionAt,
  openInlineRenameAt,
  openPeekAt,
  type NavigationContextOptions
} from './navigation-peek.ts'
import {
  analyzeDocumentScope,
  extractColorLiteralsInRange,
  findEnclosingScopesAt,
  highlightCodeSnippet,
  normalizeLangId,
  parseCssColorLiteral,
  parseDocCommentText,
  resolveSymbolAt,
  rgbToHsl,
  type ColorLiteralSpan,
  type HighlightTokenSpan,
  type ResolvedSymbolAt,
  type ScopeAnalysis,
  type SymbolBinding,
  type SymbolKind,
  type SymbolParameter
} from './scope-analyzer.ts'
import type { SemanticDiagnostic } from './semantic-lint.ts'

// Forward-compatible structural extensions for fields added in parallel to `scope-analyzer.ts`
type ExtendedSymbolBinding = SymbolBinding & {
  containerName?: string
  isAsync?: boolean
  isStatic?: boolean
  visibility?: 'public' | 'private' | 'protected' | 'internal'
  throwsDoc?: string | null
}

type TokenCategory =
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

type ExtendedResolvedSymbolAt = ResolvedSymbolAt & {
  tokenCategory?: TokenCategory
  colorLiteral?: ColorLiteralSpan
  literalRaw?: string
}

export interface DiagnosticCardItem {
  from: number
  to: number
  severity: Diagnostic['severity']
  sourceLabel: string
  message: string
  actions: readonly Action[]
}

export interface VariableCardData {
  cardType: 'variable'
  kindChip: string
  symbolKind?: SymbolKind | string
  name: string
  containerName?: string
  originLabel?: string
  originLocation?: { path: string; line: number; col: number }
  typeBadge: string | null
  scopeLabel: string
  mutable: boolean
  exported?: boolean
  isStatic?: boolean
  visibility?: string
  readsCount: number
  writesCount: number
  valuePreview: string | null
  colorSwatch: string | null
  signature: string
  highlightedSignature: HighlightTokenSpan[]
  docSummary: string | null
  exampleCode?: string
  aliases?: string[]
  deprecated: boolean | string
  isBuiltin?: boolean
  canRename?: boolean
}

export interface DefinitionCardData {
  cardType: 'definition'
  kindChip: string
  symbolKind: SymbolKind | string
  name: string
  containerName?: string
  originLabel: string
  originLocation?: { path: string; line: number; col: number }
  typeBadge?: string | null
  isAsync?: boolean
  isStatic?: boolean
  visibility?: string
  exported?: boolean
  referencesCount?: number
  signature: string
  highlightedSignature: HighlightTokenSpan[]
  parameters: SymbolParameter[]
  returnsDoc: string | null
  throwsDoc?: string | null
  docSummary: string | null
  exampleCode?: string
  aliases?: string[]
  deprecated: boolean | string
  lspExtraMarkdown?: string
  isBuiltin?: boolean
  isLink?: boolean
  linkTarget?: string
  canRename?: boolean
}

export interface ColorCardData {
  cardType: 'color'
  raw: string
  cssColor: string
  r: number
  g: number
  b: number
  a: number
  hex: string
  rgb: string
  hsl: string
  luminance: number
  contrastDark: number
  contrastLight: number
}

export interface NumberCardData {
  cardType: 'number'
  raw: string
  kindLabel: string
  rows: Array<{ label: string; value: string }>
  copyPrimary: { label: string; value: string }
  copySecondary?: { label: string; value: string }
}

export interface RegexCardData {
  cardType: 'regex'
  raw: string
  pattern: string
  flags: string
  flagDetails: Array<{ flag: string; label: string }>
  captureGroupCount: number
  namedGroups: string[]
}

export interface UrlCardData {
  cardType: 'url'
  url: string
  protocol: string
  host: string
  pathname: string
}

export type HoverCardData =
  | VariableCardData
  | DefinitionCardData
  | ColorCardData
  | NumberCardData
  | RegexCardData
  | UrlCardData

export interface HoverCardBundle {
  from: number
  to: number
  langId: string
  diagnostics: DiagnosticCardItem[]
  card: HoverCardData | null
}

export interface HoverCardsOptions extends NavigationContextOptions {
  enableHoverCards?: () => boolean
}

// ── Fast In-Memory Cross-File Symbol LRU Cache (0ms repeated hovers) ─────────

interface CachedCrossFileEntry {
  matches: WorkspaceSymbolMatch[]
  at: number
}

const crossFileCache = new Map<string, CachedCrossFileEntry>()
const CROSS_FILE_CACHE_TTL_MS = 15_000
const CROSS_FILE_CACHE_MAX = 200

async function lookupWorkspaceSymbolCached(
  opts: HoverCardsOptions,
  symbol: string
): Promise<WorkspaceSymbolMatch[]> {
  const root = opts.getRoot()
  const docPath = opts.getPath()
  if (!root || !symbol || !opts.bridge?.symbols?.lookupDefinitions) return []

  const cacheKey = `${root}::${docPath}::${symbol}`
  const now = Date.now()
  const hit = crossFileCache.get(cacheKey)
  if (hit && now - hit.at < CROSS_FILE_CACHE_TTL_MS) {
    return hit.matches
  }

  try {
    const res = await opts.bridge.symbols.lookupDefinitions(root, symbol, docPath, 6)
    const list = Array.isArray(res) ? res : []
    if (crossFileCache.size >= CROSS_FILE_CACHE_MAX) {
      const oldest = crossFileCache.keys().next().value
      if (oldest) crossFileCache.delete(oldest)
    }
    crossFileCache.set(cacheKey, { matches: list, at: Date.now() })
    return list
  } catch {
    return []
  }
}

// ── Classification, Signature Highlighting & Markdown Helpers ────────────────

const VARIABLE_CARD_KINDS = new Set<string>([
  'variable',
  'constant',
  'parameter',
  'property',
  'css-var',
  'config-key',
  'column',
  'enum-member'
])

function kindChipLabel(kind: SymbolKind | string, mutable: boolean): string {
  switch (kind) {
    case 'constant':
      return 'const'
    case 'variable':
      return mutable ? 'let' : 'const'
    case 'parameter':
      return 'param'
    case 'property':
      return 'prop'
    case 'css-var':
      return 'css var'
    case 'config-key':
      return 'key'
    case 'column':
      return 'column'
    case 'function':
      return 'fn'
    case 'method':
      return 'method'
    case 'class':
      return 'class'
    case 'struct':
      return 'struct'
    case 'interface':
      return 'interface'
    case 'trait':
      return 'trait'
    case 'type':
      return 'type'
    case 'enum':
      return 'enum'
    case 'enum-member':
      return 'enum'
    case 'namespace':
      return 'namespace'
    case 'macro':
      return 'macro'
    case 'decorator':
      return 'decorator'
    case 'label':
      return 'label'
    case 'import':
      return 'import'
    case 'selector':
      return 'selector'
    case 'html-id':
      return 'id'
    case 'heading':
      return 'heading'
    case 'keyword':
      return 'keyword'
    case 'cmdlet':
      return 'cmdlet'
    case 'builtin':
      return 'builtin'
    case 'color':
      return 'color'
    case 'regex':
      return 'regex'
    case 'number':
      return 'number'
    case 'url':
      return 'url'
    default:
      return String(kind)
  }
}

/**
 * Highlights a declaration signature using the live Lezer syntax tree when the
 * non-whitespace-trimmed slice of `[statementFrom, statementTo]` matches `sigText`,
 * preventing leading indentation from leaking into `<pre>` or truncating the tail.
 */
function highlightDeclarationSignature(
  sigText: string,
  langId: string,
  state?: EditorState,
  statementFrom?: number,
  statementTo?: number
): HighlightTokenSpan[] {
  if (
    state &&
    typeof statementFrom === 'number' &&
    typeof statementTo === 'number' &&
    sigText.length > 0
  ) {
    const docLen = state.doc.length
    const rawFrom = Math.max(0, Math.min(statementFrom, docLen))
    const rawTo = Math.max(rawFrom, Math.min(statementTo, docLen))
    if (rawTo > rawFrom) {
      const rawSlice = state.doc.sliceString(rawFrom, rawTo)
      const leadWs = rawSlice.length - rawSlice.trimStart().length
      const trimmedFrom = rawFrom + leadWs
      const trimmedTo = Math.min(rawTo, trimmedFrom + sigText.length)
      if (trimmedTo > trimmedFrom && state.doc.sliceString(trimmedFrom, trimmedTo) === sigText) {
        return highlightCodeSnippet(sigText, langId, state, trimmedFrom, trimmedTo)
      }
    }
  }
  return highlightCodeSnippet(sigText, langId)
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/<br\s*\/?>/gi, '\n')
}

/**
 * Extracts the primary signature code block from LSP hover markdown while
 * preserving ALL secondary fenced code blocks in-place inside `prose`.
 */
function parseLspHoverMarkdown(raw: string): { codeBlock: string | null; prose: string } {
  const lines = decodeHtmlEntities(raw.replace(/\r\n/g, '\n')).split('\n')
  let firstCodeBlock: string | null = null
  const proseLines: string[] = []
  let i = 0

  while (i < lines.length) {
    const trimmed = lines[i].trim()
    if (/^```/.test(trimmed)) {
      const openFence = trimmed
      i++
      const buf: string[] = []
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        buf.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const blockBody = buf.join('\n').trim()
      if (blockBody.length > 0) {
        if (firstCodeBlock === null) {
          firstCodeBlock = blockBody
        } else {
          proseLines.push(openFence, blockBody, '```')
        }
      }
      continue
    }
    if (/^-{3,}$/.test(trimmed) || /^\*{3,}$/.test(trimmed)) {
      if (proseLines.length > 0 && proseLines[proseLines.length - 1] !== '') {
        proseLines.push('')
      }
      i++
      continue
    }
    proseLines.push(lines[i])
    i++
  }

  return {
    codeBlock: firstCodeBlock,
    prose: proseLines.join('\n').trim()
  }
}

function resolveContainerName(
  binding: ExtendedSymbolBinding,
  analysis: ScopeAnalysis
): string | undefined {
  if (binding.containerName) return binding.containerName
  if (binding.scopeId === 0) return undefined
  const chain = findEnclosingScopesAt(analysis, binding.declFrom)
  for (let i = chain.length - 1; i >= 0; i--) {
    const sc = chain[i]
    if (sc.id === 0 || sc.kind === 'block') continue
    if (sc.name && sc.name !== binding.name) {
      return sc.kind === 'function' || sc.kind === 'method' || sc.kind === 'arrow'
        ? `${sc.name}()`
        : sc.name
    }
  }
  return undefined
}

function valueAddsNewInfo(valuePreview: string | null, signature: string): boolean {
  if (!valuePreview) return false
  const v = valuePreview.trim()
  if (!v) return false
  if (signature.includes(v)) return false
  const unquoted = v.replace(/^["'`]|["'`]$/g, '')
  if (unquoted.length >= 2 && signature.includes(unquoted)) return false
  return true
}

// ── Specialized Literal Card Builders (Color, Number, Regex, URL) ────────────

function relativeLuminance(r: number, g: number, b: number): number {
  const lin = (c: number): number => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function compositeOver(
  r: number,
  g: number,
  b: number,
  a: number,
  bgR: number,
  bgG: number,
  bgB: number
): [number, number, number] {
  const alpha = Math.max(0, Math.min(1, a))
  return [
    Math.round(r * alpha + bgR * (1 - alpha)),
    Math.round(g * alpha + bgG * (1 - alpha)),
    Math.round(b * alpha + bgB * (1 - alpha))
  ]
}

function contrastRatio(lum1: number, lum2: number): number {
  const lighter = Math.max(lum1, lum2)
  const darker = Math.min(lum1, lum2)
  return (lighter + 0.05) / (darker + 0.05)
}

function buildColorCardData(color: Omit<ColorLiteralSpan, 'from' | 'to'>): ColorCardData {
  const hex2 = (n: number): string => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  const a = Math.max(0, Math.min(1, color.a))
  const alphaFixed = Number(a.toFixed(2))
  const hex =
    a < 1
      ? `#${hex2(color.r)}${hex2(color.g)}${hex2(color.b)}${hex2(a * 255)}`
      : `#${hex2(color.r)}${hex2(color.g)}${hex2(color.b)}`
  const rgb =
    a < 1
      ? `rgba(${color.r}, ${color.g}, ${color.b}, ${alphaFixed})`
      : `rgb(${color.r}, ${color.g}, ${color.b})`
  const [h, s, l] = rgbToHsl(color.r, color.g, color.b)
  const hsl = a < 1 ? `hsla(${h}, ${s}%, ${l}%, ${alphaFixed})` : `hsl(${h}, ${s}%, ${l}%)`

  const lum = relativeLuminance(color.r, color.g, color.b)
  const [dr, dg, db] = compositeOver(color.r, color.g, color.b, a, 30, 30, 35)
  const [lr, lg, lb] = compositeOver(color.r, color.g, color.b, a, 255, 255, 255)
  const lumDarkBg = relativeLuminance(30, 30, 35) // #1e1e23
  const lumLightBg = 1.0 // #ffffff

  return {
    cardType: 'color',
    raw: color.raw,
    cssColor: color.cssColor,
    r: color.r,
    g: color.g,
    b: color.b,
    a,
    hex,
    rgb,
    hsl,
    luminance: lum,
    contrastDark: contrastRatio(relativeLuminance(dr, dg, db), lumDarkBg),
    contrastLight: contrastRatio(relativeLuminance(lr, lg, lb), lumLightBg)
  }
}

function groupBinary(bin: string): string {
  const padLen = Math.ceil(bin.length / 4) * 4
  const padded = bin.padStart(padLen, '0')
  return padded.replace(/(.{4})(?=.)/g, '$1_')
}

function buildNumberCardData(raw: string): NumberCardData | null {
  const clean = raw.trim().replace(/_/g, '').replace(/[nNuUlL]+$/, '')
  if (!clean) return null

  // Base-prefixed integer: 0x..., 0b..., 0o...
  if (/^0[xX][0-9a-fA-F]+$/.test(clean) || /^0[bB][01]+$/.test(clean) || /^0[oO][0-7]+$/.test(clean)) {
    try {
      const val = BigInt(clean)
      const kindLabel = /^0[xX]/.test(clean) ? 'hex' : /^0[bB]/.test(clean) ? 'binary' : 'octal'
      const decStr = val.toString(10)
      const hexStr = `0x${val.toString(16).toUpperCase()}`
      const octStr = `0o${val.toString(8)}`
      const binRaw = val.toString(2)
      const rows: Array<{ label: string; value: string }> = [
        { label: 'Dec', value: decStr },
        { label: 'Hex', value: hexStr }
      ]
      if (binRaw.length <= 64) {
        rows.push({ label: 'Bin', value: `0b${groupBinary(binRaw)}` })
      }
      rows.push({ label: 'Oct', value: octStr })
      return {
        cardType: 'number',
        raw,
        kindLabel,
        rows,
        copyPrimary: { label: 'Copy Dec', value: decStr },
        copySecondary: { label: 'Copy Hex', value: hexStr }
      }
    } catch {
      return null
    }
  }

  // 10-digit (seconds) or 13-digit (milliseconds) Unix Epoch Timestamps (years ~2001..2099)
  if (/^\d{10}$/.test(clean) || /^\d{13}$/.test(clean)) {
    const n = Number(clean)
    const isMs = clean.length === 13
    const ms = isMs ? n : n * 1000
    // Bound to realistic epoch timestamps (2001-09-09 through 2099-12-31)
    if (ms >= 1_000_000_000_000 && ms <= 4_102_444_800_000) {
      const dt = new Date(ms)
      if (!Number.isNaN(dt.getTime())) {
        const utcIso = dt.toISOString()
        const utcPretty = utcIso.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
        const localStr = dt.toLocaleString()
        return {
          cardType: 'number',
          raw,
          kindLabel: 'unix timestamp',
          rows: [
            { label: 'UTC', value: utcPretty },
            { label: 'Local', value: localStr },
            { label: 'Unit', value: isMs ? 'Milliseconds (13-digit)' : 'Seconds (10-digit)' }
          ],
          copyPrimary: { label: 'Copy ISO', value: utcIso },
          copySecondary: { label: 'Copy Local', value: localStr }
        }
      }
    }
  }

  return null
}

const REGEX_FLAG_LABELS: Record<string, string> = {
  g: 'global',
  i: 'case-insensitive',
  m: 'multiline',
  s: 'dotAll',
  u: 'unicode',
  v: 'unicodeSets',
  y: 'sticky',
  d: 'hasIndices'
}

function buildRegexCardData(raw: string): RegexCardData | null {
  const m = /^\/((?:\\.|[^\\/\r\n])+)\/([dgimsuvy]*)$/.exec(raw.trim())
  if (!m) return null
  const pattern = m[1]
  const flags = m[2] ?? ''

  // Verify valid JS regex syntax so division expressions are never mistaken for regexes
  try {
    new RegExp(pattern, flags)
  } catch {
    return null
  }

  let captureGroupCount = 0
  const namedGroups: string[] = []
  let inCharClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false
      continue
    }
    if (inCharClass) continue
    if (ch === '(') {
      if (pattern[i + 1] === '?') {
        const named = /^\(\?<([A-Za-z_$][\w$]*)>/.exec(pattern.slice(i))
        if (named) {
          captureGroupCount++
          namedGroups.push(named[1])
        }
      } else {
        captureGroupCount++
      }
    }
  }

  const seenFlags = new Set<string>()
  const flagDetails: Array<{ flag: string; label: string }> = []
  for (const ch of flags) {
    if (seenFlags.has(ch)) continue
    seenFlags.add(ch)
    if (REGEX_FLAG_LABELS[ch]) {
      flagDetails.push({ flag: ch, label: REGEX_FLAG_LABELS[ch] })
    }
  }

  return {
    cardType: 'regex',
    raw: raw.trim(),
    pattern,
    flags,
    flagDetails,
    captureGroupCount,
    namedGroups
  }
}

function buildUrlCardData(raw: string): UrlCardData | null {
  const cleaned = raw.trim().replace(/[),.;:!?]+$/, '')
  if (!/^https?:\/\//i.test(cleaned)) return null
  try {
    const parsed = new URL(cleaned)
    return {
      cardType: 'url',
      url: cleaned,
      protocol: parsed.protocol.replace(/:$/, ''),
      host: parsed.host,
      pathname: `${parsed.pathname}${parsed.search}${parsed.hash}` || '/'
    }
  } catch {
    return null
  }
}

function builtinToHoverCard(info: BuiltinHoverInfo, langId: string): VariableCardData | DefinitionCardData {
  const highlighted = highlightCodeSnippet(info.signature, langId)
  if (info.cardType === 'variable') {
    return {
      cardType: 'variable',
      kindChip: info.kindChip,
      symbolKind: info.symbolKind,
      name: info.name,
      containerName: info.containerName,
      originLabel: info.originLabel,
      typeBadge: info.typeBadge ?? null,
      scopeLabel: info.originLabel,
      mutable: false,
      readsCount: 0,
      writesCount: 0,
      valuePreview: null,
      colorSwatch: null,
      signature: info.signature,
      highlightedSignature: highlighted,
      docSummary: info.docSummary,
      exampleCode: info.exampleCode,
      aliases: info.aliases,
      deprecated: info.deprecated ?? false,
      isBuiltin: true,
      canRename: false
    }
  }
  return {
    cardType: 'definition',
    kindChip: info.kindChip,
    symbolKind: info.symbolKind,
    name: info.name,
    containerName: info.containerName,
    originLabel: info.originLabel,
    typeBadge: info.typeBadge ?? null,
    signature: info.signature,
    highlightedSignature: highlighted,
    parameters: (info.parameters ?? []).map((p: BuiltinHoverParam) => ({
      name: p.name,
      type: p.type,
      defaultValue: p.defaultValue,
      doc: p.doc
    })),
    returnsDoc: info.returnsDoc ?? null,
    docSummary: info.docSummary,
    exampleCode: info.exampleCode,
    aliases: info.aliases,
    deprecated: info.deprecated ?? false,
    isBuiltin: true,
    canRename: false
  }
}

function isPosInCondition(lineText: string, rel: number): boolean {
  const before = lineText.slice(0, rel)
  return /\b(?:if|elif|elsif|elseif|while|until|when|unless)\b|(?:\[\s|\[\[\s)/i.test(before)
}

interface ProbedSpecialToken {
  from: number
  to: number
  category: TokenCategory
  raw: string
  color?: ColorLiteralSpan
}

function probeLiteralOnlyAt(
  state: EditorState,
  pos: number,
  analysis: ScopeAnalysis,
  langId: string
): ProbedSpecialToken | null {
  const safePos = Math.max(0, Math.min(pos, state.doc.length))
  const line = state.doc.lineAt(safePos)
  const rel = safePos - line.from
  const txt = line.text

  // 1. Color literal (from analysis.colors or line scan)
  const existingColor = analysis.colors.find((c) => safePos >= c.from && safePos <= c.to)
  if (existingColor) {
    return {
      from: existingColor.from,
      to: existingColor.to,
      category: 'color',
      raw: existingColor.raw,
      color: existingColor
    }
  }
  const lineColors = extractColorLiteralsInRange(txt, 0, txt.length, langId)
  const hitColor = lineColors.find((c) => rel >= c.from && rel <= c.to)
  if (hitColor) {
    return {
      from: line.from + hitColor.from,
      to: line.from + hitColor.to,
      category: 'color',
      raw: hitColor.raw,
      color: { ...hitColor, from: line.from + hitColor.from, to: line.from + hitColor.to }
    }
  }

  // 2. URL literal (`https://...` / `http://...`)
  const urlRe = /https?:\/\/[^\s"'`<>()[\]{}]+/gi
  let m: RegExpExecArray | null
  while ((m = urlRe.exec(txt)) !== null) {
    const cleaned = m[0].replace(/[),.;:!?]+$/, '')
    const end = m.index + cleaned.length
    if (rel >= m.index && rel <= end) {
      return {
        from: line.from + m.index,
        to: line.from + end,
        category: 'url',
        raw: cleaned
      }
    }
  }

  // 3. Regex literal (`/pattern/flags` in regex-literal languages)
  if (
    langId === 'javascript' ||
    langId === 'javascriptreact' ||
    langId === 'typescript' ||
    langId === 'typescriptreact' ||
    langId === 'ruby' ||
    langId === 'perl'
  ) {
    const rxRe = /(?<![A-Za-z0-9_$)\]])\/((?:\\.|[^\\/\r\n])+)\/([dgimsuvy]*)/g
    while ((m = rxRe.exec(txt)) !== null) {
      const start = m.index
      const end = start + m[0].length
      if (rel >= start && rel <= end && !m[0].startsWith('//') && !m[0].startsWith('/*')) {
        if (buildRegexCardData(m[0])) {
          return {
            from: line.from + start,
            to: line.from + end,
            category: 'regex',
            raw: m[0]
          }
        }
      }
    }
  }

  // 4. Special numeric literals (`0x...`, `0b...`, `0o...`, 10/13-digit Unix timestamps)
  const numRe = /\b(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|\d{10}|\d{13})\b/g
  while ((m = numRe.exec(txt)) !== null) {
    if (rel >= m.index && rel <= m.index + m[0].length) {
      if (buildNumberCardData(m[0])) {
        return {
          from: line.from + m.index,
          to: line.from + m.index + m[0].length,
          category: 'number',
          raw: m[0]
        }
      }
    }
  }

  return null
}

function probeSpecialTokenAt(
  state: EditorState,
  pos: number,
  analysis: ScopeAnalysis,
  langId: string
): ProbedSpecialToken | null {
  const lit = probeLiteralOnlyAt(state, pos, analysis, langId)
  if (lit) return lit

  const safePos = Math.max(0, Math.min(pos, state.doc.length))
  const line = state.doc.lineAt(safePos)
  const rel = safePos - line.from
  const txt = line.text
  let m: RegExpExecArray | null

  // 5. Decorator (`@name`), PowerShell `$env:VAR` / `-Flag`, Batch `%~dp0`, Shell `${...}`
  const specialPatterns: Array<{ re: RegExp; category: TokenCategory }> = [
    { re: /@[A-Za-z_][\w.]*/g, category: 'decorator' },
    { re: /\$env:[A-Za-z_][\w]*/gi, category: 'env-var' },
    { re: /%~[fdpnxsatz$]+[\dA-Za-z]/gi, category: 'batch-modifier' },
    { re: /\$\{[^}\r\n]+\}/g, category: 'shell-expansion' },
    { re: /(?<=\s|^)-[A-Za-z][A-Za-z0-9-]*/g, category: 'cmdlet-flag' }
  ]
  for (const sp of specialPatterns) {
    sp.re.lastIndex = 0
    while ((m = sp.re.exec(txt)) !== null) {
      if (rel >= m.index && rel <= m.index + m[0].length) {
        return {
          from: line.from + m.index,
          to: line.from + m.index + m[0].length,
          category: sp.category,
          raw: m[0]
        }
      }
    }
  }

  // 6. Keyword / Cmdlet (`Verb-Noun` or identifier) fallback when `resolveSymbolAt` skipped reserved words
  const isShellOrPs = langId === 'powershell' || langId === 'shellscript' || langId === 'bat' || langId === 'batch' || langId === 'cmd'
  const wordChar = isShellOrPs ? /[A-Za-z0-9_$:-]/ : /[A-Za-z0-9_$]/
  let s = rel
  let e = rel
  while (s > 0 && wordChar.test(txt[s - 1])) s--
  while (e < txt.length && wordChar.test(txt[e])) e++
  const word = txt.slice(s, e)
  if (word && !/^\d+$/.test(word)) {
    return {
      from: line.from + s,
      to: line.from + e,
      category: 'keyword',
      raw: word
    }
  }

  return null
}

const SEVERITY_RANK: Record<Diagnostic['severity'], number> = {
  error: 0,
  warning: 1,
  info: 2,
  hint: 3
}

// ── Pure Testable Hover Card Data Builder ────────────────────────────────────

export async function buildHoverCardData(
  state: EditorState,
  pos: number,
  opts: HoverCardsOptions,
  explicitDiagnostics?: readonly Diagnostic[]
): Promise<HoverCardBundle | null> {
  const docPath = opts.getPath()
  const langId = normalizeLangId(opts.getLanguageId(), docPath)

  // 1. Collect overlapping diagnostics at `pos`
  const diagnostics: DiagnosticCardItem[] = []
  let diagMinFrom = pos
  let diagMaxTo = pos

  const collectDiag = (d: Diagnostic, from: number, to: number): void => {
    if (pos >= from && pos <= to) {
      const sd = d as SemanticDiagnostic
      const sourceLabel =
        d.source && sd.ruleId && !d.source.includes(sd.ruleId)
          ? `${d.source}(${sd.ruleId})`
          : d.source
            ? d.source
            : sd.ruleId
              ? `byndery(${sd.ruleId})`
              : 'byndery'
      diagnostics.push({
        from,
        to,
        severity: d.severity,
        sourceLabel,
        message: d.message,
        actions: d.actions ?? []
      })
      diagMinFrom = Math.min(diagMinFrom, from)
      diagMaxTo = Math.max(diagMaxTo, to)
    }
  }

  if (explicitDiagnostics) {
    for (const d of explicitDiagnostics) collectDiag(d, d.from, d.to)
  } else {
    forEachDiagnostic(state, collectDiag)
  }
  diagnostics.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])

  // 2. Analyze lexical scope & symbol at `pos`
  const analysis = analyzeDocumentScope(state, langId, docPath)
  const resolved = resolveSymbolAt(analysis, state, pos) as ExtendedResolvedSymbolAt | null
  const safePos = Math.max(0, Math.min(pos, state.doc.length))
  const lineObj = state.doc.lineAt(safePos)
  const lineText = lineObj.text
  const inCondition = isPosInCondition(lineText, safePos - lineObj.from)

  // 2a. CSV / TSV Cell & Column Variable Card
  if (resolved?.csvCell) {
    const c = resolved.csvCell
    const color = parseCssColorLiteral(c.cellValue.trim())
    const sig = `Column ${c.colLetter} (#${c.col} of ${c.totalColumns}): ${c.headerName}`
    return {
      from: c.from,
      to: c.to,
      langId,
      diagnostics,
      card: {
        cardType: 'variable',
        kindChip: c.row === 1 ? 'header' : 'cell',
        symbolKind: 'column',
        name: c.headerName,
        originLabel: `Row ${c.row} · Col ${c.colLetter}`,
        typeBadge: c.inferredType,
        scopeLabel: `Row ${c.row} · Col ${c.colLetter}`,
        mutable: true,
        readsCount: c.nonEmptySamples,
        writesCount: 0,
        valuePreview: c.cellValue || '(empty)',
        colorSwatch: color?.cssColor ?? null,
        signature: sig,
        highlightedSignature: highlightCodeSnippet(sig, langId),
        docSummary: null,
        deprecated: false,
        canRename: false
      }
    }
  }

  // 2b. Specialized Literal Cards from `scope-analyzer` tokenCategory or direct literal probe (when NOT on a symbol binding)
  if (!resolved?.binding) {
    const cat = resolved?.tokenCategory
    const rawLit = resolved?.literalRaw ?? resolved?.word ?? ''

    if (cat === 'color' && resolved?.colorLiteral) {
      return {
        from: resolved.from,
        to: resolved.to,
        langId,
        diagnostics,
        card: buildColorCardData(resolved.colorLiteral)
      }
    }
    if (cat === 'url' && rawLit) {
      const urlCard = buildUrlCardData(rawLit)
      if (urlCard) return { from: resolved!.from, to: resolved!.to, langId, diagnostics, card: urlCard }
    }
    if (cat === 'regex' && rawLit) {
      const rxCard = buildRegexCardData(rawLit)
      if (rxCard) return { from: resolved!.from, to: resolved!.to, langId, diagnostics, card: rxCard }
    }
    if (cat === 'number' && rawLit) {
      const numCard = buildNumberCardData(rawLit)
      if (numCard) return { from: resolved!.from, to: resolved!.to, langId, diagnostics, card: numCard }
    }

    // Even when `resolveSymbolAt` extracted an inner word (e.g. `abcdef` inside `#abcdef`, `rgb` inside `rgb(...)`,
    // `https` inside a URL, or `pattern` inside `/pattern/gi`), prefer the encompassing literal card!
    if (!resolved?.link) {
      const litHit = probeLiteralOnlyAt(state, safePos, analysis, langId)
      if (litHit) {
        if (litHit.category === 'color' && litHit.color) {
          return {
            from: litHit.from,
            to: litHit.to,
            langId,
            diagnostics,
            card: buildColorCardData(litHit.color)
          }
        }
        if (litHit.category === 'url') {
          const urlCard = buildUrlCardData(litHit.raw)
          if (urlCard) return { from: litHit.from, to: litHit.to, langId, diagnostics, card: urlCard }
        }
        if (litHit.category === 'regex') {
          const rxCard = buildRegexCardData(litHit.raw)
          if (rxCard) return { from: litHit.from, to: litHit.to, langId, diagnostics, card: rxCard }
        }
        if (litHit.category === 'number') {
          const numCard = buildNumberCardData(litHit.raw)
          if (numCard) return { from: litHit.from, to: litHit.to, langId, diagnostics, card: numCard }
        }
      }
    }

    // Check explicit non-symbol built-in categories right away (skipping noisy workspace lookup)
    if (
      resolved &&
      cat &&
      cat !== 'symbol' &&
      (cat === 'keyword' ||
        cat === 'decorator' ||
        cat === 'cmdlet-flag' ||
        cat === 'env-var' ||
        cat === 'batch-modifier' ||
        cat === 'shell-expansion')
    ) {
      const builtin = lookupBuiltinHover(langId, resolved.word, {
        tokenCategory: cat,
        lineText,
        inCondition
      })
      if (builtin) {
        return {
          from: resolved.from,
          to: resolved.to,
          langId,
          diagnostics,
          card: builtinToHoverCard(builtin, langId)
        }
      }
    }

    // Fallback token probe when `resolveSymbolAt` returned null (colors, URLs, regexes, numbers, keywords, decorators, flags)
    if (!resolved) {
      const probed = probeSpecialTokenAt(state, safePos, analysis, langId)
      if (probed) {
        if (probed.category === 'color' && probed.color) {
          return {
            from: probed.from,
            to: probed.to,
            langId,
            diagnostics,
            card: buildColorCardData(probed.color)
          }
        }
        if (probed.category === 'url') {
          const urlCard = buildUrlCardData(probed.raw)
          if (urlCard) {
            return { from: probed.from, to: probed.to, langId, diagnostics, card: urlCard }
          }
        }
        if (probed.category === 'regex') {
          const rxCard = buildRegexCardData(probed.raw)
          if (rxCard) {
            return { from: probed.from, to: probed.to, langId, diagnostics, card: rxCard }
          }
        }
        if (probed.category === 'number') {
          const numCard = buildNumberCardData(probed.raw)
          if (numCard) {
            return { from: probed.from, to: probed.to, langId, diagnostics, card: numCard }
          }
        }
        const builtin = lookupBuiltinHover(langId, probed.raw, {
          tokenCategory: probed.category,
          lineText,
          inCondition
        })
        if (builtin) {
          return {
            from: probed.from,
            to: probed.to,
            langId,
            diagnostics,
            card: builtinToHoverCard(builtin, langId)
          }
        }
      }

      if (diagnostics.length > 0) {
        return { from: diagMinFrom, to: diagMaxTo, langId, diagnostics, card: null }
      }
      return null
    }
  }

  const spanFrom = resolved.from
  const spanTo = resolved.to

  // 2c. Optional Active LSP Hover lookup
  let lspCode: string | null = null
  let lspProse: string | null = null
  const useLsp =
    (opts.lspEnabled ? opts.lspEnabled() : true) &&
    !!docPath &&
    !!opts.bridge?.lsp?.hover &&
    (!opts.bridge.lsp.isActive || opts.bridge.lsp.isActive(docPath))

  if (useLsp) {
    try {
      const lspRes = await opts.bridge!.lsp!.hover!(
        docPath,
        lineObj.number,
        safePos - lineObj.from + 1
      )
      if (lspRes?.contents?.trim()) {
        const parsed = parseLspHoverMarkdown(lspRes.contents)
        lspCode = parsed.codeBlock
        lspProse = parsed.prose || null
      }
    } catch {
      // Ignore LSP hover errors
    }
  }

  // 2d. Local Variable / Constant / Parameter / Property Card
  if (resolved.binding && VARIABLE_CARD_KINDS.has(resolved.binding.kind)) {
    const b = resolved.binding as ExtendedSymbolBinding
    let reads = 0
    let writes = 0
    for (const ref of b.references) {
      if (ref.kind === 'write') writes++
      else reads++
    }

    const scopeChain = findEnclosingScopesAt(analysis, b.declFrom)
    const ownerScope = scopeChain[scopeChain.length - 1]
    const scopeParts: string[] = []
    scopeParts.push(b.mutable ? 'mutable' : 'readonly')
    if (ownerScope && ownerScope.id !== 0) {
      const fnSuffix =
        ownerScope.kind === 'function' || ownerScope.kind === 'method' || ownerScope.kind === 'arrow'
          ? `${ownerScope.name}()`
          : ownerScope.name
      scopeParts.push(`local · ${fnSuffix}`)
    } else {
      scopeParts.push('module')
    }
    if (b.exported) scopeParts.push('exported')

    const rawVal = b.valuePreview ?? ''
    const parsedColor = rawVal ? parseCssColorLiteral(rawVal.replace(/^["'`]|["'`]$/g, '')) : null
    const sigText = lspCode || b.signature

    return {
      from: spanFrom,
      to: spanTo,
      langId,
      diagnostics,
      card: {
        cardType: 'variable',
        kindChip: kindChipLabel(b.kind, b.mutable),
        symbolKind: b.kind,
        name: b.name,
        containerName: resolveContainerName(b, analysis),
        originLabel: `${basename(docPath) || 'current file'} · L${b.line}`,
        originLocation: { path: docPath, line: b.line, col: b.col },
        typeBadge: b.typeAnnotation,
        scopeLabel: scopeParts.join(' · '),
        mutable: b.mutable,
        exported: b.exported,
        isStatic: b.isStatic,
        visibility: b.visibility,
        readsCount: reads,
        writesCount: writes,
        valuePreview: b.valuePreview,
        colorSwatch: parsedColor?.cssColor ?? null,
        signature: sigText,
        highlightedSignature: lspCode
          ? highlightCodeSnippet(sigText, langId)
          : highlightDeclarationSignature(sigText, langId, state, b.statementFrom, b.statementTo),
        docSummary: lspProse || b.docComment,
        deprecated: b.deprecated,
        canRename: true
      }
    }
  }

  // 2e. Local Definition Card (or Imported Binding enriched with Cross-File Workspace Lookup!)
  if (resolved.binding) {
    const b = resolved.binding as ExtendedSymbolBinding

    if (b.kind === 'import') {
      const targetSym =
        b.importedName && b.importedName !== 'default' && b.importedName !== '*'
          ? b.importedName
          : b.name
      const wsMatches = await lookupWorkspaceSymbolCached(opts, targetSym)
      const extMatch = wsMatches.find((m) => m.path !== docPath) ?? wsMatches[0]
      if (extMatch) {
        const parsedExtDoc = extMatch.doc ? parseDocCommentText(extMatch.doc) : null
        const sigText = lspCode || extMatch.signature || b.signature
        return {
          from: spanFrom,
          to: spanTo,
          langId,
          diagnostics,
          card: {
            cardType: 'definition',
            kindChip: kindChipLabel(extMatch.kind, false),
            symbolKind: extMatch.kind,
            name: b.name,
            originLabel: `${extMatch.relPath || basename(extMatch.path)} · L${extMatch.line}`,
            originLocation: { path: extMatch.path, line: extMatch.line, col: extMatch.col },
            exported: extMatch.exported,
            referencesCount: b.references.length,
            signature: sigText,
            highlightedSignature: highlightCodeSnippet(sigText, langId),
            parameters: parsedExtDoc
              ? Object.entries(parsedExtDoc.params).map(([name, doc]) => ({ name, doc }))
              : [],
            returnsDoc: parsedExtDoc?.returns ?? null,
            throwsDoc: parsedExtDoc?.throws ?? null,
            docSummary:
              lspProse ||
              parsedExtDoc?.summary ||
              extMatch.doc ||
              `Imported from \`${b.importSource}\``,
            deprecated: parsedExtDoc?.deprecated ?? false,
            canRename: true
          }
        }
      }
    }

    const sigText = lspCode || b.signature
    return {
      from: spanFrom,
      to: spanTo,
      langId,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: kindChipLabel(b.kind, b.mutable),
        symbolKind: b.kind,
        name: b.name,
        containerName: resolveContainerName(b, analysis),
        originLabel: `${basename(docPath) || 'current file'} · L${b.line}`,
        originLocation: { path: docPath, line: b.line, col: b.col },
        isAsync: b.isAsync,
        isStatic: b.isStatic,
        visibility: b.visibility,
        exported: b.exported,
        referencesCount: b.references.length,
        signature: sigText,
        highlightedSignature: lspCode
          ? highlightCodeSnippet(sigText, langId)
          : highlightDeclarationSignature(sigText, langId, state, b.statementFrom, b.statementTo),
        parameters: b.parameters,
        returnsDoc: b.parsedDoc?.returns ?? (b.returnType ? `\`${b.returnType}\`` : null),
        throwsDoc: b.throwsDoc ?? b.parsedDoc?.throws ?? null,
        docSummary: lspProse || b.docComment,
        deprecated: b.deprecated,
        canRename: true
      }
    }
  }

  // 2f. Document Link Card (URL / Markdown link / import path string)
  if (resolved.link) {
    const link = resolved.link
    if (/^https?:\/\//i.test(link.target.trim())) {
      const urlCard = buildUrlCardData(link.target.trim())
      if (urlCard) {
        return { from: link.from, to: link.to, langId, diagnostics, card: urlCard }
      }
    }
    return {
      from: link.from,
      to: link.to,
      langId,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: link.kind === 'import' ? 'module' : 'link',
        symbolKind: 'import',
        name: link.label || link.target,
        originLabel: link.kind === 'import' ? 'Module Import' : 'Document Link',
        signature: link.target,
        highlightedSignature: highlightCodeSnippet(`"${link.target}"`, langId),
        parameters: [],
        returnsDoc: null,
        docSummary: 'Ctrl+Click or press F12 to open target.',
        deprecated: false,
        isLink: true,
        linkTarget: link.target,
        canRename: false
      }
    }
  }

  // 2g. Unresolved Local Word -> Cross-File Workspace Symbol Index -> Active LSP -> Built-in Catalog!
  const wsMatches = await lookupWorkspaceSymbolCached(opts, resolved.word)
  if (wsMatches.length > 0) {
    const m = wsMatches[0]
    const parsedDoc = m.doc ? parseDocCommentText(m.doc) : null
    const sigText = lspCode || m.signature || `${m.kind} ${m.name}`
    return {
      from: spanFrom,
      to: spanTo,
      langId,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: kindChipLabel(m.kind, false),
        symbolKind: m.kind,
        name: m.name,
        originLabel: `${m.relPath || basename(m.path)} · L${m.line}`,
        originLocation: { path: m.path, line: m.line, col: m.col },
        exported: m.exported,
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(sigText, langId),
        parameters: parsedDoc
          ? Object.entries(parsedDoc.params).map(([name, doc]) => ({ name, doc }))
          : [],
        returnsDoc: parsedDoc?.returns ?? null,
        throwsDoc: parsedDoc?.throws ?? null,
        docSummary: lspProse || parsedDoc?.summary || m.doc || null,
        deprecated: parsedDoc?.deprecated ?? false,
        canRename: useLsp
      }
    }
  }

  if (lspCode || lspProse) {
    const sigText = lspCode || resolved.word
    return {
      from: spanFrom,
      to: spanTo,
      langId,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: 'symbol',
        symbolKind: 'function',
        name: resolved.word,
        originLabel: 'Language Server',
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(sigText, langId),
        parameters: [],
        returnsDoc: null,
        docSummary: lspProse,
        deprecated: false,
        canRename: true
      }
    }
  }

  // 2h. Built-in / Standard Library / Keyword / Cmdlet Catalog Lookup
  let builtin = lookupBuiltinHover(langId, resolved.word, {
    tokenCategory: resolved.tokenCategory,
    lineText,
    inCondition
  })
  if (!builtin) {
    const probed = probeSpecialTokenAt(state, safePos, analysis, langId)
    if (probed && probed.raw !== resolved.word) {
      builtin = lookupBuiltinHover(langId, probed.raw, {
        tokenCategory: probed.category,
        lineText,
        inCondition
      })
      if (builtin) {
        return {
          from: probed.from,
          to: probed.to,
          langId,
          diagnostics,
          card: builtinToHoverCard(builtin, langId)
        }
      }
    }
  }
  if (builtin) {
    return {
      from: spanFrom,
      to: spanTo,
      langId,
      diagnostics,
      card: builtinToHoverCard(builtin, langId)
    }
  }

  if (diagnostics.length > 0) {
    return {
      from: spanFrom,
      to: spanTo,
      langId,
      diagnostics,
      card: null
    }
  }

  return null
}

// ── Crisp Monochrome SVG Icons & DOM Helpers ─────────────────────────────────

function dom<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function makeSvg(size: number, cls: string, paths: string[], strokeWidth = '1.45'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', strokeWidth)
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  if (cls) svg.setAttribute('class', cls)
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

function symbolKindColorGroup(kind: string): string {
  switch (kind) {
    case 'function':
    case 'method':
    case 'constructor':
    case 'arrow':
      return 'fn'
    case 'class':
    case 'struct':
    case 'interface':
    case 'trait':
    case 'type':
    case 'namespace':
      return 'type'
    case 'constant':
    case 'const':
    case 'enum':
    case 'enum-member':
    case 'keyword':
      return 'const'
    case 'variable':
    case 'let':
    case 'parameter':
    case 'param':
      return 'var'
    case 'property':
    case 'prop':
    case 'css-var':
    case 'config-key':
    case 'column':
    case 'cmdlet':
    case 'import':
    case 'selector':
    case 'html-id':
    case 'heading':
      return 'prop'
    case 'decorator':
    case 'macro':
    case 'label':
    case 'builtin':
      return 'meta'
    case 'color':
    case 'regex':
    case 'number':
    case 'url':
      return 'lit'
    default:
      return 'fn'
  }
}

function makeSymbolKindIcon14(kind: string): SVGSVGElement {
  const group = symbolKindColorGroup(kind)
  const cls = `ci-kind-icon is-kind-${group}`

  switch (kind) {
    case 'function':
    case 'method':
    case 'constructor':
    case 'arrow':
      return makeSvg(14, cls, ['M4.8 3.6 2.2 8l2.6 4.4', 'M11.2 3.6 13.8 8l-2.6 4.4', 'M9.2 3.2 6.8 12.8'])
    case 'class':
    case 'struct':
    case 'interface':
    case 'trait':
      return makeSvg(14, cls, ['M8 2 13.4 5v6L8 14l-5.4-3V5L8 2z', 'M8 8v6', 'M2.6 5 8 8l5.4-3'])
    case 'type':
      return makeSvg(14, cls, ['M3 3.5h10', 'M8 3.5v9.5', 'M5.5 13h5'])
    case 'namespace':
      return makeSvg(14, cls, ['M2.5 4h4l1.2 1.6h5.8v6.9h-11V4z'])
    case 'constant':
    case 'const':
      return makeSvg(14, cls, ['M4.2 3.5h7.6a1.2 1.2 0 0 1 1.2 1.2v6.6a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 11.3V4.7a1.2 1.2 0 0 1 1.2-1.2z', 'M6 6.7h4', 'M6 9.3h4'])
    case 'enum':
    case 'enum-member':
      return makeSvg(14, cls, ['M3 4h10', 'M3 8h10', 'M3 12h6.5'])
    case 'keyword':
      return makeSvg(14, cls, ['M5.5 11a3.2 3.2 0 1 1 2.7-4.9h5.3v2h-1.6v1.7h-1.8V8.1H8.2A3.2 3.2 0 0 1 5.5 11z'])
    case 'variable':
    case 'let':
    case 'parameter':
    case 'param':
      return makeSvg(14, cls, ['M3.2 5.2 8 2.5l4.8 2.7v5.6L8 13.5l-4.8-2.7V5.2z'])
    case 'property':
    case 'prop':
    case 'css-var':
    case 'config-key':
    case 'column':
      return makeSvg(14, cls, ['M3 4.5h4.5v7H3z', 'M10 5.5h3', 'M10 8h3', 'M10 10.5h2'])
    case 'cmdlet':
      return makeSvg(14, cls, ['M3 4.5 6.8 8 3 11.5', 'M8.2 11.5H13'])
    case 'decorator':
    case 'macro':
    case 'builtin':
      return makeSvg(14, cls, ['M8 2.2v11.6', 'M3 5.1l10 5.8', 'M13 5.1 3 10.9'])
    case 'label':
      return makeSvg(14, cls, ['M3 4h6.8L13.5 8l-3.7 4H3V4z'])
    case 'import':
      return makeSvg(14, cls, ['M8 2.5v8', 'M5 7.6 8 10.6l3-3', 'M3 13h10'])
    case 'color':
      return makeSvg(14, cls, ['M8 2.2C5.2 5.6 3.8 7.8 3.8 9.7a4.2 4.2 0 0 0 8.4 0c0-1.9-1.4-4.1-4.2-7.5z'])
    case 'number':
      return makeSvg(14, cls, ['M5.5 2.8 4.2 13.2', 'M11.8 2.8 10.5 13.2', 'M2.6 6h10.8', 'M2.2 10h10.8'])
    case 'regex':
      return makeSvg(14, cls, ['M3.2 12.6 6.2 3.4', 'M10.4 5.2v5.6', 'M8 6.6l4.8 2.8', 'M12.8 6.6 8 9.4'])
    case 'url':
      return makeSvg(14, cls, ['M6.5 9.5 9.5 6.5', 'M7.2 5.2l1.6-1.6a2.6 2.6 0 0 1 3.7 3.7l-1.6 1.6', 'M8.8 10.8l-1.6 1.6a2.6 2.6 0 1 1-3.7-3.7l1.6-1.6'])
    default:
      return makeSvg(14, cls, ['M8 3.2a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 0 0 0-9.6z'])
  }
}

function makeDiagSeverityIcon13(severity: Diagnostic['severity']): SVGSVGElement {
  if (severity === 'error') {
    return makeSvg(13, `ci-diag-ic is-error`, [
      'M8 1.8a6.2 6.2 0 1 0 0 12.4 6.2 6.2 0 0 0 0-12.4z',
      'M5.7 5.7l4.6 4.6',
      'M10.3 5.7l-4.6 4.6'
    ])
  }
  if (severity === 'warning') {
    return makeSvg(13, `ci-diag-ic is-warning`, [
      'M8 2.2 14 13.2H2L8 2.2z',
      'M8 6.3v3.2',
      'M8 11.4h.01'
    ])
  }
  return makeSvg(13, `ci-diag-ic is-${severity}`, [
    'M8 1.8a6.2 6.2 0 1 0 0 12.4 6.2 6.2 0 0 0 0-12.4z',
    'M8 7.2v3.6',
    'M8 5h.01'
  ])
}

function makeCopyIcon13(): SVGSVGElement {
  return makeSvg(
    13,
    'ci-ic-copy',
    [
      'M5.5 4.2h6.3a1 1 0 0 1 1 1v7.1a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V5.2a1 1 0 0 1 1-1z',
      'M3.2 10.8V3.2a1 1 0 0 1 1-1h5.8'
    ],
    '1.35'
  )
}

function makeCheckIcon13(): SVGSVGElement {
  return makeSvg(13, 'ci-ic-check', ['M3.2 8.4 6.5 11.7 13 4.8'], '1.6')
}

function makeQuickFixIcon12(): SVGSVGElement {
  return makeSvg(12, 'ci-ic-fix', ['M9 1.8 4 8.6h4l-1 5.6 5-6.8H8l1-5.6z'], '1.4')
}

function copyText(text: string, opts: HoverCardsOptions): void {
  if (opts.bridge?.clipboard?.write) {
    opts.bridge.clipboard.write(text)
  } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
    void navigator.clipboard.writeText(text).catch(() => {})
  }
}

// ── Rich Lightweight Markdown & Inline Code Renderers ────────────────────────

function appendInlineMarkdown(
  parent: HTMLElement,
  text: string,
  opts?: HoverCardsOptions
): void {
  // Match `code`, **bold**, *italic*, [label](url), or _italic_ (at word boundary)
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(?<![A-Za-z0-9\\])\*([^*\n]+)\*(?![A-Za-z0-9])|(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_]))/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parent.append(document.createTextNode(text.slice(last, m.index)))
    }
    const tok = m[0]
    if (tok.startsWith('`')) {
      parent.append(dom('code', 'ci-hover-inline-code', tok.slice(1, -1)))
    } else if (tok.startsWith('**')) {
      parent.append(dom('strong', '', tok.slice(2, -2)))
    } else if (m[2] && m[3]) {
      const a = dom('a', 'ci-md-link', m[2])
      a.href = m[3]
      a.title = m[3]
      a.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        if (opts?.openExternal) {
          opts.openExternal(m![3])
        } else {
          window.open(m![3], '_blank', 'noopener,noreferrer')
        }
      })
      parent.append(a)
    } else if (m[4]) {
      parent.append(dom('em', '', m[4]))
    } else if (m[5]) {
      parent.append(dom('em', '', m[5]))
    }
    last = m.index + tok.length
  }
  if (last < text.length) {
    parent.append(document.createTextNode(text.slice(last)))
  }
}

function appendDiagnosticMessage(parent: HTMLElement, text: string): void {
  // Highlight `backtick` and 'single-quoted' code identifiers without mangling contractions like "don't"
  const re = /(`[^`\n]+`|(?<![A-Za-z0-9])'([^'\n]{1,64})'(?![A-Za-z0-9]))/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parent.append(document.createTextNode(text.slice(last, m.index)))
    }
    if (m[0].startsWith('`')) {
      parent.append(dom('code', 'ci-hover-inline-code', m[0].slice(1, -1)))
    } else if (m[2] !== undefined) {
      parent.append(dom('code', 'ci-hover-inline-code', m[2]))
    }
    last = m.index + m[0].length
  }
  if (last < text.length) {
    parent.append(document.createTextNode(text.slice(last)))
  }
}

function renderHighlightedCodeBlock(
  spans: readonly HighlightTokenSpan[],
  className = 'ci-hover-code'
): HTMLElement {
  const pre = dom('pre', className)
  const code = dom('code')
  for (const s of spans) {
    if (s.cls) code.append(dom('span', s.cls, s.text))
    else code.append(document.createTextNode(s.text))
  }
  pre.append(code)
  return pre
}

/**
 * Lightweight Markdown renderer that unwraps soft single-line comment wraps
 * into smooth paragraphs and renders inline code, bold/italic, links, lists,
 * and secondary syntax-highlighted fenced code blocks.
 */
function renderRichMarkdown(
  raw: string,
  defaultLang: string,
  opts: HoverCardsOptions
): HTMLElement {
  const wrap = dom('div', 'ci-doc-text')
  const lines = raw.replace(/\r\n/g, '\n').split('\n')

  let i = 0
  let paraBuf: string[] = []

  const flushParagraph = (): void => {
    if (paraBuf.length === 0) return
    const p = dom('p', 'ci-md-p')
    // Join soft-wrapped lines cleanly; preserve explicit two-space hard line breaks
    let acc = ''
    for (let k = 0; k < paraBuf.length; k++) {
      const ln = paraBuf[k]
      const hardBreak = / {2}$/.test(ln)
      const trimmed = ln.trim()
      if (!trimmed) continue
      if (acc) {
        if (hardBreak) {
          appendInlineMarkdown(p, acc, opts)
          p.append(document.createElement('br'))
          acc = trimmed
        } else {
          acc += ` ${trimmed}`
        }
      } else {
        acc = trimmed
      }
      if (hardBreak && k < paraBuf.length - 1) {
        appendInlineMarkdown(p, acc, opts)
        p.append(document.createElement('br'))
        acc = ''
      }
    }
    if (acc) appendInlineMarkdown(p, acc, opts)
    if (p.childNodes.length > 0) wrap.append(p)
    paraBuf = []
  }

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // Blank line ends paragraph
    if (!trimmed) {
      flushParagraph()
      i++
      continue
    }

    // Fenced code block ```lang ... ```
    const fenceMatch = /^```([A-Za-z0-9_+#.-]*)/.exec(trimmed)
    if (fenceMatch) {
      flushParagraph()
      const blockLang = fenceMatch[1] ? normalizeLangId(fenceMatch[1]) : defaultLang
      i++
      const codeLines: string[] = []
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const codeText = codeLines.join('\n').trimEnd()
      if (codeText) {
        const spans = highlightCodeSnippet(codeText, blockLang)
        wrap.append(renderHighlightedCodeBlock(spans, 'ci-md-code'))
      }
      continue
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph()
      wrap.append(dom('hr', 'ci-md-hr'))
      i++
      continue
    }

    // Heading
    const headMatch = /^#{1,6}\s+(.+)$/.exec(trimmed)
    if (headMatch) {
      flushParagraph()
      const h = dom('div', 'ci-md-h')
      appendInlineMarkdown(h, headMatch[1].trim(), opts)
      wrap.append(h)
      i++
      continue
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      flushParagraph()
      const ul = dom('ul', 'ci-md-list')
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^[-*•]\s+/, '')
        const li = dom('li', 'ci-md-li')
        appendInlineMarkdown(li, itemText, opts)
        ul.append(li)
        i++
      }
      wrap.append(ul)
      continue
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      flushParagraph()
      const ol = dom('ol', 'ci-md-list is-ordered')
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^\d+\.\s+/, '')
        const li = dom('li', 'ci-md-li')
        appendInlineMarkdown(li, itemText, opts)
        ol.append(li)
        i++
      }
      wrap.append(ol)
      continue
    }

    paraBuf.push(line)
    i++
  }

  flushParagraph()
  return wrap
}

// ── 4-Zone Desktop DOM Hover Card Renderer ───────────────────────────────────

function renderActionFooter(
  actions: Array<{ label: string; shortcut?: string; run: (btn: HTMLButtonElement) => void }>
): HTMLElement | null {
  if (actions.length === 0) return null
  const footer = dom('div', 'ci-card-footer')
  for (const act of actions) {
    const btn = dom('button', 'ci-footer-btn')
    btn.type = 'button'
    btn.title = act.shortcut ? `${act.label} (${act.shortcut})` : act.label
    btn.append(dom('span', 'ci-footer-lbl', act.label))
    if (act.shortcut) {
      btn.append(dom('span', 'ci-footer-key', act.shortcut))
    }
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      act.run(btn)
    })
    footer.append(btn)
  }
  return footer
}

function flashCopiedButton(btn: HTMLButtonElement, restoreLabel: string): void {
  const lbl = btn.querySelector('.ci-footer-lbl')
  if (lbl) lbl.textContent = 'Copied'
  else btn.textContent = 'Copied'
  btn.classList.add('is-copied')
  setTimeout(() => {
    if (!btn.isConnected) return
    if (lbl) lbl.textContent = restoreLabel
    else btn.textContent = restoreLabel
    btn.classList.remove('is-copied')
  }, 1100)
}

function renderCardHeader(cfg: {
  symbolKind: string
  kindChip: string
  containerName?: string
  originLabel?: string
  originLocation?: { path: string; line: number; col: number }
  bundleFrom: number
  view: EditorView
  opts: HoverCardsOptions
}): HTMLElement {
  const head = dom('div', 'ci-card-head')
  const left = dom('div', 'ci-head-left')
  left.append(makeSymbolKindIcon14(cfg.symbolKind))
  left.append(dom('span', `ci-kind-label is-kind-${symbolKindColorGroup(cfg.symbolKind)}`, cfg.kindChip))
  if (cfg.containerName) {
    left.append(dom('span', 'ci-container-crumb', `${cfg.containerName} ›`))
  }
  head.append(left)

  if (cfg.originLabel) {
    if (cfg.originLocation) {
      const loc = cfg.originLocation
      const originBtn = dom('button', 'ci-origin-link is-clickable', cfg.originLabel)
      originBtn.type = 'button'
      originBtn.title = `Open ${loc.path}:${loc.line}`
      originBtn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        cfg.view.dispatch({ effects: closeHoverTooltips })
        if (loc.path === cfg.opts.getPath()) {
          void goToDefinitionAt(cfg.view, cfg.bundleFrom, cfg.opts)
        } else {
          void cfg.opts.openFile?.(loc.path, { line: loc.line, col: loc.col, pin: false })
        }
      })
      head.append(originBtn)
    } else {
      head.append(dom('span', 'ci-origin-link', cfg.originLabel))
    }
  }

  return head
}

function wcagLevel(ratio: number): string {
  if (ratio >= 7) return 'AAA'
  if (ratio >= 4.5) return 'AA'
  if (ratio >= 3) return 'AA Large'
  return 'Fail'
}

export function renderHoverBundleDom(
  bundle: HoverCardBundle,
  view: EditorView,
  opts: HoverCardsOptions
): HTMLElement {
  const root = dom('div', 'ci-hover-stack')

  // 1. Pretty Diagnostic Card(s)
  if (bundle.diagnostics.length > 0) {
    const diagWrap = dom('div', 'ci-diag-list')
    for (const d of bundle.diagnostics) {
      const card = dom('div', `ci-diag-card is-${d.severity}`)

      const topRow = dom('div', 'ci-diag-head')
      topRow.append(
        makeDiagSeverityIcon13(d.severity),
        dom('span', `ci-diag-sev is-${d.severity}`, d.severity),
        dom('span', 'ci-diag-src', d.sourceLabel)
      )

      const copyBtn = dom('button', 'ci-diag-copy')
      copyBtn.type = 'button'
      copyBtn.title = 'Copy diagnostic message'
      copyBtn.setAttribute('aria-label', 'Copy diagnostic message')
      copyBtn.append(makeCopyIcon13())
      copyBtn.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        copyText(d.message, opts)
        copyBtn.replaceChildren(makeCheckIcon13())
        copyBtn.classList.add('is-copied')
        setTimeout(() => {
          if (!copyBtn.isConnected) return
          copyBtn.replaceChildren(makeCopyIcon13())
          copyBtn.classList.remove('is-copied')
        }, 1200)
      })
      topRow.append(copyBtn)

      const msgEl = dom('div', 'ci-diag-msg')
      appendDiagnosticMessage(msgEl, d.message)
      card.append(topRow, msgEl)

      if (d.actions.length > 0) {
        const fixRow = dom('div', 'ci-diag-fixes')
        for (const act of d.actions) {
          const btn = dom('button', 'ci-diag-fix-btn')
          btn.type = 'button'
          btn.append(makeQuickFixIcon12(), dom('span', '', act.name))
          btn.addEventListener('click', (ev) => {
            ev.preventDefault()
            ev.stopPropagation()
            view.dispatch({ effects: closeHoverTooltips })
            act.apply(view, d.from, d.to)
            view.focus()
          })
          fixRow.append(btn)
        }
        card.append(fixRow)
      }

      diagWrap.append(card)
    }
    root.append(diagWrap)
  }

  // 2. Main Symbol / Built-in / Literal Card
  const c = bundle.card
  if (!c) return root

  // ── 2a. Color Literal Card ────────────────────────────────────────────────
  if (c.cardType === 'color') {
    const cardEl = dom('div', 'ci-sym-card is-color')
    cardEl.append(
      renderCardHeader({
        symbolKind: 'color',
        kindChip: 'color',
        originLabel: c.raw,
        bundleFrom: bundle.from,
        view,
        opts
      })
    )

    const body = dom('div', 'ci-card-body')
    const swatchHero = dom('div', 'ci-color-hero')
    const swatchFill = dom('div', 'ci-color-hero-fill')
    swatchFill.style.background = c.cssColor
    const sampleTextColor = c.luminance > 0.35 ? '#1a1a20' : '#ffffff'
    const sample = dom('span', 'ci-color-hero-sample', `Aa  ${c.hex.toUpperCase()}`)
    sample.style.color = sampleTextColor
    swatchFill.append(sample)
    swatchHero.append(swatchFill)
    body.append(swatchHero)

    const grid = dom('div', 'ci-kv-grid')
    const addKv = (k: string, v: string): void => {
      grid.append(dom('span', 'ci-kv-key', k), dom('code', 'ci-kv-val', v))
    }
    addKv('HEX', c.hex)
    addKv('RGB', c.rgb)
    addKv('HSL', c.hsl)
    addKv('Luminance', `${(c.luminance * 100).toFixed(1)}%`)
    addKv(
      'Contrast',
      `Dark ${c.contrastDark.toFixed(1)}:1 (${wcagLevel(c.contrastDark)}) · Light ${c.contrastLight.toFixed(1)}:1 (${wcagLevel(c.contrastLight)})`
    )
    body.append(grid)
    cardEl.append(body)

    const footer = renderActionFooter([
      {
        label: 'Copy HEX',
        run: (btn) => {
          copyText(c.hex, opts)
          flashCopiedButton(btn, 'Copy HEX')
        }
      },
      {
        label: 'Copy RGB',
        run: (btn) => {
          copyText(c.rgb, opts)
          flashCopiedButton(btn, 'Copy RGB')
        }
      },
      {
        label: 'Copy HSL',
        run: (btn) => {
          copyText(c.hsl, opts)
          flashCopiedButton(btn, 'Copy HSL')
        }
      }
    ])
    if (footer) cardEl.append(footer)
    root.append(cardEl)
    return root
  }

  // ── 2b. Number / Timestamp Literal Card ───────────────────────────────────
  if (c.cardType === 'number') {
    const cardEl = dom('div', 'ci-sym-card is-number')
    cardEl.append(
      renderCardHeader({
        symbolKind: 'number',
        kindChip: c.kindLabel,
        originLabel: 'Literal',
        bundleFrom: bundle.from,
        view,
        opts
      })
    )

    const well = dom('div', 'ci-sig-well')
    well.append(renderHighlightedCodeBlock([{ text: c.raw, cls: 'ci-syn-num' }]))
    cardEl.append(well)

    const body = dom('div', 'ci-card-body')
    const grid = dom('div', 'ci-kv-grid')
    for (const r of c.rows) {
      grid.append(dom('span', 'ci-kv-key', r.label), dom('code', 'ci-kv-val', r.value))
    }
    body.append(grid)
    cardEl.append(body)

    const acts: Array<{ label: string; run: (btn: HTMLButtonElement) => void }> = [
      {
        label: c.copyPrimary.label,
        run: (btn) => {
          copyText(c.copyPrimary.value, opts)
          flashCopiedButton(btn, c.copyPrimary.label)
        }
      }
    ]
    if (c.copySecondary) {
      const sec = c.copySecondary
      acts.push({
        label: sec.label,
        run: (btn) => {
          copyText(sec.value, opts)
          flashCopiedButton(btn, sec.label)
        }
      })
    }
    const footer = renderActionFooter(acts)
    if (footer) cardEl.append(footer)
    root.append(cardEl)
    return root
  }

  // ── 2c. Regex Literal Card ────────────────────────────────────────────────
  if (c.cardType === 'regex') {
    const cardEl = dom('div', 'ci-sym-card is-regex')
    cardEl.append(
      renderCardHeader({
        symbolKind: 'regex',
        kindChip: 'regex',
        originLabel: `${c.captureGroupCount} capture group${c.captureGroupCount === 1 ? '' : 's'}`,
        bundleFrom: bundle.from,
        view,
        opts
      })
    )

    const well = dom('div', 'ci-sig-well')
    well.append(
      renderHighlightedCodeBlock([
        { text: '/', cls: 'ci-syn-punct' },
        { text: c.pattern, cls: 'ci-syn-regexp' },
        { text: '/', cls: 'ci-syn-punct' },
        ...(c.flags ? [{ text: c.flags, cls: 'ci-syn-kw' }] : [])
      ])
    )
    cardEl.append(well)

    const body = dom('div', 'ci-card-body')
    if (c.flagDetails.length > 0) {
      const flagsWrap = dom('div', 'ci-chip-row')
      for (const fd of c.flagDetails) {
        const chip = dom('span', 'ci-mod-chip')
        chip.append(dom('strong', '', fd.flag), document.createTextNode(` ${fd.label}`))
        flagsWrap.append(chip)
      }
      body.append(flagsWrap)
    }
    if (c.namedGroups.length > 0) {
      const grpRow = dom('div', 'ci-meta-strip')
      grpRow.append(
        dom('span', 'ci-meta-text', `Named groups: ${c.namedGroups.join(', ')}`)
      )
      body.append(grpRow)
    }
    if (body.childNodes.length > 0) cardEl.append(body)

    const footer = renderActionFooter([
      {
        label: 'Copy Pattern',
        run: (btn) => {
          copyText(c.raw, opts)
          flashCopiedButton(btn, 'Copy Pattern')
        }
      }
    ])
    if (footer) cardEl.append(footer)
    root.append(cardEl)
    return root
  }

  // ── 2d. URL Literal Card ──────────────────────────────────────────────────
  if (c.cardType === 'url') {
    const cardEl = dom('div', 'ci-sym-card is-url')
    cardEl.append(
      renderCardHeader({
        symbolKind: 'url',
        kindChip: 'url',
        originLabel: c.host,
        bundleFrom: bundle.from,
        view,
        opts
      })
    )

    const well = dom('div', 'ci-sig-well')
    well.append(renderHighlightedCodeBlock([{ text: c.url, cls: 'ci-syn-str' }]))
    cardEl.append(well)

    const footer = renderActionFooter([
      {
        label: 'Open Link',
        run: () => {
          view.dispatch({ effects: closeHoverTooltips })
          if (opts.openExternal) opts.openExternal(c.url)
          else window.open(c.url, '_blank', 'noopener,noreferrer')
        }
      },
      {
        label: 'Copy URL',
        run: (btn) => {
          copyText(c.url, opts)
          flashCopiedButton(btn, 'Copy URL')
        }
      }
    ])
    if (footer) cardEl.append(footer)
    root.append(cardEl)
    return root
  }

  // ── 2e. Variable / Constant Card (No Double-Boxing!) ──────────────────────
  if (c.cardType === 'variable') {
    const cardEl = dom('div', 'ci-sym-card is-variable')

    // Zone 1: Compact Header
    cardEl.append(
      renderCardHeader({
        symbolKind: c.symbolKind ?? (c.mutable ? 'variable' : 'constant'),
        kindChip: c.kindChip,
        containerName: c.containerName,
        originLabel: c.originLabel,
        originLocation: c.originLocation,
        bundleFrom: bundle.from,
        view,
        opts
      })
    )

    // Zone 2: Inset Signature Well (with inline color swatch chip when value is a color!)
    const well = dom('div', 'ci-sig-well')
    if (c.colorSwatch) {
      const swatch = dom('span', 'ci-well-swatch')
      swatch.style.background = c.colorSwatch
      swatch.title = c.colorSwatch
      well.append(swatch)
    }
    well.append(renderHighlightedCodeBlock(c.highlightedSignature))
    cardEl.append(well)

    // Single inline metadata strip (mutability · scope · reads/writes + modifier chips)
    const metaStrip = dom('div', 'ci-meta-strip')
    const metaPieces: string[] = []
    if (!c.isBuiltin) {
      if (c.kindChip === 'cell' || c.kindChip === 'header') {
        if (c.typeBadge) metaPieces.push(c.typeBadge)
        metaPieces.push(`${c.readsCount} non-empty`)
      } else {
        metaPieces.push(c.kindChip)
        if (c.typeBadge && !c.signature.includes(`: ${c.typeBadge}`)) {
          metaPieces.push(c.typeBadge)
        }
        const scopeOnly = c.scopeLabel.replace(/^(?:mutable|readonly)\s*·\s*/, '').replace(/\s*·\s*exported$/, '')
        if (scopeOnly) metaPieces.push(scopeOnly)
        metaPieces.push(
          `${c.readsCount} read${c.readsCount === 1 ? '' : 's'}, ${c.writesCount} write${c.writesCount === 1 ? '' : 's'}`
        )
      }
    } else if (c.typeBadge) {
      metaPieces.push(c.typeBadge)
    }
    if (metaPieces.length > 0) {
      metaStrip.append(dom('span', 'ci-meta-text', metaPieces.join(' · ')))
    }

    const mods: string[] = []
    if (!c.mutable && !c.isBuiltin && c.kindChip !== 'const' && c.kindChip !== 'cell' && c.kindChip !== 'header') {
      mods.push('readonly')
    }
    if (c.visibility && c.visibility !== 'public') mods.push(c.visibility)
    if (c.isStatic) mods.push('static')
    if (c.exported) mods.push('exported')
    if (c.deprecated) mods.push('deprecated')
    if (mods.length > 0) {
      const chips = dom('span', 'ci-chip-row')
      for (const mod of mods) {
        chips.append(dom('span', mod === 'deprecated' ? 'ci-mod-chip is-warn' : 'ci-mod-chip', mod))
      }
      metaStrip.append(chips)
    }
    if (metaStrip.childNodes.length > 0) {
      cardEl.append(metaStrip)
    }

    // Zone 3: Only render Value row when it provides genuinely NEW info not visible in signature
    const body = dom('div', 'ci-card-body')
    if (valueAddsNewInfo(c.valuePreview, c.signature)) {
      const valRow = dom('div', 'ci-val-row')
      valRow.append(dom('span', 'ci-val-label', 'Value'))
      if (c.colorSwatch) {
        const sw = dom('span', 'ci-val-swatch')
        sw.style.background = c.colorSwatch
        valRow.append(sw)
      }
      valRow.append(dom('code', 'ci-val-code', c.valuePreview!))
      body.append(valRow)
    }

    if (c.deprecated) {
      const depReason = typeof c.deprecated === 'string' ? `: ${c.deprecated}` : ''
      const dep = dom('div', 'ci-deprecated-banner')
      dep.append(makeDiagSeverityIcon13('warning'), dom('span', '', `Deprecated${depReason}`))
      body.append(dep)
    }

    if (c.docSummary) {
      body.append(renderRichMarkdown(c.docSummary, bundle.langId, opts))
    }

    if (c.exampleCode) {
      const exWrap = dom('div', 'ci-example-sec')
      exWrap.append(
        dom('div', 'ci-sec-label', 'Example'),
        renderHighlightedCodeBlock(highlightCodeSnippet(c.exampleCode, bundle.langId), 'ci-md-code')
      )
      body.append(exWrap)
    }

    if (c.aliases && c.aliases.length > 0) {
      const al = dom('div', 'ci-alias-row')
      al.append(dom('span', 'ci-sec-label', 'Aliases'))
      const chips = dom('span', 'ci-chip-row')
      for (const a of c.aliases) chips.append(dom('code', 'ci-hover-inline-code', a))
      al.append(chips)
      body.append(al)
    }

    if (body.childNodes.length > 0) cardEl.append(body)

    // Zone 4: Quiet Action Footer (only working actions!)
    if (!c.isBuiltin) {
      if (c.kindChip === 'cell' || c.kindChip === 'header') {
        const valToCopy = c.valuePreview ?? c.name
        const footer = renderActionFooter([
          {
            label: 'Copy Value',
            run: (btn) => {
              copyText(valToCopy, opts)
              flashCopiedButton(btn, 'Copy Value')
            }
          }
        ])
        if (footer) cardEl.append(footer)
      } else {
        const actions: Array<{ label: string; shortcut?: string; run: () => void }> = [
          {
            label: 'Go to Def',
            shortcut: 'F12',
            run: () => {
              void goToDefinitionAt(view, bundle.from, opts)
            }
          },
          {
            label: 'Peek',
            shortcut: 'Alt+F12',
            run: () => {
              void openPeekAt(view, bundle.from, 'definition', opts)
            }
          },
          {
            label: 'References',
            shortcut: 'Shift+F12',
            run: () => {
              void openPeekAt(view, bundle.from, 'references', opts)
            }
          }
        ]
        if (c.canRename !== false) {
          actions.push({
            label: 'Rename',
            shortcut: 'F2',
            run: () => {
              openInlineRenameAt(view, bundle.from, opts)
            }
          })
        }
        const footer = renderActionFooter(actions)
        if (footer) cardEl.append(footer)
      }
    }

    root.append(cardEl)
    return root
  }

  // ── 2f. Definition / Built-in / Keyword / Link Card ───────────────────────
  const cardEl = dom('div', c.isBuiltin ? 'ci-sym-card is-definition is-builtin' : 'ci-sym-card is-definition')

  // Zone 1: Compact Header
  cardEl.append(
    renderCardHeader({
      symbolKind: String(c.symbolKind),
      kindChip: c.kindChip,
      containerName: c.containerName,
      originLabel: c.originLabel,
      originLocation: c.originLocation,
      bundleFrom: bundle.from,
      view,
      opts
    })
  )

  // Zone 2: Syntax-Highlighted Signature Well
  const well = dom('div', 'ci-sig-well')
  well.append(renderHighlightedCodeBlock(c.highlightedSignature))
  cardEl.append(well)

  // Compact inline modifiers / ref count strip when informative
  const mods: string[] = []
  if (c.visibility && c.visibility !== 'public') mods.push(c.visibility)
  if (c.isAsync) mods.push('async')
  if (c.isStatic) mods.push('static')
  if (c.exported) mods.push('exported')
  if (c.deprecated) mods.push('deprecated')

  if (mods.length > 0 || (typeof c.referencesCount === 'number' && !c.isBuiltin && !c.isLink)) {
    const metaStrip = dom('div', 'ci-meta-strip')
    if (typeof c.referencesCount === 'number' && !c.isBuiltin && !c.isLink) {
      metaStrip.append(
        dom(
          'span',
          'ci-meta-text',
          `${c.referencesCount} ref${c.referencesCount === 1 ? '' : 's'}`
        )
      )
    }
    if (mods.length > 0) {
      const chips = dom('span', 'ci-chip-row')
      for (const mod of mods) {
        chips.append(dom('span', mod === 'deprecated' ? 'ci-mod-chip is-warn' : 'ci-mod-chip', mod))
      }
      metaStrip.append(chips)
    }
    cardEl.append(metaStrip)
  }

  // Zone 3: Structured Documentation, Parameters, Callouts, Examples, Aliases
  const body = dom('div', 'ci-card-body')

  if (c.deprecated) {
    const depReason = typeof c.deprecated === 'string' ? `: ${c.deprecated}` : ''
    const dep = dom('div', 'ci-deprecated-banner')
    dep.append(makeDiagSeverityIcon13('warning'), dom('span', '', `Deprecated${depReason}`))
    body.append(dep)
  }

  if (c.docSummary) {
    body.append(renderRichMarkdown(c.docSummary, bundle.langId, opts))
  }

  // 2-Column Parameter Grid (shown when params have docs or useful structured detail)
  const hasParamDocs = c.parameters.some((p) => !!p.doc)
  if (c.parameters.length > 0 && (hasParamDocs || c.isBuiltin)) {
    const paramSec = dom('div', 'ci-param-section')
    const grid = dom('div', 'ci-param-grid')
    for (const p of c.parameters) {
      const sigCell = dom('div', 'ci-param-sig')
      sigCell.append(dom('span', 'ci-param-name', p.name))
      if (p.type) sigCell.append(dom('span', 'ci-param-type', `: ${p.type}`))
      if (p.defaultValue) sigCell.append(dom('span', 'ci-param-def', ` = ${p.defaultValue}`))

      const descCell = dom('div', 'ci-param-desc')
      if (p.doc) {
        appendInlineMarkdown(descCell, p.doc, opts)
      } else {
        descCell.append(dom('span', 'ci-param-nodoc', '—'))
      }
      grid.append(sigCell, descCell)
    }
    paramSec.append(grid)
    body.append(paramSec)
  }

  if (c.returnsDoc) {
    const retRow = dom('div', 'ci-callout-row')
    retRow.append(dom('span', 'ci-callout-tag is-returns', 'Returns'))
    const retTxt = dom('span', 'ci-callout-txt')
    appendInlineMarkdown(retTxt, c.returnsDoc, opts)
    retRow.append(retTxt)
    body.append(retRow)
  }

  if (c.throwsDoc) {
    const thrRow = dom('div', 'ci-callout-row')
    thrRow.append(dom('span', 'ci-callout-tag is-throws', 'Throws'))
    const thrTxt = dom('span', 'ci-callout-txt')
    appendInlineMarkdown(thrTxt, c.throwsDoc, opts)
    thrRow.append(thrTxt)
    body.append(thrRow)
  }

  if (c.exampleCode) {
    const exWrap = dom('div', 'ci-example-sec')
    exWrap.append(
      dom('div', 'ci-sec-label', 'Example'),
      renderHighlightedCodeBlock(highlightCodeSnippet(c.exampleCode, bundle.langId), 'ci-md-code')
    )
    body.append(exWrap)
  }

  if (c.aliases && c.aliases.length > 0) {
    const al = dom('div', 'ci-alias-row')
    al.append(dom('span', 'ci-sec-label', 'Aliases'))
    const chips = dom('span', 'ci-chip-row')
    for (const a of c.aliases) chips.append(dom('code', 'ci-hover-inline-code', a))
    al.append(chips)
    body.append(al)
  }

  if (body.childNodes.length > 0) cardEl.append(body)

  // Zone 4: Quiet Monaco-Style Action Footer (strictly working actions only!)
  if (c.isLink) {
    const target = c.linkTarget ?? c.signature
    const footer = renderActionFooter([
      {
        label: 'Open Target',
        shortcut: 'F12',
        run: () => {
          void goToDefinitionAt(view, bundle.from, opts)
        }
      },
      {
        label: 'Copy Path',
        run: (btn) => {
          copyText(target, opts)
          flashCopiedButton(btn, 'Copy Path')
        }
      }
    ])
    if (footer) cardEl.append(footer)
  } else if (!c.isBuiltin) {
    const actions: Array<{ label: string; shortcut?: string; run: () => void }> = [
      {
        label: 'Go to Def',
        shortcut: 'F12',
        run: () => {
          void goToDefinitionAt(view, bundle.from, opts)
        }
      },
      {
        label: 'Peek',
        shortcut: 'Alt+F12',
        run: () => {
          void openPeekAt(view, bundle.from, 'definition', opts)
        }
      },
      {
        label: 'References',
        shortcut: 'Shift+F12',
        run: () => {
          void openPeekAt(view, bundle.from, 'references', opts)
        }
      }
    ]
    if (c.canRename !== false) {
      actions.push({
        label: 'Rename',
        shortcut: 'F2',
        run: () => {
          openInlineRenameAt(view, bundle.from, opts)
        }
      })
    }
    const footer = renderActionFooter(actions)
    if (footer) cardEl.append(footer)
  }

  root.append(cardEl)
  return root
}

// ── CodeMirror 6 `hoverTooltip` Extension ────────────────────────────────────

export function intelligenceHoverExtension(opts: HoverCardsOptions): Extension {
  return hoverTooltip(
    async (view: EditorView, pos: number): Promise<Tooltip | null> => {
      if (opts.enableHoverCards && !opts.enableHoverCards()) return null
      const bundle = await buildHoverCardData(view.state, pos, opts)
      if (!bundle) return null
      return {
        pos: bundle.from,
        end: bundle.to > bundle.from ? bundle.to : undefined,
        above: true,
        create() {
          return { dom: renderHoverBundleDom(bundle, view, opts) }
        }
      }
    },
    {
      hoverTime: 260,
      hideOnChange: true
    }
  )
}
