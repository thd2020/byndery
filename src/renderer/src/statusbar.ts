import type { GitState, IntegrationStatus } from '../../shared/api'
import type { PackStatus } from '../../shared/packs'
import type { LayoutMode, Profile } from '../../shared/settings'
import { h } from './bridge'
import { shellIconFor, svgIcon, type IconName } from './icons'

export interface StatusBarActions {
  onOpenProfileMenu: () => void
  onOpenChanges: () => void
  onOpenSettings: (page?: string) => void
  onChooseLayout: () => void
}

const LAYOUT_LABELS: Record<LayoutMode, { label: string; icon: IconName }> = {
  workspace: { label: 'Workspace', icon: 'layoutWorkspace' },
  terminal: { label: 'Terminal', icon: 'layoutTerminal' },
  reader: { label: 'Reader', icon: 'layoutReader' },
  companion: { label: 'Companion', icon: 'layoutCompanion' }
}

/**
 * Compact 24px commercial bottom status bar showing this window's locked shell
 * profile, git sync state, live Claude IDE / MCP bridge indicator, installed
 * packs count, active Editor Mode status slot, and current layout mode.
 */
export class StatusBar {
  /** Populated directly by the active Editor Mode (cursor, EOL, word count, etc.). */
  readonly editorSlot: HTMLDivElement

  private profileBtn: HTMLButtonElement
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
    this.profileBtn.addEventListener('click', () => this.actions.onOpenProfileMenu())

    this.branchBtn = h('button', 'sb-item sb-branch')
    this.branchBtn.type = 'button'
    this.branchBtn.hidden = true
    this.branchBtn.addEventListener('click', () => this.actions.onOpenChanges())

    this.bridgeBtn = h('button', 'sb-item sb-bridge')
    this.bridgeBtn.type = 'button'
    this.bridgeBtn.addEventListener('click', () => this.actions.onOpenSettings('integrations'))

    left.append(this.profileBtn, this.branchBtn, this.bridgeBtn)

    this.editorSlot = h('div', 'sb-editor-slot')
    this.editorSlot.id = 'sb-editor-slot'

    this.packsBtn = h('button', 'sb-item sb-packs')
    this.packsBtn.type = 'button'
    this.packsBtn.addEventListener('click', () => this.actions.onOpenSettings('packs'))

    this.layoutBtn = h('button', 'sb-item sb-layout')
    this.layoutBtn.type = 'button'
    this.layoutBtn.addEventListener('click', () => this.actions.onChooseLayout())

    right.append(this.editorSlot, this.packsBtn, this.layoutBtn)
    el.replaceChildren(left, right)

    this.setIntegrationStatus(null)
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
    this.profileBtn.append(dot, svgIcon(shellIconFor(profile.shellKind), 'sb-ic'), h('span', '', profile.name))
    this.profileBtn.title = `Window shell: ${profile.name} — Click to open another shell in a new window`
  }

  setGit(git: GitState | null, changeCount = 0): void {
    if (!git?.branch) {
      this.branchBtn.hidden = true
      return
    }
    this.branchBtn.hidden = false
    this.branchBtn.replaceChildren(svgIcon('gitBranch', 'sb-ic'), h('span', 'sb-branch-name', git.branch))
    const syncParts: string[] = []
    if (git.ahead) syncParts.push(`↑${git.ahead}`)
    if (git.behind) syncParts.push(`↓${git.behind}`)
    if (syncParts.length) {
      this.branchBtn.append(h('span', 'sb-sync', syncParts.join(' ')))
    }
    if (changeCount > 0) {
      this.branchBtn.append(h('span', 'sb-count', String(changeCount)))
    }
    const syncDetail = syncParts.length ? ` (${syncParts.join(' ')})` : ''
    this.branchBtn.title = `Git branch ${git.branch}${syncDetail} — Click to review changes`
  }

  setIntegrationStatus(status: IntegrationStatus | null): void {
    this.bridgeBtn.replaceChildren()
    const dot = h('span', 'sb-dot')
    let label = 'Agent Bridge'
    let title = 'Integrations & Agents — Click to configure'

    if (status && status.claudeClients > 0) {
      dot.classList.add('live')
      label = status.claudeClients === 1 ? 'Claude Connected' : `Claude (${status.claudeClients})`
      title = `Claude IDE Bridge active on :${status.claudeBridgePort ?? '?'} (${status.claudeClients} client connected)`
    } else if (status && (status.claudeBridgePort || status.mcpServerPort)) {
      dot.classList.add('ready')
      const parts: string[] = []
      if (status.claudeBridgePort) parts.push(`Claude :${status.claudeBridgePort}`)
      if (status.mcpServerPort) parts.push(`MCP :${status.mcpServerPort}`)
      label = status.claudeBridgePort && status.mcpServerPort ? 'Bridge Ready' : parts[0]
      title = `${parts.join(' · ')} — Click to open Integrations & Agents`
    } else {
      dot.classList.add('off')
      label = 'Bridge Off'
      title = 'Claude IDE & MCP bridges disabled — Click to enable in Settings'
    }

    this.bridgeBtn.append(dot, svgIcon('plug', 'sb-ic'), h('span', '', label))
    this.bridgeBtn.title = title
  }

  setPacks(packs: PackStatus[]): void {
    const installed = packs.filter((p) => p.installed)
    const updates = installed.filter((p) => p.updateAvailable).length
    this.packsBtn.replaceChildren(svgIcon('package', 'sb-ic'))
    const text = installed.length === 1 ? '1 pack' : `${installed.length} packs`
    this.packsBtn.append(h('span', '', text))
    if (updates > 0) {
      const dot = h('span', 'sb-dot warn')
      this.packsBtn.append(dot)
      this.packsBtn.title = `${installed.length} optional packs installed (${updates} update available) — Click to manage`
    } else {
      this.packsBtn.title = `${installed.length} optional packs installed — Click to browse Optional Packs`
    }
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
