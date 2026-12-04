import type { DetectedIde, DirEntry, GitCode, GitState, MenuItem } from '../../shared/api'
import { basename, dirname, join, normalize, relative } from '../../shared/paths'
import { api, Emitter, h } from './bridge'
import { fileIconFor, svgIcon, type IconName } from './icons'
import { showToast } from './toast'

interface Row {
  entry: DirEntry
  depth: number
}

export interface FileTreeOptions {
  getDefaultIde?: () => string
  getConfirmDelete?: () => boolean
  getDetectedIdes?: () => Promise<DetectedIde[]>
}

const OVERSCAN = 8

/**
 * Virtualized file tree with file-type icons, pointer-based drag-to-terminal
 * (avoiding HTML5 drag conflicts with native OS drag-drop), and IDE handoff.
 */
export class FileTree {
  root = ''
  private children = new Map<string, DirEntry[]>()
  private expanded = new Set<string>()
  private rows: Row[] = []
  private selected: string | null = null
  private cwd: string | null = null
  private git: GitState | null = null
  private dirtyDirs = new Map<string, GitCode>()
  private ignored = new Set<string>()
  private showHidden = false
  private spacer = h('div', 'spacer-rows')
  private pool: HTMLDivElement[] = []
  private renaming: string | null = null
  private frame = 0
  private rowH = 24
  private suppressNextClick = false

  readonly open = new Emitter<{ path: string; pin: boolean }>()
  readonly sendToTerminal = new Emitter<string[]>()
  readonly dropOnTerminal = new Emitter<{ path: string; x: number; y: number }>()
  readonly openInIde = new Emitter<{ path: string; ideId: string }>()
  /** A folder row was clicked or opened with Enter. */
  readonly folderClicked = new Emitter<string>()
  /** Show this folder as the tree's root. */
  readonly enter = new Emitter<string>()
  /** Open a terminal in this folder. */
  readonly terminalHere = new Emitter<string>()
  /** A coding agent to start in a new terminal in this folder. */
  readonly agentHere = new Emitter<{ dir: string; command: string }>()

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

  private syncRowHeight(): void {
    const raw = parseFloat(getComputedStyle(this.el).getPropertyValue('--row'))
    const next = Number.isFinite(raw) && raw >= 18 ? Math.round(raw) : 24
    if (next !== this.rowH) {
      this.rowH = next
      this.spacer.style.height = `${this.rows.length * this.rowH}px`
    }
  }

  setShowHidden(show: boolean): void {
    if (this.showHidden === show) return
    this.showHidden = show
    this.rebuild()
  }

  async setRoot(root: string): Promise<void> {
    this.root = normalize(root)
    this.children.clear()
    this.expanded = new Set([this.root])
    this.selected = null
    await this.load(this.root)
    this.rebuild()
  }

  async refresh(): Promise<void> {
    if (!this.root) return
    const loadedDirs = [...this.children.keys()]
    if (!loadedDirs.length) loadedDirs.push(this.root)
    await Promise.all(loadedDirs.map((d) => this.load(d)))
    this.rebuild()
  }

  selectedDir(): string {
    if (!this.selected) return this.root
    const row = this.rows.find((r) => r.entry.path === this.selected)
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
    try {
      this.children.set(dir, await api.fs.list(dir))
    } catch (err) {
      this.children.set(dir, [])
      showToast('Could not list folder', 'error', { detail: `${dir}: ${String(err)}` })
    }
  }

  private rebuild(): void {
    this.syncRowHeight()
    const rows: Row[] = []
    const walk = (dir: string, depth: number): void => {
      for (const e of this.children.get(dir) ?? []) {
        if (!this.showHidden && e.name.startsWith('.')) continue
        rows.push({ entry: e, depth })
        if (e.dir && this.expanded.has(e.path) && this.children.has(e.path)) walk(e.path, depth + 1)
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
    while (this.pool.length < need) {
      const r = this.makeRow()
      this.pool.push(r)
      this.spacer.append(r)
    }
    for (let i = 0; i < this.pool.length; i++) {
      const el = this.pool[i]
      if (i >= need) {
        el.hidden = true
        continue
      }
      el.hidden = false
      this.fillRow(el, from + i)
    }
  }

  private makeRow(): HTMLDivElement {
    const el = h('div', 'row')
    el.setAttribute('role', 'treeitem')
    const tw = h('span', 'twisty')
    tw.append(svgIcon('chevronRight', 'twisty-ic'))
    const icSlot = h('span', 'row-ic')
    el.append(tw, icSlot, h('span', 'name'), h('span', 'dot'), h('span', 'badge'))

    el.addEventListener('click', (e) => {
      if (this.suppressNextClick) {
        this.suppressNextClick = false
        return
      }
      this.onClick(el, e)
    })
    el.addEventListener('dblclick', () => {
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
   * Pointer-based drag-to-terminal and drag-to-folder move.
   * Uses pointer events instead of HTML5 drag-and-drop so native OS drops
   * into Tauri webviews are never intercepted or blocked.
   */
  private onPointerDown(el: HTMLDivElement, e: PointerEvent): void {
    if (e.button !== 0 || this.renaming) return
    if ((e.target as HTMLElement).closest('input')) return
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
    let hoverTermEl: HTMLElement | null = null

    const clearHover = (): void => {
      hoverDirEl?.classList.remove('drop-target')
      hoverDirEl = null
      hoverDirPath = null
      hoverTermEl?.classList.remove('drop-target')
      hoverTermEl = null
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

      const dirRow = stack.find(
        (node) => node instanceof HTMLElement && node.classList.contains('row') && node.classList.contains('dir')
      ) as HTMLElement | undefined
      if (dirRow?.dataset.i) {
        const target = this.rows[Number(dirRow.dataset.i)]?.entry
        if (
          target &&
          target.path !== entry.path &&
          dirname(entry.path) !== target.path &&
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

      ghostHint.textContent = ''
      ghostHint.hidden = true
    }

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      ghost?.remove()
      ghost = null
      document.body.classList.remove('tree-dragging')
      clearHover()
    }

    const onUp = (ev: PointerEvent): void => {
      const targetTerm = hoverTermEl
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
      if (targetDir) {
        const dest = join(targetDir, basename(entry.path))
        void api.fs
          .rename(entry.path, dest)
          .then(async () => {
            await this.changed([entry.path, dest])
            showToast(`Moved ${entry.name}`, 'info', { detail: basename(targetDir), durationMs: 2200 })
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
  }

  private fillRow(el: HTMLDivElement, i: number): void {
    const { entry, depth } = this.rows[i]
    const isOpen = entry.dir && this.expanded.has(entry.path)
    el.dataset.i = String(i)
    el.style.top = `${i * this.rowH}px`
    el.style.paddingLeft = `${6 + depth * 14}px`
    const code = this.git?.files[entry.path]
    const roll = entry.dir ? this.dirtyDirs.get(entry.path) : undefined
    const cls = ['row']
    if (entry.dir) cls.push('dir')
    if (isOpen) cls.push('open')
    if (entry.path === this.selected) cls.push('selected')
    if (entry.path === this.cwd) cls.push('cwd')
    if (code) cls.push(`git-${code}`)
    if (roll) cls.push(roll === 'U' || roll === 'A' ? 'has-U' : 'has-M')
    if (this.isIgnored(entry.path)) cls.push('ignored')
    if (entry.path === this.renaming) cls.push('renaming')
    el.className = cls.join(' ')
    el.setAttribute('aria-selected', String(entry.path === this.selected))
    if (entry.dir) el.setAttribute('aria-expanded', String(isOpen))
    else el.removeAttribute('aria-expanded')

    const tw = el.querySelector<HTMLElement>('.twisty')
    const icSlot = el.querySelector<HTMLElement>('.row-ic')
    const name = el.querySelector<HTMLElement>('.name')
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
    if (dot) dot.style.display = roll ? '' : 'none'
    if (badge) badge.textContent = code && !entry.dir ? code : ''
    el.title = entry.symlink ? `${entry.path} (link)` : ''
    const input = el.querySelector('input')
    if (entry.path !== this.renaming && input) input.remove()
  }

  private isIgnored(p: string): boolean {
    if (!this.ignored.size) return false
    for (let d = p; d.length >= this.root.length; d = dirname(d)) {
      if (this.ignored.has(d)) return true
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
      this.folderClicked.emit(r.entry.path)
    } else {
      this.open.emit({ path: r.entry.path, pin: e.detail > 1 })
    }
  }

  private select(p: string | null): void {
    this.selected = p
    this.paint()
  }

  async toggle(dir: string, force?: boolean): Promise<void> {
    const open = force ?? !this.expanded.has(dir)
    if (open) {
      this.expanded.add(dir)
      if (!this.children.has(dir)) await this.load(dir)
    } else {
      this.expanded.delete(dir)
    }
    this.rebuild()
  }

  collapseAll(): void {
    this.expanded = new Set([this.root])
    this.rebuild()
    this.el.scrollTop = 0
  }

  /** Expands the folders above `p`, selects it and scrolls it into view. */
  async reveal(p: string, select = true): Promise<void> {
    const target = normalize(p)
    const rel = relative(this.root, target)
    if (rel == null || rel === '') return
    let dir = this.root
    for (const seg of rel.split('/').slice(0, -1)) {
      dir = join(dir, seg)
      this.expanded.add(dir)
      if (!this.children.has(dir)) await this.load(dir)
    }
    this.rebuild()
    if (select) this.selected = target
    const i = this.rows.findIndex((r) => r.entry.path === target)
    if (i >= 0) {
      const top = i * this.rowH
      const view = this.el.clientHeight
      if (top < this.el.scrollTop || top + this.rowH > this.el.scrollTop + view) {
        this.el.scrollTop = Math.max(0, top - view / 3)
      }
    }
    this.paint()
  }

  /**
   * Marks the terminal's folder. When syncing, the tree also opens down to it
   * and selects it; `expand` opens the folder itself as well.
   */
  async setCwd(cwd: string | null, follow: boolean, expand = true): Promise<void> {
    this.cwd = cwd ? normalize(cwd) : null
    if (follow && this.cwd && this.cwd !== this.root) {
      const rel = relative(this.root, this.cwd)
      if (rel) {
        await this.reveal(this.cwd, true)
        if (expand && !this.expanded.has(this.cwd)) await this.toggle(this.cwd, true)
      }
    }
    this.paint()
  }

  setGit(state: GitState): void {
    this.git = state
    this.ignored = new Set(state.ignored)
    // Roll file states up to every folder above them: conflicts first, then edits, then new files.
    const rank: Record<GitCode, number> = { C: 4, D: 3, M: 3, R: 3, A: 1, U: 1 }
    const dirs = new Map<string, GitCode>()
    for (const [p, code] of Object.entries(state.files)) {
      for (let d = dirname(p); relative(this.root, d) != null; d = dirname(d)) {
        const cur = dirs.get(d)
        if (!cur || rank[code] > rank[cur]) dirs.set(d, code)
        if (d === this.root || d === dirname(d)) break
      }
    }
    this.dirtyDirs = dirs
    this.paint()
  }

  /** Called with paths the watcher reported. Reloads only folders already on screen. */
  async changed(paths: string[]): Promise<void> {
    const dirs = new Set<string>()
    for (const p of paths) {
      const d = dirname(p)
      if (this.children.has(d)) dirs.add(d)
      if (this.children.has(p)) dirs.add(p)
    }
    if (!dirs.size) return
    await Promise.all([...dirs].map((d) => this.load(d)))
    this.rebuild()
  }

  focus(): void {
    this.el.focus()
    if (!this.selected && this.rows[0]) this.select(this.rows[0].entry.path)
  }

  private onKey(e: KeyboardEvent): void {
    if (this.renaming) return
    const i = this.rows.findIndex((r) => r.entry.path === this.selected)
    const r = this.rows[i]
    const go = (j: number): void => {
      const t = this.rows[Math.max(0, Math.min(this.rows.length - 1, j))]
      if (t) void this.reveal(t.entry.path)
    }
    switch (e.key) {
      case 'ArrowDown':
        go(i + 1)
        break
      case 'ArrowUp':
        go(i - 1)
        break
      case 'Home':
        go(0)
        break
      case 'End':
        go(this.rows.length - 1)
        break
      case 'ArrowRight':
        if (r?.entry.dir) {
          if (!this.expanded.has(r.entry.path)) void this.toggle(r.entry.path, true)
          else go(i + 1)
        }
        break
      case 'ArrowLeft':
        if (r?.entry.dir && this.expanded.has(r.entry.path)) void this.toggle(r.entry.path, false)
        else if (r) {
          const parent = dirname(r.entry.path)
          if (parent !== this.root) void this.reveal(parent)
        }
        break
      case 'Enter':
        if (r?.entry.dir) {
          void this.toggle(r.entry.path)
          this.folderClicked.emit(r.entry.path)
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

    const ideItems: MenuItem[] = []
    if (primary) ideItems.push({ id: `ide:${primary.id}`, label: `Open in ${primary.name}` })
    if (available.length > 1) ideItems.push({ id: 'ide:choose', label: 'Open in…' })

    const items: MenuItem[] = [
      ...(entry && !entry.dir ? [{ id: 'open', label: 'Open' }] : []),
      ...(entry?.dir ? [{ id: 'enter', label: 'Go Into Folder' }] : []),
      ...ideItems,
      ...(entry || ideItems.length ? [{ separator: true }] : []),
      ...(!entry && dirname(this.root) !== this.root
        ? [{ id: 'up', label: 'Go to Parent Folder', accel: 'Alt+Up' }]
        : []),
      { id: 'terminal', label: 'Open Terminal Here' },
      { id: 'agent:claude', label: 'Run Claude Code Here' },
      { id: 'agent:codex', label: 'Run Codex Here' },
      { separator: true },
      { id: 'new-file', label: 'New File…' },
      { id: 'new-folder', label: 'New Folder…' },
      { separator: true },
      { id: 'insert', label: 'Insert Path in Terminal' },
      { id: 'copy', label: 'Copy Path' },
      { id: 'copy-rel', label: 'Copy Relative Path' },
      { id: 'reveal', label: api.platform === 'darwin' ? 'Reveal in Finder' : 'Reveal in File Explorer' },
      ...(entry
        ? [
            { separator: true },
            { id: 'rename', label: 'Rename…', accel: 'F2' },
            { id: 'trash', label: 'Delete', accel: 'Delete' }
          ]
        : [])
    ]

    const id = await api.menu(items)
    if (!id) return

    if (id === 'ide:choose') {
      const picked = await api.menu(available.map((ide) => ({ id: ide.id, label: ide.name })))
      if (picked) this.openInIde.emit({ path: target.path, ideId: picked })
      return
    }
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
      case 'up':
        this.enter.emit(dirname(this.root))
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
      case 'copy':
        api.clipboard.write(api.platform === 'win32' ? target.path.replace(/\//g, '\\') : target.path)
        showToast('Copied path', 'info', { durationMs: 1600 })
        break
      case 'copy-rel':
        api.clipboard.write(relative(this.root, target.path) || '.')
        showToast('Copied relative path', 'info', { durationMs: 1600 })
        break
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

  private async trash(entry: DirEntry): Promise<void> {
    if (this.opts.getConfirmDelete?.() !== false) {
      const choice = await api.confirm(
        `Move "${entry.name}" to trash?`,
        entry.dir ? 'This folder and everything inside it will be moved to the system trash.' : 'You can restore it from the system trash.',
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
    if (dir !== this.root) await this.toggle(dir, true)
    const name = await this.prompt(dir, folder ? 'folder' : 'file')
    if (!name) return
    const p = join(dir, name)
    try {
      await api.fs.create(p, folder)
    } catch (err) {
      showToast(`Could not create ${folder ? 'folder' : 'file'}`, 'error', { detail: String(err) })
      return
    }
    await this.load(dir)
    this.rebuild()
    await this.reveal(p)
    if (!folder) this.open.emit({ path: p, pin: true })
  }

  /** Inline name input placed as a temporary row at the top of `dir`. */
  private prompt(dir: string, kind: string): Promise<string | null> {
    return new Promise((resolve) => {
      const depth = dir === this.root ? 0 : (relative(this.root, dir)?.split('/').length ?? 0)
      const parentIndex = this.rows.findIndex((r) => r.entry.path === dir)
      const index = parentIndex + 1
      const el = h('div', 'row renaming')
      el.style.top = `${index * this.rowH}px`
      el.style.paddingLeft = `${6 + depth * 14 + 22}px`
      el.style.zIndex = '2'
      el.style.background = 'var(--bg-chrome)'
      const input = h('input')
      input.placeholder = kind === 'folder' ? 'Folder name' : 'File name'
      input.dataset.ownKeys = ''
      el.append(input)
      this.spacer.append(el)
      input.focus()
      let done = false
      const finish = (v: string | null): void => {
        if (done) return
        done = true
        el.remove()
        this.el.focus()
        resolve(v?.trim() || null)
      }
      input.addEventListener('keydown', (e) => {
        e.stopPropagation()
        if (e.key === 'Enter') finish(input.value)
        if (e.key === 'Escape') finish(null)
      })
      input.addEventListener('blur', () => finish(input.value))
    })
  }

  private startRename(entry: DirEntry): void {
    this.renaming = entry.path
    this.paintNow()
    const el = this.pool.find((r) => this.rows[Number(r.dataset.i)]?.entry.path === entry.path)
    if (!el) {
      this.renaming = null
      return
    }
    const input = h('input')
    input.value = entry.name
    input.dataset.ownKeys = ''
    el.insertBefore(input, el.querySelector('.dot'))
    input.focus()
    const dot = entry.dir ? -1 : entry.name.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : entry.name.length)
    let done = false
    const finish = async (commit: boolean): Promise<void> => {
      if (done) return
      done = true
      const name = input.value.trim()
      this.renaming = null
      input.remove()
      if (commit && name && name !== entry.name) {
        const to = join(dirname(entry.path), name)
        try {
          await api.fs.rename(entry.path, to)
          await this.changed([entry.path, to])
          this.selected = to
        } catch (err) {
          showToast(`Could not rename ${entry.name}`, 'error', { detail: String(err) })
        }
      }
      this.paint()
      this.el.focus()
    }
    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Enter') void finish(true)
      if (e.key === 'Escape') void finish(false)
    })
    input.addEventListener('blur', () => void finish(true))
  }
}
