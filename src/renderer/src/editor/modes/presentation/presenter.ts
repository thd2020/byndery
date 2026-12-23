// Fullscreen Presenter Mode (F5 from start, Mod+Enter / Present from current slide).
// - Uses Fullscreen API with sleek in-window fullscreen overlay fallback.
// - Scales slide edge-to-edge on a pure black letterboxed stage.
// - Skips hidden slides (`slide.hidden === true`).
// - Supports ArrowRight/Space/PageDown/Click next, ArrowLeft/PageUp prev, Home/End,
//   `L` glowing red Laser Pointer, `N` translucent Presenter HUD (elapsed timer +
//   current slide speaker notes + next slide preview), and `Esc` clean exit.

import { h } from '../../../bridge'
import { svgIcon } from '../../../icons'
import type { PresentationDeck } from './model'
import { populateSlideSurface } from './slide-dom'

export interface PresenterLaunchOptions {
  deck: PresentationDeck
  startSlideIndex: number
  fromStart?: boolean
  onExit?: (lastSlideIndex: number) => void
}

export interface PresenterSession {
  close: () => void
}

function formatTimer(sec: number): string {
  const hrs = Math.floor(sec / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  const secs = sec % 60
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function launchPresenterMode(opts: PresenterLaunchOptions): PresenterSession {
  const { deck } = opts
  const visibleIndices = deck.slides
    .map((s, idx) => ({ hidden: s.hidden, idx }))
    .filter((it) => !it.hidden)
    .map((it) => it.idx)

  // If every slide in the deck is marked hidden, fall back to presenting all slides
  const sequence =
    visibleIndices.length > 0 ? visibleIndices : deck.slides.map((_, idx) => idx)

  let seqPos = 0
  if (!opts.fromStart) {
    const exactPos = sequence.indexOf(opts.startSlideIndex)
    if (exactPos >= 0) {
      seqPos = exactPos
    } else {
      const nextVis = sequence.findIndex((i) => i >= opts.startSlideIndex)
      seqPos = nextVis >= 0 ? nextVis : 0
    }
  }

  let laserOn = false
  let hudOpen = false
  let closed = false
  let elapsedSec = 0
  let timerPaused = false
  let controlsHideTimer: number | null = null

  const restoreFocusEl = document.activeElement as HTMLElement | null

  const overlay = h('div', 'pres-presenter-overlay')
  overlay.tabIndex = -1
  overlay.dataset.ownKeys = '1'
  overlay.setAttribute('role', 'dialog')
  overlay.setAttribute('aria-label', 'Fullscreen Presentation')

  const mainViewport = h('div', 'pres-presenter-viewport')
  const stageFrame = h('div', 'pres-presenter-frame')
  const slideSurface = h('div', 'pres-slide-surface pres-presenter-surface')
  stageFrame.append(slideSurface)

  const laserDot = h('div', 'pres-laser-dot')
  laserDot.hidden = true
  mainViewport.append(stageFrame, laserDot)

  // Translucent Presenter HUD (Speaker Notes + Elapsed Timer + Next Slide Preview)
  const hud = h('aside', 'pres-presenter-hud')
  hud.hidden = true

  const hudHead = h('div', 'pres-hud-head')
  const timerWrap = h('div', 'pres-hud-timer-wrap')
  const timerText = h('span', 'pres-hud-timer', '00:00')
  const pauseBtn = h('button', 'pres-hud-mini-btn', 'Pause')
  pauseBtn.type = 'button'
  const resetBtn = h('button', 'pres-hud-mini-btn', 'Reset')
  resetBtn.type = 'button'
  timerWrap.append(timerText, pauseBtn, resetBtn)

  const hudCloseBtn = h('button', 'pres-hud-close')
  hudCloseBtn.type = 'button'
  hudCloseBtn.title = 'Hide Presenter Notes (N)'
  hudCloseBtn.append(svgIcon('close', 'ic'))
  hudHead.append(timerWrap, hudCloseBtn)

  const hudCounter = h('div', 'pres-hud-counter')
  const notesHeading = h('div', 'pres-hud-sec-title', 'Speaker Notes')
  const notesBody = h('div', 'pres-hud-notes')

  const nextHeading = h('div', 'pres-hud-sec-title', 'Next Slide')
  const nextPreviewWrap = h('div', 'pres-hud-next-wrap')
  const nextPreviewSurface = h('div', 'pres-slide-surface pres-hud-next-surface')
  nextPreviewWrap.append(nextPreviewSurface)

  hud.append(hudHead, hudCounter, notesHeading, notesBody, nextHeading, nextPreviewWrap)

  // Auto-hiding floating control pill at bottom-left
  const pill = h('div', 'pres-presenter-pill')
  const prevBtn = h('button', 'pres-pill-btn')
  prevBtn.type = 'button'
  prevBtn.title = 'Previous Slide (←)'
  prevBtn.append(svgIcon('arrowLeft', 'ic'))

  const pillLabel = h('span', 'pres-pill-count')

  const nextBtn = h('button', 'pres-pill-btn')
  nextBtn.type = 'button'
  nextBtn.title = 'Next Slide (→ / Space)'
  nextBtn.append(svgIcon('arrowRight', 'ic'))

  const laserBtn = h('button', 'pres-pill-btn pres-pill-text', 'Laser (L)')
  laserBtn.type = 'button'
  laserBtn.setAttribute('aria-pressed', 'false')

  const notesBtn = h('button', 'pres-pill-btn pres-pill-text', 'Notes (N)')
  notesBtn.type = 'button'
  notesBtn.setAttribute('aria-pressed', 'false')

  const exitBtn = h('button', 'pres-pill-btn pres-pill-text', 'Exit (Esc)')
  exitBtn.type = 'button'

  pill.append(prevBtn, pillLabel, nextBtn, h('span', 'pres-pill-sep'), laserBtn, notesBtn, exitBtn)

  overlay.append(mainViewport, hud, pill)
  document.body.append(overlay)

  const currentDeckSlideIndex = (): number => sequence[seqPos] ?? 0

  const layoutStage = (): void => {
    if (closed) return
    const rect = mainViewport.getBoundingClientRect()
    const availW = Math.max(100, rect.width)
    const availH = Math.max(100, rect.height)
    const scale = Math.min(availW / deck.widthPt, availH / deck.heightPt)
    stageFrame.style.width = `${Math.round(deck.widthPt * scale)}px`
    stageFrame.style.height = `${Math.round(deck.heightPt * scale)}px`
    slideSurface.style.transform = `scale(${scale})`

    if (hudOpen && !nextPreviewWrap.hidden) {
      const nw = nextPreviewWrap.clientWidth || 240
      const nScale = nw / deck.widthPt
      nextPreviewWrap.style.height = `${Math.round(deck.heightPt * nScale)}px`
      nextPreviewSurface.style.transform = `scale(${nScale})`
    }
  }

  const renderCurrent = (): void => {
    const sIdx = currentDeckSlideIndex()
    const slide = deck.slides[sIdx]
    if (!slide) return

    populateSlideSurface(slideSurface, slide, deck, { interactive: false })

    const humanPos = `${seqPos + 1} / ${sequence.length}`
    pillLabel.textContent = humanPos
    prevBtn.disabled = seqPos <= 0
    nextBtn.disabled = seqPos >= sequence.length - 1

    hudCounter.textContent = `Slide ${sIdx + 1} of ${deck.slides.length}` + (sequence.length !== deck.slides.length ? ` (${humanPos} visible)` : '')
    notesBody.textContent = slide.notes.trim() || 'No speaker notes for this slide.'
    notesBody.classList.toggle('is-empty', !slide.notes.trim())

    const nextIdx = sequence[seqPos + 1]
    if (nextIdx !== undefined && deck.slides[nextIdx]) {
      nextHeading.textContent = `Up Next · Slide ${nextIdx + 1}`
      nextPreviewWrap.hidden = false
      populateSlideSurface(nextPreviewSurface, deck.slides[nextIdx], deck, { interactive: false })
    } else {
      nextHeading.textContent = 'End of presentation'
      nextPreviewWrap.hidden = true
    }

    layoutStage()
  }

  const stepSlide = (delta: number): void => {
    const next = Math.max(0, Math.min(sequence.length - 1, seqPos + delta))
    if (next !== seqPos) {
      seqPos = next
      renderCurrent()
    }
  }

  const toggleLaser = (): void => {
    laserOn = !laserOn
    overlay.classList.toggle('is-laser', laserOn)
    laserDot.hidden = !laserOn
    laserBtn.setAttribute('aria-pressed', String(laserOn))
  }

  const toggleHud = (): void => {
    hudOpen = !hudOpen
    hud.hidden = !hudOpen
    notesBtn.setAttribute('aria-pressed', String(hudOpen))
    requestAnimationFrame(layoutStage)
  }

  const revealControlsBriefly = (): void => {
    pill.classList.remove('is-idle')
    if (controlsHideTimer !== null) window.clearTimeout(controlsHideTimer)
    controlsHideTimer = window.setTimeout(() => {
      if (!closed) pill.classList.add('is-idle')
    }, 2400)
  }

  const timerInterval = window.setInterval(() => {
    if (!timerPaused && !closed) {
      elapsedSec++
      timerText.textContent = formatTimer(elapsedSec)
    }
  }, 1000)

  pauseBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    timerPaused = !timerPaused
    pauseBtn.textContent = timerPaused ? 'Resume' : 'Pause'
  })

  resetBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    elapsedSec = 0
    timerText.textContent = '00:00'
  })

  hudCloseBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleHud()
  })

  prevBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    stepSlide(-1)
  })
  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    stepSlide(1)
  })
  laserBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleLaser()
  })
  notesBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleHud()
  })
  exitBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    close()
  })

  mainViewport.addEventListener('click', (e) => {
    if (e.button === 0) stepSlide(1)
  })

  overlay.addEventListener('pointermove', (e) => {
    revealControlsBriefly()
    if (laserOn) {
      const r = mainViewport.getBoundingClientRect()
      laserDot.style.transform = `translate(${e.clientX - r.left - 8}px, ${e.clientY - r.top - 8}px)`
    }
  })

  const onKeyDown = (e: KeyboardEvent): void => {
    if (closed) return
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown' || e.key === 'Enter') {
      e.preventDefault()
      stepSlide(1)
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp' || e.key === 'Backspace') {
      e.preventDefault()
      stepSlide(-1)
    } else if (e.key === 'Home') {
      e.preventDefault()
      seqPos = 0
      renderCurrent()
    } else if (e.key === 'End') {
      e.preventDefault()
      seqPos = sequence.length - 1
      renderCurrent()
    } else if (e.key === 'l' || e.key === 'L') {
      e.preventDefault()
      toggleLaser()
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault()
      toggleHud()
    }
  }

  let enteredBrowserFullscreen = false
  const onFullscreenChange = (): void => {
    if (document.fullscreenElement === overlay) {
      enteredBrowserFullscreen = true
      layoutStage()
    } else if (enteredBrowserFullscreen && !document.fullscreenElement && !closed) {
      // User exited native browser fullscreen with Esc
      close()
    }
  }

  const resizeObs =
    typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => layoutStage()) : null
  resizeObs?.observe(mainViewport)
  window.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('fullscreenchange', onFullscreenChange)

  function close(): void {
    if (closed) return
    closed = true
    window.clearInterval(timerInterval)
    if (controlsHideTimer !== null) window.clearTimeout(controlsHideTimer)
    window.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('fullscreenchange', onFullscreenChange)
    resizeObs?.disconnect()

    if (document.fullscreenElement === overlay) {
      void document.exitFullscreen().catch(() => {})
    }
    overlay.remove()
    const finalIdx = currentDeckSlideIndex()
    opts.onExit?.(finalIdx)
    if (restoreFocusEl && document.contains(restoreFocusEl)) {
      restoreFocusEl.focus({ preventScroll: true })
    }
  }

  // Attempt native Fullscreen API; keep smooth in-window fullscreen overlay if blocked
  if (typeof overlay.requestFullscreen === 'function') {
    void overlay.requestFullscreen().catch(() => {
      layoutStage()
    })
  }

  overlay.focus({ preventScroll: true })
  renderCurrent()
  revealControlsBriefly()

  return { close }
}
