import type { Text } from '@codemirror/state'
import { EditorView, WidgetType } from '@codemirror/view'
import { parse as parseYaml, parseDocument as parseYamlDoc, stringify as stringifyYaml } from 'yaml'
import { t, uiLocale, type MessageKey } from '../../../../../shared/i18n/index.ts'
import { dirname, isWindowsPath, join, normalize } from '../../../../../shared/paths'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import { commitSurgicalRange } from './table-widget'

const CALLOUT_TYPE_KEYS: Record<string, MessageKey> = {
  NOTE: 'modes.markdown.callout.typeNote',
  TIP: 'modes.markdown.callout.typeTip',
  IMPORTANT: 'modes.markdown.callout.typeImportant',
  WARNING: 'modes.markdown.callout.typeWarning',
  CAUTION: 'modes.markdown.callout.typeCaution',
  QUOTE: 'modes.markdown.callout.typeQuote'
}

export function localizeCalloutType(rawType: string): string {
  const key = CALLOUT_TYPE_KEYS[rawType.toUpperCase()]
  if (key) return t(key)
  return rawType ? rawType[0].toUpperCase() + rawType.slice(1).toLowerCase() : ''
}

// ---------------------------------------------------------------------------
// Lazy loaders & LRU caches (KaTeX, Mermaid, DOMPurify)
// ---------------------------------------------------------------------------

type DomPurifyLike = {
  sanitize(source: string, config?: Record<string, unknown>): string
}

let domPurifyPromise: Promise<DomPurifyLike> | null = null
export function loadDomPurify(): Promise<DomPurifyLike> {
  if (!domPurifyPromise) {
    domPurifyPromise = import('dompurify').then((m) => (m.default ?? m) as unknown as DomPurifyLike)
  }
  return domPurifyPromise
}

type KatexLike = {
  renderToString(tex: string, options?: Record<string, unknown>): string
}

let katexPromise: Promise<KatexLike> | null = null
export function loadKatex(): Promise<KatexLike> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import('katex'),
      // @ts-ignore Vite lazy-loads CSS side-effect chunk
      import('katex/dist/katex.min.css')
    ]).then(([m]) => (m.default ?? m) as unknown as KatexLike)
  }
  return katexPromise
}

type MermaidLike = {
  initialize(config: Record<string, unknown>): void
  render(id: string, text: string): Promise<{ svg: string }>
}

let mermaidPromise: Promise<MermaidLike> | null = null
let mermaidTheme: 'dark' | 'default' | null = null
let mermaidRenderSeq = 0

export async function loadMermaid(dark: boolean): Promise<MermaidLike> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => (m.default ?? m) as unknown as MermaidLike)
  }
  const mermaid = await mermaidPromise
  const nextTheme = dark ? 'dark' : 'default'
  if (mermaidTheme !== nextTheme) {
    mermaidTheme = nextTheme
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

const katexCache = new Map<string, string>()
const mermaidCache = new Map<string, string>()
const MAX_CACHE = 180

function putCache(cache: Map<string, string>, key: string, val: string): void {
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, val)
}

export function getCachedKatex(tex: string, displayMode: boolean): string | undefined {
  return katexCache.get(`${displayMode ? 'D' : 'I'}:${tex}`)
}

export async function renderKatexHtml(tex: string, displayMode: boolean): Promise<string> {
  const key = `${displayMode ? 'D' : 'I'}:${tex}`
  const hit = katexCache.get(key)
  if (hit !== undefined) return hit
  const [katex, purify] = await Promise.all([loadKatex(), loadDomPurify()])
  const raw = katex.renderToString(tex, {
    displayMode,
    trust: false,
    throwOnError: false,
    strict: false,
    output: 'htmlAndMathml'
  })
  const clean = purify.sanitize(raw, {
    USE_PROFILES: { html: true, mathMl: true, svg: true }
  })
  putCache(katexCache, key, clean)
  return clean
}

export function getCachedMermaid(code: string, dark: boolean): string | undefined {
  return mermaidCache.get(`${dark ? 'dark' : 'light'}:${code}`)
}

export async function renderMermaidSvg(code: string, dark: boolean): Promise<{ svg?: string; error?: string }> {
  const key = `${dark ? 'dark' : 'light'}:${code}`
  const hit = mermaidCache.get(key)
  if (hit !== undefined) return { svg: hit }
  try {
    const [mermaid, purify] = await Promise.all([loadMermaid(dark), loadDomPurify()])
    const id = `byndery-mmd-${++mermaidRenderSeq}`
    const { svg } = await mermaid.render(id, code)
    const clean = purify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ['script', 'foreignObject'],
      FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover']
    })
    putCache(mermaidCache, key, clean)
    return { svg: clean }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { error: msg.replace(/\s+/g, ' ').slice(0, 260) }
  }
}

// ---------------------------------------------------------------------------
// Currency-safe inline math scanner ($...$)
// ---------------------------------------------------------------------------

export interface InlineMathSpan {
  from: number // relative offset in lineText (including opening $)
  to: number // relative offset in lineText (after closing $)
  tex: string
}

function overlapsAny(a: number, b: number, ranges: Array<[number, number]>): boolean {
  for (const [rf, rt] of ranges) {
    if (a < rt && b > rf) return true
  }
  return false
}

/**
 * Finds Pandoc/Obsidian-style `$...$` inline math inside a single line while
 * guarding against currency strings like `$20 to $30` or `$5`.
 */
export function findInlineMathSpans(lineText: string, excluded: Array<[number, number]> = []): InlineMathSpan[] {
  const spans: InlineMathSpan[] = []
  const len = lineText.length
  let i = 0

  while (i < len) {
    if (lineText[i] === '\\') {
      i += 2
      continue
    }
    if (lineText[i] !== '$') {
      i++
      continue
    }
    // Skip `$$` (display math delimiter).
    if (lineText[i + 1] === '$') {
      i += 2
      continue
    }
    // Opening `$` must not be preceded by alphanumeric or `$` and must not be followed by space.
    const prev = i > 0 ? lineText[i - 1] : ''
    const next = i + 1 < len ? lineText[i + 1] : ''
    if (!next || /\s/.test(next) || prev === '$') {
      i++
      continue
    }
    if (overlapsAny(i, i + 1, excluded)) {
      i++
      continue
    }

    let j = i + 1
    let close = -1
    while (j < len) {
      if (lineText[j] === '\\') {
        j += 2
        continue
      }
      if (lineText[j] === '$') {
        if (lineText[j + 1] === '$') {
          j += 2
          continue
        }
        const beforeClose = lineText[j - 1]
        const afterClose = j + 1 < len ? lineText[j + 1] : ''
        // Currency guard: closing `$` cannot be preceded by whitespace and cannot be followed by a digit.
        if (!/\s/.test(beforeClose) && !/\d/.test(afterClose)) {
          close = j
          break
        }
      }
      j++
    }

    if (close > i + 1) {
      const candidate = lineText.slice(i + 1, close)
      // Reject pure currency spans like "$20 to $30" -> candidate "20 to " already blocked by space before $,
      // also reject "$20-$30" where candidate is digits+punctuation only and afterClose is digit (already blocked),
      // and reject lone currency like "$100,000" (would never match a second $ anyway).
      const looksLikeCurrency = /^\d[\d,.\s]*(?:to|and|or|-|–|—|\+)?\s*$/i.test(candidate)
      if (!looksLikeCurrency && !overlapsAny(i, close + 1, excluded)) {
        spans.push({ from: i, to: close + 1, tex: candidate })
        i = close + 1
        continue
      }
    }
    i++
  }
  return spans
}

// ---------------------------------------------------------------------------
// Live TeX Editor Popover (shared by Inline & Block Math widgets)
// ---------------------------------------------------------------------------

let activeMathPopover: { close: () => void } | null = null

export function openMathEditorPopover(
  anchorEl: HTMLElement,
  initialTex: string,
  displayMode: boolean,
  onCommit: (nextTex: string) => void
): void {
  activeMathPopover?.close()

  const pop = h('div', 'md-math-popover')
  pop.setAttribute('data-own-keys', '1')
  const header = h('div', 'md-math-pop-head')
  header.append(
    h('span', 'md-math-pop-title', displayMode ? t('modes.markdown.math.displayTitle') : t('modes.markdown.math.inlineTitle')),
    h('span', 'md-math-pop-hint', t('modes.markdown.math.editorHint'))
  )

  const area = h('textarea', 'md-math-pop-input')
  area.setAttribute('data-own-keys', '1')
  area.value = initialTex
  area.rows = displayMode ? 4 : 2
  area.spellcheck = false

  const preview = h('div', 'md-math-pop-preview')
  const actions = h('div', 'md-math-pop-actions')
  const cancelBtn = h('button', 'md-pop-btn', t('common.cancel'))
  cancelBtn.type = 'button'
  const saveBtn = h('button', 'md-pop-btn md-pop-btn-primary', t('common.apply'))
  saveBtn.type = 'button'
  actions.append(cancelBtn, saveBtn)

  pop.append(header, area, preview, actions)
  document.body.append(pop)

  const rect = anchorEl.getBoundingClientRect()
  const popW = Math.min(440, window.innerWidth - 24)
  pop.style.width = `${popW}px`
  const left = Math.max(12, Math.min(rect.left, window.innerWidth - popW - 12))
  const spaceBelow = window.innerHeight - rect.bottom
  const top = spaceBelow > 220 ? rect.bottom + 8 : Math.max(12, rect.top - 220)
  pop.style.left = `${Math.round(left)}px`
  pop.style.top = `${Math.round(top)}px`

  let renderSeq = 0
  const updatePreview = (): void => {
    const seq = ++renderSeq
    const tex = area.value.trim()
    if (!tex) {
      preview.textContent = t('modes.markdown.math.placeholder')
      return
    }
    void renderKatexHtml(tex, displayMode).then((html) => {
      if (seq !== renderSeq || !pop.isConnected) return
      preview.innerHTML = html
    })
  }
  updatePreview()

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    document.removeEventListener('mousedown', onOutside, true)
    pop.remove()
    if (activeMathPopover?.close === close) activeMathPopover = null
  }
  const onOutside = (e: MouseEvent): void => {
    if (!pop.contains(e.target as Node)) close()
  }
  const commit = (): void => {
    const next = area.value
    close()
    onCommit(next)
  }

  document.addEventListener('mousedown', onOutside, true)
  cancelBtn.addEventListener('click', close)
  saveBtn.addEventListener('click', commit)
  area.addEventListener('input', updatePreview)
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (!displayMode && !e.shiftKey))) {
      e.preventDefault()
      commit()
    }
  })

  activeMathPopover = { close }
  area.focus()
  area.setSelectionRange(area.value.length, area.value.length)
}

export class InlineMathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly from: number,
    readonly to: number,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: InlineMathWidget): boolean {
    return (
      other.tex === this.tex &&
      other.from === this.from &&
      other.to === this.to &&
      other.locale === this.locale
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const span = h('span', 'md-math-inline')
    span.title = t('modes.markdown.math.clickToEdit')
    const cached = getCachedKatex(this.tex, false)
    if (cached) {
      span.innerHTML = cached
    } else {
      span.textContent = this.tex
      void renderKatexHtml(this.tex, false).then((html) => {
        if (span.isConnected) span.innerHTML = html
      })
    }

    span.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openMathEditorPopover(span, this.tex, false, (nextTex) => {
        if (!view.dom.isConnected) return
        const clean = nextTex.replace(/\r?\n/g, ' ').trim()
        if (!clean) return
        commitSurgicalRange(view, this.from, this.to, `$${clean}$`)
        view.focus()
      })
    })
    return span
  }

  ignoreEvent(): boolean {
    return true
  }
}

export class BlockMathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly from: number,
    readonly to: number,
    readonly startLine: number,
    readonly style: 'dollar' | 'fence',
    readonly onEditRaw: (startLine: number) => void,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: BlockMathWidget): boolean {
    return (
      other.tex === this.tex &&
      other.from === this.from &&
      other.to === this.to &&
      other.style === this.style &&
      other.locale === this.locale
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = h('div', 'md-math-block')
    wrap.setAttribute('contenteditable', 'false')

    const tools = h('div', 'md-block-mini-bar')
    const badge = h('span', 'md-block-badge', 'LaTeX')
    const copyBtn = h('button', 'md-block-tool-btn')
    copyBtn.type = 'button'
    copyBtn.append(svgIcon('copy', 'ic-xs'), h('span', '', t('common.copy')))
    copyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      api.clipboard.write(this.tex)
      flashButtonCopied(copyBtn)
    })

    const editBtn = h('button', 'md-block-tool-btn')
    editBtn.type = 'button'
    editBtn.append(svgIcon('code', 'ic-xs'), h('span', '', t('modes.markdown.block.source')))
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.onEditRaw(this.startLine)
    })

    tools.append(badge, copyBtn, editBtn)

    const body = h('div', 'md-math-block-body')
    const cached = getCachedKatex(this.tex, true)
    if (cached) {
      body.innerHTML = cached
    } else {
      body.textContent = this.tex
      void renderKatexHtml(this.tex, true).then((html) => {
        if (body.isConnected) body.innerHTML = html
      })
    }

    body.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openMathEditorPopover(wrap, this.tex, true, (nextTex) => {
        if (!view.dom.isConnected) return
        const clean = nextTex.trim()
        const wrapped = this.style === 'fence' ? `\`\`\`math\n${clean}\n\`\`\`` : `$$\n${clean}\n$$`
        commitSurgicalRange(view, this.from, this.to, wrapped)
        view.focus()
      })
    })

    wrap.append(tools, body)
    return wrap
  }

  ignoreEvent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Mermaid Diagrams (Preview | Code | Split + Fullscreen Zoom + Copy SVG + PNG)
// ---------------------------------------------------------------------------

export type MermaidViewMode = 'preview' | 'code' | 'split'

let activeMermaidModal: { close: () => void } | null = null

function openMermaidZoomModal(svgHtml: string, dark: boolean): void {
  activeMermaidModal?.close()

  const backdrop = h('div', 'md-mermaid-modal-backdrop')
  backdrop.setAttribute('data-own-keys', '1')
  const modal = h('div', 'md-mermaid-modal')
  if (dark) modal.classList.add('is-dark')

  let zoom = 1
  let panX = 0
  let panY = 0

  const bar = h('div', 'md-mermaid-modal-bar')
  const title = h('span', 'md-mermaid-modal-title', t('modes.markdown.mermaid.title'))
  const zoomLabel = h('span', 'md-mermaid-zoom-val', '100%')

  const applyTransform = (): void => {
    stage.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`
  }

  const btnOut = h('button', 'md-block-tool-btn', '−')
  btnOut.type = 'button'
  btnOut.title = t('modes.markdown.mermaid.zoomOut')
  btnOut.addEventListener('click', () => {
    zoom = Math.max(0.25, Math.round((zoom - 0.2) * 100) / 100)
    applyTransform()
  })

  const btnIn = h('button', 'md-block-tool-btn', '+')
  btnIn.type = 'button'
  btnIn.title = t('modes.markdown.mermaid.zoomIn')
  btnIn.addEventListener('click', () => {
    zoom = Math.min(4, Math.round((zoom + 0.2) * 100) / 100)
    applyTransform()
  })

  const btnReset = h('button', 'md-block-tool-btn', t('common.reset'))
  btnReset.type = 'button'
  btnReset.addEventListener('click', () => {
    zoom = 1
    panX = 0
    panY = 0
    applyTransform()
  })

  const btnCopy = h('button', 'md-block-tool-btn')
  btnCopy.type = 'button'
  btnCopy.append(svgIcon('copy', 'ic-xs'), h('span', '', t('modes.markdown.mermaid.copySvg')))
  btnCopy.addEventListener('click', () => {
    api.clipboard.write(svgHtml)
    flashButtonCopied(btnCopy)
  })

  const btnPng = h('button', 'md-block-tool-btn')
  btnPng.type = 'button'
  btnPng.title = t('modes.markdown.mermaid.downloadPng')
  btnPng.append(svgIcon('download', 'ic-xs'), h('span', '', 'PNG'))
  btnPng.addEventListener('click', () => void downloadSvgAsPng(svgHtml, dark))

  const btnClose = h('button', 'md-block-tool-btn')
  btnClose.type = 'button'
  btnClose.append(svgIcon('close', 'ic-xs'))
  btnClose.title = t('modes.markdown.mermaid.closeModal')

  const spacer = h('span', 'md-tbl-spacer')
  bar.append(title, spacer, btnOut, zoomLabel, btnIn, btnReset, btnCopy, btnPng, btnClose)

  const viewport = h('div', 'md-mermaid-modal-viewport')
  const stage = h('div', 'md-mermaid-modal-stage')
  stage.innerHTML = svgHtml
  viewport.append(stage)

  let dragging = false
  let startX = 0
  let startY = 0
  viewport.addEventListener('pointerdown', (e) => {
    dragging = true
    startX = e.clientX - panX
    startY = e.clientY - panY
    viewport.setPointerCapture(e.pointerId)
    viewport.classList.add('is-dragging')
  })
  viewport.addEventListener('pointermove', (e) => {
    if (!dragging) return
    panX = e.clientX - startX
    panY = e.clientY - startY
    applyTransform()
  })
  viewport.addEventListener('pointerup', () => {
    dragging = false
    viewport.classList.remove('is-dragging')
  })
  viewport.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.12 : 0.88
      zoom = Math.max(0.25, Math.min(4.5, zoom * factor))
      applyTransform()
    },
    { passive: false }
  )

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    document.removeEventListener('keydown', onKey)
    backdrop.remove()
    if (activeMermaidModal?.close === close) activeMermaidModal = null
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') close()
  }
  btnClose.addEventListener('click', close)
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })
  document.addEventListener('keydown', onKey)

  activeMermaidModal = { close }
  modal.append(bar, viewport)
  backdrop.append(modal)
  document.body.append(backdrop)
}

async function downloadSvgAsPng(svgHtml: string, dark: boolean): Promise<void> {
  const parser = new DOMParser()
  const doc = parser.parseFromString(svgHtml, 'image/svg+xml')
  const svgEl = doc.querySelector('svg')
  if (!svgEl) return
  svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg')

  let width = 800
  let height = 600
  const vb = svgEl.getAttribute('viewBox')
  if (vb) {
    const parts = vb.trim().split(/[\s,]+/).map(Number)
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      width = Math.ceil(parts[2])
      height = Math.ceil(parts[3])
    }
  } else {
    const wAttr = parseFloat(svgEl.getAttribute('width') ?? '')
    const hAttr = parseFloat(svgEl.getAttribute('height') ?? '')
    if (wAttr > 0) width = Math.ceil(wAttr)
    if (hAttr > 0) height = Math.ceil(hAttr)
  }
  svgEl.setAttribute('width', String(width))
  svgEl.setAttribute('height', String(height))

  const serialized = new XMLSerializer().serializeToString(svgEl)
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`

  const img = new Image()
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve()
    img.onerror = () => reject(new Error('SVG rasterization failed'))
    img.src = dataUrl
  }).catch(() => undefined)

  if (!img.complete || img.naturalWidth === 0) return

  const scale = 2
  const pad = 24
  const canvas = document.createElement('canvas')
  canvas.width = (width + pad * 2) * scale
  canvas.height = (height + pad * 2) * scale
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.scale(scale, scale)
  ctx.fillStyle = dark ? '#1b1a18' : '#ffffff'
  ctx.fillRect(0, 0, width + pad * 2, height + pad * 2)
  ctx.drawImage(img, pad, pad, width, height)

  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'))
  if (!blob) return
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `diagram-${Date.now()}.png`
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const MERMAID_MODE_KEYS: Record<MermaidViewMode, MessageKey> = {
  preview: 'modes.markdown.mermaid.modePreview',
  code: 'modes.markdown.mermaid.modeCode',
  split: 'modes.markdown.mermaid.modeSplit'
}

function buildMermaidHeader(
  code: string,
  dark: boolean,
  mode: MermaidViewMode,
  startLine: number,
  getSvg: () => string,
  onSetMode: (startLine: number, next: MermaidViewMode) => void
): HTMLElement {
  const bar = h('div', 'md-mermaid-bar')
  const label = h('span', 'md-mermaid-label')
  label.append(svgIcon('diagram', 'ic-xs'), h('span', '', 'Mermaid'))

  const seg = h('div', 'md-mini-seg')
  for (const m of ['preview', 'code', 'split'] as const) {
    const btn = h('button', `md-mini-seg-btn${mode === m ? ' is-active' : ''}`, t(MERMAID_MODE_KEYS[m]))
    btn.type = 'button'
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      onSetMode(startLine, m)
    })
    seg.append(btn)
  }

  const spacer = h('span', 'md-tbl-spacer')

  const btnZoom = h('button', 'md-block-tool-btn')
  btnZoom.type = 'button'
  btnZoom.title = t('modes.markdown.mermaid.zoomTip')
  btnZoom.append(svgIcon('zoom', 'ic-xs'))
  btnZoom.addEventListener('mousedown', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const svg = getSvg()
    if (svg) openMermaidZoomModal(svg, dark)
  })

  const btnSvg = h('button', 'md-block-tool-btn')
  btnSvg.type = 'button'
  btnSvg.title = t('modes.markdown.mermaid.copySvg')
  btnSvg.append(svgIcon('copy', 'ic-xs'), h('span', '', 'SVG'))
  btnSvg.addEventListener('mousedown', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const svg = getSvg() || code
    api.clipboard.write(svg)
    flashButtonCopied(btnSvg)
  })

  const btnPng = h('button', 'md-block-tool-btn')
  btnPng.type = 'button'
  btnPng.title = t('modes.markdown.mermaid.downloadPng')
  btnPng.append(svgIcon('download', 'ic-xs'), h('span', '', 'PNG'))
  btnPng.addEventListener('mousedown', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const svg = getSvg()
    if (svg) void downloadSvgAsPng(svg, dark)
  })

  bar.append(label, seg, spacer, btnZoom, btnSvg, btnPng)
  return bar
}

export class MermaidBlockWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly dark: boolean,
    readonly mode: MermaidViewMode,
    readonly startLine: number,
    readonly onSetMode: (startLine: number, next: MermaidViewMode) => void,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: MermaidBlockWidget): boolean {
    return (
      other.code === this.code &&
      other.dark === this.dark &&
      other.mode === this.mode &&
      other.startLine === this.startLine &&
      other.locale === this.locale
    )
  }

  toDOM(): HTMLElement {
    const wrap = h('div', `md-mermaid-block md-mermaid-${this.mode}`)
    wrap.setAttribute('contenteditable', 'false')

    let currentSvg = getCachedMermaid(this.code, this.dark) ?? ''
    const bar = buildMermaidHeader(this.code, this.dark, this.mode, this.startLine, () => currentSvg, this.onSetMode)
    wrap.append(bar)

    if (this.mode === 'preview') {
      const canvas = h('div', 'md-mermaid-canvas')
      if (currentSvg) {
        canvas.innerHTML = currentSvg
      } else {
        canvas.append(h('span', 'md-mermaid-loading', t('modes.markdown.mermaid.rendering')))
        void renderMermaidSvg(this.code, this.dark).then((res) => {
          if (!canvas.isConnected) return
          if (res.svg) {
            currentSvg = res.svg
            canvas.innerHTML = res.svg
          } else {
            canvas.textContent = ''
            canvas.append(h('div', 'md-mermaid-error', res.error ?? t('modes.markdown.mermaid.syntaxError')))
          }
        })
      }
      wrap.append(canvas)
    }

    return wrap
  }

  ignoreEvent(): boolean {
    return true
  }
}

/** Live diagram preview placed directly underneath a Mermaid fence in `split` mode. */
export class MermaidSplitPreviewWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly dark: boolean,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: MermaidSplitPreviewWidget): boolean {
    return other.code === this.code && other.dark === this.dark && other.locale === this.locale
  }

  toDOM(): HTMLElement {
    const wrap = h('div', 'md-mermaid-split-preview')
    wrap.setAttribute('contenteditable', 'false')
    const cached = getCachedMermaid(this.code, this.dark)
    if (cached) {
      wrap.innerHTML = cached
    } else {
      wrap.append(h('span', 'md-mermaid-loading', t('modes.markdown.mermaid.rendering')))
      void renderMermaidSvg(this.code, this.dark).then((res) => {
        if (!wrap.isConnected) return
        if (res.svg) wrap.innerHTML = res.svg
        else {
          wrap.textContent = ''
          wrap.append(h('div', 'md-mermaid-error', res.error ?? t('modes.markdown.mermaid.syntaxError')))
        }
      })
    }
    return wrap
  }

  ignoreEvent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// YAML (---) & TOML (+++) Frontmatter Detector & Properties Card
// ---------------------------------------------------------------------------

export interface FrontmatterBlock {
  from: number
  to: number
  endLine: number
  format: 'yaml' | 'toml'
  fence: '---' | '+++'
  rawBody: string
}

export function detectFrontmatter(doc: Text): FrontmatterBlock | null {
  if (doc.lines < 3) return null
  const first = doc.line(1).text.trim()
  if (first !== '---' && first !== '+++') return null
  const format: 'yaml' | 'toml' = first === '---' ? 'yaml' : 'toml'
  const maxScan = Math.min(doc.lines, 200)

  for (let i = 2; i <= maxScan; i++) {
    const t = doc.line(i).text.trim()
    if ((format === 'yaml' && (t === '---' || t === '...')) || (format === 'toml' && t === '+++')) {
      const endLineObj = doc.line(i)
      const bodyFrom = doc.line(2).from
      const bodyTo = i > 2 ? doc.line(i - 1).to : bodyFrom
      return {
        from: 0,
        to: endLineObj.to,
        endLine: i,
        format,
        fence: first,
        rawBody: doc.sliceString(bodyFrom, bodyTo)
      }
    }
  }
  return null
}

interface ParsedFrontmatter {
  entries: Array<{ key: string; value: unknown }>
  editable: boolean
  readOnlyReason?: string
}

function parseSimpleToml(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const valRaw = trimmed.slice(eq + 1).trim()
    if (valRaw === 'true' || valRaw === 'false') out[key] = valRaw === 'true'
    else if (/^["'].*["']$/.test(valRaw)) out[key] = valRaw.slice(1, -1)
    else if (/^\[.*\]$/.test(valRaw)) {
      out[key] = valRaw
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean)
    } else if (/^-?\d+(\.\d+)?$/.test(valRaw)) out[key] = Number(valRaw)
    else out[key] = valRaw
  }
  return out
}

function inspectFrontmatter(fm: FrontmatterBlock): ParsedFrontmatter {
  if (fm.format === 'toml') {
    const obj = parseSimpleToml(fm.rawBody)
    return {
      entries: Object.entries(obj).map(([key, value]) => ({ key, value })),
      editable: false,
      readOnlyReason: t('modes.markdown.frontmatter.roToml')
    }
  }

  try {
    const doc = parseYamlDoc(fm.rawBody)
    const parsed = parseYaml(fm.rawBody)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { entries: [], editable: false, readOnlyReason: t('modes.markdown.frontmatter.roNonMappingYaml') }
    }
    const obj = parsed as Record<string, unknown>
    const entries = Object.entries(obj).map(([key, value]) => ({ key, value }))

    // Fail-closed round-trip check: if comments, anchors/aliases, custom tags, or nested objects exist, stay read-only!
    const hasComments = /(^|\s)#/.test(fm.rawBody)
    const hasAnchorsOrTags = /(^|\s)[&*!]\S/.test(fm.rawBody)
    const hasErrors = doc.errors.length > 0
    const allSimple = entries.every(
      ({ value }) =>
        value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        value instanceof Date ||
        (Array.isArray(value) && value.every((x) => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean'))
    )

    let roundTripSafe = false
    if (!hasComments && !hasAnchorsOrTags && !hasErrors && allSimple) {
      const reserialized = stringifyYaml(obj).trimEnd()
      const reparsed = parseYaml(reserialized)
      roundTripSafe = JSON.stringify(reparsed) === JSON.stringify(parsed)
    }

    return {
      entries,
      editable: roundTripSafe,
      readOnlyReason: roundTripSafe
        ? undefined
        : hasComments
          ? t('modes.markdown.frontmatter.roYamlComments')
          : hasAnchorsOrTags
            ? t('modes.markdown.frontmatter.roYamlAnchors')
            : t('modes.markdown.frontmatter.roComplexYaml')
    }
  } catch {
    return { entries: [], editable: false, readOnlyReason: t('modes.markdown.frontmatter.roInvalidYaml') }
  }
}

export class FrontmatterWidget extends WidgetType {
  constructor(
    readonly fm: FrontmatterBlock,
    readonly onEditRaw: () => void,
    readonly collapsed = false,
    readonly onToggleCollapse?: () => void,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: FrontmatterWidget): boolean {
    return (
      other.fm.rawBody === this.fm.rawBody &&
      other.fm.format === this.fm.format &&
      other.fm.to === this.fm.to &&
      other.collapsed === this.collapsed &&
      other.locale === this.locale
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const info = inspectFrontmatter(this.fm)
    const card = h('div', 'md-fm-card')
    card.setAttribute('contenteditable', 'false')

    const header = h('div', 'md-fm-head')
    const toggleBtn = h('button', 'md-fm-toggle')
    toggleBtn.type = 'button'
    const chev = svgIcon('chevronDown', 'ic-xs md-fm-chev')
    const titleText = h('span', 'md-fm-title', t('modes.markdown.frontmatter.title', { count: info.entries.length }))
    toggleBtn.append(chev, titleText)

    const formatBadge = h('span', 'md-fm-badge', this.fm.format.toUpperCase())
    const spacer = h('span', 'md-tbl-spacer')

    const rawBtn = h('button', 'md-block-tool-btn')
    rawBtn.type = 'button'
    rawBtn.append(svgIcon('code', 'ic-xs'), h('span', '', t('modes.markdown.frontmatter.editRaw')))
    rawBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.onEditRaw()
    })

    header.append(toggleBtn, formatBadge)
    if (!info.editable && info.readOnlyReason) {
      const ro = h('span', 'md-fm-ro', t('modes.markdown.frontmatter.readOnly'))
      ro.title = t('modes.markdown.frontmatter.readOnlyTip', { reason: info.readOnlyReason })
      header.append(ro)
    }
    header.append(spacer, rawBtn)

    const body = h('div', 'md-fm-body')
    let collapsed = this.collapsed
    body.hidden = collapsed
    card.classList.toggle('is-collapsed', collapsed)
    toggleBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      collapsed = !collapsed
      body.hidden = collapsed
      card.classList.toggle('is-collapsed', collapsed)
      this.onToggleCollapse?.()
    })

    const dataObj: Record<string, unknown> = {}
    for (const e of info.entries) dataObj[e.key] = e.value

    const commitYaml = (): void => {
      if (!info.editable) return
      const nextBody = stringifyYaml(dataObj).trimEnd()
      const full = `${this.fm.fence}\n${nextBody}\n${this.fm.fence}`
      commitSurgicalRange(view, this.fm.from, this.fm.to, full)
    }

    if (info.entries.length === 0) {
      body.append(h('div', 'md-fm-empty', t('modes.markdown.frontmatter.empty')))
    } else {
      for (const { key, value } of info.entries) {
        const row = h('div', 'md-fm-row')
        row.append(h('span', 'md-fm-key', key))
        const valWrap = h('div', 'md-fm-val')

        if (typeof value === 'boolean') {
          const pill = h('button', `md-fm-bool${value ? ' is-true' : ''}`, value ? 'true' : 'false')
          pill.type = 'button'
          pill.disabled = !info.editable
          if (info.editable) {
            pill.addEventListener('click', () => {
              const next = !dataObj[key]
              dataObj[key] = next
              pill.textContent = next ? 'true' : 'false'
              pill.classList.toggle('is-true', next)
              commitYaml()
            })
          }
          valWrap.append(pill)
        } else if (Array.isArray(value)) {
          const chips = h('div', 'md-fm-chips')
          for (const item of value) {
            chips.append(h('span', 'md-fm-chip', String(item)))
          }
          valWrap.append(chips)
        } else if (value instanceof Date || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value))) {
          const str = value instanceof Date ? value.toISOString().slice(0, 10) : value
          if (info.editable) {
            const inp = h('input', 'md-fm-input md-fm-date')
            inp.setAttribute('data-own-keys', '1')
            inp.type = 'text'
            inp.value = str
            inp.addEventListener('change', () => {
              dataObj[key] = inp.value
              commitYaml()
            })
            valWrap.append(inp)
          } else {
            valWrap.append(h('span', 'md-fm-date-chip', str))
          }
        } else if (value === null || value === undefined) {
          valWrap.append(h('span', 'md-fm-null', 'null'))
        } else if (typeof value === 'object') {
          valWrap.append(h('code', 'md-fm-json', JSON.stringify(value)))
        } else {
          if (info.editable) {
            const inp = h('input', 'md-fm-input')
            inp.setAttribute('data-own-keys', '1')
            inp.type = 'text'
            inp.value = String(value)
            inp.addEventListener('change', () => {
              const raw = inp.value
              if (typeof value === 'number' && /^-?\d+(\.\d+)?$/.test(raw.trim())) {
                dataObj[key] = Number(raw.trim())
              } else {
                dataObj[key] = raw
              }
              commitYaml()
            })
            valWrap.append(inp)
          } else {
            valWrap.append(h('span', 'md-fm-text', String(value)))
          }
        }

        row.append(valWrap)
        body.append(row)
      }
    }

    card.append(header, body)
    return card
  }

  ignoreEvent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Rich Fenced Code Block Header (Language Picker + Copy + Collapse)
// ---------------------------------------------------------------------------

const COMMON_LANGUAGES = [
  'plain text',
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'python',
  'rust',
  'go',
  'bash',
  'shell',
  'powershell',
  'json',
  'yaml',
  'toml',
  'markdown',
  'html',
  'css',
  'scss',
  'sql',
  'c',
  'cpp',
  'csharp',
  'java',
  'kotlin',
  'swift',
  'ruby',
  'php',
  'lua',
  'zig',
  'dockerfile',
  'makefile',
  'nginx',
  'graphql',
  'xml',
  'diff',
  'ini',
  'env',
  'regex',
  'mermaid',
  'math'
]

let activeLangPicker: { close: () => void } | null = null

/** Closes any document.body popovers/modals created by rich-block widgets. */
export function closeAllRichBlockOverlays(): void {
  activeMathPopover?.close()
  activeLangPicker?.close()
  activeMermaidModal?.close()
}

/** Flushes any focused frontmatter input inside `root` before reading document text. */
export function flushActiveFrontmatterInputs(root: ParentNode | null): void {
  if (!root) return
  const active = document.activeElement as HTMLElement | null
  if (active && active instanceof HTMLInputElement && active.classList.contains('md-fm-input') && root.contains(active)) {
    active.dispatchEvent(new Event('change'))
  }
}

function openLanguagePicker(anchor: HTMLElement, current: string, onPick: (lang: string) => void): void {
  activeLangPicker?.close()

  const pop = h('div', 'md-lang-picker')
  pop.setAttribute('data-own-keys', '1')
  const search = h('input', 'md-lang-search')
  search.setAttribute('data-own-keys', '1')
  search.type = 'text'
  search.placeholder = t('modes.markdown.code.filterLanguage')
  search.value = ''

  const list = h('div', 'md-lang-list')
  pop.append(search, list)
  document.body.append(pop)

  const rect = anchor.getBoundingClientRect()
  pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 220))}px`
  const below = window.innerHeight - rect.bottom
  pop.style.top = `${below > 240 ? rect.bottom + 4 : Math.max(8, rect.top - 244)}px`

  const plainLabel = t('modes.markdown.code.plainText')
  let filtered: string[] = [...COMMON_LANGUAGES]
  let selectedIdx = Math.max(0, filtered.indexOf(current.toLowerCase() || 'plain text'))

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    document.removeEventListener('mousedown', onOutside, true)
    pop.remove()
    if (activeLangPicker?.close === close) activeLangPicker = null
  }
  const onOutside = (e: MouseEvent): void => {
    if (!pop.contains(e.target as Node) && !anchor.contains(e.target as Node)) close()
  }
  const choose = (lang: string): void => {
    close()
    onPick(lang === 'plain text' ? '' : lang)
  }

  const render = (): void => {
    const q = search.value.trim().toLowerCase()
    filtered = q
      ? COMMON_LANGUAGES.filter(
          (l) => l.includes(q) || (l === 'plain text' && plainLabel.toLowerCase().includes(q))
        )
      : [...COMMON_LANGUAGES]
    if (q && !filtered.includes(q) && q !== plainLabel.toLowerCase()) filtered.push(q)
    if (selectedIdx >= filtered.length) selectedIdx = 0
    list.textContent = ''
    filtered.forEach((lang, idx) => {
      const display = lang === 'plain text' ? plainLabel : lang
      const btn = h('button', `md-lang-opt${idx === selectedIdx ? ' is-selected' : ''}`, display)
      btn.type = 'button'
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        choose(lang)
      })
      list.append(btn)
    })
  }

  search.addEventListener('input', () => {
    selectedIdx = 0
    render()
  })
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      selectedIdx = (selectedIdx + 1) % Math.max(1, filtered.length)
      render()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      selectedIdx = (selectedIdx - 1 + Math.max(1, filtered.length)) % Math.max(1, filtered.length)
      render()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (filtered[selectedIdx] !== undefined) choose(filtered[selectedIdx])
    }
  })

  document.addEventListener('mousedown', onOutside, true)
  activeLangPicker = { close }
  render()
  search.focus()
}

export class CodeBlockHeaderWidget extends WidgetType {
  constructor(
    readonly lang: string,
    readonly code: string,
    readonly lineCount: number,
    readonly collapsed: boolean,
    readonly startLine: number,
    readonly infoFrom: number,
    readonly infoTo: number,
    readonly onToggleCollapse: (startLine: number) => void,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: CodeBlockHeaderWidget): boolean {
    return (
      other.lang === this.lang &&
      other.code === this.code &&
      other.lineCount === this.lineCount &&
      other.collapsed === this.collapsed &&
      other.startLine === this.startLine &&
      other.infoFrom === this.infoFrom &&
      other.infoTo === this.infoTo &&
      other.locale === this.locale
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const bar = h('div', 'md-code-header')
    bar.setAttribute('contenteditable', 'false')

    const langBtn = h('button', 'md-code-lang-btn')
    langBtn.type = 'button'
    langBtn.title = t('modes.markdown.code.changeLanguageTip')
    langBtn.append(h('span', '', this.lang || t('modes.markdown.code.plainText')), svgIcon('chevronDown', 'ic-xs'))
    langBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openLanguagePicker(langBtn, this.lang, (nextLang) => {
        if (!view.dom.isConnected) return
        const docLen = view.state.doc.length
        const from = Math.max(0, Math.min(this.infoFrom, docLen))
        const to = Math.max(from, Math.min(this.infoTo, docLen))
        view.dispatch({
          changes: { from, to, insert: nextLang }
        })
      })
    })

    const spacer = h('span', 'md-tbl-spacer')
    bar.append(langBtn, spacer)

    if (this.lineCount > 25) {
      const colBtn = h('button', 'md-block-tool-btn')
      colBtn.type = 'button'
      colBtn.append(
        svgIcon(this.collapsed ? 'chevronRight' : 'chevronDown', 'ic-xs'),
        h(
          'span',
          '',
          this.collapsed
            ? t('modes.markdown.code.expandLines', { count: this.lineCount })
            : t('modes.markdown.code.collapseLines', { count: this.lineCount })
        )
      )
      colBtn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.onToggleCollapse(this.startLine)
      })
      bar.append(colBtn)
    }

    const copyBtn = h('button', 'md-block-tool-btn')
    copyBtn.type = 'button'
    copyBtn.title = t('modes.markdown.code.copyCodeTip')
    copyBtn.append(svgIcon('copy', 'ic-xs'), h('span', '', t('common.copy')))
    copyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      api.clipboard.write(this.code)
      flashButtonCopied(copyBtn)
    })

    bar.append(copyBtn)
    return bar
  }

  ignoreEvent(): boolean {
    return true
  }
}

export class CollapsedCodePlaceholderWidget extends WidgetType {
  constructor(
    readonly hiddenLines: number,
    readonly startLine: number,
    readonly onExpand: (startLine: number) => void,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: CollapsedCodePlaceholderWidget): boolean {
    return (
      other.hiddenLines === this.hiddenLines &&
      other.startLine === this.startLine &&
      other.locale === this.locale
    )
  }

  toDOM(): HTMLElement {
    const btn = h(
      'button',
      'md-code-collapsed-pill',
      t('modes.markdown.code.showHiddenLines', { count: this.hiddenLines })
    )
    btn.type = 'button'
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.onExpand(this.startLine)
    })
    return btn
  }

  ignoreEvent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Rich Image Widget (Relative Path Resolution + Hover Resize/Copy/Reveal/Delete)
// ---------------------------------------------------------------------------

export function resolveLocalImagePath(src: string, docPath: string): string | null {
  const cleanSrc = src.trim().replace(/^<|>$/g, '')
  if (!cleanSrc || /^(https?:|data:|blob:|byndery-file:)/i.test(cleanSrc)) return null
  let decoded = cleanSrc
  try {
    decoded = decodeURI(cleanSrc)
  } catch {
    decoded = cleanSrc
  }
  if (isWindowsPath(decoded) || decoded.startsWith('/')) return normalize(decoded)
  if (!docPath || docPath.startsWith('untitled:')) return null
  return join(dirname(docPath), decoded)
}

export function resolveImageUrl(src: string, docPath: string): string {
  const cleanSrc = src.trim().replace(/^<|>$/g, '')
  if (/^(https?:|data:|blob:|byndery-file:)/i.test(cleanSrc)) return cleanSrc
  const local = resolveLocalImagePath(cleanSrc, docPath)
  return local ? api.fileUrl(local) : cleanSrc
}

function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export class MarkdownImageWidget extends WidgetType {
  constructor(
    readonly rawSrc: string,
    readonly alt: string,
    readonly width: string | null,
    readonly docPath: string,
    readonly from: number,
    readonly to: number,
    readonly isHtmlTag: boolean,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: MarkdownImageWidget): boolean {
    return (
      other.rawSrc === this.rawSrc &&
      other.alt === this.alt &&
      other.width === this.width &&
      other.docPath === this.docPath &&
      other.from === this.from &&
      other.to === this.to &&
      other.isHtmlTag === this.isHtmlTag &&
      other.locale === this.locale
    )
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = h('span', 'md-image-wrap')
    wrap.setAttribute('contenteditable', 'false')

    const resolvedUrl = resolveImageUrl(this.rawSrc, this.docPath)
    const localAbs = resolveLocalImagePath(this.rawSrc, this.docPath)

    const img = h('img', 'md-image-el')
    img.src = resolvedUrl
    img.alt = this.alt
    img.loading = 'lazy'
    if (this.width) img.style.width = this.width
    img.onerror = () => {
      wrap.classList.add('is-broken')
      img.hidden = true
      broken.hidden = false
    }

    const broken = h('span', 'md-image-broken')
    broken.hidden = true
    broken.append(svgIcon('image', 'ic-xs'), h('span', '', t('modes.markdown.image.notFound', { src: this.rawSrc })))

    const toolbar = h('span', 'md-image-toolbar')
    for (const pct of ['25%', '50%', '75%', '100%'] as const) {
      const btn = h('button', `md-img-btn${this.width === pct ? ' is-active' : ''}`, pct)
      btn.type = 'button'
      btn.title = t('modes.markdown.image.resizeTip', { size: pct })
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        // Never clobber alt text! At 100% restore clean Markdown syntax if originally Markdown.
        const replacement =
          pct === '100%' && !this.isHtmlTag
            ? `![${this.alt}](${this.rawSrc})`
            : `<img src="${escapeHtmlAttr(this.rawSrc)}" alt="${escapeHtmlAttr(this.alt)}" width="${pct}">`
        commitSurgicalRange(view, this.from, this.to, replacement)
      })
      toolbar.append(btn)
    }

    toolbar.append(h('span', 'md-img-sep'))

    const copyBtn = h('button', 'md-img-btn')
    copyBtn.type = 'button'
    copyBtn.title = t('modes.markdown.image.copyPathTip')
    copyBtn.append(svgIcon('copy', 'ic-xs'))
    copyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      api.clipboard.write(localAbs ?? this.rawSrc)
      flashButtonCopied(copyBtn)
    })
    toolbar.append(copyBtn)

    if (localAbs) {
      const revBtn = h('button', 'md-img-btn')
      revBtn.type = 'button'
      revBtn.title = t('modes.markdown.image.revealTip')
      revBtn.append(svgIcon('folder', 'ic-xs'))
      revBtn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        api.fs.reveal(localAbs)
      })
      toolbar.append(revBtn)
    }

    const delBtn = h('button', 'md-img-btn md-img-btn-danger')
    delBtn.type = 'button'
    delBtn.title = t('modes.markdown.image.deleteTip')
    delBtn.append(svgIcon('trash', 'ic-xs'))
    delBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      view.dispatch({ changes: { from: this.from, to: this.to, insert: '' } })
    })
    toolbar.append(delBtn)

    wrap.append(img, broken, toolbar)
    if (this.alt) {
      const cap = h('span', 'md-image-caption', this.alt)
      wrap.append(cap)
    }

    // Double-click jumps caret inside source for direct text editing.
    wrap.addEventListener('dblclick', (e) => {
      e.preventDefault()
      view.dispatch({ selection: { anchor: Math.min(this.from + 2, view.state.doc.length) } })
      view.focus()
    })

    return wrap
  }

  ignoreEvent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Safe Interactive <details> Disclosure Widget
// ---------------------------------------------------------------------------

export class DetailsBlockWidget extends WidgetType {
  constructor(
    readonly rawHtml: string,
    readonly startLine: number,
    readonly onEditRaw: (startLine: number) => void,
    readonly onOpenLink?: (href: string) => void,
    readonly locale: string = uiLocale()
  ) {
    super()
  }

  eq(other: DetailsBlockWidget): boolean {
    return other.rawHtml === this.rawHtml && other.startLine === this.startLine && other.locale === this.locale
  }

  toDOM(): HTMLElement {
    const wrap = h('div', 'md-details-widget')
    wrap.setAttribute('contenteditable', 'false')

    const editBtn = h('button', 'md-block-tool-btn md-details-edit')
    editBtn.type = 'button'
    editBtn.append(svgIcon('code', 'ic-xs'), h('span', '', t('modes.markdown.block.source')))
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      this.onEditRaw(this.startLine)
    })

    const content = h('div', 'md-details-inner')
    content.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement | null)?.closest('a') as HTMLAnchorElement | null
      if (!a) return
      e.preventDefault()
      e.stopPropagation()
      const href = a.getAttribute('href')?.trim() ?? ''
      if (href) this.onOpenLink?.(href)
    })

    void loadDomPurify().then((purify) => {
      if (!content.isConnected) return
      content.innerHTML = purify.sanitize(this.rawHtml, {
        ALLOWED_TAGS: [
          'details', 'summary', 'p', 'br', 'strong', 'em', 'code', 'pre', 'ul', 'ol', 'li',
          'a', 'kbd', 'sub', 'sup', 'mark', 'del', 'blockquote', 'span', 'div'
        ],
        ALLOWED_ATTR: ['open', 'href', 'title']
      })
    })

    wrap.append(editBtn, content)
    return wrap
  }

  ignoreEvent(): boolean {
    return true
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function flashButtonCopied(btn: HTMLElement): void {
  const prevHtml = btn.innerHTML
  btn.textContent = ''
  btn.append(svgIcon('check', 'ic-xs'), h('span', '', t('common.copied')))
  btn.classList.add('is-copied')
  setTimeout(() => {
    if (!btn.isConnected) return
    btn.classList.remove('is-copied')
    btn.innerHTML = prevHtml
  }, 1500)
}
