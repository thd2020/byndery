import type { GitCode, GitState, SessionChange } from '../../shared/api'
import { basename, dirname, normalize, relative } from '../../shared/paths'
import { api, Emitter, h } from './bridge'
import { fileIconFor, svgIcon } from './icons'
import { PathBar } from './pathbar'
import { showToast } from './toast'
import { FileTree, type FileTreeOptions } from './tree'

export type SidebarTab = 'files' | 'changes'

export interface SidebarDiffOpenEvent {
  tabName: string
  filePath: string
  originalText: string
  proposedText: string
  source: 'git' | 'session'
  editable?: boolean
}

interface MergedChange {
  path: string
  relPath: string
  source: 'git' | 'session' | 'both'
  gitCode?: GitCode
  added: number
  removed: number
}

const pathKey = (p: string): string => {
  const n = normalize(p)
  return api.platform === 'win32' ? n.toLowerCase() : n
}

/**
 * Tabbed `Files | Changes (N)` sidebar hosting `FileTree` + Agent/Git Changes
 * review with inline Stage, Revert / Discard, Reset Agent Baseline, and 1-click Diff open.
 */
export class Sidebar {
  readonly tree: FileTree
  readonly pathBar: PathBar

  readonly onTabChange = new Emitter<SidebarTab>()
  readonly onCountChange = new Emitter<number>()
  readonly onOpenDiff = new Emitter<SidebarDiffOpenEvent>()
  readonly onRefreshGit = new Emitter<void>()
  readonly onRefreshFiles = new Emitter<void>()
  readonly onResetBaseline = new Emitter<void>()

  private activeTab: SidebarTab = 'files'
  private root = ''
  private gitState: GitState | null = null
  private items: MergedChange[] = []
  private stagedKeys = new Set<string>()
  private changesSeq = 0

  private tablistEl: HTMLElement | null
  private filesTabBtn: HTMLButtonElement
  private changesTabBtn: HTMLButtonElement
  private changesBadge: HTMLSpanElement
  private filesActionsEl: HTMLDivElement
  private changesActionsEl: HTMLDivElement
  private filesPane: HTMLDivElement
  private changesPane: HTMLDivElement
  private changesSummaryEl: HTMLSpanElement
  private changesListEl: HTMLDivElement

  constructor(
    private el: HTMLElement,
    treeOpts: FileTreeOptions = {}
  ) {
    this.tablistEl = el.querySelector('.sidebar-tabs')
    this.filesTabBtn = el.querySelector('#sb-tab-files') as HTMLButtonElement
    this.changesTabBtn = el.querySelector('#sb-tab-changes') as HTMLButtonElement
    this.changesBadge = el.querySelector('#sb-changes-badge') as HTMLSpanElement
    this.filesActionsEl = el.querySelector('#sb-files-actions') as HTMLDivElement
    this.changesActionsEl = el.querySelector('#sb-changes-actions') as HTMLDivElement
    this.filesPane = el.querySelector('#sidebar-files-pane') as HTMLDivElement
    this.changesPane = el.querySelector('#sidebar-changes-pane') as HTMLDivElement
    this.changesSummaryEl = el.querySelector('#changes-summary') as HTMLSpanElement
    this.changesListEl = el.querySelector('#changes-list') as HTMLDivElement

    this.tree = new FileTree(el.querySelector('#tree') as HTMLElement, treeOpts)
    this.pathBar = new PathBar(el.querySelector('#tree-path') as HTMLElement)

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
    const btnNewFile = el.querySelector('#sb-new-file') as HTMLButtonElement
    const btnNewFolder = el.querySelector('#sb-new-folder') as HTMLButtonElement
    const btnRefresh = el.querySelector('#sb-refresh') as HTMLButtonElement
    const btnCollapse = el.querySelector('#sb-collapse') as HTMLButtonElement

    btnNewFile.append(svgIcon('filePlus', 'ic'))
    btnNewFolder.append(svgIcon('folderPlus', 'ic'))
    btnRefresh.append(svgIcon('refresh', 'ic'))
    btnCollapse.append(svgIcon('chevronDown', 'ic'))

    btnNewFile.addEventListener('click', () => {
      this.setTab('files')
      void this.tree.createFile()
    })
    btnNewFolder.addEventListener('click', () => {
      this.setTab('files')
      void this.tree.createFolder()
    })
    btnRefresh.addEventListener('click', () => {
      void this.tree.refresh()
      this.onRefreshFiles.emit()
      this.onRefreshGit.emit()
    })
    btnCollapse.addEventListener('click', () => this.tree.collapseAll())

    // Quick action buttons for Changes tab
    const btnChangesRefresh = el.querySelector('#sb-changes-refresh') as HTMLButtonElement
    const btnResetInline = el.querySelector('#changes-reset-inline') as HTMLButtonElement

    btnChangesRefresh.append(svgIcon('refresh', 'ic'))
    btnChangesRefresh.addEventListener('click', () => {
      this.onRefreshGit.emit()
    })
    btnResetInline.addEventListener('click', () => void this.resetBaseline())

    this.applyTabUI()
  }

  get tab(): SidebarTab {
    return this.activeTab
  }

  get changeCount(): number {
    return this.items.length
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
    this.gitState = null
    this.stagedKeys.clear()
    this.items = []
    this.updateBadge()
    this.renderChanges()
    this.pathBar.set(this.root)
    await this.tree.setRoot(this.root)
  }

  setGit(state: GitState | null): void {
    this.gitState = state
    if (state) {
      const currentFiles = new Set(Object.keys(state.files).map((p) => pathKey(p)))
      for (const k of this.stagedKeys) {
        if (!currentFiles.has(k)) this.stagedKeys.delete(k)
      }
    } else {
      this.stagedKeys.clear()
    }
    this.tree.setGit(state)
    void this.refreshChanges()
  }

  async refreshChanges(): Promise<void> {
    if (!this.root) return
    const seq = ++this.changesSeq
    let sessionList: SessionChange[] = []
    try {
      sessionList = await api.fs.listSessionChanges(this.root)
    } catch {
      sessionList = []
    }
    if (seq !== this.changesSeq) return

    const byKey = new Map<string, MergedChange>()
    for (const sc of sessionList) {
      const p = normalize(sc.path)
      const rel = relative(this.root, p)
      if (rel == null) continue
      const k = pathKey(p)
      byKey.set(k, {
        path: p,
        relPath: sc.relPath || rel || basename(p),
        source: sc.source,
        gitCode: sc.gitCode,
        added: sc.added,
        removed: sc.removed
      })
    }

    if (this.gitState) {
      for (const [rawPath, code] of Object.entries(this.gitState.files)) {
        const p = normalize(rawPath)
        const rel = relative(this.root, p)
        // Filter out git files outside the current workspace root.
        if (rel == null || rel === '') continue
        const k = pathKey(p)
        const existing = byKey.get(k)
        if (existing) {
          existing.gitCode = existing.gitCode ?? code
          if (existing.source === 'session') existing.source = 'both'
        } else {
          byKey.set(k, {
            path: p,
            relPath: rel,
            source: 'git',
            gitCode: code,
            added: 0,
            removed: 0
          })
        }
      }
    }

    this.items = [...byKey.values()].sort((a, b) => {
      const aAgent = a.source !== 'git' ? 0 : 1
      const bAgent = b.source !== 'git' ? 0 : 1
      if (aAgent !== bAgent) return aAgent - bAgent
      return a.relPath.localeCompare(b.relPath)
    })

    this.updateBadge()
    this.renderChanges()
  }

  private updateBadge(): void {
    const n = this.items.length
    this.changesBadge.textContent = n > 99 ? '99+' : String(n)
    this.changesBadge.hidden = n === 0
    this.onCountChange.emit(n)
  }

  private renderChanges(): void {
    const totalAdded = this.items.reduce((acc, x) => acc + x.added, 0)
    const totalRemoved = this.items.reduce((acc, x) => acc + x.removed, 0)
    const countLabel = this.items.length === 1 ? '1 file' : `${this.items.length} files`
    const deltaLabel =
      totalAdded || totalRemoved ? ` · +${totalAdded} −${totalRemoved}` : ''
    this.changesSummaryEl.textContent = `${countLabel}${deltaLabel}`

    if (!this.items.length) {
      const empty = h('div', 'changes-empty')
      empty.append(
        svgIcon('diff', 'changes-empty-ic'),
        h('div', 'changes-empty-title', 'Working tree clean'),
        h('div', 'changes-empty-hint', 'Edits made here or by coding agents appear for side-by-side diff review.')
      )
      this.changesListEl.replaceChildren(empty)
      return
    }

    const frag = document.createDocumentFragment()
    for (const item of this.items) {
      const row = h('div', 'change-item')
      row.setAttribute('role', 'listitem')

      const mainBtn = h('button', 'change-main')
      mainBtn.type = 'button'
      mainBtn.title = `Review diff for ${item.relPath}`

      const name = basename(item.relPath)
      const parent = dirname(item.relPath)
      const ic = svgIcon(fileIconFor(name, false), 'change-ic')

      const textWrap = h('div', 'change-text')
      const topLine = h('div', 'change-top')
      topLine.append(h('span', 'change-name', name))
      if (parent && parent !== '.' && parent !== item.relPath) {
        topLine.append(h('span', 'change-dir', parent))
      }

      const isStaged = item.gitCode === 'A' || this.stagedKeys.has(pathKey(item.path))
      const metaLine = h('div', 'change-meta')
      if (item.source === 'session' || item.source === 'both') {
        metaLine.append(h('span', 'change-pill pill-agent', 'Agent'))
      }
      if (isStaged) {
        metaLine.append(h('span', 'change-pill pill-staged', 'Staged'))
      }
      if (item.gitCode) {
        metaLine.append(h('span', `change-pill pill-git git-${item.gitCode}`, `Git ${item.gitCode}`))
      }
      if (item.added > 0) metaLine.append(h('span', 'change-stat stat-add', `+${item.added}`))
      if (item.removed > 0) metaLine.append(h('span', 'change-stat stat-del', `−${item.removed}`))

      textWrap.append(topLine, metaLine)
      mainBtn.append(ic, textWrap)
      mainBtn.addEventListener('click', () => void this.openDiffFor(item))

      const actions = h('div', 'change-actions')
      const inGitRepo = !!this.gitState?.root

      if (inGitRepo && item.gitCode) {
        const stageBtn = h('button', `icon-btn change-act${isStaged ? ' staged' : ''}`)
        stageBtn.type = 'button'
        stageBtn.title = isStaged ? 'Staged (click to stage latest changes)' : 'Stage file'
        stageBtn.setAttribute('aria-label', isStaged ? `Re-stage ${name}` : `Stage ${name}`)
        stageBtn.append(svgIcon('check', 'ic'))
        stageBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          void this.stageFile(item)
        })
        actions.append(stageBtn)
      }

      const canSessionRevert = item.source === 'session' || item.source === 'both'
      const canGitRevert = inGitRepo && !!item.gitCode && item.gitCode !== 'U'
      const isUntracked = inGitRepo && item.gitCode === 'U'

      if (canSessionRevert || canGitRevert) {
        const useGit = !canSessionRevert && canGitRevert
        const revertBtn = h('button', 'icon-btn change-act danger')
        revertBtn.type = 'button'
        revertBtn.title = useGit ? 'Revert file to Git HEAD' : 'Revert to Agent baseline'
        revertBtn.setAttribute('aria-label', `Revert ${name}`)
        revertBtn.append(svgIcon('undo', 'ic'))
        revertBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          void this.revertFile(item, useGit)
        })
        actions.append(revertBtn)
      } else if (isUntracked) {
        const discardBtn = h('button', 'icon-btn change-act danger')
        discardBtn.type = 'button'
        discardBtn.title = 'Discard untracked file (Move to Trash)'
        discardBtn.setAttribute('aria-label', `Discard untracked file ${name}`)
        discardBtn.append(svgIcon('trash', 'ic'))
        discardBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          void this.discardUntracked(item)
        })
        actions.append(discardBtn)
      }

      row.append(mainBtn, actions)
      frag.append(row)
    }

    this.changesListEl.replaceChildren(frag)
  }

  private async openDiffFor(item: MergedChange): Promise<void> {
    const name = basename(item.path)
    try {
      const current = await api.fs.read(item.path)

      // Guard binary and >8MB files so editable diffs can never wipe binary data.
      if (current.text == null) {
        if (current.reason === 'binary') {
          showToast('Cannot open diff for binary file', 'warn', {
            detail: `${name} is a binary file and cannot be edited in text diff view.`
          })
          return
        }
        if (current.reason === 'too-large') {
          showToast('File too large for diff view', 'warn', {
            detail: `${name} exceeds the 8 MB text diff limit.`
          })
          return
        }
        if (item.gitCode !== 'D') {
          showToast('File is unavailable on disk', 'warn', { detail: name })
          return
        }
      }

      const proposedText = current.text ?? ''
      let originalText: string | null = null
      let source: 'git' | 'session' = item.source === 'git' ? 'git' : 'session'

      if (item.source === 'session' || item.source === 'both') {
        originalText = await api.fs.getBaseline(item.path)
        if (originalText == null && item.gitCode) {
          originalText = await api.git.show(item.path)
          source = 'git'
        }
      } else {
        originalText = await api.git.show(item.path)
        if (originalText == null) {
          const base = await api.fs.getBaseline(item.path)
          if (base != null) {
            originalText = base
            source = 'session'
          }
        }
      }

      const label = source === 'session' ? 'Agent Diff' : 'Git Diff'
      this.onOpenDiff.emit({
        tabName: `${name} (${label})`,
        filePath: item.path,
        originalText: originalText ?? '',
        proposedText,
        source,
        editable: current.text != null
      })
    } catch (err) {
      showToast(`Could not load diff for ${name}`, 'error', { detail: String(err) })
    }
  }

  private async stageFile(item: MergedChange): Promise<void> {
    try {
      await api.git.stageFile(item.path)
      this.stagedKeys.add(pathKey(item.path))
      showToast(`Staged ${basename(item.path)}`, 'success', { durationMs: 2000 })
      this.onRefreshGit.emit()
    } catch (err) {
      showToast(`Could not stage ${basename(item.path)}`, 'error', { detail: String(err) })
    }
  }

  private async discardUntracked(item: MergedChange): Promise<void> {
    const name = basename(item.path)
    const choice = await api.confirm(
      `Discard untracked file "${name}"?`,
      'This new untracked file will be moved to the system trash.',
      ['Move to Trash', 'Cancel']
    )
    if (choice !== 0) return

    try {
      await api.fs.trash(item.path)
      this.stagedKeys.delete(pathKey(item.path))
      showToast(`Discarded ${name}`, 'info', { durationMs: 2200 })
      await this.tree.changed([item.path])
      this.onRefreshGit.emit()
    } catch (err) {
      showToast(`Could not discard ${name}`, 'error', { detail: String(err) })
    }
  }

  private async revertFile(item: MergedChange, useGit: boolean): Promise<void> {
    const name = basename(item.path)
    const choice = await api.confirm(
      `Revert ${name}?`,
      useGit
        ? 'Unstaged changes in this file will be discarded and restored from Git HEAD.'
        : 'Changes in this file will be overwritten with the saved Agent baseline snapshot.',
      ['Revert', 'Cancel']
    )
    if (choice !== 0) return

    try {
      if (useGit) {
        await api.git.revertFile(item.path)
      } else {
        const baseline = await api.fs.getBaseline(item.path)
        if (baseline == null) {
          if (item.gitCode === 'U') {
            await this.discardUntracked(item)
            return
          }
          showToast('No baseline snapshot available', 'warn', { detail: name })
          return
        }
        const cur = await api.fs.read(item.path).catch(() => null)
        await api.fs.write(item.path, baseline, {
          bom: cur?.bom,
          eol: cur?.eol
        })
      }
      this.stagedKeys.delete(pathKey(item.path))
      showToast(`Reverted ${name}`, 'info', { durationMs: 2200 })
      this.onRefreshGit.emit()
    } catch (err) {
      showToast(`Could not revert ${name}`, 'error', { detail: String(err) })
    }
  }

  private async resetBaseline(): Promise<void> {
    if (!this.root) return
    try {
      await api.fs.resetBaselines(this.root)
      this.onResetBaseline.emit()
      showToast('Agent baseline reset', 'info', {
        detail: 'Current files are now the baseline for session changes.',
        durationMs: 2400
      })
      await this.refreshChanges()
    } catch (err) {
      showToast('Could not reset baseline', 'error', { detail: String(err) })
    }
  }
}
