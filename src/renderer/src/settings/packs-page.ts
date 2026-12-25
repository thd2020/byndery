import type { LspServerStatus } from '../../../shared/api'
import {
  type MirrorProbeResult,
  type PackInstalledItem,
  type PackKind,
  type PackManifest,
  type PackMirrorPreset,
  type PackProgressEvent,
  type PackStatus
} from '../../../shared/packs'
import type { Profile, SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon, type IconName } from '../icons'
import { showToast } from '../toast'

type ExtensionsView = 'installed' | 'browse'

export interface PacksPageCallbacks {
  getState: () => SettingsState
  setSetting: (path: string[], value: unknown, debounceMs?: number) => void
  resetSetting?: (path: string[]) => void
  isModified?: (path: string[]) => boolean
  onPacksChanged: () => void
  onNavigate?: (pageId: string, settingPath?: string) => void
  onOpenNewWindow?: (profileId: string) => void
  onPacksLoaded?: (packs: PackStatus[]) => void
}

interface PackErrorRecord {
  message: string
  isRepair: boolean
}

interface RowHandle {
  el: HTMLElement
  statusEl: HTMLElement
  status: PackStatus
}

interface DetailProgressHandle {
  packId: string
  wrap: HTMLElement
  fill: HTMLElement
  label: HTMLElement
  cancelBtn: HTMLButtonElement
  actionsWrap: HTMLElement
}

const KIND_ICONS: Record<PackKind, IconName> = {
  language: 'code',
  'office-editor': 'fileDoc',
  'shell-env': 'terminal',
  prompt: 'sparkle',
  font: 'font',
  'cli-tools': 'package',
  'theme-bundle': 'palette'
}

const CATEGORY_ORDER: [PackKind, string][] = [
  ['language', 'Languages'],
  ['office-editor', 'Office Editors'],
  ['shell-env', 'Shells'],
  ['prompt', 'Prompts'],
  ['font', 'Fonts'],
  ['cli-tools', 'Command-Line Tools'],
  ['theme-bundle', 'Color Schemes']
]

const KIND_SINGULAR: Record<PackKind, string> = {
  language: 'Language',
  'office-editor': 'Office Editor',
  'shell-env': 'Shell',
  prompt: 'Prompt',
  font: 'Font',
  'cli-tools': 'Command-Line Tools',
  'theme-bundle': 'Color Scheme Bundle'
}

const ALLOWED_POST_INSTALL_STEPS = new Set(['msys2_configure', 'clink_configure'])
const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/

/**
 * Clean Master-Detail Extensions Manager:
 *   Top Bar: Extensions title + Installed (N) | Browse switch + search + compact Sources drawer
 *   Left Master List: Scannable rows grouped under non-empty categories
 *   Right Detail Inspector: Overview, Language Server Status, Includes / Installed Items,
 *   Install Location, and Extension Configuration
 */
export class PacksPage {
  readonly el = h('div', 'st-ext-page')
  private packs: PackStatus[] = []
  private lspStatuses: LspServerStatus[] = []
  private loading = false
  private loaded = false
  private view: ExtensionsView = 'browse'
  private query = ''
  private selectedId: string | null = null
  private sourcesOpen = false
  private probing = false
  private probes: MirrorProbeResult[] = []
  private customPreviewSeq = 0
  private customValidationBlocked = false
  private activeJobs = new Map<string, PackProgressEvent>()
  private canceling = new Set<string>()
  private packErrors = new Map<string, PackErrorRecord>()
  private rowHandles = new Map<string, RowHandle>()
  private detailProgress: DetailProgressHandle | null = null
  private detailConfigHooks: ((state: SettingsState) => void)[] = []
  private drawerModHooks: (() => void)[] = []

  // Topbar & Sources drawer elements
  private installedTabBtn!: HTMLButtonElement
  private browseTabBtn!: HTMLButtonElement
  private searchInput!: HTMLInputElement
  private searchClearBtn!: HTMLButtonElement
  private sourcesBtn!: HTMLButtonElement
  private refreshBtn!: HTMLButtonElement
  private sourcesDrawer = h('div', 'st-ext-sources-drawer')
  private mirrorButtons = new Map<PackMirrorPreset, HTMLButtonElement>()
  private customMirrorRow!: HTMLElement
  private customMirrorInput!: HTMLInputElement
  private probeBtn!: HTMLButtonElement
  private probeResultsEl = h('div', 'st-probe-results')
  private addBinsToggle!: HTMLInputElement
  private openRootBtn!: HTMLButtonElement
  private customSourceInput!: HTMLInputElement
  private customPreviewEl = h('div', 'st-pack-preview')
  private customSubmitBtn!: HTMLButtonElement

  // Master-Detail split panes
  private listEl = h('div', 'st-ext-list')
  private detailEl = h('div', 'st-ext-detail')

  constructor(private cb: PacksPageCallbacks) {
    this.build()
  }

  /** Returns the currently loaded extensions catalog. */
  getPacks(): PackStatus[] {
    return this.packs
  }

  /** Opens the Mirrors & Sources drawer (e.g. when navigating from Search). */
  openSourcesDrawer(): void {
    this.setSourcesOpen(true)
  }

  /** Closes the Sources drawer if open (used by Settings Escape handling). */
  closeOpenDrawer(): boolean {
    if (!this.sourcesOpen) return false
    this.setSourcesOpen(false)
    return true
  }

  /** Selects and reveals a specific extension by ID. */
  focusPack(packId: string): void {
    this.selectedId = packId
    this.query = ''
    this.searchInput.value = ''
    this.searchClearBtn.hidden = true
    const target = this.packs.find((p) => p.manifest.id === packId)
    if (this.view === 'installed' && target && !target.installed) {
      this.view = 'browse'
    }
    this.syncViewTabs()
    if (this.loaded) {
      this.renderMasterDetail()
      requestAnimationFrame(() => {
        this.rowHandles.get(packId)?.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
    }
  }

  private setSourcesOpen(open: boolean): void {
    this.sourcesOpen = open
    this.sourcesDrawer.hidden = !open
    this.sourcesBtn.classList.toggle('active', open)
    this.sourcesBtn.setAttribute('aria-expanded', String(open))
  }

  private build(): void {
    // Page Header
    const head = h('div', 'st-page-head st-ext-head')
    const headLeft = h('div', 'st-page-head-text')
    headLeft.append(
      h('h2', 'st-page-title', 'Extensions'),
      h('p', 'st-page-sub', 'Optional language support, Office editors, shells, prompts, fonts, and command-line tools.')
    )

    const headActions = h('div', 'st-head-actions')
    this.sourcesBtn = h('button', 'st-btn')
    this.sourcesBtn.type = 'button'
    this.sourcesBtn.setAttribute('aria-expanded', 'false')
    this.sourcesBtn.append(svgIcon('sliders', 'st-ic-sm'), h('span', '', 'Sources…'))
    this.sourcesBtn.addEventListener('click', () => this.setSourcesOpen(!this.sourcesOpen))

    this.refreshBtn = h('button', 'st-btn')
    this.refreshBtn.type = 'button'
    this.refreshBtn.append(svgIcon('refresh', 'st-ic-sm'), h('span', '', 'Refresh'))
    this.refreshBtn.addEventListener('click', () => void this.load(true, true))

    headActions.append(this.sourcesBtn, this.refreshBtn)
    head.append(headLeft, headActions)

    // Compact Toolbar: Installed (N) | Browse + Search
    const toolbar = h('div', 'st-ext-toolbar')
    const viewSeg = h('div', 'st-seg')
    viewSeg.setAttribute('role', 'tablist')
    viewSeg.setAttribute('aria-label', 'Extensions view')

    this.installedTabBtn = h('button', 'st-seg-btn', 'Installed (0)')
    this.installedTabBtn.type = 'button'
    this.installedTabBtn.setAttribute('role', 'tab')
    this.installedTabBtn.addEventListener('click', () => {
      this.view = 'installed'
      this.syncViewTabs()
      this.renderMasterDetail()
    })

    this.browseTabBtn = h('button', 'st-seg-btn active', 'Browse')
    this.browseTabBtn.type = 'button'
    this.browseTabBtn.setAttribute('role', 'tab')
    this.browseTabBtn.addEventListener('click', () => {
      this.view = 'browse'
      this.syncViewTabs()
      this.renderMasterDetail()
    })
    viewSeg.append(this.installedTabBtn, this.browseTabBtn)

    const searchWrap = h('div', 'st-inline-search')
    searchWrap.append(svgIcon('search', 'st-ic-sm'))
    this.searchInput = h('input', 'st-inline-search-input')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search extensions…'
    this.searchInput.spellcheck = false
    this.searchInput.setAttribute('aria-label', 'Search extensions')
    this.searchClearBtn = h('button', 'st-rail-search-clear')
    this.searchClearBtn.type = 'button'
    this.searchClearBtn.hidden = true
    this.searchClearBtn.setAttribute('aria-label', 'Clear extension search')
    this.searchClearBtn.append(svgIcon('close', 'st-ic-xs'))
    this.searchClearBtn.addEventListener('click', () => {
      this.searchInput.value = ''
      this.query = ''
      this.searchClearBtn.hidden = true
      this.renderMasterDetail()
      this.searchInput.focus()
    })
    this.searchInput.addEventListener('input', () => {
      this.query = this.searchInput.value.trim().toLowerCase()
      this.searchClearBtn.hidden = !this.query
      this.renderMasterDetail()
    })
    searchWrap.append(this.searchInput, this.searchClearBtn)

    toolbar.append(viewSeg, searchWrap)

    // Collapsible Mirrors & Sources Drawer (hidden by default)
    this.buildSourcesDrawer()
    this.sourcesDrawer.hidden = true

    // Master-Detail Split Surface
    const split = h('div', 'st-ext-split')
    this.listEl.setAttribute('role', 'listbox')
    this.listEl.setAttribute('aria-label', 'Extensions list')
    split.append(this.listEl, this.detailEl)

    this.el.append(head, toolbar, this.sourcesDrawer, split)
    this.syncViewTabs()
    this.sync(this.cb.getState())
  }

  private buildSourcesDrawer(): void {
    const header = h('div', 'st-drawer-head')
    header.append(h('span', 'st-drawer-title', 'Mirrors & Sources'))
    const closeBtn = h('button', 'st-icon-mini')
    closeBtn.type = 'button'
    closeBtn.title = 'Close Sources'
    closeBtn.setAttribute('aria-label', 'Close Sources')
    closeBtn.append(svgIcon('close', 'st-ic-xs'))
    closeBtn.addEventListener('click', () => this.setSourcesOpen(false))
    header.append(h('span', 'st-spacer'), closeBtn)

    // Download Mirror row
    const mirrorRow = h('div', 'st-ext-src-row')
    mirrorRow.dataset.settingPath = 'packs.mirror'
    const mirrorInfo = h('div', 'st-row-text')
    const mirrorTitleLine = h('div', 'st-row-title-line')
    const mirrorModDot = h('span', 'st-mod-dot')
    mirrorModDot.title = 'Modified from default'
    mirrorModDot.hidden = true
    mirrorTitleLine.append(h('span', 'st-row-title', 'Download Mirror'), mirrorModDot)
    mirrorInfo.append(
      mirrorTitleLine,
      h('div', 'st-row-hint', 'Select Global (GitHub), China mirror, or Auto.')
    )

    const mirrorControls = h('div', 'st-mirror-controls')
    const seg = h('div', 'st-seg')
    seg.setAttribute('role', 'radiogroup')
    seg.setAttribute('aria-label', 'Download mirror')
    const presets: [PackMirrorPreset, string][] = [
      ['auto', 'Auto'],
      ['global', 'Global'],
      ['china', 'China'],
      ['custom', 'Custom']
    ]
    for (const [id, label] of presets) {
      const btn = h('button', 'st-seg-btn', label)
      btn.type = 'button'
      btn.setAttribute('role', 'radio')
      btn.addEventListener('click', () => {
        this.cb.setSetting(['packs', 'mirror'], id, 0)
        this.syncMirrorUI(id, this.customMirrorInput.value)
      })
      this.mirrorButtons.set(id, btn)
      seg.append(btn)
    }

    this.probeBtn = h('button', 'st-btn st-btn-sm')
    this.probeBtn.type = 'button'
    this.probeBtn.append(svgIcon('sync', 'st-ic-xs'), h('span', '', 'Test Mirrors'))
    this.probeBtn.addEventListener('click', () => void this.runMirrorProbe())

    const mirrorResetBtn = h('button', 'st-reset-btn')
    mirrorResetBtn.type = 'button'
    mirrorResetBtn.title = 'Reset to default (Auto)'
    mirrorResetBtn.setAttribute('aria-label', 'Reset Download Mirror')
    mirrorResetBtn.append(svgIcon('undo', 'st-ic-xs'))
    mirrorResetBtn.addEventListener('click', () => {
      this.cb.resetSetting?.(['packs', 'mirror'])
      this.cb.resetSetting?.(['packs', 'customMirrorUrl'])
    })
    this.drawerModHooks.push(() => {
      const mod = this.cb.isModified?.(['packs', 'mirror']) ?? false
      mirrorModDot.hidden = !mod
      mirrorResetBtn.classList.toggle('visible', mod)
      mirrorResetBtn.disabled = !mod
    })

    mirrorControls.append(seg, this.probeBtn, mirrorResetBtn)
    mirrorRow.append(mirrorInfo, mirrorControls)

    this.customMirrorRow = h('div', 'st-custom-mirror-row')
    this.customMirrorRow.dataset.settingPath = 'packs.customMirrorUrl'
    this.customMirrorRow.hidden = true
    const customMirrorLine = h('div', 'st-custom-mirror-line')
    const customMirrorLabelWrap = h('div', 'st-row-title-line')
    const customMirrorModDot = h('span', 'st-mod-dot')
    customMirrorModDot.title = 'Modified from default'
    customMirrorModDot.hidden = true
    customMirrorLabelWrap.append(h('span', 'st-field-mini-label', 'Custom Mirror URL'), customMirrorModDot)
    this.customMirrorInput = h('input', 'st-input')
    this.customMirrorInput.type = 'url'
    this.customMirrorInput.placeholder = 'https://mirror.example.com/{url}'
    this.customMirrorInput.spellcheck = false
    this.customMirrorInput.addEventListener('change', () => {
      this.cb.setSetting(['packs', 'customMirrorUrl'], this.customMirrorInput.value.trim(), 0)
    })
    const customMirrorResetBtn = h('button', 'st-reset-btn')
    customMirrorResetBtn.type = 'button'
    customMirrorResetBtn.title = 'Reset Custom Mirror URL'
    customMirrorResetBtn.setAttribute('aria-label', 'Reset Custom Mirror URL')
    customMirrorResetBtn.append(svgIcon('undo', 'st-ic-xs'))
    customMirrorResetBtn.addEventListener('click', () => this.cb.resetSetting?.(['packs', 'customMirrorUrl']))
    this.drawerModHooks.push(() => {
      const mod = this.cb.isModified?.(['packs', 'customMirrorUrl']) ?? false
      customMirrorModDot.hidden = !mod
      customMirrorResetBtn.classList.toggle('visible', mod)
      customMirrorResetBtn.disabled = !mod
    })
    customMirrorLine.append(customMirrorLabelWrap, this.customMirrorInput, customMirrorResetBtn)
    this.customMirrorRow.append(
      customMirrorLine,
      h('div', 'st-row-hint', 'Supports {url}, {filename}, or an https:// base folder URL.')
    )

    // Terminal PATH row
    const binsRow = h('div', 'st-ext-src-row')
    binsRow.dataset.settingPath = 'packs.addBinsToPath'
    const binsText = h('div', 'st-row-text')
    const binsTitleLine = h('div', 'st-row-title-line')
    const binsLbl = h('label', 'st-row-title', 'Add Extension Binaries to Terminal PATH')
    binsLbl.htmlFor = 'st-packs-bins-path'
    const binsModDot = h('span', 'st-mod-dot')
    binsModDot.title = 'Modified from default'
    binsModDot.hidden = true
    binsTitleLine.append(binsLbl, binsModDot)
    const binsHint = h('div', 'st-row-hint', 'Makes installed command-line binaries available in new terminal tabs.')
    binsText.append(binsTitleLine, binsHint)

    const binsRight = h('div', 'st-row-right')
    this.addBinsToggle = h('input', 'st-switch')
    this.addBinsToggle.type = 'checkbox'
    this.addBinsToggle.id = 'st-packs-bins-path'
    this.addBinsToggle.addEventListener('change', () => {
      this.cb.setSetting(['packs', 'addBinsToPath'], this.addBinsToggle.checked, 0)
    })
    const binsResetBtn = h('button', 'st-reset-btn')
    binsResetBtn.type = 'button'
    binsResetBtn.title = 'Reset to default (On)'
    binsResetBtn.setAttribute('aria-label', 'Reset Add Extension Binaries to Terminal PATH')
    binsResetBtn.append(svgIcon('undo', 'st-ic-xs'))
    binsResetBtn.addEventListener('click', () => this.cb.resetSetting?.(['packs', 'addBinsToPath']))
    this.drawerModHooks.push(() => {
      const mod = this.cb.isModified?.(['packs', 'addBinsToPath']) ?? false
      binsModDot.hidden = !mod
      binsResetBtn.classList.toggle('visible', mod)
      binsResetBtn.disabled = !mod
    })
    binsRight.append(this.addBinsToggle, binsResetBtn)
    binsRow.append(binsText, binsRight)

    // Add Custom Manifest section
    const customWrap = h('div', 'st-ext-src-custom')
    const customHead = h('div', 'st-ext-src-custom-head')
    customHead.append(h('span', 'st-field-mini-label', 'Add Custom Manifest'))
    this.openRootBtn = h('button', 'st-btn st-btn-sm')
    this.openRootBtn.type = 'button'
    this.openRootBtn.hidden = true
    this.openRootBtn.append(svgIcon('folderOpen', 'st-ic-xs'), h('span', '', 'Open Extensions Folder'))
    this.openRootBtn.addEventListener('click', () => {
      const root = findPacksRootDir(this.packs.filter((p) => p.installed))
      if (root) api.fs.reveal(root)
    })
    customHead.append(this.openRootBtn)

    const inputRow = h('div', 'st-drawer-input-row')
    this.customSourceInput = h('input', 'st-input')
    this.customSourceInput.type = 'text'
    this.customSourceInput.placeholder = 'https://example.com/extension.json or local .json file'
    this.customSourceInput.spellcheck = false
    this.customSourceInput.addEventListener('change', () => void this.previewCustomSource())
    this.customSourceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void this.previewCustomSource()
      }
    })

    const browseBtn = h('button', 'st-btn st-btn-sm', 'Browse…')
    browseBtn.type = 'button'
    browseBtn.addEventListener('click', async () => {
      const file = await api.workspace.pickFile([{ name: 'Extension Manifest', extensions: ['json'] }])
      if (!file) return
      this.customSourceInput.value = file
      void this.previewCustomSource()
    })

    this.customSubmitBtn = h('button', 'st-btn st-btn-sm st-btn-primary', 'Add')
    this.customSubmitBtn.type = 'button'
    this.customSubmitBtn.addEventListener('click', () => void this.submitCustomPack())

    inputRow.append(this.customSourceInput, browseBtn, this.customSubmitBtn)
    this.customPreviewEl.hidden = true
    customWrap.append(customHead, inputRow, this.customPreviewEl)

    this.sourcesDrawer.append(header, mirrorRow, this.probeResultsEl, this.customMirrorRow, binsRow, customWrap)
  }

  private syncViewTabs(): void {
    const installedCount = this.packs.filter((p) => p.installed).length
    this.installedTabBtn.textContent = `Installed (${installedCount})`
    this.installedTabBtn.classList.toggle('active', this.view === 'installed')
    this.installedTabBtn.setAttribute('aria-selected', String(this.view === 'installed'))
    this.browseTabBtn.classList.toggle('active', this.view === 'browse')
    this.browseTabBtn.setAttribute('aria-selected', String(this.view === 'browse'))

    const root = findPacksRootDir(this.packs.filter((p) => p.installed))
    this.openRootBtn.hidden = !root
  }

  sync(state: SettingsState): void {
    const p = state.effective.packs
    this.syncMirrorUI(p.mirror, p.customMirrorUrl)
    if (document.activeElement !== this.addBinsToggle) {
      this.addBinsToggle.checked = !!p.addBinsToPath
    }
    for (const fn of this.drawerModHooks) fn()
    for (const hook of this.detailConfigHooks) {
      hook(state)
    }
  }

  private syncMirrorUI(mirror: PackMirrorPreset, customUrl: string): void {
    for (const [id, btn] of this.mirrorButtons) {
      const active = id === mirror
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-checked', String(active))
    }
    this.customMirrorRow.hidden = mirror !== 'custom'
    if (document.activeElement !== this.customMirrorInput) {
      this.customMirrorInput.value = customUrl ?? ''
    }
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded && !this.loading) await this.load(false)
  }

  async load(force: boolean, userInitiated = false): Promise<void> {
    if (this.loading && !force) return
    this.loading = true
    this.setRefreshLoading(true)
    if (!this.loaded) {
      this.listEl.replaceChildren(h('div', 'st-empty-inline', 'Loading extensions…'))
      this.detailEl.replaceChildren()
    }
    try {
      const [packs, lspStatuses] = await Promise.all([
        api.packs.list(),
        api.lsp.statuses().catch(() => [] as LspServerStatus[])
      ])
      this.packs = packs
      this.lspStatuses = lspStatuses
      this.loaded = true
      this.syncViewTabs()
      this.renderMasterDetail()
      this.cb.onPacksLoaded?.(this.packs)
      if (userInitiated) showToast('Extension catalog refreshed.', 'info')
    } catch (err) {
      this.listEl.replaceChildren(h('div', 'st-empty-inline st-warn-text', `Could not load extensions: ${err}`))
      if (userInitiated) showToast('Could not refresh extensions.', 'error', { detail: String(err) })
    } finally {
      this.loading = false
      this.setRefreshLoading(false)
    }
  }

  private async refreshLspStatuses(rerenderSelected = false): Promise<void> {
    try {
      this.lspStatuses = await api.lsp.statuses()
      if (rerenderSelected && this.selectedId) {
        const cur = this.packs.find((p) => p.manifest.id === this.selectedId)
        if (cur) this.renderDetail(cur)
      }
    } catch {
      // Keep last known LSP statuses.
    }
  }

  private setRefreshLoading(busy: boolean): void {
    this.refreshBtn.disabled = busy
    this.refreshBtn.classList.toggle('is-loading', busy)
    const span = this.refreshBtn.querySelector('span')
    if (span) span.textContent = busy ? 'Refreshing…' : 'Refresh'
  }

  private async runMirrorProbe(): Promise<void> {
    if (this.probing) return
    this.probing = true
    this.probeBtn.disabled = true
    this.probeBtn.classList.add('is-loading')
    this.probeResultsEl.replaceChildren(h('span', 'st-row-hint', 'Testing mirrors…'))
    try {
      this.probes = await api.packs.probeMirrors()
      this.probeResultsEl.replaceChildren()
      for (const r of this.probes) {
        const label = r.preset === 'china' ? 'China' : 'Global'
        const latency = r.latencyMs != null ? `${r.latencyMs} ms` : 'Unreachable'
        const cls = r.recommended ? 'st-tag st-tag-ok' : r.latencyMs == null ? 'st-tag st-tag-warn' : 'st-tag'
        this.probeResultsEl.append(h('span', cls, `${label}: ${latency}${r.recommended ? ' · Fastest' : ''}`))
      }
    } catch (err) {
      this.probeResultsEl.replaceChildren(h('span', 'st-row-hint st-warn-text', `Mirror test failed: ${err}`))
    } finally {
      this.probing = false
      this.probeBtn.disabled = false
      this.probeBtn.classList.remove('is-loading')
    }
  }

  private filteredPacks(): PackStatus[] {
    return this.packs
      .filter((status) => {
        if (this.view === 'installed' && !status.installed) return false
        if (!this.query) return true
        const m = status.manifest
        const fontFams = (m.provides.fonts ?? []).map((f) => f.family).join(' ')
        const grammarInfo = (m.provides.grammars ?? []).map((g) => `${g.name} ${g.extensions.join(' ')}`).join(' ')
        const lspInfo = (m.provides.lsp ?? [])
          .map((l) => `${l.name} ${l.command} ${l.languageIds.join(' ')} ${l.extensions.join(' ')}`)
          .join(' ')
        const linterInfo = (m.provides.linters ?? [])
          .map((l) => `${l.name} ${l.command} ${l.languageIds.join(' ')}`)
          .join(' ')
        const engineInfo = m.provides.editorEngine
          ? `${m.provides.editorEngine.name} ${m.provides.editorEngine.family} ${m.provides.editorEngine.extensions.join(' ')}`
          : ''
        const itemLabels = (status.installedItems ?? []).map((i) => `${i.label} ${i.detail ?? ''}`).join(' ')
        const hay = [
          m.name,
          m.id,
          m.summary,
          m.description,
          KIND_SINGULAR[m.kind] ?? m.kind,
          (m.provides.bins ?? []).join(' '),
          (m.provides.profiles ?? []).join(' '),
          fontFams,
          grammarInfo,
          lspInfo,
          linterInfo,
          engineInfo,
          m.provides.prompt ?? '',
          m.provides.zshPlugins ? 'zsh plugins autosuggestions syntax highlighting completions' : '',
          itemLabels
        ]
          .join(' ')
          .toLowerCase()
        return hay.includes(this.query)
      })
      .sort((a, b) => {
        if (a.supported !== b.supported) return a.supported ? -1 : 1
        if (a.installed !== b.installed) return a.installed ? -1 : 1
        if (a.manifest.official !== b.manifest.official) return a.manifest.official ? -1 : 1
        return a.manifest.name.localeCompare(b.manifest.name)
      })
  }

  private renderMasterDetail(): void {
    this.syncViewTabs()
    this.listEl.replaceChildren()
    this.rowHandles.clear()

    const visible = this.filteredPacks()

    if (!visible.length) {
      this.selectedId = null
      const msg =
        this.view === 'installed' && !this.query
          ? 'No extensions installed.'
          : 'No matching extensions.'
      this.listEl.append(h('div', 'st-empty-inline', msg))
      this.renderEmptyDetail()
      return
    }

    const grouped: [string, PackStatus[]][] = []
    const orderedVisible: PackStatus[] = []
    const seenIds = new Set<string>()
    for (const [kind, catLabel] of CATEGORY_ORDER) {
      const group = visible.filter((p) => p.manifest.kind === kind)
      if (!group.length) continue
      grouped.push([catLabel, group])
      for (const p of group) {
        orderedVisible.push(p)
        seenIds.add(p.manifest.id)
      }
    }
    const remainder = visible.filter((p) => !seenIds.has(p.manifest.id))
    if (remainder.length) {
      grouped.push(['Other', remainder])
      orderedVisible.push(...remainder)
    }

    if (!this.selectedId || !orderedVisible.some((p) => p.manifest.id === this.selectedId)) {
      this.selectedId = orderedVisible[0].manifest.id
    }

    for (const [catLabel, group] of grouped) {
      const section = h('div', 'st-ext-cat-group')
      section.append(h('div', 'st-ext-cat-head', catLabel))

      for (const status of group) {
        const handle = this.createListRow(status)
        this.rowHandles.set(status.manifest.id, handle)
        section.append(handle.el)
      }
      this.listEl.append(section)
    }

    const selected = orderedVisible.find((p) => p.manifest.id === this.selectedId) ?? orderedVisible[0]
    this.renderDetail(selected)
  }

  private createListRow(status: PackStatus): RowHandle {
    const m = status.manifest
    const isSelected = m.id === this.selectedId
    const row = h('div', `st-ext-row${isSelected ? ' selected' : ''}${!status.supported ? ' unsupported' : ''}`)
    row.setAttribute('role', 'option')
    row.setAttribute('aria-selected', String(isSelected))
    row.tabIndex = 0
    row.dataset.packId = m.id

    const iconWrap = h('span', 'st-ext-row-ic')
    iconWrap.append(svgIcon(KIND_ICONS[m.kind] ?? 'package', 'st-ic-sm'))

    const text = h('div', 'st-ext-row-text')
    text.append(h('div', 'st-ext-row-name', m.name), h('div', 'st-ext-row-role', shortRoleText(status)))

    const statusEl = h('div', 'st-ext-row-status')
    this.populateRowStatus(statusEl, status)

    row.append(iconWrap, text, statusEl)

    const selectRow = () => {
      if (this.selectedId === m.id) return
      this.selectedId = m.id
      for (const [id, handle] of this.rowHandles) {
        const active = id === m.id
        handle.el.classList.toggle('selected', active)
        handle.el.setAttribute('aria-selected', String(active))
      }
      this.renderDetail(status)
    }

    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return
      selectRow()
    })
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        selectRow()
      }
    })

    return { el: row, statusEl, status }
  }

  private populateRowStatus(wrap: HTMLElement, status: PackStatus): void {
    wrap.replaceChildren()
    const m = status.manifest
    const job = this.activeJobs.get(m.id)

    if (job && job.stage !== 'done' && job.stage !== 'error' && job.stage !== 'cancelled') {
      const pct = Math.max(0, Math.min(100, Math.round((job.fraction || 0) * 100)))
      wrap.append(h('span', 'st-ext-status-text accent', `${pct}%`))
      return
    }

    if (!status.supported) {
      wrap.append(h('span', 'st-ext-status-text muted', 'Other OS'))
      return
    }

    if (status.installed) {
      if (!status.healthy) {
        wrap.append(h('span', 'st-ext-status-text warn', 'Repair'))
      } else if (status.updateAvailable) {
        wrap.append(h('span', 'st-ext-status-text accent', 'Update'))
      } else {
        wrap.append(h('span', 'st-ext-status-text installed', 'Installed'))
      }
      return
    }

    const instBtn = h('button', 'st-ext-row-install', 'Install')
    instBtn.type = 'button'
    instBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.selectedId = m.id
      void this.runInstallOrRepair(m.id, false)
    })
    wrap.append(instBtn)
  }

  private renderEmptyDetail(): void {
    this.detailConfigHooks = []
    this.detailProgress = null
    this.detailEl.replaceChildren()

    const empty = h('div', 'st-ext-empty-detail')
    if (this.view === 'installed' && !this.query) {
      empty.append(
        h('div', 'st-ext-empty-title', 'No extensions installed'),
        h('div', 'st-row-hint', 'Browse available language support, shells, prompts, fonts, and command-line tools.')
      )
      const browseBtn = h('button', 'st-btn st-btn-primary', 'Browse Extensions')
      browseBtn.type = 'button'
      browseBtn.addEventListener('click', () => {
        this.view = 'browse'
        this.syncViewTabs()
        this.renderMasterDetail()
      })
      empty.append(browseBtn)
    } else {
      empty.append(h('div', 'st-ext-empty-title', 'Select an extension to view details.'))
    }
    this.detailEl.append(empty)
  }

  private renderDetail(status: PackStatus): void {
    this.detailConfigHooks = []
    this.detailProgress = null
    this.detailEl.replaceChildren()

    const m = status.manifest
    const st = this.cb.getState()
    const busy = this.activeJobs.has(m.id)

    // 1. Detail Header
    const head = h('div', 'st-ext-detail-head')
    const headMain = h('div', 'st-ext-detail-id')
    const iconTile = h('div', 'st-ext-detail-icon')
    iconTile.append(svgIcon(KIND_ICONS[m.kind] ?? 'package', 'st-ic-md'))

    const titleCol = h('div', 'st-ext-detail-title-col')
    const titleLine = h('div', 'st-ext-detail-title-line')
    titleLine.append(h('h3', 'st-ext-detail-title', m.name))
    if (!m.official) titleLine.append(h('span', 'st-tag st-tag-warn', 'Third-Party'))
    if (status.installed && !status.healthy) titleLine.append(h('span', 'st-tag st-tag-warn', 'Needs Repair'))
    else if (status.installed && status.updateAvailable) {
      titleLine.append(h('span', 'st-tag st-tag-accent', `Update available (${m.version})`))
    }

    const meta = h('div', 'st-ext-detail-meta')
    const textParts: string[] = [
      `v${status.installedVersion || m.version}`,
      KIND_SINGULAR[m.kind] ?? m.kind
    ]
    const dlBytes = estimateDownloadSize(status)
    if (dlBytes > 0) textParts.push(formatBytes(dlBytes))
    if (m.license) textParts.push(m.license)

    const metaText = h('span', 'st-ext-detail-meta-text', textParts.join(' · '))
    meta.append(metaText)

    if (m.homepage && /^https?:\/\//i.test(m.homepage.trim())) {
      const url = m.homepage.trim()
      const link = h('a', 'st-ext-link')
      link.href = url
      link.title = url
      link.append(h('span', '', 'Homepage'), svgIcon('external', 'st-ic-xs'))
      link.addEventListener('click', (e) => {
        e.preventDefault()
        api.fs.openExternal(url)
      })
      meta.append(link)
    }

    titleCol.append(titleLine, meta)
    headMain.append(iconTile, titleCol)

    const actionsWrap = h('div', 'st-ext-detail-actions')
    this.populateDetailActions(actionsWrap, status, busy)

    head.append(headMain, actionsWrap)
    this.detailEl.append(head)

    // 2. Active Progress Bar
    const progressWrap = h('div', 'st-progress-wrap st-ext-detail-progress')
    progressWrap.hidden = true
    const progressRow = h('div', 'st-progress-top')
    const progressLabel = h('span', 'st-progress-label', 'Preparing…')
    const cancelBtn = h('button', 'st-btn st-btn-sm', 'Cancel')
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', () => {
      this.canceling.add(m.id)
      cancelBtn.disabled = true
      cancelBtn.textContent = 'Canceling…'
      void api.packs.cancel(m.id)
    })
    progressRow.append(progressLabel, cancelBtn)
    const track = h('div', 'st-progress-track')
    const progressFill = h('div', 'st-progress-fill')
    track.append(progressFill)
    progressWrap.append(progressRow, track)
    this.detailEl.append(progressWrap)

    this.detailProgress = {
      packId: m.id,
      wrap: progressWrap,
      fill: progressFill,
      label: progressLabel,
      cancelBtn,
      actionsWrap
    }
    const job = this.activeJobs.get(m.id)
    if (job) this.applyProgressToDetail(m.id, job)

    // 3. Persistent Inline Error Banner
    const errRec = this.packErrors.get(m.id)
    if (errRec) {
      const errBanner = h('div', 'st-pack-error-banner')
      const errLeft = h('div', 'st-pack-error-left')
      errLeft.append(svgIcon('warning', 'st-ic-sm'), h('span', 'st-pack-error-msg', errRec.message))
      const errRight = h('div', 'st-pack-error-actions')
      const retryBtn = h('button', 'st-btn st-btn-sm st-btn-primary', 'Retry')
      retryBtn.type = 'button'
      retryBtn.addEventListener('click', () => void this.runInstallOrRepair(m.id, errRec.isRepair))
      const dismissBtn = h('button', 'st-icon-mini')
      dismissBtn.type = 'button'
      dismissBtn.title = 'Dismiss'
      dismissBtn.setAttribute('aria-label', 'Dismiss error')
      dismissBtn.append(svgIcon('close', 'st-ic-xs'))
      dismissBtn.addEventListener('click', () => {
        this.packErrors.delete(m.id)
        this.renderDetail(status)
      })
      errRight.append(retryBtn, dismissBtn)
      errBanner.append(errLeft, errRight)
      this.detailEl.append(errBanner)
    }

    // 4. Description
    const descText =
      m.description && m.description.trim() && m.description.trim() !== m.summary.trim()
        ? m.description.trim()
        : m.summary.trim()
    if (descText) {
      this.detailEl.append(h('p', 'st-ext-desc', descText))
    }

    // 4b. Explicit license notice callout (e.g. AGPL-3.0 Office editor pack)
    const licenseNotice = m.provides.editorEngine?.licenseNotice?.trim()
    if (licenseNotice) {
      const licBox = h('div', 'st-ext-verify-note warn')
      licBox.append(svgIcon('info', 'st-ic-xs'), h('span', '', licenseNotice))
      this.detailEl.append(licBox)
    }

    // 5. Branch on Installed vs Available
    if (!status.installed) {
      this.renderAvailableDetail(status)
    } else {
      this.renderInstalledDetail(status, st)
    }
  }

  private populateDetailActions(wrap: HTMLElement, status: PackStatus, busy: boolean): void {
    wrap.replaceChildren()
    const m = status.manifest

    if (!status.installed) {
      const installBtn = h('button', 'st-btn st-btn-primary')
      installBtn.type = 'button'
      installBtn.disabled = !status.supported || busy
      installBtn.append(
        svgIcon('download', 'st-ic-sm'),
        h('span', '', status.supported ? 'Install' : 'Unavailable on This OS')
      )
      installBtn.addEventListener('click', () => void this.runInstallOrRepair(m.id, false))
      wrap.append(installBtn)
    } else {
      if (status.updateAvailable) {
        const upBtn = h('button', 'st-btn st-btn-primary', `Update to v${m.version}`)
        upBtn.type = 'button'
        upBtn.disabled = busy
        upBtn.addEventListener('click', () => void this.runInstallOrRepair(m.id, false))
        wrap.append(upBtn)
      }

      const repairBtn = h('button', `st-btn${!status.healthy ? ' st-btn-primary' : ''}`, 'Repair')
      repairBtn.type = 'button'
      repairBtn.disabled = busy
      repairBtn.title = 'Reinstall files while preserving user packages and settings'
      repairBtn.addEventListener('click', () => void this.runInstallOrRepair(m.id, true))
      wrap.append(repairBtn)

      const unBtn = h('button', 'st-btn st-btn-danger', 'Uninstall')
      unBtn.type = 'button'
      unBtn.disabled = busy
      unBtn.addEventListener('click', () => void this.uninstallPack(status))
      wrap.append(unBtn)
    }

    if (!m.official) {
      const rmBtn = h('button', 'st-btn st-btn-subtle', 'Remove')
      rmBtn.type = 'button'
      rmBtn.disabled = busy
      rmBtn.addEventListener('click', () => void this.removeCustomPack(status))
      wrap.append(rmBtn)
    }
  }

  private renderAvailableDetail(status: PackStatus): void {
    const m = status.manifest
    const rows = buildStructuredIncludes(m.provides)

    if (rows.length) {
      const sec = h('section', 'st-ext-section')
      sec.append(h('div', 'st-ext-section-title', 'Includes'))
      const list = h('div', 'st-ext-includes')
      for (const [kind, detail] of rows) {
        const row = h('div', 'st-ext-inc-row')
        row.append(h('span', 'st-ext-inc-kind', kind), h('span', 'st-ext-inc-val', detail))
        list.append(row)
      }
      sec.append(list)
      this.detailEl.append(sec)
    }

    const verified = isShaVerified(m)
    const foot = h('div', `st-ext-verify-note${verified ? '' : ' warn'}`)
    foot.append(
      svgIcon(verified ? 'check' : 'warning', 'st-ic-xs'),
      h(
        'span',
        '',
        verified
          ? 'Downloads are verified with SHA-256 checksums before extraction.'
          : 'This third-party manifest is missing one or more SHA-256 checksums.'
      )
    )
    this.detailEl.append(foot)
  }

  private renderInstalledDetail(status: PackStatus, st: SettingsState): void {
    const items = resolveInstalledItems(status, st)

    // 1. Direct Quick Actions
    const quickBar = this.buildQuickActionsRow(status, st, items)
    if (quickBar) this.detailEl.append(quickBar)

    // 2. Live Language Server Status & Executable Overrides (for language extensions)
    const lspSec = this.buildLspSection(status, st)
    if (lspSec) this.detailEl.append(lspSec)

    // 3. Extension Configuration & Settings Shortcuts (zero duplicate global controls)
    const cfgSec = this.buildExtensionConfigSection(status, st)
    if (cfgSec) this.detailEl.append(cfgSec)

    // 4. Installed Items
    if (items.length) {
      const itemsSec = h('section', 'st-ext-section')
      itemsSec.append(h('div', 'st-ext-section-title', 'Installed Items'))
      const list = h('div', 'st-ext-includes')
      this.renderInstalledItemsTable(list, items, st)
      itemsSec.append(list)
      this.detailEl.append(itemsSec)
    }

    // 5. Install Location & Disk Metadata
    if (status.installPath) {
      const locSec = h('section', 'st-ext-section')
      locSec.append(h('div', 'st-ext-section-title', 'Location'))

      const nativePath = toNativePath(status.installPath)
      const locBox = h('div', 'st-ext-loc-box')
      const locRow = h('div', 'st-ext-loc-row')
      const pathEl = h('code', 'st-ext-loc-path', nativePath)
      pathEl.title = nativePath

      const btns = h('div', 'st-pack-loc-btns')
      const openBtn = h('button', 'st-btn st-btn-sm')
      openBtn.type = 'button'
      openBtn.append(svgIcon('folderOpen', 'st-ic-xs'), h('span', '', 'Open Folder'))
      openBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))

      const copyBtn = h('button', 'st-btn st-btn-sm')
      copyBtn.type = 'button'
      copyBtn.append(svgIcon('copy', 'st-ic-xs'), h('span', '', 'Copy Path'))
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(nativePath)
        const sp = copyBtn.querySelector('span')
        if (sp) {
          sp.textContent = 'Copied'
          window.setTimeout(() => {
            sp.textContent = 'Copy Path'
          }, 1500)
        }
        showToast('Copied install path.', 'success')
      })

      btns.append(openBtn, copyBtn)
      locRow.append(pathEl, btns)
      locBox.append(locRow)

      const metaBits: string[] = []
      if (typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0) {
        metaBits.push(`${formatBytes(status.installedSizeBytes)} on disk`)
      }
      const dateStr = formatInstalledDate(status.installedAt)
      if (dateStr) metaBits.push(`Installed ${dateStr}`)
      if (status.installedVersion) metaBits.push(`v${status.installedVersion}`)
      if (metaBits.length) {
        locBox.append(h('div', 'st-pack-loc-meta', metaBits.join(' · ')))
      }
      locSec.append(locBox)
      this.detailEl.append(locSec)
    }

    // 6. Health & Preserved Packages Alerts
    if (!status.healthy && status.missing.length) {
      this.detailEl.append(
        h('div', 'st-row-hint st-warn-text', `Missing files: ${status.missing.join(', ')}`)
      )
    }
    if (status.extraPackages?.length) {
      const extra = status.extraPackages
      this.detailEl.append(
        h(
          'div',
          'st-row-hint',
          `Preserved user packages on repair: ${extra.slice(0, 6).join(', ')}${extra.length > 6 ? ` +${extra.length - 6} more` : ''}`
        )
      )
    }
  }

  private buildLspSection(status: PackStatus, st: SettingsState): HTMLElement | null {
    const specs = status.manifest.provides.lsp
    if (!specs?.length) return null

    const sec = h('section', 'st-ext-section')
    sec.append(h('div', 'st-ext-section-title', 'Language Servers'))
    const list = h('div', 'st-lsp-list')

    for (const spec of specs) {
      const live =
        this.lspStatuses.find((s) => s.packId === status.manifest.id && s.command === spec.command) ??
        this.lspStatuses.find((s) => s.command === spec.command) ??
        this.lspStatuses.find((s) => spec.languageIds.includes(s.languageId))

      const card = h('div', 'st-lsp-card')
      const overridePath = ['packs', 'languageBinOverrides', spec.command]
      card.dataset.settingPath = overridePath.join('.')

      const top = h('div', 'st-lsp-head')
      const titleGroup = h('div', 'st-lsp-title-group')
      titleGroup.append(h('span', 'st-lsp-name', spec.name), h('code', 'st-code-inline', spec.command))

      const pill = h('span', 'st-status-pill')
      if (live?.available) {
        pill.className = `st-status-pill ${live.running ? 'live' : 'ready'}`
        pill.textContent = live.running ? 'Running' : 'Ready'
      } else {
        pill.className = 'st-status-pill off'
        pill.textContent = 'Not Found'
      }
      top.append(titleGroup, pill)

      const statusLine = h(
        'div',
        `st-lsp-path${live?.available ? '' : ' warn'}`,
        live?.available
          ? live.resolvedPath
            ? `Ready: ${toNativePath(live.resolvedPath)}`
            : 'Ready on PATH'
          : live?.error
            ? `Server binary not found on PATH — ${live.error}`
            : 'Server binary not found on PATH'
      )
      card.append(top, statusLine)

      const installCmd = spec.installCommand || live?.installCommand
      if (installCmd) {
        const instBox = h('div', 'st-lsp-install-box')
        const cmdCode = h('code', 'st-lsp-install-cmd', installCmd)
        const copyBtn = h('button', 'st-btn st-btn-xs')
        copyBtn.type = 'button'
        copyBtn.append(svgIcon('copy', 'st-ic-xs'), h('span', '', 'Copy'))
        copyBtn.addEventListener('click', () => {
          api.clipboard.write(installCmd)
          const sp = copyBtn.querySelector('span')
          if (sp) {
            sp.textContent = 'Copied'
            window.setTimeout(() => {
              sp.textContent = 'Copy'
            }, 1500)
          }
          showToast(`Copied install command for ${spec.name}.`, 'success')
        })
        instBox.append(cmdCode, copyBtn)
        card.append(instBox)
      }

      // Optional custom binary path override (`packs.languageBinOverrides.<command>`)
      const ovWrap = h('div', 'st-lsp-override')
      const ovHead = h('div', 'st-row-title-line')
      const ovId = `st-lsp-bin-${spec.command.replace(/[^a-zA-Z0-9_-]/g, '_')}`
      const ovLbl = h('label', 'st-field-mini-label', 'Custom Executable Path')
      ovLbl.htmlFor = ovId
      const ovModDot = h('span', 'st-mod-dot')
      ovModDot.title = 'Modified from default'
      ovModDot.hidden = true
      ovHead.append(ovLbl, ovModDot)

      const ovRow = h('div', 'st-lsp-override-row')
      const ovInput = h('input', 'st-input')
      ovInput.type = 'text'
      ovInput.id = ovId
      ovInput.placeholder = `Default (${spec.command} on PATH)`
      ovInput.spellcheck = false
      ovInput.value = st.effective.packs.languageBinOverrides?.[spec.command] ?? ''

      const commitOverride = (raw: string) => {
        const trimmed = raw.trim()
        if (trimmed) {
          this.cb.setSetting(overridePath, trimmed, 0)
        } else {
          this.cb.resetSetting?.(overridePath)
        }
        window.setTimeout(() => void this.refreshLspStatuses(true), 180)
      }

      ovInput.addEventListener('change', () => commitOverride(ovInput.value))
      ovInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commitOverride(ovInput.value)
      })

      const browseBtn = h('button', 'st-btn st-btn-sm', 'Browse…')
      browseBtn.type = 'button'
      browseBtn.addEventListener('click', async () => {
        const picked = await api.workspace.pickFile()
        if (!picked) return
        ovInput.value = picked
        commitOverride(picked)
      })

      const resetBtn = h('button', 'st-reset-btn')
      resetBtn.type = 'button'
      resetBtn.title = 'Reset to default (use PATH)'
      resetBtn.setAttribute('aria-label', `Reset Custom Executable Path for ${spec.name}`)
      resetBtn.append(svgIcon('undo', 'st-ic-xs'))
      resetBtn.addEventListener('click', () => {
        ovInput.value = ''
        commitOverride('')
      })

      const syncOverride = (curSt: SettingsState) => {
        const val = curSt.effective.packs.languageBinOverrides?.[spec.command] ?? ''
        if (document.activeElement !== ovInput) ovInput.value = val
        const mod = Boolean(this.cb.isModified?.(overridePath) ?? val.length > 0)
        ovModDot.hidden = !mod
        resetBtn.classList.toggle('visible', mod)
        resetBtn.disabled = !mod
      }
      syncOverride(st)
      this.detailConfigHooks.push(syncOverride)

      ovRow.append(ovInput, browseBtn, resetBtn)
      ovWrap.append(ovHead, ovRow)
      card.append(ovWrap)

      list.append(card)
    }

    sec.append(list)
    return sec
  }

  private buildQuickActionsRow(
    status: PackStatus,
    st: SettingsState,
    items: PackInstalledItem[]
  ): HTMLElement | null {
    const m = status.manifest
    const row = h('div', 'st-ext-quick-bar')

    if (m.kind === 'shell-env') {
      const profile = findProfileForPack(status, st.profiles)
      if (profile) {
        if (this.cb.onOpenNewWindow) {
          const openBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft')
          openBtn.type = 'button'
          openBtn.append(svgIcon('terminal', 'st-ic-xs'), h('span', '', `Open ${profile.name}`))
          openBtn.addEventListener('click', () => {
            this.cb.onOpenNewWindow?.(profile.id)
          })
          row.append(openBtn)
        }
        if (this.cb.onNavigate) {
          const cfgBtn = h('button', 'st-btn st-btn-sm')
          cfgBtn.type = 'button'
          cfgBtn.append(svgIcon('sliders', 'st-ic-xs'), h('span', '', 'Profile Settings'))
          cfgBtn.addEventListener('click', () => this.cb.onNavigate?.(`profile:${profile.id}`))
          row.append(cfgBtn)
        }
      }
    } else if (m.kind === 'font') {
      const family = m.provides.fonts?.[0]?.family || items.find((i) => i.kind === 'font')?.label
      if (family) {
        const isSymbolOnly = m.id === 'nerd-symbols' || /\bsymbols\b/i.test(family)
        const currentFont = st.effective.profileDefaults.fontFamily
        const currentFallbacks = st.effective.profileDefaults.fallbackFonts ?? []

        if (isSymbolOnly) {
          const inFallback = currentFallbacks.some((f) => f.toLowerCase() === family.toLowerCase())
          if (inFallback) {
            row.append(h('span', 'st-ext-active-note', 'Active in fallback chain'))
          } else {
            const addFbBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft')
            addFbBtn.type = 'button'
            addFbBtn.append(svgIcon('font', 'st-ic-xs'), h('span', '', 'Add to Fallback Chain'))
            addFbBtn.addEventListener('click', () => {
              const prev = [...currentFallbacks]
              const next = [family, ...prev.filter((f) => f.toLowerCase() !== family.toLowerCase())]
              this.cb.setSetting(['profileDefaults', 'fallbackFonts'], next, 0)
              showToast(`Added "${family}" to fallback fonts.`, 'success', {
                action: { label: 'Undo', run: () => this.cb.setSetting(['profileDefaults', 'fallbackFonts'], prev, 0) }
              })
              this.renderDetail(status)
            })
            row.append(addFbBtn)
          }
        } else {
          const isActive = currentFont.toLowerCase() === family.toLowerCase()
          if (isActive) {
            row.append(h('span', 'st-ext-active-note', 'Active terminal font'))
          } else {
            const applyBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft')
            applyBtn.type = 'button'
            applyBtn.append(svgIcon('font', 'st-ic-xs'), h('span', '', 'Apply Font'))
            applyBtn.addEventListener('click', () => {
              const prev = currentFont
              this.cb.setSetting(['profileDefaults', 'fontFamily'], family, 0)
              showToast(`Terminal font set to "${family}".`, 'success', {
                action: { label: 'Undo', run: () => this.cb.setSetting(['profileDefaults', 'fontFamily'], prev, 0) }
              })
              this.renderDetail(status)
            })
            row.append(applyBtn)
          }
        }

        if (this.cb.onNavigate) {
          const typoBtn = h('button', 'st-btn st-btn-sm')
          typoBtn.type = 'button'
          typoBtn.append(svgIcon('sliders', 'st-ic-xs'), h('span', '', 'Font Settings'))
          typoBtn.addEventListener('click', () => this.cb.onNavigate?.('defaults', 'profileDefaults.fontFamily'))
          row.append(typoBtn)
        }
      }
    } else if (m.kind === 'theme-bundle' && this.cb.onNavigate) {
      const scBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft')
      scBtn.type = 'button'
      scBtn.append(svgIcon('palette', 'st-ic-xs'), h('span', '', 'View Color Schemes'))
      scBtn.addEventListener('click', () => this.cb.onNavigate?.('schemes'))
      row.append(scBtn)
    }

    return row.childElementCount > 0 ? row : null
  }

  /**
   * Per-extension settings & cross-page navigation links (zero duplicate controls):
   * Prompt engine lives in Profile Defaults; Zsh plugins and shared aliases/env/PATH
   * live in Shell Environment; Windows User PATH lives in Integrations.
   */
  private buildExtensionConfigSection(status: PackStatus, st: SettingsState): HTMLElement | null {
    const m = status.manifest
    const isP10k = m.id === 'zsh-powerlevel10k' || m.provides.prompt === 'p10k' || Boolean(m.provides.zshPlugins)
    const isStarship = m.id === 'starship' || m.provides.prompt === 'starship'
    const isMsysZsh = m.id === 'msys2-zsh'
    const hasBins = m.kind === 'cli-tools' || (m.provides.bins?.length ?? 0) > 0
    const isLang = m.kind === 'language' || Boolean(m.provides.lsp?.length || m.provides.linters?.length)

    if (!isP10k && !isStarship && !isMsysZsh && !hasBins && !isLang) return null

    const sec = h('section', 'st-ext-section')
    sec.append(h('div', 'st-ext-section-title', 'Configuration'))
    const card = h('div', 'st-card st-ext-cfg-card')

    if ((isP10k || isStarship) && this.cb.onNavigate) {
      this.appendNavigationRow(
        card,
        'Prompt Engine',
        'Choose Auto, Powerlevel10k, Starship, or Disabled for new terminal tabs.',
        'Configure in Profile Defaults →',
        () => this.cb.onNavigate?.('defaults', 'profileDefaults.promptStyle')
      )
    }

    if ((isP10k || isMsysZsh) && this.cb.onNavigate) {
      this.appendNavigationRow(
        card,
        'Shell Environment',
        'Manage Zsh interactive plugins, shared aliases, environment variables, and PATH directories.',
        'Configure in Shell Environment →',
        () => this.cb.onNavigate?.('shell')
      )
    }

    if (isLang && this.cb.onNavigate) {
      this.appendNavigationRow(
        card,
        'Editor Language Intelligence',
        'Control built-in linting, language server diagnostics, and format-on-save behavior.',
        'Configure in Editor →',
        () => this.cb.onNavigate?.('editor', 'editor.lspEnabled')
      )
    }

    if (hasBins) {
      this.appendToggleSetting(
        card,
        ['packs', 'addBinsToPath'],
        'Add Extension Binaries to Terminal PATH',
        'Exposes installed command-line tools inside new Byndery terminals.',
        st
      )
      if (api.platform === 'win32' && this.cb.onNavigate) {
        this.appendNavigationRow(
          card,
          'Windows User PATH',
          'Also expose installed extension binaries to external Windows terminals.',
          'Configure in Integrations →',
          () => this.cb.onNavigate?.('integrations', 'integrations.toolsOnPath')
        )
      }
    }

    if (!card.childElementCount) return null
    sec.append(card)
    return sec
  }

  private appendNavigationRow(
    card: HTMLElement,
    label: string,
    hint: string,
    buttonText: string,
    onClick: () => void
  ): void {
    const row = h('div', 'st-row')
    const text = h('div', 'st-row-text')
    text.append(h('div', 'st-row-title', label), h('div', 'st-row-hint', hint))
    const btn = h('button', 'st-btn st-btn-sm', buttonText)
    btn.type = 'button'
    btn.addEventListener('click', onClick)
    row.append(text, btn)
    card.append(row)
  }

  private appendToggleSetting(
    card: HTMLElement,
    path: string[],
    label: string,
    hint: string,
    st: SettingsState
  ): void {
    const row = h('div', 'st-row')
    row.dataset.settingPath = path.join('.')
    const id = `st-ext-f-${path.join('-').replace(/[^a-zA-Z0-9_-]/g, '_')}`
    const text = h('div', 'st-row-text')
    const titleLine = h('div', 'st-row-title-line')
    const lbl = h('label', 'st-row-title', label)
    lbl.htmlFor = id
    const modDot = h('span', 'st-mod-dot')
    modDot.title = 'Modified from default'
    modDot.hidden = true
    titleLine.append(lbl, modDot)
    text.append(titleLine, h('div', 'st-row-hint', hint))

    const right = h('div', 'st-row-right')
    const input = h('input', 'st-switch')
    input.type = 'checkbox'
    input.id = id
    input.addEventListener('change', () => this.cb.setSetting(path, input.checked, 0))

    const resetBtn = h('button', 'st-reset-btn')
    resetBtn.type = 'button'
    resetBtn.title = 'Reset to default'
    resetBtn.setAttribute('aria-label', `Reset ${label}`)
    resetBtn.append(svgIcon('undo', 'st-ic-xs'))
    resetBtn.addEventListener('click', () => this.cb.resetSetting?.(path))

    const readVal = (curSt: SettingsState): boolean => {
      let cur: unknown = curSt.effective
      for (const k of path) {
        if (cur && typeof cur === 'object') cur = (cur as Record<string, unknown>)[k]
        else return false
      }
      return Boolean(cur)
    }

    const syncRow = (curSt: SettingsState) => {
      if (document.activeElement !== input) input.checked = readVal(curSt)
      const mod = this.cb.isModified?.(path) ?? false
      modDot.hidden = !mod
      resetBtn.classList.toggle('visible', mod)
      resetBtn.disabled = !mod
    }

    syncRow(st)
    this.detailConfigHooks.push(syncRow)

    right.append(input, resetBtn)
    row.append(text, right)
    card.append(row)
  }

  private renderInstalledItemsTable(container: HTMLElement, items: PackInstalledItem[], st: SettingsState): void {
    const bins = items.filter((i) => i.kind === 'bin')
    const plugins = items.filter((i) => i.kind === 'plugin')
    const others = items.filter((i) => i.kind !== 'bin' && i.kind !== 'plugin')

    for (const item of others) {
      const row = h('div', 'st-ext-inc-row')
      const kindEl = h('span', 'st-ext-inc-kind')
      if (item.kind === 'grammar' || item.kind === 'lsp' || item.kind === 'linter') {
        kindEl.append(h('span', 'st-tag st-tag-accent', INVENTORY_KIND_LABEL[item.kind]))
      } else {
        kindEl.textContent = INVENTORY_KIND_LABEL[item.kind] ?? item.kind
      }
      row.append(
        kindEl,
        h('span', 'st-ext-inc-val', item.detail ? `${item.label} — ${item.detail}` : item.label)
      )
      if (item.path) row.title = toNativePath(item.path)
      container.append(row)
    }

    if (bins.length) {
      const row = h('div', 'st-ext-inc-row')
      const pathNote = st.effective.packs.addBinsToPath ? '' : ' (terminal PATH disabled)'
      row.append(
        h('span', 'st-ext-inc-kind', 'Commands'),
        h('span', 'st-ext-inc-val st-mono', `${bins.map((b) => b.label).join(', ')}${pathNote}`)
      )
      container.append(row)
    }

    if (plugins.length) {
      const row = h('div', 'st-ext-inc-row')
      row.append(
        h('span', 'st-ext-inc-kind', 'Plugins'),
        h('span', 'st-ext-inc-val', plugins.map((p) => p.label).join(', '))
      )
      container.append(row)
    }
  }

  // ---- Install / Repair / Uninstall / Custom Manifest Flows ----

  private async runInstallOrRepair(id: string, isRepair: boolean): Promise<void> {
    if (this.activeJobs.has(id)) return
    const existing = this.packs.find((p) => p.manifest.id === id)
    const isUpdate = Boolean(!isRepair && existing?.installed)

    if (!isRepair && !existing?.installed && existing) {
      const m = existing.manifest
      const notice = m.provides.editorEngine?.licenseNotice?.trim()
      const isCopyleft = /\bA?GPL\b/i.test(m.license ?? '')
      if (notice || isCopyleft) {
        const detail =
          notice ||
          `${m.name} is distributed under ${m.license}. It installs as an optional standalone extension in your local data directory and keeps its upstream license.`
        const choice = await api.confirm(
          `Install ${m.name} (${m.license || 'Third-Party License'})?`,
          detail,
          ['Accept & Install', 'Cancel']
        )
        if (choice !== 0) return
      }
    }

    this.packErrors.delete(id)
    this.canceling.delete(id)
    const initial: PackProgressEvent = {
      packId: id,
      stage: 'downloading',
      fraction: 0,
      message: isRepair ? 'Starting repair…' : isUpdate ? 'Starting update…' : 'Starting download…'
    }
    this.activeJobs.set(id, initial)
    this.renderMasterDetail()

    try {
      const onProg = (ev: PackProgressEvent) => {
        this.activeJobs.set(id, ev)
        this.applyProgress(id, ev)
      }
      const nextStatus = isRepair
        ? await api.packs.repair(id, onProg)
        : await api.packs.install(id, onProg)

      this.activeJobs.delete(id)
      this.canceling.delete(id)
      this.packErrors.delete(id)
      const idx = this.packs.findIndex((p) => p.manifest.id === id)
      if (idx >= 0) this.packs[idx] = nextStatus

      this.lspStatuses = await api.lsp.statuses().catch(() => this.lspStatuses)
      this.selectedId = id
      this.renderMasterDetail()
      this.cb.onPacksLoaded?.(this.packs)
      this.cb.onPacksChanged()

      const verb = isRepair ? 'Repaired' : isUpdate ? 'Updated' : 'Installed'
      showToast(`${verb} "${nextStatus.manifest.name}".`, 'success', {
        detail: summarizeWhatWasAdded(nextStatus),
        durationMs: 4500,
        action: this.buildPostInstallToastAction(nextStatus)
      })
    } catch (err) {
      const last = this.activeJobs.get(id)
      const wasCanceled = this.canceling.has(id) || last?.stage === 'cancelled' || /cancel/i.test(String(err))
      this.activeJobs.delete(id)
      this.canceling.delete(id)
      if (wasCanceled) {
        this.packErrors.delete(id)
        this.renderMasterDetail()
        showToast('Installation canceled.', 'info')
      } else {
        const msg = cleanErrorMessage(err)
        this.packErrors.set(id, { message: msg, isRepair })
        this.renderMasterDetail()
        showToast(
          isRepair ? 'Extension repair failed.' : isUpdate ? 'Extension update failed.' : 'Extension installation failed.',
          'error',
          { detail: msg }
        )
      }
    }
  }

  private applyProgress(id: string, ev: PackProgressEvent): void {
    const rowHandle = this.rowHandles.get(id)
    if (rowHandle) this.populateRowStatus(rowHandle.statusEl, rowHandle.status)
    this.applyProgressToDetail(id, ev)
  }

  private applyProgressToDetail(id: string, ev: PackProgressEvent): void {
    const handle = this.detailProgress
    if (!handle || handle.packId !== id) return
    const active = ev.stage !== 'done' && ev.stage !== 'error' && ev.stage !== 'cancelled'
    handle.wrap.hidden = !active
    handle.actionsWrap.hidden = active

    const isCanceling = this.canceling.has(id)
    handle.cancelBtn.disabled = isCanceling || ev.stage === 'configuring' || ev.stage === 'verifying'
    handle.cancelBtn.textContent = isCanceling ? 'Canceling…' : 'Cancel'

    const pct = Math.max(0, Math.min(100, Math.round((ev.fraction || 0) * 100)))
    handle.fill.style.width = `${pct}%`

    const stageNames: Record<PackProgressEvent['stage'], string> = {
      downloading: 'Downloading',
      verifying: 'Verifying SHA-256',
      extracting: 'Extracting',
      configuring: 'Configuring',
      done: 'Complete',
      error: 'Error',
      cancelled: 'Canceled'
    }
    const parts = [`${stageNames[ev.stage]} · ${pct}%`]
    if (ev.bytesDownloaded != null && ev.bytesTotal) {
      parts.push(`(${formatBytes(ev.bytesDownloaded)} / ${formatBytes(ev.bytesTotal)})`)
    }
    if (ev.message) parts.push(`— ${ev.message}`)
    handle.label.textContent = parts.join(' ')
  }

  private buildPostInstallToastAction(status: PackStatus): { label: string; run: () => void } | undefined {
    const m = status.manifest
    if (m.kind === 'font' && m.provides.fonts?.length) {
      const family = m.provides.fonts[0].family
      if (m.id !== 'nerd-symbols' && !/\bsymbols\b/i.test(family)) {
        return {
          label: 'Apply Font',
          run: () => {
            const prev = this.cb.getState().effective.profileDefaults.fontFamily
            this.cb.setSetting(['profileDefaults', 'fontFamily'], family, 0)
            showToast(`Terminal font set to "${family}".`, 'success', {
              action: { label: 'Undo', run: () => this.cb.setSetting(['profileDefaults', 'fontFamily'], prev, 0) }
            })
          }
        }
      }
    }
    if (m.kind === 'theme-bundle' && this.cb.onNavigate) {
      return { label: 'View Color Schemes', run: () => this.cb.onNavigate?.('schemes') }
    }
    if (status.installPath) {
      const target = status.installPath
      return { label: 'Open Folder', run: () => api.fs.reveal(target) }
    }
    return undefined
  }

  private async uninstallPack(status: PackStatus): Promise<void> {
    const nativeLoc = status.installPath ? toNativePath(status.installPath) : 'its install folder'
    const res = await api.confirm(
      `Uninstall "${status.manifest.name}"?`,
      `Deletes installed files under ${nativeLoc}.`,
      ['Uninstall', 'Cancel']
    )
    if (res !== 0) return
    try {
      const updated = await api.packs.uninstall(status.manifest.id)
      this.packErrors.delete(status.manifest.id)
      const idx = this.packs.findIndex((p) => p.manifest.id === status.manifest.id)
      if (idx >= 0) this.packs[idx] = updated
      this.lspStatuses = await api.lsp.statuses().catch(() => this.lspStatuses)
      this.renderMasterDetail()
      this.cb.onPacksLoaded?.(this.packs)
      this.cb.onPacksChanged()
      showToast(`Uninstalled "${status.manifest.name}".`, 'info')
    } catch (err) {
      showToast('Could not uninstall extension.', 'error', { detail: String(err) })
    }
  }

  private async removeCustomPack(status: PackStatus): Promise<void> {
    const detail = status.installed
      ? `Removes this extension from the catalog and deletes files under ${status.installPath ? toNativePath(status.installPath) : 'its install folder'}.`
      : 'Removes this custom manifest from the catalog.'
    const res = await api.confirm(
      `Remove "${status.manifest.name}"?`,
      detail,
      [status.installed ? 'Remove & Delete' : 'Remove', 'Cancel']
    )
    if (res !== 0) return
    try {
      await api.packs.removeCustom(status.manifest.id)
      this.packErrors.delete(status.manifest.id)
      this.packs = this.packs.filter((p) => p.manifest.id !== status.manifest.id)
      this.lspStatuses = await api.lsp.statuses().catch(() => this.lspStatuses)
      this.renderMasterDetail()
      this.cb.onPacksLoaded?.(this.packs)
      this.cb.onPacksChanged()
      showToast(`Removed "${status.manifest.name}".`, 'info')
    } catch (err) {
      showToast('Could not remove extension.', 'error', { detail: String(err) })
    }
  }

  private async previewCustomSource(): Promise<void> {
    const seq = ++this.customPreviewSeq
    const src = this.customSourceInput.value.trim()
    this.customValidationBlocked = false
    this.customSubmitBtn.disabled = false
    this.customPreviewEl.replaceChildren()
    if (!src) {
      this.customPreviewEl.hidden = true
      return
    }
    this.customPreviewEl.hidden = false

    if (/^http:\/\//i.test(src)) {
      this.customValidationBlocked = true
      this.customSubmitBtn.disabled = true
      const box = h('div', 'st-pack-preview-box st-preview-error')
      box.append(
        h('div', 'st-pack-preview-head', 'Insecure URL rejected'),
        h('div', 'st-row-hint st-warn-text', 'Manifests must use https:// or a local .json file.')
      )
      this.customPreviewEl.append(box)
      return
    }

    if (/^https:\/\//i.test(src)) {
      const box = h('div', 'st-pack-preview-box')
      box.append(
        h('div', 'st-pack-preview-head', 'Remote HTTPS manifest'),
        h('div', 'st-row-hint', `Will validate schema, HTTPS URLs, and SHA-256 digests from ${src} before adding.`)
      )
      this.customPreviewEl.append(box)
      return
    }

    const res = await api.fs.read(src).catch(() => null)
    if (seq !== this.customPreviewSeq) return
    this.customPreviewEl.replaceChildren()

    if (!res || res.text == null) {
      this.customValidationBlocked = true
      this.customSubmitBtn.disabled = true
      this.customPreviewEl.append(
        h('div', 'st-row-hint st-warn-text', 'Could not read that file path.')
      )
      return
    }

    try {
      const m = JSON.parse(res.text) as Partial<PackManifest>
      const errors: string[] = []
      if (!m.id || !PACK_ID_RE.test(m.id)) {
        errors.push('Invalid extension ID (2–48 lowercase letters, digits, or hyphens).')
      }
      if (!m.name?.trim()) errors.push('Missing extension name.')
      if (!m.version?.trim()) errors.push('Missing version.')
      const platformKeys = Object.keys(m.platforms ?? {})
      if (!platformKeys.length) errors.push('Manifest declares no platform artifacts.')

      for (const [plat, def] of Object.entries(m.platforms ?? {})) {
        for (const step of def?.postInstallSteps ?? []) {
          if (!ALLOWED_POST_INSTALL_STEPS.has(step)) {
            errors.push(`Disallowed post-install step "${step}" on ${plat}.`)
          }
        }
        for (const a of def?.artifacts ?? []) {
          const shaOk = typeof a.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(a.sha256.trim())
          const urls = Object.values(a.urls ?? {})
          const hasBadUrl = urls.length === 0 || urls.some((u) => !/^https:\/\//i.test(u.trim()))
          if (!shaOk) errors.push(`Artifact "${a.filename}" is missing a valid SHA-256 digest.`)
          if (hasBadUrl) errors.push(`Artifact "${a.filename}" must use https:// URLs.`)
        }
      }

      const box = h('div', `st-pack-preview-box${errors.length ? ' st-preview-error' : ''}`)
      const head = h('div', 'st-pack-preview-head')
      head.append(h('strong', '', m.name || m.id || 'Unnamed Extension'), h('span', 'st-tag', `v${m.version || '?'}`))
      box.append(head)
      if (m.summary) box.append(h('div', 'st-row-hint', m.summary))
      if (errors.length) {
        this.customValidationBlocked = true
        this.customSubmitBtn.disabled = true
        box.append(h('div', 'st-custom-validation-msg st-warn-text', errors[0]))
      } else if (!isCompatibleWithCurrentOs(platformKeys)) {
        box.append(h('div', 'st-custom-validation-msg st-warn-text', `Targets other OS: ${platformKeys.join(', ')}.`))
      }
      this.customPreviewEl.append(box)
    } catch {
      this.customValidationBlocked = true
      this.customSubmitBtn.disabled = true
      this.customPreviewEl.append(h('div', 'st-row-hint st-warn-text', 'Invalid JSON file.'))
    }
  }

  private async submitCustomPack(): Promise<void> {
    const src = this.customSourceInput.value.trim()
    if (!src) {
      this.customSourceInput.focus()
      return
    }
    if (/^http:\/\//i.test(src)) {
      await this.previewCustomSource()
      return
    }
    if (this.customValidationBlocked) {
      showToast('Fix the manifest validation errors before adding.', 'warn')
      return
    }
    this.customSubmitBtn.disabled = true
    this.customSubmitBtn.textContent = 'Adding…'
    try {
      const added = await api.packs.addCustom(src)
      showToast(`Added "${added.manifest.name}" to Extensions.`, 'success')
      this.customSourceInput.value = ''
      this.customPreviewEl.hidden = true
      this.setSourcesOpen(false)
      this.view = 'browse'
      this.selectedId = added.manifest.id
      await this.load(true)
      this.cb.onPacksChanged()
    } catch (err) {
      showToast('Could not add custom manifest.', 'error', { detail: String(err) })
    } finally {
      this.customSubmitBtn.disabled = false
      this.customSubmitBtn.textContent = 'Add'
    }
  }
}

// ---- Helpers ----

const INVENTORY_KIND_LABEL: Record<PackInstalledItem['kind'], string> = {
  profile: 'Profile',
  bin: 'Command',
  font: 'Font',
  prompt: 'Prompt',
  plugin: 'Plugin',
  theme: 'Color Scheme',
  grammar: 'Grammar',
  lsp: 'Language Server',
  linter: 'Linter',
  'editor-engine': 'Office Engine',
  file: 'Files'
}

function shortRoleText(status: PackStatus): string {
  const m = status.manifest
  if (m.id === 'office-onlyoffice') return '3-in-1 MS Office suite (Word, Excel, PowerPoint) · AGPL-3.0'
  if (m.id === 'office-univer-sheets') return 'Excel spreadsheet editor (.xlsx, .xlsm, .xls, .ods)'
  if (m.id === 'office-umo-editor') return 'Paginated Word document editor (.docx, .doc, .odt, .rtf)'
  if (m.id === 'office-pptist') return 'PowerPoint slide studio (.pptx, .ppt, .odp) · AGPL-3.0'
  if (m.id === 'msys2-zsh') return 'Unix shell environment with Zsh and Git'
  if (m.id === 'clink') return 'Readline editing and completions for Command Prompt'
  if (m.id === 'zsh-powerlevel10k') return 'Powerlevel10k prompt and Zsh plugins'
  if (m.id === 'starship') return 'Cross-shell prompt engine'
  if (m.id === 'nerd-symbols') return 'Fallback Nerd Font icon glyphs'
  if (m.id === 'jetbrains-mono-nf') return 'Monospace typeface with Nerd Font icons'
  if (m.id === 'maple-mono-nf-cn') return 'CJK and Latin 2:1 monospace typeface'
  if (m.id === 'cli-essentials') return 'ripgrep, fd, fzf, bat, and jq'
  return m.summary
}

function toNativePath(p: string): string {
  return api.platform === 'win32' ? p.replace(/\//g, '\\') : p
}

function findPacksRootDir(installed: PackStatus[]): string | null {
  for (const p of installed) {
    if (!p.installPath) continue
    const trimmed = p.installPath.replace(/[\\/]+$/, '')
    const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    if (sep > 0) return trimmed.slice(0, sep)
  }
  return null
}

function currentPlatformPrefixes(): string[] {
  if (api.platform === 'win32') return ['windows-x64', 'windows-arm64']
  if (api.platform === 'darwin') return ['macos-arm64', 'macos-x64']
  return ['linux-x64', 'linux-arm64']
}

function isCompatibleWithCurrentOs(platformKeys: string[]): boolean {
  if (platformKeys.includes('any')) return true
  const osPrefix = api.platform === 'win32' ? 'windows-' : api.platform === 'darwin' ? 'macos-' : 'linux-'
  return platformKeys.some((k) => k.startsWith(osPrefix))
}

function estimateDownloadSize(status: PackStatus): number {
  if (typeof status.downloadSizeBytes === 'number' && status.downloadSizeBytes > 0) {
    return status.downloadSizeBytes
  }
  const plats = status.manifest.platforms ?? {}
  const preferredKeys = [...currentPlatformPrefixes(), 'any']
  for (const key of preferredKeys) {
    const spec = plats[key]
    if (spec?.artifacts?.length) {
      return spec.artifacts.reduce((acc, a) => acc + (a.size || 0), 0)
    }
  }
  const first = Object.values(plats)[0]
  return (first?.artifacts ?? []).reduce((acc, a) => acc + (a.size || 0), 0)
}

function isShaVerified(manifest: PackManifest): boolean {
  if (manifest.official) return true
  const arts = Object.values(manifest.platforms ?? {}).flatMap((p) => p?.artifacts ?? [])
  return arts.length > 0 && arts.every((a) => /^[0-9a-f]{64}$/i.test((a.sha256 ?? '').trim()))
}

function buildStructuredIncludes(provides?: PackManifest['provides']): [string, string][] {
  if (!provides) return []
  const out: [string, string][] = []
  if (provides.editorEngine) {
    const eng = provides.editorEngine
    const exts = eng.extensions.map((e) => (e.startsWith('.') ? e : `.${e}`)).join(', ')
    out.push([eng.family === 'suite' ? 'Office Suite' : 'Office Editor', `${eng.name} (${exts})`])
  }
  if (provides.grammars?.length) {
    out.push(['Syntax Grammars', provides.grammars.map((g) => g.name).join(', ')])
  }
  if (provides.lsp?.length) {
    out.push(['Language Servers', provides.lsp.map((l) => `${l.name} (${l.command})`).join(', ')])
  }
  if (provides.linters?.length) {
    out.push(['Linters', provides.linters.map((l) => l.name).join(', ')])
  }
  if (provides.profiles?.length) {
    out.push(['Shell Profile', provides.profiles.join(', ')])
  }
  if (provides.prompt) {
    out.push(['Prompt Engine', provides.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship'])
  }
  if (provides.zshPlugins) {
    out.push([
      'Zsh Plugins',
      'Inline history suggestions, syntax highlighting, extended completions, prefix search, Git aliases'
    ])
  }
  if (provides.bins?.length) {
    out.push(['Commands', provides.bins.join(', ')])
  }
  if (provides.fonts?.length) {
    const grouped = new Map<string, number>()
    for (const f of provides.fonts) {
      grouped.set(f.family, (grouped.get(f.family) ?? 0) + 1)
    }
    const labels = [...grouped.entries()].map(([fam, count]) => (count > 1 ? `${fam} (${count} styles)` : fam))
    out.push(['Font Family', labels.join(', ')])
  }
  return out
}

function findProfileForPack(status: PackStatus, profiles: Profile[]): Profile | null {
  const byPackId = profiles.find((p) => p.packId === status.manifest.id)
  if (byPackId) return byPackId
  const declared = status.manifest.provides.profiles ?? []
  for (const key of declared) {
    const direct = profiles.find((p) => p.id === key || p.shellKind === key)
    if (direct) return direct
  }
  if (status.manifest.id === 'msys2-zsh') {
    return profiles.find((p) => p.shellKind === 'zsh') ?? null
  }
  if (status.manifest.id === 'clink') {
    return profiles.find((p) => p.shellKind === 'cmd') ?? null
  }
  return null
}

function resolveInstalledItems(status: PackStatus, st: SettingsState): PackInstalledItem[] {
  if (status.installedItems && status.installedItems.length > 0) {
    return status.installedItems
  }
  const m = status.manifest
  const items: PackInstalledItem[] = []
  if (m.provides.editorEngine) {
    const eng = m.provides.editorEngine
    items.push({
      kind: 'editor-engine',
      label: eng.name,
      detail: eng.extensions.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`)).join(', '),
      active: status.healthy
    })
  }
  if (m.provides.grammars?.length) {
    for (const g of m.provides.grammars) {
      items.push({
        kind: 'grammar',
        label: g.name,
        detail: g.extensions.map((ext) => (ext.startsWith('.') ? ext : `.${ext}`)).join(', '),
        active: true
      })
    }
  }
  if (m.provides.lsp?.length) {
    for (const l of m.provides.lsp) {
      items.push({
        kind: 'lsp',
        label: l.name,
        detail: l.command,
        active: Boolean(st.effective.editor.lspEnabled)
      })
    }
  }
  if (m.provides.linters?.length) {
    for (const l of m.provides.linters) {
      items.push({
        kind: 'linter',
        label: l.name,
        detail: `${l.command} (CLI tool)`
      })
    }
  }
  if (m.provides.profiles?.length) {
    const matched = findProfileForPack(status, st.profiles)
    for (const p of m.provides.profiles) {
      items.push({
        kind: 'profile',
        label: matched ? matched.name : p,
        detail: m.id === 'clink' ? 'Readline & prompt integration for Command Prompt' : 'Shell profile',
        active: true
      })
    }
  }
  if (m.provides.prompt) {
    const promptMode = st.effective.profileDefaults.promptStyle
    items.push({
      kind: 'prompt',
      label: m.provides.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship',
      detail: promptMode === 'none' ? 'Disabled' : 'Available in new tabs',
      active: promptMode !== 'none'
    })
  }
  if (m.provides.zshPlugins) {
    for (const pl of [
      'Inline History Suggestions',
      'Command Syntax Highlighting',
      'Extended Tab Completions',
      'Prefix History Search',
      'Git Command Aliases'
    ]) {
      items.push({ kind: 'plugin', label: pl, active: true })
    }
  }
  if (m.provides.fonts?.length) {
    const grouped = new Map<string, number>()
    for (const f of m.provides.fonts) {
      grouped.set(f.family, (grouped.get(f.family) ?? 0) + 1)
    }
    for (const [family, count] of grouped) {
      items.push({
        kind: 'font',
        label: family,
        detail: `${count} style${count === 1 ? '' : 's'}`,
        active: true
      })
    }
  }
  if (m.provides.bins?.length) {
    const binsOn = !!st.effective.packs.addBinsToPath
    for (const bin of m.provides.bins) {
      items.push({ kind: 'bin', label: bin, active: binsOn })
    }
  }
  if (!items.length && status.installPath) {
    items.push({
      kind: 'file',
      label: m.name,
      path: status.installPath,
      active: status.healthy
    })
  }
  return items
}

function summarizeWhatWasAdded(status: PackStatus): string {
  const m = status.manifest
  const parts: string[] = []
  if (m.provides.editorEngine) {
    parts.push(`Office Editor: ${m.provides.editorEngine.name}`)
  }
  if (m.provides.grammars?.length) parts.push(`Grammars: ${m.provides.grammars.map((g) => g.name).join(', ')}`)
  if (m.provides.lsp?.length) parts.push(`Language Server: ${m.provides.lsp.map((l) => l.name).join(', ')}`)
  if (m.provides.linters?.length) parts.push(`Linters: ${m.provides.linters.map((l) => l.name).join(', ')}`)
  if (m.provides.profiles?.length) parts.push(`Profile: ${m.provides.profiles.join(', ')}`)
  if (m.provides.bins?.length) parts.push(`Commands: ${m.provides.bins.join(', ')}`)
  if (m.provides.fonts?.length) {
    const fams = [...new Set(m.provides.fonts.map((f) => f.family))]
    parts.push(`Font: ${fams.join(', ')}`)
  }
  if (m.provides.prompt) parts.push(`Prompt: ${m.provides.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship'}`)
  if (!parts.length && status.installPath) return toNativePath(status.installPath)
  return parts.join(' · ')
}

function formatInstalledDate(raw?: number | string | null): string | null {
  if (raw == null || raw === '') return null
  let ms: number
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    ms = raw < 1e12 ? raw * 1000 : raw
  } else {
    const parsed = Date.parse(raw)
    if (!Number.isFinite(parsed)) return null
    ms = parsed
  }
  const d = new Date(ms)
  try {
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
  } catch {
    return d.toISOString().slice(0, 10)
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function cleanErrorMessage(err: unknown): string {
  const s = String(err ?? 'Unknown error').replace(/^Error:\s*/i, '').trim()
  return s || 'Unknown error'
}
