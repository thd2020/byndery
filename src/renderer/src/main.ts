import './canvas-font-shim'
import '@fontsource-variable/source-serif-4/opsz.css'
import '@fontsource-variable/source-serif-4/opsz-italic.css'
import './terminal/terminal.css'
import './editor/editor.css'

import type { DetectedIde, GitState, IntegrationStatus, SelectionSnapshot } from '../../shared/api'
import type { PackStatus } from '../../shared/packs'
import { basename, dirname, fromMsys, isWindowsPath, join, normalize, relative, relativeFrom } from '../../shared/paths'
import { DEFAULT_SETTINGS, type LayoutMode, type Profile, type SettingsState } from '../../shared/settings'
import * as bridgeMod from './bridge'
import { api, h, isMac } from './bridge'
import { anchorFromElement, popupMenu, showContextMenu, type RichMenuItem } from './context-menu'
import { EditorArea, type OpenDiffRequest, type OpenOptions } from './editor/host'
import { HistoryPanel } from './history-panel'
import { profileIconFor, svgIcon, type IconName } from './icons'
import { chordOf, focusScope, formatKey, Keymap, normalizeChord, type Action } from './keymap'
import { Palette, type Command } from './palette'
import { revealInOsLabel, toOsPath } from './pathbar'
import type { SettingsSheet } from './settings/index'
import { Sidebar, type SidebarTab } from './sidebar'
import { StatusBar } from './statusbar'
import { TerminalArea } from './terminal/index'
import { applyAppAppearance, cssVar, isDark, onThemeChange } from './theme'
import { showToast } from './toast'

// Wire our modern custom themed context menu into bridge.ts so every `api.menu(...)`
// call across tree, editor, terminal, pathbar, statusbar, and titlebar upgrades automatically.
const registerCustomMenu = (
  bridgeMod as unknown as {
    setCustomMenuRenderer?: (fn: typeof showContextMenu | null) => void
  }
).setCustomMenuRenderer
if (typeof registerCustomMenu === 'function') {
  registerCustomMenu(showContextMenu)
} else {
  // Pre-merge fallback before backend branch adds `setCustomMenuRenderer`.
  ;(api as unknown as { menu: typeof showContextMenu }).menu = showContextMenu
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector(sel) as T
if (isMac) document.body.classList.add('mac')

// Defensive optional-API bridges for parallel workstreams (`backend` & `terminal-editor`).
interface ExtendedWinApi {
  onCloseRequested?: (cb: () => void) => () => void
  forceClose?: () => void
}
interface ExtendedSysInfo {
  isElevated?: boolean
}
interface ExtendedPackStatus extends PackStatus {
  installedItems?: { kind: string; label: string; detail?: string; path?: string; active?: boolean }[]
  installedSizeBytes?: number | null
}
interface ExtendedTerminalArea {
  openAdmin?: (cwd?: string) => Promise<void>
  splitAdmin?: (direction: 'horizontal' | 'vertical') => Promise<void>
  isActiveElevated?: () => boolean
  sendCommand?: (cmd: string) => void
  refreshFonts?: () => void
}

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// ============================================================================
// Persisted Per-Layout Preferences
// ============================================================================

type CompanionPane = 'files' | 'changes' | 'editor'

interface LayoutPrefs {
  sidebarByMode: Partial<Record<LayoutMode, number>>
  editorByMode: Partial<Record<LayoutMode, number>>
  sidebarHiddenByMode: Partial<Record<LayoutMode, boolean>>
  companionPane: CompanionPane
  zoom: number
}

const LAYOUT_PREFS_KEY = 'byndery.layout.v2'

function loadPrefs(): LayoutPrefs {
  const base: LayoutPrefs = {
    sidebarByMode: {},
    editorByMode: {},
    sidebarHiddenByMode: {},
    companionPane: 'files',
    zoom: 0
  }
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_PREFS_KEY) ?? 'null') as Partial<LayoutPrefs> | null
    if (!raw || typeof raw !== 'object') return base
    return {
      sidebarByMode: raw.sidebarByMode ?? {},
      editorByMode: raw.editorByMode ?? {},
      sidebarHiddenByMode: raw.sidebarHiddenByMode ?? {},
      companionPane: raw.companionPane === 'changes' || raw.companionPane === 'editor' ? raw.companionPane : 'files',
      zoom: typeof raw.zoom === 'number' ? raw.zoom : 0
    }
  } catch {
    return base
  }
}

const prefs = loadPrefs()
const savePrefs = (): void => {
  try {
    localStorage.setItem(LAYOUT_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // Storage unavailable; layout simply does not persist.
  }
}

// ============================================================================
// Window State (Rigorous One-Shell-Per-Window)
// ============================================================================

let state: SettingsState = {
  effective: DEFAULT_SETTINGS,
  user: {},
  profiles: [],
  file: ''
}
let settingsLoaded = false
/** Locked once during boot; every tab and split in this window runs this shell. */
let windowProfileId = api.sys.profileId?.trim() ?? ''
let windowProfileLocked = false

let root = ''
let layoutMode: LayoutMode = 'workspace'
let companionPane: CompanionPane = prefs.companionPane
let follow = false
let alwaysOnTop = false
let windowFocused = true
let filesCache: string[] | null = null
let lastGit: GitState | null = null
let lastPacks: PackStatus[] = []
let integrationStatus: IntegrationStatus | null = null
let detectedIdes: DetectedIde[] = []

const samePath = (a: string, b: string): boolean =>
  api.platform === 'win32' ? normalize(a).toLowerCase() === normalize(b).toLowerCase() : normalize(a) === normalize(b)

function currentProfile(): Profile | null {
  return (
    state.profiles.find((p) => p.id === windowProfileId) ??
    state.profiles.find((p) => !p.hidden) ??
    state.profiles[0] ??
    null
  )
}

function currentCwd(): string {
  return terms.activeCwd || root
}

function resolveInitialProfileId(s: SettingsState): string {
  const requested = api.sys.profileId?.trim()
  if (requested && s.profiles.some((p) => p.id === requested)) return requested
  const def = s.effective.general.defaultProfile?.trim()
  if (def && s.profiles.some((p) => p.id === def && !p.hidden)) return def
  return s.profiles.find((p) => !p.hidden)?.id ?? s.profiles[0]?.id ?? requested ?? ''
}

function syncWindowTitle(): void {
  const ws = basename(root) || root
  const prof = currentProfile()?.name
  if (ws && prof) document.title = `${ws} — ${prof} · byndery`
  else if (prof) document.title = `${prof} · byndery`
  else if (ws) document.title = `${ws} · byndery`
  else document.title = 'byndery'
}

// ============================================================================
// Core Components
// ============================================================================

const keymap = new Keymap()

const statusBar = new StatusBar($('#statusbar'), {
  onOpenProfileMenu: (anchorEl) => void openProfileMenu(anchorEl, true),
  onOpenAdminMenu: (anchorEl) => void openAdminMenu(anchorEl, true),
  onOpenChanges: () => openSidebarChanges(),
  onOpenBridgeMenu: (anchorEl) => void openBridgeMenu(anchorEl),
  onOpenPacksMenu: (anchorEl) => void openPacksMenu(anchorEl),
  onOpenSettings: (page) => void openSettings(page),
  onChooseLayout: (anchorEl) => void openLayoutMenu(anchorEl)
})

const sidebar = new Sidebar($('#sidebar'), {
  getDefaultIde: () => state.effective.integrations.defaultIde,
  getCustomIdeCommand: () => state.effective.integrations.customIdeCommand,
  getConfirmDelete: () => state.effective.files.confirmDelete,
  getDetectedIdes: async () => {
    if (!detectedIdes.length) detectedIdes = await api.editors.detect().catch(() => [])
    return detectedIdes
  }
})
const tree = sidebar.tree
const pathBar = sidebar.pathBar

const terms = new TerminalArea(
  $('#term-tabs'),
  $('#term-host'),
  () => root,
  () => state,
  () => windowProfileId,
  (profileId, cwd) => void api.win.newWindow({ profileId, cwd })
)

const editor = new EditorArea(
  $('#editor'),
  $('#editor-tabs .tabs'),
  $('#editor-host'),
  $('#editor-toolbar'),
  $('#editor-rail'),
  statusBar.editorSlot,
  () => root,
  () => state.effective
)

const historyPanel = new HistoryPanel({
  getScopeChord: () => keymap.keysOf('history')[0] || 'Mod+K'
})

// Lazy-loaded Settings Studio so Terminal-only boot stays blazing fast.
let settingsSheet: SettingsSheet | null = null
let settingsLoadPromise: Promise<SettingsSheet> | null = null

async function ensureSettingsSheet(): Promise<SettingsSheet> {
  if (settingsSheet) return settingsSheet
  if (!settingsLoadPromise) {
    settingsLoadPromise = (async () => {
      const { SettingsSheet: Sheet } = await import('./settings/index')
      const sheet = new Sheet(
        () => state,
        () => windowProfileId,
        keymap,
        (p) => void openFileInApp(p, { pin: true }),
        (profileId) => void api.win.newWindow({ profileId, cwd: currentCwd() })
      )
      settingsSheet = sheet
      return sheet
    })().catch((err) => {
      settingsLoadPromise = null
      throw err
    })
  }
  return settingsLoadPromise
}

async function openSettings(page?: string): Promise<void> {
  palette.close(false)
  historyPanel.close(false)
  try {
    const sheet = await ensureSettingsSheet()
    sheet.open(page)
  } catch (err) {
    showToast('Could not open Settings', 'error', { detail: String(err) })
  }
}

async function toggleSettings(): Promise<void> {
  if (settingsSheet?.isOpen) {
    settingsSheet.close()
    return
  }
  await openSettings()
}

// ============================================================================
// Admin Terminal & Command Execution Helpers
// ============================================================================

function syncAdminStatus(): void {
  const t = terms as unknown as ExtendedTerminalArea
  const sys = api.sys as unknown as ExtendedSysInfo
  statusBar.setElevated(!!t.isActiveElevated?.(), !!sys.isElevated)
}

function sendTerminalCommand(cmd: string): void {
  const t = terms as unknown as ExtendedTerminalArea
  if (typeof t.sendCommand === 'function') {
    t.sendCommand(cmd)
    terms.focus()
    return
  }
  // Pre-merge fallback before terminal-editor branch adds `sendCommand`.
  const activeId = terms.activeId
  if (activeId != null) {
    api.term.write(activeId, cmd + '\r')
    terms.focus()
  } else {
    void terms.open(currentCwd()).then(() => {
      const id = terms.activeId
      if (id != null) api.term.write(id, cmd + '\r')
      else terms.insert(cmd + '\r')
      terms.focus()
    })
  }
}

function openAdminTerminal(dir?: string): void {
  if (layoutMode === 'reader' || layoutMode === 'companion') {
    setLayout('workspace', { autoOpenTerminal: false })
  }
  const t = terms as unknown as ExtendedTerminalArea
  if (typeof t.openAdmin === 'function') {
    void t.openAdmin(dir ?? currentCwd()).finally(() => syncAdminStatus())
  } else {
    showToast('Admin terminal is unavailable in this build', 'warn')
  }
}

function splitAdminTerminal(direction: 'horizontal' | 'vertical'): void {
  if (layoutMode === 'reader' || layoutMode === 'companion') {
    setLayout('workspace', { autoOpenTerminal: false })
  }
  const t = terms as unknown as ExtendedTerminalArea
  if (typeof t.splitAdmin === 'function') {
    void t.splitAdmin(direction).finally(() => syncAdminStatus())
  } else {
    showToast('Admin terminal split is unavailable in this build', 'warn')
  }
}

/**
 * Window-wide `Mod+Shift+C` (`copy.path`): copies the most relevant OS-native path
 * based on active pane focus (File Tree -> Editor -> Terminal CWD -> Workspace root).
 */
function copyActivePath(): void {
  const scope = focusScope()
  let target: string | null = null

  if (scope === 'tree') {
    target = tree.selectedPath || root
  } else if (scope === 'editor') {
    target = editor.activePath || root
  } else if (scope !== 'terminal' && editor.visible && editor.activePath) {
    target = editor.activePath
  } else {
    target = terms.activeCwd || root
  }

  if (!target) {
    showToast('No path available to copy', 'warn', { durationMs: 1800 })
    return
  }

  const formatted = toOsPath(target)
  api.clipboard.write(formatted)
  showToast(`Copied path: ${formatted}`, 'info', { durationMs: 2200 })
}

// ============================================================================
// Titlebar Chrome & Window Controls
// ============================================================================

function captionSvg(kind: 'maximize' | 'restore'): SVGSVGElement {
  const t = document.createElement('template')
  const inner =
    kind === 'restore'
      ? '<path d="M3.2 3.2V1.5h5.3v5.3H6.8" /><rect x="1.5" y="3.2" width="5.3" height="5.3" />'
      : '<rect x="1.5" y="1.5" width="7" height="7" />'
  t.innerHTML = `<svg viewBox="0 0 10 10" aria-hidden="true">${inner}</svg>`
  return t.content.firstElementChild as SVGSVGElement
}

function isWindowTranslucent(): boolean {
  return state.effective.window.material !== 'solid' || state.effective.window.opacity < 0.99
}

function syncChrome(): void {
  if (isWindowTranslucent()) {
    api.win.setTitleBarColors('transparent', cssVar('--text-2'))
  } else {
    api.win.setTitleBarColors(cssVar('--bg-chrome'), cssVar('--text-2'))
  }
}

onThemeChange(() => {
  syncChrome()
  void api.win.setEffects(state.effective.window.material, isDark())
})
syncChrome()

const LAYOUT_BUTTON_META: Record<LayoutMode, { label: string; icon: IconName; actionId: string }> = {
  workspace: { label: 'Workspace', icon: 'layoutWorkspace', actionId: 'layout.workspace' },
  terminal: { label: 'Terminal', icon: 'layoutTerminal', actionId: 'layout.terminal' },
  reader: { label: 'Reader', icon: 'layoutReader', actionId: 'layout.reader' },
  companion: { label: 'Companion', icon: 'layoutCompanion', actionId: 'layout.companion' }
}

const layoutBtns = new Map<LayoutMode, HTMLButtonElement>()
for (const btn of document.querySelectorAll<HTMLButtonElement>('#layout-switcher [data-layout]')) {
  const mode = btn.dataset.layout as LayoutMode
  const meta = LAYOUT_BUTTON_META[mode]
  if (!meta) continue
  btn.replaceChildren(svgIcon(meta.icon, 'ic'))
  btn.addEventListener('click', () => setLayout(mode))
  layoutBtns.set(mode, btn)
}

$('#pin-button').append(svgIcon('pin', 'ic'))
$('#sidebar-toggle').append(svgIcon('sidebar', 'ic'))
$('#settings-button').append(svgIcon('settings', 'ic'))

if (!isMac) {
  $('#caption').hidden = false
  $('#cap-min').addEventListener('click', () => api.win.minimize())
  $('#cap-max').addEventListener('click', () => api.win.toggleMaximize())
  $('#cap-close').addEventListener('click', () => api.win.close())
  api.win.onMaximized((max) => {
    document.body.classList.toggle('maximized', max)
    const btn = $('#cap-max')
    btn.title = max ? 'Restore' : 'Maximize'
    btn.setAttribute('aria-label', max ? 'Restore' : 'Maximize')
    btn.replaceChildren(captionSvg(max ? 'restore' : 'maximize'))
  })
}

// Graceful window close confirmation when unsaved edits or running terminals exist.
let closeConfirmPending = false

function forceCloseWindow(): void {
  const extWin = api.win as unknown as ExtendedWinApi
  if (typeof extWin.forceClose === 'function') extWin.forceClose()
  else api.win.close()
}

;(api.win as unknown as ExtendedWinApi).onCloseRequested?.(() => {
  if (closeConfirmPending) return
  if (!state.effective.general.confirmClose) {
    forceCloseWindow()
    return
  }

  const dirtyTabs = editor.getOpenTabs().filter((t) => t.isDirty)
  const hasDirty = editor.hasDirty() || dirtyTabs.length > 0
  const runningTabs = terms.listTabs().filter((t) => t.status === 'busy' || t.status === 'attention')
  const hasRunning = terms.hasRunning() || runningTabs.length > 0

  if (!hasDirty && !hasRunning) {
    forceCloseWindow()
    return
  }

  const lines: string[] = []
  if (hasDirty) {
    const names = dirtyTabs.slice(0, 5).map((t) => `• ${t.label}`)
    const extra = dirtyTabs.length > 5 ? `\n• +${dirtyTabs.length - 5} more` : ''
    lines.push(
      dirtyTabs.length > 0
        ? `Unsaved files (${dirtyTabs.length}):\n${names.join('\n')}${extra}`
        : 'There are unsaved file changes in the editor.'
    )
  }
  if (hasRunning) {
    const count = runningTabs.length
    lines.push(
      count > 0
        ? `${count} terminal ${count === 1 ? 'process is' : 'processes are'} still running.`
        : 'A terminal process is still running.'
    )
  }

  closeConfirmPending = true
  void api
    .confirm('Close window?', lines.join('\n\n'), ['Close Anyway', 'Cancel'])
    .then((choice) => {
      if (choice === 0) forceCloseWindow()
    })
    .finally(() => {
      closeConfirmPending = false
    })
})

function renderProfilePill(): void {
  const pill = $('#profile-pill')
  const profile = currentProfile()
  statusBar.setProfile(profile)
  if (!profile) {
    pill.hidden = true
    return
  }
  pill.hidden = false
  const dot = h('span', 'pill-dot')
  dot.style.background = profile.accent || 'var(--accent)'
  pill.replaceChildren(
    dot,
    svgIcon(profileIconFor(profile), 'pill-ic'),
    h('span', 'pill-label', profile.name),
    svgIcon('chevronDown', 'pill-chev')
  )
  pill.title = `Shell profile: ${profile.name} (locked to this window) — Click for profile & pack options`
}

async function openProfileMenu(anchorEl?: HTMLElement, preferAbove = false): Promise<void> {
  const visible = state.profiles.filter((p) => !p.hidden)
  const anchor = anchorEl ? anchorFromElement(anchorEl, { preferAbove, align: 'left' }) : undefined
  const adminAccel = keymap.keysOf('term.newAdmin')[0]
  const items: RichMenuItem[] = [
    ...(visible.length
      ? [
          { header: true, label: 'Shell Profiles' },
          ...visible.map<RichMenuItem>((p) => ({
            id: `profile:${p.id}`,
            label: p.name,
            icon: profileIconFor(p),
            checked: p.id === windowProfileId,
            hint: p.id === windowProfileId ? 'New tab' : 'New window ↗'
          })),
          { separator: true }
        ]
      : []),
    { id: 'new-admin', label: 'New Admin Terminal Tab', icon: 'shield', accel: adminAccel },
    { id: 'new-win-same', label: `New ${currentProfile()?.name ?? 'Shell'} Window`, icon: 'windowNew', hint: '↗' },
    { separator: true },
    { id: 'packs', label: 'Install Optional Packs…', icon: 'package' },
    { id: 'manage', label: 'Manage Profiles…', icon: 'settings' }
  ]
  const picked = await popupMenu(items, anchor)
  if (!picked) return
  if (picked === 'manage') {
    void openSettings('profiles')
  } else if (picked === 'packs') {
    void openSettings('packs')
  } else if (picked === 'new-admin') {
    openAdminTerminal(currentCwd())
  } else if (picked === 'new-win-same') {
    void api.win.newWindow({ profileId: windowProfileId, cwd: currentCwd() })
  } else if (picked.startsWith('profile:')) {
    const id = picked.slice(8)
    if (id === windowProfileId) {
      if (layoutMode === 'reader' || layoutMode === 'companion') setLayout('workspace')
      void terms.open(currentCwd())
    } else {
      void api.win.newWindow({ profileId: id, cwd: currentCwd() })
    }
  }
}

async function openAdminMenu(anchorEl?: HTMLElement, preferAbove = true): Promise<void> {
  const anchor = anchorEl ? anchorFromElement(anchorEl, { preferAbove, align: 'left' }) : undefined
  const items: RichMenuItem[] = [
    { header: true, label: 'Administrator Terminal' },
    { id: 'new', label: 'New Admin Terminal Tab', icon: 'shield', accel: keymap.keysOf('term.newAdmin')[0] },
    { id: 'split-h', label: 'Split Admin Pane Right', icon: 'splitH' },
    { id: 'split-v', label: 'Split Admin Pane Down', icon: 'splitV' }
  ]
  const picked = await popupMenu(items, anchor)
  if (picked === 'new') openAdminTerminal(currentCwd())
  else if (picked === 'split-h') splitAdminTerminal('horizontal')
  else if (picked === 'split-v') splitAdminTerminal('vertical')
}

async function openBridgeMenu(anchorEl?: HTMLElement): Promise<void> {
  const anchor = anchorEl ? anchorFromElement(anchorEl, { preferAbove: true, align: 'left' }) : undefined
  const claudeOn = state.effective.integrations.claudeIdeBridge
  const mcpOn = state.effective.integrations.mcpServer
  const items: RichMenuItem[] = [
    { header: true, label: 'Integrations & Agents' },
    {
      id: 'toggle-claude',
      label: 'Claude IDE Bridge',
      icon: 'plug',
      checked: claudeOn,
      hint: integrationStatus?.claudeBridgePort ? `:${integrationStatus.claudeBridgePort}` : 'Off'
    },
    {
      id: 'toggle-mcp',
      label: 'MCP Server',
      icon: 'sparkle',
      checked: mcpOn,
      hint: integrationStatus?.mcpServerPort ? `:${integrationStatus.mcpServerPort}` : 'Off'
    },
    { separator: true },
    { id: 'copy-snippet', label: 'Copy MCP Config Snippet', icon: 'copy' },
    { id: 'settings', label: 'Open Integrations Settings…', icon: 'settings' }
  ]
  const picked = await popupMenu(items, anchor)
  if (!picked) return
  if (picked === 'toggle-claude') {
    await api.settings.set(['integrations', 'claudeIdeBridge'], !claudeOn)
    showToast(`Claude IDE Bridge ${!claudeOn ? 'enabled' : 'disabled'}`, 'info', { durationMs: 2000 })
  } else if (picked === 'toggle-mcp') {
    await api.settings.set(['integrations', 'mcpServer'], !mcpOn)
    showToast(`MCP Server ${!mcpOn ? 'enabled' : 'disabled'}`, 'info', { durationMs: 2000 })
  } else if (picked === 'copy-snippet') {
    try {
      const snippets = await api.integrations.snippets()
      const first = snippets[0]
      if (first?.snippet) {
        api.clipboard.write(first.snippet)
        showToast(`Copied ${first.label} snippet`, 'success', { durationMs: 2200 })
      } else {
        showToast('No MCP snippet available', 'warn', { detail: 'Enable MCP Server in Integrations settings first.' })
      }
    } catch (err) {
      showToast('Could not fetch MCP snippet', 'error', { detail: String(err) })
    }
  } else if (picked === 'settings') {
    void openSettings('integrations')
  }
}

async function openPacksMenu(anchorEl?: HTMLElement): Promise<void> {
  const anchor = anchorEl ? anchorFromElement(anchorEl, { preferAbove: true, align: 'right' }) : undefined
  const installed = lastPacks.filter((p) => p.installed) as ExtendedPackStatus[]
  const items: RichMenuItem[] = []
  if (installed.length > 0) {
    items.push({ header: true, label: `Installed Packs (${installed.length})` })
    for (const p of installed) {
      let hint = p.installedVersion ?? p.manifest.version
      if (!p.healthy) hint = 'Needs repair'
      else if (p.updateAvailable) hint = 'Update'
      else if (typeof p.installedSizeBytes === 'number' && p.installedSizeBytes > 0) {
        hint = formatBytesShort(p.installedSizeBytes)
      } else if (p.installedItems?.length) {
        hint = `${p.installedItems.length} item${p.installedItems.length === 1 ? '' : 's'}`
      }
      items.push({
        id: `pack:${p.manifest.id}`,
        label: p.manifest.name,
        icon: !p.healthy ? 'warning' : 'package',
        checked: p.healthy,
        hint
      })
    }
    items.push({ separator: true })
  }
  items.push({ id: 'manage', label: 'Manage Optional Packs…', icon: 'package' })

  const picked = await popupMenu(items, anchor)
  if (!picked) return
  void openSettings('packs')
}

async function openLayoutMenu(anchorEl?: HTMLElement): Promise<void> {
  const anchor = anchorEl ? anchorFromElement(anchorEl, { preferAbove: true, align: 'right' }) : undefined
  const modes: LayoutMode[] = ['workspace', 'terminal', 'reader', 'companion']
  const picked = await popupMenu(
    [
      { header: true, label: 'Layout Mode' },
      ...modes.map<RichMenuItem>((m) => ({
        id: m,
        label: LAYOUT_BUTTON_META[m].label,
        icon: LAYOUT_BUTTON_META[m].icon,
        checked: m === layoutMode,
        accel: keymap.keysOf(LAYOUT_BUTTON_META[m].actionId)[0]
      }))
    ],
    anchor
  )
  if (picked) setLayout(picked as LayoutMode)
}

function syncShortcutLabels(): void {
  const quickOpenKey = keymap.keysOf('palette.files')[0]
  const kbd = $('#search-kbd')
  kbd.textContent = quickOpenKey ? formatKey(quickOpenKey) : ''
  kbd.hidden = !quickOpenKey
  $('#search-button').title = quickOpenKey ? `Go to file (${formatKey(quickOpenKey)})` : 'Go to file'

  const openFolderKey = keymap.keysOf('folder.open')[0]
  $('#ws-button').title = `${root ? toOsPath(root) : 'Workspace'}${openFolderKey ? `\nOpen folder (${formatKey(openFolderKey)})` : ''}`

  for (const [mode, btn] of layoutBtns) {
    const meta = LAYOUT_BUTTON_META[mode]
    const k = keymap.keysOf(meta.actionId)[0]
    btn.title = k ? `${meta.label} layout (${formatKey(k)})` : `${meta.label} layout`
  }

  const pinKey = keymap.keysOf('win.pin')[0]
  $('#pin-button').title = pinKey ? `Always on top (${formatKey(pinKey)})` : 'Always on top'

  const sbKey = keymap.keysOf('tree.toggle')[0]
  $('#sidebar-toggle').title = sbKey ? `Toggle sidebar (${formatKey(sbKey)})` : 'Toggle sidebar'

  const setKey = keymap.keysOf('settings')[0]
  $('#settings-button').title = setKey ? `Settings (${formatKey(setKey)})` : 'Settings'

  const upKey = keymap.keysOf('tree.up')[0]
  $('#tree-up').title = upKey ? `Parent folder (${formatKey(upKey)})` : 'Parent folder'
}

// ============================================================================
// 4-Mode Layout Engine & Companion Bar
// ============================================================================

function syncEditorStatusVisibility(): void {
  const show =
    layoutMode === 'reader' ||
    (layoutMode === 'workspace' && editor.visible) ||
    (layoutMode === 'companion' && companionPane === 'editor')
  statusBar.setEditorVisible(show)
}

function clampStoredEditorWidth(desired: number): number {
  const layoutEl = $('#layout')
  const totalW = layoutEl.getBoundingClientRect().width
  if (totalW <= 0) return desired
  const sbHidden =
    layoutMode === 'terminal' ||
    layoutMode === 'companion' ||
    prefs.sidebarHiddenByMode[layoutMode] === true
  const sbW = sbHidden ? 0 : (prefs.sidebarByMode[layoutMode] ?? 256)
  const minTermW = 220
  const maxEditor = Math.max(260, totalW - sbW - minTermW - 4)
  return Math.max(260, Math.min(desired, maxEditor))
}

function applyLayoutStyles(): void {
  const body = document.body
  body.dataset.layout = layoutMode
  body.dataset.companionPane = companionPane

  const sbHidden = layoutMode === 'workspace' || layoutMode === 'reader' ? prefs.sidebarHiddenByMode[layoutMode] === true : false
  body.classList.toggle('no-sidebar', sbHidden)

  const sbW = prefs.sidebarByMode[layoutMode]
  if (typeof sbW === 'number') body.style.setProperty('--sidebar-w', `${sbW}px`)
  else body.style.removeProperty('--sidebar-w')

  const edW = prefs.editorByMode[layoutMode]
  if (typeof edW === 'number') {
    const clamped = layoutMode === 'workspace' ? Math.round(clampStoredEditorWidth(edW)) : edW
    body.style.setProperty('--editor-w', `${clamped}px`)
  } else {
    body.style.removeProperty('--editor-w')
  }

  $('#sidebar-toggle').setAttribute('aria-pressed', String(!sbHidden && layoutMode !== 'terminal'))
  $('#follow-button').setAttribute('aria-pressed', String(follow))
  $('#pin-button').setAttribute('aria-pressed', String(alwaysOnTop))

  for (const [m, btn] of layoutBtns) {
    btn.setAttribute('aria-pressed', String(m === layoutMode))
  }
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#companion-bar [data-companion]')) {
    const active = btn.dataset.companion === companionPane
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-pressed', String(active))
  }

  statusBar.setLayout(layoutMode)
  syncEditorStatusVisibility()
}

function setLayout(mode: LayoutMode, opts: { autoOpenTerminal?: boolean } = {}): void {
  layoutMode = mode
  if (mode === 'companion') {
    if (companionPane === 'files') sidebar.setTab('files')
    else if (companionPane === 'changes') sidebar.setTab('changes')
  }
  applyLayoutStyles()

  if (mode === 'workspace' || mode === 'terminal') {
    if (opts.autoOpenTerminal !== false && !(api.sys.handoff && !hadTerminal) && terms.count === 0 && root) {
      void terms.open(root)
    }
    requestAnimationFrame(() => {
      terms.fit()
      if (mode === 'terminal') terms.focus()
    })
  } else if (mode === 'reader') {
    editor.focus()
  }
}

function setCompanionPane(pane: CompanionPane, focus = true): void {
  companionPane = pane
  prefs.companionPane = pane
  savePrefs()
  if (pane === 'files') sidebar.setTab('files')
  else if (pane === 'changes') sidebar.setTab('changes')
  applyLayoutStyles()
  if (!focus) return
  if (pane === 'editor') editor.focus()
  else if (pane === 'files') tree.focus()
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('#companion-bar [data-companion]')) {
  btn.addEventListener('click', () => {
    const pane = btn.dataset.companion as CompanionPane | undefined
    if (pane) setCompanionPane(pane)
  })
}

function toggleSidebar(): void {
  if (layoutMode === 'terminal') {
    setLayout('workspace')
    prefs.sidebarHiddenByMode.workspace = false
    applyLayoutStyles()
    savePrefs()
    return
  }
  if (layoutMode === 'companion') {
    setCompanionPane(companionPane === 'editor' ? 'files' : 'editor')
    return
  }
  prefs.sidebarHiddenByMode[layoutMode] = !(prefs.sidebarHiddenByMode[layoutMode] === true)
  applyLayoutStyles()
  savePrefs()
  requestAnimationFrame(() => terms.fit())
}

function openSidebarChanges(): void {
  if (layoutMode === 'terminal') setLayout('workspace')
  if (layoutMode === 'companion') {
    setCompanionPane('changes')
    return
  }
  prefs.sidebarHiddenByMode[layoutMode] = false
  sidebar.setTab('changes')
  applyLayoutStyles()
  savePrefs()
  requestAnimationFrame(() => terms.fit())
}

function setPinned(next: boolean, persistSetting = false): void {
  alwaysOnTop = next
  applyLayoutStyles()
  void api.win.setAlwaysOnTop(next).catch((err) => {
    showToast('Could not change Always on Top', 'error', { detail: String(err) })
  })
  if (persistSetting) void api.settings.set(['window', 'alwaysOnTop'], next)
}

// Re-clamp layout widths cleanly when window resizes so #editor never clips off-screen.
window.addEventListener('resize', () => {
  if (layoutMode === 'workspace' && typeof prefs.editorByMode.workspace === 'number') {
    applyLayoutStyles()
  }
})

// Draggable sashes persisting per layout mode, with full pointercancel/lostpointercapture cleanup.
for (const sash of document.querySelectorAll<HTMLElement>('.sash')) {
  sash.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    try {
      sash.setPointerCapture(e.pointerId)
    } catch {
      // Capture may fail on synthetic pointer events; continue gracefully.
    }
    sash.classList.add('dragging')
    const which = sash.dataset.sash
    const rect = $('#layout').getBoundingClientRect()
    let ended = false

    const move = (ev: PointerEvent): void => {
      if (ended) return
      if (which === 'sidebar') {
        const reserveRight = layoutMode === 'workspace' && editor.visible ? 260 + 220 : 220
        const maxSidebar = Math.max(180, Math.min(rect.width * 0.5, rect.width - reserveRight))
        const w = Math.max(180, Math.min(ev.clientX - rect.left, maxSidebar))
        prefs.sidebarByMode[layoutMode] = Math.round(w)
      } else {
        const sbHidden = document.body.classList.contains('no-sidebar')
        const sidebarActualW = sbHidden ? 0 : $('#sidebar').getBoundingClientRect().width
        const minTermW = 220
        const maxEditor = Math.max(260, rect.width - sidebarActualW - minTermW - 4)
        const w = Math.max(260, Math.min(rect.right - ev.clientX, maxEditor))
        prefs.editorByMode[layoutMode] = Math.round(w)
      }
      applyLayoutStyles()
    }

    const end = (): void => {
      if (ended) return
      ended = true
      sash.classList.remove('dragging')
      sash.removeEventListener('pointermove', move)
      sash.removeEventListener('pointerup', end)
      sash.removeEventListener('pointercancel', end)
      sash.removeEventListener('lostpointercapture', end)
      try {
        if (sash.hasPointerCapture(e.pointerId)) sash.releasePointerCapture(e.pointerId)
      } catch {
        // Already released.
      }
      savePrefs()
      terms.fit()
    }

    sash.addEventListener('pointermove', move)
    sash.addEventListener('pointerup', end)
    sash.addEventListener('pointercancel', end)
    sash.addEventListener('lostpointercapture', end)
  })
  sash.addEventListener('dblclick', () => {
    if (sash.dataset.sash === 'sidebar') delete prefs.sidebarByMode[layoutMode]
    else delete prefs.editorByMode[layoutMode]
    applyLayoutStyles()
    savePrefs()
    terms.fit()
  })
}

// ============================================================================
// Workspace, Navigation, Git & File Watch
// ============================================================================

const isUncShareRoot = (p: string): boolean => /^\/\/[^/]+\/[^/]+$/.test(p)

function syncUpButton(): void {
  const upBtn = $<HTMLButtonElement>('#tree-up')
  const atUnixRoot = api.platform !== 'win32' && root === '/'
  const atUncRoot = isUncShareRoot(root)
  upBtn.disabled = atUnixRoot || atUncRoot
}

async function setWorkspace(dir: string): Promise<void> {
  root = normalize(dir)
  filesCache = null
  lastGit = null
  window.clearTimeout(gitTimer)
  $('#ws-name').textContent = basename(root) || root
  syncWindowTitle()
  syncShortcutLabels()
  syncUpButton()
  renderBranchPill(null)
  statusBar.setGit(null, 0)
  await sidebar.setRoot(root)
  if (!/^([A-Z]:)?\/$/.test(root)) void api.fs.watch(root)
  void api.integrations.updateWorkspace(root).catch(() => {})
  void refreshGit()
}

const backHistory: string[] = []
const forwardHistory: string[] = []

async function navigate(dir: string, opts: { history?: 'push' | 'back' | 'forward'; fromTerminal?: boolean } = {}): Promise<void> {
  const to = normalize(dir)
  if (samePath(to, root)) return
  if (opts.history !== 'back' && opts.history !== 'forward') forwardHistory.length = 0
  if (opts.history === 'back') forwardHistory.push(root)
  else backHistory.push(root)
  if (backHistory.length > 100) backHistory.shift()
  await setWorkspace(to)
  if (follow && !opts.fromTerminal) terms.cd(to)
  if (terms.activeCwd) void tree.setCwd(terms.activeCwd, follow)
}

function goBack(): void {
  const to = backHistory.pop()
  if (to) void navigate(to, { history: 'back' })
}

function goForward(): void {
  const to = forwardHistory.pop()
  if (to) void navigate(to, { history: 'forward' })
}

async function goUp(): Promise<void> {
  if (isUncShareRoot(root)) return
  const up = dirname(root)
  if (!samePath(up, root)) return navigate(up)
  if (api.platform !== 'win32') return
  const drives = await api.fs.drives()
  if (drives.length < 2) return
  const id = await popupMenu(
    drives.map<RichMenuItem>((d) => ({
      id: d,
      label: d.replace(/\/$/, ''),
      icon: 'folder',
      checked: samePath(d, root),
      enabled: !samePath(d, root)
    })),
    anchorFromElement($('#tree-up'), { preferAbove: false, align: 'left' })
  )
  if (id) void navigate(id)
}

async function openFolder(): Promise<void> {
  const dir = await api.workspace.pick()
  if (!dir) return
  await setWorkspace(dir)
  if (layoutMode === 'workspace' || layoutMode === 'terminal') {
    void terms.open(dir)
  }
}

let gitRunning = false
let gitQueued = false

async function refreshGit(): Promise<void> {
  if (!root) return
  window.clearTimeout(gitTimer)
  if (gitRunning) {
    gitQueued = true
    return
  }
  const targetRoot = root
  gitRunning = true
  try {
    const s = await api.git.status(targetRoot)
    if (!samePath(targetRoot, root)) return
    lastGit = s
    sidebar.setGit(s)
    renderBranchPill(s)
    statusBar.setGit(s, sidebar.changeCount)
  } catch {
    if (!samePath(targetRoot, root)) return
    lastGit = null
    sidebar.setGit(null)
    renderBranchPill(null)
    statusBar.setGit(null, sidebar.changeCount)
  } finally {
    gitRunning = false
    if (gitQueued) {
      gitQueued = false
      void refreshGit()
    }
  }
}

function renderBranchPill(s: GitState | null): void {
  const b = $('#branch')
  if (!s?.branch) {
    b.hidden = true
    return
  }
  b.hidden = false
  const sync = [s.ahead ? `↑${s.ahead}` : '', s.behind ? `↓${s.behind}` : ''].filter(Boolean).join(' ')
  b.replaceChildren(svgIcon('gitBranch', 'pill-ic'), h('span', 'pill-label', s.branch))
  if (sync) b.append(h('span', 'branch-sync', sync))
  b.title = `Git branch: ${s.branch}${sync ? ` (${sync})` : ''} — Click to open Changes`
}

let gitTimer = 0
const scheduleGit = (): void => {
  window.clearTimeout(gitTimer)
  gitTimer = window.setTimeout(() => void refreshGit(), 250)
}

api.fs.onChange((changes) => {
  const paths = changes.map((c) => c.path)
  if (changes.some((c) => c.kind === 'rename')) filesCache = null
  const visible = paths.filter((p) => !p.includes('/.git/'))
  if (visible.length) {
    void tree.changed(visible)
    editor.onDiskChanges(changes.filter((c) => !c.path.includes('/.git/')))
  }
  scheduleGit()
})

// ============================================================================
// Editor, IDE Handoff, & Agent Integration Helpers
// ============================================================================

async function recaptureOpenEditorBaselines(): Promise<void> {
  const tabs = editor.getOpenTabs()
  await Promise.all(
    tabs.map(async (tab) => {
      if (!tab.path || tab.languageId === 'diff') return
      const r = await api.fs.read(tab.path).catch(() => null)
      if (r?.text != null) {
        await api.fs.captureBaseline(tab.path, r.text).catch(() => {})
      }
    })
  )
}

async function openFileInApp(path: string, opts: OpenOptions & { focus?: boolean } = {}): Promise<void> {
  if (layoutMode === 'terminal') setLayout('workspace')
  if (layoutMode === 'companion') setCompanionPane('editor', opts.focus !== false)
  await editor.open(path, opts)
  if (opts.focus !== false) editor.focus()
}

async function openDiffInApp(req: OpenDiffRequest & { focus?: boolean }): Promise<void> {
  if (layoutMode === 'terminal') setLayout('workspace')
  if (layoutMode === 'companion') setCompanionPane('editor', req.focus !== false)
  await editor.openDiff(req)
  if (req.focus !== false) editor.focus()
}

async function ensureDetectedIdes(): Promise<DetectedIde[]> {
  if (!detectedIdes.length) {
    detectedIdes = await api.editors.detect().catch(() => [])
  }
  return detectedIdes
}

function resolveDefaultIde(ides: DetectedIde[]): DetectedIde | null {
  const available = ides.filter((i) => i.available)
  const pref = state.effective.integrations.defaultIde
  if (pref && pref !== 'auto') {
    const found = available.find((i) => i.id === pref)
    if (found) return found
  }
  return available[0] ?? null
}

async function openPathInIde(ideId: string, filePath: string, line?: number, col?: number): Promise<void> {
  try {
    await api.editors.openIn(ideId, root, filePath, line, col)
  } catch (err) {
    showToast('Could not open in external IDE', 'error', { detail: String(err) })
  }
}

async function openInDefaultIde(filePath?: string, line?: number, col?: number): Promise<void> {
  const ides = await ensureDetectedIdes()
  const ide = resolveDefaultIde(ides)
  const target = filePath ?? editor.activePath ?? root
  if (!target) return
  if (!ide && state.effective.integrations.defaultIde !== 'custom') {
    showToast('No supported IDE detected', 'warn', {
      detail: 'Configure a custom IDE command in Settings → Integrations & Agents.',
      action: { label: 'Open Settings', run: () => void openSettings('integrations') }
    })
    return
  }
  await openPathInIde(ide?.id ?? 'custom', target, line, col)
}

/**
 * Ctrl+L (`editor.send`): tries the native Claude IDE Bridge `@-mention` first
 * when Claude Code is connected, falling back gracefully to sending `@relpath#Lstart-end`
 * straight into the active terminal.
 */
async function sendSelectionToAgentOrTerminal(preformattedRef?: string): Promise<void> {
  const sel = editor.activeSelection
  const filePath = sel?.filePath ?? editor.activePath

  if (filePath && integrationStatus && integrationStatus.claudeClients > 0) {
    try {
      const sent = await api.integrations.sendAtMention(
        filePath,
        sel && !sel.isEmpty ? sel.startLine : undefined,
        sel && !sel.isEmpty ? sel.endLine : undefined
      )
      if (sent) {
        showToast('Sent mention to Claude Code', 'success', {
          detail: basename(filePath),
          durationMs: 1800
        })
        return
      }
    } catch {
      // Fall through cleanly to terminal send.
    }
  }

  let ref = preformattedRef
  if (!ref && filePath) {
    const rel = relativeFrom(terms.activeCwd || root, filePath) ?? filePath
    ref = `@${rel.includes(' ') ? `"${rel}"` : rel}`
    if (sel && !sel.isEmpty) {
      ref += sel.startLine === sel.endLine ? `#L${sel.startLine}` : `#L${sel.startLine}-${sel.endLine}`
    }
  }
  if (!ref) return

  if (layoutMode === 'reader' || layoutMode === 'companion') setLayout('workspace')
  terms.send(ref + ' ')
  terms.focus()
}

// ============================================================================
// Cross-Pane Coupling & Bridge Events
// ============================================================================

terms.onCwd.on((cwd) => {
  syncAdminStatus()
  if (!cwd) return
  if (follow && relative(root, cwd) == null) {
    void navigate(cwd, { fromTerminal: true })
    return
  }
  void tree.setCwd(cwd, follow, true)
})

let hadTerminal = false
terms.onActivity.on(() => {
  syncAdminStatus()
  if (terms.count > 0) hadTerminal = true
  else if (hadTerminal && api.sys.handoff) {
    api.win.close()
    return
  }
  scheduleGit()
})

terms.onOpen.on(({ path, line, col }) => {
  void api.fs.stat(path).then((st) => {
    if (st?.dir) {
      if (root && relative(root, path) != null) {
        void tree.reveal(path).then(() => tree.toggle(path, true))
      } else {
        void navigate(path)
      }
      return
    }
    void openFileInApp(path, { line, col, pin: true })
  })
})

terms.onOpenInIde.on(({ path, line, col }) => void openInDefaultIde(path, line, col))

terms.onAttention.on((ev) => {
  if (!windowFocused && state.effective.integrations.agentNotifications) {
    api.win.requestAttention(ev.level === 'error')
  }
  if (ev.title) {
    const kind = ev.level === 'error' ? 'error' : ev.level === 'attention' ? 'warn' : 'info'
    showToast(ev.title, kind, { detail: ev.body })
  }
})

sidebar.onOpenDiff.on((req) => {
  void openDiffInApp({ ...req, editable: req.editable !== false })
})

sidebar.onRefreshGit.on(() => void refreshGit())
sidebar.onRefreshFiles.on(() => {
  filesCache = null
})
sidebar.onResetBaseline.on(() => {
  void recaptureOpenEditorBaselines()
})

sidebar.onCountChange.on((count) => {
  const badge = $('#companion-changes-badge')
  badge.textContent = count > 99 ? '99+' : String(count)
  badge.hidden = count === 0
  statusBar.setGit(lastGit, count)
})

sidebar.onTabChange.on((tab: SidebarTab) => {
  if (layoutMode === 'companion' && companionPane !== 'editor') {
    companionPane = tab
    prefs.companionPane = tab
    applyLayoutStyles()
  }
})

tree.open.on(({ path, pin }) => void openFileInApp(path, { pin }))
tree.folderClicked.on((dir) => {
  if (follow) terms.cd(dir)
})
tree.enter.on((dir) => void navigate(dir))
tree.terminalHere.on((dir) => {
  if (layoutMode === 'reader' || layoutMode === 'companion') setLayout('workspace')
  void terms.open(dir)
})
tree.adminTerminalHere.on((dir) => {
  openAdminTerminal(dir)
})
tree.agentHere.on(({ dir, command }) => {
  if (layoutMode === 'reader' || layoutMode === 'companion') setLayout('workspace')
  void terms.open(dir).then(() => sendTerminalCommand(command))
})
tree.sendToTerminal.on((paths) => {
  if (layoutMode === 'reader' || layoutMode === 'companion') setLayout('workspace')
  for (const p of paths) terms.sendPath(p)
  terms.focus()
})
tree.dropOnTerminal.on(({ path, x, y }) => {
  if (!terms.handleOsDrop([path], x, y)) terms.sendPath(path)
  terms.focus()
})
tree.dropOnEditor.on((path) => {
  void openFileInApp(path, { pin: true })
})
tree.openInIde.on(({ path, ideId }) => void openPathInIde(ideId, path))
pathBar.navigate.on((dir) => void navigate(dir))
pathBar.openAdminHere.on((dir) => openAdminTerminal(dir))

editor.onVisibility.on(() => {
  syncEditorStatusVisibility()
  if (layoutMode === 'workspace') requestAnimationFrame(() => terms.fit())
})

editor.onSend.on((ref) => void sendSelectionToAgentOrTerminal(ref))
editor.onOpenInIde.on(({ path, line, col }) => void openInDefaultIde(path, line, col))

let selectionDebounce = 0
editor.onSelectionChange.on((sel: SelectionSnapshot | null) => {
  window.clearTimeout(selectionDebounce)
  selectionDebounce = window.setTimeout(() => {
    api.integrations.reportSelection(sel)
  }, 120)
})

editor.onTabsChange.on((tabs) => {
  api.integrations.reportEditors(tabs)
  $('#companion-editor-dot').hidden = tabs.length === 0
  const active = tabs.find((t) => t.isActive)
  if (active?.path && root && relative(root, active.path) != null) {
    void tree.reveal(active.path, false)
  }
})

// Window OS drag-drop & focus wiring
api.win.onFocusChange((focused) => {
  windowFocused = focused
  document.body.classList.toggle('unfocused', !focused)
  terms.setWindowFocused(focused)
  if (focused) syncAdminStatus()
})

const IMAGE_DROP_RE = /\.(?:png|jpe?g|gif|webp|svg|avif)$/i

async function openDroppedPaths(paths: string[]): Promise<void> {
  for (const p of paths) {
    const st = await api.fs.stat(p).catch(() => null)
    if (!st) continue
    if (st.dir && paths.length === 1) {
      await navigate(p)
      return
    }
    if (!st.dir) await openFileInApp(p, { pin: true })
  }
}

api.win.onDragDrop((ev) => {
  const termHost = $('#term-host')
  if (ev.type === 'enter' || ev.type === 'over') {
    const overTerm = document
      .elementsFromPoint(ev.x, ev.y)
      .some((el) => el instanceof HTMLElement && el.id === 'term-host')
    termHost.classList.toggle('drop-target', overTerm)
    return
  }
  termHost.classList.remove('drop-target')
  if (ev.type !== 'drop' || !ev.paths.length) return

  if (terms.handleOsDrop(ev.paths, ev.x, ev.y)) return

  const normalizedPaths = ev.paths.map((raw) => normalize(raw))
  const stack = document.elementsFromPoint(ev.x, ev.y)
  const mdTarget = stack.find((el): el is HTMLElement => el instanceof HTMLElement && !!el.closest('.md-root'))
  const mdRoot = mdTarget?.closest<HTMLElement>('.md-root') ?? null
  if (mdRoot) {
    const imagePaths = normalizedPaths.filter((p) => IMAGE_DROP_RE.test(p))
    const otherPaths = normalizedPaths.filter((p) => !IMAGE_DROP_RE.test(p))
    if (imagePaths.length > 0) {
      ;(mdTarget ?? mdRoot).dispatchEvent(
        new CustomEvent('byndery:drop-image', {
          bubbles: true,
          composed: true,
          detail: {
            paths: imagePaths,
            path: imagePaths[0],
            x: ev.x,
            y: ev.y
          }
        })
      )
      if (otherPaths.length > 0) void openDroppedPaths(otherPaths)
      return
    }
  }

  // Dropped outside terminal: open files in editor or navigate to dropped directory.
  void openDroppedPaths(normalizedPaths)
})

// Live Agent / CLI / MCP Integration Events
api.integrations.onOpenFile((req) => {
  void openFileInApp(req.filePath, {
    line: req.line,
    col: req.col,
    pin: !req.preview,
    mode: req.view,
    waitId: req.waitId,
    focus: req.focus !== false
  })
})

api.integrations.onOpenDiff((req) => {
  void (async () => {
    const oldPath = req.oldFilePath || req.newFilePath
    const oldRead = oldPath ? await api.fs.read(oldPath).catch(() => null) : null
    const shouldFocus = req.source === 'claude' ? state.effective.integrations.claudeRespectFocus !== false : true
    await openDiffInApp({
      tabName: req.tabName,
      filePath: req.newFilePath || req.oldFilePath,
      originalText: oldRead?.text ?? '',
      proposedText: req.newFileContents,
      source: req.source,
      editable: true,
      focus: shouldFocus
    })
  })()
})

api.integrations.onCloseDiff((tabName) => {
  editor.closeDiff(tabName)
})

api.integrations.onSetLayout((mode) => {
  setLayout(mode)
})

api.integrations.onNotify((ev) => {
  if (!state.effective.integrations.agentNotifications) return
  const kind = ev.level === 'error' ? 'error' : ev.level === 'attention' ? 'warn' : 'info'
  showToast(ev.title, kind, { detail: ev.body })
  if (!windowFocused) {
    api.win.requestAttention(ev.level === 'error')
  }
})

api.integrations.onStatusChange((st) => {
  integrationStatus = st
  if (st.detectedIdes?.length) detectedIdes = st.detectedIdes
  statusBar.setIntegrationStatus(st)
})

// Empty-state settings button fallback event from EditorArea
window.addEventListener('byndery:open-settings', () => void openSettings())

// ============================================================================
// Optional Pack Dynamic Font Loader
// ============================================================================

const loadedPackFonts = new Map<string, FontFace>()

async function loadInstalledPackFonts(preloaded?: PackStatus[]): Promise<void> {
  if (typeof FontFace === 'undefined' || !document.fonts) return
  let packs: PackStatus[]
  try {
    packs = preloaded ?? (await api.packs.list())
  } catch {
    return
  }

  const activeKeys = new Set<string>()
  let changed = false

  for (const pack of packs) {
    if (!pack.installed || !pack.installPath) continue
    const fonts = pack.manifest.provides?.fonts
    if (!fonts?.length) continue

    for (const f of fonts) {
      if (!f.family || !f.file) continue
      const weight = String(f.weight ?? 400)
      const style = f.style ?? 'normal'
      const key = `${pack.manifest.id}|${f.family}|${f.file}|${weight}|${style}`
      activeKeys.add(key)
      if (loadedPackFonts.has(key)) continue

      const absPath = join(pack.installPath, f.file)
      const url = api.fileUrl(absPath)
      try {
        const face = new FontFace(f.family, `url("${url}")`, { weight, style })
        const loaded = await face.load()
        document.fonts.add(loaded)
        loadedPackFonts.set(key, loaded)
        changed = true
      } catch {
        // Font file unavailable (e.g. incomplete pack or browser preview mode).
      }
    }
  }

  for (const [key, face] of loadedPackFonts) {
    if (!activeKeys.has(key)) {
      document.fonts.delete(face)
      loadedPackFonts.delete(key)
      changed = true
    }
  }

  if (changed) {
    const t = terms as unknown as ExtendedTerminalArea
    if (typeof t.refreshFonts === 'function') t.refreshFonts()
    else terms.applySettings()
    editor.applySettings()
  }
}

async function refreshPacksAndFonts(): Promise<void> {
  try {
    const packs = await api.packs.list()
    lastPacks = packs
    statusBar.setPacks(packs)
    await loadInstalledPackFonts(packs)
  } catch {
    // Pack catalog temporarily unavailable.
  }
}

window.addEventListener('byndery:packs-changed', () => {
  void refreshPacksAndFonts()
})

// ============================================================================
// Zoom & Settings Synchronization
// ============================================================================

let zoomBy = prefs.zoom

function applyZoom(): void {
  terms.zoom = zoomBy
  const baseCode = state.effective.editor.fontSize ?? 13
  const size = Math.max(8, baseCode + zoomBy)
  const zoomScale = Math.max(0.6, Math.min(2.0, 1 + zoomBy / 14))
  const rootEl = document.documentElement
  rootEl.style.setProperty('--code-size', `${size}px`)
  rootEl.style.setProperty('--editor-code-size', `${size}px`)
  rootEl.style.setProperty('--editor-zoom', zoomScale.toFixed(4))
  terms.applySettings()
  editor.applySettings()
}

function zoom(delta: number): void {
  zoomBy = delta === 0 ? 0 : Math.max(-6, Math.min(12, zoomBy + delta))
  prefs.zoom = zoomBy
  savePrefs()
  applyZoom()
}

function toggleFollow(): void {
  void api.settings.set(['files', 'sync'], !follow)
}

function syncFollowChanged(): void {
  applyLayoutStyles()
  const cwd = terms.activeCwd
  if (!cwd) return
  if (follow && relative(root, cwd) == null) void navigate(cwd, { fromTerminal: true })
  else void tree.setCwd(cwd, follow)
}

function packSignature(s: SettingsState): string {
  const packProfiles = s.profiles
    .filter((p) => p.packId)
    .map((p) => `${p.id}:${p.packId}`)
    .join(',')
  return `${JSON.stringify(s.effective.packs)}|${packProfiles}`
}

function applySettings(next: SettingsState): void {
  const prev = settingsLoaded ? state : null
  const prevPackSig = prev ? packSignature(prev) : ''
  state = next
  settingsLoaded = true

  if (!windowProfileLocked) {
    windowProfileId = resolveInitialProfileId(next)
    windowProfileLocked = true
  }

  applyAppAppearance(next.effective)
  api.win.setTheme(next.effective.general.theme)
  syncChrome()
  void api.win.setEffects(next.effective.window.material, isDark())

  if (!prev || prev.effective.window.alwaysOnTop !== next.effective.window.alwaysOnTop) {
    setPinned(next.effective.window.alwaysOnTop, false)
  }

  keymap.setOverrides(next.effective.keys)
  tree.setShowHidden(next.effective.files.showHidden)
  renderProfilePill()
  syncWindowTitle()
  syncShortcutLabels()
  applyZoom()

  settingsSheet?.refresh()
  // Avoid scanning disk via `api.packs.list()` on every unrelated setting change.
  if (prev && prevPackSig !== packSignature(next)) {
    void refreshPacksAndFonts()
  }

  if (!prev || prev.effective.files.sync !== next.effective.files.sync) {
    follow = next.effective.files.sync
    if (prev) syncFollowChanged()
    else applyLayoutStyles()
  }
}

api.settings.onChange(applySettings)

// ============================================================================
// Actions, Keymap & Command Palette
// ============================================================================

function toggleFocus(): void {
  if (layoutMode === 'terminal') return terms.focus()
  if (layoutMode === 'reader') {
    const inTree = !!document.activeElement?.closest('#sidebar')
    if (inTree || prefs.sidebarHiddenByMode.reader === true) editor.focus()
    else tree.focus()
    return
  }
  if (layoutMode === 'companion') {
    setCompanionPane(companionPane === 'editor' ? 'files' : 'editor', true)
    return
  }
  const inTerm = !!document.activeElement?.closest('#terminals')
  if (inTerm && editor.visible) editor.focus()
  else {
    if (terms.count === 0) void terms.open(root)
    terms.focus()
  }
}

function ensureTerminalVisible(): void {
  if (layoutMode === 'reader' || layoutMode === 'companion') setLayout('workspace')
}

function focusFileTree(): void {
  if (layoutMode === 'terminal') setLayout('workspace')
  if (layoutMode === 'companion') {
    setCompanionPane('files', true)
    return
  }
  prefs.sidebarHiddenByMode[layoutMode] = false
  sidebar.setTab('files')
  applyLayoutStyles()
  savePrefs()
  requestAnimationFrame(() => terms.fit())
  tree.focus()
}

function openNewEditorNote(): void {
  if (layoutMode === 'terminal') setLayout('workspace')
  if (layoutMode === 'companion') setCompanionPane('editor', true)
  void editor.newUntitled()
}

function reopenEditorPanel(): void {
  if (layoutMode === 'terminal') setLayout('workspace')
  if (layoutMode === 'companion') {
    setCompanionPane('editor', true)
    return
  }
  editor.reopen()
  editor.focus()
}

function hideEditorPanel(): void {
  if (layoutMode === 'reader') {
    setLayout('workspace')
    editor.hide()
    return
  }
  if (layoutMode === 'companion') {
    setCompanionPane('files', true)
    return
  }
  editor.hide()
}

function openPalette(prefix = ''): void {
  historyPanel.close(false)
  palette.show(prefix)
}

function openHistory(): void {
  palette.close(false)
  ensureTerminalVisible()
  const info = terms.getActiveInfo()
  const session = terms.getActiveSessionKey() ?? 'default'
  const cwd = info?.cwd || root
  void historyPanel.open({
    cwd,
    root,
    session,
    put: (text, run) => {
      const activeId = terms.activeId
      if (activeId != null) api.term.write(activeId, '\x15')
      if (run) {
        sendTerminalCommand(text)
      } else {
        terms.insert(text)
        terms.focus()
      }
    }
  })
}

const terminalTabSelectActions: Action[] = Array.from({ length: 9 }, (_, idx) => {
  const num = idx + 1
  return {
    id: `term.tab${num}`,
    label: `Switch to Terminal Tab ${num}`,
    category: 'Terminal',
    keys: [`Mod+${num}`],
    scope: 'terminal',
    hidden: true,
    run: () => {
      if (terms.count === 0) return
      const target = num === 9 && terms.count > 9 ? terms.count - 1 : idx
      terms.select(target)
      syncAdminStatus()
    }
  }
})

const actions: Action[] = [
  // General & Navigation
  { id: 'palette.files', label: 'Go to File', category: 'Navigation', keys: ['Mod+P'], scope: 'window', run: () => openPalette('') },
  { id: 'palette.commands', label: 'Show All Commands', category: 'Navigation', keys: ['Mod+Shift+P', 'F1'], scope: 'window', run: () => openPalette('>'), hidden: true },
  { id: 'copy.path', label: 'Copy Active Path', category: 'Navigation', keys: ['Mod+Shift+C'], scope: 'window', run: copyActivePath },
  { id: 'settings', label: 'Open Settings', category: 'App', keys: ['Mod+,'], scope: 'window', run: () => void toggleSettings() },
  { id: 'history', label: 'Search Command History', category: 'Terminal', keys: ['Mod+K'], scope: 'window', run: openHistory },
  { id: 'folder.open', label: 'Open Folder…', category: 'Workspace', keys: ['Mod+O'], scope: 'window', run: () => void openFolder() },
  { id: 'win.newWindow', label: 'New Window', category: 'Window', keys: ['Mod+Shift+N'], scope: 'window', run: () => void api.win.newWindow({ profileId: windowProfileId, cwd: currentCwd() }) },
  { id: 'win.pin', label: 'Toggle Always on Top', category: 'Window', keys: ['Alt+Shift+P'], scope: 'window', run: () => setPinned(!alwaysOnTop, true) },
  { id: 'win.openInIde', label: 'Open in Default IDE', category: 'Integrations', keys: ['Mod+Shift+O'], scope: 'window', run: () => void openInDefaultIde() },

  // 4-Mode Layouts
  { id: 'layout.workspace', label: 'Switch to Workspace Layout', category: 'Layout', keys: ['Mod+Shift+1'], scope: 'window', run: () => setLayout('workspace') },
  { id: 'layout.terminal', label: 'Switch to Terminal Layout', category: 'Layout', keys: ['Mod+Shift+2'], scope: 'window', run: () => setLayout('terminal') },
  { id: 'layout.reader', label: 'Switch to Reader Layout', category: 'Layout', keys: ['Mod+Shift+3'], scope: 'window', run: () => setLayout('reader') },
  { id: 'layout.companion', label: 'Switch to Companion Layout', category: 'Layout', keys: ['Mod+Shift+4'], scope: 'window', run: () => setLayout('companion') },

  // Terminal (tab, admin, splits, search, zoom, prompts)
  { id: 'term.new', label: 'New Terminal Tab', category: 'Terminal', keys: ['Mod+T', 'Mod+Shift+`'], scope: 'window', run: () => { ensureTerminalVisible(); void terms.open(currentCwd()) } },
  { id: 'term.newAdmin', label: 'New Admin Terminal Tab', category: 'Terminal', keys: ['Alt+Shift+T'], scope: 'window', run: () => openAdminTerminal(currentCwd()) },
  { id: 'term.splitAdminRight', label: 'Split Admin Terminal Right', category: 'Terminal', keys: [], scope: 'window', run: () => splitAdminTerminal('horizontal') },
  { id: 'term.splitAdminDown', label: 'Split Admin Terminal Down', category: 'Terminal', keys: [], scope: 'window', run: () => splitAdminTerminal('vertical') },
  { id: 'term.close', label: 'Close Terminal Pane or Tab', category: 'Terminal', keys: ['Mod+W'], scope: 'terminal', run: () => terms.closeActivePaneOrTab() },
  { id: 'term.splitH', label: 'Split Terminal Right', category: 'Terminal', keys: ['Alt+Shift+Equal'], scope: 'terminal', run: () => { ensureTerminalVisible(); void terms.split('horizontal') } },
  { id: 'term.splitV', label: 'Split Terminal Down', category: 'Terminal', keys: ['Alt+Shift+Minus'], scope: 'terminal', run: () => { ensureTerminalVisible(); void terms.split('vertical') } },
  { id: 'term.search', label: 'Find in Terminal', category: 'Terminal', keys: ['Mod+F'], scope: 'terminal', run: () => { ensureTerminalVisible(); terms.openSearch() } },
  { id: 'term.zoom', label: 'Zoom Terminal Pane', category: 'Terminal', keys: ['Mod+Shift+Z'], scope: 'terminal', run: () => { ensureTerminalVisible(); terms.toggleZoom() } },
  { id: 'term.focusLeft', label: 'Focus Split Pane Left', category: 'Terminal', keys: ['Alt+ArrowLeft'], scope: 'terminal', run: () => terms.focusSplit('left') },
  { id: 'term.focusRight', label: 'Focus Split Pane Right', category: 'Terminal', keys: ['Alt+ArrowRight'], scope: 'terminal', run: () => terms.focusSplit('right') },
  { id: 'term.focusUp', label: 'Focus Split Pane Up', category: 'Terminal', keys: ['Alt+ArrowUp'], scope: 'terminal', run: () => terms.focusSplit('up') },
  { id: 'term.focusDown', label: 'Focus Split Pane Down', category: 'Terminal', keys: ['Alt+ArrowDown'], scope: 'terminal', run: () => terms.focusSplit('down') },
  { id: 'term.prevCommand', label: 'Previous Command Prompt', category: 'Terminal', keys: ['Mod+Up'], scope: 'terminal', run: () => terms.jumpToPrompt(-1) },
  { id: 'term.nextCommand', label: 'Next Command Prompt', category: 'Terminal', keys: ['Mod+Down'], scope: 'terminal', run: () => terms.jumpToPrompt(1) },
  { id: 'term.selectCommand', label: 'Select Last Command Output', category: 'Terminal', keys: [], scope: 'terminal', run: () => { ensureTerminalVisible(); terms.selectCommand() } },
  { id: 'term.clear', label: 'Clear Terminal', category: 'Terminal', keys: [], scope: 'terminal', run: () => { ensureTerminalVisible(); terms.clear() } },
  { id: 'term.next', label: 'Next Terminal Tab', category: 'Terminal', keys: ['Ctrl+Tab', 'Mod+PageDown'], scope: 'terminal', run: () => { terms.next(); syncAdminStatus() } },
  { id: 'term.prev', label: 'Previous Terminal Tab', category: 'Terminal', keys: ['Ctrl+Shift+Tab', 'Mod+PageUp'], scope: 'terminal', run: () => { terms.prev(); syncAdminStatus() } },
  ...terminalTabSelectActions,
  { id: 'focus.toggle', label: 'Switch Focus Between Terminal and Editor', category: 'Navigation', keys: ['Mod+`'], scope: 'window', run: toggleFocus },

  // Sidebar & Tree
  { id: 'tree.focus', label: 'Focus File Tree', category: 'Sidebar', keys: ['Mod+Shift+E'], scope: 'window', run: focusFileTree },
  { id: 'sidebar.changes', label: 'Show Changes & Agent Review', category: 'Sidebar', keys: ['Mod+Shift+G'], scope: 'window', run: openSidebarChanges },
  { id: 'tree.toggle', label: 'Toggle Sidebar', category: 'Sidebar', keys: ['Mod+B'], scope: 'window', run: toggleSidebar },
  { id: 'tree.follow', label: 'Sync File Tree with Terminal Folder', category: 'Sidebar', keys: [], scope: 'window', run: toggleFollow },
  { id: 'tree.collapse', label: 'Collapse All Folders', category: 'Sidebar', keys: [], scope: 'window', run: () => tree.collapseAll() },
  { id: 'tree.up', label: 'Go to Parent Folder', category: 'Sidebar', keys: ['Alt+Up'], scope: 'tree', run: () => void goUp() },
  { id: 'tree.back', label: 'Go Back', category: 'Sidebar', keys: ['Alt+Left'], scope: 'tree', run: goBack },
  { id: 'tree.forward', label: 'Go Forward', category: 'Sidebar', keys: ['Alt+Right'], scope: 'tree', run: goForward },
  { id: 'tree.editPath', label: 'Edit Folder Path', category: 'Sidebar', keys: ['Mod+Shift+L'], scope: 'tree', run: () => pathBar.edit() },

  // Editor (`Mod+N` works from any pane; `Mod+T` inside editor also opens a new note)
  { id: 'editor.new', label: 'New Markdown Note', category: 'Editor', keys: ['Mod+N'], scope: 'window', run: openNewEditorNote },
  { id: 'editor.newInPane', label: 'New Markdown Note', category: 'Editor', keys: ['Mod+T'], scope: 'editor', hidden: true, run: openNewEditorNote },
  { id: 'editor.save', label: 'Save File', category: 'Editor', keys: ['Mod+S'], scope: 'window', run: () => void editor.save() },
  { id: 'editor.saveAs', label: 'Save File As…', category: 'Editor', keys: ['Mod+Shift+S'], scope: 'editor', run: () => void editor.saveAs() },
  { id: 'editor.close', label: 'Close Editor Tab', category: 'Editor', keys: ['Mod+W'], scope: 'editor', run: () => editor.close() },
  { id: 'editor.next', label: 'Next Editor Tab', category: 'Editor', keys: ['Ctrl+Tab', 'Mod+PageDown'], scope: 'editor', run: () => editor.next() },
  { id: 'editor.prev', label: 'Previous Editor Tab', category: 'Editor', keys: ['Ctrl+Shift+Tab', 'Mod+PageUp'], scope: 'editor', run: () => editor.prev() },
  { id: 'editor.reopen', label: 'Reopen Editor Panel', category: 'Editor', keys: ['Mod+Shift+T'], scope: 'window', run: reopenEditorPanel },
  { id: 'editor.hide', label: 'Hide Editor', category: 'Editor', keys: [], scope: 'window', run: hideEditorPanel },
  { id: 'editor.toggleMarkdown', label: 'Toggle Markdown Visual / Source', category: 'Editor', keys: ['Mod+E'], scope: 'editor', run: () => { if (!editor.handleAction('editor.toggleMarkdown')) editor.toggleMode() } },
  { id: 'editor.toggleSplit', label: 'Toggle Markdown Split Preview', category: 'Editor', keys: ['Mod+Backslash'], scope: 'editor', run: () => { editor.handleAction('editor.toggleSplit') } },
  { id: 'editor.send', label: 'Send Selection to Claude / Terminal', category: 'Editor', keys: ['Mod+L'], scope: 'editor', run: () => void sendSelectionToAgentOrTerminal() },
  { id: 'editor.gotoLine', label: 'Go to Line', category: 'Editor', keys: ['Mod+G'], scope: 'editor', run: () => openPalette(':') },
  {
    id: 'editor.reveal',
    label: 'Reveal Active File in Tree',
    category: 'Editor',
    keys: [],
    scope: 'window',
    run: () => {
      if (!editor.activePath) return
      focusFileTree()
      void tree.reveal(editor.activePath, true)
    }
  },
  { id: 'editor.revealOs', label: `Active File: ${revealInOsLabel()}`, category: 'Editor', keys: [], scope: 'window', run: () => { if (editor.activePath) api.fs.reveal(editor.activePath) } },
  {
    id: 'editor.copyPath',
    label: 'Copy Active File Path',
    category: 'Editor',
    keys: [],
    scope: 'window',
    run: () => {
      if (!editor.activePath) return
      const osPath = toOsPath(editor.activePath)
      api.clipboard.write(osPath)
      showToast(`Copied path: ${osPath}`, 'info', { durationMs: 2200 })
    }
  },

  // View & Diagnostics
  { id: 'zoom.in', label: 'Increase Font Size', category: 'View', keys: ['Mod+='], scope: 'window', run: () => zoom(1) },
  { id: 'zoom.out', label: 'Decrease Font Size', category: 'View', keys: ['Mod+-'], scope: 'window', run: () => zoom(-1) },
  { id: 'zoom.reset', label: 'Reset Font Size', category: 'View', keys: ['Mod+0'], scope: 'window', run: () => zoom(0) },
  { id: 'window.reload', label: 'Reload Window', category: 'Developer', keys: [], scope: 'window', run: () => location.reload() },
  { id: 'window.devtools', label: 'Toggle Developer Tools', category: 'Developer', keys: [], scope: 'window', run: () => api.devtools() }
]

keymap.define(actions)

// Mode command IDs already represented by first-class keymap actions (avoid duplicates in Palette).
const DUPLICATE_MODE_CMD_IDS = new Set([
  'editor.saveAs',
  'markdown.toggleView',
  'markdown.toggleSplit'
])

function buildPaletteCommands(): Command[] {
  const cmds: Command[] = keymap
    .all()
    .filter((a) => !a.hidden)
    .map((a) => ({
      id: a.id,
      label: a.label,
      category: a.category,
      key: keymap.keysOf(a.id)[0],
      icon: a.id.includes('Admin') ? 'shield' : undefined,
      run: a.run
    }))

  const seenIds = new Set(cmds.map((c) => c.id))

  // Merge active Editor Mode commands (Markdown TOC/Export, Diff Accept/Reject, etc.) without duplicates.
  for (const mc of editor.getCommands()) {
    if (seenIds.has(mc.id) || DUPLICATE_MODE_CMD_IDS.has(mc.id)) continue
    seenIds.add(mc.id)
    cmds.push({
      id: `mode:${mc.id}`,
      label: mc.label,
      category: mc.category ?? 'Editor',
      key: mc.shortcut,
      icon: 'sparkle',
      run: mc.run
    })
  }

  // Detected external IDEs.
  const activeFile = editor.activePath
  for (const ide of detectedIdes.filter((i) => i.available)) {
    cmds.push({
      id: `ide:${ide.id}`,
      label: activeFile ? `Open Current File in ${ide.name}` : `Open Workspace in ${ide.name}`,
      category: 'IDE',
      icon: 'externalLink',
      run: () => void openPathInIde(ide.id, activeFile ?? root, editor.activeSelection?.startLine)
    })
  }

  // New Window with Shell Profile…
  for (const profile of state.profiles.filter((p) => !p.hidden)) {
    cmds.push({
      id: `profile-window:${profile.id}`,
      label: `New Window with ${profile.name}`,
      category: 'Profile',
      icon: profileIconFor(profile),
      run: () => void api.win.newWindow({ profileId: profile.id, cwd: currentCwd() })
    })
  }

  // Direct Settings Studio page shortcuts.
  const settingsJumps: { id: string; label: string; page: string; icon: IconName }[] = [
    { id: 'settings.schemes', label: 'Open Color Schemes Studio', page: 'schemes', icon: 'palette' },
    { id: 'settings.packs', label: 'Manage Optional Packs', page: 'packs', icon: 'package' },
    { id: 'settings.integrations', label: 'Configure IDE & Agent Integrations', page: 'integrations', icon: 'plug' },
    { id: 'settings.keys', label: 'Customize Keyboard Shortcuts', page: 'keyboard', icon: 'keyboard' }
  ]
  for (const s of settingsJumps) {
    cmds.push({ id: s.id, label: s.label, category: 'Settings', icon: s.icon, run: () => void openSettings(s.page) })
  }

  return cmds
}

const palette = new Palette(
  $('#palette'),
  $<HTMLInputElement>('#palette-input'),
  $<HTMLUListElement>('#palette-list'),
  {
    files: async () => (filesCache ??= await api.fs.find(root)),
    commands: buildPaletteCommands,
    openFile: (rel) => void openFileInApp(join(root, rel), { pin: true }),
    gotoLine: (n) => {
      if (layoutMode === 'terminal') setLayout('workspace')
      if (layoutMode === 'companion') setCompanionPane('editor', true)
      editor.goto(n)
      editor.focus()
    },
    hasActiveEditor: () => !!editor.activePath || editor.getOpenTabs().length > 0,
    absolute: (input) => {
      let s = input.replace(/^["']|["']$/g, '')
      let line: number | undefined
      const pos = /:(\d+)(?::\d+)?$/.exec(s)
      if (pos) {
        line = Number(pos[1])
        s = s.slice(0, pos.index)
      }
      if (/^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]/.test(s)) return { path: normalize(s), line }
      if (isWindowsPath(s)) return { path: normalize(s), line }
      if (/^\/[A-Za-z](\/|$)/.test(s)) return { path: fromMsys(s), line }
      if (s.startsWith('~/')) return { path: join(api.sys.home, s.slice(2)), line }
      if (s.startsWith('/') && api.platform !== 'win32') return { path: normalize(s), line }
      return null
    },
    openPath: (path, line) => {
      void api.fs.stat(path).then(async (st) => {
        if (!st) {
          showToast('Path not found', 'warn', { detail: toOsPath(path) })
          return
        }
        if (!st.dir) {
          await openFileInApp(path, { pin: true, line })
          return
        }
        if (relative(root, path) != null) await tree.reveal(path).then(() => tree.toggle(path, true))
        else await navigate(path)
      })
    }
  }
)

// Capture-phase keyboard router:
// - Allows switching directly between Palette / History / Settings via global shortcuts.
// - Modals with [data-own-keys] own all other keys (including custom context menu & inline inputs).
// - Terminal-claimed chords (search bar, copy-with-selection, paste) stay in terminal.
// - Markdown formatting shortcuts (Mod+B/K/0) pass through to CodeMirror unless explicitly overridden in user keymap.
window.addEventListener(
  'keydown',
  (e) => {
    const active = document.activeElement as HTMLElement | null

    // Allow switching between Palette, History, and Settings while Palette or History is open.
    if (palette.isOpen) {
      const winAction = keymap.match(e, 'window')
      if (winAction) {
        if (winAction.id === 'palette.files') {
          e.preventDefault()
          e.stopPropagation()
          if (palette.currentMode === 'files') palette.close()
          else palette.show('')
          return
        }
        if (winAction.id === 'palette.commands') {
          e.preventDefault()
          e.stopPropagation()
          if (palette.currentMode === 'commands') palette.close()
          else palette.show('>')
          return
        }
        if (winAction.id === 'history' || winAction.id === 'settings') {
          e.preventDefault()
          e.stopPropagation()
          winAction.run()
          return
        }
      }
    } else if (historyPanel.isOpen) {
      const winAction = keymap.match(e, 'window')
      if (
        winAction &&
        (winAction.id === 'palette.files' || winAction.id === 'palette.commands' || winAction.id === 'settings')
      ) {
        e.preventDefault()
        e.stopPropagation()
        winAction.run()
        return
      }
    }

    if (active?.closest('[data-own-keys]')) return
    const scope = focusScope()
    if (scope === 'terminal' && terms.claimsKey(e)) return

    const action = keymap.match(e, scope)
    if (!action) return

    if (scope === 'editor' && active?.closest('.md-root .cm-content, .md-root .cm-editor')) {
      const chord = chordOf(e)
      if (chord === 'Mod+B' || chord === 'Mod+K' || chord === 'Mod+0') {
        const userOverridden = state.effective.keys[action.id]?.some((k) => normalizeChord(k) === chord)
        if (!userOverridden) return
      }
    }

    e.preventDefault()
    e.stopPropagation()
    action.run()
  },
  true
)

// ============================================================================
// Titlebar & Sidebar Event Listeners
// ============================================================================

$('#ws-button').addEventListener('click', () => void openFolder())
$('#profile-pill').addEventListener('click', () => void openProfileMenu($('#profile-pill'), false))
$('#branch').addEventListener('click', () => openSidebarChanges())
$('#search-button').addEventListener('click', () => openPalette(''))
$('#pin-button').addEventListener('click', () => setPinned(!alwaysOnTop, true))
$('#sidebar-toggle').addEventListener('click', () => toggleSidebar())
$('#settings-button').addEventListener('click', () => void toggleSettings())
$('#follow-button').addEventListener('click', toggleFollow)
$('#tree-up').addEventListener('click', () => void goUp())
$('#sidebar').addEventListener('mouseup', (e) => {
  if (e.button === 3) goBack()
  if (e.button === 4) goForward()
})

window.addEventListener('beforeunload', () => {
  terms.dispose()
})

// Windows Default Terminal handoff
api.term.onHandoff((id) => {
  if (layoutMode === 'reader' || layoutMode === 'companion') {
    setLayout('workspace', { autoOpenTerminal: false })
  }
  void terms.attach(id)
})

// ============================================================================
// Boot Sequence
// ============================================================================

async function boot(): Promise<void> {
  try {
    const initialSettings = await api.settings.get()
    applySettings(initialSettings)

    const initialWs = await api.workspace.initial()
    await setWorkspace(initialWs)

    // Determine initial layout: explicit launch layout > Windows handoff terminal > user default.
    // Do not auto-spawn a fresh shell inside setLayout before checking api.term.handoffs().
    const bootLayout: LayoutMode =
      api.sys.layout ?? (api.sys.handoff ? 'terminal' : state.effective.general.defaultLayout || 'workspace')
    setLayout(bootLayout, { autoOpenTerminal: false })

    // Launch specs: --open <file> and --diff <left> <right>
    if (api.sys.diffLeft && api.sys.diffRight) {
      const [leftRead, rightRead] = await Promise.all([
        api.fs.read(api.sys.diffLeft).catch(() => null),
        api.fs.read(api.sys.diffRight).catch(() => null)
      ])
      await openDiffInApp({
        tabName: `${basename(api.sys.diffLeft)} ↔ ${basename(api.sys.diffRight)}`,
        filePath: api.sys.diffRight,
        originalText: leftRead?.text ?? '',
        proposedText: rightRead?.text ?? '',
        source: 'cli',
        editable: true,
        waitId: api.sys.waitId
      })
    } else if (api.sys.openFile) {
      await openFileInApp(api.sys.openFile, {
        line: api.sys.line,
        col: api.sys.col,
        pin: true,
        waitId: api.sys.waitId
      })
    }

    // Attach handed-off consoles or launch initial terminal tab when layout displays terminal.
    const handed = await api.term.handoffs().catch(() => [] as number[])
    for (const id of handed) {
      await terms.attach(id)
    }

    if (!handed.length && !api.sys.handoff && (layoutMode === 'workspace' || layoutMode === 'terminal')) {
      if (terms.count === 0) await terms.open(root)
    } else if (!handed.length && api.sys.handoff) {
      window.setTimeout(() => {
        if (terms.count === 0) void terms.open(root)
      }, 15_000)
    }

    syncAdminStatus()

    // Background metadata hydration (non-blocking for fast first paint).
    void api.integrations
      .status()
      .then((st) => {
        integrationStatus = st
        if (st.detectedIdes?.length) detectedIdes = st.detectedIdes
        statusBar.setIntegrationStatus(st)
      })
      .catch(() => {})

    void refreshPacksAndFonts()

    void ensureDetectedIdes()
  } catch (err) {
    showToast('Startup warning', 'error', { detail: String(err) })
  } finally {
    api.win.ready()
  }
}

void boot()

// DevTools & E2E inspection handle
;(window as unknown as { __byndery: unknown }).__byndery = {
  terms,
  sidebar,
  tree,
  editor,
  palette,
  statusBar,
  history: historyPanel,
  keymap,
  navigate,
  setLayout,
  openSettings,
  openAdminTerminal,
  copyActivePath,
  get profileId() {
    return windowProfileId
  },
  get layout() {
    return layoutMode
  },
  get sync() {
    return follow
  }
}
