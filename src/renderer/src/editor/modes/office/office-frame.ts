// Thin Core Office Mode Host (`office-frame.ts`) powering all 3 optional MS Office
// extensions (Univer Sheets, Umo Editor, PPTist) via Byndery's loopback HTTP server
// and typed `BynderyOfficeBridge` (`postMessage` v1) protocol.

import type { OfficeFidelityReport, OfficePackEndpoint } from '../../../../../shared/api.ts'
import { t, uiLocale } from '../../../../../shared/i18n/index.ts'
import {
  OFFICE_BRIDGE_PROTOCOL,
  OFFICE_BRIDGE_VERSION,
  buildOfficeIframeUrl,
  computeOfficeRpcTimeoutMs,
  createOfficeSessionId,
  extractTransferables,
  isBridgedHostChord,
  isValidGuestMessage,
  type BridgedHostChord,
  type OfficeDocumentMeta,
  type OfficeEngineCapabilities,
  type OfficeFileDescriptor,
  type OfficeGuestMessage,
  type OfficeHostMessage,
  type OfficeLoadPayload,
  type OfficeSavePayload,
  type OfficeSelectionInfo,
  type OfficeThemePayload
} from '../../../../../shared/office-bridge.ts'
import type { PackStatus } from '../../../../../shared/packs.ts'
import { basename } from '../../../../../shared/paths.ts'
import type { EditorSettings } from '../../../../../shared/settings.ts'
import { api, h, isMac } from '../../../bridge.ts'
import { anchorFromElement } from '../../../context-menu.ts'
import { svgIcon } from '../../../icons.ts'
import {
  extensionOf,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes.ts'
import {
  OFFICE_SUITE_PACK_ID,
  buildEmptyUniverWorkbook,
  isNativeModernOfficeExt,
  isStyledDocxPreviewExt,
  legacyDocToHtml,
  officeSaveFilters,
  onlyOfficePreferredSaveExt,
  rtfToSimpleHtml,
  selectOfficeEngine,
  shouldStreamViaBlobUrl,
  univerSnapshotToCsv,
  validateOfficeSaveExtension,
  type OfficePackId
} from './converters.ts'
import {
  createOfficeFallbackView,
  type OfficeComplexGuardOptions,
  type OfficeFallbackController,
  type OfficePackMeta
} from './office-fallback.ts'
import './office.css'

export { legacyDocToHtml, rtfToSimpleHtml }

export const ONLYOFFICE_SUITE_META: OfficePackMeta = {
  packId: 'office-onlyoffice',
  family: 'suite',
  engineId: 'onlyoffice',
  displayName: 'ONLYOFFICE Suite',
  get shortLabel() {
    return t('modes.office.pack.onlyoffice.shortLabel')
  },
  license: 'AGPL-3.0-only',
  copyleft: true,
  get licenseNotice() {
    return t('modes.office.pack.onlyoffice.licenseNotice')
  },
  icon: 'fileDoc',
  get summary() {
    return t('modes.office.pack.onlyoffice.summary')
  }
}

export const OFFICE_PACK_META: Record<'workbook' | 'document' | 'presentation', OfficePackMeta> = {
  workbook: {
    packId: 'office-univer-sheets',
    family: 'workbook',
    engineId: 'univer-sheets',
    displayName: 'Univer Sheets',
    get shortLabel() {
      return t('modes.office.pack.workbook.shortLabel')
    },
    license: 'Apache-2.0',
    copyleft: false,
    icon: 'fileSheet',
    get summary() {
      return t('modes.office.pack.workbook.summary')
    }
  },
  document: {
    packId: 'office-umo-editor',
    family: 'document',
    engineId: 'umo-editor',
    displayName: 'Umo Editor',
    get shortLabel() {
      return t('modes.office.pack.document.shortLabel')
    },
    license: 'MIT',
    copyleft: false,
    icon: 'fileDoc',
    get summary() {
      return t('modes.office.pack.document.summary')
    }
  },
  presentation: {
    packId: 'office-pptist',
    family: 'presentation',
    engineId: 'pptist',
    displayName: 'PPTist',
    get shortLabel() {
      return t('modes.office.pack.presentation.shortLabel')
    },
    license: 'AGPL-3.0-only',
    copyleft: true,
    get licenseNotice() {
      return t('modes.office.pack.presentation.licenseNotice')
    },
    icon: 'fileSlide',
    get summary() {
      return t('modes.office.pack.presentation.summary')
    }
  }
}

export function getOfficePackMeta(
  packId: OfficePackId,
  family: 'workbook' | 'document' | 'presentation'
): OfficePackMeta {
  if (packId === OFFICE_SUITE_PACK_ID) return ONLYOFFICE_SUITE_META
  return OFFICE_PACK_META[family]
}

const READY_TIMEOUT_MS = 60_000
const DISPOSE_TIMEOUT_MS = 300

interface PendingRpc<T> {
  type: OfficeHostMessage['type']
  timeoutMs: number
  resolve: (value: T) => void
  reject: (err: Error) => void
  timer: number
}

interface StashedOfficeState {
  viewState?: unknown
  selection: OfficeSelectionInfo | null
  meta: OfficeDocumentMeta | null
}

// Pure content converters live in `./converters.ts` (zero DOM/CSS imports).

function readHostThemePayload(dark: boolean, settings: EditorSettings): OfficeThemePayload {
  const cs =
    typeof window !== 'undefined' && typeof getComputedStyle === 'function'
      ? getComputedStyle(document.documentElement)
      : null
  const pick = (name: string, fallback: string): string => {
    const val = cs?.getPropertyValue(name).trim()
    return val || fallback
  }
  return {
    dark,
    fontFamily: settings.fontFamily || undefined,
    fontSize: settings.fontSize || undefined,
    tokens: {
      bg: pick('--bg-pane', dark ? '#141518' : '#ffffff'),
      surface: pick('--bg-chrome', dark ? '#1b1d21' : '#f6f4ef'),
      surface2: pick('--bg-raised', dark ? '#23262c' : '#ebe7df'),
      border: pick('--line', dark ? '#2d3139' : '#dcd6cb'),
      text: pick('--text', dark ? '#e8e9ec' : '#1c1b19'),
      muted: pick('--text-2', dark ? '#9a9fa8' : '#65615a'),
      accent: pick('--accent', '#2bb68b')
    }
  }
}

function hasOpenHostOverlay(): boolean {
  if (typeof document === 'undefined') return false
  return Boolean(
    document.querySelector(
      '#palette:not([hidden]), .modal-backdrop:not([hidden]), .modal-dialog-backdrop:not([hidden]), .modal-dialog:not([hidden]), .ctx-menu, [role="dialog"]:not([hidden])'
    )
  )
}

function dispatchSyntheticChord(target: EventTarget, chord: BridgedHostChord): void {
  const parts = chord.split('+')
  const rawKey = parts.pop() ?? ''
  const hasMod = parts.includes('Mod')
  const hasCtrl = parts.includes('Ctrl')
  const hasShift = parts.includes('Shift')
  const hasAlt = parts.includes('Alt')

  let code = rawKey
  let key = rawKey
  if (/^[A-Z]$/.test(rawKey)) {
    code = `Key${rawKey}`
    key = hasShift ? rawKey : rawKey.toLowerCase()
  } else if (/^\d$/.test(rawKey)) {
    code = `Digit${rawKey}`
    key = rawKey
  } else if (rawKey === 'Tab') {
    code = 'Tab'
    key = 'Tab'
  } else if (/^F\d{1,2}$/.test(rawKey)) {
    code = rawKey
    key = rawKey
  }

  const ev = new KeyboardEvent('keydown', {
    key,
    code,
    ctrlKey: hasCtrl || (!isMac && hasMod),
    metaKey: isMac && hasMod,
    shiftKey: hasShift,
    altKey: hasAlt,
    bubbles: true,
    cancelable: true
  })
  target.dispatchEvent(ev)
}

// ── Unified Thin Office Mode Factory ─────────────────────────────────────────

export function createOfficeMode(
  family: 'workbook' | 'document' | 'presentation',
  ctx: ModeHostContext
): EditorModeInstance {
  const familyMeta = OFFICE_PACK_META[family]
  let settings: EditorSettings = { ...ctx.settings() }
  let dark = ctx.isDark()
  let disposed = false

  // Multi-engine selection state
  let activePackId: OfficePackId = familyMeta.packId
  let preferredPackId: OfficePackId | null = null
  let availablePackIds: OfficePackId[] = []
  let allowComplexUmo = false

  // Per-tab embedded watermark visibility state (`settings.hideOfficeWatermarks ?? true`)
  let watermarkHiddenOverride: boolean | null = null
  let detectedWatermarks = 0
  let loadedWithWatermarksHidden: boolean = settings.hideOfficeWatermarks ?? true
  const isHideWatermarksEffective = (): boolean =>
    watermarkHiddenOverride ?? (settings.hideOfficeWatermarks ?? true)

  const activeMeta = (): OfficePackMeta => getOfficePackMeta(activePackId, family)

  type BannerWarningKey =
    | 'modes.office.warningVbaMacros'
    | 'modes.office.warningLegacyDoc'
    | 'modes.office.warningLegacyOdp'
    | 'modes.office.warningLegacyPpt'
  type BannerWarning = { kind: 'raw'; text: string } | { kind: 'key'; key: BannerWarningKey }

  // Runtime state
  let mounted = false
  let isPackActive = false
  let isDirty = Boolean(ctx.doc.untitled)
  let preferredSaveExt: string | null = null
  let fidelityWarnings: BannerWarning[] = []
  let fidelityDismissed = false
  let lossyRoundTrip = false
  let currentSelection: OfficeSelectionInfo | null = null
  let currentMeta: OfficeDocumentMeta | null = null
  let engineCaps: OfficeEngineCapabilities | null = null
  let engineVersion = ''
  let latestViewState: unknown = undefined
  let lastLoadErrorMsg: string | null = null
  let lastProgressStage: { stage: string; percent?: number } | null = null

  function addRawWarning(text: string): void {
    if (!fidelityWarnings.some((w) => w.kind === 'raw' && w.text === text)) {
      fidelityWarnings.push({ kind: 'raw', text })
    }
  }

  function addKeyWarning(key: BannerWarningKey): void {
    if (!fidelityWarnings.some((w) => w.kind === 'key' && w.key === key)) {
      fidelityWarnings.push({ kind: 'key', key })
    }
  }

  function formatBannerWarning(w: BannerWarning): string {
    return w.kind === 'key' ? t(w.key) : w.text
  }

  // DOM & iframe bridge state
  let hostEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let bannerEl: HTMLDivElement | null = null
  let iframeWrapEl: HTMLDivElement | null = null
  let iframeEl: HTMLIFrameElement | null = null
  let loadingEl: HTMLDivElement | null = null
  let loadingMsgEl: HTMLSpanElement | null = null
  let fallbackCtrl: OfficeFallbackController | null = null

  let endpoint: OfficePackEndpoint | null = null
  let sessionId = ''
  let reqSeq = 1
  let mountEpoch = 0
  let readyReceived = false
  let loadedOk = false
  let timedOutLoadReqId: string | null = null
  let registeredBlobId: string | null = null
  let readyResolver: (() => void) | null = null
  const pendingRpcs = new Map<string, PendingRpc<unknown>>()
  let unsubPacks: (() => void) | null = null
  let messageListenerAttached = false

  const fileName = () =>
    ctx.doc.untitled ||
    basename(ctx.doc.path) ||
    t('modes.office.untitledFile', { ext: defaultExtForFamily(family) })
  const currentExt = () => extensionOf(fileName()) || defaultExtForFamily(family)
  const fileSizeBytes = () => ctx.doc.size ?? ctx.doc.bytes?.byteLength ?? ctx.doc.text?.length ?? 0

  function defaultExtForFamily(f: 'workbook' | 'document' | 'presentation'): string {
    return f === 'workbook' ? 'xlsx' : f === 'document' ? 'docx' : 'pptx'
  }

  function nextReqId(): string {
    return `r${reqSeq++}`
  }

  function releaseActiveBlob(): void {
    const id = registeredBlobId
    registeredBlobId = null
    if (id) {
      void api.office.releaseFileBlob(id).catch(() => {})
    }
  }

  function postToGuest(msg: OfficeHostMessage, transfer?: Transferable[]): void {
    if (!iframeEl?.contentWindow || !endpoint) return
    iframeEl.contentWindow.postMessage(msg, endpoint.origin, transfer ?? [])
  }

  function armRpcTimer(reqId: string, entry: PendingRpc<unknown>): void {
    entry.timer = window.setTimeout(() => {
      pendingRpcs.delete(reqId)
      if (entry.type === 'init' || entry.type === 'reload') {
        timedOutLoadReqId = reqId
      }
      entry.reject(new Error(t('modes.office.error.rpcTimedOut', { op: entry.type })))
    }, entry.timeoutMs)
  }

  function sendRpc<T>(
    buildMsg: (reqId: string) => { msg: OfficeHostMessage; transfer?: Transferable[] },
    timeoutMs = computeOfficeRpcTimeoutMs(fileSizeBytes())
  ): Promise<T> {
    const reqId = nextReqId()
    const { msg, transfer } = buildMsg(reqId)
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRpc<unknown> = {
        type: msg.type,
        timeoutMs,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: 0
      }
      armRpcTimer(reqId, entry)
      pendingRpcs.set(reqId, entry)
      postToGuest(msg, transfer)
    })
  }

  function rejectAllPending(reason: string): void {
    for (const [id, rpc] of pendingRpcs) {
      window.clearTimeout(rpc.timer)
      rpc.reject(new Error(reason))
      pendingRpcs.delete(id)
    }
  }

  function renderBanner(): void {
    if (!bannerEl) return
    if (!isPackActive || fidelityDismissed || fidelityWarnings.length === 0) {
      bannerEl.hidden = true
      bannerEl.replaceChildren()
      return
    }

    bannerEl.className = `off-banner${lossyRoundTrip || preferredSaveExt ? '' : ' is-info'}`
    const ic = svgIcon(lossyRoundTrip || preferredSaveExt ? 'warning' : 'info', 'off-banner-ic')
    const msg = h('span', 'off-banner-msg', fidelityWarnings.map(formatBannerWarning).join(' · '))
    const actions = h('div', 'off-banner-actions')

    const copyBtn = h('button', 'off-btn', t('modes.office.saveCopyAs'))
    copyBtn.type = 'button'
    copyBtn.addEventListener('click', () => void ctx.requestSave({ saveAs: true }))
    actions.append(copyBtn)

    if (!ctx.doc.untitled) {
      const openBtn = h('button', 'off-btn', t('modes.office.openInDesktopApp'))
      openBtn.type = 'button'
      openBtn.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
      actions.append(openBtn)
    }

    const closeBtn = h('button', 'off-btn-icon')
    closeBtn.type = 'button'
    const dismissLabel = t('modes.office.dismissNotice')
    closeBtn.title = dismissLabel
    closeBtn.setAttribute('aria-label', dismissLabel)
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => {
      fidelityDismissed = true
      renderBanner()
    })
    actions.append(closeBtn)

    bannerEl.replaceChildren(ic, msg, actions)
    bannerEl.hidden = false
  }

  async function switchActiveEngine(nextPackId: OfficePackId): Promise<void> {
    if (nextPackId === activePackId && isPackActive) return
    if (isDirty) {
      const choice = await api.confirm(
        t('modes.office.confirmSwitchEngineTitle', { name: fileName() }),
        t('modes.office.confirmSwitchEngineDetail'),
        [t('common.save'), t('modes.office.discard'), t('common.cancel')]
      )
      if (choice === 2) return
      if (choice === 0) {
        await ctx.requestSave()
        if (isDirty) return
      } else {
        isDirty = false
        ctx.onDirtyChange(false)
      }
    }
    preferredPackId = nextPackId
    if (nextPackId === 'office-umo-editor') {
      allowComplexUmo = true
    }
    await bootActiveView()
  }

  async function toggleWatermarkVisibility(): Promise<void> {
    if (isPackActive && isDirty) {
      const choice = await api.confirm(
        t('modes.office.confirmToggleWatermarkTitle', { name: fileName() }),
        t('modes.office.confirmToggleWatermarkDetail'),
        [t('common.save'), t('modes.office.discard'), t('common.cancel')]
      )
      if (choice === 2) return
      if (choice === 0) {
        await ctx.requestSave()
        if (isDirty) return
      } else {
        isDirty = false
        ctx.onDirtyChange(false)
      }
    }
    watermarkHiddenOverride = !isHideWatermarksEffective()
    renderChromeSlots()
    await reloadIntoGuest(undefined, undefined, false)
  }

  function renderChromeSlots(): void {
    if (!slots) return
    slots.rail.hidden = true
    slots.rail.replaceChildren()
    const curMeta = activeMeta()

    // Toolbar
    slots.toolbar.replaceChildren()
    if (isPackActive) {
      if (availablePackIds.length > 1) {
        const switchBtn = h('button', 'ed-tb-btn off-engine-switch-btn')
        switchBtn.type = 'button'
        switchBtn.title = t('modes.office.switchEngineTitle')
        switchBtn.setAttribute('aria-haspopup', 'menu')
        switchBtn.append(
          svgIcon(curMeta.icon, 'off-engine-ic'),
          h('span', 'off-engine-label', curMeta.displayName),
          svgIcon('chevronDown', 'off-engine-chev')
        )
        switchBtn.addEventListener('click', async () => {
          const items = availablePackIds.map((pid) => {
            const pm = getOfficePackMeta(pid, family)
            return {
              id: pid,
              label: pm.displayName,
              checked: pid === activePackId,
              enabled: pid !== activePackId
            }
          })
          const chosen = await api.menu(items, anchorFromElement(switchBtn, { preferAbove: false, align: 'right' }))
          if (chosen && chosen !== activePackId) {
            await switchActiveEngine(chosen as OfficePackId)
          }
        })
        slots.toolbar.append(switchBtn)
      } else {
        const pill = h('span', 'off-engine-pill')
        pill.append(svgIcon(curMeta.icon, 'off-engine-ic'), h('span', 'off-engine-label', curMeta.displayName))
        slots.toolbar.append(pill)
      }
    }

    if (detectedWatermarks > 0 && !ctx.doc.untitled && (!isPackActive || curMeta.engineId !== 'univer-sheets')) {
      const hidden = isPackActive && loadedOk ? loadedWithWatermarksHidden : isHideWatermarksEffective()
      const wmBtn = h('button', `ed-tb-btn off-watermark-btn${hidden ? ' is-active' : ''}`)
      wmBtn.type = 'button'
      wmBtn.title = hidden
        ? t('modes.office.watermarkHiddenTitle')
        : t('modes.office.watermarkShownTitle')
      wmBtn.setAttribute('aria-pressed', hidden ? 'true' : 'false')
      wmBtn.append(
        svgIcon('stamp', 'ed-tb-ic'),
        h('span', '', hidden ? t('modes.office.watermarkHidden') : t('modes.office.watermarkShown'))
      )
      wmBtn.addEventListener('click', () => void toggleWatermarkVisibility())
      slots.toolbar.append(wmBtn)
    }

    if (isPackActive) {
      if (lossyRoundTrip || preferredSaveExt) {
        const saveCopy = h('button', 'ed-tb-btn')
        saveCopy.type = 'button'
        saveCopy.title = t('modes.office.saveCopyTitle')
        saveCopy.append(svgIcon('copy', 'ed-tb-ic'), h('span', '', t('modes.office.saveCopy')))
        saveCopy.addEventListener('click', () => void ctx.requestSave({ saveAs: true }))
        slots.toolbar.append(saveCopy)
      }

      if (!ctx.doc.untitled) {
        const extBtn = h('button', 'ed-tb-btn')
        extBtn.type = 'button'
        extBtn.title = t('modes.office.openInDesktopApp')
        extBtn.append(svgIcon('external', 'ed-tb-ic'), h('span', '', t('modes.office.desktopShort')))
        extBtn.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
        slots.toolbar.append(extBtn)
      }
    }

    // Status bar
    const statusParts: HTMLElement[] = []
    if (currentSelection?.label) {
      statusParts.push(h('span', 'ed-status-item', currentSelection.label))
    } else if (currentMeta?.sheetNames?.length) {
      statusParts.push(
        h('span', 'ed-status-item', t('modes.office.sheetsCount', { count: currentMeta.sheetNames.length }))
      )
    } else if (typeof currentMeta?.slideCount === 'number') {
      statusParts.push(
        h('span', 'ed-status-item', t('modes.office.slidesCount', { count: currentMeta.slideCount }))
      )
    } else if (typeof currentMeta?.pageCount === 'number') {
      statusParts.push(
        h('span', 'ed-status-item', t('modes.office.pagesCount', { count: currentMeta.pageCount }))
      )
    }

    const fmtBadge = currentExt().toUpperCase()
    const engLabel = isPackActive
      ? t('modes.office.statusActiveEngine', {
          engine: `${curMeta.displayName}${engineVersion ? ` ${engineVersion}` : ''}`,
          format: fmtBadge
        })
      : t('modes.office.statusReadOnlyPreview', { format: fmtBadge })
    statusParts.push(h('span', 'ed-status-item ed-status-lang', engLabel))
    slots.status.replaceChildren(...statusParts)
  }

  function showLoading(message: string): void {
    if (!loadingEl) return
    lastLoadErrorMsg = null
    loadingMsgEl = h('span', 'off-loading-progress', message)
    loadingEl.replaceChildren(h('div', 'off-spinner'), loadingMsgEl)
    loadingEl.hidden = false
  }

  function updateLoadingProgress(stage: string, percent?: number): void {
    if (!loadingEl || loadingEl.hidden) return
    lastProgressStage = { stage, percent }
    const text =
      typeof percent === 'number' && Number.isFinite(percent)
        ? t('modes.office.loadingStagePercent', {
            stage,
            percent: String(Math.max(0, Math.min(100, Math.round(percent))))
          })
        : stage
    if (loadingMsgEl && loadingMsgEl.isConnected) {
      loadingMsgEl.textContent = text
    } else {
      showLoading(text)
    }
  }

  function hideLoading(): void {
    if (!loadingEl) return
    lastLoadErrorMsg = null
    lastProgressStage = null
    loadingEl.hidden = true
    loadingMsgEl = null
  }

  function showLoadError(message: string): void {
    if (!loadingEl) return
    lastLoadErrorMsg = message
    loadingMsgEl = null
    const curMeta = activeMeta()
    const card = h('div', 'off-error-card')
    card.append(
      svgIcon('warning', 'ed-unreadable-ic'),
      h('div', 'off-error-title', t('modes.office.couldNotOpenInEngine', { engine: curMeta.displayName })),
      h('div', 'off-error-detail', message)
    )
    const btns = h('div', 'off-banner-actions')
    const retry = h('button', 'off-btn off-btn-primary', t('common.retry'))
    retry.type = 'button'
    retry.addEventListener('click', () => void bootActiveView())
    btns.append(retry)
    if (!ctx.doc.untitled) {
      const openExt = h('button', 'off-btn', t('modes.office.openInDesktopApp'))
      openExt.type = 'button'
      openExt.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
      btns.append(openExt)
    }
    card.append(btns)
    loadingEl.replaceChildren(card)
    loadingEl.hidden = false
  }

  function applyFidelityReport(report: OfficeFidelityReport | null, engineId: OfficePackMeta['engineId']): void {
    if (!report) return
    if (typeof report.watermarkCount === 'number' && report.watermarkCount > 0) {
      detectedWatermarks = Math.max(detectedWatermarks, report.watermarkCount)
    }
    if (engineId === 'univer-sheets') {
      return
    }
    if (engineId === 'onlyoffice') {
      // ONLYOFFICE natively edits OOXML + ODF + RTF; upgrade legacy/macro/template formats on Save.
      const ext = currentExt()
      const upgradeExt = onlyOfficePreferredSaveExt(family, ext)
      if (upgradeExt) {
        preferredSaveExt = upgradeExt
        lossyRoundTrip = true
      }
      if (report.hasMacros) {
        addKeyWarning('modes.office.warningVbaMacros')
      }
      return
    }
    for (const w of report.warnings) {
      addRawWarning(w)
    }
    if (report.lossyRoundTrip) lossyRoundTrip = true
    if (report.recommendedSaveExt) preferredSaveExt = report.recommendedSaveExt
  }

  function fetchFidelityAsync(epoch: number, engineId: OfficePackMeta['engineId']): void {
    if (ctx.doc.untitled) return
    void api.office
      .inspectFidelity(ctx.doc.path)
      .then((report) => {
        if (disposed || epoch !== mountEpoch || !isPackActive) return
        applyFidelityReport(report, engineId)
        renderBanner()
        renderChromeSlots()
      })
      .catch(() => {})
  }

  async function buildBlobOrBytesPayload(
    ext: string,
    engineId: OfficePackMeta['engineId'],
    overrideBytes?: Uint8Array | null,
    overrideText?: string | null
  ): Promise<{ size: number; payload: OfficeLoadPayload }> {
    // Always release any previously registered blob before building a fresh payload (prevents leaks on reload).
    releaseActiveBlob()
    const stripWatermarks = isHideWatermarksEffective()
    loadedWithWatermarksHidden = stripWatermarks
    const sizeEstimate = overrideBytes?.byteLength ?? fileSizeBytes()
    if (!overrideText && shouldStreamViaBlobUrl(engineId, ext, sizeEstimate, Boolean(ctx.doc.untitled))) {
      try {
        const blob = await api.office.registerFileBlob(ctx.doc.path, { stripWatermarks })
        registeredBlobId = blob.blobId
        if (typeof blob.watermarksStripped === 'number' && blob.watermarksStripped > 0) {
          detectedWatermarks = Math.max(detectedWatermarks, blob.watermarksStripped)
        }
        return {
          size: blob.size,
          payload: { format: 'url', ext, url: blob.url }
        }
      } catch {
        // Gracefully fall back to in-memory bytes (e.g. browser preview mode)
      }
    }
    if (ctx.doc.kind === 'text') {
      const encoded = new TextEncoder().encode(overrideText ?? ctx.doc.text ?? '')
      return {
        size: encoded.byteLength,
        payload: { format: 'bytes', ext, buffer: encoded.buffer }
      }
    }
    let bytes: Uint8Array | null = null
    if (!ctx.doc.untitled) {
      try {
        const clean = await api.office.readCleanBytes(ctx.doc.path, stripWatermarks)
        if (clean.watermarksStripped > 0) {
          detectedWatermarks = Math.max(detectedWatermarks, clean.watermarksStripped)
        }
        bytes = clean.bytes
      } catch {
        bytes = overrideBytes ?? ctx.doc.bytes ?? new Uint8Array(0)
      }
    }
    const resolvedBytes = bytes ?? overrideBytes ?? ctx.doc.bytes ?? new Uint8Array(0)
    return {
      size: resolvedBytes.byteLength,
      payload: { format: 'bytes', ext, buffer: resolvedBytes.slice().buffer }
    }
  }

  async function buildLoadPayload(
    overrideBytes?: Uint8Array | null,
    overrideText?: string | null,
    precomputedFidelity?: OfficeFidelityReport | null
  ): Promise<{ file: OfficeFileDescriptor; payload: OfficeLoadPayload; runAsyncFidelity: boolean }> {
    const name = fileName()
    const ext = currentExt()
    const curMeta = activeMeta()
    const engineId = curMeta.engineId
    const isUntitledOrEmpty =
      Boolean(ctx.doc.untitled) ||
      (ctx.doc.kind === 'binary' &&
        (overrideBytes ?? ctx.doc.bytes ?? new Uint8Array(0)).byteLength === 0) ||
      (ctx.doc.kind === 'text' && (overrideText ?? ctx.doc.text ?? '').length === 0)

    preferredSaveExt = null
    fidelityWarnings = []
    lossyRoundTrip = false

    // ── ONLYOFFICE Suite (3-in-1: Word + Excel + PowerPoint) ────────────────
    if (engineId === 'onlyoffice') {
      const upgradeExt = onlyOfficePreferredSaveExt(family, ext)
      if (upgradeExt) {
        preferredSaveExt = upgradeExt
      }
      if (isUntitledOrEmpty) {
        releaseActiveBlob()
        const blankExt = ext === 'rtf' ? 'rtf' : defaultExtForFamily(family)
        return {
          file: {
            name,
            ext: blankExt,
            size: 0,
            readOnly: false,
            ...(preferredSaveExt ? { preferredSaveExt } : {})
          },
          payload: { format: 'bytes', ext: blankExt, buffer: new ArrayBuffer(0) },
          runAsyncFidelity: false
        }
      }
      const { size, payload } = await buildBlobOrBytesPayload(ext, engineId, overrideBytes, overrideText)
      return {
        file: {
          name,
          ext,
          size,
          readOnly: false,
          ...(preferredSaveExt ? { preferredSaveExt } : {})
        },
        payload,
        runAsyncFidelity: !ctx.doc.untitled
      }
    }

    // ── Univer Sheets ───────────────────────────────────────────────────────
    if (family === 'workbook') {
      if (isUntitledOrEmpty) {
        return {
          file: { name, ext: 'xlsx', size: 0, readOnly: false },
          payload: { format: 'univer-json', ext: 'xlsx', workbook: buildEmptyUniverWorkbook(name) },
          runAsyncFidelity: false
        }
      }
      const loaded = await api.office.loadUniver(ctx.doc.path)
      fidelityWarnings = loaded.warnings.map((text) => ({ kind: 'raw', text }))
      if (loaded.isLegacyFormat) {
        preferredSaveExt = 'xlsx'
      }
      if (loaded.hasPivots) {
        lossyRoundTrip = true
      }
      currentMeta = { sheetNames: loaded.sheetNames, warnings: loaded.warnings }
      return {
        file: {
          name,
          ext,
          size: ctx.doc.size ?? ctx.doc.bytes?.byteLength ?? 0,
          readOnly: loaded.readOnlyFallback,
          ...(preferredSaveExt ? { preferredSaveExt } : {})
        },
        payload: { format: 'univer-json', ext, workbook: loaded.workbook },
        runAsyncFidelity: !ctx.doc.untitled
      }
    }

    // ── Umo Editor ──────────────────────────────────────────────────────────
    if (family === 'document') {
      const stem = name.replace(/\.[^.]+$/, '')
      if (ext === 'rtf' || ctx.doc.kind === 'text') {
        const rtfText = overrideText ?? ctx.doc.text ?? ''
        if (precomputedFidelity) applyFidelityReport(precomputedFidelity, engineId)
        return {
          file: {
            name,
            ext: 'rtf',
            size: rtfText.length,
            readOnly: false,
            ...(preferredSaveExt ? { preferredSaveExt } : {})
          },
          // Pass raw RTF verbatim so Umo Editor's native RTF 1.9 parser handles formatting, tables & images.
          payload: { format: 'html', ext: 'rtf', html: rtfText, title: stem },
          runAsyncFidelity: !precomputedFidelity && !ctx.doc.untitled
        }
      }
      if (isUntitledOrEmpty) {
        return {
          file: { name, ext: 'docx', size: 0, readOnly: false },
          payload: { format: 'html', ext: 'docx', html: '<p></p>', title: stem },
          runAsyncFidelity: false
        }
      }
      if (ext === 'doc') {
        const legacy = await api.office.parseLegacyDoc(ctx.doc.path)
        preferredSaveExt = 'docx'
        lossyRoundTrip = true
        fidelityWarnings = legacy.warnings.length
          ? legacy.warnings.map((text) => ({ kind: 'raw', text }))
          : [{ kind: 'key', key: 'modes.office.warningLegacyDoc' }]
        return {
          file: { name, ext: 'doc', size: ctx.doc.size ?? 0, readOnly: false, preferredSaveExt: 'docx' },
          payload: { format: 'html', ext: 'doc', html: legacyDocToHtml(legacy), title: stem },
          runAsyncFidelity: false
        }
      }

      if (precomputedFidelity) {
        applyFidelityReport(precomputedFidelity, engineId)
      } else if (ext === 'odt' || ext === 'docm' || ext === 'dotx' || ext === 'dotm') {
        preferredSaveExt = 'docx'
      }

      let bytes = overrideBytes ?? null
      if (!bytes && !ctx.doc.untitled) {
        try {
          const clean = await api.office.readCleanBytes(ctx.doc.path, isHideWatermarksEffective())
          if (clean.watermarksStripped > 0) {
            detectedWatermarks = Math.max(detectedWatermarks, clean.watermarksStripped)
          }
          bytes = clean.bytes
        } catch {
          bytes = ctx.doc.bytes ?? new Uint8Array(0)
        }
      }
      const resolvedBytes = bytes ?? ctx.doc.bytes ?? new Uint8Array(0)
      const buf = resolvedBytes.slice().buffer
      return {
        file: {
          name,
          ext,
          size: resolvedBytes.byteLength,
          readOnly: false,
          ...(preferredSaveExt ? { preferredSaveExt } : {})
        },
        payload: { format: 'bytes', ext, buffer: buf },
        runAsyncFidelity: !precomputedFidelity && !ctx.doc.untitled
      }
    }

    // ── PPTist ──────────────────────────────────────────────────────────────
    if (isUntitledOrEmpty) {
      return {
        file: { name, ext: 'pptx', size: 0, readOnly: false },
        payload: { format: 'bytes', ext: 'pptx', buffer: new ArrayBuffer(0) },
        runAsyncFidelity: false
      }
    }
    if (ext === 'ppt' || ext === 'odp') {
      const legacy = await api.office.parseLegacyPpt(ctx.doc.path)
      preferredSaveExt = 'pptx'
      lossyRoundTrip = true
      fidelityWarnings = legacy.warnings.length
        ? legacy.warnings.map((text) => ({ kind: 'raw', text }))
        : [
            {
              kind: 'key',
              key: ext === 'odp' ? 'modes.office.warningLegacyOdp' : 'modes.office.warningLegacyPpt'
            }
          ]
      return {
        file: { name, ext, size: ctx.doc.size ?? 0, readOnly: false, preferredSaveExt: 'pptx' },
        payload: { format: 'legacy-slides', ext, payload: legacy },
        runAsyncFidelity: false
      }
    }

    if (ext === 'pptm' || ext === 'ppsx' || ext === 'potx') {
      preferredSaveExt = 'pptx'
    }
    const { size, payload } = await buildBlobOrBytesPayload(ext, engineId, overrideBytes, overrideText)
    return {
      file: {
        name,
        ext,
        size,
        readOnly: false,
        ...(preferredSaveExt ? { preferredSaveExt } : {})
      },
      payload,
      runAsyncFidelity: !ctx.doc.untitled
    }
  }

  function applyLoadedMeta(meta?: OfficeDocumentMeta): void {
    if (!meta) return
    currentMeta = meta
    if (meta.warnings?.length) {
      for (const w of meta.warnings) {
        addRawWarning(w)
      }
    }
  }

  function handleGuestMessage(ev: MessageEvent): void {
    if (!iframeEl || ev.source !== iframeEl.contentWindow) return
    if (!endpoint || ev.origin !== endpoint.origin) return
    if (!isValidGuestMessage(ev.data, sessionId)) return

    const msg: OfficeGuestMessage = ev.data
    switch (msg.type) {
      case 'ready': {
        readyReceived = true
        engineVersion = msg.engineVersion
        engineCaps = msg.capabilities
        if (readyResolver) {
          const fn = readyResolver
          readyResolver = null
          fn()
        }
        renderChromeSlots()
        break
      }
      case 'load-progress': {
        const pending = pendingRpcs.get(msg.reqId)
        if (pending) {
          window.clearTimeout(pending.timer)
          armRpcTimer(msg.reqId, pending)
        }
        updateLoadingProgress(msg.stage, msg.percent)
        break
      }
      case 'loaded': {
        const pending = pendingRpcs.get(msg.reqId)
        if (pending) {
          window.clearTimeout(pending.timer)
          pendingRpcs.delete(msg.reqId)
          if (msg.ok) {
            loadedOk = true
            timedOutLoadReqId = null
            applyLoadedMeta(msg.meta)
            pending.resolve(msg.meta ?? null)
          } else {
            pending.reject(new Error(msg.error || t('modes.office.error.loadFailed')))
          }
        } else if (msg.ok && (msg.reqId === timedOutLoadReqId || !loadedOk)) {
          // Late-loaded recovery: guest finished loading after watchdog expired — dismiss error card cleanly!
          loadedOk = true
          timedOutLoadReqId = null
          applyLoadedMeta(msg.meta)
          hideLoading()
        }
        renderBanner()
        renderChromeSlots()
        break
      }
      case 'dirty': {
        if (!loadedOk) break
        isDirty = Boolean(msg.dirty)
        ctx.onDirtyChange(isDirty)
        break
      }
      case 'save-result': {
        const pending = pendingRpcs.get(msg.reqId)
        if (pending) {
          window.clearTimeout(pending.timer)
          pendingRpcs.delete(msg.reqId)
          if (msg.ok) pending.resolve(msg.payload)
          else pending.reject(new Error(msg.error || t('modes.office.error.exportFailed')))
        }
        break
      }
      case 'selection': {
        currentSelection = msg.selection
        renderChromeSlots()
        ctx.onSelectionChange()
        break
      }
      case 'view-state': {
        latestViewState = msg.state
        break
      }
      case 'shortcut': {
        if (!isBridgedHostChord(msg.chord)) break
        if (msg.chord === 'Mod+S') {
          void ctx.requestSave()
        } else if (msg.chord === 'Mod+Shift+S') {
          void ctx.requestSave({ saveAs: true })
        } else if (msg.chord === 'Mod+L') {
          ctx.sendSelection?.()
        } else if (iframeEl) {
          // Ensure document.activeElement points inside #editor so main.ts focusScope() routes to editor (never terminal).
          if (!hasOpenHostOverlay() && document.activeElement !== iframeEl) {
            iframeEl.focus({ preventScroll: true })
          }
          dispatchSyntheticChord(iframeEl, msg.chord)
        }
        break
      }
      case 'focus': {
        if (iframeEl && !hasOpenHostOverlay() && document.activeElement !== iframeEl) {
          iframeEl.focus({ preventScroll: true })
        }
        break
      }
      case 'notify': {
        ctx.notify(msg.message, msg.level)
        break
      }
      case 'open-external': {
        if (msg.url) ctx.openExternal(msg.url)
        break
      }
      case 'request-export': {
        const outBytes = new Uint8Array(msg.buffer)
        const cleanExt = msg.ext.replace(/^\./, '').toLowerCase()
        const filters = cleanExt
          ? [{ name: cleanExt.toUpperCase(), extensions: [cleanExt] }]
          : undefined
        void ctx.exportBytes(msg.suggestedName, outBytes, filters)
        break
      }
      case 'disposed': {
        const pending = pendingRpcs.get(msg.reqId)
        if (pending) {
          window.clearTimeout(pending.timer)
          pendingRpcs.delete(msg.reqId)
          pending.resolve(undefined)
        }
        break
      }
    }
  }

  function attachMessageListener(): void {
    if (messageListenerAttached) return
    window.addEventListener('message', handleGuestMessage)
    messageListenerAttached = true
  }

  function detachMessageListener(): void {
    if (!messageListenerAttached) return
    window.removeEventListener('message', handleGuestMessage)
    messageListenerAttached = false
  }

  async function teardownIframe(): Promise<void> {
    const oldIframe = iframeEl
    const oldEndpoint = endpoint
    const oldSession = sessionId

    if (oldIframe?.contentWindow && oldEndpoint && readyReceived) {
      try {
        await sendRpc<void>(
          (reqId) => ({
            msg: {
              protocol: OFFICE_BRIDGE_PROTOCOL,
              v: OFFICE_BRIDGE_VERSION,
              sessionId: oldSession,
              type: 'dispose',
              reqId
            }
          }),
          DISPOSE_TIMEOUT_MS
        )
      } catch {
        // Proceed with cleanup even if guest timed out.
      }
    }

    rejectAllPending(t('modes.office.error.editorClosed'))
    detachMessageListener()
    releaseActiveBlob()
    readyReceived = false
    loadedOk = false
    timedOutLoadReqId = null
    readyResolver = null
    endpoint = null
    sessionId = ''
    iframeEl = null

    if (oldIframe) {
      try {
        oldIframe.src = 'about:blank'
      } catch {
        // ignore
      }
      oldIframe.remove()
    }
  }

  function teardownFallback(): void {
    fallbackCtrl?.dispose()
    fallbackCtrl = null
  }

  async function mountInstalledIframe(
    epoch: number,
    packId: OfficePackId,
    precomputedFidelity?: OfficeFidelityReport | null
  ): Promise<void> {
    if (!rootEl || disposed || epoch !== mountEpoch) return
    teardownFallback()
    activePackId = packId
    const curMeta = activeMeta()
    isPackActive = true
    fidelityDismissed = false
    engineVersion = ''
    engineCaps = null

    bannerEl = h('div', 'off-banner')
    bannerEl.hidden = true
    iframeWrapEl = h('div', 'off-iframe-wrap')
    loadingEl = h('div', 'off-loading')
    iframeWrapEl.append(loadingEl)
    rootEl.replaceChildren(bannerEl, iframeWrapEl)
    lastProgressStage = null
    showLoading(t('modes.office.loadingEngine', { engine: curMeta.displayName }))
    renderChromeSlots()

    try {
      const ep = await api.office.packEntryUrl(packId)
      if (disposed || epoch !== mountEpoch || !iframeWrapEl) return
      endpoint = ep
      sessionId = createOfficeSessionId()
      readyReceived = false
      loadedOk = false
      timedOutLoadReqId = null

      const readyPromise = new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          readyResolver = null
          reject(
            new Error(
              t('modes.office.error.readyTimeout', {
                engine: curMeta.displayName,
                seconds: String(READY_TIMEOUT_MS / 1000)
              })
            )
          )
        }, READY_TIMEOUT_MS)
        readyResolver = () => {
          window.clearTimeout(timer)
          resolve()
        }
      })

      attachMessageListener()

      const iframe = document.createElement('iframe')
      iframe.className = 'off-iframe'
      iframe.tabIndex = 0
      iframe.setAttribute('allow', 'fullscreen; clipboard-read; clipboard-write')
      iframe.setAttribute(
        'title',
        t('modes.office.iframeTitle', { engine: curMeta.displayName, name: fileName() })
      )
      const hostOrigin =
        typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'null'
      iframe.src = buildOfficeIframeUrl(ep.url, hostOrigin, sessionId)
      iframeEl = iframe
      iframeWrapEl.prepend(iframe)

      const [{ file, payload, runAsyncFidelity }] = await Promise.all([
        buildLoadPayload(undefined, undefined, precomputedFidelity),
        readyPromise
      ])
      if (disposed || epoch !== mountEpoch) return

      if (runAsyncFidelity) {
        fetchFidelityAsync(epoch, curMeta.engineId)
      }

      const transfer = extractTransferables(payload)
      const activeUiLocale = uiLocale()
      const locale = activeUiLocale === 'en' ? 'en-US' : activeUiLocale
      await sendRpc<OfficeDocumentMeta | null>(
        (reqId) => ({
          msg: {
            protocol: OFFICE_BRIDGE_PROTOCOL,
            v: OFFICE_BRIDGE_VERSION,
            sessionId,
            type: 'init',
            reqId,
            file,
            payload,
            theme: readHostThemePayload(dark, settings),
            locale,
            ...(latestViewState !== undefined ? { viewState: latestViewState } : {})
          },
          transfer
        }),
        computeOfficeRpcTimeoutMs(file.size)
      )

      if (disposed || epoch !== mountEpoch) return
      hideLoading()
      renderBanner()
      renderChromeSlots()
    } catch (err) {
      if (disposed || epoch !== mountEpoch) return
      showLoadError(err instanceof Error ? err.message : String(err))
    }
  }

  function mountFallbackView(
    familyStatus: PackStatus | null,
    suiteStatus: PackStatus | null,
    complexGuard?: OfficeComplexGuardOptions | null
  ): void {
    if (!rootEl || disposed) return
    isPackActive = false
    bannerEl = null
    iframeWrapEl = null
    loadingEl = null
    loadingMsgEl = null
    currentSelection = null
    currentMeta = null
    fidelityWarnings = []
    preferredSaveExt = null

    teardownFallback()
    fallbackCtrl = createOfficeFallbackView({
      ctx,
      meta: familyMeta,
      suiteMeta: ONLYOFFICE_SUITE_META,
      packStatus: familyStatus,
      suiteStatus,
      complexGuard,
      hideWatermarks: () => isHideWatermarksEffective(),
      onWatermarksDetected: (count) => {
        if (count > 0 && count > detectedWatermarks) {
          detectedWatermarks = count
          renderChromeSlots()
        }
      },
      onInstalled: (installedPackId) => {
        preferredPackId = installedPackId
        void bootActiveView()
      }
    })
    fallbackCtrl.mount(rootEl)
    if (!ctx.doc.untitled && detectedWatermarks === 0) {
      const fbEpoch = mountEpoch
      void api.office
        .inspectFidelity(ctx.doc.path)
        .then((report) => {
          if (disposed || fbEpoch !== mountEpoch) return
          if (typeof report.watermarkCount === 'number' && report.watermarkCount > 0) {
            detectedWatermarks = Math.max(detectedWatermarks, report.watermarkCount)
            renderChromeSlots()
          }
        })
        .catch(() => {})
    }
    renderChromeSlots()
  }

  async function bootActiveView(): Promise<void> {
    if (!mounted || !rootEl || disposed) return
    const epoch = ++mountEpoch

    await teardownIframe()
    if (disposed || epoch !== mountEpoch) return

    let all: PackStatus[] = []
    try {
      all = await api.packs.list()
    } catch {
      all = []
    }
    if (disposed || epoch !== mountEpoch) return

    const suiteStatus = all.find((p) => p.manifest.id === OFFICE_SUITE_PACK_ID) ?? null
    const familyStatus = all.find((p) => p.manifest.id === familyMeta.packId) ?? null
    const healthyPackIds: string[] = []
    if (suiteStatus?.installed && suiteStatus.healthy) healthyPackIds.push(OFFICE_SUITE_PACK_ID)
    if (familyStatus?.installed && familyStatus.healthy) healthyPackIds.push(familyMeta.packId)

    // Pre-check fidelity ONLY when Umo would be chosen for a non-untitled OOXML Word file and user hasn't forced Umo.
    let preFidelity: OfficeFidelityReport | null = null
    const ext = currentExt()
    const wouldUseUmo =
      family === 'document' &&
      isStyledDocxPreviewExt(ext) &&
      !ctx.doc.untitled &&
      !allowComplexUmo &&
      healthyPackIds.includes('office-umo-editor') &&
      (!healthyPackIds.includes(OFFICE_SUITE_PACK_ID) || preferredPackId === 'office-umo-editor')

    if (wouldUseUmo) {
      preFidelity = await api.office.inspectFidelity(ctx.doc.path).catch(() => null)
      if (disposed || epoch !== mountEpoch) return
      if (typeof preFidelity?.watermarkCount === 'number' && preFidelity.watermarkCount > 0) {
        detectedWatermarks = Math.max(detectedWatermarks, preFidelity.watermarkCount)
      }
    }

    const decision = selectOfficeEngine({
      family,
      ext,
      healthyPackIds,
      preferredPackId,
      allowComplexUmo,
      fidelity: preFidelity
    })
    availablePackIds = decision.availablePackIds

    if (decision.kind === 'engine') {
      await mountInstalledIframe(epoch, decision.packId, preFidelity)
    } else if (decision.kind === 'complex-docx-guard') {
      mountFallbackView(familyStatus, suiteStatus, {
        statsSummary: decision.statsSummary,
        onForceOpenUmo: () => {
          allowComplexUmo = true
          preferredPackId = 'office-umo-editor'
          void bootActiveView()
        }
      })
    } else {
      mountFallbackView(familyStatus, suiteStatus, null)
    }
  }

  async function recheckPackState(): Promise<void> {
    if (!mounted || disposed) return
    let all: PackStatus[] = []
    try {
      all = await api.packs.list()
    } catch {
      return
    }
    if (disposed || !mounted) return

    const suiteHealthy = Boolean(all.find((p) => p.manifest.id === OFFICE_SUITE_PACK_ID && p.installed && p.healthy))
    const familyHealthy = Boolean(all.find((p) => p.manifest.id === familyMeta.packId && p.installed && p.healthy))
    const nextAvail: OfficePackId[] = []
    if (suiteHealthy) nextAvail.push(OFFICE_SUITE_PACK_ID)
    if (familyHealthy) nextAvail.push(familyMeta.packId)

    const prevAvailKey = availablePackIds.join(',')
    const nextAvailKey = nextAvail.join(',')
    availablePackIds = nextAvail

    if (!isPackActive) {
      // Hot-upgrade out of fallback or complex-docx-guard when a compatible pack becomes available.
      if (nextAvail.length > 0 && (nextAvailKey !== prevAvailKey || suiteHealthy)) {
        if (suiteHealthy) preferredPackId = OFFICE_SUITE_PACK_ID
        await bootActiveView()
      }
      return
    }

    const activeStillHealthy = nextAvail.includes(activePackId)
    if (!activeStillHealthy) {
      if (isDirty) {
        ctx.notify(
          t('modes.office.uninstalledWhileDirty', { engine: activeMeta().displayName }),
          'warn'
        )
      }
      if (preferredPackId === activePackId) preferredPackId = null
      await bootActiveView()
    } else if (prevAvailKey !== nextAvailKey) {
      // A sibling engine was installed/uninstalled; refresh the toolbar engine switcher without disrupting edits.
      renderChromeSlots()
    }
  }

  async function requestGuestSave(targetExt: string, saveAs = false): Promise<OfficeSavePayload> {
    if (!isPackActive || !iframeEl || !loadedOk) {
      throw new Error(t('modes.office.error.notActiveSave', { engine: activeMeta().displayName }))
    }
    return await sendRpc<OfficeSavePayload>(
      (reqId) => ({
        msg: {
          protocol: OFFICE_BRIDGE_PROTOCOL,
          v: OFFICE_BRIDGE_VERSION,
          sessionId,
          type: 'request-save',
          reqId,
          targetExt,
          saveAs
        }
      }),
      computeOfficeRpcTimeoutMs(fileSizeBytes())
    )
  }

  async function saveToPath(
    targetPath: string,
    targetExt: string
  ): Promise<{ mtime: number; size: number; bytes?: Uint8Array; sig?: string } | null> {
    // Only Univer Sheets saves via Rust surgical `office_save_univer`; ONLYOFFICE exports full binary bytes via `serializeBytes`.
    if (family !== 'workbook' || activePackId !== 'office-univer-sheets') return null
    const cleanExt = targetExt.replace(/^\./, '').toLowerCase()
    if (cleanExt !== 'xlsx' && cleanExt !== 'xlsm') return null

    const saved = await requestGuestSave(cleanExt, targetPath !== ctx.doc.path)
    if (saved.format !== 'univer-json') return null

    const origExt = extensionOf(ctx.doc.path)
    const originalPath =
      !ctx.doc.untitled && (origExt === 'xlsx' || origExt === 'xlsm') ? ctx.doc.path : null
    const res = await api.office.saveUniver(
      targetPath,
      originalPath,
      JSON.stringify(saved.workbook)
    )
    let bytes: Uint8Array | undefined
    if (!res.sig) {
      try {
        bytes = await api.fs.readBytes(targetPath)
      } catch {
        // Optional echo-suppression signature read; ignore if transient
      }
    }
    return { mtime: res.mtime, size: res.size, bytes, ...(res.sig ? { sig: res.sig } : {}) }
  }

  async function serializeBytes(targetExt?: string): Promise<Uint8Array> {
    const rawExt = targetExt || preferredSaveExt || currentExt()
    const engineId = activeMeta().engineId
    const check = validateOfficeSaveExtension(family, rawExt, engineId)
    if (!check.ok) {
      throw new Error(check.error)
    }
    const cleanExt = check.ext
    const saved = await requestGuestSave(cleanExt, cleanExt !== currentExt())
    if (saved.format === 'bytes') {
      return new Uint8Array(saved.buffer)
    }
    if (saved.format === 'html') {
      const text = cleanExt === 'md' && saved.markdown ? saved.markdown : saved.html
      return new TextEncoder().encode(text)
    }
    if (saved.format === 'univer-json') {
      if (cleanExt !== 'csv' && cleanExt !== 'tsv' && cleanExt !== 'psv' && cleanExt !== 'tab') {
        throw new Error(t('modes.office.error.univerUnsupportedFormat', { ext: cleanExt }))
      }
      const delim = cleanExt === 'tsv' || cleanExt === 'tab' ? '\t' : cleanExt === 'psv' ? '|' : ','
      return new TextEncoder().encode(univerSnapshotToCsv(saved.workbook, delim))
    }
    throw new Error(t('modes.office.error.unsupportedSaveFormat', { ext: cleanExt }))
  }

  async function reloadIntoGuest(bytes?: Uint8Array | null, text?: string | null, flash = true): Promise<void> {
    if (!isPackActive) {
      await fallbackCtrl?.refreshPreview()
      return
    }
    if (!iframeEl || !loadedOk) return
    try {
      const epoch = mountEpoch
      const { file, payload, runAsyncFidelity } = await buildLoadPayload(bytes, text)
      if (disposed || epoch !== mountEpoch) return
      if (runAsyncFidelity) {
        fetchFidelityAsync(epoch, activeMeta().engineId)
      }
      const transfer = extractTransferables(payload)
      await sendRpc<OfficeDocumentMeta | null>(
        (reqId) => ({
          msg: {
            protocol: OFFICE_BRIDGE_PROTOCOL,
            v: OFFICE_BRIDGE_VERSION,
            sessionId,
            type: 'reload',
            reqId,
            file,
            payload,
            flash
          },
          transfer
        }),
        computeOfficeRpcTimeoutMs(file.size)
      )
      isDirty = false
      ctx.onDirtyChange(false)
      renderBanner()
      renderChromeSlots()
    } catch (err) {
      ctx.notify(
        t('modes.office.error.reloadFailed', {
          name: fileName(),
          error: err instanceof Error ? err.message : String(err)
        }),
        'error'
      )
    }
  }

  const instance: EditorModeInstance = {
    modeId: family,
    keepAlive: true,
    get readOnly(): boolean {
      return !isPackActive
    },
    mount(host, nextSlots) {
      hostEl = host
      slots = nextSlots
      mounted = true
      rootEl = h('div', 'off-root')
      host.replaceChildren(rootEl)

      if (!unsubPacks) {
        unsubPacks = api.packs.onChanged(() => void recheckPackState())
      }
      void bootActiveView()
    },
    deactivate() {
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots.status.replaceChildren()
        slots = null
      }
    },
    reactivate(nextSlots) {
      slots = nextSlots
      const nextDark = ctx.isDark()
      const nextSettings = ctx.settings()
      const themeChanged =
        nextDark !== dark ||
        nextSettings.fontFamily !== settings.fontFamily ||
        nextSettings.fontSize !== settings.fontSize ||
        nextSettings.hideOfficeWatermarks !== settings.hideOfficeWatermarks
      if (themeChanged) {
        this.configure(nextSettings, nextDark)
      }
      renderBanner()
      renderChromeSlots()
    },
    unmount() {
      mounted = false
      mountEpoch++
      void teardownIframe()
      teardownFallback()
      rootEl?.remove()
      rootEl = null
      bannerEl = null
      iframeWrapEl = null
      loadingEl = null
      hostEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots.status.replaceChildren()
        slots = null
      }
    },
    stashState(): StashedOfficeState {
      return {
        viewState: latestViewState,
        selection: currentSelection,
        meta: currentMeta
      }
    },
    restoreState(state: unknown) {
      if (!state || typeof state !== 'object') return
      const s = state as Partial<StashedOfficeState>
      if (s.viewState !== undefined) latestViewState = s.viewState
      if (s.selection !== undefined) currentSelection = s.selection ?? null
      if (s.meta !== undefined) currentMeta = s.meta ?? null
    },
    getText() {
      return ctx.doc.text ?? ''
    },
    applyExternalChange(text, opts) {
      ctx.doc.text = text
      ctx.doc.savedText = text
      void reloadIntoGuest(null, text, opts?.flash ?? true)
    },
    async applyExternalBytes(bytes, opts) {
      ctx.doc.bytes = bytes
      await reloadIntoGuest(bytes, null, opts?.flash ?? true)
    },
    markSaved() {
      isDirty = false
      // Reconcile legacy/upgrade state after Save As to a modern native format.
      if (isNativeModernOfficeExt(family, currentExt(), activeMeta().engineId)) {
        preferredSaveExt = null
        lossyRoundTrip = false
        fidelityWarnings = []
        fidelityDismissed = false
      }
      if (isPackActive && iframeEl && loadedOk) {
        postToGuest({
          protocol: OFFICE_BRIDGE_PROTOCOL,
          v: OFFICE_BRIDGE_VERSION,
          sessionId,
          type: 'mark-saved'
        })
      }
      renderBanner()
      renderChromeSlots()
    },
    saveToPath,
    serializeBytes,
    preferredSaveExtension() {
      return preferredSaveExt
    },
    saveFilters() {
      return officeSaveFilters(family, activeMeta().engineId)
    },
    getAgentReference(relPath) {
      const quoted = relPath.includes(' ') ? `"${relPath}"` : relPath
      if (currentSelection?.anchor) {
        return `@${quoted}#${currentSelection.anchor}`
      }
      return `@${quoted}`
    },
    focus() {
      if (isPackActive && iframeEl) {
        iframeEl.focus()
        if (loadedOk) {
          postToGuest({
            protocol: OFFICE_BRIDGE_PROTOCOL,
            v: OFFICE_BRIDGE_VERSION,
            sessionId,
            type: 'focus'
          })
        }
      } else {
        hostEl?.focus()
      }
    },
    goto(line, col) {
      if (isPackActive && iframeEl && loadedOk) {
        postToGuest({
          protocol: OFFICE_BRIDGE_PROTOCOL,
          v: OFFICE_BRIDGE_VERSION,
          sessionId,
          type: 'command',
          commandId: 'goto',
          args: { line, col }
        })
      }
    },
    getSelectionRange(): SelectionRangeInfo | null {
      if (!currentSelection) return null
      return {
        startLine: currentSelection.startLine ?? 1,
        endLine: currentSelection.endLine ?? currentSelection.startLine ?? 1,
        startCol: 1,
        endCol: Math.max(1, currentSelection.text.length + 1),
        text: currentSelection.text,
        isEmpty: currentSelection.text.length === 0
      }
    },
    getCommands(): ModeCommand[] {
      const cmds: ModeCommand[] = []
      const curMeta = activeMeta()
      if (isPackActive && loadedOk) {
        cmds.push({
          id: `office.${family}.find`,
          label: t('modes.office.cmd.find', { engine: curMeta.displayName }),
          category: curMeta.displayName,
          shortcut: 'Mod+F',
          run: () =>
            postToGuest({
              protocol: OFFICE_BRIDGE_PROTOCOL,
              v: OFFICE_BRIDGE_VERSION,
              sessionId,
              type: 'command',
              commandId: 'find'
            })
        })
        if (engineCaps?.canPresent) {
          cmds.push({
            id: `office.${family}.present`,
            label: t('modes.office.cmd.present', { engine: curMeta.displayName }),
            category: curMeta.displayName,
            shortcut: 'F5',
            run: () =>
              postToGuest({
                protocol: OFFICE_BRIDGE_PROTOCOL,
                v: OFFICE_BRIDGE_VERSION,
                sessionId,
                type: 'command',
                commandId: 'present'
              })
          })
        }
        if (engineCaps?.canExportPdf) {
          cmds.push({
            id: `office.${family}.print`,
            label: t('modes.office.cmd.print', { engine: curMeta.displayName }),
            category: curMeta.displayName,
            run: () =>
              postToGuest({
                protocol: OFFICE_BRIDGE_PROTOCOL,
                v: OFFICE_BRIDGE_VERSION,
                sessionId,
                type: 'command',
                commandId: 'print'
              })
          })
        }
        for (const pid of availablePackIds) {
          if (pid === activePackId) continue
          const other = getOfficePackMeta(pid, family)
          cmds.push({
            id: `office.${family}.switch.${pid}`,
            label: t('modes.office.cmd.switchEngine', { engine: other.displayName }),
            category: t('modes.office.category.office'),
            run: () => void switchActiveEngine(pid)
          })
        }
      } else {
        cmds.push({
          id: `office.${family}.install`,
          label: t('modes.office.cmd.manageExtensions'),
          category: t('modes.office.category.extensions'),
          run: () =>
            window.dispatchEvent(
              new CustomEvent('byndery:open-settings', { detail: { page: `pack:${OFFICE_SUITE_PACK_ID}` } })
            )
        })
      }
      if (detectedWatermarks > 0 && !ctx.doc.untitled) {
        const hidden = isHideWatermarksEffective()
        cmds.push({
          id: `office.${family}.toggleWatermark`,
          label: hidden
            ? t('modes.office.cmd.showWatermarks')
            : t('modes.office.cmd.hideWatermarks'),
          category: t('modes.office.category.office'),
          run: () => void toggleWatermarkVisibility()
        })
      }
      if (!ctx.doc.untitled) {
        cmds.push({
          id: `office.${family}.openDesktop`,
          label: t('modes.office.cmd.openDesktop'),
          category: t('modes.office.category.file'),
          run: () => api.fs.openExternal(ctx.doc.path)
        })
      }
      return cmds
    },
    refreshLocale() {
      if (disposed || !mounted) return
      const curMeta = activeMeta()
      if (iframeEl) {
        iframeEl.setAttribute(
          'title',
          t('modes.office.iframeTitle', { engine: curMeta.displayName, name: fileName() })
        )
      }
      if (isPackActive) {
        renderBanner()
        if (loadingEl && !loadingEl.hidden) {
          if (lastLoadErrorMsg !== null) {
            showLoadError(lastLoadErrorMsg)
          } else if (lastProgressStage) {
            updateLoadingProgress(lastProgressStage.stage, lastProgressStage.percent)
          } else if (!loadedOk) {
            showLoading(t('modes.office.loadingEngine', { engine: curMeta.displayName }))
          }
        }
      } else {
        fallbackCtrl?.refreshLocale()
      }
      renderChromeSlots()
      ctx.onCommandsChange()
    },
    configure(nextSettings, nextDark) {
      settings = { ...nextSettings }
      dark = nextDark
      if (isPackActive && iframeEl && loadedOk) {
        postToGuest({
          protocol: OFFICE_BRIDGE_PROTOCOL,
          v: OFFICE_BRIDGE_VERSION,
          sessionId,
          type: 'theme',
          theme: readHostThemePayload(dark, settings)
        })
      }
      const desiredHideWm = isHideWatermarksEffective()
      if (desiredHideWm !== loadedWithWatermarksHidden && detectedWatermarks > 0 && !isDirty) {
        loadedWithWatermarksHidden = desiredHideWm
        renderChromeSlots()
        void reloadIntoGuest(undefined, undefined, false)
      }
    },
    handleAction(actionId) {
      if (!isPackActive || !iframeEl || !loadedOk) return false
      if (actionId === 'editor.find') {
        postToGuest({
          protocol: OFFICE_BRIDGE_PROTOCOL,
          v: OFFICE_BRIDGE_VERSION,
          sessionId,
          type: 'command',
          commandId: 'find'
        })
        return true
      }
      return false
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsubPacks?.()
      unsubPacks = null
      this.unmount()
    }
  }

  return instance
}
