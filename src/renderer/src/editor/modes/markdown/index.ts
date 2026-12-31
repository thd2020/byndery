import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import {
  bracketMatching,
  codeFolding,
  foldAll,
  foldGutter,
  foldKeymap,
  indentOnInput,
  LanguageDescription,
  unfoldAll,
  type Language
} from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorSelection, EditorState, type Extension } from '@codemirror/state'
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection
} from '@codemirror/view'
import { t, uiLocale } from '../../../../../shared/i18n/index.ts'
import { basename, dirname, relativeFrom } from '../../../../../shared/paths'
import type { EditorSettings, MarkdownViewMode, ProseFontMode } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import {
  applyMinimalDiff,
  baseThemeExtensions,
  clearFlashTimer,
  flashEffect,
  flashField,
  loadLanguageByName
} from '../../cm-core'
import { createLanguageIntelligence } from '../../intelligence'
import type {
  EditorModeContribution,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes'
import { BlockHandlesController } from './block-handles'
import { BubbleToolbarController } from './bubble-toolbar'
import { SplitPreviewPane, buildStandaloneHtml, triggerPrintPdf, type RenderDocOptions } from './export'
import {
  docIndexField,
  hideFootnoteTooltip,
  livePreviewExtension,
  setMdDarkEffect,
  setMdDocPathEffect,
  setMdDragFreezeEffect,
  setMdFocusModeEffect,
  setMdFocusedEffect,
  setMdLocaleEffect
} from './live-preview'
import './markdown.css'
import { OutlinePanel, updateTocInView } from './outline'
import { closeAllRichBlockOverlays, flushActiveFrontmatterInputs } from './rich-blocks'
import { SlashMenuController } from './slash-menu'
import {
  computeDocStats,
  computeTextStats,
  smartEditExtension,
  toggleTaskCommand
} from './smart-edit'
import { flushActiveTableWidgets, formatTableAtCursor } from './table-widget'

interface StashedMarkdownState {
  cmState: EditorState
  viewMode: MarkdownViewMode
  outlineOpen: boolean
  scrollTop: number
  splitRatio: number
}

function proseFontCssFor(mode: ProseFontMode, customFamily?: string): string {
  if (customFamily && customFamily.trim()) return customFamily.trim()
  if (mode === 'sans') {
    return "-apple-system, BlinkMacSystemFont, 'Segoe UI Variable', 'Segoe UI', Inter, 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif"
  }
  if (mode === 'mono') {
    return "var(--font-mono, 'Cascadia Mono', 'JetBrains Mono', ui-monospace, monospace)"
  }
  return "'Source Serif 4 Variable', 'Source Serif 4', 'Source Han Serif SC', 'Noto Serif CJK SC', 'Songti SC', Georgia, serif"
}

function eolLabel(eol: '\n' | '\r\n' | '\r'): string {
  if (eol === '\r\n') return 'CRLF'
  if (eol === '\r') return 'CR'
  return 'LF'
}

export function createMarkdownMode(ctx: ModeHostContext): EditorModeInstance {
  let settings: EditorSettings = { ...ctx.settings() }
  let dark = ctx.isDark()
  let viewMode: MarkdownViewMode = settings.defaultMarkdownView || 'visual'
  let outlineOpen = !!settings.markdownOutline
  let typewriterMode = !!settings.markdownTypewriter
  let focusMode = !!settings.markdownFocus
  let alwaysDarkCode = !!settings.markdownAlwaysDarkCode
  let proseFont: ProseFontMode = settings.proseFont || 'serif'
  let proseFontSize = settings.proseFontSize || 16
  let proseLineHeight = settings.proseLineHeight || 1.72
  let proseMaxWidth = settings.proseMaxWidth ?? 820
  let splitRatio = 0.5

  let currentText = ctx.doc.text ?? ''
  let savedText = ctx.doc.savedText ?? currentText
  let savedEol: '\n' | '\r\n' | '\r' = ctx.doc.eol
  let lastDocPath = ctx.doc.path
  let stashedState: EditorState | null = null
  let savedScrollTop = 0
  let pendingGoto: { line: number; col: number } | null = null
  let mountScrollRaf: number | null = null
  let disposed = false
  let appliedViewMode: MarkdownViewMode = viewMode
  let inCmUpdate = false
  let outlineForceInNarrowSplit = false
  let layoutResizeObserver: ResizeObserver | null = null

  // Compartments for instant <1ms mode/theme/wrap reconfiguring
  const themeSlot = new Compartment()
  const modeSlot = new Compartment()
  const wrapSlot = new Compartment()

  const intelligence = createLanguageIntelligence({
    modeKind: 'markdown',
    getPath: () => ctx.doc.path,
    getLanguageId: () => 'markdown',
    getRoot: () => ctx.root(),
    getSettings: () => settings,
    isDark: () => dark,
    openFile: (path, opts) => ctx.openFile(path, opts),
    openExternal: (url) => ctx.openExternal(url),
    notify: (msg, kind) => ctx.notify(msg, kind),
    isActive: () => viewMode !== 'visual'
  })

  // Cache for fenced-code languages resolved through cm-core `loadLanguageByName`
  const resolvedCodeLangs = new Map<string, Language>()
  const loadingCodeLangs = new Set<string>()

  // Live DOM references (created on mount, cleaned on unmount)
  let view: EditorView | null = null
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLElement | null = null
  let sashEl: HTMLElement | null = null
  let previewHostEl: HTMLElement | null = null
  let previewPane: SplitPreviewPane | null = null
  let outlinePanel: OutlinePanel | null = null
  let aaPopoverEl: HTMLElement | null = null
  let aaBtnEl: HTMLButtonElement | null = null
  let outlineBtnEl: HTMLButtonElement | null = null
  const segBtns = new Map<MarkdownViewMode, HTMLButtonElement>()

  // Status bar elements
  let statusStatsEl: HTMLSpanElement | null = null
  let statusPosEl: HTMLSpanElement | null = null
  let statusEolEl: HTMLButtonElement | null = null
  let statusModeBtn: HTMLButtonElement | null = null

  // Interactive controllers
  const slashMenu = new SlashMenuController(() => viewMode === 'visual')
  const bubbleToolbar = new BubbleToolbarController(() => viewMode === 'visual')
  const blockHandles = new BlockHandlesController({
    isVisualMode: () => viewMode === 'visual',
    onInsertBelow: (v) => slashMenu.openAtCursor(v),
    notify: (msg, kind) => ctx.notify(msg, kind)
  })

  let statsTimer: number | null = null
  let outlineTimer: number | null = null
  let scrollSpyRaf: number | null = null
  let editorScrollLock = false
  let editorScrollLockTimer: number | null = null

  const onOutsideAaDown = (e: MouseEvent): void => {
    if (!aaPopoverEl) return
    const target = e.target as Node | null
    if (aaPopoverEl.contains(target) || aaBtnEl?.contains(target)) return
    closeAaPopover()
  }

  const onEscapeAa = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && aaPopoverEl) closeAaPopover()
  }

  function flushActiveWidgets(preserveInput: boolean): void {
    if (inCmUpdate || !rootEl) return
    flushActiveTableWidgets(rootEl, { preserveInput })
    flushActiveFrontmatterInputs(rootEl)
  }

  function resolveCodeLanguage(info: string): Language | LanguageDescription | null {
    const key = info.trim().split(/[\s,{]/)[0]?.toLowerCase() ?? ''
    if (!key || key === 'mermaid' || key === 'math' || key === 'latex' || key === 'tex') return null
    const cached = resolvedCodeLangs.get(key)
    if (cached) return cached
    const direct = LanguageDescription.matchLanguageName(languages, key, true)
    if (direct) return direct
    if (!loadingCodeLangs.has(key)) {
      loadingCodeLangs.add(key)
      void loadLanguageByName(key).then((sup) => {
        loadingCodeLangs.delete(key)
        if (!sup || disposed) return
        resolvedCodeLangs.set(key, sup.language)
        if (view) view.dispatch({})
      })
    }
    return null
  }

  function modeSpecificExtensions(mode: MarkdownViewMode): Extension {
    if (mode === 'visual') {
      return [
        EditorView.editorAttributes.of({ class: 'md-visual-cm' }),
        livePreviewExtension({
          docPath: () => ctx.doc.path,
          isDark: () => dark,
          isFocusMode: () => focusMode,
          openLink: (target, external) => {
            if (external) ctx.openExternal(target)
            else void ctx.openFile(target, { pin: true })
          },
          jumpToLine: (line) => goto(line, 1)
        })
      ]
    }
    return [
      EditorView.editorAttributes.of({ class: 'md-source-cm' }),
      ...(settings.lineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
      highlightActiveLine(),
      foldGutter({
        markerDOM(open) {
          const el = h('span', `cm-fold-marker ${open ? 'open' : 'closed'}`, open ? '▾' : '▸')
          return el
        }
      })
    ]
  }

  function wrapExtensionsFor(mode: MarkdownViewMode): Extension {
    if (mode === 'visual' || mode === 'split') return EditorView.lineWrapping
    return settings.wordWrap ? EditorView.lineWrapping : []
  }

  function buildExtensions(): Extension[] {
    appliedViewMode = viewMode
    return [
      highlightSpecialChars(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      rectangularSelection(),
      crosshairCursor(),
      highlightSelectionMatches(),
      codeFolding(),
      search({ top: true }),
      flashField,
      markdown({
        base: markdownLanguage,
        codeLanguages: resolveCodeLanguage,
        addKeymap: false,
        pasteURLAsLink: false
      }),
      docIndexField,
      themeSlot.of(baseThemeExtensions(dark, settings)),
      wrapSlot.of(wrapExtensionsFor(viewMode)),
      modeSlot.of(modeSpecificExtensions(viewMode)),
      intelligence.extension,
      smartEditExtension({
        saveAsset: (bytes, name) => ctx.saveAsset(bytes, name),
        notify: (msg, kind) => ctx.notify(msg, kind)
      }),
      slashMenu.extension(),
      bubbleToolbar.extension(),
      keymap.of([
        {
          key: 'Mod-e',
          run: () => {
            toggleVisualSource()
            return true
          }
        },
        {
          key: 'Mod-\\',
          run: () => {
            toggleSplitView()
            return true
          }
        },
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        indentWithTab
      ]),
      EditorView.updateListener.of((u) => {
        if (disposed) return
        inCmUpdate = true
        try {
          if (u.docChanged) {
            currentText = u.state.doc.toString()
            ctx.doc.text = currentText
            ctx.onDirtyChange(isDirtyNow())
            scheduleStatsUpdate(u.state)
            scheduleOutlineUpdate()
            if (viewMode === 'split' && previewPane) {
              previewPane.scheduleRender(currentText)
            }
          }
          if (u.selectionSet || u.docChanged) {
            updateCursorStatus(u.state)
            if (!u.state.selection.main.empty) scheduleStatsUpdate(u.state)
            ctx.onSelectionChange()
            if (typewriterMode && viewMode === 'visual' && u.view.hasFocus) {
              centerCaretTypewriter(u.view)
            }
          }
        } finally {
          inCmUpdate = false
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

  function syncModeSlot(force = false): void {
    const needsSync =
      force ||
      appliedViewMode !== viewMode ||
      (view != null && (viewMode === 'visual') !== view.dom.classList.contains('md-visual-cm'))
    if (!needsSync) return

    appliedViewMode = viewMode
    const effects = [
      modeSlot.reconfigure(modeSpecificExtensions(viewMode)),
      wrapSlot.reconfigure(wrapExtensionsFor(viewMode)),
      intelligence.reconfigureEffect()
    ]

    if (view) {
      view.dispatch({ effects })
      if (viewMode === 'visual' && view.hasFocus) {
        view.dispatch({ effects: setMdFocusedEffect.of(true) })
      }
      view.requestMeasure()
    } else if (stashedState) {
      stashedState = stashedState.update({ effects }).state
    }
  }

  function renderDocOptions(): RenderDocOptions {
    return {
      docPath: ctx.doc.path,
      dark,
      proseFontCss: proseFontCssFor(proseFont, settings.proseFontFamily),
      proseSizePx: proseFontSize,
      proseLineHeight,
      maxWidthCss: proseMaxWidth <= 0 ? '100%' : `${proseMaxWidth}px`,
      alwaysDarkCode
    }
  }

  function applyVisualTokens(): void {
    if (!rootEl) return
    rootEl.dataset.view = viewMode
    rootEl.dataset.darkCode = alwaysDarkCode ? '1' : '0'
    rootEl.dataset.typewriter = typewriterMode && viewMode === 'visual' ? '1' : '0'
    rootEl.dataset.focus = focusMode && viewMode === 'visual' ? '1' : '0'
    rootEl.style.setProperty('--md-prose-font', proseFontCssFor(proseFont, settings.proseFontFamily))
    rootEl.style.setProperty('--md-prose-size', `${proseFontSize}px`)
    rootEl.style.setProperty('--md-prose-lh', String(proseLineHeight))
    rootEl.style.setProperty('--md-max-width', proseMaxWidth <= 0 ? '100%' : `${proseMaxWidth}px`)
    rootEl.style.setProperty('--md-split-left', `${Math.round(splitRatio * 1000) / 10}%`)
  }

  function setViewMode(next: MarkdownViewMode): void {
    const domSynced =
      !rootEl ||
      (rootEl.dataset.view === next &&
        (!view || (next === 'visual') === view.dom.classList.contains('md-visual-cm')))
    if (next === viewMode && appliedViewMode === next && domSynced) return

    flushActiveWidgets(false)
    const prev = viewMode
    viewMode = next
    if (next !== 'split') outlineForceInNarrowSplit = false

    closeAaPopover()
    closeAllRichBlockOverlays()
    hideFootnoteTooltip()
    slashMenu.close()
    bubbleToolbar.hide()

    syncModeSlot(true)
    applyVisualTokens()
    syncToolbarState()
    syncOutlineLayout()
    syncSplitPreview(prev !== 'split' && viewMode === 'split')
    updateModeStatusLabel()
  }

  function toggleVisualSource(): void {
    setViewMode(viewMode === 'visual' ? 'source' : 'visual')
  }

  function toggleSplitView(): void {
    setViewMode(viewMode === 'split' ? 'visual' : 'split')
  }

  function syncSplitPreview(justOpened: boolean): void {
    if (!previewHostEl || !sashEl) return
    const show = viewMode === 'split'
    previewHostEl.hidden = !show
    sashEl.hidden = !show
    if (!show) return

    if (!previewPane) {
      previewPane = new SplitPreviewPane({
        getOptions: renderDocOptions,
        openFile: (path) => void ctx.openFile(path, { pin: true }),
        openExternal: (url) => ctx.openExternal(url),
        onScrollToLine: (line) => {
          if (!view) return
          const clamped = Math.max(1, Math.min(line, view.state.doc.lines))
          const pos = view.state.doc.line(clamped).from
          editorScrollLock = true
          view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 16 }) })
          if (editorScrollLockTimer !== null) clearTimeout(editorScrollLockTimer)
          editorScrollLockTimer = window.setTimeout(() => {
            editorScrollLock = false
          }, 90)
        }
      })
      previewHostEl.replaceChildren(previewPane.el)
    }
    previewPane.scheduleRender(currentText, justOpened)
  }

  const SPLIT_OUTLINE_HIDE_PX = 860
  const SPLIT_OUTLINE_NARROW_PX = 1080

  function syncOutlineLayout(): void {
    if (!slots) return
    const containerW = slots.rail.parentElement?.clientWidth || rootEl?.clientWidth || 0
    const autoCollapse =
      viewMode === 'split' &&
      containerW > 0 &&
      containerW < SPLIT_OUTLINE_HIDE_PX &&
      !outlineForceInNarrowSplit
    const show = outlineOpen && !autoCollapse

    slots.rail.hidden = !show
    if (show) {
      const narrow = viewMode === 'split' && containerW > 0 && containerW < SPLIT_OUTLINE_NARROW_PX
      slots.rail.dataset.narrow = narrow ? '1' : '0'
      if (!outlinePanel) {
        outlinePanel = new OutlinePanel({
          onJump: (line) => goto(line, 1),
          onUpdateToc: () => void runUpdateToc(),
          onClose: () => setOutlineOpen(false, true)
        })
        slots.rail.replaceChildren(outlinePanel.el)
      } else if (!outlinePanel.el.isConnected) {
        slots.rail.replaceChildren(outlinePanel.el)
      }
      outlinePanel.updateDocument(currentText)
      syncScrollSpy()
    } else {
      delete slots.rail.dataset.narrow
    }
    outlineBtnEl?.setAttribute('aria-pressed', String(show))
  }

  function isDirtyNow(): boolean {
    return currentText !== savedText || ctx.doc.eol !== savedEol
  }

  function toggleEol(): void {
    ctx.doc.eol = ctx.doc.eol === '\r\n' ? '\n' : '\r\n'
    if (statusEolEl) statusEolEl.textContent = eolLabel(ctx.doc.eol)
    ctx.onDirtyChange(isDirtyNow())
  }

  function toggleOutline(): void {
    const currentlyShown = slots ? !slots.rail.hidden : outlineOpen
    setOutlineOpen(!currentlyShown, true)
  }

  function setOutlineOpen(open: boolean, persist = false): void {
    if (open && viewMode === 'split') {
      const containerW = slots?.rail.parentElement?.clientWidth || rootEl?.clientWidth || 0
      if (containerW > 0 && containerW < SPLIT_OUTLINE_HIDE_PX) {
        outlineForceInNarrowSplit = true
      }
    } else if (!open) {
      outlineForceInNarrowSplit = false
    }
    outlineOpen = open
    syncOutlineLayout()
    if (persist) void api.settings.set(['editor', 'markdownOutline'], outlineOpen)
  }

  function centerCaretTypewriter(v: EditorView): void {
    const head = v.state.selection.main.head
    const coords = v.coordsAtPos(head)
    if (!coords) return
    const scroller = v.scrollDOM
    const rect = scroller.getBoundingClientRect()
    const targetY = rect.top + rect.height * 0.44
    const delta = coords.top - targetY
    if (Math.abs(delta) > 22) {
      scroller.scrollTop += delta
    }
  }

  function syncScrollSpy(): void {
    if (!view) return
    const rect = view.scrollDOM.getBoundingClientRect()
    const contentRect = view.contentDOM.getBoundingClientRect()
    const probeX = Math.max(
      rect.left + 16,
      Math.min(contentRect.left + Math.min(contentRect.width * 0.5, 160), rect.right - 16)
    )
    const topPos = view.posAtCoords({ x: probeX, y: rect.top + 24 })
    const topLine = topPos != null ? view.state.doc.lineAt(topPos).number : 1
    if (outlineOpen && outlinePanel) outlinePanel.setActiveLine(topLine)
    if (viewMode === 'split' && previewPane && !editorScrollLock) {
      previewPane.syncFromEditorLine(topLine)
    }
  }

  function handleEditorScroll(): void {
    if (scrollSpyRaf !== null) return
    scrollSpyRaf = requestAnimationFrame(() => {
      scrollSpyRaf = null
      syncScrollSpy()
    })
  }

  function scheduleOutlineUpdate(): void {
    if (!outlineOpen || !outlinePanel) return
    if (outlineTimer !== null) clearTimeout(outlineTimer)
    outlineTimer = window.setTimeout(() => {
      outlineTimer = null
      outlinePanel?.updateDocument(currentText)
      syncScrollSpy()
    }, 150)
  }

  function scheduleStatsUpdate(state: EditorState): void {
    if (statsTimer !== null) clearTimeout(statsTimer)
    statsTimer = window.setTimeout(() => {
      statsTimer = null
      renderStatsNow(state)
    }, 80)
  }

  function renderStatsNow(state: EditorState): void {
    if (!statusStatsEl) return
    const sel = state.selection.main
    if (!sel.empty) {
      const st = computeTextStats(state.doc.sliceString(sel.from, sel.to))
      statusStatsEl.textContent = t('modes.markdown.status.selectedStats', {
        words: t('modes.markdown.wordCount', { count: st.words }),
        chars: t('modes.markdown.charCount', { count: st.chars })
      })
      return
    }
    const st = computeDocStats(state.doc)
    const words = t('modes.markdown.wordCount', { count: st.words })
    const chars = t('modes.markdown.charCount', { count: st.chars })
    statusStatsEl.textContent =
      st.readingMinutes > 0
        ? t('modes.markdown.status.docStatsWithTime', {
            words,
            chars,
            readingTime: t('modes.markdown.readingTime', { count: st.readingMinutes })
          })
        : t('modes.markdown.status.docStats', { words, chars })
  }

  function updateCursorStatus(state: EditorState): void {
    if (!statusPosEl) return
    const head = state.selection.main.head
    const line = state.doc.lineAt(head)
    statusPosEl.textContent = t('modes.markdown.status.cursorPosition', {
      line: String(line.number),
      col: String(head - line.from + 1)
    })
  }

  function updateModeStatusLabel(): void {
    if (!statusModeBtn) return
    statusModeBtn.textContent =
      viewMode === 'visual'
        ? t('modes.markdown.view.visual')
        : viewMode === 'split'
          ? t('modes.markdown.view.split')
          : t('modes.markdown.view.source')
  }

  function syncToolbarState(): void {
    for (const [m, btn] of segBtns) {
      const active = m === viewMode
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
    outlineBtnEl?.setAttribute('aria-pressed', String(outlineOpen))
  }

  // ---------------------------------------------------------------------------
  // Document Actions (TOC, Export HTML, Print PDF)
  // ---------------------------------------------------------------------------

  function runUpdateToc(): void {
    if (!view) return
    const changed = updateTocInView(view, true)
    ctx.notify(changed ? t('modes.markdown.toc.updated') : t('modes.markdown.toc.upToDate'), 'info')
  }

  async function runExportHtml(): Promise<void> {
    const base = (ctx.doc.untitled || basename(ctx.doc.path) || 'document').replace(/\.(md|markdown|mdx)$/i, '')
    const html = await buildStandaloneHtml(base, currentText, {
      ...renderDocOptions(),
      onWarning: (msg) => ctx.notify(msg, 'warn')
    })
    await ctx.exportHtml(`${base}.html`, html)
  }

  async function runExportPdf(): Promise<void> {
    await triggerPrintPdf(currentText, renderDocOptions())
  }

  // ---------------------------------------------------------------------------
  // Aa Display Settings Popover (Typography, Width, Typewriter, Focus, Exports)
  // ---------------------------------------------------------------------------

  function closeAaPopover(): void {
    document.removeEventListener('mousedown', onOutsideAaDown, true)
    document.removeEventListener('keydown', onEscapeAa, true)
    aaPopoverEl?.remove()
    aaPopoverEl = null
    aaBtnEl?.setAttribute('aria-expanded', 'false')
  }

  function toggleAaPopover(): void {
    if (aaPopoverEl) {
      closeAaPopover()
      return
    }
    if (!aaBtnEl) return

    const pop = h('div', 'md-aa-popover')
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', t('modes.markdown.display.title'))
    pop.setAttribute('data-own-keys', '1')

    // 1. Prose Font
    const fontSec = h('div', 'md-aa-group')
    fontSec.append(h('div', 'md-aa-label', t('modes.markdown.display.typography')))
    const fontSeg = h('div', 'md-aa-seg')
    for (const [val, label] of [
      ['serif', t('modes.markdown.display.fontSerif')],
      ['sans', t('modes.markdown.display.fontSans')],
      ['mono', t('modes.markdown.display.fontMono')]
    ] as const) {
      const b = h('button', `md-aa-seg-btn${proseFont === val ? ' is-active' : ''}`, label)
      b.type = 'button'
      b.addEventListener('click', () => {
        proseFont = val
        for (const c of fontSeg.children) c.classList.remove('is-active')
        b.classList.add('is-active')
        applyVisualTokens()
        void api.settings.set(['editor', 'proseFont'], val)
      })
      fontSeg.append(b)
    }
    fontSec.append(fontSeg)

    // 2. Font Size slider (13-22px)
    const sizeSec = h('div', 'md-aa-group')
    const sizeRow = h('div', 'md-aa-row-head')
    const sizeVal = h('span', 'md-aa-val', `${proseFontSize}px`)
    sizeRow.append(h('span', 'md-aa-label', t('modes.markdown.display.fontSize')), sizeVal)
    const slider = h('input', 'md-aa-slider')
    slider.type = 'range'
    slider.min = '13'
    slider.max = '22'
    slider.step = '1'
    slider.value = String(proseFontSize)
    slider.addEventListener('input', () => {
      proseFontSize = Number(slider.value)
      sizeVal.textContent = `${proseFontSize}px`
      applyVisualTokens()
    })
    slider.addEventListener('change', () => {
      void api.settings.set(['editor', 'proseFontSize'], proseFontSize)
    })
    sizeSec.append(sizeRow, slider)

    // 3. Reading Width
    const widthSec = h('div', 'md-aa-group')
    widthSec.append(h('div', 'md-aa-label', t('modes.markdown.display.readingWidth')))
    const widthSeg = h('div', 'md-aa-seg')
    for (const [val, label] of [
      [680, '680'],
      [820, '820'],
      [1040, '1040'],
      [0, t('modes.markdown.display.widthFull')]
    ] as const) {
      const active = (val === 0 && proseMaxWidth <= 0) || proseMaxWidth === val
      const b = h('button', `md-aa-seg-btn${active ? ' is-active' : ''}`, label)
      b.type = 'button'
      b.addEventListener('click', () => {
        proseMaxWidth = val
        for (const c of widthSeg.children) c.classList.remove('is-active')
        b.classList.add('is-active')
        applyVisualTokens()
        void api.settings.set(['editor', 'proseMaxWidth'], val)
      })
      widthSeg.append(b)
    }
    widthSec.append(widthSeg)

    // 4. Writing Modes & Code Theme Toggles
    const togglesSec = h('div', 'md-aa-toggles')
    const makeToggle = (label: string, initial: boolean, onToggle: (next: boolean) => void): HTMLElement => {
      const row = h('label', 'md-aa-toggle-row')
      const text = h('span', '', label)
      const inp = document.createElement('input')
      inp.type = 'checkbox'
      inp.className = 'md-aa-switch'
      inp.checked = initial
      inp.addEventListener('change', () => onToggle(inp.checked))
      row.append(text, inp)
      return row
    }

    togglesSec.append(
      makeToggle(t('modes.markdown.display.typewriterMode'), typewriterMode, (next) => {
        typewriterMode = next
        applyVisualTokens()
        if (next && view && viewMode === 'visual') centerCaretTypewriter(view)
        void api.settings.set(['editor', 'markdownTypewriter'], next)
      }),
      makeToggle(t('modes.markdown.display.focusMode'), focusMode, (next) => {
        focusMode = next
        applyVisualTokens()
        if (view && viewMode === 'visual') view.dispatch({ effects: setMdFocusModeEffect.of(next) })
        void api.settings.set(['editor', 'markdownFocus'], next)
      }),
      makeToggle(t('modes.markdown.display.alwaysDarkCode'), alwaysDarkCode, (next) => {
        alwaysDarkCode = next
        applyVisualTokens()
        void api.settings.set(['editor', 'markdownAlwaysDarkCode'], next)
      })
    )

    // 5. Document Actions (TOC, Export HTML, Print / Export PDF)
    const actionsSec = h('div', 'md-aa-actions')
    const addAct = (label: string, iconName: Parameters<typeof svgIcon>[0], fn: () => void): void => {
      const btn = h('button', 'md-aa-act-btn')
      btn.type = 'button'
      btn.append(svgIcon(iconName, 'ic-xs'), h('span', '', label))
      btn.addEventListener('click', () => {
        closeAaPopover()
        fn()
      })
      actionsSec.append(btn)
    }

    addAct(t('modes.markdown.display.updateToc'), 'list', runUpdateToc)
    addAct(t('modes.markdown.display.exportHtml'), 'export', () => void runExportHtml())
    addAct(t('modes.markdown.display.exportPdf'), 'fileMd', () => void runExportPdf())

    pop.append(fontSec, sizeSec, widthSec, h('div', 'md-aa-sep'), togglesSec, h('div', 'md-aa-sep'), actionsSec)
    document.body.append(pop)

    const r = aaBtnEl.getBoundingClientRect()
    const popW = 264
    const left = Math.max(10, Math.min(r.right - popW, window.innerWidth - popW - 10))
    const top = Math.min(window.innerHeight - (pop.offsetHeight || 380) - 10, r.bottom + 6)
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(Math.max(8, top))}px`

    aaPopoverEl = pop
    aaBtnEl.setAttribute('aria-expanded', 'true')
    document.addEventListener('mousedown', onOutsideAaDown, true)
    document.addEventListener('keydown', onEscapeAa, true)
  }

  // ---------------------------------------------------------------------------
  // Toolbar & Status Bar Builders
  // ---------------------------------------------------------------------------

  function buildToolbar(toolbarSlot: HTMLElement): void {
    segBtns.clear()
    const wrap = h('div', 'md-toolbar')

    const seg = h('div', 'md-seg')
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', t('modes.markdown.toolbar.viewModeAria'))
    const modes: Array<[MarkdownViewMode, string, string]> = [
      ['visual', t('modes.markdown.view.visual'), t('modes.markdown.toolbar.visualTip')],
      ['split', t('modes.markdown.view.split'), t('modes.markdown.toolbar.splitTip')],
      ['source', t('modes.markdown.view.source'), t('modes.markdown.toolbar.sourceTip')]
    ]
    for (const [id, label, tip] of modes) {
      const btn = h('button', `md-seg-btn${viewMode === id ? ' is-active' : ''}`, label)
      btn.type = 'button'
      btn.title = tip
      btn.setAttribute('aria-pressed', String(viewMode === id))
      btn.addEventListener('click', () => setViewMode(id))
      segBtns.set(id, btn)
      seg.append(btn)
    }

    const outBtn = h('button', 'ed-tb-btn md-tb-icon')
    outBtn.type = 'button'
    outBtn.title = t('modes.markdown.toolbar.toggleOutlineTip')
    outBtn.setAttribute('aria-pressed', String(outlineOpen))
    outBtn.append(svgIcon('outline', 'ed-tb-ic'))
    outBtn.addEventListener('click', () => {
      toggleOutline()
    })
    outlineBtnEl = outBtn

    const aaBtn = h('button', 'ed-tb-btn md-aa-btn', 'Aa')
    aaBtn.type = 'button'
    aaBtn.title = t('modes.markdown.toolbar.displaySettingsTip')
    aaBtn.setAttribute('aria-haspopup', 'dialog')
    aaBtn.setAttribute('aria-expanded', 'false')
    aaBtn.addEventListener('click', () => toggleAaPopover())
    aaBtnEl = aaBtn

    wrap.append(seg, outBtn, aaBtn)
    toolbarSlot.replaceChildren(wrap)
  }

  function buildStatusBar(statusSlot: HTMLElement, state: EditorState): void {
    const bar = h('div', 'md-status')
    const left = h('div', 'md-status-left')
    const right = h('div', 'md-status-right')

    statusStatsEl = h('span', 'md-status-item md-status-stats')
    left.append(statusStatsEl)

    statusPosEl = h('span', 'md-status-item')
    statusEolEl = h('button', 'md-status-item md-status-btn md-status-muted', eolLabel(ctx.doc.eol))
    statusEolEl.type = 'button'
    statusEolEl.title = t('modes.markdown.status.eolTip')
    statusEolEl.addEventListener('click', toggleEol)
    statusModeBtn = h('button', 'md-status-item md-status-mode-btn')
    statusModeBtn.type = 'button'
    statusModeBtn.title = t('modes.markdown.status.cycleViewTip')
    statusModeBtn.addEventListener('click', () => {
      const next: MarkdownViewMode = viewMode === 'visual' ? 'split' : viewMode === 'split' ? 'source' : 'visual'
      setViewMode(next)
    })

    right.append(statusPosEl, statusEolEl, statusModeBtn)
    bar.append(left, right)
    statusSlot.replaceChildren(bar)

    renderStatsNow(state)
    updateCursorStatus(state)
    updateModeStatusLabel()
  }

  function wireSplitSash(sash: HTMLElement): void {
    sash.addEventListener('pointerdown', (e) => {
      if (!rootEl) return
      e.preventDefault()
      sash.setPointerCapture(e.pointerId)
      sash.classList.add('is-dragging')
      const rect = rootEl.getBoundingClientRect()
      const move = (ev: PointerEvent): void => {
        if (rect.width <= 0) return
        const ratio = (ev.clientX - rect.left) / rect.width
        splitRatio = Math.max(0.24, Math.min(0.76, ratio))
        applyVisualTokens()
      }
      const up = (ev?: PointerEvent): void => {
        sash.classList.remove('is-dragging')
        if (ev && sash.hasPointerCapture(ev.pointerId)) {
          try {
            sash.releasePointerCapture(ev.pointerId)
          } catch {
            // ignore
          }
        }
        sash.removeEventListener('pointermove', move)
        sash.removeEventListener('pointerup', up)
        sash.removeEventListener('pointercancel', up)
      }
      sash.addEventListener('pointermove', move)
      sash.addEventListener('pointerup', up)
      sash.addEventListener('pointercancel', up)
    })
    sash.addEventListener('dblclick', () => {
      splitRatio = 0.5
      applyVisualTokens()
    })
  }

  // ---------------------------------------------------------------------------
  // EditorModeInstance Lifecycle Methods
  // ---------------------------------------------------------------------------

  function mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
    unmount()
    slots = nextSlots

    const root = h('div', 'md-root')
    const editorPane = h('div', 'md-editor-pane')
    const sash = h('div', 'md-split-sash')
    sash.hidden = viewMode !== 'split'
    const previewHost = h('div', 'md-preview-pane')
    previewHost.hidden = viewMode !== 'split'

    wireSplitSash(sash)
    root.append(editorPane, sash, previewHost)

    // Handle OS image drag-drop custom event forwarded from main.ts
    root.addEventListener('byndery:drop-image', (ev) => {
      const v = view
      if (!v || !v.dom.isConnected) return
      const detail = (ev as CustomEvent<{ path?: string; paths?: string[]; x?: number; y?: number }>).detail
      const rawPaths = detail?.paths ?? (detail?.path ? [detail.path] : [])
      if (rawPaths.length === 0) return
      const dropPos =
        detail && typeof detail.x === 'number' && typeof detail.y === 'number'
          ? (v.posAtCoords({ x: detail.x, y: detail.y }) ?? v.state.selection.main.head)
          : v.state.selection.main.head
      const clamped = Math.max(0, Math.min(dropPos, v.state.doc.length))
      const docDir = ctx.doc.path && !ctx.doc.path.startsWith('untitled:') ? dirname(ctx.doc.path) : ''
      const snippets = rawPaths.map((p) => {
        const name = basename(p)
        const alt = name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ')
        const rel = docDir ? relativeFrom(docDir, p) : null
        const target = rel ? (rel.startsWith('.') ? rel : `./${rel}`) : p
        return `![${alt}](${target})`
      })
      const insert = snippets.join('\n') + '\n'
      v.dispatch({
        changes: { from: clamped, to: clamped, insert },
        selection: { anchor: clamped + insert.length }
      })
      v.focus()
    })

    host.replaceChildren(root)

    rootEl = root
    sashEl = sash
    previewHostEl = previewHost

    const state = ensureState()
    stashedState = null
    view = new EditorView({ state, parent: editorPane })
    view.scrollDOM.addEventListener('scroll', handleEditorScroll, { passive: true })

    // Guarantee modeSlot and wrapSlot agree with viewMode on every mount / tab return!
    syncModeSlot(false)
    if (viewMode === 'visual') {
      view.dispatch({ effects: setMdLocaleEffect.of(uiLocale()) })
    }
    view.requestMeasure()

    blockHandles.attach(editorPane, view)
    bubbleToolbar.attach()
    applyVisualTokens()
    buildToolbar(nextSlots.toolbar)
    buildStatusBar(nextSlots.status, view.state)
    syncOutlineLayout()
    syncSplitPreview(viewMode === 'split')

    const observeTarget = nextSlots.rail.parentElement ?? root
    if (typeof ResizeObserver !== 'undefined' && observeTarget) {
      layoutResizeObserver = new ResizeObserver(() => {
        if (!disposed) syncOutlineLayout()
      })
      layoutResizeObserver.observe(observeTarget)
    }

    if (mountScrollRaf !== null) {
      cancelAnimationFrame(mountScrollRaf)
      mountScrollRaf = null
    }
    if (pendingGoto) {
      const target = pendingGoto
      pendingGoto = null
      mountScrollRaf = requestAnimationFrame(() => {
        mountScrollRaf = null
        if (view) goto(target.line, target.col)
      })
    } else if (savedScrollTop > 0) {
      const target = savedScrollTop
      mountScrollRaf = requestAnimationFrame(() => {
        mountScrollRaf = null
        if (view) view.scrollDOM.scrollTop = target
      })
    }
  }

  function unmount(): void {
    flushActiveWidgets(false)
    closeAaPopover()
    closeAllRichBlockOverlays()
    hideFootnoteTooltip()
    slashMenu.close()
    bubbleToolbar.detach()
    blockHandles.detach()

    if (mountScrollRaf !== null) {
      cancelAnimationFrame(mountScrollRaf)
      mountScrollRaf = null
    }

    if (layoutResizeObserver) {
      layoutResizeObserver.disconnect()
      layoutResizeObserver = null
    }
    if (scrollSpyRaf !== null) {
      cancelAnimationFrame(scrollSpyRaf)
      scrollSpyRaf = null
    }
    if (statsTimer !== null) {
      clearTimeout(statsTimer)
      statsTimer = null
    }
    if (outlineTimer !== null) {
      clearTimeout(outlineTimer)
      outlineTimer = null
    }

    if (view) {
      clearFlashTimer(view)
      const resetEffects = [
        flashEffect.of([]),
        ...(viewMode === 'visual'
          ? [setMdFocusedEffect.of(false), setMdDragFreezeEffect.of({ frozen: false })]
          : [])
      ]
      try {
        view.dispatch({ effects: resetEffects })
      } catch {
        // Ignore if view was already torn down.
      }
      savedScrollTop = view.scrollDOM.scrollTop
      stashedState = view.state
      view.scrollDOM.removeEventListener('scroll', handleEditorScroll)
      view.destroy()
      view = null
    }

    previewPane?.dispose()
    previewPane = null
    outlinePanel?.dispose()
    outlinePanel = null

    if (slots) {
      slots.toolbar.replaceChildren()
      slots.rail.replaceChildren()
      slots.rail.hidden = true
      delete slots.rail.dataset.narrow
      slots.status.replaceChildren()
      slots = null
    }

    rootEl?.remove()
    rootEl = null
    sashEl = null
    previewHostEl = null
    aaBtnEl = null
    outlineBtnEl = null
    statusStatsEl = null
    statusPosEl = null
    statusEolEl = null
    statusModeBtn = null
    segBtns.clear()
  }

  function stashState(): StashedMarkdownState {
    flushActiveWidgets(false)
    if (view) {
      savedScrollTop = view.scrollDOM.scrollTop
      stashedState = view.state
    }
    return {
      cmState: ensureState(),
      viewMode,
      outlineOpen,
      scrollTop: savedScrollTop,
      splitRatio
    }
  }

  function restoreState(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const s = raw as Partial<StashedMarkdownState>
    if (s.viewMode === 'visual' || s.viewMode === 'split' || s.viewMode === 'source') {
      viewMode = s.viewMode
    }
    if (typeof s.outlineOpen === 'boolean') outlineOpen = s.outlineOpen
    if (typeof s.scrollTop === 'number') savedScrollTop = s.scrollTop
    if (typeof s.splitRatio === 'number') splitRatio = s.splitRatio

    if (s.cmState instanceof EditorState) {
      currentText = s.cmState.doc.toString()
      const compatible = modeSlot.get(s.cmState) !== undefined
      const nextState = compatible
        ? s.cmState
        : EditorState.create({
            doc: currentText,
            selection: s.cmState.selection,
            extensions: buildExtensions()
          })
      if (view) {
        view.setState(nextState)
        stashedState = null
      } else {
        stashedState = nextState
      }
      if (compatible) {
        // Ensure restored state's modeSlot & wrapSlot match the restored viewMode.
        syncModeSlot(true)
      }
    } else {
      syncModeSlot(true)
    }

    applyVisualTokens()
    syncToolbarState()
    syncOutlineLayout()
    syncSplitPreview(viewMode === 'split')
    updateModeStatusLabel()
    if (view) {
      if (savedScrollTop > 0) view.scrollDOM.scrollTop = savedScrollTop
      view.requestMeasure()
    }
  }

  function getText(): string {
    if (view) {
      flushActiveWidgets(true)
      currentText = view.state.doc.toString()
    }
    return currentText
  }

  function applyExternalChange(text: string, opts?: { flash?: boolean }): void {
    currentText = text
    savedText = text
    savedEol = ctx.doc.eol
    ctx.doc.text = text
    ctx.doc.savedText = text
    if (statusEolEl) statusEolEl.textContent = eolLabel(ctx.doc.eol)

    if (view) {
      const res = applyMinimalDiff(view, text, opts?.flash ?? true)
      if (settings.autoReloadFollow && res.firstLine > 0) {
        goto(res.firstLine, 1)
      }
      renderStatsNow(view.state)
      updateCursorStatus(view.state)
    } else if (stashedState) {
      stashedState = stashedState.update({
        changes: { from: 0, to: stashedState.doc.length, insert: text }
      }).state
    }

    outlinePanel?.updateDocument(text)
    if (viewMode === 'split' && previewPane) previewPane.scheduleRender(text)
    ctx.onDirtyChange(false)
  }

  function markSaved(text: string): void {
    savedText = text
    savedEol = ctx.doc.eol
    ctx.doc.savedText = text
    ctx.onDirtyChange(getText() !== savedText || ctx.doc.eol !== savedEol)
    if (statusEolEl) statusEolEl.textContent = eolLabel(ctx.doc.eol)

    if (ctx.doc.path !== lastDocPath) {
      lastDocPath = ctx.doc.path
      if (viewMode === 'visual') {
        if (view) {
          view.dispatch({ effects: setMdDocPathEffect.of(ctx.doc.path) })
        } else if (stashedState) {
          stashedState = stashedState.update({ effects: setMdDocPathEffect.of(ctx.doc.path) }).state
        }
      }
      if (viewMode === 'split' && previewPane) {
        previewPane.scheduleRender(currentText, true)
      }
    }
  }

  function focus(): void {
    view?.focus()
  }

  function goto(line: number, col = 1): void {
    if (mountScrollRaf !== null) {
      cancelAnimationFrame(mountScrollRaf)
      mountScrollRaf = null
    }
    const v = view
    if (!v) {
      pendingGoto = { line, col }
      return
    }
    pendingGoto = null
    const clampedLine = Math.max(1, Math.min(line, v.state.doc.lines))
    const lineObj = v.state.doc.line(clampedLine)
    const offset = Math.max(0, Math.min(col - 1, lineObj.length))
    const pos = lineObj.from + offset
    v.dispatch({
      selection: EditorSelection.cursor(pos),
      effects: EditorView.scrollIntoView(pos, { y: 'center' })
    })
    v.focus()
  }

  function getSelectionRange(): SelectionRangeInfo | null {
    const state = view?.state ?? stashedState
    if (!state) return null
    const sel = state.selection.main
    const startLineObj = state.doc.lineAt(sel.from)
    const endLineObj = state.doc.lineAt(sel.to)
    return {
      startLine: startLineObj.number,
      endLine: endLineObj.number,
      startCol: sel.from - startLineObj.from + 1,
      endCol: sel.to - endLineObj.from + 1,
      text: state.doc.sliceString(sel.from, sel.to),
      isEmpty: sel.empty
    }
  }

  function configure(nextSettings: EditorSettings, nextDark: boolean): void {
    const darkChanged = nextDark !== dark
    const lineNumbersChanged = nextSettings.lineNumbers !== settings.lineNumbers
    settings = { ...nextSettings }
    dark = nextDark
    proseFont = settings.proseFont || 'serif'
    proseFontSize = settings.proseFontSize || 16
    proseLineHeight = settings.proseLineHeight || 1.72
    proseMaxWidth = settings.proseMaxWidth ?? 820
    typewriterMode = !!settings.markdownTypewriter
    focusMode = !!settings.markdownFocus
    alwaysDarkCode = !!settings.markdownAlwaysDarkCode

    const effects = [
      themeSlot.reconfigure(baseThemeExtensions(dark, settings)),
      wrapSlot.reconfigure(wrapExtensionsFor(viewMode)),
      intelligence.reconfigureEffect(),
      ...(lineNumbersChanged && viewMode !== 'visual' ? [modeSlot.reconfigure(modeSpecificExtensions(viewMode))] : []),
      ...(viewMode === 'visual' ? [setMdDarkEffect.of(dark), setMdFocusModeEffect.of(focusMode)] : [])
    ]

    if (view) {
      view.dispatch({ effects })
      view.requestMeasure()
    } else if (stashedState) {
      stashedState = stashedState.update({ effects }).state
    }

    applyVisualTokens()
    if (viewMode === 'split' && previewPane && darkChanged) {
      previewPane.scheduleRender(currentText, true)
    }
  }

  function handleAction(actionId: string): boolean {
    switch (actionId) {
      case 'editor.find':
      case 'markdown.find':
        if (!view) return false
        openSearchPanel(view)
        return true
      case 'editor.toggleMarkdown':
      case 'editor.source':
      case 'markdown.toggleView':
        toggleVisualSource()
        return true
      case 'markdown.view.visual':
        setViewMode('visual')
        return true
      case 'markdown.view.split':
        setViewMode('split')
        return true
      case 'markdown.view.source':
        setViewMode('source')
        return true
      case 'editor.toggleSplit':
      case 'markdown.toggleSplit':
        toggleSplitView()
        return true
      case 'editor.toggleOutline':
      case 'markdown.toggleOutline':
        toggleOutline()
        return true
      case 'markdown.toggleEol':
        toggleEol()
        return true
      case 'markdown.toggleTypewriter':
        typewriterMode = !typewriterMode
        applyVisualTokens()
        void api.settings.set(['editor', 'markdownTypewriter'], typewriterMode)
        return true
      case 'markdown.toggleFocus':
        focusMode = !focusMode
        applyVisualTokens()
        if (view && viewMode === 'visual') view.dispatch({ effects: setMdFocusModeEffect.of(focusMode) })
        void api.settings.set(['editor', 'markdownFocus'], focusMode)
        return true
      case 'editor.format':
      case 'markdown.formatTable':
        return view ? formatTableAtCursor(view) : false
      case 'editor.gotoDefinition':
        if (!view) return false
        void intelligence.goToDefinition(view)
        return true
      case 'editor.nextProblem':
        return view ? intelligence.nextProblem(view) : false
      case 'markdown.updateToc':
        runUpdateToc()
        return true
      case 'markdown.slashMenu':
        if (!view) return false
        if (viewMode !== 'visual') setViewMode('visual')
        slashMenu.openAtCursor(view)
        return true
      case 'markdown.exportHtml':
        void runExportHtml()
        return true
      case 'markdown.exportPdf':
        void runExportPdf()
        return true
      default:
        return false
    }
  }

  function getCommands(): ModeCommand[] {
    const category = t('modes.markdown.label')
    return [
      {
        id: 'markdown.toggleView',
        label:
          viewMode === 'visual' ? t('modes.markdown.cmd.switchToSource') : t('modes.markdown.cmd.switchToVisual'),
        category,
        shortcut: 'Mod+E',
        run: toggleVisualSource
      },
      {
        id: 'markdown.toggleSplit',
        label: viewMode === 'split' ? t('modes.markdown.cmd.closeSplit') : t('modes.markdown.cmd.openSplit'),
        category,
        shortcut: 'Mod+\\',
        run: toggleSplitView
      },
      {
        id: 'markdown.find',
        label: t('modes.markdown.cmd.findReplace'),
        category,
        shortcut: 'Mod+F',
        run: () => {
          if (view) openSearchPanel(view)
        }
      },
      {
        id: 'markdown.toggleOutline',
        label: (slots ? !slots.rail.hidden : outlineOpen)
          ? t('modes.markdown.cmd.hideOutline')
          : t('modes.markdown.cmd.showOutline'),
        category,
        run: toggleOutline
      },
      {
        id: 'markdown.toggleEol',
        label: t('modes.markdown.cmd.switchEol', {
          direction: ctx.doc.eol === '\r\n' ? 'CRLF → LF' : 'LF → CRLF'
        }),
        category,
        run: toggleEol
      },
      {
        id: 'markdown.slashMenu',
        label: t('modes.markdown.cmd.slashMenu'),
        category,
        shortcut: 'Mod+/',
        run: () => {
          if (!view) return
          if (viewMode !== 'visual') setViewMode('visual')
          slashMenu.openAtCursor(view)
        }
      },
      {
        id: 'markdown.formatTable',
        label: t('modes.markdown.cmd.formatTable'),
        category,
        shortcut: 'Alt+Shift+F',
        run: () => {
          if (view) formatTableAtCursor(view)
        }
      },
      {
        id: 'markdown.toggleTask',
        label: t('modes.markdown.cmd.toggleTask'),
        category,
        shortcut: 'Alt+C',
        run: () => {
          if (view) toggleTaskCommand(view)
        }
      },
      {
        id: 'markdown.updateToc',
        label: t('modes.markdown.cmd.updateToc'),
        category,
        run: runUpdateToc
      },
      {
        id: 'markdown.toggleTypewriter',
        label: typewriterMode
          ? t('modes.markdown.cmd.disableTypewriter')
          : t('modes.markdown.cmd.enableTypewriter'),
        category,
        run: () => void handleAction('markdown.toggleTypewriter')
      },
      {
        id: 'markdown.toggleFocus',
        label: focusMode ? t('modes.markdown.cmd.disableFocus') : t('modes.markdown.cmd.enableFocus'),
        category,
        run: () => void handleAction('markdown.toggleFocus')
      },
      {
        id: 'markdown.foldAll',
        label: t('modes.markdown.cmd.foldAll'),
        category,
        run: () => {
          if (view) foldAll(view)
        }
      },
      {
        id: 'markdown.unfoldAll',
        label: t('modes.markdown.cmd.unfoldAll'),
        category,
        run: () => {
          if (view) unfoldAll(view)
        }
      },
      {
        id: 'markdown.exportHtml',
        label: t('modes.markdown.cmd.exportHtml'),
        category,
        run: () => void runExportHtml()
      },
      {
        id: 'markdown.exportPdf',
        label: t('modes.markdown.cmd.exportPdf'),
        category,
        run: () => void runExportPdf()
      }
    ]
  }

  function refreshLocale(): void {
    if (disposed) return
    const wasAaOpen = aaPopoverEl !== null
    closeAaPopover()
    closeAllRichBlockOverlays()
    hideFootnoteTooltip()
    slashMenu.close()
    bubbleToolbar.hide()
    blockHandles.refreshLocale()

    if (slots) {
      buildToolbar(slots.toolbar)
      syncToolbarState()
      if (statusEolEl) statusEolEl.title = t('modes.markdown.status.eolTip')
      if (statusModeBtn) statusModeBtn.title = t('modes.markdown.status.cycleViewTip')
    }

    outlinePanel?.refreshLocale()

    const state = view?.state ?? stashedState
    if (state) {
      renderStatsNow(state)
      updateCursorStatus(state)
    }
    updateModeStatusLabel()

    if (viewMode === 'visual') {
      if (view) {
        flushActiveWidgets(false)
        view.dispatch({ effects: setMdLocaleEffect.of(uiLocale()) })
      } else if (stashedState) {
        stashedState = stashedState.update({ effects: setMdLocaleEffect.of(uiLocale()) }).state
      }
    }

    if (viewMode === 'split' && previewPane) {
      previewPane.scheduleRender(currentText, true)
    }

    if (wasAaOpen && aaBtnEl?.isConnected) {
      toggleAaPopover()
    }
    ctx.onCommandsChange()
  }

  function dispose(): void {
    disposed = true
    unmount()
    slashMenu.dispose()
    bubbleToolbar.dispose()
    blockHandles.dispose()
    stashedState = null
    if (editorScrollLockTimer !== null) clearTimeout(editorScrollLockTimer)
  }

  return {
    modeId: 'markdown',
    mount,
    unmount,
    stashState,
    restoreState,
    getText,
    applyExternalChange,
    markSaved,
    focus,
    goto,
    getSelectionRange,
    getCommands,
    configure,
    handleAction,
    refreshLocale,
    dispose
  }
}

export const markdownMode: EditorModeContribution = {
  id: 'markdown',
  label: 'Markdown',
  getLabel: () => t('modes.markdown.label'),
  kind: 'text',
  priority: 100,
  matches: (_path, ext) => /^(md|markdown|mdx)$/i.test(ext),
  load: async () => createMarkdownMode
}
