// Universal CodeMirror 6 Source Code editor mode with built-in standard linting,
// lightweight formatting, Code Outline rail, Git gutter diff indicators, and
// extension-driven declarative grammars & LSP intelligence.

import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type Completion,
  type CompletionContext,
  type CompletionResult
} from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  bracketMatching,
  codeFolding,
  foldAll,
  foldGutter,
  foldKeymap,
  foldService,
  indentOnInput,
  unfoldAll,
  type LanguageSupport
} from '@codemirror/language'
import {
  closeLintPanel,
  forceLinting,
  lintGutter,
  linter,
  nextDiagnostic,
  openLintPanel,
  previousDiagnostic,
  type Diagnostic
} from '@codemirror/lint'
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search'
import {
  Compartment,
  EditorState,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension
} from '@codemirror/state'
import {
  EditorView,
  GutterMarker,
  crosshairCursor,
  drawSelection,
  dropCursor,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection
} from '@codemirror/view'
import type { GitDiffLineMarker, LspDocumentSymbol } from '../../../../shared/api'
import { normalize } from '../../../../shared/paths'
import type { EditorSettings } from '../../../../shared/settings'
import { api, h } from '../../bridge'
import { svgIcon } from '../../icons'
import {
  applyMinimalDiff,
  applyMinimalDiffToState,
  baseThemeExtensions,
  clearFlashTimer,
  flashEffect,
  flashField,
  resolveLanguageForPath
} from '../cm-core'
import '../code-lint.css'
import { detectLanguageId, onExtensionGrammarsChanged } from '../languages'
import {
  computeSmartFoldRange,
  extractCodeSymbols,
  formatDocumentText,
  minifyDocumentText,
  runStandardLint,
  type OutlineSymbol,
  type OutlineSymbolKind
} from '../lint'
import { analyzeDocumentScope } from '../intelligence/scope-analyzer'
import { detectConfigFormat } from './preview/format-parsers'
import {
  changeLspDocument,
  closeLspDocument,
  getLspDiagnostics,
  getLspServerForPath,
  isLspActiveForPath,
  lspCompletionSource,
  lspDiagnosticsToCodeMirror,
  onLspStatusChanged,
  openLspDocument,
  requestLspDocumentSymbols,
  saveLspDocument,
  subscribeLspDiagnostics,
  type LspServerInfo
} from '../lsp-client'
import { createLanguageIntelligence } from '../intelligence'
import type {
  EditorModeContribution,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../modes'

// ── Shared git.showGutterIndicators watcher (single subscription, zero leaks) ─

let gitGutterEnabled = true
let gitGutterWatcherInit = false
const gitGutterSubs = new Set<(enabled: boolean) => void>()

function subscribeGitGutterSetting(cb: (enabled: boolean) => void): () => void {
  if (!gitGutterWatcherInit) {
    gitGutterWatcherInit = true
    try {
      if (typeof api?.settings?.get === 'function') {
        void api.settings
          .get()
          .then((s) => {
            const next = s?.effective?.git?.showGutterIndicators ?? true
            if (next !== gitGutterEnabled) {
              gitGutterEnabled = next
              for (const fn of gitGutterSubs) fn(gitGutterEnabled)
            }
          })
          .catch(() => {})
      }
      if (typeof api?.settings?.onChange === 'function') {
        api.settings.onChange((s) => {
          const next = s?.effective?.git?.showGutterIndicators ?? true
          if (next !== gitGutterEnabled) {
            gitGutterEnabled = next
            for (const fn of gitGutterSubs) fn(gitGutterEnabled)
          }
        })
      }
    } catch {
      // Ignore in headless/test environments
    }
  }
  gitGutterSubs.add(cb)
  return () => {
    gitGutterSubs.delete(cb)
  }
}

// ── Git Diff Gutter Markers ──────────────────────────────────────────────────

class GitDiffGutterMarker extends GutterMarker {
  constructor(readonly kind: 'added' | 'modified' | 'deleted') {
    super()
  }

  override eq(other: GutterMarker): boolean {
    return other instanceof GitDiffGutterMarker && other.kind === this.kind
  }

  override toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = `cm-git-gutter-bar cm-git-gutter-${this.kind}`
    el.title =
      this.kind === 'added'
        ? 'Added line (Git)'
        : this.kind === 'modified'
          ? 'Modified line (Git)'
          : 'Deleted lines below (Git)'
    return el
  }
}

const MARKER_ADDED = new GitDiffGutterMarker('added')
const MARKER_MODIFIED = new GitDiffGutterMarker('modified')
const MARKER_DELETED = new GitDiffGutterMarker('deleted')

const setGitGutterEffect = StateEffect.define<GitDiffLineMarker[]>()

const gitGutterField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    if (tr.docChanged) set = set.map(tr.changes)
    for (const e of tr.effects) {
      if (!e.is(setGitGutterEffect)) continue
      if (e.value.length === 0) {
        set = RangeSet.empty
        continue
      }
      const doc = tr.state.doc
      // Deduplicate by 1-based line (priority: modified > added > deleted)
      const byLine = new Map<number, 'added' | 'modified' | 'deleted'>()
      for (const m of e.value) {
        const ln = Math.max(1, Math.min(Math.floor(m.line || 1), doc.lines))
        const prev = byLine.get(ln)
        if (!prev || m.kind === 'modified' || (prev === 'deleted' && m.kind === 'added')) {
          byLine.set(ln, m.kind)
        }
      }
      const sortedLines = [...byLine.keys()].sort((a, b) => a - b)
      const builder = new RangeSetBuilder<GutterMarker>()
      for (const ln of sortedLines) {
        const kind = byLine.get(ln)!
        const from = doc.line(ln).from
        const marker =
          kind === 'added' ? MARKER_ADDED : kind === 'modified' ? MARKER_MODIFIED : MARKER_DELETED
        builder.add(from, from, marker)
      }
      set = builder.finish()
    }
    return set
  }
})

const gitGutterExtension: Extension = [
  gitGutterField,
  gutter({
    class: 'cm-git-gutter',
    markers: (v) => v.state.field(gitGutterField)
  })
]

// ── Outline Helpers ──────────────────────────────────────────────────────────

const KIND_BADGE: Record<OutlineSymbolKind, string> = {
  function: 'fn',
  class: 'cls',
  interface: 'int',
  type: 'typ',
  section: 'sec',
  key: 'key'
}

function mapLspSymbolKind(rawKind: string): OutlineSymbolKind {
  const k = rawKind.toLowerCase()
  if (k.includes('function') || k.includes('method') || k.includes('constructor')) return 'function'
  if (k.includes('class') || k.includes('struct')) return 'class'
  if (k.includes('interface') || k.includes('trait')) return 'interface'
  if (k.includes('enum') || k.includes('type')) return 'type'
  if (k.includes('module') || k.includes('namespace') || k.includes('package')) return 'section'
  return 'key'
}

function fromLspSymbols(list: readonly LspDocumentSymbol[]): OutlineSymbol[] {
  return list.map((s) => ({
    name: s.name,
    kind: mapLspSymbolKind(s.kind),
    line: Math.max(1, Math.floor(s.line || 1)),
    col: Math.max(1, Math.floor(s.col || 1)),
    depth: 0,
    detail: s.detail
  }))
}

// ── Local Scope & Builtin Autocompletion (zero external LSP required) ────────

const LANG_COMPLETION_BUILTINS: Record<string, readonly { label: string; type: string; detail?: string }[]> = {
  powershell: [
    { label: 'Get-ChildItem', type: 'function', detail: 'cmdlet' },
    { label: 'Get-Content', type: 'function', detail: 'cmdlet' },
    { label: 'Set-Content', type: 'function', detail: 'cmdlet' },
    { label: 'Where-Object', type: 'function', detail: 'cmdlet' },
    { label: 'Select-Object', type: 'function', detail: 'cmdlet' },
    { label: 'ForEach-Object', type: 'function', detail: 'cmdlet' },
    { label: 'Invoke-RestMethod', type: 'function', detail: 'cmdlet' },
    { label: 'Invoke-WebRequest', type: 'function', detail: 'cmdlet' },
    { label: 'Test-Path', type: 'function', detail: 'cmdlet' },
    { label: 'Join-Path', type: 'function', detail: 'cmdlet' },
    { label: 'Resolve-Path', type: 'function', detail: 'cmdlet' },
    { label: 'New-Item', type: 'function', detail: 'cmdlet' },
    { label: 'Remove-Item', type: 'function', detail: 'cmdlet' },
    { label: 'Copy-Item', type: 'function', detail: 'cmdlet' },
    { label: 'Move-Item', type: 'function', detail: 'cmdlet' },
    { label: 'Start-Process', type: 'function', detail: 'cmdlet' },
    { label: 'Get-Process', type: 'function', detail: 'cmdlet' },
    { label: 'Stop-Process', type: 'function', detail: 'cmdlet' },
    { label: 'Write-Output', type: 'function', detail: 'cmdlet' },
    { label: 'Write-Warning', type: 'function', detail: 'cmdlet' },
    { label: 'Write-Error', type: 'function', detail: 'cmdlet' },
    { label: 'Write-Verbose', type: 'function', detail: 'cmdlet' },
    { label: 'ConvertFrom-Json', type: 'function', detail: 'cmdlet' },
    { label: 'ConvertTo-Json', type: 'function', detail: 'cmdlet' },
    { label: 'Set-StrictMode', type: 'function', detail: 'cmdlet' },
    { label: '$ErrorActionPreference', type: 'variable', detail: 'preference' },
    { label: '$PSScriptRoot', type: 'variable', detail: 'automatic' },
    { label: '$PSVersionTable', type: 'variable', detail: 'automatic' },
    { label: '$LASTEXITCODE', type: 'variable', detail: 'automatic' },
    { label: '$PSItem', type: 'variable', detail: 'pipeline' },
    { label: '-ErrorAction', type: 'property', detail: 'parameter' },
    { label: '-Encoding', type: 'property', detail: 'parameter' },
    { label: '-Recurse', type: 'property', detail: 'switch' },
    { label: '-Force', type: 'property', detail: 'switch' },
    { label: '-Path', type: 'property', detail: 'parameter' }
  ],
  bat: [
    { label: '@echo off', type: 'keyword', detail: 'quiet' },
    { label: 'setlocal EnableDelayedExpansion', type: 'keyword', detail: 'scope' },
    { label: 'endlocal', type: 'keyword', detail: 'scope' },
    { label: 'errorlevel', type: 'keyword', detail: 'exit code' },
    { label: '%ERRORLEVEL%', type: 'variable', detail: 'exit code' },
    { label: '%~dp0', type: 'variable', detail: 'script dir' },
    { label: 'robocopy', type: 'function', detail: 'command' },
    { label: 'findstr', type: 'function', detail: 'command' },
    { label: 'where', type: 'function', detail: 'command' },
    { label: 'goto :eof', type: 'keyword', detail: 'return' }
  ],
  dockerfile: [
    { label: 'FROM', type: 'keyword', detail: 'base image' },
    { label: 'WORKDIR', type: 'keyword', detail: 'working dir' },
    { label: 'COPY', type: 'keyword', detail: 'copy files' },
    { label: 'RUN', type: 'keyword', detail: 'execute' },
    { label: 'ENV', type: 'keyword', detail: 'env var' },
    { label: 'ARG', type: 'keyword', detail: 'build arg' },
    { label: 'EXPOSE', type: 'keyword', detail: 'port' },
    { label: 'ENTRYPOINT', type: 'keyword', detail: 'entrypoint' },
    { label: 'CMD', type: 'keyword', detail: 'default cmd' },
    { label: 'HEALTHCHECK', type: 'keyword', detail: 'probe' },
    { label: 'USER', type: 'keyword', detail: 'runtime user' }
  ],
  sql: [
    { label: 'SELECT', type: 'keyword' },
    { label: 'FROM', type: 'keyword' },
    { label: 'WHERE', type: 'keyword' },
    { label: 'LEFT JOIN', type: 'keyword' },
    { label: 'INNER JOIN', type: 'keyword' },
    { label: 'GROUP BY', type: 'keyword' },
    { label: 'ORDER BY', type: 'keyword' },
    { label: 'HAVING', type: 'keyword' },
    { label: 'IS NULL', type: 'keyword' },
    { label: 'IS NOT NULL', type: 'keyword' },
    { label: 'COALESCE', type: 'function' },
    { label: 'CREATE TABLE', type: 'keyword' }
  ]
}

function localScopeCompletionSource(
  getPath: () => string,
  getLangId: () => string
): (ctx: CompletionContext) => CompletionResult | null {
  return (context: CompletionContext): CompletionResult | null => {
    const langId = getLangId()
    const tokenRe =
      langId === 'powershell'
        ? /[$@-]?[A-Za-z_][A-Za-z0-9_:-]*/
        : langId === 'bat'
          ? /[%!:@]?[A-Za-z_~][A-Za-z0-9_.-]*/
          : /[A-Za-z_$][A-Za-z0-9_$-]*/
    const word = context.matchBefore(tokenRe)
    if (!word) return null
    if (!context.explicit && word.text.length < 2) return null

    const analysis = analyzeDocumentScope(context.state, langId, getPath())
    const seen = new Set<string>()
    const options: Completion[] = []

    const pushOpt = (label: string, type: string, detail?: string, boost = 0): void => {
      const k = label.toLowerCase()
      if (seen.has(k) || label === word.text) return
      seen.add(k)
      options.push({ label, type, detail, boost })
    }

    for (const b of analysis.bindings) {
      const prefix =
        langId === 'powershell' && (b.kind === 'variable' || b.kind === 'parameter')
          ? '$'
          : langId === 'bat' && b.kind === 'label'
            ? ':'
            : ''
      const label = `${prefix}${b.name}`
      const cmType =
        b.kind === 'function' || b.kind === 'method'
          ? 'function'
          : b.kind === 'class' || b.kind === 'struct'
            ? 'class'
            : b.kind === 'interface' || b.kind === 'type' || b.kind === 'enum'
              ? 'type'
              : b.kind === 'constant'
                ? 'constant'
                : b.kind === 'config-key' || b.kind === 'property'
                  ? 'property'
                  : 'variable'
      pushOpt(label, cmType, b.typeAnnotation ?? b.kind, 2)
    }

    for (const bi of LANG_COMPLETION_BUILTINS[langId] ?? []) {
      pushOpt(bi.label, bi.type, bi.detail, 1)
    }

    if (options.length === 0) return null
    return {
      from: word.from,
      options,
      validFor: tokenRe
    }
  }
}

function formatEncodingLabel(doc: { encoding?: string; bom: boolean; probe?: { metadata?: Record<string, string | number | boolean> } | null }): string {
  const raw = (doc.encoding || (typeof doc.probe?.metadata?.encoding === 'string' ? doc.probe.metadata.encoding : '') || 'utf-8').toLowerCase()
  const base =
    raw === 'utf-16le'
      ? 'UTF-16 LE'
      : raw === 'utf-16be'
        ? 'UTF-16 BE'
        : raw === 'utf-8'
          ? 'UTF-8'
          : raw.toUpperCase()
  return doc.bom ? `${base} BOM` : base
}

interface StashedCodeState {
  editorState: EditorState
  scrollTop: number
  scrollLeft: number
  wordWrap: boolean
  wordWrapOverridden: boolean
  outlineOpen: boolean
  outlineOverridden: boolean
  languageName: string
}

export function createCodeMode(ctx: ModeHostContext): EditorModeInstance {
  const themeSlot = new Compartment()
  const langSlot = new Compartment()
  const lineNumbersSlot = new Compartment()
  const wrapSlot = new Compartment()
  const lintSlot = new Compartment()
  const gitGutterSlot = new Compartment()

  let disposed = false
  let view: EditorView | null = null
  let wrapperEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null
  let stashedState: EditorState | null = null
  let scrollTop = 0
  let scrollLeft = 0
  let pendingGoto: { line: number; col: number } | null = null

  let currentSettings: EditorSettings = ctx.settings()
  let currentDark = ctx.isDark()
  let wordWrap = currentSettings.wordWrap
  let wordWrapOverridden = false
  let outlineOpen = !!currentSettings.codeOutline
  let outlineOverridden = false

  let languageName = 'Plain Text'
  let languageId = detectLanguageId(ctx.doc.path, (ctx.doc.text ?? '').split('\n', 1)[0])
  let loadedLangPath = ''
  let loadedSupport: LanguageSupport | null = null

  // Optional in-place Structured Config Inspector overlay (defaults to crisp Code editor!)
  let inspectorOpen = false
  let inspectorHostEl: HTMLDivElement | null = null
  let inspectorPanel: { update: (text: string) => void; destroy: () => void } | null = null
  let inspectorBtn: HTMLButtonElement | null = null

  let currentText = ctx.doc.text ?? ''
  let savedText = ctx.doc.savedText ?? currentText
  let savedEol: '\n' | '\r\n' | '\r' = ctx.doc.eol

  const intelligence = createLanguageIntelligence({
    modeKind: 'code',
    manageLinter: false,
    getPath: () => ctx.doc.path,
    getLanguageId: () => languageId,
    getRoot: () => ctx.root(),
    getSettings: () => currentSettings,
    isDark: () => currentDark,
    openFile: (path, opts) => ctx.openFile(path, opts),
    openExternal: (url) => ctx.openExternal(url),
    notify: (msg, kind) => ctx.notify(msg, kind)
  })

  // Lint & LSP state
  let errorCount = 0
  let warningCount = 0
  let cachedBuiltinDiags: Diagnostic[] = []
  let builtinLintDirty = true
  let activeLspPath = ''
  let activeLspServer: LspServerInfo | null = null
  let unsubLspDiag: (() => void) | null = null
  let unsubLspStatus: (() => void) | null = null
  let unsubGrammars: (() => void) | null = null
  let unsubGitGutter: (() => void) | null = null

  // Outline state
  let outlineSymbols: OutlineSymbol[] = []
  let outlineFromLsp = false
  let outlineFilter = ''
  let outlineTimer: ReturnType<typeof setTimeout> | null = null
  let outlineListEl: HTMLElement | null = null
  let outlineCountEl: HTMLElement | null = null
  let outlineSourceEl: HTMLElement | null = null
  let outlineRowEls = new Map<number, HTMLButtonElement>()
  let activeOutlineLine = -1

  // Chrome elements
  let wrapBtn: HTMLButtonElement | null = null
  let outlineBtn: HTMLButtonElement | null = null
  let statusProblemsBtn: HTMLButtonElement | null = null
  let statusLspEl: HTMLSpanElement | null = null
  let statusPosEl: HTMLSpanElement | null = null
  let statusIndentEl: HTMLSpanElement | null = null
  let statusEolBtn: HTMLButtonElement | null = null
  let statusEncEl: HTMLSpanElement | null = null
  let statusLangEl: HTMLSpanElement | null = null

  const isDirty = (): boolean => currentText !== savedText || ctx.doc.eol !== savedEol

  function isRealFilePath(path: string): boolean {
    return !!path && !ctx.doc.untitled && !path.startsWith('untitled:') && !path.startsWith('diff:')
  }

  // ── Lint source combining Built-in Standard Lint + Extension LSP ───────────

  function computeMergedDiagnostics(state: EditorState): Diagnostic[] {
    const path = ctx.doc.path
    const runBuiltin = currentSettings.lintEnabled

    let builtinDiags: Diagnostic[] = []
    if (runBuiltin) {
      if (currentSettings.lintOnType || builtinLintDirty) {
        cachedBuiltinDiags = runStandardLint(state, path, languageId)
        builtinLintDirty = false
      }
      builtinDiags = cachedBuiltinDiags
    } else {
      cachedBuiltinDiags = []
    }

    const lspDiags =
      currentSettings.lspEnabled && isRealFilePath(path)
        ? lspDiagnosticsToCodeMirror(state, getLspDiagnostics(path))
        : []

    let merged: Diagnostic[]
    if (lspDiags.length === 0) {
      merged = builtinDiags
    } else if (builtinDiags.length === 0) {
      merged = lspDiags
    } else {
      // Deduplicate: suppress generic Lezer syntax errors on lines where LSP reports diagnostics.
      const lspErrorLines = new Set<number>()
      const lspAllLines = new Set<number>()
      for (const d of lspDiags) {
        const ln = state.doc.lineAt(Math.min(d.from, state.doc.length)).number
        lspAllLines.add(ln)
        if (d.severity === 'error' || d.severity === 'warning') {
          lspErrorLines.add(ln)
        }
      }
      const filteredBuiltin = builtinDiags.filter((d) => {
        if (d.source === 'git') return true
        const ln = state.doc.lineAt(Math.min(d.from, state.doc.length)).number
        if (d.source === 'syntax' && (lspErrorLines.has(ln) || lspErrorLines.has(ln - 1) || lspErrorLines.has(ln + 1))) {
          return false
        }
        if (lspAllLines.has(ln) && lspDiags.some((l) => l.message === d.message)) {
          return false
        }
        return true
      })
      merged = [...lspDiags, ...filteredBuiltin].sort((a, b) => a.from - b.from || a.to - b.to)
    }

    let errs = 0
    let warns = 0
    for (const d of merged) {
      if (d.severity === 'error') errs++
      else if (d.severity === 'warning') warns++
    }
    errorCount = errs
    warningCount = warns
    updateProblemsBadge()
    return merged
  }

  function buildLintExtensions(): Extension {
    const active = currentSettings.lintEnabled || (currentSettings.lspEnabled && isLspActiveForPath(ctx.doc.path))
    if (!active) {
      errorCount = 0
      warningCount = 0
      updateProblemsBadge()
      return []
    }
    return [
      linter((v) => computeMergedDiagnostics(v.state), {
        delay: currentSettings.lintOnType ? 420 : 1200,
        // Pretty Diagnostic Cards are rendered by `intelligenceHoverExtension`
        tooltipFilter: () => []
      }),
      lintGutter()
    ]
  }

  function triggerLintNow(recomputeBuiltin = true): void {
    if (recomputeBuiltin) builtinLintDirty = true
    if (!view || disposed) return
    const active = currentSettings.lintEnabled || (currentSettings.lspEnabled && isLspActiveForPath(ctx.doc.path))
    if (active) {
      forceLinting(view)
    }
  }

  // ── Git Diff Gutter ────────────────────────────────────────────────────────

  function refreshGitGutter(): void {
    if (disposed || !view) return
    if (!gitGutterEnabled || !isRealFilePath(ctx.doc.path)) {
      view.dispatch({ effects: setGitGutterEffect.of([]) })
      return
    }
    const targetPath = ctx.doc.path
    if (typeof api?.git?.gutterDiff !== 'function') return
    void api.git
      .gutterDiff(targetPath)
      .then((markers) => {
        if (disposed || !view || ctx.doc.path !== targetPath || !gitGutterEnabled) return
        view.dispatch({ effects: setGitGutterEffect.of(Array.isArray(markers) ? markers : []) })
      })
      .catch(() => {})
  }

  // ── Extension LSP Lifecycle ────────────────────────────────────────────────

  function teardownLsp(): void {
    unsubLspDiag?.()
    unsubLspDiag = null
    if (activeLspPath) {
      closeLspDocument(activeLspPath)
      activeLspPath = ''
    }
    activeLspServer = null
    updateLspPill()
  }

  function syncLspSession(): void {
    const path = ctx.doc.path
    if (!currentSettings.lspEnabled || !isRealFilePath(path)) {
      teardownLsp()
      return
    }
    const norm = normalize(path)
    if (activeLspPath && activeLspPath !== norm) {
      teardownLsp()
    }
    if (activeLspPath === norm && activeLspServer) {
      updateLspPill()
      return
    }

    unsubLspDiag?.()
    unsubLspDiag = subscribeLspDiagnostics(norm, () => {
      if (disposed) return
      triggerLintNow(false)
    })

    const lang = languageId
    const text = instance.getText()
    const root = ctx.root()
    void openLspDocument(root, norm, lang, text, currentSettings.lspEnabled).then((server) => {
      if (disposed || normalize(ctx.doc.path) !== norm) {
        if (server) closeLspDocument(norm)
        return
      }
      if (!server) {
        activeLspPath = ''
        activeLspServer = null
        updateLspPill()
        return
      }
      activeLspPath = norm
      activeLspServer = server
      updateLspPill()
      // Ensure lint extension is enabled if user had lintEnabled=false but lspEnabled=true
      if (view && !currentSettings.lintEnabled) {
        view.dispatch({ effects: lintSlot.reconfigure(buildLintExtensions()) })
      }
      triggerLintNow(false)
      if (outlineOpen) scheduleOutlineRefresh(true)
    })
  }

  // ── Code Outline Right Rail ────────────────────────────────────────────────

  function scheduleOutlineRefresh(immediate = false): void {
    if (!outlineOpen || !slots) return
    if (outlineTimer !== null) {
      globalThis.clearTimeout(outlineTimer)
      outlineTimer = null
    }
    if (immediate) {
      void refreshOutlineNow()
      return
    }
    outlineTimer = globalThis.setTimeout(() => {
      outlineTimer = null
      void refreshOutlineNow()
    }, 240)
  }

  async function refreshOutlineNow(): Promise<void> {
    if (disposed || !outlineOpen || !view) return
    const state = view.state
    const targetPath = ctx.doc.path

    let syms: OutlineSymbol[] = []
    let usedLsp = false

    if (currentSettings.lspEnabled && isRealFilePath(targetPath) && isLspActiveForPath(targetPath)) {
      const lspSyms = await requestLspDocumentSymbols(targetPath)
      if (disposed || !outlineOpen || ctx.doc.path !== targetPath) return
      if (lspSyms.length > 0) {
        syms = fromLspSymbols(lspSyms)
        usedLsp = true
      }
    }

    if (syms.length === 0) {
      syms = extractCodeSymbols(view?.state ?? state, languageId)
      usedLsp = false
    }

    outlineSymbols = syms
    outlineFromLsp = usedLsp
    renderOutlineItems()
    if (view) {
      const curLine = view.state.doc.lineAt(view.state.selection.main.head).number
      updateActiveOutlineItem(curLine)
    }
  }

  function updateActiveOutlineItem(cursorLine: number): void {
    if (!outlineOpen || outlineSymbols.length === 0) return
    let active = -1
    for (const s of outlineSymbols) {
      if (s.line <= cursorLine) active = s.line
      else break
    }
    if (active === -1) active = outlineSymbols[0].line
    if (active === activeOutlineLine) return

    const prev = outlineRowEls.get(activeOutlineLine)
    if (prev) prev.classList.remove('is-active')
    activeOutlineLine = active
    const cur = outlineRowEls.get(active)
    if (cur) {
      cur.classList.add('is-active')
      cur.scrollIntoView({ block: 'nearest' })
    }
  }

  function renderOutlineItems(): void {
    if (!outlineListEl || !outlineCountEl) return
    outlineCountEl.textContent = String(outlineSymbols.length)
    if (outlineSourceEl) {
      outlineSourceEl.hidden = !outlineFromLsp
    }

    outlineListEl.replaceChildren()
    outlineRowEls.clear()

    const q = outlineFilter.trim().toLowerCase()
    const visible = q
      ? outlineSymbols.filter((s) => s.name.toLowerCase().includes(q))
      : outlineSymbols

    if (visible.length === 0) {
      outlineListEl.append(
        h(
          'div',
          'code-outline-empty',
          outlineSymbols.length === 0 ? 'No symbols in file' : 'No matching symbols'
        )
      )
      return
    }

    for (const sym of visible) {
      const btn = h('button', 'code-outline-item')
      btn.type = 'button'
      btn.style.setProperty('--indent', String(Math.min(3, Math.max(0, sym.depth))))
      if (sym.line === activeOutlineLine) btn.classList.add('is-active')
      btn.title = sym.detail
        ? `${sym.name} (${sym.detail}) — Line ${sym.line}`
        : `${sym.name} — Line ${sym.line}`

      const badge = h('span', `code-outline-kind code-outline-kind-${sym.kind}`, KIND_BADGE[sym.kind])
      const text = h('span', 'code-outline-text', sym.name)
      const lnEl = h('span', 'code-outline-line', String(sym.line))
      btn.append(badge, text, lnEl)

      btn.addEventListener('click', () => {
        if (view) applyGoto(view, sym.line, sym.col)
      })
      if (!outlineRowEls.has(sym.line)) outlineRowEls.set(sym.line, btn)
      outlineListEl.append(btn)
    }
  }

  function mountOutlineRail(): void {
    if (!slots) return
    if (!outlineOpen) {
      slots.rail.hidden = true
      slots.rail.replaceChildren()
      outlineListEl = null
      outlineCountEl = null
      outlineSourceEl = null
      outlineRowEls.clear()
      return
    }

    const panel = h('aside', 'code-outline')
    panel.setAttribute('aria-label', 'Code Outline')

    const head = h('div', 'code-outline-head')
    const titleWrap = h('div', 'code-outline-title-wrap')
    titleWrap.append(svgIcon('outline', 'ic-xs'), h('span', 'code-outline-title', 'Outline'))
    outlineCountEl = h('span', 'code-outline-count', '0')
    outlineSourceEl = h('span', 'code-outline-source', 'LSP')
    outlineSourceEl.hidden = !outlineFromLsp
    titleWrap.append(outlineCountEl, outlineSourceEl)

    const closeBtn = h('button', 'code-outline-close')
    closeBtn.type = 'button'
    closeBtn.title = 'Hide Outline'
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => toggleOutline(false))

    head.append(titleWrap, closeBtn)

    const searchWrap = h('div', 'code-outline-search')
    const filterInput = h('input', 'code-outline-filter')
    filterInput.setAttribute('data-own-keys', '1')
    filterInput.type = 'search'
    filterInput.placeholder = 'Filter symbols…'
    filterInput.value = outlineFilter
    filterInput.addEventListener('input', () => {
      outlineFilter = filterInput.value
      renderOutlineItems()
    })
    searchWrap.append(svgIcon('search', 'ic-xs'), filterInput)

    outlineListEl = h('div', 'code-outline-list')
    outlineListEl.setAttribute('role', 'navigation')

    panel.append(head, searchWrap, outlineListEl)
    slots.rail.replaceChildren(panel)
    slots.rail.hidden = false
    scheduleOutlineRefresh(true)
  }

  function toggleOutline(force?: boolean): void {
    const next = force !== undefined ? force : !outlineOpen
    if (next === outlineOpen && (!slots || slots.rail.hidden === !next)) return
    outlineOpen = next
    outlineOverridden = true
    if (outlineBtn) {
      outlineBtn.setAttribute('aria-pressed', String(outlineOpen))
      outlineBtn.title = outlineOpen ? 'Hide Code Outline' : 'Show Code Outline'
    }
    mountOutlineRail()
    ctx.onCommandsChange()
  }

  // ── Commands: Format, Problems, Go to Definition ───────────────────────────

  function formatDocument(silent = false): boolean {
    if (!view) return false
    const text = view.state.doc.toString()
    const tabSize = Math.max(1, Math.min(8, Math.round(currentSettings.tabSize || 2)))
    const res = formatDocumentText(text, languageId, tabSize)
    if ('error' in res) {
      if (!silent) ctx.notify(res.error, 'warn')
      return false
    }
    if (!res.changed) {
      if (!silent) ctx.notify('Document is already formatted', 'info')
      return true
    }
    const selHead = Math.min(view.state.selection.main.head, res.formatted.length)
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: res.formatted },
      selection: { anchor: selHead }
    })
    triggerLintNow(true)
    if (outlineOpen) scheduleOutlineRefresh(true)
    if (!silent) ctx.notify('Document formatted', 'success')
    return true
  }

  function minifyDocument(): boolean {
    if (!view) return false
    const text = view.state.doc.toString()
    const res = minifyDocumentText(text, languageId)
    if ('error' in res) {
      ctx.notify(res.error, 'warn')
      return false
    }
    if (!res.changed) {
      ctx.notify('Document is already minified', 'info')
      return true
    }
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: res.minified },
      selection: { anchor: 0 }
    })
    triggerLintNow(true)
    if (outlineOpen) scheduleOutlineRefresh(true)
    ctx.notify('Document minified', 'success')
    return true
  }

  function closeInspectorOverlay(): void {
    inspectorPanel?.destroy()
    inspectorPanel = null
    if (inspectorHostEl) {
      inspectorHostEl.remove()
      inspectorHostEl = null
    }
    if (view) view.dom.style.display = ''
    inspectorOpen = false
    if (inspectorBtn) inspectorBtn.setAttribute('aria-pressed', 'false')
  }

  async function toggleConfigInspector(force?: boolean): Promise<void> {
    const fmt = detectConfigFormat(ctx.doc.path, languageId)
    if (!fmt) return
    const next = force !== undefined ? force : !inspectorOpen
    if (!next) {
      closeInspectorOverlay()
      view?.focus()
      return
    }
    if (!wrapperEl) return
    inspectorOpen = true
    if (inspectorBtn) inspectorBtn.setAttribute('aria-pressed', 'true')
    const mod = await import('./preview/config-inspector')
    if (disposed || !inspectorOpen || !wrapperEl) return
    if (view) view.dom.style.display = 'none'
    const panelHost = h('div', 'ed-code-inspector-host')
    inspectorHostEl = panelHost
    wrapperEl.append(panelHost)
    inspectorPanel = mod.mountConfigInspectorPanel(panelHost, instance.getText(), fmt, {
      notify: (msg, kind) => ctx.notify(msg, kind),
      onRevealLine: (line) => {
        closeInspectorOverlay()
        if (view) applyGoto(view, line, 1)
      }
    })
  }

  function nextProblem(): boolean {
    if (!view) return false
    const moved = nextDiagnostic(view)
    if (!moved) {
      ctx.notify('No problems in current file', 'info')
    }
    view.focus()
    return true
  }

  function toggleProblems(): boolean {
    if (!view) return false
    const isOpen = !!view.dom.querySelector('.cm-panel-lint')
    if (isOpen) {
      closeLintPanel(view)
    } else {
      triggerLintNow(true)
      openLintPanel(view)
    }
    return true
  }

  function gotoDefinition(): boolean {
    if (!view) return false
    void intelligence.goToDefinition(view)
    return true
  }

  // ── CodeMirror Extension Assembly ──────────────────────────────────────────

  function lineNumberExtensions(show: boolean): Extension {
    if (!show) return []
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      foldGutter({
        markerDOM(open) {
          const el = document.createElement('span')
          el.className = `cm-fold-marker ${open ? 'open' : 'closed'}`
          el.textContent = open ? '▾' : '▸'
          return el
        }
      })
    ]
  }

  function buildExtensions(): Extension[] {
    return [
      highlightSpecialChars(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      EditorState.languageData.of(() => [
        { autocomplete: lspCompletionSource(() => ctx.doc.path, () => currentSettings.lspEnabled) },
        { autocomplete: localScopeCompletionSource(() => ctx.doc.path, () => languageId) }
      ]),
      foldService.of((state, lineStart, lineEnd) =>
        computeSmartFoldRange(state, lineStart, lineEnd, languageId)
      ),
      intelligence.extension,
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      codeFolding(),
      search({ top: true }),
      flashField,
      gitGutterSlot.of(gitGutterEnabled ? gitGutterExtension : []),
      lintSlot.of(buildLintExtensions()),
      themeSlot.of(baseThemeExtensions(currentDark, currentSettings)),
      lineNumbersSlot.of(lineNumberExtensions(currentSettings.lineNumbers)),
      wrapSlot.of(wordWrap ? EditorView.lineWrapping : []),
      langSlot.of(loadedSupport ?? []),
      keymap.of([
        {
          key: 'F12',
          run: () => gotoDefinition()
        },
        {
          key: 'F8',
          run: () => nextProblem()
        },
        {
          key: 'Shift-F8',
          run: (v) => previousDiagnostic(v)
        },
        {
          key: 'Alt-Shift-f',
          run: () => formatDocument()
        },
        {
          key: 'Mod-Shift-m',
          run: () => toggleProblems()
        },
        ...completionKeymap,
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        indentWithTab
      ]),
      EditorView.updateListener.of((u) => {
        if (disposed) return
        if (u.docChanged) {
          currentText = u.state.doc.toString()
          ctx.doc.text = currentText
          ctx.onDirtyChange(isDirty())
          if (currentSettings.lspEnabled && activeLspPath) {
            changeLspDocument(activeLspPath, currentText)
          }
          if (outlineOpen) scheduleOutlineRefresh(false)
        }
        if (u.selectionSet || u.docChanged) {
          updateStatusBar(u.state)
          ctx.onSelectionChange()
          if (outlineOpen) {
            const curLine = u.state.doc.lineAt(u.state.selection.main.head).number
            updateActiveOutlineItem(curLine)
          }
        }
      })
    ]
  }

  function ensureState(): EditorState {
    if (view) return view.state
    if (!stashedState) {
      stashedState = EditorState.create({
        doc: currentText,
        extensions: buildExtensions()
      })
    }
    return stashedState
  }

  function loadLanguageIfNeeded(force = false): void {
    const targetPath = ctx.doc.path
    if (!targetPath || (!force && targetPath === loadedLangPath)) return
    loadedLangPath = targetPath
    const firstLine = (view?.state.doc.line(1).text ?? currentText.split('\n', 1)[0]) || ''
    languageId = detectLanguageId(targetPath, firstLine)

    void resolveLanguageForPath(targetPath, firstLine).then((res) => {
      if (disposed || ctx.doc.path !== targetPath) return
      const curFirst = (view?.state.doc.line(1).text ?? currentText.split('\n', 1)[0]) || ''
      languageId = detectLanguageId(targetPath, curFirst)
      if (!res) {
        languageName = 'Plain Text'
        loadedSupport = null
        const effects = langSlot.reconfigure([])
        if (view) view.dispatch({ effects })
        else if (stashedState) stashedState = stashedState.update({ effects }).state
      } else {
        languageName = res.name
        loadedSupport = res.support
        const effects = langSlot.reconfigure(res.support)
        if (view) view.dispatch({ effects })
        else if (stashedState) stashedState = stashedState.update({ effects }).state
      }
      if (slots) renderToolbar(slots.toolbar)
      updateStatusBar(view?.state ?? stashedState ?? undefined)
      intelligence.reconfigure(view)
      triggerLintNow(true)
      syncLspSession()
      if (outlineOpen) scheduleOutlineRefresh(true)
    })
  }

  function toggleWrap(): void {
    wordWrap = !wordWrap
    wordWrapOverridden = true
    const effects = wrapSlot.reconfigure(wordWrap ? EditorView.lineWrapping : [])
    if (view) view.dispatch({ effects })
    else if (stashedState) stashedState = stashedState.update({ effects }).state
    if (wrapBtn) {
      wrapBtn.setAttribute('aria-pressed', String(wordWrap))
      wrapBtn.title = wordWrap ? 'Disable word wrap' : 'Enable word wrap'
    }
    ctx.onCommandsChange()
  }

  function toggleEol(): void {
    ctx.doc.eol = ctx.doc.eol === '\r\n' ? '\n' : '\r\n'
    if (statusEolBtn) statusEolBtn.textContent = formatEol(ctx.doc.eol)
    ctx.onDirtyChange(isDirty())
  }

  function formatEol(eol: '\n' | '\r\n' | '\r'): string {
    if (eol === '\r\n') return 'CRLF'
    if (eol === '\r') return 'CR'
    return 'LF'
  }

  function openInIde(): void {
    if (ctx.doc.untitled) return
    const sel = instance.getSelectionRange()
    const target = slots?.toolbar ?? wrapperEl ?? document.body
    target.dispatchEvent(
      new CustomEvent('byndery:open-in-ide', {
        bubbles: true,
        detail: {
          path: ctx.doc.path,
          line: sel?.startLine ?? 1,
          col: sel?.startCol ?? 1
        }
      })
    )
  }

  // ── Chrome: Toolbar & Status Bar ───────────────────────────────────────────

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()
    inspectorBtn = null

    if (detectConfigFormat(ctx.doc.path, languageId) !== null) {
      const insp = h('button', 'ed-tb-btn')
      insp.type = 'button'
      insp.setAttribute('aria-pressed', String(inspectorOpen))
      insp.title = 'Toggle Structured Config Inspector (Ctrl+E)'
      insp.append(svgIcon('table', 'ed-tb-ic'), h('span', '', 'Inspector'))
      insp.addEventListener('click', () => {
        void toggleConfigInspector()
      })
      inspectorBtn = insp
      toolbar.append(insp)
    }

    const outline = h('button', 'ed-tb-btn')
    outline.type = 'button'
    outline.setAttribute('aria-pressed', String(outlineOpen))
    outline.title = outlineOpen ? 'Hide Code Outline' : 'Show Code Outline'
    outline.append(svgIcon('outline', 'ed-tb-ic'), h('span', '', 'Outline'))
    outline.addEventListener('click', () => {
      toggleOutline()
      view?.focus()
    })
    outlineBtn = outline
    toolbar.append(outline)

    const fmt = h('button', 'ed-tb-btn')
    fmt.type = 'button'
    fmt.title = 'Format Document (Alt+Shift+F)'
    fmt.append(svgIcon('sparkle', 'ed-tb-ic'), h('span', '', 'Format'))
    fmt.addEventListener('click', () => {
      formatDocument()
      view?.focus()
    })
    toolbar.append(fmt)

    const wrap = h('button', 'ed-tb-btn')
    wrap.type = 'button'
    wrap.textContent = 'Wrap'
    wrap.setAttribute('aria-pressed', String(wordWrap))
    wrap.title = wordWrap ? 'Disable word wrap' : 'Enable word wrap'
    wrap.addEventListener('click', () => {
      toggleWrap()
      view?.focus()
    })
    wrapBtn = wrap
    toolbar.append(wrap)

    if (!ctx.doc.untitled) {
      const ide = h('button', 'ed-tb-btn')
      ide.type = 'button'
      ide.title = 'Open in External IDE'
      ide.append(svgIcon('external', 'ed-tb-ic'), h('span', '', 'IDE'))
      ide.addEventListener('click', () => openInIde())
      toolbar.append(ide)
    }
  }

  function updateProblemsBadge(): void {
    if (!statusProblemsBtn) return
    const lintOn = currentSettings.lintEnabled || (currentSettings.lspEnabled && isLspActiveForPath(ctx.doc.path))
    statusProblemsBtn.hidden = !lintOn
    if (!lintOn) return

    statusProblemsBtn.replaceChildren()
    if (errorCount === 0 && warningCount === 0) {
      statusProblemsBtn.append(h('span', 'ed-status-prob-ok', '✓ 0'))
      statusProblemsBtn.title = 'No problems detected — click to toggle Problems panel'
    } else {
      const errSpan = h('span', errorCount > 0 ? 'ed-status-prob-err' : '', `✕ ${errorCount}`)
      const warnSpan = h('span', warningCount > 0 ? 'ed-status-prob-warn' : '', `⚠ ${warningCount}`)
      statusProblemsBtn.append(errSpan, warnSpan)
      statusProblemsBtn.title = `${errorCount} error(s), ${warningCount} warning(s) — click to inspect Problems`
    }
  }

  function updateLspPill(): void {
    if (!statusLspEl) return
    const server = activeLspServer ?? getLspServerForPath(ctx.doc.path)
    if (!currentSettings.lspEnabled || !server) {
      statusLspEl.hidden = true
      statusLspEl.replaceChildren()
      return
    }
    statusLspEl.hidden = false
    statusLspEl.replaceChildren(
      h('span', 'ed-status-lsp-dot'),
      h('span', '', `LSP: ${server.label}`)
    )
    statusLspEl.title = `Language server active (${server.command})`
  }

  function renderStatusBar(status: HTMLElement, state: EditorState): void {
    status.replaceChildren()
    const wrap = h('div', 'ed-status-items')

    statusProblemsBtn = h('button', 'ed-status-item ed-status-problems')
    statusProblemsBtn.type = 'button'
    statusProblemsBtn.addEventListener('click', () => {
      if (!view) return
      const isOpen = !!view.dom.querySelector('.cm-panel-lint')
      if (!isOpen) {
        triggerLintNow(true)
        openLintPanel(view)
      } else if (errorCount + warningCount > 0) {
        nextDiagnostic(view)
      } else {
        closeLintPanel(view)
      }
      view.focus()
    })

    statusLspEl = h('span', 'ed-status-item ed-status-lsp')
    statusLspEl.hidden = true

    statusPosEl = h('span', 'ed-status-item ed-status-pos')
    statusIndentEl = h('span', 'ed-status-item')
    statusEolBtn = h('button', 'ed-status-item ed-status-btn')
    statusEolBtn.type = 'button'
    statusEolBtn.title = 'Switch line endings (LF / CRLF)'
    statusEolBtn.addEventListener('click', () => toggleEol())

    statusEncEl = h('span', 'ed-status-item')
    statusLangEl = h('span', 'ed-status-item ed-status-lang')

    wrap.append(
      statusProblemsBtn,
      statusLspEl,
      statusPosEl,
      statusIndentEl,
      statusEolBtn,
      statusEncEl,
      statusLangEl
    )
    status.append(wrap)
    updateProblemsBadge()
    updateLspPill()
    updateStatusBar(state)
  }

  function updateStatusBar(state?: EditorState): void {
    if (!statusPosEl || !statusIndentEl || !statusEolBtn || !statusEncEl || !statusLangEl) return
    if (state) {
      const sel = state.selection.main
      const headLine = state.doc.lineAt(sel.head)
      const col = sel.head - headLine.from + 1
      let posText = `Ln ${headLine.number}, Col ${col}`
      if (!sel.empty) {
        const chars = sel.to - sel.from
        const startL = state.doc.lineAt(sel.from).number
        const endPos =
          sel.to > sel.from && sel.to === state.doc.lineAt(sel.to).from ? sel.to - 1 : sel.to
        const endL = state.doc.lineAt(endPos).number
        const lineCount = endL - startL + 1
        posText += lineCount > 1 ? ` (${lineCount} lines, ${chars} chars)` : ` (${chars} selected)`
      }
      statusPosEl.textContent = posText
    }
    const tabSize = Math.max(1, Math.min(16, Math.round(currentSettings.tabSize || 4)))
    statusIndentEl.textContent = `Spaces: ${tabSize}`
    statusEolBtn.textContent = formatEol(ctx.doc.eol)
    statusEncEl.textContent = formatEncodingLabel(ctx.doc)
    statusLangEl.textContent = languageName
  }

  function applyGoto(v: EditorView, line: number, col: number): void {
    const doc = v.state.doc
    const clampedLine = Math.max(1, Math.min(line, doc.lines))
    const lineObj = doc.line(clampedLine)
    const pos = Math.min(lineObj.from + Math.max(0, col - 1), lineObj.to)
    v.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' })
    })
    v.focus()
  }

  // Subscribe to global grammar / LSP / git gutter updates
  unsubGrammars = onExtensionGrammarsChanged(() => {
    if (!disposed) loadLanguageIfNeeded(true)
  })
  unsubLspStatus = onLspStatusChanged(() => {
    if (!disposed) syncLspSession()
  })
  unsubGitGutter = subscribeGitGutterSetting((enabled) => {
    if (disposed) return
    const effects = gitGutterSlot.reconfigure(enabled ? gitGutterExtension : [])
    if (view) {
      view.dispatch({ effects })
      if (enabled) refreshGitGutter()
    } else if (stashedState) {
      stashedState = stashedState.update({ effects }).state
    }
  })

  const instance: EditorModeInstance = {
    modeId: 'code',

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()

      const state = ensureState()
      const container = h('div', 'ed-code-root')
      wrapperEl = container
      host.replaceChildren(container)

      view = new EditorView({
        parent: container,
        state
      })
      stashedState = null

      renderToolbar(nextSlots.toolbar)
      renderStatusBar(nextSlots.status, view.state)
      mountOutlineRail()
      loadLanguageIfNeeded()
      syncLspSession()
      refreshGitGutter()
      triggerLintNow(true)

      if (pendingGoto) {
        const target = pendingGoto
        pendingGoto = null
        applyGoto(view, target.line, target.col)
      } else if (scrollTop > 0 || scrollLeft > 0) {
        const targetTop = scrollTop
        const targetLeft = scrollLeft
        requestAnimationFrame(() => {
          if (!view || disposed) return
          view.scrollDOM.scrollTop = targetTop
          view.scrollDOM.scrollLeft = targetLeft
        })
      }
    },

    unmount(): void {
      closeInspectorOverlay()
      if (outlineTimer !== null) {
        globalThis.clearTimeout(outlineTimer)
        outlineTimer = null
      }
      if (view) {
        clearFlashTimer(view)
        scrollTop = view.scrollDOM.scrollTop
        scrollLeft = view.scrollDOM.scrollLeft
        // Clear transient flash decorations before stashing so inactive tabs never retain glow.
        stashedState = view.state.update({ effects: flashEffect.of([]) }).state
        view.destroy()
        view = null
      }
      if (wrapperEl) {
        wrapperEl.remove()
        wrapperEl = null
      }
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
      wrapBtn = null
      outlineBtn = null
      outlineListEl = null
      outlineCountEl = null
      outlineSourceEl = null
      outlineRowEls.clear()
      statusProblemsBtn = null
      statusLspEl = null
      statusPosEl = null
      statusIndentEl = null
      statusEolBtn = null
      statusEncEl = null
      statusLangEl = null
    },

    stashState(): unknown {
      if (view) {
        scrollTop = view.scrollDOM.scrollTop
        scrollLeft = view.scrollDOM.scrollLeft
        stashedState = view.state
      }
      return {
        editorState: ensureState(),
        scrollTop,
        scrollLeft,
        wordWrap,
        wordWrapOverridden,
        outlineOpen,
        outlineOverridden,
        languageName
      } satisfies StashedCodeState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedCodeState>
      if (s.editorState instanceof EditorState) {
        stashedState = s.editorState
        currentText = s.editorState.doc.toString()
        if (view) view.setState(s.editorState)
      }
      if (typeof s.scrollTop === 'number') scrollTop = s.scrollTop
      if (typeof s.scrollLeft === 'number') scrollLeft = s.scrollLeft
      if (typeof s.wordWrap === 'boolean') wordWrap = s.wordWrap
      if (typeof s.wordWrapOverridden === 'boolean') wordWrapOverridden = s.wordWrapOverridden
      if (typeof s.outlineOpen === 'boolean') outlineOpen = s.outlineOpen
      if (typeof s.outlineOverridden === 'boolean') outlineOverridden = s.outlineOverridden
      if (typeof s.languageName === 'string') languageName = s.languageName
      if (view) {
        const targetTop = scrollTop
        const targetLeft = scrollLeft
        requestAnimationFrame(() => {
          if (!view || disposed) return
          view.scrollDOM.scrollTop = targetTop
          view.scrollDOM.scrollLeft = targetLeft
        })
        mountOutlineRail()
        updateStatusBar(view.state)
      }
    },

    getText(): string {
      if (view) return view.state.doc.toString()
      if (stashedState) return stashedState.doc.toString()
      return currentText
    },

    applyExternalChange(text: string, opts?: { flash?: boolean }): void {
      savedText = text
      savedEol = ctx.doc.eol
      currentText = text
      ctx.doc.text = text
      ctx.doc.savedText = text

      if (view) {
        const res = applyMinimalDiff(view, text, opts?.flash ?? true)
        if (inspectorOpen) inspectorPanel?.update(text)
        if (currentSettings.autoReloadFollow && (res.added > 0 || res.removed > 0)) {
          const line = view.state.doc.line(Math.max(1, Math.min(res.firstLine, view.state.doc.lines)))
          view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
        }
        updateStatusBar(view.state)
        triggerLintNow(true)
        refreshGitGutter()
        if (outlineOpen) scheduleOutlineRefresh(true)
      } else if (stashedState) {
        stashedState = applyMinimalDiffToState(stashedState, text)
      }
      if (currentSettings.lspEnabled && activeLspPath) {
        changeLspDocument(activeLspPath, text)
      }
      ctx.onDirtyChange(false)
    },

    markSaved(text: string): void {
      savedText = text
      savedEol = ctx.doc.eol
      ctx.doc.savedText = text
      // Re-check language, LSP session, and toolbar actions (e.g. Open in IDE) after Save As.
      loadLanguageIfNeeded()
      if (slots) renderToolbar(slots.toolbar)
      currentText = instance.getText()
      ctx.onDirtyChange(isDirty())
      updateStatusBar(view?.state ?? stashedState ?? undefined)
      intelligence.reconfigure(view)
      triggerLintNow(true)
      refreshGitGutter()
      const normPath = normalize(ctx.doc.path)
      if (currentSettings.lspEnabled && activeLspPath && activeLspPath === normPath) {
        void saveLspDocument(activeLspPath, currentText)
      } else {
        syncLspSession()
      }
      if (outlineOpen) scheduleOutlineRefresh(true)
    },

    focus(): void {
      view?.focus()
    },

    goto(line: number, col = 1): void {
      if (view) {
        applyGoto(view, line, col)
      } else {
        pendingGoto = { line, col }
      }
    },

    getSelectionRange(): SelectionRangeInfo | null {
      const state = view?.state ?? stashedState
      if (!state) return null
      const sel = state.selection.main
      const doc = state.doc
      const startLineObj = doc.lineAt(sel.from)
      const endPos =
        !sel.empty && sel.to > sel.from && sel.to === doc.lineAt(sel.to).from ? sel.to - 1 : sel.to
      const endLineObj = doc.lineAt(endPos)
      return {
        startLine: startLineObj.number,
        endLine: endLineObj.number,
        startCol: sel.from - startLineObj.from + 1,
        endCol: sel.to - doc.lineAt(sel.to).from + 1,
        text: sel.empty ? '' : doc.sliceString(sel.from, sel.to),
        isEmpty: sel.empty
      }
    },

    getCommands(): ModeCommand[] {
      const cmds: ModeCommand[] = [
        {
          id: 'code.formatDocument',
          label: 'Format Document',
          category: 'Editor',
          shortcut: 'Alt+Shift+F',
          run: () => {
            formatDocument()
          }
        },
        {
          id: 'code.minifyDocument',
          label: 'Minify Document',
          category: 'Editor',
          run: () => {
            minifyDocument()
          }
        },
        {
          id: 'code.nextProblem',
          label: 'Go to Next Problem',
          category: 'Editor',
          shortcut: 'F8',
          run: () => {
            nextProblem()
          }
        },
        {
          id: 'code.toggleProblems',
          label: 'Toggle Problems Panel',
          category: 'Editor',
          shortcut: 'Mod+Shift+M',
          run: () => {
            toggleProblems()
          }
        },
        {
          id: 'code.toggleOutline',
          label: outlineOpen ? 'Hide Code Outline' : 'Show Code Outline',
          category: 'Editor',
          run: () => toggleOutline()
        },
        {
          id: 'code.gotoDefinition',
          label: 'Go to Definition',
          category: 'Editor',
          shortcut: 'F12',
          run: () => {
            gotoDefinition()
          }
        },
        {
          id: 'code.peekDefinition',
          label: 'Peek Definition',
          category: 'Editor',
          shortcut: 'Alt+F12',
          run: () => {
            if (view) void intelligence.peekDefinition(view)
          }
        },
        {
          id: 'code.peekReferences',
          label: 'Peek References',
          category: 'Editor',
          shortcut: 'Shift+F12',
          run: () => {
            if (view) void intelligence.peekReferences(view)
          }
        },
        {
          id: 'code.renameSymbol',
          label: 'Rename Symbol',
          category: 'Editor',
          shortcut: 'F2',
          run: () => {
            if (view) intelligence.renameSymbol(view)
          }
        },
        {
          id: 'code.quickFix',
          label: 'Quick Fix…',
          category: 'Editor',
          shortcut: 'Mod+.',
          run: () => {
            if (view) intelligence.quickFix(view)
          }
        },
        {
          id: 'code.toggleWrap',
          label: wordWrap ? 'Disable Word Wrap' : 'Enable Word Wrap',
          category: 'Editor',
          run: () => toggleWrap()
        },
        {
          id: 'code.find',
          label: 'Find & Replace in File',
          category: 'Editor',
          shortcut: 'Mod+F',
          run: () => {
            if (view) {
              openSearchPanel(view)
              view.focus()
            }
          }
        },
        {
          id: 'code.foldAll',
          label: 'Fold All Regions',
          category: 'Editor',
          run: () => {
            if (view) foldAll(view)
          }
        },
        {
          id: 'code.unfoldAll',
          label: 'Unfold All Regions',
          category: 'Editor',
          run: () => {
            if (view) unfoldAll(view)
          }
        },
        {
          id: 'code.toggleEol',
          label: ctx.doc.eol === '\r\n' ? 'Convert Line Endings to LF' : 'Convert Line Endings to CRLF',
          category: 'Editor',
          run: () => toggleEol()
        }
      ]
      if (!ctx.doc.untitled) {
        cmds.push({
          id: 'code.openInIde',
          label: 'Open File in External IDE',
          category: 'Editor',
          run: () => openInIde()
        })
      }
      return cmds
    },

    configure(settings: EditorSettings, dark: boolean): void {
      const prevWrapSetting = currentSettings.wordWrap
      const prevOutlineSetting = currentSettings.codeOutline
      const prevLintEnabled = currentSettings.lintEnabled
      const prevLintOnType = currentSettings.lintOnType
      const prevLspEnabled = currentSettings.lspEnabled

      currentSettings = settings
      currentDark = dark

      if (!wordWrapOverridden || prevWrapSetting !== settings.wordWrap) {
        wordWrap = settings.wordWrap
        wordWrapOverridden = false
      }
      if (!outlineOverridden || prevOutlineSetting !== settings.codeOutline) {
        outlineOpen = !!settings.codeOutline
        outlineOverridden = false
      }

      const effects = [
        themeSlot.reconfigure(baseThemeExtensions(dark, settings)),
        lineNumbersSlot.reconfigure(lineNumberExtensions(settings.lineNumbers)),
        wrapSlot.reconfigure(wordWrap ? EditorView.lineWrapping : []),
        intelligence.reconfigureEffect()
      ]

      if (
        prevLintEnabled !== settings.lintEnabled ||
        prevLintOnType !== settings.lintOnType ||
        prevLspEnabled !== settings.lspEnabled
      ) {
        effects.push(lintSlot.reconfigure(buildLintExtensions()))
      }

      if (view) view.dispatch({ effects })
      else if (stashedState) stashedState = stashedState.update({ effects }).state

      if (prevLspEnabled !== settings.lspEnabled) {
        syncLspSession()
      }
      if (prevLintEnabled !== settings.lintEnabled || prevLintOnType !== settings.lintOnType) {
        triggerLintNow(true)
      }

      if (wrapBtn) {
        wrapBtn.setAttribute('aria-pressed', String(wordWrap))
        wrapBtn.title = wordWrap ? 'Disable word wrap' : 'Enable word wrap'
      }
      if (outlineBtn) {
        outlineBtn.setAttribute('aria-pressed', String(outlineOpen))
        outlineBtn.title = outlineOpen ? 'Hide Code Outline' : 'Show Code Outline'
      }
      mountOutlineRail()
      updateProblemsBadge()
      updateLspPill()
      updateStatusBar(view?.state ?? stashedState ?? undefined)
    },

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.find' && view) {
        openSearchPanel(view)
        return true
      }
      if (actionId === 'editor.toggleWrap') {
        toggleWrap()
        return true
      }
      if (actionId === 'editor.format') {
        return formatDocument(false)
      }
      if (actionId === 'editor.formatSilent') {
        return formatDocument(true)
      }
      if (actionId === 'editor.toggleView' && detectConfigFormat(ctx.doc.path, languageId) !== null) {
        void toggleConfigInspector()
        return true
      }
      if (actionId === 'editor.nextProblem') {
        return nextProblem()
      }
      if (actionId === 'editor.toggleOutline') {
        toggleOutline()
        return true
      }
      if (actionId === 'editor.gotoDefinition') {
        return gotoDefinition()
      }
      return false
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      unsubGrammars?.()
      unsubGrammars = null
      unsubLspStatus?.()
      unsubLspStatus = null
      unsubGitGutter?.()
      unsubGitGutter = null
      teardownLsp()
      instance.unmount()
      stashedState = null
      loadedSupport = null
    }
  }

  return instance
}

export const codeMode: EditorModeContribution = {
  id: 'code',
  label: 'Source Code',
  kind: 'text',
  priority: 0,
  matches: (_path, _ext, doc) => doc?.kind !== 'binary',
  load: async () => createCodeMode
}
