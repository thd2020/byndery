// In-place SQLite Database Inspector Mode.
// Collapsible Schema Rail (open by default) listing Tables, Views, Indexes,
// Triggers, and DDL preview; read-only SQL Query bar with Ctrl+Enter execution,
// sortable result table with NULL/BLOB styling, and Prev/Next pagination.

import type { SqliteObject, SqliteOverview, SqliteQueryResult } from '../../../../../shared/api'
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

const PAGE_SIZES = [100, 200, 500]

type SortDir = 'none' | 'asc' | 'desc'

interface StashedSqliteState {
  railOpen: boolean
  selectedObjectName: string | null
  sqlText: string
  limit: number
  offset: number
}

function formatOptionalBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  return formatBytes(bytes)
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function defaultSelectFor(tableName: string): string {
  return `SELECT * FROM ${quoteIdent(tableName)}`
}

function isBlobMarker(val: string): boolean {
  return (
    /^<BLOB\b[^>]*>$/i.test(val) ||
    /^\[BLOB\b[^\]]*\]$/i.test(val) ||
    /^BLOB\s*\(\d+\s*(?:B|bytes?)\)$/i.test(val)
  )
}

export function createSqlitePreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let loadSeq = 0
  let querySeq = 0

  let railOpen = true
  let overview: SqliteOverview | null = null
  let inspectError: string | null = null
  let selectedObj: SqliteObject | null = null
  let activeTableName: string | null = null
  let sqlText = ''
  let limit = 200
  let offset = 0
  let result: SqliteQueryResult | null = null
  let queryError: string | null = null
  let loadingOverview = false
  let loadingQuery = false
  let sortCol = -1
  let sortDir: SortDir = 'none'

  // Mounted DOM
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let sqlInputEl: HTMLTextAreaElement | null = null
  let elapsedBadgeEl: HTMLSpanElement | null = null
  let errorBannerEl: HTMLDivElement | null = null
  let tableWrapEl: HTMLDivElement | null = null
  let pageInfoEl: HTMLSpanElement | null = null
  let prevBtnEl: HTMLButtonElement | null = null
  let nextBtnEl: HTMLButtonElement | null = null
  let railBtnEl: HTMLButtonElement | null = null
  let limitSelEl: HTMLSelectElement | null = null
  let runBtnEl: HTMLButtonElement | null = null
  let runBtnLabelEl: HTMLSpanElement | null = null
  let resetBtnEl: HTMLButtonElement | null = null

  async function loadOverview(preserveQuery = false): Promise<void> {
    const seq = ++loadSeq
    loadingOverview = true
    inspectError = null
    renderBodyState()

    try {
      const ov = await api.fs.inspectSqlite(doc.path)
      if (seq !== loadSeq || disposed) return
      overview = ov
      loadingOverview = false

      const tables = ov.objects.filter((o) => o.kind === 'table' || o.kind === 'view')
      if (!preserveQuery || !selectedObj) {
        const match = selectedObj ? ov.objects.find((o) => o.name === selectedObj?.name && o.kind === selectedObj?.kind) : null
        selectedObj = match ?? tables[0] ?? ov.objects[0] ?? null
      } else {
        selectedObj = ov.objects.find((o) => o.name === selectedObj?.name && o.kind === selectedObj?.kind) ?? tables[0] ?? null
      }

      if (!activeTableName && selectedObj && (selectedObj.kind === 'table' || selectedObj.kind === 'view')) {
        activeTableName = selectedObj.name
      }

      if (!preserveQuery || !sqlText.trim()) {
        if (selectedObj && (selectedObj.kind === 'table' || selectedObj.kind === 'view')) {
          activeTableName = selectedObj.name
          sqlText = defaultSelectFor(selectedObj.name)
          if (sqlInputEl) sqlInputEl.value = sqlText
          offset = 0
        }
      }

      renderRail()
      updateStatus()

      if (sqlText.trim()) {
        void runQuery(offset)
      } else {
        renderBodyState()
      }
    } catch (err) {
      if (seq !== loadSeq || disposed) return
      loadingOverview = false
      inspectError = String(err)
      overview = null
      renderRail()
      renderBodyState()
      updateStatus()
    }
  }

  async function runQuery(nextOffset: number): Promise<void> {
    const sql = (sqlInputEl ? sqlInputEl.value : sqlText).trim()
    sqlText = sql
    if (!sql) {
      result = null
      queryError = null
      renderBodyState()
      return
    }

    const seq = ++querySeq
    offset = Math.max(0, nextOffset)
    loadingQuery = true
    queryError = null
    sortCol = -1
    sortDir = 'none'
    if (runBtnEl) runBtnEl.disabled = true
    renderErrorBanner()

    try {
      const res = await api.fs.querySqlite(doc.path, sql, limit, offset)
      if (seq !== querySeq || disposed) return
      result = res
      loadingQuery = false
      if (runBtnEl) runBtnEl.disabled = false
      renderBodyState()
    } catch (err) {
      if (seq !== querySeq || disposed) return
      loadingQuery = false
      queryError = String(err)
      if (runBtnEl) runBtnEl.disabled = false
      renderErrorBanner()
      renderBodyState()
    }
  }

  function resetQuery(): void {
    const firstTable =
      activeTableName ??
      overview?.objects.find((o) => o.kind === 'table' || o.kind === 'view')?.name ??
      null
    if (!firstTable) return
    sqlText = defaultSelectFor(firstTable)
    if (sqlInputEl) sqlInputEl.value = sqlText
    void runQuery(0)
  }

  function selectObject(obj: SqliteObject): void {
    selectedObj = obj
    if (obj.kind === 'table' || obj.kind === 'view') {
      activeTableName = obj.name
      sqlText = defaultSelectFor(obj.name)
      if (sqlInputEl) sqlInputEl.value = sqlText
      void runQuery(0)
    }
    renderRail()
  }

  function renderErrorBanner(): void {
    if (!errorBannerEl) return
    const msg = inspectError || queryError
    if (!msg) {
      errorBannerEl.hidden = true
      errorBannerEl.replaceChildren()
      return
    }
    errorBannerEl.hidden = false
    errorBannerEl.replaceChildren(svgIcon('alertCircle', 'pv-ic'), h('span', '', msg))
  }

  function renderBodyState(): void {
    renderErrorBanner()
    if (!tableWrapEl) return

    if (loadingOverview) {
      tableWrapEl.replaceChildren(h('div', 'pv-center-state', t('modes.preview.sqlite.inspecting')))
      updateFooter()
      return
    }

    if (inspectError) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon('alertCircle'),
        h('div', 'pv-center-title', t('modes.preview.sqlite.openErrorTitle')),
        h('div', 'pv-center-sub', inspectError)
      )
      tableWrapEl.replaceChildren(box)
      updateFooter()
      return
    }

    if (loadingQuery && !result) {
      tableWrapEl.replaceChildren(h('div', 'pv-center-state', t('modes.preview.sqlite.runningQuery')))
      updateFooter()
      return
    }

    if (!result) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon('fileDb'),
        h(
          'div',
          'pv-center-title',
          overview && overview.objects.length === 0
            ? t('modes.preview.sqlite.emptyDatabase')
            : t('modes.preview.sqlite.selectTableTitle')
        ),
        h('div', 'pv-center-sub', t('modes.preview.sqlite.selectTableHint'))
      )
      tableWrapEl.replaceChildren(box)
      updateFooter()
      return
    }

    if (result.columns.length === 0) {
      tableWrapEl.replaceChildren(h('div', 'pv-center-state', t('modes.preview.sqlite.noColumns')))
      updateFooter()
      return
    }

    let rows = result.rows
    if (sortCol >= 0 && sortDir !== 'none') {
      const col = sortCol
      const mul = sortDir === 'asc' ? 1 : -1
      rows = rows.slice().sort((a, b) => {
        const av = a[col]
        const bv = b[col]
        if (av == null && bv == null) return 0
        if (av == null) return 1
        if (bv == null) return -1
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * mul
        return String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' }) * mul
      })
    }

    const tbl = h('table', 'pv-table')
    const thead = document.createElement('thead')
    const htr = document.createElement('tr')
    htr.append(h('th', 'is-row-num', '#'))

    for (let c = 0; c < result.columns.length; c++) {
      const colName = result.columns[c]
      const th = h('th', 'is-sortable')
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
        renderBodyState()
      })
      htr.append(th)
    }
    thead.append(htr)

    const tbody = document.createElement('tbody')
    const frag = document.createDocumentFragment()
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]
      const tr = document.createElement('tr')
      tr.append(h('td', 'is-row-num', String(offset + r + 1)))
      for (let c = 0; c < result.columns.length; c++) {
        const val = row[c]
        const td = h('td', 'is-copyable')
        let copyStr = ''
        if (val === null || val === undefined) {
          td.append(h('span', 'pv-sql-null', 'NULL'))
          copyStr = 'NULL'
          td.title = t('modes.preview.sqlite.nullCopyTooltip')
        } else if (typeof val === 'boolean') {
          td.append(h('span', 'pv-sql-bool', String(val)))
          copyStr = String(val)
          td.title = copyStr
        } else if (typeof val === 'number') {
          td.classList.add('is-num')
          copyStr = String(val)
          td.textContent = copyStr
          td.title = t('modes.preview.sqlite.valueCopyTooltip', { value: copyStr })
        } else {
          const str = String(val)
          copyStr = str
          if (isBlobMarker(str)) {
            td.append(h('span', 'pv-sql-blob', str))
          } else {
            td.textContent = str
          }
          td.title = str
            ? t('modes.preview.sqlite.stringCopyTooltip', { value: str })
            : t('modes.preview.sqlite.emptyString')
        }

        td.addEventListener('click', () => {
          api.clipboard.write(copyStr)
          td.classList.add('is-copied')
          window.setTimeout(() => td.classList.remove('is-copied'), 420)
          ctx.notify(t('modes.preview.sqlite.copiedCell'), 'info')
        })
        tr.append(td)
      }
      frag.append(tr)
    }
    tbody.append(frag)

    if (rows.length === 0) {
      const emptyTr = document.createElement('tr')
      const emptyTd = document.createElement('td')
      emptyTd.colSpan = result.columns.length + 1
      emptyTd.style.textAlign = 'center'
      emptyTd.style.padding = '20px'
      emptyTd.style.color = 'var(--text-3)'
      emptyTd.textContent = t('modes.preview.sqlite.zeroRows')
      emptyTr.append(emptyTd)
      tbody.append(emptyTr)
    }

    tbl.replaceChildren(thead, tbody)
    tableWrapEl.replaceChildren(tbl)
    updateFooter()
  }

  function updateFooter(): void {
    if (elapsedBadgeEl) {
      if (result) {
        elapsedBadgeEl.textContent = t('modes.preview.sqlite.elapsedMs', {
          ms: formatNumber(result.elapsedMs, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
        })
        elapsedBadgeEl.hidden = false
      } else {
        elapsedBadgeEl.hidden = true
      }
    }

    const rowCount = result?.rows.length ?? 0
    const total = result?.totalRows ?? null
    const hasMore = !!result && (result.truncated || (total != null && offset + rowCount < total))

    if (pageInfoEl) {
      if (!result) {
        pageInfoEl.textContent = t('modes.preview.sqlite.readyReadOnly')
      } else {
        const start = rowCount === 0 ? 0 : offset + 1
        const end = offset + rowCount
        if (total != null) {
          pageInfoEl.textContent = t('modes.preview.sqlite.rowsRangeOfTotal', { start, end, total })
        } else if (result.truncated) {
          pageInfoEl.textContent = t('modes.preview.sqlite.rowsRangeMore', { start, end })
        } else {
          pageInfoEl.textContent = t('modes.preview.sqlite.rowsRange', { start, end })
        }
      }
    }
    if (prevBtnEl) prevBtnEl.disabled = offset <= 0 || loadingQuery
    if (nextBtnEl) nextBtnEl.disabled = !hasMore || loadingQuery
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
    title.append(svgIcon('fileDb', 'pv-ic'), h('span', '', t('modes.preview.sqlite.schemaTitle')))
    const acts = h('div', 'pv-sql-actions')
    const refBtn = h('button', 'pv-icon-btn')
    refBtn.type = 'button'
    refBtn.title = t('modes.preview.sqlite.refreshSchema')
    refBtn.append(svgIcon('refresh', 'pv-ic-xs'))
    refBtn.addEventListener('click', () => void loadOverview(true))
    const closeBtn = h('button', 'pv-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('modes.preview.sqlite.hideSchemaRail')
    closeBtn.append(svgIcon('close', 'pv-ic-xs'))
    closeBtn.addEventListener('click', () => toggleRail())
    acts.append(refBtn, closeBtn)
    head.append(title, acts)

    const body = h('div', 'pv-rail-body')
    if (!overview) {
      body.append(
        h(
          'div',
          'pv-eyedrop-hint',
          loadingOverview ? t('modes.preview.sqlite.loadingSchema') : t('modes.preview.sqlite.noSchema')
        )
      )
    } else {
      const groups: { kind: SqliteObject['kind']; title: string }[] = [
        { kind: 'table', title: t('modes.preview.sqlite.groupTables') },
        { kind: 'view', title: t('modes.preview.sqlite.groupViews') },
        { kind: 'index', title: t('modes.preview.sqlite.groupIndexes') },
        { kind: 'trigger', title: t('modes.preview.sqlite.groupTriggers') }
      ]

      for (const grp of groups) {
        const items = overview.objects.filter((o) => o.kind === grp.kind)
        if (items.length === 0) continue
        const sec = h('div', 'pv-rail-section')
        const st = h('div', 'pv-rail-section-title')
        st.append(h('span', '', grp.title), h('span', 'pv-badge', formatNumber(items.length)))
        sec.append(st)

        for (const obj of items) {
          const btn = h('button', 'pv-schema-item')
          btn.type = 'button'
          if (selectedObj && selectedObj.name === obj.name && selectedObj.kind === obj.kind) {
            btn.classList.add('is-active')
          }
          btn.title =
            obj.kind === 'table' || obj.kind === 'view'
              ? t('modes.preview.sqlite.browseObjectTooltip', { name: obj.name })
              : t('modes.preview.sqlite.inspectDdlTooltip', { name: obj.name })
          btn.append(h('span', 'pv-schema-name', obj.name))
          if (obj.rowCount != null) {
            btn.append(h('span', 'pv-badge', formatNumber(obj.rowCount)))
          }
          btn.addEventListener('click', () => selectObject(obj))
          sec.append(btn)
        }
        body.append(sec)
      }

      if (overview.objects.length === 0) {
        body.append(h('div', 'pv-eyedrop-hint', t('modes.preview.sqlite.noObjects')))
      }
    }

    panel.append(head, body)

    // DDL Preview box
    if (selectedObj?.sql) {
      const ddlBox = h('div', 'pv-ddl-box')
      const ddlHead = h('div', 'pv-rail-section-title')
      ddlHead.append(h('span', '', t('modes.preview.sqlite.ddlHeading', { name: selectedObj.name })))
      const copyBtn = h('button', 'pv-icon-btn')
      copyBtn.type = 'button'
      copyBtn.title = t('modes.preview.sqlite.copyDdl')
      copyBtn.append(svgIcon('copy', 'pv-ic-xs'))
      const ddlText = selectedObj.sql
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(ddlText)
        ctx.notify(t('modes.preview.sqlite.copiedDdl'), 'info')
      })
      ddlHead.append(copyBtn)
      const pre = h('pre', 'pv-ddl-code', ddlText)
      ddlBox.append(ddlHead, pre)
      panel.append(ddlBox)
    }

    rail.append(panel)
  }

  function toggleRail(): void {
    railOpen = !railOpen
    renderRail()
    if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const schemaBtn = h('button', 'ed-tb-btn ed-tb-icon')
    schemaBtn.type = 'button'
    const toggleSchemaLabel = t('modes.preview.sqlite.toggleSchemaRail')
    schemaBtn.title = toggleSchemaLabel
    schemaBtn.setAttribute('aria-label', toggleSchemaLabel)
    schemaBtn.setAttribute('aria-pressed', String(railOpen))
    schemaBtn.append(svgIcon('sidebar', 'ed-tb-ic'))
    schemaBtn.addEventListener('click', () => toggleRail())
    railBtnEl = schemaBtn

    const refBtn = h('button', 'ed-tb-btn ed-tb-icon')
    refBtn.type = 'button'
    const reloadDbLabel = t('modes.preview.sqlite.reloadDatabase')
    refBtn.title = reloadDbLabel
    refBtn.setAttribute('aria-label', reloadDbLabel)
    refBtn.append(svgIcon('refresh', 'ed-tb-ic'))
    refBtn.addEventListener('click', () => void loadOverview(true))

    const extBtn = h('button', 'ed-tb-btn ed-tb-icon')
    extBtn.type = 'button'
    const openExtLabel = t('modes.preview.sqlite.openExternally')
    extBtn.title = openExtLabel
    extBtn.setAttribute('aria-label', openExtLabel)
    extBtn.append(svgIcon('external', 'ed-tb-ic'))
    extBtn.addEventListener('click', () => ctx.openExternal(doc.path))

    toolbar.append(schemaBtn, refBtn, extBtn)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    items.append(h('span', 'ed-status-item ed-status-lang', t('modes.preview.sqlite.statusEngine')))
    if (overview) {
      const tableCount = overview.objects.filter((o) => o.kind === 'table').length
      items.append(
        h('span', 'ed-status-item', t('modes.preview.sqlite.tablesCount', { count: tableCount })),
        h('span', 'ed-status-item', t('modes.preview.sqlite.pageSizeBytes', { size: overview.pageSize })),
        h('span', 'ed-status-item', overview.journalMode)
      )
    }
    items.append(h('span', 'ed-status-item', formatOptionalBytes(doc.size ?? doc.probe?.size)))
    slots.status.replaceChildren(items)
  }

  function syncStaticChromeLocale(): void {
    if (sqlInputEl) sqlInputEl.placeholder = t('modes.preview.sqlite.queryPlaceholder')
    if (runBtnEl) runBtnEl.title = t('modes.preview.sqlite.runQueryTooltip')
    if (runBtnLabelEl) runBtnLabelEl.textContent = t('modes.preview.sqlite.run')
    if (resetBtnEl) {
      resetBtnEl.textContent = t('common.reset')
      resetBtnEl.title = t('modes.preview.sqlite.resetQueryTooltip')
    }
    if (limitSelEl) {
      limitSelEl.title = t('modes.preview.sqlite.rowsPerPageTooltip')
      for (let i = 0; i < limitSelEl.options.length; i++) {
        const opt = limitSelEl.options[i]
        const sz = Number(opt.value)
        opt.textContent = t('modes.preview.sqlite.limitOption', { count: sz })
      }
    }
    if (prevBtnEl) prevBtnEl.textContent = t('modes.preview.sqlite.prev')
    if (nextBtnEl) nextBtnEl.textContent = t('common.next')
  }

  const instance: EditorModeInstance = {
    modeId: 'sqlite-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots

      const root = h('div', 'pv-root pv-sqlite-root')
      rootEl = root

      // SQL Query Bar
      const sqlBar = h('div', 'pv-sql-bar')
      const ta = h('textarea', 'pv-sql-input')
      ta.rows = 2
      ta.spellcheck = false
      ta.value = sqlText
      ta.setAttribute('data-own-keys', '1')
      ta.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault()
          void runQuery(0)
        }
      })
      sqlInputEl = ta

      const acts = h('div', 'pv-sql-actions')
      const runBtn = h('button', 'pv-btn pv-btn-primary')
      runBtn.type = 'button'
      const runLabel = h('span', '', '')
      runBtn.append(svgIcon('play', 'pv-ic-xs'), runLabel)
      runBtn.addEventListener('click', () => void runQuery(0))
      runBtnEl = runBtn
      runBtnLabelEl = runLabel

      const resetBtn = h('button', 'pv-btn', '')
      resetBtn.type = 'button'
      resetBtn.addEventListener('click', () => resetQuery())
      resetBtnEl = resetBtn

      const limitSel = h('select', 'pv-select')
      limitSel.setAttribute('data-own-keys', '1')
      for (const sz of PAGE_SIZES) {
        const opt = document.createElement('option')
        opt.value = String(sz)
        if (sz === limit) opt.selected = true
        limitSel.append(opt)
      }
      limitSel.addEventListener('change', () => {
        limit = Number(limitSel.value) || 200
        void runQuery(0)
      })
      limitSelEl = limitSel

      const elapsed = h('span', 'pv-badge pv-badge-ok', '')
      elapsed.hidden = true
      elapsedBadgeEl = elapsed

      acts.append(runBtn, resetBtn, limitSel, h('span', 'pv-bar-spacer'), elapsed)
      sqlBar.append(ta, acts)

      // Error banner
      const errBanner = h('div', 'pv-error-banner')
      errBanner.hidden = true
      errorBannerEl = errBanner

      // Results table wrapper
      const wrap = h('div', 'pv-table-wrap')
      tableWrapEl = wrap

      // Pagination footer
      const footer = h('div', 'pv-footer')
      const info = h('span', '', t('modes.preview.sqlite.readyReadOnly'))
      pageInfoEl = info
      const nav = h('div', 'pv-sql-actions')
      const prev = h('button', 'pv-btn', '')
      prev.type = 'button'
      prev.disabled = true
      prev.addEventListener('click', () => {
        if (offset > 0) void runQuery(Math.max(0, offset - limit))
      })
      const next = h('button', 'pv-btn', '')
      next.type = 'button'
      next.disabled = true
      next.addEventListener('click', () => void runQuery(offset + limit))
      prevBtnEl = prev
      nextBtnEl = next
      nav.append(prev, next)
      footer.append(info, nav)

      syncStaticChromeLocale()

      root.append(sqlBar, errBanner, wrap, footer)
      host.replaceChildren(root)

      renderToolbar(nextSlots.toolbar)
      renderRail()
      updateStatus()
      void loadOverview(!!sqlText.trim())
    },

    unmount(): void {
      loadSeq++
      querySeq++
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      sqlInputEl = null
      elapsedBadgeEl = null
      errorBannerEl = null
      tableWrapEl = null
      pageInfoEl = null
      prevBtnEl = null
      nextBtnEl = null
      railBtnEl = null
      limitSelEl = null
      runBtnEl = null
      runBtnLabelEl = null
      resetBtnEl = null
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
        railOpen,
        selectedObjectName: selectedObj?.name ?? null,
        sqlText: sqlInputEl ? sqlInputEl.value : sqlText,
        limit,
        offset
      } satisfies StashedSqliteState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedSqliteState>
      if (typeof s.railOpen === 'boolean') railOpen = s.railOpen
      if (typeof s.sqlText === 'string') sqlText = s.sqlText
      if (typeof s.limit === 'number' && s.limit > 0) limit = s.limit
      if (typeof s.offset === 'number' && s.offset >= 0) offset = s.offset
      if (s.selectedObjectName && overview) {
        selectedObj = overview.objects.find((o) => o.name === s.selectedObjectName) ?? selectedObj
      }
      if (sqlInputEl) sqlInputEl.value = sqlText
      if (limitSelEl) limitSelEl.value = String(limit)
      if (railBtnEl) railBtnEl.setAttribute('aria-pressed', String(railOpen))
      renderRail()
    },

    getText(): string {
      return ''
    },

    applyExternalChange(): void {},

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      void loadOverview(true)
    },

    markSaved(): void {},

    focus(): void {
      sqlInputEl?.focus()
    },

    goto(): void {},

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      const category = t('modes.preview.sqlite.commandCategory')
      return [
        { id: 'sqlite.run', label: t('modes.preview.sqlite.cmdRun'), category, shortcut: 'Mod+Enter', run: () => void runQuery(0) },
        { id: 'sqlite.reset', label: t('modes.preview.sqlite.cmdReset'), category, run: () => resetQuery() },
        { id: 'sqlite.toggleSchema', label: t('modes.preview.sqlite.cmdToggleSchema'), category, run: () => toggleRail() },
        { id: 'sqlite.reload', label: t('modes.preview.sqlite.cmdReload'), category, run: () => void loadOverview(true) }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    refreshLocale(): void {
      syncStaticChromeLocale()
      if (slots) renderToolbar(slots.toolbar)
      renderRail()
      renderBodyState()
      updateStatus()
      if (slots) ctx.onCommandsChange()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      overview = null
      result = null
    }
  }

  return instance
}
