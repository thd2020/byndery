import type { DetectedIde, IntegrationStatus, McpSnippet } from '../../../shared/api'
import type { SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon } from '../icons'
import { showToast } from '../toast'

export interface IntegrationsPageCallbacks {
  getState: () => SettingsState
  setSetting: (path: string[], value: unknown, debounceMs?: number) => void
  resetSetting: (path: string[]) => void
  isModified?: (path: string[]) => boolean
  onNavigate?: (pageId: string, settingPath?: string) => void
}

/**
 * Integrations page: external editors, Claude Code IDE bridge,
 * local MCP server with copyable setup snippets, command notifications,
 * and OS integration hooks.
 */
export class IntegrationsPage {
  readonly el = h('div', 'st-integrations-page')
  private status: IntegrationStatus | null = null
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
  private modSyncFns: (() => void)[] = []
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
        void this.refreshSnippets()
      }
    })
  }

  private build(): void {
    const head = h('div', 'st-page-head')
    const headLeft = h('div', 'st-page-head-text')
    headLeft.append(
      h('h2', 'st-page-title', 'Integrations'),
      h('p', 'st-page-sub', 'External editors, local agent bridges, and operating system hooks.')
    )

    this.refreshBtn = h('button', 'st-btn')
    this.refreshBtn.type = 'button'
    this.refreshBtn.append(svgIcon('refresh', 'st-ic-sm'), h('span', '', 'Refresh'))
    this.refreshBtn.addEventListener('click', () => void this.load(true, true))
    head.append(headLeft, this.refreshBtn)

    // 1. External Editor
    const ideCard = h('section', 'st-card')
    ideCard.dataset.settingPath = 'integrations.defaultIde'
    const ideHead = h('div', 'st-card-head st-card-head-row')
    const ideTitleWrap = h('div')
    const ideTitleLine = h('div', 'st-row-title-line')
    ideTitleLine.append(h('div', 'st-card-title', 'External Editor'))
    const ideModDot = h('span', 'st-mod-dot')
    ideModDot.title = 'Modified from default'
    ideModDot.hidden = true
    ideTitleLine.append(ideModDot)
    ideTitleWrap.append(
      ideTitleLine,
      h('div', 'st-card-desc', 'Used for "Open in External Editor" actions and Alt+click on terminal file links.')
    )
    const ideResetBtn = h('button', 'st-reset-btn')
    ideResetBtn.type = 'button'
    ideResetBtn.title = 'Reset to default (Auto-detect)'
    ideResetBtn.setAttribute('aria-label', 'Reset External Editor')
    ideResetBtn.append(svgIcon('undo', 'st-ic-xs'))
    ideResetBtn.addEventListener('click', () => this.cb.resetSetting(['integrations', 'defaultIde']))
    this.modSyncFns.push(() => {
      const mod = this.cb.isModified?.(['integrations', 'defaultIde']) ?? false
      ideModDot.hidden = !mod
      ideResetBtn.classList.toggle('visible', mod)
      ideResetBtn.disabled = !mod
    })
    ideHead.append(ideTitleWrap, ideResetBtn)

    this.customCmdWrap = h('div', 'st-sub-field')
    this.customCmdWrap.dataset.settingPath = 'integrations.customIdeCommand'
    const cmdHeadRow = h('div', 'st-sub-field-head')
    const cmdTitleLine = h('div', 'st-row-title-line')
    const cmdLabel = h('label', 'st-field-mini-label', 'Custom Command Template')
    cmdLabel.htmlFor = 'st-custom-ide-cmd'
    const cmdModDot = h('span', 'st-mod-dot')
    cmdModDot.title = 'Modified from default'
    cmdModDot.hidden = true
    cmdTitleLine.append(cmdLabel, cmdModDot)
    const cmdResetBtn = h('button', 'st-reset-btn')
    cmdResetBtn.type = 'button'
    cmdResetBtn.title = 'Reset to default'
    cmdResetBtn.setAttribute('aria-label', 'Reset Custom Command Template')
    cmdResetBtn.append(svgIcon('undo', 'st-ic-xs'))
    cmdResetBtn.addEventListener('click', () => this.cb.resetSetting(['integrations', 'customIdeCommand']))
    this.modSyncFns.push(() => {
      const mod = this.cb.isModified?.(['integrations', 'customIdeCommand']) ?? false
      cmdModDot.hidden = !mod
      cmdResetBtn.classList.toggle('visible', mod)
      cmdResetBtn.disabled = !mod
    })
    cmdHeadRow.append(cmdTitleLine, cmdResetBtn)

    this.customCmdInput = h('input', 'st-input')
    this.customCmdInput.id = 'st-custom-ide-cmd'
    this.customCmdInput.type = 'text'
    this.customCmdInput.placeholder = 'code -g "{file}:{line}:{col}" "{workspace}"'
    this.customCmdInput.spellcheck = false
    this.customCmdInput.addEventListener('change', () => {
      this.cb.setSetting(['integrations', 'customIdeCommand'], this.customCmdInput.value.trim(), 0)
    })
    this.customCmdWrap.append(
      cmdHeadRow,
      this.customCmdInput,
      h('div', 'st-row-hint', 'Placeholders: {file}, {line}, {col}, {workspace}.')
    )
    ideCard.append(ideHead, this.ideListEl, this.customCmdWrap)

    // 2. Claude Code IDE Bridge
    const mentionShortcut = api.platform === 'darwin' ? '⌘L' : 'Ctrl+L'
    const claudeCard = h('section', 'st-card')
    const claudeHead = h('div', 'st-card-head st-card-head-row')
    const claudeTitleWrap = h('div')
    claudeTitleWrap.append(
      h('div', 'st-card-title', 'Claude Code IDE Bridge'),
      h('div', 'st-card-desc', `WebSocket bridge for diffs, selection context, and ${mentionShortcut} file mentions.`)
    )
    claudeHead.append(claudeTitleWrap, this.claudeBadge)

    this.claudeToggle = this.makeToggleRow(
      claudeCard,
      'st-int-claude',
      'Enable Claude Code IDE Bridge',
      'Exposes workspace context to Claude Code sessions started in Byndery.',
      (v) => this.cb.setSetting(['integrations', 'claudeIdeBridge'], v, 0),
      ['integrations', 'claudeIdeBridge'],
      claudeHead
    ).input
    this.claudeFocusToggle = this.makeToggleRow(
      claudeCard,
      'st-int-claude-focus',
      'Focus Window on Incoming Files and Diffs',
      'Brings Byndery to the front when Claude Code opens a file or diff.',
      (v) => this.cb.setSetting(['integrations', 'claudeRespectFocus'], v, 0),
      ['integrations', 'claudeRespectFocus']
    ).input

    // 3. Local MCP Server
    const mcpCard = h('section', 'st-card')
    const mcpHead = h('div', 'st-card-head st-card-head-row')
    const mcpTitleWrap = h('div')
    mcpTitleWrap.append(
      h('div', 'st-card-title', 'Local MCP Server'),
      h('div', 'st-card-desc', 'Loopback HTTP endpoint for opening files, reviewing diffs, and switching layouts.')
    )
    mcpHead.append(mcpTitleWrap, this.mcpBadge)

    this.mcpToggle = this.makeToggleRow(
      mcpCard,
      'st-int-mcp',
      'Enable Local MCP Server',
      'Listens on 127.0.0.1 with a per-session bearer token.',
      (v) => this.cb.setSetting(['integrations', 'mcpServer'], v, 0),
      ['integrations', 'mcpServer'],
      mcpHead
    ).input

    const snipBox = h('div', 'st-snippet-box')
    const snipHeader = h('div', 'st-snippet-head')
    snipHeader.append(h('span', 'st-field-mini-label', 'Setup Snippets'), this.snippetTabsEl)
    this.mcpDisabledNotice.hidden = true
    this.mcpDisabledNotice.append(
      svgIcon('info', 'st-ic-xs'),
      h('span', '', 'Enable the local MCP server above to view HTTP MCP connection snippets.')
    )
    snipBox.append(snipHeader, this.mcpDisabledNotice, this.snippetBodyEl)
    mcpCard.append(snipBox)

    // 4. Notifications
    const alertCard = h('section', 'st-card')
    const alertHead = h('div', 'st-card-head')
    alertHead.append(
      h('div', 'st-card-title', 'Command & Agent Notifications'),
      h('div', 'st-card-desc', 'Notify when background commands or coding agents finish or request input.')
    )
    this.notifyToggle = this.makeToggleRow(
      alertCard,
      'st-int-notify',
      'Show Agent and Terminal Notifications',
      'Displays desktop notifications when coding agents or terminal applications request attention.',
      (v) => this.cb.setSetting(['integrations', 'agentNotifications'], v, 0),
      ['integrations', 'agentNotifications'],
      alertHead
    ).input

    this.longRow = h('div', 'st-row')
    const longPath = ['integrations', 'longCommandNotifySeconds']
    this.longRow.dataset.settingPath = longPath.join('.')
    const longText = h('div', 'st-row-text')
    const longTitleLine = h('div', 'st-row-title-line')
    const longLbl = h('label', 'st-row-title', 'Long-Running Command Threshold')
    longLbl.htmlFor = 'st-int-longcmd'
    const longModDot = h('span', 'st-mod-dot')
    longModDot.title = 'Modified from default'
    longModDot.hidden = true
    longTitleLine.append(longLbl, longModDot)
    this.longHint = h('div', 'st-row-hint', 'Notify when an unfocused command finishes after this duration.')
    longText.append(longTitleLine, this.longHint)

    const longRight = h('div', 'st-row-right')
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
      this.cb.setSetting(longPath, val, 120)
    })
    this.longCmdSlider.addEventListener('change', () => {
      const val = Number(this.longCmdSlider.value)
      this.updateLongCmdReadout(val)
      this.cb.setSetting(longPath, val, 0)
    })
    longCtrl.append(this.longCmdSlider, this.longCmdValue)

    const longResetBtn = h('button', 'st-reset-btn')
    longResetBtn.type = 'button'
    longResetBtn.title = 'Reset to default (10 s)'
    longResetBtn.setAttribute('aria-label', 'Reset Long-Running Command Threshold')
    longResetBtn.append(svgIcon('undo', 'st-ic-xs'))
    longResetBtn.addEventListener('click', () => this.cb.resetSetting(longPath))

    this.modSyncFns.push(() => {
      const mod = this.cb.isModified?.(longPath) ?? false
      longModDot.hidden = !mod
      longResetBtn.classList.toggle('visible', mod)
      longResetBtn.disabled = !mod
    })

    longRight.append(longCtrl, longResetBtn)
    this.longRow.append(longText, longRight)
    alertCard.append(this.longRow)

    // 5. Platform OS Integration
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
        h('div', 'st-card-desc', 'File Explorer context menus, Open With registration, and User PATH.')
      )
      this.osStatusStrip = h('div', 'st-int-status-strip')
      osCard.append(osHead, this.osStatusStrip)

      const folderRow = this.makeToggleRow(
        osCard,
        'st-int-explorer',
        '"Open in Byndery" for Folders',
        'Adds folder, drive, and background entries in File Explorer.',
        (v) => this.cb.setSetting(['integrations', 'explorerMenu'], v, 0),
        ['integrations', 'explorerMenu']
      )
      this.explorerToggle = folderRow.input
      this.explorerHint = folderRow.hintEl

      const fileRow = this.makeToggleRow(
        osCard,
        'st-int-explorer-file',
        '"Open with Byndery" for Files',
        'Registers File Explorer file menus, Open With entries, Win+R App Paths, and byndery:// links.',
        (v) => this.cb.setSetting(['integrations', 'explorerFileMenu'], v, 0),
        ['integrations', 'explorerFileMenu']
      )
      this.explorerFileToggle = fileRow.input
      this.explorerFileHint = fileRow.hintEl

      const bashRow = this.makeToggleRow(
        osCard,
        'st-int-gitbash',
        'Export Git Bash Path for Claude Code',
        'Sets CLAUDE_CODE_GIT_BASH_PATH using MSYS2 or Git for Windows.',
        (v) => this.cb.setSetting(['integrations', 'gitBashForApps'], v, 0),
        ['integrations', 'gitBashForApps']
      )
      this.gitBashToggle = bashRow.input
      this.gitBashHint = bashRow.hintEl

      const pathRow = this.makeToggleRow(
        osCard,
        'st-int-path',
        'Add Extension Binaries to Windows User PATH',
        'Appends installed extension binaries to your User PATH for external shells.',
        (v) => this.cb.setSetting(['integrations', 'toolsOnPath'], v, 0),
        ['integrations', 'toolsOnPath']
      )
      this.toolsPathToggle = pathRow.input
      this.toolsPathHint = pathRow.hintEl

      return osCard
    }

    const osHead = h('div', 'st-card-head')
    osHead.append(
      h('div', 'st-card-title', 'CLI & Terminal PATH'),
      h('div', 'st-card-desc', 'Command-line integration status for this operating system.')
    )
    this.osStatusStrip = h('div', 'st-int-status-strip')
    osCard.append(osHead, this.osStatusStrip)

    const row = h('div', 'st-row')
    const text = h('div', 'st-row-text')
    text.append(
      h('div', 'st-row-title', 'Extension Binaries on Terminal PATH'),
      h('div', 'st-row-hint', 'Managed under Extensions → Sources.')
    )
    row.append(text)
    if (this.cb.onNavigate) {
      const goExtBtn = h('button', 'st-btn st-btn-sm', 'Open Extensions')
      goExtBtn.type = 'button'
      goExtBtn.addEventListener('click', () => this.cb.onNavigate?.('packs', 'packs.addBinsToPath'))
      row.append(goExtBtn)
    }
    osCard.append(row)
    return osCard
  }

  private makeToggleRow(
    card: HTMLElement,
    id: string,
    title: string,
    hint: string,
    onChange: (v: boolean) => void,
    settingPath: string[],
    prependHeader?: HTMLElement
  ): { row: HTMLElement; input: HTMLInputElement; hintEl: HTMLElement } {
    if (prependHeader) card.append(prependHeader)
    const row = h('div', 'st-row')
    row.dataset.settingPath = settingPath.join('.')
    const text = h('div', 'st-row-text')
    const titleLine = h('div', 'st-row-title-line')
    const lbl = h('label', 'st-row-title', title)
    lbl.htmlFor = id
    const modDot = h('span', 'st-mod-dot')
    modDot.title = 'Modified from default'
    modDot.hidden = true
    titleLine.append(lbl, modDot)
    const hintEl = h('div', 'st-row-hint', hint)
    text.append(titleLine, hintEl)

    const right = h('div', 'st-row-right')
    const input = h('input', 'st-switch')
    input.type = 'checkbox'
    input.id = id
    input.addEventListener('change', () => onChange(input.checked))

    const resetBtn = h('button', 'st-reset-btn')
    resetBtn.type = 'button'
    resetBtn.title = 'Reset to default'
    resetBtn.setAttribute('aria-label', `Reset ${title}`)
    resetBtn.append(svgIcon('undo', 'st-ic-xs'))
    resetBtn.addEventListener('click', () => this.cb.resetSetting(settingPath))

    this.modSyncFns.push(() => {
      const mod = this.cb.isModified?.(settingPath) ?? false
      modDot.hidden = !mod
      resetBtn.classList.toggle('visible', mod)
      resetBtn.disabled = !mod
    })

    right.append(input, resetBtn)
    row.append(text, right)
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
      this.status = status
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
    if (span) span.textContent = busy ? 'Refreshing…' : 'Refresh'
  }

  private async refreshSnippets(): Promise<void> {
    const seq = ++this.snippetFetchSeq
    try {
      const fresh = await api.integrations.snippets()
      if (seq !== this.snippetFetchSeq) return
      this.snippets = fresh
    } catch {
      // Keep fallback snippets derived from status.
    }
    if (seq === this.snippetFetchSeq) this.renderSnippets()
  }

  sync(state: SettingsState): void {
    const it = state.effective.integrations
    if (document.activeElement !== this.claudeToggle) this.claudeToggle.checked = !!it.claudeIdeBridge
    if (document.activeElement !== this.claudeFocusToggle) this.claudeFocusToggle.checked = !!it.claudeRespectFocus
    if (document.activeElement !== this.mcpToggle) this.mcpToggle.checked = !!it.mcpServer
    if (document.activeElement !== this.notifyToggle) this.notifyToggle.checked = !!it.agentNotifications

    const notifyOn = !!it.agentNotifications
    this.longRow.classList.toggle('disabled', !notifyOn)
    this.longCmdSlider.disabled = !notifyOn
    this.longHint.textContent = notifyOn
      ? 'Notify when an unfocused command finishes after this duration.'
      : 'Enable notifications above to use long-running command alerts.'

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
    for (const fn of this.modSyncFns) fn()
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
    const it = state.effective.integrations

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

    // OS Integration status strip
    if (this.osStatusStrip) {
      this.osStatusStrip.replaceChildren()
      if (api.platform === 'win32') {
        const scope = st?.explorerScope ?? (st?.explorerMenu || st?.explorerFileMenu ? 'user' : 'none')
        const scopeLabel =
          scope === 'machine'
            ? 'Explorer: System-wide'
            : scope === 'user'
              ? 'Explorer: Current User'
              : 'Explorer: Off'
        const scopeCls = scope === 'machine' ? 'st-tag st-tag-ok' : scope === 'user' ? 'st-tag st-tag-accent' : 'st-tag'
        this.osStatusStrip.append(h('span', scopeCls, scopeLabel))

        if (st?.cliOnPath !== undefined) {
          this.osStatusStrip.append(
            h('span', `st-tag ${st.cliOnPath ? 'st-tag-ok' : ''}`, st.cliOnPath ? 'byndery-cli: On PATH' : 'byndery-cli: Not on PATH')
          )
        }
        if (st?.appPaths !== undefined) {
          this.osStatusStrip.append(
            h('span', `st-tag ${st.appPaths ? 'st-tag-ok' : ''}`, st.appPaths ? 'Win+R: Registered' : 'Win+R: Off')
          )
        }
        if (st?.toolsOnPath !== undefined) {
          this.osStatusStrip.append(
            h('span', `st-tag ${st.toolsOnPath ? 'st-tag-ok' : ''}`, st.toolsOnPath ? 'User PATH: Active' : 'User PATH: Off')
          )
        }
      } else {
        const binsOn = !!state.effective.packs.addBinsToPath
        this.osStatusStrip.append(
          h('span', `st-tag ${binsOn ? 'st-tag-ok' : ''}`, `Terminal PATH: ${binsOn ? 'On' : 'Off'}`)
        )
        if (st?.cliOnPath !== undefined) {
          this.osStatusStrip.append(
            h('span', `st-tag ${st.cliOnPath ? 'st-tag-ok' : ''}`, st.cliOnPath ? 'byndery-cli: On PATH' : 'byndery-cli: Not on PATH')
          )
        }
      }
    }

    if (this.explorerHint) {
      if (st?.explorerScope === 'machine') {
        this.explorerHint.textContent = it.explorerMenu
          ? 'Active system-wide and for the current user account.'
          : 'Registered system-wide by the installer; per-user entry is off.'
      } else if (st?.explorerMenu) {
        this.explorerHint.textContent = 'Active for the current user account in File Explorer.'
      } else {
        this.explorerHint.textContent = 'Adds folder, drive, and background entries in File Explorer.'
      }
    }

    if (this.explorerFileHint) {
      const fileOn = st?.explorerFileMenu
      if (st?.explorerScope === 'machine' && fileOn) {
        this.explorerFileHint.textContent = 'Active system-wide for files, Open With, Win+R App Paths, and byndery:// links.'
      } else if (fileOn) {
        this.explorerFileHint.textContent = 'Active for the current user on files, Open With, Win+R App Paths, and byndery:// links.'
      } else {
        this.explorerFileHint.textContent =
          'Registers File Explorer file menus, Open With entries, Win+R App Paths, and byndery:// links.'
      }
    }

    if (this.gitBashHint) {
      const detectedBash = st?.gitBashPath || st?.bash || null
      if (it.gitBashForApps) {
        this.gitBashHint.textContent = detectedBash
          ? `Active — CLAUDE_CODE_GIT_BASH_PATH points to ${detectedBash}`
          : 'Enabled, but no bash.exe was found. Install MSYS2 + Zsh or Git for Windows.'
      } else {
        this.gitBashHint.textContent = detectedBash
          ? `Detected at ${detectedBash}. Enable to export CLAUDE_CODE_GIT_BASH_PATH.`
          : 'Sets CLAUDE_CODE_GIT_BASH_PATH using MSYS2 or Git for Windows.'
      }
    }

    if (this.toolsPathHint) {
      this.toolsPathHint.textContent = st?.toolsOnPath
        ? 'Active in Windows User PATH for external terminals.'
        : 'Appends installed extension binaries to your User PATH for external shells.'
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
        makeOption('auto', 'Auto-Detect', firstAvail ? `Uses ${firstAvail.name}` : 'First detected external editor', true)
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
    const livePort =
      mcpEnabled && this.status?.mcpServerPort && this.status.mcpServerPort > 0 ? this.status.mcpServerPort : null
    const liveToken = mcpEnabled && this.status?.mcpToken ? this.status.mcpToken : null
    const mcpReady = Boolean(livePort && liveToken)
    const mcpUrl = livePort ? `http://127.0.0.1:${livePort}/mcp` : ''

    // Never display broken <enable-mcp-for-token> or 127.0.0.1:0 placeholder snippets when MCP is off
    const fromBackend = mcpReady
      ? this.snippets.filter((s) => !/127\.0\.0\.1:0\b/.test(s.snippet) && !/<enable-mcp/i.test(s.snippet))
      : this.snippets.filter(
          (s) =>
            (s.agent.toLowerCase().includes('editor') || s.agent.toLowerCase().includes('codex')) &&
            !/127\.0\.0\.1/i.test(s.snippet) &&
            !/<enable-mcp/i.test(s.snippet)
        )

    const hasAgent = (needle: string) => fromBackend.some((s) => s.agent.toLowerCase().includes(needle))

    if (mcpReady) {
      if (!hasAgent('claude')) {
        fromBackend.unshift({
          agent: 'Claude Code',
          label: 'HTTP MCP Registration',
          snippet: `claude mcp add --transport http byndery ${mcpUrl} --header "Authorization: Bearer ${liveToken}"`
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
                  headers: { Authorization: `Bearer ${liveToken}` }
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
                  headers: { Authorization: `Bearer ${liveToken}` }
                }
              }
            },
            null,
            2
          )
        })
      }
    }

    if (!hasAgent('codex')) {
      fromBackend.push({
        agent: 'Codex CLI',
        label: 'MCP Server Registration',
        command: 'codex mcp add byndery -- byndery-cli mcp',
        snippet: 'codex mcp add byndery -- byndery-cli mcp'
      })
    }
    if (!hasAgent('editor')) {
      fromBackend.push({
        agent: '$EDITOR --wait',
        label: 'Git & Shell Blocking Editor',
        snippet: 'export EDITOR="byndery-cli --wait"\nexport VISUAL="byndery-cli --wait"'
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
      showToast(`Copied ${cur.agent} snippet.`, 'success')
    })

    metaRow.append(left, copyBtn)
    const pre = h('pre', 'st-snippet-pre')
    pre.textContent = cur.snippet
    this.snippetBodyEl.append(metaRow, pre)
  }
}
