// Diff & Agent Review editor mode powered by `@codemirror/merge`.
// Supports responsive side-by-side (`MergeView`) and inline (`unifiedMergeView`)
// review with per-hunk revert, Git hunk staging/unstaging, context collapse toggle,
// debounced live stats, and Accept/Reject resolution.

import { Compartment, EditorState, Text, type Extension } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, indentOnInput, type LanguageSupport } from '@codemirror/language'
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search'
import {
  Chunk,
  MergeView,
  getChunks,
  getOriginalDoc,
  goToNextChunk,
  goToPreviousChunk,
  unifiedMergeView,
  updateOriginalDoc
} from '@codemirror/merge'
import { formatNumber, t } from '../../../../shared/i18n/index.ts'
import { basename, relative } from '../../../../shared/paths'
import type { DiffLayoutPreference, EditorSettings } from '../../../../shared/settings'
import { api, h } from '../../bridge'
import { fileIconFor, svgIcon } from '../../icons'
import { baseThemeExtensions, resolveLanguageForPath } from '../cm-core'
import type {
  EditorModeContribution,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../modes'

type DiffLayout = 'side-by-side' | 'unified'

const SIDE_BY_SIDE_MIN_WIDTH = 760
const STATS_DEBOUNCE_MS = 80

function sourceLabel(source: 'claude' | 'mcp' | 'cli' | 'git' | 'session' | 'conflict'): string {
  switch (source) {
    case 'claude':
      return t('editor.diff.source.claude')
    case 'mcp':
      return t('editor.diff.source.mcp')
    case 'git':
      return t('editor.diff.source.git')
    case 'session':
      return t('editor.diff.source.session')
    case 'cli':
      return t('editor.diff.source.cli')
    case 'conflict':
      return t('editor.diff.source.conflict')
  }
}

// Live subscription to `settings.git.defaultDiffLayout` without requiring changes to ModeHostContext.
let cachedGitDiffLayout: DiffLayoutPreference = 'auto'
let gitLayoutSubscribed = false
const gitLayoutListeners = new Set<() => void>()

function ensureGitDiffLayoutPref(): void {
  if (gitLayoutSubscribed) return
  gitLayoutSubscribed = true

  const applyPref = (pref: unknown): void => {
    const next: DiffLayoutPreference =
      pref === 'side-by-side' || pref === 'unified' || pref === 'auto' ? pref : 'auto'
    if (next !== cachedGitDiffLayout) {
      cachedGitDiffLayout = next
      for (const fn of gitLayoutListeners) fn()
    }
  }

  void api.settings
    .get()
    .then((st) => applyPref(st.effective.git?.defaultDiffLayout))
    .catch(() => {})

  try {
    api.settings.onChange((st) => applyPref(st.effective.git?.defaultDiffLayout))
  } catch {
    // Preview or test harness without settings subscription.
  }
}

function chevronUpIcon(cls = 'diff-btn-ic'): SVGSVGElement {
  const t = document.createElement('template')
  t.innerHTML = `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>`
  return t.content.firstElementChild as SVGSVGElement
}

function minusIcon(cls = 'diff-btn-ic'): SVGSVGElement {
  const t = document.createElement('template')
  t.innerHTML = `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/></svg>`
  return t.content.firstElementChild as SVGSVGElement
}

interface DiffStats {
  added: number
  removed: number
  hunks: number
}

function computeDiffStats(originalText: string, proposedText: string): DiffStats {
  if (originalText === proposedText) return { added: 0, removed: 0, hunks: 0 }
  const docA = Text.of(originalText.split(/\r\n?|\n/))
  const docB = Text.of(proposedText.split(/\r\n?|\n/))
  const chunks = Chunk.build(docA, docB)
  let added = 0
  let removed = 0
  for (const chunk of chunks) {
    if (chunk.toA > chunk.fromA) {
      removed += docA.lineAt(chunk.endA).number - docA.lineAt(chunk.fromA).number + 1
    }
    if (chunk.toB > chunk.fromB) {
      added += docB.lineAt(chunk.endB).number - docB.lineAt(chunk.fromB).number + 1
    }
  }
  return { added, removed, hunks: chunks.length }
}

// ── Single-Hunk Unified Patch Builder for `git apply --cached` ──────────────

interface SplitFileLines {
  lines: string[]
  trailingNewline: boolean
}

function splitFileLines(text: string): SplitFileLines {
  if (text.length === 0) return { lines: [], trailingNewline: false }
  const norm = text.replace(/\r\n/g, '\n')
  if (norm.endsWith('\n')) {
    return { lines: norm.slice(0, -1).split('\n'), trailingNewline: true }
  }
  return { lines: norm.split('\n'), trailingNewline: false }
}

function joinFileLines(lines: string[], trailingNewline: boolean): string {
  if (lines.length === 0) return trailingNewline ? '\n' : ''
  return lines.join('\n') + (trailingNewline ? '\n' : '')
}

function chunkToLineRange(
  doc: Text,
  file: SplitFileLines,
  from: number,
  to: number,
  end: number
): { start: number; end: number } {
  if (file.lines.length === 0) return { start: 0, end: 0 }
  if (to === from) {
    if (from <= 0) return { start: 0, end: 0 }
    if (from > doc.length) return { start: file.lines.length, end: file.lines.length }
    const idx = Math.min(doc.lineAt(from).number - 1, file.lines.length)
    return { start: idx, end: idx }
  }
  const firstIdx = Math.min(doc.lineAt(from).number - 1, file.lines.length)
  let lastIdx = doc.lineAt(end).number
  if (file.trailingNewline && lastIdx > file.lines.length) {
    lastIdx = file.lines.length
  }
  return { start: firstIdx, end: Math.max(firstIdx, Math.min(lastIdx, file.lines.length)) }
}

interface HunkPatchResult {
  patch: string
  nextOriginalText: string
  nextProposedText: string
}

/**
 * Builds a valid unified diff patch targeting exactly `chunk` between `origText`
 * and `propText` so `git apply --cached [--reverse]` stages or unstages that hunk
 * cleanly even when adjacent hunks are nearby or EOF newlines differ.
 */
export function buildSingleHunkPatch(
  relPath: string,
  origText: string,
  propText: string,
  chunk: Chunk,
  opts: { isNewUntrackedFile?: boolean; eol?: '\n' | '\r\n' } = {}
): HunkPatchResult | null {
  const eol: '\n' | '\r\n' =
    opts.eol ?? (origText.includes('\r\n') || propText.includes('\r\n') ? '\r\n' : '\n')
  const normA = origText.replace(/\r\n/g, '\n')
  const normB = propText.replace(/\r\n/g, '\n')
  if (normA === normB) return null

  const docA = Text.of(normA.split('\n'))
  const docB = Text.of(normB.split('\n'))
  const fileA = splitFileLines(normA)
  const fileB = splitFileLines(normB)

  let { start: startA, end: endA } = chunkToLineRange(docA, fileA, chunk.fromA, chunk.toA, chunk.endA)
  let { start: startB, end: endB } = chunkToLineRange(docB, fileB, chunk.fromB, chunk.toB, chunk.endB)

  // Handle EOF trailing-newline transitions cleanly so git never sees invalid context lines.
  if (
    startA === endA &&
    endA === fileA.lines.length &&
    !fileA.trailingNewline &&
    fileA.lines.length > 0 &&
    startB > 0 &&
    endB > startB
  ) {
    startA -= 1
    startB -= 1
  } else if (
    startB === endB &&
    endB === fileB.lines.length &&
    !fileB.trailingNewline &&
    fileB.lines.length > 0 &&
    startA > 0 &&
    endA > startA
  ) {
    startA -= 1
    startB -= 1
  } else if (
    startA === endA &&
    startB === endB &&
    fileA.trailingNewline !== fileB.trailingNewline &&
    fileA.lines.length > 0 &&
    fileB.lines.length > 0
  ) {
    startA = fileA.lines.length - 1
    endA = fileA.lines.length
    startB = fileB.lines.length - 1
    endB = fileB.lines.length
  }

  if (startA === endA && startB === endB && fileA.trailingNewline === fileB.trailingNewline) {
    return null
  }

  // Gather up to 3 matching unchanged context lines before and after, stopping before any adjacent diff.
  let ctxBefore = 0
  while (
    ctxBefore < 3 &&
    startA - ctxBefore - 1 >= 0 &&
    startB - ctxBefore - 1 >= 0 &&
    fileA.lines[startA - ctxBefore - 1] === fileB.lines[startB - ctxBefore - 1]
  ) {
    ctxBefore++
  }

  let ctxAfter = 0
  while (
    ctxAfter < 3 &&
    endA + ctxAfter < fileA.lines.length &&
    endB + ctxAfter < fileB.lines.length &&
    fileA.lines[endA + ctxAfter] === fileB.lines[endB + ctxAfter]
  ) {
    ctxAfter++
  }

  // If the final context line is EOF and trailing newlines disagree, exclude it from context.
  if (
    ctxAfter > 0 &&
    endA + ctxAfter === fileA.lines.length &&
    endB + ctxAfter === fileB.lines.length &&
    fileA.trailingNewline !== fileB.trailingNewline
  ) {
    ctxAfter -= 1
  }

  const hunkStartA = startA - ctxBefore
  const hunkEndA = endA + ctxAfter
  const hunkStartB = startB - ctxBefore
  const hunkEndB = endB + ctxAfter

  const oldCount = hunkEndA - hunkStartA
  const newCount = hunkEndB - hunkStartB
  const oldStart = oldCount === 0 ? hunkStartA : hunkStartA + 1
  const newStart = newCount === 0 ? hunkStartB : hunkStartB + 1

  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const coversEntireNewFile =
    fileA.lines.length === 0 &&
    !fileA.trailingNewline &&
    startB === 0 &&
    endB === fileB.lines.length
  const isNewFile = !!opts.isNewUntrackedFile && coversEntireNewFile

  const headerLines = [`diff --git a/${cleanRel} b/${cleanRel}`]
  if (isNewFile) {
    headerLines.push('new file mode 100644', '--- /dev/null', `+++ b/${cleanRel}`)
  } else {
    headerLines.push(`--- a/${cleanRel}`, `+++ b/${cleanRel}`)
  }
  headerLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)

  const cr = eol === '\r\n' ? '\r' : ''
  const bodyLines: string[] = []
  for (let i = hunkStartA; i < startA; i++) {
    bodyLines.push(` ${fileA.lines[i]}${cr}`)
  }
  for (let i = startA; i < endA; i++) {
    bodyLines.push(`-${fileA.lines[i]}${cr}`)
  }
  if (endA > startA && endA === fileA.lines.length && !fileA.trailingNewline && ctxAfter === 0) {
    bodyLines.push('\\ No newline at end of file')
  }
  for (let i = startB; i < endB; i++) {
    bodyLines.push(`+${fileB.lines[i]}${cr}`)
  }
  if (endB > startB && endB === fileB.lines.length && !fileB.trailingNewline && ctxAfter === 0) {
    bodyLines.push('\\ No newline at end of file')
  }
  for (let i = endA; i < hunkEndA; i++) {
    bodyLines.push(` ${fileA.lines[i]}${cr}`)
  }
  if (ctxAfter > 0 && hunkEndA === fileA.lines.length && !fileA.trailingNewline) {
    bodyLines.push('\\ No newline at end of file')
  }

  const patch = [...headerLines, ...bodyLines].join('\n') + '\n'

  // Compute post-stage originalText (apply chunk onto A) and post-unstage proposedText (revert chunk on B).
  const nextALines = [
    ...fileA.lines.slice(0, startA),
    ...fileB.lines.slice(startB, endB),
    ...fileA.lines.slice(endA)
  ]
  const touchesEofA = endA === fileA.lines.length && endB === fileB.lines.length
  const nextATrailing = touchesEofA
    ? fileB.trailingNewline
    : nextALines.length === 0
      ? false
      : fileA.trailingNewline

  const nextBLines = [
    ...fileB.lines.slice(0, startB),
    ...fileA.lines.slice(startA, endA),
    ...fileB.lines.slice(endB)
  ]
  const nextBTrailing = touchesEofA
    ? fileA.trailingNewline
    : nextBLines.length === 0
      ? false
      : fileB.trailingNewline

  return {
    patch,
    nextOriginalText: joinFileLines(nextALines, nextATrailing),
    nextProposedText: joinFileLines(nextBLines, nextBTrailing)
  }
}

interface StashedDiffState {
  originalText: string
  proposedText: string
  layoutOverride: DiffLayout | null
  collapseUnchanged: boolean
  scrollTop: number
  selection?: { anchor: number; head: number }
}

export function createDiffMode(ctx: ModeHostContext): EditorModeInstance {
  ensureGitDiffLayoutPref()

  const diff = ctx.doc.diff ?? {
    tabName: basename(ctx.doc.path),
    originalText: ctx.doc.savedText ?? '',
    proposedText: ctx.doc.text ?? '',
    source: 'session' as const,
    filePath: ctx.doc.path,
    editable: true
  }

  const gitRoot = diff.gitRoot || ctx.root() || ''
  const gitRelPath = diff.gitRelPath || (gitRoot && diff.filePath ? relative(gitRoot, diff.filePath) ?? '' : '')
  const isStagedDiff = diff.staged === true
  const isHistoricalReadOnlyGitDiff = diff.source === 'git' && !diff.editable && !isStagedDiff
  // Restrict hunk staging strictly to Index↔Working-Tree (staged === false) and HEAD↔Index (staged === true),
  // never HEAD↔Working-Tree diffs where the index may diverge from HEAD.
  const canStageOrUnstageHunk =
    diff.source === 'git' &&
    Boolean(gitRoot && gitRelPath) &&
    typeof diff.staged === 'boolean'

  let disposed = false
  let currentSettings: EditorSettings = ctx.settings()
  let currentDark = ctx.isDark()
  let originalText = diff.originalText
  let proposedText = diff.proposedText
  let languageName: string | null = null
  const displayLanguageName = (): string =>
    !languageName || languageName === 'Plain Text' ? t('editor.code.plainText') : languageName
  let loadedSupport: LanguageSupport | null = null
  let languageLoaded = false

  let layoutOverride: DiffLayout | null = null
  let activeLayout: DiffLayout = 'side-by-side'
  let collapseUnchangedContext = true
  let hunkOpBusy = false
  let statsTimer = 0
  let lastHunkCount = 0
  let stashedScrollTop = 0
  let pendingScrollRestore: number | null = null
  let stashedSelection: { anchor: number; head: number } | null = null

  let rootEl: HTMLElement | null = null
  let headerEl: HTMLElement | null = null
  let bodyEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null
  let resizeObserver: ResizeObserver | null = null

  let mergeView: MergeView | null = null
  let unifiedView: EditorView | null = null

  // Per-view compartments (recreated on each layout mount)
  let themeSlotA: Compartment | null = null
  let langSlotA: Compartment | null = null
  let lineNumSlotA: Compartment | null = null
  let wrapSlotA: Compartment | null = null

  let themeSlotB: Compartment | null = null
  let langSlotB: Compartment | null = null
  let lineNumSlotB: Compartment | null = null
  let wrapSlotB: Compartment | null = null

  // Header & status DOM references
  let addedBadgeEl: HTMLSpanElement | null = null
  let removedBadgeEl: HTMLSpanElement | null = null
  let hunksBadgeEl: HTMLSpanElement | null = null
  let stageHunkBtn: HTMLButtonElement | null = null
  let contextToggleBtn: HTMLButtonElement | null = null
  let unifiedBtn: HTMLButtonElement | null = null
  let sideBySideBtn: HTMLButtonElement | null = null
  let statusSummaryEl: HTMLSpanElement | null = null
  let statusLangEl: HTMLSpanElement | null = null

  function activeProposedView(): EditorView | null {
    if (mergeView) return mergeView.b
    return unifiedView
  }

  function currentProposedText(): string {
    const v = activeProposedView()
    if (v) return v.state.doc.toString()
    return proposedText
  }

  function currentOriginalText(): string {
    if (unifiedView) return getOriginalDoc(unifiedView.state).toString()
    if (mergeView) return mergeView.a.state.doc.toString()
    return originalText
  }

  function preferredLayout(width: number): DiffLayout {
    if (layoutOverride) return layoutOverride
    if (cachedGitDiffLayout === 'unified') return 'unified'
    if (cachedGitDiffLayout === 'side-by-side') return 'side-by-side'
    return width >= SIDE_BY_SIDE_MIN_WIDTH ? 'side-by-side' : 'unified'
  }

  const onGitLayoutPrefChanged = (): void => {
    if (disposed || layoutOverride || !rootEl || !bodyEl) return
    const w = rootEl.clientWidth || 800
    const desired = preferredLayout(w)
    if (desired !== activeLayout) {
      mountMergeWidget(desired)
    }
  }

  function readActiveScrollTop(): number {
    if (pendingScrollRestore !== null) return pendingScrollRestore
    if (mergeView) return mergeView.dom.scrollTop || mergeView.b.scrollDOM.scrollTop || 0
    if (unifiedView) return unifiedView.scrollDOM.scrollTop || 0
    return stashedScrollTop
  }

  function destroyMergeViews(): void {
    const v = activeProposedView()
    if (v) {
      const sel = v.state.selection.main
      stashedSelection = { anchor: sel.anchor, head: sel.head }
    }
    stashedScrollTop = readActiveScrollTop()
    if (mergeView) {
      originalText = mergeView.a.state.doc.toString()
      proposedText = mergeView.b.state.doc.toString()
      mergeView.destroy()
      mergeView = null
    }
    if (unifiedView) {
      originalText = getOriginalDoc(unifiedView.state).toString()
      proposedText = unifiedView.state.doc.toString()
      unifiedView.destroy()
      unifiedView = null
    }
    themeSlotA = null
    langSlotA = null
    lineNumSlotA = null
    wrapSlotA = null
    themeSlotB = null
    langSlotB = null
    lineNumSlotB = null
    wrapSlotB = null
  }

  function scheduleStatsUpdate(): void {
    window.clearTimeout(statsTimer)
    statsTimer = window.setTimeout(() => {
      statsTimer = 0
      if (!disposed) updateStatsUI()
    }, STATS_DEBOUNCE_MS)
  }

  function buildProposedListener(isUnified = false): Extension {
    return EditorView.updateListener.of((u) => {
      if (disposed) return
      let immediateStats = false
      let debouncedStats = false
      if (isUnified && u.transactions.some((tr) => tr.effects.some((e) => e.is(updateOriginalDoc)))) {
        originalText = getOriginalDoc(u.state).toString()
        immediateStats = true
      }
      if (u.docChanged) {
        proposedText = u.state.doc.toString()
        ctx.doc.text = proposedText
        debouncedStats = true
        ctx.onDirtyChange(proposedText !== diff.proposedText)
      }
      if (immediateStats) {
        window.clearTimeout(statsTimer)
        updateStatsUI()
      } else if (debouncedStats) {
        scheduleStatsUpdate()
      }
      if (u.selectionSet || u.docChanged) {
        ctx.onSelectionChange()
      }
    })
  }

  function lineNumExt(show: boolean): Extension {
    return show ? [lineNumbers(), highlightActiveLineGutter()] : []
  }

  function mountMergeWidget(layout: DiffLayout): void {
    if (!bodyEl || disposed) return
    destroyMergeViews()
    bodyEl.replaceChildren()
    activeLayout = layout
    updateLayoutButtons()
    updateContextButton()

    const wrapExt = currentSettings.wordWrap ? EditorView.lineWrapping : []
    const langExt = loadedSupport ?? []
    const themeExt = baseThemeExtensions(currentDark, currentSettings)
    const numExt = lineNumExt(currentSettings.lineNumbers)
    const collapseOpt = collapseUnchangedContext ? { margin: 4, minSize: 6 } : undefined

    if (layout === 'side-by-side') {
      themeSlotA = new Compartment()
      langSlotA = new Compartment()
      lineNumSlotA = new Compartment()
      wrapSlotA = new Compartment()

      themeSlotB = new Compartment()
      langSlotB = new Compartment()
      lineNumSlotB = new Compartment()
      wrapSlotB = new Compartment()

      const extA: Extension[] = [
        highlightSpecialChars(),
        drawSelection(),
        highlightSelectionMatches(),
        search({ top: true }),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        themeSlotA.of(themeExt),
        lineNumSlotA.of(numExt),
        wrapSlotA.of(wrapExt),
        langSlotA.of(langExt),
        keymap.of([...searchKeymap])
      ]

      const extB: Extension[] = [
        highlightSpecialChars(),
        drawSelection(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        bracketMatching(),
        search({ top: true }),
        themeSlotB.of(themeExt),
        lineNumSlotB.of(numExt),
        wrapSlotB.of(wrapExt),
        langSlotB.of(langExt),
        buildProposedListener()
      ]

      if (diff.editable) {
        extB.push(
          history(),
          indentOnInput(),
          keymap.of([...defaultKeymap, ...searchKeymap, ...historyKeymap, indentWithTab])
        )
      } else {
        extB.push(
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          keymap.of([...searchKeymap])
        )
      }

      const clampedSel = stashedSelection
        ? {
            anchor: Math.max(0, Math.min(stashedSelection.anchor, proposedText.length)),
            head: Math.max(0, Math.min(stashedSelection.head, proposedText.length))
          }
        : undefined

      mergeView = new MergeView({
        parent: bodyEl,
        a: { doc: originalText, extensions: extA },
        b: { doc: proposedText, selection: clampedSel, extensions: extB },
        orientation: 'a-b',
        revertControls: diff.editable ? 'a-to-b' : undefined,
        renderRevertControl: () => {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'diff-revert-btn'
          const tip = t('editor.diff.revertChunkTooltip')
          btn.title = tip
          btn.setAttribute('aria-label', tip)
          btn.textContent = '→'
          return btn
        },
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: collapseOpt
      })

      const targetScroll = stashedScrollTop
      if (targetScroll > 0) {
        pendingScrollRestore = targetScroll
        requestAnimationFrame(() => {
          if (mergeView && !disposed) {
            mergeView.dom.scrollTop = targetScroll
            requestAnimationFrame(() => {
              if (mergeView && !disposed && pendingScrollRestore === targetScroll) {
                if (mergeView.dom.scrollTop === 0) mergeView.dom.scrollTop = targetScroll
                pendingScrollRestore = null
              }
            })
          } else {
            pendingScrollRestore = null
          }
        })
      } else {
        pendingScrollRestore = null
      }
    } else {
      themeSlotB = new Compartment()
      langSlotB = new Compartment()
      lineNumSlotB = new Compartment()
      wrapSlotB = new Compartment()

      const ext: Extension[] = [
        highlightSpecialChars(),
        drawSelection(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        bracketMatching(),
        search({ top: true }),
        themeSlotB.of(themeExt),
        lineNumSlotB.of(numExt),
        wrapSlotB.of(wrapExt),
        langSlotB.of(langExt),
        unifiedMergeView({
          original: originalText,
          highlightChanges: true,
          gutter: true,
          allowInlineDiffs: true,
          collapseUnchanged: collapseOpt,
          mergeControls: diff.editable
            ? (type, action) => {
                const btn = document.createElement('button')
                btn.type = 'button'
                btn.className = `diff-chunk-btn diff-chunk-${type}`
                btn.textContent = t(type === 'accept' ? 'editor.diff.accept' : 'editor.diff.revert')
                btn.title = t(
                  type === 'accept'
                    ? 'editor.diff.acceptChunkTooltip'
                    : 'editor.diff.revertThisChunkTooltip'
                )
                btn.addEventListener('click', action)
                return btn
              }
            : false
        }),
        buildProposedListener(true)
      ]

      if (diff.editable) {
        ext.push(
          history(),
          indentOnInput(),
          keymap.of([...defaultKeymap, ...searchKeymap, ...historyKeymap, indentWithTab])
        )
      } else {
        ext.push(
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          keymap.of([...searchKeymap])
        )
      }

      const clampedSel = stashedSelection
        ? {
            anchor: Math.max(0, Math.min(stashedSelection.anchor, proposedText.length)),
            head: Math.max(0, Math.min(stashedSelection.head, proposedText.length))
          }
        : undefined

      unifiedView = new EditorView({
        parent: bodyEl,
        state: EditorState.create({ doc: proposedText, selection: clampedSel, extensions: ext })
      })

      const targetScroll = stashedScrollTop
      if (targetScroll > 0) {
        pendingScrollRestore = targetScroll
        requestAnimationFrame(() => {
          if (unifiedView && !disposed) {
            unifiedView.scrollDOM.scrollTop = targetScroll
            requestAnimationFrame(() => {
              if (unifiedView && !disposed && pendingScrollRestore === targetScroll) {
                if (unifiedView.scrollDOM.scrollTop === 0) unifiedView.scrollDOM.scrollTop = targetScroll
                pendingScrollRestore = null
              }
            })
          } else {
            pendingScrollRestore = null
          }
        })
      } else {
        pendingScrollRestore = null
      }
    }

    updateStatsUI()
  }

  function loadLanguageIfNeeded(): void {
    if (languageLoaded) return
    languageLoaded = true
    const targetPath = diff.filePath || ctx.doc.path
    void resolveLanguageForPath(targetPath).then((res) => {
      if (disposed || !res) return
      languageName = res.name === 'Plain Text' ? null : res.name
      loadedSupport = res.support
      if (mergeView && langSlotA && langSlotB) {
        mergeView.a.dispatch({ effects: langSlotA.reconfigure(res.support) })
        mergeView.b.dispatch({ effects: langSlotB.reconfigure(res.support) })
      } else if (unifiedView && langSlotB) {
        unifiedView.dispatch({ effects: langSlotB.reconfigure(res.support) })
      }
      if (statusLangEl) statusLangEl.textContent = displayLanguageName()
    })
  }

  function updateLayoutButtons(): void {
    if (unifiedBtn) unifiedBtn.setAttribute('aria-pressed', String(activeLayout === 'unified'))
    if (sideBySideBtn) sideBySideBtn.setAttribute('aria-pressed', String(activeLayout === 'side-by-side'))
  }

  function updateContextButton(): void {
    if (!contextToggleBtn) return
    const expanded = !collapseUnchangedContext
    contextToggleBtn.setAttribute('aria-pressed', String(expanded))
    contextToggleBtn.title = t(
      expanded ? 'editor.diff.collapseContextTooltip' : 'editor.diff.expandContextTooltip'
    )
    contextToggleBtn.replaceChildren(
      svgIcon('collapseAll', 'diff-btn-ic'),
      h('span', '', t(expanded ? 'editor.diff.collapse' : 'editor.diff.expandAll'))
    )
  }

  function updateStageHunkButton(): void {
    if (!stageHunkBtn) return
    stageHunkBtn.disabled = hunkOpBusy || lastHunkCount === 0
  }

  function updateStatsUI(): void {
    const stats = computeDiffStats(currentOriginalText(), currentProposedText())
    lastHunkCount = stats.hunks
    if (addedBadgeEl) addedBadgeEl.textContent = `+${formatNumber(stats.added)}`
    if (removedBadgeEl) removedBadgeEl.textContent = `-${formatNumber(stats.removed)}`
    if (hunksBadgeEl) {
      hunksBadgeEl.textContent =
        stats.hunks === 0
          ? t('editor.diff.noChanges')
          : t('editor.diff.changeCount', { count: stats.hunks })
    }
    if (statusSummaryEl) {
      statusSummaryEl.textContent = t('editor.diff.statusSummary', {
        added: stats.added,
        removed: stats.removed,
        hunks: t('editor.diff.hunkCount', { count: stats.hunks })
      })
    }
    updateStageHunkButton()
  }

  function navigateChunk(dir: 'prev' | 'next'): void {
    const v = activeProposedView()
    if (!v) return
    if (dir === 'next') goToNextChunk(v)
    else goToPreviousChunk(v)
    v.focus()
  }

  function toggleContextCollapse(): void {
    collapseUnchangedContext = !collapseUnchangedContext
    updateContextButton()
    if (bodyEl) mountMergeWidget(activeLayout)
  }

  function findActiveChunk(): Chunk | null {
    const orig = currentOriginalText()
    const prop = currentProposedText()
    const v = activeProposedView()
    const liveChunks = (v ? getChunks(v.state)?.chunks : null) ?? mergeView?.chunks ?? null
    const chunks =
      liveChunks && liveChunks.length > 0
        ? liveChunks
        : Chunk.build(Text.of(orig.replace(/\r\n/g, '\n').split('\n')), Text.of(prop.replace(/\r\n/g, '\n').split('\n')))

    if (!chunks.length) return null

    // Use side A cursor if side A has focus in side-by-side mode, otherwise side B / unified cursor.
    if (mergeView?.a.hasFocus) {
      const posA = mergeView.a.state.selection.main.head
      const containing = chunks.find((c) => posA >= c.fromA && posA <= Math.max(c.fromA, c.endA))
      if (containing) return containing
      let nearest = chunks[0]
      let bestDist = Infinity
      for (const c of chunks) {
        const dist = posA < c.fromA ? c.fromA - posA : posA > c.endA ? posA - c.endA : 0
        if (dist < bestDist) {
          bestDist = dist
          nearest = c
        }
      }
      return nearest
    }

    const posB = v?.state.selection.main.head ?? 0
    const containing = chunks.find((c) => posB >= c.fromB && posB <= Math.max(c.fromB, c.endB))
    if (containing) return containing
    let nearest = chunks[0]
    let bestDist = Infinity
    for (const c of chunks) {
      const dist = posB < c.fromB ? c.fromB - posB : posB > c.endB ? posB - c.endB : 0
      if (dist < bestDist) {
        bestDist = dist
        nearest = c
      }
    }
    return nearest
  }

  async function stageOrUnstageActiveHunk(): Promise<void> {
    if (!canStageOrUnstageHunk || hunkOpBusy || !gitRoot || !gitRelPath) return

    const orig = currentOriginalText()
    const prop = currentProposedText()
    if (!isStagedDiff && diff.editable && prop !== proposedText) {
      ctx.notify(t('editor.diff.saveBeforeStagingHunks'), 'warn')
      return
    }

    const chunk = findActiveChunk()
    if (!chunk) {
      ctx.notify(t('editor.diff.noHunkToApply'), 'info')
      return
    }

    const eol: '\n' | '\r\n' =
      ctx.doc.eol === '\r\n' || orig.includes('\r\n') || prop.includes('\r\n') ? '\r\n' : '\n'
    const built = buildSingleHunkPatch(gitRelPath, orig, prop, chunk, {
      isNewUntrackedFile: diff.leftLabel === 'New File',
      eol
    })
    if (!built) {
      ctx.notify(t('editor.diff.noChangesInHunk'), 'info')
      return
    }

    hunkOpBusy = true
    updateStageHunkButton()
    try {
      await api.git.applyPatch(gitRoot, built.patch, {
        cached: true,
        reverse: isStagedDiff
      })
      if (isStagedDiff) {
        proposedText = built.nextProposedText
        ctx.doc.text = proposedText
      } else {
        originalText = built.nextOriginalText
      }
      if (bodyEl && !disposed) {
        mountMergeWidget(activeLayout)
      }
      ctx.notify(t(isStagedDiff ? 'editor.diff.unstagedHunk' : 'editor.diff.stagedHunk'), 'success')
      ctx.onGitMutated?.()
      window.dispatchEvent(new CustomEvent('byndery:git-mutated'))
    } catch (err) {
      ctx.notify(
        t(isStagedDiff ? 'editor.diff.unstageHunkFailed' : 'editor.diff.stageHunkFailed', {
          error: String(err)
        }),
        'error'
      )
    } finally {
      hunkOpBusy = false
      updateStageHunkButton()
    }
  }

  function setLayout(next: DiffLayout): void {
    layoutOverride = next
    if (activeLayout !== next) {
      mountMergeWidget(next)
    } else {
      updateLayoutButtons()
    }
  }

  function comparisonText(): string | null {
    if (!diff.leftLabel && !diff.rightLabel) return null
    return t('editor.diff.comparisonPair', {
      left: diff.leftLabel ?? t('editor.diff.original'),
      right: diff.rightLabel ?? t('editor.diff.modified')
    })
  }

  function renderHeader(): HTMLElement {
    const header = h('div', 'diff-header')

    // Left: file identity + comparison/source badge + diff stats
    const left = h('div', 'diff-header-left')
    const fileName = basename(diff.filePath || diff.tabName)
    const relPath = relative(ctx.root(), diff.filePath) ?? diff.filePath

    const fileGroup = h('div', 'diff-file')
    fileGroup.title = relPath
    fileGroup.append(svgIcon(fileIconFor(fileName, false), 'diff-file-ic'), h('span', 'diff-file-name', fileName))

    left.append(fileGroup)

    if (diff.leftLabel || diff.rightLabel) {
      const leftText = diff.leftLabel ?? t('editor.diff.original')
      const rightText = diff.rightLabel ?? t('editor.diff.modified')
      const cmp = h('span', 'diff-compare-pill')
      cmp.title = t('editor.diff.comparisonPair', { left: leftText, right: rightText })
      cmp.append(
        h('span', '', leftText),
        h('span', 'diff-compare-arrow', '↔'),
        h('span', '', rightText)
      )
      left.append(cmp)
    } else {
      const sourceBadge = h('span', `diff-source diff-source-${diff.source}`, sourceLabel(diff.source))
      left.append(sourceBadge)
    }

    const statsWrap = h('div', 'diff-stats')
    addedBadgeEl = h('span', 'diff-stat-add', `+${formatNumber(0)}`)
    removedBadgeEl = h('span', 'diff-stat-del', `-${formatNumber(0)}`)
    hunksBadgeEl = h('span', 'diff-stat-hunks', '')
    statsWrap.append(addedBadgeEl, removedBadgeEl, hunksBadgeEl)

    left.append(statsWrap)

    // Right: hunk nav + Stage/Unstage Hunk + Toggle Context + Unified/Side-by-Side + Reject/Accept
    const right = h('div', 'diff-header-right')

    const navGroup = h('div', 'diff-nav-group')
    const prevBtn = h('button', 'diff-icon-btn')
    prevBtn.type = 'button'
    const prevLabel = t('editor.diff.prevChange')
    prevBtn.title = prevLabel
    prevBtn.setAttribute('aria-label', prevLabel)
    prevBtn.append(chevronUpIcon('diff-btn-ic'))
    prevBtn.addEventListener('click', () => navigateChunk('prev'))

    const nextBtn = h('button', 'diff-icon-btn')
    nextBtn.type = 'button'
    const nextLabel = t('editor.diff.nextChange')
    nextBtn.title = nextLabel
    nextBtn.setAttribute('aria-label', nextLabel)
    nextBtn.append(svgIcon('chevronDown', 'diff-btn-ic'))
    nextBtn.addEventListener('click', () => navigateChunk('next'))
    navGroup.append(prevBtn, nextBtn)
    right.append(navGroup)

    if (canStageOrUnstageHunk) {
      stageHunkBtn = h(
        'button',
        `diff-tool-btn ${isStagedDiff ? 'diff-hunk-unstage' : 'diff-hunk-stage'}`
      )
      stageHunkBtn.type = 'button'
      stageHunkBtn.title = t(
        isStagedDiff ? 'editor.diff.unstageHunkTooltip' : 'editor.diff.stageHunkTooltip'
      )
      stageHunkBtn.append(
        isStagedDiff ? minusIcon('diff-btn-ic') : svgIcon('plus', 'diff-btn-ic'),
        h('span', '', t(isStagedDiff ? 'editor.diff.unstageHunk' : 'editor.diff.stageHunk'))
      )
      stageHunkBtn.addEventListener('click', () => void stageOrUnstageActiveHunk())
      right.append(stageHunkBtn)
    } else {
      stageHunkBtn = null
    }

    contextToggleBtn = h('button', 'diff-tool-btn diff-context-btn')
    contextToggleBtn.type = 'button'
    contextToggleBtn.addEventListener('click', () => toggleContextCollapse())
    updateContextButton()
    right.append(contextToggleBtn)

    const seg = h('div', 'diff-seg')
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', t('editor.diff.layoutAriaLabel'))

    unifiedBtn = h('button', 'diff-seg-btn', t('editor.diff.layoutUnified'))
    unifiedBtn.type = 'button'
    unifiedBtn.addEventListener('click', () => setLayout('unified'))

    sideBySideBtn = h('button', 'diff-seg-btn', t('editor.diff.layoutSideBySide'))
    sideBySideBtn.type = 'button'
    sideBySideBtn.addEventListener('click', () => setLayout('side-by-side'))
    seg.append(unifiedBtn, sideBySideBtn)
    right.append(seg)

    const actions = h('div', 'diff-actions')
    const isAgentProposal = diff.source === 'claude' || diff.source === 'mcp'
    const isConflict = diff.source === 'conflict'

    if (isStagedDiff && diff.filePath) {
      const unstageFileBtn = h('button', 'diff-act-btn diff-act-reject')
      unstageFileBtn.type = 'button'
      unstageFileBtn.title = t('editor.diff.unstageFileTooltip')
      unstageFileBtn.append(minusIcon('diff-btn-ic'), h('span', '', t('editor.diff.unstageFile')))
      unstageFileBtn.addEventListener('click', () => {
        void api.git
          .unstageFile(diff.filePath)
          .then(() => {
            ctx.notify(t('editor.diff.unstagedFile', { name: fileName }), 'info')
            ctx.onGitMutated?.()
            window.dispatchEvent(new CustomEvent('byndery:git-mutated'))
            proposedText = originalText
            ctx.doc.text = proposedText
            if (bodyEl && !disposed) mountMergeWidget(activeLayout)
          })
          .catch((err) => {
            ctx.notify(
              t('editor.diff.unstageFileFailed', { name: fileName, error: String(err) }),
              'error'
            )
          })
      })
      actions.append(unstageFileBtn)
    } else if (isHistoricalReadOnlyGitDiff) {
      if (diff.filePath) {
        const openCurrentBtn = h('button', 'diff-tool-btn')
        openCurrentBtn.type = 'button'
        openCurrentBtn.title = t('editor.diff.openCurrentFileTooltip', { name: fileName })
        openCurrentBtn.append(svgIcon('file', 'diff-btn-ic'), h('span', '', t('editor.diff.openFile')))
        openCurrentBtn.addEventListener('click', () => {
          void ctx.openFile(diff.filePath, { pin: true })
        })
        actions.append(openCurrentBtn)
      }
    } else {
      const rejectBtn = h('button', 'diff-act-btn diff-act-reject')
      rejectBtn.type = 'button'
      const rejectLabel = isAgentProposal
        ? t('editor.diff.reject')
        : isConflict
          ? t('editor.diff.useDiskVersion')
          : diff.source === 'git' || diff.source === 'session'
            ? t('editor.diff.revert')
            : t('common.close')
      const rejectIcon = isAgentProposal || diff.source === 'cli' ? 'close' : 'undo'
      rejectBtn.append(svgIcon(rejectIcon, 'diff-btn-ic'), h('span', '', rejectLabel))
      rejectBtn.title = isAgentProposal
        ? t('editor.diff.rejectTooltip')
        : isConflict
          ? t('editor.diff.useDiskVersionTooltip')
          : diff.source === 'git'
            ? t('editor.diff.revertGitTooltip')
            : diff.source === 'session'
              ? t('editor.diff.revertSessionTooltip')
              : t('editor.diff.closeDiffTooltip')
      rejectBtn.addEventListener('click', () => {
        ctx.onDiffResolve?.('reject', currentProposedText())
      })
      actions.append(rejectBtn)

      if (diff.editable || isAgentProposal) {
        const acceptBtn = h('button', 'diff-act-btn diff-act-accept')
        acceptBtn.type = 'button'
        const acceptLabel = isAgentProposal
          ? t('editor.diff.accept')
          : isConflict
            ? t('editor.diff.keepMineSave')
            : t('common.apply')
        acceptBtn.append(svgIcon('check', 'diff-btn-ic'), h('span', '', acceptLabel))
        acceptBtn.title = isAgentProposal
          ? t('editor.diff.acceptTooltip')
          : isConflict
            ? t('editor.diff.keepMineSaveTooltip')
            : t('editor.diff.applyTooltip')
        acceptBtn.addEventListener('click', () => {
          ctx.onDiffResolve?.('accept', currentProposedText())
        })
        actions.append(acceptBtn)
      }
    }

    if (actions.childElementCount > 0) right.append(actions)
    header.append(left, right)
    return header
  }

  function renderStatusBar(status: HTMLElement): void {
    status.replaceChildren()
    const wrap = h('div', 'ed-status-items')
    statusSummaryEl = h('span', 'ed-status-item')
    const sourceItem = h('span', 'ed-status-item', comparisonText() ?? sourceLabel(diff.source))
    statusLangEl = h('span', 'ed-status-item ed-status-lang', displayLanguageName())
    wrap.append(statusSummaryEl, sourceItem, statusLangEl)
    status.append(wrap)
    updateStatsUI()
  }

  const instance: EditorModeInstance = {
    modeId: 'diff',

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.toolbar.replaceChildren()
      nextSlots.rail.replaceChildren()
      nextSlots.rail.hidden = true

      const root = h('div', 'diff-root')
      const header = renderHeader()
      const body = h('div', 'diff-body')
      root.append(header, body)
      host.replaceChildren(root)

      rootEl = root
      headerEl = header
      bodyEl = body

      gitLayoutListeners.add(onGitLayoutPrefChanged)

      renderStatusBar(nextSlots.status)
      const initialWidth = host.clientWidth || root.clientWidth || 800
      mountMergeWidget(preferredLayout(initialWidth))
      loadLanguageIfNeeded()

      resizeObserver = new ResizeObserver((entries) => {
        if (disposed || layoutOverride || cachedGitDiffLayout !== 'auto') return
        const w = entries[0]?.contentRect.width ?? 0
        if (w <= 0) return
        const desired = preferredLayout(w)
        if (desired !== activeLayout) {
          mountMergeWidget(desired)
        }
      })
      resizeObserver.observe(root)
    },

    unmount(): void {
      window.clearTimeout(statsTimer)
      statsTimer = 0
      gitLayoutListeners.delete(onGitLayoutPrefChanged)
      if (resizeObserver) {
        resizeObserver.disconnect()
        resizeObserver = null
      }
      destroyMergeViews()
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      headerEl = null
      bodyEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
      addedBadgeEl = null
      removedBadgeEl = null
      hunksBadgeEl = null
      stageHunkBtn = null
      contextToggleBtn = null
      unifiedBtn = null
      sideBySideBtn = null
      statusSummaryEl = null
      statusLangEl = null
    },

    stashState(): unknown {
      stashedScrollTop = readActiveScrollTop()
      const v = activeProposedView()
      if (v) {
        const sel = v.state.selection.main
        stashedSelection = { anchor: sel.anchor, head: sel.head }
      }
      return {
        originalText: currentOriginalText(),
        proposedText: currentProposedText(),
        layoutOverride,
        collapseUnchanged: collapseUnchangedContext,
        scrollTop: stashedScrollTop,
        selection: stashedSelection ?? undefined
      } satisfies StashedDiffState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedDiffState>
      if (typeof s.originalText === 'string') originalText = s.originalText
      if (typeof s.proposedText === 'string') proposedText = s.proposedText
      if (s.layoutOverride === 'unified' || s.layoutOverride === 'side-by-side' || s.layoutOverride === null) {
        layoutOverride = s.layoutOverride
      }
      if (typeof s.collapseUnchanged === 'boolean') collapseUnchangedContext = s.collapseUnchanged
      if (typeof s.scrollTop === 'number') stashedScrollTop = s.scrollTop
      if (s.selection && typeof s.selection.anchor === 'number' && typeof s.selection.head === 'number') {
        stashedSelection = { anchor: s.selection.anchor, head: s.selection.head }
      }
    },

    getText(): string {
      return currentProposedText()
    },

    applyExternalChange(text: string): void {
      proposedText = text
      ctx.doc.text = text
      if (bodyEl) {
        mountMergeWidget(activeLayout)
      }
    },

    markSaved(text: string): void {
      proposedText = text
      originalText = text
      ctx.doc.savedText = text
      if (bodyEl) {
        mountMergeWidget(activeLayout)
      }
      ctx.onDirtyChange(false)
    },

    focus(): void {
      activeProposedView()?.focus()
    },

    goto(line: number, col = 1): void {
      const v = activeProposedView()
      if (!v) return
      const doc = v.state.doc
      const clamped = Math.max(1, Math.min(line, doc.lines))
      const lineObj = doc.line(clamped)
      const pos = Math.min(lineObj.from + Math.max(0, col - 1), lineObj.to)
      v.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: 'center' })
      })
      v.focus()
    },

    getSelectionRange(): SelectionRangeInfo | null {
      const v = activeProposedView()
      if (!v) return null
      const sel = v.state.selection.main
      const doc = v.state.doc
      const startL = doc.lineAt(sel.from)
      const endPos =
        !sel.empty && sel.to > sel.from && sel.to === doc.lineAt(sel.to).from ? sel.to - 1 : sel.to
      const endL = doc.lineAt(endPos)
      return {
        startLine: startL.number,
        endLine: endL.number,
        startCol: sel.from - startL.from + 1,
        endCol: sel.to - doc.lineAt(sel.to).from + 1,
        text: sel.empty ? '' : doc.sliceString(sel.from, sel.to),
        isEmpty: sel.empty
      }
    },

    getCommands(): ModeCommand[] {
      const diffCat = t('editor.diff.categoryDiff')
      const cmds: ModeCommand[] = [
        {
          id: 'diff.nextChange',
          label: t('editor.diff.cmd.nextChange'),
          category: diffCat,
          run: () => navigateChunk('next')
        },
        {
          id: 'diff.prevChange',
          label: t('editor.diff.cmd.prevChange'),
          category: diffCat,
          run: () => navigateChunk('prev')
        },
        {
          id: 'diff.toggleLayout',
          label: t(
            activeLayout === 'side-by-side'
              ? 'editor.diff.cmd.switchToUnified'
              : 'editor.diff.cmd.switchToSideBySide'
          ),
          category: diffCat,
          run: () => setLayout(activeLayout === 'side-by-side' ? 'unified' : 'side-by-side')
        },
        {
          id: 'diff.toggleContext',
          label: t(
            collapseUnchangedContext
              ? 'editor.diff.cmd.expandContext'
              : 'editor.diff.cmd.collapseContext'
          ),
          category: diffCat,
          run: () => toggleContextCollapse()
        }
      ]
      if (canStageOrUnstageHunk) {
        cmds.push({
          id: 'diff.stageOrUnstageHunk',
          label: t(
            isStagedDiff ? 'editor.diff.cmd.unstageActiveHunk' : 'editor.diff.cmd.stageActiveHunk'
          ),
          category: t('editor.diff.categoryGit'),
          run: () => void stageOrUnstageActiveHunk()
        })
      }
      if (!isHistoricalReadOnlyGitDiff && !isStagedDiff) {
        cmds.push({
          id: 'diff.reject',
          label:
            diff.source === 'claude' || diff.source === 'mcp'
              ? t('editor.diff.cmd.rejectDiff')
              : diff.source === 'conflict'
                ? t('editor.diff.useDiskVersion')
                : diff.source === 'cli'
                  ? t('editor.diff.cmd.closeDiff')
                  : t('editor.diff.cmd.revertFile'),
          category: diffCat,
          run: () => ctx.onDiffResolve?.('reject', currentProposedText())
        })
      }
      if (diff.editable || diff.source === 'claude' || diff.source === 'mcp') {
        cmds.push({
          id: 'diff.accept',
          label:
            diff.source === 'claude' || diff.source === 'mcp'
              ? t('editor.diff.cmd.acceptDiff')
              : diff.source === 'conflict'
                ? t('editor.diff.keepMineSave')
                : t('editor.diff.cmd.applyChanges'),
          category: diffCat,
          shortcut: 'Mod+S',
          run: () => ctx.onDiffResolve?.('accept', currentProposedText())
        })
      }
      return cmds
    },

    configure(settings: EditorSettings, dark: boolean): void {
      currentSettings = settings
      currentDark = dark
      const themeExt = baseThemeExtensions(dark, settings)
      const numExt = lineNumExt(settings.lineNumbers)
      const wrapExt = settings.wordWrap ? EditorView.lineWrapping : []

      if (mergeView && themeSlotA && lineNumSlotA && wrapSlotA && themeSlotB && lineNumSlotB && wrapSlotB) {
        mergeView.a.dispatch({
          effects: [
            themeSlotA.reconfigure(themeExt),
            lineNumSlotA.reconfigure(numExt),
            wrapSlotA.reconfigure(wrapExt)
          ]
        })
        mergeView.b.dispatch({
          effects: [
            themeSlotB.reconfigure(themeExt),
            lineNumSlotB.reconfigure(numExt),
            wrapSlotB.reconfigure(wrapExt)
          ]
        })
      } else if (unifiedView && themeSlotB && lineNumSlotB && wrapSlotB) {
        unifiedView.dispatch({
          effects: [
            themeSlotB.reconfigure(themeExt),
            lineNumSlotB.reconfigure(numExt),
            wrapSlotB.reconfigure(wrapExt)
          ]
        })
      }
    },

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.find') {
        const v = mergeView?.a.hasFocus ? mergeView.a : activeProposedView()
        if (v) {
          openSearchPanel(v)
          return true
        }
      }
      return false
    },

    refreshLocale(): void {
      if (disposed) return
      if (rootEl && headerEl) {
        const nextHeader = renderHeader()
        headerEl.replaceWith(nextHeader)
        headerEl = nextHeader
        updateLayoutButtons()
        updateContextButton()
      }
      if (bodyEl) {
        const revertChunkTip = t('editor.diff.revertChunkTooltip')
        bodyEl.querySelectorAll<HTMLButtonElement>('.diff-revert-btn').forEach((btn) => {
          btn.title = revertChunkTip
          btn.setAttribute('aria-label', revertChunkTip)
        })
        const acceptLabel = t('editor.diff.accept')
        const acceptTip = t('editor.diff.acceptChunkTooltip')
        bodyEl.querySelectorAll<HTMLButtonElement>('.diff-chunk-accept').forEach((btn) => {
          btn.textContent = acceptLabel
          btn.title = acceptTip
        })
        const revertLabel = t('editor.diff.revert')
        const revertThisTip = t('editor.diff.revertThisChunkTooltip')
        bodyEl.querySelectorAll<HTMLButtonElement>('.diff-chunk-reject').forEach((btn) => {
          btn.textContent = revertLabel
          btn.title = revertThisTip
        })
      }
      if (slots) {
        renderStatusBar(slots.status)
      } else {
        updateStatsUI()
      }
      ctx.onCommandsChange()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      window.clearTimeout(statsTimer)
      statsTimer = 0
      instance.unmount()
      loadedSupport = null
    }
  }

  return instance
}

export const diffMode: EditorModeContribution = {
  id: 'diff',
  label: 'Diff Review',
  getLabel: () => t('editor.diff.modeLabel'),
  kind: 'text',
  priority: 200,
  matches: (_p, _e, doc) => !!doc?.diff,
  load: async () => createDiffMode
}
