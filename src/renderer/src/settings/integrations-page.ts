import type { DetectedIde, IntegrationStatus, McpSnippet } from '../../../shared/api'
import type { SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon } from '../icons'
import { showToast } from '../toast'

export interface IntegrationsPageCallbacks {
  getState: () => SettingsState
  setSetting: (path: string[], value: unknown, debounceMs?: number) => void
  resetSetting: (path: string[]) => void
}

/**
 * IDE & Agent Integrations Hub: auto-detected external IDEs, Claude Code Native
 * IDE Bridge status, Universal Local MCP Server + one-click copyable setup
 * snippets, agent notifications, and OS shell/PATH integrations.
 */
export class IntegrationsPage {
  readonly el = h('div', 'st-integrations-page')
  private status: IntegrationStatus | null = null
  private ides: DetectedIde[] = []
  private snippets: McpSnippet[] = []
  private loaded = false
  private activeSnippetIdx = 0

  // Incremental UI handles
  private ideListEl = h('div', 'st-ide-grid')
  private customCmdWrap!: HTMLElement
  private customCmdInput!: HTMLInputElement
  private claudeBadge = h('span', 'st-status-pill')
  private claudeToggle!: HTMLInputElement
  private claudeFocusToggle!: HTMLInputElement
  private mcpBadge = h('span', 'st-status-pill')
  private mcpToggle!: HTMLInputElement
  private snippetTabsEl = h('div', 'st-snippet-tabs')
  private snippetBodyEl = h('div', 'st-snippet-body')
  private notifyToggle!: HTMLInputElement
  private longCmdSlider!: HTMLInputElement
  private longCmdValue = h('span', 'st-slider-val')
  private explorerToggle: HTMLInputElement | null = null
  private gitBashToggle: HTMLInputElement | null = null
  private gitBashHint: HTMLElement | null = null
  private toolsPathToggle: HTMLInputElement | null = null

  private ideButtons = new Map<string, HTMLButtonElement>()
  private lastIdeSig = ''
  private lastSnippetStatusSig = ''

  constructor(private cb: IntegrationsPageCallbacks) {
    this.build()
    api.integrations.onStatusChange((st) => {
      this.status = st
      if (st.detectedIdes?.length) this.ides = st.detectedIdes
      this.syncLiveStatus()
      this.renderIdeCards()
      const snipSig = `${st.mcpServerPort ?? ''}:${st.mcpToken ?? ''}`
      if (snipSig !== this.lastSnippetStatusSig) {
        this.lastSnippetStatusSig = snipSig
        this.renderSnippets()
      }
    })
  }

  private build(): void {
    const head = h('div', 'st-page-head')
    const headLeft = h('div', 'st-page-head-text')
    headLeft.append(
      h('h2', 'st-page-title', 'Integrations & Agents'),
      h('p', 'st-page-sub', 'Connect byndery to your IDE, Claude Code, Codex CLI, Gemini, and Cursor.')
    )

    const refreshBtn = h('button', 'st-btn')
    refreshBtn.type = 'button'
    refreshBtn.append(svgIcon('refresh', 'st-ic-sm'), h('span', '', 'Refresh Status'))
    refreshBtn.addEventListener('click', () => void this.load(true))
    head.append(headLeft, refreshBtn)

    // 1. External IDE Handoff
    const ideCard = h('section', 'st-card')
    const ideHead = h('div', 'st-card-head')
    ideHead.append(
      h('div', 'st-card-title', 'External IDE Handoff'),
      h('div', 'st-card-desc', 'Used for "Open in IDE" actions and Alt+click on terminal file links.')
    )

    this.customCmdWrap = h('div', 'st-sub-field')
    const cmdLabel = h('label', 'st-field-mini-label', 'Custom IDE command template')
    cmdLabel.htmlFor = 'st-custom-ide-cmd'
    this.customCmdInput = h('input', 'st-input')
    this.customCmdInput.id = 'st-custom-ide-cmd'
    this.customCmdInput.type = 'text'
    this.customCmdInput.placeholder = 'code -g "{file}:{line}:{col}" "{workspace}"'
    this.customCmdInput.spellcheck = false
    this.customCmdInput.addEventListener('change', () => {
      this.cb.setSetting(['integrations', 'customIdeCommand'], this.customCmdInput.value.trim(), 0)
    })
    this.customCmdWrap.append(
      cmdLabel,
      this.customCmdInput,
      h('div', 'st-row-hint', 'Placeholders: {file}, {line}, {col}, {workspace}.')
    )
    ideCard.append(ideHead, this.ideListEl, this.customCmdWrap)

    // 2. Claude Code Native IDE Bridge
    const claudeCard = h('section', 'st-card')
    const claudeHead = h('div', 'st-card-head st-card-head-row')
    const claudeTitleWrap = h('div')
    claudeTitleWrap.append(
      h('div', 'st-card-title', 'Claude Code Native IDE Bridge'),
      h('div', 'st-card-desc', 'Automatic WebSocket bridge for native diffs, selection context, and Ctrl+L mentions.')
    )
    claudeHead.append(claudeTitleWrap, this.claudeBadge)

    this.claudeToggle = this.makeToggleRow(
      claudeCard,
      'st-int-claude',
      'Enable Claude Code IDE Bridge',
      'Advertises this workspace automatically to Claude Code sessions launched in byndery.',
      (v) => this.cb.setSetting(['integrations', 'claudeIdeBridge'], v, 0),
      claudeHead
    )
    this.claudeFocusToggle = this.makeToggleRow(
      claudeCard,
      'st-int-claude-focus',
      'Bring byndery to front on incoming files and diffs',
      'Focuses byndery when Claude Code opens a file or diff. Turn off to open them quietly without stealing focus.',
      (v) => this.cb.setSetting(['integrations', 'claudeRespectFocus'], v, 0)
    )

    // 3. Universal Local MCP Server & Snippets
    const mcpCard = h('section', 'st-card')
    const mcpHead = h('div', 'st-card-head st-card-head-row')
    const mcpTitleWrap = h('div')
    mcpTitleWrap.append(
      h('div', 'st-card-title', 'Universal Local MCP Server'),
      h('div', 'st-card-desc', 'Loopback MCP endpoint letting any coding agent open files, stage diffs, and switch layouts.')
    )
    mcpHead.append(mcpTitleWrap, this.mcpBadge)

    this.mcpToggle = this.makeToggleRow(
      mcpCard,
      'st-int-mcp',
      'Enable local MCP server',
      'Binds strictly to 127.0.0.1 with a per-session bearer token.',
      (v) => this.cb.setSetting(['integrations', 'mcpServer'], v, 0),
      mcpHead
    )

    const snipBox = h('div', 'st-snippet-box')
    const snipHeader = h('div', 'st-snippet-head')
    snipHeader.append(h('span', 'st-field-mini-label', 'One-click setup snippets'), this.snippetTabsEl)
    snipBox.append(snipHeader, this.snippetBodyEl)
    mcpCard.append(snipBox)

    // 4. Agent Notifications & Long Commands
    const alertCard = h('section', 'st-card')
    const alertHead = h('div', 'st-card-head')
    alertHead.append(
      h('div', 'st-card-title', 'Agent Alerts & Long Commands'),
      h('div', 'st-card-desc', 'Stay informed when background builds or coding agents finish or need input.')
    )
    this.notifyToggle = this.makeToggleRow(
      alertCard,
      'st-int-notify',
      'Show agent and terminal notifications',
      'Handles OSC 9, OSC 777, OSC 99 (OpenCode/Kitty), and agent attention events.',
      (v) => this.cb.setSetting(['integrations', 'agentNotifications'], v, 0),
      alertHead
    )

    const longRow = h('div', 'st-row')
    const longText = h('div', 'st-row-text')
    const longLbl = h('label', 'st-row-title', 'Long-running command alert')
    longLbl.htmlFor = 'st-int-longcmd'
    longText.append(longLbl, h('div', 'st-row-hint', 'Notify when an unfocused command completes after this threshold.'))

    const longCtrl = h('div', 'st-slider-wrap')
    this.longCmdSlider = h('input', 'st-slider')
    this.longCmdSlider.type = 'range'
    this.longCmdSlider.id = 'st-int-longcmd'
    this.longCmdSlider.min = '0'
    this.longCmdSlider.max = '120'
    this.longCmdSlider.step = '5'
    this.longCmdSlider.addEventListener('input', () => {
      const val = Number(this.longCmdSlider.value)
      this.updateLongCmdReadout(val)
      this.cb.setSetting(['integrations', 'longCommandNotifySeconds'], val, 120)
    })
    longCtrl.append(this.longCmdSlider, this.longCmdValue)
    longRow.append(longText, longCtrl)
    alertCard.append(longRow)

    // 5. OS & Shell Integration (only show what works on the current OS)
    const osCard = h('section', 'st-card')
    const osHead = h('div', 'st-card-head')
    osHead.append(
      h('div', 'st-card-title', api.platform === 'win32' ? 'Windows Integration' : 'Shell & PATH Integration'),
      h('div', 'st-card-desc', api.platform === 'win32'
        ? 'Connect byndery with File Explorer, external tools, and your user PATH.'
        : 'Expose optional pack tools and CLI integration to your environment.')
    )
    osCard.append(osHead)

    if (api.platform === 'win32') {
      this.explorerToggle = this.makeToggleRow(
        osCard,
        'st-int-explorer',
        'Open in byndery in File Explorer',
        'Adds a folder context-menu entry (under "Show more options" on Windows 11).',
        (v) => this.cb.setSetting(['integrations', 'explorerMenu'], v, 0)
      )
      this.gitBashToggle = this.makeToggleRow(
        osCard,
        'st-int-gitbash',
        'Provide Git Bash path for Claude Code',
        'Sets CLAUDE_CODE_GIT_BASH_PATH using your installed MSYS2 pack or Git for Windows.',
        (v) => this.cb.setSetting(['integrations', 'gitBashForApps'], v, 0)
      )
      this.gitBashHint = this.gitBashToggle.closest('.st-row')?.querySelector('.st-row-hint') as HTMLElement | null
    }

    this.toolsPathToggle = this.makeToggleRow(
      osCard,
      'st-int-path',
      'Add pack tools to user PATH',
      'Appends installed pack binaries after existing system paths so system commands still win.',
      (v) => this.cb.setSetting(['integrations', 'toolsOnPath'], v, 0)
    )

    this.el.append(head, ideCard, claudeCard, mcpCard, alertCard, osCard)
    this.sync(this.cb.getState())
  }

  private makeToggleRow(
    card: HTMLElement,
    id: string,
    title: string,
    hint: string,
    onChange: (v: boolean) => void,
    prependHeader?: HTMLElement
  ): HTMLInputElement {
    if (prependHeader) card.append(prependHeader)
    const row = h('div', 'st-row')
    const text = h('div', 'st-row-text')
    const lbl = h('label', 'st-row-title', title)
    lbl.htmlFor = id
    text.append(lbl, h('div', 'st-row-hint', hint))
    const input = h('input', 'st-switch')
    input.type = 'checkbox'
    input.id = id
    input.addEventListener('change', () => onChange(input.checked))
    row.append(text, input)
    card.append(row)
    return input
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load(false)
  }

  async load(force: boolean): Promise<void> {
    if (this.loaded && !force) return
    try {
      const [status, detected, snippets] = await Promise.all([
        api.integrations.status(),
        api.editors.detect(),
        api.integrations.snippets()
      ])
      this.status = status
      this.ides = detected.length ? detected : status.detectedIdes
      this.snippets = snippets
      this.loaded = true
      this.syncLiveStatus()
      this.renderIdeCards()
      this.renderSnippets()
    } catch (err) {
      showToast('Could not read integration status.', 'error', { detail: String(err) })
    }
  }

  sync(state: SettingsState): void {
    const it = state.effective.integrations
    if (document.activeElement !== this.claudeToggle) this.claudeToggle.checked = !!it.claudeIdeBridge
    if (document.activeElement !== this.claudeFocusToggle) this.claudeFocusToggle.checked = !!it.claudeRespectFocus
    if (document.activeElement !== this.mcpToggle) this.mcpToggle.checked = !!it.mcpServer
    if (document.activeElement !== this.notifyToggle) this.notifyToggle.checked = !!it.agentNotifications
    if (document.activeElement !== this.longCmdSlider) {
      this.longCmdSlider.value = String(it.longCommandNotifySeconds)
      this.updateLongCmdReadout(it.longCommandNotifySeconds)
    }
    if (document.activeElement !== this.customCmdInput) {
      this.customCmdInput.value = it.customIdeCommand ?? ''
    }
    if (this.explorerToggle && document.activeElement !== this.explorerToggle) {
      this.explorerToggle.checked = !!it.explorerMenu
    }
    if (this.gitBashToggle && document.activeElement !== this.gitBashToggle) {
      this.gitBashToggle.checked = !!it.gitBashForApps
    }
    if (this.toolsPathToggle && document.activeElement !== this.toolsPathToggle) {
      this.toolsPathToggle.checked = !!it.toolsOnPath
    }
    this.customCmdWrap.classList.toggle('highlight', it.defaultIde === 'custom')
    this.renderIdeCards()
    this.syncLiveStatus()
  }

  private updateLongCmdReadout(sec: number): void {
    this.longCmdValue.textContent = sec <= 0 ? 'Off' : `${sec} s`
    const pct = Math.max(0, Math.min(100, (sec / 120) * 100))
    this.longCmdSlider.style.setProperty('--pct', `${pct}%`)
  }

  private syncLiveStatus(): void {
    const st = this.status
    const it = this.cb.getState().effective.integrations

    // Claude Bridge live badge
    if (!it.claudeIdeBridge) {
      this.claudeBadge.className = 'st-status-pill off'
      this.claudeBadge.textContent = 'Disabled'
    } else if (st?.claudeBridgePort) {
      const n = st.claudeClients
      this.claudeBadge.className = `st-status-pill ${n > 0 ? 'live' : 'ready'}`
      this.claudeBadge.textContent = n > 0
        ? `Port ${st.claudeBridgePort} · ${n} connected`
        : `Listening on :${st.claudeBridgePort}`
    } else {
      this.claudeBadge.className = 'st-status-pill off'
      this.claudeBadge.textContent = this.loaded ? 'Not listening' : 'Checking…'
    }

    // MCP Server live badge
    if (!it.mcpServer) {
      this.mcpBadge.className = 'st-status-pill off'
      this.mcpBadge.textContent = 'Disabled'
    } else if (st?.mcpServerPort) {
      this.mcpBadge.className = 'st-status-pill live'
      this.mcpBadge.textContent = `127.0.0.1:${st.mcpServerPort}`
    } else {
      this.mcpBadge.className = 'st-status-pill off'
      this.mcpBadge.textContent = this.loaded ? 'Not listening' : 'Checking…'
    }

    if (this.gitBashHint && st?.gitBashPath) {
      this.gitBashHint.textContent = it.gitBashForApps
        ? `Using ${st.gitBashPath}`
        : `Detected existing bash at ${st.gitBashPath}.`
    }
  }

  private renderIdeCards(): void {
    const selected = this.cb.getState().effective.integrations.defaultIde || 'auto'
    const sig = this.ides.map((i) => `${i.id}:${i.name}:${i.command}:${i.available ? 1 : 0}`).join('|')
    if (sig !== this.lastIdeSig || !this.ideButtons.size) {
      this.lastIdeSig = sig
      this.ideListEl.replaceChildren()
      this.ideButtons.clear()

      const makeOption = (id: string, name: string, subtitle: string, available: boolean) => {
        const btn = h('button', `st-ide-card${!available ? ' unavailable' : ''}`)
        btn.type = 'button'
        const top = h('div', 'st-ide-top')
        const dot = h('span', `st-dot ${available ? 'ok' : 'muted'}`)
        top.append(dot, h('span', 'st-ide-name', name))
        btn.append(top, h('div', 'st-ide-sub', subtitle))
        btn.addEventListener('click', () => {
          this.cb.setSetting(['integrations', 'defaultIde'], id, 0)
        })
        this.ideButtons.set(id, btn)
        return btn
      }

      const firstAvail = this.ides.find((i) => i.available)
      this.ideListEl.append(
        makeOption('auto', 'Auto-detect', firstAvail ? `Prefers ${firstAvail.name}` : 'Uses first installed IDE', true)
      )

      for (const ide of this.ides) {
        this.ideListEl.append(
          makeOption(ide.id, ide.name, ide.available ? ide.command : 'Not found on PATH', ide.available)
        )
      }

      this.ideListEl.append(
        makeOption('custom', 'Custom Command', 'Use template below', true)
      )
    }

    for (const [id, btn] of this.ideButtons) {
      btn.classList.toggle('active', id === selected)
    }
  }

  private buildFullSnippets(): McpSnippet[] {
    const port = this.status?.mcpServerPort ?? 54322
    const token = this.status?.mcpToken ?? '<session-token>'
    const mcpUrl = `http://127.0.0.1:${port}/mcp`

    const fromBackend = [...this.snippets]
    const hasAgent = (needle: string) =>
      fromBackend.some((s) => s.agent.toLowerCase().includes(needle))

    if (!hasAgent('claude')) {
      fromBackend.unshift({
        agent: 'Claude Code',
        label: 'Native IDE Bridge (Automatic)',
        snippet:
          '# Connected automatically inside byndery terminals via CLAUDE_CODE_SSE_PORT.\n' +
          '# Optional MCP registration:\n' +
          `claude mcp add --transport http byndery ${mcpUrl} --header "Authorization: Bearer ${token}"`
      })
    }
    if (!hasAgent('codex')) {
      fromBackend.push({
        agent: 'Codex CLI',
        label: 'MCP Server Registration',
        command: 'codex mcp add byndery -- byndery-cli mcp',
        snippet: 'codex mcp add byndery -- byndery-cli mcp'
      })
    }
    if (!hasAgent('gemini') && !hasAgent('antigravity')) {
      fromBackend.push({
        agent: 'Gemini / Antigravity',
        label: 'MCP JSON Config',
        configPath: '~/.gemini/settings.json',
        snippet: JSON.stringify(
          {
            mcpServers: {
              byndery: {
                httpUrl: mcpUrl,
                headers: { Authorization: `Bearer ${token}` }
              }
            }
          },
          null,
          2
        )
      })
    }
    if (!hasAgent('cursor')) {
      fromBackend.push({
        agent: 'Cursor',
        label: 'MCP Config',
        configPath: '.cursor/mcp.json',
        snippet: JSON.stringify(
          {
            mcpServers: {
              byndery: {
                url: mcpUrl,
                headers: { Authorization: `Bearer ${token}` }
              }
            }
          },
          null,
          2
        )
      })
    }
    if (!hasAgent('editor')) {
      fromBackend.push({
        agent: '$EDITOR --wait',
        label: 'Git & Shell Blocking Editor',
        snippet:
          'export EDITOR="byndery-cli --wait"\n' +
          'export VISUAL="byndery-cli --wait"\n' +
          '# Use in git commits, rebase, and CLI prompts'
      })
    }
    return fromBackend
  }

  private renderSnippets(): void {
    const list = this.buildFullSnippets()
    if (this.activeSnippetIdx >= list.length) this.activeSnippetIdx = 0

    this.snippetTabsEl.replaceChildren()
    list.forEach((s, i) => {
      const tab = h('button', `st-pill${i === this.activeSnippetIdx ? ' active' : ''}`, s.agent)
      tab.type = 'button'
      tab.addEventListener('click', () => {
        this.activeSnippetIdx = i
        this.renderSnippets()
      })
      this.snippetTabsEl.append(tab)
    })

    const cur = list[this.activeSnippetIdx]
    this.snippetBodyEl.replaceChildren()
    if (!cur) return

    const metaRow = h('div', 'st-snippet-meta')
    const left = h('div', 'st-snippet-meta-left')
    left.append(h('span', 'st-snippet-label', cur.label))
    if (cur.configPath) left.append(h('code', 'st-code-inline', cur.configPath))

    const copyBtn = h('button', 'st-btn st-btn-xs')
    copyBtn.type = 'button'
    copyBtn.append(svgIcon('copy', 'st-ic-xs'), h('span', '', 'Copy'))
    copyBtn.addEventListener('click', () => {
      api.clipboard.write(cur.snippet)
      const label = copyBtn.querySelector('span')
      if (label) {
        label.textContent = 'Copied'
        window.setTimeout(() => {
          label.textContent = 'Copy'
        }, 1600)
      }
      showToast(`Copied ${cur.agent} setup snippet.`, 'success')
    })

    metaRow.append(left, copyBtn)
    const pre = h('pre', 'st-snippet-pre')
    pre.textContent = cur.snippet
    this.snippetBodyEl.append(metaRow, pre)
  }
}
