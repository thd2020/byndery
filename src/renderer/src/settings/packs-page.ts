import type { LspServerStatus } from '../../../shared/api'
import type {
  MirrorProbeResult,
  PackKind,
  PackManifest,
  PackProgressEvent,
  PackStatus
} from '../../../shared/packs'
import type { Profile, SettingsState } from '../../../shared/settings'
import { api, h } from '../bridge'
import { svgIcon, type IconName } from '../icons'
import { showToast } from '../toast'

const KIND_ICONS: Record<PackKind, IconName> = {
  language: 'code',
  'office-editor': 'fileDoc',
  'shell-env': 'terminal',
  prompt: 'sparkle',
  font: 'font',
  'cli-tools': 'extensions',
  'theme-bundle': 'palette'
}

const KIND_LABELS: Record<PackKind, string> = {
  language: 'Language Support',
  'office-editor': 'Office Editor',
  'shell-env': 'Shell Environment',
  prompt: 'Prompt Engine',
  font: 'Font Family',
  'cli-tools': 'CLI Utilities',
  'theme-bundle': 'Color Scheme Bundle'
}

export interface ExtensionDetailCallbacks {
  packId: string
  getState: () => SettingsState
  onTitleResolved?: (displayName: string) => void
  onOpenSettingsSection?: (section: string) => void
  onOpenSchemes?: () => void
  onOpenNewWindow?: (profileId: string) => void
  onPacksChanged?: () => void
}

/**
 * VS Code Marketplace-style Extension Detail Tab (`byndery://extension/<packId>`).
 */
export class ExtensionDetailView {
  readonly el = h('div', 'vs-ext-tab')

  private status: PackStatus | null = null
  private lspStatuses: LspServerStatus[] = []
  private job: PackProgressEvent | null = null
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

  private render(): void {
    this.el.replaceChildren()
    const status = this.status
    if (!status) {
      this.el.append(h('div', 'vs-ext-loading', `Extension "${this.cb.packId}" was not found in the catalog.`))
      return
    }

    const m = status.manifest
    const st = this.cb.getState()
    const wrap = h('div', 'vs-ext-container')

    // 1. Marketplace Header
    const header = h('header', 'vs-ext-header')
    const iconBox = h('div', 'vs-ext-hero-icon')
    iconBox.append(svgIcon(KIND_ICONS[m.kind] ?? 'extensions', 'ic'))

    const headMain = h('div', 'vs-ext-hero-main')

    const titleRow = h('div', 'vs-ext-title-row')
    titleRow.append(
      h('h1', 'vs-ext-title', m.name),
      h('code', 'vs-ext-id', m.id),
      h('span', 'vs-meta-tag', `v${status.installedVersion || m.version}`)
    )
    if (m.official) {
      titleRow.append(h('span', 'vs-meta-tag ok', 'Official'))
    } else {
      titleRow.append(h('span', 'vs-meta-tag warn', 'Third-Party'))
    }

    const subMeta = h('div', 'vs-ext-submeta')
    const metaParts: string[] = [KIND_LABELS[m.kind] ?? m.kind]
    if (m.license) metaParts.push(`License: ${m.license}`)
    const dlBytes = estimateSize(status)
    if (dlBytes > 0) metaParts.push(formatBytes(dlBytes))
    subMeta.append(h('span', '', metaParts.join('  ·  ')))

    if (m.homepage && /^https?:\/\//i.test(m.homepage.trim())) {
      const url = m.homepage.trim()
      const link = h('a', 'vs-ext-link')
      link.href = url
      link.append(h('span', '', 'Repository / Homepage'), svgIcon('externalLink', 'ic'))
      link.addEventListener('click', (e) => {
        e.preventDefault()
        api.fs.openExternal(url)
      })
      subMeta.append(link)
    }

    const summary = h('p', 'vs-ext-summary-line', m.summary)

    // Action Bar + Live Progress
    const actionBar = h('div', 'vs-ext-actions')
    const busy = this.job !== null && !['done', 'error', 'cancelled'].includes(this.job.stage)

    if (!status.installed) {
      const instBtn = h(
        'button',
        'vs-btn vs-btn-primary',
        status.supported ? 'Install' : 'Unavailable on This OS'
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

    // Contextual quick-apply buttons when installed
    if (status.installed) {
      this.appendQuickButtons(actionBar, status, st)
    }

    headMain.append(titleRow, subMeta, summary, actionBar)

    if (busy && this.job) {
      const pct = Math.max(0, Math.min(100, Math.round((this.job.fraction || 0) * 100)))
      const progBox = h('div', 'vs-ext-progress')
      const top = h('div', 'vs-ext-progress-top')
      top.append(
        h('span', '', `${this.job.stage.toUpperCase()} · ${pct}% ${this.job.message ? `— ${this.job.message}` : ''}`)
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
      headMain.append(progBox)
    }

    if (this.errorMsg) {
      const errEl = h('div', 'vs-ext-callout warn')
      errEl.append(svgIcon('warning', 'ic'), h('span', '', this.errorMsg))
      headMain.append(errEl)
    }

    header.append(iconBox, headMain)
    wrap.append(header)

    // 2. Details & License Notice
    const body = h('div', 'vs-ext-body')

    const descText = m.description?.trim() || m.summary.trim()
    if (descText) {
      const sec = h('section', 'vs-ext-section')
      sec.append(h('h2', 'vs-ext-sec-title', 'Details'), h('p', 'vs-ext-prose', descText))
      const licenseNotice = m.provides.editorEngine?.licenseNotice?.trim()
      if (licenseNotice) {
        const noticeEl = h('div', 'vs-ext-callout warn')
        noticeEl.append(svgIcon('info', 'ic'), h('span', '', licenseNotice))
        sec.append(noticeEl)
      }
      body.append(sec)
    }

    // 3. Language Servers Live Status & Binary Overrides (when applicable)
    if (m.provides.lsp?.length) {
      body.append(this.buildLspSection(status, st))
    }

    // 4. Capabilities Breakdown Table
    const capRows = buildCapabilitiesRows(m, status)
    if (capRows.length > 0) {
      const capSec = h('section', 'vs-ext-section')
      capSec.append(h('h2', 'vs-ext-sec-title', 'Feature Contributions'))
      const table = h('table', 'vs-ext-table')
      const thead = h('thead')
      const hr = h('tr')
      hr.append(h('th', '', 'Contribution'), h('th', '', 'Provided Items'))
      thead.append(hr)
      const tbody = h('tbody')
      for (const [k, v] of capRows) {
        const tr = h('tr')
        tr.append(h('td', 'vs-ext-td-key', k), h('td', '', v))
        tbody.append(tr)
      }
      table.append(thead, tbody)
      capSec.append(table)
      body.append(capSec)
    }

    // 5. Install Location
    if (status.installed && status.installPath) {
      const locSec = h('section', 'vs-ext-section')
      locSec.append(h('h2', 'vs-ext-sec-title', 'Installation'))
      const locRow = h('div', 'vs-ext-loc-row')
      const nativePath = api.platform === 'win32' ? status.installPath.replace(/\//g, '\\') : status.installPath
      locRow.append(h('code', 'vs-ext-path', nativePath))

      const revealBtn = h('button', 'vs-btn vs-btn-xs', 'Open Folder')
      revealBtn.type = 'button'
      revealBtn.addEventListener('click', () => api.fs.reveal(status.installPath!))

      const copyBtn = h('button', 'vs-btn vs-btn-xs', 'Copy Path')
      copyBtn.type = 'button'
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(nativePath)
        showToast('Copied path', 'info', { durationMs: 1400 })
      })

      locRow.append(revealBtn, copyBtn)
      locSec.append(locRow)
      body.append(locSec)
    }

    wrap.append(body)
    this.el.append(wrap)
  }

  private appendQuickButtons(bar: HTMLElement, status: PackStatus, st: SettingsState): void {
    const m = status.manifest
    if (m.kind === 'font' && m.provides.fonts?.length) {
      const family = m.provides.fonts[0].family
      const isSymbols = m.id === 'nerd-symbols' || /\bsymbols\b/i.test(family)
      if (!isSymbols && st.effective.profileDefaults.fontFamily.toLowerCase() !== family.toLowerCase()) {
        const btn = h('button', 'vs-btn', `Set as Terminal Font`)
        btn.type = 'button'
        btn.addEventListener('click', async () => {
          await api.settings.set(['profileDefaults', 'fontFamily'], family)
          showToast(`Terminal font set to ${family}.`, 'success')
          this.render()
        })
        bar.append(btn)
      }
    } else if (m.kind === 'theme-bundle' && this.cb.onOpenSchemes) {
      const btn = h('button', 'vs-btn', 'Open Color Schemes')
      btn.type = 'button'
      btn.addEventListener('click', () => this.cb.onOpenSchemes?.())
      bar.append(btn)
    } else if (m.kind === 'shell-env') {
      const prof = findMatchingProfile(status, st.profiles)
      if (prof && this.cb.onOpenNewWindow) {
        const btn = h('button', 'vs-btn', `Launch ${prof.name}`)
        btn.type = 'button'
        btn.addEventListener('click', () => this.cb.onOpenNewWindow?.(prof.id))
        bar.append(btn)
      }
    }
  }

  private buildLspSection(status: PackStatus, st: SettingsState): HTMLElement {
    const sec = h('section', 'vs-ext-section')
    sec.append(h('h2', 'vs-ext-sec-title', 'Language Servers'))

    for (const spec of status.manifest.provides.lsp ?? []) {
      const live =
        this.lspStatuses.find((s) => s.packId === status.manifest.id && s.command === spec.command) ??
        this.lspStatuses.find((s) => s.command === spec.command)

      const box = h('div', 'vs-lsp-row')
      const top = h('div', 'vs-lsp-top')
      top.append(
        h('strong', '', spec.name),
        h('code', '', spec.command),
        h(
          'span',
          `vs-meta-tag ${live?.available ? 'ok' : 'warn'}`,
          live?.available ? (live.running ? 'Running' : 'Binary Ready') : 'Binary Not Found'
        )
      )
      box.append(top)

      if (live?.resolvedPath) {
        box.append(h('div', 'vs-lsp-sub', `Resolved: ${live.resolvedPath}`))
      } else if (spec.installCommand) {
        const cmdRow = h('div', 'vs-lsp-cmd-row')
        cmdRow.append(h('code', '', spec.installCommand))
        const copyBtn = h('button', 'vs-btn vs-btn-xs', 'Copy Install Command')
        copyBtn.type = 'button'
        copyBtn.addEventListener('click', () => {
          api.clipboard.write(spec.installCommand!)
          showToast('Copied install command.', 'success')
        })
        cmdRow.append(copyBtn)
        box.append(cmdRow)
      }

      const ovRow = h('div', 'vs-setting-control-row')
      const ovIn = h('input', 'vs-input vs-setting-text')
      ovIn.type = 'text'
      ovIn.placeholder = `Custom executable path for ${spec.command} (optional)`
      ovIn.value = st.effective.packs.languageBinOverrides?.[spec.command] ?? ''
      ovIn.spellcheck = false

      const saveOv = async (val: string) => {
        const trimmed = val.trim()
        if (trimmed) await api.settings.set(['packs', 'languageBinOverrides', spec.command], trimmed)
        else await api.settings.reset(['packs', 'languageBinOverrides', spec.command])
        await this.load()
      }
      ovIn.addEventListener('change', () => void saveOv(ovIn.value))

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
      box.append(ovRow)
      sec.append(box)
    }

    return sec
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
 * Compact flat Mirror Latency Test + Custom Manifest installer block embedded
 * inside Settings -> Integrations & Mirrors.
 */
export function buildMirrorProbeAndCustomManifestWidget(onPacksChanged?: () => void): HTMLElement {
  const wrap = h('div', 'vs-setting-item')
  wrap.dataset.section = 'integrations-mirrors'

  const titleRow = h('div', 'vs-setting-title-row')
  const title = h('div', 'vs-setting-title')
  title.append(h('span', 'vs-setting-cat', 'Extensions: '), h('span', 'vs-setting-name', 'Mirror Diagnostics & Custom Manifest'))
  titleRow.append(title)

  const body = h('div', 'vs-setting-body')
  body.append(h('div', 'vs-setting-desc', 'Test mirror latency or register an external HTTPS / local .json extension manifest.'))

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
        .map((r) => `${r.preset === 'china' ? 'China' : 'Global'}: ${r.latencyMs != null ? `${r.latencyMs}ms` : 'Unreachable'}${r.recommended ? ' (Fastest)' : ''}`)
        .join('  ·  ')
    } catch (err) {
      probeOut.textContent = `Test failed: ${String(err)}`
    } finally {
      probeBtn.disabled = false
    }
  })
  probeRow.append(probeBtn, probeOut)

  const customRow = h('div', 'vs-setting-control-row')
  const customIn = h('input', 'vs-input vs-setting-text')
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
  wrap.append(titleRow, body)
  return wrap
}

function findMatchingProfile(status: PackStatus, profiles: Profile[]): Profile | null {
  return (
    profiles.find((p) => p.packId === status.manifest.id) ??
    profiles.find((p) => (status.manifest.provides.profiles ?? []).includes(p.id)) ??
    null
  )
}

function estimateSize(status: PackStatus): number {
  if (typeof status.installedSizeBytes === 'number' && status.installedSizeBytes > 0) {
    return status.installedSizeBytes
  }
  if (typeof status.downloadSizeBytes === 'number' && status.downloadSizeBytes > 0) {
    return status.downloadSizeBytes
  }
  const first = Object.values(status.manifest.platforms ?? {})[0]
  return (first?.artifacts ?? []).reduce((acc, a) => acc + (a.size || 0), 0)
}

function buildCapabilitiesRows(m: PackManifest, status: PackStatus): [string, string][] {
  const rows: [string, string][] = []
  const p = m.provides
  if (p.editorEngine) {
    rows.push([
      'Office Editor Engine',
      `${p.editorEngine.name} (${p.editorEngine.extensions.map((e) => (e.startsWith('.') ? e : `.${e}`)).join(', ')})`
    ])
  }
  if (p.grammars?.length) {
    rows.push([
      'Syntax Grammars',
      p.grammars.map((g) => `${g.name} (${g.extensions.join(', ')})`).join('; ')
    ])
  }
  if (p.lsp?.length) {
    rows.push([
      'Language Servers',
      p.lsp.map((l) => `${l.name} [${l.command}]`).join(', ')
    ])
  }
  if (p.linters?.length) {
    rows.push(['Linters', p.linters.map((l) => `${l.name} [${l.command}]`).join(', ')])
  }
  if (p.profiles?.length) {
    rows.push(['Shell Profiles', p.profiles.join(', ')])
  }
  if (p.prompt) {
    rows.push(['Prompt Engine', p.prompt === 'p10k' ? 'Powerlevel10k' : 'Starship'])
  }
  if (p.zshPlugins) {
    rows.push(['Zsh Plugins', 'Autosuggestions, Syntax Highlighting, Completions, History Search, Git Aliases'])
  }
  if (p.fonts?.length) {
    const fams = [...new Set(p.fonts.map((f) => f.family))]
    rows.push(['Fonts', fams.join(', ')])
  }
  if (p.bins?.length) {
    rows.push(['CLI Binaries', p.bins.join(', ')])
  }
  if (!rows.length && status.installedItems?.length) {
    rows.push(['Installed Items', status.installedItems.map((i) => i.label).join(', ')])
  }
  return rows
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
