// Interactive Log Studio Mode (`.log`, `.out`, `.err`, `.trace`, `.syslog`, `.jsonl`, `.ndjson`).
// Parses Chromium/glog, Windows CBS/DISM/MSI/SetupAPI, Python/Java/Rust/Go/Serilog,
// Syslog/RFC5424, Apache/Nginx, compiler diagnostics, and JSONL/NDJSON with smart
// non-zero severity filtering, case/regex/invert search, stack/continuation grouping,
// and instant `Studio | Source` switching.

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

const LEVEL_FILTER_LABELS: Record<LogLevel, string> = {
  fatal: 'Fatal',
  error: 'Error',
  warn: 'Warn',
  info: 'Info',
  debug: 'Debug',
  trace: 'Trace',
  other: 'Other'
}

const LEVEL_ROW_LABELS: Record<LogLevel, string> = {
  fatal: 'FATAL',
  error: 'ERROR',
  warn: 'WARN',
  info: 'INFO',
  debug: 'DEBUG',
  trace: 'TRACE',
  other: 'OTHER'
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
  let largeTailNotice: string | null = null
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
      largeTailNotice =
        startOffset > 0
          ? `Large log (${(totalSize / (1024 * 1024)).toFixed(1)} MB) — streaming last ${Math.round(slice.bytes.length / 1024)} KB tail.`
          : null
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
      largeTailNotice = `Could not read log tail: ${String(err)}`
      renderNotice()
    }
  }

  function renderNotice(): void {
    if (!noticeEl) return
    if (!largeTailNotice) {
      noticeEl.hidden = true
      noticeEl.textContent = ''
      return
    }
    noticeEl.hidden = false
    noticeEl.textContent = largeTailNotice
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
    allBtn.title = 'Show all severity levels'
    allBtn.append(
      h('span', 'pv-log-filter-lbl', 'All'),
      h('span', 'pv-log-filter-cnt', parsed.entries.length.toLocaleString())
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
      const btn = h(
        'button',
        `pv-log-filter pv-log-filter-${lvl}${on && !allSelected ? ' is-active' : on ? ' is-included' : ''}`
      )
      btn.type = 'button'
      btn.setAttribute('aria-pressed', String(on))
      btn.title = `Filter ${LEVEL_FILTER_LABELS[lvl]} (${cnt.toLocaleString()}) — Shift+Click to solo`
      btn.append(
        h('span', `pv-log-dot pv-log-dot-${lvl}`),
        h('span', 'pv-log-filter-lbl', LEVEL_FILTER_LABELS[lvl]),
        h('span', 'pv-log-filter-cnt', cnt.toLocaleString())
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
      bar.title = `Jump to entry #${bucket.startIdx + 1} (${bucket.errors} errors, ${bucket.warns} warns)`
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
          ? `${parsed.entries.length.toLocaleString()} entries`
          : `${filtered.length.toLocaleString()} / ${parsed.entries.length.toLocaleString()}`
    }

    if (filtered.length === 0) {
      const empty = h('div', 'pv-center-state')
      empty.append(
        svgIcon('filter'),
        h('div', 'pv-center-title', parsed.entries.length === 0 ? 'Empty log file' : 'No matching log entries'),
        h('div', 'pv-center-sub', 'Adjust the severity filters or search query.')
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
      lnBtn.title = `Open line ${entry.line} in Raw Source`
      lnBtn.addEventListener('click', () => {
        setViewMode('source', entry.line)
      })

      const tagLabel = entry.levelDetail || LEVEL_ROW_LABELS[entry.level]
      const badge = h('span', `pv-log-lvl-tag pv-log-lvl-tag-${entry.level}`, tagLabel)
      if (entry.levelDetail && entry.levelDetail !== LEVEL_ROW_LABELS[entry.level]) {
        badge.title = `${entry.levelDetail} (${LEVEL_FILTER_LABELS[entry.level]})`
      }
      main.append(lnBtn, badge)

      if (entry.timestamp) {
        main.append(h('span', 'pv-log-ts', entry.timestamp))
      }
      if (entry.pid || entry.tid) {
        const pidText = entry.pid && entry.tid ? `${entry.pid}:${entry.tid}` : (entry.pid ?? entry.tid ?? '')
        const pidEl = h('span', 'pv-log-pid', pidText)
        pidEl.title = entry.pid && entry.tid
          ? `PID ${entry.pid} · TID ${entry.tid}`
          : entry.pid
            ? `PID ${entry.pid}`
            : `TID ${entry.tid}`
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
          ? 'Hide'
          : entry.stackLines.length > 0
            ? `+${entry.stackLines.length} lines`
            : 'JSON'
        const expBtn = h('button', 'pv-log-exp-btn', expLabel)
        expBtn.type = 'button'
        expBtn.title = isExpanded ? 'Collapse details' : 'Expand continuation lines / JSON payload'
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
        `Showing first ${limit.toLocaleString()} of ${filtered.length.toLocaleString()} matching entries — refine search or switch to Raw Source to inspect all lines.`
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
      ctx.notify('No error or fatal entries in current filter', 'info')
      return
    }
    if (currentErrorIdx < 0) currentErrorIdx = dir > 0 ? 0 : errs.length - 1
    else currentErrorIdx = (currentErrorIdx + dir + errs.length) % errs.length
    jumpToEntryLine(errs[currentErrorIdx].line)
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    // Compact icon-first Studio | Raw Source toggle
    const seg = h('div', 'pv-seg')
    const studioBtn = h('button', 'pv-seg-btn')
    studioBtn.type = 'button'
    studioBtn.title = 'Log Studio view (Ctrl+E)'
    studioBtn.setAttribute('aria-label', 'Log Studio')
    studioBtn.setAttribute('aria-pressed', String(viewMode === 'studio'))
    studioBtn.append(svgIcon('filter', 'pv-ic-xs'), h('span', '', 'Studio'))
    studioBtn.addEventListener('click', () => setViewMode('studio'))

    const srcBtn = h('button', 'pv-seg-btn')
    srcBtn.type = 'button'
    srcBtn.disabled = doc.kind === 'binary' && doc.text == null
    srcBtn.title = srcBtn.disabled ? 'File exceeds text editor size cap' : 'Raw Source editor (Ctrl+E)'
    srcBtn.setAttribute('aria-label', 'Raw Source')
    srcBtn.setAttribute('aria-pressed', String(viewMode === 'source'))
    srcBtn.append(svgIcon('code', 'pv-ic-xs'), h('span', '', 'Source'))
    srcBtn.addEventListener('click', () => setViewMode('source'))

    seg.append(studioBtn, srcBtn)
    toolbar.append(seg)

    if (viewMode === 'studio') {
      // Only show Next Error icon button when errors actually exist in the file
      if (hasErrors()) {
        const errBtn = h('button', 'ed-tb-btn ed-tb-icon')
        errBtn.type = 'button'
        errBtn.title = `Jump to Next Error (F8) — ${(parsed.counts.fatal + parsed.counts.error).toLocaleString()} error(s)`
        errBtn.setAttribute('aria-label', 'Jump to Next Error')
        errBtn.append(svgIcon('alertCircle', 'ed-tb-ic'))
        errBtn.addEventListener('click', () => jumpNextError(1))
        toolbar.append(errBtn)
      }

      const tailBtn = h('button', 'ed-tb-btn ed-tb-icon')
      tailBtn.type = 'button'
      tailBtn.title = 'Jump to Bottom (Tail)'
      tailBtn.setAttribute('aria-label', 'Jump to Bottom')
      tailBtn.append(svgIcon('chevronDown', 'ed-tb-ic'))
      tailBtn.addEventListener('click', () => {
        if (listEl) listEl.scrollTop = listEl.scrollHeight
      })

      const wrapBtn = h('button', 'ed-tb-btn ed-tb-icon')
      wrapBtn.type = 'button'
      wrapBtn.title = wrapLines ? 'Disable Word Wrap' : 'Enable Word Wrap'
      wrapBtn.setAttribute('aria-label', 'Toggle Word Wrap')
      wrapBtn.setAttribute('aria-pressed', String(wrapLines))
      wrapBtn.append(svgIcon('alignLeft', 'ed-tb-ic'))
      wrapBtn.addEventListener('click', () => {
        wrapLines = !wrapLines
        wrapBtn.setAttribute('aria-pressed', String(wrapLines))
        wrapBtn.title = wrapLines ? 'Disable Word Wrap' : 'Enable Word Wrap'
        listEl?.classList.toggle('is-nowrap', !wrapLines)
      })

      const copyBtn = h('button', 'ed-tb-btn ed-tb-icon')
      copyBtn.type = 'button'
      copyBtn.title = 'Copy Filtered Log Entries'
      copyBtn.setAttribute('aria-label', 'Copy Filtered Log Entries')
      copyBtn.append(svgIcon('copy', 'ed-tb-ic'))
      copyBtn.addEventListener('click', () => {
        const text = filtered
          .map((e) => (e.stackLines.length ? `${e.raw}\n${e.stackLines.join('\n')}` : e.raw))
          .join('\n')
        api.clipboard.write(text)
        ctx.notify(`Copied ${filtered.length} filtered log entries`, 'success')
      })

      toolbar.append(tailBtn, wrapBtn, copyBtn)
    }
  }

  function updateStatus(): void {
    if (!slots || viewMode !== 'studio') return
    const items = h('div', 'ed-status-items')
    const errs = parsed.counts.fatal + parsed.counts.error
    const warns = parsed.counts.warn
    items.append(h('span', 'ed-status-item ed-status-lang', parsed.isJsonl ? 'JSONL Log' : 'Log Studio'))
    if (errs > 0) {
      items.append(h('span', 'ed-status-item ed-status-prob-err', `✕ ${errs.toLocaleString()}`))
    }
    if (warns > 0) {
      items.append(h('span', 'ed-status-item ed-status-prob-warn', `⚠ ${warns.toLocaleString()}`))
    }
    items.append(
      h('span', 'ed-status-item', `${parsed.entries.length.toLocaleString()} entries`),
      h('span', 'ed-status-item', `${parsed.totalLines.toLocaleString()} lines`)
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
    inp.placeholder = 'Filter log entries…'
    inp.value = query
    inp.setAttribute('data-own-keys', '1')
    inp.setAttribute('aria-label', 'Filter log entries')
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
    caseBtn.title = 'Match Case'
    caseBtn.setAttribute('aria-label', 'Match Case')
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
    rxBtn.title = 'Use Regular Expression'
    rxBtn.setAttribute('aria-label', 'Use Regular Expression')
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
    invBtn.title = 'Invert Match (exclude matching lines)'
    invBtn.setAttribute('aria-label', 'Invert Match')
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

    const cntReadout = h('span', 'pv-log-count-readout', '0 entries')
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
      const cmds: ModeCommand[] = [
        {
          id: 'log.toggleView',
          label: viewMode === 'studio' ? 'Log: Switch to Raw Source' : 'Log: Switch to Log Studio',
          category: 'Log Studio',
          shortcut: 'Mod+E',
          run: () => setViewMode(viewMode === 'studio' ? 'source' : 'studio')
        },
        {
          id: 'log.nextError',
          label: 'Log: Jump to Next Error',
          category: 'Log Studio',
          shortcut: 'F8',
          run: () => jumpNextError(1)
        },
        {
          id: 'log.prevError',
          label: 'Log: Jump to Previous Error',
          category: 'Log Studio',
          shortcut: 'Shift+F8',
          run: () => jumpNextError(-1)
        },
        {
          id: 'log.onlyErrors',
          label: 'Log: Filter Errors & Fatals Only',
          category: 'Log Studio',
          run: () => {
            activeLevels = new Set(['fatal', 'error'])
            recomputeFiltered()
            renderFilters()
            renderRows()
          }
        },
        {
          id: 'log.showAll',
          label: 'Log: Show All Severities',
          category: 'Log Studio',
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
