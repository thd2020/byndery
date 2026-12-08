import type { DetectedIde, IntegrationStatus, McpSnippet } from '../../../shared/api'
import type { SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon } from '../icons'
import { showToast } from '../toast'

type ExtendedIntegrationStatus = IntegrationStatus & {
  explorerFileMenu?: boolean
  explorerScope?: 'machine' | 'user' | 'none'
  appPaths?: boolean
  cliOnPath?: boolean
  toolsOnPath?: boolean
  bash?: string | null
}

type ExtendedIntegrationsSettings = SettingsState['effective']['integrations'] & {
  explorerFileMenu?: boolean
}

export interface IntegrationsPageCallbacks {
  getState: () => SettingsState
  setSetting: (path: string[], value: unknown, debounceMs?: number) => void
  resetSetting: (path: string[]) => void
  onNavigate?: (pageId: string, settingPath?: string) => void
}

/**
 * IDE & Agent Integrations Hub: auto-detected external IDEs, Claude Code Native
 * IDE Bridge status, Universal Local MCP Server + live copyable setup snippets,
 * agent notifications, and OS shell/Explorer/PATH integrations.
 */
export class IntegrationsPage {
  readonly el = h('div', 'st-integrations-page')
  private status: ExtendedIntegrationStatus | null = null
  private ides: DetectedIde[] = []
  private snippets: McpSnippet[] = []
  private loaded = false
  private loading = false
  private snippetFetchSeq = 0
  private activeSnippetIdx = 0

  // Incremental UI handles
  private refreshBtn!: HTMLButtonElement
  private ideListEl = h('div', 'st-ide-grid')
  private customCmdWrap!: HTMLElement
  private customCmdInput!: HTMLInputElement
  private claudeBadge = h('span', 'st-status-pill')
  private claudeToggle!: HTMLInputElement
  private claudeFocusToggle!: HTMLInputElement
  private mcpBadge = h('span', 'st-status-pill')
  private mcpToggle!: HTMLInputElement
  private mcpDisabledNotice = h('div', 'st-int-notice')
  private snippetTabsEl = h('div', 'st-snippet-tabs')
  private snippetBodyEl = h('div', 'st-snippet-body')
  private notifyToggle!: HTMLInputElement
  private longRow!: HTMLElement
  private longHint!: HTMLElement
  private longCmdSlider!: HTMLInputElement
  private longCmdValue = h('span', 'st-slider-val')

  // Windows-only integration controls
  private osStatusStrip: HTMLElement | null = null
  private explorerToggle: HTMLInputElement | null = null
  private explorerHint: HTMLElement | null = null
  private explorerFileToggle: HTMLInputElement | null = null
  private explorerFileHint: HTMLElement | null = null
  private gitBashToggle: HTMLInputElement | null = null
  private gitBashHint: HTMLElement | null = null
  private toolsPathToggle: HTMLInputElement | null = null
  private toolsPathHint: HTMLElement | null = null

  private ideButtons = new Map<string, HTMLButtonElement>()
  private lastIdeSig = ''
  private lastSnippetStatusSig = ''

  constructor(private cb: IntegrationsPageCallbacks) {
    this.build()
    api.integrations.onStatusChange((st) => {
      this.status = st as ExtendedIntegrationStatus
      if (st.detectedIdes?.length) this.ides = st.detectedIdes
      this.syncLiveStatus()
      this.renderIdeCards()
      const snipSig = `${st.mcpServerPort ?? ''}:${st.mcpToken ?? ''}`
      if (snipSig !== this.lastSnippetStatusSig) {
        this.lastSnippetStatusSig = snipSig
        void this.refreshSnippets()
      }
    })
  }

  private build(): void {
    const head = h('div', 'st-page-head')
    const headLeft = h('div', 'st-page-head-text')
    headLeft.append(
      h('h2', 'st-page-title', 'Integrations & Agents'),
      h('p', 'st-page-sub', 'Connect byndery to your IDE, Claude Code, Codex CLI, Gemini, Cursor, and OS shortcuts.')
    )

    this.refreshBtn = h('button', 'st-btn')
    this.refreshBtn.type = 'button'
    this.refreshBtn.append(svgIcon('refresh', 'st-ic-sm'), h('span', '', 'Refresh Status'))
    this.refreshBtn.addEventListener('click', () => void this.load(true, true))
    head.append(headLeft, this.refreshBtn)

    // 1. External IDE Handoff
    const ideCard = h('section', 'st-card')
    ideCard.dataset.settingPath = 'integrations.defaultIde'
    const ideHead = h('div', 'st-card-head')
    ideHead.append(
      h('div', 'st-card-title', 'External IDE Handoff'),
      h('div', 'st-card-desc', 'Used for "Open in IDE" actions and Alt+click on terminal file links.')
    )

    this.customCmdWrap = h('div', 'st-sub-field')
    this.customCmdWrap.dataset.settingPath = 'integrations.customIdeCommand'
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
      'integrations.claudeIdeBridge',
      claudeHead
    ).input
    this.claudeFocusToggle = this.makeToggleRow(
      claudeCard,
      'st-int-claude-focus',
      'Bring byndery to front on incoming files and diffs',
      'Focuses byndery when Claude Code opens a file or diff. Turn off to open them quietly without stealing focus.',
      (v) => this.cb.setSetting(['integrations', 'claudeRespectFocus'], v, 0),
      'integrations.claudeRespectFocus'
    ).input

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
      'integrations.mcpServer',
      mcpHead
    ).input

    const snipBox = h('div', 'st-snippet-box')
    const snipHeader = h('div', 'st-snippet-head')
    snipHeader.append(h('span', 'st-field-mini-label', 'One-click setup snippets'), this.snippetTabsEl)
    this.mcpDisabledNotice.hidden = true
    this.mcpDisabledNotice.append(
      svgIcon('warning', 'st-ic-xs'),
      h(
        'span',
        '',
        'Local MCP server is off. Enable it above to start listening on 127.0.0.1 and populate a live session port & token.'
      )
    )
    snipBox.append(snipHeader, this.mcpDisabledNotice, this.snippetBodyEl)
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
      'integrations.agentNotifications',
      alertHead
    ).input

    this.longRow = h('div', 'st-row')
    this.longRow.dataset.settingPath = 'integrations.longCommandNotifySeconds'
    const longText = h('div', 'st-row-text')
    const longLbl = h('label', 'st-row-title', 'Long-running command alert')
    longLbl.htmlFor = 'st-int-longcmd'
    this.longHint = h('div', 'st-row-hint', 'Notify when an unfocused command completes after this threshold.')
    longText.append(longLbl, this.longHint)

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
    this.longRow.append(longText, longCtrl)
    alertCard.append(this.longRow)

    // 5. OS & Shell Integration (strictly platform-appropriate — no dead toggles!)
    const osCard = this.buildOsIntegrationCard()

    this.el.append(head, ideCard, claudeCard, mcpCard, alertCard, osCard)
    this.sync(this.cb.getState())
  }

  private buildOsIntegrationCard(): HTMLElement {
    const osCard = h('section', 'st-card')

    if (api.platform === 'win32') {
      const osHead = h('div', 'st-card-head')
      osHead.append(
        h('div', 'st-card-title', 'Windows Integration'),
        h('div', 'st-card-desc', 'Connect byndery with File Explorer menus, Open With, Win+R App Paths, Claude Code, and Windows User PATH.')
      )
      this.osStatusStrip = h('div', 'st-int-status-strip')
      osCard.append(osHead, this.osStatusStrip)

      const folderRow = this.makeToggleRow(
        osCard,
        'st-int-explorer',
        '"Open in byndery" for folders & backgrounds',
        'Adds folder, drive, and folder background right-click entries in File Explorer (under "Show more options" on Windows 11).',
        (v) => this.cb.setSetting(['integrations', 'explorerMenu'], v, 0),
        'integrations.explorerMenu'
      )
      this.explorerToggle = folderRow.input
      this.explorerHint = folderRow.hintEl

      const fileRow = this.makeToggleRow(
        osCard,
        'st-int-explorer-file',
        '"Open with byndery" for files & Open With menu',
        'Registers the file right-click menu, Windows "Open with" list for Markdown/code/text files, App Paths (Win+R), and byndery:// links.',
        (v) => this.cb.setSetting(['integrations', 'explorerFileMenu'], v, 0),
        'integrations.explorerFileMenu'
      )
      this.explorerFileToggle = fileRow.input
      this.explorerFileHint = fileRow.hintEl

      const bashRow = this.makeToggleRow(
        osCard,
        'st-int-gitbash',
        'Provide Git Bash path for Claude Code',
        'Sets CLAUDE_CODE_GIT_BASH_PATH using your installed MSYS2 pack or Git for Windows.',
        (v) => this.cb.setSetting(['integrations', 'gitBashForApps'], v, 0),
        'integrations.gitBashForApps'
      )
      this.gitBashToggle = bashRow.input
      this.gitBashHint = bashRow.hintEl

      const pathRow = this.makeToggleRow(
        osCard,
        'st-int-path',
        'Add pack tools to Windows User PATH (system-wide)',
        'Appends installed pack binaries (rg, fd, fzf, bat, jq, starship) to your Windows User PATH for external terminals and apps. Appended at the end so system commands still win.',
        (v) => this.cb.setSetting(['integrations', 'toolsOnPath'], v, 0),
        'integrations.toolsOnPath'
      )
      this.toolsPathToggle = pathRow.input
      this.toolsPathHint = pathRow.hintEl

      // Clear comparison callout explaining Terminal PATH vs Windows User PATH
      const explain = h('div', 'st-int-explain-box')
      const explainText = h('div', 'st-int-explain-text')
      explainText.append(
        h('strong', '', 'Terminal PATH vs Windows User PATH: '),
        document.createTextNode(
          'Terminals inside byndery get pack binaries automatically via "Terminal PATH" in Optional Packs. Turn on Windows User PATH above only when you also want those tools in external shells.'
        )
      )
      explain.append(explainText)
      if (this.cb.onNavigate) {
        const goPacksBtn = h('button', 'st-btn st-btn-xs', 'Optional Packs')
        goPacksBtn.type = 'button'
        goPacksBtn.addEventListener('click', () => this.cb.onNavigate?.('packs', 'packs.addBinsToPath'))
        explain.append(goPacksBtn)
      }
      osCard.append(explain)
      return osCard
    }

    // macOS / Linux: hide Windows-only User PATH toggle completely (never show dead controls!)
    const osHead = h('div', 'st-card-head')
    osHead.append(
      h('div', 'st-card-title', 'CLI & Terminal PATH'),
      h('div', 'st-card-desc', 'How byndery exposes optional pack binaries and CLI integration on this OS.')
    )
    this.osStatusStrip = h('div', 'st-int-status-strip')
    osCard.append(osHead, this.osStatusStrip)

    const explain = h('div', 'st-int-explain-box')
    const explainText = h('div', 'st-int-explain-text')
    explainText.append(
      document.createTextNode(
        'Installed pack tools (rg, fd, fzf, bat, jq, starship) are injected into new byndery terminals automatically when "Add pack binaries to byndery terminal PATH" is enabled in Optional Packs.'
      )
    )
    explain.append(explainText)
    if (this.cb.onNavigate) {
      const goPacksBtn = h('button', 'st-btn st-btn-xs', 'Configure in Optional Packs')
      goPacksBtn.type = 'button'
      goPacksBtn.addEventListener('click', () => this.cb.onNavigate?.('packs', 'packs.addBinsToPath'))
      explain.append(goPacksBtn)
    }
    osCard.append(explain)
    return osCard
  }

  private makeToggleRow(
    card: HTMLElement,
    id: string,
    title: string,
    hint: string,
    onChange: (v: boolean) => void,
    settingPath: string,
    prependHeader?: HTMLElement
  ): { row: HTMLElement; input: HTMLInputElement; hintEl: HTMLElement } {
    if (prependHeader) card.append(prependHeader)
    const row = h('div', 'st-row')
    row.dataset.settingPath = settingPath
    const text = h('div', 'st-row-text')
    const lbl = h('label', 'st-row-title', title)
    lbl.htmlFor = id
    const hintEl = h('div', 'st-row-hint', hint)
    text.append(lbl, hintEl)
    const input = h('input', 'st-switch')
    input.type = 'checkbox'
    input.id = id
    input.addEventListener('change', () => onChange(input.checked))
    row.append(text, input)
    card.append(row)
    return { row, input, hintEl }
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded && !this.loading) await this.load(false)
  }

  async load(force: boolean, userInitiated = false): Promise<void> {
    if (this.loading && !force) return
    if (this.loaded && !force) return
    this.loading = true
    this.setRefreshLoading(true)
    try {
      const [status, detected, snippets] = await Promise.all([
        api.integrations.status(),
        api.editors.detect(),
        api.integrations.snippets()
      ])
      this.status = status as ExtendedIntegrationStatus
      this.ides = detected.length ? detected : status.detectedIdes
      this.snippets = snippets
      this.lastSnippetStatusSig = `${status.mcpServerPort ?? ''}:${status.mcpToken ?? ''}`
      this.loaded = true
      this.syncLiveStatus()
      this.renderIdeCards()
      this.renderSnippets()
      if (userInitiated) showToast('Integration status refreshed.', 'info')
    } catch (err) {
      showToast('Could not read integration status.', 'error', { detail: String(err) })
    } finally {
      this.loading = false
      this.setRefreshLoading(false)
    }
  }

  private setRefreshLoading(busy: boolean): void {
    this.refreshBtn.disabled = busy
    this.refreshBtn.classList.toggle('is-loading', busy)
    const span = this.refreshBtn.querySelector('span')
    if (span) span.textContent = busy ? 'Refreshing…' : 'Refresh Status'
  }

  private async refreshSnippets(): Promise<void> {
    const seq = ++this.snippetFetchSeq
    try {
      const fresh = await api.integrations.snippets()
      if (seq !== this.snippetFetchSeq) return
      this.snippets = fresh
    } catch {
      // Fall back to locally rendered snippets using updated status values.
    }
    if (seq === this.snippetFetchSeq) this.renderSnippets()
  }

  sync(state: SettingsState): void {
    const it = state.effective.integrations as ExtendedIntegrationsSettings
    if (document.activeElement !== this.claudeToggle) this.claudeToggle.checked = !!it.claudeIdeBridge
    if (document.activeElement !== this.claudeFocusToggle) this.claudeFocusToggle.checked = !!it.claudeRespectFocus
    if (document.activeElement !== this.mcpToggle) this.mcpToggle.checked = !!it.mcpServer
    if (document.activeElement !== this.notifyToggle) this.notifyToggle.checked = !!it.agentNotifications

    const notifyOn = !!it.agentNotifications
    this.longRow.classList.toggle('disabled', !notifyOn)
    this.longCmdSlider.disabled = !notifyOn
    this.longHint.textContent = notifyOn
      ? 'Notify when an unfocused command completes after this threshold.'
      : 'Enable agent and terminal notifications above to use long-running command alerts.'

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
    if (this.explorerFileToggle && document.activeElement !== this.explorerFileToggle) {
      this.explorerFileToggle.checked = it.explorerFileMenu !== false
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
    this.renderSnippets()
  }

  private updateLongCmdReadout(sec: number): void {
    this.longCmdValue.textContent = sec <= 0 ? 'Off' : `${sec} s`
    const pct = Math.max(0, Math.min(100, (sec / 120) * 100))
    this.longCmdSlider.style.setProperty('--pct', `${pct}%`)
  }

  private syncLiveStatus(): void {
    const st = this.status
    const state = this.cb.getState()
    const it = state.effective.integrations as ExtendedIntegrationsSettings

    // Claude Bridge live badge
    if (!it.claudeIdeBridge) {
      this.claudeBadge.className = 'st-status-pill off'
      this.claudeBadge.textContent = 'Disabled'
    } else if (st?.claudeBridgePort && st.claudeBridgePort > 0) {
      const n = st.claudeClients
      this.claudeBadge.className = `st-status-pill ${n > 0 ? 'live' : 'ready'}`
      this.claudeBadge.textContent =
        n > 0 ? `Port ${st.claudeBridgePort} · ${n} connected` : `Listening on :${st.claudeBridgePort}`
    } else {
      this.claudeBadge.className = 'st-status-pill off'
      this.claudeBadge.textContent = this.loaded ? 'Not listening' : 'Checking…'
    }

    // MCP Server live badge
    const mcpRunning = Boolean(it.mcpServer && st?.mcpServerPort && st.mcpServerPort > 0)
    if (!it.mcpServer) {
      this.mcpBadge.className = 'st-status-pill off'
      this.mcpBadge.textContent = 'Disabled'
    } else if (mcpRunning) {
      this.mcpBadge.className = 'st-status-pill live'
      this.mcpBadge.textContent = `127.0.0.1:${st!.mcpServerPort}`
    } else {
      this.mcpBadge.className = 'st-status-pill off'
      this.mcpBadge.textContent = this.loaded ? 'Not listening' : 'Checking…'
    }
    this.mcpDisabledNotice.hidden = !!it.mcpServer

    // OS Integration live status badges
    if (this.osStatusStrip) {
      this.osStatusStrip.replaceChildren()
      if (api.platform === 'win32') {
        const scope = st?.explorerScope ?? (st?.explorerMenu || st?.explorerFileMenu ? 'user' : 'none')
        const scopeLabel =
          scope === 'machine'
            ? 'Explorer: System-wide (Program Files)'
            : scope === 'user'
              ? 'Explorer: Current User'
              : 'Explorer: Off'
        const scopeCls = scope === 'machine' ? 'st-tag st-tag-ok' : scope === 'user' ? 'st-tag st-tag-accent' : 'st-tag'
        this.osStatusStrip.append(h('span', scopeCls, scopeLabel))

        if (st?.cliOnPath !== undefined) {
          this.osStatusStrip.append(
            h(
              'span',
              `st-tag ${st.cliOnPath ? 'st-tag-ok' : ''}`,
              st.cliOnPath ? 'byndery-cli: On PATH' : 'byndery-cli: Not on PATH'
            )
          )
        }
        if (st?.appPaths !== undefined) {
          this.osStatusStrip.append(
            h(
              'span',
              `st-tag ${st.appPaths ? 'st-tag-ok' : ''}`,
              st.appPaths ? 'Win+R (byndery): Registered' : 'Win+R: Not registered'
            )
          )
        }
        if (st?.toolsOnPath !== undefined) {
          this.osStatusStrip.append(
            h(
              'span',
              `st-tag ${st.toolsOnPath ? 'st-tag-ok' : ''}`,
              st.toolsOnPath ? 'User PATH: Pack tools active' : 'User PATH: Pack tools off'
            )
          )
        }
      } else {
        const binsOn = !!state.effective.packs.addBinsToPath
        this.osStatusStrip.append(
          h('span', `st-tag ${binsOn ? 'st-tag-ok' : ''}`, `Terminal PATH: ${binsOn ? 'On' : 'Off'}`)
        )
        if (st?.cliOnPath !== undefined) {
          this.osStatusStrip.append(
            h(
              'span',
              `st-tag ${st.cliOnPath ? 'st-tag-ok' : ''}`,
              st.cliOnPath ? 'byndery-cli: On PATH' : 'byndery-cli: Not on PATH'
            )
          )
        }
      }
    }

    // Dynamic hints for Windows Explorer toggles
    if (this.explorerHint) {
      if (st?.explorerScope === 'machine') {
        this.explorerHint.textContent = it.explorerMenu
          ? 'Active system-wide (Program Files) and for your user account.'
          : 'System-wide menu is registered by the Program Files installer; per-user entry is off.'
      } else if (st?.explorerMenu) {
        this.explorerHint.textContent =
          'Active for your user account on folders, drives, and folder backgrounds (under "Show more options" on Windows 11).'
      } else {
        this.explorerHint.textContent =
          'Adds folder, drive, and folder background right-click entries in File Explorer (under "Show more options" on Windows 11).'
      }
    }

    if (this.explorerFileHint) {
      const fileOn = st?.explorerFileMenu
      if (st?.explorerScope === 'machine' && fileOn) {
        this.explorerFileHint.textContent =
          'Active system-wide (Program Files) for file right-click menus, Open With, Win+R App Paths, and byndery:// links.'
      } else if (fileOn) {
        this.explorerFileHint.textContent =
          'Active for your user account on files, Windows "Open with" list, App Paths (Win+R), and byndery:// links.'
      } else {
        this.explorerFileHint.textContent =
          'Registers the file right-click menu, Windows "Open with" list for Markdown/code/text files, App Paths (Win+R), and byndery:// links.'
      }
    }

    // Fix gitBashHint: show detected st.bash even when gitBashForApps is off!
    if (this.gitBashHint) {
      const detectedBash = st?.gitBashPath || st?.bash || null
      if (it.gitBashForApps) {
        this.gitBashHint.textContent = detectedBash
          ? `Active — CLAUDE_CODE_GIT_BASH_PATH points to ${detectedBash}`
          : 'Enabled, but no bash.exe was found yet. Install the MSYS2 + Zsh pack or Git for Windows.'
      } else {
        this.gitBashHint.textContent = detectedBash
          ? `Detected bash at ${detectedBash}. Turn on to export CLAUDE_CODE_GIT_BASH_PATH for external apps.`
          : 'Sets CLAUDE_CODE_GIT_BASH_PATH using your installed MSYS2 pack or Git for Windows.'
      }
    }

    if (this.toolsPathHint) {
      if (st?.toolsOnPath) {
        this.toolsPathHint.textContent =
          'Active in Windows User PATH — installed pack tools are also available in external terminals and PowerShell/CMD.'
      } else {
        this.toolsPathHint.textContent =
          'Appends installed pack binaries (rg, fd, fzf, bat, jq, starship) to your Windows User PATH for external terminals and apps. Appended at the end so system commands still win.'
      }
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

      this.ideListEl.append(makeOption('custom', 'Custom Command', 'Use template below', true))
    }

    for (const [id, btn] of this.ideButtons) {
      btn.classList.toggle('active', id === selected)
    }
  }

  private buildFullSnippets(): McpSnippet[] {
    const mcpEnabled = !!this.cb.getState().effective.integrations.mcpServer
    const livePort = mcpEnabled && this.status?.mcpServerPort && this.status.mcpServerPort > 0
      ? this.status.mcpServerPort
      : null
    const token = mcpEnabled && this.status?.mcpToken ? this.status.mcpToken : '<enable-mcp-for-token>'
    const mcpUrl = livePort ? `http://127.0.0.1:${livePort}/mcp` : 'http://127.0.0.1:<mcp-port>/mcp'

    // When MCP is off, avoid displaying stale backend snippets containing 127.0.0.1:0 or old port
    const fromBackend = mcpEnabled
      ? this.snippets.filter((s) => !/127\.0\.0\.1:0\b/.test(s.snippet))
      : this.snippets.filter((s) => s.agent.toLowerCase().includes('editor') || s.agent.toLowerCase().includes('codex'))

    const hasAgent = (needle: string) => fromBackend.some((s) => s.agent.toLowerCase().includes(needle))

    if (!hasAgent('claude')) {
      fromBackend.unshift({
        agent: 'Claude Code',
        label: 'Native IDE Bridge (Automatic)',
        snippet:
          '# Connected automatically inside byndery terminals via CLAUDE_CODE_SSE_PORT.\n' +
          (mcpEnabled
            ? `# Optional MCP registration:\nclaude mcp add --transport http byndery ${mcpUrl} --header "Authorization: Bearer ${token}"`
            : '# Enable the local MCP server above to generate an HTTP MCP registration command.')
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
        snippet: mcpEnabled
          ? JSON.stringify(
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
          : '// Enable the local MCP server above to populate the live loopback URL and session bearer token.'
      })
    }
    if (!hasAgent('cursor')) {
      fromBackend.push({
        agent: 'Cursor',
        label: 'MCP Config',
        configPath: '.cursor/mcp.json',
        snippet: mcpEnabled
          ? JSON.stringify(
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
          : '// Enable the local MCP server above to populate the live loopback URL and session bearer token.'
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
