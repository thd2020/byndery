import type { IntegrationStatus, McpSnippet } from '../../../shared/api'
import type { HistoryEntry } from '../../../shared/history'
import { api, h } from '../bridge'
import { svgIcon } from '../icons'
import { showToast } from '../toast'

/**
 * Virtual Workbench Tab View for `byndery://history/<entryId>`.
 * Displays captured command metadata + full selectable monospace output.
 */
export class HistoryOutputView {
  readonly el = h('div', 'vs-history-tab')
  private entry: HistoryEntry | null = null
  private outputText = ''

  constructor(
    private readonly entryId: number,
    private readonly onTitleResolved?: (shortCmd: string) => void,
    private readonly onPasteToTerminal?: (cmd: string) => void
  ) {
    this.el.append(h('div', 'vs-ext-loading', 'Loading command output…'))
    void this.load()
  }

  private async load(): Promise<void> {
    try {
      const [recent, out] = await Promise.all([
        api.history.search({ text: '', scope: 'all', limit: 300 }).catch(() => [] as HistoryEntry[]),
        api.history.output(this.entryId).catch(() => null)
      ])
      this.entry = recent.find((r) => r.id === this.entryId) ?? null
      this.outputText = out?.text ?? ''
      if (this.entry) {
        const firstLine = this.entry.command.split('\n')[0].trim()
        const short = firstLine.length > 28 ? `${firstLine.slice(0, 27)}…` : firstLine
        this.onTitleResolved?.(short || `#${this.entryId}`)
      }
      this.render(Boolean(out?.truncated))
    } catch (err) {
      this.el.replaceChildren(h('div', 'vs-ext-loading', `Could not read command output: ${String(err)}`))
    }
  }

  private render(truncated: boolean): void {
    this.el.replaceChildren()
    const head = h('div', 'vs-history-head')

    const info = h('div', 'vs-history-info')
    const cmdLine = h('code', 'vs-history-cmd', this.entry?.command ?? `Command #${this.entryId}`)
    const metaRow = h('div', 'vs-history-meta')

    if (this.entry) {
      if (this.entry.exit != null) {
        metaRow.append(
          h(
            'span',
            `vs-meta-tag ${this.entry.exit === 0 ? 'ok' : 'warn'}`,
            `Exit ${this.entry.exit}`
          )
        )
      }
      if (this.entry.cwd) metaRow.append(h('span', '', this.entry.cwd))
      if (this.entry.durationMs >= 10) metaRow.append(h('span', '', `${(this.entry.durationMs / 1000).toFixed(2)}s`))
      if (this.entry.startedAt) metaRow.append(h('span', '', new Date(this.entry.startedAt).toLocaleString()))
    }
    info.append(cmdLine, metaRow)

    const actions = h('div', 'vs-history-actions')
    if (this.entry) {
      const cmd = this.entry.command
      const copyCmdBtn = h('button', 'vs-btn')
      copyCmdBtn.type = 'button'
      copyCmdBtn.append(svgIcon('copy', 'ic'), h('span', '', 'Copy Command'))
      copyCmdBtn.addEventListener('click', () => {
        api.clipboard.write(cmd)
        showToast('Copied command', 'info', { durationMs: 1500 })
      })
      actions.append(copyCmdBtn)

      if (this.onPasteToTerminal) {
        const pasteBtn = h('button', 'vs-btn')
        pasteBtn.type = 'button'
        pasteBtn.append(svgIcon('terminal', 'ic'), h('span', '', 'Paste in Terminal'))
        pasteBtn.addEventListener('click', () => this.onPasteToTerminal?.(cmd))
        actions.append(pasteBtn)
      }
    }

    const copyOutBtn = h('button', 'vs-btn vs-btn-primary')
    copyOutBtn.type = 'button'
    copyOutBtn.disabled = !this.outputText
    copyOutBtn.append(svgIcon('copy', 'ic'), h('span', '', 'Copy Output'))
    copyOutBtn.addEventListener('click', () => {
      if (!this.outputText) return
      api.clipboard.write(this.outputText)
      showToast('Copied output', 'success', { durationMs: 1500 })
    })
    actions.append(copyOutBtn)

    head.append(info, actions)
    this.el.append(head)

    if (truncated) {
      this.el.append(
        h('div', 'vs-history-trunc', 'Output was truncated to stay within the configured history storage limit.')
      )
    }

    const pre = h(
      'pre',
      `vs-history-pre${this.outputText ? '' : ' is-empty'}`,
      this.outputText || 'No output was captured for this command.'
    )
    this.el.append(pre)
  }
}

/**
 * Compact flat live Agent Bridges & MCP Snippets status block embedded
 * inside Settings -> Integrations & Mirrors.
 */
export function buildLiveIntegrationsStatusWidget(): { el: HTMLElement; refresh: () => Promise<void> } {
  const el = h('div', 'vs-setting-item')
  el.dataset.section = 'integrations-mirrors'

  const titleRow = h('div', 'vs-setting-title-row')
  const title = h('div', 'vs-setting-title')
  title.append(
    h('span', 'vs-setting-cat', 'Integrations: '),
    h('span', 'vs-setting-name', 'Live Agent Endpoints & MCP Setup Snippets')
  )
  titleRow.append(title)

  const body = h('div', 'vs-setting-body')
  const statusLine = h('div', 'vs-setting-desc', 'Checking active loopback endpoints…')
  const snipContainer = h('div', 'vs-table-list')
  body.append(statusLine, snipContainer)
  el.append(titleRow, body)

  const renderData = (st: IntegrationStatus | null, snippets: McpSnippet[]) => {
    const parts: string[] = []
    if (st?.claudeBridgePort) {
      parts.push(
        `Claude IDE Bridge: 127.0.0.1:${st.claudeBridgePort} (${st.claudeClients} client${st.claudeClients === 1 ? '' : 's'})`
      )
    } else {
      parts.push('Claude IDE Bridge: Off')
    }
    if (st?.mcpServerPort) {
      parts.push(`MCP HTTP Server: 127.0.0.1:${st.mcpServerPort}`)
    } else {
      parts.push('MCP HTTP Server: Off')
    }
    statusLine.textContent = parts.join('   ·   ')

    snipContainer.replaceChildren()
    const valid = snippets.filter((s) => !/127\.0\.0\.1:0\b/.test(s.snippet) && !/<enable-mcp/i.test(s.snippet))
    for (const s of valid) {
      const row = h('div', 'vs-table-row')
      row.append(
        h('strong', 'vs-table-key', s.agent),
        h('code', 'vs-table-val', s.snippet.split('\n')[0])
      )
      const copyBtn = h('button', 'vs-btn vs-btn-xs', 'Copy')
      copyBtn.type = 'button'
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(s.snippet)
        showToast(`Copied ${s.agent} snippet.`, 'success')
      })
      row.append(copyBtn)
      snipContainer.append(row)
    }
  }

  const refresh = async (): Promise<void> => {
    try {
      const [st, snips] = await Promise.all([
        api.integrations.status(),
        api.integrations.snippets().catch(() => [] as McpSnippet[])
      ])
      renderData(st, snips)
    } catch {
      statusLine.textContent = 'Bridge status unavailable.'
    }
  }

  api.integrations.onStatusChange(() => {
    void refresh()
  })

  void refresh()
  return { el, refresh }
}
