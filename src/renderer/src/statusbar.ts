import type { GitState, IntegrationStatus } from '../../shared/api'
import type { PackStatus } from '../../shared/packs'
import { api, h } from './bridge'
import { svgIcon } from './icons'

export interface StatusBarActions {
  onOpenAdminMenu?: (anchorEl: HTMLElement) => void
  onOpenChanges: () => void
  onOpenBridgeMenu?: (anchorEl: HTMLElement) => void
  onOpenPacksMenu?: (anchorEl: HTMLElement) => void
  onOpenSettings: (page?: string) => void
}

/**
 * Clean 28px bottom status bar displaying restrained Administrator status (only
 * when elevated), Git branch & change count, agent bridge state, active editor
 * slot, and installed packs summary.
 */
export class StatusBar {
  /** Populated directly by the active Editor Mode (cursor, EOL, word count, etc.). */
  readonly editorSlot: HTMLDivElement

  private adminBtn: HTMLButtonElement
  private branchBtn: HTMLButtonElement
  private bridgeBtn: HTMLButtonElement
  private packsBtn: HTMLButtonElement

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
    this.branchBtn.addEventListener('click', () => this.actions.onOpenChanges())

    this.bridgeBtn = h('button', 'sb-item sb-bridge')
    this.bridgeBtn.type = 'button'
    // Stay hidden until initial integration status hydrates so "Bridge Off" never flashes on boot.
    this.bridgeBtn.hidden = true
    this.bridgeBtn.addEventListener('click', () => {
      if (this.actions.onOpenBridgeMenu) this.actions.onOpenBridgeMenu(this.bridgeBtn)
      else this.actions.onOpenSettings('integrations')
    })

    left.append(this.adminBtn, this.branchBtn, this.bridgeBtn)

    this.editorSlot = h('div', 'sb-editor-slot')
    this.editorSlot.id = 'sb-editor-slot'

    this.packsBtn = h('button', 'sb-item sb-packs')
    this.packsBtn.type = 'button'
    this.packsBtn.addEventListener('click', () => {
      if (this.actions.onOpenPacksMenu) this.actions.onOpenPacksMenu(this.packsBtn)
      else this.actions.onOpenSettings('packs')
    })

    right.append(this.editorSlot, this.packsBtn)
    el.replaceChildren(left, right)

    this.setPacks([])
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
        ? 'Active WSL tab is running as root (click for privilege options)'
        : api.platform === 'win32'
          ? 'Active terminal tab is running as Administrator (click for privilege options)'
          : 'Active terminal tab is running as root (click for privilege options)'
      this.adminBtn.title = detail
      this.adminBtn.setAttribute('aria-label', detail)
    } else {
      this.adminBtn.replaceChildren(svgIcon('terminal', 'sb-ic'), h('span', '', 'Standard'))
      const detail = 'Standard-privilege tab inside an Administrator window (click for privilege options)'
      this.adminBtn.title = detail
      this.adminBtn.setAttribute('aria-label', detail)
    }
  }

  setGit(git: GitState | null, changeCount = 0): void {
    const hasBranch = !!git?.branch
    const isDetachedGit = !hasBranch && !!git?.root
    if (!hasBranch && !isDetachedGit && changeCount <= 0) {
      this.branchBtn.hidden = true
      return
    }

    this.branchBtn.hidden = false
    if (hasBranch || isDetachedGit) {
      const label = hasBranch ? git!.branch! : 'Detached HEAD'
      this.branchBtn.replaceChildren(svgIcon('gitBranch', 'sb-ic'), h('span', 'sb-label sb-branch-name', label))
      const syncParts: string[] = []
      if (git?.ahead) syncParts.push(`↑${git.ahead}`)
      if (git?.behind) syncParts.push(`↓${git.behind}`)
      if (syncParts.length) {
        this.branchBtn.append(h('span', 'sb-sync', syncParts.join(' ')))
      }
      if (changeCount > 0) {
        this.branchBtn.append(h('span', 'sb-count', changeCount > 99 ? '99+' : String(changeCount)))
      }
      const syncDetail = syncParts.length ? ` (${syncParts.join(' ')})` : ''
      const changeDetail = changeCount > 0 ? ` · ${changeCount} changed` : ''
      this.branchBtn.title = hasBranch
        ? `Git branch ${label}${syncDetail}${changeDetail}`
        : `Git detached HEAD${changeDetail}`
      return
    }

    // Non-git folder with active session changes.
    const label = changeCount === 1 ? '1 change' : `${changeCount} changes`
    this.branchBtn.replaceChildren(svgIcon('diff', 'sb-ic'), h('span', 'sb-label', label))
    this.branchBtn.title = `${label} in this session`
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
      label = status.claudeClients === 1 ? 'Claude Connected' : `Claude (${status.claudeClients})`
      title = `Claude IDE Bridge active on :${status.claudeBridgePort ?? '?'} (${status.claudeClients} connected)`
    } else if (status.claudeBridgePort || status.mcpServerPort) {
      const parts: string[] = []
      if (status.claudeBridgePort) parts.push(`Claude :${status.claudeBridgePort}`)
      if (status.mcpServerPort) parts.push(`MCP :${status.mcpServerPort}`)
      label = status.claudeBridgePort && status.mcpServerPort ? 'Bridge Ready' : parts[0]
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
    this.packsBtn.replaceChildren(svgIcon('package', 'sb-ic'))

    let text = installed.length === 0 ? 'Packs' : installed.length === 1 ? '1 pack' : `${installed.length} packs`
    if (unhealthy > 0) text += ' · repair'
    else if (updates > 0) text += ` · ${updates} update${updates === 1 ? '' : 's'}`
    this.packsBtn.append(h('span', '', text))

    const srParts: string[] = [`${installed.length} optional ${installed.length === 1 ? 'pack' : 'packs'} installed`]
    if (unhealthy > 0) srParts.push(`${unhealthy} ${unhealthy === 1 ? 'needs' : 'need'} repair`)
    else if (updates > 0) srParts.push(`${updates} ${updates === 1 ? 'update' : 'updates'} available`)
    this.packsBtn.setAttribute('aria-label', srParts.join(', '))

    const tooltipLines: string[] = []
    if (installed.length > 0) {
      const names = installed.map((p) => p.manifest.name)
      const shown = names.slice(0, 6).join(', ')
      const more = names.length > 6 ? `, +${names.length - 6} more` : ''
      tooltipLines.push(`Installed packs (${installed.length}): ${shown}${more}`)
    } else {
      tooltipLines.push('No optional packs installed')
    }
    if (unhealthy > 0) tooltipLines.push(`${unhealthy} pack${unhealthy === 1 ? '' : 's'} need repair`)
    if (updates > 0) tooltipLines.push(`${updates} update${updates === 1 ? '' : 's'} available`)
    this.packsBtn.title = tooltipLines.join('\n')
  }

  setEditorVisible(visible: boolean): void {
    this.editorSlot.hidden = !visible
  }
}
