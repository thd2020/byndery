// In-place CSV / TSV Table Preview Mode.
// RFC-4180 quote-aware parser with delimiter auto-detection, sticky header,
// numeric-aware column sorting, live search filter, 500-row pagination for huge
// files, click-to-copy cells, and collapsible Column Stats rail.

import { formatBytes, formatNumber, formatPercent, t } from '../../../../../shared/i18n/index.ts'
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

const PAGE_SIZE = 500

type DelimiterOption = 'auto' | ',' | '\t' | ';'
type SortDir = 'none' | 'asc' | 'desc'

interface ColumnStat {
  index: number
  name: string
  inferredType: 'number' | 'boolean' | 'string' | 'empty'
  nonEmpty: number
  total: number
  unique: number
  min: number | null
  max: number | null
  avg: number | null
}

interface ParsedRow {
  sourceRow: number // 1-based data row index
  cells: string[]
}

interface StashedCsvState {
  delimiterOpt: DelimiterOption
  hasHeader: boolean
  filter: string
  sortCol: number
  sortDir: SortDir
  page: number
  railOpen: boolean
}

function fmtBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  return formatBytes(bytes)
}

function delimiterLabel(d: ',' | '\t' | ';'): string {
  if (d === '\t') return t('modes.preview.csv.delimTsv')
  if (d === ';') return t('modes.preview.csv.delimSemicolon')
  return t('modes.preview.csv.delimComma')
}

function inferredTypeLabel(kind: ColumnStat['inferredType']): string {
  switch (kind) {
    case 'number':
      return t('modes.preview.csv.typeNumber')
    case 'boolean':
      return t('modes.preview.csv.typeBoolean')
    case 'empty':
      return t('modes.preview.csv.typeEmpty')
    default:
      return t('modes.preview.csv.typeString')
  }
}

function detectDelimiter(text: string, ext: string): ',' | '\t' | ';' {
  if (ext === 'tsv') return '\t'
  const sample = text.slice(0, 16384)
  const candidates: (',' | '\t' | ';')[] = [',', '\t', ';']
  let best: ',' | '\t' | ';' = ','
  let bestScore = -1

  for (const delim of candidates) {
    const counts: number[] = []
    let inQuotes = false
    let count = 0
    for (let i = 0; i < sample.length && counts.length < 12; i++) {
      const ch = sample[i]
      if (ch === '"') {
        if (inQuotes && sample[i + 1] === '"') {
          i++
        } else {
          inQuotes = !inQuotes
        }
      } else if (!inQuotes && ch === delim) {
        count++
      } else if (!inQuotes && (ch === '\n' || ch === '\r')) {
        if (ch === '\r' && sample[i + 1] === '\n') i++
        if (count > 0 || counts.length > 0) counts.push(count)
        count = 0
      }
    }
    if (count > 0 && counts.length < 12) counts.push(count)
    const nonZero = counts.filter((c) => c > 0)
    if (nonZero.length === 0) continue
    const first = nonZero[0]
    const consistent = nonZero.filter((c) => c === first).length
    const score = first * 10 + consistent * 25 + nonZero.length
    if (score > bestScore) {
      bestScore = score
      best = delim
    }
  }
  return best
}

/** Fast RFC-4180 quote-aware parser. Handles embedded newlines, escaped "", and BOM. */
function parseDelimited(rawText: string, delimiter: string): string[][] {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText
  if (!text) return []

  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let i = 0
  const len = text.length
  let inQuotes = false
  let fieldStart = true

  while (i < len) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i++
        continue
      }
      field += ch
      i++
      continue
    }

    if (fieldStart && ch === '"') {
      inQuotes = true
      fieldStart = false
      i++
      continue
    }

    if (ch === delimiter) {
      row.push(field)
      field = ''
      fieldStart = true
      i++
      continue
    }

    if (ch === '\r' || ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      fieldStart = true
      if (ch === '\r' && i + 1 < len && text[i + 1] === '\n') i += 2
      else i++
      continue
    }

    field += ch
    fieldStart = false
    i++
  }

  if (row.length > 0 || field.length > 0) {
    row.push(field)
    rows.push(row)
  }

  // Drop trailing single empty row caused by final newline.
  while (rows.length > 0 && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') {
    rows.pop()
  }
  return rows
}

function parseNumberStrict(s: string): number | null {
  const trimmed = s.trim()
  if (!trimmed) return null
  // Allow optional comma thousands separators for human CSVs only if cleanly numeric
  const cleaned = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed) ? trimmed.replace(/,/g, '') : trimmed
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

function computeStats(headers: string[], rows: ParsedRow[]): ColumnStat[] {
  const colCount = headers.length
  const total = rows.length
  const stats: ColumnStat[] = []

  for (let c = 0; c < colCount; c++) {
    let nonEmpty = 0
    let numCount = 0
    let boolCount = 0
    let min = Infinity
    let max = -Infinity
    let sum = 0
    const unique = new Set<string>()
    const capUnique = 50000

    for (let r = 0; r < total; r++) {
      const raw = rows[r].cells[c] ?? ''
      const t = raw.trim()
      if (!t) continue
      nonEmpty++
      if (unique.size < capUnique) unique.add(t)
      const num = parseNumberStrict(t)
      if (num != null) {
        numCount++
        if (num < min) min = num
        if (num > max) max = num
        sum += num
      } else if (/^(true|false)$/i.test(t)) {
        boolCount++
      }
    }

    let inferredType: ColumnStat['inferredType'] = 'string'
    if (nonEmpty === 0) inferredType = 'empty'
    else if (numCount === nonEmpty) inferredType = 'number'
    else if (boolCount === nonEmpty) inferredType = 'boolean'

    stats.push({
      index: c,
      name: headers[c] ?? '',
      inferredType,
      nonEmpty,
      total,
      unique: unique.size,
      min: numCount > 0 && inferredType === 'number' ? min : null,
      max: numCount > 0 && inferredType === 'number' ? max : null,
      avg: numCount > 0 && inferredType === 'number' ? sum / numCount : null
    })
  }
  return stats
}

function formatNumCompact(n: number): string {
  if (Math.abs(n) >= 1e6 || (Math.abs(n) > 0 && Math.abs(n) < 1e-4)) return n.toExponential(2)
  return Number.isInteger(n) ? formatNumber(n) : formatNumber(Number(n.toFixed(4)), { maximumFractionDigits: 4 })
}

export function createCsvPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let currentText = doc.text ?? ''
  let disposed = false

  let delimiterOpt: DelimiterOption = 'auto'
  let resolvedDelim: ',' | '\t' | ';' = ','
  let hasHeader = true
  let filter = ''
  let sortCol = -1
  let sortDir: SortDir = 'none'
  let page = 0
  let railOpen = false

  let headers: string[] = []
  let dataRows: ParsedRow[] = []
  let viewRows: ParsedRow[] = []
  let colStats: ColumnStat[] = []
  let filterTimer: number | null = null

  // Mounted DOM
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let tableWrapEl: HTMLDivElement | null = null
  let tableEl: HTMLTableElement | null = null
  let filterInputEl: HTMLInputElement | null = null
  let matchBadgeEl: HTMLSpanElement | null = null
  let pageInfoEl: HTMLSpanElement | null = null
  let prevBtnEl: HTMLButtonElement | null = null
  let nextBtnEl: HTMLButtonElement | null = null
  let railBtnEl: HTMLButtonElement | null = null
  let headerBtnEl: HTMLButtonElement | null = null
  let delimSelEl: HTMLSelectElement | null = null

  function headerLabel(c: number): string {
    return headers[c] || t('modes.preview.csv.columnFallback', { index: String(c + 1) })
  }

  function reparse(): void {
    const ext = extensionOf(doc.path)
    resolvedDelim = delimiterOpt === 'auto' ? detectDelimiter(currentText, ext) : delimiterOpt
    const raw = parseDelimited(currentText, resolvedDelim)
    if (raw.length === 0) {
      headers = []
      dataRows = []
      colStats = []
      viewRows = []
      return
    }

    let maxCols = 0
    for (let i = 0; i < raw.length; i++) {
      if (raw[i].length > maxCols) maxCols = raw[i].length
    }

    if (hasHeader) {
      const first = raw[0]
      headers = Array.from({ length: maxCols }, (_, idx) => (first[idx] ?? '').trim())
      dataRows = raw.slice(1).map((cells, idx) => ({ sourceRow: idx + 1, cells }))
    } else {
      headers = Array.from({ length: maxCols }, () => '')
      dataRows = raw.map((cells, idx) => ({ sourceRow: idx + 1, cells }))
    }

    if (sortCol >= maxCols) {
      sortCol = -1
      sortDir = 'none'
    }
    colStats = computeStats(headers, dataRows)
    rebuildViewRows()
  }

  function rebuildViewRows(): void {
    const q = filter.trim().toLowerCase()
    let rows = q
      ? dataRows.filter((r) => {
          for (let i = 0; i < r.cells.length; i++) {
            if (r.cells[i].toLowerCase().includes(q)) return true
          }
          return false
        })
      : dataRows.slice()

    if (sortCol >= 0 && sortDir !== 'none') {
      const col = sortCol
      const mul = sortDir === 'asc' ? 1 : -1
      rows = rows.slice().sort((a, b) => {
        const av = (a.cells[col] ?? '').trim()
        const bv = (b.cells[col] ?? '').trim()
        if (av === '' && bv === '') return 0
        if (av === '') return 1
        if (bv === '') return -1
        const an = parseNumberStrict(av)
        const bn = parseNumberStrict(bv)
        if (an != null && bn != null) return (an - bn) * mul
        return av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' }) * mul
      })
    }

    viewRows = rows
    const maxPage = Math.max(0, Math.ceil(viewRows.length / PAGE_SIZE) - 1)
    if (page > maxPage) page = maxPage
  }

  function renderTable(): void {
    if (!tableWrapEl || !tableEl) return

    if (headers.length === 0) {
      tableEl.replaceChildren()
      tableWrapEl.replaceChildren(h('div', 'pv-center-state', t('modes.preview.csv.emptyFile')))
      updateFooterAndStatus()
      return
    }

    if (!tableWrapEl.contains(tableEl)) {
      tableWrapEl.replaceChildren(tableEl)
    }

    const thead = document.createElement('thead')
    const headRow = document.createElement('tr')
    const idxTh = h('th', 'is-row-num', '#')
    headRow.append(idxTh)

    for (let c = 0; c < headers.length; c++) {
      const colName = headerLabel(c)
      const th = h('th', 'is-sortable')
      th.dataset.colIndex = String(c)
      th.title = t('modes.preview.csv.sortByColumn', { column: colName })
      th.append(h('span', '', colName))
      if (sortCol === c && sortDir !== 'none') {
        th.append(h('span', 'pv-sort-ind', sortDir === 'asc' ? '▲' : '▼'))
      }
      th.addEventListener('click', () => {
        if (sortCol !== c) {
          sortCol = c
          sortDir = 'asc'
        } else if (sortDir === 'asc') {
          sortDir = 'desc'
        } else {
          sortCol = -1
          sortDir = 'none'
        }
        page = 0
        rebuildViewRows()
        renderTable()
      })
      headRow.append(th)
    }
    thead.append(headRow)

    const tbody = document.createElement('tbody')
    const start = page * PAGE_SIZE
    const end = Math.min(viewRows.length, start + PAGE_SIZE)
    const frag = document.createDocumentFragment()

    for (let r = start; r < end; r++) {
      const row = viewRows[r]
      const tr = document.createElement('tr')
      tr.append(h('td', 'is-row-num', String(row.sourceRow)))
      for (let c = 0; c < headers.length; c++) {
        const val = row.cells[c] ?? ''
        const isNum = colStats[c]?.inferredType === 'number'
        const td = h('td', isNum ? 'is-num is-copyable' : 'is-copyable', val)
        td.title = val ? t('modes.preview.csv.cellCopyTooltip', { value: val }) : t('modes.preview.csv.emptyCell')
        td.addEventListener('click', () => {
          api.clipboard.write(val)
          td.classList.add('is-copied')
          window.setTimeout(() => td.classList.remove('is-copied'), 420)
          ctx.notify(t('modes.preview.csv.copiedCell'), 'info')
        })
        tr.append(td)
      }
      frag.append(tr)
    }
    tbody.append(frag)

    tableEl.replaceChildren(thead, tbody)
    updateFooterAndStatus()
  }

  function updateFooterAndStatus(): void {
    const total = dataRows.length
    const filtered = viewRows.length
    const totalPages = Math.max(1, Math.ceil(filtered / PAGE_SIZE))

    if (matchBadgeEl) {
      matchBadgeEl.textContent = filter.trim()
        ? t('modes.preview.csv.filteredRowsBadge', { filtered, count: total })
        : t('modes.preview.csv.dimensionsBadge', { rows: total, cols: headers.length })
    }
    if (pageInfoEl) {
      const start = filtered === 0 ? 0 : page * PAGE_SIZE + 1
      const end = Math.min(filtered, (page + 1) * PAGE_SIZE)
      pageInfoEl.textContent = t('modes.preview.csv.pageInfo', {
        start,
        end,
        page: page + 1,
        totalPages
      })
    }
    if (prevBtnEl) prevBtnEl.disabled = page <= 0
    if (nextBtnEl) nextBtnEl.disabled = page >= totalPages - 1

    if (slots) {
      const items = h('div', 'ed-status-items')
      items.append(
        h('span', 'ed-status-item', t('modes.preview.csv.dimensionsBadge', { rows: total, cols: headers.length })),
        h('span', 'ed-status-item', delimiterLabel(resolvedDelim))
      )
      if (filter.trim()) {
        items.append(h('span', 'ed-status-item', t('modes.preview.csv.statusFiltered', { count: filtered })))
      }
      items.append(
        h('span', 'ed-status-item', fmtBytes(doc.size ?? currentText.length)),
        h('span', 'ed-status-item ed-status-lang', t('modes.preview.csv.modeLabel'))
      )
      slots.status.replaceChildren(items)
    }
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
    title.append(svgIcon('fileTable', 'pv-ic'), h('span', '', t('modes.preview.csv.columnStats')))
    const closeBtn = h('button', 'pv-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('modes.preview.csv.hideColumnStats')
    closeBtn.setAttribute('aria-label', t('modes.preview.csv.hideColumnStats'))
    closeBtn.append(svgIcon('close', 'pv-ic-xs'))
    closeBtn.addEventListener('click', () => toggleRail())
    head.append(title, closeBtn)

    const body = h('div', 'pv-rail-body')
    if (colStats.length === 0) {
      body.append(h('div', 'pv-eyedrop-hint', t('modes.preview.csv.noColumns')))
    } else {
      for (const st of colStats) {
        const card = h('div', 'pv-stat-card')
        card.title = t('modes.preview.csv.scrollColumnTooltip')
        card.addEventListener('click', () => {
          const th = tableEl?.querySelector(`th[data-col-index="${st.index}"]`)
          th?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
        })

        const sh = h('div', 'pv-stat-head')
        sh.append(h('span', 'pv-stat-name', headerLabel(st.index)))
        const badgeCls =
          st.inferredType === 'number'
            ? 'pv-badge pv-badge-accent'
            : st.inferredType === 'empty'
              ? 'pv-badge pv-badge-warn'
              : 'pv-badge'
        sh.append(h('span', badgeCls, inferredTypeLabel(st.inferredType)))

        const pct = st.total > 0 ? Math.round((st.nonEmpty / st.total) * 100) : 0
        const bar = h('div', 'pv-stat-bar')
        const fill = h('div', 'pv-stat-bar-fill')
        fill.style.width = `${pct}%`
        bar.append(fill)

        const grid = h('div', 'pv-stat-grid')
        const addMetric = (label: string, value: string): void => {
          const span = document.createElement('span')
          span.append(`${label} `, h('strong', '', value))
          grid.append(span)
        }
        addMetric(
          t('modes.preview.csv.metricFilled'),
          `${formatNumber(st.nonEmpty)} (${formatPercent(pct / 100)})`
        )
        addMetric(t('modes.preview.csv.metricUnique'), formatNumber(st.unique))
        if (st.min != null && st.max != null) {
          addMetric(t('modes.preview.csv.metricMin'), formatNumCompact(st.min))
          addMetric(t('modes.preview.csv.metricMax'), formatNumCompact(st.max))
        }
        if (st.avg != null) {
          addMetric(t('modes.preview.csv.metricAvg'), formatNumCompact(st.avg))
        }

        card.append(sh, bar, grid)
        body.append(card)
      }
    }

    panel.append(head, body)
    rail.append(panel)
  }

  function toggleRail(): void {
    railOpen = !railOpen
    renderRail()
    if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
  }

  function toggleHeaderRow(): void {
    hasHeader = !hasHeader
    page = 0
    reparse()
    renderTable()
    renderRail()
    if (headerBtnEl) headerBtnEl.setAttribute('aria-pressed', String(hasHeader))
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const delimSel = h('select', 'pv-tb-select')
    delimSel.title = t('modes.preview.csv.fieldDelimiter')
    delimSel.setAttribute('aria-label', t('modes.preview.csv.fieldDelimiter'))
    delimSel.setAttribute('data-own-keys', '1')
    const opts: [DelimiterOption, string][] = [
      ['auto', t('modes.preview.csv.delimAuto')],
      [',', t('modes.preview.csv.delimOptionComma')],
      ['\t', t('modes.preview.csv.delimOptionTab')],
      [';', t('modes.preview.csv.delimOptionSemicolon')]
    ]
    for (const [val, label] of opts) {
      const o = document.createElement('option')
      o.value = val
      o.textContent = label
      if (val === delimiterOpt) o.selected = true
      delimSel.append(o)
    }
    delimSel.addEventListener('change', () => {
      delimiterOpt = delimSel.value as DelimiterOption
      page = 0
      reparse()
      renderTable()
      renderRail()
    })
    delimSelEl = delimSel

    const hdrBtn = h('button', 'ed-tb-btn', t('modes.preview.csv.header'))
    hdrBtn.type = 'button'
    hdrBtn.title = t('modes.preview.csv.headerTooltip')
    hdrBtn.setAttribute('aria-pressed', String(hasHeader))
    hdrBtn.addEventListener('click', () => toggleHeaderRow())
    headerBtnEl = hdrBtn

    const statsBtn = h('button', 'ed-tb-btn ed-tb-icon')
    statsBtn.type = 'button'
    statsBtn.title = t('modes.preview.csv.toggleStatsTooltip')
    statsBtn.setAttribute('aria-label', t('modes.preview.csv.toggleStats'))
    statsBtn.setAttribute('aria-pressed', String(railOpen))
    statsBtn.append(svgIcon('info', 'ed-tb-ic'))
    statsBtn.addEventListener('click', () => toggleRail())
    railBtnEl = statsBtn

    toolbar.append(delimSel, hdrBtn, statsBtn)
  }

  const instance: EditorModeInstance = {
    modeId: 'csv-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots

      const root = h('div', 'pv-root pv-csv-root')
      root.tabIndex = 0
      rootEl = root

      // Top filter strip
      const bar = h('div', 'pv-bar')
      const searchWrap = h('div', 'pv-input-wrap')
      searchWrap.style.flex = '1 1 200px'
      searchWrap.style.maxWidth = '360px'
      const searchInp = document.createElement('input')
      searchInp.type = 'search'
      searchInp.placeholder = t('modes.preview.csv.filterPlaceholder')
      searchInp.value = filter
      searchInp.setAttribute('data-own-keys', '1')
      searchInp.addEventListener('input', () => {
        if (filterTimer != null) window.clearTimeout(filterTimer)
        filterTimer = window.setTimeout(() => {
          filterTimer = null
          filter = searchInp.value
          page = 0
          rebuildViewRows()
          renderTable()
        }, 100)
      })
      filterInputEl = searchInp
      searchWrap.append(svgIcon('search', 'pv-ic-xs'), searchInp)

      const badge = h('span', 'pv-badge', '')
      matchBadgeEl = badge

      bar.append(searchWrap, badge)

      // Table body
      const wrap = h('div', 'pv-table-wrap')
      const tbl = h('table', 'pv-table')
      wrap.append(tbl)
      tableWrapEl = wrap
      tableEl = tbl

      // Pagination footer
      const footer = h('div', 'pv-footer')
      const info = h('span', '', '')
      pageInfoEl = info
      const nav = h('div', 'pv-sql-actions')
      const prev = h('button', 'pv-btn', t('modes.preview.csv.pagePrev'))
      prev.type = 'button'
      prev.addEventListener('click', () => {
        if (page > 0) {
          page--
          renderTable()
          wrap.scrollTop = 0
        }
      })
      const next = h('button', 'pv-btn', t('common.next'))
      next.type = 'button'
      next.addEventListener('click', () => {
        const maxPage = Math.max(0, Math.ceil(viewRows.length / PAGE_SIZE) - 1)
        if (page < maxPage) {
          page++
          renderTable()
          wrap.scrollTop = 0
        }
      })
      prevBtnEl = prev
      nextBtnEl = next
      nav.append(prev, next)
      footer.append(info, nav)

      root.append(bar, wrap, footer)
      host.replaceChildren(root)

      reparse()
      renderToolbar(nextSlots.toolbar)
      renderTable()
      renderRail()
    },

    unmount(): void {
      if (filterTimer != null) {
        window.clearTimeout(filterTimer)
        filterTimer = null
      }
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      tableWrapEl = null
      tableEl = null
      filterInputEl = null
      matchBadgeEl = null
      pageInfoEl = null
      prevBtnEl = null
      nextBtnEl = null
      railBtnEl = null
      headerBtnEl = null
      delimSelEl = null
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
        delimiterOpt,
        hasHeader,
        filter,
        sortCol,
        sortDir,
        page,
        railOpen
      } satisfies StashedCsvState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedCsvState>
      const prevDelimiter = delimiterOpt
      const prevHasHeader = hasHeader
      if (s.delimiterOpt === 'auto' || s.delimiterOpt === ',' || s.delimiterOpt === '\t' || s.delimiterOpt === ';') {
        delimiterOpt = s.delimiterOpt
      }
      if (typeof s.hasHeader === 'boolean') hasHeader = s.hasHeader
      if (typeof s.filter === 'string') filter = s.filter
      if (typeof s.sortCol === 'number') sortCol = s.sortCol
      if (s.sortDir === 'none' || s.sortDir === 'asc' || s.sortDir === 'desc') sortDir = s.sortDir
      if (typeof s.page === 'number' && s.page >= 0) page = s.page
      if (typeof s.railOpen === 'boolean') railOpen = s.railOpen

      if (filterInputEl) filterInputEl.value = filter
      if (delimSelEl) delimSelEl.value = delimiterOpt
      if (headerBtnEl) headerBtnEl.setAttribute('aria-pressed', String(hasHeader))
      if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
      if (delimiterOpt !== prevDelimiter || hasHeader !== prevHasHeader || headers.length === 0) {
        reparse()
      } else {
        rebuildViewRows()
      }
      renderTable()
      renderRail()
    },

    getText(): string {
      return currentText
    },

    applyExternalChange(text: string): void {
      currentText = text
      doc.text = text
      doc.savedText = text
      doc.size = text.length
      reparse()
      renderTable()
      renderRail()
    },

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      if (nextDoc.text != null) currentText = nextDoc.text
      reparse()
      renderTable()
      renderRail()
    },

    markSaved(text: string): void {
      currentText = text
      doc.savedText = text
    },

    focus(): void {
      filterInputEl?.focus()
    },

    goto(line: number): void {
      if (line <= 0) return
      const dataIdx = hasHeader ? Math.max(0, line - 2) : Math.max(0, line - 1)
      const targetPage = Math.floor(dataIdx / PAGE_SIZE)
      const maxPage = Math.max(0, Math.ceil(viewRows.length / PAGE_SIZE) - 1)
      page = Math.min(targetPage, maxPage)
      renderTable()
    },

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      const category = t('modes.preview.csv.category')
      return [
        { id: 'csv.focusFilter', label: t('modes.preview.csv.cmdFocusFilter'), category, shortcut: 'Mod+F', run: () => filterInputEl?.focus() },
        { id: 'csv.toggleStats', label: t('modes.preview.csv.cmdToggleStats'), category, run: () => toggleRail() },
        { id: 'csv.toggleHeader', label: t('modes.preview.csv.cmdToggleHeader'), category, run: () => toggleHeaderRow() }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.find' && filterInputEl) {
        filterInputEl.focus()
        filterInputEl.select()
        return true
      }
      return false
    },

    refreshLocale(): void {
      if (!slots) return
      if (filterInputEl) filterInputEl.placeholder = t('modes.preview.csv.filterPlaceholder')
      if (prevBtnEl) prevBtnEl.textContent = t('modes.preview.csv.pagePrev')
      if (nextBtnEl) nextBtnEl.textContent = t('common.next')
      renderToolbar(slots.toolbar)
      renderTable()
      renderRail()
      ctx.onCommandsChange()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      dataRows = []
      viewRows = []
      colStats = []
    }
  }

  return instance
}
