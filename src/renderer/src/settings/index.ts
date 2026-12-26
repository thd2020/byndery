import './settings.css'
import type { DefaultTerminalState, DetectedIde, MenuItem, SystemFont, UpdateState } from '../../../shared/api'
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
  label: string
  icon: IconName
  children?: { id: string; label: string; icon?: IconName }[]
}

const TOC_TREE: TocSectionDef[] = [
  { id: 'commonly-used', label: 'Commonly Used', icon: 'sparkle' },
  {
    id: 'workbench',
    label: 'Workbench',
    icon: 'layoutWorkspace',
    children: [
      { id: 'workbench-appearance', label: 'Appearance', icon: 'palette' },
      { id: 'workbench-window', label: 'Window & Material', icon: 'layers' },
      { id: 'workbench-tabs', label: 'Tabs & Session', icon: 'sliders' }
    ]
  },
  {
    id: 'terminal',
    label: 'Terminal',
    icon: 'terminal',
    children: [
      { id: 'terminal-defaults', label: 'Profile Defaults' },
      { id: 'terminal-profiles-slot', label: 'Profiles' },
      { id: 'terminal-shell', label: 'Shell Environment' },
      { id: 'terminal-history', label: 'Command History', icon: 'history' }
    ]
  },
  {
    id: 'editor',
    label: 'Text Editor',
    icon: 'code',
    children: [
      { id: 'editor-font', label: 'Font & Formatting' },
      { id: 'editor-intelligence', label: 'Intelligence & Lint' },
      { id: 'editor-markdown', label: 'Markdown & Prose', icon: 'fileMd' },
      { id: 'editor-office', label: 'Office Documents', icon: 'fileDoc' }
    ]
  },
  { id: 'files-git', label: 'Files & Git', icon: 'gitBranch' },
  { id: 'integrations-mirrors', label: 'Integrations & Mirrors', icon: 'plug' }
]

interface SectionMeta {
  id: string
  eyebrow: string
  title: string
  subtitle?: string
}

const SECTION_META: SectionMeta[] = [
  {
    id: 'commonly-used',
    eyebrow: 'ESSENTIALS',
    title: 'Commonly Used',
    subtitle: 'Most frequently adjusted workbench, editor, and shell preferences.'
  },
  {
    id: 'workbench-appearance',
    eyebrow: 'WORKBENCH',
    title: 'Appearance',
    subtitle: 'Theme, accent color, interface typography, and startup layout.'
  },
  {
    id: 'workbench-window',
    eyebrow: 'WORKBENCH',
    title: 'Window & Material',
    subtitle: 'Native backdrop translucency, focus dimming, and OS window behavior.'
  },
  {
    id: 'workbench-tabs',
    eyebrow: 'WORKBENCH',
    title: 'Tabs & Confirmation',
    subtitle: 'Chrome density, session restore, close confirmation, and updates.'
  },
  {
    id: 'terminal-defaults',
    eyebrow: 'TERMINAL',
    title: 'Profile Defaults',
    subtitle: 'Baseline typography, colors, cursor, and interaction settings inherited by every profile.'
  },
  {
    id: 'terminal-shell',
    eyebrow: 'TERMINAL',
    title: 'Shell Environment',
    subtitle: 'Shared Zsh plugins, command aliases, environment variables, and PATH additions.'
  },
  {
    id: 'terminal-history',
    eyebrow: 'TERMINAL',
    title: 'Command History',
    subtitle: 'Local command recording, stdout/stderr capture, and disk storage budget.'
  },
  {
    id: 'editor-font',
    eyebrow: 'TEXT EDITOR',
    title: 'Font & Formatting',
    subtitle: 'Source typeface, indentation, wrapping, line numbers, and save behavior.'
  },
  {
    id: 'editor-intelligence',
    eyebrow: 'TEXT EDITOR',
    title: 'Language Intelligence & Lint',
    subtitle: 'Language servers, inline diagnostics, inlay hints, breadcrumbs, and symbol outlines.'
  },
  {
    id: 'editor-markdown',
    eyebrow: 'TEXT EDITOR',
    title: 'Markdown & Prose',
    subtitle: 'Reading typography, default editor mode, pasted image storage, and writing aids.'
  },
  {
    id: 'editor-office',
    eyebrow: 'TEXT EDITOR',
    title: 'Office Documents',
    subtitle: 'Rendering preferences for Word, Excel, and PowerPoint files.'
  },
  {
    id: 'files-git',
    eyebrow: 'WORKSPACE',
    title: 'Files & Git',
    subtitle: 'Explorer visibility, terminal folder sync, background fetch, and diff layout.'
  },
  {
    id: 'integrations-mirrors',
    eyebrow: 'ECOSYSTEM',
    title: 'Integrations & Mirrors',
    subtitle: 'External IDEs, coding agent bridges, OS shell hooks, and extension download mirrors.'
  }
]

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
  private disposed = false

  // Optional embedded subviews when running inside standalone ?view=settings window
  private standaloneSubmode: 'settings' | 'keys' | 'schemes' = 'settings'
  private embeddedKeysView: KeybindingsView | null = null
  private embeddedSchemesView: SchemesView | null = null
  private bodyGrid!: HTMLDivElement

  constructor(private readonly cb: SettingsEditorCallbacks) {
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
      })
    )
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
          return { source: 'Defaults', value: defaultSchemeForShell(prof.shellKind) }
        }
        if (
          rest.length === 1 &&
          topKey === 'cursorStyle' &&
          !Object.prototype.hasOwnProperty.call(userPd, 'cursorStyle') &&
          prof
        ) {
          return { source: 'Defaults', value: defaultCursorForShell(prof.shellKind) }
        }
        return { source: 'Profile Defaults', value: getPath(st.effective.profileDefaults, rest) }
      }
      if (rest.length === 1) {
        if (topKey === 'command' || topKey === 'startIn') return { source: 'default', value: '' }
        if (topKey === 'args') return { source: 'default', value: [] }
        if (topKey === 'hidden') return { source: 'default', value: false }
        if (topKey === 'env') return { source: 'default', value: {} }
      }
      return { source: 'default', value: undefined }
    }
    return { source: 'default', value: getPath(DEFAULT_SETTINGS, path) }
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
      this.syncAll()
    } catch (err) {
      showToast('Could not save setting', 'error', { detail: String(err) })
    }
  }

  private async commitReset(path: SettingPath): Promise<void> {
    try {
      this.localState = await api.settings.reset(path)
      this.syncAll()
    } catch (err) {
      showToast('Could not reset setting', 'error', { detail: String(err) })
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
              return `Inherited from ${source}`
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
    this.searchInput.placeholder = 'Search settings… (Ctrl+F)'
    this.searchInput.spellcheck = false
    this.searchInput.dataset.ownKeys = ''

    this.countBadge = h('span', 'vs-search-count')

    this.modBtn = h('button', 'vs-inline-tag-btn', '@modified')
    this.modBtn.type = 'button'
    this.modBtn.title = 'Filter to Modified Settings'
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
    this.clearBtn.title = 'Clear Search'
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
    openJsonBtn.title = 'Open Settings (JSON)'
    openJsonBtn.append(svgIcon('json', 'ic'), h('span', '', 'Open JSON'))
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
      h('div', 'by-empty-search-title', 'No matching settings'),
      h('div', 'by-empty-search-sub', 'Try a broader keyword or clear the @modified filter.')
    )

    this.buildGlobalStream()

    this.streamWrap.append(this.globalStreamEl, this.profileStreamEl, this.emptySearchEl)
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

    this.bodyGrid.append(this.tocEl, this.streamWrap)
    this.el.append(topBar, this.errorBanner, this.bodyGrid)

    this.syncAll()
  }

  private StandaloneIsSubmode(): boolean {
    return this.standaloneSubmode !== 'settings'
  }

  private buildToc(): void {
    this.tocEl.setAttribute('aria-label', 'Settings Categories')
    const list = h('div', 'vs-toc-list')

    for (const node of TOC_TREE) {
      if (!node.children) {
        const btn = this.makeTocBtn(node.id, node.label, false, node.icon)
        list.append(btn)
        continue
      }

      const groupWrap = h('div', 'vs-toc-group is-open')
      const headBtn = h('button', 'vs-toc-item vs-toc-parent')
      headBtn.type = 'button'
      headBtn.append(
        svgIcon('chevronDown', 'vs-toc-chev'),
        svgIcon(node.icon, 'ic by-toc-cat-ic'),
        h('span', 'by-toc-label', node.label)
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
          const profGroup = h('div', 'vs-toc-subgroup is-open')
          const profToggle = h('button', 'vs-toc-item vs-toc-sub-toggle')
          profToggle.type = 'button'
          profToggle.append(svgIcon('chevronDown', 'vs-toc-chev'), h('span', 'by-toc-label', 'Profiles'))
          profToggle.addEventListener('click', () => {
            this.profilesExpanded = !this.profilesExpanded
            profGroup.classList.toggle('is-open', this.profilesExpanded)
            this.profilesTocSlot.hidden = !this.profilesExpanded
          })
          profGroup.append(profToggle, this.profilesTocSlot)
          childrenBox.append(profGroup)
        } else {
          childrenBox.append(this.makeTocBtn(child.id, child.label, true, child.icon))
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
      h('span', 'by-toc-label', 'Keyboard Shortcuts'),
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
      h('span', 'by-toc-label', 'Color Schemes'),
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
      addBtn.append(svgIcon('plus', 'ic'), h('span', 'by-toc-label', 'New Profile'))
      addBtn.addEventListener('click', () => void this.createProfile())
      this.profilesTocSlot.append(addBtn)

      if (api.platform === 'win32') {
        const wtBtn = h('button', 'vs-toc-item is-profile vs-toc-action')
        wtBtn.type = 'button'
        wtBtn.append(svgIcon('download', 'ic'), h('span', 'by-toc-label', 'Import WT Schemes'))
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
      { id: 'tab', label: 'Open New Tab', icon: 'terminal' },
      { id: 'win', label: 'Open in New Window', icon: 'windowNew' },
      { separator: true },
      { id: 'default', label: 'Set as Default Profile', icon: 'check', checked: isDef },
      { id: 'dup', label: 'Duplicate Profile', icon: 'copy' }
    ]
    if (!profile.detected) {
      items.push({ separator: true }, { id: 'del', label: 'Delete Profile', icon: 'trash', danger: true })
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
    wrap.append(h('div', 'by-group-label', 'Backdrop Presets'))

    const grid = h('div', 'by-glass-grid')
    this.glassPresetBtns.clear()

    for (const preset of GLASS_PRESETS) {
      const btn = h('button', 'by-glass-card')
      btn.type = 'button'
      btn.title = preset.description

      const preview = h('div', `by-glass-swatch is-${preset.id}`)
      const cardPane = h('div', 'by-glass-swatch-pane')
      preview.append(cardPane)

      const head = h('div', 'by-glass-card-head')
      head.append(
        h('span', 'by-glass-card-name', preset.name),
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
        h('div', 'by-section-eyebrow', meta.eyebrow),
        h('h2', 'by-section-title', meta.title)
      )
      if (meta.subtitle) {
        header.append(h('p', 'by-section-subtitle', meta.subtitle))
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

    const makeDefaultProfileSetting = (sectionId: string) =>
      createSelectSetting(ctx, {
        sectionId,
        path: ['general', 'defaultProfile'],
        category: 'Terminal',
        name: 'Default Profile',
        description: 'Default shell profile launched for new terminal tabs and windows.',
        options: (st) => {
          const vis = st.profiles.filter((p) => !p.hidden)
          return [
            ['', vis[0] ? `Auto (${vis[0].name})` : 'Auto'],
            ...vis.map((p): [string, string] => [p.id, p.name])
          ]
        }
      })

    const makeThemeSetting = (sectionId: string) =>
      createSegmentedSetting(ctx, {
        sectionId,
        path: ['general', 'theme'],
        category: 'Workbench',
        name: 'Color Theme',
        description: 'Color mode applied across the workbench chrome and editors.',
        options: [
          { value: 'system', label: 'System' },
          { value: 'dark', label: 'Dark' },
          { value: 'light', label: 'Light' }
        ],
        keywords: ['dark', 'light', 'mode', 'appearance']
      })

    const makeEditorFontFamily = (sectionId: string) =>
      createTextSetting(ctx, {
        sectionId,
        path: ['editor', 'fontFamily'],
        category: 'Editor',
        name: 'Font Family',
        description: 'Font family stack for source code editors.',
        fontPicker: 'mono'
      })

    const makeEditorFontSize = (sectionId: string) =>
      createNumberSetting(ctx, {
        sectionId,
        path: ['editor', 'fontSize'],
        category: 'Editor',
        name: 'Font Size',
        description: 'Font size in pixels for code and source editors.',
        min: 10,
        max: 28,
        unit: 'px'
      })

    const makeEditorTabSize = (sectionId: string) =>
      createSegmentedSetting(ctx, {
        sectionId,
        path: ['editor', 'tabSize'],
        category: 'Editor',
        name: 'Tab Size',
        description: 'Number of spaces per indentation level.',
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
        category: 'Editor',
        name: 'Word Wrap',
        description: 'Wrap long lines at the editor viewport edge.'
      })

    const makeShowHidden = (sectionId: string) =>
      createToggleSetting(ctx, {
        sectionId,
        path: ['files', 'showHidden'],
        category: 'Files',
        name: 'Show Hidden Files',
        description: 'Show dotfiles and hidden directories in Explorer.'
      })

    // ── 1. Commonly Used (synced mirrors, deduplicated during search) ────────
    addGroup('commonly-used', undefined, [
      makeThemeSetting('commonly-used'),
      makeDefaultProfileSetting('commonly-used'),
      makeEditorFontSize('commonly-used'),
      makeEditorFontFamily('commonly-used'),
      makeEditorTabSize('commonly-used'),
      makeEditorWordWrap('commonly-used'),
      makeShowHidden('commonly-used')
    ])

    // ── 2. Workbench › Appearance ────────────────────────────────────────────
    addGroup('workbench-appearance', 'Theme & Accent', [
      makeThemeSetting('workbench-appearance'),
      createColorSetting(ctx, {
        sectionId: 'workbench-appearance',
        path: ['general', 'accentColor'],
        category: 'Workbench',
        name: 'Accent Color',
        description: 'Highlight color for active tabs, modified indicators, focus rings, and primary buttons.',
        presets: VS_ACCENT_PRESETS
      })
    ])

    addGroup('workbench-appearance', 'Typography & Layout', [
      createSegmentedSetting(ctx, {
        sectionId: 'workbench-appearance',
        path: ['general', 'uiFont'],
        category: 'Workbench',
        name: 'Interface Font',
        description: 'Typeface mode for workbench chrome, menus, and sidebars.',
        options: [
          { value: 'sans' satisfies UiFontMode, label: 'System' },
          { value: 'mono' satisfies UiFontMode, label: 'Mono' },
          { value: 'custom' satisfies UiFontMode, label: 'Custom' }
        ]
      }),
      createTextSetting(ctx, {
        sectionId: 'workbench-appearance',
        path: ['general', 'uiFontFamily'],
        category: 'Workbench',
        name: 'Custom Interface Font',
        description: 'Font family used when Interface Font is set to Custom.',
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
        category: 'Workbench',
        name: 'Startup Layout',
        description: 'Initial pane arrangement when opening a new workspace window.',
        options: [
          { value: 'workspace' satisfies LayoutMode, label: 'Workspace' },
          { value: 'terminal' satisfies LayoutMode, label: 'Terminal' },
          { value: 'reader' satisfies LayoutMode, label: 'Reader' }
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
              { value: 'solid', label: 'Solid' },
              { value: 'acrylic', label: 'Acrylic' }
            ]
          : [
              { value: 'solid', label: 'Solid' },
              { value: 'mica', label: 'Mica' },
              { value: 'tabbed', label: 'Mica Alt' },
              { value: 'acrylic', label: 'Acrylic' }
            ]
        : [
            { value: 'solid', label: 'Solid' },
            { value: 'vibrancy', label: 'Vibrancy' }
          ]

      addGroup('workbench-window', 'Surface & Translucency', [
        createSegmentedSetting(ctx, {
          sectionId: 'workbench-window',
          path: ['window', 'material'],
          category: 'Window',
          name: 'Backdrop Material',
          description: 'OS backdrop material rendered behind translucent window chrome.',
          options: materialOpts,
          keywords: ['mica', 'acrylic', 'vibrancy', 'glass']
        }),
        createRangeSetting(ctx, {
          sectionId: 'workbench-window',
          path: ['window', 'opacity'],
          category: 'Window',
          name: 'Surface Opacity',
          description: 'Window surface alpha (text and controls always stay sharp and opaque).',
          min: 0.4,
          max: 1.0,
          step: 0.05,
          formatValue: (n) => `${Math.round(n * 100)}%`
        }),
        createToggleSetting(ctx, {
          sectionId: 'workbench-window',
          path: ['window', 'glassSheen'],
          category: 'Window',
          name: 'Specular Edge Highlight',
          description: 'Render subtle 1px hairline highlights when translucent materials are active.'
        })
      ])
    }

    addGroup('workbench-window', 'Focus & Window Behavior', [
      createRangeSetting(ctx, {
        sectionId: 'workbench-window',
        path: ['window', 'unfocusedDim'],
        category: 'Window',
        name: 'Unfocused Dimming',
        description: 'Subtle dimming applied when the window loses OS focus.',
        min: 0,
        max: 0.35,
        step: 0.05,
        formatValue: (n) => `${Math.round(n * 100)}%`
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-window',
        path: ['window', 'opaqueInAltScreen'],
        category: 'Window',
        name: 'Opaque Full-Screen Terminal Apps',
        description: 'Switch terminal panes to an opaque background while running Vim, htop, or other TUI apps.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-window',
        path: ['window', 'alwaysOnTop'],
        category: 'Window',
        name: 'Always On Top',
        description: 'Keep this window floating above other desktop windows.'
      })
    ])
    this.defTermMount.dataset.searchHint = 'windows default terminal console start run'
    addWidget('workbench-window', this.defTermMount)

    // ── 4. Workbench › Tabs & Confirmation ───────────────────────────────────
    const tabItems: SettingItemHandle[] = [
      createSegmentedSetting(ctx, {
        sectionId: 'workbench-tabs',
        path: ['window', 'tabBarDensity'],
        category: 'Workbench',
        name: 'Tab Bar Density',
        description: 'Vertical density of titlebar, tab bars, and tree rows.',
        options: [
          { value: 'comfortable' satisfies TabBarDensity, label: 'Standard' },
          { value: 'compact' satisfies TabBarDensity, label: 'Compact' }
        ]
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-tabs',
        path: ['general', 'singleTabBarHide'],
        category: 'Terminal',
        name: 'Hide Tab Bar When Single Tab',
        description: 'Collapse the terminal tab strip when only a single terminal tab is open.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-tabs',
        path: ['general', 'restoreSession'],
        category: 'Window',
        name: 'Restore Session',
        description: 'Reopen previous workspace folders and open editors on launch.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'workbench-tabs',
        path: ['general', 'confirmClose'],
        category: 'Window',
        name: 'Confirm Before Close',
        description: 'Prompt before closing a window with unsaved editors or active terminal processes.'
      })
    ]
    if (isWin) {
      tabItems.push(
        createSegmentedSetting(ctx, {
          sectionId: 'workbench-tabs',
          path: ['general', 'handoffWindowing'],
          category: 'Window',
          name: 'Default Terminal Launch Target',
          description: 'Where delegated Windows console applications open.',
          options: [
            { value: 'newWindow' satisfies HandoffWindowing, label: 'New Window' },
            { value: 'reuseSameShell' satisfies HandoffWindowing, label: 'Reuse Window' }
          ]
        })
      )
    }
    addGroup('workbench-tabs', 'Tabs & Session', tabItems)
    this.updatesMount.dataset.searchHint = 'application updates version check automatic download'
    addWidget('workbench-tabs', this.updatesMount)

    // ── 5. Terminal › Profile Defaults ───────────────────────────────────────
    addGroup('terminal-defaults', 'Default Shell', [makeDefaultProfileSetting('terminal-defaults')])

    const sharedTerminal = buildGroupedTerminalItems(ctx, ['profileDefaults'], 'terminal-defaults', 'Terminal')
    for (const g of sharedTerminal.groups) {
      addGroup('terminal-defaults', g.label, g.items)
    }

    // ── 6. Terminal › Shell Environment ──────────────────────────────────────
    addGroup('terminal-shell', 'Zsh Plugins & Suggestions', [
      ...SHELL_PLUGINS.map(([key, label, hint]) =>
        createToggleSetting(ctx, {
          sectionId: 'terminal-shell',
          path: ['shell', 'plugins', key],
          category: 'Shell',
          name: `Zsh ${label}`,
          description: hint,
          keywords: ['zsh', 'plugin', key]
        })
      ),
      createToggleSetting(ctx, {
        sectionId: 'terminal-shell',
        path: ['shell', 'offerInstall'],
        category: 'Shell',
        name: 'Suggest Missing Package Installation',
        description: 'Offer package installation hints when an unknown command is entered in Zsh.'
      })
    ])

    addGroup('terminal-shell', 'Aliases, Environment & PATH', [
      createKeyValueSetting(ctx, {
        sectionId: 'terminal-shell',
        path: ['shell', 'aliases'],
        category: 'Shell',
        name: 'Shared Aliases',
        description: 'Command aliases defined in new Zsh and Bash sessions.',
        keyPlaceholder: 'Alias (e.g. gst)',
        valuePlaceholder: 'Command (e.g. git status)',
        validateKey: (k) => /^[\w.+-]+$/.test(k),
        keyError: 'Aliases may contain letters, digits, and _ . + -'
      }),
      createKeyValueSetting(ctx, {
        sectionId: 'terminal-shell',
        path: ['shell', 'env'],
        category: 'Shell',
        name: 'Shared Environment Variables',
        description: 'Environment variables exported into all new shell sessions.',
        keyPlaceholder: 'VARIABLE_NAME',
        valuePlaceholder: 'Value',
        validateKey: (k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
        keyError: 'Variable names must start with a letter or underscore.'
      }),
      createStringListSetting(ctx, {
        sectionId: 'terminal-shell',
        path: ['shell', 'path'],
        category: 'Shell',
        name: 'Additional PATH Directories',
        description: 'Directories appended to PATH in new interactive shell sessions.',
        placeholder: isWin ? 'C:\\Tools\\bin' : '/usr/local/bin',
        addLabel: 'Add Directory'
      })
    ])

    // ── 7. Terminal › Command History ────────────────────────────────────────
    addGroup('terminal-history', 'Capture & Retention', [
      createToggleSetting(ctx, {
        sectionId: 'terminal-history',
        path: ['history', 'enabled'],
        category: 'History',
        name: 'Record Command History',
        description: 'Record terminal commands, exit codes, and durations locally.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'terminal-history',
        path: ['history', 'captureOutput'],
        category: 'History',
        name: 'Capture Output',
        description: 'Store terminal stdout/stderr snapshots alongside command history entries.'
      }),
      createNumberSetting(ctx, {
        sectionId: 'terminal-history',
        path: ['history', 'maxOutputMb'],
        category: 'History',
        name: 'Max Output Storage',
        description: 'Maximum disk budget reserved for captured command outputs.',
        min: 64,
        max: 2048,
        step: 64,
        unit: 'MB'
      })
    ])

    // ── 8. Text Editor › Font & Formatting ───────────────────────────────────
    addGroup('editor-font', 'Typeface', [
      makeEditorFontFamily('editor-font'),
      makeEditorFontSize('editor-font')
    ])

    addGroup('editor-font', 'Formatting & Display', [
      makeEditorTabSize('editor-font'),
      makeEditorWordWrap('editor-font'),
      createToggleSetting(ctx, {
        sectionId: 'editor-font',
        path: ['editor', 'lineNumbers'],
        category: 'Editor',
        name: 'Line Numbers',
        description: 'Display line numbers in the editor gutter.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-font',
        path: ['editor', 'formatOnSave'],
        category: 'Editor',
        name: 'Format On Save',
        description: 'Format supported source and configuration files automatically when saving.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-font',
        path: ['editor', 'autoReloadFollow'],
        category: 'Editor',
        name: 'Auto Reload Follow',
        description: 'Scroll to modified lines when an external tool updates an open clean file.'
      })
    ])

    // ── 9. Text Editor › Language Intelligence & Lint ────────────────────────
    addGroup('editor-intelligence', 'Language Servers & Diagnostics', [
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'lspEnabled'],
        category: 'Editor',
        name: 'Language Servers',
        description: 'Enable hover types, completions, references, and go-to-definition from installed LSP servers.',
        keywords: ['lsp', 'intellisense', 'hover', 'definition']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'lintEnabled'],
        category: 'Editor',
        name: 'Syntax & Format Linting',
        description: 'Run built-in syntax and structural diagnostics on code and data files.',
        keywords: ['lint', 'diagnostics']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'lintOnType'],
        category: 'Editor',
        name: 'Lint On Type',
        description: 'Recompute syntax diagnostics continuously while typing.',
        disabledWhen: (st) => !st.effective.editor.lintEnabled
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'inlineDiagnostics'],
        category: 'Editor',
        name: 'Inline Diagnostics',
        description: 'Render error and warning messages inline at the end of affected source lines.',
        keywords: ['error lens', 'inline errors', 'diagnostics']
      })
    ])

    addGroup('editor-intelligence', 'Navigation & Visual Assists', [
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'inlayHints'],
        category: 'Editor',
        name: 'Inlay Hints',
        description: 'Display inline parameter name and inferred type hints in code editors.',
        keywords: ['types', 'parameters', 'hints']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'codeLens'],
        category: 'Editor',
        name: 'Code Lens',
        description: 'Show reference counts and actionable annotations above symbols.',
        keywords: ['references', 'codelens']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'breadcrumbs'],
        category: 'Editor',
        name: 'Breadcrumbs',
        description: 'Show the file path and current symbol hierarchy bar at the top of the editor.',
        keywords: ['navigation', 'symbol path']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'stickyScroll'],
        category: 'Editor',
        name: 'Sticky Scroll',
        description: 'Pin enclosing class and function headers to the top of the editor while scrolling.',
        keywords: ['sticky', 'scope']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'colorDecorators'],
        category: 'Editor',
        name: 'Color Decorators',
        description: 'Show inline color swatches next to CSS hex, rgb, and hsl color literals.',
        keywords: ['swatches', 'css color']
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-intelligence',
        path: ['editor', 'codeOutline'],
        category: 'Editor',
        name: 'Show Code Outline By Default',
        description: 'Open the document symbol outline sidebar automatically for source files.'
      })
    ])

    // ── 10. Text Editor › Markdown & Prose ───────────────────────────────────
    addGroup('editor-markdown', 'View & Typography', [
      createSegmentedSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'defaultMarkdownView'],
        category: 'Markdown',
        name: 'Default View Mode',
        description: 'Initial view when opening Markdown files.',
        options: [
          { value: 'visual' satisfies MarkdownViewMode, label: 'Visual' },
          { value: 'split' satisfies MarkdownViewMode, label: 'Split' },
          { value: 'source' satisfies MarkdownViewMode, label: 'Source' }
        ]
      }),
      createSegmentedSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseFont'],
        category: 'Markdown',
        name: 'Prose Font',
        description: 'Typeface family used in Markdown Visual reading mode.',
        options: [
          { value: 'serif' satisfies ProseFontMode, label: 'Serif', fontFamily: 'var(--font-prose)' },
          { value: 'sans' satisfies ProseFontMode, label: 'Sans', fontFamily: 'var(--font-ui)' },
          { value: 'mono' satisfies ProseFontMode, label: 'Mono', fontFamily: 'var(--font-mono)' }
        ]
      }),
      createTextSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseFontFamily'],
        category: 'Markdown',
        name: 'Custom Prose Font',
        description: 'Optional custom font family override for Markdown Visual mode.',
        placeholder: 'Use Prose Font above',
        fontPicker: 'any'
      }),
      createNumberSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseFontSize'],
        category: 'Markdown',
        name: 'Prose Font Size',
        description: 'Base font size for rendered Markdown documents.',
        min: 12,
        max: 24,
        unit: 'px'
      }),
      createRangeSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseLineHeight'],
        category: 'Markdown',
        name: 'Prose Line Height',
        description: 'Line height multiplier for rendered Markdown paragraphs.',
        min: 1.2,
        max: 2.2,
        step: 0.04,
        formatValue: (n) => `${n.toFixed(2)}×`
      }),
      createSegmentedSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'proseMaxWidth'],
        category: 'Markdown',
        name: 'Prose Width',
        description: 'Maximum reading column measure for Markdown Visual mode.',
        options: [
          { value: 680, label: '680' },
          { value: 820, label: '820' },
          { value: 1040, label: '1040' },
          { value: 0, label: 'Full' }
        ],
        parse: Number
      })
    ])

    addGroup('editor-markdown', 'Writing & Assets', [
      createTextSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownAssetDir'],
        category: 'Markdown',
        name: 'Pasted Image Directory',
        description: 'Relative folder where pasted clipboard images are saved (${doc} expands to filename).',
        placeholder: './${doc}.assets'
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownTypewriter'],
        category: 'Markdown',
        name: 'Typewriter Scrolling',
        description: 'Keep the active cursor line vertically centered while writing.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownFocus'],
        category: 'Markdown',
        name: 'Focus Mode',
        description: 'Dim inactive paragraphs to highlight the current block.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownOutline'],
        category: 'Markdown',
        name: 'Show Heading Outline',
        description: 'Open the heading outline rail automatically for Markdown files.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'editor-markdown',
        path: ['editor', 'markdownAlwaysDarkCode'],
        category: 'Markdown',
        name: 'Dark Fenced Code Blocks',
        description: 'Use a dark code block surface even when the workbench is in Light mode.'
      })
    ])

    // ── 11. Text Editor › Office Documents ───────────────────────────────────
    addGroup('editor-office', 'Document Rendering', [
      createToggleSetting(ctx, {
        sectionId: 'editor-office',
        path: ['editor', 'hideOfficeWatermarks'],
        category: 'Office',
        name: 'Hide Office Watermarks',
        description: 'Strip background watermark shapes and headers when previewing or editing Office documents.',
        keywords: ['docx', 'xlsx', 'pptx', 'watermark', 'word']
      })
    ])

    // ── 12. Files & Git ──────────────────────────────────────────────────────
    addGroup('files-git', 'Explorer & Files', [
      makeShowHidden('files-git'),
      createToggleSetting(ctx, {
        sectionId: 'files-git',
        path: ['files', 'sync'],
        category: 'Files',
        name: 'Follow Active Terminal Directory',
        description: 'Reveal and track the active terminal working directory in Explorer automatically.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'files-git',
        path: ['files', 'confirmDelete'],
        category: 'Files',
        name: 'Confirm Delete',
        description: 'Ask for confirmation before moving files or folders to the system trash.'
      })
    ])

    addGroup('files-git', 'Git & Diffs', [
      createSelectSetting(ctx, {
        sectionId: 'files-git',
        path: ['git', 'autoFetchIntervalMinutes'],
        category: 'Git',
        name: 'Autofetch Period',
        description: 'Background git fetch interval in minutes.',
        options: [
          [0, 'Off'],
          [5, 'Every 5 minutes'],
          [15, 'Every 15 minutes'],
          [30, 'Every 30 minutes']
        ],
        parse: Number
      }),
      createSegmentedSetting(ctx, {
        sectionId: 'files-git',
        path: ['git', 'defaultDiffLayout'],
        category: 'Git',
        name: 'Diff Layout',
        description: 'Default comparison layout when opening Git or agent diffs.',
        options: [
          { value: 'auto' satisfies DiffLayoutPreference, label: 'Auto' },
          { value: 'side-by-side' satisfies DiffLayoutPreference, label: 'Side by Side' },
          { value: 'unified' satisfies DiffLayoutPreference, label: 'Inline' }
        ]
      }),
      createToggleSetting(ctx, {
        sectionId: 'files-git',
        path: ['git', 'showGutterIndicators'],
        category: 'Git',
        name: 'Gutter Diff Decorations',
        description: 'Show added, modified, and deleted line markers in the editor gutter.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'files-git',
        path: ['git', 'confirmDiscard'],
        category: 'Git',
        name: 'Confirm Discard',
        description: 'Prompt before discarding unstaged working-tree edits.'
      })
    ])

    // ── 13. Integrations & Mirrors ───────────────────────────────────────────
    addGroup('integrations-mirrors', 'External Editor', [
      createSelectSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'defaultIde'],
        category: 'Integrations',
        name: 'External Editor',
        description: 'External IDE launched by Open in External IDE and Alt+Click on terminal file paths.',
        options: () => {
          const opts: [string, string][] = [['auto', 'Auto-Detect']]
          for (const ide of this.detectedIdes) {
            opts.push([ide.id, ide.available ? ide.name : `${ide.name} (Not Found)`])
          }
          if (!opts.some(([id]) => id === 'vscode')) opts.push(['vscode', 'VS Code'])
          if (!opts.some(([id]) => id === 'cursor')) opts.push(['cursor', 'Cursor'])
          if (!opts.some(([id]) => id === 'zed')) opts.push(['zed', 'Zed'])
          opts.push(['custom', 'Custom Command Template'])
          return opts
        }
      }),
      createTextSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'customIdeCommand'],
        category: 'Integrations',
        name: 'Custom Editor Command',
        description: 'Command template used when External Editor is Custom ({file}, {line}, {col}, {workspace}).',
        placeholder: 'code -g "{file}:{line}:{col}" "{workspace}"',
        stacked: true
      })
    ])

    const agentGroup = addGroup('integrations-mirrors', 'Agent Bridges & Notifications', [
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'claudeIdeBridge'],
        category: 'Integrations',
        name: 'Claude Code IDE Bridge',
        description: 'Start local WebSocket bridge exposing selection context and diff review to Claude Code.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'claudeRespectFocus'],
        category: 'Integrations',
        name: 'Focus Window On Agent Diff',
        description: 'Bring Byndery to the foreground when Claude Code opens a file or diff.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'mcpServer'],
        category: 'Integrations',
        name: 'Local MCP Server',
        description: 'Run authenticated 127.0.0.1 HTTP MCP endpoint for coding agents.'
      }),
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'agentNotifications'],
        category: 'Integrations',
        name: 'Agent & Command Notifications',
        description: 'Show notifications when background commands or coding agents finish while unfocused.'
      }),
      createNumberSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['integrations', 'longCommandNotifySeconds'],
        category: 'Integrations',
        name: 'Long Command Threshold',
        description: 'Duration in seconds before an unfocused command triggers a completion alert (0 disables).',
        min: 0,
        max: 300,
        step: 5,
        unit: 's',
        disabledWhen: (st) => !st.effective.integrations.agentNotifications
      })
    ])
    const liveIntegrations = buildLiveIntegrationsStatusWidget((fn) => this.cleanups.push(fn))
    liveIntegrations.el.dataset.searchHint ||=
      'mcp server claude bridge cli integrations snippet port token live agent endpoints'
    agentGroup.bandEl.append(liveIntegrations.el)

    if (isWin) {
      addGroup('integrations-mirrors', 'Windows System Hooks', [
        createToggleSetting(ctx, {
          sectionId: 'integrations-mirrors',
          path: ['integrations', 'explorerMenu'],
          category: 'Windows',
          name: 'Explorer Folder Context Menu',
          description: 'Register "Open in Byndery" on folders and folder backgrounds in File Explorer.'
        }),
        createToggleSetting(ctx, {
          sectionId: 'integrations-mirrors',
          path: ['integrations', 'explorerFileMenu'],
          category: 'Windows',
          name: 'Explorer File Context Menu',
          description: 'Register "Open with Byndery" on files, Win+R App Paths, and byndery:// protocol links.'
        }),
        createToggleSetting(ctx, {
          sectionId: 'integrations-mirrors',
          path: ['integrations', 'gitBashForApps'],
          category: 'Windows',
          name: 'Export Git Bash Path For Claude',
          description: 'Set CLAUDE_CODE_GIT_BASH_PATH automatically from installed MSYS2 or Git for Windows.'
        }),
        createToggleSetting(ctx, {
          sectionId: 'integrations-mirrors',
          path: ['integrations', 'toolsOnPath'],
          category: 'Windows',
          name: 'Add Extension Binaries To User PATH',
          description: 'Append installed extension binary directories to your Windows User PATH.'
        })
      ])
    }

    const mirrorGroup = addGroup('integrations-mirrors', 'Extension Mirrors & Sources', [
      createSegmentedSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['packs', 'mirror'],
        category: 'Extensions',
        name: 'Mirror Region',
        description: 'Mirror source used when downloading optional extensions.',
        options: [
          { value: 'auto' satisfies PackMirrorPreset, label: 'Auto' },
          { value: 'global' satisfies PackMirrorPreset, label: 'Global' },
          { value: 'china' satisfies PackMirrorPreset, label: 'China' },
          { value: 'custom' satisfies PackMirrorPreset, label: 'Custom' }
        ]
      }),
      createTextSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['packs', 'customMirrorUrl'],
        category: 'Extensions',
        name: 'Custom Mirror URL',
        description: 'HTTPS mirror template ({url} or {filename}) used when Mirror Region is Custom.',
        placeholder: 'https://mirror.example.com/{url}',
        stacked: true
      }),
      createToggleSetting(ctx, {
        sectionId: 'integrations-mirrors',
        path: ['packs', 'addBinsToPath'],
        category: 'Extensions',
        name: 'Add Binaries To Terminal PATH',
        description: 'Include installed extension binaries on PATH inside integrated terminals.'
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
    wrap.append(h('div', 'by-group-label', 'Operating System Default'))
    const band = h('div', 'by-setting-group')

    const row = h('div', 'vs-setting-item by-setting-row is-split is-last-visible')
    const info = h('div', 'by-setting-info')
    const titleRow = h('div', 'vs-setting-title-row')
    const lbl = h('label', 'vs-setting-title')
    lbl.htmlFor = 'vs-win-def-term'
    lbl.append(h('span', 'vs-setting-cat', 'Window › '), h('span', 'vs-setting-name', 'Windows Default Terminal'))
    titleRow.append(lbl)
    info.append(
      titleRow,
      h('div', 'vs-setting-desc', 'Handle Windows console applications launched from Start or Run.')
    )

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
          showToast('Could not update Default Terminal', 'error', { detail: String(err) })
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
    wrap.append(h('div', 'by-group-label', 'Application Updates'))
    const band = h('div', 'by-setting-group')

    if (u.supportsAutoUpdate) {
      const autoRow = h('div', 'vs-setting-item by-setting-row is-split')
      const info = h('div', 'by-setting-info')
      const titleRow = h('div', 'vs-setting-title-row')
      const lbl = h('label', 'vs-setting-title')
      lbl.htmlFor = 'vs-auto-updates'
      lbl.append(h('span', 'vs-setting-cat', 'Application › '), h('span', 'vs-setting-name', 'Automatic Updates'))
      titleRow.append(lbl)
      info.append(titleRow, h('div', 'vs-setting-desc', 'Download updates automatically in the background.'))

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

    let statusMsg = `Current version: v${u.currentVersion}`
    if (u.status === 'checking') statusMsg = 'Checking for updates…'
    else if (u.status === 'downloading') {
      statusMsg = `Downloading v${u.availableVersion ?? ''} (${Math.round(u.progress * 100)}%)…`
    } else if (u.status === 'ready') statusMsg = `v${u.availableVersion} is ready to install.`
    else if (u.availableVersion) statusMsg = `v${u.availableVersion} is available.`

    const statusRow = h('div', 'vs-setting-item by-setting-row is-split is-last-visible')
    const sInfo = h('div', 'by-setting-info')
    const sTitleRow = h('div', 'vs-setting-title-row')
    const sTitle = h('div', 'vs-setting-title')
    sTitle.append(h('span', 'vs-setting-cat', 'Application › '), h('span', 'vs-setting-name', 'Byndery Version'))
    sTitleRow.append(sTitle)
    sInfo.append(sTitleRow, h('div', 'vs-setting-desc', statusMsg))

    const right = h('div', 'by-setting-actions-col')
    const ctrl = h('div', 'by-setting-ctrl by-updates-btns')
    if (u.canCheck) {
      const btn = h('button', 'vs-btn', 'Check for Updates')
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
        u.installSupported ? (u.canInstall ? 'Install & Restart' : 'Download Update') : 'Release Notes'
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
    this.modBtn.textContent = modCount > 0 ? `@modified (${modCount})` : '@modified'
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
    backBtn.title = 'Back to all settings'
    backBtn.append(svgIcon('arrowLeft', 'ic'), h('span', '', 'All Settings'))
    backBtn.addEventListener('click', () => this.jumpToSection('terminal-defaults'))

    const label = h('span', 'by-scope-pill', `Profile: ${prof?.name ?? this.activeProfilePageId}`)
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
      this.countBadge.textContent = isFiltering ? `${count} matching` : ''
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
    this.countBadge.textContent = isFiltering
      ? `${totalVisible} setting${totalVisible === 1 ? '' : 's'}`
      : ''
  }

  syncAll(): void {
    const st = this.state()

    if (st.error) {
      this.errorBanner.hidden = false
      this.errorBanner.replaceChildren(
        svgIcon('warning', 'ic'),
        h('span', '', `${st.error} — fix syntax in settings.json.`)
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

  private openProfilePage(profileId: string): void {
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
    this.streamWrap.scrollTop = 0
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
          name: `${from.name} Copy`,
          icon: from.icon,
          accent: from.accent,
          command: from.command || from.program,
          args: [...(from.args ?? [])],
          startIn: from.startIn,
          env: { ...(from.env ?? {}) },
          hidden: false
        }
      : {
          name: 'New Profile',
          icon: api.platform === 'win32' ? 'pwsh' : 'terminal',
          accent: VS_ACCENT_PRESETS[n % VS_ACCENT_PRESETS.length],
          command: api.platform === 'win32' ? (hasPwsh ? 'pwsh.exe' : 'powershell.exe') : '/bin/sh',
          args: [],
          startIn: '',
          env: {}
        }

    await this.commitSet(['profiles', id], entry)
    this.openProfilePage(id)
    showToast(from ? `Duplicated "${from.name}".` : 'Created profile.', 'success')
  }

  async importFromWindowsTerminal(): Promise<void> {
    try {
      const res = await api.settings.importWindowsTerminal()
      if (!res || !res.schemes.length) {
        showToast('No Windows Terminal color schemes found on this machine.', 'info')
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
      showToast(`Imported ${added} color scheme${added === 1 ? '' : 's'} from Windows Terminal.`, 'success')
    } catch (err) {
      showToast('Import failed', 'error', { detail: String(err) })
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
