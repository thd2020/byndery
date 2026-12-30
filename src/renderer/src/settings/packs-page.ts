import type { LspServerStatus } from '../../../shared/api'
import { formatByteSize, formatRelativeTime, isValidTimestamp } from '../../../shared/history'
import type {
  MirrorProbeResult,
  PackArtifact,
  PackKind,
  PackManifest,
  PackProgressEvent,
  PackRelatedSetting,
  PackStatus
} from '../../../shared/packs'
import type { Profile, SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon, type IconName } from '../icons'
import { toOsPath } from '../pathbar'
import { showToast } from '../toast'

// ============================================================================
// Shared Visual Identity for Extensions Sidebar & Detail Page
// ============================================================================

export interface ExtensionBadgeSpec {
  tone: string
  monogram?: string
  icon?: IconName
  fontFamily?: string
  categoryLabel: string
}

const PACK_BADGE_MAP: Record<string, ExtensionBadgeSpec> = {
  'lang-typescript': { tone: '#3178c6', monogram: 'TS', categoryLabel: 'Language Intelligence' },
  'lang-python': { tone: '#3b82b6', monogram: 'Py', categoryLabel: 'Language Intelligence' },
  'lang-rust': { tone: '#d46a43', monogram: 'Rs', categoryLabel: 'Language Intelligence' },
  'lang-go': { tone: '#00a8c6', monogram: 'Go', categoryLabel: 'Language Intelligence' },
  'lang-cpp': { tone: '#5c7cfa', monogram: 'C++', categoryLabel: 'Language Intelligence' },
  'lang-systems-infra': { tone: '#d9822b', icon: 'code', categoryLabel: 'Syntax Grammars' },
  'lang-domain-dsl': { tone: '#2aa198', icon: 'code', categoryLabel: 'Syntax Grammars' },
  'office-univer-sheets': { tone: '#1f8b5c', icon: 'fileSheet', categoryLabel: 'Office Spreadsheets' },
  'office-umo-editor': { tone: '#2d72d2', icon: 'fileDoc', categoryLabel: 'Office Documents' },
  'office-pptist': { tone: '#d15a3a', icon: 'fileSlide', categoryLabel: 'Office Presentations' },
  'office-onlyoffice': { tone: '#c95c2d', icon: 'layers', categoryLabel: 'Office Suite' },
  'msys2-zsh': { tone: '#2d9d78', icon: 'shellZsh', categoryLabel: 'Shell Environment' },
  clink: { tone: '#5b8def', icon: 'shellCmd', categoryLabel: 'Shell Environment' },
  'zsh-powerlevel10k': { tone: '#c9932e', icon: 'sparkle', categoryLabel: 'Prompt & Shell UX' },
  starship: { tone: '#d95b7a', icon: 'sparkle', categoryLabel: 'Prompt & Shell UX' },
  'nerd-symbols': { tone: '#6b859e', monogram: 'NF', categoryLabel: 'Symbol Font' },
  'jetbrains-mono-nf': {
    tone: '#2e8b99',
    monogram: 'Aa',
    fontFamily: 'JetBrainsMono Nerd Font Mono',
    categoryLabel: 'Programming Font'
  },
  'maple-mono-nf-cn': {
    tone: '#c97142',
    monogram: 'Aa',
    fontFamily: 'Maple Mono NF CN',
    categoryLabel: 'CJK Monospace Font'
  },
  'cli-essentials': { tone: '#3e9266', icon: 'terminal', categoryLabel: 'CLI Utilities' }
}

export function extensionBadgeSpec(manifest: PackManifest): ExtensionBadgeSpec {
  const exact = PACK_BADGE_MAP[manifest.id]
  if (exact) return exact

  const idLow = manifest.id.toLowerCase()
  if (manifest.kind === 'office-editor') {
    const fam = manifest.provides.editorEngine?.family
    if (fam === 'workbook') return { tone: '#1f8b5c', icon: 'fileSheet', categoryLabel: 'Office Spreadsheets' }
    if (fam === 'document') return { tone: '#2d72d2', icon: 'fileDoc', categoryLabel: 'Office Documents' }
    if (fam === 'presentation') return { tone: '#d15a3a', icon: 'fileSlide', categoryLabel: 'Office Presentations' }
    if (fam === 'suite') return { tone: '#c95c2d', icon: 'layers', categoryLabel: 'Office Suite' }
    return { tone: '#2d72d2', icon: 'fileDoc', categoryLabel: 'Office Editor' }
  }
  if (manifest.kind === 'font') {
    return {
      tone: '#6b859e',
      monogram: 'Aa',
      fontFamily: manifest.provides.fonts?.[0]?.family,
      categoryLabel: 'Font Family'
    }
  }
  if (manifest.kind === 'shell-env') {
    return {
      tone: '#2d9d78',
      icon: idLow.includes('zsh') ? 'shellZsh' : idLow.includes('cmd') ? 'shellCmd' : 'terminal',
      categoryLabel: 'Shell Environment'
    }
  }
  if (manifest.kind === 'prompt') {
    return { tone: '#c9932e', icon: 'sparkle', categoryLabel: 'Prompt Engine' }
  }
  if (manifest.kind === 'cli-tools') {
    return { tone: '#3e9266', icon: 'terminal', categoryLabel: 'CLI Utilities' }
  }
  if (manifest.kind === 'theme-bundle') {
    return { tone: '#b87a3d', icon: 'palette', categoryLabel: 'Color Theme Bundle' }
  }
  return { tone: '#3b82c4', icon: 'code', categoryLabel: 'Language Support' }
}

export function renderExtensionEmblem(
  manifest: PackManifest,
  opts: { size: 'sm' | 'lg'; installed?: boolean; statusDot?: 'ok' | 'warn' | null }
): HTMLElement {
  const spec = extensionBadgeSpec(manifest)
  const box = h('div', `by-ext-emblem is-${opts.size}`)
  box.style.setProperty('--ext-tone', spec.tone)

  if (spec.monogram) {
    const mono = h('span', `by-ext-monogram${spec.monogram.length >= 3 ? ' is-compact' : ''}`, spec.monogram)
    if (spec.fontFamily && opts.installed) {
      mono.style.fontFamily = `"${spec.fontFamily}", var(--font-mono)`
    }
    box.append(mono)
  } else {
    box.append(svgIcon(spec.icon ?? 'code', 'ic'))
  }

  if (opts.statusDot) {
    const dot = h('span', `by-ext-status-dot is-${opts.statusDot}`)
    dot.setAttribute('aria-hidden', 'true')
    box.append(dot)
  }

  return box
}

// ============================================================================
// Extension Detail Editor (`byndery://extension/<packId>`)
// VS Code-grade Formal Specification Architecture:
//   1. Formal Header Band (56x56 emblem + Title / Version / Identifier / Provenance / Actions)
//   2. Full-Width Underline Tab Strip (Details | Feature Contributions | Runtime Status)
//   3. Two-Column Split Body (minmax(0, 1fr) + 236px Right Metadata Rail)
// ============================================================================

export interface ExtensionDetailCallbacks {
  packId: string
  getState: () => SettingsState
  onTitleResolved?: (displayName: string) => void
  onOpenSettingsSection?: (section: string) => void
  onOpenSchemes?: () => void
  onOpenNewWindow?: (profileId: string) => void
  onPacksChanged?: () => void
}

type DetailTab = 'details' | 'features' | 'runtime'

interface VerificationRecord {
  ok: boolean
  summary: string
  timestamp: number
}

interface LspStatePair {
  spec: NonNullable<PackManifest['provides']['lsp']>[number]
  live: LspServerStatus | undefined
}

export class ExtensionDetailView {
  readonly el = h('div', 'vs-ext-tab by-ext-tab')

  private status: PackStatus | null = null
  private lspStatuses: LspServerStatus[] = []
  private job: PackProgressEvent | null = null
  private activeTab: DetailTab = 'details'
  private canceling = false
  private verifying = false
  private lastVerification: VerificationRecord | null = null
  private errorMsg: string | null = null
  private diagDrawerOpen = false
  private mirrorProbeResult: string | null = null
  private mirrorProbing = false
  private unsubPacks: (() => void) | null = null

  constructor(private readonly cb: ExtensionDetailCallbacks) {
    this.el.append(h('div', 'vs-ext-loading', 'Loading extension details…'))
    this.unsubPacks = api.packs.onChanged(() => {
      if (!this.job) void this.load()
    })
    void this.load()
  }

  dispose(): void {
    this.unsubPacks?.()
    this.unsubPacks = null
  }

  async load(): Promise<void> {
    try {
      const [packs, lsps] = await Promise.all([
        api.packs.list(),
        api.lsp.statuses().catch(() => [] as LspServerStatus[])
      ])
      this.lspStatuses = lsps
      this.status = packs.find((p) => p.manifest.id === this.cb.packId) ?? null
      if (this.status) {
        this.cb.onTitleResolved?.(this.status.manifest.name)
      }
      this.render()
    } catch (err) {
      this.el.replaceChildren(h('div', 'vs-ext-loading', `Could not load extension: ${String(err)}`))
    }
  }

  sync(): void {
    if (this.status) this.render()
  }

  private openSettingsTarget(section: string, query?: string): void {
    const target = query ? `${section}?q=${encodeURIComponent(query)}` : section
    if (this.cb.onOpenSettingsSection) {
      this.cb.onOpenSettingsSection(target)
    } else {
      window.dispatchEvent(new CustomEvent('byndery:open-settings', { detail: { page: target } }))
    }
  }

  private getPackLspStates(status: PackStatus): LspStatePair[] {
    const specs = status.manifest.provides.lsp ?? []
    return specs.map((spec) => ({
      spec,
      live:
        this.lspStatuses.find((s) => s.packId === status.manifest.id && s.command === spec.command) ??
        this.lspStatuses.find((s) => s.command === spec.command)
    }))
  }

  private switchTab(next: DetailTab, focusSelector?: string): void {
    if (this.activeTab !== next) {
      this.activeTab = next
      this.render()
    }
    if (focusSelector) {
      requestAnimationFrame(() => {
        const target = this.el.querySelector(focusSelector)
        if (target instanceof HTMLElement) {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }
      })
    }
  }

  private render(): void {
    this.el.replaceChildren()
    const status = this.status
    if (!status) {
      this.el.append(h('div', 'vs-ext-loading', `Extension "${this.cb.packId}" was not found in the catalog.`))
      return
    }

    const st = this.cb.getState()
    const lspStates = this.getPackLspStates(status)
    const hasMissingLsp = status.installed && lspStates.length > 0 && lspStates.some((l) => !l.live?.available)
    const busy = this.job !== null && !['done', 'error', 'cancelled'].includes(this.job.stage)

    const shell = h('div', 'by-ext-shell')
    shell.append(
      this.buildHeaderBand(status, st, hasMissingLsp, busy),
      this.buildTabBar(status, hasMissingLsp),
      this.buildSplitBody(status, st, lspStates, hasMissingLsp, busy)
    )
    this.el.append(shell)
  }

  // ── 1. Formal Header Band ────────────────────────────────────────────────

  private buildHeaderBand(
    status: PackStatus,
    st: SettingsState,
    hasMissingLsp: boolean,
    busy: boolean
  ): HTMLElement {
    const m = status.manifest
    const identifier = formatExtensionIdentifier(m)
    const publisher = m.publisher?.trim() || (m.official ? 'Byndery' : 'Third-Party')
    const versionStr = `v${status.installedVersion || m.version}`

    const header = h('header', 'by-ext-header')
    const emblem = renderExtensionEmblem(m, {
      size: 'lg',
      installed: status.installed,
      statusDot: status.installed ? (!status.healthy || status.updateAvailable || hasMissingLsp ? 'warn' : 'ok') : null
    })

    const identity = h('div', 'by-ext-identity')

    // Line 1: Title + mono version + formal mono identifier
    const titleLine = h('div', 'by-ext-title-line')
    titleLine.append(h('h1', 'by-ext-title', m.name), h('code', 'by-ext-version', versionStr))

    const idBtn = h('button', 'by-ext-id-btn')
    idBtn.type = 'button'
    idBtn.title = `Copy extension identifier: ${identifier}`
    idBtn.append(h('code', 'by-ext-id-code', identifier), svgIcon('copy', 'ic by-ext-id-copy'))
    idBtn.addEventListener('click', () => {
      api.clipboard.write(identifier)
      showToast(`Copied identifier ${identifier}`, 'info', { durationMs: 1400 })
    })
    titleLine.append(idBtn)

    // Line 2: Publisher · License SPDX · Category · Status indicator
    const provenance = h('div', 'by-ext-provenance')

    const pubEl = h('span', 'by-ext-prov-pub')
    if (m.official) pubEl.append(svgIcon('verified', 'ic by-ext-verified-ic'))
    pubEl.append(h('span', '', publisher))
    provenance.append(pubEl)

    if (m.license?.trim()) {
      provenance.append(
        h('span', 'by-ext-sep', '·'),
        h('code', 'by-ext-prov-spdx', m.license.trim())
      )
    }

    provenance.append(
      h('span', 'by-ext-sep', '·'),
      h('span', 'by-ext-prov-cat', shortCategoryLabel(m.kind))
    )

    const stateInfo = resolveStatusIndicator(status, hasMissingLsp)
    const stateEl = h('span', `by-ext-status-inline is-${stateInfo.tone}`)
    const stateDot = h('span', 'by-ext-status-indicator-dot')
    stateDot.setAttribute('aria-hidden', 'true')
    stateEl.append(stateDot, h('span', '', stateInfo.label))
    provenance.append(h('span', 'by-ext-sep', '·'), stateEl)

    // Line 3: Concise 1-sentence technical summary
    const summary = h('p', 'by-ext-summary', m.summary.trim())

    // Line 4: Crisp 28px Fluent Action Bar
    const actions = h('div', 'by-ext-actions')
    const primarySetting = resolvePrimarySetting(m)

    if (!status.installed) {
      const installBtn = h(
        'button',
        'by-ext-btn is-primary',
        status.supported ? 'Install' : 'Unsupported OS'
      )
      installBtn.type = 'button'
      installBtn.disabled = !status.supported || busy
      installBtn.addEventListener('click', () => void this.runInstallOrRepair(false))
      actions.append(installBtn)

      if (primarySetting) {
        const cfgBtn = h('button', 'by-ext-btn')
        cfgBtn.type = 'button'
        cfgBtn.append(svgIcon('sliders', 'ic'), h('span', '', 'Extension Settings'))
        cfgBtn.addEventListener('click', () => this.openSettingsTarget(primarySetting.section, primarySetting.query))
        actions.append(cfgBtn)
      }

      if (!m.official) {
        const rmBtn = h('button', 'by-ext-btn is-danger', 'Remove')
        rmBtn.type = 'button'
        rmBtn.disabled = busy
        rmBtn.addEventListener('click', () => void this.removeCustom())
        actions.append(rmBtn)
      }
    } else {
      if (status.updateAvailable) {
        const upBtn = h('button', 'by-ext-btn is-primary', `Update (v${m.version})`)
        upBtn.type = 'button'
        upBtn.disabled = busy
        upBtn.addEventListener('click', () => void this.runInstallOrRepair(false))
        actions.append(upBtn)
      } else if (!status.healthy) {
        const repBtn = h('button', 'by-ext-btn is-warn', 'Repair')
        repBtn.type = 'button'
        repBtn.disabled = busy
        repBtn.addEventListener('click', () => void this.runInstallOrRepair(true))
        actions.append(repBtn)
      } else {
        this.appendQuickPrimaryButton(actions, status, st)
      }

      const unBtn = h('button', 'by-ext-btn is-danger', 'Uninstall')
      unBtn.type = 'button'
      unBtn.disabled = busy
      unBtn.addEventListener('click', () => void this.uninstall())
      actions.append(unBtn)

      if (status.healthy && !status.updateAvailable) {
        const reBtn = h('button', 'by-ext-btn', 'Reinstall')
        reBtn.type = 'button'
        reBtn.disabled = busy
        reBtn.addEventListener('click', () => void this.runInstallOrRepair(true))
        actions.append(reBtn)
      }

      if (status.installPath) {
        const openBtn = h('button', 'by-ext-btn')
        openBtn.type = 'button'
        openBtn.title = toOsPath(status.installPath)
        openBtn.append(svgIcon('folderOpen', 'ic'), h('span', '', 'Open Folder'))
        openBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))
        actions.append(openBtn)
      }

      if (primarySetting) {
        const cfgBtn = h('button', 'by-ext-btn')
        cfgBtn.type = 'button'
        cfgBtn.append(svgIcon('sliders', 'ic'), h('span', '', 'Extension Settings'))
        cfgBtn.addEventListener('click', () => this.openSettingsTarget(primarySetting.section, primarySetting.query))
        actions.append(cfgBtn)
      }

      const verifyBtn = h('button', 'by-ext-btn')
      verifyBtn.type = 'button'
      verifyBtn.disabled = busy || this.verifying
      verifyBtn.append(svgIcon('shield', 'ic'), h('span', '', this.verifying ? 'Verifying…' : 'Verify Integrity'))
      verifyBtn.addEventListener('click', () => void this.verifyIntegrity())
      actions.append(verifyBtn)
    }

    identity.append(titleLine, provenance, summary, actions)

    // Progress Bar when installing / repairing
    if (busy && this.job) {
      const pct = Math.max(0, Math.min(100, Math.round((this.job.fraction || 0) * 100)))
      const progBox = h('div', 'by-ext-progress')
      const top = h('div', 'by-ext-progress-top')
      const bytesBit =
        this.job.bytesDownloaded && this.job.bytesTotal
          ? ` (${formatByteSize(this.job.bytesDownloaded)} / ${formatByteSize(this.job.bytesTotal)})`
          : ''
      const stageLabel = this.job.stage.charAt(0).toUpperCase() + this.job.stage.slice(1)
      top.append(
        h('span', '', `${stageLabel} · ${pct}%${bytesBit}${this.job.message ? ` — ${this.job.message}` : ''}`)
      )
      const cancelBtn = h('button', 'vs-btn vs-btn-xs', this.canceling ? 'Canceling…' : 'Cancel')
      cancelBtn.type = 'button'
      cancelBtn.disabled = this.canceling
      cancelBtn.addEventListener('click', () => {
        this.canceling = true
        void api.packs.cancel(m.id)
        this.render()
      })
      top.append(cancelBtn)
      const track = h('div', 'vs-progress-track')
      const fill = h('div', 'vs-progress-fill')
      fill.style.width = `${pct}%`
      track.append(fill)
      progBox.append(top, track)
      identity.append(progBox)
    }

    if (this.lastVerification && !busy) {
      const v = this.lastVerification
      const bar = h('div', `by-ext-verify-note ${v.ok ? 'is-ok' : 'is-warn'}`)
      bar.append(
        svgIcon(v.ok ? 'check' : 'warning', 'ic'),
        h('span', '', v.summary),
        h('code', 'by-ext-verify-time', formatClockTime(v.timestamp))
      )
      identity.append(bar)
    }

    if (this.errorMsg) {
      const errEl = h('div', 'vs-ext-callout warn')
      errEl.append(svgIcon('warning', 'ic'), h('span', '', this.errorMsg))
      identity.append(errEl)
    }

    header.append(emblem, identity)
    return header
  }

  // ── 2. Strict Full-Width Underline Tab Strip ─────────────────────────────

  private buildTabBar(status: PackStatus, hasMissingLsp: boolean): HTMLElement {
    const m = status.manifest
    const contribCount = countFeatureContributions(m)
    const runtimeAttention = status.installed && (!status.healthy || status.missing.length > 0 || hasMissingLsp)

    const nav = h('nav', 'by-ext-tabs')
    nav.setAttribute('role', 'tablist')
    nav.setAttribute('aria-label', 'Extension detail views')

    const tabs: { id: DetailTab; label: string; count?: number; warnDot?: boolean }[] = [
      { id: 'details', label: 'Details' },
      { id: 'features', label: 'Feature Contributions', count: contribCount },
      { id: 'runtime', label: 'Runtime Status', warnDot: runtimeAttention }
    ]

    for (const def of tabs) {
      const active = this.activeTab === def.id
      const btn = h('button', `by-ext-tab-btn${active ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.setAttribute('role', 'tab')
      btn.setAttribute('aria-selected', String(active))
      btn.tabIndex = active ? 0 : -1
      btn.append(h('span', '', def.label))
      if (typeof def.count === 'number' && def.count > 0) {
        btn.append(h('span', 'by-ext-tab-count', String(def.count)))
      }
      if (def.warnDot) {
        const dot = h('span', 'by-ext-tab-dot')
        dot.setAttribute('aria-hidden', 'true')
        btn.append(dot)
      }
      btn.addEventListener('click', () => this.switchTab(def.id))
      btn.addEventListener('keydown', (e) => {
        const idx = tabs.findIndex((t) => t.id === def.id)
        let targetIdx = -1
        if (e.key === 'ArrowRight') targetIdx = (idx + 1) % tabs.length
        else if (e.key === 'ArrowLeft') targetIdx = (idx - 1 + tabs.length) % tabs.length
        else if (e.key === 'Home') targetIdx = 0
        else if (e.key === 'End') targetIdx = tabs.length - 1
        if (targetIdx >= 0) {
          e.preventDefault()
          this.switchTab(tabs[targetIdx].id)
          const nextBtn = this.el.querySelectorAll<HTMLButtonElement>('.by-ext-tab-btn')[targetIdx]
          nextBtn?.focus()
        }
      })
      nav.append(btn)
    }

    return nav
  }

  // ── 3. Two-Column Split Body (`minmax(0, 1fr) 236px`) ────────────────────

  private buildSplitBody(
    status: PackStatus,
    st: SettingsState,
    lspStates: LspStatePair[],
    hasMissingLsp: boolean,
    busy: boolean
  ): HTMLElement {
    const split = h('div', 'by-ext-split')

    const main = h('main', 'by-ext-main')
    main.setAttribute('role', 'tabpanel')

    if (this.activeTab === 'details') {
      this.renderDetailsTab(main, status, lspStates, hasMissingLsp)
    } else if (this.activeTab === 'features') {
      this.renderFeatureContributionsTab(main, status)
    } else {
      this.renderRuntimeStatusTab(main, status, st, lspStates, busy)
    }

    const rail = this.buildMetadataRail(status, hasMissingLsp)
    split.append(main, rail)
    return split
  }

  // ── Tab 1: Details (Formal Specification Document) ───────────────────────

  private renderDetailsTab(
    main: HTMLElement,
    status: PackStatus,
    lspStates: LspStatePair[],
    hasMissingLsp: boolean
  ): void {
    const m = status.manifest

    // 1. Technical Overview
    const overviewSec = h('section', 'by-ext-sec')
    overviewSec.append(h('h2', 'by-ext-h2', 'Technical Overview'))

    const descText = m.description?.trim() || m.summary.trim()
    if (descText) {
      const p = h('p', 'by-ext-prose')
      p.append(renderInlineCode(descText))
      overviewSec.append(p)
    }

    if (m.highlights?.length) {
      const ul = h('ul', 'by-ext-spec-list')
      for (const item of m.highlights) {
        const li = h('li')
        li.append(renderInlineCode(item))
        ul.append(li)
      }
      overviewSec.append(ul)
    }

    if (hasMissingLsp) {
      const missingCmds = lspStates
        .filter((l) => !l.live?.available)
        .map((l) => l.spec.command)
      const note = h('div', 'by-ext-inline-notice is-warn')
      note.append(svgIcon('warning', 'ic'))
      const copy = h('span', 'by-ext-inline-notice-text')
      copy.append(
        document.createTextNode('External language server not found on PATH: '),
        h('code', 'by-ext-inline-code', missingCmds.join(', ')),
        document.createTextNode('.')
      )
      const jumpBtn = h('button', 'by-ext-text-link', 'Configure in Runtime Status')
      jumpBtn.type = 'button'
      jumpBtn.addEventListener('click', () => this.switchTab('runtime'))
      note.append(copy, jumpBtn)
      overviewSec.append(note)
    }

    main.append(overviewSec)

    // 2. Supported File Formats & Capabilities Specification Table
    const formatSpec = buildCapabilitiesSpecTable(m, status)
    if (formatSpec) {
      const capSec = h('section', 'by-ext-sec')
      capSec.append(h('h2', 'by-ext-h2', formatSpec.heading), formatSpec.table)
      main.append(capSec)
    }

    // Font Typeface Specimen (strict bordered technical sample for font packs)
    if (m.kind === 'font' && m.provides.fonts?.length) {
      main.append(this.buildFontSpecimenSection(status))
    }

    // 3. Offline & Security Model
    const secModel = h('section', 'by-ext-sec')
    secModel.append(h('h2', 'by-ext-h2', 'Offline & Security Model'))
    const { artifacts } = selectPlatformArtifacts(m)
    const primarySha = artifacts.find((a) => a.sha256 && a.sha256.length >= 32)?.sha256 ?? ''
    const secRows: [string, HTMLElement | string][] = [
      ['Execution model', describeExecutionModel(m)],
      ['Network policy', describeNetworkPolicy(m)],
      ['Integrity verification', buildChecksumValueCell(m, primarySha)],
      ['Isolation scope', describeIsolationScope(m)]
    ]
    secModel.append(buildKvTable(secRows))
    main.append(secModel)

    // 4. Operational Reference (tabular rendering of usageTips, zero marketing cards)
    if (m.usageTips?.length) {
      const refSec = h('section', 'by-ext-sec')
      refSec.append(h('h2', 'by-ext-h2', 'Operational Reference'))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Topic'), h('th', '', 'Specification'), h('th', '', 'Trigger / Settings'))
      thead.append(htr)
      const tbody = h('tbody')
      for (const tip of m.usageTips) {
        const tr = h('tr')
        tr.append(h('td', 'is-strong', tip.title))
        const detailTd = h('td')
        detailTd.append(renderInlineCode(tip.detail))
        tr.append(detailTd)

        const refTd = h('td', 'is-nowrap')
        const cellStack = h('div', 'by-ext-cell-inline')
        if (tip.shortcut) {
          cellStack.append(h('kbd', 'vs-kbd', tip.shortcut))
        }
        if (tip.settingsSection) {
          const link = h('button', 'by-ext-text-link', 'Settings')
          link.type = 'button'
          link.addEventListener('click', () => this.openSettingsTarget(tip.settingsSection!))
          cellStack.append(link)
        }
        if (!tip.shortcut && !tip.settingsSection) {
          cellStack.append(h('span', 'by-ext-muted', '—'))
        }
        refTd.append(cellStack)
        tr.append(refTd)
        tbody.append(tr)
      }
      table.append(thead, tbody)
      refSec.append(wrapTable(table))
      main.append(refSec)
    }

    // 5. License & Attribution
    const licSec = h('section', 'by-ext-sec')
    licSec.id = 'by-ext-license-sec'
    licSec.append(h('h2', 'by-ext-h2', 'License & Attribution'))

    const engineNotice = m.provides.editorEngine?.licenseNotice?.trim()
    const isCopyleft = /\bA?GPL\b/i.test(m.license ?? '')
    const licBox = h('div', `by-ext-license-box${isCopyleft || engineNotice ? ' is-notice' : ''}`)

    const licHead = h('div', 'by-ext-license-head')
    licHead.append(
      h('span', 'by-ext-license-label', 'SPDX License'),
      h('code', 'by-ext-inline-code', m.license?.trim() || 'Unspecified')
    )
    if (m.homepage && /^https?:\/\//i.test(m.homepage.trim())) {
      const url = m.homepage.trim()
      const link = h('button', 'by-ext-text-link by-ext-license-link')
      link.type = 'button'
      link.append(h('span', '', formatHostLabel(url)), svgIcon('arrowUpRight', 'ic'))
      link.addEventListener('click', () => api.fs.openExternal(url))
      licHead.append(link)
    }
    licBox.append(licHead)

    const noticeCopy =
      engineNotice ||
      `${m.name} is distributed under ${m.license || 'its upstream license'} by ${m.publisher?.trim() || (m.official ? 'Byndery' : 'its publisher')}. License text and upstream attribution notices are preserved inside the local extension directory upon installation.`
    licBox.append(h('p', 'by-ext-license-body', noticeCopy))

    licSec.append(licBox)
    main.append(licSec)
  }

  private buildFontSpecimenSection(status: PackStatus): HTMLElement {
    const fonts = status.manifest.provides.fonts ?? []
    const primaryFamily = fonts[0]?.family ?? status.manifest.name
    const isSymbols = status.manifest.id === 'nerd-symbols' || /\bsymbols\b/i.test(primaryFamily)

    const sec = h('section', 'by-ext-sec')
    sec.append(h('h2', 'by-ext-h2', 'Typeface Specimen'))

    const wrap = h('div', 'by-ext-font-specimen')
    const sample = h('pre', 'by-font-sample')
    if (status.installed) {
      sample.style.fontFamily = `"${primaryFamily}", var(--font-mono)`
      sample.style.fontVariantLigatures = 'contextual'
    }
    sample.textContent = isSymbols
      ? [
          'Symbols fallback glyphs render alongside your active terminal typeface:',
          '  git branch  ·  folder  ·  status  ·  prompt powerline separators'
        ].join('\n')
      : [
          'const render = (items: number[]) => items.filter((n) => n !== 0 && n <= 42);',
          '/* Ligatures: -> => !== === <= >= :: ..= |> */',
          '┌──────────┬──────────┬─────────┐',
          '│ Status   │ 中文对齐 │ Latency │',
          '│ ✓ Ready  │ 表格排版 │  12.4ms │',
          '└──────────┴──────────┴─────────┘'
        ].join('\n')

    wrap.append(sample)
    if (!status.installed) {
      wrap.append(
        h(
          'div',
          'by-font-note',
          `Fallback monospace preview shown. Install ${status.manifest.name} to load live font faces.`
        )
      )
    }

    sec.append(wrap)
    return sec
  }

  // ── Tab 2: Feature Contributions (VS Code `Features` Tab Parity) ─────────

  private renderFeatureContributionsTab(main: HTMLElement, status: PackStatus): void {
    const m = status.manifest
    const p = m.provides

    // 1. Editor Modes & File Associations
    if (p.editorEngine) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Editor Modes & File Associations', 1))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', 'Engine ID'),
        h('th', '', 'Mode'),
        h('th', '', 'Family'),
        h('th', '', 'File Associations'),
        h('th', '', 'Entry Point')
      )
      thead.append(htr)
      const tbody = h('tbody')
      const tr = h('tr')
      tr.append(
        h('td', 'is-mono is-nowrap', p.editorEngine.id),
        h('td', 'is-strong is-nowrap', p.editorEngine.name),
        h('td', 'is-mono is-nowrap', p.editorEngine.family),
        h('td', 'is-mono', p.editorEngine.extensions.map(dotExt).join(' ')),
        h('td', 'is-mono is-nowrap', p.editorEngine.entryHtml)
      )
      tbody.append(tr)
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    if (p.grammars?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Syntax Grammars & File Associations', p.grammars.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', 'Language ID'),
        h('th', '', 'Display Name'),
        h('th', '', 'Extensions & Filenames'),
        h('th', '', 'Grammar Asset')
      )
      thead.append(htr)
      const tbody = h('tbody')
      for (const g of p.grammars) {
        const assoc = [...g.extensions.map(dotExt), ...(g.filenames ?? [])].join(' ')
        const tr = h('tr')
        tr.append(
          h('td', 'is-mono', g.id),
          h('td', 'is-strong', g.name),
          h('td', 'is-mono', assoc || '—'),
          h('td', 'is-mono', g.grammarFile)
        )
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    // 2. Language Servers & Linters
    if (p.lsp?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Language Servers', p.lsp.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', 'Server'),
        h('th', '', 'Command & Args'),
        h('th', '', 'Languages'),
        h('th', '', 'Root Markers')
      )
      thead.append(htr)
      const tbody = h('tbody')
      for (const l of p.lsp) {
        const cmdStr = [l.command, ...(l.args ?? [])].join(' ')
        const tr = h('tr')
        tr.append(
          h('td', 'is-strong', l.name),
          h('td', 'is-mono', cmdStr),
          h('td', 'is-mono', l.languageIds.join(', ')),
          h('td', 'is-mono', l.rootMarkers.join(', ') || '—')
        )
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    if (p.linters?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Static Linters', p.linters.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', 'Linter'),
        h('th', '', 'Command & Args'),
        h('th', '', 'Format'),
        h('th', '', 'Languages')
      )
      thead.append(htr)
      const tbody = h('tbody')
      for (const l of p.linters) {
        const cmdStr = [l.command, ...(l.args ?? [])].join(' ')
        const tr = h('tr')
        tr.append(
          h('td', 'is-strong', l.name),
          h('td', 'is-mono', cmdStr),
          h('td', 'is-mono', l.format),
          h('td', 'is-mono', l.languageIds.join(', '))
        )
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    // 3. CLI Binaries, Fonts, and Shell Integration
    if (p.bins?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('CLI Binaries', p.bins.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Executable'), h('th', '', 'Target Path'), h('th', '', 'Scope'))
      thead.append(htr)
      const tbody = h('tbody')
      for (const bin of p.bins) {
        const tr = h('tr')
        tr.append(
          h('td', 'is-mono is-strong', bin),
          h('td', 'is-mono', `packs/bin/${bin}`),
          h('td', '', 'Integrated Terminal PATH')
        )
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    if (p.fonts?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Font Faces', p.fonts.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Family'), h('th', '', 'Weight'), h('th', '', 'Style'), h('th', '', 'Asset File'))
      thead.append(htr)
      const tbody = h('tbody')
      for (const f of p.fonts) {
        const w = f.weight ?? 400
        const tr = h('tr')
        tr.append(
          h('td', 'is-strong', f.family),
          h('td', 'is-mono', `${w} (${weightName(w)})`),
          h('td', '', f.style === 'italic' ? 'Italic' : 'Normal'),
          h('td', 'is-mono', f.file)
        )
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    if (p.profiles?.length || p.prompt || p.zshPlugins) {
      const rows: [string, string, string][] = []
      if (p.profiles?.length) {
        for (const pr of p.profiles) {
          rows.push(['Shell profile', pr, 'Registered as selectable terminal profile'])
        }
      }
      if (p.prompt) {
        rows.push([
          'Prompt engine',
          p.prompt,
          p.prompt === 'p10k' ? 'Powerlevel10k theme + gitstatusd' : 'Starship cross-shell prompt'
        ])
      }
      if (p.zshPlugins) {
        rows.push([
          'Zsh plugins',
          'zsh-plugins/*',
          'Autosuggestions, syntax highlighting, completions, history search, Git aliases'
        ])
      }
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Shell & Prompt Integration', rows.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Contribution'), h('th', '', 'Identifier'), h('th', '', 'Description'))
      thead.append(htr)
      const tbody = h('tbody')
      for (const [k, id, desc] of rows) {
        const tr = h('tr')
        tr.append(h('td', 'is-strong', k), h('td', 'is-mono', id), h('td', '', desc))
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    // 4. Commands
    const commands = deriveContributedCommands(m)
    if (commands.length > 0) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Commands', commands.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Command'), h('th', '', 'Title'), h('th', '', 'Trigger'))
      thead.append(htr)
      const tbody = h('tbody')
      for (const cmd of commands) {
        const tr = h('tr')
        tr.append(h('td', 'is-mono is-nowrap', cmd.id), h('td', '', cmd.title))
        const trigTd = h('td', 'is-nowrap')
        if (cmd.keybinding) {
          trigTd.append(h('kbd', 'vs-kbd', cmd.keybinding))
        } else {
          trigTd.append(h('span', 'by-ext-muted', cmd.surface))
        }
        tr.append(trigTd)
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    // 5. Settings (with click-to-jump links directly into Settings!)
    const settingsRows = deriveContributedSettings(m)
    if (settingsRows.length > 0) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Settings', settingsRows.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Setting'), h('th', '', 'Description'), h('th', '', 'Navigate'))
      thead.append(htr)
      const tbody = h('tbody')
      for (const row of settingsRows) {
        const tr = h('tr')
        tr.append(h('td', 'is-mono is-nowrap', row.key), h('td', '', row.description))
        const actTd = h('td', 'is-nowrap')
        const btn = h('button', 'by-ext-text-link')
        btn.type = 'button'
        btn.append(h('span', '', row.actionLabel || 'Open Settings'), svgIcon('arrowUpRight', 'ic'))
        btn.addEventListener('click', () => this.openSettingsTarget(row.section, row.query))
        actTd.append(btn)
        tr.append(actTd)
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    if (main.childElementCount === 0 && status.installedItems?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading('Provided Items', status.installedItems.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Kind'), h('th', '', 'Item'), h('th', '', 'Details'))
      thead.append(htr)
      const tbody = h('tbody')
      for (const it of status.installedItems) {
        const tr = h('tr')
        tr.append(h('td', 'is-mono', it.kind), h('td', 'is-strong', it.label), h('td', '', it.detail ?? '—'))
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }
  }

  // ── Tab 3: Runtime Status (Operational Diagnostics) ──────────────────────

  private renderRuntimeStatusTab(
    main: HTMLElement,
    status: PackStatus,
    st: SettingsState,
    lspStates: LspStatePair[],
    busy: boolean
  ): void {
    const m = status.manifest
    const { platformKey, artifacts } = selectPlatformArtifacts(m)
    const primarySha = artifacts.find((a) => a.sha256 && a.sha256.length >= 32)?.sha256 ?? ''
    const dlBytes = estimateDownloadBytes(status)

    // 1. Operational Diagnostics Table
    const diagSec = h('section', 'by-ext-sec')
    const headRow = h('div', 'by-ext-sec-head-row')
    headRow.append(h('h2', 'by-ext-h2', 'Operational Diagnostics'))
    const refreshBtn = h('button', 'vs-btn vs-btn-xs')
    refreshBtn.type = 'button'
    refreshBtn.disabled = this.verifying
    refreshBtn.append(svgIcon('refresh', 'ic'), h('span', '', this.verifying ? 'Checking…' : 'Re-check'))
    refreshBtn.addEventListener('click', () => void this.verifyIntegrity())
    headRow.append(refreshBtn)
    diagSec.append(headRow)

    const statusBadge = resolveStatusIndicator(status, status.installed && lspStates.some((l) => !l.live?.available))
    const statusCell = h('span', `by-ext-status-inline is-${statusBadge.tone}`)
    const statusDot = h('span', 'by-ext-status-indicator-dot')
    statusDot.setAttribute('aria-hidden', 'true')
    statusCell.append(statusDot, h('span', '', statusBadge.detail))

    const versionCell = h('span', 'by-ext-mono-val')
    const installedAtBit = isValidTimestamp(status.installedAt)
      ? ` · installed ${formatRelativeTime(status.installedAt)} (${new Date(status.installedAt).toISOString().slice(0, 10)})`
      : ''
    versionCell.textContent = status.installed
      ? `v${status.installedVersion || m.version}${installedAtBit}`
      : `v${m.version} (not installed)`

    const locationCell = h('div', 'by-ext-path-cell')
    if (status.installed && status.installPath) {
      const nativePath = toOsPath(status.installPath)
      const pathCode = h('code', 'by-ext-path-code', nativePath)
      pathCode.title = nativePath

      const copyIconBtn = h('button', 'by-ext-icon-btn')
      copyIconBtn.type = 'button'
      copyIconBtn.title = 'Copy disk path'
      copyIconBtn.setAttribute('aria-label', 'Copy disk path')
      copyIconBtn.append(svgIcon('copy', 'ic'))
      copyIconBtn.addEventListener('click', () => {
        api.clipboard.write(nativePath)
        showToast('Copied install path', 'info', { durationMs: 1400 })
      })

      const openIconBtn = h('button', 'by-ext-icon-btn')
      openIconBtn.type = 'button'
      openIconBtn.title = 'Open folder in file manager'
      openIconBtn.setAttribute('aria-label', 'Open folder in file manager')
      openIconBtn.append(svgIcon('folderOpen', 'ic'))
      openIconBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))

      locationCell.append(pathCode, copyIconBtn, openIconBtn)
    } else {
      locationCell.append(h('span', 'by-ext-muted', 'Not installed on disk'))
    }

    const archiveFootprint =
      dlBytes > 0 ? formatByteSize(dlBytes) : m.runtimeMode === 'offline-config' ? '0 B (embedded offline)' : '0 B'
    const diskFootprint =
      status.installed && typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0
        ? formatByteSize(status.installedSizeBytes)
        : status.installed
          ? 'Minimal (< 1 KB)'
          : '—'

    const shaCell = h('div', 'by-ext-sha-cell')
    const verifyText = status.installed
      ? status.healthy
        ? 'Verified'
        : `${status.missing.length} missing file${status.missing.length === 1 ? '' : 's'}`
      : primarySha
        ? 'SHA-256 pinned in manifest'
        : 'Release sidecar SHA-256'
    shaCell.append(h('span', '', verifyText))
    if (primarySha) {
      const shaBtn = h('button', 'by-ext-sha-btn')
      shaBtn.type = 'button'
      shaBtn.title = `Copy SHA-256: ${primarySha}`
      shaBtn.append(h('code', '', shortenSha(primarySha)), svgIcon('copy', 'ic'))
      shaBtn.addEventListener('click', () => {
        api.clipboard.write(primarySha)
        showToast('Copied SHA-256 digest', 'info', { durationMs: 1400 })
      })
      shaCell.append(shaBtn)
    }
    if (this.lastVerification) {
      shaCell.append(
        h('span', 'by-ext-muted', `checked ${formatClockTime(this.lastVerification.timestamp)}`)
      )
    }

    diagSec.append(
      buildKvTable([
        ['Install status', statusCell],
        ['Runtime mode', formatRuntimeModeLabel(m.runtimeMode)],
        ['Version', versionCell],
        ['Disk location', locationCell],
        ['Archive footprint', h('code', 'by-ext-mono-val', archiveFootprint)],
        ['On-disk footprint', h('code', 'by-ext-mono-val', diskFootprint)],
        ['SHA-256 verification', shaCell]
      ])
    )
    main.append(diagSec)

    // 2. Missing or Damaged Files Alert
    if (status.installed && (!status.healthy || status.missing.length > 0)) {
      const warnSec = h('section', 'by-ext-sec')
      const box = h('div', 'by-ext-missing-box')
      const top = h('div', 'by-ext-missing-top')
      const left = h('div', 'by-ext-missing-title')
      left.append(svgIcon('warning', 'ic'), h('strong', '', 'Missing or Damaged Files'))
      const repairBtn = h('button', 'by-ext-btn is-warn', 'Repair')
      repairBtn.type = 'button'
      repairBtn.disabled = busy
      repairBtn.addEventListener('click', () => void this.runInstallOrRepair(true))
      top.append(left, repairBtn)
      box.append(top)

      if (status.missing.length > 0) {
        const list = h('div', 'by-ext-missing-list')
        for (const miss of status.missing) {
          list.append(h('code', 'by-ext-tag is-mono', miss))
        }
        box.append(list)
      }
      warnSec.append(box)
      main.append(warnSec)
    }

    // 3. Language Server / Binary Probe Status (with inline override controls)
    if (lspStates.length > 0) {
      main.append(this.buildLspProbesSection(st, lspStates))
    }

    // 4. Verified On-Disk Inventory Table
    if (status.installed && status.installedItems?.length) {
      const itemsSec = h('section', 'by-ext-sec')
      itemsSec.append(buildSectionHeading('Installed Inventory', status.installedItems.length))

      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Kind'), h('th', '', 'Item'), h('th', '', 'Status'), h('th', '', 'Path'))
      thead.append(htr)
      const tbody = h('tbody')

      for (const item of status.installedItems) {
        const tr = h('tr')
        const active = item.active !== false
        tr.append(h('td', 'is-mono', item.kind))

        const itemTd = h('td')
        itemTd.append(h('span', 'is-strong', item.label))
        if (item.detail) {
          itemTd.append(h('span', 'by-ext-muted', ` · ${item.detail}`))
        }
        tr.append(itemTd)

        const stTd = h('td', 'is-nowrap')
        const stInline = h('span', `by-ext-status-inline ${active ? 'is-ok' : 'is-warn'}`)
        const d = h('span', 'by-ext-status-indicator-dot')
        d.setAttribute('aria-hidden', 'true')
        stInline.append(d, h('span', '', active ? 'Active' : 'Missing'))
        stTd.append(stInline)
        tr.append(stTd)

        const pathTd = h('td')
        if (item.path) {
          const osPath = toOsPath(item.path)
          const pathBtn = h('button', 'by-hist-path-btn')
          pathBtn.type = 'button'
          pathBtn.title = `Copy path: ${osPath}`
          pathBtn.append(h('code', 'by-hist-path-text', osPath), svgIcon('copy', 'ic by-hist-path-copy'))
          pathBtn.addEventListener('click', () => {
            api.clipboard.write(osPath)
            showToast('Copied item path', 'info', { durationMs: 1400 })
          })
          pathTd.append(pathBtn)
        } else {
          pathTd.append(h('span', 'by-ext-muted', '—'))
        }
        tr.append(pathTd)
        tbody.append(tr)
      }

      table.append(thead, tbody)
      itemsSec.append(wrapTable(table))
      main.append(itemsSec)
    }

    // 5. Preserved User Packages (e.g. MSYS2 pacman)
    if (status.extraPackages?.length) {
      const extraSec = h('section', 'by-ext-sec')
      extraSec.append(
        buildSectionHeading('Preserved User Packages', status.extraPackages.length),
        h('p', 'by-ext-prose-muted', 'Extra packages installed inside this environment are preserved during Reinstall and Repair.')
      )
      const tags = h('div', 'by-ext-tag-list')
      for (const pkg of status.extraPackages) {
        tags.append(h('code', 'by-ext-tag is-mono', pkg))
      }
      extraSec.append(tags)
      main.append(extraSec)
    }

    // 6. Custom Mirror & Offline Manifest Diagnostics Drawer
    main.append(this.buildDiagnosticsDrawer(status, st, platformKey, artifacts))
  }

  private buildLspProbesSection(st: SettingsState, lspStates: LspStatePair[]): HTMLElement {
    const sec = h('section', 'by-ext-sec')
    sec.append(buildSectionHeading('Language Server Probes', lspStates.length))

    const stack = h('div', 'by-ext-probe-list')
    for (const { spec, live } of lspStates) {
      const block = h('div', 'by-ext-probe-block')

      const head = h('div', 'by-ext-probe-head')
      const title = h('div', 'by-ext-probe-title')
      title.append(
        h('span', 'is-strong', spec.name),
        h('code', 'by-ext-inline-code', [spec.command, ...(spec.args ?? [])].join(' '))
      )
      const tone = live?.running || live?.available ? 'is-ok' : 'is-warn'
      const label = live?.running ? 'Running' : live?.available ? 'Binary Ready' : 'Not Found'
      const stEl = h('span', `by-ext-status-inline ${tone}`)
      const dot = h('span', 'by-ext-status-indicator-dot')
      dot.setAttribute('aria-hidden', 'true')
      stEl.append(dot, h('span', '', label))
      head.append(title, stEl)
      block.append(head)

      if (live?.resolvedPath) {
        const osPath = toOsPath(live.resolvedPath)
        const pathRow = h('div', 'by-ext-probe-row')
        pathRow.append(h('span', 'by-ext-probe-key', 'Resolved binary'))
        const pathBtn = h('button', 'by-hist-path-btn')
        pathBtn.type = 'button'
        pathBtn.title = `Copy binary path: ${osPath}`
        pathBtn.append(h('code', 'by-hist-path-text', osPath), svgIcon('copy', 'ic by-hist-path-copy'))
        pathBtn.addEventListener('click', () => {
          api.clipboard.write(osPath)
          showToast('Copied binary path', 'info', { durationMs: 1400 })
        })
        pathRow.append(pathBtn)
        block.append(pathRow)
      } else if (spec.installCommand) {
        const instRow = h('div', 'by-ext-probe-install')
        instRow.append(h('code', 'by-lsp-install-code', `$ ${spec.installCommand}`))
        const btns = h('div', 'by-lsp-install-btns')
        const copyBtn = h('button', 'vs-btn vs-btn-xs', 'Copy')
        copyBtn.type = 'button'
        copyBtn.addEventListener('click', () => {
          api.clipboard.write(spec.installCommand!)
          showToast('Copied install command', 'success', { durationMs: 1500 })
        })
        const runBtn = h('button', 'vs-btn vs-btn-primary vs-btn-xs')
        runBtn.type = 'button'
        runBtn.append(svgIcon('play', 'ic'), h('span', '', 'Run'))
        runBtn.addEventListener('click', () => {
          window.dispatchEvent(
            new CustomEvent('byndery:run-command', { detail: { command: spec.installCommand!, run: true } })
          )
        })
        btns.append(copyBtn, runBtn)
        instRow.append(btns)
        block.append(instRow)
      }

      // Custom binary override input
      const curOverride = st.effective.packs.languageBinOverrides?.[spec.command] ?? ''
      const ovRow = h('div', 'by-lsp-override-row')
      const ovIn = h('input', 'vs-input by-lsp-override-in')
      ovIn.type = 'text'
      ovIn.placeholder = `Custom binary override for ${spec.command} (optional)`
      ovIn.value = curOverride
      ovIn.spellcheck = false

      const saveOv = async (val: string) => {
        const trimmed = val.trim()
        if (trimmed) await api.settings.set(['packs', 'languageBinOverrides', spec.command], trimmed)
        else await api.settings.reset(['packs', 'languageBinOverrides', spec.command])
        await this.load()
      }
      ovIn.addEventListener('change', () => void saveOv(ovIn.value))
      ovIn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void saveOv(ovIn.value)
      })

      const browseBtn = h('button', 'vs-btn vs-btn-xs', 'Browse…')
      browseBtn.type = 'button'
      browseBtn.addEventListener('click', async () => {
        const picked = await api.workspace.pickFile()
        if (picked) {
          ovIn.value = picked
          await saveOv(picked)
        }
      })

      ovRow.append(ovIn, browseBtn)
      if (curOverride) {
        const resetBtn = h('button', 'vs-btn vs-btn-xs', 'Reset')
        resetBtn.type = 'button'
        resetBtn.addEventListener('click', () => void saveOv(''))
        ovRow.append(resetBtn)
      }
      block.append(ovRow)
      stack.append(block)
    }

    sec.append(stack)
    return sec
  }

  private buildDiagnosticsDrawer(
    status: PackStatus,
    st: SettingsState,
    platformKey: string,
    artifacts: PackArtifact[]
  ): HTMLElement {
    const details = h('details', 'by-ext-diag-drawer')
    details.open = this.diagDrawerOpen
    details.addEventListener('toggle', () => {
      this.diagDrawerOpen = details.open
    })

    const summary = h('summary', 'by-ext-diag-summary')
    summary.append(
      svgIcon('chevronRight', 'ic by-ext-diag-chev'),
      h('span', '', 'Custom Mirror & Offline Manifest Diagnostics')
    )
    details.append(summary)

    const body = h('div', 'by-ext-diag-body')

    // 1. Active mirror readout + latency probe
    const mirrorLine = h('div', 'by-ext-diag-row')
    const mirrorInfo = h('div', 'by-ext-diag-meta')
    const mirrorVal = st.effective.packs.mirror || 'auto'
    const customUrl = st.effective.packs.customMirrorUrl?.trim()
    mirrorInfo.append(
      h('span', 'by-ext-diag-k', 'Mirror source'),
      h('code', 'by-ext-inline-code', mirrorVal),
      ...(mirrorVal === 'custom' && customUrl ? [h('code', 'by-ext-inline-code', customUrl)] : [])
    )
    const mirrorActions = h('div', 'by-ext-diag-actions')
    const probeBtn = h('button', 'vs-btn vs-btn-xs', this.mirrorProbing ? 'Probing…' : 'Test Mirror Latency')
    probeBtn.type = 'button'
    probeBtn.disabled = this.mirrorProbing
    probeBtn.addEventListener('click', async () => {
      this.mirrorProbing = true
      this.mirrorProbeResult = 'Probing mirrors…'
      this.render()
      try {
        const results: MirrorProbeResult[] = await api.packs.probeMirrors()
        this.mirrorProbeResult = results
          .map(
            (r) =>
              `${r.preset === 'china' ? 'China' : 'Global'}: ${r.latencyMs != null ? `${r.latencyMs}ms` : 'Unreachable'}${r.recommended ? ' (fastest)' : ''}`
          )
          .join('  ·  ')
      } catch (err) {
        this.mirrorProbeResult = `Probe failed: ${String(err)}`
      } finally {
        this.mirrorProbing = false
        this.render()
      }
    })
    const cfgLink = h('button', 'by-ext-text-link', 'Mirror Settings')
    cfgLink.type = 'button'
    cfgLink.addEventListener('click', () => this.openSettingsTarget('integrations-mirrors', 'mirror'))
    mirrorActions.append(probeBtn, cfgLink)
    mirrorLine.append(mirrorInfo, mirrorActions)
    body.append(mirrorLine)

    if (this.mirrorProbeResult) {
      body.append(h('div', 'by-ext-diag-probe-out', this.mirrorProbeResult))
    }

    // 2. Platform artifact manifest table
    if (artifacts.length > 0) {
      const subHead = h('div', 'by-ext-diag-subhead', `Declared artifacts (${platformKey})`)
      const table = h('table', 'by-ext-table is-compact')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(h('th', '', 'Filename'), h('th', '', 'Format'), h('th', '', 'Size'), h('th', '', 'SHA-256'))
      thead.append(htr)
      const tbody = h('tbody')
      for (const a of artifacts) {
        const tr = h('tr')
        tr.append(
          h('td', 'is-mono', a.filename),
          h('td', 'is-mono', a.format),
          h('td', 'is-mono is-nowrap', a.size > 0 ? formatByteSize(a.size) : '—')
        )
        const shaTd = h('td', 'is-mono is-nowrap')
        if (a.sha256 && a.sha256.length >= 32) {
          const btn = h('button', 'by-ext-sha-btn')
          btn.type = 'button'
          btn.title = `Copy SHA-256: ${a.sha256}`
          btn.append(h('code', '', shortenSha(a.sha256)), svgIcon('copy', 'ic'))
          btn.addEventListener('click', () => {
            api.clipboard.write(a.sha256)
            showToast('Copied artifact SHA-256', 'info', { durationMs: 1400 })
          })
          shaTd.append(btn)
        } else {
          shaTd.append(h('span', 'by-ext-muted', 'sidecar'))
        }
        tr.append(shaTd)
        tbody.append(tr)
      }
      table.append(thead, tbody)
      body.append(subHead, wrapTable(table))
    }

    // 3. Offline / Custom Manifest registration
    const customLabel = h('div', 'by-ext-diag-subhead', 'Register offline or custom extension manifest')
    const customRow = h('div', 'by-ext-diag-custom-row')
    const customIn = h('input', 'vs-input by-ext-diag-input')
    customIn.type = 'text'
    customIn.placeholder = 'https://example.com/extension.json or local .json path'
    customIn.spellcheck = false

    const browseBtn = h('button', 'vs-btn vs-btn-xs', 'Browse…')
    browseBtn.type = 'button'
    browseBtn.addEventListener('click', async () => {
      const picked = await api.workspace.pickFile([{ name: 'Extension Manifest', extensions: ['json'] }])
      if (picked) customIn.value = picked
    })

    const addBtn = h('button', 'vs-btn vs-btn-primary vs-btn-xs', 'Add Manifest')
    addBtn.type = 'button'
    addBtn.addEventListener('click', async () => {
      const src = customIn.value.trim()
      if (!src) return
      if (/^http:\/\//i.test(src)) {
        showToast('Use https:// or a local .json file.', 'warn')
        return
      }
      addBtn.disabled = true
      try {
        const added = await api.packs.addCustom(src)
        customIn.value = ''
        this.cb.onPacksChanged?.()
        window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
        showToast(`Added "${added.manifest.name}".`, 'success')
      } catch (err) {
        showToast('Could not add custom manifest', 'error', { detail: String(err) })
      } finally {
        addBtn.disabled = false
      }
    })
    customRow.append(customIn, browseBtn, addBtn)
    body.append(customLabel, customRow)

    // Helpful install prompt if not installed yet
    if (!status.installed && status.supported) {
      body.append(
        h(
          'div',
          'by-ext-diag-footnote',
          `Manifest ID: ${status.manifest.id} · Target platform key: ${platformKey}`
        )
      )
    }

    details.append(body)
    return details
  }

  // ── Right Metadata Rail (`236px`, mirroring VS Code's right column) ──────

  private buildMetadataRail(status: PackStatus, hasMissingLsp: boolean): HTMLElement {
    const m = status.manifest
    const identifier = formatExtensionIdentifier(m)
    const publisher = m.publisher?.trim() || (m.official ? 'Byndery' : 'Third-Party')
    const stateInfo = resolveStatusIndicator(status, hasMissingLsp)
    const { artifacts } = selectPlatformArtifacts(m)
    const primarySha = artifacts.find((a) => a.sha256 && a.sha256.length >= 32)?.sha256 ?? ''

    const rail = h('aside', 'by-ext-rail')
    rail.setAttribute('aria-label', 'Extension metadata')

    // Section 1: Installation
    const instSec = h('section', 'by-ext-rail-sec')
    instSec.append(h('h3', 'by-ext-rail-title', 'Installation'))
    const instDl = h('dl', 'by-ext-rail-dl')

    const stVal = h('span', `by-ext-status-inline is-${stateInfo.tone}`)
    const stDot = h('span', 'by-ext-status-indicator-dot')
    stDot.setAttribute('aria-hidden', 'true')
    stVal.append(stDot, h('span', '', stateInfo.label))
    appendRailRow(instDl, 'Status', stVal)
    appendRailRow(instDl, 'Version', h('code', 'by-ext-rail-mono', `v${status.installedVersion || m.version}`))
    appendRailRow(instDl, 'Size', h('code', 'by-ext-rail-mono', formatCompactFootprint(status)))

    if (status.installed && status.installPath) {
      const nativePath = toOsPath(status.installPath)
      const locWrap = h('div', 'by-ext-rail-loc')
      const shortName = nativePath.split(/[\\/]/).filter(Boolean).pop() || nativePath
      const code = h('code', 'by-ext-rail-loc-text', shortName)
      code.title = nativePath

      const copyBtn = h('button', 'by-ext-icon-btn')
      copyBtn.type = 'button'
      copyBtn.title = `Copy path: ${nativePath}`
      copyBtn.setAttribute('aria-label', 'Copy install path')
      copyBtn.append(svgIcon('copy', 'ic'))
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(nativePath)
        showToast('Copied install path', 'info', { durationMs: 1400 })
      })

      const openBtn = h('button', 'by-ext-icon-btn')
      openBtn.type = 'button'
      openBtn.title = 'Open install folder'
      openBtn.setAttribute('aria-label', 'Open install folder')
      openBtn.append(svgIcon('folderOpen', 'ic'))
      openBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))

      locWrap.append(code, copyBtn, openBtn)
      appendRailRow(instDl, 'Location', locWrap)
    } else {
      appendRailRow(instDl, 'Location', h('span', 'by-ext-muted', '—'))
    }
    instSec.append(instDl)
    rail.append(instSec)

    // Section 2: Categories
    const catSec = h('section', 'by-ext-rail-sec')
    catSec.append(h('h3', 'by-ext-rail-title', 'Categories'))
    const catList = h('div', 'by-ext-rail-tags')
    const seenCat = new Set<string>()
    const pushCat = (label: string) => {
      const norm = label.trim()
      if (!norm || seenCat.has(norm.toLowerCase())) return
      seenCat.add(norm.toLowerCase())
      catList.append(h('span', 'by-ext-tag', norm))
    }
    pushCat(shortCategoryLabel(m.kind))
    for (const tag of m.tags ?? []) {
      if (seenCat.size >= 5) break
      pushCat(tag)
    }
    catSec.append(catList)
    rail.append(catSec)

    // Section 3: Resources
    const resSec = h('section', 'by-ext-rail-sec')
    resSec.append(h('h3', 'by-ext-rail-title', 'Resources'))
    const resList = h('div', 'by-ext-rail-links')

    if (m.homepage && /^https?:\/\//i.test(m.homepage.trim())) {
      const url = m.homepage.trim()
      const repoBtn = h('button', 'by-ext-rail-link')
      repoBtn.type = 'button'
      repoBtn.title = url
      const isRepo = /github\.com|gitlab\.com|codeberg\.org/i.test(url)
      repoBtn.append(
        svgIcon('externalLink', 'ic'),
        h('span', 'by-ext-rail-link-text', isRepo ? 'Upstream Repository' : 'Project Homepage')
      )
      repoBtn.addEventListener('click', () => api.fs.openExternal(url))
      resList.append(repoBtn)
    }

    const licBtn = h('button', 'by-ext-rail-link')
    licBtn.type = 'button'
    licBtn.title = `View license details (${m.license || 'Unspecified'})`
    licBtn.append(
      svgIcon('fileCert', 'ic'),
      h('span', 'by-ext-rail-link-text', 'License'),
      h('code', 'by-ext-rail-link-meta', m.license?.trim() || '—')
    )
    licBtn.addEventListener('click', () => this.switchTab('details', '#by-ext-license-sec'))
    resList.append(licBtn)

    const shaBtn = h('button', 'by-ext-rail-link')
    shaBtn.type = 'button'
    if (primarySha) {
      shaBtn.title = `Copy SHA-256: ${primarySha}`
      shaBtn.append(
        svgIcon('shield', 'ic'),
        h('span', 'by-ext-rail-link-text', 'Checksum'),
        h('code', 'by-ext-rail-link-meta', primarySha.slice(0, 8))
      )
      shaBtn.addEventListener('click', () => {
        api.clipboard.write(primarySha)
        showToast('Copied SHA-256 checksum', 'info', { durationMs: 1400 })
      })
    } else {
      shaBtn.title = 'Inspect verification details in Runtime Status'
      shaBtn.append(
        svgIcon('shield', 'ic'),
        h('span', 'by-ext-rail-link-text', 'Checksum'),
        h('code', 'by-ext-rail-link-meta', m.runtimeMode === 'offline-config' ? 'offline' : 'sidecar')
      )
      shaBtn.addEventListener('click', () => {
        this.diagDrawerOpen = true
        this.switchTab('runtime', '.by-ext-diag-drawer')
      })
    }
    resList.append(shaBtn)

    resSec.append(resList)
    rail.append(resSec)

    // Section 4: More Info
    const infoSec = h('section', 'by-ext-rail-sec')
    infoSec.append(h('h3', 'by-ext-rail-title', 'More Info'))
    const infoDl = h('dl', 'by-ext-rail-dl')

    const idValBtn = h('button', 'by-ext-rail-copy-val')
    idValBtn.type = 'button'
    idValBtn.title = `Copy identifier: ${identifier}`
    idValBtn.append(h('code', '', identifier))
    idValBtn.addEventListener('click', () => {
      api.clipboard.write(identifier)
      showToast(`Copied identifier ${identifier}`, 'info', { durationMs: 1400 })
    })

    appendRailRow(infoDl, 'Identifier', idValBtn)
    appendRailRow(infoDl, 'Publisher', h('span', 'by-ext-rail-text', publisher))
    appendRailRow(infoDl, 'Runtime', h('span', 'by-ext-rail-text', formatShortRuntimeMode(m.runtimeMode)))
    appendRailRow(infoDl, 'Platforms', h('span', 'by-ext-rail-text', formatPlatforms(m)))
    appendRailRow(infoDl, 'Source', h('span', 'by-ext-rail-text', m.official ? 'Official' : 'Custom'))

    infoSec.append(infoDl)
    rail.append(infoSec)

    return rail
  }

  // ── Actions & Lifecycle ──────────────────────────────────────────────────

  private appendQuickPrimaryButton(bar: HTMLElement, status: PackStatus, st: SettingsState): void {
    const m = status.manifest
    if (m.kind === 'font' && m.provides.fonts?.length) {
      const family = m.provides.fonts[0].family
      const isSymbols = m.id === 'nerd-symbols' || /\bsymbols\b/i.test(family)
      if (!isSymbols && st.effective.profileDefaults.fontFamily.toLowerCase() !== family.toLowerCase()) {
        const btn = h('button', 'by-ext-btn is-primary', 'Set as Terminal Font')
        btn.type = 'button'
        btn.addEventListener('click', async () => {
          await api.settings.set(['profileDefaults', 'fontFamily'], family)
          showToast(`Terminal font set to ${family}.`, 'success')
          this.render()
        })
        bar.append(btn)
      }
    } else if (m.kind === 'theme-bundle' && this.cb.onOpenSchemes) {
      const btn = h('button', 'by-ext-btn is-primary', 'Color Schemes')
      btn.type = 'button'
      btn.addEventListener('click', () => this.cb.onOpenSchemes?.())
      bar.append(btn)
    } else if (m.kind === 'shell-env') {
      const prof = findMatchingProfile(status, st.profiles)
      if (prof && this.cb.onOpenNewWindow) {
        const btn = h('button', 'by-ext-btn is-primary', `Launch ${prof.name}`)
        btn.type = 'button'
        btn.addEventListener('click', () => this.cb.onOpenNewWindow?.(prof.id))
        bar.append(btn)
      }
    }
  }

  private async verifyIntegrity(): Promise<void> {
    if (this.verifying) return
    this.verifying = true
    this.render()
    try {
      const [packs, lsps] = await Promise.all([
        api.packs.list(),
        api.lsp.statuses().catch(() => [] as LspServerStatus[])
      ])
      this.lspStatuses = lsps
      const next = packs.find((p) => p.manifest.id === this.cb.packId) ?? this.status
      this.status = next
      if (next) {
        const lspPairs = this.getPackLspStates(next)
        const missingLsps = lspPairs.filter((l) => !l.live?.available).map((l) => l.spec.command)
        const ok = next.installed ? next.healthy && next.missing.length === 0 && missingLsps.length === 0 : true
        let summary: string
        if (!next.installed) {
          summary = 'Extension is not installed on disk.'
        } else if (!next.healthy || next.missing.length > 0) {
          summary = `Integrity check failed: ${next.missing.length} missing file${next.missing.length === 1 ? '' : 's'}.`
        } else if (missingLsps.length > 0) {
          summary = `Files verified; external binary not on PATH: ${missingLsps.join(', ')}.`
        } else {
          const itemCount = next.installedItems?.length ?? 0
          summary =
            itemCount > 0
              ? `Integrity verified: ${itemCount} installed item${itemCount === 1 ? '' : 's'} healthy.`
              : 'Integrity verified: all health checks passed.'
        }
        this.lastVerification = { ok, summary, timestamp: Date.now() }
        showToast(summary, ok ? 'success' : 'warn', { durationMs: 2200 })
      }
    } catch (err) {
      showToast('Integrity verification failed', 'error', { detail: String(err) })
    } finally {
      this.verifying = false
      this.render()
    }
  }

  private async runInstallOrRepair(isRepair: boolean): Promise<void> {
    const status = this.status
    if (!status) return
    const m = status.manifest

    if (!isRepair && !status.installed) {
      const notice = m.provides.editorEngine?.licenseNotice?.trim()
      const isCopyleft = /\bA?GPL\b/i.test(m.license ?? '')
      if (notice || isCopyleft) {
        const detail =
          notice ||
          `${m.name} is distributed under ${m.license}. It installs as an optional standalone extension in your local data directory.`
        const choice = await api.confirm(
          `Install ${m.name} (${m.license || 'Third-Party License'})?`,
          detail,
          ['Accept & Install', 'Cancel']
        )
        if (choice !== 0) return
      }
    }

    this.errorMsg = null
    this.lastVerification = null
    this.canceling = false
    this.job = { packId: m.id, stage: 'downloading', fraction: 0 }
    this.render()

    try {
      const onProg = (ev: PackProgressEvent) => {
        this.job = ev
        this.render()
      }
      const next = isRepair ? await api.packs.repair(m.id, onProg) : await api.packs.install(m.id, onProg)
      this.status = next
      this.job = null
      this.lspStatuses = await api.lsp.statuses().catch(() => this.lspStatuses)
      this.render()
      this.cb.onPacksChanged?.()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(`${isRepair ? 'Reinstalled' : 'Installed'} "${m.name}".`, 'success')
    } catch (err) {
      const wasCanceled = this.canceling || /cancel/i.test(String(err))
      this.job = null
      this.canceling = false
      if (!wasCanceled) {
        this.errorMsg = String(err).replace(/^Error:\s*/i, '')
      }
      this.render()
    }
  }

  private async uninstall(): Promise<void> {
    const status = this.status
    if (!status) return
    const choice = await api.confirm(
      `Uninstall "${status.manifest.name}"?`,
      'Installed extension files will be deleted from disk.',
      ['Uninstall', 'Cancel']
    )
    if (choice !== 0) return
    try {
      this.status = await api.packs.uninstall(status.manifest.id)
      this.lastVerification = null
      this.render()
      this.cb.onPacksChanged?.()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(`Uninstalled "${status.manifest.name}".`, 'info')
    } catch (err) {
      showToast('Uninstall failed', 'error', { detail: String(err) })
    }
  }

  private async removeCustom(): Promise<void> {
    const status = this.status
    if (!status || status.manifest.official) return
    const choice = await api.confirm(
      `Remove custom manifest "${status.manifest.name}"?`,
      'This removes the custom manifest from your local extension catalog.',
      ['Remove', 'Cancel']
    )
    if (choice !== 0) return
    try {
      await api.packs.removeCustom(status.manifest.id)
      this.status = null
      this.render()
      this.cb.onPacksChanged?.()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(`Removed "${status.manifest.name}".`, 'info')
    } catch (err) {
      showToast('Could not remove manifest', 'error', { detail: String(err) })
    }
  }
}

/**
 * Compact Mirror Latency Test + Custom Manifest installer block embedded
 * inside Settings -> Integrations & Mirrors.
 */
export function buildMirrorProbeAndCustomManifestWidget(onPacksChanged?: () => void): HTMLElement {
  const wrap = h('div', 'vs-setting-item by-setting-row is-stacked')
  wrap.dataset.section = 'integrations-mirrors'
  wrap.dataset.searchHint =
    'mirror region latency probe china global custom manifest extension third-party diagnostics'

  const infoEl = h('div', 'by-setting-info')
  const titleRow = h('div', 'vs-setting-title-row')
  const title = h('div', 'vs-setting-title')
  title.append(
    h('span', 'vs-setting-cat', 'Extensions › '),
    h('span', 'vs-setting-name', 'Mirror Diagnostics & Custom Manifest')
  )
  titleRow.append(title)
  infoEl.append(
    titleRow,
    h('div', 'vs-setting-desc', 'Test mirror latency or register an external HTTPS / local .json extension manifest.')
  )

  const body = h('div', 'by-setting-stacked-body')

  const probeRow = h('div', 'vs-setting-control-row')
  const probeBtn = h('button', 'vs-btn', 'Test Mirror Latency')
  probeBtn.type = 'button'
  const probeOut = h('span', 'vs-inline-note')
  probeBtn.addEventListener('click', async () => {
    probeBtn.disabled = true
    probeOut.textContent = 'Testing…'
    try {
      const results: MirrorProbeResult[] = await api.packs.probeMirrors()
      probeOut.textContent = results
        .map(
          (r) =>
            `${r.preset === 'china' ? 'China' : 'Global'}: ${r.latencyMs != null ? `${r.latencyMs}ms` : 'Unreachable'}${r.recommended ? ' (Fastest)' : ''}`
        )
        .join('  ·  ')
    } catch (err) {
      probeOut.textContent = `Test failed: ${String(err)}`
    } finally {
      probeBtn.disabled = false
    }
  })
  probeRow.append(probeBtn, probeOut)

  const customRow = h('div', 'vs-setting-control-row is-wide')
  const customIn = h('input', 'vs-input by-setting-text-wide')
  customIn.type = 'text'
  customIn.placeholder = 'https://example.com/extension.json or local .json path'
  customIn.spellcheck = false

  const browseBtn = h('button', 'vs-btn', 'Browse…')
  browseBtn.type = 'button'
  browseBtn.addEventListener('click', async () => {
    const f = await api.workspace.pickFile([{ name: 'Extension Manifest', extensions: ['json'] }])
    if (f) customIn.value = f
  })

  const addBtn = h('button', 'vs-btn vs-btn-primary', 'Add Manifest')
  addBtn.type = 'button'
  addBtn.addEventListener('click', async () => {
    const src = customIn.value.trim()
    if (!src) return
    if (/^http:\/\//i.test(src)) {
      showToast('Use https:// or a local .json file.', 'warn')
      return
    }
    addBtn.disabled = true
    try {
      const added = await api.packs.addCustom(src)
      customIn.value = ''
      onPacksChanged?.()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(`Added "${added.manifest.name}".`, 'success')
    } catch (err) {
      showToast('Could not add custom manifest', 'error', { detail: String(err) })
    } finally {
      addBtn.disabled = false
    }
  })

  customRow.append(customIn, browseBtn, addBtn)
  body.append(probeRow, customRow)
  wrap.append(infoEl, body)
  return wrap
}

// ============================================================================
// Pure Specification & Formatting Helpers
// ============================================================================

function formatExtensionIdentifier(m: PackManifest): string {
  if (m.id.includes('.')) return m.id
  return m.official ? `byndery.${m.id}` : `custom.${m.id}`
}

function shortCategoryLabel(kind: PackKind): string {
  switch (kind) {
    case 'office-editor':
      return 'Office'
    case 'language':
      return 'Language'
    case 'cli-tools':
      return 'CLI'
    case 'shell-env':
      return 'Shell'
    case 'prompt':
      return 'Prompt'
    case 'font':
      return 'Font'
    case 'theme-bundle':
      return 'Theme'
    default:
      return 'Extension'
  }
}

function resolveStatusIndicator(
  status: PackStatus,
  hasMissingLsp: boolean
): { tone: 'ok' | 'warn' | 'accent' | 'muted'; label: string; detail: string } {
  if (!status.supported) {
    return { tone: 'muted', label: 'Unsupported OS', detail: 'Not available for this operating system' }
  }
  if (!status.installed) {
    return { tone: 'muted', label: 'Available', detail: 'Available in catalog (not installed)' }
  }
  if (!status.healthy || status.missing.length > 0) {
    return {
      tone: 'warn',
      label: 'Needs Repair',
      detail: `Installed — ${status.missing.length || 1} missing or damaged file${status.missing.length === 1 ? '' : 's'}`
    }
  }
  if (status.updateAvailable) {
    return {
      tone: 'accent',
      label: `Update v${status.manifest.version}`,
      detail: `Installed v${status.installedVersion || '—'} · Update v${status.manifest.version} available`
    }
  }
  if (hasMissingLsp) {
    return { tone: 'warn', label: 'Binary Required', detail: 'Installed — external language server binary not found on PATH' }
  }
  return { tone: 'ok', label: 'Installed', detail: 'Installed and healthy' }
}

function selectPlatformArtifacts(m: PackManifest): { platformKey: string; artifacts: PackArtifact[] } {
  const entries = Object.entries(m.platforms ?? {})
  if (!entries.length) return { platformKey: 'any', artifacts: [] }
  if (m.platforms['any']) return { platformKey: 'any', artifacts: m.platforms['any'].artifacts ?? [] }
  const prefix = api.platform === 'win32' ? 'windows' : api.platform === 'darwin' ? 'macos' : 'linux'
  const match =
    entries.find(([k]) => k === `${prefix}-x64`) ??
    entries.find(([k]) => k.startsWith(prefix)) ??
    entries[0]
  return { platformKey: match[0], artifacts: match[1]?.artifacts ?? [] }
}

function dotExt(ext: string): string {
  return ext.startsWith('.') ? ext : `.${ext}`
}

function shortenSha(sha: string): string {
  if (sha.length <= 16) return sha
  return `${sha.slice(0, 12)}…${sha.slice(-6)}`
}

function formatClockTime(ts: number): string {
  const d = new Date(ts)
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
}

function formatHostLabel(url: string): string {
  try {
    const u = new URL(url)
    return u.hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

function renderInlineCode(text: string): DocumentFragment {
  const frag = document.createDocumentFragment()
  const parts = text.split(/(`[^`]+`)/g)
  for (const part of parts) {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      frag.append(h('code', 'by-ext-inline-code', part.slice(1, -1)))
    } else if (part) {
      frag.append(document.createTextNode(part))
    }
  }
  return frag
}

function buildSectionHeading(title: string, count?: number): HTMLElement {
  const heading = h('h2', 'by-ext-h2')
  heading.append(h('span', '', title))
  if (typeof count === 'number' && count > 0) {
    heading.append(h('span', 'by-ext-h2-count', String(count)))
  }
  return heading
}

function wrapTable(table: HTMLTableElement): HTMLElement {
  const wrap = h('div', 'by-ext-table-wrap')
  wrap.append(table)
  return wrap
}

function buildKvTable(rows: [string, HTMLElement | string][]): HTMLElement {
  const table = h('table', 'by-ext-table is-kv')
  const tbody = h('tbody')
  for (const [k, v] of rows) {
    const tr = h('tr')
    tr.append(h('th', '', k))
    const td = h('td')
    if (typeof v === 'string') td.textContent = v
    else td.append(v)
    tr.append(td)
    tbody.append(tr)
  }
  table.append(tbody)
  return wrapTable(table)
}

function appendRailRow(dl: HTMLElement, key: string, val: HTMLElement): void {
  const row = h('div', 'by-ext-rail-row')
  const dt = h('dt', 'by-ext-rail-k', key)
  const dd = h('dd', 'by-ext-rail-v')
  dd.append(val)
  row.append(dt, dd)
  dl.append(row)
}

function buildChecksumValueCell(m: PackManifest, sha: string): HTMLElement | string {
  if (sha) {
    const wrap = h('span', 'by-ext-sha-inline')
    wrap.append(h('span', '', 'SHA-256 verified · '))
    const btn = h('button', 'by-ext-sha-btn')
    btn.type = 'button'
    btn.title = `Copy SHA-256: ${sha}`
    btn.append(h('code', '', shortenSha(sha)), svgIcon('copy', 'ic'))
    btn.addEventListener('click', () => {
      api.clipboard.write(sha)
      showToast('Copied SHA-256 digest', 'info', { durationMs: 1400 })
    })
    wrap.append(btn)
    return wrap
  }
  if (m.runtimeMode === 'offline-config' || m.runtimeMode === 'external-binary') {
    return 'Embedded declarative manifest (no archive download)'
  }
  return 'Verified against release sidecar SHA-256 checksum on install'
}

function describeExecutionModel(m: PackManifest): string {
  if (m.kind === 'office-editor') {
    return 'Isolated local iframe served over authenticated 127.0.0.1 loopback with strict offline CSP'
  }
  if (m.runtimeMode === 'external-binary') {
    return 'Local stdio JSON-RPC subprocess communicating with external language server binary'
  }
  if (m.runtimeMode === 'offline-config') {
    return 'Pure declarative JSON grammar loaded in-process with zero subprocesses'
  }
  if (m.kind === 'font') {
    return 'Local font face files registered in-process via CSS FontFace (no OS registry mutation)'
  }
  if (m.kind === 'cli-tools') {
    return 'Standalone native executables prepended to integrated terminal PATH'
  }
  if (m.kind === 'shell-env' || m.kind === 'prompt') {
    return 'Isolated shell/prompt runtime launched inside integrated PTY sessions'
  }
  return 'Local declarative extension bundle'
}

function describeNetworkPolicy(m: PackManifest): string {
  if (m.runtimeMode === 'offline-config') {
    return 'Zero network access at install or runtime (embedded offline assets)'
  }
  if (m.runtimeMode === 'external-binary') {
    return 'Zero Byndery runtime network access; relies on locally installed toolchain binary'
  }
  return 'Network access during install/update only; 100% offline during normal execution'
}

function describeIsolationScope(m: PackManifest): string {
  if (m.id === 'msys2-zsh') {
    return 'Local data directory (<local>/packs/msys2-zsh); user-installed pacman packages preserved on repair'
  }
  return `Local data directory (<local>/packs/${m.id}); clean removal via Uninstall`
}

function buildCapabilitiesSpecTable(
  m: PackManifest,
  status: PackStatus
): { heading: string; table: HTMLElement } | null {
  const p = m.provides

  if (p.editorEngine) {
    const eng = p.editorEngine
    const exts = eng.extensions.map((e) => e.toLowerCase().replace(/^\./, ''))
    const docExts = exts.filter((e) => ['docx', 'docm', 'dotx', 'dotm', 'doc', 'odt', 'rtf'].includes(e))
    const sheetExts = exts.filter((e) => ['xlsx', 'xlsm', 'xlsb', 'xls', 'ods'].includes(e))
    const slideExts = exts.filter((e) => ['pptx', 'pptm', 'ppsx', 'potx', 'ppt', 'odp'].includes(e))
    const otherExts = exts.filter(
      (e) => !docExts.includes(e) && !sheetExts.includes(e) && !slideExts.includes(e)
    )

    const rows: [string, string, string, string][] = []
    if (docExts.length) {
      rows.push([
        'Documents',
        docExts.map(dotExt).join(' '),
        eng.name,
        eng.id === 'onlyoffice' ? 'Read / Write · Lossless OOXML · Track Changes' : 'Read / Write · Paginated & Web layout'
      ])
    }
    if (sheetExts.length) {
      rows.push([
        'Spreadsheets',
        sheetExts.map(dotExt).join(' '),
        eng.name,
        eng.id === 'univer-sheets' ? 'Read / Write · 400+ Formulas · Surgical OOXML' : 'Read / Write · Formulas & Charts'
      ])
    }
    if (slideExts.length) {
      rows.push([
        'Presentations',
        slideExts.map(dotExt).join(' '),
        eng.name,
        eng.id === 'pptist' ? 'Read / Write · Slide Canvas · Presenter Mode' : 'Read / Write · Slide Fidelity'
      ])
    }
    if (otherExts.length) {
      rows.push(['Additional formats', otherExts.map(dotExt).join(' '), eng.name, 'Read / Write'])
    }

    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(
      h('th', '', 'Format Group'),
      h('th', '', 'Extensions'),
      h('th', '', 'Editor Mode'),
      h('th', '', 'Capabilities')
    )
    thead.append(htr)
    const tbody = h('tbody')
    for (const [grp, ex, mode, caps] of rows) {
      const tr = h('tr')
      tr.append(h('td', 'is-strong', grp), h('td', 'is-mono', ex), h('td', '', mode), h('td', '', caps))
      tbody.append(tr)
    }
    table.append(thead, tbody)
    return { heading: 'Supported File Formats & Capabilities', table: wrapTable(table) }
  }

  if (p.lsp?.length || p.grammars?.length || p.linters?.length) {
    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(
      h('th', '', 'Component'),
      h('th', '', 'Extensions / Files'),
      h('th', '', 'Mode'),
      h('th', '', 'Capabilities')
    )
    thead.append(htr)
    const tbody = h('tbody')

    for (const l of p.lsp ?? []) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', l.name),
        h('td', 'is-mono', l.extensions.map(dotExt).join(' ')),
        h('td', '', 'LSP (stdio JSON-RPC)'),
        h('td', '', 'Diagnostics, Hover, Completion, Definition, References, Rename')
      )
      tbody.append(tr)
    }
    for (const g of p.grammars ?? []) {
      const files = [...g.extensions.map(dotExt), ...(g.filenames ?? [])].join(' ')
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', g.name),
        h('td', 'is-mono', files),
        h('td', '', 'Declarative Grammar'),
        h('td', '', 'Syntax highlighting, lexical tokenization')
      )
      tbody.append(tr)
    }
    for (const l of p.linters ?? []) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', l.name),
        h('td', 'is-mono', l.extensions.map(dotExt).join(' ')),
        h('td', '', `Linter (${l.format})`),
        h('td', '', 'Inline diagnostics & quick fixes')
      )
      tbody.append(tr)
    }

    table.append(thead, tbody)
    return { heading: 'Supported File Formats & Capabilities', table: wrapTable(table) }
  }

  if (p.fonts?.length) {
    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(h('th', '', 'Font Family'), h('th', '', 'Asset'), h('th', '', 'Weight / Style'), h('th', '', 'Scope'))
    thead.append(htr)
    const tbody = h('tbody')
    for (const f of p.fonts) {
      const w = f.weight ?? 400
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', f.family),
        h('td', 'is-mono', f.file),
        h('td', 'is-mono', `${weightName(w)} ${w}${f.style === 'italic' ? ' Italic' : ''}`),
        h('td', '', 'Terminal & Code Editor')
      )
      tbody.append(tr)
    }
    table.append(thead, tbody)
    return { heading: 'Declared Font Faces & Capabilities', table: wrapTable(table) }
  }

  if (p.bins?.length || p.profiles?.length || p.prompt || p.zshPlugins) {
    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(h('th', '', 'Component'), h('th', '', 'Identifier'), h('th', '', 'Mode'), h('th', '', 'Capabilities'))
    thead.append(htr)
    const tbody = h('tbody')

    for (const b of p.bins ?? []) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', 'CLI executable'),
        h('td', 'is-mono', b),
        h('td', '', 'Terminal PATH'),
        h('td', '', 'Available across integrated terminal sessions')
      )
      tbody.append(tr)
    }
    for (const pr of p.profiles ?? []) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', 'Shell profile'),
        h('td', 'is-mono', pr),
        h('td', '', 'Integrated PTY'),
        h('td', '', 'OSC 133/7 shell integration, command history, folder sync')
      )
      tbody.append(tr)
    }
    if (p.prompt) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', 'Prompt engine'),
        h('td', 'is-mono', p.prompt),
        h('td', '', 'Shell Prompt'),
        h('td', '', p.prompt === 'p10k' ? 'Powerlevel10k + gitstatusd prompt theme' : 'Cross-shell Starship prompt')
      )
      tbody.append(tr)
    }
    if (p.zshPlugins) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', 'Zsh plugins'),
        h('td', 'is-mono', 'zsh-plugins'),
        h('td', '', 'Zsh Runtime'),
        h('td', '', 'Autosuggestions, syntax highlighting, completions, history search')
      )
      tbody.append(tr)
    }
    table.append(thead, tbody)
    return { heading: 'Capabilities & Runtime Integration', table: wrapTable(table) }
  }

  if (status.installedItems?.length) {
    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(h('th', '', 'Kind'), h('th', '', 'Item'), h('th', '', 'Details'))
    thead.append(htr)
    const tbody = h('tbody')
    for (const it of status.installedItems) {
      const tr = h('tr')
      tr.append(h('td', 'is-mono', it.kind), h('td', 'is-strong', it.label), h('td', '', it.detail ?? '—'))
      tbody.append(tr)
    }
    table.append(thead, tbody)
    return { heading: 'Capabilities & Provided Items', table: wrapTable(table) }
  }

  return null
}

function deriveContributedCommands(
  m: PackManifest
): { id: string; title: string; keybinding?: string; surface: string }[] {
  const out: { id: string; title: string; keybinding?: string; surface: string }[] = []
  const p = m.provides

  if (p.editorEngine) {
    out.push(
      { id: 'office.saveDocument', title: `Save file via ${p.editorEngine.name}`, keybinding: 'Ctrl+S', surface: 'Editor' },
      { id: 'office.switchEngine', title: 'Switch active Office editor engine', surface: 'Editor Toolbar' },
      { id: 'office.toggleWatermarks', title: 'Toggle Office watermark visibility', surface: 'Editor Toolbar' }
    )
  }
  if (p.lsp?.length) {
    out.push(
      { id: 'editor.action.goToDefinition', title: 'Go to Definition', keybinding: 'F12', surface: 'Editor' },
      { id: 'editor.action.findReferences', title: 'Find All References', keybinding: 'Shift+F12', surface: 'Editor' },
      { id: 'editor.action.rename', title: 'Rename Symbol', keybinding: 'F2', surface: 'Editor' },
      { id: 'editor.action.nextDiagnostic', title: 'Go to Next Problem', keybinding: 'F8', surface: 'Editor' }
    )
  } else if (p.grammars?.length) {
    out.push({
      id: 'editor.action.gotoSymbol',
      title: 'Go to Symbol in Editor',
      keybinding: 'Ctrl+Shift+O',
      surface: 'Editor'
    })
  }
  if (p.profiles?.length) {
    out.push({
      id: `terminal.newTab.${p.profiles[0]}`,
      title: `New ${p.profiles[0]} terminal tab`,
      keybinding: 'Ctrl+T',
      surface: 'Terminal'
    })
  }
  if (p.fonts?.length && m.id !== 'nerd-symbols') {
    out.push({
      id: 'terminal.applyExtensionFont',
      title: `Set ${p.fonts[0].family} as terminal font`,
      surface: 'Extension Action Bar'
    })
  }
  if (p.bins?.length && m.kind === 'cli-tools') {
    out.push({
      id: 'terminal.exposePackBins',
      title: `Prepend ${p.bins.join(', ')} to integrated terminal PATH`,
      surface: 'Terminal Environment'
    })
  }
  if (p.prompt) {
    out.push({
      id: 'terminal.selectPromptEngine',
      title: `Use ${p.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship'} prompt engine`,
      surface: 'Shell Profile'
    })
  }

  return out
}

function deriveContributedSettings(
  m: PackManifest
): { key: string; description: string; section: string; query?: string; actionLabel?: string }[] {
  const out: { key: string; description: string; section: string; query?: string; actionLabel?: string }[] = []
  const seen = new Set<string>()
  const push = (row: { key: string; description: string; section: string; query?: string; actionLabel?: string }) => {
    if (seen.has(row.key)) return
    seen.add(row.key)
    out.push(row)
  }

  if (m.provides.editorEngine) {
    push({
      key: 'editor.hideOfficeWatermarks',
      description: 'Hide embedded Office watermarks non-destructively when viewing or editing documents.',
      section: 'editor-office',
      actionLabel: 'Office Settings'
    })
  }
  for (const lsp of m.provides.lsp ?? []) {
    push({
      key: `packs.languageBinOverrides.${lsp.command}`,
      description: `Optional explicit executable path override for ${lsp.name}.`,
      section: 'editor-intelligence',
      actionLabel: 'Intelligence Settings'
    })
  }
  if (m.kind === 'language') {
    push({
      key: 'editor.lspEnabled',
      description: 'Enable Language Server Protocol intelligence and diagnostics in the editor.',
      section: 'editor-intelligence',
      actionLabel: 'Intelligence Settings'
    })
  }
  if (m.kind === 'font') {
    push({
      key: 'profileDefaults.fontFamily',
      description: 'Primary monospace font family used by integrated terminal profiles.',
      section: 'terminal-defaults',
      query: 'font',
      actionLabel: 'Terminal Font'
    })
    push({
      key: 'editor.fontFamily',
      description: 'Source typeface used by the code editor.',
      section: 'editor-font',
      actionLabel: 'Editor Font'
    })
  }
  if (m.kind === 'cli-tools') {
    push({
      key: 'packs.addBinsToPath',
      description: 'Prepend installed extension binary directories to integrated terminal PATH.',
      section: 'integrations-mirrors',
      query: 'PATH',
      actionLabel: 'PATH Settings'
    })
  }
  if (m.kind === 'shell-env' || m.kind === 'prompt') {
    push({
      key: 'profileDefaults.promptStyle',
      description: 'Prompt engine preference inherited by terminal profiles.',
      section: 'terminal-shell',
      actionLabel: 'Shell Settings'
    })
  }

  for (const rel of m.relatedSettings ?? []) {
    const key = rel.query ? `${rel.section} (${rel.query})` : rel.section
    if (out.some((x) => x.section === rel.section && x.query === rel.query)) continue
    push({
      key,
      description: `Configure ${rel.label.toLowerCase()} in Byndery Settings.`,
      section: rel.section,
      query: rel.query,
      actionLabel: rel.label
    })
  }

  if (m.runtimeMode === 'bundled') {
    push({
      key: 'packs.mirror',
      description: 'Download mirror region used when installing or updating extension packages.',
      section: 'integrations-mirrors',
      query: 'mirror',
      actionLabel: 'Mirror Settings'
    })
  }

  return out
}

function countFeatureContributions(m: PackManifest): number {
  const p = m.provides
  return (
    (p.grammars?.length ?? 0) +
    (p.lsp?.length ?? 0) +
    (p.linters?.length ?? 0) +
    (p.fonts?.length ?? 0) +
    (p.bins?.length ?? 0) +
    (p.profiles?.length ?? 0) +
    (p.editorEngine ? 1 : 0) +
    (p.prompt ? 1 : 0) +
    (p.zshPlugins ? 1 : 0)
  )
}

function findMatchingProfile(status: PackStatus, profiles: Profile[]): Profile | null {
  return (
    profiles.find((p) => p.packId === status.manifest.id) ??
    profiles.find((p) => (status.manifest.provides.profiles ?? []).includes(p.id)) ??
    null
  )
}

function estimateDownloadBytes(status: PackStatus): number {
  if (typeof status.downloadSizeBytes === 'number' && status.downloadSizeBytes > 0) {
    return status.downloadSizeBytes
  }
  const { artifacts } = selectPlatformArtifacts(status.manifest)
  return artifacts.reduce((acc, a) => acc + (a.size || 0), 0)
}

function formatCompactFootprint(status: PackStatus): string {
  if (status.installed && typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0) {
    return formatByteSize(status.installedSizeBytes)
  }
  const dl = estimateDownloadBytes(status)
  if (dl > 0) return formatByteSize(dl)
  return status.manifest.runtimeMode === 'offline-config' ? 'Offline' : 'External'
}

function formatRuntimeModeLabel(mode?: PackManifest['runtimeMode']): string {
  if (mode === 'offline-config') return 'Offline Declarative'
  if (mode === 'external-binary') return 'External Binary (PATH)'
  return 'Bundled Local Pack'
}

function formatShortRuntimeMode(mode?: PackManifest['runtimeMode']): string {
  if (mode === 'offline-config') return 'Offline'
  if (mode === 'external-binary') return 'External binary'
  return 'Bundled'
}

function formatPlatforms(m: PackManifest): string {
  const keys = Object.keys(m.platforms ?? {})
  if (!keys.length || keys.includes('any')) return 'Windows · macOS · Linux'
  const oses: string[] = []
  if (keys.some((k) => k.startsWith('windows'))) oses.push('Windows')
  if (keys.some((k) => k.startsWith('macos'))) oses.push('macOS')
  if (keys.some((k) => k.startsWith('linux'))) oses.push('Linux')
  return oses.length ? oses.join(' · ') : keys.join(', ')
}

function resolvePrimarySetting(m: PackManifest): PackRelatedSetting | null {
  if (m.relatedSettings?.length) return m.relatedSettings[0]
  switch (m.kind) {
    case 'language':
      return { label: 'Extension Settings', section: 'editor-intelligence' }
    case 'office-editor':
      return { label: 'Extension Settings', section: 'editor-office' }
    case 'font':
      return { label: 'Extension Settings', section: 'terminal-defaults' }
    case 'shell-env':
    case 'prompt':
      return { label: 'Extension Settings', section: 'terminal-shell' }
    case 'cli-tools':
      return { label: 'Extension Settings', section: 'integrations-mirrors' }
    default:
      return null
  }
}

function weightName(w: number): string {
  if (w <= 300) return 'Light'
  if (w === 400) return 'Regular'
  if (w === 500) return 'Medium'
  if (w === 600) return 'Semibold'
  if (w === 700) return 'Bold'
  return 'Heavy'
}
