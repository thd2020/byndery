// In-place Font Specimen Preview Mode.
// Inspects TTF / OTF / TTC / OTC / WOFF / WOFF2 metadata via fontdb, registers
// a scoped FontFace dynamically (unloaded cleanly on dispose), and renders
// editable hero specimen, waterfall, coding ligatures, ASCII glyph grid, and face cards.

import type { FontOverview } from '../../../../../shared/api'
import { formatBytes, formatNumber, t } from '../../../../../shared/i18n/index.ts'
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

const GLYPH_BLOCKS = [
  { id: 'ascii', labelKey: 'modes.preview.font.blockAscii', start: 0x21, end: 0x7e },
  { id: 'latin1', labelKey: 'modes.preview.font.blockLatin1', start: 0xa1, end: 0xff },
  { id: 'greek', labelKey: 'modes.preview.font.blockGreek', start: 0x0391, end: 0x03c9 },
  { id: 'arrows', labelKey: 'modes.preview.font.blockArrows', start: 0x2190, end: 0x21d9 },
  { id: 'math', labelKey: 'modes.preview.font.blockMath', start: 0x2200, end: 0x2265 },
  { id: 'box', labelKey: 'modes.preview.font.blockBox', start: 0x2500, end: 0x254b }
] as const

const SAMPLE_PRESETS = [
  { labelKey: 'modes.preview.font.presetPangram', text: DEFAULT_SAMPLE },
  { labelKey: 'modes.preview.font.presetCode', text: 'const fn = (a: number, b: number) => a !== b ? a + b : 0;' },
  { labelKey: 'modes.preview.font.presetNumbers', text: '0123456789  1,234.56  0xDEADBEEF  99.95%  $42.00' },
  { labelKey: 'modes.preview.font.presetCjk', text: '敏捷的棕色狐狸跃过懒狗 · 字体预览 0123456789' }
] as const

type GlyphBlockLabelKey = (typeof GLYPH_BLOCKS)[number]['labelKey']
type SamplePresetLabelKey = (typeof SAMPLE_PRESETS)[number]['labelKey']

let nextFontInstanceId = 1

interface StashedFontState {
  sampleText: string
  specimenSize: number
  ligatures: boolean
}

function fmtBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  return formatBytes(bytes)
}

function mediaUrl(path: string, mtime: number, nonce = 0): string {
  const base = api.fileUrl(path)
  if (!base || base.startsWith('data:') || base.startsWith('blob:')) return base
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}t=${mtime || Date.now()}${nonce ? `&r=${nonce}` : ''}`
}

function weightLabel(w: number): string {
  const weight = String(w)
  if (w <= 150) return t('modes.preview.font.weightThin', { weight })
  if (w <= 250) return t('modes.preview.font.weightExtraLight', { weight })
  if (w <= 350) return t('modes.preview.font.weightLight', { weight })
  if (w <= 450) return t('modes.preview.font.weightRegular', { weight })
  if (w <= 550) return t('modes.preview.font.weightMedium', { weight })
  if (w <= 650) return t('modes.preview.font.weightSemiBold', { weight })
  if (w <= 750) return t('modes.preview.font.weightBold', { weight })
  if (w <= 850) return t('modes.preview.font.weightExtraBold', { weight })
  return t('modes.preview.font.weightBlack', { weight })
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
  let fontLoadWarningKind: 'opentype' | 'generic' | null = null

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
  let presetBtns: Array<{ el: HTMLButtonElement; labelKey: SamplePresetLabelKey }> = []
  let glyphBlockBtns: Array<{ el: HTMLButtonElement; labelKey: GlyphBlockLabelKey }> = []
  let sectionTitleEls: {
    specimen: HTMLDivElement | null
    waterfall: HTMLDivElement | null
    ligatures: HTMLDivElement | null
    faceMetadata: HTMLDivElement | null
    glyphMap: HTMLDivElement | null
  } = { specimen: null, waterfall: null, ligatures: null, faceMetadata: null, glyphMap: null }
  let renderGlyphBlockFn: (() => void) | null = null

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
        h('span', '', t('modes.preview.font.openTypeMetrics')),
        h(
          'span',
          'pv-badge pv-badge-accent',
          otMetrics.variableAxes.length > 0 ? t('modes.preview.font.variableFont') : otMetrics.sfntKind
        )
      )
      const kv = h('div', 'pv-kv-list')
      const addM = (k: string, v: string): void => {
        const r = h('div', 'pv-kv-row')
        r.append(h('span', 'pv-kv-key', k), h('span', 'pv-kv-val', v))
        kv.append(r)
      }
      if (otMetrics.unitsPerEm != null) addM(t('modes.preview.font.unitsPerEm'), String(otMetrics.unitsPerEm))
      if (otMetrics.numGlyphs != null) addM(t('modes.preview.font.glyphCount'), formatNumber(otMetrics.numGlyphs))
      if (otMetrics.ascender != null) {
        addM(t('modes.preview.font.ascenderDescender'), `${otMetrics.ascender} / ${otMetrics.descender ?? 0}`)
      }
      if (otMetrics.lineGap != null) addM(t('modes.preview.font.lineGap'), String(otMetrics.lineGap))
      if (otMetrics.variableAxes.length > 0) {
        addM(
          t('modes.preview.font.variableAxes'),
          otMetrics.variableAxes.map((a) => `${a.tag} (${a.min}–${a.max})`).join(', ')
        )
      }
      mCard.append(mHead, kv)
      facesWrapEl.append(mCard)
    }
    if (!overview || overview.faces.length === 0) {
      if (!otMetrics) {
        facesWrapEl.append(h('div', 'pv-eyedrop-hint', t('modes.preview.font.noMetadata')))
      }
      return
    }
    for (const face of overview.faces) {
      const card = h('div', 'pv-font-card')
      const head = h('div', 'pv-font-card-head')
      head.append(
        h('span', '', face.family || basename(doc.path)),
        h(
          'span',
          face.monospaced ? 'pv-badge pv-badge-accent' : 'pv-badge',
          face.monospaced ? t('modes.preview.font.monospace') : t('modes.preview.font.proportional')
        )
      )
      const kv = h('div', 'pv-kv-list')
      const add = (k: string, v: string): void => {
        const r = h('div', 'pv-kv-row')
        r.append(h('span', 'pv-kv-key', k), h('span', 'pv-kv-val', v))
        kv.append(r)
      }
      add(t('modes.preview.font.postScript'), face.postScriptName || '—')
      add(t('modes.preview.font.weight'), weightLabel(face.weight))
      add(t('modes.preview.font.style'), face.style || t('modes.preview.font.styleNormal'))
      if (face.stretch && face.stretch !== 'Normal') add(t('modes.preview.font.stretch'), face.stretch)
      if (overview.faces.length > 1) add(t('modes.preview.font.faceIndex'), String(face.index))
      card.append(head, kv)
      facesWrapEl.append(card)
    }
  }

  function renderWarnBanner(): void {
    if (!warnBannerEl) return
    if (fontLoadWarningKind) {
      warnBannerEl.hidden = false
      const msg =
        fontLoadWarningKind === 'opentype'
          ? t('modes.preview.font.warnOpenTypeFallback')
          : t('modes.preview.font.warnMetadataFallback')
      warnBannerEl.replaceChildren(svgIcon('alertCircle', 'pv-ic'), h('span', '', msg))
    } else {
      warnBannerEl.hidden = true
    }
  }

  async function loadFont(): Promise<void> {
    const seq = ++loadSeq
    fontLoadWarningKind = null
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
          fontLoadWarningKind = 'opentype'
        }
      } else {
        unloadFontFace()
        fontLoadWarningKind = 'generic'
      }
    }

    const [ov, rawBytes] = await Promise.all([metaPromise, rawBytesPromise])
    if (seq !== loadSeq || disposed) {
      if (nextFace && nextFace === loadedFace) unloadFontFace()
      return
    }
    overview = ov
    otMetrics = rawBytes ? parseOpenTypeMetadata(rawBytes) : null

    renderWarnBanner()
    applyFontStyles()
    renderFaces()
    updateStatus()
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const lig = h('button', 'ed-tb-btn', t('modes.preview.font.ligatures'))
    lig.type = 'button'
    lig.title = t('modes.preview.font.ligaturesTooltip')
    lig.setAttribute('aria-pressed', String(ligatures))
    lig.addEventListener('click', () => {
      ligatures = !ligatures
      applyFontStyles()
    })
    ligBtnEl = lig

    const refBtn = h('button', 'ed-tb-btn ed-tb-icon')
    refBtn.type = 'button'
    refBtn.title = t('modes.preview.font.reloadFont')
    refBtn.setAttribute('aria-label', t('modes.preview.font.reloadFont'))
    refBtn.append(svgIcon('refresh', 'ed-tb-ic'))
    refBtn.addEventListener('click', () => {
      reloadNonce++
      void loadFont()
    })

    const extBtn = h('button', 'ed-tb-btn ed-tb-icon')
    extBtn.type = 'button'
    extBtn.title = t('modes.preview.font.openExternally')
    extBtn.setAttribute('aria-label', t('modes.preview.font.openExternally'))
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
    items.append(h('span', 'ed-status-item', overview?.format ?? doc.probe?.magicLabel ?? t('modes.preview.font.fallbackLabel')))
    if (overview && overview.faces.length > 0) {
      items.append(h('span', 'ed-status-item', t('modes.preview.font.facesCount', { count: overview.faces.length })))
    }
    if (first) {
      items.append(
        h(
          'span',
          'ed-status-item',
          first.monospaced ? t('modes.preview.font.monospace') : t('modes.preview.font.proportional')
        )
      )
    }
    items.append(h('span', 'ed-status-item', fmtBytes(overview?.size ?? doc.size ?? doc.probe?.size)))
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
      inp.placeholder = t('modes.preview.font.samplePlaceholder')
      inp.value = sampleText
      inp.setAttribute('data-own-keys', '1')
      inp.addEventListener('input', () => {
        sampleText = inp.value
        applyFontStyles()
      })
      sampleInputEl = inp
      inpWrap.append(svgIcon('font', 'pv-ic-xs'), inp)

      const presets = h('div', 'pv-seg')
      presetBtns = []
      for (const p of SAMPLE_PRESETS) {
        const b = h('button', 'pv-seg-btn', t(p.labelKey))
        b.type = 'button'
        b.addEventListener('click', () => {
          sampleText = p.text
          inp.value = p.text
          applyFontStyles()
        })
        presetBtns.push({ el: b, labelKey: p.labelKey })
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
      slider.title = t('modes.preview.font.specimenSizeTooltip')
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
      const heroTitle = h('div', 'pv-font-section-label', t('modes.preview.font.sectionSpecimen'))
      heroSec.append(heroTitle)
      const hero = h('div', 'pv-font-hero', sampleText)
      heroEl = hero
      heroSec.append(hero)

      // Waterfall
      const wfSec = h('div', 'pv-font-section')
      const wfTitle = h('div', 'pv-font-section-label', t('modes.preview.font.sectionWaterfall'))
      wfSec.append(wfTitle)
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
      const ligTitle = h('div', 'pv-font-section-label', t('modes.preview.font.sectionLigatures'))
      ligSec.append(ligTitle)
      const ligBox = h('div', 'pv-font-ligatures', LIGATURE_SAMPLE)
      ligatureEl = ligBox
      ligSec.append(ligBox)

      // Face Metadata Cards
      const facesSec = h('div', 'pv-font-section')
      const facesTitle = h('div', 'pv-font-section-label', t('modes.preview.font.sectionFaceMetadata'))
      facesSec.append(facesTitle)
      const facesWrap = h('div', 'pv-font-faces')
      facesWrapEl = facesWrap
      facesSec.append(facesWrap)

      // Character Map Grid with Unicode Block Selector
      const glyphSec = h('div', 'pv-font-section')
      const glyphHead = h('div', 'pv-font-card-head')
      const glyphTitle = h('div', 'pv-font-section-label', t('modes.preview.font.sectionGlyphMap'))
      glyphHead.append(glyphTitle)
      sectionTitleEls = {
        specimen: heroTitle,
        waterfall: wfTitle,
        ligatures: ligTitle,
        faceMetadata: facesTitle,
        glyphMap: glyphTitle
      }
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
          tile.title = t('modes.preview.font.glyphTileTooltip', { char: ch, code: hex })
          tile.append(h('span', 'pv-glyph-char', ch), h('span', 'pv-glyph-code', hex))
          tile.addEventListener('click', () => {
            api.clipboard.write(ch)
            ctx.notify(t('modes.preview.font.copiedGlyph', { char: ch, code: hex }), 'info')
          })
          grid.append(tile)
        }
      }
      renderGlyphBlockFn = renderGlyphBlock

      glyphBlockBtns = []
      for (const blk of GLYPH_BLOCKS) {
        const btn = h('button', 'pv-seg-btn', t(blk.labelKey))
        btn.type = 'button'
        btn.setAttribute('aria-pressed', String(blk.id === activeGlyphBlock))
        btn.addEventListener('click', () => {
          activeGlyphBlock = blk.id
          for (const child of blockSeg.children) {
            child.setAttribute('aria-pressed', String(child === btn))
          }
          renderGlyphBlock()
        })
        glyphBlockBtns.push({ el: btn, labelKey: blk.labelKey })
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
      presetBtns = []
      glyphBlockBtns = []
      sectionTitleEls = { specimen: null, waterfall: null, ligatures: null, faceMetadata: null, glyphMap: null }
      renderGlyphBlockFn = null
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
      const category = t('modes.preview.font.category')
      return [
        {
          id: 'font.toggleLigatures',
          label: t('modes.preview.font.cmdToggleLigatures'),
          category,
          run: () => {
            ligatures = !ligatures
            applyFontStyles()
          }
        },
        {
          id: 'font.resetSample',
          label: t('modes.preview.font.cmdResetSample'),
          category,
          run: () => {
            sampleText = DEFAULT_SAMPLE
            if (sampleInputEl) sampleInputEl.value = sampleText
            applyFontStyles()
          }
        },
        { id: 'font.openExternal', label: t('modes.preview.font.cmdOpenExternal'), category, run: () => ctx.openExternal(doc.path) }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    refreshLocale(): void {
      if (!slots) return
      if (sampleInputEl) sampleInputEl.placeholder = t('modes.preview.font.samplePlaceholder')
      for (const p of presetBtns) p.el.textContent = t(p.labelKey)
      if (sizeSliderEl) sizeSliderEl.title = t('modes.preview.font.specimenSizeTooltip')
      if (sectionTitleEls.specimen) sectionTitleEls.specimen.textContent = t('modes.preview.font.sectionSpecimen')
      if (sectionTitleEls.waterfall) sectionTitleEls.waterfall.textContent = t('modes.preview.font.sectionWaterfall')
      if (sectionTitleEls.ligatures) sectionTitleEls.ligatures.textContent = t('modes.preview.font.sectionLigatures')
      if (sectionTitleEls.faceMetadata) sectionTitleEls.faceMetadata.textContent = t('modes.preview.font.sectionFaceMetadata')
      if (sectionTitleEls.glyphMap) sectionTitleEls.glyphMap.textContent = t('modes.preview.font.sectionGlyphMap')
      for (const b of glyphBlockBtns) b.el.textContent = t(b.labelKey)
      renderGlyphBlockFn?.()
      renderWarnBanner()
      renderToolbar(slots.toolbar)
      renderFaces()
      updateStatus()
      ctx.onCommandsChange()
    },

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
