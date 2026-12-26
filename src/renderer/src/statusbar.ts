import type { GitOperationState, GitState, IntegrationStatus } from '../../shared/api'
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
}

const OP_BADGE_LABELS: Record<GitOperationState, string> = {
  merging: 'MERGING',
  rebasing: 'REBASING',
  'cherry-picking': 'CHERRY-PICKING',
  reverting: 'REVERTING',
  bisecting: 'BISECTING'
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
  private packsBtn: HTMLButtonElement

  private lastGit: GitState | null = null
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
    this.adminBtn.append(svgIcon('shield', 'sb-ic'), h('span', '', 'Admin'))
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

    this.packsBtn = h('button', 'sb-item sb-packs')
    this.packsBtn.type = 'button'
    this.packsBtn.addEventListener('click', () => {
      if (this.actions.onOpenExtensions) this.actions.onOpenExtensions()
      else if (this.actions.onOpenPacksMenu) this.actions.onOpenPacksMenu(this.packsBtn)
      else this.actions.onOpenSettings('packs')
    })

    right.append(this.editorSlot, this.packsBtn)
    el.replaceChildren(left, right)

    this.setPacks([])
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
        showToast('Synced with remote (pulled & pushed)', 'success', {
          detail: out.trim() || undefined,
          durationMs: 2400
        })
      } else if (behind > 0) {
        const out = await api.git.pull(git.root, false)
        showToast(`Pulled ${behind} commit${behind === 1 ? '' : 's'}`, 'success', {
          detail: out.trim() || undefined,
          durationMs: 2400
        })
      } else if (ahead > 0) {
        const out = await api.git.push(git.root, !git.upstream)
        showToast(`Pushed ${ahead} commit${ahead === 1 ? '' : 's'}`, 'success', {
          detail: out.trim() || undefined,
          durationMs: 2400
        })
      } else {
        const out = await api.git.fetch(git.root)
        showToast('Fetched remote updates', 'success', {
          detail: out.trim() || undefined,
          durationMs: 2000
        })
      }
      this.actions.onGitMutated?.()
      window.dispatchEvent(new CustomEvent('byndery:git-mutated'))
    } catch (err) {
      showToast('Git sync failed', 'error', { detail: String(err) })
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
      ? 'Syncing with remote…'
      : behind > 0 && ahead > 0
        ? `Sync Changes (${behind}↓ ${ahead}↑)`
        : behind > 0
          ? `Pull ${behind} incoming commit${behind === 1 ? '' : 's'}`
          : ahead > 0
            ? `Push ${ahead} outgoing commit${ahead === 1 ? '' : 's'}`
            : 'Fetch from remote'
    this.syncBtn.title = actionHint
    this.syncBtn.setAttribute('aria-label', actionHint)
  }

  setElevated(activePaneElevated: boolean, processElevated = false, activeIsWsl = false): void {
    const show = activePaneElevated || processElevated
    this.adminBtn.hidden = !show
    if (!show) return

    this.adminBtn.classList.toggle('is-standard', !activePaneElevated && processElevated)

    if (activePaneElevated) {
      const isRoot = api.platform !== 'win32' || activeIsWsl
      const label = isRoot ? 'Root' : 'Admin'
      this.adminBtn.replaceChildren(svgIcon('shield', 'sb-ic'), h('span', '', label))
      const detail = activeIsWsl
        ? 'Active WSL tab is running as root'
        : api.platform === 'win32'
          ? 'Active terminal tab is running as Administrator'
          : 'Active terminal tab is running as root'
      this.adminBtn.title = detail
      this.adminBtn.setAttribute('aria-label', detail)
    } else {
      this.adminBtn.replaceChildren(svgIcon('terminal', 'sb-ic'), h('span', '', 'Standard'))
      const detail = 'Standard-privilege tab inside an Administrator window'
      this.adminBtn.title = detail
      this.adminBtn.setAttribute('aria-label', detail)
    }
  }

  setGit(git: GitState | null, changeCount = 0): void {
    this.lastGit = git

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
          ? 'Unborn HEAD'
          : git.headOid
            ? `Detached @${git.headOid.slice(0, 7)}`
            : 'Detached HEAD'

      this.branchBtn.replaceChildren(
        svgIcon('gitBranch', 'sb-ic'),
        h('span', 'sb-label sb-branch-name', branchLabel)
      )

      if (git.operation) {
        this.branchBtn.append(h('span', 'sb-op-badge', OP_BADGE_LABELS[git.operation]))
      }

      const opHint = git.operation ? ` [${OP_BADGE_LABELS[git.operation]}]` : ''
      const tip = `Checkout branch — ${branchLabel}${opHint}`
      this.branchBtn.title = tip
      this.branchBtn.setAttribute('aria-label', tip)

      this.renderSyncButton()

      if (changeCount > 0) {
        this.changesBtn.hidden = false
        this.changesBtn.replaceChildren(
          svgIcon('diff', 'sb-ic'),
          h('span', 'sb-count', changeCount > 99 ? '99+' : String(changeCount))
        )
        const changeTip = `${changeCount} changed file${changeCount === 1 ? '' : 's'} — Open Source Control`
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
    const label = changeCount === 1 ? '1 change' : `${changeCount} changes`
    this.branchBtn.replaceChildren(svgIcon('diff', 'sb-ic'), h('span', 'sb-label', label))
    this.branchBtn.title = `${label} in this session — Open Source Control`
    this.branchBtn.setAttribute('aria-label', `${label} in this session`)
  }

  setIntegrationStatus(status: IntegrationStatus | null): void {
    if (!status) {
      this.bridgeBtn.hidden = true
      return
    }

    this.bridgeBtn.hidden = false
    this.bridgeBtn.replaceChildren()
    let label = 'Bridge Off'
    let title = 'Integrations disabled'
    let live = false

    if (status.claudeClients > 0) {
      live = true
      label = status.claudeClients === 1 ? 'Claude' : `Claude (${status.claudeClients})`
      title = `Claude IDE Bridge active on :${status.claudeBridgePort ?? '?'} (${status.claudeClients} connected)`
    } else if (status.claudeBridgePort || status.mcpServerPort) {
      const parts: string[] = []
      if (status.claudeBridgePort) parts.push(`Claude :${status.claudeBridgePort}`)
      if (status.mcpServerPort) parts.push(`MCP :${status.mcpServerPort}`)
      label = status.claudeBridgePort && status.mcpServerPort ? 'Bridge' : parts[0]
      title = parts.join(' · ')
    }

    this.bridgeBtn.classList.toggle('is-live', live)
    this.bridgeBtn.append(svgIcon('plug', 'sb-ic'), h('span', '', label))
    this.bridgeBtn.title = title
  }

  setPacks(packs: PackStatus[]): void {
    const installed = packs.filter((p) => p.installed)
    const updates = installed.filter((p) => p.updateAvailable).length
    const unhealthy = installed.filter((p) => !p.healthy).length
    this.packsBtn.replaceChildren(svgIcon('extensions', 'sb-ic'))

    let text = installed.length === 0 ? 'Extensions' : `${installed.length}`
    if (unhealthy > 0) text += ' · repair'
    else if (updates > 0) text += ` · ${updates}↑`
    this.packsBtn.append(h('span', '', text))

    const srParts: string[] = [`${installed.length} ${installed.length === 1 ? 'extension' : 'extensions'} installed`]
    if (unhealthy > 0) srParts.push(`${unhealthy} ${unhealthy === 1 ? 'needs' : 'need'} repair`)
    else if (updates > 0) srParts.push(`${updates} ${updates === 1 ? 'update' : 'updates'} available`)
    this.packsBtn.setAttribute('aria-label', srParts.join(', '))
    this.packsBtn.title = srParts.join(' · ')
  }

  setEditorVisible(visible: boolean): void {
    this.editorSlot.hidden = !visible
  }
}
