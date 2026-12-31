import type { GitOperationState, GitState, IntegrationStatus } from '../../shared/api'
import { onUiLocaleChange, t } from '../../shared/i18n/index.ts'
import type { PackStatus } from '../../shared/packs'
import { api, h } from './bridge'
import { openBranchSwitcherPopover } from './git-panel'
import { svgIcon } from './icons'
import { showToast } from './toast'

export interface StatusBarActions {
  onOpenAdminMenu?: (anchorEl: HTMLElement) => void
  onOpenChanges: () => void
  onGitMutated?: () => void
  onOpenBridgeMenu?: (anchorEl: HTMLElement) => void
  onOpenPacksMenu?: (anchorEl: HTMLElement) => void
  onOpenExtensions?: () => void
  onOpenSettings: (page?: string) => void
  onChangeEncoding?: (anchorEl: HTMLElement) => void
  onChangeEol?: (anchorEl: HTMLElement) => void
}

export interface StatusBarFormatState {
  eol: '\n' | '\r\n' | '\r'
  encodingLabel: string
  canChangeEol: boolean
  canChangeEncoding: boolean
}

function opBadgeLabel(op: GitOperationState): string {
  switch (op) {
    case 'merging':
      return t('workbench.gitOp.merging')
    case 'rebasing':
      return t('workbench.gitOp.rebasing')
    case 'cherry-picking':
      return t('workbench.gitOp.cherryPicking')
    case 'reverting':
      return t('workbench.gitOp.reverting')
    case 'bisecting':
      return t('workbench.gitOp.bisecting')
  }
}

/**
 * Flat 22px VS Code bottom status bar displaying Administrator status (when elevated),
 * Source Control branch switcher + sync + change count, chord wait indicator,
 * agent bridge state, active editor slot, and extensions summary.
 */
export class StatusBar {
  readonly editorSlot: HTMLDivElement

  private adminBtn: HTMLButtonElement
  private branchBtn: HTMLButtonElement
  private syncBtn: HTMLButtonElement
  private changesBtn: HTMLButtonElement
  private bridgeBtn: HTMLButtonElement
  private chordEl: HTMLSpanElement
  private eolBtn: HTMLButtonElement
  private encodingBtn: HTMLButtonElement
  private packsBtn: HTMLButtonElement

  private lastGit: GitState | null = null
  private lastChangeCount = 0
  private lastFormat: StatusBarFormatState | null = null
  private lastElevated = { activePaneElevated: false, processElevated: false, activeIsWsl: false }
  private lastIntegrationStatus: IntegrationStatus | null = null
  private lastPacks: PackStatus[] = []
  private editorVisible = false
  private syncing = false

  constructor(
    el: HTMLElement,
    private actions: StatusBarActions
  ) {
    const left = h('div', 'sb-group sb-left')
    const right = h('div', 'sb-group sb-right')

    this.adminBtn = h('button', 'sb-item sb-admin')
    this.adminBtn.type = 'button'
    this.adminBtn.hidden = true
    this.adminBtn.append(svgIcon('shield', 'sb-ic'), h('span', '', t('terminal.roleAdmin')))
    this.adminBtn.addEventListener('click', () => {
      this.actions.onOpenAdminMenu?.(this.adminBtn)
    })

    this.branchBtn = h('button', 'sb-item sb-branch')
    this.branchBtn.type = 'button'
    this.branchBtn.hidden = true
    this.branchBtn.addEventListener('click', () => this.onBranchClick())

    this.syncBtn = h('button', 'sb-item sb-sync-btn')
    this.syncBtn.type = 'button'
    this.syncBtn.hidden = true
    this.syncBtn.addEventListener('click', () => void this.runSync())

    this.changesBtn = h('button', 'sb-item sb-changes-btn')
    this.changesBtn.type = 'button'
    this.changesBtn.hidden = true
    this.changesBtn.addEventListener('click', () => this.actions.onOpenChanges())

    this.bridgeBtn = h('button', 'sb-item sb-bridge')
    this.bridgeBtn.type = 'button'
    this.bridgeBtn.hidden = true
    this.bridgeBtn.addEventListener('click', () => {
      if (this.actions.onOpenBridgeMenu) this.actions.onOpenBridgeMenu(this.bridgeBtn)
      else this.actions.onOpenSettings('integrations')
    })

    this.chordEl = h('span', 'sb-item sb-chord')
    this.chordEl.hidden = true

    left.append(this.adminBtn, this.branchBtn, this.syncBtn, this.changesBtn, this.bridgeBtn, this.chordEl)

    this.editorSlot = h('div', 'sb-editor-slot')
    this.editorSlot.id = 'sb-editor-slot'

    // Deduplicate any legacy mode-rendered EOL/Encoding items inside editorSlot
    // so StatusBar's interactive VS Code-style EOL & Encoding buttons stay the single clean readout.
    new MutationObserver(() => this.deduplicateEditorSlotFormat()).observe(this.editorSlot, {
      childList: true,
      subtree: true,
      characterData: true
    })

    this.eolBtn = h('button', 'sb-item sb-eol')
    this.eolBtn.id = 'sb-eol-btn'
    this.eolBtn.type = 'button'
    this.eolBtn.hidden = true
    this.eolBtn.title = t('workbench.selectEol')
    this.eolBtn.setAttribute('aria-label', t('workbench.selectEol'))
    this.eolBtn.addEventListener('click', () => {
      this.actions.onChangeEol?.(this.eolBtn)
    })

    this.encodingBtn = h('button', 'sb-item sb-encoding')
    this.encodingBtn.id = 'sb-encoding-btn'
    this.encodingBtn.type = 'button'
    this.encodingBtn.hidden = true
    this.encodingBtn.title = t('workbench.selectEncodingTitle')
    this.encodingBtn.setAttribute('aria-label', t('workbench.selectEncodingAria'))
    this.encodingBtn.addEventListener('click', () => {
      this.actions.onChangeEncoding?.(this.encodingBtn)
    })

    this.packsBtn = h('button', 'sb-item sb-packs')
    this.packsBtn.type = 'button'
    this.packsBtn.addEventListener('click', () => {
      if (this.actions.onOpenExtensions) this.actions.onOpenExtensions()
      else if (this.actions.onOpenPacksMenu) this.actions.onOpenPacksMenu(this.packsBtn)
      else this.actions.onOpenSettings('packs')
    })

    right.append(this.editorSlot, this.eolBtn, this.encodingBtn, this.packsBtn)
    el.replaceChildren(left, right)

    this.setPacks([])

    onUiLocaleChange(() => {
      this.eolBtn.title = t('workbench.selectEol')
      this.eolBtn.setAttribute('aria-label', t('workbench.selectEol'))
      this.encodingBtn.title = t('workbench.selectEncodingTitle')
      this.encodingBtn.setAttribute('aria-label', t('workbench.selectEncodingAria'))
      this.syncFormatButtons()
      this.setElevated(
        this.lastElevated.activePaneElevated,
        this.lastElevated.processElevated,
        this.lastElevated.activeIsWsl
      )
      this.setGit(this.lastGit, this.lastChangeCount)
      this.setIntegrationStatus(this.lastIntegrationStatus)
      this.setPacks(this.lastPacks)
    })
  }

  private deduplicateEditorSlotFormat(): void {
    if (!this.lastFormat) return
    const items = this.editorSlot.querySelectorAll<HTMLElement>('.ed-status-item')
    for (let i = 0; i < items.length; i++) {
      const node = items[i]
      if (
        node.classList.contains('ed-status-lang') ||
        node.classList.contains('ed-status-pos') ||
        node.classList.contains('ed-status-problems') ||
        node.classList.contains('ed-status-lsp')
      ) {
        continue
      }
      if (node.classList.contains('ed-status-encoding') || node.classList.contains('ed-status-eol')) {
        node.hidden = true
        continue
      }
      const txt = (node.textContent ?? '').trim()
      if (txt === 'LF' || txt === 'CRLF' || txt === 'CR') {
        node.hidden = true
        continue
      }
      if (/^(?:UTF-(?:8|16)|GB18030|GBK|BIG5|SHIFT-JIS|EUC-(?:JP|KR)|WINDOWS-125[12]|ISO-8859-[12]|ASCII)\b/i.test(txt)) {
        node.hidden = true
      }
    }
  }

  setEditorFormat(info: StatusBarFormatState | null): void {
    this.lastFormat = info
    this.syncFormatButtons()
    if (info) this.deduplicateEditorSlotFormat()
  }

  private syncFormatButtons(): void {
    const info = this.lastFormat
    if (!this.editorVisible || !info) {
      this.eolBtn.hidden = true
      this.encodingBtn.hidden = true
      return
    }

    if (info.canChangeEol) {
      const eolLabel = info.eol === '\r\n' ? 'CRLF' : info.eol === '\r' ? 'CR' : 'LF'
      this.eolBtn.textContent = eolLabel
      this.eolBtn.title = t('workbench.eolTooltip', { eol: eolLabel })
      this.eolBtn.setAttribute('aria-label', t('workbench.eolAria', { eol: eolLabel }))
      this.eolBtn.hidden = false
    } else {
      this.eolBtn.hidden = true
    }

    if (info.canChangeEncoding) {
      this.encodingBtn.textContent = info.encodingLabel
      this.encodingBtn.title = t('workbench.encodingTooltip', { encoding: info.encodingLabel })
      this.encodingBtn.setAttribute('aria-label', t('workbench.encodingAria', { encoding: info.encodingLabel }))
      this.encodingBtn.hidden = false
    } else {
      this.encodingBtn.hidden = true
    }
  }

  setChordHint(text: string | null): void {
    if (!text) {
      this.chordEl.hidden = true
      this.chordEl.textContent = ''
      return
    }
    this.chordEl.textContent = text
    this.chordEl.hidden = false
  }

  private onBranchClick(): void {
    const git = this.lastGit
    if (git?.root && !git.error) {
      openBranchSwitcherPopover({
        anchorEl: this.branchBtn,
        gitRoot: git.root,
        currentBranch: git.branch,
        preferAbove: true,
        align: 'left',
        onGitMutated: () => {
          this.actions.onGitMutated?.()
        },
        onOpenSourceControl: () => this.actions.onOpenChanges()
      })
      return
    }
    this.actions.onOpenChanges()
  }

  private async runSync(): Promise<void> {
    const git = this.lastGit
    if (!git?.root || git.error || this.syncing) return

    this.syncing = true
    this.renderSyncButton()

    try {
      const ahead = git.ahead ?? 0
      const behind = git.behind ?? 0
      if (behind > 0 && ahead > 0) {
        await api.git.pull(git.root, false)
        const out = await api.git.push(git.root, !git.upstream)
        showToast(t('workbench.gitSynced'), 'success', {
          detail: out.trim() || undefined,
          durationMs: 2400
        })
      } else if (behind > 0) {
        const out = await api.git.pull(git.root, false)
        showToast(t('workbench.gitPulled', { count: behind }), 'success', {
          detail: out.trim() || undefined,
          durationMs: 2400
        })
      } else if (ahead > 0) {
        const out = await api.git.push(git.root, !git.upstream)
        showToast(t('workbench.gitPushed', { count: ahead }), 'success', {
          detail: out.trim() || undefined,
          durationMs: 2400
        })
      } else {
        const out = await api.git.fetch(git.root)
        showToast(t('workbench.gitFetched'), 'success', {
          detail: out.trim() || undefined,
          durationMs: 2000
        })
      }
      this.actions.onGitMutated?.()
      window.dispatchEvent(new CustomEvent('byndery:git-mutated'))
    } catch (err) {
      showToast(t('workbench.gitSyncFailed'), 'error', { detail: String(err) })
    } finally {
      this.syncing = false
      this.renderSyncButton()
    }
  }

  private renderSyncButton(): void {
    const git = this.lastGit
    const inRepo = !!git?.root && !git?.error
    if (!inRepo) {
      this.syncBtn.hidden = true
      return
    }

    this.syncBtn.hidden = false
    const ahead = git.ahead ?? 0
    const behind = git.behind ?? 0
    const hasDelta = ahead > 0 || behind > 0

    this.syncBtn.classList.toggle('is-spinning', this.syncing)
    this.syncBtn.classList.toggle('has-delta', hasDelta)
    this.syncBtn.disabled = this.syncing

    const parts: string[] = []
    if (behind > 0) parts.push(`↓${behind}`)
    if (ahead > 0) parts.push(`↑${ahead}`)

    this.syncBtn.replaceChildren(svgIcon('rotateCw', 'sb-ic'))
    if (parts.length) {
      this.syncBtn.append(h('span', 'sb-sync', parts.join(' ')))
    }

    const actionHint = this.syncing
      ? t('workbench.gitSyncing')
      : behind > 0 && ahead > 0
        ? t('workbench.gitSyncChanges', { behind, ahead })
        : behind > 0
          ? t('workbench.gitPullIncoming', { count: behind })
          : ahead > 0
            ? t('workbench.gitPushOutgoing', { count: ahead })
            : t('workbench.gitFetchRemote')
    this.syncBtn.title = actionHint
    this.syncBtn.setAttribute('aria-label', actionHint)
  }

  setElevated(activePaneElevated: boolean, processElevated = false, activeIsWsl = false): void {
    this.lastElevated = { activePaneElevated, processElevated, activeIsWsl }
    const show = activePaneElevated || processElevated
    this.adminBtn.hidden = !show
    if (!show) return

    this.adminBtn.classList.toggle('is-standard', !activePaneElevated && processElevated)

    if (activePaneElevated) {
      const isRoot = api.platform !== 'win32' || activeIsWsl
      const label = isRoot ? t('terminal.roleRoot') : t('terminal.roleAdmin')
      this.adminBtn.replaceChildren(svgIcon('shield', 'sb-ic'), h('span', '', label))
      const detail = activeIsWsl
        ? t('workbench.elevatedWslDetail')
        : api.platform === 'win32'
          ? t('workbench.elevatedWinDetail')
          : t('workbench.elevatedUnixDetail')
      this.adminBtn.title = detail
      this.adminBtn.setAttribute('aria-label', detail)
    } else {
      this.adminBtn.replaceChildren(svgIcon('terminal', 'sb-ic'), h('span', '', t('terminal.roleStandard')))
      const detail = t('workbench.elevatedStandardDetail')
      this.adminBtn.title = detail
      this.adminBtn.setAttribute('aria-label', detail)
    }
  }

  setGit(git: GitState | null, changeCount = 0): void {
    this.lastGit = git
    this.lastChangeCount = changeCount

    const inRepo = !!git?.root && !git?.error
    if (!inRepo && changeCount <= 0) {
      this.branchBtn.hidden = true
      this.syncBtn.hidden = true
      this.changesBtn.hidden = true
      return
    }

    if (inRepo) {
      this.branchBtn.hidden = false
      const branchLabel = git.branch
        ? git.branch
        : git.unborn
          ? t('workbench.gitUnbornHead')
          : git.headOid
            ? t('workbench.gitDetachedAt', { oid: git.headOid.slice(0, 7) })
            : t('workbench.gitDetachedHead')

      this.branchBtn.replaceChildren(
        svgIcon('gitBranch', 'sb-ic'),
        h('span', 'sb-label sb-branch-name', branchLabel)
      )

      const opLabel = git.operation ? opBadgeLabel(git.operation) : ''
      if (opLabel) {
        this.branchBtn.append(h('span', 'sb-op-badge', opLabel))
      }

      const tip = opLabel
        ? t('workbench.gitCheckoutBranchOp', { branch: branchLabel, operation: opLabel })
        : t('workbench.gitCheckoutBranch', { branch: branchLabel })
      this.branchBtn.title = tip
      this.branchBtn.setAttribute('aria-label', tip)

      this.renderSyncButton()

      if (changeCount > 0) {
        this.changesBtn.hidden = false
        this.changesBtn.replaceChildren(
          svgIcon('diff', 'sb-ic'),
          h('span', 'sb-count', changeCount > 99 ? '99+' : String(changeCount))
        )
        const changeTip = t('workbench.gitChangedFilesOpen', { count: changeCount })
        this.changesBtn.title = changeTip
        this.changesBtn.setAttribute('aria-label', changeTip)
      } else {
        this.changesBtn.hidden = true
      }
      return
    }

    this.syncBtn.hidden = true
    this.changesBtn.hidden = true
    this.branchBtn.hidden = false
    const label = t('workbench.sessionChangesCount', { count: changeCount })
    this.branchBtn.replaceChildren(svgIcon('diff', 'sb-ic'), h('span', 'sb-label', label))
    this.branchBtn.title = t('workbench.sessionChangesOpen', { count: changeCount })
    this.branchBtn.setAttribute('aria-label', t('workbench.sessionChangesAria', { count: changeCount }))
  }

  setIntegrationStatus(status: IntegrationStatus | null): void {
    this.lastIntegrationStatus = status
    if (!status) {
      this.bridgeBtn.hidden = true
      return
    }

    this.bridgeBtn.hidden = false
    this.bridgeBtn.replaceChildren()
    let label = t('workbench.bridgeOff')
    let title = t('workbench.integrationsDisabled')
    let live = false

    if (status.claudeClients > 0) {
      live = true
      label = status.claudeClients === 1 ? 'Claude' : t('workbench.bridgeClaudeCount', { count: status.claudeClients })
      title = t('workbench.bridgeClaudeActive', {
        port: status.claudeBridgePort ?? '?',
        count: status.claudeClients
      })
    } else if (status.claudeBridgePort || status.mcpServerPort) {
      const parts: string[] = []
      if (status.claudeBridgePort) parts.push(`Claude :${status.claudeBridgePort}`)
      if (status.mcpServerPort) parts.push(`MCP :${status.mcpServerPort}`)
      label = status.claudeBridgePort && status.mcpServerPort ? t('workbench.bridge') : parts[0]
      title = parts.join(' · ')
    }

    this.bridgeBtn.classList.toggle('is-live', live)
    this.bridgeBtn.append(svgIcon('plug', 'sb-ic'), h('span', '', label))
    this.bridgeBtn.title = title
  }

  setPacks(packs: PackStatus[]): void {
    this.lastPacks = packs
    const installed = packs.filter((p) => p.installed)
    const updates = installed.filter((p) => p.updateAvailable).length
    const unhealthy = installed.filter((p) => !p.healthy).length
    this.packsBtn.replaceChildren(svgIcon('extensions', 'sb-ic'))

    let text: string
    if (installed.length === 0) {
      text = t('workbench.extensions')
    } else if (unhealthy > 0) {
      text = t('workbench.packsCountRepair', { count: installed.length })
    } else if (updates > 0) {
      text = t('workbench.packsCountUpdates', { count: installed.length, updates })
    } else {
      text = String(installed.length)
    }
    this.packsBtn.append(h('span', '', text))

    const srParts: string[] = [t('workbench.packsInstalled', { count: installed.length })]
    if (unhealthy > 0) srParts.push(t('workbench.packsNeedRepair', { count: unhealthy }))
    else if (updates > 0) srParts.push(t('workbench.packsUpdatesAvailable', { count: updates }))
    this.packsBtn.setAttribute('aria-label', srParts.join(', '))
    this.packsBtn.title = srParts.join(' · ')
  }

  setEditorVisible(visible: boolean): void {
    this.editorVisible = visible
    this.editorSlot.hidden = !visible
    this.syncFormatButtons()
  }
}
