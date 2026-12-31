import './settings.css'
import type { DefaultTerminalState, DetectedIde, MenuItem, SystemFont, UpdateState } from '../../../shared/api'
import {
  UI_LOCALES,
  UI_LOCALE_NAMES,
  applyLanguagePref,
  onUiLocaleChange,
  resolveUiLocale,
  systemLanguages,
  t,
  type MessageKey
} from '../../../shared/i18n/index.ts'
import type { PackMirrorPreset } from '../../../shared/packs'
import {
  allSchemes,
  defaultCursorForShell,
  defaultSchemeForShell,
  slugifySchemeId
} from '../../../shared/schemes'
import {
  DEFAULT_SETTINGS,
  GLASS_PRESETS,
  SHELL_PLUGINS,
  deletePath,
  getPath,
  merge,
  setPath,
  type DiffLayoutPreference,
  type GlassPreset,
  type HandoffWindowing,
  type LayoutMode,
  type MarkdownViewMode,
  type Profile,
  type ProseFontMode,
  type Settings,
  type SettingsState,
  type ShellPlugin,
  type TabBarDensity,
  type UiFontMode,
  type WindowMaterial
} from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon, type IconName } from '../icons'
import { normalizeChord, type Keymap } from '../keymap'
import { showToast } from '../toast'
import {
  VS_ACCENT_PRESETS,
  createColorSetting,
  createKeyValueSetting,
  createNumberSetting,
  createRangeSetting,
  createSegmentedSetting,
  createSelectSetting,
  createSettingGroup,
  createStringListSetting,
  createTextSetting,
  createToggleSetting,
  syncGroupDividers,
  type SettingGroupHandle,
  type SettingItemHandle,
  type SettingPath,
  type SettingRowContext
} from './controls'
import { buildLiveIntegrationsStatusWidget } from './integrations-page'
import { KeybindingsView } from './keys-page'
import { buildMirrorProbeAndCustomManifestWidget } from './packs-page'
import { profileIconName } from './preview'
import {
  buildGroupedTerminalItems,
  formatQuotedArgs,
  parseQuotedArgs,
  renderFlatProfilePane
} from './profile-page'
import { SchemesView } from './schemes-page'

export { formatQuotedArgs, parseQuotedArgs }

const TERMINAL_SETTING_KEYS = [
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
const TERMINAL_KEY_SET = new Set(TERMINAL_SETTING_KEYS)
const MODIFIED_TOKEN_RE = /@modified\b/gi

interface TocSectionDef {
  id: string
  labelKey: MessageKey
  icon: IconName
  children?: { id: string; labelKey: MessageKey; icon?: IconName }[]
}

const TOC_TREE: TocSectionDef[] = [
  { id: 'commonly-used', labelKey: 'settings.toc.commonlyUsed', icon: 'sparkle' },
  {
    id: 'workbench',
    labelKey: 'settings.toc.workbench',
    icon: 'layoutWorkspace',
    children: [
      { id: 'workbench-appearance', labelKey: 'settings.toc.appearance', icon: 'palette' },
      { id: 'workbench-window', labelKey: 'settings.toc.windowMaterial', icon: 'layers' },
      { id: 'workbench-tabs', labelKey: 'settings.toc.tabsSession', icon: 'sliders' }
    ]
  },
  {
    id: 'terminal',
    labelKey: 'settings.toc.terminal',
    icon: 'terminal',
    children: [
      { id: 'terminal-defaults', labelKey: 'settings.toc.profileDefaults' },
      { id: 'terminal-profiles-slot', labelKey: 'settings.toc.profiles' },
      { id: 'terminal-shell', labelKey: 'settings.toc.shellEnvironment' },
      { id: 'terminal-history', labelKey: 'settings.toc.commandHistory', icon: 'history' }
    ]
  },
  {
    id: 'editor',
    labelKey: 'settings.toc.textEditor',
    icon: 'code',
    children: [
      { id: 'editor-font', labelKey: 'settings.toc.fontFormatting' },
      { id: 'editor-intelligence', labelKey: 'settings.toc.intelligenceLint' },
      { id: 'editor-markdown', labelKey: 'settings.toc.markdownProse', icon: 'fileMd' },
      { id: 'editor-office', labelKey: 'settings.toc.officeDocuments', icon: 'fileDoc' }
    ]
  },
  { id: 'files-git', labelKey: 'settings.toc.filesGit', icon: 'gitBranch' },
  { id: 'integrations-mirrors', labelKey: 'settings.toc.integrationsMirrors', icon: 'plug' }
]

interface SectionMeta {
  id: string
  eyebrowKey: MessageKey
  titleKey: MessageKey
  subtitleKey?: MessageKey
}

const SECTION_META: SectionMeta[] = [
  {
    id: 'commonly-used',
    eyebrowKey: 'settings.section.commonlyUsed.eyebrow',
    titleKey: 'settings.toc.commonlyUsed',
    subtitleKey: 'settings.section.commonlyUsed.subtitle'
  },
  {
    id: 'workbench-appearance',
    eyebrowKey: 'settings.toc.workbench',
    titleKey: 'settings.toc.appearance',
    subtitleKey: 'settings.section.appearance.subtitle'
  },
  {
    id: 'workbench-window',
    eyebrowKey: 'settings.toc.workbench',
    titleKey: 'settings.toc.windowMaterial',
    subtitleKey: 'settings.section.window.subtitle'
  },
  {
    id: 'workbench-tabs',
    eyebrowKey: 'settings.toc.workbench',
    titleKey: 'settings.section.tabs.title',
    subtitleKey: 'settings.section.tabs.subtitle'
  },
  {
    id: 'terminal-defaults',
    eyebrowKey: 'settings.toc.terminal',
    titleKey: 'settings.toc.profileDefaults',
    subtitleKey: 'settings.section.terminalDefaults.subtitle'
  },
  {
    id: 'terminal-shell',
    eyebrowKey: 'settings.toc.terminal',
    titleKey: 'settings.toc.shellEnvironment',
    subtitleKey: 'settings.section.terminalShell.subtitle'
  },
  {
    id: 'terminal-history',
    eyebrowKey: 'settings.toc.terminal',
    titleKey: 'settings.toc.commandHistory',
    subtitleKey: 'settings.section.terminalHistory.subtitle'
  },
  {
    id: 'editor-font',
    eyebrowKey: 'settings.toc.textEditor',
    titleKey: 'settings.toc.fontFormatting',
    subtitleKey: 'settings.section.editorFont.subtitle'
  },
  {
    id: 'editor-intelligence',
    eyebrowKey: 'settings.toc.textEditor',
    titleKey: 'settings.section.editorIntelligence.title',
    subtitleKey: 'settings.section.editorIntelligence.subtitle'
  },
  {
    id: 'editor-markdown',
    eyebrowKey: 'settings.toc.textEditor',
    titleKey: 'settings.toc.markdownProse',
    subtitleKey: 'settings.section.editorMarkdown.subtitle'
  },
  {
    id: 'editor-office',
    eyebrowKey: 'settings.toc.textEditor',
    titleKey: 'settings.toc.officeDocuments',
    subtitleKey: 'settings.section.editorOffice.subtitle'
  },
  {
    id: 'files-git',
    eyebrowKey: 'settings.section.filesGit.eyebrow',
    titleKey: 'settings.toc.filesGit',
    subtitleKey: 'settings.section.filesGit.subtitle'
  },
  {
    id: 'integrations-mirrors',
    eyebrowKey: 'settings.section.integrations.eyebrow',
    titleKey: 'settings.toc.integrationsMirrors',
    subtitleKey: 'settings.section.integrations.subtitle'
  }
]

const GLASS_PRESET_KEYS: Record<GlassPreset['id'], { name: MessageKey; desc: MessageKey }> = {
  solid: { name: 'settings.glassPreset.solid', desc: 'settings.glassPreset.solidDesc' },
  tinted: { name: 'settings.glassPreset.tinted', desc: 'settings.glassPreset.tintedDesc' },
  frosted: { name: 'settings.glassPreset.frosted', desc: 'settings.glassPreset.frostedDesc' },
  clear: { name: 'settings.glassPreset.clear', desc: 'settings.glassPreset.clearDesc' }
}

const SHELL_PLUGIN_KEYS: Record<ShellPlugin, { name: MessageKey; desc: MessageKey }> = {
  autosuggestions: {
    name: 'settings.shellPlugin.autosuggestions.name',
    desc: 'settings.shellPlugin.autosuggestions.desc'
  },
  syntaxHighlighting: {
    name: 'settings.shellPlugin.syntaxHighlighting.name',
    desc: 'settings.shellPlugin.syntaxHighlighting.desc'
  },
  completions: {
    name: 'settings.shellPlugin.completions.name',
    desc: 'settings.shellPlugin.completions.desc'
  },
  historySubstringSearch: {
    name: 'settings.shellPlugin.historySubstringSearch.name',
    desc: 'settings.shellPlugin.historySubstringSearch.desc'
  },
  gitAliases: {
    name: 'settings.shellPlugin.gitAliases.name',
    desc: 'settings.shellPlugin.gitAliases.desc'
  }
}

const SECTION_ALIASES: Record<string, string> = {
  general: 'commonly-used',
  updates: 'workbench-tabs',
  appearance: 'workbench-appearance',
  window: 'workbench-window',
  chrome: 'workbench-window',
  tabs: 'workbench-tabs',
  defaults: 'terminal-defaults',
  profiles: 'terminal-defaults',
  terminal: 'terminal-defaults',
  shell: 'terminal-shell',
  history: 'terminal-history',
  memory: 'terminal-history',
  editor: 'editor-font',
  intelligence: 'editor-intelligence',
  lint: 'editor-intelligence',
  markdown: 'editor-markdown',
  office: 'editor-office',
  files: 'files-git',
  git: 'files-git',
  packs: 'integrations-mirrors',
  extensions: 'integrations-mirrors',
  mirrors: 'integrations-mirrors',
  integrations: 'integrations-mirrors',
  mcp: 'integrations-mirrors'
}

export interface SettingsEditorCallbacks {
  getExternalState: () => SettingsState
  getActiveProfileId: () => string
  keymap: Keymap
  onOpenFile: (path: string) => void
  onOpenNewWindow: (profileId: string) => void
  onOpenTab?: (profileId: string, elevated: boolean) => void
  onOpenKeybindingsTab?: () => void
  onOpenSchemesTab?: () => void
}

interface SectionBlock {
  wrap: HTMLElement
  groups: SettingGroupHandle[]
  customWidgets: HTMLElement[]
  items: SettingItemHandle[]
}

/**
 * Byndery Signature Settings Editor (`byndery://settings` workbench tab
 * AND standalone `?view=settings` OS window).
 *
 * Built on VS Code's fast structural engine (sticky search, live count, `@modified (N)`,
 * left TOC scroll-spy, instant save, `Open JSON`, per-profile inheritance) with Linear /
 * Raycast / Apple-HIG calm grouped surface bands, horizontal split rows, inline 1-click
 * reset, and precision tactile controls.
 */
export class SettingsEditorView {
  readonly el = h('div', 'vs-settings-editor by-settings-editor')

  private localState: SettingsState | null = null
  private updateState: UpdateState | null = null
  private defaultTerminal: DefaultTerminalState | null = null
  private detectedIdes: DetectedIde[] = []
  private cachedFonts: SystemFont[] | null = null
  private fontsPromise: Promise<SystemFont[]> | null = null

  private activeSection = 'commonly-used'
  private activeProfilePageId: string | null = null
  private profilesExpanded = true
  private modifiedOnly = false
  private rawQuery = ''

  private pendingWrites = new Map<
    string,
    { path: SettingPath; value: unknown; isDefault: boolean; timer: number }
  >()

  private searchInput!: HTMLInputElement
  private countBadge!: HTMLSpanElement
  private clearBtn!: HTMLButtonElement
  private modBtn!: HTMLButtonElement
  private scopeCrumbEl!: HTMLDivElement
  private errorBanner = h('div', 'vs-settings-error')
  private tocEl = h('nav', 'vs-settings-toc')
  private profilesTocSlot = h('div', 'vs-toc-profiles')
  private tocButtons = new Map<string, HTMLButtonElement>()
  private streamWrap = h('div', 'vs-settings-stream-wrap')
  private globalStreamEl = h('div', 'vs-settings-stream')
  private profileStreamEl = h('div', 'vs-settings-stream')
  private emptySearchEl = h('div', 'vs-settings-empty')

  private sectionBlocks = new Map<string, SectionBlock>()
  private allGlobalItems: SettingItemHandle[] = []
  private activeProfileController: {
    sync: (st: SettingsState, q: string, mod: boolean) => number
    items: SettingItemHandle[]
  } | null = null
  private lastProfilesSig = ''
  private suppressScrollSpy = false

  private glassPresetBtns = new Map<GlassPreset['id'], HTMLButtonElement>()
  private glassPresetStripEl: HTMLElement | null = null
  private updatesMount = h('div', 'by-custom-group-slot')
  private defTermMount = h('div', 'by-custom-group-slot')
  private cleanups: Array<() => void> = []
  private buildCleanups: Array<() => void> = []
  private disposed = false

  // Optional embedded subviews when running inside standalone ?view=settings window
  private standaloneSubmode: 'settings' | 'keys' | 'schemes' = 'settings'
  private embeddedKeysView: KeybindingsView | null = null
  private embeddedSchemesView: SchemesView | null = null
  private bodyGrid!: HTMLDivElement

  constructor(private readonly cb: SettingsEditorCallbacks) {
    this.streamWrap.addEventListener('scroll', () => this.onStreamScroll())
    // Ctrl+F focuses search inside Settings editor
    this.el.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        e.stopPropagation()
        this.searchInput.focus()
        this.searchInput.select()
      }
    })
    this.build()
    this.bindBackendEvents()
    this.hydrateAsyncMetadata()
  }

  private state(): SettingsState {
    const base = this.localState ?? this.cb.getExternalState()
    if (!this.pendingWrites.size) return base
    const nextUser = structuredClone(base.user) as Record<string, unknown>
    for (const { path, value, isDefault } of this.pendingWrites.values()) {
      if (isDefault) deletePath(nextUser, path)
      else setPath(nextUser, path, value)
    }
    const nextEff = merge(DEFAULT_SETTINGS, nextUser) as Settings
    return {
      ...base,
      effective: nextEff,
      user: nextUser as SettingsState['user']
    }
  }

  private bindBackendEvents(): void {
    this.cleanups.push(
      api.settings.onChange((s) => {
        if (this.disposed) return
        this.localState = s
        this.syncAll()
      }),
      api.updates.onChange((u) => {
        if (this.disposed) return
        this.updateState = u
        this.renderUpdatesWidget()
        this.applyFilter()
      }),
      onUiLocaleChange(() => {
        if (this.disposed) return
        this.rebuildForLocale()
      })
    )
  }

  private disposeBuildCleanups(): void {
    for (const cleanup of this.buildCleanups.splice(0)) {
      try {
        cleanup()
      } catch {
        // Ignore teardown failures on rebuilt child widgets
      }
    }
  }

  private rebuildForLocale(): void {
    const savedScrollTop = this.streamWrap.scrollTop
    const savedQuery = this.rawQuery
    const savedModified = this.modifiedOnly
    const savedProfileId = this.activeProfilePageId
    const savedSection = this.activeSection
    const savedSubmode = this.standaloneSubmode
    const focusWasSearch = document.activeElement === this.searchInput
    const selStart = focusWasSearch ? this.searchInput.selectionStart : null
    const selEnd = focusWasSearch ? this.searchInput.selectionEnd : null

    this.disposeBuildCleanups()
    this.tocEl.replaceChildren()
    this.tocButtons.clear()
    this.profilesTocSlot.replaceChildren()
    this.lastProfilesSig = ''
    this.emptySearchEl.replaceChildren()
    this.streamWrap.replaceChildren()
    this.el.replaceChildren()

    this.build()
    this.renderUpdatesWidget()
    this.renderDefaultTerminalWidget()

    this.rawQuery = savedQuery
    this.searchInput.value = savedQuery
    this.modifiedOnly = savedModified
    this.activeSection = savedSection

    if (savedProfileId) {
      this.openProfilePage(savedProfileId, true)
    } else {
      this.syncAll()
    }

    if (savedSubmode !== 'settings') {
      this.switchStandaloneSubmode(savedSubmode)
    }

    this.suppressScrollSpy = true
    this.streamWrap.scrollTop = savedScrollTop
    window.setTimeout(() => {
      this.suppressScrollSpy = false
    }, 60)

    if (focusWasSearch) {
      this.searchInput.focus()
      if (selStart != null && selEnd != null) {
        this.searchInput.setSelectionRange(selStart, selEnd)
      }
    }
  }

  private hydrateAsyncMetadata(): void {
    void Promise.all([
      api.updates.get().catch(() => null),
      api.platform === 'win32' ? api.defaultTerminal.get().catch(() => null) : Promise.resolve(null),
      api.editors.detect().catch(() => [] as DetectedIde[])
    ]).then(([u, dt, ides]) => {
      if (this.disposed) return
      if (u) this.updateState = u
      if (dt) this.defaultTerminal = dt
      if (ides.length) this.detectedIdes = ides
      this.renderUpdatesWidget()
      this.renderDefaultTerminalWidget()
      this.syncAll()
    })
  }

  private loadSystemFonts(): Promise<SystemFont[]> {
    if (this.cachedFonts) return Promise.resolve(this.cachedFonts)
    if (!this.fontsPromise) {
      this.fontsPromise = api.fonts
        .list()
        .then((list) => {
          this.cachedFonts = list
          return list
        })
        .catch(() => {
          this.fontsPromise = null
          return []
        })
    }
    return this.fontsPromise
  }

  // ---- Value & Default Inspection ----

  private getValue(st: SettingsState, path: SettingPath): unknown {
    if (path[0] === 'profiles' && path.length >= 3) {
      const p = st.profiles.find((x) => x.id === path[1])
      return p ? getPath(p, path.slice(2)) : undefined
    }
    return getPath(st.effective, path)
  }

  private inheritedDefault(st: SettingsState, path: SettingPath): { source: string; value: unknown } {
    if (path[0] === 'profiles' && path.length >= 3) {
      const profileId = path[1]
      const rest = path.slice(2)
      const topKey = rest[0]
      if (topKey && TERMINAL_KEY_SET.has(topKey)) {
        const userPd = (st.user.profileDefaults as Record<string, unknown> | undefined) ?? {}
        const prof = st.profiles.find((p) => p.id === profileId)
        if (
          rest.length === 1 &&
          topKey === 'colorScheme' &&
          !Object.prototype.hasOwnProperty.call(userPd, 'colorScheme') &&
          prof
        ) {
          return { source: t('settings.sourceDefaults'), value: defaultSchemeForShell(prof.shellKind) }
        }
        if (
          rest.length === 1 &&
          topKey === 'cursorStyle' &&
          !Object.prototype.hasOwnProperty.call(userPd, 'cursorStyle') &&
          prof
        ) {
          return { source: t('settings.sourceDefaults'), value: defaultCursorForShell(prof.shellKind) }
        }
        return { source: t('settings.sourceProfileDefaults'), value: getPath(st.effective.profileDefaults, rest) }
      }
      if (rest.length === 1) {
        if (topKey === 'command' || topKey === 'startIn') return { source: t('settings.sourceDefault'), value: '' }
        if (topKey === 'args') return { source: t('settings.sourceDefault'), value: [] }
        if (topKey === 'hidden') return { source: t('settings.sourceDefault'), value: false }
        if (topKey === 'env') return { source: t('settings.sourceDefault'), value: {} }
      }
      return { source: t('settings.sourceDefault'), value: undefined }
    }
    return { source: t('settings.sourceDefault'), value: getPath(DEFAULT_SETTINGS, path) }
  }

  private isModified(st: SettingsState, path: SettingPath): boolean {
    if (getPath(st.user, path) === undefined) return false
    if (path[0] === 'keys' && path.length === 2) {
      const id = path[1]
      const act = this.cb.keymap.get(id)
      const uVal = (st.user.keys as Record<string, string[] | undefined> | undefined)?.[id]
      if (uVal === undefined) return false
      if (!act) return true
      return !deepEqual(uVal.map(normalizeChord), act.keys.map(normalizeChord))
    }
    const { value: defVal } = this.inheritedDefault(st, path)
    if (defVal !== undefined) {
      return !deepEqual(this.getValue(st, path), defVal)
    }
    return true
  }

  private setValue(path: SettingPath, value: unknown, debounceMs = 0): void {
    const key = path.join('\u0001')
    const existing = this.pendingWrites.get(key)
    if (existing) window.clearTimeout(existing.timer)

    const { value: defVal } = this.inheritedDefault(this.state(), path)
    const isDef = defVal !== undefined && deepEqual(value, defVal)

    if (debounceMs > 0) {
      const timer = window.setTimeout(() => {
        this.pendingWrites.delete(key)
        if (isDef) void this.commitReset(path)
        else void this.commitSet(path, value)
      }, debounceMs)
      this.pendingWrites.set(key, { path, value, isDefault: isDef, timer })
      this.syncAll()
      return
    }

    this.pendingWrites.delete(key)
    if (isDef) void this.commitReset(path)
    else void this.commitSet(path, value)
  }

  private resetValue(path: SettingPath): void {
    const key = path.join('\u0001')
    const existing = this.pendingWrites.get(key)
    if (existing) {
      window.clearTimeout(existing.timer)
      this.pendingWrites.delete(key)
    }
    void this.commitReset(path)
  }

  flushPendingWrites(): void {
    for (const [k, w] of this.pendingWrites) {
      window.clearTimeout(w.timer)
      this.pendingWrites.delete(k)
      if (w.isDefault) void this.commitReset(w.path)
      else void this.commitSet(w.path, w.value)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.flushPendingWrites()
    this.disposeBuildCleanups()
    this.embeddedKeysView?.dispose()
    this.embeddedSchemesView?.dispose()
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup()
      } catch {
        // Ignore teardown failures on individual listeners
      }
    }
  }

  private async commitSet(path: SettingPath, value: unknown): Promise<void> {
    try {
      this.localState = await api.settings.set(path, value)
      if (path[0] === 'general' && path[1] === 'language') {
        void applyLanguagePref(this.localState.effective.general.language)
      }
      this.syncAll()
    } catch (err) {
      showToast(t('settings.saveFailed'), 'error', { detail: String(err) })
    }
  }

  private async commitReset(path: SettingPath): Promise<void> {
    try {
      this.localState = await api.settings.reset(path)
      if (path[0] === 'general' && path[1] === 'language') {
        void applyLanguagePref(this.localState.effective.general.language)
      }
      this.syncAll()
    } catch (err) {
      showToast(t('settings.resetFailed'), 'error', { detail: String(err) })
    }
  }

  // ---- DOM Construction ----

  private makeRowContext(isProfile = false): SettingRowContext {
    return {
      getState: () => this.state(),
      getValue: (st, p) => this.getValue(st, p),
      isModified: (st, p) => this.isModified(st, p),
      getInheritedNote: isProfile
        ? (st, p) => {
            const top = p[2]
            if (top && TERMINAL_KEY_SET.has(top)) {
              const { source } = this.inheritedDefault(st, p)
              return t('settings.inheritedFrom', { source })
            }
            return null
          }
        : undefined,
      setValue: (p, v, ms) => this.setValue(p, v, ms),
      resetValue: (p) => this.resetValue(p),
      loadFonts: () => this.loadSystemFonts()
    }
  }

  private build(): void {
    // 1. Sticky 54px Header Bar
    const topBar = h('header', 'vs-top-bar by-settings-topbar')

    const searchBox = h('div', 'vs-input-box vs-top-search by-settings-search')
    searchBox.append(svgIcon('search', 'ic vs-search-lead-ic'))

    this.searchInput = h('input', 'vs-input-inner')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = t('settings.searchPlaceholder')
    this.searchInput.spellcheck = false
    this.searchInput.dataset.ownKeys = ''

    this.countBadge = h('span', 'vs-search-count')

    this.modBtn = h('button', 'vs-inline-tag-btn', t('settings.modifiedToken'))
    this.modBtn.type = 'button'
    this.modBtn.title = t('settings.filterModifiedTitle')
    this.modBtn.setAttribute('aria-pressed', 'false')
    this.modBtn.addEventListener('click', () => {
      const hasTok = /@modified\b/i.test(this.rawQuery)
      if (this.modifiedOnly || hasTok) {
        this.modifiedOnly = false
        this.rawQuery = this.rawQuery.replace(MODIFIED_TOKEN_RE, '').trim()
        this.searchInput.value = this.rawQuery
      } else {
        this.modifiedOnly = true
      }
      this.syncFilterUI()
      this.applyFilter()
    })

    this.clearBtn = h('button', 'vs-inline-toggle')
    this.clearBtn.type = 'button'
    this.clearBtn.hidden = true
    this.clearBtn.title = t('settings.clearSearch')
    this.clearBtn.append(svgIcon('close', 'ic'))
    this.clearBtn.addEventListener('click', () => {
      this.searchInput.value = ''
      this.rawQuery = ''
      this.modifiedOnly = false
      this.syncFilterUI()
      this.applyFilter()
      this.searchInput.focus()
    })

    this.searchInput.addEventListener('input', () => {
      this.rawQuery = this.searchInput.value
      if (this.StandaloneIsSubmode()) {
        this.switchStandaloneSubmode('settings')
      }
      this.syncFilterUI()
      this.applyFilter()
    })

    searchBox.append(this.searchInput, this.countBadge, this.modBtn, this.clearBtn)

    // Profile scope breadcrumb (shown only when editing a specific profile)
    this.scopeCrumbEl = h('div', 'by-scope-crumb')
    this.scopeCrumbEl.hidden = true

    const rightActions = h('div', 'vs-top-actions')
    const openJsonBtn = h('button', 'vs-btn')
    openJsonBtn.type = 'button'
    openJsonBtn.title = t('settings.openSettingsJson')
    openJsonBtn.append(svgIcon('json', 'ic'), h('span', '', t('settings.openJson')))
    openJsonBtn.addEventListener('click', () => {
      const file = this.state().file
      if (file) this.cb.onOpenFile(file)
    })
    rightActions.append(openJsonBtn)

    topBar.append(searchBox, this.scopeCrumbEl, rightActions)

    this.errorBanner.hidden = true

    // 2. 2-Column Body: 220px Elevated Left TOC Rail + Right Editorial Stream
    this.bodyGrid = h('div', 'vs-settings-body')
    this.buildToc()

    this.profileStreamEl.hidden = true
    this.emptySearchEl.hidden = true
    this.emptySearchEl.append(
      svgIcon('search', 'ic by-empty-search-ic'),
      h('div', 'by-empty-search-title', t('settings.noMatchingSettings')),
      h('div', 'by-empty-search-sub', t('settings.noMatchingSettingsHint'))
    )

    this.buildGlobalStream()

    this.streamWrap.append(this.globalStreamEl, this.profileStreamEl, this.emptySearchEl)

    this.bodyGrid.append(this.tocEl, this.streamWrap)
    this.el.append(topBar, this.errorBanner, this.bodyGrid)

    this.syncAll()
  }

  private StandaloneIsSubmode(): boolean {
    return this.standaloneSubmode !== 'settings'
  }

  private buildToc(): void {
    this.tocEl.setAttribute('aria-label', t('settings.tocAria'))
    const list = h('div', 'vs-toc-list')

    for (const node of TOC_TREE) {
      if (!node.children) {
        const btn = this.makeTocBtn(node.id, t(node.labelKey), false, node.icon)
        list.append(btn)
        continue
      }

      const groupWrap = h('div', 'vs-toc-group is-open')
      const headBtn = h('button', 'vs-toc-item vs-toc-parent')
      headBtn.type = 'button'
      headBtn.append(
        svgIcon('chevronDown', 'vs-toc-chev'),
        svgIcon(node.icon, 'ic by-toc-cat-ic'),
        h('span', 'by-toc-label', t(node.labelKey))
      )
      const childrenBox = h('div', 'vs-toc-children')

      headBtn.addEventListener('click', () => {
        const open = !groupWrap.classList.contains('is-open')
        groupWrap.classList.toggle('is-open', open)
        childrenBox.hidden = !open
        if (open && node.children?.[0] && node.children[0].id !== 'terminal-profiles-slot') {
          this.jumpToSection(node.children[0].id)
        }
      })

      for (const child of node.children) {
        if (child.id === 'terminal-profiles-slot') {
          const profGroup = h('div', `vs-toc-subgroup${this.profilesExpanded ? ' is-open' : ''}`)
          const profToggle = h('button', 'vs-toc-item vs-toc-sub-toggle')
          profToggle.type = 'button'
          profToggle.append(svgIcon('chevronDown', 'vs-toc-chev'), h('span', 'by-toc-label', t('settings.toc.profiles')))
          this.profilesTocSlot.hidden = !this.profilesExpanded
          profToggle.addEventListener('click', () => {
            this.profilesExpanded = !this.profilesExpanded
            profGroup.classList.toggle('is-open', this.profilesExpanded)
            this.profilesTocSlot.hidden = !this.profilesExpanded
          })
          profGroup.append(profToggle, this.profilesTocSlot)
          childrenBox.append(profGroup)
        } else {
          childrenBox.append(this.makeTocBtn(child.id, t(child.labelKey), true, child.icon))
        }
      }

      groupWrap.append(headBtn, childrenBox)
      list.append(groupWrap)
    }

    // Pinned footer quick links
    const linksFoot = h('div', 'vs-toc-foot')
    const keysLink = h('button', 'vs-toc-item vs-toc-link')
    keysLink.type = 'button'
    keysLink.append(
      svgIcon('keyboard', 'ic by-toc-cat-ic'),
      h('span', 'by-toc-label', t('settings.toc.keyboardShortcuts')),
      svgIcon('arrowUpRight', 'ic by-toc-ext-ic')
    )
    keysLink.addEventListener('click', () => {
      if (this.cb.onOpenKeybindingsTab) this.cb.onOpenKeybindingsTab()
      else this.switchStandaloneSubmode('keys')
    })

    const schemesLink = h('button', 'vs-toc-item vs-toc-link')
    schemesLink.type = 'button'
    schemesLink.append(
      svgIcon('palette', 'ic by-toc-cat-ic'),
      h('span', 'by-toc-label', t('settings.toc.colorSchemes')),
      svgIcon('arrowUpRight', 'ic by-toc-ext-ic')
    )
    schemesLink.addEventListener('click', () => {
      if (this.cb.onOpenSchemesTab) this.cb.onOpenSchemesTab()
      else this.switchStandaloneSubmode('schemes')
    })

    linksFoot.append(keysLink, schemesLink)
    this.tocEl.append(list, linksFoot)
  }

  private makeTocBtn(sectionId: string, label: string, indented: boolean, icon?: IconName): HTMLButtonElement {
    const btn = h('button', `vs-toc-item${indented ? ' is-child' : ''}`)
    btn.type = 'button'
    btn.dataset.section = sectionId
    if (icon) btn.append(svgIcon(icon, 'ic by-toc-cat-ic'))
    btn.append(h('span', 'by-toc-label', label), h('span', 'by-toc-mod-dot'))
    btn.addEventListener('click', () => this.jumpToSection(sectionId))
    this.tocButtons.set(sectionId, btn)
    return btn
  }

  private syncTocProfiles(st: SettingsState): void {
    const sig = st.profiles.map((p) => `${p.id}:${p.name}:${p.icon}:${p.hidden ? 1 : 0}`).join('|')
    if (sig !== this.lastProfilesSig) {
      this.lastProfilesSig = sig
      this.profilesTocSlot.replaceChildren()

      for (const p of st.profiles) {
        const pid = `profile:${p.id}`
        const btn = h('button', `vs-toc-item is-profile${p.hidden ? ' is-muted' : ''}`)
        btn.type = 'button'
        btn.dataset.profilePage = pid
        btn.dataset.profileId = p.id
        btn.append(
          svgIcon(profileIconName(p.icon, p.shellKind), 'ic'),
          h('span', 'vs-toc-prof-name', p.name),
          h('span', 'by-toc-mod-dot')
        )
        btn.addEventListener('click', () => this.openProfilePage(p.id))
        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          void this.openProfileMenu(p, e.clientX, e.clientY)
        })
        this.profilesTocSlot.append(btn)
      }

      const addBtn = h('button', 'vs-toc-item is-profile vs-toc-action')
      addBtn.type = 'button'
      addBtn.append(svgIcon('plus', 'ic'), h('span', 'by-toc-label', t('settings.newProfile')))
      addBtn.addEventListener('click', () => void this.createProfile())
      this.profilesTocSlot.append(addBtn)

      if (api.platform === 'win32') {
        const wtBtn = h('button', 'vs-toc-item is-profile vs-toc-action')
        wtBtn.type = 'button'
        wtBtn.append(svgIcon('download', 'ic'), h('span', 'by-toc-label', t('settings.importWtSchemes')))
        wtBtn.addEventListener('click', () => void this.importFromWindowsTerminal())
        this.profilesTocSlot.append(wtBtn)
      }
    }

    // Update quiet modified dots for profiles
    const userProfiles = (st.user.profiles ?? {}) as Record<string, Record<string, unknown> | undefined>
    for (const btn of this.profilesTocSlot.querySelectorAll<HTMLButtonElement>('[data-profile-id]')) {
      const pid = btn.dataset.profileId ?? ''
      const overrides = userProfiles[pid]
      const hasMod = Boolean(overrides && Object.keys(overrides).length > 0)
      btn.classList.toggle('has-modified', hasMod)
    }

    this.syncTocSelection()
  }

  private async openProfileMenu(profile: Profile, x: number, y: number): Promise<void> {
    const st = this.state()
    const isDef = st.effective.general.defaultProfile === profile.id
    const items: MenuItem[] = [
      { id: 'tab', label: t('settings.profileMenu.openNewTab'), icon: 'terminal' },
      { id: 'win', label: t('settings.profileMenu.openNewWindow'), icon: 'windowNew' },
      { separator: true },
      { id: 'default', label: t('settings.profileMenu.setDefault'), icon: 'check', checked: isDef },
      { id: 'dup', label: t('settings.profileMenu.duplicate'), icon: 'copy' }
    ]
    if (!profile.detected) {
      items.push({ separator: true }, { id: 'del', label: t('settings.profileMenu.delete'), icon: 'trash', danger: true })
    }
    const picked = await api.menu(items, { x, y })
    if (picked === 'tab') {
      if (this.cb.onOpenTab) this.cb.onOpenTab(profile.id, false)
      else void api.win.openTabInMain(profile.id, { elevated: false })
    } else if (picked === 'win') {
      this.cb.onOpenNewWindow(profile.id)
    } else if (picked === 'default') {
      this.setValue(['general', 'defaultProfile'], isDef ? '' : profile.id, 0)
    } else if (picked === 'dup') {
      void this.createProfile(profile)
    } else if (picked === 'del') {
      this.resetValue(['profiles', profile.id])
      if (this.activeProfilePageId === profile.id) this.jumpToSection('terminal-defaults')
    }
  }

  private buildGlassPresetStrip(isMac: boolean): HTMLElement {
    const wrap = h('div', 'by-group-wrap by-glass-strip-wrap')
    wrap.append(h('div', 'by-group-label', t('settings.group.backdropPresets')))

    const grid = h('div', 'by-glass-grid')
    this.glassPresetBtns.clear()

    for (const preset of GLASS_PRESETS) {
      const keys = GLASS_PRESET_KEYS[preset.id]
      const btn = h('button', 'by-glass-card')
      btn.type = 'button'
      btn.title = t(keys.desc)

      const preview = h('div', `by-glass-swatch is-${preset.id}`)
      const cardPane = h('div', 'by-glass-swatch-pane')
      preview.append(cardPane)

      const head = h('div', 'by-glass-card-head')
      head.append(
        h('span', 'by-glass-card-name', t(keys.name)),
        h('span', 'by-glass-card-pct', `${Math.round(preset.opacity * 100)}%`)
      )

      btn.append(preview, head)
      btn.addEventListener('click', () => {
        const targetMat: WindowMaterial =
          preset.preferMaterial === 'solid'
            ? 'solid'
            : isMac
              ? 'vibrancy'
              : preset.preferMaterial
        this.setValue(['window', 'material'], targetMat, 0)
        this.setValue(['window', 'opacity'], preset.opacity, 0)
        this.setValue(['window', 'glassSheen'], preset.glassSheen, 0)
      })
      this.glassPresetBtns.set(preset.id, btn)
      grid.append(btn)
    }

    wrap.append(grid)
    this.glassPresetStripEl = wrap
    return wrap
  }

  private syncGlassPresets(st: SettingsState): void {
    if (!this.glassPresetBtns.size) return
    const curMat = st.effective.window.material
    const curOp = st.effective.window.opacity
    for (const preset of GLASS_PRESETS) {
      const btn = this.glassPresetBtns.get(preset.id)
      if (!btn) continue
      const isSolidMatch = preset.id === 'solid' && curMat === 'solid' && curOp >= 0.99
      const isTransMatch =
        preset.id !== 'solid' && curMat !== 'solid' && Math.abs(curOp - preset.opacity) < 0.045
      const active = isSolidMatch || isTransMatch
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
  }

  private buildGlobalStream(): void {
    const ctx = this.makeRowContext(false)
    this.sectionBlocks.clear()
    this.allGlobalItems = []
    this.globalStreamEl.replaceChildren()

    for (const meta of SECTION_META) {
      const wrap = h('section', `vs-settings-section${meta.id === 'commonly-used' ? ' is-common-section' : ''}`)
      wrap.dataset.sectionId = meta.id

      const header = h('div', 'by-section-header')
      header.append(
        h('div', 'by-section-eyebrow', t(meta.eyebrowKey)),
        h('h2', 'by-section-title', t(meta.titleKey))
      )
      if (meta.subtitleKey) {
        header.append(h('p', 'by-section-subtitle', t(meta.subtitleKey)))
      }
      wrap.append(header)

      this.sectionBlocks.set(meta.id, { wrap, groups: [], customWidgets: [], items: [] })
      this.globalStreamEl.append(wrap)
    }

    const addGroup = (sectionId: string, label: string | undefined, items: SettingItemHandle[]): SettingGroupHandle => {
      const block = this.sectionBlocks.get(sectionId)!
      const group = createSettingGroup(label, items)
      block.groups.push(group)
      block.items.push(...items)
      this.allGlobalItems.push(...items)
      block.wrap.append(group.el)
      return group
    }

    const addWidget = (sectionId: string, el: HTMLElement): void => {
      const block = this.sectionBlocks.get(sectionId)!
      block.customWidgets.push(el)
      block.wrap.append(el)
    }

    const makeLanguageSetting = (sectionId: string) =>
      createSelectSetting(ctx, {
        sectionId,
        path: ['general', 'language'],
        category: t('settings.cat.workbench'),
        name: t('settings.language'),
        description: t('settings.languageDesc'),
        options: () => {
          const sysLoc = resolveUiLocale('system', systemLanguages())
          return [
            ['system', t('settings.languageSystemWithLocale', { locale: UI_LOCALE_NAMES[sysLoc] })],
            ...UI_LOCALES.map((loc): [string, string] => [loc, UI_LOCALE_NAMES[loc]])
          ]
        },
        keywords: [
          'language',
          'locale',
          'i18n',
          'translation',
          'english',
          '中文',
          '简体中文',
          '繁體中文',
          '日本語',
          '한국어',
          'español',
          'français',
          'deutsch',
          'русский',
          'português'
        ]
      })

    const makeDefaultProfileSetting = (sectionId: string) =>
      createSelectSetting(ctx, {
        sectionId,
        path: ['general', 'defaultProfile'],
        category: t('settings.cat.terminal'),
        name: t('settings.general.defaultProfile'),
        description: t('settings.general.defaultProfileDesc'),
        options: (st) => {
          const vis = st.profiles.filter((p) => !p.hidden)
          return [
            [
              '',
              vis[0]
                ? t('settings.general.defaultProfileAutoNamed', { name: vis[0].name })
                : t('settings.general.defaultProfileAuto')
            ],
            ...vis.map((p): [string, string] => [p.id, p.name])
          ]
        }
      })

    const makeThemeSetting = (sectionId: string) =>
      createSegmentedSetting(ctx, {
        sectionId,
        path: ['general', 'theme'],
        category: t('settings.cat.workbench'),
        name: t('settings.general.theme'),
        description: t('settings.general.themeDesc'),
        options: [
          { value: 'system', label: t('settings.general.themeSystem') },
          { value: 'dark', label: t('settings.general.themeDark') },
          { value: 'light', label: t('settings.general.themeLight') }
        ],
        keywords: ['dark', 'light', 'mode', 'appearance', 'theme']
      })

    const makeEditorFontFamily = (sectionId: string) =>
      createTextSetting(ctx, {
        sectionId,
        path: ['editor', 'fontFamily'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.fontFamily'),
        description: t('settings.editor.fontFamilyDesc'),
        fontPicker: 'mono'
      })

    const makeEditorFontSize = (sectionId: string) =>
      createNumberSetting(ctx, {
        sectionId,
        path: ['editor', 'fontSize'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.fontSize'),
        description: t('settings.editor.fontSizeDesc'),
        min: 10,
        max: 28,
        unit: 'px'
      })

    const makeEditorTabSize = (sectionId: string) =>
      createSegmentedSetting(ctx, {
        sectionId,
        path: ['editor', 'tabSize'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.tabSize'),
        description: t('settings.editor.tabSizeDesc'),
        options: [
          { value: 2, label: '2' },
          { value: 4, label: '4' },
          { value: 8, label: '8' }
        ],
        parse: Number
      })

    const makeEditorWordWrap = (sectionId: string) =>
      createToggleSetting(ctx, {
        sectionId,
        path: ['editor', 'wordWrap'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.wordWrap'),
        description: t('settings.editor.wordWrapDesc')
      })

    const makeShowHidden = (sectionId: string) =>
      createToggleSetting(ctx, {
        sectionId,
        path: ['files', 'showHidden'],
        category: t('settings.cat.files'),
        name: t('settings.files.showHidden'),
        description: t('settings.files.showHiddenDesc')
      })

    // ── 1. Commonly Used (synced mirrors, deduplicated during search) ────────
    addGroup('commonly-used', undefined, [
      makeLanguageSetting('commonly-used'),
      makeThemeSetting('commonly-used'),
      makeDefaultProfileSetting('commonly-used'),
      makeEditorFontSize('commonly-used'),
      makeEditorFontFamily('commonly-used'),
      makeEditorTabSize('commonly-used'),
      makeEditorWordWrap('commonly-used'),
      makeShowHidden('commonly-used')
    ])

    // ── 2. Workbench › Appearance ────────────────────────────────────────────
    addGroup('workbench-appearance', t('settings.group.languageTheme'), [
      makeLanguageSetting('workbench-appearance'),
      makeThemeSetting('workbench-appearance'),
      createColorSetting(ctx, {
        sectionId: 'workbench-appearance',
        path: ['general', 'accentColor'],
        category: t('settings.cat.workbench'),
        name: t('settings.general.accentColor'),
        description: t('settings.general.accentColorDesc'),
        presets: VS_ACCENT_PRESETS
      })
    ])

    addGroup('workbench-appearance', t('settings.group.typographyLayout'), [
      createSegmentedSetting(ctx, {
        sectionId: 'workbench-appearance',
        path: ['general', 'uiFont'],
        category: t('settings.cat.workbench'),
        name: t('settings.general.uiFont'),
        description: t('settings.general.uiFontDesc'),
        options: [
          { value: 'sans' satisfies UiFontMode, label: t('settings.general.uiFontSystem') },
          { value: 'mono' satisfies UiFontMode, label: t('settings.general.uiFontMono') },
          { value: 'custom' satisfies UiFontMode, label: t('settings.general.uiFontCustom') }
        ]
      }),
      createTextSetting(ctx, {
        sectionId: 'workbench-appearance',
        path: ['general', 'uiFontFamily'],
        category: t('settings.cat.workbench'),
        name: t('settings.general.uiFontFamily'),
        description: t('settings.general.uiFontFamilyDesc'),
        placeholder: 'Segoe UI Variable',
        fontPicker: 'any',
        onCommitValue: (val) => {
          const str = String(val ?? '').trim()
          this.setValue(['general', 'uiFontFamily'], str, 0)
          if (str) this.setValue(['general', 'uiFont'], 'custom', 0)
        }
      }),
      createSegmentedSetting(ctx, {
        sectionId: 'workbench-appearance',
        path: ['general', 'defaultLayout'],
        category: t('settings.cat.workbench'),
        name: t('settings.general.defaultLayout'),
        description: t('settings.general.defaultLayoutDesc'),
        options: [
          { value: 'workspace' satisfies LayoutMode, label: t('settings.general.layoutWorkspace') },
          { value: 'terminal' satisfies LayoutMode, label: t('settings.general.layoutTerminal') },
          { value: 'reader' satisfies LayoutMode, label: t('settings.general.layoutReader') }
        ]
      })
    ])

    // ── 3. Workbench › Window & Material ─────────────────────────────────────
    const isWin = api.platform === 'win32'
    const isMac = api.platform === 'darwin'
    const isWin10 =
      isWin && typeof api.sys.windowsBuild === 'number' && api.sys.windowsBuild > 0 && api.sys.windowsBuild < 22000

    if (isWin || isMac) {
      addWidget('workbench-window', this.buildGlassPresetStrip(isMac))

      const materialOpts: { value: WindowMaterial; label: string }[] = isWin
        ? isWin10
          ? [
              { value: 'solid', label: t('settings.window.materialSolid') },
              { value: 'acrylic', label: t('settings.window.materialAcrylic') }
            ]
          : [
              { value: 'solid', label: t('settings.window.materialSolid') },
              { value: 'mica', label: t('settings.window.materialMica') },
              { value: 'tabbed', label: t('settings.window.materialMicaAlt') },
              { value: 'acrylic', label: t('settings.window.materialAcrylic') }
            ]
        : [
            { value: 'solid', label: t('settings.window.materialSolid') },
            { value: 'vibrancy', label: t('settings.window.materialVibrancy') }
          ]

      addGroup('workbench-window', t('settings.group.surfaceTranslucency'), [
        createSegmentedSetting(ctx, {
          sectionId: 'workbench-window',
          path: ['window', 'material'],
          category: t('settings.cat.window'),
          name: t('settings.window.material'),
          description: t('settings.window.materialDesc'),
          options: materialOpts,
          keywords: ['mica', 'acrylic', 'vibrancy', 'glass']
        }),
        createRangeSetting(ctx, {
          sectionId: 'workbench-window',
          path: ['window', 'opacity'],
          category: t('settings.cat.window'),
          name: t('settings.window.opacity'),
          description: t('settings.window.opacityDesc'),
          min: 0.4,
          max: 1.0,
          step: 0.05,
          formatValue: (n) => `${Math.round(n * 100)}%`
        }),
        createToggleSetting(ctx, {
          sectionId: 'workbench-window',
          path: ['window', 'glassSheen'],
          category: t('settings.cat.window'),
          name: t('settings.window.glassSheen'),
          description: t('settings.window.glassSheenDesc')
        })
      ])
    }

    addGroup('workbench-window', t('settings.group.focusWindowBehavior'), [
      createRangeSetting(ctx, {
        sectionId: 'workbench-window',
        path: ['window', 'unfocusedDim'],
        category: t('settings.cat.window'),
        name: t('settings.window.unfocusedDim'),
        description: t('settings.window.unfocusedDimDesc'),
        min: 0,
        max: 0.35,
        step: 0.05,
        formatValue: (n) => `${Math.round(n * 100)}%`
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-window',
        path: ['window', 'opaqueInAltScreen'],
        category: t('settings.cat.window'),
        name: t('settings.window.opaqueInAltScreen'),
        description: t('settings.window.opaqueInAltScreenDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-window',
        path: ['window', 'alwaysOnTop'],
        category: t('settings.cat.window'),
        name: t('settings.window.alwaysOnTop'),
        description: t('settings.window.alwaysOnTopDesc')
      })
    ])
    this.defTermMount.dataset.searchHint = 'windows default terminal console start run'
    addWidget('workbench-window', this.defTermMount)

    // ── 4. Workbench › Tabs & Confirmation ───────────────────────────────────
    const tabItems: SettingItemHandle[] = [
      createSegmentedSetting(ctx, {
        sectionId: 'workbench-tabs',
        path: ['window', 'tabBarDensity'],
        category: t('settings.cat.workbench'),
        name: t('settings.window.tabBarDensity'),
        description: t('settings.window.tabBarDensityDesc'),
        options: [
          { value: 'comfortable' satisfies TabBarDensity, label: t('settings.window.densityStandard') },
          { value: 'compact' satisfies TabBarDensity, label: t('settings.window.densityCompact') }
        ]
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-tabs',
        path: ['general', 'singleTabBarHide'],
        category: t('settings.cat.terminal'),
        name: t('settings.general.singleTabBarHide'),
        description: t('settings.general.singleTabBarHideDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-tabs',
        path: ['general', 'restoreSession'],
        category: t('settings.cat.window'),
        name: t('settings.general.restoreSession'),
        description: t('settings.general.restoreSessionDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-tabs',
        path: ['general', 'confirmClose'],
        category: t('settings.cat.window'),
        name: t('settings.general.confirmClose'),
        description: t('settings.general.confirmCloseDesc')
      })
    ]
    if (isWin) {
      tabItems.push(
        createSegmentedSetting(ctx, {
          sectionId: 'workbench-tabs',
          path: ['general', 'handoffWindowing'],
          category: t('settings.cat.window'),
          name: t('settings.general.handoffWindowing'),
          description: t('settings.general.handoffWindowingDesc'),
          options: [
            { value: 'newWindow' satisfies HandoffWindowing, label: t('settings.general.handoffNewWindow') },
            { value: 'reuseSameShell' satisfies HandoffWindowing, label: t('settings.general.handoffReuseWindow') }
          ]
        })
      )
    }
    addGroup('workbench-tabs', t('settings.group.tabsSession'), tabItems)
    this.updatesMount.dataset.searchHint = 'application updates version check automatic download'
    addWidget('workbench-tabs', this.updatesMount)

    // ── 5. Terminal › Profile Defaults ───────────────────────────────────────
    addGroup('terminal-defaults', t('settings.group.defaultShell'), [makeDefaultProfileSetting('terminal-defaults')])

    const sharedTerminal = buildGroupedTerminalItems(
      ctx,
      ['profileDefaults'],
      'terminal-defaults',
      t('settings.cat.terminal')
    )
    for (const g of sharedTerminal.groups) {
      addGroup('terminal-defaults', g.label, g.items)
    }

    // ── 6. Terminal › Shell Environment ──────────────────────────────────────
    addGroup('terminal-shell', t('settings.group.zshPlugins'), [
      ...SHELL_PLUGINS.map(([key]) => {
        const keys = SHELL_PLUGIN_KEYS[key]
        return createToggleSetting(ctx, {
          sectionId: 'terminal-shell',
          path: ['shell', 'plugins', key],
          category: t('settings.cat.shell'),
          name: t(keys.name),
          description: t(keys.desc),
          keywords: ['zsh', 'plugin', key]
        })
      }),
      createToggleSetting(ctx, {
        sectionId: 'terminal-shell',
        path: ['shell', 'offerInstall'],
        category: t('settings.cat.shell'),
        name: t('settings.shell.offerInstall'),
        description: t('settings.shell.offerInstallDesc')
      })
    ])

    addGroup('terminal-shell', t('settings.group.aliasesEnvPath'), [
      createKeyValueSetting(ctx, {
        sectionId: 'terminal-shell',
        path: ['shell', 'aliases'],
        category: t('settings.cat.shell'),
        name: t('settings.shell.aliases'),
        description: t('settings.shell.aliasesDesc'),
        keyPlaceholder: t('settings.shell.aliasesKeyPlaceholder'),
        valuePlaceholder: t('settings.shell.aliasesValPlaceholder'),
        validateKey: (k) => /^[\w.+-]+$/.test(k),
        keyError: t('settings.shell.aliasesKeyError')
      }),
      createKeyValueSetting(ctx, {
        sectionId: 'terminal-shell',
        path: ['shell', 'env'],
        category: t('settings.cat.shell'),
        name: t('settings.shell.env'),
        description: t('settings.shell.envDesc'),
        keyPlaceholder: t('settings.shell.envKeyPlaceholder'),
        valuePlaceholder: t('settings.shell.envValPlaceholder'),
        validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
        keyError: t('settings.shell.envKeyError')
      }),
      createStringListSetting(ctx, {
        sectionId: 'terminal-shell',
        path: ['shell', 'path'],
        category: t('settings.cat.shell'),
        name: t('settings.shell.path'),
        description: t('settings.shell.pathDesc'),
        placeholder: isWin ? 'C:\\Tools\\bin' : '/usr/local/bin',
        addLabel: t('settings.shell.addDirectory')
      })
    ])

    // ── 7. Terminal › Command History ────────────────────────────────────────
    addGroup('terminal-history', t('settings.group.captureRetention'), [
      createToggleSetting(ctx, {
        sectionId: 'terminal-history',
        path: ['history', 'enabled'],
        category: t('settings.cat.history'),
        name: t('settings.history.enabled'),
        description: t('settings.history.enabledDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'terminal-history',
        path: ['history', 'captureOutput'],
        category: t('settings.cat.history'),
        name: t('settings.history.captureOutput'),
        description: t('settings.history.captureOutputDesc')
      }),
      createNumberSetting(ctx, {
        sectionId: 'terminal-history',
        path: ['history', 'maxOutputMb'],
        category: t('settings.cat.history'),
        name: t('settings.history.maxOutputMb'),
        description: t('settings.history.maxOutputMbDesc'),
        min: 64,
        max: 2048,
        step: 64,
        unit: 'MB'
      })
    ])

    // ── 8. Text Editor › Font & Formatting ───────────────────────────────────
    addGroup('editor-font', t('settings.group.typeface'), [
      makeEditorFontFamily('editor-font'),
      makeEditorFontSize('editor-font')
    ])

    addGroup('editor-font', t('settings.group.formattingDisplay'), [
      makeEditorTabSize('editor-font'),
      makeEditorWordWrap('editor-font'),
      createToggleSetting(ctx, {
        sectionId: 'editor-font',
        path: ['editor', 'lineNumbers'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.lineNumbers'),
        description: t('settings.editor.lineNumbersDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-font',
        path: ['editor', 'formatOnSave'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.formatOnSave'),
        description: t('settings.editor.formatOnSaveDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-font',
        path: ['editor', 'autoReloadFollow'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.autoReloadFollow'),
        description: t('settings.editor.autoReloadFollowDesc')
      })
    ])

    // ── 9. Text Editor › Language Intelligence & Lint ────────────────────────
    addGroup('editor-intelligence', t('settings.group.lspDiagnostics'), [
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'lspEnabled'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.lspEnabled'),
        description: t('settings.editor.lspEnabledDesc'),
        keywords: ['lsp', 'intellisense', 'hover', 'definition']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'lintEnabled'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.lintEnabled'),
        description: t('settings.editor.lintEnabledDesc'),
        keywords: ['lint', 'diagnostics']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'lintOnType'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.lintOnType'),
        description: t('settings.editor.lintOnTypeDesc'),
        disabledWhen: (st) => !st.effective.editor.lintEnabled
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'inlineDiagnostics'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.inlineDiagnostics'),
        description: t('settings.editor.inlineDiagnosticsDesc'),
        keywords: ['error lens', 'inline errors', 'diagnostics']
      })
    ])

    addGroup('editor-intelligence', t('settings.group.navigationAssists'), [
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'inlayHints'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.inlayHints'),
        description: t('settings.editor.inlayHintsDesc'),
        keywords: ['types', 'parameters', 'hints']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'codeLens'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.codeLens'),
        description: t('settings.editor.codeLensDesc'),
        keywords: ['references', 'codelens']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'breadcrumbs'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.breadcrumbs'),
        description: t('settings.editor.breadcrumbsDesc'),
        keywords: ['navigation', 'symbol path']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'stickyScroll'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.stickyScroll'),
        description: t('settings.editor.stickyScrollDesc'),
        keywords: ['sticky', 'scope']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'colorDecorators'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.colorDecorators'),
        description: t('settings.editor.colorDecoratorsDesc'),
        keywords: ['swatches', 'css color']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'codeOutline'],
        category: t('settings.cat.editor'),
        name: t('settings.editor.codeOutline'),
        description: t('settings.editor.codeOutlineDesc')
      })
    ])

    // ── 10. Text Editor › Markdown & Prose ───────────────────────────────────
    addGroup('editor-markdown', t('settings.group.viewTypography'), [
      createSegmentedSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'defaultMarkdownView'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.defaultMarkdownView'),
        description: t('settings.editor.defaultMarkdownViewDesc'),
        options: [
          { value: 'visual' satisfies MarkdownViewMode, label: t('settings.editor.markdownVisual') },
          { value: 'split' satisfies MarkdownViewMode, label: t('settings.editor.markdownSplit') },
          { value: 'source' satisfies MarkdownViewMode, label: t('settings.editor.markdownSource') }
        ]
      }),
      createSegmentedSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseFont'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.proseFont'),
        description: t('settings.editor.proseFontDesc'),
        options: [
          { value: 'serif' satisfies ProseFontMode, label: t('settings.editor.proseSerif'), fontFamily: 'var(--font-prose)' },
          { value: 'sans' satisfies ProseFontMode, label: t('settings.editor.proseSans'), fontFamily: 'var(--font-ui)' },
          { value: 'mono' satisfies ProseFontMode, label: t('settings.editor.proseMono'), fontFamily: 'var(--font-mono)' }
        ]
      }),
      createTextSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseFontFamily'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.proseFontFamily'),
        description: t('settings.editor.proseFontFamilyDesc'),
        placeholder: t('settings.editor.proseFontFamilyPlaceholder'),
        fontPicker: 'any'
      }),
      createNumberSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseFontSize'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.proseFontSize'),
        description: t('settings.editor.proseFontSizeDesc'),
        min: 12,
        max: 24,
        unit: 'px'
      }),
      createRangeSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseLineHeight'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.proseLineHeight'),
        description: t('settings.editor.proseLineHeightDesc'),
        min: 1.2,
        max: 2.2,
        step: 0.04,
        formatValue: (n) => `${n.toFixed(2)}×`
      }),
      createSegmentedSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseMaxWidth'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.proseMaxWidth'),
        description: t('settings.editor.proseMaxWidthDesc'),
        options: [
          { value: 680, label: '680' },
          { value: 820, label: '820' },
          { value: 1040, label: '1040' },
          { value: 0, label: t('settings.editor.proseWidthFull') }
        ],
        parse: Number
      })
    ])

    addGroup('editor-markdown', t('settings.group.writingAssets'), [
      createTextSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownAssetDir'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.markdownAssetDir'),
        description: t('settings.editor.markdownAssetDirDesc', { token: '${doc}' }),
        placeholder: './${doc}.assets'
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownTypewriter'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.markdownTypewriter'),
        description: t('settings.editor.markdownTypewriterDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownFocus'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.markdownFocus'),
        description: t('settings.editor.markdownFocusDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownOutline'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.markdownOutline'),
        description: t('settings.editor.markdownOutlineDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownAlwaysDarkCode'],
        category: t('settings.cat.markdown'),
        name: t('settings.editor.markdownAlwaysDarkCode'),
        description: t('settings.editor.markdownAlwaysDarkCodeDesc')
      })
    ])

    // ── 11. Text Editor › Office Documents ───────────────────────────────────
    addGroup('editor-office', t('settings.group.documentRendering'), [
      createToggleSetting(ctx, {
        sectionId: 'editor-office',
        path: ['editor', 'hideOfficeWatermarks'],
        category: t('settings.cat.office'),
        name: t('settings.editor.hideOfficeWatermarks'),
        description: t('settings.editor.hideOfficeWatermarksDesc'),
        keywords: ['docx', 'xlsx', 'pptx', 'watermark', 'word']
      })
    ])

    // ── 12. Files & Git ──────────────────────────────────────────────────────
    addGroup('files-git', t('settings.group.explorerFiles'), [
      makeShowHidden('files-git'),
      createToggleSetting(ctx, {
        sectionId: 'files-git',
        path: ['files', 'sync'],
        category: t('settings.cat.files'),
        name: t('settings.files.sync'),
        description: t('settings.files.syncDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'files-git',
        path: ['files', 'confirmDelete'],
        category: t('settings.cat.files'),
        name: t('settings.files.confirmDelete'),
        description: t('settings.files.confirmDeleteDesc')
      })
    ])

    addGroup('files-git', t('settings.group.gitDiffs'), [
      createSelectSetting(ctx, {
        sectionId: 'files-git',
        path: ['git', 'autoFetchIntervalMinutes'],
        category: t('settings.cat.git'),
        name: t('settings.git.autoFetch'),
        description: t('settings.git.autoFetchDesc'),
        options: [
          [0, t('settings.git.autoFetchOff')],
          [5, t('settings.git.autoFetchEvery', { minutes: 5 })],
          [15, t('settings.git.autoFetchEvery', { minutes: 15 })],
          [30, t('settings.git.autoFetchEvery', { minutes: 30 })]
        ],
        parse: Number
      }),
      createSegmentedSetting(ctx, {
        sectionId: 'files-git',
        path: ['git', 'defaultDiffLayout'],
        category: t('settings.cat.git'),
        name: t('settings.git.diffLayout'),
        description: t('settings.git.diffLayoutDesc'),
        options: [
          { value: 'auto' satisfies DiffLayoutPreference, label: t('settings.git.diffAuto') },
          { value: 'side-by-side' satisfies DiffLayoutPreference, label: t('settings.git.diffSideBySide') },
          { value: 'unified' satisfies DiffLayoutPreference, label: t('settings.git.diffInline') }
        ]
      }),
      createToggleSetting(ctx, {
        sectionId: 'files-git',
        path: ['git', 'showGutterIndicators'],
        category: t('settings.cat.git'),
        name: t('settings.git.gutterIndicators'),
        description: t('settings.git.gutterIndicatorsDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'files-git',
        path: ['git', 'confirmDiscard'],
        category: t('settings.cat.git'),
        name: t('settings.git.confirmDiscard'),
        description: t('settings.git.confirmDiscardDesc')
      })
    ])

    // ── 13. Integrations & Mirrors ───────────────────────────────────────────
    addGroup('integrations-mirrors', t('settings.group.externalEditor'), [
      createSelectSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'defaultIde'],
        category: t('settings.cat.integrations'),
        name: t('settings.integrations.defaultIde'),
        description: t('settings.integrations.defaultIdeDesc'),
        options: () => {
          const opts: [string, string][] = [['auto', t('settings.integrations.ideAutoDetect')]]
          for (const ide of this.detectedIdes) {
            opts.push([ide.id, ide.available ? ide.name : t('settings.integrations.ideNotFound', { name: ide.name })])
          }
          if (!opts.some(([id]) => id === 'vscode')) opts.push(['vscode', 'VS Code'])
          if (!opts.some(([id]) => id === 'cursor')) opts.push(['cursor', 'Cursor'])
          if (!opts.some(([id]) => id === 'zed')) opts.push(['zed', 'Zed'])
          opts.push(['custom', t('settings.integrations.ideCustom')])
          return opts
        }
      }),
      createTextSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'customIdeCommand'],
        category: t('settings.cat.integrations'),
        name: t('settings.integrations.customIdeCommand'),
        description: t('settings.integrations.customIdeCommandDesc', {
          placeholders: '{file}, {line}, {col}, {workspace}'
        }),
        placeholder: 'code -g "{file}:{line}:{col}" "{workspace}"',
        stacked: true
      })
    ])

    const agentGroup = addGroup('integrations-mirrors', t('settings.group.agentBridges'), [
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'claudeIdeBridge'],
        category: t('settings.cat.integrations'),
        name: t('settings.integrations.claudeBridge'),
        description: t('settings.integrations.claudeBridgeDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'claudeRespectFocus'],
        category: t('settings.cat.integrations'),
        name: t('settings.integrations.claudeRespectFocus'),
        description: t('settings.integrations.claudeRespectFocusDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'mcpServer'],
        category: t('settings.cat.integrations'),
        name: t('settings.integrations.mcpServer'),
        description: t('settings.integrations.mcpServerDesc')
      }),
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'agentNotifications'],
        category: t('settings.cat.integrations'),
        name: t('settings.integrations.agentNotifications'),
        description: t('settings.integrations.agentNotificationsDesc')
      }),
      createNumberSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'longCommandNotifySeconds'],
        category: t('settings.cat.integrations'),
        name: t('settings.integrations.longCommandThreshold'),
        description: t('settings.integrations.longCommandThresholdDesc'),
        min: 0,
        max: 300,
        step: 5,
        unit: 's',
        disabledWhen: (st) => !st.effective.integrations.agentNotifications
      })
    ])
    const liveIntegrations = buildLiveIntegrationsStatusWidget((fn) => this.buildCleanups.push(fn))
    liveIntegrations.el.dataset.searchHint ||=
      'mcp server claude bridge cli integrations snippet port token live agent endpoints'
    agentGroup.bandEl.append(liveIntegrations.el)

    if (isWin) {
      addGroup('integrations-mirrors', t('settings.group.windowsHooks'), [
        createToggleSetting(ctx, {
          sectionId: 'integrations-mirrors',
          path: ['integrations', 'explorerMenu'],
          category: t('settings.cat.windows'),
          name: t('settings.integrations.explorerMenu'),
          description: t('settings.integrations.explorerMenuDesc')
        }),
        createToggleSetting(ctx, {
          sectionId: 'integrations-mirrors',
          path: ['integrations', 'explorerFileMenu'],
          category: t('settings.cat.windows'),
          name: t('settings.integrations.explorerFileMenu'),
          description: t('settings.integrations.explorerFileMenuDesc')
        }),
        createToggleSetting(ctx, {
          sectionId: 'integrations-mirrors',
          path: ['integrations', 'gitBashForApps'],
          category: t('settings.cat.windows'),
          name: t('settings.integrations.gitBashForApps'),
          description: t('settings.integrations.gitBashForAppsDesc')
        }),
        createToggleSetting(ctx, {
          sectionId: 'integrations-mirrors',
          path: ['integrations', 'toolsOnPath'],
          category: t('settings.cat.windows'),
          name: t('settings.integrations.toolsOnPath'),
          description: t('settings.integrations.toolsOnPathDesc')
        })
      ])
    }

    const mirrorGroup = addGroup('integrations-mirrors', t('settings.group.extensionMirrors'), [
      createSegmentedSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['packs', 'mirror'],
        category: t('settings.cat.extensions'),
        name: t('settings.packs.mirror'),
        description: t('settings.packs.mirrorDesc'),
        options: [
          { value: 'auto' satisfies PackMirrorPreset, label: t('settings.packs.mirrorAuto') },
          { value: 'global' satisfies PackMirrorPreset, label: t('settings.packs.mirrorGlobal') },
          { value: 'china' satisfies PackMirrorPreset, label: t('settings.packs.mirrorChina') },
          { value: 'custom' satisfies PackMirrorPreset, label: t('settings.packs.mirrorCustom') }
        ]
      }),
      createTextSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['packs', 'customMirrorUrl'],
        category: t('settings.cat.extensions'),
        name: t('settings.packs.customMirrorUrl'),
        description: t('settings.packs.customMirrorUrlDesc', {
          urlToken: '{url}',
          filenameToken: '{filename}'
        }),
        placeholder: 'https://mirror.example.com/{url}',
        stacked: true
      }),
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['packs', 'addBinsToPath'],
        category: t('settings.cat.extensions'),
        name: t('settings.packs.addBinsToPath'),
        description: t('settings.packs.addBinsToPathDesc')
      })
    ])
    const mirrorWidget = buildMirrorProbeAndCustomManifestWidget(() => {
      this.cachedFonts = null
      this.fontsPromise = null
    })
    mirrorWidget.dataset.searchHint ||=
      'mirror region latency probe china global custom manifest extension third-party diagnostics'
    mirrorGroup.bandEl.append(mirrorWidget)
  }

  private renderDefaultTerminalWidget(): void {
    this.defTermMount.replaceChildren()
    const dt = this.defaultTerminal
    if (api.platform !== 'win32' || !dt?.available || !dt.supported) return

    const wrap = h('div', 'by-group-wrap')
    wrap.append(h('div', 'by-group-label', t('settings.group.osDefault')))
    const band = h('div', 'by-setting-group')

    const row = h('div', 'vs-setting-item by-setting-row is-split is-last-visible')
    const info = h('div', 'by-setting-info')
    const titleRow = h('div', 'vs-setting-title-row')
    const lbl = h('label', 'vs-setting-title')
    lbl.htmlFor = 'vs-win-def-term'
    lbl.append(
      h('span', 'vs-setting-cat', `${t('settings.cat.window')} › `),
      h('span', 'vs-setting-name', t('settings.winDefaultTerminal'))
    )
    titleRow.append(lbl)
    info.append(titleRow, h('div', 'vs-setting-desc', t('settings.winDefaultTerminalDesc')))

    const toggle = h('button', `by-toggle${dt.enabled ? ' is-on' : ''}`)
    toggle.type = 'button'
    toggle.id = 'vs-win-def-term'
    toggle.setAttribute('role', 'switch')
    toggle.setAttribute('aria-checked', String(dt.enabled))
    toggle.append(h('span', 'by-toggle-thumb'))
    toggle.addEventListener('click', () => {
      const nextVal = !dt.enabled
      toggle.disabled = true
      void api.defaultTerminal.set(nextVal).then(
        (next) => {
          if (this.disposed) return
          this.defaultTerminal = next
          this.renderDefaultTerminalWidget()
          this.applyFilter()
          if (next.error) showToast(next.error, 'error')
        },
        (err) => {
          toggle.disabled = false
          showToast(t('settings.winDefaultTerminalError'), 'error', { detail: String(err) })
        }
      )
    })

    const right = h('div', 'by-setting-actions-col')
    const slot = h('div', 'by-setting-ctrl')
    slot.append(toggle)
    right.append(slot)

    row.append(info, right)
    band.append(row)
    wrap.append(band)
    this.defTermMount.append(wrap)
  }

  private renderUpdatesWidget(): void {
    this.updatesMount.replaceChildren()
    const u = this.updateState
    if (!u) return

    const wrap = h('div', 'by-group-wrap')
    wrap.append(h('div', 'by-group-label', t('settings.group.appUpdates')))
    const band = h('div', 'by-setting-group')

    if (u.supportsAutoUpdate) {
      const autoRow = h('div', 'vs-setting-item by-setting-row is-split')
      const info = h('div', 'by-setting-info')
      const titleRow = h('div', 'vs-setting-title-row')
      const lbl = h('label', 'vs-setting-title')
      lbl.htmlFor = 'vs-auto-updates'
      lbl.append(
        h('span', 'vs-setting-cat', `${t('settings.cat.application')} › `),
        h('span', 'vs-setting-name', t('settings.updates.auto'))
      )
      titleRow.append(lbl)
      info.append(titleRow, h('div', 'vs-setting-desc', t('settings.updates.autoDesc')))

      const toggle = h('button', `by-toggle${u.autoEnabled ? ' is-on' : ''}`)
      toggle.type = 'button'
      toggle.id = 'vs-auto-updates'
      toggle.setAttribute('role', 'switch')
      toggle.setAttribute('aria-checked', String(u.autoEnabled))
      toggle.append(h('span', 'by-toggle-thumb'))
      toggle.addEventListener('click', () => {
        void api.updates.setEnabled(!u.autoEnabled).then((next) => {
          if (this.disposed) return
          this.updateState = next
          this.renderUpdatesWidget()
          this.applyFilter()
        })
      })

      const right = h('div', 'by-setting-actions-col')
      const slot = h('div', 'by-setting-ctrl')
      slot.append(toggle)
      right.append(slot)
      autoRow.append(info, right)
      band.append(autoRow)
    }

    let statusMsg = t('settings.updates.currentVersion', { version: u.currentVersion })
    if (u.status === 'checking') statusMsg = t('settings.updates.checking')
    else if (u.status === 'downloading') {
      statusMsg = t('settings.updates.downloading', {
        version: u.availableVersion ?? '',
        percent: Math.round(u.progress * 100)
      })
    } else if (u.status === 'ready') statusMsg = t('settings.updates.ready', { version: u.availableVersion ?? '' })
    else if (u.availableVersion) statusMsg = t('settings.updates.available', { version: u.availableVersion })

    const statusRow = h('div', 'vs-setting-item by-setting-row is-split is-last-visible')
    const sInfo = h('div', 'by-setting-info')
    const sTitleRow = h('div', 'vs-setting-title-row')
    const sTitle = h('div', 'vs-setting-title')
    sTitle.append(
      h('span', 'vs-setting-cat', `${t('settings.cat.application')} › `),
      h('span', 'vs-setting-name', t('settings.updates.version'))
    )
    sTitleRow.append(sTitle)
    sInfo.append(sTitleRow, h('div', 'vs-setting-desc', statusMsg))

    const right = h('div', 'by-setting-actions-col')
    const ctrl = h('div', 'by-setting-ctrl by-updates-btns')
    if (u.canCheck) {
      const btn = h('button', 'vs-btn', t('settings.updates.checkButton'))
      btn.type = 'button'
      btn.disabled = u.status === 'checking' || u.status === 'downloading'
      btn.addEventListener('click', () => {
        void api.updates.check().then((next) => {
          if (this.disposed) return
          this.updateState = next
          this.renderUpdatesWidget()
          this.applyFilter()
        })
      })
      ctrl.append(btn)
    }
    if (u.availableVersion && (u.installSupported || u.releasePage)) {
      const inst = h(
        'button',
        'vs-btn vs-btn-primary',
        u.installSupported
          ? u.canInstall
            ? t('settings.updates.installRestart')
            : t('settings.updates.download')
          : t('settings.updates.releaseNotes')
      )
      inst.type = 'button'
      inst.addEventListener('click', () => {
        void api.updates.install().then((next) => {
          if (this.disposed) return
          this.updateState = next
          this.renderUpdatesWidget()
          this.applyFilter()
        })
      })
      ctrl.append(inst)
    }
    right.append(ctrl)
    statusRow.append(sInfo, right)
    band.append(statusRow)

    wrap.append(band)
    this.updatesMount.append(wrap)
  }

  // ---- Filtering, Navigation & Sync ----

  private parsedFilter(): { textQuery: string; modified: boolean } {
    const hasTok = /@modified\b/i.test(this.rawQuery)
    return {
      textQuery: this.rawQuery.replace(MODIFIED_TOKEN_RE, '').trim(),
      modified: this.modifiedOnly || hasTok
    }
  }

  private countModifiedInScope(st: SettingsState): number {
    if (this.activeProfilePageId && this.activeProfileController) {
      return this.activeProfileController.items.filter((i) => this.isModified(st, i.path)).length
    }
    const seen = new Set<string>()
    let count = 0
    for (const [secId, block] of this.sectionBlocks) {
      if (secId === 'commonly-used') continue
      for (const item of block.items) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        if (this.isModified(st, item.path)) count++
      }
    }
    return count
  }

  private syncFilterUI(): void {
    const st = this.state()
    const { textQuery, modified } = this.parsedFilter()
    const modCount = this.countModifiedInScope(st)
    this.modBtn.textContent =
      modCount > 0 ? t('settings.modifiedTokenCount', { count: modCount }) : t('settings.modifiedToken')
    this.modBtn.classList.toggle('active', modified)
    this.modBtn.setAttribute('aria-pressed', String(modified))
    this.clearBtn.hidden = !textQuery && !modified
    this.syncScopeBreadcrumb(st)
  }

  private syncScopeBreadcrumb(st: SettingsState): void {
    if (!this.activeProfilePageId) {
      this.scopeCrumbEl.hidden = true
      return
    }
    const prof = st.profiles.find((p) => p.id === this.activeProfilePageId)
    this.scopeCrumbEl.hidden = false
    this.scopeCrumbEl.replaceChildren()

    const backBtn = h('button', 'by-scope-back')
    backBtn.type = 'button'
    backBtn.title = t('settings.backToAllSettings')
    backBtn.append(svgIcon('arrowLeft', 'ic'), h('span', '', t('settings.allSettings')))
    backBtn.addEventListener('click', () => this.jumpToSection('terminal-defaults'))

    const label = h('span', 'by-scope-pill', t('settings.scopeProfile', { name: prof?.name ?? this.activeProfilePageId }))
    this.scopeCrumbEl.append(backBtn, h('span', 'by-scope-sep', '/'), label)
  }

  private applyFilter(): void {
    const st = this.state()
    const { textQuery, modified } = this.parsedFilter()
    const q = textQuery.toLowerCase()
    const isFiltering = Boolean(q || modified)

    this.syncGlassPresets(st)

    if (this.activeProfilePageId && this.activeProfileController) {
      this.globalStreamEl.hidden = true
      this.profileStreamEl.hidden = false
      this.profileStreamEl.classList.toggle('is-filtering', isFiltering)
      const count = this.activeProfileController.sync(st, q, modified)
      this.emptySearchEl.hidden = count > 0
      this.countBadge.textContent = isFiltering ? t('settings.matchingCount', { count }) : ''
      return
    }

    this.profileStreamEl.hidden = true
    this.globalStreamEl.hidden = false
    this.globalStreamEl.classList.toggle('is-filtering', isFiltering)

    let totalVisible = 0
    const seenPathsInFilter = new Set<string>()

    for (const [secId, block] of this.sectionBlocks) {
      // Update TOC modified dot for every section
      let secHasMod = false
      for (const item of block.items) {
        if (this.isModified(st, item.path)) {
          secHasMod = true
          break
        }
      }
      this.tocButtons.get(secId)?.classList.toggle('has-modified', secHasMod)

      // During search / @modified filtering, skip Commonly Used mirrors so every setting
      // appears once under its canonical section.
      if (isFiltering && secId === 'commonly-used') {
        block.wrap.hidden = true
        for (const item of block.items) item.sync(st)
        continue
      }

      let sectionVisible = 0
      for (const group of block.groups) {
        for (const item of group.items) {
          item.sync(st)
          if (isFiltering && seenPathsInFilter.has(item.id)) {
            item.el.hidden = true
            continue
          }
          const isMod = this.isModified(st, item.path)
          const matchesText =
            !q ||
            `${item.category}: ${item.name} ${item.description} ${item.id} ${item.keywords.join(' ')}`
              .toLowerCase()
              .includes(q)
          const show = (!modified || isMod) && matchesText
          item.el.hidden = !show
          if (show) {
            seenPathsInFilter.add(item.id)
            sectionVisible++
            totalVisible++
          }
        }
        // Filter embedded custom widgets inside setting bands (e.g. Live MCP / Mirror Diagnostics)
        for (const child of group.bandEl.children) {
          const el = child as HTMLElement
          if (el.dataset.settingPath) continue
          if (el.childElementCount === 0) {
            el.hidden = true
          } else if (!isFiltering) {
            el.hidden = false
          } else if (modified) {
            el.hidden = true
          } else {
            const hay = (el.dataset.searchHint ?? '').toLowerCase()
            const match = Boolean(hay && hay.includes(q))
            el.hidden = !match
            if (match) {
              sectionVisible++
              totalVisible++
            }
          }
        }
        const gVis = syncGroupDividers(group.bandEl)
        group.el.hidden = isFiltering && gVis === 0
      }

      for (const w of block.customWidgets) {
        if (w.childElementCount === 0) {
          w.hidden = true
        } else if (!isFiltering) {
          w.hidden = false
        } else if (modified) {
          w.hidden = true
        } else {
          const hay = (w.dataset.searchHint ?? '').toLowerCase()
          const match = Boolean(hay && hay.includes(q))
          w.hidden = !match
          if (match) {
            sectionVisible++
            totalVisible++
          }
        }
      }

      block.wrap.hidden = isFiltering && sectionVisible === 0
    }

    if (this.glassPresetStripEl) {
      this.glassPresetStripEl.hidden = isFiltering
    }

    this.emptySearchEl.hidden = totalVisible > 0
    this.countBadge.textContent = isFiltering ? t('settings.settingCount', { count: totalVisible }) : ''
  }

  syncAll(): void {
    const st = this.state()

    if (st.error) {
      this.errorBanner.hidden = false
      this.errorBanner.replaceChildren(
        svgIcon('warning', 'ic'),
        h('span', '', t('settings.jsonSyntaxError', { error: st.error }))
      )
    } else {
      this.errorBanner.hidden = true
    }

    this.syncTocProfiles(st)
    this.syncFilterUI()
    this.applyFilter()

    if (this.embeddedKeysView) this.embeddedKeysView.sync(st)
    if (this.embeddedSchemesView) this.embeddedSchemesView.sync(st)
  }

  navigate(target?: string): void {
    if (!target) {
      this.searchInput.focus()
      return
    }
    const raw = target.trim()
    let clean = raw
    let queryParam = ''
    const qIdx = raw.indexOf('?q=')
    if (qIdx >= 0) {
      clean = raw.slice(0, qIdx).trim()
      queryParam = decodeURIComponent(raw.slice(qIdx + 3)).trim()
    }

    if (clean === 'keys' || clean === 'keyboard' || clean === 'shortcuts') {
      if (this.cb.onOpenKeybindingsTab) this.cb.onOpenKeybindingsTab()
      else this.switchStandaloneSubmode('keys')
      return
    }
    if (clean === 'schemes' || clean === 'colors' || clean === 'palettes') {
      if (this.cb.onOpenSchemesTab) this.cb.onOpenSchemesTab()
      else this.switchStandaloneSubmode('schemes')
      return
    }
    if (this.StandaloneIsSubmode()) {
      this.switchStandaloneSubmode('settings')
    }
    if (queryParam) {
      this.activeProfilePageId = null
      this.activeProfileController = null
      this.rawQuery = queryParam
      this.searchInput.value = queryParam
      this.modifiedOnly = false
      this.syncFilterUI()
      this.applyFilter()
      return
    }
    if (clean.startsWith('profile:')) {
      this.openProfilePage(clean.slice(8))
      return
    }
    const mapped = SECTION_ALIASES[clean.toLowerCase()] ?? (this.sectionBlocks.has(clean) ? clean : null)
    if (mapped) {
      this.jumpToSection(mapped)
      return
    }
    this.rawQuery = clean
    this.searchInput.value = clean
    this.activeProfilePageId = null
    this.syncFilterUI()
    this.applyFilter()
  }

  focus(): void {
    this.searchInput.focus()
  }

  private switchStandaloneSubmode(mode: 'settings' | 'keys' | 'schemes'): void {
    this.standaloneSubmode = mode
    if (mode === 'settings') {
      this.embeddedKeysView?.el.remove()
      this.embeddedSchemesView?.el.remove()
      this.bodyGrid.hidden = false
      return
    }
    this.bodyGrid.hidden = true
    this.embeddedKeysView?.el.remove()
    this.embeddedSchemesView?.el.remove()

    if (mode === 'keys') {
      if (!this.embeddedKeysView) {
        this.embeddedKeysView = new KeybindingsView({
          getState: () => this.state(),
          keymap: this.cb.keymap,
          setKeyOverride: (id, chords) => this.setValue(['keys', id], chords, 0),
          resetKeyOverride: (id) => this.resetValue(['keys', id]),
          resetAllKeys: () => this.resetValue(['keys']),
          isModified: (st, id) => this.isModified(st, ['keys', id])
        })
      }
      this.el.append(this.embeddedKeysView.el)
      this.embeddedKeysView.sync(this.state())
    } else if (mode === 'schemes') {
      if (!this.embeddedSchemesView) {
        this.embeddedSchemesView = new SchemesView({
          getState: () => this.state(),
          getActiveProfileId: () => this.cb.getActiveProfileId(),
          setSetting: (p, v, ms) => this.setValue(p, v, ms),
          resetSetting: (p) => this.resetValue(p),
          onImportWindowsTerminal: () => this.importFromWindowsTerminal()
        })
      }
      this.el.append(this.embeddedSchemesView.el)
      this.embeddedSchemesView.sync(this.state())
    }
  }

  private jumpToSection(sectionId: string): void {
    if (this.StandaloneIsSubmode()) {
      this.switchStandaloneSubmode('settings')
    }
    this.activeProfilePageId = null
    this.activeProfileController = null
    this.activeSection = sectionId

    if (this.rawQuery || this.modifiedOnly) {
      this.rawQuery = ''
      this.searchInput.value = ''
      this.modifiedOnly = false
    }
    this.syncFilterUI()
    this.applyFilter()
    this.syncTocSelection()

    const block = this.sectionBlocks.get(sectionId)
    if (block) {
      this.suppressScrollSpy = true
      block.wrap.scrollIntoView({ behavior: 'auto', block: 'start' })
      window.setTimeout(() => {
        this.suppressScrollSpy = false
      }, 150)
    }
  }

  private openProfilePage(profileId: string, preserveScroll = false): void {
    if (this.StandaloneIsSubmode()) {
      this.switchStandaloneSubmode('settings')
    }
    const st = this.state()
    const prof = st.profiles.find((p) => p.id === profileId)
    if (!prof) {
      this.jumpToSection('terminal-defaults')
      return
    }
    this.activeProfilePageId = profileId
    this.activeProfileController = renderFlatProfilePane(
      this.profileStreamEl,
      prof,
      this.makeRowContext(true),
      {
        onOpenTab: (pid) => {
          if (this.cb.onOpenTab) this.cb.onOpenTab(pid, false)
          else void api.win.openTabInMain(pid, { elevated: false })
        },
        onOpenWindow: (pid) => this.cb.onOpenNewWindow(pid),
        onDuplicate: (p) => void this.createProfile(p),
        onDelete: (p) => {
          this.resetValue(['profiles', p.id])
          this.jumpToSection('terminal-defaults')
        }
      }
    )
    this.syncFilterUI()
    this.syncTocSelection()
    this.applyFilter()
    if (!preserveScroll) this.streamWrap.scrollTop = 0
  }

  private syncTocSelection(): void {
    const activeProf = this.activeProfilePageId ? `profile:${this.activeProfilePageId}` : ''
    for (const [secId, btn] of this.tocButtons) {
      btn.classList.toggle('is-active', !activeProf && secId === this.activeSection)
    }
    for (const btn of this.profilesTocSlot.querySelectorAll<HTMLButtonElement>('[data-profile-page]')) {
      btn.classList.toggle('is-active', btn.dataset.profilePage === activeProf)
    }
  }

  private onStreamScroll(): void {
    if (this.suppressScrollSpy || this.activeProfilePageId) return
    const topEdge = this.streamWrap.getBoundingClientRect().top + 56
    let current = this.activeSection
    for (const [secId, block] of this.sectionBlocks) {
      if (block.wrap.hidden) continue
      const r = block.wrap.getBoundingClientRect()
      if (r.top <= topEdge) {
        current = secId
      }
    }
    if (current !== this.activeSection) {
      this.activeSection = current
      this.syncTocSelection()
    }
  }

  private async createProfile(from?: Profile): Promise<void> {
    const st = this.state()
    const ids = new Set(st.profiles.map((p) => p.id))
    let n = 1
    while (ids.has(`profile-${n}`)) n++
    const id = `profile-${n}`

    const hasPwsh = api.platform === 'win32' && st.profiles.some((p) => p.detected && p.shellKind === 'pwsh')
    const entry: Record<string, unknown> = from
      ? {
          name: t('settings.profileCopyName', { name: from.name }),
          icon: from.icon,
          accent: from.accent,
          command: from.command || from.program,
          args: [...(from.args ?? [])],
          startIn: from.startIn,
          env: { ...(from.env ?? {}) },
          hidden: false
        }
      : {
          name: t('settings.newProfile'),
          icon: api.platform === 'win32' ? 'pwsh' : 'terminal',
          accent: VS_ACCENT_PRESETS[n % VS_ACCENT_PRESETS.length],
          command: api.platform === 'win32' ? (hasPwsh ? 'pwsh.exe' : 'powershell.exe') : '/bin/sh',
          args: [],
          startIn: '',
          env: {}
        }

    await this.commitSet(['profiles', id], entry)
    this.openProfilePage(id)
    showToast(from ? t('settings.profileDuplicated', { name: from.name }) : t('settings.profileCreated'), 'success')
  }

  async importFromWindowsTerminal(): Promise<void> {
    try {
      const res = await api.settings.importWindowsTerminal()
      if (!res || !res.schemes.length) {
        showToast(t('settings.wtImportNone'), 'info')
        return
      }
      const cur = { ...(this.state().effective.schemes ?? {}) }
      const builtInIds = new Set(allSchemes({}).filter((s) => s.builtIn).map((s) => s.id))
      const used = new Set([...builtInIds, ...Object.keys(cur)])
      let added = 0
      for (const s of res.schemes) {
        const baseId = s.id || slugifySchemeId(s.name)
        let id = builtInIds.has(baseId) ? `${baseId}-wt` : baseId
        let n = 2
        while (builtInIds.has(id) || (used.has(id) && !cur[id])) id = `${baseId}-wt-${n++}`
        used.add(id)
        cur[id] = { ...s, id, builtIn: false }
        added++
      }
      await this.commitSet(['schemes'], cur)
      showToast(t('settings.wtImportSuccess', { count: added }), 'success')
    } catch (err) {
      showToast(t('settings.wtImportFailed'), 'error', { detail: String(err) })
    }
  }
}

// ============================================================================
// Standalone `?view=settings` OS Window Wrapper (`SettingsSheet`)
// ============================================================================

export class SettingsSheet {
  private host = h('div', 'vs-standalone-host')
  private view: SettingsEditorView
  private standalone = false
  private openFlag = false

  constructor(
    getExternalState: () => SettingsState,
    getActiveProfileId: () => string,
    keymap: Keymap,
    onOpenFile: (path: string) => void,
    onOpenNewWindow: (profileId: string) => void,
    onOpenTab?: (profileId: string, elevated: boolean) => void
  ) {
    this.view = new SettingsEditorView({
      getExternalState,
      getActiveProfileId,
      keymap,
      onOpenFile,
      onOpenNewWindow,
      onOpenTab
    })
    this.host.hidden = true
    this.host.append(this.view.el)
    document.body.append(this.host)
  }

  get isOpen(): boolean {
    return this.standalone || this.openFlag
  }

  mountStandalone(initialPage?: string): void {
    this.standalone = true
    this.openFlag = true
    this.host.hidden = false
    this.host.classList.add('is-standalone')
    this.view.syncAll()
    if (initialPage) this.view.navigate(initialPage)
  }

  open(page?: string): void {
    this.openFlag = true
    this.host.hidden = false
    this.view.syncAll()
    if (page) this.view.navigate(page)
    else this.view.focus()
  }

  close(): void {
    this.view.flushPendingWrites()
    if (this.standalone) return
    this.openFlag = false
    this.host.hidden = true
  }

  refresh(): void {
    if (!this.isOpen) return
    this.view.syncAll()
  }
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
    const ak = Object.keys(ao).filter((k) => ao[k] !== undefined)
    const bk = Object.keys(bo).filter((k) => bo[k] !== undefined)
    if (ak.length !== bk.length) return false
    for (const k of ak) {
      if (!Object.prototype.hasOwnProperty.call(bo, k) || !deepEqual(ao[k], bo[k])) return false
    }
    return true
  }
  return false
}
