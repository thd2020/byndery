import type { LspServerStatus } from '../../../shared/api'
import { formatByteSize, formatRelativeTime, isValidTimestamp } from '../../../shared/history'
import { escapeHtml, onUiLocaleChange, rawHtml, t, tHtml, type MessageKey } from '../../../shared/i18n/index.ts'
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

interface PackBadgeDef {
  tone: string
  monogram?: string
  icon?: IconName
  fontFamily?: string
  categoryKey: MessageKey
}

const PACK_BADGE_MAP: Record<string, PackBadgeDef> = {
  'lang-typescript': { tone: '#3178c6', monogram: 'TS', categoryKey: 'settings.ext.cat.languageIntelligence' },
  'lang-python': { tone: '#3b82b6', monogram: 'Py', categoryKey: 'settings.ext.cat.languageIntelligence' },
  'lang-rust': { tone: '#d46a43', monogram: 'Rs', categoryKey: 'settings.ext.cat.languageIntelligence' },
  'lang-go': { tone: '#00a8c6', monogram: 'Go', categoryKey: 'settings.ext.cat.languageIntelligence' },
  'lang-cpp': { tone: '#5c7cfa', monogram: 'C++', categoryKey: 'settings.ext.cat.languageIntelligence' },
  'lang-systems-infra': { tone: '#d9822b', icon: 'code', categoryKey: 'settings.ext.cat.syntaxGrammars' },
  'lang-domain-dsl': { tone: '#2aa198', icon: 'code', categoryKey: 'settings.ext.cat.syntaxGrammars' },
  'office-univer-sheets': { tone: '#1f8b5c', icon: 'fileSheet', categoryKey: 'settings.ext.cat.officeSpreadsheets' },
  'office-umo-editor': { tone: '#2d72d2', icon: 'fileDoc', categoryKey: 'settings.ext.cat.officeDocuments' },
  'office-pptist': { tone: '#d15a3a', icon: 'fileSlide', categoryKey: 'settings.ext.cat.officePresentations' },
  'office-onlyoffice': { tone: '#c95c2d', icon: 'layers', categoryKey: 'settings.ext.cat.officeSuite' },
  'msys2-zsh': { tone: '#2d9d78', icon: 'shellZsh', categoryKey: 'settings.ext.cat.shellEnvironment' },
  clink: { tone: '#5b8def', icon: 'shellCmd', categoryKey: 'settings.ext.cat.shellEnvironment' },
  'zsh-powerlevel10k': { tone: '#c9932e', icon: 'sparkle', categoryKey: 'settings.ext.cat.promptShellUx' },
  starship: { tone: '#d95b7a', icon: 'sparkle', categoryKey: 'settings.ext.cat.promptShellUx' },
  'nerd-symbols': { tone: '#6b859e', monogram: 'NF', categoryKey: 'settings.ext.cat.symbolFont' },
  'jetbrains-mono-nf': {
    tone: '#2e8b99',
    monogram: 'Aa',
    fontFamily: 'JetBrainsMono Nerd Font Mono',
    categoryKey: 'settings.ext.cat.programmingFont'
  },
  'maple-mono-nf-cn': {
    tone: '#c97142',
    monogram: 'Aa',
    fontFamily: 'Maple Mono NF CN',
    categoryKey: 'settings.ext.cat.cjkMonoFont'
  },
  'cli-essentials': { tone: '#3e9266', icon: 'terminal', categoryKey: 'settings.ext.cat.cliUtilities' }
}

export function extensionBadgeSpec(manifest: PackManifest): ExtensionBadgeSpec {
  const exact = PACK_BADGE_MAP[manifest.id]
  if (exact) {
    return {
      tone: exact.tone,
      monogram: exact.monogram,
      icon: exact.icon,
      fontFamily: exact.fontFamily,
      categoryLabel: t(exact.categoryKey)
    }
  }

  const idLow = manifest.id.toLowerCase()
  if (manifest.kind === 'office-editor') {
    const fam = manifest.provides.editorEngine?.family
    if (fam === 'workbook') return { tone: '#1f8b5c', icon: 'fileSheet', categoryLabel: t('settings.ext.cat.officeSpreadsheets') }
    if (fam === 'document') return { tone: '#2d72d2', icon: 'fileDoc', categoryLabel: t('settings.ext.cat.officeDocuments') }
    if (fam === 'presentation') return { tone: '#d15a3a', icon: 'fileSlide', categoryLabel: t('settings.ext.cat.officePresentations') }
    if (fam === 'suite') return { tone: '#c95c2d', icon: 'layers', categoryLabel: t('settings.ext.cat.officeSuite') }
    return { tone: '#2d72d2', icon: 'fileDoc', categoryLabel: t('settings.ext.cat.officeEditor') }
  }
  if (manifest.kind === 'font') {
    return {
      tone: '#6b859e',
      monogram: 'Aa',
      fontFamily: manifest.provides.fonts?.[0]?.family,
      categoryLabel: t('settings.ext.cat.fontFamily')
    }
  }
  if (manifest.kind === 'shell-env') {
    return {
      tone: '#2d9d78',
      icon: idLow.includes('zsh') ? 'shellZsh' : idLow.includes('cmd') ? 'shellCmd' : 'terminal',
      categoryLabel: t('settings.ext.cat.shellEnvironment')
    }
  }
  if (manifest.kind === 'prompt') {
    return { tone: '#c9932e', icon: 'sparkle', categoryLabel: t('settings.ext.cat.promptEngine') }
  }
  if (manifest.kind === 'cli-tools') {
    return { tone: '#3e9266', icon: 'terminal', categoryLabel: t('settings.ext.cat.cliUtilities') }
  }
  if (manifest.kind === 'theme-bundle') {
    return { tone: '#b87a3d', icon: 'palette', categoryLabel: t('settings.ext.cat.colorThemeBundle') }
  }
  return { tone: '#3b82c4', icon: 'code', categoryLabel: t('settings.ext.cat.languageSupport') }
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
  private loaded = false
  private loadError: string | null = null
  private unsubPacks: (() => void) | null = null
  private unsubLocale: (() => void) | null = null

  constructor(private readonly cb: ExtensionDetailCallbacks) {
    this.el.append(h('div', 'vs-ext-loading', t('settings.ext.loading')))
    this.unsubPacks = api.packs.onChanged(() => {
      if (!this.job) void this.load()
    })
    this.unsubLocale = onUiLocaleChange(() => {
      if (this.loaded) this.render()
      else if (this.loadError) {
        this.el.replaceChildren(h('div', 'vs-ext-loading', t('settings.ext.loadError', { error: this.loadError })))
      } else {
        this.el.replaceChildren(h('div', 'vs-ext-loading', t('settings.ext.loading')))
      }
    })
    void this.load()
  }

  dispose(): void {
    this.unsubPacks?.()
    this.unsubPacks = null
    this.unsubLocale?.()
    this.unsubLocale = null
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
      this.loaded = true
      this.loadError = null
      this.render()
    } catch (err) {
      this.loadError = String(err)
      this.el.replaceChildren(h('div', 'vs-ext-loading', t('settings.ext.loadError', { error: this.loadError })))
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
      this.el.append(h('div', 'vs-ext-loading', t('settings.ext.notFound', { id: this.cb.packId })))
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
    const publisher = m.publisher?.trim() || (m.official ? 'Byndery' : t('settings.ext.publisherThirdParty'))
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
    idBtn.title = t('settings.ext.copyIdTitle', { id: identifier })
    idBtn.append(h('code', 'by-ext-id-code', identifier), svgIcon('copy', 'ic by-ext-id-copy'))
    idBtn.addEventListener('click', () => {
      api.clipboard.write(identifier)
      showToast(t('settings.ext.copiedId', { id: identifier }), 'info', { durationMs: 1400 })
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
        status.supported ? t('common.install') : t('settings.ext.unsupportedOs')
      )
      installBtn.type = 'button'
      installBtn.disabled = !status.supported || busy
      installBtn.addEventListener('click', () => void this.runInstallOrRepair(false))
      actions.append(installBtn)

      if (primarySetting) {
        const cfgBtn = h('button', 'by-ext-btn')
        cfgBtn.type = 'button'
        cfgBtn.append(svgIcon('sliders', 'ic'), h('span', '', t('settings.ext.extensionSettings')))
        cfgBtn.addEventListener('click', () => this.openSettingsTarget(primarySetting.section, primarySetting.query))
        actions.append(cfgBtn)
      }

      if (!m.official) {
        const rmBtn = h('button', 'by-ext-btn is-danger', t('common.remove'))
        rmBtn.type = 'button'
        rmBtn.disabled = busy
        rmBtn.addEventListener('click', () => void this.removeCustom())
        actions.append(rmBtn)
      }
    } else {
      if (status.updateAvailable) {
        const upBtn = h('button', 'by-ext-btn is-primary', t('settings.ext.updateVersion', { version: m.version }))
        upBtn.type = 'button'
        upBtn.disabled = busy
        upBtn.addEventListener('click', () => void this.runInstallOrRepair(false))
        actions.append(upBtn)
      } else if (!status.healthy) {
        const repBtn = h('button', 'by-ext-btn is-warn', t('common.repair'))
        repBtn.type = 'button'
        repBtn.disabled = busy
        repBtn.addEventListener('click', () => void this.runInstallOrRepair(true))
        actions.append(repBtn)
      } else {
        this.appendQuickPrimaryButton(actions, status, st)
      }

      const unBtn = h('button', 'by-ext-btn is-danger', t('common.uninstall'))
      unBtn.type = 'button'
      unBtn.disabled = busy
      unBtn.addEventListener('click', () => void this.uninstall())
      actions.append(unBtn)

      if (status.healthy && !status.updateAvailable) {
        const reBtn = h('button', 'by-ext-btn', t('settings.ext.reinstall'))
        reBtn.type = 'button'
        reBtn.disabled = busy
        reBtn.addEventListener('click', () => void this.runInstallOrRepair(true))
        actions.append(reBtn)
      }

      if (status.installPath) {
        const openBtn = h('button', 'by-ext-btn')
        openBtn.type = 'button'
        openBtn.title = toOsPath(status.installPath)
        openBtn.append(svgIcon('folderOpen', 'ic'), h('span', '', t('settings.ext.openFolder')))
        openBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))
        actions.append(openBtn)
      }

      if (primarySetting) {
        const cfgBtn = h('button', 'by-ext-btn')
        cfgBtn.type = 'button'
        cfgBtn.append(svgIcon('sliders', 'ic'), h('span', '', t('settings.ext.extensionSettings')))
        cfgBtn.addEventListener('click', () => this.openSettingsTarget(primarySetting.section, primarySetting.query))
        actions.append(cfgBtn)
      }

      const verifyBtn = h('button', 'by-ext-btn')
      verifyBtn.type = 'button'
      verifyBtn.disabled = busy || this.verifying
      verifyBtn.append(
        svgIcon('shield', 'ic'),
        h('span', '', this.verifying ? t('settings.ext.verifying') : t('settings.ext.verifyIntegrity'))
      )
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
      const stageLabel = formatStageLabel(this.job.stage)
      top.append(
        h('span', '', `${stageLabel} · ${pct}%${bytesBit}${this.job.message ? ` — ${this.job.message}` : ''}`)
      )
      const cancelBtn = h('button', 'vs-btn vs-btn-xs', this.canceling ? t('settings.ext.canceling') : t('common.cancel'))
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
    nav.setAttribute('aria-label', t('settings.ext.tabsAria'))

    const tabs: { id: DetailTab; label: string; count?: number; warnDot?: boolean }[] = [
      { id: 'details', label: t('settings.ext.tabDetails') },
      { id: 'features', label: t('settings.ext.tabFeatures'), count: contribCount },
      { id: 'runtime', label: t('settings.ext.tabRuntime'), warnDot: runtimeAttention }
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
    overviewSec.append(h('h2', 'by-ext-h2', t('settings.ext.technicalOverview')))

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
      copy.innerHTML = tHtml('settings.ext.missingLspNotice', {
        commands: rawHtml(`<code class="by-ext-inline-code">${escapeHtml(missingCmds.join(', '))}</code>`)
      })
      const jumpBtn = h('button', 'by-ext-text-link', t('settings.ext.configureInRuntime'))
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
    secModel.append(h('h2', 'by-ext-h2', t('settings.ext.offlineSecurityModel')))
    const { artifacts } = selectPlatformArtifacts(m)
    const primarySha = artifacts.find((a) => a.sha256 && a.sha256.length >= 32)?.sha256 ?? ''
    const secRows: [string, HTMLElement | string][] = [
      [t('settings.ext.executionModel'), describeExecutionModel(m)],
      [t('settings.ext.networkPolicy'), describeNetworkPolicy(m)],
      [t('settings.ext.integrityVerification'), buildChecksumValueCell(m, primarySha)],
      [t('settings.ext.isolationScope'), describeIsolationScope(m)]
    ]
    secModel.append(buildKvTable(secRows))
    main.append(secModel)

    // 4. Operational Reference (tabular rendering of usageTips, zero marketing cards)
    if (m.usageTips?.length) {
      const refSec = h('section', 'by-ext-sec')
      refSec.append(h('h2', 'by-ext-h2', t('settings.ext.operationalReference')))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.colTopic')),
        h('th', '', t('settings.ext.colSpecification')),
        h('th', '', t('settings.ext.colTriggerSettings'))
      )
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
          const link = h('button', 'by-ext-text-link', t('settings.title'))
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
    licSec.append(h('h2', 'by-ext-h2', t('settings.ext.licenseAttribution')))

    const engineNotice = m.provides.editorEngine?.licenseNotice?.trim()
    const isCopyleft = /\bA?GPL\b/i.test(m.license ?? '')
    const licBox = h('div', `by-ext-license-box${isCopyleft || engineNotice ? ' is-notice' : ''}`)

    const licHead = h('div', 'by-ext-license-head')
    licHead.append(
      h('span', 'by-ext-license-label', t('settings.ext.spdxLicense')),
      h('code', 'by-ext-inline-code', m.license?.trim() || t('settings.ext.unspecified'))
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
      t('settings.ext.defaultLicenseNotice', {
        name: m.name,
        license: m.license || t('settings.ext.upstreamLicense'),
        publisher: m.publisher?.trim() || (m.official ? 'Byndery' : t('settings.ext.itsPublisher'))
      })
    licBox.append(h('p', 'by-ext-license-body', noticeCopy))

    licSec.append(licBox)
    main.append(licSec)
  }

  private buildFontSpecimenSection(status: PackStatus): HTMLElement {
    const fonts = status.manifest.provides.fonts ?? []
    const primaryFamily = fonts[0]?.family ?? status.manifest.name
    const isSymbols = status.manifest.id === 'nerd-symbols' || /\bsymbols\b/i.test(primaryFamily)

    const sec = h('section', 'by-ext-sec')
    sec.append(h('h2', 'by-ext-h2', t('settings.ext.typefaceSpecimen')))

    const wrap = h('div', 'by-ext-font-specimen')
    const sample = h('pre', 'by-font-sample')
    if (status.installed) {
      sample.style.fontFamily = `"${primaryFamily}", var(--font-mono)`
      sample.style.fontVariantLigatures = 'contextual'
    }
    sample.textContent = isSymbols
      ? [t('settings.ext.symbolsSampleLine1'), t('settings.ext.symbolsSampleLine2')].join('\n')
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
      wrap.append(h('div', 'by-font-note', t('settings.ext.fontFallbackNote', { name: status.manifest.name })))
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
      sec.append(buildSectionHeading(t('settings.ext.feat.editorModes'), 1))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colEngineId')),
        h('th', '', t('settings.ext.feat.colMode')),
        h('th', '', t('settings.ext.feat.colFamily')),
        h('th', '', t('settings.ext.feat.colFileAssociations')),
        h('th', '', t('settings.ext.feat.colEntryPoint'))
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
      sec.append(buildSectionHeading(t('settings.ext.feat.syntaxGrammars'), p.grammars.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colLanguageId')),
        h('th', '', t('settings.ext.feat.colDisplayName')),
        h('th', '', t('settings.ext.feat.colExtensionsFilenames')),
        h('th', '', t('settings.ext.feat.colGrammarAsset'))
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
      sec.append(buildSectionHeading(t('settings.ext.feat.languageServers'), p.lsp.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colServer')),
        h('th', '', t('settings.ext.feat.colCommandArgs')),
        h('th', '', t('settings.ext.feat.colLanguages')),
        h('th', '', t('settings.ext.feat.colRootMarkers'))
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
      sec.append(buildSectionHeading(t('settings.ext.feat.staticLinters'), p.linters.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colLinter')),
        h('th', '', t('settings.ext.feat.colCommandArgs')),
        h('th', '', t('settings.ext.feat.colFormat')),
        h('th', '', t('settings.ext.feat.colLanguages'))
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
      sec.append(buildSectionHeading(t('settings.ext.feat.cliBinaries'), p.bins.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colExecutable')),
        h('th', '', t('settings.ext.feat.colTargetPath')),
        h('th', '', t('settings.ext.feat.colScope'))
      )
      thead.append(htr)
      const tbody = h('tbody')
      for (const bin of p.bins) {
        const tr = h('tr')
        tr.append(
          h('td', 'is-mono is-strong', bin),
          h('td', 'is-mono', `packs/bin/${bin}`),
          h('td', '', t('settings.ext.feat.integratedTerminalPath'))
        )
        tbody.append(tr)
      }
      table.append(thead, tbody)
      sec.append(wrapTable(table))
      main.append(sec)
    }

    if (p.fonts?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading(t('settings.ext.feat.fontFaces'), p.fonts.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colFamily')),
        h('th', '', t('settings.ext.feat.colWeight')),
        h('th', '', t('settings.ext.feat.colStyle')),
        h('th', '', t('settings.ext.feat.colAssetFile'))
      )
      thead.append(htr)
      const tbody = h('tbody')
      for (const f of p.fonts) {
        const w = f.weight ?? 400
        const tr = h('tr')
        tr.append(
          h('td', 'is-strong', f.family),
          h('td', 'is-mono', `${w} (${weightName(w)})`),
          h('td', '', f.style === 'italic' ? t('settings.ext.feat.styleItalic') : t('settings.ext.feat.styleNormal')),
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
          rows.push([t('settings.ext.feat.shellProfile'), pr, t('settings.ext.feat.shellProfileDesc')])
        }
      }
      if (p.prompt) {
        rows.push([
          t('settings.ext.feat.promptEngine'),
          p.prompt,
          p.prompt === 'p10k' ? t('settings.ext.feat.p10kDesc') : t('settings.ext.feat.starshipDesc')
        ])
      }
      if (p.zshPlugins) {
        rows.push([t('settings.ext.feat.zshPlugins'), 'zsh-plugins/*', t('settings.ext.feat.zshPluginsDesc')])
      }
      const sec = h('section', 'by-ext-sec')
      sec.append(buildSectionHeading(t('settings.ext.feat.shellPromptIntegration'), rows.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colContribution')),
        h('th', '', t('settings.ext.feat.colIdentifier')),
        h('th', '', t('settings.ext.feat.colDescription'))
      )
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
      sec.append(buildSectionHeading(t('settings.ext.feat.commands'), commands.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colCommand')),
        h('th', '', t('settings.ext.feat.colTitle')),
        h('th', '', t('settings.ext.feat.colTrigger'))
      )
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
      sec.append(buildSectionHeading(t('settings.ext.feat.settings'), settingsRows.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colSetting')),
        h('th', '', t('settings.ext.feat.colDescription')),
        h('th', '', t('settings.ext.feat.colNavigate'))
      )
      thead.append(htr)
      const tbody = h('tbody')
      for (const row of settingsRows) {
        const tr = h('tr')
        tr.append(h('td', 'is-mono is-nowrap', row.key), h('td', '', row.description))
        const actTd = h('td', 'is-nowrap')
        const btn = h('button', 'by-ext-text-link')
        btn.type = 'button'
        btn.append(h('span', '', row.actionLabel || t('settings.ext.feat.openSettings')), svgIcon('arrowUpRight', 'ic'))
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
      sec.append(buildSectionHeading(t('settings.ext.feat.providedItems'), status.installedItems.length))
      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colKind')),
        h('th', '', t('settings.ext.feat.colItem')),
        h('th', '', t('settings.ext.feat.colDetails'))
      )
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
    headRow.append(h('h2', 'by-ext-h2', t('settings.ext.runtime.heading')))
    const refreshBtn = h('button', 'vs-btn vs-btn-xs')
    refreshBtn.type = 'button'
    refreshBtn.disabled = this.verifying
    refreshBtn.append(
      svgIcon('refresh', 'ic'),
      h('span', '', this.verifying ? t('settings.ext.runtime.checking') : t('settings.ext.runtime.recheck'))
    )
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
      ? t('settings.ext.runtime.installedAt', {
          relative: formatRelativeTime(status.installedAt),
          date: new Date(status.installedAt).toISOString().slice(0, 10)
        })
      : ''
    versionCell.textContent = status.installed
      ? `v${status.installedVersion || m.version}${installedAtBit}`
      : t('settings.ext.runtime.notInstalledVersion', { version: m.version })

    const locationCell = h('div', 'by-ext-path-cell')
    if (status.installed && status.installPath) {
      const nativePath = toOsPath(status.installPath)
      const pathCode = h('code', 'by-ext-path-code', nativePath)
      pathCode.title = nativePath

      const copyIconBtn = h('button', 'by-ext-icon-btn')
      copyIconBtn.type = 'button'
      copyIconBtn.title = t('settings.ext.runtime.copyDiskPath')
      copyIconBtn.setAttribute('aria-label', t('settings.ext.runtime.copyDiskPath'))
      copyIconBtn.append(svgIcon('copy', 'ic'))
      copyIconBtn.addEventListener('click', () => {
        api.clipboard.write(nativePath)
        showToast(t('settings.ext.runtime.copiedInstallPath'), 'info', { durationMs: 1400 })
      })

      const openIconBtn = h('button', 'by-ext-icon-btn')
      openIconBtn.type = 'button'
      openIconBtn.title = t('settings.ext.runtime.openFolderTitle')
      openIconBtn.setAttribute('aria-label', t('settings.ext.runtime.openFolderTitle'))
      openIconBtn.append(svgIcon('folderOpen', 'ic'))
      openIconBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))

      locationCell.append(pathCode, copyIconBtn, openIconBtn)
    } else {
      locationCell.append(h('span', 'by-ext-muted', t('settings.ext.runtime.notInstalledOnDisk')))
    }

    const archiveFootprint =
      dlBytes > 0
        ? formatByteSize(dlBytes)
        : m.runtimeMode === 'offline-config'
          ? t('settings.ext.runtime.embeddedOfflineBytes')
          : '0 B'
    const diskFootprint =
      status.installed && typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0
        ? formatByteSize(status.installedSizeBytes)
        : status.installed
          ? t('settings.ext.runtime.minimalBytes', { limit: '< 1 KB' })
          : '—'

    const shaCell = h('div', 'by-ext-sha-cell')
    const verifyText = status.installed
      ? status.healthy
        ? t('settings.ext.runtime.verified')
        : t('settings.ext.runtime.missingFilesCount', { count: status.missing.length })
      : primarySha
        ? t('settings.ext.runtime.shaPinned')
        : t('settings.ext.runtime.shaSidecar')
    shaCell.append(h('span', '', verifyText))
    if (primarySha) {
      const shaBtn = h('button', 'by-ext-sha-btn')
      shaBtn.type = 'button'
      shaBtn.title = t('settings.ext.runtime.copyShaTitle', { sha: primarySha })
      shaBtn.append(h('code', '', shortenSha(primarySha)), svgIcon('copy', 'ic'))
      shaBtn.addEventListener('click', () => {
        api.clipboard.write(primarySha)
        showToast(t('settings.ext.runtime.copiedSha'), 'info', { durationMs: 1400 })
      })
      shaCell.append(shaBtn)
    }
    if (this.lastVerification) {
      shaCell.append(
        h('span', 'by-ext-muted', t('settings.ext.runtime.checkedAt', { time: formatClockTime(this.lastVerification.timestamp) }))
      )
    }

    diagSec.append(
      buildKvTable([
        [t('settings.ext.runtime.kvInstallStatus'), statusCell],
        [t('settings.ext.runtime.kvRuntimeMode'), formatRuntimeModeLabel(m.runtimeMode)],
        [t('settings.ext.runtime.kvVersion'), versionCell],
        [t('settings.ext.runtime.kvDiskLocation'), locationCell],
        [t('settings.ext.runtime.kvArchiveFootprint'), h('code', 'by-ext-mono-val', archiveFootprint)],
        [t('settings.ext.runtime.kvDiskFootprint'), h('code', 'by-ext-mono-val', diskFootprint)],
        [t('settings.ext.runtime.kvShaVerification'), shaCell]
      ])
    )
    main.append(diagSec)

    // 2. Missing or Damaged Files Alert
    if (status.installed && (!status.healthy || status.missing.length > 0)) {
      const warnSec = h('section', 'by-ext-sec')
      const box = h('div', 'by-ext-missing-box')
      const top = h('div', 'by-ext-missing-top')
      const left = h('div', 'by-ext-missing-title')
      left.append(svgIcon('warning', 'ic'), h('strong', '', t('settings.ext.runtime.missingDamaged')))
      const repairBtn = h('button', 'by-ext-btn is-warn', t('common.repair'))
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
      itemsSec.append(buildSectionHeading(t('settings.ext.runtime.installedInventory'), status.installedItems.length))

      const table = h('table', 'by-ext-table')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.feat.colKind')),
        h('th', '', t('settings.ext.feat.colItem')),
        h('th', '', t('settings.ext.runtime.colStatus')),
        h('th', '', t('settings.ext.runtime.colPath'))
      )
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
        stInline.append(d, h('span', '', active ? t('settings.ext.runtime.itemActive') : t('settings.ext.runtime.itemMissing')))
        stTd.append(stInline)
        tr.append(stTd)

        const pathTd = h('td')
        if (item.path) {
          const osPath = toOsPath(item.path)
          const pathBtn = h('button', 'by-hist-path-btn')
          pathBtn.type = 'button'
          pathBtn.title = t('settings.ext.runtime.copyPathTitle', { path: osPath })
          pathBtn.append(h('code', 'by-hist-path-text', osPath), svgIcon('copy', 'ic by-hist-path-copy'))
          pathBtn.addEventListener('click', () => {
            api.clipboard.write(osPath)
            showToast(t('settings.ext.runtime.copiedItemPath'), 'info', { durationMs: 1400 })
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
        buildSectionHeading(t('settings.ext.runtime.preservedPackages'), status.extraPackages.length),
        h('p', 'by-ext-prose-muted', t('settings.ext.runtime.preservedPackagesDesc'))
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
    sec.append(buildSectionHeading(t('settings.ext.runtime.lspProbes'), lspStates.length))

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
      const label = live?.running
        ? t('settings.ext.runtime.lspRunning')
        : live?.available
          ? t('settings.ext.runtime.lspBinaryReady')
          : t('settings.ext.runtime.lspNotFound')
      const stEl = h('span', `by-ext-status-inline ${tone}`)
      const dot = h('span', 'by-ext-status-indicator-dot')
      dot.setAttribute('aria-hidden', 'true')
      stEl.append(dot, h('span', '', label))
      head.append(title, stEl)
      block.append(head)

      if (live?.resolvedPath) {
        const osPath = toOsPath(live.resolvedPath)
        const pathRow = h('div', 'by-ext-probe-row')
        pathRow.append(h('span', 'by-ext-probe-key', t('settings.ext.runtime.resolvedBinary')))
        const pathBtn = h('button', 'by-hist-path-btn')
        pathBtn.type = 'button'
        pathBtn.title = t('settings.ext.runtime.copyBinaryTitle', { path: osPath })
        pathBtn.append(h('code', 'by-hist-path-text', osPath), svgIcon('copy', 'ic by-hist-path-copy'))
        pathBtn.addEventListener('click', () => {
          api.clipboard.write(osPath)
          showToast(t('settings.ext.runtime.copiedBinaryPath'), 'info', { durationMs: 1400 })
        })
        pathRow.append(pathBtn)
        block.append(pathRow)
      } else if (spec.installCommand) {
        const instRow = h('div', 'by-ext-probe-install')
        instRow.append(h('code', 'by-lsp-install-code', `$ ${spec.installCommand}`))
        const btns = h('div', 'by-lsp-install-btns')
        const copyBtn = h('button', 'vs-btn vs-btn-xs', t('common.copy'))
        copyBtn.type = 'button'
        copyBtn.addEventListener('click', () => {
          api.clipboard.write(spec.installCommand!)
          showToast(t('settings.ext.runtime.copiedInstallCmd'), 'success', { durationMs: 1500 })
        })
        const runBtn = h('button', 'vs-btn vs-btn-primary vs-btn-xs')
        runBtn.type = 'button'
        runBtn.append(svgIcon('play', 'ic'), h('span', '', t('settings.ext.runtime.run')))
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
      ovIn.placeholder = t('settings.ext.runtime.overridePlaceholder', { command: spec.command })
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

      const browseBtn = h('button', 'vs-btn vs-btn-xs', t('settings.browse'))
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
        const resetBtn = h('button', 'vs-btn vs-btn-xs', t('common.reset'))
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
      h('span', '', t('settings.ext.runtime.diagDrawer'))
    )
    details.append(summary)

    const body = h('div', 'by-ext-diag-body')

    // 1. Active mirror readout + latency probe
    const mirrorLine = h('div', 'by-ext-diag-row')
    const mirrorInfo = h('div', 'by-ext-diag-meta')
    const mirrorVal = st.effective.packs.mirror || 'auto'
    const customUrl = st.effective.packs.customMirrorUrl?.trim()
    mirrorInfo.append(
      h('span', 'by-ext-diag-k', t('settings.ext.runtime.mirrorSource')),
      h('code', 'by-ext-inline-code', mirrorVal),
      ...(mirrorVal === 'custom' && customUrl ? [h('code', 'by-ext-inline-code', customUrl)] : [])
    )
    const mirrorActions = h('div', 'by-ext-diag-actions')
    const probeBtn = h(
      'button',
      'vs-btn vs-btn-xs',
      this.mirrorProbing ? t('settings.ext.runtime.probing') : t('settings.ext.runtime.testMirrorLatency')
    )
    probeBtn.type = 'button'
    probeBtn.disabled = this.mirrorProbing
    probeBtn.addEventListener('click', async () => {
      this.mirrorProbing = true
      this.mirrorProbeResult = t('settings.ext.runtime.probingMirrors')
      this.render()
      try {
        const results: MirrorProbeResult[] = await api.packs.probeMirrors()
        this.mirrorProbeResult = results
          .map(
            (r) =>
              `${r.preset === 'china' ? t('settings.packs.mirrorChina') : t('settings.packs.mirrorGlobal')}: ${r.latencyMs != null ? `${r.latencyMs}ms` : t('settings.ext.runtime.unreachable')}${r.recommended ? t('settings.ext.runtime.fastestLower') : ''}`
          )
          .join('  ·  ')
      } catch (err) {
        this.mirrorProbeResult = t('settings.ext.runtime.probeFailed', { error: String(err) })
      } finally {
        this.mirrorProbing = false
        this.render()
      }
    })
    const cfgLink = h('button', 'by-ext-text-link', t('settings.ext.runtime.mirrorSettings'))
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
      const subHead = h('div', 'by-ext-diag-subhead', t('settings.ext.runtime.declaredArtifacts', { platform: platformKey }))
      const table = h('table', 'by-ext-table is-compact')
      const thead = h('thead')
      const htr = h('tr')
      htr.append(
        h('th', '', t('settings.ext.runtime.colFilename')),
        h('th', '', t('settings.ext.feat.colFormat')),
        h('th', '', t('settings.ext.runtime.colSize')),
        h('th', '', t('settings.ext.runtime.colSha256'))
      )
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
          btn.title = t('settings.ext.runtime.copyShaTitle', { sha: a.sha256 })
          btn.append(h('code', '', shortenSha(a.sha256)), svgIcon('copy', 'ic'))
          btn.addEventListener('click', () => {
            api.clipboard.write(a.sha256)
            showToast(t('settings.ext.runtime.copiedArtifactSha'), 'info', { durationMs: 1400 })
          })
          shaTd.append(btn)
        } else {
          shaTd.append(h('span', 'by-ext-muted', t('settings.ext.runtime.sidecar')))
        }
        tr.append(shaTd)
        tbody.append(tr)
      }
      table.append(thead, tbody)
      body.append(subHead, wrapTable(table))
    }

    // 3. Offline / Custom Manifest registration
    const customLabel = h('div', 'by-ext-diag-subhead', t('settings.ext.runtime.registerCustomManifest'))
    const customRow = h('div', 'by-ext-diag-custom-row')
    const customIn = h('input', 'vs-input by-ext-diag-input')
    customIn.type = 'text'
    customIn.placeholder = t('settings.ext.runtime.manifestPlaceholder')
    customIn.spellcheck = false

    const browseBtn = h('button', 'vs-btn vs-btn-xs', t('settings.browse'))
    browseBtn.type = 'button'
    browseBtn.addEventListener('click', async () => {
      const picked = await api.workspace.pickFile([
        { name: t('settings.ext.runtime.manifestFilterName'), extensions: ['json'] }
      ])
      if (picked) customIn.value = picked
    })

    const addBtn = h('button', 'vs-btn vs-btn-primary vs-btn-xs', t('settings.ext.runtime.addManifest'))
    addBtn.type = 'button'
    addBtn.addEventListener('click', async () => {
      const src = customIn.value.trim()
      if (!src) return
      if (/^http:\/\//i.test(src)) {
        showToast(t('settings.ext.runtime.httpsOrLocalWarn'), 'warn')
        return
      }
      addBtn.disabled = true
      try {
        const added = await api.packs.addCustom(src)
        customIn.value = ''
        this.cb.onPacksChanged?.()
        window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
        showToast(t('settings.ext.runtime.addedManifestToast', { name: added.manifest.name }), 'success')
      } catch (err) {
        showToast(t('settings.ext.runtime.addManifestError'), 'error', { detail: String(err) })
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
          t('settings.ext.runtime.diagFootnote', { id: status.manifest.id, platform: platformKey })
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
    const publisher = m.publisher?.trim() || (m.official ? 'Byndery' : t('settings.ext.publisherThirdParty'))
    const stateInfo = resolveStatusIndicator(status, hasMissingLsp)
    const { artifacts } = selectPlatformArtifacts(m)
    const primarySha = artifacts.find((a) => a.sha256 && a.sha256.length >= 32)?.sha256 ?? ''

    const rail = h('aside', 'by-ext-rail')
    rail.setAttribute('aria-label', t('settings.ext.rail.aria'))

    // Section 1: Installation
    const instSec = h('section', 'by-ext-rail-sec')
    instSec.append(h('h3', 'by-ext-rail-title', t('settings.ext.rail.installation')))
    const instDl = h('dl', 'by-ext-rail-dl')

    const stVal = h('span', `by-ext-status-inline is-${stateInfo.tone}`)
    const stDot = h('span', 'by-ext-status-indicator-dot')
    stDot.setAttribute('aria-hidden', 'true')
    stVal.append(stDot, h('span', '', stateInfo.label))
    appendRailRow(instDl, t('settings.ext.rail.status'), stVal)
    appendRailRow(instDl, t('settings.ext.rail.version'), h('code', 'by-ext-rail-mono', `v${status.installedVersion || m.version}`))
    appendRailRow(instDl, t('settings.ext.rail.size'), h('code', 'by-ext-rail-mono', formatCompactFootprint(status)))

    if (status.installed && status.installPath) {
      const nativePath = toOsPath(status.installPath)
      const locWrap = h('div', 'by-ext-rail-loc')
      const shortName = nativePath.split(/[\\/]/).filter(Boolean).pop() || nativePath
      const code = h('code', 'by-ext-rail-loc-text', shortName)
      code.title = nativePath

      const copyBtn = h('button', 'by-ext-icon-btn')
      copyBtn.type = 'button'
      copyBtn.title = t('settings.ext.runtime.copyPathTitle', { path: nativePath })
      copyBtn.setAttribute('aria-label', t('settings.ext.rail.copyInstallPathAria'))
      copyBtn.append(svgIcon('copy', 'ic'))
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(nativePath)
        showToast(t('settings.ext.runtime.copiedInstallPath'), 'info', { durationMs: 1400 })
      })

      const openBtn = h('button', 'by-ext-icon-btn')
      openBtn.type = 'button'
      openBtn.title = t('settings.ext.rail.openInstallFolder')
      openBtn.setAttribute('aria-label', t('settings.ext.rail.openInstallFolder'))
      openBtn.append(svgIcon('folderOpen', 'ic'))
      openBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))

      locWrap.append(code, copyBtn, openBtn)
      appendRailRow(instDl, t('settings.ext.rail.location'), locWrap)
    } else {
      appendRailRow(instDl, t('settings.ext.rail.location'), h('span', 'by-ext-muted', '—'))
    }
    instSec.append(instDl)
    rail.append(instSec)

    // Section 2: Categories
    const catSec = h('section', 'by-ext-rail-sec')
    catSec.append(h('h3', 'by-ext-rail-title', t('settings.ext.rail.categories')))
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
    resSec.append(h('h3', 'by-ext-rail-title', t('settings.ext.rail.resources')))
    const resList = h('div', 'by-ext-rail-links')

    if (m.homepage && /^https?:\/\//i.test(m.homepage.trim())) {
      const url = m.homepage.trim()
      const repoBtn = h('button', 'by-ext-rail-link')
      repoBtn.type = 'button'
      repoBtn.title = url
      const isRepo = /github\.com|gitlab\.com|codeberg\.org/i.test(url)
      repoBtn.append(
        svgIcon('externalLink', 'ic'),
        h('span', 'by-ext-rail-link-text', isRepo ? t('settings.ext.rail.upstreamRepo') : t('settings.ext.rail.projectHomepage'))
      )
      repoBtn.addEventListener('click', () => api.fs.openExternal(url))
      resList.append(repoBtn)
    }

    const licBtn = h('button', 'by-ext-rail-link')
    licBtn.type = 'button'
    licBtn.title = t('settings.ext.rail.viewLicenseTitle', { license: m.license || t('settings.ext.unspecified') })
    licBtn.append(
      svgIcon('fileCert', 'ic'),
      h('span', 'by-ext-rail-link-text', t('settings.ext.rail.license')),
      h('code', 'by-ext-rail-link-meta', m.license?.trim() || '—')
    )
    licBtn.addEventListener('click', () => this.switchTab('details', '#by-ext-license-sec'))
    resList.append(licBtn)

    const shaBtn = h('button', 'by-ext-rail-link')
    shaBtn.type = 'button'
    if (primarySha) {
      shaBtn.title = t('settings.ext.runtime.copyShaTitle', { sha: primarySha })
      shaBtn.append(
        svgIcon('shield', 'ic'),
        h('span', 'by-ext-rail-link-text', t('settings.ext.rail.checksum')),
        h('code', 'by-ext-rail-link-meta', primarySha.slice(0, 8))
      )
      shaBtn.addEventListener('click', () => {
        api.clipboard.write(primarySha)
        showToast(t('settings.ext.rail.copiedChecksum'), 'info', { durationMs: 1400 })
      })
    } else {
      shaBtn.title = t('settings.ext.rail.inspectVerificationTitle')
      shaBtn.append(
        svgIcon('shield', 'ic'),
        h('span', 'by-ext-rail-link-text', t('settings.ext.rail.checksum')),
        h('code', 'by-ext-rail-link-meta', m.runtimeMode === 'offline-config' ? t('settings.ext.rail.offline') : t('settings.ext.runtime.sidecar'))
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
    infoSec.append(h('h3', 'by-ext-rail-title', t('settings.ext.rail.moreInfo')))
    const infoDl = h('dl', 'by-ext-rail-dl')

    const idValBtn = h('button', 'by-ext-rail-copy-val')
    idValBtn.type = 'button'
    idValBtn.title = t('settings.ext.rail.copyIdentifierTitle', { id: identifier })
    idValBtn.append(h('code', '', identifier))
    idValBtn.addEventListener('click', () => {
      api.clipboard.write(identifier)
      showToast(t('settings.ext.copiedId', { id: identifier }), 'info', { durationMs: 1400 })
    })

    appendRailRow(infoDl, t('settings.ext.rail.identifier'), idValBtn)
    appendRailRow(infoDl, t('settings.ext.rail.publisher'), h('span', 'by-ext-rail-text', publisher))
    appendRailRow(infoDl, t('settings.ext.rail.runtime'), h('span', 'by-ext-rail-text', formatShortRuntimeMode(m.runtimeMode)))
    appendRailRow(infoDl, t('settings.ext.rail.platforms'), h('span', 'by-ext-rail-text', formatPlatforms(m)))
    appendRailRow(infoDl, t('settings.ext.rail.source'), h('span', 'by-ext-rail-text', m.official ? t('settings.ext.rail.official') : t('settings.ext.rail.custom')))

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
        const btn = h('button', 'by-ext-btn is-primary', t('settings.ext.setTerminalFont'))
        btn.type = 'button'
        btn.addEventListener('click', async () => {
          await api.settings.set(['profileDefaults', 'fontFamily'], family)
          showToast(t('settings.ext.terminalFontSetToast', { family }), 'success')
          this.render()
        })
        bar.append(btn)
      }
    } else if (m.kind === 'theme-bundle' && this.cb.onOpenSchemes) {
      const btn = h('button', 'by-ext-btn is-primary', t('settings.toc.colorSchemes'))
      btn.type = 'button'
      btn.addEventListener('click', () => this.cb.onOpenSchemes?.())
      bar.append(btn)
    } else if (m.kind === 'shell-env') {
      const prof = findMatchingProfile(status, st.profiles)
      if (prof && this.cb.onOpenNewWindow) {
        const btn = h('button', 'by-ext-btn is-primary', t('settings.ext.launchProfile', { name: prof.name }))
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
          summary = t('settings.ext.verifyNotInstalled')
        } else if (!next.healthy || next.missing.length > 0) {
          summary = t('settings.ext.verifyMissingFiles', { count: next.missing.length })
        } else if (missingLsps.length > 0) {
          summary = t('settings.ext.verifyMissingLsp', { commands: missingLsps.join(', ') })
        } else {
          const itemCount = next.installedItems?.length ?? 0
          summary =
            itemCount > 0
              ? t('settings.ext.verifyHealthyItems', { count: itemCount })
              : t('settings.ext.verifyHealthyAll')
        }
        this.lastVerification = { ok, summary, timestamp: Date.now() }
        showToast(summary, ok ? 'success' : 'warn', { durationMs: 2200 })
      }
    } catch (err) {
      showToast(t('settings.ext.verifyFailed'), 'error', { detail: String(err) })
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
          t('settings.ext.licenseConfirmDetail', { name: m.name, license: m.license || t('settings.ext.thirdPartyLicense') })
        const choice = await api.confirm(
          t('settings.ext.licenseConfirmTitle', { name: m.name, license: m.license || t('settings.ext.thirdPartyLicense') }),
          detail,
          [t('settings.ext.acceptAndInstall'), t('common.cancel')]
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
      showToast(
        isRepair ? t('settings.ext.reinstalledToast', { name: m.name }) : t('settings.ext.installedToast', { name: m.name }),
        'success'
      )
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
      t('settings.ext.uninstallConfirmTitle', { name: status.manifest.name }),
      t('settings.ext.uninstallConfirmDetail'),
      [t('common.uninstall'), t('common.cancel')]
    )
    if (choice !== 0) return
    try {
      this.status = await api.packs.uninstall(status.manifest.id)
      this.lastVerification = null
      this.render()
      this.cb.onPacksChanged?.()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(t('settings.ext.uninstalledToast', { name: status.manifest.name }), 'info')
    } catch (err) {
      showToast(t('settings.ext.uninstallFailed'), 'error', { detail: String(err) })
    }
  }

  private async removeCustom(): Promise<void> {
    const status = this.status
    if (!status || status.manifest.official) return
    const choice = await api.confirm(
      t('settings.ext.removeCustomConfirmTitle', { name: status.manifest.name }),
      t('settings.ext.removeCustomConfirmDetail'),
      [t('common.remove'), t('common.cancel')]
    )
    if (choice !== 0) return
    try {
      await api.packs.removeCustom(status.manifest.id)
      this.status = null
      this.render()
      this.cb.onPacksChanged?.()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(t('settings.ext.removedToast', { name: status.manifest.name }), 'info')
    } catch (err) {
      showToast(t('settings.ext.removeCustomFailed'), 'error', { detail: String(err) })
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
    h('span', 'vs-setting-cat', `${t('settings.cat.extensions')} › `),
    h('span', 'vs-setting-name', t('settings.mirrorWidget.name'))
  )
  titleRow.append(title)
  infoEl.append(titleRow, h('div', 'vs-setting-desc', t('settings.mirrorWidget.desc')))

  const body = h('div', 'by-setting-stacked-body')

  const probeRow = h('div', 'vs-setting-control-row')
  const probeBtn = h('button', 'vs-btn', t('settings.ext.runtime.testMirrorLatency'))
  probeBtn.type = 'button'
  const probeOut = h('span', 'vs-inline-note')
  probeBtn.addEventListener('click', async () => {
    probeBtn.disabled = true
    probeOut.textContent = t('settings.mirrorWidget.testing')
    try {
      const results: MirrorProbeResult[] = await api.packs.probeMirrors()
      probeOut.textContent = results
        .map(
          (r) =>
            `${r.preset === 'china' ? t('settings.packs.mirrorChina') : t('settings.packs.mirrorGlobal')}: ${r.latencyMs != null ? `${r.latencyMs}ms` : t('settings.ext.runtime.unreachable')}${r.recommended ? t('settings.ext.runtime.fastestTitle') : ''}`
        )
        .join('  ·  ')
    } catch (err) {
      probeOut.textContent = t('settings.mirrorWidget.testFailed', { error: String(err) })
    } finally {
      probeBtn.disabled = false
    }
  })
  probeRow.append(probeBtn, probeOut)

  const customRow = h('div', 'vs-setting-control-row is-wide')
  const customIn = h('input', 'vs-input by-setting-text-wide')
  customIn.type = 'text'
  customIn.placeholder = t('settings.ext.runtime.manifestPlaceholder')
  customIn.spellcheck = false

  const browseBtn = h('button', 'vs-btn', t('settings.browse'))
  browseBtn.type = 'button'
  browseBtn.addEventListener('click', async () => {
    const f = await api.workspace.pickFile([
      { name: t('settings.ext.runtime.manifestFilterName'), extensions: ['json'] }
    ])
    if (f) customIn.value = f
  })

  const addBtn = h('button', 'vs-btn vs-btn-primary', t('settings.ext.runtime.addManifest'))
  addBtn.type = 'button'
  addBtn.addEventListener('click', async () => {
    const src = customIn.value.trim()
    if (!src) return
    if (/^http:\/\//i.test(src)) {
      showToast(t('settings.ext.runtime.httpsOrLocalWarn'), 'warn')
      return
    }
    addBtn.disabled = true
    try {
      const added = await api.packs.addCustom(src)
      customIn.value = ''
      onPacksChanged?.()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(t('settings.ext.runtime.addedManifestToast', { name: added.manifest.name }), 'success')
    } catch (err) {
      showToast(t('settings.ext.runtime.addManifestError'), 'error', { detail: String(err) })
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

function formatStageLabel(stage: string): string {
  switch (stage) {
    case 'downloading':
      return t('settings.ext.stage.downloading')
    case 'verifying':
      return t('settings.ext.stage.verifying')
    case 'extracting':
      return t('settings.ext.stage.extracting')
    case 'installing':
      return t('settings.ext.stage.installing')
    case 'configuring':
      return t('settings.ext.stage.configuring')
    case 'done':
      return t('settings.ext.stage.done')
    case 'error':
      return t('settings.ext.stage.error')
    case 'cancelled':
      return t('settings.ext.stage.cancelled')
    default:
      return stage ? stage.charAt(0).toUpperCase() + stage.slice(1) : ''
  }
}

function shortCategoryLabel(kind: PackKind): string {
  switch (kind) {
    case 'office-editor':
      return t('settings.ext.shortCat.office')
    case 'language':
      return t('settings.ext.shortCat.language')
    case 'cli-tools':
      return t('settings.ext.shortCat.cli')
    case 'shell-env':
      return t('settings.ext.shortCat.shell')
    case 'prompt':
      return t('settings.ext.shortCat.prompt')
    case 'font':
      return t('settings.ext.shortCat.font')
    case 'theme-bundle':
      return t('settings.ext.shortCat.theme')
    default:
      return t('settings.ext.shortCat.extension')
  }
}

function resolveStatusIndicator(
  status: PackStatus,
  hasMissingLsp: boolean
): { tone: 'ok' | 'warn' | 'accent' | 'muted'; label: string; detail: string } {
  if (!status.supported) {
    return {
      tone: 'muted',
      label: t('settings.ext.unsupportedOs'),
      detail: t('settings.ext.status.unsupportedDetail')
    }
  }
  if (!status.installed) {
    return {
      tone: 'muted',
      label: t('settings.ext.status.available'),
      detail: t('settings.ext.status.availableDetail')
    }
  }
  if (!status.healthy || status.missing.length > 0) {
    return {
      tone: 'warn',
      label: t('settings.ext.status.needsRepair'),
      detail: t('settings.ext.status.needsRepairDetail', { count: status.missing.length || 1 })
    }
  }
  if (status.updateAvailable) {
    return {
      tone: 'accent',
      label: t('settings.ext.status.updateLabel', { version: status.manifest.version }),
      detail: t('settings.ext.status.updateDetail', {
        installed: status.installedVersion || '—',
        available: status.manifest.version
      })
    }
  }
  if (hasMissingLsp) {
    return {
      tone: 'warn',
      label: t('settings.ext.status.binaryRequired'),
      detail: t('settings.ext.status.binaryRequiredDetail')
    }
  }
  return {
    tone: 'ok',
    label: t('settings.ext.status.installed'),
    detail: t('settings.ext.status.installedDetail')
  }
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
    wrap.append(h('span', '', t('settings.ext.checksum.verifiedPrefix')))
    const btn = h('button', 'by-ext-sha-btn')
    btn.type = 'button'
    btn.title = t('settings.ext.runtime.copyShaTitle', { sha })
    btn.append(h('code', '', shortenSha(sha)), svgIcon('copy', 'ic'))
    btn.addEventListener('click', () => {
      api.clipboard.write(sha)
      showToast(t('settings.ext.runtime.copiedSha'), 'info', { durationMs: 1400 })
    })
    wrap.append(btn)
    return wrap
  }
  if (m.runtimeMode === 'offline-config' || m.runtimeMode === 'external-binary') {
    return t('settings.ext.checksum.declarative')
  }
  return t('settings.ext.checksum.sidecarVerify')
}

function describeExecutionModel(m: PackManifest): string {
  if (m.kind === 'office-editor') {
    return t('settings.ext.exec.office')
  }
  if (m.runtimeMode === 'external-binary') {
    return t('settings.ext.exec.externalBinary')
  }
  if (m.runtimeMode === 'offline-config') {
    return t('settings.ext.exec.offlineConfig')
  }
  if (m.kind === 'font') {
    return t('settings.ext.exec.font')
  }
  if (m.kind === 'cli-tools') {
    return t('settings.ext.exec.cliTools')
  }
  if (m.kind === 'shell-env' || m.kind === 'prompt') {
    return t('settings.ext.exec.shellPrompt')
  }
  return t('settings.ext.exec.default')
}

function describeNetworkPolicy(m: PackManifest): string {
  if (m.runtimeMode === 'offline-config') {
    return t('settings.ext.net.offline')
  }
  if (m.runtimeMode === 'external-binary') {
    return t('settings.ext.net.externalBinary')
  }
  return t('settings.ext.net.installOnly')
}

function describeIsolationScope(m: PackManifest): string {
  if (m.id === 'msys2-zsh') {
    return t('settings.ext.iso.msys2', { path: '<local>/packs/msys2-zsh' })
  }
  return t('settings.ext.iso.default', { path: `<local>/packs/${m.id}` })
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
        t('settings.ext.cap.documents'),
        docExts.map(dotExt).join(' '),
        eng.name,
        eng.id === 'onlyoffice' ? t('settings.ext.cap.documentsOnlyOffice') : t('settings.ext.cap.documentsDefault')
      ])
    }
    if (sheetExts.length) {
      rows.push([
        t('settings.ext.cap.spreadsheets'),
        sheetExts.map(dotExt).join(' '),
        eng.name,
        eng.id === 'univer-sheets' ? t('settings.ext.cap.spreadsheetsUniver') : t('settings.ext.cap.spreadsheetsDefault')
      ])
    }
    if (slideExts.length) {
      rows.push([
        t('settings.ext.cap.presentations'),
        slideExts.map(dotExt).join(' '),
        eng.name,
        eng.id === 'pptist' ? t('settings.ext.cap.presentationsPptist') : t('settings.ext.cap.presentationsDefault')
      ])
    }
    if (otherExts.length) {
      rows.push([t('settings.ext.cap.additionalFormats'), otherExts.map(dotExt).join(' '), eng.name, t('settings.ext.cap.readWrite')])
    }

    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(
      h('th', '', t('settings.ext.cap.colFormatGroup')),
      h('th', '', t('settings.ext.cap.colExtensions')),
      h('th', '', t('settings.ext.cap.colEditorMode')),
      h('th', '', t('settings.ext.cap.colCapabilities'))
    )
    thead.append(htr)
    const tbody = h('tbody')
    for (const [grp, ex, mode, caps] of rows) {
      const tr = h('tr')
      tr.append(h('td', 'is-strong', grp), h('td', 'is-mono', ex), h('td', '', mode), h('td', '', caps))
      tbody.append(tr)
    }
    table.append(thead, tbody)
    return { heading: t('settings.ext.cap.headingFormats'), table: wrapTable(table) }
  }

  if (p.lsp?.length || p.grammars?.length || p.linters?.length) {
    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(
      h('th', '', t('settings.ext.cap.colComponent')),
      h('th', '', t('settings.ext.cap.colExtensionsFiles')),
      h('th', '', t('settings.ext.feat.colMode')),
      h('th', '', t('settings.ext.cap.colCapabilities'))
    )
    thead.append(htr)
    const tbody = h('tbody')

    for (const l of p.lsp ?? []) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', l.name),
        h('td', 'is-mono', l.extensions.map(dotExt).join(' ')),
        h('td', '', t('settings.ext.cap.lspMode')),
        h('td', '', t('settings.ext.cap.lspCaps'))
      )
      tbody.append(tr)
    }
    for (const g of p.grammars ?? []) {
      const files = [...g.extensions.map(dotExt), ...(g.filenames ?? [])].join(' ')
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', g.name),
        h('td', 'is-mono', files),
        h('td', '', t('settings.ext.cap.grammarMode')),
        h('td', '', t('settings.ext.cap.grammarCaps'))
      )
      tbody.append(tr)
    }
    for (const l of p.linters ?? []) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', l.name),
        h('td', 'is-mono', l.extensions.map(dotExt).join(' ')),
        h('td', '', t('settings.ext.cap.linterMode', { format: l.format })),
        h('td', '', t('settings.ext.cap.linterCaps'))
      )
      tbody.append(tr)
    }

    table.append(thead, tbody)
    return { heading: t('settings.ext.cap.headingFormats'), table: wrapTable(table) }
  }

  if (p.fonts?.length) {
    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(
      h('th', '', t('settings.ext.cap.colFontFamily')),
      h('th', '', t('settings.ext.cap.colAsset')),
      h('th', '', t('settings.ext.cap.colWeightStyle')),
      h('th', '', t('settings.ext.feat.colScope'))
    )
    thead.append(htr)
    const tbody = h('tbody')
    for (const f of p.fonts) {
      const w = f.weight ?? 400
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', f.family),
        h('td', 'is-mono', f.file),
        h('td', 'is-mono', `${weightName(w)} ${w}${f.style === 'italic' ? ` ${t('settings.ext.feat.styleItalic')}` : ''}`),
        h('td', '', t('settings.ext.cap.terminalCodeEditor'))
      )
      tbody.append(tr)
    }
    table.append(thead, tbody)
    return { heading: t('settings.ext.cap.headingFonts'), table: wrapTable(table) }
  }

  if (p.bins?.length || p.profiles?.length || p.prompt || p.zshPlugins) {
    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(
      h('th', '', t('settings.ext.cap.colComponent')),
      h('th', '', t('settings.ext.feat.colIdentifier')),
      h('th', '', t('settings.ext.feat.colMode')),
      h('th', '', t('settings.ext.cap.colCapabilities'))
    )
    thead.append(htr)
    const tbody = h('tbody')

    for (const b of p.bins ?? []) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', t('settings.ext.cap.cliExecutable')),
        h('td', 'is-mono', b),
        h('td', '', t('settings.ext.cap.terminalPath')),
        h('td', '', t('settings.ext.cap.cliCaps'))
      )
      tbody.append(tr)
    }
    for (const pr of p.profiles ?? []) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', t('settings.ext.feat.shellProfile')),
        h('td', 'is-mono', pr),
        h('td', '', t('settings.ext.cap.integratedPty')),
        h('td', '', t('settings.ext.cap.ptyCaps'))
      )
      tbody.append(tr)
    }
    if (p.prompt) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', t('settings.ext.feat.promptEngine')),
        h('td', 'is-mono', p.prompt),
        h('td', '', t('settings.ext.cap.shellPrompt')),
        h('td', '', p.prompt === 'p10k' ? t('settings.ext.cap.p10kCaps') : t('settings.ext.cap.starshipCaps'))
      )
      tbody.append(tr)
    }
    if (p.zshPlugins) {
      const tr = h('tr')
      tr.append(
        h('td', 'is-strong', t('settings.ext.feat.zshPlugins')),
        h('td', 'is-mono', 'zsh-plugins'),
        h('td', '', t('settings.ext.cap.zshRuntime')),
        h('td', '', t('settings.ext.cap.zshCaps'))
      )
      tbody.append(tr)
    }
    table.append(thead, tbody)
    return { heading: t('settings.ext.cap.headingRuntime'), table: wrapTable(table) }
  }

  if (status.installedItems?.length) {
    const table = h('table', 'by-ext-table')
    const thead = h('thead')
    const htr = h('tr')
    htr.append(
      h('th', '', t('settings.ext.feat.colKind')),
      h('th', '', t('settings.ext.feat.colItem')),
      h('th', '', t('settings.ext.feat.colDetails'))
    )
    thead.append(htr)
    const tbody = h('tbody')
    for (const it of status.installedItems) {
      const tr = h('tr')
      tr.append(h('td', 'is-mono', it.kind), h('td', 'is-strong', it.label), h('td', '', it.detail ?? '—'))
      tbody.append(tr)
    }
    table.append(thead, tbody)
    return { heading: t('settings.ext.cap.headingProvided'), table: wrapTable(table) }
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
      { id: 'office.saveDocument', title: t('settings.ext.cmd.saveVia', { engine: p.editorEngine.name }), keybinding: 'Ctrl+S', surface: t('settings.ext.surface.editor') },
      { id: 'office.switchEngine', title: t('settings.ext.cmd.switchOfficeEngine'), surface: t('settings.ext.surface.editorToolbar') },
      { id: 'office.toggleWatermarks', title: t('settings.ext.cmd.toggleWatermarks'), surface: t('settings.ext.surface.editorToolbar') }
    )
  }
  if (p.lsp?.length) {
    out.push(
      { id: 'editor.action.goToDefinition', title: t('settings.ext.cmd.goToDefinition'), keybinding: 'F12', surface: t('settings.ext.surface.editor') },
      { id: 'editor.action.findReferences', title: t('settings.ext.cmd.findReferences'), keybinding: 'Shift+F12', surface: t('settings.ext.surface.editor') },
      { id: 'editor.action.rename', title: t('settings.ext.cmd.renameSymbol'), keybinding: 'F2', surface: t('settings.ext.surface.editor') },
      { id: 'editor.action.nextDiagnostic', title: t('settings.ext.cmd.nextProblem'), keybinding: 'F8', surface: t('settings.ext.surface.editor') }
    )
  } else if (p.grammars?.length) {
    out.push({
      id: 'editor.action.gotoSymbol',
      title: t('settings.ext.cmd.gotoSymbol'),
      keybinding: 'Ctrl+Shift+O',
      surface: t('settings.ext.surface.editor')
    })
  }
  if (p.profiles?.length) {
    out.push({
      id: `terminal.newTab.${p.profiles[0]}`,
      title: t('settings.ext.cmd.newProfileTab', { profile: p.profiles[0] }),
      keybinding: 'Ctrl+T',
      surface: t('settings.ext.surface.terminal')
    })
  }
  if (p.fonts?.length && m.id !== 'nerd-symbols') {
    out.push({
      id: 'terminal.applyExtensionFont',
      title: t('settings.ext.cmd.setTerminalFont', { family: p.fonts[0].family }),
      surface: t('settings.ext.surface.actionBar')
    })
  }
  if (p.bins?.length && m.kind === 'cli-tools') {
    out.push({
      id: 'terminal.exposePackBins',
      title: t('settings.ext.cmd.exposeBins', { bins: p.bins.join(', ') }),
      surface: t('settings.ext.surface.terminalEnv')
    })
  }
  if (p.prompt) {
    out.push({
      id: 'terminal.selectPromptEngine',
      title: t('settings.ext.cmd.usePromptEngine', { engine: p.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship' }),
      surface: t('settings.ext.surface.shellProfile')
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
      description: t('settings.ext.setting.officeWatermarksDesc'),
      section: 'editor-office',
      actionLabel: t('settings.ext.setting.officeSettings')
    })
  }
  for (const lsp of m.provides.lsp ?? []) {
    push({
      key: `packs.languageBinOverrides.${lsp.command}`,
      description: t('settings.ext.setting.lspOverrideDesc', { server: lsp.name }),
      section: 'editor-intelligence',
      actionLabel: t('settings.ext.setting.intelligenceSettings')
    })
  }
  if (m.kind === 'language') {
    push({
      key: 'editor.lspEnabled',
      description: t('settings.ext.setting.lspEnabledDesc'),
      section: 'editor-intelligence',
      actionLabel: t('settings.ext.setting.intelligenceSettings')
    })
  }
  if (m.kind === 'font') {
    push({
      key: 'profileDefaults.fontFamily',
      description: t('settings.ext.setting.terminalFontDesc'),
      section: 'terminal-defaults',
      query: 'font',
      actionLabel: t('settings.ext.setting.terminalFont')
    })
    push({
      key: 'editor.fontFamily',
      description: t('settings.ext.setting.editorFontDesc'),
      section: 'editor-font',
      actionLabel: t('settings.ext.setting.editorFont')
    })
  }
  if (m.kind === 'cli-tools') {
    push({
      key: 'packs.addBinsToPath',
      description: t('settings.ext.setting.addBinsDesc'),
      section: 'integrations-mirrors',
      query: 'PATH',
      actionLabel: t('settings.ext.setting.pathSettings')
    })
  }
  if (m.kind === 'shell-env' || m.kind === 'prompt') {
    push({
      key: 'profileDefaults.promptStyle',
      description: t('settings.ext.setting.promptStyleDesc'),
      section: 'terminal-shell',
      actionLabel: t('settings.ext.setting.shellSettings')
    })
  }

  for (const rel of m.relatedSettings ?? []) {
    const key = rel.query ? `${rel.section} (${rel.query})` : rel.section
    if (out.some((x) => x.section === rel.section && x.query === rel.query)) continue
    push({
      key,
      description: t('settings.ext.setting.configureRelated', { label: rel.label.toLowerCase() }),
      section: rel.section,
      query: rel.query,
      actionLabel: rel.label
    })
  }

  if (m.runtimeMode === 'bundled') {
    push({
      key: 'packs.mirror',
      description: t('settings.ext.setting.mirrorDesc'),
      section: 'integrations-mirrors',
      query: 'mirror',
      actionLabel: t('settings.ext.runtime.mirrorSettings')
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
  return status.manifest.runtimeMode === 'offline-config'
    ? t('settings.ext.footprint.offline')
    : t('settings.ext.footprint.external')
}

function formatRuntimeModeLabel(mode?: PackManifest['runtimeMode']): string {
  if (mode === 'offline-config') return t('settings.ext.mode.offlineFull')
  if (mode === 'external-binary') return t('settings.ext.mode.externalFull')
  return t('settings.ext.mode.bundledFull')
}

function formatShortRuntimeMode(mode?: PackManifest['runtimeMode']): string {
  if (mode === 'offline-config') return t('settings.ext.mode.offlineShort')
  if (mode === 'external-binary') return t('settings.ext.mode.externalShort')
  return t('settings.ext.mode.bundledShort')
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
      return { label: t('settings.ext.extensionSettings'), section: 'editor-intelligence' }
    case 'office-editor':
      return { label: t('settings.ext.extensionSettings'), section: 'editor-office' }
    case 'font':
      return { label: t('settings.ext.extensionSettings'), section: 'terminal-defaults' }
    case 'shell-env':
    case 'prompt':
      return { label: t('settings.ext.extensionSettings'), section: 'terminal-shell' }
    case 'cli-tools':
      return { label: t('settings.ext.extensionSettings'), section: 'integrations-mirrors' }
    default:
      return null
  }
}

function weightName(w: number): string {
  if (w <= 300) return t('settings.ext.weight.light')
  if (w === 400) return t('settings.ext.weight.regular')
  if (w === 500) return t('settings.ext.weight.medium')
  if (w === 600) return t('settings.ext.weight.semibold')
  if (w === 700) return t('settings.ext.weight.bold')
  return t('settings.ext.weight.heavy')
}
