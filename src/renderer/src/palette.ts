import type { WorkspaceSymbolMatch } from '../../shared/api'
import { rank, score } from '../../shared/fuzzy'
import { onUiLocaleChange, t } from '../../shared/i18n/index.ts'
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

export interface QuickPickItem<T = string> {
  id: T
  label: string
  description?: string
  detail?: string
  keywords?: string[]
  icon?: IconName
  badge?: string
  active?: boolean
  disabled?: boolean
}

export interface QuickPickOptions<T = string> {
  title?: string
  subtitle?: string
  placeholder?: string
  items: readonly QuickPickItem<T>[]
}

export type PaletteMode = 'files' | 'commands' | 'line' | 'symbols' | 'help' | 'quickpick'

interface PaletteItem {
  label: string
  category?: string
  dir?: string
  key?: string
  badge?: string
  icon?: IconName
  hits?: number[]
  disabled?: boolean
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
  private qpHeaderEl: HTMLDivElement | null = null
  private activePick: {
    options: QuickPickOptions<unknown>
    resolve: (value: unknown | null) => void
  } | null = null
  private seq = 0

  constructor(
    private el: HTMLElement,
    private input: HTMLInputElement,
    private list: HTMLUListElement,
    private source: PaletteSource
  ) {
    this.el.setAttribute('role', 'dialog')
    this.el.setAttribute('aria-modal', 'true')
    this.el.setAttribute('aria-label', t('workbench.quickOpen'))
    this.el.dataset.ownKeys = ''

    this.input.setAttribute('role', 'combobox')
    this.input.setAttribute('aria-autocomplete', 'list')
    this.input.setAttribute('aria-controls', this.list.id || 'palette-list')
    this.input.setAttribute('aria-expanded', 'false')

    this.list.setAttribute('role', 'listbox')
    this.list.setAttribute('aria-label', t('workbench.results'))

    this.backdrop = document.getElementById('palette-backdrop') as HTMLDivElement | null
    this.backdrop?.addEventListener('mousedown', () => this.close())

    this.qpHeaderEl = h('div', 'palette-qp-header')
    this.qpHeaderEl.hidden = true
    this.el.prepend(this.qpHeaderEl)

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

    onUiLocaleChange(() => {
      this.el.setAttribute('aria-label', t('workbench.quickOpen'))
      this.list.setAttribute('aria-label', t('workbench.results'))
      this.syncPlaceholder()
      if (this.isOpen && !this.activePick) {
        void this.refresh()
      }
    })
  }

  get isOpen(): boolean {
    return !this.el.hidden
  }

  get currentMode(): PaletteMode {
    return this.mode()
  }

  show(prefix = ''): void {
    this.cancelActivePick()
    if (this.qpHeaderEl) this.qpHeaderEl.hidden = true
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

  /**
   * Opens a VS Code-style searchable Quick-Pick list inside the frosted
   * `#palette` overlay (used for Change File Encoding, Reopen/Save with
   * Encoding, and Change End of Line Sequence).
   */
  pick<T = string>(options: QuickPickOptions<T>): Promise<T | null> {
    this.cancelActivePick()
    if (!this.isOpen) this.restoreFocus = document.activeElement as HTMLElement | null

    return new Promise<T | null>((resolve) => {
      this.activePick = {
        options: options as QuickPickOptions<unknown>,
        resolve: resolve as (value: unknown | null) => void
      }

      if (this.qpHeaderEl) {
        if (options.title || options.subtitle) {
          this.qpHeaderEl.replaceChildren(
            h('span', 'palette-qp-title', options.title ?? ''),
            ...(options.subtitle ? [h('span', 'palette-qp-sub', options.subtitle)] : [])
          )
          this.qpHeaderEl.hidden = false
        } else {
          this.qpHeaderEl.hidden = true
        }
      }

      if (this.backdrop) this.backdrop.hidden = false
      this.el.hidden = false
      this.input.value = ''
      this.input.placeholder = options.placeholder ?? t('workbench.typeToFilter')
      this.input.setAttribute('aria-expanded', 'true')
      this.input.focus()
      void this.refresh()
    })
  }

  private cancelActivePick(): void {
    if (!this.activePick) return
    const pending = this.activePick
    this.activePick = null
    if (this.qpHeaderEl) this.qpHeaderEl.hidden = true
    pending.resolve(null)
  }

  close(restore = true): void {
    if (!this.isOpen) {
      this.cancelActivePick()
      return
    }
    this.cancelActivePick()
    this.el.hidden = true
    if (this.backdrop) this.backdrop.hidden = true
    this.input.setAttribute('aria-expanded', 'false')
    this.input.removeAttribute('aria-activedescendant')
    if (restore) this.restoreFocus?.focus()
  }

  private mode(): PaletteMode {
    if (this.activePick) return 'quickpick'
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
    if (this.activePick) {
      this.input.placeholder = this.activePick.options.placeholder ?? t('workbench.typeToFilter')
      return
    }
    const m = this.mode()
    if (m === 'commands') this.input.placeholder = t('workbench.palettePlaceholderCommands')
    else if (m === 'line') this.input.placeholder = t('workbench.palettePlaceholderLine')
    else if (m === 'symbols') this.input.placeholder = t('workbench.palettePlaceholderSymbols')
    else if (m === 'help') this.input.placeholder = t('workbench.palettePlaceholderHelp')
    else this.input.placeholder = t('workbench.palettePlaceholderFiles')
  }

  private async refresh(): Promise<void> {
    const seq = ++this.seq
    const v = this.input.value
    const mode = this.mode()
    this.syncPlaceholder()

    if (mode === 'quickpick' && this.activePick) {
      const pickSession = this.activePick
      const q = v.trim()
      const scored: { item: QuickPickItem<unknown>; score: number; hits: number[]; origIdx: number }[] = []

      pickSession.options.items.forEach((item, origIdx) => {
        if (!q) {
          scored.push({ item, score: 0, hits: [], origIdx })
          return
        }
        const labelRes = score(q, item.label)
        if (labelRes) {
          scored.push({ item, score: labelRes.score + 40, hits: labelRes.hits, origIdx })
          return
        }
        const haystack = [item.description ?? '', item.detail ?? '', ...(item.keywords ?? [])].join(' ')
        const metaRes = score(q, haystack)
        if (metaRes) {
          scored.push({ item, score: metaRes.score, hits: [], origIdx })
        }
      })

      if (q) {
        scored.sort((a, b) => b.score - a.score || a.origIdx - b.origIdx)
      }

      this.items = scored.map(({ item, hits }) => ({
        label: item.label,
        dir: item.description ?? item.detail,
        badge: item.badge,
        icon: item.icon,
        hits,
        disabled: item.disabled,
        run: () => {
          if (item.disabled) return
          const resolver = pickSession.resolve
          if (this.activePick === pickSession) {
            this.activePick = null
          }
          if (this.qpHeaderEl) this.qpHeaderEl.hidden = true
          resolver(item.id)
        }
      }))

      this.emptyMessage = t('workbench.paletteNoOptions')
      const activeIdx = !q ? scored.findIndex((s) => s.item.active && !s.item.disabled) : -1
      const firstEnabled = scored.findIndex((s) => !s.item.disabled)
      this.index = activeIdx >= 0 ? activeIdx : firstEnabled >= 0 ? firstEnabled : 0
      this.render()
      return
    }

    if (mode === 'help') {
      this.items = [
        {
          label: '…',
          dir: t('workbench.cmd.goToFile'),
          icon: 'file',
          stayOpen: true,
          run: () => this.setPrefix('')
        },
        {
          label: '>',
          dir: t('workbench.paletteHelpCommands'),
          icon: 'terminal',
          stayOpen: true,
          run: () => this.setPrefix('>')
        },
        {
          label: '@',
          dir: t('workbench.paletteHelpSymbols'),
          icon: 'code',
          stayOpen: true,
          run: () => this.setPrefix('@')
        },
        {
          label: ':',
          dir: t('workbench.paletteHelpLine'),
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
        this.emptyMessage = t('workbench.paletteLineNoEditor')
      } else if (!rawLine) {
        this.items = []
        this.emptyMessage = t('workbench.paletteLineHint')
      } else if (!Number.isInteger(n) || n <= 0) {
        this.items = []
        this.emptyMessage = t('workbench.paletteLineInvalid')
      } else {
        this.items = [{ label: t('workbench.paletteGoToLine', { line: String(n) }), icon: 'arrowRight', run: () => this.source.gotoLine(n) }]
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
        this.emptyMessage = t('workbench.paletteSymbolsUnavailable')
        this.index = 0
        this.render()
        return
      }
      if (!q) {
        this.items = []
        this.emptyMessage = t('workbench.paletteSymbolsHint')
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
      this.emptyMessage = t('workbench.paletteNoSymbols')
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
      this.emptyMessage = t('workbench.paletteNoCommands')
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
          key: t('common.open'),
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
    this.emptyMessage = t('workbench.paletteNoFiles')
    this.index = 0
    this.render()
  }

  private render(): void {
    const frag = document.createDocumentFragment()
    if (!this.items.length) {
      const fallback = this.mode() === 'files' ? t('workbench.paletteNoFiles') : t('workbench.paletteNoCommands')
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

      if (it.disabled) {
        li.classList.add('empty')
        li.setAttribute('aria-disabled', 'true')
      }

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
      if (it.badge) li.append(h('span', 'pal-badge-current', it.badge))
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
    if (!it || it.disabled) return
    if (this.activePick) {
      const restoreTarget = this.restoreFocus
      this.el.hidden = true
      if (this.backdrop) this.backdrop.hidden = true
      this.input.setAttribute('aria-expanded', 'false')
      this.input.removeAttribute('aria-activedescendant')
      it.run({ background: false })
      // If the handler didn't immediately chain another pick(), restore focus cleanly.
      queueMicrotask(() => {
        if (!this.isOpen) restoreTarget?.focus()
      })
      return
    }
    if (background || it.stayOpen) {
      it.run({ background: true })
      this.input.focus()
      return
    }
    this.close(false)
    it.run({ background: false })
  }
}
