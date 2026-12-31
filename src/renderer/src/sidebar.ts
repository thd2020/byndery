import type { DetectedIde, GitState, IntegrationStatus } from '../../shared/api'
import type { HistoryEntry } from '../../shared/history'
import { onUiLocaleChange, t, type MessageKey } from '../../shared/i18n/index.ts'
import type { PackStatus } from '../../shared/packs'
import { normalize } from '../../shared/paths'
import { DEFAULT_SETTINGS, type SettingsState } from '../../shared/settings'
import { Emitter, h } from './bridge'
import { GitPanel, type GitPanelDiffRequest } from './git-panel'
import { svgIcon, type IconName } from './icons'
import { PathBar } from './pathbar'
import {
  ExtensionsSidebarView,
  HistorySidebarView,
  IntegrationsSidebarView,
  SearchSidebarView
} from './sidebar-views'
import { FileTree, type FileTreeOptions } from './tree'

export type SidebarTab = 'files' | 'search' | 'changes' | 'history' | 'extensions' | 'integrations'

export type SidebarDiffOpenEvent = GitPanelDiffRequest

export interface SidebarOptions extends FileTreeOptions {
  getSettingsState?: () => SettingsState
  getCurrentCwd?: () => string
  onGitMutated?: () => void
  onOpenFile?: (
    path: string,
    opts?: { pin?: boolean; line?: number; col?: number; preserveFocus?: boolean }
  ) => void
  onOpenDiff?: (req: SidebarDiffOpenEvent) => void
  onOpenFolder?: () => void
  onOpenVirtualTab?: (uri: string, opts?: { pin?: boolean; section?: string }) => void
  onOpenInExternalIde?: () => void
  onPasteToTerminal?: (command: string, run: boolean) => void
  onPacksChanged?: () => void
  onConfirmDiscard?: (title: string, detail: string) => Promise<boolean>
}

const VIEW_TITLE_KEYS: Record<SidebarTab, MessageKey> = {
  files: 'explorer.view.explorer',
  search: 'explorer.view.search',
  changes: 'git.sourceControl',
  history: 'explorer.view.history',
  extensions: 'explorer.view.extensions',
  integrations: 'explorer.view.integrations'
}

/**
 * VS Code Primary Sidebar hosting 6 crisp views driven by the 44px left Activity Bar:
 * 1. Explorer (`files`)
 * 2. Search (`search`)
 * 3. Source Control (`changes`)
 * 4. Command History (`history`)
 * 5. Extensions (`extensions`)
 * 6. Integrations (`integrations`)
 */
export class Sidebar {
  readonly tree: FileTree
  readonly pathBar: PathBar
  readonly gitPanel: GitPanel
  readonly searchView: SearchSidebarView
  readonly historyView: HistorySidebarView
  readonly extensionsView: ExtensionsSidebarView
  readonly integrationsView: IntegrationsSidebarView

  readonly onTabChange = new Emitter<SidebarTab>()
  readonly onCountChange = new Emitter<number>()
  readonly onExtensionsBadgeChange = new Emitter<number>()
  readonly onOpenDiff = new Emitter<SidebarDiffOpenEvent>()
  readonly onRefreshGit = new Emitter<void>()
  readonly onGitMutated = new Emitter<void>()
  readonly onRefreshFiles = new Emitter<void>()
  readonly onResetBaseline = new Emitter<void>()

  private readonly openFileEmitter = new Emitter<{ path: string; pin?: boolean }>()
  private openFileSubs = 0
  readonly onOpenFile = {
    on: (fn: (ev: { path: string; pin?: boolean }) => void): (() => void) => {
      this.openFileSubs++
      const off = this.openFileEmitter.on(fn)
      return () => {
        this.openFileSubs = Math.max(0, this.openFileSubs - 1)
        off()
      }
    },
    emit: (ev: { path: string; pin?: boolean }): void => {
      this.openFileEmitter.emit(ev)
    }
  }

  private activeTab: SidebarTab = 'files'
  private root = ''
  private lastCount = 0

  private titleEl: HTMLElement
  private actionsHost: HTMLElement
  private panes = new Map<SidebarTab, HTMLElement>()
  private followBtn: HTMLButtonElement | null

  constructor(
    private el: HTMLElement,
    private opts: SidebarOptions = {}
  ) {
    this.titleEl =
      (el.querySelector('#sidebar-title') as HTMLElement) ?? h('span', 'sidebar-title', t('explorer.view.explorer'))
    this.actionsHost = (el.querySelector('#sidebar-actions-host') as HTMLElement) ?? h('div', 'sidebar-actions')

    const filesPane = el.querySelector('#sidebar-files-pane') as HTMLDivElement
    const changesPane = el.querySelector('#sidebar-changes-pane') as HTMLDivElement
    const searchPane = (el.querySelector('#sidebar-search-pane') as HTMLDivElement) ?? this.makePane(el, 'sidebar-search-pane')
    const historyPane = (el.querySelector('#sidebar-history-pane') as HTMLDivElement) ?? this.makePane(el, 'sidebar-history-pane')
    const extensionsPane =
      (el.querySelector('#sidebar-extensions-pane') as HTMLDivElement) ?? this.makePane(el, 'sidebar-extensions-pane')
    const integrationsPane =
      (el.querySelector('#sidebar-integrations-pane') as HTMLDivElement) ?? this.makePane(el, 'sidebar-integrations-pane')

    this.panes.set('files', filesPane)
    this.panes.set('search', searchPane)
    this.panes.set('changes', changesPane)
    this.panes.set('history', historyPane)
    this.panes.set('extensions', extensionsPane)
    this.panes.set('integrations', integrationsPane)

    this.followBtn = el.querySelector('#follow-button') as HTMLButtonElement | null

    const emitGitMutated = (): void => {
      this.opts.onGitMutated?.()
      this.onGitMutated.emit()
      this.onRefreshGit.emit()
    }

    this.tree = new FileTree(el.querySelector('#tree') as HTMLElement, {
      ...opts,
      onGitMutated: () => emitGitMutated(),
      onOpenGitDiff: (path) => {
        this.opts.onOpenGitDiff?.(path)
        void this.gitPanel.openGitDiffForPath(path)
      }
    })
    this.pathBar = new PathBar(el.querySelector('#tree-path') as HTMLElement)

    this.gitPanel = new GitPanel(changesPane, {
      getConfirmDiscard: opts.getConfirmDiscard,
      onConfirmDiscard: opts.onConfirmDiscard,
      onOpenDiff: (req) => {
        this.opts.onOpenDiff?.(req)
        this.onOpenDiff.emit(req)
      },
      onOpenFile: (path, pin = true) => {
        if (this.opts.onOpenFile) {
          this.opts.onOpenFile(path, { pin })
        } else if (this.openFileSubs > 0) {
          this.openFileEmitter.emit({ path, pin })
        } else {
          this.tree.open.emit({ path, pin })
        }
      },
      onGitMutated: () => emitGitMutated(),
      onResetBaseline: () => {
        this.onResetBaseline.emit()
      },
      onCountChange: (count) => {
        this.updateBadge(count)
      }
    })

    this.searchView = new SearchSidebarView({
      getRoot: () => this.root,
      onOpenMatch: (req) => {
        this.opts.onOpenFile?.(req.path, {
          pin: req.pin,
          line: req.line,
          col: req.col,
          preserveFocus: req.preserveFocus
        })
      },
      onFilesMutated: () => {
        void this.tree.refresh()
        this.onRefreshFiles.emit()
        emitGitMutated()
      }
    })
    searchPane.append(this.searchView.el)

    this.historyView = new HistorySidebarView({
      getRoot: () => this.root,
      getCwd: () => opts.getCurrentCwd?.() || this.root,
      onOpenHistoryEntry: (entry: HistoryEntry, pin: boolean) => {
        this.opts.onOpenVirtualTab?.(`byndery://history/${entry.id}`, { pin })
      },
      onPasteToTerminal: (cmd, run) => {
        this.opts.onPasteToTerminal?.(cmd, run)
      }
    })
    historyPane.append(this.historyView.el)

    this.extensionsView = new ExtensionsSidebarView({
      onOpenExtensionTab: (packId, pin) => {
        this.opts.onOpenVirtualTab?.(`byndery://extension/${packId}`, { pin })
      },
      onOpenMirrorSettings: () => {
        this.opts.onOpenVirtualTab?.('byndery://settings', { pin: true, section: 'integrations-mirrors' })
      },
      onPacksChanged: () => {
        this.opts.onPacksChanged?.()
      },
      onBadgeChange: (n) => {
        this.onExtensionsBadgeChange.emit(n)
      }
    })
    extensionsPane.append(this.extensionsView.el)

    this.integrationsView = new IntegrationsSidebarView({
      getSettingsState: () =>
        opts.getSettingsState?.() ?? {
          effective: DEFAULT_SETTINGS,
          user: {},
          profiles: [],
          file: ''
        },
      onOpenInExternalIde: () => {
        this.opts.onOpenInExternalIde?.()
      },
      onOpenSettingsSection: (sec) => {
        this.opts.onOpenVirtualTab?.('byndery://settings', { pin: true, section: sec })
      }
    })
    integrationsPane.append(this.integrationsView.el)

    this.applyTabUI()
    onUiLocaleChange(() => this.applyTabUI())
  }

  private makePane(parent: HTMLElement, id: string): HTMLDivElement {
    const d = h('div', 'sidebar-pane')
    d.id = id
    d.hidden = true
    parent.append(d)
    return d
  }

  get tab(): SidebarTab {
    return this.activeTab
  }

  getTab(): SidebarTab {
    return this.activeTab
  }

  get changeCount(): number {
    return this.gitPanel.changeCount
  }

  setTab(tab: SidebarTab): void {
    const changed = this.activeTab !== tab
    this.activeTab = tab
    this.applyTabUI()
    if (changed) this.onTabChange.emit(tab)
    if (tab === 'changes') void this.refreshChanges()
    else if (tab === 'history') void this.historyView.refresh()
    else if (tab === 'extensions') void this.extensionsView.load(false)
    else if (tab === 'integrations') void this.integrationsView.refresh(false)
  }

  private makeActionBtn(icon: IconName, title: string, onClick: () => void): HTMLButtonElement {
    const btn = h('button', 'icon-btn')
    btn.type = 'button'
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.append(svgIcon(icon, 'ic'))
    btn.addEventListener('click', onClick)
    return btn
  }

  private renderHeaderActions(): void {
    this.actionsHost.replaceChildren()
    switch (this.activeTab) {
      case 'files':
        this.actionsHost.append(
          this.makeActionBtn('filePlus', t('explorer.action.newFile'), () => void this.tree.createFile()),
          this.makeActionBtn('folderPlus', t('explorer.action.newFolder'), () => void this.tree.createFolder()),
          this.makeActionBtn('refresh', t('explorer.action.refreshExplorer'), () => {
            void this.tree.refresh()
            this.onRefreshFiles.emit()
            this.onRefreshGit.emit()
          }),
          this.makeActionBtn('collapseAll', t('explorer.action.collapseFolders'), () => this.tree.collapseAll()),
          ...(this.opts.onOpenFolder
            ? [this.makeActionBtn('folderOpen', t('explorer.action.openFolder'), () => this.opts.onOpenFolder?.())]
            : [])
        )
        break
      case 'search':
        this.actionsHost.append(
          this.makeActionBtn('refresh', t('explorer.search.refresh'), () => this.searchView.refresh()),
          this.makeActionBtn('close', t('explorer.search.clearResults'), () => this.searchView.clear()),
          this.makeActionBtn('collapseAll', t('explorer.search.collapseAll'), () => this.searchView.collapseAll())
        )
        break
      case 'changes':
        this.actionsHost.append(
          this.makeActionBtn('refresh', t('git.action.refreshSourceControl'), () => {
            this.onRefreshGit.emit()
            void this.gitPanel.refreshChanges()
          })
        )
        break
      case 'history':
        this.actionsHost.append(
          this.makeActionBtn('refresh', t('explorer.history.refresh'), () => void this.historyView.refresh()),
          this.makeActionBtn('trash', t('explorer.history.clear'), () => void this.historyView.clearHistory())
        )
        break
      case 'extensions':
        this.actionsHost.append(
          this.makeActionBtn('refresh', t('explorer.extensions.refresh'), () => void this.extensionsView.load(true)),
          this.makeActionBtn('sliders', t('explorer.extensions.mirrorsAndSources'), () => {
            this.opts.onOpenVirtualTab?.('byndery://settings', { pin: true, section: 'integrations-mirrors' })
          })
        )
        break
      case 'integrations':
        this.actionsHost.append(
          this.makeActionBtn('refresh', t('explorer.integrations.refresh'), () => void this.integrationsView.refresh(true)),
          this.makeActionBtn('gear', t('explorer.integrations.openSettings'), () => {
            this.opts.onOpenVirtualTab?.('byndery://settings', { pin: true, section: 'integrations-mirrors' })
          })
        )
        break
    }
  }

  private applyTabUI(): void {
    this.titleEl.textContent = t(VIEW_TITLE_KEYS[this.activeTab])
    this.renderHeaderActions()
    for (const [id, pane] of this.panes) {
      pane.hidden = id !== this.activeTab
    }
    this.el.dataset.tab = this.activeTab
  }

  async setRoot(root: string): Promise<void> {
    this.root = normalize(root)
    this.gitPanel.setRoot(this.root)
    this.searchView.setRoot()
    this.updateBadge(0)
    this.pathBar.set(this.root)
    await this.tree.setRoot(this.root)
    if (this.activeTab === 'history') void this.historyView.refresh()
  }

  setGit(state: GitState | null): void {
    this.tree.setGit(state)
    this.gitPanel.setGit(state)
  }

  setPacks(packs: PackStatus[]): void {
    this.extensionsView.setPacks(packs)
  }

  setIntegrationStatus(status: IntegrationStatus | null, ides?: DetectedIde[]): void {
    this.integrationsView.setStatus(status, ides)
  }

  syncSettings(): void {
    this.integrationsView.syncSettings()
  }

  async refreshChanges(): Promise<void> {
    if (!this.root) return
    await this.gitPanel.refreshChanges()
  }

  setActivePath(path: string | null): void {
    this.gitPanel.setActivePath(path)
  }

  setFollowing(following: boolean): void {
    if (this.followBtn) {
      this.followBtn.setAttribute('aria-pressed', String(following))
    }
  }

  private updateBadge(count: number): void {
    if (count !== this.lastCount) {
      this.lastCount = count
      this.onCountChange.emit(count)
    }
  }
}
