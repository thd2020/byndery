// Full-blown Presentation & Slide Studio Mode (`modeId: 'presentation'`) for byndery.
// Supports .pptx, .ppsx, .pptm, .potx, .odp, and legacy OLE2 .ppt with lossless
// untouched-slide OOXML roundtrip, Figma/Pitch/Keynote-grade direct manipulation,
// smart snap guides, 10 vector shapes, inline rich-text & table editing, vector SVG
// charts with data editor, speaker notes, deck search, and fullscreen Presenter mode.

import { strFromU8, strToU8, unzipSync } from 'fflate'
import { basename } from '../../../../../shared/paths'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { anchorFromElement, showContextMenu, type RichMenuItem } from '../../../context-menu'
import { svgIcon, type IconName } from '../../../icons'
import {
  extensionOf,
  type EditorModeContribution,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes'
import { openChartDataPopover } from './chart-editor'
import {
  exportDeckToPdfBytes,
  renderSlideToPngBytes,
  renderSlideToSvgString
} from './export-deck'
import {
  alignBoxes,
  boundingBoxOf,
  boxesIntersect,
  computeRotationAngle,
  computeSnapGuides,
  distributeBoxes,
  resizeBoxWithHandle,
  roundPt,
  type AlignKind,
  type BoxRect,
  type ResizeHandle,
  type SnapGuide
} from './geometry'
import {
  applyLayoutToSlide,
  applyThemeToSlide,
  cloneDeckState,
  cloneElement,
  cloneSlide,
  createNewDefaultDeck,
  createSlideFromLayout,
  DECK_THEMES,
  getDeckTheme,
  getSlideBullets,
  getSlideTitle,
  makeDefaultChartElement,
  makeDefaultTableElement,
  makeParagraph,
  makeShapeElement,
  makeTextElement,
  searchDeck,
  serializeDeckOutlineToMarkdown,
  serializeSlideToMarkdown,
  SHAPE_KINDS,
  SLIDE_LAYOUTS,
  uid,
  type ChartKind,
  type DeckSearchMatch,
  type DeckThemeId,
  type ImageElement,
  type LineCapKind,
  type PresentationDeck,
  type RichParagraph,
  type RichTextRun,
  type ShapeElement,
  type ShapeKind,
  type SlideElement,
  type SlideLayoutKind,
  type SlideModel,
  type StrokeDash,
  type TextAlign,
  type TextElement
} from './model'
import { parseOdpBytes, serializeOdpBytes } from './odp-io'
import {
  bytesToBase64,
  deckFromLegacyPpt,
  parsePptxBytes,
  resolveZipRelPath,
  serializePptxBytes,
  toOoxmlHex
} from './pptx-io'
import './presentation.css'
import { launchPresenterMode, type PresenterSession } from './presenter'
import { populateSlideSurface } from './slide-dom'
import { attr, findChildren, findDescendants, parseXml } from './xml'

type StudioTool = 'select' | 'text' | 'shape' | 'line'
type RailTab = 'slides' | 'outline'
type ZoomMode = 'fit' | 'manual'

type ClipboardPayload =
  | { kind: 'elements'; elements: SlideElement[] }
  | { kind: 'slide'; slide: SlideModel }

interface UndoSnapshot {
  deckState: Omit<PresentationDeck, 'originalZip'>
  activeSlideIndex: number
  selectedIds: string[]
}

interface StashedPresentationState {
  deck: PresentationDeck
  isDirty: boolean
  activeSlideIndex: number
  selectedIds: string[]
  zoomMode: ZoomMode
  manualZoom: number
  snapEnabled: boolean
  notesOpen: boolean
  notesHeight: number
  railOpen: boolean
  railTab: RailTab
  activeShapeKind: ShapeKind
  undoStack: UndoSnapshot[]
  redoStack: UndoSnapshot[]
}

const MAX_HISTORY = 60
const FONT_FAMILIES = [
  'Segoe UI',
  'Inter',
  'Georgia',
  'Source Serif 4',
  'Arial',
  'Calibri',
  'Cascadia Mono'
]

let sharedStudioClipboard: ClipboardPayload | null = null

function aspectRatioLabel(w: number, h: number): string {
  if (!w || !h) return '16:9'
  const r = w / h
  if (Math.abs(r - 16 / 9) < 0.04) return '16:9'
  if (Math.abs(r - 16 / 10) < 0.04) return '16:10'
  if (Math.abs(r - 4 / 3) < 0.04) return '4:3'
  return `${Math.round(w)}×${Math.round(h)}`
}

function countWords(s: string): number {
  const trimmed = s.trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/).length
}

function toHexInputColor(raw: string | undefined, fallback = '#0F172A'): string {
  const { hex } = toOoxmlHex(raw, fallback.replace(/^#/, ''))
  return `#${hex.toLowerCase()}`
}

function syncSavedPptxZipTracking(deck: PresentationDeck, savedBytes: Uint8Array): void {
  try {
    const zip = unzipSync(savedBytes)
    deck.originalZip = zip
    const presBytes = zip['ppt/presentation.xml']
    const relsBytes = zip['ppt/_rels/presentation.xml.rels']
    if (!presBytes || !relsBytes) return

    const relMap = new Map<string, string>()
    const relsDoc = parseXml(strFromU8(relsBytes))
    for (const r of findDescendants(relsDoc, 'Relationship')) {
      const id = attr(r, 'Id')
      const target = attr(r, 'Target')
      if (id && target) {
        relMap.set(id, resolveZipRelPath('ppt/presentation.xml', target))
      }
    }

    const presDoc = parseXml(strFromU8(presBytes))
    const sldIdLst = findDescendants(presDoc, 'sldIdLst')[0]
    const sldIds = sldIdLst ? findChildren(sldIdLst, 'sldId') : []
    sldIds.forEach((el, idx) => {
      const slide = deck.slides[idx]
      if (!slide) return
      const rId = attr(el, 'r:id') ?? attr(el, 'id')
      const numId = Number.parseInt(attr(el, 'id') ?? '', 10)
      const slidePath = rId ? relMap.get(rId) : undefined
      if (slidePath && zip[slidePath]) {
        slide.sourceSlidePath = slidePath
      }
      if (Number.isFinite(numId)) {
        slide.sourceSlideId = numId
      }
      slide.dirty = false
    })
  } catch {
    // Ignore zip metadata sync errors
  }
}

export function createPresentationMode(ctx: ModeHostContext): EditorModeInstance {
  let settings: EditorSettings = { ...ctx.settings() }
  let dark = ctx.isDark()
  let disposed = false

  let deck: PresentationDeck = createNewDefaultDeck('slate-light')
  let loadSeq = 0
  let initialLoaded = false
  let isDirty = Boolean(ctx.doc.untitled && (!ctx.doc.bytes || ctx.doc.bytes.byteLength === 0))

  let activeSlideIndex = 0
  const selectedIds = new Set<string>()
  let activeTool: StudioTool = 'select'
  let activeShapeKind: ShapeKind = 'roundRect'

  let zoomMode: ZoomMode = 'fit'
  let manualZoom = 1
  let effectiveScale = 1
  let snapEnabled = true

  let notesOpen = false
  let notesHeight = 128
  let railOpen = true
  let railTab: RailTab = 'slides'

  // Inline editing & modal state
  let editingTextId: string | null = null
  let activeInlineEditorEl: HTMLDivElement | null = null
  let editingCell: { elementId: string; row: number; col: number } | null = null
  let activeCellTextarea: HTMLTextAreaElement | null = null
  let closeActiveChartEditor: (() => void) | null = null
  let activePresenter: PresenterSession | null = null

  // Deck-wide search state
  let searchOpen = false
  let searchQuery = ''
  let searchMatches: DeckSearchMatch[] = []
  let activeSearchMatchIdx = 0

  // Undo / Redo stacks
  let undoStack: UndoSnapshot[] = []
  let redoStack: UndoSnapshot[] = []
  let activeSnapGuides: SnapGuide[] = []
  let liveRotationBadgeDeg: number | null = null

  // Mounted DOM references
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let legacyBannerEl: HTMLDivElement | null = null
  let studioBarEl: HTMLDivElement | null = null
  let viewportEl: HTMLDivElement | null = null
  let stageWrapperEl: HTMLDivElement | null = null
  let slideSurfaceEl: HTMLDivElement | null = null
  let overlayLayerEl: HTMLDivElement | null = null
  let searchPanelEl: HTMLDivElement | null = null
  let searchInputEl: HTMLInputElement | null = null
  let searchCountEl: HTMLSpanElement | null = null
  let searchResultsEl: HTMLDivElement | null = null
  let notesSashEl: HTMLDivElement | null = null
  let notesPaneEl: HTMLDivElement | null = null
  let notesTextareaEl: HTMLTextAreaElement | null = null
  let notesWordCountHeaderEl: HTMLSpanElement | null = null

  // Toolbar & Popover DOM
  let notesToggleBtnEl: HTMLButtonElement | null = null
  let railToggleBtnEl: HTMLButtonElement | null = null
  let aaBtnEl: HTMLButtonElement | null = null
  let aaPopoverEl: HTMLDivElement | null = null
  let applyThemeScope: 'deck' | 'slide' = 'deck'

  // Rail DOM
  let railRootEl: HTMLDivElement | null = null
  let railListEl: HTMLDivElement | null = null
  let railSlidesTabBtn: HTMLButtonElement | null = null
  let railOutlineTabBtn: HTMLButtonElement | null = null

  // Status bar DOM
  let statusSlideEl: HTMLSpanElement | null = null
  let statusGeomEl: HTMLSpanElement | null = null
  let statusAspectBtnEl: HTMLButtonElement | null = null
  let statusZoomBtnEl: HTMLButtonElement | null = null
  let statusFormatEl: HTMLSpanElement | null = null

  let viewportResizeObserver: ResizeObserver | null = null

  // ---------------------------------------------------------------------------
  // State Helpers, History & Dirty Tracking
  // ---------------------------------------------------------------------------

  function activeSlide(): SlideModel {
    if (deck.slides.length === 0) {
      deck.slides.push(createSlideFromLayout('title', getDeckTheme(deck.themeId), deck.widthPt, deck.heightPt))
    }
    activeSlideIndex = Math.max(0, Math.min(activeSlideIndex, deck.slides.length - 1))
    return deck.slides[activeSlideIndex]
  }

  function currentExt(): string {
    return extensionOf(ctx.doc.untitled || ctx.doc.path) || 'pptx'
  }

  function isLegacyPptDoc(): boolean {
    return currentExt() === 'ppt'
  }

  function pushUndoSnapshot(): void {
    undoStack.push({
      deckState: cloneDeckState(deck),
      activeSlideIndex,
      selectedIds: [...selectedIds]
    })
    if (undoStack.length > MAX_HISTORY) undoStack.shift()
    redoStack = []
  }

  function markDeckMutated(markActiveSlideDirty = true): void {
    if (markActiveSlideDirty) {
      activeSlide().dirty = true
    }
    if (!isDirty) {
      isDirty = true
    }
    ctx.onDirtyChange(true)
    ctx.onSelectionChange()
  }

  function applySnapshot(snap: UndoSnapshot): void {
    const preservedZip = deck.originalZip
    deck = {
      ...structuredClone(snap.deckState),
      originalZip: preservedZip
    }
    activeSlideIndex = Math.max(0, Math.min(snap.activeSlideIndex, deck.slides.length - 1))
    selectedIds.clear()
    const validIds = new Set(activeSlide().elements.map((e) => e.id))
    for (const id of snap.selectedIds) {
      if (validIds.has(id)) selectedIds.add(id)
    }
    isDirty = true
    ctx.onDirtyChange(true)
    renderAll()
    ctx.onSelectionChange()
  }

  function undo(): void {
    commitActiveEdits()
    const prev = undoStack.pop()
    if (!prev) return
    redoStack.push({
      deckState: cloneDeckState(deck),
      activeSlideIndex,
      selectedIds: [...selectedIds]
    })
    applySnapshot(prev)
  }

  function redo(): void {
    commitActiveEdits()
    const next = redoStack.pop()
    if (!next) return
    undoStack.push({
      deckState: cloneDeckState(deck),
      activeSlideIndex,
      selectedIds: [...selectedIds]
    })
    applySnapshot(next)
  }

  function expandWithGroupPeers(ids: Iterable<string>): Set<string> {
    const slide = activeSlide()
    const out = new Set<string>()
    const groupIds = new Set<string>()
    for (const id of ids) {
      out.add(id)
      const el = slide.elements.find((e) => e.id === id)
      if (el?.groupId) groupIds.add(el.groupId)
    }
    if (groupIds.size > 0) {
      for (const el of slide.elements) {
        if (el.groupId && groupIds.has(el.groupId)) out.add(el.id)
      }
    }
    return out
  }

  function selectedElements(): SlideElement[] {
    const slide = activeSlide()
    return slide.elements.filter((el) => selectedIds.has(el.id))
  }

  function setSelection(ids: Iterable<string>): void {
    const expanded = expandWithGroupPeers(ids)
    selectedIds.clear()
    for (const id of expanded) selectedIds.add(id)
    renderStageSelectionAndOverlay()
    renderStudioBar()
    renderStatusBar()
    ctx.onSelectionChange()
  }

  // ---------------------------------------------------------------------------
  // Async Initial Deck Loading (.pptx / .ppsx / .pptm / .potx / .odp / .ppt)
  // ---------------------------------------------------------------------------

  async function loadDeckFromDocument(bytesOverride?: Uint8Array): Promise<void> {
    const seq = ++loadSeq
    const ext = currentExt()
    const bytes = bytesOverride !== undefined ? bytesOverride : ctx.doc.bytes

    try {
      let loaded: PresentationDeck
      if (ext === 'ppt') {
        if (!ctx.doc.untitled && (bytes?.byteLength ?? 0) > 0) {
          const payload = await api.office.parseLegacyPpt(ctx.doc.path)
          loaded = deckFromLegacyPpt(payload)
          if (payload.warnings?.length) {
            ctx.notify(payload.warnings[0], 'info')
          }
        } else {
          loaded = createNewDefaultDeck('slate-light')
          loaded.format = 'ppt'
        }
      } else if (ext === 'odp') {
        loaded = parseOdpBytes(bytes)
      } else {
        loaded = await parsePptxBytes(bytes)
      }

      if (disposed || seq !== loadSeq) return
      deck = loaded
      initialLoaded = true
      activeSlideIndex = Math.max(0, Math.min(activeSlideIndex, deck.slides.length - 1))
      selectedIds.clear()
      undoStack = []
      redoStack = []

      if (bytesOverride !== undefined) {
        isDirty = false
        ctx.onDirtyChange(false)
      } else if (ctx.doc.untitled && (!bytes || bytes.byteLength === 0)) {
        isDirty = true
      } else {
        isDirty = false
      }

      updateZoomLayout()
      renderAll()
      ctx.onSelectionChange()
    } catch (err) {
      if (disposed || seq !== loadSeq) return
      ctx.notify(`Could not parse presentation: ${String(err)}`, 'error')
      deck = createNewDefaultDeck('slate-light')
      initialLoaded = true
      renderAll()
    }
  }

  // ---------------------------------------------------------------------------
  // Inline Rich-Text Editing (Text Box & Vector Shape Labels) & Table Cell Edit
  // ---------------------------------------------------------------------------

  function commitInlineTextEdit(): void {
    if (!editingTextId || !activeInlineEditorEl) {
      editingTextId = null
      activeInlineEditorEl = null
      return
    }
    const targetId = editingTextId
    const editorNode = activeInlineEditorEl
    editingTextId = null
    activeInlineEditorEl = null

    const el = activeSlide().elements.find((e) => e.id === targetId)
    if (el && (el.type === 'text' || el.type === 'shape')) {
      const extracted = extractParagraphsFromInlineEditor(editorNode, el)
      const prevJson = JSON.stringify(el.paragraphs)
      const nextJson = JSON.stringify(extracted)
      if (prevJson !== nextJson) {
        pushUndoSnapshot()
        el.paragraphs = extracted
        markDeckMutated(true)
      }
    }
    renderStage()
    renderRail()
    renderStudioBar()
    renderStatusBar()
  }

  function extractParagraphsFromInlineEditor(
    editorNode: HTMLElement,
    el: TextElement | ShapeElement
  ): RichParagraph[] {
    const fallbackRun: RichTextRun = el.paragraphs[0]?.runs[0] ?? {
      text: '',
      fontFamily: 'Segoe UI',
      fontSize: el.type === 'shape' ? 16 : 18,
      color: getDeckTheme(deck.themeId).titleColor
    }
    const fallbackAlign: TextAlign = el.paragraphs[0]?.align ?? (el.type === 'shape' ? 'center' : 'left')

    const parseRunsInNode = (
      node: Node,
      inherited: Omit<RichTextRun, 'text'>,
      acc: RichTextRun[]
    ): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = (node.nodeValue ?? '').replace(/\u200B/g, '')
        if (raw.length > 0) {
          const prev = acc[acc.length - 1]
          if (
            prev &&
            prev.fontSize === inherited.fontSize &&
            prev.fontFamily === inherited.fontFamily &&
            !!prev.bold === !!inherited.bold &&
            !!prev.italic === !!inherited.italic &&
            !!prev.underline === !!inherited.underline &&
            !!prev.strike === !!inherited.strike &&
            prev.color === inherited.color &&
            prev.highlight === inherited.highlight
          ) {
            prev.text += raw
          } else {
            acc.push({ ...inherited, text: raw })
          }
        }
        return
      }
      if (!(node instanceof HTMLElement)) return
      if (node.classList.contains('pres-list-marker')) return
      if (node.tagName === 'BR') {
        acc.push({ ...inherited, text: '\n' })
        return
      }

      const nextStyle: Omit<RichTextRun, 'text'> = { ...inherited }
      const tag = node.tagName.toUpperCase()
      if (tag === 'B' || tag === 'STRONG') nextStyle.bold = true
      if (tag === 'I' || tag === 'EM') nextStyle.italic = true
      if (tag === 'U') nextStyle.underline = true
      if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') nextStyle.strike = true

      const st = node.style
      if (st.fontWeight) {
        nextStyle.bold = st.fontWeight === 'bold' || Number.parseInt(st.fontWeight, 10) >= 600
      }
      if (st.fontStyle) {
        nextStyle.italic = st.fontStyle.includes('italic')
      }
      if (st.textDecoration || st.textDecorationLine) {
        const td = `${st.textDecoration} ${st.textDecorationLine}`
        if (td.includes('underline')) nextStyle.underline = true
        if (td.includes('line-through')) nextStyle.strike = true
      }
      if (st.fontSize) {
        const fs = Number.parseFloat(st.fontSize)
        if (Number.isFinite(fs) && fs > 0) nextStyle.fontSize = Math.round(fs * 10) / 10
      }
      if (st.fontFamily) {
        nextStyle.fontFamily = st.fontFamily.replace(/['"]/g, '').split(',')[0]?.trim() || nextStyle.fontFamily
      }
      if (st.color) {
        nextStyle.color = st.color
      }
      if (st.backgroundColor && st.backgroundColor !== 'transparent') {
        nextStyle.highlight = st.backgroundColor
      }

      for (const child of Array.from(node.childNodes)) {
        parseRunsInNode(child, nextStyle, acc)
      }
    }

    const out: RichParagraph[] = []
    const blockChildren = Array.from(editorNode.children).filter(
      (c): c is HTMLElement => c instanceof HTMLElement
    )

    if (blockChildren.length === 0) {
      const runs: RichTextRun[] = []
      parseRunsInNode(editorNode, fallbackRun, runs)
      out.push({
        align: fallbackAlign,
        listType: el.paragraphs[0]?.listType ?? 'none',
        level: el.paragraphs[0]?.level ?? 0,
        lineHeight: el.paragraphs[0]?.lineHeight ?? 1.25,
        runs: runs.length > 0 ? runs : [{ ...fallbackRun, text: '' }]
      })
      return out
    }

    blockChildren.forEach((pBlock, idx) => {
      const srcPara = el.paragraphs[Math.min(idx, el.paragraphs.length - 1)]
      const seedRun: Omit<RichTextRun, 'text'> = srcPara?.runs[0] ?? fallbackRun
      const runs: RichTextRun[] = []
      parseRunsInNode(pBlock, seedRun, runs)

      // Clean trailing newline added by browser contenteditable `<br>`
      if (runs.length > 1 && runs[runs.length - 1].text === '\n') {
        runs.pop()
      } else if (runs.length === 1 && runs[0].text === '\n') {
        runs[0].text = ''
      }

      const ta = (pBlock.style.textAlign || pBlock.dataset.align || '') as TextAlign
      const align: TextAlign =
        ta === 'center' || ta === 'right' || ta === 'left'
          ? ta
          : (srcPara?.align ?? fallbackAlign)
      const listAttr = pBlock.dataset.list
      const listType: 'none' | 'bullet' | 'number' =
        listAttr === 'bullet' || listAttr === 'number'
          ? listAttr
          : (srcPara?.listType ?? 'none')

      out.push({
        align,
        listType,
        level: srcPara?.level ?? 0,
        lineHeight: srcPara?.lineHeight ?? 1.25,
        runs: runs.length > 0 ? runs : [{ ...seedRun, text: '' }]
      })
    })

    return out.length > 0 ? out : [{ align: fallbackAlign, listType: 'none', runs: [{ ...fallbackRun, text: '' }] }]
  }

  function beginInlineTextEdit(elementId: string, selectAllText = false): void {
    commitActiveEdits()
    const slide = activeSlide()
    const el = slide.elements.find((e) => e.id === elementId)
    if (!el || (el.type !== 'text' && el.type !== 'shape')) return
    if (el.type === 'shape' && el.shapeKind === 'line') return

    selectedIds.clear()
    selectedIds.add(el.id)
    editingTextId = el.id
    renderStage()
    renderStudioBar()

    if (!slideSurfaceEl) return
    const domEl = slideSurfaceEl.querySelector<HTMLElement>(`[data-el-id="${CSS.escape(el.id)}"]`)
    if (!domEl) return

    const hostBox =
      domEl.querySelector<HTMLElement>('.pres-text-box') ??
      domEl.querySelector<HTMLElement>('.pres-shape-label')
    if (!hostBox) return

    hostBox.replaceChildren()
    const editor = h('div', 'pres-inline-editor pres-rich-text')
    editor.contentEditable = 'true'
    editor.spellcheck = true
    editor.dataset.ownKeys = '1'
    editor.style.padding = `${el.padding}px`
    editor.style.justifyContent =
      el.vAlign === 'middle' ? 'center' : el.vAlign === 'bottom' ? 'flex-end' : 'flex-start'

    for (const p of el.paragraphs) {
      const pDiv = h('div', 'pres-p')
      pDiv.style.textAlign = p.align || 'left'
      pDiv.style.lineHeight = String(p.lineHeight || 1.28)
      pDiv.dataset.align = p.align || 'left'
      pDiv.dataset.list = p.listType || 'none'

      for (const r of p.runs) {
        const span = document.createElement('span')
        span.style.fontSize = `${r.fontSize || 18}px`
        if (r.fontFamily) span.style.fontFamily = `"${r.fontFamily}", var(--font-ui)`
        if (r.bold) span.style.fontWeight = '700'
        if (r.italic) span.style.fontStyle = 'italic'
        const deco = [r.underline ? 'underline' : '', r.strike ? 'line-through' : '']
          .filter(Boolean)
          .join(' ')
        if (deco) span.style.textDecoration = deco
        if (r.color) span.style.color = r.color
        if (r.highlight) span.style.backgroundColor = r.highlight
        span.textContent = r.text || ''
        pDiv.append(span)
      }
      if (!pDiv.textContent) {
        const sp = document.createElement('span')
        const seed = p.runs[0]
        sp.style.fontSize = `${seed?.fontSize ?? 18}px`
        sp.style.color = seed?.color ?? getDeckTheme(deck.themeId).titleColor
        sp.append(document.createElement('br'))
        pDiv.append(sp)
      }
      editor.append(pDiv)
    }

    editor.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        commitInlineTextEdit()
        rootEl?.focus({ preventScroll: true })
        return
      }
      if (mod && (e.key === 's' || e.key === 'S')) {
        e.preventDefault()
        e.stopPropagation()
        commitInlineTextEdit()
        void ctx.requestSave()
        return
      }
      if (mod && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault()
        e.stopPropagation()
        document.execCommand('bold')
        return
      }
      if (mod && (e.key === 'i' || e.key === 'I')) {
        e.preventDefault()
        e.stopPropagation()
        document.execCommand('italic')
        return
      }
      if (mod && (e.key === 'u' || e.key === 'U')) {
        e.preventDefault()
        e.stopPropagation()
        document.execCommand('underline')
        return
      }
      e.stopPropagation()
    })

    editor.addEventListener('blur', (e) => {
      const nextTarget = e.relatedTarget as HTMLElement | null
      if (nextTarget && studioBarEl?.contains(nextTarget)) {
        return
      }
      commitInlineTextEdit()
    })

    hostBox.append(editor)
    activeInlineEditorEl = editor
    editor.focus({ preventScroll: true })

    const sel = window.getSelection()
    if (sel) {
      const range = document.createRange()
      range.selectNodeContents(editor)
      if (!selectAllText) range.collapse(false)
      sel.removeAllRanges()
      sel.addRange(range)
    }
  }

  function commitTableCellEdit(): void {
    if (!editingCell || !activeCellTextarea) {
      editingCell = null
      activeCellTextarea = null
      return
    }
    const { elementId, row, col } = editingCell
    const val = activeCellTextarea.value
    editingCell = null
    activeCellTextarea.remove()
    activeCellTextarea = null

    const el = activeSlide().elements.find((e) => e.id === elementId)
    if (el && el.type === 'table' && el.rows[row]?.[col]) {
      if (el.rows[row][col].text !== val) {
        pushUndoSnapshot()
        el.rows[row][col].text = val
        markDeckMutated(true)
      }
    }
    renderStage()
    renderRail()
  }

  function beginTableCellEdit(elementId: string, row: number, col: number): void {
    commitActiveEdits()
    const el = activeSlide().elements.find((e) => e.id === elementId)
    if (!el || el.type !== 'table' || !el.rows[row]?.[col]) return

    selectedIds.clear()
    selectedIds.add(el.id)
    editingCell = { elementId, row, col }
    renderStage()
    renderStudioBar()

    if (!slideSurfaceEl) return
    const td = slideSurfaceEl.querySelector<HTMLElement>(
      `[data-el-id="${CSS.escape(elementId)}"] [data-row="${row}"][data-col="${col}"]`
    )
    const domWrap = slideSurfaceEl.querySelector<HTMLElement>(`[data-el-id="${CSS.escape(elementId)}"]`)
    if (!td || !domWrap) return

    const ta = h('textarea', 'pres-cell-editor')
    ta.dataset.ownKeys = '1'
    ta.value = el.rows[row][col].text ?? ''
    ta.style.left = `${td.offsetLeft}px`
    ta.style.top = `${td.offsetTop}px`
    ta.style.width = `${Math.max(48, td.offsetWidth)}px`
    ta.style.height = `${Math.max(28, td.offsetHeight)}px`
    ta.style.fontSize = `${el.fontSize || 13}px`
    ta.style.textAlign = el.rows[row][col].align || 'left'

    ta.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Escape') {
        e.preventDefault()
        commitTableCellEdit()
        rootEl?.focus({ preventScroll: true })
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        commitTableCellEdit()
        rootEl?.focus({ preventScroll: true })
      } else if (e.key === 'Tab') {
        e.preventDefault()
        const colCount = el.rows[0]?.length ?? 1
        const total = el.rows.length * colCount
        const flat = row * colCount + col + (e.shiftKey ? -1 : 1)
        commitTableCellEdit()
        if (flat >= 0 && flat < total) {
          beginTableCellEdit(elementId, Math.floor(flat / colCount), flat % colCount)
        }
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault()
        commitTableCellEdit()
        void ctx.requestSave()
      }
    })

    ta.addEventListener('blur', () => {
      commitTableCellEdit()
    })

    domWrap.append(ta)
    activeCellTextarea = ta
    ta.focus({ preventScroll: true })
    ta.select()
  }

  function commitActiveEdits(): void {
    if (editingTextId) commitInlineTextEdit()
    if (editingCell) commitTableCellEdit()
  }

  // ---------------------------------------------------------------------------
  // Slide & Element Operations (Add, Duplicate, Reorder, Align, Group, Images)
  // ---------------------------------------------------------------------------

  function addNewSlide(layout: SlideLayoutKind = 'title-content', afterIndex = activeSlideIndex): void {
    commitActiveEdits()
    pushUndoSnapshot()
    const theme = getDeckTheme(deck.themeId)
    const fresh = createSlideFromLayout(layout, theme, deck.widthPt, deck.heightPt)
    const insertAt = Math.max(0, Math.min(deck.slides.length, afterIndex + 1))
    deck.slides.splice(insertAt, 0, fresh)
    activeSlideIndex = insertAt
    selectedIds.clear()
    markDeckMutated(true)
    renderAll()
  }

  function duplicateSlideAt(idx = activeSlideIndex): void {
    commitActiveEdits()
    const src = deck.slides[idx]
    if (!src) return
    pushUndoSnapshot()
    const copy = cloneSlide(src, true)
    deck.slides.splice(idx + 1, 0, copy)
    activeSlideIndex = idx + 1
    selectedIds.clear()
    markDeckMutated(true)
    renderAll()
  }

  function deleteSlideAt(idx = activeSlideIndex): void {
    commitActiveEdits()
    if (deck.slides.length <= 1) {
      ctx.notify('A presentation must have at least one slide', 'info')
      return
    }
    pushUndoSnapshot()
    deck.slides.splice(idx, 1)
    activeSlideIndex = Math.max(0, Math.min(activeSlideIndex, deck.slides.length - 1))
    selectedIds.clear()
    markDeckMutated(false)
    renderAll()
  }

  function moveSlide(fromIdx: number, toIdx: number): void {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= deck.slides.length || toIdx >= deck.slides.length) {
      return
    }
    commitActiveEdits()
    pushUndoSnapshot()
    const [moved] = deck.slides.splice(fromIdx, 1)
    deck.slides.splice(toIdx, 0, moved)
    activeSlideIndex = toIdx
    markDeckMutated(false)
    renderAll()
  }

  function toggleHideSlide(idx = activeSlideIndex): void {
    commitActiveEdits()
    const s = deck.slides[idx]
    if (!s) return
    pushUndoSnapshot()
    s.hidden = !s.hidden
    s.dirty = true
    markDeckMutated(false)
    renderAll()
  }

  function selectSlide(idx: number): void {
    const clamped = Math.max(0, Math.min(deck.slides.length - 1, idx))
    if (clamped === activeSlideIndex && !editingTextId && !editingCell) return
    commitActiveEdits()
    activeSlideIndex = clamped
    selectedIds.clear()
    renderAll()
    ctx.onSelectionChange()
  }

  function deleteSelectedElements(): void {
    commitActiveEdits()
    if (selectedIds.size === 0) return
    pushUndoSnapshot()
    const slide = activeSlide()
    slide.elements = slide.elements.filter((e) => !selectedIds.has(e.id))
    selectedIds.clear()
    markDeckMutated(true)
    renderAll()
  }

  function duplicateSelectedOrSlide(): void {
    commitActiveEdits()
    if (selectedIds.size === 0) {
      duplicateSlideAt(activeSlideIndex)
      return
    }
    pushUndoSnapshot()
    const slide = activeSlide()
    const groupRemap = new Map<string, string>()
    const nextIds: string[] = []
    for (const el of selectedElements()) {
      const copy = cloneElement(el, true)
      copy.x = roundPt(copy.x + 18)
      copy.y = roundPt(copy.y + 18)
      if (copy.groupId) {
        let ng = groupRemap.get(copy.groupId)
        if (!ng) {
          ng = uid('grp')
          groupRemap.set(copy.groupId, ng)
        }
        copy.groupId = ng
      }
      slide.elements.push(copy)
      nextIds.push(copy.id)
    }
    selectedIds.clear()
    for (const id of nextIds) selectedIds.add(id)
    markDeckMutated(true)
    renderAll()
  }

  function reorderLayer(op: 'front' | 'back' | 'forward' | 'backward'): void {
    if (selectedIds.size === 0) return
    commitActiveEdits()
    pushUndoSnapshot()
    const slide = activeSlide()
    const list = slide.elements

    if (op === 'front') {
      const unselected = list.filter((e) => !selectedIds.has(e.id))
      const sel = list.filter((e) => selectedIds.has(e.id))
      slide.elements = [...unselected, ...sel]
    } else if (op === 'back') {
      const unselected = list.filter((e) => !selectedIds.has(e.id))
      const sel = list.filter((e) => selectedIds.has(e.id))
      slide.elements = [...sel, ...unselected]
    } else if (op === 'forward') {
      for (let i = list.length - 2; i >= 0; i--) {
        if (selectedIds.has(list[i].id) && !selectedIds.has(list[i + 1].id)) {
          ;[list[i], list[i + 1]] = [list[i + 1], list[i]]
        }
      }
    } else if (op === 'backward') {
      for (let i = 1; i < list.length; i++) {
        if (selectedIds.has(list[i].id) && !selectedIds.has(list[i - 1].id)) {
          ;[list[i], list[i - 1]] = [list[i - 1], list[i]]
        }
      }
    }
    markDeckMutated(true)
    renderStage()
    renderRail()
  }

  function runAlign(kind: AlignKind): void {
    const sel = selectedElements()
    if (sel.length === 0) return
    commitActiveEdits()
    pushUndoSnapshot()
    const updates = alignBoxes(sel, kind, deck.widthPt, deck.heightPt)
    for (const el of sel) {
      const u = updates.get(el.id)
      if (u) {
        el.x = u.x
        el.y = u.y
      }
    }
    markDeckMutated(true)
    renderAll()
  }

  function runDistribute(axis: 'horizontal' | 'vertical'): void {
    const sel = selectedElements()
    if (sel.length < 3) return
    commitActiveEdits()
    pushUndoSnapshot()
    const updates = distributeBoxes(sel, axis)
    for (const el of sel) {
      const u = updates.get(el.id)
      if (u) {
        el.x = u.x
        el.y = u.y
      }
    }
    markDeckMutated(true)
    renderAll()
  }

  function groupSelected(): void {
    const sel = selectedElements()
    if (sel.length < 2) return
    commitActiveEdits()
    pushUndoSnapshot()
    const gid = uid('grp')
    for (const el of sel) el.groupId = gid
    markDeckMutated(true)
    renderStudioBar()
  }

  function ungroupSelected(): void {
    const sel = selectedElements()
    if (!sel.some((e) => !!e.groupId)) return
    commitActiveEdits()
    pushUndoSnapshot()
    for (const el of sel) delete el.groupId
    markDeckMutated(true)
    renderStudioBar()
  }

  // ---------------------------------------------------------------------------
  // Image Insertion (Picker, Clipboard PNG, OS Drag-Drop)
  // ---------------------------------------------------------------------------

  async function measureImageDimensions(dataUrl: string): Promise<{ w: number; h: number }> {
    return new Promise((resolve) => {
      const img = new Image()
      img.onload = () => resolve({ w: img.naturalWidth || 400, h: img.naturalHeight || 300 })
      img.onerror = () => resolve({ w: 400, h: 300 })
      img.src = dataUrl
    })
  }

  async function insertImageFromBytes(
    bytes: Uint8Array,
    mimeType: string,
    mediaName?: string,
    targetCenter?: { x: number; y: number },
    replaceElementId?: string
  ): Promise<void> {
    if (!bytes.byteLength) return
    const dataUrl = `data:${mimeType};base64,${bytesToBase64(bytes)}`
    const nat = await measureImageDimensions(dataUrl)
    if (disposed) return

    commitActiveEdits()
    pushUndoSnapshot()
    const slide = activeSlide()

    if (replaceElementId) {
      const existing = slide.elements.find((e) => e.id === replaceElementId)
      if (existing && existing.type === 'image') {
        existing.dataUrl = dataUrl
        existing.mimeType = mimeType
        existing.mediaName = mediaName
        existing.naturalWidth = nat.w
        existing.naturalHeight = nat.h
        markDeckMutated(true)
        renderAll()
        return
      }
    }

    const maxW = deck.widthPt * 0.48
    const maxH = deck.heightPt * 0.56
    const ratio = Math.min(1, maxW / nat.w, maxH / nat.h)
    const w = Math.max(48, roundPt(nat.w * ratio))
    const h = Math.max(48, roundPt(nat.h * ratio))
    const cx = targetCenter?.x ?? deck.widthPt / 2
    const cy = targetCenter?.y ?? deck.heightPt / 2

    const imgEl: ImageElement = {
      id: uid('img'),
      type: 'image',
      x: roundPt(Math.max(12, Math.min(deck.widthPt - w - 12, cx - w / 2))),
      y: roundPt(Math.max(12, Math.min(deck.heightPt - h - 12, cy - h / 2))),
      width: w,
      height: h,
      rotation: 0,
      opacity: 1,
      dataUrl,
      mimeType,
      mediaName,
      naturalWidth: nat.w,
      naturalHeight: nat.h,
      objectFit: 'contain',
      cornerRadius: 0,
      strokeColor: 'transparent',
      strokeWidth: 0,
      strokeDash: 'solid'
    }
    slide.elements.push(imgEl)
    selectedIds.clear()
    selectedIds.add(imgEl.id)
    activeTool = 'select'
    markDeckMutated(true)
    renderAll()
  }

  function mimeFromPath(path: string): string {
    const ext = extensionOf(path)
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
    if (ext === 'gif') return 'image/gif'
    if (ext === 'webp') return 'image/webp'
    if (ext === 'svg') return 'image/svg+xml'
    return 'image/png'
  }

  async function pickAndInsertImage(replaceElementId?: string): Promise<void> {
    try {
      const picked = await api.workspace.pickFile([
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }
      ])
      if (picked) {
        const bytes = await api.fs.readBytes(picked)
        await insertImageFromBytes(bytes, mimeFromPath(picked), basename(picked), undefined, replaceElementId)
        return
      }
    } catch {
      // Fallback to browser <input type="file"> when running in browser preview
      const inp = document.createElement('input')
      inp.type = 'file'
      inp.accept = 'image/*'
      inp.addEventListener('change', async () => {
        const file = inp.files?.[0]
        if (!file) return
        const bytes = new Uint8Array(await file.arrayBuffer())
        await insertImageFromBytes(bytes, file.type || 'image/png', file.name, undefined, replaceElementId)
      })
      inp.click()
    }
  }

  async function pasteImageFromClipboard(): Promise<boolean> {
    const pngBytes = await api.clipboard.readImagePng().catch(() => null)
    if (pngBytes && pngBytes.byteLength > 0) {
      await insertImageFromBytes(pngBytes, 'image/png', 'clipboard.png')
      return true
    }
    return false
  }

  function copySelection(): void {
    commitActiveEdits()
    const sel = selectedElements()
    if (sel.length > 0) {
      sharedStudioClipboard = {
        kind: 'elements',
        elements: sel.map((e) => cloneElement(e, false))
      }
    } else {
      sharedStudioClipboard = {
        kind: 'slide',
        slide: cloneSlide(activeSlide(), false)
      }
    }
  }

  function cutSelection(): void {
    copySelection()
    if (selectedIds.size > 0) {
      deleteSelectedElements()
    } else if (deck.slides.length > 1) {
      deleteSlideAt(activeSlideIndex)
    }
  }

  async function pasteFromClipboard(): Promise<void> {
    commitActiveEdits()
    if (sharedStudioClipboard) {
      pushUndoSnapshot()
      if (sharedStudioClipboard.kind === 'elements') {
        const slide = activeSlide()
        const groupRemap = new Map<string, string>()
        const newIds: string[] = []
        for (const src of sharedStudioClipboard.elements) {
          const copy = cloneElement(src, true)
          copy.x = roundPt(Math.min(deck.widthPt - 32, copy.x + 20))
          copy.y = roundPt(Math.min(deck.heightPt - 32, copy.y + 20))
          if (copy.groupId) {
            let ng = groupRemap.get(copy.groupId)
            if (!ng) {
              ng = uid('grp')
              groupRemap.set(copy.groupId, ng)
            }
            copy.groupId = ng
          }
          slide.elements.push(copy)
          newIds.push(copy.id)
        }
        selectedIds.clear()
        for (const id of newIds) selectedIds.add(id)
        markDeckMutated(true)
        renderAll()
        return
      } else {
        const copy = cloneSlide(sharedStudioClipboard.slide, true)
        deck.slides.splice(activeSlideIndex + 1, 0, copy)
        activeSlideIndex++
        selectedIds.clear()
        markDeckMutated(true)
        renderAll()
        return
      }
    }

    // Try OS clipboard PNG image
    if (await pasteImageFromClipboard()) return

    // Try OS clipboard text -> new text box
    const clipText = await api.clipboard.read().catch(() => '')
    if (clipText.trim()) {
      pushUndoSnapshot()
      const theme = getDeckTheme(deck.themeId)
      const tb = makeTextElement({
        x: Math.round(deck.widthPt * 0.2),
        y: Math.round(deck.heightPt * 0.32),
        width: Math.round(deck.widthPt * 0.6),
        height: 110,
        paragraphs: clipText
          .trim()
          .split(/\r?\n/)
          .map((ln) => makeParagraph(ln, { fontSize: 18, color: theme.bodyColor }))
      })
      activeSlide().elements.push(tb)
      selectedIds.clear()
      selectedIds.add(tb.id)
      markDeckMutated(true)
      renderAll()
    }
  }

  function insertTable(): void {
    commitActiveEdits()
    pushUndoSnapshot()
    const theme = getDeckTheme(deck.themeId)
    const w = Math.round(deck.widthPt * 0.64)
    const h = Math.round(deck.heightPt * 0.38)
    const tbl = makeDefaultTableElement(
      {
        x: Math.round((deck.widthPt - w) / 2),
        y: Math.round((deck.heightPt - h) / 2 + 24),
        width: w,
        height: h
      },
      theme,
      4,
      3
    )
    activeSlide().elements.push(tbl)
    selectedIds.clear()
    selectedIds.add(tbl.id)
    activeTool = 'select'
    markDeckMutated(true)
    renderAll()
  }

  function insertChart(kind: ChartKind = 'column'): void {
    commitActiveEdits()
    pushUndoSnapshot()
    const theme = getDeckTheme(deck.themeId)
    const w = Math.round(deck.widthPt * 0.62)
    const h = Math.round(deck.heightPt * 0.56)
    const cht = makeDefaultChartElement(
      {
        x: Math.round((deck.widthPt - w) / 2),
        y: Math.round((deck.heightPt - h) / 2 + 18),
        width: w,
        height: h
      },
      theme,
      kind
    )
    activeSlide().elements.push(cht)
    selectedIds.clear()
    selectedIds.add(cht.id)
    activeTool = 'select'
    markDeckMutated(true)
    renderAll()
  }

  function openChartEditorForSelected(): void {
    const sel = selectedElements()
    const chart = sel.find((e) => e.type === 'chart')
    if (!chart || chart.type !== 'chart') return
    closeActiveChartEditor?.()
    closeActiveChartEditor = openChartDataPopover({
      chart,
      onBeforeFirstChange: () => pushUndoSnapshot(),
      onChange: () => {
        markDeckMutated(true)
        renderStage()
        renderRail()
        renderStudioBar()
      },
      onClose: () => {
        closeActiveChartEditor = null
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Exports (PPTX, ODP, PDF, PNG, SVG, Markdown Outline)
  // ---------------------------------------------------------------------------

  function baseStem(): string {
    const raw = ctx.doc.untitled || basename(ctx.doc.path) || 'presentation'
    return raw.replace(/\.[^.]+$/, '') || 'presentation'
  }

  async function runExportPptx(): Promise<void> {
    commitActiveEdits()
    const bytes = serializePptxBytes(deck, { forceFreshPackage: deck.format !== 'pptx' })
    await ctx.exportBytes(`${baseStem()}.pptx`, bytes, [
      { name: 'PowerPoint Presentation', extensions: ['pptx'] }
    ])
  }

  async function runExportOdp(): Promise<void> {
    commitActiveEdits()
    const bytes = serializeOdpBytes(deck)
    await ctx.exportBytes(`${baseStem()}.odp`, bytes, [
      { name: 'OpenDocument Presentation', extensions: ['odp'] }
    ])
  }

  async function runExportPdf(): Promise<void> {
    commitActiveEdits()
    try {
      const bytes = await exportDeckToPdfBytes(deck)
      await ctx.exportBytes(`${baseStem()}.pdf`, bytes, [
        { name: 'PDF Document', extensions: ['pdf'] }
      ])
    } catch (err) {
      ctx.notify(`Could not export PDF: ${String(err)}`, 'error')
    }
  }

  async function runExportSlidePng(): Promise<void> {
    commitActiveEdits()
    try {
      const bytes = await renderSlideToPngBytes(activeSlide(), deck, 2)
      await ctx.exportBytes(`${baseStem()}-slide-${activeSlideIndex + 1}.png`, bytes, [
        { name: 'PNG Image', extensions: ['png'] }
      ])
    } catch (err) {
      ctx.notify(`Could not export PNG: ${String(err)}`, 'error')
    }
  }

  async function runExportSlideSvg(): Promise<void> {
    commitActiveEdits()
    const svg = renderSlideToSvgString(activeSlide(), deck)
    await ctx.exportBytes(`${baseStem()}-slide-${activeSlideIndex + 1}.svg`, strToU8(svg), [
      { name: 'SVG Vector Graphic', extensions: ['svg'] }
    ])
  }

  async function runExportOutlineMd(): Promise<void> {
    commitActiveEdits()
    const md = serializeDeckOutlineToMarkdown(deck, baseStem())
    await ctx.exportBytes(`${baseStem()}-outline.md`, strToU8(md), [
      { name: 'Markdown', extensions: ['md'] }
    ])
  }

  function startPresentation(fromStart: boolean): void {
    commitActiveEdits()
    closeAaPopover()
    activePresenter?.close()
    activePresenter = launchPresenterMode({
      deck,
      startSlideIndex: activeSlideIndex,
      fromStart,
      onExit: (lastIdx) => {
        activePresenter = null
        if (lastIdx >= 0 && lastIdx < deck.slides.length && lastIdx !== activeSlideIndex) {
          activeSlideIndex = lastIdx
          selectedIds.clear()
          renderAll()
        }
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Zoom & Coordinate Conversion
  // ---------------------------------------------------------------------------

  function updateZoomLayout(): void {
    if (!viewportEl || !stageWrapperEl || !slideSurfaceEl) return
    if (zoomMode === 'fit') {
      const rect = viewportEl.getBoundingClientRect()
      const availW = Math.max(160, rect.width - 60)
      const availH = Math.max(120, rect.height - 60)
      effectiveScale = Math.max(
        0.2,
        Math.min(2.0, Math.min(availW / deck.widthPt, availH / deck.heightPt))
      )
    } else {
      effectiveScale = Math.max(0.5, Math.min(2.0, manualZoom))
    }

    const scaledW = Math.round(deck.widthPt * effectiveScale)
    const scaledH = Math.round(deck.heightPt * effectiveScale)
    stageWrapperEl.style.width = `${scaledW}px`
    stageWrapperEl.style.height = `${scaledH}px`
    slideSurfaceEl.style.width = `${deck.widthPt}px`
    slideSurfaceEl.style.height = `${deck.heightPt}px`
    slideSurfaceEl.style.transform = `scale(${effectiveScale})`
    renderStageSelectionAndOverlay()
    renderStatusBar()
  }

  function setZoom(mode: ZoomMode, manual = manualZoom): void {
    zoomMode = mode
    manualZoom = Math.max(0.5, Math.min(2.0, manual))
    updateZoomLayout()
  }

  function clientToSlidePt(clientX: number, clientY: number): { x: number; y: number } {
    if (!stageWrapperEl) return { x: 0, y: 0 }
    const rect = stageWrapperEl.getBoundingClientRect()
    return {
      x: (clientX - rect.left) / effectiveScale,
      y: (clientY - rect.top) / effectiveScale
    }
  }

  // ---------------------------------------------------------------------------
  // Direct Manipulation on Vector Stage (Move + Snap, Resize, Rotate, Marquee, Draw)
  // ---------------------------------------------------------------------------

  function wireStagePointerInteractions(viewport: HTMLElement): void {
    viewport.addEventListener(
      'wheel',
      (e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault()
          const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1
          const next = Math.round(Math.max(0.5, Math.min(2.0, effectiveScale * factor)) * 100) / 100
          setZoom('manual', next)
        }
      },
      { passive: false }
    )

    viewport.addEventListener('dblclick', (e) => {
      const target = e.target as HTMLElement | null
      if (!target) return
      const elDom = target.closest<HTMLElement>('.pres-el:not(.is-backdrop)')
      if (!elDom) return
      const elId = elDom.dataset.elId
      if (!elId) return
      const el = activeSlide().elements.find((it) => it.id === elId)
      if (!el) return

      if (el.type === 'text' || (el.type === 'shape' && el.shapeKind !== 'line')) {
        e.preventDefault()
        beginInlineTextEdit(el.id, false)
      } else if (el.type === 'table') {
        const cellDom = target.closest<HTMLElement>('td[data-row], th[data-row]')
        const r = Number.parseInt(cellDom?.dataset.row ?? '0', 10)
        const c = Number.parseInt(cellDom?.dataset.col ?? '0', 10)
        e.preventDefault()
        beginTableCellEdit(el.id, r, c)
      } else if (el.type === 'chart') {
        e.preventDefault()
        setSelection([el.id])
        openChartEditorForSelected()
      }
    })

    viewport.addEventListener('contextmenu', (e) => {
      if (editingTextId || editingCell) return
      e.preventDefault()
      const target = e.target as HTMLElement | null
      const elDom = target?.closest<HTMLElement>('.pres-el:not(.is-backdrop)')
      if (elDom?.dataset.elId) {
        if (!selectedIds.has(elDom.dataset.elId)) {
          setSelection([elDom.dataset.elId])
        }
        void openElementContextMenu(e.clientX, e.clientY)
      } else {
        void openCanvasContextMenu(e.clientX, e.clientY)
      }
    })

    viewport.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      const target = e.target as HTMLElement | null
      if (!target) return

      // Let active inline editors handle their own clicks
      if (target.closest('.pres-inline-editor, .pres-cell-editor, .pres-search-panel')) {
        return
      }
      if (editingTextId || editingCell) {
        commitActiveEdits()
      }

      rootEl?.focus({ preventScroll: true })

      // 1. Rotation Handle Drag
      const rotHandle = target.closest<HTMLElement>('[data-handle="rot"]')
      if (rotHandle) {
        const sel = selectedElements()
        if (sel.length === 1) {
          e.preventDefault()
          startRotationDrag(e, sel[0])
          return
        }
      }

      // 2. 8-Handle Resize Drag
      const resizeHandleEl = target.closest<HTMLElement>('[data-resize-handle]')
      if (resizeHandleEl) {
        const hKind = resizeHandleEl.dataset.resizeHandle as ResizeHandle
        e.preventDefault()
        startResizeDrag(e, hKind)
        return
      }

      // 3. Creation Tool Draw (`text`, `shape`, `line`)
      if (activeTool !== 'select') {
        e.preventDefault()
        startCreationDrag(e, activeTool)
        return
      }

      // 4. Element Select & Move Drag
      const elDom = target.closest<HTMLElement>('.pres-el:not(.is-backdrop)')
      if (elDom?.dataset.elId) {
        const clickedId = elDom.dataset.elId
        const groupExpanded = expandWithGroupPeers([clickedId])
        if (e.shiftKey) {
          const next = new Set(selectedIds)
          if (next.has(clickedId)) {
            for (const gid of groupExpanded) next.delete(gid)
          } else {
            for (const gid of groupExpanded) next.add(gid)
          }
          setSelection(next)
          return
        }
        if (!selectedIds.has(clickedId)) {
          setSelection(groupExpanded)
        }
        e.preventDefault()
        startMoveDrag(e)
        return
      }

      // 5. Empty Canvas / Stage Background -> Rubber-Band Marquee Selection
      if (!e.shiftKey && selectedIds.size > 0) {
        setSelection([])
      }
      startMarqueeDrag(e)
    })
  }

  function startMoveDrag(startEv: PointerEvent): void {
    const moving = selectedElements()
    if (moving.length === 0 || !viewportEl) return

    const startPt = clientToSlidePt(startEv.clientX, startEv.clientY)
    const initialPositions = new Map(moving.map((el) => [el.id, { x: el.x, y: el.y, width: el.width, height: el.height }]))
    const initialBounds = boundingBoxOf([...initialPositions.values()])!
    const candidates: BoxRect[] = activeSlide()
      .elements.filter((el) => !selectedIds.has(el.id))
      .map((el) => ({ x: el.x, y: el.y, width: el.width, height: el.height }))

    let moved = false
    viewportEl.setPointerCapture(startEv.pointerId)

    const onMove = (ev: PointerEvent): void => {
      const curPt = clientToSlidePt(ev.clientX, ev.clientY)
      const rawDx = curPt.x - startPt.x
      const rawDy = curPt.y - startPt.y
      if (!moved && Math.hypot(rawDx * effectiveScale, rawDy * effectiveScale) < 2.5) return
      if (!moved) {
        moved = true
        pushUndoSnapshot()
      }

      let finalDx = rawDx
      let finalDy = rawDy

      if (snapEnabled && !ev.altKey) {
        const candidateBox: BoxRect = {
          x: initialBounds.x + rawDx,
          y: initialBounds.y + rawDy,
          width: initialBounds.width,
          height: initialBounds.height
        }
        const snap = computeSnapGuides(candidateBox, candidates, deck.widthPt, deck.heightPt, 5 / Math.max(0.5, effectiveScale))
        finalDx = snap.x - initialBounds.x
        finalDy = snap.y - initialBounds.y
        activeSnapGuides = snap.guides
      } else {
        activeSnapGuides = []
      }

      for (const el of moving) {
        const init = initialPositions.get(el.id)!
        el.x = roundPt(init.x + finalDx)
        el.y = roundPt(init.y + finalDy)
        const dom = slideSurfaceEl?.querySelector<HTMLElement>(`[data-el-id="${CSS.escape(el.id)}"]`)
        if (dom) {
          dom.style.left = `${el.x}px`
          dom.style.top = `${el.y}px`
        }
      }
      renderStageSelectionAndOverlay()
      renderStatusBar()
    }

    const onUp = (ev?: PointerEvent | FocusEvent): void => {
      if (ev && 'pointerId' in ev && viewportEl?.hasPointerCapture(ev.pointerId)) {
        try {
          viewportEl.releasePointerCapture(ev.pointerId)
        } catch {
          // ignore
        }
      }
      viewportEl?.removeEventListener('pointermove', onMove)
      viewportEl?.removeEventListener('pointerup', onUp)
      viewportEl?.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      activeSnapGuides = []
      renderStageSelectionAndOverlay()
      if (moved) {
        markDeckMutated(true)
        renderRail()
      }
    }

    viewportEl.addEventListener('pointermove', onMove)
    viewportEl.addEventListener('pointerup', onUp)
    viewportEl.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
  }

  function startResizeDrag(startEv: PointerEvent, handle: ResizeHandle): void {
    const sel = selectedElements()
    if (sel.length === 0 || !viewportEl) return

    const startPt = clientToSlidePt(startEv.clientX, startEv.clientY)
    const initialGroupBounds = boundingBoxOf(sel)!
    const initialSnapshots = new Map(
      sel.map((el) => [el.id, { x: el.x, y: el.y, width: el.width, height: el.height, rotation: el.rotation }])
    )
    let recorded = false
    viewportEl.setPointerCapture(startEv.pointerId)

    const onMove = (ev: PointerEvent): void => {
      const curPt = clientToSlidePt(ev.clientX, ev.clientY)
      const dx = curPt.x - startPt.x
      const dy = curPt.y - startPt.y
      if (!recorded) {
        recorded = true
        pushUndoSnapshot()
      }

      if (sel.length === 1) {
        const el = sel[0]
        const init = initialSnapshots.get(el.id)!
        const nextBox = resizeBoxWithHandle(init, handle, dx, dy, {
          lockAspect: ev.shiftKey,
          minWidth: el.type === 'shape' && el.shapeKind === 'line' ? 16 : 20,
          minHeight: el.type === 'shape' && el.shapeKind === 'line' ? 16 : 16,
          rotationDeg: init.rotation
        })
        el.x = nextBox.x
        el.y = nextBox.y
        el.width = nextBox.width
        el.height = nextBox.height
      } else {
        const nextBounds = resizeBoxWithHandle(initialGroupBounds, handle, dx, dy, {
          lockAspect: ev.shiftKey,
          minWidth: 32,
          minHeight: 32
        })
        const sx = initialGroupBounds.width > 0 ? nextBounds.width / initialGroupBounds.width : 1
        const sy = initialGroupBounds.height > 0 ? nextBounds.height / initialGroupBounds.height : 1
        for (const el of sel) {
          const init = initialSnapshots.get(el.id)!
          el.x = roundPt(nextBounds.x + (init.x - initialGroupBounds.x) * sx)
          el.y = roundPt(nextBounds.y + (init.y - initialGroupBounds.y) * sy)
          el.width = Math.max(12, roundPt(init.width * sx))
          el.height = Math.max(12, roundPt(init.height * sy))
        }
      }

      renderStage()
      renderStatusBar()
    }

    const onUp = (ev?: PointerEvent | FocusEvent): void => {
      if (ev && 'pointerId' in ev && viewportEl?.hasPointerCapture(ev.pointerId)) {
        try {
          viewportEl.releasePointerCapture(ev.pointerId)
        } catch {
          // ignore
        }
      }
      viewportEl?.removeEventListener('pointermove', onMove)
      viewportEl?.removeEventListener('pointerup', onUp)
      viewportEl?.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      if (recorded) {
        markDeckMutated(true)
        renderRail()
      }
    }

    viewportEl.addEventListener('pointermove', onMove)
    viewportEl.addEventListener('pointerup', onUp)
    viewportEl.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
  }

  function startRotationDrag(startEv: PointerEvent, el: SlideElement): void {
    if (!viewportEl) return
    const cx = el.x + el.width / 2
    const cy = el.y + el.height / 2
    let recorded = false
    viewportEl.setPointerCapture(startEv.pointerId)

    const onMove = (ev: PointerEvent): void => {
      if (!recorded) {
        recorded = true
        pushUndoSnapshot()
      }
      const pt = clientToSlidePt(ev.clientX, ev.clientY)
      const deg = computeRotationAngle(cx, cy, pt.x, pt.y, ev.shiftKey)
      el.rotation = deg
      liveRotationBadgeDeg = deg
      const dom = slideSurfaceEl?.querySelector<HTMLElement>(`[data-el-id="${CSS.escape(el.id)}"]`)
      if (dom) {
        dom.style.transform = deg ? `rotate(${deg}deg)` : ''
      }
      renderStageSelectionAndOverlay()
      renderStatusBar()
    }

    const onUp = (ev?: PointerEvent | FocusEvent): void => {
      if (ev && 'pointerId' in ev && viewportEl?.hasPointerCapture(ev.pointerId)) {
        try {
          viewportEl.releasePointerCapture(ev.pointerId)
        } catch {
          // ignore
        }
      }
      viewportEl?.removeEventListener('pointermove', onMove)
      viewportEl?.removeEventListener('pointerup', onUp)
      viewportEl?.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      liveRotationBadgeDeg = null
      renderStageSelectionAndOverlay()
      if (recorded) {
        markDeckMutated(true)
        renderRail()
      }
    }

    viewportEl.addEventListener('pointermove', onMove)
    viewportEl.addEventListener('pointerup', onUp)
    viewportEl.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
  }

  function startMarqueeDrag(startEv: PointerEvent): void {
    if (!viewportEl || !overlayLayerEl) return
    const startPt = clientToSlidePt(startEv.clientX, startEv.clientY)
    const priorSelection = startEv.shiftKey ? new Set(selectedIds) : new Set<string>()
    let marqueeEl: HTMLDivElement | null = null

    viewportEl.setPointerCapture(startEv.pointerId)

    const onMove = (ev: PointerEvent): void => {
      const curPt = clientToSlidePt(ev.clientX, ev.clientY)
      const box: BoxRect = {
        x: Math.min(startPt.x, curPt.x),
        y: Math.min(startPt.y, curPt.y),
        width: Math.abs(curPt.x - startPt.x),
        height: Math.abs(curPt.y - startPt.y)
      }
      if (box.width < 3 && box.height < 3 && !marqueeEl) return

      if (!marqueeEl && overlayLayerEl) {
        marqueeEl = h('div', 'pres-marquee')
        overlayLayerEl.append(marqueeEl)
      }
      if (marqueeEl) {
        marqueeEl.style.left = `${box.x * effectiveScale}px`
        marqueeEl.style.top = `${box.y * effectiveScale}px`
        marqueeEl.style.width = `${box.width * effectiveScale}px`
        marqueeEl.style.height = `${box.height * effectiveScale}px`
      }

      const hits = new Set(priorSelection)
      for (const el of activeSlide().elements) {
        if (boxesIntersect(box, el)) hits.add(el.id)
      }
      const expanded = expandWithGroupPeers(hits)
      selectedIds.clear()
      for (const id of expanded) selectedIds.add(id)
      // Update outlines while keeping marquee alive
      if (slideSurfaceEl) {
        for (const node of Array.from(slideSurfaceEl.querySelectorAll<HTMLElement>('.pres-el'))) {
          node.classList.toggle('is-selected', Boolean(node.dataset.elId && selectedIds.has(node.dataset.elId)))
        }
      }
    }

    const onUp = (ev?: PointerEvent | FocusEvent): void => {
      if (ev && 'pointerId' in ev && viewportEl?.hasPointerCapture(ev.pointerId)) {
        try {
          viewportEl.releasePointerCapture(ev.pointerId)
        } catch {
          // ignore
        }
      }
      viewportEl?.removeEventListener('pointermove', onMove)
      viewportEl?.removeEventListener('pointerup', onUp)
      viewportEl?.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      marqueeEl?.remove()
      renderStageSelectionAndOverlay()
      renderStudioBar()
      renderStatusBar()
      ctx.onSelectionChange()
    }

    viewportEl.addEventListener('pointermove', onMove)
    viewportEl.addEventListener('pointerup', onUp)
    viewportEl.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
  }

  function startCreationDrag(startEv: PointerEvent, tool: Exclude<StudioTool, 'select'>): void {
    if (!viewportEl || !overlayLayerEl) return
    const startPt = clientToSlidePt(startEv.clientX, startEv.clientY)
    let curPt = { ...startPt }
    const ghost = h('div', 'pres-create-ghost')
    overlayLayerEl.append(ghost)
    viewportEl.setPointerCapture(startEv.pointerId)

    const syncGhost = (): void => {
      const x = Math.min(startPt.x, curPt.x)
      const y = Math.min(startPt.y, curPt.y)
      const w = Math.abs(curPt.x - startPt.x)
      const hgt = Math.abs(curPt.y - startPt.y)
      ghost.style.left = `${x * effectiveScale}px`
      ghost.style.top = `${y * effectiveScale}px`
      ghost.style.width = `${w * effectiveScale}px`
      ghost.style.height = `${hgt * effectiveScale}px`
    }

    const onMove = (ev: PointerEvent): void => {
      curPt = clientToSlidePt(ev.clientX, ev.clientY)
      if (ev.shiftKey && tool !== 'line') {
        const size = Math.max(Math.abs(curPt.x - startPt.x), Math.abs(curPt.y - startPt.y))
        curPt.x = startPt.x + Math.sign(curPt.x - startPt.x || 1) * size
        curPt.y = startPt.y + Math.sign(curPt.y - startPt.y || 1) * size
      }
      syncGhost()
    }

    const cleanupCreationListeners = (ev?: PointerEvent | FocusEvent): void => {
      if (ev && 'pointerId' in ev && viewportEl?.hasPointerCapture(ev.pointerId)) {
        try {
          viewportEl.releasePointerCapture(ev.pointerId)
        } catch {
          // ignore
        }
      }
      viewportEl?.removeEventListener('pointermove', onMove)
      viewportEl?.removeEventListener('pointerup', onUp)
      viewportEl?.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
      ghost.remove()
    }

    const onCancel = (ev?: PointerEvent | FocusEvent): void => {
      cleanupCreationListeners(ev)
    }

    const onUp = (ev: PointerEvent): void => {
      cleanupCreationListeners(ev)

      const dx = curPt.x - startPt.x
      const dy = curPt.y - startPt.y
      const draggedEnough = Math.hypot(dx, dy) >= 12
      const theme = getDeckTheme(deck.themeId)

      pushUndoSnapshot()
      let created: SlideElement

      if (tool === 'text') {
        const w = draggedEnough ? Math.max(80, Math.abs(dx)) : 320
        const hgt = draggedEnough ? Math.max(36, Math.abs(dy)) : 74
        const x = draggedEnough ? Math.min(startPt.x, curPt.x) : Math.max(20, startPt.x - w / 2)
        const y = draggedEnough ? Math.min(startPt.y, curPt.y) : Math.max(20, startPt.y - hgt / 2)
        created = makeTextElement({
          x: roundPt(x),
          y: roundPt(y),
          width: roundPt(w),
          height: roundPt(hgt),
          paragraphs: [
            makeParagraph('Type text…', {
              fontSize: 20,
              color: theme.titleColor,
              fontFamily: theme.bodyFont
            })
          ]
        })
      } else if (tool === 'line') {
        if (draggedEnough) {
          const len = Math.max(24, Math.hypot(dx, dy))
          const cx = (startPt.x + curPt.x) / 2
          const cy = (startPt.y + curPt.y) / 2
          const angle = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360
          created = makeShapeElement(
            'line',
            {
              x: roundPt(cx - len / 2),
              y: roundPt(cy - 12),
              width: roundPt(len),
              height: 24
            },
            theme,
            { rotation: Math.round(angle * 10) / 10, lineEndCap: 'arrow' }
          )
        } else {
          created = makeShapeElement(
            'line',
            {
              x: roundPt(Math.max(20, startPt.x - 110)),
              y: roundPt(Math.max(20, startPt.y - 12)),
              width: 220,
              height: 24
            },
            theme,
            { lineEndCap: 'arrow' }
          )
        }
      } else {
        const w = draggedEnough ? Math.max(36, Math.abs(dx)) : 200
        const hgt = draggedEnough ? Math.max(36, Math.abs(dy)) : activeShapeKind === 'pill' ? 72 : 130
        const x = draggedEnough ? Math.min(startPt.x, curPt.x) : Math.max(20, startPt.x - w / 2)
        const y = draggedEnough ? Math.min(startPt.y, curPt.y) : Math.max(20, startPt.y - hgt / 2)
        created = makeShapeElement(
          activeShapeKind,
          { x: roundPt(x), y: roundPt(y), width: roundPt(w), height: roundPt(hgt) },
          theme
        )
      }

      activeSlide().elements.push(created)
      activeTool = 'select'
      selectedIds.clear()
      selectedIds.add(created.id)
      markDeckMutated(true)
      renderAll()

      if (created.type === 'text') {
        beginInlineTextEdit(created.id, true)
      }
    }

    viewportEl.addEventListener('pointermove', onMove)
    viewportEl.addEventListener('pointerup', onUp)
    viewportEl.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
  }

  // ---------------------------------------------------------------------------
  // Context Menus (Stage Element, Empty Canvas, Slide Thumbnail)
  // ---------------------------------------------------------------------------

  async function openElementContextMenu(x: number, y: number): Promise<void> {
    const sel = selectedElements()
    if (sel.length === 0) return
    const single = sel.length === 1 ? sel[0] : null
    const hasGrouped = sel.some((e) => !!e.groupId)

    const items: RichMenuItem[] = [
      ...(single && (single.type === 'text' || (single.type === 'shape' && single.shapeKind !== 'line'))
        ? [{ id: 'edit-text', label: 'Edit Text', accel: 'Enter', icon: 'font' }]
        : []),
      ...(single && single.type === 'chart'
        ? [{ id: 'edit-chart', label: 'Edit Chart Data…', icon: 'chart' }]
        : []),
      ...(single && single.type === 'image'
        ? [{ id: 'replace-img', label: 'Replace Image…', icon: 'image' }]
        : []),
      { separator: true },
      { id: 'cut', label: 'Cut', accel: 'Mod+X', icon: 'scissors' },
      { id: 'copy', label: 'Copy', accel: 'Mod+C', icon: 'copy' },
      { id: 'dup', label: 'Duplicate', accel: 'Mod+D', icon: 'copy' },
      { separator: true },
      { id: 'front', label: 'Bring to Front', accel: 'Mod+Shift+]' },
      { id: 'forward', label: 'Bring Forward', accel: 'Mod+]' },
      { id: 'backward', label: 'Send Backward', accel: 'Mod+[' },
      { id: 'back', label: 'Send to Back', accel: 'Mod+Shift+[' },
      { separator: true },
      {
        label: 'Align',
        submenu: [
          { id: 'align:left', label: 'Align Left', icon: 'alignLeft' },
          { id: 'align:center', label: 'Align Center', icon: 'alignCenter' },
          { id: 'align:right', label: 'Align Right', icon: 'alignRight' },
          { separator: true },
          { id: 'align:top', label: 'Align Top' },
          { id: 'align:middle', label: 'Align Middle' },
          { id: 'align:bottom', label: 'Align Bottom' },
          ...(sel.length >= 3
            ? [
                { separator: true },
                { id: 'dist:horizontal', label: 'Distribute Horizontally' },
                { id: 'dist:vertical', label: 'Distribute Vertically' }
              ]
            : [])
        ]
      },
      ...(sel.length >= 2 ? [{ id: 'group', label: 'Group', accel: 'Mod+G' }] : []),
      ...(hasGrouped ? [{ id: 'ungroup', label: 'Ungroup', accel: 'Mod+Shift+G' }] : []),
      { separator: true },
      { id: 'delete', label: 'Delete', accel: 'Delete', icon: 'trash', danger: true }
    ]

    const chosen = await showContextMenu(items, { x, y })
    if (!chosen) return
    if (chosen === 'edit-text' && single) beginInlineTextEdit(single.id, false)
    else if (chosen === 'edit-chart') openChartEditorForSelected()
    else if (chosen === 'replace-img' && single) void pickAndInsertImage(single.id)
    else if (chosen === 'cut') cutSelection()
    else if (chosen === 'copy') copySelection()
    else if (chosen === 'dup') duplicateSelectedOrSlide()
    else if (chosen === 'front' || chosen === 'forward' || chosen === 'backward' || chosen === 'back') {
      reorderLayer(chosen)
    } else if (chosen.startsWith('align:')) {
      runAlign(chosen.slice(6) as AlignKind)
    } else if (chosen === 'dist:horizontal') runDistribute('horizontal')
    else if (chosen === 'dist:vertical') runDistribute('vertical')
    else if (chosen === 'group') groupSelected()
    else if (chosen === 'ungroup') ungroupSelected()
    else if (chosen === 'delete') deleteSelectedElements()
  }

  async function openCanvasContextMenu(x: number, y: number): Promise<void> {
    const items: RichMenuItem[] = [
      { id: 'paste', label: 'Paste', accel: 'Mod+V', icon: 'clipboard' },
      { id: 'paste-img', label: 'Paste Image from Clipboard', icon: 'image' },
      { separator: true },
      { id: 'ins-text', label: 'Insert Text Box', accel: 'T', icon: 'font' },
      {
        label: 'Insert Shape',
        icon: 'shapes',
        submenu: SHAPE_KINDS.map((sk) => ({ id: `shape:${sk.id}`, label: sk.label }))
      },
      { id: 'ins-image', label: 'Insert Image…', icon: 'image' },
      { id: 'ins-table', label: 'Insert Table', icon: 'table' },
      { id: 'ins-chart', label: 'Insert Chart', icon: 'chart' },
      { separator: true },
      {
        label: 'Apply Slide Layout',
        submenu: SLIDE_LAYOUTS.map((ly) => ({
          id: `layout:${ly.id}`,
          label: ly.label,
          checked: activeSlide().layout === ly.id
        }))
      },
      { id: 'new-slide', label: 'New Slide', icon: 'plus' },
      { id: 'present-here', label: 'Present from Current Slide', accel: 'Mod+Enter', icon: 'play' }
    ]

    const chosen = await showContextMenu(items, { x, y })
    if (!chosen) return
    const pt = clientToSlidePt(x, y)
    const theme = getDeckTheme(deck.themeId)

    if (chosen === 'paste') await pasteFromClipboard()
    else if (chosen === 'paste-img') {
      const ok = await pasteImageFromClipboard()
      if (!ok) ctx.notify('No image found on system clipboard', 'info')
    } else if (chosen === 'ins-text') {
      pushUndoSnapshot()
      const tb = makeTextElement({
        x: roundPt(Math.max(20, pt.x - 150)),
        y: roundPt(Math.max(20, pt.y - 36)),
        width: 300,
        height: 72,
        paragraphs: [makeParagraph('Type text…', { fontSize: 20, color: theme.titleColor })]
      })
      activeSlide().elements.push(tb)
      markDeckMutated(true)
      renderAll()
      beginInlineTextEdit(tb.id, true)
    } else if (chosen.startsWith('shape:')) {
      const sk = chosen.slice(6) as ShapeKind
      pushUndoSnapshot()
      const shp = makeShapeElement(
        sk,
        {
          x: roundPt(Math.max(20, pt.x - 95)),
          y: roundPt(Math.max(20, pt.y - 60)),
          width: 190,
          height: sk === 'line' ? 24 : 120
        },
        theme
      )
      activeSlide().elements.push(shp)
      setSelection([shp.id])
      markDeckMutated(true)
      renderAll()
    } else if (chosen === 'ins-image') await pickAndInsertImage()
    else if (chosen === 'ins-table') insertTable()
    else if (chosen === 'ins-chart') insertChart('column')
    else if (chosen.startsWith('layout:')) {
      pushUndoSnapshot()
      applyLayoutToSlide(activeSlide(), chosen.slice(7) as SlideLayoutKind, theme, deck.widthPt, deck.heightPt)
      selectedIds.clear()
      markDeckMutated(true)
      renderAll()
    } else if (chosen === 'new-slide') addNewSlide('title-content', activeSlideIndex)
    else if (chosen === 'present-here') startPresentation(false)
  }

  async function openSlideThumbContextMenu(slideIdx: number, x: number, y: number): Promise<void> {
    const slide = deck.slides[slideIdx]
    if (!slide) return
    const items: RichMenuItem[] = [
      { id: 'new', label: 'New Slide', icon: 'plus' },
      { id: 'dup', label: 'Duplicate Slide', accel: 'Mod+D', icon: 'copy' },
      {
        label: 'Apply Layout',
        submenu: SLIDE_LAYOUTS.map((ly) => ({
          id: `layout:${ly.id}`,
          label: ly.label,
          checked: slide.layout === ly.id
        }))
      },
      {
        id: 'hide',
        label: slide.hidden ? 'Show Slide' : 'Hide Slide',
        icon: 'eye'
      },
      { separator: true },
      { id: 'up', label: 'Move Up', icon: 'arrowUp', enabled: slideIdx > 0 },
      { id: 'down', label: 'Move Down', icon: 'chevronDown', enabled: slideIdx < deck.slides.length - 1 },
      { separator: true },
      {
        id: 'delete',
        label: 'Delete Slide',
        icon: 'trash',
        danger: true,
        enabled: deck.slides.length > 1
      }
    ]

    const chosen = await showContextMenu(items, { x, y })
    if (!chosen) return
    selectSlide(slideIdx)
    if (chosen === 'new') addNewSlide('title-content', slideIdx)
    else if (chosen === 'dup') duplicateSlideAt(slideIdx)
    else if (chosen.startsWith('layout:')) {
      pushUndoSnapshot()
      applyLayoutToSlide(
        deck.slides[slideIdx],
        chosen.slice(7) as SlideLayoutKind,
        getDeckTheme(deck.themeId),
        deck.widthPt,
        deck.heightPt
      )
      markDeckMutated(true)
      renderAll()
    } else if (chosen === 'hide') toggleHideSlide(slideIdx)
    else if (chosen === 'up') moveSlide(slideIdx, slideIdx - 1)
    else if (chosen === 'down') moveSlide(slideIdx, slideIdx + 1)
    else if (chosen === 'delete') deleteSlideAt(slideIdx)
  }

  // ---------------------------------------------------------------------------
  // Rendering: Stage, Selection Handles, Studio Inspector, Rail, Notes, Search, Chrome
  // ---------------------------------------------------------------------------

  function renderLegacyBanner(): void {
    if (!legacyBannerEl) return
    const show = isLegacyPptDoc()
    legacyBannerEl.hidden = !show
  }

  function renderStage(): void {
    if (!slideSurfaceEl) return
    populateSlideSurface(slideSurfaceEl, activeSlide(), deck, {
      interactive: true,
      selectedIds,
      editingTextId,
      editingCell
    })
    renderStageSelectionAndOverlay()
  }

  function renderStageSelectionAndOverlay(): void {
    if (!overlayLayerEl) return
    overlayLayerEl.replaceChildren()

    // Live Smart Snap Guides
    for (const g of activeSnapGuides) {
      const line = h(
        'div',
        `pres-snap-guide is-${g.orientation} source-${g.source}`
      )
      if (g.orientation === 'vertical') {
        line.style.left = `${Math.round(g.position * effectiveScale)}px`
        line.style.top = `${Math.round(g.from * effectiveScale)}px`
        line.style.height = `${Math.round((g.to - g.from) * effectiveScale)}px`
      } else {
        line.style.top = `${Math.round(g.position * effectiveScale)}px`
        line.style.left = `${Math.round(g.from * effectiveScale)}px`
        line.style.width = `${Math.round((g.to - g.from) * effectiveScale)}px`
      }
      overlayLayerEl.append(line)
    }

    if (editingTextId || editingCell) return
    const sel = selectedElements()
    if (sel.length === 0) return

    const handles: ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

    if (sel.length === 1) {
      const el = sel[0]
      const box = h('div', 'pres-sel-outline')
      box.style.left = `${el.x * effectiveScale}px`
      box.style.top = `${el.y * effectiveScale}px`
      box.style.width = `${el.width * effectiveScale}px`
      box.style.height = `${el.height * effectiveScale}px`
      if (el.rotation) {
        box.style.transform = `rotate(${el.rotation}deg)`
      }

      for (const hd of handles) {
        const handleEl = h('div', `pres-handle pres-handle-${hd}`)
        handleEl.dataset.resizeHandle = hd
        box.append(handleEl)
      }

      // Top Rotation Stem + Circular Handle
      const stem = h('div', 'pres-rot-stem')
      const rotHandle = h('div', 'pres-handle-rot')
      rotHandle.dataset.handle = 'rot'
      rotHandle.title = 'Drag to rotate (Shift snaps to 15°)'
      box.append(stem, rotHandle)

      if (liveRotationBadgeDeg !== null) {
        box.append(h('div', 'pres-angle-badge', `${Math.round(liveRotationBadgeDeg)}°`))
      }

      overlayLayerEl.append(box)
    } else {
      // Multi-selection: peer dashed outlines + shared bounding box with 8 resize handles
      for (const el of sel) {
        const peer = h('div', 'pres-sel-outline is-peer')
        peer.style.left = `${el.x * effectiveScale}px`
        peer.style.top = `${el.y * effectiveScale}px`
        peer.style.width = `${el.width * effectiveScale}px`
        peer.style.height = `${el.height * effectiveScale}px`
        if (el.rotation) peer.style.transform = `rotate(${el.rotation}deg)`
        overlayLayerEl.append(peer)
      }
      const bounds = boundingBoxOf(sel)
      if (bounds) {
        const groupBox = h('div', 'pres-sel-outline')
        groupBox.style.left = `${bounds.x * effectiveScale}px`
        groupBox.style.top = `${bounds.y * effectiveScale}px`
        groupBox.style.width = `${bounds.width * effectiveScale}px`
        groupBox.style.height = `${bounds.height * effectiveScale}px`
        for (const hd of handles) {
          const handleEl = h('div', `pres-handle pres-handle-${hd}`)
          handleEl.dataset.resizeHandle = hd
          groupBox.append(handleEl)
        }
        overlayLayerEl.append(groupBox)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Studio Creation Dock + Dynamic Contextual Object Inspector
  // ---------------------------------------------------------------------------

  function makeColorPickerChip(
    label: string,
    currentVal: string,
    onColor: (hex: string) => void,
    opts: { allowTransparent?: boolean } = {}
  ): HTMLElement {
    const wrap = h('span', 'pres-dock-group')
    const chip = h('label', 'pres-color-chip')
    chip.title = label
    const isTrans = !currentVal || currentVal === 'transparent' || currentVal === 'none'
    const swatch = h('span', `pres-color-swatch${isTrans ? ' is-transparent' : ''}`)
    if (!isTrans) swatch.style.backgroundColor = currentVal

    const nativeInp = document.createElement('input')
    nativeInp.type = 'color'
    nativeInp.className = 'pres-color-native'
    nativeInp.value = toHexInputColor(isTrans ? '#0d9488' : currentVal)

    let snapPushed = false
    nativeInp.addEventListener('input', () => {
      if (!snapPushed) {
        snapPushed = true
        pushUndoSnapshot()
      }
      swatch.classList.remove('is-transparent')
      swatch.style.backgroundColor = nativeInp.value
      onColor(nativeInp.value)
      markDeckMutated(true)
      renderStage()
      renderRail()
    })
    nativeInp.addEventListener('change', () => {
      snapPushed = false
    })

    chip.append(swatch, h('span', '', label), nativeInp)
    wrap.append(chip)

    if (opts.allowTransparent && !isTrans) {
      const clearBtn = h('button', 'pres-insp-btn', '×')
      clearBtn.type = 'button'
      clearBtn.title = `Clear ${label.toLowerCase()}`
      clearBtn.addEventListener('mousedown', (e) => e.preventDefault())
      clearBtn.addEventListener('click', () => {
        pushUndoSnapshot()
        onColor('transparent')
        markDeckMutated(true)
        renderAll()
      })
      wrap.append(clearBtn)
    }

    return wrap
  }

  function renderStudioBar(): void {
    if (!studioBarEl) return
    if (viewportEl) {
      viewportEl.classList.toggle('tool-create', activeTool !== 'select')
    }

    const frag = document.createDocumentFragment()

    // 1. Creation Dock (Select, Text, Shape ▾, Line/Arrow, Image, Table, Chart, Undo/Redo)
    const dock = h('div', 'pres-dock-group')

    const mkToolBtn = (
      id: StudioTool,
      label: string,
      tip: string,
      iconName?: IconName
    ): HTMLButtonElement => {
      const btn = h('button', `pres-tool-btn${activeTool === id ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.title = tip
      btn.setAttribute('aria-pressed', String(activeTool === id))
      if (iconName) btn.append(svgIcon(iconName, 'ic'))
      btn.append(h('span', '', label))
      btn.addEventListener('click', () => {
        commitActiveEdits()
        activeTool = activeTool === id ? 'select' : id
        renderStudioBar()
      })
      return btn
    }

    dock.append(
      mkToolBtn('select', 'Select', 'Select & transform (V)'),
      mkToolBtn('text', 'Text', 'Draw Text Box (T)', 'font')
    )

    // Shape combo button (`Shape` + `▾`)
    const curShapeLabel = SHAPE_KINDS.find((s) => s.id === activeShapeKind)?.label ?? 'Shape'
    const shapeBtn = h('button', `pres-tool-btn${activeTool === 'shape' ? ' is-active' : ''}`)
    shapeBtn.type = 'button'
    shapeBtn.title = `Draw ${curShapeLabel} (R) — click arrow to switch shape`
    shapeBtn.append(svgIcon('shapes', 'ic'), h('span', '', 'Shape'))
    shapeBtn.addEventListener('click', () => {
      commitActiveEdits()
      activeTool = activeTool === 'shape' ? 'select' : 'shape'
      renderStudioBar()
    })

    const shapeCaret = h('button', 'pres-tool-btn')
    shapeCaret.type = 'button'
    shapeCaret.title = 'Choose vector shape'
    shapeCaret.style.padding = '0 4px'
    shapeCaret.append(svgIcon('chevronDown', 'ic'))
    shapeCaret.addEventListener('click', async () => {
      const chosen = await showContextMenu(
        SHAPE_KINDS.filter((s) => s.id !== 'line').map((sk) => ({
          id: sk.id,
          label: sk.label,
          checked: activeShapeKind === sk.id
        })),
        anchorFromElement(shapeCaret)
      )
      if (chosen) {
        activeShapeKind = chosen as ShapeKind
        activeTool = 'shape'
        renderStudioBar()
      }
    })
    dock.append(shapeBtn, shapeCaret)

    dock.append(mkToolBtn('line', 'Arrow', 'Draw Line / Arrow Connector (L)', 'arrowUpRight'))

    const mkInsertBtn = (label: string, tip: string, iconName: IconName, fn: () => void): HTMLButtonElement => {
      const b = h('button', 'pres-tool-btn')
      b.type = 'button'
      b.title = tip
      b.append(svgIcon(iconName, 'ic'), h('span', '', label))
      b.addEventListener('click', fn)
      return b
    }

    dock.append(
      mkInsertBtn('Image', 'Insert Image…', 'image', () => void pickAndInsertImage()),
      mkInsertBtn('Table', 'Insert Table', 'table', insertTable),
      mkInsertBtn('Chart', 'Insert Vector Chart', 'chart', () => insertChart('column'))
    )

    const undoBtn = h('button', 'pres-insp-btn')
    undoBtn.type = 'button'
    undoBtn.title = 'Undo (Ctrl+Z)'
    undoBtn.disabled = undoStack.length === 0
    undoBtn.append(svgIcon('undo', 'ic'))
    undoBtn.addEventListener('click', undo)

    const redoBtn = h('button', 'pres-insp-btn')
    redoBtn.type = 'button'
    redoBtn.title = 'Redo (Ctrl+Shift+Z)'
    redoBtn.disabled = redoStack.length === 0
    redoBtn.append(svgIcon('rotateCw', 'ic'))
    redoBtn.addEventListener('click', redo)

    frag.append(dock, h('span', 'pres-bar-sep'), undoBtn, redoBtn, h('span', 'pres-bar-sep'))

    // 2. Dynamic Contextual Inspector Controls (shows ONLY what applies to current selection!)
    const sel = selectedElements()
    const insp = h('div', 'pres-insp-group')

    const mkInspBtn = (
      label: string | null,
      tip: string,
      iconName: IconName | null,
      active: boolean,
      onClick: () => void,
      danger = false
    ): HTMLButtonElement => {
      const b = h('button', `pres-insp-btn${active ? ' is-active' : ''}${danger ? ' is-danger' : ''}`)
      b.type = 'button'
      b.title = tip
      if (iconName) b.append(svgIcon(iconName, 'ic'))
      if (label) b.append(h('span', '', label))
      b.addEventListener('mousedown', (e) => e.preventDefault())
      b.addEventListener('click', onClick)
      return b
    }

    if (sel.length === 0) {
      // Canvas Background & Layout Inspector
      const slide = activeSlide()
      const bgHex =
        slide.background.kind === 'solid'
          ? slide.background.color
          : slide.background.kind === 'gradient' && slide.background.stops[0]
            ? slide.background.stops[0].color
            : '#FFFFFF'

      insp.append(
        makeColorPickerChip('Background', bgHex, (hex) => {
          slide.background = { kind: 'solid', color: hex }
        })
      )

      const layoutBtn = h('button', 'pres-insp-btn')
      layoutBtn.type = 'button'
      layoutBtn.title = 'Apply layout template to current slide'
      const curLy = SLIDE_LAYOUTS.find((l) => l.id === slide.layout)?.label ?? 'Layout'
      layoutBtn.append(h('span', '', `Layout: ${curLy}`), svgIcon('chevronDown', 'ic'))
      layoutBtn.addEventListener('click', async () => {
        const chosen = await showContextMenu(
          SLIDE_LAYOUTS.map((l) => ({
            id: l.id,
            label: l.label,
            hint: l.description,
            checked: slide.layout === l.id
          })),
          anchorFromElement(layoutBtn)
        )
        if (chosen) {
          pushUndoSnapshot()
          applyLayoutToSlide(
            slide,
            chosen as SlideLayoutKind,
            getDeckTheme(deck.themeId),
            deck.widthPt,
            deck.heightPt
          )
          markDeckMutated(true)
          renderAll()
        }
      })

      const themeBtn = h('button', 'pres-insp-btn')
      themeBtn.type = 'button'
      themeBtn.title = 'Apply curated theme palette'
      themeBtn.append(svgIcon('palette', 'ic'), h('span', '', getDeckTheme(deck.themeId).name), svgIcon('chevronDown', 'ic'))
      themeBtn.addEventListener('click', async () => {
        const chosen = await showContextMenu(
          [
            { header: true, label: 'Apply Theme to Entire Deck' },
            ...DECK_THEMES.map((t) => ({
              id: `deck:${t.id}`,
              label: t.name,
              checked: deck.themeId === t.id
            })),
            { separator: true },
            { header: true, label: 'Apply Theme to Current Slide Only' },
            ...DECK_THEMES.map((t) => ({
              id: `slide:${t.id}`,
              label: `${t.name} (This Slide)`
            }))
          ],
          anchorFromElement(themeBtn)
        )
        if (!chosen) return
        const [scope, tid] = chosen.split(':') as ['deck' | 'slide', DeckThemeId]
        const prevTheme = getDeckTheme(deck.themeId)
        const nextTheme = getDeckTheme(tid)
        pushUndoSnapshot()
        if (scope === 'deck') {
          deck.themeId = nextTheme.id
          for (const s of deck.slides) applyThemeToSlide(s, nextTheme, prevTheme)
        } else {
          applyThemeToSlide(slide, nextTheme, prevTheme)
        }
        markDeckMutated(true)
        renderAll()
      })

      insp.append(
        layoutBtn,
        themeBtn,
        mkInspBtn(
          slide.hidden ? 'Hidden' : 'Hide',
          'Toggle hidden slide (skipped in Presenter mode)',
          'eye',
          slide.hidden,
          () => toggleHideSlide(activeSlideIndex)
        )
      )
    } else if (sel.length >= 2) {
      // Multi-Selection Inspector: Count, Align, Distribute, Group/Ungroup, Delete
      insp.append(h('span', 'pres-insp-label', `${sel.length} selected`))
      insp.append(
        mkInspBtn(null, 'Align Left', 'alignLeft', false, () => runAlign('left')),
        mkInspBtn(null, 'Align Center', 'alignCenter', false, () => runAlign('center')),
        mkInspBtn(null, 'Align Right', 'alignRight', false, () => runAlign('right')),
        mkInspBtn('Top', 'Align Top', null, false, () => runAlign('top')),
        mkInspBtn('Mid', 'Align Middle', null, false, () => runAlign('middle')),
        mkInspBtn('Bot', 'Align Bottom', null, false, () => runAlign('bottom'))
      )
      if (sel.length >= 3) {
        insp.append(
          h('span', 'pres-bar-sep'),
          mkInspBtn('Dist H', 'Distribute Horizontally', null, false, () => runDistribute('horizontal')),
          mkInspBtn('Dist V', 'Distribute Vertically', null, false, () => runDistribute('vertical'))
        )
      }
      const anyGrouped = sel.some((e) => !!e.groupId)
      insp.append(
        h('span', 'pres-bar-sep'),
        mkInspBtn('Group', 'Group selected objects (Ctrl+G)', null, false, groupSelected),
        ...(anyGrouped
          ? [mkInspBtn('Ungroup', 'Ungroup selected objects (Ctrl+Shift+G)', null, false, ungroupSelected)]
          : []),
        mkInspBtn(null, 'Duplicate (Ctrl+D)', 'copy', false, duplicateSelectedOrSlide),
        mkInspBtn(null, 'Delete (Del)', 'trash', false, deleteSelectedElements, true)
      )
    } else {
      // Single Selected Object Inspector
      const el = sel[0]

      if (el.type === 'text' || el.type === 'shape') {
        const isLine = el.type === 'shape' && el.shapeKind === 'line'

        if (!isLine) {
          const firstPara = el.paragraphs[0] ?? makeParagraph('')
          const firstRun = firstPara.runs[0] ?? { text: '', fontSize: 18, color: '#0F172A' }
          const allBold = el.paragraphs.some((p) => p.runs.length > 0 && p.runs.every((r) => !!r.bold))
          const allItalic = el.paragraphs.some((p) => p.runs.length > 0 && p.runs.every((r) => !!r.italic))
          const allUnderline = el.paragraphs.some((p) => p.runs.length > 0 && p.runs.every((r) => !!r.underline))
          const allStrike = el.paragraphs.some((p) => p.runs.length > 0 && p.runs.every((r) => !!r.strike))

          const mutateRuns = (fn: (r: RichTextRun, p: RichParagraph) => void): void => {
            if (editingTextId === el.id && activeInlineEditorEl) {
              el.paragraphs = extractParagraphsFromInlineEditor(activeInlineEditorEl, el)
            }
            pushUndoSnapshot()
            if (el.paragraphs.length === 0) {
              el.paragraphs.push(makeParagraph('', { color: getDeckTheme(deck.themeId).titleColor }))
            }
            for (const p of el.paragraphs) {
              if (p.runs.length === 0) p.runs.push({ text: '', fontSize: 18, color: '#0F172A' })
              for (const r of p.runs) fn(r, p)
            }
            markDeckMutated(true)
            if (editingTextId === el.id) {
              const reopenId = el.id
              editingTextId = null
              activeInlineEditorEl = null
              beginInlineTextEdit(reopenId, false)
            } else {
              renderStage()
              renderRail()
              renderStudioBar()
            }
          }

          // Font Family Select
          const fontSel = document.createElement('select')
          fontSel.className = 'pres-insp-select'
          fontSel.title = 'Font family'
          const curFont = firstRun.fontFamily || 'Segoe UI'
          const fontChoices = FONT_FAMILIES.includes(curFont) ? FONT_FAMILIES : [curFont, ...FONT_FAMILIES]
          for (const f of fontChoices) {
            const opt = document.createElement('option')
            opt.value = f
            opt.textContent = f
            if (f === curFont) opt.selected = true
            fontSel.append(opt)
          }
          fontSel.addEventListener('change', () => {
            mutateRuns((r) => {
              r.fontFamily = fontSel.value
            })
          })

          // Font Size Input
          const sizeInp = document.createElement('input')
          sizeInp.type = 'number'
          sizeInp.className = 'pres-insp-num'
          sizeInp.min = '8'
          sizeInp.max = '160'
          sizeInp.value = String(Math.round(firstRun.fontSize || 18))
          sizeInp.title = 'Font size (pt)'
          sizeInp.addEventListener('change', () => {
            const sz = Math.max(8, Math.min(160, Number.parseFloat(sizeInp.value) || 18))
            mutateRuns((r) => {
              r.fontSize = sz
            })
          })

          insp.append(
            fontSel,
            sizeInp,
            mkInspBtn(null, 'Bold (Ctrl+B)', 'bold', allBold, () =>
              mutateRuns((r) => {
                r.bold = !allBold
              })
            ),
            mkInspBtn(null, 'Italic (Ctrl+I)', 'italic', allItalic, () =>
              mutateRuns((r) => {
                r.italic = !allItalic
              })
            ),
            mkInspBtn(null, 'Underline (Ctrl+U)', 'underline', allUnderline, () =>
              mutateRuns((r) => {
                r.underline = !allUnderline
              })
            ),
            mkInspBtn(null, 'Strikethrough', 'strike', allStrike, () =>
              mutateRuns((r) => {
                r.strike = !allStrike
              })
            ),
            makeColorPickerChip('Text', firstRun.color || '#0F172A', (hex) => {
              for (const p of el.paragraphs) for (const r of p.runs) r.color = hex
            }),
            makeColorPickerChip(
              'Mark',
              firstRun.highlight || 'transparent',
              (hex) => {
                for (const p of el.paragraphs) {
                  for (const r of p.runs) r.highlight = hex === 'transparent' ? undefined : hex
                }
              },
              { allowTransparent: true }
            ),
            mkInspBtn(null, 'Align Left', 'alignLeft', firstPara.align === 'left', () =>
              mutateRuns((_r, p) => {
                p.align = 'left'
              })
            ),
            mkInspBtn(null, 'Align Center', 'alignCenter', firstPara.align === 'center', () =>
              mutateRuns((_r, p) => {
                p.align = 'center'
              })
            ),
            mkInspBtn(null, 'Align Right', 'alignRight', firstPara.align === 'right', () =>
              mutateRuns((_r, p) => {
                p.align = 'right'
              })
            ),
            mkInspBtn(null, 'Bullet List', 'list', firstPara.listType === 'bullet', () => {
              const next = firstPara.listType === 'bullet' ? 'none' : 'bullet'
              mutateRuns((_r, p) => {
                p.listType = next
              })
            }),
            mkInspBtn('1.', 'Numbered List', null, firstPara.listType === 'number', () => {
              const next = firstPara.listType === 'number' ? 'none' : 'number'
              mutateRuns((_r, p) => {
                p.listType = next
              })
            }),
            h('span', 'pres-bar-sep')
          )
        }

        // Shape / Box Fill, Stroke, Dash, Radius, Line Arrow Caps
        if (!isLine) {
          insp.append(
            makeColorPickerChip(
              'Fill',
              el.fill,
              (hex) => {
                el.fill = hex
              },
              { allowTransparent: true }
            )
          )
        }

        insp.append(
          makeColorPickerChip(
            'Stroke',
            el.strokeWidth > 0 ? el.strokeColor : 'transparent',
            (hex) => {
              el.strokeColor = hex
              if (hex !== 'transparent' && el.strokeWidth <= 0) el.strokeWidth = 1.5
              if (hex === 'transparent') el.strokeWidth = 0
            },
            { allowTransparent: !isLine }
          )
        )

        const swSelect = document.createElement('select')
        swSelect.className = 'pres-insp-select'
        swSelect.title = 'Stroke width'
        for (const w of isLine ? [1.5, 2, 3, 4, 6] : [0, 1, 1.5, 2, 3, 4]) {
          const opt = document.createElement('option')
          opt.value = String(w)
          opt.textContent = w === 0 ? 'No border' : `${w}pt`
          if (Math.abs(el.strokeWidth - w) < 0.25) opt.selected = true
          swSelect.append(opt)
        }
        swSelect.addEventListener('change', () => {
          pushUndoSnapshot()
          el.strokeWidth = Number.parseFloat(swSelect.value)
          if (el.strokeWidth > 0 && (!el.strokeColor || el.strokeColor === 'transparent')) {
            el.strokeColor = getDeckTheme(deck.themeId).accent
          }
          markDeckMutated(true)
          renderAll()
        })
        insp.append(swSelect)

        const dashSel = document.createElement('select')
        dashSel.className = 'pres-insp-select'
        dashSel.title = 'Stroke style'
        for (const d of ['solid', 'dashed', 'dotted'] as const) {
          const opt = document.createElement('option')
          opt.value = d
          opt.textContent = d[0].toUpperCase() + d.slice(1)
          if (el.strokeDash === d) opt.selected = true
          dashSel.append(opt)
        }
        dashSel.addEventListener('change', () => {
          pushUndoSnapshot()
          el.strokeDash = dashSel.value as StrokeDash
          markDeckMutated(true)
          renderStage()
          renderRail()
        })
        insp.append(dashSel)

        if (isLine && el.type === 'shape') {
          const endCapSel = document.createElement('select')
          endCapSel.className = 'pres-insp-select'
          endCapSel.title = 'Line / Arrow ends'
          const capPresets: [string, LineCapKind, LineCapKind][] = [
            ['Line —', 'none', 'none'],
            ['Arrow →', 'none', 'arrow'],
            ['Arrow ↔', 'arrow', 'arrow'],
            ['Dot •→', 'dot', 'arrow']
          ]
          for (const [lbl, sc, ec] of capPresets) {
            const opt = document.createElement('option')
            opt.value = `${sc},${ec}`
            opt.textContent = lbl
            if ((el.lineStartCap ?? 'none') === sc && (el.lineEndCap ?? 'none') === ec) {
              opt.selected = true
            }
            endCapSel.append(opt)
          }
          endCapSel.addEventListener('change', () => {
            const [sc, ec] = endCapSel.value.split(',') as [LineCapKind, LineCapKind]
            pushUndoSnapshot()
            el.lineStartCap = sc
            el.lineEndCap = ec
            markDeckMutated(true)
            renderStage()
            renderRail()
          })
          insp.append(endCapSel)
        } else if (
          el.type === 'text' ||
          el.shapeKind === 'rect' ||
          el.shapeKind === 'roundRect' ||
          el.shapeKind === 'callout'
        ) {
          const radInp = document.createElement('input')
          radInp.type = 'number'
          radInp.className = 'pres-insp-num'
          radInp.min = '0'
          radInp.max = '120'
          radInp.title = 'Corner radius (pt)'
          radInp.value = String(Math.round(el.cornerRadius || 0))
          radInp.addEventListener('change', () => {
            pushUndoSnapshot()
            el.cornerRadius = Math.max(0, Number.parseFloat(radInp.value) || 0)
            markDeckMutated(true)
            renderStage()
            renderRail()
          })
          insp.append(h('span', 'pres-insp-label', 'R'), radInp)
        }
      } else if (el.type === 'image') {
        insp.append(
          mkInspBtn(
            'Contain',
            'Fit entire image without cropping',
            null,
            el.objectFit === 'contain',
            () => {
              pushUndoSnapshot()
              el.objectFit = 'contain'
              markDeckMutated(true)
              renderStage()
              renderRail()
              renderStudioBar()
            }
          ),
          mkInspBtn(
            'Cover',
            'Fill frame edge-to-edge',
            null,
            el.objectFit === 'cover',
            () => {
              pushUndoSnapshot()
              el.objectFit = 'cover'
              markDeckMutated(true)
              renderStage()
              renderRail()
              renderStudioBar()
            }
          ),
          mkInspBtn('Reset Ratio', 'Restore natural image aspect ratio', null, false, () => {
            void measureImageDimensions(el.dataUrl).then((nat) => {
              pushUndoSnapshot()
              el.height = Math.max(24, roundPt(el.width * (nat.h / Math.max(1, nat.w))))
              markDeckMutated(true)
              renderAll()
            })
          }),
          mkInspBtn('Replace…', 'Replace image file', 'image', false, () => void pickAndInsertImage(el.id)),
          h('span', 'pres-insp-label', 'R')
        )

        const radInp = document.createElement('input')
        radInp.type = 'number'
        radInp.className = 'pres-insp-num'
        radInp.min = '0'
        radInp.max = '200'
        radInp.title = 'Corner radius (pt)'
        radInp.value = String(Math.round(el.cornerRadius || 0))
        radInp.addEventListener('change', () => {
          pushUndoSnapshot()
          el.cornerRadius = Math.max(0, Number.parseFloat(radInp.value) || 0)
          markDeckMutated(true)
          renderStage()
          renderRail()
        })

        const opInp = document.createElement('input')
        opInp.type = 'number'
        opInp.className = 'pres-insp-num'
        opInp.min = '10'
        opInp.max = '100'
        opInp.step = '5'
        opInp.title = 'Opacity (%)'
        opInp.value = String(Math.round(el.opacity * 100))
        opInp.addEventListener('change', () => {
          pushUndoSnapshot()
          el.opacity = Math.max(0.1, Math.min(1, (Number.parseFloat(opInp.value) || 100) / 100))
          markDeckMutated(true)
          renderStage()
          renderRail()
        })

        insp.append(
          radInp,
          makeColorPickerChip(
            'Border',
            el.strokeWidth > 0 ? el.strokeColor : 'transparent',
            (hex) => {
              el.strokeColor = hex
              el.strokeWidth = hex === 'transparent' ? 0 : Math.max(1.5, el.strokeWidth)
            },
            { allowTransparent: true }
          ),
          h('span', 'pres-insp-label', '%'),
          opInp
        )
      } else if (el.type === 'table') {
        const colCount = Math.max(1, ...el.rows.map((r) => r.length))
        insp.append(
          mkInspBtn('+ Row', 'Append row', null, false, () => {
            pushUndoSnapshot()
            el.rows.push(
              Array.from({ length: colCount }, (_, c) => ({
                text: '',
                align: el.rows[0]?.[c]?.align ?? 'left'
              }))
            )
            el.rowHeights.push(el.height / el.rows.length)
            markDeckMutated(true)
            renderAll()
          }),
          mkInspBtn('- Row', 'Remove last row', null, false, () => {
            if (el.rows.length <= 1) return
            pushUndoSnapshot()
            el.rows.pop()
            el.rowHeights.pop()
            markDeckMutated(true)
            renderAll()
          }),
          mkInspBtn('+ Col', 'Append column', null, false, () => {
            pushUndoSnapshot()
            el.rows.forEach((row, rIdx) => {
              row.push({ text: rIdx === 0 ? `Header ${colCount + 1}` : '', align: 'left', bold: rIdx === 0 })
            })
            el.colWidths.push(el.width / (colCount + 1))
            markDeckMutated(true)
            renderAll()
          }),
          mkInspBtn('- Col', 'Remove last column', null, false, () => {
            if (colCount <= 1) return
            pushUndoSnapshot()
            for (const row of el.rows) row.pop()
            el.colWidths.pop()
            markDeckMutated(true)
            renderAll()
          }),
          h('span', 'pres-bar-sep'),
          mkInspBtn('Header', 'Toggle styled header row', null, el.headerRow, () => {
            pushUndoSnapshot()
            el.headerRow = !el.headerRow
            markDeckMutated(true)
            renderAll()
          }),
          mkInspBtn('Stripes', 'Toggle alternating row stripes', null, el.stripedRows, () => {
            pushUndoSnapshot()
            el.stripedRows = !el.stripedRows
            markDeckMutated(true)
            renderAll()
          }),
          makeColorPickerChip('Accent', el.headerFill, (hex) => {
            el.headerFill = hex
          }),
          mkInspBtn(null, 'Align cells left', 'alignLeft', false, () => {
            pushUndoSnapshot()
            for (const r of el.rows) for (const c of r) c.align = 'left'
            markDeckMutated(true)
            renderStage()
            renderRail()
          }),
          mkInspBtn(null, 'Align cells center', 'alignCenter', false, () => {
            pushUndoSnapshot()
            for (const r of el.rows) for (const c of r) c.align = 'center'
            markDeckMutated(true)
            renderStage()
            renderRail()
          }),
          mkInspBtn(null, 'Align cells right', 'alignRight', false, () => {
            pushUndoSnapshot()
            for (const r of el.rows) for (const c of r) c.align = 'right'
            markDeckMutated(true)
            renderStage()
            renderRail()
          })
        )
      } else if (el.type === 'chart') {
        const editDataBtn = mkInspBtn('Edit Data…', 'Open Chart Data & Series Editor', 'chart', true, openChartEditorForSelected)
        insp.append(editDataBtn, h('span', 'pres-bar-sep'))
        for (const [ck, lbl] of [
          ['column', 'Column'],
          ['bar', 'Bar'],
          ['line', 'Line'],
          ['pie', 'Pie'],
          ['doughnut', 'Doughnut']
        ] as const) {
          insp.append(
            mkInspBtn(lbl, `Switch to ${lbl} chart`, null, el.chartKind === ck, () => {
              pushUndoSnapshot()
              el.chartKind = ck
              markDeckMutated(true)
              renderAll()
            })
          )
        }
      }

      // Common Layer, Align-to-Slide, Duplicate & Delete actions for single object
      insp.append(
        h('span', 'pres-bar-sep'),
        mkInspBtn('Front', 'Bring Forward (Ctrl+])', null, false, () => reorderLayer('forward')),
        mkInspBtn('Back', 'Send Backward (Ctrl+[)', null, false, () => reorderLayer('backward')),
        mkInspBtn(null, 'Center Horizontally on Slide', 'alignCenter', false, () => runAlign('center')),
        mkInspBtn(null, 'Duplicate (Ctrl+D)', 'copy', false, duplicateSelectedOrSlide),
        mkInspBtn(null, 'Delete (Del)', 'trash', false, deleteSelectedElements, true)
      )
    }

    frag.append(insp)
    studioBarEl.replaceChildren(frag)
  }

  // ---------------------------------------------------------------------------
  // Right Rail (`slots.rail`: Live Mini-Thumbnails | Text Outline)
  // ---------------------------------------------------------------------------

  function syncRailVisibility(): void {
    if (!slots) return
    slots.rail.hidden = !railOpen
    railToggleBtnEl?.setAttribute('aria-pressed', String(railOpen))
    if (railOpen) {
      if (!railRootEl) buildRailDom()
      if (railRootEl && !railRootEl.isConnected) {
        slots.rail.replaceChildren(railRootEl)
      }
      renderRail()
    }
  }

  function buildRailDom(): void {
    const root = h('div', 'pres-rail')
    const head = h('div', 'pres-rail-head')
    const tabs = h('div', 'pres-rail-tabs')

    const sTab = h('button', `pres-rail-tab${railTab === 'slides' ? ' is-active' : ''}`, 'Slides')
    sTab.type = 'button'
    sTab.addEventListener('click', () => {
      railTab = 'slides'
      sTab.classList.add('is-active')
      oTab.classList.remove('is-active')
      renderRail()
    })

    const oTab = h('button', `pres-rail-tab${railTab === 'outline' ? ' is-active' : ''}`, 'Outline')
    oTab.type = 'button'
    oTab.addEventListener('click', () => {
      railTab = 'outline'
      oTab.classList.add('is-active')
      sTab.classList.remove('is-active')
      renderRail()
    })

    tabs.append(sTab, oTab)

    const closeBtn = h('button', 'pres-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = 'Hide Slides Panel'
    closeBtn.append(svgIcon('close', 'ic'))
    closeBtn.addEventListener('click', () => {
      railOpen = false
      syncRailVisibility()
      requestAnimationFrame(updateZoomLayout)
    })

    head.append(tabs, closeBtn)

    const list = h('div', 'pres-rail-list')
    const foot = h('div', 'pres-rail-foot')
    const addBtn = h('button', 'pres-rail-add-btn')
    addBtn.type = 'button'
    addBtn.append(svgIcon('plus', 'ic'), h('span', '', 'New Slide'))
    addBtn.addEventListener('click', () => addNewSlide('title-content', activeSlideIndex))
    foot.append(addBtn)

    root.append(head, list, foot)
    railRootEl = root
    railListEl = list
    railSlidesTabBtn = sTab
    railOutlineTabBtn = oTab
  }

  function renderRail(): void {
    if (!railOpen || !railListEl) return
    railSlidesTabBtn?.classList.toggle('is-active', railTab === 'slides')
    railOutlineTabBtn?.classList.toggle('is-active', railTab === 'outline')

    const frag = document.createDocumentFragment()

    if (railTab === 'slides') {
      const thumbW = 168
      const thumbScale = thumbW / (deck.widthPt || 960)
      const thumbH = Math.round((deck.heightPt || 540) * thumbScale)

      deck.slides.forEach((slide, idx) => {
        const card = h(
          'div',
          `pres-thumb-card${idx === activeSlideIndex ? ' is-active' : ''}${slide.hidden ? ' is-hidden' : ''}`
        )
        card.dataset.slideIdx = String(idx)

        const meta = h('div', 'pres-thumb-meta')
        meta.append(h('span', 'pres-thumb-num', String(idx + 1)))
        if (slide.hidden) {
          meta.append(h('span', 'pres-thumb-hidden-badge', 'Hid'))
        }

        const stageWrap = h('div', 'pres-thumb-stage-wrap')
        stageWrap.style.width = `${thumbW}px`
        stageWrap.style.height = `${thumbH}px`

        const miniSurface = h('div', 'pres-slide-surface pres-thumb-surface')
        populateSlideSurface(miniSurface, slide, deck, { interactive: false })
        miniSurface.style.transform = `scale(${thumbScale})`
        stageWrap.append(miniSurface)

        card.append(meta, stageWrap)

        card.addEventListener('click', () => selectSlide(idx))
        card.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          e.stopPropagation()
          void openSlideThumbContextMenu(idx, e.clientX, e.clientY)
        })

        // Pointer drag-to-reorder slides
        card.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 || deck.slides.length < 2) return
          const startY = e.clientY
          let dragging = false
          let targetInsertIdx = idx

          const clearDropMarkers = (): void => {
            if (!railListEl) return
            for (const c of Array.from(railListEl.children)) {
              c.classList.remove('drop-before', 'drop-after')
            }
          }

          const onMove = (ev: PointerEvent): void => {
            if (!dragging && Math.abs(ev.clientY - startY) < 6) return
            dragging = true
            clearDropMarkers()
            if (!railListEl) return
            const cards = Array.from(railListEl.querySelectorAll<HTMLElement>('.pres-thumb-card'))
            for (let i = 0; i < cards.length; i++) {
              const r = cards[i].getBoundingClientRect()
              const mid = r.top + r.height / 2
              if (ev.clientY < mid) {
                cards[i].classList.add('drop-before')
                targetInsertIdx = i > idx ? i - 1 : i
                return
              }
            }
            const last = cards[cards.length - 1]
            if (last) {
              last.classList.add('drop-after')
              targetInsertIdx = deck.slides.length - 1
            }
          }

          const cleanupThumbDrag = (): void => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
            window.removeEventListener('pointercancel', onCancel)
            window.removeEventListener('blur', onCancel)
            clearDropMarkers()
          }

          const onCancel = (): void => {
            cleanupThumbDrag()
          }

          const onUp = (): void => {
            cleanupThumbDrag()
            if (dragging && targetInsertIdx !== idx) {
              moveSlide(idx, targetInsertIdx)
            }
          }

          window.addEventListener('pointermove', onMove)
          window.addEventListener('pointerup', onUp)
          window.addEventListener('pointercancel', onCancel)
          window.addEventListener('blur', onCancel)
        })

        frag.append(card)
      })
    } else {
      // Scannable Text Outline of all slide titles & bullets
      deck.slides.forEach((slide, idx) => {
        const item = h('button', `pres-outline-item${idx === activeSlideIndex ? ' is-active' : ''}`)
        item.type = 'button'
        const top = h('div', 'pres-outline-top')
        top.append(
          h('span', 'pres-outline-num', `${idx + 1}.`),
          h('span', 'pres-outline-title', getSlideTitle(slide, idx) + (slide.hidden ? ' (Hidden)' : ''))
        )
        item.append(top)

        const bullets = getSlideBullets(slide).slice(0, 4)
        if (bullets.length > 0) {
          const ul = document.createElement('ul')
          ul.className = 'pres-outline-bullets'
          for (const b of bullets) {
            ul.append(h('li', '', b))
          }
          item.append(ul)
        }
        item.addEventListener('click', () => selectSlide(idx))
        frag.append(item)
      })
    }

    railListEl.replaceChildren(frag)
    const activeCard = railListEl.children[activeSlideIndex] as HTMLElement | undefined
    activeCard?.scrollIntoView({ block: 'nearest' })
  }

  // ---------------------------------------------------------------------------
  // Collapsible Speaker Notes Split Pane & Deck Search (`Mod+F`)
  // ---------------------------------------------------------------------------

  function renderNotesPane(): void {
    if (!notesPaneEl || !notesSashEl || !notesTextareaEl) return
    notesPaneEl.hidden = !notesOpen
    notesSashEl.hidden = !notesOpen
    notesPaneEl.style.setProperty('--pres-notes-h', `${notesHeight}px`)
    notesToggleBtnEl?.setAttribute('aria-pressed', String(notesOpen))

    const slide = activeSlide()
    if (notesTextareaEl.value !== slide.notes) {
      notesTextareaEl.value = slide.notes
    }
    if (notesWordCountHeaderEl) {
      const wc = countWords(slide.notes)
      notesWordCountHeaderEl.textContent = wc > 0 ? `${wc} words` : 'Synced to slide notes'
    }
  }

  function toggleNotesPane(): void {
    notesOpen = !notesOpen
    renderNotesPane()
    requestAnimationFrame(updateZoomLayout)
    if (notesOpen) notesTextareaEl?.focus({ preventScroll: true })
  }

  function wireNotesSash(sash: HTMLElement): void {
    sash.addEventListener('pointerdown', (e) => {
      if (!rootEl) return
      e.preventDefault()
      sash.setPointerCapture(e.pointerId)
      sash.classList.add('is-dragging')
      const startY = e.clientY
      const startH = notesHeight

      const onMove = (ev: PointerEvent): void => {
        const maxH = Math.max(120, (rootEl?.clientHeight ?? 480) * 0.48)
        notesHeight = Math.round(Math.max(76, Math.min(maxH, startH + (startY - ev.clientY))))
        notesPaneEl?.style.setProperty('--pres-notes-h', `${notesHeight}px`)
        updateZoomLayout()
      }

      const onUp = (ev?: PointerEvent | FocusEvent): void => {
        sash.classList.remove('is-dragging')
        if (ev && 'pointerId' in ev && sash.hasPointerCapture(ev.pointerId)) {
          try {
            sash.releasePointerCapture(ev.pointerId)
          } catch {
            // ignore
          }
        }
        sash.removeEventListener('pointermove', onMove)
        sash.removeEventListener('pointerup', onUp)
        sash.removeEventListener('pointercancel', onUp)
        window.removeEventListener('blur', onUp)
      }

      sash.addEventListener('pointermove', onMove)
      sash.addEventListener('pointerup', onUp)
      sash.addEventListener('pointercancel', onUp)
      window.addEventListener('blur', onUp)
    })
  }

  function openSearchBar(): void {
    searchOpen = true
    if (searchPanelEl) searchPanelEl.hidden = false
    runDeckSearch()
    searchInputEl?.focus({ preventScroll: true })
    searchInputEl?.select()
  }

  function closeSearchBar(): void {
    searchOpen = false
    if (searchPanelEl) searchPanelEl.hidden = true
    rootEl?.focus({ preventScroll: true })
  }

  function runDeckSearch(): void {
    if (!searchResultsEl || !searchCountEl) return
    searchMatches = searchDeck(deck, searchQuery)
    activeSearchMatchIdx = 0
    renderSearchMatches()
  }

  function jumpToSearchMatch(idx: number): void {
    if (searchMatches.length === 0) return
    activeSearchMatchIdx = ((idx % searchMatches.length) + searchMatches.length) % searchMatches.length
    const hit = searchMatches[activeSearchMatchIdx]
    selectSlide(hit.slideIndex)
    if (hit.elementId) {
      setSelection([hit.elementId])
    } else if (hit.source === 'notes' && !notesOpen) {
      notesOpen = true
      renderNotesPane()
      requestAnimationFrame(updateZoomLayout)
    }
    renderSearchMatches()
  }

  function renderSearchMatches(): void {
    if (!searchResultsEl || !searchCountEl) return
    if (!searchQuery.trim()) {
      searchCountEl.textContent = ''
      searchResultsEl.replaceChildren()
      return
    }
    searchCountEl.textContent =
      searchMatches.length === 0
        ? '0 matches'
        : `${activeSearchMatchIdx + 1}/${searchMatches.length}`

    const frag = document.createDocumentFragment()
    searchMatches.forEach((m, i) => {
      const row = h('button', `pres-search-hit${i === activeSearchMatchIdx ? ' is-active' : ''}`)
      row.type = 'button'
      row.append(
        h('span', 'pres-search-slide-tag', `#${m.slideIndex + 1}`),
        h('span', 'pres-search-snippet', m.snippet)
      )
      row.addEventListener('click', () => jumpToSearchMatch(i))
      frag.append(row)
    })
    searchResultsEl.replaceChildren(frag)
  }

  // ---------------------------------------------------------------------------
  // Chrome Slots: 34px Toolbar (`slots.toolbar`), Aa Popover, Status Bar (`slots.status`)
  // ---------------------------------------------------------------------------

  const onOutsideAaDown = (e: MouseEvent): void => {
    if (!aaPopoverEl) return
    const target = e.target as Node | null
    if (aaPopoverEl.contains(target) || aaBtnEl?.contains(target)) return
    closeAaPopover()
  }

  const onEscapeAa = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && aaPopoverEl) closeAaPopover()
  }

  function closeAaPopover(): void {
    document.removeEventListener('mousedown', onOutsideAaDown, true)
    document.removeEventListener('keydown', onEscapeAa, true)
    aaPopoverEl?.remove()
    aaPopoverEl = null
    aaBtnEl?.setAttribute('aria-expanded', 'false')
  }

  function setDeckAspectRatio(w: number, h: number): void {
    if (deck.widthPt === w && deck.heightPt === h) return
    commitActiveEdits()
    pushUndoSnapshot()
    const sx = w / deck.widthPt
    const sy = h / deck.heightPt
    deck.widthPt = w
    deck.heightPt = h
    for (const s of deck.slides) {
      for (const el of s.elements) {
        el.x = roundPt(el.x * sx)
        el.y = roundPt(el.y * sy)
        el.width = roundPt(el.width * sx)
        el.height = roundPt(el.height * sy)
      }
      s.dirty = true
    }
    markDeckMutated(true)
    updateZoomLayout()
    renderAll()
  }

  function toggleAaPopover(): void {
    if (aaPopoverEl) {
      closeAaPopover()
      return
    }
    if (!aaBtnEl) return

    const pop = h('div', 'pres-aa-popover')
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', 'Presentation Deck & Export Options')
    pop.dataset.ownKeys = '1'

    // 1. Slide Aspect Ratio
    const ratioGroup = h('div', 'pres-aa-group')
    ratioGroup.append(h('div', 'pres-aa-label', 'Slide Size'))
    const ratioSeg = h('div', 'pres-seg')
    const curAspect = aspectRatioLabel(deck.widthPt, deck.heightPt)
    for (const [lbl, w, hgt] of [
      ['16:9', 960, 540],
      ['16:10', 960, 600],
      ['4:3', 720, 540]
    ] as const) {
      const b = h('button', `pres-seg-btn${curAspect === lbl ? ' is-active' : ''}`, lbl)
      b.type = 'button'
      b.addEventListener('click', () => {
        setDeckAspectRatio(w, hgt)
        for (const c of ratioSeg.children) c.classList.remove('is-active')
        b.classList.add('is-active')
      })
      ratioSeg.append(b)
    }
    ratioGroup.append(ratioSeg)

    // 2. Curated Deck Theme Palettes (Apply to Deck | Current Slide)
    const themeGroup = h('div', 'pres-aa-group')
    const themeHead = h('div', 'pres-aa-head-row')
    themeHead.append(h('span', 'pres-aa-label', 'Deck Theme'))
    const scopeToggle = h('button', 'pres-status-btn', applyThemeScope === 'deck' ? 'Entire Deck' : 'Current Slide')
    scopeToggle.type = 'button'
    scopeToggle.title = 'Toggle whether theme applies to entire deck or current slide'
    scopeToggle.addEventListener('click', () => {
      applyThemeScope = applyThemeScope === 'deck' ? 'slide' : 'deck'
      scopeToggle.textContent = applyThemeScope === 'deck' ? 'Entire Deck' : 'Current Slide'
    })
    themeHead.append(scopeToggle)

    const themeGrid = h('div', 'pres-theme-grid')
    for (const t of DECK_THEMES) {
      const card = h('button', `pres-theme-card${deck.themeId === t.id ? ' is-active' : ''}`)
      card.type = 'button'
      const prev = h('span', 'pres-theme-preview')
      prev.style.backgroundColor = t.background
      const dot = h('span', 'pres-theme-dot')
      dot.style.backgroundColor = t.accent
      prev.append(dot)
      card.append(prev, h('span', '', t.name))
      card.addEventListener('click', () => {
        const prevTheme = getDeckTheme(deck.themeId)
        pushUndoSnapshot()
        if (applyThemeScope === 'deck') {
          deck.themeId = t.id
          for (const s of deck.slides) applyThemeToSlide(s, t, prevTheme)
        } else {
          applyThemeToSlide(activeSlide(), t, prevTheme)
        }
        for (const c of themeGrid.children) c.classList.remove('is-active')
        card.classList.add('is-active')
        markDeckMutated(true)
        renderAll()
      })
      themeGrid.append(card)
    }
    themeGroup.append(themeHead, themeGrid)

    // 3. Zoom Presets & Smart Snap Guides Toggle
    const zoomGroup = h('div', 'pres-aa-group')
    zoomGroup.append(h('div', 'pres-aa-label', 'Canvas Zoom'))
    const zoomSeg = h('div', 'pres-seg')
    for (const [lbl, mode, val] of [
      ['Fit', 'fit', 1],
      ['75%', 'manual', 0.75],
      ['100%', 'manual', 1.0],
      ['150%', 'manual', 1.5]
    ] as const) {
      const isAct =
        mode === 'fit'
          ? zoomMode === 'fit'
          : zoomMode === 'manual' && Math.abs(manualZoom - val) < 0.03
      const b = h('button', `pres-seg-btn${isAct ? ' is-active' : ''}`, lbl)
      b.type = 'button'
      b.addEventListener('click', () => {
        setZoom(mode, val)
        for (const c of zoomSeg.children) c.classList.remove('is-active')
        b.classList.add('is-active')
      })
      zoomSeg.append(b)
    }
    zoomGroup.append(zoomSeg)

    const snapRow = h('label', 'pres-aa-toggle-row')
    const snapInp = document.createElement('input')
    snapInp.type = 'checkbox'
    snapInp.checked = snapEnabled
    snapInp.style.accentColor = 'var(--accent)'
    snapInp.addEventListener('change', () => {
      snapEnabled = snapInp.checked
    })
    snapRow.append(h('span', '', 'Smart alignment & snap guides'), snapInp)

    // 4. Exports
    const actions = h('div', 'pres-aa-actions')
    const addExport = (label: string, ic: IconName, fn: () => void): void => {
      const btn = h('button', 'pres-aa-act-btn')
      btn.type = 'button'
      btn.append(svgIcon(ic, 'ic'), h('span', '', label))
      btn.addEventListener('click', () => {
        closeAaPopover()
        fn()
      })
      actions.append(btn)
    }

    addExport('Export PowerPoint (.pptx)…', 'fileSlide', () => void runExportPptx())
    addExport('Export OpenDocument (.odp)…', 'fileSlide', () => void runExportOdp())
    addExport('Export PDF Deck (.pdf)…', 'filePdf', () => void runExportPdf())
    addExport('Export Current Slide as PNG…', 'image', () => void runExportSlidePng())
    addExport('Export Current Slide as SVG…', 'export', () => void runExportSlideSvg())
    addExport('Export Deck Outline & Notes as Markdown (.md)…', 'fileMd', () => void runExportOutlineMd())

    pop.append(
      ratioGroup,
      themeGroup,
      zoomGroup,
      snapRow,
      h('div', 'pres-aa-sep'),
      actions
    )
    document.body.append(pop)

    const r = aaBtnEl.getBoundingClientRect()
    const popW = 282
    const left = Math.max(10, Math.min(r.right - popW, window.innerWidth - popW - 10))
    const top = Math.min(window.innerHeight - (pop.offsetHeight || 440) - 10, r.bottom + 6)
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(Math.max(8, top))}px`

    aaPopoverEl = pop
    aaBtnEl.setAttribute('aria-expanded', 'true')
    document.addEventListener('mousedown', onOutsideAaDown, true)
    document.addEventListener('keydown', onEscapeAa, true)
  }

  function buildToolbar(toolbarSlot: HTMLElement): void {
    const wrap = h('div', 'pres-toolbar')

    // Item 1: `+ Slide` combo button (+ `▾` layout template picker)
    const addCombo = h('div', 'pres-tb-combo')
    const addMain = h('button', 'pres-tb-combo-main')
    addMain.type = 'button'
    addMain.title = 'Add new slide after current'
    addMain.append(svgIcon('plus', 'ic'), h('span', '', 'Slide'))
    addMain.addEventListener('click', () => addNewSlide('title-content', activeSlideIndex))

    const addCaret = h('button', 'pres-tb-combo-caret')
    addCaret.type = 'button'
    addCaret.title = 'Choose slide layout template'
    addCaret.append(svgIcon('chevronDown', 'ic'))
    addCaret.addEventListener('click', async () => {
      const chosen = await showContextMenu(
        SLIDE_LAYOUTS.map((ly) => ({
          id: ly.id,
          label: ly.label,
          hint: ly.description
        })),
        anchorFromElement(addCombo)
      )
      if (chosen) addNewSlide(chosen as SlideLayoutKind, activeSlideIndex)
    })
    addCombo.append(addMain, addCaret)

    // Item 2: `Present ▸` button (`Mod+Enter`, primary accent tint)
    const presentBtn = h('button', 'ed-tb-btn pres-tb-present')
    presentBtn.type = 'button'
    presentBtn.title = 'Present from current slide (Ctrl+Enter · F5 from start)'
    presentBtn.append(svgIcon('play', 'ic'), h('span', '', 'Present'))
    presentBtn.addEventListener('click', () => startPresentation(false))

    // Item 3: `Notes` icon toggle
    const notesBtn = h('button', 'ed-tb-btn pres-tb-icon')
    notesBtn.type = 'button'
    notesBtn.title = 'Toggle Speaker Notes'
    notesBtn.setAttribute('aria-pressed', String(notesOpen))
    notesBtn.append(svgIcon('comment', 'ic'))
    notesBtn.addEventListener('click', toggleNotesPane)
    notesToggleBtnEl = notesBtn

    // Item 4: `Slides` Rail icon toggle + `Aa` Deck & Export Popover
    const railBtn = h('button', 'ed-tb-btn pres-tb-icon')
    railBtn.type = 'button'
    railBtn.title = 'Toggle Slides & Outline Rail'
    railBtn.setAttribute('aria-pressed', String(railOpen))
    railBtn.append(svgIcon('columns', 'ic'))
    railBtn.addEventListener('click', () => {
      railOpen = !railOpen
      syncRailVisibility()
      requestAnimationFrame(updateZoomLayout)
    })
    railToggleBtnEl = railBtn

    const aaBtn = h('button', 'ed-tb-btn pres-aa-btn', 'Aa')
    aaBtn.type = 'button'
    aaBtn.title = 'Deck theme, aspect ratio, zoom & export'
    aaBtn.setAttribute('aria-haspopup', 'dialog')
    aaBtn.setAttribute('aria-expanded', 'false')
    aaBtn.addEventListener('click', toggleAaPopover)
    aaBtnEl = aaBtn

    wrap.append(addCombo, presentBtn, notesBtn, railBtn, aaBtn)
    toolbarSlot.replaceChildren(wrap)
  }

  function buildStatusBar(statusSlot: HTMLElement): void {
    const bar = h('div', 'pres-status')
    const left = h('div', 'pres-status-left')
    const right = h('div', 'pres-status-right')

    statusSlideEl = h('span', 'pres-status-item')
    statusGeomEl = h('span', 'pres-status-item pres-status-geom')
    left.append(statusSlideEl, statusGeomEl)

    statusAspectBtnEl = h('button', 'pres-status-item pres-status-btn')
    statusAspectBtnEl.type = 'button'
    statusAspectBtnEl.title = 'Slide aspect ratio (click to configure)'
    statusAspectBtnEl.addEventListener('click', toggleAaPopover)

    statusZoomBtnEl = h('button', 'pres-status-item pres-status-btn')
    statusZoomBtnEl.type = 'button'
    statusZoomBtnEl.title = 'Click to toggle Fit / 100% zoom'
    statusZoomBtnEl.addEventListener('click', () => {
      if (zoomMode === 'fit') setZoom('manual', 1)
      else setZoom('fit', 1)
    })

    statusFormatEl = h('span', 'pres-status-item pres-status-badge')
    right.append(statusAspectBtnEl, statusZoomBtnEl, statusFormatEl)

    bar.append(left, right)
    statusSlot.replaceChildren(bar)
    renderStatusBar()
  }

  function renderStatusBar(): void {
    if (!statusSlideEl || !statusGeomEl || !statusAspectBtnEl || !statusZoomBtnEl || !statusFormatEl) {
      return
    }
    const slide = activeSlide()
    statusSlideEl.textContent =
      `Slide ${activeSlideIndex + 1} of ${deck.slides.length}` + (slide.hidden ? ' (Hidden)' : '')

    const sel = selectedElements()
    if (sel.length === 1) {
      const e = sel[0]
      const rotStr = e.rotation ? ` · ${Math.round(e.rotation)}°` : ''
      statusGeomEl.textContent = `x: ${Math.round(e.x)}, y: ${Math.round(e.y)} · ${Math.round(e.width)} × ${Math.round(e.height)} pt${rotStr}`
    } else if (sel.length > 1) {
      const b = boundingBoxOf(sel)
      statusGeomEl.textContent = b
        ? `${sel.length} objects · ${Math.round(b.width)} × ${Math.round(b.height)} pt`
        : `${sel.length} objects`
    } else if (slide.notes.trim()) {
      const wc = countWords(slide.notes)
      statusGeomEl.textContent = `Notes: ${wc} ${wc === 1 ? 'word' : 'words'}`
    } else {
      statusGeomEl.textContent = `${slide.elements.length} ${slide.elements.length === 1 ? 'object' : 'objects'}`
    }

    statusAspectBtnEl.textContent = aspectRatioLabel(deck.widthPt, deck.heightPt)
    const pct = Math.round(effectiveScale * 100)
    statusZoomBtnEl.textContent = zoomMode === 'fit' ? `Fit · ${pct}%` : `${pct}%`
    statusFormatEl.textContent = currentExt().toUpperCase()
  }

  function renderAll(): void {
    renderLegacyBanner()
    renderStudioBar()
    renderStage()
    renderNotesPane()
    renderRail()
    renderStatusBar()
    if (searchOpen) runDeckSearch()
  }

  // ---------------------------------------------------------------------------
  // Keyboard Shortcuts on Root Studio Surface
  // ---------------------------------------------------------------------------

  function wireRootKeyboard(root: HTMLElement): void {
    root.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        // Still allow F5 / Mod+Enter / Mod+F from notes textarea
        if (e.key === 'F5') {
          e.preventDefault()
          startPresentation(true)
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault()
          startPresentation(false)
        } else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
          e.preventDefault()
          openSearchBar()
        }
        return
      }

      const mod = e.ctrlKey || e.metaKey
      const key = e.key

      if (key === 'F5') {
        e.preventDefault()
        startPresentation(true)
        return
      }
      if (mod && key === 'Enter') {
        e.preventDefault()
        startPresentation(false)
        return
      }
      if (mod && (key === 'f' || key === 'F')) {
        e.preventDefault()
        openSearchBar()
        return
      }
      if (mod && (key === 'z' || key === 'Z')) {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
        return
      }
      if (mod && (key === 'y' || key === 'Y')) {
        e.preventDefault()
        redo()
        return
      }
      if (mod && (key === 'd' || key === 'D')) {
        e.preventDefault()
        duplicateSelectedOrSlide()
        return
      }
      if (mod && (key === 'c' || key === 'C')) {
        e.preventDefault()
        copySelection()
        return
      }
      if (mod && (key === 'x' || key === 'X')) {
        e.preventDefault()
        cutSelection()
        return
      }
      if (mod && (key === 'v' || key === 'V')) {
        e.preventDefault()
        void pasteFromClipboard()
        return
      }
      if (mod && (key === 'a' || key === 'A')) {
        e.preventDefault()
        setSelection(activeSlide().elements.map((el) => el.id))
        return
      }
      if (mod && (key === 'g' || key === 'G')) {
        e.preventDefault()
        if (e.shiftKey) ungroupSelected()
        else groupSelected()
        return
      }
      if (mod && (key === ']' || e.code === 'BracketRight')) {
        e.preventDefault()
        reorderLayer(e.shiftKey ? 'front' : 'forward')
        return
      }
      if (mod && (key === '[' || e.code === 'BracketLeft')) {
        e.preventDefault()
        reorderLayer(e.shiftKey ? 'back' : 'backward')
        return
      }

      if (!mod && !e.altKey) {
        if (key === 'Escape') {
          if (searchOpen) {
            e.preventDefault()
            closeSearchBar()
          } else if (activeTool !== 'select') {
            e.preventDefault()
            activeTool = 'select'
            renderStudioBar()
          } else if (selectedIds.size > 0) {
            e.preventDefault()
            setSelection([])
          }
          return
        }
        if (key === 'v' || key === 'V') {
          e.preventDefault()
          activeTool = 'select'
          renderStudioBar()
          return
        }
        if (key === 't' || key === 'T') {
          e.preventDefault()
          activeTool = 'text'
          renderStudioBar()
          return
        }
        if (key === 'r' || key === 'R') {
          e.preventDefault()
          activeTool = 'shape'
          renderStudioBar()
          return
        }
        if (key === 'l' || key === 'L') {
          e.preventDefault()
          activeTool = 'line'
          renderStudioBar()
          return
        }
        if (key === 'Enter' && selectedIds.size === 1) {
          const single = selectedElements()[0]
          if (single && (single.type === 'text' || (single.type === 'shape' && single.shapeKind !== 'line'))) {
            e.preventDefault()
            beginInlineTextEdit(single.id, false)
            return
          }
          if (single && single.type === 'chart') {
            e.preventDefault()
            openChartEditorForSelected()
            return
          }
        }
        if (key === 'Delete' || key === 'Backspace') {
          if (selectedIds.size > 0) {
            e.preventDefault()
            deleteSelectedElements()
          }
          return
        }
        if (key === 'PageDown') {
          e.preventDefault()
          selectSlide(activeSlideIndex + 1)
          return
        }
        if (key === 'PageUp') {
          e.preventDefault()
          selectSlide(activeSlideIndex - 1)
          return
        }
        if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
          if (selectedIds.size > 0) {
            e.preventDefault()
            const step = e.shiftKey ? 10 : 1
            const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0
            const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0
            pushUndoSnapshot()
            for (const el of selectedElements()) {
              el.x = roundPt(el.x + dx)
              el.y = roundPt(el.y + dy)
            }
            markDeckMutated(true)
            renderStage()
            renderRail()
            renderStatusBar()
          } else if (key === 'ArrowUp') {
            e.preventDefault()
            selectSlide(activeSlideIndex - 1)
          } else if (key === 'ArrowDown') {
            e.preventDefault()
            selectSlide(activeSlideIndex + 1)
          }
        }
      }
    })

    // Browser paste event fallback for pasted image files
    root.addEventListener('paste', (e) => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return
      }
      const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'))
      if (files.length > 0) {
        e.preventDefault()
        for (const f of files) {
          void f.arrayBuffer().then((ab) => {
            void insertImageFromBytes(new Uint8Array(ab), f.type || 'image/png', f.name)
          })
        }
      }
    })
  }

  // ---------------------------------------------------------------------------
  // EditorModeInstance Lifecycle Methods
  // ---------------------------------------------------------------------------

  function mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
    unmount()
    slots = nextSlots

    const root = h('div', 'pres-root')
    root.tabIndex = 0

    // Calm Legacy .ppt Notice Banner
    const banner = h('div', 'pres-legacy-banner')
    banner.hidden = !isLegacyPptDoc()
    const saveCopyBtn = h('button', 'pres-legacy-save-btn', 'Save as .pptx')
    saveCopyBtn.type = 'button'
    saveCopyBtn.addEventListener('click', () => void ctx.requestSave({ saveAs: true }))
    banner.append(
      svgIcon('info', 'ic'),
      h(
        'span',
        'pres-legacy-msg',
        'Legacy PowerPoint 97-2003 (.ppt) — saving writes a modern .pptx copy'
      ),
      saveCopyBtn
    )

    // Studio Creation Dock + Dynamic Contextual Inspector Bar
    const studioBar = h('div', 'pres-studio-bar')

    // Main Split (Canvas Viewport + Collapsible Speaker Notes Split Pane)
    const mainSplit = h('div', 'pres-main-split')

    // Floating Deck-Wide Search Panel (`Mod+F`)
    const searchPanel = h('div', 'pres-search-panel')
    searchPanel.hidden = !searchOpen
    searchPanel.dataset.ownKeys = '1'
    const sTop = h('div', 'pres-search-top')
    const sInp = h('input', 'pres-search-input')
    sInp.type = 'text'
    sInp.placeholder = 'Find across all slides & notes…'
    sInp.value = searchQuery
    const sCount = h('span', 'pres-search-count')
    const sPrev = h('button', 'pres-icon-btn')
    sPrev.type = 'button'
    sPrev.title = 'Previous match (Shift+Enter)'
    sPrev.append(svgIcon('chevronUp', 'ic'))
    sPrev.addEventListener('click', () => jumpToSearchMatch(activeSearchMatchIdx - 1))

    const sNext = h('button', 'pres-icon-btn')
    sNext.type = 'button'
    sNext.title = 'Next match (Enter)'
    sNext.append(svgIcon('chevronDown', 'ic'))
    sNext.addEventListener('click', () => jumpToSearchMatch(activeSearchMatchIdx + 1))

    const sClose = h('button', 'pres-icon-btn')
    sClose.type = 'button'
    sClose.title = 'Close search (Esc)'
    sClose.append(svgIcon('close', 'ic'))
    sClose.addEventListener('click', closeSearchBar)

    sInp.addEventListener('input', () => {
      searchQuery = sInp.value
      runDeckSearch()
    })
    sInp.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeSearchBar()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        jumpToSearchMatch(activeSearchMatchIdx + (e.shiftKey ? -1 : 1))
      }
    })
    sTop.append(svgIcon('search', 'ic'), sInp, sCount, sPrev, sNext, sClose)
    const sResults = h('div', 'pres-search-results')
    searchPanel.append(sTop, sResults)

    // Canvas Viewport & Scaled Stage
    const viewport = h('div', 'pres-canvas-viewport')
    const inner = h('div', 'pres-canvas-inner')
    const stageWrap = h('div', 'pres-stage-wrapper')
    const slideSurface = h('div', 'pres-slide-surface')
    const overlayLayer = h('div', 'pres-overlay-layer')
    stageWrap.append(slideSurface, overlayLayer)
    inner.append(stageWrap)
    viewport.append(inner)

    // Collapsible Speaker Notes Pane
    const notesSash = h('div', 'pres-notes-sash')
    notesSash.hidden = !notesOpen
    wireNotesSash(notesSash)

    const notesPane = h('div', 'pres-notes-pane')
    notesPane.hidden = !notesOpen
    const notesHead = h('div', 'pres-notes-head')
    const notesTitleLeft = h('span', '', 'Speaker Notes')
    const notesRightWrap = h('div', 'pres-dock-group')
    const notesWcSpan = h('span', 'pres-insp-label', '')
    const notesHideBtn = h('button', 'pres-icon-btn')
    notesHideBtn.type = 'button'
    notesHideBtn.title = 'Hide Speaker Notes'
    notesHideBtn.append(svgIcon('close', 'ic'))
    notesHideBtn.addEventListener('click', toggleNotesPane)
    notesRightWrap.append(notesWcSpan, notesHideBtn)
    notesHead.append(notesTitleLeft, notesRightWrap)

    const notesTa = h('textarea', 'pres-notes-textarea')
    notesTa.dataset.ownKeys = '1'
    notesTa.placeholder = 'Add speaker notes for this slide…'
    let notesUndoPushedForSlide: string | null = null
    notesTa.addEventListener('focus', () => {
      notesUndoPushedForSlide = null
    })
    notesTa.addEventListener('input', () => {
      const s = activeSlide()
      if (notesUndoPushedForSlide !== s.id) {
        pushUndoSnapshot()
        notesUndoPushedForSlide = s.id
      }
      s.notes = notesTa.value
      markDeckMutated(true)
      if (notesWordCountHeaderEl) {
        const wc = countWords(s.notes)
        notesWordCountHeaderEl.textContent = wc > 0 ? `${wc} words` : 'Synced to slide notes'
      }
      renderStatusBar()
    })
    notesTa.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault()
        e.stopPropagation()
        void ctx.requestSave()
      }
    })
    notesPane.append(notesHead, notesTa)

    mainSplit.append(searchPanel, viewport, notesSash, notesPane)
    root.append(banner, studioBar, mainSplit)

    // OS Image Drag-Drop custom event forwarded from main.ts (`.pres-root`)
    root.addEventListener('byndery:drop-image', (ev) => {
      const detail = (ev as CustomEvent<{ path?: string; paths?: string[]; x?: number; y?: number }>).detail
      const rawPaths = detail?.paths ?? (detail?.path ? [detail.path] : [])
      if (rawPaths.length === 0) return
      const pt =
        detail && typeof detail.x === 'number' && typeof detail.y === 'number'
          ? clientToSlidePt(detail.x, detail.y)
          : { x: deck.widthPt / 2, y: deck.heightPt / 2 }
      rawPaths.forEach((p, idx) => {
        void api.fs
          .readBytes(p)
          .then((bytes) =>
            insertImageFromBytes(bytes, mimeFromPath(p), basename(p), {
              x: pt.x + idx * 24,
              y: pt.y + idx * 24
            })
          )
          .catch((err) => ctx.notify(`Could not insert image: ${String(err)}`, 'error'))
      })
    })

    wireStagePointerInteractions(viewport)
    wireRootKeyboard(root)

    host.replaceChildren(root)

    rootEl = root
    legacyBannerEl = banner
    studioBarEl = studioBar
    viewportEl = viewport
    stageWrapperEl = stageWrap
    slideSurfaceEl = slideSurface
    overlayLayerEl = overlayLayer
    searchPanelEl = searchPanel
    searchInputEl = sInp
    searchCountEl = sCount
    searchResultsEl = sResults
    notesSashEl = notesSash
    notesPaneEl = notesPane
    notesTextareaEl = notesTa
    notesWordCountHeaderEl = notesWcSpan

    buildToolbar(nextSlots.toolbar)
    buildStatusBar(nextSlots.status)
    syncRailVisibility()

    if (typeof ResizeObserver !== 'undefined') {
      viewportResizeObserver = new ResizeObserver(() => {
        if (!disposed) updateZoomLayout()
      })
      viewportResizeObserver.observe(viewport)
    }

    updateZoomLayout()
    renderAll()

    if (!initialLoaded) {
      void loadDeckFromDocument()
    }
  }

  function unmount(): void {
    commitActiveEdits()
    closeAaPopover()
    closeActiveChartEditor?.()
    closeActiveChartEditor = null
    activePresenter?.close()
    activePresenter = null

    if (viewportResizeObserver) {
      viewportResizeObserver.disconnect()
      viewportResizeObserver = null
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
    studioBarEl = null
    viewportEl = null
    stageWrapperEl = null
    slideSurfaceEl = null
    overlayLayerEl = null
    searchPanelEl = null
    searchInputEl = null
    searchCountEl = null
    searchResultsEl = null
    notesSashEl = null
    notesPaneEl = null
    notesTextareaEl = null
    notesWordCountHeaderEl = null
    notesToggleBtnEl = null
    railToggleBtnEl = null
    aaBtnEl = null
    railRootEl = null
    railListEl = null
    railSlidesTabBtn = null
    railOutlineTabBtn = null
    statusSlideEl = null
    statusGeomEl = null
    statusAspectBtnEl = null
    statusZoomBtnEl = null
    statusFormatEl = null
  }

  function stashState(): StashedPresentationState {
    commitActiveEdits()
    return {
      deck,
      isDirty,
      activeSlideIndex,
      selectedIds: [...selectedIds],
      zoomMode,
      manualZoom,
      snapEnabled,
      notesOpen,
      notesHeight,
      railOpen,
      railTab,
      activeShapeKind,
      undoStack,
      redoStack
    }
  }

  function restoreState(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const s = raw as Partial<StashedPresentationState>
    if (s.deck && Array.isArray(s.deck.slides)) {
      deck = s.deck
      initialLoaded = true
    }
    if (typeof s.isDirty === 'boolean') isDirty = s.isDirty
    if (typeof s.activeSlideIndex === 'number') activeSlideIndex = s.activeSlideIndex
    if (Array.isArray(s.selectedIds)) {
      selectedIds.clear()
      for (const id of s.selectedIds) selectedIds.add(id)
    }
    if (s.zoomMode === 'fit' || s.zoomMode === 'manual') zoomMode = s.zoomMode
    if (typeof s.manualZoom === 'number') manualZoom = s.manualZoom
    if (typeof s.snapEnabled === 'boolean') snapEnabled = s.snapEnabled
    if (typeof s.notesOpen === 'boolean') notesOpen = s.notesOpen
    if (typeof s.notesHeight === 'number') notesHeight = s.notesHeight
    if (typeof s.railOpen === 'boolean') railOpen = s.railOpen
    if (s.railTab === 'slides' || s.railTab === 'outline') railTab = s.railTab
    if (s.activeShapeKind) activeShapeKind = s.activeShapeKind
    if (Array.isArray(s.undoStack)) undoStack = s.undoStack
    if (Array.isArray(s.redoStack)) redoStack = s.redoStack

    if (rootEl) {
      syncRailVisibility()
      updateZoomLayout()
      renderAll()
    }
  }

  function getText(): string {
    commitActiveEdits()
    return serializeDeckOutlineToMarkdown(deck, baseStem())
  }

  function applyExternalChange(_text: string): void {
    // Binary mode uses applyExternalBytes
  }

  function markSaved(): void {
    isDirty = false
    const ext = currentExt()
    if (ext === 'odp') {
      deck.format = 'odp'
      deck.originalZip = undefined
      for (const s of deck.slides) s.dirty = false
    } else if (ext !== 'ppt') {
      deck.format = 'pptx'
      if (ctx.doc.bytes && ctx.doc.bytes.byteLength > 0) {
        syncSavedPptxZipTracking(deck, ctx.doc.bytes)
      } else {
        for (const s of deck.slides) s.dirty = false
      }
    }
    renderLegacyBanner()
    renderStatusBar()
  }

  async function serializeBytes(targetExt?: string): Promise<Uint8Array> {
    commitActiveEdits()
    const ext = (targetExt || currentExt()).replace(/^\./, '').toLowerCase()
    if (ext === 'odp') {
      return serializeOdpBytes(deck)
    }
    if (ext === 'pdf') {
      return await exportDeckToPdfBytes(deck)
    }
    return serializePptxBytes(deck, { forceFreshPackage: deck.format !== 'pptx' })
  }

  function preferredSaveExtension(): string | null {
    return isLegacyPptDoc() ? 'pptx' : null
  }

  async function applyExternalBytes(bytes: Uint8Array): Promise<void> {
    commitActiveEdits()
    await loadDeckFromDocument(bytes)
  }

  function getAgentReference(relPath: string): string | null {
    const quotedRel = relPath.includes(' ') ? `"${relPath}"` : relPath
    return `@${quotedRel}#slide${activeSlideIndex + 1}`
  }

  function focus(): void {
    rootEl?.focus({ preventScroll: true })
  }

  function goto(line: number): void {
    // Treat `line` as 1-based slide index so `@deck.pptx:4` / `:4` jumps straight to Slide 4
    const targetIdx = Math.max(0, Math.min(deck.slides.length - 1, Math.floor(line) - 1))
    selectSlide(targetIdx)
  }

  function getSelectionRange(): SelectionRangeInfo | null {
    const md = serializeSlideToMarkdown(activeSlide(), activeSlideIndex)
    const lineCount = md.split('\n').length
    return {
      startLine: activeSlideIndex + 1,
      endLine: activeSlideIndex + 1,
      startCol: 1,
      endCol: lineCount,
      text: md,
      isEmpty: false
    }
  }

  function configure(nextSettings: EditorSettings, nextDark: boolean): void {
    settings = { ...nextSettings }
    dark = nextDark
    // Keep TypeScript strict mode satisfied while keeping live settings/dark accessible
    void settings
    void dark
  }

  function handleAction(actionId: string): boolean {
    switch (actionId) {
      case 'editor.find':
      case 'presentation.find':
        openSearchBar()
        return true
      case 'zoom.in':
      case 'editor.zoomIn':
      case 'presentation.zoomIn':
        setZoom('manual', Math.round(Math.min(2.0, effectiveScale + 0.1) * 100) / 100)
        return true
      case 'zoom.out':
      case 'editor.zoomOut':
      case 'presentation.zoomOut':
        setZoom('manual', Math.round(Math.max(0.5, effectiveScale - 0.1) * 100) / 100)
        return true
      case 'zoom.reset':
      case 'editor.zoomReset':
      case 'presentation.zoomReset':
        setZoom('fit', 1)
        return true
      case 'presentation.presentStart':
        startPresentation(true)
        return true
      case 'presentation.presentCurrent':
        startPresentation(false)
        return true
      case 'presentation.newSlide':
        addNewSlide('title-content', activeSlideIndex)
        return true
      case 'presentation.duplicateSlide':
        duplicateSlideAt(activeSlideIndex)
        return true
      case 'presentation.toggleNotes':
        toggleNotesPane()
        return true
      case 'presentation.toggleRail':
        railOpen = !railOpen
        syncRailVisibility()
        requestAnimationFrame(updateZoomLayout)
        return true
      case 'presentation.exportPdf':
        void runExportPdf()
        return true
      case 'presentation.exportPptx':
        void runExportPptx()
        return true
      case 'presentation.exportOdp':
        void runExportOdp()
        return true
      default:
        return false
    }
  }

  function getCommands(): ModeCommand[] {
    return [
      {
        id: 'presentation.presentCurrent',
        label: 'Presentation: Present from Current Slide',
        category: 'Presentation',
        shortcut: 'Mod+Enter',
        run: () => startPresentation(false)
      },
      {
        id: 'presentation.presentStart',
        label: 'Presentation: Present from Start',
        category: 'Presentation',
        shortcut: 'F5',
        run: () => startPresentation(true)
      },
      {
        id: 'presentation.newSlide',
        label: 'Presentation: New Slide',
        category: 'Presentation',
        run: () => addNewSlide('title-content', activeSlideIndex)
      },
      {
        id: 'presentation.duplicateSlide',
        label: 'Presentation: Duplicate Current Slide',
        category: 'Presentation',
        shortcut: 'Mod+D',
        run: () => duplicateSlideAt(activeSlideIndex)
      },
      {
        id: 'presentation.toggleHideSlide',
        label: activeSlide().hidden
          ? 'Presentation: Show Current Slide'
          : 'Presentation: Hide Current Slide',
        category: 'Presentation',
        run: () => toggleHideSlide(activeSlideIndex)
      },
      {
        id: 'presentation.find',
        label: 'Presentation: Find Across Slides & Speaker Notes',
        category: 'Presentation',
        shortcut: 'Mod+F',
        run: openSearchBar
      },
      {
        id: 'presentation.toggleNotes',
        label: notesOpen
          ? 'Presentation: Hide Speaker Notes'
          : 'Presentation: Show Speaker Notes',
        category: 'Presentation',
        run: toggleNotesPane
      },
      {
        id: 'presentation.toggleRail',
        label: railOpen
          ? 'Presentation: Hide Slides & Outline Panel'
          : 'Presentation: Show Slides & Outline Panel',
        category: 'Presentation',
        run: () => void handleAction('presentation.toggleRail')
      },
      {
        id: 'presentation.exportPptx',
        label: 'Presentation: Export PowerPoint (.pptx)…',
        category: 'Presentation',
        run: () => void runExportPptx()
      },
      {
        id: 'presentation.exportOdp',
        label: 'Presentation: Export OpenDocument (.odp)…',
        category: 'Presentation',
        run: () => void runExportOdp()
      },
      {
        id: 'presentation.exportPdf',
        label: 'Presentation: Export PDF Deck (.pdf)…',
        category: 'Presentation',
        run: () => void runExportPdf()
      },
      {
        id: 'presentation.exportPng',
        label: 'Presentation: Export Current Slide as PNG…',
        category: 'Presentation',
        run: () => void runExportSlidePng()
      },
      {
        id: 'presentation.exportSvg',
        label: 'Presentation: Export Current Slide as SVG…',
        category: 'Presentation',
        run: () => void runExportSlideSvg()
      },
      {
        id: 'presentation.exportMarkdown',
        label: 'Presentation: Export Deck Outline & Notes as Markdown (.md)…',
        category: 'Presentation',
        run: () => void runExportOutlineMd()
      }
    ]
  }

  function dispose(): void {
    disposed = true
    unmount()
  }

  return {
    modeId: 'presentation',
    mount,
    unmount,
    stashState,
    restoreState,
    getText,
    applyExternalChange,
    markSaved,
    serializeBytes,
    preferredSaveExtension,
    applyExternalBytes,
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

export const presentationMode: EditorModeContribution = {
  id: 'presentation',
  label: 'Presentation',
  kind: 'binary',
  priority: 120,
  matches: (_path, ext) => /^(pptx|pptm|ppsx|potx|ppt|odp)$/i.test(ext),
  load: async () => createPresentationMode
}
