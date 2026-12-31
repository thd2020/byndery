import type { IntegrationStatus, McpSnippet } from '../../../shared/api'
import {
  formatByteSize,
  formatDurationMs,
  formatRelativeTime,
  formatShellName,
  isImportedEntry,
  isValidTimestamp,
  type HistoryEntry
} from '../../../shared/history'
import { formatDate, onUiLocaleChange, t } from '../../../shared/i18n/index.ts'
import { api, h } from '../bridge'
import { svgIcon } from '../icons'
import { toOsPath } from '../pathbar'
import { showToast } from '../toast'

/**
 * Virtual Workbench Tab View for `byndery://history/<entryId>`.
 * Warp / Atuin / Raycast-inspired command inspector with inset monospace command block,
 * hairline structured metadata strip, toggleable output canvas, and honest empty states.
 */
export class HistoryOutputView {
  readonly el = h('div', 'vs-history-tab by-hist-tab')
  private entry: HistoryEntry | null = null
  private outputText = ''
  private truncated = false
  private wrapLines = true
  private deleted = false
  private loaded = false
  private loadError: string | null = null
  private unsubLocale: (() => void) | null = null

  constructor(
    private readonly entryId: number,
    private readonly onTitleResolved?: (shortCmd: string) => void,
    private readonly onPasteToTerminal?: (cmd: string) => void,
    private readonly onRunCommand?: (cmd: string) => void
  ) {
    this.el.append(h('div', 'vs-ext-loading', t('settings.historyView.loading')))
    this.unsubLocale = onUiLocaleChange(() => {
      if (this.loaded) this.render()
      else if (this.loadError) {
        this.el.replaceChildren(h('div', 'vs-ext-loading', t('settings.historyView.loadError', { error: this.loadError })))
      } else {
        this.el.replaceChildren(h('div', 'vs-ext-loading', t('settings.historyView.loading')))
      }
    })
    void this.load()
  }

  dispose(): void {
    this.unsubLocale?.()
    this.unsubLocale = null
  }

  private runInTerminal(cmd: string): void {
    if (this.onRunCommand) {
      this.onRunCommand(cmd)
    } else {
      window.dispatchEvent(new CustomEvent('byndery:run-command', { detail: { command: cmd, run: true } }))
    }
  }

  private pasteInTerminal(cmd: string): void {
    if (this.onPasteToTerminal) {
      this.onPasteToTerminal(cmd)
    } else {
      window.dispatchEvent(new CustomEvent('byndery:run-command', { detail: { command: cmd, run: false } }))
    }
  }

  private async fetchEntry(): Promise<HistoryEntry | null> {
    if (typeof api.history.get === 'function') {
      const direct = await api.history.get(this.entryId).catch(() => null)
      if (direct) return direct
    }
    const recent = await api.history.search({ text: '', scope: 'all', limit: 300 }).catch(() => [] as HistoryEntry[])
    return recent.find((r) => r.id === this.entryId) ?? null
  }

  private async load(): Promise<void> {
    try {
      const [entry, out] = await Promise.all([
        this.fetchEntry(),
        api.history.output(this.entryId).catch(() => null)
      ])
      this.entry = entry
      this.outputText = out?.text ?? ''
      this.truncated = Boolean(out?.truncated || entry?.outputTruncated)
      if (this.entry) {
        const firstLine = (this.entry.command.split('\n').find((l) => l.trim().length > 0) ?? this.entry.command).trim()
        const short = firstLine.length > 30 ? `${firstLine.slice(0, 29)}…` : firstLine
        this.onTitleResolved?.(short || `#${this.entryId}`)
      }
      this.loaded = true
      this.loadError = null
      this.render()
    } catch (err) {
      this.loadError = String(err)
      this.el.replaceChildren(h('div', 'vs-ext-loading', t('settings.historyView.loadError', { error: this.loadError })))
    }
  }

  private render(): void {
    this.el.replaceChildren()

    if (this.deleted) {
      const empty = h('div', 'by-hist-empty-state is-centered')
      const icWrap = h('div', 'by-hist-empty-ic')
      icWrap.append(svgIcon('trash', 'ic'))
      empty.append(
        icWrap,
        h('div', 'by-hist-empty-title', t('settings.historyView.removedTitle')),
        h('p', 'by-hist-empty-desc', t('settings.historyView.removedDesc'))
      )
      this.el.append(empty)
      return
    }

    const entry = this.entry
    const imported = isImportedEntry(entry)
    const cmd = entry?.command ?? t('settings.historyView.fallbackCmd', { id: this.entryId })
    const shellLabel = formatShellName(entry?.shell)
    const hasOutput = this.outputText.length > 0
    const lineCount = hasOutput ? this.outputText.split(/\r?\n/).length : 0
    const outSizeBytes = entry?.outputBytes || (hasOutput ? new TextEncoder().encode(this.outputText).length : 0)

    // 1. Command Header Block
    const header = h('header', 'by-hist-header')

    const cmdSurface = h('div', 'by-hist-cmd-surface')
    const promptGlyph = h('span', 'by-hist-prompt-glyph', imported ? '↺' : '$')
    promptGlyph.setAttribute('aria-hidden', 'true')
    const cmdPre = h('pre', 'by-hist-cmd-code', cmd)
    cmdSurface.append(promptGlyph, cmdPre)

    const toolbar = h('div', 'by-hist-toolbar')

    if (entry) {
      const runBtn = h('button', 'vs-btn vs-btn-primary')
      runBtn.type = 'button'
      runBtn.title = t('settings.historyView.runTitle')
      runBtn.append(svgIcon('play', 'ic'), h('span', '', t('settings.historyView.runInTerminal')))
      runBtn.addEventListener('click', () => this.runInTerminal(entry.command))

      const pasteBtn = h('button', 'vs-btn')
      pasteBtn.type = 'button'
      pasteBtn.title = t('settings.historyView.pasteTitle')
      pasteBtn.append(svgIcon('terminal', 'ic'), h('span', '', t('common.paste')))
      pasteBtn.addEventListener('click', () => this.pasteInTerminal(entry.command))

      const copyCmdBtn = h('button', 'vs-btn')
      copyCmdBtn.type = 'button'
      copyCmdBtn.title = t('settings.historyView.copyCommandTitle')
      copyCmdBtn.append(svgIcon('copy', 'ic'), h('span', '', t('settings.historyView.copyCommand')))
      copyCmdBtn.addEventListener('click', () => {
        api.clipboard.write(entry.command)
        showToast(t('settings.historyView.copiedCommand'), 'info', { durationMs: 1500 })
      })

      toolbar.append(runBtn, pasteBtn, copyCmdBtn)
    }

    const copyOutBtn = h('button', 'vs-btn')
    copyOutBtn.type = 'button'
    copyOutBtn.disabled = !hasOutput
    copyOutBtn.title = hasOutput
      ? t('settings.historyView.copyOutputTitle')
      : imported
        ? t('settings.historyView.copyOutputImportedHint')
        : t('settings.historyView.copyOutputEmptyHint')
    copyOutBtn.append(svgIcon('clipboard', 'ic'), h('span', '', t('settings.historyView.copyOutput')))
    copyOutBtn.addEventListener('click', () => {
      if (!this.outputText) return
      api.clipboard.write(this.outputText)
      showToast(t('settings.historyView.copiedOutput'), 'success', { durationMs: 1500 })
    })
    toolbar.append(copyOutBtn)

    if (entry) {
      const delBtn = h('button', 'vs-btn vs-btn-danger by-hist-del-btn')
      delBtn.type = 'button'
      delBtn.title = t('settings.historyView.deleteTitle')
      delBtn.setAttribute('aria-label', t('settings.historyView.deleteTitle'))
      delBtn.append(svgIcon('trash', 'ic'), h('span', '', t('common.delete')))
      delBtn.addEventListener('click', async () => {
        const res = await api.confirm(
          t('settings.historyView.deleteConfirmTitle'),
          t('settings.historyView.deleteConfirmDetail'),
          [t('common.delete'), t('common.cancel')]
        )
        if (res !== 0) return
        try {
          await api.history.remove(this.entryId)
          this.deleted = true
          window.dispatchEvent(new CustomEvent('byndery:history-changed'))
          showToast(t('settings.historyView.deletedToast'), 'info', { durationMs: 1600 })
          this.render()
        } catch (err) {
          showToast(t('settings.historyView.deleteError'), 'error', { detail: String(err) })
        }
      })
      toolbar.append(delBtn)
    }

    header.append(cmdSurface, toolbar)
    this.el.append(header)

    // 2. Structured Metadata Strip
    if (entry) {
      const strip = h('div', 'by-hist-meta-strip')

      // Status cell
      const statusCell = h('div', 'by-hist-meta-cell')
      statusCell.append(h('span', 'by-hist-meta-label', t('settings.historyView.metaStatus')))
      if (imported) {
        statusCell.append(h('span', 'by-hist-status-pill is-muted', t('settings.historyView.statusImported')))
      } else if (entry.exit === 0) {
        statusCell.append(h('span', 'by-hist-status-pill is-muted', t('settings.historyView.statusExit', { code: 0 })))
      } else if (entry.exit != null) {
        statusCell.append(h('span', 'by-hist-status-pill is-fail', t('settings.historyView.statusExit', { code: entry.exit })))
      } else {
        statusCell.append(h('span', 'by-hist-status-pill is-muted', t('common.unknown')))
      }
      strip.append(statusCell)

      // Shell cell
      if (shellLabel) {
        const cell = h('div', 'by-hist-meta-cell')
        cell.append(h('span', 'by-hist-meta-label', t('settings.historyView.metaShell')), h('span', 'by-hist-meta-val', shellLabel))
        strip.append(cell)
      }

      // Directory cell (clickable to copy OS path)
      if (entry.cwd) {
        const osCwd = toOsPath(entry.cwd)
        const cell = h('div', 'by-hist-meta-cell is-path')
        cell.append(h('span', 'by-hist-meta-label', t('settings.historyView.metaDirectory')))
        const pathBtn = h('button', 'by-hist-path-btn')
        pathBtn.type = 'button'
        pathBtn.title = t('settings.historyView.copyDirectoryTitle', { path: osCwd })
        pathBtn.append(h('span', 'by-hist-path-text', osCwd), svgIcon('copy', 'ic by-hist-path-copy'))
        pathBtn.addEventListener('click', () => {
          api.clipboard.write(osCwd)
          showToast(t('settings.historyView.copiedDirectory'), 'info', { durationMs: 1500 })
        })
        cell.append(pathBtn)
        strip.append(cell)
      }

      // Duration cell
      const dur = formatDurationMs(entry.durationMs)
      if (dur) {
        const cell = h('div', 'by-hist-meta-cell')
        cell.append(h('span', 'by-hist-meta-label', t('settings.historyView.metaDuration')), h('span', 'by-hist-meta-val is-mono', dur))
        strip.append(cell)
      }

      // Ran timestamp cell (ONLY when timestamp is valid — NEVER 1/1/1970!)
      if (isValidTimestamp(entry.startedAt)) {
        const rel = formatRelativeTime(entry.startedAt)
        const exact = formatDate(entry.startedAt, { dateStyle: 'medium', timeStyle: 'short' })
        const cell = h('div', 'by-hist-meta-cell')
        cell.append(
          h('span', 'by-hist-meta-label', t('settings.historyView.metaRan')),
          h('span', 'by-hist-meta-val', rel ? `${rel} · ${exact}` : exact)
        )
        strip.append(cell)
      }

      // Output cell
      if (hasOutput) {
        const sizeTxt = formatByteSize(outSizeBytes)
        const linesText = t('settings.historyView.lineCount', { count: lineCount })
        const outLabel = sizeTxt ? `${linesText} · ${sizeTxt}` : linesText
        const cell = h('div', 'by-hist-meta-cell')
        cell.append(h('span', 'by-hist-meta-label', t('settings.historyView.metaOutput')), h('span', 'by-hist-meta-val is-mono', outLabel))
        strip.append(cell)
      }

      this.el.append(strip)
    }

    // 3. Output Canvas
    const canvas = h('div', 'by-hist-canvas')

    if (hasOutput) {
      const outBar = h('div', 'by-hist-out-bar')
      const outLeft = h('div', 'by-hist-out-bar-left')
      outLeft.append(
        h('span', 'by-hist-out-title', t('settings.historyView.metaOutput')),
        h('span', 'vs-count-badge', t('settings.historyView.lineCount', { count: lineCount }))
      )

      const wrapBtn = h('button', `by-chip-btn${this.wrapLines ? ' is-active' : ''}`, t('settings.historyView.wrapLines'))
      wrapBtn.type = 'button'
      wrapBtn.setAttribute('aria-pressed', String(this.wrapLines))
      wrapBtn.addEventListener('click', () => {
        this.wrapLines = !this.wrapLines
        wrapBtn.classList.toggle('is-active', this.wrapLines)
        wrapBtn.setAttribute('aria-pressed', String(this.wrapLines))
        pre.classList.toggle('is-nowrap', !this.wrapLines)
      })
      outBar.append(outLeft, wrapBtn)
      canvas.append(outBar)

      if (this.truncated) {
        const banner = h('div', 'by-hist-trunc')
        banner.append(
          svgIcon('warning', 'ic'),
          h('span', '', t('settings.historyView.truncatedNotice'))
        )
        canvas.append(banner)
      }

      const pre = h('pre', `by-hist-pre${this.wrapLines ? '' : ' is-nowrap'}`, this.outputText)
      canvas.append(pre)
    } else {
      const empty = h('div', 'by-hist-empty-state')
      const icWrap = h('div', 'by-hist-empty-ic')

      if (imported) {
        icWrap.append(svgIcon('history', 'ic'))
        empty.append(
          icWrap,
          h(
            'div',
            'by-hist-empty-title',
            t('settings.historyView.importedTitle', {
              shell: shellLabel || t('settings.historyView.importedShellFallback')
            })
          ),
          h('p', 'by-hist-empty-desc', t('settings.historyView.importedDesc'))
        )
        if (entry) {
          const runNowBtn = h('button', 'vs-btn vs-btn-primary')
          runNowBtn.type = 'button'
          runNowBtn.append(svgIcon('play', 'ic'), h('span', '', t('settings.historyView.runInTerminal')))
          runNowBtn.addEventListener('click', () => this.runInTerminal(entry.command))
          empty.append(runNowBtn)
        }
      } else if (this.truncated) {
        icWrap.append(svgIcon('warning', 'ic'))
        empty.append(
          icWrap,
          h('div', 'by-hist-empty-title', t('settings.historyView.prunedTitle')),
          h('p', 'by-hist-empty-desc', t('settings.historyView.prunedDesc'))
        )
      } else {
        icWrap.append(svgIcon('terminal', 'ic'))
        empty.append(
          icWrap,
          h('div', 'by-hist-empty-title', t('settings.historyView.noOutputTitle')),
          h('p', 'by-hist-empty-desc', t('settings.historyView.noOutputDesc'))
        )
      }

      canvas.append(empty)
    }

    this.el.append(canvas)
  }
}

/**
 * Compact live Agent Bridges & Client Configs table embedded
 * inside Settings -> Integrations & Mirrors.
 */
export function buildLiveIntegrationsStatusWidget(
  registerDispose?: (fn: () => void) => void
): { el: HTMLElement; refresh: () => Promise<void>; dispose: () => void } {
  const el = h('div', 'vs-setting-item by-setting-row is-stacked')
  el.dataset.section = 'integrations-mirrors'
  el.dataset.searchHint =
    'mcp server claude bridge cli integrations snippet port token live agent endpoints'

  const infoEl = h('div', 'by-setting-info')
  const titleRow = h('div', 'vs-setting-title-row')
  const title = h('div', 'vs-setting-title')
  title.append(
    h('span', 'vs-setting-cat', `${t('settings.cat.integrations')} › `),
    h('span', 'vs-setting-name', t('settings.integrationsWidget.name'))
  )
  titleRow.append(title)
  const statusLine = h('div', 'vs-setting-desc', t('settings.integrationsWidget.checking'))
  infoEl.append(titleRow, statusLine)

  const body = h('div', 'by-setting-stacked-body')
  const tableContainer = h('div', 'vs-table-list')
  body.append(tableContainer)
  el.append(infoEl, body)

  let disposed = false

  const makeTableRow = (
    key: string,
    val: string,
    copyPayload?: { text: string; label: string; toast: string },
    dotState?: 'live' | 'off'
  ): HTMLElement => {
    const row = h('div', 'vs-table-row')
    const keyWrap = h('span', 'vs-table-key')
    if (dotState) {
      keyWrap.append(h('span', `sb-status-dot${dotState === 'live' ? ' is-live' : ''}`), ' ')
    }
    keyWrap.append(document.createTextNode(key))
    const valEl = h('code', 'vs-table-val', val)
    valEl.title = val
    row.append(keyWrap, valEl)
    if (copyPayload) {
      const copyBtn = h('button', 'vs-btn vs-btn-xs', copyPayload.label)
      copyBtn.type = 'button'
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(copyPayload.text)
        showToast(copyPayload.toast, 'info', { durationMs: 1500 })
      })
      row.append(copyBtn)
    }
    return row
  }

  const renderData = (st: IntegrationStatus | null, snippets: McpSnippet[]) => {
    const claudePort = st?.claudeBridgePort ?? null
    const mcpPort = st?.mcpServerPort ?? null
    const summaryParts: string[] = [
      claudePort
        ? t('settings.integrationsWidget.claudePort', { port: claudePort })
        : t('settings.integrationsWidget.claudeOff'),
      mcpPort
        ? t('settings.integrationsWidget.mcpPort', { port: mcpPort })
        : t('settings.integrationsWidget.mcpOff')
    ]
    statusLine.textContent = summaryParts.join(' · ')

    tableContainer.replaceChildren()

    tableContainer.append(
      makeTableRow(
        t('settings.integrationsWidget.claudeLabel'),
        claudePort
          ? `127.0.0.1:${claudePort}${st?.claudeClients ? ` (${t('settings.integrationsWidget.connectedCount', { count: st.claudeClients })})` : ''}`
          : t('settings.integrationsWidget.off'),
        claudePort
          ? {
              text: `127.0.0.1:${claudePort}`,
              label: t('common.copy'),
              toast: t('settings.integrationsWidget.copiedClaudeEndpoint')
            }
          : undefined,
        claudePort ? 'live' : 'off'
      ),
      makeTableRow(
        t('settings.integrationsWidget.mcpLabel'),
        mcpPort ? `http://127.0.0.1:${mcpPort}/mcp` : t('settings.integrationsWidget.off'),
        mcpPort
          ? {
              text: st?.mcpToken
                ? `http://127.0.0.1:${mcpPort}/mcp\nAuthorization: Bearer ${st.mcpToken}`
                : `http://127.0.0.1:${mcpPort}/mcp`,
              label: st?.mcpToken ? t('settings.integrationsWidget.copyToken') : t('common.copy'),
              toast: st?.mcpToken
                ? t('settings.integrationsWidget.copiedMcpWithToken')
                : t('settings.integrationsWidget.copiedMcp')
            }
          : undefined,
        mcpPort ? 'live' : 'off'
      )
    )

    const valid = snippets.filter((s) => !/127\.0\.0\.1:0\b/.test(s.snippet) && !/<enable-mcp/i.test(s.snippet))
    for (const s of valid) {
      const targetVal = s.configPath || s.command || s.label
      tableContainer.append(
        makeTableRow(s.agent, targetVal, {
          text: s.snippet,
          label: t('common.copy'),
          toast: t('settings.integrationsWidget.copiedAgentConfig', { agent: s.agent })
        })
      )
    }
  }

  const refresh = async (): Promise<void> => {
    try {
      const [st, snips] = await Promise.all([
        api.integrations.status(),
        api.integrations.snippets().catch(() => [] as McpSnippet[])
      ])
      if (disposed) return
      renderData(st, snips)
    } catch {
      if (disposed) return
      statusLine.textContent = t('settings.integrationsWidget.unavailable')
    }
  }

  const unsub = api.integrations.onStatusChange(() => {
    if (!disposed) void refresh()
  })

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    unsub()
  }
  registerDispose?.(dispose)

  void refresh()
  return { el, refresh, dispose }
}
