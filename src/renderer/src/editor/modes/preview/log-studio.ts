// Interactive Log Studio Mode (`.log`, `.out`, `.err`, `.trace`, `.syslog`, `.jsonl`, `.ndjson`).
// Parses Chromium/glog, Windows CBS/DISM/MSI/SetupAPI, Python/Java/Rust/Go/Serilog,
// Syslog/RFC5424, Apache/Nginx, compiler diagnostics, and JSONL/NDJSON with smart
// non-zero severity filtering, case/regex/invert search, stack/continuation grouping,
// and instant `Studio | Source` switching.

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
import { createCodeMode } from '../code'
import {
  parseLogDocument,
  type LogLevel,
  type ParsedLogDocument,
  type ParsedLogEntry
} from './format-parsers'

export { parseLogDocument, type LogLevel, type ParsedLogDocument, type ParsedLogEntry }

const MAX_RENDER_ENTRIES = 1500

interface StashedLogState {
  viewMode: 'studio' | 'source'
  activeLevels: LogLevel[]
  query: string
  matchCase: boolean
  useRegex: boolean
  invertMatch: boolean
  wrapLines: boolean
  scrollTop: number
}

const ALL_LEVELS: readonly LogLevel[] = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'other']

function levelFilterLabel(level: LogLevel): string {
  switch (level) {
    case 'fatal': return t('modes.preview.log.levelFatal')
    case 'error': return t('modes.preview.log.levelError')
    case 'warn': return t('modes.preview.log.levelWarn')
    case 'info': return t('modes.preview.log.levelInfo')
    case 'debug': return t('modes.preview.log.levelDebug')
    case 'trace': return t('modes.preview.log.levelTrace')
    case 'other': return t('modes.preview.log.levelOther')
  }
}

function levelRowLabel(level: LogLevel): string {
  switch (level) {
    case 'fatal': return 'FATAL'
    case 'error': return 'ERROR'
    case 'warn': return 'WARN'
    case 'info': return 'INFO'
    case 'debug': return 'DEBUG'
    case 'trace': return 'TRACE'
    case 'other': return t('modes.preview.log.levelOtherTag')
  }
}

function decodeLargeBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

export function createLogStudioMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let viewMode: 'studio' | 'source' = 'studio'
  let activeLevels = new Set<LogLevel>(ALL_LEVELS)
  let query = ''
  let matchCase = false
  let useRegex = false
  let invertMatch = false
  let wrapLines = true
  let scrollTop = 0
  let currentErrorIdx = -1
  let regexInvalid = false
  let expandedEntries = new Set<number>()
  let largeTailInfo: { totalSize: number; tailLength: number } | null = null
  let largeTailError: string | null = null
  let loadedText = doc.text ?? ''
  let parsed: ParsedLogDocument = parseLogDocument(loadedText)
  let filtered: ParsedLogEntry[] = parsed.entries

  // Embedded CodeMirror source mode (created lazily on switch to Raw Source)
  let sourceMode: EditorModeInstance | null = null
  let currentSettings: EditorSettings = ctx.settings()
  let currentDark = ctx.isDark()

  // Mounted DOM
  let hostEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let listEl: HTMLDivElement | null = null
  let searchWrapEl: HTMLDivElement | null = null
  let searchInputEl: HTMLInputElement | null = null
  let caseBtnEl: HTMLButtonElement | null = null
  let regexBtnEl: HTMLButtonElement | null = null
  let invertBtnEl: HTMLButtonElement | null = null
  let countReadoutEl: HTMLSpanElement | null = null
  let filterRowEl: HTMLDivElement | null = null
  let filtersWrapEl: HTMLDivElement | null = null
  let sparkWrapEl: HTMLDivElement | null = null
  let noticeEl: HTMLDivElement | null = null
  let backBtnEl: HTMLButtonElement | null = null
  let rowEls = new Map<number, HTMLDivElement>()

  function hasErrors(): boolean {
    return parsed.counts.fatal + parsed.counts.error > 0
  }

  function recomputeParsed(): void {
    parsed = parseLogDocument(loadedText)
    recomputeFiltered()
  }

  function recomputeFiltered(): void {
    const q = query.trim()
    let re: RegExp | null = null
    regexInvalid = false
    if (q && useRegex) {
      try {
        re = new RegExp(q, matchCase ? '' : 'i')
      } catch {
        regexInvalid = true
      }
    }
    if (searchWrapEl) {
      searchWrapEl.classList.toggle('is-invalid', regexInvalid)
    }
    const needle = matchCase ? q : q.toLowerCase()

    filtered = parsed.entries.filter((entry) => {
      if (!activeLevels.has(entry.level)) return false
      if (!q || regexInvalid) return true
      const haystack =
        entry.stackLines.length > 0 ? `${entry.raw}\n${entry.stackLines.join('\n')}` : entry.raw
      const matched = re
        ? re.test(haystack)
        : (matchCase ? haystack : haystack.toLowerCase()).includes(needle)
      return invertMatch ? !matched : matched
    })
  }

  async function loadLargeBinaryTailIfNeeded(): Promise<void> {
    if (doc.kind !== 'binary' || doc.text != null) return
    const totalSize = doc.size ?? doc.probe?.size ?? 0
    const tailBytes = 256 * 1024
    const startOffset = Math.max(0, totalSize - tailBytes)
    try {
      const slice = await api.fs.readHex(
        doc.path,
        startOffset,
        Math.min(tailBytes, totalSize || tailBytes),
        false
      )
      if (disposed) return
      const text = decodeLargeBytes(new Uint8Array(slice.bytes))
      const firstNl = startOffset > 0 ? text.indexOf('\n') : -1
      loadedText = firstNl >= 0 ? text.slice(firstNl + 1) : text
      largeTailError = null
      largeTailInfo =
        startOffset > 0 ? { totalSize, tailLength: slice.bytes.length } : null
      recomputeParsed()
      if (viewMode === 'studio' && slots) {
        renderToolbar(slots.toolbar)
        renderNotice()
        renderFilters()
        renderSparkline()
        renderRows()
        updateStatus()
      }
    } catch (err) {
      largeTailInfo = null
      largeTailError = String(err)
      renderNotice()
    }
  }

  function renderNotice(): void {
    if (!noticeEl) return
    if (largeTailError) {
      noticeEl.hidden = false
      noticeEl.textContent = t('modes.preview.log.tailReadError', { error: largeTailError })
      return
    }
    if (!largeTailInfo) {
      noticeEl.hidden = true
      noticeEl.textContent = ''
      return
    }
    noticeEl.hidden = false
    noticeEl.textContent = t('modes.preview.log.largeTailNotice', {
      total: formatBytes(largeTailInfo.totalSize),
      tail: formatBytes(largeTailInfo.tailLength)
    })
  }

  function renderFilters(): void {
    if (!filtersWrapEl || !filterRowEl) return
    filtersWrapEl.replaceChildren()

    const presentLevels = ALL_LEVELS.filter((lvl) => parsed.counts[lvl] > 0)
    if (presentLevels.length === 0) {
      filterRowEl.hidden = true
      return
    }
    filterRowEl.hidden = false

    const allSelected = presentLevels.every((lvl) => activeLevels.has(lvl))
    const allBtn = h('button', `pv-log-filter pv-log-filter-all${allSelected ? ' is-active' : ''}`)
    allBtn.type = 'button'
    allBtn.setAttribute('aria-pressed', String(allSelected))
    allBtn.title = t('modes.preview.log.showAllLevelsTooltip')
    allBtn.append(
      h('span', 'pv-log-filter-lbl', t('modes.preview.log.filterAll')),
      h('span', 'pv-log-filter-cnt', formatNumber(parsed.entries.length))
    )
    allBtn.addEventListener('click', () => {
      activeLevels = new Set(ALL_LEVELS)
      recomputeFiltered()
      renderFilters()
      renderRows()
      updateStatus()
    })
    filtersWrapEl.append(allBtn)

    // Smart severity filter strip: ONLY show levels with count > 0 (zero empty bubbles!)
    for (const lvl of presentLevels) {
      const cnt = parsed.counts[lvl]
      const on = activeLevels.has(lvl)
      const lvlLabel = levelFilterLabel(lvl)
      const btn = h(
        'button',
        `pv-log-filter pv-log-filter-${lvl}${on && !allSelected ? ' is-active' : on ? ' is-included' : ''}`
      )
      btn.type = 'button'
      btn.setAttribute('aria-pressed', String(on))
      btn.title = t('modes.preview.log.filterLevelTooltip', { level: lvlLabel, count: cnt })
      btn.append(
        h('span', `pv-log-dot pv-log-dot-${lvl}`),
        h('span', 'pv-log-filter-lbl', lvlLabel),
        h('span', 'pv-log-filter-cnt', formatNumber(cnt))
      )
      btn.addEventListener('click', (ev) => {
        if (ev.shiftKey || allSelected) {
          activeLevels = new Set([lvl])
        } else if (activeLevels.has(lvl)) {
          activeLevels.delete(lvl)
          const anyPresent = presentLevels.some((p) => activeLevels.has(p))
          if (!anyPresent) activeLevels = new Set(ALL_LEVELS)
        } else {
          activeLevels.add(lvl)
          if (presentLevels.every((p) => activeLevels.has(p))) {
            activeLevels = new Set(ALL_LEVELS)
          }
        }
        recomputeFiltered()
        renderFilters()
        renderRows()
        updateStatus()
      })
      filtersWrapEl.append(btn)
    }
  }

  function renderSparkline(): void {
    if (!sparkWrapEl) return
    sparkWrapEl.replaceChildren()
    if (parsed.buckets.length <= 1) {
      sparkWrapEl.hidden = true
      return
    }
    sparkWrapEl.hidden = false
    const maxTotal = Math.max(1, ...parsed.buckets.map((b) => b.total))
    for (const bucket of parsed.buckets) {
      const bar = h('button', 'pv-log-spark-bar')
      bar.type = 'button'
      const pct = Math.max(16, Math.round((bucket.total / maxTotal) * 100))
      bar.style.height = `${pct}%`
      if (bucket.errors > 0) bar.classList.add('has-error')
      else if (bucket.warns > 0) bar.classList.add('has-warn')
      bar.title = t('modes.preview.log.sparkBucketTooltip', {
        index: String(bucket.startIdx + 1),
        errors: bucket.errors,
        warns: bucket.warns
      })
      bar.addEventListener('click', () => {
        const target = parsed.entries[bucket.startIdx]
        if (target) jumpToEntryLine(target.line)
      })
      sparkWrapEl.append(bar)
    }
  }

  function renderRows(): void {
    if (!listEl) return
    listEl.replaceChildren()
    rowEls.clear()
    listEl.classList.toggle('is-nowrap', !wrapLines)

    if (countReadoutEl) {
      countReadoutEl.textContent =
        filtered.length === parsed.entries.length
          ? t('modes.preview.log.entriesCount', { count: parsed.entries.length })
          : t('modes.preview.log.filteredCount', { shown: filtered.length, total: parsed.entries.length })
    }

    if (filtered.length === 0) {
      const empty = h('div', 'pv-center-state')
      empty.append(
        svgIcon('filter'),
        h(
          'div',
          'pv-center-title',
          parsed.entries.length === 0 ? t('modes.preview.log.emptyFile') : t('modes.preview.log.noMatches')
        ),
        h('div', 'pv-center-sub', t('modes.preview.log.noMatchesHint'))
      )
      listEl.append(empty)
      return
    }

    const limit = Math.min(filtered.length, MAX_RENDER_ENTRIES)
    const frag = document.createDocumentFragment()

    for (let i = 0; i < limit; i++) {
      const entry = filtered[i]
      const hasDetail = !!entry.jsonPayload || entry.stackLines.length > 0
      const isExpanded = expandedEntries.has(entry.index)

      const row = h('div', `pv-log-row pv-log-lvl-${entry.level}`)
      row.dataset.line = String(entry.line)

      const main = h('div', 'pv-log-row-main')
      const lnBtn = h('button', 'pv-log-ln', String(entry.line))
      lnBtn.type = 'button'
      lnBtn.title = t('modes.preview.log.openLineTooltip', { line: String(entry.line) })
      lnBtn.addEventListener('click', () => {
        setViewMode('source', entry.line)
      })

      const defaultRowTag = levelRowLabel(entry.level)
      const tagLabel = entry.levelDetail || defaultRowTag
      const badge = h('span', `pv-log-lvl-tag pv-log-lvl-tag-${entry.level}`, tagLabel)
      if (entry.levelDetail && entry.levelDetail !== defaultRowTag) {
        badge.title = `${entry.levelDetail} (${levelFilterLabel(entry.level)})`
      }
      main.append(lnBtn, badge)

      if (entry.timestamp) {
        main.append(h('span', 'pv-log-ts', entry.timestamp))
      }
      if (entry.pid || entry.tid) {
        const pidText = entry.pid && entry.tid ? `${entry.pid}:${entry.tid}` : (entry.pid ?? entry.tid ?? '')
        const pidEl = h('span', 'pv-log-pid', pidText)
        pidEl.title = entry.pid && entry.tid
          ? t('modes.preview.log.pidTidTooltip', { pid: entry.pid, tid: entry.tid })
          : entry.pid
            ? t('modes.preview.log.pidTooltip', { pid: entry.pid })
            : t('modes.preview.log.tidTooltip', { tid: entry.tid ?? '' })
        main.append(pidEl)
      }
      if (entry.source) {
        const srcEl = h('span', 'pv-log-src', entry.source)
        if (entry.sourceFull) {
          srcEl.title = entry.sourceFull
        }
        main.append(srcEl)
      }

      const msgEl = h('span', 'pv-log-msg', entry.message)
      main.append(msgEl)

      if (hasDetail) {
        const expLabel = isExpanded
          ? t('modes.preview.log.hideDetails')
          : entry.stackLines.length > 0
            ? t('modes.preview.log.moreLines', { count: entry.stackLines.length })
            : 'JSON'
        const expBtn = h('button', 'pv-log-exp-btn', expLabel)
        expBtn.type = 'button'
        expBtn.title = isExpanded
          ? t('modes.preview.log.collapseDetails')
          : t('modes.preview.log.expandDetails')
        expBtn.addEventListener('click', () => {
          if (expandedEntries.has(entry.index)) expandedEntries.delete(entry.index)
          else expandedEntries.add(entry.index)
          renderRows()
        })
        main.append(expBtn)
      }

      row.append(main)

      if (hasDetail && isExpanded) {
        const detail = h('pre', 'pv-log-detail')
        const parts: string[] = []
        if (entry.stackLines.length > 0) {
          parts.push(entry.stackLines.join('\n'))
        }
        if (entry.jsonPayload) {
          parts.push(JSON.stringify(entry.jsonPayload, null, 2))
        }
        detail.textContent = parts.join('\n\n')
        row.append(detail)
      }

      rowEls.set(entry.line, row)
      frag.append(row)
    }

    if (filtered.length > limit) {
      const cap = h(
        'div',
        'pv-log-trunc',
        t('modes.preview.log.truncatedNotice', { shown: limit, total: filtered.length })
      )
      frag.append(cap)
    }

    listEl.append(frag)
  }

  function jumpToEntryLine(line: number): void {
    const el = rowEls.get(line)
    if (!el) return
    for (const prev of listEl?.querySelectorAll('.pv-log-row.is-focused') ?? []) {
      prev.classList.remove('is-focused')
    }
    el.classList.add('is-focused')
    el.scrollIntoView({ block: 'center' })
  }

  function jumpNextError(dir: 1 | -1): void {
    const errs = filtered.filter((e) => e.level === 'fatal' || e.level === 'error')
    if (errs.length === 0) {
      ctx.notify(t('modes.preview.log.noErrorsInFilter'), 'info')
      return
    }
    if (currentErrorIdx < 0) currentErrorIdx = dir > 0 ? 0 : errs.length - 1
    else currentErrorIdx = (currentErrorIdx + dir + errs.length) % errs.length
    jumpToEntryLine(errs[currentErrorIdx].line)
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    if (viewMode === 'studio') {
      backBtnEl = null
      // Only show Next Error icon button when errors actually exist in the file
      if (hasErrors()) {
        const errBtn = h('button', 'ed-tb-btn ed-tb-icon')
        errBtn.type = 'button'
        errBtn.title = t('modes.preview.log.nextErrorTooltip', {
          count: parsed.counts.fatal + parsed.counts.error
        })
        errBtn.setAttribute('aria-label', t('modes.preview.log.nextErrorLabel'))
        errBtn.append(svgIcon('alertCircle', 'ed-tb-ic'))
        errBtn.addEventListener('click', () => jumpNextError(1))
        toolbar.append(errBtn)
      }

      const tailBtn = h('button', 'ed-tb-btn ed-tb-icon')
      tailBtn.type = 'button'
      tailBtn.title = t('modes.preview.log.jumpBottomTooltip')
      tailBtn.setAttribute('aria-label', t('modes.preview.log.jumpBottomLabel'))
      tailBtn.append(svgIcon('chevronDown', 'ed-tb-ic'))
      tailBtn.addEventListener('click', () => {
        if (listEl) listEl.scrollTop = listEl.scrollHeight
      })
      toolbar.append(tailBtn)
    } else {
      const backBtn = h('button', 'ed-tb-btn ed-tb-icon')
      backBtn.type = 'button'
      backBtn.title = t('modes.preview.log.returnToStudioTooltip')
      backBtn.setAttribute('aria-label', t('modes.preview.log.returnToStudioLabel'))
      backBtn.append(svgIcon('filter', 'ed-tb-ic'))
      backBtn.addEventListener('click', () => setViewMode('studio'))
      backBtnEl = backBtn
      toolbar.append(backBtn)
    }
  }

  function updateStatus(): void {
    if (!slots || viewMode !== 'studio') return
    const items = h('div', 'ed-status-items')
    const errs = parsed.counts.fatal + parsed.counts.error
    const warns = parsed.counts.warn
    items.append(
      h(
        'span',
        'ed-status-item ed-status-lang',
        parsed.isJsonl ? t('modes.preview.log.statusJsonl') : t('modes.preview.log.statusStudio')
      )
    )
    if (errs > 0) {
      items.append(h('span', 'ed-status-item ed-status-prob-err', `✕ ${formatNumber(errs)}`))
    }
    if (warns > 0) {
      items.append(h('span', 'ed-status-item ed-status-prob-warn', `⚠ ${formatNumber(warns)}`))
    }
    items.append(
      h('span', 'ed-status-item', t('modes.preview.log.entriesCount', { count: parsed.entries.length })),
      h('span', 'ed-status-item', t('modes.preview.log.linesCount', { count: parsed.totalLines }))
    )
    slots.status.replaceChildren(items)
  }

  function mountStudioView(): void {
    if (!hostEl || !slots) return
    slots.rail.hidden = true
    slots.rail.replaceChildren()

    const root = h('div', 'pv-root pv-log-root')
    rootEl = root

    // Crisp 4px Fluent search bar with compact inline Aa / .* / ! toggles
    const bar = h('div', 'pv-bar pv-log-bar')
    const inpWrap = h('div', 'pv-input-wrap pv-log-search-wrap')
    searchWrapEl = inpWrap

    const inp = document.createElement('input')
    inp.type = 'search'
    inp.placeholder = t('modes.preview.log.filterPlaceholder')
    inp.value = query
    inp.setAttribute('data-own-keys', '1')
    inp.setAttribute('aria-label', t('modes.preview.log.filterAriaLabel'))
    inp.addEventListener('input', () => {
      query = inp.value
      currentErrorIdx = -1
      recomputeFiltered()
      renderRows()
    })
    searchInputEl = inp

    const inlineToggles = h('div', 'pv-log-search-toggles')

    const caseBtn = h('button', 'pv-log-opt-btn', 'Aa')
    caseBtn.type = 'button'
    const matchCaseLabel = t('modes.preview.log.matchCase')
    caseBtn.title = matchCaseLabel
    caseBtn.setAttribute('aria-label', matchCaseLabel)
    caseBtn.setAttribute('aria-pressed', String(matchCase))
    caseBtn.addEventListener('click', () => {
      matchCase = !matchCase
      caseBtn.setAttribute('aria-pressed', String(matchCase))
      recomputeFiltered()
      renderRows()
    })
    caseBtnEl = caseBtn

    const rxBtn = h('button', 'pv-log-opt-btn', '.*')
    rxBtn.type = 'button'
    const useRegexLabel = t('modes.preview.log.useRegex')
    rxBtn.title = useRegexLabel
    rxBtn.setAttribute('aria-label', useRegexLabel)
    rxBtn.setAttribute('aria-pressed', String(useRegex))
    rxBtn.addEventListener('click', () => {
      useRegex = !useRegex
      rxBtn.setAttribute('aria-pressed', String(useRegex))
      recomputeFiltered()
      renderRows()
    })
    regexBtnEl = rxBtn

    const invBtn = h('button', 'pv-log-opt-btn', '!')
    invBtn.type = 'button'
    invBtn.title = t('modes.preview.log.invertMatchTooltip')
    invBtn.setAttribute('aria-label', t('modes.preview.log.invertMatch'))
    invBtn.setAttribute('aria-pressed', String(invertMatch))
    invBtn.addEventListener('click', () => {
      invertMatch = !invertMatch
      invBtn.setAttribute('aria-pressed', String(invertMatch))
      recomputeFiltered()
      renderRows()
    })
    invertBtnEl = invBtn

    inlineToggles.append(caseBtn, rxBtn, invBtn)
    inpWrap.append(svgIcon('search', 'pv-ic-xs'), inp, inlineToggles)

    const cntReadout = h('span', 'pv-log-count-readout', t('modes.preview.log.entriesCount', { count: 0 }))
    countReadoutEl = cntReadout

    bar.append(inpWrap, cntReadout)

    const filterRow = h('div', 'pv-log-filters-row')
    filterRowEl = filterRow
    const filtersWrap = h('div', 'pv-log-filters')
    filtersWrapEl = filtersWrap
    const sparkWrap = h('div', 'pv-log-spark')
    sparkWrapEl = sparkWrap
    filterRow.append(filtersWrap, sparkWrap)

    const notice = h('div', 'pv-hex-banner')
    notice.hidden = true
    noticeEl = notice

    const list = h('div', 'pv-log-list')
    list.addEventListener('scroll', () => {
      scrollTop = list.scrollTop
    })
    listEl = list

    root.append(bar, filterRow, notice, list)
    hostEl.replaceChildren(root)

    renderToolbar(slots.toolbar)
    renderNotice()
    renderFilters()
    renderSparkline()
    renderRows()
    updateStatus()

    if (scrollTop > 0) {
      requestAnimationFrame(() => {
        if (listEl) listEl.scrollTop = scrollTop
      })
    }
  }

  function mountSourceView(gotoLine?: number): void {
    if (!hostEl || !slots) return
    if (rootEl) {
      rootEl.remove()
      rootEl = null
    }
    if (!sourceMode) {
      sourceMode = createCodeMode({
        ...ctx,
        doc
      })
      sourceMode.configure(currentSettings, currentDark)
    }
    const innerToolbar = h('div', 'pv-inline-tb-host')
    const proxySlots: ModeChromeSlots = {
      toolbar: innerToolbar,
      rail: slots.rail,
      status: slots.status
    }
    sourceMode.mount(hostEl, proxySlots)
    renderToolbar(slots.toolbar)
    slots.toolbar.append(...Array.from(innerToolbar.childNodes))
    if (gotoLine && gotoLine > 0) {
      sourceMode.goto(gotoLine, 1)
    }
  }

  function setViewMode(next: 'studio' | 'source', gotoLine?: number): void {
    if (next === 'source' && doc.kind === 'binary' && doc.text == null) return
    if (next === viewMode && !gotoLine) return
    if (viewMode === 'source' && sourceMode) {
      loadedText = sourceMode.getText()
      doc.text = loadedText
      sourceMode.unmount()
      recomputeParsed()
    }
    viewMode = next
    if (viewMode === 'studio') mountStudioView()
    else mountSourceView(gotoLine)
    ctx.onCommandsChange()
  }

  const instance: EditorModeInstance = {
    modeId: 'log-studio',
    get readOnly() {
      return doc.kind === 'binary' && doc.text == null
    },

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      hostEl = host
      slots = nextSlots
      if (doc.kind === 'binary' && doc.text == null) {
        viewMode = 'studio'
        void loadLargeBinaryTailIfNeeded()
      }
      if (viewMode === 'studio') mountStudioView()
      else mountSourceView()
    },

    unmount(): void {
      if (viewMode === 'source' && sourceMode) {
        loadedText = sourceMode.getText()
        sourceMode.unmount()
      }
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      hostEl = null
      listEl = null
      searchWrapEl = null
      searchInputEl = null
      caseBtnEl = null
      regexBtnEl = null
      invertBtnEl = null
      countReadoutEl = null
      filterRowEl = null
      filtersWrapEl = null
      sparkWrapEl = null
      noticeEl = null
      backBtnEl = null
      rowEls.clear()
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
        viewMode,
        activeLevels: [...activeLevels],
        query,
        matchCase,
        useRegex,
        invertMatch,
        wrapLines,
        scrollTop
      } satisfies StashedLogState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedLogState>
      if (s.viewMode === 'studio' || s.viewMode === 'source') viewMode = s.viewMode
      if (Array.isArray(s.activeLevels) && s.activeLevels.length > 0) {
        activeLevels = new Set(s.activeLevels)
      }
      if (typeof s.query === 'string') query = s.query
      if (typeof s.matchCase === 'boolean') matchCase = s.matchCase
      if (typeof s.useRegex === 'boolean') useRegex = s.useRegex
      if (typeof s.invertMatch === 'boolean') invertMatch = s.invertMatch
      if (typeof s.wrapLines === 'boolean') wrapLines = s.wrapLines
      if (typeof s.scrollTop === 'number') scrollTop = s.scrollTop
      recomputeFiltered()
      if (searchInputEl) searchInputEl.value = query
      if (caseBtnEl) caseBtnEl.setAttribute('aria-pressed', String(matchCase))
      if (regexBtnEl) regexBtnEl.setAttribute('aria-pressed', String(useRegex))
      if (invertBtnEl) invertBtnEl.setAttribute('aria-pressed', String(invertMatch))
      if (viewMode === 'studio') {
        renderFilters()
        renderRows()
      }
    },

    getText(): string {
      if (sourceMode) return sourceMode.getText()
      return loadedText
    },

    applyExternalChange(text: string, opts?: { flash?: boolean }): void {
      loadedText = text
      doc.text = text
      doc.savedText = text
      if (sourceMode) sourceMode.applyExternalChange(text, opts)
      recomputeParsed()
      if (viewMode === 'studio' && slots) {
        renderToolbar(slots.toolbar)
        renderFilters()
        renderSparkline()
        renderRows()
        updateStatus()
      }
    },

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      if (nextDoc.text != null) {
        instance.applyExternalChange(nextDoc.text)
      } else {
        void loadLargeBinaryTailIfNeeded()
      }
    },

    markSaved(text: string): void {
      loadedText = text
      sourceMode?.markSaved(text)
    },

    focus(): void {
      if (viewMode === 'source') sourceMode?.focus()
      else searchInputEl?.focus()
    },

    goto(line: number, col = 1): void {
      if (viewMode === 'source') sourceMode?.goto(line, col)
      else jumpToEntryLine(line)
    },

    getSelectionRange(): SelectionRangeInfo | null {
      return viewMode === 'source' ? (sourceMode?.getSelectionRange() ?? null) : null
    },

    getCommands(): ModeCommand[] {
      const category = t('modes.preview.log.commandCategory')
      const cmds: ModeCommand[] = [
        {
          id: 'log.toggleView',
          label:
            viewMode === 'studio'
              ? t('modes.preview.log.cmdSwitchToSource')
              : t('modes.preview.log.cmdSwitchToStudio'),
          category,
          shortcut: 'Mod+E',
          run: () => setViewMode(viewMode === 'studio' ? 'source' : 'studio')
        },
        {
          id: 'log.toggleWrap',
          label: wrapLines
            ? t('modes.preview.log.cmdDisableWrap')
            : t('modes.preview.log.cmdEnableWrap'),
          category,
          run: () => {
            wrapLines = !wrapLines
            listEl?.classList.toggle('is-nowrap', !wrapLines)
            ctx.onCommandsChange()
          }
        },
        {
          id: 'log.copyFiltered',
          label: t('modes.preview.log.cmdCopyFiltered'),
          category,
          run: () => {
            const text = filtered
              .map((e) => (e.stackLines.length ? `${e.raw}\n${e.stackLines.join('\n')}` : e.raw))
              .join('\n')
            api.clipboard.write(text)
            ctx.notify(t('modes.preview.log.copiedFiltered', { count: filtered.length }), 'success')
          }
        },
        {
          id: 'log.nextError',
          label: t('modes.preview.log.cmdNextError'),
          category,
          shortcut: 'F8',
          run: () => jumpNextError(1)
        },
        {
          id: 'log.prevError',
          label: t('modes.preview.log.cmdPrevError'),
          category,
          shortcut: 'Shift+F8',
          run: () => jumpNextError(-1)
        },
        {
          id: 'log.onlyErrors',
          label: t('modes.preview.log.cmdOnlyErrors'),
          category,
          run: () => {
            activeLevels = new Set(['fatal', 'error'])
            recomputeFiltered()
            renderFilters()
            renderRows()
          }
        },
        {
          id: 'log.showAll',
          label: t('modes.preview.log.cmdShowAll'),
          category,
          run: () => {
            activeLevels = new Set(ALL_LEVELS)
            recomputeFiltered()
            renderFilters()
            renderRows()
          }
        }
      ]
      if (viewMode === 'source' && sourceMode) {
        cmds.push(...sourceMode.getCommands())
      }
      return cmds
    },

    configure(settings: EditorSettings, dark: boolean): void {
      currentSettings = settings
      currentDark = dark
      sourceMode?.configure(settings, dark)
    },

    refreshLocale(): void {
      if (viewMode === 'source') {
        if (backBtnEl) {
          backBtnEl.title = t('modes.preview.log.returnToStudioTooltip')
          backBtnEl.setAttribute('aria-label', t('modes.preview.log.returnToStudioLabel'))
        }
        sourceMode?.refreshLocale?.()
      } else {
        if (searchInputEl) {
          searchInputEl.placeholder = t('modes.preview.log.filterPlaceholder')
          searchInputEl.setAttribute('aria-label', t('modes.preview.log.filterAriaLabel'))
        }
        if (caseBtnEl) {
          const matchCaseLabel = t('modes.preview.log.matchCase')
          caseBtnEl.title = matchCaseLabel
          caseBtnEl.setAttribute('aria-label', matchCaseLabel)
        }
        if (regexBtnEl) {
          const useRegexLabel = t('modes.preview.log.useRegex')
          regexBtnEl.title = useRegexLabel
          regexBtnEl.setAttribute('aria-label', useRegexLabel)
        }
        if (invertBtnEl) {
          invertBtnEl.title = t('modes.preview.log.invertMatchTooltip')
          invertBtnEl.setAttribute('aria-label', t('modes.preview.log.invertMatch'))
        }
        if (slots) renderToolbar(slots.toolbar)
        renderNotice()
        renderFilters()
        renderSparkline()
        renderRows()
        updateStatus()
      }
      if (slots) ctx.onCommandsChange()
    },

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.toggleView' || actionId === 'markdown.toggleView') {
        setViewMode(viewMode === 'studio' ? 'source' : 'studio')
        return true
      }
      if (actionId === 'editor.nextProblem') {
        if (viewMode === 'studio') {
          jumpNextError(1)
          return true
        }
      }
      if (viewMode === 'source' && sourceMode?.handleAction) {
        return sourceMode.handleAction(actionId)
      }
      return false
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      sourceMode?.dispose()
      sourceMode = null
      instance.unmount()
    }
  }

  return instance
}
