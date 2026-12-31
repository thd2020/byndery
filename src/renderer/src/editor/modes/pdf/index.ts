// Full-blown PDF Viewer, AcroForm Filler, Markup Annotator & Page Surgery Studio for byndery.
// Powered by PDF.js (4.10.38 virtualized HiDPI canvas + crisp TextLayer) and
// @cantoo/pdf-lib (2.11.1 lossless Ctrl+S serialization, form filling, and structural surgery).

import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist'
import { formatPercent, t } from '../../../../../shared/i18n/index.ts'
import { basename, relativeFrom } from '../../../../../shared/paths'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { anchorFromElement, showContextMenu, type RichMenuItem } from '../../../context-menu'
import { svgIcon, type IconName } from '../../../icons'
import type {
  EditorModeContribution,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes'
import {
  clamp01,
  computeStrokeBounds,
  displayedPageSizePt,
  effectivePageRotation,
  intrinsicToVisualPoint,
  intrinsicToVisualRect,
  mergeClientRectsOnLines,
  normalizeRotation,
  pdfRectToVisualNormalized,
  smoothInkSvgPath,
  visualToIntrinsicPoint,
  visualToIntrinsicRect,
  type PdfBox
} from './coords.ts'
import { PdfHistoryManager, cloneAnnotation } from './history.ts'
import './pdf.css'
import { PdfRailPanel, type PdfRailTab } from './rail.ts'
import {
  browserCanvasRasterizeText,
  extractPagesToNewPdf,
  serializePdfDocument
} from './serializer.ts'
import {
  SignaturePadPopover,
  measureImageBytesAspect,
  type StampPayload
} from './signature-pad.ts'
import {
  buildAgentReference,
  buildCitationSnippet,
  cleanPdfExtractedText,
  countPdfWords,
  findSearchMatchesInPageText,
  formatAnnotationsAsMarkdown,
  formatFullTextAsMarkdown,
  formatPageDimensionsLabel
} from './text-utils.ts'
import {
  INK_COLOR_ORDER,
  MARKUP_COLOR_ORDER,
  PDF_INK_COLORS,
  PDF_MARKUP_COLORS,
  type AcroFieldValue,
  type AnnotationTool,
  type InkColorId,
  type MarkupColorId,
  type NormalizedPoint,
  type NormalizedRect,
  type PageRotation,
  type PdfAnnotation,
  type PdfJumpLocation,
  type PdfLayoutMode,
  type PdfOutlineNode,
  type PdfPageDescriptor,
  type PdfReadingTheme,
  type PdfSearchMatch
} from './types.ts'

const PDF_TO_CSS_UNITS = 96 / 72
const MIN_ZOOM = 0.5
const MAX_ZOOM = 4.0
const SVG_NS = 'http://www.w3.org/2000/svg'

let pdfWorkerConfigured = false

function ensurePdfWorker(): void {
  if (pdfWorkerConfigured) return
  pdfWorkerConfigured = true
  try {
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.mjs',
      import.meta.url
    ).toString()
  } catch {
    // Non-Vite environment fallback.
  }
}

interface PageTextSpanMeta {
  el: HTMLElement
  start: number
  end: number
}

interface PageSlotRuntime {
  pageIndex: number
  desc: PdfPageDescriptor
  slotEl: HTMLDivElement
  canvasWrapEl: HTMLDivElement
  canvasEl: HTMLCanvasElement | null
  placeholderEl: HTMLDivElement
  searchLayerEl: HTMLDivElement
  textLayerEl: HTMLDivElement
  textLayer: pdfjsLib.TextLayer | null
  textSpans: PageTextSpanMeta[]
  normalizedText: string
  linkLayerEl: HTMLDivElement
  formLayerEl: HTMLDivElement
  annotSvgEl: SVGSVGElement
  annotDomEl: HTMLDivElement
  renderTask: RenderTask | null
  renderedKey: string
  widgetsRenderedKey: string
  isIntersecting: boolean
  cssWidth: number
  cssHeight: number
  viewportScale: number
}

interface StashedPdfState {
  readingTheme: PdfReadingTheme
  layoutMode: PdfLayoutMode
  zoomMode: 'fit-width' | 'fit-page' | 'custom'
  customZoom: number
  currentPageIndex: number
  scrollTop: number
  scrollLeft: number
  railOpen: boolean
  railTab: PdfRailTab
  annotateOpen: boolean
  activeTool: AnnotationTool
  markupColor: MarkupColorId
  inkColor: InkColorId
  freeTextSizePt: number
  inkStrokeWidthPt: number
  password?: string
  mergedSources: Array<[string, Uint8Array]>
  savedStamps: StampPayload[]
  historyData: ReturnType<PdfHistoryManager['exportState']>
}

let uidCounter = 1
function nextUid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${(uidCounter++).toString(36)}`
}

function pdfColorLabel(cid: InkColorId): string {
  switch (cid) {
    case 'ink':
      return t('modes.pdf.color.ink')
    case 'yellow':
      return t('modes.pdf.color.yellow')
    case 'mint':
      return t('modes.pdf.color.mint')
    case 'sky':
      return t('modes.pdf.color.sky')
    case 'coral':
      return t('modes.pdf.color.coral')
    case 'violet':
      return t('modes.pdf.color.violet')
  }
}

export function createPdfMode(ctx: ModeHostContext): EditorModeInstance {
  ensurePdfWorker()

  let dark = ctx.isDark()
  let readingTheme: PdfReadingTheme = dark ? 'dark' : 'paper'
  let userPickedTheme = false
  let layoutMode: PdfLayoutMode = 'continuous'
  let zoomMode: 'fit-width' | 'fit-page' | 'custom' = 'fit-width'
  let customZoom = 1.0 // 1.0 = 100% (viewport scale = 1.0 * PDF_TO_CSS_UNITS)
  let effectiveZoom = 1.0

  let railOpen = false
  let railTab: PdfRailTab = 'pages'
  let annotateOpen = false
  let activeTool: AnnotationTool = 'select'
  let markupColor: MarkupColorId = 'yellow'
  let inkColor: InkColorId = 'ink'
  let freeTextSizePt = 14
  let inkStrokeWidthPt = 2.2

  let currentPageIndex = 0
  let savedScrollTop = 0
  let savedScrollLeft = 0
  let pendingGotoPage: number | null = null
  let disposed = false

  // Raw bytes & PDF.js document proxies (ALWAYS pass cloned slices into PDF.js!)
  let originalBytes: Uint8Array = ctx.doc.bytes ? ctx.doc.bytes.slice() : new Uint8Array(0)
  let loadedBinaryRev = -1
  let unlockedPassword: string | undefined
  let mainPdfDoc: PDFDocumentProxy | null = null
  let mainLoadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null
  const mergedPdfBytes = new Map<string, Uint8Array>()
  const mergedPdfDocs = new Map<string, Promise<PDFDocumentProxy>>()
  const origPageIndexByRef = new Map<string, number>()

  // Undo/Redo Studio State
  const history = new PdfHistoryManager({
    pages: [],
    annotations: [],
    formValues: {}
  })
  const baselineFormValues: Record<string, AcroFieldValue> = {}

  // Stamps & Signatures
  const savedStamps: StampPayload[] = []
  let armedStamp: StampPayload | null = null
  let selectedAnnotId: string | null = null

  // Selection & Citation tracking
  let selectedPassageText = ''
  let selectionStartPage = 1
  let selectionEndPage = 1

  // In-PDF Jump History (`Alt+Left` / `Alt+Right`)
  const jumpBackStack: PdfJumpLocation[] = []
  const jumpForwardStack: PdfJumpLocation[] = []
  let backPillTimer: number | null = null

  // Full-Document Search (`Mod+F`)
  let searchOpen = false
  let searchQuery = ''
  let searchMatches: PdfSearchMatch[] = []
  let activeSearchMatchIdx = -1
  const indexedPageTexts = new Map<string, string>()
  let searchIndexJobSeq = 0

  //Outline tree
  let outlineNodes: PdfOutlineNode[] = []

  // Live DOM & Controllers
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let scrollerEl: HTMLDivElement | null = null
  let stageEl: HTMLDivElement | null = null
  let stateOverlayEl: HTMLDivElement | null = null
  let annotBarEl: HTMLDivElement | null = null
  let searchBarEl: HTMLDivElement | null = null
  let searchInputEl: HTMLInputElement | null = null
  let searchCountEl: HTMLSpanElement | null = null
  let searchPrevBtnEl: HTMLButtonElement | null = null
  let searchNextBtnEl: HTMLButtonElement | null = null
  let searchCloseBtnEl: HTMLButtonElement | null = null
  let backPillEl: HTMLButtonElement | null = null
  let backPillLabelEl: HTMLSpanElement | null = null
  let backPillPageNumber: number | null = null
  let railPanel: PdfRailPanel | null = null
  let sigPopover: SignaturePadPopover | null = null
  let aaPopoverEl: HTMLDivElement | null = null
  let notePopoverEl: HTMLDivElement | null = null
  let notePopoverCleanup: (() => void) | null = null
  let notePopoverRefs: {
    isNote: boolean
    titleEl: HTMLSpanElement
    delBtn: HTMLButtonElement
    closeBtn: HTMLButtonElement
    ta: HTMLTextAreaElement
  } | null = null
  let overlayState:
    | { kind: 'none' }
    | { kind: 'password'; incorrect: boolean }
    | { kind: 'empty' }
    | { kind: 'openError'; detail: string } = { kind: 'none' }

  // Toolbar & Status bar DOM refs
  let prevPageBtn: HTMLButtonElement | null = null
  let nextPageBtn: HTMLButtonElement | null = null
  let pageInputEl: HTMLInputElement | null = null
  let pageTotalEl: HTMLSpanElement | null = null
  let zoomBtnEl: HTMLButtonElement | null = null
  let annotateBtnEl: HTMLButtonElement | null = null
  let railBtnEl: HTMLButtonElement | null = null
  let railBadgeEl: HTMLSpanElement | null = null
  let aaBtnEl: HTMLButtonElement | null = null

  let statusLeftEl: HTMLSpanElement | null = null
  let statusPageEl: HTMLSpanElement | null = null
  let statusThemeBtn: HTMLButtonElement | null = null
  let statusZoomBtn: HTMLButtonElement | null = null

  // Virtualization & observers
  let pageSlots: PageSlotRuntime[] = []
  let pageObserver: IntersectionObserver | null = null
  let scrollerResizeObserver: ResizeObserver | null = null
  let zoomRasterTimer: number | null = null
  let scrollRaf: number | null = null
  const stampBlobUrls = new Map<Uint8Array, string>()

  // ---------------------------------------------------------------------------
  // Document Loading & Encrypted PDF Handling
  // ---------------------------------------------------------------------------

  async function destroyPdfProxies(): Promise<void> {
    cancelAllPageRenderTasks()
    if (mainLoadingTask) {
      try {
        await mainLoadingTask.destroy()
      } catch {
        // ignore
      }
      mainLoadingTask = null
    }
    if (mainPdfDoc) {
      try {
        await mainPdfDoc.destroy()
      } catch {
        // ignore
      }
      mainPdfDoc = null
    }
    for (const p of mergedPdfDocs.values()) {
      void p.then((d) => d.destroy()).catch(() => {})
    }
    mergedPdfDocs.clear()
    origPageIndexByRef.clear()
  }

  async function getPdfProxyForDescriptor(
    desc: PdfPageDescriptor
  ): Promise<PDFDocumentProxy | null> {
    if (desc.source === 'blank') return null
    if (desc.source === 'original') return mainPdfDoc
    if (desc.source === 'merged' && desc.mergedSourceId) {
      let pending = mergedPdfDocs.get(desc.mergedSourceId)
      if (!pending) {
        const bytes = mergedPdfBytes.get(desc.mergedSourceId)
        if (!bytes) return null
        pending = pdfjsLib.getDocument({
          data: bytes.slice(),
          verbosity: pdfjsLib.VerbosityLevel.ERRORS
        }).promise
        mergedPdfDocs.set(desc.mergedSourceId, pending)
      }
      try {
        return await pending
      } catch {
        return null
      }
    }
    return null
  }

  async function loadMainDocument(
    bytes: Uint8Array,
    password?: string,
    preserveHistory = false
  ): Promise<void> {
    if (disposed) return
    await destroyPdfProxies()
    originalBytes = bytes.slice()

    if (originalBytes.byteLength === 0) {
      overlayState = { kind: 'empty' }
      showCenteredMessage(t('modes.pdf.emptyFileTitle'), t('modes.pdf.emptyFileDetail'))
      return
    }

    const task = pdfjsLib.getDocument({
      data: originalBytes.slice(),
      verbosity: pdfjsLib.VerbosityLevel.ERRORS,
      ...(password ? { password } : {})
    })
    mainLoadingTask = task

    let doc: PDFDocumentProxy
    try {
      doc = await task.promise
    } catch (err: unknown) {
      if (disposed || mainLoadingTask !== task) return
      const e = err as { name?: string; code?: number; message?: string }
      if (
        e?.name === 'PasswordException' ||
        e?.code === pdfjsLib.PasswordResponses.NEED_PASSWORD ||
        e?.code === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
      ) {
        const wrong = e?.code === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD || !!password
        renderPasswordCard(wrong)
        return
      }
      const detail = e?.message || String(err)
      overlayState = { kind: 'openError', detail }
      showCenteredMessage(t('modes.pdf.couldNotOpenTitle'), detail)
      return
    }

    if (disposed || mainLoadingTask !== task) {
      void doc.destroy()
      return
    }

    mainPdfDoc = doc
    loadedBinaryRev = ctx.doc.binaryRev ?? 0
    unlockedPassword = password
    hideStateOverlay()

    if (!preserveHistory || history.current.pages.length === 0) {
      const firstPage = await doc.getPage(1)
      if (disposed || mainPdfDoc !== doc) return
      const vp0 = firstPage.getViewport({ scale: 1, rotation: 0 })
      const baseRot0 = normalizeRotation(firstPage.rotate)

      const initialPages: PdfPageDescriptor[] = []
      for (let i = 0; i < doc.numPages; i++) {
        initialPages.push({
          id: `orig-${i}`,
          source: 'original',
          sourcePageIndex: i,
          widthPt: vp0.width,
          heightPt: vp0.height,
          baseRotation: i === 0 ? baseRot0 : 0,
          deltaRotation: 0
        })
      }

      if (firstPage.ref) {
        origPageIndexByRef.set(`${firstPage.ref.num}R${firstPage.ref.gen}`, 0)
      }

      history.reset({
        pages: initialPages,
        annotations: [],
        formValues: {}
      })
      for (const k of Object.keys(baselineFormValues)) delete baselineFormValues[k]
      indexedPageTexts.clear()
      selectedAnnotId = null
      currentPageIndex = Math.max(0, Math.min(currentPageIndex, initialPages.length - 1))

      // Hydrate exact dimensions of remaining pages in gentle non-blocking background slices
      void hydrateRemainingPageDimensions(doc)
    }

    // Load PDF Outline bookmarks asynchronously
    void loadDocumentOutline(doc)

    rebuildPageSlots()
    syncChromeAll()

    if (pendingGotoPage !== null) {
      const p = pendingGotoPage
      pendingGotoPage = null
      jumpToPage(p - 1, { smooth: false })
    } else if (savedScrollTop > 0 && scrollerEl) {
      scrollerEl.scrollTop = savedScrollTop
      scrollerEl.scrollLeft = savedScrollLeft
    }

    if (searchOpen && searchQuery.trim()) {
      void runFullDocumentSearch(searchQuery)
    }
  }

  async function hydrateRemainingPageDimensions(doc: PDFDocumentProxy): Promise<void> {
    const count = doc.numPages
    let anyDiff = false
    for (let i = 1; i < count; i++) {
      if (disposed || mainPdfDoc !== doc) return
      try {
        const p = await doc.getPage(i + 1)
        if (disposed || mainPdfDoc !== doc) return
        if (p.ref) origPageIndexByRef.set(`${p.ref.num}R${p.ref.gen}`, i)
        const vp0 = p.getViewport({ scale: 1, rotation: 0 })
        const rot = normalizeRotation(p.rotate)
        const snap = history.current
        const target = snap.pages.find((d) => d.source === 'original' && d.sourcePageIndex === i)
        if (
          target &&
          (Math.abs(target.widthPt - vp0.width) > 1 ||
            Math.abs(target.heightPt - vp0.height) > 1 ||
            target.baseRotation !== rot)
        ) {
          target.widthPt = vp0.width
          target.heightPt = vp0.height
          target.baseRotation = rot
          anyDiff = true
        }
      } catch {
        // ignore single malformed page
      }
      if (i % 12 === 0) {
        await new Promise((r) => setTimeout(r, 0))
      }
    }
    if (anyDiff && !disposed && mainPdfDoc === doc) {
      if (!history.isDirty()) history.markSaved()
      updateAllSlotSizes()
    }
  }

  async function loadDocumentOutline(doc: PDFDocumentProxy): Promise<void> {
    try {
      const raw = await doc.getOutline()
      if (disposed || mainPdfDoc !== doc) return
      const convert = (items: ReadonlyArray<Record<string, unknown>>): PdfOutlineNode[] =>
        items.map((it) => ({
          title: String(it.title ?? '').trim() || t('modes.pdf.outlineSectionFallback'),
          bold: !!it.bold,
          italic: !!it.italic,
          dest: it.dest ?? null,
          url: typeof it.url === 'string' ? it.url : null,
          items: Array.isArray(it.items) ? convert(it.items as Record<string, unknown>[]) : []
        }))
      outlineNodes = Array.isArray(raw) ? convert(raw as unknown as Record<string, unknown>[]) : []
      railPanel?.setOutline(outlineNodes)
    } catch {
      outlineNodes = []
      railPanel?.setOutline([])
    }
  }

  function renderPasswordCard(incorrectPassword: boolean, preserveValue?: string): void {
    if (!stateOverlayEl || !scrollerEl) return
    overlayState = { kind: 'password', incorrect: incorrectPassword }
    scrollerEl.hidden = true
    stateOverlayEl.hidden = false

    const card = h('div', 'pdf-password-card')
    card.setAttribute('data-own-keys', '1')

    const icWrap = h('div', 'pdf-pw-icon')
    icWrap.append(svgIcon('shield'))

    const title = h('div', 'pdf-pw-title', t('modes.pdf.password.title'))
    const sub = h('div', 'pdf-pw-sub', t('modes.pdf.password.sub'))

    card.append(icWrap, title, sub)

    if (incorrectPassword) {
      card.append(h('div', 'pdf-pw-error', t('modes.pdf.password.incorrect')))
    }

    const form = h('form', 'pdf-pw-form')
    const inp = h('input', 'pdf-pw-input')
    inp.type = 'password'
    inp.placeholder = t('modes.pdf.password.placeholder')
    inp.autocomplete = 'off'
    if (preserveValue) inp.value = preserveValue

    const btn = h('button', 'pdf-btn-primary', t('modes.pdf.password.unlock'))
    btn.type = 'submit'

    form.append(inp, btn)
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      const val = inp.value
      if (!val) {
        inp.focus()
        return
      }
      btn.disabled = true
      btn.textContent = t('modes.pdf.password.unlocking')
      void loadMainDocument(originalBytes, val, false)
    })

    card.append(form)
    stateOverlayEl.replaceChildren(card)
    if (preserveValue === undefined) {
      requestAnimationFrame(() => inp.focus())
    }
  }

  function showCenteredMessage(titleText: string, detailText: string): void {
    if (!stateOverlayEl || !scrollerEl) return
    scrollerEl.hidden = true
    stateOverlayEl.hidden = false
    const card = h('div', 'pdf-password-card')
    const icWrap = h('div', 'pdf-pw-icon')
    icWrap.append(svgIcon('warning'))
    card.append(icWrap, h('div', 'pdf-pw-title', titleText), h('div', 'pdf-pw-sub', detailText))
    stateOverlayEl.replaceChildren(card)
  }

  function hideStateOverlay(): void {
    overlayState = { kind: 'none' }
    if (!stateOverlayEl || !scrollerEl) return
    stateOverlayEl.hidden = true
    stateOverlayEl.replaceChildren()
    scrollerEl.hidden = false
  }

  // ---------------------------------------------------------------------------
  // Zoom Calculation & Virtualized Page Layout
  // ---------------------------------------------------------------------------

  function computeEffectiveZoom(): number {
    const pages = history.current.pages
    if (!scrollerEl || pages.length === 0) return customZoom

    if (zoomMode === 'custom') {
      return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, customZoom))
    }

    const activeDesc = pages[currentPageIndex] ?? pages[0]
    const dims = displayedPageSizePt(activeDesc)
    const baseCssW = dims.widthPt * PDF_TO_CSS_UNITS
    const baseCssH = dims.heightPt * PDF_TO_CSS_UNITS

    const availW = Math.max(200, scrollerEl.clientWidth - 52)
    const availH = Math.max(200, scrollerEl.clientHeight - (annotateOpen ? 92 : 46))

    if (zoomMode === 'fit-width') {
      const cols = layoutMode === 'spread' && pages.length > 1 ? 2 : 1
      const gap = cols === 2 ? 16 : 0
      const fitW = (availW - gap) / (cols * baseCssW)
      return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, fitW))
    }

    // fit-page
    const cols = layoutMode === 'spread' && pages.length > 1 ? 2 : 1
    const gap = cols === 2 ? 16 : 0
    const fitW = (availW - gap) / (cols * baseCssW)
    const fitH = availH / baseCssH
    return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.min(fitW, fitH)))
  }

  function cancelAllPageRenderTasks(): void {
    for (const ps of pageSlots) {
      if (ps.renderTask) {
        try {
          ps.renderTask.cancel()
        } catch {
          // ignore
        }
        ps.renderTask = null
      }
      if (ps.textLayer) {
        try {
          ps.textLayer.cancel()
        } catch {
          // ignore
        }
        ps.textLayer = null
      }
    }
  }

  function rebuildPageSlots(): void {
    if (!stageEl || !scrollerEl) return
    cancelAllPageRenderTasks()
    pageObserver?.disconnect()
    pageSlots = []

    const pages = history.current.pages
    if (pages.length === 0) {
      stageEl.replaceChildren()
      return
    }

    currentPageIndex = Math.max(0, Math.min(currentPageIndex, pages.length - 1))
    effectiveZoom = computeEffectiveZoom()

    if (typeof IntersectionObserver !== 'undefined') {
      pageObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const idx = Number((entry.target as HTMLElement).dataset.pageIndex ?? -1)
            const ps = pageSlots[idx]
            if (!ps) continue
            ps.isIntersecting = entry.isIntersecting
            if (entry.isIntersecting) {
              void renderPageSlot(ps)
            } else {
              evictFarOffPageResources()
            }
          }
        },
        { root: scrollerEl, rootMargin: '720px 0px' }
      )
    }

    const frag = document.createDocumentFragment()

    pages.forEach((desc, idx) => {
      const dims = displayedPageSizePt(desc)
      const viewportScale = effectiveZoom * PDF_TO_CSS_UNITS
      const cssWidth = Math.max(80, Math.round(dims.widthPt * viewportScale))
      const cssHeight = Math.max(80, Math.round(dims.heightPt * viewportScale))

      const slotEl = h(
        'div',
        `pdf-page-slot${idx === currentPageIndex ? ' is-current-single' : ''}`
      )
      slotEl.dataset.pageIndex = String(idx)
      slotEl.dataset.pageId = desc.id
      slotEl.style.width = `${cssWidth}px`
      slotEl.style.height = `${cssHeight}px`
      slotEl.style.setProperty('--scale-factor', String(viewportScale))

      const canvasWrapEl = h('div', 'pdf-page-canvas-wrap')
      const placeholderEl = h('div', 'pdf-page-placeholder', t('modes.pdf.pageNumber', { page: String(idx + 1) }))
      const searchLayerEl = h('div', 'pdf-search-layer')
      const textLayerEl = h('div', 'textLayer')
      const linkLayerEl = h('div', 'pdf-link-layer')
      const formLayerEl = h('div', 'pdf-form-layer')

      const annotSvgEl = document.createElementNS(SVG_NS, 'svg')
      annotSvgEl.setAttribute('class', 'pdf-annot-svg')
      annotSvgEl.setAttribute('viewBox', `0 0 ${cssWidth} ${cssHeight}`)

      const annotDomEl = h('div', 'pdf-annot-dom')

      slotEl.append(
        canvasWrapEl,
        placeholderEl,
        searchLayerEl,
        textLayerEl,
        linkLayerEl,
        formLayerEl,
        annotSvgEl,
        annotDomEl
      )

      const ps: PageSlotRuntime = {
        pageIndex: idx,
        desc,
        slotEl,
        canvasWrapEl,
        canvasEl: null,
        placeholderEl,
        searchLayerEl,
        textLayerEl,
        textLayer: null,
        textSpans: [],
        normalizedText: '',
        linkLayerEl,
        formLayerEl,
        annotSvgEl,
        annotDomEl,
        renderTask: null,
        renderedKey: '',
        widgetsRenderedKey: '',
        isIntersecting: false,
        cssWidth,
        cssHeight,
        viewportScale
      }

      wirePageSlotInteractions(ps)
      renderAnnotationsForSlot(ps)

      pageSlots.push(ps)
      frag.append(slotEl)
    })

    stageEl.replaceChildren(frag)

    for (const ps of pageSlots) {
      pageObserver?.observe(ps.slotEl)
    }

    // Eagerly render current page (+ spread neighbor) immediately so single-page / first paint is instant
    const eager = [currentPageIndex]
    if (layoutMode === 'spread' && currentPageIndex + 1 < pageSlots.length) {
      eager.push(currentPageIndex + 1)
    }
    for (const idx of eager) {
      const ps = pageSlots[idx]
      if (ps) {
        ps.isIntersecting = true
        void renderPageSlot(ps)
      }
    }
  }

  function updateAllSlotSizes(scheduleRaster = true): void {
    const nextZoom = computeEffectiveZoom()
    effectiveZoom = nextZoom
    const viewportScale = effectiveZoom * PDF_TO_CSS_UNITS

    for (const ps of pageSlots) {
      const dims = displayedPageSizePt(ps.desc)
      const cssWidth = Math.max(80, Math.round(dims.widthPt * viewportScale))
      const cssHeight = Math.max(80, Math.round(dims.heightPt * viewportScale))
      ps.cssWidth = cssWidth
      ps.cssHeight = cssHeight
      ps.viewportScale = viewportScale
      ps.slotEl.style.width = `${cssWidth}px`
      ps.slotEl.style.height = `${cssHeight}px`
      ps.slotEl.style.setProperty('--scale-factor', String(viewportScale))
      ps.annotSvgEl.setAttribute('viewBox', `0 0 ${cssWidth} ${cssHeight}`)
      renderAnnotationsForSlot(ps)
      renderSearchHitsForSlot(ps)
    }

    syncZoomUi()

    if (!scheduleRaster) return
    if (zoomRasterTimer !== null) window.clearTimeout(zoomRasterTimer)
    zoomRasterTimer = window.setTimeout(() => {
      zoomRasterTimer = null
      for (const ps of pageSlots) {
        if (
          ps.isIntersecting ||
          (layoutMode === 'single' && ps.pageIndex === currentPageIndex)
        ) {
          void renderPageSlot(ps)
        }
      }
    }, 85)
  }

  function evictFarOffPageResources(): void {
    for (const ps of pageSlots) {
      if (ps.isIntersecting) continue
      if (Math.abs(ps.pageIndex - currentPageIndex) <= 6) continue
      if (ps.renderTask) {
        try {
          ps.renderTask.cancel()
        } catch {
          // ignore
        }
        ps.renderTask = null
      }
      if (ps.canvasEl) {
        ps.canvasEl.width = 0
        ps.canvasEl.height = 0
        ps.canvasEl.remove()
        ps.canvasEl = null
        ps.renderedKey = ''
        ps.placeholderEl.hidden = false
      }
      if (ps.textLayer) {
        try {
          ps.textLayer.cancel()
        } catch {
          // ignore
        }
        ps.textLayer = null
      }
      if (ps.textSpans.length > 0) {
        ps.textLayerEl.replaceChildren()
        ps.textSpans = []
      }
    }
  }

  // ---------------------------------------------------------------------------
  // HiDPI Canvas, Selectable TextLayer, Links & AcroForm Rendering per Page
  // ---------------------------------------------------------------------------

  async function renderPageSlot(ps: PageSlotRuntime): Promise<void> {
    if (disposed) return
    if (layoutMode === 'single' && ps.pageIndex !== currentPageIndex) return

    const dpr = Math.min(2.75, Math.max(1, window.devicePixelRatio || 1))
    const effRot = effectivePageRotation(ps.desc)
    const targetKey = `${ps.desc.id}:${ps.viewportScale.toFixed(4)}:${effRot}:${dpr.toFixed(2)}`
    if (ps.renderedKey === targetKey && ps.canvasEl) return

    if (ps.desc.source === 'blank') {
      ps.placeholderEl.hidden = true
      ps.canvasWrapEl.replaceChildren()
      ps.canvasEl = null
      ps.textLayerEl.replaceChildren()
      ps.linkLayerEl.replaceChildren()
      ps.formLayerEl.replaceChildren()
      ps.renderedKey = targetKey
      renderAnnotationsForSlot(ps)
      return
    }

    const proxy = await getPdfProxyForDescriptor(ps.desc)
    if (!proxy || disposed) return

    let pdfPage: PDFPageProxy
    try {
      pdfPage = await proxy.getPage(ps.desc.sourcePageIndex + 1)
    } catch {
      return
    }
    if (disposed || (!ps.isIntersecting && ps.pageIndex !== currentPageIndex)) return

    if (ps.renderTask) {
      try {
        ps.renderTask.cancel()
      } catch {
        // ignore
      }
      ps.renderTask = null
    }

    const viewport: PageViewport = pdfPage.getViewport({
      scale: ps.viewportScale,
      rotation: effRot
    })

    // Sync exact slot box if intrinsic size differed slightly from initial page 1 estimate
    const exactW = Math.round(viewport.width)
    const exactH = Math.round(viewport.height)
    if (Math.abs(exactW - ps.cssWidth) > 1 || Math.abs(exactH - ps.cssHeight) > 1) {
      ps.cssWidth = exactW
      ps.cssHeight = exactH
      ps.slotEl.style.width = `${exactW}px`
      ps.slotEl.style.height = `${exactH}px`
      ps.annotSvgEl.setAttribute('viewBox', `0 0 ${exactW} ${exactH}`)
    }
    ps.slotEl.style.setProperty('--scale-factor', String(viewport.scale))

    // Double-buffered HiDPI canvas swap: draw to staging canvas first so zooming NEVER flashes white!
    const stagingCanvas = document.createElement('canvas')
    stagingCanvas.className = 'pdf-page-canvas'
    stagingCanvas.width = Math.max(1, Math.floor(viewport.width * dpr))
    stagingCanvas.height = Math.max(1, Math.floor(viewport.height * dpr))
    const cctx = stagingCanvas.getContext('2d', { alpha: false })
    if (!cctx) return

    const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
    const task = pdfPage.render({
      canvasContext: cctx,
      viewport,
      transform,
      annotationMode: pdfjsLib.AnnotationMode.ENABLE_FORMS
    })
    ps.renderTask = task

    try {
      await task.promise
    } catch {
      if (ps.renderTask === task) ps.renderTask = null
      return
    }

    if (disposed || ps.renderTask !== task) return
    ps.renderTask = null

    if (ps.canvasEl) {
      ps.canvasEl.width = 0
      ps.canvasEl.height = 0
    }
    ps.canvasEl = stagingCanvas
    ps.canvasWrapEl.replaceChildren(stagingCanvas)
    ps.placeholderEl.hidden = true
    ps.renderedKey = targetKey

    // Render crisp selectable TextLayer & index page text
    void renderTextLayerForSlot(ps, pdfPage, viewport)

    // Render Links & AcroForm widgets (only rebuild when page/rotation changes, since CSS % scales automatically!)
    const widgetsKey = `${ps.desc.id}:${effRot}`
    if (ps.widgetsRenderedKey !== widgetsKey) {
      ps.widgetsRenderedKey = widgetsKey
      void renderLinksAndFormsForSlot(ps, pdfPage, effRot)
    }

    renderAnnotationsForSlot(ps)
  }

  async function renderTextLayerForSlot(
    ps: PageSlotRuntime,
    pdfPage: PDFPageProxy,
    viewport: PageViewport
  ): Promise<void> {
    if (ps.textLayer) {
      try {
        ps.textLayer.cancel()
      } catch {
        // ignore
      }
      ps.textLayer = null
    }

    try {
      const textContent = await pdfPage.getTextContent()
      if (disposed || (!ps.isIntersecting && ps.pageIndex !== currentPageIndex)) return

      ps.textLayerEl.replaceChildren()
      const tl = new pdfjsLib.TextLayer({
        textContentSource: textContent,
        container: ps.textLayerEl,
        viewport
      })
      ps.textLayer = tl
      await tl.render()
      if (disposed || ps.textLayer !== tl) return

      // Map rendered textDivs to normalized page string offsets for exact Search (`Mod+F`) boxes!
      const spans: PageTextSpanMeta[] = []
      let cursor = 0
      const parts: string[] = []
      for (const div of tl.textDivs) {
        const str = div.textContent ?? ''
        if (!str) continue
        const start = cursor
        const end = start + str.length
        spans.push({ el: div, start, end })
        parts.push(str)
        cursor = end + 1
        parts.push(' ')
      }
      ps.textSpans = spans
      ps.normalizedText = parts.join('')
      if (!indexedPageTexts.has(ps.desc.id)) {
        indexedPageTexts.set(ps.desc.id, ps.normalizedText)
      }
      renderSearchHitsForSlot(ps)
    } catch {
      // Cancelled or non-fatal text extraction issue.
    }
  }

  async function renderLinksAndFormsForSlot(
    ps: PageSlotRuntime,
    pdfPage: PDFPageProxy,
    effRot: PageRotation
  ): Promise<void> {
    let rawAnnots: Array<Record<string, unknown>>
    try {
      rawAnnots = (await pdfPage.getAnnotations({ intent: 'display' })) as Array<
        Record<string, unknown>
      >
    } catch {
      return
    }
    if (disposed) return

    const view = pdfPage.view // [x1, y1, x2, y2]
    const mediaBox: PdfBox = {
      x: view[0] ?? 0,
      y: view[1] ?? 0,
      width: (view[2] ?? 595.28) - (view[0] ?? 0),
      height: (view[3] ?? 841.89) - (view[1] ?? 0)
    }

    const linkFrag = document.createDocumentFragment()
    const formFrag = document.createDocumentFragment()
    const formValues = history.current.formValues

    for (const a of rawAnnots) {
      const subtype = String(a.subtype ?? '')
      const rectArr = Array.isArray(a.rect) ? (a.rect as number[]) : null
      if (!rectArr || rectArr.length < 4) continue

      const visRect = pdfRectToVisualNormalized(rectArr, mediaBox, effRot)
      if (visRect.w <= 0 || visRect.h <= 0) continue

      if (subtype === 'Link') {
        const extUrl =
          (typeof a.url === 'string' && a.url) ||
          (typeof a.unsafeUrl === 'string' && /^(?:https?:|mailto:)/i.test(a.unsafeUrl)
            ? a.unsafeUrl
            : '')
        const dest = a.dest

        if (!extUrl && !dest) continue

        const spot = h('a', 'pdf-link-spot')
        spot.style.left = `${(visRect.x * 100).toFixed(3)}%`
        spot.style.top = `${(visRect.y * 100).toFixed(3)}%`
        spot.style.width = `${(visRect.w * 100).toFixed(3)}%`
        spot.style.height = `${(visRect.h * 100).toFixed(3)}%`

        if (extUrl) {
          spot.href = extUrl
          spot.dataset.extUrl = extUrl
          spot.title = t('modes.pdf.link.openExternal', { url: extUrl })
          spot.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            ctx.openExternal(extUrl)
          })
        } else if (dest) {
          spot.href = '#'
          spot.title = t('modes.pdf.link.jumpDest')
          spot.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            void navigateToPdfDestination(dest)
          })
        }
        linkFrag.append(spot)
      } else if (subtype === 'Widget' && !a.hidden && !a.pushButton) {
        const fieldName = typeof a.fieldName === 'string' ? a.fieldName.trim() : ''
        if (!fieldName) continue

        const readOnly = !!a.readOnly
        const fieldType = String(a.fieldType ?? '')

        const wrap = h('div', 'pdf-form-widget')
        wrap.dataset.fieldName = fieldName
        wrap.style.left = `${(visRect.x * 100).toFixed(3)}%`
        wrap.style.top = `${(visRect.y * 100).toFixed(3)}%`
        wrap.style.width = `${(visRect.w * 100).toFixed(3)}%`
        wrap.style.height = `${(visRect.h * 100).toFixed(3)}%`

        if (fieldType === 'Tx') {
          const initVal = typeof a.fieldValue === 'string' ? a.fieldValue : ''
          if (!(fieldName in baselineFormValues)) baselineFormValues[fieldName] = initVal
          const curVal =
            fieldName in formValues ? String(formValues[fieldName] ?? '') : initVal

          if (a.multiLine) {
            const ta = h('textarea', 'pdf-form-textarea')
            ta.value = curVal
            ta.readOnly = readOnly
            ta.title = String(a.alternativeText || fieldName)
            ta.setAttribute('data-own-keys', '1')
            ta.style.fontSize = `${Math.max(10, Math.min(16, Math.round(ps.viewportScale * 10)))}px`
            ta.addEventListener('input', () => {
              commitFormFieldValue(fieldName, ta.value, ta)
            })
            wrap.append(ta)
          } else {
            const inp = h('input', 'pdf-form-input')
            inp.type = 'text'
            inp.value = curVal
            inp.readOnly = readOnly
            inp.title = String(a.alternativeText || fieldName)
            inp.setAttribute('data-own-keys', '1')
            if (typeof a.maxLen === 'number' && a.maxLen > 0) inp.maxLength = a.maxLen
            inp.style.fontSize = `${Math.max(10, Math.min(16, Math.round(ps.viewportScale * 10)))}px`
            inp.addEventListener('input', () => {
              commitFormFieldValue(fieldName, inp.value, inp)
            })
            wrap.append(inp)
          }
          formFrag.append(wrap)
        } else if (fieldType === 'Btn' && a.checkBox) {
          const rawVal = a.fieldValue
          const initChecked = !!rawVal && String(rawVal) !== 'Off' && String(rawVal) !== 'false'
          if (!(fieldName in baselineFormValues)) baselineFormValues[fieldName] = initChecked
          const curVal = fieldName in formValues ? !!formValues[fieldName] : initChecked

          const cb = h('input', 'pdf-form-check')
          cb.type = 'checkbox'
          cb.checked = curVal
          cb.disabled = readOnly
          cb.title = String(a.alternativeText || fieldName)
          cb.addEventListener('change', () => {
            commitFormFieldValue(fieldName, cb.checked, cb)
          })
          wrap.append(cb)
          formFrag.append(wrap)
        } else if (fieldType === 'Btn' && a.radioButton) {
          const optVal = String(a.buttonValue ?? a.exportValue ?? 'Yes')
          const initVal = typeof a.fieldValue === 'string' ? a.fieldValue : 'Off'
          if (!(fieldName in baselineFormValues)) baselineFormValues[fieldName] = initVal
          const curSelected = fieldName in formValues ? String(formValues[fieldName]) : initVal

          const rb = h('input', 'pdf-form-radio')
          rb.type = 'radio'
          rb.name = `pdf-radio-${fieldName}`
          rb.value = optVal
          rb.checked = curSelected === optVal
          rb.disabled = readOnly
          rb.title = String(a.alternativeText || `${fieldName}: ${optVal}`)
          rb.addEventListener('change', () => {
            if (rb.checked) commitFormFieldValue(fieldName, optVal, rb)
          })
          wrap.append(rb)
          formFrag.append(wrap)
        } else if (fieldType === 'Ch') {
          const rawFieldVal = a.fieldValue
          const initVal = Array.isArray(rawFieldVal)
            ? String(rawFieldVal[0] ?? '')
            : typeof rawFieldVal === 'string'
              ? rawFieldVal
              : ''
          if (!(fieldName in baselineFormValues)) baselineFormValues[fieldName] = initVal
          const curVal =
            fieldName in formValues
              ? Array.isArray(formValues[fieldName])
                ? String((formValues[fieldName] as string[])[0] ?? '')
                : String(formValues[fieldName] ?? '')
              : initVal

          const sel = h('select', 'pdf-form-select')
          sel.disabled = readOnly
          sel.title = String(a.alternativeText || fieldName)
          sel.setAttribute('data-own-keys', '1')
          sel.style.fontSize = `${Math.max(10, Math.min(15, Math.round(ps.viewportScale * 9.5)))}px`

          const opts = Array.isArray(a.options)
            ? (a.options as Array<{ exportValue?: string; displayValue?: string }>)
            : []
          const seenValues = new Set<string>()
          if (!curVal) {
            const emptyOpt = document.createElement('option')
            emptyOpt.value = ''
            emptyOpt.textContent = '—'
            sel.append(emptyOpt)
          }
          for (const opt of opts) {
            const val = String(opt.exportValue ?? opt.displayValue ?? '')
            const label = String(opt.displayValue ?? opt.exportValue ?? val)
            seenValues.add(val)
            const oEl = document.createElement('option')
            oEl.value = val
            oEl.textContent = label
            sel.append(oEl)
          }
          if (curVal && !seenValues.has(curVal)) {
            const customOpt = document.createElement('option')
            customOpt.value = curVal
            customOpt.textContent = curVal
            sel.append(customOpt)
          }
          sel.value = curVal
          sel.addEventListener('change', () => {
            commitFormFieldValue(fieldName, sel.value, sel)
          })
          wrap.append(sel)
          formFrag.append(wrap)
        }
      }
    }

    ps.linkLayerEl.replaceChildren(linkFrag)
    ps.formLayerEl.replaceChildren(formFrag)
  }

  let formHistoryTimer: number | null = null
  function commitFormFieldValue(
    fieldName: string,
    nextVal: AcroFieldValue,
    sourceControl?: HTMLElement
  ): void {
    const snap = history.current
    const nextFormValues = { ...snap.formValues, [fieldName]: nextVal }
    // Coalesce rapid keystrokes in text inputs so Undo pops whole field edits cleanly
    if (typeof nextVal === 'string' && sourceControl instanceof HTMLInputElement) {
      if (formHistoryTimer === null) {
        history.push({ ...snap, formValues: nextFormValues })
      } else {
        history.replaceCurrent({ ...snap, formValues: nextFormValues })
        window.clearTimeout(formHistoryTimer)
      }
      formHistoryTimer = window.setTimeout(() => {
        formHistoryTimer = null
      }, 450)
    } else {
      history.push({ ...snap, formValues: nextFormValues })
    }

    syncFormControlsInDom(fieldName, nextVal, sourceControl)
    syncDirtyAndChrome()
  }

  function syncFormControlsInDom(
    fieldName: string,
    val: AcroFieldValue,
    skipEl?: HTMLElement
  ): void {
    if (!stageEl) return
    const widgets = stageEl.querySelectorAll<HTMLElement>('.pdf-form-widget')
    for (const w of widgets) {
      if (w.dataset.fieldName !== fieldName) continue
      const ctrl = w.firstElementChild as HTMLElement | null
      if (!ctrl || ctrl === skipEl) continue
      if (ctrl instanceof HTMLInputElement) {
        if (ctrl.type === 'checkbox') ctrl.checked = !!val
        else if (ctrl.type === 'radio') ctrl.checked = ctrl.value === String(val)
        else ctrl.value = String(val ?? '')
      } else if (ctrl instanceof HTMLTextAreaElement) {
        ctrl.value = String(val ?? '')
      } else if (ctrl instanceof HTMLSelectElement) {
        ctrl.value = Array.isArray(val) ? (val[0] ?? '') : String(val ?? '')
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Internal Destination Resolution & Back/Forward Jump Stack
  // ---------------------------------------------------------------------------

  async function resolvePdfDestination(
    rawDest: unknown
  ): Promise<{ origPageIndex: number; topPt: number | null } | null> {
    if (!mainPdfDoc || !rawDest) return null
    try {
      let explicit: unknown[] | null = null
      if (typeof rawDest === 'string') {
        explicit = await mainPdfDoc.getDestination(rawDest)
      } else if (Array.isArray(rawDest)) {
        explicit = rawDest
      }
      if (!explicit || explicit.length === 0) return null

      const pageRef = explicit[0] as { num?: number; gen?: number } | number | null
      let origIdx = -1
      if (typeof pageRef === 'number') {
        origIdx = pageRef
      } else if (pageRef && typeof pageRef.num === 'number') {
        const refKey = `${pageRef.num}R${pageRef.gen ?? 0}`
        const cached = origPageIndexByRef.get(refKey)
        if (cached !== undefined) {
          origIdx = cached
        } else {
          origIdx = await mainPdfDoc.getPageIndex({
            num: pageRef.num,
            gen: pageRef.gen ?? 0
          })
          origPageIndexByRef.set(refKey, origIdx)
        }
      }
      if (origIdx < 0) return null

      const kindObj = explicit[1] as { name?: string } | null
      let topPt: number | null = null
      if (kindObj?.name === 'XYZ' && typeof explicit[3] === 'number') {
        topPt = explicit[3]
      } else if ((kindObj?.name === 'FitH' || kindObj?.name === 'FitBH') && typeof explicit[2] === 'number') {
        topPt = explicit[2]
      }
      return { origPageIndex: origIdx, topPt }
    } catch {
      return null
    }
  }

  async function navigateToPdfDestination(rawDest: unknown): Promise<void> {
    const resolved = await resolvePdfDestination(rawDest)
    if (!resolved) return

    const logicalIdx = history.current.pages.findIndex(
      (p) => p.source === 'original' && p.sourcePageIndex === resolved.origPageIndex
    )
    if (logicalIdx < 0) {
      ctx.notify(t('modes.pdf.destPageRemoved'), 'warn')
      return
    }

    const originLoc: PdfJumpLocation = {
      pageNumber: currentPageIndex + 1,
      scrollTop: scrollerEl?.scrollTop ?? 0,
      yRatio: 0
    }
    jumpBackStack.push(originLoc)
    if (jumpBackStack.length > 40) jumpBackStack.shift()
    jumpForwardStack.length = 0

    const targetDesc = history.current.pages[logicalIdx]
    let yRatio = 0
    if (resolved.topPt !== null && targetDesc.heightPt > 0) {
      yRatio = clamp01(1 - resolved.topPt / targetDesc.heightPt)
    }

    jumpToPage(logicalIdx, { yRatio, smooth: true })
    showBackJumpPill(originLoc.pageNumber)
  }

  function showBackJumpPill(returnPageNumber: number): void {
    if (!rootEl) return
    if (backPillTimer !== null) window.clearTimeout(backPillTimer)
    backPillEl?.remove()

    const pill = h('button', 'pdf-back-pill')
    pill.type = 'button'
    pill.title = t('modes.pdf.backPillTitle')
    const labelEl = h('span', '', t('modes.pdf.backToPage', { page: String(returnPageNumber) }))
    pill.append(svgIcon('arrowLeft'), labelEl)
    pill.addEventListener('click', () => {
      navigateJumpBack()
    })

    rootEl.append(pill)
    backPillEl = pill
    backPillLabelEl = labelEl
    backPillPageNumber = returnPageNumber

    backPillTimer = window.setTimeout(() => {
      backPillTimer = null
      backPillEl?.remove()
      backPillEl = null
      backPillLabelEl = null
      backPillPageNumber = null
    }, 6000)
  }

  function navigateJumpBack(): boolean {
    const target = jumpBackStack.pop()
    if (!target) return false
    jumpForwardStack.push({
      pageNumber: currentPageIndex + 1,
      scrollTop: scrollerEl?.scrollTop ?? 0,
      yRatio: 0
    })
    if (backPillTimer !== null) {
      window.clearTimeout(backPillTimer)
      backPillTimer = null
    }
    backPillEl?.remove()
    backPillEl = null
    backPillLabelEl = null
    backPillPageNumber = null

    if (layoutMode === 'continuous' && scrollerEl && target.scrollTop >= 0) {
      setCurrentPageIndex(Math.max(0, Math.min(pageSlots.length - 1, target.pageNumber - 1)))
      scrollerEl.scrollTo({ top: target.scrollTop, behavior: 'smooth' })
    } else {
      jumpToPage(target.pageNumber - 1, { smooth: true })
    }
    return true
  }

  function navigateJumpForward(): boolean {
    const target = jumpForwardStack.pop()
    if (!target) return false
    jumpBackStack.push({
      pageNumber: currentPageIndex + 1,
      scrollTop: scrollerEl?.scrollTop ?? 0,
      yRatio: 0
    })
    if (layoutMode === 'continuous' && scrollerEl && target.scrollTop >= 0) {
      setCurrentPageIndex(Math.max(0, Math.min(pageSlots.length - 1, target.pageNumber - 1)))
      scrollerEl.scrollTo({ top: target.scrollTop, behavior: 'smooth' })
    } else {
      jumpToPage(target.pageNumber - 1, { smooth: true })
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // Annotation Rendering, Selection-to-Highlight, FreeText, Ink, Stamps & Notes
  // ---------------------------------------------------------------------------

  function getStampBlobUrl(bytes: Uint8Array, mimeType: 'image/png' | 'image/jpeg'): string {
    let url = stampBlobUrls.get(bytes)
    if (!url) {
      url = URL.createObjectURL(new Blob([bytes.slice()], { type: mimeType }))
      stampBlobUrls.set(bytes, url)
    }
    return url
  }

  function renderAnnotationsForSlot(ps: PageSlotRuntime): void {
    const effRot = effectivePageRotation(ps.desc)
    const pageAnnots = history.current.annotations.filter((a) => a.pageId === ps.desc.id)

    ps.annotSvgEl.replaceChildren()
    ps.annotDomEl.replaceChildren()

    if (pageAnnots.length === 0) return

    for (const annot of pageAnnots) {
      const isSelected = annot.id === selectedAnnotId

      if (annot.kind === 'highlight' || annot.kind === 'underline' || annot.kind === 'strikeout') {
        const colorDef = PDF_MARKUP_COLORS[annot.color] ?? PDF_MARKUP_COLORS.yellow
        const g = document.createElementNS(SVG_NS, 'g')
        g.setAttribute('data-annot-id', annot.id)

        for (const r of annot.rects) {
          const vis = intrinsicToVisualRect(r, effRot)
          const x = vis.x * ps.cssWidth
          const y = vis.y * ps.cssHeight
          const w = vis.w * ps.cssWidth
          const hgt = vis.h * ps.cssHeight

          if (annot.kind === 'highlight') {
            const rectEl = document.createElementNS(SVG_NS, 'rect')
            rectEl.setAttribute('x', x.toFixed(2))
            rectEl.setAttribute('y', y.toFixed(2))
            rectEl.setAttribute('width', w.toFixed(2))
            rectEl.setAttribute('height', hgt.toFixed(2))
            rectEl.setAttribute('rx', '2')
            rectEl.setAttribute('fill', colorDef.hex)
            rectEl.setAttribute('fill-opacity', isSelected ? '0.48' : String(colorDef.fillAlpha))
            if (isSelected) {
              rectEl.setAttribute('stroke', colorDef.hex)
              rectEl.setAttribute('stroke-width', '1.5')
            }
            g.append(rectEl)
          } else {
            // Transparent hit area + crisp underline/strikeout vector line
            const hitEl = document.createElementNS(SVG_NS, 'rect')
            hitEl.setAttribute('x', x.toFixed(2))
            hitEl.setAttribute('y', y.toFixed(2))
            hitEl.setAttribute('width', w.toFixed(2))
            hitEl.setAttribute('height', hgt.toFixed(2))
            hitEl.setAttribute('fill', 'transparent')
            if (isSelected) {
              hitEl.setAttribute('stroke', colorDef.hex)
              hitEl.setAttribute('stroke-dasharray', '3 2')
              hitEl.setAttribute('stroke-width', '1')
            }
            g.append(hitEl)

            const lineEl = document.createElementNS(SVG_NS, 'line')
            const ly = y + hgt * (annot.kind === 'underline' ? 0.92 : 0.54)
            lineEl.setAttribute('x1', x.toFixed(2))
            lineEl.setAttribute('y1', ly.toFixed(2))
            lineEl.setAttribute('x2', (x + w).toFixed(2))
            lineEl.setAttribute('y2', ly.toFixed(2))
            lineEl.setAttribute('stroke', colorDef.hex)
            lineEl.setAttribute('stroke-width', Math.max(1.5, hgt * 0.11).toFixed(2))
            lineEl.setAttribute('stroke-linecap', 'round')
            g.append(lineEl)
          }
        }

        if (annot.comment.trim() && annot.rects.length > 0) {
          const firstVis = intrinsicToVisualRect(annot.rects[0], effRot)
          const badge = document.createElementNS(SVG_NS, 'circle')
          badge.setAttribute('cx', ((firstVis.x + firstVis.w) * ps.cssWidth + 3).toFixed(1))
          badge.setAttribute('cy', (firstVis.y * ps.cssHeight + 2).toFixed(1))
          badge.setAttribute('r', '4')
          badge.setAttribute('fill', colorDef.hex)
          badge.setAttribute('stroke', '#1c1b19')
          badge.setAttribute('stroke-width', '0.9')
          g.append(badge)
        }

        g.addEventListener('click', (e) => {
          e.stopPropagation()
          selectAnnotation(annot.id)
        })
        g.addEventListener('dblclick', (e) => {
          e.stopPropagation()
          selectAnnotation(annot.id)
          openNoteCommentPopover(annot.id, { x: e.clientX, y: e.clientY })
        })
        g.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          e.stopPropagation()
          selectAnnotation(annot.id)
          void openAnnotationContextMenu(annot, { x: e.clientX, y: e.clientY })
        })

        ps.annotSvgEl.append(g)
      } else if (annot.kind === 'ink') {
        const colorDef = PDF_INK_COLORS[annot.color] ?? PDF_INK_COLORS.ink
        const g = document.createElementNS(SVG_NS, 'g')
        g.setAttribute('data-annot-id', annot.id)

        if (isSelected) {
          const visB = intrinsicToVisualRect(annot.rect, effRot)
          const selRect = document.createElementNS(SVG_NS, 'rect')
          selRect.setAttribute('x', (visB.x * ps.cssWidth).toFixed(1))
          selRect.setAttribute('y', (visB.y * ps.cssHeight).toFixed(1))
          selRect.setAttribute('width', (visB.w * ps.cssWidth).toFixed(1))
          selRect.setAttribute('height', (visB.h * ps.cssHeight).toFixed(1))
          selRect.setAttribute('fill', 'rgba(29, 148, 112, 0.06)')
          selRect.setAttribute('stroke', 'var(--accent)')
          selRect.setAttribute('stroke-dasharray', '4 2')
          selRect.setAttribute('stroke-width', '1.25')
          g.append(selRect)
        }

        const pxWidth = Math.max(1.2, annot.strokeWidthPt * ps.viewportScale)
        for (const stroke of annot.strokes) {
          const visPts = stroke.map((pt) => {
            const vp = intrinsicToVisualPoint(pt.x, pt.y, effRot)
            return { x: vp.x * ps.cssWidth, y: vp.y * ps.cssHeight }
          })
          const d = smoothInkSvgPath(visPts)
          if (!d) continue

          // Wide transparent hit path so clicking thin ink strokes is effortless
          const hitPath = document.createElementNS(SVG_NS, 'path')
          hitPath.setAttribute('d', d)
          hitPath.setAttribute('fill', 'none')
          hitPath.setAttribute('stroke', 'transparent')
          hitPath.setAttribute('stroke-width', String(Math.max(12, pxWidth + 8)))
          hitPath.setAttribute('stroke-linecap', 'round')
          g.append(hitPath)

          const pathEl = document.createElementNS(SVG_NS, 'path')
          pathEl.setAttribute('d', d)
          pathEl.setAttribute('fill', 'none')
          pathEl.setAttribute('stroke', colorDef.hex)
          pathEl.setAttribute('stroke-width', pxWidth.toFixed(2))
          pathEl.setAttribute('stroke-linecap', 'round')
          pathEl.setAttribute('stroke-linejoin', 'round')
          pathEl.setAttribute('stroke-opacity', '0.94')
          g.append(pathEl)
        }

        g.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 || (activeTool !== 'select' && !isSelected)) return
          e.stopPropagation()
          selectAnnotation(annot.id)
          startInkMoveDrag(e, ps, annot.id)
        })
        g.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          e.stopPropagation()
          selectAnnotation(annot.id)
          void openAnnotationContextMenu(annot, { x: e.clientX, y: e.clientY })
        })

        ps.annotSvgEl.append(g)
      } else if (annot.kind === 'freetext') {
        const vis = intrinsicToVisualRect(annot.rect, effRot)
        const colorDef = PDF_INK_COLORS[annot.color] ?? PDF_INK_COLORS.ink
        const boxEl = h('div', `pdf-annot-box${isSelected ? ' is-selected' : ''}`)
        boxEl.style.left = `${(vis.x * 100).toFixed(3)}%`
        boxEl.style.top = `${(vis.y * 100).toFixed(3)}%`
        boxEl.style.width = `${(vis.w * 100).toFixed(3)}%`
        boxEl.style.height = `${(vis.h * 100).toFixed(3)}%`

        const ta = h('textarea', 'pdf-freetext-editor')
        ta.value = annot.text
        ta.placeholder = t('modes.pdf.annot.typeTextPlaceholder')
        ta.setAttribute('data-own-keys', '1')
        ta.style.color = colorDef.hex
        ta.style.fontSize = `${(annot.fontSizePt * ps.viewportScale).toFixed(1)}px`

        ta.addEventListener('focus', () => {
          selectAnnotation(annot.id, false)
        })
        ta.addEventListener('input', () => {
          updateAnnotationInPlace(annot.id, (cur) => {
            if (cur.kind === 'freetext') cur.text = ta.value
          })
        })
        ta.addEventListener('blur', () => {
          commitCurrentAnnotationEdit()
        })

        boxEl.append(ta)

        if (isSelected) {
          const handle = h('div', 'pdf-resize-handle')
          wireBoxResizeDrag(handle, ps, annot.id, false)
          boxEl.append(handle)
        }

        // Dragging border / Alt-dragging moves the FreeText box
        boxEl.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return
          if ((e.target as HTMLElement).classList.contains('pdf-resize-handle')) return
          selectAnnotation(annot.id, false)
          const rect = boxEl.getBoundingClientRect()
          const nearBorder =
            e.altKey ||
            e.clientX - rect.left < 8 ||
            rect.right - e.clientX < 8 ||
            e.clientY - rect.top < 8 ||
            rect.bottom - e.clientY < 8
          if (nearBorder) {
            e.preventDefault()
            e.stopPropagation()
            startBoxMoveDrag(e, ps, annot.id, boxEl)
          }
        })

        boxEl.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          e.stopPropagation()
          selectAnnotation(annot.id)
          void openAnnotationContextMenu(annot, { x: e.clientX, y: e.clientY })
        })

        ps.annotDomEl.append(boxEl)
      } else if (annot.kind === 'stamp') {
        const vis = intrinsicToVisualRect(annot.rect, effRot)
        const boxEl = h('div', `pdf-annot-box${isSelected ? ' is-selected' : ''}`)
        boxEl.style.left = `${(vis.x * 100).toFixed(3)}%`
        boxEl.style.top = `${(vis.y * 100).toFixed(3)}%`
        boxEl.style.width = `${(vis.w * 100).toFixed(3)}%`
        boxEl.style.height = `${(vis.h * 100).toFixed(3)}%`

        const img = document.createElement('img')
        img.className = 'pdf-stamp-img'
        img.src = getStampBlobUrl(annot.imageBytes, annot.mimeType)
        img.alt = annot.label || t('modes.pdf.annot.kind.stamp')
        boxEl.append(img)

        if (isSelected) {
          const handle = h('div', 'pdf-resize-handle')
          wireBoxResizeDrag(handle, ps, annot.id, true)
          boxEl.append(handle)
        }

        boxEl.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return
          if ((e.target as HTMLElement).classList.contains('pdf-resize-handle')) return
          e.preventDefault()
          e.stopPropagation()
          selectAnnotation(annot.id)
          startBoxMoveDrag(e, ps, annot.id, boxEl)
        })

        boxEl.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          e.stopPropagation()
          selectAnnotation(annot.id)
          void openAnnotationContextMenu(annot, { x: e.clientX, y: e.clientY })
        })

        ps.annotDomEl.append(boxEl)
      } else if (annot.kind === 'note') {
        const visPt = intrinsicToVisualPoint(annot.point.x, annot.point.y, effRot)
        const colorDef = PDF_MARKUP_COLORS[annot.color] ?? PDF_MARKUP_COLORS.yellow
        const pin = h('button', `pdf-sticky-pin${isSelected ? ' is-selected' : ''}`)
        pin.type = 'button'
        if (!annot.comment.trim()) pin.dataset.defaultTitle = '1'
        pin.title = annot.comment.trim() || t('modes.pdf.annot.stickyNoteClickToEdit')
        pin.style.left = `${(visPt.x * 100).toFixed(3)}%`
        pin.style.top = `${(visPt.y * 100).toFixed(3)}%`
        pin.style.background = colorDef.hex
        pin.append(svgIcon('comment'))

        let moved = false
        pin.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return
          e.preventDefault()
          e.stopPropagation()
          moved = false
          selectAnnotation(annot.id)
          const slotRect = ps.slotEl.getBoundingClientRect()
          pin.setPointerCapture(e.pointerId)
          const startX = e.clientX
          const startY = e.clientY
          const origVis = { ...visPt }

          const onMove = (ev: PointerEvent): void => {
            const dx = ev.clientX - startX
            const dy = ev.clientY - startY
            if (Math.hypot(dx, dy) > 3) moved = true
            if (!moved) return
            const nu = clamp01(origVis.x + dx / (slotRect.width || 1))
            const nv = clamp01(origVis.y + dy / (slotRect.height || 1))
            pin.style.left = `${(nu * 100).toFixed(3)}%`
            pin.style.top = `${(nv * 100).toFixed(3)}%`
            const intr = visualToIntrinsicPoint(nu, nv, effRot)
            updateAnnotationInPlace(annot.id, (cur) => {
              if (cur.kind === 'note') cur.point = intr
            })
          }

          const onUp = (ev?: PointerEvent): void => {
            pin.removeEventListener('pointermove', onMove)
            pin.removeEventListener('pointerup', onUp)
            pin.removeEventListener('pointercancel', onUp)
            window.removeEventListener('blur', onWindowBlur)
            if (ev && pin.hasPointerCapture(ev.pointerId)) {
              try {
                pin.releasePointerCapture(ev.pointerId)
              } catch {
                // ignore
              }
            }
            if (moved) {
              commitCurrentAnnotationEdit()
            } else if (ev) {
              const r = pin.getBoundingClientRect()
              openNoteCommentPopover(annot.id, { x: r.right + 6, y: r.top })
            }
          }
          const onWindowBlur = (): void => onUp()

          pin.addEventListener('pointermove', onMove)
          pin.addEventListener('pointerup', onUp)
          pin.addEventListener('pointercancel', onUp)
          window.addEventListener('blur', onWindowBlur)
        })

        pin.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          e.stopPropagation()
          selectAnnotation(annot.id)
          void openAnnotationContextMenu(annot, { x: e.clientX, y: e.clientY })
        })

        ps.annotDomEl.append(pin)
      }
    }
  }

  let pendingInPlaceBase: ReturnType<typeof history.exportState> | null = null
  function updateAnnotationInPlace(
    annotId: string,
    mutator: (annot: PdfAnnotation) => void
  ): void {
    if (!pendingInPlaceBase) {
      pendingInPlaceBase = history.exportState()
    }
    const snap = history.current
    const nextAnnots = snap.annotations.map((a) => {
      if (a.id !== annotId) return a
      const copy = cloneAnnotation(a)
      mutator(copy)
      return copy
    })
    history.replaceCurrent({ ...snap, annotations: nextAnnots })
  }

  function commitCurrentAnnotationEdit(): void {
    if (!pendingInPlaceBase) return
    const edited = history.current
    history.importState(pendingInPlaceBase)
    pendingInPlaceBase = null
    history.push(edited)
    syncDirtyAndChrome()
  }

  function startBoxMoveDrag(
    e: PointerEvent,
    ps: PageSlotRuntime,
    annotId: string,
    boxEl: HTMLElement
  ): void {
    const effRot = effectivePageRotation(ps.desc)
    const target = history.current.annotations.find((a) => a.id === annotId)
    if (!target || (target.kind !== 'freetext' && target.kind !== 'stamp')) return

    const origVis = intrinsicToVisualRect(target.rect, effRot)
    const slotRect = ps.slotEl.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    boxEl.setPointerCapture(e.pointerId)

    const onMove = (ev: PointerEvent): void => {
      const du = (ev.clientX - startX) / (slotRect.width || 1)
      const dv = (ev.clientY - startY) / (slotRect.height || 1)
      const nx = Math.max(0, Math.min(1 - origVis.w, origVis.x + du))
      const ny = Math.max(0, Math.min(1 - origVis.h, origVis.y + dv))
      boxEl.style.left = `${(nx * 100).toFixed(3)}%`
      boxEl.style.top = `${(ny * 100).toFixed(3)}%`
      const intr = visualToIntrinsicRect({ x: nx, y: ny, w: origVis.w, h: origVis.h }, effRot)
      updateAnnotationInPlace(annotId, (cur) => {
        if (cur.kind === 'freetext' || cur.kind === 'stamp') cur.rect = intr
      })
    }

    const onUp = (ev?: PointerEvent): void => {
      boxEl.removeEventListener('pointermove', onMove)
      boxEl.removeEventListener('pointerup', onUp)
      boxEl.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onWindowBlur)
      if (ev && boxEl.hasPointerCapture(ev.pointerId)) {
        try {
          boxEl.releasePointerCapture(ev.pointerId)
        } catch {
          // ignore
        }
      }
      commitCurrentAnnotationEdit()
      renderAnnotationsForSlot(ps)
    }
    const onWindowBlur = (): void => onUp()

    boxEl.addEventListener('pointermove', onMove)
    boxEl.addEventListener('pointerup', onUp)
    boxEl.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onWindowBlur)
  }

  function wireBoxResizeDrag(
    handleEl: HTMLElement,
    ps: PageSlotRuntime,
    annotId: string,
    lockAspect: boolean
  ): void {
    handleEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      const effRot = effectivePageRotation(ps.desc)
      const target = history.current.annotations.find((a) => a.id === annotId)
      if (!target || (target.kind !== 'freetext' && target.kind !== 'stamp')) return

      const origVis = intrinsicToVisualRect(target.rect, effRot)
      const slotRect = ps.slotEl.getBoundingClientRect()
      const startX = e.clientX
      const startY = e.clientY
      const aspect = origVis.h > 0 ? origVis.w / origVis.h : 1
      const boxEl = handleEl.parentElement!
      handleEl.setPointerCapture(e.pointerId)

      const onMove = (ev: PointerEvent): void => {
        const du = (ev.clientX - startX) / (slotRect.width || 1)
        const dv = (ev.clientY - startY) / (slotRect.height || 1)
        let nw = Math.max(0.04, Math.min(1 - origVis.x, origVis.w + du))
        let nh = Math.max(0.025, Math.min(1 - origVis.y, origVis.h + dv))
        if (lockAspect && !ev.shiftKey) {
          nh = Math.min(1 - origVis.y, Math.max(0.02, nw / aspect))
          nw = Math.min(1 - origVis.x, nh * aspect)
        }
        boxEl.style.width = `${(nw * 100).toFixed(3)}%`
        boxEl.style.height = `${(nh * 100).toFixed(3)}%`
        const intr = visualToIntrinsicRect({ x: origVis.x, y: origVis.y, w: nw, h: nh }, effRot)
        updateAnnotationInPlace(annotId, (cur) => {
          if (cur.kind === 'freetext' || cur.kind === 'stamp') cur.rect = intr
        })
      }

      const onUp = (ev?: PointerEvent): void => {
        handleEl.removeEventListener('pointermove', onMove)
        handleEl.removeEventListener('pointerup', onUp)
        handleEl.removeEventListener('pointercancel', onUp)
        window.removeEventListener('blur', onWindowBlur)
        if (ev && handleEl.hasPointerCapture(ev.pointerId)) {
          try {
            handleEl.releasePointerCapture(ev.pointerId)
          } catch {
            // ignore
          }
        }
        commitCurrentAnnotationEdit()
        renderAnnotationsForSlot(ps)
      }
      const onWindowBlur = (): void => onUp()

      handleEl.addEventListener('pointermove', onMove)
      handleEl.addEventListener('pointerup', onUp)
      handleEl.addEventListener('pointercancel', onUp)
      window.addEventListener('blur', onWindowBlur)
    })
  }

  function startInkMoveDrag(e: PointerEvent, ps: PageSlotRuntime, annotId: string): void {
    const effRot = effectivePageRotation(ps.desc)
    const target = history.current.annotations.find((a) => a.id === annotId)
    if (!target || target.kind !== 'ink') return

    const origStrokesVis = target.strokes.map((s) =>
      s.map((pt) => intrinsicToVisualPoint(pt.x, pt.y, effRot))
    )
    const slotRect = ps.slotEl.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    let dragged = false

    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!dragged && Math.hypot(dx, dy) < 3) return
      dragged = true
      const du = dx / (slotRect.width || 1)
      const dv = dy / (slotRect.height || 1)
      const nextStrokes = origStrokesVis.map((s) =>
        s.map((vp) => visualToIntrinsicPoint(clamp01(vp.x + du), clamp01(vp.y + dv), effRot))
      )
      const nextBounds = computeStrokeBounds(nextStrokes)
      updateAnnotationInPlace(annotId, (cur) => {
        if (cur.kind === 'ink') {
          cur.strokes = nextStrokes
          cur.rect = nextBounds
        }
      })
      renderAnnotationsForSlot(ps)
    }

    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      if (dragged) {
        commitCurrentAnnotationEdit()
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
  }

  function wirePageSlotInteractions(ps: PageSlotRuntime): void {
    ps.slotEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      setCurrentPageIndex(ps.pageIndex)

      const target = e.target as HTMLElement
      if (
        target.closest('.pdf-form-widget') ||
        target.closest('.pdf-link-spot') ||
        target.closest('.pdf-annot-box') ||
        target.closest('.pdf-sticky-pin') ||
        target.closest('[data-annot-id]')
      ) {
        return
      }

      if (selectedAnnotId) {
        selectAnnotation(null)
      }

      const slotRect = ps.slotEl.getBoundingClientRect()
      const u = clamp01((e.clientX - slotRect.left) / (slotRect.width || 1))
      const v = clamp01((e.clientY - slotRect.top) / (slotRect.height || 1))
      const effRot = effectivePageRotation(ps.desc)

      if (activeTool === 'freetext') {
        e.preventDefault()
        const wNorm = 0.28
        const hNorm = Math.max(0.042, (freeTextSizePt * 2.1) / (displayedPageSizePt(ps.desc).heightPt || 800))
        const vx = Math.min(1 - wNorm, u)
        const vy = Math.min(1 - hNorm, v)
        const intrRect = visualToIntrinsicRect({ x: vx, y: vy, w: wNorm, h: hNorm }, effRot)
        const newId = nextUid('ft')
        const annot: PdfAnnotation = {
          id: newId,
          pageId: ps.desc.id,
          kind: 'freetext',
          rect: intrRect,
          placedRotation: effRot,
          text: '',
          fontSizePt: freeTextSizePt,
          color: inkColor,
          createdAt: Date.now()
        }
        pushNewAnnotation(annot)
        setActiveTool('select')
        selectAnnotation(newId)
        requestAnimationFrame(() => {
          const editor = ps.annotDomEl.querySelector<HTMLTextAreaElement>(
            '.pdf-annot-box.is-selected .pdf-freetext-editor'
          )
          editor?.focus()
        })
        return
      }

      if (activeTool === 'note') {
        e.preventDefault()
        const intrPt = visualToIntrinsicPoint(u, v, effRot)
        const newId = nextUid('note')
        const annot: PdfAnnotation = {
          id: newId,
          pageId: ps.desc.id,
          kind: 'note',
          point: intrPt,
          color: markupColor,
          comment: '',
          createdAt: Date.now()
        }
        pushNewAnnotation(annot)
        setActiveTool('select')
        selectAnnotation(newId)
        openNoteCommentPopover(newId, { x: e.clientX + 8, y: e.clientY })
        return
      }

      if (activeTool === 'stamp') {
        e.preventDefault()
        if (!armedStamp) {
          if (savedStamps.length > 0) {
            armedStamp = savedStamps[0]
          } else {
            openSignaturePad()
            return
          }
        }
        placeStampOnPage(ps, armedStamp, u, v)
        setActiveTool('select')
        return
      }

      if (activeTool === 'ink') {
        e.preventDefault()
        ps.slotEl.setPointerCapture(e.pointerId)
        const liveVisPts: Array<{ x: number; y: number }> = [
          { x: u * ps.cssWidth, y: v * ps.cssHeight }
        ]
        const liveIntrPts: NormalizedPoint[] = [visualToIntrinsicPoint(u, v, effRot)]

        const colorDef = PDF_INK_COLORS[inkColor] ?? PDF_INK_COLORS.ink
        const livePath = document.createElementNS(SVG_NS, 'path')
        livePath.setAttribute('fill', 'none')
        livePath.setAttribute('stroke', colorDef.hex)
        livePath.setAttribute(
          'stroke-width',
          Math.max(1.2, inkStrokeWidthPt * ps.viewportScale).toFixed(2)
        )
        livePath.setAttribute('stroke-linecap', 'round')
        livePath.setAttribute('stroke-linejoin', 'round')
        livePath.setAttribute('d', smoothInkSvgPath(liveVisPts))
        ps.annotSvgEl.append(livePath)

        const onMove = (ev: PointerEvent): void => {
          const mu = clamp01((ev.clientX - slotRect.left) / (slotRect.width || 1))
          const mv = clamp01((ev.clientY - slotRect.top) / (slotRect.height || 1))
          const px = mu * ps.cssWidth
          const py = mv * ps.cssHeight
          const last = liveVisPts[liveVisPts.length - 1]
          if (Math.hypot(px - last.x, py - last.y) >= 1.5) {
            liveVisPts.push({ x: px, y: py })
            liveIntrPts.push(visualToIntrinsicPoint(mu, mv, effRot))
            livePath.setAttribute('d', smoothInkSvgPath(liveVisPts))
          }
        }

        const finishInk = (ev?: PointerEvent): void => {
          ps.slotEl.removeEventListener('pointermove', onMove)
          ps.slotEl.removeEventListener('pointerup', finishInk)
          ps.slotEl.removeEventListener('pointercancel', finishInk)
          window.removeEventListener('blur', onWindowBlur)
          if (ev && ps.slotEl.hasPointerCapture(ev.pointerId)) {
            try {
              ps.slotEl.releasePointerCapture(ev.pointerId)
            } catch {
              // ignore
            }
          }
          livePath.remove()
          if (liveIntrPts.length > 0) {
            const annot: PdfAnnotation = {
              id: nextUid('ink'),
              pageId: ps.desc.id,
              kind: 'ink',
              strokes: [liveIntrPts],
              rect: computeStrokeBounds([liveIntrPts]),
              strokeWidthPt: inkStrokeWidthPt,
              color: inkColor,
              createdAt: Date.now()
            }
            pushNewAnnotation(annot)
          }
        }
        const onWindowBlur = (): void => finishInk()

        ps.slotEl.addEventListener('pointermove', onMove)
        ps.slotEl.addEventListener('pointerup', finishInk)
        ps.slotEl.addEventListener('pointercancel', finishInk)
        window.addEventListener('blur', onWindowBlur)
      }
    })

    // Auto-apply Highlight / Underline / Strikeout when dragging across text with markup tool active!
    ps.slotEl.addEventListener('pointerup', () => {
      const tool = activeTool
      if (tool === 'highlight' || tool === 'underline' || tool === 'strikeout') {
        window.setTimeout(() => {
          const sel = window.getSelection()
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
            applyTextMarkupFromCurrentSelection(tool, markupColor)
          }
        }, 10)
      }
    })

    // Page context menu
    ps.slotEl.addEventListener('contextmenu', (e) => {
      if (e.defaultPrevented) return
      e.preventDefault()
      e.stopPropagation()
      setCurrentPageIndex(ps.pageIndex)
      void openPageOrSelectionContextMenu(ps, { x: e.clientX, y: e.clientY })
    })
  }

  function placeStampOnPage(
    ps: PageSlotRuntime,
    stamp: StampPayload,
    centerU: number,
    centerV: number
  ): string {
    const dims = displayedPageSizePt(ps.desc)
    const pageAspect = (dims.widthPt || 595) / (dims.heightPt || 842)
    const wNorm = 0.22
    const hNorm = Math.min(0.35, Math.max(0.035, (wNorm * pageAspect) / (stamp.aspectRatio || 2.2)))
    const vx = clamp01(Math.min(1 - wNorm, Math.max(0, centerU - wNorm * 0.5)))
    const vy = clamp01(Math.min(1 - hNorm, Math.max(0, centerV - hNorm * 0.5)))
    const effRot = effectivePageRotation(ps.desc)
    const intrRect = visualToIntrinsicRect({ x: vx, y: vy, w: wNorm, h: hNorm }, effRot)
    const newId = nextUid('stamp')
    const annot: PdfAnnotation = {
      id: newId,
      pageId: ps.desc.id,
      kind: 'stamp',
      rect: intrRect,
      placedRotation: effRot,
      imageBytes: stamp.imageBytes,
      mimeType: stamp.mimeType,
      aspectRatio: stamp.aspectRatio,
      label: stamp.label,
      createdAt: Date.now()
    }
    pushNewAnnotation(annot)
    selectAnnotation(newId)
    return newId
  }

  function applyTextMarkupFromCurrentSelection(
    kind: 'highlight' | 'underline' | 'strikeout',
    color: MarkupColorId,
    openNoteAfter = false
  ): string | null {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !rootEl) return null
    const range = sel.getRangeAt(0)
    if (!rootEl.contains(range.commonAncestorContainer)) return null

    const rawQuote = cleanPdfExtractedText(sel.toString())
    if (!rawQuote) return null

    const clientRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 1 && r.height > 1
    )
    if (clientRects.length === 0) return null

    const createdAnnots: PdfAnnotation[] = []

    for (const ps of pageSlots) {
      if (!ps.isIntersecting && ps.pageIndex !== currentPageIndex) continue
      const slotRect = ps.slotEl.getBoundingClientRect()
      if (slotRect.width <= 0 || slotRect.height <= 0) continue

      const matching = clientRects.filter((cr) => {
        const cx = cr.left + cr.width * 0.5
        const cy = cr.top + cr.height * 0.5
        return (
          cx >= slotRect.left &&
          cx <= slotRect.right &&
          cy >= slotRect.top &&
          cy <= slotRect.bottom
        )
      })
      if (matching.length === 0) continue

      const merged = mergeClientRectsOnLines(matching)
      const effRot = effectivePageRotation(ps.desc)
      const normRects: NormalizedRect[] = merged.map((mr) => {
        const vx = clamp01((mr.left - slotRect.left) / slotRect.width)
        const vy = clamp01((mr.top - slotRect.top) / slotRect.height)
        const vw = Math.min(1 - vx, Math.max(0.003, mr.width / slotRect.width))
        const vh = Math.min(1 - vy, Math.max(0.003, mr.height / slotRect.height))
        return visualToIntrinsicRect({ x: vx, y: vy, w: vw, h: vh }, effRot)
      })

      createdAnnots.push({
        id: nextUid(kind),
        pageId: ps.desc.id,
        kind,
        color,
        rects: normRects,
        quadRotation: effRot,
        quotedText: rawQuote,
        comment: '',
        createdAt: Date.now()
      })
    }

    if (createdAnnots.length === 0) return null

    const snap = history.current
    history.push({
      ...snap,
      annotations: [...snap.annotations, ...createdAnnots]
    })

    const lastHit = clientRects[clientRects.length - 1]
    sel.removeAllRanges()
    selectedPassageText = ''

    const firstId = createdAnnots[0].id
    selectedAnnotId = firstId
    for (const ps of pageSlots) renderAnnotationsForSlot(ps)
    syncDirtyAndChrome()

    if (openNoteAfter && lastHit) {
      openNoteCommentPopover(firstId, { x: lastHit.right + 6, y: lastHit.bottom + 4 })
    }
    return firstId
  }

  function pushNewAnnotation(annot: PdfAnnotation): void {
    const snap = history.current
    history.push({
      ...snap,
      annotations: [...snap.annotations, annot]
    })
    const ps = pageSlots.find((s) => s.desc.id === annot.pageId)
    if (ps) renderAnnotationsForSlot(ps)
    syncDirtyAndChrome()
  }

  function deleteAnnotationById(annotId: string): void {
    const snap = history.current
    const target = snap.annotations.find((a) => a.id === annotId)
    if (!target) return
    history.push({
      ...snap,
      annotations: snap.annotations.filter((a) => a.id !== annotId)
    })
    if (selectedAnnotId === annotId) selectedAnnotId = null
    closeNoteCommentPopover()
    const ps = pageSlots.find((s) => s.desc.id === target.pageId)
    if (ps) renderAnnotationsForSlot(ps)
    syncDirtyAndChrome()
  }

  function selectAnnotation(annotId: string | null, rerender = true): void {
    if (selectedAnnotId === annotId) return
    const prevId = selectedAnnotId
    selectedAnnotId = annotId
    const target = annotId ? history.current.annotations.find((a) => a.id === annotId) : null
    if (target) {
      if (
        target.kind === 'highlight' ||
        target.kind === 'underline' ||
        target.kind === 'strikeout' ||
        target.kind === 'note'
      ) {
        markupColor = target.color
      } else if (target.kind === 'freetext') {
        inkColor = target.color
        freeTextSizePt = target.fontSizePt
      } else if (target.kind === 'ink') {
        inkColor = target.color
        inkStrokeWidthPt = target.strokeWidthPt
      }
      renderAnnotBar()
    }
    if (rerender) {
      for (const ps of pageSlots) {
        if (
          ps.isIntersecting ||
          ps.pageIndex === currentPageIndex ||
          history.current.annotations.some(
            (a) => a.pageId === ps.desc.id && (a.id === prevId || a.id === annotId)
          )
        ) {
          renderAnnotationsForSlot(ps)
        }
      }
    }
    syncRailState()
  }

  function closeNoteCommentPopover(): void {
    if (notePopoverCleanup) {
      const cleanup = notePopoverCleanup
      notePopoverCleanup = null
      cleanup()
    }
    notePopoverEl?.remove()
    notePopoverEl = null
    notePopoverRefs = null
  }

  function openNoteCommentPopover(annotId: string, pos: { x: number; y: number }): void {
    closeNoteCommentPopover()
    const annot = history.current.annotations.find((a) => a.id === annotId)
    if (
      !annot ||
      (annot.kind !== 'note' &&
        annot.kind !== 'highlight' &&
        annot.kind !== 'underline' &&
        annot.kind !== 'strikeout')
    ) {
      return
    }

    const pop = h('div', 'pdf-note-popover')
    pop.setAttribute('data-own-keys', '1')

    const isNote = annot.kind === 'note'
    const head = h('div', 'pdf-note-pop-head')
    const titleEl = h('span', '', isNote ? t('modes.pdf.annot.kind.note') : t('modes.pdf.annot.highlightNote'))
    head.append(titleEl)
    const actions = h('div', 'pdf-sig-actions')
    const delBtn = h('button', 'pdf-icon-btn')
    delBtn.type = 'button'
    delBtn.title = t('modes.pdf.annot.deleteTitle')
    delBtn.append(svgIcon('trash', 'ic-xs'))
    delBtn.addEventListener('click', () => {
      deleteAnnotationById(annotId)
    })
    const closeBtn = h('button', 'pdf-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('common.close')
    closeBtn.append(svgIcon('close', 'ic-xs'))

    actions.append(delBtn, closeBtn)
    head.append(actions)

    const ta = h('textarea', 'pdf-note-pop-ta')
    ta.placeholder = t('modes.pdf.annot.writeNotePlaceholder')
    ta.value = annot.comment
    notePopoverRefs = { isNote, titleEl, delBtn, closeBtn, ta }

    const commitAndClose = (): void => {
      const val = ta.value
      if (val !== annot.comment) {
        const snap = history.current
        history.push({
          ...snap,
          annotations: snap.annotations.map((a) =>
            a.id === annotId && 'comment' in a ? { ...a, comment: val } : a
          )
        })
        for (const ps of pageSlots) {
          if (ps.desc.id === annot.pageId) renderAnnotationsForSlot(ps)
        }
        syncDirtyAndChrome()
      }
      closeNoteCommentPopover()
    }

    const onOut = (ev: MouseEvent): void => {
      if (!pop.contains(ev.target as Node | null)) {
        commitAndClose()
      }
    }

    closeBtn.addEventListener('click', commitAndClose)
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && e.key === 'Enter')) {
        e.preventDefault()
        commitAndClose()
      }
    })

    pop.append(head, ta)
    document.body.append(pop)
    notePopoverEl = pop

    const w = 256
    const hgt = pop.offsetHeight || 130
    const left = Math.max(10, Math.min(pos.x, window.innerWidth - w - 10))
    const top = Math.max(10, Math.min(pos.y, window.innerHeight - hgt - 10))
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(top)}px`

    document.addEventListener('mousedown', onOut, true)
    notePopoverCleanup = () => {
      document.removeEventListener('mousedown', onOut, true)
    }
    requestAnimationFrame(() => ta.focus())
  }

  // ---------------------------------------------------------------------------
  // Structural Page Surgery (Rotate, Reorder, Delete, Insert Blank, Merge, Extract)
  // ---------------------------------------------------------------------------

  function rotatePageAt(pageIndex: number, deltaDeg: 90 | -90): void {
    const snap = history.current
    if (pageIndex < 0 || pageIndex >= snap.pages.length) return
    const nextPages = snap.pages.map((p, idx) =>
      idx === pageIndex
        ? { ...p, deltaRotation: normalizeRotation(p.deltaRotation + deltaDeg) }
        : { ...p }
    )
    history.push({ ...snap, pages: nextPages })
    applyStructuralSnapshot()
  }

  function reorderPage(fromIndex: number, toIndex: number): void {
    const snap = history.current
    if (
      fromIndex < 0 ||
      fromIndex >= snap.pages.length ||
      toIndex < 0 ||
      toIndex >= snap.pages.length ||
      fromIndex === toIndex
    ) {
      return
    }
    const nextPages = snap.pages.map((p) => ({ ...p }))
    const [moved] = nextPages.splice(fromIndex, 1)
    nextPages.splice(toIndex, 0, moved)
    history.push({ ...snap, pages: nextPages })
    currentPageIndex = toIndex
    applyStructuralSnapshot()
    jumpToPage(toIndex, { smooth: false })
  }

  function deletePageAt(pageIndex: number): void {
    const snap = history.current
    if (snap.pages.length <= 1) {
      ctx.notify(t('modes.pdf.notify.minOnePage'), 'info')
      return
    }
    if (pageIndex < 0 || pageIndex >= snap.pages.length) return
    const nextPages = snap.pages.filter((_, idx) => idx !== pageIndex).map((p) => ({ ...p }))
    history.push({ ...snap, pages: nextPages })
    currentPageIndex = Math.min(currentPageIndex, nextPages.length - 1)
    applyStructuralSnapshot()
    ctx.notify(t('modes.pdf.notify.deletedPage', { page: String(pageIndex + 1) }), 'info')
  }

  function insertBlankPageAfter(pageIndex: number): void {
    const snap = history.current
    const refPage = snap.pages[Math.max(0, Math.min(pageIndex, snap.pages.length - 1))]
    const dims = refPage ? displayedPageSizePt(refPage) : { widthPt: 595.28, heightPt: 841.89 }
    const blank: PdfPageDescriptor = {
      id: nextUid('blank'),
      source: 'blank',
      sourcePageIndex: 0,
      widthPt: dims.widthPt,
      heightPt: dims.heightPt,
      baseRotation: 0,
      deltaRotation: 0
    }
    const insertIdx = Math.max(0, Math.min(snap.pages.length, pageIndex + 1))
    const nextPages = snap.pages.map((p) => ({ ...p }))
    nextPages.splice(insertIdx, 0, blank)
    history.push({ ...snap, pages: nextPages })
    currentPageIndex = insertIdx
    applyStructuralSnapshot()
    jumpToPage(insertIdx, { smooth: true })
  }

  async function mergeExternalPdfAfter(pageIndex: number): Promise<void> {
    const picked = await api.workspace.pickFile([{ name: t('modes.pdf.filterPdf'), extensions: ['pdf'] }])
    if (!picked) return
    try {
      const extBytes = await api.fs.readBytes(picked)
      if (!extBytes || extBytes.byteLength === 0) return

      const sourceId = nextUid('merge')
      mergedPdfBytes.set(sourceId, extBytes.slice())

      const extProxyPromise = pdfjsLib.getDocument({
        data: extBytes.slice(),
        verbosity: pdfjsLib.VerbosityLevel.ERRORS
      }).promise
      mergedPdfDocs.set(sourceId, extProxyPromise)
      const extDoc = await extProxyPromise

      const newDescriptors: PdfPageDescriptor[] = []
      for (let i = 0; i < extDoc.numPages; i++) {
        const pg = await extDoc.getPage(i + 1)
        const vp0 = pg.getViewport({ scale: 1, rotation: 0 })
        newDescriptors.push({
          id: `${sourceId}-p${i}`,
          source: 'merged',
          sourcePageIndex: i,
          mergedSourceId: sourceId,
          widthPt: vp0.width,
          heightPt: vp0.height,
          baseRotation: normalizeRotation(pg.rotate),
          deltaRotation: 0
        })
      }

      const snap = history.current
      const insertIdx = Math.max(0, Math.min(snap.pages.length, pageIndex + 1))
      const nextPages = snap.pages.map((p) => ({ ...p }))
      nextPages.splice(insertIdx, 0, ...newDescriptors)
      history.push({ ...snap, pages: nextPages })
      currentPageIndex = insertIdx
      applyStructuralSnapshot()
      jumpToPage(insertIdx, { smooth: true })
      ctx.notify(
        t('modes.pdf.notify.mergedPages', {
          count: newDescriptors.length,
          file: basename(picked)
        }),
        'success'
      )
    } catch (err) {
      ctx.notify(t('modes.pdf.notify.mergeFailed', { error: String(err) }), 'error')
    }
  }

  async function extractSingleOrCurrentPage(pageIndex: number): Promise<void> {
    const snap = history.current
    const desc = snap.pages[pageIndex]
    if (!desc) return
    try {
      const pageAnnots = snap.annotations.filter((a) => a.pageId === desc.id)
      const bytes = await extractPagesToNewPdf({
        originalBytes,
        password: unlockedPassword,
        pages: [desc],
        mergedSources: mergedPdfBytes,
        annotations: pageAnnots,
        rasterizeTextToPng: browserCanvasRasterizeText
      })
      const stem = docStemName()
      await ctx.exportBytes(`${stem}-page-${pageIndex + 1}.pdf`, bytes, [
        { name: t('modes.pdf.filterPdf'), extensions: ['pdf'] }
      ])
    } catch (err) {
      ctx.notify(t('modes.pdf.notify.extractFailed', { error: String(err) }), 'error')
    }
  }

  function applyStructuralSnapshot(): void {
    const savedTop = scrollerEl?.scrollTop ?? 0
    rebuildPageSlots()
    if (scrollerEl && layoutMode === 'continuous') {
      scrollerEl.scrollTop = savedTop
    }
    syncDirtyAndChrome()
    if (searchOpen && searchQuery.trim()) {
      void runFullDocumentSearch(searchQuery)
    }
  }

  function performUndo(): boolean {
    const prev = history.undo()
    if (!prev) return false
    selectedAnnotId = null
    closeNoteCommentPopover()
    applyStructuralSnapshot()
    return true
  }

  function performRedo(): boolean {
    const next = history.redo()
    if (!next) return false
    selectedAnnotId = null
    closeNoteCommentPopover()
    applyStructuralSnapshot()
    return true
  }

  // ---------------------------------------------------------------------------
  // Thumbnail Renderer for Right Rail
  // ---------------------------------------------------------------------------

  async function renderThumbnailCanvas(
    desc: PdfPageDescriptor,
    canvas: HTMLCanvasElement
  ): Promise<void> {
    if (desc.source === 'blank' || disposed) {
      canvas.width = 1
      canvas.height = 1
      return
    }
    const proxy = await getPdfProxyForDescriptor(desc)
    if (!proxy || disposed) return
    const pdfPage = await proxy.getPage(desc.sourcePageIndex + 1)
    if (disposed) return

    const effRot = effectivePageRotation(desc)
    const vp1 = pdfPage.getViewport({ scale: 1, rotation: effRot })
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const cssW = parseFloat(canvas.style.width) || 120
    const scale = (cssW / (vp1.width || 595)) * dpr
    const thumbVp = pdfPage.getViewport({ scale, rotation: effRot })

    canvas.width = Math.max(1, Math.round(thumbVp.width))
    canvas.height = Math.max(1, Math.round(thumbVp.height))
    const cctx = canvas.getContext('2d', { alpha: false })
    if (!cctx) return

    await pdfPage.render({
      canvasContext: cctx,
      viewport: thumbVp,
      annotationMode: pdfjsLib.AnnotationMode.ENABLE
    }).promise
  }

  // ---------------------------------------------------------------------------
  // Full-Document Search (`Mod+F`)
  // ---------------------------------------------------------------------------

  function openSearchBar(): void {
    searchOpen = true
    if (searchBarEl) {
      searchBarEl.hidden = false
      const selText = window.getSelection()?.toString().trim() ?? ''
      if (selText && selText.length < 80 && !selText.includes('\n') && searchInputEl) {
        searchInputEl.value = selText
        searchQuery = selText
        void runFullDocumentSearch(searchQuery)
      }
      searchInputEl?.focus()
      searchInputEl?.select()
    }
  }

  function closeSearchBar(): void {
    searchOpen = false
    searchIndexJobSeq++
    if (searchBarEl) searchBarEl.hidden = true
    searchMatches = []
    activeSearchMatchIdx = -1
    for (const ps of pageSlots) ps.searchLayerEl.replaceChildren()
    rootEl?.focus({ preventScroll: true })
  }

  async function extractPagePlainText(desc: PdfPageDescriptor): Promise<string> {
    const cached = indexedPageTexts.get(desc.id)
    if (cached !== undefined) return cached
    if (desc.source === 'blank') {
      indexedPageTexts.set(desc.id, '')
      return ''
    }
    const proxy = await getPdfProxyForDescriptor(desc)
    if (!proxy) return ''
    try {
      const page = await proxy.getPage(desc.sourcePageIndex + 1)
      const tc = await page.getTextContent()
      const parts: string[] = []
      for (const it of tc.items) {
        if ('str' in it && typeof it.str === 'string' && it.str) {
          parts.push(it.str)
        }
      }
      const joined = parts.join(' ')
      indexedPageTexts.set(desc.id, joined)
      return joined
    } catch {
      return ''
    }
  }

  async function runFullDocumentSearch(rawQuery: string): Promise<void> {
    const job = ++searchIndexJobSeq
    searchQuery = rawQuery
    const q = rawQuery.trim()
    if (!q) {
      searchMatches = []
      activeSearchMatchIdx = -1
      if (searchCountEl) searchCountEl.textContent = ''
      for (const ps of pageSlots) ps.searchLayerEl.replaceChildren()
      return
    }

    const pages = history.current.pages
    const collected: PdfSearchMatch[] = []
    let jumpedToInitial = false

    for (let i = 0; i < pages.length; i++) {
      if (disposed || job !== searchIndexJobSeq) return
      const text = await extractPagePlainText(pages[i])
      if (disposed || job !== searchIndexJobSeq) return
      const hits = findSearchMatchesInPageText(text, q, i)
      if (hits.length > 0) {
        collected.push(...hits)
        searchMatches = [...collected]
        if (!jumpedToInitial) {
          const onOrAfterCurrent = searchMatches.findIndex((m) => m.pageIndex >= currentPageIndex)
          activeSearchMatchIdx = onOrAfterCurrent >= 0 ? onOrAfterCurrent : 0
          jumpedToInitial = true
        }
        const ps = pageSlots[i]
        if (ps) renderSearchHitsForSlot(ps)
      }

      if (i % 6 === 0 && i < pages.length - 1) {
        if (searchCountEl) {
          searchCountEl.textContent =
            collected.length > 0
              ? t('modes.pdf.search.matchCountProgress', {
                  current: String(activeSearchMatchIdx + 1),
                  total: String(collected.length)
                })
              : t('modes.pdf.search.scanProgress', {
                  current: String(i + 1),
                  total: String(pages.length)
                })
        }
        await new Promise((r) => setTimeout(r, 0))
      }
    }

    if (disposed || job !== searchIndexJobSeq) return
    searchMatches = collected
    if (collected.length === 0) {
      activeSearchMatchIdx = -1
      if (searchCountEl) {
        searchCountEl.textContent = t('modes.pdf.search.matchCount', {
          current: '0',
          total: '0'
        })
      }
    } else {
      if (activeSearchMatchIdx < 0 || activeSearchMatchIdx >= collected.length) {
        activeSearchMatchIdx = 0
      }
      if (searchCountEl) {
        searchCountEl.textContent = t('modes.pdf.search.matchCount', {
          current: String(activeSearchMatchIdx + 1),
          total: String(collected.length)
        })
      }
      revealActiveSearchMatch(false)
    }
    for (const ps of pageSlots) renderSearchHitsForSlot(ps)
  }

  function stepSearchMatch(dir: 1 | -1): void {
    if (searchMatches.length === 0) return
    activeSearchMatchIdx =
      (activeSearchMatchIdx + dir + searchMatches.length) % searchMatches.length
    if (searchCountEl) {
      searchCountEl.textContent = t('modes.pdf.search.matchCount', {
        current: String(activeSearchMatchIdx + 1),
        total: String(searchMatches.length)
      })
    }
    for (const ps of pageSlots) renderSearchHitsForSlot(ps)
    revealActiveSearchMatch(true)
  }

  function revealActiveSearchMatch(smooth: boolean): void {
    const match = searchMatches[activeSearchMatchIdx]
    if (!match) return
    jumpToPage(match.pageIndex, { smooth })
    requestAnimationFrame(() => {
      const ps = pageSlots[match.pageIndex]
      const activeHitEl = ps?.searchLayerEl.querySelector<HTMLElement>('.pdf-search-hit.is-active')
      activeHitEl?.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' })
    })
  }

  function renderSearchHitsForSlot(ps: PageSlotRuntime): void {
    ps.searchLayerEl.replaceChildren()
    if (!searchOpen || !searchQuery.trim() || ps.textSpans.length === 0) return

    const pageMatches = searchMatches.filter((m) => m.pageIndex === ps.pageIndex)
    if (pageMatches.length === 0) return

    const slotRect = ps.slotEl.getBoundingClientRect()
    if (slotRect.width <= 0 || slotRect.height <= 0) return

    const activeGlobal = searchMatches[activeSearchMatchIdx]
    const frag = document.createDocumentFragment()

    for (const m of pageMatches) {
      const mEnd = m.startOffset + m.length
      const isAct =
        activeGlobal?.pageIndex === m.pageIndex &&
        activeGlobal?.matchIndexOnPage === m.matchIndexOnPage

      for (const sp of ps.textSpans) {
        if (sp.end <= m.startOffset || sp.start >= mEnd) continue
        const textNode = sp.el.firstChild
        if (!textNode || textNode.nodeType !== Node.TEXT_NODE) continue
        const localStart = Math.max(0, m.startOffset - sp.start)
        const localEnd = Math.min((textNode.textContent ?? '').length, mEnd - sp.start)
        if (localEnd <= localStart) continue

        const range = document.createRange()
        range.setStart(textNode, localStart)
        range.setEnd(textNode, localEnd)
        for (const cr of Array.from(range.getClientRects())) {
          if (cr.width < 1 || cr.height < 1) continue
          const box = h('div', `pdf-search-hit${isAct ? ' is-active' : ''}`)
          box.style.left = `${(cr.left - slotRect.left).toFixed(1)}px`
          box.style.top = `${(cr.top - slotRect.top).toFixed(1)}px`
          box.style.width = `${cr.width.toFixed(1)}px`
          box.style.height = `${cr.height.toFixed(1)}px`
          frag.append(box)
        }
      }
    }

    ps.searchLayerEl.append(frag)
  }

  // ---------------------------------------------------------------------------
  // Markdown & Flattened PDF Exports
  // ---------------------------------------------------------------------------

  function docStemName(): string {
    const raw = ctx.doc.untitled || basename(ctx.doc.path) || 'document'
    return raw.replace(/\.pdf$/i, '') || 'document'
  }

  async function exportHighlightsAndNotesMarkdown(): Promise<void> {
    const stem = docStemName()
    const rel =
      !ctx.doc.untitled && ctx.doc.path
        ? (relativeFrom(ctx.root(), ctx.doc.path) ?? basename(ctx.doc.path))
        : `${stem}.pdf`
    const md = formatAnnotationsAsMarkdown({
      docTitle: stem,
      fileName: `${stem}.pdf`,
      relPath: rel,
      pages: history.current.pages,
      annotations: history.current.annotations
    })
    const bytes = new TextEncoder().encode(md)
    await ctx.exportBytes(`${stem}-notes.md`, bytes, [
      { name: t('modes.pdf.filterMarkdown'), extensions: ['md'] }
    ])
  }

  async function exportFullPdfTextMarkdown(): Promise<void> {
    const pages = history.current.pages
    if (pages.length === 0) return
    ctx.notify(t('modes.pdf.notify.extractingFullText'), 'info')
    const pageTexts: Array<{ pageNumber: number; text: string }> = []
    for (let i = 0; i < pages.length; i++) {
      const raw = await extractPagePlainText(pages[i])
      pageTexts.push({ pageNumber: i + 1, text: raw })
    }
    const stem = docStemName()
    const md = formatFullTextAsMarkdown({ docTitle: stem, pageTexts })
    const bytes = new TextEncoder().encode(md)
    await ctx.exportBytes(`${stem}.md`, bytes, [
      { name: t('modes.pdf.filterMarkdown'), extensions: ['md'] }
    ])
  }

  async function exportFlattenedPdfCopy(): Promise<void> {
    try {
      const snap = history.current
      const bytes = await serializePdfDocument({
        originalBytes,
        password: unlockedPassword,
        pages: snap.pages,
        mergedSources: mergedPdfBytes,
        annotations: snap.annotations,
        formValues: snap.formValues,
        flattenForms: true,
        rasterizeTextToPng: browserCanvasRasterizeText
      })
      await ctx.exportBytes(`${docStemName()}-flattened.pdf`, bytes, [
        { name: t('modes.pdf.filterPdf'), extensions: ['pdf'] }
      ])
    } catch (err) {
      ctx.notify(t('modes.pdf.notify.flattenExportFailed', { error: String(err) }), 'error')
    }
  }

  // ---------------------------------------------------------------------------
  // Context Menus (Selection, Annotation, Page Background)
  // ---------------------------------------------------------------------------

  async function openPageOrSelectionContextMenu(
    ps: PageSlotRuntime,
    anchor: { x: number; y: number }
  ): Promise<void> {
    const sel = window.getSelection()
    const hasSel =
      !!sel && !sel.isCollapsed && !!rootEl?.contains(sel.anchorNode) && sel.toString().trim().length > 0

    if (hasSel) {
      const rawText = sel!.toString()
      const cleaned = cleanPdfExtractedText(rawText)
      const items: RichMenuItem[] = [
        { id: 'hl', label: t('modes.pdf.menu.highlightSelection'), icon: 'highlighter', accel: 'H' },
        { id: 'ul', label: t('modes.pdf.menu.underlineSelection'), icon: 'underline', accel: 'U' },
        { id: 'st', label: t('modes.pdf.menu.strikeoutSelection'), icon: 'strike' },
        { id: 'hl-note', label: t('modes.pdf.menu.highlightAndNote'), icon: 'comment' },
        { separator: true },
        { id: 'copy', label: t('modes.pdf.menu.copyDehyphenated'), icon: 'copy', accel: 'Mod+C' },
        { id: 'cite', label: t('modes.pdf.menu.copyCitation'), icon: 'quote' },
        {
          id: 'send-agent',
          label: t('modes.pdf.menu.sendPassage'),
          icon: 'terminal',
          accel: 'Mod+L'
        }
      ]
      const picked = await showContextMenu(items, anchor)
      if (!picked) return
      if (picked === 'hl') applyTextMarkupFromCurrentSelection('highlight', markupColor)
      else if (picked === 'ul') applyTextMarkupFromCurrentSelection('underline', markupColor)
      else if (picked === 'st') applyTextMarkupFromCurrentSelection('strikeout', markupColor)
      else if (picked === 'hl-note')
        applyTextMarkupFromCurrentSelection('highlight', markupColor, true)
      else if (picked === 'copy') {
        api.clipboard.write(cleaned)
        ctx.notify(t('modes.pdf.notify.copiedDehyphenated'), 'info')
      } else if (picked === 'cite') {
        const cite = buildCitationSnippet(
          basename(ctx.doc.path) || docStemName(),
          ps.pageIndex + 1,
          cleaned
        )
        api.clipboard.write(cite)
        ctx.notify(t('modes.pdf.notify.copiedCitation'), 'info')
      } else if (picked === 'send-agent') {
        sendPassageToClaudeOrClipboard(cleaned, ps.pageIndex + 1)
      }
      return
    }

    const slotRect = ps.slotEl.getBoundingClientRect()
    const clickU = clamp01((anchor.x - slotRect.left) / (slotRect.width || 1))
    const clickV = clamp01((anchor.y - slotRect.top) / (slotRect.height || 1))

    const items: RichMenuItem[] = [
      { id: 'add-text', label: t('modes.pdf.menu.addTextBoxHere'), icon: 'font', accel: 'T' },
      { id: 'add-note', label: t('modes.pdf.menu.addStickyNoteHere'), icon: 'comment', accel: 'N' },
      { id: 'paste-stamp', label: t('modes.pdf.menu.pasteImageStamp'), icon: 'clipboard', accel: 'Mod+V' },
      { id: 'open-sig', label: t('modes.pdf.menu.signatureStampPad'), icon: 'stamp', accel: 'S' },
      { separator: true },
      { id: 'rot-cw', label: t('modes.pdf.menu.rotatePageCw'), icon: 'rotateCw', accel: 'R' },
      { id: 'rot-ccw', label: t('modes.pdf.menu.rotatePageCcw'), icon: 'rotateCcw', accel: 'Shift+R' },
      { id: 'blank', label: t('modes.pdf.menu.insertBlankAfter'), icon: 'plus' },
      { id: 'extract', label: t('modes.pdf.menu.extractThisPage'), icon: 'export' },
      { separator: true },
      {
        id: 'export-notes',
        label: t('modes.pdf.menu.exportAllNotesMd'),
        icon: 'fileMd',
        enabled: history.current.annotations.length > 0
      }
    ]

    const picked = await showContextMenu(items, anchor)
    if (!picked) return
    const effRot = effectivePageRotation(ps.desc)

    if (picked === 'add-text') {
      const intrRect = visualToIntrinsicRect(
        { x: Math.min(0.72, clickU), y: Math.min(0.92, clickV), w: 0.28, h: 0.055 },
        effRot
      )
      const id = nextUid('ft')
      pushNewAnnotation({
        id,
        pageId: ps.desc.id,
        kind: 'freetext',
        rect: intrRect,
        placedRotation: effRot,
        text: '',
        fontSizePt: freeTextSizePt,
        color: inkColor,
        createdAt: Date.now()
      })
      selectAnnotation(id)
      requestAnimationFrame(() => {
        ps.annotDomEl
          .querySelector<HTMLTextAreaElement>('.pdf-annot-box.is-selected .pdf-freetext-editor')
          ?.focus()
      })
    } else if (picked === 'add-note') {
      const id = nextUid('note')
      pushNewAnnotation({
        id,
        pageId: ps.desc.id,
        kind: 'note',
        point: visualToIntrinsicPoint(clickU, clickV, effRot),
        color: markupColor,
        comment: '',
        createdAt: Date.now()
      })
      selectAnnotation(id)
      openNoteCommentPopover(id, anchor)
    } else if (picked === 'paste-stamp') {
      await pasteClipboardImageStamp(ps, clickU, clickV)
    } else if (picked === 'open-sig') {
      setAnnotateOpen(true)
      openSignaturePad()
    } else if (picked === 'rot-cw') {
      rotatePageAt(ps.pageIndex, 90)
    } else if (picked === 'rot-ccw') {
      rotatePageAt(ps.pageIndex, -90)
    } else if (picked === 'blank') {
      insertBlankPageAfter(ps.pageIndex)
    } else if (picked === 'extract') {
      await extractSingleOrCurrentPage(ps.pageIndex)
    } else if (picked === 'export-notes') {
      await exportHighlightsAndNotesMarkdown()
    }
  }

  async function openAnnotationContextMenu(
    annot: PdfAnnotation,
    anchor: { x: number; y: number }
  ): Promise<void> {
    const items: RichMenuItem[] = []
    if (
      annot.kind === 'highlight' ||
      annot.kind === 'underline' ||
      annot.kind === 'strikeout' ||
      annot.kind === 'note'
    ) {
      items.push({
        id: 'edit-note',
        label: annot.comment.trim() ? t('modes.pdf.menu.editNote') : t('modes.pdf.menu.addNote'),
        icon: 'comment'
      })
    }
    if (annot.kind !== 'stamp') {
      const palette =
        annot.kind === 'freetext' || annot.kind === 'ink' ? INK_COLOR_ORDER : MARKUP_COLOR_ORDER
      items.push({
        label: t('modes.pdf.menu.color'),
        icon: 'palette',
        submenu: palette.map((cid) => ({
          id: `color:${cid}`,
          label: pdfColorLabel(cid),
          checked: annot.color === cid
        }))
      })
    }
    if (
      (annot.kind === 'highlight' || annot.kind === 'underline' || annot.kind === 'strikeout') &&
      annot.quotedText.trim()
    ) {
      items.push({ id: 'copy-quote', label: t('modes.pdf.menu.copyHighlightedText'), icon: 'copy' })
    }
    items.push({ separator: true })
    items.push({
      id: 'delete',
      label: t('modes.pdf.menu.deleteAnnotation'),
      icon: 'trash',
      accel: 'Delete',
      danger: true
    })

    const picked = await showContextMenu(items, anchor)
    if (!picked) return
    if (picked === 'edit-note') {
      openNoteCommentPopover(annot.id, anchor)
    } else if (picked.startsWith('color:')) {
      const cid = picked.slice(6) as InkColorId
      recolorSelectedAnnotation(annot.id, cid)
    } else if (picked === 'copy-quote' && 'quotedText' in annot) {
      api.clipboard.write(cleanPdfExtractedText(annot.quotedText))
    } else if (picked === 'delete') {
      deleteAnnotationById(annot.id)
    }
  }

  function recolorSelectedAnnotation(annotId: string, cid: InkColorId): void {
    const snap = history.current
    const nextAnnots = snap.annotations.map((a): PdfAnnotation => {
      if (a.id !== annotId || a.kind === 'stamp') return a
      if (a.kind === 'freetext' || a.kind === 'ink') {
        return { ...a, color: cid }
      }
      if (cid !== 'ink') {
        return { ...a, color: cid }
      }
      return a
    })
    history.push({ ...snap, annotations: nextAnnots })
    for (const ps of pageSlots) {
      if (ps.isIntersecting || ps.pageIndex === currentPageIndex) {
        renderAnnotationsForSlot(ps)
      }
    }
    syncDirtyAndChrome()
  }

  async function pasteClipboardImageStamp(
    ps?: PageSlotRuntime,
    u = 0.5,
    v = 0.5
  ): Promise<boolean> {
    const bytes = await api.clipboard.readImagePng()
    if (!bytes || bytes.byteLength === 0) return false
    const targetSlot = ps ?? pageSlots[currentPageIndex]
    if (!targetSlot) return false
    const aspectRatio = await measureImageBytesAspect(bytes, 'image/png')
    const payload: StampPayload = {
      imageBytes: bytes,
      mimeType: 'image/png',
      aspectRatio,
      label: t('modes.pdf.clipboardImageLabel')
    }
    rememberStamp(payload)
    placeStampOnPage(targetSlot, payload, u, v)
    return true
  }

  function rememberStamp(stamp: StampPayload): void {
    armedStamp = stamp
    if (!savedStamps.some((s) => s.imageBytes === stamp.imageBytes)) {
      savedStamps.unshift(stamp)
      if (savedStamps.length > 6) savedStamps.pop()
    }
  }

  function sendPassageToClaudeOrClipboard(cleanedPassage: string, pageNum: number): void {
    if (!ctx.doc.untitled && ctx.doc.path) {
      void api.integrations
        .sendAtMention(ctx.doc.path, pageNum, Math.max(pageNum, selectionEndPage))
        .then((sent) => {
          if (sent) {
            ctx.notify(t('modes.pdf.notify.sentPageRef', { page: String(pageNum) }), 'success')
          } else {
            const rel = relativeFrom(ctx.root(), ctx.doc.path) ?? basename(ctx.doc.path)
            const ref = buildAgentReference(rel, pageNum, selectionEndPage)
            api.clipboard.write(`${ref}\n\n${cleanedPassage}`)
            ctx.notify(t('modes.pdf.notify.copiedRefAndPassage', { ref }), 'info')
          }
        })
        .catch(() => {})
    }
  }

  // ---------------------------------------------------------------------------
  // Navigation, Scroll-Spy & Toolbar / Floating Bars / Status Bar Builders
  // ---------------------------------------------------------------------------

  function setCurrentPageIndex(nextIdx: number, updateSingleClass = true): void {
    const pages = history.current.pages
    if (pages.length === 0) return
    const clamped = Math.max(0, Math.min(pages.length - 1, nextIdx))
    const changed = clamped !== currentPageIndex
    currentPageIndex = clamped

    if (updateSingleClass && layoutMode === 'single') {
      pageSlots.forEach((ps, idx) => {
        ps.slotEl.classList.toggle('is-current-single', idx === currentPageIndex)
      })
      const curSlot = pageSlots[currentPageIndex]
      if (curSlot) {
        curSlot.isIntersecting = true
        void renderPageSlot(curSlot)
      }
    }

    if (changed) {
      syncPageIndicatorUi()
      railPanel?.setActivePage(currentPageIndex)
      ctx.onSelectionChange()
    }
  }

  function jumpToPage(
    pageIndex: number,
    opts?: { yRatio?: number; smooth?: boolean }
  ): void {
    const pages = history.current.pages
    if (pages.length === 0) return
    const clamped = Math.max(0, Math.min(pages.length - 1, pageIndex))
    setCurrentPageIndex(clamped, true)

    const ps = pageSlots[clamped]
    if (!ps || !scrollerEl) return

    if (layoutMode === 'single') {
      scrollerEl.scrollTop = Math.round((opts?.yRatio ?? 0) * ps.cssHeight)
      return
    }

    const scrollerRect = scrollerEl.getBoundingClientRect()
    const slotRect = ps.slotEl.getBoundingClientRect()
    const targetTop =
      scrollerEl.scrollTop +
      (slotRect.top - scrollerRect.top) -
      (annotateOpen ? 52 : 16) +
      (opts?.yRatio ?? 0) * ps.cssHeight
    scrollerEl.scrollTo({
      top: Math.max(0, targetTop),
      behavior: opts?.smooth ? 'smooth' : 'auto'
    })
  }

  function handleViewportScroll(): void {
    if (!scrollerEl || layoutMode === 'single') return
    if (scrollRaf !== null) return
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null
      if (!scrollerEl || pageSlots.length === 0) return
      const scrollerRect = scrollerEl.getBoundingClientRect()
      const probeY = scrollerRect.top + scrollerRect.height * 0.36
      let bestIdx = currentPageIndex
      let bestDist = Infinity
      for (let i = 0; i < pageSlots.length; i++) {
        const r = pageSlots[i].slotEl.getBoundingClientRect()
        if (r.top <= probeY && r.bottom >= probeY) {
          bestIdx = i
          break
        }
        const dist = Math.min(Math.abs(r.top - probeY), Math.abs(r.bottom - probeY))
        if (dist < bestDist) {
          bestDist = dist
          bestIdx = i
        }
      }
      setCurrentPageIndex(bestIdx, false)
    })
  }

  function setReadingTheme(theme: PdfReadingTheme, manual = true): void {
    if (manual) userPickedTheme = true
    readingTheme = theme
    if (rootEl) rootEl.dataset.pdfTheme = readingTheme
    syncStatusBar()
  }

  function setLayoutMode(nextLayout: PdfLayoutMode): void {
    if (layoutMode === nextLayout) return
    const keepPage = currentPageIndex
    layoutMode = nextLayout
    if (rootEl) rootEl.dataset.pdfLayout = layoutMode
    pageSlots.forEach((ps, idx) => {
      ps.slotEl.classList.toggle('is-current-single', idx === keepPage)
    })
    updateAllSlotSizes(true)
    jumpToPage(keepPage, { smooth: false })
  }

  function setZoomPreset(mode: 'fit-width' | 'fit-page' | 'custom', zoomVal?: number): void {
    zoomMode = mode
    if (mode === 'custom' && typeof zoomVal === 'number') {
      customZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoomVal))
    }
    updateAllSlotSizes(true)
  }

  function setAnnotateOpen(open: boolean): void {
    annotateOpen = open
    if (!annotateOpen) {
      sigPopover?.close()
      sigPopover = null
      setActiveTool('select')
    }
    rootEl?.classList.toggle('has-annot-bar', annotateOpen)
    if (annotBarEl) annotBarEl.hidden = !annotateOpen
    annotateBtnEl?.setAttribute('aria-pressed', String(annotateOpen))
    if (annotateOpen) renderAnnotBar()
  }

  function setActiveTool(tool: AnnotationTool): void {
    activeTool = tool
    if (rootEl) rootEl.dataset.tool = activeTool
    renderAnnotBar()
  }

  function setRailOpen(open: boolean, targetTab?: PdfRailTab): void {
    railOpen = open
    if (targetTab) railTab = targetTab
    syncRailLayout()
  }

  function syncRailLayout(): void {
    if (!slots) return
    slots.rail.hidden = !railOpen
    railBtnEl?.setAttribute('aria-pressed', String(railOpen))
    if (!railOpen) return

    if (!railPanel) {
      railPanel = new PdfRailPanel(railTab, {
        onClose: () => setRailOpen(false),
        onTabChange: (t) => {
          railTab = t
        },
        onJumpToPage: (idx) => jumpToPage(idx, { smooth: true }),
        onSelectOutline: (node) => {
          if (node.url) ctx.openExternal(node.url)
          else if (node.dest) void navigateToPdfDestination(node.dest)
        },
        onRenderThumbnail: renderThumbnailCanvas,
        onRotatePage: rotatePageAt,
        onReorderPage: reorderPage,
        onDeletePage: deletePageAt,
        onInsertBlankAfter: insertBlankPageAfter,
        onMergePdfAfter: (idx) => void mergeExternalPdfAfter(idx),
        onExtractPage: (idx) => void extractSingleOrCurrentPage(idx),
        onSelectAnnotation: (annotId, pageIdx) => {
          jumpToPage(pageIdx, { smooth: true })
          selectAnnotation(annotId)
        },
        onUpdateAnnotationComment: (annotId, comment) => {
          const snap = history.current
          history.push({
            ...snap,
            annotations: snap.annotations.map((a) =>
              a.id === annotId && 'comment' in a ? { ...a, comment } : a
            )
          })
          for (const ps of pageSlots) {
            if (ps.isIntersecting) renderAnnotationsForSlot(ps)
          }
          syncDirtyAndChrome()
        },
        onDeleteAnnotation: deleteAnnotationById,
        onExportNotesMarkdown: () => void exportHighlightsAndNotesMarkdown()
      })
      railPanel.setOutline(outlineNodes)
      slots.rail.replaceChildren(railPanel.el)
    } else if (!railPanel.el.isConnected) {
      slots.rail.replaceChildren(railPanel.el)
    } else if (railPanel.currentTab !== railTab) {
      railPanel.setTab(railTab)
    }
    syncRailState()
  }

  function syncRailState(): void {
    const snap = history.current
    const validIds = new Set(snap.pages.map((p) => p.id))
    const annotCount = snap.annotations.filter((a) => validIds.has(a.pageId)).length
    if (railBadgeEl) {
      railBadgeEl.textContent = String(annotCount)
      railBadgeEl.hidden = annotCount === 0
    }
    railPanel?.updateState({
      pages: snap.pages,
      annotations: snap.annotations,
      activePageIndex: currentPageIndex,
      selectedAnnotId
    })
  }

  function syncDirtyAndChrome(): void {
    ctx.onDirtyChange(history.isDirty())
    syncChromeAll()
  }

  function syncChromeAll(): void {
    syncPageIndicatorUi()
    syncZoomUi()
    syncRailState()
    syncStatusBar()
    if (annotateOpen) renderAnnotBar()
  }

  function syncPageIndicatorUi(): void {
    const total = history.current.pages.length
    if (pageInputEl && document.activeElement !== pageInputEl) {
      pageInputEl.value = total > 0 ? String(currentPageIndex + 1) : '0'
    }
    if (pageTotalEl) pageTotalEl.textContent = t('modes.pdf.toolbar.pageTotal', { total: String(total) })
    if (prevPageBtn) prevPageBtn.disabled = currentPageIndex <= 0
    if (nextPageBtn) nextPageBtn.disabled = currentPageIndex >= total - 1
    syncStatusBar()
  }

  function syncZoomUi(): void {
    const pct = formatPercent(effectiveZoom)
    if (zoomBtnEl) {
      const span = zoomBtnEl.querySelector('span')
      if (span) span.textContent = pct
    }
    if (statusZoomBtn) statusZoomBtn.textContent = pct
  }

  function syncStatusBar(): void {
    const pages = history.current.pages
    const total = pages.length
    if (statusLeftEl) {
      if (total === 0) {
        statusLeftEl.textContent = t('modes.pdf.status.noPages')
      } else {
        const curDesc = pages[currentPageIndex] ?? pages[0]
        const disp = displayedPageSizePt(curDesc)
        const sizeLabel = formatPageDimensionsLabel(disp.widthPt, disp.heightPt)
        const validIds = new Set(pages.map((p) => p.id))
        const annotCount = history.current.annotations.filter((a) => validIds.has(a.pageId)).length
        const parts = [t('modes.pdf.status.pagesCount', { count: total })]
        if (sizeLabel) parts.push(sizeLabel)
        if (annotCount > 0) {
          parts.push(t('modes.pdf.status.annotationsCount', { count: annotCount }))
        }
        if (selectedPassageText) {
          const words = countPdfWords(selectedPassageText)
          parts.push(t('modes.pdf.status.selectedWords', { count: words }))
        }
        statusLeftEl.textContent = parts.join(' · ')
      }
    }

    if (statusPageEl) {
      statusPageEl.textContent =
        total > 0
          ? t('modes.pdf.status.pageOf', {
              current: String(currentPageIndex + 1),
              total: String(total)
            })
          : t('modes.pdf.status.noPages')
    }
    if (statusThemeBtn) {
      statusThemeBtn.textContent =
        readingTheme === 'dark'
          ? t('modes.pdf.theme.dark')
          : readingTheme === 'sepia'
            ? t('modes.pdf.theme.sepia')
            : t('modes.pdf.theme.paper')
    }
    if (statusZoomBtn) {
      statusZoomBtn.textContent = formatPercent(effectiveZoom)
    }
  }

  // ---------------------------------------------------------------------------
  // Mode Toolbar (`slots.toolbar` — 4 Compact Controls in 34px Tab Bar!)
  // ---------------------------------------------------------------------------

  function buildToolbar(toolbarSlot: HTMLElement): void {
    const wrap = h('div', 'pdf-toolbar')

    // 1. Compact Page & Zoom group: ‹ [4] / 32 › | 110% ▾
    const navGroup = h('div', 'pdf-nav-group')

    const prevBtn = h('button', 'pdf-tb-step')
    prevBtn.type = 'button'
    prevBtn.title = t('modes.pdf.toolbar.prevPageTitle')
    prevBtn.append(svgIcon('arrowLeft'))
    prevBtn.addEventListener('click', () => jumpToPage(currentPageIndex - 1, { smooth: true }))
    prevPageBtn = prevBtn

    const pageInp = h('input', 'pdf-page-input')
    pageInp.type = 'text'
    pageInp.inputMode = 'numeric'
    pageInp.title = t('modes.pdf.toolbar.jumpPageTitle')
    pageInp.setAttribute('aria-label', t('modes.pdf.toolbar.currentPageAria'))
    pageInp.setAttribute('data-own-keys', '1')
    pageInp.addEventListener('focus', () => pageInp.select())
    pageInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        const num = parseInt(pageInp.value.trim(), 10)
        if (Number.isFinite(num)) {
          jumpToPage(num - 1, { smooth: false })
        }
        pageInp.blur()
      } else if (e.key === 'Escape') {
        syncPageIndicatorUi()
        pageInp.blur()
      }
    })
    pageInp.addEventListener('blur', () => syncPageIndicatorUi())
    pageInputEl = pageInp

    const totalSpan = h('span', 'pdf-page-total', t('modes.pdf.toolbar.pageTotal', { total: '0' }))
    pageTotalEl = totalSpan

    const nextBtn = h('button', 'pdf-tb-step')
    nextBtn.type = 'button'
    nextBtn.title = t('modes.pdf.toolbar.nextPageTitle')
    nextBtn.append(svgIcon('arrowRight'))
    nextBtn.addEventListener('click', () => jumpToPage(currentPageIndex + 1, { smooth: true }))
    nextPageBtn = nextBtn

    const zoomBtn = h('button', 'pdf-zoom-btn')
    zoomBtn.type = 'button'
    zoomBtn.title = t('modes.pdf.toolbar.zoomLayoutTitle')
    zoomBtn.append(h('span', '', formatPercent(effectiveZoom)), svgIcon('chevronDown'))
    zoomBtn.addEventListener('click', () => {
      void openZoomMenu(zoomBtn)
    })
    zoomBtnEl = zoomBtn

    navGroup.append(prevBtn, pageInp, totalSpan, nextBtn, h('span', 'pdf-tb-sep'), zoomBtn)

    // 2. Annotate Toggle Button
    const annotBtn = h('button', 'ed-tb-btn')
    annotBtn.type = 'button'
    annotBtn.title = t('modes.pdf.toolbar.annotateTitle')
    annotBtn.setAttribute('aria-pressed', String(annotateOpen))
    annotBtn.append(svgIcon('highlighter', 'ed-tb-ic'), h('span', '', t('modes.pdf.toolbar.annotate')))
    annotBtn.addEventListener('click', () => setAnnotateOpen(!annotateOpen))
    annotateBtnEl = annotBtn

    // 3. Sidebar Rail Toggle Button (Outline / Pages / Notes + count badge)
    const railBtn = h('button', 'ed-tb-btn')
    railBtn.type = 'button'
    railBtn.title = t('modes.pdf.toolbar.toggleRailTitle')
    railBtn.setAttribute('aria-pressed', String(railOpen))
    const badge = h('span', 'pdf-tb-badge', '0')
    badge.hidden = true
    railBadgeEl = badge
    railBtn.append(svgIcon('outline', 'ed-tb-ic'), badge)
    railBtn.addEventListener('click', () => setRailOpen(!railOpen))
    railBtnEl = railBtn

    // 4. `Aa` Reading Theme & Page Tools Popover
    const aaBtn = h('button', 'ed-tb-btn pdf-aa-btn', 'Aa')
    aaBtn.type = 'button'
    aaBtn.title = t('modes.pdf.toolbar.aaTitle')
    aaBtn.setAttribute('aria-haspopup', 'dialog')
    aaBtn.setAttribute('aria-expanded', String(!!aaPopoverEl))
    aaBtn.addEventListener('click', () => toggleAaPopover())
    aaBtnEl = aaBtn

    wrap.append(navGroup, annotBtn, railBtn, aaBtn)
    toolbarSlot.replaceChildren(wrap)
  }

  async function openZoomMenu(anchorEl: HTMLElement): Promise<void> {
    const items: RichMenuItem[] = [
      {
        id: 'fit-width',
        label: t('modes.pdf.zoom.fitWidth'),
        checked: zoomMode === 'fit-width'
      },
      {
        id: 'fit-page',
        label: t('modes.pdf.zoom.fitPage'),
        checked: zoomMode === 'fit-page'
      },
      { separator: true },
      {
        id: 'layout:continuous',
        label: t('modes.pdf.layout.continuous'),
        checked: layoutMode === 'continuous'
      },
      {
        id: 'layout:single',
        label: t('modes.pdf.layout.single'),
        checked: layoutMode === 'single'
      },
      {
        id: 'layout:spread',
        label: t('modes.pdf.layout.spread'),
        icon: 'columns',
        checked: layoutMode === 'spread'
      },
      { separator: true },
      ...[50, 75, 100, 125, 150, 200, 300, 400].map(
        (pct): RichMenuItem => ({
          id: `pct:${pct}`,
          label: formatPercent(pct / 100),
          checked: zoomMode === 'custom' && Math.round(customZoom * 100) === pct
        })
      )
    ]

    const picked = await showContextMenu(items, anchorFromElement(anchorEl, { align: 'right' }))
    if (!picked) return
    if (picked === 'fit-width') setZoomPreset('fit-width')
    else if (picked === 'fit-page') setZoomPreset('fit-page')
    else if (picked === 'layout:continuous') setLayoutMode('continuous')
    else if (picked === 'layout:single') setLayoutMode('single')
    else if (picked === 'layout:spread') setLayoutMode('spread')
    else if (picked.startsWith('pct:')) setZoomPreset('custom', Number(picked.slice(4)) / 100)
  }

  // ---------------------------------------------------------------------------
  // Floating Top-Center Annotation Studio Bar
  // ---------------------------------------------------------------------------

  let signToolBtnEl: HTMLButtonElement | null = null

  function renderAnnotBar(): void {
    if (!annotBarEl || !annotateOpen) return

    const mkTool = (
      tool: AnnotationTool,
      iconName: IconName,
      label: string,
      tip: string,
      onClick?: () => void
    ): HTMLButtonElement => {
      const btn = h('button', `pdf-tool-btn${activeTool === tool ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.title = tip
      btn.append(svgIcon(iconName), ...(label ? [h('span', '', label)] : []))
      if (!label) btn.classList.add('icon-only')
      btn.addEventListener('click', () => {
        if (onClick) onClick()
        else setActiveTool(activeTool === tool && tool !== 'select' ? 'select' : tool)
      })
      return btn
    }

    const selectBtn = mkTool('select', 'eye', '', t('modes.pdf.tool.selectTip'), () =>
      setActiveTool('select')
    )

    const hlBtn = mkTool(
      'highlight',
      'highlighter',
      t('modes.pdf.annot.kind.highlight'),
      t('modes.pdf.tool.highlightTip'),
      () => {
        if (applyTextMarkupFromCurrentSelection('highlight', markupColor)) return
        setActiveTool(activeTool === 'highlight' ? 'select' : 'highlight')
      }
    )

    const ulBtn = mkTool('underline', 'underline', '', t('modes.pdf.tool.underlineTip'), () => {
      if (applyTextMarkupFromCurrentSelection('underline', markupColor)) return
      setActiveTool(activeTool === 'underline' ? 'select' : 'underline')
    })

    const stBtn = mkTool('strikeout', 'strike', '', t('modes.pdf.tool.strikeoutTip'), () => {
      if (applyTextMarkupFromCurrentSelection('strikeout', markupColor)) return
      setActiveTool(activeTool === 'strikeout' ? 'select' : 'strikeout')
    })

    const textBtn = mkTool('freetext', 'font', t('modes.pdf.tool.text'), t('modes.pdf.tool.textTip'))
    const inkBtn = mkTool('ink', 'pen', t('modes.pdf.tool.draw'), t('modes.pdf.tool.drawTip'))

    const signBtn = mkTool(
      'stamp',
      'stamp',
      t('modes.pdf.tool.sign'),
      t('modes.pdf.tool.signTip'),
      () => {
        setActiveTool('stamp')
        openSignaturePad()
      }
    )
    signToolBtnEl = signBtn

    const noteBtn = mkTool('note', 'comment', t('modes.pdf.tool.note'), t('modes.pdf.tool.noteTip'))

    // Dynamic Swatches & Size Controls
    const selectedAnnot = selectedAnnotId
      ? history.current.annotations.find((a) => a.id === selectedAnnotId)
      : null
    const useInkPalette =
      activeTool === 'freetext' ||
      activeTool === 'ink' ||
      selectedAnnot?.kind === 'freetext' ||
      selectedAnnot?.kind === 'ink'

    const swatchRow = h('div', 'pdf-swatch-row')
    const colorOrder = useInkPalette ? INK_COLOR_ORDER : MARKUP_COLOR_ORDER
    const currentActiveColor = selectedAnnot
      ? selectedAnnot.kind === 'stamp'
        ? markupColor
        : selectedAnnot.color
      : useInkPalette
        ? inkColor
        : markupColor

    for (const cid of colorOrder) {
      const def = PDF_INK_COLORS[cid]
      const dot = h('button', `pdf-color-dot${currentActiveColor === cid ? ' is-active' : ''}`)
      dot.type = 'button'
      dot.title = pdfColorLabel(cid)
      dot.style.setProperty('--swatch', def.hex)
      dot.addEventListener('click', () => {
        if (useInkPalette) inkColor = cid
        if (cid !== 'ink') markupColor = cid
        if (selectedAnnot && selectedAnnot.kind !== 'stamp') {
          recolorSelectedAnnotation(selectedAnnot.id, cid)
        }
        renderAnnotBar()
      })
      swatchRow.append(dot)
    }

    const extraControls: HTMLElement[] = []

    if (activeTool === 'freetext' || selectedAnnot?.kind === 'freetext') {
      const sizeSel = h('select', 'pdf-size-select')
      sizeSel.title = t('modes.pdf.tool.textSizeTitle')
      sizeSel.setAttribute('data-own-keys', '1')
      const curSize = selectedAnnot?.kind === 'freetext' ? selectedAnnot.fontSizePt : freeTextSizePt
      for (const pt of [10, 12, 14, 16, 18, 22, 28, 36]) {
        const opt = document.createElement('option')
        opt.value = String(pt)
        opt.textContent = t('modes.pdf.ptUnit', { size: String(pt) })
        sizeSel.append(opt)
      }
      sizeSel.value = String(curSize)
      sizeSel.addEventListener('change', () => {
        const nextPt = Number(sizeSel.value) || 14
        freeTextSizePt = nextPt
        if (selectedAnnot?.kind === 'freetext') {
          const snap = history.current
          history.push({
            ...snap,
            annotations: snap.annotations.map((a) =>
              a.id === selectedAnnot.id && a.kind === 'freetext'
                ? { ...a, fontSizePt: nextPt }
                : a
            )
          })
          for (const ps of pageSlots) {
            if (ps.desc.id === selectedAnnot.pageId) renderAnnotationsForSlot(ps)
          }
          syncDirtyAndChrome()
        }
      })
      extraControls.push(sizeSel)
    } else if (activeTool === 'ink' || selectedAnnot?.kind === 'ink') {
      const strokeSel = h('select', 'pdf-size-select')
      strokeSel.title = t('modes.pdf.tool.inkThicknessTitle')
      strokeSel.setAttribute('data-own-keys', '1')
      const curW = selectedAnnot?.kind === 'ink' ? selectedAnnot.strokeWidthPt : inkStrokeWidthPt
      for (const [val, label] of [
        [1.2, t('modes.pdf.inkWidth.fine')],
        [2.2, t('modes.pdf.inkWidth.medium')],
        [3.8, t('modes.pdf.inkWidth.bold')],
        [6, t('modes.pdf.inkWidth.marker')]
      ] as const) {
        const opt = document.createElement('option')
        opt.value = String(val)
        opt.textContent = label
        strokeSel.append(opt)
      }
      strokeSel.value = String(curW)
      strokeSel.addEventListener('change', () => {
        const nextW = Number(strokeSel.value) || 2.2
        inkStrokeWidthPt = nextW
        if (selectedAnnot?.kind === 'ink') {
          const snap = history.current
          history.push({
            ...snap,
            annotations: snap.annotations.map((a) =>
              a.id === selectedAnnot.id && a.kind === 'ink'
                ? { ...a, strokeWidthPt: nextW }
                : a
            )
          })
          for (const ps of pageSlots) {
            if (ps.desc.id === selectedAnnot.pageId) renderAnnotationsForSlot(ps)
          }
          syncDirtyAndChrome()
        }
      })
      extraControls.push(strokeSel)
    }

    const undoBtn = h('button', 'pdf-tool-btn icon-only')
    undoBtn.type = 'button'
    undoBtn.title = t('modes.pdf.tool.undoTitle')
    undoBtn.disabled = !history.canUndo()
    undoBtn.append(svgIcon('undo'))
    undoBtn.addEventListener('click', () => performUndo())

    if (selectedAnnot) {
      const delSelBtn = h('button', 'pdf-tool-btn icon-only')
      delSelBtn.type = 'button'
      delSelBtn.title = t('modes.pdf.tool.deleteSelectedTitle')
      delSelBtn.append(svgIcon('trash'))
      delSelBtn.addEventListener('click', () => deleteAnnotationById(selectedAnnot.id))
      extraControls.push(delSelBtn)
    }

    const closeBarBtn = h('button', 'pdf-tool-btn icon-only')
    closeBarBtn.type = 'button'
    closeBarBtn.title = t('modes.pdf.tool.hideBarTitle')
    closeBarBtn.append(svgIcon('close'))
    closeBarBtn.addEventListener('click', () => setAnnotateOpen(false))

    annotBarEl.replaceChildren(
      selectBtn,
      h('span', 'pdf-annot-sep'),
      hlBtn,
      ulBtn,
      stBtn,
      h('span', 'pdf-annot-sep'),
      textBtn,
      inkBtn,
      signBtn,
      noteBtn,
      h('span', 'pdf-annot-sep'),
      swatchRow,
      ...extraControls,
      h('span', 'pdf-annot-sep'),
      undoBtn,
      closeBarBtn
    )
  }

  function openSignaturePad(): void {
    sigPopover?.close()
    const anchor = signToolBtnEl ?? annotateBtnEl ?? rootEl
    if (!anchor) return
    sigPopover = new SignaturePadPopover({
      anchorEl: anchor,
      savedStamps,
      onSelectStamp: (payload, remember = true) => {
        if (remember) rememberStamp(payload)
        else armedStamp = payload
        setActiveTool('stamp')
        ctx.notify(t('modes.pdf.notify.clickToPlaceStamp'), 'info')
      },
      onNotify: (msg, kind) => ctx.notify(msg, kind),
      onClose: () => {
        sigPopover = null
      }
    })
  }

  // ---------------------------------------------------------------------------
  // `Aa` Reading Theme & Page Tools Popover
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

  function toggleAaPopover(): void {
    if (aaPopoverEl) {
      closeAaPopover()
      return
    }
    if (!aaBtnEl) return

    const pop = h('div', 'pdf-aa-popover')
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', t('modes.pdf.aa.dialogAria'))
    pop.setAttribute('data-own-keys', '1')

    // 1. Reading Theme (`Paper` | `Warm Sepia` | `Smart Dark`)
    const themeSec = h('div', 'pdf-aa-group')
    themeSec.append(h('div', 'pdf-aa-label', t('modes.pdf.aa.readingTheme')))
    const themeSeg = h('div', 'pdf-aa-seg')
    for (const [id, label] of [
      ['paper', t('modes.pdf.theme.paper')],
      ['sepia', t('modes.pdf.theme.sepia')],
      ['dark', t('modes.pdf.theme.dark')]
    ] as const) {
      const b = h('button', `pdf-aa-seg-btn${readingTheme === id ? ' is-active' : ''}`, label)
      b.type = 'button'
      b.addEventListener('click', () => {
        setReadingTheme(id, true)
        for (const c of themeSeg.children) c.classList.remove('is-active')
        b.classList.add('is-active')
      })
      themeSeg.append(b)
    }
    themeSec.append(themeSeg)

    // 2. Page Layout (`Continuous` | `Single` | `Spread`)
    const layoutSec = h('div', 'pdf-aa-group')
    layoutSec.append(h('div', 'pdf-aa-label', t('modes.pdf.aa.pageLayout')))
    const layoutSeg = h('div', 'pdf-aa-seg')
    for (const [id, label] of [
      ['continuous', t('modes.pdf.aa.layoutScroll')],
      ['single', t('modes.pdf.aa.layoutSingle')],
      ['spread', t('modes.pdf.aa.layoutSpread')]
    ] as const) {
      const b = h('button', `pdf-aa-seg-btn${layoutMode === id ? ' is-active' : ''}`, label)
      b.type = 'button'
      b.addEventListener('click', () => {
        setLayoutMode(id)
        for (const c of layoutSeg.children) c.classList.remove('is-active')
        b.classList.add('is-active')
      })
      layoutSeg.append(b)
    }
    layoutSec.append(layoutSeg)

    // 3. Structural Page Tools & Exports
    const actionsSec = h('div', 'pdf-aa-actions')
    const addAct = (label: string, iconName: IconName, fn: () => void): void => {
      const btn = h('button', 'pdf-aa-act-btn')
      btn.type = 'button'
      btn.append(svgIcon(iconName, 'ic-xs'), h('span', '', label))
      btn.addEventListener('click', () => {
        closeAaPopover()
        fn()
      })
      actionsSec.append(btn)
    }

    addAct(t('modes.pdf.aa.rotateLeft'), 'rotateCcw', () => rotatePageAt(currentPageIndex, -90))
    addAct(t('modes.pdf.aa.rotateRight'), 'rotateCw', () => rotatePageAt(currentPageIndex, 90))
    addAct(t('modes.pdf.aa.insertBlank'), 'plus', () => insertBlankPageAfter(currentPageIndex))
    addAct(t('modes.pdf.aa.mergeAnotherPdf'), 'filePdf', () => void mergeExternalPdfAfter(currentPageIndex))
    pop.append(themeSec, layoutSec, h('div', 'pdf-aa-sep'), actionsSec)

    const exportSec = h('div', 'pdf-aa-actions')
    const addExp = (label: string, iconName: IconName, fn: () => void): void => {
      const btn = h('button', 'pdf-aa-act-btn')
      btn.type = 'button'
      btn.append(svgIcon(iconName, 'ic-xs'), h('span', '', label))
      btn.addEventListener('click', () => {
        closeAaPopover()
        fn()
      })
      exportSec.append(btn)
    }

    addExp(t('modes.pdf.aa.flattenExport'), 'download', () => void exportFlattenedPdfCopy())
    addExp(
      t('modes.pdf.aa.exportNotesMd'),
      'fileMd',
      () => void exportHighlightsAndNotesMarkdown()
    )
    addExp(t('modes.pdf.aa.exportFullTextMd'), 'export', () => void exportFullPdfTextMarkdown())
    if (!ctx.doc.untitled && ctx.doc.path) {
      addExp(t('modes.pdf.aa.openExternalViewer'), 'externalLink', () => {
        ctx.openExternal(ctx.doc.path)
      })
    }

    pop.append(h('div', 'pdf-aa-sep'), exportSec)
    document.body.append(pop)

    const r = aaBtnEl.getBoundingClientRect()
    const popW = 268
    const left = Math.max(10, Math.min(r.right - popW, window.innerWidth - popW - 10))
    const top = Math.min(window.innerHeight - (pop.offsetHeight || 390) - 10, r.bottom + 6)
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(Math.max(8, top))}px`

    aaPopoverEl = pop
    aaBtnEl.setAttribute('aria-expanded', 'true')
    document.addEventListener('mousedown', onOutsideAaDown, true)
    document.addEventListener('keydown', onEscapeAa, true)
  }

  // ---------------------------------------------------------------------------
  // Bottom Status Bar (`slots.status`)
  // ---------------------------------------------------------------------------

  function buildStatusBar(statusSlot: HTMLElement): void {
    const bar = h('div', 'pdf-status')
    const left = h('div', 'pdf-status-left')
    const right = h('div', 'pdf-status-right')

    statusLeftEl = h('span', 'pdf-status-item')
    left.append(statusLeftEl)

    statusPageEl = h('span', 'pdf-status-item')

    statusThemeBtn = h('button', 'pdf-status-item pdf-status-theme-btn', t('modes.pdf.theme.paper'))
    statusThemeBtn.type = 'button'
    statusThemeBtn.title = t('modes.pdf.status.cycleThemeTitle')
    statusThemeBtn.addEventListener('click', () => {
      const next: PdfReadingTheme =
        readingTheme === 'paper' ? 'sepia' : readingTheme === 'sepia' ? 'dark' : 'paper'
      setReadingTheme(next, true)
    })

    statusZoomBtn = h('button', 'pdf-status-item pdf-status-btn', formatPercent(effectiveZoom))
    statusZoomBtn.type = 'button'
    statusZoomBtn.title = t('modes.pdf.status.changeZoomTitle')
    statusZoomBtn.addEventListener('click', () => {
      if (statusZoomBtn) void openZoomMenu(statusZoomBtn)
    })

    right.append(statusPageEl, statusThemeBtn, statusZoomBtn)
    bar.append(left, right)
    statusSlot.replaceChildren(bar)
    syncStatusBar()
  }

  // ---------------------------------------------------------------------------
  // Global Selection Tracking, Pointer-Anchored Wheel Zoom & Keyboard Shortcuts
  // ---------------------------------------------------------------------------

  const onDocumentSelectionChange = (): void => {
    if (!rootEl) return
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !rootEl.contains(sel.anchorNode)) {
      if (selectedPassageText) {
        selectedPassageText = ''
        syncStatusBar()
        ctx.onSelectionChange()
      }
      return
    }
    const cleaned = cleanPdfExtractedText(sel.toString())
    const anchorSlot = (
      sel.anchorNode instanceof HTMLElement ? sel.anchorNode : sel.anchorNode?.parentElement
    )?.closest<HTMLElement>('.pdf-page-slot')
    const focusSlot = (
      sel.focusNode instanceof HTMLElement ? sel.focusNode : sel.focusNode?.parentElement
    )?.closest<HTMLElement>('.pdf-page-slot')

    const pA = anchorSlot ? Number(anchorSlot.dataset.pageIndex ?? currentPageIndex) + 1 : currentPageIndex + 1
    const pB = focusSlot ? Number(focusSlot.dataset.pageIndex ?? pA - 1) + 1 : pA
    selectionStartPage = Math.min(pA, pB)
    selectionEndPage = Math.max(pA, pB)
    selectedPassageText = cleaned
    syncStatusBar()
    ctx.onSelectionChange()
  }

  function handleRootWheel(e: WheelEvent): void {
    if (!(e.ctrlKey || e.metaKey) || !scrollerEl) return
    e.preventDefault()
    e.stopPropagation()

    const prevZoom = effectiveZoom
    const factor = e.deltaY < 0 ? 1.11 : 1 / 1.11
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, prevZoom * factor))
    if (Math.abs(nextZoom - prevZoom) < 0.001) return

    const rect = scrollerEl.getBoundingClientRect()
    const ptrX = e.clientX - rect.left
    const ptrY = e.clientY - rect.top
    const contentX = scrollerEl.scrollLeft + ptrX
    const contentY = scrollerEl.scrollTop + ptrY

    zoomMode = 'custom'
    customZoom = nextZoom
    updateAllSlotSizes(true)

    const ratio = effectiveZoom / (prevZoom || 1)
    scrollerEl.scrollLeft = Math.max(0, contentX * ratio - ptrX)
    scrollerEl.scrollTop = Math.max(0, contentY * ratio - ptrY)
  }

  function handleRootKeyDown(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null
    const inEditable =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      !!target?.isContentEditable

    const mod = e.ctrlKey || e.metaKey

    if (mod && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      e.stopPropagation()
      openSearchBar()
      return
    }

    if (inEditable) return

    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      e.stopPropagation()
      if (e.shiftKey) performRedo()
      else performUndo()
      return
    }

    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault()
      e.stopPropagation()
      performRedo()
      return
    }

    if (mod && e.key.toLowerCase() === 'c') {
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed && rootEl?.contains(sel.anchorNode)) {
        const cleaned = cleanPdfExtractedText(sel.toString())
        if (cleaned) {
          e.preventDefault()
          e.stopPropagation()
          api.clipboard.write(cleaned)
          return
        }
      }
    }

    if (mod && e.key.toLowerCase() === 'v') {
      e.preventDefault()
      e.stopPropagation()
      void pasteClipboardImageStamp()
      return
    }

    if (e.altKey && !mod && !e.shiftKey && e.key === 'ArrowLeft') {
      if (navigateJumpBack()) {
        e.preventDefault()
        e.stopPropagation()
      }
      return
    }

    if (e.altKey && !mod && !e.shiftKey && e.key === 'ArrowRight') {
      if (navigateJumpForward()) {
        e.preventDefault()
        e.stopPropagation()
      }
      return
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selectedAnnotId) {
        e.preventDefault()
        e.stopPropagation()
        deleteAnnotationById(selectedAnnotId)
      }
      return
    }

    if (e.key === 'Escape') {
      if (selectedAnnotId) {
        e.preventDefault()
        selectAnnotation(null)
      } else if (activeTool !== 'select') {
        e.preventDefault()
        setActiveTool('select')
      } else if (searchOpen) {
        e.preventDefault()
        closeSearchBar()
      }
      return
    }

    if (!mod && !e.altKey) {
      const k = e.key.toLowerCase()
      if (k === 'v') {
        e.preventDefault()
        setActiveTool('select')
        return
      }
      if (k === 'h') {
        e.preventDefault()
        if (applyTextMarkupFromCurrentSelection('highlight', markupColor)) return
        setAnnotateOpen(true)
        setActiveTool(activeTool === 'highlight' ? 'select' : 'highlight')
        return
      }
      if (k === 'u') {
        e.preventDefault()
        if (applyTextMarkupFromCurrentSelection('underline', markupColor)) return
        setAnnotateOpen(true)
        setActiveTool(activeTool === 'underline' ? 'select' : 'underline')
        return
      }
      if (k === 't') {
        e.preventDefault()
        setAnnotateOpen(true)
        setActiveTool(activeTool === 'freetext' ? 'select' : 'freetext')
        return
      }
      if (k === 'd') {
        e.preventDefault()
        setAnnotateOpen(true)
        setActiveTool(activeTool === 'ink' ? 'select' : 'ink')
        return
      }
      if (k === 's') {
        e.preventDefault()
        setAnnotateOpen(true)
        setActiveTool('stamp')
        openSignaturePad()
        return
      }
      if (k === 'n') {
        e.preventDefault()
        setAnnotateOpen(true)
        setActiveTool(activeTool === 'note' ? 'select' : 'note')
        return
      }
      if (k === 'r') {
        e.preventDefault()
        rotatePageAt(currentPageIndex, e.shiftKey ? -90 : 90)
        return
      }
      if (e.key === 'PageDown' || (layoutMode === 'single' && e.key === 'ArrowRight')) {
        e.preventDefault()
        jumpToPage(currentPageIndex + 1, { smooth: layoutMode !== 'single' })
        return
      }
      if (e.key === 'PageUp' || (layoutMode === 'single' && e.key === 'ArrowLeft')) {
        e.preventDefault()
        jumpToPage(currentPageIndex - 1, { smooth: layoutMode !== 'single' })
        return
      }
      if (e.key === 'Home') {
        e.preventDefault()
        jumpToPage(0, { smooth: false })
        return
      }
      if (e.key === 'End') {
        e.preventDefault()
        jumpToPage(history.current.pages.length - 1, { smooth: false })
      }
    }
  }

  // ---------------------------------------------------------------------------
  // EditorModeInstance Contract Implementation
  // ---------------------------------------------------------------------------

  function mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
    unmount()
    slots = nextSlots

    const root = h('div', `pdf-root${annotateOpen ? ' has-annot-bar' : ''}`)
    root.tabIndex = 0
    root.dataset.pdfTheme = readingTheme
    root.dataset.pdfLayout = layoutMode
    root.dataset.tool = activeTool

    // Floating Annotation Bar
    const annotBar = h('div', 'pdf-annot-bar')
    annotBar.hidden = !annotateOpen
    annotBarEl = annotBar

    // Floating Search Bar (`Mod+F`)
    const sBar = h('div', 'pdf-search-bar')
    sBar.hidden = !searchOpen
    sBar.setAttribute('data-own-keys', '1')
    const sInp = h('input', 'pdf-search-input')
    sInp.type = 'search'
    sInp.placeholder = t('modes.pdf.search.placeholder')
    sInp.value = searchQuery
    const sCount = h('span', 'pdf-search-count', '')
    const sPrev = h('button', 'pdf-icon-btn')
    sPrev.type = 'button'
    sPrev.title = t('modes.pdf.search.prevMatchTitle')
    sPrev.append(svgIcon('chevronUp', 'ic-xs'))
    sPrev.addEventListener('click', () => stepSearchMatch(-1))
    const sNext = h('button', 'pdf-icon-btn')
    sNext.type = 'button'
    sNext.title = t('modes.pdf.search.nextMatchTitle')
    sNext.append(svgIcon('chevronDown', 'ic-xs'))
    sNext.addEventListener('click', () => stepSearchMatch(1))
    const sClose = h('button', 'pdf-icon-btn')
    sClose.type = 'button'
    sClose.title = t('modes.pdf.search.closeTitle')
    sClose.append(svgIcon('close', 'ic-xs'))
    sClose.addEventListener('click', () => closeSearchBar())

    let searchDebounce: number | null = null
    sInp.addEventListener('input', () => {
      if (searchDebounce !== null) window.clearTimeout(searchDebounce)
      searchDebounce = window.setTimeout(() => {
        searchDebounce = null
        void runFullDocumentSearch(sInp.value)
      }, 120)
    })
    sInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        stepSearchMatch(e.shiftKey ? -1 : 1)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        closeSearchBar()
      }
    })

    sBar.append(svgIcon('search', 'ic-xs'), sInp, sCount, sPrev, sNext, sClose)
    searchBarEl = sBar
    searchInputEl = sInp
    searchCountEl = sCount
    searchPrevBtnEl = sPrev
    searchNextBtnEl = sNext
    searchCloseBtnEl = sClose

    // Scrollable Multi-Page Stage + Password/Error State Overlay
    const scroller = h('div', 'pdf-scroller')
    const stage = h('div', 'pdf-pages-stage')
    scroller.append(stage)
    scroller.addEventListener('scroll', handleViewportScroll, { passive: true })

    const stateOverlay = h('div', 'pdf-state-overlay')
    stateOverlay.hidden = true

    root.append(annotBar, sBar, scroller, stateOverlay)
    root.addEventListener('wheel', handleRootWheel, { passive: false })
    root.addEventListener('keydown', handleRootKeyDown)

    // OS Image Drag-and-Drop Stamp handler (`byndery:drop-image` from main.ts!)
    root.addEventListener('byndery:drop-image', (ev) => {
      const detail = (ev as CustomEvent<{ path?: string; paths?: string[]; x?: number; y?: number }>).detail
      const paths = detail?.paths ?? (detail?.path ? [detail.path] : [])
      const imgPath = paths.find((p) => /\.(?:png|jpe?g)$/i.test(p))
      if (!imgPath) return
      void (async () => {
        try {
          const bytes = await api.fs.readBytes(imgPath)
          const isJpg = /\.jpe?g$/i.test(imgPath) || (bytes[0] === 0xff && bytes[1] === 0xd8)
          const mimeType = isJpg ? 'image/jpeg' : 'image/png'
          const aspectRatio = await measureImageBytesAspect(bytes, mimeType)
          const payload: StampPayload = {
            imageBytes: bytes,
            mimeType,
            aspectRatio,
            label: basename(imgPath)
          }
          rememberStamp(payload)

          let targetSlot = pageSlots[currentPageIndex]
          let u = 0.5
          let v = 0.5
          if (typeof detail?.x === 'number' && typeof detail?.y === 'number') {
            const hit = document
              .elementsFromPoint(detail.x, detail.y)
              .find((el) => el.classList.contains('pdf-page-slot')) as HTMLElement | undefined
            if (hit) {
              const idx = Number(hit.dataset.pageIndex ?? currentPageIndex)
              targetSlot = pageSlots[idx] ?? targetSlot
              const r = hit.getBoundingClientRect()
              u = clamp01((detail.x - r.left) / (r.width || 1))
              v = clamp01((detail.y - r.top) / (r.height || 1))
            }
          }
          if (targetSlot) {
            placeStampOnPage(targetSlot, payload, u, v)
            ctx.notify(t('modes.pdf.notify.placedStamp', { file: basename(imgPath) }), 'success')
          }
        } catch (err) {
          ctx.notify(t('modes.pdf.notify.dropStampFailed', { error: String(err) }), 'error')
        }
      })()
    })

    host.replaceChildren(root)
    rootEl = root
    scrollerEl = scroller
    stageEl = stage
    stateOverlayEl = stateOverlay

    document.addEventListener('selectionchange', onDocumentSelectionChange)

    if (typeof ResizeObserver !== 'undefined') {
      scrollerResizeObserver = new ResizeObserver(() => {
        if (!disposed && (zoomMode === 'fit-width' || zoomMode === 'fit-page')) {
          updateAllSlotSizes(true)
        }
      })
      scrollerResizeObserver.observe(scroller)
    }

    buildToolbar(nextSlots.toolbar)
    buildStatusBar(nextSlots.status)
    syncRailLayout()

    const curBinaryRev = ctx.doc.binaryRev ?? 0
    if (mainPdfDoc && history.current.pages.length > 0 && loadedBinaryRev === curBinaryRev) {
      hideStateOverlay()
      rebuildPageSlots()
      syncChromeAll()
      if (pendingGotoPage !== null) {
        const p = pendingGotoPage
        pendingGotoPage = null
        jumpToPage(p - 1, { smooth: false })
      } else if ((savedScrollTop > 0 || savedScrollLeft > 0) && scrollerEl) {
        scrollerEl.scrollTop = savedScrollTop
        scrollerEl.scrollLeft = savedScrollLeft
      }
      if (searchOpen && searchQuery.trim()) {
        void runFullDocumentSearch(searchQuery)
      }
    } else {
      const incomingBytes = ctx.doc.bytes ? ctx.doc.bytes.slice() : originalBytes
      const preserveExisting = history.current.pages.length > 0 && loadedBinaryRev === curBinaryRev
      void loadMainDocument(incomingBytes, unlockedPassword, preserveExisting)
    }
  }

  function unmount(): void {
    commitCurrentAnnotationEdit()
    closeAaPopover()
    closeNoteCommentPopover()
    sigPopover?.close()
    sigPopover = null

    if (backPillTimer !== null) {
      window.clearTimeout(backPillTimer)
      backPillTimer = null
    }
    backPillEl?.remove()
    backPillEl = null
    backPillLabelEl = null
    backPillPageNumber = null

    if (zoomRasterTimer !== null) {
      window.clearTimeout(zoomRasterTimer)
      zoomRasterTimer = null
    }
    if (scrollRaf !== null) {
      cancelAnimationFrame(scrollRaf)
      scrollRaf = null
    }

    document.removeEventListener('selectionchange', onDocumentSelectionChange)
    scrollerResizeObserver?.disconnect()
    scrollerResizeObserver = null
    pageObserver?.disconnect()
    pageObserver = null
    cancelAllPageRenderTasks()

    if (scrollerEl) {
      savedScrollTop = scrollerEl.scrollTop
      savedScrollLeft = scrollerEl.scrollLeft
    }

    railPanel?.dispose()
    railPanel = null

    if (slots) {
      slots.toolbar.replaceChildren()
      slots.rail.replaceChildren()
      slots.rail.hidden = true
      slots.status.replaceChildren()
      slots = null
    }

    pageSlots = []
    rootEl?.remove()
    rootEl = null
    scrollerEl = null
    stageEl = null
    stateOverlayEl = null
    annotBarEl = null
    searchBarEl = null
    searchInputEl = null
    searchCountEl = null
    searchPrevBtnEl = null
    searchNextBtnEl = null
    searchCloseBtnEl = null
    prevPageBtn = null
    nextPageBtn = null
    pageInputEl = null
    pageTotalEl = null
    zoomBtnEl = null
    annotateBtnEl = null
    railBtnEl = null
    railBadgeEl = null
    aaBtnEl = null
    signToolBtnEl = null
    statusLeftEl = null
    statusPageEl = null
    statusThemeBtn = null
    statusZoomBtn = null
  }

  function stashState(): StashedPdfState {
    commitCurrentAnnotationEdit()
    if (scrollerEl) {
      savedScrollTop = scrollerEl.scrollTop
      savedScrollLeft = scrollerEl.scrollLeft
    }
    return {
      readingTheme,
      layoutMode,
      zoomMode,
      customZoom,
      currentPageIndex,
      scrollTop: savedScrollTop,
      scrollLeft: savedScrollLeft,
      railOpen,
      railTab,
      annotateOpen,
      activeTool,
      markupColor,
      inkColor,
      freeTextSizePt,
      inkStrokeWidthPt,
      password: unlockedPassword,
      mergedSources: [...mergedPdfBytes.entries()],
      savedStamps: [...savedStamps],
      historyData: history.exportState()
    }
  }

  function restoreState(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const s = raw as Partial<StashedPdfState>
    if (s.readingTheme === 'paper' || s.readingTheme === 'sepia' || s.readingTheme === 'dark') {
      readingTheme = s.readingTheme
      userPickedTheme = true
    }
    if (s.layoutMode === 'continuous' || s.layoutMode === 'single' || s.layoutMode === 'spread') {
      layoutMode = s.layoutMode
    }
    if (s.zoomMode === 'fit-width' || s.zoomMode === 'fit-page' || s.zoomMode === 'custom') {
      zoomMode = s.zoomMode
    }
    if (typeof s.customZoom === 'number') customZoom = s.customZoom
    if (typeof s.currentPageIndex === 'number') currentPageIndex = s.currentPageIndex
    if (typeof s.scrollTop === 'number') savedScrollTop = s.scrollTop
    if (typeof s.scrollLeft === 'number') savedScrollLeft = s.scrollLeft
    if (typeof s.railOpen === 'boolean') railOpen = s.railOpen
    if (s.railTab === 'outline' || s.railTab === 'pages' || s.railTab === 'notes') {
      railTab = s.railTab
    }
    if (typeof s.annotateOpen === 'boolean') annotateOpen = s.annotateOpen
    if (s.activeTool) activeTool = s.activeTool
    if (s.markupColor) markupColor = s.markupColor
    if (s.inkColor) inkColor = s.inkColor
    if (typeof s.freeTextSizePt === 'number') freeTextSizePt = s.freeTextSizePt
    if (typeof s.inkStrokeWidthPt === 'number') inkStrokeWidthPt = s.inkStrokeWidthPt
    if (typeof s.password === 'string') unlockedPassword = s.password

    if (Array.isArray(s.mergedSources)) {
      mergedPdfBytes.clear()
      for (const [id, bytes] of s.mergedSources) {
        mergedPdfBytes.set(id, bytes)
      }
    }
    if (Array.isArray(s.savedStamps)) {
      savedStamps.splice(0, savedStamps.length, ...s.savedStamps)
    }
    if (s.historyData) {
      history.importState(s.historyData)
    }
  }

  function getText(): string {
    if (selectedPassageText) return selectedPassageText
    const curDesc = history.current.pages[currentPageIndex]
    if (curDesc) {
      const cached = indexedPageTexts.get(curDesc.id)
      if (cached) return cleanPdfExtractedText(cached)
    }
    return ''
  }

  function applyExternalChange(_text: string): void {
    // Binary mode uses applyExternalBytes.
  }

  async function applyExternalBytes(bytes: Uint8Array): Promise<void> {
    const keepPage = currentPageIndex
    mergedPdfBytes.clear()
    indexedPageTexts.clear()
    await loadMainDocument(bytes.slice(), unlockedPassword, false)
    jumpToPage(Math.min(keepPage, Math.max(0, history.current.pages.length - 1)), {
      smooth: false
    })
  }

  function markSaved(): void {
    commitCurrentAnnotationEdit()
    loadedBinaryRev = ctx.doc.binaryRev ?? 0
    history.markSaved()
    ctx.onDirtyChange(false)
    syncChromeAll()
  }

  async function serializeBytes(): Promise<Uint8Array> {
    commitCurrentAnnotationEdit()
    if (formHistoryTimer !== null) {
      window.clearTimeout(formHistoryTimer)
      formHistoryTimer = null
    }
    const snap = history.current
    return serializePdfDocument({
      originalBytes,
      password: unlockedPassword,
      pages: snap.pages,
      mergedSources: mergedPdfBytes,
      annotations: snap.annotations,
      formValues: snap.formValues,
      flattenForms: false,
      rasterizeTextToPng: browserCanvasRasterizeText
    })
  }

  function getAgentReference(relPath: string): string | null {
    if (selectedPassageText) {
      return buildAgentReference(relPath, selectionStartPage, selectionEndPage)
    }
    return buildAgentReference(relPath, currentPageIndex + 1)
  }

  function getSelectionRange(): SelectionRangeInfo | null {
    if (selectedPassageText) {
      return {
        startLine: selectionStartPage,
        endLine: selectionEndPage,
        startCol: 1,
        endCol: Math.max(1, selectedPassageText.length),
        text: selectedPassageText,
        isEmpty: false
      }
    }
    const pNum = currentPageIndex + 1
    const curDesc = history.current.pages[currentPageIndex]
    const pageSummary = curDesc ? cleanPdfExtractedText(indexedPageTexts.get(curDesc.id) ?? '') : ''
    return {
      startLine: pNum,
      endLine: pNum,
      startCol: 1,
      endCol: 1,
      text: pageSummary,
      isEmpty: true
    }
  }

  function focus(): void {
    rootEl?.focus({ preventScroll: true })
  }

  function goto(pageNumber: number): void {
    if (!rootEl || history.current.pages.length === 0) {
      pendingGotoPage = pageNumber
      return
    }
    jumpToPage(pageNumber - 1, { smooth: true })
    focus()
  }

  function configure(_nextSettings: EditorSettings, nextDark: boolean): void {
    if (nextDark !== dark) {
      dark = nextDark
      if (!userPickedTheme) {
        setReadingTheme(dark ? 'dark' : 'paper', false)
      }
    }
  }

  function handleAction(actionId: string): boolean {
    switch (actionId) {
      case 'editor.find':
      case 'pdf.find':
        openSearchBar()
        return true
      case 'zoom.in':
        setZoomPreset('custom', Math.min(MAX_ZOOM, Math.round(effectiveZoom * 1.15 * 100) / 100))
        return true
      case 'zoom.out':
        setZoomPreset('custom', Math.max(MIN_ZOOM, Math.round((effectiveZoom / 1.15) * 100) / 100))
        return true
      case 'zoom.reset':
        if (zoomMode === 'fit-width') setZoomPreset('custom', 1.0)
        else setZoomPreset('fit-width')
        return true
      case 'pdf.toggleAnnotate':
        setAnnotateOpen(!annotateOpen)
        return true
      case 'pdf.toggleRail':
        setRailOpen(!railOpen)
        return true
      case 'editor.toggleSplit':
        setLayoutMode(layoutMode === 'spread' ? 'continuous' : 'spread')
        return true
      default:
        return false
    }
  }

  function getCommands(): ModeCommand[] {
    const category = t('modes.pdf.category')
    return [
      {
        id: 'pdf.find',
        label: t('modes.pdf.cmd.find'),
        category,
        shortcut: 'Mod+F',
        run: openSearchBar
      },
      {
        id: 'pdf.toggleAnnotate',
        label: annotateOpen ? t('modes.pdf.cmd.hideAnnotations') : t('modes.pdf.cmd.annotate'),
        category,
        run: () => setAnnotateOpen(!annotateOpen)
      },
      {
        id: 'pdf.toggleRail',
        label: railOpen ? t('modes.pdf.cmd.hideRail') : t('modes.pdf.cmd.showRail'),
        category,
        run: () => setRailOpen(!railOpen)
      },
      {
        id: 'pdf.rotateCw',
        label: t('modes.pdf.cmd.rotateCw'),
        category,
        shortcut: 'R',
        run: () => rotatePageAt(currentPageIndex, 90)
      },
      {
        id: 'pdf.rotateCcw',
        label: t('modes.pdf.cmd.rotateCcw'),
        category,
        shortcut: 'Shift+R',
        run: () => rotatePageAt(currentPageIndex, -90)
      },
      {
        id: 'pdf.insertBlank',
        label: t('modes.pdf.cmd.insertBlank'),
        category,
        run: () => insertBlankPageAfter(currentPageIndex)
      },
      {
        id: 'pdf.mergePdf',
        label: t('modes.pdf.cmd.mergePdf'),
        category,
        run: () => void mergeExternalPdfAfter(currentPageIndex)
      },
      {
        id: 'pdf.extractPage',
        label: t('modes.pdf.cmd.extractPage'),
        category,
        run: () => void extractSingleOrCurrentPage(currentPageIndex)
      },
      {
        id: 'pdf.flattenExport',
        label: t('modes.pdf.cmd.flattenExport'),
        category,
        run: () => void exportFlattenedPdfCopy()
      },
      {
        id: 'pdf.exportNotesMd',
        label: t('modes.pdf.cmd.exportNotesMd'),
        category,
        run: () => void exportHighlightsAndNotesMarkdown()
      },
      {
        id: 'pdf.exportFullMd',
        label: t('modes.pdf.cmd.exportFullMd'),
        category,
        run: () => void exportFullPdfTextMarkdown()
      },
      {
        id: 'pdf.themePaper',
        label: t('modes.pdf.cmd.themePaper'),
        category,
        run: () => setReadingTheme('paper', true)
      },
      {
        id: 'pdf.themeSepia',
        label: t('modes.pdf.cmd.themeSepia'),
        category,
        run: () => setReadingTheme('sepia', true)
      },
      {
        id: 'pdf.themeDark',
        label: t('modes.pdf.cmd.themeDark'),
        category,
        run: () => setReadingTheme('dark', true)
      },
      {
        id: 'pdf.layoutSpread',
        label:
          layoutMode === 'spread'
            ? t('modes.pdf.cmd.layoutContinuous')
            : t('modes.pdf.cmd.layoutSpread'),
        category,
        run: () => setLayoutMode(layoutMode === 'spread' ? 'continuous' : 'spread')
      }
    ]
  }

  function refreshLocale(): void {
    if (disposed || !rootEl) return

    if (slots) {
      buildToolbar(slots.toolbar)
      buildStatusBar(slots.status)
    }

    if (searchInputEl) searchInputEl.placeholder = t('modes.pdf.search.placeholder')
    if (searchPrevBtnEl) searchPrevBtnEl.title = t('modes.pdf.search.prevMatchTitle')
    if (searchNextBtnEl) searchNextBtnEl.title = t('modes.pdf.search.nextMatchTitle')
    if (searchCloseBtnEl) searchCloseBtnEl.title = t('modes.pdf.search.closeTitle')

    if (backPillEl && backPillPageNumber !== null) {
      backPillEl.title = t('modes.pdf.backPillTitle')
      if (backPillLabelEl) {
        backPillLabelEl.textContent = t('modes.pdf.backToPage', {
          page: String(backPillPageNumber)
        })
      }
    }

    railPanel?.refreshLocale()
    sigPopover?.refreshLocale()

    if (aaPopoverEl) {
      closeAaPopover()
      toggleAaPopover()
    }

    if (notePopoverRefs) {
      notePopoverRefs.titleEl.textContent = notePopoverRefs.isNote
        ? t('modes.pdf.annot.kind.note')
        : t('modes.pdf.annot.highlightNote')
      notePopoverRefs.delBtn.title = t('modes.pdf.annot.deleteTitle')
      notePopoverRefs.closeBtn.title = t('common.close')
      notePopoverRefs.ta.placeholder = t('modes.pdf.annot.writeNotePlaceholder')
    }

    if (stateOverlayEl && !stateOverlayEl.hidden) {
      if (overlayState.kind === 'password') {
        const curVal = stateOverlayEl.querySelector<HTMLInputElement>('.pdf-pw-input')?.value ?? ''
        renderPasswordCard(overlayState.incorrect, curVal)
      } else if (overlayState.kind === 'empty') {
        showCenteredMessage(t('modes.pdf.emptyFileTitle'), t('modes.pdf.emptyFileDetail'))
      } else if (overlayState.kind === 'openError') {
        showCenteredMessage(t('modes.pdf.couldNotOpenTitle'), overlayState.detail)
      }
    }

    for (const ps of pageSlots) {
      ps.placeholderEl.textContent = t('modes.pdf.pageNumber', { page: String(ps.pageIndex + 1) })
      for (const link of ps.linkLayerEl.querySelectorAll<HTMLAnchorElement>('.pdf-link-spot')) {
        link.title = link.dataset.extUrl
          ? t('modes.pdf.link.openExternal', { url: link.dataset.extUrl })
          : t('modes.pdf.link.jumpDest')
      }
      for (const ta of ps.annotDomEl.querySelectorAll<HTMLTextAreaElement>('.pdf-freetext-editor')) {
        ta.placeholder = t('modes.pdf.annot.typeTextPlaceholder')
      }
      for (const pin of ps.annotDomEl.querySelectorAll<HTMLButtonElement>('.pdf-sticky-pin')) {
        if (pin.dataset.defaultTitle === '1') {
          pin.title = t('modes.pdf.annot.stickyNoteClickToEdit')
        }
      }
    }

    syncChromeAll()
    ctx.onCommandsChange()
  }

  function dispose(): void {
    disposed = true
    unmount()
    void destroyPdfProxies()
    for (const url of stampBlobUrls.values()) {
      URL.revokeObjectURL(url)
    }
    stampBlobUrls.clear()
  }

  return {
    modeId: 'pdf',
    mount,
    unmount,
    stashState,
    restoreState,
    getText,
    applyExternalChange,
    applyExternalBytes,
    markSaved,
    serializeBytes,
    getAgentReference,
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

export const pdfMode: EditorModeContribution = {
  id: 'pdf',
  label: 'PDF',
  getLabel: () => t('modes.pdf.modeLabel'),
  kind: 'binary',
  priority: 120,
  matches: (_path, ext) => ext.toLowerCase() === 'pdf',
  load: async () => createPdfMode
}
