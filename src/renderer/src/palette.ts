import { rank, score } from '../../shared/fuzzy'
import { h } from './bridge'
import { fileIconFor, svgIcon, type IconName } from './icons'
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

export type PaletteMode = 'files' | 'commands' | 'line'

interface PaletteItem {
  label: string
  category?: string
  dir?: string
  key?: string
  icon?: IconName
  hits?: number[]
  run: () => void
}

/**
 * Accessible quick-open & command palette with ARIA combobox/listbox roles,
 * focus trap, file-type icons, editor-mode/IDE/profile/layout commands,
 * go-to-line (`:`), and absolute path jumping.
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
    private source: {
      files: () => Promise<string[]>
      commands: () => Command[]
      openFile: (rel: string) => void
      gotoLine: (n: number) => void
      hasActiveEditor?: () => boolean
      /** An absolute path typed or pasted in either form, C:\x or /c/x, or null. */
      absolute: (input: string) => { path: string; line?: number } | null
      openPath: (path: string, line?: number) => void
    }
  ) {
    this.el.setAttribute('role', 'dialog')
    this.el.setAttribute('aria-modal', 'true')
    this.el.setAttribute('aria-label', 'Command palette')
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
      this.accept()
    })

    // Mode shortcut pills: support both pointer click and keyboard Enter/Space activation.
    for (const btn of el.querySelectorAll<HTMLButtonElement>('[data-palette-prefix]')) {
      btn.addEventListener('mousedown', (e) => {
        // Keep focus steady on mouse press while still letting `click` run.
        e.preventDefault()
      })
      btn.addEventListener('click', () => {
        const prefix = btn.dataset.palettePrefix ?? ''
        this.input.value = prefix
        this.input.focus()
        this.input.setSelectionRange(prefix.length, prefix.length)
        void this.refresh()
      })
    }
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
    return 'files'
  }

  private syncPlaceholder(): void {
    const m = this.mode()
    if (m === 'commands') this.input.placeholder = 'Type a command…'
    else if (m === 'line') this.input.placeholder = 'Go to line number…'
    else this.input.placeholder = 'Go to file, > for commands, : for line…'

    for (const btn of this.el.querySelectorAll<HTMLButtonElement>('[data-palette-prefix]')) {
      const p = btn.dataset.palettePrefix ?? ''
      const active = (p === '>' && m === 'commands') || (p === ':' && m === 'line') || (p === '' && m === 'files')
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
  }

  private async refresh(): Promise<void> {
    const seq = ++this.seq
    const v = this.input.value
    const mode = this.mode()
    this.syncPlaceholder()

    if (mode === 'line') {
      const hasEd = this.source.hasActiveEditor ? this.source.hasActiveEditor() : true
      const rawLine = v.slice(1).trim()
      const n = Number(rawLine)
      if (!hasEd) {
        this.items = []
        this.emptyMessage = 'Open a file in the editor to jump to a line'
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
    } else if (mode === 'commands') {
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
          run: c.run
        }
      })
      this.emptyMessage = 'No matching commands'
    } else {
      const abs = this.source.absolute(v.trim())
      if (abs) {
        this.items = [
          {
            label: toOsPath(abs.path) + (abs.line ? `:${abs.line}` : ''),
            key: 'Open',
            icon: 'file',
            run: () => this.source.openPath(abs.path, abs.line)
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
          run: () => this.source.openFile(r.item)
        }
      })
      this.emptyMessage = 'No matching files'
    }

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
        li.append(svgIcon(it.icon, `pal-ic ic-${it.icon}`))
      }
      if (it.category) {
        li.append(h('span', 'pal-cat', it.category))
      }

      const name = h('span', 'name')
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
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      this.close()
      return
    }
    if (e.key === 'Tab') {
      // Focus trap: keep Tab navigation inside the dialog.
      const focusables = [...this.el.querySelectorAll<HTMLElement>('input, button:not([hidden]):not(:disabled)')].filter(
        (el) => el.offsetParent !== null
      )
      if (!focusables.length) return
      e.preventDefault()
      const idx = focusables.indexOf(document.activeElement as HTMLElement)
      const next =
        idx < 0
          ? focusables[0]
          : focusables[(idx + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length]
      next.focus()
      return
    }
    if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault()
      this.setActive(this.index + 1)
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) {
      e.preventDefault()
      this.setActive(this.index - 1)
    } else if (e.key === 'PageDown') {
      e.preventDefault()
      this.setActive(Math.min(this.items.length - 1, this.index + 8))
    } else if (e.key === 'PageUp') {
      e.preventDefault()
      this.setActive(Math.max(0, this.index - 8))
    } else if (e.key === 'Enter' && document.activeElement === this.input) {
      e.preventDefault()
      this.accept()
    }
  }

  private accept(): void {
    const it = this.items[this.index]
    if (!it) return
    this.close(false)
    it.run()
  }
}
