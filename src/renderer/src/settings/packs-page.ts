import {
  PACK_KIND_LABELS,
  type MirrorProbeResult,
  type PackKind,
  type PackManifest,
  type PackMirrorPreset,
  type PackProgressEvent,
  type PackStatus
} from '../../../shared/packs'
import type { Profile, SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon, type IconName } from '../icons'
import { showToast } from '../toast'

type PackFilter = 'all' | 'installed' | PackKind

export interface PackInstalledItem {
  kind: 'profile' | 'bin' | 'font' | 'prompt' | 'plugin' | 'theme' | 'file'
  label: string
  detail?: string
  path?: string
  active?: boolean
}

export type ExtendedPackStatus = PackStatus & {
  installedAt?: number | string | null
  installedSizeBytes?: number | null
  downloadSizeBytes?: number | null
  installedItems?: PackInstalledItem[]
}

export interface PacksPageCallbacks {
  getState: () => SettingsState
  setSetting: (path: string[], value: unknown, debounceMs?: number) => void
  onPacksChanged: () => void
  onNavigate?: (pageId: string, settingPath?: string) => void
  onOpenNewWindow?: (profileId: string) => void
  onPacksLoaded?: (packs: ExtendedPackStatus[]) => void
}

interface PackCardHandle {
  el: HTMLElement
  status: ExtendedPackStatus
  progressWrap: HTMLElement
  progressFill: HTMLElement
  progressLabel: HTMLElement
  cancelBtn: HTMLButtonElement
  actionsWrap: HTMLElement
}

interface PackErrorRecord {
  message: string
  isRepair: boolean
}

const KIND_ICONS: Record<PackKind, IconName> = {
  'shell-env': 'terminal',
  prompt: 'sparkle',
  font: 'font',
  'cli-tools': 'package',
  'theme-bundle': 'palette'
}

const FILTER_DEFS: [PackFilter, string][] = [
  ['all', 'All'],
  ['installed', 'Installed'],
  ['shell-env', 'Shells'],
  ['prompt', 'Prompts'],
  ['font', 'Fonts'],
  ['cli-tools', 'CLI Tools'],
  ['theme-bundle', 'Themes']
]

const CATEGORY_ORDER: [PackKind, string][] = [
  ['shell-env', 'Shells'],
  ['prompt', 'Prompts'],
  ['font', 'Fonts'],
  ['cli-tools', 'CLI Tools'],
  ['theme-bundle', 'Themes']
]

const ALLOWED_POST_INSTALL_STEPS = new Set(['msys2_configure', 'clink_configure'])
const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/

/**
 * Optional Packs Store: install, update, repair, inspect, and remove shells,
 * prompts, Nerd Fonts, CLI tools, theme bundles, and custom third-party packs
 * with clear installed inventory, disk location, and one-click usage actions.
 */
export class PacksPage {
  readonly el = h('div', 'st-packs-page')
  private packs: ExtendedPackStatus[] = []
  private loading = false
  private loaded = false
  private filter: PackFilter = 'all'
  private query = ''
  private probing = false
  private probes: MirrorProbeResult[] = []
  private customOpen = false
  private customPreviewSeq = 0
  private customValidationBlocked = false
  private activeJobs = new Map<string, PackProgressEvent>()
  private cancelling = new Set<string>()
  private packErrors = new Map<string, PackErrorRecord>()
  private expandedCards = new Map<string, boolean>()
  private expandedDescriptions = new Set<string>()
  private justInstalledId: string | null = null
  private pendingScrollPackId: string | null = null
  private highlightTimer = 0
  private cards = new Map<string, PackCardHandle>()

  private refreshBtn!: HTMLButtonElement
  private overviewEl = h('section', 'st-packs-overview')
  private mirrorButtons = new Map<PackMirrorPreset, HTMLButtonElement>()
  private customMirrorRow!: HTMLElement
  private customMirrorInput!: HTMLInputElement
  private probeBtn!: HTMLButtonElement
  private probeResultsEl = h('div', 'st-probe-results')
  private addBinsToggle!: HTMLInputElement
  private filterButtons = new Map<PackFilter, HTMLButtonElement>()
  private searchInput!: HTMLInputElement
  private searchClearBtn!: HTMLButtonElement
  private customDrawer = h('div', 'st-paste-drawer')
  private customSourceInput!: HTMLInputElement
  private customPreviewEl = h('div', 'st-pack-preview')
  private customSubmitBtn!: HTMLButtonElement
  private gridEl = h('div', 'st-pack-grid')

  constructor(private cb: PacksPageCallbacks) {
    this.build()
  }

  /** Closes the custom pack drawer if open (used by Settings Studio Escape handling). */
  closeOpenDrawer(): boolean {
    if (!this.customOpen) return false
    this.customOpen = false
    this.customDrawer.hidden = true
    return true
  }

  /** Focuses and highlights a specific pack card by ID. */
  focusPack(packId: string): void {
    this.filter = 'all'
    this.query = ''
    this.searchInput.value = ''
    this.searchClearBtn.hidden = true
    this.syncFilterButtons()
    this.expandedCards.set(packId, true)
    this.justInstalledId = packId
    this.pendingScrollPackId = packId
    if (this.loaded) {
      this.renderPacks()
    }
    this.scheduleHighlightClear(packId)
  }

  private build(): void {
    // Page Header
    const head = h('div', 'st-page-head')
    const headLeft = h('div', 'st-page-head-text')
    headLeft.append(
      h('h2', 'st-page-title', 'Optional Packs'),
      h('p', 'st-page-sub', 'Install shells, prompts, Nerd Fonts, and CLI tools on demand. Everything stays isolated inside byndery.')
    )

    const headActions = h('div', 'st-head-actions')
    const addCustomBtn = h('button', 'st-btn')
    addCustomBtn.type = 'button'
    addCustomBtn.append(svgIcon('plus', 'st-ic-sm'), h('span', '', 'Add Custom Pack'))
    addCustomBtn.addEventListener('click', () => {
      this.customOpen = !this.customOpen
      this.customDrawer.hidden = !this.customOpen
      if (this.customOpen) this.customSourceInput.focus()
    })

    this.refreshBtn = h('button', 'st-btn')
    this.refreshBtn.type = 'button'
    this.refreshBtn.append(svgIcon('refresh', 'st-ic-sm'), h('span', '', 'Refresh'))
    this.refreshBtn.addEventListener('click', () => void this.load(true, true))

    headActions.append(addCustomBtn, this.refreshBtn)
    head.append(headLeft, headActions)

    // Installed Overview Summary Strip
    this.renderOverview()

    // Mirror & Download Settings Card
    const mirrorCard = h('section', 'st-card st-mirror-card')
    const mirrorTop = h('div', 'st-mirror-row')
    mirrorTop.dataset.settingPath = 'packs.mirror'
    const mirrorLabel = h('div', 'st-mirror-info')
    mirrorLabel.append(
      h('div', 'st-row-title', 'Download Mirror'),
      h('div', 'st-row-hint', 'Choose Global (GitHub) or China mirror, or let Auto pick the fastest.')
    )

    const mirrorControls = h('div', 'st-mirror-controls')
    const seg = h('div', 'st-seg')
    seg.setAttribute('role', 'radiogroup')
    seg.setAttribute('aria-label', 'Download mirror')
    const presets: [PackMirrorPreset, string][] = [
      ['auto', 'Auto'],
      ['global', 'Global'],
      ['china', 'China'],
      ['custom', 'Custom']
    ]
    for (const [id, label] of presets) {
      const btn = h('button', 'st-seg-btn', label)
      btn.type = 'button'
      btn.setAttribute('role', 'radio')
      btn.addEventListener('click', () => {
        this.cb.setSetting(['packs', 'mirror'], id, 0)
        this.syncMirrorUI(id, this.customMirrorInput.value)
      })
      this.mirrorButtons.set(id, btn)
      seg.append(btn)
    }

    this.probeBtn = h('button', 'st-btn st-btn-sm')
    this.probeBtn.type = 'button'
    this.probeBtn.append(svgIcon('sync', 'st-ic-xs'), h('span', '', 'Probe Latency'))
    this.probeBtn.addEventListener('click', () => void this.runMirrorProbe())

    mirrorControls.append(seg, this.probeBtn)
    mirrorTop.append(mirrorLabel, mirrorControls)

    this.customMirrorRow = h('div', 'st-custom-mirror-row')
    this.customMirrorRow.dataset.settingPath = 'packs.customMirrorUrl'
    this.customMirrorRow.hidden = true
    const customMirrorInputLine = h('div', 'st-custom-mirror-line')
    this.customMirrorInput = h('input', 'st-input')
    this.customMirrorInput.type = 'url'
    this.customMirrorInput.placeholder = 'https://proxy.example.com/{url} or https://mirror.example.com/packs/{filename}'
    this.customMirrorInput.spellcheck = false
    this.customMirrorInput.addEventListener('change', () => {
      this.cb.setSetting(['packs', 'customMirrorUrl'], this.customMirrorInput.value.trim(), 0)
    })
    customMirrorInputLine.append(h('span', 'st-field-mini-label', 'Mirror URL'), this.customMirrorInput)
    const customMirrorHint = h(
      'div',
      'st-row-hint',
      'Use {url} for a full-URL proxy, {filename} for a flat mirror, or an https:// base folder URL.'
    )
    this.customMirrorRow.append(customMirrorInputLine, customMirrorHint)

    const binsRow = h('div', 'st-mirror-bins-row')
    binsRow.dataset.settingPath = 'packs.addBinsToPath'
    const binsText = h('div', 'st-row-text')
    const binsLbl = h('label', 'st-row-title', 'Add pack binaries to byndery terminal PATH')
    binsLbl.htmlFor = 'st-packs-bins-path'
    const binsHint = h(
      'div',
      'st-row-hint',
      'Makes installed CLI tools (rg, fd, fzf, bat, jq, starship) available inside new byndery terminals without modifying your system PATH.'
    )
    if (api.platform === 'win32' && this.cb.onNavigate) {
      binsHint.append(document.createTextNode(' '))
      const winPathLink = h('button', 'st-inline-link-btn', 'Configure Windows User PATH →')
      winPathLink.type = 'button'
      winPathLink.addEventListener('click', () => this.cb.onNavigate?.('integrations', 'integrations.toolsOnPath'))
      binsHint.append(winPathLink)
    }
    binsText.append(binsLbl, binsHint)
    this.addBinsToggle = h('input', 'st-switch')
    this.addBinsToggle.type = 'checkbox'
    this.addBinsToggle.id = 'st-packs-bins-path'
    this.addBinsToggle.addEventListener('change', () => {
      this.cb.setSetting(['packs', 'addBinsToPath'], this.addBinsToggle.checked, 0)
    })
    binsRow.append(binsText, this.addBinsToggle)

    mirrorCard.append(mirrorTop, this.probeResultsEl, this.customMirrorRow, binsRow)

    // Add Custom Third-Party Pack Drawer
    this.buildCustomDrawer()
    this.customDrawer.hidden = true

    // Search + Filter Toolbar
    const toolbar = h('div', 'st-scheme-toolbar')
    const searchWrap = h('div', 'st-inline-search')
    searchWrap.append(svgIcon('search', 'st-ic-sm'))
    this.searchInput = h('input', 'st-inline-search-input')
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search packs, tools, fonts, or prompts…'
    this.searchInput.spellcheck = false
    this.searchClearBtn = h('button', 'st-rail-search-clear')
    this.searchClearBtn.type = 'button'
    this.searchClearBtn.hidden = true
    this.searchClearBtn.setAttribute('aria-label', 'Clear pack search')
    this.searchClearBtn.append(svgIcon('close', 'st-ic-xs'))
    this.searchClearBtn.addEventListener('click', () => {
      this.searchInput.value = ''
      this.query = ''
      this.searchClearBtn.hidden = true
      this.applyFilter()
      this.searchInput.focus()
    })
    this.searchInput.addEventListener('input', () => {
      this.query = this.searchInput.value.trim().toLowerCase()
      this.searchClearBtn.hidden = !this.query
      this.applyFilter()
    })
    searchWrap.append(this.searchInput, this.searchClearBtn)

    const pills = h('div', 'st-pill-group')
    for (const [id, label] of FILTER_DEFS) {
      const btn = h('button', `st-pill${id === this.filter ? ' active' : ''}`, label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        this.filter = id
        this.syncFilterButtons()
        this.applyFilter()
      })
      this.filterButtons.set(id, btn)
      pills.append(btn)
    }
    toolbar.append(searchWrap, pills)

    this.el.append(head, this.overviewEl, mirrorCard, this.customDrawer, toolbar, this.gridEl)
    this.sync(this.cb.getState())
  }

  private renderOverview(): void {
    this.overviewEl.replaceChildren()

    if (!this.loaded) {
      const row = h('div', 'st-packs-ov-top')
      row.append(h('div', 'st-packs-ov-stats', 'Checking installed packs…'))
      this.overviewEl.append(row)
      return
    }

    const installed = this.packs.filter((p) => p.installed)
    const unhealthy = installed.filter((p) => !p.healthy)
    const updates = installed.filter((p) => p.updateAvailable)
    const knownDiskBytes = installed.reduce((sum, p) => sum + (p.installedSizeBytes ?? 0), 0)
    const hasDiskBytes = installed.some((p) => typeof p.installedSizeBytes === 'number' && p.installedSizeBytes > 0)
    const packsRoot = findPacksRootDir(installed)

    const top = h('div', 'st-packs-ov-top')
    const left = h('div', 'st-packs-ov-left')

    const headline = h('div', 'st-packs-ov-stats')
    if (installed.length === 0) {
      headline.append(
        h('strong', '', 'No optional packs installed'),
        h('span', 'st-dot-sep', '·'),
        h('span', 'st-packs-ov-sub', `${this.packs.filter((p) => p.supported).length} available for this OS`)
      )
    } else {
      headline.append(
        h('strong', '', `${installed.length} pack${installed.length === 1 ? '' : 's'} installed`)
      )
      if (hasDiskBytes) {
        headline.append(
          h('span', 'st-dot-sep', '·'),
          h('span', 'st-packs-ov-sub', `${formatBytes(knownDiskBytes)} on disk`)
        )
      }
      if (unhealthy.length > 0) {
        const repairChip = h('button', 'st-tag st-tag-warn st-tag-btn', `${unhealthy.length} needs repair`)
        repairChip.type = 'button'
        repairChip.addEventListener('click', () => this.setFilter('installed'))
        headline.append(repairChip)
      }
      if (updates.length > 0) {
        const upChip = h('button', 'st-tag st-tag-accent st-tag-btn', `${updates.length} update${updates.length === 1 ? '' : 's'}`)
        upChip.type = 'button'
        upChip.addEventListener('click', () => this.setFilter('installed'))
        headline.append(upChip)
      }
    }
    left.append(headline)

    const right = h('div', 'st-packs-ov-actions')
    if (packsRoot) {
      const openRootBtn = h('button', 'st-btn st-btn-sm')
      openRootBtn.type = 'button'
      openRootBtn.title = `Reveal ${toNativePath(packsRoot)}`
      openRootBtn.append(svgIcon('folderOpen', 'st-ic-xs'), h('span', '', 'Open Packs Folder'))
      openRootBtn.addEventListener('click', () => api.fs.reveal(packsRoot))
      right.append(openRootBtn)
    }

    top.append(left, right)

    // Category breakdown chips
    const chips = h('div', 'st-packs-ov-chips')
    for (const [kind, label] of CATEGORY_ORDER) {
      const totalKind = this.packs.filter((p) => p.manifest.kind === kind).length
      const instKind = installed.filter((p) => p.manifest.kind === kind).length
      const chip = h('button', `st-packs-ov-chip${instKind > 0 ? ' active' : ''}${this.filter === kind ? ' selected' : ''}`)
      chip.type = 'button'
      chip.title = `${instKind} of ${totalKind} ${label.toLowerCase()} installed`
      chip.append(
        svgIcon(KIND_ICONS[kind], 'st-ic-xs'),
        h('span', '', label),
        h('span', 'st-packs-ov-count', `${instKind}/${totalKind}`)
      )
      chip.addEventListener('click', () => {
        this.setFilter(this.filter === kind ? 'all' : kind)
      })
      chips.append(chip)
    }

    this.overviewEl.append(top, chips)
  }

  private setFilter(next: PackFilter): void {
    this.filter = next
    this.syncFilterButtons()
    this.renderOverview()
    this.applyFilter()
    if (this.pendingScrollPackId) {
      const target = this.cards.get(this.pendingScrollPackId)?.el
      if (target) {
        this.pendingScrollPackId = null
        requestAnimationFrame(() => target.scrollIntoView({ behavior: 'smooth', block: 'center' }))
      }
    }
  }

  private syncFilterButtons(): void {
    const counts: Record<PackFilter, number> = {
      all: this.packs.length,
      installed: this.packs.filter((p) => p.installed).length,
      'shell-env': this.packs.filter((p) => p.manifest.kind === 'shell-env').length,
      prompt: this.packs.filter((p) => p.manifest.kind === 'prompt').length,
      font: this.packs.filter((p) => p.manifest.kind === 'font').length,
      'cli-tools': this.packs.filter((p) => p.manifest.kind === 'cli-tools').length,
      'theme-bundle': this.packs.filter((p) => p.manifest.kind === 'theme-bundle').length
    }
    for (const [id, label] of FILTER_DEFS) {
      const btn = this.filterButtons.get(id)
      if (!btn) continue
      btn.classList.toggle('active', id === this.filter)
      btn.textContent = this.loaded ? `${label} (${counts[id]})` : label
    }
  }

  private buildCustomDrawer(): void {
    const header = h('div', 'st-drawer-head')
    header.append(
      h('span', 'st-drawer-title', 'Add Custom Pack Manifest'),
      h('span', 'st-tag st-tag-warn', 'Third-Party')
    )
    const note = h(
      'div',
      'st-row-hint',
      'Step 1: Choose a local .json manifest or enter an https:// URL. Step 2: Review what it will add, OS support, and SHA-256 checksums before adding. Files are not downloaded until you click Install.'
    )

    const inputRow = h('div', 'st-drawer-input-row')
    this.customSourceInput = h('input', 'st-input')
    this.customSourceInput.type = 'text'
    this.customSourceInput.placeholder = 'https://example.com/my-pack.json or /path/to/pack.json'
    this.customSourceInput.spellcheck = false
    this.customSourceInput.addEventListener('change', () => void this.previewCustomSource())
    this.customSourceInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void this.previewCustomSource()
      }
    })

    const browseBtn = h('button', 'st-btn', 'Browse…')
    browseBtn.type = 'button'
    browseBtn.addEventListener('click', async () => {
      const file = await api.workspace.pickFile([{ name: 'Pack Manifest', extensions: ['json'] }])
      if (!file) return
      this.customSourceInput.value = file
      void this.previewCustomSource()
    })

    const previewBtn = h('button', 'st-btn', 'Inspect')
    previewBtn.type = 'button'
    previewBtn.addEventListener('click', () => void this.previewCustomSource())

    inputRow.append(this.customSourceInput, browseBtn, previewBtn)

    this.customPreviewEl.hidden = true

    const footer = h('div', 'st-drawer-actions')
    const cancel = h('button', 'st-btn', 'Cancel')
    cancel.type = 'button'
    cancel.addEventListener('click', () => {
      this.customOpen = false
      this.customDrawer.hidden = true
    })

    this.customSubmitBtn = h('button', 'st-btn st-btn-primary', 'Add to Catalog')
    this.customSubmitBtn.type = 'button'
    this.customSubmitBtn.addEventListener('click', () => void this.submitCustomPack())

    footer.append(h('span', 'st-spacer'), cancel, this.customSubmitBtn)
    this.customDrawer.append(header, note, inputRow, this.customPreviewEl, footer)
  }

  private async previewCustomSource(): Promise<void> {
    const seq = ++this.customPreviewSeq
    const src = this.customSourceInput.value.trim()
    this.customValidationBlocked = false
    this.customSubmitBtn.disabled = false
    this.customPreviewEl.replaceChildren()
    if (!src) {
      this.customPreviewEl.hidden = true
      return
    }
    this.customPreviewEl.hidden = false

    // Reject insecure http:// immediately
    if (/^http:\/\//i.test(src)) {
      this.customValidationBlocked = true
      this.customSubmitBtn.disabled = true
      const box = h('div', 'st-pack-preview-box st-preview-error')
      box.append(
        h('div', 'st-pack-preview-head', 'Insecure URL Rejected'),
        h('div', 'st-row-hint st-warn-text', 'Custom pack manifests must use https:// or a local .json file. Plain http:// URLs are blocked.')
      )
      this.customPreviewEl.append(box)
      return
    }

    if (/^https:\/\//i.test(src)) {
      const box = h('div', 'st-pack-preview-box')
      const head = h('div', 'st-pack-preview-head')
      head.append(
        h('strong', '', 'Remote Manifest URL'),
        h('span', 'st-tag st-tag-ok', 'HTTPS')
      )
      box.append(
        head,
        h(
          'div',
          'st-row-hint',
          `byndery will download and validate ${src} (JSON schema, HTTPS-only artifact URLs, allowlisted post-install steps, and mandatory SHA-256 digests) before adding it to your catalog. No pack binaries download until you click Install.`
        )
      )
      this.customPreviewEl.append(box)
      return
    }

    const res = await api.fs.read(src).catch(() => null)
    if (seq !== this.customPreviewSeq) return
    this.customPreviewEl.replaceChildren()

    if (!res || res.text == null) {
      this.customValidationBlocked = true
      this.customSubmitBtn.disabled = true
      this.customPreviewEl.append(
        h('div', 'st-row-hint st-warn-text', 'Could not read that file path. Check the path or enter an https:// URL.')
      )
      return
    }

    try {
      const m = JSON.parse(res.text) as Partial<PackManifest>
      const errors: string[] = []
      const warnings: string[] = []

      if (!m.id || !PACK_ID_RE.test(m.id)) {
        errors.push('Invalid pack ID (must be 2-48 lowercase letters, digits, or hyphens).')
      }
      if (!m.name?.trim()) errors.push('Missing pack name.')
      if (!m.version?.trim()) errors.push('Missing pack version.')

      const platformKeys = Object.keys(m.platforms ?? {})
      const osCompatible = isCompatibleWithCurrentOs(platformKeys)
      if (!platformKeys.length) {
        errors.push('Manifest declares no platform artifacts.')
      } else if (!osCompatible) {
        warnings.push(`Not compatible with this OS (targets: ${platformKeys.join(', ')}).`)
      }

      const box = h('div', 'st-pack-preview-box')
      const top = h('div', 'st-pack-preview-head')
      top.append(
        h('strong', '', m.name || m.id || 'Unnamed Pack'),
        m.id ? h('code', 'st-code-inline', m.id) : h('span', 'st-tag st-tag-warn', 'Missing ID'),
        h('span', 'st-tag', `v${m.version || '?'}`),
        m.kind ? h('span', 'st-tag', PACK_KIND_LABELS[m.kind] ?? m.kind) : h('span', 'st-tag', 'Pack'),
        h('span', `st-tag ${osCompatible ? 'st-tag-ok' : 'st-tag-warn'}`, osCompatible ? 'Compatible with this OS' : 'Other OS')
      )
      box.append(top)
      if (m.summary) box.append(h('div', 'st-row-hint', m.summary))

      // Capabilities preview
      const capChips = buildProvidesPreviewChips(m.provides)
      const capWrap = h('div', 'st-custom-cap-list')
      capWrap.append(h('span', 'st-field-mini-label', 'Will provide:'))
      if (capChips.length) {
        for (const c of capChips) capWrap.append(h('span', 'st-chip', c))
      } else {
        capWrap.append(h('span', 'st-row-hint', 'Pack files only (no profiles, binaries, or fonts declared)'))
      }
      box.append(capWrap)

      // Artifacts & security audit
      const artifacts = Object.entries(m.platforms ?? {}).flatMap(([plat, def]) => {
        for (const step of def?.postInstallSteps ?? []) {
          if (!ALLOWED_POST_INSTALL_STEPS.has(step)) {
            errors.push(`Disallowed postInstallStep "${step}" on ${plat}.`)
          }
        }
        return (def?.artifacts ?? []).map((a) => ({ plat, a }))
      })

      if (artifacts.length) {
        const list = h('div', 'st-artifact-list')
        for (const { plat, a } of artifacts) {
          const item = h('div', 'st-artifact-item')
          const shaOk = typeof a.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(a.sha256.trim())
          const urls = Object.values(a.urls ?? {})
          const hasBadUrl = urls.length === 0 || urls.some((u) => !/^https:\/\//i.test(u.trim()))
          if (!shaOk) errors.push(`Artifact "${a.filename}" is missing a valid 64-char SHA-256 checksum.`)
          if (hasBadUrl) errors.push(`Artifact "${a.filename}" must use https:// download URLs.`)

          item.append(
            h('code', 'st-code-inline', `${plat}: ${a.filename}`),
            h('span', 'st-tag', a.size ? formatBytes(a.size) : a.format),
            h('span', `st-tag ${shaOk ? 'st-tag-ok' : 'st-tag-warn'}`, shaOk ? 'SHA-256 verified' : 'Missing SHA-256')
          )
          if (hasBadUrl) item.append(h('span', 'st-tag st-tag-warn', 'Non-HTTPS URL'))
          if (urls[0]) item.title = urls[0]
          list.append(item)
        }
        box.append(list)
      }

      if (errors.length) {
        this.customValidationBlocked = true
        this.customSubmitBtn.disabled = true
        const errBox = h('div', 'st-custom-validation-msg st-warn-text')
        errBox.textContent = `Cannot add: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1} more issue${errors.length > 2 ? 's' : ''})` : ''}`
        box.append(errBox)
      } else if (warnings.length) {
        box.append(h('div', 'st-custom-validation-msg st-warn-text', warnings.join(' ')))
      }

      this.customPreviewEl.append(box)
    } catch {
      this.customValidationBlocked = true
      this.customSubmitBtn.disabled = true
      this.customPreviewEl.append(h('div', 'st-row-hint st-warn-text', 'Invalid JSON file.'))
    }
  }

  private async submitCustomPack(): Promise<void> {
    const src = this.customSourceInput.value.trim()
    if (!src) {
      this.customSourceInput.focus()
      return
    }
    if (/^http:\/\//i.test(src)) {
      await this.previewCustomSource()
      return
    }
    if (this.customValidationBlocked) {
      showToast('Fix the manifest validation issues before adding.', 'warn')
      return
    }
    this.customSubmitBtn.disabled = true
    this.customSubmitBtn.textContent = 'Adding…'
    try {
      const added = (await api.packs.addCustom(src)) as ExtendedPackStatus
      showToast(`Added "${added.manifest.name}" to your pack catalog.`, 'success', {
        detail: 'Click Install on the card when you are ready to download and verify its files.'
      })
      this.customSourceInput.value = ''
      this.customPreviewEl.hidden = true
      this.customOpen = false
      this.customDrawer.hidden = true
      this.filter = 'all'
      this.justInstalledId = added.manifest.id
      await this.load(true)
      this.cb.onPacksChanged()
      this.scheduleHighlightClear(added.manifest.id)
    } catch (err) {
      showToast('Could not add custom pack.', 'error', { detail: String(err) })
    } finally {
      this.customSubmitBtn.disabled = false
      this.customSubmitBtn.textContent = 'Add to Catalog'
    }
  }

  sync(state: SettingsState): void {
    const p = state.effective.packs
    this.syncMirrorUI(p.mirror, p.customMirrorUrl)
    if (document.activeElement !== this.addBinsToggle) {
      this.addBinsToggle.checked = !!p.addBinsToPath
    }
    // Re-render installed cards cleanly if loaded so live font/PATH/profile badges stay accurate
    if (this.loaded && !this.activeJobs.size) {
      this.renderPacks()
    }
  }

  private syncMirrorUI(mirror: PackMirrorPreset, customUrl: string): void {
    for (const [id, btn] of this.mirrorButtons) {
      const active = id === mirror
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-checked', String(active))
    }
    this.customMirrorRow.hidden = mirror !== 'custom'
    if (document.activeElement !== this.customMirrorInput) {
      this.customMirrorInput.value = customUrl ?? ''
    }
  }

  async ensureLoaded(): Promise<void> {
    if (!this.loaded && !this.loading) await this.load(false)
  }

  async load(force: boolean, userInitiated = false): Promise<void> {
    if (this.loading && !force) return
    this.loading = true
    this.setRefreshLoading(true)
    if (!this.loaded) {
      this.gridEl.replaceChildren(h('div', 'st-empty-inline', 'Loading optional packs…'))
    }
    try {
      this.packs = (await api.packs.list()) as ExtendedPackStatus[]
      this.loaded = true
      this.syncFilterButtons()
      this.renderOverview()
      this.renderPacks()
      this.cb.onPacksLoaded?.(this.packs)
      if (userInitiated) showToast('Pack catalog refreshed.', 'info')
    } catch (err) {
      this.gridEl.replaceChildren(h('div', 'st-empty-inline st-warn-text', `Could not load packs: ${err}`))
      if (userInitiated) showToast('Could not refresh packs.', 'error', { detail: String(err) })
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

  private async runMirrorProbe(): Promise<void> {
    if (this.probing) return
    this.probing = true
    this.probeBtn.disabled = true
    this.probeBtn.classList.add('is-loading')
    this.probeResultsEl.replaceChildren(h('span', 'st-row-hint', 'Measuring mirror latency…'))
    try {
      this.probes = await api.packs.probeMirrors()
      this.probeResultsEl.replaceChildren()
      for (const r of this.probes) {
        const label = r.preset === 'china' ? 'China Mirror' : 'Global (GitHub)'
        const latency = r.latencyMs != null ? `${r.latencyMs} ms` : 'Unreachable'
        const cls = r.recommended ? 'st-tag st-tag-ok' : r.latencyMs == null ? 'st-tag st-tag-warn' : 'st-tag'
        const pill = h('span', cls, `${label}: ${latency}${r.recommended ? ' · Recommended' : ''}`)
        this.probeResultsEl.append(pill)
      }
    } catch (err) {
      this.probeResultsEl.replaceChildren(h('span', 'st-row-hint st-warn-text', `Probe failed: ${err}`))
    } finally {
      this.probing = false
      this.probeBtn.disabled = false
      this.probeBtn.classList.remove('is-loading')
    }
  }

  private renderPacks(): void {
    this.gridEl.replaceChildren()
    this.cards.clear()
    this.syncFilterButtons()
    this.renderOverview()

    if (!this.packs.length) {
      this.gridEl.append(h('div', 'st-empty-inline', 'No packs available.'))
      return
    }

    // Sort: supported before unsupported, needs-repair & update first, installed before available, official before custom
    const sorted = [...this.packs].sort((a, b) => {
      if (a.supported !== b.supported) return a.supported ? -1 : 1
      const aRepair = a.installed && !a.healthy
      const bRepair = b.installed && !b.healthy
      if (aRepair !== bRepair) return aRepair ? -1 : 1
      if (a.updateAvailable !== b.updateAvailable) return a.updateAvailable ? -1 : 1
      if (a.installed !== b.installed) return a.installed ? -1 : 1
      if (a.manifest.official !== b.manifest.official) return a.manifest.official ? -1 : 1
      return a.manifest.name.localeCompare(b.manifest.name)
    })

    for (const status of sorted) {
      const handle = this.createPackCard(status)
      this.cards.set(status.manifest.id, handle)
      this.gridEl.append(handle.el)
      const job = this.activeJobs.get(status.manifest.id)
      if (job) this.updateCardProgress(status.manifest.id, job)
    }
    this.applyFilter()
    if (this.pendingScrollPackId) {
      const target = this.cards.get(this.pendingScrollPackId)?.el
      if (target) {
        this.pendingScrollPackId = null
        requestAnimationFrame(() => target.scrollIntoView({ behavior: 'smooth', block: 'center' }))
      }
    }
  }

  private createPackCard(status: ExtendedPackStatus): PackCardHandle {
    const m = status.manifest
    const isFresh = this.justInstalledId === m.id
    const card = h(
      'article',
      `st-pack-card${status.installed ? ' installed' : ''}${!status.supported ? ' unsupported' : ''}${isFresh ? ' just-installed' : ''}`
    )
    card.dataset.packId = m.id

    const top = h('div', 'st-pack-top')
    const iconBox = h('div', 'st-pack-icon')
    iconBox.append(svgIcon(KIND_ICONS[m.kind] ?? 'package', 'st-ic-md'))

    const titleWrap = h('div', 'st-pack-title-wrap')
    const nameLine = h('div', 'st-pack-name-line')
    nameLine.append(h('h3', 'st-pack-name', m.name))
    nameLine.append(h('span', 'st-tag', `v${m.version}`))
    if (!m.official) nameLine.append(h('span', 'st-tag st-tag-warn', 'Third-Party'))

    if (!status.supported) {
      nameLine.append(h('span', 'st-tag', 'Other OS'))
    } else if (status.installed && !status.healthy) {
      nameLine.append(h('span', 'st-tag st-tag-warn', 'Needs Repair'))
    } else if (status.installed && status.updateAvailable) {
      nameLine.append(h('span', 'st-tag st-tag-accent', `Update (${status.installedVersion} → ${m.version})`))
    } else if (status.installed) {
      nameLine.append(h('span', 'st-tag st-tag-ok', 'Installed'))
    }

    // Before-install & general metadata line: Kind · Download Size · SHA-256 · License · Homepage
    const kindLine = h('div', 'st-pack-meta-line')
    kindLine.append(h('span', '', PACK_KIND_LABELS[m.kind] ?? m.kind))

    const dlBytes = estimateDownloadSize(status)
    if (dlBytes > 0) {
      kindLine.append(h('span', 'st-dot-sep', '·'), h('span', 'st-pack-dl-size', `${formatBytes(dlBytes)} download`))
    }

    const verified = isShaVerified(m)
    const shaBadge = h('span', `st-pack-verified ${verified ? 'ok' : 'warn'}`)
    shaBadge.append(svgIcon(verified ? 'check' : 'warning', 'st-ic-xs'), h('span', '', verified ? 'SHA-256' : 'Unverified'))
    shaBadge.title = verified
      ? 'Verified with SHA-256 checksum before extraction'
      : 'Checksum missing for one or more artifacts'
    kindLine.append(h('span', 'st-dot-sep', '·'), shaBadge)

    if (m.license) kindLine.append(h('span', 'st-dot-sep', '·'), h('span', '', m.license))

    if (m.homepage && /^https?:\/\//i.test(m.homepage.trim())) {
      const url = m.homepage.trim()
      const link = h('a', 'st-ext-link')
      link.href = url
      link.title = url
      link.append(h('span', '', 'Homepage'), svgIcon('external', 'st-ic-xs'))
      link.addEventListener('click', (e) => {
        e.preventDefault()
        api.fs.openExternal(url)
      })
      kindLine.append(h('span', 'st-dot-sep', '·'), link)
    }

    titleWrap.append(nameLine, kindLine)
    top.append(iconBox, titleWrap)

    const summary = h('p', 'st-pack-summary', m.summary)

    card.append(top, summary)

    // Uninstalled card: clear before-install "What it adds" preview chips + optional details toggle
    if (!status.installed) {
      const previewChips = buildProvidesPreviewChips(m.provides)
      if (previewChips.length) {
        const providesWrap = h('div', 'st-pack-chips')
        for (const label of previewChips) {
          providesWrap.append(h('span', 'st-chip', label))
        }
        card.append(providesWrap)
      }
      if (m.description && m.description.trim() && m.description.trim() !== m.summary.trim()) {
        const descOpen = this.expandedDescriptions.has(m.id)
        const descToggle = h('button', 'st-pack-desc-toggle', descOpen ? 'Hide details' : 'More details')
        descToggle.type = 'button'
        const descBody = h('p', 'st-pack-desc-body', m.description)
        descBody.hidden = !descOpen
        descToggle.addEventListener('click', () => {
          const next = !this.expandedDescriptions.has(m.id)
          if (next) this.expandedDescriptions.add(m.id)
          else this.expandedDescriptions.delete(m.id)
          descBody.hidden = !next
          descToggle.textContent = next ? 'Hide details' : 'More details'
        })
        card.append(descToggle, descBody)
      }
    } else {
      // Installed card: dedicated "What Was Added & Where" inventory panel + "Use It Now" actions
      card.append(this.buildInstalledContentsPanel(status))
    }

    // Extra health / MSYS2 preserved packages alerts
    const alerts = h('div', 'st-pack-alerts')
    if (status.installed && !status.healthy && status.missing.length) {
      alerts.append(
        h('div', 'st-row-hint st-warn-text', `Missing verified files: ${status.missing.join(', ')}`)
      )
    }
    if (status.extraPackages?.length) {
      alerts.append(
        h(
          'div',
          'st-row-hint',
          `Preserved pacman packages on repair: ${status.extraPackages.slice(0, 6).join(', ')}${status.extraPackages.length > 6 ? ` +${status.extraPackages.length - 6} more` : ''}`
        )
      )
    }
    if (alerts.childElementCount) card.append(alerts)

    // Persistent inline error banner with Retry when install/repair failed
    const errRec = this.packErrors.get(m.id)
    if (errRec) {
      const errBanner = h('div', 'st-pack-error-banner')
      const errLeft = h('div', 'st-pack-error-left')
      errLeft.append(
        svgIcon('warning', 'st-ic-sm'),
        h('span', 'st-pack-error-msg', errRec.message)
      )
      const errRight = h('div', 'st-pack-error-actions')
      const retryBtn = h('button', 'st-btn st-btn-xs st-btn-primary', 'Retry')
      retryBtn.type = 'button'
      retryBtn.addEventListener('click', () => void this.runInstallOrRepair(m.id, errRec.isRepair))
      const dismissBtn = h('button', 'st-icon-mini')
      dismissBtn.type = 'button'
      dismissBtn.title = 'Dismiss error'
      dismissBtn.setAttribute('aria-label', 'Dismiss error')
      dismissBtn.append(svgIcon('close', 'st-ic-xs'))
      dismissBtn.addEventListener('click', () => {
        this.packErrors.delete(m.id)
        this.renderPacks()
      })
      errRight.append(retryBtn, dismissBtn)
      errBanner.append(errLeft, errRight)
      card.append(errBanner)
    }

    // Progress bar (hidden unless active job)
    const progressWrap = h('div', 'st-progress-wrap')
    progressWrap.hidden = true
    const progressRow = h('div', 'st-progress-top')
    const progressLabel = h('span', 'st-progress-label', 'Preparing…')
    const cancelBtn = h('button', 'st-btn st-btn-xs', 'Cancel')
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', () => {
      this.cancelling.add(m.id)
      cancelBtn.disabled = true
      cancelBtn.textContent = 'Cancelling…'
      void api.packs.cancel(m.id)
    })
    progressRow.append(progressLabel, cancelBtn)
    const track = h('div', 'st-progress-track')
    const progressFill = h('div', 'st-progress-fill')
    track.append(progressFill)
    progressWrap.append(progressRow, track)

    // Action Buttons
    const actionsWrap = h('div', 'st-pack-actions')
    this.populateCardActions(actionsWrap, status)

    card.append(progressWrap, actionsWrap)

    return { el: card, status, progressWrap, progressFill, progressLabel, cancelBtn, actionsWrap }
  }

  private buildInstalledContentsPanel(status: ExtendedPackStatus): HTMLElement {
    const m = status.manifest
    const st = this.cb.getState()
    const items = resolveInstalledItems(status, st)
    const expanded = this.expandedCards.get(m.id) ?? true

    const panel = h('div', `st-pack-inv${expanded ? ' open' : ''}`)

    const headBtn = h('button', 'st-pack-inv-head')
    headBtn.type = 'button'
    headBtn.setAttribute('aria-expanded', String(expanded))

    const headLeft = h('span', 'st-pack-inv-title')
    const chev = svgIcon('chevronDown', 'st-ic-xs')
    chev.classList.add('st-inv-chev')
    headLeft.append(chev, h('span', '', 'Installed Contents'))

    const headRight = h('span', 'st-pack-inv-summary')
    const summaryParts: string[] = []
    if (items.length) summaryParts.push(`${items.length} item${items.length === 1 ? '' : 's'}`)
    if (typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0) {
      summaryParts.push(formatBytes(status.installedSizeBytes))
    }
    headRight.textContent = summaryParts.join(' · ')
    headBtn.append(headLeft, headRight)

    const body = h('div', 'st-pack-inv-body')
    body.hidden = !expanded

    headBtn.addEventListener('click', () => {
      const next = !body.hidden ? false : true
      this.expandedCards.set(m.id, next)
      body.hidden = !next
      panel.classList.toggle('open', next)
      headBtn.setAttribute('aria-expanded', String(next))
    })

    // 1. Optional fuller description when distinct from summary
    if (m.description && m.description.trim() && m.description.trim() !== m.summary.trim()) {
      body.append(h('div', 'st-pack-inv-desc', m.description))
    }

    // 2. Verified items actually added to byndery
    if (items.length > 0) {
      const invList = h('div', 'st-pack-inv-list')
      this.renderInventoryRows(invList, items, st)
      body.append(invList)
    }

    // 3. CLI Tools PATH clarity (Terminal PATH vs Windows User PATH)
    const hasBins =
      m.kind === 'cli-tools' ||
      Boolean(m.provides.bins?.length) ||
      items.some((i) => i.kind === 'bin')
    if (hasBins) {
      body.append(this.buildCliPathStatusBox(st))
    }

    // 4. Exact Install Location ("Where")
    if (status.installPath) {
      const nativePath = toNativePath(status.installPath)
      const loc = h('div', 'st-pack-loc')

      const locTop = h('div', 'st-pack-loc-row')
      const locLabel = h('span', 'st-pack-loc-label')
      locLabel.append(svgIcon('folder', 'st-ic-xs'), h('span', '', 'Location'))
      const pathCode = h('code', 'st-pack-loc-path', nativePath)
      pathCode.title = nativePath

      const locBtns = h('div', 'st-pack-loc-btns')
      const openBtn = h('button', 'st-btn st-btn-xs')
      openBtn.type = 'button'
      openBtn.title = `Reveal ${nativePath}`
      openBtn.append(svgIcon('folderOpen', 'st-ic-xs'), h('span', '', 'Open Folder'))
      openBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))

      const copyBtn = h('button', 'st-btn st-btn-xs')
      copyBtn.type = 'button'
      copyBtn.title = 'Copy install folder path'
      copyBtn.append(svgIcon('copy', 'st-ic-xs'), h('span', '', 'Copy Path'))
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(nativePath)
        const sp = copyBtn.querySelector('span')
        if (sp) {
          sp.textContent = 'Copied'
          window.setTimeout(() => {
            sp.textContent = 'Copy Path'
          }, 1500)
        }
        showToast(`Copied path: ${nativePath}`, 'success')
      })

      locBtns.append(openBtn, copyBtn)
      locTop.append(locLabel, pathCode, locBtns)
      loc.append(locTop)

      const metaBits: string[] = []
      if (typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0) {
        metaBits.push(`Disk: ${formatBytes(status.installedSizeBytes)}`)
      }
      const dateStr = formatInstalledDate(status.installedAt)
      if (dateStr) metaBits.push(`Installed ${dateStr}`)
      if (status.installedVersion) metaBits.push(`v${status.installedVersion}`)

      if (metaBits.length) {
        loc.append(h('div', 'st-pack-loc-meta', metaBits.join(' · ')))
      }
      body.append(loc)
    }

    // 5. Direct "Use It Now" Contextual Actions
    const useRow = this.buildUseItNowRow(status, st, items)
    if (useRow) body.append(useRow)

    panel.append(headBtn, body)
    return panel
  }

  private renderInventoryRows(container: HTMLElement, items: PackInstalledItem[], st: SettingsState): void {
    // Group bins and plugins cleanly so multi-tool packs stay crisp & scannable
    const bins = items.filter((i) => i.kind === 'bin')
    const plugins = items.filter((i) => i.kind === 'plugin')
    const others = items.filter((i) => i.kind !== 'bin' && i.kind !== 'plugin')

    for (const item of others) {
      const row = h('div', 'st-pack-inv-row')
      const active = item.active !== false
      const dot = h('span', `st-inv-dot ${active ? 'active' : 'inactive'}`)
      dot.title = active ? 'Active in byndery' : 'Installed (currently inactive)'

      const kindTag = h('span', 'st-inv-kind', INVENTORY_KIND_LABEL[item.kind] ?? item.kind)
      const label = h('span', 'st-inv-label', item.label)
      if (item.path) label.title = toNativePath(item.path)

      row.append(dot, kindTag, label)
      if (item.detail) row.append(h('span', 'st-inv-detail', item.detail))
      container.append(row)
    }

    if (bins.length > 0) {
      const row = h('div', 'st-pack-inv-row st-pack-inv-row-wrap')
      const anyActive = bins.some((b) => b.active !== false) && st.effective.packs.addBinsToPath
      const dot = h('span', `st-inv-dot ${anyActive ? 'active' : 'inactive'}`)
      dot.title = anyActive ? 'Available on byndery terminal PATH' : 'Terminal PATH is currently off'
      const kindTag = h('span', 'st-inv-kind', 'CLI')
      const chips = h('span', 'st-inv-bin-list')
      for (const b of bins) {
        const chip = h('code', `st-inv-bin-chip${b.active === false ? ' inactive' : ''}`, b.label)
        if (b.path) chip.title = toNativePath(b.path)
        else if (b.detail) chip.title = b.detail
        chips.append(chip)
      }
      const detail = st.effective.packs.addBinsToPath
        ? api.platform === 'win32' && st.effective.integrations.toolsOnPath
          ? 'Active in byndery & Windows User PATH'
          : 'On byndery terminal PATH (packs/bin)'
        : 'Terminal PATH off (enable above to use)'
      row.append(dot, kindTag, chips, h('span', 'st-inv-detail', detail))
      container.append(row)
    }

    if (plugins.length > 0) {
      const row = h('div', 'st-pack-inv-row st-pack-inv-row-wrap')
      const anyActive = plugins.some((p) => p.active !== false)
      const dot = h('span', `st-inv-dot ${anyActive ? 'active' : 'inactive'}`)
      const kindTag = h('span', 'st-inv-kind', 'Plugins')
      const chips = h('span', 'st-inv-bin-list')
      for (const p of plugins) {
        const chip = h('code', `st-inv-bin-chip${p.active === false ? ' inactive' : ''}`, p.label)
        if (p.path) chip.title = toNativePath(p.path)
        chips.append(chip)
      }
      row.append(dot, kindTag, chips)
      container.append(row)
    }
  }

  private buildCliPathStatusBox(st: SettingsState): HTMLElement {
    const box = h('div', 'st-pack-path-info')
    const termOn = !!st.effective.packs.addBinsToPath
    const winOn = !!st.effective.integrations.toolsOnPath

    const pills = h('div', 'st-pack-path-pills')
    pills.append(
      h(
        'span',
        `st-tag ${termOn ? 'st-tag-ok' : 'st-tag-warn'}`,
        `byndery Terminal PATH: ${termOn ? 'On' : 'Off'}`
      )
    )
    if (api.platform === 'win32') {
      pills.append(
        h(
          'span',
          `st-tag ${winOn ? 'st-tag-ok' : ''}`,
          `Windows User PATH: ${winOn ? 'On' : 'Off'}`
        )
      )
    }
    box.append(pills)

    const explain =
      api.platform === 'win32'
        ? 'Terminal PATH makes tools available inside byndery tabs. Windows User PATH (in Integrations) also exposes them to external shells.'
        : 'Binaries live in packs/bin and are injected into new byndery terminals when Terminal PATH is enabled above.'
    box.append(h('div', 'st-row-hint', explain))
    return box
  }

  private buildUseItNowRow(
    status: ExtendedPackStatus,
    st: SettingsState,
    items: PackInstalledItem[]
  ): HTMLElement | null {
    const m = status.manifest
    const row = h('div', 'st-pack-use-row')

    if (m.kind === 'shell-env') {
      const profile = findProfileForPack(status, st.profiles)
      if (profile) {
        if (this.cb.onOpenNewWindow) {
          const openBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft')
          openBtn.type = 'button'
          openBtn.append(h('span', '', `Open ${profile.name} Window`), svgIcon('arrowUpRight', 'st-ic-xs'))
          openBtn.addEventListener('click', () => {
            this.cb.onOpenNewWindow?.(profile.id)
            showToast(`Opened new ${profile.name} window.`, 'info')
          })
          row.append(openBtn)
        }
        if (this.cb.onNavigate) {
          const cfgBtn = h('button', 'st-btn st-btn-sm')
          cfgBtn.type = 'button'
          cfgBtn.append(svgIcon('sliders', 'st-ic-xs'), h('span', '', 'Configure Profile'))
          cfgBtn.addEventListener('click', () => this.cb.onNavigate?.(`profile:${profile.id}`))
          row.append(cfgBtn)
        }
      }
    } else if (m.kind === 'font') {
      const family = m.provides.fonts?.[0]?.family || items.find((i) => i.kind === 'font')?.label
      if (family) {
        const isSymbolOnly = m.id === 'nerd-symbols' || /\bsymbols\b/i.test(family)
        const currentFont = st.effective.profileDefaults.fontFamily
        const currentFallbacks = st.effective.profileDefaults.fallbackFonts ?? []

        if (isSymbolOnly) {
          const inFallback = currentFallbacks.some((f) => f.toLowerCase() === family.toLowerCase())
          if (inFallback) {
            row.append(h('span', 'st-tag st-tag-ok', 'Active in Fallback Chain'))
          } else {
            const addFbBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft')
            addFbBtn.type = 'button'
            addFbBtn.append(svgIcon('font', 'st-ic-xs'), h('span', '', 'Add to Fallback Chain'))
            addFbBtn.addEventListener('click', () => {
              const prev = [...currentFallbacks]
              const next = [family, ...prev.filter((f) => f.toLowerCase() !== family.toLowerCase())]
              this.cb.setSetting(['profileDefaults', 'fallbackFonts'], next, 0)
              showToast(`Added "${family}" to terminal fallback fonts.`, 'success', {
                action: {
                  label: 'Undo',
                  run: () => this.cb.setSetting(['profileDefaults', 'fallbackFonts'], prev, 0)
                }
              })
            })
            row.append(addFbBtn)
          }
        } else {
          const isActive = currentFont.toLowerCase() === family.toLowerCase()
          if (isActive) {
            row.append(h('span', 'st-tag st-tag-ok', 'Active Terminal Font'))
          } else {
            const applyBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft')
            applyBtn.type = 'button'
            applyBtn.append(svgIcon('font', 'st-ic-xs'), h('span', '', 'Apply to Terminal'))
            applyBtn.addEventListener('click', () => {
              const prev = currentFont
              this.cb.setSetting(['profileDefaults', 'fontFamily'], family, 0)
              showToast(`Terminal font set to "${family}".`, 'success', {
                detail: 'Applied to Profile Defaults and live preview.',
                action: {
                  label: 'Undo',
                  run: () => this.cb.setSetting(['profileDefaults', 'fontFamily'], prev, 0)
                }
              })
            })
            row.append(applyBtn)
          }
        }

        if (this.cb.onNavigate) {
          const typoBtn = h('button', 'st-btn st-btn-sm')
          typoBtn.type = 'button'
          typoBtn.append(svgIcon('sliders', 'st-ic-xs'), h('span', '', 'Font Settings'))
          typoBtn.addEventListener('click', () => this.cb.onNavigate?.('defaults', 'profileDefaults.fontFamily'))
          row.append(typoBtn)
        }
      }
    } else if (m.kind === 'prompt') {
      const promptMode = st.effective.profileDefaults.promptStyle
      const isStarship = m.provides.prompt === 'starship' || m.id === 'starship'
      if (promptMode === 'none') {
        row.append(h('span', 'st-tag st-tag-warn', 'Prompt mode is None'))
        const enableBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft', isStarship ? 'Use Starship' : 'Enable Auto Prompt')
        enableBtn.type = 'button'
        enableBtn.addEventListener('click', () => {
          const prev = promptMode
          const next = isStarship ? 'starship' : 'auto'
          this.cb.setSetting(['profileDefaults', 'promptStyle'], next, 0)
          showToast(`Prompt mode set to ${isStarship ? 'Starship' : 'Auto'}.`, 'success', {
            action: { label: 'Undo', run: () => this.cb.setSetting(['profileDefaults', 'promptStyle'], prev, 0) }
          })
        })
        row.append(enableBtn)
      } else if (isStarship) {
        const activeText =
          promptMode === 'starship' || promptMode === 'auto'
            ? 'Active in new zsh, bash & PowerShell tabs'
            : `Prompt mode set to ${promptMode}`
        row.append(h('span', `st-tag ${promptMode === 'starship' || promptMode === 'auto' ? 'st-tag-ok' : ''}`, activeText))
        if (promptMode !== 'starship') {
          const useBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft', 'Set Default to Starship')
          useBtn.type = 'button'
          useBtn.addEventListener('click', () => {
            const prev = promptMode
            this.cb.setSetting(['profileDefaults', 'promptStyle'], 'starship', 0)
            showToast('Prompt mode set to Starship.', 'success', {
              action: { label: 'Undo', run: () => this.cb.setSetting(['profileDefaults', 'promptStyle'], prev, 0) }
            })
          })
          row.append(useBtn)
        }
      } else {
        row.append(h('span', 'st-tag st-tag-ok', 'Active in new Zsh tabs'))
      }

      if (this.cb.onNavigate) {
        const shellBtn = h('button', 'st-btn st-btn-sm')
        shellBtn.type = 'button'
        shellBtn.append(svgIcon('sliders', 'st-ic-xs'), h('span', '', 'Shell Settings'))
        shellBtn.addEventListener('click', () => this.cb.onNavigate?.('defaults', 'profileDefaults.promptStyle'))
        row.append(shellBtn)
      }
    } else if (m.kind === 'cli-tools') {
      if (!st.effective.packs.addBinsToPath) {
        const enBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft', 'Enable Terminal PATH')
        enBtn.type = 'button'
        enBtn.addEventListener('click', () => {
          this.cb.setSetting(['packs', 'addBinsToPath'], true, 0)
          showToast('Pack binaries enabled in new byndery terminals.', 'success')
        })
        row.append(enBtn)
      }
      if (api.platform === 'win32' && this.cb.onNavigate) {
        const intBtn = h('button', 'st-btn st-btn-sm')
        intBtn.type = 'button'
        intBtn.append(svgIcon('plug', 'st-ic-xs'), h('span', '', 'Windows User PATH'))
        intBtn.addEventListener('click', () => this.cb.onNavigate?.('integrations', 'integrations.toolsOnPath'))
        row.append(intBtn)
      }
    } else if (m.kind === 'theme-bundle') {
      if (this.cb.onNavigate) {
        const scBtn = h('button', 'st-btn st-btn-sm st-btn-accent-soft')
        scBtn.type = 'button'
        scBtn.append(svgIcon('palette', 'st-ic-xs'), h('span', '', 'View Color Schemes'))
        scBtn.addEventListener('click', () => this.cb.onNavigate?.('schemes'))
        row.append(scBtn)
      }
    }

    return row.childElementCount > 0 ? row : null
  }

  private populateCardActions(wrap: HTMLElement, status: ExtendedPackStatus): void {
    wrap.replaceChildren()
    const m = status.manifest
    const busy = this.activeJobs.has(m.id)

    if (!status.installed) {
      const installBtn = h('button', 'st-btn st-btn-primary')
      installBtn.type = 'button'
      installBtn.disabled = !status.supported || busy
      installBtn.append(
        svgIcon('download', 'st-ic-xs'),
        h('span', '', status.supported ? 'Install' : 'Not available on this OS')
      )
      installBtn.addEventListener('click', () => void this.runInstallOrRepair(m.id, false))
      wrap.append(installBtn)
    } else {
      if (status.updateAvailable) {
        const upBtn = h('button', 'st-btn st-btn-primary', `Update to v${m.version}`)
        upBtn.type = 'button'
        upBtn.disabled = busy
        upBtn.addEventListener('click', () => void this.runInstallOrRepair(m.id, false))
        wrap.append(upBtn)
      }

      const repairBtn = h('button', `st-btn${!status.healthy ? ' st-btn-primary' : ''}`, 'Repair')
      repairBtn.type = 'button'
      repairBtn.disabled = busy
      repairBtn.title = 'Reinstall pack files cleanly while keeping your own packages and config'
      repairBtn.addEventListener('click', () => void this.runInstallOrRepair(m.id, true))
      wrap.append(repairBtn)

      const unBtn = h('button', 'st-btn st-btn-danger', 'Uninstall')
      unBtn.type = 'button'
      unBtn.disabled = busy
      unBtn.addEventListener('click', () => void this.uninstallPack(status))
      wrap.append(unBtn)
    }

    if (!m.official) {
      const rmBtn = h('button', 'st-btn st-btn-subtle', 'Remove from Catalog')
      rmBtn.type = 'button'
      rmBtn.disabled = busy
      rmBtn.title = status.installed
        ? 'Removes this custom pack from your catalog and deletes its installed files'
        : 'Removes this custom manifest from your catalog'
      rmBtn.addEventListener('click', () => void this.removeCustomPack(status))
      wrap.append(rmBtn)
    }
  }

  private async runInstallOrRepair(id: string, isRepair: boolean): Promise<void> {
    if (this.activeJobs.has(id)) return
    const existing = this.packs.find((p) => p.manifest.id === id)
    const isUpdate = Boolean(!isRepair && existing?.installed)

    this.packErrors.delete(id)
    this.cancelling.delete(id)
    const initial: PackProgressEvent = {
      packId: id,
      stage: 'downloading',
      fraction: 0,
      message: isRepair ? 'Starting repair…' : isUpdate ? 'Starting update…' : 'Starting download…'
    }
    this.activeJobs.set(id, initial)
    this.renderPacks()

    try {
      const onProg = (ev: PackProgressEvent) => {
        this.activeJobs.set(id, ev)
        this.updateCardProgress(id, ev)
      }
      const nextStatus = (isRepair
        ? await api.packs.repair(id, onProg)
        : await api.packs.install(id, onProg)) as ExtendedPackStatus

      this.activeJobs.delete(id)
      this.cancelling.delete(id)
      this.packErrors.delete(id)
      const idx = this.packs.findIndex((p) => p.manifest.id === id)
      if (idx >= 0) this.packs[idx] = nextStatus

      // Auto-expand installed contents & highlight card
      this.expandedCards.set(id, true)
      this.justInstalledId = id
      this.renderPacks()
      this.scheduleHighlightClear(id)
      this.cb.onPacksLoaded?.(this.packs)
      this.cb.onPacksChanged()

      const verb = isRepair ? 'Repaired' : isUpdate ? 'Updated' : 'Installed'
      const detail = summarizeWhatWasAdded(nextStatus)
      const toastAction = this.buildPostInstallToastAction(nextStatus)
      showToast(`${verb} "${nextStatus.manifest.name}".`, 'success', {
        detail,
        durationMs: 5200,
        action: toastAction
      })
    } catch (err) {
      const last = this.activeJobs.get(id)
      const wasCancelled = this.cancelling.has(id) || last?.stage === 'cancelled' || /cancel/i.test(String(err))
      this.activeJobs.delete(id)
      this.cancelling.delete(id)
      if (wasCancelled) {
        this.packErrors.delete(id)
        this.renderPacks()
        showToast('Pack installation cancelled.', 'info')
      } else {
        const msg = cleanErrorMessage(err)
        this.packErrors.set(id, { message: msg, isRepair })
        this.renderPacks()
        showToast(
          isRepair ? 'Pack repair failed.' : isUpdate ? 'Pack update failed.' : 'Pack installation failed.',
          'error',
          { detail: msg }
        )
      }
    }
  }

  private buildPostInstallToastAction(status: ExtendedPackStatus): { label: string; run: () => void } | undefined {
    const m = status.manifest
    if (m.kind === 'font' && m.provides.fonts?.length) {
      const family = m.provides.fonts[0].family
      if (m.id !== 'nerd-symbols' && !/\bsymbols\b/i.test(family)) {
        return {
          label: 'Apply to Terminal',
          run: () => {
            const prev = this.cb.getState().effective.profileDefaults.fontFamily
            this.cb.setSetting(['profileDefaults', 'fontFamily'], family, 0)
            showToast(`Terminal font set to "${family}".`, 'success', {
              action: { label: 'Undo', run: () => this.cb.setSetting(['profileDefaults', 'fontFamily'], prev, 0) }
            })
          }
        }
      }
    }
    if (m.kind === 'theme-bundle' && this.cb.onNavigate) {
      return { label: 'View Schemes', run: () => this.cb.onNavigate?.('schemes') }
    }
    if (status.installPath) {
      const target = status.installPath
      return { label: 'Open Folder', run: () => api.fs.reveal(target) }
    }
    return undefined
  }

  private scheduleHighlightClear(id: string): void {
    if (this.highlightTimer) window.clearTimeout(this.highlightTimer)
    this.highlightTimer = window.setTimeout(() => {
      if (this.justInstalledId === id) {
        this.justInstalledId = null
        this.cards.get(id)?.el.classList.remove('just-installed')
      }
    }, 2600)
  }

  private updateCardProgress(id: string, ev: PackProgressEvent): void {
    const handle = this.cards.get(id)
    if (!handle) return
    const active = ev.stage !== 'done' && ev.stage !== 'error' && ev.stage !== 'cancelled'
    handle.progressWrap.hidden = !active
    handle.actionsWrap.hidden = active

    const isCancelling = this.cancelling.has(id)
    handle.cancelBtn.disabled = isCancelling || ev.stage === 'configuring' || ev.stage === 'verifying'
    handle.cancelBtn.textContent = isCancelling ? 'Cancelling…' : 'Cancel'

    const pct = Math.max(0, Math.min(100, Math.round((ev.fraction || 0) * 100)))
    handle.progressFill.style.width = `${pct}%`

    const stageNames: Record<PackProgressEvent['stage'], string> = {
      downloading: 'Downloading',
      verifying: 'Verifying SHA-256',
      extracting: 'Extracting',
      configuring: 'Configuring',
      done: 'Complete',
      error: 'Error',
      cancelled: 'Cancelled'
    }
    const parts = [`${stageNames[ev.stage]} · ${pct}%`]
    if (ev.bytesDownloaded != null && ev.bytesTotal) {
      parts.push(`(${formatBytes(ev.bytesDownloaded)} / ${formatBytes(ev.bytesTotal)})`)
    }
    if (ev.message) {
      parts.push(`— ${ev.message}`)
    }
    handle.progressLabel.textContent = parts.join(' ')
  }

  private async uninstallPack(status: ExtendedPackStatus): Promise<void> {
    const nativeLoc = status.installPath ? toNativePath(status.installPath) : 'its pack folder'
    const res = await api.confirm(
      `Uninstall "${status.manifest.name}"?`,
      `Deletes all installed files under ${nativeLoc} and unlinks any binaries in packs/bin.`,
      ['Uninstall', 'Cancel']
    )
    if (res !== 0) return
    try {
      const updated = (await api.packs.uninstall(status.manifest.id)) as ExtendedPackStatus
      this.packErrors.delete(status.manifest.id)
      const idx = this.packs.findIndex((p) => p.manifest.id === status.manifest.id)
      if (idx >= 0) this.packs[idx] = updated
      this.renderPacks()
      this.cb.onPacksLoaded?.(this.packs)
      this.cb.onPacksChanged()
      showToast(`Uninstalled "${status.manifest.name}".`, 'info')
    } catch (err) {
      showToast('Could not uninstall pack.', 'error', { detail: String(err) })
    }
  }

  private async removeCustomPack(status: ExtendedPackStatus): Promise<void> {
    const detail = status.installed
      ? `Removes this custom pack from your catalog and deletes its installed files under ${status.installPath ? toNativePath(status.installPath) : 'its pack folder'}.`
      : 'Removes this custom pack manifest from your catalog. No files are installed on disk.'
    const confirmBtn = status.installed ? 'Remove & Delete Files' : 'Remove from Catalog'
    const res = await api.confirm(`Remove "${status.manifest.name}"?`, detail, [confirmBtn, 'Cancel'])
    if (res !== 0) return
    try {
      await api.packs.removeCustom(status.manifest.id)
      this.packErrors.delete(status.manifest.id)
      this.packs = this.packs.filter((p) => p.manifest.id !== status.manifest.id)
      this.renderPacks()
      this.cb.onPacksLoaded?.(this.packs)
      this.cb.onPacksChanged()
      showToast(
        status.installed
          ? `Removed "${status.manifest.name}" and deleted its installed files.`
          : `Removed "${status.manifest.name}" from catalog.`,
        'info'
      )
    } catch (err) {
      showToast('Could not remove custom pack.', 'error', { detail: String(err) })
    }
  }

  private applyFilter(): void {
    let visible = 0
    for (const { el, status } of this.cards.values()) {
      const m = status.manifest
      const matchFilter =
        this.filter === 'all' ||
        (this.filter === 'installed' ? status.installed : m.kind === this.filter)
      const fontFams = (m.provides.fonts ?? []).map((f) => f.family).join(' ')
      const itemLabels = (status.installedItems ?? []).map((i) => `${i.label} ${i.detail ?? ''}`).join(' ')
      const haystack = [
        m.name,
        m.id,
        m.summary,
        m.description,
        PACK_KIND_LABELS[m.kind] ?? m.kind,
        (m.provides.bins ?? []).join(' '),
        (m.provides.profiles ?? []).join(' '),
        fontFams,
        m.provides.prompt ?? '',
        m.provides.zshPlugins ? 'zsh plugins autosuggestions syntax highlighting completions' : '',
        itemLabels
      ]
        .join(' ')
        .toLowerCase()
      const matchQuery = !this.query || haystack.includes(this.query)
      const show = matchFilter && matchQuery
      el.hidden = !show
      if (show) visible++
    }
    let empty = this.gridEl.querySelector('.st-empty-filter') as HTMLElement | null
    if (visible === 0 && this.packs.length > 0) {
      if (!empty) {
        empty = h('div', 'st-empty-inline st-empty-filter', '')
        this.gridEl.append(empty)
      }
      empty.textContent =
        this.filter === 'installed' && !this.query
          ? 'No optional packs are installed yet. Switch to All to browse available packs.'
          : 'No optional packs match that filter.'
    } else {
      empty?.remove()
    }
  }
}

// ---- Helpers ----

const INVENTORY_KIND_LABEL: Record<PackInstalledItem['kind'], string> = {
  profile: 'Profile',
  bin: 'CLI',
  font: 'Font',
  prompt: 'Prompt',
  plugin: 'Plugin',
  theme: 'Theme',
  file: 'File'
}

function toNativePath(p: string): string {
  return api.platform === 'win32' ? p.replace(/\//g, '\\') : p
}

function findPacksRootDir(installed: ExtendedPackStatus[]): string | null {
  for (const p of installed) {
    if (!p.installPath) continue
    const trimmed = p.installPath.replace(/[\\/]+$/, '')
    const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    if (sep > 0) return trimmed.slice(0, sep)
  }
  return null
}

function currentPlatformPrefixes(): string[] {
  if (api.platform === 'win32') return ['windows-x64', 'windows-arm64']
  if (api.platform === 'darwin') return ['macos-arm64', 'macos-x64']
  return ['linux-x64', 'linux-arm64']
}

function isCompatibleWithCurrentOs(platformKeys: string[]): boolean {
  if (platformKeys.includes('any')) return true
  const osPrefix = api.platform === 'win32' ? 'windows-' : api.platform === 'darwin' ? 'macos-' : 'linux-'
  return platformKeys.some((k) => k.startsWith(osPrefix))
}

function estimateDownloadSize(status: ExtendedPackStatus): number {
  if (typeof status.downloadSizeBytes === 'number' && status.downloadSizeBytes > 0) {
    return status.downloadSizeBytes
  }
  const plats = status.manifest.platforms ?? {}
  const preferredKeys = [...currentPlatformPrefixes(), 'any']
  for (const key of preferredKeys) {
    const spec = plats[key]
    if (spec?.artifacts?.length) {
      return spec.artifacts.reduce((acc, a) => acc + (a.size || 0), 0)
    }
  }
  const first = Object.values(plats)[0]
  return (first?.artifacts ?? []).reduce((acc, a) => acc + (a.size || 0), 0)
}

function isShaVerified(manifest: PackManifest): boolean {
  if (manifest.official) return true
  const arts = Object.values(manifest.platforms ?? {}).flatMap((p) => p?.artifacts ?? [])
  return arts.length > 0 && arts.every((a) => /^[0-9a-f]{64}$/i.test((a.sha256 ?? '').trim()))
}

function buildProvidesPreviewChips(provides?: PackManifest['provides']): string[] {
  if (!provides) return []
  const out: string[] = []
  if (provides.profiles?.length) {
    for (const p of provides.profiles) out.push(`Profile: ${p}`)
  }
  if (provides.prompt) {
    out.push(`Prompt: ${provides.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship'}`)
  }
  if (provides.zshPlugins) {
    out.push('Zsh plugins (5)')
  }
  if (provides.bins?.length) {
    out.push(`CLI: ${provides.bins.join(', ')}`)
  }
  if (provides.fonts?.length) {
    const grouped = new Map<string, number>()
    for (const f of provides.fonts) {
      grouped.set(f.family, (grouped.get(f.family) ?? 0) + 1)
    }
    for (const [fam, count] of grouped) {
      out.push(count > 1 ? `Font: ${fam} (${count} styles)` : `Font: ${fam}`)
    }
  }
  return out
}

function findProfileForPack(status: ExtendedPackStatus, profiles: Profile[]): Profile | null {
  const byPackId = profiles.find((p) => p.packId === status.manifest.id)
  if (byPackId) return byPackId
  const declared = status.manifest.provides.profiles ?? []
  for (const key of declared) {
    const direct = profiles.find((p) => p.id === key || p.shellKind === key)
    if (direct) return direct
  }
  if (status.manifest.id === 'msys2-zsh') {
    return profiles.find((p) => p.shellKind === 'zsh') ?? null
  }
  if (status.manifest.id === 'clink') {
    return profiles.find((p) => p.shellKind === 'cmd') ?? null
  }
  return null
}

function resolveInstalledItems(status: ExtendedPackStatus, st: SettingsState): PackInstalledItem[] {
  if (status.installedItems && status.installedItems.length > 0) {
    return status.installedItems
  }
  // Sensible fallback constructed from manifest.provides + active settings when backend doesn't populate installedItems
  const m = status.manifest
  const items: PackInstalledItem[] = []
  if (m.provides.profiles?.length) {
    const matched = findProfileForPack(status, st.profiles)
    for (const p of m.provides.profiles) {
      items.push({
        kind: 'profile',
        label: matched ? matched.name : p,
        detail: m.id === 'clink' ? 'Enhances Command Prompt with readline & OSC 133/7' : 'Available as dedicated shell window',
        active: true
      })
    }
  }
  if (m.provides.prompt) {
    const promptMode = st.effective.profileDefaults.promptStyle
    items.push({
      kind: 'prompt',
      label: m.provides.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship',
      detail: promptMode === 'none' ? 'Prompt style set to None' : 'Active in new terminal tabs',
      active: promptMode !== 'none'
    })
  }
  if (m.provides.zshPlugins) {
    for (const pl of [
      'zsh-autosuggestions',
      'zsh-syntax-highlighting',
      'zsh-completions',
      'zsh-history-substring-search',
      'git-aliases'
    ]) {
      items.push({ kind: 'plugin', label: pl, active: true })
    }
  }
  if (m.provides.fonts?.length) {
    const grouped = new Map<string, number>()
    for (const f of m.provides.fonts) {
      grouped.set(f.family, (grouped.get(f.family) ?? 0) + 1)
    }
    for (const [family, count] of grouped) {
      items.push({
        kind: 'font',
        label: family,
        detail: `${count} style${count === 1 ? '' : 's'} loaded in byndery`,
        active: true
      })
    }
  }
  if (m.provides.bins?.length) {
    const binsOn = !!st.effective.packs.addBinsToPath
    for (const bin of m.provides.bins) {
      items.push({
        kind: 'bin',
        label: bin,
        active: binsOn
      })
    }
  }
  if (!items.length && status.installPath) {
    items.push({
      kind: 'file',
      label: m.name,
      detail: 'Installed in local pack directory',
      path: status.installPath,
      active: status.healthy
    })
  }
  return items
}

function summarizeWhatWasAdded(status: ExtendedPackStatus): string {
  const m = status.manifest
  const parts: string[] = []
  if (m.provides.profiles?.length) {
    parts.push(`Profile: ${m.provides.profiles.join(', ')}`)
  }
  if (m.provides.bins?.length) {
    parts.push(`Added ${m.provides.bins.join(', ')} to packs/bin`)
  }
  if (m.provides.fonts?.length) {
    const fams = [...new Set(m.provides.fonts.map((f) => f.family))]
    parts.push(`Loaded font ${fams.join(', ')}`)
  }
  if (m.provides.prompt) {
    parts.push(`Prompt: ${m.provides.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship'}`)
  }
  if (m.provides.zshPlugins) {
    parts.push('Zsh plugins enabled')
  }
  if (!parts.length && status.installPath) {
    return `Installed to ${toNativePath(status.installPath)}`
  }
  return parts.join(' · ')
}

function formatInstalledDate(raw?: number | string | null): string | null {
  if (raw == null || raw === '') return null
  let ms: number
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    ms = raw < 1e12 ? raw * 1000 : raw
  } else {
    const parsed = Date.parse(raw)
    if (!Number.isFinite(parsed)) return null
    ms = parsed
  }
  const d = new Date(ms)
  try {
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
  } catch {
    return d.toISOString().slice(0, 10)
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function cleanErrorMessage(err: unknown): string {
  const s = String(err ?? 'Unknown error').replace(/^Error:\s*/i, '').trim()
  return s || 'Unknown error'
}
