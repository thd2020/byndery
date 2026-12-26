// Live Split SVG & Mermaid Studio (`vector-diagram` mode).
// Matches `.svg`, `.mmd`, and `.mermaid` at priority 110 with `Visual | Split | Source`,
// CodeMirror 6 editing, sandboxed live-sanitized SVG/Mermaid preview with pan/zoom,
// backdrop toggle, pixel eyedropper, inspector rail, and SVG/PNG export.

import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  bracketMatching,
  codeFolding,
  foldGutter,
  foldKeymap,
  indentOnInput,
  type LanguageSupport
} from '@codemirror/language'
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
import { basename } from '../../../../../shared/paths'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import {
  applyMinimalDiff,
  applyMinimalDiffToState,
  baseThemeExtensions,
  clearFlashTimer,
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
import {
  buildVectorAgentReference,
  detectVectorDiagramKind,
  ensureSvgNamespaces,
  formatSvgSource,
  inspectMermaidMetadata,
  inspectSvgMetadata,
  isVectorDiagramExtension,
  sanitizeSvgMarkup,
  type DomPurifyLike,
  type MermaidMetadata,
  type StageBackdrop,
  type SvgMetadata,
  type VectorDiagramKind,
  type VectorDiagramViewMode
} from './model'
import './vector-diagram.css'

const MIN_ZOOM = 0.1
const MAX_ZOOM = 16
const ZOOM_STEP = 1.25

interface PickedPixel {
  x: number
  y: number
  r: number
  g: number
  b: number
  a: number
  hex: string
  rgb: string
}

interface StashedVectorDiagramState {
  editorState: EditorState | null
  viewMode: VectorDiagramViewMode
  splitRatio: number
  zoom: number
  fitMode: boolean
  panX: number
  panY: number
  backdrop: StageBackdrop
  railOpen: boolean
}

type MermaidLike = {
  initialize(config: Record<string, unknown>): void
  render(id: string, text: string): Promise<{ svg: string }>
}

let purifyPromise: Promise<DomPurifyLike> | null = null
function loadDomPurify(): Promise<DomPurifyLike> {
  if (!purifyPromise) {
    purifyPromise = import('dompurify').then((m) => (m.default ?? m) as unknown as DomPurifyLike)
  }
  return purifyPromise
}

let mermaidPromise: Promise<MermaidLike> | null = null
let mermaidThemeApplied: 'dark' | 'default' | null = null
let mermaidRenderSeq = 0

async function loadMermaid(dark: boolean): Promise<MermaidLike> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => (m.default ?? m) as unknown as MermaidLike)
  }
  const mermaid = await mermaidPromise
  const nextTheme = dark ? 'dark' : 'default'
  if (mermaidThemeApplied !== nextTheme) {
    mermaidThemeApplied = nextTheme
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      suppressErrorRendering: true,
      secure: ['securityLevel', 'startOnLoad', 'htmlLabels', 'themeCSS', 'maxTextSize'],
      theme: nextTheme
    })
  }
  return mermaid
}

function toHex2(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase()
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function stemOf(path: string): string {
  const base = basename(path) || 'diagram'
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
}

async function rasterizeSvgToPng(
  svgMarkup: string,
  width: number,
  height: number,
  scale = 2
): Promise<Uint8Array> {
  const safeW = Math.max(1, Math.min(8192, Math.round(width)))
  const safeH = Math.max(1, Math.min(8192, Math.round(height)))
  const prepared = ensureSvgNamespaces(svgMarkup, { explicitSize: { width: safeW, height: safeH } })
  const blob = new Blob([prepared], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Failed to decode SVG for PNG export'))
      el.src = url
    })
    const cw = Math.max(1, Math.min(8192, Math.round(safeW * scale)))
    const ch = Math.max(1, Math.min(8192, Math.round(safeH * scale)))
    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const c2d = canvas.getContext('2d')
    if (!c2d) throw new Error('Canvas 2D context unavailable')
    c2d.clearRect(0, 0, cw, ch)
    c2d.drawImage(img, 0, 0, cw, ch)

    const outBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png')
    })
    return new Uint8Array(await outBlob.arrayBuffer())
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function createVectorDiagramMode(ctx: ModeHostContext): EditorModeInstance {
  const kind: VectorDiagramKind = detectVectorDiagramKind(ctx.doc.untitled ?? ctx.doc.path) ?? 'svg'

  const themeSlot = new Compartment()
  const langSlot = new Compartment()
  const lineNumSlot = new Compartment()
  const wrapSlot = new Compartment()

  let settings: EditorSettings = { ...ctx.settings() }
  let dark = ctx.isDark()
  let disposed = false

  let currentText = ctx.doc.text ?? ''
  let savedText = ctx.doc.savedText ?? currentText
  let savedEol = ctx.doc.eol

  const intelligence = createLanguageIntelligence({
    modeKind: 'vector-diagram',
    getPath: () => ctx.doc.path,
    getLanguageId: () => (kind === 'svg' ? 'svg' : 'mermaid'),
    getRoot: () => ctx.root(),
    getSettings: () => settings,
    isDark: () => dark,
    openFile: (path, opts) => ctx.openFile(path, opts),
    openExternal: (url) => ctx.openExternal(url),
    notify: (msg, k) => ctx.notify(msg, k)
  })

  let viewMode: VectorDiagramViewMode = 'split'
  let splitRatio = 0.46
  let zoom = 1
  let fitMode = true
  let panX = 0
  let panY = 0
  let backdrop: StageBackdrop = kind === 'mermaid' ? (dark ? 'dark' : 'light') : 'checker'
  let backdropOverridden = false
  let railOpen = false

  // Latest metadata & last known good SVG output (preserved across transient syntax errors)
  let svgMeta: SvgMetadata | null = kind === 'svg' ? inspectSvgMetadata(currentText) : null
  let mermaidMeta: MermaidMetadata | null = kind === 'mermaid' ? inspectMermaidMetadata(currentText) : null
  let lastValidSvg = ''
  let renderError: string | null = null
  let naturalWidth = 0
  let naturalHeight = 0
  let pickedPixel: PickedPixel | null = null

  // CodeMirror state & lazy language
  let view: EditorView | null = null
  let stashedState: EditorState | null = null
  let loadedSupport: LanguageSupport | null = null
  let langLoaded = false

  // Async / resource bookkeeping
  let renderSeq = 0
  let renderTimer: number | null = null
  let activeBlobUrl: string | null = null
  let pixelCanvas: HTMLCanvasElement | null = null
  let pixelCtx: CanvasRenderingContext2D | null = null
  let pixelReady = false
  let pixelLoadSeq = 0
  let resizeObserver: ResizeObserver | null = null
  let cleanups: (() => void)[] = []

  // Drag pan state
  let dragging = false
  let dragMoved = false
  let dragStartX = 0
  let dragStartY = 0
  let panStartX = 0
  let panStartY = 0

  // Mounted DOM slots
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let errorStripEl: HTMLDivElement | null = null
  let errorMsgEl: HTMLSpanElement | null = null
  let stageEl: HTMLDivElement | null = null
  let imgEl: HTMLImageElement | null = null
  let emptyEl: HTMLDivElement | null = null
  let hudZoomEl: HTMLSpanElement | null = null
  let hudFitBtn: HTMLButtonElement | null = null
  let hudActualBtn: HTMLButtonElement | null = null
  let bgBtnEl: HTMLButtonElement | null = null
  let railBtnEl: HTMLButtonElement | null = null
  const segBtns = new Map<VectorDiagramViewMode, HTMLButtonElement>()

  const isDirty = (): boolean => currentText !== savedText || ctx.doc.eol !== savedEol

  function revokeBlob(): void {
    if (activeBlobUrl) {
      URL.revokeObjectURL(activeBlobUrl)
      activeBlobUrl = null
    }
  }

  function resetPixelBuffer(): void {
    pixelLoadSeq++
    pixelReady = false
    pixelCanvas = null
    pixelCtx = null
  }

  function clearCleanups(): void {
    if (renderTimer !== null) {
      window.clearTimeout(renderTimer)
      renderTimer = null
    }
    for (const fn of cleanups) fn()
    cleanups = []
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
  }

  function computeFitZoom(): number {
    if (!stageEl || !naturalWidth || !naturalHeight) return 1
    const rect = stageEl.getBoundingClientRect()
    const pad = 28
    const availW = Math.max(40, rect.width - pad * 2)
    const availH = Math.max(40, rect.height - pad * 2)
    const raw = Math.min(availW / naturalWidth, availH / naturalHeight, 1.5)
    return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, raw))
  }

  function applyTransform(): void {
    if (!imgEl) return
    if (fitMode && naturalWidth > 0 && naturalHeight > 0) {
      zoom = computeFitZoom()
      panX = 0
      panY = 0
    }
    imgEl.style.transform = `translate(${panX.toFixed(2)}px, ${panY.toFixed(2)}px) scale(${zoom.toFixed(5)})`
    if (hudZoomEl) hudZoomEl.textContent = `${Math.round(zoom * 100)}%`
    if (hudFitBtn) hudFitBtn.setAttribute('aria-pressed', String(fitMode))
    if (hudActualBtn) hudActualBtn.setAttribute('aria-pressed', String(!fitMode && Math.abs(zoom - 1) < 0.005))
    updateStatus()
  }

  function setZoom(next: number, focalClientX?: number, focalClientY?: number): void {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next))
    const prev = zoom
    fitMode = false
    if (stageEl && focalClientX != null && focalClientY != null && prev > 0) {
      const rect = stageEl.getBoundingClientRect()
      const cx = focalClientX - (rect.left + rect.width / 2)
      const cy = focalClientY - (rect.top + rect.height / 2)
      const ratio = clamped / prev
      panX = cx - (cx - panX) * ratio
      panY = cy - (cy - panY) * ratio
    }
    zoom = clamped
    applyTransform()
  }

  function setFit(): void {
    fitMode = true
    panX = 0
    panY = 0
    applyTransform()
  }

  function setActual(): void {
    fitMode = false
    zoom = 1
    panX = 0
    panY = 0
    applyTransform()
  }

  function setViewMode(next: VectorDiagramViewMode): void {
    viewMode = next
    if (rootEl) rootEl.dataset.view = next
    for (const [m, btn] of segBtns) {
      btn.setAttribute('aria-pressed', String(m === next))
    }
    if (next !== 'source') {
      scheduleRender(true)
      requestAnimationFrame(() => {
        if (fitMode && !disposed) applyTransform()
      })
    }
    if (next !== 'visual') {
      requestAnimationFrame(() => view?.requestMeasure())
    }
    updateStatus()
  }

  function cycleViewMode(): void {
    const order: VectorDiagramViewMode[] = ['visual', 'split', 'source']
    const idx = order.indexOf(viewMode)
    setViewMode(order[(idx + 1) % order.length])
  }

  function cycleBackdrop(): void {
    backdropOverridden = true
    backdrop = backdrop === 'checker' ? 'dark' : backdrop === 'dark' ? 'light' : 'checker'
    if (stageEl) stageEl.dataset.bg = backdrop
    updateBackdropBtn()
  }

  function updateBackdropBtn(): void {
    if (!bgBtnEl) return
    const label = backdrop === 'checker' ? 'Checker' : backdrop === 'dark' ? 'Dark' : 'Light'
    bgBtnEl.textContent = `BG: ${label}`
    bgBtnEl.title = `Backdrop: ${label} (click to cycle Checkerboard / Dark / Light)`
  }

  function toggleRail(): void {
    railOpen = !railOpen
    if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
    renderRail()
  }

  function updateErrorBanner(): void {
    if (!errorStripEl || !errorMsgEl) return
    if (renderError) {
      errorStripEl.hidden = false
      errorMsgEl.textContent = lastValidSvg
        ? `${renderError} (showing last valid render)`
        : renderError
    } else {
      errorStripEl.hidden = true
      errorMsgEl.textContent = ''
    }
  }

  function displaySvgInStage(svgMarkup: string): void {
    if (!imgEl || !emptyEl) return
    lastValidSvg = svgMarkup
    resetPixelBuffer()
    revokeBlob()
    const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' })
    activeBlobUrl = URL.createObjectURL(blob)
    emptyEl.hidden = true
    imgEl.hidden = false
    imgEl.alt = basename(ctx.doc.path)
    imgEl.src = activeBlobUrl
  }

  function showEmptyStage(title: string, sub: string): void {
    if (!emptyEl || !imgEl) return
    if (lastValidSvg) return
    imgEl.hidden = true
    emptyEl.hidden = false
    emptyEl.replaceChildren(
      svgIcon(kind === 'svg' ? 'fileImage' : 'diagram'),
      h('div', 'vd-stage-empty-title', title),
      h('div', 'vd-stage-empty-sub', sub)
    )
  }

  async function renderPreviewNow(): Promise<void> {
    if (disposed || !stageEl) return
    const seq = ++renderSeq
    const src = currentText

    if (kind === 'svg') {
      svgMeta = inspectSvgMetadata(src)
      if (!src.trim()) {
        renderError = null
        lastValidSvg = ''
        revokeBlob()
        showEmptyStage('Empty SVG', 'Start typing SVG markup in the editor to preview live.')
        updateErrorBanner()
        renderRail()
        updateStatus()
        return
      }
      if (svgMeta.syntaxWarning) {
        renderError = svgMeta.syntaxWarning
        updateErrorBanner()
        if (!lastValidSvg) showEmptyStage('Incomplete SVG', svgMeta.syntaxWarning)
        renderRail()
        updateStatus()
        return
      }

      try {
        const purify = await loadDomPurify()
        if (seq !== renderSeq || disposed) return
        const sanitized = sanitizeSvgMarkup(src, purify)
        if (!/<svg\b/i.test(sanitized)) {
          renderError = 'Sanitizer removed invalid root <svg> markup.'
          updateErrorBanner()
          renderRail()
          return
        }
        renderError = null
        updateErrorBanner()
        displaySvgInStage(sanitized)
        renderRail()
        updateStatus()
      } catch (err) {
        if (seq !== renderSeq || disposed) return
        renderError = err instanceof Error ? err.message : String(err)
        updateErrorBanner()
        renderRail()
      }
      return
    }

    // Mermaid rendering
    mermaidMeta = inspectMermaidMetadata(src)
    if (!src.trim()) {
      renderError = null
      lastValidSvg = ''
      revokeBlob()
      showEmptyStage('Empty Mermaid Diagram', 'Write a flowchart, sequenceDiagram, classDiagram, or erDiagram.')
      updateErrorBanner()
      renderRail()
      updateStatus()
      return
    }

    try {
      const [mermaid, purify] = await Promise.all([loadMermaid(dark), loadDomPurify()])
      if (seq !== renderSeq || disposed) return
      const renderId = `byndery-vd-mmd-${++mermaidRenderSeq}`
      const { svg } = await mermaid.render(renderId, src)
      if (seq !== renderSeq || disposed) return
      const sanitized = sanitizeSvgMarkup(svg, purify)
      renderError = null
      updateErrorBanner()
      displaySvgInStage(sanitized)
      renderRail()
      updateStatus()
    } catch (err) {
      if (seq !== renderSeq || disposed) return
      const msg = err instanceof Error ? err.message : String(err)
      renderError = msg.replace(/\s+/g, ' ').trim().slice(0, 280)
      updateErrorBanner()
      if (!lastValidSvg) showEmptyStage('Mermaid Syntax Error', renderError)
      renderRail()
      updateStatus()
    }
  }

  function scheduleRender(immediate = false): void {
    if (viewMode === 'source') {
      if (kind === 'svg') svgMeta = inspectSvgMetadata(currentText)
      else mermaidMeta = inspectMermaidMetadata(currentText)
      renderRail()
      updateStatus()
      return
    }
    if (renderTimer !== null) {
      window.clearTimeout(renderTimer)
      renderTimer = null
    }
    if (immediate) {
      void renderPreviewNow()
      return
    }
    const delay = kind === 'mermaid' ? 240 : 120
    renderTimer = window.setTimeout(() => {
      renderTimer = null
      void renderPreviewNow()
    }, delay)
  }

  async function ensurePixelBuffer(): Promise<boolean> {
    if (pixelReady && pixelCtx) return true
    if (!imgEl || !naturalWidth || !naturalHeight || imgEl.hidden) return false
    const seq = ++pixelLoadSeq
    const maxDim = 4096
    const ratio = Math.min(1, maxDim / Math.max(naturalWidth, naturalHeight))
    const cw = Math.max(1, Math.round(naturalWidth * ratio))
    const ch = Math.max(1, Math.round(naturalHeight * ratio))

    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const c2d = canvas.getContext('2d', { willReadFrequently: true })
    if (!c2d) return false
    try {
      c2d.drawImage(imgEl, 0, 0, cw, ch)
      c2d.getImageData(0, 0, 1, 1)
      if (seq !== pixelLoadSeq || disposed) return false
      pixelCanvas = canvas
      pixelCtx = c2d
      pixelReady = true
      return true
    } catch {
      return false
    }
  }

  async function samplePixelAtClient(clientX: number, clientY: number): Promise<void> {
    if (!stageEl || !naturalWidth || !naturalHeight || !lastValidSvg) return
    const rect = stageEl.getBoundingClientRect()
    const ux = (clientX - (rect.left + rect.width / 2) - panX) / zoom
    const uy = (clientY - (rect.top + rect.height / 2) - panY) / zoom
    const px = Math.floor(ux + naturalWidth / 2)
    const py = Math.floor(uy + naturalHeight / 2)
    if (px < 0 || py < 0 || px >= naturalWidth || py >= naturalHeight) return

    const ok = await ensurePixelBuffer()
    if (!ok || !pixelCanvas || !pixelCtx) return

    const sx = Math.min(pixelCanvas.width - 1, Math.max(0, Math.floor((px / naturalWidth) * pixelCanvas.width)))
    const sy = Math.min(pixelCanvas.height - 1, Math.max(0, Math.floor((py / naturalHeight) * pixelCanvas.height)))
    const data = pixelCtx.getImageData(sx, sy, 1, 1).data
    const [r, g, b, a] = [data[0], data[1], data[2], data[3]]
    const hex =
      a < 255
        ? `#${toHex2(r)}${toHex2(g)}${toHex2(b)}${toHex2(a)}`
        : `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`
    const rgb = a < 255 ? `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(2)})` : `rgb(${r}, ${g}, ${b})`
    pickedPixel = { x: px, y: py, r, g, b, a, hex, rgb }

    if (!railOpen) {
      railOpen = true
      if (railBtnEl) railBtnEl.setAttribute('aria-pressed', 'true')
    }
    renderRail()
  }

  async function exportSvg(): Promise<void> {
    const markup = kind === 'svg' ? ensureSvgNamespaces(currentText) : lastValidSvg
    if (!markup.trim()) {
      ctx.notify('Nothing to export — diagram has no rendered SVG yet', 'warn')
      return
    }
    const bytes = new TextEncoder().encode(markup)
    const saved = await ctx.exportBytes(`${stemOf(ctx.doc.path)}.svg`, bytes, [
      { name: 'SVG Vector Image', extensions: ['svg'] }
    ])
    if (saved) ctx.notify(`Exported ${basename(saved)}`, 'success')
  }

  async function exportPng(): Promise<void> {
    const markup = lastValidSvg || (kind === 'svg' ? currentText : '')
    if (!markup.trim()) {
      ctx.notify('Nothing to export — render a valid diagram first', 'warn')
      return
    }
    const w = naturalWidth || svgMeta?.resolvedWidth || 800
    const hVal = naturalHeight || svgMeta?.resolvedHeight || 600
    try {
      const pngBytes = await rasterizeSvgToPng(markup, w, hVal, 2)
      const saved = await ctx.exportBytes(`${stemOf(ctx.doc.path)}.png`, pngBytes, [
        { name: 'PNG Image', extensions: ['png'] }
      ])
      if (saved) ctx.notify(`Exported ${basename(saved)} (2× PNG)`, 'success')
    } catch (err) {
      ctx.notify(`PNG export failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
    }
  }

  function formatCurrentSvg(silent = false): void {
    if (kind !== 'svg' || !view) return
    const formatted = formatSvgSource(currentText, settings.tabSize || 2)
    if (!formatted || formatted === currentText) {
      if (!silent) ctx.notify('SVG is already formatted', 'info')
      return
    }
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: formatted }
    })
    if (!silent) ctx.notify('Formatted SVG markup', 'success')
  }

  // ── CodeMirror 6 Setup ─────────────────────────────────────────────────────

  function lineNumberExts(show: boolean): Extension {
    if (!show) return []
    return [lineNumbers(), highlightActiveLineGutter(), foldGutter()]
  }

  function buildEditorExtensions(): Extension[] {
    return [
      highlightSpecialChars(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      codeFolding(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      flashField,
      themeSlot.of(baseThemeExtensions(dark, settings)),
      lineNumSlot.of(lineNumberExts(settings.lineNumbers)),
      wrapSlot.of(settings.wordWrap ? EditorView.lineWrapping : []),
      langSlot.of(loadedSupport ?? []),
      intelligence.extension,
      keymap.of([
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
          scheduleRender(false)
        }
        if (u.selectionSet || u.docChanged) {
          ctx.onSelectionChange()
          updateStatus()
        }
      })
    ]
  }

  function ensureLanguageLoaded(): void {
    if (langLoaded) return
    langLoaded = true
    if (kind !== 'svg') return
    void loadLanguageByName('xml').then((sup) => {
      if (disposed || !sup) return
      loadedSupport = sup
      if (view) view.dispatch({ effects: langSlot.reconfigure(sup) })
    })
  }

  // ── Chrome: Toolbar, Rail, Status ──────────────────────────────────────────

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()
    segBtns.clear()

    const seg = h('div', 'pv-seg')
    const modes: Array<{ id: VectorDiagramViewMode; label: string }> = [
      { id: 'visual', label: 'Visual' },
      { id: 'split', label: 'Split' },
      { id: 'source', label: 'Source' }
    ]
    for (const m of modes) {
      const btn = h('button', 'pv-seg-btn', m.label)
      btn.type = 'button'
      btn.setAttribute('aria-pressed', String(viewMode === m.id))
      btn.addEventListener('click', () => setViewMode(m.id))
      segBtns.set(m.id, btn)
      seg.append(btn)
    }

    const bgBtn = h('button', 'ed-tb-btn')
    bgBtn.type = 'button'
    bgBtn.addEventListener('click', () => cycleBackdrop())
    bgBtnEl = bgBtn
    updateBackdropBtn()

    const exportPngBtn = h('button', 'ed-tb-btn')
    exportPngBtn.type = 'button'
    exportPngBtn.title = 'Export 2× PNG'
    exportPngBtn.append(svgIcon('download', 'ed-tb-ic'), h('span', '', 'PNG'))
    exportPngBtn.addEventListener('click', () => void exportPng())

    const exportSvgBtn = h('button', 'ed-tb-btn')
    exportSvgBtn.type = 'button'
    exportSvgBtn.title = 'Export SVG'
    exportSvgBtn.append(svgIcon('export', 'ed-tb-ic'), h('span', '', 'SVG'))
    exportSvgBtn.addEventListener('click', () => void exportSvg())

    const infoBtn = h('button', 'ed-tb-btn')
    infoBtn.type = 'button'
    infoBtn.title = 'Toggle Inspector Rail'
    infoBtn.setAttribute('aria-pressed', String(railOpen))
    infoBtn.append(svgIcon('info', 'ed-tb-ic'), h('span', '', 'Inspect'))
    infoBtn.addEventListener('click', () => toggleRail())
    railBtnEl = infoBtn

    toolbar.append(seg, h('span', 'pv-tb-sep'), bgBtn)
    if (kind === 'svg') {
      const fmtBtn = h('button', 'ed-tb-btn', 'Format')
      fmtBtn.type = 'button'
      fmtBtn.title = 'Format SVG XML'
      fmtBtn.addEventListener('click', () => formatCurrentSvg())
      toolbar.append(fmtBtn)
    }
    toolbar.append(h('span', 'pv-tb-sep'), exportPngBtn, exportSvgBtn, infoBtn)
  }

  function renderRail(): void {
    if (!slots) return
    const rail = slots.rail
    if (!railOpen) {
      rail.hidden = true
      rail.replaceChildren()
      return
    }
    rail.hidden = false
    rail.replaceChildren()

    const panel = h('div', 'vd-rail')
    const head = h('div', 'vd-rail-head')
    const title = h('div', 'vd-rail-title')
    title.append(
      svgIcon(kind === 'svg' ? 'fileImage' : 'diagram', 'pv-ic'),
      h('span', '', kind === 'svg' ? 'SVG Inspector' : 'Mermaid Inspector')
    )
    const closeBtn = h('button', 'pv-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = 'Hide Inspector'
    closeBtn.append(svgIcon('close', 'pv-ic-xs'))
    closeBtn.addEventListener('click', () => toggleRail())
    head.append(title, closeBtn)

    const body = h('div', 'vd-rail-body')

    const addKv = (list: HTMLElement, k: string, v: string, copyable = false): void => {
      const row = h('div', 'vd-kv-row')
      row.append(h('span', 'vd-kv-key', k))
      const valEl = h('span', copyable ? 'vd-kv-val vd-kv-copyable' : 'vd-kv-val', v)
      if (copyable) {
        valEl.title = 'Click to copy'
        valEl.addEventListener('click', () => {
          api.clipboard.write(v)
          ctx.notify(`Copied ${v}`, 'info')
        })
      }
      row.append(valEl)
      list.append(row)
    }

    // Eyedropper card
    const eyeSec = h('div', 'vd-rail-section')
    eyeSec.append(h('div', 'vd-rail-section-title', 'Pixel Eyedropper'))
    const card = h('div', 'vd-eyedrop-card')
    if (pickedPixel) {
      const top = h('div', 'vd-eyedrop-top')
      const sw = h('div', 'vd-eyedrop-swatch')
      sw.style.background = pickedPixel.rgb
      const info = h('div')
      info.append(
        h('div', 'vd-eyedrop-hex', pickedPixel.hex),
        h('div', 'vd-eyedrop-sub', `(${pickedPixel.x}, ${pickedPixel.y})`)
      )
      top.append(sw, info)
      card.append(top)
      const kv = h('div', 'vd-kv-list')
      addKv(kv, 'HEX', pickedPixel.hex, true)
      addKv(kv, 'RGB', pickedPixel.rgb, true)
      card.append(kv)
    } else {
      card.append(h('div', 'vd-hint', 'Click any pixel on the rendered canvas to sample HEX & RGB.'))
    }
    eyeSec.append(card)
    body.append(eyeSec)

    if (kind === 'svg') {
      const meta = svgMeta ?? inspectSvgMetadata(currentText)
      const propSec = h('div', 'vd-rail-section')
      propSec.append(h('div', 'vd-rail-section-title', 'Canvas & Geometry'))
      const kv = h('div', 'vd-kv-list')
      addKv(kv, 'Rendered', naturalWidth && naturalHeight ? `${naturalWidth} × ${naturalHeight} px` : `${meta.resolvedWidth} × ${meta.resolvedHeight} px`)
      addKv(kv, 'viewBox', meta.viewBox ? meta.viewBox.raw : '—', !!meta.viewBox)
      if (meta.declaredWidth || meta.declaredHeight) {
        addKv(kv, 'Declared', `${meta.declaredWidth ?? 'auto'} × ${meta.declaredHeight ?? 'auto'}`)
      }
      if (meta.title) addKv(kv, 'Title', meta.title)
      addKv(kv, 'Elements', String(meta.elementCount))
      addKv(kv, 'Size', formatBytes(meta.byteLength))
      propSec.append(kv)
      body.append(propSec)

      const entries = Object.entries(meta.elementCounts).sort((a, b) => b[1] - a[1]).slice(0, 10)
      if (entries.length > 0) {
        const elSec = h('div', 'vd-rail-section')
        elSec.append(h('div', 'vd-rail-section-title', 'Elements'))
        const ekv = h('div', 'vd-kv-list')
        for (const [tag, count] of entries) {
          addKv(ekv, `<${tag}>`, String(count))
        }
        elSec.append(ekv)
        body.append(elSec)
      }

      if (meta.colors.length > 0) {
        const palSec = h('div', 'vd-rail-section')
        palSec.append(h('div', 'vd-rail-section-title', `Palette (${meta.colors.length})`))
        const grid = h('div', 'vd-palette-grid')
        for (const c of meta.colors) {
          const btn = h('button', 'vd-swatch-btn')
          btn.type = 'button'
          btn.title = `Copy ${c}`
          const dot = h('span', 'vd-swatch-dot')
          dot.style.background = c
          btn.append(dot, h('span', '', c))
          btn.addEventListener('click', () => {
            api.clipboard.write(c)
            ctx.notify(`Copied ${c}`, 'info')
          })
          grid.append(btn)
        }
        palSec.append(grid)
        body.append(palSec)
      }

      if (meta.securityWarnings.length > 0) {
        const wSec = h('div', 'vd-rail-section')
        wSec.append(h('div', 'vd-rail-section-title', 'Notices'))
        const wl = h('div', 'vd-warn-list')
        for (const w of meta.securityWarnings) {
          wl.append(h('div', 'vd-warn-item', w))
        }
        wSec.append(wl)
        body.append(wSec)
      }
    } else {
      const meta = mermaidMeta ?? inspectMermaidMetadata(currentText)
      const propSec = h('div', 'vd-rail-section')
      propSec.append(h('div', 'vd-rail-section-title', 'Diagram Info'))
      const kv = h('div', 'vd-kv-list')
      addKv(kv, 'Type', meta.diagramType)
      addKv(kv, 'Theme', dark ? 'Dark (synced)' : 'Light (synced)')
      if (naturalWidth && naturalHeight) {
        addKv(kv, 'Rendered', `${naturalWidth} × ${naturalHeight} px`)
      }
      addKv(kv, 'Lines', `${meta.nonEmptyLines} / ${meta.lineCount}`)
      addKv(kv, 'Connections', String(meta.estimatedEdges))
      addKv(kv, 'Size', formatBytes(meta.byteLength))
      propSec.append(kv)
      body.append(propSec)
    }

    // Export quick actions
    const expSec = h('div', 'vd-rail-section')
    expSec.append(h('div', 'vd-rail-section-title', 'Export'))
    const row = h('div', 'vd-export-row')
    const bSvg = h('button', 'pv-btn', 'Export SVG')
    bSvg.type = 'button'
    bSvg.addEventListener('click', () => void exportSvg())
    const bPng = h('button', 'pv-btn pv-btn-primary', 'Export 2× PNG')
    bPng.type = 'button'
    bPng.addEventListener('click', () => void exportPng())
    row.append(bSvg, bPng)
    expSec.append(row)
    body.append(expSec)

    panel.append(head, body)
    rail.append(panel)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    if (view) {
      const head = view.state.selection.main.head
      const line = view.state.doc.lineAt(head)
      items.append(h('span', 'ed-status-item', `Ln ${line.number}, Col ${head - line.from + 1}`))
    }
    if (kind === 'svg') {
      const meta = svgMeta ?? inspectSvgMetadata(currentText)
      items.append(
        h('span', 'ed-status-item', `${naturalWidth || meta.resolvedWidth} × ${naturalHeight || meta.resolvedHeight}`),
        h('span', 'ed-status-item', `${meta.elementCount} elems`)
      )
    } else {
      const meta = mermaidMeta ?? inspectMermaidMetadata(currentText)
      items.append(h('span', 'ed-status-item', meta.diagramType))
    }
    if (viewMode !== 'source') {
      items.append(h('span', 'ed-status-item', `${Math.round(zoom * 100)}%`))
    }
    items.append(h('span', 'ed-status-item ed-status-lang', kind === 'svg' ? 'SVG Studio' : 'Mermaid Studio'))
    slots.status.replaceChildren(items)
  }

  function bindSashDrag(sash: HTMLElement, root: HTMLElement): () => void {
    const onPointerDown = (e: PointerEvent): void => {
      if (e.button !== 0) return
      e.preventDefault()
      sash.classList.add('is-dragging')
      sash.setPointerCapture(e.pointerId)
      const onMove = (ev: PointerEvent): void => {
        const rect = root.getBoundingClientRect()
        if (rect.width <= 0) return
        splitRatio = Math.max(0.2, Math.min(0.8, (ev.clientX - rect.left) / rect.width))
        root.style.setProperty('--vd-split-left', `${(splitRatio * 100).toFixed(2)}%`)
      }
      const onUp = (): void => {
        sash.classList.remove('is-dragging')
        sash.removeEventListener('pointermove', onMove)
        sash.removeEventListener('pointerup', onUp)
        sash.removeEventListener('pointercancel', onUp)
        if (fitMode) applyTransform()
      }
      sash.addEventListener('pointermove', onMove)
      sash.addEventListener('pointerup', onUp)
      sash.addEventListener('pointercancel', onUp)
    }
    const onDblClick = (): void => {
      splitRatio = 0.5
      root.style.setProperty('--vd-split-left', '50%')
      if (fitMode) applyTransform()
    }
    sash.addEventListener('pointerdown', onPointerDown)
    sash.addEventListener('dblclick', onDblClick)
    return () => {
      sash.removeEventListener('pointerdown', onPointerDown)
      sash.removeEventListener('dblclick', onDblClick)
    }
  }

  const instance: EditorModeInstance = {
    modeId: 'vector-diagram',

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      clearCleanups()

      const root = h('div', 'vd-root')
      root.dataset.view = viewMode
      root.style.setProperty('--vd-split-left', `${(splitRatio * 100).toFixed(2)}%`)
      rootEl = root

      const edPane = h('div', 'vd-editor-pane')

      const sash = h('div', 'vd-sash')
      sash.title = 'Drag to resize split · Double-click to reset'

      const stPane = h('div', 'vd-stage-pane')

      const errStrip = h('div', 'vd-error-strip')
      errStrip.hidden = true
      const errMsg = h('span', 'vd-error-msg', '')
      errStrip.append(svgIcon('alertCircle'), errMsg)
      errorStripEl = errStrip
      errorMsgEl = errMsg

      const stage = h('div', 'vd-stage')
      stage.tabIndex = 0
      stage.dataset.bg = backdrop
      stageEl = stage

      const img = document.createElement('img')
      img.className = 'vd-img'
      img.draggable = false
      img.hidden = true
      imgEl = img

      const empty = h('div', 'vd-stage-empty')
      empty.hidden = true
      emptyEl = empty

      // Floating zoom HUD
      const hud = h('div', 'vd-stage-hud')
      const zOut = h('button', 'vd-hud-btn', '−')
      zOut.type = 'button'
      zOut.title = 'Zoom Out (-)'
      zOut.addEventListener('click', () => setZoom(zoom / ZOOM_STEP))

      const zRead = h('span', 'vd-hud-readout', `${Math.round(zoom * 100)}%`)
      hudZoomEl = zRead

      const zIn = h('button', 'vd-hud-btn', '+')
      zIn.type = 'button'
      zIn.title = 'Zoom In (+)'
      zIn.addEventListener('click', () => setZoom(zoom * ZOOM_STEP))

      const zFit = h('button', 'vd-hud-btn', 'Fit')
      zFit.type = 'button'
      zFit.title = 'Fit to Stage (0)'
      zFit.setAttribute('aria-pressed', String(fitMode))
      zFit.addEventListener('click', () => setFit())
      hudFitBtn = zFit

      const zOne = h('button', 'vd-hud-btn', '1:1')
      zOne.type = 'button'
      zOne.title = 'Actual Size 100% (1)'
      zOne.setAttribute('aria-pressed', String(!fitMode && Math.abs(zoom - 1) < 0.005))
      zOne.addEventListener('click', () => setActual())
      hudActualBtn = zOne

      hud.append(zOut, zRead, zIn, zFit, zOne)
      stage.append(img, empty, hud)
      stPane.append(errStrip, stage)
      root.append(edPane, sash, stPane)
      host.replaceChildren(root)

      // Image decode handler
      img.addEventListener('load', () => {
        if (disposed) return
        naturalWidth = img.naturalWidth || svgMeta?.resolvedWidth || 300
        naturalHeight = img.naturalHeight || svgMeta?.resolvedHeight || 150
        applyTransform()
        renderRail()
      })
      img.addEventListener('error', () => {
        if (disposed) return
        renderError = 'WebView could not decode the rendered SVG.'
        updateErrorBanner()
      })

      // Pan / zoom / eyedropper events
      const onWheel = (e: WheelEvent): void => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault()
          const factor = Math.exp(-e.deltaY * 0.0022)
          setZoom(zoom * factor, e.clientX, e.clientY)
        }
      }
      const onPointerDown = (e: PointerEvent): void => {
        if (e.button !== 0 || (e.target as HTMLElement | null)?.closest('.vd-stage-hud')) return
        stage.focus()
        dragging = true
        dragMoved = false
        dragStartX = e.clientX
        dragStartY = e.clientY
        panStartX = panX
        panStartY = panY
        stage.setPointerCapture(e.pointerId)
      }
      const onPointerMove = (e: PointerEvent): void => {
        if (!dragging) return
        const dx = e.clientX - dragStartX
        const dy = e.clientY - dragStartY
        if (!dragMoved && Math.hypot(dx, dy) > 4) {
          dragMoved = true
          fitMode = false
          stage.classList.add('is-dragging')
        }
        if (dragMoved) {
          panX = panStartX + dx
          panY = panStartY + dy
          applyTransform()
        }
      }
      const onPointerUp = (e: PointerEvent): void => {
        if (!dragging) return
        dragging = false
        stage.classList.remove('is-dragging')
        if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId)
        if (!dragMoved) void samplePixelAtClient(e.clientX, e.clientY)
      }
      const onDblClick = (e: MouseEvent): void => {
        if ((e.target as HTMLElement | null)?.closest('.vd-stage-hud')) return
        if (fitMode) setActual()
        else setFit()
      }
      const onStageKey = (e: KeyboardEvent): void => {
        if (e.ctrlKey || e.metaKey || e.altKey) return
        if (e.key === '+' || e.key === '=') {
          e.preventDefault()
          setZoom(zoom * ZOOM_STEP)
        } else if (e.key === '-' || e.key === '_') {
          e.preventDefault()
          setZoom(zoom / ZOOM_STEP)
        } else if (e.key === '0') {
          e.preventDefault()
          setFit()
        } else if (e.key === '1') {
          e.preventDefault()
          setActual()
        }
      }

      stage.addEventListener('wheel', onWheel, { passive: false })
      stage.addEventListener('pointerdown', onPointerDown)
      stage.addEventListener('pointermove', onPointerMove)
      stage.addEventListener('pointerup', onPointerUp)
      stage.addEventListener('pointercancel', onPointerUp)
      stage.addEventListener('dblclick', onDblClick)
      stage.addEventListener('keydown', onStageKey)

      const unbindSash = bindSashDrag(sash, root)
      cleanups.push(unbindSash, () => {
        stage.removeEventListener('wheel', onWheel)
        stage.removeEventListener('pointerdown', onPointerDown)
        stage.removeEventListener('pointermove', onPointerMove)
        stage.removeEventListener('pointerup', onPointerUp)
        stage.removeEventListener('pointercancel', onPointerUp)
        stage.removeEventListener('dblclick', onDblClick)
        stage.removeEventListener('keydown', onStageKey)
      })

      resizeObserver = new ResizeObserver(() => {
        if (fitMode && !disposed) applyTransform()
      })
      resizeObserver.observe(stage)

      // Mount CodeMirror 6
      const initState =
        stashedState ??
        EditorState.create({
          doc: currentText,
          extensions: buildEditorExtensions()
        })
      stashedState = null
      view = new EditorView({ state: initState, parent: edPane })
      ensureLanguageLoaded()

      renderToolbar(nextSlots.toolbar)
      renderRail()
      updateStatus()
      scheduleRender(true)
    },

    unmount(): void {
      clearCleanups()
      dragging = false
      if (view) {
        clearFlashTimer(view)
        stashedState = view.state
        view.destroy()
        view = null
      }
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      errorStripEl = null
      errorMsgEl = null
      stageEl = null
      imgEl = null
      emptyEl = null
      hudZoomEl = null
      hudFitBtn = null
      hudActualBtn = null
      bgBtnEl = null
      railBtnEl = null
      segBtns.clear()
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },

    stashState(): unknown {
      return {
        editorState: view ? view.state : stashedState,
        viewMode,
        splitRatio,
        zoom,
        fitMode,
        panX,
        panY,
        backdrop,
        railOpen
      } satisfies StashedVectorDiagramState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedVectorDiagramState>
      if (s.editorState) stashedState = s.editorState
      if (s.viewMode === 'visual' || s.viewMode === 'split' || s.viewMode === 'source') viewMode = s.viewMode
      if (typeof s.splitRatio === 'number') splitRatio = Math.max(0.2, Math.min(0.8, s.splitRatio))
      if (typeof s.zoom === 'number') zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, s.zoom))
      if (typeof s.fitMode === 'boolean') fitMode = s.fitMode
      if (typeof s.panX === 'number') panX = s.panX
      if (typeof s.panY === 'number') panY = s.panY
      if (s.backdrop === 'checker' || s.backdrop === 'dark' || s.backdrop === 'light') {
        backdrop = s.backdrop
        backdropOverridden = true
      }
      if (typeof s.railOpen === 'boolean') railOpen = s.railOpen
    },

    getText(): string {
      return view ? view.state.doc.toString() : currentText
    },

    applyExternalChange(text: string, opts?: { flash?: boolean }): void {
      currentText = text
      savedText = text
      ctx.doc.text = text
      ctx.doc.savedText = text
      if (view) {
        applyMinimalDiff(view, text, !!opts?.flash)
      } else if (stashedState) {
        stashedState = applyMinimalDiffToState(stashedState, text)
      }
      ctx.onDirtyChange(isDirty())
      scheduleRender(true)
    },

    markSaved(text: string): void {
      savedText = text
      savedEol = ctx.doc.eol
      ctx.onDirtyChange(isDirty())
    },

    focus(): void {
      if (viewMode === 'visual') stageEl?.focus()
      else view?.focus()
    },

    goto(line: number, col = 1): void {
      if (viewMode === 'visual') setViewMode('split')
      if (!view) return
      const clampedLine = Math.max(1, Math.min(Math.floor(line), view.state.doc.lines))
      const lineObj = view.state.doc.line(clampedLine)
      const pos = Math.min(lineObj.from + Math.max(0, col - 1), lineObj.to)
      view.dispatch({
        selection: EditorSelection.cursor(pos),
        effects: EditorView.scrollIntoView(pos, { y: 'center' })
      })
      view.focus()
    },

    getSelectionRange(): SelectionRangeInfo | null {
      if (!view) return null
      const sel = view.state.selection.main
      const doc = view.state.doc
      const startL = doc.lineAt(sel.from)
      const endL = doc.lineAt(sel.to)
      return {
        startLine: startL.number,
        endLine: endL.number,
        startCol: sel.from - startL.from + 1,
        endCol: sel.to - endL.from + 1,
        text: doc.sliceString(sel.from, sel.to),
        isEmpty: sel.empty
      }
    },

    getAgentReference(relPath: string): string | null {
      return buildVectorAgentReference(relPath, kind, instance.getSelectionRange())
    },

    getCommands(): ModeCommand[] {
      const cmds: ModeCommand[] = [
        { id: 'vectorDiagram.viewVisual', label: 'Diagram: Visual View', category: 'Diagram', run: () => setViewMode('visual') },
        { id: 'vectorDiagram.viewSplit', label: 'Diagram: Split View', category: 'Diagram', run: () => setViewMode('split') },
        { id: 'vectorDiagram.viewSource', label: 'Diagram: Source View', category: 'Diagram', run: () => setViewMode('source') },
        { id: 'vectorDiagram.fit', label: 'Diagram: Fit to Stage', category: 'Diagram', run: () => setFit() },
        { id: 'vectorDiagram.actual', label: 'Diagram: Actual Size (1:1)', category: 'Diagram', run: () => setActual() },
        { id: 'vectorDiagram.toggleRail', label: 'Diagram: Toggle Inspector Rail', category: 'Diagram', run: () => toggleRail() },
        { id: 'vectorDiagram.exportSvg', label: 'Diagram: Export SVG…', category: 'Diagram', run: () => void exportSvg() },
        { id: 'vectorDiagram.exportPng', label: 'Diagram: Export 2× PNG…', category: 'Diagram', run: () => void exportPng() }
      ]
      if (kind === 'svg') {
        cmds.push({
          id: 'vectorDiagram.formatSvg',
          label: 'SVG: Format Markup',
          category: 'Diagram',
          run: () => formatCurrentSvg()
        })
      }
      return cmds
    },

    configure(nextSettings: EditorSettings, nextDark: boolean): void {
      const themeChanged = nextDark !== dark
      settings = { ...nextSettings }
      dark = nextDark

      if (kind === 'mermaid' && themeChanged && !backdropOverridden) {
        backdrop = dark ? 'dark' : 'light'
        if (stageEl) stageEl.dataset.bg = backdrop
        updateBackdropBtn()
      }

      if (view) {
        view.dispatch({
          effects: [
            themeSlot.reconfigure(baseThemeExtensions(dark, settings)),
            lineNumSlot.reconfigure(lineNumberExts(settings.lineNumbers)),
            wrapSlot.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
            intelligence.reconfigureEffect()
          ]
        })
      }
      if (kind === 'mermaid' && themeChanged) {
        scheduleRender(true)
      }
    },

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.toggleMarkdown' || actionId === 'editor.source') {
        cycleViewMode()
        return true
      }
      if (actionId === 'editor.toggleSplit') {
        setViewMode(viewMode === 'split' ? 'visual' : 'split')
        return true
      }
      if (actionId === 'editor.toggleOutline') {
        toggleRail()
        return true
      }
      if (actionId === 'editor.format' && kind === 'svg') {
        formatCurrentSvg(false)
        return true
      }
      if (actionId === 'editor.formatSilent' && kind === 'svg') {
        formatCurrentSvg(true)
        return true
      }
      if (actionId === 'editor.find' && view && viewMode !== 'visual') {
        openSearchPanel(view)
        return true
      }
      if (actionId === 'editor.gotoDefinition' && view && viewMode !== 'visual') {
        void intelligence.goToDefinition(view)
        return true
      }
      if (actionId === 'editor.nextProblem' && view && viewMode !== 'visual') {
        return intelligence.nextProblem(view)
      }
      return false
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      revokeBlob()
      resetPixelBuffer()
      stashedState = null
    }
  }

  return instance
}

export function createVectorDiagramModeDescriptor(): EditorModeContribution {
  return {
    id: 'vector-diagram',
    label: 'SVG & Mermaid Studio',
    kind: 'text',
    priority: 110,
    matches: (_path, ext, doc) =>
      !doc?.diff && doc?.kind !== 'binary' && isVectorDiagramExtension(ext),
    load: async () => createVectorDiagramMode
  }
}

export const VECTOR_DIAGRAM_MODE: EditorModeContribution = createVectorDiagramModeDescriptor()
