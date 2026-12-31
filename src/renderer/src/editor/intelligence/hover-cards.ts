// Formal IDE Quick Documentation & Code Intelligence Hover Cards
// Modeled after Pylance, JetBrains Quick Documentation, Rust-Analyzer, and Xcode Quick Help
// on crisp Fluent 2 layered surfaces.
//
// 4-Tier Hover Resolution Pipeline (merges richest data without duplicates):
//   Tier 1: Live LSP Hover (parsed into structured signature, kind, params, returns, prose)
//   Tier 2: Live Backend External Library & PowerShell Reflection Inspector
//           (`symbols_lookup_external` — multi-hop Python stdlib & site-packages, Node, Rust,
//           Go, PowerShell Get-Command/Get-Help, and executable PATH resolution)
//   Tier 3: Local Scope, Multi-Hop Type Inference & Exact-Match Workspace Symbol Graph
//   Tier 4: Formal Curated Standard Library, Standard Type & Contextual CLI Reference Catalog

import { forEachDiagnostic, type Action, type Diagnostic } from '@codemirror/lint'
import {
  MapMode,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Text
} from '@codemirror/state'
import {
  EditorView,
  ViewPlugin,
  closeHoverTooltips,
  showTooltip,
  type Tooltip,
  type TooltipView,
  type ViewUpdate
} from '@codemirror/view'
import type { ExternalSymbolDoc, ExternalSymbolParam, WorkspaceSymbolMatch } from '../../../../shared/api.ts'
import { t } from '../../../../shared/i18n/index.ts'
import { basename } from '../../../../shared/paths.ts'
import {
  getPowerShellCmdletPositionalParamName,
  inferChainReceiverType,
  isPowerShellSwitchParam,
  lookupBatchCommandContext,
  lookupBuiltinHover,
  lookupBuiltinMember,
  lookupCommonExecutable,
  lookupPowerShellAttribute,
  lookupPowerShellCmdletParam,
  lookupPowerShellDotNet,
  lookupPowerShellParamValue,
  lookupPowerShellPositionalArg,
  lookupShellCommandContext,
  resolveBuiltinMemberChain,
  resolveBuiltinTypeMethod,
  resolvePowerShellCanonicalCmdlet,
  type BuiltinHoverExport,
  type BuiltinHoverInfo,
  type BuiltinHoverParam
} from './builtin-hover-catalog.ts'
import {
  closeQuickDocEffect,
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

export interface HoverCardExportItem {
  name: string
  kind?: string
  signature?: string
  summary?: string
  target?: string
  line?: number
  sourcePath?: string
}

export interface VariableCardData {
  cardType: 'variable'
  kindChip: string
  symbolKind?: SymbolKind | string
  name: string
  containerName?: string
  originLabel?: string
  provenancePill?: string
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
  metadataLine?: string
  docsUrl?: string
  aliases?: string[]
  deprecated: boolean | string
  isBuiltin?: boolean
  isExternal?: boolean
  canRename?: boolean
}

export interface DefinitionCardData {
  cardType: 'definition'
  kindChip: string
  symbolKind: SymbolKind | string
  name: string
  containerName?: string
  originLabel: string
  provenancePill?: string
  provenancePath?: string
  originLocation?: { path: string; line: number; col: number }
  packageName?: string
  packageVersion?: string
  moduleName?: string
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
  metadataLine?: string
  exports?: HoverCardExportItem[]
  docsUrl?: string
  aliases?: string[]
  deprecated: boolean | string
  lspExtraMarkdown?: string
  isBuiltin?: boolean
  isExternal?: boolean
  isImportRef?: boolean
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

// ── Fast In-Memory Caches (Cross-File Workspace + External Library) ──────────

interface CachedCrossFileEntry {
  matches: WorkspaceSymbolMatch[]
  at: number
}

const crossFileCache = new Map<string, CachedCrossFileEntry>()
const CROSS_FILE_CACHE_TTL_MS = 15_000
const CROSS_FILE_CACHE_MAX = 200

const CASE_INSENSITIVE_LANGS = new Set(['powershell', 'bat', 'vbscript', 'wsf', 'sql'])

async function lookupWorkspaceSymbolCached(
  opts: HoverCardsOptions,
  symbol: string,
  langId: string
): Promise<WorkspaceSymbolMatch[]> {
  const root = opts.getRoot()
  const docPath = opts.getPath()
  if (!root || !symbol || !opts.bridge?.symbols?.lookupDefinitions) return []

  const cacheKey = `${root}::${docPath}::${langId}::${symbol}`
  const now = Date.now()
  const hit = crossFileCache.get(cacheKey)
  if (hit && now - hit.at < CROSS_FILE_CACHE_TTL_MS) {
    return hit.matches
  }

  try {
    const res = await opts.bridge.symbols.lookupDefinitions(root, symbol, docPath, 10)
    const raw = Array.isArray(res) ? res : []
    // Strict exact-name match prevents prefix hijack (e.g. `asyncio_helper` hijacking `asyncio`)!
    const ci = CASE_INSENSITIVE_LANGS.has(langId)
    const targetLower = symbol.toLowerCase()
    const exact = raw.filter((m) =>
      ci ? m.name.toLowerCase() === targetLower : m.name === symbol
    )
    if (crossFileCache.size >= CROSS_FILE_CACHE_MAX) {
      const oldest = crossFileCache.keys().next().value
      if (oldest) crossFileCache.delete(oldest)
    }
    crossFileCache.set(cacheKey, { matches: exact, at: Date.now() })
    return exact
  } catch {
    return []
  }
}

interface CachedExternalEntry {
  doc: ExternalSymbolDoc | null
  at: number
}

const externalLookupCache = new Map<string, CachedExternalEntry>()
const EXTERNAL_CACHE_TTL_MS = 60_000
const EXTERNAL_CACHE_MAX = 250

async function lookupExternalCached(
  opts: HoverCardsOptions,
  langId: string,
  moduleName: string,
  symbolName?: string | null
): Promise<ExternalSymbolDoc | null> {
  const fn = opts.bridge?.symbols?.lookupExternal
  if (!fn || !moduleName) return null
  const root = opts.getRoot() || ''
  const docPath = opts.getPath() || ''
  const cleanSym = symbolName && symbolName !== '*' && symbolName !== 'default' ? symbolName : null
  const cacheKey = `${root}::${langId}::${moduleName}::${cleanSym ?? ''}`
  const now = Date.now()
  const hit = externalLookupCache.get(cacheKey)
  if (hit && now - hit.at < EXTERNAL_CACHE_TTL_MS) {
    return hit.doc
  }

  try {
    const res = await fn(root, langId, moduleName, cleanSym, docPath || null)
    const normalized = res && typeof res.name === 'string' ? res : null
    if (externalLookupCache.size >= EXTERNAL_CACHE_MAX) {
      const oldest = externalLookupCache.keys().next().value
      if (oldest) externalLookupCache.delete(oldest)
    }
    externalLookupCache.set(cacheKey, { doc: normalized, at: Date.now() })
    return normalized
  } catch {
    return null
  }
}

// ── Document Import Graph & Multi-Line Import Context Extractor ──────────────

export interface ImportedBindingInfo {
  localName: string
  moduleName: string
  importedName?: string
  isRelative: boolean
}

export interface HoverImportContext {
  role: 'module' | 'symbol'
  moduleName: string
  symbolName?: string
  localName?: string
  from: number
  to: number
  isRelative: boolean
}

const importMapCache = new WeakMap<Text, Map<string, Map<string, ImportedBindingInfo>>>()

function isRelativeModuleSpec(langId: string, mod: string): boolean {
  if (!mod) return false
  if (langId === 'python') return mod.startsWith('.')
  if (langId === 'rust') return mod.startsWith('crate::') || mod.startsWith('self::') || mod.startsWith('super::')
  return mod.startsWith('.') || mod.startsWith('/')
}

/**
 * Extracts a fast, WeakMap-cached map of local imported symbols & aliases across
 * single-line AND multi-line Python (`from pkg import (\n A,\n B as C\n)`), JS/TS,
 * Rust (`use ...`), and Go (`import (...)`) statements.
 */
export function extractDocumentImportMap(
  state: EditorState,
  langId: string
): Map<string, ImportedBindingInfo> {
  let byLang = importMapCache.get(state.doc)
  if (byLang) {
    const hit = byLang.get(langId)
    if (hit) return hit
  } else {
    byLang = new Map()
    importMapCache.set(state.doc, byLang)
  }

  const map = new Map<string, ImportedBindingInfo>()
  const text = state.doc.sliceString(0, Math.min(state.doc.length, 120_000))

  if (langId === 'python') {
    // 1. Multi-line & single-line `from <mod> import (a, b as c)` or `from <mod> import a, b`
    const pyFromRe = /^[ \t]*from[ \t]+([A-Za-z0-9_.]+)[ \t]+import[ \t]+(?:\(([\s\S]*?)\)|([^\r\n#]+))/gm
    let m: RegExpExecArray | null
    while ((m = pyFromRe.exec(text)) !== null) {
      const mod = m[1].trim()
      const body = (m[2] ?? m[3] ?? '').replace(/#[^\r\n]*/g, '').replace(/\\\r?\n/g, ' ')
      const isRel = isRelativeModuleSpec('python', mod)
      for (const rawItem of body.split(',')) {
        const clean = rawItem.trim()
        if (!clean || clean === '*') continue
        const parts = clean.split(/\s+as\s+/)
        const orig = parts[0].trim()
        const local = (parts[1] || orig).trim()
        if (/^[A-Za-z_]\w*$/.test(local) && /^[A-Za-z_]\w*$/.test(orig)) {
          map.set(local, { localName: local, moduleName: mod, importedName: orig, isRelative: isRel })
        }
      }
    }

    // 2. `import asyncio`, `import os, sys as s`, `import urllib.request as req`
    const pyImpRe = /^[ \t]*import[ \t]+([^\r\n#]+)/gm
    while ((m = pyImpRe.exec(text)) !== null) {
      for (const rawItem of m[1].split(',')) {
        const clean = rawItem.trim()
        if (!clean) continue
        const parts = clean.split(/\s+as\s+/)
        const mod = parts[0].trim()
        const local = (parts[1] || mod.split('.')[0]).trim()
        if (/^[A-Za-z_]\w*$/.test(local)) {
          map.set(local, { localName: local, moduleName: mod, isRelative: false })
        }
      }
    }
  } else if (
    langId === 'javascript' ||
    langId === 'javascriptreact' ||
    langId === 'typescript' ||
    langId === 'typescriptreact'
  ) {
    // `import { a, b as c } from 'pkg'`, `import def from 'pkg'`, `import * as ns from 'pkg'`
    const jsImpRe =
      /^[ \t]*import[ \t]+(?:type[ \t]+)?([\s\S]*?)[ \t]+from[ \t]+['"]([^'"]+)['"]/gm
    let m: RegExpExecArray | null
    while ((m = jsImpRe.exec(text)) !== null) {
      const clause = m[1].replace(/\/\/[^\r\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim()
      const mod = m[2].trim()
      const isRel = isRelativeModuleSpec(langId, mod)

      const nsM = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause)
      if (nsM) {
        map.set(nsM[1], { localName: nsM[1], moduleName: mod, isRelative: isRel })
      }
      const braceM = /\{([\s\S]*?)\}/.exec(clause)
      if (braceM) {
        for (const item of braceM[1].split(',')) {
          const clean = item.replace(/^type\s+/, '').trim()
          if (!clean) continue
          const parts = clean.split(/\s+as\s+/)
          const orig = parts[0].trim()
          const local = (parts[1] || orig).trim()
          if (/^[A-Za-z_$][\w$]*$/.test(local)) {
            map.set(local, { localName: local, moduleName: mod, importedName: orig, isRelative: isRel })
          }
        }
      }
      const beforeCommaOrBrace = clause.replace(/\{[\s\S]*\}/, '').replace(/\*\s+as\s+\S+/, '').replace(/,/g, '').trim()
      if (/^[A-Za-z_$][\w$]*$/.test(beforeCommaOrBrace)) {
        map.set(beforeCommaOrBrace, { localName: beforeCommaOrBrace, moduleName: mod, isRelative: isRel })
      }
    }

    // `const fs = require('node:fs')` / `const { readFile } = require('fs/promises')`
    const reqRe = /\b(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^}]+)\})\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((m = reqRe.exec(text)) !== null) {
      const mod = m[3].trim()
      const isRel = isRelativeModuleSpec(langId, mod)
      if (m[1]) {
        map.set(m[1], { localName: m[1], moduleName: mod, isRelative: isRel })
      } else if (m[2]) {
        for (const item of m[2].split(',')) {
          const parts = item.trim().split(/\s*:\s*/)
          const orig = parts[0]?.trim()
          const local = (parts[1] || orig)?.trim()
          if (local && /^[A-Za-z_$][\w$]*$/.test(local)) {
            map.set(local, { localName: local, moduleName: mod, importedName: orig, isRelative: isRel })
          }
        }
      }
    }
  } else if (langId === 'rust') {
    const useRe = /^[ \t]*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/gm
    let m: RegExpExecArray | null
    while ((m = useRe.exec(text)) !== null) {
      const body = m[1].replace(/\s+/g, ' ').trim()
      const braceM = /^([A-Za-z0-9_:]+)::\{([^}]+)\}$/.exec(body)
      if (braceM) {
        const prefix = braceM[1]
        const isRel = isRelativeModuleSpec('rust', prefix)
        for (const item of braceM[2].split(',')) {
          const clean = item.trim()
          if (!clean || clean === '*') continue
          const parts = clean.split(/\s+as\s+/)
          const orig = parts[0].trim()
          if (orig === 'self') {
            const local = (parts[1] || prefix.split('::').pop() || '').trim()
            if (local) map.set(local, { localName: local, moduleName: prefix, isRelative: isRel })
          } else {
            const local = (parts[1] || orig.split('::').pop() || '').trim()
            if (local) {
              map.set(local, { localName: local, moduleName: prefix, importedName: orig, isRelative: isRel })
            }
          }
        }
      } else {
        const parts = body.split(/\s+as\s+/)
        const path = parts[0].trim()
        const segs = path.split('::').filter(Boolean)
        if (segs.length >= 1) {
          const last = segs[segs.length - 1]
          const local = (parts[1] || last).trim()
          const isRel = isRelativeModuleSpec('rust', path)
          if (segs.length === 1) {
            map.set(local, { localName: local, moduleName: last, isRelative: isRel })
          } else {
            map.set(local, {
              localName: local,
              moduleName: segs.slice(0, -1).join('::'),
              importedName: last,
              isRelative: isRel
            })
          }
        }
      }
    }
  } else if (langId === 'go') {
    // Single-line `import "net/http"` / `import alias "encoding/json"` and `import ( ... )` blocks
    const goSingleRe = /^[ \t]*import[ \t]+(?:([A-Za-z_]\w*)[ \t]+)?"([^"]+)"/gm
    let m: RegExpExecArray | null
    while ((m = goSingleRe.exec(text)) !== null) {
      const pkg = m[2].trim()
      const alias = m[1] || pkg.split('/').pop() || pkg
      if (alias && alias !== '_' && alias !== '.') {
        map.set(alias, { localName: alias, moduleName: pkg, isRelative: false })
      }
    }
    const goBlockRe = /^[ \t]*import[ \t]*\(([\s\S]*?)\)/gm
    while ((m = goBlockRe.exec(text)) !== null) {
      for (const ln of m[1].split('\n')) {
        const itemM = /^\s*(?:([A-Za-z_]\w*)\s+)?"([^"]+)"/.exec(ln)
        if (itemM) {
          const pkg = itemM[2].trim()
          const alias = itemM[1] || pkg.split('/').pop() || pkg
          if (alias && alias !== '_' && alias !== '.') {
            map.set(alias, { localName: alias, moduleName: pkg, isRelative: false })
          }
        }
      }
    }
  }

  byLang.set(langId, map)
  return map
}

function wordRangeOnLine(
  lineText: string,
  lineFrom: number,
  rel: number,
  charRe: RegExp
): { word: string; from: number; to: number } | null {
  let s = rel
  let e = rel
  if (s > 0 && s === lineText.length && charRe.test(lineText[s - 1])) s--
  while (s > 0 && charRe.test(lineText[s - 1])) s--
  while (e < lineText.length && charRe.test(lineText[e])) e++
  if (e <= s) return null
  return { word: lineText.slice(s, e), from: lineFrom + s, to: lineFrom + e }
}

/**
 * Inspects whether `pos` sits directly on a module name or imported symbol inside an
 * import / from-import / require / use / #include statement — INCLUDING multi-line
 * Python `from pkg import (\n    SymbolA,\n    SymbolB,\n)` and quoted Go/JS imports!
 */
export function probeImportContextAt(
  state: EditorState,
  pos: number,
  langId: string
): HoverImportContext | null {
  const safePos = Math.max(0, Math.min(pos, state.doc.length))
  const line = state.doc.lineAt(safePos)
  const rel = safePos - line.from
  const txt = line.text

  if (langId === 'python') {
    const codePart = txt.split('#')[0]
    if (rel > codePart.length) return null

    // 1. Single-line or opening line of `from <mod> import ...` (including `from pkg import (`!)
    const fromHead = /^(\s*from\s+)([A-Za-z0-9_.]+)(\s+import\b)(.*)$/.exec(codePart)
    if (fromHead) {
      const modStart = fromHead[1].length
      const modName = fromHead[2]
      const modEnd = modStart + modName.length
      const isRel = isRelativeModuleSpec('python', modName)
      if (rel >= modStart && rel <= modEnd) {
        return {
          role: 'module',
          moduleName: modName,
          from: line.from + modStart,
          to: line.from + modEnd,
          isRelative: isRel
        }
      }
      const afterImportStart = modEnd + fromHead[3].length
      if (rel >= afterImportStart) {
        const w = wordRangeOnLine(codePart, line.from, rel, /[A-Za-z0-9_]/)
        if (w && w.word !== 'as' && !/^\d+$/.test(w.word)) {
          // Check if cursor is on an alias `Orig as Alias`
          const beforeWord = codePart.slice(afterImportStart, w.from - line.from)
          const aliasMatch = /([A-Za-z_]\w*)\s+as\s+$/.exec(beforeWord)
          const origSym = aliasMatch ? aliasMatch[1] : w.word
          return {
            role: 'symbol',
            moduleName: modName,
            symbolName: origSym,
            localName: w.word,
            from: w.from,
            to: w.to,
            isRelative: isRel
          }
        }
      }
      return null
    }

    // 2. `import asyncio`, `import os, sys as s`, `import urllib.request`
    const impHead = /^(\s*import\s+)(.+)$/.exec(codePart)
    if (impHead) {
      const bodyStart = impHead[1].length
      if (rel >= bodyStart) {
        // Find which comma-separated segment contains `rel`
        let segStart = bodyStart
        const body = impHead[2]
        for (const rawSeg of body.split(',')) {
          const segEnd = segStart + rawSeg.length
          if (rel >= segStart && rel <= segEnd) {
            const lead = rawSeg.length - rawSeg.trimStart().length
            const trimmedSeg = rawSeg.trim()
            const parts = trimmedSeg.split(/\s+as\s+/)
            const modName = parts[0].trim()
            const modAbsStart = segStart + lead
            const modAbsEnd = modAbsStart + modName.length
            if (rel >= modAbsStart && rel <= modAbsEnd) {
              return {
                role: 'module',
                moduleName: modName,
                from: line.from + modAbsStart,
                to: line.from + modAbsEnd,
                isRelative: false
              }
            }
            if (parts[1]) {
              const w = wordRangeOnLine(codePart, line.from, rel, /[A-Za-z0-9_]/)
              if (w && w.word !== 'as') {
                return {
                  role: 'module',
                  moduleName: modName,
                  localName: w.word,
                  from: w.from,
                  to: w.to,
                  isRelative: false
                }
              }
            }
          }
          segStart = segEnd + 1
        }
      }
      return null
    }

    // 3. Inside a multi-line `from <mod> import (\n    SymbolA,\n    SymbolB as B,\n)` block!
    const minScanLine = Math.max(1, line.number - 60)
    for (let ln = line.number - 1; ln >= minScanLine; ln--) {
      const prevTxt = state.doc.line(ln).text.split('#')[0]
      if (prevTxt.includes(')')) break
      const openFrom = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\s*\(/.exec(prevTxt)
      if (openFrom) {
        const modName = openFrom[1]
        const w = wordRangeOnLine(codePart, line.from, rel, /[A-Za-z0-9_]/)
        if (w && w.word !== 'as' && !/^\d+$/.test(w.word)) {
          const beforeWord = codePart.slice(0, w.from - line.from)
          const aliasMatch = /([A-Za-z_]\w*)\s+as\s+$/.exec(beforeWord)
          const origSym = aliasMatch ? aliasMatch[1] : w.word
          return {
            role: 'symbol',
            moduleName: modName,
            symbolName: origSym,
            localName: w.word,
            from: w.from,
            to: w.to,
            isRelative: isRelativeModuleSpec('python', modName)
          }
        }
        break
      }
      // Stop walking backward if we hit a top-level statement keyword
      if (/^(?:def|async\s+def|class|if|for|while|with|return|import)\b/.test(prevTxt.trim())) {
        break
      }
    }
    return null
  }

  if (
    langId === 'javascript' ||
    langId === 'javascriptreact' ||
    langId === 'typescript' ||
    langId === 'typescriptreact'
  ) {
    // Quoted import specifier `from 'node:fs/promises'` or `require('express')`
    const specRe = /(?:from\s+|import\s+|require\(\s*)(['"])([^'"]+)\1/g
    let m: RegExpExecArray | null
    while ((m = specRe.exec(txt)) !== null) {
      const qIdx = m[0].indexOf(m[1]) + 1
      const start = m.index + qIdx
      const end = start + m[2].length
      if (rel >= start && rel <= end) {
        return {
          role: 'module',
          moduleName: m[2],
          from: line.from + start,
          to: line.from + end,
          isRelative: isRelativeModuleSpec(langId, m[2])
        }
      }
    }
    return null
  }

  if (langId === 'go') {
    const strM = /"([^"]+)"/.exec(txt)
    if (strM) {
      const start = strM.index + 1
      const end = start + strM[1].length
      if (rel >= start && rel <= end) {
        // Verify line is `import "..."` or inside `import ( ... )`
        let inImport = /^\s*import\b/.test(txt)
        if (!inImport) {
          for (let ln = line.number - 1; ln >= Math.max(1, line.number - 50); ln--) {
            const p = state.doc.line(ln).text.trim()
            if (p.startsWith(')')) break
            if (/^import\s*\(/.test(p)) {
              inImport = true
              break
            }
          }
        }
        if (inImport) {
          return {
            role: 'module',
            moduleName: strM[1],
            from: line.from + start,
            to: line.from + end,
            isRelative: false
          }
        }
      }
    }
    return null
  }

  if (langId === 'rust') {
    const useM = /^(\s*(?:pub(?:\([^)]*\))?\s+)?use\s+)([^;]+)/.exec(txt)
    if (useM && rel >= useM[1].length) {
      const w = wordRangeOnLine(txt, line.from, rel, /[A-Za-z0-9_]/)
      if (w && w.word !== 'as' && w.word !== 'self' && w.word !== 'pub') {
        const body = useM[2].trim()
        const relInBody = w.from - line.from - useM[1].length
        // Extract path up to hovered segment
        const braceIdx = body.indexOf('{')
        if (braceIdx >= 0 && relInBody > braceIdx) {
          const prefix = body.slice(0, braceIdx).replace(/::\s*$/, '').trim()
          return {
            role: 'symbol',
            moduleName: prefix,
            symbolName: w.word,
            from: w.from,
            to: w.to,
            isRelative: isRelativeModuleSpec('rust', prefix)
          }
        }
        const prefixUpToEnd = body.slice(0, Math.min(body.length, w.to - line.from - useM[1].length)).trim()
        const segs = prefixUpToEnd.split('::').filter(Boolean)
        const fullSegs = body.split(/\s+as\s+/)[0].replace(/::\{.*$/, '').split('::').filter(Boolean)
        if (segs.length === fullSegs.length && segs.length >= 2 && /^[A-Z]/.test(w.word)) {
          const modPath = segs.slice(0, -1).join('::')
          return {
            role: 'symbol',
            moduleName: modPath,
            symbolName: w.word,
            from: w.from,
            to: w.to,
            isRelative: isRelativeModuleSpec('rust', modPath)
          }
        }
        const modPath = segs.join('::')
        return {
          role: 'module',
          moduleName: modPath,
          from: line.from + useM[1].length,
          to: w.to,
          isRelative: isRelativeModuleSpec('rust', modPath)
        }
      }
    }
    return null
  }

  if (langId === 'c' || langId === 'cpp') {
    const incM = /^\s*#\s*include\s*(<[^>]+>)/.exec(txt)
    if (incM) {
      const start = txt.indexOf(incM[1])
      const end = start + incM[1].length
      if (rel >= start && rel <= end) {
        return {
          role: 'module',
          moduleName: incM[1],
          from: line.from + start,
          to: line.from + end,
          isRelative: false
        }
      }
    }
  }

  return null
}

export interface MemberChainSegment {
  name: string
  called: boolean
  indexed: boolean
}

export interface QualifiedAccessInfo {
  rootIdent: string
  /** Full segment list up to and including the hovered segment (e.g. `['os', 'environ', 'pop']`) */
  segments: MemberChainSegment[]
  /** Segments normalized with any import alias expanded at root (e.g. `['asyncio', 'gather']`, `['os', 'environ', 'pop']`) */
  resolvedSegments: string[]
  chain: string
  memberName: string
  /** Root module for backend multi-hop lookup (e.g. `'os'`, `'os.path'`, `'std::collections'`, `'claude_agent_sdk'`) */
  resolvedModule?: string
  /** Multi-hop symbol path relative to `resolvedModule` (e.g. `'environ.pop'`, `'join'`, `'Path.read_text'`) */
  resolvedSymbolChain?: string
  resolvedQualified: string
}

/**
 * Walks backward from `relFrom` across `.` / `?.` (or `::` in Rust/C++), cleanly skipping
 * balanced `(...)` call argument lists and `[...]` subscripts, to parse arbitrary-depth
 * chains such as:
 *   - `os.environ.pop` -> `['os', 'environ', 'pop']`
 *   - `os.path.dirname` -> `['os', 'path', 'dirname']`
 *   - `urllib.parse.urljoin` -> `['urllib', 'parse', 'urljoin']`
 *   - `Path("cfg.toml").parent.read_text` -> `['Path', 'parent', 'read_text']`
 *   - `a.b().c` -> `['a', 'b', 'c']`
 *   - `std::collections::HashMap::insert` -> `['std', 'collections', 'HashMap', 'insert']`
 *   - `fs.promises.readFile` -> `['fs', 'promises', 'readFile']`
 *   - `self.client.query` -> `['self', 'client', 'query']`
 */
export function extractMemberChainAt(
  state: EditorState,
  spanFrom: number,
  spanTo: number,
  langId: string,
  importMap: Map<string, ImportedBindingInfo>
): QualifiedAccessInfo | null {
  const line = state.doc.lineAt(Math.max(0, Math.min(spanFrom, state.doc.length)))
  const relFrom = spanFrom - line.from
  const relTo = Math.min(line.text.length, spanTo - line.from)
  const memberName = line.text.slice(relFrom, relTo)
  if (!memberName || !/^[A-Za-z_$][\w$!]*$/.test(memberName)) return null

  const useColon = langId === 'rust' || langId === 'cpp'
  const sep = useColon ? '::' : '.'
  const text = line.text
  const segments: MemberChainSegment[] = [{ name: memberName, called: false, indexed: false }]

  const skipBalancedBackward = (idx: number, closeCh: string, openCh: string): number => {
    let depth = 1
    let p = idx - 1
    let quote: string | null = null
    while (p >= 0 && depth > 0) {
      const ch = text[p]
      if (quote) {
        if (ch === quote && text[p - 1] !== '\\') quote = null
        p--
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch
        p--
        continue
      }
      if (ch === closeCh) depth++
      else if (ch === openCh) depth--
      p--
    }
    return depth === 0 ? p : -1
  }

  let cursor = relFrom - 1
  let hops = 0
  while (cursor >= 0 && hops < 12) {
    while (cursor >= 0 && /\s/.test(text[cursor])) cursor--
    if (useColon) {
      if (cursor < 1 || text[cursor] !== ':' || text[cursor - 1] !== ':') break
      cursor -= 2
    } else {
      if (cursor < 0 || text[cursor] !== '.') break
      cursor--
      // Support optional chaining `?.` in JS/TS
      if (cursor >= 0 && text[cursor] === '?') cursor--
    }
    while (cursor >= 0 && /\s/.test(text[cursor])) cursor--

    let called = false
    let indexed = false
    // Skip any trailing `(...)` or `[...]` before the dot (e.g. `a.b().c`, `sys.argv[0].endswith`)
    let skipped = true
    while (skipped && cursor >= 0) {
      skipped = false
      if (text[cursor] === ')') {
        const nextIdx = skipBalancedBackward(cursor, ')', '(')
        if (nextIdx < -1) break
        cursor = nextIdx
        called = true
        skipped = true
      } else if (text[cursor] === ']') {
        const nextIdx = skipBalancedBackward(cursor, ']', '[')
        if (nextIdx < -1) break
        cursor = nextIdx
        indexed = true
        skipped = true
      }
      while (cursor >= 0 && /\s/.test(text[cursor])) cursor--
    }
    // Skip Rust turbofish `::<T>` or TS generic `<T>` if immediately before `(`
    if (cursor >= 0 && text[cursor] === '>') {
      const nextIdx = skipBalancedBackward(cursor, '>', '<')
      if (nextIdx >= -1) {
        cursor = nextIdx
        if (useColon && cursor >= 1 && text[cursor] === ':' && text[cursor - 1] === ':') {
          cursor -= 2
        }
      }
    }

    const endId = cursor + 1
    while (cursor >= 0 && /[A-Za-z0-9_$]/.test(text[cursor])) cursor--
    const segName = text.slice(cursor + 1, endId)
    if (!segName || /^\d/.test(segName)) break
    segments.unshift({ name: segName, called, indexed })
    hops++
  }

  if (segments.length < 2) return null

  const rootIdent = segments[0].name
  const rawNames = segments.map((s) => s.name)
  const imp = importMap.get(rootIdent)

  let resolvedModule: string | undefined
  let resolvedSymbolChain: string | undefined
  let resolvedSegments = [...rawNames]

  if (imp && !imp.isRelative) {
    const cleanMod = imp.moduleName.replace(/^node:/, '')
    const restAfterRoot = rawNames.slice(1)
    if (imp.importedName) {
      // `from pathlib import Path` -> `Path.read_text` => module: `pathlib`, symbolChain: `Path.read_text`
      resolvedModule = imp.moduleName
      resolvedSymbolChain = [imp.importedName, ...restAfterRoot].join(sep)
      const modParts = cleanMod.split(sep).filter(Boolean)
      resolvedSegments = [...modParts, imp.importedName, ...restAfterRoot]
    } else {
      // Handle both aliased imports (`import asyncio as aio` -> `aio.gather`)
      // and dotted imports (`import urllib.parse` -> `urllib.parse.urljoin` without duplicating `parse`!)
      const shortMod = cleanMod.includes('/') ? cleanMod.split('/').pop()! : cleanMod
      const modParts = shortMod.split(sep).filter(Boolean)
      if (modParts.length > 1 && modParts[0] === rootIdent) {
        const matchesPrefix = modParts.every((mp, idx) => rawNames[idx] === mp)
        if (matchesPrefix) {
          resolvedModule = imp.moduleName
          resolvedSymbolChain = rawNames.slice(modParts.length).join(sep)
          resolvedSegments = [...rawNames]
        } else {
          resolvedModule = rootIdent
          resolvedSymbolChain = restAfterRoot.join(sep)
          resolvedSegments = [...rawNames]
        }
      } else {
        resolvedModule = imp.moduleName
        resolvedSymbolChain = restAfterRoot.join(sep)
        resolvedSegments = [...modParts, ...restAfterRoot]
      }
    }
  } else if (
    rootIdent === 'std' ||
    rootIdent === 'tokio' ||
    rootIdent === 'serde' ||
    rootIdent === 'Promise' ||
    rootIdent === 'Intl' ||
    rootIdent === 'Object' ||
    rootIdent === 'Math' ||
    rootIdent === 'JSON' ||
    rootIdent === 'Array' ||
    rootIdent === 'Path' ||
    rootIdent === 'os' ||
    rootIdent === 'sys' ||
    rootIdent === 'urllib' ||
    rootIdent === 'pathlib' ||
    rootIdent === 'fs' ||
    rootIdent === 'http'
  ) {
    resolvedModule = rootIdent
    resolvedSymbolChain = rawNames.slice(1).join(sep)
  }

  return {
    rootIdent,
    segments,
    resolvedSegments,
    chain: rawNames.join(sep),
    memberName,
    resolvedModule,
    resolvedSymbolChain,
    resolvedQualified: resolvedSegments.join(sep)
  }
}

interface InferredReceiverInfo {
  typeName?: string
  externalModule?: string
  externalClass?: string
}

/**
 * Infers the receiver type or imported class of a local variable or `self.<attr>` property
 * from explicit annotations, literal/constructor initializers (`d = {}`, `items = []`,
 * `s = ""`, `p = Path(...)`, `env = os.environ`, `f = open(...)`, `rx = re.compile(...)`,
 * `self.client = ClaudeSDKClient(...)`), and import aliases!
 */
function inferLocalBindingReceiverType(
  state: EditorState,
  analysis: ScopeAnalysis,
  chain: QualifiedAccessInfo,
  pos: number,
  langId: string,
  importMap: Map<string, ImportedBindingInfo>
): InferredReceiverInfo | null {
  const rootName = chain.rootIdent

  // Handle `self.<attr>.<method>` in Python (or `this.<attr>.<method>` in JS/TS)
  let targetBinding: SymbolBinding | null = null
  let consumedPrefixCount = 1

  if ((rootName === 'self' || rootName === 'this') && chain.segments.length >= 3) {
    const propName = chain.segments[1].name
    const scopes = findEnclosingScopesAt(analysis, pos)
    const classScope = [...scopes].reverse().find((s) => s.kind === 'class')
    targetBinding =
      analysis.bindings.find(
        (b) =>
          b.name === propName &&
          b.kind === 'property' &&
          (!classScope || b.scopeId === classScope.id || b.containerName === classScope.name)
      ) ?? null
    if (targetBinding) consumedPrefixCount = 2
  }

  if (!targetBinding && rootName !== 'self' && rootName !== 'this') {
    const scopes = findEnclosingScopesAt(analysis, pos)
    const scopeIds = new Set(scopes.map((s) => s.id))
    const candidates = analysis.bindings.filter(
      (b) =>
        b.name === rootName &&
        b.kind !== 'import' &&
        (scopeIds.has(b.scopeId) || b.scopeId === 0) &&
        b.declFrom <= pos
    )
    if (candidates.length > 0) {
      targetBinding = candidates[candidates.length - 1]
    }
  }

  if (!targetBinding) return null

  const result: InferredReceiverInfo = {}
  // 1. Check explicit or scope-analyzer-inferred typeAnnotation
  if (targetBinding.typeAnnotation) {
    const cleanAnn = targetBinding.typeAnnotation
      .trim()
      .replace(/^Optional\[(.+)\]$/, '$1')
      .replace(/\s*\|\s*(?:None|null|undefined)\b/g, '')
      .trim()
    const baseType = cleanAnn.split(/[<[]/)[0].trim()
    const impForType = importMap.get(baseType)
    if (impForType && !impForType.isRelative) {
      result.externalModule = impForType.moduleName
      result.externalClass = impForType.importedName || baseType
    }
    result.typeName = cleanAnn
  }

  // 2. Inspect RHS of the declaration statement in the document for constructor/literal/attribute calls
  if (!result.typeName || result.typeName === 'Object' || result.typeName === 'unknown' || result.typeName === 'any') {
    const sFrom = Math.max(0, Math.min(targetBinding.statementFrom, state.doc.length))
    const sTo = Math.max(sFrom, Math.min(targetBinding.statementTo, state.doc.length))
    const stmt = state.doc.sliceString(sFrom, Math.min(sTo, sFrom + 280))
    const eqIdx = stmt.indexOf('=')
    if (eqIdx >= 0 && stmt[eqIdx + 1] !== '=') {
      const rhs = stmt.slice(eqIdx + 1).replace(/#.*$/, '').replace(/\/\/.*$/, '').trim()
      if (langId === 'python') {
        if (/^\{/.test(rhs)) {
          result.typeName = rhs === '{}' || rhs.includes(':') ? 'dict' : 'set'
        } else if (/^\[/.test(rhs)) {
          result.typeName = 'list'
        } else if (/^(?:[fFrRuU]{0,2}["'])|str\s*\(/.test(rhs)) {
          result.typeName = 'str'
        } else if (/^[bB]["']|bytes\s*\(/.test(rhs)) {
          result.typeName = 'bytes'
        } else if (/^(?:dict|set|list)\s*\(/.test(rhs)) {
          result.typeName = /^(dict|set|list)/.exec(rhs)![1]
        } else if (/^(?:pathlib\.)?Path\s*\(/.test(rhs)) {
          result.typeName = 'Path'
        } else if (/^open\s*\(/.test(rhs)) {
          result.typeName = 'TextIO'
        } else if (/^re\.compile\s*\(/.test(rhs)) {
          result.typeName = 're.Pattern'
        } else if (/^os\.environ\b/.test(rhs)) {
          result.typeName = 'os._Environ'
        } else if (/^sys\.(?:stdout|stderr|stdin)\b/.test(rhs)) {
          result.typeName = 'TextIO'
        } else if (/^sys\.argv\b/.test(rhs)) {
          result.typeName = 'list'
        } else if (/^datetime\.(?:now|fromtimestamp|fromisoformat|strptime)\s*\(/.test(rhs)) {
          result.typeName = 'datetime'
        } else if (/^asyncio\.create_task\s*\(/.test(rhs)) {
          result.typeName = 'Task'
        } else {
          // Imported constructor call e.g. `ClaudeSDKClient(...)` or `aio.Queue(...)`
          const ctorM = /^(?:await\s+)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\(/.exec(rhs)
          if (ctorM) {
            const calleeParts = ctorM[1].split('.')
            const impCtor = importMap.get(calleeParts[0])
            if (impCtor && !impCtor.isRelative) {
              result.externalModule = impCtor.moduleName
              result.externalClass =
                calleeParts.length > 1
                  ? calleeParts.slice(1).join('.')
                  : impCtor.importedName || calleeParts[0]
              result.typeName = result.externalClass
            }
          } else {
            // Direct attribute copy e.g. `env = operating_sys.environ`
            const attrM = /^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)$/.exec(rhs)
            if (attrM) {
              const segs = attrM[1].split('.')
              const impAttr = importMap.get(segs[0])
              const normSegs = impAttr && !impAttr.isRelative ? [impAttr.moduleName, ...segs.slice(1)] : segs
              const inferredAttr = inferChainReceiverType(langId, normSegs)
              if (inferredAttr) result.typeName = inferredAttr
            }
          }
        }
      } else if (
        langId === 'javascript' ||
        langId === 'javascriptreact' ||
        langId === 'typescript' ||
        langId === 'typescriptreact'
      ) {
        if (/^\[/.test(rhs) || /^Array\./.test(rhs)) result.typeName = 'Array'
        else if (/^new\s+Map\b/.test(rhs)) result.typeName = 'Map'
        else if (/^new\s+Set\b/.test(rhs)) result.typeName = 'Set'
        else if (/^new\s+URL\b/.test(rhs)) result.typeName = 'URL'
        else if (/^new\s+RegExp\b|^\/[^/*]/.test(rhs)) result.typeName = 'RegExp'
        else if (/^await\s+fetch\s*\(/.test(rhs)) result.typeName = 'Response'
        else if (/^["'`]/.test(rhs)) result.typeName = 'String'
        else if (/^\{/.test(rhs)) result.typeName = 'Object'
      } else if (langId === 'rust') {
        if (/^Vec::|^vec!/.test(rhs)) result.typeName = 'Vec'
        else if (/^HashMap::/.test(rhs)) result.typeName = 'HashMap'
        else if (/^String::|\.to_string\(\)|\.to_owned\(\)/.test(rhs)) result.typeName = 'String'
        else if (/^(?:Path|PathBuf)::/.test(rhs)) result.typeName = 'Path'
        else if (/^Some\s*\(/.test(rhs)) result.typeName = 'Option'
        else if (/^Ok\s*\(/.test(rhs)) result.typeName = 'Result'
      }
    }
  }

  // Walk any intermediate hops between the local variable and the final hovered segment
  const intermediateHops = chain.segments.slice(consumedPrefixCount, -1).map((s) => s.name)
  if (intermediateHops.length > 0 && result.typeName) {
    const stepped = inferChainReceiverType(langId, [result.typeName, ...intermediateHops], result.typeName)
    if (stepped) {
      result.typeName = stepped
      result.externalModule = undefined
      result.externalClass = undefined
    }
  }

  return result.typeName || result.externalModule ? result : null
}

// ── Classification, Signature Highlighting & Smart LSP Markdown Parser ───────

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
    case 'module':
      return 'module'
    case 'package':
      return 'package'
    case 'crate':
      return 'crate'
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

interface ParsedLspHover {
  codeBlock: string | null
  prose: string
  inferredKind: string | null
  inferredChip: string | null
  parameters: SymbolParameter[]
  returnsDoc: string | null
  throwsDoc: string | null
  deprecated: boolean | string
}

/** Extracts top-level parameter list from a function/method/class signature string. */
function parseParamsFromSignature(sig: string, paramDocs?: Record<string, string>): SymbolParameter[] {
  // Strip leading LSP kind tags like `(function)`, `(method)`, `(local var)`,
  // Rust visibility `pub(crate)` / `pub(super)`, and Go method receiver `func (r *T)`.
  const cleaned = sig
    .trim()
    .replace(
      /^\(\s*(?:(?:local|imported)\s+)?(?:function|method|class|interface|struct|trait|enum|type|variable|constant|parameter|param|property|field|module|namespace|macro|alias|constructor|event|operator|getter|setter|loading|argument|positional\s+arg(?:\s+\d+)?|cmdlet|command|switch|flag|option|subcommand|executable|attribute|directive)\s*\)\s*/i,
      ''
    )
    .replace(/^pub\s*\([^)]*\)\s*/, '')
    .replace(/^func\s*\([^)]*\)\s*/, 'func ')

  const open = cleaned.indexOf('(')
  if (open < 0) return []
  let depth = 0
  let close = -1
  for (let i = open; i < cleaned.length; i++) {
    const ch = cleaned[i]
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') {
      depth--
      if (depth === 0 && ch === ')') {
        close = i
        break
      }
    }
  }
  if (close <= open + 1) return []
  const inner = cleaned.slice(open + 1, close).trim()
  if (!inner) return []

  // Split by top-level commas
  const parts: string[] = []
  let cur = ''
  let d = 0
  let q: string | null = null
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (q) {
      cur += ch
      if (ch === '\\') {
        cur += inner[++i] ?? ''
      } else if (ch === q) {
        q = null
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      q = ch
      cur += ch
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') d++
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') d = Math.max(0, d - 1)
    if (ch === ',' && d === 0) {
      parts.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) parts.push(cur.trim())

  const out: SymbolParameter[] = []
  for (const p of parts) {
    if (!p || p === '*' || p === '/' || p === 'self' || p === 'cls' || p === '&self' || p === '&mut self') {
      continue
    }
    // Split default value at top-level `=`
    let eqIdx = -1
    let dd = 0
    for (let i = 0; i < p.length; i++) {
      const c = p[i]
      if (c === '(' || c === '[' || c === '{' || c === '<') dd++
      else if (c === ')' || c === ']' || c === '}' || c === '>') dd = Math.max(0, dd - 1)
      else if (c === '=' && dd === 0 && p[i + 1] !== '>' && p[i - 1] !== '!' && p[i - 1] !== '<' && p[i - 1] !== '>') {
        eqIdx = i
        break
      }
    }
    const lhs = (eqIdx >= 0 ? p.slice(0, eqIdx) : p).trim()
    const defaultValue = eqIdx >= 0 ? p.slice(eqIdx + 1).trim() : undefined

    const colonIdx = lhs.indexOf(':')
    const name = (colonIdx >= 0 ? lhs.slice(0, colonIdx) : lhs).trim()
    const type = colonIdx >= 0 ? lhs.slice(colonIdx + 1).trim() : undefined
    if (!name || name.length > 48) continue
    const cleanKey = name.replace(/^\*+/, '').replace(/\?$/, '')
    out.push({
      name,
      type,
      defaultValue,
      doc: paramDocs?.[cleanKey] ?? paramDocs?.[name]
    })
  }
  return out
}

function inferKindFromSignature(sig: string): { kind: string; chip: string } | null {
  const s = sig.trim()
  if (/^\(module\)|^module\s+|^package\s+|^crate\s+|^mod\s+/i.test(s)) return { kind: 'namespace', chip: 'module' }
  if (/^\(class\)|^(?:export\s+)?(?:abstract\s+)?class\s+/i.test(s)) return { kind: 'class', chip: 'class' }
  if (/^\(method\)|^(?:async\s+)?method\s+/i.test(s)) return { kind: 'method', chip: 'method' }
  if (/^\(function\)|^(?:export\s+)?(?:pub\s+)?(?:async\s+)?(?:def|function|fn|func)\s+/i.test(s)) {
    return { kind: 'function', chip: 'fn' }
  }
  if (/^(?:export\s+)?interface\s+/i.test(s)) return { kind: 'interface', chip: 'interface' }
  if (/^(?:pub\s+)?struct\s+/i.test(s)) return { kind: 'struct', chip: 'struct' }
  if (/^(?:pub\s+)?trait\s+/i.test(s)) return { kind: 'trait', chip: 'trait' }
  if (/^(?:export\s+|pub\s+)?enum\s+/i.test(s)) return { kind: 'enum', chip: 'enum' }
  if (/^(?:export\s+)?type\s+/i.test(s)) return { kind: 'type', chip: 'type' }
  if (/^\((?:constant|variable|parameter|property)\)/i.test(s)) {
    const tag = /^\((\w+)\)/i.exec(s)![1].toLowerCase()
    return { kind: tag, chip: kindChipLabel(tag, tag === 'variable') }
  }
  if (/^const\s+/i.test(s)) return { kind: 'constant', chip: 'const' }
  if (/^(?:let|var)\s+/i.test(s)) return { kind: 'variable', chip: 'var' }
  return null
}

/**
 * Extracts structured signature, inferred symbol kind, parameters, returns/raises,
 * and preserved markdown prose (including secondary fenced code blocks) from LSP hover markdown.
 */
function parseLspHoverMarkdown(raw: string): ParsedLspHover {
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

  const prose = proseLines.join('\n').trim()
  const inferred = firstCodeBlock ? inferKindFromSignature(firstCodeBlock) : null
  const parsedDoc = prose ? parseDocCommentText(prose) : null
  const sigParams = firstCodeBlock ? parseParamsFromSignature(firstCodeBlock, parsedDoc?.params) : []
  const mergedParams =
    sigParams.length > 0
      ? sigParams
      : parsedDoc
        ? Object.entries(parsedDoc.params).map(([name, doc]) => ({ name, doc }))
        : []

  return {
    codeBlock: firstCodeBlock,
    prose: parsedDoc?.summary || prose,
    inferredKind: inferred?.kind ?? null,
    inferredChip: inferred?.chip ?? null,
    parameters: mergedParams,
    returnsDoc: parsedDoc?.returns ?? null,
    throwsDoc: parsedDoc?.throws ?? null,
    deprecated: parsedDoc?.deprecated ?? false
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
  const lumDarkBg = relativeLuminance(30, 30, 35)
  const lumLightBg = 1.0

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

  if (/^0[xX][0-9a-fA-F]+$/.test(clean) || /^0[bB][01]+$/.test(clean) || /^0[oO][0-7]+$/.test(clean)) {
    try {
      const val = BigInt(clean)
      const kindLabel = /^0[xX]/.test(clean)
        ? t('editor.hover.numberHex')
        : /^0[bB]/.test(clean)
          ? t('editor.hover.numberBinary')
          : t('editor.hover.numberOctal')
      const decStr = val.toString(10)
      const hexStr = `0x${val.toString(16).toUpperCase()}`
      const octStr = `0o${val.toString(8)}`
      const binRaw = val.toString(2)
      const rows: Array<{ label: string; value: string }> = [
        { label: t('editor.hover.baseDec'), value: decStr },
        { label: t('editor.hover.baseHex'), value: hexStr }
      ]
      if (binRaw.length <= 64) {
        rows.push({ label: t('editor.hover.baseBin'), value: `0b${groupBinary(binRaw)}` })
      }
      rows.push({ label: t('editor.hover.baseOct'), value: octStr })
      return {
        cardType: 'number',
        raw,
        kindLabel,
        rows,
        copyPrimary: { label: t('editor.hover.copyDec'), value: decStr },
        copySecondary: { label: t('editor.hover.copyHex'), value: hexStr }
      }
    } catch {
      return null
    }
  }

  if (/^\d{10}$/.test(clean) || /^\d{13}$/.test(clean)) {
    const n = Number(clean)
    const isMs = clean.length === 13
    const ms = isMs ? n : n * 1000
    if (ms >= 1_000_000_000_000 && ms <= 4_102_444_800_000) {
      const dt = new Date(ms)
      if (!Number.isNaN(dt.getTime())) {
        const utcIso = dt.toISOString()
        const utcPretty = utcIso.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
        const localStr = dt.toLocaleString()
        return {
          cardType: 'number',
          raw,
          kindLabel: t('editor.hover.numberUnixTimestamp'),
          rows: [
            { label: t('editor.hover.timeUtc'), value: utcPretty },
            { label: t('editor.hover.timeLocal'), value: localStr },
            {
              label: t('editor.hover.timeUnit'),
              value: isMs ? t('editor.hover.timeUnitMs') : t('editor.hover.timeUnitSec')
            }
          ],
          copyPrimary: { label: t('editor.hover.copyIso'), value: utcIso },
          copySecondary: { label: t('editor.hover.copyLocal'), value: localStr }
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

// ── Docstring Specification Distiller (Strips CPython/Sphinx/License Boilerplate) ──

export interface DistilledDocstring {
  summary: string
  params: Record<string, string>
  returns?: string
  throws?: string
  deprecated?: boolean | string
  isLowSignal: boolean
}

const LOW_SIGNAL_DOC_RE =
  /^(?:OS routines for NT or Posix|This (?:module )?exports:|Programs that import and use\b|Copyright\s*\(c\)|Licensed under|SPDX-License-Identifier|See PEP\s+\d+|-\*-\s*coding|#!\/usr\/bin)/i

/**
 * Strips raw file-header boilerplate (`"OS routines for NT or Posix..."`, `"This exports:"`
 * walls, license headers, Sphinx `:class:` / ```` `` ```` markup, reST underlines) and
 * extracts clean structured `Parameters` / `Returns` / `Raises` specs.
 */
export function distillExternalDocstring(raw: string): DistilledDocstring {
  if (!raw || !raw.trim()) {
    return { summary: '', params: {}, isLowSignal: true }
  }

  let text = raw.replace(/\r\n/g, '\n').trim()
  const isLowSignal = LOW_SIGNAL_DOC_RE.test(text)

  // Drop license/copyright preamble lines and encoding markers cleanly
  text = text
    .replace(/^#!\/[^\n]*\n?/gm, '')
    .replace(/^#?\s*-\*-\s*coding:[^-\n]+-\*-\s*\n?/gim, '')
    .replace(
      /^(?:[ \t]*(?:#|\/\/|\*)*[ \t]*(?:Copyright\b|SPDX-License-Identifier:|Licensed under\b|Permission is hereby\b|All rights reserved\b)[^\n]*\n?)+/i,
      ''
    )
    .trim()

  // Truncate verbose `"This exports:\n  - ..."` module boilerplate walls
  const exportsWallIdx = text.search(/\n\s*This (?:module )?exports\s*:/i)
  if (exportsWallIdx > 0) {
    text = text.slice(0, exportsWallIdx).trim()
  }

  // Clean Sphinx / reST inline roles & directives
  text = text
    .replace(/:(?:py:)?(?:class|func|meth|mod|exc|attr|data|const|obj|ref|type|envvar|file|option):`~?([^`]+)`/g, (_m, ref: string) => {
      const clean = ref.includes('<') ? ref.replace(/<[^>]+>/g, '').trim() : ref
      const short = clean.startsWith('.') ? clean.slice(1) : clean
      return `\`${short}\``
    })
    .replace(/``([^`\n]+)``/g, '`$1`')
    .replace(/^\s*\.\.\s+(?:versionadded|versionchanged|deprecated|note|seealso|warning)::\s*/gim, '')
    .replace(/^[=~-]{4,}\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const parsed = parseDocCommentText(text)
  let summary = (parsed.summary || text).trim()

  // Condense rambling multi-paragraph header walls to crisp 1-3 authoritative sentences
  if (summary.length > 460 && !summary.includes('```') && !summary.includes('\n|')) {
    const firstPara = summary.split(/\n\s*\n/)[0].trim()
    if (firstPara.length >= 40) {
      summary = firstPara
    }
    if (summary.length > 460) {
      const cut = summary.slice(0, 440)
      const lastPeriod = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'))
      summary = lastPeriod > 120 ? cut.slice(0, lastPeriod + 1) : `${cut.trimEnd()}…`
    }
  }

  return {
    summary,
    params: parsed.params,
    returns: parsed.returns,
    throws: parsed.throws,
    deprecated: parsed.deprecated,
    isLowSignal: isLowSignal || !summary
  }
}

function formatCompactSourcePath(sourcePath?: string | null, line?: number | null): string | undefined {
  if (!sourcePath) return undefined
  const norm = sourcePath.replace(/\\/g, '/')
  const marker = /(?:^|\/)(Lib\/.+|site-packages\/.+|node_modules\/.+|src\/.+|library\/.+)$/i.exec(norm)
  const short = marker ? marker[1] : basename(norm)
  return line && line > 1 ? `${short}:${line}` : short
}

function formatExternalParamMetadata(p: ExternalSymbolParam): string | undefined {
  const bits: string[] = []
  if (typeof p.mandatory === 'boolean') bits.push(`Required: ${p.mandatory ? 'true' : 'false'}`)
  if (p.position) bits.push(`Position: ${p.position}`)
  if (p.pipeline) bits.push(`Pipeline: ${p.pipeline}`)
  if (p.validValues && p.validValues.length > 0) {
    const shown = p.validValues.slice(0, 8).join(', ')
    bits.push(`Values: ${shown}${p.validValues.length > 8 ? ', …' : ''}`)
  }
  return bits.length > 0 ? bits.join(' · ') : undefined
}

// ── External Library + Builtin + LSP Card Constructors & Smart Merger ────────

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
      provenancePill: info.originLabel,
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
      metadataLine: info.metadataLine,
      docsUrl: info.docsUrl,
      aliases: info.aliases,
      deprecated: info.deprecated ?? false,
      isBuiltin: true,
      canRename: false
    }
  }
  const params: SymbolParameter[] =
    info.parameters && info.parameters.length > 0
      ? info.parameters.map((p: BuiltinHoverParam) => ({
          name: p.name,
          type: p.type,
          defaultValue: p.defaultValue,
          doc: p.doc
        }))
      : parseParamsFromSignature(info.signature)
  return {
    cardType: 'definition',
    kindChip: info.kindChip,
    symbolKind: info.symbolKind,
    name: info.name,
    containerName: info.containerName,
    originLabel: info.originLabel,
    provenancePill: info.originLabel,
    moduleName: info.moduleName,
    typeBadge: info.typeBadge ?? null,
    signature: info.signature,
    highlightedSignature: highlighted,
    parameters: params,
    returnsDoc: info.returnsDoc ?? null,
    throwsDoc: info.throwsDoc ?? null,
    docSummary: info.docSummary,
    exampleCode: info.exampleCode,
    metadataLine: info.metadataLine,
    exports: info.exports?.map((ex: BuiltinHoverExport) => ({
      name: ex.name,
      kind: ex.kind,
      signature: ex.signature,
      summary: ex.summary,
      target: ex.target
    })),
    docsUrl: info.docsUrl,
    aliases: info.aliases,
    deprecated: info.deprecated ?? false,
    isBuiltin: true,
    canRename: false
  }
}

function externalDocToDefinitionCard(
  ext: ExternalSymbolDoc,
  langId: string,
  builtinFallback?: BuiltinHoverInfo | null,
  lspParsed?: ParsedLspHover | null,
  lspLabel?: string | null
): DefinitionCardData {
  const provenanceParts: string[] = []
  if (ext.sourceLabel) provenanceParts.push(ext.sourceLabel)
  if (ext.version) provenanceParts.push(`v${ext.version.replace(/^v/i, '')}`)
  if (lspParsed?.codeBlock && lspLabel) provenanceParts.push(`LSP · ${lspLabel}`)
  const provenancePill = provenanceParts.join(' · ') || t('editor.hover.externalLibrary')

  const rawDoc = ext.doc?.trim() || ext.summary?.trim() || ''
  const distilled = distillExternalDocstring(rawDoc)

  const signature =
    lspParsed?.codeBlock ||
    ext.signature?.trim() ||
    builtinFallback?.signature ||
    `${ext.kind || 'module'} ${ext.qualifiedName || ext.name}`

  // Structured parameters: prefer live backend `ext.parameters` (e.g. PowerShell reflection / Python AST),
  // enriched with builtin descriptions when backend description is empty, then LSP, then signature parse!
  const builtinParamByName = new Map<string, BuiltinHoverParam>()
  for (const bp of builtinFallback?.parameters ?? []) {
    builtinParamByName.set(bp.name.toLowerCase(), bp)
    builtinParamByName.set(bp.name.replace(/^-/, '').toLowerCase(), bp)
  }

  let finalParams: SymbolParameter[] = []
  let singleParamMeta: string | undefined

  if (ext.kind === 'parameter' && ext.parameters && ext.parameters.length === 1) {
    singleParamMeta = formatExternalParamMetadata(ext.parameters[0])
  } else if (ext.parameters && ext.parameters.length > 0) {
    finalParams = ext.parameters.slice(0, 14).map((p) => {
      const bp =
        builtinParamByName.get(p.name.toLowerCase()) ??
        builtinParamByName.get(p.name.replace(/^-/, '').toLowerCase())
      return {
        name: p.name,
        type: p.typeName ?? bp?.type,
        defaultValue: p.defaultValue ?? bp?.defaultValue,
        doc: p.description?.trim() || bp?.doc
      }
    })
  } else if (lspParsed && lspParsed.parameters.length > 0) {
    finalParams = lspParsed.parameters
  } else {
    const parsedFromSig = parseParamsFromSignature(signature, distilled.params)
    finalParams =
      parsedFromSig.length > 0
        ? parsedFromSig
        : builtinFallback?.parameters?.map((p) => ({
            name: p.name,
            type: p.type,
            defaultValue: p.defaultValue,
            doc: p.doc
          })) ?? []
  }

  // Authoritative specification selection:
  // When a formal stdlib/core catalog entry exists and `ext` comes from stdlib/PowerShell
  // OR `ext`'s raw docstring is low-signal boilerplate (like `os.py`'s "OS routines for NT or Posix..."),
  // prefer our authoritative formal specification while keeping live version, sourcePath, signature & members!
  const isStdlibOrBuiltinSource =
    /stdlib|standard library|built-in|powershell|python\s+\d/i.test(ext.sourceLabel || '') ||
    ext.language === 'powershell'

  const preferCatalogSummary =
    !!builtinFallback?.docSummary &&
    (distilled.isLowSignal ||
      !distilled.summary ||
      (isStdlibOrBuiltinSource && ext.kind !== 'class' && ext.kind !== 'method'
        ? true
        : isStdlibOrBuiltinSource && builtinFallback.docSummary.length >= 40))

  const docSummary = preferCatalogSummary
    ? builtinFallback!.docSummary
    : distilled.summary || lspParsed?.prose || builtinFallback?.docSummary || null

  // Merge members from live disk inspection + curated builtin exports (deduplicated)
  const memberMap = new Map<string, HoverCardExportItem>()
  // Seed curated authoritative members first for stdlib modules so top APIs appear cleanly at top
  if (isStdlibOrBuiltinSource && builtinFallback?.exports) {
    for (const ex of builtinFallback.exports) {
      memberMap.set(ex.name, {
        name: ex.name,
        kind: ex.kind,
        signature: ex.signature,
        summary: ex.summary,
        target: ex.target
      })
    }
  }
  for (const m of ext.members ?? []) {
    if (!m.name) continue
    const existing = memberMap.get(m.name)
    if (!existing) {
      memberMap.set(m.name, {
        name: m.name,
        kind: m.kind,
        signature: m.signature ?? undefined,
        summary: m.summary ?? undefined,
        line: m.line ?? undefined,
        sourcePath: ext.sourcePath ?? undefined
      })
    } else {
      if (!existing.signature && m.signature) existing.signature = m.signature
      if (!existing.summary && m.summary) existing.summary = m.summary
      if (!existing.line && m.line) existing.line = m.line
      if (!existing.sourcePath && ext.sourcePath) existing.sourcePath = ext.sourcePath
    }
  }
  if (!isStdlibOrBuiltinSource && builtinFallback?.exports) {
    for (const ex of builtinFallback.exports) {
      const existing = memberMap.get(ex.name)
      if (!existing) {
        memberMap.set(ex.name, {
          name: ex.name,
          kind: ex.kind,
          signature: ex.signature,
          summary: ex.summary,
          target: ex.target
        })
      } else {
        if (!existing.target && ex.target) existing.target = ex.target
        if (!existing.signature && ex.signature) existing.signature = ex.signature
        if (!existing.summary && ex.summary) existing.summary = ex.summary
      }
    }
  }

  const symbolKind = ext.kind || lspParsed?.inferredKind || builtinFallback?.symbolKind || 'namespace'
  const compactPath = formatCompactSourcePath(ext.sourcePath, ext.line)
  const originLabel = ext.sourcePath
    ? `${basename(ext.sourcePath)}${ext.line ? ` · L${ext.line}` : ''}`
    : provenancePill

  const containerFromQualified =
    ext.qualifiedName && ext.qualifiedName !== ext.name
      ? ext.qualifiedName.includes('.')
        ? ext.qualifiedName.slice(0, ext.qualifiedName.lastIndexOf('.'))
        : ext.qualifiedName.includes(' ')
          ? ext.qualifiedName.slice(0, ext.qualifiedName.lastIndexOf(' '))
          : undefined
      : undefined

  return {
    cardType: 'definition',
    kindChip: kindChipLabel(symbolKind, false),
    symbolKind,
    name: ext.name,
    containerName:
      containerFromQualified ??
      builtinFallback?.containerName ??
      (ext.packageName && ext.packageName !== ext.name ? ext.packageName : undefined),
    originLabel,
    provenancePill,
    provenancePath: compactPath,
    originLocation: ext.sourcePath
      ? { path: ext.sourcePath, line: Math.max(1, ext.line ?? 1), col: 1 }
      : undefined,
    packageName: ext.packageName ?? undefined,
    packageVersion: ext.version ?? undefined,
    moduleName: ext.qualifiedName?.includes('.')
      ? ext.qualifiedName.split('.')[0]
      : ext.packageName || ext.name,
    signature,
    highlightedSignature: highlightCodeSnippet(signature, langId),
    parameters: finalParams,
    returnsDoc:
      distilled.returns ??
      lspParsed?.returnsDoc ??
      builtinFallback?.returnsDoc ??
      (ext.returnType ? `\`${ext.returnType}\`` : null),
    throwsDoc: distilled.throws ?? lspParsed?.throwsDoc ?? builtinFallback?.throwsDoc ?? null,
    docSummary,
    exampleCode: builtinFallback?.exampleCode,
    metadataLine: singleParamMeta ?? builtinFallback?.metadataLine,
    exports: [...memberMap.values()].slice(0, 16),
    docsUrl: ext.docsUrl ?? builtinFallback?.docsUrl,
    aliases: builtinFallback?.aliases,
    deprecated: distilled.deprecated ?? lspParsed?.deprecated ?? builtinFallback?.deprecated ?? false,
    isExternal: true,
    isImportRef: true,
    canRename: false
  }
}

// ── Contextual Command-Line Parser (PowerShell, Batch, Bash/Shell) ───────────

export interface CommandTokenSpan {
  raw: string
  unquoted: string
  from: number
  to: number
  quoted: '"' | "'" | null
}

export interface CommandLineContext {
  shellLang: 'powershell' | 'bat' | 'shellscript'
  commandName: string
  commandToken: CommandTokenSpan
  hoveredToken: CommandTokenSpan
  tokenIndex: number
  role:
    | 'command'
    | 'operator'
    | 'parameter'
    | 'param-value'
    | 'positional-arg'
    | 'dotnet-static'
    | 'ps-attribute'
  boundParam?: string
  positionalIndex?: number
  prevToken?: string
  dotnetType?: string
  dotnetMember?: string
}

function isInsideComments(comments: readonly { from: number; to: number }[], pos: number): boolean {
  for (const c of comments) {
    if (pos >= c.from && pos < c.to) return true
  }
  return false
}

/**
 * Splits a single command-line clause into quoted/unquoted tokens preserving exact document offsets.
 * Handles PowerShell backtick escapes, Batch `^` escapes, and Shell `\` escapes without breaking
 * hyphenated cmdlets (`Start-Process`), `-Verb`, `"wt.exe"`, `/mir`, or `-euo`.
 */
function tokenizeCommandClause(
  clauseText: string,
  baseOffset: number,
  shellLang: 'powershell' | 'bat' | 'shellscript'
): CommandTokenSpan[] {
  const tokens: CommandTokenSpan[] = []
  let i = 0
  const len = clauseText.length

  while (i < len) {
    while (i < len && /\s/.test(clauseText[i])) i++
    if (i >= len) break

    const start = i
    const ch = clauseText[i]

    if (ch === '"' || (ch === "'" && shellLang !== 'bat')) {
      const q = ch
      i++
      let unq = ''
      while (i < len) {
        const c = clauseText[i]
        if (q === '"' && shellLang === 'powershell' && c === '`' && i + 1 < len) {
          unq += clauseText[i + 1]
          i += 2
          continue
        }
        if (q === '"' && shellLang === 'shellscript' && c === '\\' && i + 1 < len) {
          unq += clauseText[i + 1]
          i += 2
          continue
        }
        if (q === '"' && shellLang === 'bat' && c === '\\' && clauseText[i + 1] === '"') {
          unq += '"'
          i += 2
          continue
        }
        if (c === q) {
          if (q === "'" && shellLang === 'powershell' && clauseText[i + 1] === "'") {
            unq += "'"
            i += 2
            continue
          }
          i++
          break
        }
        unq += c
        i++
      }
      tokens.push({
        raw: clauseText.slice(start, i),
        unquoted: unq,
        from: baseOffset + start,
        to: baseOffset + i,
        quoted: q
      })
      continue
    }

    // Unquoted token
    while (i < len && !/\s/.test(clauseText[i])) {
      if (clauseText[i] === '"' || (clauseText[i] === "'" && shellLang !== 'bat')) {
        const q = clauseText[i]
        i++
        while (i < len && clauseText[i] !== q) {
          if ((shellLang === 'powershell' && clauseText[i] === '`') || (shellLang === 'shellscript' && clauseText[i] === '\\')) {
            i += 2
            continue
          }
          i++
        }
        if (i < len) i++
        continue
      }
      // Split trailing punctuation like `)` or `}` when not part of token
      if ((clauseText[i] === ')' || clauseText[i] === '}') && i > start && !clauseText.slice(start, i).includes('(') && !clauseText.slice(start, i).includes('{')) {
        break
      }
      i++
    }
    const raw = clauseText.slice(start, i)
    if (raw) {
      tokens.push({
        raw,
        unquoted: raw.replace(/^["']|["']$/g, ''),
        from: baseOffset + start,
        to: baseOffset + i,
        quoted: null
      })
    }
  }
  return tokens
}

function splitClauseContainingPos(
  lineText: string,
  lineFrom: number,
  safePos: number,
  shellLang: 'powershell' | 'bat' | 'shellscript'
): { text: string; from: number } {
  const rel = safePos - lineFrom
  let clauseStart = 0
  let clauseEnd = lineText.length
  let quote: string | null = null

  const separators: number[] = []
  for (let i = 0; i < lineText.length; i++) {
    const ch = lineText[i]
    if (quote) {
      if ((shellLang === 'powershell' && ch === '`') || (shellLang !== 'powershell' && ch === '\\')) {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || (ch === "'" && shellLang !== 'bat')) {
      quote = ch
      continue
    }
    // Stop at inline comment `#` (PS/Shell)
    if (ch === '#' && (shellLang === 'powershell' || shellLang === 'shellscript')) {
      if (i === 0 || /\s/.test(lineText[i - 1])) {
        if (i >= rel) clauseEnd = Math.min(clauseEnd, i)
        break
      }
    }
    if (ch === '|' || ch === ';') {
      separators.push(i)
      if (ch === '|' && lineText[i + 1] === '|') i++
    } else if (ch === '&' && lineText[i + 1] === '&') {
      separators.push(i)
      i++
    } else if (ch === '&' && shellLang === 'bat') {
      separators.push(i)
    }
  }

  for (const sepIdx of separators) {
    const step = (lineText[sepIdx] === '&' && lineText[sepIdx + 1] === '&') || (lineText[sepIdx] === '|' && lineText[sepIdx + 1] === '|') ? 2 : 1
    if (sepIdx + step <= rel) {
      clauseStart = sepIdx + step
    } else if (sepIdx >= rel) {
      clauseEnd = Math.min(clauseEnd, sepIdx)
      break
    }
  }

  return { text: lineText.slice(clauseStart, clauseEnd), from: lineFrom + clauseStart }
}

function parsePowerShellClause(
  clauseText: string,
  clauseFrom: number,
  safePos: number
): CommandLineContext | null {
  const rel = safePos - clauseFrom

  // 1. PowerShell .NET static call `[System.IO.Path]::Combine`
  const dnRe = /\[([A-Za-z_][A-Za-z0-9_.]*)\](?:::([A-Za-z_][A-Za-z0-9_]*))?/g
  let m: RegExpExecArray | null
  while ((m = dnRe.exec(clauseText)) !== null) {
    const fullStart = m.index
    const fullEnd = fullStart + m[0].length
    if (rel >= fullStart && rel <= fullEnd) {
      const typeEnd = fullStart + m[1].length + 2
      if (m[2] && rel >= typeEnd) {
        const memStart = fullEnd - m[2].length
        return {
          shellLang: 'powershell',
          commandName: `[${m[1]}]`,
          commandToken: { raw: `[${m[1]}]`, unquoted: m[1], from: clauseFrom + fullStart, to: clauseFrom + typeEnd, quoted: null },
          hoveredToken: { raw: m[2], unquoted: m[2], from: clauseFrom + memStart, to: clauseFrom + fullEnd, quoted: null },
          tokenIndex: 1,
          role: 'dotnet-static',
          dotnetType: m[1],
          dotnetMember: m[2]
        }
      }
      // Check attribute `[CmdletBinding()]` / `[Parameter(...)]` vs .NET type `[System.IO.Path]`
      if (lookupPowerShellAttribute(m[1])) {
        return {
          shellLang: 'powershell',
          commandName: `[${m[1]}]`,
          commandToken: { raw: `[${m[1]}]`, unquoted: m[1], from: clauseFrom + fullStart, to: clauseFrom + typeEnd, quoted: null },
          hoveredToken: { raw: `[${m[1]}]`, unquoted: m[1], from: clauseFrom + fullStart, to: clauseFrom + typeEnd, quoted: null },
          tokenIndex: 0,
          role: 'ps-attribute'
        }
      }
      if (lookupPowerShellDotNet(m[1])) {
        return {
          shellLang: 'powershell',
          commandName: `[${m[1]}]`,
          commandToken: { raw: `[${m[1]}]`, unquoted: m[1], from: clauseFrom + fullStart, to: clauseFrom + typeEnd, quoted: null },
          hoveredToken: { raw: `[${m[1]}]`, unquoted: m[1], from: clauseFrom + fullStart, to: clauseFrom + typeEnd, quoted: null },
          tokenIndex: 0,
          role: 'dotnet-static',
          dotnetType: m[1]
        }
      }
    }
  }

  // 2. PowerShell parameterized attribute `[CmdletBinding()]`, `[Parameter(Mandatory=$true)]`, `[ValidateSet(...)]`
  const attrRe = /\[([A-Za-z_][A-Za-z0-9_]*)\s*\(/g
  while ((m = attrRe.exec(clauseText)) !== null) {
    const nameStart = m.index + 1
    const nameEnd = nameStart + m[1].length
    if (rel >= m.index && rel <= nameEnd && lookupPowerShellAttribute(m[1])) {
      return {
        shellLang: 'powershell',
        commandName: `[${m[1]}]`,
        commandToken: { raw: `[${m[1]}]`, unquoted: m[1], from: clauseFrom + m.index, to: clauseFrom + nameEnd, quoted: null },
        hoveredToken: { raw: `[${m[1]}]`, unquoted: m[1], from: clauseFrom + m.index, to: clauseFrom + nameEnd, quoted: null },
        tokenIndex: 0,
        role: 'ps-attribute'
      }
    }
  }

  const tokens = tokenizeCommandClause(clauseText, clauseFrom, 'powershell')
  if (tokens.length === 0) return null

  const hoveredIdx = tokens.findIndex((t) => safePos >= t.from && safePos <= t.to)
  if (hoveredIdx < 0) return null
  const hovered = tokens[hoveredIdx]

  // If cursor sits specifically on an interpolated `$var` / `$env:NAME` inside a double-quoted string,
  // yield so standard variable resolution handles `$env:PATH` cleanly!
  if (hovered.quoted === '"') {
    const innerRel = safePos - hovered.from
    const varInStrRe = /\$(?:[A-Za-z_][A-Za-z0-9_]*:[A-Za-z0-9_.-]+|[?^$]|[A-Za-z_][A-Za-z0-9_]*)/g
    let vm: RegExpExecArray | null
    while ((vm = varInStrRe.exec(hovered.raw)) !== null) {
      if (innerRel >= vm.index && innerRel <= vm.index + vm[0].length) {
        return null
      }
    }
  }

  // Determine command head index (skip leading `&`, `.`, `$var =`, `return`, `throw`, `if`, etc.)
  let cmdIdx = 0
  let explicitCallOp = false
  if (tokens[0].raw === '&' || tokens[0].raw === '.') {
    cmdIdx = 1
    explicitCallOp = true
  } else if (tokens.length >= 3 && tokens[0].raw.startsWith('$') && tokens[1].raw === '=') {
    cmdIdx = 2
  } else if (tokens.length >= 2 && /^(?:return|else|try|catch|finally)$/i.test(tokens[0].raw)) {
    cmdIdx = 1
  }

  if (cmdIdx >= tokens.length || hoveredIdx < cmdIdx) return null
  const cmdTok = tokens[cmdIdx]
  // Never treat a quoted string literal RHS (`$lit = '$env:PATH'`) as a command unless preceded by `&` or `.`
  if (cmdTok.quoted !== null && !explicitCallOp) return null
  // Skip variable expressions / keywords as command heads (let normal keyword/var hover handle them)
  if (cmdTok.raw.startsWith('$') || cmdTok.raw.startsWith('[') || /^(?:function|filter|class|enum|param|if|elseif|switch|for|foreach|while|do|try|catch|finally|begin|process|end|clean|using)$/i.test(cmdTok.raw)) {
    return null
  }
  // Yield to unquoted PowerShell variables (`$env:PATH`, `$PSScriptRoot`), splatted variables (`@params`),
  // PSDrives (`HKLM:`), and CSS hex colors (`#0f6cbd`) when hovered as arguments!
  if (
    hoveredIdx > cmdIdx &&
    hovered.quoted === null &&
    (hovered.raw.startsWith('$') ||
      hovered.raw.startsWith('@') ||
      /^[A-Za-z][A-Za-z0-9_]*:(?:\\|\/|$)/.test(hovered.raw))
  ) {
    return null
  }
  if (hoveredIdx > cmdIdx && /^#[0-9a-fA-F]{3,8}$/.test(hovered.unquoted)) {
    return null
  }

  const cmdName = cmdTok.unquoted
  if (hoveredIdx === cmdIdx) {
    return {
      shellLang: 'powershell',
      commandName: cmdName,
      commandToken: cmdTok,
      hoveredToken: hovered,
      tokenIndex: hoveredIdx,
      role: 'command'
    }
  }

  // Walk arguments after `cmdIdx` tracking named parameters vs positional slots!
  let pendingParam: string | null = null
  let posCount = 0
  for (let i = cmdIdx + 1; i <= hoveredIdx; i++) {
    const tok = tokens[i]
    const isDash = tok.quoted === null && /^-[A-Za-z_][A-Za-z0-9_]*:?$/.test(tok.raw)
    if (isDash) {
      // Check PowerShell dash operator (`-eq`, `-match`, `-replace`, `-and`, `-is`, `-f`, etc.)
      const opCheck = lookupBuiltinHover('powershell', tok.raw, { tokenCategory: 'cmdlet-flag' })
      if (opCheck && opCheck.kindChip === 'operator') {
        if (i === hoveredIdx) {
          return {
            shellLang: 'powershell',
            commandName: cmdName,
            commandToken: cmdTok,
            hoveredToken: tok,
            tokenIndex: i,
            role: 'operator'
          }
        }
        pendingParam = null
        continue
      }
      if (i === hoveredIdx) {
        return {
          shellLang: 'powershell',
          commandName: cmdName,
          commandToken: cmdTok,
          hoveredToken: tok,
          tokenIndex: i,
          role: 'parameter',
          boundParam: tok.raw.replace(/:$/, '')
        }
      }
      pendingParam = isPowerShellSwitchParam(cmdName, tok.raw) ? null : tok.raw.replace(/:$/, '')
      continue
    }

    // Inline `-Param:Value` syntax
    if (tok.quoted === null && /^(-[A-Za-z_][A-Za-z0-9_]*):(.+)$/.test(tok.raw)) {
      const pm = /^(-[A-Za-z_][A-Za-z0-9_]*):(.+)$/.exec(tok.raw)!
      if (i === hoveredIdx) {
        const colonPos = tok.from + pm[1].length
        if (safePos <= colonPos) {
          return {
            shellLang: 'powershell',
            commandName: cmdName,
            commandToken: cmdTok,
            hoveredToken: { raw: pm[1], unquoted: pm[1], from: tok.from, to: colonPos, quoted: null },
            tokenIndex: i,
            role: 'parameter',
            boundParam: pm[1]
          }
        }
        return {
          shellLang: 'powershell',
          commandName: cmdName,
          commandToken: cmdTok,
          hoveredToken: { raw: pm[2], unquoted: pm[2], from: colonPos + 1, to: tok.to, quoted: null },
          tokenIndex: i,
          role: 'param-value',
          boundParam: pm[1]
        }
      }
      pendingParam = null
      continue
    }

    if (pendingParam) {
      if (i === hoveredIdx) {
        return {
          shellLang: 'powershell',
          commandName: cmdName,
          commandToken: cmdTok,
          hoveredToken: tok,
          tokenIndex: i,
          role: 'param-value',
          boundParam: pendingParam
        }
      }
      pendingParam = null
    } else {
      if (i === hoveredIdx) {
        return {
          shellLang: 'powershell',
          commandName: cmdName,
          commandToken: cmdTok,
          hoveredToken: tok,
          tokenIndex: i,
          role: 'positional-arg',
          positionalIndex: posCount
        }
      }
      posCount++
    }
  }

  return null
}

/**
 * Parses full contextual command/flag/argument structure on PowerShell, Batch, and Shell lines.
 * Also parses embedded PowerShell commands inside Batch/Shell (`powershell -Command "Start-Process \"wt.exe\" -Verb RunAs"`).
 */
export function parseCommandLineContextAt(
  state: EditorState,
  pos: number,
  langId: string,
  comments: readonly { from: number; to: number }[] = []
): CommandLineContext | null {
  if (langId !== 'powershell' && langId !== 'bat' && langId !== 'shellscript') return null
  const safePos = Math.max(0, Math.min(pos, state.doc.length))
  if (isInsideComments(comments, safePos)) return null

  const line = state.doc.lineAt(safePos)
  const clause = splitClauseContainingPos(line.text, line.from, safePos, langId)
  if (!clause.text.trim()) return null

  if (langId === 'powershell') {
    return parsePowerShellClause(clause.text, clause.from, safePos)
  }

  const tokens = tokenizeCommandClause(clause.text, clause.from, langId)
  if (tokens.length === 0) return null
  const hoveredIdx = tokens.findIndex((t) => safePos >= t.from && safePos <= t.to)
  if (hoveredIdx < 0) return null
  const hovered = tokens[hoveredIdx]

  if (langId === 'bat') {
    // Yield to `%~dp0`, `%VAR%`, `!VAR!` variable/modifier hovers if cursor is on one!
    if (/^[%!]|%~/.test(hovered.raw) || (hovered.quoted === '"' && /%[~A-Za-z0-9_]+%?/.test(hovered.raw))) {
      const innerRel = safePos - hovered.from
      const batVarRe = /%{1,2}~[fdpnxsatz$]*(?:\$[A-Za-z0-9_]+:)?[0-9*A-Za-z]|[%!][A-Za-z_][A-Za-z0-9_.-]*[%!]/gi
      let bm: RegExpExecArray | null
      while ((bm = batVarRe.exec(hovered.raw)) !== null) {
        if (innerRel >= bm.index && innerRel <= bm.index + bm[0].length) return null
      }
    }

    const cmdTok = tokens[0]
    const cmdName = cmdTok.unquoted.replace(/^@/, '')

    // Embedded PowerShell inside Batch: `powershell -Command "Start-Process \"wt.exe\" -Verb RunAs"`
    if (
      /^(?:powershell|pwsh)(?:\.exe)?$/i.test(cmdName) &&
      hoveredIdx >= 2 &&
      hovered.quoted === '"' &&
      /^-(?:c|command)$/i.test(tokens[hoveredIdx - 1].raw)
    ) {
      const innerText = hovered.raw.slice(1, -1).replace(/\\"/g, '"')
      const innerOffset = hovered.from + 1
      // Map cursor position roughly if escaped quotes existed
      const rawBeforeCursor = hovered.raw.slice(1, Math.max(1, safePos - hovered.from))
      const escapedBefore = (rawBeforeCursor.match(/\\"/g) ?? []).length
      const mappedPos = innerOffset + rawBeforeCursor.length - escapedBefore
      const embedded = parsePowerShellClause(innerText, innerOffset, mappedPos)
      if (embedded) return embedded
    }

    if (hoveredIdx === 0) {
      return {
        shellLang: 'bat',
        commandName: cmdName,
        commandToken: cmdTok,
        hoveredToken: hovered,
        tokenIndex: 0,
        role: 'command'
      }
    }

    return {
      shellLang: 'bat',
      commandName: cmdName,
      commandToken: cmdTok,
      hoveredToken: hovered,
      tokenIndex: hoveredIdx,
      role: hovered.raw.startsWith('/') || hovered.raw.startsWith('-') ? 'parameter' : 'positional-arg',
      prevToken: hoveredIdx > 0 ? tokens[hoveredIdx - 1].raw : undefined
    }
  }

  // Shell / Bash
  // Yield to `$var` / `${var:-default}` if hovered directly
  if (hovered.raw.startsWith('$') || (hovered.quoted === '"' && hovered.raw.includes('$'))) {
    const innerRel = safePos - hovered.from
    const shVarRe = /\$(?:\{[^}\r\n]+\}|[?@*#$!\-0-9]|[A-Za-z_][A-Za-z0-9_]*)/g
    let sm: RegExpExecArray | null
    while ((sm = shVarRe.exec(hovered.raw)) !== null) {
      if (innerRel >= sm.index && innerRel <= sm.index + sm[0].length) return null
    }
  }

  let cmdIdx = 0
  while (
    cmdIdx < tokens.length &&
    (/^[A-Za-z_]\w*=/.test(tokens[cmdIdx].raw) || /^(?:sudo|env|command|time|exec|builtin)$/.test(tokens[cmdIdx].raw))
  ) {
    if (cmdIdx === hoveredIdx) break
    cmdIdx++
  }
  if (cmdIdx >= tokens.length) return null
  const cmdTok = tokens[cmdIdx]
  if (hoveredIdx === cmdIdx) {
    return {
      shellLang: 'shellscript',
      commandName: cmdTok.unquoted,
      commandToken: cmdTok,
      hoveredToken: hovered,
      tokenIndex: hoveredIdx,
      role: 'command'
    }
  }

  return {
    shellLang: 'shellscript',
    commandName: cmdTok.unquoted,
    commandToken: cmdTok,
    hoveredToken: hovered,
    tokenIndex: hoveredIdx,
    role: hovered.raw.startsWith('-') || hovered.raw.startsWith('+') ? 'parameter' : 'positional-arg',
    prevToken: hoveredIdx > cmdIdx ? tokens[hoveredIdx - 1].raw : undefined,
    positionalIndex: hoveredIdx - cmdIdx
  }
}

async function resolveCommandLineHover(
  ctx: CommandLineContext,
  opts: HoverCardsOptions,
  lineText: string
): Promise<HoverCardData | null> {
  if (ctx.shellLang === 'powershell') {
    if (ctx.role === 'ps-attribute') {
      const attr = lookupPowerShellAttribute(ctx.hoveredToken.unquoted)
      return attr ? builtinToHoverCard(attr, 'powershell') : null
    }

    if (ctx.role === 'dotnet-static' && ctx.dotnetType) {
      const dn = lookupPowerShellDotNet(ctx.dotnetType, ctx.dotnetMember)
      return dn ? builtinToHoverCard(dn, 'powershell') : null
    }

    if (ctx.role === 'operator') {
      const op = lookupBuiltinHover('powershell', ctx.hoveredToken.raw, { tokenCategory: 'cmdlet-flag', lineText })
      return op ? builtinToHoverCard(op, 'powershell') : null
    }

    if (ctx.role === 'command') {
      const canonical = resolvePowerShellCanonicalCmdlet(ctx.commandName)
      const builtin = lookupBuiltinHover('powershell', ctx.commandName, { lineText })
      // Query live PowerShell Get-Command / Get-Help reflection from backend!
      const extDoc = await lookupExternalCached(opts, 'powershell', canonical, null)
      if (extDoc) {
        return externalDocToDefinitionCard(extDoc, 'powershell', builtin)
      }
      return builtin ? builtinToHoverCard(builtin, 'powershell') : null
    }

    if (ctx.role === 'parameter') {
      const canonical = resolvePowerShellCanonicalCmdlet(ctx.commandName)
      const paramName = ctx.boundParam || ctx.hoveredToken.raw.replace(/:$/, '')
      const builtin = lookupPowerShellCmdletParam(canonical, paramName)
      const extDoc = await lookupExternalCached(opts, 'powershell', canonical, paramName)
      if (extDoc) {
        return externalDocToDefinitionCard(extDoc, 'powershell', builtin)
      }
      if (builtin) return builtinToHoverCard(builtin, 'powershell')
      // Fallback for arbitrary named parameter on an installed/custom cmdlet
      return builtinToHoverCard(
        {
          name: paramName,
          containerName: canonical,
          cardType: 'definition',
          kindChip: 'parameter',
          symbolKind: 'parameter',
          originLabel: `PowerShell · ${canonical}`,
          signature: `(parameter) ${canonical} ${paramName}`,
          docSummary: `Named parameter \`${paramName}\` passed to \`${canonical}\`.`,
          metadataLine: 'Position: named',
          isBuiltin: true
        },
        'powershell'
      )
    }

    if (ctx.role === 'param-value' && ctx.boundParam) {
      const canonical = resolvePowerShellCanonicalCmdlet(ctx.commandName)
      const builtin = lookupPowerShellParamValue(canonical, ctx.boundParam, ctx.hoveredToken.raw)
      // Optionally enrich with backend parameter metadata (e.g. validValues / description)
      const extParam = await lookupExternalCached(opts, 'powershell', canonical, ctx.boundParam)
      if (builtin) {
        const card = builtinToHoverCard(builtin, 'powershell')
        if (card.cardType === 'definition' && extParam?.parameters?.[0]?.validValues?.length) {
          const vals = extParam.parameters[0].validValues
          if (!card.metadataLine?.includes('Values:') && !card.metadataLine?.includes('Related:')) {
            card.metadataLine = [card.metadataLine, `Accepted: ${vals.slice(0, 8).join(', ')}`].filter(Boolean).join(' · ')
          }
        }
        return card
      }
      if (extParam) {
        const pInfo = extParam.parameters?.[0]
        const typeStr = pInfo?.typeName ? ` <${pInfo.typeName}>` : ''
        const valList = pInfo?.validValues?.length ? `Accepted values: ${pInfo.validValues.map((v) => `\`${v}\``).join(', ')}.` : ''
        return {
          cardType: 'definition',
          kindChip: 'argument',
          symbolKind: 'parameter',
          name: ctx.hoveredToken.raw,
          containerName: `${canonical} ${ctx.boundParam}`,
          originLabel: extParam.sourceLabel || `PowerShell · ${canonical}`,
          provenancePill: extParam.packageName ? `PowerShell · ${extParam.packageName}` : `PowerShell · ${canonical}`,
          signature: `(argument) ${canonical} ${ctx.boundParam} ${ctx.hoveredToken.raw}`,
          highlightedSignature: highlightCodeSnippet(`${canonical} ${ctx.boundParam} ${ctx.hoveredToken.raw}`, 'powershell'),
          parameters: [],
          returnsDoc: null,
          docSummary: [pInfo?.description || extParam.summary || `Value bound to parameter \`${ctx.boundParam}\`${typeStr}.`, valList]
            .filter(Boolean)
            .join('\n\n'),
          metadataLine: formatExternalParamMetadata(pInfo ?? { name: ctx.boundParam }),
          docsUrl: extParam.docsUrl ?? undefined,
          deprecated: false,
          isExternal: true,
          canRename: false
        }
      }
      return null
    }

    if (ctx.role === 'positional-arg') {
      const canonical = resolvePowerShellCanonicalCmdlet(ctx.commandName)
      const posIndex = ctx.positionalIndex ?? 0
      const unq = ctx.hoveredToken.unquoted
      const looksLikeExec =
        /\.(?:exe|cmd|bat|com|msc|ps1)$/i.test(unq) || !!lookupCommonExecutable(unq)
      let resolvedExecPath: string | null = null
      if (looksLikeExec && posIndex === 0) {
        const execDoc = await lookupExternalCached(opts, 'powershell', '__exec__', unq)
        resolvedExecPath = execDoc?.sourcePath || execDoc?.signature || null
      }
      // Also check live backend parameter metadata for positional param (e.g. `-FilePath`)
      const posParamName = getPowerShellCmdletPositionalParamName(canonical, posIndex)
      const builtin = lookupPowerShellPositionalArg(canonical, posIndex, ctx.hoveredToken.raw, resolvedExecPath)
      if (builtin) {
        const card = builtinToHoverCard(builtin, 'powershell')
        if (card.cardType === 'definition' && resolvedExecPath) {
          card.provenancePath = resolvedExecPath
        }
        return card
      }
      if (posParamName) {
        const extParam = await lookupExternalCached(opts, 'powershell', canonical, posParamName)
        if (extParam) {
          return externalDocToDefinitionCard(extParam, 'powershell')
        }
      }
      return null
    }
  }

  if (ctx.shellLang === 'bat') {
    if (ctx.role === 'command') {
      const hit = lookupBuiltinHover('bat', ctx.commandName, { lineText })
      return hit ? builtinToHoverCard(hit, 'bat') : null
    }
    const batCtx = lookupBatchCommandContext(ctx.commandName, ctx.hoveredToken.raw, ctx.prevToken)
    if (batCtx) return builtinToHoverCard(batCtx, 'bat')
    return null
  }

  if (ctx.shellLang === 'shellscript') {
    if (ctx.role === 'command') {
      const hit = lookupBuiltinHover('shellscript', ctx.commandName, { lineText })
      return hit ? builtinToHoverCard(hit, 'shellscript') : null
    }
    const shCtx = lookupShellCommandContext(
      ctx.commandName,
      ctx.hoveredToken.raw,
      ctx.prevToken,
      ctx.positionalIndex ?? 0
    )
    if (shCtx) return builtinToHoverCard(shCtx, 'shellscript')
    return null
  }

  return null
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

  const isShellOrPs =
    langId === 'powershell' ||
    langId === 'shellscript' ||
    langId === 'bat' ||
    langId === 'batch' ||
    langId === 'cmd' ||
    langId === 'yaml' ||
    langId === 'toml' ||
    langId === 'ini' ||
    langId === 'css'
  const wordChar = isShellOrPs ? /[A-Za-z0-9_$.:-]/ : /[A-Za-z0-9_$]/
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

/**
 * Resolves an external/library module or symbol through our 4-Tier pipeline:
 *   Tier 1 (LSP) + Tier 2 (Backend `lookupExternal`) + Tier 4 (Curated Built-in Catalog),
 * merging the richest fields cleanly without duplicates!
 */
async function resolveExternalOrLibraryCard(cfg: {
  opts: HoverCardsOptions
  langId: string
  moduleName: string
  symbolName?: string | null
  qualifiedName?: string
  displayName: string
  lspParsed: ParsedLspHover | null
  lspLabel: string | null
  lineText: string
  fallbackImportSig?: string
}): Promise<DefinitionCardData | VariableCardData | null> {
  const { opts, langId, moduleName, symbolName, qualifiedName, displayName, lspParsed, lspLabel, lineText } = cfg

  // Tier 2: Live Backend External Library Inspector (real Python stdlib/site-packages, node_modules, crates, Go)
  const extDoc = await lookupExternalCached(opts, langId, moduleName, symbolName)

  // Tier 4: Deep Curated Built-in Catalog (instant structured docs, examples, clickable exports, docsUrl)
  const builtin = lookupBuiltinHover(langId, symbolName || moduleName, {
    lineText,
    moduleName,
    qualifiedName: qualifiedName || (symbolName ? `${moduleName}.${symbolName}` : moduleName)
  })

  if (extDoc) {
    return externalDocToDefinitionCard(extDoc, langId, builtin, lspParsed, lspLabel)
  }

  if (builtin) {
    const base = builtinToHoverCard(builtin, langId)
    if (base.cardType === 'definition' && lspParsed) {
      if (lspParsed.codeBlock) {
        base.signature = lspParsed.codeBlock
        base.highlightedSignature = highlightCodeSnippet(lspParsed.codeBlock, langId)
      }
      if (lspParsed.prose && !base.docSummary) {
        base.docSummary = lspParsed.prose
      }
      if (lspLabel && base.provenancePill) {
        base.provenancePill = `${base.provenancePill} · ${lspLabel}`
      }
    }
    return base
  }

  if (lspParsed && (lspParsed.codeBlock || lspParsed.prose)) {
    const sigText = lspParsed.codeBlock || cfg.fallbackImportSig || displayName
    return {
      cardType: 'definition',
      kindChip: lspParsed.inferredChip || (symbolName ? 'symbol' : 'module'),
      symbolKind: lspParsed.inferredKind || (symbolName ? 'function' : 'namespace'),
      name: displayName,
      containerName: symbolName ? moduleName : undefined,
      originLabel: lspLabel ? `LSP · ${lspLabel}` : t('editor.hover.languageServer'),
      provenancePill: lspLabel ? `LSP · ${lspLabel}` : t('editor.hover.languageServer'),
      moduleName,
      signature: sigText,
      highlightedSignature: highlightCodeSnippet(sigText, langId),
      parameters: lspParsed.parameters,
      returnsDoc: lspParsed.returnsDoc,
      throwsDoc: lspParsed.throwsDoc,
      docSummary: lspParsed.prose || null,
      deprecated: lspParsed.deprecated,
      isExternal: true,
      isImportRef: true,
      canRename: false
    }
  }

  // Honest external import fallback (NEVER silent null on `import some_pkg` / `from pkg import Sym`!)
  if (cfg.fallbackImportSig) {
    return {
      cardType: 'definition',
      kindChip: symbolName ? 'import' : 'module',
      symbolKind: symbolName ? 'import' : 'namespace',
      name: displayName,
      containerName: symbolName ? moduleName : undefined,
      originLabel: symbolName
        ? t('editor.hover.importedFrom', { module: moduleName })
        : t('editor.hover.externalPackage'),
      provenancePill: t('editor.hover.externalImport'),
      moduleName,
      signature: cfg.fallbackImportSig,
      highlightedSignature: highlightCodeSnippet(cfg.fallbackImportSig, langId),
      parameters: [],
      returnsDoc: null,
      docSummary: symbolName
        ? t('editor.hover.importedSymbolSummary', { symbol: symbolName, module: moduleName })
        : t('editor.hover.externalModuleSummary', { module: moduleName }),
      deprecated: false,
      isExternal: true,
      isImportRef: true,
      canRename: false
    }
  }

  return null
}

// ── Pure Testable Hover Card Data Builder (4-Tier Resolution Pipeline) ───────

export async function buildHoverCardData(
  state: EditorState,
  pos: number,
  opts: HoverCardsOptions,
  explicitDiagnostics?: readonly Diagnostic[]
): Promise<HoverCardBundle | null> {
  const docPath = opts.getPath()
  const langId = normalizeLangId(opts.getLanguageId(), docPath)
  const safePos = Math.max(0, Math.min(pos, state.doc.length))
  const lineObj = state.doc.lineAt(safePos)
  const lineText = lineObj.text
  const inCondition = isPosInCondition(lineText, safePos - lineObj.from)

  // 1. Collect overlapping diagnostics at `pos`
  const diagnostics: DiagnosticCardItem[] = []
  let diagMinFrom = safePos
  let diagMaxTo = safePos

  const collectDiag = (d: Diagnostic, from: number, to: number): void => {
    if (safePos >= from && safePos <= to) {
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

  // 2. Analyze lexical scope, import graph & symbol at `pos`
  const analysis = analyzeDocumentScope(state, langId, docPath)
  const resolved = resolveSymbolAt(analysis, state, safePos) as ExtendedResolvedSymbolAt | null
  const importMap = extractDocumentImportMap(state, langId)
  const directImportCtx = probeImportContextAt(state, safePos, langId)

  // Tier 1 helper (lazy-invoked once when needed so literal hovers stay 0ms synchronous!)
  let lspQueried = false
  let lspParsed: ParsedLspHover | null = null
  const useLsp =
    (opts.lspEnabled ? opts.lspEnabled() : true) &&
    !!docPath &&
    !!opts.bridge?.lsp?.hover &&
    (!opts.bridge.lsp.isActive || opts.bridge.lsp.isActive(docPath))
  const lspLabel = useLsp ? opts.bridge?.lsp?.getServerInfo?.(docPath)?.label ?? null : null

  const ensureLspHover = async (): Promise<ParsedLspHover | null> => {
    if (lspQueried) return lspParsed
    lspQueried = true
    if (!useLsp) return null
    try {
      const lspRes = await opts.bridge!.lsp!.hover!(
        docPath,
        lineObj.number,
        safePos - lineObj.from + 1
      )
      if (lspRes?.contents?.trim()) {
        lspParsed = parseLspHoverMarkdown(lspRes.contents)
      }
    } catch {
      lspParsed = null
    }
    return lspParsed
  }

  // 2a. CSV / TSV Cell & Column Variable Card
  if (resolved?.csvCell) {
    const c = resolved.csvCell
    const color = parseCssColorLiteral(c.cellValue.trim())
    const sig = t('editor.hover.csvColumnSignature', {
      colLetter: c.colLetter,
      col: String(c.col),
      total: String(c.totalColumns),
      header: c.headerName
    })
    const rowCol = t('editor.hover.csvRowCol', { row: String(c.row), colLetter: c.colLetter })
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
        originLabel: rowCol,
        provenancePill: rowCol,
        typeBadge: c.inferredType,
        scopeLabel: rowCol,
        mutable: true,
        readsCount: c.nonEmptySamples,
        writesCount: 0,
        valuePreview: c.cellValue || t('editor.hover.emptyValue'),
        colorSwatch: color?.cssColor ?? null,
        signature: sig,
        highlightedSignature: highlightCodeSnippet(sig, langId),
        docSummary: null,
        deprecated: false,
        canRename: false
      }
    }
  }

  // 2b. DIRECT IMPORT STATEMENT HOVER (fixes `import asyncio`, `from claude_agent_sdk import (...)`,
  //     Go `import "net/http"`, JS `import ... from 'node:fs'`, Rust `use std::fs`, C++ `#include <vector>`)!
  if (directImportCtx) {
    const lsp = await ensureLspHover()

    if (directImportCtx.isRelative) {
      // Relative import -> check Workspace exact match first
      if (directImportCtx.role === 'symbol' && directImportCtx.symbolName) {
        const wsMatches = await lookupWorkspaceSymbolCached(opts, directImportCtx.symbolName, langId)
        const extMatch = wsMatches.find((m) => m.path !== docPath) ?? wsMatches[0]
        if (extMatch) {
          const parsedExtDoc = extMatch.doc ? parseDocCommentText(extMatch.doc) : null
          const sigText = lsp?.codeBlock || extMatch.signature || `${extMatch.kind} ${extMatch.name}`
          const params = parseParamsFromSignature(sigText, parsedExtDoc?.params)
          return {
            from: directImportCtx.from,
            to: directImportCtx.to,
            langId,
            diagnostics,
            card: {
              cardType: 'definition',
              kindChip: kindChipLabel(extMatch.kind, false),
              symbolKind: extMatch.kind,
              name: directImportCtx.localName || extMatch.name,
              originLabel: `${extMatch.relPath || basename(extMatch.path)} · L${extMatch.line}`,
              provenancePill: t('editor.hover.workspaceProvenance', { file: basename(extMatch.path) }),
              originLocation: { path: extMatch.path, line: extMatch.line, col: extMatch.col },
              exported: extMatch.exported,
              signature: sigText,
              highlightedSignature: highlightCodeSnippet(sigText, langId),
              parameters: params,
              returnsDoc: parsedExtDoc?.returns ?? lsp?.returnsDoc ?? null,
              throwsDoc: parsedExtDoc?.throws ?? lsp?.throwsDoc ?? null,
              docSummary:
                lsp?.prose ||
                parsedExtDoc?.summary ||
                extMatch.doc ||
                t('editor.hover.importedFromCode', { module: directImportCtx.moduleName }),
              deprecated: parsedExtDoc?.deprecated ?? false,
              isImportRef: true,
              canRename: true
            }
          }
        }
      }
      // Relative module path string -> resolveImport link card
      if (directImportCtx.role === 'module') {
        const root = opts.getRoot()
        let resolvedPath: string | null = null
        if (root && docPath && opts.bridge?.symbols?.resolveImport) {
          try {
            resolvedPath = await opts.bridge.symbols.resolveImport(root, docPath, directImportCtx.moduleName)
          } catch {
            resolvedPath = null
          }
        }
        return {
          from: directImportCtx.from,
          to: directImportCtx.to,
          langId,
          diagnostics,
          card: {
            cardType: 'definition',
            kindChip: 'module',
            symbolKind: 'namespace',
            name: directImportCtx.moduleName,
            originLabel: resolvedPath ? basename(resolvedPath) : t('editor.hover.relativeModule'),
            provenancePill: resolvedPath ? t('editor.hover.workspaceModule') : t('editor.hover.moduleImport'),
            originLocation: resolvedPath ? { path: resolvedPath, line: 1, col: 1 } : undefined,
            signature: `module "${directImportCtx.moduleName}"`,
            highlightedSignature: highlightCodeSnippet(`"${directImportCtx.moduleName}"`, langId),
            parameters: [],
            returnsDoc: null,
            docSummary:
              lsp?.prose ||
              (resolvedPath
                ? t('editor.hover.resolvesTo', { path: resolvedPath })
                : t('editor.hover.openTargetHint')),
            deprecated: false,
            isLink: true,
            isImportRef: true,
            linkTarget: directImportCtx.moduleName,
            canRename: false
          }
        }
      }
    } else {
      // External / Standard Library Import!
      const isMod = directImportCtx.role === 'module'
      const fallbackSig = isMod
        ? langId === 'python'
          ? `import ${directImportCtx.moduleName}`
          : langId === 'rust'
            ? `use ${directImportCtx.moduleName};`
            : langId === 'go'
              ? `import "${directImportCtx.moduleName}"`
              : langId === 'c' || langId === 'cpp'
                ? `#include ${directImportCtx.moduleName}`
                : `import '${directImportCtx.moduleName}'`
        : langId === 'python'
          ? `from ${directImportCtx.moduleName} import ${directImportCtx.symbolName}`
          : `import { ${directImportCtx.symbolName} } from '${directImportCtx.moduleName}'`

      const card = await resolveExternalOrLibraryCard({
        opts,
        langId,
        moduleName: directImportCtx.moduleName,
        symbolName: isMod ? null : directImportCtx.symbolName ?? null,
        displayName: isMod ? directImportCtx.moduleName : directImportCtx.symbolName || directImportCtx.moduleName,
        lspParsed: lsp,
        lspLabel,
        lineText,
        fallbackImportSig: fallbackSig
      })
      if (card) {
        return {
          from: directImportCtx.from,
          to: directImportCtx.to,
          langId,
          diagnostics,
          card
        }
      }
    }
  }

  // 2b-cmd. Contextual Command-Line Parsing for PowerShell, Batch & Shell!
  // Resolves cmdlets (`Start-Process`), named parameters (`-Verb`), parameter values (`RunAs`),
  // positional quoted arguments (`"wt.exe"` -> `-FilePath`), `.NET` static calls (`[System.IO.Path]::Combine`),
  // PowerShell attributes (`[CmdletBinding()]`), Batch flags (`/f`, `/r`, `/mir`, `setlocal EnableDelayedExpansion`),
  // and Bash flags/subcommands (`set -euo pipefail`, `git rebase`, `curl -fsSL`, `find -type f`)!
  if (
    (langId === 'powershell' || langId === 'bat' || langId === 'shellscript') &&
    (!resolved?.binding || resolved.binding.kind === 'import')
  ) {
    const cmdCtx = parseCommandLineContextAt(state, safePos, langId, analysis.trivia.comments)
    if (cmdCtx) {
      const cmdCard = await resolveCommandLineHover(cmdCtx, opts, lineText)
      if (cmdCard) {
        return {
          from: cmdCtx.hoveredToken.from,
          to: cmdCtx.hoveredToken.to,
          langId,
          diagnostics,
          card: cmdCard
        }
      }
    }
  }

  // 2c. Specialized Literal Cards (Color, URL, Regex, Number) & Explicit Non-Symbol Builtins
  if (!resolved?.binding) {
    const cat = resolved?.tokenCategory
    const rawLit = resolved?.literalRaw ?? resolved?.word ?? ''

    if (cat === 'color' && resolved?.colorLiteral) {
      return { from: resolved.from, to: resolved.to, langId, diagnostics, card: buildColorCardData(resolved.colorLiteral) }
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

    if (!resolved?.link) {
      const litHit = probeLiteralOnlyAt(state, safePos, analysis, langId)
      if (litHit) {
        if (litHit.category === 'color' && litHit.color) {
          return { from: litHit.from, to: litHit.to, langId, diagnostics, card: buildColorCardData(litHit.color) }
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

    if (!resolved) {
      const probed = probeSpecialTokenAt(state, safePos, analysis, langId)
      if (probed) {
        if (probed.category === 'color' && probed.color) {
          return { from: probed.from, to: probed.to, langId, diagnostics, card: buildColorCardData(probed.color) }
        }
        if (probed.category === 'url') {
          const urlCard = buildUrlCardData(probed.raw)
          if (urlCard) return { from: probed.from, to: probed.to, langId, diagnostics, card: urlCard }
        }
        if (probed.category === 'regex') {
          const rxCard = buildRegexCardData(probed.raw)
          if (rxCard) return { from: probed.from, to: probed.to, langId, diagnostics, card: rxCard }
        }
        if (probed.category === 'number') {
          const numCard = buildNumberCardData(probed.raw)
          if (numCard) return { from: probed.from, to: probed.to, langId, diagnostics, card: numCard }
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
  const lsp = await ensureLspHover()

  // 2d. Arbitrary-Depth Qualified Member Chain (`os.environ.pop`, `os.path.dirname`, `urllib.parse.urljoin`,
  //     `pathlib.Path.read_text`, `std::collections::HashMap::insert`, `fs.promises.readFile`,
  //     `http.NewRequest`, `Object.entries`, `self.client.query`, `env.pop`, `d.pop`, `p.read_text`)!
  const qualAccess = extractMemberChainAt(state, spanFrom, spanTo, langId, importMap)
  const isUnrelatedTopLevelBinding =
    !!qualAccess &&
    !!resolved.binding &&
    resolved.binding.kind !== 'import' &&
    !(
      (resolved.binding.kind === 'method' || resolved.binding.kind === 'property') &&
      (qualAccess.rootIdent === 'self' ||
        qualAccess.rootIdent === 'this' ||
        resolved.binding.containerName === qualAccess.segments[qualAccess.segments.length - 2]?.name)
    )
  if (qualAccess && (!resolved.binding || resolved.binding.kind === 'import' || isUnrelatedTopLevelBinding)) {
    const inferredLocal = inferLocalBindingReceiverType(state, analysis, qualAccess, safePos, langId, importMap)

    // Case A: Chain rooted at an imported/stdlib module or namespace (`os.environ.pop`, `os.path.join`, `std::collections::HashMap::insert`)
    if (qualAccess.resolvedModule) {
      const chainBuiltin = resolveBuiltinMemberChain(langId, qualAccess.resolvedSegments)
      const multiHopSym = qualAccess.resolvedSymbolChain || qualAccess.memberName
      const extDoc = await lookupExternalCached(opts, langId, qualAccess.resolvedModule, multiHopSym)
      if (extDoc) {
        return {
          from: spanFrom,
          to: spanTo,
          langId,
          diagnostics,
          card: externalDocToDefinitionCard(extDoc, langId, chainBuiltin, lsp, lspLabel)
        }
      }
      if (chainBuiltin) {
        const base = builtinToHoverCard(chainBuiltin, langId)
        if (base.cardType === 'definition' && lsp) {
          if (lsp.codeBlock) {
            base.signature = lsp.codeBlock
            base.highlightedSignature = highlightCodeSnippet(lsp.codeBlock, langId)
          }
          if (lspLabel && base.provenancePill) {
            base.provenancePill = `${base.provenancePill} · ${lspLabel}`
          }
        }
        return { from: spanFrom, to: spanTo, langId, diagnostics, card: base }
      }
      const fallbackCard = await resolveExternalOrLibraryCard({
        opts,
        langId,
        moduleName: qualAccess.resolvedModule,
        symbolName: multiHopSym,
        qualifiedName: qualAccess.resolvedQualified,
        displayName: qualAccess.resolvedQualified,
        lspParsed: lsp,
        lspLabel,
        lineText
      })
      if (fallbackCard) {
        return { from: spanFrom, to: spanTo, langId, diagnostics, card: fallbackCard }
      }
    }

    // Case B: Chain rooted at a local typed/inferred variable or `self.<attr>` (`env = os.environ; env.pop()`, `d = {}; d.pop()`, `p = Path(...); p.read_text()`, `self.client.query()`)
    if (inferredLocal) {
      const sep = langId === 'rust' || langId === 'cpp' ? '::' : '.'
      const receiverDisp = qualAccess.segments.slice(0, -1).map((s) => s.name).join(sep)
      const builtinMethod = inferredLocal.typeName
        ? resolveBuiltinTypeMethod(langId, inferredLocal.typeName, qualAccess.memberName, receiverDisp)
        : null

      // Query backend multi-hop when we know the external module + class (e.g. `claude_agent_sdk`, `ClaudeSDKClient.query`) or standard type (`os._Environ`, `pop`)
      let extDoc: ExternalSymbolDoc | null = null
      if (inferredLocal.externalModule && inferredLocal.externalClass) {
        extDoc = await lookupExternalCached(
          opts,
          langId,
          inferredLocal.externalModule,
          `${inferredLocal.externalClass}.${qualAccess.memberName}`
        )
      } else if (inferredLocal.typeName && (langId === 'python' || langId === 'rust' || langId === 'go')) {
        extDoc = await lookupExternalCached(opts, langId, inferredLocal.typeName, qualAccess.memberName)
      }

      if (extDoc) {
        return {
          from: spanFrom,
          to: spanTo,
          langId,
          diagnostics,
          card: externalDocToDefinitionCard(extDoc, langId, builtinMethod, lsp, lspLabel)
        }
      }
      if (builtinMethod) {
        const base = builtinToHoverCard(builtinMethod, langId)
        if (base.cardType === 'definition' && lsp?.codeBlock) {
          base.signature = lsp.codeBlock
          base.highlightedSignature = highlightCodeSnippet(lsp.codeBlock, langId)
          if (lspLabel && base.provenancePill) base.provenancePill = `${base.provenancePill} · ${lspLabel}`
        }
        return { from: spanFrom, to: spanTo, langId, diagnostics, card: base }
      }
    }

    // Case C: Unimported standard-type chain (e.g. `Path("a").parent.read_text()`, `Object.entries(...)`)
    const directChainHit = resolveBuiltinMemberChain(langId, qualAccess.resolvedSegments)
    if (directChainHit) {
      return {
        from: spanFrom,
        to: spanTo,
        langId,
        diagnostics,
        card: builtinToHoverCard(directChainHit, langId)
      }
    }
  }

  // 2e. Local Variable / Constant / Parameter / Property Card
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
      scopeParts.push(t('editor.hover.scopeLocal', { scope: fnSuffix }))
    } else {
      scopeParts.push(t('editor.hover.scopeModule'))
    }
    if (b.exported) scopeParts.push('exported')

    const rawVal = b.valuePreview ?? ''
    const parsedColor = rawVal ? parseCssColorLiteral(rawVal.replace(/^["'`]|["'`]$/g, '')) : null
    const sigText = lsp?.codeBlock || b.signature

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
        originLabel: `${basename(docPath) || t('editor.hover.currentFile')} · L${b.line}`,
        provenancePill:
          lsp?.codeBlock && lspLabel
            ? `LSP · ${lspLabel}`
            : `${basename(docPath) || t('editor.hover.file')} · L${b.line}`,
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
        highlightedSignature: lsp?.codeBlock
          ? highlightCodeSnippet(sigText, langId)
          : highlightDeclarationSignature(sigText, langId, state, b.statementFrom, b.statementTo),
        docSummary: lsp?.prose || b.docComment,
        deprecated: b.deprecated,
        canRename: true
      }
    }
  }

  // 2f. Local Definition Card — OR Imported Binding (fixes shadowing bug on `import asyncio` & `from pkg import Sym`!)
  if (resolved.binding) {
    const b = resolved.binding as ExtendedSymbolBinding

    if (b.kind === 'import') {
      const modSpec = b.importSource || importMap.get(b.name)?.moduleName || ''
      const targetSym =
        b.importedName && b.importedName !== 'default' && b.importedName !== '*'
          ? b.importedName
          : importMap.get(b.name)?.importedName ?? null
      const isRel = isRelativeModuleSpec(langId, modSpec)

      // 1) For relative workspace imports (or no module spec), resolve cross-file workspace exact match first!
      if (isRel || !modSpec) {
        const wsMatches = await lookupWorkspaceSymbolCached(opts, targetSym || b.name, langId)
        const extMatch = wsMatches.find((m) => m.path !== docPath) ?? wsMatches[0]
        if (extMatch) {
          const parsedExtDoc = extMatch.doc ? parseDocCommentText(extMatch.doc) : null
          const sigText = lsp?.codeBlock || extMatch.signature || b.signature
          const params = parseParamsFromSignature(sigText, parsedExtDoc?.params)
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
              provenancePill: t('editor.hover.workspaceProvenance', { file: basename(extMatch.path) }),
              originLocation: { path: extMatch.path, line: extMatch.line, col: extMatch.col },
              exported: extMatch.exported,
              referencesCount: b.references.length,
              signature: sigText,
              highlightedSignature: highlightCodeSnippet(sigText, langId),
              parameters:
                params.length > 0
                  ? params
                  : parsedExtDoc
                    ? Object.entries(parsedExtDoc.params).map(([name, doc]) => ({ name, doc }))
                    : [],
              returnsDoc: parsedExtDoc?.returns ?? lsp?.returnsDoc ?? null,
              throwsDoc: parsedExtDoc?.throws ?? lsp?.throwsDoc ?? null,
              docSummary:
                lsp?.prose ||
                parsedExtDoc?.summary ||
                extMatch.doc ||
                t('editor.hover.importedFromCode', { module: modSpec }),
              deprecated: parsedExtDoc?.deprecated ?? false,
              isImportRef: true,
              canRename: true
            }
          }
        }
      }

      // 2) External / stdlib imported symbol or module (usage site like `asyncio.run` or `ClaudeSDKClient(...)`!)
      if (modSpec && !isRel) {
        const extCard = await resolveExternalOrLibraryCard({
          opts,
          langId,
          moduleName: modSpec,
          symbolName: targetSym,
          displayName: targetSym || modSpec,
          lspParsed: lsp,
          lspLabel,
          lineText,
          fallbackImportSig: b.signature
        })
        if (extCard) {
          return { from: spanFrom, to: spanTo, langId, diagnostics, card: extCard }
        }
      }
    }

    const sigText = lsp?.codeBlock || b.signature
    const effectiveParams =
      b.parameters.length > 0
        ? b.parameters
        : lsp && lsp.parameters.length > 0
          ? lsp.parameters
          : parseParamsFromSignature(sigText, b.parsedDoc?.params)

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
        originLabel: `${basename(docPath) || t('editor.hover.currentFile')} · L${b.line}`,
        provenancePill:
          lsp?.codeBlock && lspLabel
            ? `LSP · ${lspLabel}`
            : `${basename(docPath) || t('editor.hover.file')} · L${b.line}`,
        originLocation: { path: docPath, line: b.line, col: b.col },
        isAsync: b.isAsync,
        isStatic: b.isStatic,
        visibility: b.visibility,
        exported: b.exported,
        referencesCount: b.references.length,
        signature: sigText,
        highlightedSignature: lsp?.codeBlock
          ? highlightCodeSnippet(sigText, langId)
          : highlightDeclarationSignature(sigText, langId, state, b.statementFrom, b.statementTo),
        parameters: effectiveParams,
        returnsDoc: b.parsedDoc?.returns ?? lsp?.returnsDoc ?? (b.returnType ? `\`${b.returnType}\`` : null),
        throwsDoc: b.throwsDoc ?? b.parsedDoc?.throws ?? lsp?.throwsDoc ?? null,
        docSummary: lsp?.prose || b.docComment,
        deprecated: b.deprecated,
        isImportRef: b.kind === 'import',
        canRename: true
      }
    }
  }

  // 2g. Document Link Card (URL / Markdown link / import path string)
  if (resolved.link) {
    const link = resolved.link
    if (/^https?:\/\//i.test(link.target.trim())) {
      const urlCard = buildUrlCardData(link.target.trim())
      if (urlCard) {
        return { from: link.from, to: link.to, langId, diagnostics, card: urlCard }
      }
    }
    if (link.kind === 'import' && !isRelativeModuleSpec(langId, link.target)) {
      const extCard = await resolveExternalOrLibraryCard({
        opts,
        langId,
        moduleName: link.target,
        symbolName: null,
        displayName: link.target,
        lspParsed: lsp,
        lspLabel,
        lineText,
        fallbackImportSig: `module ${link.target}`
      })
      if (extCard) {
        return { from: link.from, to: link.to, langId, diagnostics, card: extCard }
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
        originLabel: link.kind === 'import' ? t('editor.hover.moduleImport') : t('editor.hover.documentLink'),
        provenancePill: link.kind === 'import' ? t('editor.hover.moduleImport') : t('editor.hover.documentLink'),
        signature: link.target,
        highlightedSignature: highlightCodeSnippet(`"${link.target}"`, langId),
        parameters: [],
        returnsDoc: null,
        docSummary: t('editor.hover.openTargetHint'),
        deprecated: false,
        isLink: true,
        isImportRef: link.kind === 'import',
        linkTarget: link.target,
        canRename: false
      }
    }
  }

  // 2h. Unresolved Local Word that came from a multi-line import (`from claude_agent_sdk import (\n ClaudeSDKClient\n)`)!
  const importedFromMultiLine = importMap.get(resolved.word)
  if (importedFromMultiLine && !importedFromMultiLine.isRelative) {
    const extCard = await resolveExternalOrLibraryCard({
      opts,
      langId,
      moduleName: importedFromMultiLine.moduleName,
      symbolName: importedFromMultiLine.importedName ?? null,
      displayName: importedFromMultiLine.importedName || importedFromMultiLine.moduleName,
      lspParsed: lsp,
      lspLabel,
      lineText,
      fallbackImportSig: importedFromMultiLine.importedName
        ? `from ${importedFromMultiLine.moduleName} import ${importedFromMultiLine.importedName}`
        : `import ${importedFromMultiLine.moduleName}`
    })
    if (extCard) {
      return { from: spanFrom, to: spanTo, langId, diagnostics, card: extCard }
    }
  }

  // 2i. Exact-Match Cross-File Workspace Symbol Index
  const wsMatches = await lookupWorkspaceSymbolCached(opts, resolved.word, langId)
  if (wsMatches.length > 0) {
    const m = wsMatches[0]
    const parsedDoc = m.doc ? parseDocCommentText(m.doc) : null
    const sigText = lsp?.codeBlock || m.signature || `${m.kind} ${m.name}`
    const params = parseParamsFromSignature(sigText, parsedDoc?.params)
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
        provenancePill: t('editor.hover.workspaceProvenance', { file: basename(m.path) }),
        originLocation: { path: m.path, line: m.line, col: m.col },
        exported: m.exported,
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(sigText, langId),
        parameters:
          params.length > 0
            ? params
            : parsedDoc
              ? Object.entries(parsedDoc.params).map(([name, doc]) => ({ name, doc }))
              : [],
        returnsDoc: parsedDoc?.returns ?? lsp?.returnsDoc ?? null,
        throwsDoc: parsedDoc?.throws ?? lsp?.throwsDoc ?? null,
        docSummary: lsp?.prose || parsedDoc?.summary || m.doc || null,
        deprecated: parsedDoc?.deprecated ?? false,
        canRename: useLsp
      }
    }
  }

  // 2j. Structured LSP Hover Fallback (parsed kind, params, returns, prose)
  if (lsp && (lsp.codeBlock || lsp.prose)) {
    const builtinExtra = lookupBuiltinHover(langId, resolved.word, { lineText, inCondition })
    const sigText = lsp.codeBlock || builtinExtra?.signature || resolved.word
    return {
      from: spanFrom,
      to: spanTo,
      langId,
      diagnostics,
      card: {
        cardType: 'definition',
        kindChip: lsp.inferredChip || builtinExtra?.kindChip || 'symbol',
        symbolKind: lsp.inferredKind || builtinExtra?.symbolKind || 'function',
        name: resolved.word,
        originLabel: lspLabel ? `LSP · ${lspLabel}` : t('editor.hover.languageServer'),
        provenancePill: lspLabel ? `LSP · ${lspLabel}` : t('editor.hover.languageServer'),
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(sigText, langId),
        parameters: lsp.parameters.length > 0 ? lsp.parameters : builtinExtra?.parameters ?? [],
        returnsDoc: lsp.returnsDoc ?? builtinExtra?.returnsDoc ?? null,
        throwsDoc: lsp.throwsDoc ?? builtinExtra?.throwsDoc ?? null,
        docSummary: lsp.prose || builtinExtra?.docSummary || null,
        exampleCode: builtinExtra?.exampleCode,
        metadataLine: builtinExtra?.metadataLine,
        exports: builtinExtra?.exports,
        docsUrl: builtinExtra?.docsUrl,
        deprecated: lsp.deprecated || builtinExtra?.deprecated || false,
        canRename: true
      }
    }
  }

  // 2k. Deep Curated Built-in / Standard Library / Keyword / Cmdlet Catalog Lookup
  let builtin = lookupBuiltinHover(langId, resolved.word, {
    tokenCategory: resolved.tokenCategory,
    lineText,
    inCondition,
    qualifiedName: qualAccess?.resolvedQualified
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

// ── Sharp Architectural Symbol Icons (24×24 Bold Filled) & DOM Helpers ───────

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

function makeMsIcon(size: number, cls: string, d: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('stroke', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', cls ? `ms-ic ${cls}` : 'ms-ic')
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', d)
  svg.append(p)
  return svg
}

// Sharp, bold, definitive geometric 24×24 paths (Fluent / IDE symbol language)
const MS_PATHS = {
  fn: 'M6 4h12v2.4h-6.6l4.6 5.6-4.6 5.6H18V20H6v-2.2L11.8 12 6 6.2V4z',
  cls: 'M12 2.5L21 7.5v9L12 21.5 3 16.5v-9L12 2.5zm0 2.3L5.4 8.5 12 12.1l6.6-3.6L12 4.8zM5 10.6v4.7l6 3.3v-4.7l-6-3.3zm14 0l-6 3.3v4.7l6-3.3v-4.7z',
  pkg: 'M3 6.5L12 2l9 4.5v11L12 22l-9-4.5v-11zm9-2.2L6.2 7.2 12 10.1l5.8-2.9L12 4.3zM5 9.1v7.1l6 3v-7.1l-6-3zm14 0l-6 3v7.1l6-3V9.1z',
  type: 'M4 4h16v3h-6.5v13h-3V7H4V4z',
  constant: 'M4 4h16v16H4V4zm2.4 2.4v11.2h11.2V6.4H6.4zM8.5 9.2h7v2h-7v-2zm0 3.6h7v2h-7v-2z',
  variable: 'M4 5h16v14H4V5zm2.4 2.4v9.2h11.2V7.4H6.4zM9 10h6v4H9v-4z',
  enum: 'M4 5h4v4H4V5zm6 1h10v2H10V6zm-6 4h4v4H4v-4zm6 1h10v2H10v-2zm-6 4h4v4H4v-4zm6 1h10v2H10v-2z',
  keyword: 'M3 5h18v3H3V5zm0 5.5h12v3H3v-3zM3 16h16v3H3v-3z',
  prop: 'M4 4h7v7H4V4zm9 0h7v7h-7V4zM4 13h7v7H4v-7zm9 0h7v7h-7v-7z',
  terminal: 'M2.5 4h19v16h-19V4zm2.2 2.2v11.6h14.6V6.2H4.7zm2.1 2.2l4.1 3.6-4.1 3.6-1.4-1.6 2.3-2-2.3-2 1.4-1.6zm5.2 5.4h5.5v2H12v-2z',
  macro: 'M10.8 3h2.4v6.2l5.4-3.1 1.2 2.1L14.4 11.3l5.4 3.1-1.2 2.1-5.4-3.1V21h-2.4v-7.6l-5.4 3.1-1.2-2.1 5.4-3.1-5.4-3.1 1.2-2.1 5.4 3.1V3z',
  color: 'M12 2.5C12 2.5 5 10.2 5 14.8 5 18.8 8.1 21.5 12 21.5s7-2.7 7-6.7C19 10.2 12 2.5 12 2.5z',
  num: 'M8.5 3h2.3l-.9 5h4.2l.9-5h2.3l-.9 5H20v2.2h-4l-.8 4.6h4V17h-4.4l-.9 5h-2.3l.9-5H8.3l-.9 5H5.1l.9-5H2v-2.2h4.4l.8-4.6H3V8h4.6l.9-5zm1.1 7.2l-.8 4.6h4.2l.8-4.6H9.6z',
  link: 'M3 12a5 5 0 0 1 5-5h3.5v2.2H8a2.8 2.8 0 0 0 0 5.6h3.5V17H8a5 5 0 0 1-5-5zm5.5-1.1h7v2.2h-7v-2.2zM12.5 7H16a5 5 0 0 1 0 10h-3.5v-2.2H16a2.8 2.8 0 0 0 0-5.6h-3.5V7z',
  error: 'M12 2L22 12 12 22 2 12 12 2zm-1.2 5.2v6.2h2.4V7.2h-2.4zm0 7.8v2.4h2.4V15h-2.4z',
  warning: 'M12 3L22 20H2L12 3zm-1.2 6.5v5h2.4v-5h-2.4zm0 6.3v2.2h2.4v-2.2h-2.4z',
  info: 'M3 3h18v18H3V3zm8 4v2.2h2V7h-2zm0 4v6h2v-6h-2z',
  copy: 'M8 2h12v14H8V2zm2.2 2.2v9.6h7.6V4.2h-7.6zM4 6h2.2v12H16v2.2H4V6z',
  check: 'M9.2 18.2L3.5 12.5l1.6-1.6 4.1 4.1 9.7-9.7 1.6 1.6-11.3 11.3z',
  bolt: 'M13.2 2L4 13.5h6.5L9.5 22l10.5-12h-6.8L13.2 2z',
  pin: 'M15.5 3v2h-1.2v6.5l2.2 2.2V16h-3.4v5.5h-2.2V16H7.5v-2.3l2.2-2.2V5H8.5V3h7z',
  back: 'M15.5 18.5L9 12l6.5-6.5 1.6 1.6-4.9 4.9 4.9 4.9-1.6 1.6z',
  forward: 'M8.5 18.5l-1.6-1.6 4.9-4.9-4.9-4.9 1.6-1.6L15 12l-6.5 6.5z',
  openInNew: 'M4 4h7v2.2H6.2v11.6h11.6V13H20v7H4V4zm9.5 0H20v6.5h-2.2V7.8l-7.2 7.2-1.6-1.6 7.2-7.2h-2.7V4z',
  close: 'M6.4 19L5 17.6 10.6 12 5 6.4 6.4 5 12 10.6 17.6 5 19 6.4 13.4 12 19 17.6 17.6 19 12 13.4 6.4 19z'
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
    case 'module':
    case 'package':
    case 'crate':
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
    case 'argument':
    case 'flag':
    case 'flags':
    case 'option':
      return 'var'
    case 'property':
    case 'prop':
    case 'css-var':
    case 'config-key':
    case 'column':
    case 'cmdlet':
    case 'command':
    case 'subcommand':
    case 'executable':
    case 'import':
    case 'selector':
    case 'html-id':
    case 'heading':
      return 'prop'
    case 'decorator':
    case 'attribute':
    case 'macro':
    case 'label':
    case 'builtin':
    case 'operator':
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

function shortMemberKindTag(kind?: string): string {
  if (!kind) return 'sym'
  switch (kind.toLowerCase()) {
    case 'function':
    case 'fn':
      return 'fn'
    case 'method':
      return 'meth'
    case 'class':
      return 'cls'
    case 'struct':
      return 'struct'
    case 'interface':
      return 'iface'
    case 'trait':
      return 'trait'
    case 'namespace':
    case 'module':
    case 'package':
      return 'mod'
    case 'variable':
    case 'var':
      return 'var'
    case 'constant':
    case 'const':
      return 'const'
    case 'property':
    case 'prop':
      return 'prop'
    case 'parameter':
    case 'param':
      return 'param'
    case 'decorator':
    case 'attribute':
      return 'attr'
    case 'macro':
      return 'macro'
    case 'type':
      return 'type'
    case 'enum':
      return 'enum'
    default:
      return kind.slice(0, 5)
  }
}

/** Prominent, full-size 18px definitive kind icon rendered directly beside the declaration (zero pastel squircle box!). */
function makeSymbolKindGlyph(kind: string): SVGSVGElement {
  const group = symbolKindColorGroup(kind)
  let path = MS_PATHS.fn
  switch (kind) {
    case 'function':
    case 'method':
    case 'constructor':
    case 'arrow':
    case 'subcommand':
      path = MS_PATHS.fn
      break
    case 'class':
    case 'struct':
    case 'interface':
    case 'trait':
      path = MS_PATHS.cls
      break
    case 'namespace':
    case 'module':
    case 'package':
    case 'crate':
    case 'import':
      path = MS_PATHS.pkg
      break
    case 'type':
      path = MS_PATHS.type
      break
    case 'constant':
    case 'const':
      path = MS_PATHS.constant
      break
    case 'enum':
    case 'enum-member':
    case 'option':
      path = MS_PATHS.enum
      break
    case 'keyword':
      path = MS_PATHS.keyword
      break
    case 'variable':
    case 'let':
    case 'parameter':
    case 'param':
    case 'argument':
    case 'flag':
    case 'flags':
      path = MS_PATHS.variable
      break
    case 'property':
    case 'prop':
    case 'css-var':
    case 'config-key':
    case 'column':
      path = MS_PATHS.prop
      break
    case 'cmdlet':
    case 'command':
    case 'cli':
    case 'executable':
      path = MS_PATHS.terminal
      break
    case 'decorator':
    case 'attribute':
    case 'macro':
    case 'builtin':
    case 'operator':
      path = MS_PATHS.macro
      break
    case 'color':
      path = MS_PATHS.color
      break
    case 'number':
      path = MS_PATHS.num
      break
    case 'url':
      path = MS_PATHS.link
      break
    default:
      path = MS_PATHS.fn
  }
  return makeMsIcon(18, `ci-kind-glyph is-kind-${group}`, path)
}

function makeDiagSeverityIcon(severity: Diagnostic['severity']): SVGSVGElement {
  if (severity === 'error') return makeMsIcon(15, 'ci-diag-ic is-error', MS_PATHS.error)
  if (severity === 'warning') return makeMsIcon(15, 'ci-diag-ic is-warning', MS_PATHS.warning)
  return makeMsIcon(15, `ci-diag-ic is-${severity}`, MS_PATHS.info)
}

function copyText(text: string, opts: HoverCardsOptions): void {
  if (opts.bridge?.clipboard?.write) {
    opts.bridge.clipboard.write(text)
  } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
    void navigator.clipboard.writeText(text).catch(() => {})
  }
}

// ── Rich Lightweight Markdown Renderer (Paragraphs, Lists, Callouts, Tables, Code) ─

function appendInlineMarkdown(
  parent: HTMLElement,
  text: string,
  opts?: HoverCardsOptions,
  onEngage?: () => void
): void {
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
      const url = m[3]
      a.addEventListener('mousedown', (e) => {
        if (e.button === 0) onEngage?.()
        e.stopPropagation()
      })
      a.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        onEngage?.()
        if (opts?.openExternal) opts.openExternal(url)
        else window.open(url, '_blank', 'noopener,noreferrer')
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

function renderRichMarkdown(
  raw: string,
  defaultLang: string,
  opts: HoverCardsOptions,
  onEngage?: () => void
): HTMLElement {
  const wrap = dom('div', 'ci-doc-text')
  const lines = raw.replace(/\r\n/g, '\n').split('\n')

  let i = 0
  let paraBuf: string[] = []

  const flushParagraph = (): void => {
    if (paraBuf.length === 0) return
    const p = dom('p', 'ci-md-p')
    let acc = ''
    for (let k = 0; k < paraBuf.length; k++) {
      const ln = paraBuf[k]
      const hardBreak = / {2}$/.test(ln)
      const trimmed = ln.trim()
      if (!trimmed) continue
      if (acc) {
        if (hardBreak) {
          appendInlineMarkdown(p, acc, opts, onEngage)
          p.append(document.createElement('br'))
          acc = trimmed
        } else {
          acc += ` ${trimmed}`
        }
      } else {
        acc = trimmed
      }
      if (hardBreak && k < paraBuf.length - 1) {
        appendInlineMarkdown(p, acc, opts, onEngage)
        p.append(document.createElement('br'))
        acc = ''
      }
    }
    if (acc) appendInlineMarkdown(p, acc, opts, onEngage)
    if (p.childNodes.length > 0) wrap.append(p)
    paraBuf = []
  }

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed) {
      flushParagraph()
      i++
      continue
    }

    // Fenced code block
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
        wrap.append(renderHighlightedCodeBlock(highlightCodeSnippet(codeText, blockLang), 'ci-md-code'))
      }
      continue
    }

    // Markdown Table (`| col | col |` followed by `| --- | --- |`)
    if (
      trimmed.startsWith('|') &&
      i + 1 < lines.length &&
      /^\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1].trim())
    ) {
      flushParagraph()
      const parseRow = (r: string): string[] =>
        r.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      const headers = parseRow(trimmed)
      i += 2
      const table = dom('table', 'ci-md-table')
      const thead = dom('thead')
      const htr = dom('tr')
      for (const hCell of headers) {
        const th = dom('th')
        appendInlineMarkdown(th, hCell, opts, onEngage)
        htr.append(th)
      }
      thead.append(htr)
      table.append(thead)
      const tbody = dom('tbody')
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const tr = dom('tr')
        for (const cell of parseRow(lines[i].trim())) {
          const td = dom('td')
          appendInlineMarkdown(td, cell, opts, onEngage)
          tr.append(td)
        }
        tbody.append(tr)
        i++
      }
      table.append(tbody)
      wrap.append(table)
      continue
    }

    // Blockquote / Callout (`> ...`)
    if (trimmed.startsWith('>')) {
      flushParagraph()
      const bq = dom('blockquote', 'ci-md-quote')
      const qLines: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''))
        i++
      }
      appendInlineMarkdown(bq, qLines.join(' '), opts, onEngage)
      wrap.append(bq)
      continue
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph()
      wrap.append(dom('hr', 'ci-md-hr'))
      i++
      continue
    }

    const headMatch = /^#{1,6}\s+(.+)$/.exec(trimmed)
    if (headMatch) {
      flushParagraph()
      const h = dom('div', 'ci-md-h')
      appendInlineMarkdown(h, headMatch[1].trim(), opts, onEngage)
      wrap.append(h)
      i++
      continue
    }

    if (/^[-*•]\s+/.test(trimmed)) {
      flushParagraph()
      const ul = dom('ul', 'ci-md-list')
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^[-*•]\s+/, '')
        const li = dom('li', 'ci-md-li')
        appendInlineMarkdown(li, itemText, opts, onEngage)
        ul.append(li)
        i++
      }
      wrap.append(ul)
      continue
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      flushParagraph()
      const ol = dom('ol', 'ci-md-list is-ordered')
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^\d+\.\s+/, '')
        const li = dom('li', 'ci-md-li')
        appendInlineMarkdown(li, itemText, opts, onEngage)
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

// ── Lookup Card Registry & Mouse Side-Button (Back/Forward) Navigation ───────

export interface LookupNavController {
  element: HTMLElement
  isPinned: boolean
  isPointerOver: () => boolean
  isEngaged: () => boolean
  engage: () => void
  onBack: () => boolean
  onForward: () => boolean
}

const lookupNavStack: LookupNavController[] = []
let lookupNavListenersInstalled = false
let nativeMouseNavSubscribed = false
let lastMouseNavHandledAt = 0
let lastMouseNavDir: 'back' | 'forward' | null = null

function ensureNativeMouseNavBridge(opts?: HoverCardsOptions): void {
  if (nativeMouseNavSubscribed || !opts?.bridge?.onMouseNav) return
  nativeMouseNavSubscribed = true
  opts.bridge.onMouseNav((dir) => {
    if (lookupNavStack.length === 0) return
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (lastMouseNavDir === dir && now - lastMouseNavHandledAt < 180) return
    lastMouseNavDir = dir
    lastMouseNavHandledAt = now
    dispatchLookupCardNav(dir)
  })
}

function promoteLookupNavController(ctrl: LookupNavController): void {
  const idx = lookupNavStack.indexOf(ctrl)
  if (idx >= 0 && idx < lookupNavStack.length - 1) {
    lookupNavStack.splice(idx, 1)
    lookupNavStack.push(ctrl)
  }
}

function findTargetLookupController(eventTarget?: EventTarget | null): LookupNavController | null {
  if (lookupNavStack.length === 0) return null
  const node = typeof Node !== 'undefined' && eventTarget instanceof Node ? eventTarget : null

  // 1. Direct DOM hit on an active hover or pinned lookup card (newest first)
  if (node) {
    for (let i = lookupNavStack.length - 1; i >= 0; i--) {
      if (lookupNavStack[i].element.contains(node)) return lookupNavStack[i]
    }
  }

  // 2. Card currently under the mouse pointer
  for (let i = lookupNavStack.length - 1; i >= 0; i--) {
    if (lookupNavStack[i].isPointerOver()) return lookupNavStack[i]
  }

  // 3. Card containing keyboard focus
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null
  if (activeEl) {
    for (let i = lookupNavStack.length - 1; i >= 0; i--) {
      if (lookupNavStack[i].element.contains(activeEl)) return lookupNavStack[i]
    }
  }

  // 4. Engaged unpinned hover card, then topmost active lookup card
  for (let i = lookupNavStack.length - 1; i >= 0; i--) {
    if (lookupNavStack[i].isEngaged()) return lookupNavStack[i]
  }
  return lookupNavStack[lookupNavStack.length - 1] ?? null
}

/** Routes mouse Back/Forward (Mouse 4 / Mouse 5) or native `win:mouse-nav` to the active lookup card. */
export function dispatchLookupCardNav(
  direction: 'back' | 'forward',
  eventTarget?: EventTarget | null
): boolean {
  const ctrl = findTargetLookupController(eventTarget)
  if (!ctrl) return false
  ctrl.engage()
  const moved = direction === 'back' ? ctrl.onBack() : ctrl.onForward()
  return moved || true
}

function onWindowMouseNavDown(e: MouseEvent): void {
  if (e.button !== 3 && e.button !== 4) return
  if (lookupNavStack.length === 0) return
  const ctrl = findTargetLookupController(e.target)
  if (!ctrl) return
  e.preventDefault()
  e.stopPropagation()
  e.stopImmediatePropagation()
  const dir: 'back' | 'forward' = e.button === 3 ? 'back' : 'forward'
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  if (lastMouseNavDir === dir && now - lastMouseNavHandledAt < 180) return
  lastMouseNavDir = dir
  lastMouseNavHandledAt = now
  ctrl.engage()
  if (dir === 'back') ctrl.onBack()
  else ctrl.onForward()
}

function onWindowMouseNavUpOrAux(e: MouseEvent): void {
  if (e.button !== 3 && e.button !== 4) return
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  if (lookupNavStack.length === 0 && now - lastMouseNavHandledAt > 400) return
  e.preventDefault()
  e.stopPropagation()
  e.stopImmediatePropagation()
}

function onWindowLookupKeyNav(e: KeyboardEvent): void {
  if (lookupNavStack.length === 0) return
  let dir: 'back' | 'forward' | null = null
  if (e.key === 'BrowserBack' || (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowLeft')) {
    dir = 'back'
  } else if (
    e.key === 'BrowserForward' ||
    (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'ArrowRight')
  ) {
    dir = 'forward'
  }
  if (!dir) return
  const target = findTargetLookupController(e.target)
  if (!target) return
  // For Alt+Left/Right, require the pointer/focus/engagement on the lookup card so editor shortcuts aren't stolen
  if (
    e.altKey &&
    !target.isPointerOver() &&
    !target.isEngaged() &&
    !(document.activeElement && target.element.contains(document.activeElement))
  ) {
    return
  }
  e.preventDefault()
  e.stopPropagation()
  target.engage()
  if (dir === 'back') target.onBack()
  else target.onForward()
}

function syncLookupNavListeners(opts?: HoverCardsOptions): void {
  if (typeof window === 'undefined') return
  ensureNativeMouseNavBridge(opts)
  if (lookupNavStack.length > 0 && !lookupNavListenersInstalled) {
    lookupNavListenersInstalled = true
    window.addEventListener('pointerdown', onWindowMouseNavDown, true)
    window.addEventListener('mousedown', onWindowMouseNavDown, true)
    window.addEventListener('mouseup', onWindowMouseNavUpOrAux, true)
    window.addEventListener('auxclick', onWindowMouseNavUpOrAux, true)
    window.addEventListener('keydown', onWindowLookupKeyNav, true)
  } else if (lookupNavStack.length === 0 && lookupNavListenersInstalled) {
    lookupNavListenersInstalled = false
    window.removeEventListener('pointerdown', onWindowMouseNavDown, true)
    window.removeEventListener('mousedown', onWindowMouseNavDown, true)
    window.removeEventListener('mouseup', onWindowMouseNavUpOrAux, true)
    window.removeEventListener('auxclick', onWindowMouseNavUpOrAux, true)
    window.removeEventListener('keydown', onWindowLookupKeyNav, true)
  }
}

export function registerLookupNavController(
  ctrl: LookupNavController,
  opts?: HoverCardsOptions
): () => void {
  lookupNavStack.push(ctrl)
  syncLookupNavListeners(opts)
  return () => {
    const idx = lookupNavStack.indexOf(ctrl)
    if (idx >= 0) lookupNavStack.splice(idx, 1)
    syncLookupNavListeners(opts)
  }
}

// ── Pinned Persistent Floating Quick Doc Cards ───────────────────────────────

const pinnedCards = new Set<HTMLElement>()
const pinnedCleanups = new Map<HTMLElement, () => void>()

export function closePinnedHoverCards(): void {
  for (const el of [...pinnedCards]) {
    pinnedCleanups.get(el)?.()
    pinnedCleanups.delete(el)
    el.remove()
  }
  pinnedCards.clear()
}

export function closeHoverCards(view: EditorView): void {
  view.dispatch({ effects: [closeHoverTooltips, closeQuickDocEffect.of(null)] })
}

function makePinnedCardDraggable(card: HTMLElement, handle: HTMLElement): void {
  handle.classList.add('is-drag-handle')
  handle.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement | null)?.closest('button, a')) return
    e.preventDefault()
    handle.setPointerCapture(e.pointerId)
    const rect = card.getBoundingClientRect()
    const offsetX = e.clientX - rect.left
    const offsetY = e.clientY - rect.top
    const onMove = (ev: PointerEvent): void => {
      const nextLeft = Math.max(8, Math.min(window.innerWidth - Math.min(card.offsetWidth, 240) - 8, ev.clientX - offsetX))
      const nextTop = Math.max(8, Math.min(window.innerHeight - 64, ev.clientY - offsetY))
      card.style.left = `${Math.round(nextLeft)}px`
      card.style.top = `${Math.round(nextTop)}px`
    }
    const onUp = (): void => {
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onUp)
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onUp)
  })
}

// ── 3-Zone Acrylic × M3 Quick Documentation DOM Renderer ─────────────────────

interface CardRenderCtx {
  view: EditorView
  opts: HoverCardsOptions
  isPinned: boolean
  history: HoverCardBundle[]
  historyIndex: number
  container: HTMLElement
  onNavigateBundle: (next: HoverCardBundle) => void
  onBack: () => boolean
  onForward: () => boolean
  onPinToggle: () => void
  onEngage?: () => void
  onClosePinned?: () => void
}

function flashCopiedButton(btn: HTMLButtonElement, restoreLabel: string): void {
  const lbl = btn.querySelector('.ci-footer-lbl')
  const copied = t('common.copied')
  if (lbl) lbl.textContent = copied
  else btn.textContent = copied
  btn.classList.add('is-copied')
  setTimeout(() => {
    if (!btn.isConnected) return
    if (lbl) lbl.textContent = restoreLabel
    else btn.textContent = restoreLabel
    btn.classList.remove('is-copied')
  }, 1100)
}

function flashCopiedIconButton(btn: HTMLButtonElement): void {
  btn.replaceChildren(makeMsIcon(15, 'ci-ic-check', MS_PATHS.check))
  btn.classList.add('is-copied')
  setTimeout(() => {
    if (!btn.isConnected) return
    btn.replaceChildren(makeMsIcon(15, 'ci-ic-copy', MS_PATHS.copy))
    btn.classList.remove('is-copied')
  }, 1100)
}

function renderActionFooter(
  actions: Array<{
    label: string
    shortcut?: string
    iconPath?: string
    run: (btn: HTMLButtonElement) => void
  }>,
  hintText?: string
): HTMLElement | null {
  if (actions.length === 0 && !hintText) return null
  const footer = dom('div', 'ci-card-footer')
  const left = dom('div', 'ci-footer-actions')
  for (const act of actions) {
    const btn = dom('button', 'ci-footer-btn')
    btn.type = 'button'
    btn.title = act.shortcut ? `${act.label} (${act.shortcut})` : act.label
    if (act.iconPath) {
      btn.append(makeMsIcon(14, 'ci-footer-ic', act.iconPath))
    }
    btn.append(dom('span', 'ci-footer-lbl', act.label))
    if (act.shortcut) {
      btn.append(dom('span', 'ci-footer-key', act.shortcut))
    }
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      act.run(btn)
    })
    left.append(btn)
  }
  footer.append(left)
  if (hintText) {
    const hint = dom('span', 'ci-footer-hint', hintText)
    hint.title = hintText
    footer.append(hint)
  }
  return footer
}

function renderCardHeader(
  cfg: {
    symbolKind: string
    kindChip: string
    title: string
    containerName?: string
    provenanceText?: string
    provenancePath?: string
    originLocation?: { path: string; line: number; col: number }
    copySignatureText?: string
    bundleFrom: number
  },
  rctx: CardRenderCtx
): HTMLElement {
  const head = dom('div', 'ci-card-head')
  const left = dom('div', 'ci-head-left')

  // Prominent, full-size 18px definitive kind icon directly beside declaration (no pastel squircle!)
  left.append(makeSymbolKindGlyph(cfg.symbolKind))

  const titleCol = dom('div', 'ci-head-title-col')
  const titleLine = dom('div', 'ci-head-title-row')
  if (cfg.containerName) {
    const isCliContext =
      cfg.kindChip === 'param' ||
      cfg.kindChip === 'parameter' ||
      cfg.kindChip === 'argument' ||
      cfg.kindChip === 'flag' ||
      cfg.kindChip === 'option' ||
      cfg.kindChip === 'switch' ||
      cfg.title.startsWith('-') ||
      cfg.title.startsWith('/') ||
      cfg.containerName.includes(' ')
    const sep = isCliContext ? (cfg.title.startsWith('-') || cfg.title.startsWith('/') ? ' ' : ' · ') : '.'
    titleLine.append(dom('span', 'ci-container-crumb', `${cfg.containerName}${sep}`))
  }
  titleLine.append(dom('span', 'ci-card-title', cfg.title))
  if (cfg.kindChip) {
    titleLine.append(dom('span', 'ci-kind-tag', `(${cfg.kindChip})`))
  }
  titleCol.append(titleLine)

  const provLineParts: string[] = []
  if (cfg.provenanceText) provLineParts.push(cfg.provenanceText)
  if (cfg.provenancePath && !cfg.provenanceText?.includes(cfg.provenancePath)) {
    provLineParts.push(cfg.provenancePath)
  }
  const provDisplay = provLineParts.join(' · ')

  if (provDisplay) {
    const subRow = dom('div', 'ci-head-sub-row')
    if (cfg.originLocation) {
      const loc = cfg.originLocation
      const provBtn = dom('button', 'ci-provenance-link', provDisplay)
      provBtn.type = 'button'
      provBtn.title = t('editor.hover.openLocationTitle', { path: loc.path, line: String(loc.line) })
      provBtn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!rctx.isPinned) closeHoverCards(rctx.view)
        if (loc.path === rctx.opts.getPath()) {
          void goToDefinitionAt(rctx.view, cfg.bundleFrom, rctx.opts)
        } else {
          void rctx.opts.openFile?.(loc.path, { line: loc.line, col: loc.col, pin: false })
        }
      })
      subRow.append(provBtn)
    } else {
      subRow.append(dom('span', 'ci-provenance-text', provDisplay))
    }
    titleCol.append(subRow)
  }
  left.append(titleCol)
  head.append(left)

  // Right icon toolbar: Back / Forward drill-down, Copy Signature, Pin, Close (when pinned)
  const tools = dom('div', 'ci-head-tools')

  if (rctx.history.length > 1) {
    const backBtn = dom('button', 'ci-tool-btn')
    backBtn.type = 'button'
    backBtn.title = t('editor.hover.backTitle')
    backBtn.setAttribute('aria-label', t('common.back'))
    backBtn.disabled = rctx.historyIndex <= 0
    backBtn.append(makeMsIcon(16, '', MS_PATHS.back))
    backBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      rctx.onEngage?.()
      rctx.onBack()
    })
    const fwdBtn = dom('button', 'ci-tool-btn')
    fwdBtn.type = 'button'
    fwdBtn.title = t('editor.hover.forwardTitle')
    fwdBtn.setAttribute('aria-label', t('common.forward'))
    fwdBtn.disabled = rctx.historyIndex >= rctx.history.length - 1
    fwdBtn.append(makeMsIcon(16, '', MS_PATHS.forward))
    fwdBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      rctx.onEngage?.()
      rctx.onForward()
    })
    tools.append(backBtn, fwdBtn)
  }

  if (cfg.copySignatureText) {
    const sigToCopy = cfg.copySignatureText
    const copyBtn = dom('button', 'ci-tool-btn')
    copyBtn.type = 'button'
    copyBtn.title = t('editor.hover.copySignatureAria')
    copyBtn.setAttribute('aria-label', t('editor.hover.copySignatureAria'))
    copyBtn.append(makeMsIcon(15, 'ci-ic-copy', MS_PATHS.copy))
    copyBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      copyText(sigToCopy, rctx.opts)
      flashCopiedIconButton(copyBtn)
    })
    tools.append(copyBtn)
  }

  const pinBtn = dom('button', rctx.isPinned ? 'ci-tool-btn is-pinned' : 'ci-tool-btn')
  pinBtn.type = 'button'
  pinBtn.title = rctx.isPinned ? t('editor.hover.unpinCard') : t('editor.hover.pinCardTitle')
  pinBtn.setAttribute(
    'aria-label',
    rctx.isPinned ? t('editor.hover.unpinCard') : t('editor.hover.pinCardAria')
  )
  pinBtn.append(makeMsIcon(15, '', MS_PATHS.pin))
  pinBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    rctx.onPinToggle()
  })
  tools.append(pinBtn)

  if (rctx.isPinned && rctx.onClosePinned) {
    const closeBtn = dom('button', 'ci-tool-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('editor.hover.closeTitle')
    closeBtn.setAttribute('aria-label', t('editor.hover.closePinnedAria'))
    closeBtn.append(makeMsIcon(16, '', MS_PATHS.close))
    closeBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      rctx.onClosePinned?.()
    })
    tools.append(closeBtn)
  }

  head.append(tools)
  return head
}

function formatHoverDiagnosticSeverity(severity: Diagnostic['severity']): string {
  switch (severity) {
    case 'error':
      return t('editor.hover.severityError')
    case 'warning':
      return t('editor.hover.severityWarning')
    case 'info':
      return t('editor.hover.severityInfo')
    case 'hint':
      return t('editor.hover.severityHint')
  }
}

function renderDiagnosticsBanner(
  diagnostics: readonly DiagnosticCardItem[],
  rctx: CardRenderCtx
): HTMLElement | null {
  if (diagnostics.length === 0) return null
  const diagWrap = dom('div', 'ci-diag-list')
  for (const d of diagnostics) {
    const card = dom('div', `ci-diag-card is-${d.severity}`)

    const topRow = dom('div', 'ci-diag-head')
    topRow.append(
      makeDiagSeverityIcon(d.severity),
      dom('span', `ci-diag-sev is-${d.severity}`, formatHoverDiagnosticSeverity(d.severity)),
      dom('span', 'ci-diag-src', d.sourceLabel)
    )

    const copyBtn = dom('button', 'ci-diag-copy')
    copyBtn.type = 'button'
    copyBtn.title = t('editor.hover.copyDiagnostic')
    copyBtn.setAttribute('aria-label', t('editor.hover.copyDiagnostic'))
    copyBtn.append(makeMsIcon(14, 'ci-ic-copy', MS_PATHS.copy))
    copyBtn.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      copyText(d.message, rctx.opts)
      flashCopiedIconButton(copyBtn)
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
        btn.append(makeMsIcon(14, 'ci-ic-fix', MS_PATHS.bolt), dom('span', '', act.name))
        btn.addEventListener('click', (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          if (!rctx.isPinned) closeHoverCards(rctx.view)
          act.apply(rctx.view, d.from, d.to)
          rctx.view.focus()
        })
        fixRow.append(btn)
      }
      card.append(fixRow)
    }

    diagWrap.append(card)
  }
  return diagWrap
}

function renderUsageExampleBlock(code: string, langId: string, opts: HoverCardsOptions): HTMLElement {
  const exWrap = dom('div', 'ci-example-sec')
  const head = dom('div', 'ci-sec-head')
  head.append(dom('span', 'ci-sec-label', t('editor.hover.usage')))
  const cpBtn = dom('button', 'ci-mini-copy-btn')
  cpBtn.type = 'button'
  cpBtn.title = t('editor.hover.copySnippet')
  cpBtn.append(makeMsIcon(13, 'ci-ic-copy', MS_PATHS.copy), dom('span', '', t('common.copy')))
  cpBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    copyText(code, opts)
    const span = cpBtn.querySelector('span')
    if (span) span.textContent = t('common.copied')
    cpBtn.classList.add('is-copied')
    setTimeout(() => {
      if (!cpBtn.isConnected) return
      if (span) span.textContent = t('common.copy')
      cpBtn.classList.remove('is-copied')
    }, 1100)
  })
  head.append(cpBtn)
  exWrap.append(head, renderHighlightedCodeBlock(highlightCodeSnippet(code, langId), 'ci-md-code'))
  return exWrap
}

async function drillIntoExportItem(
  parentBundle: HoverCardBundle,
  parentCard: DefinitionCardData,
  ex: HoverCardExportItem,
  rctx: CardRenderCtx
): Promise<void> {
  const langId = parentBundle.langId
  const modName = parentCard.moduleName || parentCard.packageName || parentCard.name
  const sep = langId === 'rust' || langId === 'cpp' ? '::' : '.'
  const targetSegs = (ex.target || `${modName}${sep}${ex.name}`).split(sep).filter(Boolean)

  // 1. Try live external library inspector for real member docstrings/signatures on disk!
  const extSym = targetSegs.length > 2 ? targetSegs.slice(1).join(sep) : ex.name
  const extMod = targetSegs.length > 2 ? targetSegs[0] : modName
  const extDoc = await lookupExternalCached(rctx.opts, langId, extMod, extSym)
  // 2. Try curated builtin catalog (exact target, chain resolver, or module + member)
  const builtin =
    (ex.target ? lookupBuiltinHover(langId, ex.target) : null) ??
    resolveBuiltinMemberChain(langId, targetSegs) ??
    lookupBuiltinMember(langId, modName, ex.name)

  let nextCard: HoverCardData | null = null
  if (extDoc) {
    nextCard = externalDocToDefinitionCard(extDoc, langId, builtin)
  } else if (builtin) {
    nextCard = builtinToHoverCard(builtin, langId)
  } else {
    const sigText = ex.signature || `${modName}.${ex.name}`
    nextCard = {
      cardType: 'definition',
      kindChip: kindChipLabel(ex.kind || 'symbol', false),
      symbolKind: ex.kind || 'function',
      name: ex.name,
      containerName: modName,
      originLabel: ex.sourcePath
        ? `${basename(ex.sourcePath)}${ex.line ? ` · L${ex.line}` : ''}`
        : parentCard.provenancePill || modName,
      provenancePill: parentCard.provenancePill || modName,
      originLocation:
        ex.sourcePath && ex.line
          ? { path: ex.sourcePath, line: ex.line, col: 1 }
          : parentCard.originLocation,
      moduleName: modName,
      signature: sigText,
      highlightedSignature: highlightCodeSnippet(sigText, langId),
      parameters: parseParamsFromSignature(sigText),
      returnsDoc: null,
      docSummary:
        ex.summary || t('editor.hover.exportedMemberSummary', { name: ex.name, module: modName }),
      docsUrl: parentCard.docsUrl,
      deprecated: false,
      isExternal: true,
      isImportRef: true,
      canRename: false
    }
  }

  rctx.onNavigateBundle({
    from: parentBundle.from,
    to: parentBundle.to,
    langId,
    diagnostics: [],
    card: nextCard
  })
}

function wcagLevel(ratio: number): string {
  if (ratio >= 7) return 'AAA'
  if (ratio >= 4.5) return 'AA'
  if (ratio >= 3) return t('editor.hover.wcagAaLarge')
  return t('editor.hover.wcagFail')
}

function renderBundleIntoContainer(bundle: HoverCardBundle, rctx: CardRenderCtx): void {
  const root = rctx.container
  root.replaceChildren()

  const c = bundle.card
  const diagBanner = renderDiagnosticsBanner(bundle.diagnostics, rctx)

  // Diagnostics-only card
  if (!c) {
    if (diagBanner) {
      const scroll = dom('div', 'ci-card-scroll')
      scroll.append(diagBanner)
      root.append(scroll)
    }
    return
  }

  // ── 1. Color Literal Card ─────────────────────────────────────────────────
  if (c.cardType === 'color') {
    root.append(
      renderCardHeader(
        {
          symbolKind: 'color',
          kindChip: 'color',
          title: c.hex.toUpperCase(),
          provenanceText: c.raw,
          copySignatureText: c.hex,
          bundleFrom: bundle.from
        },
        rctx
      )
    )
    const scroll = dom('div', 'ci-card-scroll')
    if (diagBanner) scroll.append(diagBanner)

    const body = dom('div', 'ci-card-body')
    const swatchHero = dom('div', 'ci-color-hero')
    const swatchFill = dom('div', 'ci-color-hero-fill')
    swatchFill.style.background = c.cssColor
    const sampleTextColor = c.luminance > 0.35 ? '#18181f' : '#ffffff'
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
    addKv(t('editor.hover.luminance'), `${(c.luminance * 100).toFixed(1)}%`)
    addKv(
      t('editor.hover.contrast'),
      t('editor.hover.contrastSummary', {
        darkRatio: c.contrastDark.toFixed(1),
        darkLevel: wcagLevel(c.contrastDark),
        lightRatio: c.contrastLight.toFixed(1),
        lightLevel: wcagLevel(c.contrastLight)
      })
    )
    body.append(grid)
    scroll.append(body)
    root.append(scroll)

    const copyHexLabel = t('editor.hover.copyHexValue')
    const copyRgbLabel = t('editor.hover.copyRgb')
    const copyHslLabel = t('editor.hover.copyHsl')
    const footer = renderActionFooter([
      { label: copyHexLabel, run: (btn) => { copyText(c.hex, rctx.opts); flashCopiedButton(btn, copyHexLabel) } },
      { label: copyRgbLabel, run: (btn) => { copyText(c.rgb, rctx.opts); flashCopiedButton(btn, copyRgbLabel) } },
      { label: copyHslLabel, run: (btn) => { copyText(c.hsl, rctx.opts); flashCopiedButton(btn, copyHslLabel) } }
    ])
    if (footer) root.append(footer)
    return
  }

  // ── 2. Number / Timestamp Literal Card ────────────────────────────────────
  if (c.cardType === 'number') {
    root.append(
      renderCardHeader(
        {
          symbolKind: 'number',
          kindChip: c.kindLabel,
          title: c.raw,
          provenanceText: t('editor.hover.literal'),
          copySignatureText: c.copyPrimary.value,
          bundleFrom: bundle.from
        },
        rctx
      )
    )
    const scroll = dom('div', 'ci-card-scroll')
    if (diagBanner) scroll.append(diagBanner)
    const body = dom('div', 'ci-card-body')
    const grid = dom('div', 'ci-kv-grid')
    for (const r of c.rows) {
      grid.append(dom('span', 'ci-kv-key', r.label), dom('code', 'ci-kv-val', r.value))
    }
    body.append(grid)
    scroll.append(body)
    root.append(scroll)

    const acts: Array<{ label: string; run: (btn: HTMLButtonElement) => void }> = [
      { label: c.copyPrimary.label, run: (btn) => { copyText(c.copyPrimary.value, rctx.opts); flashCopiedButton(btn, c.copyPrimary.label) } }
    ]
    if (c.copySecondary) {
      const sec = c.copySecondary
      acts.push({ label: sec.label, run: (btn) => { copyText(sec.value, rctx.opts); flashCopiedButton(btn, sec.label) } })
    }
    const footer = renderActionFooter(acts)
    if (footer) root.append(footer)
    return
  }

  // ── 3. Regex Literal Card ─────────────────────────────────────────────────
  if (c.cardType === 'regex') {
    root.append(
      renderCardHeader(
        {
          symbolKind: 'regex',
          kindChip: 'regex',
          title: c.raw.length > 36 ? `${c.raw.slice(0, 33)}…` : c.raw,
          provenanceText: t('editor.hover.captureGroups', { count: c.captureGroupCount }),
          copySignatureText: c.raw,
          bundleFrom: bundle.from
        },
        rctx
      )
    )
    const scroll = dom('div', 'ci-card-scroll')
    if (diagBanner) scroll.append(diagBanner)

    const well = dom('div', 'ci-sig-well')
    well.append(
      renderHighlightedCodeBlock([
        { text: '/', cls: 'ci-syn-punct' },
        { text: c.pattern, cls: 'ci-syn-regexp' },
        { text: '/', cls: 'ci-syn-punct' },
        ...(c.flags ? [{ text: c.flags, cls: 'ci-syn-kw' }] : [])
      ])
    )
    scroll.append(well)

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
      body.append(
        dom('div', 'ci-meta-text', t('editor.hover.namedGroups', { groups: c.namedGroups.join(', ') }))
      )
    }
    if (body.childNodes.length > 0) scroll.append(body)
    root.append(scroll)

    const copyPatternLabel = t('editor.hover.copyPattern')
    const footer = renderActionFooter([
      { label: copyPatternLabel, run: (btn) => { copyText(c.raw, rctx.opts); flashCopiedButton(btn, copyPatternLabel) } }
    ])
    if (footer) root.append(footer)
    return
  }

  // ── 4. URL Literal Card ───────────────────────────────────────────────────
  if (c.cardType === 'url') {
    root.append(
      renderCardHeader(
        {
          symbolKind: 'url',
          kindChip: 'url',
          title: c.host,
          provenanceText: c.protocol.toUpperCase(),
          copySignatureText: c.url,
          bundleFrom: bundle.from
        },
        rctx
      )
    )
    const scroll = dom('div', 'ci-card-scroll')
    if (diagBanner) scroll.append(diagBanner)
    const well = dom('div', 'ci-sig-well')
    well.append(renderHighlightedCodeBlock([{ text: c.url, cls: 'ci-syn-str' }]))
    scroll.append(well)
    root.append(scroll)

    const copyUrlLabel = t('editor.hover.copyUrl')
    const footer = renderActionFooter([
      {
        // label: 'Open Link'
        label: t('editor.hover.openLink'),
        iconPath: MS_PATHS.openInNew,
        run: () => {
          rctx.onEngage?.()
          if (rctx.opts.openExternal) rctx.opts.openExternal(c.url)
          else window.open(c.url, '_blank', 'noopener,noreferrer')
        }
      },
      { label: copyUrlLabel, run: (btn) => { rctx.onEngage?.(); copyText(c.url, rctx.opts); flashCopiedButton(btn, copyUrlLabel) } }
    ])
    if (footer) root.append(footer)
    return
  }

  // ── 5. Variable / Constant Card ───────────────────────────────────────────
  if (c.cardType === 'variable') {
    root.append(
      renderCardHeader(
        {
          symbolKind: c.symbolKind ?? (c.mutable ? 'variable' : 'constant'),
          kindChip: c.kindChip,
          title: c.name,
          containerName: c.containerName,
          provenanceText: c.provenancePill || c.originLabel,
          originLocation: c.originLocation,
          copySignatureText: c.signature,
          bundleFrom: bundle.from
        },
        rctx
      )
    )

    const scroll = dom('div', 'ci-card-scroll')
    if (diagBanner) scroll.append(diagBanner)

    const well = dom('div', 'ci-sig-well')
    if (c.colorSwatch) {
      const swatch = dom('span', 'ci-well-swatch')
      swatch.style.background = c.colorSwatch
      swatch.title = c.colorSwatch
      well.append(swatch)
    }
    well.append(renderHighlightedCodeBlock(c.highlightedSignature))
    scroll.append(well)

    const metaStrip = dom('div', 'ci-meta-strip')
    const metaPieces: string[] = []
    if (c.metadataLine) {
      metaPieces.push(c.metadataLine)
    } else if (!c.isBuiltin) {
      if (c.kindChip === 'cell' || c.kindChip === 'header') {
        if (c.typeBadge) metaPieces.push(c.typeBadge)
        metaPieces.push(t('editor.hover.nonEmptyCount', { count: c.readsCount }))
      } else {
        if (c.typeBadge && !c.signature.includes(`: ${c.typeBadge}`)) {
          metaPieces.push(c.typeBadge)
        }
        const scopeOnly = c.scopeLabel.replace(/^(?:mutable|readonly)\s*·\s*/, '').replace(/\s*·\s*exported$/, '')
        if (scopeOnly) metaPieces.push(scopeOnly)
        metaPieces.push(
          t('editor.hover.readsWritesSummary', {
            reads: t('editor.hover.readsCount', { count: c.readsCount }),
            writes: t('editor.hover.writesCount', { count: c.writesCount })
          })
        )
      }
    } else if (c.typeBadge) {
      metaPieces.push(c.typeBadge)
    }
    if (metaPieces.length > 0) metaStrip.append(dom('span', 'ci-meta-text', metaPieces.join(' · ')))

    const mods: Array<{ text: string; warn?: boolean }> = []
    if (!c.mutable && !c.isBuiltin && c.kindChip !== 'const' && c.kindChip !== 'cell' && c.kindChip !== 'header') {
      mods.push({ text: t('editor.hover.modReadonly') })
    }
    if (c.visibility && c.visibility !== 'public') mods.push({ text: c.visibility })
    if (c.isStatic) mods.push({ text: 'static' })
    if (c.exported) mods.push({ text: t('editor.hover.modExported') })
    if (c.deprecated) mods.push({ text: t('editor.hover.modDeprecated'), warn: true })
    if (mods.length > 0) {
      const chips = dom('span', 'ci-chip-row')
      for (const mod of mods) {
        chips.append(dom('span', mod.warn ? 'ci-mod-chip is-warn' : 'ci-mod-chip', mod.text))
      }
      metaStrip.append(chips)
    }
    if (metaStrip.childNodes.length > 0) scroll.append(metaStrip)

    const body = dom('div', 'ci-card-body')
    if (valueAddsNewInfo(c.valuePreview, c.signature)) {
      const valRow = dom('div', 'ci-val-row')
      valRow.append(dom('span', 'ci-val-label', t('editor.hover.value')))
      if (c.colorSwatch) {
        const sw = dom('span', 'ci-val-swatch')
        sw.style.background = c.colorSwatch
        valRow.append(sw)
      }
      valRow.append(dom('code', 'ci-val-code', c.valuePreview!))
      body.append(valRow)
    }

    if (c.deprecated) {
      const depText =
        typeof c.deprecated === 'string'
          ? t('editor.hover.deprecatedWithReason', { reason: c.deprecated })
          : t('editor.hover.deprecated')
      const dep = dom('div', 'ci-deprecated-banner')
      dep.append(makeDiagSeverityIcon('warning'), dom('span', '', depText))
      body.append(dep)
    }

    if (c.docSummary) {
      body.append(renderRichMarkdown(c.docSummary, bundle.langId, rctx.opts, rctx.onEngage))
    }

    if (c.exampleCode) {
      body.append(renderUsageExampleBlock(c.exampleCode, bundle.langId, rctx.opts))
    }

    if (c.aliases && c.aliases.length > 0) {
      const al = dom('div', 'ci-alias-row')
      al.append(dom('span', 'ci-sec-label', t('editor.hover.aliases')))
      const chips = dom('span', 'ci-chip-row')
      for (const a of c.aliases) chips.append(dom('code', 'ci-hover-inline-code', a))
      al.append(chips)
      body.append(al)
    }

    if (body.childNodes.length > 0) scroll.append(body)
    root.append(scroll)

    // Restrained IDE Footer
    if (c.isBuiltin) {
      if (c.docsUrl) {
        const docsUrl = c.docsUrl
        const footer = renderActionFooter(
          [
            {
              label: t('editor.hover.docs'),
              iconPath: MS_PATHS.openInNew,
              run: () => {
                rctx.onEngage?.()
                if (rctx.opts.openExternal) rctx.opts.openExternal(docsUrl)
                else window.open(docsUrl, '_blank', 'noopener,noreferrer')
              }
            }
          ],
          rctx.isPinned ? 'Esc' : undefined
        )
        if (footer) root.append(footer)
      }
    } else if (c.kindChip === 'cell' || c.kindChip === 'header') {
      const valToCopy = c.valuePreview ?? c.name
      const copyValLabel = t('editor.hover.copyValue')
      const footer = renderActionFooter([
        { label: copyValLabel, run: (btn) => { copyText(valToCopy, rctx.opts); flashCopiedButton(btn, copyValLabel) } }
      ])
      if (footer) root.append(footer)
    } else {
      const actions: Array<{ label: string; shortcut?: string; run: () => void }> = [
        { label: t('editor.hover.definition'), shortcut: 'F12', run: () => { void goToDefinitionAt(rctx.view, bundle.from, rctx.opts) } },
        { label: t('editor.hover.peek'), shortcut: 'Alt+F12', run: () => { void openPeekAt(rctx.view, bundle.from, 'definition', rctx.opts) } },
        { label: t('editor.hover.references'), shortcut: 'Shift+F12', run: () => { void openPeekAt(rctx.view, bundle.from, 'references', rctx.opts) } }
      ]
      if (c.canRename !== false) {
        actions.push({ label: t('common.rename'), shortcut: 'F2', run: () => { openInlineRenameAt(rctx.view, bundle.from, rctx.opts) } })
      }
      const footer = renderActionFooter(actions)
      if (footer) root.append(footer)
    }
    return
  }

  // ── 6. Formal IDE Definition / External Library / Built-in / Command Card ─
  root.append(
    renderCardHeader(
      {
        symbolKind: String(c.symbolKind),
        kindChip: c.kindChip,
        title: c.name,
        containerName: c.containerName,
        provenanceText: c.provenancePill || c.originLabel,
        provenancePath: c.provenancePath,
        originLocation: c.originLocation,
        copySignatureText: c.signature,
        bundleFrom: bundle.from
      },
      rctx
    )
  )

  const scroll = dom('div', 'ci-card-scroll')
  if (diagBanner) scroll.append(diagBanner)

  // Formal Syntax-Highlighted Declaration Block right at top
  const well = dom('div', 'ci-sig-well')
  well.append(renderHighlightedCodeBlock(c.highlightedSignature))
  scroll.append(well)

  // Quiet Technical Metadata & Modifiers Row
  const mods: Array<{ text: string; warn?: boolean }> = []
  if (c.visibility && c.visibility !== 'public') mods.push({ text: c.visibility })
  if (c.isAsync) mods.push({ text: 'async' })
  if (c.isStatic) mods.push({ text: 'static' })
  if (c.exported) mods.push({ text: t('editor.hover.modExported') })
  if (c.deprecated) mods.push({ text: t('editor.hover.modDeprecated'), warn: true })

  const showLocalRefCount =
    typeof c.referencesCount === 'number' && !c.isBuiltin && !c.isExternal && !c.isImportRef && !c.isLink
  const metaParts: string[] = []
  if (c.metadataLine) metaParts.push(c.metadataLine)
  if (showLocalRefCount) {
    metaParts.push(t('editor.hover.refsInFile', { count: c.referencesCount! }))
  }
  if (mods.length > 0 || metaParts.length > 0) {
    const metaStrip = dom('div', 'ci-meta-strip')
    if (metaParts.length > 0) {
      metaStrip.append(dom('span', 'ci-meta-text', metaParts.join(' · ')))
    }
    if (mods.length > 0) {
      const chips = dom('span', 'ci-chip-row')
      for (const mod of mods) {
        chips.append(dom('span', mod.warn ? 'ci-mod-chip is-warn' : 'ci-mod-chip', mod.text))
      }
      metaStrip.append(chips)
    }
    scroll.append(metaStrip)
  }

  // Structured Documentation Sections (strictly sentence-case, 1px rules, zero tip boxes!)
  const body = dom('div', 'ci-card-body')

  if (c.deprecated) {
    const depText =
      typeof c.deprecated === 'string'
        ? t('editor.hover.deprecatedWithReason', { reason: c.deprecated })
        : t('editor.hover.deprecated')
    const dep = dom('div', 'ci-deprecated-banner')
    dep.append(makeDiagSeverityIcon('warning'), dom('span', '', depText))
    body.append(dep)
  }

  if (c.docSummary) {
    body.append(renderRichMarkdown(c.docSummary, bundle.langId, rctx.opts, rctx.onEngage))
  }

  // Structured Parameters Grid
  if (c.parameters.length > 0) {
    const paramSec = dom('div', 'ci-param-section')
    paramSec.append(dom('div', 'ci-sec-label', t('editor.hover.parameters')))
    const grid = dom('div', 'ci-param-grid')
    for (const p of c.parameters) {
      const sigCell = dom('div', 'ci-param-sig')
      sigCell.append(dom('span', 'ci-param-name', p.name))
      if (p.type) sigCell.append(dom('span', 'ci-param-type', `: ${p.type}`))
      if (p.defaultValue) sigCell.append(dom('span', 'ci-param-def', ` = ${p.defaultValue}`))

      const descCell = dom('div', 'ci-param-desc')
      if (p.doc) {
        appendInlineMarkdown(descCell, p.doc, rctx.opts, rctx.onEngage)
      } else {
        descCell.append(dom('span', 'ci-param-nodoc', '—'))
      }
      grid.append(sigCell, descCell)
    }
    paramSec.append(grid)
    body.append(paramSec)
  }

  // Formal Returns & Raises Specification Rows (zero pastel pills!)
  if (c.returnsDoc) {
    const isParamLike = c.kindChip === 'param' || c.kindChip === 'parameter' || c.symbolKind === 'parameter'
    const retRow = dom('div', 'ci-spec-row')
    retRow.append(dom('span', 'ci-spec-label', isParamLike ? t('editor.hover.type') : t('editor.hover.returns')))
    const retTxt = dom('span', 'ci-spec-txt')
    appendInlineMarkdown(retTxt, c.returnsDoc, rctx.opts, rctx.onEngage)
    retRow.append(retTxt)
    body.append(retRow)
  }

  if (c.throwsDoc) {
    const thrRow = dom('div', 'ci-spec-row')
    thrRow.append(dom('span', 'ci-spec-label is-throws', t('editor.hover.raises')))
    const thrTxt = dom('span', 'ci-spec-txt')
    appendInlineMarkdown(thrTxt, c.throwsDoc, rctx.opts, rctx.onEngage)
    thrRow.append(thrTxt)
    body.append(thrRow)
  }

  // Formal Compact Monospace Member Index (clickable drill-down with Back/Forward, zero pastel tiles!)
  if (c.exports && c.exports.length > 0) {
    const memSec = dom('div', 'ci-members-sec')
    memSec.append(dom('div', 'ci-sec-label', t('editor.hover.members')))
    const list = dom('div', 'ci-member-index')
    for (const ex of c.exports) {
      const row = dom('button', 'ci-member-row')
      row.type = 'button'
      row.title = ex.summary
        ? `${ex.name} — ${ex.summary}`
        : ex.signature
          ? `${ex.name}: ${ex.signature}`
          : t('editor.hover.inspectMember', { name: ex.name })

      row.append(
        dom('span', `ci-member-kind is-kind-${symbolKindColorGroup(ex.kind || 'function')}`, shortMemberKindTag(ex.kind)),
        dom('span', 'ci-member-name', ex.name)
      )
      const detail = ex.summary || ex.signature
      if (detail) {
        row.append(dom('span', 'ci-member-desc', detail))
      }
      row.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        rctx.onEngage?.()
        void drillIntoExportItem(bundle, c, ex, rctx)
      })
      list.append(row)
    }
    memSec.append(list)
    body.append(memSec)
  }

  if (c.exampleCode) {
    body.append(renderUsageExampleBlock(c.exampleCode, bundle.langId, rctx.opts))
  }

  if (c.aliases && c.aliases.length > 0) {
    const al = dom('div', 'ci-alias-row')
    al.append(dom('span', 'ci-sec-label', t('editor.hover.aliases')))
    const chips = dom('span', 'ci-chip-row')
    for (const a of c.aliases) chips.append(dom('code', 'ci-hover-inline-code', a))
    al.append(chips)
    body.append(al)
  }

  if (body.childNodes.length > 0) scroll.append(body)
  root.append(scroll)

  // Sticky Restrained IDE Action Footer (zero pastel teal pills!)
  const footerActions: Array<{
    label: string
    shortcut?: string
    iconPath?: string
    run: (btn: HTMLButtonElement) => void
  }> = []

  if (c.isLink) {
    const target = c.linkTarget ?? c.signature
    const copyPathLabel = t('editor.hover.copyPath')
    footerActions.push(
      {
        label: t('editor.hover.openTarget'),
        shortcut: 'F12',
        run: () => {
          void goToDefinitionAt(rctx.view, bundle.from, rctx.opts)
        }
      },
      {
        label: copyPathLabel,
        run: (btn) => {
          copyText(target, rctx.opts)
          flashCopiedButton(btn, copyPathLabel)
        }
      }
    )
  } else if (c.isExternal || c.isBuiltin) {
    if (c.originLocation) {
      const loc = c.originLocation
      footerActions.push({
        label: t('editor.hover.definition'),
        shortcut: 'F12',
        run: () => {
          if (!rctx.isPinned) closeHoverCards(rctx.view)
          void rctx.opts.openFile?.(loc.path, { line: loc.line, col: loc.col, pin: false })
        }
      })
    }
    if (c.docsUrl) {
      const docsUrl = c.docsUrl
      footerActions.push({
        label: t('editor.hover.docs'),
        iconPath: MS_PATHS.openInNew,
        run: () => {
          rctx.onEngage?.()
          if (rctx.opts.openExternal) rctx.opts.openExternal(docsUrl)
          else window.open(docsUrl, '_blank', 'noopener,noreferrer')
        }
      })
    }
    if (footerActions.length === 0) {
      const copySigLabel = t('editor.hover.copySignature')
      footerActions.push({
        label: copySigLabel,
        run: (btn) => {
          copyText(c.signature, rctx.opts)
          flashCopiedButton(btn, copySigLabel)
        }
      })
    }
  } else {
    footerActions.push(
      {
        label: t('editor.hover.definition'),
        shortcut: 'F12',
        run: () => {
          void goToDefinitionAt(rctx.view, bundle.from, rctx.opts)
        }
      },
      {
        label: t('editor.hover.peek'),
        shortcut: 'Alt+F12',
        run: () => {
          void openPeekAt(rctx.view, bundle.from, 'definition', rctx.opts)
        }
      },
      {
        label:
          typeof c.referencesCount === 'number' && c.referencesCount > 0
            ? t('editor.hover.referencesWithCount', { count: c.referencesCount })
            : t('editor.hover.references'),
        shortcut: 'Shift+F12',
        run: () => {
          void openPeekAt(rctx.view, bundle.from, 'references', rctx.opts)
        }
      }
    )
    if (c.canRename !== false) {
      footerActions.push({
        label: t('common.rename'),
        shortcut: 'F2',
        run: () => {
          openInlineRenameAt(rctx.view, bundle.from, rctx.opts)
        }
      })
    }
  }

  const footer = renderActionFooter(
    footerActions,
    rctx.isPinned ? t('editor.hover.escToClose') : c.provenancePath
  )
  if (footer) root.append(footer)
}

export interface HoverBundleDomHooks {
  onEngage?: () => void
  onBindNav?: (api: { onBack: () => boolean; onForward: () => boolean }) => void
}

export function renderHoverBundleDom(
  initialBundle: HoverCardBundle,
  view: EditorView,
  opts: HoverCardsOptions,
  pinnedInit?: {
    history?: HoverCardBundle[]
    historyIndex?: number
    onClosePinned?: () => void
  },
  hooks?: HoverBundleDomHooks
): HTMLElement {
  const isPinned = !!pinnedInit
  const container = dom('div', isPinned ? 'ci-hover-stack is-pinned-body' : 'ci-hover-stack')
  const history: HoverCardBundle[] = pinnedInit?.history
    ? [...pinnedInit.history]
    : [initialBundle]
  let historyIndex = pinnedInit?.historyIndex ?? 0

  const lockStableWidthOnNav = (): void => {
    if (isPinned) return
    const host = container.closest<HTMLElement>('.cm-tooltip-hover') ?? container
    const rect = host.getBoundingClientRect()
    if (rect.width >= 310) {
      const prevMin = Number.parseFloat(host.style.minWidth) || 0
      const target = Math.round(Math.min(560, Math.max(prevMin, rect.width)))
      host.style.minWidth = `${target}px`
    }
  }

  const renderCurrent = (): void => {
    const cur = history[historyIndex]
    if (!cur) return
    renderBundleIntoContainer(cur, rctx)
    const scrollEl = container.querySelector<HTMLElement>('.ci-card-scroll')
    if (scrollEl) scrollEl.scrollTop = 0
    if (isPinned) {
      const head = container.querySelector<HTMLElement>('.ci-card-head')
      const shell = container.closest<HTMLElement>('.ci-pinned-card')
      if (head && shell) makePinnedCardDraggable(shell, head)
    }
  }

  const doBack = (): boolean => {
    if (historyIndex <= 0) return false
    lockStableWidthOnNav()
    historyIndex--
    renderCurrent()
    return true
  }

  const doForward = (): boolean => {
    if (historyIndex >= history.length - 1) return false
    lockStableWidthOnNav()
    historyIndex++
    renderCurrent()
    return true
  }

  hooks?.onBindNav?.({ onBack: doBack, onForward: doForward })

  const rctx: CardRenderCtx = {
    view,
    opts,
    isPinned,
    history,
    get historyIndex() {
      return historyIndex
    },
    container,
    onEngage: hooks?.onEngage,
    onNavigateBundle: (next) => {
      hooks?.onEngage?.()
      lockStableWidthOnNav()
      history.splice(historyIndex + 1)
      history.push(next)
      historyIndex = history.length - 1
      renderCurrent()
    },
    onBack: doBack,
    onForward: doForward,
    onPinToggle: () => {
      if (isPinned) {
        pinnedInit?.onClosePinned?.()
        return
      }
      // Promote transient tooltip into a floating draggable/resizable Fluent Quick Doc window
      const rect = container.getBoundingClientRect()
      const shell = dom('div', 'ci-pinned-card')
      shell.setAttribute('role', 'dialog')
      shell.setAttribute('aria-label', t('editor.hover.pinnedAria'))
      shell.setAttribute('data-own-keys', '1')
      shell.tabIndex = -1

      const left = Math.max(12, Math.min(window.innerWidth - Math.max(rect.width, 360) - 12, rect.left || 80))
      const top = Math.max(48, Math.min(window.innerHeight - Math.max(rect.height, 260) - 12, rect.top || 80))
      shell.style.left = `${Math.round(left)}px`
      shell.style.top = `${Math.round(top)}px`
      if (rect.width >= 300) shell.style.width = `${Math.round(Math.min(560, rect.width))}px`

      let pinnedPointerOver = false
      let pinnedNav: { onBack: () => boolean; onForward: () => boolean } = {
        onBack: () => false,
        onForward: () => false
      }
      const navCtrl: LookupNavController = {
        element: shell,
        isPinned: true,
        isPointerOver: () => pinnedPointerOver,
        isEngaged: () => true,
        engage: () => promoteLookupNavController(navCtrl),
        onBack: () => pinnedNav.onBack(),
        onForward: () => pinnedNav.onForward()
      }
      const unregNav = registerLookupNavController(navCtrl, opts)
      const onEnter = (): void => { pinnedPointerOver = true }
      const onLeave = (): void => { pinnedPointerOver = false }
      const onFocusOrDown = (): void => { promoteLookupNavController(navCtrl) }
      shell.addEventListener('pointerenter', onEnter)
      shell.addEventListener('pointerleave', onLeave)
      shell.addEventListener('pointerdown', onFocusOrDown, true)
      shell.addEventListener('focusin', onFocusOrDown)

      const closePinned = (): void => {
        unregNav()
        shell.removeEventListener('pointerenter', onEnter)
        shell.removeEventListener('pointerleave', onLeave)
        shell.removeEventListener('pointerdown', onFocusOrDown, true)
        shell.removeEventListener('focusin', onFocusOrDown)
        pinnedCleanups.delete(shell)
        shell.remove()
        pinnedCards.delete(shell)
      }
      pinnedCleanups.set(shell, () => {
        unregNav()
        shell.removeEventListener('pointerenter', onEnter)
        shell.removeEventListener('pointerleave', onLeave)
        shell.removeEventListener('pointerdown', onFocusOrDown, true)
        shell.removeEventListener('focusin', onFocusOrDown)
      })
      shell.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          closePinned()
          view.focus()
        }
      })

      const inner = renderHoverBundleDom(
        history[historyIndex],
        view,
        opts,
        {
          history,
          historyIndex,
          onClosePinned: closePinned
        },
        {
          onBindNav: (navApi) => {
            pinnedNav = navApi
          }
        }
      )
      shell.append(inner)
      document.body.append(shell)
      pinnedCards.add(shell)

      const head = inner.querySelector<HTMLElement>('.ci-card-head')
      if (head) makePinnedCardDraggable(shell, head)

      closeHoverCards(view)
      shell.focus()
    },
    onClosePinned: pinnedInit?.onClosePinned
  }

  renderCurrent()
  return container
}

// ── Rock-Steady `showTooltip`-Backed Quick Documentation Extension ───────────

const QUICKDOC_HOVER_TIME_MS = 240
const QUICKDOC_LEAVE_GRACE_MS = 260
const QUICKDOC_TOOLTIP_MARGIN_PX = 14

function isNearRect(rect: DOMRect, x: number, y: number, margin: number): boolean {
  return (
    x >= rect.left - margin &&
    x <= rect.right + margin &&
    y >= rect.top - margin &&
    y <= rect.bottom + margin
  )
}

function isPointerOverRange(view: EditorView, from: number, to: number, x: number, y: number): boolean {
  const rect = view.scrollDOM.getBoundingClientRect()
  if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return false
  const pos = view.posAtCoords({ x, y }, false)
  if (pos === null) return false
  return pos >= from && pos <= Math.max(from, to)
}

/**
 * Interactive Quick Documentation hover extension built directly on CodeMirror's `showTooltip`.
 *
 * Unlike default `hoverTooltip` (which uses a 0ms `mouseleave` listener and dismisses
 * immediately on DOM reflows, external link window blurs, or selection ticks), this controller:
 * - Bridges pointer movement smoothly from the hovered token to the card (`260ms` grace timer)
 * - Locks steady (`engaged = true`) as soon as the user clicks anywhere inside the card
 *   (hyperlinks, member drill-downs, Back/Forward, Copy, text selection, or scrollbar)
 * - Supports Mouse 4 (Back) & Mouse 5 (Forward) side buttons plus `Alt+←`/`Alt+→`
 * - Dismisses cleanly on outside click, `Escape`, editor scroll, document edit, or F12/Peek/Rename
 */
export function intelligenceHoverExtension(opts: HoverCardsOptions): Extension {
  const setQuickDoc = StateEffect.define<Tooltip | null>()

  const quickDocField = StateField.define<Tooltip | null>({
    create: () => null,
    update(value, tr) {
      let next = value
      if (next && tr.docChanged) {
        next = null
      }
      for (const eff of tr.effects) {
        if (eff.is(setQuickDoc)) {
          next = eff.value
        } else if (eff.is(closeQuickDocEffect)) {
          next = null
        }
      }
      if (next && tr.docChanged) {
        const mapped = tr.changes.mapPos(next.pos, -1, MapMode.TrackDel)
        next = mapped === null ? null : { ...next, pos: mapped }
      }
      return next
    },
    provide: (f) => showTooltip.from(f)
  })

  const quickDocPlugin = ViewPlugin.fromClass(
    class {
      private hoverTimer = -1
      private leaveTimer = -1
      private pendingToken = 0
      private lastMove = { x: 0, y: 0, target: null as EventTarget | null, time: 0 }
      private activeRange: { from: number; to: number } | null = null
      private tooltipHost: HTMLElement | null = null
      private pointerInTooltip = false
      private engaged = false
      private unregNav: (() => void) | null = null
      private navApi: { onBack: () => boolean; onForward: () => boolean } = {
        onBack: () => false,
        onForward: () => false
      }

      private readonly view: EditorView

      constructor(view: EditorView) {
        this.view = view
        ensureNativeMouseNavBridge(opts)
        this.view.dom.addEventListener('mousemove', this.onEditorMouseMove)
        this.view.dom.addEventListener('mouseleave', this.onEditorMouseLeave)
        this.view.dom.addEventListener('mousedown', this.onEditorMouseDown)
        this.view.scrollDOM.addEventListener('scroll', this.onEditorScroll, { passive: true })
        if (typeof window !== 'undefined') {
          window.addEventListener('pointerdown', this.onWindowPointerDown, true)
          window.addEventListener('keydown', this.onWindowKeyDown, true)
        }
      }

      private hasActiveTooltip(): boolean {
        return this.view.state.field(quickDocField, false) !== null
      }

      private clearHoverTimer(): void {
        if (this.hoverTimer !== -1) {
          window.clearTimeout(this.hoverTimer)
          this.hoverTimer = -1
        }
      }

      private clearLeaveTimer(): void {
        if (this.leaveTimer !== -1) {
          window.clearTimeout(this.leaveTimer)
          this.leaveTimer = -1
        }
      }

      private engageTooltip = (): void => {
        if (!this.hasActiveTooltip()) return
        this.engaged = true
        this.clearLeaveTimer()
        this.tooltipHost?.classList.add('is-engaged')
      }

      private closeTooltipNow(): void {
        this.pendingToken++
        this.clearHoverTimer()
        this.clearLeaveTimer()
        this.engaged = false
        this.pointerInTooltip = false
        this.activeRange = null
        if (this.hasActiveTooltip()) {
          this.view.dispatch({ effects: setQuickDoc.of(null) })
        }
      }

      private scheduleLeaveClose(): void {
        if (this.engaged || this.pointerInTooltip || !this.hasActiveTooltip()) return
        if (this.leaveTimer !== -1) return
        this.leaveTimer = window.setTimeout(() => {
          this.leaveTimer = -1
          if (this.engaged || this.pointerInTooltip || !this.hasActiveTooltip()) return
          if (this.tooltipHost && isNearRect(this.tooltipHost.getBoundingClientRect(), this.lastMove.x, this.lastMove.y, QUICKDOC_TOOLTIP_MARGIN_PX)) {
            return
          }
          if (
            this.activeRange &&
            isPointerOverRange(this.view, this.activeRange.from, this.activeRange.to, this.lastMove.x, this.lastMove.y)
          ) {
            return
          }
          this.closeTooltipNow()
        }, QUICKDOC_LEAVE_GRACE_MS)
      }

      private readonly onEditorMouseMove = (e: MouseEvent): void => {
        this.lastMove = { x: e.clientX, y: e.clientY, target: e.target, time: Date.now() }

        // If the user clicked into the card to read / click links / drill down, keep it rock-steady!
        if (this.engaged && this.hasActiveTooltip()) {
          return
        }

        // Ignore hover triggers while dragging / selecting text
        if (e.buttons !== 0) {
          this.clearHoverTimer()
          return
        }

        if (this.hasActiveTooltip()) {
          const overTip =
            this.pointerInTooltip ||
            (this.tooltipHost !== null &&
              isNearRect(this.tooltipHost.getBoundingClientRect(), e.clientX, e.clientY, QUICKDOC_TOOLTIP_MARGIN_PX))
          const overRange =
            this.activeRange !== null &&
            isPointerOverRange(this.view, this.activeRange.from, this.activeRange.to, e.clientX, e.clientY)

          if (overTip || overRange) {
            this.clearLeaveTimer()
            return
          }
          this.scheduleLeaveClose()
        }

        if (this.hoverTimer === -1) {
          this.hoverTimer = window.setTimeout(this.checkHover, QUICKDOC_HOVER_TIME_MS)
        }
      }

      private readonly onEditorMouseLeave = (e: MouseEvent): void => {
        this.clearHoverTimer()
        if (!this.hasActiveTooltip() || this.engaged) return
        const rel = e.relatedTarget
        if (rel instanceof Node && this.tooltipHost?.contains(rel)) {
          this.pointerInTooltip = true
          this.clearLeaveTimer()
          return
        }
        this.scheduleLeaveClose()
      }

      private readonly onEditorMouseDown = (e: MouseEvent): void => {
        if (e.button === 3 || e.button === 4) return
        this.clearHoverTimer()
        if (this.hasActiveTooltip()) {
          const target = e.target
          if (!(target instanceof Node && this.tooltipHost?.contains(target))) {
            this.closeTooltipNow()
          }
        }
      }

      private readonly onEditorScroll = (): void => {
        this.clearHoverTimer()
        if (this.hasActiveTooltip()) {
          this.closeTooltipNow()
        }
      }

      private readonly onWindowPointerDown = (e: PointerEvent): void => {
        if (!this.hasActiveTooltip()) return
        // Mouse Back / Forward side buttons navigate card history instead of dismissing it!
        if (e.button === 3 || e.button === 4) return
        const target = e.target
        if (target instanceof Node && this.tooltipHost?.contains(target)) {
          this.engageTooltip()
          return
        }
        this.closeTooltipNow()
      }

      private readonly onWindowKeyDown = (e: KeyboardEvent): void => {
        if (!this.hasActiveTooltip()) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          this.closeTooltipNow()
          this.view.focus()
        }
      }

      private readonly checkHover = (): void => {
        this.hoverTimer = -1
        if (this.engaged && this.hasActiveTooltip()) return
        if (this.pointerInTooltip) return
        const elapsed = Date.now() - this.lastMove.time
        if (elapsed < QUICKDOC_HOVER_TIME_MS) {
          this.hoverTimer = window.setTimeout(this.checkHover, QUICKDOC_HOVER_TIME_MS - elapsed)
          return
        }
        void this.startHover()
      }

      private async startHover(): Promise<void> {
        if (opts.enableHoverCards && !opts.enableHoverCards()) return
        if (this.engaged && this.hasActiveTooltip()) return
        const { x, y } = this.lastMove
        const pos = this.view.posAtCoords({ x, y })
        if (pos === null) return
        const coords = this.view.coordsAtPos(pos)
        if (
          !coords ||
          y < coords.top - 2 ||
          y > coords.bottom + 2 ||
          x < coords.left - this.view.defaultCharacterWidth ||
          x > coords.right + this.view.defaultCharacterWidth
        ) {
          return
        }

        // If the same token's card is already open, keep it instead of flickering!
        if (
          this.hasActiveTooltip() &&
          this.activeRange &&
          pos >= this.activeRange.from &&
          pos <= Math.max(this.activeRange.from, this.activeRange.to)
        ) {
          this.clearLeaveTimer()
          return
        }

        const token = ++this.pendingToken
        const bundle = await buildHoverCardData(this.view.state, pos, opts)
        if (token !== this.pendingToken) return
        if ((this.view as unknown as { destroyed?: boolean }).destroyed) return
        if (this.engaged && this.hasActiveTooltip()) return
        if (!bundle) {
          if (this.hasActiveTooltip() && !this.pointerInTooltip) {
            this.closeTooltipNow()
          }
          return
        }

        this.activeRange = { from: bundle.from, to: Math.max(bundle.from, bundle.to) }
        this.engaged = false
        this.clearLeaveTimer()

        const tooltip: Tooltip = {
          pos: bundle.from,
          end: bundle.to > bundle.from ? bundle.to : undefined,
          above: true,
          create: (): TooltipView => {
            const host = dom('div', 'cm-tooltip-hover ci-quickdoc-host')
            const stack = renderHoverBundleDom(bundle, this.view, opts, undefined, {
              onEngage: this.engageTooltip,
              onBindNav: (navApi) => {
                this.navApi = navApi
              }
            })
            stack.classList.add('cm-tooltip-section')
            host.append(stack)

            const onTipEnter = (): void => {
              this.pointerInTooltip = true
              this.clearLeaveTimer()
            }
            const onTipLeave = (): void => {
              this.pointerInTooltip = false
              if (!this.engaged) {
                this.scheduleLeaveClose()
              }
            }
            const onTipPointerDown = (ev: PointerEvent): void => {
              if (ev.button === 3 || ev.button === 4) {
                ev.preventDefault()
                ev.stopPropagation()
                return
              }
              this.engageTooltip()
              ev.stopPropagation()
            }
            const onTipMouseDown = (ev: MouseEvent): void => {
              if (ev.button === 3 || ev.button === 4) {
                ev.preventDefault()
                ev.stopPropagation()
                return
              }
              this.engageTooltip()
              ev.stopPropagation()
            }

            host.addEventListener('pointerenter', onTipEnter)
            host.addEventListener('pointerleave', onTipLeave)
            host.addEventListener('pointerdown', onTipPointerDown)
            host.addEventListener('mousedown', onTipMouseDown)

            this.tooltipHost = host
            this.unregNav?.()
            const navCtrl: LookupNavController = {
              element: host,
              isPinned: false,
              isPointerOver: () => this.pointerInTooltip,
              isEngaged: () => this.engaged,
              engage: this.engageTooltip,
              onBack: () => this.navApi.onBack(),
              onForward: () => this.navApi.onForward()
            }
            this.unregNav = registerLookupNavController(navCtrl, opts)

            return {
              dom: host,
              destroy: () => {
                host.removeEventListener('pointerenter', onTipEnter)
                host.removeEventListener('pointerleave', onTipLeave)
                host.removeEventListener('pointerdown', onTipPointerDown)
                host.removeEventListener('mousedown', onTipMouseDown)
                if (this.tooltipHost === host) {
                  this.tooltipHost = null
                  this.pointerInTooltip = false
                  this.engaged = false
                  this.unregNav?.()
                  this.unregNav = null
                }
              }
            }
          }
        }

        this.view.dispatch({ effects: setQuickDoc.of(tooltip) })
      }

      update(update: ViewUpdate): void {
        if (update.docChanged) {
          this.pendingToken++
          this.clearHoverTimer()
          this.clearLeaveTimer()
          this.engaged = false
          this.activeRange = null
        }
      }

      destroy(): void {
        this.pendingToken++
        this.clearHoverTimer()
        this.clearLeaveTimer()
        this.unregNav?.()
        this.unregNav = null
        this.view.dom.removeEventListener('mousemove', this.onEditorMouseMove)
        this.view.dom.removeEventListener('mouseleave', this.onEditorMouseLeave)
        this.view.dom.removeEventListener('mousedown', this.onEditorMouseDown)
        this.view.scrollDOM.removeEventListener('scroll', this.onEditorScroll)
        if (typeof window !== 'undefined') {
          window.removeEventListener('pointerdown', this.onWindowPointerDown, true)
          window.removeEventListener('keydown', this.onWindowKeyDown, true)
        }
      }
    }
  )

  return [quickDocField, quickDocPlugin]
}
