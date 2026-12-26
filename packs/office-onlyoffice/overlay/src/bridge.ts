// BynderyOfficeBridge (postMessage v1) runtime controller for ONLYOFFICE 9.3.0.133.

import {
  SUPPORTED_SAVE_EXTS,
  defaultSaveExtForDocType,
  documentTypeForExt,
  normalizeExt,
  resolveOnlyOfficeLang,
  resolveSaveFormat,
  type OnlyOfficeDocType,
} from './file-types.ts'
import {
  commitSavePoint,
  isSavePointCurrent,
  prepareEditorIframes,
  registerBootstrapHost,
  terminateAllX2tWorkers,
  type FrameGuardHooks,
  type QueuedExportMeta,
  type SavePoint,
} from './guards.ts'
import {
  OFFICE_BRIDGE_PROTOCOL,
  OFFICE_BRIDGE_VERSION,
  isOfficeBridgeEnvelope,
  matchBridgedHostChord,
  parseOfficeIframeHash,
  type BridgedHostChord,
  type OfficeDocumentMeta,
  type OfficeFileDescriptor,
  type OfficeGuestMessage,
  type OfficeHostMessage,
  type OfficeLoadPayload,
  type OfficeSelectionInfo,
  type OfficeThemePayload,
} from './protocol.ts'

const ENGINE_VERSION = '9.3.0'
const SAVE_READY_POLL_MS = 120
const SAVE_READY_MAX_MS = 30_000
const SAVE_STREAM_TIMEOUT_MS = 180_000

interface DocsApiInstance {
  destroyEditor?: () => void
}

interface DocsApiGlobal {
  DocEditor: new (placeholderId: string, config: Record<string, unknown>) => DocsApiInstance
}

interface AscEditorApi {
  isLoadFullApi?: boolean
  isDocumentLoadComplete?: boolean
  isLongAction?: () => boolean
  asc_DownloadAs?: (options: unknown) => void
  asc_setRestriction?: (value: number) => void
  asc_removeRestriction?: (value: number) => void
  asc_GetSelectedText?: () => string
  asc_Print?: () => void
  asc_Undo?: () => void
  asc_Redo?: () => void
  Undo?: () => void
  Redo?: () => void
  zoomIn?: () => void
  zoomOut?: () => void
  zoom?: (val: number) => void
  zoomFitToWidth?: () => void
  zoomFitToPage?: () => void
  asc_getZoom?: () => number
  asc_setZoom?: (val: number) => void
  getCurrentPage?: () => number
  goToPage?: (page: number) => void
  asc_getWorksheetsCount?: () => number
  asc_getWorksheetName?: (idx: number) => string
  asc_getActiveWorksheetIndex?: () => number
  asc_getActiveRangeStr?: () => string
  asc_setSheet?: (idx: number) => void
  asc_setRange?: (range: string) => void
  StartDemonstrationFromCurrentSlide?: () => void
  DemonstrationGoToSlide?: (idx: number) => void
  RemoveWatermark?: () => unknown
  WordControl?: {
    m_oLogicDocument?: { SetWatermarkProps?: (props: unknown) => void }
    m_oDrawingDocument?: { GetPagesCount?: () => number }
  }
}

interface EditorFrameWindow extends Window {
  Asc?: {
    editor?: AscEditorApi
    asc_CDownloadOptions?: new (fileType: number) => unknown
    CAscWatermarkProperties?: new () => { put_Type?: (t: number) => void }
    c_oAscWatermarkType?: { None?: number }
  }
  editor?: AscEditorApi
  Common?: {
    UI?: {
      Themes?: {
        setTheme?: (id: string) => void
        currentThemeId?: () => string
      }
    }
  }
}

interface FileStreamMessage {
  type?: string
  fileName?: string
  fileType?: string
  buffer?: ArrayBuffer
}

interface PendingSave {
  reqId: string
  targetExt: string
  timeoutId: number
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type OfficeGuestBody = DistributiveOmit<OfficeGuestMessage, 'protocol' | 'v' | 'sessionId'>

const ASC_RESTRICTION_VIEW = 128

export function startOnlyOfficeBridge(): void {
  const parsed = parseOfficeIframeHash(window.location.hash)
  const hostOrigin = parsed?.hostOrigin || '*'
  const sessionId = parsed?.sessionId || 'standalone'

  // Tell x2t_helper.js to send exported bytes over `onlyoffice-file-stream`
  // postMessage instead of triggering an automatic browser <a download>.
  ;(window as Window & { OO_FILE_STREAM_ONLY?: boolean }).OO_FILE_STREAM_ONLY = true

  // Runtime session state
  let editorInstance: DocsApiInstance | null = null
  let activeBlobUrl: string | null = null
  let currentFile: OfficeFileDescriptor | null = null
  let currentDocType: OnlyOfficeDocType = 'word'
  let currentTheme: OfficeThemePayload | null = null
  let currentLocale = 'en-US'
  let loadedOk = false
  let lastDirty = false
  let pendingLoadReqId: string | null = null
  let guardPollTimer: number | null = null
  let guardPollStopTimer: number | null = null
  let selectionTimer: number | null = null
  let lastSelectionKey = ''
  let pendingSave: PendingSave | null = null
  let hostSaveScopeDepth = 0
  let lastSavedExportPoint: SavePoint | null = null
  const ownedExportOptions = new WeakSet<object>()
  const queuedExports = new WeakMap<Window, QueuedExportMeta[]>()
  let opQueue: Promise<void> = Promise.resolve()

  function runWithHostSaveScope<T>(fn: () => T): T {
    hostSaveScopeDepth++
    try {
      return fn()
    } finally {
      hostSaveScopeDepth--
    }
  }

  function triggerReloadFlash(): void {
    const root = document.getElementById('oo-root')
    if (!root) return
    root.classList.remove('is-reload-flash')
    void root.offsetWidth
    root.classList.add('is-reload-flash')
    window.setTimeout(() => root.classList.remove('is-reload-flash'), 480)
  }

  const workerUrl = new URL('./sdkjs/common/wasm/x2t/x2t.worker.js', window.location.href).href

  function postToHost(msg: OfficeGuestBody, transfer?: Transferable[]): void {
    if (!window.parent || window.parent === window) return
    const target = hostOrigin && hostOrigin !== 'null' ? hostOrigin : '*'
    const full = {
      protocol: OFFICE_BRIDGE_PROTOCOL,
      v: OFFICE_BRIDGE_VERSION,
      sessionId,
      ...msg,
    } as OfficeGuestMessage
    try {
      window.parent.postMessage(full, target, transfer ?? [])
    } catch {
      // Host may have closed
    }
  }

  function applyOuterThemeTokens(theme: OfficeThemePayload): void {
    const rootStyle = document.documentElement.style
    rootStyle.setProperty('--byndery-bg', theme.tokens.bg)
    rootStyle.setProperty('--byndery-surface', theme.tokens.surface)
    rootStyle.setProperty('--byndery-border', theme.tokens.border)
    rootStyle.setProperty('--byndery-text', theme.tokens.text)
    rootStyle.setProperty('--byndery-muted', theme.tokens.muted)
    rootStyle.setProperty('--byndery-accent', theme.tokens.accent)
  }

  function uiThemeIdFor(dark: boolean): string {
    return dark ? 'theme-dark' : 'theme-classic-light'
  }

  function getEditorFrame(): HTMLIFrameElement | null {
    return document.querySelector<HTMLIFrameElement>('iframe[name="frameEditor"]')
  }

  function getEditorFrameWindow(): EditorFrameWindow | null {
    const iframe = getEditorFrame()
    if (!iframe?.contentWindow) return null
    try {
      void iframe.contentWindow.document
      return iframe.contentWindow as EditorFrameWindow
    } catch {
      return null
    }
  }

  function getAscApi(): AscEditorApi | null {
    const win = getEditorFrameWindow()
    if (!win) return null
    return win.Asc?.editor ?? win.editor ?? null
  }

  function applyLiveEditorTheme(dark: boolean): void {
    const desired = uiThemeIdFor(dark)
    try {
      window.localStorage.setItem('ui-theme-id', desired)
    } catch {
      // ignore storage errors
    }
    const win = getEditorFrameWindow()
    const themes = win?.Common?.UI?.Themes
    if (themes && typeof themes.setTheme === 'function') {
      try {
        if (themes.currentThemeId?.() !== desired) {
          themes.setTheme(desired)
        }
      } catch {
        // Editor theme module may still be booting
      }
    }
  }

  function clearGuardPolling(): void {
    if (guardPollTimer !== null) {
      window.clearInterval(guardPollTimer)
      guardPollTimer = null
    }
    if (guardPollStopTimer !== null) {
      window.clearTimeout(guardPollStopTimer)
      guardPollStopTimer = null
    }
  }

  function clearSelectionPolling(): void {
    if (selectionTimer !== null) {
      window.clearInterval(selectionTimer)
      selectionTimer = null
    }
    lastSelectionKey = ''
  }

  function clearPendingSave(reason?: string): void {
    if (!pendingSave) return
    const cur = pendingSave
    pendingSave = null
    window.clearTimeout(cur.timeoutId)
    if (reason) {
      postToHost({ type: 'save-result', reqId: cur.reqId, ok: false, error: reason })
    }
  }

  function revokeActiveBlob(): void {
    if (!activeBlobUrl) return
    try {
      URL.revokeObjectURL(activeBlobUrl)
    } catch {
      // ignore
    }
    activeBlobUrl = null
  }

  function collectDocumentMeta(): OfficeDocumentMeta {
    const meta: OfficeDocumentMeta = {}
    const api = getAscApi()
    const win = getEditorFrameWindow()
    if (!api) return meta

    try {
      if (currentDocType === 'word') {
        const pages = api.WordControl?.m_oDrawingDocument?.GetPagesCount?.()
        if (typeof pages === 'number' && pages > 0) {
          meta.pageCount = pages
        } else {
          const totalEl = win?.document.querySelector('#page-number-total, .page-number-total')
          const parsedPages = parseInt(totalEl?.textContent?.replace(/\D+/g, '') || '', 10)
          if (Number.isFinite(parsedPages) && parsedPages > 0) meta.pageCount = parsedPages
        }
      } else if (currentDocType === 'cell') {
        const count = api.asc_getWorksheetsCount?.() ?? 0
        if (count > 0 && typeof api.asc_getWorksheetName === 'function') {
          const names: string[] = []
          for (let i = 0; i < count; i++) {
            const name = api.asc_getWorksheetName(i)
            if (name) names.push(name)
          }
          if (names.length > 0) meta.sheetNames = names
        }
      } else if (currentDocType === 'slide') {
        const text = win?.document.querySelector('#box-slide-number, .statusbar-slide-number')?.textContent || ''
        const m = /(\d+)\s*\/\s*(\d+)/.exec(text)
        if (m) {
          const total = parseInt(m[2], 10)
          if (Number.isFinite(total) && total > 0) meta.slideCount = total
        }
      }
    } catch {
      // best-effort metadata
    }
    return meta
  }

  function readCurrentSelection(): OfficeSelectionInfo | null {
    const api = getAscApi()
    const win = getEditorFrameWindow()
    if (!api) return null

    let selectedText = ''
    try {
      const raw = api.asc_GetSelectedText?.()
      if (typeof raw === 'string') selectedText = raw.trim()
    } catch {
      selectedText = ''
    }

    try {
      if (currentDocType === 'cell') {
        const idx = api.asc_getActiveWorksheetIndex?.() ?? 0
        const sheetName = api.asc_getWorksheetName?.(idx) || `Sheet${idx + 1}`
        const range = api.asc_getActiveRangeStr?.() || 'A1'
        return {
          kind: 'sheet-range',
          anchor: `${sheetName}!${range}`,
          label: `${sheetName} · ${range}`,
          text: selectedText,
        }
      }

      if (currentDocType === 'slide') {
        const text = win?.document.querySelector('#box-slide-number, .statusbar-slide-number')?.textContent || ''
        const m = /(\d+)\s*\/\s*(\d+)/.exec(text)
        const slideNum = m ? parseInt(m[1], 10) : 1
        const total = m ? parseInt(m[2], 10) : undefined
        return {
          kind: 'slide-selection',
          anchor: `slide${slideNum}`,
          label: total ? `Slide ${slideNum} / ${total}` : `Slide ${slideNum}`,
          text: selectedText,
          startLine: slideNum,
          endLine: slideNum,
        }
      }

      const rawPage = api.getCurrentPage?.()
      const pageNum = typeof rawPage === 'number' && rawPage >= 0 ? rawPage + 1 : 1
      const total = api.WordControl?.m_oDrawingDocument?.GetPagesCount?.()
      return {
        kind: 'doc-selection',
        anchor: `p${pageNum}`,
        label: total && total > 0 ? `Page ${pageNum} / ${total}` : `Page ${pageNum}`,
        text: selectedText,
        startLine: pageNum,
        endLine: pageNum,
      }
    } catch {
      return null
    }
  }

  function emitSelectionIfChanged(force = false): void {
    if (!loadedOk) return
    const sel = readCurrentSelection()
    const key = sel ? `${sel.kind}|${sel.anchor}|${sel.label}|${sel.text.slice(0, 120)}` : 'null'
    if (!force && key === lastSelectionKey) return
    lastSelectionKey = key
    postToHost({ type: 'selection', selection: sel })
    if (sel) {
      postToHost({ type: 'view-state', state: { anchor: sel.anchor } })
    }
  }

  const guardHooks: FrameGuardHooks = {
    workerUrl,
    onProgress: (stage) => {
      if (pendingLoadReqId) {
        postToHost({ type: 'load-progress', reqId: pendingLoadReqId, stage })
      }
    },
    onUserSaveIntent: () => {
      postToHost({ type: 'shortcut', chord: 'Mod+S' })
    },
    onHostShortcut: (chord: BridgedHostChord) => {
      if (chord === 'Mod+L') {
        emitSelectionIfChanged(true)
      }
      postToHost({ type: 'shortcut', chord })
    },
    onFrameFocus: () => {
      postToHost({ type: 'focus' })
    },
    onExportQueued: (win: Window, meta: QueuedExportMeta) => {
      const list = queuedExports.get(win) ?? []
      list.push(meta)
      queuedExports.set(win, list)
    },
    onHostSaveFailed: (error: string) => {
      clearPendingSave(`ONLYOFFICE save conversion failed: ${error}`)
    },
    isHostSaveTriggering: () => hostSaveScopeDepth > 0,
    runWithHostSaveScope,
    isOwnedExportOptions: (value: object) => ownedExportOptions.has(value),
  }

  registerBootstrapHost(guardHooks)

  async function destroyCurrentEditor(): Promise<void> {
    clearGuardPolling()
    clearSelectionPolling()
    clearPendingSave('Editor closed before save completed')
    lastSavedExportPoint = null
    terminateAllX2tWorkers()
    loadedOk = false
    lastDirty = false

    const prev = editorInstance
    editorInstance = null
    if (prev) {
      try {
        prev.destroyEditor?.()
      } catch {
        // ignore teardown errors
      }
      await new Promise((r) => setTimeout(r, 150))
    }

    const root = document.getElementById('oo-root')
    if (root) {
      root.innerHTML = '<div id="oo-editor"></div>'
    }
    revokeActiveBlob()
  }

  function resolveDocumentUrl(payload: OfficeLoadPayload): string | undefined {
    if (payload.format === 'url') {
      return payload.url || undefined
    }
    if (payload.format === 'bytes') {
      if (payload.buffer.byteLength === 0) return undefined
      activeBlobUrl = URL.createObjectURL(new Blob([payload.buffer]))
      return activeBlobUrl
    }
    return undefined
  }

  async function mountDocument(
    reqId: string,
    file: OfficeFileDescriptor,
    payload: OfficeLoadPayload,
    theme: OfficeThemePayload | null,
    locale: string,
    flashOnReady = false
  ): Promise<void> {
    await destroyCurrentEditor()

    const DocsAPI = (window as Window & { DocsAPI?: DocsApiGlobal }).DocsAPI
    if (!DocsAPI?.DocEditor) {
      postToHost({ type: 'loaded', reqId, ok: false, error: 'ONLYOFFICE DocsAPI failed to initialize.' })
      return
    }

    currentFile = file
    currentDocType = documentTypeForExt(file.ext)
    if (theme) {
      currentTheme = theme
      applyOuterThemeTokens(theme)
    }
    currentLocale = locale
    pendingLoadReqId = reqId

    const dark = Boolean(currentTheme?.dark)
    const uiTheme = uiThemeIdFor(dark)
    try {
      window.localStorage.setItem('ui-theme-id', uiTheme)
    } catch {
      // ignore
    }

    postToHost({ type: 'load-progress', reqId, stage: 'Initializing ONLYOFFICE workspace…' })

    const docUrl = resolveDocumentUrl(payload)
    const fileType = normalizeExt(file.ext) || defaultSaveExtForDocType(currentDocType)
    const ooLang = resolveOnlyOfficeLang(locale)

    registerBootstrapHost(guardHooks)

    const config: Record<string, unknown> = {
      type: 'desktop',
      width: '100%',
      height: '100%',
      documentType: currentDocType,
      document: {
        title: file.name,
        url: docUrl,
        fileType,
        key: `byndery-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
        permissions: {
          edit: true,
          download: true,
          print: true,
          chat: false,
          protect: false,
        },
      },
      editorConfig: {
        mode: 'edit',
        coEditing: { mode: 'fast', change: false },
        lang: ooLang,
        user: {
          id: 'byndery-local',
          name: 'Byndery User',
        },
        customization: {
          about: true,
          feedback: false,
          help: false,
          hideRightMenu: true,
          plugins: false,
          macros: false,
          integrationMode: 'embed',
          uiTheme,
          features: {
            featuresTips: false,
            spellcheck: {
              mode: false,
              change: false,
            },
          },
          anonymous: {
            request: false,
            label: 'User',
          },
        },
      },
      events: {
        onAppReady: () => {
          if (pendingLoadReqId === reqId) {
            postToHost({ type: 'load-progress', reqId, stage: 'Loading document…' })
          }
          if (!prepareEditorIframes(guardHooks)) {
            clearGuardPolling()
            guardPollTimer = window.setInterval(() => {
              if (prepareEditorIframes(guardHooks)) clearGuardPolling()
            }, 150)
            guardPollStopTimer = window.setTimeout(clearGuardPolling, 20_000)
          }
        },
        onDocumentReady: () => {
          loadedOk = true
          lastDirty = false
          prepareEditorIframes(guardHooks)

          if (currentTheme) {
            applyLiveEditorTheme(currentTheme.dark)
          }

          if (currentFile?.readOnly) {
            try {
              getAscApi()?.asc_setRestriction?.(ASC_RESTRICTION_VIEW)
            } catch {
              // ignore
            }
          }

          const meta = collectDocumentMeta()
          if (pendingLoadReqId === reqId) {
            pendingLoadReqId = null
            postToHost({ type: 'loaded', reqId, ok: true, meta })
          }
          if (flashOnReady) {
            triggerReloadFlash()
          }

          emitSelectionIfChanged(true)
          clearSelectionPolling()
          selectionTimer = window.setInterval(() => emitSelectionIfChanged(false), 600)
        },
        onDocumentStateChange: (event: unknown) => {
          if (!loadedOk) return
          const modified = Boolean((event as { data?: boolean } | null)?.data)
          if (modified !== lastDirty) {
            lastDirty = modified
            postToHost({ type: 'dirty', dirty: modified })
          }
        },
        // Mandatory no-op so ONLYOFFICE enables asc_DownloadAs -> onlyoffice-file-stream.
        onDownloadAs: () => {},
        onRequestOpen: (event: unknown) => {
          const url = (event as { data?: { url?: string } } | null)?.data?.url
          if (typeof url === 'string' && url) {
            postToHost({ type: 'open-external', url })
          }
        },
        onError: (event: unknown) => {
          const data = (event as { data?: { errorCode?: number; errorDescription?: string } } | null)?.data
          const code = data?.errorCode
          const desc = data?.errorDescription || ''
          const detail = [code !== undefined ? `code ${code}` : '', desc].filter(Boolean).join(': ')
          const message = detail ? `ONLYOFFICE error (${detail})` : 'ONLYOFFICE reported an unknown error'

          if (pendingLoadReqId === reqId && !loadedOk) {
            pendingLoadReqId = null
            postToHost({ type: 'loaded', reqId, ok: false, error: message })
          } else {
            postToHost({ type: 'notify', level: 'error', message })
          }
        },
      },
    }

    try {
      editorInstance = new DocsAPI.DocEditor('oo-editor', config)
    } catch (err) {
      pendingLoadReqId = null
      const msg = err instanceof Error ? err.message : String(err)
      postToHost({ type: 'loaded', reqId, ok: false, error: `Failed to mount ONLYOFFICE: ${msg}` })
    }
  }

  function triggerSaveIntoStream(reqId: string, requestedExt: string): void {
    if (!loadedOk) {
      postToHost({ type: 'save-result', reqId, ok: false, error: 'Document is not loaded yet.' })
      return
    }
    if (pendingSave) {
      postToHost({ type: 'save-result', reqId, ok: false, error: 'Another save is already in progress.' })
      return
    }

    const resolved = resolveSaveFormat(requestedExt, currentDocType)
    if (!resolved.ok) {
      postToHost({ type: 'save-result', reqId, ok: false, error: resolved.error })
      return
    }
    const { ext, code } = resolved

    const timeoutId = window.setTimeout(() => {
      if (pendingSave?.reqId === reqId) {
        clearPendingSave(`ONLYOFFICE save timed out after ${SAVE_STREAM_TIMEOUT_MS / 1000}s`)
      }
    }, SAVE_STREAM_TIMEOUT_MS)

    pendingSave = { reqId, targetExt: ext, timeoutId }

    const attemptTrigger = (): boolean => {
      const win = getEditorFrameWindow()
      const asc = win?.Asc
      const api = asc?.editor
      if (!win || !asc?.asc_CDownloadOptions || !api || typeof api.asc_DownloadAs !== 'function') {
        return false
      }
      if (!api.isLoadFullApi || !api.isDocumentLoadComplete || api.isLongAction?.()) {
        return false
      }
      // Ensure export ownership wrappers + stream tracking are installed before invoking download.
      prepareEditorIframes(guardHooks)
      const options = new asc.asc_CDownloadOptions(code) as object
      ownedExportOptions.add(options)
      runWithHostSaveScope(() => {
        api.asc_DownloadAs!(options)
      })
      return true
    }

    if (attemptTrigger()) return

    let waited = 0
    const poll = window.setInterval(() => {
      if (pendingSave?.reqId !== reqId) {
        window.clearInterval(poll)
        return
      }
      waited += SAVE_READY_POLL_MS
      if (attemptTrigger()) {
        window.clearInterval(poll)
        return
      }
      if (waited >= SAVE_READY_MAX_MS) {
        window.clearInterval(poll)
        clearPendingSave('ONLYOFFICE editor did not become ready for saving.')
      }
    }, SAVE_READY_POLL_MS)
  }

  function handleFileStreamMessage(event: MessageEvent): void {
    const iframe = getEditorFrame()
    if (!iframe?.contentWindow || event.origin !== window.location.origin || event.source !== iframe.contentWindow) {
      return
    }
    const data = event.data as FileStreamMessage | null
    if (!data || data.type !== 'onlyoffice-file-stream' || !(data.buffer instanceof ArrayBuffer)) {
      return
    }

    const win = iframe.contentWindow
    const queue = queuedExports.get(win)
    const meta = queue?.shift()
    if (queue && queue.length === 0) queuedExports.delete(win)
    const taggedAsHost = meta?.isHostRequest

    const ext = normalizeExt(data.fileType || data.fileName?.split('.').pop() || '') || defaultSaveExtForDocType(currentDocType)
    const buffer = data.buffer

    if (pendingSave && (taggedAsHost === true || taggedAsHost === undefined)) {
      const cur = pendingSave
      pendingSave = null
      window.clearTimeout(cur.timeoutId)
      lastSavedExportPoint = meta?.savePoint ?? null
      postToHost(
        {
          type: 'save-result',
          reqId: cur.reqId,
          ok: true,
          payload: { format: 'bytes', ext: cur.targetExt || ext, buffer },
        },
        [buffer]
      )
      return
    }

    // User-initiated File -> Download As (PDF, DOCX, XLSX, PPTX, ODT, etc.) -> Byndery native Save dialog.
    const stem = (currentFile?.name || data.fileName || 'document').replace(/\.[^.]+$/, '')
    const suggestedName = `${stem}.${ext}`
    postToHost(
      {
        type: 'request-export',
        suggestedName,
        ext,
        buffer,
      },
      [buffer]
    )
  }

  function handleCommand(commandId: string, args?: unknown): void {
    const api = getAscApi()
    const win = getEditorFrameWindow()
    if (!api) return

    try {
      switch (commandId) {
        case 'undo':
          if (typeof api.asc_Undo === 'function') api.asc_Undo()
          else api.Undo?.()
          break
        case 'redo':
          if (typeof api.asc_Redo === 'function') api.asc_Redo()
          else api.Redo?.()
          break
        case 'zoom-in':
          if (typeof api.zoomIn === 'function') api.zoomIn()
          else if (typeof api.asc_getZoom === 'function' && typeof api.asc_setZoom === 'function') {
            api.asc_setZoom(Math.min(4, (api.asc_getZoom() || 1) + 0.1))
          }
          break
        case 'zoom-out':
          if (typeof api.zoomOut === 'function') api.zoomOut()
          else if (typeof api.asc_getZoom === 'function' && typeof api.asc_setZoom === 'function') {
            api.asc_setZoom(Math.max(0.25, (api.asc_getZoom() || 1) - 0.1))
          }
          break
        case 'zoom-reset':
          if (typeof api.zoom === 'function') api.zoom(1)
          else if (typeof api.asc_setZoom === 'function') api.asc_setZoom(1)
          break
        case 'find': {
          const btn = win?.document.querySelector<HTMLElement>('#left-btn-search, #slot-btn-search')
          if (btn) btn.click()
          break
        }
        case 'print':
          if (typeof api.asc_Print === 'function') api.asc_Print()
          break
        case 'present':
          if (typeof api.StartDemonstrationFromCurrentSlide === 'function') {
            api.StartDemonstrationFromCurrentSlide()
          } else {
            win?.document.querySelector<HTMLElement>('#slot-btn-preview, #btn-preview')?.click()
          }
          break
        case 'remove-watermark': {
          if (typeof api.RemoveWatermark === 'function') {
            api.RemoveWatermark()
          } else {
            const logicDoc = win?.Asc?.editor?.WordControl?.m_oLogicDocument
            const WatermarkProps = win?.Asc?.CAscWatermarkProperties
            if (typeof logicDoc?.SetWatermarkProps === 'function') {
              if (WatermarkProps) {
                const props = new WatermarkProps()
                props.put_Type?.(win?.Asc?.c_oAscWatermarkType?.None ?? 0)
                logicDoc.SetWatermarkProps(props)
              } else {
                logicDoc.SetWatermarkProps({ Type: 0 })
              }
            }
          }
          break
        }
        case 'goto': {
          const payload = (args ?? {}) as { line?: number; anchor?: string; target?: string }
          const anchor = typeof payload.anchor === 'string' ? payload.anchor : typeof payload.target === 'string' ? payload.target : ''
          if (anchor) {
            const pageMatch = /^p(?:age)?[:\s_-]*(\d+)$/i.exec(anchor.trim())
            const slideMatch = /^slide[:\s_-]*(\d+)$/i.exec(anchor.trim())
            if (currentDocType === 'word' && pageMatch) {
              api.goToPage?.(Math.max(0, parseInt(pageMatch[1], 10) - 1))
              break
            }
            if (currentDocType === 'slide' && slideMatch) {
              api.DemonstrationGoToSlide?.(Math.max(0, parseInt(slideMatch[1], 10) - 1))
              break
            }
            if (currentDocType === 'cell') {
              const bang = anchor.indexOf('!')
              const sheetPart = bang >= 0 ? anchor.slice(0, bang).replace(/^'|'$/g, '') : ''
              const rangePart = bang >= 0 ? anchor.slice(bang + 1).trim() : anchor.trim()
              if (sheetPart && typeof api.asc_getWorksheetsCount === 'function' && typeof api.asc_getWorksheetName === 'function') {
                const count = api.asc_getWorksheetsCount()
                for (let i = 0; i < count; i++) {
                  if (api.asc_getWorksheetName(i) === sheetPart) {
                    api.asc_setSheet?.(i)
                    break
                  }
                }
              }
              if (rangePart) api.asc_setRange?.(rangePart)
              break
            }
          }
          const line = payload.line
          if (typeof line === 'number' && line >= 1) {
            if (currentDocType === 'word') api.goToPage?.(Math.max(0, line - 1))
            else if (currentDocType === 'slide') api.DemonstrationGoToSlide?.(Math.max(0, line - 1))
          }
          break
        }
      }
    } catch {
      // ignore unsupported command
    }
  }

  function focusEditor(): void {
    const iframe = getEditorFrame()
    try {
      iframe?.focus({ preventScroll: true })
      const win = getEditorFrameWindow()
      const sdkTarget =
        win?.document.getElementById('area_id') ??
        win?.document.getElementById('editor_sdk') ??
        win?.document.body
      sdkTarget?.focus({ preventScroll: true })
    } catch {
      // ignore
    }
  }

  function enqueue(op: () => Promise<void>): void {
    opQueue = opQueue.then(op).catch((err) => {
      console.error('[byndery-onlyoffice] operation error:', err)
    })
  }

  function handleHostMessage(ev: MessageEvent): void {
    if (ev.source !== window.parent) return
    if (hostOrigin && hostOrigin !== '*' && hostOrigin !== 'null' && ev.origin !== hostOrigin) return
    if (!isOfficeBridgeEnvelope(ev.data) || ev.data.sessionId !== sessionId) return

    const msg = ev.data as OfficeHostMessage
    switch (msg.type) {
      case 'init':
        enqueue(() => mountDocument(msg.reqId, msg.file, msg.payload, msg.theme, msg.locale))
        break
      case 'reload':
        enqueue(() =>
          mountDocument(msg.reqId, msg.file, msg.payload, currentTheme, currentLocale, Boolean(msg.flash))
        )
        break
      case 'request-save':
        triggerSaveIntoStream(msg.reqId, msg.targetExt)
        break
      case 'mark-saved': {
        const point = lastSavedExportPoint
        lastSavedExportPoint = null
        if (point) {
          if (commitSavePoint(point)) {
            lastDirty = false
          } else if (!isSavePointCurrent(point)) {
            // Edits happened while x2t-wasm was exporting — re-assert dirty state!
            lastDirty = true
            postToHost({ type: 'dirty', dirty: true })
          }
        } else {
          lastDirty = false
        }
        break
      }
      case 'theme':
        currentTheme = msg.theme
        applyOuterThemeTokens(msg.theme)
        applyLiveEditorTheme(msg.theme.dark)
        break
      case 'command':
        handleCommand(msg.commandId, msg.args)
        break
      case 'focus':
        focusEditor()
        break
      case 'dispose':
        enqueue(async () => {
          await destroyCurrentEditor()
          postToHost({ type: 'disposed', reqId: msg.reqId })
        })
        break
    }
  }

  // Forward host chords pressed while outer document has focus.
  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      const chord = matchBridgedHostChord(e)
      if (!chord) return
      e.preventDefault()
      e.stopPropagation()
      if (chord === 'Mod+L') emitSelectionIfChanged(true)
      postToHost({ type: 'shortcut', chord })
    },
    true
  )

  window.addEventListener('message', handleFileStreamMessage)
  window.addEventListener('message', handleHostMessage)
  window.addEventListener('pagehide', () => {
    terminateAllX2tWorkers()
    revokeActiveBlob()
  })

  postToHost({
    type: 'ready',
    engineId: 'onlyoffice',
    engineVersion: ENGINE_VERSION,
    capabilities: {
      canEdit: true,
      canExportPdf: true,
      canPresent: true,
      darkDocumentToggle: true,
      supportedSaveExts: [...SUPPORTED_SAVE_EXTS],
    },
  })
}
