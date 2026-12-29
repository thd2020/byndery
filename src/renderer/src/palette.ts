import type { WorkspaceSymbolMatch } from '../../shared/api'
import { rank, score } from '../../shared/fuzzy'
import { h, isMac } from './bridge'
import { fileIconFor, fileIconToneClass, svgIcon, type IconName } from './icons'
import { formatKey } from './keymap'
import { toOsPath } from './pathbar'

export interface Command {
  id: string
  label: string
  category?: string
  key?: string
  icon?: IconName
  run: () => void
}

export type PaletteMode = 'files' | 'commands' | 'line' | 'symbols' | 'help'

interface PaletteItem {
  label: string
  category?: string
  dir?: string
  key?: string
  icon?: IconName
  hits?: number[]
  run: (opts?: { background?: boolean }) => void
  /** Keeps Quick Open open even on plain Enter (e.g. '?' prefix switcher). */
  stayOpen?: boolean
}

export interface PaletteSource {
  files: () => Promise<string[]>
  commands: () => Command[]
  openFile: (rel: string, opts?: { background?: boolean }) => void
  gotoLine: (n: number) => void
  hasActiveEditor?: () => boolean
  absolute: (input: string) => { path: string; line?: number } | null
  openPath: (path: string, line?: number, opts?: { background?: boolean }) => void
  symbols?: (query: string) => Promise<WorkspaceSymbolMatch[]>
  openSymbol?: (sym: WorkspaceSymbolMatch, opts?: { background?: boolean }) => void
}

/**
 * VS Code-style Quick Open & Command Palette:
 * - No prefix: Go to File (Ctrl+Enter / RightArrow opens kept-open tab in background without closing)
 * - `>`: Show and Run Commands
 * - `:`: Go to Line
 * - `@`: Go to Symbol in Workspace
 * - `?`: Prefix quick reference
 */
export class Palette {
  private items: PaletteItem[] = []
  private index = 0
  private emptyMessage = ''
  private restoreFocus: HTMLElement | null = null
  private backdrop: HTMLDivElement | null = null
  private seq = 0

  constructor(
    private el: HTMLElement,
    private input: HTMLInputElement,
    private list: HTMLUListElement,
    private source: PaletteSource
  ) {
    this.el.setAttribute('role', 'dialog')
    this.el.setAttribute('aria-modal', 'true')
    this.el.setAttribute('aria-label', 'Quick Open')
    this.el.dataset.ownKeys = ''

    this.input.setAttribute('role', 'combobox')
    this.input.setAttribute('aria-autocomplete', 'list')
    this.input.setAttribute('aria-controls', this.list.id || 'palette-list')
    this.input.setAttribute('aria-expanded', 'false')

    this.list.setAttribute('role', 'listbox')
    this.list.setAttribute('aria-label', 'Results')

    this.backdrop = document.getElementById('palette-backdrop') as HTMLDivElement | null
    this.backdrop?.addEventListener('mousedown', () => this.close())

    input.addEventListener('input', () => void this.refresh())
    el.addEventListener('keydown', (e) => this.onKey(e))
    list.addEventListener('mousedown', (e) => {
      const li = (e.target as HTMLElement).closest('li')
      if (!li?.dataset.i) return
      e.preventDefault()
      this.index = Number(li.dataset.i)
      const mod = isMac ? e.metaKey : e.ctrlKey
      this.accept(mod || e.button === 1)
    })
  }

  get isOpen(): boolean {
    return !this.el.hidden
  }

  get currentMode(): PaletteMode {
    return this.mode()
  }

  show(prefix = ''): void {
    if (!this.isOpen) this.restoreFocus = document.activeElement as HTMLElement | null
    if (this.backdrop) this.backdrop.hidden = false
    this.el.hidden = false
    this.input.value = prefix
    this.input.setAttribute('aria-expanded', 'true')
    this.syncPlaceholder()
    this.input.focus()
    this.input.setSelectionRange(prefix.length, prefix.length)
    void this.refresh()
  }

  close(restore = true): void {
    if (!this.isOpen) return
    this.el.hidden = true
    if (this.backdrop) this.backdrop.hidden = true
    this.input.setAttribute('aria-expanded', 'false')
    this.input.removeAttribute('aria-activedescendant')
    if (restore) this.restoreFocus?.focus()
  }

  private mode(): PaletteMode {
    const v = this.input.value
    if (v.startsWith('>')) return 'commands'
    if (v.startsWith(':')) return 'line'
    if (v.startsWith('@')) return 'symbols'
    if (v.startsWith('?')) return 'help'
    return 'files'
  }

  private setPrefix(prefix: string): void {
    this.input.value = prefix
    this.input.focus()
    this.input.setSelectionRange(prefix.length, prefix.length)
    void this.refresh()
  }

  private syncPlaceholder(): void {
    const m = this.mode()
    if (m === 'commands') this.input.placeholder = 'Type the name of a command to run…'
    else if (m === 'line') this.input.placeholder = 'Type a line number to go to…'
    else if (m === 'symbols') this.input.placeholder = 'Type the name of a symbol…'
    else if (m === 'help') this.input.placeholder = 'Select a Quick Open mode…'
    else this.input.placeholder = 'Search files by name (type > for commands, @ for symbols, : for line)'
  }

  private async refresh(): Promise<void> {
    const seq = ++this.seq
    const v = this.input.value
    const mode = this.mode()
    this.syncPlaceholder()

    if (mode === 'help') {
      this.items = [
        {
          label: '…',
          dir: 'Go to File',
          icon: 'file',
          stayOpen: true,
          run: () => this.setPrefix('')
        },
        {
          label: '>',
          dir: 'Show and Run Commands',
          icon: 'terminal',
          stayOpen: true,
          run: () => this.setPrefix('>')
        },
        {
          label: '@',
          dir: 'Go to Symbol in Workspace',
          icon: 'code',
          stayOpen: true,
          run: () => this.setPrefix('@')
        },
        {
          label: ':',
          dir: 'Go to Line',
          icon: 'arrowRight',
          stayOpen: true,
          run: () => this.setPrefix(':')
        }
      ]
      this.emptyMessage = ''
      this.index = 0
      this.render()
      return
    }

    if (mode === 'line') {
      const hasEd = this.source.hasActiveEditor ? this.source.hasActiveEditor() : true
      const rawLine = v.slice(1).trim()
      const n = Number(rawLine)
      if (!hasEd) {
        this.items = []
        this.emptyMessage = 'Open a text editor first to go to a line'
      } else if (!rawLine) {
        this.items = []
        this.emptyMessage = 'Type a line number to jump to (e.g. :42)'
      } else if (!Number.isInteger(n) || n <= 0) {
        this.items = []
        this.emptyMessage = 'Enter a positive line number'
      } else {
        this.items = [{ label: `Go to line ${n}`, icon: 'arrowRight', run: () => this.source.gotoLine(n) }]
        this.emptyMessage = ''
      }
      this.index = 0
      this.render()
      return
    }

    if (mode === 'symbols') {
      const q = v.slice(1).trim()
      if (!this.source.symbols || !this.source.openSymbol) {
        this.items = []
        this.emptyMessage = 'Symbol search unavailable'
        this.index = 0
        this.render()
        return
      }
      if (!q) {
        this.items = []
        this.emptyMessage = 'Type to search workspace symbols'
        this.index = 0
        this.render()
        return
      }
      const matches = await this.source.symbols(q).catch(() => [] as WorkspaceSymbolMatch[])
      if (seq !== this.seq || this.input.value !== v) return
      this.items = matches.slice(0, 100).map((sym) => ({
        label: sym.name,
        category: sym.kind,
        dir: `${sym.relPath}:${sym.line}`,
        icon: 'code',
        run: (opts) => this.source.openSymbol?.(sym, opts)
      }))
      this.emptyMessage = 'No matching workspace symbols'
      this.index = 0
      this.render()
      return
    }

    if (mode === 'commands') {
      const cmds = this.source.commands()
      const q = v.slice(1).trim()
      const scored: { cmd: Command; search: string; score: number; hits: number[] }[] = []
      for (const c of cmds) {
        const search = c.category ? `${c.category}: ${c.label}` : c.label
        const res = score(q, search)
        if (!res) continue
        scored.push({ cmd: c, search, score: res.score, hits: res.hits })
      }
      scored.sort((a, b) => b.score - a.score || a.search.length - b.search.length)
      this.items = scored.slice(0, 200).map(({ cmd: c, hits }) => {
        const catPrefixLen = c.category ? c.category.length + 2 : 0
        const labelHits = hits
          .filter((pos) => pos >= catPrefixLen && pos < catPrefixLen + c.label.length)
          .map((pos) => pos - catPrefixLen)
        return {
          label: c.label,
          category: c.category,
          key: c.key ? formatKey(c.key) : undefined,
          icon: c.icon,
          hits: labelHits,
          run: () => c.run()
        }
      })
      this.emptyMessage = 'No matching commands'
      this.index = 0
      this.render()
      return
    }

    // Files mode
    const abs = this.source.absolute(v.trim())
    if (abs) {
      this.items = [
        {
          label: toOsPath(abs.path) + (abs.line ? `:${abs.line}` : ''),
          key: 'Open',
          icon: 'file',
          run: (opts) => this.source.openPath(abs.path, abs.line, opts)
        }
      ]
      this.emptyMessage = ''
      this.index = 0
      this.render()
      return
    }

    const files = await this.source.files()
    if (seq !== this.seq || this.input.value !== v) return
    const ranked = rank(v.trim(), files, 80)
    this.items = ranked.map((r) => {
      const cut = r.item.lastIndexOf('/')
      const name = r.item.slice(cut + 1)
      return {
        label: name,
        dir: cut > 0 ? r.item.slice(0, cut) : '',
        icon: fileIconFor(name, false),
        hits: r.hits.filter((i) => i > cut).map((i) => i - cut - 1),
        run: (opts) => this.source.openFile(r.item, opts)
      }
    })
    this.emptyMessage = 'No matching files'
    this.index = 0
    this.render()
  }

  private render(): void {
    const frag = document.createDocumentFragment()
    if (!this.items.length) {
      const fallback = this.mode() === 'files' ? 'No matching files' : 'No matching commands'
      const empty = h('li', 'empty', this.emptyMessage || fallback)
      empty.setAttribute('role', 'option')
      empty.setAttribute('aria-disabled', 'true')
      frag.append(empty)
      this.input.removeAttribute('aria-activedescendant')
      this.list.replaceChildren(frag)
      return
    }

    this.items.forEach((it, i) => {
      const li = h('li')
      const optId = `palette-opt-${i}`
      li.id = optId
      li.dataset.i = String(i)
      li.setAttribute('role', 'option')
      const active = i === this.index
      li.setAttribute('aria-selected', String(active))
      if (active) li.classList.add('active')

      if (it.icon) {
        li.append(svgIcon(it.icon, `pal-ic ic-${it.icon} ${fileIconToneClass(it.icon)}`))
      }

      const name = h('span', 'name')
      if (it.category) {
        name.append(h('span', 'pal-cat-inline', `${it.category}: `))
      }

      const hits = new Set(it.hits ?? [])
      let run = ''
      let inHit = false
      const flush = (): void => {
        if (!run) return
        if (inHit) name.append(h('mark', '', run))
        else name.append(run)
        run = ''
      }
      for (let c = 0; c < it.label.length; c++) {
        const hit = hits.has(c)
        if (hit !== inHit) {
          flush()
          inHit = hit
        }
        run += it.label[c]
      }
      flush()
      li.append(name)

      if (it.dir) li.append(h('span', 'dir', it.dir))
      if (it.key) li.append(h('kbd', 'key', it.key))
      frag.append(li)
    })

    this.list.replaceChildren(frag)
    this.input.setAttribute('aria-activedescendant', `palette-opt-${this.index}`)
  }

  private setActive(nextIndex: number): void {
    if (!this.items.length) return
    this.index = (nextIndex + this.items.length) % this.items.length
    const children = this.list.children
    for (let i = 0; i < children.length; i++) {
      const el = children[i] as HTMLElement
      const isAct = i === this.index
      el.classList.toggle('active', isAct)
      el.setAttribute('aria-selected', String(isAct))
    }
    this.input.setAttribute('aria-activedescendant', `palette-opt-${this.index}`)
    children[this.index]?.scrollIntoView({ block: 'nearest' })
  }

  private onKey(e: KeyboardEvent): void {
    const mod = isMac ? e.metaKey : e.ctrlKey
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      this.close()
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      this.setActive(this.index + (e.shiftKey ? -1 : 1))
      return
    }
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault()
      this.setActive(this.index + 1)
      return
    }
    if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault()
      this.setActive(this.index - 1)
      return
    }
    if (e.key === 'PageDown') {
      e.preventDefault()
      this.setActive(Math.min(this.items.length - 1, this.index + 10))
      return
    }
    if (e.key === 'PageUp') {
      e.preventDefault()
      this.setActive(Math.max(0, this.index - 10))
      return
    }

    // VS Code background multi-open: Ctrl+Enter / Cmd+Enter or ArrowRight at end of input
    const m = this.mode()
    if (m === 'files' || m === 'symbols') {
      if (e.key === 'Enter' && mod) {
        e.preventDefault()
        this.accept(true)
        return
      }
      if (
        e.key === 'ArrowRight' &&
        !e.shiftKey &&
        !e.altKey &&
        this.input.selectionStart === this.input.value.length &&
        this.input.selectionEnd === this.input.value.length
      ) {
        e.preventDefault()
        this.accept(true)
        return
      }
    }

    if (e.key === 'Enter') {
      e.preventDefault()
      this.accept(false)
    }
  }

  private accept(background = false): void {
    const it = this.items[this.index]
    if (!it) return
    if (background || it.stayOpen) {
      it.run({ background: true })
      this.input.focus()
      return
    }
    this.close(false)
    it.run({ background: false })
  }
}
