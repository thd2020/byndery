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
  DEFAULT_SETTINGS,
  SHELL_PLUGINS,
  deletePath,
  getPath,
  merge,
  setPath,
  type BackgroundAlign,
  type BackgroundStretch,
  type Profile,
  type PromptStyle,
  type Settings,
  type SettingsState,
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
  onOpen?: () => void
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
  extensions: 'packs',
  tools: 'packs',
  integrations: 'integrations',
  agents: 'integrations',
  mcp: 'integrations',
  keys: 'keys',
  keyboard: 'keys',
  shortcuts: 'keys'
}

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

/**
 * 3-zone Settings interface (modal fallback + full-bleed standalone OS window):
 *   Zone 1 (Left Rail 252px): Search + @modified filter + grouped nav + Profiles + footer actions
 *   Zone 2 (Center Canvas): Clean cards, Color Schemes, Extensions Master-Detail, Integrations, Keyboard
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
  private page = 'appearance'
  private mountedPage = ''
  private searchQuery = ''
  private modifiedOnly = false
  private restoreFocus: HTMLElement | null = null

  private localState: SettingsState | null = null
  private updateState: UpdateState | null = null
  private defaultTerminal: DefaultTerminalState | null = null
  private installedPacks: PackStatus[] = []
  private installedPacksSig = ''
  private cachedFonts: SystemFont[] | null = null
  private fontsLoading: Promise<SystemFont[]> | null = null

  private bindings: FieldBinding[] = []
  private pageSyncHooks: ((state: SettingsState) => void)[] = []
  private pendingWrites = new Map<string, PendingWrite>()
  private inFlightResets = new Set<string>()
  private recentlyReverted = new Map<string, RevertedRecord>()
  private activePopoverClose: (() => void) | null = null
  private activePopoverAnchor: HTMLElement | null = null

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
      // Reset any profileDefaults or per-profile field currently dragged back to default so preview reflects it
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
      // Merge ONLY user profileDefaults (not full DEFAULT_SETTINGS.profileDefaults) so per-shell defaults stay intact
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

    // Search + @modified pill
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
    this.modifiedPill.title = 'Show settings changed from defaults'
    this.modifiedPill.addEventListener('click', () => {
      this.modifiedOnly = !this.modifiedOnly
      if (!this.modifiedOnly) this.recentlyReverted.clear()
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
    addItem(wsGroup, 'files', 'Files & History', 'folder')

    const termGroup = addGroup('Terminal')
    addItem(termGroup, 'defaults', 'Profile Defaults', 'sliders')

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

    const sysGroup = addGroup('Extensions & System')
    const packsBtn = addItem(sysGroup, 'packs', 'Extensions', 'package')
    this.packsNavBadge.hidden = true
    packsBtn.append(this.packsNavBadge)
    addItem(sysGroup, 'integrations', 'Integrations', 'plug')
    addItem(sysGroup, 'keys', 'Keyboard', 'keyboard')
    addItem(sysGroup, 'general', 'General & Updates', 'settings')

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
        if (this.searchQuery || this.modifiedOnly) {
          e.preventDefault()
          e.stopPropagation()
          this.searchInput.value = ''
          this.searchQuery = ''
          this.searchClearBtn.hidden = true
          this.modifiedOnly = false
          this.recentlyReverted.clear()
          this.modifiedPill.classList.remove('active')
          this.modifiedPill.setAttribute('aria-pressed', 'false')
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
        this.syncFromState()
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
      this.searchQuery = ''
      this.searchInput.value = ''
      this.searchClearBtn.hidden = true
      this.modifiedOnly = false
      this.recentlyReverted.clear()
      this.modifiedPill.classList.remove('active')
      this.modifiedPill.setAttribute('aria-pressed', 'false')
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
    const hadDefTerm = Boolean(this.defaultTerminal?.available)
    void Promise.all([
      api.updates.get().catch(() => null),
      api.platform === 'win32' ? api.defaultTerminal.get().catch(() => null) : Promise.resolve(null),
      api.packs.list().catch(() => null)
    ]).then(([u, dt, packs]) => {
      if (u) this.updateState = u
      if (dt) this.defaultTerminal = dt
      if (packs) this.applyLoadedPacks(packs)
      if (this.isOpen && this.mountedPage === 'general') {
        const nowDefTerm = Boolean(this.defaultTerminal?.available)
        if (nowDefTerm !== hadDefTerm) this.mountPage('general', true)
        else this.syncFromState()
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
    const nextSig = packs
      .filter((p) => p.installed)
      .map((p) => p.manifest.id)
      .sort()
      .join('|')
    if (nextSig !== this.installedPacksSig) {
      this.installedPacksSig = nextSig
      if (this.isOpen && this.mountedPage.startsWith('profile:')) {
        this.mountPage(this.mountedPage, true)
      }
    }
  }

  private isPackInstalled(id: string, predicate?: (p: PackStatus) => boolean): boolean {
    return this.installedPacks.some((p) => p.installed && (p.manifest.id === id || (predicate ? predicate(p) : false)))
  }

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

    if (this.searchQuery || this.modifiedOnly) {
      this.searchQuery = ''
      this.searchInput.value = ''
      this.searchClearBtn.hidden = true
      this.modifiedOnly = false
      this.recentlyReverted.clear()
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
      this.packsNavBadge.title = `${installed.length} extension${installed.length === 1 ? '' : 's'} installed`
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
    const defId = st.effective.general.defaultProfile || ''
    const sig =
      `${activeId}|${defId}|` +
      st.profiles.map((p) => `${p.id}:${p.name}:${p.icon}:${p.accent}:${p.hidden ? 1 : 0}:${p.detected ? 1 : 0}`).join('|')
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
    addBtn.append(svgIcon('plus', 'st-ic-sm'), h('span', 'st-nav-label', 'New Profile'))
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
          showToast('Could not launch profile as Administrator.', 'error', { detail: String(err) })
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

    for (const entry of this.allIndexedEntries(st)) {
      if (this.isValueModified(st, entry.path)) count++
    }
    for (const p of st.profiles) {
      const userProf = (user.profiles as Record<string, Record<string, unknown>> | undefined)?.[p.id]
      if (!userProf) continue
      for (const leaf of flattenLeafPaths(userProf)) {
        if (this.isValueModified(st, ['profiles', p.id, ...leaf])) count++
      }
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
    this.modifiedPill.textContent = count > 0 ? `@modified (${count})` : '@modified'
  }

  private syncFromState(): void {
    const st = this.effectiveStateWithDrafts()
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

    if (this.searchQuery || this.modifiedOnly) {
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

    // If user manually edited a setting that was in recentlyReverted, drop the reverted record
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
      if (this.isOpen && (this.searchQuery || this.modifiedOnly)) this.renderSearchResults()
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
    this.pageHost.classList.toggle('st-canvas-fullbleed', pageId === 'packs')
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
        resetSetting: (path) => this.resetSetting(path),
        onNavigate: (pageId, settingPath) => this.navigateTo(pageId, settingPath),
        onOpenNewWindow: (profileId) => this.onOpenNewWindow(profileId),
        onPacksLoaded: (packs) => this.applyLoadedPacks(packs),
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
        showToast('No Windows Terminal schemes were found on this machine.', 'info', {
          detail: 'You can import a JSON, .itermcolors, or Ghostty theme from Color Schemes.',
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
          return { source: 'shell default', value: defaultSchemeForShell(prof.shellKind) }
        }
        if (rest.length === 1 && topKey === 'cursorStyle' && !Object.prototype.hasOwnProperty.call(userPd, 'cursorStyle') && prof) {
          return { source: 'shell default', value: defaultCursorForShell(prof.shellKind) }
        }
        const defVal = getPath(st.effective.profileDefaults, rest)
        if (defVal !== undefined) return { source: 'Profile Defaults', value: defVal }
      }
      if (rest.length === 1) {
        if (topKey === 'command' || topKey === 'startIn') return { source: 'profile default', value: '' }
        if (topKey === 'hidden') return { source: 'profile default', value: false }
        if (topKey === 'env') return { source: 'profile default', value: {} }
      }
      return { source: 'profile default', value: undefined }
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
      formatDefault?: (v: unknown) => string
      onReset?: () => void
    }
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
        triggerLabel.textContent = cur || opts?.placeholder || 'System default'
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

  // ---- Fallback Font Chain Editor (Only Installed Fonts as Quick Suggestions) ----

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

    // Quick-add row populated strictly from ACTUALLY installed fonts (no hardcoded missing fonts)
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

  // ---- Background Image Controls ----

  private addBackgroundControls(parent: HTMLElement, basePath: Path, showInheritedPill: boolean): void {
    const imgPath = [...basePath, 'image']
    const { ctrlSlot: imgSlot, syncIndicator: syncImgInd } = this.createFieldShell(parent, imgPath, 'Background Image', {
      hint: 'PNG, JPEG, WebP, GIF, or SVG displayed behind terminal text.',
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

  // ---- Key-Value Editor ----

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
    this.pageHeader('Appearance', 'Theme, accent color, interface font, and default layout.')

    const themeCard = this.card('Theme & Accent')
    this.addSegmented(themeCard, ['general', 'theme'], 'Color Theme', [
      ['system', 'System'],
      ['light', 'Light'],
      ['dark', 'Dark']
    ])
    this.addColorSwatches(themeCard, ['general', 'accentColor'], 'Accent Color')
    this.addFontPicker(themeCard, ['general', 'uiFontFamily'], 'Interface Font', {
      monospaceDefault: false,
      placeholder: 'System default',
      hint: 'Used for menus, sidebars, and dialogs.',
      onSelectValue: (val) => {
        const trimmed = val.trim()
        this.setSetting(['general', 'uiFontFamily'], trimmed, 0)
        this.setSetting(['general', 'uiFont'], trimmed ? 'custom' : 'sans', 0)
      },
      onReset: () => {
        this.resetSetting(['general', 'uiFontFamily'])
        this.resetSetting(['general', 'uiFont'])
      }
    })

    const wsCard = this.card('Workspace & Tabs')
    this.addSegmented(wsCard, ['general', 'defaultLayout'], 'Default Layout', [
      ['workspace', 'Workspace'],
      ['terminal', 'Terminal'],
      ['reader', 'Reader']
    ])
    this.addToggle(wsCard, ['general', 'singleTabBarHide'], 'Hide tab bar with a single tab')

    const shellCard = this.card(api.platform === 'win32' ? 'Default Shell & Handoff' : 'Default Shell')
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
      { hint: 'Used when opening a new terminal tab or window.' }
    )
    if (api.platform === 'win32') {
      this.addSegmented(
        shellCard,
        ['general', 'handoffWindowing'],
        'Console Handoff Behavior',
        [
          ['newWindow', 'New Window'],
          ['reuseSameShell', 'Reuse Window']
        ],
        { hint: 'Controls whether external console launches open a new window or reuse an existing one.' }
      )
    }
  }

  private buildWindowPage(): void {
    this.pageHeader('Window & Chrome', 'Window backdrop, translucency, tab density, and window behavior.')

    const surfCard = this.card('Surface & Translucency')

    const isWin10 =
      api.platform === 'win32' &&
      typeof api.sys.windowsBuild === 'number' &&
      api.sys.windowsBuild > 0 &&
      api.sys.windowsBuild < 22000

    const platformMaterials: [WindowMaterial, string][] =
      api.platform === 'win32'
        ? isWin10
          ? [
              ['solid', 'Solid'],
              ['acrylic', 'Acrylic']
            ]
          : [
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

    this.addSlider(surfCard, ['window', 'opacity'], 'Background Opacity', {
      min: 0.4,
      max: 1.0,
      step: 0.02,
      format: (v) => `${Math.round(v * 100)}%`,
      hint: 'Adjusts surface translucency while keeping text and menus opaque.'
    })
    this.addSlider(surfCard, ['window', 'unfocusedDim'], 'Unfocused Window Dimming', {
      min: 0,
      max: 0.5,
      step: 0.02,
      format: (v) => (v <= 0 ? 'Off' : `${Math.round(v * 100)}%`)
    })
    this.addToggle(surfCard, ['window', 'opaqueInAltScreen'], 'Solid background in full-screen terminal apps', {
      hint: 'Keeps Vim, htop, and full-screen TUIs opaque when translucency is enabled.'
    })

    const chromeCard = this.card('Chrome & Positioning')
    this.addSegmented(chromeCard, ['window', 'tabBarDensity'], 'Tab Bar Density', [
      ['compact', 'Compact'],
      ['comfortable', 'Comfortable']
    ])
    this.addToggle(chromeCard, ['window', 'alwaysOnTop'], 'Always on Top', {
      hint: 'Keeps the window above other windows.'
    })
  }

  private buildEditorPage(): void {
    this.pageHeader('Editor & Markdown', 'Code editor typography and Markdown viewing preferences.')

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
      hint: 'Scrolls to updated lines when an external tool modifies an open file.'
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
      hint: 'Relative path for pasted images. ${doc} expands to the document name.'
    })

    const modesCard = this.card('Markdown Reading & Focus')
    this.addToggle(modesCard, ['editor', 'markdownTypewriter'], 'Typewriter Scrolling', {
      hint: 'Keeps the active line vertically centered while typing.'
    })
    this.addToggle(modesCard, ['editor', 'markdownFocus'], 'Focus Mode', {
      hint: 'Dims surrounding paragraphs while editing the active block.'
    })
    this.addToggle(modesCard, ['editor', 'markdownOutline'], 'Show Document Outline')
    this.addToggle(modesCard, ['editor', 'markdownAlwaysDarkCode'], 'Always Render Code Blocks Dark')
  }

  private buildFilesPage(): void {
    this.pageHeader('Files & History', 'File explorer behavior and local command history storage.')

    const filesCard = this.card('File Explorer')
    this.addToggle(filesCard, ['files', 'sync'], 'Follow Terminal Folder', {
      hint: 'Automatically reveals the active terminal’s folder in the file tree when you cd.'
    })
    this.addToggle(filesCard, ['files', 'showHidden'], 'Show Hidden Files')
    this.addToggle(filesCard, ['files', 'confirmDelete'], 'Confirm Before Trashing Files')

    const memCard = this.card('Command History')
    this.addToggle(memCard, ['history', 'enabled'], 'Record Commands', {
      hint: 'Stores commands, exit codes, and durations locally for search.'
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
      h('div', 'st-row-hint', 'Permanently removes recorded commands and captured outputs from this device.')
    )
    const clearBtn = h('button', 'st-btn st-btn-danger', 'Clear History…')
    clearBtn.type = 'button'
    clearBtn.addEventListener('click', async () => {
      const choice = await api.confirm(
        'Clear all command history?',
        'All recorded commands and captured outputs will be permanently deleted.',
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
      hint: 'Renders ligatures such as ->, !==, and === when supported by the font.',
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
    this.addColorSwatches(colorCard, p('cursorColor'), 'Cursor Color Override', {
      allowEmpty: true,
      hint: 'Leave blank to use the active color scheme cursor color.',
      showInheritedPill: isProfileOverride
    })

    const bgCard = this.card('Background')
    this.addBackgroundControls(bgCard, p('background'), isProfileOverride)

    const clipCard = this.card('Clipboard & Paste')
    this.addToggle(clipCard, p('trimTrailingNewlineOnPaste'), 'Strip trailing newline on paste', {
      hint: 'Prevents pasted commands from running immediately before you press Enter.',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(clipCard, p('confirmMultilinePaste'), 'Confirm Multi-Line Paste', {
      showInheritedPill: isProfileOverride
    })
    this.addToggle(clipCard, p('copyOnSelect'), 'Copy on Select', { showInheritedPill: isProfileOverride })
    this.addToggle(clipCard, p('rightClickPastes'), 'Right-Click Pastes', {
      hint: 'Hold Shift and right-click to open the context menu.',
      showInheritedPill: isProfileOverride
    })
    this.addToggle(clipCard, p('trimTrailingWhitespace'), 'Trim Trailing Whitespace on Copy', {
      showInheritedPill: isProfileOverride
    })
    this.addSegmented(
      clipCard,
      p('osc52Clipboard'),
      'OSC 52 Clipboard Access',
      [
        ['write', 'Write Only'],
        ['both', 'Read & Write'],
        ['off', 'Off']
      ],
      { hint: 'Allows remote tmux and SSH sessions to access the local clipboard.', showInheritedPill: isProfileOverride }
    )

    const behCard = this.card('Behavior & Splits')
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
  }

  private buildDefaultsPage(): void {
    this.pageHeader(
      'Profile Defaults',
      'Shared typography, color scheme, background, clipboard, and terminal behavior inherited by all profiles.'
    )
    this.buildTerminalFields(['profileDefaults'], false)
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
    this.addText(idCard, base('startIn'), 'Start Folder', {
      placeholder: 'Active workspace folder',
      hint: 'Leave blank for the workspace folder, or use ~ for your home folder.',
      browseFolder: true
    })
    this.addToggle(idCard, base('hidden'), 'Hide from Profile Menu')

    const envCard = this.card('Environment Variables', 'Passed only to terminals launched with this profile.')
    this.addKeyValueEditor(envCard, base('env'), {
      keyPlaceholder: 'VARIABLE_NAME',
      valPlaceholder: 'Value',
      validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
      keyError: 'Variable names must start with a letter or underscore.'
    })

    // Per-profile terminal overrides
    this.buildTerminalFields(['profiles', id], true)

    // Dynamic "Installed Extensions" section ONLY when compatible extensions are installed (#14)
    this.buildProfileExtensionsSection(profile)
  }

  private buildProfileExtensionsSection(profile: Profile): void {
    const hasP10k = this.isPackInstalled('zsh-powerlevel10k', (p) => p.manifest.provides.prompt === 'p10k')
    const hasZshPlugins = this.isPackInstalled('zsh-powerlevel10k', (p) => Boolean(p.manifest.provides.zshPlugins))
    const hasStarship = this.isPackInstalled('starship', (p) => p.manifest.provides.prompt === 'starship')
    const hasMsys2 = this.isPackInstalled('msys2-zsh')

    const canP10k = hasP10k && profile.shellKind === 'zsh'
    const canZshPlugins = hasZshPlugins && profile.shellKind === 'zsh'
    const canStarship =
      hasStarship && ['zsh', 'bash', 'pwsh', 'powershell', 'fish', 'cmd'].includes(profile.shellKind)
    const isPosix = profile.shellKind === 'zsh' || profile.shellKind === 'bash'

    if (!canP10k && !canStarship && !canZshPlugins && !(hasMsys2 && isPosix)) return

    if (canP10k || canStarship || canZshPlugins) {
      const extCard = this.card('Installed Extensions', 'Options provided by extensions installed for this shell.')

      if (canP10k || canStarship) {
        const promptOptions: [PromptStyle, string][] = [['auto', 'Auto']]
        if (canStarship) promptOptions.push(['starship', 'Starship'])
        if (canP10k) {
          promptOptions.push(['rainbow', 'P10k Rainbow'], ['lean', 'P10k Lean'])
        }
        promptOptions.push(['none', 'Off'])

        this.addSegmented(extCard, ['profiles', profile.id, 'promptStyle'], 'Prompt Style', promptOptions, {
          hint: 'Applies to new terminal tabs for this profile.',
          showInheritedPill: true
        })
      }

      if (canZshPlugins) {
        const pluginRow = h('div', 'st-row')
        const text = h('div', 'st-row-text')
        text.append(
          h('div', 'st-row-title', 'Powerlevel10k & Zsh Plugins'),
          h('div', 'st-row-hint', 'Manage autosuggestions, syntax highlighting, completions, and aliases.')
        )
        const openBtn = h('button', 'st-btn st-btn-sm', 'Configure in Extensions')
        openBtn.type = 'button'
        openBtn.addEventListener('click', () => {
          this.navigate('packs')
          this.packsPage?.focusPack('zsh-powerlevel10k')
        })
        pluginRow.append(text, openBtn)
        extCard.append(pluginRow)
      }
    }

    if (hasMsys2 && isPosix) {
      const aliasCard = this.card('Zsh / Bash Aliases', 'Shared aliases loaded in new Zsh and Bash tabs.')
      this.addKeyValueEditor(aliasCard, ['shell', 'aliases'], {
        keyPlaceholder: 'Alias (e.g. ll)',
        valPlaceholder: 'Command (e.g. ls -la)',
        validateKey: (k) => /^[\w.+-]+$/.test(k),
        keyError: 'Alias names may contain letters, numbers, and _ . + -'
      })

      const envCard = this.card('Shared Shell Environment', 'Injected into new terminal tabs.')
      this.addKeyValueEditor(envCard, ['shell', 'env'], {
        keyPlaceholder: 'VARIABLE_NAME',
        valPlaceholder: 'Value',
        validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
        keyError: 'Variable names must start with a letter or underscore.'
      })

      const pathCard = this.card('Extra PATH Folders', 'Appended to PATH in new terminal tabs, one per line.')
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

  // ---- Keyboard Page ----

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

  // ---- General & Updates + Windows Default Terminal ----

  private buildGeneralPage(): void {
    this.pageHeader('General & Updates', 'Session behavior, default terminal handoff, and updates.')

    const sessCard = this.card('Session')
    this.addToggle(sessCard, ['general', 'confirmClose'], 'Confirm Before Closing Running Terminals', {
      hint: 'Prompts before closing a window or tab with an active process.'
    })
    this.addToggle(sessCard, ['general', 'restoreSession'], 'Restore Previous Workspace on Launch')

    const dt = this.defaultTerminal
    if (dt?.available) {
      const dtCard = this.card('Windows Default Terminal')
      const row = h('div', 'st-row')
      const text = h('div', 'st-row-text')
      const lbl = h('label', 'st-row-title', 'Open Console Programs in byndery')
      lbl.htmlFor = 'st-default-terminal'
      let hint = 'Routes console programs launched from Start or Run into byndery.'
      if (!dt.supported) hint = 'Requires Windows 11 22H2 or later.'
      else if (!dt.terminalProxy) hint += ' Requires Windows Terminal to be installed for OS handoff.'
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
            else showToast(next.enabled ? 'Default terminal enabled.' : 'Default terminal disabled.', 'success')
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
        upHost.append(h('div', 'st-row-hint st-card-pad-all', 'Checking version…'))
        return
      }

      if (u.supportsAutoUpdate) {
        const autoRow = h('div', 'st-row')
        const text = h('div', 'st-row-text')
        const lbl = h('label', 'st-row-title', 'Automatically Install Updates')
        lbl.htmlFor = 'st-auto-update'
        text.append(lbl, h('div', 'st-row-hint', 'Downloads updates in the background and applies them on exit.'))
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

  // ---- Dynamic Search Index & @modified View (with Lingering Reverted Rows + Undo) ----

  private allIndexedEntries(st: SettingsState): SearchEntry[] {
    const entries: SearchEntry[] = [...this.searchIndex]

    const hasP10k = this.isPackInstalled('zsh-powerlevel10k', (p) => p.manifest.provides.prompt === 'p10k' || Boolean(p.manifest.provides.zshPlugins))
    const hasStarship = this.isPackInstalled('starship', (p) => p.manifest.provides.prompt === 'starship')
    const hasMsys2 = this.isPackInstalled('msys2-zsh')

    // Only surface add-on settings in search when installed OR when modified by the user (#14)
    if (hasP10k || hasStarship || this.isValueModified(st, ['profileDefaults', 'promptStyle'])) {
      const targetPack = hasStarship && !hasP10k ? 'starship' : 'zsh-powerlevel10k'
      entries.push({
        pageId: 'packs',
        pageLabel: 'Extensions',
        section: hasP10k ? 'Powerlevel10k' : 'Starship',
        label: 'Prompt Style',
        path: ['profileDefaults', 'promptStyle'],
        synonyms: ['starship', 'p10k', 'powerlevel10k', 'rainbow', 'lean'],
        onOpen: () => {
          this.navigate('packs')
          this.packsPage?.focusPack(targetPack)
        }
      })
    }

    for (const [key, rawLabel, hint] of SHELL_PLUGINS) {
      const p: Path = ['shell', 'plugins', key]
      if (hasP10k || this.isValueModified(st, p)) {
        entries.push({
          pageId: 'packs',
          pageLabel: 'Extensions',
          section: 'Powerlevel10k & Zsh Plugins',
          label: rawLabel.replace(/colours/gi, 'highlighting'),
          hint,
          path: p,
          synonyms: ['zsh', 'plugin', key],
          onOpen: () => {
            this.navigate('packs')
            this.packsPage?.focusPack('zsh-powerlevel10k')
          }
        })
      }
    }

    const shellEnvEntries: [string, Path, string[]][] = [
      ['Shared Aliases', ['shell', 'aliases'], ['zsh', 'bash', 'aliases']],
      ['Shared Environment Variables', ['shell', 'env'], ['env', 'export', 'variables']],
      ['Extra PATH Folders', ['shell', 'path'], ['path', 'bin', 'folders']]
    ]
    for (const [label, path, synonyms] of shellEnvEntries) {
      if (hasMsys2 || this.isValueModified(st, path)) {
        entries.push({
          pageId: 'packs',
          pageLabel: 'Extensions',
          section: 'MSYS2 + Zsh',
          label,
          path,
          synonyms,
          onOpen: () => {
            this.navigate('packs')
            this.packsPage?.focusPack('msys2-zsh')
          }
        })
      }
    }

    return entries
  }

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

    // Drop any reverted records that became modified again (skip in-flight resets awaiting IPC)
    for (const [k, rec] of this.recentlyReverted) {
      if (rec.pending || this.inFlightResets.has(k)) continue
      if (this.isValueModified(st, rec.entry.path)) {
        this.recentlyReverted.delete(k)
      }
    }

    const head = h('div', 'st-page-head')
    const headText = h('div', 'st-page-head-text')
    const title = this.modifiedOnly
      ? q
        ? `Modified settings matching "${q}"`
        : 'Modified Settings'
      : `Search results for "${q}"`
    headText.append(h('h2', 'st-page-title', title))
    head.append(headText)

    if (this.modifiedOnly && this.recentlyReverted.size > 0) {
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

    // Gather dynamic entries (indexed + profile overrides)
    const entries: SearchEntry[] = [...this.allIndexedEntries(st)]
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
      return best > -Infinity ? { score: best, hits: labelMatch?.hits ?? [] } : null
    }

    for (const entry of entries) {
      const k = pathKey(entry.path)
      const rev = this.modifiedOnly ? this.recentlyReverted.get(k) : undefined
      const isPendingRev = Boolean(rev && (rev.pending || this.inFlightResets.has(k)))
      const modified = !isPendingRev && this.isValueModified(st, entry.path)
      if (this.modifiedOnly && !modified && !rev) continue

      const scored = scoreQuery(entry)
      if (!scored) continue
      seenKeys.add(k)
      matches.push({ entry, score: scored.score, labelHits: scored.hits, onOpen: entry.onOpen, reverted: modified ? undefined : rev })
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

    // Include modified custom schemes & keybindings in @modified
    if (this.modifiedOnly) {
      const userSchemes = (st.user.schemes ?? {}) as Record<string, ColorScheme>
      for (const [id, sc] of Object.entries(userSchemes)) {
        if (this.inFlightResets.has(pathKey(['schemes', id]))) continue
        const entry: SearchEntry = {
          pageId: 'schemes',
          pageLabel: 'Color Schemes',
          section: 'Custom Scheme',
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
          pageLabel: 'Keyboard',
          section: 'Shortcut Override',
          label: act?.label ?? id,
          path: ['keys', id],
          synonyms: [],
          formatValue: () => (keys.length ? keys.map(formatKey).join(', ') : 'Unbound')
        }
        if (!scoreQuery(entry)) continue
        seenKeys.add(pathKey(entry.path))
        matches.push({ entry, score: 1, labelHits: [] })
      }

      // Append any remaining lingering reverted items (e.g. reverted profile overrides, custom schemes, or keys)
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
          this.modifiedOnly ? 'No settings have been modified from defaults.' : 'No matching settings.'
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
      title.title = entry.path.join('.')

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
        const val = this.valueAt(st, entry.path)
        const valText = entry.formatValue ? entry.formatValue(val) : formatValueShort(val)
        if (valText) right.append(h('span', 'st-search-val', valText))

        if (this.isValueModified(st, entry.path)) {
          const resetBtn = h('button', 'st-reset-btn visible')
          resetBtn.type = 'button'
          resetBtn.title = 'Reset to default'
          resetBtn.setAttribute('aria-label', `Reset ${entry.label}`)
          resetBtn.append(svgIcon('undo', 'st-ic-xs'))
          resetBtn.addEventListener('click', (e) => {
            e.stopPropagation()
            if (this.modifiedOnly) {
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
    // Immediate optimistic update so row settles cleanly without flashing away
    this.renderSearchResults()
  }
}

// ---- Pure Helpers ----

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
  if (entry.path[0] === 'schemes') return 'Removed custom scheme'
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
    // Appearance
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Accent', label: 'Color Theme', path: ['general', 'theme'], synonyms: ['dark', 'light', 'system', 'mode'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Accent', label: 'Accent Color', path: ['general', 'accentColor'], synonyms: ['brand', 'highlight', 'tint'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Theme & Accent', label: 'Interface Font', path: ['general', 'uiFontFamily'], synonyms: ['ui font', 'font family'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Workspace & Tabs', label: 'Default Layout', path: ['general', 'defaultLayout'], synonyms: ['workspace', 'terminal', 'reader'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Workspace & Tabs', label: 'Hide tab bar with a single tab', path: ['general', 'singleTabBarHide'], synonyms: ['single tab', 'minimal'] },
    { pageId: 'appearance', pageLabel: 'Appearance', section: 'Default Shell', label: 'Default Shell Profile', path: ['general', 'defaultProfile'], synonyms: ['zsh', 'pwsh', 'bash', 'cmd', 'profile'] },

    // Window & Chrome
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Surface & Translucency', label: 'Background Opacity', path: ['window', 'opacity'], synonyms: ['window opacity', 'transparent', 'transparency', 'alpha'] },
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Surface & Translucency', label: 'Unfocused Window Dimming', path: ['window', 'unfocusedDim'], synonyms: ['dim', 'inactive'] },
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Surface & Translucency', label: 'Solid background in full-screen terminal apps', path: ['window', 'opaqueInAltScreen'], synonyms: ['tui', 'vim', 'htop', 'alt screen', 'opaque'] },
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Chrome & Positioning', label: 'Tab Bar Density', path: ['window', 'tabBarDensity'], synonyms: ['compact', 'comfortable', 'tabs'] },
    { pageId: 'window', pageLabel: 'Window & Chrome', section: 'Chrome & Positioning', label: 'Always on Top', path: ['window', 'alwaysOnTop'], synonyms: ['pin', 'float'] },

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
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Show Document Outline', path: ['editor', 'markdownOutline'], synonyms: ['headings', 'toc'] },
    { pageId: 'editor', pageLabel: 'Editor & Markdown', section: 'Markdown', label: 'Always Render Code Blocks Dark', path: ['editor', 'markdownAlwaysDarkCode'], synonyms: ['fenced code'] },

    // Files & History
    { pageId: 'files', pageLabel: 'Files & History', section: 'File Explorer', label: 'Follow Terminal Folder', path: ['files', 'sync'], synonyms: ['cd', 'cwd', 'explorer', 'sync'] },
    { pageId: 'files', pageLabel: 'Files & History', section: 'File Explorer', label: 'Show Hidden Files', path: ['files', 'showHidden'], synonyms: ['dotfiles'] },
    { pageId: 'files', pageLabel: 'Files & History', section: 'File Explorer', label: 'Confirm Before Trashing Files', path: ['files', 'confirmDelete'], synonyms: ['delete'] },
    { pageId: 'files', pageLabel: 'Files & History', section: 'Command History', label: 'Record Commands', path: ['history', 'enabled'], synonyms: ['history', 'memory'] },
    { pageId: 'files', pageLabel: 'Files & History', section: 'Command History', label: 'Capture Command Output', path: ['history', 'captureOutput'], synonyms: ['logs', 'stdout'] },
    { pageId: 'files', pageLabel: 'Files & History', section: 'Command History', label: 'Maximum Output Cache', path: ['history', 'maxOutputMb'], synonyms: ['storage', 'mb', 'disk'] },

    // Profile Defaults
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Terminal Font Family', path: ['profileDefaults', 'fontFamily'], synonyms: ['nerd font', 'meslo', 'jetbrains', 'cascadia'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Fallback Fonts', path: ['profileDefaults', 'fallbackFonts'], synonyms: ['symbols', 'cjk', 'glyphs'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Terminal Font Size', path: ['profileDefaults', 'fontSize'], synonyms: ['zoom'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Terminal Line Height', path: ['profileDefaults', 'lineHeight'], synonyms: ['spacing'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Letter Spacing', path: ['profileDefaults', 'letterSpacing'], synonyms: ['tracking'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Font Weight', path: ['profileDefaults', 'fontWeight'], synonyms: ['regular', 'medium', 'light'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Bold Weight', path: ['profileDefaults', 'fontWeightBold'], synonyms: ['bold', 'heavy'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Typography', label: 'Font Ligatures', path: ['profileDefaults', 'ligatures'], synonyms: ['arrows', 'fira'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Color Scheme', path: ['profileDefaults', 'colorScheme'], synonyms: ['palette', 'theme', 'catppuccin', 'tokyo night', 'dracula', 'nord'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Light Mode Scheme', path: ['profileDefaults', 'lightColorScheme'], synonyms: ['light palette'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Dark Mode Scheme', path: ['profileDefaults', 'darkColorScheme'], synonyms: ['dark palette'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Shape', path: ['profileDefaults', 'cursorStyle'], synonyms: ['bar', 'block', 'underline'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Blink', path: ['profileDefaults', 'cursorBlink'], synonyms: ['caret'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Colors & Cursor', label: 'Cursor Color Override', path: ['profileDefaults', 'cursorColor'], synonyms: ['caret color'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Background Image', path: ['profileDefaults', 'background', 'image'], synonyms: ['wallpaper', 'photo'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Image Opacity', path: ['profileDefaults', 'background', 'opacity'], synonyms: ['wallpaper opacity'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Image Blur', path: ['profileDefaults', 'background', 'blur'], synonyms: ['wallpaper blur'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Image Stretch', path: ['profileDefaults', 'background', 'stretch'], synonyms: ['cover', 'contain', 'fill'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Background', label: 'Image Alignment', path: ['profileDefaults', 'background', 'align'], synonyms: ['position', 'anchor'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Clipboard & Paste', label: 'Strip trailing newline on paste', path: ['profileDefaults', 'trimTrailingNewlineOnPaste'], synonyms: ['enter', 'newline', 'paste', 'auto execute', 'trim'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Clipboard & Paste', label: 'Confirm Multi-Line Paste', path: ['profileDefaults', 'confirmMultilinePaste'], synonyms: ['paste safety', 'multiline'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Clipboard & Paste', label: 'Copy on Select', path: ['profileDefaults', 'copyOnSelect'], synonyms: ['clipboard'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Clipboard & Paste', label: 'Right-Click Pastes', path: ['profileDefaults', 'rightClickPastes'], synonyms: ['paste'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Clipboard & Paste', label: 'Trim Trailing Whitespace on Copy', path: ['profileDefaults', 'trimTrailingWhitespace'], synonyms: ['copy', 'spaces'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Clipboard & Paste', label: 'OSC 52 Clipboard Access', path: ['profileDefaults', 'osc52Clipboard'], synonyms: ['ssh', 'tmux'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Terminal Padding', path: ['profileDefaults', 'padding'], synonyms: ['margin', 'spacing'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Unfocused Split Dimming', path: ['profileDefaults', 'unfocusedPaneDim'], synonyms: ['dim', 'inactive pane', 'split'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Scrollback Buffer', path: ['profileDefaults', 'scrollback'], synonyms: ['lines'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Scroll to Bottom on Input', path: ['profileDefaults', 'scrollOnInput'], synonyms: ['typing', 'auto scroll'] },
    { pageId: 'defaults', pageLabel: 'Profile Defaults', section: 'Behavior & Splits', label: 'Terminal Bell', path: ['profileDefaults', 'bellStyle'], synonyms: ['alert', 'sound', 'badge'] },

    // Extensions, Integrations & General
    { pageId: 'packs', pageLabel: 'Extensions', section: 'Sources', label: 'Download Mirror', path: ['packs', 'mirror'], synonyms: ['packs', 'optional packs', 'extensions', 'msys2', 'zsh', 'starship', 'clink', 'nerd font', 'china', 'mirror', 'ripgrep', 'fzf'] },
    { pageId: 'packs', pageLabel: 'Extensions', section: 'Sources', label: 'Custom Mirror URL', path: ['packs', 'customMirrorUrl'], synonyms: ['mirror url', 'proxy'] },
    { pageId: 'packs', pageLabel: 'Extensions', section: 'Sources', label: 'Add Extension Binaries to Terminal PATH', path: ['packs', 'addBinsToPath'], synonyms: ['cli', 'bins', 'path'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'External Editor', label: 'Default External Editor', path: ['integrations', 'defaultIde'], synonyms: ['vscode', 'cursor', 'zed', 'ide', 'editor'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'External Editor', label: 'Custom Command Template', path: ['integrations', 'customIdeCommand'], synonyms: ['ide command', 'custom editor'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Claude Code', label: 'Claude Code IDE Bridge', path: ['integrations', 'claudeIdeBridge'], synonyms: ['claude', 'diff', 'websocket', 'bridge'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Claude Code', label: 'Focus window on incoming files and diffs', path: ['integrations', 'claudeRespectFocus'], synonyms: ['claude focus'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'MCP Server', label: 'Local MCP Server', path: ['integrations', 'mcpServer'], synonyms: ['mcp', 'codex', 'gemini', 'antigravity', 'cursor', 'agent'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Notifications', label: 'Agent & Terminal Notifications', path: ['integrations', 'agentNotifications'], synonyms: ['osc99', 'toast'] },
    { pageId: 'integrations', pageLabel: 'Integrations', section: 'Notifications', label: 'Long-Running Command Threshold', path: ['integrations', 'longCommandNotifySeconds'], synonyms: ['timer', 'notify'] },
    { pageId: 'general', pageLabel: 'General & Updates', section: 'Session', label: 'Confirm Before Closing Running Terminals', path: ['general', 'confirmClose'], synonyms: ['quit', 'exit', 'default terminal', 'updates'] },
    { pageId: 'general', pageLabel: 'General & Updates', section: 'Session', label: 'Restore Previous Workspace on Launch', path: ['general', 'restoreSession'], synonyms: ['startup', 'session'] }
  ]

  if (isWin || isMac) {
    entries.push({
      pageId: 'window',
      pageLabel: 'Window & Chrome',
      section: 'Surface & Translucency',
      label: 'Window Material',
      path: ['window', 'material'],
      synonyms: isWin10 ? ['acrylic', 'blur', 'translucent'] : ['acrylic', 'mica', 'tabbed', 'vibrancy', 'blur', 'translucent']
    })
  }
  if (isWin) {
    entries.push(
      { pageId: 'appearance', pageLabel: 'Appearance', section: 'Default Shell', label: 'Console Handoff Behavior', path: ['general', 'handoffWindowing'], synonyms: ['default terminal', 'windowing', 'reuse'] },
      { pageId: 'integrations', pageLabel: 'Integrations', section: 'Windows Integration', label: '"Open in byndery" for folders', path: ['integrations', 'explorerMenu'], synonyms: ['windows', 'right click', 'explorer', 'folder'] },
      { pageId: 'integrations', pageLabel: 'Integrations', section: 'Windows Integration', label: '"Open with byndery" for files', path: ['integrations', 'explorerFileMenu'], synonyms: ['windows', 'right click', 'explorer', 'open with', 'file'] },
      { pageId: 'integrations', pageLabel: 'Integrations', section: 'Windows Integration', label: 'Export Git Bash path for Claude Code', path: ['integrations', 'gitBashForApps'], synonyms: ['bash', 'msys2'] },
      { pageId: 'integrations', pageLabel: 'Integrations', section: 'Windows Integration', label: 'Add Extension Binaries to Windows User PATH', path: ['integrations', 'toolsOnPath'], synonyms: ['system path', 'user path', 'cli', 'windows'] }
    )
  }

  return entries
}
