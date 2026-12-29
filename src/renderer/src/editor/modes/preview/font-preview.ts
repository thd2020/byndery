// In-place Font Specimen Preview Mode.
// Inspects TTF / OTF / TTC / OTC / WOFF / WOFF2 metadata via fontdb, registers
// a scoped FontFace dynamically (unloaded cleanly on dispose), and renders
// editable hero specimen, waterfall, coding ligatures, ASCII glyph grid, and face cards.

import type { FontOverview } from '../../../../../shared/api'
import { basename } from '../../../../../shared/paths'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import type {
  EditorDocument,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes'
import { parseOpenTypeMetadata, type OpenTypeMetrics } from './format-parsers'

export { parseOpenTypeMetadata, type OpenTypeMetrics }

const WATERFALL_SIZES = [12, 14, 16, 20, 28, 36, 48, 64]
const LIGATURE_SAMPLE = '=> !== === <= >= :: -> <- |> <| /* */ // 0O 1lI {} [] () <> ~ # @'
const DEFAULT_SAMPLE = 'The quick brown fox jumps over the lazy dog 0123456789'

const GLYPH_BLOCKS: ReadonlyArray<{ id: string; label: string; start: number; end: number }> = [
  { id: 'ascii', label: 'ASCII', start: 0x21, end: 0x7e },
  { id: 'latin1', label: 'Latin-1', start: 0xa1, end: 0xff },
  { id: 'greek', label: 'Greek', start: 0x0391, end: 0x03c9 },
  { id: 'arrows', label: 'Arrows', start: 0x2190, end: 0x21d9 },
  { id: 'math', label: 'Math', start: 0x2200, end: 0x2265 },
  { id: 'box', label: 'Box', start: 0x2500, end: 0x254b }
]

const SAMPLE_PRESETS: { label: string; text: string }[] = [
  { label: 'Pangram', text: DEFAULT_SAMPLE },
  { label: 'Code', text: 'const fn = (a: number, b: number) => a !== b ? a + b : 0;' },
  { label: 'Numbers', text: '0123456789  1,234.56  0xDEADBEEF  99.95%  $42.00' },
  { label: 'CJK', text: '敏捷的棕色狐狸跃过懒狗 · 字体预览 0123456789' }
]

let nextFontInstanceId = 1

interface StashedFontState {
  sampleText: string
  specimenSize: number
  ligatures: boolean
}

function formatBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function mediaUrl(path: string, mtime: number, nonce = 0): string {
  const base = api.fileUrl(path)
  if (!base || base.startsWith('data:') || base.startsWith('blob:')) return base
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}t=${mtime || Date.now()}${nonce ? `&r=${nonce}` : ''}`
}

function weightLabel(w: number): string {
  if (w <= 150) return `${w} (Thin)`
  if (w <= 250) return `${w} (ExtraLight)`
  if (w <= 350) return `${w} (Light)`
  if (w <= 450) return `${w} (Regular)`
  if (w <= 550) return `${w} (Medium)`
  if (w <= 650) return `${w} (SemiBold)`
  if (w <= 750) return `${w} (Bold)`
  if (w <= 850) return `${w} (ExtraBold)`
  return `${w} (Black)`
}

export function createFontPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  const instanceId = nextFontInstanceId++
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let loadSeq = 0
  let reloadNonce = 0

  let sampleText = DEFAULT_SAMPLE
  let specimenSize = 32
  let ligatures = true
  let activeGlyphBlock = 'ascii'
  let overview: FontOverview | null = null
  let otMetrics: OpenTypeMetrics | null = null
  let loadedFace: FontFace | null = null
  let scopedFamily: string | null = null
  let fontLoadWarning: string | null = null

  // Mounted DOM
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let sampleInputEl: HTMLInputElement | null = null
  let sizeSliderEl: HTMLInputElement | null = null
  let sizeLabelEl: HTMLSpanElement | null = null
  let heroEl: HTMLDivElement | null = null
  let ligatureEl: HTMLDivElement | null = null
  let waterfallEls: HTMLDivElement[] = []
  let glyphGridEl: HTMLDivElement | null = null
  let facesWrapEl: HTMLDivElement | null = null
  let warnBannerEl: HTMLDivElement | null = null
  let ligBtnEl: HTMLButtonElement | null = null

  function unloadFontFace(): void {
    if (loadedFace) {
      try {
        document.fonts.delete(loadedFace)
      } catch {
        // Ignore if already removed
      }
      loadedFace = null
    }
    scopedFamily = null
  }

  function applyFontStyles(): void {
    const familyCss = scopedFamily ? `"${scopedFamily}", var(--font-ui)` : 'var(--font-ui)'
    const ligCss = ligatures ? 'contextual common-ligatures' : 'none'

    if (heroEl) {
      heroEl.style.fontFamily = familyCss
      heroEl.style.fontSize = `${specimenSize}px`
      heroEl.style.fontVariantLigatures = ligCss
      heroEl.textContent = sampleText || DEFAULT_SAMPLE
    }
    for (const row of waterfallEls) {
      row.style.fontFamily = familyCss
      row.style.fontVariantLigatures = ligCss
      row.textContent = sampleText || DEFAULT_SAMPLE
    }
    if (ligatureEl) {
      ligatureEl.style.fontFamily = familyCss
      ligatureEl.style.fontVariantLigatures = ligCss
    }
    if (glyphGridEl) {
      glyphGridEl.style.fontFamily = familyCss
    }
    if (sizeLabelEl) {
      sizeLabelEl.textContent = `${specimenSize}px`
    }
    if (ligBtnEl) {
      ligBtnEl.setAttribute('aria-pressed', String(ligatures))
    }
  }

  function renderFaces(): void {
    if (!facesWrapEl) return
    facesWrapEl.replaceChildren()
    if (otMetrics) {
      const mCard = h('div', 'pv-font-card')
      const mHead = h('div', 'pv-font-card-head')
      mHead.append(
        h('span', '', 'OpenType Metrics'),
        h('span', 'pv-badge pv-badge-accent', otMetrics.variableAxes.length > 0 ? 'Variable Font' : otMetrics.sfntKind)
      )
      const kv = h('div', 'pv-kv-list')
      const addM = (k: string, v: string): void => {
        const r = h('div', 'pv-kv-row')
        r.append(h('span', 'pv-kv-key', k), h('span', 'pv-kv-val', v))
        kv.append(r)
      }
      if (otMetrics.unitsPerEm != null) addM('Units / Em', String(otMetrics.unitsPerEm))
      if (otMetrics.numGlyphs != null) addM('Glyph Count', otMetrics.numGlyphs.toLocaleString())
      if (otMetrics.ascender != null) addM('Ascender / Descender', `${otMetrics.ascender} / ${otMetrics.descender ?? 0}`)
      if (otMetrics.lineGap != null) addM('Line Gap', String(otMetrics.lineGap))
      if (otMetrics.variableAxes.length > 0) {
        addM('Variable Axes', otMetrics.variableAxes.map((a) => `${a.tag} (${a.min}–${a.max})`).join(', '))
      }
      mCard.append(mHead, kv)
      facesWrapEl.append(mCard)
    }
    if (!overview || overview.faces.length === 0) {
      if (!otMetrics) {
        facesWrapEl.append(h('div', 'pv-eyedrop-hint', 'No font face metadata available.'))
      }
      return
    }
    for (const face of overview.faces) {
      const card = h('div', 'pv-font-card')
      const head = h('div', 'pv-font-card-head')
      head.append(
        h('span', '', face.family || basename(doc.path)),
        h('span', face.monospaced ? 'pv-badge pv-badge-accent' : 'pv-badge', face.monospaced ? 'Monospace' : 'Proportional')
      )
      const kv = h('div', 'pv-kv-list')
      const add = (k: string, v: string): void => {
        const r = h('div', 'pv-kv-row')
        r.append(h('span', 'pv-kv-key', k), h('span', 'pv-kv-val', v))
        kv.append(r)
      }
      add('PostScript', face.postScriptName || '—')
      add('Weight', weightLabel(face.weight))
      add('Style', face.style || 'Normal')
      if (face.stretch && face.stretch !== 'Normal') add('Stretch', face.stretch)
      if (overview.faces.length > 1) add('Face Index', String(face.index))
      card.append(head, kv)
      facesWrapEl.append(card)
    }
  }

  async function loadFont(): Promise<void> {
    const seq = ++loadSeq
    fontLoadWarning = null
    if (warnBannerEl) warnBannerEl.hidden = true

    const metaPromise = api.fs.inspectFont(doc.path).catch(() => null)
    const rawBytesPromise = api.fs.readBytes(doc.path).catch(() => null)

    // Register scoped FontFace via byndery-file:// URL first, with binary FontFace fallback!
    const fam = `byndery-font-pv-${instanceId}-${seq}`
    const url = mediaUrl(doc.path, doc.mtime, reloadNonce)
    let nextFace: FontFace | null = null
    try {
      const ff = new FontFace(fam, `url("${url}")`)
      const loaded = await ff.load()
      if (seq !== loadSeq || disposed) return
      unloadFontFace()
      document.fonts.add(loaded)
      loadedFace = loaded
      scopedFamily = fam
      nextFace = loaded
    } catch {
      const rawBytes = await rawBytesPromise
      if (seq !== loadSeq || disposed) return
      if (rawBytes && rawBytes.byteLength > 0) {
        try {
          const copy = new Uint8Array(rawBytes.byteLength)
          copy.set(rawBytes)
          const ff = new FontFace(fam, copy.buffer)
          const loaded = await ff.load()
          if (seq !== loadSeq || disposed) return
          unloadFontFace()
          document.fonts.add(loaded)
          loadedFace = loaded
          scopedFamily = fam
          nextFace = loaded
        } catch {
          unloadFontFace()
          fontLoadWarning = 'WebView could not render this font container directly; displaying inspected OpenType metadata below.'
        }
      } else {
        unloadFontFace()
        fontLoadWarning = 'WebView could not render this font container directly; displaying inspected font metadata below.'
      }
    }

    const [ov, rawBytes] = await Promise.all([metaPromise, rawBytesPromise])
    if (seq !== loadSeq || disposed) {
      if (nextFace && nextFace === loadedFace) unloadFontFace()
      return
    }
    overview = ov
    otMetrics = rawBytes ? parseOpenTypeMetadata(rawBytes) : null

    if (warnBannerEl) {
      if (fontLoadWarning) {
        warnBannerEl.hidden = false
        warnBannerEl.replaceChildren(svgIcon('alertCircle', 'pv-ic'), h('span', '', fontLoadWarning))
      } else {
        warnBannerEl.hidden = true
      }
    }

    applyFontStyles()
    renderFaces()
    updateStatus()
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const lig = h('button', 'ed-tb-btn', 'Ligatures')
    lig.type = 'button'
    lig.title = 'Toggle OpenType contextual & common ligatures'
    lig.setAttribute('aria-pressed', String(ligatures))
    lig.addEventListener('click', () => {
      ligatures = !ligatures
      applyFontStyles()
    })
    ligBtnEl = lig

    const refBtn = h('button', 'ed-tb-btn ed-tb-icon')
    refBtn.type = 'button'
    refBtn.title = 'Reload Font'
    refBtn.setAttribute('aria-label', 'Reload Font')
    refBtn.append(svgIcon('refresh', 'ed-tb-ic'))
    refBtn.addEventListener('click', () => {
      reloadNonce++
      void loadFont()
    })

    const extBtn = h('button', 'ed-tb-btn ed-tb-icon')
    extBtn.type = 'button'
    extBtn.title = 'Open Externally'
    extBtn.setAttribute('aria-label', 'Open Externally')
    extBtn.append(svgIcon('external', 'ed-tb-ic'))
    extBtn.addEventListener('click', () => ctx.openExternal(doc.path))

    toolbar.append(lig, refBtn, extBtn)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    const first = overview?.faces[0]
    if (first?.family) {
      items.append(h('span', 'ed-status-item ed-status-lang', first.family))
    }
    items.append(h('span', 'ed-status-item', overview?.format ?? doc.probe?.magicLabel ?? 'Font'))
    if (overview && overview.faces.length > 0) {
      items.append(h('span', 'ed-status-item', `${overview.faces.length} ${overview.faces.length === 1 ? 'face' : 'faces'}`))
    }
    if (first) {
      items.append(h('span', 'ed-status-item', first.monospaced ? 'Monospace' : 'Proportional'))
    }
    items.append(h('span', 'ed-status-item', formatBytes(overview?.size ?? doc.size ?? doc.probe?.size)))
    slots.status.replaceChildren(items)
  }

  const instance: EditorModeInstance = {
    modeId: 'font-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()

      const root = h('div', 'pv-root pv-font-root')
      rootEl = root

      // Controls bar
      const bar = h('div', 'pv-bar')
      const inpWrap = h('div', 'pv-input-wrap')
      inpWrap.style.flex = '1 1 220px'
      const inp = document.createElement('input')
      inp.type = 'text'
      inp.placeholder = 'Type custom specimen text…'
      inp.value = sampleText
      inp.setAttribute('data-own-keys', '1')
      inp.addEventListener('input', () => {
        sampleText = inp.value
        applyFontStyles()
      })
      sampleInputEl = inp
      inpWrap.append(svgIcon('font', 'pv-ic-xs'), inp)

      const presets = h('div', 'pv-seg')
      for (const p of SAMPLE_PRESETS) {
        const b = h('button', 'pv-seg-btn', p.label)
        b.type = 'button'
        b.addEventListener('click', () => {
          sampleText = p.text
          inp.value = p.text
          applyFontStyles()
        })
        presets.append(b)
      }

      const sliderWrap = h('div', 'pv-audio-vol')
      const sizeLbl = h('span', 'pv-badge', `${specimenSize}px`)
      sizeLabelEl = sizeLbl
      const slider = h('input', 'pv-slider')
      slider.type = 'range'
      slider.min = '12'
      slider.max = '72'
      slider.step = '1'
      slider.value = String(specimenSize)
      slider.title = 'Specimen size (12px–72px)'
      slider.setAttribute('data-own-keys', '1')
      slider.addEventListener('input', () => {
        specimenSize = Number(slider.value) || 32
        applyFontStyles()
      })
      sizeSliderEl = slider
      sliderWrap.append(slider, sizeLbl)

      bar.append(inpWrap, presets, sliderWrap)

      // Warning banner
      const warn = h('div', 'pv-error-banner')
      warn.hidden = true
      warnBannerEl = warn

      // Scrollable body
      const scroll = h('div', 'pv-font-scroll')

      // Hero Specimen
      const heroSec = h('div', 'pv-font-section')
      heroSec.append(h('div', 'pv-font-section-label', 'Specimen'))
      const hero = h('div', 'pv-font-hero', sampleText)
      heroEl = hero
      heroSec.append(hero)

      // Waterfall
      const wfSec = h('div', 'pv-font-section')
      wfSec.append(h('div', 'pv-font-section-label', 'Waterfall'))
      const wf = h('div', 'pv-font-waterfall')
      waterfallEls = []
      for (const sz of WATERFALL_SIZES) {
        const row = h('div', 'pv-font-wf-row')
        const lbl = h('span', 'pv-font-wf-size', `${sz}px`)
        const sample = h('div', 'pv-font-wf-sample', sampleText)
        sample.style.fontSize = `${sz}px`
        waterfallEls.push(sample)
        row.append(lbl, sample)
        wf.append(row)
      }
      wfSec.append(wf)

      // Coding Ligatures & Punctuation
      const ligSec = h('div', 'pv-font-section')
      ligSec.append(h('div', 'pv-font-section-label', 'Coding Ligatures & Disambiguation'))
      const ligBox = h('div', 'pv-font-ligatures', LIGATURE_SAMPLE)
      ligatureEl = ligBox
      ligSec.append(ligBox)

      // Face Metadata Cards
      const facesSec = h('div', 'pv-font-section')
      facesSec.append(h('div', 'pv-font-section-label', 'Face Metadata'))
      const facesWrap = h('div', 'pv-font-faces')
      facesWrapEl = facesWrap
      facesSec.append(facesWrap)

      // Character Map Grid with Unicode Block Selector
      const glyphSec = h('div', 'pv-font-section')
      const glyphHead = h('div', 'pv-font-card-head')
      glyphHead.append(h('div', 'pv-font-section-label', 'Glyph Character Map (Click to Copy)'))
      const blockSeg = h('div', 'pv-seg')
      const grid = h('div', 'pv-glyph-grid')

      const renderGlyphBlock = (): void => {
        grid.replaceChildren()
        const blk = GLYPH_BLOCKS.find((b) => b.id === activeGlyphBlock) ?? GLYPH_BLOCKS[0]
        for (let code = blk.start; code <= blk.end; code++) {
          const ch = String.fromCodePoint(code)
          const hex = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
          const tile = h('button', 'pv-glyph-tile')
          tile.type = 'button'
          tile.title = `${ch} (${hex}) — click to copy`
          tile.append(h('span', 'pv-glyph-char', ch), h('span', 'pv-glyph-code', hex))
          tile.addEventListener('click', () => {
            api.clipboard.write(ch)
            ctx.notify(`Copied "${ch}" (${hex})`, 'info')
          })
          grid.append(tile)
        }
      }

      for (const blk of GLYPH_BLOCKS) {
        const btn = h('button', 'pv-seg-btn', blk.label)
        btn.type = 'button'
        btn.setAttribute('aria-pressed', String(blk.id === activeGlyphBlock))
        btn.addEventListener('click', () => {
          activeGlyphBlock = blk.id
          for (const child of blockSeg.children) {
            child.setAttribute('aria-pressed', String(child === btn))
          }
          renderGlyphBlock()
        })
        blockSeg.append(btn)
      }
      glyphHead.append(blockSeg)
      renderGlyphBlock()
      glyphGridEl = grid
      glyphSec.append(glyphHead, grid)

      scroll.append(heroSec, wfSec, ligSec, facesSec, glyphSec)
      root.append(bar, warn, scroll)
      host.replaceChildren(root)

      renderToolbar(nextSlots.toolbar)
      applyFontStyles()
      updateStatus()
      void loadFont()
    },

    unmount(): void {
      loadSeq++
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      sampleInputEl = null
      sizeSliderEl = null
      sizeLabelEl = null
      heroEl = null
      ligatureEl = null
      waterfallEls = []
      glyphGridEl = null
      facesWrapEl = null
      warnBannerEl = null
      ligBtnEl = null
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
        sampleText,
        specimenSize,
        ligatures
      } satisfies StashedFontState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedFontState>
      if (typeof s.sampleText === 'string') sampleText = s.sampleText
      if (typeof s.specimenSize === 'number') specimenSize = Math.max(12, Math.min(72, s.specimenSize))
      if (typeof s.ligatures === 'boolean') ligatures = s.ligatures
      if (sampleInputEl) sampleInputEl.value = sampleText
      if (sizeSliderEl) sizeSliderEl.value = String(specimenSize)
      applyFontStyles()
    },

    getText(): string {
      return ''
    },

    applyExternalChange(): void {},

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      reloadNonce++
      void loadFont()
    },

    markSaved(): void {},

    focus(): void {
      sampleInputEl?.focus()
    },

    goto(): void {},

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      return [
        {
          id: 'font.toggleLigatures',
          label: 'Font: Toggle Ligatures',
          category: 'Preview',
          run: () => {
            ligatures = !ligatures
            applyFontStyles()
          }
        },
        {
          id: 'font.resetSample',
          label: 'Font: Reset Sample Text',
          category: 'Preview',
          run: () => {
            sampleText = DEFAULT_SAMPLE
            if (sampleInputEl) sampleInputEl.value = sampleText
            applyFontStyles()
          }
        },
        { id: 'font.openExternal', label: 'Font: Open Externally', category: 'Preview', run: () => ctx.openExternal(doc.path) }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      unloadFontFace()
      overview = null
    }
  }

  return instance
}
