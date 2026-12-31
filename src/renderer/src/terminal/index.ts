// TerminalArea: multi-shell multi-tab + binary-tree split-pane terminal workspace
// with floating search bar, OSC 9;4 progress ring & taskbar sync, attention
// indicators, minimum split-pane size guards, and a unified shell profile picker.

import type { MenuItem, TermInfo } from '../../../shared/api'
import { onUiLocaleChange, t } from '../../../shared/i18n/index.ts'
import type { Profile, SettingsState } from '../../../shared/settings'
import { normalize, shellQuote, toDialect } from '../../../shared/paths'
import { api, Emitter, h, isMac } from '../bridge'
import { profileIconFor, svgIcon } from '../icons'
import { isDark, onThemeChange } from '../theme'
import { showToast } from '../toast'
import { parseUriListPaths } from '../tree-dnd-model'
import {
  MIN_PANE_HEIGHT,
  MIN_PANE_WIDTH,
  computePaneSize,
  countLeaves,
  createLeaf,
  findNeighborPane,
  listLeafIds,
  removeLeaf,
  renderSplitTree,
  replaceLeaf,
  splitLeaf,
  syncZoomClasses,
  updateRatio,
  type FocusDirection,
  type PaneNode,
  type SplitDirection
} from './split-tree'
import {
  TerminalPane,
  clearTerminalFontCache,
  evictHiddenWebglContexts,
  type PaneHostCallbacks,
  type PaneNotification,
  type PaneProgress,
  type PaneStatus
} from './pane'
import { TerminalSearchBar } from './search-bar'
import './terminal.css'

function toOsPath(p: string): string {
  return api.platform === 'win32' ? p.replace(/\//g, '\\') : p
}

export type { FocusDirection, PaneNode, SplitDirection } from './split-tree'
export type { PaneNotification, PaneProgress, PaneStatus } from './pane'

interface TerminalTab {
  id: string
  tabEl: HTMLDivElement
  viewEl: HTMLDivElement
  tree: PaneNode
  panes: Map<string, TerminalPane>
  activePaneId: string
  zoomed: boolean
  attentionUnread: boolean
}

let nextTabSeq = 1

export class TerminalArea {
  readonly onOpen = new Emitter<{ path: string; line?: number; col?: number }>()
  readonly onOpenInIde = new Emitter<{ path: string; line?: number; col?: number }>()
  readonly onCwd = new Emitter<string>()
  readonly onProfileChange = new Emitter<string>()
  readonly onActivity = new Emitter<void>()
  readonly onCommandFinished = new Emitter<void>()
  readonly onAttention = new Emitter<{
    tabId: string
    title: string
    body: string
    level: 'info' | 'attention' | 'error'
  }>()

  /** Optional per-window font size delta (points added to profile fontSize). */
  zoom = 0

  private tabs: TerminalTab[] = []
  private activeTab: TerminalTab | null = null
  private byTermId = new Map<number, { tab: TerminalTab; pane: TerminalPane }>()
  private earlyExits = new Map<number, number>()
  private lastEmittedProfileId = ''
  private windowFocused = true
  private disposed = false

  private tabStripEl: HTMLDivElement
  private newBtn: HTMLButtonElement
  private profileMenuBtn: HTMLButtonElement
  private splitHBtn: HTMLButtonElement
  private splitVBtn: HTMLButtonElement
  private searchBtn: HTMLButtonElement
  private zoomBtn: HTMLButtonElement
  private viewsContainerEl: HTMLDivElement
  private emptyEl: HTMLDivElement
  private containerResizeObserver: ResizeObserver

  private searchBar: TerminalSearchBar
  private profilePopover: HTMLDivElement | null = null
  private onDocPointerDown: (e: PointerEvent) => void
  private onDocKeyDown: (e: KeyboardEvent) => void
  private unsubTheme: () => void
  private unsubLocale: () => void
  private unsubExit: (() => void) | null = null

  constructor(
    private tabsEl: HTMLElement,
    private hostEl: HTMLElement,
    private root: () => string,
    private settings: () => SettingsState,
    private windowProfileId: () => string,
    private onOpenNewProfileWindow: (profileId: string, cwd: string) => void
  ) {
    this.tabsEl.classList.add('term-tabbar')
    this.tabsEl.replaceChildren()

    this.tabStripEl = h('div', 'tabs term-tabs-strip')
    this.tabStripEl.setAttribute('role', 'tablist')
    this.tabStripEl.setAttribute('aria-label', t('workbench.terminals'))
    this.tabStripEl.addEventListener('dblclick', (e) => {
      if (e.target === this.tabStripEl) void this.open()
    })
    this.tabStripEl.addEventListener('keydown', (e) => this.handleTablistKeydown(e))

    const newGroup = h('div', 'term-new-group')
    this.newBtn = h('button', 'icon-btn term-new-btn')
    this.newBtn.type = 'button'
    this.newBtn.append(svgIcon('plus'))
    this.newBtn.addEventListener('click', () => void this.open())

    this.profileMenuBtn = h('button', 'icon-btn term-profile-menu-btn')
    this.profileMenuBtn.type = 'button'
    this.profileMenuBtn.setAttribute('aria-haspopup', 'menu')
    this.profileMenuBtn.setAttribute('aria-expanded', 'false')
    this.profileMenuBtn.append(svgIcon('chevronDown'))
    this.profileMenuBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.toggleProfilePopover()
    })

    newGroup.append(this.newBtn, this.profileMenuBtn)

    const actions = h('div', 'term-pane-actions')

    this.splitHBtn = h('button', 'icon-btn')
    this.splitHBtn.type = 'button'
    this.splitHBtn.append(svgIcon('splitH'))
    this.splitHBtn.addEventListener('click', () => void this.split('horizontal'))

    this.splitVBtn = h('button', 'icon-btn')
    this.splitVBtn.type = 'button'
    this.splitVBtn.append(svgIcon('splitV'))
    this.splitVBtn.addEventListener('click', () => void this.split('vertical'))

    this.searchBtn = h('button', 'icon-btn')
    this.searchBtn.type = 'button'
    this.searchBtn.append(svgIcon('search'))
    this.searchBtn.addEventListener('click', () => {
      if (this.searchBar.isOpen()) this.closeSearch()
      else this.openSearch()
    })

    this.zoomBtn = h('button', 'icon-btn')
    this.zoomBtn.type = 'button'
    this.zoomBtn.setAttribute('aria-pressed', 'false')
    this.zoomBtn.disabled = true
    this.zoomBtn.append(svgIcon('zoom'))
    this.zoomBtn.addEventListener('click', () => this.toggleZoom())

    actions.append(this.splitHBtn, this.splitVBtn, this.searchBtn, this.zoomBtn)
    this.tabsEl.append(this.tabStripEl, newGroup, actions)

    this.hostEl.classList.add('term-host-root')
    this.hostEl.replaceChildren()
    this.viewsContainerEl = h('div', 'term-views')
    this.emptyEl = h('div', 'term-empty')
    this.renderEmptyState()
    this.emptyEl.hidden = true
    this.hostEl.append(this.viewsContainerEl, this.emptyEl)

    // Accept HTML5 file/folder drops onto the Terminal tab bar or host container (pasting shell-quoted paths).
    const attachHtmlDropZone = (zone: HTMLElement): void => {
      zone.addEventListener('dragover', (e) => {
        const types = Array.from(e.dataTransfer?.types ?? [])
        if (
          !types.includes('application/x-byndery-paths') &&
          !types.includes('text/uri-list') &&
          !types.includes('Files')
        ) {
          return
        }
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
        this.hostEl.classList.add('drop-target')
      })
      zone.addEventListener('dragleave', (e) => {
        const next = e.relatedTarget as Node | null
        if (!next || (!this.hostEl.contains(next) && !this.tabsEl.contains(next))) {
          this.hostEl.classList.remove('drop-target')
        }
      })
      zone.addEventListener('drop', (e) => {
        this.hostEl.classList.remove('drop-target')
        const dt = e.dataTransfer
        if (!dt) return
        let paths: string[] = []
        const inner = dt.getData('application/x-byndery-paths')
        if (inner) {
          try {
            const parsed = JSON.parse(inner)
            if (Array.isArray(parsed)) {
              paths = parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            }
          } catch {
            // Ignore malformed internal drag payload.
          }
        } else {
          paths = parseUriListPaths(dt.getData('text/uri-list'))
        }
        if (!paths.length) return
        e.preventDefault()
        e.stopPropagation()
        if (!this.handleOsDrop(paths, e.clientX, e.clientY)) {
          this.sendPaths(paths)
        }
      })
    }
    attachHtmlDropZone(this.tabsEl)
    attachHtmlDropZone(this.emptyEl)

    this.searchBar = new TerminalSearchBar(
      this.hostEl,
      () => {
        this.searchBtn.setAttribute('aria-pressed', 'false')
        this.syncTabBarVisibility()
        this.focus()
      },
      () => this.activePane()?.isPaletteDark() ?? isDark()
    )

    this.onDocPointerDown = (e) => {
      if (!this.profilePopover) return
      const target = e.target as Node | null
      if (target && (this.profilePopover.contains(target) || this.profileMenuBtn.contains(target))) return
      this.closeProfilePopover()
    }
    this.onDocKeyDown = (e) => {
      if (e.key === 'Escape' && this.profilePopover) {
        e.preventDefault()
        e.stopPropagation()
        this.closeProfilePopover()
        this.focus()
        return
      }
      if (this.searchBar.isOpen()) {
        const target = e.target as HTMLElement | null
        const inTerminal = !!target?.closest('#terminals') || this.hostEl.contains(target)
        if (inTerminal && !this.searchBar.el.contains(target)) {
          if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
            e.preventDefault()
            e.stopPropagation()
            this.closeSearch()
            return
          }
          if (e.key === 'F3' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault()
            e.stopPropagation()
            if (e.shiftKey) this.searchBar.findPrevious()
            else this.searchBar.findNext()
            return
          }
        }
      }
    }
    document.addEventListener('pointerdown', this.onDocPointerDown, true)
    document.addEventListener('keydown', this.onDocKeyDown, true)

    this.unsubExit = api.term.onExit((id, code) => {
      if (this.disposed) return
      this.handleProcessExit(id, code)
    })

    this.unsubTheme = onThemeChange(() => {
      for (const tab of this.tabs) {
        for (const pane of tab.panes.values()) pane.applyTheme()
      }
      this.syncHostSolidBackground()
      this.searchBar.refreshTheme()
    })

    this.unsubLocale = onUiLocaleChange(() => {
      if (this.disposed) return
      this.applyStaticLabels()
      this.renderEmptyState()
      for (const tab of this.tabs) {
        for (const pane of tab.panes.values()) pane.refreshLocale()
        this.renderTabButton(tab)
      }
      this.syncToolbarControls()
      if (this.profilePopover) {
        this.profilePopover.setAttribute('aria-label', t('terminal.shellProfiles'))
        this.populateProfilePopover(this.profilePopover)
      }
    })

    this.containerResizeObserver = new ResizeObserver(() => {
      if (!this.disposed) this.syncToolbarControls()
    })
    this.containerResizeObserver.observe(this.viewsContainerEl)

    const initialDim = Math.max(0, Math.min(0.35, this.settings().effective.window.unfocusedDim ?? 0))
    this.hostEl.style.setProperty('--win-unfocused-dim', String(initialDim))
    this.applyStaticLabels()
    this.syncToolbarControls()
    this.syncEmptyState()
    this.syncHostSolidBackground()
  }

  private applyStaticLabels(): void {
    this.tabStripEl.setAttribute('aria-label', t('workbench.terminals'))
    const profileLabel = t('terminal.chooseShellProfile')
    this.profileMenuBtn.title = profileLabel
    this.profileMenuBtn.setAttribute('aria-label', profileLabel)
    this.splitHBtn.setAttribute('aria-label', t('terminal.splitPaneRight'))
    this.splitVBtn.setAttribute('aria-label', t('terminal.splitPaneDown'))
    this.searchBtn.title = t('terminal.findInTerminalShortcut', { key: isMac ? '⌘F' : 'Ctrl+F' })
    this.searchBtn.setAttribute('aria-label', t('terminal.findInTerminal'))
    this.zoomBtn.setAttribute('aria-label', t('terminal.zoomActivePane'))
  }

  // ── Getters ────────────────────────────────────────────────────────────────

  get count(): number {
    return this.tabs.length
  }

  get activeCwd(): string {
    return this.activePane()?.cwd ?? ''
  }

  get activeId(): number | null {
    return this.activePane()?.info?.id ?? null
  }

  hasRunning(): boolean {
    for (const tab of this.tabs) {
      for (const pane of tab.panes.values()) {
        if (pane.status === 'busy' || pane.status === 'attention') return true
      }
    }
    return false
  }

  isActiveElevated(): boolean {
    return !!this.activePane()?.elevated
  }

  /** True when a live, shell-integrated active pane is confirmed to be in `dir`. */
  isActiveIntegratedAt(dir: string): boolean {
    if (!dir) return false
    const pane = this.activePane()
    if (!pane?.info || pane.status === 'exited' || !pane.info.integrated || !pane.cwd) return false
    const a = normalize(dir)
    const b = normalize(pane.cwd)
    return api.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  }

  hasElevated(): boolean {
    for (const tab of this.tabs) {
      for (const pane of tab.panes.values()) {
        if (pane.elevated) return true
      }
    }
    return false
  }

  /** Clears font cache and forces WebGL2 texture atlas rebuild & redraw across all open panes. */
  refreshFonts(): void {
    if (this.disposed) return
    clearTerminalFontCache()
    for (const tab of this.tabs) {
      for (const pane of tab.panes.values()) {
        pane.refreshFonts()
      }
    }
  }

  // ── Profile helpers (multi-shell tabs & split panes) ───────────────────────

  activeProfileId(): string {
    return this.activePane()?.profileId || this.resolvedWindowProfileId()
  }

  private emitProfileIfChanged(): void {
    const next = this.activeProfileId()
    if (next && next !== this.lastEmittedProfileId) {
      this.lastEmittedProfileId = next
      this.onProfileChange.emit(next)
    }
  }

  private resolvedWindowProfileId(): string {
    const preferred = this.windowProfileId()?.trim()
    const s = this.settings()
    if (preferred && s.profiles.some((p) => p.id === preferred)) return preferred
    if (preferred) return preferred
    const visible = s.profiles.filter((p) => !p.hidden)
    return (
      visible.find((p) => p.id === s.effective.general.defaultProfile)?.id ??
      visible[0]?.id ??
      s.profiles[0]?.id ??
      ''
    )
  }

  private resolveTargetProfileId(explicit?: string): string {
    const req = explicit?.trim()
    if (req) return req
    return this.activeProfileId()
  }

  private resolveProfile(id: string): Profile | undefined {
    const s = this.settings()
    return (
      s.profiles.find((p) => p.id === id) ??
      s.profiles.find((p) => p.id === this.resolvedWindowProfileId()) ??
      s.profiles[0]
    )
  }

  private defaultStartCwd(explicit?: string, profileId?: string): string {
    if (explicit?.trim()) return normalize(explicit)
    const cur = this.activePane()?.cwd
    if (cur) return cur
    const p = this.resolveProfile(profileId ?? this.activeProfileId())
    const startIn = p?.startIn?.trim() ?? ''
    if (startIn === '~') return normalize(api.sys.home)
    if (startIn) return normalize(startIn)
    return normalize(this.root() || api.sys.home)
  }

  private activePane(): TerminalPane | null {
    if (!this.activeTab) return null
    return this.activeTab.panes.get(this.activeTab.activePaneId) ?? null
  }

  private canSplit(direction: SplitDirection): boolean {
    const tab = this.activeTab
    if (!tab) return true
    const rect = this.viewsContainerEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return true
    const size =
      computePaneSize(tab.tree, tab.activePaneId, rect.width, rect.height) ?? {
        width: rect.width,
        height: rect.height
      }
    if (direction === 'horizontal') {
      return size.width / 2 >= MIN_PANE_WIDTH
    }
    return size.height / 2 >= MIN_PANE_HEIGHT
  }

  // ── Public Lifecycle: open, openAdmin, attach, split, splitAdmin, zoom, close ──

  async open(cwd?: string, opts?: { profileId?: string; elevated?: boolean }): Promise<void> {
    if (this.disposed) return
    const profileId = this.resolveTargetProfileId(opts?.profileId)
    const startCwd = this.defaultStartCwd(cwd, profileId)
    const { pane } = this.createTabWithPane(startCwd, profileId, undefined, !!opts?.elevated)
    await pane.ready
  }

  async openAdmin(cwd?: string, profileId?: string): Promise<void> {
    return this.open(cwd, { profileId, elevated: true })
  }

  async attach(id: number): Promise<boolean> {
    if (this.disposed) return false
    const profileId = this.resolvedWindowProfileId()
    const startCwd = this.defaultStartCwd(undefined, profileId)
    const { tab, pane } = this.createTabWithPane(startCwd, profileId, id)
    const info = await pane.ready
    if (!info) {
      this.close(tab.id)
      return false
    }
    return true
  }

  async split(direction: SplitDirection, opts?: { profileId?: string; elevated?: boolean }): Promise<void> {
    return this.splitInternal(direction, opts)
  }

  async splitAdmin(direction: SplitDirection, profileId?: string): Promise<void> {
    return this.splitInternal(direction, { profileId, elevated: true })
  }

  private async splitInternal(
    direction: SplitDirection,
    opts?: { profileId?: string; elevated?: boolean }
  ): Promise<void> {
    if (this.disposed) return
    const tab = this.activeTab
    if (!tab) return this.open(undefined, opts)
    if (!this.canSplit(direction)) {
      const msg =
        direction === 'horizontal'
          ? t('terminal.paneTooNarrow')
          : t('terminal.paneTooShort')
      showToast(msg, 'info', { durationMs: 2200 })
      return
    }
    const current = tab.panes.get(tab.activePaneId)
    const profileId = this.resolveTargetProfileId(opts?.profileId ?? current?.profileId)
    const startCwd = current?.cwd || this.defaultStartCwd(undefined, profileId)
    const elevated = !!opts?.elevated

    if (tab.zoomed) tab.zoomed = false

    const newPane = this.createPaneForTab(tab, startCwd, profileId, undefined, elevated)
    tab.panes.set(newPane.paneId, newPane)
    tab.tree = splitLeaf(tab.tree, tab.activePaneId, newPane.paneId, direction, 0.5)
    tab.activePaneId = newPane.paneId

    this.mountTabTree(tab)
    this.syncPaneFocusStates(tab)
    this.renderTabButton(tab)
    this.syncToolbarControls()
    this.syncTabBarVisibility()
    this.searchBar.setAddon(newPane.searchAddon)
    this.fitTab(tab)
    newPane.focus()
    this.onCwd.emit(newPane.cwd)
    this.emitProfileIfChanged()
    this.onActivity.emit()

    await newPane.ready
  }

  focusSplit(dir: FocusDirection): void {
    const tab = this.activeTab
    if (!tab || tab.zoomed || tab.panes.size < 2) return
    const rects = new Map<string, DOMRect>()
    for (const [paneId, pane] of tab.panes) {
      rects.set(paneId, pane.el.getBoundingClientRect())
    }
    const targetId = findNeighborPane(rects, tab.activePaneId, dir)
    if (!targetId) return
    this.activatePaneInTab(tab, targetId, true)
  }

  toggleZoom(): void {
    const tab = this.activeTab
    if (!tab) return
    if (countLeaves(tab.tree) <= 1) {
      tab.zoomed = false
      this.syncPaneFocusStates(tab)
      this.syncToolbarControls()
      return
    }
    tab.zoomed = !tab.zoomed
    syncZoomClasses(tab.viewEl, tab.activePaneId, tab.zoomed)
    this.syncPaneFocusStates(tab)
    this.renderTabButton(tab)
    this.syncToolbarControls()
    this.fitTab(tab)
    this.focus()
  }

  closeActivePaneOrTab(): void {
    const tab = this.activeTab
    if (!tab) return
    const pane = tab.panes.get(tab.activePaneId)
    if (!pane) return
    if (countLeaves(tab.tree) > 1) {
      void this.confirmAndClosePane(tab, pane)
    } else {
      void this.confirmAndCloseTab(tab)
    }
  }

  close(tabId?: string): void {
    const tab = tabId ? this.tabs.find((t) => t.id === tabId) : this.activeTab
    if (!tab) return
    const idx = this.tabs.indexOf(tab)
    if (idx < 0) return

    this.tabs.splice(idx, 1)
    for (const pane of tab.panes.values()) {
      if (pane.info) this.byTermId.delete(pane.info.id)
      pane.dispose()
    }
    tab.panes.clear()
    tab.tabEl.remove()
    tab.viewEl.remove()

    if (this.activeTab === tab) {
      this.activeTab = null
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)] ?? null
      if (next) {
        this.activateTab(next, true)
      } else {
        this.searchBar.setAddon(null)
        this.searchBar.close()
        this.syncToolbarControls()
        this.syncTaskbarProgress()
        this.syncTabBarVisibility()
        this.syncEmptyState()
        this.onCwd.emit('')
        this.emitProfileIfChanged()
        this.onActivity.emit()
      }
    } else {
      this.syncToolbarControls()
      this.syncTaskbarProgress()
      this.syncTabBarVisibility()
      this.syncEmptyState()
      this.onActivity.emit()
    }
  }

  next(): void {
    this.cycleTab(1)
  }

  prev(): void {
    this.cycleTab(-1)
  }

  select(index: number): void {
    if (index < 0 || index >= this.tabs.length) return
    this.activateTab(this.tabs[index], true)
  }

  openSearch(): void {
    const pane = this.activePane()
    if (!pane) return
    this.searchBar.setAddon(pane.searchAddon)
    const sel = pane.getSelectedText().trim()
    this.searchBar.open(sel && !/[\r\n]/.test(sel) ? sel : undefined)
    this.searchBtn.setAttribute('aria-pressed', 'true')
    this.syncTabBarVisibility()
  }

  closeSearch(): void {
    this.searchBar.close()
    this.searchBtn.setAttribute('aria-pressed', 'false')
    this.syncTabBarVisibility()
  }

  clear(): void {
    this.activePane()?.clear()
  }

  focus(): void {
    this.activePane()?.focus()
  }

  fit(): void {
    if (this.activeTab) this.fitTab(this.activeTab)
  }

  applySettings(): void {
    if (this.disposed) return
    const s = this.settings()
    const dim = Math.max(0, Math.min(0.35, s.effective.window.unfocusedDim ?? 0))
    this.hostEl.style.setProperty('--win-unfocused-dim', String(dim))

    for (const tab of this.tabs) {
      for (const pane of tab.panes.values()) pane.applySettings()
      this.renderTabButton(tab)
    }
    this.searchBar.refreshTheme()
    this.syncToolbarControls()
    this.syncTabBarVisibility()
    this.emitProfileIfChanged()
    if (this.profilePopover) this.populateProfilePopover(this.profilePopover)
  }

  setWindowFocused(focused: boolean): void {
    this.windowFocused = focused
    this.hostEl.classList.toggle('window-unfocused', !focused)
    if (focused && this.activeTab) {
      this.activeTab.attentionUnread = false
      this.renderTabButton(this.activeTab)
    }
    for (const tab of this.tabs) {
      for (const pane of tab.panes.values()) {
        pane.syncFocusReporting()
      }
    }
  }

  send(text: string): void {
    const pane = this.activePane()
    if (pane && pane.status !== 'exited') {
      void pane.send(text)
      return
    }
    void this.open().then(() => {
      void this.activePane()?.send(text)
    })
  }

  /** Pastes a command (without trailing CR) and sends raw `\r` outside bracketed paste so it executes. */
  sendCommand(text: string): void {
    const pane = this.activePane()
    if (pane && pane.status !== 'exited') {
      void pane.sendCommand(text)
      pane.focus()
      return
    }
    void this.open().then(() => {
      const p = this.activePane()
      if (!p) return
      void p.sendCommand(text)
      p.focus()
    })
  }

  sendPath(path: string): void {
    this.sendPaths([path])
  }

  /** Formats and pastes one or more shell-quoted file/folder paths into the active terminal pane. */
  sendPaths(paths: string[]): void {
    if (!paths.length) return
    const deliver = (pane: TerminalPane): void => {
      pane.dropPaths(paths)
    }
    const cur = this.activePane()
    if (cur && cur.status !== 'exited') {
      deliver(cur)
      return
    }
    void this.open().then(() => {
      const p = this.activePane()
      if (p) deliver(p)
    })
  }

  /** Clears the active shell's current input line cleanly using its native clear-line sequence. */
  clearPromptLine(): void {
    const pane = this.activePane()
    if (!pane?.info || pane.status === 'exited' || pane.isInAltScreen) return
    api.term.write(pane.info.id, pane.clearLineSequence())
  }

  async cd(dir: string): Promise<void> {
    const target = normalize(dir)
    if (!target) return
    const pane = this.activePane()
    if (!pane?.info || pane.status === 'exited') {
      await this.open(target)
      return
    }
    if (pane.isInAltScreen || pane.status === 'busy' || pane.status === 'attention') {
      showToast(t('terminal.runningCommand'), 'info', {
        detail: t('terminal.waitPromptIdle'),
        durationMs: 2000
      })
      return
    }
    const same =
      api.platform === 'win32'
        ? target.toLowerCase() === normalize(pane.cwd).toLowerCase()
        : target === normalize(pane.cwd)
    if (same && pane.info.integrated) {
      pane.focus()
      return
    }

    const dialected = toDialect(target, pane.dialect)
    if (pane.supportsSilentCd) {
      const ok = await api.term.silentCd(pane.info.id, dialected).catch(() => false)
      if (ok) {
        pane.focus()
        return
      }
    }

    const clearSeq = pane.clearLineSequence()
    const rawShell = pane.info.shell || pane.profile()?.shellKind || ''
    const shell = (rawShell.split(/[\\/]/).pop() ?? rawShell).toLowerCase().replace(/\.exe$/, '')
    let line: string
    if (shell.includes('pwsh') || shell.includes('powershell')) {
      line = `${clearSeq} Set-Location -LiteralPath '${dialected.replace(/'/g, "''")}'`
    } else if (shell === 'cmd') {
      line = `${clearSeq} cd /d "${dialected.replace(/"/g, '')}"`
    } else if (shell === 'nu' || shell === 'nushell') {
      line = `${clearSeq} cd ${shellQuote(dialected)}`
    } else {
      line = `${clearSeq} cd -- ${shellQuote(dialected)}`
    }
    api.term.write(pane.info.id, line + '\r')
    pane.focus()
  }

  insert(text: string): void {
    const pane = this.activePane()
    if (pane && pane.status !== 'exited') {
      void pane.send(text)
      pane.focus()
      return
    }
    void this.open().then(() => {
      const p = this.activePane()
      if (!p) return
      void p.send(text)
      p.focus()
    })
  }

  jumpToPrompt(dir: -1 | 1): void {
    this.activePane()?.jumpToPrompt(dir)
  }

  selectCommand(): void {
    this.activePane()?.selectCommand()
  }

  claimsKey(e: KeyboardEvent): boolean {
    const target = e.target as HTMLElement | null
    if (this.searchBar.isOpen()) {
      if (target && this.searchBar.el.contains(target)) return true
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) return true
      if (e.key === 'F3' && !e.ctrlKey && !e.metaKey && !e.altKey) return true
    }
    if (this.profilePopover && e.key === 'Escape') return true

    const pane = this.activePane()
    if (!pane) return false
    const mod = isMac ? e.metaKey : e.ctrlKey
    if (e.key === 'Escape' && !mod && !e.shiftKey && !e.altKey && (pane.xterm.hasSelection() || pane.status === 'exited')) {
      return true
    }
    if (mod && !e.altKey && e.code === 'KeyC' && pane.xterm.hasSelection()) return true
    if (mod && !e.altKey && e.code === 'KeyV') return true
    if (e.code === 'Insert' && (e.ctrlKey || e.shiftKey) && !e.altKey && !e.metaKey) return true
    return false
  }

  handleOsDrop(paths: string[], x: number, y: number): boolean {
    if (!paths.length) return false
    if (this.activeTab) {
      const pane = this.hitTestPane(this.activeTab, x, y)
      if (pane) {
        this.activatePaneInTab(this.activeTab, pane.paneId, false)
        pane.dropPaths(paths)
        return true
      }
    }
    const inRect = (el: HTMLElement): boolean => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
    }
    if (inRect(this.hostEl) || inRect(this.tabsEl)) {
      this.sendPaths(paths)
      return true
    }
    return false
  }

  getActiveSessionKey(): string | null {
    const pane = this.activePane()
    return pane?.info ? pane.session : null
  }

  getActiveInfo(): {
    id: number
    session: string
    cwd: string
    profile: string
    profileName: string
    shell: string
    title: string
    elevated: boolean
  } | null {
    const pane = this.activePane()
    if (!pane?.info) return null
    return {
      id: pane.info.id,
      session: pane.session,
      cwd: pane.cwd,
      profile: pane.info.profile,
      profileName: pane.info.profileName,
      shell: pane.info.shell,
      title: pane.displayTitle(),
      elevated: pane.elevated
    }
  }

  listTabs(): {
    id: string
    termId: number
    title: string
    cwd: string
    status: string
    active: boolean
    elevated: boolean
  }[] {
    return this.tabs.map((tab) => {
      const pane = tab.panes.get(tab.activePaneId) ?? tab.panes.values().next().value
      return {
        id: tab.id,
        termId: pane?.info?.id ?? -1,
        title: pane?.displayTitle() ?? t('terminal.defaultTitle'),
        cwd: pane?.cwd ?? '',
        status: this.tabAggregateStatus(tab),
        active: tab === this.activeTab,
        elevated: this.isTabElevated(tab)
      }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeProfilePopover()
    this.containerResizeObserver.disconnect()
    document.removeEventListener('pointerdown', this.onDocPointerDown, true)
    document.removeEventListener('keydown', this.onDocKeyDown, true)
    this.unsubTheme()
    this.unsubLocale()
    this.unsubExit?.()
    this.unsubExit = null
    this.searchBar.dispose()
    for (const tab of this.tabs) {
      for (const pane of tab.panes.values()) pane.dispose()
      tab.panes.clear()
      tab.tabEl.remove()
      tab.viewEl.remove()
    }
    this.tabs = []
    this.activeTab = null
    this.byTermId.clear()
    this.earlyExits.clear()
    api.win.setProgressBar('none')
  }

  // ── Internal Tab & Pane Management ─────────────────────────────────────────

  private isTabElevated(tab: TerminalTab): boolean {
    for (const p of tab.panes.values()) {
      if (p.elevated) return true
    }
    return false
  }

  private renderEmptyState(): void {
    const card = h('div', 'term-empty-card')
    card.append(
      svgIcon('terminal', 'term-empty-ic'),
      h('div', 'term-empty-title', t('terminal.emptyTitle')),
      h('div', 'term-empty-sub', t('terminal.emptySubtitle'))
    )

    const actions = h('div', 'term-empty-actions')
    const newBtn = h('button', 'term-empty-btn term-empty-btn-primary')
    newBtn.type = 'button'
    newBtn.append(svgIcon('plus', 'term-empty-btn-ic'), h('span', '', t('terminal.newTerminal')))
    newBtn.addEventListener('click', () => void this.open())

    const adminBtn = h('button', 'term-empty-btn')
    adminBtn.type = 'button'
    adminBtn.append(
      svgIcon('shield', 'term-empty-btn-ic'),
      h('span', '', api.platform === 'win32' ? t('terminal.runAsAdmin') : t('terminal.runAsRoot'))
    )
    adminBtn.addEventListener('click', () => void this.openAdmin())

    actions.append(newBtn, adminBtn)
    card.append(actions)
    this.emptyEl.replaceChildren(card)
  }

  private syncEmptyState(): void {
    this.emptyEl.hidden = this.tabs.length > 0
  }

  private createTabWithPane(
    startCwd: string,
    profileId: string,
    attachId?: number,
    elevated = false
  ): { tab: TerminalTab; pane: TerminalPane } {
    const tabId = `tab-${nextTabSeq++}`
    const tabEl = h('div', 'tab term-tab')
    tabEl.setAttribute('role', 'tab')
    tabEl.setAttribute('aria-selected', 'false')
    tabEl.tabIndex = -1
    tabEl.dataset.tabId = tabId

    const viewEl = h('div', 'term-tab-view')
    viewEl.dataset.tabId = tabId

    const tab: TerminalTab = {
      id: tabId,
      tabEl,
      viewEl,
      tree: createLeaf(''),
      panes: new Map(),
      activePaneId: '',
      zoomed: false,
      attentionUnread: false
    }

    const pane = this.createPaneForTab(tab, startCwd, profileId, attachId, elevated)
    tab.panes.set(pane.paneId, pane)
    tab.tree = createLeaf(pane.paneId)
    tab.activePaneId = pane.paneId

    tabEl.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        e.preventDefault()
        void this.confirmAndCloseTab(tab)
      }
    })
    tabEl.addEventListener('click', () => {
      this.activateTab(tab, true)
    })
    tabEl.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      void this.showTabContextMenu(tab)
    })

    this.tabs.push(tab)
    this.tabStripEl.append(tabEl)
    this.viewsContainerEl.append(viewEl)

    this.mountTabTree(tab)
    this.renderTabButton(tab)
    this.activateTab(tab, true)
    this.syncTabBarVisibility()
    this.syncEmptyState()
    return { tab, pane }
  }

  private createPaneForTab(
    tab: TerminalTab,
    startCwd: string,
    profileId: string,
    attachId?: number,
    elevated = false
  ): TerminalPane {
    const callbacks: PaneHostCallbacks = {
      getSettings: () => this.settings(),
      getProfile: (id) => this.resolveProfile(id),
      getZoom: () => this.zoom,
      isWindowFocused: () => this.windowFocused,
      isTabActive: () => this.activeTab === tab,
      isPaneActive: (paneId) => tab.activePaneId === paneId,
      canSplit: (dir) => this.canSplit(dir),
      canZoom: () => countLeaves(tab.tree) > 1,
      isZoomed: () => tab.zoomed,
      isSearchOpen: () => this.searchBar.isOpen(),
      onFocus: (pane) => {
        if (this.activeTab !== tab) this.activateTab(tab, false)
        if (tab.activePaneId !== pane.paneId) {
          this.activatePaneInTab(tab, pane.paneId, false)
        }
      },
      onCwdChange: (pane) => {
        this.renderTabButton(tab)
        if (this.activeTab === tab && tab.activePaneId === pane.paneId) {
          this.onCwd.emit(pane.cwd)
        }
      },
      onTitleChange: () => {
        if (!this.tabs.includes(tab)) return
        this.renderTabButton(tab)
        this.onActivity.emit()
      },
      onStatusChange: (pane) => {
        if (!this.tabs.includes(tab)) return
        if (pane.status === 'attention' && (!this.windowFocused || this.activeTab !== tab)) {
          tab.attentionUnread = true
        }
        this.renderTabButton(tab)
        this.onActivity.emit()
      },
      onProgressChange: () => {
        if (!this.tabs.includes(tab)) return
        this.renderTabButton(tab)
        this.syncTaskbarProgress()
      },
      onCommandFinished: () => {
        this.onCommandFinished.emit()
        this.onActivity.emit()
      },
      onNotification: (_pane, notif) => {
        this.handlePaneNotification(tab, notif)
      },
      onOpenLink: (req) => this.onOpen.emit(req),
      onOpenLinkInIde: (req) => this.onOpenInIde.emit(req),
      onOpenSearch: () => this.openSearch(),
      onCloseSearch: () => this.closeSearch(),
      onSearchStep: (dir) => {
        if (dir < 0) this.searchBar.findPrevious()
        else this.searchBar.findNext()
      },
      onNewTab: () => void this.open(),
      onNewAdminTab: () => void this.openAdmin(),
      onSplit: (dir) => void this.split(dir),
      onSplitAdmin: (dir) => void this.splitAdmin(dir),
      onToggleZoom: () => this.toggleZoom(),
      onRestartPane: (pane) => this.restartPane(tab, pane),
      onClosePane: (pane) => {
        if (countLeaves(tab.tree) > 1) void this.confirmAndClosePane(tab, pane)
        else void this.confirmAndCloseTab(tab)
      },
      onStartFailed: (pane, error, wasElevated) => {
        if (!wasElevated) return
        if (!this.tabs.includes(tab) || !tab.panes.has(pane.paneId)) return
        if (tab.panes.size > 1) {
          this.removePaneFromTab(tab, pane.paneId)
        } else {
          this.close(tab.id)
        }
        const cancelled = /cancel|denied|1223|abort/i.test(error)
        const roleLabel =
          api.platform !== 'win32' || pane.profile()?.shellKind === 'wsl'
            ? t('terminal.roleRoot')
            : t('terminal.roleAdministrator')
        if (cancelled) {
          showToast(t('terminal.elevatedCancelled', { role: roleLabel }), 'info', {
            detail: t('terminal.elevationDenied')
          })
        } else {
          showToast(t('terminal.elevatedOpenFailed', { role: roleLabel }), 'warn', { detail: error })
        }
      },
      onReady: (pane, info: TermInfo | null) => {
        if (this.disposed || !this.tabs.includes(tab)) return
        if (info) {
          this.byTermId.set(info.id, { tab, pane })
          if (this.activeTab === tab && tab.activePaneId === pane.paneId) {
            this.onCwd.emit(pane.cwd)
            this.syncToolbarControls()
            this.emitProfileIfChanged()
          }
          const earlyCode = this.earlyExits.get(info.id)
          if (earlyCode !== undefined) {
            this.earlyExits.delete(info.id)
            this.handleProcessExit(info.id, earlyCode)
            return
          }
        }
        this.renderTabButton(tab)
        this.syncTabBarVisibility()
        this.onActivity.emit()
      }
    }

    return new TerminalPane(callbacks, startCwd, profileId, attachId, elevated)
  }

  private restartPane(tab: TerminalTab, oldPane: TerminalPane): void {
    if (this.disposed || !this.tabs.includes(tab) || !tab.panes.has(oldPane.paneId)) return
    const startCwd = oldPane.cwd || this.defaultStartCwd()
    const profileId = oldPane.profileId || this.resolvedWindowProfileId()
    const elevated = oldPane.elevated
    const wasActive = tab.activePaneId === oldPane.paneId

    if (oldPane.info) this.byTermId.delete(oldPane.info.id)
    oldPane.dispose()
    tab.panes.delete(oldPane.paneId)

    const fresh = this.createPaneForTab(tab, startCwd, profileId, undefined, elevated)
    tab.panes.set(fresh.paneId, fresh)
    tab.tree = replaceLeaf(tab.tree, oldPane.paneId, fresh.paneId)
    if (wasActive) tab.activePaneId = fresh.paneId

    this.mountTabTree(tab)
    this.syncPaneFocusStates(tab)
    this.renderTabButton(tab)
    this.syncToolbarControls()
    this.syncTaskbarProgress()
    this.syncTabBarVisibility()
    this.fitTab(tab)
    if (this.activeTab === tab && wasActive) {
      this.searchBar.setAddon(fresh.searchAddon)
      fresh.focus()
      this.onCwd.emit(fresh.cwd)
    }
    this.onActivity.emit()
  }

  private mountTabTree(tab: TerminalTab): void {
    renderSplitTree(tab.viewEl, tab.tree, tab.activePaneId, tab.zoomed, {
      getPaneElement: (paneId) => tab.panes.get(paneId)?.el ?? null,
      onRatioChange: (splitId, ratio) => {
        tab.tree = updateRatio(tab.tree, splitId, ratio)
        this.syncToolbarControls()
      },
      onResize: () => this.fitTab(tab)
    })
  }

  private activateTab(tab: TerminalTab, focusTerminal: boolean): void {
    const prev = this.activeTab
    // Set activeTab BEFORE syncing prev panes so `isTabActive()` returns false
    // and DECSET 1004 focus-out (`\x1b[O`) is properly emitted for the deactivated tab!
    this.activeTab = tab

    if (prev && prev !== tab) {
      prev.tabEl.classList.remove('active')
      prev.tabEl.setAttribute('aria-selected', 'false')
      prev.tabEl.tabIndex = -1
      prev.viewEl.classList.remove('active')
      for (const p of prev.panes.values()) p.syncFocusReporting()
    }

    tab.attentionUnread = false
    tab.tabEl.classList.add('active')
    tab.tabEl.setAttribute('aria-selected', 'true')
    tab.tabEl.tabIndex = 0
    tab.viewEl.classList.add('active')

    evictHiddenWebglContexts()
    for (const p of tab.panes.values()) p.ensureWebgl()

    this.syncPaneFocusStates(tab)
    this.renderTabButton(tab)
    this.syncToolbarControls()
    this.syncTaskbarProgress()
    this.fitTab(tab)

    const pane = tab.panes.get(tab.activePaneId) ?? null
    this.searchBar.setAddon(pane?.searchAddon ?? null)
    if (focusTerminal) pane?.focus()

    if (pane) this.onCwd.emit(pane.cwd)
    this.emitProfileIfChanged()
    this.onActivity.emit()
  }

  private activatePaneInTab(tab: TerminalTab, paneId: string, focusTerminal: boolean): void {
    if (!tab.panes.has(paneId)) return
    tab.activePaneId = paneId
    syncZoomClasses(tab.viewEl, paneId, tab.zoomed)
    this.syncPaneFocusStates(tab)
    this.renderTabButton(tab)
    this.syncToolbarControls()
    this.syncTaskbarProgress()
    const pane = tab.panes.get(paneId)!
    if (this.activeTab === tab) {
      this.searchBar.setAddon(pane.searchAddon)
      this.onCwd.emit(pane.cwd)
      this.emitProfileIfChanged()
    }
    if (focusTerminal) pane.focus()
    this.onActivity.emit()
  }

  private syncPaneFocusStates(tab: TerminalTab): void {
    const hasSplits = countLeaves(tab.tree) > 1 && !tab.zoomed
    for (const [id, pane] of tab.panes) {
      pane.setSplitActiveState(id === tab.activePaneId, hasSplits)
    }
  }

  private fitTab(tab: TerminalTab): void {
    for (const pane of tab.panes.values()) pane.scheduleFit()
  }

  private cycleTab(dir: 1 | -1): void {
    if (!this.activeTab || this.tabs.length < 2) return
    const i = this.tabs.indexOf(this.activeTab)
    const next = this.tabs[(i + dir + this.tabs.length) % this.tabs.length]
    this.activateTab(next, true)
  }

  private async confirmAndClosePane(tab: TerminalTab, pane: TerminalPane): Promise<void> {
    if (
      (pane.status === 'busy' || pane.status === 'attention') &&
      this.settings().effective.general.confirmClose !== false
    ) {
      const choice = await api.confirm(
        t('terminal.confirmClosePaneTitle'),
        t('terminal.confirmCloseRunningDetail'),
        [t('common.close'), t('common.cancel')]
      )
      if (choice !== 0) {
        pane.focus()
        return
      }
    }
    this.removePaneFromTab(tab, pane.paneId)
  }

  private async confirmAndCloseTab(tab: TerminalTab): Promise<void> {
    const busy = [...tab.panes.values()].some((p) => p.status === 'busy' || p.status === 'attention')
    if (busy && this.settings().effective.general.confirmClose !== false) {
      const choice = await api.confirm(
        t('terminal.confirmCloseTabTitle'),
        t('terminal.confirmCloseRunningDetail'),
        [t('common.close'), t('common.cancel')]
      )
      if (choice !== 0) {
        this.focus()
        return
      }
    }
    this.close(tab.id)
  }

  private removePaneFromTab(tab: TerminalTab, paneId: string): void {
    const pane = tab.panes.get(paneId)
    if (!pane) return
    if (tab.panes.size <= 1) {
      this.close(tab.id)
      return
    }
    if (pane.info) this.byTermId.delete(pane.info.id)
    pane.dispose()
    tab.panes.delete(paneId)

    const { next, siblingPaneId } = removeLeaf(tab.tree, paneId)
    if (!next) {
      this.close(tab.id)
      return
    }
    tab.tree = next
    if (countLeaves(tab.tree) <= 1) tab.zoomed = false
    if (tab.activePaneId === paneId) {
      tab.activePaneId = siblingPaneId && tab.panes.has(siblingPaneId) ? siblingPaneId : listLeafIds(tab.tree)[0]
    }
    this.mountTabTree(tab)
    this.syncPaneFocusStates(tab)
    this.renderTabButton(tab)
    this.syncToolbarControls()
    this.syncTaskbarProgress()
    this.syncTabBarVisibility()
    this.fitTab(tab)

    const active = tab.panes.get(tab.activePaneId)
    if (this.activeTab === tab) {
      this.searchBar.setAddon(active?.searchAddon ?? null)
      active?.focus()
      if (active) this.onCwd.emit(active.cwd)
      this.emitProfileIfChanged()
    }
    this.onActivity.emit()
  }

  private handleProcessExit(id: number, code: number): void {
    if (this.disposed) return
    const found = this.byTermId.get(id)
    if (!found) {
      if (this.earlyExits.size >= 64) {
        const oldest = this.earlyExits.keys().next().value
        if (oldest !== undefined) this.earlyExits.delete(oldest)
      }
      this.earlyExits.set(id, code)
      return
    }
    this.byTermId.delete(id)
    const { tab, pane } = found
    if (code === 0) {
      if (tab.panes.size > 1) this.removePaneFromTab(tab, pane.paneId)
      else this.close(tab.id)
    } else {
      pane.markExited(code)
      this.renderTabButton(tab)
      this.syncTaskbarProgress()
      this.onActivity.emit()
    }
  }

  private handlePaneNotification(tab: TerminalTab, notif: PaneNotification): void {
    if (!this.windowFocused || this.activeTab !== tab) {
      tab.attentionUnread = true
      this.renderTabButton(tab)
    }
    this.onAttention.emit({
      tabId: tab.id,
      title: notif.title,
      body: notif.body,
      level: notif.level
    })
  }

  private hitTestPane(tab: TerminalTab, x: number, y: number): TerminalPane | null {
    const candidates = tab.zoomed
      ? [tab.panes.get(tab.activePaneId)].filter((p): p is TerminalPane => !!p)
      : [...tab.panes.values()]
    for (const pane of candidates) {
      const r = pane.el.getBoundingClientRect()
      if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return pane
      }
    }
    return null
  }

  // ── Tab & Progress Rendering ───────────────────────────────────────────────

  private tabAggregateStatus(tab: TerminalTab): PaneStatus {
    const panes = [...tab.panes.values()]
    if (tab.attentionUnread || panes.some((p) => p.status === 'attention')) return 'attention'
    if (panes.some((p) => p.status === 'busy')) return 'busy'
    const active = tab.panes.get(tab.activePaneId)
    if (active?.status === 'failed') return 'failed'
    if (panes.length > 0 && panes.every((p) => p.status === 'exited')) return 'exited'
    return active?.status ?? 'idle'
  }

  private tabProgress(tab: TerminalTab): PaneProgress {
    const active = tab.panes.get(tab.activePaneId)
    if (active && active.progress.state !== 'none') return active.progress
    for (const p of tab.panes.values()) {
      if (p.progress.state !== 'none') return p.progress
    }
    return { state: 'none', value: 0 }
  }

  private syncTaskbarProgress(): void {
    let chosen: PaneProgress = this.activeTab ? this.tabProgress(this.activeTab) : { state: 'none', value: 0 }
    if (chosen.state === 'none') {
      for (const tab of this.tabs) {
        const p = this.tabProgress(tab)
        if (p.state !== 'none') {
          chosen = p
          break
        }
      }
    }
    api.win.setProgressBar(chosen.state, chosen.state === 'none' || chosen.state === 'indeterminate' ? undefined : chosen.value)
  }

  private renderProgressRing(progress: PaneProgress): SVGSVGElement {
    const r = 5
    const circ = 2 * Math.PI * r
    const frac = progress.state === 'indeterminate' ? 0.32 : Math.max(0.06, Math.min(1, progress.value / 100))
    const offset = circ * (1 - frac)
    const t = document.createElement('template')
    t.innerHTML = `<svg class="term-progress-ring state-${progress.state}" viewBox="0 0 14 14" aria-hidden="true">
      <circle class="ring-track" cx="7" cy="7" r="${r}" />
      <circle class="ring-fill" cx="7" cy="7" r="${r}" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" />
    </svg>`
    return t.content.firstElementChild as SVGSVGElement
  }

  private renderTabButton(tab: TerminalTab): void {
    if (!this.tabs.includes(tab)) return
    const pane = tab.panes.get(tab.activePaneId) ?? tab.panes.values().next().value
    const status = this.tabAggregateStatus(tab)
    const progress = this.tabProgress(tab)
    const paneCount = tab.panes.size
    const elevated = this.isTabElevated(tab)
    const paneProfile = pane?.profile() ?? this.resolveProfile(this.resolvedWindowProfileId())
    const profileName = pane?.info?.profileName ?? paneProfile?.name ?? t('terminal.defaultTitle')
    const roleLabel =
      api.platform !== 'win32' || paneProfile?.shellKind === 'wsl'
        ? t('terminal.roleRoot')
        : t('terminal.roleAdministrator')

    tab.tabEl.replaceChildren()
    tab.tabEl.classList.toggle('has-attention', status === 'attention')
    tab.tabEl.classList.toggle('has-progress', progress.state !== 'none')
    tab.tabEl.classList.toggle('is-elevated', elevated)
    tab.tabEl.tabIndex = tab === this.activeTab ? 0 : -1

    if (pane) {
      const headLine = elevated
        ? t('terminal.elevatedTitle', { role: roleLabel, profile: profileName })
        : `${profileName} — ${pane.displayTitle()}`
      tab.tabEl.title = `${headLine}\n${toOsPath(pane.cwd)}`
    } else {
      tab.tabEl.title = elevated
        ? t('terminal.elevatedTitle', { role: roleLabel, profile: profileName })
        : t('terminal.defaultTitle')
    }

    if (progress.state !== 'none') {
      tab.tabEl.append(this.renderProgressRing(progress))
      if (status === 'attention') {
        tab.tabEl.append(h('span', 'term-status-dot status-attention term-attention-alongside'))
      }
    } else if (status !== 'idle') {
      tab.tabEl.append(h('span', `term-status-dot status-${status}`))
    }

    tab.tabEl.append(svgIcon(profileIconFor(paneProfile), 'term-tab-shell-ic'))

    if (elevated) {
      tab.tabEl.append(svgIcon('shield', 'term-admin-ic'))
    }

    const label = h('span', 'label', pane ? pane.displayTitle() : '…')
    tab.tabEl.append(label)

    if (paneCount > 1) {
      const badge = h('span', 'term-split-badge', tab.zoomed ? `${paneCount}·Z` : String(paneCount))
      badge.title = tab.zoomed
        ? t('terminal.panesZoomed', { count: paneCount })
        : t('terminal.splitPanesCount', { count: paneCount })
      tab.tabEl.append(badge)
    }

    const closeBtn = h('button', 'close')
    closeBtn.type = 'button'
    closeBtn.tabIndex = -1
    closeBtn.title = t('terminal.closeTab')
    closeBtn.setAttribute('aria-label', t('terminal.closeTab'))
    closeBtn.append(svgIcon('close'))
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void this.confirmAndCloseTab(tab)
    })
    tab.tabEl.append(closeBtn)

    if (progress.state !== 'none') {
      const bar = h('span', `term-tab-progress state-${progress.state}`)
      if (progress.state !== 'indeterminate') {
        bar.style.setProperty('--progress', `${Math.max(4, Math.min(100, progress.value))}%`)
      }
      tab.tabEl.append(bar)
    }
  }

  private async showTabContextMenu(tab: TerminalTab): Promise<void> {
    const pane = tab.panes.get(tab.activePaneId) ?? tab.panes.values().next().value
    const elevated = this.isTabElevated(tab)
    const paneProfile = pane?.profile() ?? this.resolveProfile(this.resolvedWindowProfileId())
    const profileName = pane?.info?.profileName ?? paneProfile?.name ?? t('terminal.defaultTitle')
    const adminLabel =
      api.platform !== 'win32' || paneProfile?.shellKind === 'wsl'
        ? t('terminal.roleRoot')
        : t('terminal.roleAdmin')
    const canSplitH = this.activeTab === tab ? this.canSplit('horizontal') : true
    const canSplitV = this.activeTab === tab ? this.canSplit('vertical') : true

    const items: MenuItem[] = [
      { id: 'new', label: t('terminal.newProfileTab', { profile: profileName }), accel: 'CmdOrCtrl+T', icon: 'plus' },
      {
        id: 'new-admin',
        label: t('terminal.newAdminProfileTab', { role: adminLabel, profile: profileName }),
        accel: 'Alt+Shift+T',
        icon: 'shield'
      },
      { id: 'dup', label: t('terminal.duplicateTab'), icon: 'copy' },
      { separator: true },
      { id: 'split-h', label: t('terminal.splitRight'), icon: 'splitH', enabled: canSplitH },
      { id: 'split-v', label: t('terminal.splitDown'), icon: 'splitV', enabled: canSplitV },
      { separator: true },
      { id: 'copy-cwd', label: t('terminal.copyWorkingDirectory'), accel: 'CmdOrCtrl+Shift+C', icon: 'folder', enabled: !!pane?.cwd },
      { separator: true },
      { id: 'close', label: t('terminal.closeTab'), accel: 'CmdOrCtrl+W', icon: 'close', danger: true },
      { id: 'close-others', label: t('terminal.closeOtherTabs'), enabled: this.tabs.length > 1, icon: 'trash', danger: true }
    ]

    const id = await api.menu(items)
    if (!id || this.disposed) return

    if (id === 'new') {
      void this.open(undefined, { profileId: pane?.profileId, elevated: false })
    } else if (id === 'new-admin') {
      void this.openAdmin(pane?.cwd, pane?.profileId)
    } else if (id === 'dup') {
      void this.open(pane?.cwd, { profileId: pane?.profileId, elevated })
    } else if (id === 'split-h' || id === 'split-v') {
      if (this.activeTab !== tab) this.activateTab(tab, false)
      const dir: SplitDirection = id === 'split-h' ? 'horizontal' : 'vertical'
      void this.split(dir, { profileId: pane?.profileId })
    } else if (id === 'copy-cwd' && pane?.cwd) {
      const nativePath = toOsPath(pane.cwd)
      api.clipboard.write(nativePath)
      showToast(t('terminal.copiedWorkingDirectory'), 'info', { detail: nativePath, durationMs: 1800 })
    } else if (id === 'close') {
      void this.confirmAndCloseTab(tab)
    } else if (id === 'close-others') {
      for (const other of [...this.tabs]) {
        if (other !== tab) {
          await this.confirmAndCloseTab(other)
        }
      }
    }
  }

  private handleTablistKeydown(e: KeyboardEvent): void {
    if (this.tabs.length === 0) return
    const focusedIdx = this.tabs.findIndex((t) => t.tabEl === document.activeElement)
    if (focusedIdx < 0) return

    let nextIdx = -1
    if (e.key === 'ArrowRight') nextIdx = (focusedIdx + 1) % this.tabs.length
    else if (e.key === 'ArrowLeft') nextIdx = (focusedIdx - 1 + this.tabs.length) % this.tabs.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = this.tabs.length - 1
    else if (e.key === 'Enter' || e.key === 'ArrowDown') {
      e.preventDefault()
      this.activateTab(this.tabs[focusedIdx], true)
      return
    } else if (e.key === 'Delete') {
      e.preventDefault()
      void this.confirmAndCloseTab(this.tabs[focusedIdx])
      return
    }

    if (nextIdx >= 0) {
      e.preventDefault()
      const target = this.tabs[nextIdx]
      this.activateTab(target, false)
      target.tabEl.focus()
    }
  }

  private syncToolbarControls(): void {
    const profile = this.resolveProfile(this.activeProfileId())
    const profileLabel = profile?.name ?? t('terminal.defaultTitle')
    this.newBtn.title = t('terminal.newProfileTabShortcut', {
      profile: profileLabel,
      key: isMac ? '⌘T' : 'Ctrl+T'
    })
    this.newBtn.setAttribute('aria-label', t('terminal.newProfileTab', { profile: profileLabel }))

    const hasSplits = !!this.activeTab && countLeaves(this.activeTab.tree) > 1
    this.hostEl.classList.toggle('has-active-splits', hasSplits)

    const canSplitH = this.canSplit('horizontal')
    this.splitHBtn.disabled = !canSplitH
    this.splitHBtn.title = canSplitH ? t('terminal.splitRight') : t('terminal.paneTooNarrow')

    const canSplitV = this.canSplit('vertical')
    this.splitVBtn.disabled = !canSplitV
    this.splitVBtn.title = canSplitV ? t('terminal.splitDown') : t('terminal.paneTooShort')

    const canZoom = hasSplits
    const zoomed = !!this.activeTab?.zoomed && canZoom
    this.zoomBtn.disabled = !canZoom
    this.zoomBtn.setAttribute('aria-pressed', String(zoomed))
    this.zoomBtn.title = canZoom
      ? zoomed
        ? t('terminal.restorePaneSize')
        : t('terminal.zoomActivePane')
      : t('terminal.zoomPaneDisabled')

    this.syncHostSolidBackground()
  }

  private syncHostSolidBackground(): void {
    const bg = this.activePane()?.solidBackground()
    if (bg) this.hostEl.style.setProperty('--term-solid-bg', bg)
    else this.hostEl.style.removeProperty('--term-solid-bg')
  }

  private syncTabBarVisibility(): void {
    const hideSingle = this.settings().effective.general.singleTabBarHide
    const singleSimple =
      this.tabs.length === 1 &&
      countLeaves(this.tabs[0].tree) === 1 &&
      !this.isTabElevated(this.tabs[0]) &&
      !this.searchBar.isOpen() &&
      !this.profilePopover
    this.tabsEl.classList.toggle('single-hidden', hideSingle && singleSimple)
  }

  // ── Unified Multi-Shell Profile Popover ────────────────────────────────────

  private toggleProfilePopover(): void {
    if (this.profilePopover) {
      this.closeProfilePopover()
      return
    }
    const pop = h('div', 'term-profile-popover')
    pop.setAttribute('role', 'menu')
    pop.setAttribute('aria-label', t('terminal.shellProfiles'))
    pop.dataset.ownKeys = '1'
    pop.addEventListener('keydown', (e) => {
      const primaries = [...pop.querySelectorAll<HTMLButtonElement>('button.term-profile-primary')]
      if (!primaries.length) return
      const active = document.activeElement as HTMLButtonElement | null
      const activeRow = active?.closest<HTMLElement>('.term-profile-row')
      const primaryIdx = activeRow
        ? primaries.indexOf(activeRow.querySelector<HTMLButtonElement>('button.term-profile-primary')!)
        : primaries.indexOf(active!)

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        primaries[(primaryIdx + 1 + primaries.length) % primaries.length].focus()
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        primaries[(primaryIdx - 1 + primaries.length) % primaries.length].focus()
      } else if (e.key === 'ArrowRight' && activeRow) {
        const rowBtns = [...activeRow.querySelectorAll<HTMLButtonElement>('button')]
        const i = rowBtns.indexOf(active!)
        if (i >= 0 && i + 1 < rowBtns.length) {
          e.preventDefault()
          rowBtns[i + 1].focus()
        }
      } else if (e.key === 'ArrowLeft' && activeRow) {
        const rowBtns = [...activeRow.querySelectorAll<HTMLButtonElement>('button')]
        const i = rowBtns.indexOf(active!)
        if (i > 0) {
          e.preventDefault()
          rowBtns[i - 1].focus()
        }
      }
    })
    this.populateProfilePopover(pop)

    document.body.append(pop)
    const btnRect = this.profileMenuBtn.getBoundingClientRect()
    const popRect = pop.getBoundingClientRect()
    const left = Math.max(8, Math.min(btnRect.left, window.innerWidth - popRect.width - 8))
    const top = Math.max(8, Math.min(btnRect.bottom + 4, window.innerHeight - popRect.height - 8))
    pop.style.left = `${Math.round(left)}px`
    pop.style.top = `${Math.round(top)}px`

    this.profilePopover = pop
    this.profileMenuBtn.setAttribute('aria-expanded', 'true')
    this.syncTabBarVisibility()
    pop.querySelector<HTMLButtonElement>('button.term-profile-primary')?.focus()
  }

  private populateProfilePopover(pop: HTMLDivElement): void {
    pop.replaceChildren()
    const s = this.settings()
    const activeId = this.activeProfileId()
    const visible = s.profiles.filter((p) => !p.hidden)
    const list = visible.length ? visible : s.profiles
    const modKey = isMac ? '⌘' : 'Ctrl'
    const adminShort = api.platform === 'win32' ? t('terminal.roleAdminOrRoot') : t('terminal.roleRoot')
    const processElevated = Boolean((api.sys as { isElevated?: boolean }).isElevated)

    for (const p of list) {
      const isActive = p.id === activeId
      const pIsRoot = api.platform !== 'win32' || p.shellKind === 'wsl'
      const pRoleFull = pIsRoot ? t('terminal.roleRoot') : t('terminal.roleAdministrator')
      const pRoleShort = pIsRoot ? t('terminal.roleRoot') : t('terminal.roleAdmin')
      const row = h('div', `term-profile-row${isActive ? ' is-active' : ''}`)

      const mainBtn = h('button', 'term-profile-main term-profile-primary')
      mainBtn.type = 'button'
      mainBtn.setAttribute('role', 'menuitem')
      mainBtn.title = processElevated
        ? t('terminal.profileMainTitleElevated', { profile: p.name, mod: modKey, role: pRoleShort })
        : t('terminal.profileMainTitle', { profile: p.name, mod: modKey, role: pRoleShort })

      const ic = svgIcon(profileIconFor(p), 'term-profile-ic')
      const name = h('span', 'term-profile-name', p.name)
      mainBtn.append(ic, name)

      if (isActive) {
        const dot = h('span', 'term-profile-active-dot')
        dot.setAttribute('aria-hidden', 'true')
        mainBtn.append(dot)
      }

      mainBtn.addEventListener('click', (e) => {
        this.closeProfilePopover()
        if (e.ctrlKey || e.metaKey) {
          void this.open(undefined, { profileId: p.id, elevated: true })
        } else if (e.shiftKey) {
          this.onOpenNewProfileWindow(p.id, this.activeCwd || this.root())
        } else {
          void this.open(undefined, { profileId: p.id, elevated: false })
        }
      })

      const rowActions = h('div', 'term-profile-row-actions')

      const adminBtn = h('button', 'term-profile-act term-profile-act-admin')
      adminBtn.type = 'button'
      const runAsLabel = t('terminal.runProfileAs', { profile: p.name, role: pRoleFull })
      adminBtn.title = runAsLabel
      adminBtn.setAttribute('aria-label', runAsLabel)
      adminBtn.append(svgIcon('shield', 'ic'))
      adminBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.closeProfilePopover()
        void this.open(undefined, { profileId: p.id, elevated: true })
      })

      const extBtn = h('button', 'term-profile-act')
      extBtn.type = 'button'
      const newWinLabel = t('terminal.openProfileNewWindow', { profile: p.name })
      extBtn.title = newWinLabel
      extBtn.setAttribute('aria-label', newWinLabel)
      extBtn.append(svgIcon('external', 'ic'))
      extBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.closeProfilePopover()
        this.onOpenNewProfileWindow(p.id, this.activeCwd || this.root())
      })

      rowActions.append(adminBtn, extBtn)
      row.append(mainBtn, rowActions)
      pop.append(row)
    }

    pop.append(
      h(
        'div',
        'term-profile-hint',
        processElevated
          ? t('terminal.profileHintElevated', { mod: modKey, role: adminShort })
          : t('terminal.profileHint', { mod: modKey, role: adminShort })
      )
    )
    pop.append(h('div', 'term-profile-sep'))

    const manageBtn = h('button', 'term-profile-item term-profile-primary')
    manageBtn.type = 'button'
    manageBtn.setAttribute('role', 'menuitem')
    manageBtn.append(svgIcon('settings', 'term-profile-ic'), h('span', 'term-profile-name', t('terminal.manageProfiles')))
    manageBtn.addEventListener('click', () => {
      this.closeProfilePopover()
      window.dispatchEvent(new CustomEvent('byndery:open-settings', { detail: { page: 'profiles' } }))
    })
    pop.append(manageBtn)
  }

  private closeProfilePopover(): void {
    if (!this.profilePopover) return
    this.profilePopover.remove()
    this.profilePopover = null
    this.profileMenuBtn.setAttribute('aria-expanded', 'false')
    this.syncTabBarVisibility()
  }
}
