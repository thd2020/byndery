// Extension-provided Language Server Protocol (LSP) client bridge for CodeMode.
//
// Manages document lifecycle sync (`open`, debounced `change`, `save`, `close`),
// live diagnostics fan-out, hover tooltips, autocomplete, Go to Definition (F12),
// and Document Symbols when an installed Language Extension's server is active.

import type { Completion, CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete'
import type { Diagnostic } from '@codemirror/lint'
import type { EditorState, Extension } from '@codemirror/state'
import { EditorView, hoverTooltip, type Tooltip } from '@codemirror/view'
import type {
  LspCompletionItem,
  LspDiagnostic,
  LspDiagnosticsEvent,
  LspDocumentSymbol,
  LspHoverResult,
  LspLocation,
  LspServerStatus,
  LspSignatureHelp,
  LspWorkspaceEdit
} from '../../../shared/api'
import { normalize } from '../../../shared/paths'
import { api, h } from '../bridge'

export interface LspServerInfo {
  packId: string
  languageId: string
  command: string
  label: string
}

interface ActiveDocRecord {
  path: string
  root: string
  languageId: string
  version: number
  pendingText: string | null
  changeTimer: ReturnType<typeof setTimeout> | null
  server: LspServerInfo
  refs: number
}

const CHANGE_DEBOUNCE_MS = 220
const STATUS_CACHE_TTL_MS = 10_000

const activeDocs = new Map<string, ActiveDocRecord>()
const diagnosticsByPath = new Map<string, LspDiagnostic[]>()
const diagListenersByPath = new Map<string, Set<() => void>>()
const statusListeners = new Set<() => void>()

let globalInitialized = false
let cachedStatuses: LspServerStatus[] = []
let cachedStatusesRoot = ''
let cachedStatusesAt = 0

function pathKey(path: string): string {
  const norm = normalize(path)
  return api.platform === 'win32' ? norm.toLowerCase() : norm
}

function formatServerLabel(command: string): string {
  const base = command.replace(/\\/g, '/').split('/').pop() ?? command
  return base.replace(/\.(exe|cmd|bat|sh)$/i, '')
}

function languageFamilyCandidates(langId: string): string[] {
  switch (langId) {
    case 'typescriptreact':
    case 'javascript':
    case 'javascriptreact':
      return [langId, 'typescript', 'javascript']
    case 'cpp':
      return ['cpp', 'c']
    case 'scss':
    case 'less':
      return [langId, 'css']
    case 'jsonc':
      return ['jsonc', 'json']
    default:
      return [langId]
  }
}

function ensureGlobalListeners(): void {
  if (globalInitialized) return
  globalInitialized = true
  try {
    if (typeof api?.lsp?.onDiagnostics === 'function') {
      api.lsp.onDiagnostics((ev: LspDiagnosticsEvent) => {
        if (!ev?.path) return
        const key = pathKey(ev.path)
        const list = Array.isArray(ev.diagnostics) ? ev.diagnostics : []
        if (list.length === 0) {
          diagnosticsByPath.delete(key)
        } else {
          diagnosticsByPath.set(key, list)
        }
        notifyPathDiagListeners(key)
      })
    }
    if (typeof api?.packs?.onChanged === 'function') {
      api.packs.onChanged(() => {
        cachedStatusesAt = 0
        for (const fn of statusListeners) {
          try {
            fn()
          } catch {
            // Keep notifying remaining listeners
          }
        }
      })
    }
  } catch {
    // Ignore in headless/unit-test environments
  }
}

function notifyPathDiagListeners(key: string): void {
  const listeners = diagListenersByPath.get(key)
  if (!listeners) return
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      // Ignore individual listener errors
    }
  }
}

async function getStatuses(root: string, force = false): Promise<LspServerStatus[]> {
  const now = Date.now()
  if (!force && cachedStatusesRoot === root && now - cachedStatusesAt < STATUS_CACHE_TTL_MS) {
    return cachedStatuses
  }
  try {
    if (typeof api?.lsp?.statuses !== 'function') return []
    const list = await api.lsp.statuses(root || undefined)
    cachedStatuses = Array.isArray(list) ? list : []
    cachedStatusesRoot = root
    cachedStatusesAt = Date.now()
    return cachedStatuses
  } catch {
    return cachedStatuses
  }
}

const openSeqByPath = new Map<string, number>()

function matchesServerLanguage(s: LspServerStatus, lang: string): boolean {
  return s.languageId === lang || (Array.isArray(s.languageIds) && s.languageIds.includes(lang))
}

function findMatchingServerStatus(
  statuses: readonly LspServerStatus[],
  languageId: string
): LspServerStatus | null {
  const candidates = languageFamilyCandidates(languageId)
  for (const lang of candidates) {
    const running = statuses.find((s) => matchesServerLanguage(s, lang) && s.running)
    if (running) return running
  }
  for (const lang of candidates) {
    const available = statuses.find((s) => matchesServerLanguage(s, lang) && s.available)
    if (available) return available
  }
  return null
}

/** Subscribes to extension/LSP status changes (e.g. when a language pack is installed). */
export function onLspStatusChanged(cb: () => void): () => void {
  ensureGlobalListeners()
  statusListeners.add(cb)
  return () => {
    statusListeners.delete(cb)
  }
}

/** Subscribes to live LSP diagnostics updates for a specific file path. */
export function subscribeLspDiagnostics(path: string, cb: () => void): () => void {
  ensureGlobalListeners()
  const key = pathKey(path)
  let set = diagListenersByPath.get(key)
  if (!set) {
    set = new Set()
    diagListenersByPath.set(key, set)
  }
  set.add(cb)
  return () => {
    const cur = diagListenersByPath.get(key)
    if (!cur) return
    cur.delete(cb)
    if (cur.size === 0) diagListenersByPath.delete(key)
  }
}

/** Returns whether an LSP language server is currently active for `path`. */
export function isLspActiveForPath(path: string): boolean {
  if (!path) return false
  return activeDocs.has(pathKey(path))
}

/** Returns active LSP server metadata for `path`, or `null` if inactive. */
export function getLspServerForPath(path: string): LspServerInfo | null {
  if (!path) return null
  return activeDocs.get(pathKey(path))?.server ?? null
}

/** Returns the latest LSP diagnostics reported for `path`. */
export function getLspDiagnostics(path: string): readonly LspDiagnostic[] {
  if (!path) return []
  return diagnosticsByPath.get(pathKey(path)) ?? []
}

/**
 * Opens a document with an extension-provided language server if `enabled` is true
 * and an installed server handles `languageId`. Returns server info when active.
 */
export async function openLspDocument(
  root: string,
  path: string,
  languageId: string,
  text: string,
  enabled = true
): Promise<LspServerInfo | null> {
  ensureGlobalListeners()
  if (!enabled || !path || path.startsWith('untitled:') || path.startsWith('diff:')) {
    return null
  }
  if (!languageId || languageId === 'plaintext') return null
  if (typeof api?.lsp?.openDocument !== 'function') return null

  const normPath = normalize(path)
  const key = pathKey(normPath)
  const existing = activeDocs.get(key)
  if (existing && existing.languageId === languageId && existing.root === root) {
    existing.refs++
    return existing.server
  }

  const seq = (openSeqByPath.get(key) ?? 0) + 1
  openSeqByPath.set(key, seq)

  try {
    const opened = await api.lsp.openDocument(root, normPath, languageId, text)
    if (!opened) return null

    // If the document was closed or reopened while awaiting startup, close stale handle.
    if (openSeqByPath.get(key) !== seq) {
      if (!activeDocs.has(key) && typeof api?.lsp?.closeDocument === 'function') {
        void api.lsp.closeDocument(normPath).catch(() => {})
      }
      return null
    }

    let statuses = await getStatuses(root, false)
    let matched = findMatchingServerStatus(statuses, languageId)
    if (!matched || !matched.running) {
      statuses = await getStatuses(root, true)
      matched = findMatchingServerStatus(statuses, languageId)
    }

    if (openSeqByPath.get(key) !== seq) {
      if (!activeDocs.has(key) && typeof api?.lsp?.closeDocument === 'function') {
        void api.lsp.closeDocument(normPath).catch(() => {})
      }
      return null
    }

    const server: LspServerInfo = matched
      ? {
          packId: matched.packId,
          languageId: matched.languageId,
          command: matched.command,
          label: formatServerLabel(matched.command)
        }
      : {
          packId: `lang-${languageId}`,
          languageId,
          command: languageId,
          label: languageId
        }

    const prev = activeDocs.get(key)
    if (prev?.changeTimer) globalThis.clearTimeout(prev.changeTimer)

    activeDocs.set(key, {
      path: normPath,
      root,
      languageId,
      version: 1,
      pendingText: null,
      changeTimer: null,
      server,
      refs: (prev?.refs ?? 0) + 1
    })
    return server
  } catch {
    return null
  }
}

/** Schedules a debounced `didChange` notification for an active LSP document. */
export function changeLspDocument(path: string, text: string): void {
  if (!path) return
  const key = pathKey(path)
  const rec = activeDocs.get(key)
  if (!rec) return

  rec.pendingText = text
  if (rec.changeTimer !== null) {
    globalThis.clearTimeout(rec.changeTimer)
  }
  rec.changeTimer = globalThis.setTimeout(() => {
    rec.changeTimer = null
    flushPendingChange(key)
  }, CHANGE_DEBOUNCE_MS)
}

function flushPendingChange(key: string): void {
  const rec = activeDocs.get(key)
  if (!rec || rec.pendingText === null) return
  const nextText = rec.pendingText
  rec.pendingText = null
  rec.version += 1
  if (typeof api?.lsp?.changeDocument === 'function') {
    void api.lsp.changeDocument(rec.path, rec.version, nextText).catch(() => {})
  }
}

/** Flushes pending edits and sends `didSave` for an active LSP document. */
export async function saveLspDocument(path: string, text: string): Promise<void> {
  if (!path) return
  const key = pathKey(path)
  const rec = activeDocs.get(key)
  if (!rec) return

  if (rec.changeTimer !== null) {
    globalThis.clearTimeout(rec.changeTimer)
    rec.changeTimer = null
  }
  if (rec.pendingText !== null) {
    rec.pendingText = null
    rec.version += 1
    if (typeof api?.lsp?.changeDocument === 'function') {
      await api.lsp.changeDocument(rec.path, rec.version, text).catch(() => {})
    }
  }
  if (typeof api?.lsp?.saveDocument === 'function') {
    await api.lsp.saveDocument(rec.path, text).catch(() => {})
  }
}

/** Closes an active LSP document and cleans up pending timers and diagnostics. */
export function closeLspDocument(path: string): void {
  if (!path) return
  const key = pathKey(path)
  openSeqByPath.set(key, (openSeqByPath.get(key) ?? 0) + 1)
  const rec = activeDocs.get(key)
  if (!rec) return

  rec.refs = Math.max(0, rec.refs - 1)
  if (rec.refs > 0) return

  if (rec.changeTimer !== null) {
    globalThis.clearTimeout(rec.changeTimer)
    rec.changeTimer = null
  }
  activeDocs.delete(key)
  diagnosticsByPath.delete(key)
  notifyPathDiagListeners(key)

  if (typeof api?.lsp?.closeDocument === 'function') {
    void api.lsp.closeDocument(rec.path).catch(() => {})
  }
}

// ── Coordinate & Diagnostic Conversion (Rust LSP is 0-based; Editor is 1-based) ─

function posFromLspLineCol(state: EditorState, line0: number, col0: number): number {
  const doc = state.doc
  const clampedLine = Math.max(1, Math.min(Math.floor(line0 || 0) + 1, doc.lines))
  const lineObj = doc.line(clampedLine)
  const clampedCol = Math.max(0, Math.floor(col0 || 0))
  return Math.min(lineObj.from + clampedCol, lineObj.to)
}

function posToLspLineCol(state: EditorState, pos: number): { line: number; col: number } {
  const safePos = Math.max(0, Math.min(pos, state.doc.length))
  const lineObj = state.doc.lineAt(safePos)
  return {
    line: lineObj.number - 1,
    col: safePos - lineObj.from
  }
}

/** Converts 0-based `LspDiagnostic[]` from `api.lsp.onDiagnostics` into CodeMirror `Diagnostic[]`. */
export function lspDiagnosticsToCodeMirror(
  state: EditorState,
  diags: readonly LspDiagnostic[]
): Diagnostic[] {
  const len = state.doc.length
  const out: Diagnostic[] = []
  for (const d of diags) {
    const from = posFromLspLineCol(state, d.startLine, d.startCol)
    let to = posFromLspLineCol(state, d.endLine, d.endCol)
    if (to < from) to = from
    if (to === from && len > 0) {
      to = Math.min(len, from + 1)
    }

    const src = d.source ? (d.code ? `${d.source} (${d.code})` : d.source) : d.code ? `lsp (${d.code})` : 'lsp'
    out.push({
      from,
      to,
      severity: d.severity,
      message: d.message,
      source: src
    })
  }
  return out
}

// ── Safe Markdown-to-DOM Hover Card Renderer (zero innerHTML) ────────────────

function appendInlineFormatted(parent: HTMLElement, text: string): void {
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parent.append(document.createTextNode(text.slice(last, m.index)))
    }
    const token = m[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      parent.append(h('code', 'ed-lsp-hover-inline-code', token.slice(1, -1)))
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parent.append(h('strong', '', token.slice(2, -2)))
    }
    last = m.index + token.length
  }
  if (last < text.length) {
    parent.append(document.createTextNode(text.slice(last)))
  }
}

function renderHoverDom(contents: string): HTMLElement {
  const root = h('div', 'ed-lsp-hover')
  const lines = contents.replace(/\r\n/g, '\n').split('\n')

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const fence = /^```(\S*)/.exec(line.trim())
    if (fence) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const pre = h('pre', 'ed-lsp-hover-code')
      const codeEl = h('code', '', codeLines.join('\n'))
      pre.append(codeEl)
      root.append(pre)
      continue
    }

    if (/^-{3,}$/.test(line.trim())) {
      root.append(h('hr', 'ed-lsp-hover-sep'))
      i++
      continue
    }

    if (!line.trim()) {
      i++
      continue
    }

    // Collect contiguous paragraph lines
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i].trim()) &&
      !/^-{3,}$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i])
      i++
    }
    const p = h('p', 'ed-lsp-hover-text')
    paraLines.forEach((pl, idx) => {
      if (idx > 0) p.append(document.createElement('br'))
      appendInlineFormatted(p, pl)
    })
    root.append(p)
  }

  return root
}

// ── Hover Tooltip Extension ──────────────────────────────────────────────────

/**
 * CodeMirror 6 `hoverTooltip` extension backed by `api.lsp.hover`.
 * Renders crisp formatted markdown/code hover cards when an LSP server is active.
 */
export function lspHoverExtension(
  pathOrGetter: string | (() => string),
  isEnabled: () => boolean = () => true
): Extension {
  const resolvePath = typeof pathOrGetter === 'function' ? pathOrGetter : () => pathOrGetter

  return hoverTooltip(
    async (view: EditorView, pos: number): Promise<Tooltip | null> => {
      if (!isEnabled()) return null
      const path = resolvePath()
      if (!path || !isLspActiveForPath(path)) return null
      if (typeof api?.lsp?.hover !== 'function') return null

      const { line, col } = posToLspLineCol(view.state, pos)
      let res
      try {
        res = await api.lsp.hover(normalize(path), line, col)
      } catch {
        return null
      }
      if (!res || !res.contents || !res.contents.trim()) return null

      let from = pos
      let end = pos
      if (typeof res.startLine === 'number' && typeof res.startCol === 'number') {
        from = posFromLspLineCol(view.state, res.startLine, res.startCol)
        if (typeof res.endLine === 'number' && typeof res.endCol === 'number') {
          end = Math.max(from, posFromLspLineCol(view.state, res.endLine, res.endCol))
        }
      } else {
        const lineObj = view.state.doc.lineAt(pos)
        const rel = pos - lineObj.from
        const txt = lineObj.text
        let s = rel
        let e = rel
        while (s > 0 && /[\w$]/.test(txt[s - 1])) s--
        while (e < txt.length && /[\w$]/.test(txt[e])) e++
        from = lineObj.from + s
        end = lineObj.from + e
      }

      const content = res.contents.trim()
      return {
        pos: from,
        end: end > from ? end : undefined,
        above: true,
        create() {
          return { dom: renderHoverDom(content) }
        }
      }
    },
    {
      hoverTime: 320,
      hideOnChange: true
    }
  )
}

// ── Autocomplete Source ──────────────────────────────────────────────────────

function mapCompletionKind(kind?: string): string | undefined {
  if (!kind) return undefined
  const k = kind.toLowerCase()
  if (k.includes('method')) return 'method'
  if (k.includes('function') || k.includes('constructor')) return 'function'
  if (k.includes('class') || k.includes('struct')) return 'class'
  if (k.includes('interface') || k.includes('trait')) return 'interface'
  if (k.includes('enum')) return 'enum'
  if (k.includes('constant')) return 'constant'
  if (k.includes('property') || k.includes('field')) return 'property'
  if (k.includes('variable') || k.includes('param')) return 'variable'
  if (k.includes('module') || k.includes('namespace') || k.includes('package')) return 'namespace'
  if (k.includes('keyword') || k.includes('operator')) return 'keyword'
  if (k.includes('type')) return 'type'
  return 'text'
}

/** Strips LSP snippet tab-stop markers (`${1:foo}` -> `foo`, `$0` -> ``). */
function stripLspSnippetPlaceholders(raw: string): string {
  return raw
    .replace(/\$\{\d+:([^}]*)\}/g, '$1')
    .replace(/\$\{\d+\}/g, '')
    .replace(/\$\d+/g, '')
}

function toCodeMirrorCompletion(item: LspCompletionItem): Completion {
  const comp: Completion = {
    label: item.label,
    type: mapCompletionKind(item.kind),
    detail: item.detail
  }
  if (item.documentation?.trim()) {
    const docText = item.documentation.trim()
    comp.info = () => renderHoverDom(docText)
  }
  if (item.insertText && item.insertText !== item.label) {
    const plain = stripLspSnippetPlaceholders(item.insertText)
    if (plain && plain !== item.label) {
      comp.apply = plain
    }
  }
  return comp
}

/**
 * CodeMirror 6 `CompletionSource` backed by `api.lsp.completion`.
 * Safe no-op returning `null` whenever LSP is disabled or inactive for the file.
 */
export function lspCompletionSource(
  pathOrGetter: string | (() => string),
  isEnabled: () => boolean = () => true
): CompletionSource {
  const resolvePath = typeof pathOrGetter === 'function' ? pathOrGetter : () => pathOrGetter

  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    if (!isEnabled()) return null
    const path = resolvePath()
    if (!path || !isLspActiveForPath(path)) return null
    if (typeof api?.lsp?.completion !== 'function') return null

    const word = context.matchBefore(/[A-Za-z0-9_$]+/)
    const prevChar = context.pos > 0 ? context.state.doc.sliceString(context.pos - 1, context.pos) : ''
    const isTriggerChar = prevChar === '.' || prevChar === ':' || prevChar === '/' || prevChar === '>'

    if (!context.explicit && !word && !isTriggerChar) {
      return null
    }

    const { line, col } = posToLspLineCol(context.state, context.pos)
    let items: LspCompletionItem[]
    try {
      items = await api.lsp.completion(normalize(path), line, col)
    } catch {
      return null
    }

    if (context.aborted || !Array.isArray(items) || items.length === 0) {
      return null
    }

    return {
      from: word ? word.from : context.pos,
      options: items.slice(0, 100).map(toCodeMirrorCompletion),
      validFor: /^[A-Za-z0-9_$]*$/
    }
  }
}

// ── Go to Definition & Document Symbols ──────────────────────────────────────

/**
 * Requests Go to Definition locations from the active LSP server (`F12`).
 * Accepts 1-based editor `(line, col)` and returns 1-based `LspLocation[]`
 * ready for `ctx.openFile` / `goto`.
 */
export async function requestLspDefinition(
  path: string,
  line: number,
  col: number
): Promise<LspLocation[]> {
  if (!path || !isLspActiveForPath(path)) return []
  if (typeof api?.lsp?.definition !== 'function') return []
  try {
    const line0 = Math.max(0, Math.floor(line || 1) - 1)
    const col0 = Math.max(0, Math.floor(col || 1) - 1)
    const res = await api.lsp.definition(normalize(path), line0, col0)
    if (!Array.isArray(res)) return []
    return res
      .filter((loc) => loc && typeof loc.path === 'string' && loc.path.length > 0)
      .map((loc) => ({
        path: normalize(loc.path),
        line: Math.max(1, Math.floor(loc.line || 0) + 1),
        col: Math.max(1, Math.floor(loc.col || 0) + 1)
      }))
  } catch {
    return []
  }
}

/**
 * Requests rich Document Symbols from the active LSP server to enrich Code Outline.
 * Converts 0-based LSP coordinates to 1-based editor coordinates.
 */
export async function requestLspDocumentSymbols(path: string): Promise<LspDocumentSymbol[]> {
  if (!path || !isLspActiveForPath(path)) return []
  if (typeof api?.lsp?.documentSymbols !== 'function') return []
  try {
    const res = await api.lsp.documentSymbols(normalize(path))
    if (!Array.isArray(res)) return []
    return res
      .filter((s) => s && typeof s.name === 'string' && s.name.length > 0)
      .map((s) => ({
        ...s,
        line: Math.max(1, Math.floor(s.line || 0) + 1),
        col: Math.max(1, Math.floor(s.col || 0) + 1)
      }))
  } catch {
    return []
  }
}

/**
 * Requests Hover documentation from the active LSP server using 1-based editor `(line, col)`.
 */
export async function requestLspHover(
  path: string,
  line: number,
  col: number
): Promise<LspHoverResult | null> {
  if (!path || !isLspActiveForPath(path)) return null
  if (typeof api?.lsp?.hover !== 'function') return null
  try {
    const line0 = Math.max(0, Math.floor(line || 1) - 1)
    const col0 = Math.max(0, Math.floor(col || 1) - 1)
    return await api.lsp.hover(normalize(path), line0, col0)
  } catch {
    return null
  }
}

/**
 * Requests Reference locations (`Shift+F12`) from the active LSP server.
 * Accepts 1-based `(line, col)` and returns 1-based `LspLocation[]`.
 */
export async function requestLspReferences(
  path: string,
  line: number,
  col: number
): Promise<LspLocation[]> {
  if (!path || !isLspActiveForPath(path)) return []
  if (typeof api?.lsp?.references !== 'function') return []
  try {
    const line0 = Math.max(0, Math.floor(line || 1) - 1)
    const col0 = Math.max(0, Math.floor(col || 1) - 1)
    const res = await api.lsp.references(normalize(path), line0, col0)
    if (!Array.isArray(res)) return []
    return res
      .filter((loc) => loc && typeof loc.path === 'string' && loc.path.length > 0)
      .map((loc) => ({
        path: normalize(loc.path),
        line: Math.max(1, Math.floor(loc.line || 0) + 1),
        col: Math.max(1, Math.floor(loc.col || 0) + 1)
      }))
  } catch {
    return []
  }
}

/**
 * Requests Signature Help (`Mod+Shift+Space` / `(` / `,`) from the active LSP server.
 * Accepts 1-based editor `(line, col)`.
 */
export async function requestLspSignatureHelp(
  path: string,
  line: number,
  col: number
): Promise<LspSignatureHelp | null> {
  if (!path || !isLspActiveForPath(path)) return null
  if (typeof api?.lsp?.signatureHelp !== 'function') return null
  try {
    const line0 = Math.max(0, Math.floor(line || 1) - 1)
    const col0 = Math.max(0, Math.floor(col || 1) - 1)
    return await api.lsp.signatureHelp(normalize(path), line0, col0)
  } catch {
    return null
  }
}

/**
 * Requests Workspace Rename (`F2`) edits from the active LSP server.
 * Accepts 1-based editor `(line, col)`.
 */
export async function requestLspRename(
  path: string,
  line: number,
  col: number,
  newName: string
): Promise<LspWorkspaceEdit | null> {
  if (!path || !newName.trim() || !isLspActiveForPath(path)) return null
  if (typeof api?.lsp?.rename !== 'function') return null
  try {
    const line0 = Math.max(0, Math.floor(line || 1) - 1)
    const col0 = Math.max(0, Math.floor(col || 1) - 1)
    return await api.lsp.rename(normalize(path), line0, col0, newName.trim())
  } catch {
    return null
  }
}
