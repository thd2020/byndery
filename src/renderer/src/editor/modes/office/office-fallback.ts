// Lightweight read-only preview + one-click Extension Install banner rendered
// when the user opens an MS Office / ODF file whose Optional Extension Pack
// (office-univer-sheets, office-umo-editor, or office-pptist) is not yet installed.

import type { OfficeFallbackPreview } from '../../../../../shared/api.ts'
import type { PackProgressEvent, PackStatus } from '../../../../../shared/packs.ts'
import { api, h } from '../../../bridge.ts'
import { svgIcon, type IconName } from '../../../icons.ts'
import type { ModeHostContext } from '../../modes.ts'

export interface OfficePackMeta {
  packId: 'office-univer-sheets' | 'office-umo-editor' | 'office-pptist'
  family: 'workbook' | 'document' | 'presentation'
  engineId: 'univer-sheets' | 'umo-editor' | 'pptist'
  displayName: string
  shortLabel: string
  license: string
  copyleft: boolean
  licenseNotice?: string
  icon: IconName
  summary: string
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
  packStatus: PackStatus | null
  onInstalled: () => void
}): OfficeFallbackController {
  const { ctx, meta, onInstalled } = opts
  let packStatus = opts.packStatus
  let disposed = false
  let installing = false
  let activeSheetIdx = 0
  let previewData: OfficeFallbackPreview | null = null
  let previewError: string | null = null
  let previewLoading = false

  let rootEl: HTMLElement | null = null
  let installBtn: HTMLButtonElement | null = null
  let progressBarEl: HTMLDivElement | null = null
  let progressFillEl: HTMLDivElement | null = null
  let progressMsgEl: HTMLSpanElement | null = null
  let cancelBtn: HTMLButtonElement | null = null
  let previewContainer: HTMLDivElement | null = null

  function openPackInSettings(): void {
    window.dispatchEvent(
      new CustomEvent('byndery:open-settings', { detail: { page: `pack:${meta.packId}` } })
    )
  }

  async function startInstall(): Promise<void> {
    if (installing || disposed) return

    const manifest = packStatus?.manifest
    const license = manifest?.license || meta.license
    const notice = manifest?.provides.editorEngine?.licenseNotice?.trim() || meta.licenseNotice
    if (notice || meta.copyleft || /\bA?GPL\b/i.test(license)) {
      const detail =
        notice ||
        `${meta.displayName} is distributed under ${license}. It installs as an optional standalone extension in your local data directory.`
      const choice = await api.confirm(
        `Install ${meta.displayName} (${license})?`,
        detail,
        ['Accept & Install', 'Cancel']
      )
      if (choice !== 0 || disposed) return
    }

    installing = true
    if (installBtn) {
      installBtn.disabled = true
      const lbl = installBtn.querySelector('span')
      if (lbl) lbl.textContent = 'Installing…'
    }
    if (progressBarEl) progressBarEl.hidden = false
    if (progressFillEl) progressFillEl.style.width = '4%'
    if (progressMsgEl) progressMsgEl.textContent = `Starting ${meta.displayName} install…`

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

      const nextStatus = packStatus?.installed && !packStatus.healthy
        ? await api.packs.repair(meta.packId, onProgress)
        : await api.packs.install(meta.packId, onProgress)

      if (disposed) return
      packStatus = nextStatus
      installing = false
      if (progressBarEl) progressBarEl.hidden = true
      ctx.notify(`Installed ${meta.displayName}`, 'success')
      onInstalled()
    } catch (err) {
      if (disposed) return
      installing = false
      if (progressBarEl) progressBarEl.hidden = true
      if (installBtn) {
        installBtn.disabled = false
        const lbl = installBtn.querySelector('span')
        if (lbl) lbl.textContent = `Install ${meta.displayName}`
      }
      const msg = String(err)
      if (!/cancel/i.test(msg)) {
        ctx.notify(`Could not install ${meta.displayName}: ${msg}`, 'error')
      }
    }
  }

  function renderPreviewContent(): void {
    if (!previewContainer) return
    previewContainer.replaceChildren()

    if (ctx.doc.untitled || (ctx.doc.kind === 'binary' && (!ctx.doc.bytes || ctx.doc.bytes.byteLength === 0))) {
      const empty = h(
        'div',
        'off-empty-preview',
        `Install the ${meta.displayName} extension above to create and edit ${meta.shortLabel} files directly inside Byndery.`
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
        `Read-only preview unavailable (${previewError}). Install ${meta.displayName} or open the file in your desktop app.`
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
            renderPreviewContent()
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
          `Showing ${active.rows.length} of ${active.totalRows} rows (${active.totalCols} columns). Install ${meta.displayName} to inspect and edit the full workbook.`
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

  async function refreshPreview(): Promise<void> {
    if (ctx.doc.untitled || (ctx.doc.kind === 'binary' && (!ctx.doc.bytes || ctx.doc.bytes.byteLength === 0))) {
      previewData = null
      previewError = null
      previewLoading = false
      renderPreviewContent()
      return
    }

    previewLoading = true
    previewError = null
    renderPreviewContent()

    try {
      const result = await api.office.previewFile(ctx.doc.path)
      if (disposed) return
      previewData = result
      previewLoading = false
      renderPreviewContent()
    } catch (err) {
      if (disposed) return
      previewError = err instanceof Error ? err.message : String(err)
      previewLoading = false
      renderPreviewContent()
    }
  }

  return {
    mount(root: HTMLElement) {
      rootEl = root
      const manifest = packStatus?.manifest
      const license = manifest?.license || meta.license
      const dlSize = packStatus?.downloadSizeBytes ? formatBytes(packStatus.downloadSizeBytes) : ''
      const needsRepair = Boolean(packStatus?.installed && !packStatus.healthy)

      const bar = h('div', 'off-fallback-bar')
      const metaCol = h('div', 'off-fallback-meta')
      const ic = h('div', 'off-fallback-ic')
      ic.append(svgIcon(meta.icon, 'ic'))

      const textCol = h('div', 'off-fallback-text')
      const titleLine = h('div', 'off-fallback-title-line')
      titleLine.append(
        h('span', 'off-fallback-title', needsRepair ? `${meta.displayName} Needs Repair` : `Read-Only Preview · ${meta.displayName} Not Installed`),
        h('span', `off-license-badge${meta.copyleft ? ' is-copyleft' : ''}`, license)
      )
      if (dlSize) {
        titleLine.append(h('span', 'off-license-badge', dlSize))
      }
      textCol.append(titleLine, h('div', 'off-fallback-sub', meta.summary))
      metaCol.append(ic, textCol)

      const actions = h('div', 'off-fallback-actions')
      installBtn = h('button', 'off-btn off-btn-primary')
      installBtn.type = 'button'
      installBtn.append(
        svgIcon('download', 'ic-xs'),
        h('span', '', needsRepair ? `Repair ${meta.displayName}` : `Install ${meta.displayName}`)
      )
      installBtn.addEventListener('click', () => void startInstall())
      actions.append(installBtn)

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
      settingsBtn.addEventListener('click', openPackInSettings)
      actions.append(settingsBtn)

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
        void api.packs.cancel(meta.packId)
      })
      progressBarEl.append(track, progressMsgEl, cancelBtn)

      previewContainer = h('div', 'off-preview-scroll')

      rootEl.replaceChildren(bar, progressBarEl, previewContainer)
      void refreshPreview()
    },
    refreshPreview,
    dispose() {
      disposed = true
      rootEl = null
      installBtn = null
      progressBarEl = null
      progressFillEl = null
      progressMsgEl = null
      cancelBtn = null
      previewContainer = null
    }
  }
}
