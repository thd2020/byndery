// Diff & Agent Review editor mode powered by `@codemirror/merge`.
// Supports responsive side-by-side (`MergeView`) and inline (`unifiedMergeView`)
// review with per-hunk revert controls, live stats, and Accept/Reject resolution.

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
  getOriginalDoc,
  goToNextChunk,
  goToPreviousChunk,
  unifiedMergeView,
  updateOriginalDoc
} from '@codemirror/merge'
import { basename, relative } from '../../../../shared/paths'
import type { EditorSettings } from '../../../../shared/settings'
import { h } from '../../bridge'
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

const SOURCE_LABELS: Record<'claude' | 'mcp' | 'cli' | 'git' | 'session' | 'conflict', string> = {
  claude: 'Claude Code',
  mcp: 'MCP',
  git: 'Git HEAD',
  session: 'Agent Snapshot',
  cli: 'CLI Diff',
  conflict: 'Disk Conflict'
}

function chevronUpIcon(cls = 'diff-btn-ic'): SVGSVGElement {
  const t = document.createElement('template')
  t.innerHTML = `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>`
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

interface StashedDiffState {
  originalText: string
  proposedText: string
  layoutOverride: DiffLayout | null
  scrollTop: number
  selection?: { anchor: number; head: number }
}

export function createDiffMode(ctx: ModeHostContext): EditorModeInstance {
  const diff = ctx.doc.diff ?? {
    tabName: basename(ctx.doc.path),
    originalText: ctx.doc.savedText ?? '',
    proposedText: ctx.doc.text ?? '',
    source: 'session' as const,
    filePath: ctx.doc.path,
    editable: true
  }

  let disposed = false
  let currentSettings: EditorSettings = ctx.settings()
  let currentDark = ctx.isDark()
  let originalText = diff.originalText
  let proposedText = diff.proposedText
  let languageName = 'Plain Text'
  let loadedSupport: LanguageSupport | null = null
  let languageLoaded = false

  let layoutOverride: DiffLayout | null = null
  let activeLayout: DiffLayout = 'side-by-side'
  let stashedScrollTop = 0
  let pendingScrollRestore: number | null = null
  let stashedSelection: { anchor: number; head: number } | null = null

  let rootEl: HTMLElement | null = null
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
    return width >= SIDE_BY_SIDE_MIN_WIDTH ? 'side-by-side' : 'unified'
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

  function buildProposedListener(isUnified = false): Extension {
    return EditorView.updateListener.of((u) => {
      if (disposed) return
      let statsDirty = false
      if (isUnified && u.transactions.some((tr) => tr.effects.some((e) => e.is(updateOriginalDoc)))) {
        originalText = getOriginalDoc(u.state).toString()
        statsDirty = true
      }
      if (u.docChanged) {
        proposedText = u.state.doc.toString()
        ctx.doc.text = proposedText
        statsDirty = true
        ctx.onDirtyChange(proposedText !== diff.proposedText)
      }
      if (statsDirty) {
        updateStatsUI()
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

    const wrapExt = currentSettings.wordWrap ? EditorView.lineWrapping : []
    const langExt = loadedSupport ?? []
    const themeExt = baseThemeExtensions(currentDark, currentSettings)
    const numExt = lineNumExt(currentSettings.lineNumbers)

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
          btn.title = 'Revert chunk to original'
          btn.textContent = '→'
          return btn
        },
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: { margin: 4, minSize: 6 }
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
          collapseUnchanged: { margin: 4, minSize: 6 },
          mergeControls: diff.editable
            ? (type, action) => {
                const btn = document.createElement('button')
                btn.type = 'button'
                btn.className = `diff-chunk-btn diff-chunk-${type}`
                btn.textContent = type === 'accept' ? 'Accept' : 'Revert'
                btn.title = type === 'accept' ? 'Accept this chunk' : 'Revert this chunk to original'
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
      languageName = res.name
      loadedSupport = res.support
      if (mergeView && langSlotA && langSlotB) {
        mergeView.a.dispatch({ effects: langSlotA.reconfigure(res.support) })
        mergeView.b.dispatch({ effects: langSlotB.reconfigure(res.support) })
      } else if (unifiedView && langSlotB) {
        unifiedView.dispatch({ effects: langSlotB.reconfigure(res.support) })
      }
      if (statusLangEl) statusLangEl.textContent = languageName
    })
  }

  function updateLayoutButtons(): void {
    if (unifiedBtn) unifiedBtn.setAttribute('aria-pressed', String(activeLayout === 'unified'))
    if (sideBySideBtn) sideBySideBtn.setAttribute('aria-pressed', String(activeLayout === 'side-by-side'))
  }

  function updateStatsUI(): void {
    const stats = computeDiffStats(currentOriginalText(), currentProposedText())
    if (addedBadgeEl) addedBadgeEl.textContent = `+${stats.added}`
    if (removedBadgeEl) removedBadgeEl.textContent = `-${stats.removed}`
    if (hunksBadgeEl) {
      hunksBadgeEl.textContent =
        stats.hunks === 0 ? 'No changes' : stats.hunks === 1 ? '1 change' : `${stats.hunks} changes`
    }
    if (statusSummaryEl) {
      statusSummaryEl.textContent = `Diff · +${stats.added} -${stats.removed} · ${
        stats.hunks === 1 ? '1 hunk' : `${stats.hunks} hunks`
      }`
    }
  }

  function navigateChunk(dir: 'prev' | 'next'): void {
    const v = activeProposedView()
    if (!v) return
    if (dir === 'next') goToNextChunk(v)
    else goToPreviousChunk(v)
    v.focus()
  }

  function setLayout(next: DiffLayout): void {
    layoutOverride = next
    if (activeLayout !== next) {
      mountMergeWidget(next)
    } else {
      updateLayoutButtons()
    }
  }

  function renderHeader(): HTMLElement {
    const header = h('div', 'diff-header')

    // Left: file identity + source badge + diff stats
    const left = h('div', 'diff-header-left')
    const fileName = basename(diff.filePath || diff.tabName)
    const relPath = relative(ctx.root(), diff.filePath) ?? diff.filePath

    const fileGroup = h('div', 'diff-file')
    fileGroup.title = relPath
    fileGroup.append(svgIcon(fileIconFor(fileName, false), 'diff-file-ic'), h('span', 'diff-file-name', fileName))

    const sourceBadge = h('span', `diff-source diff-source-${diff.source}`, SOURCE_LABELS[diff.source])

    const statsWrap = h('div', 'diff-stats')
    addedBadgeEl = h('span', 'diff-stat-add', '+0')
    removedBadgeEl = h('span', 'diff-stat-del', '-0')
    hunksBadgeEl = h('span', 'diff-stat-hunks', '')
    statsWrap.append(addedBadgeEl, removedBadgeEl, hunksBadgeEl)

    left.append(fileGroup, sourceBadge, statsWrap)

    // Right: hunk nav + Unified/Side-by-Side toggle + Reject/Accept actions
    const right = h('div', 'diff-header-right')

    const navGroup = h('div', 'diff-nav-group')
    const prevBtn = h('button', 'diff-icon-btn')
    prevBtn.type = 'button'
    prevBtn.title = 'Previous change'
    prevBtn.setAttribute('aria-label', 'Previous change')
    prevBtn.append(chevronUpIcon('diff-btn-ic'))
    prevBtn.addEventListener('click', () => navigateChunk('prev'))

    const nextBtn = h('button', 'diff-icon-btn')
    nextBtn.type = 'button'
    nextBtn.title = 'Next change'
    nextBtn.setAttribute('aria-label', 'Next change')
    nextBtn.append(svgIcon('chevronDown', 'diff-btn-ic'))
    nextBtn.addEventListener('click', () => navigateChunk('next'))
    navGroup.append(prevBtn, nextBtn)

    const seg = h('div', 'diff-seg')
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', 'Diff layout')

    unifiedBtn = h('button', 'diff-seg-btn', 'Unified')
    unifiedBtn.type = 'button'
    unifiedBtn.addEventListener('click', () => setLayout('unified'))

    sideBySideBtn = h('button', 'diff-seg-btn', 'Side-by-Side')
    sideBySideBtn.type = 'button'
    sideBySideBtn.addEventListener('click', () => setLayout('side-by-side'))
    seg.append(unifiedBtn, sideBySideBtn)

    const actions = h('div', 'diff-actions')
    const isAgentProposal = diff.source === 'claude' || diff.source === 'mcp'
    const isConflict = diff.source === 'conflict'

    const rejectBtn = h('button', 'diff-act-btn diff-act-reject')
    rejectBtn.type = 'button'
    const rejectLabel = isAgentProposal
      ? 'Reject'
      : isConflict
        ? 'Use Disk Version'
        : diff.source === 'git' || diff.source === 'session'
          ? 'Revert'
          : 'Close'
    const rejectIcon = isAgentProposal || diff.source === 'cli' ? 'close' : 'undo'
    rejectBtn.append(svgIcon(rejectIcon, 'diff-btn-ic'), h('span', '', rejectLabel))
    rejectBtn.title = isAgentProposal
      ? 'Reject proposed changes'
      : isConflict
        ? 'Discard unsaved local edits and load disk version'
        : diff.source === 'git'
          ? 'Revert file to Git HEAD'
          : diff.source === 'session'
            ? 'Revert file to snapshot baseline'
            : 'Close diff'
    rejectBtn.addEventListener('click', () => {
      ctx.onDiffResolve?.('reject', currentProposedText())
    })
    actions.append(rejectBtn)

    if (diff.editable || isAgentProposal) {
      const acceptBtn = h('button', 'diff-act-btn diff-act-accept')
      acceptBtn.type = 'button'
      const acceptLabel = isAgentProposal ? 'Accept' : isConflict ? 'Keep Mine (Save)' : 'Apply'
      acceptBtn.append(svgIcon('check', 'diff-btn-ic'), h('span', '', acceptLabel))
      acceptBtn.title = isAgentProposal
        ? 'Accept changes (Ctrl+S)'
        : isConflict
          ? 'Save your edits to disk (Ctrl+S)'
          : 'Save changes to file (Ctrl+S)'
      acceptBtn.addEventListener('click', () => {
        ctx.onDiffResolve?.('accept', currentProposedText())
      })
      actions.append(acceptBtn)
    }

    right.append(navGroup, seg, actions)
    header.append(left, right)
    return header
  }

  function renderStatusBar(status: HTMLElement): void {
    status.replaceChildren()
    const wrap = h('div', 'ed-status-items')
    statusSummaryEl = h('span', 'ed-status-item')
    const sourceItem = h('span', 'ed-status-item', SOURCE_LABELS[diff.source])
    statusLangEl = h('span', 'ed-status-item ed-status-lang', languageName)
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
      bodyEl = body

      renderStatusBar(nextSlots.status)
      const initialWidth = host.clientWidth || root.clientWidth || 800
      mountMergeWidget(preferredLayout(initialWidth))
      loadLanguageIfNeeded()

      resizeObserver = new ResizeObserver((entries) => {
        if (disposed || layoutOverride) return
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
      if (resizeObserver) {
        resizeObserver.disconnect()
        resizeObserver = null
      }
      destroyMergeViews()
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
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
      const cmds: ModeCommand[] = [
        {
          id: 'diff.nextChange',
          label: 'Next Diff Change',
          category: 'Diff',
          run: () => navigateChunk('next')
        },
        {
          id: 'diff.prevChange',
          label: 'Previous Diff Change',
          category: 'Diff',
          run: () => navigateChunk('prev')
        },
        {
          id: 'diff.toggleLayout',
          label: activeLayout === 'side-by-side' ? 'Switch to Unified Diff' : 'Switch to Side-by-Side Diff',
          category: 'Diff',
          run: () => setLayout(activeLayout === 'side-by-side' ? 'unified' : 'side-by-side')
        },
        {
          id: 'diff.reject',
          label:
            diff.source === 'claude' || diff.source === 'mcp'
              ? 'Reject Diff'
              : diff.source === 'conflict'
                ? 'Use Disk Version'
                : diff.source === 'cli'
                  ? 'Close Diff'
                  : 'Revert File',
          category: 'Diff',
          run: () => ctx.onDiffResolve?.('reject', currentProposedText())
        }
      ]
      if (diff.editable || diff.source === 'claude' || diff.source === 'mcp') {
        cmds.push({
          id: 'diff.accept',
          label:
            diff.source === 'claude' || diff.source === 'mcp'
              ? 'Accept Diff'
              : diff.source === 'conflict'
                ? 'Keep Mine (Save)'
                : 'Apply Diff Changes',
          category: 'Diff',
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

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      loadedSupport = null
    }
  }

  return instance
}

export const diffMode: EditorModeContribution = {
  id: 'diff',
  label: 'Diff Review',
  kind: 'text',
  priority: 200,
  matches: (_p, _e, doc) => !!doc?.diff,
  load: async () => createDiffMode
}
