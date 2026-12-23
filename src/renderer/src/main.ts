import './canvas-font-shim'
import '@fontsource-variable/source-serif-4/opsz.css'
import '@fontsource-variable/source-serif-4/opsz-italic.css'
import './terminal/terminal.css'
import './editor/editor.css'

import type { DetectedIde, GitState, IntegrationStatus, SelectionSnapshot } from '../../shared/api'
import type { PackStatus } from '../../shared/packs'
import { basename, dirname, fromMsys, isWindowsPath, join, normalize, relative, relativeFrom } from '../../shared/paths'
import { DEFAULT_SETTINGS, type LayoutMode, type Profile, type SettingsState } from '../../shared/settings'
import { api, h, isMac, setCustomConfirmRenderer, setCustomMenuRenderer } from './bridge'
import { anchorFromElement, popupMenu, showContextMenu, type RichMenuItem } from './context-menu'
import { EditorArea, type OpenDiffRequest, type OpenOptions } from './editor/host'
import { refreshExtensionGrammars } from './editor/languages'
import { HistoryPanel } from './history-panel'
import { profileIconFor, svgIcon, type IconName } from './icons'
import { chordOf, focusScope, formatKey, Keymap, normalizeChord, type Action, type Scope } from './keymap'
import { showConfirmDialog } from './modal-dialog'
import { Palette, type Command } from './palette'
import { revealInOsLabel, toOsPath } from './pathbar'
import type { SettingsSheet } from './settings/index'
import { Sidebar } from './sidebar'
import { StatusBar } from './statusbar'
import { TerminalArea } from './terminal/index'
import { applyAppAppearance, cssVar, isDark, onThemeChange, resolveEffectiveMaterial } from './theme'
import { showToast } from './toast'

// ============================================================================
// Custom Menu, Instant Custom Confirm Modal & Global Context Menu Guard
// ============================================================================

type ActiveLayoutMode = 'workspace' | 'terminal' | 'reader'

setCustomMenuRenderer(showContextMenu)
setCustomConfirmRenderer(showConfirmDialog)

if (isMac) document.body.classList.add('mac')

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'range',
  'color',
  'button',
  'submit',
  'reset',
  'file',
  'image',
  'hidden'
])

function isTextInputEl(el: EventTarget | null): el is HTMLInputElement | HTMLTextAreaElement {
  if (el instanceof HTMLTextAreaElement) return true
  if (el instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has((el.type || 'text').toLowerCase())
  }
  return false
}

function findEditableTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  if (isTextInputEl(target)) return target
  const input = target.closest('input, textarea')
  if (input && isTextInputEl(input)) return input
  const editable = target.closest<HTMLElement>('[contenteditable="true"], [contenteditable=""]')
  if (editable && editable.isContentEditable) return editable
  return null
}

/**
 * Suppresses Edge WebView2's raw browser context menu (Back / Refresh / Save as / Print)
 * across BOTH the main workspace window and the standalone Settings window, replacing it
 * with our themed Edit menu for text inputs/editable surfaces and Copy menu for selections.
 */
function installGlobalContextMenuGuard(): void {
  window.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented) return
    e.preventDefault()

    const anchor = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : undefined
    const editable = findEditableTarget(e.target)

    if (editable) {
      if (isTextInputEl(editable)) {
        const disabled = editable.disabled
        const canEdit = !disabled && !editable.readOnly
        const start = editable.selectionStart ?? 0
        const end = editable.selectionEnd ?? 0
        const hasSelection = end > start
        const selectedText = hasSelection ? editable.value.slice(start, end) : ''
        const hasValue = editable.value.length > 0

        const items: RichMenuItem[] = [
          { id: 'cut', label: 'Cut', icon: 'scissors', accel: 'Mod+X', enabled: canEdit && hasSelection },
          { id: 'copy', label: 'Copy', icon: 'copy', accel: 'Mod+C', enabled: hasSelection },
          { id: 'paste', label: 'Paste', icon: 'clipboard', accel: 'Mod+V', enabled: canEdit },
          { separator: true },
          { id: 'select-all', label: 'Select All', accel: 'Mod+A', enabled: hasValue }
        ]

        void showContextMenu(items, anchor).then(async (picked) => {
          if (!picked) return
          if (picked === 'copy' && selectedText) {
            api.clipboard.write(selectedText)
          } else if (picked === 'cut' && canEdit && hasSelection) {
            api.clipboard.write(selectedText)
            editable.focus()
            editable.setRangeText('', start, end, 'end')
            editable.dispatchEvent(new Event('input', { bubbles: true }))
          } else if (picked === 'paste' && canEdit) {
            const clip = await api.clipboard.read().catch(() => '')
            if (!clip) return
            editable.focus()
            const s = editable.selectionStart ?? start
            const en = editable.selectionEnd ?? end
            editable.setRangeText(clip, s, en, 'end')
            editable.dispatchEvent(new Event('input', { bubbles: true }))
          } else if (picked === 'select-all') {
            editable.focus()
            editable.select()
          }
        })
        return
      }

      // contenteditable surface (e.g., CodeMirror / Markdown when mode didn't open a custom menu)
      const sel = window.getSelection()
      const selectedText = sel?.toString() ?? ''
      const hasSelection = selectedText.length > 0
      const canEdit = editable.isContentEditable

      const items: RichMenuItem[] = [
        { id: 'cut', label: 'Cut', icon: 'scissors', accel: 'Mod+X', enabled: canEdit && hasSelection },
        { id: 'copy', label: 'Copy', icon: 'copy', accel: 'Mod+C', enabled: hasSelection },
        { id: 'paste', label: 'Paste', icon: 'clipboard', accel: 'Mod+V', enabled: canEdit },
        { separator: true },
        { id: 'select-all', label: 'Select All', accel: 'Mod+A', enabled: true }
      ]

      void showContextMenu(items, anchor).then(async (picked) => {
        if (!picked) return
        if (picked === 'copy' && selectedText) {
          api.clipboard.write(selectedText)
        } else if (picked === 'cut' && canEdit && hasSelection) {
          api.clipboard.write(selectedText)
          editable.focus()
          document.execCommand('delete')
        } else if (picked === 'paste' && canEdit) {
          const clip = await api.clipboard.read().catch(() => '')
          if (!clip) return
          editable.focus()
          document.execCommand('insertText', false, clip)
        } else if (picked === 'select-all') {
          editable.focus()
          document.execCommand('selectAll')
        }
      })
      return
    }

    const selectionText = window.getSelection()?.toString() ?? ''
    if (selectionText.trim().length > 0) {
      void showContextMenu(
        [{ id: 'copy', label: 'Copy', icon: 'copy', accel: 'Mod+C' }],
        anchor
      ).then((picked) => {
        if (picked === 'copy') api.clipboard.write(selectionText)
      })
    }
  })
}

installGlobalContextMenuGuard()

// ============================================================================
// Shared Action Metadata (populates Keymap in BOTH Workspace & Settings windows)
// ============================================================================

interface ActionDescriptor {
  id: string
  label: string
  category?: string
  keys: string[]
  scope: Scope
  hidden?: boolean
}

const APP_ACTION_DESCRIPTORS: ActionDescriptor[] = [
  // General & Navigation
  { id: 'palette.files', label: 'Go to File', category: 'Navigation', keys: ['Mod+P'], scope: 'window' },
  { id: 'palette.commands', label: 'Show All Commands', category: 'Navigation', keys: ['Mod+Shift+P', 'F1'], scope: 'window', hidden: true },
  { id: 'copy.path', label: 'Copy Active Path', category: 'Navigation', keys: ['Mod+Shift+C'], scope: 'window' },
  { id: 'settings', label: 'Open Settings', category: 'App', keys: ['Mod+,'], scope: 'window' },
  { id: 'history', label: 'Search Command History', category: 'Terminal', keys: ['Mod+K'], scope: 'window' },
  { id: 'folder.open', label: 'Open Folder…', category: 'Workspace', keys: ['Mod+O'], scope: 'window' },
  { id: 'win.newWindow', label: 'New Window', category: 'Window', keys: ['Mod+Shift+N'], scope: 'window' },
  { id: 'win.pin', label: 'Toggle Always on Top', category: 'Window', keys: ['Alt+Shift+P'], scope: 'window' },
  { id: 'win.openInIde', label: 'Open in Default IDE', category: 'Integrations', keys: ['Mod+Shift+O'], scope: 'window' },

  // 3-Mode Layouts
  { id: 'layout.workspace', label: 'Switch to Workspace Layout', category: 'Layout', keys: ['Mod+Shift+1'], scope: 'window' },
  { id: 'layout.terminal', label: 'Switch to Terminal Layout', category: 'Layout', keys: ['Mod+Shift+2'], scope: 'window' },
  { id: 'layout.reader', label: 'Switch to Reader Layout', category: 'Layout', keys: ['Mod+Shift+3'], scope: 'window' },

  // Terminal
  { id: 'term.new', label: 'New Terminal Tab', category: 'Terminal', keys: ['Mod+T', 'Mod+Shift+`'], scope: 'window' },
  { id: 'term.newAdmin', label: 'New Admin Terminal Tab', category: 'Terminal', keys: ['Alt+Shift+T'], scope: 'window' },
  { id: 'term.splitAdminRight', label: 'Split Admin Terminal Right', category: 'Terminal', keys: [], scope: 'window' },
  { id: 'term.splitAdminDown', label: 'Split Admin Terminal Down', category: 'Terminal', keys: [], scope: 'window' },
  { id: 'term.close', label: 'Close Terminal Pane or Tab', category: 'Terminal', keys: ['Mod+W'], scope: 'terminal' },
  { id: 'term.splitH', label: 'Split Terminal Right', category: 'Terminal', keys: ['Alt+Shift+Equal'], scope: 'terminal' },
  { id: 'term.splitV', label: 'Split Terminal Down', category: 'Terminal', keys: ['Alt+Shift+Minus'], scope: 'terminal' },
  { id: 'term.search', label: 'Find in Terminal', category: 'Terminal', keys: ['Mod+F'], scope: 'terminal' },
  { id: 'term.zoom', label: 'Zoom Terminal Pane', category: 'Terminal', keys: ['Mod+Shift+Z'], scope: 'terminal' },
  { id: 'term.focusLeft', label: 'Focus Split Pane Left', category: 'Terminal', keys: ['Alt+ArrowLeft'], scope: 'terminal' },
  { id: 'term.focusRight', label: 'Focus Split Pane Right', category: 'Terminal', keys: ['Alt+ArrowRight'], scope: 'terminal' },
  { id: 'term.focusUp', label: 'Focus Split Pane Up', category: 'Terminal', keys: ['Alt+ArrowUp'], scope: 'terminal' },
  { id: 'term.focusDown', label: 'Focus Split Pane Down', category: 'Terminal', keys: ['Alt+ArrowDown'], scope: 'terminal' },
  { id: 'term.prevCommand', label: 'Previous Command Prompt', category: 'Terminal', keys: ['Mod+Up'], scope: 'terminal' },
  { id: 'term.nextCommand', label: 'Next Command Prompt', category: 'Terminal', keys: ['Mod+Down'], scope: 'terminal' },
  { id: 'term.selectCommand', label: 'Select Last Command Output', category: 'Terminal', keys: [], scope: 'terminal' },
  { id: 'term.clear', label: 'Clear Terminal', category: 'Terminal', keys: [], scope: 'terminal' },
  { id: 'term.next', label: 'Next Terminal Tab', category: 'Terminal', keys: ['Ctrl+Tab', 'Mod+PageDown'], scope: 'terminal' },
  { id: 'term.prev', label: 'Previous Terminal Tab', category: 'Terminal', keys: ['Ctrl+Shift+Tab', 'Mod+PageUp'], scope: 'terminal' },
  ...Array.from({ length: 9 }, (_, idx): ActionDescriptor => ({
    id: `term.tab${idx + 1}`,
    label: `Switch to Terminal Tab ${idx + 1}`,
    category: 'Terminal',
    keys: [`Mod+${idx + 1}`],
    scope: 'terminal',
    hidden: true
  })),
  { id: 'focus.toggle', label: 'Switch Focus Between Terminal and Editor', category: 'Navigation', keys: ['Mod+`'], scope: 'window' },

  // Sidebar & Tree
  { id: 'tree.focus', label: 'Focus File Tree', category: 'Sidebar', keys: ['Mod+Shift+E'], scope: 'window' },
  { id: 'sidebar.changes', label: 'Show Source Control', category: 'Sidebar', keys: ['Mod+Shift+G'], scope: 'window' },
  { id: 'tree.toggle', label: 'Toggle Sidebar', category: 'Sidebar', keys: ['Mod+B'], scope: 'window' },
  { id: 'tree.follow', label: 'Follow Terminal Folder in File Tree', category: 'Sidebar', keys: [], scope: 'window' },
  { id: 'tree.collapse', label: 'Collapse All Folders', category: 'Sidebar', keys: [], scope: 'window' },
  { id: 'tree.up', label: 'Go to Parent Folder', category: 'Sidebar', keys: ['Alt+Up'], scope: 'tree' },
  { id: 'tree.cdRoot', label: 'Go to Displayed Folder in Terminal', category: 'Sidebar', keys: ['Alt+Shift+G'], scope: 'window' },
  { id: 'tree.back', label: 'Go Back', category: 'Sidebar', keys: ['Alt+Left'], scope: 'tree' },
  { id: 'tree.forward', label: 'Go Forward', category: 'Sidebar', keys: ['Alt+Right'], scope: 'tree' },
  { id: 'tree.editPath', label: 'Edit Folder Path', category: 'Sidebar', keys: ['Mod+Shift+L'], scope: 'tree' },

  // Editor
  { id: 'editor.new', label: 'New Markdown Note', category: 'Editor', keys: ['Mod+N'], scope: 'window' },
  { id: 'editor.newWorkbook', label: 'New Workbook (.xlsx)', category: 'Editor', keys: [], scope: 'window' },
  { id: 'editor.newDocument', label: 'New Document (.docx)', category: 'Editor', keys: [], scope: 'window' },
  { id: 'editor.newPresentation', label: 'New Presentation (.pptx)', category: 'Editor', keys: [], scope: 'window' },
  { id: 'editor.newInPane', label: 'New Note in Editor', category: 'Editor', keys: ['Mod+T'], scope: 'editor', hidden: true },
  { id: 'editor.save', label: 'Save File', category: 'Editor', keys: ['Mod+S'], scope: 'window' },
  { id: 'editor.saveAs', label: 'Save File As…', category: 'Editor', keys: ['Mod+Shift+S'], scope: 'editor' },
  { id: 'editor.close', label: 'Close Editor Tab', category: 'Editor', keys: ['Mod+W'], scope: 'editor' },
  { id: 'editor.next', label: 'Next Editor Tab', category: 'Editor', keys: ['Ctrl+Tab', 'Mod+PageDown'], scope: 'editor' },
  { id: 'editor.prev', label: 'Previous Editor Tab', category: 'Editor', keys: ['Ctrl+Shift+Tab', 'Mod+PageUp'], scope: 'editor' },
  { id: 'editor.reopen', label: 'Reopen Editor Panel', category: 'Editor', keys: ['Mod+Shift+T'], scope: 'window' },
  { id: 'editor.hide', label: 'Hide Editor', category: 'Editor', keys: [], scope: 'window' },
  { id: 'editor.toggleMarkdown', label: 'Toggle Markdown Visual / Source', category: 'Editor', keys: ['Mod+E'], scope: 'editor' },
  { id: 'editor.toggleSplit', label: 'Toggle Markdown Split Preview', category: 'Editor', keys: ['Mod+Backslash'], scope: 'editor' },
  { id: 'editor.format', label: 'Format Document', category: 'Editor', keys: ['Alt+Shift+F'], scope: 'editor' },
  { id: 'editor.nextProblem', label: 'Go to Next Problem', category: 'Editor', keys: ['F8'], scope: 'editor' },
  { id: 'editor.toggleOutline', label: 'Toggle Document Outline', category: 'Editor', keys: ['Alt+Shift+O'], scope: 'editor' },
  { id: 'editor.gotoDefinition', label: 'Go to Definition', category: 'Editor', keys: ['F12'], scope: 'editor' },
  { id: 'editor.send', label: 'Send Selection to Claude / Terminal', category: 'Editor', keys: ['Mod+L'], scope: 'editor' },
  { id: 'editor.find', label: 'Find in File', category: 'Editor', keys: ['Mod+F'], scope: 'editor', hidden: true },
  { id: 'editor.gotoLine', label: 'Go to Line', category: 'Editor', keys: ['Mod+G'], scope: 'editor' },
  { id: 'editor.reveal', label: 'Reveal Active File in Tree', category: 'Editor', keys: [], scope: 'window' },
  { id: 'editor.revealOs', label: `Active File: ${revealInOsLabel()}`, category: 'Editor', keys: [], scope: 'window' },
  { id: 'editor.copyPath', label: 'Copy Active File Path', category: 'Editor', keys: [], scope: 'window' },

  // View & Developer
  { id: 'zoom.in', label: 'Increase Font Size', category: 'View', keys: ['Mod+='], scope: 'window' },
  { id: 'zoom.out', label: 'Decrease Font Size', category: 'View', keys: ['Mod+-'], scope: 'window' },
  { id: 'zoom.reset', label: 'Reset Font Size', category: 'View', keys: ['Mod+0'], scope: 'window' },
  { id: 'window.opacityUp', label: 'Increase Surface Opacity', category: 'View', keys: [], scope: 'window' },
  { id: 'window.opacityDown', label: 'Decrease Surface Opacity', category: 'View', keys: [], scope: 'window' },
  { id: 'window.reload', label: 'Reload Window', category: 'Developer', keys: [], scope: 'window' },
  { id: 'window.devtools', label: 'Toggle Developer Tools', category: 'Developer', keys: [], scope: 'window' }
]

function isSettingsWindowView(): boolean {
  if (api.sys.view === 'settings') return true
  try {
    return new URLSearchParams(window.location.search).get('view') === 'settings'
  } catch {
    return false
  }
}

// ============================================================================
// Standalone Native Settings Window Entry (Zero Workspace/Terminal Overhead)
// ============================================================================

async function bootSettingsWindow(): Promise<void> {
  document.body.classList.add('settings-window')
  document.title = 'Byndery Settings'

  // Clear workspace chrome markup so Settings owns the entire native window cleanly.
  for (const sel of ['#titlebar', '#layout', '#statusbar', '#palette-backdrop', '#palette']) {
    document.querySelector(sel)?.remove()
  }

  let currentState: SettingsState = {
    effective: DEFAULT_SETTINGS,
    user: {},
    profiles: [],
    file: ''
  }

  const keymap = new Keymap()
  keymap.define(APP_ACTION_DESCRIPTORS.map((d) => ({ ...d, run: () => {} })))

  let sheet: SettingsSheet | null = null
  let applyingSettingsTheme = false

  const applySettingsTheme = (next: SettingsState): void => {
    currentState = next
    // Native Settings OS window stays solid & opaque while live preview reflects translucency.
    applyingSettingsTheme = true
    try {
      applyAppAppearance(next.effective, { forceSolid: true })
    } finally {
      applyingSettingsTheme = false
    }
    api.win.setTheme(next.effective.general.theme)
    keymap.setOverrides(next.effective.keys)
    void api.win.setEffects('solid', isDark())
    sheet?.refresh()
  }

  onThemeChange(() => {
    if (applyingSettingsTheme) return
    void api.win.setEffects('solid', isDark())
    sheet?.refresh()
  })

  api.settings.onChange(applySettingsTheme)

  try {
    const [initialSettings, { SettingsSheet: Sheet }] = await Promise.all([
      api.settings.get(),
      import('./settings/index')
    ])

    applySettingsTheme(initialSettings)

    const initialPage =
      api.sys.settingsPage?.trim() ||
      new URLSearchParams(window.location.search).get('page')?.trim() ||
      undefined

    const instance = new Sheet(
      () => currentState,
      () =>
        api.sys.profileId?.trim() ||
        currentState.effective.general.defaultProfile?.trim() ||
        currentState.profiles.find((p) => !p.hidden)?.id ||
        currentState.profiles[0]?.id ||
        '',
      keymap,
      (filePath) => {
        void api.win.openFileInMain(filePath)
      },
      (profileId) => void api.win.newWindow({ profileId }),
      (profileId, elevated) => void api.win.openTabInMain(profileId, { elevated })
    )

    sheet = instance
    instance.mountStandalone(initialPage)

    api.win.onSettingsNavigate((page) => {
      const target = page?.trim()
      if (target) instance.open(target)
      else instance.refresh()
    })
  } catch (err) {
    showToast('Could not load Settings', 'error', { detail: String(err) })
  } finally {
    api.win.ready()
  }
}

// ============================================================================
// Main Workspace Window Entry
// ============================================================================

function formatBytesShort(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function normalizeLayoutMode(mode?: string | null): ActiveLayoutMode {
  if (mode === 'terminal' || mode === 'reader') return mode
  return 'workspace'
}

interface LayoutPrefs {
  sidebarByMode: Partial<Record<ActiveLayoutMode, number>>
  editorByMode: Partial<Record<ActiveLayoutMode, number>>
  sidebarHiddenByMode: Partial<Record<ActiveLayoutMode, boolean>>
  zoom: number
}

const LAYOUT_PREFS_KEY = 'byndery.layout.v2'

function loadPrefs(): LayoutPrefs {
  const base: LayoutPrefs = {
    sidebarByMode: {},
    editorByMode: {},
    sidebarHiddenByMode: {},
    zoom: 0
  }
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_PREFS_KEY) ?? 'null') as Partial<LayoutPrefs> | null
    if (!raw || typeof raw !== 'object') return base
    return {
      sidebarByMode: raw.sidebarByMode ?? {},
      editorByMode: raw.editorByMode ?? {},
      sidebarHiddenByMode: raw.sidebarHiddenByMode ?? {},
      zoom: typeof raw.zoom === 'number' ? raw.zoom : 0
    }
  } catch {
    return base
  }
}

function captionSvg(kind: 'maximize' | 'restore'): SVGSVGElement {
  const t = document.createElement('template')
  const inner =
    kind === 'restore'
      ? '<path d="M3.75 3.75V1.75h6.5v6.5h-2" /><rect x="1.75" y="3.75" width="6.5" height="6.5" rx="0.5" />'
      : '<rect x="1.75" y="1.75" width="8.5" height="8.5" rx="0.5" />'
  t.innerHTML = `<svg viewBox="0 0 12 12" aria-hidden="true">${inner}</svg>`
  return t.content.firstElementChild as SVGSVGElement
}

function bootWorkspaceWindow(): void {
  const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector(sel) as T

  const prefs = loadPrefs()
  const savePrefs = (): void => {
    try {
      localStorage.setItem(LAYOUT_PREFS_KEY, JSON.stringify(prefs))
    } catch {
      // Storage unavailable; layout simply does not persist.
    }
  }

  let state: SettingsState = {
    effective: DEFAULT_SETTINGS,
    user: {},
    profiles: [],
    file: ''
  }
  let settingsLoaded = false
  let windowProfileId = api.sys.profileId?.trim() ?? ''
  let activeProfileIdOverride = ''
  let windowProfileLocked = false

  let root = ''
  let layoutMode: ActiveLayoutMode = 'workspace'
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

  function effectiveActiveProfileId(): string {
    const fromTerm = terms.activeProfileId().trim()
    if (fromTerm) return fromTerm
    if (activeProfileIdOverride) return activeProfileIdOverride
    return windowProfileId
  }

  function currentProfile(): Profile | null {
    const id = effectiveActiveProfileId()
    return (
      state.profiles.find((p) => p.id === id) ??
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
    if (ws && prof) document.title = `${ws} — ${prof} · Byndery`
    else if (prof) document.title = `${prof} · Byndery`
    else if (ws) document.title = `${ws} · Byndery`
    else document.title = 'Byndery'
  }

  // ---- Core Components ----

  const keymap = new Keymap()

  const statusBar = new StatusBar($('#statusbar'), {
    onOpenAdminMenu: (anchorEl) => void openAdminMenu(anchorEl, true),
    onOpenChanges: () => openSidebarChanges(),
    onGitMutated: () => void refreshGit(),
    onOpenBridgeMenu: (anchorEl) => void openBridgeMenu(anchorEl),
    onOpenPacksMenu: (anchorEl) => void openPacksMenu(anchorEl),
    onOpenSettings: (page) => void openSettings(page)
  })

  const sidebar = new Sidebar($('#sidebar'), {
    getDefaultIde: () => state.effective.integrations.defaultIde,
    getCustomIdeCommand: () => state.effective.integrations.customIdeCommand,
    getConfirmDelete: () => state.effective.files.confirmDelete,
    getConfirmDiscard: () => state.effective.git.confirmDiscard,
    getDetectedIdes: async () => {
      if (!detectedIdes.length) detectedIdes = await api.editors.detect().catch(() => [])
      return detectedIdes
    },
    onGitMutated: () => void refreshGit(),
    onOpenFile: (p, pin) => void openFileInApp(p, { pin }),
    isTerminalAt: (dir) => terms.isActiveIntegratedAt(dir)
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
    () => state.effective,
    () => void refreshGit()
  )

  const historyPanel = new HistoryPanel({
    getScopeChord: () => keymap.keysOf('history')[0] || 'Mod+K'
  })

  // Fallback in-window Settings sheet (used ONLY in browser preview mode where native openSettings isn't available).
  let settingsSheet: SettingsSheet | null = null
  let settingsLoadPromise: Promise<SettingsSheet> | null = null

  async function ensureSettingsSheet(): Promise<SettingsSheet> {
    if (settingsSheet) return settingsSheet
    if (!settingsLoadPromise) {
      settingsLoadPromise = (async () => {
        const { SettingsSheet: Sheet } = await import('./settings/index')
        const sheet = new Sheet(
          () => state,
          () => effectiveActiveProfileId(),
          keymap,
          (p) => void openFileInApp(p, { pin: true }),
          (profileId) => void api.win.newWindow({ profileId, cwd: currentCwd() }),
          (profileId, elevated) => {
            sheet.close()
            void openTerminalTab(currentCwd(), { profileId, elevated })
          }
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
    if (typeof api.win.openSettings === 'function') {
      try {
        await api.win.openSettings(page, effectiveActiveProfileId() || undefined)
        return
      } catch (err) {
        showToast('Could not open Settings', 'error', { detail: String(err) })
        return
      }
    }
    try {
      const sheet = await ensureSettingsSheet()
      sheet.open(page)
    } catch (err) {
      showToast('Could not open Settings', 'error', { detail: String(err) })
    }
  }

  async function toggleSettings(): Promise<void> {
    if (typeof api.win.openSettings === 'function') {
      await openSettings()
      return
    }
    if (settingsSheet?.isOpen) {
      settingsSheet.close()
      return
    }
    await openSettings()
  }

  // ---- Terminal & Admin Helpers ----

  function syncAdminStatus(): void {
    const activeP = currentProfile()
    statusBar.setElevated(terms.isActiveElevated(), !!api.sys.isElevated, activeP?.shellKind === 'wsl')
  }

  function sendTerminalCommand(cmd: string): void {
    terms.sendCommand(cmd)
    terms.focus()
  }

  function openTerminalTab(cwd?: string, opts?: { profileId?: string; elevated?: boolean }): Promise<void> {
    if (layoutMode === 'reader') setLayout('workspace', { autoOpenTerminal: false })
    return terms.open(cwd ?? currentCwd(), opts).finally(() => {
      syncAdminStatus()
      syncWindowTitle()
    })
  }

  function openAdminTerminal(dir?: string, profileId?: string): void {
    if (layoutMode === 'reader') {
      setLayout('workspace', { autoOpenTerminal: false })
    }
    void terms.openAdmin(dir ?? currentCwd(), profileId).finally(() => {
      syncAdminStatus()
      syncWindowTitle()
    })
  }

  function splitAdminTerminal(direction: 'horizontal' | 'vertical'): void {
    if (layoutMode === 'reader') {
      setLayout('workspace', { autoOpenTerminal: false })
    }
    void terms.splitAdmin(direction).finally(() => syncAdminStatus())
  }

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

  // ---- Titlebar Chrome & Window Controls ----

  let suppressThemeEffects = false

  function isWindowTranslucent(): boolean {
    const mat = resolveEffectiveMaterial(state.effective.window.material, api.sys.windowsBuild)
    return mat !== 'solid' || state.effective.window.opacity < 0.99
  }

  function syncChrome(): void {
    if (isWindowTranslucent()) {
      api.win.setTitleBarColors('transparent', cssVar('--text-2'))
    } else {
      api.win.setTitleBarColors(cssVar('--bg-chrome'), cssVar('--text-2'))
    }
  }

  onThemeChange(() => {
    if (suppressThemeEffects) return
    syncChrome()
    const mat = resolveEffectiveMaterial(state.effective.window.material, api.sys.windowsBuild)
    void api.win.setEffects(mat, isDark())
  })
  syncChrome()

  const LAYOUT_BUTTON_META: Record<ActiveLayoutMode, { label: string; icon: IconName; actionId: string }> = {
    workspace: { label: 'Workspace', icon: 'layoutWorkspace', actionId: 'layout.workspace' },
    terminal: { label: 'Terminal', icon: 'layoutTerminal', actionId: 'layout.terminal' },
    reader: { label: 'Reader', icon: 'layoutReader', actionId: 'layout.reader' }
  }

  const layoutBtns = new Map<ActiveLayoutMode, HTMLButtonElement>()
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#layout-switcher [data-layout]')) {
    const raw = btn.dataset.layout
    if (raw !== 'workspace' && raw !== 'terminal' && raw !== 'reader') continue
    const meta = LAYOUT_BUTTON_META[raw]
    btn.replaceChildren(svgIcon(meta.icon, 'ic'), h('span', 'tb-seg-label', meta.label))
    btn.addEventListener('click', () => setLayout(raw))
    layoutBtns.set(raw, btn)
  }

  $('#pin-button').append(svgIcon('pin', 'ic'))
  $('#sidebar-toggle').append(svgIcon('sidebar', 'ic'))
  $('#settings-button').append(svgIcon('settings', 'ic'))
  $('#tree-cd').append(svgIcon('terminal', 'ic'))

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
    api.win.forceClose()
  }

  api.win.onCloseRequested(() => {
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

  async function openAdminMenu(anchorEl?: HTMLElement, preferAbove = true): Promise<void> {
    const anchor = anchorEl ? anchorFromElement(anchorEl, { preferAbove, align: 'left' }) : undefined
    const activeP = currentProfile()
    const activeName = activeP?.name ?? 'Terminal'
    const activeRole = api.platform !== 'win32' || activeP?.shellKind === 'wsl' ? 'Root' : 'Admin'
    const showStandard = terms.isActiveElevated() || Boolean(api.sys.isElevated)
    const visibleProfiles = state.profiles.filter((p) => !p.hidden)
    const items: RichMenuItem[] = [
      { header: true, label: 'Shell Privileges' },
      ...(showStandard
        ? [
            {
              id: 'new-std',
              label: `New Standard ${activeName} Tab`,
              icon: profileIconFor(activeP),
              accel: keymap.keysOf('term.new')[0]
            } satisfies RichMenuItem
          ]
        : []),
      {
        id: 'new',
        label: `New ${activeRole} ${activeName} Tab`,
        icon: 'shield',
        accel: keymap.keysOf('term.newAdmin')[0]
      },
      { id: 'split-h', label: `Split ${activeRole} ${activeName} Right`, icon: 'splitH' },
      { id: 'split-v', label: `Split ${activeRole} ${activeName} Down`, icon: 'splitV' }
    ]
    if (visibleProfiles.length > 0) {
      items.push(
        { separator: true },
        { header: true, label: api.platform === 'win32' ? 'Run Any Shell Elevated' : 'Run Any Shell as Root' }
      )
      for (const p of visibleProfiles) {
        const pRole = api.platform !== 'win32' || p.shellKind === 'wsl' ? 'Root' : 'Admin'
        items.push({
          id: `elev:${p.id}`,
          label: p.name,
          icon: profileIconFor(p),
          hint: pRole
        })
      }
    }
    const picked = await popupMenu(items, anchor)
    if (!picked) return
    if (picked === 'new-std') void openTerminalTab(currentCwd(), { profileId: activeP?.id, elevated: false })
    else if (picked === 'new') openAdminTerminal(currentCwd(), activeP?.id)
    else if (picked === 'split-h') splitAdminTerminal('horizontal')
    else if (picked === 'split-v') splitAdminTerminal('vertical')
    else if (picked.startsWith('elev:')) openAdminTerminal(currentCwd(), picked.slice(5))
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
    const installed = lastPacks.filter((p) => p.installed)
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
    items.push({ id: 'manage', label: 'Manage Extensions…', icon: 'package' })

    const picked = await popupMenu(items, anchor)
    if (!picked) return
    if (picked.startsWith('pack:')) void openSettings(picked)
    else void openSettings('packs')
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
    syncTreeCdButton()
  }

  function syncTreeCdButton(): void {
    const cdBtn = $<HTMLButtonElement>('#tree-cd')
    const atRoot = !!root && terms.isActiveIntegratedAt(root)
    cdBtn.disabled = !root || atRoot
    if (!root) {
      cdBtn.title = 'Go to folder in terminal'
    } else if (atRoot) {
      cdBtn.title = 'Terminal is already in this folder'
    } else {
      const cdKey = keymap.keysOf('tree.cdRoot')[0]
      cdBtn.title = cdKey ? `Go to folder in terminal (${formatKey(cdKey)})` : 'Go to folder in terminal'
    }
  }

  function cdToDisplayedFolder(): void {
    if (!root) return
    ensureTerminalVisible()
    void terms.cd(root)
  }

  // ---- 3-Mode Layout Engine (Workspace / Terminal / Reader) ----

  function syncEditorStatusVisibility(): void {
    const show = layoutMode === 'reader' || (layoutMode === 'workspace' && editor.visible)
    statusBar.setEditorVisible(show)
  }

  function clampStoredEditorWidth(desired: number): number {
    const layoutEl = $('#layout')
    const totalW = layoutEl.getBoundingClientRect().width
    if (totalW <= 0) return desired
    const sbHidden = layoutMode === 'terminal' || prefs.sidebarHiddenByMode[layoutMode] === true
    const sbW = sbHidden ? 0 : (prefs.sidebarByMode[layoutMode] ?? 286)
    const minTermW = 220
    const maxEditor = Math.max(260, totalW - sbW - minTermW - 4)
    return Math.max(260, Math.min(desired, maxEditor))
  }

  function applyLayoutStyles(): void {
    const body = document.body
    body.dataset.layout = layoutMode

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

    syncEditorStatusVisibility()
  }

  let hadTerminal = false

  function setLayout(mode: LayoutMode | string, opts: { autoOpenTerminal?: boolean } = {}): void {
    const next = normalizeLayoutMode(mode)
    layoutMode = next
    applyLayoutStyles()

    if (next === 'workspace' || next === 'terminal') {
      if (opts.autoOpenTerminal !== false && !(api.sys.handoff && !hadTerminal) && terms.count === 0 && root) {
        void terms.open(root)
      }
      requestAnimationFrame(() => {
        terms.fit()
        if (next === 'terminal') terms.focus()
      })
    } else if (next === 'reader') {
      editor.focus()
    }
  }

  function toggleSidebar(): void {
    if (layoutMode === 'terminal') {
      setLayout('workspace')
      prefs.sidebarHiddenByMode.workspace = false
      applyLayoutStyles()
      savePrefs()
      return
    }
    prefs.sidebarHiddenByMode[layoutMode] = !(prefs.sidebarHiddenByMode[layoutMode] === true)
    applyLayoutStyles()
    savePrefs()
    requestAnimationFrame(() => terms.fit())
  }

  function openSidebarChanges(): void {
    if (layoutMode === 'terminal') setLayout('workspace')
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

  // ---- Workspace, Navigation, Git & File Watch ----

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
    syncTreeCdButton()
    statusBar.setGit(null, 0)
    await sidebar.setRoot(root)
    if (!/^([A-Z]:)?\/$/.test(root)) void api.fs.watch(root)
    else void api.fs.unwatch()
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
      statusBar.setGit(s, sidebar.changeCount)
    } catch {
      if (!samePath(targetRoot, root)) return
      lastGit = null
      sidebar.setGit(null)
      statusBar.setGit(null, sidebar.changeCount)
    } finally {
      gitRunning = false
      if (gitQueued) {
        gitQueued = false
        void refreshGit()
      }
    }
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

  // ---- Editor, IDE Handoff & Agent Integration Helpers ----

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
    await editor.open(path, opts)
    if (opts.focus !== false) editor.focus()
  }

  async function openDiffInApp(req: OpenDiffRequest & { focus?: boolean }): Promise<void> {
    if (layoutMode === 'terminal') setLayout('workspace')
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

  async function sendSelectionToAgentOrTerminal(preformattedRef?: string): Promise<void> {
    const sel = editor.activeSelection
    const filePath = sel?.filePath ?? editor.activePath
    const hasCustomAnchor = !!preformattedRef && /#(?!L\d+(?:-\d+)?$).+/.test(preformattedRef)

    if (filePath && integrationStatus && integrationStatus.claudeClients > 0) {
      try {
        const sent = await api.integrations.sendAtMention(
          filePath,
          !hasCustomAnchor && sel && !sel.isEmpty ? sel.startLine : undefined,
          !hasCustomAnchor && sel && !sel.isEmpty ? sel.endLine : undefined
        )
        if (sent) {
          showToast('Sent mention to Claude Code', 'success', {
            detail: hasCustomAnchor ? preformattedRef : basename(filePath),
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

    if (layoutMode === 'reader') setLayout('workspace')
    terms.send(ref + ' ')
    terms.focus()
  }

  // ---- Cross-Pane Coupling & Bridge Events ----

  terms.onProfileChange.on((profileId) => {
    activeProfileIdOverride = profileId?.trim() ?? ''
    syncWindowTitle()
    syncAdminStatus()
  })

  api.win.onOpenTab(({ profileId, elevated }) => {
    void openTerminalTab(currentCwd(), {
      profileId: profileId?.trim() || undefined,
      elevated: !!elevated
    })
  })

  terms.onCwd.on((cwd) => {
    syncAdminStatus()
    syncWindowTitle()
    syncTreeCdButton()
    if (!cwd) {
      void tree.setCwd(null, false)
      return
    }
    if (follow && relative(root, cwd) == null) {
      void navigate(cwd, { fromTerminal: true })
      return
    }
    void tree.setCwd(cwd, follow, true)
  })

  terms.onActivity.on(() => {
    syncAdminStatus()
    syncWindowTitle()
    syncTreeCdButton()
    if (terms.count > 0) hadTerminal = true
    else if (hadTerminal && api.sys.handoff) {
      api.win.close()
      return
    }
  })

  terms.onCommandFinished.on(() => {
    scheduleGit()
  })

  window.addEventListener('byndery:git-mutated', () => {
    void refreshGit()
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
    statusBar.setGit(lastGit, count)
  })

  tree.open.on(({ path, pin }) => void openFileInApp(path, { pin }))
  tree.cdToFolder.on((dir) => {
    ensureTerminalVisible()
    void terms.cd(dir)
  })
  tree.enter.on((dir) => void navigate(dir))
  tree.terminalHere.on((dir) => {
    if (layoutMode === 'reader') setLayout('workspace')
    void terms.open(dir)
  })
  tree.agentHere.on(({ dir, command }) => {
    if (layoutMode === 'reader') setLayout('workspace')
    void terms.open(dir).then(() => sendTerminalCommand(command))
  })
  tree.sendToTerminal.on((paths) => {
    if (layoutMode === 'reader') setLayout('workspace')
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
  pathBar.setTerminalAtChecker((dir) => terms.isActiveIntegratedAt(dir))
  pathBar.navigate.on((dir) => void navigate(dir))
  pathBar.cdToFolder.on((dir) => {
    ensureTerminalVisible()
    void terms.cd(dir)
  })
  pathBar.terminalHere.on((dir) => {
    void openTerminalTab(dir)
  })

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
    const active = tabs.find((t) => t.isActive)
    sidebar.setActivePath(active?.path ?? null)
    if (active?.path && root && relative(root, active.path) != null) {
      void tree.reveal(active.path, false)
    }
  })

  api.win.onFocusChange((focused) => {
    windowFocused = focused
    document.body.classList.toggle('unfocused', !focused)
    terms.setWindowFocused(focused)
    if (focused) {
      syncAdminStatus()
      scheduleGit()
    }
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
    const richSelector = '.md-root, .doc-root, .pres-root, .pdf-root'
    const mdTarget = stack.find((el): el is HTMLElement => el instanceof HTMLElement && !!el.closest(richSelector))
    const mdRoot = mdTarget?.closest<HTMLElement>(richSelector) ?? null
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

    void openDroppedPaths(normalizedPaths)
  })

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

  window.addEventListener('byndery:open-settings', (ev) => {
    const page = (ev as CustomEvent<{ page?: string }>).detail?.page
    void openSettings(page)
  })

  // ---- Optional Pack Dynamic Font Loader ----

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
      terms.refreshFonts()
      editor.applySettings()
    }
  }

  async function refreshPacksAndFonts(): Promise<void> {
    try {
      const packs = await api.packs.list()
      lastPacks = packs
      statusBar.setPacks(packs)
      await loadInstalledPackFonts(packs)
      void refreshExtensionGrammars().catch(() => {})
    } catch {
      // Pack catalog temporarily unavailable.
    }
  }

  window.addEventListener('byndery:packs-changed', () => {
    void refreshPacksAndFonts()
  })

  api.packs.onChanged(() => {
    void refreshPacksAndFonts()
  })

  // ---- Git Auto-Fetch Background Timer ----

  let autoFetchTimer = 0
  let autoFetchIntervalMin = 0

  function syncAutoFetchTimer(minutes: number): void {
    const clamped = Number.isFinite(minutes) ? Math.max(0, Math.min(240, Math.round(minutes))) : 0
    if (clamped === autoFetchIntervalMin && (clamped === 0 ? autoFetchTimer === 0 : autoFetchTimer !== 0)) {
      return
    }
    autoFetchIntervalMin = clamped
    window.clearInterval(autoFetchTimer)
    autoFetchTimer = 0
    if (clamped <= 0) return
    autoFetchTimer = window.setInterval(() => {
      const repoRoot = lastGit?.root
      if (!repoRoot || lastGit?.error) return
      void api.git
        .fetch(repoRoot)
        .then(() => {
          if (lastGit?.root === repoRoot) void refreshGit()
        })
        .catch(() => {})
    }, clamped * 60_000)
  }

  // ---- Zoom & Settings Synchronization ----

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

  function adjustOpacity(delta: number): void {
    const cur = state.effective.window.opacity ?? 1
    const next = Math.max(0.55, Math.min(1, Math.round((cur + delta) * 20) / 20))
    if (Math.abs(next - cur) < 0.001) return
    void api.settings.set(['window', 'opacity'], next)
    showToast(`Surface opacity: ${Math.round(next * 100)}%`, 'info', { durationMs: 1400 })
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

    suppressThemeEffects = true
    try {
      applyAppAppearance(next.effective)
    } finally {
      suppressThemeEffects = false
    }
    api.win.setTheme(next.effective.general.theme)
    syncChrome()
    const mat = resolveEffectiveMaterial(next.effective.window.material, api.sys.windowsBuild)
    void api.win.setEffects(mat, isDark())

    if (!prev || prev.effective.window.alwaysOnTop !== next.effective.window.alwaysOnTop) {
      setPinned(next.effective.window.alwaysOnTop, false)
    }

    syncAutoFetchTimer(next.effective.git.autoFetchIntervalMinutes)

    keymap.setOverrides(next.effective.keys)
    tree.setShowHidden(next.effective.files.showHidden)
    syncWindowTitle()
    syncShortcutLabels()
    applyZoom()

    settingsSheet?.refresh()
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

  // ---- Actions, Keymap & Command Palette ----

  function toggleFocus(): void {
    if (layoutMode === 'terminal') return terms.focus()
    if (layoutMode === 'reader') {
      const inTree = !!document.activeElement?.closest('#sidebar')
      if (inTree || prefs.sidebarHiddenByMode.reader === true) editor.focus()
      else tree.focus()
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
    if (layoutMode === 'reader') setLayout('workspace')
  }

  function focusFileTree(): void {
    if (layoutMode === 'terminal') setLayout('workspace')
    prefs.sidebarHiddenByMode[layoutMode] = false
    sidebar.setTab('files')
    applyLayoutStyles()
    savePrefs()
    requestAnimationFrame(() => terms.fit())
    tree.focus()
  }

  function openNewEditorNote(): void {
    if (layoutMode === 'terminal') setLayout('workspace')
    void editor.newUntitled()
  }

  function reopenEditorPanel(): void {
    if (layoutMode === 'terminal') setLayout('workspace')
    editor.reopen()
    editor.focus()
  }

  function hideEditorPanel(): void {
    if (layoutMode === 'reader') {
      setLayout('workspace')
      editor.hide()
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
        terms.clearPromptLine()
        if (run) {
          sendTerminalCommand(text)
        } else {
          terms.insert(text)
          terms.focus()
        }
      }
    })
  }

  const actionRunners: Record<string, () => void> = {
    'palette.files': () => openPalette(''),
    'palette.commands': () => openPalette('>'),
    'copy.path': copyActivePath,
    settings: () => void toggleSettings(),
    history: openHistory,
    'folder.open': () => void openFolder(),
    'win.newWindow': () => void api.win.newWindow({ profileId: effectiveActiveProfileId(), cwd: currentCwd() }),
    'win.pin': () => setPinned(!alwaysOnTop, true),
    'win.openInIde': () => void openInDefaultIde(),
    'layout.workspace': () => setLayout('workspace'),
    'layout.terminal': () => setLayout('terminal'),
    'layout.reader': () => setLayout('reader'),
    'term.new': () => {
      ensureTerminalVisible()
      void terms.open(currentCwd())
    },
    'term.newAdmin': () => openAdminTerminal(currentCwd()),
    'term.splitAdminRight': () => splitAdminTerminal('horizontal'),
    'term.splitAdminDown': () => splitAdminTerminal('vertical'),
    'term.close': () => terms.closeActivePaneOrTab(),
    'term.splitH': () => {
      ensureTerminalVisible()
      void terms.split('horizontal')
    },
    'term.splitV': () => {
      ensureTerminalVisible()
      void terms.split('vertical')
    },
    'term.search': () => {
      ensureTerminalVisible()
      terms.openSearch()
    },
    'term.zoom': () => {
      ensureTerminalVisible()
      terms.toggleZoom()
    },
    'term.focusLeft': () => terms.focusSplit('left'),
    'term.focusRight': () => terms.focusSplit('right'),
    'term.focusUp': () => terms.focusSplit('up'),
    'term.focusDown': () => terms.focusSplit('down'),
    'term.prevCommand': () => terms.jumpToPrompt(-1),
    'term.nextCommand': () => terms.jumpToPrompt(1),
    'term.selectCommand': () => {
      ensureTerminalVisible()
      terms.selectCommand()
    },
    'term.clear': () => {
      ensureTerminalVisible()
      terms.clear()
    },
    'term.next': () => {
      terms.next()
      syncAdminStatus()
      syncWindowTitle()
    },
    'term.prev': () => {
      terms.prev()
      syncAdminStatus()
      syncWindowTitle()
    },
    'focus.toggle': toggleFocus,
    'tree.focus': focusFileTree,
    'sidebar.changes': openSidebarChanges,
    'tree.toggle': toggleSidebar,
    'tree.follow': toggleFollow,
    'tree.collapse': () => tree.collapseAll(),
    'tree.up': () => void goUp(),
    'tree.cdRoot': cdToDisplayedFolder,
    'tree.back': goBack,
    'tree.forward': goForward,
    'tree.editPath': () => pathBar.edit(),
    'editor.new': openNewEditorNote,
    'editor.newWorkbook': () => {
      if (layoutMode === 'terminal') setLayout('workspace')
      void editor.newOfficeUntitled('xlsx')
    },
    'editor.newDocument': () => {
      if (layoutMode === 'terminal') setLayout('workspace')
      void editor.newOfficeUntitled('docx')
    },
    'editor.newPresentation': () => {
      if (layoutMode === 'terminal') setLayout('workspace')
      void editor.newOfficeUntitled('pptx')
    },
    'editor.newInPane': openNewEditorNote,
    'editor.save': () => void editor.save(),
    'editor.saveAs': () => void editor.saveAs(),
    'editor.close': () => editor.close(),
    'editor.next': () => editor.next(),
    'editor.prev': () => editor.prev(),
    'editor.reopen': reopenEditorPanel,
    'editor.hide': hideEditorPanel,
    'editor.toggleMarkdown': () => {
      if (!editor.handleAction('editor.toggleMarkdown')) editor.toggleMode()
    },
    'editor.toggleSplit': () => {
      editor.handleAction('editor.toggleSplit')
    },
    'editor.format': () => {
      editor.handleAction('editor.format')
    },
    'editor.nextProblem': () => {
      editor.handleAction('editor.nextProblem')
    },
    'editor.toggleOutline': () => {
      editor.handleAction('editor.toggleOutline')
    },
    'editor.gotoDefinition': () => {
      editor.handleAction('editor.gotoDefinition')
    },
    'editor.send': () => editor.sendSelection(),
    'editor.find': () => {
      editor.handleAction('editor.find')
    },
    'editor.gotoLine': () => openPalette(':'),
    'editor.reveal': () => {
      if (!editor.activePath) return
      focusFileTree()
      void tree.reveal(editor.activePath, true)
    },
    'editor.revealOs': () => {
      if (editor.activePath) api.fs.reveal(editor.activePath)
    },
    'editor.copyPath': () => {
      if (!editor.activePath) return
      const osPath = toOsPath(editor.activePath)
      api.clipboard.write(osPath)
      showToast(`Copied path: ${osPath}`, 'info', { durationMs: 2200 })
    },
    'zoom.in': () => {
      if (focusScope() === 'editor' && editor.handleAction('zoom.in')) return
      zoom(1)
    },
    'zoom.out': () => {
      if (focusScope() === 'editor' && editor.handleAction('zoom.out')) return
      zoom(-1)
    },
    'zoom.reset': () => {
      if (focusScope() === 'editor' && editor.handleAction('zoom.reset')) return
      zoom(0)
    },
    'window.opacityUp': () => adjustOpacity(0.05),
    'window.opacityDown': () => adjustOpacity(-0.05),
    'window.reload': () => location.reload(),
    'window.devtools': () => api.devtools()
  }

  for (let idx = 0; idx < 9; idx++) {
    const num = idx + 1
    actionRunners[`term.tab${num}`] = () => {
      if (terms.count === 0) return
      const target = num === 9 && terms.count > 9 ? terms.count - 1 : idx
      terms.select(target)
      syncAdminStatus()
      syncWindowTitle()
    }
  }

  const actions: Action[] = APP_ACTION_DESCRIPTORS.map((d) => ({
    ...d,
    run: actionRunners[d.id] ?? (() => {})
  }))

  keymap.define(actions)

  const DUPLICATE_MODE_CMD_IDS = new Set([
    'editor.saveAs',
    'markdown.toggleView',
    'markdown.toggleSplit',
    'markdown.toggleOutline',
    'code.formatDocument',
    'code.nextProblem',
    'code.toggleOutline',
    'code.gotoDefinition'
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

    // Open New Tab / Elevated Tab / Window with Shell Profile…
    for (const profile of state.profiles.filter((p) => !p.hidden)) {
      const pRole = api.platform !== 'win32' || profile.shellKind === 'wsl' ? 'Root' : 'Admin'
      cmds.push({
        id: `profile-tab:${profile.id}`,
        label: `New ${profile.name} Tab`,
        category: 'Terminal',
        icon: profileIconFor(profile),
        run: () => void openTerminalTab(currentCwd(), { profileId: profile.id, elevated: false })
      })
      cmds.push({
        id: `profile-admin:${profile.id}`,
        label: `New ${pRole} ${profile.name} Tab`,
        category: 'Terminal',
        icon: 'shield',
        run: () => openAdminTerminal(currentCwd(), profile.id)
      })
      cmds.push({
        id: `profile-window:${profile.id}`,
        label: `New Window with ${profile.name}`,
        category: 'Profile',
        icon: profileIconFor(profile),
        run: () => void api.win.newWindow({ profileId: profile.id, cwd: currentCwd() })
      })
    }

    const settingsJumps: { id: string; label: string; page: string; icon: IconName }[] = [
      { id: 'settings.schemes', label: 'Open Color Schemes', page: 'schemes', icon: 'palette' },
      { id: 'settings.packs', label: 'Manage Extensions', page: 'packs', icon: 'package' },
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

  // Capture-phase keyboard router
  window.addEventListener(
    'keydown',
    (e) => {
      const active = document.activeElement as HTMLElement | null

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

      const scope = focusScope()
      if (active?.closest('[data-own-keys]')) {
        const urgent = keymap.match(e, scope)
        if (
          urgent &&
          (urgent.id === 'editor.save' ||
            urgent.id === 'editor.saveAs' ||
            urgent.id === 'palette.files' ||
            urgent.id === 'palette.commands')
        ) {
          e.preventDefault()
          e.stopPropagation()
          urgent.run()
        }
        return
      }
      if (scope === 'terminal' && terms.claimsKey(e)) return

      const action = keymap.match(e, scope)
      if (!action) return

      if (scope === 'editor') {
        const chord = chordOf(e)
        const userOverridden = state.effective.keys[action.id]?.some((k) => normalizeChord(k) === chord)
        if (!userOverridden) {
          if (
            (chord === 'Mod+B' || chord === 'Mod+K') &&
            active?.closest('.md-root .cm-content, .md-root .cm-editor, .doc-root .ProseMirror, .wb-root')
          ) {
            return
          }
          if (
            chord === 'Mod+0' &&
            active?.closest('.md-root .cm-content, .md-root .cm-editor, .doc-root .ProseMirror')
          ) {
            return
          }
          if ((chord === 'Mod+G' || chord === 'Mod+Shift+G') && active?.closest('.pres-root')) {
            return
          }
          if (action.id === 'editor.find' && active?.closest('.cm-content, .cm-editor')) {
            // Let CodeMirror's own Mod+F search panel handle Source/Markdown editors directly.
            return
          }
        }
      }

      e.preventDefault()
      e.stopPropagation()
      action.run()
    },
    true
  )

  // ---- Titlebar & Sidebar Event Listeners ----

  $('#ws-button').addEventListener('click', () => void openFolder())
  $('#search-button').addEventListener('click', () => openPalette(''))
  $('#pin-button').addEventListener('click', () => setPinned(!alwaysOnTop, true))
  $('#sidebar-toggle').addEventListener('click', () => toggleSidebar())
  $('#settings-button').addEventListener('click', () => void toggleSettings())
  $('#follow-button').addEventListener('click', toggleFollow)
  $('#tree-cd').addEventListener('click', cdToDisplayedFolder)
  $('#tree-up').addEventListener('click', () => void goUp())
  $('#sidebar').addEventListener('mouseup', (e) => {
    if (e.button === 3) goBack()
    if (e.button === 4) goForward()
  })

  window.addEventListener('beforeunload', () => {
    window.clearInterval(autoFetchTimer)
    sidebar.gitPanel.dispose()
    terms.dispose()
  })

  // Windows Default Terminal handoff
  api.term.onHandoff((id) => {
    if (layoutMode === 'reader') {
      setLayout('workspace', { autoOpenTerminal: false })
    }
    void terms.attach(id)
  })

  // ---- Boot Sequence ----

  async function boot(): Promise<void> {
    let signaledReady = false
    const signalReady = (): void => {
      if (signaledReady) return
      signaledReady = true
      api.win.ready()
    }

    try {
      const initialSettings = await api.settings.get()
      applySettings(initialSettings)

      const bootLayout = normalizeLayoutMode(
        api.sys.layout ?? (api.sys.handoff ? 'terminal' : state.effective.general.defaultLayout || 'workspace')
      )
      setLayout(bootLayout, { autoOpenTerminal: false })

      // Reveal themed chrome immediately (<100ms) while workspace files & ConPTY hydrate asynchronously.
      signalReady()

      const initialWs = await api.workspace.initial()
      // Start loading the file tree in parallel with PTY startup so a slow home
      // folder scan (e.g., OneDrive placeholders or AV) never delays the first prompt.
      const wsReady = setWorkspace(initialWs)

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

      const handed = await api.term.handoffs().catch(() => [] as number[])
      for (const id of handed) {
        await terms.attach(id)
      }

      if (!handed.length && !api.sys.handoff && (layoutMode === 'workspace' || layoutMode === 'terminal')) {
        if (terms.count === 0) {
          const startElevated = Boolean(api.sys.initialElevated || api.sys.isElevated)
          await terms.open(root, startElevated ? { elevated: true } : undefined)
        }
      } else if (!handed.length && api.sys.handoff) {
        window.setTimeout(() => {
          if (terms.count === 0) void terms.open(root)
        }, 15_000)
      }

      await wsReady

      syncAdminStatus()
      syncWindowTitle()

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
      signalReady()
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
      return effectiveActiveProfileId()
    },
    get layout() {
      return layoutMode
    },
    get sync() {
      return follow
    }
  }
}

if (isSettingsWindowView()) {
  void bootSettingsWindow()
} else {
  bootWorkspaceWindow()
}
