// Word & Rich Document Editor Mode (`modeId: 'document'`) for byndery.
// Supports lossless .docx / .dotx / .docm / .dotm, .odt, .rtf, and legacy .doc
// with Paginated Print Layout vs Pageless Flow, Adaptive Dark vs True Paper,
// Edit | Suggest (Real Track Changes) | Read workflows, Margin/Rail Comments,
// Collapsible Format Strip, Bubble Toolbar, `/` Slash Menu, Table Pill, Search & Replace,
// and structured GFM Markdown Agent Selection / Export.

import { Editor, type JSONContent } from '@tiptap/core'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { basename } from '../../../../../shared/paths'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { anchorFromElement, showContextMenu, type RichMenuItem } from '../../../context-menu'
import { svgIcon } from '../../../icons'
import {
  extensionOf,
  type EditorModeContribution,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes'
import './document.css'
import { parseDocxBytes, serializeDocxBytes } from './docx-io'
import {
  buildDocumentStandaloneHtml,
  exportDocumentToMarkdown,
  triggerDocumentPrintPdf
} from './export-doc'
import {
  acceptAllTrackedChanges,
  acceptTrackedChangeById,
  addCommentMarkToSelection,
  buildDocumentExtensions,
  getCommentedSnippet,
  rejectAllTrackedChanges,
  rejectTrackedChangeById,
  removeCommentMarkById,
  scrollToCommentRange,
  scrollToTrackedChange
} from './extensions'
import { richDocToMarkdownSync } from './markdown-conv'
import {
  bytesToDataUrl,
  collectTrackedChanges,
  computeDocumentStats,
  countCjkAwareWords,
  createBlankRichDocument,
  extractDocumentOutline,
  legacyPayloadToRichDocument,
  pageDimensionsPx,
  sniffImageMime,
  type DocJson,
  type DocumentCanvasTheme,
  type DocumentLayoutMode,
  type DocumentWorkflowMode,
  type PageOrientation,
  type PageSizePreset,
  type RichDocument
} from './model'
import { parseOdtBytes, serializeOdtBytes } from './odt-io'
import {
  DocBubbleToolbar,
  DocFormatBar,
  DocSearchBar,
  DocSlashMenu,
  DocTableToolbar
} from './overlays'
import { DocRightRail, type DocRailTab } from './rail'
import { parseRtfText, serializeRtfText } from './rtf-io'

const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const
type ZoomSetting = number | 'fit'

interface StashedDocumentState {
  richDoc: RichDocument
  workflowMode: DocumentWorkflowMode
  layoutMode: DocumentLayoutMode
  canvasTheme: DocumentCanvasTheme
  zoomSetting: ZoomSetting
  formatBarOpen: boolean
  railOpen: boolean
  railTab: DocRailTab
  scrollTop: number
  cachedRtf: string | null
}

function formatNumber(n: number): string {
  return n.toLocaleString()
}

function currentAuthorName(): string {
  const home = api.sys?.home ?? ''
  const seg = home.replace(/\\/g, '/').split('/').filter(Boolean).pop()
  return seg || 'Author'
}

export function createDocumentMode(ctx: ModeHostContext): EditorModeInstance {
  let settings: EditorSettings = { ...ctx.settings() }
  let dark = ctx.isDark()
  let disposed = false

  const initialExt = (): string =>
    extensionOf(ctx.doc.untitled || ctx.doc.path || 'document.docx') || 'docx'

  let richDoc: RichDocument = createBlankRichDocument()
  let workflowMode: DocumentWorkflowMode = 'edit'
  let layoutMode: DocumentLayoutMode = 'paginated'
  let canvasTheme: DocumentCanvasTheme = 'adaptive'
  let zoomSetting: ZoomSetting = 1
  let formatBarOpen = true
  let railOpen = !!settings.markdownOutline
  let railTab: DocRailTab = 'outline'
  let savedScrollTop = 0

  let isHydrating = false
  let legacyLoadSeq = 0
  let cachedRtfText: string | null = null
  let savedRtfSnapshot = ctx.doc.savedText ?? ctx.doc.text ?? ''
  let commentIdCounter = 1

  // Parse initial synchronous document content (.docx, .odt, .rtf)
  function loadInitialDocumentSync(): void {
    const ext = initialExt()
    try {
      if (ext === 'rtf' || ctx.doc.kind === 'text') {
        const raw = ctx.doc.text ?? ''
        richDoc = parseRtfText(raw)
        cachedRtfText = raw || serializeRtfText(richDoc)
        savedRtfSnapshot = ctx.doc.savedText ?? raw
      } else if (ext === 'odt') {
        richDoc = parseOdtBytes(ctx.doc.bytes ?? new Uint8Array(0))
      } else if (ext === 'doc') {
        richDoc = createBlankRichDocument()
      } else {
        richDoc = parseDocxBytes(ctx.doc.bytes ?? new Uint8Array(0))
      }
    } catch (err) {
      richDoc = createBlankRichDocument()
      ctx.notify(`Opened document with recovery fallback (${String(err)})`, 'warn')
    }
    syncCommentCounter()
  }

  function syncCommentCounter(): void {
    for (const c of richDoc.comments) {
      const n = parseInt(c.id.replace(/\D+/g, ''), 10)
      if (Number.isFinite(n) && n >= commentIdCounter) commentIdCounter = n + 1
    }
  }

  loadInitialDocumentSync()

  // Live DOM & Tiptap references
  let editor: Editor | null = null
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLElement | null = null
  let legacyBannerEl: HTMLElement | null = null
  let scrollEl: HTMLElement | null = null
  let headerInputEl: HTMLInputElement | null = null
  let footerInputEl: HTMLInputElement | null = null
  let resizeObserver: ResizeObserver | null = null

  // Chrome controls
  const segBtns = new Map<DocumentWorkflowMode, HTMLButtonElement>()
  let formatToggleBtn: HTMLButtonElement | null = null
  let railToggleBtn: HTMLButtonElement | null = null
  let railBadgeEl: HTMLSpanElement | null = null
  let aaBtnEl: HTMLButtonElement | null = null
  let aaPopoverEl: HTMLElement | null = null

  // Status bar elements
  let statusStatsEl: HTMLSpanElement | null = null
  let statusZoomBtn: HTMLButtonElement | null = null
  let statusBadgeBtn: HTMLButtonElement | null = null

  // Sub-controllers
  let formatBar: DocFormatBar | null = null
  let bubbleToolbar: DocBubbleToolbar | null = null
  let slashMenu: DocSlashMenu | null = null
  let tableToolbar: DocTableToolbar | null = null
  let searchBar: DocSearchBar | null = null
  let rightRail: DocRightRail | null = null

  let statsDebounce: number | null = null

  // Async hydration for legacy OLE2 Word 97-2003 `.doc`
  async function hydrateLegacyDocIfNeeded(overrideBytes?: Uint8Array | null): Promise<void> {
    if (initialExt() !== 'doc' || ctx.doc.untitled) return
    const byteLen = (overrideBytes ?? ctx.doc.bytes)?.byteLength ?? 0
    if (byteLen <= 0) {
      // Newly created 0-byte `.doc` via File Tree `+ New File`: keep clean blank document + upgrade banner
      richDoc = createBlankRichDocument()
      syncCommentCounter()
      applyRichDocIntoLiveEditor(false)
      return
    }
    const seq = ++legacyLoadSeq
    try {
      const payload = await api.office.parseLegacyDoc(ctx.doc.path)
      if (disposed || seq !== legacyLoadSeq) return
      richDoc = legacyPayloadToRichDocument(payload)
      syncCommentCounter()
      applyRichDocIntoLiveEditor(false)
      if (payload.warnings?.length) {
        ctx.notify(payload.warnings[0], 'info')
      }
    } catch (err) {
      if (!disposed && seq === legacyLoadSeq) {
        ctx.notify(`Could not parse legacy .doc: ${String(err)}`, 'error')
      }
    }
  }

  if (initialExt() === 'doc' && !ctx.doc.untitled && (ctx.doc.bytes?.byteLength ?? 0) > 0) {
    void hydrateLegacyDocIfNeeded()
  }

  function snapshotLiveDoc(): RichDocument {
    if (editor) {
      richDoc.content = editor.getJSON()
    }
    return richDoc
  }

  function markDocumentMutated(): void {
    if (isHydrating || disposed) return
    if (editor) {
      richDoc.content = editor.getJSON()
    }
    cachedRtfText = null
    if (ctx.doc.kind === 'text') {
      const nextRtf = getText()
      ctx.doc.text = nextRtf
      ctx.onDirtyChange(nextRtf !== savedRtfSnapshot)
    } else {
      ctx.onDirtyChange(true)
    }
    scheduleUiRefresh()
  }

  function applyRichDocIntoLiveEditor(markDirty: boolean): void {
    isHydrating = true
    try {
      if (headerInputEl) {
        headerInputEl.value = richDoc.headerText
        headerInputEl.classList.toggle('has-value', richDoc.headerText.trim().length > 0)
      }
      if (footerInputEl) {
        footerInputEl.value = richDoc.footerText
        footerInputEl.classList.toggle('has-value', richDoc.footerText.trim().length > 0)
      }
      if (editor) {
        editor.commands.setContent(richDoc.content, { emitUpdate: false })
        editor.view.dispatch(
          editor.state.tr.setMeta('preventUpdate', true).setMeta('addToHistory', false)
        )
        if (!markDirty) {
          editor.view.updateState(
            EditorState.create({
              doc: editor.state.doc,
              plugins: editor.state.plugins
            })
          )
        }
        richDoc.content = editor.getJSON()
      }
      applySheetGeometryAndTokens()
      refreshAllChromeNow()
    } finally {
      isHydrating = false
    }
    if (!markDirty) {
      ctx.onDirtyChange(false)
    }
  }

  // ---------------------------------------------------------------------------
  // Visual Tokens, Sheet Geometry & Zoom
  // ---------------------------------------------------------------------------

  function effectiveZoomRatio(): number {
    if (zoomSetting !== 'fit') return zoomSetting
    if (!scrollEl) return 1
    const { widthPx } = pageDimensionsPx(richDoc.pageSetup)
    const avail = Math.max(320, scrollEl.clientWidth - 56)
    return Math.max(0.5, Math.min(1.75, Math.round((avail / widthPx) * 100) / 100))
  }

  function zoomLabel(): string {
    if (zoomSetting === 'fit') {
      return `Fit (${Math.round(effectiveZoomRatio() * 100)}%)`
    }
    return `${Math.round(zoomSetting * 100)}%`
  }

  function applySheetGeometryAndTokens(): void {
    if (!rootEl) return
    const dim = pageDimensionsPx(richDoc.pageSetup)
    const ratio = effectiveZoomRatio()

    rootEl.dataset.layout = layoutMode
    rootEl.dataset.canvas = canvasTheme
    rootEl.dataset.workflow = workflowMode
    rootEl.style.setProperty('--doc-sheet-w', `${dim.widthPx}px`)
    rootEl.style.setProperty('--doc-sheet-h', `${dim.heightPx}px`)
    rootEl.style.setProperty('--doc-pad-top', `${dim.padTopPx}px`)
    rootEl.style.setProperty('--doc-pad-right', `${dim.padRightPx}px`)
    rootEl.style.setProperty('--doc-pad-bottom', `${dim.padBottomPx}px`)
    rootEl.style.setProperty('--doc-pad-left', `${dim.padLeftPx}px`)
    rootEl.style.setProperty('--doc-zoom', String(ratio))

    const defFont =
      richDoc.pageSetup.defaultFontFamily ||
      settings.proseFontFamily ||
      (settings.proseFont === 'sans'
        ? "'Segoe UI Variable', 'Segoe UI', Inter, system-ui, sans-serif"
        : settings.proseFont === 'mono'
          ? 'var(--font-mono)'
          : "'Source Serif 4 Variable', 'Source Serif 4', Georgia, serif")
    rootEl.style.setProperty('--doc-font', defFont)
    rootEl.style.setProperty(
      '--doc-font-size',
      `${richDoc.pageSetup.defaultFontSizePt || 11.5}pt`
    )

    if (legacyBannerEl) {
      legacyBannerEl.hidden = initialExt() !== 'doc'
    }
    if (formatBar) {
      formatBar.el.hidden = !formatBarOpen || workflowMode === 'read'
    }
    if (headerInputEl) headerInputEl.readOnly = workflowMode === 'read'
    if (footerInputEl) footerInputEl.readOnly = workflowMode === 'read'
    if (statusZoomBtn) statusZoomBtn.textContent = zoomLabel()
  }

  function stepDocumentZoom(dir: 1 | -1): void {
    const cur = effectiveZoomRatio()
    if (dir > 0) {
      const next = ZOOM_STEPS.find((z) => z > cur + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]
      zoomSetting = next
    } else {
      let prev: number = ZOOM_STEPS[0]
      for (const z of ZOOM_STEPS) {
        if (z < cur - 0.01) prev = z
      }
      zoomSetting = prev
    }
    applySheetGeometryAndTokens()
  }

  function resetDocumentZoom(): void {
    zoomSetting = 1
    applySheetGeometryAndTokens()
  }

  function setWorkflowMode(next: DocumentWorkflowMode): void {
    if (workflowMode === next) return
    workflowMode = next
    editor?.setEditable(workflowMode !== 'read')
    if (workflowMode === 'read') {
      bubbleToolbar?.hide()
      slashMenu?.close()
      tableToolbar?.hide()
      searchBar?.syncReadMode(true)
      rootEl?.focus({ preventScroll: true })
    } else {
      searchBar?.syncReadMode(false)
    }
    applySheetGeometryAndTokens()
    syncToolbarState()
    updateStatusBadge()
    formatBar?.refresh()
  }

  // ---------------------------------------------------------------------------
  // Image Insertion (Picker, Clipboard PNG / Files, OS Drag & Drop)
  // ---------------------------------------------------------------------------

  async function insertImageBytes(bytes: Uint8Array, nameHint = 'image.png'): Promise<void> {
    if (!editor || workflowMode === 'read' || bytes.byteLength === 0) return
    const mime = sniffImageMime(bytes, nameHint)
    const dataUrl = bytesToDataUrl(bytes, mime, nameHint)
    const alt = basename(nameHint).replace(/\.[^.]+$/, '')
    editor.chain().focus().setImage({ src: dataUrl, alt }).run()
  }

  async function pickAndInsertImage(): Promise<void> {
    if (!editor || workflowMode === 'read') return
    const picked = await api.workspace.pickFile([
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'] }
    ])
    if (!picked) return
    try {
      const bytes = await api.fs.readBytes(picked)
      await insertImageBytes(bytes, picked)
    } catch (err) {
      ctx.notify(`Could not read image: ${String(err)}`, 'error')
    }
  }

  // ---------------------------------------------------------------------------
  // Comments & Tracked Changes Handlers
  // ---------------------------------------------------------------------------

  function createCommentOnSelection(commentText: string): void {
    if (!editor || workflowMode === 'read' || !commentText.trim()) return
    const id = String(commentIdCounter++)
    const anchored = addCommentMarkToSelection(editor, id)
    if (!anchored) {
      ctx.notify('Select text or place cursor inside a paragraph to comment', 'info')
      return
    }
    richDoc.comments.push({
      id,
      author: currentAuthorName(),
      date: new Date().toISOString(),
      text: commentText.trim()
    })
    railOpen = true
    railTab = 'review'
    syncRailVisibility()
    markDocumentMutated()
  }

  function handleAcceptAll(): void {
    if (!editor) return
    const count = acceptAllTrackedChanges(editor)
    if (count > 0) {
      ctx.notify(`Accepted ${count} tracked ${count === 1 ? 'change' : 'changes'}`, 'success')
      markDocumentMutated()
    } else {
      ctx.notify('No tracked changes to accept', 'info')
    }
  }

  function handleRejectAll(): void {
    if (!editor) return
    const count = rejectAllTrackedChanges(editor)
    if (count > 0) {
      ctx.notify(`Rejected ${count} tracked ${count === 1 ? 'change' : 'changes'}`, 'info')
      markDocumentMutated()
    } else {
      ctx.notify('No tracked changes to reject', 'info')
    }
  }

  // ---------------------------------------------------------------------------
  // Exports (.md with saveAsset, .docx, .odt, .rtf, Standalone HTML, Print PDF)
  // ---------------------------------------------------------------------------

  function documentBaseStem(): string {
    const raw = ctx.doc.untitled || basename(ctx.doc.path) || 'document'
    return raw.replace(/\.(docx|dotx|docm|dotm|odt|rtf|doc)$/i, '') || 'document'
  }

  async function runExportMarkdown(): Promise<void> {
    const snap = snapshotLiveDoc()
    const stem = documentBaseStem()
    const md = await exportDocumentToMarkdown(snap, stem, (bytes, name) =>
      ctx.saveAsset(bytes, name)
    )
    await ctx.exportBytes(`${stem}.md`, new TextEncoder().encode(md), [
      { name: 'Markdown', extensions: ['md'] }
    ])
  }

  async function runExportDocx(): Promise<void> {
    const bytes = serializeDocxBytes(snapshotLiveDoc())
    await ctx.exportBytes(`${documentBaseStem()}.docx`, bytes, [
      { name: 'Word Document', extensions: ['docx'] }
    ])
  }

  async function runExportOdt(): Promise<void> {
    const bytes = serializeOdtBytes(snapshotLiveDoc())
    await ctx.exportBytes(`${documentBaseStem()}.odt`, bytes, [
      { name: 'OpenDocument Text', extensions: ['odt'] }
    ])
  }

  async function runExportRtf(): Promise<void> {
    const rtf = serializeRtfText(snapshotLiveDoc())
    await ctx.exportBytes(`${documentBaseStem()}.rtf`, new TextEncoder().encode(rtf), [
      { name: 'Rich Text Format', extensions: ['rtf'] }
    ])
  }

  async function runExportStandaloneHtml(): Promise<void> {
    const stem = documentBaseStem()
    const html = buildDocumentStandaloneHtml(snapshotLiveDoc(), stem, dark)
    await ctx.exportHtml(`${stem}.html`, html)
  }

  async function runPrintPdf(): Promise<void> {
    await triggerDocumentPrintPdf(snapshotLiveDoc(), documentBaseStem())
  }

  // ---------------------------------------------------------------------------
  // Aa Page Setup & Export Popover
  // ---------------------------------------------------------------------------

  const onOutsideAa = (e: MouseEvent): void => {
    if (!aaPopoverEl) return
    const t = e.target as Node | null
    if (aaPopoverEl.contains(t) || aaBtnEl?.contains(t)) return
    closeAaPopover()
  }

  const onEscAa = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && aaPopoverEl) closeAaPopover()
  }

  function closeAaPopover(): void {
    document.removeEventListener('mousedown', onOutsideAa, true)
    document.removeEventListener('keydown', onEscAa, true)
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

    const pop = h('div', 'doc-aa-popover')
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', 'Page layout, theme & export')
    pop.setAttribute('data-own-keys', '1')

    const makeSegGroup = <T extends string | number>(
      title: string,
      options: Array<[T, string]>,
      current: T,
      onPick: (val: T) => void
    ): HTMLElement => {
      const grp = h('div', 'doc-aa-group')
      grp.append(h('div', 'doc-aa-label', title))
      const seg = h('div', 'doc-aa-seg')
      for (const [val, label] of options) {
        const b = h('button', `doc-aa-seg-btn${val === current ? ' is-active' : ''}`, label)
        b.type = 'button'
        b.addEventListener('click', () => {
          for (const c of seg.children) c.classList.remove('is-active')
          b.classList.add('is-active')
          onPick(val)
        })
        seg.append(b)
      }
      grp.append(seg)
      return grp
    }

    pop.append(
      makeSegGroup<DocumentLayoutMode>(
        'Layout',
        [
          ['paginated', 'Paginated'],
          ['pageless', 'Pageless']
        ],
        layoutMode,
        (val) => {
          layoutMode = val
          applySheetGeometryAndTokens()
        }
      ),
      makeSegGroup<DocumentCanvasTheme>(
        'Paper Canvas',
        [
          ['adaptive', 'Adaptive Dark'],
          ['paper', 'True Paper']
        ],
        canvasTheme,
        (val) => {
          canvasTheme = val
          applySheetGeometryAndTokens()
        }
      ),
      makeSegGroup<PageSizePreset>(
        'Page Size',
        [
          ['A4', 'A4'],
          ['Letter', 'Letter']
        ],
        richDoc.pageSetup.size,
        (val) => {
          richDoc.pageSetup.size = val
          applySheetGeometryAndTokens()
          markDocumentMutated()
        }
      ),
      makeSegGroup<PageOrientation>(
        'Orientation',
        [
          ['portrait', 'Portrait'],
          ['landscape', 'Landscape']
        ],
        richDoc.pageSetup.orientation,
        (val) => {
          richDoc.pageSetup.orientation = val
          applySheetGeometryAndTokens()
          markDocumentMutated()
        }
      ),
      makeSegGroup<string>(
        'Zoom',
        [
          ['0.75', '75%'],
          ['1', '100%'],
          ['1.25', '125%'],
          ['1.5', '150%'],
          ['fit', 'Fit']
        ],
        String(zoomSetting),
        (val) => {
          zoomSetting = val === 'fit' ? 'fit' : (parseFloat(val) as ZoomSetting)
          applySheetGeometryAndTokens()
        }
      ),
      h('div', 'doc-aa-sep')
    )

    const actions = h('div', 'doc-aa-actions')
    const addAct = (label: string, ic: Parameters<typeof svgIcon>[0], fn: () => void): void => {
      const btn = h('button', 'doc-aa-act-btn')
      btn.type = 'button'
      btn.append(svgIcon(ic, 'ic-xs'), h('span', '', label))
      btn.addEventListener('click', () => {
        closeAaPopover()
        fn()
      })
      actions.append(btn)
    }

    addAct('Accept All Changes', 'check', handleAcceptAll)
    addAct('Reject All Changes', 'rotateCcw', handleRejectAll)
    actions.append(h('div', 'doc-aa-sep'))
    addAct('Export Markdown (.md)…', 'fileMd', () => void runExportMarkdown())
    addAct('Export Word (.docx)…', 'fileDoc', () => void runExportDocx())
    addAct('Export OpenDocument (.odt)…', 'fileDoc', () => void runExportOdt())
    addAct('Export Rich Text (.rtf)…', 'fileDoc', () => void runExportRtf())
    addAct('Export Standalone HTML…', 'export', () => void runExportStandaloneHtml())
    addAct('Print / Export PDF…', 'printer', () => void runPrintPdf())

    pop.append(actions)
    document.body.append(pop)

    const r = aaBtnEl.getBoundingClientRect()
    const popW = 276
    const left = Math.max(10, Math.min(r.right - popW, window.innerWidth - popW - 10))
    const top = Math.min(window.innerHeight - (pop.offsetHeight || 440) - 10, r.bottom + 6)
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(Math.max(8, top))}px`

    aaPopoverEl = pop
    aaBtnEl.setAttribute('aria-expanded', 'true')
    document.addEventListener('mousedown', onOutsideAa, true)
    document.addEventListener('keydown', onEscAa, true)
  }

  // ---------------------------------------------------------------------------
  // Chrome Builders (`slots.toolbar`, `slots.rail`, `slots.status`)
  // ---------------------------------------------------------------------------

  function buildToolbar(toolbarSlot: HTMLElement): void {
    segBtns.clear()
    const wrap = h('div', 'doc-toolbar')

    // 1. Segmented workflow pill: Edit | Suggest | Read
    const seg = h('div', 'doc-seg')
    seg.setAttribute('role', 'group')
    seg.setAttribute('aria-label', 'Document editing mode')
    const modes: Array<[DocumentWorkflowMode, string, string]> = [
      ['edit', 'Edit', 'Direct editing'],
      ['suggest', 'Suggest', 'Track insertions and deletions'],
      ['read', 'Read', 'Clean distraction-free reading view']
    ]
    for (const [m, label, tip] of modes) {
      const b = h('button', `doc-seg-btn${workflowMode === m ? ' is-active' : ''}`, label)
      b.type = 'button'
      b.dataset.mode = m
      b.title = tip
      b.setAttribute('aria-pressed', String(workflowMode === m))
      b.addEventListener('click', () => setWorkflowMode(m))
      segBtns.set(m, b)
      seg.append(b)
    }

    // 2. Format Bar Toggle
    const fmtBtn = h('button', 'doc-tb-btn')
    fmtBtn.type = 'button'
    fmtBtn.title = 'Toggle Formatting Bar'
    fmtBtn.setAttribute('aria-pressed', String(formatBarOpen))
    fmtBtn.append(svgIcon('sliders', 'ic-xs'))
    fmtBtn.addEventListener('click', () => {
      formatBarOpen = !formatBarOpen
      fmtBtn.setAttribute('aria-pressed', String(formatBarOpen))
      applySheetGeometryAndTokens()
    })
    formatToggleBtn = fmtBtn

    // 3. Outline & Review Rail Toggle (with count badge)
    const rBtn = h('button', 'doc-tb-btn')
    rBtn.type = 'button'
    rBtn.title = 'Toggle Outline & Review Panel'
    rBtn.setAttribute('aria-pressed', String(railOpen))
    railBadgeEl = h('span', 'doc-tb-badge')
    railBadgeEl.hidden = true
    rBtn.append(svgIcon('outline', 'ic-xs'), railBadgeEl)
    rBtn.addEventListener('click', () => {
      railOpen = !railOpen
      syncRailVisibility()
    })
    railToggleBtn = rBtn

    // 4. Aa Page & Export Popover
    const aaBtn = h('button', 'doc-tb-btn doc-aa-btn', 'Aa')
    aaBtn.type = 'button'
    aaBtn.title = 'Page setup, canvas theme & exports'
    aaBtn.setAttribute('aria-haspopup', 'dialog')
    aaBtn.setAttribute('aria-expanded', 'false')
    aaBtn.addEventListener('click', () => toggleAaPopover())
    aaBtnEl = aaBtn

    wrap.append(seg, fmtBtn, rBtn, aaBtn)
    toolbarSlot.replaceChildren(wrap)
  }

  function buildStatusBar(statusSlot: HTMLElement): void {
    const bar = h('div', 'doc-status')
    const left = h('div', 'doc-status-left')
    const right = h('div', 'doc-status-right')

    statusStatsEl = h('span', 'doc-status-stats')
    left.append(statusStatsEl)

    statusZoomBtn = h('button', 'doc-status-pill', zoomLabel())
    statusZoomBtn.type = 'button'
    statusZoomBtn.title = 'Change page zoom'
    statusZoomBtn.addEventListener('click', async () => {
      if (!statusZoomBtn) return
      const chosen = await showContextMenu(
        [
          { id: '0.75', label: '75%', checked: zoomSetting === 0.75 },
          { id: '1', label: '100%', checked: zoomSetting === 1 },
          { id: '1.25', label: '125%', checked: zoomSetting === 1.25 },
          { id: '1.5', label: '150%', checked: zoomSetting === 1.5 },
          { id: '2', label: '200%', checked: zoomSetting === 2 },
          { separator: true },
          { id: 'fit', label: 'Fit Width', checked: zoomSetting === 'fit' }
        ],
        anchorFromElement(statusZoomBtn, { preferAbove: true, align: 'right' })
      )
      if (chosen) {
        zoomSetting = chosen === 'fit' ? 'fit' : (parseFloat(chosen) as ZoomSetting)
        applySheetGeometryAndTokens()
      }
    })

    statusBadgeBtn = h('button', 'doc-status-badge')
    statusBadgeBtn.type = 'button'
    statusBadgeBtn.title = 'Cycle Edit / Suggest / Read mode'
    statusBadgeBtn.addEventListener('click', () => {
      const next: DocumentWorkflowMode =
        workflowMode === 'edit' ? 'suggest' : workflowMode === 'suggest' ? 'read' : 'edit'
      setWorkflowMode(next)
    })

    right.append(statusZoomBtn, statusBadgeBtn)
    bar.append(left, right)
    statusSlot.replaceChildren(bar)
    updateStatusBadge()
  }

  function updateStatusBadge(): void {
    if (!statusBadgeBtn) return
    const fmt = initialExt().toUpperCase()
    const modeTitle =
      workflowMode === 'edit' ? 'Edit' : workflowMode === 'suggest' ? 'Suggest' : 'Read'
    statusBadgeBtn.textContent = `${fmt} · ${modeTitle}`
  }

  function syncToolbarState(): void {
    for (const [m, b] of segBtns) {
      const act = m === workflowMode
      b.classList.toggle('is-active', act)
      b.setAttribute('aria-pressed', String(act))
    }
    formatToggleBtn?.setAttribute('aria-pressed', String(formatBarOpen))
    railToggleBtn?.setAttribute('aria-pressed', String(railOpen))
  }

  function syncRailVisibility(): void {
    if (!slots) return
    slots.rail.hidden = !railOpen
    railToggleBtn?.setAttribute('aria-pressed', String(railOpen))
    if (railOpen) {
      if (!rightRail) {
        rightRail = new DocRightRail({
          onJumpToBlock: (idx) => jumpToTopLevelBlock(idx),
          onJumpToChange: (id, kind) => {
            if (editor) scrollToTrackedChange(editor, id, kind)
          },
          onAcceptChange: (id, kind) => {
            if (editor && acceptTrackedChangeById(editor, id, kind)) markDocumentMutated()
          },
          onRejectChange: (id, kind) => {
            if (editor && rejectTrackedChangeById(editor, id, kind)) markDocumentMutated()
          },
          onAcceptAll: handleAcceptAll,
          onRejectAll: handleRejectAll,
          onJumpToComment: (cid) => {
            if (editor) scrollToCommentRange(editor, cid)
          },
          onReplyComment: (cid, text) => {
            const target = richDoc.comments.find((c) => c.id === cid)
            if (target) {
              target.replies = [
                ...(target.replies ?? []),
                {
                  id: `r-${Date.now().toString(36)}`,
                  author: currentAuthorName(),
                  date: new Date().toISOString(),
                  text
                }
              ]
              markDocumentMutated()
            }
          },
          onToggleResolveComment: (cid) => {
            const target = richDoc.comments.find((c) => c.id === cid)
            if (target) {
              target.resolved = !target.resolved
              markDocumentMutated()
            }
          },
          onDeleteComment: (cid) => {
            richDoc.comments = richDoc.comments.filter((c) => c.id !== cid)
            if (editor) removeCommentMarkById(editor, cid)
            markDocumentMutated()
          },
          onNewComment: () => bubbleToolbar?.openCommentPrompt(),
          onClose: () => {
            railOpen = false
            syncRailVisibility()
          },
          getCommentSnippet: (cid) => (editor ? getCommentedSnippet(editor, cid) : '')
        })
      }
      rightRail.setTab(railTab)
      if (!rightRail.el.isConnected) {
        slots.rail.replaceChildren(rightRail.el)
      }
      refreshAllChromeNow()
    }
  }

  function scheduleUiRefresh(): void {
    if (statsDebounce !== null) window.clearTimeout(statsDebounce)
    statsDebounce = window.setTimeout(() => {
      statsDebounce = null
      refreshAllChromeNow()
    }, 60)
  }

  function refreshAllChromeNow(): void {
    const content = editor ? editor.getJSON() : richDoc.content
    const stats = computeDocumentStats(content, richDoc.comments, richDoc.pageSetup)
    const changes = collectTrackedChanges(content)
    const headings = extractDocumentOutline(content, richDoc.pageSetup)
    const totalReview = changes.length + stats.unresolvedComments

    if (railBadgeEl) {
      railBadgeEl.hidden = totalReview === 0
      railBadgeEl.textContent = String(totalReview)
    }

    if (rightRail && railOpen) {
      rightRail.update(headings, changes, richDoc.comments)
    }

    if (statusStatsEl) {
      if (editor && !editor.state.selection.empty) {
        const selTxt = editor.state.doc.textBetween(
          editor.state.selection.from,
          editor.state.selection.to,
          '\n'
        )
        const selCounts = countCjkAwareWords(selTxt)
        statusStatsEl.textContent = `Selected: ${formatNumber(selCounts.words)} words · ${formatNumber(selCounts.chars)} chars`
      } else {
        const parts = [
          `${formatNumber(stats.words)} ${stats.words === 1 ? 'word' : 'words'}`,
          `${formatNumber(stats.pages)} ${stats.pages === 1 ? 'page' : 'pages'}`
        ]
        if (stats.trackedChanges > 0) {
          parts.push(
            `${formatNumber(stats.trackedChanges)} ${stats.trackedChanges === 1 ? 'change' : 'changes'}`
          )
        }
        if (stats.unresolvedComments > 0) {
          parts.push(
            `${formatNumber(stats.unresolvedComments)} ${stats.unresolvedComments === 1 ? 'comment' : 'comments'}`
          )
        }
        statusStatsEl.textContent = parts.join(' · ')
      }
    }
  }

  function jumpToTopLevelBlock(blockIndex: number): void {
    if (!editor) return
    const docNode = editor.state.doc
    const clamped = Math.max(0, Math.min(blockIndex, docNode.childCount - 1))
    let pos = 0
    for (let i = 0; i < clamped; i++) {
      pos += docNode.child(i).nodeSize
    }
    const targetPos = Math.min(docNode.content.size, pos + 1)
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.near(docNode.resolve(targetPos))).scrollIntoView()
    )
    editor.view.focus()
  }

  function currentTopLevelBlockIndex(): number {
    if (!editor) return 0
    const $from = editor.state.selection.$from
    return $from.depth >= 1 ? $from.index(0) : 0
  }

  // ---------------------------------------------------------------------------
  // Context Menu inside Document Surface
  // ---------------------------------------------------------------------------

  async function openEditorContextMenu(e: MouseEvent): Promise<void> {
    if (!editor) return
    e.preventDefault()

    const items: RichMenuItem[] = [
      {
        id: 'cut',
        label: 'Cut',
        icon: 'scissors',
        accel: 'Mod+X',
        enabled: workflowMode !== 'read' && !editor.state.selection.empty
      },
      {
        id: 'copy',
        label: 'Copy',
        icon: 'copy',
        accel: 'Mod+C',
        enabled: !editor.state.selection.empty
      },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'clipboard',
        accel: 'Mod+V',
        enabled: workflowMode !== 'read'
      }
    ]

    if (workflowMode !== 'read') {
      items.push(
        { separator: true },
        { id: 'comment', label: 'Add Comment…', icon: 'comment', accel: 'Mod+Alt+M' },
        { id: 'link', label: 'Insert Link…', icon: 'link', accel: 'Mod+K' },
        { id: 'image', label: 'Insert Image…', icon: 'image' },
        { id: 'pageBreak', label: 'Insert Page Break', icon: 'pageBreak' }
      )

      if (editor.isActive('table')) {
        items.push(
          { separator: true },
          {
            label: 'Table',
            icon: 'table',
            submenu: [
              { id: 'tbl:rowBelow', label: 'Insert Row Below' },
              { id: 'tbl:rowAbove', label: 'Insert Row Above' },
              { id: 'tbl:colRight', label: 'Insert Column Right' },
              { id: 'tbl:colLeft', label: 'Insert Column Left' },
              { separator: true },
              { id: 'tbl:mergeSplit', label: 'Merge / Split Cells' },
              { separator: true },
              { id: 'tbl:delRow', label: 'Delete Row', danger: true },
              { id: 'tbl:delCol', label: 'Delete Column', danger: true },
              { id: 'tbl:delTable', label: 'Delete Table', danger: true }
            ]
          }
        )
      }
    }

    const chosen = await showContextMenu(items, { x: e.clientX, y: e.clientY })
    if (!chosen || !editor) return

    switch (chosen) {
      case 'cut': {
        const md = getSelectionRange()?.text ?? ''
        if (md) api.clipboard.write(md)
        editor.commands.deleteSelection()
        break
      }
      case 'copy': {
        const md = getSelectionRange()?.text ?? ''
        if (md) api.clipboard.write(md)
        break
      }
      case 'paste': {
        const png = await api.clipboard.readImagePng()
        if (png && png.byteLength > 0) {
          await insertImageBytes(png, 'clipboard.png')
        } else {
          const text = await api.clipboard.read()
          if (text) editor.chain().focus().insertContent(text).run()
        }
        break
      }
      case 'comment':
        bubbleToolbar?.openCommentPrompt()
        break
      case 'link':
        bubbleToolbar?.openLinkPrompt()
        break
      case 'image':
        void pickAndInsertImage()
        break
      case 'pageBreak':
        editor.chain().focus().insertContent({ type: 'pageBreak' }).run()
        break
      case 'tbl:rowBelow':
        editor.chain().focus().addRowAfter().run()
        break
      case 'tbl:rowAbove':
        editor.chain().focus().addRowBefore().run()
        break
      case 'tbl:colRight':
        editor.chain().focus().addColumnAfter().run()
        break
      case 'tbl:colLeft':
        editor.chain().focus().addColumnBefore().run()
        break
      case 'tbl:mergeSplit':
        editor.chain().focus().mergeOrSplit().run()
        break
      case 'tbl:delRow':
        editor.chain().focus().deleteRow().run()
        break
      case 'tbl:delCol':
        editor.chain().focus().deleteColumn().run()
        break
      case 'tbl:delTable':
        editor.chain().focus().deleteTable().run()
        break
    }
  }

  // ---------------------------------------------------------------------------
  // EditorModeInstance Lifecycle Methods
  // ---------------------------------------------------------------------------

  function mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
    unmount()
    slots = nextSlots

    const root = h('div', 'doc-root')
    root.tabIndex = -1
    root.style.outline = 'none'
    root.addEventListener('keydown', (event) => {
      if ((event.target as HTMLElement | null)?.closest('[data-own-keys]')) return
      const mod = event.ctrlKey || event.metaKey
      if (mod && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        searchBar?.open(false)
      } else if (mod && !event.altKey && event.key.toLowerCase() === 'h') {
        event.preventDefault()
        searchBar?.open(workflowMode !== 'read')
      }
    })

    // Calm top banner for legacy Word 97-2003 (.doc)
    const banner = h('div', 'doc-legacy-banner')
    banner.hidden = initialExt() !== 'doc'
    const saveDocxBtn = h('button', 'doc-legacy-save-btn', 'Save as .docx')
    saveDocxBtn.type = 'button'
    saveDocxBtn.addEventListener('click', () => {
      void ctx.requestSave({ saveAs: true })
    })
    banner.append(
      svgIcon('info', 'ic-xs'),
      h(
        'span',
        'doc-legacy-msg',
        'Legacy Word 97-2003 (.doc) — saving writes a modern .docx copy'
      ),
      saveDocxBtn
    )

    // Collapsible 30px top Format Strip
    formatBar = new DocFormatBar({
      getEditor: () => editor,
      getWorkflowMode: () => workflowMode,
      onPickImage: () => void pickAndInsertImage(),
      onOpenLinkPrompt: () => bubbleToolbar?.openLinkPrompt(),
      onAddComment: () => bubbleToolbar?.openCommentPrompt()
    })

    // Search & Replace overlay
    searchBar = new DocSearchBar(
      () => editor,
      () => workflowMode,
      () => focus()
    )

    // Scrollable desk & Paginated/Pageless sheet
    const scroll = h('div', 'doc-scroll')
    const sheet = h('div', 'doc-sheet')

    // Clickable Page Header region
    const hdrRegion = h('div', 'doc-margin-region doc-header-region')
    const hdrInput = h('input', 'doc-margin-input')
    hdrInput.setAttribute('data-own-keys', '1')
    hdrInput.type = 'text'
    hdrInput.placeholder = 'Click to edit page header…'
    hdrInput.value = richDoc.headerText
    hdrInput.classList.toggle('has-value', richDoc.headerText.trim().length > 0)
    hdrInput.addEventListener('input', () => {
      richDoc.headerText = hdrInput.value
      hdrInput.classList.toggle('has-value', hdrInput.value.trim().length > 0)
      markDocumentMutated()
    })
    hdrRegion.append(hdrInput)

    // ProseMirror mount surface
    const mountSurface = h('div', 'doc-editor-mount')

    // Clickable Page Footer region
    const ftrRegion = h('div', 'doc-margin-region doc-footer-region')
    const ftrInput = h('input', 'doc-margin-input')
    ftrInput.setAttribute('data-own-keys', '1')
    ftrInput.type = 'text'
    ftrInput.placeholder = 'Click to edit page footer…'
    ftrInput.value = richDoc.footerText
    ftrInput.classList.toggle('has-value', richDoc.footerText.trim().length > 0)
    ftrInput.addEventListener('input', () => {
      richDoc.footerText = ftrInput.value
      ftrInput.classList.toggle('has-value', ftrInput.value.trim().length > 0)
      markDocumentMutated()
    })
    ftrRegion.append(ftrInput)

    sheet.append(hdrRegion, mountSurface, ftrRegion)
    scroll.append(sheet)
    root.append(banner, formatBar.el, searchBar.el, scroll)
    host.replaceChildren(root)

    rootEl = root
    legacyBannerEl = banner
    scrollEl = scroll
    headerInputEl = hdrInput
    footerInputEl = ftrInput

    // Floating overlays
    bubbleToolbar = new DocBubbleToolbar({
      getEditor: () => editor,
      getWorkflowMode: () => workflowMode,
      onSubmitComment: (txt) => createCommentOnSelection(txt)
    })
    bubbleToolbar.attach(scroll)

    slashMenu = new DocSlashMenu(
      () => editor,
      () => workflowMode,
      () => void pickAndInsertImage()
    )

    tableToolbar = new DocTableToolbar(
      () => editor,
      () => workflowMode
    )

    // Instantiate Vanilla TS Tiptap v3 Editor (guard against TrailingNode's initial
    // appendTransaction firing onUpdate and falsely marking a clean document dirty)
    isHydrating = true
    try {
      editor = new Editor({
        element: mountSurface,
        editable: workflowMode !== 'read',
        content: richDoc.content,
        extensions: buildDocumentExtensions({
          getWorkflowMode: () => workflowMode,
          getAuthor: currentAuthorName
        }),
        editorProps: {
          handleKeyDown: (_view, event) => {
            if (slashMenu?.handleKeyDown(event)) return true

            const mod = event.ctrlKey || event.metaKey
            if (mod && !event.altKey && event.key.toLowerCase() === 'f') {
              event.preventDefault()
              searchBar?.open(false)
              return true
            }
            if (mod && !event.altKey && event.key.toLowerCase() === 'h') {
              event.preventDefault()
              searchBar?.open(true)
              return true
            }
            if (mod && !event.altKey && event.key.toLowerCase() === 'k') {
              if (workflowMode !== 'read') {
                event.preventDefault()
                bubbleToolbar?.openLinkPrompt()
                return true
              }
            }
            if (mod && event.altKey && event.key.toLowerCase() === 'm') {
              if (workflowMode !== 'read') {
                event.preventDefault()
                bubbleToolbar?.openCommentPrompt()
                return true
              }
            }
            if (mod && !event.altKey && event.key === '/') {
              if (workflowMode !== 'read') {
                event.preventDefault()
                slashMenu?.openProgrammatic()
                return true
              }
            }
            return false
          },
          handleClick: (_view, _pos, event) => {
            const target = event.target as HTMLElement | null
            const anchor = target?.closest('a') as HTMLAnchorElement | null
            if (anchor && (event.ctrlKey || event.metaKey || workflowMode === 'read')) {
              const href = anchor.getAttribute('href') ?? ''
              if (href) {
                event.preventDefault()
                if (href.startsWith('#')) {
                  // Jump to matching heading slug
                  const slug = href.slice(1)
                  const outline = extractDocumentOutline(editor!.getJSON(), richDoc.pageSetup)
                  const hit = outline.find((o) => o.slug === slug)
                  if (hit) jumpToTopLevelBlock(hit.blockIndex)
                } else {
                  ctx.openExternal(href)
                }
                return true
              }
            }
            const commentSpan = target?.closest('[data-comment-id]') as HTMLElement | null
            if (commentSpan) {
              railTab = 'review'
              if (!railOpen) {
                railOpen = true
                syncRailVisibility()
              } else {
                rightRail?.setTab('review')
              }
            }
            return false
          }
        },
        onUpdate: () => {
          markDocumentMutated()
          formatBar?.refresh()
          bubbleToolbar?.refresh()
          slashMenu?.handleEditorUpdate()
          tableToolbar?.refresh()
          searchBar?.syncOnDocChange()
        },
        onSelectionUpdate: () => {
          formatBar?.refresh()
          bubbleToolbar?.refresh()
          slashMenu?.handleEditorUpdate()
          tableToolbar?.refresh()
          rightRail?.setActiveBlockIndex(currentTopLevelBlockIndex())
          ctx.onSelectionChange()
          scheduleUiRefresh()
        },
        onBlur: () => {
          slashMenu?.close()
        }
      })
      // Flush initial schema-normalizing appendTransactions (e.g. TrailingNode when a
      // document ends with a table, or fixTables) during hydration, then reset EditorState
      // so Undo history starts empty and the first focus dispatch never dirties a clean tab.
      const prevDoc = editor.state.doc
      editor.view.dispatch(
        editor.state.tr.setMeta('preventUpdate', true).setMeta('addToHistory', false)
      )
      if (!prevDoc.eq(editor.state.doc)) {
        editor.view.updateState(
          EditorState.create({
            doc: editor.state.doc,
            plugins: editor.state.plugins
          })
        )
      }
      richDoc.content = editor.getJSON()
    } finally {
      isHydrating = false
    }

    // Context menu, paste images, and OS image drop handlers
    mountSurface.addEventListener('contextmenu', (e) => void openEditorContextMenu(e))

    mountSurface.addEventListener('paste', (e) => {
      if (workflowMode === 'read') return
      const files = e.clipboardData?.files
      if (files && files.length > 0) {
        const imgFiles = [...files].filter((f) => f.type.startsWith('image/'))
        if (imgFiles.length > 0) {
          e.preventDefault()
          void (async () => {
            for (const f of imgFiles) {
              const buf = await f.arrayBuffer()
              await insertImageBytes(new Uint8Array(buf), f.name || 'pasted.png')
            }
          })()
          return
        }
      }
      // Check native OS clipboard PNG if clipboardData carries no plain text or HTML
      const hasText =
        !!e.clipboardData?.getData('text/plain') || !!e.clipboardData?.getData('text/html')
      if (!hasText) {
        void api.clipboard.readImagePng().then((png) => {
          if (png && png.byteLength > 0) {
            void insertImageBytes(png, 'clipboard.png')
          }
        })
      }
    })

    root.addEventListener('byndery:drop-image', (ev) => {
      if (workflowMode === 'read') return
      const detail = (ev as CustomEvent<{ path?: string; paths?: string[] }>).detail
      const rawPaths = detail?.paths ?? (detail?.path ? [detail.path] : [])
      if (rawPaths.length === 0) return
      void (async () => {
        for (const p of rawPaths) {
          try {
            const bytes = await api.fs.readBytes(p)
            await insertImageBytes(bytes, p)
          } catch (err) {
            ctx.notify(`Could not embed dropped image: ${String(err)}`, 'error')
          }
        }
      })()
    })

    scroll.addEventListener(
      'scroll',
      () => {
        tableToolbar?.refresh()
      },
      { passive: true }
    )

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (!disposed && zoomSetting === 'fit') {
          applySheetGeometryAndTokens()
        }
        tableToolbar?.refresh()
      })
      resizeObserver.observe(scroll)
    }

    buildToolbar(nextSlots.toolbar)
    buildStatusBar(nextSlots.status)
    applySheetGeometryAndTokens()
    syncRailVisibility()
    formatBar.refresh()
    refreshAllChromeNow()

    if (savedScrollTop > 0) {
      const target = savedScrollTop
      requestAnimationFrame(() => {
        if (scrollEl) scrollEl.scrollTop = target
      })
    }
  }

  function unmount(): void {
    closeAaPopover()
    if (statsDebounce !== null) {
      window.clearTimeout(statsDebounce)
      statsDebounce = null
    }
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
    if (scrollEl) {
      savedScrollTop = scrollEl.scrollTop
    }
    if (editor) {
      richDoc.content = editor.getJSON()
      editor.destroy()
      editor = null
    }

    formatBar?.dispose()
    formatBar = null
    bubbleToolbar?.dispose()
    bubbleToolbar = null
    slashMenu?.dispose()
    slashMenu = null
    tableToolbar?.dispose()
    tableToolbar = null
    searchBar?.dispose()
    searchBar = null
    if (rightRail) {
      railTab = rightRail.getTab()
      rightRail.dispose()
      rightRail = null
    }

    if (slots) {
      slots.toolbar.replaceChildren()
      slots.rail.replaceChildren()
      slots.rail.hidden = true
      slots.status.replaceChildren()
      slots = null
    }

    rootEl?.remove()
    rootEl = null
    legacyBannerEl = null
    scrollEl = null
    headerInputEl = null
    footerInputEl = null
    formatToggleBtn = null
    railToggleBtn = null
    railBadgeEl = null
    aaBtnEl = null
    statusStatsEl = null
    statusZoomBtn = null
    statusBadgeBtn = null
    segBtns.clear()
  }

  function stashState(): StashedDocumentState {
    if (scrollEl) savedScrollTop = scrollEl.scrollTop
    if (rightRail) railTab = rightRail.getTab()
    return {
      richDoc: snapshotLiveDoc(),
      workflowMode,
      layoutMode,
      canvasTheme,
      zoomSetting,
      formatBarOpen,
      railOpen,
      railTab,
      scrollTop: savedScrollTop,
      cachedRtf: cachedRtfText
    }
  }

  function restoreState(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const s = raw as Partial<StashedDocumentState>
    if (s.richDoc) richDoc = s.richDoc
    if (s.workflowMode) workflowMode = s.workflowMode
    if (s.layoutMode) layoutMode = s.layoutMode
    if (s.canvasTheme) canvasTheme = s.canvasTheme
    if (s.zoomSetting !== undefined) zoomSetting = s.zoomSetting
    if (typeof s.formatBarOpen === 'boolean') formatBarOpen = s.formatBarOpen
    if (typeof s.railOpen === 'boolean') railOpen = s.railOpen
    if (s.railTab) railTab = s.railTab
    if (typeof s.scrollTop === 'number') savedScrollTop = s.scrollTop
    if (s.cachedRtf !== undefined) cachedRtfText = s.cachedRtf

    if (editor) {
      editor.setEditable(workflowMode !== 'read')
      applyRichDocIntoLiveEditor(true)
    }
  }

  function getText(): string {
    if (ctx.doc.kind === 'text' || initialExt() === 'rtf') {
      if (cachedRtfText === null) {
        cachedRtfText = serializeRtfText(snapshotLiveDoc())
      }
      return cachedRtfText
    }
    return richDocToMarkdownSync(snapshotLiveDoc().content)
  }

  function serializeBytes(targetExt?: string): Uint8Array {
    const ext = (targetExt || initialExt()).replace(/^\./, '').toLowerCase()
    const snap = snapshotLiveDoc()
    if (ext === 'odt') {
      return serializeOdtBytes(snap)
    }
    if (ext === 'rtf') {
      return new TextEncoder().encode(serializeRtfText(snap))
    }
    if (ext === 'md' || ext === 'markdown') {
      return new TextEncoder().encode(richDocToMarkdownSync(snap.content) + '\n')
    }
    return serializeDocxBytes(snap)
  }

  function preferredSaveExtension(): string | null {
    return initialExt() === 'doc' ? 'docx' : null
  }

  function applyExternalChange(text: string): void {
    richDoc = parseRtfText(text)
    cachedRtfText = text
    savedRtfSnapshot = text
    ctx.doc.text = text
    ctx.doc.savedText = text
    syncCommentCounter()
    applyRichDocIntoLiveEditor(false)
  }

  async function applyExternalBytes(bytes: Uint8Array): Promise<void> {
    ctx.doc.bytes = bytes
    const ext = initialExt()
    if (ext === 'doc') {
      await hydrateLegacyDocIfNeeded(bytes)
      return
    }
    richDoc = ext === 'odt' ? parseOdtBytes(bytes) : parseDocxBytes(bytes)
    syncCommentCounter()
    applyRichDocIntoLiveEditor(false)
  }

  function markSaved(text: string): void {
    if (ctx.doc.kind === 'text') {
      savedRtfSnapshot = text || getText()
      cachedRtfText = savedRtfSnapshot
      ctx.doc.savedText = savedRtfSnapshot
    }
    // Refresh banner & status badge if Save As converted `.doc` -> `.docx`
    applySheetGeometryAndTokens()
    updateStatusBadge()
    ctx.onDirtyChange(false)
  }

  function getAgentReference(relPath: string): string | null {
    const quoted = relPath.includes(' ') ? `"${relPath}"` : relPath
    const snap = snapshotLiveDoc()
    const curBlock = currentTopLevelBlockIndex()
    const outline = extractDocumentOutline(snap.content, snap.pageSetup)

    let activeHeading = null
    for (const item of outline) {
      if (item.blockIndex <= curBlock) activeHeading = item
      else break
    }
    if (activeHeading) {
      return `@${quoted}#sec:${activeHeading.slug}`
    }

    // Estimate page at current block index
    const prefixBlocks = (snap.content.content ?? []).slice(0, curBlock + 1)
    const approxPage = computeDocumentStats(
      { type: 'doc', content: prefixBlocks },
      [],
      snap.pageSetup
    ).pages
    return `@${quoted}#p${approxPage}`
  }

  function getSelectionRange(): SelectionRangeInfo | null {
    if (!editor) return null
    const { selection } = editor.state
    const startBlock = selection.$from.depth >= 1 ? selection.$from.index(0) + 1 : 1
    const endBlock = selection.$to.depth >= 1 ? selection.$to.index(0) + 1 : startBlock

    if (selection.empty) {
      return {
        startLine: startBlock,
        endLine: startBlock,
        startCol: selection.$from.parentOffset + 1,
        endCol: selection.$from.parentOffset + 1,
        text: '',
        isEmpty: true
      }
    }

    const sliceJson = selection.content().content.toJSON() as JSONContent[] | null
    const wrapped: DocJson =
      sliceJson && sliceJson.length > 0
        ? {
            type: 'doc',
            content: sliceJson.map((n) =>
              n.type === 'text' ? { type: 'paragraph', content: [n] } : n
            )
          }
        : {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: editor.state.doc.textBetween(selection.from, selection.to, '\n')
                  }
                ]
              }
            ]
          }

    const md = richDocToMarkdownSync(wrapped)
    return {
      startLine: startBlock,
      endLine: endBlock,
      startCol: selection.$from.parentOffset + 1,
      endCol: selection.$to.parentOffset + 1,
      text: md,
      isEmpty: !md.trim()
    }
  }

  function focus(): void {
    if (workflowMode === 'read') {
      rootEl?.focus({ preventScroll: true })
      return
    }
    editor?.commands.focus()
  }

  function goto(line: number): void {
    jumpToTopLevelBlock(Math.max(0, line - 1))
  }

  function configure(nextSettings: EditorSettings, nextDark: boolean): void {
    settings = { ...nextSettings }
    dark = nextDark
    applySheetGeometryAndTokens()
  }

  function handleAction(actionId: string): boolean {
    switch (actionId) {
      case 'editor.find':
      case 'document.find':
        if (!searchBar) return false
        searchBar.open(false)
        return true
      case 'editor.replace':
      case 'document.replace':
        if (!searchBar) return false
        searchBar.open(workflowMode !== 'read')
        return true
      case 'zoom.in':
        stepDocumentZoom(1)
        return true
      case 'zoom.out':
        stepDocumentZoom(-1)
        return true
      case 'zoom.reset':
        resetDocumentZoom()
        return true
      case 'document.mode.edit':
        setWorkflowMode('edit')
        return true
      case 'document.mode.suggest':
        setWorkflowMode('suggest')
        return true
      case 'document.mode.read':
        setWorkflowMode('read')
        return true
      case 'document.toggleOutline':
        railOpen = !railOpen
        syncRailVisibility()
        return true
      case 'document.acceptAll':
        handleAcceptAll()
        return true
      case 'document.rejectAll':
        handleRejectAll()
        return true
      case 'document.exportMarkdown':
        void runExportMarkdown()
        return true
      case 'document.exportDocx':
        void runExportDocx()
        return true
      case 'document.exportOdt':
        void runExportOdt()
        return true
      case 'document.exportRtf':
        void runExportRtf()
        return true
      case 'document.exportHtml':
        void runExportStandaloneHtml()
        return true
      case 'document.exportPdf':
        void runPrintPdf()
        return true
      default:
        return false
    }
  }

  function getCommands(): ModeCommand[] {
    return [
      {
        id: 'document.mode.edit',
        label: 'Document: Switch to Edit Mode',
        category: 'Document',
        run: () => setWorkflowMode('edit')
      },
      {
        id: 'document.mode.suggest',
        label: 'Document: Switch to Suggest (Track Changes) Mode',
        category: 'Document',
        run: () => setWorkflowMode('suggest')
      },
      {
        id: 'document.mode.read',
        label: 'Document: Switch to Read Mode',
        category: 'Document',
        run: () => setWorkflowMode('read')
      },
      {
        id: 'document.find',
        label: 'Document: Find in Document',
        category: 'Document',
        shortcut: 'Mod+F',
        run: () => searchBar?.open(false)
      },
      {
        id: 'document.replace',
        label: 'Document: Find and Replace',
        category: 'Document',
        shortcut: 'Mod+H',
        run: () => searchBar?.open(workflowMode !== 'read')
      },
      {
        id: 'zoom.in',
        label: 'Document: Zoom In',
        category: 'Document',
        shortcut: 'Mod+=',
        run: () => stepDocumentZoom(1)
      },
      {
        id: 'zoom.out',
        label: 'Document: Zoom Out',
        category: 'Document',
        shortcut: 'Mod+-',
        run: () => stepDocumentZoom(-1)
      },
      {
        id: 'zoom.reset',
        label: 'Document: Reset Zoom (100%)',
        category: 'Document',
        shortcut: 'Mod+0',
        run: resetDocumentZoom
      },
      {
        id: 'document.addComment',
        label: 'Document: Add Comment on Selection',
        category: 'Document',
        shortcut: 'Mod+Alt+M',
        run: () => bubbleToolbar?.openCommentPrompt()
      },
      {
        id: 'document.acceptAll',
        label: 'Document: Accept All Tracked Changes',
        category: 'Document',
        run: handleAcceptAll
      },
      {
        id: 'document.rejectAll',
        label: 'Document: Reject All Tracked Changes',
        category: 'Document',
        run: handleRejectAll
      },
      {
        id: 'document.toggleLayout',
        label:
          layoutMode === 'paginated'
            ? 'Document: Switch to Pageless Flow'
            : 'Document: Switch to Paginated Print Layout',
        category: 'Document',
        run: () => {
          layoutMode = layoutMode === 'paginated' ? 'pageless' : 'paginated'
          applySheetGeometryAndTokens()
        }
      },
      {
        id: 'document.toggleCanvas',
        label:
          canvasTheme === 'adaptive'
            ? 'Document: Use True White Paper'
            : 'Document: Use Adaptive Dark Paper',
        category: 'Document',
        run: () => {
          canvasTheme = canvasTheme === 'adaptive' ? 'paper' : 'adaptive'
          applySheetGeometryAndTokens()
        }
      },
      {
        id: 'document.exportMarkdown',
        label: 'Document: Export Markdown (.md)…',
        category: 'Document',
        run: () => void runExportMarkdown()
      },
      {
        id: 'document.exportDocx',
        label: 'Document: Export Word (.docx)…',
        category: 'Document',
        run: () => void runExportDocx()
      },
      {
        id: 'document.exportOdt',
        label: 'Document: Export OpenDocument (.odt)…',
        category: 'Document',
        run: () => void runExportOdt()
      },
      {
        id: 'document.exportRtf',
        label: 'Document: Export Rich Text (.rtf)…',
        category: 'Document',
        run: () => void runExportRtf()
      },
      {
        id: 'document.exportHtml',
        label: 'Document: Export Standalone HTML…',
        category: 'Document',
        run: () => void runExportStandaloneHtml()
      },
      {
        id: 'document.exportPdf',
        label: 'Document: Print / Export PDF…',
        category: 'Document',
        run: () => void runPrintPdf()
      }
    ]
  }

  function dispose(): void {
    disposed = true
    unmount()
  }

  return {
    modeId: 'document',
    mount,
    unmount,
    stashState,
    restoreState,
    getText,
    serializeBytes,
    preferredSaveExtension,
    applyExternalChange,
    applyExternalBytes,
    markSaved,
    getAgentReference,
    focus,
    goto,
    getSelectionRange,
    getCommands,
    configure,
    handleAction,
    dispose
  }
}

export const documentMode: EditorModeContribution = {
  id: 'document',
  label: 'Document',
  kind: 'binary',
  priority: 120,
  matches: (_path, ext) => /^(docx|docm|dotx|dotm|doc|odt|rtf)$/i.test(ext),
  fileKindFor: (_path, ext) => (ext.toLowerCase() === 'rtf' ? 'text' : 'binary'),
  load: async () => createDocumentMode
}
