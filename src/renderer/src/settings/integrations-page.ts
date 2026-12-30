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

  constructor(
    private readonly entryId: number,
    private readonly onTitleResolved?: (shortCmd: string) => void,
    private readonly onPasteToTerminal?: (cmd: string) => void,
    private readonly onRunCommand?: (cmd: string) => void
  ) {
    this.el.append(h('div', 'vs-ext-loading', 'Loading command details…'))
    void this.load()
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
      this.render()
    } catch (err) {
      this.el.replaceChildren(h('div', 'vs-ext-loading', `Could not load command details: ${String(err)}`))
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
        h('div', 'by-hist-empty-title', 'Command removed from history'),
        h('p', 'by-hist-empty-desc', 'This history entry and any captured output have been deleted.')
      )
      this.el.append(empty)
      return
    }

    const entry = this.entry
    const imported = isImportedEntry(entry)
    const cmd = entry?.command ?? `Command #${this.entryId}`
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
      runBtn.title = 'Run command in active terminal'
      runBtn.append(svgIcon('play', 'ic'), h('span', '', 'Run in Terminal'))
      runBtn.addEventListener('click', () => this.runInTerminal(entry.command))

      const pasteBtn = h('button', 'vs-btn')
      pasteBtn.type = 'button'
      pasteBtn.title = 'Paste command into active terminal without running'
      pasteBtn.append(svgIcon('terminal', 'ic'), h('span', '', 'Paste'))
      pasteBtn.addEventListener('click', () => this.pasteInTerminal(entry.command))

      const copyCmdBtn = h('button', 'vs-btn')
      copyCmdBtn.type = 'button'
      copyCmdBtn.title = 'Copy command to clipboard'
      copyCmdBtn.append(svgIcon('copy', 'ic'), h('span', '', 'Copy Command'))
      copyCmdBtn.addEventListener('click', () => {
        api.clipboard.write(entry.command)
        showToast('Copied command', 'info', { durationMs: 1500 })
      })

      toolbar.append(runBtn, pasteBtn, copyCmdBtn)
    }

    const copyOutBtn = h('button', 'vs-btn')
    copyOutBtn.type = 'button'
    copyOutBtn.disabled = !hasOutput
    copyOutBtn.title = hasOutput
      ? 'Copy captured output to clipboard'
      : imported
        ? 'Imported shell history does not include command output'
        : 'No captured output to copy'
    copyOutBtn.append(svgIcon('clipboard', 'ic'), h('span', '', 'Copy Output'))
    copyOutBtn.addEventListener('click', () => {
      if (!this.outputText) return
      api.clipboard.write(this.outputText)
      showToast('Copied output', 'success', { durationMs: 1500 })
    })
    toolbar.append(copyOutBtn)

    if (entry) {
      const delBtn = h('button', 'vs-btn vs-btn-danger by-hist-del-btn')
      delBtn.type = 'button'
      delBtn.title = 'Delete entry from command history'
      delBtn.setAttribute('aria-label', 'Delete entry from command history')
      delBtn.append(svgIcon('trash', 'ic'), h('span', '', 'Delete'))
      delBtn.addEventListener('click', async () => {
        const res = await api.confirm(
          'Delete command from history?',
          'This removes the command and its captured output from local history.',
          ['Delete', 'Cancel']
        )
        if (res !== 0) return
        try {
          await api.history.remove(this.entryId)
          this.deleted = true
          window.dispatchEvent(new CustomEvent('byndery:history-changed'))
          showToast('Deleted command from history', 'info', { durationMs: 1600 })
          this.render()
        } catch (err) {
          showToast('Could not delete command', 'error', { detail: String(err) })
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
      statusCell.append(h('span', 'by-hist-meta-label', 'Status'))
      if (imported) {
        statusCell.append(h('span', 'by-hist-status-pill is-muted', 'Imported'))
      } else if (entry.exit === 0) {
        statusCell.append(h('span', 'by-hist-status-pill is-muted', 'Exit 0'))
      } else if (entry.exit != null) {
        statusCell.append(h('span', 'by-hist-status-pill is-fail', `Exit ${entry.exit}`))
      } else {
        statusCell.append(h('span', 'by-hist-status-pill is-muted', 'Unknown'))
      }
      strip.append(statusCell)

      // Shell cell
      if (shellLabel) {
        const cell = h('div', 'by-hist-meta-cell')
        cell.append(h('span', 'by-hist-meta-label', 'Shell'), h('span', 'by-hist-meta-val', shellLabel))
        strip.append(cell)
      }

      // Directory cell (clickable to copy OS path)
      if (entry.cwd) {
        const osCwd = toOsPath(entry.cwd)
        const cell = h('div', 'by-hist-meta-cell is-path')
        cell.append(h('span', 'by-hist-meta-label', 'Directory'))
        const pathBtn = h('button', 'by-hist-path-btn')
        pathBtn.type = 'button'
        pathBtn.title = `Click to copy directory path: ${osCwd}`
        pathBtn.append(h('span', 'by-hist-path-text', osCwd), svgIcon('copy', 'ic by-hist-path-copy'))
        pathBtn.addEventListener('click', () => {
          api.clipboard.write(osCwd)
          showToast('Copied directory path', 'info', { durationMs: 1500 })
        })
        cell.append(pathBtn)
        strip.append(cell)
      }

      // Duration cell
      const dur = formatDurationMs(entry.durationMs)
      if (dur) {
        const cell = h('div', 'by-hist-meta-cell')
        cell.append(h('span', 'by-hist-meta-label', 'Duration'), h('span', 'by-hist-meta-val is-mono', dur))
        strip.append(cell)
      }

      // Ran timestamp cell (ONLY when timestamp is valid — NEVER 1/1/1970!)
      if (isValidTimestamp(entry.startedAt)) {
        const rel = formatRelativeTime(entry.startedAt)
        const exact = new Date(entry.startedAt).toLocaleString()
        const cell = h('div', 'by-hist-meta-cell')
        cell.append(
          h('span', 'by-hist-meta-label', 'Ran'),
          h('span', 'by-hist-meta-val', rel ? `${rel} · ${exact}` : exact)
        )
        strip.append(cell)
      }

      // Output cell
      if (hasOutput) {
        const sizeTxt = formatByteSize(outSizeBytes)
        const outLabel = sizeTxt
          ? `${lineCount.toLocaleString()} line${lineCount === 1 ? '' : 's'} · ${sizeTxt}`
          : `${lineCount.toLocaleString()} line${lineCount === 1 ? '' : 's'}`
        const cell = h('div', 'by-hist-meta-cell')
        cell.append(h('span', 'by-hist-meta-label', 'Output'), h('span', 'by-hist-meta-val is-mono', outLabel))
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
        h('span', 'by-hist-out-title', 'Output'),
        h('span', 'vs-count-badge', `${lineCount.toLocaleString()} ${lineCount === 1 ? 'line' : 'lines'}`)
      )

      const wrapBtn = h('button', `by-chip-btn${this.wrapLines ? ' is-active' : ''}`, 'Wrap lines')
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
          h('span', '', 'Output was truncated to stay within your configured history storage limit.')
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
          h('div', 'by-hist-empty-title', `Imported from ${shellLabel || 'shell'} history`),
          h(
            'p',
            'by-hist-empty-desc',
            'External history files do not include command output, duration, or working directory.'
          )
        )
        if (entry) {
          const runNowBtn = h('button', 'vs-btn vs-btn-primary')
          runNowBtn.type = 'button'
          runNowBtn.append(svgIcon('play', 'ic'), h('span', '', 'Run in Terminal'))
          runNowBtn.addEventListener('click', () => this.runInTerminal(entry.command))
          empty.append(runNowBtn)
        }
      } else if (this.truncated) {
        icWrap.append(svgIcon('warning', 'ic'))
        empty.append(
          icWrap,
          h('div', 'by-hist-empty-title', 'Output pruned'),
          h('p', 'by-hist-empty-desc', 'Output exceeded the configured history size limit.')
        )
      } else {
        icWrap.append(svgIcon('terminal', 'ic'))
        empty.append(
          icWrap,
          h('div', 'by-hist-empty-title', 'No output captured'),
          h('p', 'by-hist-empty-desc', 'Command completed with no captured stdout or stderr.')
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
    h('span', 'vs-setting-cat', 'Integrations › '),
    h('span', 'vs-setting-name', 'Agent Bridges & Client Configs')
  )
  titleRow.append(title)
  const statusLine = h('div', 'vs-setting-desc', 'Checking loopback endpoints…')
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
      claudePort ? `Claude IDE :${claudePort}` : 'Claude IDE off',
      mcpPort ? `MCP :${mcpPort}` : 'MCP off'
    ]
    statusLine.textContent = summaryParts.join(' · ')

    tableContainer.replaceChildren()

    tableContainer.append(
      makeTableRow(
        'Claude Code IDE',
        claudePort
          ? `127.0.0.1:${claudePort}${st?.claudeClients ? ` (${st.claudeClients} connected)` : ''}`
          : 'Off',
        claudePort
          ? { text: `127.0.0.1:${claudePort}`, label: 'Copy', toast: 'Copied Claude bridge endpoint' }
          : undefined,
        claudePort ? 'live' : 'off'
      ),
      makeTableRow(
        'MCP Server',
        mcpPort ? `http://127.0.0.1:${mcpPort}/mcp` : 'Off',
        mcpPort
          ? {
              text: st?.mcpToken
                ? `http://127.0.0.1:${mcpPort}/mcp\nAuthorization: Bearer ${st.mcpToken}`
                : `http://127.0.0.1:${mcpPort}/mcp`,
              label: st?.mcpToken ? 'Copy Token' : 'Copy',
              toast: st?.mcpToken ? 'Copied MCP endpoint and token' : 'Copied MCP endpoint'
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
          label: 'Copy',
          toast: `Copied ${s.agent} config`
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
      statusLine.textContent = 'Bridge status unavailable.'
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
