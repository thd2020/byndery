import './settings.css'
import type { DefaultTerminalState, SystemFont, UpdateState } from '../../../shared/api'
import { score as fuzzyScore } from '../../../shared/fuzzy'
import type { PackStatus } from '../../../shared/packs'
import { allSchemes, slugifySchemeId, type ColorScheme, type TerminalPalette } from '../../../shared/schemes'
import {
  DEFAULT_SETTINGS,
  SHELL_PLUGINS,
  getPath,
  merge,
  setPath,
  type BackgroundAlign,
  type BackgroundStretch,
  type Profile,
  type Settings,
  type SettingsState,
  type TerminalSettings,
  type WindowMaterial
} from '../../../shared/settings'
import { api, h, pickFolder } from '../bridge'
import { svgIcon, type IconName } from '../icons'
import { comboFromEvent, formatKey, normalizeChord, type Action, type Keymap, type Scope } from '../keymap'
import { showToast } from '../toast'
import { IntegrationsPage } from './integrations-page'
import { PacksPage } from './packs-page'
import { PaletteStudio } from './palette-studio'
import { SettingsPreview, formatFontStackCss, profileIconName } from './preview'

type Path = string[]

interface FieldBinding {
  path: Path
  sync: (state: SettingsState) => void
}

interface SearchEntry {
  pageId: string
  pageLabel: string
  section: string
  label: string
  hint?: string
  path: Path
  synonyms: string[]
  formatValue?: (v: unknown) => string
}

interface PendingWrite {
  path: Path
  value: unknown
  timer: number
}

const ACCENT_PRESETS = [
  '#2bb68b',
  '#3b82f6',
  '#8b5cf6',
  '#ec4899',
  '#f59e0b',
  '#ef4444',
  '#06b6d4',
  '#84cc16'
]

const PROFILE_ICON_OPTIONS: [string, IconName, string][] = [
  ['zsh', 'shellZsh', 'Zsh'],
  ['bash', 'terminal', 'Bash / Shell'],
  ['pwsh', 'shellPwsh', 'PowerShell'],
  ['cmd', 'shellCmd', 'Command Prompt'],
  ['wsl', 'shellWsl', 'WSL / Linux'],
  ['code', 'code', 'Code'],
  ['sparkle', 'sparkle', 'Sparkle'],
  ['package', 'package', 'Pack']
]

const ALIGN_POINTS: [BackgroundAlign, string][] = [
  ['top-left', 'Top left'],
  ['top', 'Top center'],
  ['top-right', 'Top right'],
  ['left', 'Middle left'],
  ['center', 'Center'],
  ['right', 'Middle right'],
  ['bottom-left', 'Bottom left'],
  ['bottom', 'Bottom center'],
  ['bottom-right', 'Bottom right']
]

const PREVIEW_PAGES = new Set(['appearance', 'window', 'editor', 'defaults', 'schemes'])

const PAGE_ALIASES: Record<string, string> = {
  general: 'general',
  updates: 'general',
  appearance: 'appearance',
  window: 'window',
  chrome: 'window',
  editor: 'editor',
  markdown: 'editor',
  files: 'files',
  history: 'files',
  memory: 'files',
  defaults: 'defaults',
  profiles: 'defaults',
  shell: 'defaults',
  schemes: 'schemes',
  colors: 'schemes',
  palettes: 'schemes',
  packs: 'packs',
  tools: 'packs',
  integrations: 'integrations',
  agents: 'integrations',
  mcp: 'integrations',
  keys: 'keys',
  keyboard: 'keys',
  shortcuts: 'keys'
}

const TERMINAL_SETTING_KEYS: (keyof TerminalSettings)[] = [
  'fontFamily',
  'fallbackFonts',
  'fontSize',
  'lineHeight',
  'letterSpacing',
  'fontWeight',
  'fontWeightBold',
  'ligatures',
  'cursorStyle',
  'cursorBlink',
  'cursorColor',
  'colorScheme',
  'lightColorScheme',
  'darkColorScheme',
  'customColors',
  'background',
  'scrollback',
  'scrollOnInput',
  'copyOnSelect',
  'rightClickPastes',
  'confirmMultilinePaste',
  'trimTrailingWhitespace',
  'bellStyle',
  'osc52Clipboard',
  'padding',
  'unfocusedPaneDim',
  'promptStyle'
]

/**
 * Commercial 3-zone Settings Studio:
 *   Zone 1 (Left Rail 236px): Fuzzy search + @modified filter + grouped nav + collapsible Profiles + footer actions
 *   Zone 2 (Center Canvas): Incremental zero-teardown cards, rich pickers, Color Scheme Studio, Packs Store, Integrations Hub, Keyboard
 *   Zone 3 (Sticky Right Preview 320px): 60fps Live Terminal & Markdown Specimen Preview
 */
export class SettingsSheet {
  private backdrop = h('div', 'st-backdrop')
  private dialog = h('div', 'st-dialog')
  private rail = h('nav', 'st-rail')
  private searchInput!: HTMLInputElement
  private searchClearBtn!: HTMLButtonElement
  private modifiedPill!: HTMLButtonElement
  private navScroll = h('div', 'st-nav-scroll')
  private profilesListEl = h('div', 'st-nav-profiles')
  private profilesToggleBtn!: HTMLButtonElement
  private profilesExpanded = true
  private navButtons = new Map<string, HTMLButtonElement>()
  private packsNavBadge = h('span', 'st-nav-badge')
  private lastProfilesSig = ''

  private mainWrap = h('div', 'st-main')
  private errorBanner = h('div', 'st-error-banner')
  private pageHost = h('div', 'st-canvas')
  private searchHost = h('div', 'st-canvas st-search-canvas')
  private preview = new SettingsPreview()

  private page = 'appearance'
  private mountedPage = ''
  private searchQuery = ''
  private modifiedOnly = false
  private restoreFocus: HTMLElement | null = null

  private localState: SettingsState | null = null
  private updateState: UpdateState | null = null
  private defaultTerminal: DefaultTerminalState | null = null
  private cachedFonts: SystemFont[] | null = null
  private fontsLoading: Promise<SystemFont[]> | null = null

  private bindings: FieldBinding[] = []
  private pageSyncHooks: ((state: SettingsState) => void)[] = []
  private pendingWrites = new Map<string, PendingWrite>()
  private activePopoverClose: (() => void) | null = null
  private activePopoverAnchor: HTMLElement | null = null

  // Specialized full-page controllers (lazy-created and kept mounted cleanly)
  private paletteStudio: PaletteStudio | null = null
  private packsPage: PacksPage | null = null
  private integrationsPage: IntegrationsPage | null = null
  private previewSchemeOverride: ColorScheme | null = null
  private previewPaletteOverride: TerminalPalette | null = null

  // Keyboard recording state
  private recordingActionId: string | null = null
  private keyFilter = ''
  private keyFilterInput: HTMLInputElement | null = null
  private keyRowHandles = new Map<
    string,
    {
      row: HTMLElement
      action: Action
      cell: HTMLButtonElement
      conflictEl: HTMLElement
      resetBtn: HTMLButtonElement
      scopeGroup: HTMLElement
    }
  >()
  private keyScopeGroups = new Map<Scope, HTMLElement>()

  // Search index built once for instant fuzzy search
  private searchIndex: SearchEntry[] = []

  constructor(
    private readonly getExternalState: () => SettingsState,
    private readonly getActiveProfileId: () => string,
    private readonly keymap: Keymap,
    private readonly onOpenFile: (path: string) => void,
    private readonly onOpenNewWindow: (profileId: string) => void
  ) {
    this.searchIndex = buildSearchIndex()
    this.buildShell()
    this.bindGlobalEvents()
  }

  private state(): SettingsState {
    return this.localState ?? this.getExternalState()
  }

  private effectiveStateWithDrafts(): SettingsState {
    const base = this.state()
    if (!this.pendingWrites.size) return base
    const nextUser = structuredClone(base.user) as Record<string, unknown>
    for (const { path, value } of this.pendingWrites.values()) {
      setPath(nextUser, path, value)
    }
    const nextEff = merge(DEFAULT_SETTINGS, nextUser) as Settings
    const nextProfiles = base.profiles.map((p) => {
      const userOv = (nextUser.profiles as Record<string, unknown> | undefined)?.[p.id]
      const merged = merge({ ...p, ...nextEff.profileDefaults }, userOv ?? {}) as Profile
      return merged
    })
    return {
      ...base,
      effective: nextEff,
      user: nextUser as SettingsState['user'],
      profiles: nextProfiles
    }
  }

  private buildShell(): void {
    this.backdrop.hidden = true
    this.backdrop.addEventListener('mousedown', (e) => {
      if (e.target === this.backdrop) this.close()
    })

    this.dialog.setAttribute('role', 'dialog')
    this.dialog.setAttribute('aria-modal', 'true')
    this.dialog.setAttribute('aria-label', 'Settings')
    this.dialog.dataset.ownKeys = ''
    this.dialog.tabIndex = -1

    this.buildRail()

    // Error banner
    this.errorBanner.hidden = true

    // Close button in top-right corner of studio
    const closeBtn = h('button', 'st-close-btn')
    closeBtn.type = 'button'
    closeBtn.title = 'Close Settings (Esc)'
    closeBtn.setAttribute('aria-label', 'Close Settings')
    closeBtn.append(svgIcon('close', 'st-ic-sm'))
    closeBtn.addEventListener('click', () => this.close())

    this.searchHost.hidden = true
    this.mainWrap.append(this.errorBanner, this.pageHost, this.searchHost)
    this.dialog.append(this.rail, this.mainWrap, this.preview.el, closeBtn)
    this.backdrop.append(this.dialog)
    document.body.append(this.backdrop)
  }

  private buildRail(): void {
    const top = h('div', 'st-rail-top')
    const titleRow = h('div', 'st-rail-title-row')
    titleRow.append(h('div', 'st-rail-title', 'Settings'))
    top.append(titleRow)

    // Sticky instant search + @modified pill
    const searchWrap = h('div', 'st-rail-search')
    searchWrap.append(svgIcon('search', 'st-ic-sm'))
    this.searchInput = h('input', 'st-rail-search-input')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search settings…'
    this.searchInput.spellcheck = false
    this.searchInput.setAttribute('aria-label', 'Search settings')

    this.searchClearBtn = h('button', 'st-rail-search-clear')
    this.searchClearBtn.type = 'button'
    this.searchClearBtn.hidden = true
    this.searchClearBtn.setAttribute('aria-label', 'Clear search')
    this.searchClearBtn.append(svgIcon('close', 'st-ic-xs'))
    this.searchClearBtn.addEventListener('click', () => {
      this.searchInput.value = ''
      this.searchQuery = ''
      this.searchClearBtn.hidden = true
      this.updateSearchView()
      this.searchInput.focus()
    })

    this.searchInput.addEventListener('input', () => {
      this.searchQuery = this.searchInput.value.trim()
      this.searchClearBtn.hidden = !this.searchQuery
      this.updateSearchView()
    })
    searchWrap.append(this.searchInput, this.searchClearBtn)

    const filterRow = h('div', 'st-rail-filter-row')
    this.modifiedPill = h('button', 'st-mod-pill', '@modified')
    this.modifiedPill.type = 'button'
    this.modifiedPill.setAttribute('aria-pressed', 'false')
    this.modifiedPill.title = 'Show only settings changed from defaults'
    this.modifiedPill.addEventListener('click', () => {
      this.modifiedOnly = !this.modifiedOnly
      this.modifiedPill.classList.toggle('active', this.modifiedOnly)
      this.modifiedPill.setAttribute('aria-pressed', String(this.modifiedOnly))
      this.updateSearchView()
    })
    filterRow.append(this.modifiedPill)
    top.append(searchWrap, filterRow)

    // Grouped Navigation
    const addGroup = (title: string): HTMLElement => {
      const grp = h('div', 'st-nav-group')
      grp.append(h('div', 'st-nav-group-label', title))
      this.navScroll.append(grp)
      return grp
    }

    const addItem = (parent: HTMLElement, id: string, label: string, ic: IconName): HTMLButtonElement => {
      const btn = h('button', 'st-nav-item')
      btn.type = 'button'
      btn.append(svgIcon(ic, 'st-ic-sm'), h('span', 'st-nav-label', label))
      btn.addEventListener('click', () => this.navigate(id))
      this.navButtons.set(id, btn)
      parent.append(btn)
      return btn
    }

    const wsGroup = addGroup('Workspace')
    addItem(wsGroup, 'appearance', 'Appearance', 'sparkle')
    addItem(wsGroup, 'window', 'Window & Chrome', 'layoutWorkspace')
    addItem(wsGroup, 'editor', 'Editor & Markdown', 'fileMd')
    addItem(wsGroup, 'files', 'Files & Memory', 'folder')

    const termGroup = addGroup('Terminal')
    addItem(termGroup, 'defaults', 'Profile Defaults', 'sliders')

    // Collapsible Profiles section
    this.profilesToggleBtn = h('button', 'st-nav-collapse')
    this.profilesToggleBtn.type = 'button'
    this.profilesToggleBtn.setAttribute('aria-expanded', 'true')
    const chev = svgIcon('chevronDown', 'st-ic-xs')
    chev.classList.add('st-collapse-chev')
    this.profilesToggleBtn.append(chev, h('span', '', 'Profiles'))
    this.profilesToggleBtn.addEventListener('click', () => {
      this.profilesExpanded = !this.profilesExpanded
      this.profilesListEl.hidden = !this.profilesExpanded
      this.profilesToggleBtn.setAttribute('aria-expanded', String(this.profilesExpanded))
      this.profilesToggleBtn.classList.toggle('collapsed', !this.profilesExpanded)
    })
    termGroup.append(this.profilesToggleBtn, this.profilesListEl)
    addItem(termGroup, 'schemes', 'Color Schemes', 'palette')

    const ecoGroup = addGroup('Ecosystem')
    const packsBtn = addItem(ecoGroup, 'packs', 'Optional Packs', 'package')
    this.packsNavBadge.hidden = true
    packsBtn.append(this.packsNavBadge)
    addItem(ecoGroup, 'integrations', 'Integrations & Agents', 'plug')
    addItem(ecoGroup, 'keys', 'Keyboard', 'keyboard')
    addItem(ecoGroup, 'general', 'General & Updates', 'settings')

    // Sticky Footer Actions
    const footer = h('div', 'st-rail-foot')
    const jsonBtn = h('button', 'st-rail-foot-btn')
    jsonBtn.type = 'button'
    jsonBtn.append(svgIcon('code', 'st-ic-sm'), h('span', '', 'Open settings.json'))
    jsonBtn.addEventListener('click', () => {
      const file = this.state().file
      this.close()
      this.onOpenFile(file)
    })

    footer.append(jsonBtn)
    if (api.platform === 'win32') {
      const wtBtn = h('button', 'st-rail-foot-btn')
      wtBtn.type = 'button'
      wtBtn.append(svgIcon('download', 'st-ic-sm'), h('span', '', 'Import Windows Terminal'))
      wtBtn.addEventListener('click', () => void this.importFromWindowsTerminal())
      footer.append(wtBtn)
    }
    this.rail.append(top, this.navScroll, footer)
  }

  private bindGlobalEvents(): void {
    // Cancel active keyboard shortcut recording on clicks outside the recording cell
    this.dialog.addEventListener('mousedown', (e) => {
      if (!this.recordingActionId) return
      const target = e.target as HTMLElement | null
      if (!target?.closest('.st-key-cell.recording')) {
        this.recordingActionId = null
        this.syncKeyRows(this.state())
      }
    })

    document.addEventListener('keydown', (e) => {
      if (!this.isOpen) return

      if (this.recordingActionId) {
        this.handleKeyRecord(e)
        return
      }

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (this.activePopoverClose) {
          const anchor = this.activePopoverAnchor
          this.activePopoverClose()
          anchor?.focus()
          return
        }
        if (this.mountedPage === 'packs' && this.packsPage?.closeOpenDrawer()) {
          return
        }
        if (this.mountedPage === 'schemes' && this.paletteStudio?.closeOpenDrawer()) {
          return
        }
        if (this.searchQuery || this.modifiedOnly) {
          this.searchInput.value = ''
          this.searchQuery = ''
          this.searchClearBtn.hidden = true
          this.modifiedOnly = false
          this.modifiedPill.classList.remove('active')
          this.modifiedPill.setAttribute('aria-pressed', 'false')
          this.updateSearchView()
          return
        }
        this.close()
        return
      }

      const chord = comboFromEvent(e)
      if (chord) {
        const settingsChords = this.keymap.keysOf('settings').map(normalizeChord)
        if (settingsChords.includes(chord)) {
          e.preventDefault()
          e.stopPropagation()
          this.close()
          return
        }
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        e.stopPropagation()
        this.searchInput.focus()
        this.searchInput.select()
        return
      }

      if (e.key === 'Tab') {
        this.trapTabFocus(e)
      }
    })

    api.settings.onChange((s) => {
      this.localState = s
      if (this.isOpen) this.syncFromState()
    })

    api.updates.onChange((u) => {
      this.updateState = u
      if (this.isOpen && this.mountedPage === 'general') {
        this.syncFromState()
      }
    })
  }

  private trapTabFocus(e: KeyboardEvent): void {
    const focusables = [...this.dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    )].filter((el) => el.offsetParent !== null && !el.closest('[hidden]'))
    if (!focusables.length) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const cur = document.activeElement as HTMLElement | null
    if (e.shiftKey) {
      if (!cur || cur === first || !this.dialog.contains(cur)) {
        e.preventDefault()
        last.focus()
      }
    } else if (!cur || cur === last || !this.dialog.contains(cur)) {
      e.preventDefault()
      first.focus()
    }
  }

  // ---- Public API ----

  get isOpen(): boolean {
    return !this.backdrop.hidden
  }

  open(page?: string): void {
    const wasOpen = this.isOpen
    if (!wasOpen) {
      this.restoreFocus = document.activeElement as HTMLElement | null
    }
    this.localState = this.getExternalState()
    let targetPackId: string | null = null
    if (page) {
      if (page.startsWith('pack:')) {
        targetPackId = page.slice(5)
        this.page = 'packs'
      } else {
        this.page = this.resolvePageId(page)
      }
      this.searchQuery = ''
      this.searchInput.value = ''
      this.searchClearBtn.hidden = true
      this.modifiedOnly = false
      this.modifiedPill.classList.remove('active')
      this.modifiedPill.setAttribute('aria-pressed', 'false')
    }

    this.backdrop.hidden = false
    requestAnimationFrame(() => this.backdrop.classList.add('open'))

    this.syncRailProfiles()
    this.syncModifiedBadge()
    this.syncErrorBanner()
    this.mountPage(this.page, true)
    if (targetPackId) this.packsPage?.focusPack(targetPackId)
    this.updateSearchView()

    if (!wasOpen) {
      this.searchInput.focus()
    }

    // Load async status in background without blocking modal opening
    const hadDefTerm = Boolean(this.defaultTerminal?.available)
    void Promise.all([
      api.updates.get().catch(() => null),
      api.platform === 'win32' ? api.defaultTerminal.get().catch(() => null) : Promise.resolve(null),
      api.packs.list().catch(() => null)
    ]).then(([u, dt, packs]) => {
      if (u) this.updateState = u
      if (dt) this.defaultTerminal = dt
      if (packs) this.syncPacksNavBadge(packs)
      if (this.isOpen && this.mountedPage === 'general') {
        const nowDefTerm = Boolean(this.defaultTerminal?.available)
        if (nowDefTerm !== hadDefTerm) this.mountPage('general', true)
        else this.syncFromState()
      }
    })
  }

  close(): void {
    if (this.backdrop.hidden) return
    this.flushPendingWrites()
    this.activePopoverClose?.()
    this.recordingActionId = null
    this.previewSchemeOverride = null
    this.previewPaletteOverride = null
    this.backdrop.classList.remove('open')
    this.backdrop.hidden = true
    this.restoreFocus?.focus()
    this.restoreFocus = null
  }

  refresh(): void {
    this.localState = this.getExternalState()
    if (!this.isOpen) return
    this.syncFromState()
  }

  // ---- Navigation & State Sync ----

  private resolvePageId(raw: string): string {
    if (raw.startsWith('profile:')) {
      const id = raw.slice(8)
      if (this.state().profiles.some((p) => p.id === id)) return raw
      return 'defaults'
    }
    return PAGE_ALIASES[raw.toLowerCase()] ?? 'appearance'
  }

  private navigate(pageId: string): void {
    this.flushPendingWrites()
    this.activePopoverClose?.()
    this.recordingActionId = null
    this.previewSchemeOverride = null
    this.previewPaletteOverride = null

    // Clear active search/modified mode when user explicitly clicks a nav page
    if (this.searchQuery || this.modifiedOnly) {
      this.searchQuery = ''
      this.searchInput.value = ''
      this.searchClearBtn.hidden = true
      this.modifiedOnly = false
      this.modifiedPill.classList.remove('active')
      this.modifiedPill.setAttribute('aria-pressed', 'false')
      this.searchHost.hidden = true
      this.pageHost.hidden = false
    }

    this.page = pageId
    this.mountPage(pageId, false)
    this.pageHost.scrollTop = 0
  }

  private navigateTo(pageId: string, settingPath?: string): void {
    this.navigate(pageId)
    if (!settingPath) return
    requestAnimationFrame(() => {
      const target = this.pageHost.querySelector<HTMLElement>(`[data-setting-path="${CSS.escape(settingPath)}"]`)
      if (!target) return
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      target.classList.remove('st-row-flash')
      void target.offsetWidth
      target.classList.add('st-row-flash')
      window.setTimeout(() => target.classList.remove('st-row-flash'), 1700)
      const focusable = target.querySelector<HTMLElement>(
        'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]):not(.st-reset-btn)'
      )
      focusable?.focus({ preventScroll: true })
    })
  }

  private syncPacksNavBadge(packs: PackStatus[]): void {
    const installed = packs.filter((p) => p.installed)
    const needsRepair = installed.filter((p) => !p.healthy).length
    const updates = installed.filter((p) => p.updateAvailable).length
    if (needsRepair > 0) {
      this.packsNavBadge.hidden = false
      this.packsNavBadge.className = 'st-nav-badge warn'
      this.packsNavBadge.textContent = String(installed.length)
      this.packsNavBadge.title = `${installed.length} installed · ${needsRepair} needs repair`
    } else if (updates > 0) {
      this.packsNavBadge.hidden = false
      this.packsNavBadge.className = 'st-nav-badge accent'
      this.packsNavBadge.textContent = String(installed.length)
      this.packsNavBadge.title = `${installed.length} installed · ${updates} update${updates === 1 ? '' : 's'} available`
    } else if (installed.length > 0) {
      this.packsNavBadge.hidden = false
      this.packsNavBadge.className = 'st-nav-badge'
      this.packsNavBadge.textContent = String(installed.length)
      this.packsNavBadge.title = `${installed.length} optional pack${installed.length === 1 ? '' : 's'} installed`
    } else {
      this.packsNavBadge.hidden = true
      this.packsNavBadge.textContent = ''
      this.packsNavBadge.title = ''
    }
  }

  private syncNavActive(): void {
    const active = this.searchQuery || this.modifiedOnly ? '' : this.page
    for (const [id, btn] of this.navButtons) {
      btn.classList.toggle('active', id === active)
      btn.setAttribute('aria-current', id === active ? 'page' : 'false')
    }
    for (const btn of this.profilesListEl.querySelectorAll<HTMLButtonElement>('.st-nav-item[data-page]')) {
      const match = btn.dataset.page === active
      btn.classList.toggle('active', match)
      btn.setAttribute('aria-current', match ? 'page' : 'false')
    }
  }

  private syncRailProfiles(): void {
    const st = this.state()
    const activeId = this.getActiveProfileId()
    const sig = `${activeId}|` + st.profiles.map((p) => `${p.id}:${p.name}:${p.icon}:${p.accent}:${p.hidden ? 1 : 0}`).join('|')
    if (sig === this.lastProfilesSig) return
    this.lastProfilesSig = sig

    this.profilesListEl.replaceChildren()
    for (const p of st.profiles) {
      const pid = `profile:${p.id}`
      const btn = h('button', `st-nav-item st-nav-profile${p.hidden ? ' muted' : ''}`)
      btn.type = 'button'
      btn.dataset.page = pid

      const dot = h('span', 'st-prof-dot')
      dot.style.background = p.accent || '#2bb68b'
      btn.append(svgIcon(profileIconName(p.icon, p.shellKind), 'st-ic-sm'), h('span', 'st-nav-label', p.name))
      if (p.id === activeId) {
        const badge = h('span', 'st-active-win-dot')
        badge.title = 'Active in this window'
        btn.append(badge)
      }
      btn.append(dot)
      btn.addEventListener('click', () => this.navigate(pid))
      this.profilesListEl.append(btn)
    }

    const addBtn = h('button', 'st-nav-item st-nav-add-profile')
    addBtn.type = 'button'
    addBtn.append(svgIcon('plus', 'st-ic-sm'), h('span', 'st-nav-label', 'New Profile'))
    addBtn.addEventListener('click', () => void this.createProfile())
    this.profilesListEl.append(addBtn)

    this.syncNavActive()
  }

  private syncErrorBanner(): void {
    const st = this.state()
    if (!st.error) {
      this.errorBanner.hidden = true
      return
    }
    this.errorBanner.hidden = false
    this.errorBanner.replaceChildren(
      svgIcon('warning', 'st-ic-sm'),
      h('span', 'st-error-text', `${st.error}. Previous valid settings remain active.`)
    )
    const openBtn = h('button', 'st-btn st-btn-xs', 'Open settings.json')
    openBtn.type = 'button'
    openBtn.addEventListener('click', () => {
      this.close()
      this.onOpenFile(st.file)
    })
    this.errorBanner.append(openBtn)
  }

  private countModifiedPaths(): number {
    const st = this.effectiveStateWithDrafts()
    const user = st.user as Record<string, unknown>
    let count = 0

    // Count indexed top-level settings that are overridden in user layer
    for (const entry of this.searchIndex) {
      if (this.isOverridden(st, entry.path)) count++
    }
    // Count per-profile overridden fields (matching @modified rows)
    for (const p of st.profiles) {
      const userProf = (user.profiles as Record<string, Record<string, unknown>> | undefined)?.[p.id]
      if (userProf) count += flattenLeafPaths(userProf).length
    }
    // Count custom color schemes (1 per scheme, not 26 nested color keys)
    const userSchemes = (user.schemes ?? {}) as Record<string, unknown>
    count += Object.keys(userSchemes).length
    // Count custom keyboard shortcut overrides
    const userKeys = (user.keys ?? {}) as Record<string, unknown>
    count += Object.keys(userKeys).length

    return count
  }

  private syncModifiedBadge(): void {
    const count = this.countModifiedPaths()
    this.modifiedPill.textContent = count > 0 ? `@modified (${count})` : '@modified'
  }

  /**
   * Incremental sync: updates every mounted field control, indicator, rail
   * profile list, and live preview WITHOUT tearing down the DOM.
   */
  private syncFromState(): void {
    const st = this.effectiveStateWithDrafts()
    this.syncErrorBanner()
    this.syncRailProfiles()
    this.syncModifiedBadge()

    // If viewing a profile that was deleted, fall back cleanly to defaults
    if (this.mountedPage.startsWith('profile:')) {
      const id = this.mountedPage.slice(8)
      if (!st.profiles.some((p) => p.id === id)) {
        this.page = 'defaults'
        this.mountPage('defaults', true)
        return
      }
    }

    for (const b of this.bindings) {
      if (this.pendingWrites.has(pathKey(b.path))) continue
      b.sync(st)
    }
    for (const hook of this.pageSyncHooks) {
      hook(st)
    }

    if (this.mountedPage === 'schemes') this.paletteStudio?.sync(st)
    else if (this.mountedPage === 'packs') this.packsPage?.sync(st)
    else if (this.mountedPage === 'integrations') this.integrationsPage?.sync(st)

    if (this.searchQuery || this.modifiedOnly) {
      this.renderSearchResults()
    }

    this.updatePreview()
  }

  // ---- Write & Reset Pipeline (60fps Preview + 120ms Debounced Persistence) ----

  private setSetting(path: Path, value: unknown, debounceMs = 0): void {
    const key = pathKey(path)
    const existing = this.pendingWrites.get(key)
    if (existing) window.clearTimeout(existing.timer)

    if (debounceMs > 0) {
      const timer = window.setTimeout(() => {
        this.pendingWrites.delete(key)
        void this.commitSetting(path, value)
      }, debounceMs)
      this.pendingWrites.set(key, { path, value, timer })
      // Immediate 60fps preview & modified badge update!
      this.updatePreview()
      return
    }

    this.pendingWrites.delete(key)
    void this.commitSetting(path, value)
  }

  private async commitSetting(path: Path, value: unknown): Promise<void> {
    try {
      const next = await api.settings.set(path, value)
      this.localState = next
      if (this.isOpen) this.syncFromState()
    } catch (err) {
      showToast('Could not save setting.', 'error', { detail: String(err) })
    }
  }

  private resetSetting(path: Path): void {
    const key = pathKey(path)
    const existing = this.pendingWrites.get(key)
    if (existing) {
      window.clearTimeout(existing.timer)
      this.pendingWrites.delete(key)
    }
    void api.settings.reset(path).then(
      (next) => {
        this.localState = next
        if (this.isOpen) this.syncFromState()
      },
      (err) => showToast('Could not reset setting.', 'error', { detail: String(err) })
    )
  }

  private flushPendingWrites(): void {
    for (const [key, entry] of this.pendingWrites) {
      window.clearTimeout(entry.timer)
      this.pendingWrites.delete(key)
      void this.commitSetting(entry.path, entry.value)
    }
  }

  private updatePreview(): void {
    const st = this.effectiveStateWithDrafts()
    const show =
      !this.searchQuery &&
      !this.modifiedOnly &&
      (PREVIEW_PAGES.has(this.mountedPage) || this.mountedPage.startsWith('profile:'))
    this.preview.setVisible(show)
    this.dialog.classList.toggle('has-preview', show)
    if (!show) return

    let profile: Profile | null = null
    if (this.mountedPage.startsWith('profile:')) {
      const pid = this.mountedPage.slice(8)
      profile = st.profiles.find((p) => p.id === pid) ?? null
    } else if (this.mountedPage === 'appearance' || this.mountedPage === 'window') {
      const activeId = this.getActiveProfileId()
      profile = st.profiles.find((p) => p.id === activeId) ?? st.profiles[0] ?? null
    }

    this.preview.update({
      state: st,
      profile,
      previewScheme: this.mountedPage === 'schemes' ? this.previewSchemeOverride : null,
      previewPalette: this.mountedPage === 'schemes' ? this.previewPaletteOverride : null
    })
  }

  // ---- Page Mounting ----

  private mountPage(pageId: string, force: boolean): void {
    if (!force && this.mountedPage === pageId) {
      this.syncNavActive()
      this.updatePreview()
      return
    }
    this.mountedPage = pageId
    this.bindings = []
    this.pageSyncHooks = []
    this.keyFilterInput = null
    this.keyRowHandles.clear()
    this.keyScopeGroups.clear()
    this.pageHost.replaceChildren()
    this.syncNavActive()

    this.preview.resetUserPin()
    if (pageId === 'editor') this.preview.suggestMode('markdown')
    else if (pageId === 'defaults' || pageId.startsWith('profile:') || pageId === 'schemes' || pageId === 'window') {
      this.preview.suggestMode('terminal')
    }

    if (pageId === 'appearance') this.buildAppearancePage()
    else if (pageId === 'window') this.buildWindowPage()
    else if (pageId === 'editor') this.buildEditorPage()
    else if (pageId === 'files') this.buildFilesPage()
    else if (pageId === 'defaults') this.buildDefaultsPage()
    else if (pageId.startsWith('profile:')) this.buildProfilePage(pageId.slice(8))
    else if (pageId === 'schemes') this.mountPaletteStudio()
    else if (pageId === 'packs') this.mountPacksPage()
    else if (pageId === 'integrations') this.mountIntegrationsPage()
    else if (pageId === 'keys') this.buildKeyboardPage()
    else if (pageId === 'general') this.buildGeneralPage()
    else this.buildAppearancePage()

    this.syncFromState()
  }

  // ---- Specialized Subpages ----

  private mountPaletteStudio(): void {
    if (!this.paletteStudio) {
      this.paletteStudio = new PaletteStudio({
        getState: () => this.effectiveStateWithDrafts(),
        getActiveProfileId: () => this.getActiveProfileId(),
        setSetting: (path, value, ms) => this.setSetting(path, value, ms),
        resetSetting: (path) => this.resetSetting(path),
        onPreviewScheme: (scheme, paletteOverride) => {
          this.previewSchemeOverride = scheme
          this.previewPaletteOverride = paletteOverride ?? null
          this.updatePreview()
        },
        onImportWindowsTerminal: () => this.importFromWindowsTerminal()
      })
    }
    this.pageHost.append(this.paletteStudio.el)
    this.paletteStudio.sync(this.effectiveStateWithDrafts())
  }

  private mountPacksPage(): void {
    if (!this.packsPage) {
      this.packsPage = new PacksPage({
        getState: () => this.effectiveStateWithDrafts(),
        setSetting: (path, value, ms) => this.setSetting(path, value, ms),
        onNavigate: (pageId, settingPath) => this.navigateTo(pageId, settingPath),
        onOpenNewWindow: (profileId) => this.onOpenNewWindow(profileId),
        onPacksLoaded: (packs) => this.syncPacksNavBadge(packs),
        onPacksChanged: () => {
          this.cachedFonts = null
          this.fontsLoading = null
          window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
          void api.settings.get().then((s) => {
            this.localState = s
            if (this.isOpen) this.syncFromState()
          })
          void api.packs
            .list()
            .then((packs) => this.syncPacksNavBadge(packs))
            .catch(() => {})
        }
      })
    }
    this.pageHost.append(this.packsPage.el)
    this.packsPage.sync(this.effectiveStateWithDrafts())
    void this.packsPage.ensureLoaded()
  }

  private mountIntegrationsPage(): void {
    if (!this.integrationsPage) {
      this.integrationsPage = new IntegrationsPage({
        getState: () => this.effectiveStateWithDrafts(),
        setSetting: (path, value, ms) => this.setSetting(path, value, ms),
        resetSetting: (path) => this.resetSetting(path),
        onNavigate: (pageId, settingPath) => this.navigateTo(pageId, settingPath)
      })
    }
    this.pageHost.append(this.integrationsPage.el)
    this.integrationsPage.sync(this.effectiveStateWithDrafts())
    void this.integrationsPage.ensureLoaded()
  }

  private async importFromWindowsTerminal(): Promise<void> {
    try {
      const res = await api.settings.importWindowsTerminal()
      if (!res || !res.schemes.length) {
        showToast('No Windows Terminal schemes were found on this machine.', 'info', {
          detail: 'You can still import a JSON, .itermcolors, or Ghostty theme from Color Schemes.',
          action: { label: 'Open Color Schemes', run: () => this.navigate('schemes') }
        })
        return
      }
      const cur = { ...(this.state().effective.schemes ?? {}) }
      const builtInIds = new Set(allSchemes({}).filter((s) => s.builtIn).map((s) => s.id))
      const usedIds = new Set([...builtInIds, ...Object.keys(cur)])
      let added = 0
      for (const s of res.schemes) {
        const baseId = s.id || slugifySchemeId(s.name)
        let id = builtInIds.has(baseId) ? `${baseId}-wt` : baseId
        let n = 2
        while (builtInIds.has(id) || (usedIds.has(id) && !cur[id])) {
          id = `${baseId}-wt-${n++}`
        }
        usedIds.add(id)
        cur[id] = { ...s, id, builtIn: false }
        added++
      }
      await this.commitSetting(['schemes'], cur)
      showToast(`Imported ${added} color scheme${added === 1 ? '' : 's'} from Windows Terminal.`, 'success', {
        detail: res.sourcePath,
        action: { label: 'View Schemes', run: () => this.navigate('schemes') }
      })
    } catch (err) {
      showToast('Could not import from Windows Terminal.', 'error', { detail: String(err) })
    }
  }

  // ---- Form Primitives (Zero-Teardown + Inheritance Indicators) ----

  private pageHeader(title: string, subtitle?: string): HTMLElement {
    const head = h('div', 'st-page-head')
    const left = h('div', 'st-page-head-text')
    left.append(h('h2', 'st-page-title', title))
    if (subtitle) left.append(h('p', 'st-page-sub', subtitle))
    head.append(left)
    this.pageHost.append(head)
    return head
  }

  private card(title: string, desc?: string): HTMLElement {
    const sec = h('section', 'st-card')
    const head = h('div', 'st-card-head')
    head.append(h('div', 'st-card-title', title))
    if (desc) head.append(h('div', 'st-card-desc', desc))
    sec.append(head)
    this.pageHost.append(sec)
    return sec
  }

  private valueAt(st: SettingsState, path: Path): unknown {
    if (path[0] === 'profiles' && path.length >= 3) {
      const p = st.profiles.find((x) => x.id === path[1])
      return p ? getPath(p, path.slice(2)) : undefined
    }
    return getPath(st.effective, path)
  }

  private inheritedDefaultAt(st: SettingsState, path: Path): { source: string; value: unknown } {
    if (path[0] === 'profiles' && path.length >= 3) {
      const rest = path.slice(2)
      const defVal = getPath(st.effective.profileDefaults, rest)
      if (defVal !== undefined) return { source: 'Profile Defaults', value: defVal }
      return { source: 'profile default', value: undefined }
    }
    return { source: 'default', value: getPath(DEFAULT_SETTINGS, path) }
  }

  private isOverridden(st: SettingsState, path: Path): boolean {
    return getPath(st.user, path) !== undefined
  }

  private createFieldShell(
    parent: HTMLElement,
    path: Path,
    label: string,
    opts?: { hint?: string; showInheritedPill?: boolean; formatDefault?: (v: unknown) => string }
  ): { row: HTMLElement; ctrlSlot: HTMLElement; syncIndicator: (st: SettingsState) => void } {
    const row = h('div', 'st-row')
    row.dataset.settingPath = path.join('.')
    const text = h('div', 'st-row-text')
    const titleLine = h('div', 'st-row-title-line')
    const lbl = h('label', 'st-row-title', label)
    const inputId = `st-f-${path.join('-').replace(/[^a-zA-Z0-9_-]/g, '_')}`
    lbl.htmlFor = inputId

    const modDot = h('span', 'st-mod-dot')
    modDot.title = 'Modified from default'
    modDot.hidden = true

    const inheritedPill = h('span', 'st-inherited-pill', 'Inherited')
    inheritedPill.hidden = true

    titleLine.append(lbl, modDot, inheritedPill)
    text.append(titleLine)
    if (opts?.hint) text.append(h('div', 'st-row-hint', opts.hint))

    const right = h('div', 'st-row-right')
    const ctrlSlot = h('div', 'st-row-ctrl')
    ctrlSlot.dataset.inputId = inputId

    const resetBtn = h('button', 'st-reset-btn')
    resetBtn.type = 'button'
    resetBtn.setAttribute('aria-label', `Reset ${label}`)
    resetBtn.append(svgIcon('undo', 'st-ic-xs'))
    resetBtn.addEventListener('click', () => this.resetSetting(path))

    right.append(ctrlSlot, resetBtn)
    row.append(text, right)
    parent.append(row)

    const syncIndicator = (st: SettingsState) => {
      const ov = this.isOverridden(st, path)
      modDot.hidden = !ov
      resetBtn.classList.toggle('visible', ov)
      resetBtn.disabled = !ov
      if (opts?.showInheritedPill) {
        inheritedPill.hidden = ov
      }
      const { source, value } = this.inheritedDefaultAt(st, path)
      const formatted = opts?.formatDefault ? opts.formatDefault(value) : formatValueShort(value)
      resetBtn.title = formatted ? `Reset to ${source} (${formatted})` : `Reset to ${source}`
    }

    return { row, ctrlSlot, syncIndicator }
  }

  private addToggle(
    parent: HTMLElement,
    path: Path,
    label: string,
    opts?: { hint?: string; showInheritedPill?: boolean }
  ): void {
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, {
      ...opts,
      formatDefault: (v) => (v ? 'On' : 'Off')
    })
    const input = h('input', 'st-switch')
    input.type = 'checkbox'
    input.id = ctrlSlot.dataset.inputId!
    input.addEventListener('change', () => this.setSetting(path, input.checked, 0))
    ctrlSlot.append(input)

    this.bindings.push({
      path,
      sync: (st) => {
        if (document.activeElement !== input) input.checked = !!this.valueAt(st, path)
        syncIndicator(st)
      }
    })
  }

  private addSegmented<T extends string | number>(
    parent: HTMLElement,
    path: Path,
    label: string,
    options: [T, string][],
    opts?: { hint?: string; showInheritedPill?: boolean }
  ): void {
    const labelMap = new Map<string, string>(options.map(([v, l]) => [String(v), l]))
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, {
      ...opts,
      formatDefault: (v) => labelMap.get(String(v)) ?? String(v ?? '')
    })
    const seg = h('div', 'st-seg')
    seg.setAttribute('role', 'radiogroup')
    seg.setAttribute('aria-label', label)

    const btns = new Map<T, HTMLButtonElement>()
    for (const [val, text] of options) {
      const b = h('button', 'st-seg-btn', text)
      b.type = 'button'
      b.setAttribute('role', 'radio')
      b.addEventListener('click', () => {
        for (const [k, btn] of btns) {
          btn.classList.toggle('active', k === val)
          btn.setAttribute('aria-checked', String(k === val))
        }
        this.setSetting(path, val, 0)
      })
      btns.set(val, b)
      seg.append(b)
    }
    ctrlSlot.append(seg)

    this.bindings.push({
      path,
      sync: (st) => {
        const cur = this.valueAt(st, path)
        for (const [k, btn] of btns) {
          const active = String(k) === String(cur)
          btn.classList.toggle('active', active)
          btn.setAttribute('aria-checked', String(active))
        }
        syncIndicator(st)
      }
    })
  }

  private addSlider(
    parent: HTMLElement,
    path: Path,
    label: string,
    spec: {
      min: number
      max: number
      step: number
      format: (v: number) => string
      hint?: string
      showInheritedPill?: boolean
    }
  ): void {
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, {
      hint: spec.hint,
      showInheritedPill: spec.showInheritedPill,
      formatDefault: (v) => (typeof v === 'number' ? spec.format(v) : '')
    })
    const wrap = h('div', 'st-slider-wrap')
    const slider = h('input', 'st-slider')
    slider.type = 'range'
    slider.id = ctrlSlot.dataset.inputId!
    slider.min = String(spec.min)
    slider.max = String(spec.max)
    slider.step = String(spec.step)

    const readout = h('span', 'st-slider-val')

    const applyVisual = (n: number) => {
      const pct = spec.max > spec.min ? ((n - spec.min) / (spec.max - spec.min)) * 100 : 0
      slider.style.setProperty('--pct', `${Math.max(0, Math.min(100, pct))}%`)
      readout.textContent = spec.format(n)
    }

    slider.addEventListener('input', () => {
      const n = Number(slider.value)
      applyVisual(n)
      this.setSetting(path, n, 120)
    })
    slider.addEventListener('change', () => {
      const n = Number(slider.value)
      applyVisual(n)
      this.setSetting(path, n, 0)
    })

    wrap.append(slider, readout)
    ctrlSlot.append(wrap)

    this.bindings.push({
      path,
      sync: (st) => {
        const raw = Number(this.valueAt(st, path))
        const n = Number.isFinite(raw) ? raw : spec.min
        if (document.activeElement !== slider) {
          slider.value = String(n)
          applyVisual(n)
        }
        syncIndicator(st)
      }
    })
  }

  private addSelect(
    parent: HTMLElement,
    path: Path,
    label: string,
    choices: [string, string][] | ((st: SettingsState) => [string, string][]),
    opts?: { hint?: string; parse?: (s: string) => unknown; showInheritedPill?: boolean }
  ): void {
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, opts)
    const sel = h('select', 'st-select')
    sel.id = ctrlSlot.dataset.inputId!
    sel.addEventListener('change', () => {
      const out = opts?.parse ? opts.parse(sel.value) : sel.value
      this.setSetting(path, out, 0)
    })
    ctrlSlot.append(sel)

    this.bindings.push({
      path,
      sync: (st) => {
        const list = typeof choices === 'function' ? choices(st) : choices
        const sig = list.map(([v, l]) => `${v}:${l}`).join('|')
        if (sel.dataset.sig !== sig) {
          sel.dataset.sig = sig
          sel.replaceChildren()
          for (const [v, l] of list) {
            const o = h('option', '', l)
            o.value = v
            sel.append(o)
          }
        }
        if (document.activeElement !== sel) {
          sel.value = String(this.valueAt(st, path) ?? '')
        }
        syncIndicator(st)
      }
    })
  }

  private addText(
    parent: HTMLElement,
    path: Path,
    label: string,
    opts?: {
      hint?: string
      placeholder?: string
      showInheritedPill?: boolean
      format?: (v: unknown) => string
      parse?: (s: string) => unknown
      browseFolder?: boolean
    }
  ): void {
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, opts)
    const wrap = h('div', 'st-input-group')
    const input = h('input', 'st-input')
    input.type = 'text'
    input.id = ctrlSlot.dataset.inputId!
    input.spellcheck = false
    if (opts?.placeholder) input.placeholder = opts.placeholder

    const commit = () => {
      const out = opts?.parse ? opts.parse(input.value) : input.value
      const cur = this.valueAt(this.state(), path)
      if (JSON.stringify(out) !== JSON.stringify(cur)) {
        this.setSetting(path, out, 0)
      }
    }
    input.addEventListener('change', commit)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commit()
    })
    wrap.append(input)

    if (opts?.browseFolder) {
      const browse = h('button', 'st-btn st-btn-sm', 'Browse…')
      browse.type = 'button'
      browse.addEventListener('click', async () => {
        const dir = await pickFolder()
        if (!dir) return
        input.value = dir
        this.setSetting(path, dir, 0)
      })
      wrap.append(browse)
    }

    ctrlSlot.append(wrap)

    this.bindings.push({
      path,
      sync: (st) => {
        if (document.activeElement !== input) {
          const val = this.valueAt(st, path)
          input.value = opts?.format ? opts.format(val) : String(val ?? '')
        }
        syncIndicator(st)
      }
    })
  }

  private addNumber(
    parent: HTMLElement,
    path: Path,
    label: string,
    opts: { min: number; max: number; step: number; suffix?: string; hint?: string; showInheritedPill?: boolean }
  ): void {
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, {
      hint: opts.hint,
      showInheritedPill: opts.showInheritedPill,
      formatDefault: (v) => (v != null ? `${v}${opts.suffix ? ' ' + opts.suffix : ''}` : '')
    })
    const wrap = h('div', 'st-num-wrap')
    const input = h('input', 'st-input st-input-num')
    input.type = 'number'
    input.id = ctrlSlot.dataset.inputId!
    input.min = String(opts.min)
    input.max = String(opts.max)
    input.step = String(opts.step)

    const commit = () => {
      const raw = input.value.trim()
      const n = Number(raw)
      if (!raw || !Number.isFinite(n)) {
        input.value = String(this.valueAt(this.state(), path) ?? opts.min)
        return
      }
      const clamped = Math.max(opts.min, Math.min(opts.max, n))
      input.value = String(clamped)
      this.setSetting(path, clamped, 0)
    }
    input.addEventListener('change', commit)
    wrap.append(input)
    if (opts.suffix) wrap.append(h('span', 'st-num-unit', opts.suffix))
    ctrlSlot.append(wrap)

    this.bindings.push({
      path,
      sync: (st) => {
        if (document.activeElement !== input) {
          input.value = String(this.valueAt(st, path) ?? opts.min)
        }
        syncIndicator(st)
      }
    })
  }

  private addColorSwatches(
    parent: HTMLElement,
    path: Path,
    label: string,
    opts?: { hint?: string; allowEmpty?: boolean; showInheritedPill?: boolean }
  ): void {
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, opts)
    const wrap = h('div', 'st-swatch-picker')
    const swatchBtns = new Map<string, HTMLButtonElement>()

    for (const hex of ACCENT_PRESETS) {
      const b = h('button', 'st-accent-dot')
      b.type = 'button'
      b.style.background = hex
      b.title = hex
      b.setAttribute('aria-label', `Color ${hex}`)
      b.addEventListener('click', () => this.setSetting(path, hex, 0))
      swatchBtns.set(hex.toLowerCase(), b)
      wrap.append(b)
    }

    const customLbl = h('label', 'st-accent-custom')
    customLbl.title = 'Custom color'
    const native = h('input', 'st-color-native')
    native.type = 'color'
    native.setAttribute('aria-label', `${label} custom color`)
    customLbl.append(native)

    const hexInput = h('input', 'st-input st-input-hex')
    hexInput.type = 'text'
    hexInput.placeholder = opts?.allowEmpty ? 'Scheme default' : '#2bb68b'
    hexInput.spellcheck = false
    hexInput.setAttribute('aria-label', `${label} hex`)

    native.addEventListener('input', () => {
      hexInput.value = native.value
      customLbl.style.background = native.value
      this.setSetting(path, native.value, 120)
    })
    native.addEventListener('change', () => {
      this.setSetting(path, native.value, 0)
    })
    hexInput.addEventListener('change', () => {
      const v = hexInput.value.trim()
      if (!v && opts?.allowEmpty) {
        this.setSetting(path, '', 0)
        return
      }
      if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) {
        this.setSetting(path, v, 0)
      } else {
        hexInput.value = String(this.valueAt(this.state(), path) ?? '')
        showToast('Enter a valid hex color like #2bb68b.', 'warn')
      }
    })

    wrap.append(customLbl, hexInput)
    ctrlSlot.append(wrap)

    this.bindings.push({
      path,
      sync: (st) => {
        const val = String(this.valueAt(st, path) ?? '')
        const low = val.toLowerCase()
        for (const [k, b] of swatchBtns) b.classList.toggle('active', k === low)
        const expanded = expandHexColor(val)
        if (expanded) {
          native.value = expanded
          customLbl.style.background = expanded
        } else {
          customLbl.style.background = ''
        }
        if (document.activeElement !== hexInput) hexInput.value = val
        syncIndicator(st)
      }
    })
  }

  // ---- System Font Picker (Lazy fontdb + Actual Font Face Rendering + Pack Badge) ----

  private loadSystemFonts(): Promise<SystemFont[]> {
    if (this.cachedFonts) return Promise.resolve(this.cachedFonts)
    if (!this.fontsLoading) {
      this.fontsLoading = api.fonts
        .list()
        .then((list) => {
          this.cachedFonts = list
          return list
        })
        .catch(() => {
          this.fontsLoading = null
          return []
        })
    }
    return this.fontsLoading
  }

  private addFontPicker(
    parent: HTMLElement,
    path: Path,
    label: string,
    opts?: {
      monospaceDefault?: boolean
      placeholder?: string
      hint?: string
      showInheritedPill?: boolean
      disabledWhen?: (st: SettingsState) => boolean
    }
  ): void {
    const { row, ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, opts)
    const trigger = h('button', 'st-font-trigger')
    trigger.type = 'button'
    trigger.id = ctrlSlot.dataset.inputId!
    const triggerLabel = h('span', 'st-font-trigger-label')
    trigger.append(triggerLabel, svgIcon('chevronDown', 'st-ic-xs'))

    trigger.addEventListener('click', () => {
      if (trigger.disabled) return
      this.openFontPopover(trigger, path, opts?.monospaceDefault ?? true, opts?.placeholder)
    })

    ctrlSlot.append(trigger)

    this.bindings.push({
      path,
      sync: (st) => {
        const cur = String(this.valueAt(st, path) ?? '')
        const disabled = opts?.disabledWhen ? opts.disabledWhen(st) : false
        trigger.disabled = disabled
        row.classList.toggle('disabled', disabled)
        triggerLabel.textContent = cur || opts?.placeholder || 'System default'
        triggerLabel.style.fontFamily = cur
          ? formatFontStackCss(cur, [opts?.monospaceDefault === false ? 'var(--font-ui)' : 'var(--font-mono)'])
          : ''
        syncIndicator(st)
      }
    })
  }

  private openFontPopover(anchor: HTMLElement, path: Path, monoDefault: boolean, placeholder?: string): void {
    const wasSame = this.activePopoverAnchor === anchor && this.activePopoverClose != null
    this.activePopoverClose?.()
    if (wasSame) return

    const pop = h('div', 'st-popover st-font-pop')
    pop.setAttribute('role', 'listbox')

    const head = h('div', 'st-font-pop-head')
    const search = h('input', 'st-input st-font-search')
    search.type = 'text'
    search.placeholder = 'Search system fonts or type a name…'
    search.spellcheck = false

    let monoOnly = monoDefault
    const monoBtn = h('button', `st-pill${monoOnly ? ' active' : ''}`, 'Monospace')
    monoBtn.type = 'button'
    monoBtn.setAttribute('aria-pressed', String(monoOnly))

    head.append(search, monoBtn)

    const listEl = h('div', 'st-font-list')
    listEl.append(h('div', 'st-font-empty', 'Loading installed fonts…'))

    pop.append(head, listEl)
    this.dialog.append(pop)

    // Position cleanly relative to dialog
    const dialogRect = this.dialog.getBoundingClientRect()
    const anchorRect = anchor.getBoundingClientRect()
    const popWidth = Math.max(280, anchorRect.width)
    const left = Math.max(12, Math.min(dialogRect.width - popWidth - 12, anchorRect.left - dialogRect.left))
    const spaceBelow = dialogRect.bottom - anchorRect.bottom
    const top =
      spaceBelow >= 280
        ? anchorRect.bottom - dialogRect.top + 4
        : Math.max(12, anchorRect.top - dialogRect.top - 296)
    pop.style.left = `${left}px`
    pop.style.top = `${top}px`
    pop.style.width = `${popWidth}px`

    const close = () => {
      pop.remove()
      document.removeEventListener('mousedown', onOutside, true)
      if (this.activePopoverClose === close) {
        this.activePopoverClose = null
        this.activePopoverAnchor = null
      }
    }
    const onOutside = (e: MouseEvent) => {
      if (!pop.contains(e.target as Node) && !anchor.contains(e.target as Node)) close()
    }
    document.addEventListener('mousedown', onOutside, true)
    this.activePopoverClose = close
    this.activePopoverAnchor = anchor

    const currentVal = String(this.valueAt(this.state(), path) ?? '')
    let allFonts: SystemFont[] = []

    const renderList = () => {
      const q = search.value.trim().toLowerCase()
      const filtered = allFonts.filter((f) => {
        if (monoOnly && !f.monospaced) return false
        if (q && !f.family.toLowerCase().includes(q)) return false
        return true
      })

      listEl.replaceChildren()
      if (placeholder && !q) {
        const clearItem = h('button', `st-font-item${!currentVal ? ' active' : ''}`)
        clearItem.type = 'button'
        clearItem.append(h('span', 'st-font-name', placeholder))
        clearItem.addEventListener('click', () => {
          this.setSetting(path, '', 0)
          close()
        })
        listEl.append(clearItem)
      }

      if (q && !filtered.some((f) => f.family.toLowerCase() === q)) {
        const customBtn = h('button', 'st-font-item custom')
        customBtn.type = 'button'
        customBtn.append(h('span', 'st-font-name', `Use "${search.value.trim()}"`), h('span', 'st-tag', 'Custom'))
        customBtn.addEventListener('click', () => {
          this.setSetting(path, search.value.trim(), 0)
          close()
        })
        listEl.append(customBtn)
      }

      if (!filtered.length && !q) {
        listEl.append(h('div', 'st-font-empty', 'No matching fonts found.'))
        return
      }

      for (const f of filtered.slice(0, 120)) {
        const item = h('button', `st-font-item${f.family.toLowerCase() === currentVal.toLowerCase() ? ' active' : ''}`)
        item.type = 'button'
        const name = h('span', 'st-font-name', f.family)
        name.style.fontFamily = `"${f.family.replace(/"/g, '\\"')}", ${f.monospaced ? 'monospace' : 'sans-serif'}`
        item.append(name)

        const badges = h('span', 'st-font-badges')
        if (f.fromPack) badges.append(h('span', 'st-tag st-tag-accent', 'Pack'))
        if (f.weights?.length > 1) badges.append(h('span', 'st-font-weights', `${f.weights.length} wt`))
        item.append(badges)

        item.addEventListener('click', () => {
          this.setSetting(path, f.family, 0)
          close()
        })
        listEl.append(item)
      }
    }

    monoBtn.addEventListener('click', () => {
      monoOnly = !monoOnly
      monoBtn.classList.toggle('active', monoOnly)
      monoBtn.setAttribute('aria-pressed', String(monoOnly))
      renderList()
    })
    search.addEventListener('input', renderList)
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && search.value.trim()) {
        e.preventDefault()
        this.setSetting(path, search.value.trim(), 0)
        close()
      }
    })

    search.focus()
    void this.loadSystemFonts().then((fonts) => {
      allFonts = fonts
      if (document.body.contains(pop)) renderList()
    })
  }

  // ---- Fallback Font Chain Editor ----

  private addFallbackFonts(parent: HTMLElement, path: Path, showInheritedPill = false): void {
    const { row, ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, 'Fallback Font Chain', {
      hint: 'Searched in order for Nerd icons, CJK glyphs, and missing symbols.',
      showInheritedPill
    })
    row.classList.add('st-row-stack')

    const wrap = h('div', 'st-fallback-wrap')
    const listEl = h('div', 'st-fallback-list')
    const addRow = h('div', 'st-fallback-add')
    const addIn = h('input', 'st-input')
    addIn.type = 'text'
    addIn.placeholder = 'Add fallback font family…'
    addIn.spellcheck = false
    const addBtn = h('button', 'st-btn st-btn-sm', 'Add')
    addBtn.type = 'button'

    const commitAdd = () => {
      const val = addIn.value.trim()
      if (!val) return
      const cur = ((this.valueAt(this.state(), path) as string[]) ?? []).slice()
      if (!cur.includes(val)) {
        cur.push(val)
        this.setSetting(path, cur, 0)
      }
      addIn.value = ''
    }
    addBtn.addEventListener('click', commitAdd)
    addIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commitAdd()
    })
    addRow.append(addIn, addBtn)

    const quickRow = h('div', 'st-fallback-quick')
    const quickChips = new Map<string, HTMLButtonElement>()
    for (const preset of ['Symbols Nerd Font Mono', 'Maple Mono NF CN', 'Cascadia Mono', 'JetBrains Mono']) {
      const chip = h('button', 'st-chip-btn', `+ ${preset}`)
      chip.type = 'button'
      chip.addEventListener('click', () => {
        const cur = ((this.valueAt(this.state(), path) as string[]) ?? []).slice()
        if (!cur.includes(preset)) {
          cur.push(preset)
          this.setSetting(path, cur, 0)
        }
      })
      quickChips.set(preset.toLowerCase(), chip)
      quickRow.append(chip)
    }

    wrap.append(listEl, addRow, quickRow)
    ctrlSlot.append(wrap)

    let lastSig = ''
    this.bindings.push({
      path,
      sync: (st) => {
        const list = ((this.valueAt(st, path) as string[]) ?? []).filter(Boolean)
        const lowerSet = new Set(list.map((x) => x.toLowerCase()))
        for (const [k, btn] of quickChips) {
          const present = lowerSet.has(k)
          btn.disabled = present
          btn.classList.toggle('added', present)
        }
        const sig = list.join('|')
        if (sig !== lastSig) {
          lastSig = sig
          listEl.replaceChildren()
          list.forEach((fam, idx) => {
            const item = h('div', 'st-fallback-item')
            const name = h('span', 'st-fallback-name', fam)
            name.style.fontFamily = `"${fam.replace(/"/g, '\\"')}", monospace`

            const moveUp = h('button', 'st-icon-mini')
            moveUp.type = 'button'
            moveUp.title = 'Move earlier'
            moveUp.disabled = idx === 0
            moveUp.append(svgIcon('arrowUp', 'st-ic-xs'))
            moveUp.addEventListener('click', () => {
              const next = [...list]
              ;[next[idx - 1], next[idx]] = [next[idx], next[idx - 1]]
              this.setSetting(path, next, 0)
            })

            const rm = h('button', 'st-icon-mini')
            rm.type = 'button'
            rm.title = `Remove ${fam}`
            rm.append(svgIcon('close', 'st-ic-xs'))
            rm.addEventListener('click', () => {
              const next = list.filter((_, i) => i !== idx)
              this.setSetting(path, next, 0)
            })

            item.append(h('span', 'st-fallback-idx', String(idx + 1)), name, moveUp, rm)
            listEl.append(item)
          })
        }
        syncIndicator(st)
      }
    })
  }

  // ---- Background Studio (Image Picker, Opacity, Blur, Stretch, 9-Point Grid) ----

  private addBackgroundStudio(parent: HTMLElement, basePath: Path, showInheritedPill: boolean): void {
    const imgPath = [...basePath, 'image']
    const { ctrlSlot: imgSlot, syncIndicator: syncImgInd } = this.createFieldShell(parent, imgPath, 'Background Image', {
      hint: 'PNG, JPEG, WebP, GIF, or SVG rendered behind terminal text.',
      showInheritedPill
    })

    const imgWrap = h('div', 'st-bg-picker')
    const thumb = h('img', 'st-bg-thumb')
    thumb.alt = ''
    thumb.hidden = true

    const imgInput = h('input', 'st-input')
    imgInput.type = 'text'
    imgInput.placeholder = 'None'
    imgInput.spellcheck = false
    imgInput.addEventListener('change', () => this.setSetting(imgPath, imgInput.value.trim(), 0))

    const browseBtn = h('button', 'st-btn st-btn-sm', 'Browse…')
    browseBtn.type = 'button'
    browseBtn.addEventListener('click', async () => {
      const picked = await api.workspace.pickFile([
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg'] }
      ])
      if (!picked) return
      imgInput.value = picked
      this.setSetting(imgPath, picked, 0)
    })

    const clearBtn = h('button', 'st-btn st-btn-sm', 'Clear')
    clearBtn.type = 'button'
    clearBtn.addEventListener('click', () => {
      imgInput.value = ''
      this.setSetting(imgPath, '', 0)
    })

    imgWrap.append(thumb, imgInput, browseBtn, clearBtn)
    imgSlot.append(imgWrap)

    this.bindings.push({
      path: imgPath,
      sync: (st) => {
        const val = String(this.valueAt(st, imgPath) ?? '')
        if (document.activeElement !== imgInput) imgInput.value = val
        clearBtn.hidden = !val
        if (val) {
          const url = val.startsWith('data:') || /^https?:/i.test(val) ? val : api.fileUrl(val)
          if (thumb.dataset.src !== url) {
            thumb.dataset.src = url
            thumb.src = url
          }
          thumb.hidden = false
        } else {
          thumb.hidden = true
        }
        syncImgInd(st)
      }
    })

    this.addSlider(parent, [...basePath, 'opacity'], 'Image Opacity', {
      min: 0,
      max: 1,
      step: 0.02,
      format: (v) => `${Math.round(v * 100)}%`,
      showInheritedPill
    })

    this.addSlider(parent, [...basePath, 'blur'], 'Image Blur', {
      min: 0,
      max: 32,
      step: 1,
      format: (v) => `${Math.round(v)} px`,
      showInheritedPill
    })

    this.addSegmented<BackgroundStretch>(
      parent,
      [...basePath, 'stretch'],
      'Image Stretch',
      [
        ['cover', 'Cover'],
        ['contain', 'Contain'],
        ['fill', 'Fill'],
        ['none', 'None']
      ],
      { showInheritedPill }
    )

    // Interactive 9-point alignment grid
    const alignPath = [...basePath, 'align']
    const { ctrlSlot: alignSlot, syncIndicator: syncAlignInd } = this.createFieldShell(parent, alignPath, 'Image Alignment', {
      showInheritedPill
    })
    const grid = h('div', 'st-align-grid')
    grid.setAttribute('role', 'radiogroup')
    grid.setAttribute('aria-label', 'Background alignment')
    const alignBtns = new Map<BackgroundAlign, HTMLButtonElement>()
    for (const [val, label] of ALIGN_POINTS) {
      const cell = h('button', 'st-align-cell')
      cell.type = 'button'
      cell.title = label
      cell.setAttribute('aria-label', label)
      cell.setAttribute('role', 'radio')
      cell.append(h('span', 'st-align-dot'))
      cell.addEventListener('click', () => {
        for (const [k, b] of alignBtns) {
          b.classList.toggle('active', k === val)
          b.setAttribute('aria-checked', String(k === val))
        }
        this.setSetting(alignPath, val, 0)
      })
      alignBtns.set(val, cell)
      grid.append(cell)
    }
    alignSlot.append(grid)

    this.bindings.push({
      path: alignPath,
      sync: (st) => {
        const cur = String(this.valueAt(st, alignPath) ?? 'center')
        for (const [k, b] of alignBtns) {
          const active = k === cur
          b.classList.toggle('active', active)
          b.setAttribute('aria-checked', String(active))
        }
        syncAlignInd(st)
      }
    })
  }

  // ---- Key-Value Editor (Profile Env, Shell Env, Shell Aliases) ----

  private addKeyValueEditor(
    parent: HTMLElement,
    path: Path,
    opts: { keyPlaceholder: string; valPlaceholder: string; validateKey: (k: string) => boolean; keyError: string }
  ): void {
    parent.dataset.settingPath = path.join('.')
    const wrap = h('div', 'st-kv-wrap')
    const rowsEl = h('div', 'st-kv-rows')

    const addRow = h('div', 'st-kv-row st-kv-add')
    const keyIn = h('input', 'st-input st-kv-key')
    keyIn.type = 'text'
    keyIn.placeholder = opts.keyPlaceholder
    keyIn.spellcheck = false
    const valIn = h('input', 'st-input st-kv-val')
    valIn.type = 'text'
    valIn.placeholder = opts.valPlaceholder
    valIn.spellcheck = false
    const addBtn = h('button', 'st-btn st-btn-sm', 'Add')
    addBtn.type = 'button'

    const commitNew = () => {
      const k = keyIn.value.trim()
      if (!opts.validateKey(k)) {
        showToast(opts.keyError, 'warn')
        keyIn.focus()
        return
      }
      const current = { ...((this.valueAt(this.state(), path) as Record<string, string> | undefined) ?? {}) }
      current[k] = valIn.value
      keyIn.value = ''
      valIn.value = ''
      this.setSetting(path, current, 0)
    }
    addBtn.addEventListener('click', commitNew)
    valIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commitNew()
    })
    addRow.append(keyIn, valIn, addBtn)

    wrap.append(rowsEl, addRow)
    parent.append(wrap)

    let lastSig = ''
    this.bindings.push({
      path,
      sync: (st) => {
        const obj = (this.valueAt(st, path) as Record<string, string> | undefined) ?? {}
        const entries = Object.entries(obj).sort(([a], [b]) => a.localeCompare(b))
        const sig = entries.map(([k, v]) => `${k}=${v}`).join('\u0000')
        if (sig === lastSig) return
        lastSig = sig
        rowsEl.replaceChildren()
        if (!entries.length) {
          rowsEl.append(h('div', 'st-kv-empty', 'No entries defined.'))
          return
        }
        for (const [k, v] of entries) {
          const row = h('div', 'st-kv-row')
          const code = h('code', 'st-kv-name', k)
          const edit = h('input', 'st-input st-kv-val')
          edit.type = 'text'
          edit.value = v
          edit.spellcheck = false
          edit.addEventListener('change', () => {
            const next = { ...((this.valueAt(this.state(), path) as Record<string, string>) ?? {}), [k]: edit.value }
            this.setSetting(path, next, 0)
          })
          const rm = h('button', 'st-icon-mini')
          rm.type = 'button'
          rm.title = `Remove ${k}`
          rm.append(svgIcon('close', 'st-ic-xs'))
          rm.addEventListener('click', () => {
            const next = { ...((this.valueAt(this.state(), path) as Record<string, string>) ?? {}) }
            delete next[k]
            this.setSetting(path, next, 0)
          })
          row.append(code, edit, rm)
          rowsEl.append(row)
        }
      }
    })
  }

  // ---- Individual Pages ----

  private buildAppearancePage(): void {
    this.pageHeader('Appearance', 'Theme, interface typography, accent color, and default workspace behavior.')

    const themeCard = this.card('Theme & Accent')
    this.addSegmented(themeCard, ['general', 'theme'], 'Color Theme', [
      ['system', 'System'],
      ['light', 'Light'],
      ['dark', 'Dark']
    ])
    this.addColorSwatches(themeCard, ['general', 'accentColor'], 'Accent Color')

    const typoCard = this.card('Interface Typography')
    this.addSegmented(typoCard, ['general', 'uiFont'], 'Interface Font', [
      ['sans', 'Sans'],
      ['serif', 'Serif'],
      ['mono', 'Mono'],
      ['custom', 'Custom']
    ])
    this.addFontPicker(typoCard, ['general', 'uiFontFamily'], 'Custom Interface Font', {
      monospaceDefault: false,
      placeholder: 'System UI font',
      hint: 'Applied when Interface Font is set to Custom.',
      disabledWhen: (st) => st.effective.general.uiFont !== 'custom'
    })

    const wsCard = this.card('Workspace & Tabs')
    this.addSegmented(wsCard, ['general', 'defaultLayout'], 'Default Layout Mode', [
      ['workspace', 'Workspace'],
      ['terminal', 'Terminal'],
      ['reader', 'Reader'],
      ['companion', 'Companion']
    ])
    this.addToggle(wsCard, ['general', 'singleTabBarHide'], 'Hide tab bar with a single tab')

    const shellCard = this.card(api.platform === 'win32' ? 'Shell & Handoff Windowing' : 'Default Shell')
    this.addSelect(
      shellCard,
      ['general', 'defaultProfile'],
      'Default Shell Profile',
      (st) => {
        const visible = st.profiles.filter((p) => !p.hidden)
        return [
          ['', visible[0] ? `First available (${visible[0].name})` : 'First available'],
          ...visible.map((p): [string, string] => [p.id, p.name])
        ]
      },
      { hint: 'Each window runs one shell profile exclusively.' }
    )
    if (api.platform === 'win32') {
      this.addSegmented(
        shellCard,
        ['general', 'handoffWindowing'],
        'Console Handoff Behavior',
        [
          ['newWindow', 'New Window'],
          ['reuseSameShell', 'Reuse Same Shell']
        ],
        { hint: 'When an external app opens a console in byndery, open a fresh window or reuse one running the same shell.' }
      )
    }
  }

  private buildWindowPage(): void {
    this.pageHeader('Window & Chrome', 'Window backdrop material, translucency, tab density, and pinning.')

    const surfCard = this.card('Surface & Translucency')

    // Show ONLY materials that can actually work on this OS (per interface-copy.md)
    const platformMaterials: [WindowMaterial, string][] =
      api.platform === 'win32'
        ? [
            ['solid', 'Solid'],
            ['mica', 'Mica'],
            ['tabbed', 'Tabbed'],
            ['acrylic', 'Acrylic']
          ]
        : api.platform === 'darwin'
          ? [
              ['solid', 'Solid'],
              ['vibrancy', 'Vibrancy']
            ]
          : []

    if (platformMaterials.length > 0) {
      this.addSegmented(surfCard, ['window', 'material'], 'Window Material', platformMaterials)
    }

    this.addSlider(surfCard, ['window', 'opacity'], 'Window Opacity', {
      min: 0.4,
      max: 1.0,
      step: 0.02,
      format: (v) => `${Math.round(v * 100)}%`
    })
    this.addSlider(surfCard, ['window', 'unfocusedDim'], 'Unfocused Window Dimming', {
      min: 0,
      max: 0.5,
      step: 0.02,
      format: (v) => (v <= 0 ? 'Off' : `${Math.round(v * 100)}%`)
    })
    this.addToggle(surfCard, ['window', 'opaqueInAltScreen'], 'Solid background in full-screen terminal apps', {
      hint: 'Keeps Vim, htop, and full-screen agent TUIs crisp when translucency is enabled.'
    })

    const chromeCard = this.card('Chrome & Positioning')
    this.addSegmented(chromeCard, ['window', 'tabBarDensity'], 'Tab Bar Density', [
      ['compact', 'Compact'],
      ['comfortable', 'Comfortable']
    ])
    this.addToggle(chromeCard, ['window', 'alwaysOnTop'], 'Always on Top', {
      hint: 'Keeps this window floating above other apps — ideal in Companion mode.'
    })
  }

  private buildEditorPage(): void {
    this.pageHeader('Editor & Markdown', 'Code editor typography and WYSIWYG Markdown reading and writing modes.')

    const codeCard = this.card('Code Editor')
    this.addFontPicker(codeCard, ['editor', 'fontFamily'], 'Code Font', { monospaceDefault: true })
    this.addSlider(codeCard, ['editor', 'fontSize'], 'Code Font Size', {
      min: 10,
      max: 26,
      step: 1,
      format: (v) => `${Math.round(v)} px`
    })
    this.addSegmented(codeCard, ['editor', 'tabSize'], 'Tab Size', [
      [2, '2 spaces'],
      [4, '4 spaces'],
      [8, '8 spaces']
    ])
    this.addToggle(codeCard, ['editor', 'wordWrap'], 'Wrap Long Lines')
    this.addToggle(codeCard, ['editor', 'lineNumbers'], 'Show Line Numbers')
    this.addToggle(codeCard, ['editor', 'autoReloadFollow'], 'Follow External File Edits', {
      hint: 'Automatically scroll to changes when a coding agent edits an open file.'
    })

    const mdCard = this.card('Markdown Prose & Layout')
    this.addSegmented(mdCard, ['editor', 'defaultMarkdownView'], 'Default Markdown View', [
      ['visual', 'Visual'],
      ['split', 'Split'],
      ['source', 'Source']
    ])
    this.addSegmented(mdCard, ['editor', 'proseFont'], 'Prose Font Style', [
      ['serif', 'Serif'],
      ['sans', 'Sans'],
      ['mono', 'Mono']
    ])
    this.addFontPicker(mdCard, ['editor', 'proseFontFamily'], 'Custom Prose Font', {
      monospaceDefault: false,
      placeholder: 'Use Prose Font Style above'
    })
    this.addSlider(mdCard, ['editor', 'proseFontSize'], 'Prose Font Size', {
      min: 12,
      max: 24,
      step: 1,
      format: (v) => `${Math.round(v)} px`
    })
    this.addSlider(mdCard, ['editor', 'proseLineHeight'], 'Prose Line Height', {
      min: 1.2,
      max: 2.2,
      step: 0.04,
      format: (v) => v.toFixed(2)
    })
    this.addSegmented(mdCard, ['editor', 'proseMaxWidth'], 'Reading Measure', [
      [680, '680 px'],
      [820, '820 px'],
      [1040, '1040 px'],
      [0, 'Full']
    ])
    this.addText(mdCard, ['editor', 'markdownAssetDir'], 'Pasted Asset Folder', {
      placeholder: './${doc}.assets',
      hint: 'Relative folder where pasted images are saved. ${doc} expands to the document name.'
    })

    const modesCard = this.card('Markdown Reading & Focus')
    this.addToggle(modesCard, ['editor', 'markdownTypewriter'], 'Typewriter Scrolling', {
      hint: 'Keeps the active line centered vertically as you type.'
    })
    this.addToggle(modesCard, ['editor', 'markdownFocus'], 'Focus Mode', {
      hint: 'Dims surrounding paragraphs while editing the current block.'
    })
    this.addToggle(modesCard, ['editor', 'markdownOutline'], 'Show Document Outline Rail')
    this.addToggle(modesCard, ['editor', 'markdownAlwaysDarkCode'], 'Always Render Code Blocks Dark')
  }

  private buildFilesPage(): void {
    this.pageHeader('Files & Memory', 'File explorer behavior and local command history storage.')

    const filesCard = this.card('File Explorer')
    this.addToggle(filesCard, ['files', 'sync'], 'Sync File Tree with Terminal Folder', {
      hint: 'Clicking a folder updates the terminal directory, and running cd updates the tree.'
    })
    this.addToggle(filesCard, ['files', 'showHidden'], 'Show Hidden Files')
    this.addToggle(filesCard, ['files', 'confirmDelete'], 'Confirm Before Trashing Files')

    const memCard = this.card('Command Memory')
    this.addToggle(memCard, ['history', 'enabled'], 'Remember Commands', {
      hint: 'Stores commands, exit codes, and timings locally for instant search.'
    })
    this.addToggle(memCard, ['history', 'captureOutput'], 'Capture Command Output')
    this.addSlider(memCard, ['history', 'maxOutputMb'], 'Maximum Output Cache', {
      min: 64,
      max: 2048,
      step: 64,
      format: (v) => `${Math.round(v)} MB`
    })

    const clearRow = h('div', 'st-row')
    const clearText = h('div', 'st-row-text')
    clearText.append(
      h('div', 'st-row-title', 'Clear Saved Command History'),
      h('div', 'st-row-hint', 'Permanently deletes all remembered commands and captured outputs from this device.')
    )
    const clearBtn = h('button', 'st-btn st-btn-danger', 'Clear History…')
    clearBtn.type = 'button'
    clearBtn.addEventListener('click', async () => {
      const choice = await api.confirm(
        'Clear all command history?',
        'Every remembered command and its captured output will be permanently deleted from this computer.',
        ['Clear History', 'Cancel']
      )
      if (choice !== 0) return
      await api.history.clear()
      showToast('Command history cleared.', 'info')
    })
    clearRow.append(clearText, clearBtn)
    memCard.append(clearRow)
  }

  private buildTerminalFields(prefix: Path, isProfileOverride: boolean): void {
    const p = (k: string): Path => [...prefix, k]

    const typoCard = this.card('Typography')
    this.addFontPicker(typoCard, p('fontFamily'), 'Font Family', {
      monospaceDefault: true,
      showInheritedPill: isProfileOverride
    })
    this.addFallbackFonts(typoCard, p('fallbackFonts'), isProfileOverride)
    this.addSlider(typoCard, p('fontSize'), 'Font Size', {
      min: 9,
      max: 28,
      step: 1,
      format: (v) => `${Math.round(v)} px`,
      showInheritedPill: isProfileOverride
    })
    this.addSlider(typoCard, p('lineHeight'), 'Line Height', {
      min: 1.0,
      max: 1.8,
      step: 0.05,
      format: (v) => v.toFixed(2),
      showInheritedPill: isProfileOverride
    })
    this.addSlider(typoCard, p('letterSpacing'), 'Letter Spacing', {
      min: -1,
      max: 4,
      step: 0.5,
      format: (v) => `${v} px`,
      showInheritedPill: isProfileOverride
    })
    this.addSelect(
      typoCard,
      p('fontWeight'),
      'Font Weight',
      [
        ['300', 'Light (300)'],
        ['400', 'Regular (400)'],
        ['500', 'Medium (500)'],
        ['600', 'Semibold (600)']
      ],
      { parse: Number, showInheritedPill: isProfileOverride }
    )
    this.addSelect(
      typoCard,
      p('fontWeightBold'),
      'Bold Weight',
      [
        ['600', 'Semibold (600)'],
        ['700', 'Bold (700)'],
        ['800', 'Extra Bold (800)']
      ],
      { parse: Number, showInheritedPill: isProfileOverride }
    )
    this.addToggle(typoCard, p('ligatures'), 'Font Ligatures', {
      hint: 'Combines operators like ->, !==, and === when supported by the font.',
      showInheritedPill: isProfileOverride
    })

    const colorCard = this.card('Colors & Cursor')
    const schemeChoices = (st: SettingsState): [string, string][] =>
      allSchemes(st.effective.schemes).map((s) => [s.id, s.name])
    this.addSelect(colorCard, p('colorScheme'), 'Color Scheme', schemeChoices, { showInheritedPill: isProfileOverride })
    this.addSelect(
      colorCard,
      p('lightColorScheme'),
      'Light Mode Scheme',
      (st) => [['', 'Same as Color Scheme'], ...schemeChoices(st)],
      { showInheritedPill: isProfileOverride }
    )
    this.addSelect(
      colorCard,
      p('darkColorScheme'),
      'Dark Mode Scheme',
      (st) => [['', 'Same as Color Scheme'], ...schemeChoices(st)],
      { showInheritedPill: isProfileOverride }
    )

    const studioRow = h('div', 'st-inline-link-row')
    const studioBtn = h('button', 'st-btn st-btn-sm')
    studioBtn.type = 'button'
    studioBtn.append(svgIcon('palette', 'st-ic-xs'), h('span', '', 'Open Color Scheme Studio'))
    studioBtn.addEventListener('click', () => this.navigate('schemes'))
    studioRow.append(studioBtn)
    colorCard.append(studioRow)

    this.addSegmented(
      colorCard,
      p('cursorStyle'),
      'Cursor Shape',
      [
        ['bar', 'Bar'],
        ['block', 'Block'],
        ['underline', 'Underline']
      ],
      { showInheritedPill: isProfileOverride }
    )
    this.addToggle(colorCard, p('cursorBlink'), 'Cursor Blink', { showInheritedPill: isProfileOverride })
    this.addColorSwatches(colorCard, p('cursorColor'), 'Cursor Color Override', {
      allowEmpty: true,
      hint: 'Leave empty to use the active color scheme cursor color.',
      showInheritedPill: isProfileOverride
    })

    const bgCard = this.card('Background Studio')
    this.addBackgroundStudio(bgCard, p('background'), isProfileOverride)

    const behCard = this.card('Behavior & Splits')
    this.addSegmented(
      behCard,
      p('promptStyle'),
      'Prompt Pack Mode',
      [
        ['auto', 'Auto'],
        ['none', 'None'],
        ['starship', 'Starship'],
        ['rainbow', 'P10k Rainbow'],
        ['lean', 'P10k Lean']
      ],
      { hint: 'Applies to new terminal sessions.', showInheritedPill: isProfileOverride }
    )
    this.addSlider(behCard, p('padding'), 'Terminal Padding', {
      min: 0,
      max: 28,
      step: 2,
      format: (v) => `${Math.round(v)} px`,
      showInheritedPill: isProfileOverride
    })
    this.addSlider(behCard, p('unfocusedPaneDim'), 'Unfocused Split Dimming', {
      min: 0,
      max: 0.5,
      step: 0.02,
      format: (v) => (v <= 0 ? 'Off' : `${Math.round(v * 100)}%`),
      showInheritedPill: isProfileOverride
    })
    this.addNumber(behCard, p('scrollback'), 'Scrollback Buffer', {
      min: 1000,
      max: 200000,
      step: 1000,
      suffix: 'lines',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(behCard, p('scrollOnInput'), 'Scroll to Bottom on Input', { showInheritedPill: isProfileOverride })
    this.addToggle(behCard, p('copyOnSelect'), 'Copy on Select', { showInheritedPill: isProfileOverride })
    this.addToggle(behCard, p('rightClickPastes'), 'Right-Click Pastes', {
      hint: 'Hold Shift and right-click to open the context menu.',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(behCard, p('confirmMultilinePaste'), 'Confirm Multi-Line Paste', {
      showInheritedPill: isProfileOverride
    })
    this.addToggle(behCard, p('trimTrailingWhitespace'), 'Trim Trailing Whitespace on Copy', {
      showInheritedPill: isProfileOverride
    })
    this.addSegmented(
      behCard,
      p('bellStyle'),
      'Terminal Bell',
      [
        ['none', 'None'],
        ['visual', 'Visual'],
        ['badge', 'Badge'],
        ['sound', 'Sound']
      ],
      { showInheritedPill: isProfileOverride }
    )
    this.addSegmented(
      behCard,
      p('osc52Clipboard'),
      'OSC 52 Clipboard Access',
      [
        ['write', 'Write Only'],
        ['both', 'Read & Write'],
        ['off', 'Off']
      ],
      { hint: 'Lets remote tmux and SSH sessions copy into your local clipboard.', showInheritedPill: isProfileOverride }
    )
  }

  private buildDefaultsPage(): void {
    this.pageHeader(
      'Profile Defaults',
      'Shared typography, color scheme, background, and behavior inherited by every shell profile.'
    )
    this.buildTerminalFields(['profileDefaults'], false)

    // Shared Zsh / Bash plugins, aliases, env, and extra PATH
    const shellCard = this.card('Zsh Plugins & Shared Shell Environment', 'Applies to new Zsh and Bash sessions when the corresponding packs are installed.')
    for (const [key, label, hint] of SHELL_PLUGINS) {
      this.addToggle(shellCard, ['shell', 'plugins', key], label, { hint })
    }

    const aliasCard = this.card('Shared Aliases', 'Available in new Zsh and Bash terminals.')
    this.addKeyValueEditor(aliasCard, ['shell', 'aliases'], {
      keyPlaceholder: 'Alias name (e.g. ll)',
      valPlaceholder: 'Command (e.g. ls -la)',
      validateKey: (k) => /^[\w.+-]+$/.test(k),
      keyError: 'Alias names may contain letters, numbers, and _ . + -'
    })

    const envCard = this.card('Shared Environment Variables', 'Injected into new terminal sessions across profiles.')
    this.addKeyValueEditor(envCard, ['shell', 'env'], {
      keyPlaceholder: 'VARIABLE_NAME',
      valPlaceholder: 'Value',
      validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      keyError: 'Variable names must start with a letter or underscore.'
    })

    const pathCard = this.card('Extra PATH Folders', 'Appended to PATH in new terminals, one folder per line.')
    pathCard.dataset.settingPath = 'shell.path'
    const areaWrap = h('div', 'st-card-pad-all')
    const area = h('textarea', 'st-textarea')
    area.rows = 3
    area.spellcheck = false
    area.placeholder = api.platform === 'win32' ? 'C:\\Tools\\bin' : '/usr/local/custom/bin'
    area.addEventListener('change', () => {
      const list = area.value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      this.setSetting(['shell', 'path'], list, 0)
    })
    areaWrap.append(area)
    pathCard.append(areaWrap)
    this.bindings.push({
      path: ['shell', 'path'],
      sync: (st) => {
        if (document.activeElement !== area) {
          area.value = (st.effective.shell.path ?? []).join('\n')
        }
      }
    })
  }

  private buildProfilePage(id: string): void {
    const profile = this.state().profiles.find((x) => x.id === id)
    if (!profile) {
      this.navigate('defaults')
      return
    }

    const head = h('div', 'st-page-head')
    const headLeft = h('div', 'st-page-head-text')
    const titleLine = h('div', 'st-profile-head-title')
    const headIconSlot = h('span', 'st-profile-head-icon')
    headIconSlot.append(svgIcon(profileIconName(profile.icon, profile.shellKind), 'st-ic-md'))
    const titleText = h('h2', 'st-page-title', profile.name)
    titleLine.append(headIconSlot, titleText)
    if (id === this.getActiveProfileId()) {
      titleLine.append(h('span', 'st-tag st-tag-ok', 'Active Window'))
    }
    if (profile.packId) {
      const packId = profile.packId
      const packBadge = h('button', 'st-tag st-tag-accent st-tag-btn', `Pack: ${packId}`)
      packBadge.type = 'button'
      packBadge.title = 'Inspect this pack in Optional Packs'
      packBadge.addEventListener('click', () => {
        this.navigate('packs')
        this.packsPage?.focusPack(packId)
      })
      titleLine.append(packBadge)
    }
    const subEl = h('p', 'st-page-sub', profile.program || 'Custom shell profile')
    headLeft.append(titleLine, subEl)

    const actions = h('div', 'st-head-actions')
    const launchBtn = h('button', 'st-btn st-btn-primary')
    launchBtn.type = 'button'
    launchBtn.append(h('span', '', 'Launch in New Window'), svgIcon('arrowUpRight', 'st-ic-xs'))
    launchBtn.addEventListener('click', () => {
      this.onOpenNewWindow(id)
      showToast(`Opened new window with ${profile.name}.`, 'info')
    })

    const dupBtn = h('button', 'st-btn', 'Duplicate')
    dupBtn.type = 'button'
    dupBtn.addEventListener('click', () => {
      const latest = this.state().profiles.find((x) => x.id === id)
      if (latest) void this.createProfile(latest)
    })

    actions.append(launchBtn, dupBtn)
    if (!profile.detected) {
      const delBtn = h('button', 'st-btn st-btn-danger', 'Delete')
      delBtn.type = 'button'
      delBtn.addEventListener('click', async () => {
        const res = await api.confirm(
          `Delete profile "${profile.name}"?`,
          'Its saved configuration will be removed. Open windows keep running.',
          ['Delete Profile', 'Cancel']
        )
        if (res !== 0) return
        this.resetSetting(['profiles', id])
        this.navigate('defaults')
        showToast(`Deleted profile "${profile.name}".`, 'info')
      })
      actions.append(delBtn)
    }

    head.append(headLeft, actions)
    this.pageHost.append(head)

    // Keep profile heading synced if user renames it or changes icon/command
    let lastHeadIcon = profileIconName(profile.icon, profile.shellKind)
    this.pageSyncHooks.push((st) => {
      const cur = st.profiles.find((x) => x.id === id)
      if (!cur) return
      titleText.textContent = cur.name
      subEl.textContent = cur.program || cur.command || 'Custom shell profile'
      const nextIcon = profileIconName(cur.icon, cur.shellKind)
      if (nextIcon !== lastHeadIcon) {
        lastHeadIcon = nextIcon
        headIconSlot.replaceChildren(svgIcon(nextIcon, 'st-ic-md'))
      }
    })

    const base = (key: string): Path => ['profiles', id, key]

    // Identity & Launch Card
    const idCard = this.card('Identity & Launch')
    this.addText(idCard, base('name'), 'Name')

    // Shell Icon Selector
    const iconPath = base('icon')
    const { ctrlSlot: iconSlot, syncIndicator: syncIconInd } = this.createFieldShell(idCard, iconPath, 'Shell Icon')
    const iconGrid = h('div', 'st-icon-picker')
    const iconBtns = new Map<string, HTMLButtonElement>()
    for (const [val, icName, tooltip] of PROFILE_ICON_OPTIONS) {
      const b = h('button', 'st-icon-choice')
      b.type = 'button'
      b.title = tooltip
      b.setAttribute('aria-label', tooltip)
      b.append(svgIcon(icName, 'st-ic-sm'))
      b.addEventListener('click', () => this.setSetting(iconPath, val, 0))
      iconBtns.set(val, b)
      iconGrid.append(b)
    }
    iconSlot.append(iconGrid)
    this.bindings.push({
      path: iconPath,
      sync: (st) => {
        const raw = String(this.valueAt(st, iconPath) ?? '')
        const cur = raw === 'terminal' ? 'bash' : raw
        for (const [k, b] of iconBtns) b.classList.toggle('active', k === cur)
        syncIconInd(st)
      }
    })

    this.addColorSwatches(idCard, base('accent'), 'Profile Accent Color')

    const programPlaceholder = profile.detected
      ? profile.program.replace(/\//g, api.platform === 'win32' ? '\\' : '/')
      : 'Path to shell executable'
    this.addText(idCard, base('command'), 'Command', {
      placeholder: programPlaceholder,
      hint: profile.detected ? 'Leave blank to use the detected shell path.' : undefined
    })
    this.addText(idCard, base('args'), 'Arguments', {
      placeholder: '-l',
      hint: 'Wrap arguments containing spaces in quotes.',
      format: (v) => (Array.isArray(v) ? formatQuotedArgs(v.map(String)) : ''),
      parse: (s) => parseQuotedArgs(s)
    })
    this.addText(idCard, base('startIn'), 'Start Folder', {
      placeholder: 'Active workspace folder',
      hint: 'Leave blank for the workspace folder, or use ~ for your home folder.',
      browseFolder: true
    })
    this.addToggle(idCard, base('hidden'), 'Hide from Profile Menu')

    // Per-profile Environment Variables
    const envCard = this.card('Environment Variables', 'Passed only to terminals launched with this profile.')
    this.addKeyValueEditor(envCard, base('env'), {
      keyPlaceholder: 'VARIABLE_NAME',
      valPlaceholder: 'Value',
      validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      keyError: 'Variable names must start with a letter or underscore.'
    })

    // Full per-profile Terminal styling & behavior overrides (with Inheritance Indicators!)
    this.buildTerminalFields(['profiles', id], true)
  }

  private async createProfile(from?: Profile): Promise<void> {
    const st = this.state()
    const ids = new Set(st.profiles.map((p) => p.id))
    let n = 1
    while (ids.has(`profile-${n}`)) n++
    const id = `profile-${n}`

    let entry: Record<string, unknown>
    if (from) {
      // Preserve ALL user overrides + identity + non-default terminal settings!
      const rawOverrides = ((st.user.profiles as Record<string, Record<string, unknown>> | undefined)?.[from.id]) ?? {}
      const copied: Record<string, unknown> = structuredClone(rawOverrides)
      // Also copy any terminal setting that differs from profileDefaults (e.g. from detected profile)
      for (const k of TERMINAL_SETTING_KEYS) {
        if (copied[k] === undefined && JSON.stringify(from[k]) !== JSON.stringify(st.effective.profileDefaults[k])) {
          copied[k] = structuredClone(from[k])
        }
      }
      entry = {
        ...copied,
        name: `${from.name} Copy`,
        icon: from.icon,
        accent: from.accent,
        command: from.command || from.program,
        args: [...(from.args ?? [])],
        startIn: from.startIn,
        env: { ...(from.env ?? {}) },
        hidden: false
      }
    } else {
      const hasPwsh = api.platform === 'win32' && st.profiles.some((p) => p.detected && p.shellKind === 'pwsh')
      entry = {
        name: 'New Profile',
        icon: api.platform === 'win32' ? 'pwsh' : 'bash',
        accent: ACCENT_PRESETS[n % ACCENT_PRESETS.length],
        command: api.platform === 'win32' ? (hasPwsh ? 'pwsh.exe' : 'powershell.exe') : '/bin/sh',
        args: [],
        startIn: '',
        env: {}
      }
    }

    await this.commitSetting(['profiles', id], entry)
    this.navigate(`profile:${id}`)
    showToast(from ? `Duplicated "${from.name}".` : 'Created new profile.', 'success')
  }

  // ---- Keyboard Page (Incremental Filter + Inline Shortcut Capture, ZERO Teardown) ----

  private buildKeyboardPage(): void {
    const head = this.pageHeader(
      'Keyboard Shortcuts',
      'Click any shortcut to record a new key combination. Press Backspace to unbind or Esc to cancel.'
    )
    const resetAllBtn = h('button', 'st-btn st-btn-sm', 'Reset All Shortcuts')
    resetAllBtn.type = 'button'
    resetAllBtn.hidden = true
    resetAllBtn.addEventListener('click', async () => {
      const res = await api.confirm(
        'Reset all keyboard shortcuts?',
        'All customized shortcuts will be restored to byndery defaults.',
        ['Reset All', 'Cancel']
      )
      if (res !== 0) return
      this.resetSetting(['keys'])
      showToast('Restored default keyboard shortcuts.', 'info')
    })
    const actions = h('div', 'st-head-actions')
    actions.append(resetAllBtn)
    head.append(actions)

    const filterWrap = h('div', 'st-inline-search st-key-filter-wrap')
    filterWrap.append(svgIcon('search', 'st-ic-sm'))
    const filterIn = h('input', 'st-inline-search-input')
    filterIn.type = 'text'
    filterIn.placeholder = 'Filter actions, scopes, or keys…'
    filterIn.value = this.keyFilter
    filterIn.spellcheck = false
    filterIn.addEventListener('input', () => {
      this.keyFilter = filterIn.value.trim().toLowerCase()
      this.applyKeyFilter()
    })
    this.keyFilterInput = filterIn
    filterWrap.append(filterIn)
    this.pageHost.append(filterWrap)

    const scopeOrder: [Scope, string][] = [
      ['window', 'Window & Layout'],
      ['terminal', 'Terminal'],
      ['editor', 'Editor & Markdown'],
      ['tree', 'File Tree']
    ]

    const allActions = this.keymap.all()
    for (const [scope, title] of scopeOrder) {
      const actionsForScope = allActions.filter((a) => a.scope === scope)
      if (!actionsForScope.length) continue
      const card = this.card(title)
      this.keyScopeGroups.set(scope, card)

      for (const a of actionsForScope) {
        const row = h('div', 'st-row st-key-row')
        row.dataset.settingPath = `keys.${a.id}`
        const text = h('div', 'st-row-text')
        const titleLine = h('div', 'st-row-title-line')
        titleLine.append(h('span', 'st-row-title', a.label), h('code', 'st-key-id', a.id))
        const conflictEl = h('div', 'st-row-hint st-warn-text')
        conflictEl.hidden = true
        text.append(titleLine, conflictEl)

        const right = h('div', 'st-row-right')
        const cell = h('button', 'st-key-cell')
        cell.type = 'button'
        cell.title = 'Click to record a new shortcut'
        cell.addEventListener('click', () => this.startKeyRecord(a.id))

        const resetBtn = h('button', 'st-reset-btn')
        resetBtn.type = 'button'
        resetBtn.title = `Reset to default (${a.keys.map(formatKey).join(', ') || 'Unbound'})`
        resetBtn.setAttribute('aria-label', `Reset shortcut for ${a.label}`)
        resetBtn.append(svgIcon('undo', 'st-ic-xs'))
        resetBtn.addEventListener('click', () => this.resetSetting(['keys', a.id]))

        right.append(cell, resetBtn)
        row.append(text, right)
        card.append(row)

        this.keyRowHandles.set(a.id, { row, action: a, cell, conflictEl, resetBtn, scopeGroup: card })
      }
    }

    this.pageSyncHooks.push((st) => {
      resetAllBtn.hidden = Object.keys((st.user.keys ?? {}) as Record<string, unknown>).length === 0
      this.syncKeyRows(st)
    })
    const curState = this.state()
    resetAllBtn.hidden = Object.keys((curState.user.keys ?? {}) as Record<string, unknown>).length === 0
    this.syncKeyRows(curState)
    this.applyKeyFilter()
  }

  private syncKeyRows(st: SettingsState): void {
    this.keymap.setOverrides(st.effective.keys ?? {})
    const userKeys = (st.user.keys ?? {}) as Record<string, string[] | undefined>
    for (const [id, handle] of this.keyRowHandles) {
      const keys = this.keymap.keysOf(id)
      const isRec = this.recordingActionId === id
      handle.cell.classList.toggle('recording', isRec)
      handle.cell.replaceChildren()
      if (isRec) {
        handle.cell.append(h('span', 'st-key-prompt', 'Press keys… (Backspace clears, Esc cancels)'))
      } else if (keys.length) {
        for (const k of keys) {
          handle.cell.append(h('kbd', 'st-kbd', formatKey(k)))
        }
      } else {
        handle.cell.append(h('span', 'st-key-unbound', 'Unbound'))
      }

      const conflicts = this.keymap.conflicts(id)
      if (conflicts.length) {
        handle.conflictEl.hidden = false
        handle.conflictEl.textContent = `Conflicts with ${conflicts.map((c) => c.label).join(', ')}`
      } else {
        handle.conflictEl.hidden = true
      }

      const ov = userKeys[id] !== undefined
      handle.resetBtn.classList.toggle('visible', ov)
      handle.resetBtn.disabled = !ov
    }
  }

  private applyKeyFilter(): void {
    const q = this.keyFilter
    const scopeCounts = new Map<Scope, number>()
    for (const [id, handle] of this.keyRowHandles) {
      const shown = this.keymap.keysOf(id).map(formatKey).join(' ').toLowerCase()
      const hay = `${handle.action.label} ${handle.action.id} ${handle.action.scope} ${shown}`.toLowerCase()
      const match = !q || hay.includes(q)
      handle.row.hidden = !match
      if (match) scopeCounts.set(handle.action.scope, (scopeCounts.get(handle.action.scope) ?? 0) + 1)
    }
    for (const [scope, grp] of this.keyScopeGroups) {
      grp.hidden = (scopeCounts.get(scope) ?? 0) === 0
    }
  }

  private startKeyRecord(actionId: string): void {
    this.recordingActionId = this.recordingActionId === actionId ? null : actionId
    this.syncKeyRows(this.state())
  }

  private handleKeyRecord(e: KeyboardEvent): void {
    e.preventDefault()
    e.stopPropagation()
    const id = this.recordingActionId!
    if (e.key === 'Escape') {
      this.recordingActionId = null
      this.syncKeyRows(this.state())
      return
    }
    if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      this.recordingActionId = null
      this.setSetting(['keys', id], [], 0)
      this.syncKeyRows(this.state())
      return
    }
    const chord = comboFromEvent(e)
    if (!chord) return
    this.recordingActionId = null
    const defaults = (this.keymap.get(id)?.keys ?? []).map(normalizeChord)
    if (defaults.length === 1 && defaults[0] === chord) {
      this.resetSetting(['keys', id])
    } else if (defaults.length > 1 && defaults.includes(chord)) {
      // Preserve sibling default keys (e.g. Mod+= alongside Mod+NumpadAdd) when matching a default chord
      this.resetSetting(['keys', id])
    } else {
      this.setSetting(['keys', id], [chord], 0)
    }
    this.syncKeyRows(this.state())
  }

  // ---- General & Updates + Windows 11 Default Terminal ----

  private buildGeneralPage(): void {
    this.pageHeader('General & Updates', 'Session behavior, default terminal handoff, and application updates.')

    const sessCard = this.card('Session & Safety')
    this.addToggle(sessCard, ['general', 'confirmClose'], 'Confirm Before Closing Running Terminals', {
      hint: 'Asks before closing a window or tab that has an active process.'
    })
    this.addToggle(sessCard, ['general', 'restoreSession'], 'Restore Previous Workspace on Launch')

    // Windows 11 Default Terminal — shown ONLY when defaultTerminal.available is true
    const dt = this.defaultTerminal
    if (dt?.available) {
      const dtCard = this.card('Windows Default Terminal')
      const row = h('div', 'st-row')
      const text = h('div', 'st-row-text')
      const lbl = h('label', 'st-row-title', 'Open Console Programs in byndery')
      lbl.htmlFor = 'st-default-terminal'
      let hint = 'PowerShell, Command Prompt, and console apps launched from Start or Run open in byndery.'
      if (!dt.supported) hint = 'Requires Windows 11 22H2 or later.'
      else if (!dt.terminalProxy) hint += ' Windows routes console handoff through Windows Terminal, which needs to be installed.'
      text.append(lbl, h('div', 'st-row-hint', hint))

      const sw = h('input', 'st-switch')
      sw.type = 'checkbox'
      sw.id = 'st-default-terminal'
      sw.checked = dt.enabled
      sw.disabled = !dt.supported
      sw.addEventListener('change', () => {
        const prev = this.defaultTerminal?.enabled ?? !sw.checked
        sw.disabled = true
        void api.defaultTerminal.set(sw.checked).then(
          (next) => {
            this.defaultTerminal = next
            sw.checked = next.enabled
            sw.disabled = !next.supported
            if (next.error) showToast(next.error, 'error')
            else showToast(next.enabled ? 'byndery is now your default terminal.' : 'Default terminal disabled.', 'success')
          },
          (err) => {
            sw.checked = prev
            sw.disabled = !(this.defaultTerminal?.supported ?? true)
            showToast('Could not update Default Terminal setting.', 'error', { detail: String(err) })
          }
        )
      })
      row.append(text, sw)
      dtCard.append(row)
      if (dt.error) dtCard.append(h('div', 'st-row-hint st-warn-text st-card-pad', dt.error))
    }

    // Updates Card
    const upCard = this.card('Updates')
    const upHost = h('div', 'st-updates-host')
    upCard.append(upHost)

    let lastUpSig = ''
    const renderUpdatesInner = () => {
      const u = this.updateState
      const sig = u
        ? `${u.currentVersion}|${u.availableVersion}|${u.status}|${Math.round(u.progress * 100)}|${u.autoEnabled}|${u.error}`
        : 'none'
      if (sig === lastUpSig) return
      lastUpSig = sig
      upHost.replaceChildren()
      if (!u) {
        upHost.append(h('div', 'st-row-hint', 'Checking version…'))
        return
      }

      if (u.supportsAutoUpdate) {
        const autoRow = h('div', 'st-row')
        const text = h('div', 'st-row-text')
        const lbl = h('label', 'st-row-title', 'Automatically Install Updates')
        lbl.htmlFor = 'st-auto-update'
        text.append(lbl, h('div', 'st-row-hint', 'Downloads updates in the background and applies them when you close byndery.'))
        const sw = h('input', 'st-switch')
        sw.type = 'checkbox'
        sw.id = 'st-auto-update'
        sw.checked = u.autoEnabled
        sw.addEventListener('change', () => {
          const prev = this.updateState?.autoEnabled ?? !sw.checked
          void api.updates
            .setEnabled(sw.checked)
            .then((next) => {
              this.updateState = next
              renderUpdatesInner()
            })
            .catch((err) => {
              sw.checked = prev
              showToast('Could not update auto-update preference.', 'error', { detail: String(err) })
            })
        })
        autoRow.append(text, sw)
        upHost.append(autoRow)
      }

      let statusText = `byndery v${u.currentVersion} is up to date.`
      if (u.status === 'checking') statusText = 'Checking for updates…'
      else if (u.status === 'downloading') statusText = `Downloading v${u.availableVersion ?? ''} (${Math.round(u.progress * 100)}%)…`
      else if (u.status === 'ready') statusText = `Version ${u.availableVersion} is ready to install.`
      else if (u.status === 'error') statusText = `Update check failed: ${u.error ?? 'Unknown error'}`
      else if (u.availableVersion) statusText = `Version ${u.availableVersion} is available.`

      const statusRow = h('div', 'st-update-status-row')
      statusRow.append(
        h('span', 'st-tag', `v${u.currentVersion}`),
        h('span', `st-update-msg${u.status === 'error' ? ' st-warn-text' : ''}`, statusText)
      )
      upHost.append(statusRow)

      if (u.status === 'downloading') {
        const track = h('div', 'st-progress-track')
        const fill = h('div', 'st-progress-fill')
        fill.style.width = `${Math.round(u.progress * 100)}%`
        track.append(fill)
        upHost.append(track)
      }

      const actions = h('div', 'st-update-actions')
      if (u.canCheck) {
        const checkBtn = h('button', 'st-btn', 'Check for Updates')
        checkBtn.type = 'button'
        checkBtn.disabled = u.status === 'checking' || u.status === 'downloading'
        checkBtn.addEventListener('click', () => {
          checkBtn.disabled = true
          void api.updates
            .check()
            .then((next) => {
              this.updateState = next
              renderUpdatesInner()
            })
            .catch((err) => {
              checkBtn.disabled = false
              showToast('Could not check for updates.', 'error', { detail: String(err) })
            })
        })
        actions.append(checkBtn)
      } else {
        actions.append(h('span', 'st-row-hint', 'Update checks are available in installed builds.'))
      }

      if (u.availableVersion && (u.installSupported || u.releasePage)) {
        const instBtn = h(
          'button',
          'st-btn st-btn-primary',
          u.installSupported ? (u.canInstall ? 'Install & Restart' : 'Download Update') : 'Open Release Page'
        )
        instBtn.type = 'button'
        instBtn.disabled = u.status === 'checking' || u.status === 'downloading'
        instBtn.addEventListener('click', () => {
          instBtn.disabled = true
          void api.updates
            .install()
            .then((next) => {
              this.updateState = next
              renderUpdatesInner()
            })
            .catch((err) => {
              instBtn.disabled = false
              showToast('Could not install update.', 'error', { detail: String(err) })
            })
        })
        actions.append(instBtn)
      }
      upHost.append(actions)
    }

    renderUpdatesInner()
    this.pageSyncHooks.push(() => renderUpdatesInner())
  }

  // ---- Instant Fuzzy Search & @modified View ----

  private updateSearchView(): void {
    const active = Boolean(this.searchQuery || this.modifiedOnly)
    this.pageHost.hidden = active
    this.searchHost.hidden = !active
    this.syncNavActive()
    if (active) this.renderSearchResults()
    this.updatePreview()
  }

  private renderSearchResults(): void {
    const st = this.effectiveStateWithDrafts()
    const q = this.searchQuery
    this.searchHost.replaceChildren()

    const head = h('div', 'st-page-head')
    const headText = h('div', 'st-page-head-text')
    const title = this.modifiedOnly
      ? q
        ? `Modified settings matching "${q}"`
        : 'Modified Settings'
      : `Search results for "${q}"`
    headText.append(h('h2', 'st-page-title', title))
    head.append(headText)
    this.searchHost.append(head)

    // Gather dynamic entries too (profile overrides + schemes + keybindings)
    const entries: SearchEntry[] = [...this.searchIndex]
    for (const p of st.profiles) {
      const userProf = (st.user.profiles as Record<string, Record<string, unknown>> | undefined)?.[p.id]
      if (userProf) {
        for (const leaf of flattenLeafPaths(userProf)) {
          entries.push({
            pageId: `profile:${p.id}`,
            pageLabel: `Profile · ${p.name}`,
            section: 'Profile Override',
            label: humanizeKey(leaf.join('.')),
            path: ['profiles', p.id, ...leaf],
            synonyms: [p.name, p.id, leaf.join('.')]
          })
        }
      }
    }

    // Score & filter entries
    const matches: { entry: SearchEntry; score: number; labelHits: number[]; onOpen?: () => void }[] = []
    for (const entry of entries) {
      const modified = this.isOverridden(st, entry.path)
      if (this.modifiedOnly && !modified) continue

      if (!q) {
        matches.push({ entry, score: 1, labelHits: [] })
        continue
      }
      const keyStr = entry.path.join('.')
      const labelMatch = fuzzyScore(q, entry.label)
      const keyMatch = fuzzyScore(q, keyStr)
      const hintMatch = entry.hint ? fuzzyScore(q, entry.hint) : null
      const pageMatch = fuzzyScore(q, `${entry.pageLabel} ${entry.section}`)
      let synBest = -Infinity
      for (const s of entry.synonyms) {
        const r = fuzzyScore(q, s)
        if (r && r.score > synBest) synBest = r.score
      }

      const best = Math.max(
        labelMatch ? labelMatch.score + 20 : -Infinity,
        keyMatch ? keyMatch.score + 12 : -Infinity,
        synBest > -Infinity ? synBest + 10 : -Infinity,
        hintMatch ? hintMatch.score : -Infinity,
        pageMatch ? pageMatch.score - 5 : -Infinity
      )
      if (best > -Infinity) {
        matches.push({ entry, score: best, labelHits: labelMatch?.hits ?? [] })
      }
    }

    // Include matching Color Schemes & Keyboard Shortcuts during free-text search
    if (!this.modifiedOnly && q) {
      for (const sc of allSchemes(st.effective.schemes)) {
        const m = fuzzyScore(q, sc.name)
        if (m) {
          matches.push({
            entry: {
              pageId: 'schemes',
              pageLabel: 'Color Schemes',
              section: sc.builtIn ? 'Built-in Scheme' : 'Custom Scheme',
              label: sc.name,
              path: ['schemes', sc.id],
              synonyms: [],
              formatValue: () => sc.appearance
            },
            score: m.score + 8,
            labelHits: m.hits,
            onOpen: () => {
              this.navigate('schemes')
              this.paletteStudio?.selectScheme(sc.id)
            }
          })
        }
      }
      for (const act of this.keymap.all()) {
        const m = fuzzyScore(q, act.label)
        if (m) {
          const keys = this.keymap.keysOf(act.id)
          matches.push({
            entry: {
              pageId: 'keys',
              pageLabel: 'Keyboard',
              section: 'Shortcut',
              label: act.label,
              path: ['keys', act.id],
              synonyms: [],
              formatValue: () => (keys.length ? keys.map(formatKey).join(', ') : 'Unbound')
            },
            score: m.score + 5,
            labelHits: m.hits,
            onOpen: () => {
              this.keyFilter = ''
              this.navigateTo('keys', `keys.${act.id}`)
              if (this.keyFilterInput) this.keyFilterInput.value = ''
              this.applyKeyFilter()
            }
          })
        }
      }
    }

    // Also include modified custom schemes & keybindings in @modified
    if (this.modifiedOnly) {
      const userSchemes = (st.user.schemes ?? {}) as Record<string, ColorScheme>
      for (const [id, sc] of Object.entries(userSchemes)) {
        if (!q || sc.name.toLowerCase().includes(q.toLowerCase()) || id.includes(q.toLowerCase())) {
          matches.push({
            entry: {
              pageId: 'schemes',
              pageLabel: 'Color Schemes',
              section: 'Custom Scheme',
              label: sc.name,
              path: ['schemes', id],
              synonyms: []
            },
            score: 1,
            labelHits: [],
            onOpen: () => {
              this.navigate('schemes')
              this.paletteStudio?.selectScheme(id)
            }
          })
        }
      }
      const userKeys = (st.user.keys ?? {}) as Record<string, string[]>
      for (const [id, keys] of Object.entries(userKeys)) {
        const act = this.keymap.get(id)
        const label = act?.label ?? id
        if (!q || label.toLowerCase().includes(q.toLowerCase()) || id.toLowerCase().includes(q.toLowerCase())) {
          matches.push({
            entry: {
              pageId: 'keys',
              pageLabel: 'Keyboard',
              section: 'Shortcut Override',
              label,
              path: ['keys', id],
              synonyms: [],
              formatValue: () => (keys.length ? keys.map(formatKey).join(', ') : 'Unbound')
            },
            score: 1,
            labelHits: []
          })
        }
      }
    }

    matches.sort((a, b) => b.score - a.score)

    if (!matches.length) {
      this.searchHost.append(
        h(
          'div',
          'st-empty-state',
          this.modifiedOnly
            ? 'No settings have been modified from defaults.'
            : `No settings match "${q}". Try searching for "font", "acrylic", "mcp", or "msys2".`
        )
      )
      return
    }

    const card = h('section', 'st-card st-search-card')
    for (const { entry, labelHits, onOpen } of matches.slice(0, 60)) {
      const row = h('div', 'st-search-row')
      const left = h('div', 'st-search-row-left')

      const crumb = h('div', 'st-search-crumb', `${entry.pageLabel} › ${entry.section}`)
      const title = h('div', 'st-search-label')
      appendHighlighted(title, entry.label, labelHits)

      const keyCode = h('code', 'st-key-id', entry.path.join('.'))
      const titleLine = h('div', 'st-row-title-line')
      titleLine.append(title, keyCode)
      left.append(crumb, titleLine)
      if (entry.hint) left.append(h('div', 'st-row-hint', entry.hint))

      const right = h('div', 'st-search-row-right')
      const val = this.valueAt(st, entry.path)
      const valText = entry.formatValue ? entry.formatValue(val) : formatValueShort(val)
      if (valText) right.append(h('span', 'st-search-val', valText))

      if (this.isOverridden(st, entry.path)) {
        const resetBtn = h('button', 'st-reset-btn visible')
        resetBtn.type = 'button'
        resetBtn.title = 'Reset to default'
        resetBtn.append(svgIcon('undo', 'st-ic-xs'))
        resetBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          this.resetSetting(entry.path)
        })
        right.append(resetBtn)
      }

      const openTarget = () => {
        if (onOpen) onOpen()
        else this.navigateTo(entry.pageId, entry.path.join('.'))
      }
      const goBtn = h('button', 'st-btn st-btn-xs', 'Open')
      goBtn.type = 'button'
      goBtn.addEventListener('click', openTarget)
      right.append(goBtn)

      row.append(left, right)
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('button')) return
        openTarget()
      })
      card.append(row)
    }

    this.searchHost.append(card)
  }
}

// ---- Pure Helpers ----

function pathKey(path: Path): string {
  return path.join('\u0001')
}

function formatValueShort(v: unknown): string {
  if (v === undefined || v === null || v === '') return ''
  if (typeof v === 'boolean') return v ? 'On' : 'Off'
  if (typeof v === 'number') return String(v)
  if (typeof v === 'string') return v.length > 36 ? `${v.slice(0, 35)}…` : v
  if (Array.isArray(v)) return v.length ? `${v.length} item${v.length === 1 ? '' : 's'}` : 'Empty'
  if (typeof v === 'object') {
    const n = Object.keys(v as Record<string, unknown>).length
    return n ? `${n} key${n === 1 ? '' : 's'}` : ''
  }
  return ''
}

function flattenLeafPaths(obj: Record<string, unknown>, prefix: Path = []): Path[] {
  const out: Path[] = []
  for (const [k, v] of Object.entries(obj)) {
    const next = [...prefix, k]
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v as Record<string, unknown>)
      if (keys.length === 0) out.push(next)
      else out.push(...flattenLeafPaths(v as Record<string, unknown>, next))
    } else if (v !== undefined) {
      out.push(next)
    }
  }
  return out
}

function humanizeKey(key: string): string {
  return key
    .replace(/\./g, ' · ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase())
}

function appendHighlighted(el: HTMLElement, text: string, hits: number[]): void {
  if (!hits.length) {
    el.textContent = text
    return
  }
  const set = new Set(hits)
  let buf = ''
  let inMark = false
  const flush = () => {
    if (!buf) return
    el.append(inMark ? h('mark', 'st-mark', buf) : document.createTextNode(buf))
    buf = ''
  }
  for (let i = 0; i < text.length; i++) {
    const m = set.has(i)
    if (m !== inMark) {
      flush()
      inMark = m
    }
    buf += text[i]
  }
  flush()
}

/** Quote-preserving argument parser: handles "..." and '...' cleanly. */
export function parseQuotedArgs(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let inToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        cur += text[++i]
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
      }
      inToken = true
    } else if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
    } else if (/\s/.test(ch)) {
      if (inToken) {
        out.push(cur)
        cur = ''
        inToken = false
      }
    } else {
      cur += ch
      inToken = true
    }
  }
  if (inToken) out.push(cur)
  return out
}

export function formatQuotedArgs(args: string[]): string {
  return args
    .map((a) => {
      if (a === '' || /[\s"']/.test(a)) {
        return `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
      }
      return a
    })
    .join(' ')
}

function expandHexColor(v: string): string | null {
  const trimmed = v.trim()
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed
  const m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(trimmed)
  if (m3) return `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`
  return null
}

function buildSearchIndex(): SearchEntry[] {
  const isWin = api.platform === 'win32'
  const isMac = api.platform === 'darwin'
  const entries: SearchEntry[] = [
    // Appearance
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Accent', label: 'Color Theme', path: ['general', 'theme'], synonyms: ['dark', 'light', 'system', 'mode'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Accent', label: 'Accent Color', path: ['general', 'accentColor'], synonyms: ['brand', 'highlight', 'tint'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Interface Typography', label: 'Interface Font', path: ['general', 'uiFont'], synonyms: ['ui font', 'sans', 'serif', 'mono'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Interface Typography', label: 'Custom Interface Font', path: ['general', 'uiFontFamily'], synonyms: ['ui font family'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Workspace & Tabs', label: 'Default Layout Mode', path: ['general', 'defaultLayout'], synonyms: ['workspace', 'terminal', 'reader', 'companion'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Workspace & Tabs', label: 'Hide tab bar with a single tab', path: ['general', 'singleTabBarHide'], synonyms: ['single tab', 'minimal'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Default Shell', label: 'Default Shell Profile', path: ['general', 'defaultProfile'], synonyms: ['zsh', 'pwsh', 'bash', 'cmd', 'profile'] },

    // Window & Chrome
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Surface & Translucency', label: 'Window Opacity', path: ['window', 'opacity'], synonyms: ['transparent', 'transparency', 'alpha'] },
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Surface & Translucency', label: 'Unfocused Window Dimming', path: ['window', 'unfocusedDim'], synonyms: ['dim', 'inactive'] },
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Surface & Translucency', label: 'Solid background in full-screen terminal apps', path: ['window', 'opaqueInAltScreen'], synonyms: ['tui', 'vim', 'htop', 'alt screen', 'opaque'] },
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Chrome & Positioning', label: 'Tab Bar Density', path: ['window', 'tabBarDensity'], synonyms: ['compact', 'comfortable', 'tabs'] },
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Chrome & Positioning', label: 'Always on Top', path: ['window', 'alwaysOnTop'], synonyms: ['pin', 'float', 'companion'] },

    // Editor & Markdown
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Code Editor', label: 'Code Font', path: ['editor', 'fontFamily'], synonyms: ['monospace', 'editor font'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Code Editor', label: 'Code Font Size', path: ['editor', 'fontSize'], synonyms: ['text size'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Code Editor', label: 'Tab Size', path: ['editor', 'tabSize'], synonyms: ['indent', 'spaces'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Code Editor', label: 'Wrap Long Lines', path: ['editor', 'wordWrap'], synonyms: ['soft wrap'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Code Editor', label: 'Show Line Numbers', path: ['editor', 'lineNumbers'], synonyms: ['gutter'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Code Editor', label: 'Follow External File Edits', path: ['editor', 'autoReloadFollow'], synonyms: ['reload', 'agent', 'watch'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Default Markdown View', path: ['editor', 'defaultMarkdownView'], synonyms: ['wysiwyg', 'visual', 'split', 'source', 'preview'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Prose Font Style', path: ['editor', 'proseFont'], synonyms: ['serif', 'reading font'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Custom Prose Font', path: ['editor', 'proseFontFamily'], synonyms: ['prose font family', 'markdown font'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Prose Font Size', path: ['editor', 'proseFontSize'], synonyms: ['markdown size'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Prose Line Height', path: ['editor', 'proseLineHeight'], synonyms: ['leading'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Reading Measure', path: ['editor', 'proseMaxWidth'], synonyms: ['column width', 'max width'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Pasted Asset Folder', path: ['editor', 'markdownAssetDir'], synonyms: ['image folder', 'assets', 'paste image'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Typewriter Scrolling', path: ['editor', 'markdownTypewriter'], synonyms: ['center cursor'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Focus Mode', path: ['editor', 'markdownFocus'], synonyms: ['dim paragraphs'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Document Outline Rail', path: ['editor', 'markdownOutline'], synonyms: ['headings', 'toc'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Always Dark Code Blocks', path: ['editor', 'markdownAlwaysDarkCode'], synonyms: ['fenced code'] },

    // Files & Memory
    { pageId: 'files', pageLabel: 'Files & Memory', section: 'File Explorer', label: 'Sync File Tree with Terminal Folder', path: ['files', 'sync'], synonyms: ['cd', 'cwd', 'explorer'] },
    { pageId: 'files', pageLabel: 'Files & Memory', section: 'File Explorer', label: 'Show Hidden Files', path: ['files', 'showHidden'], synonyms: ['dotfiles'] },
    { pageId: 'files', pageLabel: 'Files & Memory', section: 'File Explorer', label: 'Confirm Before Trashing Files', path: ['files', 'confirmDelete'], synonyms: ['delete'] },
    { pageId: 'files', pageLabel: 'Files & Memory', section: 'Command Memory', label: 'Remember Commands', path: ['history', 'enabled'], synonyms: ['history', 'command memory'] },
    { pageId: 'files', pageLabel: 'Files & Memory', section: 'Command Memory', label: 'Capture Command Output', path: ['history', 'captureOutput'], synonyms: ['logs', 'stdout'] },
    { pageId: 'files', pageLabel: 'Files & Memory', section: 'Command Memory', label: 'Maximum Output Cache', path: ['history', 'maxOutputMb'], synonyms: ['storage', 'mb', 'disk'] },

    // Profile Defaults
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Terminal Font Family', path: ['profileDefaults', 'fontFamily'], synonyms: ['nerd font', 'meslo', 'jetbrains', 'cascadia', 'maple'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Fallback Font Chain', path: ['profileDefaults', 'fallbackFonts'], synonyms: ['symbols', 'cjk', 'glyphs'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Terminal Font Size', path: ['profileDefaults', 'fontSize'], synonyms: ['zoom'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Terminal Line Height', path: ['profileDefaults', 'lineHeight'], synonyms: ['spacing'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Letter Spacing', path: ['profileDefaults', 'letterSpacing'], synonyms: ['tracking'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Font Weight', path: ['profileDefaults', 'fontWeight'], synonyms: ['regular', 'medium', 'light'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Bold Weight', path: ['profileDefaults', 'fontWeightBold'], synonyms: ['bold', 'heavy'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Font Ligatures', path: ['profileDefaults', 'ligatures'], synonyms: ['arrows', 'fira'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Color Scheme', path: ['profileDefaults', 'colorScheme'], synonyms: ['palette', 'theme', 'catppuccin', 'tokyo night', 'dracula', 'nord'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Light Mode Scheme', path: ['profileDefaults', 'lightColorScheme'], synonyms: ['light palette', 'day theme'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Dark Mode Scheme', path: ['profileDefaults', 'darkColorScheme'], synonyms: ['dark palette', 'night theme'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Shape', path: ['profileDefaults', 'cursorStyle'], synonyms: ['bar', 'block', 'underline'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Blink', path: ['profileDefaults', 'cursorBlink'], synonyms: ['caret'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Color Override', path: ['profileDefaults', 'cursorColor'], synonyms: ['caret color'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background Studio', label: 'Background Image', path: ['profileDefaults', 'background', 'image'], synonyms: ['wallpaper', 'photo'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background Studio', label: 'Image Opacity', path: ['profileDefaults', 'background', 'opacity'], synonyms: ['wallpaper opacity'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background Studio', label: 'Image Blur', path: ['profileDefaults', 'background', 'blur'], synonyms: ['wallpaper blur', 'frosted'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background Studio', label: 'Image Stretch', path: ['profileDefaults', 'background', 'stretch'], synonyms: ['cover', 'contain', 'fill'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background Studio', label: 'Image Alignment', path: ['profileDefaults', 'background', 'align'], synonyms: ['position', 'anchor'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Prompt Pack Mode', path: ['profileDefaults', 'promptStyle'], synonyms: ['starship', 'p10k', 'powerlevel10k', 'rainbow', 'lean'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Terminal Padding', path: ['profileDefaults', 'padding'], synonyms: ['margin', 'spacing'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Unfocused Split Dimming', path: ['profileDefaults', 'unfocusedPaneDim'], synonyms: ['dim', 'inactive pane', 'split'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Scrollback Buffer', path: ['profileDefaults', 'scrollback'], synonyms: ['lines'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Scroll to Bottom on Input', path: ['profileDefaults', 'scrollOnInput'], synonyms: ['typing', 'auto scroll'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Copy on Select', path: ['profileDefaults', 'copyOnSelect'], synonyms: ['clipboard'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Right-Click Pastes', path: ['profileDefaults', 'rightClickPastes'], synonyms: ['paste'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Confirm Multi-Line Paste', path: ['profileDefaults', 'confirmMultilinePaste'], synonyms: ['paste safety', 'multiline'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Trim Trailing Whitespace on Copy', path: ['profileDefaults', 'trimTrailingWhitespace'], synonyms: ['copy', 'spaces'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Terminal Bell', path: ['profileDefaults', 'bellStyle'], synonyms: ['alert', 'sound', 'badge'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'OSC 52 Clipboard Access', path: ['profileDefaults', 'osc52Clipboard'], synonyms: ['ssh', 'tmux'] },

    // Shared Shell Plugins & Environment
    ...SHELL_PLUGINS.map(([key, label, hint]): SearchEntry => ({
      pageId: 'defaults',
      pageLabel: 'Profile Defaults',
      section: 'Zsh Plugins',
      label,
      hint,
      path: ['shell', 'plugins', key],
      synonyms: ['zsh', 'plugin', key]
    })),
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Shared Shell', label: 'Shared Aliases', path: ['shell', 'aliases'], synonyms: ['zsh', 'bash', 'shortcuts'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Shared Shell', label: 'Shared Environment Variables', path: ['shell', 'env'], synonyms: ['env', 'export', 'variables'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Shared Shell', label: 'Extra PATH Folders', path: ['shell', 'path'], synonyms: ['path', 'bin', 'folders'] },

    // Packs & Integrations & General
    { pageId: 'packs', pageLabel: 'Optional Packs', section: 'Download Mirror', label: 'Pack Download Mirror', path: ['packs', 'mirror'], synonyms: ['msys2', 'zsh', 'starship', 'clink', 'nerd font', 'china', 'tuna', 'mirror', 'ripgrep', 'fzf'] },
    { pageId: 'packs', pageLabel: 'Optional Packs', section: 'Download Mirror', label: 'Custom Mirror URL', path: ['packs', 'customMirrorUrl'], synonyms: ['mirror url', 'proxy', 'template'] },
    { pageId: 'packs', pageLabel: 'Optional Packs', section: 'Download Mirror', label: 'Add Pack Binaries to Terminal PATH', path: ['packs', 'addBinsToPath'], synonyms: ['cli', 'bins', 'path'] },
    { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'External IDE', label: 'Default External IDE', path: ['integrations', 'defaultIde'], synonyms: ['vscode', 'cursor', 'zed', 'ide', 'editor'] },
    { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'External IDE', label: 'Custom IDE Command Template', path: ['integrations', 'customIdeCommand'], synonyms: ['ide command', 'custom editor'] },
    { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'Claude Code', label: 'Claude Code Native IDE Bridge', path: ['integrations', 'claudeIdeBridge'], synonyms: ['claude', 'diff', 'websocket', 'bridge'] },
    { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'Claude Code', label: 'Bring byndery to front on incoming files and diffs', path: ['integrations', 'claudeRespectFocus'], synonyms: ['claude focus', 'steal focus'] },
    { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'MCP Server', label: 'Universal Local MCP Server', path: ['integrations', 'mcpServer'], synonyms: ['mcp', 'codex', 'gemini', 'antigravity', 'cursor', 'agent'] },
    { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'Alerts', label: 'Agent & Terminal Notifications', path: ['integrations', 'agentNotifications'], synonyms: ['osc99', 'opencode', 'toast'] },
    { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'Alerts', label: 'Long-Running Command Alert', path: ['integrations', 'longCommandNotifySeconds'], synonyms: ['timer', 'notify'] },
    { pageId: 'general', pageLabel: 'General & Updates', section: 'Session', label: 'Confirm Before Closing Running Terminals', path: ['general', 'confirmClose'], synonyms: ['quit', 'exit', 'default terminal', 'updates'] },
    { pageId: 'general', pageLabel: 'General & Updates', section: 'Session', label: 'Restore Previous Workspace', path: ['general', 'restoreSession'], synonyms: ['startup', 'session'] }
  ]

  if (isWin || isMac) {
    entries.push({
      pageId: 'window',
      pageLabel: 'Window & Chrome',
      section: 'Surface & Translucency',
      label: 'Window Material',
      path: ['window', 'material'],
      synonyms: ['acrylic', 'mica', 'tabbed', 'vibrancy', 'blur', 'glass', 'translucent']
    })
  }
  if (isWin) {
    entries.push(
      { pageId: 'appearance', pageLabel: 'Appearance', section: 'Shell & Handoff', label: 'Console Handoff Behavior', path: ['general', 'handoffWindowing'], synonyms: ['default terminal', 'windowing', 'reuse'] },
      { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'Windows Integration', label: '"Open in byndery" for folders & backgrounds', path: ['integrations', 'explorerMenu'], synonyms: ['windows', 'right click', 'explorer', 'folder'] },
      { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'Windows Integration', label: '"Open with byndery" for files & Open With menu', path: ['integrations', 'explorerFileMenu'], synonyms: ['windows', 'right click', 'explorer', 'open with', 'file'] },
      { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'Windows Integration', label: 'Git Bash Path for Claude Code', path: ['integrations', 'gitBashForApps'], synonyms: ['bash', 'msys2'] },
      { pageId: 'integrations', pageLabel: 'Integrations & Agents', section: 'Windows Integration', label: 'Add Pack Tools to Windows User PATH', path: ['integrations', 'toolsOnPath'], synonyms: ['system path', 'user path', 'cli', 'windows'] }
    )
  }

  return entries
}
