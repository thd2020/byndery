import type {
  DetectedIde,
  IntegrationStatus,
  McpSnippet,
  WorkspaceSearchFileResult,
  WorkspaceSearchResponse
} from '../../shared/api'
import type { HistoryEntry, HistoryScope } from '../../shared/history'
import type { PackKind, PackProgressEvent, PackStatus } from '../../shared/packs'
import { basename, dirname } from '../../shared/paths'
import type { SettingsState } from '../../shared/settings'
import { api, h } from './bridge'
import { popupMenu, anchorFromElement, type RichMenuItem } from './context-menu'
import { fileIconFor, svgIcon, type IconName } from './icons'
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

    // Search input with inline [Aa] [ab] [.*] toggles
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

    // Replace row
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

    // Glob filter toggle + collapsible include/exclude inputs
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
    incWrap.append(h('label', 'sb-glob-label', 'files to include'))
    this.includeInput = h('input', 'vs-input')
    this.includeInput.type = 'text'
    this.includeInput.placeholder = 'e.g. *.ts, src/**'
    this.includeInput.spellcheck = false
    this.includeInput.dataset.ownKeys = ''
    this.includeInput.addEventListener('input', () => this.scheduleSearch(220))
    incWrap.append(this.includeInput)

    const excWrap = h('div', 'sb-glob-field')
    excWrap.append(h('label', 'sb-glob-label', 'files to exclude'))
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
    const ic = svgIcon(fileIconFor(name, false), 'ic sb-search-file-ic')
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
  onOpenHistoryEntry: (entry: HistoryEntry, pin: boolean) => void
  onPasteToTerminal: (command: string, run: boolean) => void
}

export class HistorySidebarView {
  readonly el = h('div', 'sb-view sb-history-view')

  private entries: HistoryEntry[] = []
  private scope: HistoryScope = 'all'
  private failedOnly = false
  private seq = 0
  private timer = 0

  private filterInput!: HTMLInputElement
  private failedBtn!: HTMLButtonElement
  private scopeSelect!: HTMLSelectElement
  private listEl = h('div', 'sb-history-list')

  constructor(private readonly cb: HistoryViewCallbacks) {
    this.build()
  }

  private build(): void {
    const bar = h('div', 'sb-view-toolbar')
    const box = h('div', 'vs-input-box')
    this.filterInput = h('input', 'vs-input-inner')
    this.filterInput.type = 'text'
    this.filterInput.placeholder = 'Filter command history…'
    this.filterInput.spellcheck = false
    this.filterInput.dataset.ownKeys = ''
    this.filterInput.addEventListener('input', () => {
      window.clearTimeout(this.timer)
      this.timer = window.setTimeout(() => void this.refresh(), 140)
    })

    this.failedBtn = h('button', 'vs-inline-toggle')
    this.failedBtn.type = 'button'
    this.failedBtn.title = 'Failed Commands Only'
    this.failedBtn.setAttribute('aria-label', 'Failed Commands Only')
    this.failedBtn.setAttribute('aria-pressed', 'false')
    this.failedBtn.append(svgIcon('alertCircle', 'ic'))
    this.failedBtn.addEventListener('click', () => {
      this.failedOnly = !this.failedOnly
      this.failedBtn.classList.toggle('active', this.failedOnly)
      this.failedBtn.setAttribute('aria-pressed', String(this.failedOnly))
      void this.refresh()
    })
    box.append(this.filterInput, this.failedBtn)

    this.scopeSelect = h('select', 'vs-select sb-history-scope-sel')
    for (const [val, label] of [
      ['all', 'All Folders'],
      ['workspace', 'Workspace'],
      ['folder', 'Current Folder']
    ] as [HistoryScope, string][]) {
      const opt = h('option', '', label)
      opt.value = val
      this.scopeSelect.append(opt)
    }
    this.scopeSelect.addEventListener('change', () => {
      this.scope = this.scopeSelect.value as HistoryScope
      void this.refresh()
    })

    bar.append(box, this.scopeSelect)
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
        cwd: this.cb.getCwd(),
        root: this.cb.getRoot(),
        failedOnly: this.failedOnly || undefined,
        limit: 150
      })
      if (seq !== this.seq) return
      this.entries = rows
      this.render()
    } catch {
      if (seq !== this.seq) return
      this.listEl.replaceChildren(h('div', 'sb-empty-msg', 'Could not load command history.'))
    }
  }

  private render(): void {
    this.listEl.replaceChildren()
    if (!this.entries.length) {
      this.listEl.append(
        h('div', 'sb-empty-msg', this.filterInput.value.trim() ? 'No matching commands.' : 'No commands recorded yet.')
      )
      return
    }

    const frag = document.createDocumentFragment()
    for (const entry of this.entries) {
      const row = h('div', 'sb-hist-row')
      row.tabIndex = 0

      const status = h('span', 'sb-hist-exit')
      if (entry.exit === 0) {
        status.classList.add('ok')
        status.textContent = '✓'
        status.title = 'Exit 0'
      } else if (entry.exit != null) {
        status.classList.add('fail')
        status.textContent = String(entry.exit)
        status.title = `Exit ${entry.exit}`
      } else {
        status.textContent = '•'
      }

      const main = h('div', 'sb-hist-main')
      const cmdText = entry.command.split('\n')[0] || entry.command
      const cmdEl = h('div', 'sb-hist-cmd', cmdText)
      const metaBits: string[] = []
      if (entry.cwd) metaBits.push(basename(entry.cwd) || entry.cwd)
      if (entry.durationMs >= 100) metaBits.push(`${(entry.durationMs / 1000).toFixed(1)}s`)
      const relTime = shortAgo(entry.startedAt)
      if (relTime) metaBits.push(relTime)
      const metaEl = h('div', 'sb-hist-meta', metaBits.join(' · '))
      main.append(cmdEl, metaEl)

      const actions = h('div', 'sb-hist-actions')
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

      const pasteBtn = h('button', 'icon-btn')
      pasteBtn.type = 'button'
      pasteBtn.title = 'Paste into Terminal'
      pasteBtn.setAttribute('aria-label', 'Paste into Terminal')
      pasteBtn.append(svgIcon('terminal', 'ic'))
      pasteBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.cb.onPasteToTerminal(entry.command, false)
      })
      actions.append(copyBtn, pasteBtn)

      row.append(status, main, actions)
      row.title = entry.command
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return
        if (e.detail > 1) return
        this.cb.onOpenHistoryEntry(entry, false)
      })
      row.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('button')) return
        e.preventDefault()
        this.cb.onOpenHistoryEntry(entry, true)
      })
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          this.cb.onOpenHistoryEntry(entry, true)
        }
      })
      frag.append(row)
    }
    this.listEl.append(frag)
  }
}

// ============================================================================
// 3. VS Code Extensions Sidebar View (Mod+Shift+X)
// ============================================================================

const EXT_KIND_ICONS: Record<PackKind, IconName> = {
  language: 'code',
  'office-editor': 'fileDoc',
  'shell-env': 'terminal',
  prompt: 'sparkle',
  font: 'font',
  'cli-tools': 'extensions',
  'theme-bundle': 'palette'
}

export interface ExtensionsViewCallbacks {
  onOpenExtensionTab: (packId: string, pin: boolean) => void
  onOpenMirrorSettings: () => void
  onPacksChanged: () => void
  onBadgeChange?: (count: number) => void
}

export class ExtensionsSidebarView {
  readonly el = h('div', 'sb-view sb-extensions-view')

  private packs: PackStatus[] = []
  private query = ''
  private installedOpen = true
  private availableOpen = true
  private activeJobs = new Map<string, PackProgressEvent>()
  private selectedPackId: string | null = null

  private searchInput!: HTMLInputElement
  private clearBtn!: HTMLButtonElement
  private listEl = h('div', 'sb-ext-sections')

  constructor(private readonly cb: ExtensionsViewCallbacks) {
    this.build()
  }

  private build(): void {
    const bar = h('div', 'sb-view-toolbar')
    const box = h('div', 'vs-input-box')
    this.searchInput = h('input', 'vs-input-inner')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search Extensions'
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
    bar.append(box)
    this.el.append(bar, this.listEl)
  }

  focus(): void {
    this.searchInput.focus()
    this.searchInput.select()
    if (!this.packs.length) void this.load(false)
  }

  setPacks(packs: PackStatus[]): void {
    this.packs = packs
    const actionable = packs.filter((p) => p.installed && (!p.healthy || p.updateAvailable)).length
    this.cb.onBadgeChange?.(actionable)
    this.render()
  }

  async load(userInitiated = false): Promise<void> {
    try {
      const list = await api.packs.list()
      this.setPacks(list)
      if (userInitiated) showToast('Extensions refreshed.', 'info', { durationMs: 1600 })
    } catch (err) {
      if (userInitiated) showToast('Could not refresh extensions.', 'error', { detail: String(err) })
    }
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
      ...(m.provides.bins ?? []),
      ...(m.provides.lsp ?? []).map((l) => `${l.name} ${l.command} ${l.languageIds.join(' ')}`),
      ...(m.provides.grammars ?? []).map((g) => `${g.name} ${g.extensions.join(' ')}`),
      ...(m.provides.fonts ?? []).map((f) => f.family),
      m.provides.editorEngine?.name ?? ''
    ]
      .join(' ')
      .toLowerCase()
    return hay.includes(this.query)
  }

  private render(): void {
    this.listEl.replaceChildren()
    const filtered = this.packs.filter((p) => this.matchesQuery(p))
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
    const sec = h('section', `sb-accordion${initialOpen ? ' is-open' : ''}`)
    const head = h('button', 'sb-accordion-head')
    head.type = 'button'
    head.setAttribute('aria-expanded', String(initialOpen))
    head.append(
      svgIcon('chevronRight', 'sb-accordion-chev'),
      h('span', 'sb-accordion-title', title),
      h('span', 'vs-count-badge', String(items.length))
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
      body.append(h('div', 'sb-empty-msg', this.query ? 'No matching extensions.' : 'None.'))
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
    const row = h('div', `sb-ext-row${this.selectedPackId === m.id ? ' is-selected' : ''}`)
    row.tabIndex = 0

    const iconBox = h('div', 'sb-ext-icon')
    iconBox.append(svgIcon(EXT_KIND_ICONS[m.kind] ?? 'extensions', 'ic'))

    const info = h('div', 'sb-ext-info')
    const topLine = h('div', 'sb-ext-top')
    topLine.append(
      h('span', 'sb-ext-name', m.name),
      h('span', 'sb-ext-ver', `v${status.installedVersion || m.version}`)
    )

    const sumLine = h('div', 'sb-ext-summary', m.summary)

    const footLine = h('div', 'sb-ext-foot')
    footLine.append(h('span', 'sb-ext-pub', m.official ? 'Byndery' : 'Third-Party'))

    const actSlot = h('div', 'sb-ext-act')
    const job = this.activeJobs.get(m.id)
    if (job && job.stage !== 'done' && job.stage !== 'error' && job.stage !== 'cancelled') {
      const pct = Math.max(0, Math.min(100, Math.round((job.fraction || 0) * 100)))
      actSlot.append(h('span', 'sb-ext-prog', `${pct}%`))
    } else if (!status.supported) {
      actSlot.append(h('span', 'sb-ext-badge-muted', 'Other OS'))
    } else if (!status.installed) {
      const btn = h('button', 'vs-btn vs-btn-primary vs-btn-xs', 'Install')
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
    } else {
      const gearBtn = h('button', 'icon-btn sb-ext-gear')
      gearBtn.type = 'button'
      gearBtn.title = 'Manage Extension'
      gearBtn.append(svgIcon('gear', 'ic'))
      gearBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.openPackContextMenu(status, gearBtn)
      })
      actSlot.append(gearBtn)
    }

    footLine.append(actSlot)
    info.append(topLine, sumLine, footLine)
    row.append(iconBox, info)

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

    // 1. Agent Bridges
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

    // Snippets list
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

    // 2. External IDE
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

    // 3. Operating System Hooks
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

function shortAgo(t: number): string {
  if (!t || t < 1e11) return ''
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}
