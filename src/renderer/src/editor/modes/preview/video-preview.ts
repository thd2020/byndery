// In-place Video Player Mode.
// Streams local videos via HTTP Range-capable byndery-file:// URLs with
// Fit/Actual toggle, playback rate, loop, codec fallback notice, and clean pause on unmount.

import { basename } from '../../../../../shared/paths'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import {
  extensionOf,
  type EditorDocument,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes'

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]

interface StashedVideoState {
  currentTime: number
  scaleMode: 'fit' | 'actual'
  playbackRate: number
  loop: boolean
}

function formatBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '00:00'
  const whole = Math.floor(sec)
  const hrs = Math.floor(whole / 3600)
  const mins = Math.floor((whole % 3600) / 60)
  const secs = whole % 60
  const mm = String(mins).padStart(2, '0')
  const ss = String(secs).padStart(2, '0')
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`
}

function mediaUrl(path: string, mtime: number, nonce = 0): string {
  const base = api.fileUrl(path)
  if (!base || base.startsWith('data:') || base.startsWith('blob:')) return base
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}t=${mtime || Date.now()}${nonce ? `&r=${nonce}` : ''}`
}

export function createVideoPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let reloadNonce = 0

  let scaleMode: 'fit' | 'actual' = 'fit'
  let playbackRate = 1
  let loop = false
  let savedTime = 0
  let videoWidth = 0
  let videoHeight = 0
  let duration = 0

  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let stageEl: HTMLDivElement | null = null
  let videoEl: HTMLVideoElement | null = null
  let errorEl: HTMLDivElement | null = null
  let fitBtnEl: HTMLButtonElement | null = null
  let actualBtnEl: HTMLButtonElement | null = null
  let loopBtnEl: HTMLButtonElement | null = null
  let rateSelEl: HTMLSelectElement | null = null
  let cleanups: (() => void)[] = []

  function formatLabel(): string {
    if (doc.probe?.magicLabel) return doc.probe.magicLabel
    const ext = extensionOf(doc.path).toUpperCase()
    return ext || 'Video'
  }

  function applyScale(): void {
    if (stageEl) stageEl.dataset.scale = scaleMode
    if (fitBtnEl) fitBtnEl.setAttribute('aria-pressed', String(scaleMode === 'fit'))
    if (actualBtnEl) actualBtnEl.setAttribute('aria-pressed', String(scaleMode === 'actual'))
  }

  function setScale(next: 'fit' | 'actual'): void {
    scaleMode = next
    applyScale()
  }

  function setRate(next: number): void {
    playbackRate = next
    if (videoEl) videoEl.playbackRate = next
    if (rateSelEl) rateSelEl.value = String(next)
    updateStatus()
  }

  function toggleLoop(): void {
    loop = !loop
    if (videoEl) videoEl.loop = loop
    if (loopBtnEl) loopBtnEl.setAttribute('aria-pressed', String(loop))
  }

  function loadVideo(): void {
    if (!videoEl || !errorEl) return
    errorEl.hidden = true
    videoEl.hidden = false
    videoEl.src = mediaUrl(doc.path, doc.mtime, reloadNonce)
    videoEl.playbackRate = playbackRate
    videoEl.loop = loop
    videoEl.load()
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const fit = h('button', 'ed-tb-btn', 'Fit')
    fit.type = 'button'
    fit.title = 'Fit video to pane'
    fit.setAttribute('aria-pressed', String(scaleMode === 'fit'))
    fit.addEventListener('click', () => setScale('fit'))
    fitBtnEl = fit

    const actual = h('button', 'ed-tb-btn', '1:1')
    actual.type = 'button'
    actual.title = 'Actual video resolution'
    actual.setAttribute('aria-pressed', String(scaleMode === 'actual'))
    actual.addEventListener('click', () => setScale('actual'))
    actualBtnEl = actual

    const rateSel = h('select', 'pv-tb-select')
    rateSel.title = 'Playback speed'
    rateSel.setAttribute('data-own-keys', '1')
    for (const r of RATES) {
      const opt = document.createElement('option')
      opt.value = String(r)
      opt.textContent = `${r}×`
      if (r === playbackRate) opt.selected = true
      rateSel.append(opt)
    }
    rateSel.addEventListener('change', () => setRate(Number(rateSel.value) || 1))
    rateSelEl = rateSel

    const lp = h('button', 'ed-tb-btn ed-tb-icon')
    lp.type = 'button'
    lp.title = 'Loop video'
    lp.setAttribute('aria-label', 'Loop video')
    lp.setAttribute('aria-pressed', String(loop))
    lp.append(svgIcon('refresh', 'ed-tb-ic'))
    lp.addEventListener('click', () => toggleLoop())
    loopBtnEl = lp

    const extBtn = h('button', 'ed-tb-btn ed-tb-icon')
    extBtn.type = 'button'
    extBtn.title = 'Open in External Player'
    extBtn.setAttribute('aria-label', 'Open Externally')
    extBtn.append(svgIcon('external', 'ed-tb-ic'))
    extBtn.addEventListener('click', () => ctx.openExternal(doc.path))

    toolbar.append(fit, actual, rateSel, lp, extBtn)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    if (videoWidth > 0 && videoHeight > 0) {
      items.append(h('span', 'ed-status-item', `${videoWidth} × ${videoHeight}`))
    }
    if (duration > 0) {
      items.append(h('span', 'ed-status-item', formatDuration(duration)))
    }
    if (playbackRate !== 1) {
      items.append(h('span', 'ed-status-item', `${playbackRate}×`))
    }
    items.append(
      h('span', 'ed-status-item', formatBytes(doc.size ?? doc.probe?.size)),
      h('span', 'ed-status-item ed-status-lang', formatLabel())
    )
    slots.status.replaceChildren(items)
  }

  function clearCleanups(): void {
    for (const fn of cleanups) fn()
    cleanups = []
  }

  const instance: EditorModeInstance = {
    modeId: 'video-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()
      clearCleanups()

      const root = h('div', 'pv-root pv-video-root')
      root.tabIndex = 0
      rootEl = root

      const stage = h('div', 'pv-video-stage')
      stage.dataset.scale = scaleMode
      stageEl = stage

      const video = document.createElement('video')
      video.className = 'pv-video-el'
      video.controls = true
      video.preload = 'metadata'
      video.playsInline = true
      videoEl = video

      const err = h('div', 'pv-center-state')
      err.hidden = true
      errorEl = err

      const onMeta = (): void => {
        videoWidth = video.videoWidth || 0
        videoHeight = video.videoHeight || 0
        duration = Number.isFinite(video.duration) ? video.duration : 0
        if (savedTime > 0 && savedTime < duration) {
          video.currentTime = savedTime
        }
        updateStatus()
      }
      const onError = (): void => {
        video.hidden = true
        err.hidden = false
        err.replaceChildren(
          svgIcon('alertCircle'),
          h('div', 'pv-center-title', 'Unsupported video codec'),
          h(
            'div',
            'pv-center-sub',
            `${basename(doc.path)} uses a container or codec that this platform WebView cannot decode inline.`
          )
        )
        const openBtn = h('button', 'pv-btn pv-btn-primary')
        openBtn.type = 'button'
        openBtn.append(svgIcon('external', 'pv-ic'), h('span', '', 'Open Externally'))
        openBtn.addEventListener('click', () => ctx.openExternal(doc.path))
        err.append(openBtn)
      }
      const onRateChange = (): void => {
        playbackRate = video.playbackRate
        if (rateSelEl && RATES.includes(playbackRate)) rateSelEl.value = String(playbackRate)
        updateStatus()
      }

      video.addEventListener('loadedmetadata', onMeta)
      video.addEventListener('error', onError)
      video.addEventListener('ratechange', onRateChange)

      cleanups.push(() => {
        video.removeEventListener('loadedmetadata', onMeta)
        video.removeEventListener('error', onError)
        video.removeEventListener('ratechange', onRateChange)
      })

      stage.append(video, err)
      root.append(stage)
      host.replaceChildren(root)

      renderToolbar(nextSlots.toolbar)
      updateStatus()
      loadVideo()
    },

    unmount(): void {
      clearCleanups()
      if (videoEl) {
        savedTime = videoEl.currentTime
        videoEl.pause()
        videoEl.removeAttribute('src')
        videoEl.load()
        videoEl = null
      }
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      stageEl = null
      errorEl = null
      fitBtnEl = null
      actualBtnEl = null
      loopBtnEl = null
      rateSelEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },

    stashState(): unknown {
      return {
        currentTime: videoEl ? videoEl.currentTime : savedTime,
        scaleMode,
        playbackRate,
        loop
      } satisfies StashedVideoState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedVideoState>
      if (typeof s.currentTime === 'number') savedTime = s.currentTime
      if (s.scaleMode === 'fit' || s.scaleMode === 'actual') scaleMode = s.scaleMode
      if (typeof s.playbackRate === 'number') playbackRate = s.playbackRate
      if (typeof s.loop === 'boolean') loop = s.loop
      applyScale()
      if (videoEl) {
        videoEl.playbackRate = playbackRate
        videoEl.loop = loop
      }
      if (rateSelEl) rateSelEl.value = String(playbackRate)
      if (loopBtnEl) loopBtnEl.setAttribute('aria-pressed', String(loop))
    },

    getText(): string {
      return ''
    },

    applyExternalChange(): void {},

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      reloadNonce++
      savedTime = 0
      videoWidth = 0
      videoHeight = 0
      duration = 0
      if (videoEl) loadVideo()
      updateStatus()
    },

    markSaved(): void {},

    focus(): void {
      videoEl?.focus()
    },

    goto(): void {},

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      return [
        { id: 'video.fit', label: 'Video: Fit to Pane', category: 'Preview', run: () => setScale('fit') },
        { id: 'video.actual', label: 'Video: Actual Size (1:1)', category: 'Preview', run: () => setScale('actual') },
        { id: 'video.toggleLoop', label: 'Video: Toggle Loop', category: 'Preview', run: () => toggleLoop() },
        { id: 'video.openExternal', label: 'Video: Open Externally', category: 'Preview', run: () => ctx.openExternal(doc.path) }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
    }
  }

  return instance
}
