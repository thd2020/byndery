import { watch } from 'vue'
import { nanoid } from 'nanoid'
import { useMainStore, useSlidesStore, useSnapshotStore } from '@/store'
import useImport from '@/hooks/useImport'
import useExport from '@/hooks/useExport'
import useHistorySnapshot from '@/hooks/useHistorySnapshot'
import useScreening from '@/hooks/useScreening'
import useScaleCanvas from '@/hooks/useScaleCanvas'
import { db } from '@/utils/database'
import type { PPTElement, Slide } from '@/types/slides'
import {
  OFFICE_BRIDGE_PROTOCOL,
  OFFICE_BRIDGE_VERSION,
  isBridgeMessage,
  matchBridgedHostChord,
  type LegacyPptPayload,
  type OfficeGuestMessage,
  type OfficeHostMessage,
  type OfficeLoadPayload,
  type OfficeSelectionInfo,
  type OfficeThemePayload,
} from './protocol'

interface HashConfig {
  hostOrigin: string | null
  sessionId: string
}

function parseHashConfig(): HashConfig {
  const raw = window.location.hash.replace(/^#/, '')
  const params = new URLSearchParams(raw)
  const rawOrigin = params.get('hostOrigin')
  const sessionId = params.get('sessionId') || ''
  const hostOrigin = rawOrigin && rawOrigin !== 'null' ? rawOrigin : null
  return { hostOrigin, sessionId }
}

const hashConfig = parseHashConfig()
let lockedHostOrigin: string | null = hashConfig.hostOrigin
let activeSessionId: string = hashConfig.sessionId
let initialized = false

export function isBynderyEmbedded(): boolean {
  return window.parent !== window && Boolean(hashConfig.sessionId)
}

function postToHost(
  msg: Omit<OfficeGuestMessage, 'protocol' | 'v' | 'sessionId'>,
  transfer?: Transferable[],
  allowWildcardReady = false,
): void {
  if (!isBynderyEmbedded()) return
  const targetOrigin = lockedHostOrigin || (allowWildcardReady ? '*' : null)
  if (!targetOrigin) return

  const envelope = {
    protocol: OFFICE_BRIDGE_PROTOCOL,
    v: OFFICE_BRIDGE_VERSION,
    sessionId: activeSessionId,
    ...msg,
  } as OfficeGuestMessage

  if (transfer && transfer.length) {
    window.parent.postMessage(envelope, targetOrigin, transfer)
  }
  else {
    window.parent.postMessage(envelope, targetOrigin)
  }
}

export function openExternalViaBridge(url: string): void {
  if (!url) return
  if (isBynderyEmbedded()) {
    postToHost({ type: 'open-external', url })
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

async function dataToArrayBuffer(data: ArrayBuffer | Blob | string): Promise<ArrayBuffer> {
  if (data instanceof ArrayBuffer) return data
  if (data instanceof Blob) return await data.arrayBuffer()
  if (data.startsWith('data:')) {
    const comma = data.indexOf(',')
    const meta = data.slice(5, comma)
    const body = data.slice(comma + 1)
    if (meta.includes(';base64')) {
      const binary = atob(body)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      return bytes.buffer
    }
    return new TextEncoder().encode(decodeURIComponent(body)).buffer
  }
  return new TextEncoder().encode(data).buffer
}

export async function exportBytesViaBridge(
  suggestedName: string,
  ext: string,
  data: ArrayBuffer | Blob | string,
): Promise<boolean> {
  if (!isBynderyEmbedded()) return false
  const buffer = await dataToArrayBuffer(data)
  postToHost(
    {
      type: 'request-export',
      suggestedName,
      ext: ext.replace(/^\./, '').toLowerCase(),
      buffer,
    },
    [buffer],
  )
  return true
}

function applyBynderyTheme(theme: OfficeThemePayload): void {
  const root = document.documentElement
  root.dataset.bynderyTheme = theme.dark ? 'dark' : 'light'
  const t = theme.tokens
  if (t) {
    root.style.setProperty('--byndery-bg', t.bg)
    root.style.setProperty('--byndery-surface', t.surface)
    root.style.setProperty('--byndery-surface-2', t.surface2)
    root.style.setProperty('--byndery-border', t.border)
    root.style.setProperty('--byndery-text', t.text)
    root.style.setProperty('--byndery-muted', t.muted)
    root.style.setProperty('--byndery-accent', t.accent)
  }
  if (theme.fontFamily) {
    root.style.setProperty('--byndery-font', theme.fontFamily)
  }
}

function stripHtml(html: string): string {
  if (!html) return ''
  const doc = new DOMParser().parseFromString(html, 'text/html')
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim()
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function stripExtension(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return dot > 0 ? filename.slice(0, dot) : filename
}

function extractElementText(el: PPTElement): string {
  switch (el.type) {
    case 'text':
      return stripHtml(el.content)
    case 'shape':
      return el.text ? stripHtml(el.text.content) : ''
    case 'table':
      return el.data
        .map(row => row.map(cell => stripHtml(cell.text)).join('\t'))
        .filter(line => line.trim().length > 0)
        .join('\n')
    case 'chart': {
      const legends = el.data?.legends?.join(', ') || ''
      const labels = el.data?.labels?.slice(0, 8).join(', ') || ''
      return [el.chartType, legends, labels].filter(Boolean).join(' · ')
    }
    case 'latex':
      return el.latex || ''
    default:
      return el.name || ''
  }
}

function buildLegacySlides(payload: LegacyPptPayload): { slides: Slide[]; width: number; ratio: number } {
  const widthPt = payload.widthPt > 0 ? payload.widthPt : 720
  const heightPt = payload.heightPt > 0 ? payload.heightPt : 405
  const pxPerPt = 96 / 72
  const width = Math.round(widthPt * pxPerPt)
  const ratio = Number((heightPt / widthPt).toFixed(4)) || 0.5625
  const height = Math.round(width * ratio)

  const inputSlides = payload.slides && payload.slides.length ? payload.slides : [{ title: '', bullets: [], notes: '' }]
  const slides: Slide[] = inputSlides.map(item => {
    const elements: PPTElement[] = []
    if (item.title && item.title.trim()) {
      elements.push({
        type: 'text',
        id: nanoid(10),
        left: Math.round(width * 0.06),
        top: Math.round(height * 0.08),
        width: Math.round(width * 0.88),
        height: Math.round(height * 0.14),
        rotate: 0,
        defaultFontName: '',
        defaultColor: '#222222',
        content: `<p style="font-size: 28px;"><strong>${escapeHtml(item.title.trim())}</strong></p>`,
      })
    }
    if (item.bullets && item.bullets.length) {
      const listHtml = item.bullets
        .filter(b => b.trim().length > 0)
        .map(b => `<p style="font-size: 18px;">${escapeHtml(b.trim())}</p>`)
        .join('')
      if (listHtml) {
        elements.push({
          type: 'text',
          id: nanoid(10),
          left: Math.round(width * 0.06),
          top: Math.round(height * 0.24),
          width: Math.round(width * (item.imageDataUrl ? 0.52 : 0.88)),
          height: Math.round(height * 0.66),
          rotate: 0,
          defaultFontName: '',
          defaultColor: '#333333',
          content: listHtml,
        })
      }
    }
    if (item.imageDataUrl) {
      elements.push({
        type: 'image',
        id: nanoid(10),
        src: item.imageDataUrl,
        left: Math.round(width * 0.60),
        top: Math.round(height * 0.24),
        width: Math.round(width * 0.34),
        height: Math.round(height * 0.54),
        fixedRatio: true,
        rotate: 0,
      })
    }
    const remark = item.notes && item.notes.trim()
      ? item.notes
          .split(/\r?\n/)
          .map(line => `<p>${escapeHtml(line)}</p>`)
          .join('')
      : ''

    return {
      id: nanoid(10),
      elements,
      background: { type: 'solid', color: '#ffffff' },
      remark,
    }
  })

  return { slides, width, ratio }
}

export function initBynderyBridge(): void {
  if (initialized || !isBynderyEmbedded()) return
  initialized = true

  const slidesStore = useSlidesStore()
  const mainStore = useMainStore()
  const snapshotStore = useSnapshotStore()
  const { importPPTXBuffer } = useImport()
  const { exportPPTXBuffer } = useExport()
  const { flushHistorySnapshots, cancelHistorySnapshot } = useHistorySnapshot()
  const { enterScreeningFromStart } = useScreening()
  const { scaleCanvas, resetCanvas } = useScaleCanvas()

  let suppressDirty = true
  let inHistoryReplay = false
  let lastEmittedDirty = false
  let cleanSnapshotKey: number | null = null
  let currentSnapshotKey: number | null = null
  let metadataDirty = false
  let pendingSlideEdit = false
  let selectionTimer: number | null = null
  let lastFocusSent = 0

  const NON_MUTATING_SLIDES_ACTIONS = new Set(['updateSlideIndex', 'setTemplates'])
  const METADATA_SLIDES_ACTIONS = new Set(['setTitle', 'setTheme', 'setViewportSize', 'setViewportRatio'])

  const emitDirty = (dirty: boolean) => {
    if (dirty === lastEmittedDirty) return
    lastEmittedDirty = dirty
    postToHost({ type: 'dirty', dirty })
  }

  const refreshCurrentSnapshotKey = async (): Promise<number | null> => {
    try {
      const keys = await db.snapshots.orderBy('id').keys()
      const idx = snapshotStore.snapshotCursor
      const key = idx >= 0 && idx < keys.length ? Number(keys[idx]) : null
      currentSnapshotKey = key
      return key
    }
    catch {
      return null
    }
  }

  const syncDirtyFromSnapshots = async () => {
    if (suppressDirty) return
    const key = await refreshCurrentSnapshotKey()
    const isDirty = metadataDirty || pendingSlideEdit || cleanSnapshotKey === null || key !== cleanSnapshotKey
    emitDirty(isDirty)
  }

  const resetCleanBaseline = async () => {
    metadataDirty = false
    pendingSlideEdit = false
    await snapshotStore.initSnapshotDatabase()
    cleanSnapshotKey = await refreshCurrentSnapshotKey()
    lastEmittedDirty = false
    postToHost({ type: 'dirty', dirty: false })
  }

  const emitSelectionAndViewState = () => {
    const slideIdx = slidesStore.slideIndex
    const total = slidesStore.slides.length
    const slide = slidesStore.currentSlide
    if (!slide || total === 0) {
      postToHost({ type: 'selection', selection: null })
      return
    }

    const activeEls = mainStore.activeElementList
    let text = activeEls
      .map(extractElementText)
      .filter(Boolean)
      .join('\n')
      .slice(0, 4000)

    if (!text) {
      const slideTexts = slide.elements
        .map(extractElementText)
        .filter(Boolean)
        .slice(0, 4)
      const notes = slide.remark ? stripHtml(slide.remark) : ''
      if (notes) slideTexts.push(`Notes: ${notes}`)
      text = slideTexts.join('\n').slice(0, 4000)
    }

    const firstHeading = slide.elements
      .map(extractElementText)
      .find(s => s.length > 0) || ''
    const previewTitle = firstHeading.length > 36 ? `${firstHeading.slice(0, 36)}…` : firstHeading
    const label = previewTitle
      ? `Slide ${slideIdx + 1} / ${total} · "${previewTitle}"`
      : `Slide ${slideIdx + 1} / ${total}`

    const selection: OfficeSelectionInfo = {
      kind: 'slide-selection',
      anchor: `slide${slideIdx + 1}`,
      label,
      text,
    }
    postToHost({ type: 'selection', selection })
    postToHost({
      type: 'view-state',
      state: {
        slideIndex: slideIdx,
        canvasPercentage: mainStore.canvasPercentage,
      },
    })
  }

  const scheduleSelectionEmit = () => {
    if (selectionTimer !== null) window.clearTimeout(selectionTimer)
    selectionTimer = window.setTimeout(() => {
      selectionTimer = null
      emitSelectionAndViewState()
    }, 80)
  }

  // Track snapshot-driven edits, undo, and redo cleanly.
  const unsubscribeSnapshotAction = snapshotStore.$onAction(({ name, after, onError }) => {
    if (name !== 'addSnapshot' && name !== 'unDo' && name !== 'reDo') return
    const isReplay = name === 'unDo' || name === 'reDo'
    if (isReplay) inHistoryReplay = true
    after(() => {
      if (isReplay) inHistoryReplay = false
      if (suppressDirty) return
      pendingSlideEdit = false
      void syncDirtyFromSnapshots()
      scheduleSelectionEmit()
    })
    onError(() => {
      if (isReplay) inHistoryReplay = false
    })
  })

  // Track real document-mutating actions on slidesStore while ignoring
  // navigation (`updateSlideIndex`), template lists, and undo/redo replay.
  const unsubscribeSlidesAction = slidesStore.$onAction(({ name, after }) => {
    if (NON_MUTATING_SLIDES_ACTIONS.has(name)) return
    after(() => {
      if (suppressDirty || inHistoryReplay) return
      if (METADATA_SLIDES_ACTIONS.has(name)) {
        metadataDirty = true
      }
      else {
        pendingSlideEdit = true
      }
      emitDirty(true)
      scheduleSelectionEmit()
    })
  })

  const stopWatchSelection = watch(
    () => [
      slidesStore.slideIndex,
      slidesStore.slides.length,
      mainStore.activeElementIdList.join(','),
      mainStore.handleElementId,
      mainStore.canvasPercentage,
    ],
    () => scheduleSelectionEmit(),
  )

  const loadPayload = async (
    file: { name: string; ext: string },
    payload: OfficeLoadPayload,
    restoreSlideIndex?: number,
  ): Promise<{ slideCount: number; warnings?: string[] }> => {
    suppressDirty = true
    try {
      cancelHistorySnapshot()
      mainStore.setActiveElementIdList([])
      let warnings: string[] | undefined

      if (payload.format === 'bytes') {
        if (payload.buffer.byteLength === 0) {
          slidesStore.setSlides([{ id: nanoid(10), elements: [], background: { type: 'solid', color: '#ffffff' } }])
        }
        else {
          await importPPTXBuffer(payload.buffer, { cover: true, skipSnapshot: true })
        }
      }
      else if (payload.format === 'legacy-slides') {
        const built = buildLegacySlides(payload.payload)
        slidesStore.setViewportSize(built.width)
        slidesStore.setViewportRatio(built.ratio)
        slidesStore.setSlides(built.slides)
        warnings = payload.payload.warnings
      }
      else if (payload.format === 'url') {
        const res = await fetch(payload.url)
        if (!res.ok) throw new Error(`Failed to fetch presentation (${res.status})`)
        const buf = await res.arrayBuffer()
        await importPPTXBuffer(buf, { cover: true, skipSnapshot: true })
      }
      else {
        throw new Error(`Unsupported presentation payload format: ${payload.format}`)
      }

      if (!slidesStore.slides.length) {
        slidesStore.setSlides([{ id: nanoid(10), elements: [], background: { type: 'solid', color: '#ffffff' } }])
      }

      slidesStore.setTitle(stripExtension(file.name))
      const targetIdx =
        typeof restoreSlideIndex === 'number' && Number.isFinite(restoreSlideIndex)
          ? Math.max(0, Math.min(slidesStore.slides.length - 1, Math.floor(restoreSlideIndex)))
          : 0
      slidesStore.updateSlideIndex(targetIdx)

      await resetCleanBaseline()
      scheduleSelectionEmit()
      return { slideCount: slidesStore.slides.length, warnings }
    }
    finally {
      suppressDirty = false
    }
  }

  // Capture-phase keyboard shortcut bridge so Byndery host chords win over
  // PPTist's own Mod+P / Mod+L / browser defaults without breaking CJK IME.
  const onKeydownCapture = (e: KeyboardEvent) => {
    const chord = matchBridgedHostChord(e)
    if (!chord) return
    e.preventDefault()
    e.stopImmediatePropagation()
    postToHost({ type: 'shortcut', chord })
  }

  const notifyHostFocus = () => {
    const now = Date.now()
    if (now - lastFocusSent < 120) return
    lastFocusSent = now
    postToHost({ type: 'focus' })
  }

  const onMessage = async (event: MessageEvent) => {
    if (event.source !== window.parent) return
    if (lockedHostOrigin && event.origin !== lockedHostOrigin) return
    if (!isBridgeMessage(event.data)) return
    const msg = event.data as OfficeHostMessage
    if (activeSessionId && msg.sessionId !== activeSessionId) return

    // Pin host origin on first valid message if hash omitted it.
    if (!lockedHostOrigin && event.origin && event.origin !== 'null') {
      lockedHostOrigin = event.origin
    }

    switch (msg.type) {
      case 'init': {
        applyBynderyTheme(msg.theme)
        const vs = msg.viewState as { slideIndex?: number } | undefined
        try {
          const meta = await loadPayload(msg.file, msg.payload, vs?.slideIndex)
          postToHost({ type: 'loaded', reqId: msg.reqId, ok: true, meta })
        }
        catch (err) {
          postToHost({
            type: 'loaded',
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        break
      }

      case 'reload': {
        const prevIdx = slidesStore.slideIndex
        try {
          const meta = await loadPayload(msg.file, msg.payload, prevIdx)
          postToHost({ type: 'loaded', reqId: msg.reqId, ok: true, meta })
        }
        catch (err) {
          postToHost({
            type: 'loaded',
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        break
      }

      case 'request-save': {
        try {
          const active = document.activeElement as HTMLElement | null
          if (active && typeof active.blur === 'function') active.blur()
          await new Promise(resolve => window.setTimeout(resolve, 16))
          await flushHistorySnapshots()

          const buffer = await exportPPTXBuffer(slidesStore.slides, false, false)
          const ext = (msg.targetExt || 'pptx').replace(/^\./, '').toLowerCase()
          postToHost(
            {
              type: 'save-result',
              reqId: msg.reqId,
              ok: true,
              payload: { format: 'bytes', ext, buffer },
            },
            [buffer],
          )
        }
        catch (err) {
          postToHost({
            type: 'save-result',
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        break
      }

      case 'mark-saved': {
        metadataDirty = false
        pendingSlideEdit = false
        cleanSnapshotKey = await refreshCurrentSnapshotKey()
        emitDirty(false)
        break
      }

      case 'theme': {
        applyBynderyTheme(msg.theme)
        break
      }

      case 'command': {
        switch (msg.commandId) {
          case 'find':
            mainStore.setSearchPanelState(!mainStore.showSearchPanel)
            break
          case 'undo':
            void snapshotStore.unDo()
            break
          case 'redo':
            void snapshotStore.reDo()
            break
          case 'zoom-in':
            scaleCanvas('+')
            break
          case 'zoom-out':
            scaleCanvas('-')
            break
          case 'zoom-reset':
            resetCanvas()
            break
          case 'present':
            enterScreeningFromStart()
            break
          case 'print':
            mainStore.setDialogForExport('pdf')
            break
          case 'goto': {
            const rawSlide = typeof msg.args === 'number'
              ? msg.args
              : (msg.args as { slide?: number; line?: number } | undefined)?.slide ??
                (msg.args as { line?: number } | undefined)?.line
            if (typeof rawSlide === 'number' && Number.isFinite(rawSlide) && slidesStore.slides.length) {
              const idx = Math.max(0, Math.min(slidesStore.slides.length - 1, Math.floor(rawSlide) - 1))
              slidesStore.updateSlideIndex(idx)
            }
            break
          }
        }
        break
      }

      case 'focus': {
        window.focus()
        mainStore.setEditorareaFocus(true)
        break
      }

      case 'dispose': {
        suppressDirty = true
        if (selectionTimer !== null) window.clearTimeout(selectionTimer)
        cancelHistorySnapshot()
        unsubscribeSnapshotAction()
        unsubscribeSlidesAction()
        stopWatchSelection()
        window.removeEventListener('keydown', onKeydownCapture, true)
        window.removeEventListener('pointerdown', notifyHostFocus, true)
        window.removeEventListener('focusin', notifyHostFocus, true)
        window.removeEventListener('message', onMessage)
        try {
          await db.delete()
        }
        catch {
          // Ignore IndexedDB cleanup failures on abrupt teardown.
        }
        postToHost({ type: 'disposed', reqId: msg.reqId })
        break
      }
    }
  }

  window.addEventListener('keydown', onKeydownCapture, true)
  window.addEventListener('pointerdown', notifyHostFocus, true)
  window.addEventListener('focusin', notifyHostFocus, true)
  window.addEventListener('message', onMessage)

  postToHost(
    {
      type: 'ready',
      engineId: 'pptist',
      engineVersion: '2.0.0',
      capabilities: {
        canEdit: true,
        canExportPdf: true,
        canPresent: true,
        darkDocumentToggle: false,
        supportedSaveExts: ['pptx'],
      },
    },
    undefined,
    true,
  )
}
