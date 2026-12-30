import type {
  DetectedIde,
  IntegrationStatus,
  LspServerStatus,
  McpSnippet,
  WorkspaceSearchFileResult,
  WorkspaceSearchResponse
} from '../../shared/api'
import {
  formatByteSize,
  formatDurationMs,
  formatRelativeTime,
  formatShellName,
  isImportedEntry,
  isValidTimestamp,
  type HistoryEntry,
  type HistoryScope
} from '../../shared/history'
import type { PackProgressEvent, PackStatus } from '../../shared/packs'
import { basename, dirname } from '../../shared/paths'
import type { SettingsState } from '../../shared/settings'
import { api, h } from './bridge'
import { anchorFromElement, popupMenu, type RichMenuItem } from './context-menu'
import { fileIconFor, fileIconToneClass, svgIcon, type IconName } from './icons'
import { toOsPath } from './pathbar'
import { extensionBadgeSpec, renderExtensionEmblem } from './settings/packs-page'
import { showToast } from './toast'

// ============================================================================
// 1. Workspace Search & Replace Sidebar View (Mod+Shift+F)
// ============================================================================

export interface SearchViewCallbacks {
  getRoot: () => string
  onOpenMatch: (req: { path: string; line: number; col: number; pin: boolean; preserveFocus: boolean }) => void
  onFilesMutated: () => void
}

export class SearchSidebarView {
  readonly el = h('div', 'sb-view sb-search-view')

  private replaceExpanded = false
  private filtersExpanded = false
  private caseSensitive = false
  private wholeWord = false
  private useRegex = false
  private collapsedFiles = new Set<string>()
  private lastResponse: WorkspaceSearchResponse | null = null
  private searchTimer = 0
  private searchSeq = 0

  private replaceChevBtn!: HTMLButtonElement
  private searchInput!: HTMLInputElement
  private caseBtn!: HTMLButtonElement
  private wordBtn!: HTMLButtonElement
  private regexBtn!: HTMLButtonElement
  private replaceRow!: HTMLDivElement
  private replaceInput!: HTMLInputElement
  private replaceAllBtn!: HTMLButtonElement
  private filterToggleBtn!: HTMLButtonElement
  private filtersBox!: HTMLDivElement
  private includeInput!: HTMLInputElement
  private excludeInput!: HTMLInputElement
  private summaryEl = h('div', 'sb-search-summary')
  private resultsEl = h('div', 'sb-search-results')

  constructor(private readonly cb: SearchViewCallbacks) {
    this.build()
  }

  private build(): void {
    const form = h('div', 'sb-search-form')

    const mainRow = h('div', 'sb-search-main-row')
    this.replaceChevBtn = h('button', 'icon-btn sb-replace-chev')
    this.replaceChevBtn.type = 'button'
    this.replaceChevBtn.title = 'Toggle Replace'
    this.replaceChevBtn.setAttribute('aria-label', 'Toggle Replace')
    this.replaceChevBtn.setAttribute('aria-expanded', 'false')
    this.replaceChevBtn.append(svgIcon('chevronRight', 'ic'))
    this.replaceChevBtn.addEventListener('click', () => {
      this.replaceExpanded = !this.replaceExpanded
      this.replaceRow.hidden = !this.replaceExpanded
      this.replaceChevBtn.classList.toggle('is-open', this.replaceExpanded)
      this.replaceChevBtn.setAttribute('aria-expanded', String(this.replaceExpanded))
    })

    const fieldsCol = h('div', 'sb-search-fields-col')

    const searchBox = h('div', 'vs-input-box')
    this.searchInput = h('input', 'vs-input-inner')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search'
    this.searchInput.spellcheck = false
    this.searchInput.dataset.ownKeys = ''
    this.searchInput.addEventListener('input', () => this.scheduleSearch())
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void this.runSearch()
      }
    })

    this.caseBtn = this.makeInlineToggle('caseSensitive', 'Match Case', () => {
      this.caseSensitive = !this.caseSensitive
      this.caseBtn.classList.toggle('active', this.caseSensitive)
      this.caseBtn.setAttribute('aria-pressed', String(this.caseSensitive))
      this.scheduleSearch(40)
    })
    this.wordBtn = this.makeInlineToggle('wholeWord', 'Match Whole Word', () => {
      this.wholeWord = !this.wholeWord
      this.wordBtn.classList.toggle('active', this.wholeWord)
      this.wordBtn.setAttribute('aria-pressed', String(this.wholeWord))
      this.scheduleSearch(40)
    })
    this.regexBtn = this.makeInlineToggle('regex', 'Use Regular Expression', () => {
      this.useRegex = !this.useRegex
      this.regexBtn.classList.toggle('active', this.useRegex)
      this.regexBtn.setAttribute('aria-pressed', String(this.useRegex))
      this.scheduleSearch(40)
    })

    searchBox.append(this.searchInput, this.caseBtn, this.wordBtn, this.regexBtn)

    this.replaceRow = h('div', 'sb-replace-row')
    this.replaceRow.hidden = true
    const replaceBox = h('div', 'vs-input-box')
    this.replaceInput = h('input', 'vs-input-inner')
    this.replaceInput.type = 'text'
    this.replaceInput.placeholder = 'Replace'
    this.replaceInput.spellcheck = false
    this.replaceInput.dataset.ownKeys = ''
    this.replaceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.altKey) {
        e.preventDefault()
        void this.runReplaceAll()
      }
    })
    replaceBox.append(this.replaceInput)

    this.replaceAllBtn = h('button', 'icon-btn sb-replace-all-btn')
    this.replaceAllBtn.type = 'button'
    this.replaceAllBtn.title = 'Replace All'
    this.replaceAllBtn.setAttribute('aria-label', 'Replace All')
    this.replaceAllBtn.disabled = true
    this.replaceAllBtn.append(svgIcon('replaceAll', 'ic'))
    this.replaceAllBtn.addEventListener('click', () => void this.runReplaceAll())
    this.replaceRow.append(replaceBox, this.replaceAllBtn)

    fieldsCol.append(searchBox, this.replaceRow)
    mainRow.append(this.replaceChevBtn, fieldsCol)

    const filterMetaRow = h('div', 'sb-search-meta-bar')
    this.summaryEl.textContent = ''
    this.filterToggleBtn = h('button', 'icon-btn sb-glob-toggle')
    this.filterToggleBtn.type = 'button'
    this.filterToggleBtn.title = 'Toggle Search Details (Include / Exclude Files)'
    this.filterToggleBtn.setAttribute('aria-label', 'Toggle Search Details')
    this.filterToggleBtn.setAttribute('aria-pressed', 'false')
    this.filterToggleBtn.append(svgIcon('more', 'ic'))
    this.filterToggleBtn.addEventListener('click', () => {
      this.filtersExpanded = !this.filtersExpanded
      this.filtersBox.hidden = !this.filtersExpanded
      this.filterToggleBtn.setAttribute('aria-pressed', String(this.filtersExpanded))
    })
    filterMetaRow.append(this.summaryEl, this.filterToggleBtn)

    this.filtersBox = h('div', 'sb-search-globs')
    this.filtersBox.hidden = true

    const incWrap = h('div', 'sb-glob-field')
    incWrap.append(h('label', 'sb-glob-label', 'Files to include'))
    this.includeInput = h('input', 'vs-input')
    this.includeInput.type = 'text'
    this.includeInput.placeholder = 'e.g. *.ts, src/**'
    this.includeInput.spellcheck = false
    this.includeInput.dataset.ownKeys = ''
    this.includeInput.addEventListener('input', () => this.scheduleSearch(220))
    incWrap.append(this.includeInput)

    const excWrap = h('div', 'sb-glob-field')
    excWrap.append(h('label', 'sb-glob-label', 'Files to exclude'))
    this.excludeInput = h('input', 'vs-input')
    this.excludeInput.type = 'text'
    this.excludeInput.placeholder = 'e.g. dist/**, *.lock'
    this.excludeInput.spellcheck = false
    this.excludeInput.dataset.ownKeys = ''
    this.excludeInput.addEventListener('input', () => this.scheduleSearch(220))
    excWrap.append(this.excludeInput)

    this.filtersBox.append(incWrap, excWrap)

    form.append(mainRow, this.filtersBox, filterMetaRow)
    this.el.append(form, this.resultsEl)
  }

  private makeInlineToggle(icon: IconName, title: string, onClick: () => void): HTMLButtonElement {
    const btn = h('button', 'vs-inline-toggle')
    btn.type = 'button'
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.setAttribute('aria-pressed', 'false')
    btn.append(svgIcon(icon, 'ic'))
    btn.addEventListener('click', onClick)
    return btn
  }

  focus(prefill?: string): void {
    if (prefill !== undefined && prefill.trim()) {
      this.searchInput.value = prefill
      this.scheduleSearch(20)
    }
    this.searchInput.focus()
    this.searchInput.select()
  }

  setRoot(): void {
    if (this.searchInput.value.trim()) {
      this.scheduleSearch(60)
    } else {
      this.clear()
    }
  }

  clear(): void {
    this.searchInput.value = ''
    this.replaceInput.value = ''
    this.lastResponse = null
    this.collapsedFiles.clear()
    this.summaryEl.textContent = ''
    this.replaceAllBtn.disabled = true
    this.resultsEl.replaceChildren()
  }

  collapseAll(): void {
    if (!this.lastResponse) return
    const allCollapsed = this.lastResponse.files.every((f) => this.collapsedFiles.has(f.path))
    if (allCollapsed) {
      this.collapsedFiles.clear()
    } else {
      for (const f of this.lastResponse.files) this.collapsedFiles.add(f.path)
    }
    this.renderResults()
  }

  refresh(): void {
    void this.runSearch()
  }

  private scheduleSearch(ms = 180): void {
    window.clearTimeout(this.searchTimer)
    this.searchTimer = window.setTimeout(() => void this.runSearch(), ms)
  }

  async runSearch(): Promise<void> {
    window.clearTimeout(this.searchTimer)
    const query = this.searchInput.value
    const root = this.cb.getRoot()
    if (!query || !root) {
      this.lastResponse = null
      this.summaryEl.textContent = ''
      this.replaceAllBtn.disabled = true
      this.resultsEl.replaceChildren()
      return
    }

    const seq = ++this.searchSeq
    this.summaryEl.textContent = 'Searching…'
    try {
      const res = await api.symbols.searchText(root, query, {
        caseSensitive: this.caseSensitive,
        wholeWord: this.wholeWord,
        regex: this.useRegex,
        includeGlob: this.includeInput.value.trim() || undefined,
        excludeGlob: this.excludeInput.value.trim() || undefined,
        limit: 2000
      })
      if (seq !== this.searchSeq) return
      this.lastResponse = res
      this.replaceAllBtn.disabled = res.totalMatches === 0
      this.renderResults()
    } catch (err) {
      if (seq !== this.searchSeq) return
      this.lastResponse = null
      this.replaceAllBtn.disabled = true
      this.summaryEl.textContent = String(err).replace(/^Error:\s*/i, '')
      this.resultsEl.replaceChildren()
    }
  }

  private async runReplaceAll(): Promise<void> {
    const query = this.searchInput.value
    const root = this.cb.getRoot()
    const res = this.lastResponse
    if (!query || !root || !res || res.totalMatches === 0) return
    const replacement = this.replaceInput.value

    const choice = await api.confirm(
      `Replace ${res.totalMatches} occurrence${res.totalMatches === 1 ? '' : 's'} across ${res.totalFiles} file${res.totalFiles === 1 ? '' : 's'}?`,
      `Replace "${query}" with "${replacement}".`,
      ['Replace', 'Cancel']
    )
    if (choice !== 0) return

    try {
      const out = await api.symbols.replaceInFiles(root, query, replacement, {
        caseSensitive: this.caseSensitive,
        wholeWord: this.wholeWord,
        regex: this.useRegex,
        includeGlob: this.includeInput.value.trim() || undefined,
        excludeGlob: this.excludeInput.value.trim() || undefined
      })
      showToast(
        `Replaced ${out.replacements} occurrence${out.replacements === 1 ? '' : 's'} in ${out.filesChanged} file${out.filesChanged === 1 ? '' : 's'}.`,
        'success'
      )
      this.cb.onFilesMutated()
      await this.runSearch()
    } catch (err) {
      showToast('Replace failed', 'error', { detail: String(err) })
    }
  }

  private renderResults(): void {
    const res = this.lastResponse
    this.resultsEl.replaceChildren()
    if (!res) return

    if (res.totalMatches === 0) {
      this.summaryEl.textContent = 'No results found'
      return
    }

    const plus = res.truncated ? '+' : ''
    this.summaryEl.textContent = `${res.totalMatches}${plus} result${res.totalMatches === 1 ? '' : 's'} in ${res.totalFiles} file${res.totalFiles === 1 ? '' : 's'}`

    const frag = document.createDocumentFragment()
    for (const file of res.files) {
      frag.append(this.renderFileGroup(file))
    }
    this.resultsEl.append(frag)
  }

  private renderFileGroup(file: WorkspaceSearchFileResult): HTMLElement {
    const group = h('div', 'sb-search-file-group')
    const collapsed = this.collapsedFiles.has(file.path)
    if (!collapsed) group.classList.add('is-open')

    const header = h('button', 'sb-search-file-row')
    header.type = 'button'
    const chev = svgIcon('chevronRight', 'sb-search-chev')
    const name = basename(file.relPath || file.path)
    const dir = dirname(file.relPath || '')
    const icName = fileIconFor(name, false)
    const ic = svgIcon(icName, `ic sb-search-file-ic ic-${icName} ${fileIconToneClass(icName)}`)
    const nameEl = h('span', 'sb-search-file-name', name)
    const dirEl = h('span', 'sb-search-file-dir', dir && dir !== '.' ? dir : '')
    const countEl = h('span', 'vs-count-badge', String(file.matches.length))
    header.append(chev, ic, nameEl, dirEl, countEl)
    header.title = file.relPath || file.path

    const matchesWrap = h('div', 'sb-search-matches')
    matchesWrap.hidden = collapsed

    header.addEventListener('click', () => {
      const nowCollapsed = !this.collapsedFiles.has(file.path)
      if (nowCollapsed) this.collapsedFiles.add(file.path)
      else this.collapsedFiles.delete(file.path)
      group.classList.toggle('is-open', !nowCollapsed)
      matchesWrap.hidden = nowCollapsed
    })

    for (const m of file.matches) {
      const row = h('button', 'sb-search-match-row')
      row.type = 'button'
      const raw = m.lineText ?? ''
      const leadTrim = raw.length - raw.trimStart().length
      const trimmed = raw.trim()
      const start = Math.max(0, Math.min(trimmed.length, (m.col ?? 1) - 1 - leadTrim))
      const end = Math.max(start, Math.min(trimmed.length, (m.endCol ?? m.col ?? 1) - 1 - leadTrim))

      const lineSpan = h('span', 'sb-search-match-text')
      if (end > start) {
        if (start > 0) lineSpan.append(document.createTextNode(trimmed.slice(0, start)))
        lineSpan.append(h('mark', 'sb-search-hit', trimmed.slice(start, end)))
        if (end < trimmed.length) lineSpan.append(document.createTextNode(trimmed.slice(end)))
      } else {
        lineSpan.textContent = trimmed
      }

      row.append(h('span', 'sb-search-line-num', String(m.line)), lineSpan)
      row.title = `${file.relPath}:${m.line}:${m.col}`
      row.addEventListener('click', (e) => {
        if (e.detail > 1) return
        this.cb.onOpenMatch({
          path: file.path,
          line: m.line,
          col: m.col,
          pin: false,
          preserveFocus: true
        })
      })
      row.addEventListener('dblclick', (e) => {
        e.preventDefault()
        this.cb.onOpenMatch({
          path: file.path,
          line: m.line,
          col: m.col,
          pin: true,
          preserveFocus: false
        })
      })
      matchesWrap.append(row)
    }

    group.append(header, matchesWrap)
    return group
  }
}

// ============================================================================
// 2. Command History Sidebar View (Mod+K / Activity Bar)
// ============================================================================

type HistoryDateBucket = 'Today' | 'Yesterday' | 'Earlier' | 'Imported'

function historyDateBucket(
  entry: HistoryEntry,
  startOfToday: number,
  startOfYesterday: number
): HistoryDateBucket {
  if (!isValidTimestamp(entry.startedAt)) {
    return isImportedEntry(entry) ? 'Imported' : 'Earlier'
  }
  if (entry.startedAt >= startOfToday) return 'Today'
  if (entry.startedAt >= startOfYesterday) return 'Yesterday'
  return 'Earlier'
}

export interface HistoryViewCallbacks {
  getRoot: () => string
  getCwd: () => string
  getSession?: () => string | undefined
  onOpenHistoryEntry: (entry: HistoryEntry, pin: boolean) => void
  onPasteToTerminal: (command: string, run: boolean) => void
}

export class HistorySidebarView {
  readonly el = h('div', 'sb-view sb-history-view')

  private entries: HistoryEntry[] = []
  private scope: HistoryScope = 'all'
  private recordedOnly = false
  private failedOnly = false
  private selectedId: number | null = null
  private sessionProvider: (() => string | undefined) | null = null
  private seq = 0
  private timer = 0

  private filterInput!: HTMLInputElement
  private clearSearchBtn!: HTMLButtonElement
  private scopeSelect!: HTMLSelectElement
  private recordedChip!: HTMLButtonElement
  private failedChip!: HTMLButtonElement
  private listEl = h('div', 'sb-history-list')

  constructor(private readonly cb: HistoryViewCallbacks) {
    this.build()
    window.addEventListener('byndery:history-changed', () => {
      void this.refresh()
    })
  }

  /** Optional live terminal session provider wired by main.ts for the "Terminal" scope. */
  setSessionProvider(fn: () => string | undefined): void {
    this.sessionProvider = fn
  }

  private currentSession(): string | undefined {
    return this.sessionProvider?.() || this.cb.getSession?.() || undefined
  }

  private build(): void {
    const bar = h('div', 'sb-view-toolbar sb-hist-toolbar')

    const box = h('div', 'vs-input-box sb-compact-input')
    box.append(svgIcon('search', 'ic vs-search-lead-ic'))

    this.filterInput = h('input', 'vs-input-inner')
    this.filterInput.type = 'text'
    this.filterInput.placeholder = 'Filter commands…'
    this.filterInput.spellcheck = false
    this.filterInput.dataset.ownKeys = ''
    this.filterInput.addEventListener('input', () => {
      this.clearSearchBtn.hidden = !this.filterInput.value
      window.clearTimeout(this.timer)
      this.timer = window.setTimeout(() => void this.refresh(), 130)
    })
    this.filterInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' && this.entries.length > 0) {
        e.preventDefault()
        this.focusRowAt(0)
      } else if (e.key === 'Escape' && this.filterInput.value) {
        e.preventDefault()
        this.filterInput.value = ''
        this.clearSearchBtn.hidden = true
        void this.refresh()
      }
    })

    this.clearSearchBtn = h('button', 'vs-inline-toggle')
    this.clearSearchBtn.type = 'button'
    this.clearSearchBtn.hidden = true
    this.clearSearchBtn.title = 'Clear filter'
    this.clearSearchBtn.setAttribute('aria-label', 'Clear filter')
    this.clearSearchBtn.append(svgIcon('close', 'ic'))
    this.clearSearchBtn.addEventListener('click', () => {
      this.filterInput.value = ''
      this.clearSearchBtn.hidden = true
      void this.refresh()
      this.filterInput.focus()
    })

    box.append(this.filterInput, this.clearSearchBtn)

    // Filter bar: Scope selector + Recorded & Failed toggles
    const filterBar = h('div', 'sb-hist-filter-bar')

    this.scopeSelect = h('select', 'vs-select sb-history-scope-sel')
    this.scopeSelect.setAttribute('aria-label', 'History scope')
    for (const [val, label] of [
      ['all', 'All Folders'],
      ['workspace', 'Workspace'],
      ['folder', 'Folder'],
      ['session', 'Terminal']
    ] as [HistoryScope, string][]) {
      const opt = h('option', '', label)
      opt.value = val
      this.scopeSelect.append(opt)
    }
    this.scopeSelect.addEventListener('change', () => {
      this.scope = this.scopeSelect.value as HistoryScope
      void this.refresh()
    })

    this.recordedChip = h('button', 'sb-filter-chip', 'Recorded')
    this.recordedChip.type = 'button'
    this.recordedChip.title = 'Recorded commands only'
    this.recordedChip.setAttribute('aria-pressed', 'false')
    this.recordedChip.addEventListener('click', () => {
      this.recordedOnly = !this.recordedOnly
      this.recordedChip.classList.toggle('is-active', this.recordedOnly)
      this.recordedChip.setAttribute('aria-pressed', String(this.recordedOnly))
      void this.refresh()
    })

    this.failedChip = h('button', 'sb-filter-chip is-danger-chip', 'Failed')
    this.failedChip.type = 'button'
    this.failedChip.title = 'Non-zero exit codes only'
    this.failedChip.setAttribute('aria-pressed', 'false')
    this.failedChip.addEventListener('click', () => {
      this.failedOnly = !this.failedOnly
      this.failedChip.classList.toggle('is-active', this.failedOnly)
      this.failedChip.setAttribute('aria-pressed', String(this.failedOnly))
      void this.refresh()
    })

    filterBar.append(this.scopeSelect, this.recordedChip, this.failedChip)
    bar.append(box, filterBar)

    this.listEl.setAttribute('role', 'listbox')
    this.listEl.setAttribute('aria-label', 'Command history')
    this.el.append(bar, this.listEl)
  }

  focus(): void {
    this.filterInput.focus()
    this.filterInput.select()
    void this.refresh()
  }

  async clearHistory(): Promise<void> {
    const res = await api.confirm(
      'Clear command history?',
      'All recorded commands and captured outputs will be deleted.',
      ['Clear History', 'Cancel']
    )
    if (res !== 0) return
    await api.history.clear()
    await this.refresh()
    showToast('Command history cleared.', 'info')
  }

  async refresh(): Promise<void> {
    const seq = ++this.seq
    try {
      const rows = await api.history.search({
        text: this.filterInput.value.trim(),
        scope: this.scope,
        source: this.recordedOnly ? 'recorded' : 'all',
        cwd: this.cb.getCwd(),
        root: this.cb.getRoot(),
        session: this.currentSession(),
        failedOnly: this.failedOnly || undefined,
        limit: 180
      })
      if (seq !== this.seq) return
      this.entries = rows
      this.render()
    } catch {
      if (seq !== this.seq) return
      this.listEl.replaceChildren(h('div', 'sb-empty-msg', 'Could not load command history.'))
    }
  }

  private focusRowAt(idx: number): void {
    const rows = this.listEl.querySelectorAll<HTMLElement>('.sb-hist-row')
    if (!rows.length) return
    const clamped = Math.max(0, Math.min(idx, rows.length - 1))
    const target = rows[clamped]
    const id = Number(target.dataset.entryId)
    if (Number.isFinite(id)) this.setSelected(id)
    target.focus()
    target.scrollIntoView({ block: 'nearest' })
  }

  private setSelected(id: number): void {
    this.selectedId = id
    for (const r of this.listEl.querySelectorAll<HTMLElement>('.sb-hist-row')) {
      const active = Number(r.dataset.entryId) === id
      r.classList.toggle('is-selected', active)
      r.setAttribute('aria-selected', String(active))
    }
  }

  private render(): void {
    this.listEl.replaceChildren()
    if (!this.entries.length) {
      const emptyMsg = this.failedOnly
        ? 'No failed commands.'
        : this.recordedOnly
          ? 'No recorded commands.'
          : this.filterInput.value.trim()
            ? 'No matching commands.'
            : 'No commands recorded.'
      this.listEl.append(h('div', 'sb-empty-msg', emptyMsg))
      return
    }

    const now = new Date()
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const startOfYesterday = startOfToday - 86_400_000

    const frag = document.createDocumentFragment()
    let currentBucket: HistoryDateBucket | null = null

    this.entries.forEach((entry, idx) => {
      const bucket = historyDateBucket(entry, startOfToday, startOfYesterday)
      if (bucket !== currentBucket) {
        currentBucket = bucket
        const head = h('div', 'sb-hist-group-head', bucket)
        head.setAttribute('role', 'presentation')
        frag.append(head)
      }

      const imported = isImportedEntry(entry)
      const failed = !imported && entry.exit != null && entry.exit !== 0
      const isSelected = this.selectedId === entry.id
      const row = h(
        'div',
        `sb-hist-row${isSelected ? ' is-selected' : ''}${imported ? ' is-imported' : ''}${failed ? ' is-failed' : ''}`
      )
      row.tabIndex = 0
      row.dataset.entryId = String(entry.id)
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(isSelected))

      const main = h('div', 'sb-hist-main')

      // Line 1: crisp monospace command + non-zero exit tag only
      const topLine = h('div', 'sb-hist-top')
      const firstLine = (entry.command.split('\n').find((l) => l.trim().length > 0) ?? entry.command).trim()
      const cmdEl = h('span', 'sb-hist-cmd', firstLine || entry.command)
      topLine.append(cmdEl)

      if (failed) {
        const exitTag = h('span', 'sb-hist-exit-tag', `exit ${entry.exit}`)
        exitTag.title = `Exit code ${entry.exit}`
        topLine.append(exitTag)
      }

      // Line 2: sparse high-signal metadata (folder basename · duration >= 100ms · relative time)
      const metaEl = h('div', 'sb-hist-meta')
      const parts: HTMLElement[] = []
      const relTime = formatRelativeTime(entry.startedAt)

      if (imported) {
        parts.push(h('span', 'sb-hist-meta-label', 'imported'))
        const shellName = formatShellName(entry.shell)
        if (shellName) parts.push(h('span', 'sb-hist-meta-label', shellName))
        if (relTime) parts.push(h('span', 'sb-hist-meta-time', relTime))
      } else {
        const folderName = entry.cwd ? basename(entry.cwd) || entry.cwd : ''
        if (folderName) parts.push(h('span', 'sb-hist-meta-cwd', folderName))
        if (typeof entry.durationMs === 'number' && entry.durationMs >= 100) {
          const dur = formatDurationMs(entry.durationMs)
          if (dur) parts.push(h('span', 'sb-hist-meta-dur', dur))
        }
        if (relTime) parts.push(h('span', 'sb-hist-meta-time', relTime))
      }

      parts.forEach((part, pIdx) => {
        if (pIdx > 0) {
          const sep = h('span', 'sb-hist-dot', '·')
          sep.setAttribute('aria-hidden', 'true')
          metaEl.append(sep)
        }
        metaEl.append(part)
      })

      main.append(topLine)
      if (parts.length > 0) main.append(metaEl)

      // Hover-only quiet icon actions: Run, Copy, Inspect
      const actions = h('div', 'sb-hist-actions')

      const runBtn = h('button', 'icon-btn sb-hist-act-run')
      runBtn.type = 'button'
      runBtn.title = 'Run'
      runBtn.setAttribute('aria-label', 'Run command')
      runBtn.append(svgIcon('play', 'ic'))
      runBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onPasteToTerminal(entry.command, true)
      })

      const copyBtn = h('button', 'icon-btn')
      copyBtn.type = 'button'
      copyBtn.title = 'Copy'
      copyBtn.setAttribute('aria-label', 'Copy command')
      copyBtn.append(svgIcon('copy', 'ic'))
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        api.clipboard.write(entry.command)
        showToast('Copied command', 'info', { durationMs: 1400 })
      })

      const inspectBtn = h('button', 'icon-btn')
      inspectBtn.type = 'button'
      inspectBtn.title = 'Inspect'
      inspectBtn.setAttribute('aria-label', 'Inspect command output')
      inspectBtn.append(svgIcon('eye', 'ic'))
      inspectBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.setSelected(entry.id)
        this.cb.onOpenHistoryEntry(entry, true)
      })

      actions.append(runBtn, copyBtn, inspectBtn)
      row.append(main, actions)

      const tipParts = [entry.command]
      if (failed) tipParts.push(`Exit ${entry.exit}`)
      if (entry.cwd) tipParts.push(toOsPath(entry.cwd))
      if (isValidTimestamp(entry.startedAt)) tipParts.push(new Date(entry.startedAt).toLocaleString())
      row.title = tipParts.join('\n')

      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return
        if (e.detail > 1) return
        this.setSelected(entry.id)
        this.cb.onOpenHistoryEntry(entry, false)
      })
      row.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('button')) return
        e.preventDefault()
        this.setSelected(entry.id)
        this.cb.onOpenHistoryEntry(entry, true)
      })
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        this.setSelected(entry.id)
        void this.openRowContextMenu(entry, { x: e.clientX, y: e.clientY })
      })
      row.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          this.focusRowAt(idx + 1)
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          if (idx === 0) this.filterInput.focus()
          else this.focusRowAt(idx - 1)
        } else if (e.key === 'Enter') {
          e.preventDefault()
          this.setSelected(entry.id)
          if (e.ctrlKey || e.metaKey || e.shiftKey) {
            this.cb.onPasteToTerminal(entry.command, true)
          } else {
            this.cb.onOpenHistoryEntry(entry, true)
          }
        } else if (e.key === 'Delete' || (e.key === 'Backspace' && e.shiftKey)) {
          e.preventDefault()
          void this.deleteEntry(entry)
        }
      })

      frag.append(row)
    })

    this.listEl.append(frag)
  }

  private async openRowContextMenu(entry: HistoryEntry, anchor: { x: number; y: number }): Promise<void> {
    const hasOutput = entry.outputBytes > 0
    const items: RichMenuItem[] = [
      { id: 'run', label: 'Run in Terminal', icon: 'play' },
      { id: 'paste', label: 'Paste to Terminal', icon: 'terminal' },
      { separator: true },
      { id: 'copy-cmd', label: 'Copy Command', icon: 'copy' },
      ...(hasOutput ? [{ id: 'copy-out', label: 'Copy Output', icon: 'clipboard' } satisfies RichMenuItem] : []),
      { id: 'details', label: 'Open Details', icon: 'eye' },
      { separator: true },
      { id: 'delete', label: 'Delete', icon: 'trash', danger: true }
    ]

    const picked = await popupMenu(items, anchor)
    if (!picked) return
    if (picked === 'run') {
      this.cb.onPasteToTerminal(entry.command, true)
    } else if (picked === 'paste') {
      this.cb.onPasteToTerminal(entry.command, false)
    } else if (picked === 'copy-cmd') {
      api.clipboard.write(entry.command)
      showToast('Copied command', 'info', { durationMs: 1500 })
    } else if (picked === 'copy-out') {
      const out = await api.history.output(entry.id).catch(() => null)
      if (out?.text) {
        api.clipboard.write(out.text)
        showToast('Copied output', 'success', { durationMs: 1500 })
      } else {
        showToast('No captured output available', 'info', { durationMs: 1500 })
      }
    } else if (picked === 'details') {
      this.cb.onOpenHistoryEntry(entry, true)
    } else if (picked === 'delete') {
      await this.deleteEntry(entry)
    }
  }

  private async deleteEntry(entry: HistoryEntry): Promise<void> {
    try {
      await api.history.remove(entry.id)
      if (this.selectedId === entry.id) this.selectedId = null
      await this.refresh()
      showToast('Deleted command from history', 'info', { durationMs: 1500 })
    } catch (err) {
      showToast('Could not delete command', 'error', { detail: String(err) })
    }
  }
}

// ============================================================================
// 3. Modern Extensions Sidebar View (Mod+Shift+X)
// ============================================================================

type ExtCategoryFilter = 'all' | 'languages' | 'office' | 'shells' | 'fonts' | 'tools'

const EXT_CATEGORY_PILLS: { id: ExtCategoryFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'languages', label: 'Languages' },
  { id: 'office', label: 'Office' },
  { id: 'shells', label: 'Shells' },
  { id: 'fonts', label: 'Fonts' },
  { id: 'tools', label: 'Tools' }
]

export interface ExtensionsViewCallbacks {
  onOpenExtensionTab: (packId: string, pin: boolean) => void
  onOpenMirrorSettings: () => void
  onPacksChanged: () => void
  onBadgeChange?: (count: number) => void
}

export class ExtensionsSidebarView {
  readonly el = h('div', 'sb-view sb-extensions-view')

  private packs: PackStatus[] = []
  private lspStatuses: LspServerStatus[] = []
  private query = ''
  private category: ExtCategoryFilter = 'all'
  private installedOpen = true
  private availableOpen = true
  private activeJobs = new Map<string, PackProgressEvent>()
  private selectedPackId: string | null = null

  private searchInput!: HTMLInputElement
  private clearBtn!: HTMLButtonElement
  private pillsEl = h('div', 'sb-ext-pills')
  private listEl = h('div', 'sb-ext-sections')

  constructor(private readonly cb: ExtensionsViewCallbacks) {
    this.build()
  }

  private build(): void {
    const bar = h('div', 'sb-view-toolbar sb-ext-toolbar')

    const box = h('div', 'vs-input-box sb-compact-input')
    box.append(svgIcon('search', 'ic vs-search-lead-ic'))

    this.searchInput = h('input', 'vs-input-inner')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search extensions…'
    this.searchInput.spellcheck = false
    this.searchInput.dataset.ownKeys = ''

    this.clearBtn = h('button', 'vs-inline-toggle')
    this.clearBtn.type = 'button'
    this.clearBtn.hidden = true
    this.clearBtn.title = 'Clear search'
    this.clearBtn.setAttribute('aria-label', 'Clear search')
    this.clearBtn.append(svgIcon('close', 'ic'))
    this.clearBtn.addEventListener('click', () => {
      this.searchInput.value = ''
      this.query = ''
      this.clearBtn.hidden = true
      this.render()
      this.searchInput.focus()
    })

    this.searchInput.addEventListener('input', () => {
      this.query = this.searchInput.value.trim().toLowerCase()
      this.clearBtn.hidden = !this.query
      this.render()
    })

    box.append(this.searchInput, this.clearBtn)

    this.renderCategoryPills()
    bar.append(box, this.pillsEl)
    this.el.append(bar, this.listEl)
  }

  private renderCategoryPills(): void {
    this.pillsEl.replaceChildren()
    for (const cat of EXT_CATEGORY_PILLS) {
      const btn = h('button', `sb-filter-chip${this.category === cat.id ? ' is-active' : ''}`, cat.label)
      btn.type = 'button'
      btn.setAttribute('aria-pressed', String(this.category === cat.id))
      btn.addEventListener('click', () => {
        if (this.category === cat.id) return
        this.category = cat.id
        this.renderCategoryPills()
        this.render()
      })
      this.pillsEl.append(btn)
    }
  }

  focus(): void {
    this.searchInput.focus()
    this.searchInput.select()
    if (!this.packs.length) void this.load(false)
    else void this.refreshLspStatuses()
  }

  setPacks(packs: PackStatus[]): void {
    this.packs = packs
    const actionable = packs.filter((p) => p.installed && (!p.healthy || p.updateAvailable)).length
    this.cb.onBadgeChange?.(actionable)
    this.render()
    void this.refreshLspStatuses()
  }

  private async refreshLspStatuses(): Promise<void> {
    try {
      const lsps = await api.lsp.statuses()
      this.lspStatuses = lsps
      this.render()
    } catch {
      // Ignore transient LSP query failures
    }
  }

  async load(userInitiated = false): Promise<void> {
    try {
      const [list, lsps] = await Promise.all([
        api.packs.list(),
        api.lsp.statuses().catch(() => this.lspStatuses)
      ])
      this.lspStatuses = lsps
      this.packs = list
      const actionable = list.filter((p) => p.installed && (!p.healthy || p.updateAvailable)).length
      this.cb.onBadgeChange?.(actionable)
      this.render()
      if (userInitiated) showToast('Extensions refreshed.', 'info', { durationMs: 1600 })
    } catch (err) {
      if (userInitiated) showToast('Could not refresh extensions.', 'error', { detail: String(err) })
    }
  }

  private matchesCategory(p: PackStatus): boolean {
    if (this.category === 'all') return true
    const k = p.manifest.kind
    if (this.category === 'languages') return k === 'language'
    if (this.category === 'office') return k === 'office-editor'
    if (this.category === 'shells') return k === 'shell-env' || k === 'prompt'
    if (this.category === 'fonts') return k === 'font'
    if (this.category === 'tools') return k === 'cli-tools' || k === 'theme-bundle'
    return true
  }

  private matchesQuery(p: PackStatus): boolean {
    if (!this.query) return true
    const m = p.manifest
    const hay = [
      m.name,
      m.id,
      m.summary,
      m.description,
      m.kind,
      m.publisher ?? '',
      ...(m.tags ?? []),
      ...(m.provides.bins ?? []),
      ...(m.provides.lsp ?? []).map((l) => `${l.name} ${l.command} ${l.languageIds.join(' ')} ${l.extensions.join(' ')}`),
      ...(m.provides.grammars ?? []).map((g) => `${g.name} ${g.extensions.join(' ')}`),
      ...(m.provides.fonts ?? []).map((f) => f.family),
      m.provides.editorEngine?.name ?? '',
      ...(m.provides.editorEngine?.extensions ?? [])
    ]
      .join(' ')
      .toLowerCase()
    return hay.includes(this.query)
  }

  private getLspReadiness(status: PackStatus): 'none' | 'running' | 'ready' | 'missing' {
    const specs = status.manifest.provides.lsp
    if (!specs?.length) return 'none'
    const matched = specs.map(
      (sp) =>
        this.lspStatuses.find((s) => s.packId === status.manifest.id && s.command === sp.command) ??
        this.lspStatuses.find((s) => s.command === sp.command)
    )
    if (matched.some((s) => s?.running)) return 'running'
    if (matched.every((s) => s?.available)) return 'ready'
    if (matched.some((s) => s && !s.available)) return 'missing'
    // If statuses loaded and none found for this pack, mark missing when installed
    if (this.lspStatuses.length > 0 && status.installed) return 'missing'
    return 'none'
  }

  private buildMicroMeta(status: PackStatus, lspState: 'none' | 'running' | 'ready' | 'missing'): string {
    const m = status.manifest
    const p = m.provides
    const bytes = status.installedSizeBytes || status.downloadSizeBytes || estimateManifestBytes(status)
    const sizeStr = bytes > 0 ? formatByteSize(bytes) : ''
    const bits: string[] = []

    if (p.lsp?.length) {
      bits.push('LSP')
      const exts = [...new Set(p.lsp.flatMap((l) => l.extensions))].slice(0, 3)
      if (exts.length) bits.push(exts.map((e) => (e.startsWith('.') ? e : `.${e}`)).join(' '))
      if (status.installed) {
        if (lspState === 'running') bits.push('Running')
        else if (lspState === 'ready') bits.push('Ready')
        else if (lspState === 'missing') bits.push('Binary needed')
      } else {
        bits.push('Instant')
      }
    } else if (p.grammars?.length) {
      bits.push('Grammars')
      bits.push(`${p.grammars.length} langs`)
      bits.push('Offline')
    } else if (p.editorEngine) {
      bits.push('Office')
      const exts = p.editorEngine.extensions.slice(0, 3)
      if (exts.length) bits.push(exts.map((e) => (e.startsWith('.') ? e : `.${e}`)).join(' '))
      if (sizeStr) bits.push(sizeStr)
    } else if (p.bins?.length && m.kind === 'cli-tools') {
      bits.push('CLI')
      bits.push(p.bins.slice(0, 3).join(' '))
      if (sizeStr) bits.push(sizeStr)
    } else if (p.fonts?.length) {
      bits.push('Font')
      const n = p.fonts.length
      bits.push(n > 1 ? `${n} weights` : '1 face')
      if (sizeStr) bits.push(sizeStr)
    } else if (m.kind === 'prompt') {
      bits.push('Prompt')
      if (p.prompt === 'p10k') bits.push('Powerlevel10k')
      else if (p.prompt === 'starship') bits.push('Starship')
      if (sizeStr) bits.push(sizeStr)
    } else if (m.kind === 'shell-env') {
      bits.push('Shell')
      if (p.profiles?.length) bits.push(p.profiles.join(', '))
      if (sizeStr) bits.push(sizeStr)
    } else {
      bits.push(extensionBadgeSpec(m).categoryLabel)
      if (sizeStr) bits.push(sizeStr)
    }

    if (!m.official) bits.push('Third-Party')
    return bits.join(' · ')
  }

  private render(): void {
    this.listEl.replaceChildren()
    const filtered = this.packs.filter((p) => this.matchesCategory(p) && this.matchesQuery(p))
    const installed = filtered.filter((p) => p.installed)
    const available = filtered.filter((p) => !p.installed)

    this.listEl.append(
      this.buildAccordionSection('Installed', installed, this.installedOpen, (next) => {
        this.installedOpen = next
      }),
      this.buildAccordionSection('Available', available, this.availableOpen, (next) => {
        this.availableOpen = next
      })
    )
  }

  private buildAccordionSection(
    title: string,
    items: PackStatus[],
    initialOpen: boolean,
    onToggle: (open: boolean) => void
  ): HTMLElement {
    const sec = h('section', `sb-accordion sb-ext-accordion${initialOpen ? ' is-open' : ''}`)
    const head = h('button', 'sb-accordion-head sb-ext-acc-head')
    head.type = 'button'
    head.setAttribute('aria-expanded', String(initialOpen))
    head.append(
      svgIcon('chevronRight', 'sb-accordion-chev'),
      h('span', 'sb-accordion-title', title),
      h('span', 'sb-ext-acc-count', String(items.length))
    )

    const body = h('div', 'sb-accordion-body')
    body.hidden = !initialOpen

    head.addEventListener('click', () => {
      const next = !sec.classList.contains('is-open')
      sec.classList.toggle('is-open', next)
      head.setAttribute('aria-expanded', String(next))
      body.hidden = !next
      onToggle(next)
    })

    if (!items.length) {
      body.append(h('div', 'sb-empty-msg', this.query || this.category !== 'all' ? 'No matching extensions.' : 'None.'))
    } else {
      for (const p of items) {
        body.append(this.buildExtensionRow(p))
      }
    }

    sec.append(head, body)
    return sec
  }

  private buildExtensionRow(status: PackStatus): HTMLElement {
    const m = status.manifest
    const job = this.activeJobs.get(m.id)
    const busy = Boolean(job && job.stage !== 'done' && job.stage !== 'error' && job.stage !== 'cancelled')
    const lspState = this.getLspReadiness(status)
    const lspMissing = status.installed && lspState === 'missing'
    const needsAttn = status.installed && (!status.healthy || status.updateAvailable || lspMissing)

    const row = h('div', `sb-ext-row${this.selectedPackId === m.id ? ' is-selected' : ''}${busy ? ' is-busy' : ''}`)
    row.tabIndex = 0

    // Compact 30x30 architectural emblem
    const emblem = renderExtensionEmblem(m, {
      size: 'sm',
      installed: status.installed,
      statusDot: status.installed ? (needsAttn ? 'warn' : 'ok') : null
    })

    const info = h('div', 'sb-ext-info')

    // Line 1: Semibold title + inline mono version + quiet right action
    const topLine = h('div', 'sb-ext-top')
    const titleGroup = h('div', 'sb-ext-title-group')
    titleGroup.append(h('span', 'sb-ext-name', m.name))
    const verText = `v${status.installedVersion || m.version}`
    titleGroup.append(h('span', 'sb-ext-ver-tag', verText))
    topLine.append(titleGroup)

    const actSlot = h('div', 'sb-ext-act')
    if (busy && job) {
      const pct = Math.max(0, Math.min(100, Math.round((job.fraction || 0) * 100)))
      actSlot.append(h('span', 'sb-ext-prog', `${pct}%`))
    } else if (!status.supported) {
      actSlot.append(h('span', 'sb-ext-badge-muted', 'Other OS'))
    } else if (!status.installed) {
      const btn = h('button', 'sb-ext-install-btn', 'Install')
      btn.type = 'button'
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.installOrRepair(status, false)
      })
      actSlot.append(btn)
    } else if (!status.healthy) {
      const btn = h('button', 'sb-ext-act-btn is-warn', 'Repair')
      btn.type = 'button'
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.installOrRepair(status, true)
      })
      actSlot.append(btn)
    } else if (status.updateAvailable) {
      const btn = h('button', 'sb-ext-act-btn is-primary', 'Update')
      btn.type = 'button'
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.installOrRepair(status, false)
      })
      actSlot.append(btn)
    } else if (lspMissing) {
      const btn = h('button', 'sb-ext-act-btn is-warn', 'Setup')
      btn.type = 'button'
      btn.title = 'Language server binary not found on PATH'
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.selectedPackId = m.id
        this.cb.onOpenExtensionTab(m.id, true)
      })
      actSlot.append(btn)
    } else {
      const gearBtn = h('button', 'icon-btn sb-ext-gear')
      gearBtn.type = 'button'
      gearBtn.title = 'Manage extension'
      gearBtn.setAttribute('aria-label', `Manage ${m.name}`)
      gearBtn.append(svgIcon('gear', 'ic'))
      gearBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.openPackContextMenu(status, gearBtn)
      })
      actSlot.append(gearBtn)
    }
    topLine.append(actSlot)

    // Line 2: clean 1-line truncated summary (no multi-line bloat)
    const sumLine = h('div', 'sb-ext-summary', m.summary)

    info.append(topLine, sumLine)
    row.append(emblem, info)

    const microMeta = this.buildMicroMeta(status, lspState)
    row.title = [ `${m.name} (${verText})`, m.summary, microMeta ].filter(Boolean).join('\n')

    // Bottom-edge 2px accent progress bar when installing
    if (busy && job) {
      const pct = Math.max(4, Math.min(100, Math.round((job.fraction || 0) * 100)))
      const bar = h('div', 'sb-ext-progress-bar')
      bar.style.width = `${pct}%`
      row.append(bar)
    }

    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return
      this.selectedPackId = m.id
      for (const el of this.listEl.querySelectorAll('.sb-ext-row')) {
        el.classList.toggle('is-selected', el === row)
      }
      this.cb.onOpenExtensionTab(m.id, e.detail > 1)
    })
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      void this.openPackContextMenu(status, row)
    })
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        this.selectedPackId = m.id
        this.cb.onOpenExtensionTab(m.id, true)
      }
    })

    return row
  }

  private async openPackContextMenu(status: PackStatus, anchor: HTMLElement): Promise<void> {
    const m = status.manifest
    const items: RichMenuItem[] = [
      { id: 'open', label: 'Open Extension Details', icon: 'extensions' }
    ]
    if (!status.installed && status.supported) {
      items.push({ id: 'install', label: 'Install', icon: 'download' })
    } else if (status.installed) {
      if (status.updateAvailable) items.push({ id: 'update', label: `Update to v${m.version}`, icon: 'download' })
      items.push(
        { id: 'repair', label: 'Repair', icon: 'refresh' },
        { separator: true },
        { id: 'uninstall', label: 'Uninstall', icon: 'trash', danger: true }
      )
    }
    items.push({ separator: true }, { id: 'copy-id', label: 'Copy Extension ID', icon: 'copy' })

    const picked = await popupMenu(items, anchorFromElement(anchor, { align: 'left' }))
    if (!picked) return
    if (picked === 'open') this.cb.onOpenExtensionTab(m.id, true)
    else if (picked === 'install' || picked === 'update') await this.installOrRepair(status, false)
    else if (picked === 'repair') await this.installOrRepair(status, true)
    else if (picked === 'uninstall') {
      const choice = await api.confirm(
        `Uninstall "${m.name}"?`,
        'Installed extension files will be removed from disk.',
        ['Uninstall', 'Cancel']
      )
      if (choice === 0) {
        try {
          await api.packs.uninstall(m.id)
          await this.load(false)
          this.cb.onPacksChanged()
          showToast(`Uninstalled "${m.name}".`, 'info')
        } catch (err) {
          showToast('Uninstall failed', 'error', { detail: String(err) })
        }
      }
    } else if (picked === 'copy-id') {
      api.clipboard.write(m.id)
      showToast(`Copied extension ID: ${m.id}`, 'info', { durationMs: 1600 })
    }
  }

  private async installOrRepair(status: PackStatus, isRepair: boolean): Promise<void> {
    const id = status.manifest.id
    if (this.activeJobs.has(id)) return

    if (!isRepair && !status.installed) {
      const m = status.manifest
      const notice = m.provides.editorEngine?.licenseNotice?.trim()
      const isCopyleft = /\bA?GPL\b/i.test(m.license ?? '')
      if (notice || isCopyleft) {
        const detail =
          notice ||
          `${m.name} is distributed under ${m.license}. It installs as an optional standalone extension in your local data directory.`
        const choice = await api.confirm(
          `Install ${m.name} (${m.license || 'Third-Party License'})?`,
          detail,
          ['Accept & Install', 'Cancel']
        )
        if (choice !== 0) return
      }
    }

    this.activeJobs.set(id, { packId: id, stage: 'downloading', fraction: 0 })
    this.render()

    try {
      const onProg = (ev: PackProgressEvent) => {
        this.activeJobs.set(id, ev)
        this.render()
      }
      if (isRepair) await api.packs.repair(id, onProg)
      else await api.packs.install(id, onProg)
      this.activeJobs.delete(id)
      await this.load(false)
      this.cb.onPacksChanged()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(`${isRepair ? 'Repaired' : 'Installed'} "${status.manifest.name}".`, 'success')
    } catch (err) {
      this.activeJobs.delete(id)
      this.render()
      if (!/cancel/i.test(String(err))) {
        showToast('Extension operation failed', 'error', { detail: String(err) })
      }
    }
  }
}

function estimateManifestBytes(status: PackStatus): number {
  const first = Object.values(status.manifest.platforms ?? {})[0]
  return (first?.artifacts ?? []).reduce((acc, a) => acc + (a.size || 0), 0)
}

// ============================================================================
// 4. Integrations Sidebar View (Bridges, Client Configs, System Integration)
// ============================================================================

interface ClientConfigRowSpec {
  id: string
  name: string
  icon: IconName
  targetPath: string
  snippet: string
  priority: number
}

function normalizeClientConfigs(snippets: McpSnippet[]): ClientConfigRowSpec[] {
  const valid = snippets.filter(
    (s) => !/127\.0\.0\.1:0\b/.test(s.snippet) && !/<enable-mcp/i.test(s.snippet)
  )
  const out: ClientConfigRowSpec[] = []

  for (const s of valid) {
    const low = s.agent.toLowerCase()
    if (low.includes('claude')) {
      out.push({
        id: 'claude',
        name: 'Claude Code',
        icon: 'terminal',
        targetPath: s.configPath || '~/.claude.json',
        snippet: s.snippet,
        priority: 1
      })
    } else if (low.includes('cursor') && low.includes('windsurf')) {
      out.push(
        {
          id: 'cursor',
          name: 'Cursor',
          icon: 'code',
          targetPath: '~/.cursor/mcp.json',
          snippet: s.snippet,
          priority: 2
        },
        {
          id: 'windsurf',
          name: 'Windsurf',
          icon: 'code',
          targetPath: '~/.codeium/windsurf/mcp_config.json',
          snippet: s.snippet,
          priority: 4
        }
      )
    } else if (low.includes('codex')) {
      out.push({
        id: 'codex',
        name: 'Codex',
        icon: 'terminal',
        targetPath: s.configPath || '~/.codex/config.toml',
        snippet: s.snippet,
        priority: 3
      })
    } else if (low.includes('gemini') || low.includes('antigravity')) {
      out.push({
        id: 'gemini',
        name: 'Gemini CLI',
        icon: 'terminal',
        targetPath: s.configPath || '~/.gemini/settings.json',
        snippet: s.snippet,
        priority: 5
      })
    } else if (low.includes('editor') || low.includes('git')) {
      out.push({
        id: 'git',
        name: 'Git $EDITOR',
        icon: 'gitBranch',
        targetPath: s.configPath || '~/.gitconfig',
        snippet: s.snippet,
        priority: 6
      })
    } else {
      out.push({
        id: s.agent,
        name: s.agent,
        icon: 'plug',
        targetPath: s.configPath || '',
        snippet: s.snippet,
        priority: 10
      })
    }
  }

  out.sort((a, b) => a.priority - b.priority)
  return out
}

export interface IntegrationsViewCallbacks {
  getSettingsState: () => SettingsState
  onOpenInExternalIde: () => void
  onOpenSettingsSection: (section: string) => void
}

export class IntegrationsSidebarView {
  readonly el = h('div', 'sb-view sb-integrations-view')

  private status: IntegrationStatus | null = null
  private ides: DetectedIde[] = []
  private snippets: McpSnippet[] = []
  private lspStatuses: LspServerStatus[] = []

  constructor(private readonly cb: IntegrationsViewCallbacks) {
    this.render()
  }

  setStatus(status: IntegrationStatus | null, ides?: DetectedIde[]): void {
    this.status = status
    if (ides?.length) this.ides = ides
    else if (status?.detectedIdes?.length) this.ides = status.detectedIdes
    void this.loadAuxiliary()
    this.render()
  }

  syncSettings(): void {
    this.render()
  }

  async refresh(userInitiated = false): Promise<void> {
    try {
      const [st, ides, snips, lsps] = await Promise.all([
        api.integrations.status(),
        api.editors.detect().catch(() => [] as DetectedIde[]),
        api.integrations.snippets().catch(() => [] as McpSnippet[]),
        api.lsp.statuses().catch(() => this.lspStatuses)
      ])
      this.status = st
      this.ides = ides.length ? ides : st.detectedIdes
      this.snippets = snips
      this.lspStatuses = lsps
      this.render()
      if (userInitiated) showToast('Integrations refreshed.', 'info', { durationMs: 1500 })
    } catch (err) {
      if (userInitiated) showToast('Could not refresh integrations', 'error', { detail: String(err) })
    }
  }

  private async loadAuxiliary(): Promise<void> {
    try {
      const [snips, lsps] = await Promise.all([
        api.integrations.snippets().catch(() => this.snippets),
        api.lsp.statuses().catch(() => this.lspStatuses)
      ])
      this.snippets = snips
      this.lspStatuses = lsps
      this.render()
    } catch {
      // Ignore transient bridge init
    }
  }

  private render(): void {
    const state = this.cb.getSettingsState()
    const it = state.effective.integrations
    const st = this.status

    this.el.replaceChildren()
    const scroll = h('div', 'sb-int-scroll')

    // 1. Agent Bridges
    const bridgeSec = h('section', 'sb-int-section')
    bridgeSec.append(this.makeSectionHead('Agent Bridges'))

    const claudeLive = Boolean(it.claudeIdeBridge && st?.claudeBridgePort)
    const claudeEndpoint = !it.claudeIdeBridge
      ? 'off'
      : st?.claudeBridgePort
        ? st.claudeClients > 0
          ? `:${st.claudeBridgePort} · ${st.claudeClients}`
          : `:${st.claudeBridgePort}`
        : 'starting'
    const claudeTip = claudeLive
      ? `127.0.0.1:${st!.claudeBridgePort} (${st!.claudeClients} connected)`
      : 'Claude Code IDE bridge'

    bridgeSec.append(
      this.makeBridgeRow({
        name: 'Claude Code IDE',
        endpoint: claudeEndpoint,
        tooltip: claudeTip,
        live: claudeLive,
        checked: !!it.claudeIdeBridge,
        copyValue: claudeLive ? `127.0.0.1:${st!.claudeBridgePort}` : null,
        copyLabel: 'Copy endpoint',
        copyToast: 'Copied Claude bridge endpoint',
        onToggle: (v) => void api.settings.set(['integrations', 'claudeIdeBridge'], v)
      })
    )

    const mcpLive = Boolean(it.mcpServer && st?.mcpServerPort)
    const mcpEndpoint = !it.mcpServer
      ? 'off'
      : st?.mcpServerPort
        ? `:${st.mcpServerPort}`
        : 'starting'
    const mcpUrl = mcpLive ? `http://127.0.0.1:${st!.mcpServerPort}/mcp` : ''
    const mcpCopyPayload = mcpLive
      ? st?.mcpToken
        ? `${mcpUrl}\nAuthorization: Bearer ${st.mcpToken}`
        : mcpUrl
      : null

    bridgeSec.append(
      this.makeBridgeRow({
        name: 'MCP Server',
        endpoint: mcpEndpoint,
        tooltip: mcpLive ? mcpUrl : 'Local Streamable HTTP MCP server',
        live: mcpLive,
        checked: !!it.mcpServer,
        copyValue: mcpCopyPayload,
        copyLabel: st?.mcpToken ? 'Copy endpoint & token' : 'Copy endpoint',
        copyToast: st?.mcpToken ? 'Copied MCP endpoint and token' : 'Copied MCP endpoint',
        onToggle: (v) => void api.settings.set(['integrations', 'mcpServer'], v)
      })
    )

    // 2. Client Configs
    const configSec = h('section', 'sb-int-section')
    configSec.append(this.makeSectionHead('Client Configs'))

    const configs = normalizeClientConfigs(this.snippets)
    if (configs.length > 0) {
      for (const cfg of configs) {
        configSec.append(this.makeClientConfigRow(cfg))
      }
    } else {
      configSec.append(
        h('div', 'sb-int-empty-row', it.mcpServer ? 'Waiting for MCP endpoint…' : 'Enable MCP Server to copy configs.')
      )
    }

    // 3. System Integration
    const sysSec = h('section', 'sb-int-section')
    sysSec.append(this.makeSectionHead('System Integration'))

    // CLI on PATH status row
    const cliReady = Boolean(st?.cliOnPath || st?.appPaths)
    sysSec.append(
      this.makeStatusRow(
        'CLI on PATH',
        st == null ? '…' : cliReady ? 'byndery-cli' : 'not found',
        cliReady ? 'live' : 'off',
        st == null ? 'Checking CLI status' : cliReady ? 'byndery-cli is registered on PATH' : 'byndery-cli is not on PATH'
      )
    )

    // Explorer Context Menu & OS hooks
    if (api.platform === 'win32') {
      sysSec.append(
        this.makeSwitchRow(
          'Explorer Context Menu',
          !!it.explorerMenu,
          'Register folder menu in File Explorer',
          (v) => void api.settings.set(['integrations', 'explorerMenu'], v)
        ),
        this.makeSwitchRow(
          'Explorer File Menu',
          it.explorerFileMenu !== false,
          'Register file menu in File Explorer',
          (v) => void api.settings.set(['integrations', 'explorerFileMenu'], v)
        ),
        this.makeSwitchRow(
          'Git Bash for Claude',
          !!it.gitBashForApps,
          st?.gitBashPath ? toOsPath(st.gitBashPath) : 'Export CLAUDE_CODE_GIT_BASH_PATH',
          (v) => void api.settings.set(['integrations', 'gitBashForApps'], v)
        ),
        this.makeSwitchRow(
          'Binaries on User PATH',
          !!it.toolsOnPath,
          'Add extension binaries to Windows User PATH',
          (v) => void api.settings.set(['integrations', 'toolsOnPath'], v)
        )
      )
    } else {
      sysSec.append(
        this.makeSwitchRow(
          'Binaries on Terminal PATH',
          !!state.effective.packs.addBinsToPath,
          'Add extension binaries to integrated terminal PATH',
          (v) => void api.settings.set(['packs', 'addBinsToPath'], v)
        )
      )
    }

    // External IDE inline selector row
    sysSec.append(this.makeExternalIdeRow(it.defaultIde || 'auto'))

    // Active Language Servers summary + compact tabular list
    const uniqueLsps = this.dedupeLspStatuses()
    const runningCount = uniqueLsps.filter((s) => s.running).length
    const availCount = uniqueLsps.filter((s) => s.available).length
    const lspSummary =
      runningCount > 0
        ? `${runningCount} active`
        : availCount > 0
          ? `${availCount} ready`
          : uniqueLsps.length > 0
            ? `${uniqueLsps.length} missing`
            : '0 active'

    sysSec.append(
      this.makeStatusRow(
        'Language Servers',
        lspSummary,
        runningCount > 0 ? 'live' : availCount > 0 ? 'ready' : 'off',
        `${runningCount} active, ${availCount} available`
      )
    )

    if (uniqueLsps.length > 0) {
      const lspList = h('div', 'sb-int-lsp-list')
      for (const lsp of uniqueLsps) {
        const row = h('div', 'sb-int-lsp-row')
        const dotCls = lsp.running ? 'is-live' : lsp.available ? 'is-ready' : 'is-warn'
        const dot = h('span', `sb-status-dot ${dotCls}`)
        const cmd = h('span', 'sb-int-lsp-cmd', lsp.command)
        const stateText = lsp.running ? 'active' : lsp.available ? 'ready' : 'missing'
        const lang = h('span', 'sb-int-lsp-meta', `${lsp.languageId} · ${stateText}`)
        row.append(dot, cmd, lang)
        row.title = lsp.resolvedPath
          ? `${lsp.command} (${lsp.resolvedPath})`
          : lsp.installCommand
            ? `${lsp.command} — ${lsp.installCommand}`
            : lsp.command
        lspList.append(row)
      }
      sysSec.append(lspList)
    }

    scroll.append(bridgeSec, configSec, sysSec)
    this.el.append(scroll)
  }

  private dedupeLspStatuses(): LspServerStatus[] {
    const seen = new Set<string>()
    const out: LspServerStatus[] = []
    for (const s of this.lspStatuses) {
      const key = `${s.command}:${s.languageId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(s)
    }
    return out
  }

  private makeSectionHead(title: string): HTMLElement {
    return h('div', 'sb-int-section-head', title)
  }

  private makeToggleSwitch(checked: boolean, label: string, onChange: (next: boolean) => void): HTMLButtonElement {
    const btn = h('button', `sb-int-switch${checked ? ' is-on' : ''}`)
    btn.type = 'button'
    btn.setAttribute('role', 'switch')
    btn.setAttribute('aria-checked', String(checked))
    btn.setAttribute('aria-label', label)
    btn.append(h('span', 'sb-int-switch-thumb'))
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      onChange(!checked)
    })
    return btn
  }

  private makeBridgeRow(opts: {
    name: string
    endpoint: string
    tooltip: string
    live: boolean
    checked: boolean
    copyValue: string | null
    copyLabel: string
    copyToast: string
    onToggle: (next: boolean) => void
  }): HTMLElement {
    const row = h('div', 'sb-int-row')
    row.title = opts.tooltip

    const dot = h('span', `sb-status-dot${opts.live ? ' is-live' : ''}`)
    const nameEl = h('span', 'sb-int-name', opts.name)
    const valEl = h('span', `sb-int-mono${opts.live ? ' is-live' : ''}`, opts.endpoint)

    const right = h('div', 'sb-int-right')
    right.append(valEl)

    if (opts.copyValue) {
      const copyBtn = h('button', 'icon-btn sb-int-icon-btn')
      copyBtn.type = 'button'
      copyBtn.title = opts.copyLabel
      copyBtn.setAttribute('aria-label', opts.copyLabel)
      copyBtn.append(svgIcon('copy', 'ic'))
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        api.clipboard.write(opts.copyValue!)
        showToast(opts.copyToast, 'info', { durationMs: 1500 })
      })
      right.append(copyBtn)
    }

    right.append(this.makeToggleSwitch(opts.checked, opts.name, opts.onToggle))
    row.append(dot, nameEl, right)
    return row
  }

  private makeClientConfigRow(cfg: ClientConfigRowSpec): HTMLElement {
    const row = h('div', 'sb-int-row sb-int-cfg-row')
    row.title = `${cfg.name} — ${cfg.targetPath || 'Copy configuration'}`

    const ic = svgIcon(cfg.icon, 'ic sb-int-row-ic')
    const nameEl = h('span', 'sb-int-name', cfg.name)
    const pathEl = h('span', 'sb-int-path', cfg.targetPath)

    const copyBtn = h('button', 'icon-btn sb-int-icon-btn')
    copyBtn.type = 'button'
    copyBtn.title = `Copy ${cfg.name} config`
    copyBtn.setAttribute('aria-label', `Copy ${cfg.name} config`)
    copyBtn.append(svgIcon('copy', 'ic'))
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      api.clipboard.write(cfg.snippet)
      showToast(`Copied ${cfg.name} config`, 'info', { durationMs: 1500 })
    })

    row.append(ic, nameEl, pathEl, copyBtn)
    return row
  }

  private makeSwitchRow(
    label: string,
    checked: boolean,
    tooltip: string,
    onChange: (next: boolean) => void
  ): HTMLElement {
    const row = h('div', 'sb-int-row')
    row.title = tooltip
    row.append(h('span', 'sb-int-name', label), this.makeToggleSwitch(checked, label, onChange))
    return row
  }

  private makeStatusRow(
    label: string,
    value: string,
    state: 'live' | 'ready' | 'off',
    tooltip: string
  ): HTMLElement {
    const row = h('div', 'sb-int-row')
    row.title = tooltip
    const dotCls = state === 'live' ? 'is-live' : state === 'ready' ? 'is-ready' : ''
    const right = h('div', 'sb-int-right')
    right.append(h('span', `sb-status-dot ${dotCls}`), h('span', 'sb-int-mono', value))
    row.append(h('span', 'sb-int-name', label), right)
    return row
  }

  private makeExternalIdeRow(currentIde: string): HTMLElement {
    const row = h('div', 'sb-int-row sb-int-ide-row')

    const label = h('span', 'sb-int-name', 'External IDE')
    const controls = h('div', 'sb-int-ide-controls')

    const ideSel = h('select', 'vs-select sb-int-select')
    ideSel.setAttribute('aria-label', 'External IDE')
    const availIdes = this.ides.filter((i) => i.available)
    const firstAvail = availIdes[0]
    const autoOpt = h('option', '', firstAvail ? `Auto (${firstAvail.name})` : 'Auto')
    autoOpt.value = 'auto'
    ideSel.append(autoOpt)
    for (const ide of this.ides) {
      const opt = h('option', '', ide.available ? ide.name : `${ide.name} (missing)`)
      opt.value = ide.id
      ideSel.append(opt)
    }
    const customOpt = h('option', '', 'Custom')
    customOpt.value = 'custom'
    ideSel.append(customOpt)
    ideSel.value = currentIde
    ideSel.addEventListener('change', () => {
      void api.settings.set(['integrations', 'defaultIde'], ideSel.value)
    })

    const openBtn = h('button', 'icon-btn sb-int-icon-btn')
    openBtn.type = 'button'
    openBtn.title = 'Open active file in external IDE'
    openBtn.setAttribute('aria-label', 'Open active file in external IDE')
    openBtn.append(svgIcon('externalLink', 'ic'))
    openBtn.addEventListener('click', () => this.cb.onOpenInExternalIde())

    controls.append(ideSel, openBtn)
    row.append(label, controls)
    return row
  }
}
