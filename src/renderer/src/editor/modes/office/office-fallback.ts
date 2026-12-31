// Read-only Office fallback preview + one-click Extension Install banner rendered
// when no Office extension pack is installed OR when a complex engineering `.docx`
// triggers the Umo HTML-editor complexity guard.
// For `.docx`/`.docm`/`.dotx`/`.dotm`, lazily renders styled pages via `docx-preview`
// (Apache-2.0) with CSS `content-visibility: auto`, falling back cleanly to Rust
// `api.office.previewFile()` on error or for non-DOCX formats.

import type { OfficeFallbackPreview } from '../../../../../shared/api.ts'
import { formatBytes, t } from '../../../../../shared/i18n/index.ts'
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
  refreshLocale(): void
  dispose(): void
}

function formatDownloadSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  return formatBytes(bytes)
}

function formatPackStage(stage: PackProgressEvent['stage']): string {
  switch (stage) {
    case 'downloading':
      return t('modes.office.fallback.stage.downloading')
    case 'verifying':
      return t('modes.office.fallback.stage.verifying')
    case 'extracting':
      return t('modes.office.fallback.stage.extracting')
    case 'configuring':
      return t('modes.office.fallback.stage.configuring')
    case 'done':
      return t('common.done')
    case 'error':
      return t('modes.office.fallback.stage.error')
    case 'cancelled':
      return t('modes.office.fallback.stage.cancelled')
  }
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
  let styledDocxMounted = false
  let styledDocxLoading = false
  let lastProgressEvent: PackProgressEvent | null = null
  let renderEpoch = 0

  let rootEl: HTMLElement | null = null
  let barEl: HTMLDivElement | null = null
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

  function formatProgressText(ev: PackProgressEvent): string {
    const pct = Math.max(0, Math.min(100, Math.round((ev.fraction || 0) * 100)))
    const stage = formatPackStage(ev.stage)
    if (ev.message) {
      return t('modes.office.fallback.progressWithMessage', {
        stage,
        percent: String(pct),
        message: ev.message
      })
    }
    return t('modes.office.fallback.progress', { stage, percent: String(pct) })
  }

  function installButtonText(targetMeta: OfficePackMeta, needsRepair: boolean): string {
    if (installingPackId === targetMeta.packId) {
      return t('modes.office.fallback.installing')
    }
    return needsRepair
      ? t('modes.office.fallback.repairEngine', { engine: targetMeta.displayName })
      : t('modes.office.fallback.installEngine', { engine: targetMeta.displayName })
  }

  async function startInstall(targetMeta: OfficePackMeta, targetStatus: PackStatus | null): Promise<void> {
    if (installingPackId || disposed) return

    const manifest = targetStatus?.manifest
    const license = manifest?.license || targetMeta.license
    const notice = manifest?.provides.editorEngine?.licenseNotice?.trim() || targetMeta.licenseNotice
    if (notice || targetMeta.copyleft || /\bA?GPL\b/i.test(license)) {
      const detail =
        notice ||
        t('modes.office.fallback.licenseDefaultDetail', {
          engine: targetMeta.displayName,
          license
        })
      const choice = await api.confirm(
        t('modes.office.fallback.confirmInstallTitle', {
          engine: targetMeta.displayName,
          license
        }),
        detail,
        [t('modes.office.fallback.acceptAndInstall'), t('common.cancel')]
      )
      if (choice !== 0 || disposed) return
    }

    installingPackId = targetMeta.packId
    lastProgressEvent = null
    setInstallButtonsDisabled(true)
    const activeBtn = targetMeta.packId === suiteMeta.packId ? suiteInstallBtn : familyInstallBtn
    if (activeBtn) {
      const lbl = activeBtn.querySelector('span')
      if (lbl) lbl.textContent = t('modes.office.fallback.installing')
    }
    if (progressBarEl) progressBarEl.hidden = false
    if (progressFillEl) progressFillEl.style.width = '4%'
    if (progressMsgEl) {
      progressMsgEl.textContent = t('modes.office.fallback.startingInstall', {
        engine: targetMeta.displayName
      })
    }
    if (cancelBtn) cancelBtn.disabled = false

    try {
      const onProgress = (ev: PackProgressEvent) => {
        if (disposed) return
        lastProgressEvent = ev
        const pct = Math.max(0, Math.min(100, Math.round((ev.fraction || 0) * 100)))
        if (progressFillEl) progressFillEl.style.width = `${pct}%`
        if (progressMsgEl) {
          progressMsgEl.textContent = formatProgressText(ev)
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
      lastProgressEvent = null
      if (progressBarEl) progressBarEl.hidden = true
      ctx.notify(
        t('modes.office.fallback.installedNotice', { engine: targetMeta.displayName }),
        'success'
      )
      onInstalled(targetMeta.packId)
    } catch (err) {
      if (disposed) return
      installingPackId = null
      lastProgressEvent = null
      if (progressBarEl) progressBarEl.hidden = true
      setInstallButtonsDisabled(false)
      renderTopBar()
      const msg = String(err)
      if (!/cancel/i.test(msg)) {
        ctx.notify(
          t('modes.office.fallback.installFailedNotice', {
            engine: targetMeta.displayName,
            error: msg
          }),
          'error'
        )
      }
    }
  }

  function renderRustPreviewContent(): void {
    if (!previewContainer) return
    styledDocxMounted = false
    styledDocxLoading = false
    previewContainer.replaceChildren()

    if (ctx.doc.untitled || (ctx.doc.kind === 'binary' && (!ctx.doc.bytes || ctx.doc.bytes.byteLength === 0))) {
      const empty = h(
        'div',
        'off-empty-preview',
        t('modes.office.fallback.emptyPreview', {
          engine: meta.displayName,
          kind: meta.shortLabel
        })
      )
      previewContainer.append(empty)
      return
    }

    if (previewLoading) {
      const loading = h('div', 'off-empty-preview', t('modes.office.fallback.extractingPreview'))
      previewContainer.append(loading)
      return
    }

    if (previewError) {
      const errBox = h(
        'div',
        'off-empty-preview',
        t('modes.office.fallback.previewUnavailable', { error: previewError })
      )
      previewContainer.append(errBox)
      return
    }

    if (!previewData) {
      previewContainer.append(
        h('div', 'off-empty-preview', t('modes.office.fallback.noPreviewContent'))
      )
      return
    }

    const head = h('div', 'off-preview-head')
    head.append(
      h('span', 'off-preview-title', previewData.title || ctx.doc.path),
      h(
        'span',
        'off-preview-summary',
        previewData.summary || t('modes.office.fallback.readOnlyPreview')
      )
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
          t('modes.office.fallback.workbookTruncated', {
            shown: active.rows.length,
            totalRows: active.totalRows,
            totalCols: active.totalCols,
            engine: meta.displayName
          })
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
        card.append(
          h('div', 'off-slide-num', t('modes.office.fallback.slideNumber', { number: String(slide.index) }))
        )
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
          card.append(
            h('div', 'off-slide-notes', t('modes.office.fallback.slideNotes', { notes: slide.notes.trim() }))
          )
        }
        grid.append(card)
      }
      previewContainer.append(grid)
      return
    }

    previewContainer.append(
      h('div', 'off-empty-preview', t('modes.office.fallback.noExtractableText'))
    )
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
    styledDocxLoading = true
    styledDocxMounted = false
    const loadingBox = h('div', 'off-empty-preview off-docx-loading')
    loadingBox.append(
      h('div', 'off-spinner'),
      h('span', 'off-docx-loading-msg', t('modes.office.fallback.renderingStyledWord'))
    )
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

      styledDocxLoading = false
      styledDocxMounted = true
      previewContainer.replaceChildren(stage)
      return true
    } catch {
      styledDocxLoading = false
      styledDocxMounted = false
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

  function renderTopBar(): void {
    if (!barEl) return
    const suiteManifest = suiteStatus?.manifest
    const suiteLicense = suiteManifest?.license || suiteMeta.license
    const suiteDlSize = suiteStatus?.downloadSizeBytes
      ? formatDownloadSize(suiteStatus.downloadSizeBytes)
      : ''
    const suiteNeedsRepair = Boolean(suiteStatus?.installed && !suiteStatus.healthy)

    const famManifest = familyStatus?.manifest
    const famLicense = famManifest?.license || meta.license
    const famDlSize = familyStatus?.downloadSizeBytes
      ? formatDownloadSize(familyStatus.downloadSizeBytes)
      : ''
    const famNeedsRepair = Boolean(familyStatus?.installed && !familyStatus.healthy)

    const metaCol = h('div', 'off-fallback-meta')
    const ic = h('div', 'off-fallback-ic')
    ic.append(svgIcon(complexGuard ? 'warning' : meta.icon, 'ic'))

    const textCol = h('div', 'off-fallback-text')
    const titleLine = h('div', 'off-fallback-title-line')

    if (complexGuard) {
      titleLine.append(
        h('span', 'off-fallback-title', t('modes.office.fallback.complexWordTitle')),
        h('span', 'off-license-badge is-copyleft', complexGuard.statsSummary)
      )
      textCol.append(
        titleLine,
        h('div', 'off-fallback-sub', t('modes.office.fallback.complexWordSub'))
      )
    } else {
      titleLine.append(
        h(
          'span',
          'off-fallback-title',
          famNeedsRepair
            ? t('modes.office.fallback.needsRepair', { engine: meta.displayName })
            : suiteNeedsRepair
              ? t('modes.office.fallback.needsRepair', { engine: suiteMeta.displayName })
              : t('modes.office.fallback.notInstalledTitle')
        ),
        h(
          'span',
          `off-license-badge${suiteMeta.copyleft ? ' is-copyleft' : ''}`,
          t('modes.office.fallback.onlyofficeLicenseBadge', { license: suiteLicense })
        )
      )
      if (suiteDlSize) {
        titleLine.append(h('span', 'off-license-badge', suiteDlSize))
      }
      titleLine.append(
        h(
          'span',
          `off-license-badge${meta.copyleft ? ' is-copyleft' : ''}`,
          famDlSize
            ? t('modes.office.fallback.engineLicenseSizeBadge', {
                engine: meta.displayName,
                license: famLicense,
                size: famDlSize
              })
            : t('modes.office.fallback.engineLicenseBadge', {
                engine: meta.displayName,
                license: famLicense
              })
        )
      )
      textCol.append(
        titleLine,
        h(
          'div',
          'off-fallback-sub',
          t('modes.office.fallback.notInstalledSub', {
            engine: meta.displayName,
            kind: meta.shortLabel
          })
        )
      )
    }
    metaCol.append(ic, textCol)

    const actions = h('div', 'off-fallback-actions')

    suiteInstallBtn = h('button', 'off-btn off-btn-primary')
    suiteInstallBtn.type = 'button'
    suiteInstallBtn.disabled = installingPackId !== null
    suiteInstallBtn.append(
      svgIcon('download', 'ic-xs'),
      h('span', '', installButtonText(suiteMeta, suiteNeedsRepair))
    )
    suiteInstallBtn.addEventListener('click', () => void startInstall(suiteMeta, suiteStatus))
    actions.append(suiteInstallBtn)

    familyInstallBtn = null
    if (complexGuard) {
      if (!ctx.doc.untitled) {
        const openExtBtn = h('button', 'off-btn')
        openExtBtn.type = 'button'
        openExtBtn.append(svgIcon('external', 'ic-xs'), h('span', '', t('modes.office.openInDesktopApp')))
        openExtBtn.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
        actions.append(openExtBtn)
      }
      // "Open in Umo Anyway" — bypasses Umo complexity guard
      const forceUmoBtn = h('button', 'off-btn')
      forceUmoBtn.type = 'button'
      forceUmoBtn.title = t('modes.office.fallback.openInUmoAnywayTitle')
      forceUmoBtn.append(
        svgIcon('fileDoc', 'ic-xs'),
        h('span', '', t('modes.office.fallback.openInUmoAnyway'))
      )
      forceUmoBtn.addEventListener('click', () => complexGuard.onForceOpenUmo())
      actions.append(forceUmoBtn)
    } else {
      familyInstallBtn = h('button', 'off-btn')
      familyInstallBtn.type = 'button'
      familyInstallBtn.disabled = installingPackId !== null
      familyInstallBtn.append(
        svgIcon('download', 'ic-xs'),
        h('span', '', installButtonText(meta, famNeedsRepair))
      )
      familyInstallBtn.addEventListener('click', () => void startInstall(meta, familyStatus))
      actions.append(familyInstallBtn)

      if (!ctx.doc.untitled) {
        const openExtBtn = h('button', 'off-btn')
        openExtBtn.type = 'button'
        openExtBtn.append(svgIcon('external', 'ic-xs'), h('span', '', t('modes.office.openInDesktopApp')))
        openExtBtn.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
        actions.append(openExtBtn)
      }

      const settingsBtn = h('button', 'off-btn')
      settingsBtn.type = 'button'
      settingsBtn.append(svgIcon('settings', 'ic-xs'), h('span', '', t('modes.office.fallback.extensions')))
      settingsBtn.addEventListener('click', () => openPackInSettings(suiteMeta.packId))
      actions.append(settingsBtn)
    }

    barEl.replaceChildren(metaCol, actions)
  }

  return {
    mount(root: HTMLElement) {
      rootEl = root
      barEl = h('div', `off-fallback-bar${complexGuard ? ' is-complex-guard' : ''}`)
      renderTopBar()

      // Inline install progress strip
      progressBarEl = h('div', 'off-install-progress')
      progressBarEl.hidden = true
      const track = h('div', 'off-progress-track')
      progressFillEl = h('div', 'off-progress-fill')
      track.append(progressFillEl)
      progressMsgEl = h('span', 'off-progress-msg', t('modes.office.fallback.preparing'))
      cancelBtn = h('button', 'off-btn', t('common.cancel'))
      cancelBtn.type = 'button'
      cancelBtn.addEventListener('click', () => {
        if (cancelBtn) cancelBtn.disabled = true
        if (installingPackId) void api.packs.cancel(installingPackId)
      })
      progressBarEl.append(track, progressMsgEl, cancelBtn)

      previewContainer = h('div', 'off-preview-scroll')

      rootEl.replaceChildren(barEl, progressBarEl, previewContainer)
      void refreshPreview()
    },
    refreshPreview,
    refreshLocale() {
      if (disposed || !rootEl) return
      renderTopBar()
      if (cancelBtn) cancelBtn.textContent = t('common.cancel')
      if (progressMsgEl) {
        if (lastProgressEvent) {
          progressMsgEl.textContent = formatProgressText(lastProgressEvent)
        } else if (installingPackId) {
          const activeTarget = installingPackId === suiteMeta.packId ? suiteMeta : meta
          progressMsgEl.textContent = t('modes.office.fallback.startingInstall', {
            engine: activeTarget.displayName
          })
        } else {
          progressMsgEl.textContent = t('modes.office.fallback.preparing')
        }
      }
      if (styledDocxLoading && previewContainer) {
        const msgEl = previewContainer.querySelector('.off-docx-loading-msg')
        if (msgEl) msgEl.textContent = t('modes.office.fallback.renderingStyledWord')
      } else if (!styledDocxMounted) {
        renderRustPreviewContent()
      }
    },
    dispose() {
      disposed = true
      renderEpoch++
      rootEl = null
      barEl = null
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
