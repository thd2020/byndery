import './settings.css'
import type { DefaultTerminalState, MenuItem, SystemFont, UpdateState } from '../../../shared/api'
import { score as fuzzyScore } from '../../../shared/fuzzy'
import type { PackStatus } from '../../../shared/packs'
import {
  allSchemes,
  defaultCursorForShell,
  defaultSchemeForShell,
  slugifySchemeId,
  type ColorScheme,
  type TerminalPalette
} from '../../../shared/schemes'
import {
  BACKGROUND_GRADIENTS,
  DEFAULT_SETTINGS,
  GLASS_PRESETS,
  SHELL_PLUGINS,
  deletePath,
  getPath,
  merge,
  setPath,
  type BackgroundAlign,
  type BackgroundMode,
  type BackgroundStretch,
  type DiffLayoutPreference,
  type GlassPreset,
  type Profile,
  type PromptStyle,
  type Settings,
  type SettingsState,
  type ShellKind,
  type UiFontMode,
  type WindowMaterial
} from '../../../shared/settings'
import { api, h, pickFolder } from '../bridge'
import { svgIcon, type IconName } from '../icons'
import { comboFromEvent, formatKey, normalizeChord, type Action, type Keymap, type Scope } from '../keymap'
import { showToast } from '../toast'
import { resolveBackgroundImageUrl } from '../theme'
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
  onOpen?: () => void
  /** Virtual action rows (e.g. Updates, Clear History) never count as user-modified settings. */
  virtual?: boolean
}

interface PendingWrite {
  path: Path
  value: unknown
  isDefault: boolean
  timer: number
}

interface RevertedRecord {
  entry: SearchEntry
  previousValue: unknown
  restoredValue: unknown
  onOpen?: () => void
  pending?: boolean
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
  ['code', 'code', 'Code']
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

const PREVIEW_PAGES = new Set(['appearance', 'editor', 'defaults', 'schemes'])

const PAGE_ALIASES: Record<string, string> = {
  general: 'general',
  updates: 'general',
  appearance: 'appearance',
  window: 'appearance',
  chrome: 'appearance',
  editor: 'editor',
  markdown: 'editor',
  files: 'files',
  history: 'files',
  memory: 'files',
  git: 'files',
  defaults: 'defaults',
  profiles: 'defaults',
  shell: 'shell',
  schemes: 'schemes',
  colors: 'schemes',
  palettes: 'schemes',
  packs: 'packs',
  extensions: 'packs',
  tools: 'packs',
  integrations: 'integrations',
  agents: 'integrations',
  mcp: 'integrations',
  keys: 'keys',
  keyboard: 'keys',
  shortcuts: 'keys'
}

const PACK_SOURCES_PATHS = new Set(['packs.mirror', 'packs.customMirrorUrl', 'packs.addBinsToPath'])

const TERMINAL_SETTING_KEYS: string[] = [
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
  'trimTrailingNewlineOnPaste',
  'trimTrailingWhitespace',
  'bellStyle',
  'osc52Clipboard',
  'padding',
  'unfocusedPaneDim',
  'promptStyle'
]

const TERMINAL_SETTING_KEY_SET = new Set(TERMINAL_SETTING_KEYS)

const MODIFIED_TOKEN_RE = /@modified\b/gi

/**
 * 3-zone Settings interface (modal fallback + full-bleed standalone OS window):
 *   Zone 1 (Left Rail 252px): Search + Modified filter + Scope-grouped navigation + Profiles tree + footer actions
 *   Zone 2 (Center Canvas): Clean cards, Color Schemes, Extensions Master-Detail, Integrations, Keyboard Shortcuts
 *   Zone 3 (Sticky Right Preview 348px): Live Terminal & Visual/Split/Source Markdown Preview
 */
export class SettingsSheet {
  private backdrop = h('div', 'st-backdrop')
  private dialog = h('div', 'st-dialog')
  private closeBtn!: HTMLButtonElement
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

  private standalone = false
  private page = 'general'
  private mountedPage = ''
  private searchQuery = ''
  private modifiedOnly = false
  private profileFilterMode: 'all' | 'overridden' = 'all'
  private restoreFocus: HTMLElement | null = null

  private localState: SettingsState | null = null
  private updateState: UpdateState | null = null
  private defaultTerminal: DefaultTerminalState | null = null
  private installedPacks: PackStatus[] = []
  private cachedFonts: SystemFont[] | null = null
  private fontsLoading: Promise<SystemFont[]> | null = null

  private bindings: FieldBinding[] = []
  private pageSyncHooks: ((state: SettingsState) => void)[] = []
  private pendingWrites = new Map<string, PendingWrite>()
  private inFlightResets = new Set<string>()
  private recentlyReverted = new Map<string, RevertedRecord>()
  private activePopoverClose: (() => void) | null = null
  private activePopoverAnchor: HTMLElement | null = null
  private lastSyncedSig = ''

  // Specialized full-page controllers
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

  // Base static search index
  private searchIndex: SearchEntry[] = []

  constructor(
    private readonly getExternalState: () => SettingsState,
    private readonly getActiveProfileId: () => string,
    private readonly keymap: Keymap,
    private readonly onOpenFile: (path: string) => void,
    private readonly onOpenNewWindow: (profileId: string) => void,
    private readonly onOpenTab?: (profileId: string, elevated: boolean) => void
  ) {
    this.searchIndex = buildSearchIndex()
    this.buildShell()
    this.bindGlobalEvents()
  }

  private state(): SettingsState {
    return this.localState ?? this.getExternalState()
  }

  private parsedSearch(): { modifiedOnly: boolean; textQuery: string; hasToken: boolean } {
    const hasToken = /@modified\b/i.test(this.searchQuery)
    const textQuery = this.searchQuery.replace(MODIFIED_TOKEN_RE, '').trim()
    return {
      modifiedOnly: this.modifiedOnly || hasToken,
      textQuery,
      hasToken
    }
  }

  private isSearchOrModifiedActive(): boolean {
    const parsed = this.parsedSearch()
    return Boolean(parsed.textQuery || parsed.modifiedOnly)
  }

  private effectiveStateWithDrafts(): SettingsState {
    const base = this.state()
    if (!this.pendingWrites.size) return base
    const nextUser = structuredClone(base.user) as Record<string, unknown>
    for (const { path, value, isDefault } of this.pendingWrites.values()) {
      if (isDefault) deletePath(nextUser, path)
      else setPath(nextUser, path, value)
    }
    const nextEff = merge(DEFAULT_SETTINGS, nextUser) as Settings
    const userDefaults = (nextUser.profileDefaults as Record<string, unknown> | undefined) ?? {}
    const nextProfiles = base.profiles.map((p) => {
      const userOv = (nextUser.profiles as Record<string, unknown> | undefined)?.[p.id]
      const draftProfile = structuredClone(p) as unknown as Record<string, unknown>
      for (const { path, isDefault } of this.pendingWrites.values()) {
        if (!isDefault) continue
        if (path[0] === 'profileDefaults' && path.length >= 2) {
          const rest = path.slice(1)
          const defVal = getPath(DEFAULT_SETTINGS.profileDefaults, rest)
          if (defVal !== undefined) setPath(draftProfile, rest, structuredClone(defVal))
        } else if (path[0] === 'profiles' && path[1] === p.id && path.length >= 3) {
          const rest = path.slice(2)
          const userSetPdScheme = Object.prototype.hasOwnProperty.call(userDefaults, 'colorScheme')
          const userSetPdCursor = Object.prototype.hasOwnProperty.call(userDefaults, 'cursorStyle')
          let defVal: unknown
          if (rest.length === 1 && rest[0] === 'colorScheme' && !userSetPdScheme) {
            defVal = defaultSchemeForShell(p.shellKind)
          } else if (rest.length === 1 && rest[0] === 'cursorStyle' && !userSetPdCursor) {
            defVal = defaultCursorForShell(p.shellKind)
          } else {
            defVal = getPath(nextEff.profileDefaults, rest)
          }
          if (defVal !== undefined) setPath(draftProfile, rest, structuredClone(defVal))
        }
      }
      let merged = merge(draftProfile as unknown as Profile, userDefaults) as Profile
      if (userOv) merged = merge(merged, userOv) as Profile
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
      if (!this.standalone && e.target === this.backdrop) this.close()
    })

    this.dialog.setAttribute('role', 'dialog')
    this.dialog.setAttribute('aria-modal', 'true')
    this.dialog.setAttribute('aria-label', 'Settings')
    this.dialog.dataset.ownKeys = ''
    this.dialog.tabIndex = -1

    this.buildRail()

    this.errorBanner.hidden = true

    this.closeBtn = h('button', 'st-close-btn')
    this.closeBtn.type = 'button'
    this.closeBtn.title = 'Close Settings (Esc)'
    this.closeBtn.setAttribute('aria-label', 'Close Settings')
    this.closeBtn.append(svgIcon('close', 'st-ic-sm'))
    this.closeBtn.addEventListener('click', () => this.close())

    this.searchHost.hidden = true
    this.mainWrap.append(this.errorBanner, this.pageHost, this.searchHost)
    this.dialog.append(this.rail, this.mainWrap, this.preview.el, this.closeBtn)
    this.backdrop.append(this.dialog)
    document.body.append(this.backdrop)
  }

  private buildRail(): void {
    const top = h('div', 'st-rail-top')
    const titleRow = h('div', 'st-rail-title-row')
    titleRow.append(h('div', 'st-rail-title', 'Settings'))
    top.append(titleRow)

    // Search + Modified filter pill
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
      this.syncModifiedPillState()
      this.updateSearchView()
      this.searchInput.focus()
    })

    this.searchInput.addEventListener('input', () => {
      this.searchQuery = this.searchInput.value.trim()
      this.searchClearBtn.hidden = !this.searchQuery
      if (!this.parsedSearch().modifiedOnly) this.recentlyReverted.clear()
      this.syncModifiedPillState()
      this.updateSearchView()
    })
    searchWrap.append(this.searchInput, this.searchClearBtn)

    const filterRow = h('div', 'st-rail-filter-row')
    this.modifiedPill = h('button', 'st-mod-pill', 'Modified')
    this.modifiedPill.type = 'button'
    this.modifiedPill.setAttribute('aria-pressed', 'false')
    this.modifiedPill.title = 'Show settings modified from defaults (or type @modified in Search)'
    this.modifiedPill.addEventListener('click', () => {
      const parsed = this.parsedSearch()
      if (parsed.modifiedOnly) {
        this.modifiedOnly = false
        if (parsed.hasToken) {
          this.searchQuery = parsed.textQuery
          this.searchInput.value = parsed.textQuery
          this.searchClearBtn.hidden = !this.searchQuery
        }
        this.recentlyReverted.clear()
      } else {
        this.modifiedOnly = true
      }
      this.syncModifiedPillState()
      this.updateSearchView()
    })
    filterRow.append(this.modifiedPill)
    top.append(searchWrap, filterRow)

    // Scope-grouped Navigation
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

    // 1. Application
    const appGroup = addGroup('Application')
    addItem(appGroup, 'general', 'General', 'settings')
    addItem(appGroup, 'appearance', 'Appearance', 'sparkle')
    addItem(appGroup, 'schemes', 'Color Schemes', 'palette')
    addItem(appGroup, 'keys', 'Keyboard Shortcuts', 'keyboard')

    // 2. Terminal
    const termGroup = addGroup('Terminal')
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
    addItem(termGroup, 'shell', 'Shell Environment', 'terminal')

    // 3. Workspace
    const wsGroup = addGroup('Workspace')
    addItem(wsGroup, 'editor', 'Editor', 'fileMd')
    addItem(wsGroup, 'files', 'Files & Source Control', 'folder')

    // 4. Extensions & Integrations
    const extGroup = addGroup('Extensions & Integrations')
    const packsBtn = addItem(extGroup, 'packs', 'Extensions', 'package')
    this.packsNavBadge.hidden = true
    packsBtn.append(this.packsNavBadge)
    addItem(extGroup, 'integrations', 'Integrations', 'plug')

    // Footer Actions
    const footer = h('div', 'st-rail-foot')
    const jsonBtn = h('button', 'st-rail-foot-btn')
    jsonBtn.type = 'button'
    jsonBtn.append(svgIcon('code', 'st-ic-sm'), h('span', '', 'Open settings.json'))
    jsonBtn.addEventListener('click', () => {
      const file = this.state().file
      if (!this.standalone) this.close()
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

  private syncModifiedPillState(): void {
    const active = this.parsedSearch().modifiedOnly
    this.modifiedPill.classList.toggle('active', active)
    this.modifiedPill.setAttribute('aria-pressed', String(active))
  }

  private bindGlobalEvents(): void {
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
        if (document.querySelector('.modal-dialog-backdrop, .ctx-menu')) return
        if (this.activePopoverClose) {
          e.preventDefault()
          e.stopPropagation()
          const anchor = this.activePopoverAnchor
          this.activePopoverClose()
          anchor?.focus()
          return
        }
        if (this.mountedPage === 'packs' && this.packsPage?.closeOpenDrawer()) {
          e.preventDefault()
          e.stopPropagation()
          return
        }
        if (this.mountedPage === 'schemes' && this.paletteStudio?.closeOpenDrawer()) {
          e.preventDefault()
          e.stopPropagation()
          return
        }
        if (this.isSearchOrModifiedActive()) {
          e.preventDefault()
          e.stopPropagation()
          this.clearSearchAndModified()
          this.updateSearchView()
          return
        }
        if (this.standalone) {
          const activeEl = document.activeElement as HTMLElement | null
          if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT')) {
            e.preventDefault()
            e.stopPropagation()
            activeEl.blur()
            return
          }
          e.preventDefault()
          e.stopPropagation()
          this.flushPendingWrites()
          api.win.close()
          return
        }
        e.preventDefault()
        e.stopPropagation()
        this.close()
        return
      }

      const chord = comboFromEvent(e)
      if (chord && !this.standalone) {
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

      if (e.key === 'Tab' && !this.standalone) {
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
        this.syncFromState(true)
      }
    })

    api.packs.onChanged(() => {
      this.cachedFonts = null
      this.fontsLoading = null
      if (!this.isOpen) return
      void api.packs
        .list()
        .then((packs) => this.applyLoadedPacks(packs))
        .catch(() => {})
    })
  }

  private clearSearchAndModified(): void {
    this.searchInput.value = ''
    this.searchQuery = ''
    this.searchClearBtn.hidden = true
    this.modifiedOnly = false
    this.recentlyReverted.clear()
    this.syncModifiedPillState()
  }

  private trapTabFocus(e: KeyboardEvent): void {
    const focusables = [
      ...this.dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
      )
    ].filter((el) => el.offsetParent !== null && !el.closest('[hidden]'))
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
    return this.standalone || !this.backdrop.hidden
  }

  /**
   * Mounts Settings directly as a full-bleed 100vw x 100vh standalone OS window
   * (no modal backdrop, no floating corner close button).
   */
  mountStandalone(initialPage?: string): void {
    this.standalone = true
    this.backdrop.classList.add('st-standalone', 'open')
    this.dialog.classList.add('st-standalone')
    document.body.classList.add('st-standalone-body')
    this.dialog.setAttribute('role', 'main')
    this.dialog.removeAttribute('aria-modal')
    this.closeBtn.hidden = true
    this.open(initialPage || this.page)
  }

  open(page?: string): void {
    const wasOpen = !this.backdrop.hidden
    if (!wasOpen && !this.standalone) {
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
      this.clearSearchAndModified()
    }

    this.backdrop.hidden = false
    if (this.standalone) {
      this.backdrop.classList.add('open')
    } else {
      requestAnimationFrame(() => this.backdrop.classList.add('open'))
    }

    this.syncRailProfiles()
    this.syncModifiedBadge()
    this.syncErrorBanner()
    this.mountPage(this.page, true)
    if (targetPackId) this.packsPage?.focusPack(targetPackId)
    this.updateSearchView()

    if (!wasOpen && !this.standalone) {
      this.searchInput.focus()
    }

    // Load async status in background without blocking initial paint
    const hadDefTerm = Boolean(this.defaultTerminal?.available && this.defaultTerminal?.supported)
    void Promise.all([
      api.updates.get().catch(() => null),
      api.platform === 'win32' ? api.defaultTerminal.get().catch(() => null) : Promise.resolve(null),
      api.packs.list().catch(() => null)
    ]).then(([u, dt, packs]) => {
      if (u) this.updateState = u
      if (dt) this.defaultTerminal = dt
      if (packs) this.applyLoadedPacks(packs)
      if (this.isOpen && this.mountedPage === 'general') {
        const nowDefTerm = Boolean(this.defaultTerminal?.available && this.defaultTerminal?.supported)
        if (nowDefTerm !== hadDefTerm) this.mountPage('general', true)
        else this.syncFromState(true)
      }
    })
  }

  close(): void {
    this.flushPendingWrites()
    this.activePopoverClose?.()
    this.recordingActionId = null
    this.previewSchemeOverride = null
    this.previewPaletteOverride = null
    if (this.standalone || this.backdrop.hidden) return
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

  private applyLoadedPacks(packs: PackStatus[]): void {
    this.installedPacks = packs
    this.syncPacksNavBadge(packs)
  }

  private resolvePageId(raw: string): string {
    if (raw.startsWith('profile:')) {
      const id = raw.slice(8)
      if (this.state().profiles.some((p) => p.id === id)) return raw
      return 'defaults'
    }
    return PAGE_ALIASES[raw.toLowerCase()] ?? 'general'
  }

  private navigate(pageId: string): void {
    this.flushPendingWrites()
    this.activePopoverClose?.()
    this.recordingActionId = null
    this.previewSchemeOverride = null
    this.previewPaletteOverride = null

    if (this.isSearchOrModifiedActive()) {
      this.clearSearchAndModified()
      this.searchHost.hidden = true
      this.pageHost.hidden = false
    }

    this.page = pageId
    this.mountPage(pageId, false)
    this.pageHost.scrollTop = 0
  }

  private navigateTo(pageId: string, settingPath?: string): void {
    if (pageId === 'keys' && settingPath?.startsWith('keys.')) {
      this.keyFilter = ''
    }
    this.navigate(pageId)
    if (pageId === 'keys' && settingPath?.startsWith('keys.')) {
      if (this.keyFilterInput) this.keyFilterInput.value = ''
      this.applyKeyFilter()
    }
    if (pageId === 'packs' && settingPath && PACK_SOURCES_PATHS.has(settingPath)) {
      this.packsPage?.openSourcesDrawer()
    }
    if (!settingPath) return
    requestAnimationFrame(() => {
      let target = this.pageHost.querySelector<HTMLElement>(`[data-setting-path="${CSS.escape(settingPath)}"]`)
      if (target && target.offsetParent === null) {
        // If navigating to a conditional background setting while Background Source is None/other, highlight Background Source.
        const bgMatch = /^(.+\.background)\./.exec(settingPath)
        if (bgMatch) {
          target =
            this.pageHost.querySelector<HTMLElement>(`[data-setting-path="${CSS.escape(`${bgMatch[1]}.mode`)}"]`) ??
            target
        }
      }
      if (!target) return
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      target.classList.remove('st-row-flash')
      void target.offsetWidth
      target.classList.add('st-row-flash')
      window.setTimeout(() => target?.classList.remove('st-row-flash'), 1700)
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
      this.packsNavBadge.title = `${installed.length} extension${installed.length === 1 ? '' : 's'} installed`
    } else {
      this.packsNavBadge.hidden = true
      this.packsNavBadge.textContent = ''
      this.packsNavBadge.title = ''
    }
  }

  private syncNavActive(): void {
    const active = this.isSearchOrModifiedActive() ? '' : this.page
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
    const defId = st.effective.general.defaultProfile || ''
    const sig =
      `${activeId}|${defId}|` +
      st.profiles.map((p) => `${p.id}:${p.name}:${p.icon}:${p.accent}:${p.hidden ? 1 : 0}:${p.detected ? 1 : 0}`).join('|')
    if (sig === this.lastProfilesSig) return
    this.lastProfilesSig = sig

    this.profilesListEl.replaceChildren()

    // Pinned Defaults item at top of Profiles tree
    const defaultsBtn = h('button', 'st-nav-item st-nav-profile st-nav-profile-defaults')
    defaultsBtn.type = 'button'
    defaultsBtn.dataset.page = 'defaults'
    defaultsBtn.append(svgIcon('sliders', 'st-ic-sm'), h('span', 'st-nav-label', 'Defaults'))
    defaultsBtn.addEventListener('click', () => this.navigate('defaults'))
    this.profilesListEl.append(defaultsBtn)

    for (const p of st.profiles) {
      const pid = `profile:${p.id}`
      const btn = h('button', `st-nav-item st-nav-profile${p.hidden ? ' muted' : ''}`)
      btn.type = 'button'
      btn.dataset.page = pid

      const dot = h('span', 'st-prof-dot')
      dot.style.background = p.accent || '#2bb68b'
      btn.append(svgIcon(profileIconName(p.icon, p.shellKind), 'st-ic-sm'), h('span', 'st-nav-label', p.name))
      if (p.id === activeId && !this.standalone) {
        const badge = h('span', 'st-active-win-dot')
        badge.title = 'Active profile'
        btn.append(badge)
      }
      btn.append(dot)
      btn.addEventListener('click', () => this.navigate(pid))
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
        void this.openProfileRailMenu(p, e.clientX, e.clientY)
      })
      this.profilesListEl.append(btn)
    }

    const addBtn = h('button', 'st-nav-item st-nav-add-profile')
    addBtn.type = 'button'
    addBtn.append(svgIcon('plus', 'st-ic-sm'), h('span', 'st-nav-label', 'Add Profile'))
    addBtn.addEventListener('click', () => void this.createProfile())
    this.profilesListEl.append(addBtn)

    this.syncNavActive()
  }

  private async openProfileRailMenu(profile: Profile, x: number, y: number): Promise<void> {
    const st = this.state()
    const isDefault = st.effective.general.defaultProfile === profile.id
    const roleLabel = api.platform !== 'win32' || profile.shellKind === 'wsl' ? 'Root' : 'Administrator'
    const items: MenuItem[] = [
      { id: 'open-tab', label: 'Open New Tab', icon: 'terminal' },
      { id: 'run-admin', label: `Run as ${roleLabel}`, icon: 'shield' },
      { id: 'open-window', label: 'Open in New Window', icon: 'windowNew' },
      { separator: true },
      { id: 'set-default', label: 'Set as Default', icon: 'check', checked: isDefault },
      { id: 'duplicate', label: 'Duplicate', icon: 'copy' }
    ]
    if (!profile.detected) {
      items.push({ separator: true }, { id: 'delete', label: 'Delete', icon: 'trash', danger: true })
    }

    const choice = await api.menu(items, { x, y })
    if (!choice) return

    if (choice === 'open-tab') {
      if (this.onOpenTab) {
        this.onOpenTab(profile.id, false)
      } else {
        void api.win.openTabInMain(profile.id, { elevated: false }).catch((err) => {
          showToast('Could not open profile tab.', 'error', { detail: String(err) })
        })
      }
      showToast(`Opened ${profile.name} tab.`, 'info')
    } else if (choice === 'run-admin') {
      if (this.onOpenTab) {
        this.onOpenTab(profile.id, true)
      } else {
        void api.win.openTabInMain(profile.id, { elevated: true }).catch((err) => {
          showToast(`Could not launch profile as ${roleLabel}.`, 'error', { detail: String(err) })
        })
      }
    } else if (choice === 'open-window') {
      this.onOpenNewWindow(profile.id)
      showToast(`Opened ${profile.name} in a new window.`, 'info')
    } else if (choice === 'set-default') {
      this.setSetting(['general', 'defaultProfile'], isDefault ? '' : profile.id, 0)
      showToast(isDefault ? 'Cleared default shell profile.' : `Set "${profile.name}" as default shell.`, 'success')
    } else if (choice === 'duplicate') {
      const latest = this.state().profiles.find((p) => p.id === profile.id) ?? profile
      void this.createProfile(latest)
    } else if (choice === 'delete' && !profile.detected) {
      const res = await api.confirm(
        `Delete profile "${profile.name}"?`,
        'Its saved configuration will be removed. Open terminals keep running.',
        ['Delete Profile', 'Cancel']
      )
      if (res !== 0) return
      this.resetSetting(['profiles', profile.id])
      if (this.mountedPage === `profile:${profile.id}`) this.navigate('defaults')
      showToast(`Deleted profile "${profile.name}".`, 'info')
    }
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
    const openBtn = h('button', 'st-btn st-btn-sm', 'Open settings.json')
    openBtn.type = 'button'
    openBtn.addEventListener('click', () => {
      if (!this.standalone) this.close()
      this.onOpenFile(st.file)
    })
    this.errorBanner.append(openBtn)
  }

  private countModifiedPaths(): number {
    const st = this.effectiveStateWithDrafts()
    const user = st.user as Record<string, unknown>
    let count = 0

    for (const entry of this.searchIndex) {
      if (entry.virtual) continue
      if (this.isValueModified(st, entry.path)) count++
    }
    for (const p of st.profiles) {
      const userProf = (user.profiles as Record<string, Record<string, unknown>> | undefined)?.[p.id]
      if (!userProf) continue
      for (const leaf of flattenLeafPaths(userProf)) {
        if (this.isValueModified(st, ['profiles', p.id, ...leaf])) count++
      }
    }
    const langOverrides = ((user.packs as Record<string, unknown> | undefined)?.languageBinOverrides ?? {}) as Record<
      string,
      unknown
    >
    for (const cmd of Object.keys(langOverrides)) {
      if (this.isValueModified(st, ['packs', 'languageBinOverrides', cmd])) count++
    }

    const userSchemes = (user.schemes ?? {}) as Record<string, unknown>
    count += Object.keys(userSchemes).length

    const userKeys = (user.keys ?? {}) as Record<string, unknown>
    for (const id of Object.keys(userKeys)) {
      if (this.isValueModified(st, ['keys', id])) count++
    }

    return count
  }

  private syncModifiedBadge(): void {
    const count = this.countModifiedPaths()
    this.modifiedPill.replaceChildren(h('span', '', 'Modified'))
    if (count > 0) {
      this.modifiedPill.append(h('span', 'st-mod-count', String(count)))
    }
  }

  private computeSyncSignature(st: SettingsState): string {
    return JSON.stringify([
      st.user,
      st.error ?? '',
      st.profiles.map((p) => `${p.id}:${p.name}:${p.icon}:${p.accent}:${p.hidden ? 1 : 0}`),
      this.mountedPage,
      this.pendingWrites.size,
      this.updateState
        ? `${this.updateState.status}:${Math.round(this.updateState.progress * 100)}:${this.updateState.availableVersion ?? ''}:${this.updateState.autoEnabled ? 1 : 0}:${this.updateState.error ?? ''}`
        : '',
      this.defaultTerminal ? `${this.defaultTerminal.available ? 1 : 0}:${this.defaultTerminal.supported ? 1 : 0}:${this.defaultTerminal.enabled ? 1 : 0}:${this.defaultTerminal.error ?? ''}` : '',
      this.searchQuery,
      this.modifiedOnly ? 1 : 0,
      this.recentlyReverted.size,
      this.profileFilterMode
    ])
  }

  private syncFromState(force = false): void {
    const st = this.effectiveStateWithDrafts()
    const sig = this.computeSyncSignature(st)
    if (!force && sig === this.lastSyncedSig) return
    this.lastSyncedSig = sig

    this.syncErrorBanner()
    this.syncRailProfiles()
    this.syncModifiedBadge()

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

    if (this.isSearchOrModifiedActive()) {
      this.renderSearchResults()
    }

    this.updatePreview()
  }

  // ---- Write & Reset Pipeline (Default-Equal Pruning + Live Preview) ----

  private setSetting(path: Path, value: unknown, debounceMs = 0): void {
    const key = pathKey(path)
    const existing = this.pendingWrites.get(key)
    if (existing) window.clearTimeout(existing.timer)

    const { value: defaultVal } = this.inheritedDefaultAt(this.effectiveStateWithDrafts(), path)
    const matchesDefault = defaultVal !== undefined && deepEqual(value, defaultVal)

    if (!matchesDefault) {
      this.inFlightResets.delete(key)
      this.recentlyReverted.delete(key)
    }

    if (debounceMs > 0) {
      const timer = window.setTimeout(() => {
        this.pendingWrites.delete(key)
        if (matchesDefault) void this.commitReset(path)
        else void this.commitSetting(path, value)
      }, debounceMs)
      this.pendingWrites.set(key, { path, value, isDefault: matchesDefault, timer })
      this.syncIndicatorsForDrafts()
      this.updatePreview()
      return
    }

    this.pendingWrites.delete(key)
    if (matchesDefault) {
      void this.commitReset(path)
    } else {
      void this.commitSetting(path, value)
    }
  }

  private syncIndicatorsForDrafts(): void {
    const st = this.effectiveStateWithDrafts()
    this.syncModifiedBadge()
    for (const b of this.bindings) {
      b.sync(st)
    }
    for (const hook of this.pageSyncHooks) {
      hook(st)
    }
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

  private async commitReset(path: Path): Promise<void> {
    const key = pathKey(path)
    try {
      const next = await api.settings.reset(path)
      this.inFlightResets.delete(key)
      const rec = this.recentlyReverted.get(key)
      if (rec) rec.pending = false
      this.localState = next
      if (this.isOpen) this.syncFromState()
    } catch (err) {
      this.inFlightResets.delete(key)
      this.recentlyReverted.delete(key)
      if (this.isOpen && this.isSearchOrModifiedActive()) this.renderSearchResults()
      showToast('Could not reset setting.', 'error', { detail: String(err) })
    }
  }

  private resetSetting(path: Path): void {
    const key = pathKey(path)
    const existing = this.pendingWrites.get(key)
    if (existing) {
      window.clearTimeout(existing.timer)
      this.pendingWrites.delete(key)
    }
    void this.commitReset(path)
  }

  private flushPendingWrites(): void {
    for (const [key, entry] of this.pendingWrites) {
      window.clearTimeout(entry.timer)
      this.pendingWrites.delete(key)
      if (entry.isDefault) void this.commitReset(entry.path)
      else void this.commitSetting(entry.path, entry.value)
    }
  }

  private updatePreview(): void {
    const st = this.effectiveStateWithDrafts()
    const show =
      !this.isSearchOrModifiedActive() &&
      (PREVIEW_PAGES.has(this.mountedPage) || this.mountedPage.startsWith('profile:'))
    this.preview.setVisible(show)
    this.dialog.classList.toggle('has-preview', show)
    if (!show) return

    let profile: Profile | null = null
    if (this.mountedPage.startsWith('profile:')) {
      const pid = this.mountedPage.slice(8)
      profile = st.profiles.find((p) => p.id === pid) ?? null
    } else if (this.mountedPage === 'appearance') {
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
    if (this.mountedPage !== pageId) {
      this.profileFilterMode = 'all'
    }
    this.mountedPage = pageId
    this.bindings = []
    this.pageSyncHooks = []
    this.keyFilterInput = null
    this.keyRowHandles.clear()
    this.keyScopeGroups.clear()
    this.pageHost.replaceChildren()
    this.pageHost.classList.toggle('st-canvas-fullbleed', pageId === 'packs')
    this.syncNavActive()

    this.preview.resetUserPin()
    if (pageId === 'editor') {
      this.preview.suggestMode('markdown')
    } else if (pageId === 'appearance' || pageId === 'defaults' || pageId.startsWith('profile:') || pageId === 'schemes') {
      this.preview.suggestMode('terminal')
    }

    if (pageId === 'general') this.buildGeneralPage()
    else if (pageId === 'appearance') this.buildAppearancePage()
    else if (pageId === 'schemes') this.mountPaletteStudio()
    else if (pageId === 'keys') this.buildKeyboardPage()
    else if (pageId === 'defaults') this.buildDefaultsPage()
    else if (pageId.startsWith('profile:')) this.buildProfilePage(pageId.slice(8))
    else if (pageId === 'shell') this.buildShellEnvironmentPage()
    else if (pageId === 'editor') this.buildEditorPage()
    else if (pageId === 'files') this.buildFilesPage()
    else if (pageId === 'packs') this.mountPacksPage()
    else if (pageId === 'integrations') this.mountIntegrationsPage()
    else this.buildGeneralPage()

    this.syncFromState(true)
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
        resetSetting: (path) => this.resetSetting(path),
        isModified: (path) => this.isValueModified(this.effectiveStateWithDrafts(), path),
        onNavigate: (pageId, settingPath) => this.navigateTo(pageId, settingPath),
        onOpenNewWindow: (profileId) => this.onOpenNewWindow(profileId),
        onPacksLoaded: (packs) => this.applyLoadedPacks(packs),
        onPacksChanged: () => {
          this.cachedFonts = null
          this.fontsLoading = null
          window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
          void api.settings.get().then((s) => {
            this.localState = s
            if (this.isOpen) this.syncFromState(true)
          })
          void api.packs
            .list()
            .then((packs) => this.applyLoadedPacks(packs))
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
        isModified: (path) => this.isValueModified(this.effectiveStateWithDrafts(), path),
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
        showToast('No Windows Terminal color schemes were found on this machine.', 'info', {
          detail: 'You can import a JSON, .itermcolors, or Ghostty color scheme from Color Schemes.',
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
        action: { label: 'View Color Schemes', run: () => this.navigate('schemes') }
      })
    } catch (err) {
      showToast('Could not import from Windows Terminal.', 'error', { detail: String(err) })
    }
  }

  // ---- Form Primitives (Value-Comparing Modified State) ----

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
      const profileId = path[1]
      const rest = path.slice(2)
      const topKey = rest[0]
      if (topKey && TERMINAL_SETTING_KEY_SET.has(topKey)) {
        const userPd = (st.user.profileDefaults as Record<string, unknown> | undefined) ?? {}
        const prof = st.profiles.find((p) => p.id === profileId)
        if (rest.length === 1 && topKey === 'colorScheme' && !Object.prototype.hasOwnProperty.call(userPd, 'colorScheme') && prof) {
          const shellDef = defaultSchemeForShell(prof.shellKind)
          const src =
            shellDef !== st.effective.profileDefaults.colorScheme
              ? `${shellKindDisplayName(prof.shellKind)} defaults`
              : 'Defaults'
          return { source: src, value: shellDef }
        }
        if (rest.length === 1 && topKey === 'cursorStyle' && !Object.prototype.hasOwnProperty.call(userPd, 'cursorStyle') && prof) {
          const shellDef = defaultCursorForShell(prof.shellKind)
          const src =
            shellDef !== st.effective.profileDefaults.cursorStyle
              ? `${shellKindDisplayName(prof.shellKind)} defaults`
              : 'Defaults'
          return { source: src, value: shellDef }
        }
        const defVal = getPath(st.effective.profileDefaults, rest)
        if (defVal !== undefined) return { source: 'Defaults', value: defVal }
      }
      if (rest.length === 1) {
        if (topKey === 'command' || topKey === 'startIn') return { source: 'profile default', value: '' }
        if (topKey === 'args') return { source: 'profile default', value: [] }
        if (topKey === 'hidden') return { source: 'profile default', value: false }
        if (topKey === 'env') return { source: 'profile default', value: {} }
      }
      return { source: 'profile default', value: undefined }
    }
    if (path[0] === 'packs' && path[1] === 'languageBinOverrides' && path.length === 3) {
      return { source: 'default', value: '' }
    }
    const def = getPath(DEFAULT_SETTINGS, path)
    if (def !== undefined) return { source: 'default', value: def }
    return { source: 'default', value: undefined }
  }

  /**
   * True only when the user layer has an override whose effective value actually
   * differs from the true default (never stuck true after returning to default,
   * and never false-positive on untouched detected per-shell defaults).
   */
  private isValueModified(st: SettingsState, path: Path): boolean {
    if (path[0] === '_action') return false
    if (getPath(st.user, path) === undefined) return false

    if (path[0] === 'keys' && path.length === 2) {
      const id = path[1]
      const act = this.keymap.get(id)
      const userVal = (st.user.keys as Record<string, string[] | undefined> | undefined)?.[id]
      if (userVal === undefined) return false
      if (!act) return true
      const curNorm = userVal.map(normalizeChord)
      const defNorm = act.keys.map(normalizeChord)
      return !deepEqual(curNorm, defNorm)
    }

    if (path[0] === 'schemes' && path.length === 2) {
      return true
    }

    const { value: defaultVal } = this.inheritedDefaultAt(st, path)
    if (defaultVal !== undefined) {
      const curVal = this.valueAt(st, path)
      return !deepEqual(curVal, defaultVal)
    }

    return true
  }

  private createFieldShell(
    parent: HTMLElement,
    path: Path,
    label: string,
    opts?: {
      hint?: string
      showInheritedPill?: boolean
      formatDefault?: (v: unknown, st: SettingsState) => string
      onReset?: () => void
    }
  ): {
    row: HTMLElement
    ctrlSlot: HTMLElement
    hintEl: HTMLElement | null
    syncIndicator: (st: SettingsState) => void
  } {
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

    const inheritedPill = h('span', 'st-inherited-pill', 'Inherited from Defaults')
    inheritedPill.hidden = true

    titleLine.append(lbl, modDot, inheritedPill)
    text.append(titleLine)
    let hintEl: HTMLElement | null = null
    if (opts?.hint) {
      hintEl = h('div', 'st-row-hint', opts.hint)
      text.append(hintEl)
    }

    const right = h('div', 'st-row-right')
    const ctrlSlot = h('div', 'st-row-ctrl')
    ctrlSlot.dataset.inputId = inputId

    const resetBtn = h('button', 'st-reset-btn')
    resetBtn.type = 'button'
    resetBtn.setAttribute('aria-label', `Reset ${label}`)
    resetBtn.append(svgIcon('undo', 'st-ic-xs'))
    resetBtn.addEventListener('click', () => {
      if (opts?.onReset) opts.onReset()
      else this.resetSetting(path)
    })

    right.append(ctrlSlot, resetBtn)
    row.append(text, right)
    parent.append(row)

    const syncIndicator = (st: SettingsState) => {
      const ov = this.isValueModified(st, path)
      modDot.hidden = !ov
      resetBtn.classList.toggle('visible', ov)
      resetBtn.disabled = !ov
      const { source, value } = this.inheritedDefaultAt(st, path)
      if (opts?.showInheritedPill) {
        inheritedPill.hidden = ov
        inheritedPill.textContent = `Inherited from ${source}`
      }
      const formatted = opts?.formatDefault ? opts.formatDefault(value, st) : formatValueShort(value)
      resetBtn.title = formatted ? `Reset to ${source} (${formatted})` : `Reset to ${source}`
    }

    return { row, ctrlSlot, hintEl, syncIndicator }
  }

  private addToggle(
    parent: HTMLElement,
    path: Path,
    label: string,
    opts?: {
      hint?: string
      showInheritedPill?: boolean
      disabledWhen?: (st: SettingsState) => boolean
      disabledHint?: string
    }
  ): void {
    const { row, ctrlSlot, hintEl, syncIndicator } = this.createFieldShell(parent, path, label, {
      hint: opts?.hint,
      showInheritedPill: opts?.showInheritedPill,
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
        const disabled = opts?.disabledWhen ? opts.disabledWhen(st) : false
        input.disabled = disabled
        row.classList.toggle('disabled', disabled)
        if (hintEl && opts?.disabledHint) {
          hintEl.textContent = disabled ? opts.disabledHint : (opts.hint ?? '')
        }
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
    opts?: { hint?: string; showInheritedPill?: boolean; onChange?: (val: T) => void }
  ): void {
    const labelMap = new Map<string, string>(options.map(([v, l]) => [String(v), l]))
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, {
      hint: opts?.hint,
      showInheritedPill: opts?.showInheritedPill,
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
        if (opts?.onChange) opts.onChange(val)
        else this.setSetting(path, val, 0)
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
      onValueChange?: (n: number, debounceMs: number) => void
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
      if (spec.onValueChange) spec.onValueChange(n, 120)
      else this.setSetting(path, n, 120)
    })
    slider.addEventListener('change', () => {
      const n = Number(slider.value)
      applyVisual(n)
      if (spec.onValueChange) spec.onValueChange(n, 0)
      else this.setSetting(path, n, 0)
    })

    wrap.append(slider, readout)
    ctrlSlot.append(wrap)

    this.bindings.push({
      path,
      sync: (st) => {
        const raw = Number(this.valueAt(st, path))
        const n = Number.isFinite(raw) ? Math.max(spec.min, Math.min(spec.max, raw)) : spec.min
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
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, {
      hint: opts?.hint,
      showInheritedPill: opts?.showInheritedPill,
      formatDefault: (v, st) => {
        const list = typeof choices === 'function' ? choices(st) : choices
        const found = list.find(([val]) => String(val) === String(v ?? ''))
        return found ? found[1] : String(v ?? '')
      }
    })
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
      if (!deepEqual(out, cur)) {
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
    opts?: {
      hint?: string
      allowEmpty?: boolean
      showInheritedPill?: boolean
      showPresets?: boolean
      onValueChange?: (hex: string, debounceMs: number) => void
    }
  ): void {
    const { ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, opts)
    const wrap = h('div', 'st-swatch-picker')
    const swatchBtns = new Map<string, HTMLButtonElement>()
    const commitColor = (hex: string, debounceMs: number) => {
      if (opts?.onValueChange) opts.onValueChange(hex, debounceMs)
      else this.setSetting(path, hex, debounceMs)
    }

    if (opts?.showPresets !== false) {
      for (const hex of ACCENT_PRESETS) {
        const b = h('button', 'st-accent-dot')
        b.type = 'button'
        b.style.background = hex
        b.title = hex
        b.setAttribute('aria-label', `Color ${hex}`)
        b.addEventListener('click', () => commitColor(hex, 0))
        swatchBtns.set(hex.toLowerCase(), b)
        wrap.append(b)
      }
    }

    const customLbl = h('label', 'st-accent-custom')
    customLbl.title = 'Custom color'
    const native = h('input', 'st-color-native')
    native.type = 'color'
    native.setAttribute('aria-label', `${label} custom color`)
    customLbl.append(native)

    const hexInput = h('input', 'st-input st-input-hex')
    hexInput.type = 'text'
    hexInput.placeholder = opts?.allowEmpty ? 'Default' : '#2bb68b'
    hexInput.spellcheck = false
    hexInput.setAttribute('aria-label', `${label} hex`)

    native.addEventListener('input', () => {
      hexInput.value = native.value
      customLbl.style.background = native.value
      commitColor(native.value, 120)
    })
    native.addEventListener('change', () => {
      commitColor(native.value, 0)
    })
    hexInput.addEventListener('change', () => {
      const v = hexInput.value.trim()
      if (!v && opts?.allowEmpty) {
        commitColor('', 0)
        return
      }
      if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) {
        commitColor(v, 0)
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

  // ---- System Font Picker ----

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
      onSelectValue?: (val: string) => void
      onReset?: () => void
    }
  ): void {
    const { row, ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, label, {
      hint: opts?.hint,
      showInheritedPill: opts?.showInheritedPill,
      onReset: opts?.onReset
    })
    const trigger = h('button', 'st-font-trigger')
    trigger.type = 'button'
    trigger.id = ctrlSlot.dataset.inputId!
    const triggerLabel = h('span', 'st-font-trigger-label')
    trigger.append(triggerLabel, svgIcon('chevronDown', 'st-ic-xs'))

    trigger.addEventListener('click', () => {
      if (trigger.disabled) return
      this.openFontPopover(
        trigger,
        path,
        opts?.monospaceDefault ?? true,
        opts?.placeholder,
        opts?.onSelectValue
      )
    })

    ctrlSlot.append(trigger)

    this.bindings.push({
      path,
      sync: (st) => {
        const cur = String(this.valueAt(st, path) ?? '')
        const disabled = opts?.disabledWhen ? opts.disabledWhen(st) : false
        trigger.disabled = disabled
        row.classList.toggle('disabled', disabled)
        triggerLabel.textContent = cur || opts?.placeholder || 'System Default'
        triggerLabel.style.fontFamily = cur
          ? formatFontStackCss(cur, [opts?.monospaceDefault === false ? 'var(--font-ui)' : 'var(--font-mono)'])
          : ''
        syncIndicator(st)
      }
    })
  }

  private openFontPopover(
    anchor: HTMLElement,
    path: Path,
    monoDefault: boolean,
    placeholder?: string,
    onSelectValue?: (val: string) => void
  ): void {
    const wasSame = this.activePopoverAnchor === anchor && this.activePopoverClose != null
    this.activePopoverClose?.()
    if (wasSame) return

    const commitFont = (val: string) => {
      if (onSelectValue) onSelectValue(val)
      else this.setSetting(path, val, 0)
    }

    const pop = h('div', 'st-popover st-font-pop')
    pop.setAttribute('role', 'listbox')

    const head = h('div', 'st-font-pop-head')
    const search = h('input', 'st-input st-font-search')
    search.type = 'text'
    search.placeholder = 'Search fonts or type a name…'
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

    const dialogRect = this.dialog.getBoundingClientRect()
    const anchorRect = anchor.getBoundingClientRect()
    const popWidth = Math.max(300, anchorRect.width)
    const left = Math.max(12, Math.min(dialogRect.width - popWidth - 12, anchorRect.left - dialogRect.left))
    const spaceBelow = dialogRect.bottom - anchorRect.bottom
    const top =
      spaceBelow >= 300
        ? anchorRect.bottom - dialogRect.top + 4
        : Math.max(12, anchorRect.top - dialogRect.top - 312)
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
          commitFont('')
          close()
        })
        listEl.append(clearItem)
      }

      if (q && !filtered.some((f) => f.family.toLowerCase() === q)) {
        const customBtn = h('button', 'st-font-item custom')
        customBtn.type = 'button'
        customBtn.append(h('span', 'st-font-name', `Use "${search.value.trim()}"`), h('span', 'st-tag', 'Custom'))
        customBtn.addEventListener('click', () => {
          commitFont(search.value.trim())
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
        if (f.fromPack) badges.append(h('span', 'st-tag st-tag-accent', 'Extension'))
        if (f.weights?.length > 1) badges.append(h('span', 'st-font-weights', `${f.weights.length} wt`))
        item.append(badges)

        item.addEventListener('click', () => {
          commitFont(f.family)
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
        commitFont(search.value.trim())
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
    const { row, ctrlSlot, syncIndicator } = this.createFieldShell(parent, path, 'Fallback Fonts', {
      hint: 'Searched in order for icons, CJK glyphs, and missing characters.',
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
    quickRow.hidden = true
    const quickChips = new Map<string, HTMLButtonElement>()
    let installedQuickLoaded = false

    const syncQuickChipStates = (list: string[]) => {
      const lowerSet = new Set(list.map((x) => x.toLowerCase()))
      for (const [k, btn] of quickChips) {
        const present = lowerSet.has(k)
        btn.disabled = present
        btn.classList.toggle('added', present)
      }
    }

    void this.loadSystemFonts().then((fonts) => {
      if (installedQuickLoaded || !document.body.contains(quickRow)) return
      installedQuickLoaded = true
      const candidates = fonts
        .filter((f) => f.fromPack || f.monospaced)
        .sort((a, b) => {
          const aScore = (a.fromPack ? 4 : 0) + (/nerd|symbol|cascadia|jetbrains|maple|fira/i.test(a.family) ? 2 : 0)
          const bScore = (b.fromPack ? 4 : 0) + (/nerd|symbol|cascadia|jetbrains|maple|fira/i.test(b.family) ? 2 : 0)
          if (aScore !== bScore) return bScore - aScore
          return a.family.localeCompare(b.family)
        })
        .slice(0, 5)
      if (!candidates.length) return
      quickRow.hidden = false
      for (const f of candidates) {
        const chip = h('button', 'st-chip-btn', `+ ${f.family}`)
        chip.type = 'button'
        chip.addEventListener('click', () => {
          const cur = ((this.valueAt(this.state(), path) as string[]) ?? []).slice()
          if (!cur.some((x) => x.toLowerCase() === f.family.toLowerCase())) {
            cur.push(f.family)
            this.setSetting(path, cur, 0)
          }
        })
        quickChips.set(f.family.toLowerCase(), chip)
        quickRow.append(chip)
      }
      const curList = ((this.valueAt(this.state(), path) as string[]) ?? []).filter(Boolean)
      syncQuickChipStates(curList)
    })

    wrap.append(listEl, addRow, quickRow)
    ctrlSlot.append(wrap)

    let lastSig = ''
    this.bindings.push({
      path,
      sync: (st) => {
        const list = ((this.valueAt(st, path) as string[]) ?? []).filter(Boolean)
        syncQuickChipStates(list)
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
            moveUp.title = 'Move up'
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

  // ---- Background Controls (None | Gradient | Image) ----

  private addBackgroundControls(parent: HTMLElement, basePath: Path, showInheritedPill: boolean): void {
    const modePath = [...basePath, 'mode']
    this.addSegmented<BackgroundMode>(
      parent,
      modePath,
      'Background Source',
      [
        ['none', 'None'],
        ['gradient', 'Gradient'],
        ['image', 'Image']
      ],
      {
        hint: 'Optional gradient or image backdrop rendered behind terminal content.',
        showInheritedPill
      }
    )

    // --- Gradient Group ---
    const gradGroup = h('div', 'st-cond-group')
    gradGroup.dataset.condGroup = 'gradient'
    parent.append(gradGroup)

    const gradPresetPath = [...basePath, 'gradient']
    const { row: gradPresetRow, ctrlSlot: gradSlot, syncIndicator: syncGradInd } = this.createFieldShell(
      gradGroup,
      gradPresetPath,
      'Gradient Preset',
      {
        hint: 'Select a curated gradient or configure custom colors and angle below.',
        showInheritedPill,
        formatDefault: (v) => {
          const id = String(v ?? '')
          return BACKGROUND_GRADIENTS.find((g) => g.id === id)?.name ?? 'Custom'
        }
      }
    )
    gradPresetRow.classList.add('st-row-stack')

    const gradGrid = h('div', 'st-grad-grid')
    gradGrid.setAttribute('role', 'radiogroup')
    gradGrid.setAttribute('aria-label', 'Gradient Preset')
    const gradCards = new Map<string, HTMLButtonElement>()

    for (const preset of BACKGROUND_GRADIENTS) {
      const btn = h('button', 'st-grad-card')
      btn.type = 'button'
      btn.setAttribute('role', 'radio')
      const swatch = h('div', 'st-grad-preview')
      const stops = preset.via ? `${preset.from}, ${preset.via}, ${preset.to}` : `${preset.from}, ${preset.to}`
      swatch.style.backgroundImage = `linear-gradient(${preset.angle}deg, ${stops})`
      btn.append(swatch, h('span', 'st-grad-label', preset.name))
      btn.addEventListener('click', () => {
        this.setSetting(gradPresetPath, preset.id, 0)
        this.resetSetting([...basePath, 'gradientFrom'])
        this.resetSetting([...basePath, 'gradientTo'])
        this.resetSetting([...basePath, 'gradientAngle'])
      })
      gradCards.set(preset.id, btn)
      gradGrid.append(btn)
    }

    const customBtn = h('button', 'st-grad-card st-grad-card-custom')
    customBtn.type = 'button'
    customBtn.setAttribute('role', 'radio')
    const customSwatch = h('div', 'st-grad-preview')
    customBtn.append(customSwatch, h('span', 'st-grad-label', 'Custom'))
    customBtn.addEventListener('click', () => {
      this.setSetting(gradPresetPath, '', 0)
    })
    gradCards.set('', customBtn)
    gradGrid.append(customBtn)
    gradSlot.append(gradGrid)

    this.bindings.push({
      path: gradPresetPath,
      sync: (st) => {
        const curId = String(this.valueAt(st, gradPresetPath) ?? '')
        const from = String(this.valueAt(st, [...basePath, 'gradientFrom']) ?? '#141b2d')
        const to = String(this.valueAt(st, [...basePath, 'gradientTo']) ?? '#1b2a38')
        const angle = Number(this.valueAt(st, [...basePath, 'gradientAngle']) ?? 135)
        customSwatch.style.backgroundImage = `linear-gradient(${angle}deg, ${from}, ${to})`
        const matched = BACKGROUND_GRADIENTS.some((g) => g.id === curId) ? curId : ''
        for (const [id, b] of gradCards) {
          const active = id === matched
          b.classList.toggle('active', active)
          b.setAttribute('aria-checked', String(active))
        }
        syncGradInd(st)
      }
    })

    const clearPresetOnManualEdit = () => {
      const curPreset = String(this.valueAt(this.effectiveStateWithDrafts(), gradPresetPath) ?? '')
      if (curPreset) this.setSetting(gradPresetPath, '', 0)
    }

    this.addColorSwatches(gradGroup, [...basePath, 'gradientFrom'], 'Start Color', {
      showPresets: false,
      showInheritedPill,
      onValueChange: (hex, ms) => {
        clearPresetOnManualEdit()
        this.setSetting([...basePath, 'gradientFrom'], hex, ms)
      }
    })
    this.addColorSwatches(gradGroup, [...basePath, 'gradientTo'], 'End Color', {
      showPresets: false,
      showInheritedPill,
      onValueChange: (hex, ms) => {
        clearPresetOnManualEdit()
        this.setSetting([...basePath, 'gradientTo'], hex, ms)
      }
    })
    this.addSlider(gradGroup, [...basePath, 'gradientAngle'], 'Angle', {
      min: 0,
      max: 360,
      step: 5,
      format: (v) => `${Math.round(v)}°`,
      showInheritedPill,
      onValueChange: (n, ms) => {
        clearPresetOnManualEdit()
        this.setSetting([...basePath, 'gradientAngle'], n, ms)
      }
    })
    this.addSlider(gradGroup, [...basePath, 'gradientOpacity'], 'Gradient Opacity', {
      min: 0.1,
      max: 1.0,
      step: 0.02,
      format: (v) => `${Math.round(v * 100)}%`,
      showInheritedPill
    })

    // --- Image Group ---
    const imgGroup = h('div', 'st-cond-group')
    imgGroup.dataset.condGroup = 'image'
    parent.append(imgGroup)

    const imgPath = [...basePath, 'image']
    const { ctrlSlot: imgSlot, syncIndicator: syncImgInd } = this.createFieldShell(imgGroup, imgPath, 'Background Image', {
      hint: 'PNG, JPEG, WebP, AVIF, GIF, or SVG displayed behind terminal content.',
      showInheritedPill
    })

    const imgWrap = h('div', 'st-bg-picker')
    const thumb = h('img', 'st-bg-thumb')
    thumb.alt = ''
    thumb.hidden = true
    thumb.addEventListener('error', () => {
      thumb.hidden = true
    })

    const imgInput = h('input', 'st-input')
    imgInput.type = 'text'
    imgInput.placeholder = 'None'
    imgInput.spellcheck = false
    imgInput.addEventListener('change', () => this.setSetting(imgPath, imgInput.value.trim(), 0))

    const browseBtn = h('button', 'st-btn st-btn-sm', 'Browse…')
    browseBtn.type = 'button'
    browseBtn.addEventListener('click', async () => {
      const picked = await api.workspace.pickFile([
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'svg'] }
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
        const url = val ? resolveBackgroundImageUrl(val) : null
        if (url) {
          if (thumb.dataset.src !== url) {
            thumb.dataset.src = url
            thumb.hidden = false
            thumb.src = url
          }
        } else {
          thumb.dataset.src = ''
          thumb.hidden = true
        }
        syncImgInd(st)
      }
    })

    this.addSelect(
      imgGroup,
      [...basePath, 'stretch'],
      'Fit Mode',
      [
        ['cover', 'Cover'],
        ['contain', 'Contain'],
        ['fill', 'Fill'],
        ['tile', 'Tile'],
        ['center', 'Center'],
        ['none', 'None']
      ] as [BackgroundStretch, string][],
      { showInheritedPill }
    )

    const alignPath = [...basePath, 'align']
    const { ctrlSlot: alignSlot, syncIndicator: syncAlignInd } = this.createFieldShell(
      imgGroup,
      alignPath,
      'Image Alignment',
      {
        showInheritedPill,
        formatDefault: (v) => ALIGN_POINTS.find(([k]) => k === v)?.[1] ?? String(v ?? '')
      }
    )
    const grid = h('div', 'st-align-grid')
    grid.setAttribute('role', 'radiogroup')
    grid.setAttribute('aria-label', 'Image Alignment')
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

    this.addSlider(imgGroup, [...basePath, 'opacity'], 'Image Opacity', {
      min: 0,
      max: 1,
      step: 0.02,
      format: (v) => `${Math.round(v * 100)}%`,
      showInheritedPill
    })

    this.addSlider(imgGroup, [...basePath, 'blur'], 'Image Blur', {
      min: 0,
      max: 32,
      step: 1,
      format: (v) => `${Math.round(v)} px`,
      showInheritedPill
    })

    this.addSlider(imgGroup, [...basePath, 'brightness'], 'Brightness', {
      min: 0.2,
      max: 1.5,
      step: 0.05,
      format: (v) => `${Math.round(v * 100)}%`,
      showInheritedPill
    })

    this.addSlider(imgGroup, [...basePath, 'saturation'], 'Saturation', {
      min: 0,
      max: 1.5,
      step: 0.05,
      format: (v) => `${Math.round(v * 100)}%`,
      showInheritedPill
    })

    this.addSlider(imgGroup, [...basePath, 'scrim'], 'Contrast Scrim', {
      min: 0,
      max: 0.85,
      step: 0.05,
      format: (v) => (v <= 0 ? 'Off' : `${Math.round(v * 100)}%`),
      hint: 'Tints the background image with the active color scheme to preserve text legibility.',
      showInheritedPill
    })

    this.pageSyncHooks.push((st) => {
      const mode = String(this.valueAt(st, modePath) ?? 'none') as BackgroundMode
      gradGroup.hidden = mode !== 'gradient'
      imgGroup.hidden = mode !== 'image'
    })
  }

  // ---- Key-Value Editor (with Modified Dot & Reset Support) ----

  private addKeyValueEditor(
    parent: HTMLElement,
    path: Path,
    opts: {
      title?: string
      hint?: string
      keyPlaceholder: string
      valPlaceholder: string
      validateKey: (k: string) => boolean
      keyError: string
    }
  ): HTMLElement {
    const block = h('div', 'st-kv-block')
    block.dataset.settingPath = path.join('.')

    let modDot: HTMLElement | null = null
    let resetBtn: HTMLButtonElement | null = null

    if (opts.title) {
      const subHead = h('div', 'st-sub-head')
      const left = h('div', 'st-row-text')
      const titleLine = h('div', 'st-row-title-line')
      modDot = h('span', 'st-mod-dot')
      modDot.title = 'Modified from default'
      modDot.hidden = true
      titleLine.append(h('span', 'st-row-title', opts.title), modDot)
      left.append(titleLine)
      if (opts.hint) left.append(h('div', 'st-row-hint', opts.hint))

      resetBtn = h('button', 'st-reset-btn')
      resetBtn.type = 'button'
      resetBtn.title = `Reset ${opts.title}`
      resetBtn.setAttribute('aria-label', `Reset ${opts.title}`)
      resetBtn.append(svgIcon('undo', 'st-ic-xs'))
      resetBtn.addEventListener('click', () => this.resetSetting(path))

      subHead.append(left, resetBtn)
      block.append(subHead)
    }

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
    block.append(wrap)
    parent.append(block)

    let lastSig = ''
    this.bindings.push({
      path,
      sync: (st) => {
        if (modDot && resetBtn) {
          const ov = this.isValueModified(st, path)
          modDot.hidden = !ov
          resetBtn.classList.toggle('visible', ov)
          resetBtn.disabled = !ov
        }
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
    return block
  }

  // ---- Page 1: General (Default Landing Page) ----

  private buildGeneralPage(): void {
    this.pageHeader(
      'General',
      api.platform === 'win32'
        ? 'Startup behavior, Windows default terminal integration, and application updates.'
        : 'Startup behavior, session preferences, and application updates.'
    )

    // Card 1: Startup & Session
    const startupCard = this.card('Startup & Session')
    this.addSelect(
      startupCard,
      ['general', 'defaultProfile'],
      'Default Shell Profile',
      (st) => {
        const visible = st.profiles.filter((p) => !p.hidden)
        return [
          ['', visible[0] ? `First available (${visible[0].name})` : 'First available'],
          ...visible.map((p): [string, string] => [p.id, p.name])
        ]
      },
      { hint: 'Shell profile opened for new terminal tabs and windows.' }
    )
    this.addSegmented(
      startupCard,
      ['general', 'defaultLayout'],
      'Default Workspace Layout',
      [
        ['workspace', 'Workspace'],
        ['terminal', 'Terminal'],
        ['reader', 'Reader']
      ],
      { hint: 'Initial pane layout when opening a new window.' }
    )
    this.addToggle(startupCard, ['general', 'restoreSession'], 'Restore Previous Session', {
      hint: 'Reopens your previous workspace folders and tabs on startup.'
    })
    this.addToggle(startupCard, ['general', 'confirmClose'], 'Confirm Before Closing Active Terminals', {
      hint: 'Prompts before closing a window or tab with an active process.'
    })

    // Card 2: Windows Default Terminal (Win11 22H2+ only — both halves united!)
    const dt = this.defaultTerminal
    if (api.platform === 'win32' && dt?.available && dt.supported) {
      const dtCard = this.card('Windows Default Terminal')
      const row = h('div', 'st-row')
      row.dataset.settingPath = '_action.defaultTerminal'
      const text = h('div', 'st-row-text')
      const lbl = h('label', 'st-row-title', 'Set as Default Terminal Application')
      lbl.htmlFor = 'st-default-terminal'
      const hint = dt.terminalProxy
        ? 'Opens console applications launched from Start, Run, or shortcuts in Byndery.'
        : 'Opens console applications launched from Start, Run, or shortcuts in Byndery. Requires Windows Terminal to be installed for OS delegation.'
      text.append(lbl, h('div', 'st-row-hint', hint))

      const sw = h('input', 'st-switch')
      sw.type = 'checkbox'
      sw.id = 'st-default-terminal'
      sw.checked = dt.enabled
      sw.addEventListener('change', () => {
        const prev = this.defaultTerminal?.enabled ?? !sw.checked
        sw.disabled = true
        void api.defaultTerminal.set(sw.checked).then(
          (next) => {
            this.defaultTerminal = next
            sw.checked = next.enabled
            sw.disabled = !next.supported
            if (next.error) showToast(next.error, 'error')
            else showToast(next.enabled ? 'Default terminal enabled.' : 'Default terminal disabled.', 'success')
          },
          (err) => {
            sw.checked = prev
            sw.disabled = !(this.defaultTerminal?.supported ?? true)
            showToast('Could not update Windows Default Terminal setting.', 'error', { detail: String(err) })
          }
        )
      })
      row.append(text, sw)
      dtCard.append(row)
      if (dt.error) dtCard.append(h('div', 'st-row-hint st-warn-text st-card-pad', dt.error))

      this.addSegmented(
        dtCard,
        ['general', 'handoffWindowing'],
        'Console Launch Behavior',
        [
          ['newWindow', 'Open New Window'],
          ['reuseSameShell', 'Reuse Existing Window']
        ],
        { hint: 'Controls whether externally launched console applications open a new window or reuse an existing window.' }
      )
    }

    // Card 3: Application Updates
    const upCard = this.card('Application Updates')
    upCard.dataset.settingPath = '_action.updates'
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
        upHost.append(h('div', 'st-row-hint st-card-pad-all', 'Checking version…'))
        return
      }

      if (u.supportsAutoUpdate) {
        const autoRow = h('div', 'st-row')
        const text = h('div', 'st-row-text')
        const lbl = h('label', 'st-row-title', 'Automatic Updates')
        lbl.htmlFor = 'st-auto-update'
        text.append(lbl, h('div', 'st-row-hint', 'Downloads updates in the background and installs them on exit.'))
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
              showToast('Could not update automatic updates preference.', 'error', { detail: String(err) })
            })
        })
        autoRow.append(text, sw)
        upHost.append(autoRow)
      }

      let statusText = `Byndery v${u.currentVersion} is up to date.`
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
          u.installSupported ? (u.canInstall ? 'Install and Restart' : 'Download Update') : 'Open Release Page'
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

  // ---- Page 2: Appearance (Unified Appearance + Window Surface & Layout) ----

  private buildAppearancePage(): void {
    this.pageHeader('Appearance', 'Color mode, interface typography, window translucency, and tab bar layout.')

    // Card 1: Theme & Interface Typography
    const themeCard = this.card('Theme & Interface Typography')
    this.addSegmented(themeCard, ['general', 'theme'], 'Color Mode', [
      ['system', 'System'],
      ['light', 'Light'],
      ['dark', 'Dark']
    ])
    this.addColorSwatches(themeCard, ['general', 'accentColor'], 'Accent Color')
    this.addSegmented<UiFontMode>(
      themeCard,
      ['general', 'uiFont'],
      'Interface Font Style',
      [
        ['sans', 'System Sans'],
        ['serif', 'Serif'],
        ['mono', 'Monospace'],
        ['custom', 'Custom']
      ],
      { hint: 'Typeface style used for menus, sidebars, and dialogs.' }
    )
    this.addFontPicker(themeCard, ['general', 'uiFontFamily'], 'Custom Interface Font', {
      monospaceDefault: false,
      placeholder: 'Select a custom font…',
      hint: 'Applied when Interface Font Style is set to Custom. Choosing a font switches to Custom automatically.',
      onSelectValue: (val) => {
        const trimmed = val.trim()
        this.setSetting(['general', 'uiFontFamily'], trimmed, 0)
        if (trimmed) {
          this.setSetting(['general', 'uiFont'], 'custom', 0)
        } else if (this.state().effective.general.uiFont === 'custom') {
          this.setSetting(['general', 'uiFont'], 'sans', 0)
        }
      },
      onReset: () => {
        this.resetSetting(['general', 'uiFontFamily'])
        if (this.state().effective.general.uiFont === 'custom') {
          this.resetSetting(['general', 'uiFont'])
        }
      }
    })

    // Card 2: Window Surface & Translucency
    const surfCard = this.card('Window Surface & Translucency')

    const isWin = api.platform === 'win32'
    const isMac = api.platform === 'darwin'
    const isWin10 =
      isWin &&
      typeof api.sys.windowsBuild === 'number' &&
      api.sys.windowsBuild > 0 &&
      api.sys.windowsBuild < 22000

    if (isWin || isMac) {
      // Glass Preset Quick Selector
      const presetRow = h('div', 'st-row st-row-stack')
      presetRow.dataset.settingPath = 'window.glassPreset'
      const presetText = h('div', 'st-row-text')
      presetText.append(
        h('div', 'st-row-title', 'Glass Preset'),
        h('div', 'st-row-hint', 'Applies coordinated window material, surface opacity, and edge highlight settings.')
      )

      const presetGrid = h('div', 'st-glass-grid')
      presetGrid.setAttribute('role', 'radiogroup')
      presetGrid.setAttribute('aria-label', 'Glass Preset')
      const presetBtns = new Map<GlassPreset['id'], HTMLButtonElement>()

      const resolvePresetMaterial = (preset: GlassPreset): WindowMaterial => {
        if (preset.id === 'solid') return 'solid'
        if (isMac) return 'vibrancy'
        return 'acrylic'
      }

      for (const preset of GLASS_PRESETS) {
        const btn = h('button', `st-glass-card preset-${preset.id}`)
        btn.type = 'button'
        btn.setAttribute('role', 'radio')
        btn.title = preset.description

        const swatch = h('div', 'st-glass-swatch')
        const layer = h('div', 'st-glass-swatch-surface')
        swatch.append(layer)

        const topLine = h('div', 'st-glass-top')
        topLine.append(
          h('span', 'st-glass-name', preset.name),
          h('span', 'st-glass-meta', `${Math.round(preset.opacity * 100)}%`)
        )
        btn.append(swatch, topLine)
        btn.addEventListener('click', () => {
          this.setSetting(['window', 'material'], resolvePresetMaterial(preset), 0)
          this.setSetting(['window', 'opacity'], preset.opacity, 0)
          this.setSetting(['window', 'glassSheen'], preset.glassSheen, 0)
        })
        presetBtns.set(preset.id, btn)
        presetGrid.append(btn)
      }

      presetRow.append(presetText, presetGrid)
      surfCard.append(presetRow)

      this.pageSyncHooks.push((st) => {
        const win = st.effective.window
        const isSolid = win.material === 'solid' && win.opacity >= 0.99
        for (const preset of GLASS_PRESETS) {
          const btn = presetBtns.get(preset.id)
          if (!btn) continue
          const active =
            preset.id === 'solid'
              ? isSolid
              : win.material !== 'solid' &&
                Math.abs(win.opacity - preset.opacity) <= 0.03 &&
                Boolean(win.glassSheen) === preset.glassSheen
          btn.classList.toggle('active', active)
          btn.setAttribute('aria-checked', String(active))
        }
      })

      const platformMaterials: [WindowMaterial, string][] = isWin
        ? isWin10
          ? [
              ['solid', 'Solid'],
              ['acrylic', 'Acrylic']
            ]
          : [
              ['solid', 'Solid'],
              ['mica', 'Mica'],
              ['tabbed', 'Mica Alt'],
              ['acrylic', 'Acrylic']
            ]
        : [
            ['solid', 'Solid'],
            ['vibrancy', 'Vibrancy']
          ]

      this.addSegmented(surfCard, ['window', 'material'], 'Window Material', platformMaterials, {
        hint: 'Native desktop backdrop rendered behind translucent window surfaces.'
      })

      this.addSlider(surfCard, ['window', 'opacity'], 'Surface Opacity', {
        min: 0.4,
        max: 1.0,
        step: 0.02,
        format: (v) => `${Math.round(v * 100)}%`,
        hint: 'Adjusts window surface translucency while keeping text and controls opaque.'
      })

      this.addToggle(surfCard, ['window', 'glassSheen'], 'Glass Edge Highlight', {
        hint: 'Adds a subtle top-edge highlight and layered depth to translucent surfaces.'
      })
    } else {
      const noteRow = h('div', 'st-row')
      const note = h('div', 'st-platform-note')
      note.append(
        svgIcon('info', 'st-ic-sm'),
        h(
          'div',
          'st-row-hint',
          'Native window backdrop materials and surface opacity are available on Windows and macOS. On Linux, window transparency is managed by your desktop compositor.'
        )
      )
      noteRow.append(note)
      surfCard.append(noteRow)
    }

    this.addSlider(surfCard, ['window', 'unfocusedDim'], 'Unfocused Window Dimming', {
      min: 0,
      max: 0.35,
      step: 0.01,
      format: (v) => (v <= 0 ? 'Off' : `${Math.round(v * 100)}%`),
      hint: 'Subtly dims the window when it does not have input focus.'
    })
    this.addToggle(surfCard, ['window', 'opaqueInAltScreen'], 'Opaque Full-Screen Terminal Applications', {
      hint: 'Uses an opaque background for full-screen terminal applications such as Vim and htop.'
    })

    // Card 3: Window Layout & Tab Bar
    const layoutCard = this.card('Window Layout & Tab Bar')
    this.addSegmented(layoutCard, ['window', 'tabBarDensity'], 'Tab Bar Density', [
      ['compact', 'Compact'],
      ['comfortable', 'Comfortable']
    ])
    this.addToggle(layoutCard, ['general', 'singleTabBarHide'], 'Hide Tab Bar With Single Tab', {
      hint: 'Hides the tab bar when only one terminal tab is open.'
    })
    this.addToggle(layoutCard, ['window', 'alwaysOnTop'], 'Always on Top', {
      hint: 'Keeps the window above other application windows.'
    })
  }

  // ---- Page: Editor ----

  private buildEditorPage(): void {
    this.pageHeader('Editor', 'Code editor typography, syntax linting, language servers, and Markdown preferences.')

    // Card 1: Code & Text
    const codeCard = this.card('Code & Text')
    this.addFontPicker(codeCard, ['editor', 'fontFamily'], 'Editor Font Family', { monospaceDefault: true })
    this.addSlider(codeCard, ['editor', 'fontSize'], 'Editor Font Size', {
      min: 10,
      max: 26,
      step: 1,
      format: (v) => `${Math.round(v)} px`
    })
    this.addSegmented(codeCard, ['editor', 'tabSize'], 'Tab Size', [
      [2, '2 Spaces'],
      [4, '4 Spaces'],
      [8, '8 Spaces']
    ])
    this.addToggle(codeCard, ['editor', 'wordWrap'], 'Word Wrap')
    this.addToggle(codeCard, ['editor', 'lineNumbers'], 'Line Numbers')
    this.addToggle(codeCard, ['editor', 'lintEnabled'], 'Built-in Syntax & Format Linting', {
      hint: 'Validates syntax and structure locally for code and configuration formats without external tools.'
    })
    this.addToggle(codeCard, ['editor', 'lintOnType'], 'Validate While Typing', {
      hint: 'Updates syntax diagnostics continuously while editing instead of waiting for save.',
      disabledWhen: (st) => !st.effective.editor.lintEnabled,
      disabledHint: 'Enable Built-in Syntax & Format Linting above to validate while typing.'
    })
    this.addToggle(codeCard, ['editor', 'lspEnabled'], 'Language Server Extensions', {
      hint: 'Enables cross-file diagnostics, hover documentation, completions, and go-to-definition from installed language extensions.'
    })
    this.addToggle(codeCard, ['editor', 'formatOnSave'], 'Format Supported Files on Save', {
      hint: 'Automatically formats supported source and configuration files when saving.'
    })
    this.addToggle(codeCard, ['editor', 'codeOutline'], 'Show Code Outline by Default', {
      hint: 'Opens the symbol outline panel automatically for code files.'
    })
    this.addToggle(codeCard, ['editor', 'autoReloadFollow'], 'Follow External File Modifications', {
      hint: 'Scrolls to updated lines when an external tool modifies an open file.'
    })

    // Card 2: Markdown
    const mdCard = this.card('Markdown')
    this.addSegmented(mdCard, ['editor', 'defaultMarkdownView'], 'Default View Mode', [
      ['visual', 'Visual'],
      ['split', 'Split'],
      ['source', 'Source']
    ])
    this.addSegmented(mdCard, ['editor', 'proseFont'], 'Document Font Style', [
      ['serif', 'Serif'],
      ['sans', 'Sans'],
      ['mono', 'Monospace']
    ])
    this.addFontPicker(mdCard, ['editor', 'proseFontFamily'], 'Custom Document Font', {
      monospaceDefault: false,
      placeholder: 'Use Document Font Style above'
    })
    this.addSlider(mdCard, ['editor', 'proseFontSize'], 'Document Font Size', {
      min: 12,
      max: 24,
      step: 1,
      format: (v) => `${Math.round(v)} px`
    })
    this.addSlider(mdCard, ['editor', 'proseLineHeight'], 'Document Line Height', {
      min: 1.2,
      max: 2.2,
      step: 0.04,
      format: (v) => v.toFixed(2)
    })
    this.addSegmented(mdCard, ['editor', 'proseMaxWidth'], 'Maximum Content Width', [
      [680, '680 px'],
      [820, '820 px'],
      [1040, '1040 px'],
      [0, 'Full']
    ])
    this.addText(mdCard, ['editor', 'markdownAssetDir'], 'Pasted Image Directory', {
      placeholder: './${doc}.assets',
      hint: 'Relative directory for pasted images. ${doc} expands to the document name.'
    })
    this.addToggle(mdCard, ['editor', 'markdownTypewriter'], 'Typewriter Scrolling', {
      hint: 'Keeps the active line vertically centered while typing.'
    })
    this.addToggle(mdCard, ['editor', 'markdownFocus'], 'Focus Mode', {
      hint: 'Dims surrounding paragraphs while editing the active block.'
    })
    this.addToggle(mdCard, ['editor', 'markdownOutline'], 'Show Document Outline', {
      hint: 'Displays the heading outline panel when opening Markdown documents.'
    })
    this.addToggle(mdCard, ['editor', 'markdownAlwaysDarkCode'], 'Always Use Dark Code Blocks', {
      hint: 'Renders fenced code blocks with a dark surface even in light color mode.'
    })
  }

  // ---- Page: Files & Source Control ----

  private buildFilesPage(): void {
    this.pageHeader(
      'Files & Source Control',
      'File Explorer behavior, Git source control integration, and local command history.'
    )

    // Card 1: File Explorer
    const filesCard = this.card('File Explorer')
    this.addToggle(filesCard, ['files', 'sync'], 'Follow Active Terminal Directory', {
      hint: "Automatically reveals the active terminal's working directory in the File Explorer."
    })
    this.addToggle(filesCard, ['files', 'showHidden'], 'Show Hidden Files', {
      hint: 'Displays dotfiles and hidden directories in the File Explorer.'
    })
    this.addToggle(filesCard, ['files', 'confirmDelete'], 'Confirm Before Deleting Files', {
      hint:
        api.platform === 'win32'
          ? 'Prompts for confirmation before moving files or folders to the Recycle Bin.'
          : 'Prompts for confirmation before moving files or folders to the Trash.'
    })

    // Card 2: Source Control (Git)
    const gitCard = this.card('Source Control (Git)')
    this.addSegmented(
      gitCard,
      ['git', 'autoFetchIntervalMinutes'],
      'Automatic Background Fetch',
      [
        [0, 'Off'],
        [5, 'Every 5 min'],
        [15, 'Every 15 min'],
        [30, 'Every 30 min']
      ],
      { hint: 'Periodically fetches remote changes for open Git repositories in the background.' }
    )
    this.addToggle(gitCard, ['git', 'confirmDiscard'], 'Confirm Before Discarding Changes', {
      hint: 'Prompts for confirmation before discarding unstaged modifications in Source Control.'
    })
    this.addSegmented<DiffLayoutPreference>(
      gitCard,
      ['git', 'defaultDiffLayout'],
      'Default Diff Layout',
      [
        ['auto', 'Automatic'],
        ['side-by-side', 'Side by Side'],
        ['unified', 'Inline']
      ],
      { hint: 'Preferred layout when opening file diffs from Source Control.' }
    )
    this.addToggle(gitCard, ['git', 'showGutterIndicators'], 'Show Git Gutter Indicators', {
      hint: 'Highlights added, modified, and removed lines in the editor gutter.'
    })

    // Card 3: Command History
    const memCard = this.card('Command History')
    this.addToggle(memCard, ['history', 'enabled'], 'Record Command History', {
      hint: 'Stores commands, exit codes, and durations locally for search.'
    })
    this.addToggle(memCard, ['history', 'captureOutput'], 'Capture Command Output', {
      hint: 'Stores recent command output alongside command history entries.'
    })
    this.addSlider(memCard, ['history', 'maxOutputMb'], 'Maximum Output Storage', {
      min: 64,
      max: 2048,
      step: 64,
      format: (v) => `${Math.round(v)} MB`
    })

    const clearRow = h('div', 'st-row')
    clearRow.dataset.settingPath = '_action.clearHistory'
    const clearText = h('div', 'st-row-text')
    clearText.append(
      h('div', 'st-row-title', 'Clear Command History'),
      h('div', 'st-row-hint', 'Permanently deletes recorded commands and captured output from this device.')
    )
    const clearBtn = h('button', 'st-btn st-btn-danger', 'Clear History…')
    clearBtn.type = 'button'
    clearBtn.addEventListener('click', async () => {
      const choice = await api.confirm(
        'Clear all command history?',
        'All recorded commands and captured output will be permanently deleted.',
        ['Clear History', 'Cancel']
      )
      if (choice !== 0) return
      await api.history.clear()
      showToast('Command history cleared.', 'info')
    })
    clearRow.append(clearText, clearBtn)
    memCard.append(clearRow)
  }

  // ---- Terminal Shared Fields (Defaults & Per-Profile Overrides) ----

  private buildTerminalFields(prefix: Path, isProfileOverride: boolean): void {
    const p = (k: string): Path => [...prefix, k]

    // Card 1: Typography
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
      hint: 'Renders ligatures such as ->, !==, and === when supported by the font.',
      showInheritedPill: isProfileOverride
    })

    // Card 2: Colors & Cursor
    const colorCard = this.card('Colors & Cursor')
    const schemeChoices = (st: SettingsState): [string, string][] =>
      allSchemes(st.effective.schemes).map((s) => [s.id, s.name])
    this.addSelect(colorCard, p('colorScheme'), 'Color Scheme', schemeChoices, { showInheritedPill: isProfileOverride })
    this.addSelect(
      colorCard,
      p('lightColorScheme'),
      'Light Mode Override',
      (st) => [['', 'Use Color Scheme Above'], ...schemeChoices(st)],
      { showInheritedPill: isProfileOverride }
    )
    this.addSelect(
      colorCard,
      p('darkColorScheme'),
      'Dark Mode Override',
      (st) => [['', 'Use Color Scheme Above'], ...schemeChoices(st)],
      { showInheritedPill: isProfileOverride }
    )

    const schemeRow = h('div', 'st-inline-link-row')
    const schemeBtn = h('button', 'st-btn st-btn-sm')
    schemeBtn.type = 'button'
    schemeBtn.append(svgIcon('palette', 'st-ic-xs'), h('span', '', 'Open Color Schemes'))
    schemeBtn.addEventListener('click', () => this.navigate('schemes'))
    schemeRow.append(schemeBtn)
    colorCard.append(schemeRow)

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
    this.addColorSwatches(colorCard, p('cursorColor'), 'Cursor Color', {
      allowEmpty: true,
      hint: 'Leave blank to use the active color scheme cursor color.',
      showInheritedPill: isProfileOverride
    })

    // Card 3: Background
    const bgCard = this.card('Background')
    this.addBackgroundControls(bgCard, p('background'), isProfileOverride)

    // Card 4: Interaction & Clipboard
    const clipCard = this.card('Interaction & Clipboard')
    this.addToggle(clipCard, p('trimTrailingNewlineOnPaste'), 'Strip Trailing Newline on Paste', {
      hint: 'Prevents pasted commands from running before you press Enter.',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(clipCard, p('confirmMultilinePaste'), 'Confirm Multi-Line Paste', {
      hint: 'Prompts before pasting text that spans multiple lines.',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(clipCard, p('copyOnSelect'), 'Copy on Selection', {
      hint: 'Automatically copies selected terminal text to the clipboard.',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(clipCard, p('rightClickPastes'), 'Right-Click to Paste', {
      hint: 'Pastes clipboard text on right-click; hold Shift and right-click for the context menu.',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(clipCard, p('trimTrailingWhitespace'), 'Trim Trailing Whitespace on Copy', {
      hint: 'Removes trailing spaces at the end of each copied line.',
      showInheritedPill: isProfileOverride
    })
    this.addSegmented(
      clipCard,
      p('osc52Clipboard'),
      'Terminal Clipboard Protocol',
      [
        ['write', 'Write Only'],
        ['both', 'Read & Write'],
        ['off', 'Disabled']
      ],
      {
        hint: 'Controls whether remote sessions (such as tmux or SSH via OSC 52) may read or write the local clipboard.',
        showInheritedPill: isProfileOverride
      }
    )

    // Card 5: Terminal Behavior
    const behCard = this.card('Terminal Behavior')
    this.addNumber(behCard, p('scrollback'), 'Scrollback Buffer Size', {
      min: 1000,
      max: 200000,
      step: 1000,
      suffix: 'lines',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(behCard, p('scrollOnInput'), 'Scroll to Bottom on Input', {
      showInheritedPill: isProfileOverride
    })
    this.addSegmented(
      behCard,
      p('bellStyle'),
      'Bell Notification',
      [
        ['none', 'None'],
        ['visual', 'Visual'],
        ['badge', 'Badge'],
        ['sound', 'Sound']
      ],
      { showInheritedPill: isProfileOverride }
    )
    this.addSlider(behCard, p('padding'), 'Terminal Padding', {
      min: 0,
      max: 28,
      step: 2,
      format: (v) => `${Math.round(v)} px`,
      showInheritedPill: isProfileOverride
    })
    this.addSlider(behCard, p('unfocusedPaneDim'), 'Inactive Split Pane Dimming', {
      min: 0,
      max: 0.35,
      step: 0.01,
      format: (v) => (v <= 0 ? 'Off' : `${Math.round(v * 100)}%`),
      showInheritedPill: isProfileOverride
    })
    this.addSelect(
      behCard,
      p('promptStyle'),
      'Prompt Engine',
      [
        ['auto', 'Auto'],
        ['rainbow', 'Powerlevel10k Rainbow'],
        ['lean', 'Powerlevel10k Lean'],
        ['starship', 'Starship'],
        ['none', 'Disabled']
      ] as [PromptStyle, string][],
      {
        hint: 'Prompt style applied to new terminal tabs when the corresponding extension is installed.',
        showInheritedPill: isProfileOverride
      }
    )
  }

  // ---- Page: Profile Defaults ----

  private buildDefaultsPage(): void {
    this.pageHeader(
      'Profile Defaults',
      'Shared typography, colors, background, clipboard, and terminal settings inherited by all profiles.'
    )
    this.buildTerminalFields(['profileDefaults'], false)
  }

  // ---- Page: Individual Profile ----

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

    if (profile.packId) {
      const packId = profile.packId
      const matchedPack = this.installedPacks.find((p) => p.manifest.id === packId)
      const extBadge = h('button', 'st-tag st-tag-accent st-tag-btn', matchedPack?.manifest.name ?? 'Extension')
      extBadge.type = 'button'
      extBadge.title = 'Open in Extensions'
      extBadge.addEventListener('click', () => {
        this.navigate('packs')
        this.packsPage?.focusPack(packId)
      })
      titleLine.append(extBadge)
    }
    const subEl = h('p', 'st-page-sub', profile.program || 'Custom shell profile')
    headLeft.append(titleLine, subEl)

    const actions = h('div', 'st-head-actions')
    const launchBtn = h('button', 'st-btn st-btn-primary')
    launchBtn.type = 'button'
    launchBtn.append(h('span', '', 'Open Window'), svgIcon('arrowUpRight', 'st-ic-xs'))
    launchBtn.addEventListener('click', () => {
      this.onOpenNewWindow(id)
      showToast(`Opened ${profile.name}.`, 'info')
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
          'Its saved configuration will be removed. Open terminals keep running.',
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

    // Crisp top filter bar: All Settings | Overridden (N)
    const filterBar = h('div', 'st-profile-filter-bar')
    const filterSeg = h('div', 'st-seg')
    filterSeg.setAttribute('role', 'tablist')
    filterSeg.setAttribute('aria-label', 'Profile settings filter')

    const allBtn = h('button', `st-seg-btn${this.profileFilterMode === 'all' ? ' active' : ''}`, 'All Settings')
    allBtn.type = 'button'
    allBtn.setAttribute('role', 'tab')
    const ovBtn = h('button', `st-seg-btn${this.profileFilterMode === 'overridden' ? ' active' : ''}`, 'Overridden (0)')
    ovBtn.type = 'button'
    ovBtn.setAttribute('role', 'tab')

    const setFilterMode = (mode: 'all' | 'overridden') => {
      this.profileFilterMode = mode
      allBtn.classList.toggle('active', mode === 'all')
      allBtn.setAttribute('aria-selected', String(mode === 'all'))
      ovBtn.classList.toggle('active', mode === 'overridden')
      ovBtn.setAttribute('aria-selected', String(mode === 'overridden'))
      this.syncFromState(true)
    }
    allBtn.addEventListener('click', () => setFilterMode('all'))
    ovBtn.addEventListener('click', () => setFilterMode('overridden'))
    filterSeg.append(allBtn, ovBtn)
    filterBar.append(filterSeg)
    this.pageHost.append(filterBar)

    const emptyOverrides = h('div', 'st-card st-profile-empty-overrides')
    emptyOverrides.hidden = true
    const emptyInner = h('div', 'st-empty-state')
    emptyInner.append(h('div', '', 'No settings are overridden for this profile.'))
    const showAllBtn = h('button', 'st-btn st-btn-sm', 'Show All Settings')
    showAllBtn.type = 'button'
    showAllBtn.style.marginTop = '12px'
    showAllBtn.addEventListener('click', () => setFilterMode('all'))
    emptyInner.append(showAllBtn)
    emptyOverrides.append(emptyInner)
    this.pageHost.append(emptyOverrides)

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

    const idCard = this.card('Identity & Launch')
    this.addText(idCard, base('name'), 'Name')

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
      hint: profile.detected ? 'Leave blank to use the detected shell executable.' : undefined
    })
    this.addText(idCard, base('args'), 'Arguments', {
      placeholder: '-l',
      hint: 'Wrap arguments containing spaces in quotes.',
      format: (v) => (Array.isArray(v) ? formatQuotedArgs(v.map(String)) : ''),
      parse: (s) => parseQuotedArgs(s)
    })
    this.addText(idCard, base('startIn'), 'Starting Directory', {
      placeholder: 'Active workspace directory',
      hint: 'Leave blank for the workspace directory, or use ~ for your home directory.',
      browseFolder: true
    })
    this.addToggle(idCard, base('hidden'), 'Hide From Profile Menu')

    const envCard = this.card('Environment Variables', 'Passed only to terminals launched with this profile.')
    this.addKeyValueEditor(envCard, base('env'), {
      title: 'Profile Environment Variables',
      keyPlaceholder: 'VARIABLE_NAME',
      valPlaceholder: 'Value',
      validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      keyError: 'Variable names must start with a letter or underscore.'
    })

    // Per-profile terminal overrides (strictly per-profile; global shell.* lives on Shell Environment)
    this.buildTerminalFields(['profiles', id], true)

    // Register override filter pass AFTER conditional group hooks so visibility stays accurate
    this.pageSyncHooks.push((st) => {
      const settingNodes = this.pageHost.querySelectorAll<HTMLElement>('[data-setting-path]')
      let overrideCount = 0
      const onlyOverridden = this.profileFilterMode === 'overridden'

      for (const node of settingNodes) {
        const rawPath = node.dataset.settingPath
        if (!rawPath) continue
        const pathParts = rawPath.split('.')
        const mod = this.isValueModified(st, pathParts)
        if (mod) overrideCount++
        node.classList.toggle('st-filter-hidden', onlyOverridden && !mod)
      }

      // If filtering to overridden settings, unhide a conditional background group if any child inside it is overridden
      for (const grp of this.pageHost.querySelectorAll<HTMLElement>('.st-cond-group')) {
        if (onlyOverridden) {
          const hasModChild = grp.querySelector('[data-setting-path]:not(.st-filter-hidden)') !== null
          grp.hidden = !hasModChild
        }
      }

      // Hide cards that have no visible setting rows when in Overridden mode
      for (const cardEl of this.pageHost.querySelectorAll<HTMLElement>('section.st-card')) {
        if (cardEl === emptyOverrides) continue
        if (!onlyOverridden) {
          cardEl.hidden = false
          for (const linkRow of cardEl.querySelectorAll<HTMLElement>('.st-inline-link-row')) {
            linkRow.hidden = false
          }
          continue
        }
        const hasVisibleRow = [...cardEl.querySelectorAll<HTMLElement>('[data-setting-path]')].some(
          (el) => !el.classList.contains('st-filter-hidden') && !el.closest('[hidden]')
        )
        cardEl.hidden = !hasVisibleRow
        for (const linkRow of cardEl.querySelectorAll<HTMLElement>('.st-inline-link-row')) {
          linkRow.hidden = true
        }
      }

      ovBtn.textContent = `Overridden (${overrideCount})`
      emptyOverrides.hidden = !(onlyOverridden && overrideCount === 0)
    })
  }

  // ---- Page: Shell Environment (All Platforms) ----

  private buildShellEnvironmentPage(): void {
    this.pageHeader(
      'Shell Environment',
      'Zsh interactive plugins and shared aliases, environment variables, and PATH directories applied across shell sessions.'
    )

    // Card 1: Zsh Interactive Plugins
    const pluginsCard = this.card(
      'Zsh Interactive Plugins',
      'Optional interactive features applied to new Zsh sessions.'
    )
    for (const [key, label, hint] of SHELL_PLUGINS) {
      this.addToggle(pluginsCard, ['shell', 'plugins', key], label, { hint })
    }

    // Card 2: Shared Shell Configuration
    const sharedCard = this.card(
      'Shared Shell Configuration',
      'Global aliases, environment variables, and PATH entries loaded in new interactive shell sessions.'
    )

    this.addKeyValueEditor(sharedCard, ['shell', 'aliases'], {
      title: 'Shared Aliases',
      hint: 'Available in new Zsh and Bash sessions.',
      keyPlaceholder: 'Alias (e.g. ll)',
      valPlaceholder: 'Command (e.g. ls -la)',
      validateKey: (k) => /^[\w.+-]+$/.test(k),
      keyError: 'Alias names may contain letters, numbers, and _ . + -'
    })

    this.addKeyValueEditor(sharedCard, ['shell', 'env'], {
      title: 'Shared Environment Variables',
      hint: 'Exported into new shell sessions.',
      keyPlaceholder: 'VARIABLE_NAME',
      valPlaceholder: 'Value',
      validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      keyError: 'Variable names must start with a letter or underscore.'
    })

    // Additional PATH Directories
    const pathBlock = h('div', 'st-kv-block')
    pathBlock.dataset.settingPath = 'shell.path'
    const pathHead = h('div', 'st-sub-head')
    const pathLeft = h('div', 'st-row-text')
    const pathTitleLine = h('div', 'st-row-title-line')
    const pathLbl = h('label', 'st-row-title', 'Additional PATH Directories')
    pathLbl.htmlFor = 'st-shell-extra-path'
    const pathModDot = h('span', 'st-mod-dot')
    pathModDot.title = 'Modified from default'
    pathModDot.hidden = true
    pathTitleLine.append(pathLbl, pathModDot)
    pathLeft.append(pathTitleLine, h('div', 'st-row-hint', 'Appended to PATH in new sessions, one directory per line.'))

    const pathResetBtn = h('button', 'st-reset-btn')
    pathResetBtn.type = 'button'
    pathResetBtn.title = 'Reset Additional PATH Directories'
    pathResetBtn.setAttribute('aria-label', 'Reset Additional PATH Directories')
    pathResetBtn.append(svgIcon('undo', 'st-ic-xs'))
    pathResetBtn.addEventListener('click', () => this.resetSetting(['shell', 'path']))
    pathHead.append(pathLeft, pathResetBtn)

    const areaWrap = h('div', 'st-card-pad-all')
    const area = h('textarea', 'st-textarea')
    area.id = 'st-shell-extra-path'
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
    pathBlock.append(pathHead, areaWrap)
    sharedCard.append(pathBlock)

    this.bindings.push({
      path: ['shell', 'path'],
      sync: (st) => {
        if (document.activeElement !== area) {
          area.value = (st.effective.shell.path ?? []).join('\n')
        }
        const ov = this.isValueModified(st, ['shell', 'path'])
        pathModDot.hidden = !ov
        pathResetBtn.classList.toggle('visible', ov)
        pathResetBtn.disabled = !ov
      }
    })

    this.addToggle(sharedCard, ['shell', 'offerInstall'], 'Suggest Missing Package Installation', {
      hint: 'Suggests installing a matching package when an unrecognized command is entered in Zsh.'
    })
  }

  private async createProfile(from?: Profile): Promise<void> {
    const st = this.state()
    const ids = new Set(st.profiles.map((p) => p.id))
    let n = 1
    while (ids.has(`profile-${n}`)) n++
    const id = `profile-${n}`

    let entry: Record<string, unknown>
    if (from) {
      const rawOverrides = ((st.user.profiles as Record<string, Record<string, unknown>> | undefined)?.[from.id]) ?? {}
      const copied: Record<string, unknown> = structuredClone(rawOverrides)
      const fromRec = from as unknown as Record<string, unknown>
      const defRec = st.effective.profileDefaults as unknown as Record<string, unknown>
      for (const k of TERMINAL_SETTING_KEYS) {
        if (copied[k] === undefined && fromRec[k] !== undefined && !deepEqual(fromRec[k], defRec[k])) {
          copied[k] = structuredClone(fromRec[k])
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

  // ---- Page: Keyboard Shortcuts ----

  private buildKeyboardPage(): void {
    const head = this.pageHeader(
      'Keyboard Shortcuts',
      'Click a shortcut to record a new key combination. Press Backspace to unbind or Esc to cancel.'
    )
    const resetAllBtn = h('button', 'st-btn st-btn-sm', 'Reset All Shortcuts')
    resetAllBtn.type = 'button'
    resetAllBtn.hidden = true
    resetAllBtn.addEventListener('click', async () => {
      const res = await api.confirm(
        'Reset all keyboard shortcuts?',
        'All customized shortcuts will be restored to defaults.',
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
    filterIn.placeholder = 'Filter actions or keys…'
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
      ['editor', 'Editor'],
      ['tree', 'File Explorer']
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
        titleLine.append(h('span', 'st-row-title', a.label))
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

    const hasCustomKeys = (st: SettingsState) =>
      Object.keys((st.user.keys ?? {}) as Record<string, unknown>).some((id) => this.isValueModified(st, ['keys', id]))

    this.pageSyncHooks.push((st) => {
      resetAllBtn.hidden = !hasCustomKeys(st)
      this.syncKeyRows(st)
    })
    const curState = this.state()
    resetAllBtn.hidden = !hasCustomKeys(curState)
    this.syncKeyRows(curState)
    this.applyKeyFilter()
  }

  private syncKeyRows(st: SettingsState): void {
    this.keymap.setOverrides(st.effective.keys ?? {})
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

      const ov = this.isValueModified(st, ['keys', id])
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
      this.resetSetting(['keys', id])
    } else {
      this.setSetting(['keys', id], [chord], 0)
    }
    this.syncKeyRows(this.state())
  }

  // ---- Dynamic Search & Modified View (with Lingering Reverted Rows + Undo) ----

  private updateSearchView(): void {
    const active = this.isSearchOrModifiedActive()
    this.pageHost.hidden = active
    this.searchHost.hidden = !active
    this.syncNavActive()
    if (active) this.renderSearchResults()
    this.updatePreview()
  }

  private renderSearchResults(): void {
    const st = this.effectiveStateWithDrafts()
    const { modifiedOnly, textQuery: q } = this.parsedSearch()
    this.searchHost.replaceChildren()

    // Drop any reverted records that became modified again (skip in-flight resets awaiting IPC)
    for (const [k, rec] of this.recentlyReverted) {
      if (rec.pending || this.inFlightResets.has(k)) continue
      if (this.isValueModified(st, rec.entry.path)) {
        this.recentlyReverted.delete(k)
      }
    }

    const head = h('div', 'st-page-head')
    const headText = h('div', 'st-page-head-text')
    const title = modifiedOnly
      ? q
        ? `Modified settings matching "${q}"`
        : 'Modified Settings'
      : `Search results for "${q}"`
    headText.append(h('h2', 'st-page-title', title))
    head.append(headText)

    if (modifiedOnly && this.recentlyReverted.size > 0) {
      const actions = h('div', 'st-head-actions')
      const clearRevBtn = h('button', 'st-btn st-btn-sm', 'Clear Reverted')
      clearRevBtn.type = 'button'
      clearRevBtn.addEventListener('click', () => {
        this.recentlyReverted.clear()
        this.renderSearchResults()
      })
      actions.append(clearRevBtn)
      head.append(actions)
    }

    this.searchHost.append(head)

    // Gather static index + dynamic profile entries + language bin overrides
    const entries: SearchEntry[] = [...this.searchIndex]
    const userProfiles = (st.user.profiles ?? {}) as Record<string, Record<string, unknown>>
    for (const p of st.profiles) {
      const userProf = userProfiles[p.id]
      const addedLeafs = new Set<string>()
      if (userProf) {
        for (const leaf of flattenLeafPaths(userProf)) {
          const leafKey = leaf.join('.')
          addedLeafs.add(leafKey)
          entries.push({
            pageId: `profile:${p.id}`,
            pageLabel: `Profile · ${p.name}`,
            section: 'Profile Override',
            label: humanizeKey(leafKey),
            path: ['profiles', p.id, ...leaf],
            synonyms: [p.name, p.id, leafKey]
          })
        }
      }
      // During free-text search, also surface per-profile launch settings so searching profile names/commands works directly
      if (!modifiedOnly && q) {
        const launchFields: [string, string, string[]][] = [
          ['command', `${p.name} Command`, [p.name, p.program, 'shell', 'executable', 'launch']],
          ['args', `${p.name} Arguments`, [p.name, 'flags', 'arguments', 'launch']],
          ['startIn', `${p.name} Starting Directory`, [p.name, 'cwd', 'folder', 'directory', 'start']],
          ['env', `${p.name} Environment Variables`, [p.name, 'env', 'variables']]
        ]
        for (const [field, label, synonyms] of launchFields) {
          if (addedLeafs.has(field)) continue
          entries.push({
            pageId: `profile:${p.id}`,
            pageLabel: `Profile · ${p.name}`,
            section: field === 'env' ? 'Environment Variables' : 'Identity & Launch',
            label,
            path: ['profiles', p.id, field],
            synonyms
          })
        }
      }
    }

    const userLangBins = (st.user.packs?.languageBinOverrides ?? {}) as Record<string, string>
    for (const cmd of Object.keys(userLangBins)) {
      const ownerPack = this.installedPacks.find((pk) => pk.manifest.provides.lsp?.some((l) => l.command === cmd))
      entries.push({
        pageId: 'packs',
        pageLabel: 'Extensions',
        section: 'Language Servers',
        label: `Custom Executable Path (${cmd})`,
        path: ['packs', 'languageBinOverrides', cmd],
        synonyms: ['lsp', 'language server', cmd, ownerPack?.manifest.name ?? ''],
        onOpen: () => {
          this.navigateTo('packs', `packs.languageBinOverrides.${cmd}`)
          if (ownerPack) this.packsPage?.focusPack(ownerPack.manifest.id)
        }
      })
    }

    type MatchItem = {
      entry: SearchEntry
      score: number
      labelHits: number[]
      onOpen?: () => void
      reverted?: RevertedRecord
    }
    const matches: MatchItem[] = []
    const seenKeys = new Set<string>()

    const scoreQuery = (entry: SearchEntry): { score: number; hits: number[] } | null => {
      if (!q) return { score: 1, hits: [] }
      const keyStr = entry.virtual ? '' : entry.path.join('.')
      const labelMatch = fuzzyScore(q, entry.label)
      const keyMatch = keyStr ? fuzzyScore(q, keyStr) : null
      const hintMatch = entry.hint ? fuzzyScore(q, entry.hint) : null
      const pageMatch = fuzzyScore(q, `${entry.pageLabel} ${entry.section}`)
      let synBest = -Infinity
      for (const s of entry.synonyms) {
        if (!s) continue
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
      return best > -Infinity ? { score: best, hits: labelMatch?.hits ?? [] } : null
    }

    for (const entry of entries) {
      const k = pathKey(entry.path)
      const rev = modifiedOnly ? this.recentlyReverted.get(k) : undefined
      const isPendingRev = Boolean(rev && (rev.pending || this.inFlightResets.has(k)))
      const modified = !entry.virtual && !isPendingRev && this.isValueModified(st, entry.path)
      if (modifiedOnly && !modified && !rev) continue

      const scored = scoreQuery(entry)
      if (!scored) continue
      seenKeys.add(k)
      matches.push({
        entry,
        score: scored.score,
        labelHits: scored.hits,
        onOpen: entry.onOpen,
        reverted: modified ? undefined : rev
      })
    }

    // Include matching Extensions, Color Schemes & Keyboard Shortcuts during free-text search
    if (!modifiedOnly && q) {
      for (const pk of this.installedPacks) {
        const m = pk.manifest
        const hay = [
          m.name,
          m.id,
          m.summary,
          ...(m.provides.bins ?? []),
          ...(m.provides.lsp ?? []).map((l) => `${l.name} ${l.command}`),
          ...(m.provides.grammars ?? []).map((g) => g.name)
        ]
        const nameMatch = fuzzyScore(q, m.name)
        let bestScore = nameMatch ? nameMatch.score + 16 : -Infinity
        for (const token of hay) {
          const r = fuzzyScore(q, token)
          if (r && r.score + 8 > bestScore) bestScore = r.score + 8
        }
        if (bestScore > -Infinity) {
          matches.push({
            entry: {
              pageId: 'packs',
              pageLabel: 'Extensions',
              section: pk.installed ? 'Installed Extension' : 'Available Extension',
              label: m.name,
              hint: m.summary,
              path: ['_action', 'pack', m.id],
              synonyms: [],
              virtual: true,
              formatValue: () => (pk.installed ? 'Installed' : 'Available')
            },
            score: bestScore,
            labelHits: nameMatch?.hits ?? [],
            onOpen: () => {
              this.navigate('packs')
              this.packsPage?.focusPack(m.id)
            }
          })
        }
      }

      for (const sc of allSchemes(st.effective.schemes)) {
        const m = fuzzyScore(q, sc.name)
        if (m) {
          matches.push({
            entry: {
              pageId: 'schemes',
              pageLabel: 'Color Schemes',
              section: sc.builtIn ? 'Built-in Color Scheme' : 'Custom Color Scheme',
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
              pageLabel: 'Keyboard Shortcuts',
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

    // Include modified custom schemes & keybindings in Modified view
    if (modifiedOnly) {
      const userSchemes = (st.user.schemes ?? {}) as Record<string, ColorScheme>
      for (const [id, sc] of Object.entries(userSchemes)) {
        if (this.inFlightResets.has(pathKey(['schemes', id]))) continue
        const entry: SearchEntry = {
          pageId: 'schemes',
          pageLabel: 'Color Schemes',
          section: 'Custom Color Scheme',
          label: sc.name,
          path: ['schemes', id],
          synonyms: []
        }
        if (!scoreQuery(entry)) continue
        seenKeys.add(pathKey(entry.path))
        matches.push({
          entry,
          score: 1,
          labelHits: [],
          onOpen: () => {
            this.navigate('schemes')
            this.paletteStudio?.selectScheme(id)
          }
        })
      }

      const userKeys = (st.user.keys ?? {}) as Record<string, string[]>
      for (const [id, keys] of Object.entries(userKeys)) {
        if (this.inFlightResets.has(pathKey(['keys', id]))) continue
        if (!this.isValueModified(st, ['keys', id])) continue
        const act = this.keymap.get(id)
        const entry: SearchEntry = {
          pageId: 'keys',
          pageLabel: 'Keyboard Shortcuts',
          section: 'Shortcut Override',
          label: act?.label ?? id,
          path: ['keys', id],
          synonyms: [],
          formatValue: () => (keys.length ? keys.map(formatKey).join(', ') : 'Unbound')
        }
        if (!scoreQuery(entry)) continue
        seenKeys.add(pathKey(entry.path))
        matches.push({
          entry,
          score: 1,
          labelHits: [],
          onOpen: () => {
            this.keyFilter = ''
            this.navigateTo('keys', `keys.${id}`)
            if (this.keyFilterInput) this.keyFilterInput.value = ''
            this.applyKeyFilter()
          }
        })
      }

      // Append any remaining lingering reverted items
      for (const [k, rec] of this.recentlyReverted) {
        if (seenKeys.has(k)) continue
        const scored = scoreQuery(rec.entry)
        if (!scored) continue
        seenKeys.add(k)
        matches.push({
          entry: rec.entry,
          score: scored.score,
          labelHits: scored.hits,
          onOpen: rec.onOpen,
          reverted: rec
        })
      }
    }

    matches.sort((a, b) => b.score - a.score)

    if (!matches.length) {
      this.searchHost.append(
        h(
          'div',
          'st-empty-state',
          modifiedOnly ? 'No settings have been modified from defaults.' : 'No matching settings.'
        )
      )
      return
    }

    const card = h('section', 'st-card st-search-card')
    for (const { entry, labelHits, onOpen, reverted } of matches.slice(0, 60)) {
      const row = h('div', `st-search-row${reverted ? ' reverted' : ''}`)
      const left = h('div', 'st-search-row-left')

      const crumb = h('div', 'st-search-crumb', `${entry.pageLabel} › ${entry.section}`)
      const title = h('div', 'st-search-label')
      appendHighlighted(title, entry.label, labelHits)
      if (!entry.virtual) title.title = entry.path.join('.')

      const titleLine = h('div', 'st-row-title-line')
      titleLine.append(title)
      left.append(crumb, titleLine)

      if (reverted) {
        const restoredText = formatRestoredValue(reverted.entry, reverted.restoredValue)
        const statusLine = h('div', 'st-reverted-note')
        statusLine.append(
          svgIcon('check', 'st-ic-xs'),
          h('span', '', restoredText ? `Restored to default: ${restoredText}` : 'Restored to default')
        )
        left.append(statusLine)
      } else if (entry.hint) {
        left.append(h('div', 'st-row-hint', entry.hint))
      }

      const right = h('div', 'st-search-row-right')

      if (reverted) {
        const undoBtn = h('button', 'st-btn st-btn-sm', 'Undo')
        undoBtn.type = 'button'
        undoBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          const k = pathKey(entry.path)
          this.inFlightResets.delete(k)
          this.recentlyReverted.delete(k)
          this.setSetting(entry.path, reverted.previousValue, 0)
        })
        right.append(undoBtn)
      } else {
        const val = entry.virtual ? undefined : this.valueAt(st, entry.path)
        const valText = entry.formatValue ? entry.formatValue(val) : formatValueShort(val)
        if (valText) right.append(h('span', 'st-search-val', valText))

        if (!entry.virtual && this.isValueModified(st, entry.path)) {
          const resetBtn = h('button', 'st-reset-btn visible')
          resetBtn.type = 'button'
          resetBtn.title = 'Reset to default'
          resetBtn.setAttribute('aria-label', `Reset ${entry.label}`)
          resetBtn.append(svgIcon('undo', 'st-ic-xs'))
          resetBtn.addEventListener('click', (e) => {
            e.stopPropagation()
            if (modifiedOnly) {
              this.revertModifiedEntry(st, entry, onOpen)
            } else {
              this.resetSetting(entry.path)
            }
          })
          right.append(resetBtn)
        }
      }

      const openTarget = () => {
        if (onOpen) onOpen()
        else this.navigateTo(entry.pageId, entry.path.join('.'))
      }
      const goBtn = h('button', 'st-btn st-btn-sm', 'Open')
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

  private revertModifiedEntry(st: SettingsState, entry: SearchEntry, onOpen?: () => void): void {
    let previousValue: unknown
    let restoredValue: unknown

    if (entry.path[0] === 'keys' && entry.path.length === 2) {
      const id = entry.path[1]
      const userKeys = (st.user.keys ?? {}) as Record<string, string[] | undefined>
      previousValue = structuredClone(userKeys[id] ?? this.keymap.keysOf(id))
      restoredValue = this.keymap.get(id)?.keys ?? []
    } else if (entry.path[0] === 'schemes' && entry.path.length === 2) {
      const id = entry.path[1]
      const userSchemes = (st.user.schemes ?? {}) as Record<string, unknown>
      previousValue = structuredClone(userSchemes[id])
      restoredValue = undefined
    } else {
      previousValue = structuredClone(this.valueAt(st, entry.path))
      restoredValue = this.inheritedDefaultAt(st, entry.path).value
    }

    const key = pathKey(entry.path)
    this.inFlightResets.add(key)
    this.recentlyReverted.set(key, {
      entry,
      previousValue,
      restoredValue,
      onOpen,
      pending: true
    })
    this.resetSetting(entry.path)
    this.renderSearchResults()
  }
}

// ---- Pure Helpers ----

function shellKindDisplayName(kind: ShellKind): string {
  switch (kind) {
    case 'pwsh':
    case 'powershell':
      return 'PowerShell'
    case 'zsh':
      return 'Zsh'
    case 'bash':
      return 'Bash'
    case 'cmd':
      return 'Command Prompt'
    case 'wsl':
      return 'WSL'
    case 'fish':
      return 'Fish'
    case 'nu':
      return 'Nushell'
    default:
      return 'Shell'
  }
}

function pathKey(path: Path): string {
  return path.join('\u0001')
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-9
  }
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, unknown>
    const bo = b as Record<string, unknown>
    const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined)
    const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined)
    if (aKeys.length !== bKeys.length) return false
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(bo, k)) return false
      if (!deepEqual(ao[k], bo[k])) return false
    }
    return true
  }
  return false
}

function formatRestoredValue(entry: SearchEntry, restoredValue: unknown): string {
  if (entry.path[0] === 'keys' && Array.isArray(restoredValue)) {
    return restoredValue.length ? restoredValue.map((k) => formatKey(String(k))).join(', ') : 'Unbound'
  }
  if (entry.path[0] === 'schemes') return 'Removed custom color scheme'
  if (entry.formatValue && restoredValue !== undefined) return entry.formatValue(restoredValue)
  if (restoredValue === '') return 'None'
  return formatValueShort(restoredValue)
}

function formatValueShort(v: unknown): string {
  if (v === undefined || v === null || v === '') return ''
  if (typeof v === 'boolean') return v ? 'On' : 'Off'
  if (typeof v === 'number') return String(v)
  if (typeof v === 'string') return v.length > 36 ? `${v.slice(0, 35)}…` : v
  if (Array.isArray(v)) return v.length ? `${v.length} item${v.length === 1 ? '' : 's'}` : 'Empty'
  if (typeof v === 'object') {
    const n = Object.keys(v as Record<string, unknown>).length
    return n ? `${n} key${n === 1 ? '' : 's'}` : 'Empty'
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
  const isWin10 =
    isWin &&
    typeof api.sys.windowsBuild === 'number' &&
    api.sys.windowsBuild > 0 &&
    api.sys.windowsBuild < 22000

  const entries: SearchEntry[] = [
    // Application — General
    { pageId: 'general', pageLabel: 'General', section: 'Startup & Session', label: 'Default Shell Profile', path: ['general', 'defaultProfile'], synonyms: ['zsh', 'pwsh', 'bash', 'cmd', 'profile', 'startup'] },
    { pageId: 'general', pageLabel: 'General', section: 'Startup & Session', label: 'Default Workspace Layout', path: ['general', 'defaultLayout'], synonyms: ['workspace', 'terminal', 'reader', 'layout'] },
    { pageId: 'general', pageLabel: 'General', section: 'Startup & Session', label: 'Restore Previous Session', path: ['general', 'restoreSession'], synonyms: ['startup', 'session', 'reopen'] },
    { pageId: 'general', pageLabel: 'General', section: 'Startup & Session', label: 'Confirm Before Closing Active Terminals', path: ['general', 'confirmClose'], synonyms: ['quit', 'exit', 'close', 'prompt'] },
    { pageId: 'general', pageLabel: 'General', section: 'Application Updates', label: 'Application Updates', path: ['_action', 'updates'], synonyms: ['update', 'updates', 'version', 'check for updates', 'automatic updates', 'upgrade'], virtual: true },

    // Application — Appearance
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Interface Typography', label: 'Color Mode', path: ['general', 'theme'], synonyms: ['dark', 'light', 'system', 'theme'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Interface Typography', label: 'Accent Color', path: ['general', 'accentColor'], synonyms: ['brand', 'highlight', 'tint'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Interface Typography', label: 'Interface Font Style', path: ['general', 'uiFont'], synonyms: ['ui font', 'sans', 'serif', 'monospace'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Interface Typography', label: 'Custom Interface Font', path: ['general', 'uiFontFamily'], synonyms: ['ui font family', 'font family'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Window Surface & Translucency', label: 'Unfocused Window Dimming', path: ['window', 'unfocusedDim'], synonyms: ['dim', 'inactive'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Window Surface & Translucency', label: 'Opaque Full-Screen Terminal Applications', path: ['window', 'opaqueInAltScreen'], synonyms: ['vim', 'htop', 'alt screen', 'opaque', 'full screen'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Window Layout & Tab Bar', label: 'Tab Bar Density', path: ['window', 'tabBarDensity'], synonyms: ['compact', 'comfortable', 'tabs'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Window Layout & Tab Bar', label: 'Hide Tab Bar With Single Tab', path: ['general', 'singleTabBarHide'], synonyms: ['single tab', 'minimal', 'tab bar'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Window Layout & Tab Bar', label: 'Always on Top', path: ['window', 'alwaysOnTop'], synonyms: ['pin', 'float', 'window'] },

    // Terminal — Profile Defaults
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Font Family', path: ['profileDefaults', 'fontFamily'], synonyms: ['terminal font', 'nerd font', 'meslo', 'jetbrains', 'cascadia'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Fallback Fonts', path: ['profileDefaults', 'fallbackFonts'], synonyms: ['symbols', 'cjk', 'glyphs'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Font Size', path: ['profileDefaults', 'fontSize'], synonyms: ['terminal font size', 'zoom'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Line Height', path: ['profileDefaults', 'lineHeight'], synonyms: ['terminal line height', 'spacing'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Letter Spacing', path: ['profileDefaults', 'letterSpacing'], synonyms: ['tracking'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Font Weight', path: ['profileDefaults', 'fontWeight'], synonyms: ['regular', 'medium', 'light'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Bold Weight', path: ['profileDefaults', 'fontWeightBold'], synonyms: ['bold', 'heavy'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Font Ligatures', path: ['profileDefaults', 'ligatures'], synonyms: ['arrows', 'fira'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Color Scheme', path: ['profileDefaults', 'colorScheme'], synonyms: ['palette', 'catppuccin', 'tokyo night', 'dracula', 'nord'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Light Mode Override', path: ['profileDefaults', 'lightColorScheme'], synonyms: ['light palette', 'light scheme'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Dark Mode Override', path: ['profileDefaults', 'darkColorScheme'], synonyms: ['dark palette', 'dark scheme'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Shape', path: ['profileDefaults', 'cursorStyle'], synonyms: ['bar', 'block', 'underline'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Blink', path: ['profileDefaults', 'cursorBlink'], synonyms: ['caret'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Color', path: ['profileDefaults', 'cursorColor'], synonyms: ['caret color'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Background Source', path: ['profileDefaults', 'background', 'mode'], synonyms: ['wallpaper', 'gradient', 'image', 'backdrop'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Gradient Preset', path: ['profileDefaults', 'background', 'gradient'], synonyms: ['aurora', 'ember', 'gradient', 'backdrop'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Start Color', path: ['profileDefaults', 'background', 'gradientFrom'], synonyms: ['gradient start', 'gradient color'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'End Color', path: ['profileDefaults', 'background', 'gradientTo'], synonyms: ['gradient end', 'gradient color'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Angle', path: ['profileDefaults', 'background', 'gradientAngle'], synonyms: ['gradient angle', 'degrees'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Gradient Opacity', path: ['profileDefaults', 'background', 'gradientOpacity'], synonyms: ['gradient transparency'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Background Image', path: ['profileDefaults', 'background', 'image'], synonyms: ['wallpaper', 'photo'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Fit Mode', path: ['profileDefaults', 'background', 'stretch'], synonyms: ['cover', 'contain', 'fill', 'tile', 'center', 'stretch'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Image Alignment', path: ['profileDefaults', 'background', 'align'], synonyms: ['position', 'anchor'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Image Opacity', path: ['profileDefaults', 'background', 'opacity'], synonyms: ['wallpaper opacity'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Image Blur', path: ['profileDefaults', 'background', 'blur'], synonyms: ['wallpaper blur'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Brightness', path: ['profileDefaults', 'background', 'brightness'], synonyms: ['image brightness', 'darken'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Saturation', path: ['profileDefaults', 'background', 'saturation'], synonyms: ['image saturation', 'vibrance'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Contrast Scrim', path: ['profileDefaults', 'background', 'scrim'], synonyms: ['tint', 'readability', 'overlay', 'scrim'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Interaction & Clipboard', label: 'Strip Trailing Newline on Paste', path: ['profileDefaults', 'trimTrailingNewlineOnPaste'], synonyms: ['enter', 'newline', 'paste', 'auto execute', 'trim'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Interaction & Clipboard', label: 'Confirm Multi-Line Paste', path: ['profileDefaults', 'confirmMultilinePaste'], synonyms: ['paste safety', 'multiline'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Interaction & Clipboard', label: 'Copy on Selection', path: ['profileDefaults', 'copyOnSelect'], synonyms: ['clipboard', 'select'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Interaction & Clipboard', label: 'Right-Click to Paste', path: ['profileDefaults', 'rightClickPastes'], synonyms: ['paste', 'mouse'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Interaction & Clipboard', label: 'Trim Trailing Whitespace on Copy', path: ['profileDefaults', 'trimTrailingWhitespace'], synonyms: ['copy', 'spaces'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Interaction & Clipboard', label: 'Terminal Clipboard Protocol', path: ['profileDefaults', 'osc52Clipboard'], synonyms: ['osc 52', 'ssh', 'tmux', 'clipboard'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Terminal Behavior', label: 'Scrollback Buffer Size', path: ['profileDefaults', 'scrollback'], synonyms: ['lines', 'history'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Terminal Behavior', label: 'Scroll to Bottom on Input', path: ['profileDefaults', 'scrollOnInput'], synonyms: ['typing', 'auto scroll'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Terminal Behavior', label: 'Bell Notification', path: ['profileDefaults', 'bellStyle'], synonyms: ['alert', 'sound', 'badge', 'bell'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Terminal Behavior', label: 'Terminal Padding', path: ['profileDefaults', 'padding'], synonyms: ['margin', 'spacing'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Terminal Behavior', label: 'Inactive Split Pane Dimming', path: ['profileDefaults', 'unfocusedPaneDim'], synonyms: ['dim', 'inactive pane', 'split'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Terminal Behavior', label: 'Prompt Engine', path: ['profileDefaults', 'promptStyle'], synonyms: ['prompt', 'powerlevel10k', 'p10k', 'starship', 'rainbow', 'lean'] },

    // Terminal — Shell Environment
    ...SHELL_PLUGINS.map(([key, label, hint]): SearchEntry => ({
      pageId: 'shell',
      pageLabel: 'Shell Environment',
      section: 'Zsh Interactive Plugins',
      label,
      hint,
      path: ['shell', 'plugins', key],
      synonyms: ['zsh', 'plugin', 'shell', key]
    })),
    { pageId: 'shell', pageLabel: 'Shell Environment', section: 'Shared Shell Configuration', label: 'Shared Aliases', path: ['shell', 'aliases'], synonyms: ['zsh', 'bash', 'aliases', 'shell'] },
    { pageId: 'shell', pageLabel: 'Shell Environment', section: 'Shared Shell Configuration', label: 'Shared Environment Variables', path: ['shell', 'env'], synonyms: ['env', 'export', 'variables', 'shell'] },
    { pageId: 'shell', pageLabel: 'Shell Environment', section: 'Shared Shell Configuration', label: 'Additional PATH Directories', path: ['shell', 'path'], synonyms: ['path', 'bin', 'directories', 'folders'] },
    { pageId: 'shell', pageLabel: 'Shell Environment', section: 'Shared Shell Configuration', label: 'Suggest Missing Package Installation', path: ['shell', 'offerInstall'], synonyms: ['missing command', 'package', 'install', 'zsh'] },

    // Workspace — Editor
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Editor Font Family', path: ['editor', 'fontFamily'], synonyms: ['monospace', 'code font'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Editor Font Size', path: ['editor', 'fontSize'], synonyms: ['code font size', 'text size'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Tab Size', path: ['editor', 'tabSize'], synonyms: ['indent', 'spaces'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Word Wrap', path: ['editor', 'wordWrap'], synonyms: ['soft wrap', 'wrap lines'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Line Numbers', path: ['editor', 'lineNumbers'], synonyms: ['gutter'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Built-in Syntax & Format Linting', path: ['editor', 'lintEnabled'], synonyms: ['lint', 'linter', 'diagnostics', 'errors', 'syntax'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Validate While Typing', path: ['editor', 'lintOnType'], synonyms: ['live lint', 'diagnostics', 'typing'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Language Server Extensions', path: ['editor', 'lspEnabled'], synonyms: ['lsp', 'intellisense', 'hover', 'completions', 'definition'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Format Supported Files on Save', path: ['editor', 'formatOnSave'], synonyms: ['prettier', 'format', 'save'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Show Code Outline by Default', path: ['editor', 'codeOutline'], synonyms: ['symbols', 'outline', 'functions'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Code & Text', label: 'Follow External File Modifications', path: ['editor', 'autoReloadFollow'], synonyms: ['reload', 'agent', 'watch'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Default View Mode', path: ['editor', 'defaultMarkdownView'], synonyms: ['wysiwyg', 'visual', 'split', 'source', 'markdown', 'preview'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Document Font Style', path: ['editor', 'proseFont'], synonyms: ['serif', 'prose', 'reading font'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Custom Document Font', path: ['editor', 'proseFontFamily'], synonyms: ['prose font family', 'markdown font'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Document Font Size', path: ['editor', 'proseFontSize'], synonyms: ['markdown size', 'prose size'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Document Line Height', path: ['editor', 'proseLineHeight'], synonyms: ['leading', 'prose'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Maximum Content Width', path: ['editor', 'proseMaxWidth'], synonyms: ['column width', 'max width', 'measure'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Pasted Image Directory', path: ['editor', 'markdownAssetDir'], synonyms: ['image folder', 'assets', 'paste image'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Typewriter Scrolling', path: ['editor', 'markdownTypewriter'], synonyms: ['center cursor'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Focus Mode', path: ['editor', 'markdownFocus'], synonyms: ['dim paragraphs'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Show Document Outline', path: ['editor', 'markdownOutline'], synonyms: ['headings', 'toc'] },
    { pageId: 'editor', pageLabel: 'Editor', section: 'Markdown', label: 'Always Use Dark Code Blocks', path: ['editor', 'markdownAlwaysDarkCode'], synonyms: ['fenced code', 'dark code'] },

    // Workspace — Files & Source Control
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'File Explorer', label: 'Follow Active Terminal Directory', path: ['files', 'sync'], synonyms: ['cwd', 'explorer', 'sync', 'folder'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'File Explorer', label: 'Show Hidden Files', path: ['files', 'showHidden'], synonyms: ['dotfiles'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'File Explorer', label: 'Confirm Before Deleting Files', path: ['files', 'confirmDelete'], synonyms: ['delete', 'trash', 'recycle bin'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'Source Control (Git)', label: 'Automatic Background Fetch', path: ['git', 'autoFetchIntervalMinutes'], synonyms: ['git fetch', 'remote', 'pull'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'Source Control (Git)', label: 'Confirm Before Discarding Changes', path: ['git', 'confirmDiscard'], synonyms: ['git discard', 'revert', 'checkout'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'Source Control (Git)', label: 'Default Diff Layout', path: ['git', 'defaultDiffLayout'], synonyms: ['git diff', 'side by side', 'inline', 'unified'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'Source Control (Git)', label: 'Show Git Gutter Indicators', path: ['git', 'showGutterIndicators'], synonyms: ['git gutter', 'diff markers', 'blame'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'Command History', label: 'Record Command History', path: ['history', 'enabled'], synonyms: ['history', 'memory'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'Command History', label: 'Capture Command Output', path: ['history', 'captureOutput'], synonyms: ['logs', 'stdout'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'Command History', label: 'Maximum Output Storage', path: ['history', 'maxOutputMb'], synonyms: ['storage', 'mb', 'disk', 'cache'] },
    { pageId: 'files', pageLabel: 'Files & Source Control', section: 'Command History', label: 'Clear Command History', path: ['_action', 'clearHistory'], synonyms: ['delete history', 'wipe', 'clear'], virtual: true },

    // Extensions & Integrations
    { pageId: 'packs', pageLabel: 'Extensions', section: 'Sources', label: 'Download Mirror', path: ['packs', 'mirror'], synonyms: ['mirror', 'china', 'global', 'github', 'sources'] },
    { pageId: 'packs', pageLabel: 'Extensions', section: 'Sources', label: 'Custom Mirror URL', path: ['packs', 'customMirrorUrl'], synonyms: ['mirror url', 'proxy', 'sources'] },
    { pageId: 'packs', pageLabel: 'Extensions', section: 'Sources', label: 'Add Extension Binaries to Terminal PATH', path: ['packs', 'addBinsToPath'], synonyms: ['cli', 'bins', 'path', 'sources'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'External Editor', label: 'External Editor', path: ['integrations', 'defaultIde'], synonyms: ['vscode', 'cursor', 'zed', 'ide', 'editor'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'External Editor', label: 'Custom Command Template', path: ['integrations', 'customIdeCommand'], synonyms: ['ide command', 'custom editor'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Claude Code IDE Bridge', label: 'Enable Claude Code IDE Bridge', path: ['integrations', 'claudeIdeBridge'], synonyms: ['claude', 'diff', 'websocket', 'bridge'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Claude Code IDE Bridge', label: 'Focus Window on Incoming Files and Diffs', path: ['integrations', 'claudeRespectFocus'], synonyms: ['claude focus'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Local MCP Server', label: 'Enable Local MCP Server', path: ['integrations', 'mcpServer'], synonyms: ['mcp', 'codex', 'gemini', 'antigravity', 'cursor', 'agent'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Command & Agent Notifications', label: 'Show Agent and Terminal Notifications', path: ['integrations', 'agentNotifications'], synonyms: ['notifications', 'toast', 'alert'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Command & Agent Notifications', label: 'Long-Running Command Threshold', path: ['integrations', 'longCommandNotifySeconds'], synonyms: ['timer', 'notify'] }
  ]

  if (isWin || isMac) {
    entries.push(
      {
        pageId: 'appearance',
        pageLabel: 'Appearance',
        section: 'Window Surface & Translucency',
        label: 'Glass Preset',
        path: ['window', 'glassPreset'],
        synonyms: ['solid', 'tinted', 'frosted', 'clear', 'glass', 'translucent'],
        virtual: true
      },
      {
        pageId: 'appearance',
        pageLabel: 'Appearance',
        section: 'Window Surface & Translucency',
        label: 'Window Material',
        path: ['window', 'material'],
        synonyms: isWin10
          ? ['acrylic', 'blur', 'translucent']
          : ['acrylic', 'mica', 'mica alt', 'tabbed', 'vibrancy', 'blur', 'translucent']
      },
      {
        pageId: 'appearance',
        pageLabel: 'Appearance',
        section: 'Window Surface & Translucency',
        label: 'Surface Opacity',
        path: ['window', 'opacity'],
        synonyms: ['window opacity', 'transparent', 'transparency', 'alpha']
      },
      {
        pageId: 'appearance',
        pageLabel: 'Appearance',
        section: 'Window Surface & Translucency',
        label: 'Glass Edge Highlight',
        path: ['window', 'glassSheen'],
        synonyms: ['sheen', 'glass', 'border', 'highlight']
      }
    )
  }

  if (isWin) {
    entries.push(
      {
        pageId: 'general',
        pageLabel: 'General',
        section: 'Windows Default Terminal',
        label: 'Set as Default Terminal Application',
        path: ['_action', 'defaultTerminal'],
        synonyms: ['default terminal', 'console', 'windows terminal'],
        virtual: true
      },
      {
        pageId: 'general',
        pageLabel: 'General',
        section: 'Windows Default Terminal',
        label: 'Console Launch Behavior',
        path: ['general', 'handoffWindowing'],
        synonyms: ['default terminal', 'windowing', 'reuse', 'new window']
      },
      { pageId: 'integrations', pageLabel: 'Integrations', section: 'Windows Integration', label: '"Open in Byndery" for Folders', path: ['integrations', 'explorerMenu'], synonyms: ['windows', 'right click', 'explorer', 'folder'] },
      { pageId: 'integrations', pageLabel: 'Integrations', section: 'Windows Integration', label: '"Open with Byndery" for Files', path: ['integrations', 'explorerFileMenu'], synonyms: ['windows', 'right click', 'explorer', 'open with', 'file'] },
      { pageId: 'integrations', pageLabel: 'Integrations', section: 'Windows Integration', label: 'Export Git Bash Path for Claude Code', path: ['integrations', 'gitBashForApps'], synonyms: ['bash', 'msys2'] },
      { pageId: 'integrations', pageLabel: 'Integrations', section: 'Windows Integration', label: 'Add Extension Binaries to Windows User PATH', path: ['integrations', 'toolsOnPath'], synonyms: ['system path', 'user path', 'cli', 'windows'] }
    )
  }

  return entries
}
