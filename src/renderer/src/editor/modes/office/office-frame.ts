// Thin Core Office Mode Host (`office-frame.ts`) powering all 3 optional MS Office
// extensions (Univer Sheets, Umo Editor, PPTist) via Byndery's loopback HTTP server
// and typed `BynderyOfficeBridge` (`postMessage` v1) protocol.

import type { OfficeFidelityReport, OfficePackEndpoint } from '../../../../../shared/api.ts'
import {
  OFFICE_BRIDGE_PROTOCOL,
  OFFICE_BRIDGE_VERSION,
  buildOfficeIframeUrl,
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
  buildEmptyUniverWorkbook,
  isNativeModernOfficeExt,
  legacyDocToHtml,
  rtfToSimpleHtml,
  univerSnapshotToCsv,
  validateOfficeSaveExtension
} from './converters.ts'
import {
  createOfficeFallbackView,
  type OfficeFallbackController,
  type OfficePackMeta
} from './office-fallback.ts'
import './office.css'

export { legacyDocToHtml, rtfToSimpleHtml }

export const OFFICE_PACK_META: Record<'workbook' | 'document' | 'presentation', OfficePackMeta> = {
  workbook: {
    packId: 'office-univer-sheets',
    family: 'workbook',
    engineId: 'univer-sheets',
    displayName: 'Univer Sheets',
    shortLabel: 'Excel workbook',
    license: 'Apache-2.0',
    copyleft: false,
    icon: 'fileSheet',
    summary:
      'Optional offline spreadsheet editor with 400+ Excel formulas, filtering, conditional formatting, and surgical .xlsx/.xlsm round-trip saving.'
  },
  document: {
    packId: 'office-umo-editor',
    family: 'document',
    engineId: 'umo-editor',
    displayName: 'Umo Editor',
    shortLabel: 'Word document',
    license: 'MIT',
    copyleft: false,
    icon: 'fileDoc',
    summary:
      'Optional offline paginated Word document studio with ribbon toolbar, tables, headers/footers, and .docx import/export.'
  },
  presentation: {
    packId: 'office-pptist',
    family: 'presentation',
    engineId: 'pptist',
    displayName: 'PPTist',
    shortLabel: 'PowerPoint deck',
    license: 'AGPL-3.0-only',
    copyleft: true,
    licenseNotice:
      'PPTist is licensed under GNU AGPL-3.0-only. It installs as an optional standalone web extension in your local data directory; full license text and upstream source notice are included inside the pack.',
    icon: 'fileSlide',
    summary:
      'Optional offline PowerPoint presentation studio with vector shapes, charts, tables, themes, and fullscreen Presenter mode.'
  }
}

const RPC_TIMEOUT_MS = 30_000
const DISPOSE_TIMEOUT_MS = 300

interface PendingRpc<T> {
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
  const meta = OFFICE_PACK_META[family]
  let settings: EditorSettings = { ...ctx.settings() }
  let dark = ctx.isDark()
  let disposed = false

  // Runtime state
  let mounted = false
  let isPackActive = false
  let isDirty = Boolean(ctx.doc.untitled)
  let preferredSaveExt: string | null = null
  let fidelityWarnings: string[] = []
  let fidelityDismissed = false
  let lossyRoundTrip = false
  let currentSelection: OfficeSelectionInfo | null = null
  let currentMeta: OfficeDocumentMeta | null = null
  let engineCaps: OfficeEngineCapabilities | null = null
  let engineVersion = ''
  let latestViewState: unknown = undefined

  // DOM & iframe bridge state
  let hostEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let bannerEl: HTMLDivElement | null = null
  let iframeWrapEl: HTMLDivElement | null = null
  let iframeEl: HTMLIFrameElement | null = null
  let loadingEl: HTMLDivElement | null = null
  let fallbackCtrl: OfficeFallbackController | null = null

  let endpoint: OfficePackEndpoint | null = null
  let sessionId = ''
  let reqSeq = 1
  let mountEpoch = 0
  let readyReceived = false
  let loadedOk = false
  let readyResolver: (() => void) | null = null
  const pendingRpcs = new Map<string, PendingRpc<unknown>>()
  let unsubPacks: (() => void) | null = null
  let messageListenerAttached = false

  const fileName = () => ctx.doc.untitled || basename(ctx.doc.path) || `Untitled.${defaultExtForFamily(family)}`
  const currentExt = () => extensionOf(fileName()) || defaultExtForFamily(family)

  function defaultExtForFamily(f: 'workbook' | 'document' | 'presentation'): string {
    return f === 'workbook' ? 'xlsx' : f === 'document' ? 'docx' : 'pptx'
  }

  function nextReqId(): string {
    return `r${reqSeq++}`
  }

  function postToGuest(msg: OfficeHostMessage, transfer?: Transferable[]): void {
    if (!iframeEl?.contentWindow || !endpoint) return
    iframeEl.contentWindow.postMessage(msg, endpoint.origin, transfer ?? [])
  }

  function sendRpc<T>(
    buildMsg: (reqId: string) => { msg: OfficeHostMessage; transfer?: Transferable[] },
    timeoutMs = RPC_TIMEOUT_MS
  ): Promise<T> {
    const reqId = nextReqId()
    const { msg, transfer } = buildMsg(reqId)
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pendingRpcs.delete(reqId)
        reject(new Error(`Office extension timed out (${msg.type})`))
      }, timeoutMs)
      pendingRpcs.set(reqId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer
      })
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
    const msg = h('span', 'off-banner-msg', fidelityWarnings.join(' · '))
    const actions = h('div', 'off-banner-actions')

    const copyBtn = h('button', 'off-btn', 'Save Copy As…')
    copyBtn.type = 'button'
    copyBtn.addEventListener('click', () => void ctx.requestSave({ saveAs: true }))
    actions.append(copyBtn)

    if (!ctx.doc.untitled) {
      const openBtn = h('button', 'off-btn', 'Open in Desktop App')
      openBtn.type = 'button'
      openBtn.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
      actions.append(openBtn)
    }

    const closeBtn = h('button', 'off-btn-icon')
    closeBtn.type = 'button'
    closeBtn.title = 'Dismiss notice'
    closeBtn.setAttribute('aria-label', 'Dismiss notice')
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => {
      fidelityDismissed = true
      renderBanner()
    })
    actions.append(closeBtn)

    bannerEl.replaceChildren(ic, msg, actions)
    bannerEl.hidden = false
  }

  function renderChromeSlots(): void {
    if (!slots) return
    slots.rail.hidden = true
    slots.rail.replaceChildren()

    // Toolbar
    slots.toolbar.replaceChildren()
    if (isPackActive) {
      const pill = h('span', 'off-engine-pill')
      pill.append(svgIcon(meta.icon, 'ic-xs'), h('span', '', meta.displayName))
      slots.toolbar.append(pill)

      if (lossyRoundTrip || preferredSaveExt) {
        const saveCopy = h('button', 'ed-tb-btn')
        saveCopy.type = 'button'
        saveCopy.title = 'Save a copy without overwriting the original file'
        saveCopy.append(svgIcon('copy', 'ed-tb-ic'), h('span', '', 'Save Copy'))
        saveCopy.addEventListener('click', () => void ctx.requestSave({ saveAs: true }))
        slots.toolbar.append(saveCopy)
      }

      if (!ctx.doc.untitled) {
        const extBtn = h('button', 'ed-tb-btn')
        extBtn.type = 'button'
        extBtn.title = 'Open in Desktop App'
        extBtn.append(svgIcon('external', 'ed-tb-ic'), h('span', '', 'Desktop'))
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
        h('span', 'ed-status-item', `${currentMeta.sheetNames.length} sheet${currentMeta.sheetNames.length === 1 ? '' : 's'}`)
      )
    } else if (typeof currentMeta?.slideCount === 'number') {
      statusParts.push(
        h('span', 'ed-status-item', `${currentMeta.slideCount} slide${currentMeta.slideCount === 1 ? '' : 's'}`)
      )
    } else if (typeof currentMeta?.pageCount === 'number') {
      statusParts.push(
        h('span', 'ed-status-item', `${currentMeta.pageCount} page${currentMeta.pageCount === 1 ? '' : 's'}`)
      )
    }

    const fmtBadge = currentExt().toUpperCase()
    const engLabel = isPackActive
      ? `${meta.displayName}${engineVersion ? ` ${engineVersion}` : ''} · ${fmtBadge}`
      : `${fmtBadge} · Read-Only Preview`
    statusParts.push(h('span', 'ed-status-item ed-status-lang', engLabel))
    slots.status.replaceChildren(...statusParts)
  }

  function showLoading(message: string): void {
    if (!loadingEl) return
    loadingEl.replaceChildren(h('div', 'off-spinner'), h('span', '', message))
    loadingEl.hidden = false
  }

  function hideLoading(): void {
    if (!loadingEl) return
    loadingEl.hidden = true
  }

  function showLoadError(message: string): void {
    if (!loadingEl) return
    const card = h('div', 'off-error-card')
    card.append(
      svgIcon('warning', 'ed-unreadable-ic'),
      h('div', 'off-error-title', `Could not open in ${meta.displayName}`),
      h('div', 'off-error-detail', message)
    )
    const btns = h('div', 'off-banner-actions')
    const retry = h('button', 'off-btn off-btn-primary', 'Retry')
    retry.type = 'button'
    retry.addEventListener('click', () => void bootActiveView())
    btns.append(retry)
    if (!ctx.doc.untitled) {
      const openExt = h('button', 'off-btn', 'Open in Desktop App')
      openExt.type = 'button'
      openExt.addEventListener('click', () => api.fs.openExternal(ctx.doc.path))
      btns.append(openExt)
    }
    card.append(btns)
    loadingEl.replaceChildren(card)
    loadingEl.hidden = false
  }

  async function buildLoadPayload(
    overrideBytes?: Uint8Array | null,
    overrideText?: string | null
  ): Promise<{ file: OfficeFileDescriptor; payload: OfficeLoadPayload }> {
    const name = fileName()
    const ext = currentExt()
    const isUntitledOrEmpty =
      Boolean(ctx.doc.untitled) ||
      (ctx.doc.kind === 'binary' &&
        (overrideBytes ?? ctx.doc.bytes ?? new Uint8Array(0)).byteLength === 0)

    preferredSaveExt = null
    fidelityWarnings = []
    lossyRoundTrip = false

    if (family === 'workbook') {
      if (isUntitledOrEmpty) {
        return {
          file: { name, ext: 'xlsx', size: 0, readOnly: false },
          payload: { format: 'univer-json', ext: 'xlsx', workbook: buildEmptyUniverWorkbook(name) }
        }
      }
      const loaded = await api.office.loadUniver(ctx.doc.path)
      fidelityWarnings = [...loaded.warnings]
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
        payload: { format: 'univer-json', ext, workbook: loaded.workbook }
      }
    }

    if (family === 'document') {
      const stem = name.replace(/\.[^.]+$/, '')
      if (ext === 'rtf' || ctx.doc.kind === 'text') {
        const rtfText = overrideText ?? ctx.doc.text ?? ''
        const report: OfficeFidelityReport | null = !ctx.doc.untitled
          ? await api.office.inspectFidelity(ctx.doc.path).catch(() => null)
          : null
        if (report) {
          fidelityWarnings = [...report.warnings]
          lossyRoundTrip = report.lossyRoundTrip
          if (report.recommendedSaveExt) preferredSaveExt = report.recommendedSaveExt
        }
        return {
          file: {
            name,
            ext: 'rtf',
            size: rtfText.length,
            readOnly: false,
            ...(preferredSaveExt ? { preferredSaveExt } : {})
          },
          // Pass raw RTF verbatim so Umo Editor's native RTF 1.9 parser handles formatting, tables & images.
          payload: { format: 'html', ext: 'rtf', html: rtfText, title: stem }
        }
      }
      if (isUntitledOrEmpty) {
        return {
          file: { name, ext: 'docx', size: 0, readOnly: false },
          payload: { format: 'html', ext: 'docx', html: '<p></p>', title: stem }
        }
      }
      if (ext === 'doc') {
        const legacy = await api.office.parseLegacyDoc(ctx.doc.path)
        preferredSaveExt = 'docx'
        lossyRoundTrip = true
        fidelityWarnings = legacy.warnings.length
          ? [...legacy.warnings]
          : ['Opened legacy Word 97-2003 (.doc). Saving upgrades to modern .docx format.']
        return {
          file: { name, ext: 'doc', size: ctx.doc.size ?? 0, readOnly: false, preferredSaveExt: 'docx' },
          payload: { format: 'html', ext: 'doc', html: legacyDocToHtml(legacy), title: stem }
        }
      }

      const bytes = overrideBytes ?? ctx.doc.bytes ?? new Uint8Array(0)
      const report: OfficeFidelityReport | null = !ctx.doc.untitled
        ? await api.office.inspectFidelity(ctx.doc.path).catch(() => null)
        : null
      if (report) {
        fidelityWarnings = [...report.warnings]
        lossyRoundTrip = report.lossyRoundTrip
        if (report.recommendedSaveExt) preferredSaveExt = report.recommendedSaveExt
      } else if (ext === 'odt' || ext === 'docm' || ext === 'dotx' || ext === 'dotm') {
        preferredSaveExt = 'docx'
      }

      const buf = bytes.slice().buffer
      return {
        file: {
          name,
          ext,
          size: bytes.byteLength,
          readOnly: false,
          ...(preferredSaveExt ? { preferredSaveExt } : {})
        },
        payload: { format: 'bytes', ext, buffer: buf }
      }
    }

    // presentation (office-pptist)
    if (isUntitledOrEmpty) {
      return {
        file: { name, ext: 'pptx', size: 0, readOnly: false },
        payload: { format: 'bytes', ext: 'pptx', buffer: new ArrayBuffer(0) }
      }
    }
    if (ext === 'ppt' || ext === 'odp') {
      const legacy = await api.office.parseLegacyPpt(ctx.doc.path)
      preferredSaveExt = 'pptx'
      lossyRoundTrip = true
      fidelityWarnings = legacy.warnings.length
        ? [...legacy.warnings]
        : [
            ext === 'odp'
              ? 'Opened OpenDocument Presentation (.odp). Saving upgrades to modern .pptx format.'
              : 'Opened legacy PowerPoint 97-2003 (.ppt). Saving upgrades to modern .pptx format.'
          ]
      return {
        file: { name, ext, size: ctx.doc.size ?? 0, readOnly: false, preferredSaveExt: 'pptx' },
        payload: { format: 'legacy-slides', ext, payload: legacy }
      }
    }

    const bytes = overrideBytes ?? ctx.doc.bytes ?? new Uint8Array(0)
    const report: OfficeFidelityReport | null = !ctx.doc.untitled
      ? await api.office.inspectFidelity(ctx.doc.path).catch(() => null)
      : null
    if (report) {
      fidelityWarnings = [...report.warnings]
      lossyRoundTrip = report.lossyRoundTrip
      if (report.recommendedSaveExt) preferredSaveExt = report.recommendedSaveExt
    } else if (ext === 'pptm' || ext === 'ppsx' || ext === 'potx' || ext === 'odp') {
      preferredSaveExt = 'pptx'
    }

    const buf = bytes.slice().buffer
    return {
      file: {
        name,
        ext,
        size: bytes.byteLength,
        readOnly: false,
        ...(preferredSaveExt ? { preferredSaveExt } : {})
      },
      payload: { format: 'bytes', ext, buffer: buf }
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
      case 'loaded': {
        const pending = pendingRpcs.get(msg.reqId)
        if (pending) {
          window.clearTimeout(pending.timer)
          pendingRpcs.delete(msg.reqId)
          if (msg.ok) {
            loadedOk = true
            if (msg.meta) {
              currentMeta = msg.meta
              if (msg.meta.warnings?.length) {
                for (const w of msg.meta.warnings) {
                  if (!fidelityWarnings.includes(w)) fidelityWarnings.push(w)
                }
              }
            }
            pending.resolve(msg.meta ?? null)
          } else {
            pending.reject(new Error(msg.error || 'Extension failed to load file'))
          }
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
          else pending.reject(new Error(msg.error || 'Extension failed to export document'))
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

    rejectAllPending('Office editor closed')
    detachMessageListener()
    readyReceived = false
    loadedOk = false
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

  async function mountInstalledIframe(epoch: number): Promise<void> {
    if (!rootEl || disposed || epoch !== mountEpoch) return
    teardownFallback()
    isPackActive = true
    fidelityDismissed = false

    bannerEl = h('div', 'off-banner')
    bannerEl.hidden = true
    iframeWrapEl = h('div', 'off-iframe-wrap')
    loadingEl = h('div', 'off-loading')
    iframeWrapEl.append(loadingEl)
    rootEl.replaceChildren(bannerEl, iframeWrapEl)
    showLoading(`Loading ${meta.displayName}…`)
    renderChromeSlots()

    try {
      const ep = await api.office.packEntryUrl(meta.packId)
      if (disposed || epoch !== mountEpoch || !iframeWrapEl) return
      endpoint = ep
      sessionId = createOfficeSessionId()
      readyReceived = false
      loadedOk = false

      const readyPromise = new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          readyResolver = null
          reject(new Error(`${meta.displayName} extension did not respond within 30 seconds.`))
        }, RPC_TIMEOUT_MS)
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
      iframe.setAttribute('title', `${meta.displayName} — ${fileName()}`)
      const hostOrigin =
        typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'null'
      iframe.src = buildOfficeIframeUrl(ep.url, hostOrigin, sessionId)
      iframeEl = iframe
      iframeWrapEl.prepend(iframe)

      const [{ file, payload }] = await Promise.all([buildLoadPayload(), readyPromise])
      if (disposed || epoch !== mountEpoch) return

      const transfer = extractTransferables(payload)
      const locale =
        typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US'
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
        RPC_TIMEOUT_MS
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

  function mountFallbackView(packStatus: PackStatus | null): void {
    if (!rootEl || disposed) return
    isPackActive = false
    bannerEl = null
    iframeWrapEl = null
    loadingEl = null
    currentSelection = null
    currentMeta = null
    fidelityWarnings = []
    preferredSaveExt = null

    teardownFallback()
    fallbackCtrl = createOfficeFallbackView({
      ctx,
      meta,
      packStatus,
      onInstalled: () => void bootActiveView()
    })
    fallbackCtrl.mount(rootEl)
    renderChromeSlots()
  }

  async function bootActiveView(): Promise<void> {
    if (!mounted || !rootEl || disposed) return
    const epoch = ++mountEpoch

    await teardownIframe()
    if (disposed || epoch !== mountEpoch) return

    let status: PackStatus | null = null
    try {
      const all = await api.packs.list()
      status = all.find((p) => p.manifest.id === meta.packId) ?? null
    } catch {
      status = null
    }

    if (disposed || epoch !== mountEpoch) return

    if (status?.installed && status.healthy) {
      await mountInstalledIframe(epoch)
    } else {
      mountFallbackView(status)
    }
  }

  async function recheckPackState(): Promise<void> {
    if (!mounted || disposed) return
    let status: PackStatus | null = null
    try {
      const all = await api.packs.list()
      status = all.find((p) => p.manifest.id === meta.packId) ?? null
    } catch {
      return
    }
    if (disposed || !mounted) return
    const healthy = Boolean(status?.installed && status.healthy)
    if (healthy && !isPackActive) {
      await bootActiveView()
    } else if (!healthy && isPackActive) {
      if (isDirty) {
        ctx.notify(
          `${meta.displayName} was uninstalled while this tab had unsaved edits.`,
          'warn'
        )
      }
      await bootActiveView()
    }
  }

  async function requestGuestSave(targetExt: string, saveAs = false): Promise<OfficeSavePayload> {
    if (!isPackActive || !iframeEl || !loadedOk) {
      throw new Error(`${meta.displayName} is not active; install the extension to save edits.`)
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
      RPC_TIMEOUT_MS
    )
  }

  async function saveToPath(
    targetPath: string,
    targetExt: string
  ): Promise<{ mtime: number; size: number; bytes?: Uint8Array; sig?: string } | null> {
    if (family !== 'workbook') return null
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
    const check = validateOfficeSaveExtension(family, rawExt)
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
        throw new Error(`Univer JSON snapshot cannot be serialized directly as .${cleanExt}.`)
      }
      const delim = cleanExt === 'tsv' || cleanExt === 'tab' ? '\t' : cleanExt === 'psv' ? '|' : ','
      return new TextEncoder().encode(univerSnapshotToCsv(saved.workbook, delim))
    }
    throw new Error(`Unsupported save payload format for .${cleanExt}`)
  }

  async function reloadIntoGuest(bytes?: Uint8Array | null, text?: string | null, flash = true): Promise<void> {
    if (!isPackActive) {
      await fallbackCtrl?.refreshPreview()
      return
    }
    if (!iframeEl || !loadedOk) return
    try {
      const { file, payload } = await buildLoadPayload(bytes, text)
      if (disposed) return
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
        RPC_TIMEOUT_MS
      )
      isDirty = false
      ctx.onDirtyChange(false)
      renderBanner()
      renderChromeSlots()
    } catch (err) {
      ctx.notify(`Could not reload ${fileName()}: ${err instanceof Error ? err.message : String(err)}`, 'error')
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
        nextSettings.fontSize !== settings.fontSize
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
      // Reconcile legacy/upgrade state after Save As to a modern native format (e.g. .xls -> .xlsx/.xlsm, .doc/.odt -> .docx, .ppt/.odp -> .pptx).
      if (isNativeModernOfficeExt(family, currentExt())) {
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
      if (isPackActive && loadedOk) {
        cmds.push({
          id: `office.${family}.find`,
          label: `${meta.displayName}: Find in Document`,
          category: meta.displayName,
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
            label: `${meta.displayName}: Start Slideshow / Presenter`,
            category: meta.displayName,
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
            label: `${meta.displayName}: Print / Export PDF`,
            category: meta.displayName,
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
      } else {
        cmds.push({
          id: `office.${family}.install`,
          label: `Office: Manage ${meta.displayName} Extension…`,
          category: 'Extensions',
          run: () =>
            window.dispatchEvent(
              new CustomEvent('byndery:open-settings', { detail: { page: `pack:${meta.packId}` } })
            )
        })
      }
      if (!ctx.doc.untitled) {
        cmds.push({
          id: `office.${family}.openDesktop`,
          label: 'Office: Open in Desktop App',
          category: 'File',
          run: () => api.fs.openExternal(ctx.doc.path)
        })
      }
      return cmds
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
