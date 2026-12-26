// Read-only Office fallback preview + one-click Extension Install banner rendered
// when no Office extension pack is installed OR when a complex engineering `.docx`
// triggers the Umo HTML-editor complexity guard.
// For `.docx`/`.docm`/`.dotx`/`.dotm`, lazily renders styled pages via `docx-preview`
// (Apache-2.0) with CSS `content-visibility: auto`, falling back cleanly to Rust
// `api.office.previewFile()` on error or for non-DOCX formats.

import type { OfficeFallbackPreview } from '../../../../../shared/api.ts'
import type { OfficeEngineId } from '../../../../../shared/office-bridge.ts'
import type { PackProgressEvent, PackStatus } from '../../../../../shared/packs.ts'
import { api, h } from '../../../bridge.ts'
import { svgIcon, type IconName } from '../../../icons.ts'
import { extensionOf, type ModeHostContext } from '../../modes.ts'
import {
  isSafeDocxLinkHref,
  isStyledDocxPreviewExt,
  sanitizeDocxPreviewDom,
  type OfficePackId
} from './converters.ts'

export interface OfficePackMeta {
  packId: OfficePackId
  family: 'suite' | 'workbook' | 'document' | 'presentation'
  engineId: OfficeEngineId
  displayName: string
  shortLabel: string
  license: string
  copyleft: boolean
  licenseNotice?: string
  icon: IconName
  summary: string
}

export interface OfficeComplexGuardOptions {
  statsSummary: string
  onForceOpenUmo: () => void
}

export interface OfficeFallbackController {
  mount(root: HTMLElement): void
  refreshPreview(): Promise<void>
  dispose(): void
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function createOfficeFallbackView(opts: {
  ctx: ModeHostContext
  meta: OfficePackMeta
  suiteMeta: OfficePackMeta
  packStatus: PackStatus | null
  suiteStatus: PackStatus | null
  complexGuard?: OfficeComplexGuardOptions | null
  hideWatermarks?: () => boolean
  onWatermarksDetected?: (count: number) => void
  onInstalled: (installedPackId: OfficePackId) => void
}): OfficeFallbackController {
  const { ctx, meta, suiteMeta, complexGuard, hideWatermarks, onWatermarksDetected, onInstalled } = opts
  let familyStatus = opts.packStatus
  let suiteStatus = opts.suiteStatus
  let disposed = false
  let installingPackId: OfficePackId | null = null
  let activeSheetIdx = 0
  let previewData: OfficeFallbackPreview | null = null
  let previewError: string | null = null
  let previewLoading = false
  let renderEpoch = 0

  let rootEl: HTMLElement | null = null
  let suiteInstallBtn: HTMLButtonElement | null = null
  let familyInstallBtn: HTMLButtonElement | null = null
  let progressBarEl: HTMLDivElement | null = null
  let progressFillEl: HTMLDivElement | null = null
  let progressMsgEl: HTMLSpanElement | null = null
  let cancelBtn: HTMLButtonElement | null = null
  let previewContainer: HTMLDivElement | null = null

  function openPackInSettings(packId: OfficePackId): void {
    window.dispatchEvent(
      new CustomEvent('byndery:open-settings', { detail: { page: `pack:${packId}` } })
    )
  }

  function setInstallButtonsDisabled(disabled: boolean): void {
    if (suiteInstallBtn) suiteInstallBtn.disabled = disabled
    if (familyInstallBtn) familyInstallBtn.disabled = disabled
  }

  async function startInstall(targetMeta: OfficePackMeta, targetStatus: PackStatus | null): Promise<void> {
    if (installingPackId || disposed) return

    const manifest = targetStatus?.manifest
    const license = manifest?.license || targetMeta.license
    const notice = manifest?.provides.editorEngine?.licenseNotice?.trim() || targetMeta.licenseNotice
    if (notice || targetMeta.copyleft || /\bA?GPL\b/i.test(license)) {
      const detail =
        notice ||
        `${targetMeta.displayName} is distributed under ${license}. It installs as an optional standalone extension in your local data directory.`
      const choice = await api.confirm(
        `Install ${targetMeta.displayName} (${license})?`,
        detail,
        ['Accept & Install', 'Cancel']
      )
      if (choice !== 0 || disposed) return
    }

    installingPackId = targetMeta.packId
    setInstallButtonsDisabled(true)
    const activeBtn = targetMeta.packId === suiteMeta.packId ? suiteInstallBtn : familyInstallBtn
    const prevLabel = activeBtn?.querySelector('span')?.textContent ?? `Install ${targetMeta.displayName}`
    if (activeBtn) {
      const lbl = activeBtn.querySelector('span')
      if (lbl) lbl.textContent = 'Installing…'
    }
    if (progressBarEl) progressBarEl.hidden = false
    if (progressFillEl) progressFillEl.style.width = '4%'
    if (progressMsgEl) progressMsgEl.textContent = `Starting ${targetMeta.displayName} install…`
    if (cancelBtn) cancelBtn.disabled = false

    try {
      const onProgress = (ev: PackProgressEvent) => {
        if (disposed) return
        const pct = Math.max(0, Math.min(100, Math.round((ev.fraction || 0) * 100)))
        if (progressFillEl) progressFillEl.style.width = `${pct}%`
        if (progressMsgEl) {
          const detail = ev.message ? ` — ${ev.message}` : ''
          progressMsgEl.textContent = `${ev.stage[0].toUpperCase() + ev.stage.slice(1)} · ${pct}%${detail}`
        }
        if (cancelBtn) {
          cancelBtn.disabled = ev.stage === 'configuring' || ev.stage === 'verifying'
        }
      }

      const nextStatus =
        targetStatus?.installed && !targetStatus.healthy
          ? await api.packs.repair(targetMeta.packId, onProgress)
          : await api.packs.install(targetMeta.packId, onProgress)

      if (disposed) return
      if (targetMeta.packId === suiteMeta.packId) suiteStatus = nextStatus
      else familyStatus = nextStatus
      installingPackId = null
      if (progressBarEl) progressBarEl.hidden = true
      ctx.notify(`Installed ${targetMeta.displayName}`, 'success')
      onInstalled(targetMeta.packId)
    } catch (err) {
      if (disposed) return
      installingPackId = null
      if (progressBarEl) progressBarEl.hidden = true
      setInstallButtonsDisabled(false)
      if (activeBtn) {
        const lbl = activeBtn.querySelector('span')
        if (lbl) lbl.textContent = prevLabel
      }
      const msg = String(err)
      if (!/cancel/i.test(msg)) {
        ctx.notify(`Could not install ${targetMeta.displayName}: ${msg}`, 'error')
      }
    }
  }

  function renderRustPreviewContent(): void {
    if (!previewContainer) return
    previewContainer.replaceChildren()

    if (ctx.doc.untitled || (ctx.doc.kind === 'binary' && (!ctx.doc.bytes || ctx.doc.bytes.byteLength === 0))) {
      const empty = h(
        'div',
        'off-empty-preview',
        `Install ONLYOFFICE Suite or ${meta.displayName} above to create and edit ${meta.shortLabel} files directly inside Byndery.`
      )
      previewContainer.append(empty)
      return
    }

    if (previewLoading) {
      const loading = h('div', 'off-empty-preview', 'Extracting read-only preview…')
      previewContainer.append(loading)
      return
    }

    if (previewError) {
      const errBox = h(
        'div',
        'off-empty-preview',
        `Read-only preview unavailable (${previewError}). Install an Office extension or open the file in your desktop app.`
      )
      previewContainer.append(errBox)
      return
    }

    if (!previewData) {
      previewContainer.append(h('div', 'off-empty-preview', 'No previewable content found in this file.'))
      return
    }

    const head = h('div', 'off-preview-head')
    head.append(
      h('span', 'off-preview-title', previewData.title || ctx.doc.path),
      h('span', 'off-preview-summary', previewData.summary || 'Read-only preview')
    )
    previewContainer.append(head)

    if (previewData.warnings.length > 0) {
      const warnNote = h('div', 'off-cloud-hint', previewData.warnings.join(' · '))
      warnNote.style.marginBottom = '12px'
      previewContainer.append(warnNote)
    }

    if (previewData.family === 'workbook' && previewData.sheets?.length) {
      const sheets = previewData.sheets
      if (activeSheetIdx >= sheets.length) activeSheetIdx = 0

      if (sheets.length > 1) {
        const tabs = h('div', 'off-sheet-tabs')
        sheets.forEach((sh, idx) => {
          const btn = h('button', `off-sheet-tab${idx === activeSheetIdx ? ' is-active' : ''}`, sh.name)
          btn.type = 'button'
          btn.addEventListener('click', () => {
            activeSheetIdx = idx
            renderRustPreviewContent()
          })
          tabs.append(btn)
        })
        previewContainer.append(tabs)
      }

      const active = sheets[activeSheetIdx]
      const wrap = h('div', 'off-table-wrap')
      const table = h('table', 'off-table')
      const tbody = document.createElement('tbody')
      for (const row of active.rows) {
        const tr = document.createElement('tr')
        for (const val of row) {
          const td = document.createElement('td')
          td.textContent = val
          tr.append(td)
        }
        tbody.append(tr)
      }
      table.append(tbody)
      wrap.append(table)
      previewContainer.append(wrap)
      if (active.totalRows > active.rows.length || active.totalCols > (active.rows[0]?.length ?? 0)) {
        const trunc = h(
          'div',
          'off-preview-summary',
          `Showing ${active.rows.length} of ${active.totalRows} rows (${active.totalCols} columns). Install ONLYOFFICE Suite or ${meta.displayName} to inspect and edit the full workbook.`
        )
        trunc.style.marginTop = '8px'
        previewContainer.append(trunc)
      }
      return
    }

    if (previewData.family === 'document' && previewData.paragraphs?.length) {
      const prose = h('div', 'off-doc-prose')
      let activeList: HTMLUListElement | null = null
      for (const block of previewData.paragraphs) {
        if (block.kind === 'list') {
          if (!activeList) {
            activeList = document.createElement('ul')
            prose.append(activeList)
          }
          const li = document.createElement('li')
          li.textContent = block.text ?? ''
          activeList.append(li)
          continue
        }
        activeList = null
        if (block.kind === 'heading') {
          const lvl = Math.max(1, Math.min(4, block.level ?? 2))
          const heading = document.createElement(`h${lvl}`)
          heading.textContent = block.text ?? ''
          prose.append(heading)
        } else if (block.kind === 'table' && block.rows?.length) {
          const wrap = h('div', 'off-table-wrap')
          const table = h('table', 'off-table')
          const tbody = document.createElement('tbody')
          for (const row of block.rows) {
            const tr = document.createElement('tr')
            for (const cell of row) {
              const td = document.createElement('td')
              td.textContent = cell
              tr.append(td)
            }
            tbody.append(tr)
          }
          table.append(tbody)
          wrap.append(table)
          prose.append(wrap)
        } else {
          const p = document.createElement('p')
          p.textContent = block.text ?? ''
          prose.append(p)
        }
      }
      previewContainer.append(prose)
      return
    }

    if (previewData.family === 'presentation' && previewData.slides?.length) {
      const grid = h('div', 'off-slides-grid')
      for (const slide of previewData.slides) {
        const card = h('div', 'off-slide-card')
        card.append(h('div', 'off-slide-num', `Slide ${slide.index}`))
        if (slide.title) card.append(h('div', 'off-slide-title', slide.title))
        if (slide.bullets.length > 0) {
          const ul = h('ul', 'off-slide-bullets')
          for (const b of slide.bullets) {
            const li = document.createElement('li')
            li.textContent = b
            ul.append(li)
          }
          card.append(ul)
        }
        if (slide.notes?.trim()) {
          card.append(h('div', 'off-slide-notes', `Notes: ${slide.notes.trim()}`))
        }
        grid.append(card)
      }
      previewContainer.append(grid)
      return
    }

    previewContainer.append(h('div', 'off-empty-preview', 'No extractable text preview available.'))
  }

  async function tryRenderStyledDocx(epoch: number): Promise<boolean> {
    if (!previewContainer) return false
    const ext = extensionOf(ctx.doc.untitled ?? ctx.doc.path)
    if (meta.family !== 'document' || !isStyledDocxPreviewExt(ext)) return false

    const effectiveHideWatermarks = hideWatermarks ? hideWatermarks() : (ctx.settings().hideOfficeWatermarks ?? true)
    let bytes: Uint8Array | null = null
    if (!ctx.doc.untitled) {
      try {
        const clean = await api.office.readCleanBytes(ctx.doc.path, effectiveHideWatermarks)
        if (clean.watermarksStripped > 0) {
          onWatermarksDetected?.(clean.watermarksStripped)
        }
        bytes = clean.bytes
      } catch {
        bytes = ctx.doc.bytes ?? null
        if (!bytes || bytes.byteLength === 0) {
          try {
            bytes = await api.fs.readBytes(ctx.doc.path)
          } catch {
            return false
          }
        }
      }
    } else {
      bytes = ctx.doc.bytes ?? null
    }
    if (!bytes || bytes.byteLength === 0) return false
    if (disposed || epoch !== renderEpoch || !previewContainer) return true

    // Paint an immediate loading indicator before synchronous ZIP/DOM parsing starts.
    const loadingBox = h('div', 'off-empty-preview off-docx-loading')
    loadingBox.append(h('div', 'off-spinner'), h('span', '', 'Rendering styled Word preview…'))
    previewContainer.replaceChildren(loadingBox)

    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
      else window.setTimeout(resolve, 16)
    })
    if (disposed || epoch !== renderEpoch || !previewContainer) return true

    try {
      const { renderAsync } = await import('docx-preview')
      if (disposed || epoch !== renderEpoch || !previewContainer) return true

      const stage = h('div', 'off-docx-stage')
      const styleHost = h('div', 'off-docx-styles')
      const bodyHost = h('div', 'off-docx-body')
      stage.append(styleHost, bodyHost)

      const buffer = bytes.slice().buffer
      await renderAsync(buffer, bodyHost, styleHost, {
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        renderEndnotes: true,
        renderChanges: true,
        inWrapper: true,
        useBase64URL: true
      })

      if (disposed || epoch !== renderEpoch || !previewContainer) return true

      // Security: sanitize docx-preview DOM before mounting in privileged Tauri renderer.
      sanitizeDocxPreviewDom(bodyHost)
      sanitizeDocxPreviewDom(styleHost)
      for (const st of Array.from(styleHost.querySelectorAll('style'))) {
        if (st.textContent && /@import\b/i.test(st.textContent)) {
          st.textContent = st.textContent.replace(/@import[^;]*;?/gi, '')
        }
      }

      // Intercept external links so clicking them never navigates the Byndery WebView.
      bodyHost.addEventListener('click', (e) => {
        const target = e.target instanceof Element ? e.target.closest('a[href]') : null
        if (!target) return
        const href = (target.getAttribute('href') ?? '').trim()
        if (!href) return
        if (!isSafeDocxLinkHref(href)) {
          e.preventDefault()
          e.stopPropagation()
          return
        }
        if (/^(?:https?:|mailto:)/i.test(href)) {
          e.preventDefault()
          e.stopPropagation()
          ctx.openExternal(href)
        }
      })

      previewContainer.replaceChildren(stage)
      return true
    } catch {
      return false
    }
  }

  async function refreshPreview(): Promise<void> {
    const epoch = ++renderEpoch
    if (ctx.doc.untitled || (ctx.doc.kind === 'binary' && (!ctx.doc.bytes || ctx.doc.bytes.byteLength === 0))) {
      previewData = null
      previewError = null
      previewLoading = false
      renderRustPreviewContent()
      return
    }

    const styledOk = await tryRenderStyledDocx(epoch)
    if (styledOk || disposed || epoch !== renderEpoch) return

    previewLoading = true
    previewError = null
    renderRustPreviewContent()

    try {
      const result = await api.office.previewFile(ctx.doc.path)
      if (disposed || epoch !== renderEpoch) return
      previewData = result
      previewLoading = false
      renderRustPreviewContent()
    } catch (err) {
      if (disposed || epoch !== renderEpoch) return
      previewError = err instanceof Error ? err.message : String(err)
      previewLoading = false
      renderRustPreviewContent()
    }
  }

  return {
    mount(root: HTMLElement) {
      rootEl = root
      const suiteManifest = suiteStatus?.manifest
      const suiteLicense = suiteManifest?.license || suiteMeta.license
      const suiteDlSize = suiteStatus?.downloadSizeBytes ? formatBytes(suiteStatus.downloadSizeBytes) : ''
      const suiteNeedsRepair = Boolean(suiteStatus?.installed && !suiteStatus.healthy)

      const famManifest = familyStatus?.manifest
      const famLicense = famManifest?.license || meta.license
      const famDlSize = familyStatus?.downloadSizeBytes ? formatBytes(familyStatus.downloadSizeBytes) : ''
      const famNeedsRepair = Boolean(familyStatus?.installed && !familyStatus.healthy)

      const bar = h('div', `off-fallback-bar${complexGuard ? ' is-complex-guard' : ''}`)
      const metaCol = h('div', 'off-fallback-meta')
      const ic = h('div', 'off-fallback-ic')
      ic.append(svgIcon(complexGuard ? 'warning' : meta.icon, 'ic'))

      const textCol = h('div', 'off-fallback-text')
      const titleLine = h('div', 'off-fallback-title-line')

      if (complexGuard) {
        titleLine.append(
          h('span', 'off-fallback-title', 'Complex Word Document · Styled Read-Only Preview'),
          h('span', 'off-license-badge is-copyleft', complexGuard.statsSummary)
        )
        textCol.append(
          titleLine,
          h(
            'div',
            'off-fallback-sub',
            'Umo Editor converts via HTML and may lose complex Word layout or time out on this document. Install ONLYOFFICE Suite for full lossless MS Word editing, or open in your desktop app.'
          )
        )
      } else {
        titleLine.append(
          h(
            'span',
            'off-fallback-title',
            famNeedsRepair
              ? `${meta.displayName} Needs Repair`
              : suiteNeedsRepair
                ? `${suiteMeta.displayName} Needs Repair`
                : `Read-Only Preview · Office Editor Not Installed`
          ),
          h('span', `off-license-badge${suiteMeta.copyleft ? ' is-copyleft' : ''}`, `ONLYOFFICE · ${suiteLicense}`)
        )
        if (suiteDlSize) {
          titleLine.append(h('span', 'off-license-badge', suiteDlSize))
        }
        titleLine.append(
          h('span', `off-license-badge${meta.copyleft ? ' is-copyleft' : ''}`, `${meta.displayName} · ${famLicense}${famDlSize ? ` (${famDlSize})` : ''}`)
        )
        textCol.append(
          titleLine,
          h(
            'div',
            'off-fallback-sub',
            `Install ONLYOFFICE Suite (recommended 3-in-1 full MS Office fidelity) or lightweight ${meta.displayName} to edit ${meta.shortLabel} files offline.`
          )
        )
      }
      metaCol.append(ic, textCol)

      const actions = h('div', 'off-fallback-actions')

      suiteInstallBtn = h('button', 'off-btn off-btn-primary')
      suiteInstallBtn.type = 'button'
      suiteInstallBtn.append(
        svgIcon('download', 'ic-xs'),
        h('span', '', suiteNeedsRepair ? `Repair ${suiteMeta.displayName}` : `Install ${suiteMeta.displayName}`)
      )
      suiteInstallBtn.addEventListener('click', () => void startInstall(suiteMeta, suiteStatus))
      actions.append(suiteInstallBtn)

      if (complexGuard) {
        if (!ctx.doc.untitled) {
          const openExtBtn = h('button', 'off-btn')
          openExtBtn.type = 'button'
          openExtBtn.append(svgIcon('external', 'ic-xs'), h('span', '', 'Open in Desktop App'))
          openExtBtn.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
          actions.append(openExtBtn)
        }
        const forceUmoBtn = h('button', 'off-btn')
        forceUmoBtn.type = 'button'
        forceUmoBtn.title = 'Force open this document inside Umo Editor (may take 30–60s and simplify Word formatting)'
        forceUmoBtn.append(svgIcon('fileDoc', 'ic-xs'), h('span', '', 'Open in Umo Anyway'))
        forceUmoBtn.addEventListener('click', () => complexGuard.onForceOpenUmo())
        actions.append(forceUmoBtn)
      } else {
        familyInstallBtn = h('button', 'off-btn')
        familyInstallBtn.type = 'button'
        familyInstallBtn.append(
          svgIcon('download', 'ic-xs'),
          h('span', '', famNeedsRepair ? `Repair ${meta.displayName}` : `Install ${meta.displayName}`)
        )
        familyInstallBtn.addEventListener('click', () => void startInstall(meta, familyStatus))
        actions.append(familyInstallBtn)

        if (!ctx.doc.untitled) {
          const openExtBtn = h('button', 'off-btn')
          openExtBtn.type = 'button'
          openExtBtn.append(svgIcon('external', 'ic-xs'), h('span', '', 'Open in Desktop App'))
          openExtBtn.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
          actions.append(openExtBtn)
        }

        const settingsBtn = h('button', 'off-btn')
        settingsBtn.type = 'button'
        settingsBtn.append(svgIcon('settings', 'ic-xs'), h('span', '', 'Extensions'))
        settingsBtn.addEventListener('click', () => openPackInSettings(suiteMeta.packId))
        actions.append(settingsBtn)
      }

      bar.append(metaCol, actions)

      // Inline install progress strip
      progressBarEl = h('div', 'off-install-progress')
      progressBarEl.hidden = true
      const track = h('div', 'off-progress-track')
      progressFillEl = h('div', 'off-progress-fill')
      track.append(progressFillEl)
      progressMsgEl = h('span', 'off-progress-msg', 'Preparing…')
      cancelBtn = h('button', 'off-btn', 'Cancel')
      cancelBtn.type = 'button'
      cancelBtn.addEventListener('click', () => {
        if (cancelBtn) cancelBtn.disabled = true
        if (installingPackId) void api.packs.cancel(installingPackId)
      })
      progressBarEl.append(track, progressMsgEl, cancelBtn)

      previewContainer = h('div', 'off-preview-scroll')

      rootEl.replaceChildren(bar, progressBarEl, previewContainer)
      void refreshPreview()
    },
    refreshPreview,
    dispose() {
      disposed = true
      renderEpoch++
      rootEl = null
      suiteInstallBtn = null
      familyInstallBtn = null
      progressBarEl = null
      progressFillEl = null
      progressMsgEl = null
      cancelBtn = null
      previewContainer = null
    }
  }
}
