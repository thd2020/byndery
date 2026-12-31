import {
  formatDurationMs,
  formatShellName,
  isImportedEntry,
  isValidTimestamp,
  type HistoryEntry,
  type HistoryScope
} from '../../shared/history'
import { formatBytes, formatDate, onUiLocaleChange, t, type MessageKey } from '../../shared/i18n/index.ts'
import { basename } from '../../shared/paths'
import { api, h, isMac } from './bridge'
import { svgIcon } from './icons'
import { chordOf, formatKey, normalizeChord } from './keymap'
import { toOsPath } from './pathbar'
import { showToast } from './toast'

const SCOPES: { id: HistoryScope; labelKey: MessageKey }[] = [
  { id: 'all', labelKey: 'explorer.history.scopeAll' },
  { id: 'workspace', labelKey: 'explorer.history.scopeWorkspace' },
  { id: 'folder', labelKey: 'explorer.history.scopeFolder' },
  { id: 'session', labelKey: 'explorer.history.scopeTerminal' }
]

type HistoryBucketId = 'today' | 'yesterday' | 'earlier' | 'imported'

const BUCKET_LABEL_KEYS: Record<HistoryBucketId, MessageKey> = {
  today: 'explorer.history.bucketToday',
  yesterday: 'explorer.history.bucketYesterday',
  earlier: 'explorer.history.bucketEarlier',
  imported: 'explorer.history.bucketImported'
}

function formatHistoryRelativeTime(ts: number | null | undefined): string {
  if (!isValidTimestamp(ts)) return ''
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (sec < 45) return t('explorer.history.justNow')
  if (sec < 3600) return t('common.minutesAgo', { count: Math.floor(sec / 60) })
  if (sec < 86400) return t('common.hoursAgo', { count: Math.floor(sec / 3600) })
  if (sec < 86400 * 14) return t('common.daysAgo', { count: Math.floor(sec / 86400) })
  return formatDate(ts, { month: 'short', day: 'numeric' })
}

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
 * Command memory search dialog with scope filters, Recorded / Failed-only chips,
 * ARIA combobox/listbox semantics, focus trap, monospace command block, and
 * honest imported / empty-output preview.
 */
export class HistoryPanel {
  private backdrop = h('div', 'modal-backdrop')
  private el = h('div', 'history')
  private input = h('input', 'history-input')
  private scopeEl = h('div', 'history-scopes')
  private recordedBtn = h('button', 'history-scope')
  private failedBtn = h('button', 'history-scope history-failed')
  private list = h('ul', 'history-list')
  private cmdPreview = h('pre', 'history-cmd-preview')
  private preview = h('pre', 'history-output')
  private meta = h('div', 'history-meta')
  private copyCmdBtn = h('button', 'text-btn history-copy')
  private copyCmdLabel = h('span', '')
  private copyOutBtn = h('button', 'text-btn history-copy')
  private copyOutLabel = h('span', '')
  private truncBanner = h('div', 'history-truncated')
  private foot = h('div', 'history-foot')

  private entries: HistoryEntry[] = []
  private index = 0
  private scope: HistoryScope = 'all'
  private recordedOnly = false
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
    this.el.dataset.ownKeys = ''

    this.input.spellcheck = false
    this.input.setAttribute('role', 'combobox')
    this.input.setAttribute('aria-autocomplete', 'list')
    this.input.setAttribute('aria-controls', 'history-list')
    this.input.setAttribute('aria-expanded', 'false')

    this.list.id = 'history-list'
    this.list.setAttribute('role', 'listbox')

    this.recordedBtn.type = 'button'
    this.recordedBtn.setAttribute('aria-pressed', 'false')
    this.recordedBtn.addEventListener('mousedown', (e) => e.preventDefault())
    this.recordedBtn.addEventListener('click', () => this.toggleRecordedOnly())

    this.failedBtn.type = 'button'
    this.failedBtn.setAttribute('aria-pressed', 'false')
    this.failedBtn.addEventListener('mousedown', (e) => e.preventDefault())
    this.failedBtn.addEventListener('click', () => this.toggleFailedOnly())

    const filters = h('div', 'history-filters')
    filters.append(this.scopeEl, h('span', 'history-sep'), this.recordedBtn, this.failedBtn)

    const head = h('div', 'history-head')
    head.append(svgIcon('clock', 'history-search-ic'), this.input, filters)

    this.copyCmdBtn.type = 'button'
    this.copyCmdBtn.append(svgIcon('copy', 'ic'), this.copyCmdLabel)
    this.copyCmdBtn.addEventListener('click', () => {
      const e = this.entries[this.index]
      if (!e) return
      api.clipboard.write(e.command)
      showToast(t('explorer.history.copiedCommand'), 'info', { durationMs: 1600 })
    })

    this.copyOutBtn.type = 'button'
    this.copyOutBtn.append(svgIcon('clipboard', 'ic'), this.copyOutLabel)
    this.copyOutBtn.addEventListener('click', () => {
      if (!this.currentOutput) return
      api.clipboard.write(this.currentOutput)
      showToast(t('explorer.history.copiedOutput'), 'info', { durationMs: 1600 })
    })

    const metaRow = h('div', 'history-meta-bar')
    const metaActions = h('div', 'history-meta-actions')
    metaActions.append(this.copyCmdBtn, this.copyOutBtn)
    metaRow.append(this.meta, metaActions)

    this.truncBanner.hidden = true
    this.cmdPreview.hidden = true

    const right = h('div', 'history-right')
    right.append(this.cmdPreview, metaRow, this.truncBanner, this.preview)

    const body = h('div', 'history-body')
    body.append(this.list, right)

    this.syncStaticLabels()
    this.renderFooter()
    this.el.append(head, body, this.foot)
    document.body.append(this.backdrop, this.el)

    onUiLocaleChange(() => {
      this.syncStaticLabels()
      this.renderFooter()
      this.renderScopes()
      if (this.isOpen) {
        this.renderList()
        void this.showPreview()
      }
    })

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

  private syncStaticLabels(): void {
    this.el.setAttribute('aria-label', t('explorer.history.listLabel'))
    this.input.placeholder = t('explorer.history.searchPlaceholder')
    this.list.setAttribute('aria-label', t('explorer.history.matchingCommands'))
    this.recordedBtn.textContent = t('explorer.history.recorded')
    this.recordedBtn.title = t('explorer.history.recordedDialogTitle')
    this.failedBtn.textContent = t('explorer.history.failed')
    this.failedBtn.title = t('explorer.history.failedDialogTitle', { key: formatKey('Alt+F') })
    this.copyCmdLabel.textContent = t('explorer.history.copyCmdShort')
    this.copyCmdBtn.title = t('explorer.history.copyCmdTooltip')
    this.copyOutLabel.textContent = t('explorer.history.copyOutputShort')
    if (this.currentOutput || !this.isOpen) {
      this.copyOutBtn.title = t('explorer.history.copyOutputTooltip')
    }
    this.truncBanner.textContent = t('explorer.history.outputTruncatedBanner')
  }

  private renderFooter(): void {
    const scopeKey = formatKey(this.scopeChord()) || formatKey('Mod+K')
    const failedKey = formatKey('Alt+F')
    const forgetKey = isMac ? formatKey('Shift+Backspace') : formatKey('Shift+Delete')
    const items: [string, string][] = [
      [formatKey('Enter'), t('explorer.history.run')],
      [formatKey('Tab'), t('explorer.history.editAtPrompt')],
      [scopeKey, t('explorer.history.footerScope')],
      [failedKey, t('explorer.history.failed')],
      [forgetKey, t('explorer.history.forget')],
      [formatKey('Escape'), t('common.close')]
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

  private toggleRecordedOnly(): void {
    this.recordedOnly = !this.recordedOnly
    this.recordedBtn.setAttribute('aria-pressed', String(this.recordedOnly))
    this.recordedBtn.classList.toggle('active', this.recordedOnly)
    void this.refresh()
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
        const b = h('button', 'history-scope', t(s.labelKey))
        b.type = 'button'
        b.setAttribute('aria-pressed', String(s.id === this.scope))
        b.addEventListener('mousedown', (e) => e.preventDefault())
        b.addEventListener('click', () => {
          this.scope = s.id
          this.renderScopes()
          void this.refresh()
        })
        return b
      })
    )
    this.recordedBtn.setAttribute('aria-pressed', String(this.recordedOnly))
    this.recordedBtn.classList.toggle('active', this.recordedOnly)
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
        source: this.recordedOnly ? 'recorded' : 'all',
        cwd: this.target?.cwd,
        root: this.target?.root,
        session: this.target?.session,
        failedOnly: this.failedOnly || undefined,
        limit: 200
      })
    } catch (err) {
      showToast(t('explorer.history.searchFailed'), 'error', { detail: String(err) })
      return
    }
    if (seq !== this.seq) return
    this.entries = rows
    this.index =
      preserveIndex != null && rows.length > 0
        ? Math.max(0, Math.min(preserveIndex, rows.length - 1))
        : 0
    this.renderList()
    this.list.querySelector(`li[data-i="${this.index}"]`)?.scrollIntoView({ block: 'nearest' })
    void this.showPreview()
  }

  private renderList(): void {
    const frag = document.createDocumentFragment()
    if (!this.entries.length) {
      const msg = this.failedOnly
        ? t('explorer.history.emptyFailed')
        : this.recordedOnly
          ? t('explorer.history.emptyRecorded')
          : this.input.value
            ? t('explorer.history.emptyMatching')
            : t('explorer.history.emptyDefault')
      const empty = h('li', 'empty', msg)
      empty.setAttribute('role', 'option')
      empty.setAttribute('aria-disabled', 'true')
      frag.append(empty)
      this.input.removeAttribute('aria-activedescendant')
      this.list.replaceChildren(frag)
      return
    }

    const now = new Date()
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const startOfYesterday = startOfToday - 86_400_000
    let currentBucket: HistoryBucketId | '' = ''

    this.entries.forEach((e, i) => {
      const imported = isImportedEntry(e)
      const bucket: HistoryBucketId = !isValidTimestamp(e.startedAt)
        ? imported
          ? 'imported'
          : 'earlier'
        : e.startedAt >= startOfToday
          ? 'today'
          : e.startedAt >= startOfYesterday
            ? 'yesterday'
            : 'earlier'

      if (bucket !== currentBucket) {
        currentBucket = bucket
        const groupLi = h('li', 'history-group', t(BUCKET_LABEL_KEYS[bucket]))
        groupLi.setAttribute('role', 'presentation')
        frag.append(groupLi)
      }

      const li = h('li', 'history-row')
      li.id = `history-opt-${i}`
      li.dataset.i = String(i)
      li.setAttribute('role', 'option')
      const active = i === this.index
      li.setAttribute('aria-selected', String(active))
      if (active) li.classList.add('active')

      const failed = !imported && e.exit != null && e.exit !== 0
      const top = h('div', 'history-row-top')
      const firstLine = (e.command.split('\n').find((l) => l.trim().length > 0) ?? e.command).trim()
      const cmd = h('span', 'history-cmd', firstLine || e.command)
      top.append(cmd)
      if (failed) {
        top.append(h('span', 'sb-hist-exit-tag', t('explorer.history.exitTag', { code: String(e.exit) })))
      }

      const sub = h('div', 'history-row-sub')
      const parts: string[] = []
      const rel = formatHistoryRelativeTime(e.startedAt)
      if (imported) {
        parts.push(t('explorer.history.importedTag'))
        const shell = formatShellName(e.shell)
        if (shell) parts.push(shell)
        if (rel) parts.push(rel)
      } else {
        if (e.cwd) parts.push(basename(e.cwd) || e.cwd)
        if (typeof e.durationMs === 'number' && e.durationMs >= 100) {
          const dur = formatDurationMs(e.durationMs)
          if (dur) parts.push(dur)
        }
        if (rel) parts.push(rel)
      }
      sub.textContent = parts.join(' · ')

      li.title = e.command
      li.append(top)
      if (parts.length > 0) li.append(sub)
      frag.append(li)
    })
    this.list.replaceChildren(frag)
    this.input.setAttribute('aria-activedescendant', `history-opt-${this.index}`)
  }

  private select(i: number): void {
    if (!this.entries.length) return
    this.index = (i + this.entries.length) % this.entries.length
    for (const li of this.list.querySelectorAll<HTMLElement>('li[data-i]')) {
      const isAct = Number(li.dataset.i) === this.index
      li.classList.toggle('active', isAct)
      li.setAttribute('aria-selected', String(isAct))
    }
    this.input.setAttribute('aria-activedescendant', `history-opt-${this.index}`)
    this.list.querySelector(`li[data-i="${this.index}"]`)?.scrollIntoView({ block: 'nearest' })
    void this.showPreview()
  }

  private emptyOutputMessage(e: HistoryEntry, truncated: boolean): string {
    const shell = formatShellName(e.shell)
    if (isImportedEntry(e)) {
      return shell
        ? t('explorer.history.importedNoOutputWithShell', { shell })
        : t('explorer.history.importedNoOutput')
    }
    if (truncated || e.outputTruncated) {
      return t('explorer.history.outputPruned')
    }
    return t('explorer.history.noOutputCaptured')
  }

  private async showPreview(): Promise<void> {
    const e = this.entries[this.index]
    const seq = ++this.previewSeq
    this.currentOutput = ''
    this.truncBanner.hidden = true
    if (!e) {
      this.cmdPreview.hidden = true
      this.cmdPreview.textContent = ''
      this.meta.replaceChildren()
      this.preview.classList.add('none')
      this.preview.textContent = ''
      this.copyCmdBtn.disabled = true
      this.copyOutBtn.disabled = true
      return
    }
    this.copyCmdBtn.disabled = false
    this.copyOutBtn.disabled = true
    this.cmdPreview.hidden = false
    this.cmdPreview.textContent = e.command

    const imported = isImportedEntry(e)
    const items: HTMLElement[] = []

    if (imported) {
      items.push(h('span', 'history-meta-item', t('explorer.history.bucketImported')))
    } else if (e.exit != null && e.exit !== 0) {
      items.push(h('span', 'sb-hist-exit-tag', t('explorer.history.exitTag', { code: String(e.exit) })))
    } else if (e.exit === 0) {
      items.push(h('span', 'history-meta-item is-mono', t('explorer.history.exitTag', { code: '0' })))
    }

    const shell = formatShellName(e.shell)
    if (shell) items.push(h('span', 'history-meta-item', shell))

    if (e.cwd) {
      const cwdEl = h('span', 'history-meta-item is-mono', basename(e.cwd) || e.cwd)
      cwdEl.title = toOsPath(e.cwd)
      items.push(cwdEl)
    }

    if (typeof e.durationMs === 'number' && e.durationMs >= 100) {
      const dur = formatDurationMs(e.durationMs)
      if (dur) items.push(h('span', 'history-meta-item is-mono', dur))
    }

    // Guard timestamp strictly — NEVER render 1/1/1970!
    if (isValidTimestamp(e.startedAt)) {
      items.push(
        h('span', 'history-meta-item is-mono', formatDate(e.startedAt, { dateStyle: 'short', timeStyle: 'medium' }))
      )
    }

    const sizeTxt = e.outputBytes > 0 ? formatBytes(e.outputBytes) : ''
    if (sizeTxt) items.push(h('span', 'history-meta-item is-mono', sizeTxt))

    const metaNodes: Node[] = []
    items.forEach((item, idx) => {
      if (idx > 0) {
        const sep = h('span', 'sb-hist-dot', '·')
        sep.setAttribute('aria-hidden', 'true')
        metaNodes.push(sep)
      }
      metaNodes.push(item)
    })

    this.meta.replaceChildren(...metaNodes)
    this.meta.title = e.cwd ? toOsPath(e.cwd) : ''

    this.preview.classList.add('none')
    this.preview.textContent = e.outputBytes
      ? t('explorer.history.loadingOutput')
      : this.emptyOutputMessage(e, Boolean(e.outputTruncated))

    const out = e.outputBytes ? await api.history.output(e.id).catch(() => null) : null
    if (seq !== this.previewSeq) return
    const text = out?.text ?? ''
    const truncated = Boolean(out?.truncated || e.outputTruncated)
    this.currentOutput = text
    this.copyOutBtn.disabled = !text
    this.copyOutBtn.title = text
      ? t('explorer.history.copyOutputTooltip')
      : imported
        ? t('explorer.history.importedNoOutputTooltip')
        : t('explorer.history.noOutputToCopyTooltip')
    this.truncBanner.hidden = !text || !truncated
    this.preview.classList.toggle('none', !text)
    this.preview.textContent = text || this.emptyOutputMessage(e, truncated)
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
          .then(() => {
            window.dispatchEvent(new CustomEvent('byndery:history-changed'))
            return this.refresh(prevIdx)
          })
          .catch((err) => showToast(t('explorer.history.removeFailed'), 'error', { detail: String(err) }))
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
