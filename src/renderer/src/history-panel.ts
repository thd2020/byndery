import type { HistoryEntry, HistoryScope } from '../../shared/history'
import { basename } from '../../shared/paths'
import { api, h, isMac } from './bridge'
import { svgIcon } from './icons'
import { chordOf, formatKey, normalizeChord } from './keymap'
import { showToast } from './toast'

const SCOPES: { id: HistoryScope; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'folder', label: 'Folder' },
  { id: 'session', label: 'Terminal' }
]

export interface HistoryTarget {
  cwd: string
  root: string
  session: string
  /** Replaces the prompt's line with `text`; runs it when `run` is set. */
  put(text: string, run: boolean): void
}

export interface HistoryPanelOptions {
  getScopeChord?: () => string
}

/**
 * Command memory search dialog with scope filters, Failed-only chip, ARIA
 * combobox/listbox semantics, focus trap, and copyable output preview.
 */
export class HistoryPanel {
  private backdrop = h('div', 'modal-backdrop')
  private el = h('div', 'history')
  private input = h('input', 'history-input')
  private scopeEl = h('div', 'history-scopes')
  private failedBtn = h('button', 'history-scope history-failed', 'Failed only')
  private list = h('ul', 'history-list')
  private preview = h('pre', 'history-output')
  private meta = h('div', 'history-meta')
  private copyCmdBtn = h('button', 'text-btn history-copy')
  private copyOutBtn = h('button', 'text-btn history-copy')
  private truncBanner = h('div', 'history-truncated', 'Output was truncated to fit the command history size limit.')
  private foot = h('div', 'history-foot')

  private entries: HistoryEntry[] = []
  private index = 0
  private scope: HistoryScope = 'all'
  private failedOnly = false
  private currentOutput = ''
  private target: HistoryTarget | null = null
  private restoreFocus: HTMLElement | null = null
  private seq = 0
  private previewSeq = 0

  constructor(private opts: HistoryPanelOptions = {}) {
    this.backdrop.hidden = true
    this.el.hidden = true
    this.el.setAttribute('role', 'dialog')
    this.el.setAttribute('aria-modal', 'true')
    this.el.setAttribute('aria-label', 'Command history')
    this.el.dataset.ownKeys = ''

    this.input.placeholder = 'Search commands and output…'
    this.input.spellcheck = false
    this.input.setAttribute('role', 'combobox')
    this.input.setAttribute('aria-autocomplete', 'list')
    this.input.setAttribute('aria-controls', 'history-list')
    this.input.setAttribute('aria-expanded', 'false')

    this.list.id = 'history-list'
    this.list.setAttribute('role', 'listbox')
    this.list.setAttribute('aria-label', 'Matching commands')

    this.failedBtn.type = 'button'
    this.failedBtn.title = `Show failed commands only (${formatKey('Alt+F')})`
    this.failedBtn.setAttribute('aria-pressed', 'false')
    this.failedBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
    })
    this.failedBtn.addEventListener('click', () => {
      this.toggleFailedOnly()
    })

    const filters = h('div', 'history-filters')
    filters.append(this.scopeEl, h('span', 'history-sep'), this.failedBtn)

    const head = h('div', 'history-head')
    head.append(svgIcon('clock', 'history-search-ic'), this.input, filters)

    this.copyCmdBtn.type = 'button'
    this.copyCmdBtn.append(svgIcon('copy', 'ic'), h('span', '', 'Copy cmd'))
    this.copyCmdBtn.title = 'Copy command to clipboard'
    this.copyCmdBtn.addEventListener('click', () => {
      const e = this.entries[this.index]
      if (!e) return
      api.clipboard.write(e.command)
      showToast('Copied command', 'info', { durationMs: 1600 })
    })

    this.copyOutBtn.type = 'button'
    this.copyOutBtn.append(svgIcon('copy', 'ic'), h('span', '', 'Copy output'))
    this.copyOutBtn.title = 'Copy command output to clipboard'
    this.copyOutBtn.addEventListener('click', () => {
      if (!this.currentOutput) return
      api.clipboard.write(this.currentOutput)
      showToast('Copied output', 'info', { durationMs: 1600 })
    })

    const metaRow = h('div', 'history-meta-bar')
    const metaActions = h('div', 'history-meta-actions')
    metaActions.append(this.copyCmdBtn, this.copyOutBtn)
    metaRow.append(this.meta, metaActions)

    this.truncBanner.hidden = true

    const right = h('div', 'history-right')
    right.append(metaRow, this.truncBanner, this.preview)

    const body = h('div', 'history-body')
    body.append(this.list, right)

    this.renderFooter()
    this.el.append(head, body, this.foot)
    document.body.append(this.backdrop, this.el)

    this.backdrop.addEventListener('mousedown', () => this.close())
    this.input.addEventListener('input', () => void this.refresh())
    this.el.addEventListener('keydown', (e) => this.onKey(e))
    this.list.addEventListener('mousedown', (e) => {
      const li = (e.target as HTMLElement).closest('li')
      if (!li?.dataset.i) return
      e.preventDefault()
      this.select(Number(li.dataset.i))
    })
    this.list.addEventListener('dblclick', (e) => {
      const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-i]')
      if (!li?.dataset.i) return
      this.select(Number(li.dataset.i))
      this.accept(false)
    })
  }

  get isOpen(): boolean {
    return !this.el.hidden
  }

  private scopeChord(): string {
    return this.opts.getScopeChord?.() || 'Mod+K'
  }

  private renderFooter(): void {
    const scopeKey = formatKey(this.scopeChord()) || formatKey('Mod+K')
    const failedKey = formatKey('Alt+F')
    const forgetKey = isMac ? formatKey('Shift+Backspace') : formatKey('Shift+Delete')
    const items: [string, string][] = [
      [formatKey('Enter'), 'Run'],
      [formatKey('Tab'), 'Edit at prompt'],
      [scopeKey, 'Scope'],
      [failedKey, 'Failed only'],
      [forgetKey, 'Forget'],
      [formatKey('Escape'), 'Close']
    ]
    const frag = document.createDocumentFragment()
    for (const [k, label] of items) {
      const span = h('span')
      span.append(h('kbd', '', k), ` ${label}`)
      frag.append(span)
    }
    this.foot.replaceChildren(frag)
  }

  async open(target: HistoryTarget, initial = ''): Promise<void> {
    this.target = target
    if (!this.isOpen) this.restoreFocus = document.activeElement as HTMLElement | null
    this.backdrop.hidden = false
    this.el.hidden = false
    this.input.setAttribute('aria-expanded', 'true')
    this.input.value = initial
    this.renderFooter()
    this.input.focus()
    this.renderScopes()
    await this.refresh()
  }

  close(restore = true): void {
    if (this.el.hidden) return
    this.el.hidden = true
    this.backdrop.hidden = true
    this.input.setAttribute('aria-expanded', 'false')
    this.input.removeAttribute('aria-activedescendant')
    if (restore) this.restoreFocus?.focus()
  }

  private toggleFailedOnly(): void {
    this.failedOnly = !this.failedOnly
    this.failedBtn.setAttribute('aria-pressed', String(this.failedOnly))
    this.failedBtn.classList.toggle('active', this.failedOnly)
    void this.refresh()
  }

  private renderScopes(): void {
    this.scopeEl.replaceChildren(
      ...SCOPES.map((s) => {
        const b = h('button', 'history-scope', s.label)
        b.type = 'button'
        b.setAttribute('aria-pressed', String(s.id === this.scope))
        b.addEventListener('mousedown', (e) => {
          e.preventDefault()
        })
        b.addEventListener('click', () => {
          this.scope = s.id
          this.renderScopes()
          void this.refresh()
        })
        return b
      })
    )
    this.failedBtn.setAttribute('aria-pressed', String(this.failedOnly))
    this.failedBtn.classList.toggle('active', this.failedOnly)
  }

  private async refresh(preserveIndex?: number): Promise<void> {
    const seq = ++this.seq
    let rows: HistoryEntry[] = []
    try {
      rows = await api.history.search({
        text: this.input.value,
        scope: this.scope,
        cwd: this.target?.cwd,
        root: this.target?.root,
        session: this.target?.session,
        failedOnly: this.failedOnly || undefined,
        limit: 200
      })
    } catch (err) {
      showToast('Could not search command history', 'error', { detail: String(err) })
      return
    }
    if (seq !== this.seq) return
    this.entries = rows
    this.index =
      preserveIndex != null && rows.length > 0
        ? Math.max(0, Math.min(preserveIndex, rows.length - 1))
        : 0
    this.renderList()
    this.list.children[this.index]?.scrollIntoView({ block: 'nearest' })
    void this.showPreview()
  }

  private renderList(): void {
    const frag = document.createDocumentFragment()
    if (!this.entries.length) {
      const msg = this.failedOnly
        ? 'No failed commands match'
        : this.input.value
          ? 'No matching commands'
          : 'No commands recorded yet'
      const empty = h('li', 'empty', msg)
      empty.setAttribute('role', 'option')
      empty.setAttribute('aria-disabled', 'true')
      frag.append(empty)
      this.input.removeAttribute('aria-activedescendant')
      this.list.replaceChildren(frag)
      return
    }
    this.entries.forEach((e, i) => {
      const li = h('li')
      li.id = `history-opt-${i}`
      li.dataset.i = String(i)
      li.setAttribute('role', 'option')
      const active = i === this.index
      li.setAttribute('aria-selected', String(active))
      if (active) li.classList.add('active')
      const mark = h('span', `history-mark ${e.exit == null ? '' : e.exit === 0 ? 'ok' : 'fail'}`)
      const cmd = h('span', 'history-cmd', e.command.split('\n')[0])
      const when = h('span', 'history-when', ago(e.startedAt))
      li.append(mark, cmd, when)
      frag.append(li)
    })
    this.list.replaceChildren(frag)
    this.input.setAttribute('aria-activedescendant', `history-opt-${this.index}`)
  }

  private select(i: number): void {
    if (!this.entries.length) return
    this.index = (i + this.entries.length) % this.entries.length
    for (const li of this.list.children) {
      const isAct = Number((li as HTMLElement).dataset.i) === this.index
      li.classList.toggle('active', isAct)
      li.setAttribute('aria-selected', String(isAct))
    }
    this.input.setAttribute('aria-activedescendant', `history-opt-${this.index}`)
    this.list.children[this.index]?.scrollIntoView({ block: 'nearest' })
    void this.showPreview()
  }

  private async showPreview(): Promise<void> {
    const e = this.entries[this.index]
    const seq = ++this.previewSeq
    this.currentOutput = ''
    this.truncBanner.hidden = true
    if (!e) {
      this.meta.replaceChildren()
      this.preview.classList.add('none')
      this.preview.textContent = ''
      this.copyCmdBtn.disabled = true
      this.copyOutBtn.disabled = true
      return
    }
    this.copyCmdBtn.disabled = false
    this.copyOutBtn.disabled = true

    const chips: HTMLElement[] = []
    if (e.cwd) chips.push(h('span', 'history-chip', basename(e.cwd) || e.cwd))
    if (e.exit != null) {
      chips.push(h('span', `history-chip ${e.exit === 0 ? 'ok' : 'fail'}`, `exit ${e.exit}`))
    }
    if (e.durationMs >= 1000) chips.push(h('span', 'history-chip', `${(e.durationMs / 1000).toFixed(1)}s`))
    if (e.startedAt) chips.push(h('span', 'history-chip', new Date(e.startedAt).toLocaleString()))
    this.meta.replaceChildren(...chips)
    this.meta.title = e.cwd

    // Clear stale preview immediately while loading the selected entry's output.
    this.preview.classList.add('none')
    this.preview.textContent = e.outputBytes
      ? 'Loading output…'
      : e.session === 'imported'
        ? 'Imported from shell history'
        : 'No captured output'

    const out = e.outputBytes ? await api.history.output(e.id).catch(() => null) : null
    if (seq !== this.previewSeq) return
    const text = out?.text ?? ''
    this.currentOutput = text
    this.copyOutBtn.disabled = !text
    this.truncBanner.hidden = !out?.truncated
    this.preview.classList.toggle('none', !text)
    this.preview.textContent = text || (e.session === 'imported' ? 'Imported from shell history' : 'No captured output')
  }

  private onKey(e: KeyboardEvent): void {
    const mod = isMac ? e.metaKey : e.ctrlKey
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      this.close()
      return
    }
    if (e.altKey && e.code === 'KeyF') {
      e.preventDefault()
      this.toggleFailedOnly()
      return
    }
    const pressedChord = chordOf(e)
    const scopeTarget = normalizeChord(this.scopeChord())
    if (pressedChord && scopeTarget && pressedChord === scopeTarget) {
      e.preventDefault()
      const i = SCOPES.findIndex((s) => s.id === this.scope)
      this.scope = SCOPES[(i + 1) % SCOPES.length].id
      this.renderScopes()
      void this.refresh()
      return
    }
    if (e.key === 'ArrowDown' || (mod && e.key === 'n')) {
      e.preventDefault()
      this.select(this.index + 1)
      return
    }
    if (e.key === 'ArrowUp' || (mod && e.key === 'p')) {
      e.preventDefault()
      this.select(this.index - 1)
      return
    }
    if (e.key === 'Enter' && document.activeElement === this.input) {
      e.preventDefault()
      this.accept(true)
      return
    }
    if (e.key === 'Tab' && document.activeElement === this.input && !e.shiftKey) {
      e.preventDefault()
      this.accept(false)
      return
    }
    if (e.key === 'Tab') {
      // Focus trap: cycle focus cleanly inside visible modal controls.
      const focusables = [...this.el.querySelectorAll<HTMLElement>('input, button:not([hidden]):not(:disabled)')].filter(
        (el) => el.offsetParent !== null
      )
      if (!focusables.length) return
      e.preventDefault()
      const idx = focusables.indexOf(document.activeElement as HTMLElement)
      const next =
        idx < 0
          ? e.shiftKey
            ? focusables[focusables.length - 1]
            : focusables[0]
          : focusables[(idx + (e.shiftKey ? -1 : 1) + focusables.length) % focusables.length]
      next.focus()
      return
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && e.shiftKey) {
      e.preventDefault()
      const prevIdx = this.index
      const entry = this.entries[prevIdx]
      if (entry) {
        void api.history
          .remove(entry.id)
          .then(() => this.refresh(prevIdx))
          .catch((err) => showToast('Could not remove command', 'error', { detail: String(err) }))
      }
    }
  }

  private accept(run: boolean): void {
    const e = this.entries[this.index]
    const target = this.target
    this.close(false)
    if (!e || !target) return
    target.put(e.command, run)
  }
}

function ago(t: number): string {
  if (!t || t < 1e11) return ''
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`
  return new Date(t).toLocaleDateString()
}
