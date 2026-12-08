import type { GitState, IntegrationStatus } from '../../shared/api'
import type { PackStatus } from '../../shared/packs'
import type { LayoutMode, Profile } from '../../shared/settings'
import { h } from './bridge'
import { profileIconFor, svgIcon, type IconName } from './icons'

export interface StatusBarActions {
  onOpenProfileMenu: (anchorEl: HTMLElement) => void
  onOpenAdminMenu?: (anchorEl: HTMLElement) => void
  onOpenChanges: () => void
  onOpenBridgeMenu?: (anchorEl: HTMLElement) => void
  onOpenPacksMenu?: (anchorEl: HTMLElement) => void
  onOpenSettings: (page?: string) => void
  onChooseLayout: (anchorEl: HTMLElement) => void
}

const LAYOUT_LABELS: Record<LayoutMode, { label: string; icon: IconName }> = {
  workspace: { label: 'Workspace', icon: 'layoutWorkspace' },
  terminal: { label: 'Terminal', icon: 'layoutTerminal' },
  reader: { label: 'Reader', icon: 'layoutReader' },
  companion: { label: 'Companion', icon: 'layoutCompanion' }
}

/**
 * Compact 24px commercial bottom status bar showing this window's locked shell
 * profile, elevated Admin indicator, git/session changes state, live Claude IDE /
 * MCP bridge menu, installed packs menu, active Editor Mode status slot, and
 * current layout mode.
 */
export class StatusBar {
  /** Populated directly by the active Editor Mode (cursor, EOL, word count, etc.). */
  readonly editorSlot: HTMLDivElement

  private profileBtn: HTMLButtonElement
  private adminBtn: HTMLButtonElement
  private branchBtn: HTMLButtonElement
  private bridgeBtn: HTMLButtonElement
  private packsBtn: HTMLButtonElement
  private layoutBtn: HTMLButtonElement

  constructor(
    el: HTMLElement,
    private actions: StatusBarActions
  ) {
    const left = h('div', 'sb-group sb-left')
    const right = h('div', 'sb-group sb-right')

    this.profileBtn = h('button', 'sb-item sb-profile')
    this.profileBtn.type = 'button'
    this.profileBtn.addEventListener('click', () => this.actions.onOpenProfileMenu(this.profileBtn))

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

    left.append(this.profileBtn, this.adminBtn, this.branchBtn, this.bridgeBtn)

    this.editorSlot = h('div', 'sb-editor-slot')
    this.editorSlot.id = 'sb-editor-slot'

    this.packsBtn = h('button', 'sb-item sb-packs')
    this.packsBtn.type = 'button'
    this.packsBtn.addEventListener('click', () => {
      if (this.actions.onOpenPacksMenu) this.actions.onOpenPacksMenu(this.packsBtn)
      else this.actions.onOpenSettings('packs')
    })

    this.layoutBtn = h('button', 'sb-item sb-layout')
    this.layoutBtn.type = 'button'
    this.layoutBtn.addEventListener('click', () => this.actions.onChooseLayout(this.layoutBtn))

    right.append(this.editorSlot, this.packsBtn, this.layoutBtn)
    el.replaceChildren(left, right)

    this.setPacks([])
    this.setLayout('workspace')
  }

  setProfile(profile: Profile | null): void {
    this.profileBtn.replaceChildren()
    if (!profile) {
      this.profileBtn.hidden = true
      return
    }
    this.profileBtn.hidden = false
    const dot = h('span', 'sb-dot')
    dot.style.background = profile.accent || 'var(--accent)'
    this.profileBtn.append(dot, svgIcon(profileIconFor(profile), 'sb-ic'), h('span', 'sb-label', profile.name))
    this.profileBtn.title = `Window shell: ${profile.name} — Click for shell profile options`
  }

  setElevated(activePaneElevated: boolean, processElevated = false): void {
    const elevated = activePaneElevated || processElevated
    this.adminBtn.hidden = !elevated
    if (!elevated) return
    this.adminBtn.title = processElevated
      ? 'Running as Administrator (elevated window) — Click for Admin terminal options'
      : 'Active terminal pane is running as Administrator — Click for Admin terminal options'
    this.adminBtn.setAttribute(
      'aria-label',
      processElevated ? 'Administrator window' : 'Active terminal running as Administrator'
    )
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
        ? `Git branch ${label}${syncDetail}${changeDetail} — Click to review changes`
        : `Git detached HEAD${changeDetail} — Click to review changes`
      return
    }

    // Non-git folder with active session/agent changes.
    const label = changeCount === 1 ? '1 change' : `${changeCount} changes`
    this.branchBtn.replaceChildren(svgIcon('diff', 'sb-ic'), h('span', 'sb-label', label))
    this.branchBtn.title = `${label} tracked in this session — Click to review changes`
  }

  setIntegrationStatus(status: IntegrationStatus | null): void {
    if (!status) {
      this.bridgeBtn.hidden = true
      return
    }

    this.bridgeBtn.hidden = false
    this.bridgeBtn.replaceChildren()
    const dot = h('span', 'sb-dot')
    let label = 'Agent Bridge'
    let title = 'Integrations & Agents — Click for quick controls'

    if (status.claudeClients > 0) {
      dot.classList.add('live')
      label = status.claudeClients === 1 ? 'Claude Connected' : `Claude (${status.claudeClients})`
      title = `Claude IDE Bridge active on :${status.claudeBridgePort ?? '?'} (${status.claudeClients} client connected) — Click for options`
    } else if (status.claudeBridgePort || status.mcpServerPort) {
      dot.classList.add('ready')
      const parts: string[] = []
      if (status.claudeBridgePort) parts.push(`Claude :${status.claudeBridgePort}`)
      if (status.mcpServerPort) parts.push(`MCP :${status.mcpServerPort}`)
      label = status.claudeBridgePort && status.mcpServerPort ? 'Bridge Ready' : parts[0]
      title = `${parts.join(' · ')} — Click for quick toggles & snippets`
    } else {
      dot.classList.add('off')
      label = 'Bridge Off'
      title = 'Claude IDE & MCP bridges disabled — Click to enable'
    }

    this.bridgeBtn.append(dot, svgIcon('plug', 'sb-ic'), h('span', '', label))
    this.bridgeBtn.title = title
  }

  setPacks(packs: PackStatus[]): void {
    const installed = packs.filter((p) => p.installed)
    const updates = installed.filter((p) => p.updateAvailable).length
    const unhealthy = installed.filter((p) => !p.healthy).length
    this.packsBtn.replaceChildren(svgIcon('package', 'sb-ic'))
    const text = installed.length === 1 ? '1 pack' : `${installed.length} packs`
    this.packsBtn.append(h('span', '', text))

    const srParts: string[] = [`${installed.length} optional ${installed.length === 1 ? 'pack' : 'packs'} installed`]
    if (unhealthy > 0) {
      this.packsBtn.append(h('span', 'sb-dot danger'))
      srParts.push(`${unhealthy} ${unhealthy === 1 ? 'needs' : 'need'} repair`)
    } else if (updates > 0) {
      this.packsBtn.append(h('span', 'sb-dot warn'))
      srParts.push(`${updates} ${updates === 1 ? 'update' : 'updates'} available`)
    }
    this.packsBtn.append(h('span', 'sr-only', ` (${srParts.join(', ')})`))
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
    tooltipLines.push('Click to inspect installed packs or manage Optional Packs')
    this.packsBtn.title = tooltipLines.join('\n')
  }

  setLayout(mode: LayoutMode): void {
    const meta = LAYOUT_LABELS[mode]
    this.layoutBtn.replaceChildren(svgIcon(meta.icon, 'sb-ic'), h('span', '', meta.label))
    this.layoutBtn.title = `Layout: ${meta.label} — Click to switch layout mode`
  }

  setEditorVisible(visible: boolean): void {
    this.editorSlot.hidden = !visible
  }
}
