// Navigation, Inline Peek Split Inspector (`Alt+F12` / `Shift+F12`), `Ctrl+Click`,
// Scope-Aware Read/Write Document Highlight, and `F2` Lexical/LSP Inline Rename.

import {
  EditorSelection,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type EditorState,
  type Extension
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  closeHoverTooltips,
  keymap,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import type { ExternalSymbolDoc, LspTextEdit } from '../../../../shared/api.ts'
import { t } from '../../../../shared/i18n/index.ts'
import { basename, dirname, normalize, relativeFrom } from '../../../../shared/paths.ts'
import {
  analyzeDocumentScope,
  normalizeLangId,
  resolveSymbolAt,
  slugifyHeading,
  tokenizeSyntaxLine,
  type IntelligenceBridge,
  type SymbolBinding
} from './scope-analyzer.ts'

export const closeQuickDocEffect = StateEffect.define<null>()

export interface ExtendedIntelligenceBridge extends IntelligenceBridge {
  onMouseNav?: (cb: (dir: 'back' | 'forward') => void) => () => void
  lsp?: IntelligenceBridge['lsp'] & {
    getServerInfo?(path: string): { label: string; command: string } | null
  }
  symbols?: IntelligenceBridge['symbols'] & {
    lookupExternal?(
      root: string,
      languageId: string,
      module: string,
      symbol?: string | null,
      fromPath?: string | null
    ): Promise<ExternalSymbolDoc | null>
  }
}

export interface NavigationContextOptions {
  getPath: () => string
  getLanguageId: () => string
  getRoot: () => string
  lspEnabled?: () => boolean
  openFile?: (path: string, opts?: { line?: number; col?: number; pin?: boolean }) => Promise<void>
  openExternal?: (url: string) => void
  notify?: (message: string, kind?: 'info' | 'success' | 'warn' | 'error') => void
  bridge?: ExtendedIntelligenceBridge
}

export interface PeekLocationItem {
  path: string
  relPath: string
  /** 1-based line */
  line: number
  /** 1-based column */
  col: number
  endCol?: number
  lineText: string
  isDefinition?: boolean
  isCurrentBuffer?: boolean
}

export interface PeekWidgetPayload {
  anchorLine: number
  symbolName: string
  mode: 'definition' | 'references'
  items: PeekLocationItem[]
  selectedIndex: number
}

// ── Path & Coordinate Helpers ────────────────────────────────────────────────

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function makeMsIcon(d: string, size = 16, cls = 'ms-ic'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'currentColor')
  svg.setAttribute('stroke', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', cls)
  const p = document.createElementNS(ns, 'path')
  p.setAttribute('d', d)
  svg.append(p)
  return svg
}

const MS_CLOSE_PATH =
  'M6.4 19L5 17.6l5.6-5.6L5 6.4L6.4 5l5.6 5.6L17.6 5L19 6.4L13.4 12l5.6 5.6l-1.4 1.4l-5.6-5.6L6.4 19z'
const MS_OPEN_IN_NEW_PATH =
  'M3 21V3h9v2H5v14h14v-7h2v9H3zm6.7-5.3l-1.4-1.4L17.6 5H14V3h7v7h-2V6.4l-9.3 9.3z'
const MS_CODE_PATH =
  'M8 18l-6-6l6-6l1.425 1.425l-4.6 4.6L9.4 16.6L8 18zm8 0l-1.425-1.425l4.6-4.6L14.6 7.4L16 6l6 6l-6 6z'

function normPathKey(p: string, platform?: string): string {
  const n = normalize(p || '')
  const isWin = platform === 'win32' || /^[A-Za-z]:/.test(n)
  return isWin ? n.toLowerCase() : n
}

function isSamePath(a: string, b: string, platform?: string): boolean {
  if (!a || !b) return false
  return normPathKey(a, platform) === normPathKey(b, platform)
}

function displayRelPath(root: string, targetPath: string): string {
  if (!targetPath) return t('editor.peek.untitled')
  if (root) {
    const rel = relativeFrom(root, targetPath)
    if (rel && !rel.startsWith('..')) return rel.replace(/\\/g, '/')
  }
  return basename(targetPath) || targetPath.replace(/\\/g, '/')
}

function resolveRelativePathFallback(fromPath: string, spec: string): string | null {
  if (!fromPath || fromPath.startsWith('untitled:') || !spec.startsWith('.')) return null
  const dir = dirname(fromPath).replace(/\\/g, '/')
  const parts = `${dir}/${spec}`.split('/')
  const stack: string[] = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') stack.pop()
    else stack.push(seg)
  }
  const joined = (fromPath.startsWith('/') ? '/' : '') + stack.join('/')
  return normalize(joined)
}

/** Pure helper applying 0-based LSP text edits to a file's text in reverse order. */
export function applyLspEditsToText(text: string, edits: readonly LspTextEdit[]): string {
  if (edits.length === 0) return text
  const lines = text.split('\n')
  const lineStarts: number[] = []
  let acc = 0
  for (let i = 0; i < lines.length; i++) {
    lineStarts.push(acc)
    acc += lines[i].length + 1
  }
  const toOffset = (line0: number, col0: number): number => {
    const ln = Math.max(0, Math.min(line0, lines.length - 1))
    const start = lineStarts[ln] ?? 0
    return Math.min(start + Math.max(0, col0), start + (lines[ln]?.length ?? 0))
  }

  const mapped = edits
    .map((e) => ({
      from: toOffset(e.startLine, e.startCol),
      to: toOffset(e.endLine, e.endCol),
      newText: e.newText
    }))
    .sort((a, b) => b.from - a.from || b.to - a.to)

  let out = text
  for (const e of mapped) {
    out = out.slice(0, e.from) + e.newText + out.slice(e.to)
  }
  return out
}

// ── File Content Preview Cache (for Inline Peek Left Pane) ───────────────────

const fileTextCache = new Map<string, { text: string; at: number }>()
const FILE_CACHE_TTL_MS = 12_000

async function loadPreviewLinesForPath(
  targetPath: string,
  currentPath: string,
  currentState: EditorState,
  bridge?: IntelligenceBridge
): Promise<string[] | null> {
  if (isSamePath(targetPath, currentPath, bridge?.platform) || !targetPath) {
    return currentState.doc.toString().split('\n')
  }
  const key = normPathKey(targetPath, bridge?.platform)
  const now = Date.now()
  const cached = fileTextCache.get(key)
  if (cached && now - cached.at < FILE_CACHE_TTL_MS) {
    return cached.text.split('\n')
  }
  if (!bridge?.fs?.read) return null
  try {
    const res = await bridge.fs.read(targetPath)
    if (res && typeof res.text === 'string') {
      if (fileTextCache.size >= 40) {
        const oldestKey = fileTextCache.keys().next().value
        if (oldestKey) fileTextCache.delete(oldestKey)
      }
      fileTextCache.set(key, { text: res.text, at: Date.now() })
      return res.text.split('\n')
    }
  } catch {
    // Ignore read errors
  }
  return null
}

// ── 4-Stage Definition & Reference Collectors (Pure & Testable) ──────────────

export async function collectDefinitionLocations(
  state: EditorState,
  pos: number,
  opts: NavigationContextOptions
): Promise<{
  symbolName: string
  externalUrl?: string
  items: PeekLocationItem[]
}> {
  const docPath = opts.getPath()
  const root = opts.getRoot()
  const langId = normalizeLangId(opts.getLanguageId(), docPath)
  const bridge = opts.bridge
  const analysis = analyzeDocumentScope(state, langId, docPath)
  const resolved = resolveSymbolAt(analysis, state, pos)

  if (!resolved) {
    return { symbolName: '', items: [] }
  }

  // Stage 1: Link or Import Specifier directly under cursor
  if (resolved.link) {
    const rawTarget = resolved.link.target.trim()
    if (/^(?:https?:|mailto:|tel:)/i.test(rawTarget)) {
      return { symbolName: rawTarget, externalUrl: rawTarget, items: [] }
    }
    if (rawTarget.startsWith('#') && rawTarget.length > 1) {
      const frag = decodeURIComponent(rawTarget.slice(1))
      const localTarget =
        analysis.headingsBySlug.get(frag.toLowerCase()) ??
        analysis.htmlIdsByName.get(frag) ??
        null
      if (localTarget) {
        return {
          symbolName: localTarget.name,
          items: [
            {
              path: docPath,
              relPath: displayRelPath(root, docPath),
              line: localTarget.line,
              col: localTarget.col,
              lineText: state.doc.line(localTarget.line).text.trim(),
              isDefinition: true,
              isCurrentBuffer: true
            }
          ]
        }
      }
    } else if (rawTarget) {
      const [filePart, anchorPart] = rawTarget.split('#')
      let targetPath: string | null = null
      if (bridge?.symbols?.resolveImport && root && docPath && !docPath.startsWith('untitled:')) {
        try {
          targetPath = await bridge.symbols.resolveImport(root, docPath, filePart)
        } catch {
          targetPath = null
        }
      }
      if (!targetPath) {
        targetPath = resolveRelativePathFallback(docPath, filePart)
      }
      if (targetPath) {
        let jumpLine = 1
        let lineText = basename(targetPath)
        if (anchorPart && bridge?.fs?.read) {
          const lines = await loadPreviewLinesForPath(targetPath, docPath, state, bridge)
          if (lines) {
            const wantSlug = decodeURIComponent(anchorPart).toLowerCase()
            for (let i = 0; i < lines.length; i++) {
              const hm = /^#{1,6}\s+(.+?)\s*#*$/.exec(lines[i])
              if (hm && slugifyHeading(hm[1]) === wantSlug) {
                jumpLine = i + 1
                lineText = lines[i].trim()
                break
              }
            }
          }
        }
        return {
          symbolName: filePart,
          items: [
            {
              path: targetPath,
              relPath: displayRelPath(root, targetPath),
              line: jumpLine,
              col: 1,
              lineText,
              isDefinition: true,
              isCurrentBuffer: isSamePath(targetPath, docPath, bridge?.platform)
            }
          ]
        }
      }
      // External library module link (`from asyncio import ...`, `import ... from 'node:fs'`)
      if (
        resolved.link.kind === 'import' &&
        !filePart.startsWith('.') &&
        !filePart.startsWith('/') &&
        bridge?.symbols?.lookupExternal
      ) {
        try {
          const ext = await bridge.symbols.lookupExternal(root, langId, filePart, null, docPath)
          if (ext?.sourcePath) {
            return {
              symbolName: ext.name || filePart,
              items: [
                {
                  path: ext.sourcePath,
                  relPath: displayRelPath(root, ext.sourcePath),
                  line: Math.max(1, ext.line ?? 1),
                  col: 1,
                  lineText: ext.signature || ext.qualifiedName || filePart,
                  isDefinition: true,
                  isCurrentBuffer: false
                }
              ]
            }
          }
        } catch {
          // Fall through
        }
      }
    }
  }

  // Stage 2: Active LSP `definition`
  const lspDefFn = bridge?.lsp?.definition
  const useLsp = (opts.lspEnabled ? opts.lspEnabled() : true) && !!docPath && !!lspDefFn
  if (useLsp && lspDefFn && (!bridge?.lsp?.isActive || bridge.lsp.isActive(docPath))) {
    const lineObj = state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length)))
    const line1 = lineObj.number
    const col1 = pos - lineObj.from + 1
    try {
      const locs = await lspDefFn(docPath, line1, col1)
      if (Array.isArray(locs) && locs.length > 0) {
        const items: PeekLocationItem[] = locs.map((loc) => {
          const same = isSamePath(loc.path, docPath, bridge?.platform)
          const preview =
            same && loc.line >= 1 && loc.line <= state.doc.lines
              ? state.doc.line(loc.line).text.trim()
              : `${basename(loc.path)}:${loc.line}`
          return {
            path: loc.path,
            relPath: displayRelPath(root, loc.path),
            line: loc.line,
            col: loc.col,
            lineText: preview,
            isDefinition: true,
            isCurrentBuffer: same
          }
        })
        return { symbolName: resolved.word, items }
      }
    } catch {
      // Fall through to Stage 3
    }
  }

  // If the local binding is an `import` specifier (`import { foo } from './bar'`), try resolving the real definition across files or external libraries first!
  if (resolved.binding && resolved.binding.kind === 'import') {
    const lookupName =
      resolved.binding.importedName &&
      resolved.binding.importedName !== 'default' &&
      resolved.binding.importedName !== '*'
        ? resolved.binding.importedName
        : resolved.binding.name

    const modSpec = resolved.binding.importSource || ''
    const isRelative = modSpec.startsWith('.') || modSpec.startsWith('/')

    if (bridge?.symbols?.lookupDefinitions && root) {
      try {
        const wsDefs = await bridge.symbols.lookupDefinitions(root, lookupName, docPath, 20)
        // Exact symbol match only — prevent prefix hijacks (e.g. `asyncio_helper` hijacking `asyncio`)!
        const external = (wsDefs ?? []).filter(
          (m) => m.name === lookupName && !isSamePath(m.path, docPath, bridge.platform)
        )
        if (external.length > 0 && (isRelative || !modSpec)) {
          return {
            symbolName: lookupName,
            items: external.map((m) => ({
              path: m.path,
              relPath: m.relPath || displayRelPath(root, m.path),
              line: m.line,
              col: m.col,
              endCol: m.endCol,
              lineText: m.signature || m.name,
              isDefinition: true,
              isCurrentBuffer: false
            }))
          }
        }
      } catch {
        // Ignore and try resolveImport / lookupExternal
      }
    }

    if (modSpec && bridge?.symbols?.resolveImport && root && docPath) {
      try {
        const modPath = await bridge.symbols.resolveImport(root, docPath, modSpec)
        if (modPath) {
          return {
            symbolName: resolved.binding.name,
            items: [
              {
                path: modPath,
                relPath: displayRelPath(root, modPath),
                line: 1,
                col: 1,
                lineText: `module ${modSpec}`,
                isDefinition: true,
                isCurrentBuffer: false
              }
            ]
          }
        }
      } catch {
        // Fall through to external library resolver
      }
    }

    // External library resolution (`import asyncio`, `from claude_agent_sdk import ClaudeSDKClient`, etc.)
    if (modSpec && !isRelative && bridge?.symbols?.lookupExternal) {
      try {
        const symArg =
          resolved.binding.importedName &&
          resolved.binding.importedName !== 'default' &&
          resolved.binding.importedName !== '*'
            ? resolved.binding.importedName
            : null
        const ext = await bridge.symbols.lookupExternal(root, langId, modSpec, symArg, docPath)
        if (ext?.sourcePath) {
          return {
            symbolName: ext.name || resolved.binding.name,
            items: [
              {
                path: ext.sourcePath,
                relPath: displayRelPath(root, ext.sourcePath),
                line: Math.max(1, ext.line ?? 1),
                col: 1,
                lineText: ext.signature || ext.qualifiedName || ext.name,
                isDefinition: true,
                isCurrentBuffer: false
              }
            ]
          }
        }
      } catch {
        // Fall through to local import binding line
      }
    }
  }

  // Stage 3: Local `scope-analyzer` binding declaration
  if (resolved.binding) {
    const b = resolved.binding
    return {
      symbolName: b.name,
      items: [
        {
          path: docPath,
          relPath: displayRelPath(root, docPath),
          line: b.line,
          col: b.col,
          endCol: b.col + b.name.length,
          lineText: state.doc.line(b.line).text.trim(),
          isDefinition: true,
          isCurrentBuffer: true
        }
      ]
    }
  }

  // Stage 4: Cross-file `api.symbols.lookupDefinitions` (exact match first!)
  if (bridge?.symbols?.lookupDefinitions && root && resolved.word) {
    try {
      const matches = await bridge.symbols.lookupDefinitions(root, resolved.word, docPath, 25)
      const exact = (Array.isArray(matches) ? matches : []).filter((m) => m.name === resolved.word)
      const chosen = exact.length > 0 ? exact : Array.isArray(matches) ? matches : []
      if (chosen.length > 0) {
        return {
          symbolName: resolved.word,
          items: chosen.map((m) => {
            const same = isSamePath(m.path, docPath, bridge.platform)
            return {
              path: m.path,
              relPath: m.relPath || displayRelPath(root, m.path),
              line: m.line,
              col: m.col,
              endCol: m.endCol,
              lineText: m.signature || (same && m.line <= state.doc.lines ? state.doc.line(m.line).text.trim() : m.name),
              isDefinition: true,
              isCurrentBuffer: same
            }
          })
        }
      }
    } catch {
      // Ignore workspace index errors
    }
  }

  // Stage 4.5: Multi-hop external chain lookup (`os.environ.pop`, `os.path.join`, `std::fs::read_to_string`, `fs.promises.readFile`)
  if (bridge?.symbols?.lookupExternal && resolved.word) {
    const lineObj = state.doc.lineAt(Math.max(0, Math.min(resolved.from, state.doc.length)))
    const relFrom = resolved.from - lineObj.from
    const useColon = langId === 'rust' || langId === 'cpp'
    const sep = useColon ? '::' : '.'
    const prefixSlice = lineObj.text.slice(0, relFrom)
    const chainRe = useColon
      ? /([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)::\s*$/
      : /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.\s*$/
    const cm = chainRe.exec(prefixSlice)
    if (cm) {
      const prefixSegs = cm[1].split(sep).filter(Boolean)
      const rootIdent = prefixSegs[0]
      let targetMod = rootIdent
      let targetSym = [...prefixSegs.slice(1), resolved.word].join(sep)
      const importBinding = analysis.bindings.find(
        (b) => b.kind === 'import' && b.name === rootIdent && b.importSource && !b.importSource.startsWith('.')
      )
      if (importBinding?.importSource) {
        targetMod = importBinding.importSource
        if (
          importBinding.importedName &&
          importBinding.importedName !== 'default' &&
          importBinding.importedName !== '*'
        ) {
          targetSym = [importBinding.importedName, ...prefixSegs.slice(1), resolved.word].join(sep)
        }
      }
      try {
        const ext = await bridge.symbols.lookupExternal(root, langId, targetMod, targetSym, docPath)
        if (ext?.sourcePath) {
          return {
            symbolName: ext.qualifiedName || ext.name || resolved.word,
            items: [
              {
                path: ext.sourcePath,
                relPath: displayRelPath(root, ext.sourcePath),
                line: Math.max(1, ext.line ?? 1),
                col: 1,
                lineText: ext.signature || ext.qualifiedName || resolved.word,
                isDefinition: true,
                isCurrentBuffer: false
              }
            ]
          }
        }
      } catch {
        // Fall through to Stage 5
      }
    }
  }

  // Stage 5: External library lookup for multi-line Python imports (`from pkg import (\n Sym\n)`)
  if (langId === 'python' && bridge?.symbols?.lookupExternal && resolved.word) {
    const docText = state.doc.sliceString(0, Math.min(state.doc.length, 80_000))
    const esc = resolved.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pyMulti = new RegExp(
      `^[ \\t]*from[ \\t]+([A-Za-z0-9_.]+)[ \\t]+import[ \\t]+\\(?[\\s\\S]*?\\b${esc}\\b`,
      'm'
    ).exec(docText)
    if (pyMulti && !pyMulti[1].startsWith('.')) {
      try {
        const ext = await bridge.symbols.lookupExternal(root, langId, pyMulti[1], resolved.word, docPath)
        if (ext?.sourcePath) {
          return {
            symbolName: ext.name || resolved.word,
            items: [
              {
                path: ext.sourcePath,
                relPath: displayRelPath(root, ext.sourcePath),
                line: Math.max(1, ext.line ?? 1),
                col: 1,
                lineText: ext.signature || ext.qualifiedName || resolved.word,
                isDefinition: true,
                isCurrentBuffer: false
              }
            ]
          }
        }
      } catch {
        // Ignore
      }
    }
  }

  return { symbolName: resolved.word, items: [] }
}

export async function collectReferenceLocations(
  state: EditorState,
  pos: number,
  opts: NavigationContextOptions,
  explicitBinding?: SymbolBinding
): Promise<{ symbolName: string; items: PeekLocationItem[] }> {
  const docPath = opts.getPath()
  const root = opts.getRoot()
  const langId = normalizeLangId(opts.getLanguageId(), docPath)
  const bridge = opts.bridge
  const analysis = analyzeDocumentScope(state, langId, docPath)
  const resolved = explicitBinding
    ? {
        binding: explicitBinding,
        word: explicitBinding.name,
        from: explicitBinding.declFrom,
        to: explicitBinding.declTo,
        isDeclaration: true
      }
    : resolveSymbolAt(analysis, state, pos)

  if (!resolved || !resolved.word) {
    return { symbolName: '', items: [] }
  }

  const dedup = new Map<string, PeekLocationItem>()
  const addItem = (item: PeekLocationItem): void => {
    const pKey = normPathKey(item.path || '__buffer__', bridge?.platform)
    const key = `${pKey}:${item.line}:${item.col}`
    const prev = dedup.get(key)
    if (!prev) {
      dedup.set(key, item)
    } else if (item.isDefinition && !prev.isDefinition) {
      dedup.set(key, { ...prev, isDefinition: true })
    }
  }

  // 1. Local lexical binding + references
  if (resolved.binding) {
    const b = resolved.binding
    addItem({
      path: docPath,
      relPath: displayRelPath(root, docPath),
      line: b.line,
      col: b.col,
      endCol: b.col + b.name.length,
      lineText: state.doc.line(b.line).text.trim(),
      isDefinition: true,
      isCurrentBuffer: true
    })
    for (const ref of b.references) {
      const lnObj = state.doc.line(ref.line)
      const col = ref.from - lnObj.from + 1
      addItem({
        path: docPath,
        relPath: displayRelPath(root, docPath),
        line: ref.line,
        col,
        endCol: col + (ref.to - ref.from),
        lineText: lnObj.text.trim(),
        isDefinition: false,
        isCurrentBuffer: true
      })
    }
  }

  // 2. Active LSP `references`
  const lspRefFn = bridge?.lsp?.references
  const useLsp = (opts.lspEnabled ? opts.lspEnabled() : true) && !!docPath && !!lspRefFn
  if (useLsp && lspRefFn && (!bridge?.lsp?.isActive || bridge.lsp.isActive(docPath))) {
    const targetPos = explicitBinding ? explicitBinding.declFrom : pos
    const lnObj = state.doc.lineAt(Math.max(0, Math.min(targetPos, state.doc.length)))
    try {
      const lspRefs = await lspRefFn(docPath, lnObj.number, targetPos - lnObj.from + 1)
      if (Array.isArray(lspRefs)) {
        for (const loc of lspRefs) {
          const same = isSamePath(loc.path, docPath, bridge?.platform)
          addItem({
            path: loc.path,
            relPath: displayRelPath(root, loc.path),
            line: loc.line,
            col: loc.col,
            lineText:
              same && loc.line >= 1 && loc.line <= state.doc.lines
                ? state.doc.line(loc.line).text.trim()
                : `${basename(loc.path)}:${loc.line}`,
            isCurrentBuffer: same
          })
        }
      }
    } catch {
      // Ignore LSP failure
    }
  }

  // 3. Cross-file Rust workspace index `findReferences` (for module/exported/imported/unresolved symbols)
  const shouldSearchWorkspace =
    !resolved.binding ||
    resolved.binding.exported ||
    resolved.binding.kind === 'import' ||
    resolved.binding.scopeId === 0 ||
    resolved.binding.kind === 'method' ||
    resolved.binding.kind === 'class' ||
    resolved.binding.kind === 'interface' ||
    resolved.binding.kind === 'type'

  if (shouldSearchWorkspace && bridge?.symbols?.findReferences && root) {
    try {
      const wsRefs = await bridge.symbols.findReferences(root, resolved.word, 120)
      if (Array.isArray(wsRefs)) {
        for (const r of wsRefs) {
          const same = isSamePath(r.path, docPath, bridge.platform)
          // Avoid polluting local buffer if we already have exact lexical references in current buffer
          if (same && resolved.binding) continue
          addItem({
            path: r.path,
            relPath: r.relPath || displayRelPath(root, r.path),
            line: r.line,
            col: r.col,
            endCol: r.endCol,
            lineText: r.lineText?.trim() || `${basename(r.path)}:${r.line}`,
            isDefinition: r.isDefinition,
            isCurrentBuffer: same
          })
        }
      }
    } catch {
      // Ignore workspace reference errors
    }
  }

  const items = [...dedup.values()].sort((a, b) => {
    if (a.isCurrentBuffer !== b.isCurrentBuffer) return a.isCurrentBuffer ? -1 : 1
    if (a.relPath !== b.relPath) return a.relPath.localeCompare(b.relPath)
    return a.line - b.line || a.col - b.col
  })

  return { symbolName: resolved.word, items }
}

// ── Pure Lexical-Scope AST Rename Builder ────────────────────────────────────

export function buildLocalRenameChanges(
  state: EditorState,
  pos: number,
  newName: string,
  langId: string,
  path = ''
): {
  oldName: string
  binding: SymbolBinding
  changes: Array<{ from: number; to: number; insert: string }>
} | null {
  const trimmedNew = newName.trim()
  if (!trimmedNew) return null
  const analysis = analyzeDocumentScope(state, langId, path)
  const resolved = resolveSymbolAt(analysis, state, pos)
  if (!resolved?.binding) return null

  const b = resolved.binding
  if (b.name === trimmedNew) return null

  const changes: Array<{ from: number; to: number; insert: string }> = []
  const doc = state.doc

  // Special handling for Markdown headings: update heading title AND `#slug` anchor references!
  if (b.kind === 'heading') {
    const newSlug = slugifyHeading(trimmedNew)
    changes.push({ from: b.declFrom, to: b.declTo, insert: trimmedNew })
    for (const ref of b.references) {
      changes.push({ from: ref.from, to: ref.to, insert: `#${newSlug}` })
    }
    changes.sort((a, c) => a.from - c.from)
    return { oldName: b.name, binding: b, changes }
  }

  changes.push({ from: b.declFrom, to: b.declTo, insert: trimmedNew })

  for (const ref of b.references) {
    // Preserve JS/TS object literal shorthand `{ foo }` -> `{ foo: newName }`
    const beforeSlice = doc.sliceString(Math.max(0, ref.from - 20), ref.from)
    const afterSlice = doc.sliceString(ref.to, Math.min(doc.length, ref.to + 20))
    const prevNonWs = beforeSlice.trimEnd().slice(-1)
    const nextNonWs = afterSlice.trimStart()[0] ?? ''
    const isJsObjectShorthand =
      (analysis.langId === 'javascript' ||
        analysis.langId === 'javascriptreact' ||
        analysis.langId === 'typescript' ||
        analysis.langId === 'typescriptreact') &&
      (prevNonWs === '{' || prevNonWs === ',') &&
      (nextNonWs === ',' || nextNonWs === '}')

    if (isJsObjectShorthand) {
      changes.push({ from: ref.from, to: ref.to, insert: `${b.name}: ${trimmedNew}` })
    } else {
      changes.push({ from: ref.from, to: ref.to, insert: trimmedNew })
    }
  }

  // Deduplicate & sort ascending for CodeMirror transaction validity
  changes.sort((a, c) => a.from - c.from || a.to - c.to)
  const unique: Array<{ from: number; to: number; insert: string }> = []
  for (const ch of changes) {
    const last = unique[unique.length - 1]
    if (last && ch.from < last.to) continue
    unique.push(ch)
  }

  return { oldName: b.name, binding: b, changes: unique }
}

// ── Inline Peek Split Widget (`Alt+F12` / `Shift+F12`) ───────────────────────

export const setPeekWidgetEffect = StateEffect.define<PeekWidgetPayload | null>()

interface InternalPeekFieldValue {
  payload: PeekWidgetPayload | null
  opts: NavigationContextOptions | null
}

const setPeekOptionsEffect = StateEffect.define<NavigationContextOptions>()
const peekResizeCleanups = new WeakMap<HTMLElement, () => void>()

class PeekSplitWidget extends WidgetType {
  readonly payload: PeekWidgetPayload
  readonly opts: NavigationContextOptions | null

  constructor(
    payload: PeekWidgetPayload,
    opts: NavigationContextOptions | null
  ) {
    super()
    this.payload = payload
    this.opts = opts
  }

  override eq(other: WidgetType): boolean {
    if (!(other instanceof PeekSplitWidget)) return false
    return (
      other.payload.anchorLine === this.payload.anchorLine &&
      other.payload.symbolName === this.payload.symbolName &&
      other.payload.mode === this.payload.mode &&
      other.payload.selectedIndex === this.payload.selectedIndex &&
      other.payload.items === this.payload.items
    )
  }

  override ignoreEvent(): boolean {
    return true
  }

  override destroy(dom: HTMLElement): void {
    peekResizeCleanups.get(dom)?.()
    peekResizeCleanups.delete(dom)
  }

  override toDOM(view: EditorView): HTMLElement {
    const { payload, opts } = this
    let selectedIdx = Math.max(0, Math.min(payload.selectedIndex, payload.items.length - 1))
    const singleMatch = payload.items.length <= 1

    const root = makeEl('div', singleMatch ? 'ci-peek is-single' : 'ci-peek')
    root.setAttribute('role', 'region')
    root.setAttribute(
      'aria-label',
      payload.mode === 'definition'
        ? t('editor.peek.ariaDefinition', { symbol: payload.symbolName })
        : t('editor.peek.ariaReferences', { symbol: payload.symbolName })
    )
    root.setAttribute('data-own-keys', '1')
    root.tabIndex = -1

    // Dynamically pin Peek width to visible scroll viewport so wide lines never stretch `.cm-content`
    const syncWidth = (): void => {
      const gutterW = view.dom.querySelector('.cm-gutters')?.getBoundingClientRect().width ?? 48
      const avail = view.scrollDOM.clientWidth - gutterW - 24
      const maxW = Math.min(860, Math.max(220, Math.floor(avail)))
      root.style.width = `${maxW}px`
    }
    syncWidth()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (root.isConnected) syncWidth()
      })
      ro.observe(view.scrollDOM)
      peekResizeCleanups.set(root, () => ro.disconnect())
    }

    // Header Bar
    const header = makeEl('div', 'ci-peek-head')
    const titleWrap = makeEl('div', 'ci-peek-title')
    const iconBadge = makeEl('span', 'ci-peek-ic-badge')
    iconBadge.append(makeMsIcon(MS_CODE_PATH, 15, 'ms-ic ci-peek-ic'))
    const symBadge = makeEl('span', 'ci-peek-sym', payload.symbolName)

    const uniqueFiles = new Set(payload.items.map((it) => it.relPath)).size
    const metaLabel =
      payload.mode === 'definition'
        ? payload.items.length === 1
          ? t('editor.peek.definitionLocation', {
              path: payload.items[0].relPath,
              line: String(payload.items[0].line)
            })
          : t('editor.peek.countSummary', {
              matches: t('editor.peek.definitionsCount', { count: payload.items.length }),
              files: t('editor.peek.filesCount', { count: uniqueFiles })
            })
        : t('editor.peek.countSummary', {
            matches: t('editor.peek.referencesCount', { count: payload.items.length }),
            files: t('editor.peek.filesCount', { count: uniqueFiles })
          })
    const modeSpan = makeEl('span', 'ci-peek-meta', metaLabel)
    titleWrap.append(iconBadge, symBadge, modeSpan)

    const actionsWrap = makeEl('div', 'ci-peek-actions')
    const openTabBtn = makeEl('button', 'ci-peek-btn')
    openTabBtn.type = 'button'
    openTabBtn.append(
      makeMsIcon(MS_OPEN_IN_NEW_PATH, 14, 'ms-ic'),
      makeEl('span', '', t('editor.peek.openInTab'))
    )
    const closeBtn = makeEl('button', 'ci-peek-close')
    closeBtn.type = 'button'
    closeBtn.title = t('editor.peek.closeTitle')
    closeBtn.setAttribute('aria-label', t('editor.peek.closeAria'))
    closeBtn.append(makeMsIcon(MS_CLOSE_PATH, 16, 'ms-ic'))
    actionsWrap.append(openTabBtn, closeBtn)
    header.append(titleWrap, actionsWrap)

    // Body Split: Left 65% Code Preview | Right 35% Grouped File Matches (collapsed for single match)
    const body = makeEl('div', 'ci-peek-body')
    const previewPane = makeEl('div', 'ci-peek-preview')
    const listPane = makeEl('div', 'ci-peek-list')
    listPane.tabIndex = 0
    if (singleMatch) {
      body.append(previewPane)
    } else {
      body.append(previewPane, listPane)
    }
    root.append(header, body)

    const jumpToItem = (item: PeekLocationItem): void => {
      view.dispatch({ effects: setPeekWidgetEffect.of(null) })
      if (item.isCurrentBuffer || (opts && isSamePath(item.path, opts.getPath(), opts.bridge?.platform))) {
        jumpInView(view, item.line, item.col)
      } else if (opts?.openFile && item.path) {
        void opts.openFile(item.path, { line: item.line, col: item.col, pin: true })
      }
    }

    openTabBtn.addEventListener('click', () => {
      const item = payload.items[selectedIdx]
      if (item) jumpToItem(item)
    })

    closeBtn.addEventListener('click', () => {
      view.dispatch({ effects: setPeekWidgetEffect.of(null) })
      view.focus()
    })

    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        view.dispatch({ effects: setPeekWidgetEffect.of(null) })
        view.focus()
      } else if (singleMatch && e.key === 'Enter') {
        e.preventDefault()
        const it = payload.items[selectedIdx]
        if (it) jumpToItem(it)
      }
    })

    let renderSeq = 0
    const rowButtons: HTMLButtonElement[] = []

    const renderCodePreview = async (item: PeekLocationItem): Promise<void> => {
      const seq = ++renderSeq
      previewPane.replaceChildren()

      const fileBanner = makeEl('div', 'ci-peek-filebar', `${item.relPath} : ${item.line}`)
      previewPane.append(fileBanner)

      const codeBox = makeEl('div', 'ci-peek-code')
      previewPane.append(codeBox)

      const lines = await loadPreviewLinesForPath(
        item.path,
        opts?.getPath() ?? '',
        view.state,
        opts?.bridge
      )
      if (seq !== renderSeq) return

      const lang = normalizeLangId(opts?.getLanguageId() ?? '', item.path)
      if (!lines || lines.length === 0) {
        const row = makeEl('div', 'ci-peek-codeline is-target')
        row.append(
          makeEl('span', 'ci-peek-ln', String(item.line)),
          renderHighlightedCodeSpan(item.lineText, lang)
        )
        row.addEventListener('dblclick', () => jumpToItem(item))
        codeBox.append(row)
        return
      }

      const startLn = Math.max(1, item.line - 5)
      const endLn = Math.min(lines.length, item.line + 5)
      for (let ln = startLn; ln <= endLn; ln++) {
        const isTarget = ln === item.line
        const row = makeEl('div', isTarget ? 'ci-peek-codeline is-target' : 'ci-peek-codeline')
        row.append(
          makeEl('span', 'ci-peek-ln', String(ln)),
          renderHighlightedCodeSpan(lines[ln - 1] ?? '', lang)
        )
        row.addEventListener('dblclick', () => {
          jumpToItem({ ...item, line: ln, col: isTarget ? item.col : 1 })
        })
        codeBox.append(row)
      }
    }

    const selectRow = (idx: number): void => {
      if (idx < 0 || idx >= payload.items.length) return
      selectedIdx = idx
      rowButtons.forEach((btn, i) => {
        const active = i === selectedIdx
        btn.classList.toggle('is-active', active)
        if (active) btn.scrollIntoView({ block: 'nearest' })
      })
      void renderCodePreview(payload.items[selectedIdx])
    }

    // Group items by `relPath` in Right Pane (only when multiple matches exist)
    if (!singleMatch) {
      let lastGroup = ''
      payload.items.forEach((item, idx) => {
        if (item.relPath !== lastGroup) {
          lastGroup = item.relPath
          const groupCount = payload.items.filter((x) => x.relPath === item.relPath).length
          const grp = makeEl('div', 'ci-peek-group')
          grp.append(
            makeEl('span', 'ci-peek-group-name', item.relPath),
            makeEl('span', 'ci-peek-group-count', String(groupCount))
          )
          listPane.append(grp)
        }
        const rowBtn = makeEl('button', idx === selectedIdx ? 'ci-peek-item is-active' : 'ci-peek-item')
        rowBtn.type = 'button'
        rowBtn.append(
          makeEl('span', 'ci-peek-item-ln', `${item.line}`),
          makeEl('span', 'ci-peek-item-txt', item.lineText || t('editor.peek.emptyLine'))
        )
        rowBtn.addEventListener('click', () => selectRow(idx))
        rowBtn.addEventListener('dblclick', () => jumpToItem(item))
        rowButtons.push(rowBtn)
        listPane.append(rowBtn)
      })

      listPane.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          selectRow(Math.min(payload.items.length - 1, selectedIdx + 1))
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          selectRow(Math.max(0, selectedIdx - 1))
        } else if (e.key === 'Enter') {
          e.preventDefault()
          const it = payload.items[selectedIdx]
          if (it) jumpToItem(it)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          view.dispatch({ effects: setPeekWidgetEffect.of(null) })
          view.focus()
        }
      })
    }

    if (payload.items[selectedIdx]) {
      void renderCodePreview(payload.items[selectedIdx])
    }

    return root
  }
}

function renderHighlightedCodeSpan(code: string, langId: string): HTMLElement {
  const wrap = makeEl('span', 'ci-peek-codetxt')
  for (const tok of tokenizeSyntaxLine(code, langId)) {
    if (tok.cls) wrap.append(makeEl('span', tok.cls, tok.text))
    else wrap.append(document.createTextNode(tok.text))
  }
  return wrap
}

const peekStateField = StateField.define<InternalPeekFieldValue>({
  create: () => ({ payload: null, opts: null }),
  update(val, tr) {
    let { payload, opts } = val
    for (const e of tr.effects) {
      if (e.is(setPeekOptionsEffect)) opts = e.value
      else if (e.is(setPeekWidgetEffect)) payload = e.value
    }
    if (payload && tr.docChanged) {
      // Keep anchor line valid across document edits
      const clampedLine = Math.max(1, Math.min(payload.anchorLine, tr.state.doc.lines))
      if (clampedLine !== payload.anchorLine) {
        payload = { ...payload, anchorLine: clampedLine }
      }
    }
    return { payload, opts }
  },
  provide: (f) =>
    EditorView.decorations.compute([f], (state) => {
      const cur = state.field(f)
      if (!cur.payload || cur.payload.items.length === 0) return Decoration.none
      const ln = Math.max(1, Math.min(cur.payload.anchorLine, state.doc.lines))
      const pos = state.doc.line(ln).to
      return Decoration.set([
        Decoration.widget({
          widget: new PeekSplitWidget(cur.payload, cur.opts),
          block: true,
          side: 1
        }).range(pos)
      ])
    })
})

export function isPeekOpen(state: EditorState): boolean {
  return !!state.field(peekStateField, false)?.payload
}

export function closePeekWidget(view: EditorView): boolean {
  if (!isPeekOpen(view.state)) return false
  view.dispatch({ effects: setPeekWidgetEffect.of(null) })
  return true
}

// ── Public Interactive Navigation Actions ────────────────────────────────────

function jumpInView(view: EditorView, line: number, col = 1): void {
  const doc = view.state.doc
  const clampedLine = Math.max(1, Math.min(Math.floor(line || 1), doc.lines))
  const lineObj = doc.line(clampedLine)
  const pos = Math.min(lineObj.from + Math.max(0, Math.floor(col || 1) - 1), lineObj.to)
  view.dispatch({
    selection: EditorSelection.cursor(pos),
    effects: [closeHoverTooltips, closeQuickDocEffect.of(null), EditorView.scrollIntoView(pos, { y: 'center' })]
  })
  view.focus()
}

export async function goToDefinitionAt(
  view: EditorView,
  pos: number,
  opts: NavigationContextOptions
): Promise<boolean> {
  const res = await collectDefinitionLocations(view.state, pos, opts)
  if (res.externalUrl) {
    view.dispatch({ effects: [closeHoverTooltips, closeQuickDocEffect.of(null)] })
    opts.openExternal?.(res.externalUrl)
    return true
  }
  if (res.items.length === 0) {
    opts.notify?.(
      res.symbolName
        ? t('editor.peek.noDefinitionFor', { symbol: res.symbolName })
        : t('editor.peek.noSymbolAtCursor'),
      'info'
    )
    return false
  }
  if (res.items.length === 1) {
    const target = res.items[0]
    if (target.isCurrentBuffer || isSamePath(target.path, opts.getPath(), opts.bridge?.platform)) {
      jumpInView(view, target.line, target.col)
    } else if (opts.openFile && target.path) {
      view.dispatch({ effects: [closeHoverTooltips, closeQuickDocEffect.of(null)] })
      await opts.openFile(target.path, { line: target.line, col: target.col, pin: false })
    }
    return true
  }

  // Multiple definitions -> open Inline Peek Widget!
  const anchorLine = view.state.doc.lineAt(Math.max(0, Math.min(pos, view.state.doc.length))).number
  view.dispatch({
    effects: [
      closeHoverTooltips,
      closeQuickDocEffect.of(null),
      setPeekOptionsEffect.of(opts),
      setPeekWidgetEffect.of({
        anchorLine,
        symbolName: res.symbolName,
        mode: 'definition',
        items: res.items,
        selectedIndex: 0
      })
    ]
  })
  return true
}

export async function openPeekAt(
  view: EditorView,
  pos: number,
  mode: 'definition' | 'references',
  opts: NavigationContextOptions,
  explicitBinding?: SymbolBinding
): Promise<boolean> {
  const res =
    mode === 'definition'
      ? await collectDefinitionLocations(view.state, pos, opts)
      : await collectReferenceLocations(view.state, pos, opts, explicitBinding)

  if (res.items.length === 0) {
    opts.notify?.(
      res.symbolName
        ? mode === 'definition'
          ? t('editor.peek.noDefinitionFor', { symbol: res.symbolName })
          : t('editor.peek.noReferencesFor', { symbol: res.symbolName })
        : t('editor.peek.noSymbolAtCursor'),
      'info'
    )
    return false
  }

  const safePos = Math.max(0, Math.min(pos, view.state.doc.length))
  const anchorLine = view.state.doc.lineAt(safePos).number
  view.dispatch({
    effects: [
      closeHoverTooltips,
      closeQuickDocEffect.of(null),
      setPeekOptionsEffect.of(opts),
      setPeekWidgetEffect.of({
        anchorLine,
        symbolName: res.symbolName,
        mode,
        items: res.items,
        selectedIndex: 0
      }),
      EditorView.scrollIntoView(safePos, { y: 'center' })
    ]
  })
  return true
}

// ── Inline Rename Popover (`F2`) ─────────────────────────────────────────────

let activeRenameCleanup: (() => void) | null = null

export function openInlineRenameAt(
  view: EditorView,
  pos: number,
  opts: NavigationContextOptions
): boolean {
  activeRenameCleanup?.()
  activeRenameCleanup = null

  const docPath = opts.getPath()
  const langId = normalizeLangId(opts.getLanguageId(), docPath)
  const analysis = analyzeDocumentScope(view.state, langId, docPath)
  const resolved = resolveSymbolAt(analysis, view.state, pos)
  if (!resolved || !resolved.word || (resolved.link && !resolved.binding)) {
    opts.notify?.(t('editor.peek.renamePlaceCursor'), 'info')
    return false
  }

  view.dispatch({ effects: [closeHoverTooltips, closeQuickDocEffect.of(null)] })

  const coords = view.coordsAtPos(resolved.from)
  if (!coords) return false

  const occCount = resolved.binding ? 1 + resolved.binding.references.length : 1
  const lspActive =
    (opts.lspEnabled ? opts.lspEnabled() : true) &&
    !!docPath &&
    !!opts.bridge?.lsp?.rename &&
    (!opts.bridge.lsp.isActive || opts.bridge.lsp.isActive(docPath))

  const pop = makeEl('div', 'ci-rename-pop')
  pop.setAttribute('role', 'dialog')
  pop.setAttribute('aria-label', t('editor.peek.renameAria'))
  pop.setAttribute('data-own-keys', '1')

  const input = makeEl('input', 'ci-rename-input')
  input.type = 'text'
  input.value = resolved.word
  input.spellcheck = false

  const badgeText = lspActive
    ? t('editor.peek.renameLocalLsp', { count: occCount })
    : t('editor.peek.renameScopeCount', { count: occCount })
  const badge = makeEl('span', 'ci-rename-badge', badgeText)
  const hint = makeEl('span', 'ci-rename-hint', t('editor.peek.renameHint'))

  const metaRow = makeEl('div', 'ci-rename-meta')
  metaRow.append(badge, hint)
  pop.append(input, metaRow)
  document.body.append(pop)

  const left = Math.max(8, Math.min(coords.left, window.innerWidth - 280))
  const top = Math.min(window.innerHeight - 76, coords.bottom + 4)
  pop.style.left = `${Math.round(left)}px`
  pop.style.top = `${Math.round(Math.max(8, top))}px`

  const close = (): void => {
    document.removeEventListener('mousedown', onOutsideDown, true)
    pop.remove()
    if (activeRenameCleanup === close) activeRenameCleanup = null
  }
  const onOutsideDown = (ev: MouseEvent): void => {
    if (!pop.contains(ev.target as Node | null)) {
      close()
    }
  }
  document.addEventListener('mousedown', onOutsideDown, true)
  activeRenameCleanup = close

  const commit = async (): Promise<void> => {
    const nextName = input.value.trim()
    close()
    if (!nextName || nextName === resolved.word) {
      view.focus()
      return
    }

    // 1. Try Active LSP Workspace Rename first
    if (lspActive && opts.bridge?.lsp?.rename) {
      const lnObj = view.state.doc.lineAt(resolved.from)
      try {
        const wsEdit = await opts.bridge.lsp.rename(
          docPath,
          lnObj.number,
          resolved.from - lnObj.from + 1,
          nextName
        )
        if (wsEdit && Array.isArray(wsEdit.changes) && wsEdit.changes.length > 0) {
          let totalEdits = 0
          for (const fileEdit of wsEdit.changes) {
            totalEdits += fileEdit.edits.length
            if (isSamePath(fileEdit.path, docPath, opts.bridge.platform)) {
              const nextBuffer = applyLspEditsToText(view.state.doc.toString(), fileEdit.edits)
              view.dispatch({
                changes: { from: 0, to: view.state.doc.length, insert: nextBuffer }
              })
            } else if (opts.bridge.fs?.read && opts.bridge.fs?.write) {
              const readRes = await opts.bridge.fs.read(fileEdit.path)
              if (readRes && typeof readRes.text === 'string') {
                const updated = applyLspEditsToText(readRes.text, fileEdit.edits)
                await opts.bridge.fs.write(fileEdit.path, updated)
              }
            }
          }
          opts.notify?.(
            t('editor.peek.renamedWorkspace', {
              oldName: resolved.word,
              newName: nextName,
              edits: t('editor.peek.editsCount', { count: totalEdits }),
              files: t('editor.peek.filesCount', { count: wsEdit.changes.length })
            }),
            'success'
          )
          view.focus()
          return
        }
      } catch {
        // Fall through to local AST lexical rename
      }
    }

    // 2. Exact Lexical-Scope AST Rename in current document
    const localPlan = buildLocalRenameChanges(view.state, pos, nextName, langId, docPath)
    if (!localPlan || localPlan.changes.length === 0) {
      // Single unresolved identifier token fallback
      view.dispatch({
        changes: { from: resolved.from, to: resolved.to, insert: nextName }
      })
      view.focus()
      return
    }

    view.dispatch({ changes: localPlan.changes })
    opts.notify?.(
      t('editor.peek.renamedLocal', {
        oldName: localPlan.oldName,
        newName: nextName,
        count: localPlan.changes.length
      }),
      'success'
    )
    view.focus()
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      void commit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      view.focus()
    }
  })

  input.focus()
  input.select()
  return true
}

// ── Scope-Aware Read/Write Document Highlight ViewPlugin (110ms settle) ──────

const readOccDeco = Decoration.mark({ class: 'cm-occ-read' })
const writeOccDeco = Decoration.mark({ class: 'cm-occ-write' })
const setOccDecoEffect = StateEffect.define<DecorationSet>()

const occHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    if (tr.docChanged) decos = decos.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(setOccDecoEffect)) return e.value
    }
    return decos
  },
  provide: (f) => EditorView.decorations.from(f)
})

function computeOccurrenceDecorations(
  state: EditorState,
  langId: string,
  path: string
): DecorationSet {
  const sel = state.selection.main
  if (!sel.empty || state.doc.length === 0) return Decoration.none
  const analysis = analyzeDocumentScope(state, langId, path)
  const resolved = resolveSymbolAt(analysis, state, sel.head)
  if (!resolved?.binding) return Decoration.none

  const b = resolved.binding
  const spans: Array<{ from: number; to: number; write: boolean }> = [
    { from: b.declFrom, to: b.declTo, write: b.mutable && (b.kind === 'variable' || b.kind === 'parameter') }
  ]
  for (const ref of b.references) {
    spans.push({ from: ref.from, to: ref.to, write: ref.kind === 'write' })
  }
  if (spans.length <= 1) return Decoration.none

  spans.sort((a, c) => a.from - c.from || a.to - c.to)
  const builder = new RangeSetBuilder<Decoration>()
  let lastTo = -1
  for (const s of spans) {
    if (s.from >= s.to || s.from < lastTo || s.to > state.doc.length) continue
    builder.add(s.from, s.to, s.write ? writeOccDeco : readOccDeco)
    lastTo = s.to
  }
  return builder.finish()
}

function documentHighlightExtension(opts: NavigationContextOptions): Extension {
  const watcher = ViewPlugin.fromClass(
    class {
      private readonly view: EditorView
      private timer: ReturnType<typeof setTimeout> | null = null

      constructor(view: EditorView) {
        this.view = view
        this.schedule()
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.selectionSet) {
          this.schedule()
        }
      }

      destroy(): void {
        if (this.timer !== null) clearTimeout(this.timer)
      }

      private schedule(): void {
        if (this.timer !== null) clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.timer = null
          const decos = computeOccurrenceDecorations(
            this.view.state,
            normalizeLangId(opts.getLanguageId(), opts.getPath()),
            opts.getPath()
          )
          this.view.dispatch({ effects: setOccDecoEffect.of(decos) })
        }, 110)
      }
    }
  )
  return [occHighlightField, watcher]
}

// ── `Ctrl+Click` / `Cmd+Click` Underline Link & Navigation Extension ─────────

const ctrlLinkDeco = Decoration.mark({ class: 'cm-ctrl-link' })
const setCtrlLinkEffect = StateEffect.define<{ from: number; to: number } | null>()

const ctrlLinkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    if (tr.docChanged) decos = decos.map(tr.changes)
    for (const e of tr.effects) {
      if (e.is(setCtrlLinkEffect)) {
        if (!e.value || e.value.to <= e.value.from) return Decoration.none
        return Decoration.set([ctrlLinkDeco.range(e.value.from, e.value.to)])
      }
    }
    return decos
  },
  provide: (f) => EditorView.decorations.from(f)
})

function ctrlClickExtension(opts: NavigationContextOptions): Extension {
  let currentSpan: { from: number; to: number } | null = null

  const clearSpan = (view: EditorView): void => {
    if (!currentSpan) return
    currentSpan = null
    view.dom.classList.remove('is-ctrl-link-active')
    view.dispatch({ effects: setCtrlLinkEffect.of(null) })
  }

  const handlers = EditorView.domEventHandlers({
    mousemove(e, view) {
      const modHeld = e.ctrlKey || e.metaKey
      if (!modHeld || e.altKey || e.shiftKey) {
        clearSpan(view)
        return false
      }
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY })
      if (pos === null) {
        clearSpan(view)
        return false
      }
      const analysis = analyzeDocumentScope(
        view.state,
        normalizeLangId(opts.getLanguageId(), opts.getPath()),
        opts.getPath()
      )
      const resolved = resolveSymbolAt(analysis, view.state, pos)
      if (!resolved || resolved.to <= resolved.from) {
        clearSpan(view)
        return false
      }
      if (!currentSpan || currentSpan.from !== resolved.from || currentSpan.to !== resolved.to) {
        currentSpan = { from: resolved.from, to: resolved.to }
        view.dom.classList.add('is-ctrl-link-active')
        view.dispatch({ effects: setCtrlLinkEffect.of(currentSpan) })
      }
      return false
    },
    mouseleave(_e, view) {
      clearSpan(view)
      return false
    },
    blur(_e, view) {
      clearSpan(view)
      return false
    },
    keyup(e, view) {
      if (e.key === 'Control' || e.key === 'Meta') {
        clearSpan(view)
      }
      return false
    },
    mousedown(e, view) {
      if (e.button !== 0 || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) {
        return false
      }
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY })
      if (pos === null) return false
      const analysis = analyzeDocumentScope(
        view.state,
        normalizeLangId(opts.getLanguageId(), opts.getPath()),
        opts.getPath()
      )
      const resolved = resolveSymbolAt(analysis, view.state, pos)
      if (!resolved) return false

      e.preventDefault()
      clearSpan(view)
      void goToDefinitionAt(view, pos, opts)
      return true
    }
  })

  return [ctrlLinkField, handlers]
}

// ── Combined Navigation, Peek, Highlight & Rename Extension Bundle ───────────

export function navigationAndPeekExtension(
  opts: NavigationContextOptions,
  cfg: { enablePeek?: boolean; enableHighlight?: boolean; enableRename?: boolean } = {}
): Extension {
  const enablePeek = cfg.enablePeek ?? true
  const enableHighlight = cfg.enableHighlight ?? true
  const enableRename = cfg.enableRename ?? true

  const keys = keymap.of([
    {
      key: 'F12',
      run: (v) => {
        void goToDefinitionAt(v, v.state.selection.main.head, opts)
        return true
      }
    },
    ...(enablePeek
      ? [
          {
            key: 'Alt-F12',
            run: (v: EditorView) => {
              void openPeekAt(v, v.state.selection.main.head, 'definition', opts)
              return true
            }
          },
          {
            key: 'Shift-F12',
            run: (v: EditorView) => {
              void openPeekAt(v, v.state.selection.main.head, 'references', opts)
              return true
            }
          },
          {
            key: 'Escape',
            run: (v: EditorView) => closePeekWidget(v)
          }
        ]
      : []),
    ...(enableRename
      ? [
          {
            key: 'F2',
            run: (v: EditorView) => openInlineRenameAt(v, v.state.selection.main.head, opts)
          }
        ]
      : [])
  ])

  return [
    ...(enablePeek ? [peekStateField] : []),
    ...(enableHighlight ? [documentHighlightExtension(opts)] : []),
    ctrlClickExtension(opts),
    keys
  ]
}

export function closeActiveRenamePopover(): void {
  activeRenameCleanup?.()
  activeRenameCleanup = null
}
