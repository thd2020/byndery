// In-place Studio Audio Player Mode.
// Renders an interactive Canvas waveform decoded via Web Audio API (with
// graceful progress bar fallback), transport controls, playback rate, loop,
// volume/mute, and probe/ID3 metadata strip.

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

const MAX_WAVEFORM_BYTES = 25 * 1024 * 1024
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]

interface StashedAudioState {
  currentTime: number
  volume: number
  muted: boolean
  playbackRate: number
  loop: boolean
}

function formatBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00'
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

export function createAudioPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let reloadNonce = 0

  let volume = 0.85
  let muted = false
  let playbackRate = 1
  let loop = false
  let savedTime = 0
  let duration = 0
  let peaks: Float32Array | null = null
  let waveStatus: 'loading' | 'ready' | 'fallback' = 'loading'
  let waveNote = 'Decoding waveform…'
  let hoverRatio: number | null = null
  let scrubbing = false
  let errorMsg: string | null = null

  let audioCtx: AudioContext | null = null
  let decodeAbort: AbortController | null = null
  let decodeSeq = 0
  let rafId: number | null = null
  let resizeObserver: ResizeObserver | null = null

  // Mounted DOM
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let audioEl: HTMLAudioElement | null = null
  let canvasEl: HTMLCanvasElement | null = null
  let waveWrapEl: HTMLDivElement | null = null
  let waveNoteEl: HTMLDivElement | null = null
  let hoverTimeEl: HTMLDivElement | null = null
  let playBtnEl: HTMLButtonElement | null = null
  let timeEl: HTMLSpanElement | null = null
  let muteBtnEl: HTMLButtonElement | null = null
  let volSliderEl: HTMLInputElement | null = null
  let loopBtnEl: HTMLButtonElement | null = null
  let tbLoopBtnEl: HTMLButtonElement | null = null
  let rateSelectEl: HTMLSelectElement | null = null
  let errorEl: HTMLDivElement | null = null
  let audioTitleEl: HTMLDivElement | null = null
  let audioSubEl: HTMLDivElement | null = null
  let metaStripEl: HTMLDivElement | null = null
  let cleanups: (() => void)[] = []

  function formatLabel(): string {
    if (doc.probe?.magicLabel) return doc.probe.magicLabel
    const ext = extensionOf(doc.path).toUpperCase()
    return ext || 'Audio'
  }

  function metaString(keys: string[]): string | null {
    const meta = doc.probe?.metadata
    if (!meta) return null
    for (const k of keys) {
      const v = meta[k]
      if (v != null && String(v).trim() !== '') return String(v).trim()
    }
    return null
  }

  function stopRaf(): void {
    if (rafId != null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
  }

  function startRaf(): void {
    if (rafId != null || disposed) return
    const tick = (): void => {
      rafId = null
      if (disposed || !audioEl) return
      drawWaveform()
      updateTimeReadout()
      if (!audioEl.paused && !audioEl.ended) {
        rafId = requestAnimationFrame(tick)
      }
    }
    rafId = requestAnimationFrame(tick)
  }

  function updateTimeReadout(): void {
    if (!timeEl) return
    const cur = audioEl ? audioEl.currentTime : savedTime
    const dur = audioEl && Number.isFinite(audioEl.duration) ? audioEl.duration : duration
    timeEl.textContent = `${formatTime(cur)} / ${formatTime(dur)}`
  }

  function updatePlayButton(): void {
    if (!playBtnEl) return
    const playing = !!audioEl && !audioEl.paused && !audioEl.ended
    playBtnEl.replaceChildren(svgIcon(playing ? 'pause' : 'play'))
    playBtnEl.title = playing ? 'Pause (Space)' : 'Play (Space)'
    playBtnEl.setAttribute('aria-label', playing ? 'Pause' : 'Play')
  }

  function updateLoopButtons(): void {
    if (loopBtnEl) loopBtnEl.setAttribute('aria-pressed', String(loop))
    if (tbLoopBtnEl) tbLoopBtnEl.setAttribute('aria-pressed', String(loop))
  }

  function updateMuteButton(): void {
    if (!muteBtnEl) return
    muteBtnEl.setAttribute('aria-pressed', String(muted || volume === 0))
    muteBtnEl.title = muted ? 'Unmute (M)' : 'Mute (M)'
  }

  function togglePlay(): void {
    if (!audioEl || errorMsg) return
    if (audioEl.paused || audioEl.ended) {
      void audioEl.play().catch((err) => {
        ctx.notify(`Playback failed: ${String(err)}`, 'error')
      })
    } else {
      audioEl.pause()
    }
  }

  function skipBy(delta: number): void {
    if (!audioEl) return
    const dur = Number.isFinite(audioEl.duration) ? audioEl.duration : duration
    const next = Math.max(0, Math.min(dur || Number.MAX_SAFE_INTEGER, audioEl.currentTime + delta))
    audioEl.currentTime = next
    savedTime = next
    drawWaveform()
    updateTimeReadout()
  }

  function seekToRatio(ratio: number): void {
    const clamped = Math.max(0, Math.min(1, ratio))
    const dur = audioEl && Number.isFinite(audioEl.duration) ? audioEl.duration : duration
    if (audioEl && dur > 0) {
      audioEl.currentTime = clamped * dur
      savedTime = audioEl.currentTime
    }
    drawWaveform()
    updateTimeReadout()
  }

  function setRate(next: number): void {
    playbackRate = next
    if (audioEl) audioEl.playbackRate = next
    if (rateSelectEl) rateSelectEl.value = String(next)
    updateStatus()
  }

  function toggleLoop(): void {
    loop = !loop
    if (audioEl) audioEl.loop = loop
    updateLoopButtons()
  }

  function toggleMute(): void {
    muted = !muted
    if (audioEl) audioEl.muted = muted
    if (volSliderEl) volSliderEl.value = muted ? '0' : String(volume)
    updateMuteButton()
  }

  function drawWaveform(): void {
    if (!canvasEl || !waveWrapEl) return
    const rect = waveWrapEl.getBoundingClientRect()
    const w = Math.max(1, Math.floor(rect.width))
    const hVal = Math.max(1, Math.floor(rect.height))
    const dpr = window.devicePixelRatio || 1

    if (canvasEl.width !== Math.round(w * dpr) || canvasEl.height !== Math.round(hVal * dpr)) {
      canvasEl.width = Math.round(w * dpr)
      canvasEl.height = Math.round(hVal * dpr)
    }

    const g = canvasEl.getContext('2d')
    if (!g) return
    g.save()
    g.scale(dpr, dpr)
    g.clearRect(0, 0, w, hVal)

    const cs = getComputedStyle(waveWrapEl)
    const accent = cs.getPropertyValue('--accent').trim() || '#2bb68b'
    const lineStrong = cs.getPropertyValue('--line-strong').trim() || '#444'
    const text3 = cs.getPropertyValue('--text-3').trim() || '#888'

    const dur = audioEl && Number.isFinite(audioEl.duration) ? audioEl.duration : duration
    const cur = audioEl ? audioEl.currentTime : savedTime
    const progress = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0
    const playX = progress * w
    const midY = hVal / 2

    if (peaks && peaks.length > 0) {
      const barCount = Math.min(peaks.length, Math.max(36, Math.floor(w / 4)))
      const step = w / barCount
      const barW = Math.max(1.5, step * 0.62)
      const maxAmp = hVal * 0.42

      for (let i = 0; i < barCount; i++) {
        const pIdx = Math.min(peaks.length - 1, Math.floor((i / barCount) * peaks.length))
        const amp = Math.max(2, peaks[pIdx] * maxAmp)
        const x = i * step + (step - barW) / 2
        const center = x + barW / 2
        if (center <= playX) {
          g.fillStyle = accent
        } else if (hoverRatio != null && center <= hoverRatio * w) {
          g.fillStyle = text3
        } else {
          g.fillStyle = lineStrong
        }
        const y = midY - amp
        g.beginPath()
        g.roundRect(x, y, barW, amp * 2, 1.5)
        g.fill()
      }
    } else {
      // Graceful animated / sleek progress bar fallback
      const trackH = 8
      const padX = 16
      const trackW = Math.max(20, w - padX * 2)
      const trackY = midY - trackH / 2
      g.fillStyle = lineStrong
      g.beginPath()
      g.roundRect(padX, trackY, trackW, trackH, 4)
      g.fill()

      if (hoverRatio != null) {
        g.fillStyle = text3
        g.globalAlpha = 0.35
        g.beginPath()
        g.roundRect(padX, trackY, trackW * hoverRatio, trackH, 4)
        g.fill()
        g.globalAlpha = 1
      }

      g.fillStyle = accent
      g.beginPath()
      g.roundRect(padX, trackY, trackW * progress, trackH, 4)
      g.fill()
    }

    // Playhead cursor line
    if (dur > 0) {
      g.fillStyle = accent
      g.fillRect(Math.max(0, Math.min(w - 2, playX - 1)), 6, 2, hVal - 12)
    }

    g.restore()
  }

  async function decodeWaveform(url: string): Promise<void> {
    decodeAbort?.abort()
    const ctrl = new AbortController()
    decodeAbort = ctrl
    const seq = ++decodeSeq

    const fileSize = doc.size ?? doc.probe?.size ?? 0
    if (fileSize > MAX_WAVEFORM_BYTES) {
      peaks = null
      waveStatus = 'fallback'
      waveNote = 'Large file (>25 MB) — streaming mode'
      if (waveNoteEl) {
        waveNoteEl.textContent = waveNote
        waveNoteEl.hidden = false
      }
      drawWaveform()
      return
    }

    waveStatus = 'loading'
    waveNote = 'Decoding waveform…'
    if (waveNoteEl) {
      waveNoteEl.textContent = waveNote
      waveNoteEl.hidden = false
    }

    try {
      const resp = await fetch(url, { signal: ctrl.signal })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const buf = await resp.arrayBuffer()
      if (seq !== decodeSeq || disposed) return

      const AudioCtxCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AudioCtxCtor) throw new Error('AudioContext unavailable')
      if (!audioCtx || audioCtx.state === 'closed') {
        audioCtx = new AudioCtxCtor()
      }

      const decoded = await audioCtx.decodeAudioData(buf.slice(0))
      if (seq !== decodeSeq || disposed) return

      const bins = 220
      const ch0 = decoded.getChannelData(0)
      const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null
      const blockSize = Math.max(1, Math.floor(ch0.length / bins))
      const out = new Float32Array(bins)
      let globalMax = 0.001

      for (let i = 0; i < bins; i++) {
        const start = i * blockSize
        const end = Math.min(ch0.length, start + blockSize)
        const stride = Math.max(1, Math.floor((end - start) / 128))
        let peak = 0
        for (let j = start; j < end; j += stride) {
          const v0 = Math.abs(ch0[j])
          const v1 = ch1 ? Math.abs(ch1[j]) : 0
          const v = v0 > v1 ? v0 : v1
          if (v > peak) peak = v
        }
        out[i] = peak
        if (peak > globalMax) globalMax = peak
      }
      for (let i = 0; i < bins; i++) out[i] = out[i] / globalMax

      peaks = out
      if (!duration && Number.isFinite(decoded.duration)) {
        duration = decoded.duration
      }
      waveStatus = 'ready'
      waveNote = ''
      if (waveNoteEl) waveNoteEl.hidden = true
      drawWaveform()
      updateTimeReadout()
      updateStatus()
    } catch {
      if (seq !== decodeSeq || disposed || ctrl.signal.aborted) return
      peaks = null
      waveStatus = 'fallback'
      waveNote = 'Click bar to seek'
      if (waveNoteEl) {
        waveNoteEl.textContent = waveNote
        waveNoteEl.hidden = false
      }
      drawWaveform()
    }
  }

  function loadAudioSource(): void {
    if (!audioEl) return
    errorMsg = null
    if (errorEl) errorEl.hidden = true
    const url = mediaUrl(doc.path, doc.mtime, reloadNonce)
    audioEl.src = url
    audioEl.volume = volume
    audioEl.muted = muted
    audioEl.playbackRate = playbackRate
    audioEl.loop = loop
    audioEl.load()
    void decodeWaveform(url)
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const lp = h('button', 'ed-tb-btn ed-tb-icon')
    lp.type = 'button'
    lp.title = 'Toggle Loop (L)'
    lp.setAttribute('aria-label', 'Toggle Loop')
    lp.setAttribute('aria-pressed', String(loop))
    lp.append(svgIcon('refresh', 'ed-tb-ic'))
    lp.addEventListener('click', () => toggleLoop())
    tbLoopBtnEl = lp

    const extBtn = h('button', 'ed-tb-btn ed-tb-icon')
    extBtn.type = 'button'
    extBtn.title = 'Open in External Player'
    extBtn.setAttribute('aria-label', 'Open Externally')
    extBtn.append(svgIcon('external', 'ed-tb-ic'))
    extBtn.addEventListener('click', () => ctx.openExternal(doc.path))

    toolbar.append(lp, extBtn)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    items.append(h('span', 'ed-status-item ed-status-lang', formatLabel()))
    if (duration > 0) items.append(h('span', 'ed-status-item', formatTime(duration)))
    const sr = doc.probe?.metadata?.sampleRate
    const ch = doc.probe?.metadata?.channels
    if (sr != null) {
      const n = Number(sr)
      items.append(h('span', 'ed-status-item', Number.isFinite(n) && n >= 1000 ? `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)} kHz` : `${sr} Hz`))
    }
    if (ch != null) {
      const c = Number(ch)
      items.append(h('span', 'ed-status-item', c === 1 ? 'Mono' : c === 2 ? 'Stereo' : `${ch} ch`))
    }
    if (playbackRate !== 1) items.append(h('span', 'ed-status-item', `${playbackRate}×`))
    items.append(h('span', 'ed-status-item', formatBytes(doc.size ?? doc.probe?.size)))
    slots.status.replaceChildren(items)
  }

  function renderMetaStrip(strip: HTMLElement): void {
    strip.replaceChildren()
    const addChip = (label: string, val: string): void => {
      const chip = h('span', 'pv-meta-chip')
      chip.append(h('span', '', label), h('strong', '', val))
      strip.append(chip)
    }

    addChip('Format', formatLabel())
    const meta = doc.probe?.metadata ?? {}
    if (meta.sampleRate != null) {
      const n = Number(meta.sampleRate)
      addChip('Sample Rate', Number.isFinite(n) ? `${n.toLocaleString()} Hz` : String(meta.sampleRate))
    }
    if (meta.channels != null) {
      const c = Number(meta.channels)
      addChip('Channels', c === 1 ? 'Mono (1)' : c === 2 ? 'Stereo (2)' : String(meta.channels))
    }
    const bitDepth = meta.bitDepth ?? meta.bitsPerSample
    if (bitDepth != null) addChip('Bit Depth', `${bitDepth}-bit`)
    if (meta.bitrate != null) addChip('Bitrate', `${meta.bitrate} kbps`)
    if (meta.artist) addChip('Artist', String(meta.artist))
    if (meta.album) addChip('Album', String(meta.album))
    if (meta.year) addChip('Year', String(meta.year))
    addChip('Size', formatBytes(doc.size ?? doc.probe?.size))
  }

  function renderHeaderAndMeta(): void {
    const id3Title = metaString(['title', 'Title'])
    const id3Artist = metaString(['artist', 'Artist'])
    const id3Album = metaString(['album', 'Album'])
    if (audioTitleEl) audioTitleEl.textContent = id3Title || basename(doc.path)
    if (audioSubEl) {
      const subParts = [id3Artist, id3Album].filter(Boolean)
      audioSubEl.textContent = subParts.length
        ? subParts.join(' · ')
        : `${formatLabel()} · ${formatBytes(doc.size ?? doc.probe?.size)}`
    }
    if (metaStripEl) renderMetaStrip(metaStripEl)
  }

  function clearCleanups(): void {
    stopRaf()
    decodeAbort?.abort()
    decodeAbort = null
    for (const fn of cleanups) fn()
    cleanups = []
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
  }

  const instance: EditorModeInstance = {
    modeId: 'audio-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()
      clearCleanups()

      const root = h('div', 'pv-root pv-audio-root')
      root.tabIndex = 0
      rootEl = root

      const card = h('div', 'pv-audio-card')

      // Header
      const head = h('div', 'pv-audio-head')
      const art = h('div', 'pv-audio-art')
      art.append(svgIcon('fileAudio'))
      const metaHead = h('div', 'pv-audio-meta-head')
      const titleElNode = h('div', 'pv-audio-title', '')
      const subElNode = h('div', 'pv-audio-subtitle', '')
      audioTitleEl = titleElNode
      audioSubEl = subElNode
      metaHead.append(titleElNode, subElNode)
      head.append(art, metaHead)

      // Hidden HTMLAudioElement
      const audio = document.createElement('audio')
      audio.preload = 'metadata'
      audioEl = audio

      // Waveform
      const waveWrap = h('div', 'pv-wave-wrap')
      waveWrap.title = 'Click or drag to seek'
      const canvas = document.createElement('canvas')
      canvas.className = 'pv-wave-canvas'
      const note = h('div', 'pv-wave-note', waveNote)
      note.hidden = waveStatus === 'ready'
      const hoverTime = h('div', 'pv-wave-hover-time')
      hoverTime.hidden = true
      waveWrap.append(canvas, note, hoverTime)
      waveWrapEl = waveWrap
      canvasEl = canvas
      waveNoteEl = note
      hoverTimeEl = hoverTime

      // Controls row
      const controls = h('div', 'pv-audio-controls')

      const backBtn = h('button', 'pv-btn pv-btn-ghost')
      backBtn.type = 'button'
      backBtn.title = 'Back 5 seconds (Left Arrow)'
      backBtn.append(svgIcon('rotateCcw', 'pv-ic-xs'), h('span', '', '-5s'))
      backBtn.addEventListener('click', () => skipBy(-5))

      const playBtn = h('button', 'pv-audio-play-btn')
      playBtn.type = 'button'
      playBtn.addEventListener('click', () => togglePlay())
      playBtnEl = playBtn
      updatePlayButton()

      const fwdBtn = h('button', 'pv-btn pv-btn-ghost')
      fwdBtn.type = 'button'
      fwdBtn.title = 'Forward 5 seconds (Right Arrow)'
      fwdBtn.append(h('span', '', '+5s'), svgIcon('rotateCw', 'pv-ic-xs'))
      fwdBtn.addEventListener('click', () => skipBy(5))

      const timeReadout = h('span', 'pv-audio-time', '00:00 / 00:00')
      timeEl = timeReadout

      const rateSel = h('select', 'pv-select')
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
      rateSelectEl = rateSel

      const lpBtn = h('button', 'pv-icon-btn')
      lpBtn.type = 'button'
      lpBtn.title = 'Loop playback (L)'
      lpBtn.setAttribute('aria-pressed', String(loop))
      lpBtn.append(svgIcon('refresh', 'pv-ic'))
      lpBtn.addEventListener('click', () => toggleLoop())
      loopBtnEl = lpBtn

      const volWrap = h('div', 'pv-audio-vol')
      const muteBtn = h('button', 'pv-icon-btn')
      muteBtn.type = 'button'
      muteBtn.append(svgIcon('volume', 'pv-ic'))
      muteBtn.addEventListener('click', () => toggleMute())
      muteBtnEl = muteBtn
      updateMuteButton()

      const volSlider = h('input', 'pv-slider')
      volSlider.type = 'range'
      volSlider.min = '0'
      volSlider.max = '1'
      volSlider.step = '0.02'
      volSlider.value = muted ? '0' : String(volume)
      volSlider.title = 'Volume'
      volSlider.setAttribute('data-own-keys', '1')
      volSlider.addEventListener('input', () => {
        const next = Number(volSlider.value)
        volume = next
        muted = next === 0
        if (audioEl) {
          audioEl.volume = volume
          audioEl.muted = muted
        }
        updateMuteButton()
      })
      volSliderEl = volSlider
      volWrap.append(muteBtn, volSlider)

      controls.append(backBtn, playBtn, fwdBtn, timeReadout, h('span', 'pv-bar-spacer'), rateSel, lpBtn, volWrap)

      // Error notice (hidden by default)
      const errBanner = h('div', 'pv-error-banner')
      errBanner.hidden = true
      errorEl = errBanner

      // Metadata strip
      const strip = h('div', 'pv-meta-strip')
      metaStripEl = strip
      renderHeaderAndMeta()

      card.append(head, errBanner, waveWrap, controls, strip, audio)
      root.append(card)
      host.replaceChildren(root)

      // Audio element events
      const onLoadedMeta = (): void => {
        if (Number.isFinite(audio.duration)) duration = audio.duration
        if (savedTime > 0 && savedTime < duration) {
          audio.currentTime = savedTime
        }
        updateTimeReadout()
        drawWaveform()
        updateStatus()
      }
      const onPlay = (): void => {
        updatePlayButton()
        startRaf()
      }
      const onPause = (): void => {
        savedTime = audio.currentTime
        updatePlayButton()
        stopRaf()
        drawWaveform()
        updateTimeReadout()
      }
      const onEnded = (): void => {
        updatePlayButton()
        stopRaf()
        drawWaveform()
        updateTimeReadout()
      }
      const onTimeUpdate = (): void => {
        savedTime = audio.currentTime
        if (rafId == null) {
          updateTimeReadout()
          drawWaveform()
        }
      }
      const onAudioError = (): void => {
        errorMsg = 'This audio codec is not supported by the embedded player.'
        errBanner.hidden = false
        errBanner.replaceChildren(
          svgIcon('alertCircle', 'pv-ic'),
          h('span', '', errorMsg)
        )
        const openBtn = h('button', 'pv-btn')
        openBtn.type = 'button'
        openBtn.textContent = 'Open Externally'
        openBtn.style.marginLeft = 'auto'
        openBtn.addEventListener('click', () => ctx.openExternal(doc.path))
        errBanner.append(openBtn)
      }

      audio.addEventListener('loadedmetadata', onLoadedMeta)
      audio.addEventListener('play', onPlay)
      audio.addEventListener('pause', onPause)
      audio.addEventListener('ended', onEnded)
      audio.addEventListener('timeupdate', onTimeUpdate)
      audio.addEventListener('error', onAudioError)

      // Waveform pointer scrubbing
      const ratioFromEvent = (e: PointerEvent): number => {
        const r = waveWrap.getBoundingClientRect()
        return Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)))
      }
      const updateHover = (e: PointerEvent): void => {
        const ratio = ratioFromEvent(e)
        hoverRatio = ratio
        const dur = Number.isFinite(audio.duration) ? audio.duration : duration
        if (hoverTimeEl && dur > 0) {
          const r = waveWrap.getBoundingClientRect()
          const clampedPx = Math.max(24, Math.min(r.width - 24, ratio * r.width))
          hoverTimeEl.style.left = `${clampedPx}px`
          hoverTimeEl.textContent = formatTime(ratio * dur)
          hoverTimeEl.hidden = false
        }
        drawWaveform()
      }
      const onWaveDown = (e: PointerEvent): void => {
        if (e.button !== 0) return
        root.focus()
        scrubbing = true
        waveWrap.setPointerCapture(e.pointerId)
        seekToRatio(ratioFromEvent(e))
        updateHover(e)
      }
      const onWaveMove = (e: PointerEvent): void => {
        updateHover(e)
        if (scrubbing) seekToRatio(ratioFromEvent(e))
      }
      const onWaveUp = (e: PointerEvent): void => {
        if (!scrubbing) return
        scrubbing = false
        if (waveWrap.hasPointerCapture(e.pointerId)) waveWrap.releasePointerCapture(e.pointerId)
      }
      const onWaveLeave = (): void => {
        if (scrubbing) return
        hoverRatio = null
        if (hoverTimeEl) hoverTimeEl.hidden = true
        drawWaveform()
      }
      const onKeyDown = (e: KeyboardEvent): void => {
        const tag = (e.target as HTMLElement | null)?.tagName
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
        if (e.code === 'Space') {
          e.preventDefault()
          togglePlay()
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault()
          skipBy(-5)
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          skipBy(5)
        } else if (e.key === 'm' || e.key === 'M') {
          e.preventDefault()
          toggleMute()
        } else if (e.key === 'l' || e.key === 'L') {
          e.preventDefault()
          toggleLoop()
        }
      }

      waveWrap.addEventListener('pointerdown', onWaveDown)
      waveWrap.addEventListener('pointermove', onWaveMove)
      waveWrap.addEventListener('pointerup', onWaveUp)
      waveWrap.addEventListener('pointercancel', onWaveUp)
      waveWrap.addEventListener('pointerleave', onWaveLeave)
      root.addEventListener('keydown', onKeyDown)

      cleanups.push(() => {
        audio.removeEventListener('loadedmetadata', onLoadedMeta)
        audio.removeEventListener('play', onPlay)
        audio.removeEventListener('pause', onPause)
        audio.removeEventListener('ended', onEnded)
        audio.removeEventListener('timeupdate', onTimeUpdate)
        audio.removeEventListener('error', onAudioError)
        waveWrap.removeEventListener('pointerdown', onWaveDown)
        waveWrap.removeEventListener('pointermove', onWaveMove)
        waveWrap.removeEventListener('pointerup', onWaveUp)
        waveWrap.removeEventListener('pointercancel', onWaveUp)
        waveWrap.removeEventListener('pointerleave', onWaveLeave)
        root.removeEventListener('keydown', onKeyDown)
      })

      resizeObserver = new ResizeObserver(() => {
        if (!disposed) drawWaveform()
      })
      resizeObserver.observe(waveWrap)

      renderToolbar(nextSlots.toolbar)
      updateStatus()
      loadAudioSource()
    },

    unmount(): void {
      clearCleanups()
      if (audioEl) {
        savedTime = audioEl.currentTime
        audioEl.pause()
        audioEl.removeAttribute('src')
        audioEl.load()
        audioEl = null
      }
      scrubbing = false
      hoverRatio = null
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      canvasEl = null
      waveWrapEl = null
      waveNoteEl = null
      hoverTimeEl = null
      playBtnEl = null
      timeEl = null
      muteBtnEl = null
      volSliderEl = null
      loopBtnEl = null
      tbLoopBtnEl = null
      rateSelectEl = null
      errorEl = null
      audioTitleEl = null
      audioSubEl = null
      metaStripEl = null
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
        currentTime: audioEl ? audioEl.currentTime : savedTime,
        volume,
        muted,
        playbackRate,
        loop
      } satisfies StashedAudioState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedAudioState>
      if (typeof s.currentTime === 'number') savedTime = s.currentTime
      if (typeof s.volume === 'number') volume = Math.max(0, Math.min(1, s.volume))
      if (typeof s.muted === 'boolean') muted = s.muted
      if (typeof s.playbackRate === 'number') playbackRate = s.playbackRate
      if (typeof s.loop === 'boolean') loop = s.loop
      if (audioEl) {
        audioEl.volume = volume
        audioEl.muted = muted
        audioEl.playbackRate = playbackRate
        audioEl.loop = loop
      }
      if (volSliderEl) volSliderEl.value = muted ? '0' : String(volume)
      if (rateSelectEl) rateSelectEl.value = String(playbackRate)
      updateMuteButton()
      updateLoopButtons()
    },

    getText(): string {
      return ''
    },

    applyExternalChange(): void {},

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      reloadNonce++
      savedTime = 0
      peaks = null
      renderHeaderAndMeta()
      if (audioEl) loadAudioSource()
      updateStatus()
    },

    markSaved(): void {},

    focus(): void {
      rootEl?.focus()
    },

    goto(): void {},

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      return [
        { id: 'audio.togglePlay', label: 'Audio: Play / Pause', category: 'Preview', shortcut: 'Space', run: () => togglePlay() },
        { id: 'audio.back5', label: 'Audio: Skip Back 5s', category: 'Preview', run: () => skipBy(-5) },
        { id: 'audio.fwd5', label: 'Audio: Skip Forward 5s', category: 'Preview', run: () => skipBy(5) },
        { id: 'audio.toggleLoop', label: 'Audio: Toggle Loop', category: 'Preview', shortcut: 'L', run: () => toggleLoop() },
        { id: 'audio.toggleMute', label: 'Audio: Toggle Mute', category: 'Preview', shortcut: 'M', run: () => toggleMute() },
        { id: 'audio.openExternal', label: 'Audio: Open Externally', category: 'Preview', run: () => ctx.openExternal(doc.path) }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {
      drawWaveform()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      peaks = null
      if (audioCtx && audioCtx.state !== 'closed') {
        void audioCtx.close().catch(() => {})
      }
      audioCtx = null
    }
  }

  return instance
}
