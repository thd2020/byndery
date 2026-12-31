import './canvas-font-shim'
import '@fontsource-variable/source-serif-4/opsz.css'
import '@fontsource-variable/source-serif-4/opsz-italic.css'
import './terminal/terminal.css'
import './editor/editor.css'

import { describeUpdateNotification, type DetectedIde, type GitState, type IntegrationStatus, type SelectionSnapshot, type UpdateState } from '../../shared/api'
import { applyLanguagePref, formatBytes, formatPercent, onUiLocaleChange, t, type MessageKey } from '../../shared/i18n/index.ts'
import type { PackStatus } from '../../shared/packs'
import { basename, dirname, fromMsys, isWindowsPath, join, normalize, relative, relativeFrom } from '../../shared/paths'
import { DEFAULT_SETTINGS, type LayoutMode, type Profile, type SettingsState } from '../../shared/settings'
import { api, isMac, setCustomConfirmRenderer, setCustomMenuRenderer } from './bridge'
import { anchorFromElement, popupMenu, showContextMenu, type RichMenuItem } from './context-menu'
import { EditorArea, isVirtualUri, TEXT_ENCODINGS, type OpenDiffRequest, type OpenOptions } from './editor/host'
import { refreshExtensionGrammars } from './editor/languages'
import { HistoryPanel } from './history-panel'
import { profileIconFor, svgIcon, type IconName } from './icons'
import { chordOf, focusScope, formatKey, Keymap, normalizeChord, type Action, type Scope } from './keymap'
import { showConfirmDialog } from './modal-dialog'
import { Palette, type Command } from './palette'
import { revealInOsLabel, toOsPath } from './pathbar'
import type { SettingsSheet } from './settings/index'
import { Sidebar, type SidebarTab } from './sidebar'
import { StatusBar } from './statusbar'
import { TerminalArea } from './terminal/index'
import { applyAppAppearance, cssVar, isDark, onThemeChange, resolveEffectiveMaterial } from './theme'
import { initNotificationCenter, showToast } from './toast'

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
          { id: 'cut', label: t('common.cut'), icon: 'scissors', accel: 'Mod+X', enabled: canEdit && hasSelection },
          { id: 'copy', label: t('common.copy'), icon: 'copy', accel: 'Mod+C', enabled: hasSelection },
          { id: 'paste', label: t('common.paste'), icon: 'clipboard', accel: 'Mod+V', enabled: canEdit },
          { separator: true },
          { id: 'select-all', label: t('common.selectAll'), accel: 'Mod+A', enabled: hasValue }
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

      const sel = window.getSelection()
      const selectedText = sel?.toString() ?? ''
      const hasSelection = selectedText.length > 0
      const canEdit = editable.isContentEditable

      const items: RichMenuItem[] = [
        { id: 'cut', label: t('common.cut'), icon: 'scissors', accel: 'Mod+X', enabled: canEdit && hasSelection },
        { id: 'copy', label: t('common.copy'), icon: 'copy', accel: 'Mod+C', enabled: hasSelection },
        { id: 'paste', label: t('common.paste'), icon: 'clipboard', accel: 'Mod+V', enabled: canEdit },
        { separator: true },
        { id: 'select-all', label: t('common.selectAll'), accel: 'Mod+A', enabled: true }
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
      void showContextMenu([{ id: 'copy', label: t('common.copy'), icon: 'copy', accel: 'Mod+C' }], anchor).then((picked) => {
        if (picked === 'copy') api.clipboard.write(selectionText)
      })
    }
  })
}

installGlobalContextMenuGuard()

// ============================================================================
// Shared Action Metadata (populates Keymap in BOTH Workspace & Settings views)
// ============================================================================

interface ActionDescriptor {
  id: string
  label: string
  category?: string
  keys: string[]
  scope: Scope
  hidden?: boolean
}

function buildAppActionDescriptors(): ActionDescriptor[] {
  const catNav = t('workbench.cat.navigation')
  const catPref = t('workbench.cat.preferences')
  const catTerm = t('workbench.cat.terminal')
  const catWs = t('workbench.cat.workspace')
  const catWin = t('workbench.cat.window')
  const catInteg = t('workbench.cat.integrations')
  const catLayout = t('workbench.cat.layout')
  const catView = t('workbench.cat.view')
  const catExp = t('workbench.cat.explorer')
  const catEd = t('workbench.cat.editor')
  const catDev = t('workbench.cat.developer')

  return [
    // General & Navigation
    { id: 'palette.files', label: t('workbench.cmd.goToFile'), category: catNav, keys: ['Mod+P'], scope: 'window' },
    {
      id: 'palette.commands',
      label: t('workbench.cmd.showAllCommands'),
      category: catNav,
      keys: ['Mod+Shift+P', 'F1'],
      scope: 'window',
      hidden: true
    },
    { id: 'copy.path', label: t('workbench.cmd.copyActivePath'), category: catNav, keys: ['Mod+Shift+C'], scope: 'window' },
    { id: 'settings', label: t('workbench.cmd.openSettings'), category: catPref, keys: ['Mod+,'], scope: 'window' },
    {
      id: 'settings.keybindings',
      label: t('workbench.cmd.openKeybindings'),
      category: catPref,
      keys: ['Mod+K Mod+S'],
      scope: 'window'
    },
    { id: 'settings.schemes', label: t('workbench.cmd.openSchemes'), category: catPref, keys: [], scope: 'window' },
    { id: 'settings.json', label: t('workbench.cmd.openSettingsJson'), category: catPref, keys: [], scope: 'window' },
    {
      id: 'history',
      label: t('workbench.cmd.showHistory'),
      category: catTerm,
      keys: ['Mod+K', 'Mod+Shift+H'],
      scope: 'window'
    },
    { id: 'history.modal', label: t('workbench.cmd.searchHistoryDialog'), category: catTerm, keys: [], scope: 'window' },
    { id: 'folder.open', label: t('workbench.cmd.openFolder'), category: catWs, keys: ['Mod+O'], scope: 'window' },
    { id: 'win.newWindow', label: t('workbench.cmd.newWindow'), category: catWin, keys: ['Mod+Shift+N'], scope: 'window' },
    { id: 'win.pin', label: t('workbench.cmd.toggleAlwaysOnTop'), category: catWin, keys: ['Alt+Shift+P'], scope: 'window' },
    { id: 'win.openInIde', label: t('workbench.cmd.openInExternalIde'), category: catInteg, keys: ['Mod+Shift+O'], scope: 'window' },

    // 3-Mode Layouts & Pane Toggles
    { id: 'layout.workspace', label: t('workbench.cmd.layoutWorkspace'), category: catLayout, keys: ['Mod+Shift+1'], scope: 'window' },
    { id: 'layout.terminal', label: t('workbench.cmd.layoutTerminal'), category: catLayout, keys: ['Mod+Shift+2'], scope: 'window' },
    { id: 'layout.reader', label: t('workbench.cmd.layoutReader'), category: catLayout, keys: ['Mod+Shift+3'], scope: 'window' },
    { id: 'layout.toggleTerminal', label: t('workbench.toggleTerminal'), category: catLayout, keys: [], scope: 'window' },
    { id: 'layout.toggleEditor', label: t('workbench.toggleEditor'), category: catLayout, keys: [], scope: 'window' },

    // Terminal
    { id: 'term.new', label: t('workbench.cmd.newTermTab'), category: catTerm, keys: ['Mod+T', 'Mod+Shift+`'], scope: 'window' },
    { id: 'term.newAdmin', label: t('workbench.cmd.newAdminTermTab'), category: catTerm, keys: ['Alt+Shift+T'], scope: 'window' },
    { id: 'term.splitAdminRight', label: t('workbench.cmd.splitAdminRight'), category: catTerm, keys: [], scope: 'window' },
    { id: 'term.splitAdminDown', label: t('workbench.cmd.splitAdminDown'), category: catTerm, keys: [], scope: 'window' },
    { id: 'term.close', label: t('workbench.cmd.closeTerm'), category: catTerm, keys: ['Mod+W'], scope: 'terminal' },
    { id: 'term.splitH', label: t('workbench.cmd.splitTermRight'), category: catTerm, keys: ['Alt+Shift+Equal'], scope: 'terminal' },
    { id: 'term.splitV', label: t('workbench.cmd.splitTermDown'), category: catTerm, keys: ['Alt+Shift+Minus'], scope: 'terminal' },
    { id: 'term.search', label: t('workbench.cmd.findInTerminal'), category: catTerm, keys: ['Mod+F'], scope: 'terminal' },
    { id: 'term.zoom', label: t('workbench.cmd.zoomTermPane'), category: catTerm, keys: ['Mod+Shift+Z'], scope: 'terminal' },
    { id: 'term.focusLeft', label: t('workbench.cmd.focusSplitLeft'), category: catTerm, keys: ['Alt+ArrowLeft'], scope: 'terminal' },
    { id: 'term.focusRight', label: t('workbench.cmd.focusSplitRight'), category: catTerm, keys: ['Alt+ArrowRight'], scope: 'terminal' },
    { id: 'term.focusUp', label: t('workbench.cmd.focusSplitUp'), category: catTerm, keys: ['Alt+ArrowUp'], scope: 'terminal' },
    { id: 'term.focusDown', label: t('workbench.cmd.focusSplitDown'), category: catTerm, keys: ['Alt+ArrowDown'], scope: 'terminal' },
    { id: 'term.prevCommand', label: t('workbench.cmd.prevCommand'), category: catTerm, keys: ['Mod+Up'], scope: 'terminal' },
    { id: 'term.nextCommand', label: t('workbench.cmd.nextCommand'), category: catTerm, keys: ['Mod+Down'], scope: 'terminal' },
    { id: 'term.selectCommand', label: t('workbench.cmd.selectLastCommand'), category: catTerm, keys: [], scope: 'terminal' },
    { id: 'term.clear', label: t('terminal.clearTerminal'), category: catTerm, keys: [], scope: 'terminal' },
    { id: 'term.next', label: t('workbench.cmd.nextTermTab'), category: catTerm, keys: ['Ctrl+Tab', 'Mod+PageDown'], scope: 'terminal' },
    { id: 'term.prev', label: t('workbench.cmd.prevTermTab'), category: catTerm, keys: ['Ctrl+Shift+Tab', 'Mod+PageUp'], scope: 'terminal' },
    ...Array.from({ length: 9 }, (_, idx): ActionDescriptor => ({
      id: `term.tab${idx + 1}`,
      label: t('workbench.cmd.switchTermTab', { index: String(idx + 1) }),
      category: catTerm,
      keys: [`Mod+${idx + 1}`],
      scope: 'terminal',
      hidden: true
    })),
    { id: 'focus.toggle', label: t('workbench.cmd.switchFocus'), category: catNav, keys: ['Mod+`'], scope: 'window' },

    // Sidebar Views & Explorer
    { id: 'tree.focus', label: t('workbench.cmd.showExplorer'), category: catView, keys: ['Mod+Shift+E'], scope: 'window' },
    { id: 'sidebar.search', label: t('workbench.cmd.searchInFiles'), category: catView, keys: ['Mod+Shift+F'], scope: 'window' },
    { id: 'sidebar.changes', label: t('workbench.cmd.showSourceControl'), category: catView, keys: ['Mod+Shift+G'], scope: 'window' },
    { id: 'sidebar.extensions', label: t('workbench.cmd.showExtensions'), category: catView, keys: ['Mod+Shift+X'], scope: 'window' },
    { id: 'sidebar.integrations', label: t('workbench.cmd.showIntegrations'), category: catView, keys: [], scope: 'window' },
    { id: 'tree.toggle', label: t('workbench.toggleSidebar'), category: catView, keys: ['Mod+B'], scope: 'window' },
    { id: 'tree.follow', label: t('workbench.cmd.followTermFolder'), category: catExp, keys: [], scope: 'window' },
    { id: 'tree.collapse', label: t('workbench.cmd.collapseFolders'), category: catExp, keys: [], scope: 'window' },
    { id: 'tree.up', label: t('workbench.cmd.goToParentFolder'), category: catExp, keys: ['Alt+Up'], scope: 'tree' },
    { id: 'tree.cdRoot', label: t('workbench.cmd.cdDisplayedFolder'), category: catExp, keys: ['Alt+Shift+G'], scope: 'window' },
    { id: 'tree.back', label: t('workbench.cmd.goBack'), category: catExp, keys: ['Alt+Left'], scope: 'tree' },
    { id: 'tree.forward', label: t('workbench.cmd.goForward'), category: catExp, keys: ['Alt+Right'], scope: 'tree' },
    { id: 'tree.editPath', label: t('workbench.cmd.editFolderPath'), category: catExp, keys: ['Mod+Shift+L'], scope: 'tree' },

    // Editor & VS Code Tab Management
    { id: 'editor.new', label: t('workbench.cmd.newUntitled'), category: catEd, keys: ['Mod+N'], scope: 'window' },
    { id: 'editor.newWorkbook', label: t('workbench.cmd.newWorkbook'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.newDocument', label: t('workbench.cmd.newDocument'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.newPresentation', label: t('workbench.cmd.newPresentation'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.newInPane', label: t('workbench.cmd.newUntitledInEditor'), category: catEd, keys: ['Mod+T'], scope: 'editor', hidden: true },
    { id: 'editor.save', label: t('workbench.cmd.saveFile'), category: catEd, keys: ['Mod+S'], scope: 'window' },
    { id: 'editor.saveAs', label: t('workbench.cmd.saveFileAs'), category: catEd, keys: ['Mod+Shift+S'], scope: 'editor' },
    { id: 'editor.close', label: t('workbench.cmd.closeEditor'), category: catEd, keys: ['Mod+W'], scope: 'editor' },
    { id: 'editor.closeOthers', label: t('workbench.cmd.closeOtherEditors'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.closeRight', label: t('workbench.cmd.closeRightEditors'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.closeSaved', label: t('workbench.cmd.closeSavedEditors'), category: catEd, keys: ['Mod+K U'], scope: 'window' },
    { id: 'editor.closeAll', label: t('workbench.cmd.closeAllEditors'), category: catEd, keys: ['Mod+K Mod+W'], scope: 'window' },
    { id: 'editor.keepOpen', label: t('workbench.cmd.keepEditorOpen'), category: catEd, keys: ['Mod+K Enter'], scope: 'window' },
    { id: 'editor.togglePin', label: t('workbench.cmd.togglePinEditor'), category: catEd, keys: ['Mod+K Shift+Enter'], scope: 'window' },
    { id: 'editor.mruNext', label: t('workbench.cmd.nextRecentEditor'), category: catEd, keys: ['Ctrl+Tab'], scope: 'editor', hidden: true },
    { id: 'editor.mruPrev', label: t('workbench.cmd.prevRecentEditor'), category: catEd, keys: ['Ctrl+Shift+Tab'], scope: 'editor', hidden: true },
    { id: 'editor.next', label: t('workbench.cmd.nextEditor'), category: catEd, keys: ['Mod+PageDown'], scope: 'editor' },
    { id: 'editor.prev', label: t('workbench.cmd.prevEditor'), category: catEd, keys: ['Mod+PageUp'], scope: 'editor' },
    { id: 'editor.reopen', label: t('workbench.cmd.reopenClosedEditor'), category: catEd, keys: ['Mod+Shift+T'], scope: 'window' },
    { id: 'editor.hide', label: t('workbench.cmd.hideEditorArea'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.toggleMarkdown', label: t('workbench.cmd.toggleMarkdown'), category: catEd, keys: ['Mod+E'], scope: 'editor' },
    { id: 'editor.toggleSplit', label: t('workbench.cmd.toggleMarkdownSplit'), category: catEd, keys: ['Mod+Backslash'], scope: 'editor' },
    { id: 'editor.format', label: t('workbench.cmd.formatDocument'), category: catEd, keys: ['Alt+Shift+F'], scope: 'editor' },
    { id: 'editor.nextProblem', label: t('workbench.cmd.nextProblem'), category: catEd, keys: ['F8'], scope: 'editor' },
    { id: 'editor.toggleOutline', label: t('workbench.cmd.toggleOutline'), category: catEd, keys: ['Alt+Shift+O'], scope: 'editor' },
    { id: 'editor.gotoDefinition', label: t('workbench.cmd.gotoDefinition'), category: catEd, keys: ['F12'], scope: 'editor' },
    { id: 'editor.send', label: t('workbench.cmd.sendSelection'), category: catEd, keys: ['Mod+L'], scope: 'editor' },
    { id: 'editor.find', label: t('workbench.cmd.findInFile'), category: catEd, keys: ['Mod+F'], scope: 'editor', hidden: true },
    { id: 'editor.gotoLine', label: t('workbench.cmd.gotoLine'), category: catEd, keys: ['Mod+G'], scope: 'editor' },
    { id: 'editor.reveal', label: t('workbench.cmd.revealActiveFile'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.revealOs', label: t('workbench.cmd.revealActiveFileOs', { action: revealInOsLabel() }), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.copyPath', label: t('workbench.cmd.copyActiveFilePath'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.changeEncoding', label: t('workbench.cmd.changeEncoding'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.reopenWithEncoding', label: t('workbench.cmd.reopenWithEncoding'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.saveWithEncoding', label: t('workbench.cmd.saveWithEncoding'), category: catEd, keys: [], scope: 'window' },
    { id: 'editor.changeEol', label: t('workbench.cmd.changeEol'), category: catEd, keys: [], scope: 'window' },

    // View & Developer
    { id: 'zoom.in', label: t('workbench.cmd.zoomIn'), category: catView, keys: ['Mod+='], scope: 'window' },
    { id: 'zoom.out', label: t('workbench.cmd.zoomOut'), category: catView, keys: ['Mod+-'], scope: 'window' },
    { id: 'zoom.reset', label: t('workbench.cmd.zoomReset'), category: catView, keys: ['Mod+0'], scope: 'window' },
    { id: 'window.opacityUp', label: t('workbench.cmd.opacityUp'), category: catView, keys: [], scope: 'window' },
    { id: 'window.opacityDown', label: t('workbench.cmd.opacityDown'), category: catView, keys: [], scope: 'window' },
    { id: 'window.reload', label: t('workbench.cmd.reloadWindow'), category: catDev, keys: [], scope: 'window' },
    { id: 'window.devtools', label: t('workbench.cmd.toggleDevtools'), category: catDev, keys: [], scope: 'window' }
  ]
}

function isSettingsWindowView(): boolean {
  if (api.sys.view === 'settings') return true
  try {
    return new URLSearchParams(window.location.search).get('view') === 'settings'
  } catch {
    return false
  }
}

// ============================================================================
// Standalone Native `?view=settings` Window Entry
// ============================================================================

async function bootSettingsWindow(): Promise<void> {
  document.body.classList.add('settings-window')
  document.title = t('workbench.settingsWindowTitle')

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
  const defineSettingsKeymap = (): void => {
    keymap.define(buildAppActionDescriptors().map((d) => ({ ...d, run: () => {} })))
  }
  defineSettingsKeymap()

  let sheet: SettingsSheet | null = null
  let applyingSettingsTheme = false

  const applySettingsTheme = (next: SettingsState): void => {
    currentState = next
    void applyLanguagePref(next.effective.general.language)
    applyingSettingsTheme = true
    try {
      applyAppAppearance(next.effective)
      if (next.effective.general.uiFont !== 'mono' && next.effective.general.uiFont !== 'custom') {
        document.documentElement.style.removeProperty('--font-ui')
      }
    } finally {
      applyingSettingsTheme = false
    }
    api.win.setTheme(next.effective.general.theme)
    keymap.setOverrides(next.effective.keys)
    const mat = resolveEffectiveMaterial(next.effective.window.material, api.sys.windowsBuild)
    void api.win.setEffects(mat, isDark())
    sheet?.refresh()
  }

  onUiLocaleChange(() => {
    document.title = t('workbench.settingsWindowTitle')
    defineSettingsKeymap()
    sheet?.refresh()
  })

  onThemeChange(() => {
    if (applyingSettingsTheme) return
    const mat = resolveEffectiveMaterial(currentState.effective.window.material, api.sys.windowsBuild)
    void api.win.setEffects(mat, isDark())
    sheet?.refresh()
  })

  api.settings.onChange(applySettingsTheme)

  try {
    const [initialSettings, { SettingsSheet: Sheet }] = await Promise.all([
      api.settings.get(),
      import('./settings/index')
    ])

    await applyLanguagePref(initialSettings.effective.general.language)
    document.title = t('workbench.settingsWindowTitle')
    defineSettingsKeymap()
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
    showToast(t('workbench.settingsLoadFailed'), 'error', { detail: String(err) })
  } finally {
    api.win.ready()
  }
}

// ============================================================================
// Main Workbench Window Entry
// ============================================================================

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
      ? '<path d="M3.75 3.75V1.75h6.5v6.5h-2" /><rect x="1.75" y="3.75" width="6.5" height="6.5" rx="1" />'
      : '<rect x="1.75" y="1.75" width="8.5" height="8.5" rx="1" />'
  t.innerHTML = `<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">${inner}</svg>`
  return t.content.firstElementChild as SVGSVGElement
}

function bootWorkspaceWindow(): void {
  const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector(sel) as T

  const prefs = loadPrefs()
  const savePrefs = (): void => {
    try {
      localStorage.setItem(LAYOUT_PREFS_KEY, JSON.stringify(prefs))
    } catch {
      // Storage unavailable.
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
  let updateState: UpdateState | null = null
  let notifiedUpdateKey: string | null = null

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
    onOpenChanges: () => openSidebarView('changes', false),
    onGitMutated: () => void refreshGit(),
    onOpenBridgeMenu: (anchorEl) => void openBridgeMenu(anchorEl),
    onOpenPacksMenu: (anchorEl) => void openPacksMenu(anchorEl),
    onOpenExtensions: () => openSidebarView('extensions', true),
    onOpenSettings: (page) => void openSettings(page),
    onChangeEncoding: () => void openEncodingPicker('choose'),
    onChangeEol: () => void openEolPicker()
  })

  const sidebar = new Sidebar($('#sidebar'), {
    getSettingsState: () => state,
    getCurrentCwd: () => currentCwd(),
    getDefaultIde: () => state.effective.integrations.defaultIde,
    getCustomIdeCommand: () => state.effective.integrations.customIdeCommand,
    getConfirmDelete: () => state.effective.files.confirmDelete,
    getConfirmDiscard: () => state.effective.git.confirmDiscard,
    getDetectedIdes: async () => ensureDetectedIdes(),
    onGitMutated: () => void refreshGit(),
    onOpenFile: (p, opts) =>
      void openFileInApp(p, {
        pin: opts?.pin,
        line: opts?.line,
        col: opts?.col,
        preserveFocus: opts?.preserveFocus
      }),
    onOpenFolder: () => void openFolder(),
    onOpenVirtualTab: (uri, opts) => void openWorkbenchTabInApp(uri, opts),
    onOpenInExternalIde: () => void openInDefaultIde(),
    onPasteToTerminal: (cmd, run) => {
      ensureTerminalVisible()
      terms.clearPromptLine()
      if (run) {
        sendTerminalCommand(cmd)
      } else {
        terms.insert(cmd)
        terms.focus()
      }
    },
    onPacksChanged: () => void refreshPacksAndFonts(),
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

  sidebar.historyView.setSessionProvider(() => terms.getActiveSessionKey() ?? '')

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

  editor.setWorkbenchBridge({
    getSettingsState: () => state,
    getActiveProfileId: () => effectiveActiveProfileId(),
    keymap,
    onOpenNewWindow: (profileId) => void api.win.newWindow({ profileId, cwd: currentCwd() }),
    onOpenTab: (profileId, elevated) => void openTerminalTab(currentCwd(), { profileId, elevated }),
    onPasteToTerminal: (cmd) => {
      ensureTerminalVisible()
      terms.insert(cmd)
      terms.focus()
    },
    onPacksChanged: () => void refreshPacksAndFonts()
  })

  editor.onRevealInTree.on((filePath) => {
    openSidebarView('files', false)
    tree.focus()
    void tree.reveal(filePath, true)
  })

  const historyPanel = new HistoryPanel({
    getScopeChord: () => keymap.keysOf('history')[0] || 'Mod+K'
  })

  // ---- Virtual Workbench Tabs & Settings Routing ----

  async function openWorkbenchTabInApp(
    uri: string,
    opts?: { pin?: boolean; section?: string; preserveFocus?: boolean }
  ): Promise<void> {
    palette.close(false)
    historyPanel.close(false)
    if (layoutMode === 'terminal') setLayout('workspace')
    await editor.openWorkbenchTab(uri, {
      pin: opts?.pin ?? true,
      section: opts?.section
    })
    if (!opts?.preserveFocus) editor.focus()
  }

  async function openSettings(page?: string): Promise<void> {
    palette.close(false)
    historyPanel.close(false)
    const clean = page?.trim() || ''

    if (clean.startsWith('pack:')) {
      const packId = clean.slice(5).trim()
      openSidebarView('extensions', false)
      if (packId) {
        await openWorkbenchTabInApp(`byndery://extension/${packId}`, { pin: true })
      }
      return
    }
    if (clean === 'packs' || clean === 'extensions') {
      openSidebarView('extensions', true)
      return
    }
    if (clean === 'keys' || clean === 'keyboard' || clean === 'shortcuts' || clean === 'keybindings') {
      await openWorkbenchTabInApp('byndery://keybindings', { pin: true })
      return
    }
    if (clean === 'schemes' || clean === 'colors' || clean === 'palettes') {
      await openWorkbenchTabInApp('byndery://schemes', { pin: true })
      return
    }

    await openWorkbenchTabInApp('byndery://settings', {
      pin: true,
      section: clean || undefined
    })
  }

  function openSettingsJson(): void {
    if (!state.file) {
      showToast(t('workbench.settingsPathUnavailable'), 'warn')
      return
    }
    void openFileInApp(state.file, { pin: true })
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

    if (!target || isVirtualUri(target)) {
      target = root || null
    }

    if (!target) {
      showToast(t('workbench.noPathToCopy'), 'warn', { durationMs: 1800 })
      return
    }

    const formatted = toOsPath(target)
    api.clipboard.write(formatted)
    showToast(t('workbench.copiedPath', { path: formatted }), 'info', { durationMs: 2200 })
  }

  // ---- Titlebar Chrome, Activity Bar & Window Controls ----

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

  // Populate Titlebar Pane Toggle Icons & Notification Center trigger
  $('#sidebar-toggle').append(svgIcon('layoutSidebar', 'ic'))
  $('#terminal-toggle').append(svgIcon('layoutTerminal', 'ic'))
  $('#editor-toggle').append(svgIcon('layoutEditor', 'ic'))
  $('#tree-cd').append(svgIcon('terminal', 'ic'))
  initNotificationCenter($('#notifications-toggle') as HTMLButtonElement | null)

  // Populate 44px Left Activity Bar Icons
  const AB_VIEW_META: Record<SidebarTab, { labelKey: MessageKey; icon: IconName; actionId?: string }> = {
    files: { labelKey: 'workbench.explorer', icon: 'files', actionId: 'tree.focus' },
    search: { labelKey: 'workbench.search', icon: 'search', actionId: 'sidebar.search' },
    changes: { labelKey: 'workbench.sourceControl', icon: 'gitBranch', actionId: 'sidebar.changes' },
    history: { labelKey: 'workbench.commandHistory', icon: 'history', actionId: 'history' },
    extensions: { labelKey: 'workbench.extensions', icon: 'extensions', actionId: 'sidebar.extensions' },
    integrations: { labelKey: 'workbench.integrations', icon: 'integrations', actionId: 'sidebar.integrations' }
  }

  const abViewBtns = new Map<SidebarTab, HTMLButtonElement>()
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#activitybar [data-ab-view]')) {
    const view = btn.dataset.abView as SidebarTab | undefined
    if (!view || !(view in AB_VIEW_META)) continue
    const meta = AB_VIEW_META[view]
    btn.prepend(svgIcon(meta.icon, 'ic'))
    btn.addEventListener('click', () => {
      if (!isSidebarHidden() && sidebar.tab === view) {
        setSidebarHidden(true)
      } else {
        openSidebarView(view, true)
      }
    })
    abViewBtns.set(view, btn)
  }

  const abManageBtn = $<HTMLButtonElement>('#ab-manage-btn')
  abManageBtn.prepend(svgIcon('gear', 'ic'))
  abManageBtn.addEventListener('click', () => void openManageActivityMenu())

  const abChangesBadge = $('#ab-changes-badge')
  const abExtensionsBadge = $('#ab-extensions-badge')
  const abBridgeDot = $('#ab-bridge-dot')
  const abUpdateDot = $('#ab-update-dot')

  function syncActivityBar(): void {
    const sbVisible = !isSidebarHidden()
    const currentView = sidebar.tab
    for (const [view, btn] of abViewBtns) {
      const active = sbVisible && currentView === view
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
  }

  sidebar.onTabChange.on(() => syncActivityBar())

  sidebar.onExtensionsBadgeChange.on((count) => {
    if (count > 0) {
      abExtensionsBadge.textContent = count > 99 ? '99+' : String(count)
      abExtensionsBadge.hidden = false
    } else {
      abExtensionsBadge.hidden = true
    }
  })

  function syncBridgeDot(): void {
    const st = integrationStatus
    const active = Boolean(st && (st.claudeClients > 0 || st.claudeBridgePort || st.mcpServerPort))
    abBridgeDot.hidden = !active
    abBridgeDot.classList.toggle('is-live', Boolean(st && st.claudeClients > 0))
  }

  function syncUpdateDot(): void {
    abUpdateDot.hidden = !updateState?.availableVersion
  }

  function runUpdateInstall(): void {
    void api.updates
      .install()
      .then((next) => {
        updateState = next
        syncUpdateDot()
        if (next.status === 'error' && next.error) {
          showToast(t('common.updateFailed'), 'error', { detail: next.error })
        }
      })
      .catch((err) => showToast(t('common.updateFailed'), 'error', { detail: String(err) }))
  }

  function applyUpdateState(next: UpdateState, opts?: { notify?: boolean; force?: boolean }): boolean {
    updateState = next
    syncUpdateDot()
    if (opts?.notify === false) return false
    const notice = describeUpdateNotification(next)
    if (!notice) return false
    if (!opts?.force && notifiedUpdateKey === notice.key) return false
    notifiedUpdateKey = notice.key
    showToast(notice.message, 'info', {
      detail: notice.detail,
      durationMs: 12000,
      action: { label: notice.actionLabel, run: runUpdateInstall }
    })
    return true
  }

  async function openManageActivityMenu(): Promise<void> {
    const rect = abManageBtn.getBoundingClientRect()
    const anchor = { x: Math.round(rect.right + 4), y: Math.round(rect.bottom) }
    const availVer = updateState?.availableVersion
    const updateLabel = availVer
      ? updateState?.canInstall
        ? t('workbench.restartToUpdate', { version: availVer })
        : t('workbench.updateAvailableMenu', { version: availVer })
      : t('workbench.checkForUpdates')

    const items: RichMenuItem[] = [
      {
        id: 'palette',
        label: t('workbench.commandPaletteEllipsis'),
        icon: 'command',
        accel: keymap.keysOf('palette.commands')[0] || 'F1'
      },
      { separator: true },
      {
        id: 'settings',
        label: t('workbench.settings'),
        icon: 'gear',
        accel: keymap.keysOf('settings')[0] || 'Mod+,'
      },
      {
        id: 'extensions',
        label: t('workbench.extensions'),
        icon: 'extensions',
        accel: keymap.keysOf('sidebar.extensions')[0] || 'Mod+Shift+X'
      },
      {
        id: 'keybindings',
        label: t('workbench.keyboardShortcuts'),
        icon: 'keyboard',
        accel: keymap.keysOf('settings.keybindings')[0] || 'Mod+K Mod+S'
      },
      {
        id: 'schemes',
        label: t('workbench.colorSchemes'),
        icon: 'palette'
      },
      {
        id: 'settings-json',
        label: t('workbench.cmd.openSettingsJson'),
        icon: 'json'
      },
      { separator: true },
      {
        id: 'pin-window',
        label: t('workbench.alwaysOnTop'),
        icon: 'pin',
        checked: alwaysOnTop,
        accel: keymap.keysOf('win.pin')[0]
      },
      {
        id: 'updates',
        label: updateLabel,
        icon: 'download'
      }
    ]

    const picked = await popupMenu(items, anchor)
    if (!picked) return
    switch (picked) {
      case 'palette':
        openPalette('>')
        break
      case 'settings':
        void openSettings()
        break
      case 'extensions':
        openSidebarView('extensions', true)
        break
      case 'keybindings':
        void openSettings('keybindings')
        break
      case 'schemes':
        void openSettings('schemes')
        break
      case 'settings-json':
        openSettingsJson()
        break
      case 'pin-window':
        setPinned(!alwaysOnTop, true)
        break
      case 'updates':
        if (updateState?.availableVersion && (updateState.installSupported || updateState.releasePage)) {
          runUpdateInstall()
        } else {
          void api.updates
            .check()
            .then((next) => {
              const notified = applyUpdateState(next, { force: true })
              if (notified) return
              if (next.availableVersion) {
                showToast(t('common.updateAvailable', { version: next.availableVersion }), 'info', {
                  action: { label: t('workbench.cmd.openSettings'), run: () => void openSettings('workbench-window') }
                })
              } else if (next.status === 'error') {
                showToast(t('common.updateCheckFailed'), 'error', { detail: next.error ?? undefined })
              } else {
                showToast(t('common.updateUpToDate', { version: next.currentVersion }), 'info', { durationMs: 2200 })
              }
            })
            .catch((err) => showToast(t('common.updateCheckFailed'), 'error', { detail: String(err) }))
        }
        break
    }
  }

  // Horizontal mouse-wheel scroll & fallback VS Code tab context menu on #term-tabs
  const termTabsHead = $('#term-tabs')
  termTabsHead.addEventListener(
    'wheel',
    (e) => {
      const scroller = termTabsHead.querySelector<HTMLElement>('.tabs') ?? termTabsHead
      if (scroller.scrollWidth <= scroller.clientWidth) return
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault()
        scroller.scrollLeft += e.deltaY
      }
    },
    { passive: false }
  )

  termTabsHead.addEventListener('contextmenu', (e) => {
    if (e.defaultPrevented) return
    const tabEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('.tab')
    if (!tabEl) return
    const allTabEls = [...termTabsHead.querySelectorAll<HTMLElement>('.tab')]
    const idx = allTabEls.indexOf(tabEl)
    if (idx < 0) return

    e.preventDefault()
    e.stopPropagation()
    const total = allTabEls.length
    const items: RichMenuItem[] = [
      { id: 'close', label: t('common.close'), icon: 'close', accel: keymap.keysOf('term.close')[0] },
      { id: 'others', label: t('workbench.closeOthers'), enabled: total > 1 },
      { id: 'right', label: t('workbench.closeToRight'), enabled: idx < total - 1 },
      { separator: true },
      { id: 'split', label: t('terminal.splitRight'), icon: 'splitRight', accel: keymap.keysOf('term.splitH')[0] },
      { id: 'dup', label: t('terminal.duplicateTab'), icon: 'copy' }
    ]
    void showContextMenu(items, { x: e.clientX, y: e.clientY }).then((picked) => {
      if (!picked) return
      if (picked === 'close') {
        terms.select(idx)
        terms.closeActivePaneOrTab()
      } else if (picked === 'others') {
        for (let i = total - 1; i >= 0; i--) {
          if (i === idx) continue
          terms.select(i)
          terms.closeActivePaneOrTab()
        }
      } else if (picked === 'right') {
        for (let i = total - 1; i > idx; i--) {
          terms.select(i)
          terms.closeActivePaneOrTab()
        }
      } else if (picked === 'split') {
        terms.select(idx)
        void terms.split('horizontal')
      } else if (picked === 'dup') {
        terms.select(idx)
        void openTerminalTab(currentCwd(), { profileId: effectiveActiveProfileId() })
      }
    })
  })

  let windowMaximized = false

  function syncMaximizeButton(): void {
    if (isMac) return
    const btn = $('#cap-max')
    const label = windowMaximized ? t('workbench.restore') : t('workbench.maximize')
    btn.title = label
    btn.setAttribute('aria-label', label)
  }

  if (!isMac) {
    $('#caption').hidden = false
    $('#cap-min').addEventListener('click', () => api.win.minimize())
    $('#cap-max').addEventListener('click', () => api.win.toggleMaximize())
    $('#cap-close').addEventListener('click', () => api.win.close())
    api.win.onMaximized((max) => {
      windowMaximized = max
      document.body.classList.toggle('maximized', max)
      syncMaximizeButton()
      $('#cap-max').replaceChildren(captionSvg(max ? 'restore' : 'maximize'))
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
      const extra = dirtyTabs.length > 5 ? `\n• ${t('workbench.moreCount', { count: dirtyTabs.length - 5 })}` : ''
      lines.push(
        dirtyTabs.length > 0
          ? `${t('workbench.unsavedFilesHeader', { count: dirtyTabs.length })}\n${names.join('\n')}${extra}`
          : t('workbench.unsavedFilesGeneric')
      )
    }
    if (hasRunning) {
      const count = runningTabs.length
      lines.push(
        count > 0
          ? t('workbench.runningProcesses', { count })
          : t('workbench.runningProcessGeneric')
      )
    }

    closeConfirmPending = true
    void api
      .confirm(t('workbench.closeWindowTitle'), lines.join('\n\n'), [t('workbench.closeAnyway'), t('common.cancel')])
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
    const activeName = activeP?.name ?? t('terminal.defaultTitle')
    const activeRole =
      api.platform !== 'win32' || activeP?.shellKind === 'wsl'
        ? t('terminal.roleRoot')
        : t('terminal.roleAdmin')
    const showStandard = terms.isActiveElevated() || Boolean(api.sys.isElevated)
    const visibleProfiles = state.profiles.filter((p) => !p.hidden)
    const items: RichMenuItem[] = [
      { header: true, label: t('workbench.shellPrivileges') },
      ...(showStandard
        ? [
            {
              id: 'new-std',
              label: t('workbench.newStandardProfileTab', { profile: activeName }),
              icon: profileIconFor(activeP),
              accel: keymap.keysOf('term.new')[0]
            } satisfies RichMenuItem
          ]
        : []),
      {
        id: 'new',
        label: t('terminal.newAdminProfileTab', { role: activeRole, profile: activeName }),
        icon: 'shield',
        accel: keymap.keysOf('term.newAdmin')[0]
      },
      { id: 'split-h', label: t('workbench.splitAdminProfileRight', { role: activeRole, profile: activeName }), icon: 'splitH' },
      { id: 'split-v', label: t('workbench.splitAdminProfileDown', { role: activeRole, profile: activeName }), icon: 'splitV' }
    ]
    if (visibleProfiles.length > 0) {
      items.push(
        { separator: true },
        {
          header: true,
          label: api.platform === 'win32' ? t('workbench.runAnyShellElevated') : t('workbench.runAnyShellAsRoot')
        }
      )
      for (const p of visibleProfiles) {
        const pRole =
          api.platform !== 'win32' || p.shellKind === 'wsl'
            ? t('terminal.roleRoot')
            : t('terminal.roleAdmin')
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
      { header: true, label: t('workbench.integrationsAndAgents') },
      {
        id: 'toggle-claude',
        label: t('workbench.claudeIdeBridge'),
        icon: 'plug',
        checked: claudeOn,
        hint: integrationStatus?.claudeBridgePort ? `:${integrationStatus.claudeBridgePort}` : t('common.off')
      },
      {
        id: 'toggle-mcp',
        label: t('workbench.mcpServer'),
        icon: 'sparkle',
        checked: mcpOn,
        hint: integrationStatus?.mcpServerPort ? `:${integrationStatus.mcpServerPort}` : t('common.off')
      },
      { separator: true },
      { id: 'copy-snippet', label: t('workbench.copyMcpSnippet'), icon: 'copy' },
      { id: 'sidebar-int', label: t('workbench.showIntegrationsSidebar'), icon: 'integrations' },
      { id: 'settings', label: t('workbench.openIntegrationsSettings'), icon: 'gear' }
    ]
    const picked = await popupMenu(items, anchor)
    if (!picked) return
    if (picked === 'toggle-claude') {
      await api.settings.set(['integrations', 'claudeIdeBridge'], !claudeOn)
      showToast(!claudeOn ? t('workbench.claudeBridgeEnabled') : t('workbench.claudeBridgeDisabled'), 'info', { durationMs: 2000 })
    } else if (picked === 'toggle-mcp') {
      await api.settings.set(['integrations', 'mcpServer'], !mcpOn)
      showToast(!mcpOn ? t('workbench.mcpServerEnabled') : t('workbench.mcpServerDisabled'), 'info', { durationMs: 2000 })
    } else if (picked === 'copy-snippet') {
      try {
        const snippets = await api.integrations.snippets()
        const first = snippets[0]
        if (first?.snippet) {
          api.clipboard.write(first.snippet)
          showToast(t('workbench.copiedSnippet', { label: first.label }), 'success', { durationMs: 2200 })
        } else {
          showToast(t('workbench.noMcpSnippet'), 'warn', { detail: t('workbench.enableMcpFirst') })
        }
      } catch (err) {
        showToast(t('workbench.fetchMcpSnippetFailed'), 'error', { detail: String(err) })
      }
    } else if (picked === 'sidebar-int') {
      openSidebarView('integrations', false)
    } else if (picked === 'settings') {
      void openSettings('integrations-mirrors')
    }
  }

  async function openPacksMenu(anchorEl?: HTMLElement): Promise<void> {
    const anchor = anchorEl ? anchorFromElement(anchorEl, { preferAbove: true, align: 'right' }) : undefined
    const installed = lastPacks.filter((p) => p.installed)
    const items: RichMenuItem[] = []
    if (installed.length > 0) {
      items.push({ header: true, label: t('workbench.installedExtensionsHeader', { count: installed.length }) })
      for (const p of installed) {
        let hint = p.installedVersion ?? p.manifest.version
        if (!p.healthy) hint = t('workbench.needsRepair')
        else if (p.updateAvailable) hint = t('common.update')
        else if (typeof p.installedSizeBytes === 'number' && p.installedSizeBytes > 0) {
          hint = formatBytes(p.installedSizeBytes)
        }
        items.push({
          id: `pack:${p.manifest.id}`,
          label: p.manifest.name,
          icon: !p.healthy ? 'warning' : 'extensions',
          checked: p.healthy,
          hint
        })
      }
      items.push({ separator: true })
    }
    items.push({ id: 'manage', label: t('workbench.showExtensionsEllipsis'), icon: 'extensions' })

    const picked = await popupMenu(items, anchor)
    if (!picked) return
    if (picked.startsWith('pack:')) void openSettings(picked)
    else openSidebarView('extensions', true)
  }

  function syncShortcutLabels(): void {
    const quickOpenKey = keymap.keysOf('palette.files')[0]
    const kbd = $('#search-kbd')
    kbd.textContent = quickOpenKey ? formatKey(quickOpenKey) : ''
    kbd.hidden = !quickOpenKey
    const goToFile = t('workbench.goToFile')
    $('#search-button').title = quickOpenKey
      ? t('workbench.tooltipWithShortcut', { label: goToFile, key: formatKey(quickOpenKey) })
      : goToFile

    const openFolderKey = keymap.keysOf('folder.open')[0]
    const openFolderTip = openFolderKey
      ? `\n${t('workbench.tooltipWithShortcut', { label: t('workbench.openFolder'), key: formatKey(openFolderKey) })}`
      : ''
    $('#ws-button').title = `${root ? toOsPath(root) : t('workbench.workspace')}${openFolderTip}`

    const sbKey = keymap.keysOf('tree.toggle')[0]
    const toggleSidebarLabel = t('workbench.toggleSidebar')
    $('#sidebar-toggle').title = sbKey
      ? t('workbench.tooltipWithShortcut', { label: toggleSidebarLabel, key: formatKey(sbKey) })
      : toggleSidebarLabel
    $('#sidebar-toggle').setAttribute('aria-label', toggleSidebarLabel)
    $('#terminal-toggle').title = t('workbench.toggleTerminal')
    $('#terminal-toggle').setAttribute('aria-label', t('workbench.toggleTerminal'))
    $('#editor-toggle').title = t('workbench.toggleEditor')
    $('#editor-toggle').setAttribute('aria-label', t('workbench.toggleEditor'))

    for (const [view, btn] of abViewBtns) {
      const meta = AB_VIEW_META[view]
      const label = t(meta.labelKey)
      const k = meta.actionId ? keymap.keysOf(meta.actionId)[0] : undefined
      btn.title = k ? t('workbench.tooltipWithShortcut', { label, key: formatKey(k) }) : label
      btn.setAttribute('aria-label', label)
    }

    const upKey = keymap.keysOf('tree.up')[0]
    const parentLabel = t('explorer.parentFolder')
    $('#tree-up').title = upKey
      ? t('workbench.tooltipWithShortcut', { label: parentLabel, key: formatKey(upKey) })
      : parentLabel
    $('#tree-up').setAttribute('aria-label', parentLabel)
    syncTreeCdButton()
  }

  function syncTreeCdButton(): void {
    const cdBtn = $<HTMLButtonElement>('#tree-cd')
    const atRoot = !!root && terms.isActiveIntegratedAt(root)
    cdBtn.disabled = !root || atRoot
    const goLabel = t('explorer.goToFolderInTerminal')
    if (!root) {
      cdBtn.title = goLabel
    } else if (atRoot) {
      cdBtn.title = t('workbench.terminalAlreadyInFolder')
    } else {
      const cdKey = keymap.keysOf('tree.cdRoot')[0]
      cdBtn.title = cdKey ? t('workbench.tooltipWithShortcut', { label: goLabel, key: formatKey(cdKey) }) : goLabel
    }
    cdBtn.setAttribute('aria-label', goLabel)
  }

  function cdToDisplayedFolder(): void {
    if (!root) return
    ensureTerminalVisible()
    void terms.cd(root)
  }

  // ---- Layout Engine (Workspace / Terminal / Reader + Pane Toggles) ----

  function isSidebarHidden(): boolean {
    const stored = prefs.sidebarHiddenByMode[layoutMode]
    if (typeof stored === 'boolean') return stored
    return layoutMode === 'terminal'
  }

  function setSidebarHidden(hidden: boolean): void {
    prefs.sidebarHiddenByMode[layoutMode] = hidden
    applyLayoutStyles()
    savePrefs()
    requestAnimationFrame(() => terms.fit())
  }

  function syncEditorStatusVisibility(): void {
    const show = layoutMode === 'reader' || (layoutMode === 'workspace' && editor.visible)
    statusBar.setEditorVisible(show)
  }

  function clampStoredEditorWidth(desired: number): number {
    const layoutEl = $('#layout')
    const totalW = layoutEl.getBoundingClientRect().width
    if (totalW <= 0) return desired
    const abW = $('#activitybar')?.getBoundingClientRect().width || 52
    const sbHidden = isSidebarHidden()
    const sbW = sbHidden ? 0 : (prefs.sidebarByMode[layoutMode] ?? 272)
    const minTermW = 220
    const maxEditor = Math.max(260, totalW - abW - sbW - minTermW - 4)
    return Math.max(260, Math.min(desired, maxEditor))
  }

  function applyLayoutStyles(): void {
    const body = document.body
    body.dataset.layout = layoutMode

    const sbHidden = isSidebarHidden()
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

    const termVisible = layoutMode !== 'reader'
    const edVisible = layoutMode === 'reader' || (layoutMode === 'workspace' && editor.visible)

    $('#sidebar-toggle').setAttribute('aria-pressed', String(!sbHidden))
    $('#terminal-toggle').setAttribute('aria-pressed', String(termVisible))
    $('#editor-toggle').setAttribute('aria-pressed', String(edVisible))
    $('#follow-button').setAttribute('aria-pressed', String(follow))

    syncActivityBar()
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
      if (!editor.visible) editor.reopen()
      editor.focus()
    }
  }

  function toggleSidebar(): void {
    setSidebarHidden(!isSidebarHidden())
  }

  function toggleTerminalPanel(): void {
    if (layoutMode === 'reader') {
      setLayout('workspace')
      return
    }
    if (!editor.visible) {
      editor.reopen()
    }
    setLayout('reader')
  }

  function toggleEditorPanel(): void {
    const edVisible = layoutMode === 'reader' || (layoutMode === 'workspace' && editor.visible)
    if (edVisible) {
      hideEditorPanel()
      applyLayoutStyles()
      return
    }
    if (layoutMode === 'terminal') {
      setLayout('workspace')
    }
    editor.reopen()
    applyLayoutStyles()
    editor.focus()
  }

  function openSidebarView(view: SidebarTab, focusView = true): void {
    prefs.sidebarHiddenByMode[layoutMode] = false
    sidebar.setTab(view)
    applyLayoutStyles()
    savePrefs()
    requestAnimationFrame(() => terms.fit())
    if (!focusView) return
    if (view === 'files') tree.focus()
    else if (view === 'search') sidebar.searchView.focus()
    else if (view === 'history') sidebar.historyView.focus()
    else if (view === 'extensions') sidebar.extensionsView.focus()
  }

  function setPinned(next: boolean, persistSetting = false): void {
    alwaysOnTop = next
    applyLayoutStyles()
    void api.win.setAlwaysOnTop(next).catch((err) => {
      showToast(t('workbench.pinFailed'), 'error', { detail: String(err) })
    })
    if (persistSetting) void api.settings.set(['window', 'alwaysOnTop'], next)
  }

  window.addEventListener('resize', () => {
    if (layoutMode === 'workspace' && typeof prefs.editorByMode.workspace === 'number') {
      applyLayoutStyles()
    }
  })

  // Draggable sashes (accounting for 44px #activitybar on the left)
  for (const sash of document.querySelectorAll<HTMLElement>('.sash')) {
    sash.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      try {
        sash.setPointerCapture(e.pointerId)
      } catch {
        // Ignore synthetic pointer capture error.
      }
      sash.classList.add('dragging')
      const which = sash.dataset.sash
      const rect = $('#layout').getBoundingClientRect()
      const abW = $('#activitybar')?.getBoundingClientRect().width || 52
      let ended = false

      const move = (ev: PointerEvent): void => {
        if (ended) return
        if (which === 'sidebar') {
          const sidebarLeft = rect.left + abW
          const reserveRight = layoutMode === 'workspace' && editor.visible ? 260 + 220 : 220
          const maxSidebar = Math.max(185, Math.min((rect.width - abW) * 0.5, rect.width - abW - reserveRight))
          const w = Math.max(185, Math.min(ev.clientX - sidebarLeft, maxSidebar))
          prefs.sidebarByMode[layoutMode] = Math.round(w)
        } else {
          const sbHidden = document.body.classList.contains('no-sidebar')
          const sidebarActualW = sbHidden ? 0 : $('#sidebar').getBoundingClientRect().width
          const minTermW = 220
          const maxEditor = Math.max(260, rect.width - abW - sidebarActualW - minTermW - 4)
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
    abChangesBadge.hidden = true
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

  function syncGitBadges(count: number): void {
    statusBar.setGit(lastGit, count)
    if (count > 0) {
      abChangesBadge.textContent = count > 99 ? '99+' : String(count)
      abChangesBadge.hidden = false
    } else {
      abChangesBadge.hidden = true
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
      syncGitBadges(sidebar.changeCount)
    } catch {
      if (!samePath(targetRoot, root)) return
      lastGit = null
      sidebar.setGit(null)
      syncGitBadges(sidebar.changeCount)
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
        if (!tab.path || tab.languageId === 'diff' || isVirtualUri(tab.path)) return
        const r = await api.fs.read(tab.path).catch(() => null)
        if (r?.text != null) {
          await api.fs.captureBaseline(tab.path, r.text).catch(() => {})
        }
      })
    )
  }

  async function openFileInApp(
    path: string,
    opts: OpenOptions & { focus?: boolean; preserveFocus?: boolean } = {}
  ): Promise<void> {
    if (layoutMode === 'terminal') setLayout('workspace')
    await editor.open(path, opts)
    applyLayoutStyles()
    if (opts.focus !== false && !opts.preserveFocus) editor.focus()
  }

  async function openDiffInApp(req: OpenDiffRequest & { focus?: boolean }): Promise<void> {
    if (layoutMode === 'terminal') setLayout('workspace')
    await editor.openDiff(req)
    applyLayoutStyles()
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
      showToast(t('workbench.openInIdeFailed'), 'error', { detail: String(err) })
    }
  }

  async function openInDefaultIde(filePath?: string, line?: number, col?: number): Promise<void> {
    const ides = await ensureDetectedIdes()
    const ide = resolveDefaultIde(ides)
    const activePath = editor.activePath && !isVirtualUri(editor.activePath) ? editor.activePath : null
    const target = filePath ?? activePath ?? root
    if (!target) return
    if (!ide && state.effective.integrations.defaultIde !== 'custom') {
      showToast(t('workbench.noIdeDetected'), 'warn', {
        detail: t('workbench.configureCustomIdeHint'),
        action: { label: t('workbench.cmd.openSettings'), run: () => void openSettings('integrations-mirrors') }
      })
      return
    }
    await openPathInIde(ide?.id ?? 'custom', target, line, col)
  }

  async function sendSelectionToAgentOrTerminal(preformattedRef?: string): Promise<void> {
    const sel = editor.activeSelection
    const rawPath = sel?.filePath ?? editor.activePath
    const filePath = rawPath && !isVirtualUri(rawPath) ? rawPath : null
    const hasCustomAnchor = !!preformattedRef && /#(?!L\d+(?:-\d+)?$).+/.test(preformattedRef)

    if (filePath && integrationStatus && integrationStatus.claudeClients > 0) {
      try {
        const sent = await api.integrations.sendAtMention(
          filePath,
          !hasCustomAnchor && sel && !sel.isEmpty ? sel.startLine : undefined,
          !hasCustomAnchor && sel && !sel.isEmpty ? sel.endLine : undefined
        )
        if (sent) {
          showToast(t('workbench.sentMentionToClaude'), 'success', {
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

  api.win.onSettingsNavigate?.((page) => {
    void openSettings(page?.trim() || undefined)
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
    if (sidebar.tab === 'history' && !isSidebarHidden()) {
      void sidebar.historyView.refresh()
    }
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
    syncGitBadges(count)
  })

  tree.open.on(({ path, pin, preserveFocus }) => void openFileInApp(path, { pin, preserveFocus }))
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
  tree.dropOnTerminal.on(({ path, paths, x, y }) => {
    const list = paths?.length ? paths : [path]
    if (!terms.handleOsDrop(list, x, y)) {
      for (const p of list) terms.sendPath(p)
    }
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
    applyLayoutStyles()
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
    if (active?.path && !isVirtualUri(active.path) && root && relative(root, active.path) != null) {
      void tree.reveal(active.path, false)
    }
  })

  editor.onFormatChange.on((info) => {
    statusBar.setEditorFormat(
      info
        ? {
            eol: info.eol,
            encodingLabel: info.encodingLabel,
            canChangeEol: info.canChangeEol,
            canChangeEncoding: info.canReopenWithEncoding || info.canSaveWithEncoding
          }
        : null
    )
  })

  // Listen for mode-dispatched Encoding & EOL events (e.g. from Code mode or More menu)
  window.addEventListener('byndery:change-encoding', (e) => {
    e.preventDefault()
    void openEncodingPicker('choose')
  })

  window.addEventListener('byndery:change-eol', (e) => {
    e.preventDefault()
    void openEolPicker()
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

  interface ExternalTreeDropHost {
    handleExternalDragOver?: (x: number, y: number) => boolean
    clearExternalDrag?: () => void
    handleExternalDrop?: (paths: string[], x: number, y: number) => boolean
  }
  const treeDropHost = tree as unknown as ExternalTreeDropHost

  api.win.onDragDrop((ev) => {
    const termHost = $('#term-host')
    const editorEl = $('#editor')
    if (ev.type === 'enter' || ev.type === 'over') {
      const overTree = Boolean(treeDropHost.handleExternalDragOver?.(ev.x, ev.y))
      if (overTree) {
        termHost.classList.remove('drop-target')
        editorEl.classList.remove('drop-target')
        return
      }
      treeDropHost.clearExternalDrag?.()
      const stack = document.elementsFromPoint(ev.x, ev.y)
      const overTerm = stack.some((el) => el instanceof HTMLElement && el.id === 'term-host')
      const overEditor =
        !overTerm && !editorEl.hidden && stack.some((el) => el instanceof HTMLElement && el.id === 'editor')
      termHost.classList.toggle('drop-target', overTerm)
      editorEl.classList.toggle('drop-target', overEditor)
      return
    }
    treeDropHost.clearExternalDrag?.()
    termHost.classList.remove('drop-target')
    editorEl.classList.remove('drop-target')
    if (ev.type !== 'drop' || !ev.paths.length) return

    if (treeDropHost.handleExternalDrop?.(ev.paths, ev.x, ev.y)) return
    if (terms.handleOsDrop(ev.paths, ev.x, ev.y)) return

    const normalizedPaths = ev.paths.map((raw) => normalize(raw))
    const stack = document.elementsFromPoint(ev.x, ev.y)
    const richSelector = '.md-root, .pdf-root'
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
    sidebar.setIntegrationStatus(st, detectedIdes)
    syncBridgeDot()
  })

  api.updates.onChange((u) => {
    applyUpdateState(u)
  })

  window.addEventListener('byndery:open-settings', (ev) => {
    const page = (ev as CustomEvent<{ page?: string }>).detail?.page
    void openSettings(page)
  })

  window.addEventListener('byndery:run-command', (ev) => {
    const detail = (ev as CustomEvent<{ command?: string; run?: boolean }>).detail
    const cmd = detail?.command
    if (!cmd) return
    ensureTerminalVisible()
    terms.clearPromptLine()
    if (detail.run !== false) {
      sendTerminalCommand(cmd)
    } else {
      terms.insert(cmd)
      terms.focus()
    }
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
          // Font file unavailable.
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
      sidebar.setPacks(packs)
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
    showToast(t('workbench.surfaceOpacity', { percent: formatPercent(next) }), 'info', { durationMs: 1400 })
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

    void applyLanguagePref(next.effective.general.language)

    if (!windowProfileLocked) {
      windowProfileId = resolveInitialProfileId(next)
      windowProfileLocked = true
    }

    suppressThemeEffects = true
    try {
      applyAppAppearance(next.effective)
      if (next.effective.general.uiFont !== 'mono' && next.effective.general.uiFont !== 'custom') {
        document.documentElement.style.removeProperty('--font-ui')
      }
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
    sidebar.syncSettings()
    syncWindowTitle()
    syncShortcutLabels()
    applyZoom()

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
      if (inTree || isSidebarHidden()) editor.focus()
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
    openSidebarView('files', true)
  }

  function openNewEditorNote(): void {
    if (layoutMode === 'terminal') setLayout('workspace')
    void editor.newUntitled()
    applyLayoutStyles()
  }

  function reopenClosedOrEditorPanel(): void {
    if (layoutMode === 'terminal') setLayout('workspace')
    void editor.reopenClosedEditor().then((reopened) => {
      if (!reopened) {
        editor.reopen()
        editor.focus()
      }
      applyLayoutStyles()
    })
  }

  function hideEditorPanel(): void {
    if (layoutMode === 'reader') {
      setLayout('workspace')
      editor.hide()
      applyLayoutStyles()
      return
    }
    editor.hide()
    applyLayoutStyles()
  }

  function openPalette(prefix = ''): void {
    historyPanel.close(false)
    palette.show(prefix)
  }

  async function openEncodingPicker(step: 'choose' | 'reopen' | 'save' = 'choose'): Promise<void> {
    const info = editor.getActiveFormatInfo()
    if (!info) {
      showToast(t('workbench.encodingNoFile'), 'info', { durationMs: 2000 })
      return
    }
    historyPanel.close(false)

    let action: 'reopen' | 'save' | null = step === 'choose' ? null : step
    if (step === 'choose') {
      action = await palette.pick<'reopen' | 'save'>({
        title: t('workbench.changeEncodingTitle', { file: info.title }),
        subtitle: t('workbench.currentValue', { value: info.encodingLabel }),
        placeholder: t('workbench.encodingActionPlaceholder'),
        items: [
          {
            id: 'reopen',
            label: t('workbench.cmd.reopenWithEncoding'),
            description: info.canReopenWithEncoding
              ? t('workbench.reopenEncodingDesc')
              : t('workbench.reopenEncodingUntitledDesc'),
            icon: 'refresh',
            disabled: !info.canReopenWithEncoding,
            active: info.canReopenWithEncoding
          },
          {
            id: 'save',
            label: t('workbench.cmd.saveWithEncoding'),
            description: info.canSaveWithEncoding
              ? t('workbench.saveEncodingDesc')
              : t('workbench.saveEncodingReadOnlyDesc'),
            icon: 'encoding',
            disabled: !info.canSaveWithEncoding,
            active: !info.canReopenWithEncoding && info.canSaveWithEncoding
          }
        ]
      })
    }
    if (!action) return
    if (action === 'reopen' && !info.canReopenWithEncoding) {
      showToast(t('workbench.reopenEncodingUntitledToast'), 'info', { durationMs: 2000 })
      return
    }
    if (action === 'save' && !info.canSaveWithEncoding) {
      showToast(t('workbench.editorReadOnlyToast'), 'info', { durationMs: 2000 })
      return
    }

    const picked = await palette.pick<string>({
      title:
        action === 'reopen'
          ? t('workbench.reopenEncodingTitle', { file: info.title })
          : t('workbench.saveEncodingTitle', { file: info.title }),
      subtitle: t('workbench.currentValue', { value: info.encodingLabel }),
      placeholder:
        action === 'reopen'
          ? t('workbench.reopenEncodingPlaceholder')
          : t('workbench.saveEncodingPlaceholder'),
      items: TEXT_ENCODINGS.map((enc) => ({
        id: enc.id,
        label: enc.label,
        description: enc.description,
        keywords: [enc.id, enc.shortLabel, ...(enc.aliases ?? [])],
        icon: 'encoding',
        badge: enc.id === info.encodingId ? t('common.current') : undefined,
        active: enc.id === info.encodingId
      }))
    })
    if (!picked) return

    if (action === 'reopen') {
      await editor.reopenWithEncoding(picked)
    } else {
      await editor.saveWithEncoding(picked)
    }
  }

  async function openEolPicker(): Promise<void> {
    const info = editor.getActiveFormatInfo()
    if (!info || !info.canChangeEol) {
      showToast(t('workbench.eolNoFile'), 'info', { durationMs: 2000 })
      return
    }
    historyPanel.close(false)

    const currentLabel = info.eol === '\r\n' ? 'CRLF' : 'LF'
    const picked = await palette.pick<'\n' | '\r\n'>({
      title: t('workbench.eolTitle', { file: info.title }),
      subtitle: t('workbench.currentValue', { value: currentLabel }),
      placeholder: t('workbench.eolPlaceholder'),
      items: [
        {
          id: '\n',
          label: 'LF',
          description: t('workbench.eolLfDesc'),
          keywords: ['unix', 'linux', 'mac', 'lf', '\\n'],
          badge: info.eol === '\n' ? t('common.current') : undefined,
          active: info.eol === '\n'
        },
        {
          id: '\r\n',
          label: 'CRLF',
          description: t('workbench.eolCrlfDesc'),
          keywords: ['windows', 'dos', 'crlf', '\\r\\n'],
          badge: info.eol === '\r\n' ? t('common.current') : undefined,
          active: info.eol === '\r\n'
        }
      ]
    })
    if (!picked) return
    editor.setActiveEol(picked)
  }

  function openHistoryModal(): void {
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
    settings: () => void openSettings(),
    'settings.keybindings': () => void openSettings('keybindings'),
    'settings.schemes': () => void openSettings('schemes'),
    'settings.json': openSettingsJson,
    history: () => openSidebarView('history', true),
    'history.modal': openHistoryModal,
    'folder.open': () => void openFolder(),
    'win.newWindow': () => void api.win.newWindow({ profileId: effectiveActiveProfileId(), cwd: currentCwd() }),
    'win.pin': () => setPinned(!alwaysOnTop, true),
    'win.openInIde': () => void openInDefaultIde(),
    'layout.workspace': () => setLayout('workspace'),
    'layout.terminal': () => setLayout('terminal'),
    'layout.reader': () => setLayout('reader'),
    'layout.toggleTerminal': toggleTerminalPanel,
    'layout.toggleEditor': toggleEditorPanel,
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
    'sidebar.search': () => openSidebarView('search', true),
    'sidebar.changes': () => openSidebarView('changes', false),
    'sidebar.extensions': () => openSidebarView('extensions', true),
    'sidebar.integrations': () => openSidebarView('integrations', false),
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
    'editor.closeOthers': () => void editor.closeOthers(),
    'editor.closeRight': () => void editor.closeToRight(),
    'editor.closeSaved': () => void editor.closeSaved(),
    'editor.closeAll': () => void editor.closeAll(),
    'editor.keepOpen': () => editor.keepOpen(),
    'editor.togglePin': () => editor.togglePinEditor(),
    'editor.mruNext': () => editor.cycleMru(1),
    'editor.mruPrev': () => editor.cycleMru(-1),
    'editor.next': () => editor.next(),
    'editor.prev': () => editor.prev(),
    'editor.reopen': reopenClosedOrEditorPanel,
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
      if (!editor.activePath || isVirtualUri(editor.activePath)) return
      focusFileTree()
      void tree.reveal(editor.activePath, true)
    },
    'editor.revealOs': () => {
      if (editor.activePath && !isVirtualUri(editor.activePath)) api.fs.reveal(editor.activePath)
    },
    'editor.copyPath': () => {
      if (!editor.activePath || isVirtualUri(editor.activePath)) return
      const osPath = toOsPath(editor.activePath)
      api.clipboard.write(osPath)
      showToast(t('workbench.copiedPath', { path: osPath }), 'info', { durationMs: 2200 })
    },
    'editor.changeEncoding': () => void openEncodingPicker('choose'),
    'editor.reopenWithEncoding': () => void openEncodingPicker('reopen'),
    'editor.saveWithEncoding': () => void openEncodingPicker('save'),
    'editor.changeEol': () => void openEolPicker(),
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

  function defineWorkspaceKeymap(): void {
    const actions: Action[] = buildAppActionDescriptors().map((d) => ({
      ...d,
      run: actionRunners[d.id] ?? (() => {})
    }))
    keymap.define(actions)
  }

  defineWorkspaceKeymap()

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
        category: mc.category ?? t('workbench.cat.editor'),
        key: mc.shortcut,
        icon: 'sparkle',
        run: mc.run
      })
    }

    const activeFile = editor.activePath && !isVirtualUri(editor.activePath) ? editor.activePath : null
    for (const ide of detectedIdes.filter((i) => i.available)) {
      cmds.push({
        id: `ide:${ide.id}`,
        label: activeFile
          ? t('workbench.cmd.openFileInIde', { ide: ide.name })
          : t('workbench.cmd.openWorkspaceInIde', { ide: ide.name }),
        category: t('workbench.cat.ide'),
        icon: 'externalLink',
        run: () => void openPathInIde(ide.id, activeFile ?? root, editor.activeSelection?.startLine)
      })
    }

    for (const profile of state.profiles.filter((p) => !p.hidden)) {
      const pRole =
        api.platform !== 'win32' || profile.shellKind === 'wsl'
          ? t('terminal.roleRoot')
          : t('terminal.roleAdmin')
      cmds.push({
        id: `profile-tab:${profile.id}`,
        label: t('terminal.newProfileTab', { profile: profile.name }),
        category: t('workbench.cat.terminal'),
        icon: profileIconFor(profile),
        run: () => void openTerminalTab(currentCwd(), { profileId: profile.id, elevated: false })
      })
      cmds.push({
        id: `profile-admin:${profile.id}`,
        label: t('terminal.newAdminProfileTab', { role: pRole, profile: profile.name }),
        category: t('workbench.cat.terminal'),
        icon: 'shield',
        run: () => openAdminTerminal(currentCwd(), profile.id)
      })
      cmds.push({
        id: `profile-window:${profile.id}`,
        label: t('workbench.cmd.newWindowWithProfile', { profile: profile.name }),
        category: t('workbench.cat.profile'),
        icon: profileIconFor(profile),
        run: () => void api.win.newWindow({ profileId: profile.id, cwd: currentCwd() })
      })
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
      openFile: (rel, opts) =>
        void openFileInApp(join(root, rel), {
          pin: true,
          preserveFocus: opts?.background
        }),
      gotoLine: (n) => {
        if (layoutMode === 'terminal') setLayout('workspace')
        editor.goto(n)
        editor.focus()
      },
      hasActiveEditor: () =>
        (!!editor.activePath && !isVirtualUri(editor.activePath)) || editor.getOpenTabs().length > 0,
      symbols: (q) => api.symbols.lookupDefinitions(root, q, editor.activePath ?? undefined, 80),
      openSymbol: (sym, opts) =>
        void openFileInApp(sym.path, {
          line: sym.line,
          col: sym.col,
          pin: true,
          preserveFocus: opts?.background
        }),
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
      openPath: (path, line, opts) => {
        void api.fs.stat(path).then(async (st) => {
          if (!st) {
            showToast(t('workbench.pathNotFound'), 'warn', { detail: toOsPath(path) })
            return
          }
          if (!st.dir) {
            await openFileInApp(path, {
              pin: true,
              line,
              preserveFocus: opts?.background
            })
            return
          }
          if (relative(root, path) != null) await tree.reveal(path).then(() => tree.toggle(path, true))
          else await navigate(path)
        })
      }
    }
  )

  // Capture-phase keyboard router supporting single chords & 2-chord VS Code sequences (Mod+K ...)
  let pendingChordPrefix: string | null = null
  let pendingChordTimer = 0

  function clearPendingChord(): void {
    if (pendingChordTimer) {
      window.clearTimeout(pendingChordTimer)
      pendingChordTimer = 0
    }
    pendingChordPrefix = null
    statusBar.setChordHint(null)
  }

  window.addEventListener(
    'keydown',
    (e) => {
      const active = document.activeElement as HTMLElement | null
      const scope = focusScope()

      // Handle second key of an active 2-chord sequence (e.g. Mod+K Enter / Mod+K Shift+Enter / Mod+K U / Mod+K Mod+W / Mod+K Mod+S)
      if (pendingChordPrefix) {
        if (e.key === 'Escape') {
          clearPendingChord()
          e.preventDefault()
          e.stopPropagation()
          return
        }
        const second = chordOf(e)
        if (!second) return
        const prefix = pendingChordPrefix
        clearPendingChord()
        const seqAction =
          keymap.matchSequence(`${prefix} ${second}`, scope) ??
          (prefix === 'Mod+K' && second === 'Mod+K' ? keymap.all().find((a) => a.id === 'history') ?? null : null)
        e.preventDefault()
        e.stopPropagation()
        seqAction?.run()
        return
      }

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

      const chord = chordOf(e)
      if (!chord) return

      // Let Markdown and Workbook surfaces handle their own Mod+B / Mod+K / Mod+0 shortcuts
      if (scope === 'editor') {
        if (
          (chord === 'Mod+B' || chord === 'Mod+K') &&
          active?.closest('.md-root .cm-content, .md-root .cm-editor, .wb-root')
        ) {
          return
        }
        if (chord === 'Mod+0' && active?.closest('.md-root .cm-content, .md-root .cm-editor')) {
          return
        }
      }

      // Enter 2-chord wait mode when chord is a multi-chord prefix (e.g. Mod+K)
      if (keymap.isChordPrefix(chord, scope)) {
        e.preventDefault()
        e.stopPropagation()
        pendingChordPrefix = chord
        statusBar.setChordHint(t('workbench.chordWaiting', { chord: formatKey(chord) }))
        const fallback = keymap.matchSequence(chord, scope)
        pendingChordTimer = window.setTimeout(
          () => {
            clearPendingChord()
            fallback?.run()
          },
          fallback ? 650 : 2500
        )
        return
      }

      const action = keymap.matchSequence(chord, scope)
      if (!action) return

      if (scope === 'editor') {
        const userOverridden = state.effective.keys[action.id]?.some((k) => normalizeChord(k) === chord)
        if (!userOverridden && action.id === 'editor.find' && active?.closest('.cm-content, .cm-editor')) {
          return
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
  $('#sidebar-toggle').addEventListener('click', () => toggleSidebar())
  $('#terminal-toggle').addEventListener('click', () => toggleTerminalPanel())
  $('#editor-toggle').addEventListener('click', () => toggleEditorPanel())
  $('#follow-button').addEventListener('click', toggleFollow)
  $('#tree-cd').addEventListener('click', cdToDisplayedFolder)
  $('#tree-up').addEventListener('click', () => void goUp())
  $('#sidebar').addEventListener('mouseup', (e) => {
    if (e.button === 3) goBack()
    if (e.button === 4) goForward()
  })

  window.addEventListener('beforeunload', () => {
    clearPendingChord()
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

  // Live UI locale refresh (updates keymap, tooltips, titles, sidebar heading without disposing PTYs)
  onUiLocaleChange(() => {
    defineWorkspaceKeymap()
    $('#sidebar-title').textContent = t(AB_VIEW_META[sidebar.tab].labelKey)
    syncShortcutLabels()
    syncMaximizeButton()
    syncWindowTitle()
    if (pendingChordPrefix) {
      statusBar.setChordHint(t('workbench.chordWaiting', { chord: formatKey(pendingChordPrefix) }))
    }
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
      await applyLanguagePref(initialSettings.effective.general.language)
      applySettings(initialSettings)

      const bootLayout = normalizeLayoutMode(
        api.sys.layout ?? (api.sys.handoff ? 'terminal' : state.effective.general.defaultLayout || 'workspace')
      )
      setLayout(bootLayout, { autoOpenTerminal: false })

      signalReady()

      const initialWs = await api.workspace.initial()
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

      // Background metadata hydration
      void api.integrations
        .status()
        .then((st) => {
          integrationStatus = st
          if (st.detectedIdes?.length) detectedIdes = st.detectedIdes
          statusBar.setIntegrationStatus(st)
          sidebar.setIntegrationStatus(st, detectedIdes)
          syncBridgeDot()
        })
        .catch(() => {})

      void api.updates
        .get()
        .then((u) => {
          applyUpdateState(u, { notify: false })
        })
        .catch(() => {})

      void refreshPacksAndFonts()
      void ensureDetectedIdes()
    } catch (err) {
      showToast(t('workbench.startupWarning'), 'error', { detail: String(err) })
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
    openSidebarView,
    openWorkbenchTab: openWorkbenchTabInApp,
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
