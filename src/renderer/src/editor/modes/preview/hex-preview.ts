// Universal Hex & Binary Inspector Mode.
// Paged 4096-byte (256 x 16) hex/ASCII grid with byte classification colors,
// clickable byte & 8-byte span selection, Jump-to-Offset, LE/BE Data Inspector
// rail (Int8..Float64, Binary, UTF-8), binary Structure/Sections inspector,
// SHA-256 digest, and filterable Strings tab.

import type { BinaryStructure, HexSlice } from '../../../../../shared/api'
import { formatBytes, formatNumber, t } from '../../../../../shared/i18n/index.ts'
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

const PAGE_SIZE = 4096
const BYTES_PER_ROW = 16
const MAX_VISIBLE_STRINGS = 1000

type HexTab = 'hex' | 'structure' | 'strings' | 'text'

interface StashedHexState {
  activeTab: HexTab
  offset: number
  selectedRel: number
  railOpen: boolean
  stringsFilter: string
}

const CTRL_NAMES: Record<number, string> = {
  0x00: 'NUL',
  0x07: 'BEL',
  0x08: 'BS',
  0x09: 'TAB',
  0x0a: 'LF',
  0x0b: 'VT',
  0x0c: 'FF',
  0x0d: 'CR',
  0x1b: 'ESC',
  0x7f: 'DEL'
}

function fmtBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  return formatBytes(bytes)
}

function hex8(n: number): string {
  return (n & 0xff).toString(16).toUpperCase().padStart(2, '0')
}

function hexOff(n: number): string {
  return Math.max(0, Math.floor(n)).toString(16).toUpperCase().padStart(8, '0')
}

function parseOffsetInput(raw: string): number | null {
  const s = raw.trim()
  if (!s) return null
  const val = /^0x[0-9a-f]+$/i.test(s) ? Number.parseInt(s.slice(2), 16) : /^\d+$/.test(s) ? Number.parseInt(s, 10) : NaN
  return Number.isFinite(val) && val >= 0 ? val : null
}

function byteClass(b: number): string {
  if (b === 0) return 'pv-hex-null'
  if (b === 0x09 || b === 0x0a || b === 0x0d) return 'pv-hex-ws'
  if (b >= 0x20 && b <= 0x7e) return 'pv-hex-ascii'
  if (b >= 0x80) return 'pv-hex-high'
  return 'pv-hex-ctrl'
}

function decodeUtf8At(bytes: number[], idx: number): string {
  if (idx < 0 || idx >= bytes.length) return '—'
  const b0 = bytes[idx]
  if (b0 < 0x80) {
    if (b0 >= 0x20 && b0 <= 0x7e) return `'${String.fromCharCode(b0)}' (U+${hex8(b0)})`
    const name = CTRL_NAMES[b0]
    return name ? `${name} (0x${hex8(b0)})` : `CTRL (0x${hex8(b0)})`
  }
  const slice = new Uint8Array(bytes.slice(idx, Math.min(bytes.length, idx + 4)))
  let expectedLen = 0
  if ((b0 & 0xe0) === 0xc0) expectedLen = 2
  else if ((b0 & 0xf0) === 0xe0) expectedLen = 3
  else if ((b0 & 0xf8) === 0xf0) expectedLen = 4
  if (expectedLen === 0 || slice.length < expectedLen) return t('modes.preview.hex.invalidByte', { hex: hex8(b0) })
  try {
    const dec = new TextDecoder('utf-8', { fatal: true })
    const ch = dec.decode(slice.subarray(0, expectedLen))
    const cp = ch.codePointAt(0)
    if (cp == null) return t('modes.preview.hex.invalid')
    return `'${ch}' (U+${cp.toString(16).toUpperCase().padStart(4, '0')})`
  } catch {
    return t('modes.preview.hex.invalidByte', { hex: hex8(b0) })
  }
}

function formatFloat(v: number): string {
  if (Number.isNaN(v)) return 'NaN'
  if (!Number.isFinite(v)) return v > 0 ? '+Infinity' : '-Infinity'
  if (v === 0) return Object.is(v, -0) ? '-0' : '0'
  const abs = Math.abs(v)
  if (abs >= 1e7 || abs < 1e-4) return v.toExponential(4)
  return Number(v.toPrecision(7)).toString()
}

export function createHexPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let loadSeq = 0

  let activeTab: HexTab = 'hex'
  let textEncoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252' = 'utf-8'
  let offset = 0
  let selectedRel = 0
  let railOpen = true
  let stringsFilter = ''

  let slice: HexSlice | null = null
  let cachedSha256: string | null = null
  let cachedMagic: string | null = doc.probe?.magicLabel || null
  let cachedStructure: BinaryStructure | null = null
  let cachedStrings: string[] = []
  let hasLoadedMeta = false
  let loading = false
  let loadError: string | null = null

  function magicLabel(): string {
    return cachedMagic || t('modes.preview.hex.fallbackLabel')
  }

  // Mounted DOM
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let bodyHostEl: HTMLDivElement | null = null
  let hexScrollEl: HTMLDivElement | null = null
  let jumpInputEl: HTMLInputElement | null = null
  let stringsInputEl: HTMLInputElement | null = null
  let railBtnEl: HTMLButtonElement | null = null
  let tabBtns = new Map<HexTab, HTMLButtonElement>()
  let hexCells: HTMLSpanElement[] = []
  let asciiCells: HTMLSpanElement[] = []
  let cleanups: (() => void)[] = []

  function totalSize(): number {
    return slice?.totalSize ?? doc.size ?? doc.probe?.size ?? 0
  }

  function totalPages(): number {
    return Math.max(1, Math.ceil(totalSize() / PAGE_SIZE))
  }

  function currentPage(): number {
    return Math.floor(offset / PAGE_SIZE)
  }

  async function loadPage(nextOffset: number, includeMeta = false, selectByteRel?: number): Promise<void> {
    const aligned = Math.max(0, Math.floor(nextOffset / PAGE_SIZE) * PAGE_SIZE)
    const seq = ++loadSeq
    loading = true
    loadError = null
    if (!slice) renderActiveTab()

    try {
      const needMeta = includeMeta || !hasLoadedMeta
      const res = await api.fs.readHex(doc.path, aligned, PAGE_SIZE, needMeta)
      if (seq !== loadSeq || disposed) return
      slice = res
      offset = res.offset
      loading = false

      if (res.magicLabel) cachedMagic = res.magicLabel
      if (needMeta) {
        hasLoadedMeta = true
        cachedSha256 = res.sha256 ?? null
        cachedStructure = res.structure ?? null
        cachedStrings = res.strings ?? []
      }

      const maxRel = Math.max(0, res.bytes.length - 1)
      selectedRel = selectByteRel != null ? Math.max(0, Math.min(maxRel, selectByteRel)) : Math.min(selectedRel, maxRel)

      updateTabButtons()
      renderActiveTab()
      renderRail()
      updateStatus()
      if (selectByteRel != null) scrollSelectedIntoView()
    } catch (err) {
      if (seq !== loadSeq || disposed) return
      loading = false
      loadError = String(err)
      renderActiveTab()
      renderRail()
      updateStatus()
    }
  }

  function jumpToAbsoluteOffset(absOffset: number): void {
    const maxOff = Math.max(0, totalSize() - 1)
    const clamped = Math.max(0, Math.min(maxOff, absOffset))
    const pageStart = Math.floor(clamped / PAGE_SIZE) * PAGE_SIZE
    const rel = clamped - pageStart
    activeTab = 'hex'
    updateTabButtons()
    if (slice && slice.offset === pageStart) {
      selectedRel = Math.min(rel, Math.max(0, slice.bytes.length - 1))
      renderActiveTab()
      renderRail()
      updateStatus()
      scrollSelectedIntoView()
    } else {
      void loadPage(pageStart, false, rel)
    }
  }

  function scrollSelectedIntoView(): void {
    const cell = hexCells[selectedRel]
    cell?.scrollIntoView({ block: 'nearest' })
  }

  function selectByte(rel: number): void {
    if (!slice || slice.bytes.length === 0) return
    const next = Math.max(0, Math.min(slice.bytes.length - 1, rel))
    if (next === selectedRel && hexCells[next]?.classList.contains('is-selected')) return
    selectedRel = next
    applyByteHighlight()
    renderRail()
    updateStatus()
  }

  function applyByteHighlight(): void {
    for (let i = 0; i < hexCells.length; i++) {
      const isSel = i === selectedRel
      const isSpan = i > selectedRel && i < selectedRel + 8
      hexCells[i].classList.toggle('is-selected', isSel)
      hexCells[i].classList.toggle('is-span', isSpan)
      const ac = asciiCells[i]
      if (ac) {
        ac.classList.toggle('is-selected', isSel)
        ac.classList.toggle('is-span', isSpan)
      }
    }
  }

  function setTab(next: HexTab): void {
    activeTab = next
    updateTabButtons()
    renderActiveTab()
    renderRail()
  }

  function updateTabButtons(): void {
    for (const [tab, btn] of tabBtns) {
      btn.setAttribute('aria-pressed', String(tab === activeTab))
    }
    const hexBtn = tabBtns.get('hex')
    if (hexBtn) hexBtn.textContent = t('modes.preview.hex.tabHex')
    const structBtn = tabBtns.get('structure')
    if (structBtn) {
      structBtn.textContent = cachedStructure
        ? t('modes.preview.hex.tabStructureFormat', { format: cachedStructure.format.split(' ')[0] })
        : t('modes.preview.hex.tabStructure')
    }
    const strBtn = tabBtns.get('strings')
    if (strBtn) {
      strBtn.textContent =
        cachedStrings.length > 0
          ? t('modes.preview.hex.tabStringsCount', { count: cachedStrings.length })
          : t('modes.preview.hex.tabStrings')
    }
    const textBtn = tabBtns.get('text')
    if (textBtn) textBtn.textContent = t('modes.preview.hex.tabText')
  }

  function renderActiveTab(): void {
    if (!bodyHostEl) return
    hexCells = []
    asciiCells = []
    hexScrollEl = null
    jumpInputEl = null
    stringsInputEl = null

    if (loading && !slice) {
      bodyHostEl.replaceChildren(h('div', 'pv-center-state', t('modes.preview.hex.loading')))
      return
    }
    if (loadError) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon('alertCircle'),
        h('div', 'pv-center-title', t('modes.preview.hex.inspectError')),
        h('div', 'pv-center-sub', loadError)
      )
      bodyHostEl.replaceChildren(box)
      return
    }

    if (activeTab === 'hex') renderHexView(bodyHostEl)
    else if (activeTab === 'structure') renderStructureView(bodyHostEl)
    else if (activeTab === 'text') renderDecodedTextView(bodyHostEl)
    else renderStringsView(bodyHostEl)
  }

  function renderDecodedTextView(host: HTMLElement): void {
    const frag = document.createDocumentFragment()
    const bar = h('div', 'pv-bar')
    const encSel = h('select', 'pv-select') as HTMLSelectElement
    encSel.setAttribute('data-own-keys', '1')
    for (const enc of ['utf-8', 'utf-16le', 'utf-16be', 'windows-1252'] as const) {
      const opt = document.createElement('option')
      opt.value = enc
      opt.textContent = enc.toUpperCase()
      opt.selected = enc === textEncoding
      encSel.append(opt)
    }
    encSel.addEventListener('change', () => {
      textEncoding = encSel.value as typeof textEncoding
      renderActiveTab()
    })

    const rawBytes = new Uint8Array(slice?.bytes ?? [])
    let decoded = ''
    try {
      let start = 0
      if (textEncoding === 'utf-16le' && rawBytes[0] === 0xff && rawBytes[1] === 0xfe) start = 2
      else if (textEncoding === 'utf-16be' && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) start = 2
      else if (textEncoding === 'utf-8' && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf) start = 3
      decoded = new TextDecoder(textEncoding, { fatal: false }).decode(rawBytes.subarray(start))
    } catch {
      decoded = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes)
    }

    const copyBtn = h('button', 'pv-btn', t('modes.preview.hex.copyDecoded'))
    copyBtn.type = 'button'
    copyBtn.addEventListener('click', () => {
      api.clipboard.write(decoded)
      ctx.notify(t('modes.preview.hex.copiedDecoded'), 'success')
    })

    bar.append(
      h('span', 'pv-badge', t('modes.preview.hex.encoding')),
      encSel,
      h(
        'span',
        'pv-badge',
        t('modes.preview.hex.decodedPageBadge', {
          page: currentPage() + 1,
          total: totalPages(),
          bytes: rawBytes.length
        })
      ),
      h('span', 'pv-bar-spacer'),
      copyBtn
    )

    const pre = h('pre', 'pv-raw-source', decoded || t('modes.preview.hex.noBytesOnPage'))
    frag.append(bar, pre)
    host.replaceChildren(frag)
  }

  function renderHexView(host: HTMLElement): void {
    const frag = document.createDocumentFragment()

    // Structure quick banner when container header was recognized
    if (cachedStructure) {
      const banner = h('div', 'pv-hex-banner')
      const info = h('div', 'pv-hex-banner-info')
      info.append(
        h('span', 'pv-badge pv-badge-accent', cachedStructure.format),
        h('span', 'pv-hex-banner-summary', cachedStructure.summary)
      )
      const btn = h('button', 'pv-btn', t('modes.preview.hex.inspectStructure'))
      btn.type = 'button'
      btn.addEventListener('click', () => setTab('structure'))
      banner.append(info, btn)
      frag.append(banner)
    }

    // Navigation & Jump bar
    const bar = h('div', 'pv-bar')
    const jumpWrap = h('div', 'pv-input-wrap')
    jumpWrap.style.width = '180px'
    const jumpInp = document.createElement('input')
    jumpInp.type = 'text'
    jumpInp.placeholder = t('modes.preview.hex.jumpPlaceholder')
    jumpInp.setAttribute('data-own-keys', '1')
    jumpInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        const parsed = parseOffsetInput(jumpInp.value)
        if (parsed == null) {
          ctx.notify(t('modes.preview.hex.invalidOffset'), 'warn')
          return
        }
        jumpToAbsoluteOffset(parsed)
      }
    })
    jumpInputEl = jumpInp
    jumpWrap.append(svgIcon('search', 'pv-ic-xs'), jumpInp)

    const bytes = slice?.bytes ?? []
    const endOff = bytes.length > 0 ? offset + bytes.length - 1 : offset
    const rangeBadge = h(
      'span',
      'pv-badge',
      bytes.length > 0 ? `0x${hexOff(offset)}–0x${hexOff(endOff)}` : t('modes.preview.hex.emptyFileBadge')
    )

    const pCur = currentPage()
    const pTot = totalPages()

    const firstBtn = h('button', 'pv-btn', t('modes.preview.hex.pageFirst'))
    firstBtn.type = 'button'
    firstBtn.disabled = pCur <= 0
    firstBtn.addEventListener('click', () => void loadPage(0, false, 0))

    const prevBtn = h('button', 'pv-btn', t('modes.preview.hex.pagePrev'))
    prevBtn.type = 'button'
    prevBtn.disabled = pCur <= 0
    prevBtn.addEventListener('click', () => void loadPage(Math.max(0, offset - PAGE_SIZE), false, 0))

    const pageLbl = h('span', 'pv-badge', t('modes.preview.hex.pageOf', { page: pCur + 1, total: pTot }))

    const nextBtn = h('button', 'pv-btn', t('common.next'))
    nextBtn.type = 'button'
    nextBtn.disabled = pCur >= pTot - 1
    nextBtn.addEventListener('click', () => void loadPage(offset + PAGE_SIZE, false, 0))

    const lastBtn = h('button', 'pv-btn', t('modes.preview.hex.pageLast'))
    lastBtn.type = 'button'
    lastBtn.disabled = pCur >= pTot - 1
    lastBtn.addEventListener('click', () => void loadPage((pTot - 1) * PAGE_SIZE, false, 0))

    bar.append(jumpWrap, rangeBadge, h('span', 'pv-bar-spacer'), firstBtn, prevBtn, pageLbl, nextBtn, lastBtn)
    frag.append(bar)

    // Hex grid
    const scroll = h('div', 'pv-hex-scroll')
    scroll.tabIndex = 0
    hexScrollEl = scroll

    if (bytes.length === 0) {
      scroll.append(h('div', 'pv-center-state', t('modes.preview.hex.emptyFile')))
    } else {
      // Column header
      const head = h('div', 'pv-hex-head')
      head.append(h('span', '', t('modes.preview.hex.colOffset')))
      const hBytes = h('span', 'pv-hex-bytes')
      for (let i = 0; i < BYTES_PER_ROW; i++) {
        if (i === 8) hBytes.append(h('span', 'pv-hex-gap'))
        const b = h('span', 'pv-hex-byte', hex8(i))
        b.style.cursor = 'default'
        hBytes.append(b)
      }
      head.append(hBytes, h('span', 'pv-hex-ascii-col', t('modes.preview.hex.colAscii')))
      scroll.append(head)

      const gridFrag = document.createDocumentFragment()
      const rowCount = Math.ceil(bytes.length / BYTES_PER_ROW)
      hexCells = new Array<HTMLSpanElement>(bytes.length)
      asciiCells = new Array<HTMLSpanElement>(bytes.length)

      for (let r = 0; r < rowCount; r++) {
        const rowStart = r * BYTES_PER_ROW
        const rowEl = h('div', 'pv-hex-row')
        rowEl.append(h('span', 'pv-hex-offset', hexOff(offset + rowStart)))

        const bCol = h('span', 'pv-hex-bytes')
        const aCol = h('span', 'pv-hex-ascii-col')

        for (let c = 0; c < BYTES_PER_ROW; c++) {
          if (c === 8) bCol.append(h('span', 'pv-hex-gap'))
          const idx = rowStart + c
          if (idx < bytes.length) {
            const val = bytes[idx]
            const bSpan = h('span', `pv-hex-byte ${byteClass(val)}`, hex8(val))
            bSpan.dataset.rel = String(idx)
            hexCells[idx] = bSpan
            bCol.append(bSpan)

            const printable = val >= 0x20 && val <= 0x7e
            const aSpan = h('span', printable ? 'pv-hex-ch' : 'pv-hex-ch is-nonprint', printable ? String.fromCharCode(val) : '·')
            aSpan.dataset.rel = String(idx)
            asciiCells[idx] = aSpan
            aCol.append(aSpan)
          } else {
            const padB = h('span', 'pv-hex-byte', '  ')
            padB.style.cursor = 'default'
            bCol.append(padB)
          }
        }

        rowEl.append(bCol, aCol)
        gridFrag.append(rowEl)
      }
      scroll.append(gridFrag)

      // Event delegation for fast clicks across 4096 cells
      scroll.addEventListener('click', (e) => {
        const target = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-rel]')
        if (!target) return
        const rel = Number(target.dataset.rel)
        if (Number.isFinite(rel)) {
          scroll.focus()
          selectByte(rel)
        }
      })

      scroll.addEventListener('keydown', (e) => {
        if (!slice || slice.bytes.length === 0) return
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          selectByte(selectedRel + 1)
          scrollSelectedIntoView()
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault()
          selectByte(selectedRel - 1)
          scrollSelectedIntoView()
        } else if (e.key === 'ArrowDown') {
          e.preventDefault()
          selectByte(selectedRel + BYTES_PER_ROW)
          scrollSelectedIntoView()
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          selectByte(selectedRel - BYTES_PER_ROW)
          scrollSelectedIntoView()
        }
      })

      applyByteHighlight()
    }

    frag.append(scroll)
    host.replaceChildren(frag)
  }

  function renderStructureView(host: HTMLElement): void {
    const scroll = h('div', 'pv-struct-scroll')

    // Overview & Digest Card
    const overviewCard = h('div', 'pv-struct-card')
    const head = h('div', 'pv-font-card-head')
    head.append(
      h('span', '', cachedStructure?.format ?? magicLabel()),
      h('span', 'pv-badge', fmtBytes(totalSize()))
    )
    overviewCard.append(head)
    if (cachedStructure?.summary) {
      overviewCard.append(h('div', 'pv-center-sub', cachedStructure.summary))
    }

    if (cachedSha256) {
      const shaRow = h('div', 'pv-kv-row')
      shaRow.append(h('span', 'pv-kv-key', 'SHA-256'))
      const val = h('span', 'pv-kv-val pv-kv-copyable', cachedSha256)
      val.title = t('modes.preview.hex.copySha256Tooltip')
      val.addEventListener('click', () => {
        if (!cachedSha256) return
        api.clipboard.write(cachedSha256)
        ctx.notify(t('modes.preview.hex.copiedSha256'), 'info')
      })
      shaRow.append(val)
      overviewCard.append(shaRow)
    }

    if (cachedStructure && cachedStructure.fields.length > 0) {
      const grid = h('div', 'pv-struct-grid')
      for (const f of cachedStructure.fields) {
        const item = h('div', 'pv-struct-field')
        item.append(h('span', 'pv-struct-field-label', f.label), h('span', 'pv-struct-field-val', f.value))
        grid.append(item)
      }
      overviewCard.append(grid)
    } else if (!cachedStructure) {
      overviewCard.append(h('div', 'pv-eyedrop-hint', t('modes.preview.hex.noStructureHint')))
    }
    scroll.append(overviewCard)

    // Sections Table
    if (cachedStructure?.sections && cachedStructure.sections.length > 0) {
      const secTitle = h(
        'div',
        'pv-font-section-label',
        t('modes.preview.hex.sectionsHeading', { count: cachedStructure.sections.length })
      )
      scroll.append(secTitle)

      const tblWrap = h('div', 'pv-table-wrap')
      tblWrap.style.flex = '0 0 auto'
      tblWrap.style.border = '1px solid var(--line)'
      tblWrap.style.borderRadius = 'var(--radius-md, var(--radius, 6px))'
      const tbl = h('table', 'pv-table')
      const thead = document.createElement('thead')
      const htr = document.createElement('tr')
      const secCols = [
        t('modes.preview.hex.secColName'),
        t('modes.preview.hex.secColOffset'),
        t('modes.preview.hex.secColSize'),
        t('modes.preview.hex.secColFlags'),
        t('modes.preview.hex.secColDetail')
      ]
      for (const col of secCols) {
        htr.append(h('th', '', col))
      }
      thead.append(htr)

      const tbody = document.createElement('tbody')
      for (const sec of cachedStructure.sections) {
        const tr = h('tr', 'pv-archive-row')
        const parsedOff = parseOffsetInput(sec.offset)
        if (parsedOff != null) {
          tr.title = t('modes.preview.hex.jumpSectionTooltip', { offset: sec.offset })
          tr.addEventListener('click', () => jumpToAbsoluteOffset(parsedOff))
        }
        tr.append(
          h('td', '', sec.name),
          h('td', 'is-num', sec.offset),
          h('td', 'is-num', sec.size),
          h('td', '', sec.flags ?? '—'),
          h('td', '', sec.detail ?? '')
        )
        tbody.append(tr)
      }
      tbl.append(thead, tbody)
      tblWrap.append(tbl)
      scroll.append(tblWrap)
    }

    host.replaceChildren(scroll)
  }

  function renderStringsView(host: HTMLElement): void {
    const frag = document.createDocumentFragment()

    const bar = h('div', 'pv-bar')
    const searchWrap = h('div', 'pv-input-wrap')
    searchWrap.style.flex = '1 1 200px'
    searchWrap.style.maxWidth = '380px'
    const inp = document.createElement('input')
    inp.type = 'search'
    inp.placeholder = t('modes.preview.hex.filterStringsPlaceholder')
    inp.value = stringsFilter
    inp.setAttribute('data-own-keys', '1')
    stringsInputEl = inp
    searchWrap.append(svgIcon('search', 'pv-ic-xs'), inp)

    const countBadge = h('span', 'pv-badge', '')
    const copyAllBtn = h('button', 'pv-btn')
    copyAllBtn.type = 'button'
    copyAllBtn.append(svgIcon('copy', 'pv-ic-xs'), h('span', '', t('modes.preview.hex.copyMatching')))

    bar.append(searchWrap, countBadge, h('span', 'pv-bar-spacer'), copyAllBtn)
    frag.append(bar)

    const list = h('div', 'pv-strings-list')
    const renderList = (): void => {
      const q = stringsFilter.trim().toLowerCase()
      const matched = q ? cachedStrings.filter((s) => s.toLowerCase().includes(q)) : cachedStrings
      countBadge.textContent = q
        ? t('modes.preview.hex.filteredStringsCount', { filtered: matched.length, total: cachedStrings.length })
        : t('modes.preview.hex.stringsCount', { count: cachedStrings.length })
      copyAllBtn.disabled = matched.length === 0
      copyAllBtn.onclick = () => {
        api.clipboard.write(matched.join('\n'))
        ctx.notify(t('modes.preview.hex.copiedStrings', { count: matched.length }), 'info')
      }

      if (matched.length === 0) {
        list.replaceChildren(
          h(
            'div',
            'pv-center-state',
            cachedStrings.length === 0
              ? t('modes.preview.hex.noStringsExtracted')
              : t('modes.preview.hex.noMatchingStrings')
          )
        )
        return
      }

      const cap = Math.min(matched.length, MAX_VISIBLE_STRINGS)
      const listFrag = document.createDocumentFragment()
      for (let i = 0; i < cap; i++) {
        const s = matched[i]
        const row = h('button', 'pv-string-row')
        row.type = 'button'
        row.title = t('modes.preview.hex.copyStringTooltip')
        row.append(h('span', 'pv-string-text', s), svgIcon('copy', 'pv-ic-xs'))
        row.addEventListener('click', () => {
          api.clipboard.write(s)
          ctx.notify(t('modes.preview.hex.copiedString'), 'info')
        })
        listFrag.append(row)
      }
      if (matched.length > cap) {
        const note = h(
          'div',
          'pv-eyedrop-hint',
          t('modes.preview.hex.stringsTruncated', { shown: cap, total: matched.length })
        )
        note.style.padding = '8px'
        listFrag.append(note)
      }
      list.replaceChildren(listFrag)
    }

    inp.addEventListener('input', () => {
      stringsFilter = inp.value
      renderList()
    })
    renderList()

    frag.append(list)
    host.replaceChildren(frag)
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
    title.append(svgIcon('fileBinary', 'pv-ic'), h('span', '', t('modes.preview.hex.dataInspector')))
    const closeBtn = h('button', 'pv-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('modes.preview.hex.hideDataInspector')
    closeBtn.setAttribute('aria-label', t('modes.preview.hex.hideDataInspector'))
    closeBtn.append(svgIcon('close', 'pv-ic-xs'))
    closeBtn.addEventListener('click', () => toggleRail())
    head.append(title, closeBtn)

    const body = h('div', 'pv-rail-body')
    const bytes = slice?.bytes ?? []

    if (bytes.length > 0 && selectedRel < bytes.length) {
      const absOff = offset + selectedRel
      const avail = Math.min(8, bytes.length - selectedRel)
      const buf = new ArrayBuffer(8)
      const u8 = new Uint8Array(buf)
      for (let i = 0; i < avail; i++) u8[i] = bytes[selectedRel + i]
      const dv = new DataView(buf)

      const posSec = h('div', 'pv-rail-section')
      posSec.append(h('div', 'pv-rail-section-title', t('modes.preview.hex.selectedOffset')))
      const kv = h('div', 'pv-kv-list')
      const addCopyKv = (k: string, v: string): void => {
        const r = h('div', 'pv-kv-row')
        r.append(h('span', 'pv-kv-key', k))
        const ve = h('span', 'pv-kv-val pv-kv-copyable', v)
        ve.title = t('modes.preview.hex.clickToCopy')
        ve.addEventListener('click', () => {
          api.clipboard.write(v)
          ctx.notify(t('modes.preview.hex.copiedValue', { value: v }), 'info')
        })
        r.append(ve)
        kv.append(r)
      }
      addCopyKv(t('modes.preview.hex.hexOffset'), `0x${hexOff(absOff)}`)
      addCopyKv(t('modes.preview.hex.decimal'), formatNumber(absOff))
      addCopyKv(t('modes.preview.hex.bytes'), Array.from(u8.subarray(0, avail), hex8).join(' '))
      addCopyKv(t('modes.preview.hex.binary8b'), u8[0].toString(2).padStart(8, '0'))
      addCopyKv(t('modes.preview.hex.utf8Char'), decodeUtf8At(bytes, selectedRel))
      posSec.append(kv)
      body.append(posSec)

      // LE / BE decoded scalar table
      const decSec = h('div', 'pv-rail-section')
      decSec.append(h('div', 'pv-rail-section-title', t('modes.preview.hex.decodedValues')))
      const tbl = h('table', 'pv-inspector-table')
      const thead = document.createElement('thead')
      const htr = document.createElement('tr')
      htr.append(
        h('th', '', t('modes.preview.hex.colType')),
        h('th', '', t('modes.preview.hex.colLe')),
        h('th', '', t('modes.preview.hex.colBe'))
      )
      thead.append(htr)
      const tbody = document.createElement('tbody')

      const addRow = (type: string, le: string, be: string): void => {
        const tr = document.createElement('tr')
        tr.append(h('td', '', type))
        for (const val of [le, be]) {
          const td = h('td', val !== '—' ? 'pv-inspector-val' : '', val)
          if (val !== '—') {
            td.title = t('modes.preview.hex.clickToCopy')
            td.addEventListener('click', () => {
              api.clipboard.write(val)
              ctx.notify(t('modes.preview.hex.copiedValue', { value: val }), 'info')
            })
          }
          tr.append(td)
        }
        tbody.append(tr)
      }

      const i8 = String(dv.getInt8(0))
      const ui8 = String(dv.getUint8(0))
      addRow('Int8', i8, i8)
      addRow('Uint8', ui8, ui8)
      addRow('Int16', avail >= 2 ? String(dv.getInt16(0, true)) : '—', avail >= 2 ? String(dv.getInt16(0, false)) : '—')
      addRow('Uint16', avail >= 2 ? String(dv.getUint16(0, true)) : '—', avail >= 2 ? String(dv.getUint16(0, false)) : '—')
      addRow('Int32', avail >= 4 ? String(dv.getInt32(0, true)) : '—', avail >= 4 ? String(dv.getInt32(0, false)) : '—')
      addRow('Uint32', avail >= 4 ? String(dv.getUint32(0, true)) : '—', avail >= 4 ? String(dv.getUint32(0, false)) : '—')
      addRow('Float32', avail >= 4 ? formatFloat(dv.getFloat32(0, true)) : '—', avail >= 4 ? formatFloat(dv.getFloat32(0, false)) : '—')
      addRow('Float64', avail >= 8 ? formatFloat(dv.getFloat64(0, true)) : '—', avail >= 8 ? formatFloat(dv.getFloat64(0, false)) : '—')

      tbl.append(thead, tbody)
      decSec.append(tbl)
      body.append(decSec)
    } else {
      body.append(h('div', 'pv-eyedrop-hint', t('modes.preview.hex.selectByteHint')))
    }

    // File Signature & SHA-256
    const metaSec = h('div', 'pv-rail-section')
    metaSec.append(h('div', 'pv-rail-section-title', t('modes.preview.hex.fileIdentity')))
    const mkv = h('div', 'pv-kv-list')
    const rMagic = h('div', 'pv-kv-row')
    rMagic.append(h('span', 'pv-kv-key', t('modes.preview.hex.magic')), h('span', 'pv-kv-val', magicLabel()))
    const rSize = h('div', 'pv-kv-row')
    rSize.append(
      h('span', 'pv-kv-key', t('modes.preview.hex.size')),
      h('span', 'pv-kv-val', t('modes.preview.hex.sizeBytes', { count: totalSize() }))
    )
    mkv.append(rMagic, rSize)
    if (cachedSha256) {
      const rSha = h('div', 'pv-kv-row')
      rSha.append(h('span', 'pv-kv-key', 'SHA-256'))
      const shaEl = h('span', 'pv-kv-val pv-kv-copyable', `${cachedSha256.slice(0, 16)}…`)
      shaEl.title = t('modes.preview.hex.sha256FullTooltip', { hash: cachedSha256 })
      shaEl.addEventListener('click', () => {
        if (!cachedSha256) return
        api.clipboard.write(cachedSha256)
        ctx.notify(t('modes.preview.hex.copiedSha256'), 'info')
      })
      rSha.append(shaEl)
      mkv.append(rSha)
    }
    metaSec.append(mkv)
    body.append(metaSec)

    panel.append(head, body)
    rail.append(panel)
  }

  function toggleRail(): void {
    railOpen = !railOpen
    renderRail()
    if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()
    tabBtns.clear()

    const seg = h('div', 'pv-seg')
    const defs: { id: HexTab; label: string }[] = [
      { id: 'hex', label: t('modes.preview.hex.tabHex') },
      { id: 'structure', label: t('modes.preview.hex.tabStructure') },
      { id: 'strings', label: t('modes.preview.hex.tabStrings') },
      { id: 'text', label: t('modes.preview.hex.tabText') }
    ]
    for (const d of defs) {
      const b = h('button', 'pv-seg-btn', d.label)
      b.type = 'button'
      b.setAttribute('aria-pressed', String(activeTab === d.id))
      b.addEventListener('click', () => setTab(d.id))
      tabBtns.set(d.id, b)
      seg.append(b)
    }

    const inspBtn = h('button', 'ed-tb-btn ed-tb-icon')
    inspBtn.type = 'button'
    inspBtn.title = t('modes.preview.hex.toggleInspectorTooltip')
    inspBtn.setAttribute('aria-label', t('modes.preview.hex.toggleInspector'))
    inspBtn.setAttribute('aria-pressed', String(railOpen))
    inspBtn.append(svgIcon('sidebar', 'ed-tb-ic'))
    inspBtn.addEventListener('click', () => toggleRail())
    railBtnEl = inspBtn

    const extBtn = h('button', 'ed-tb-btn ed-tb-icon')
    extBtn.type = 'button'
    extBtn.title = t('modes.preview.hex.openExternally')
    extBtn.setAttribute('aria-label', t('modes.preview.hex.openExternally'))
    extBtn.append(svgIcon('external', 'ed-tb-ic'))
    extBtn.addEventListener('click', () => ctx.openExternal(doc.path))

    toolbar.append(seg, inspBtn, extBtn)
    updateTabButtons()
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    items.append(h('span', 'ed-status-item ed-status-lang', magicLabel()))
    if (slice && slice.bytes.length > 0 && selectedRel < slice.bytes.length) {
      items.append(
        h(
          'span',
          'ed-status-item',
          t('modes.preview.hex.statusOffset', {
            offset: hexOff(offset + selectedRel),
            byte: hex8(slice.bytes[selectedRel])
          })
        )
      )
    }
    items.append(
      h('span', 'ed-status-item', t('modes.preview.hex.statusPage', { page: currentPage() + 1, total: totalPages() })),
      h('span', 'ed-status-item', fmtBytes(totalSize()))
    )
    slots.status.replaceChildren(items)
  }

  function clearCleanups(): void {
    for (const fn of cleanups) fn()
    cleanups = []
  }

  const instance: EditorModeInstance = {
    modeId: 'hex-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      clearCleanups()

      const root = h('div', 'pv-root pv-hex-root')
      rootEl = root

      const body = h('div', 'pv-root')
      bodyHostEl = body
      root.append(body)
      host.replaceChildren(root)

      renderToolbar(nextSlots.toolbar)
      renderRail()
      updateStatus()
      void loadPage(offset, !hasLoadedMeta, selectedRel)
    },

    unmount(): void {
      loadSeq++
      clearCleanups()
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      bodyHostEl = null
      hexScrollEl = null
      jumpInputEl = null
      stringsInputEl = null
      railBtnEl = null
      tabBtns.clear()
      hexCells = []
      asciiCells = []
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
        activeTab,
        offset,
        selectedRel,
        railOpen,
        stringsFilter
      } satisfies StashedHexState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedHexState>
      if (s.activeTab === 'hex' || s.activeTab === 'structure' || s.activeTab === 'strings') {
        activeTab = s.activeTab
      }
      if (typeof s.offset === 'number' && s.offset >= 0) offset = s.offset
      if (typeof s.selectedRel === 'number' && s.selectedRel >= 0) selectedRel = s.selectedRel
      if (typeof s.railOpen === 'boolean') railOpen = s.railOpen
      if (typeof s.stringsFilter === 'string') stringsFilter = s.stringsFilter
      updateTabButtons()
      if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
      renderActiveTab()
      renderRail()
    },

    getText(): string {
      return doc.kind === 'text' ? (doc.text ?? '') : ''
    },

    applyExternalChange(text: string): void {
      if (doc.kind === 'text') {
        doc.text = text
        doc.savedText = text
        doc.size = text.length
      }
      hasLoadedMeta = false
      void loadPage(offset, true, selectedRel)
    },

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      hasLoadedMeta = false
      void loadPage(offset, true, selectedRel)
    },

    markSaved(text: string): void {
      if (doc.kind === 'text') {
        doc.savedText = text
      }
    },

    focus(): void {
      if (activeTab === 'strings' && stringsInputEl) stringsInputEl.focus()
      else if (hexScrollEl) hexScrollEl.focus()
      else rootEl?.focus()
    },

    goto(line: number): void {
      if (line <= 0) return
      jumpToAbsoluteOffset((line - 1) * BYTES_PER_ROW)
    },

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      const category = t('modes.preview.hex.category')
      return [
        { id: 'hex.tabHex', label: t('modes.preview.hex.cmdTabHex'), category, run: () => setTab('hex') },
        { id: 'hex.tabStructure', label: t('modes.preview.hex.cmdTabStructure'), category, run: () => setTab('structure') },
        { id: 'hex.tabStrings', label: t('modes.preview.hex.cmdTabStrings'), category, run: () => setTab('strings') },
        { id: 'hex.toggleRail', label: t('modes.preview.hex.cmdToggleRail'), category, run: () => toggleRail() },
        {
          id: 'hex.jumpOffset',
          label: t('modes.preview.hex.cmdJumpOffset'),
          category,
          run: () => {
            if (activeTab !== 'hex') setTab('hex')
            jumpInputEl?.focus()
            jumpInputEl?.select()
          }
        },
        {
          id: 'hex.copySha',
          label: t('modes.preview.hex.cmdCopySha'),
          category,
          run: () => {
            if (cachedSha256) {
              api.clipboard.write(cachedSha256)
              ctx.notify(t('modes.preview.hex.copiedSha256'), 'info')
            } else {
              ctx.notify(t('modes.preview.hex.sha256Unavailable'), 'warn')
            }
          }
        }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.find') {
        if (activeTab === 'strings' && stringsInputEl) {
          stringsInputEl.focus()
          stringsInputEl.select()
          return true
        }
        if (activeTab === 'hex' && jumpInputEl) {
          jumpInputEl.focus()
          jumpInputEl.select()
          return true
        }
      }
      return false
    },

    refreshLocale(): void {
      if (!slots) return
      const prevJump = jumpInputEl?.value ?? ''
      renderToolbar(slots.toolbar)
      renderActiveTab()
      if (jumpInputEl && prevJump) jumpInputEl.value = prevJump
      renderRail()
      updateStatus()
      ctx.onCommandsChange()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      slice = null
      cachedStructure = null
      cachedStrings = []
    }
  }

  return instance
}
