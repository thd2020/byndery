import type { DetectedIde, DirEntry, GitCode, GitFileEntry, GitState } from '../../shared/api'
import { basename, dirname, join, normalize, relative } from '../../shared/paths'
import { api, Emitter, h } from './bridge'
import { popupMenu, type RichMenuItem } from './context-menu'
import { fileIconFor, svgIcon, type IconName } from './icons'
import { revealInOsLabel, toOsPath } from './pathbar'
import { showToast } from './toast'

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
 * Virtualized file tree with file-type icons, pointer-based drag-to-terminal /
 * drag-to-editor / drag-to-folder move, inline rename/create, and IDE handoff.
 */
export class FileTree {
  root = ''
  private children = new Map<string, DirEntry[]>()
  private dirPaths = new Map<string, string>()
  private expanded = new Set<string>()
  private rows: Row[] = []
  private selected: string | null = null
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
  private rowH = 28
  private suppressNextClick = false

  readonly open = new Emitter<{ path: string; pin: boolean }>()
  readonly sendToTerminal = new Emitter<string[]>()
  readonly dropOnTerminal = new Emitter<{ path: string; x: number; y: number }>()
  readonly dropOnEditor = new Emitter<string>()
  readonly openInIde = new Emitter<{ path: string; ideId: string }>()
  /** User explicitly asked to switch the active terminal to this folder. */
  readonly cdToFolder = new Emitter<string>()
  /** Show this folder as the tree's root. */
  readonly enter = new Emitter<string>()
  /** Open a terminal in this folder. */
  readonly terminalHere = new Emitter<string>()
  /** A coding agent to start in a new terminal in this folder. */
  readonly agentHere = new Emitter<{ dir: string; command: string }>()
  /** Emitted after a file-tree Git action mutates repository state. */
  readonly gitMutated = new Emitter<void>()
  /** Emitted when the user requests comparing a file with Git HEAD. */
  readonly openGitDiff = new Emitter<string>()

  constructor(
    private el: HTMLElement,
    private opts: FileTreeOptions = {}
  ) {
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
  }

  get selectedPath(): string | null {
    return this.selected
  }

  private syncRowHeight(): void {
    const raw = parseFloat(getComputedStyle(this.el).getPropertyValue('--row'))
    const next = Number.isFinite(raw) && raw >= 18 ? Math.round(raw) : 28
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
    this.selected = null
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
    if (!this.selected) return this.root
    const row = this.rows.find((r) => samePath(r.entry.path, this.selected!))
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
      showToast('Could not list folder', 'error', { detail: `${toOsPath(norm)}: ${String(err)}` })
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

    // If an inline rename scrolled out of the virtualized window, cancel it cleanly
    // so `this.renaming` never gets stuck on a recycled row.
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
      if (this.selected && samePath(this.rows[rowIdx].entry.path, this.selected)) {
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
    cdBtn.title = 'Go to folder in terminal'
    cdBtn.setAttribute('aria-label', 'Go to folder in terminal')
    cdBtn.append(svgIcon('terminal', 'ic'))
    cdBtn.addEventListener('pointerdown', (e) => e.stopPropagation())
    cdBtn.addEventListener('dblclick', (e) => e.stopPropagation())
    cdBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const r = this.rows[Number(el.dataset.i)]
      if (r?.entry.dir) this.cdToFolder.emit(r.entry.path)
    })
    el.append(tw, icSlot, h('span', 'name'), cdBtn, h('span', 'dot'), h('span', 'badge'))

    el.addEventListener('click', (e) => {
      if (this.suppressNextClick) {
        this.suppressNextClick = false
        return
      }
      this.onClick(el, e)
    })
    el.addEventListener('dblclick', (e) => {
      e.preventDefault()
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
      this.select(r.entry.path)
      void this.menu(r.entry)
    })
    el.addEventListener('pointerdown', (e) => this.onPointerDown(el, e))
    return el
  }

  /**
   * Pointer-based drag-to-terminal, drag-to-editor, and drag-to-folder/root move.
   * Uses pointer events instead of HTML5 drag-and-drop so native OS drops
   * into Tauri webviews are never intercepted or blocked.
   */
  private onPointerDown(el: HTMLDivElement, e: PointerEvent): void {
    if (e.button !== 0 || this.renaming) return
    if ((e.target as HTMLElement).closest('input, button')) return
    const r = this.rows[Number(el.dataset.i)]
    if (!r) return
    const entry = r.entry
    const startX = e.clientX
    const startY = e.clientY
    let dragging = false
    let ghost: HTMLDivElement | null = null
    let ghostHint: HTMLSpanElement | null = null
    let hoverDirEl: HTMLElement | null = null
    let hoverDirPath: string | null = null
    let hoverRootTree = false
    let hoverTermEl: HTMLElement | null = null
    let hoverEditorEl: HTMLElement | null = null

    const clearHover = (): void => {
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
    }

    const onMove = (ev: PointerEvent): void => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return
        dragging = true
        this.suppressNextClick = true
        ghost = h('div', 'tree-drag-ghost')
        ghost.append(svgIcon(fileIconFor(entry.name, entry.dir, false), 'ic'))
        ghost.append(h('span', 'ghost-name', entry.name))
        ghostHint = h('span', 'ghost-hint')
        ghost.append(ghostHint)
        document.body.append(ghost)
        document.body.classList.add('tree-dragging')
      }
      if (!ghost || !ghostHint) return
      ghost.style.transform = `translate(${ev.clientX + 14}px, ${ev.clientY + 12}px)`

      clearHover()
      const stack = document.elementsFromPoint(ev.clientX, ev.clientY)

      // 1. Terminal drop target
      const termTarget = stack.find(
        (node) => node instanceof HTMLElement && (node.id === 'term-host' || node.classList.contains('term-pane'))
      ) as HTMLElement | undefined
      if (termTarget) {
        hoverTermEl = termTarget
        hoverTermEl.classList.add('drop-target')
        ghostHint.textContent = 'Insert in terminal'
        ghostHint.hidden = false
        return
      }

      // 2. Editor drop target (open file directly in editor)
      if (!entry.dir) {
        const editorTarget = stack.find(
          (node) => node instanceof HTMLElement && node.id === 'editor' && !node.hidden
        ) as HTMLElement | undefined
        if (editorTarget) {
          hoverEditorEl = editorTarget
          hoverEditorEl.classList.add('drop-target')
          ghostHint.textContent = 'Open in editor'
          ghostHint.hidden = false
          return
        }
      }

      // 3. Specific folder row drop target
      const dirRow = stack.find(
        (node) => node instanceof HTMLElement && node.classList.contains('row') && node.classList.contains('dir')
      ) as HTMLElement | undefined
      if (dirRow?.dataset.i) {
        const target = this.rows[Number(dirRow.dataset.i)]?.entry
        if (
          target &&
          !samePath(target.path, entry.path) &&
          !samePath(dirname(entry.path), target.path) &&
          relative(entry.path, target.path) == null
        ) {
          hoverDirEl = dirRow
          hoverDirPath = target.path
          hoverDirEl.classList.add('drop-target')
          ghostHint.textContent = `Move to ${target.name}`
          ghostHint.hidden = false
          return
        }
      }

      // 4. Empty tree background -> move nested item to workspace root
      const overRow = stack.some((node) => node instanceof HTMLElement && node.classList.contains('row'))
      const overTree = stack.some((node) => node === this.el || node === this.spacer)
      if (!overRow && overTree && !samePath(dirname(entry.path), this.root)) {
        hoverRootTree = true
        hoverDirPath = this.root
        this.el.classList.add('drop-target-root')
        ghostHint.textContent = `Move to ${basename(this.root) || this.root}`
        ghostHint.hidden = false
        return
      }

      ghostHint.textContent = ''
      ghostHint.hidden = true
    }

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
      ghost?.remove()
      ghost = null
      document.body.classList.remove('tree-dragging')
      clearHover()
    }

    const onUp = (ev: PointerEvent): void => {
      const targetTerm = hoverTermEl
      const targetEditor = hoverEditorEl
      const targetDir = hoverDirPath
      const wasDragging = dragging
      cleanup()
      if (!wasDragging) return
      // Reset click suppression on next frame in case no click fires.
      requestAnimationFrame(() => {
        this.suppressNextClick = false
      })
      if (targetTerm) {
        this.dropOnTerminal.emit({ path: entry.path, x: ev.clientX, y: ev.clientY })
        return
      }
      if (targetEditor && !entry.dir) {
        this.dropOnEditor.emit(entry.path)
        return
      }
      if (targetDir) {
        const dest = join(targetDir, basename(entry.path))
        if (samePath(entry.path, dest)) return
        void api.fs
          .rename(entry.path, dest)
          .then(async () => {
            if (entry.dir) this.migrateFolderState(entry.path, dest)
            await this.changed([entry.path, dest])
            showToast(`Moved ${entry.name}`, 'info', { detail: basename(targetDir) || targetDir, durationMs: 2200 })
          })
          .catch((err) => {
            showToast(`Could not move ${entry.name}`, 'error', { detail: String(err) })
          })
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
  }

  private fillRow(el: HTMLDivElement, i: number): void {
    const { entry, depth } = this.rows[i]
    const ek = pathKey(entry.path)
    const isOpen = entry.dir && this.expanded.has(ek)
    const isSelected = !!this.selected && samePath(entry.path, this.selected)
    const isCwd = this.opts.isTerminalAt
      ? entry.dir && this.opts.isTerminalAt(entry.path)
      : !!this.cwd && samePath(entry.path, this.cwd)
    const isRenaming = !!this.renaming && samePath(entry.path, this.renaming)

    el.id = `tree-row-${i}`
    el.dataset.i = String(i)
    el.style.top = `${i * this.rowH}px`
    el.style.paddingLeft = `${6 + depth * 14}px`
    const code = this.gitFiles.get(ek)
    const roll = entry.dir ? this.dirtyDirs.get(ek) : undefined
    const cls = ['row']
    if (entry.dir) cls.push('dir')
    if (isOpen) cls.push('open')
    if (isSelected) cls.push('selected')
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
      icSlot.className = `row-ic ic-${iconName}`
      icSlot.replaceChildren(svgIcon(iconName, 'ic'))
    }

    if (name) name.textContent = entry.name
    if (cdBtn) cdBtn.hidden = !entry.dir || isRenaming || isCwd
    if (dot) dot.style.display = roll ? '' : 'none'
    if (badge) badge.textContent = code && !entry.dir ? code : ''
    el.title = entry.symlink ? `${toOsPath(entry.path)} (link)` : ''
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
    this.select(r.entry.path)
    if (r.entry.dir) {
      // The second click of a double click goes into the folder instead.
      if (e.detail > 1) return
      void this.toggle(r.entry.path)
    } else if (e.detail === 1) {
      // Double-click pins via the `dblclick` listener; avoid triple-emitting `open`.
      this.open.emit({ path: r.entry.path, pin: false })
    }
  }

  private select(p: string | null): void {
    this.selected = p ? normalize(p) : null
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

  /** Expands the folders above `p`, selects it and scrolls it into view. */
  async reveal(p: string, select = true): Promise<void> {
    const target = normalize(p)
    const rel = relative(this.root, target)
    if (rel == null || rel === '') return

    const segs = rel.split('/').filter(Boolean)
    if (!this.showHidden && segs.some((seg) => seg.startsWith('.'))) {
      if (select) {
        showToast('Item is hidden in the file tree', 'info', {
          detail: `${basename(target)} is hidden while dotfiles are off.`,
          action: {
            label: 'Show Hidden',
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
    if (select) this.selected = i >= 0 ? this.rows[i].entry.path : target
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

  /**
   * Marks the terminal's folder. When syncing, the tree also opens down to it
   * and selects it; `expand` opens the folder itself as well.
   */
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

    // Roll file states up to every folder above them: conflicts first, then edits, then new files.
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

  /** Called with paths the watcher reported. Reloads only folders already on screen. */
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
    if (!this.selected && this.rows[0]) this.select(this.rows[0].entry.path)
  }

  private onKey(e: KeyboardEvent): void {
    if (this.renaming) return
    const i = this.selected ? this.rows.findIndex((r) => samePath(r.entry.path, this.selected!)) : -1
    const r = this.rows[i]
    const pageStep = Math.max(1, Math.floor(this.el.clientHeight / this.rowH) - 1)
    const go = (j: number): void => {
      const t = this.rows[Math.max(0, Math.min(this.rows.length - 1, j))]
      if (t) {
        this.selected = t.entry.path
        const idx = this.rows.indexOf(t)
        if (idx >= 0) this.scrollRowIntoView(idx)
        this.paint()
      }
    }
    switch (e.key) {
      case 'ArrowDown':
        go(i + 1)
        break
      case 'ArrowUp':
        go(i - 1)
        break
      case 'PageDown':
        go(i < 0 ? 0 : i + pageStep)
        break
      case 'PageUp':
        go(i < 0 ? 0 : i - pageStep)
        break
      case 'Home':
        go(0)
        break
      case 'End':
        go(this.rows.length - 1)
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
      case 'Enter':
        if (r?.entry.dir) {
          void this.toggle(r.entry.path)
        } else if (r) {
          this.open.emit({ path: r.entry.path, pin: true })
        }
        break
      case ' ':
        if (r && !r.entry.dir) this.open.emit({ path: r.entry.path, pin: false })
        break
      case 'F2':
        if (r) this.startRename(r.entry)
        break
      case 'Delete':
        if (r) void this.trash(r.entry)
        break
      default:
        return
    }
    e.preventDefault()
  }

  private async resolveIdes(): Promise<{ primary: DetectedIde | null; available: DetectedIde[] }> {
    try {
      const list = this.opts.getDetectedIdes ? await this.opts.getDetectedIdes() : await api.editors.detect()
      const available = list.filter((i) => i.available)
      const customCmd = this.opts.getCustomIdeCommand?.().trim() ?? ''
      if (customCmd && !available.some((i) => i.id === 'custom')) {
        available.push({
          id: 'custom',
          name: 'Custom IDE',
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
      ideItems.push({ id: `ide:${primary.id}`, label: `Open in ${primary.name}`, icon: 'externalLink' })
    }
    if (available.length > 1) {
      ideItems.push({
        id: 'ide:choose',
        label: 'Open in…',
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
        gitItems.push({ id: 'git:diff', label: 'Compare with Git HEAD', icon: 'diff' })
      }
      if (isUnstaged) {
        gitItems.push({ id: 'git:stage', label: 'Stage File', icon: 'plus' })
      }
      if (isStaged) {
        gitItems.push({ id: 'git:unstage', label: 'Unstage File', icon: 'rotateCcw' })
      }
      if (code || gitEntry) {
        gitItems.push({ id: 'git:discard', label: 'Discard Changes', icon: 'undo', danger: true })
      }
    }

    const items: RichMenuItem[] = [
      ...(entry && !entry.dir ? [{ id: 'open', label: 'Open', icon: 'file' }] : []),
      ...(entry?.dir ? [{ id: 'enter', label: 'Go Into Folder', icon: 'folderOpen' }] : []),
      ...ideItems,
      ...(gitItems.length ? [{ separator: true }, ...gitItems] : []),
      ...(entry || ideItems.length || gitItems.length ? [{ separator: true }] : []),
      ...(!entry && !samePath(dirname(this.root), this.root)
        ? [{ id: 'up', label: 'Go to Parent Folder', icon: 'folderUp', accel: 'Alt+Up' }]
        : []),
      {
        id: 'cd-here',
        label: 'Go to Folder in Terminal',
        icon: 'terminal',
        enabled: !(this.opts.isTerminalAt ? this.opts.isTerminalAt(dir) : !!this.cwd && samePath(dir, this.cwd))
      },
      { id: 'terminal', label: 'Open New Terminal Here', icon: 'terminal' },
      { id: 'agent:claude', label: 'Run Claude Code Here', icon: 'sparkle' },
      { id: 'agent:codex', label: 'Run Codex Here', icon: 'sparkle' },
      { separator: true },
      { id: 'new-file', label: 'New File…', icon: 'filePlus' },
      { id: 'new-folder', label: 'New Folder…', icon: 'folderPlus' },
      { separator: true },
      { id: 'insert', label: 'Insert Path in Terminal', icon: 'arrowRight' },
      { id: 'copy', label: 'Copy Path', icon: 'copy', accel: 'Mod+Shift+C' },
      { id: 'copy-rel', label: 'Copy Relative Path', icon: 'clipboard' },
      { id: 'reveal', label: revealInOsLabel(), icon: 'folderOpen' },
      ...(entry
        ? [
            { separator: true },
            { id: 'rename', label: 'Rename…', icon: 'edit', accel: 'F2' },
            { id: 'trash', label: 'Delete', icon: 'trash', accel: 'Delete', danger: true }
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
            showToast(`Staged ${entry.name}`, 'success', { durationMs: 1800 })
            this.notifyGitMutated()
          } catch (err) {
            showToast(`Could not stage ${entry.name}`, 'error', { detail: String(err) })
          }
        }
        break
      case 'git:unstage':
        if (entry) {
          try {
            await api.git.unstageFile(entry.path)
            showToast(`Unstaged ${entry.name}`, 'info', { durationMs: 1800 })
            this.notifyGitMutated()
          } catch (err) {
            showToast(`Could not unstage ${entry.name}`, 'error', { detail: String(err) })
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
        showToast(`Copied path: ${osPath}`, 'info', { durationMs: 2200 })
        break
      }
      case 'copy-rel': {
        const relPath = relative(this.root, target.path) || '.'
        api.clipboard.write(relPath)
        showToast(`Copied relative path: ${relPath}`, 'info', { durationMs: 2000 })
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
        isUntracked ? `Discard untracked file "${entry.name}"?` : `Discard changes in "${entry.name}"?`,
        isUntracked
          ? 'This untracked file will be moved to the system trash.'
          : 'Unstaged changes in this file will be discarded and restored from Git.',
        ['Discard', 'Cancel']
      )
      if (choice !== 0) return
    }

    try {
      if (isUntracked) await api.fs.trash(entry.path)
      else await api.git.revertFile(entry.path)
      await this.changed([entry.path])
      showToast(`Discarded ${entry.name}`, 'info', { durationMs: 2000 })
      this.notifyGitMutated()
    } catch (err) {
      showToast(`Could not discard ${entry.name}`, 'error', { detail: String(err) })
    }
  }

  private async trash(entry: DirEntry): Promise<void> {
    if (this.opts.getConfirmDelete?.() !== false) {
      const choice = await api.confirm(
        `Move "${entry.name}" to trash?`,
        entry.dir
          ? 'This folder and everything inside it will be moved to the system trash.'
          : 'You can restore it from the system trash.',
        ['Move to Trash', 'Cancel']
      )
      if (choice !== 0) return
    }
    try {
      await api.fs.trash(entry.path)
      await this.changed([entry.path])
      showToast(`Moved ${entry.name} to trash`, 'info', { durationMs: 2200 })
    } catch (err) {
      showToast(`Could not delete ${entry.name}`, 'error', { detail: String(err) })
    }
  }

  private async startCreate(dir: string, folder: boolean): Promise<void> {
    this.cancelInlineInputs()
    const targetDir = normalize(dir)
    if (!samePath(targetDir, this.root)) await this.toggle(targetDir, true)
    const name = await this.prompt(targetDir, folder ? 'folder' : 'file')
    if (!name) return
    if (name === '.' || name === '..' || /[\\/]/.test(name)) {
      showToast('Invalid name', 'warn', { detail: 'Names cannot contain path separators.' })
      return
    }
    const p = join(targetDir, name)
    try {
      await api.fs.create(p, folder)
    } catch (err) {
      showToast(`Could not create ${folder ? 'folder' : 'file'}`, 'error', { detail: String(err) })
      return
    }
    await this.load(targetDir)
    this.rebuild()
    await this.reveal(p)
    if (!folder) this.open.emit({ path: p, pin: true })
  }

  /** Inline name input placed as a temporary row at the top of `dir`. */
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
      el.style.paddingLeft = `${6 + depth * 14 + 22}px`
      el.style.zIndex = '2'
      el.style.background = 'var(--bg-chrome)'
      const input = h('input')
      input.placeholder = kind === 'folder' ? 'Folder name' : 'File name'
      input.setAttribute('aria-label', kind === 'folder' ? 'New folder name' : 'New file name')
      input.dataset.ownKeys = ''
      el.append(input)
      this.spacer.append(el)

      const minSpacerHeight = (Math.max(this.rows.length, index + 1)) * this.rowH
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
        // Empty blur cancels cleanly without stealing focus back from wherever the user clicked.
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
    input.setAttribute('aria-label', `Rename ${entry.name}`)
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
          showToast('Invalid name', 'warn', { detail: 'Names cannot contain path separators.' })
        } else {
          const to = join(dirname(entry.path), name)
          try {
            await api.fs.rename(entry.path, to)
            if (entry.dir) this.migrateFolderState(entry.path, to)
            await this.changed([entry.path, to])
            this.selected = to
          } catch (err) {
            showToast(`Could not rename ${entry.name}`, 'error', { detail: String(err) })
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
