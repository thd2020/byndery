// Acrylic × Material Design 3 Quick Documentation & Code Intelligence Hover Cards
// Inspired by JetBrains Quick Documentation, Xcode Quick Help, and Zed.
//
// 4-Tier Hover Resolution Pipeline (merges richest data without duplicates):
//   Tier 1: Live LSP Hover (parsed into structured signature, kind, params, returns, prose)
//   Tier 2: Live Backend External Library Inspector (`symbols_lookup_external` — real Python
//           stdlib & site-packages, Node node_modules/@types, Rust crates/std, Go stdlib)
//   Tier 3: Local Scope & Exact-Match Workspace Symbol / Import Graph (zero prefix hijacks!)
//   Tier 4: Deep Curated Built-in Library & Language Reference Catalog
//
// 3-Zone Sticky Card Anatomy:
//   - Sticky Header: Material Symbol kind badge, bold symbol title, provenance pill, Back/Forward
//     drill-down history, Copy Signature, and Pin-to-Floating-Window toggle
//   - Scrollable Body: Inline Diagnostics banner, syntax-highlighted signature well, Markdown
//     docs (lists/tables/callouts/code), structured Parameters grid, Returns/Raises callouts,
//     Notes, interactive clickable Exports/Members chips, and copyable Usage Example
//   - Sticky Action Footer: Contextual M3 tonal buttons (Go to Source / Def, Peek, References,
//     Rename, Docs ↗) with keyboard shortcut hints

import { forEachDiagnostic, type Action, type Diagnostic } from '@codemirror/lint'
import type { EditorState, Extension, Text } from '@codemirror/state'
import { EditorView, closeHoverTooltips, hoverTooltip, type Tooltip } from '@codemirror/view'
import type { ExternalSymbolDoc, WorkspaceSymbolMatch } from '../../../../shared/api.ts'
import { basename } from '../../../../shared/paths.ts'
import {
  lookupBuiltinHover,
  lookupBuiltinMember,
  type BuiltinHoverExport,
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
  notes?: string[]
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
  notes?: string[]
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

export interface QualifiedAccessInfo {
  rootIdent: string
  chain: string
  memberName: string
  resolvedModule?: string
  resolvedQualified: string
}

/**
 * Preserves dotted/scoped qualifier chains around `spanFrom..spanTo`:
 *   - `asyncio.run` -> `{ rootIdent: 'asyncio', memberName: 'run', resolvedModule: 'asyncio', resolvedQualified: 'asyncio.run' }`
 *   - `aio.gather` (with `import asyncio as aio`) -> `{ resolvedModule: 'asyncio', resolvedQualified: 'asyncio.gather' }`
 *   - `os.path.join` -> `{ resolvedModule: 'os.path', resolvedQualified: 'os.path.join' }`
 *   - `std::fs::read_to_string` -> `{ resolvedModule: 'std::fs', resolvedQualified: 'std::fs::read_to_string' }`
 */
function extractQualifiedAccessAt(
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
  const before = line.text.slice(0, relFrom)
  const chainRe = useColon
    ? /([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)::$/
    : /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.$/
  const m = chainRe.exec(before)
  if (!m) return null

  const prefixChain = m[1]
  const parts = prefixChain.split(sep)
  const rootIdent = parts[0]
  const imp = importMap.get(rootIdent)

  let resolvedModule: string | undefined
  let resolvedQualified = `${prefixChain}${sep}${memberName}`
  if (imp && !imp.isRelative) {
    const restPrefix = parts.slice(1)
    resolvedModule =
      restPrefix.length > 0 ? `${imp.moduleName}${sep}${restPrefix.join(sep)}` : imp.moduleName
    const shortMod = imp.moduleName.includes('/')
      ? imp.moduleName.split('/').pop()!
      : imp.moduleName.replace(/^node:/, '')
    const qualBase = restPrefix.length > 0 ? `${shortMod}${sep}${restPrefix.join(sep)}` : shortMod
    resolvedQualified = `${qualBase}${sep}${memberName}`
  } else if (
    rootIdent === 'std' ||
    rootIdent === 'tokio' ||
    rootIdent === 'serde' ||
    rootIdent === 'Promise' ||
    rootIdent === 'Intl' ||
    rootIdent === 'Object' ||
    rootIdent === 'Math' ||
    rootIdent === 'JSON' ||
    rootIdent === 'Array'
  ) {
    resolvedModule = prefixChain
  }

  return {
    rootIdent,
    chain: `${prefixChain}${sep}${memberName}`,
    memberName,
    resolvedModule,
    resolvedQualified
  }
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
      /^\(\s*(?:(?:local|imported)\s+)?(?:function|method|class|interface|struct|trait|enum|type|variable|constant|parameter|property|field|module|namespace|macro|alias|constructor|event|operator|getter|setter|loading)\s*\)\s*/i,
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
      notes: info.notes,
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
    notes: info.notes,
    exports: info.exports?.map((ex: BuiltinHoverExport) => ({
      name: ex.name,
      kind: ex.kind,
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
  const provenancePill = provenanceParts.join(' · ') || 'External Library'

  const rawDoc = ext.doc?.trim() || ext.summary?.trim() || ''
  const parsedExtDoc = rawDoc ? parseDocCommentText(rawDoc) : null

  const signature =
    lspParsed?.codeBlock ||
    ext.signature?.trim() ||
    builtinFallback?.signature ||
    `${ext.kind || 'module'} ${ext.qualifiedName || ext.name}`

  const rawParams =
    lspParsed && lspParsed.parameters.length > 0
      ? lspParsed.parameters
      : parseParamsFromSignature(signature, parsedExtDoc?.params)
  const fallbackParams =
    rawParams.length > 0
      ? rawParams
      : builtinFallback?.parameters?.map((p) => ({
          name: p.name,
          type: p.type,
          defaultValue: p.defaultValue,
          doc: p.doc
        })) ?? []

  // Merge doc summary cleanly without duplicate paragraphs
  const docSummary =
    parsedExtDoc?.summary ||
    rawDoc ||
    lspParsed?.prose ||
    builtinFallback?.docSummary ||
    null

  // Merge members from live disk inspection + curated builtin exports (deduplicated)
  const memberMap = new Map<string, HoverCardExportItem>()
  for (const m of ext.members ?? []) {
    if (!m.name) continue
    memberMap.set(m.name, {
      name: m.name,
      kind: m.kind,
      signature: m.signature ?? undefined,
      summary: m.summary ?? undefined,
      line: m.line ?? undefined,
      sourcePath: ext.sourcePath ?? undefined
    })
  }
  if (builtinFallback?.exports) {
    for (const ex of builtinFallback.exports) {
      const existing = memberMap.get(ex.name)
      if (!existing) {
        memberMap.set(ex.name, {
          name: ex.name,
          kind: ex.kind,
          summary: ex.summary,
          target: ex.target
        })
      } else {
        if (!existing.target && ex.target) existing.target = ex.target
        if (!existing.summary && ex.summary) existing.summary = ex.summary
      }
    }
  }

  const symbolKind = ext.kind || lspParsed?.inferredKind || builtinFallback?.symbolKind || 'namespace'
  const originLabel = ext.sourcePath
    ? `${basename(ext.sourcePath)}${ext.line ? ` · L${ext.line}` : ''}`
    : provenancePill

  return {
    cardType: 'definition',
    kindChip: kindChipLabel(symbolKind, false),
    symbolKind,
    name: ext.name,
    containerName:
      ext.qualifiedName && ext.qualifiedName !== ext.name && ext.qualifiedName.includes('.')
        ? ext.qualifiedName.slice(0, ext.qualifiedName.lastIndexOf('.'))
        : ext.packageName && ext.packageName !== ext.name
          ? ext.packageName
          : undefined,
    originLabel,
    provenancePill,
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
    parameters: fallbackParams,
    returnsDoc: parsedExtDoc?.returns ?? lspParsed?.returnsDoc ?? builtinFallback?.returnsDoc ?? null,
    throwsDoc: parsedExtDoc?.throws ?? lspParsed?.throwsDoc ?? builtinFallback?.throwsDoc ?? null,
    docSummary,
    exampleCode: builtinFallback?.exampleCode,
    notes: builtinFallback?.notes,
    exports: [...memberMap.values()].slice(0, 20),
    docsUrl: ext.docsUrl ?? builtinFallback?.docsUrl,
    deprecated: parsedExtDoc?.deprecated ?? lspParsed?.deprecated ?? builtinFallback?.deprecated ?? false,
    isExternal: true,
    isImportRef: true,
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
      originLabel: lspLabel ? `LSP · ${lspLabel}` : 'Language Server',
      provenancePill: lspLabel ? `LSP · ${lspLabel}` : 'Language Server',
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
      originLabel: symbolName ? `Imported from ${moduleName}` : 'External Package',
      provenancePill: 'External Import',
      moduleName,
      signature: cfg.fallbackImportSig,
      highlightedSignature: highlightCodeSnippet(cfg.fallbackImportSig, langId),
      parameters: [],
      returnsDoc: null,
      docSummary: symbolName
        ? `Imported symbol \`${symbolName}\` from external module \`${moduleName}\`.`
        : `External module \`${moduleName}\`.`,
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
        provenancePill: `Row ${c.row} · Col ${c.colLetter}`,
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
              provenancePill: `Workspace · ${basename(extMatch.path)}`,
              originLocation: { path: extMatch.path, line: extMatch.line, col: extMatch.col },
              exported: extMatch.exported,
              signature: sigText,
              highlightedSignature: highlightCodeSnippet(sigText, langId),
              parameters: params,
              returnsDoc: parsedExtDoc?.returns ?? lsp?.returnsDoc ?? null,
              throwsDoc: parsedExtDoc?.throws ?? lsp?.throwsDoc ?? null,
              docSummary: lsp?.prose || parsedExtDoc?.summary || extMatch.doc || `Imported from \`${directImportCtx.moduleName}\``,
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
            originLabel: resolvedPath ? basename(resolvedPath) : 'Relative Module',
            provenancePill: resolvedPath ? 'Workspace Module' : 'Module Import',
            originLocation: resolvedPath ? { path: resolvedPath, line: 1, col: 1 } : undefined,
            signature: `module "${directImportCtx.moduleName}"`,
            highlightedSignature: highlightCodeSnippet(`"${directImportCtx.moduleName}"`, langId),
            parameters: [],
            returnsDoc: null,
            docSummary: lsp?.prose || (resolvedPath ? `Resolves to \`${resolvedPath}\`.` : 'Ctrl+Click or press F12 to open target.'),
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

  // 2d. Qualified Member Access (`asyncio.run`, `os.path.join`, `std::fs::read_to_string`, `http.ListenAndServe`)!
  const qualAccess = extractQualifiedAccessAt(state, spanFrom, spanTo, langId, importMap)
  if (qualAccess && (!resolved.binding || resolved.binding.kind === 'import')) {
    if (qualAccess.resolvedModule) {
      const card = await resolveExternalOrLibraryCard({
        opts,
        langId,
        moduleName: qualAccess.resolvedModule,
        symbolName: qualAccess.memberName,
        qualifiedName: qualAccess.resolvedQualified,
        displayName: qualAccess.resolvedQualified,
        lspParsed: lsp,
        lspLabel,
        lineText
      })
      if (card) {
        return { from: spanFrom, to: spanTo, langId, diagnostics, card }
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
      scopeParts.push(`local · ${fnSuffix}`)
    } else {
      scopeParts.push('module')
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
        originLabel: `${basename(docPath) || 'current file'} · L${b.line}`,
        provenancePill: lsp?.codeBlock && lspLabel ? `LSP · ${lspLabel}` : `${basename(docPath) || 'File'} · L${b.line}`,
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
              provenancePill: `Workspace · ${basename(extMatch.path)}`,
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
                `Imported from \`${modSpec}\``,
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
        originLabel: `${basename(docPath) || 'current file'} · L${b.line}`,
        provenancePill: lsp?.codeBlock && lspLabel ? `LSP · ${lspLabel}` : `${basename(docPath) || 'File'} · L${b.line}`,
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
        originLabel: link.kind === 'import' ? 'Module Import' : 'Document Link',
        provenancePill: link.kind === 'import' ? 'Module Import' : 'Document Link',
        signature: link.target,
        highlightedSignature: highlightCodeSnippet(`"${link.target}"`, langId),
        parameters: [],
        returnsDoc: null,
        docSummary: 'Ctrl+Click or press F12 to open target.',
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
        provenancePill: `Workspace · ${basename(m.path)}`,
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
        originLabel: lspLabel ? `LSP · ${lspLabel}` : 'Language Server',
        provenancePill: lspLabel ? `LSP · ${lspLabel}` : 'Language Server',
        signature: sigText,
        highlightedSignature: highlightCodeSnippet(sigText, langId),
        parameters: lsp.parameters.length > 0 ? lsp.parameters : builtinExtra?.parameters ?? [],
        returnsDoc: lsp.returnsDoc ?? builtinExtra?.returnsDoc ?? null,
        throwsDoc: lsp.throwsDoc ?? builtinExtra?.throwsDoc ?? null,
        docSummary: lsp.prose || builtinExtra?.docSummary || null,
        exampleCode: builtinExtra?.exampleCode,
        notes: builtinExtra?.notes,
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

// ── Material Symbols Rounded (24×24 Filled) Icon Library & DOM Helpers ───────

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

const MS_PATHS = {
  fn: 'M7 19q-.425 0-.712-.288T6 18t.288-.712T7 17h5.6l-4.25-4.35q-.3-.3-.3-.7t.3-.7L12.6 7H7q-.425 0-.712-.288T6 6t.288-.712T7 5h10q.425 0 .713.288T18 6t-.288.713T17 7h-2.1l-4.5 4.95L15 17h2q.425 0 .713.288T18 18t-.288.713T17 19H7z',
  cls: 'M11 19.425v-6.85L5 9.1v6.85l6 3.475zm2 0l6-3.475V9.1l-6 3.475v6.85zm-1-8.575L17.925 7.4L12 4L6.075 7.4L12 10.85zm-8 6.275V8.875q0-.575.288-1.062t.787-.763l6-3.45q.45-.25.925-.25t.925.25l6 3.45q.5.275.788.763T20 8.875v8.25q0 .575-.288 1.063t-.787.762l-6 3.45q-.45.25-.925.25t-.925-.25l-6-3.45q-.5-.275-.787-.762T4 17.125z',
  pkg: 'M11 19.425v-6.85L5 9.1v6.85l6 3.475zm2 0l6-3.475V9.1l-6 3.475v6.85zM15.975 8.55l2.025-1.15L12 4L9.975 5.15l6 3.4zM12 10.85L13.95 9.7l-6-3.425L6.075 7.4L12 10.85zM4 17.125V8.875q0-.575.288-1.062t.787-.763l6-3.45q.45-.25.925-.25t.925.25l6 3.45q.5.275.788.763T20 8.875v8.25q0 .575-.288 1.063t-.787.762l-6 3.45q-.45.25-.925.25t-.925-.25l-6-3.45q-.5-.275-.787-.762T4 17.125z',
  type: 'M5 7q-.425 0-.712-.288T4 6t.288-.712T5 5h14q.425 0 .713.288T20 6t-.288.713T19 7h-6v12q0 .425-.288.713T12 20t-.712-.288T11 19V7H5z',
  constant: 'M5 20q-.825 0-1.412-.587T3 18V6q0-.825.588-1.412T5 4h14q.825 0 1.413.588T21 6v12q0 .825-.587 1.413T19 20H5zm3-5h8q.425 0 .713-.288T17 14t-.288-.712T16 13H8q-.425 0-.712.288T7 14t.288.713T8 15zm0-4h8q.425 0 .713-.288T17 10t-.288-.712T16 9H8q-.425 0-.712.288T7 10t.288.713T8 11z',
  variable: 'M12 20q-3.35 0-5.675-2.325T4 12t2.325-5.675T12 4t5.675 2.325T20 12t-2.325 5.675T12 20zm0-2q2.5 0 4.25-1.75T18 12t-1.75-4.25T12 6T7.75 7.75T6 12t1.75 4.25T12 18zm0-3q-1.25 0-2.125-.875T9 12t.875-2.125T12 9t2.125.875T15 12t-.875 2.125T12 15z',
  enum: 'M4 18q-.425 0-.712-.288T3 17t.288-.712T4 16h16q.425 0 .713.288T21 17t-.288.713T20 18H4zm0-5q-.425 0-.712-.288T3 12t.288-.712T4 11h16q.425 0 .713.288T21 12t-.288.713T20 13H4zm0-5q-.425 0-.712-.288T3 7t.288-.712T4 6h16q.425 0 .713.288T21 7t-.288.713T20 8H4z',
  keyword: 'M7 18q-2.5 0-4.25-1.75T1 12t1.75-4.25T7 6q1.925 0 3.475 1.1T12.65 10H21q.825 0 1.413.588T23 12v2q0 .825-.587 1.413T21 16h-1v1q0 .425-.288.713T19 18h-2q-.425 0-.712-.288T16 17v-1h-3.35q-.625 1.8-2.175 2.9T7 18zm0-4q.825 0 1.413-.587T9 12t-.587-1.412T7 10t-1.412.588T5 12t.588 1.413T7 14z',
  prop: 'M5 21q-.825 0-1.412-.587T3 19V5q0-.825.588-1.412T5 3h4.2q.325-.9 1.088-1.45T12 1t1.713.55T14.8 3H19q.825 0 1.413.588T21 5v14q0 .825-.587 1.413T19 21H5zm2-4h10v-2H7v2zm0-4h10v-2H7v2zm0-4h7V7H7v2z',
  terminal: 'M4 20q-.825 0-1.412-.587T2 18V6q0-.825.588-1.412T4 4h16q.825 0 1.413.588T22 6v12q0 .825-.587 1.413T20 20H4zm0-2h16V8H4v10zm3.5-1.3q-.275-.275-.275-.7t.275-.7l2.1-2.1-2.1-2.1q-.275-.275-.275-.7t.275-.7.7-.275.7.275l2.8 2.8q.3.3.3.7t-.3.7l-2.8 2.8q-.275.275-.7.275t-.7-.275zM13 17q-.425 0-.712-.288T12 16t.288-.712T13 15h4q.425 0 .713.288T18 16t-.288.713T17 17h-4z',
  macro: 'M12 21q-.425 0-.712-.288T11 20v-6.25l-5.4 3.125q-.375.2-.75.088t-.575-.488t-.087-.75t.487-.575L10.05 12L4.675 8.85q-.375-.2-.487-.575t.087-.75t.575-.488t.75.088L11 10.25V4q0-.425.288-.712T12 3t.713.288T13 4v6.25l5.4-3.125q.375-.2.75-.088t.575.488t.088.75t-.488.575L13.95 12l5.375 3.15q.375.2.488.575t-.088.75t-.575.488t-.75-.088L13 13.75V20q0 .425-.288.713T12 21z',
  color: 'M12 22q-3.425 0-5.712-2.35T4 13.8q0-2.5 1.988-5.437T12 2q4.025 3.425 6.013 6.363T20 13.8q0 3.5-2.287 5.85T12 22z',
  num: 'M6.8 20q-.425 0-.687-.325t-.213-.75L6.5 16H4q-.425 0-.712-.288T3 15t.288-.712T4 14h2.85l.7-4H5q-.425 0-.712-.288T4 9t.288-.712T5 8h2.9l.5-3.175q.075-.375.35-.6T9.375 4q.45 0 .713.313t.187.762L9.9 8h4l.5-3.175q.075-.375.35-.6T15.375 4q.45 0 .713.313t.187.762L15.9 8H19q.425 0 .713.288T20 9t-.288.713T19 10h-3.45l-.7 4H18q.425 0 .713.288T19 15t-.288.713T18 16h-3.5l-.5 3.175q-.075.375-.35.6t-.625.225q-.45 0-.712-.312t-.188-.763L12.5 16h-4l-.5 3.175q-.075.375-.35.6t-.65.225zm2.05-6h4l.7-4h-4l-.7 4z',
  link: 'M11 17H7q-2.075 0-3.537-1.463T2 12t1.463-3.537T7 7h4q.425 0 .713.288T12 8t-.288.713T11 9H7q-1.25 0-2.125.875T4 12t.875 2.125T7 15h4q.425 0 .713.288T12 16t-.288.713T11 17zm-2-4q-.425 0-.712-.288T8 12t.288-.712T9 11h6q.425 0 .713.288T16 12t-.288.713T15 13H9zm4 4q-.425 0-.712-.288T12 16t.288-.712T13 15h4q1.25 0 2.125-.875T20 12t-.875-2.125T17 9h-4q-.425 0-.712-.288T12 8t.288-.712T13 7h4q2.075 0 3.538 1.463T22 12t-1.463 3.538T17 17h-4z',
  error: 'M12 22q-2.075 0-3.9-.788t-3.175-2.137T2.788 15.9T2 12t.788-3.9t2.137-3.175T8.1 2.788T12 2t3.9.788t3.175 2.137T21.213 8.1T22 12t-.788 3.9t-2.137 3.175t-3.175 2.138T12 22zm0-5q.425 0 .713-.288T13 16t-.288-.712T12 15t-.712.288T11 16t.288.713T12 17zm0-4q.425 0 .713-.288T13 12V8q0-.425-.288-.712T12 7t-.712.288T11 8v4q0 .425.288.713T12 13z',
  warning: 'M2.725 21q-.275 0-.5-.137t-.35-.363t-.137-.488t.137-.512l9.25-16q.15-.25.388-.375T12 3t.488.125t.387.375l9.25 16q.15.25.138.513t-.138.487t-.35.363t-.5.137H2.725zM12 18q.425 0 .713-.288T13 17t-.288-.712T12 16t-.712.288T11 17t.288.713T12 18zm0-3q.425 0 .713-.288T13 14v-3q0-.425-.288-.712T12 10t-.712.288T11 11v3q0 .425.288.713T12 15z',
  info: 'M12 22q-2.075 0-3.9-.788t-3.175-2.137T2.788 15.9T2 12t.788-3.9t2.137-3.175T8.1 2.788T12 2t3.9.788t3.175 2.137T21.213 8.1T22 12t-.788 3.9t-2.137 3.175t-3.175 2.138T12 22zm0-5q.425 0 .713-.288T13 16v-4q0-.425-.288-.712T12 11t-.712.288T11 12v4q0 .425.288.713T12 17zm0-8q.425 0 .713-.288T13 8t-.288-.712T12 7t-.712.288T11 8t.288.713T12 9z',
  copy: 'M9 18q-.825 0-1.412-.587T7 16V4q0-.825.588-1.412T9 2h9q.825 0 1.413.588T20 4v12q0 .825-.587 1.413T18 18H9zm0-2h9V4H9v12zm-4 6q-.825 0-1.412-.587T3 20V7q0-.425.288-.712T4 6t.713.288T5 7v13h10q.425 0 .713.288T16 21t-.288.713T15 22H5z',
  check: 'M9.55 17.65q-.25 0-.475-.087t-.4-.263l-4.25-4.25q-.275-.275-.275-.7t.275-.7.7-.275.7.275l3.725 3.725 8.425-8.425q.275-.275.7-.275t.7.275.275.7-.275.7l-9.125 9.125q-.175.175-.4.263t-.475.087z',
  bolt: 'M11 21h-1l1-7H7.5q-.875 0-1.212-.75t.187-1.45l6.6-9.225q.2-.275.538-.25t.512.3l-1 7H16.5q.875 0 1.213.75t-.188 1.45l-6.525 9.175z',
  pin: 'M16 12V4h1q.425 0 .713-.288T18 3t-.288-.712T17 2H7q-.425 0-.712.288T6 3t.288.713T7 4h1v8l-1.7 1.7q-.15.15-.225.338T6 14.425V15q0 .425.288.713T7 16h4v5q0 .425.288.713T12 22t.713-.288T13 21v-5h4q.425 0 .713-.288T18 15v-.575q0-.2-.075-.387T17.7 13.7L16 12z',
  back: 'M14.7 17.3q-.275.275-.7.275t-.7-.275l-4.6-4.6q-.15-.15-.212-.325T8.425 12t.063-.375.212-.325l4.6-4.6q.275-.275.7-.275t.7.275.275.7-.275.7L10.825 12l3.875 3.9q.275.275.275.7t-.275.7z',
  forward: 'M9.3 17.3q-.275-.275-.275-.7t.275-.7l3.875-3.9L9.3 8.1q-.275-.275-.275-.7t.275-.7.7-.275.7.275l4.6 4.6q.15.15.213.325t.062.375-.062.375-.213.325l-4.6 4.6q-.275.275-.7.275t-.7-.275z',
  openInNew: 'M5 21q-.825 0-1.412-.587T3 19V5q0-.825.588-1.412T5 3h6q.425 0 .713.288T12 4t-.288.713T11 5H5v14h14v-6q0-.425.288-.712T20 12t.713.288T21 13v6q0 .825-.587 1.413T19 21H5zm4.7-5.3q-.275-.275-.275-.7t.275-.7L17.6 6H15q-.425 0-.712-.288T14 5t.288-.712T15 4h5q.425 0 .713.288T21 5v5q0 .425-.288.713T20 11t-.712-.288T19 10V7.4l-7.9 7.9q-.275.275-.7.275t-.7-.275z',
  close: 'M12 13.4l-4.9 4.9q-.275.275-.7.275t-.7-.275-.275-.7.275-.7l4.9-4.9-4.9-4.9q-.275-.275-.275-.7t.275-.7.7-.275.7.275l4.9 4.9 4.9-4.9q.275-.275.7-.275t.7.275.275.7-.275.7L13.4 12l4.9 4.9q.275.275.275.7t-.275.7-.7.275-.7-.275L12 13.4z'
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

function makeSymbolKindBadge(kind: string): HTMLElement {
  const group = symbolKindColorGroup(kind)
  const badge = dom('span', `ci-kind-badge is-kind-${group}`)
  let path = MS_PATHS.fn
  switch (kind) {
    case 'function':
    case 'method':
    case 'constructor':
    case 'arrow':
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
      path = MS_PATHS.enum
      break
    case 'keyword':
      path = MS_PATHS.keyword
      break
    case 'variable':
    case 'let':
    case 'parameter':
    case 'param':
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
      path = MS_PATHS.terminal
      break
    case 'decorator':
    case 'macro':
    case 'builtin':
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
  badge.append(makeMsIcon(15, `ci-kind-icon is-kind-${group}`, path))
  return badge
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
  opts?: HoverCardsOptions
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
      a.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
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
  opts: HoverCardsOptions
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
        appendInlineMarkdown(th, hCell, opts)
        htr.append(th)
      }
      thead.append(htr)
      table.append(thead)
      const tbody = dom('tbody')
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const tr = dom('tr')
        for (const cell of parseRow(lines[i].trim())) {
          const td = dom('td')
          appendInlineMarkdown(td, cell, opts)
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
      appendInlineMarkdown(bq, qLines.join(' '), opts)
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
      appendInlineMarkdown(h, headMatch[1].trim(), opts)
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
        appendInlineMarkdown(li, itemText, opts)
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

// ── Pinned Persistent Floating Quick Doc Cards ───────────────────────────────

const pinnedCards = new Set<HTMLElement>()

export function closePinnedHoverCards(): void {
  for (const el of [...pinnedCards]) {
    el.remove()
  }
  pinnedCards.clear()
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
  onBack: () => void
  onForward: () => void
  onPinToggle: () => void
  onClosePinned?: () => void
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
    primary?: boolean
    run: (btn: HTMLButtonElement) => void
  }>,
  hintText?: string
): HTMLElement | null {
  if (actions.length === 0) return null
  const footer = dom('div', 'ci-card-footer')
  const left = dom('div', 'ci-footer-actions')
  for (const act of actions) {
    const btn = dom('button', act.primary ? 'ci-footer-btn is-primary' : 'ci-footer-btn')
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
    footer.append(dom('span', 'ci-footer-hint', hintText))
  }
  return footer
}

function renderCardHeader(
  cfg: {
    symbolKind: string
    kindChip: string
    title: string
    containerName?: string
    provenancePill?: string
    originLocation?: { path: string; line: number; col: number }
    copySignatureText?: string
    bundleFrom: number
  },
  rctx: CardRenderCtx
): HTMLElement {
  const head = dom('div', 'ci-card-head')
  const left = dom('div', 'ci-head-left')

  left.append(makeSymbolKindBadge(cfg.symbolKind))

  const titleCol = dom('div', 'ci-head-title-col')
  const titleLine = dom('div', 'ci-head-title-row')
  if (cfg.containerName) {
    titleLine.append(dom('span', 'ci-container-crumb', `${cfg.containerName} ›`))
  }
  titleLine.append(dom('span', 'ci-card-title', cfg.title))
  titleCol.append(titleLine)

  const subRow = dom('div', 'ci-head-sub-row')
  subRow.append(dom('span', `ci-kind-pill is-kind-${symbolKindColorGroup(cfg.symbolKind)}`, cfg.kindChip))
  if (cfg.provenancePill) {
    if (cfg.originLocation) {
      const loc = cfg.originLocation
      const provBtn = dom('button', 'ci-provenance-pill is-clickable', cfg.provenancePill)
      provBtn.type = 'button'
      provBtn.title = `Open ${loc.path}:${loc.line}`
      provBtn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!rctx.isPinned) rctx.view.dispatch({ effects: closeHoverTooltips })
        if (loc.path === rctx.opts.getPath()) {
          void goToDefinitionAt(rctx.view, cfg.bundleFrom, rctx.opts)
        } else {
          void rctx.opts.openFile?.(loc.path, { line: loc.line, col: loc.col, pin: false })
        }
      })
      subRow.append(provBtn)
    } else {
      subRow.append(dom('span', 'ci-provenance-pill', cfg.provenancePill))
    }
  }
  titleCol.append(subRow)
  left.append(titleCol)
  head.append(left)

  // Right icon toolbar: Back / Forward drill-down, Copy Signature, Pin, Close (when pinned)
  const tools = dom('div', 'ci-head-tools')

  if (rctx.history.length > 1) {
    const backBtn = dom('button', 'ci-tool-btn')
    backBtn.type = 'button'
    backBtn.title = 'Back'
    backBtn.disabled = rctx.historyIndex <= 0
    backBtn.append(makeMsIcon(16, '', MS_PATHS.back))
    backBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      rctx.onBack()
    })
    const fwdBtn = dom('button', 'ci-tool-btn')
    fwdBtn.type = 'button'
    fwdBtn.title = 'Forward'
    fwdBtn.disabled = rctx.historyIndex >= rctx.history.length - 1
    fwdBtn.append(makeMsIcon(16, '', MS_PATHS.forward))
    fwdBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      rctx.onForward()
    })
    tools.append(backBtn, fwdBtn)
  }

  if (cfg.copySignatureText) {
    const sigToCopy = cfg.copySignatureText
    const copyBtn = dom('button', 'ci-tool-btn')
    copyBtn.type = 'button'
    copyBtn.title = 'Copy signature'
    copyBtn.setAttribute('aria-label', 'Copy signature')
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
  pinBtn.title = rctx.isPinned ? 'Unpin card' : 'Pin card open (draggable)'
  pinBtn.setAttribute('aria-label', rctx.isPinned ? 'Unpin card' : 'Pin card open')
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
    closeBtn.title = 'Close (Esc)'
    closeBtn.setAttribute('aria-label', 'Close pinned card')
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
      dom('span', `ci-diag-sev is-${d.severity}`, d.severity),
      dom('span', 'ci-diag-src', d.sourceLabel)
    )

    const copyBtn = dom('button', 'ci-diag-copy')
    copyBtn.type = 'button'
    copyBtn.title = 'Copy diagnostic message'
    copyBtn.setAttribute('aria-label', 'Copy diagnostic message')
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
          if (!rctx.isPinned) rctx.view.dispatch({ effects: closeHoverTooltips })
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
  head.append(dom('span', 'ci-sec-label', 'Example'))
  const cpBtn = dom('button', 'ci-mini-copy-btn')
  cpBtn.type = 'button'
  cpBtn.title = 'Copy example'
  cpBtn.append(makeMsIcon(13, 'ci-ic-copy', MS_PATHS.copy), dom('span', '', 'Copy'))
  cpBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    copyText(code, opts)
    const span = cpBtn.querySelector('span')
    if (span) span.textContent = 'Copied'
    cpBtn.classList.add('is-copied')
    setTimeout(() => {
      if (!cpBtn.isConnected) return
      if (span) span.textContent = 'Copy'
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

  // 1. Try live external library inspector for real member docstrings/signatures on disk!
  const extDoc = await lookupExternalCached(rctx.opts, langId, modName, ex.name)
  // 2. Try curated builtin catalog (exact target key first, then module + member)
  const builtin =
    (ex.target ? lookupBuiltinHover(langId, ex.target) : null) ??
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
      docSummary: ex.summary || `Exported member \`${ex.name}\` of \`${modName}\`.`,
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
  if (ratio >= 3) return 'AA Large'
  return 'Fail'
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
          provenancePill: c.raw,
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
    addKv('Luminance', `${(c.luminance * 100).toFixed(1)}%`)
    addKv(
      'Contrast',
      `Dark ${c.contrastDark.toFixed(1)}:1 (${wcagLevel(c.contrastDark)}) · Light ${c.contrastLight.toFixed(1)}:1 (${wcagLevel(c.contrastLight)})`
    )
    body.append(grid)
    scroll.append(body)
    root.append(scroll)

    const footer = renderActionFooter([
      { label: 'Copy HEX', run: (btn) => { copyText(c.hex, rctx.opts); flashCopiedButton(btn, 'Copy HEX') } },
      { label: 'Copy RGB', run: (btn) => { copyText(c.rgb, rctx.opts); flashCopiedButton(btn, 'Copy RGB') } },
      { label: 'Copy HSL', run: (btn) => { copyText(c.hsl, rctx.opts); flashCopiedButton(btn, 'Copy HSL') } }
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
          provenancePill: 'Literal',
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
          provenancePill: `${c.captureGroupCount} capture group${c.captureGroupCount === 1 ? '' : 's'}`,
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
      body.append(dom('div', 'ci-meta-text', `Named groups: ${c.namedGroups.join(', ')}`))
    }
    if (body.childNodes.length > 0) scroll.append(body)
    root.append(scroll)

    const footer = renderActionFooter([
      { label: 'Copy Pattern', run: (btn) => { copyText(c.raw, rctx.opts); flashCopiedButton(btn, 'Copy Pattern') } }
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
          provenancePill: c.protocol.toUpperCase(),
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

    const footer = renderActionFooter([
      {
        label: 'Open Link',
        iconPath: MS_PATHS.openInNew,
        primary: true,
        run: () => {
          if (!rctx.isPinned) rctx.view.dispatch({ effects: closeHoverTooltips })
          if (rctx.opts.openExternal) rctx.opts.openExternal(c.url)
          else window.open(c.url, '_blank', 'noopener,noreferrer')
        }
      },
      { label: 'Copy URL', run: (btn) => { copyText(c.url, rctx.opts); flashCopiedButton(btn, 'Copy URL') } }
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
          provenancePill: c.provenancePill || c.originLabel,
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
    if (!c.isBuiltin) {
      if (c.kindChip === 'cell' || c.kindChip === 'header') {
        if (c.typeBadge) metaPieces.push(c.typeBadge)
        metaPieces.push(`${c.readsCount} non-empty`)
      } else {
        if (c.typeBadge && !c.signature.includes(`: ${c.typeBadge}`)) {
          metaPieces.push(c.typeBadge)
        }
        const scopeOnly = c.scopeLabel.replace(/^(?:mutable|readonly)\s*·\s*/, '').replace(/\s*·\s*exported$/, '')
        if (scopeOnly) metaPieces.push(scopeOnly)
        metaPieces.push(
          `in file: ${c.readsCount} read${c.readsCount === 1 ? '' : 's'}, ${c.writesCount} write${c.writesCount === 1 ? '' : 's'}`
        )
      }
    } else if (c.typeBadge) {
      metaPieces.push(c.typeBadge)
    }
    if (metaPieces.length > 0) metaStrip.append(dom('span', 'ci-meta-text', metaPieces.join(' · ')))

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
    if (metaStrip.childNodes.length > 0) scroll.append(metaStrip)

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
      dep.append(makeDiagSeverityIcon('warning'), dom('span', '', `Deprecated${depReason}`))
      body.append(dep)
    }

    if (c.docSummary) {
      body.append(renderRichMarkdown(c.docSummary, bundle.langId, rctx.opts))
    }

    if (c.notes && c.notes.length > 0) {
      const noteBox = dom('div', 'ci-notes-box')
      for (const n of c.notes) {
        const row = dom('div', 'ci-note-item')
        row.append(makeDiagSeverityIcon('info'))
        const txt = dom('span', 'ci-note-txt')
        appendInlineMarkdown(txt, n, rctx.opts)
        row.append(txt)
        noteBox.append(row)
      }
      body.append(noteBox)
    }

    if (c.exampleCode) {
      body.append(renderUsageExampleBlock(c.exampleCode, bundle.langId, rctx.opts))
    }

    if (c.aliases && c.aliases.length > 0) {
      const al = dom('div', 'ci-alias-row')
      al.append(dom('span', 'ci-sec-label', 'Aliases'))
      const chips = dom('span', 'ci-chip-row')
      for (const a of c.aliases) chips.append(dom('code', 'ci-hover-inline-code', a))
      al.append(chips)
      body.append(al)
    }

    if (body.childNodes.length > 0) scroll.append(body)
    root.append(scroll)

    // Contextual Footer
    if (c.isBuiltin) {
      if (c.docsUrl) {
        const docsUrl = c.docsUrl
        const footer = renderActionFooter(
          [
            {
              label: 'Docs',
              iconPath: MS_PATHS.openInNew,
              run: () => {
                if (rctx.opts.openExternal) rctx.opts.openExternal(docsUrl)
                else window.open(docsUrl, '_blank', 'noopener,noreferrer')
              }
            }
          ],
          'Esc'
        )
        if (footer) root.append(footer)
      }
    } else if (c.kindChip === 'cell' || c.kindChip === 'header') {
      const valToCopy = c.valuePreview ?? c.name
      const footer = renderActionFooter([
        { label: 'Copy Value', run: (btn) => { copyText(valToCopy, rctx.opts); flashCopiedButton(btn, 'Copy Value') } }
      ])
      if (footer) root.append(footer)
    } else {
      const actions: Array<{ label: string; shortcut?: string; run: () => void }> = [
        { label: 'Go to Def', shortcut: 'F12', run: () => { void goToDefinitionAt(rctx.view, bundle.from, rctx.opts) } },
        { label: 'Peek', shortcut: 'Alt+F12', run: () => { void openPeekAt(rctx.view, bundle.from, 'definition', rctx.opts) } },
        { label: 'References', shortcut: 'Shift+F12', run: () => { void openPeekAt(rctx.view, bundle.from, 'references', rctx.opts) } }
      ]
      if (c.canRename !== false) {
        actions.push({ label: 'Rename', shortcut: 'F2', run: () => { openInlineRenameAt(rctx.view, bundle.from, rctx.opts) } })
      }
      const footer = renderActionFooter(actions)
      if (footer) root.append(footer)
    }
    return
  }

  // ── 6. Definition / External Library / Built-in / Keyword / Link Card ─────
  root.append(
    renderCardHeader(
      {
        symbolKind: String(c.symbolKind),
        kindChip: c.kindChip,
        title: c.name,
        containerName: c.containerName,
        provenancePill: c.provenancePill || c.originLabel,
        originLocation: c.originLocation,
        copySignatureText: c.signature,
        bundleFrom: bundle.from
      },
      rctx
    )
  )

  const scroll = dom('div', 'ci-card-scroll')
  if (diagBanner) scroll.append(diagBanner)

  // Recessed Syntax-Highlighted Signature Band
  const well = dom('div', 'ci-sig-well')
  well.append(renderHighlightedCodeBlock(c.highlightedSignature))
  scroll.append(well)

  // Modifiers & local usage strip (suppresses misleading `0 refs` on external/import cards!)
  const mods: string[] = []
  if (c.visibility && c.visibility !== 'public') mods.push(c.visibility)
  if (c.isAsync) mods.push('async')
  if (c.isStatic) mods.push('static')
  if (c.exported) mods.push('exported')
  if (c.deprecated) mods.push('deprecated')

  const showLocalRefCount =
    typeof c.referencesCount === 'number' && !c.isBuiltin && !c.isExternal && !c.isImportRef && !c.isLink
  if (mods.length > 0 || showLocalRefCount) {
    const metaStrip = dom('div', 'ci-meta-strip')
    if (showLocalRefCount) {
      metaStrip.append(
        dom('span', 'ci-meta-text', `in file: ${c.referencesCount} ref${c.referencesCount === 1 ? '' : 's'}`)
      )
    }
    if (mods.length > 0) {
      const chips = dom('span', 'ci-chip-row')
      for (const mod of mods) {
        chips.append(dom('span', mod === 'deprecated' ? 'ci-mod-chip is-warn' : 'ci-mod-chip', mod))
      }
      metaStrip.append(chips)
    }
    scroll.append(metaStrip)
  }

  // Structured Documentation Sections
  const body = dom('div', 'ci-card-body')

  if (c.deprecated) {
    const depReason = typeof c.deprecated === 'string' ? `: ${c.deprecated}` : ''
    const dep = dom('div', 'ci-deprecated-banner')
    dep.append(makeDiagSeverityIcon('warning'), dom('span', '', `Deprecated${depReason}`))
    body.append(dep)
  }

  if (c.docSummary) {
    body.append(renderRichMarkdown(c.docSummary, bundle.langId, rctx.opts))
  }

  // Structured Parameters Grid (ALWAYS shown whenever parameters exist!)
  if (c.parameters.length > 0) {
    const paramSec = dom('div', 'ci-param-section')
    paramSec.append(dom('div', 'ci-sec-label', 'Parameters'))
    const grid = dom('div', 'ci-param-grid')
    for (const p of c.parameters) {
      const sigCell = dom('div', 'ci-param-sig')
      sigCell.append(dom('span', 'ci-param-name', p.name))
      if (p.type) sigCell.append(dom('span', 'ci-param-type-pill', p.type))
      if (p.defaultValue) sigCell.append(dom('span', 'ci-param-def', `= ${p.defaultValue}`))

      const descCell = dom('div', 'ci-param-desc')
      if (p.doc) {
        appendInlineMarkdown(descCell, p.doc, rctx.opts)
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
    retRow.append(dom('span', 'ci-callout-badge is-returns', 'Returns'))
    const retTxt = dom('span', 'ci-callout-txt')
    appendInlineMarkdown(retTxt, c.returnsDoc, rctx.opts)
    retRow.append(retTxt)
    body.append(retRow)
  }

  if (c.throwsDoc) {
    const thrRow = dom('div', 'ci-callout-row')
    thrRow.append(dom('span', 'ci-callout-badge is-throws', 'Raises'))
    const thrTxt = dom('span', 'ci-callout-txt')
    appendInlineMarkdown(thrTxt, c.throwsDoc, rctx.opts)
    thrRow.append(thrTxt)
    body.append(thrRow)
  }

  if (c.notes && c.notes.length > 0) {
    const noteBox = dom('div', 'ci-notes-box')
    for (const n of c.notes) {
      const row = dom('div', 'ci-note-item')
      row.append(makeDiagSeverityIcon('info'))
      const txt = dom('span', 'ci-note-txt')
      appendInlineMarkdown(txt, n, rctx.opts)
      row.append(txt)
      noteBox.append(row)
    }
    body.append(noteBox)
  }

  // Interactive Key Exports / Members Chips (click to drill into docs with Back/Forward!)
  if (c.exports && c.exports.length > 0) {
    const exSec = dom('div', 'ci-exports-sec')
    exSec.append(dom('div', 'ci-sec-label', c.symbolKind === 'class' ? 'Members' : 'Key Exports'))
    const chipList = dom('div', 'ci-exports-list')
    for (const ex of c.exports) {
      const chip = dom('button', 'ci-export-chip')
      chip.type = 'button'
      chip.title = ex.summary
        ? `${ex.name} — ${ex.summary} (click to inspect)`
        : `Inspect ${ex.name}`
      if (ex.kind) {
        const dot = dom('span', `ci-export-dot is-kind-${symbolKindColorGroup(ex.kind)}`)
        chip.append(dot)
      }
      chip.append(dom('span', 'ci-export-name', ex.name))
      chip.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        void drillIntoExportItem(bundle, c, ex, rctx)
      })
      chipList.append(chip)
    }
    exSec.append(chipList)
    body.append(exSec)
  }

  if (c.exampleCode) {
    body.append(renderUsageExampleBlock(c.exampleCode, bundle.langId, rctx.opts))
  }

  if (c.aliases && c.aliases.length > 0) {
    const al = dom('div', 'ci-alias-row')
    al.append(dom('span', 'ci-sec-label', 'Aliases'))
    const chips = dom('span', 'ci-chip-row')
    for (const a of c.aliases) chips.append(dom('code', 'ci-hover-inline-code', a))
    al.append(chips)
    body.append(al)
  }

  if (body.childNodes.length > 0) scroll.append(body)
  root.append(scroll)

  // Sticky Contextual Action Footer
  const footerActions: Array<{
    label: string
    shortcut?: string
    iconPath?: string
    primary?: boolean
    run: (btn: HTMLButtonElement) => void
  }> = []

  if (c.isLink) {
    const target = c.linkTarget ?? c.signature
    footerActions.push(
      {
        label: 'Open Target',
        shortcut: 'F12',
        primary: true,
        run: () => {
          void goToDefinitionAt(rctx.view, bundle.from, rctx.opts)
        }
      },
      {
        label: 'Copy Path',
        run: (btn) => {
          copyText(target, rctx.opts)
          flashCopiedButton(btn, 'Copy Path')
        }
      }
    )
  } else if (c.isExternal || c.isBuiltin) {
    if (c.originLocation) {
      const loc = c.originLocation
      footerActions.push({
        label: 'Go to Source',
        shortcut: 'F12',
        primary: true,
        run: () => {
          if (!rctx.isPinned) rctx.view.dispatch({ effects: closeHoverTooltips })
          void rctx.opts.openFile?.(loc.path, { line: loc.line, col: loc.col, pin: false })
        }
      })
    }
    if (c.docsUrl) {
      const docsUrl = c.docsUrl
      footerActions.push({
        label: 'Docs',
        iconPath: MS_PATHS.openInNew,
        run: () => {
          if (rctx.opts.openExternal) rctx.opts.openExternal(docsUrl)
          else window.open(docsUrl, '_blank', 'noopener,noreferrer')
        }
      })
    }
    if (footerActions.length === 0) {
      footerActions.push({
        label: 'Copy Signature',
        run: (btn) => {
          copyText(c.signature, rctx.opts)
          flashCopiedButton(btn, 'Copy Signature')
        }
      })
    }
  } else {
    footerActions.push(
      {
        label: 'Go to Def',
        shortcut: 'F12',
        run: () => {
          void goToDefinitionAt(rctx.view, bundle.from, rctx.opts)
        }
      },
      {
        label: 'Peek',
        shortcut: 'Alt+F12',
        run: () => {
          void openPeekAt(rctx.view, bundle.from, 'definition', rctx.opts)
        }
      },
      {
        label:
          typeof c.referencesCount === 'number' && c.referencesCount > 0
            ? `References (${c.referencesCount})`
            : 'References',
        shortcut: 'Shift+F12',
        run: () => {
          void openPeekAt(rctx.view, bundle.from, 'references', rctx.opts)
        }
      }
    )
    if (c.canRename !== false) {
      footerActions.push({
        label: 'Rename',
        shortcut: 'F2',
        run: () => {
          openInlineRenameAt(rctx.view, bundle.from, rctx.opts)
        }
      })
    }
  }

  const footer = renderActionFooter(footerActions, rctx.isPinned ? 'Esc to close' : undefined)
  if (footer) root.append(footer)
}

export function renderHoverBundleDom(
  initialBundle: HoverCardBundle,
  view: EditorView,
  opts: HoverCardsOptions,
  pinnedInit?: {
    history?: HoverCardBundle[]
    historyIndex?: number
    onClosePinned?: () => void
  }
): HTMLElement {
  const isPinned = !!pinnedInit
  const container = dom('div', isPinned ? 'ci-hover-stack is-pinned-body' : 'ci-hover-stack')
  const history: HoverCardBundle[] = pinnedInit?.history
    ? [...pinnedInit.history]
    : [initialBundle]
  let historyIndex = pinnedInit?.historyIndex ?? 0

  const renderCurrent = (): void => {
    const cur = history[historyIndex]
    if (!cur) return
    renderBundleIntoContainer(cur, rctx)
    if (isPinned) {
      const head = container.querySelector<HTMLElement>('.ci-card-head')
      const shell = container.closest<HTMLElement>('.ci-pinned-card')
      if (head && shell) makePinnedCardDraggable(shell, head)
    }
  }

  const rctx: CardRenderCtx = {
    view,
    opts,
    isPinned,
    history,
    get historyIndex() {
      return historyIndex
    },
    container,
    onNavigateBundle: (next) => {
      history.splice(historyIndex + 1)
      history.push(next)
      historyIndex = history.length - 1
      renderCurrent()
    },
    onBack: () => {
      if (historyIndex > 0) {
        historyIndex--
        renderCurrent()
      }
    },
    onForward: () => {
      if (historyIndex < history.length - 1) {
        historyIndex++
        renderCurrent()
      }
    },
    onPinToggle: () => {
      if (isPinned) {
        pinnedInit?.onClosePinned?.()
        return
      }
      // Promote transient tooltip into a floating draggable/resizable Acrylic × M3 Quick Doc window!
      const rect = container.getBoundingClientRect()
      const shell = dom('div', 'ci-pinned-card')
      shell.setAttribute('role', 'dialog')
      shell.setAttribute('aria-label', 'Pinned Quick Documentation')
      shell.setAttribute('data-own-keys', '1')
      shell.tabIndex = -1

      const left = Math.max(12, Math.min(window.innerWidth - Math.max(rect.width, 360) - 12, rect.left || 80))
      const top = Math.max(48, Math.min(window.innerHeight - Math.max(rect.height, 260) - 12, rect.top || 80))
      shell.style.left = `${Math.round(left)}px`
      shell.style.top = `${Math.round(top)}px`
      if (rect.width >= 300) shell.style.width = `${Math.round(Math.min(560, rect.width))}px`

      const closePinned = (): void => {
        shell.remove()
        pinnedCards.delete(shell)
      }
      shell.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          closePinned()
          view.focus()
        }
      })

      const inner = renderHoverBundleDom(history[historyIndex], view, opts, {
        history,
        historyIndex,
        onClosePinned: closePinned
      })
      shell.append(inner)
      document.body.append(shell)
      pinnedCards.add(shell)

      const head = inner.querySelector<HTMLElement>('.ci-card-head')
      if (head) makePinnedCardDraggable(shell, head)

      view.dispatch({ effects: closeHoverTooltips })
      shell.focus()
    },
    onClosePinned: pinnedInit?.onClosePinned
  }

  renderCurrent()
  return container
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
      hoverTime: 240,
      hideOnChange: true
    }
  )
}
