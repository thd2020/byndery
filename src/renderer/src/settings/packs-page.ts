import {
  PACK_KIND_LABELS,
  type MirrorProbeResult,
  type PackKind,
  type PackManifest,
  type PackMirrorPreset,
  type PackProgressEvent,
  type PackStatus
} from '../../../shared/packs'
import type { SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon, type IconName } from '../icons'
import { showToast } from '../toast'

type PackFilter = 'all' | PackKind | 'installed'

export interface PacksPageCallbacks {
  getState: () => SettingsState
  setSetting: (path: string[], value: unknown, debounceMs?: number) => void
  onPacksChanged: () => void
}

interface PackCardHandle {
  el: HTMLElement
  status: PackStatus
  progressWrap: HTMLElement
  progressFill: HTMLElement
  progressLabel: HTMLElement
  cancelBtn: HTMLButtonElement
  actionsWrap: HTMLElement
}

const KIND_ICONS: Record<PackKind, IconName> = {
  'shell-env': 'terminal',
  prompt: 'sparkle',
  font: 'font',
  'cli-tools': 'package',
  'theme-bundle': 'palette'
}

/**
 * Optional Packs Store: install, update, repair, and remove shells, prompts,
 * Nerd Fonts, CLI tools, and custom third-party packs with mirror probing and
 * streaming progress.
 */
export class PacksPage {
  readonly el = h('div', 'st-packs-page')
  private packs: PackStatus[] = []
  private loading = false
  private loaded = false
  private filter: PackFilter = 'all'
  private query = ''
  private probing = false
  private probes: MirrorProbeResult[] = []
  private customOpen = false
  private activeJobs = new Map<string, PackProgressEvent>()
  private cards = new Map<string, PackCardHandle>()

  private mirrorButtons = new Map<PackMirrorPreset, HTMLButtonElement>()
  private customMirrorRow!: HTMLElement
  private customMirrorInput!: HTMLInputElement
  private probeBtn!: HTMLButtonElement
  private probeResultsEl = h('div', 'st-probe-results')
  private addBinsToggle!: HTMLInputElement
  private filterButtons = new Map<PackFilter, HTMLButtonElement>()
  private searchInput!: HTMLInputElement
  private customDrawer = h('div', 'st-paste-drawer')
  private customSourceInput!: HTMLInputElement
  private customPreviewEl = h('div', 'st-pack-preview')
  private customSubmitBtn!: HTMLButtonElement
  private gridEl = h('div', 'st-pack-grid')

  constructor(private cb: PacksPageCallbacks) {
    this.build()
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

    const refreshBtn = h('button', 'st-btn')
    refreshBtn.type = 'button'
    refreshBtn.append(svgIcon('refresh', 'st-ic-sm'), h('span', '', 'Refresh'))
    refreshBtn.addEventListener('click', () => void this.load(true))

    headActions.append(addCustomBtn, refreshBtn)
    head.append(headLeft, headActions)

    // Mirror & Download Settings Card
    const mirrorCard = h('section', 'st-card st-mirror-card')
    const mirrorTop = h('div', 'st-mirror-row')
    const mirrorLabel = h('div', 'st-mirror-info')
    mirrorLabel.append(
      h('div', 'st-row-title', 'Download Mirror'),
      h('div', 'st-row-hint', 'Choose Global (GitHub) or China (TUNA / USTC) mirrors, or let Auto pick the fastest.')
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
    this.customMirrorRow.hidden = true
    this.customMirrorInput = h('input', 'st-input')
    this.customMirrorInput.type = 'url'
    this.customMirrorInput.placeholder = 'https://mirror.example.com/byndery-packs'
    this.customMirrorInput.spellcheck = false
    this.customMirrorInput.addEventListener('change', () => {
      this.cb.setSetting(['packs', 'customMirrorUrl'], this.customMirrorInput.value.trim(), 0)
    })
    this.customMirrorRow.append(h('span', 'st-field-mini-label', 'Mirror Base URL'), this.customMirrorInput)

    const binsRow = h('div', 'st-mirror-bins-row')
    const binsText = h('div', 'st-row-text')
    const binsLbl = h('label', 'st-row-title', 'Add installed pack binaries to terminal PATH')
    binsLbl.htmlFor = 'st-packs-bins-path'
    binsText.append(binsLbl, h('div', 'st-row-hint', 'Makes CLI tools like rg, fd, fzf, bat, jq, and starship available in new terminals.'))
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
    this.searchInput.placeholder = 'Search packs, tools, or fonts…'
    this.searchInput.spellcheck = false
    this.searchInput.addEventListener('input', () => {
      this.query = this.searchInput.value.trim().toLowerCase()
      this.applyFilter()
    })
    searchWrap.append(this.searchInput)

    const pills = h('div', 'st-pill-group')
    const filterDefs: [PackFilter, string][] = [
      ['all', 'All'],
      ['shell-env', 'Shells'],
      ['prompt', 'Prompts'],
      ['font', 'Fonts'],
      ['cli-tools', 'CLI Tools'],
      ['installed', 'Installed']
    ]
    for (const [id, label] of filterDefs) {
      const btn = h('button', `st-pill${id === this.filter ? ' active' : ''}`, label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        this.filter = id
        for (const [k, b] of this.filterButtons) b.classList.toggle('active', k === id)
        this.applyFilter()
      })
      this.filterButtons.set(id, btn)
      pills.append(btn)
    }
    toolbar.append(searchWrap, pills)

    this.el.append(head, mirrorCard, this.customDrawer, toolbar, this.gridEl)
    this.sync(this.cb.getState())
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
      'Provide a local manifest .json file or an https:// URL. Only verified archive downloads and allowlisted steps run.'
    )

    const inputRow = h('div', 'st-drawer-input-row')
    this.customSourceInput = h('input', 'st-input')
    this.customSourceInput.type = 'text'
    this.customSourceInput.placeholder = 'https://example.com/my-pack.json or /path/to/pack.json'
    this.customSourceInput.spellcheck = false
    this.customSourceInput.addEventListener('change', () => void this.previewCustomSource())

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

    this.customSubmitBtn = h('button', 'st-btn st-btn-primary', 'Add Third-Party Pack')
    this.customSubmitBtn.type = 'button'
    this.customSubmitBtn.addEventListener('click', () => void this.submitCustomPack())

    footer.append(h('span', 'st-spacer'), cancel, this.customSubmitBtn)
    this.customDrawer.append(header, note, inputRow, this.customPreviewEl, footer)
  }

  private async previewCustomSource(): Promise<void> {
    const src = this.customSourceInput.value.trim()
    this.customPreviewEl.replaceChildren()
    if (!src) {
      this.customPreviewEl.hidden = true
      return
    }
    this.customPreviewEl.hidden = false

    if (/^https?:\/\//i.test(src)) {
      const row = h('div', 'st-pack-preview-box')
      row.append(
        h('div', 'st-pack-preview-head', 'Remote Manifest URL'),
        h('div', 'st-row-hint', `byndery will download and validate ${src} before adding it to your pack catalog.`)
      )
      this.customPreviewEl.append(row)
      return
    }

    const res = await api.fs.read(src).catch(() => null)
    if (!res || res.text == null) {
      this.customPreviewEl.append(h('div', 'st-row-hint st-warn-text', 'Could not read that file path. Check the path or enter an https:// URL.'))
      return
    }

    try {
      const m = JSON.parse(res.text) as Partial<PackManifest>
      const box = h('div', 'st-pack-preview-box')
      const top = h('div', 'st-pack-preview-head')
      top.append(
        h('strong', '', m.name || m.id || 'Unnamed Pack'),
        h('span', 'st-tag', `v${m.version || '?'}`),
        h('span', 'st-tag st-tag-warn', 'Third-Party')
      )
      box.append(top)
      if (m.summary) box.append(h('div', 'st-row-hint', m.summary))

      const artifacts = Object.entries(m.platforms ?? {}).flatMap(([plat, def]) =>
        (def?.artifacts ?? []).map((a) => ({ plat, a }))
      )
      if (artifacts.length) {
        const list = h('div', 'st-artifact-list')
        for (const { plat, a } of artifacts) {
          const item = h('div', 'st-artifact-item')
          const shaOk = typeof a.sha256 === 'string' && a.sha256.trim().length === 64
          const urls = Object.values(a.urls ?? {})
          item.append(
            h('code', 'st-code-inline', `${plat}: ${a.filename}`),
            h('span', 'st-tag', a.size ? formatBytes(a.size) : a.format),
            h('span', `st-tag ${shaOk ? 'st-tag-ok' : 'st-tag-warn'}`, shaOk ? 'SHA-256 verified' : 'No SHA-256 checksum')
          )
          if (urls[0]) item.title = urls[0]
          list.append(item)
        }
        box.append(list)
      } else {
        box.append(h('div', 'st-row-hint st-warn-text', 'No platform artifacts declared in this manifest.'))
      }
      this.customPreviewEl.append(box)
    } catch {
      this.customPreviewEl.append(h('div', 'st-row-hint st-warn-text', 'Invalid JSON file.'))
    }
  }

  private async submitCustomPack(): Promise<void> {
    const src = this.customSourceInput.value.trim()
    if (!src) {
      this.customSourceInput.focus()
      return
    }
    this.customSubmitBtn.disabled = true
    this.customSubmitBtn.textContent = 'Adding…'
    try {
      const added = await api.packs.addCustom(src)
      showToast(`Added third-party pack "${added.manifest.name}".`, 'success')
      this.customSourceInput.value = ''
      this.customPreviewEl.hidden = true
      this.customOpen = false
      this.customDrawer.hidden = true
      await this.load(true)
    } catch (err) {
      showToast('Could not add custom pack.', 'error', { detail: String(err) })
    } finally {
      this.customSubmitBtn.disabled = false
      this.customSubmitBtn.textContent = 'Add Third-Party Pack'
    }
  }

  sync(state: SettingsState): void {
    const p = state.effective.packs
    this.syncMirrorUI(p.mirror, p.customMirrorUrl)
    if (document.activeElement !== this.addBinsToggle) {
      this.addBinsToggle.checked = !!p.addBinsToPath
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

  async load(force: boolean): Promise<void> {
    if (this.loading && !force) return
    this.loading = true
    if (!this.loaded) {
      this.gridEl.replaceChildren(h('div', 'st-empty-inline', 'Loading optional packs…'))
    }
    try {
      this.packs = await api.packs.list()
      this.loaded = true
      this.renderPacks()
    } catch (err) {
      this.gridEl.replaceChildren(h('div', 'st-empty-inline st-warn-text', `Could not load packs: ${err}`))
    } finally {
      this.loading = false
    }
  }

  private async runMirrorProbe(): Promise<void> {
    if (this.probing) return
    this.probing = true
    this.probeBtn.disabled = true
    this.probeResultsEl.replaceChildren(h('span', 'st-row-hint', 'Measuring mirror latency…'))
    try {
      this.probes = await api.packs.probeMirrors()
      this.probeResultsEl.replaceChildren()
      for (const r of this.probes) {
        const label = r.preset === 'china' ? 'China (TUNA)' : 'Global (GitHub)'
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
    }
  }

  private renderPacks(): void {
    this.gridEl.replaceChildren()
    this.cards.clear()

    if (!this.packs.length) {
      this.gridEl.append(h('div', 'st-empty-inline', 'No packs available.'))
      return
    }

    // Sort: supported before unsupported, installed/update first, official before custom
    const sorted = [...this.packs].sort((a, b) => {
      if (a.supported !== b.supported) return a.supported ? -1 : 1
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
  }

  private createPackCard(status: PackStatus): PackCardHandle {
    const m = status.manifest
    const card = h('article', `st-pack-card${status.installed ? ' installed' : ''}${!status.supported ? ' unsupported' : ''}`)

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
      nameLine.append(h('span', 'st-tag st-tag-accent', `Update available (${status.installedVersion} → ${m.version})`))
    } else if (status.installed) {
      nameLine.append(h('span', 'st-tag st-tag-ok', 'Installed'))
    }

    const kindLine = h('div', 'st-pack-meta-line')
    kindLine.append(h('span', '', PACK_KIND_LABELS[m.kind] ?? m.kind))
    if (m.license) kindLine.append(h('span', 'st-dot-sep', '·'), h('span', '', m.license))
    if (m.homepage && /^https?:\/\//i.test(m.homepage.trim())) {
      const link = h('a', 'st-ext-link', 'Homepage')
      link.href = m.homepage.trim()
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      kindLine.append(h('span', 'st-dot-sep', '·'), link)
    }

    titleWrap.append(nameLine, kindLine)
    top.append(iconBox, titleWrap)

    const summary = h('p', 'st-pack-summary', m.summary)

    // Provides chips
    const provides = h('div', 'st-pack-chips')
    if (m.provides.profiles?.length) {
      for (const p of m.provides.profiles) provides.append(h('span', 'st-chip', `Profile: ${p}`))
    }
    if (m.provides.prompt) {
      provides.append(h('span', 'st-chip', `Prompt: ${m.provides.prompt}`))
    }
    if (m.provides.zshPlugins) {
      provides.append(h('span', 'st-chip', 'Zsh plugins'))
    }
    if (m.provides.bins?.length) {
      provides.append(h('span', 'st-chip', `CLI: ${m.provides.bins.join(', ')}`))
    }
    if (m.provides.fonts?.length) {
      const fams = [...new Set(m.provides.fonts.map((f) => f.family))]
      provides.append(h('span', 'st-chip', `Fonts: ${fams.join(', ')}`))
    }

    // Extra health/MSYS2 info
    const alerts = h('div', 'st-pack-alerts')
    if (status.installed && !status.healthy && status.missing.length) {
      alerts.append(h('div', 'st-row-hint st-warn-text', `Missing files: ${status.missing.join(', ')}`))
    }
    if (status.extraPackages?.length) {
      alerts.append(
        h('div', 'st-row-hint', `Preserved packages on repair: ${status.extraPackages.slice(0, 6).join(', ')}${status.extraPackages.length > 6 ? ` +${status.extraPackages.length - 6} more` : ''}`)
      )
    }

    // Progress bar (hidden unless active job)
    const progressWrap = h('div', 'st-progress-wrap')
    progressWrap.hidden = true
    const progressRow = h('div', 'st-progress-top')
    const progressLabel = h('span', 'st-progress-label', 'Preparing…')
    const cancelBtn = h('button', 'st-btn st-btn-xs', 'Cancel')
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', () => {
      cancelBtn.disabled = true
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

    card.append(top, summary)
    if (provides.childElementCount) card.append(provides)
    if (alerts.childElementCount) card.append(alerts)
    card.append(progressWrap, actionsWrap)

    return { el: card, status, progressWrap, progressFill, progressLabel, cancelBtn, actionsWrap }
  }

  private populateCardActions(wrap: HTMLElement, status: PackStatus): void {
    wrap.replaceChildren()
    const m = status.manifest
    const busy = this.activeJobs.has(m.id)

    if (!status.installed) {
      const installBtn = h('button', 'st-btn st-btn-primary')
      installBtn.type = 'button'
      installBtn.disabled = !status.supported || busy
      installBtn.append(svgIcon('download', 'st-ic-xs'), h('span', '', status.supported ? 'Install' : 'Not available on this OS'))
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
      const rmBtn = h('button', 'st-btn st-btn-subtle', 'Remove')
      rmBtn.type = 'button'
      rmBtn.disabled = busy
      rmBtn.addEventListener('click', () => void this.removeCustomPack(status))
      wrap.append(rmBtn)
    }
  }

  private async runInstallOrRepair(id: string, isRepair: boolean): Promise<void> {
    if (this.activeJobs.has(id)) return
    const initial: PackProgressEvent = { packId: id, stage: 'downloading', fraction: 0, message: isRepair ? 'Starting repair…' : 'Starting download…' }
    this.activeJobs.set(id, initial)
    this.updateCardProgress(id, initial)

    try {
      const onProg = (ev: PackProgressEvent) => {
        this.activeJobs.set(id, ev)
        this.updateCardProgress(id, ev)
      }
      const nextStatus = isRepair
        ? await api.packs.repair(id, onProg)
        : await api.packs.install(id, onProg)

      this.activeJobs.delete(id)
      const idx = this.packs.findIndex((p) => p.manifest.id === id)
      if (idx >= 0) this.packs[idx] = nextStatus
      this.renderPacks()
      this.cb.onPacksChanged()
      showToast(
        isRepair ? `Repaired "${nextStatus.manifest.name}".` : `Installed "${nextStatus.manifest.name}".`,
        'success'
      )
    } catch (err) {
      const last = this.activeJobs.get(id)
      this.activeJobs.delete(id)
      this.renderPacks()
      if (last?.stage === 'cancelled' || /cancel/i.test(String(err))) {
        showToast('Pack installation cancelled.', 'info')
      } else {
        showToast(isRepair ? 'Pack repair failed.' : 'Pack installation failed.', 'error', { detail: String(err) })
      }
    }
  }

  private updateCardProgress(id: string, ev: PackProgressEvent): void {
    const handle = this.cards.get(id)
    if (!handle) return
    const active = ev.stage !== 'done' && ev.stage !== 'error' && ev.stage !== 'cancelled'
    handle.progressWrap.hidden = !active
    handle.actionsWrap.hidden = active
    handle.cancelBtn.disabled = ev.stage === 'configuring' || ev.stage === 'verifying'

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
    let text = `${stageNames[ev.stage]} · ${pct}%`
    if (ev.bytesDownloaded != null && ev.bytesTotal) {
      text += ` (${formatBytes(ev.bytesDownloaded)} / ${formatBytes(ev.bytesTotal)})`
    } else if (ev.message) {
      text += ` — ${ev.message}`
    }
    handle.progressLabel.textContent = text
  }

  private async uninstallPack(status: PackStatus): Promise<void> {
    const res = await api.confirm(
      `Uninstall "${status.manifest.name}"?`,
      `The files under ${status.installPath || 'its pack folder'} will be removed.`,
      ['Uninstall', 'Cancel']
    )
    if (res !== 0) return
    try {
      const updated = await api.packs.uninstall(status.manifest.id)
      const idx = this.packs.findIndex((p) => p.manifest.id === status.manifest.id)
      if (idx >= 0) this.packs[idx] = updated
      this.renderPacks()
      this.cb.onPacksChanged()
      showToast(`Uninstalled "${status.manifest.name}".`, 'info')
    } catch (err) {
      showToast('Could not uninstall pack.', 'error', { detail: String(err) })
    }
  }

  private async removeCustomPack(status: PackStatus): Promise<void> {
    const res = await api.confirm(
      `Remove custom pack "${status.manifest.name}"?`,
      'The pack will be removed from your custom catalog. Installed files stay until uninstalled.',
      ['Remove', 'Cancel']
    )
    if (res !== 0) return
    try {
      await api.packs.removeCustom(status.manifest.id)
      this.packs = this.packs.filter((p) => p.manifest.id !== status.manifest.id)
      this.renderPacks()
      showToast(`Removed "${status.manifest.name}".`, 'info')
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
      const haystack = `${m.name} ${m.id} ${m.summary} ${m.description} ${(m.provides.bins ?? []).join(' ')} ${(m.provides.profiles ?? []).join(' ')}`.toLowerCase()
      const matchQuery = !this.query || haystack.includes(this.query)
      const show = matchFilter && matchQuery
      el.hidden = !show
      if (show) visible++
    }
    let empty = this.gridEl.querySelector('.st-empty-filter') as HTMLElement | null
    if (visible === 0 && this.packs.length > 0) {
      if (!empty) {
        empty = h('div', 'st-empty-inline st-empty-filter', 'No optional packs match that filter.')
        this.gridEl.append(empty)
      }
    } else {
      empty?.remove()
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
