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

  /** Optional live terminal session provider wired by main.ts for the "This Terminal" scope. */
  setSessionProvider(fn: () => string | undefined): void {
    this.sessionProvider = fn
  }

  private currentSession(): string | undefined {
    return this.sessionProvider?.() || this.cb.getSession?.() || undefined
  }

  private build(): void {
    const bar = h('div', 'sb-view-toolbar sb-hist-toolbar')

    const box = h('div', 'vs-input-box')
    box.append(svgIcon('search', 'ic vs-search-lead-ic'))

    this.filterInput = h('input', 'vs-input-inner')
    this.filterInput.type = 'text'
    this.filterInput.placeholder = 'Filter commands & output…'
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
    this.clearSearchBtn.title = 'Clear Filter'
    this.clearSearchBtn.append(svgIcon('close', 'ic'))
    this.clearSearchBtn.addEventListener('click', () => {
      this.filterInput.value = ''
      this.clearSearchBtn.hidden = true
      void this.refresh()
      this.filterInput.focus()
    })

    box.append(this.filterInput, this.clearSearchBtn)

    // Filter bar: Scope dropdown + Recorded & Failed toggle chips
    const filterBar = h('div', 'sb-hist-filter-bar')

    this.scopeSelect = h('select', 'vs-select sb-history-scope-sel')
    this.scopeSelect.setAttribute('aria-label', 'History scope')
    for (const [val, label] of [
      ['all', 'All Folders'],
      ['workspace', 'Workspace'],
      ['folder', 'Current Folder'],
      ['session', 'This Terminal']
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
    this.recordedChip.title = 'Show commands recorded by Byndery (hide imported shell history)'
    this.recordedChip.setAttribute('aria-pressed', 'false')
    this.recordedChip.addEventListener('click', () => {
      this.recordedOnly = !this.recordedOnly
      this.recordedChip.classList.toggle('is-active', this.recordedOnly)
      this.recordedChip.setAttribute('aria-pressed', String(this.recordedOnly))
      void this.refresh()
    })

    this.failedChip = h('button', 'sb-filter-chip is-danger-chip', 'Failed')
    this.failedChip.type = 'button'
    this.failedChip.title = 'Show failed commands only (non-zero exit code)'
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
        ? 'No failed commands match.'
        : this.recordedOnly
          ? 'No Byndery-recorded commands yet.'
          : this.filterInput.value.trim()
            ? 'No matching commands.'
            : 'No commands recorded yet.'
      this.listEl.append(h('div', 'sb-empty-msg', emptyMsg))
      return
    }

    const frag = document.createDocumentFragment()
    this.entries.forEach((entry, idx) => {
      const imported = isImportedEntry(entry)
      const isSelected = this.selectedId === entry.id
      const row = h('div', `sb-hist-row${isSelected ? ' is-selected' : ''}${imported ? ' is-imported' : ''}`)
      row.tabIndex = 0
      row.dataset.entryId = String(entry.id)
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(isSelected))

      // 18px left status rail
      const rail = h('div', 'sb-hist-rail')
      if (imported) {
        const imp = h('span', 'sb-hist-import-ic')
        imp.append(svgIcon('history', 'ic'))
        imp.title = 'Imported from shell history'
        rail.append(imp)
      } else if (entry.exit === 0) {
        const ok = h('span', 'sb-hist-exit ok', '✓')
        ok.title = 'Exit 0'
        rail.append(ok)
      } else if (entry.exit != null) {
        const fail = h('span', 'sb-hist-exit fail', '×')
        fail.title = `Exit code ${entry.exit}`
        fail.setAttribute('aria-label', `Exit code ${entry.exit}`)
        rail.append(fail)
      } else {
        const dot = h('span', 'sb-hist-exit', '•')
        rail.append(dot)
      }

      // Main 2-line column
      const main = h('div', 'sb-hist-main')

      // Line 1: monospace command + right-aligned output size chip
      const topLine = h('div', 'sb-hist-top')
      const firstLine = (entry.command.split('\n').find((l) => l.trim().length > 0) ?? entry.command).trim()
      const cmdEl = h('span', 'sb-hist-cmd', firstLine || entry.command)
      topLine.append(cmdEl)

      const sizeText = formatByteSize(entry.outputBytes)
      if (sizeText) {
        topLine.append(h('span', 'sb-hist-size', sizeText))
      }

      // Line 2: readable muted metadata (NEVER blank, NEVER 1970)
      const metaBits: string[] = []
      const shellName = formatShellName(entry.shell)
      const relTime = formatRelativeTime(entry.startedAt)

      if (imported) {
        metaBits.push('Imported')
        if (shellName) metaBits.push(shellName)
        if (relTime) metaBits.push(relTime)
      } else {
        if (entry.cwd) metaBits.push(basename(entry.cwd) || entry.cwd)
        const dur = formatDurationMs(entry.durationMs)
        if (dur) metaBits.push(dur)
        if (relTime) metaBits.push(relTime)
        if (shellName) metaBits.push(shellName)
        if (!metaBits.length && (entry.exit == null || entry.exit === 0)) metaBits.push('Recorded')
      }

      const metaEl = h('div', 'sb-hist-meta')
      if (!imported && entry.exit != null && entry.exit !== 0) {
        const exitChip = h('span', 'sb-hist-exit-chip', `exit ${entry.exit}`)
        exitChip.title = `Exit code ${entry.exit}`
        metaEl.append(exitChip)
      }
      if (metaBits.length) {
        metaEl.append(h('span', 'sb-hist-meta-text', metaBits.join(' · ')))
      }
      main.append(topLine, metaEl)

      // Smooth hover action strip (Run, Paste, Copy)
      const actions = h('div', 'sb-hist-actions')

      const runBtn = h('button', 'icon-btn sb-hist-act-run')
      runBtn.type = 'button'
      runBtn.title = 'Run in Terminal'
      runBtn.setAttribute('aria-label', 'Run in Terminal')
      runBtn.append(svgIcon('play', 'ic'))
      runBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onPasteToTerminal(entry.command, true)
      })

      const pasteBtn = h('button', 'icon-btn')
      pasteBtn.type = 'button'
      pasteBtn.title = 'Paste to Terminal'
      pasteBtn.setAttribute('aria-label', 'Paste to Terminal')
      pasteBtn.append(svgIcon('terminal', 'ic'))
      pasteBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onPasteToTerminal(entry.command, false)
      })

      const copyBtn = h('button', 'icon-btn')
      copyBtn.type = 'button'
      copyBtn.title = 'Copy Command'
      copyBtn.setAttribute('aria-label', 'Copy Command')
      copyBtn.append(svgIcon('copy', 'ic'))
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        api.clipboard.write(entry.command)
        showToast('Copied command', 'info', { durationMs: 1500 })
      })

      actions.append(runBtn, pasteBtn, copyBtn)
      row.append(rail, main, actions)

      // Exact full tooltip (command + exit code + full cwd + valid timestamp)
      const tipParts = [entry.command]
      if (!imported && entry.exit != null && entry.exit !== 0) tipParts.push(`Exit code ${entry.exit}`)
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

    const box = h('div', 'vs-input-box')
    box.append(svgIcon('search', 'ic vs-search-lead-ic'))

    this.searchInput = h('input', 'vs-input-inner')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search Extensions…'
    this.searchInput.spellcheck = false
    this.searchInput.dataset.ownKeys = ''

    this.clearBtn = h('button', 'vs-inline-toggle')
    this.clearBtn.type = 'button'
    this.clearBtn.hidden = true
    this.clearBtn.title = 'Clear Search'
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
      this.buildAccordionSection('INSTALLED', installed, this.installedOpen, (next) => {
        this.installedOpen = next
      }),
      this.buildAccordionSection('AVAILABLE', available, this.availableOpen, (next) => {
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

    // Left 34x34 tinted squircle emblem with 8px live status dot overlay
    const emblem = renderExtensionEmblem(m, {
      size: 'sm',
      installed: status.installed,
      statusDot: status.installed ? (needsAttn ? 'warn' : 'ok') : null
    })

    const info = h('div', 'sb-ext-info')

    // Line 1: 13px semibold title + quiet right action
    const topLine = h('div', 'sb-ext-top')
    topLine.append(h('span', 'sb-ext-name', m.name))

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
      const btn = h('button', 'vs-btn vs-btn-warn vs-btn-xs', 'Repair')
      btn.type = 'button'
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.installOrRepair(status, true)
      })
      actSlot.append(btn)
    } else if (status.updateAvailable) {
      const btn = h('button', 'vs-btn vs-btn-primary vs-btn-xs', 'Update')
      btn.type = 'button'
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.installOrRepair(status, false)
      })
      actSlot.append(btn)
    } else if (lspMissing) {
      const btn = h('button', 'vs-btn vs-btn-warn vs-btn-xs', 'Setup')
      btn.type = 'button'
      btn.title = 'Language server binary not found on PATH — open details for setup'
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.selectedPackId = m.id
        this.cb.onOpenExtensionTab(m.id, true)
      })
      actSlot.append(btn)
    } else {
      const verSpan = h('span', 'sb-ext-ver-quiet', `v${status.installedVersion || m.version}`)
      const gearBtn = h('button', 'icon-btn sb-ext-gear')
      gearBtn.type = 'button'
      gearBtn.title = 'Manage Extension'
      gearBtn.setAttribute('aria-label', `Manage ${m.name}`)
      gearBtn.append(svgIcon('gear', 'ic'))
      gearBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.openPackContextMenu(status, gearBtn)
      })
      actSlot.append(verSpan, gearBtn)
    }
    topLine.append(actSlot)

    // Line 2: 1-line summary
    const sumLine = h('div', 'sb-ext-summary', m.summary)

    // Line 3: High-signal micro-meta
    const microLine = h('div', 'sb-ext-micro', this.buildMicroMeta(status, lspState))

    info.append(topLine, sumLine, microLine)
    row.append(emblem, info)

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
// 4. Integrations Sidebar View (Bridges, MCP Snippets, External IDE, OS Hooks)
// ============================================================================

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

  constructor(private readonly cb: IntegrationsViewCallbacks) {
    this.render()
  }

  setStatus(status: IntegrationStatus | null, ides?: DetectedIde[]): void {
    this.status = status
    if (ides?.length) this.ides = ides
    else if (status?.detectedIdes?.length) this.ides = status.detectedIdes
    void this.loadSnippets()
    this.render()
  }

  syncSettings(): void {
    this.render()
  }

  async refresh(userInitiated = false): Promise<void> {
    try {
      const [st, ides, snips] = await Promise.all([
        api.integrations.status(),
        api.editors.detect().catch(() => [] as DetectedIde[]),
        api.integrations.snippets().catch(() => [] as McpSnippet[])
      ])
      this.status = st
      this.ides = ides.length ? ides : st.detectedIdes
      this.snippets = snips
      this.render()
      if (userInitiated) showToast('Integrations refreshed.', 'info', { durationMs: 1600 })
    } catch (err) {
      if (userInitiated) showToast('Could not refresh integrations', 'error', { detail: String(err) })
    }
  }

  private async loadSnippets(): Promise<void> {
    try {
      this.snippets = await api.integrations.snippets()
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

    const bridgeSec = h('section', 'sb-int-section')
    bridgeSec.append(h('div', 'sb-int-title', 'AGENT BRIDGES'))

    const claudeStatus = !it.claudeIdeBridge
      ? 'Off'
      : st?.claudeBridgePort
        ? st.claudeClients > 0
          ? `Connected (${st.claudeClients}) · :${st.claudeBridgePort}`
          : `Ready · :${st.claudeBridgePort}`
        : 'Starting…'
    bridgeSec.append(
      this.makeCheckboxRow(
        'Claude Code IDE Bridge',
        claudeStatus,
        !!it.claudeIdeBridge,
        Boolean(it.claudeIdeBridge && st?.claudeBridgePort),
        (v) => void api.settings.set(['integrations', 'claudeIdeBridge'], v)
      )
    )

    const mcpStatus = !it.mcpServer
      ? 'Off'
      : st?.mcpServerPort
        ? `127.0.0.1:${st.mcpServerPort}`
        : 'Starting…'
    bridgeSec.append(
      this.makeCheckboxRow(
        'Local MCP Server',
        mcpStatus,
        !!it.mcpServer,
        Boolean(it.mcpServer && st?.mcpServerPort),
        (v) => void api.settings.set(['integrations', 'mcpServer'], v)
      )
    )

    const validSnippets = this.snippets.filter(
      (s) => !/127\.0\.0\.1:0\b/.test(s.snippet) && !/<enable-mcp/i.test(s.snippet)
    )
    if (validSnippets.length > 0) {
      const snipList = h('div', 'sb-int-snippets')
      for (const snip of validSnippets) {
        const row = h('div', 'sb-int-snip-row')
        const lbl = h('div', 'sb-int-snip-info')
        lbl.append(h('span', 'sb-int-snip-agent', snip.agent), h('span', 'sb-int-snip-sub', snip.label))
        const copyBtn = h('button', 'vs-btn vs-btn-xs')
        copyBtn.type = 'button'
        copyBtn.append(svgIcon('copy', 'ic'), h('span', '', 'Copy'))
        copyBtn.addEventListener('click', () => {
          api.clipboard.write(snip.snippet)
          showToast(`Copied ${snip.agent} snippet`, 'success', { durationMs: 1800 })
        })
        row.append(lbl, copyBtn)
        snipList.append(row)
      }
      bridgeSec.append(snipList)
    }

    const ideSec = h('section', 'sb-int-section')
    ideSec.append(h('div', 'sb-int-title', 'EXTERNAL IDE'))

    const ideSel = h('select', 'vs-select')
    const availIdes = this.ides.filter((i) => i.available)
    const firstAvail = availIdes[0]
    const autoOpt = h('option', '', firstAvail ? `Auto (${firstAvail.name})` : 'Auto-Detect')
    autoOpt.value = 'auto'
    ideSel.append(autoOpt)
    for (const ide of this.ides) {
      const opt = h('option', '', ide.available ? ide.name : `${ide.name} (not found)`)
      opt.value = ide.id
      ideSel.append(opt)
    }
    const customOpt = h('option', '', 'Custom Command')
    customOpt.value = 'custom'
    ideSel.append(customOpt)
    ideSel.value = it.defaultIde || 'auto'
    ideSel.addEventListener('change', () => {
      void api.settings.set(['integrations', 'defaultIde'], ideSel.value)
    })

    const openIdeBtn = h('button', 'vs-btn sb-int-full-btn')
    openIdeBtn.type = 'button'
    openIdeBtn.append(svgIcon('externalLink', 'ic'), h('span', '', 'Open Active File in External IDE'))
    openIdeBtn.addEventListener('click', () => this.cb.onOpenInExternalIde())

    ideSec.append(ideSel, openIdeBtn)

    const osSec = h('section', 'sb-int-section')
    osSec.append(h('div', 'sb-int-title', 'SYSTEM HOOKS'))
    if (api.platform === 'win32') {
      osSec.append(
        this.makeSimpleCheck('File Explorer Folder Menu', !!it.explorerMenu, (v) =>
          void api.settings.set(['integrations', 'explorerMenu'], v)
        ),
        this.makeSimpleCheck('File Explorer File Menu', it.explorerFileMenu !== false, (v) =>
          void api.settings.set(['integrations', 'explorerFileMenu'], v)
        ),
        this.makeSimpleCheck('Git Bash Path for Claude', !!it.gitBashForApps, (v) =>
          void api.settings.set(['integrations', 'gitBashForApps'], v)
        ),
        this.makeSimpleCheck('Extension Binaries on User PATH', !!it.toolsOnPath, (v) =>
          void api.settings.set(['integrations', 'toolsOnPath'], v)
        )
      )
    } else {
      osSec.append(
        this.makeSimpleCheck('Extension Binaries on Terminal PATH', !!state.effective.packs.addBinsToPath, (v) =>
          void api.settings.set(['packs', 'addBinsToPath'], v)
        )
      )
    }

    scroll.append(bridgeSec, ideSec, osSec)
    this.el.append(scroll)
  }

  private makeCheckboxRow(
    title: string,
    statusText: string,
    checked: boolean,
    isLive: boolean,
    onChange: (next: boolean) => void
  ): HTMLElement {
    const row = h('label', 'sb-int-check-row')
    const box = h('input', 'vs-checkbox')
    box.type = 'checkbox'
    box.checked = checked
    box.addEventListener('change', () => onChange(box.checked))

    const body = h('div', 'sb-int-check-body')
    body.append(h('div', 'sb-int-check-title', title))
    const meta = h('div', 'sb-int-check-status')
    const dot = h('span', `sb-status-dot${isLive ? ' is-live' : ''}`)
    meta.append(dot, h('span', '', statusText))
    body.append(meta)

    row.append(box, body)
    return row
  }

  private makeSimpleCheck(label: string, checked: boolean, onChange: (next: boolean) => void): HTMLElement {
    const row = h('label', 'sb-int-simple-check')
    const box = h('input', 'vs-checkbox')
    box.type = 'checkbox'
    box.checked = checked
    box.addEventListener('change', () => onChange(box.checked))
    row.append(box, h('span', '', label))
    return row
  }
}
