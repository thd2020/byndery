// In-place Image & SVG Preview Mode.
// Supports smooth zoom (10%-1600%), fit/1:1, click-drag pan, rotate 90° CW,
// flip horizontal, background toggle, sandboxed live-reloading SVG preview,
// info rail, and pixel color eyedropper.

import { formatBytes, formatPercent, t } from '../../../../../shared/i18n/index.ts'
import { basename } from '../../../../../shared/paths'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import {
  extensionOf,
  type EditorDocument,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes'

type StageBg = 'checker' | 'dark' | 'light'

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

interface StashedImageState {
  zoom: number
  fitMode: boolean
  panX: number
  panY: number
  rotation: number
  flipH: boolean
  bg: StageBg
  railOpen: boolean
}

const MIN_ZOOM = 0.1
const MAX_ZOOM = 16
const ZOOM_STEP = 1.25

const META_KEY_LABELS = {
  width: 'modes.preview.image.metaWidth',
  height: 'modes.preview.image.metaHeight',
  bitDepth: 'modes.preview.image.metaBitDepth',
  colorType: 'modes.preview.image.metaColorType',
  progressive: 'modes.preview.image.metaProgressive',
  version: 'modes.preview.image.metaVersion',
  lossless: 'modes.preview.image.metaLossless',
  alpha: 'modes.preview.image.metaAlpha',
  animated: 'modes.preview.image.metaAnimated',
  imageCount: 'modes.preview.image.metaImageCount',
  encoding: 'modes.preview.image.metaEncoding',
  bom: 'modes.preview.image.metaBom'
} as const

function fmtBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  return formatBytes(bytes)
}

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a))
  let y = Math.abs(Math.round(b))
  while (y) {
    const t = y
    y = x % y
    x = t
  }
  return x || 1
}

function formatAspect(w: number, hVal: number): string {
  if (!w || !hVal) return '—'
  const d = gcd(w, hVal)
  const rw = Math.round(w / d)
  const rh = Math.round(hVal / d)
  if (rw <= 32 && rh <= 32) return `${rw}:${rh} (${(w / hVal).toFixed(2)})`
  return `${(w / hVal).toFixed(3)}:1`
}

function mediaUrl(path: string, mtime: number, nonce = 0): string {
  const base = api.fileUrl(path)
  if (!base || base.startsWith('data:') || base.startsWith('blob:')) return base
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}t=${mtime || Date.now()}${nonce ? `&r=${nonce}` : ''}`
}

function toHex2(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase()
}

export function createImagePreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let currentText: string | null = doc.kind === 'text' ? (doc.text ?? '') : null
  let disposed = false
  let reloadNonce = 0

  let zoom = 1
  let fitMode = true
  let panX = 0
  let panY = 0
  let rotation = 0
  let flipH = false
  let bg: StageBg = 'checker'
  let railOpen = false

  let naturalWidth = 0
  let naturalHeight = 0
  let hasLoadError = false
  let pickedPixel: PickedPixel | null = null
  let eyedropUnavailable = false

  // Cached offscreen pixel canvas for eyedropper
  let pixelCanvas: HTMLCanvasElement | null = null
  let pixelCtx: CanvasRenderingContext2D | null = null
  let pixelReady = false
  let pixelLoadSeq = 0
  let activeBlobUrl: string | null = null

  // Mounted DOM
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let stageEl: HTMLDivElement | null = null
  let imgEl: HTMLImageElement | null = null
  let errorEl: HTMLDivElement | null = null
  let zoomReadoutEl: HTMLSpanElement | null = null
  let fitBtnEl: HTMLButtonElement | null = null
  let actualBtnEl: HTMLButtonElement | null = null
  let flipBtnEl: HTMLButtonElement | null = null
  let bgBtnEl: HTMLButtonElement | null = null
  let railBtnEl: HTMLButtonElement | null = null
  let resizeObserver: ResizeObserver | null = null
  let cleanups: (() => void)[] = []

  // Drag state
  let dragging = false
  let dragMoved = false
  let dragStartX = 0
  let dragStartY = 0
  let panStartX = 0
  let panStartY = 0

  function isSvgDoc(): boolean {
    return doc.detectedKind === 'svg' || extensionOf(doc.path) === 'svg'
  }

  function revokeBlob(): void {
    if (activeBlobUrl) {
      URL.revokeObjectURL(activeBlobUrl)
      activeBlobUrl = null
    }
  }

  function formatLabel(): string {
    if (doc.probe?.magicLabel) return doc.probe.magicLabel
    const ext = extensionOf(doc.path).toUpperCase()
    return ext || doc.mime || t('modes.preview.image.fallbackLabel')
  }

  function effectiveSize(): { w: number; h: number } {
    if (!naturalWidth || !naturalHeight) return { w: 0, h: 0 }
    const quarter = ((rotation % 360) + 360) % 360
    if (quarter === 90 || quarter === 270) {
      return { w: naturalHeight, h: naturalWidth }
    }
    return { w: naturalWidth, h: naturalHeight }
  }

  function computeFitZoom(): number {
    if (!stageEl || !naturalWidth || !naturalHeight) return 1
    const rect = stageEl.getBoundingClientRect()
    const pad = 28
    const availW = Math.max(40, rect.width - pad * 2)
    const availH = Math.max(40, rect.height - pad * 2)
    const eff = effectiveSize()
    if (!eff.w || !eff.h) return 1
    const raw = Math.min(availW / eff.w, availH / eff.h, 1)
    return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, raw))
  }

  function applyTransform(): void {
    if (!imgEl) return
    if (fitMode && naturalWidth > 0 && naturalHeight > 0) {
      zoom = computeFitZoom()
      panX = 0
      panY = 0
    }
    const scaleX = flipH ? -zoom : zoom
    const scaleY = zoom
    imgEl.style.transform = `translate(${panX.toFixed(2)}px, ${panY.toFixed(2)}px) rotate(${rotation}deg) scale(${scaleX.toFixed(5)}, ${scaleY.toFixed(5)})`
    imgEl.classList.toggle('is-pixelated', zoom >= 4 && !isSvgDoc())
    if (zoomReadoutEl) zoomReadoutEl.textContent = formatPercent(zoom)
    if (fitBtnEl) fitBtnEl.setAttribute('aria-pressed', String(fitMode))
    if (actualBtnEl) actualBtnEl.setAttribute('aria-pressed', String(!fitMode && Math.abs(zoom - 1) < 0.005))
    if (flipBtnEl) flipBtnEl.setAttribute('aria-pressed', String(flipH))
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

  function rotateCw(): void {
    rotation = (rotation + 90) % 360
    applyTransform()
  }

  function toggleFlipH(): void {
    flipH = !flipH
    applyTransform()
  }

  function cycleBg(): void {
    bg = bg === 'checker' ? 'dark' : bg === 'dark' ? 'light' : 'checker'
    if (stageEl) stageEl.dataset.bg = bg
    updateBgButton()
  }

  function updateBgButton(): void {
    if (!bgBtnEl) return
    const label =
      bg === 'checker'
        ? t('modes.preview.image.bgCheckerboard')
        : bg === 'dark'
          ? t('modes.preview.image.bgDark')
          : t('modes.preview.image.bgLight')
    bgBtnEl.title = t('modes.preview.image.bgTooltip', { bg: label })
    bgBtnEl.setAttribute('aria-label', t('modes.preview.image.bgAria', { bg: label }))
  }

  function toggleRail(): void {
    railOpen = !railOpen
    renderRail()
    if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
  }

  function resetPixelBuffer(): void {
    pixelLoadSeq++
    pixelReady = false
    eyedropUnavailable = false
    pixelCanvas = null
    pixelCtx = null
  }

  async function ensurePixelBuffer(): Promise<boolean> {
    if (pixelReady && pixelCtx) return true
    if (!imgEl || !naturalWidth || !naturalHeight) return false
    const seq = ++pixelLoadSeq

    // Cap offscreen canvas to 4096px max dimension to stay light on memory.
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
      // Probe 1 pixel to verify canvas is not CORS-tainted.
      c2d.getImageData(0, 0, 1, 1)
      if (seq !== pixelLoadSeq || disposed) return false
      pixelCanvas = canvas
      pixelCtx = c2d
      pixelReady = true
      eyedropUnavailable = false
      return true
    } catch {
      // Fallback: fetch the image bytes directly if CORS allows connect-src.
      try {
        const src = imgEl.currentSrc || imgEl.src
        if (!src) throw new Error('missing src')
        const resp = await fetch(src)
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        const blob = await resp.blob()
        const bitmap = await createImageBitmap(blob)
        try {
          c2d.clearRect(0, 0, cw, ch)
          c2d.drawImage(bitmap, 0, 0, cw, ch)
          c2d.getImageData(0, 0, 1, 1)
        } finally {
          bitmap.close()
        }
        if (seq !== pixelLoadSeq || disposed) return false
        pixelCanvas = canvas
        pixelCtx = c2d
        pixelReady = true
        eyedropUnavailable = false
        return true
      } catch {
        if (seq !== pixelLoadSeq || disposed) return false
        eyedropUnavailable = true
        return false
      }
    }
  }

  async function samplePixelAtClient(clientX: number, clientY: number): Promise<void> {
    if (!stageEl || !naturalWidth || !naturalHeight) return
    const rect = stageEl.getBoundingClientRect()
    // Offset relative to stage center, then invert translate -> rotate -> scale.
    const dx = clientX - (rect.left + rect.width / 2) - panX
    const dy = clientY - (rect.top + rect.height / 2) - panY

    const rad = (-rotation * Math.PI) / 180
    const cos = Math.cos(rad)
    const sin = Math.sin(rad)
    const rx = dx * cos - dy * sin
    const ry = dx * sin + dy * cos

    const ux = rx / (flipH ? -zoom : zoom)
    const uy = ry / zoom

    const px = Math.floor(ux + naturalWidth / 2)
    const py = Math.floor(uy + naturalHeight / 2)
    if (px < 0 || py < 0 || px >= naturalWidth || py >= naturalHeight) return

    const ok = await ensurePixelBuffer()
    if (!ok || !pixelCanvas || !pixelCtx) {
      if (!railOpen) {
        railOpen = true
        if (railBtnEl) railBtnEl.setAttribute('aria-pressed', 'true')
      }
      renderRail()
      return
    }

    const sx = Math.min(pixelCanvas.width - 1, Math.max(0, Math.floor((px / naturalWidth) * pixelCanvas.width)))
    const sy = Math.min(pixelCanvas.height - 1, Math.max(0, Math.floor((py / naturalHeight) * pixelCanvas.height)))
    const data = pixelCtx.getImageData(sx, sy, 1, 1).data
    const r = data[0]
    const g = data[1]
    const b = data[2]
    const a = data[3]
    const hex = a < 255 ? `#${toHex2(r)}${toHex2(g)}${toHex2(b)}${toHex2(a)}` : `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`
    const rgb = a < 255 ? `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(2)})` : `rgb(${r}, ${g}, ${b})`
    pickedPixel = { x: px, y: py, r, g, b, a, hex, rgb }

    if (!railOpen) {
      railOpen = true
      if (railBtnEl) railBtnEl.setAttribute('aria-pressed', 'true')
    }
    renderRail()
  }

  function resolveImageSource(): string {
    revokeBlob()
    if (isSvgDoc() && doc.kind === 'text' && currentText != null) {
      const blob = new Blob([currentText], { type: 'image/svg+xml;charset=utf-8' })
      activeBlobUrl = URL.createObjectURL(blob)
      return activeBlobUrl
    }
    return mediaUrl(doc.path, doc.mtime, reloadNonce)
  }

  function loadImage(): void {
    if (!imgEl || !stageEl || !errorEl) return
    hasLoadError = false
    errorEl.hidden = true
    imgEl.hidden = false
    resetPixelBuffer()
    const src = resolveImageSource()
    imgEl.alt = basename(doc.path)
    imgEl.src = src
  }

  function renderLoadError(): void {
    if (!errorEl) return
    if (!hasLoadError) {
      errorEl.hidden = true
      return
    }
    errorEl.hidden = false
    errorEl.replaceChildren()
    errorEl.append(
      svgIcon('alertCircle'),
      h('div', 'pv-center-title', t('modes.preview.image.loadErrorTitle')),
      h('div', 'pv-center-sub', t('modes.preview.image.loadErrorDetail', { name: basename(doc.path) }))
    )
    const openBtn = h('button', 'pv-btn pv-btn-primary')
    openBtn.type = 'button'
    openBtn.append(svgIcon('external', 'pv-ic'), h('span', '', t('modes.preview.image.openExternally')))
    openBtn.addEventListener('click', () => ctx.openExternal(doc.path))
    errorEl.append(openBtn)
  }

  function showLoadError(): void {
    hasLoadError = true
    naturalWidth = 0
    naturalHeight = 0
    if (imgEl) imgEl.hidden = true
    renderLoadError()
    updateStatus()
    renderRail()
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()
    actualBtnEl = null
    flipBtnEl = null

    const zoomOutBtn = h('button', 'ed-tb-btn ed-tb-icon')
    zoomOutBtn.type = 'button'
    zoomOutBtn.title = t('modes.preview.image.zoomOutTooltip')
    zoomOutBtn.setAttribute('aria-label', t('modes.preview.image.zoomOut'))
    zoomOutBtn.append(svgIcon('zoomOut', 'ed-tb-ic'))
    zoomOutBtn.addEventListener('click', () => setZoom(zoom / ZOOM_STEP))

    const readout = h('span', 'pv-tb-readout', formatPercent(zoom))
    zoomReadoutEl = readout

    const zoomInBtn = h('button', 'ed-tb-btn ed-tb-icon')
    zoomInBtn.type = 'button'
    zoomInBtn.title = t('modes.preview.image.zoomInTooltip')
    zoomInBtn.setAttribute('aria-label', t('modes.preview.image.zoomIn'))
    zoomInBtn.append(svgIcon('zoomIn', 'ed-tb-ic'))
    zoomInBtn.addEventListener('click', () => setZoom(zoom * ZOOM_STEP))

    const fitBtn = h('button', 'ed-tb-btn ed-tb-icon')
    fitBtn.type = 'button'
    fitBtn.title = t('modes.preview.image.fitTooltip')
    fitBtn.setAttribute('aria-label', t('modes.preview.image.fitToWindow'))
    fitBtn.setAttribute('aria-pressed', String(fitMode))
    fitBtn.append(svgIcon('zoom', 'ed-tb-ic'))
    fitBtn.addEventListener('click', () => setFit())
    fitBtnEl = fitBtn

    const rotBtn = h('button', 'ed-tb-btn ed-tb-icon')
    rotBtn.type = 'button'
    rotBtn.title = t('modes.preview.image.rotateTooltip')
    rotBtn.setAttribute('aria-label', t('modes.preview.image.rotateCw'))
    rotBtn.append(svgIcon('rotateCw', 'ed-tb-ic'))
    rotBtn.addEventListener('click', () => rotateCw())

    const bgBtn = h('button', 'ed-tb-btn ed-tb-icon')
    bgBtn.type = 'button'
    bgBtn.append(svgIcon('palette', 'ed-tb-ic'))
    bgBtn.addEventListener('click', () => cycleBg())
    bgBtnEl = bgBtn
    updateBgButton()

    const infoBtn = h('button', 'ed-tb-btn ed-tb-icon')
    infoBtn.type = 'button'
    infoBtn.title = t('modes.preview.image.infoRailTooltip')
    infoBtn.setAttribute('aria-label', t('modes.preview.image.toggleInfo'))
    infoBtn.setAttribute('aria-pressed', String(railOpen))
    infoBtn.append(svgIcon('info', 'ed-tb-ic'))
    infoBtn.addEventListener('click', () => toggleRail())
    railBtnEl = infoBtn

    toolbar.append(zoomOutBtn, readout, zoomInBtn, fitBtn, rotBtn, bgBtn, infoBtn)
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

    const panel = h('div', 'pv-rail')
    const head = h('div', 'pv-rail-head')
    const title = h('div', 'pv-rail-title')
    title.append(svgIcon('fileImage', 'pv-ic'), h('span', '', t('modes.preview.image.imageInfo')))
    const closeBtn = h('button', 'pv-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('modes.preview.image.hideInfoRail')
    closeBtn.setAttribute('aria-label', t('modes.preview.image.hideInfoRail'))
    closeBtn.append(svgIcon('close', 'pv-ic-xs'))
    closeBtn.addEventListener('click', () => toggleRail())
    head.append(title, closeBtn)

    const body = h('div', 'pv-rail-body')

    // Eyedropper section
    const eyeSec = h('div', 'pv-rail-section')
    eyeSec.append(h('div', 'pv-rail-section-title', t('modes.preview.image.pixelEyedropper')))
    const card = h('div', 'pv-eyedrop-card')
    if (pickedPixel) {
      const top = h('div', 'pv-eyedrop-top')
      const swatch = h('div', 'pv-eyedrop-swatch')
      swatch.style.background = pickedPixel.rgb
      const info = h('div')
      info.append(
        h('div', 'pv-eyedrop-hex', pickedPixel.hex),
        h('div', 'pv-eyedrop-sub', `(${pickedPixel.x}, ${pickedPixel.y})`)
      )
      top.append(swatch, info)
      card.append(top)

      const kv = h('div', 'pv-kv-list')
      const addCopyRow = (label: string, val: string): void => {
        const row = h('div', 'pv-kv-row')
        row.append(h('span', 'pv-kv-key', label))
        const valEl = h('span', 'pv-kv-val pv-kv-copyable', val)
        valEl.title = t('modes.preview.image.clickToCopy')
        valEl.addEventListener('click', () => {
          api.clipboard.write(val)
          ctx.notify(t('modes.preview.image.copiedValue', { value: val }), 'info')
        })
        row.append(valEl)
        kv.append(row)
      }
      addCopyRow(t('modes.preview.image.hex'), pickedPixel.hex)
      addCopyRow(t('modes.preview.image.rgb'), pickedPixel.rgb)
      addCopyRow(t('modes.preview.image.coords'), `${pickedPixel.x}, ${pickedPixel.y}`)
      card.append(kv)
    } else if (eyedropUnavailable) {
      card.append(h('div', 'pv-eyedrop-hint', t('modes.preview.image.eyedropUnavailable')))
    } else {
      card.append(h('div', 'pv-eyedrop-hint', t('modes.preview.image.eyedropHint')))
    }
    eyeSec.append(card)
    body.append(eyeSec)

    // File properties section
    const propSec = h('div', 'pv-rail-section')
    propSec.append(h('div', 'pv-rail-section-title', t('modes.preview.image.properties')))
    const props = h('div', 'pv-kv-list')
    const addProp = (k: string, v: string): void => {
      const r = h('div', 'pv-kv-row')
      r.append(h('span', 'pv-kv-key', k), h('span', 'pv-kv-val', v))
      props.append(r)
    }
    addProp(
      t('modes.preview.image.dimensions'),
      naturalWidth && naturalHeight
        ? t('modes.preview.image.dimensionsValue', { width: String(naturalWidth), height: String(naturalHeight) })
        : '—'
    )
    addProp(t('modes.preview.image.aspectRatio'), formatAspect(naturalWidth, naturalHeight))
    addProp(t('modes.preview.image.fileSize'), fmtBytes(doc.size ?? doc.probe?.size))
    addProp(t('modes.preview.image.format'), formatLabel())
    if (doc.mime || doc.probe?.mime) {
      addProp(t('modes.preview.image.mime'), doc.mime ?? doc.probe?.mime ?? '')
    }
    if (rotation !== 0 || flipH) {
      addProp(
        t('modes.preview.image.transform'),
        flipH
          ? t('modes.preview.image.transformFlipped', { degrees: String(rotation) })
          : t('modes.preview.image.transformRotated', { degrees: String(rotation) })
      )
    }

    const meta = doc.probe?.metadata
    if (meta) {
      for (const [key, val] of Object.entries(meta)) {
        if (val == null || val === '') continue
        const label = Object.prototype.hasOwnProperty.call(META_KEY_LABELS, key)
          ? t(META_KEY_LABELS[key as keyof typeof META_KEY_LABELS])
          : key
              .replace(/([a-z])([A-Z])/g, '$1 $2')
              .replace(/_/g, ' ')
              .replace(/^./, (c) => c.toUpperCase())
        const formattedVal = typeof val === 'boolean' ? (val ? t('common.yes') : t('common.no')) : String(val)
        addProp(label, formattedVal)
      }
    }
    propSec.append(props)
    body.append(propSec)

    panel.append(head, body)
    rail.append(panel)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    if (naturalWidth && naturalHeight) {
      items.append(
        h(
          'span',
          'ed-status-item',
          t('modes.preview.image.dimensionsValue', { width: String(naturalWidth), height: String(naturalHeight) })
        )
      )
    }
    items.append(
      h('span', 'ed-status-item', formatPercent(zoom)),
      h('span', 'ed-status-item', fmtBytes(doc.size ?? doc.probe?.size)),
      h('span', 'ed-status-item ed-status-lang', formatLabel())
    )
    slots.status.replaceChildren(items)
  }

  function clearCleanups(): void {
    for (const fn of cleanups) fn()
    cleanups = []
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
  }

  const instance: EditorModeInstance = {
    modeId: 'image-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      clearCleanups()

      const root = h('div', 'pv-root pv-img-root')
      root.tabIndex = 0
      rootEl = root

      const stage = h('div', 'pv-img-stage')
      stage.dataset.bg = bg
      stageEl = stage

      const img = document.createElement('img')
      img.className = 'pv-img-el'
      img.draggable = false
      imgEl = img

      const err = h('div', 'pv-center-state')
      err.hidden = true
      errorEl = err

      img.addEventListener('load', () => {
        if (disposed) return
        naturalWidth = img.naturalWidth || (isSvgDoc() ? img.width || 300 : 0)
        naturalHeight = img.naturalHeight || (isSvgDoc() ? img.height || 150 : 0)
        hasLoadError = false
        applyTransform()
        renderRail()
      })

      img.addEventListener('error', () => {
        if (disposed) return
        showLoadError()
      })

      // Wheel zoom (Ctrl/Cmd + Wheel or plain wheel when zoomed)
      const onWheel = (e: WheelEvent): void => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault()
          const factor = Math.exp(-e.deltaY * 0.0022)
          setZoom(zoom * factor, e.clientX, e.clientY)
        }
      }
      stage.addEventListener('wheel', onWheel, { passive: false })

      // Pointer drag pan + click eyedropper
      const onPointerDown = (e: PointerEvent): void => {
        if (e.button !== 0 || hasLoadError) return
        root.focus()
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
        if (stage.hasPointerCapture(e.pointerId)) {
          stage.releasePointerCapture(e.pointerId)
        }
        if (!dragMoved) {
          void samplePixelAtClient(e.clientX, e.clientY)
        }
      }
      const onDblClick = (): void => {
        if (hasLoadError) return
        if (fitMode) setActual()
        else setFit()
      }
      const onKeyDown = (e: KeyboardEvent): void => {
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
        } else if (e.key === 'r' || e.key === 'R') {
          e.preventDefault()
          rotateCw()
        } else if (e.key === 'f' || e.key === 'F') {
          e.preventDefault()
          toggleFlipH()
        } else if (e.key === 'i' || e.key === 'I') {
          e.preventDefault()
          toggleRail()
        }
      }

      stage.addEventListener('pointerdown', onPointerDown)
      stage.addEventListener('pointermove', onPointerMove)
      stage.addEventListener('pointerup', onPointerUp)
      stage.addEventListener('pointercancel', onPointerUp)
      stage.addEventListener('dblclick', onDblClick)
      root.addEventListener('keydown', onKeyDown)

      cleanups.push(() => {
        stage.removeEventListener('wheel', onWheel)
        stage.removeEventListener('pointerdown', onPointerDown)
        stage.removeEventListener('pointermove', onPointerMove)
        stage.removeEventListener('pointerup', onPointerUp)
        stage.removeEventListener('pointercancel', onPointerUp)
        stage.removeEventListener('dblclick', onDblClick)
        root.removeEventListener('keydown', onKeyDown)
      })

      stage.append(img, err)
      root.append(stage)
      host.replaceChildren(root)

      resizeObserver = new ResizeObserver(() => {
        if (fitMode && !disposed) applyTransform()
      })
      resizeObserver.observe(stage)

      renderToolbar(nextSlots.toolbar)
      renderRail()
      updateStatus()
      loadImage()
    },

    unmount(): void {
      clearCleanups()
      dragging = false
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      stageEl = null
      imgEl = null
      errorEl = null
      zoomReadoutEl = null
      fitBtnEl = null
      actualBtnEl = null
      flipBtnEl = null
      bgBtnEl = null
      railBtnEl = null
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
        zoom,
        fitMode,
        panX,
        panY,
        rotation,
        flipH,
        bg,
        railOpen
      } satisfies StashedImageState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedImageState>
      if (typeof s.zoom === 'number') zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, s.zoom))
      if (typeof s.fitMode === 'boolean') fitMode = s.fitMode
      if (typeof s.panX === 'number') panX = s.panX
      if (typeof s.panY === 'number') panY = s.panY
      if (typeof s.rotation === 'number') rotation = s.rotation
      if (typeof s.flipH === 'boolean') flipH = s.flipH
      if (s.bg === 'checker' || s.bg === 'dark' || s.bg === 'light') bg = s.bg
      if (typeof s.railOpen === 'boolean') railOpen = s.railOpen
      if (stageEl) stageEl.dataset.bg = bg
      updateBgButton()
      if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
      applyTransform()
      renderRail()
    },

    getText(): string {
      return doc.kind === 'text' ? (currentText ?? doc.text ?? '') : ''
    },

    applyExternalChange(text: string): void {
      if (doc.kind !== 'text') return
      currentText = text
      doc.text = text
      doc.savedText = text
      doc.size = text.length
      if (imgEl) loadImage()
    },

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      if (nextDoc.kind === 'text' && nextDoc.text != null) {
        currentText = nextDoc.text
      }
      reloadNonce++
      if (imgEl) loadImage()
      else renderRail()
    },

    markSaved(text: string): void {
      if (doc.kind === 'text') {
        currentText = text
        doc.savedText = text
      }
    },

    focus(): void {
      rootEl?.focus()
    },

    goto(): void {},

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      const category = t('modes.preview.image.category')
      return [
        { id: 'image.fit', label: t('modes.preview.image.cmdFit'), category, shortcut: '0', run: () => setFit() },
        { id: 'image.actual', label: t('modes.preview.image.cmdActual'), category, shortcut: '1', run: () => setActual() },
        { id: 'image.zoomIn', label: t('modes.preview.image.cmdZoomIn'), category, shortcut: '+', run: () => setZoom(zoom * ZOOM_STEP) },
        { id: 'image.zoomOut', label: t('modes.preview.image.cmdZoomOut'), category, shortcut: '-', run: () => setZoom(zoom / ZOOM_STEP) },
        { id: 'image.rotate', label: t('modes.preview.image.cmdRotate'), category, shortcut: 'R', run: () => rotateCw() },
        { id: 'image.flipH', label: t('modes.preview.image.cmdFlipH'), category, shortcut: 'F', run: () => toggleFlipH() },
        { id: 'image.cycleBg', label: t('modes.preview.image.cmdCycleBg'), category, run: () => cycleBg() },
        { id: 'image.toggleInfo', label: t('modes.preview.image.cmdToggleInfo'), category, shortcut: 'I', run: () => toggleRail() },
        { id: 'image.openExternal', label: t('modes.preview.image.cmdOpenExternal'), category, run: () => ctx.openExternal(doc.path) }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    refreshLocale(): void {
      if (!slots) return
      renderToolbar(slots.toolbar)
      renderLoadError()
      applyTransform()
      renderRail()
      ctx.onCommandsChange()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      revokeBlob()
      resetPixelBuffer()
    }
  }

  return instance
}
