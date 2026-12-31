import type { DetectedIde, DirEntry, GitCode, GitFileEntry, GitState } from '../../shared/api'
import { onUiLocaleChange, t } from '../../shared/i18n/index.ts'
import { basename, dirname, join, normalize, relative } from '../../shared/paths'
import { api, Emitter, h, isMac } from './bridge'
import { popupMenu, type RichMenuItem } from './context-menu'
import { fileIconFor, fileIconToneClass, svgIcon, type IconName } from './icons'
import { revealInOsLabel, toOsPath } from './pathbar'
import { TreeSelectionModel, type TreeOpenRequest, type TreeRowItem } from './settings/workbench-model'
import { showToast } from './toast'
import {
  canDropTreeItemsIntoDir,
  filterTopLevelDragItems,
  filterTopLevelPaths,
  isSelfOrDescendantPath
} from './tree-dnd-model'

interface Row {
  entry: DirEntry
  depth: number
}

export interface FileTreeOptions {
  getDefaultIde?: () => string
  getCustomIdeCommand?: () => string
  getConfirmDelete?: () => boolean
  getConfirmDiscard?: () => boolean
  getDetectedIdes?: () => Promise<DetectedIde[]>
  onGitMutated?: () => void
  onOpenGitDiff?: (path: string) => void
  isTerminalAt?: (dir: string) => boolean
}

const OVERSCAN = 8

const pathKey = (p: string): string => {
  const n = normalize(p)
  return api.platform === 'win32' ? n.toLowerCase() : n
}

const samePath = (a: string, b: string): boolean => pathKey(a) === pathKey(b)

/**
 * Virtualized file tree with multi-selection (Ctrl+Click multi-tab open,
 * Shift+Click range select, Middle-click open, Escape collapse, Mod+A),
 * pointer drag-to-terminal / drag-to-editor / drag-to-folder, inline rename/create,
 * and IDE handoff.
 */
export class FileTree {
  root = ''
  private children = new Map<string, DirEntry[]>()
  private dirPaths = new Map<string, string>()
  private expanded = new Set<string>()
  private rows: Row[] = []
  private readonly selection = new TreeSelectionModel(api.platform === 'win32')
  private cwd: string | null = null
  private gitRoot: string | null = null
  private gitFiles = new Map<string, GitCode>()
  private gitEntries = new Map<string, GitFileEntry>()
  private dirtyDirs = new Map<string, GitCode>()
  private ignored = new Set<string>()
  private showHidden = false
  private spacer = h('div', 'spacer-rows')
  private pool: HTMLDivElement[] = []
  private renaming: string | null = null
  private cancelActiveRename: (() => void) | null = null
  private cancelActiveCreate: (() => void) | null = null
  private frame = 0
  private rowH = 24
  private suppressNextClick = false
  private autoExpandTimer = 0
  private autoExpandDir: string | null = null
  private extHoverRowEl: HTMLElement | null = null
  private extHoverRoot = false

  readonly open = new Emitter<TreeOpenRequest>()
  readonly sendToTerminal = new Emitter<string[]>()
  readonly dropOnTerminal = new Emitter<{ path: string; paths?: string[]; x: number; y: number }>()
  readonly dropOnEditor = new Emitter<string>()
  readonly openInIde = new Emitter<{ path: string; ideId: string }>()
  readonly cdToFolder = new Emitter<string>()
  readonly enter = new Emitter<string>()
  readonly terminalHere = new Emitter<string>()
  readonly agentHere = new Emitter<{ dir: string; command: string }>()
  readonly gitMutated = new Emitter<void>()
  readonly openGitDiff = new Emitter<string>()

  constructor(
    private el: HTMLElement,
    private opts: FileTreeOptions = {}
  ) {
    el.setAttribute('aria-multiselectable', 'true')
    el.append(this.spacer)
    el.addEventListener('scroll', () => this.paint())
    new ResizeObserver(() => {
      this.syncRowHeight()
      this.paint()
    }).observe(el)
    el.addEventListener('keydown', (e) => this.onKey(e))
    el.addEventListener('contextmenu', (e) => {
      if (e.target === el || e.target === this.spacer) {
        e.preventDefault()
        void this.menu(null)
      }
    })
    onUiLocaleChange(() => {
      const cdLabel = t('explorer.goToFolderInTerminal')
      for (const rowEl of this.pool) {
        const cdBtn = rowEl.querySelector<HTMLButtonElement>('.row-cd-btn')
        if (cdBtn) {
          cdBtn.title = cdLabel
          cdBtn.setAttribute('aria-label', cdLabel)
        }
      }
      this.paint()
    })
  }

  get selectedPath(): string | null {
    return this.selection.primaryPath
  }

  get selectedPaths(): string[] {
    return this.selection.selectedPaths
  }

  private visibleRowItems(): TreeRowItem[] {
    return this.rows.map((r) => ({ path: r.entry.path, dir: r.entry.dir }))
  }

  private syncRowHeight(): void {
    const raw = parseFloat(getComputedStyle(this.el).getPropertyValue('--row'))
    const next = Number.isFinite(raw) && raw >= 20 ? Math.round(raw) : 24
    if (next !== this.rowH) {
      this.rowH = next
      this.spacer.style.height = `${this.rows.length * this.rowH}px`
    }
  }

  private cancelInlineInputs(): void {
    this.cancelActiveRename?.()
    this.cancelActiveRename = null
    this.cancelActiveCreate?.()
    this.cancelActiveCreate = null
    this.renaming = null
  }

  setShowHidden(show: boolean): void {
    if (this.showHidden === show) return
    this.showHidden = show
    this.rebuild()
  }

  async setRoot(root: string): Promise<void> {
    this.cancelInlineInputs()
    this.root = normalize(root)
    this.children.clear()
    this.dirPaths.clear()
    this.expanded = new Set([pathKey(this.root)])
    this.selection.clear()
    this.gitRoot = null
    this.gitFiles.clear()
    this.gitEntries.clear()
    this.dirtyDirs.clear()
    this.ignored.clear()
    this.el.scrollTop = 0
    this.el.removeAttribute('aria-activedescendant')
    await this.load(this.root)
    this.rebuild()
  }

  async refresh(): Promise<void> {
    if (!this.root) return
    const loadedDirs = [...this.dirPaths.values()]
    if (!loadedDirs.length) loadedDirs.push(this.root)
    await Promise.all(loadedDirs.map((d) => this.load(d)))
    this.rebuild()
  }

  selectedDir(): string {
    const primary = this.selection.primaryPath
    if (!primary) return this.root
    const row = this.rows.find((r) => samePath(r.entry.path, primary))
    if (!row) return this.root
    return row.entry.dir ? row.entry.path : dirname(row.entry.path)
  }

  async createFile(dir?: string): Promise<void> {
    await this.startCreate(dir ?? this.selectedDir(), false)
  }

  async createFolder(dir?: string): Promise<void> {
    await this.startCreate(dir ?? this.selectedDir(), true)
  }

  private async load(dir: string): Promise<void> {
    const norm = normalize(dir)
    const key = pathKey(norm)
    this.dirPaths.set(key, norm)
    try {
      const entries = await api.fs.list(norm)
      this.children.set(
        key,
        entries.map((e) => ({ ...e, path: normalize(e.path) }))
      )
    } catch (err) {
      this.children.set(key, [])
      showToast(t('explorer.tree.couldNotListFolder'), 'error', { detail: `${toOsPath(norm)}: ${String(err)}` })
    }
  }

  private rebuild(): void {
    this.syncRowHeight()
    const rows: Row[] = []
    const walk = (dir: string, depth: number): void => {
      const key = pathKey(dir)
      for (const e of this.children.get(key) ?? []) {
        if (!this.showHidden && e.name.startsWith('.')) continue
        rows.push({ entry: e, depth })
        const ek = pathKey(e.path)
        if (e.dir && this.expanded.has(ek) && this.children.has(ek)) walk(e.path, depth + 1)
      }
    }
    if (this.root) walk(this.root, 0)
    this.rows = rows
    this.spacer.style.height = `${rows.length * this.rowH}px`
    this.paint()
  }

  private paint(): void {
    cancelAnimationFrame(this.frame)
    this.frame = requestAnimationFrame(() => this.paintNow())
  }

  private paintNow(): void {
    this.syncRowHeight()
    const top = this.el.scrollTop
    const height = this.el.clientHeight
    const from = Math.max(0, Math.floor(top / this.rowH) - OVERSCAN)
    const to = Math.min(this.rows.length, Math.ceil((top + height) / this.rowH) + OVERSCAN)
    const need = to - from

    if (this.renaming) {
      const renameIdx = this.rows.findIndex((r) => samePath(r.entry.path, this.renaming!))
      if (renameIdx < from || renameIdx >= to) {
        this.cancelActiveRename?.()
      }
    }

    while (this.pool.length < need) {
      const r = this.makeRow()
      this.pool.push(r)
      this.spacer.append(r)
    }

    let activeId: string | null = null
    const primary = this.selection.primaryPath
    for (let i = 0; i < this.pool.length; i++) {
      const el = this.pool[i]
      if (i >= need) {
        el.hidden = true
        el.removeAttribute('id')
        const staleInput = el.querySelector('input')
        if (staleInput) staleInput.remove()
        continue
      }
      el.hidden = false
      const rowIdx = from + i
      this.fillRow(el, rowIdx)
      if (primary && samePath(this.rows[rowIdx].entry.path, primary)) {
        activeId = el.id
      }
    }

    if (activeId) this.el.setAttribute('aria-activedescendant', activeId)
    else this.el.removeAttribute('aria-activedescendant')
  }

  private makeRow(): HTMLDivElement {
    const el = h('div', 'row')
    el.setAttribute('role', 'treeitem')
    const tw = h('span', 'twisty')
    tw.append(svgIcon('chevronRight', 'twisty-ic'))
    const icSlot = h('span', 'row-ic')
    const cdBtn = h('button', 'row-cd-btn')
    cdBtn.type = 'button'
    cdBtn.tabIndex = -1
    const cdLabel = t('explorer.goToFolderInTerminal')
    cdBtn.title = cdLabel
    cdBtn.setAttribute('aria-label', cdLabel)
    cdBtn.append(svgIcon('terminal', 'ic'))
    cdBtn.addEventListener('pointerdown', (e) => e.stopPropagation())
    cdBtn.addEventListener('dblclick', (e) => e.stopPropagation())
    cdBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const r = this.rows[Number(el.dataset.i)]
      if (r?.entry.dir) this.cdToFolder.emit(r.entry.path)
    })
    el.append(tw, icSlot, h('span', 'name'), cdBtn, h('span', 'dot'), h('span', 'badge'))

    el.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        // Prevent browser middle-click auto-scroll panning cursor
        e.preventDefault()
      }
    })
    el.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return
      e.preventDefault()
      e.stopPropagation()
      const r = this.rows[Number(el.dataset.i)]
      if (!r) return
      if (!this.selection.isSelected(r.entry.path)) {
        this.selection.selectOnly(r.entry.path)
        this.paint()
      }
      if (r.entry.dir) {
        void this.toggle(r.entry.path)
      } else {
        this.open.emit({ path: r.entry.path, pin: true, preserveFocus: true })
      }
    })
    el.addEventListener('click', (e) => {
      if (this.suppressNextClick) {
        this.suppressNextClick = false
        return
      }
      this.onClick(el, e)
    })
    el.addEventListener('dblclick', (e) => {
      e.preventDefault()
      const mod = isMac ? e.metaKey : e.ctrlKey
      if (mod || e.shiftKey) return
      const r = this.rows[Number(el.dataset.i)]
      if (!r) return
      if (r.entry.dir) this.enter.emit(r.entry.path)
      else this.open.emit({ path: r.entry.path, pin: true })
    })
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const r = this.rows[Number(el.dataset.i)]
      if (!r) return
      if (this.selection.size > 1 && this.selection.isSelected(r.entry.path)) {
        void this.multiMenu()
        return
      }
      this.select(r.entry.path)
      void this.menu(r.entry)
    })
    el.addEventListener('pointerdown', (e) => this.onPointerDown(el, e))
    return el
  }

  private scheduleAutoExpand(dir: string | null): void {
    const norm = dir ? normalize(dir) : null
    if (!norm || this.expanded.has(pathKey(norm))) {
      this.cancelAutoExpand()
      return
    }
    if (this.autoExpandDir && samePath(this.autoExpandDir, norm)) return
    this.cancelAutoExpand()
    this.autoExpandDir = norm
    this.autoExpandTimer = window.setTimeout(() => {
      this.autoExpandTimer = 0
      const target = this.autoExpandDir
      this.autoExpandDir = null
      if (target && !this.expanded.has(pathKey(target))) {
        void this.toggle(target, true)
      }
    }, 500)
  }

  private cancelAutoExpand(): void {
    if (this.autoExpandTimer) {
      window.clearTimeout(this.autoExpandTimer)
      this.autoExpandTimer = 0
    }
    this.autoExpandDir = null
  }

  private findVisibleRowEl(path: string): HTMLDivElement | null {
    for (const el of this.pool) {
      if (el.hidden || el.dataset.i == null) continue
      const row = this.rows[Number(el.dataset.i)]
      if (row && samePath(row.entry.path, path)) return el
    }
    return null
  }

  private resolveTreeDropTargetAt(
    x: number,
    y: number
  ): { dir: string; rowEl: HTMLElement | null; isRoot: boolean; expandableDir: string | null } | null {
    if (!this.root || this.el.hidden) return null
    const stack = document.elementsFromPoint(x, y)
    const overTree = stack.some((node) => node === this.el || node === this.spacer)
    if (!overTree) return null

    const rowEl = stack.find(
      (node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains('row') && this.el.contains(node)
    )
    if (rowEl?.dataset.i != null) {
      const row = this.rows[Number(rowEl.dataset.i)]
      if (row) {
        if (row.entry.dir) {
          return { dir: row.entry.path, rowEl, isRoot: false, expandableDir: row.entry.path }
        }
        const parent = dirname(row.entry.path)
        if (samePath(parent, this.root)) {
          return { dir: this.root, rowEl: null, isRoot: true, expandableDir: null }
        }
        const parentEl = this.findVisibleRowEl(parent)
        return { dir: parent, rowEl: parentEl, isRoot: !parentEl, expandableDir: null }
      }
    }

    return { dir: this.root, rowEl: null, isRoot: true, expandableDir: null }
  }

  /** Highlights the drop target folder under (x, y) during an external OS drag over `#tree`. */
  handleExternalDragOver(x: number, y: number): boolean {
    const hit = this.resolveTreeDropTargetAt(x, y)
    if (!hit) {
      this.clearExternalDrag()
      return false
    }
    if (this.extHoverRowEl && this.extHoverRowEl !== hit.rowEl) {
      this.extHoverRowEl.classList.remove('drop-target')
      this.extHoverRowEl = null
    }
    if (hit.rowEl) {
      if (this.extHoverRoot) {
        this.el.classList.remove('drop-target-root')
        this.extHoverRoot = false
      }
      this.extHoverRowEl = hit.rowEl
      this.extHoverRowEl.classList.add('drop-target')
    } else {
      this.extHoverRoot = true
      this.el.classList.add('drop-target-root')
    }
    this.scheduleAutoExpand(hit.expandableDir)
    return true
  }

  /** Clears external drag hover highlights and pending folder auto-expand timers. */
  clearExternalDrag(): void {
    this.extHoverRowEl?.classList.remove('drop-target')
    this.extHoverRowEl = null
    if (this.extHoverRoot) {
      this.el.classList.remove('drop-target-root')
      this.extHoverRoot = false
    }
    this.cancelAutoExpand()
  }

  clearExternalDragHover(): void {
    this.clearExternalDrag()
  }

  /**
   * Handles an external OS file/folder drop at window coordinates (x, y).
   * Returns `true` synchronously when the drop lands on `#tree` and copies items into the target folder.
   */
  handleExternalDrop(paths: string[], x: number, y: number): boolean {
    const hit = paths.length > 0 ? this.resolveTreeDropTargetAt(x, y) : null
    this.clearExternalDrag()
    if (!hit) return false
    void this.copyExternalPathsInto(paths, hit.dir)
    return true
  }

  private async copyExternalPathsInto(rawPaths: string[], targetDir: string): Promise<void> {
    const isWin = api.platform === 'win32'
    const topPaths = filterTopLevelPaths(rawPaths, isWin)
    if (!topPaths.length) return
    const destDir = normalize(targetDir)
    const copied: string[] = []
    let skippedSelf = 0

    for (const src of topPaths) {
      if (isSelfOrDescendantPath(src, destDir, isWin)) {
        skippedSelf++
        continue
      }
      const name = basename(src)
      const dest = join(destDir, name)
      try {
        const finalPath = await api.fs.copy(src, dest, { autoRename: true })
        copied.push(normalize(finalPath || dest))
      } catch (err) {
        showToast(t('explorer.tree.couldNotCopy', { name }), 'error', { detail: String(err) })
      }
    }

    if (skippedSelf > 0 && copied.length === 0) {
      showToast(t('explorer.tree.cannotCopyIntoSelf'), 'warn', { durationMs: 2200 })
      return
    }

    if (copied.length > 0) {
      await this.load(destDir)
      if (!samePath(destDir, this.root)) {
        this.expanded.add(pathKey(destDir))
      }
      this.rebuild()
      const last = copied[copied.length - 1]
      this.selection.selectOnly(last)
      this.paint()
      const dirLabel = basename(destDir) || destDir
      showToast(
        copied.length === 1
          ? t('explorer.tree.copiedOne', { name: basename(last) })
          : t('explorer.tree.copiedItems', { count: copied.length }),
        'info',
        { detail: dirLabel, durationMs: 2200 }
      )
    }
  }

  private async performInternalTreeDrop(
    dragItems: TreeRowItem[],
    targetDir: string,
    copyMode: boolean
  ): Promise<void> {
    const isWin = api.platform === 'win32'
    const destDir = normalize(targetDir)
    const touched: string[] = [destDir]
    const succeeded: string[] = []

    for (const item of dragItems) {
      if (samePath(item.path, destDir) || (item.dir && isSelfOrDescendantPath(item.path, destDir, isWin))) {
        continue
      }
      const itemName = basename(item.path)
      const dest = join(destDir, itemName)
      if (!copyMode && samePath(item.path, dest)) continue

      try {
        if (copyMode) {
          const finalPath = await api.fs.copy(item.path, dest, { autoRename: true })
          const normFinal = normalize(finalPath || dest)
          touched.push(normFinal)
          succeeded.push(normFinal)
        } else {
          await api.fs.rename(item.path, dest)
          if (item.dir) this.migrateFolderState(item.path, dest)
          touched.push(item.path, dest)
          succeeded.push(dest)
        }
      } catch (err) {
        showToast(
          copyMode
            ? t('explorer.tree.couldNotCopy', { name: itemName })
            : t('explorer.tree.couldNotMove', { name: itemName }),
          'error',
          { detail: String(err) }
        )
      }
    }

    if (!succeeded.length) return
    if (this.children.has(pathKey(destDir))) {
      await this.load(destDir)
    }
    await this.changed(touched)
    this.selection.selectOnly(succeeded[succeeded.length - 1])
    this.paint()
    const dirLabel = basename(destDir) || destDir
    const toastMsg = copyMode
      ? succeeded.length === 1
        ? t('explorer.tree.copiedOne', { name: basename(succeeded[0]) })
        : t('explorer.tree.copiedItems', { count: succeeded.length })
      : succeeded.length === 1
        ? t('explorer.tree.movedOne', { name: basename(succeeded[0]) })
        : t('explorer.tree.movedItems', { count: succeeded.length })
    showToast(toastMsg, 'info', { detail: dirLabel, durationMs: 2200 })
  }

  private onPointerDown(el: HTMLDivElement, e: PointerEvent): void {
    if (e.button !== 0 || this.renaming) return
    if ((e.target as HTMLElement).closest('input, button')) return
    const r = this.rows[Number(el.dataset.i)]
    if (!r) return
    const entry = r.entry
    const isWin = api.platform === 'win32'
    const startX = e.clientX
    const startY = e.clientY
    let lastX = startX
    let lastY = startY
    let copyMode = isMac ? e.altKey : e.ctrlKey
    let dragging = false
    let handedOffToNative = false
    let ghost: HTMLDivElement | null = null
    let ghostHint: HTMLSpanElement | null = null
    let hoverDirEl: HTMLElement | null = null
    let hoverDirPath: string | null = null
    let hoverRootTree = false
    let hoverTermEl: HTMLElement | null = null
    let hoverEditorEl: HTMLElement | null = null

    const rawDragItems =
      this.selection.size > 1 && this.selection.isSelected(entry.path)
        ? this.selection.orderedSelectedItems(this.visibleRowItems())
        : [{ path: entry.path, dir: entry.dir }]
    const dragItems = filterTopLevelDragItems(rawDragItems, isWin)

    const clearHover = (cancelExpand = true): void => {
      hoverDirEl?.classList.remove('drop-target')
      hoverDirEl = null
      hoverDirPath = null
      if (hoverRootTree) {
        this.el.classList.remove('drop-target-root')
        hoverRootTree = false
      }
      hoverTermEl?.classList.remove('drop-target')
      hoverTermEl = null
      hoverEditorEl?.classList.remove('drop-target')
      hoverEditorEl = null
      if (cancelExpand) this.cancelAutoExpand()
    }

    const evaluateHover = (clientX: number, clientY: number): void => {
      if (!ghost || !ghostHint) return
      clearHover(false)
      const stack = document.elementsFromPoint(clientX, clientY)

      const termTarget = stack.find(
        (node): node is HTMLElement =>
          node instanceof HTMLElement &&
          !node.hidden &&
          (node.classList.contains('term-pane') || node.id === 'term-host' || node.id === 'terminals')
      )
      if (termTarget) {
        this.cancelAutoExpand()
        const highlight =
          termTarget.id === 'terminals' ? (document.getElementById('term-host') ?? termTarget) : termTarget
        hoverTermEl = highlight
        hoverTermEl.classList.add('drop-target')
        ghostHint.textContent =
          dragItems.length > 1
            ? t('explorer.tree.dragInsertPaths', { count: dragItems.length })
            : t('explorer.tree.dragInsertInTerminal')
        ghostHint.hidden = false
        return
      }

      const dragFiles = dragItems.filter((it) => !it.dir)
      if (dragFiles.length > 0) {
        const editorTarget = stack.find(
          (node): node is HTMLElement => node instanceof HTMLElement && node.id === 'editor' && !node.hidden
        )
        if (editorTarget) {
          this.cancelAutoExpand()
          hoverEditorEl = editorTarget
          hoverEditorEl.classList.add('drop-target')
          ghostHint.textContent =
            dragFiles.length > 1
              ? t('explorer.tree.dragOpenFiles', { count: dragFiles.length })
              : t('explorer.tree.dragOpenInEditor')
          ghostHint.hidden = false
          return
        }
      }

      const hit = this.resolveTreeDropTargetAt(clientX, clientY)
      if (hit) {
        const canAutoExpand =
          hit.expandableDir &&
          !dragItems.some(
            (it) =>
              samePath(it.path, hit.expandableDir!) ||
              (it.dir && isSelfOrDescendantPath(it.path, hit.expandableDir!, isWin))
          )
        this.scheduleAutoExpand(canAutoExpand ? hit.expandableDir : null)

        const mode = copyMode ? 'copy' : 'move'
        if (canDropTreeItemsIntoDir(dragItems, hit.dir, mode, isWin)) {
          hoverDirPath = hit.dir
          if (hit.rowEl) {
            hoverDirEl = hit.rowEl
            hoverDirEl.classList.add('drop-target')
          } else {
            hoverRootTree = true
            this.el.classList.add('drop-target-root')
          }
          const dirLabel = basename(hit.dir) || hit.dir
          ghostHint.textContent = copyMode
            ? t('explorer.tree.dragCopyTo', { target: dirLabel })
            : t('explorer.tree.dragMoveTo', { target: dirLabel })
          ghostHint.hidden = false
          return
        }
        ghostHint.textContent = ''
        ghostHint.hidden = true
        return
      }

      this.cancelAutoExpand()
      ghostHint.textContent = ''
      ghostHint.hidden = true
    }

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('keydown', onKeyEvent, true)
      window.removeEventListener('keyup', onKeyEvent, true)
      document.documentElement.removeEventListener('mouseleave', onLeaveWindow)
      ghost?.remove()
      ghost = null
      document.body.classList.remove('tree-dragging')
      clearHover(true)
    }

    const handoffToNativeDrag = (): void => {
      if (handedOffToNative) return
      handedOffToNative = true
      this.suppressNextClick = true
      cleanup()
      const paths = dragItems.map((it) => it.path)
      void api.fs
        .startDrag(paths, 'copy')
        .then((outcome) => {
          if (outcome === 'moved') void this.refresh()
        })
        .catch((err) => {
          const msg = String(err)
          if (!/cancel/i.test(msg)) {
            showToast(t('explorer.tree.couldNotStartDrag'), 'error', { detail: msg })
          }
        })
        .finally(() => {
          requestAnimationFrame(() => {
            this.suppressNextClick = false
          })
        })
    }

    const onKeyEvent = (ke: KeyboardEvent): void => {
      if (!dragging) return
      if (ke.type === 'keydown' && ke.key === 'Escape') {
        ke.preventDefault()
        ke.stopPropagation()
        onCancel()
        return
      }
      const nextCopy = isMac ? ke.altKey : ke.ctrlKey
      if (nextCopy !== copyMode) {
        copyMode = nextCopy
        evaluateHover(lastX, lastY)
      }
    }

    const onLeaveWindow = (me: MouseEvent): void => {
      if (handedOffToNative) return
      if ((me.buttons & 1) === 0) return
      // Guard against spurious strictly-interior mouseleave events (e.g. transient OS overlays or
      // IME popups) so internal tree drags stay smooth until the pointer actually reaches a window edge.
      const nearEdge =
        me.clientX <= 4 ||
        me.clientY <= 4 ||
        me.clientX >= window.innerWidth - 4 ||
        me.clientY >= window.innerHeight - 4
      if (!nearEdge) return
      if (dragging || Math.hypot(me.clientX - startX, me.clientY - startY) >= 4) {
        handoffToNativeDrag()
      }
    }

    const onMove = (ev: PointerEvent): void => {
      if (handedOffToNative) return
      lastX = ev.clientX
      lastY = ev.clientY
      copyMode = isMac ? ev.altKey : ev.ctrlKey

      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return
        dragging = true
        this.suppressNextClick = true
        ghost = h('div', 'tree-drag-ghost')
        ghost.append(svgIcon(fileIconFor(entry.name, entry.dir, false), 'ic'))
        const label =
          dragItems.length > 1 ? t('explorer.tree.itemCount', { count: dragItems.length }) : entry.name
        ghost.append(h('span', 'ghost-name', label))
        ghostHint = h('span', 'ghost-hint')
        ghost.append(ghostHint)
        document.body.append(ghost)
        document.body.classList.add('tree-dragging')
      }

      const outsideWindow =
        ev.clientX <= 1 ||
        ev.clientY <= 1 ||
        ev.clientX >= window.innerWidth - 1 ||
        ev.clientY >= window.innerHeight - 1
      if (outsideWindow) {
        handoffToNativeDrag()
        return
      }

      if (!ghost || !ghostHint) return
      ghost.style.transform = `translate(${ev.clientX + 14}px, ${ev.clientY + 12}px)`
      evaluateHover(ev.clientX, ev.clientY)
    }

    const onUp = (ev: PointerEvent): void => {
      if (handedOffToNative) return
      const targetTerm = hoverTermEl
      const targetEditor = hoverEditorEl
      const targetDir = hoverDirPath
      const isCopy = isMac ? ev.altKey : ev.ctrlKey
      const wasDragging = dragging
      cleanup()
      if (!wasDragging) return
      requestAnimationFrame(() => {
        this.suppressNextClick = false
      })
      if (targetTerm) {
        const paths = dragItems.map((it) => it.path)
        this.dropOnTerminal.emit({ path: paths[0], paths, x: ev.clientX, y: ev.clientY })
        return
      }
      if (targetEditor) {
        for (const it of dragItems) {
          if (!it.dir) this.dropOnEditor.emit(it.path)
        }
        return
      }
      if (targetDir && canDropTreeItemsIntoDir(dragItems, targetDir, isCopy ? 'copy' : 'move', isWin)) {
        void this.performInternalTreeDrop(dragItems, targetDir, isCopy)
      }
    }

    const onCancel = (): void => {
      cleanup()
      this.suppressNextClick = false
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
    window.addEventListener('keydown', onKeyEvent, true)
    window.addEventListener('keyup', onKeyEvent, true)
    document.documentElement.addEventListener('mouseleave', onLeaveWindow)
  }

  private fillRow(el: HTMLDivElement, i: number): void {
    const { entry, depth } = this.rows[i]
    const ek = pathKey(entry.path)
    const isOpen = entry.dir && this.expanded.has(ek)
    const isSelected = this.selection.isSelected(entry.path)
    const isPrimary = !!this.selection.primaryPath && samePath(entry.path, this.selection.primaryPath)
    const isCwd = this.opts.isTerminalAt
      ? entry.dir && this.opts.isTerminalAt(entry.path)
      : !!this.cwd && samePath(entry.path, this.cwd)
    const isRenaming = !!this.renaming && samePath(entry.path, this.renaming)

    el.id = `tree-row-${i}`
    el.dataset.i = String(i)
    el.style.top = `${i * this.rowH}px`
    el.style.paddingLeft = `${8 + depth * 14}px`
    const code = this.gitFiles.get(ek)
    const roll = entry.dir ? this.dirtyDirs.get(ek) : undefined
    const cls = ['row']
    if (entry.dir) cls.push('dir')
    if (isOpen) cls.push('open')
    if (isSelected) cls.push('selected', 'is-selected')
    if (isPrimary) cls.push('is-primary')
    if (isCwd) cls.push('cwd')
    if (code) cls.push(`git-${code}`)
    if (roll) cls.push(roll === 'C' ? 'has-C' : roll === 'U' || roll === 'A' ? 'has-U' : 'has-M')
    if (this.isIgnored(entry.path)) cls.push('ignored')
    if (isRenaming) cls.push('renaming')
    el.className = cls.join(' ')
    el.setAttribute('aria-selected', String(isSelected))
    if (entry.dir) el.setAttribute('aria-expanded', String(isOpen))
    else el.removeAttribute('aria-expanded')

    const tw = el.querySelector<HTMLElement>('.twisty')
    const icSlot = el.querySelector<HTMLElement>('.row-ic')
    const name = el.querySelector<HTMLElement>('.name')
    const cdBtn = el.querySelector<HTMLButtonElement>('.row-cd-btn')
    const dot = el.querySelector<HTMLElement>('.dot')
    const badge = el.querySelector<HTMLElement>('.badge')
    if (tw) tw.style.visibility = entry.dir ? 'visible' : 'hidden'

    const iconName: IconName = fileIconFor(entry.name, entry.dir, isOpen)
    if (icSlot && icSlot.dataset.icon !== iconName) {
      icSlot.dataset.icon = iconName
      icSlot.className = `row-ic ic-${iconName} ${fileIconToneClass(iconName)}`
      icSlot.replaceChildren(svgIcon(iconName, 'ic'))
    }

    if (name) name.textContent = entry.name
    if (cdBtn) cdBtn.hidden = !entry.dir || isRenaming || isCwd
    if (dot) dot.style.display = roll ? '' : 'none'
    if (badge) badge.textContent = code && !entry.dir ? code : ''
    el.title = entry.symlink ? t('explorer.tree.symlinkTooltip', { path: toOsPath(entry.path) }) : ''
    const input = el.querySelector('input')
    if (!isRenaming && input) input.remove()
  }

  private isIgnored(p: string): boolean {
    if (!this.ignored.size) return false
    const rootLen = this.root.length
    for (let d = normalize(p); d.length >= rootLen; d = dirname(d)) {
      if (this.ignored.has(pathKey(d))) return true
      if (d === dirname(d)) break
    }
    return false
  }

  private onClick(el: HTMLDivElement, e: MouseEvent): void {
    const r = this.rows[Number(el.dataset.i)]
    if (!r) return
    const mod = isMac ? e.metaKey : e.ctrlKey

    if (e.shiftKey) {
      this.selection.rangeSelect(this.visibleRowItems(), r.entry.path)
      this.paint()
      this.el.focus()
      return
    }

    if (mod) {
      const { open } = this.selection.toggleClick({ path: r.entry.path, dir: r.entry.dir })
      this.paint()
      this.el.focus()
      if (open) {
        this.open.emit(open)
      }
      return
    }

    const openReq = this.selection.plainClick({ path: r.entry.path, dir: r.entry.dir })
    this.paint()
    if (r.entry.dir) {
      if (e.detail > 1) return
      void this.toggle(r.entry.path)
    } else if (e.detail === 1 && openReq) {
      this.open.emit(openReq)
    }
  }

  private select(p: string | null): void {
    this.selection.selectOnly(p ? normalize(p) : null)
    this.paint()
  }

  async toggle(dir: string, force?: boolean): Promise<void> {
    const norm = normalize(dir)
    const key = pathKey(norm)
    const open = force ?? !this.expanded.has(key)
    if (open) {
      this.expanded.add(key)
      if (!this.children.has(key)) await this.load(norm)
    } else {
      this.expanded.delete(key)
    }
    this.rebuild()
  }

  collapseAll(): void {
    this.expanded = new Set([pathKey(this.root)])
    this.rebuild()
    this.el.scrollTop = 0
  }

  async reveal(p: string, select = true): Promise<void> {
    const target = normalize(p)
    const rel = relative(this.root, target)
    if (rel == null || rel === '') return

    const segs = rel.split('/').filter(Boolean)
    if (!this.showHidden && segs.some((seg) => seg.startsWith('.'))) {
      if (select) {
        showToast(t('explorer.tree.itemHiddenTitle'), 'info', {
          detail: t('explorer.tree.itemHiddenDetail', { name: basename(target) }),
          action: {
            label: t('explorer.tree.showHidden'),
            run: () => void api.settings.set(['files', 'showHidden'], true)
          }
        })
      }
      return
    }

    let dir = this.root
    for (const seg of segs.slice(0, -1)) {
      const parentEntries = this.children.get(pathKey(dir))
      const matched = parentEntries?.find((e) =>
        api.platform === 'win32' ? e.name.toLowerCase() === seg.toLowerCase() : e.name === seg
      )
      dir = matched ? matched.path : join(dir, seg)
      const dk = pathKey(dir)
      this.expanded.add(dk)
      if (!this.children.has(dk)) await this.load(dir)
    }
    this.rebuild()
    const i = this.rows.findIndex((r) => samePath(r.entry.path, target))
    if (select) {
      this.selection.selectOnly(i >= 0 ? this.rows[i].entry.path : target)
    }
    if (i >= 0) {
      this.scrollRowIntoView(i)
    }
    this.paint()
  }

  private scrollRowIntoView(index: number): void {
    const top = index * this.rowH
    const view = this.el.clientHeight
    if (view <= 0) return
    if (top < this.el.scrollTop || top + this.rowH > this.el.scrollTop + view) {
      this.el.scrollTop = Math.max(0, top - view / 3)
    }
  }

  async setCwd(cwd: string | null, follow: boolean, expand = true): Promise<void> {
    this.cwd = cwd ? normalize(cwd) : null
    if (follow && this.cwd && !samePath(this.cwd, this.root)) {
      const rel = relative(this.root, this.cwd)
      if (rel) {
        await this.reveal(this.cwd, true)
        if (expand && !this.expanded.has(pathKey(this.cwd))) await this.toggle(this.cwd, true)
      }
    }
    this.paint()
  }

  setGit(state: GitState | null): void {
    this.gitRoot = state?.root ? normalize(state.root) : null
    this.gitFiles.clear()
    this.gitEntries.clear()
    this.ignored.clear()
    this.dirtyDirs.clear()

    if (!state) {
      this.paint()
      return
    }

    if (Array.isArray(state.entries)) {
      for (const e of state.entries) {
        this.gitEntries.set(pathKey(e.path), e)
      }
    }

    for (const ig of state.ignored) {
      this.ignored.add(pathKey(ig))
    }

    const rank: Record<GitCode, number> = { C: 4, D: 3, M: 3, R: 3, A: 1, U: 1 }
    const dirs = new Map<string, GitCode>()
    for (const [rawPath, code] of Object.entries(state.files)) {
      const p = normalize(rawPath)
      this.gitFiles.set(pathKey(p), code)
      if (this.root && relative(this.root, p) == null) continue
      for (let d = dirname(p); this.root && relative(this.root, d) != null; d = dirname(d)) {
        const dk = pathKey(d)
        const cur = dirs.get(dk)
        if (!cur || rank[code] > rank[cur]) dirs.set(dk, code)
        if (samePath(d, this.root) || d === dirname(d)) break
      }
    }
    this.dirtyDirs = dirs
    this.paint()
  }

  async changed(paths: string[]): Promise<void> {
    const dirs = new Map<string, string>()
    for (const raw of paths) {
      const p = normalize(raw)
      const d = dirname(p)
      const dk = pathKey(d)
      const pk = pathKey(p)
      if (this.children.has(dk)) dirs.set(dk, this.dirPaths.get(dk) ?? d)
      if (this.children.has(pk)) dirs.set(pk, this.dirPaths.get(pk) ?? p)
    }
    if (!dirs.size) return
    await Promise.all([...dirs.values()].map((d) => this.load(d)))
    this.rebuild()
  }

  private migrateFolderState(oldPath: string, newPath: string): void {
    const oldNorm = normalize(oldPath)
    const newNorm = normalize(newPath)
    const oldK = pathKey(oldNorm)
    const oldPrefixK = oldK + '/'

    const nextExpanded = new Set<string>()
    for (const k of this.expanded) {
      if (k === oldK) {
        nextExpanded.add(pathKey(newNorm))
      } else if (k.startsWith(oldPrefixK)) {
        const suffix = k.slice(oldK.length)
        nextExpanded.add(pathKey(newNorm + suffix))
      } else {
        nextExpanded.add(k)
      }
    }
    this.expanded = nextExpanded

    const nextChildren = new Map<string, DirEntry[]>()
    const nextDirPaths = new Map<string, string>()
    for (const [k, list] of this.children) {
      const origDir = this.dirPaths.get(k) ?? k
      if (k === oldK || k.startsWith(oldPrefixK)) {
        const rel = relative(oldNorm, origDir) ?? ''
        const updatedDir = rel ? join(newNorm, rel) : newNorm
        const updatedKey = pathKey(updatedDir)
        nextDirPaths.set(updatedKey, updatedDir)
        nextChildren.set(
          updatedKey,
          list.map((child) => {
            const childRel = relative(oldNorm, child.path)
            return childRel != null ? { ...child, path: join(newNorm, childRel) } : child
          })
        )
      } else {
        nextDirPaths.set(k, origDir)
        nextChildren.set(k, list)
      }
    }
    this.children = nextChildren
    this.dirPaths = nextDirPaths
  }

  focus(): void {
    this.el.focus()
    if (!this.selection.primaryPath && this.rows[0]) {
      this.select(this.rows[0].entry.path)
    }
  }

  private openAllSelectedFiles(): void {
    const files = this.selection.selectedFilesInOrder(this.visibleRowItems())
    for (let idx = 0; idx < files.length; idx++) {
      const isLast = idx === files.length - 1
      this.open.emit({ path: files[idx], pin: true, preserveFocus: !isLast })
    }
  }

  private onKey(e: KeyboardEvent): void {
    if (this.renaming) return
    const mod = isMac ? e.metaKey : e.ctrlKey

    if (mod && e.code === 'KeyA' && !e.shiftKey && !e.altKey) {
      e.preventDefault()
      this.selection.selectAll(this.visibleRowItems())
      this.paint()
      return
    }

    if (e.key === 'Escape') {
      if (this.selection.collapseToPrimary()) {
        e.preventDefault()
        e.stopPropagation()
        this.paint()
      }
      return
    }

    const primary = this.selection.primaryPath
    const i = primary ? this.rows.findIndex((r) => samePath(r.entry.path, primary)) : -1
    const r = this.rows[i]
    const pageStep = Math.max(1, Math.floor(this.el.clientHeight / this.rowH) - 1)

    const go = (j: number, extendRange = false): void => {
      if (!this.rows.length) return
      const clamped = Math.max(0, Math.min(this.rows.length - 1, j))
      const t = this.rows[clamped]
      if (!t) return
      if (extendRange) {
        this.selection.rangeSelect(this.visibleRowItems(), t.entry.path)
      } else {
        this.selection.selectOnly(t.entry.path)
      }
      this.scrollRowIntoView(clamped)
      this.paint()
    }

    switch (e.key) {
      case 'ArrowDown':
        go(i + 1, e.shiftKey)
        break
      case 'ArrowUp':
        go(i <= 0 ? 0 : i - 1, e.shiftKey)
        break
      case 'PageDown':
        go(i < 0 ? 0 : i + pageStep, e.shiftKey)
        break
      case 'PageUp':
        go(i < 0 ? 0 : i - pageStep, e.shiftKey)
        break
      case 'Home':
        go(0, e.shiftKey)
        break
      case 'End':
        go(this.rows.length - 1, e.shiftKey)
        break
      case 'ArrowRight':
        if (r?.entry.dir) {
          if (!this.expanded.has(pathKey(r.entry.path))) void this.toggle(r.entry.path, true)
          else go(i + 1)
        }
        break
      case 'ArrowLeft':
        if (r?.entry.dir && this.expanded.has(pathKey(r.entry.path))) void this.toggle(r.entry.path, false)
        else if (r) {
          const parent = dirname(r.entry.path)
          if (!samePath(parent, this.root)) void this.reveal(parent)
        }
        break
      case 'Enter': {
        const selectedFiles = this.selection.selectedFilesInOrder(this.visibleRowItems())
        if (selectedFiles.length >= 2) {
          this.openAllSelectedFiles()
        } else if (r?.entry.dir) {
          void this.toggle(r.entry.path)
        } else if (r) {
          this.open.emit({ path: r.entry.path, pin: true })
        }
        break
      }
      case ' ':
        if (r && !r.entry.dir) this.open.emit({ path: r.entry.path, pin: false, preserveFocus: true })
        break
      case 'F2':
        if (r && this.selection.size <= 1) this.startRename(r.entry)
        break
      case 'Delete':
        if (e.ctrlKey || e.metaKey || e.altKey) return
        if (e.shiftKey) {
          if (this.selection.size > 1) {
            void this.deletePermanentMultiple(this.selection.orderedSelectedItems(this.visibleRowItems()))
          } else if (r) {
            void this.deletePermanent(r.entry)
          }
        } else if (this.selection.size > 1) {
          void this.trashMultiple(this.selection.orderedSelectedItems(this.visibleRowItems()))
        } else if (r) {
          void this.trash(r.entry)
        }
        break
      default:
        return
    }
    e.preventDefault()
  }

  private async multiMenu(): Promise<void> {
    const selectedItems = this.selection.orderedSelectedItems(this.visibleRowItems())
    if (selectedItems.length <= 1) {
      const single = selectedItems[0]
      const matched = single ? this.rows.find((r) => samePath(r.entry.path, single.path))?.entry ?? null : null
      await this.menu(matched)
      return
    }

    const selectedFiles = selectedItems.filter((it) => !it.dir).map((it) => it.path)
    const allPaths = selectedItems.map((it) => it.path)

    let canStage = false
    let canUnstage = false
    if (this.gitRoot) {
      for (const fp of selectedFiles) {
        const ek = pathKey(fp)
        const code = this.gitFiles.get(ek)
        const ge = this.gitEntries.get(ek)
        if (ge ? ge.unstaged || ge.untracked || ge.conflicted : !!code && code !== 'A') canStage = true
        if (ge ? ge.staged : code === 'A') canUnstage = true
      }
    }

    const items: RichMenuItem[] = []
    if (selectedFiles.length > 0) {
      items.push({
        id: 'open-multi',
        label: t('explorer.menu.openFiles', { count: selectedFiles.length }),
        icon: 'files',
        accel: 'Enter'
      })
    }
    items.push(
      {
        id: 'insert-multi',
        label: t('explorer.menu.insertPathsInTerminal', { count: allPaths.length }),
        icon: 'terminal'
      },
      { separator: true },
      { id: 'copy-paths', label: t('explorer.menu.copyPaths'), icon: 'copy' },
      { id: 'copy-rel-paths', label: t('explorer.menu.copyRelativePaths'), icon: 'clipboard' }
    )

    if (this.gitRoot && (canStage || canUnstage)) {
      items.push({ separator: true })
      if (canStage) items.push({ id: 'git:stage-multi', label: t('explorer.menu.stageSelected'), icon: 'plus' })
      if (canUnstage)
        items.push({ id: 'git:unstage-multi', label: t('explorer.menu.unstageSelected'), icon: 'rotateCcw' })
    }

    const recycleMultiLabel =
      api.platform === 'win32'
        ? t('explorer.menu.moveItemsToRecycleBin', { count: selectedItems.length })
        : t('explorer.menu.moveItemsToTrash', { count: selectedItems.length })

    items.push(
      { separator: true },
      {
        id: 'trash-multi',
        label: recycleMultiLabel,
        icon: 'trash',
        accel: 'Delete'
      },
      {
        id: 'delete-permanent-multi',
        label: t('explorer.menu.deleteItemsPermanently', { count: selectedItems.length }),
        icon: 'trash',
        accel: 'Shift+Delete',
        danger: true
      }
    )

    const picked = await popupMenu(items)
    if (!picked) return

    switch (picked) {
      case 'open-multi':
        this.openAllSelectedFiles()
        break
      case 'insert-multi':
        this.sendToTerminal.emit(allPaths)
        break
      case 'copy-paths': {
        const text = allPaths.map((p) => toOsPath(p)).join('\n')
        api.clipboard.write(text)
        showToast(t('explorer.toast.copiedPaths', { count: allPaths.length }), 'info', { durationMs: 2000 })
        break
      }
      case 'copy-rel-paths': {
        const text = allPaths.map((p) => relative(this.root, p) || basename(p)).join('\n')
        api.clipboard.write(text)
        showToast(t('explorer.toast.copiedRelativePaths', { count: allPaths.length }), 'info', { durationMs: 2000 })
        break
      }
      case 'git:stage-multi':
        if (this.gitRoot && selectedFiles.length) {
          try {
            await api.git.stageFiles(this.gitRoot, selectedFiles)
            showToast(t('explorer.toast.stagedFiles', { count: selectedFiles.length }), 'success', {
              durationMs: 1800
            })
            this.notifyGitMutated()
          } catch (err) {
            showToast(t('explorer.toast.couldNotStageSelected'), 'error', { detail: String(err) })
          }
        }
        break
      case 'git:unstage-multi':
        if (this.gitRoot && selectedFiles.length) {
          try {
            await api.git.unstageFiles(this.gitRoot, selectedFiles)
            showToast(t('explorer.toast.unstagedFiles', { count: selectedFiles.length }), 'info', {
              durationMs: 1800
            })
            this.notifyGitMutated()
          } catch (err) {
            showToast(t('explorer.toast.couldNotUnstageSelected'), 'error', { detail: String(err) })
          }
        }
        break
      case 'trash-multi':
        await this.trashMultiple(selectedItems)
        break
      case 'delete-permanent-multi':
        await this.deletePermanentMultiple(selectedItems)
        break
    }
  }

  private pruneFolderCaches(paths: string[]): void {
    const isWin = api.platform === 'win32'
    const normalized = paths.map((p) => normalize(p))
    for (const k of [...this.expanded]) {
      const orig = this.dirPaths.get(k) ?? k
      if (normalized.some((p) => isSelfOrDescendantPath(p, orig, isWin))) {
        this.expanded.delete(k)
      }
    }
    for (const [k, orig] of [...this.dirPaths]) {
      if (normalized.some((p) => isSelfOrDescendantPath(p, orig, isWin))) {
        this.dirPaths.delete(k)
        this.children.delete(k)
      }
    }
  }

  private notifyPathsDeleted(paths: string[], permanent: boolean): void {
    if (!paths.length) return
    window.dispatchEvent(
      new CustomEvent('byndery:paths-deleted', {
        detail: { paths: paths.map((p) => normalize(p)), permanent }
      })
    )
  }

  private async trashMultiple(items: TreeRowItem[]): Promise<void> {
    if (!items.length) return
    const isWin = api.platform === 'win32'
    const topLevel = filterTopLevelDragItems(items, isWin)

    if (this.opts.getConfirmDelete?.() !== false) {
      const preview = topLevel
        .slice(0, 5)
        .map((it) => `• ${basename(it.path)}`)
        .join('\n')
      const more =
        topLevel.length > 5 ? `\n• ${t('explorer.tree.moreItems', { count: topLevel.length - 5 })}` : ''
      const choice = await api.confirm(
        isWin
          ? t('explorer.confirm.moveItemsToRecycleBinTitle', { count: topLevel.length })
          : t('explorer.confirm.moveItemsToTrashTitle', { count: topLevel.length }),
        `${preview}${more}`,
        [isWin ? t('explorer.menu.moveToRecycleBin') : t('explorer.menu.moveToTrash'), t('common.cancel')]
      )
      if (choice !== 0) return
    }

    const deleted: string[] = []
    for (const it of topLevel) {
      try {
        await api.fs.trash(it.path)
        deleted.push(it.path)
      } catch (err) {
        showToast(t('explorer.toast.couldNotDelete', { name: basename(it.path) }), 'error', {
          detail: String(err)
        })
      }
    }
    if (deleted.length) {
      this.selection.clear()
      this.pruneFolderCaches(deleted)
      await this.changed(deleted)
      this.notifyPathsDeleted(deleted, false)
      showToast(
        isWin
          ? t('explorer.toast.movedItemsToRecycleBin', { count: deleted.length })
          : t('explorer.toast.movedItemsToTrash', { count: deleted.length }),
        'info',
        { durationMs: 2200 }
      )
    }
  }

  private async deletePermanentMultiple(items: TreeRowItem[]): Promise<void> {
    if (!items.length) return
    const topLevel = filterTopLevelDragItems(items, api.platform === 'win32')
    if (topLevel.length === 1) {
      const single = topLevel[0]
      await this.deletePermanent({
        path: single.path,
        dir: single.dir,
        name: basename(single.path),
        symlink: false
      })
      return
    }

    // Permanent deletion ALWAYS requires explicit confirmation, ignoring files.confirmDelete.
    const preview = topLevel
      .slice(0, 6)
      .map((it) => `• ${basename(it.path)}`)
      .join('\n')
    const more =
      topLevel.length > 6 ? `\n• ${t('explorer.tree.moreItems', { count: topLevel.length - 6 })}` : ''
    const choice = await api.confirm(
      t('explorer.confirm.deletePermanentMultiTitle', { count: topLevel.length }),
      `${preview}${more}\n\n${t('explorer.confirm.deletePermanentMultiDetail')}`,
      [t('explorer.menu.deletePermanently'), t('common.cancel')]
    )
    if (choice !== 0) return

    const deleted: string[] = []
    for (const it of topLevel) {
      try {
        await api.fs.deletePermanent(it.path)
        deleted.push(it.path)
      } catch (err) {
        showToast(t('explorer.toast.couldNotDeletePermanent', { name: basename(it.path) }), 'error', {
          detail: String(err)
        })
      }
    }
    if (deleted.length) {
      this.selection.clear()
      this.pruneFolderCaches(deleted)
      await this.changed(deleted)
      this.notifyPathsDeleted(deleted, true)
    }
  }

  private async resolveIdes(): Promise<{ primary: DetectedIde | null; available: DetectedIde[] }> {
    try {
      const list = this.opts.getDetectedIdes ? await this.opts.getDetectedIdes() : await api.editors.detect()
      const available = list.filter((i) => i.available)
      const customCmd = this.opts.getCustomIdeCommand?.().trim() ?? ''
      if (customCmd && !available.some((i) => i.id === 'custom')) {
        available.push({
          id: 'custom',
          name: t('explorer.tree.customIde'),
          command: customCmd,
          family: 'custom',
          available: true
        })
      }
      const pref = this.opts.getDefaultIde?.() ?? 'auto'
      const primary =
        (pref && pref !== 'auto' ? available.find((i) => i.id === pref) : null) ?? available[0] ?? null
      return { primary, available }
    } catch {
      return { primary: null, available: [] }
    }
  }

  private async menu(entry: DirEntry | null): Promise<void> {
    const target = entry ?? { path: this.root, dir: true, name: basename(this.root), symlink: false }
    const dir = target.dir ? target.path : dirname(target.path)
    const { primary, available } = await this.resolveIdes()

    const ideItems: RichMenuItem[] = []
    if (primary) {
      ideItems.push({
        id: `ide:${primary.id}`,
        label: t('explorer.menu.openInIde', { name: primary.name }),
        icon: 'externalLink'
      })
    }
    if (available.length > 1) {
      ideItems.push({
        id: 'ide:choose',
        label: t('explorer.menu.openInEllipsis'),
        icon: 'externalLink',
        submenu: available.map((ide) => ({
          id: `ide:${ide.id}`,
          label: ide.name,
          icon: 'externalLink',
          checked: primary?.id === ide.id
        }))
      })
    }

    const gitItems: RichMenuItem[] = []
    if (entry && !entry.dir && this.gitRoot) {
      const ek = pathKey(entry.path)
      const code = this.gitFiles.get(ek)
      const gitEntry = this.gitEntries.get(ek)
      const isUntracked = gitEntry?.untracked ?? code === 'U'
      const isStaged = gitEntry?.staged ?? code === 'A'
      const isUnstaged = gitEntry ? gitEntry.unstaged || gitEntry.untracked || gitEntry.conflicted : !!code && code !== 'A'

      if (code && !isUntracked) {
        gitItems.push({ id: 'git:diff', label: t('explorer.menu.compareWithGitHead'), icon: 'diff' })
      }
      if (isUnstaged) {
        gitItems.push({ id: 'git:stage', label: t('git.action.stageFile'), icon: 'plus' })
      }
      if (isStaged) {
        gitItems.push({ id: 'git:unstage', label: t('git.action.unstageFile'), icon: 'rotateCcw' })
      }
      if (code || gitEntry) {
        gitItems.push({ id: 'git:discard', label: t('git.action.discardChanges'), icon: 'undo', danger: true })
      }
    }

    const items: RichMenuItem[] = [
      ...(entry && !entry.dir ? [{ id: 'open', label: t('common.open'), icon: 'file' }] : []),
      ...(entry?.dir ? [{ id: 'enter', label: t('explorer.menu.openAsWorkspaceRoot'), icon: 'folderOpen' }] : []),
      ...ideItems,
      ...(gitItems.length ? [{ separator: true }, ...gitItems] : []),
      ...(entry || ideItems.length || gitItems.length ? [{ separator: true }] : []),
      ...(!entry && !samePath(dirname(this.root), this.root)
        ? [{ id: 'up', label: t('explorer.menu.parentFolder'), icon: 'folderUp', accel: 'Alt+Up' }]
        : []),
      {
        id: 'cd-here',
        label: t('explorer.menu.goToFolderInTerminal'),
        icon: 'terminal',
        enabled: !(this.opts.isTerminalAt ? this.opts.isTerminalAt(dir) : !!this.cwd && samePath(dir, this.cwd))
      },
      { id: 'terminal', label: t('explorer.menu.openInIntegratedTerminal'), icon: 'terminal' },
      { id: 'agent:claude', label: t('explorer.menu.runClaudeCodeHere'), icon: 'sparkle' },
      { id: 'agent:codex', label: t('explorer.menu.runCodexHere'), icon: 'sparkle' },
      { separator: true },
      { id: 'new-file', label: t('explorer.menu.newFile'), icon: 'filePlus' },
      { id: 'new-folder', label: t('explorer.menu.newFolder'), icon: 'folderPlus' },
      { separator: true },
      { id: 'insert', label: t('explorer.menu.insertPathInTerminal'), icon: 'arrowRight' },
      { id: 'copy', label: t('explorer.menu.copyPath'), icon: 'copy', accel: 'Mod+Shift+C' },
      { id: 'copy-rel', label: t('explorer.menu.copyRelativePath'), icon: 'clipboard' },
      { id: 'reveal', label: revealInOsLabel(), icon: 'folderOpen' },
      ...(entry
        ? [
            { separator: true },
            { id: 'rename', label: t('explorer.menu.rename'), icon: 'edit', accel: 'F2' },
            {
              id: 'trash',
              label:
                api.platform === 'win32'
                  ? t('explorer.menu.moveToRecycleBin')
                  : t('explorer.menu.moveToTrash'),
              icon: 'trash',
              accel: 'Delete'
            },
            {
              id: 'delete-permanent',
              label: t('explorer.menu.deletePermanently'),
              icon: 'trash',
              accel: 'Shift+Delete',
              danger: true
            }
          ]
        : [])
    ]

    const id = await popupMenu(items)
    if (!id) return

    if (id.startsWith('ide:')) {
      this.openInIde.emit({ path: target.path, ideId: id.slice(4) })
      return
    }

    switch (id) {
      case 'open':
        this.open.emit({ path: target.path, pin: true })
        break
      case 'enter':
        this.enter.emit(target.path)
        break
      case 'git:diff':
        if (entry) {
          this.opts.onOpenGitDiff?.(entry.path)
          this.openGitDiff.emit(entry.path)
        }
        break
      case 'git:stage':
        if (entry) {
          try {
            await api.git.stageFile(entry.path)
            showToast(t('explorer.toast.stagedFile', { name: entry.name }), 'success', { durationMs: 1800 })
            this.notifyGitMutated()
          } catch (err) {
            showToast(t('git.toast.couldNotStageFile', { name: entry.name }), 'error', { detail: String(err) })
          }
        }
        break
      case 'git:unstage':
        if (entry) {
          try {
            await api.git.unstageFile(entry.path)
            showToast(t('explorer.toast.unstagedFile', { name: entry.name }), 'info', { durationMs: 1800 })
            this.notifyGitMutated()
          } catch (err) {
            showToast(t('git.toast.couldNotUnstageFile', { name: entry.name }), 'error', { detail: String(err) })
          }
        }
        break
      case 'git:discard':
        if (entry) void this.discardGitFile(entry)
        break
      case 'up':
        this.enter.emit(dirname(this.root))
        break
      case 'cd-here':
        this.cdToFolder.emit(dir)
        break
      case 'terminal':
        this.terminalHere.emit(dir)
        break
      case 'agent:claude':
      case 'agent:codex':
        this.agentHere.emit({ dir, command: id.slice(6) })
        break
      case 'new-file':
      case 'new-folder':
        void this.startCreate(dir, id === 'new-folder')
        break
      case 'insert':
        this.sendToTerminal.emit([target.path])
        break
      case 'copy': {
        const osPath = toOsPath(target.path)
        api.clipboard.write(osPath)
        showToast(t('explorer.toast.copiedPath', { path: osPath }), 'info', { durationMs: 2200 })
        break
      }
      case 'copy-rel': {
        const relPath = relative(this.root, target.path) || '.'
        api.clipboard.write(relPath)
        showToast(t('explorer.toast.copiedRelativePath', { path: relPath }), 'info', { durationMs: 2000 })
        break
      }
      case 'reveal':
        api.fs.reveal(target.path)
        break
      case 'rename':
        if (entry) this.startRename(entry)
        break
      case 'trash':
        if (entry) void this.trash(entry)
        break
      case 'delete-permanent':
        if (entry) void this.deletePermanent(entry)
        break
    }
  }

  private notifyGitMutated(): void {
    this.opts.onGitMutated?.()
    this.gitMutated.emit()
    window.dispatchEvent(new CustomEvent('byndery:git-mutated'))
  }

  private async discardGitFile(entry: DirEntry): Promise<void> {
    const ek = pathKey(entry.path)
    const code = this.gitFiles.get(ek)
    const gitEntry = this.gitEntries.get(ek)
    const isUntracked = gitEntry?.untracked ?? code === 'U'

    if (this.opts.getConfirmDiscard?.() !== false) {
      const choice = await api.confirm(
        isUntracked
          ? t('git.confirm.discardUntrackedTitle', { name: entry.name })
          : t('git.confirm.discardFileTitle', { name: entry.name }),
        isUntracked ? t('git.confirm.discardUntrackedDetail') : t('explorer.confirm.discardFileDetail'),
        [t('git.action.discard'), t('common.cancel')]
      )
      if (choice !== 0) return
    }

    try {
      if (isUntracked) await api.fs.trash(entry.path)
      else await api.git.revertFile(entry.path)
      await this.changed([entry.path])
      showToast(t('git.toast.discardedFile', { name: entry.name }), 'info', { durationMs: 2000 })
      this.notifyGitMutated()
    } catch (err) {
      showToast(t('git.toast.couldNotDiscardFile', { name: entry.name }), 'error', { detail: String(err) })
    }
  }

  private async trash(entry: DirEntry): Promise<void> {
    const isWin = api.platform === 'win32'
    if (this.opts.getConfirmDelete?.() !== false) {
      const choice = await api.confirm(
        isWin
          ? t('explorer.confirm.moveToRecycleBinTitle', { name: entry.name })
          : t('explorer.confirm.moveToTrashTitle', { name: entry.name }),
        entry.dir
          ? isWin
            ? t('explorer.confirm.moveFolderToRecycleBinDetail')
            : t('explorer.confirm.moveFolderToTrashDetail')
          : isWin
            ? t('explorer.confirm.moveFileToRecycleBinDetail')
            : t('explorer.confirm.moveFileToTrashDetail'),
        [isWin ? t('explorer.menu.moveToRecycleBin') : t('explorer.menu.moveToTrash'), t('common.cancel')]
      )
      if (choice !== 0) return
    }
    try {
      await api.fs.trash(entry.path)
      if (this.selection.isSelected(entry.path)) this.selection.clear()
      this.pruneFolderCaches([entry.path])
      await this.changed([entry.path])
      this.notifyPathsDeleted([entry.path], false)
      showToast(
        isWin
          ? t('explorer.toast.movedToRecycleBin', { name: entry.name })
          : t('explorer.toast.movedToTrash', { name: entry.name }),
        'info',
        { durationMs: 2200 }
      )
    } catch (err) {
      showToast(t('explorer.toast.couldNotDelete', { name: entry.name }), 'error', { detail: String(err) })
    }
  }

  private async deletePermanent(entry: DirEntry): Promise<void> {
    // Permanent deletion ALWAYS requires explicit confirmation, ignoring files.confirmDelete.
    const choice = await api.confirm(
      t('explorer.confirm.deletePermanentTitle', { name: entry.name }),
      entry.dir
        ? t('explorer.confirm.deletePermanentFolderDetail', { path: toOsPath(entry.path) })
        : t('explorer.confirm.deletePermanentFileDetail', { path: toOsPath(entry.path) }),
      [t('explorer.menu.deletePermanently'), t('common.cancel')]
    )
    if (choice !== 0) return
    try {
      await api.fs.deletePermanent(entry.path)
      if (this.selection.isSelected(entry.path)) this.selection.clear()
      this.pruneFolderCaches([entry.path])
      await this.changed([entry.path])
      this.notifyPathsDeleted([entry.path], true)
    } catch (err) {
      showToast(t('explorer.toast.couldNotDeletePermanent', { name: entry.name }), 'error', {
        detail: String(err)
      })
    }
  }

  private async startCreate(dir: string, folder: boolean): Promise<void> {
    this.cancelInlineInputs()
    const targetDir = normalize(dir)
    if (!samePath(targetDir, this.root)) await this.toggle(targetDir, true)
    const name = await this.prompt(targetDir, folder ? 'folder' : 'file')
    if (!name) return
    if (name === '.' || name === '..' || /[\\/]/.test(name)) {
      showToast(t('explorer.tree.invalidName'), 'warn', { detail: t('explorer.tree.invalidNameDetail') })
      return
    }
    const p = join(targetDir, name)
    try {
      await api.fs.create(p, folder)
    } catch (err) {
      showToast(folder ? t('explorer.tree.couldNotCreateFolder') : t('explorer.tree.couldNotCreateFile'), 'error', {
        detail: String(err)
      })
      return
    }
    await this.load(targetDir)
    this.rebuild()
    await this.reveal(p)
    if (!folder) this.open.emit({ path: p, pin: true })
  }

  private prompt(dir: string, kind: string): Promise<string | null> {
    this.cancelInlineInputs()
    return new Promise((resolve) => {
      const depth = samePath(dir, this.root) ? 0 : (relative(this.root, dir)?.split('/').length ?? 0)
      const parentIndex = samePath(dir, this.root)
        ? -1
        : this.rows.findIndex((r) => samePath(r.entry.path, dir))
      const index = parentIndex + 1

      this.scrollRowIntoView(index)
      this.paintNow()

      const el = h('div', 'row renaming')
      el.style.top = `${index * this.rowH}px`
      el.style.paddingLeft = `${8 + depth * 14 + 20}px`
      el.style.zIndex = '2'
      el.style.background = 'var(--bg-chrome)'
      const input = h('input')
      input.placeholder =
        kind === 'folder' ? t('explorer.tree.folderNamePlaceholder') : t('explorer.tree.fileNamePlaceholder')
      input.setAttribute(
        'aria-label',
        kind === 'folder' ? t('explorer.tree.newFolderNameLabel') : t('explorer.tree.newFileNameLabel')
      )
      input.dataset.ownKeys = ''
      el.append(input)
      this.spacer.append(el)

      const minSpacerHeight = Math.max(this.rows.length, index + 1) * this.rowH
      this.spacer.style.height = `${minSpacerHeight}px`

      input.focus()
      let done = false
      const finish = (v: string | null, restoreFocus = true): void => {
        if (done) return
        done = true
        if (this.cancelActiveCreate === cancel) this.cancelActiveCreate = null
        el.remove()
        this.spacer.style.height = `${this.rows.length * this.rowH}px`
        if (restoreFocus) this.el.focus()
        resolve(v?.trim() || null)
      }
      const cancel = (): void => finish(null, false)
      this.cancelActiveCreate = cancel

      input.addEventListener('keydown', (e) => {
        e.stopPropagation()
        if (e.key === 'Enter') {
          e.preventDefault()
          finish(input.value)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          finish(null)
        }
      })
      input.addEventListener('blur', () => {
        const trimmed = input.value.trim()
        finish(trimmed || null, false)
      })
    })
  }

  private startRename(entry: DirEntry): void {
    this.cancelInlineInputs()
    const rowIdx = this.rows.findIndex((r) => samePath(r.entry.path, entry.path))
    if (rowIdx < 0) return

    this.scrollRowIntoView(rowIdx)
    this.renaming = entry.path
    this.paintNow()

    const el = this.pool.find(
      (r) =>
        !r.hidden &&
        r.dataset.i != null &&
        samePath(this.rows[Number(r.dataset.i)]?.entry.path ?? '', entry.path)
    )
    if (!el) {
      this.renaming = null
      return
    }

    const input = h('input')
    input.value = entry.name
    input.setAttribute('aria-label', t('explorer.tree.renameLabel', { name: entry.name }))
    input.dataset.ownKeys = ''
    el.insertBefore(input, el.querySelector('.dot'))
    input.focus()
    const dot = entry.dir ? -1 : entry.name.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : entry.name.length)

    let done = false
    const finish = async (commit: boolean, restoreFocus = true): Promise<void> => {
      if (done) return
      done = true
      if (this.cancelActiveRename === cancel) this.cancelActiveRename = null
      const name = input.value.trim()
      this.renaming = null
      input.remove()
      if (commit && name && name !== entry.name) {
        if (name === '.' || name === '..' || /[\\/]/.test(name)) {
          showToast(t('explorer.tree.invalidName'), 'warn', { detail: t('explorer.tree.invalidNameDetail') })
        } else {
          const to = join(dirname(entry.path), name)
          try {
            await api.fs.rename(entry.path, to)
            if (entry.dir) this.migrateFolderState(entry.path, to)
            await this.changed([entry.path, to])
            this.selection.selectOnly(to)
          } catch (err) {
            showToast(t('explorer.tree.couldNotRename', { name: entry.name }), 'error', { detail: String(err) })
          }
        }
      }
      this.paint()
      if (restoreFocus) this.el.focus()
    }

    const cancel = (): void => {
      void finish(false, false)
    }
    this.cancelActiveRename = cancel

    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Enter') {
        e.preventDefault()
        void finish(true)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        void finish(false)
      }
    })
    input.addEventListener('blur', () => void finish(true, false))
  }
}
