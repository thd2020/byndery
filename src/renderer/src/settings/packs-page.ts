import type { LspServerStatus } from '../../../shared/api'
import { formatByteSize, formatRelativeTime, isValidTimestamp } from '../../../shared/history'
import type {
  MirrorProbeResult,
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
// Extension Detail Tab (`byndery://extension/<packId>`)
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

type DetailTab = 'overview' | 'capabilities' | 'runtime'

export class ExtensionDetailView {
  readonly el = h('div', 'vs-ext-tab by-ext-tab')

  private status: PackStatus | null = null
  private lspStatuses: LspServerStatus[] = []
  private job: PackProgressEvent | null = null
  private activeTab: DetailTab = 'overview'
  private canceling = false
  private errorMsg: string | null = null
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

  private getPackLspStates(status: PackStatus): { spec: NonNullable<PackManifest['provides']['lsp']>[number]; live: LspServerStatus | undefined }[] {
    const specs = status.manifest.provides.lsp ?? []
    return specs.map((spec) => ({
      spec,
      live:
        this.lspStatuses.find((s) => s.packId === status.manifest.id && s.command === spec.command) ??
        this.lspStatuses.find((s) => s.command === spec.command)
    }))
  }

  private render(): void {
    this.el.replaceChildren()
    const status = this.status
    if (!status) {
      this.el.append(h('div', 'vs-ext-loading', `Extension "${this.cb.packId}" was not found in the catalog.`))
      return
    }

    const m = status.manifest
    const st = this.cb.getState()
    const badgeSpec = extensionBadgeSpec(m)
    const lspStates = this.getPackLspStates(status)
    const hasMissingLsp = status.installed && lspStates.length > 0 && lspStates.some((l) => !l.live?.available)
    const busy = this.job !== null && !['done', 'error', 'cancelled'].includes(this.job.stage)

    const wrap = h('div', 'by-ext-container')

    // ── 1. Editorial Hero Header ─────────────────────────────────────────────
    const hero = h('header', 'by-ext-hero')
    const emblem = renderExtensionEmblem(m, {
      size: 'lg',
      installed: status.installed,
      statusDot: status.installed ? (!status.healthy || status.updateAvailable || hasMissingLsp ? 'warn' : 'ok') : null
    })

    const heroMain = h('div', 'by-ext-hero-main')

    // Eyebrow: Category · Publisher
    const eyebrow = h('div', 'by-ext-eyebrow')
    const catSpan = h('span', 'by-ext-eyebrow-cat')
    catSpan.style.setProperty('--ext-tone', badgeSpec.tone)
    const catDot = h('span', 'by-ext-eyebrow-dot')
    catDot.setAttribute('aria-hidden', 'true')
    catSpan.append(catDot, h('span', '', badgeSpec.categoryLabel))
    const pubLabel = m.publisher?.trim() || (m.official ? 'Byndery' : 'Third-Party')
    const pubSpan = h('span', 'by-ext-eyebrow-pub')
    if (m.official) pubSpan.append(svgIcon('check', 'ic by-ext-verified-ic'))
    pubSpan.append(h('span', '', pubLabel))
    eyebrow.append(catSpan, h('span', 'by-ext-dot-sep', '·'), pubSpan)

    // Title Row
    const titleRow = h('div', 'by-ext-title-row')
    titleRow.append(
      h('h1', 'by-ext-title', m.name),
      h('span', 'by-ext-ver-pill', `v${status.installedVersion || m.version}`)
    )

    if (!status.supported) {
      titleRow.append(h('span', 'by-ext-state-pill is-muted', 'Other OS'))
    } else if (!status.installed) {
      titleRow.append(h('span', 'by-ext-state-pill is-muted', 'Available'))
    } else if (!status.healthy) {
      titleRow.append(h('span', 'by-ext-state-pill is-warn', 'Needs Repair'))
    } else if (status.updateAvailable) {
      titleRow.append(h('span', 'by-ext-state-pill is-accent', `Update v${m.version}`))
    } else if (hasMissingLsp) {
      titleRow.append(h('span', 'by-ext-state-pill is-warn', 'Binary Not Found'))
    } else {
      titleRow.append(h('span', 'by-ext-state-pill is-ok', 'Installed'))
    }

    const summary = h('p', 'by-ext-summary', m.summary)

    // Action Bar
    const actionBar = h('div', 'by-ext-actions')
    if (!status.installed) {
      const instBtn = h(
        'button',
        'vs-btn vs-btn-primary',
        status.supported ? 'Install Extension' : 'Unavailable on This OS'
      )
      instBtn.type = 'button'
      instBtn.disabled = !status.supported || busy
      instBtn.addEventListener('click', () => void this.runInstallOrRepair(false))
      actionBar.append(instBtn)
    } else {
      if (status.updateAvailable) {
        const upBtn = h('button', 'vs-btn vs-btn-primary', `Update to v${m.version}`)
        upBtn.type = 'button'
        upBtn.disabled = busy
        upBtn.addEventListener('click', () => void this.runInstallOrRepair(false))
        actionBar.append(upBtn)
      }
      this.appendQuickButtons(actionBar, status, st)
    }

    // Configure Settings deep-link
    const primarySetting = resolvePrimarySetting(m)
    if (primarySetting) {
      const cfgBtn = h('button', 'vs-btn')
      cfgBtn.type = 'button'
      cfgBtn.append(svgIcon('sliders', 'ic'), h('span', '', primarySetting.label))
      cfgBtn.addEventListener('click', () => this.openSettingsTarget(primarySetting.section, primarySetting.query))
      actionBar.append(cfgBtn)
    }

    if (status.installed) {
      const repairBtn = h('button', `vs-btn${!status.healthy ? ' vs-btn-warn' : ''}`, 'Repair')
      repairBtn.type = 'button'
      repairBtn.disabled = busy
      repairBtn.addEventListener('click', () => void this.runInstallOrRepair(true))
      actionBar.append(repairBtn)

      const unBtn = h('button', 'vs-btn vs-btn-danger', 'Uninstall')
      unBtn.type = 'button'
      unBtn.disabled = busy
      unBtn.addEventListener('click', () => void this.uninstall())
      actionBar.append(unBtn)
    }

    if (m.homepage && /^https?:\/\//i.test(m.homepage.trim())) {
      const url = m.homepage.trim()
      const linkBtn = h('button', 'vs-btn by-ext-homepage-btn')
      linkBtn.type = 'button'
      linkBtn.append(h('span', '', 'Homepage'), svgIcon('arrowUpRight', 'ic'))
      linkBtn.addEventListener('click', () => api.fs.openExternal(url))
      actionBar.append(linkBtn)
    }

    heroMain.append(eyebrow, titleRow, summary, actionBar)

    // Install Progress Bar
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
      heroMain.append(progBox)
    }

    if (this.errorMsg) {
      const errEl = h('div', 'vs-ext-callout warn')
      errEl.append(svgIcon('warning', 'ic'), h('span', '', this.errorMsg))
      heroMain.append(errEl)
    }

    hero.append(emblem, heroMain)
    wrap.append(hero)

    // ── 2. 4-Cell Hairline Spec Strip ────────────────────────────────────────
    const specStrip = h('div', 'by-ext-spec-strip')
    const footprint = formatFootprint(status)
    const platforms = formatPlatforms(m)

    const cells: [string, string, boolean?][] = [
      ['Publisher', pubLabel],
      ['License', m.license || '—'],
      ['Footprint', footprint],
      ['Platforms', platforms, status.supported]
    ]
    for (const [k, v, okCheck] of cells) {
      const cell = h('div', 'by-ext-spec-cell')
      cell.append(h('span', 'by-ext-spec-label', k))
      const valEl = h('span', 'by-ext-spec-val')
      if (okCheck === true) {
        valEl.append(svgIcon('check', 'ic by-spec-ok-ic'))
      } else if (okCheck === false) {
        valEl.append(svgIcon('warning', 'ic by-spec-warn-ic'))
      }
      valEl.append(h('span', '', v))
      cell.append(valEl)
      specStrip.append(cell)
    }
    wrap.append(specStrip)

    // ── 3. 3-Tab Underline Bar ───────────────────────────────────────────────
    const capCount = countCapabilities(m)
    const runtimeAttention = status.installed && (!status.healthy || status.missing.length > 0)

    const tabBar = h('div', 'by-ext-tabs')
    tabBar.setAttribute('role', 'tablist')

    const makeTabBtn = (id: DetailTab, label: string, count?: number, warnDot?: boolean): HTMLButtonElement => {
      const btn = h('button', `by-ext-tab-btn${this.activeTab === id ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.setAttribute('role', 'tab')
      btn.setAttribute('aria-selected', String(this.activeTab === id))
      btn.append(h('span', '', label))
      if (typeof count === 'number' && count > 0) {
        btn.append(h('span', 'by-ext-tab-count', String(count)))
      }
      if (warnDot) {
        btn.append(h('span', 'by-ext-tab-dot'))
      }
      btn.addEventListener('click', () => {
        if (this.activeTab === id) return
        this.activeTab = id
        this.render()
      })
      return btn
    }

    tabBar.append(
      makeTabBtn('overview', 'Overview'),
      makeTabBtn('capabilities', 'Capabilities', capCount),
      makeTabBtn('runtime', 'Runtime & Files', undefined, runtimeAttention)
    )
    wrap.append(tabBar)

    // ── 4. Active Tab Panel ──────────────────────────────────────────────────
    const panel = h('div', 'by-ext-panel')
    if (this.activeTab === 'overview') {
      this.renderOverviewTab(panel, status, st, lspStates)
    } else if (this.activeTab === 'capabilities') {
      this.renderCapabilitiesTab(panel, m, status)
    } else {
      this.renderRuntimeTab(panel, status, busy)
    }

    wrap.append(panel)
    this.el.append(wrap)
  }

  private renderOverviewTab(
    panel: HTMLElement,
    status: PackStatus,
    st: SettingsState,
    lspStates: { spec: NonNullable<PackManifest['provides']['lsp']>[number]; live: LspServerStatus | undefined }[]
  ): void {
    const m = status.manifest

    // Highlights (or non-duplicate description)
    if (m.highlights?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(h('h2', 'by-ext-sec-title', 'Highlights'))
      const ul = h('ul', 'by-ext-highlights')
      for (const item of m.highlights) {
        const li = h('li')
        li.append(svgIcon('check', 'ic by-hl-ic'), h('span', '', item))
        ul.append(li)
      }
      sec.append(ul)
      panel.append(sec)
    } else if (m.description?.trim() && m.description.trim() !== m.summary.trim()) {
      const sec = h('section', 'by-ext-sec')
      sec.append(h('h2', 'by-ext-sec-title', 'About'), h('p', 'vs-ext-prose', m.description.trim()))
      panel.append(sec)
    }

    // Scannable File Extensions / Tools / Tags pill strip
    const pills = collectDiscoveryPills(m)
    if (pills.length > 0) {
      const strip = h('div', 'by-ext-chip-strip')
      for (const p of pills) {
        strip.append(h('span', `by-ext-chip${p.mono ? ' is-mono' : ''}`, p.label))
      }
      panel.append(strip)
    }

    // Domain-Specific Live Card(s)
    if (lspStates.length > 0) {
      panel.append(this.buildLspCardsSection(st, lspStates))
    }

    if (m.kind === 'font' && m.provides.fonts?.length) {
      panel.append(this.buildFontSpecimenSection(status))
    }

    if (m.provides.editorEngine) {
      panel.append(this.buildOfficeCardSection(m))
    }

    if (m.kind === 'shell-env' || m.kind === 'prompt') {
      panel.append(this.buildShellCardSection(status, st))
    }

    // Usage Tips & Shortcuts 2-column strip
    if (m.usageTips?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(h('h2', 'by-ext-sec-title', 'Usage Tips & Shortcuts'))
      const grid = h('div', 'by-ext-tips-grid')
      for (const tip of m.usageTips) {
        const card = h('div', 'by-ext-tip-card')
        const top = h('div', 'by-ext-tip-top')
        top.append(h('span', 'by-ext-tip-title', tip.title))
        if (tip.shortcut) top.append(h('kbd', 'vs-kbd', tip.shortcut))
        card.append(top, h('p', 'by-ext-tip-detail', tip.detail))
        if (tip.settingsSection) {
          const link = h('button', 'by-ext-inline-link', 'Open Settings →')
          link.type = 'button'
          link.addEventListener('click', () => this.openSettingsTarget(tip.settingsSection!))
          card.append(link)
        }
        grid.append(card)
      }
      sec.append(grid)
      panel.append(sec)
    }

    // Related Settings deep-links
    if (m.relatedSettings?.length) {
      const sec = h('section', 'by-ext-sec')
      sec.append(h('h2', 'by-ext-sec-title', 'Related Settings'))
      const row = h('div', 'by-ext-related-row')
      for (const rel of m.relatedSettings) {
        const btn = h('button', 'vs-btn')
        btn.type = 'button'
        btn.append(svgIcon('sliders', 'ic'), h('span', '', rel.label))
        btn.addEventListener('click', () => this.openSettingsTarget(rel.section, rel.query))
        row.append(btn)
      }
      sec.append(row)
      panel.append(sec)
    }
  }

  private buildLspCardsSection(
    st: SettingsState,
    lspStates: { spec: NonNullable<PackManifest['provides']['lsp']>[number]; live: LspServerStatus | undefined }[]
  ): HTMLElement {
    const sec = h('section', 'by-ext-sec')
    const headRow = h('div', 'by-ext-sec-head-row')
    headRow.append(h('h2', 'by-ext-sec-title', 'Language Server Runtime'))
    const recheckBtn = h('button', 'vs-btn vs-btn-xs')
    recheckBtn.type = 'button'
    recheckBtn.title = 'Re-check language server availability on PATH'
    recheckBtn.append(svgIcon('refresh', 'ic'), h('span', '', 'Re-check'))
    recheckBtn.addEventListener('click', () => void this.load())
    headRow.append(recheckBtn)
    sec.append(headRow)

    const list = h('div', 'by-ext-card-stack')
    for (const { spec, live } of lspStates) {
      const card = h('div', 'by-lsp-card')
      const top = h('div', 'by-lsp-card-head')
      const left = h('div', 'by-lsp-card-title')
      left.append(h('strong', '', spec.name), h('code', 'by-lsp-cmd-tag', spec.command))

      const pillState = live?.running
        ? { cls: 'is-ok', txt: 'Running' }
        : live?.available
          ? { cls: 'is-ok', txt: 'Binary Ready' }
          : { cls: 'is-warn', txt: 'Not Found' }
      top.append(left, h('span', `by-ext-state-pill ${pillState.cls}`, pillState.txt))
      card.append(top)

      // Resolved path or install command
      if (live?.resolvedPath) {
        const osPath = toOsPath(live.resolvedPath)
        const pathRow = h('div', 'by-lsp-meta-line')
        pathRow.append(h('span', 'by-lsp-meta-key', 'Binary'))
        const pathBtn = h('button', 'by-hist-path-btn')
        pathBtn.type = 'button'
        pathBtn.title = `Click to copy: ${osPath}`
        pathBtn.append(h('code', 'by-hist-path-text', osPath), svgIcon('copy', 'ic by-hist-path-copy'))
        pathBtn.addEventListener('click', () => {
          api.clipboard.write(osPath)
          showToast('Copied binary path', 'info', { durationMs: 1400 })
        })
        pathRow.append(pathBtn)
        card.append(pathRow)
      } else if (spec.installCommand) {
        const instBlock = h('div', 'by-lsp-install-box')
        const code = h('code', 'by-lsp-install-code', `$ ${spec.installCommand}`)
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
        instBlock.append(code, btns)
        card.append(instBlock)
      }

      // Root markers & extensions
      if (spec.rootMarkers?.length) {
        const markersRow = h('div', 'by-lsp-meta-line')
        markersRow.append(h('span', 'by-lsp-meta-key', 'Root markers'))
        const pills = h('div', 'by-lsp-pills')
        for (const mk of spec.rootMarkers) {
          pills.append(h('code', 'by-ext-chip is-mono', mk))
        }
        markersRow.append(pills)
        card.append(markersRow)
      }

      // Inline custom binary path override + Browse + Reset
      const curOverride = st.effective.packs.languageBinOverrides?.[spec.command] ?? ''
      const ovRow = h('div', 'by-lsp-override-row')
      const ovIn = h('input', 'vs-input by-lsp-override-in')
      ovIn.type = 'text'
      ovIn.placeholder = `Custom path for ${spec.command} (optional)`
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

      const browseBtn = h('button', 'vs-btn', 'Browse…')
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
        const resetBtn = h('button', 'vs-btn', 'Reset')
        resetBtn.type = 'button'
        resetBtn.addEventListener('click', () => void saveOv(''))
        ovRow.append(resetBtn)
      }

      card.append(ovRow)
      list.append(card)
    }

    sec.append(list)
    return sec
  }

  private buildFontSpecimenSection(status: PackStatus): HTMLElement {
    const fonts = status.manifest.provides.fonts ?? []
    const primaryFamily = fonts[0]?.family ?? status.manifest.name
    const isSymbols = status.manifest.id === 'nerd-symbols' || /\bsymbols\b/i.test(primaryFamily)

    const sec = h('section', 'by-ext-sec')
    sec.append(h('h2', 'by-ext-sec-title', 'Typeface Specimen'))

    const card = h('div', 'by-font-specimen-card')

    // Weight chips
    const weightsRow = h('div', 'by-font-weights')
    for (const f of fonts) {
      const wLabel = `${weightName(f.weight ?? 400)}${f.style === 'italic' ? ' Italic' : ''} (${f.weight ?? 400})`
      weightsRow.append(h('span', 'by-ext-chip', wLabel))
    }
    card.append(weightsRow)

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

    card.append(sample)

    if (!status.installed) {
      card.append(
        h(
          'div',
          'by-font-note',
          `Showing fallback monospace preview. Install ${status.manifest.name} to preview the live typeface.`
        )
      )
    }

    sec.append(card)
    return sec
  }

  private buildOfficeCardSection(m: PackManifest): HTMLElement {
    const engine = m.provides.editorEngine!
    const sec = h('section', 'by-ext-sec')
    sec.append(h('h2', 'by-ext-sec-title', 'Office Document Engine'))

    const card = h('div', 'by-domain-card')
    const top = h('div', 'by-domain-card-head')
    const familyLabel: Record<string, string> = {
      workbook: 'Spreadsheet Engine',
      document: 'Document Engine',
      presentation: 'Presentation Engine',
      suite: '3-in-1 Office Suite'
    }
    top.append(
      h('strong', '', engine.name),
      h('span', 'by-ext-chip', familyLabel[engine.family] ?? engine.family)
    )
    card.append(top)

    const exts = h('div', 'by-ext-chip-strip')
    for (const ext of engine.extensions) {
      exts.append(h('code', 'by-ext-chip is-mono', ext.startsWith('.') ? ext : `.${ext}`))
    }
    card.append(exts)

    const actions = h('div', 'by-domain-card-actions')
    const settingsBtn = h('button', 'vs-btn')
    settingsBtn.type = 'button'
    settingsBtn.append(svgIcon('sliders', 'ic'), h('span', '', 'Open Office Settings'))
    settingsBtn.addEventListener('click', () => this.openSettingsTarget('editor-office'))
    actions.append(settingsBtn)
    card.append(actions)

    sec.append(card)

    if (engine.licenseNotice?.trim()) {
      const noticeEl = h('div', 'vs-ext-callout warn')
      noticeEl.append(svgIcon('info', 'ic'), h('span', '', engine.licenseNotice.trim()))
      sec.append(noticeEl)
    }

    return sec
  }

  private buildShellCardSection(status: PackStatus, st: SettingsState): HTMLElement {
    const m = status.manifest
    const sec = h('section', 'by-ext-sec')
    sec.append(h('h2', 'by-ext-sec-title', 'Terminal & Shell Integration'))

    const card = h('div', 'by-domain-card')
    const bits: string[] = []
    if (m.provides.profiles?.length) bits.push(`Provides shell profile: ${m.provides.profiles.join(', ')}`)
    if (m.provides.prompt) bits.push(`Prompt engine: ${m.provides.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship'}`)
    if (m.provides.zshPlugins) {
      bits.push('Includes autosuggestions, syntax highlighting, completions, history search, and Git aliases')
    }
    card.append(h('p', 'by-domain-card-copy', bits.join(' · ') || m.description))

    const actions = h('div', 'by-domain-card-actions')
    const profBtn = h('button', 'vs-btn')
    profBtn.type = 'button'
    profBtn.append(svgIcon('terminal', 'ic'), h('span', '', 'Profile Defaults'))
    profBtn.addEventListener('click', () => this.openSettingsTarget('terminal-defaults'))

    const envBtn = h('button', 'vs-btn')
    envBtn.type = 'button'
    envBtn.append(svgIcon('sliders', 'ic'), h('span', '', 'Shell Environment'))
    envBtn.addEventListener('click', () => this.openSettingsTarget('terminal-shell'))

    actions.append(profBtn, envBtn)

    if (status.installed && m.kind === 'shell-env') {
      const prof = findMatchingProfile(status, st.profiles)
      if (prof && this.cb.onOpenNewWindow) {
        const launchBtn = h('button', 'vs-btn vs-btn-primary', `Launch ${prof.name}`)
        launchBtn.type = 'button'
        launchBtn.addEventListener('click', () => this.cb.onOpenNewWindow?.(prof.id))
        actions.append(launchBtn)
      }
    }

    card.append(actions)
    sec.append(card)
    return sec
  }

  private renderCapabilitiesTab(panel: HTMLElement, m: PackManifest, status: PackStatus): void {
    const p = m.provides
    let added = 0

    const addBand = (title: string, buildRows: (list: HTMLElement) => void) => {
      added++
      const sec = h('section', 'by-ext-sec')
      sec.append(h('h2', 'by-ext-sec-title', title))
      const band = h('div', 'by-ext-cap-band')
      buildRows(band)
      sec.append(band)
      panel.append(sec)
    }

    if (p.editorEngine) {
      addBand('Office Editor Engine', (band) => {
        const row = h('div', 'by-ext-cap-row')
        const left = h('div', 'by-ext-cap-left')
        left.append(
          h('strong', '', p.editorEngine!.name),
          h('span', 'by-ext-cap-sub', `Family: ${p.editorEngine!.family} · Entry: ${p.editorEngine!.entryHtml}`)
        )
        const pills = h('div', 'by-ext-cap-pills')
        for (const ext of p.editorEngine!.extensions) {
          pills.append(h('code', 'by-ext-chip is-mono', ext.startsWith('.') ? ext : `.${ext}`))
        }
        row.append(left, pills)
        band.append(row)
      })
    }

    if (p.grammars?.length) {
      addBand(`Syntax Grammars (${p.grammars.length})`, (band) => {
        for (const g of p.grammars!) {
          const row = h('div', 'by-ext-cap-row')
          const left = h('div', 'by-ext-cap-left')
          left.append(h('strong', '', g.name), h('code', 'by-ext-cap-sub', g.grammarFile))
          const pills = h('div', 'by-ext-cap-pills')
          for (const ext of g.extensions) {
            pills.append(h('code', 'by-ext-chip is-mono', ext.startsWith('.') ? ext : `.${ext}`))
          }
          for (const fn of g.filenames ?? []) {
            pills.append(h('code', 'by-ext-chip is-mono', fn))
          }
          row.append(left, pills)
          band.append(row)
        }
      })
    }

    if (p.lsp?.length) {
      addBand(`Language Servers (${p.lsp.length})`, (band) => {
        for (const l of p.lsp!) {
          const row = h('div', 'by-ext-cap-row')
          const left = h('div', 'by-ext-cap-left')
          const cmdStr = [l.command, ...(l.args ?? [])].join(' ')
          left.append(h('strong', '', l.name), h('code', 'by-ext-cap-sub', cmdStr))
          const pills = h('div', 'by-ext-cap-pills')
          for (const ext of l.extensions) {
            pills.append(h('code', 'by-ext-chip is-mono', ext.startsWith('.') ? ext : `.${ext}`))
          }
          row.append(left, pills)
          band.append(row)
        }
      })
    }

    if (p.linters?.length) {
      addBand(`Linters (${p.linters.length})`, (band) => {
        for (const l of p.linters!) {
          const row = h('div', 'by-ext-cap-row')
          const left = h('div', 'by-ext-cap-left')
          left.append(h('strong', '', l.name), h('code', 'by-ext-cap-sub', `${l.command} (${l.format})`))
          const pills = h('div', 'by-ext-cap-pills')
          for (const ext of l.extensions) {
            pills.append(h('code', 'by-ext-chip is-mono', ext.startsWith('.') ? ext : `.${ext}`))
          }
          row.append(left, pills)
          band.append(row)
        }
      })
    }

    if (p.fonts?.length) {
      addBand(`Fonts (${p.fonts.length})`, (band) => {
        for (const f of p.fonts!) {
          const row = h('div', 'by-ext-cap-row')
          const left = h('div', 'by-ext-cap-left')
          left.append(h('strong', '', f.family), h('code', 'by-ext-cap-sub', f.file))
          const pills = h('div', 'by-ext-cap-pills')
          pills.append(
            h('span', 'by-ext-chip', `${weightName(f.weight ?? 400)} ${f.weight ?? 400}`),
            ...(f.style === 'italic' ? [h('span', 'by-ext-chip', 'Italic')] : [])
          )
          row.append(left, pills)
          band.append(row)
        }
      })
    }

    if (p.bins?.length) {
      addBand(`CLI Binaries (${p.bins.length})`, (band) => {
        const row = h('div', 'by-ext-cap-row')
        const left = h('div', 'by-ext-cap-left')
        left.append(h('strong', '', 'Standalone executables'), h('span', 'by-ext-cap-sub', 'Linked into packs/bin'))
        const pills = h('div', 'by-ext-cap-pills')
        for (const b of p.bins!) {
          pills.append(h('code', 'by-ext-chip is-mono', b))
        }
        row.append(left, pills)
        band.append(row)
      })
    }

    if (p.profiles?.length || p.prompt || p.zshPlugins) {
      addBand('Shell & Prompt Integration', (band) => {
        if (p.profiles?.length) {
          const row = h('div', 'by-ext-cap-row')
          row.append(
            h('strong', '', 'Shell Profiles'),
            h('div', 'by-ext-cap-pills', '')
          )
          const pills = row.lastElementChild as HTMLElement
          for (const pr of p.profiles) pills.append(h('code', 'by-ext-chip is-mono', pr))
          band.append(row)
        }
        if (p.prompt) {
          const row = h('div', 'by-ext-cap-row')
          row.append(
            h('strong', '', 'Prompt Engine'),
            h('span', 'by-ext-chip', p.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship')
          )
          band.append(row)
        }
        if (p.zshPlugins) {
          const row = h('div', 'by-ext-cap-row')
          row.append(
            h('strong', '', 'Zsh Plugins'),
            h('span', 'by-ext-cap-sub', 'Autosuggestions, Syntax Highlighting, Completions, History Search, Git Aliases')
          )
          band.append(row)
        }
      })
    }

    if (added === 0 && status.installedItems?.length) {
      addBand('Provided Items', (band) => {
        for (const it of status.installedItems!) {
          const row = h('div', 'by-ext-cap-row')
          row.append(h('strong', '', it.label), h('span', 'by-ext-cap-sub', it.detail ?? it.kind))
          band.append(row)
        }
      })
    }

    if (added === 0) {
      panel.append(h('div', 'by-ext-empty', 'No capability declarations recorded for this extension.'))
    }
  }

  private renderRuntimeTab(panel: HTMLElement, status: PackStatus, busy: boolean): void {
    const m = status.manifest

    // 1. Telemetry Summary Grid
    const summarySec = h('section', 'by-ext-sec')
    summarySec.append(h('h2', 'by-ext-sec-title', 'Runtime Telemetry'))
    const strip = h('div', 'by-ext-spec-strip')

    const installedDate = isValidTimestamp(status.installedAt)
      ? `${formatRelativeTime(status.installedAt)} · ${new Date(status.installedAt).toLocaleDateString()}`
      : status.installed
        ? 'Installed'
        : 'Not installed'

    const verifyState = status.installed
      ? status.healthy
        ? 'Verified (SHA-256)'
        : `${status.missing.length} missing file${status.missing.length === 1 ? '' : 's'}`
      : hasManifestHashes(m)
        ? 'SHA-256 verified'
        : 'Release sidecar SHA-256'

    const diskFootprint =
      typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0
        ? formatByteSize(status.installedSizeBytes)
        : formatFootprint(status)

    const runtimeModeLabel =
      m.runtimeMode === 'offline-config'
        ? 'Offline Declarative'
        : m.runtimeMode === 'external-binary'
          ? 'External Binary (PATH)'
          : 'Bundled Local Pack'

    for (const [k, v] of [
      ['Installed', installedDate],
      ['Integrity', verifyState],
      ['Disk Usage', diskFootprint],
      ['Runtime Mode', runtimeModeLabel]
    ]) {
      const cell = h('div', 'by-ext-spec-cell')
      cell.append(h('span', 'by-ext-spec-label', k), h('span', 'by-ext-spec-val', v))
      strip.append(cell)
    }
    summarySec.append(strip)
    panel.append(summarySec)

    // 2. Unhealthy / Missing Files Warning
    if (status.installed && (!status.healthy || status.missing.length > 0)) {
      const warnSec = h('section', 'by-ext-sec')
      const callout = h('div', 'by-ext-missing-box')
      const top = h('div', 'by-ext-missing-top')
      const left = h('div', 'by-ext-missing-title')
      left.append(svgIcon('warning', 'ic'), h('strong', '', 'Missing or Damaged Files'))
      const repairBtn = h('button', 'vs-btn vs-btn-warn vs-btn-xs', 'Repair Extension')
      repairBtn.type = 'button'
      repairBtn.disabled = busy
      repairBtn.addEventListener('click', () => void this.runInstallOrRepair(true))
      top.append(left, repairBtn)
      callout.append(top)

      if (status.missing.length > 0) {
        const list = h('div', 'by-ext-missing-list')
        for (const miss of status.missing) {
          list.append(h('code', 'by-ext-chip is-mono', miss))
        }
        callout.append(list)
      }
      warnSec.append(callout)
      panel.append(warnSec)
    }

    // 3. Verified Installed Items (from Rust telemetry!)
    if (status.installed && status.installedItems?.length) {
      const itemsSec = h('section', 'by-ext-sec')
      itemsSec.append(h('h2', 'by-ext-sec-title', `Verified Items on Disk (${status.installedItems.length})`))
      const band = h('div', 'by-ext-cap-band')

      for (const item of status.installedItems) {
        const row = h('div', 'by-ext-rt-row')
        const active = item.active !== false
        const dot = h('span', `by-rt-dot ${active ? 'is-ok' : 'is-warn'}`)
        dot.title = active ? 'Verified active' : 'Inactive or missing'

        const main = h('div', 'by-ext-rt-main')
        const head = h('div', 'by-ext-rt-head')
        head.append(h('span', 'by-ext-rt-kind', item.kind), h('strong', '', item.label))
        if (item.detail) head.append(h('span', 'by-ext-cap-sub', item.detail))
        main.append(head)

        if (item.path) {
          const osPath = toOsPath(item.path)
          const pathBtn = h('button', 'by-hist-path-btn')
          pathBtn.type = 'button'
          pathBtn.title = `Click to copy: ${osPath}`
          pathBtn.append(h('code', 'by-hist-path-text', osPath), svgIcon('copy', 'ic by-hist-path-copy'))
          pathBtn.addEventListener('click', () => {
            api.clipboard.write(osPath)
            showToast('Copied item path', 'info', { durationMs: 1400 })
          })
          main.append(pathBtn)
        }

        row.append(dot, main)
        band.append(row)
      }

      itemsSec.append(band)
      panel.append(itemsSec)
    }

    // 4. Preserved User Extra Packages (e.g. MSYS2 pacman packages)
    if (status.extraPackages?.length) {
      const extraSec = h('section', 'by-ext-sec')
      extraSec.append(
        h('h2', 'by-ext-sec-title', `Preserved User Packages (${status.extraPackages.length})`),
        h('p', 'by-ext-cap-sub', 'These extra packages were installed by you and are preserved during Repair.')
      )
      const pills = h('div', 'by-ext-chip-strip')
      for (const pkg of status.extraPackages) {
        pills.append(h('code', 'by-ext-chip is-mono', pkg))
      }
      extraSec.append(pills)
      panel.append(extraSec)
    }

    // 5. Install Location
    if (status.installed && status.installPath) {
      const locSec = h('section', 'by-ext-sec')
      locSec.append(h('h2', 'by-ext-sec-title', 'Install Location'))
      const locRow = h('div', 'vs-ext-loc-row')
      const nativePath = toOsPath(status.installPath)
      locRow.append(h('code', 'vs-ext-path', nativePath))

      const revealBtn = h('button', 'vs-btn', 'Open Folder')
      revealBtn.type = 'button'
      revealBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))

      const copyBtn = h('button', 'vs-btn', 'Copy Path')
      copyBtn.type = 'button'
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(nativePath)
        showToast('Copied install path', 'info', { durationMs: 1400 })
      })

      locRow.append(revealBtn, copyBtn)
      locSec.append(locRow)
      panel.append(locSec)
    } else if (!status.installed) {
      const empty = h('div', 'by-ext-empty')
      empty.append(
        h(
          'p',
          '',
          status.supported
            ? 'Not installed yet. Install this extension to verify files and inspect disk paths here.'
            : 'This extension is not available for your current operating system.'
        )
      )
      if (status.supported) {
        const instBtn = h('button', 'vs-btn vs-btn-primary', 'Install Extension')
        instBtn.type = 'button'
        instBtn.disabled = busy
        instBtn.addEventListener('click', () => void this.runInstallOrRepair(false))
        empty.append(instBtn)
      }
      panel.append(empty)
    }
  }

  private appendQuickButtons(bar: HTMLElement, status: PackStatus, st: SettingsState): void {
    const m = status.manifest
    if (m.kind === 'font' && m.provides.fonts?.length) {
      const family = m.provides.fonts[0].family
      const isSymbols = m.id === 'nerd-symbols' || /\bsymbols\b/i.test(family)
      if (!isSymbols && st.effective.profileDefaults.fontFamily.toLowerCase() !== family.toLowerCase()) {
        const btn = h('button', 'vs-btn vs-btn-primary', 'Set as Terminal Font')
        btn.type = 'button'
        btn.addEventListener('click', async () => {
          await api.settings.set(['profileDefaults', 'fontFamily'], family)
          showToast(`Terminal font set to ${family}.`, 'success')
          this.render()
        })
        bar.append(btn)
      }
    } else if (m.kind === 'theme-bundle' && this.cb.onOpenSchemes) {
      const btn = h('button', 'vs-btn vs-btn-primary', 'Open Color Schemes')
      btn.type = 'button'
      btn.addEventListener('click', () => this.cb.onOpenSchemes?.())
      bar.append(btn)
    } else if (m.kind === 'shell-env') {
      const prof = findMatchingProfile(status, st.profiles)
      if (prof && this.cb.onOpenNewWindow) {
        const btn = h('button', 'vs-btn vs-btn-primary', `Launch ${prof.name}`)
        btn.type = 'button'
        btn.addEventListener('click', () => this.cb.onOpenNewWindow?.(prof.id))
        bar.append(btn)
      }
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
      showToast(`${isRepair ? 'Repaired' : 'Installed'} "${m.name}".`, 'success')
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
      this.render()
      this.cb.onPacksChanged?.()
      window.dispatchEvent(new CustomEvent('byndery:packs-changed'))
      showToast(`Uninstalled "${status.manifest.name}".`, 'info')
    } catch (err) {
      showToast('Uninstall failed', 'error', { detail: String(err) })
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
// Helpers
// ============================================================================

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
  const first = Object.values(status.manifest.platforms ?? {})[0]
  return (first?.artifacts ?? []).reduce((acc, a) => acc + (a.size || 0), 0)
}

function formatFootprint(status: PackStatus): string {
  if (status.installed && typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0) {
    return `${formatByteSize(status.installedSizeBytes)} on disk`
  }
  const dl = estimateDownloadBytes(status)
  if (dl > 0) return `${formatByteSize(dl)} download`
  return 'Built-in · Instant'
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

function hasManifestHashes(m: PackManifest): boolean {
  for (const spec of Object.values(m.platforms ?? {})) {
    if (spec.artifacts.some((a) => a.sha256 && a.sha256.length >= 32)) return true
  }
  return false
}

function countCapabilities(m: PackManifest): number {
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

function resolvePrimarySetting(m: PackManifest): PackRelatedSetting | null {
  if (m.relatedSettings?.length) return m.relatedSettings[0]
  switch (m.kind) {
    case 'language':
      return { label: 'Configure Settings', section: 'editor-intelligence' }
    case 'office-editor':
      return { label: 'Configure Settings', section: 'editor-office' }
    case 'font':
      return { label: 'Font Settings', section: 'terminal-defaults' }
    case 'shell-env':
    case 'prompt':
      return { label: 'Shell Settings', section: 'terminal-shell' }
    case 'cli-tools':
      return { label: 'PATH Settings', section: 'integrations-mirrors' }
    default:
      return null
  }
}

function collectDiscoveryPills(m: PackManifest): { label: string; mono: boolean }[] {
  const seen = new Set<string>()
  const out: { label: string; mono: boolean }[] = []
  const push = (label: string, mono: boolean) => {
    const key = label.toLowerCase()
    if (!label || seen.has(key)) return
    seen.add(key)
    out.push({ label, mono })
  }

  for (const tag of m.tags ?? []) push(tag, false)
  for (const g of m.provides.grammars ?? []) {
    for (const ext of g.extensions) push(ext.startsWith('.') ? ext : `.${ext}`, true)
  }
  for (const l of m.provides.lsp ?? []) {
    for (const ext of l.extensions) push(ext.startsWith('.') ? ext : `.${ext}`, true)
  }
  for (const b of m.provides.bins ?? []) push(b, true)
  if (m.provides.editorEngine) {
    for (const ext of m.provides.editorEngine.extensions) {
      push(ext.startsWith('.') ? ext : `.${ext}`, true)
    }
  }
  return out.slice(0, 18)
}

function weightName(w: number): string {
  if (w <= 300) return 'Light'
  if (w === 400) return 'Regular'
  if (w === 500) return 'Medium'
  if (w === 600) return 'Semibold'
  if (w === 700) return 'Bold'
  return 'Heavy'
}
