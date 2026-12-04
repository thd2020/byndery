// TerminalArea: rigorous one-shell-per-window multi-tab + binary-tree split-pane
// terminal workspace with floating search bar, OSC 9;4 progress ring & taskbar sync,
// attention indicators, and profile switcher popover (new tab vs new window ↗).

import type { Profile, SettingsState } from '../../../shared/settings'
import { normalize, shellQuote, toDialect } from '../../../shared/paths'
import { api, Emitter, h, isMac } from '../bridge'
import { shellIconFor, svgIcon } from '../icons'
import { onThemeChange } from '../theme'
import {
  countLeaves,
  createLeaf,
  findNeighborPane,
  listLeafIds,
  removeLeaf,
  renderSplitTree,
  splitLeaf,
  syncZoomClasses,
  updateRatio,
  type FocusDirection,
  type PaneNode,
  type SplitDirection
} from './split-tree'
import {
  TerminalPane,
  type PaneHostCallbacks,
  type PaneNotification,
  type PaneProgress,
  type PaneStatus
} from './pane'
import { TerminalSearchBar } from './search-bar'
import './terminal.css'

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
  readonly onActivity = new Emitter<void>()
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

  private searchBar: TerminalSearchBar
  private profilePopover: HTMLDivElement | null = null
  private onDocPointerDown: (e: PointerEvent) => void
  private onDocKeyDown: (e: KeyboardEvent) => void
  private unsubTheme: () => void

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
    this.tabStripEl.setAttribute('aria-label', 'Terminals')
    this.tabStripEl.addEventListener('dblclick', (e) => {
      if (e.target === this.tabStripEl) void this.open()
    })

    const newGroup = h('div', 'term-new-group')
    this.newBtn = h('button', 'icon-btn term-new-btn')
    this.newBtn.type = 'button'
    this.newBtn.append(svgIcon('plus'))
    this.newBtn.addEventListener('click', () => void this.open())

    this.profileMenuBtn = h('button', 'icon-btn term-profile-menu-btn')
    this.profileMenuBtn.type = 'button'
    this.profileMenuBtn.title = 'Profiles — open tab or new shell window'
    this.profileMenuBtn.setAttribute('aria-label', 'Profiles')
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
    this.splitHBtn.title = 'Split right'
    this.splitHBtn.setAttribute('aria-label', 'Split pane right')
    this.splitHBtn.append(svgIcon('splitH'))
    this.splitHBtn.addEventListener('click', () => void this.split('horizontal'))

    this.splitVBtn = h('button', 'icon-btn')
    this.splitVBtn.type = 'button'
    this.splitVBtn.title = 'Split down'
    this.splitVBtn.setAttribute('aria-label', 'Split pane down')
    this.splitVBtn.append(svgIcon('splitV'))
    this.splitVBtn.addEventListener('click', () => void this.split('vertical'))

    this.searchBtn = h('button', 'icon-btn')
    this.searchBtn.type = 'button'
    this.searchBtn.title = isMac ? 'Find in terminal (⌘F)' : 'Find in terminal (Ctrl+F)'
    this.searchBtn.setAttribute('aria-label', 'Find in terminal')
    this.searchBtn.append(svgIcon('search'))
    this.searchBtn.addEventListener('click', () => {
      if (this.searchBar.isOpen()) this.closeSearch()
      else this.openSearch()
    })

    this.zoomBtn = h('button', 'icon-btn')
    this.zoomBtn.type = 'button'
    this.zoomBtn.title = 'Zoom pane (split pane first)'
    this.zoomBtn.setAttribute('aria-label', 'Zoom active pane')
    this.zoomBtn.setAttribute('aria-pressed', 'false')
    this.zoomBtn.disabled = true
    this.zoomBtn.append(svgIcon('zoom'))
    this.zoomBtn.addEventListener('click', () => this.toggleZoom())

    actions.append(this.splitHBtn, this.splitVBtn, this.searchBtn, this.zoomBtn)
    this.tabsEl.append(this.tabStripEl, newGroup, actions)

    this.hostEl.classList.add('term-host-root')
    this.hostEl.replaceChildren()
    this.viewsContainerEl = h('div', 'term-views')
    this.hostEl.append(this.viewsContainerEl)

    this.searchBar = new TerminalSearchBar(this.hostEl, () => {
      this.searchBtn.setAttribute('aria-pressed', 'false')
      this.focus()
    })

    this.onDocPointerDown = (e) => {
      if (!this.profilePopover) return
      const target = e.target as Node | null
      if (target && (this.profilePopover.contains(target) || this.profileMenuBtn.contains(target))) return
      this.closeProfilePopover()
    }
    this.onDocKeyDown = (e) => {
      if (e.key === 'Escape' && this.profilePopover) {
        e.preventDefault()
        this.closeProfilePopover()
        this.focus()
      }
    }
    document.addEventListener('pointerdown', this.onDocPointerDown, true)
    document.addEventListener('keydown', this.onDocKeyDown, true)

    api.term.onExit((id, code) => this.handleProcessExit(id, code))

    this.unsubTheme = onThemeChange(() => {
      for (const tab of this.tabs) {
        for (const pane of tab.panes.values()) pane.applyTheme()
      }
      this.searchBar.refreshTheme()
    })

    this.syncToolbarControls()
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

  // ── Profile helpers (rigorous one-shell-per-window) ────────────────────────

  private resolvedWindowProfileId(): string {
    const locked = this.windowProfileId()?.trim()
    const s = this.settings()
    if (locked && s.profiles.some((p) => p.id === locked)) return locked
    if (locked) return locked
    const visible = s.profiles.filter((p) => !p.hidden)
    return (
      visible.find((p) => p.id === s.effective.general.defaultProfile)?.id ??
      visible[0]?.id ??
      s.profiles[0]?.id ??
      ''
    )
  }

  private resolveProfile(id: string): Profile | undefined {
    const s = this.settings()
    return (
      s.profiles.find((p) => p.id === id) ??
      s.profiles.find((p) => p.id === this.resolvedWindowProfileId()) ??
      s.profiles[0]
    )
  }

  private defaultStartCwd(explicit?: string): string {
    if (explicit?.trim()) return normalize(explicit)
    const cur = this.activePane()?.cwd
    if (cur) return cur
    const p = this.resolveProfile(this.resolvedWindowProfileId())
    const startIn = p?.startIn?.trim() ?? ''
    if (startIn === '~') return normalize(api.sys.home)
    if (startIn) return normalize(startIn)
    return normalize(this.root() || api.sys.home)
  }

  private activePane(): TerminalPane | null {
    if (!this.activeTab) return null
    return this.activeTab.panes.get(this.activeTab.activePaneId) ?? null
  }

  // ── Public Lifecycle: open, attach, split, focusSplit, zoom, close ─────────

  async open(cwd?: string): Promise<void> {
    if (this.disposed) return
    const profileId = this.resolvedWindowProfileId()
    const startCwd = this.defaultStartCwd(cwd)
    const { pane } = this.createTabWithPane(startCwd, profileId)
    await pane.ready
  }

  async attach(id: number): Promise<boolean> {
    if (this.disposed) return false
    const profileId = this.resolvedWindowProfileId()
    const startCwd = this.defaultStartCwd()
    const { tab, pane } = this.createTabWithPane(startCwd, profileId, id)
    const info = await pane.ready
    if (!info) {
      this.close(tab.id)
      return false
    }
    return true
  }

  async split(direction: SplitDirection): Promise<void> {
    if (this.disposed) return
    const tab = this.activeTab
    if (!tab) return this.open()
    const current = tab.panes.get(tab.activePaneId)
    const startCwd = current?.cwd || this.defaultStartCwd()
    // Rigorous one-shell-per-window: split panes ALWAYS use this window's locked profile.
    const profileId = this.resolvedWindowProfileId()

    if (tab.zoomed) tab.zoomed = false

    const newPane = this.createPaneForTab(tab, startCwd, profileId)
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
      this.syncToolbarControls()
      return
    }
    tab.zoomed = !tab.zoomed
    syncZoomClasses(tab.viewEl, tab.activePaneId, tab.zoomed)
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
        this.onActivity.emit()
      }
    } else {
      this.syncToolbarControls()
      this.syncTaskbarProgress()
      this.syncTabBarVisibility()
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
  }

  closeSearch(): void {
    this.searchBar.close()
    this.searchBtn.setAttribute('aria-pressed', 'false')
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
    const dim = Math.max(0, Math.min(0.6, s.effective.window.unfocusedDim ?? 0))
    this.hostEl.style.setProperty('--win-unfocused-dim', String(dim))

    for (const tab of this.tabs) {
      for (const pane of tab.panes.values()) pane.applySettings()
      this.renderTabButton(tab)
    }
    this.searchBar.refreshTheme()
    this.syncToolbarControls()
    this.syncTabBarVisibility()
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
    if (pane) {
      void pane.send(text)
      return
    }
    void this.open().then(() => {
      void this.activePane()?.send(text)
    })
  }

  sendPath(path: string): void {
    const deliver = (pane: TerminalPane): void => {
      void pane.send(pane.pathForShell(normalize(path)) + ' ')
      pane.focus()
    }
    const cur = this.activePane()
    if (cur) {
      deliver(cur)
      return
    }
    void this.open().then(() => {
      const p = this.activePane()
      if (p) deliver(p)
    })
  }

  cd(dir: string): void {
    const pane = this.activePane()
    if (!pane?.info || !pane.info.integrated || pane.status === 'busy' || pane.status === 'attention' || pane.status === 'exited') {
      return
    }
    const target = normalize(dir)
    const same =
      api.platform === 'win32'
        ? target.toLowerCase() === normalize(pane.cwd).toLowerCase()
        : target === normalize(pane.cwd)
    if (same) return

    const shell = (pane.info.shell.split(/[\\/]/).pop() ?? pane.info.shell).toLowerCase().replace(/\.exe$/, '')
    const win = target.replace(/\//g, '\\')
    let line: string
    if (shell.includes('pwsh') || shell.includes('powershell')) {
      line = `\x1b Set-Location -LiteralPath '${win.replace(/'/g, "''")}'`
    } else if (shell === 'cmd') {
      line = `\x1b cd /d "${win}"`
    } else if (shell === 'nu' || shell === 'nushell') {
      line = `\x05\x15 cd ${shellQuote(toDialect(target, pane.dialect))}`
    } else {
      line = `\x05\x15 cd -- ${shellQuote(toDialect(target, pane.dialect))}`
    }
    api.term.write(pane.info.id, line + '\r')
  }

  insert(text: string): void {
    const pane = this.activePane()
    if (pane) {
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
    }
    if (this.profilePopover && e.key === 'Escape') return true

    const pane = this.activePane()
    if (!pane) return false
    const mod = isMac ? e.metaKey : e.ctrlKey
    if (e.key === 'Escape' && !mod && !e.shiftKey && !e.altKey && pane.xterm.hasSelection()) return true
    if (mod && !e.altKey && e.code === 'KeyC' && pane.xterm.hasSelection()) return true
    if (mod && !e.altKey && e.code === 'KeyV') return true
    if (e.code === 'Insert' && (e.ctrlKey || e.shiftKey) && !e.altKey && !e.metaKey) return true
    return false
  }

  handleOsDrop(paths: string[], x: number, y: number): boolean {
    if (!paths.length || !this.activeTab) return false
    const pane = this.hitTestPane(this.activeTab, x, y)
    if (!pane) return false
    this.activatePaneInTab(this.activeTab, pane.paneId, false)
    pane.dropPaths(paths)
    return true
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
      title: pane.displayTitle()
    }
  }

  listTabs(): {
    id: string
    termId: number
    title: string
    cwd: string
    status: string
    active: boolean
  }[] {
    return this.tabs.map((tab) => {
      const pane = tab.panes.get(tab.activePaneId) ?? tab.panes.values().next().value
      return {
        id: tab.id,
        termId: pane?.info?.id ?? -1,
        title: pane?.displayTitle() ?? 'Terminal',
        cwd: pane?.cwd ?? '',
        status: this.tabAggregateStatus(tab),
        active: tab === this.activeTab
      }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeProfilePopover()
    document.removeEventListener('pointerdown', this.onDocPointerDown, true)
    document.removeEventListener('keydown', this.onDocKeyDown, true)
    this.unsubTheme()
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

  private createTabWithPane(
    startCwd: string,
    profileId: string,
    attachId?: number
  ): { tab: TerminalTab; pane: TerminalPane } {
    const tabId = `tab-${nextTabSeq++}`
    const tabEl = h('div', 'tab term-tab')
    tabEl.setAttribute('role', 'tab')
    tabEl.setAttribute('aria-selected', 'false')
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

    const pane = this.createPaneForTab(tab, startCwd, profileId, attachId)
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

    this.tabs.push(tab)
    this.tabStripEl.append(tabEl)
    this.viewsContainerEl.append(viewEl)

    this.mountTabTree(tab)
    this.renderTabButton(tab)
    this.activateTab(tab, true)
    this.syncTabBarVisibility()
    return { tab, pane }
  }

  private createPaneForTab(
    tab: TerminalTab,
    startCwd: string,
    profileId: string,
    attachId?: number
  ): TerminalPane {
    const callbacks: PaneHostCallbacks = {
      getSettings: () => this.settings(),
      getProfile: (id) => this.resolveProfile(id),
      getZoom: () => this.zoom,
      isWindowFocused: () => this.windowFocused,
      isTabActive: () => this.activeTab === tab,
      isPaneActive: (paneId) => tab.activePaneId === paneId,
      canZoom: () => countLeaves(tab.tree) > 1,
      isZoomed: () => tab.zoomed,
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
        this.onActivity.emit()
      },
      onNotification: (_pane, notif) => {
        this.handlePaneNotification(tab, notif)
      },
      onOpenLink: (req) => this.onOpen.emit(req),
      onOpenLinkInIde: (req) => this.onOpenInIde.emit(req),
      onOpenSearch: () => this.openSearch(),
      onNewTab: () => void this.open(),
      onSplit: (dir) => void this.split(dir),
      onToggleZoom: () => this.toggleZoom(),
      onClosePane: (pane) => {
        if (countLeaves(tab.tree) > 1) void this.confirmAndClosePane(tab, pane)
        else void this.confirmAndCloseTab(tab)
      },
      onReady: (pane, info) => {
        if (info) {
          this.byTermId.set(info.id, { tab, pane })
          if (this.activeTab === tab && tab.activePaneId === pane.paneId) {
            this.onCwd.emit(pane.cwd)
          }
          const earlyCode = this.earlyExits.get(info.id)
          if (earlyCode !== undefined) {
            this.earlyExits.delete(info.id)
            this.handleProcessExit(info.id, earlyCode)
            return
          }
        }
        this.renderTabButton(tab)
        this.onActivity.emit()
      }
    }

    return new TerminalPane(callbacks, startCwd, profileId, attachId)
  }

  private mountTabTree(tab: TerminalTab): void {
    renderSplitTree(tab.viewEl, tab.tree, tab.activePaneId, tab.zoomed, {
      getPaneElement: (paneId) => tab.panes.get(paneId)?.el ?? null,
      onRatioChange: (splitId, ratio) => {
        tab.tree = updateRatio(tab.tree, splitId, ratio)
      },
      onResize: () => this.fitTab(tab)
    })
  }

  private activateTab(tab: TerminalTab, focusTerminal: boolean): void {
    const prev = this.activeTab
    if (prev && prev !== tab) {
      prev.tabEl.classList.remove('active')
      prev.tabEl.setAttribute('aria-selected', 'false')
      prev.viewEl.classList.remove('active')
      for (const p of prev.panes.values()) p.syncFocusReporting()
    }

    this.activeTab = tab
    tab.attentionUnread = false
    tab.tabEl.classList.add('active')
    tab.tabEl.setAttribute('aria-selected', 'true')
    tab.viewEl.classList.add('active')

    this.syncPaneFocusStates(tab)
    this.renderTabButton(tab)
    this.syncToolbarControls()
    this.syncTaskbarProgress()
    this.fitTab(tab)

    const pane = tab.panes.get(tab.activePaneId) ?? null
    this.searchBar.setAddon(pane?.searchAddon ?? null)
    if (focusTerminal) pane?.focus()

    if (pane) this.onCwd.emit(pane.cwd)
    this.onActivity.emit()
  }

  private activatePaneInTab(tab: TerminalTab, paneId: string, focusTerminal: boolean): void {
    if (!tab.panes.has(paneId)) return
    tab.activePaneId = paneId
    syncZoomClasses(tab.viewEl, paneId, tab.zoomed)
    this.syncPaneFocusStates(tab)
    this.renderTabButton(tab)
    this.syncTaskbarProgress()
    const pane = tab.panes.get(paneId)!
    if (this.activeTab === tab) {
      this.searchBar.setAddon(pane.searchAddon)
      this.onCwd.emit(pane.cwd)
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
      const choice = await api.confirm('Close this pane?', 'A command is still running in it.', ['Close', 'Cancel'])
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
      const choice = await api.confirm('Close this terminal tab?', 'A command is still running in it.', [
        'Close',
        'Cancel'
      ])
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
    }
    this.onActivity.emit()
  }

  private handleProcessExit(id: number, code: number): void {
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

    tab.tabEl.replaceChildren()
    tab.tabEl.classList.toggle('has-attention', status === 'attention')
    tab.tabEl.classList.toggle('has-progress', progress.state !== 'none')
    tab.tabEl.title = pane ? `${pane.displayTitle()}\n${pane.cwd}` : 'Terminal'

    if (progress.state !== 'none') {
      tab.tabEl.append(this.renderProgressRing(progress))
    } else {
      tab.tabEl.append(h('span', `term-status-dot status-${status}`))
    }

    const label = h('span', 'label', pane ? pane.displayTitle() : '…')
    tab.tabEl.append(label)

    if (paneCount > 1) {
      const badge = h('span', 'term-split-badge', tab.zoomed ? `${paneCount}·Z` : String(paneCount))
      badge.title = tab.zoomed ? `${paneCount} panes (zoomed)` : `${paneCount} split panes`
      tab.tabEl.append(badge)
    }

    const closeBtn = h('button', 'close')
    closeBtn.type = 'button'
    closeBtn.title = 'Close tab'
    closeBtn.setAttribute('aria-label', 'Close tab')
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

  private syncToolbarControls(): void {
    const profile = this.resolveProfile(this.resolvedWindowProfileId())
    const profileLabel = profile?.name ?? 'Terminal'
    this.newBtn.title = isMac
      ? `New ${profileLabel} tab (⌘T)`
      : `New ${profileLabel} tab (Ctrl+T)`
    this.newBtn.setAttribute('aria-label', `New ${profileLabel} tab`)

    const canZoom = !!this.activeTab && countLeaves(this.activeTab.tree) > 1
    const zoomed = !!this.activeTab?.zoomed && canZoom
    this.zoomBtn.disabled = !canZoom
    this.zoomBtn.setAttribute('aria-pressed', String(zoomed))
    this.zoomBtn.title = canZoom
      ? zoomed
        ? 'Restore pane size'
        : 'Zoom active pane'
      : 'Zoom pane (split pane first)'
  }

  private syncTabBarVisibility(): void {
    const hideSingle = this.settings().effective.general.singleTabBarHide
    const singleSimple = this.tabs.length === 1 && countLeaves(this.tabs[0].tree) === 1
    this.tabsEl.classList.toggle('single-hidden', hideSingle && singleSimple)
  }

  // ── Profile Switcher Popover (New Tab vs New Window ↗) ────────────────────

  private toggleProfilePopover(): void {
    if (this.profilePopover) {
      this.closeProfilePopover()
      return
    }
    const pop = h('div', 'term-profile-popover')
    pop.setAttribute('role', 'menu')
    pop.setAttribute('aria-label', 'Shell profiles')
    pop.dataset.ownKeys = '1'
    pop.addEventListener('keydown', (e) => {
      const items = [...pop.querySelectorAll<HTMLButtonElement>('button.term-profile-item')]
      if (!items.length) return
      const idx = items.indexOf(document.activeElement as HTMLButtonElement)
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        items[(idx + 1) % items.length].focus()
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        items[(idx - 1 + items.length) % items.length].focus()
      }
    })
    this.populateProfilePopover(pop)

    document.body.append(pop)
    const btnRect = this.profileMenuBtn.getBoundingClientRect()
    const popRect = pop.getBoundingClientRect()
    const left = Math.max(8, Math.min(btnRect.left, window.innerWidth - popRect.width - 8))
    const top = Math.min(btnRect.bottom + 4, window.innerHeight - popRect.height - 8)
    pop.style.left = `${left}px`
    pop.style.top = `${top}px`

    this.profilePopover = pop
    this.profileMenuBtn.setAttribute('aria-expanded', 'true')
    pop.querySelector<HTMLButtonElement>('button.term-profile-item')?.focus()
  }

  private populateProfilePopover(pop: HTMLDivElement): void {
    pop.replaceChildren()
    const s = this.settings()
    const currentId = this.resolvedWindowProfileId()
    const visible = s.profiles.filter((p) => !p.hidden)
    const profiles = visible.length ? visible : s.profiles

    const currentProfile = profiles.find((p) => p.id === currentId)
    const others = profiles.filter((p) => p.id !== currentId)

    const addItem = (p: Profile, isCurrent: boolean): void => {
      const btn = h('button', `term-profile-item${isCurrent ? ' is-current' : ''}`)
      btn.type = 'button'
      btn.setAttribute('role', 'menuitem')

      const swatch = h('span', 'term-profile-swatch')
      swatch.style.background = p.accent || 'var(--accent)'

      const ic = svgIcon(shellIconFor(p.shellKind), 'term-profile-ic')
      const name = h('span', 'term-profile-name', p.name)
      btn.append(swatch, ic, name)

      if (isCurrent) {
        const cue = h('span', 'term-profile-cue current', 'New tab')
        btn.append(cue)
      } else {
        const cue = h('span', 'term-profile-cue external')
        cue.title = 'Opens in a dedicated shell window'
        cue.append(h('span', '', 'New window'), svgIcon('arrowUpRight', 'term-profile-arrow'))
        btn.append(cue)
      }

      btn.addEventListener('click', () => {
        this.closeProfilePopover()
        if (isCurrent) {
          void this.open()
        } else {
          this.onOpenNewProfileWindow(p.id, this.activeCwd || this.root())
        }
      })
      pop.append(btn)
    }

    if (currentProfile) {
      pop.append(h('div', 'term-profile-section', 'This window'))
      addItem(currentProfile, true)
    }

    if (others.length) {
      if (currentProfile) pop.append(h('div', 'term-profile-sep'))
      pop.append(h('div', 'term-profile-section', 'Other shells (new window)'))
      for (const p of others) addItem(p, false)
    }
  }

  private closeProfilePopover(): void {
    if (!this.profilePopover) return
    this.profilePopover.remove()
    this.profilePopover = null
    this.profileMenuBtn.setAttribute('aria-expanded', 'false')
  }
}
