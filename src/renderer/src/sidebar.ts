import type { GitState } from '../../shared/api'
import { normalize } from '../../shared/paths'
import { Emitter } from './bridge'
import { GitPanel, type GitPanelDiffRequest } from './git-panel'
import { svgIcon } from './icons'
import { PathBar } from './pathbar'
import { FileTree, type FileTreeOptions } from './tree'

export type SidebarTab = 'files' | 'changes'

export type SidebarDiffOpenEvent = GitPanelDiffRequest

export interface SidebarOptions extends FileTreeOptions {
  onGitMutated?: () => void
  onOpenFile?: (path: string, pin?: boolean) => void
  onOpenDiff?: (req: SidebarDiffOpenEvent) => void
  onConfirmDiscard?: (title: string, detail: string) => Promise<boolean>
}

/**
 * Tabbed `Files | Source Control (N)` sidebar hosting the virtualized `FileTree`
 * and IDE-grade `GitPanel` (staging, commit composer, SVG commit graph, branches,
 * stashes, merge/rebase banners, and Agent Session baseline review).
 */
export class Sidebar {
  readonly tree: FileTree
  readonly pathBar: PathBar
  readonly gitPanel: GitPanel

  readonly onTabChange = new Emitter<SidebarTab>()
  readonly onCountChange = new Emitter<number>()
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

  private tablistEl: HTMLElement | null
  private filesTabBtn: HTMLButtonElement
  private changesTabBtn: HTMLButtonElement
  private changesBadge: HTMLSpanElement
  private filesActionsEl: HTMLDivElement
  private changesActionsEl: HTMLDivElement
  private filesPane: HTMLDivElement
  private changesPane: HTMLDivElement
  private followBtn: HTMLButtonElement | null

  constructor(
    private el: HTMLElement,
    private opts: SidebarOptions = {}
  ) {
    this.tablistEl = el.querySelector('.sidebar-tabs')
    this.filesTabBtn = el.querySelector('#sb-tab-files') as HTMLButtonElement
    this.changesTabBtn = el.querySelector('#sb-tab-changes') as HTMLButtonElement
    this.changesBadge = el.querySelector('#sb-changes-badge') as HTMLSpanElement
    this.filesActionsEl = el.querySelector('#sb-files-actions') as HTMLDivElement
    this.changesActionsEl = el.querySelector('#sb-changes-actions') as HTMLDivElement
    this.filesPane = el.querySelector('#sidebar-files-pane') as HTMLDivElement
    this.changesPane = el.querySelector('#sidebar-changes-pane') as HTMLDivElement
    this.followBtn = el.querySelector('#follow-button') as HTMLButtonElement | null

    // Upgrade the Changes tab label cleanly to "Source Control" while keeping existing IDs & shortcuts intact.
    const changesLabelEl = this.changesTabBtn.querySelector('span:not(#sb-changes-badge)')
    if (changesLabelEl) {
      changesLabelEl.textContent = 'Source Control'
      changesLabelEl.classList.add('sb-tab-label')
    }
    this.changesTabBtn.title = 'Source Control'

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

    this.gitPanel = new GitPanel(this.changesPane, {
      getConfirmDiscard: opts.getConfirmDiscard,
      onConfirmDiscard: opts.onConfirmDiscard,
      onOpenDiff: (req) => {
        this.opts.onOpenDiff?.(req)
        this.onOpenDiff.emit(req)
      },
      onOpenFile: (path, pin = true) => {
        if (this.opts.onOpenFile) {
          this.opts.onOpenFile(path, pin)
        } else if (this.openFileSubs > 0) {
          this.openFileEmitter.emit({ path, pin })
        } else {
          // Seamless fallback to FileTree's open handler wired in main.ts.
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

    this.filesTabBtn.addEventListener('click', () => this.setTab('files'))
    this.changesTabBtn.addEventListener('click', () => this.setTab('changes'))

    // Standard WAI-ARIA tablist keyboard navigation (ArrowLeft/ArrowRight/Home/End).
    this.tablistEl?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault()
        let next: SidebarTab
        if (e.key === 'Home') next = 'files'
        else if (e.key === 'End') next = 'changes'
        else next = this.activeTab === 'files' ? 'changes' : 'files'
        this.setTab(next)
        ;(next === 'files' ? this.filesTabBtn : this.changesTabBtn).focus()
      }
    })

    // Quick action buttons for Files tab
    const btnNewFile = el.querySelector('#sb-new-file') as HTMLButtonElement | null
    const btnNewFolder = el.querySelector('#sb-new-folder') as HTMLButtonElement | null
    const btnRefresh = el.querySelector('#sb-refresh') as HTMLButtonElement | null
    const btnCollapse = el.querySelector('#sb-collapse') as HTMLButtonElement | null

    btnNewFile?.append(svgIcon('filePlus', 'ic'))
    btnNewFolder?.append(svgIcon('folderPlus', 'ic'))
    btnRefresh?.append(svgIcon('refresh', 'ic'))
    btnCollapse?.append(svgIcon('collapseAll', 'ic'))

    btnNewFile?.addEventListener('click', () => {
      this.setTab('files')
      void this.tree.createFile()
    })
    btnNewFolder?.addEventListener('click', () => {
      this.setTab('files')
      void this.tree.createFolder()
    })
    btnRefresh?.addEventListener('click', () => {
      void this.tree.refresh()
      this.onRefreshFiles.emit()
      this.onRefreshGit.emit()
    })
    btnCollapse?.addEventListener('click', () => this.tree.collapseAll())

    // Quick action button for Source Control tab header
    const btnChangesRefresh = el.querySelector('#sb-changes-refresh') as HTMLButtonElement | null
    btnChangesRefresh?.append(svgIcon('refresh', 'ic'))
    btnChangesRefresh?.addEventListener('click', () => {
      this.onRefreshGit.emit()
      void this.gitPanel.refreshChanges()
    })

    this.applyTabUI()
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
    if (this.activeTab === tab) return
    this.activeTab = tab
    this.applyTabUI()
    this.onTabChange.emit(tab)
    if (tab === 'changes') void this.refreshChanges()
  }

  private applyTabUI(): void {
    const isFiles = this.activeTab === 'files'
    this.filesTabBtn.classList.toggle('active', isFiles)
    this.filesTabBtn.setAttribute('aria-selected', String(isFiles))
    this.filesTabBtn.tabIndex = isFiles ? 0 : -1
    this.changesTabBtn.classList.toggle('active', !isFiles)
    this.changesTabBtn.setAttribute('aria-selected', String(!isFiles))
    this.changesTabBtn.tabIndex = isFiles ? -1 : 0
    this.filesActionsEl.hidden = !isFiles
    this.changesActionsEl.hidden = isFiles
    this.filesPane.hidden = !isFiles
    this.changesPane.hidden = isFiles
    this.el.dataset.tab = this.activeTab
  }

  async setRoot(root: string): Promise<void> {
    this.root = normalize(root)
    this.gitPanel.setRoot(this.root)
    this.updateBadge(0)
    this.pathBar.set(this.root)
    await this.tree.setRoot(this.root)
  }

  setGit(state: GitState | null): void {
    this.tree.setGit(state)
    this.gitPanel.setGit(state)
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
    this.changesBadge.textContent = count > 99 ? '99+' : String(count)
    this.changesBadge.hidden = count === 0
    if (count !== this.lastCount) {
      this.lastCount = count
      this.onCountChange.emit(count)
    }
  }
}
