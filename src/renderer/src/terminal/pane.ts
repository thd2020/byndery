// Single xterm.js 6 PTY pane with binary Channel IPC, full VT/OSC handlers,
// WebGL + ligatures + clipboard + search + link addons, per-profile backgrounds,
// alternate-screen opaque floor, DECSET 1004 focus reporting, and zero-leak disposal.

import {
  Terminal,
  type FontWeight,
  type IBuffer,
  type IBufferLine,
  type IDecoration,
  type IDisposable,
  type ILink,
  type IMarker,
  type ITheme
} from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { SearchAddon } from '@xterm/addon-search'
import { ClipboardAddon, type IClipboardProvider } from '@xterm/addon-clipboard'
import { LigaturesAddon } from '@xterm/addon-ligatures'
import '@xterm/xterm/css/xterm.css'

import type { MenuItem, TermInfo } from '../../../shared/api'
import { t } from '../../../shared/i18n/index.ts'
import type {
  BackgroundAlign,
  BackgroundMode,
  BackgroundSettings,
  CursorStyle,
  Profile,
  SettingsState
} from '../../../shared/settings'
import {
  allSchemes,
  contrastRatio,
  defaultCursorForShell,
  defaultSchemeForShell,
  isLightHex,
  type TerminalPalette
} from '../../../shared/schemes'
import { findPaths } from '../../../shared/links'
import { unescapeCommandLine } from '../../../shared/history'
import {
  basename,
  convertPaste,
  fromDialect,
  isWindowsPath,
  join,
  normalize,
  quoteFor,
  relativeFrom,
  toDialect,
  type Dialect
} from '../../../shared/paths'
import { api, h, isMac } from '../bridge'
import { profileIconFor, svgIcon } from '../icons'
import {
  computeSurfaceAlpha,
  escapeCssUrl,
  hexWithAlpha,
  resolveBackgroundGradientCss,
  resolveBackgroundImageUrl,
  resolveEffectiveMaterial,
  resolveProfilePalette,
  terminalThemeForProfile
} from '../theme'
import { showToast } from '../toast'

const MIN_CONTRAST_RATIO = 4.5

/** One id per window load; combined with the PTY id it identifies a command history session. */
const RUN_ID = Math.random().toString(36).slice(2, 8)

export type PaneStatus = 'idle' | 'busy' | 'attention' | 'failed' | 'exited'

export interface PaneProgress {
  state: 'none' | 'normal' | 'error' | 'indeterminate' | 'paused'
  value: number
}

export interface PaneNotification {
  title: string
  body: string
  level: 'info' | 'attention' | 'error'
  source: 'osc9' | 'osc777' | 'osc99' | 'long-command' | 'bell'
}

export interface PaneHostCallbacks {
  getSettings: () => SettingsState
  getProfile: (id: string) => Profile | undefined
  getZoom: () => number
  isWindowFocused: () => boolean
  isTabActive: () => boolean
  isPaneActive: (paneId: string) => boolean
  canSplit: (dir: 'horizontal' | 'vertical') => boolean
  canZoom: () => boolean
  isZoomed: () => boolean
  isSearchOpen: () => boolean
  onFocus: (pane: TerminalPane) => void
  onCwdChange: (pane: TerminalPane) => void
  onTitleChange: (pane: TerminalPane) => void
  onStatusChange: (pane: TerminalPane) => void
  onProgressChange: (pane: TerminalPane) => void
  onCommandFinished: (pane: TerminalPane, code: number) => void
  onNotification: (pane: TerminalPane, notif: PaneNotification) => void
  onOpenLink: (req: { path: string; line?: number; col?: number }) => void
  onOpenLinkInIde: (req: { path: string; line?: number; col?: number }) => void
  onOpenSearch: () => void
  onCloseSearch: () => void
  onSearchStep: (dir: -1 | 1) => void
  onNewTab: () => void
  onNewAdminTab: () => void
  onSplit: (dir: 'horizontal' | 'vertical') => void
  onSplitAdmin: (dir: 'horizontal' | 'vertical') => void
  onToggleZoom: () => void
  onRestartPane: (pane: TerminalPane) => void
  onClosePane: (pane: TerminalPane) => void
  onStartFailed: (pane: TerminalPane, error: string, wasElevated: boolean) => void
  onReady: (pane: TerminalPane, info: TermInfo | null) => void
}

interface Mark {
  marker: IMarker
  deco?: IDecoration
  exit?: number
}

interface Osc99Pending {
  title: string
  body: string
  titleB64: string
  bodyB64: string
  urgency: 'info' | 'attention' | 'error'
  occasion: 'always' | 'unfocused' | 'invisible'
  size: number
}

const STAT_CACHE_LIMIT = 200
const STAT_CACHE_TTL_MS = 4000
const statCache = new Map<string, { at: number; p: Promise<{ dir: boolean } | null> }>()

function statCached(p: string): Promise<{ dir: boolean } | null> {
  const now = performance.now()
  const hit = statCache.get(p)
  if (hit && now - hit.at < STAT_CACHE_TTL_MS) {
    // Refresh LRU order.
    statCache.delete(p)
    statCache.set(p, hit)
    return hit.p
  }
  if (hit) statCache.delete(p)
  const pr = api.fs.stat(p).then(
    (s) => (s ? { dir: s.dir } : null),
    () => null
  )
  statCache.set(p, { at: now, p: pr })
  while (statCache.size > STAT_CACHE_LIMIT) {
    const oldest = statCache.keys().next().value
    if (oldest === undefined) break
    statCache.delete(oldest)
  }
  return pr
}

const monoFallback = (): string =>
  getComputedStyle(document.documentElement).getPropertyValue('--font-mono').replace(/['"]/g, '').trim()

function familyFor(profile: Profile | undefined): string {
  const parts: string[] = []
  const push = (raw: string): void => {
    for (const seg of raw.split(',')) {
      const t = seg.trim()
      if (t && !parts.includes(t)) parts.push(t)
    }
  }
  if (profile?.fontFamily) push(profile.fontFamily)
  for (const fb of profile?.fallbackFonts ?? []) push(fb)
  push(monoFallback())
  return parts.join(', ') || 'monospace'
}

const loadedFonts = new Map<string, Promise<unknown>>()

/** Clears cached font-load promises so newly installed dynamic pack fonts re-measure cleanly. */
export function clearTerminalFontCache(): void {
  loadedFonts.clear()
}

// Conservative WebGL2 context pool so hidden tabs never exhaust WebView2's context limit.
// On macOS, Byndery uses a transparent overlay WKWebView; xterm's WebGL2 canvas can composite
// completely blank on macOS WebKit (notably macOS Tahoe / Intel Metal drivers) while hiding DOM
// text rows, so macOS stays on xterm's built-in DOM renderer.
const USE_WEBGL = !isMac
const MAX_WEBGL_CONTEXTS = 6
const activeWebglPanes: TerminalPane[] = []

function removeFromWebglPool(pane: TerminalPane): void {
  const idx = activeWebglPanes.indexOf(pane)
  if (idx >= 0) activeWebglPanes.splice(idx, 1)
}

function touchWebglPool(pane: TerminalPane): void {
  removeFromWebglPool(pane)
  activeWebglPanes.push(pane)
}

export function evictHiddenWebglContexts(limit = MAX_WEBGL_CONTEXTS): void {
  while (activeWebglPanes.length > limit) {
    const candidate = activeWebglPanes.find((p) => !p.isTabCurrentlyActive())
    if (!candidate) break
    candidate.suspendWebgl()
  }
}

// Ref-counted modifier-key (`Ctrl` / `Cmd`) class toggle on `document.body` so link pointer
// cursors only activate when the user holds the link-open modifier key.
let modHeldRefs = 0
const onModKeyEvent = (e: KeyboardEvent): void => {
  document.body.classList.toggle('mod-held', isMac ? e.metaKey : e.ctrlKey)
}
const onModWindowBlur = (): void => {
  document.body.classList.remove('mod-held')
}
function retainModHeld(): void {
  if (++modHeldRefs === 1) {
    window.addEventListener('keydown', onModKeyEvent, true)
    window.addEventListener('keyup', onModKeyEvent, true)
    window.addEventListener('blur', onModWindowBlur)
  }
}
function releaseModHeld(): void {
  if (modHeldRefs > 0 && --modHeldRefs === 0) {
    window.removeEventListener('keydown', onModKeyEvent, true)
    window.removeEventListener('keyup', onModKeyEvent, true)
    window.removeEventListener('blur', onModWindowBlur)
    document.body.classList.remove('mod-held')
  }
}

let linkHintEl: HTMLDivElement | null = null
let linkHintOwner: TerminalPane | null = null

function showLinkHint(owner: TerminalPane, text: string, x: number, y: number): void {
  if (!linkHintEl) {
    linkHintEl = h('div', 'term-link-hint')
    document.body.append(linkHintEl)
  }
  linkHintOwner = owner
  linkHintEl.textContent = text
  linkHintEl.hidden = false
  const w = linkHintEl.offsetWidth || 180
  const left = Math.max(8, Math.min(x + 12, window.innerWidth - w - 8))
  const top = Math.max(8, y > 40 ? y - 30 : y + 18)
  linkHintEl.style.left = `${Math.round(left)}px`
  linkHintEl.style.top = `${Math.round(top)}px`
}

function hideLinkHint(owner?: TerminalPane): void {
  if (owner && linkHintOwner !== owner) return
  if (linkHintEl) linkHintEl.hidden = true
  linkHintOwner = null
}

// Conservative interactive prompt-waiting detector for busy unfocused panes
// (replaces the noisy 4s blind-idle heuristic that false-fired during quiet builds).
const INTERACTIVE_PROMPT_RE =
  /(?:\[(?:y\/n|n\/y)\]|\((?:y\/n|n\/y|yes\/no)\)|(?:password|passphrase|pin|otp|token)\s*:|\b(?:continue|proceed|overwrite|confirm|approve|allow|trust)\?\s*$|\bpress (?:any key|enter)\b)/i

const PROGRESS_AUTO_CLEAR_MS = 120_000
function fontReady(family: string, weight = 400, boldWeight = 700): Promise<unknown> {
  const first = family.split(',')[0]?.trim().replace(/^['"]|['"]$/g, '') ?? ''
  if (!first) return Promise.resolve()
  const key = `${first}|${weight}|${boldWeight}`
  let p = loadedFonts.get(key)
  if (!p) {
    const w1 = String(weight || 400)
    const w2 = String(boldWeight || 700)
    p = Promise.all([
      document.fonts.load(`normal ${w1} 13px "${first}"`),
      document.fonts.load(`normal ${w2} 13px "${first}"`),
      document.fonts.load(`italic ${w1} 13px "${first}"`),
      document.fonts.load(`italic ${w2} 13px "${first}"`)
    ]).catch(() => undefined)
    loadedFonts.set(key, p)
  }
  return p
}

const ALIGN_TO_OBJECT_POS: Record<BackgroundAlign, string> = {
  'top-left': 'left top',
  top: 'center top',
  'top-right': 'right top',
  left: 'left center',
  center: 'center center',
  right: 'right center',
  'bottom-left': 'left bottom',
  bottom: 'center bottom',
  'bottom-right': 'right bottom'
}

function resolveBackgroundMode(bg?: Partial<BackgroundSettings>): BackgroundMode {
  if (!bg) return 'none'
  if (bg.mode === 'none' || bg.mode === 'gradient' || bg.mode === 'image') return bg.mode
  return bg.image?.trim() ? 'image' : 'none'
}

function decodeBase64Utf8(b64: string): string {
  const cleaned = b64.replace(/\s+/g, '')
  if (!cleaned) return ''
  const padLen = (4 - (cleaned.length % 4)) % 4
  const padded = cleaned + '='.repeat(padLen)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return t('terminal.durationSeconds', { seconds: Math.round(seconds) })
  const m = Math.floor(seconds / 60)
  const s = Math.round(seconds % 60)
  return s > 0
    ? t('terminal.durationMinutesSeconds', { minutes: m, seconds: s })
    : t('terminal.durationMinutes', { minutes: m })
}

let audioCtx: AudioContext | null = null
function playBellTone(): void {
  try {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return
    if (!audioCtx) audioCtx = new Ctor()
    if (audioCtx.state === 'suspended') void audioCtx.resume()
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    osc.type = 'sine'
    osc.frequency.value = 880
    const now = audioCtx.currentTime
    gain.gain.setValueAtTime(0.05, now)
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08)
    osc.connect(gain)
    gain.connect(audioCtx.destination)
    osc.start(now)
    osc.stop(now + 0.085)
  } catch {
    // Audio unavailable or blocked by autoplay policy.
  }
}

let nextPaneSeq = 1

export class TerminalPane {
  readonly paneId: string
  readonly el: HTMLDivElement
  readonly xterm: Terminal
  readonly searchAddon: SearchAddon
  readonly ready: Promise<TermInfo | null>
  readonly requestedElevated: boolean

  profileId: string
  info: TermInfo | null = null
  elevated: boolean
  cwd: string
  customTitle = ''
  status: PaneStatus = 'idle'
  progress: PaneProgress = { state: 'none', value: 0 }
  exitCode: number | null = null

  private disposed = false
  private bgFloorEl: HTMLDivElement
  private bgGradEl: HTMLDivElement
  private bgImgEl: HTMLDivElement
  private bgScrimEl: HTMLDivElement
  private bgImgSrc = ''
  private bgImgBroken = false
  private bgImgProbe: HTMLImageElement | null = null
  private splitHeaderEl: HTMLDivElement
  private splitHeadIconWrap: HTMLSpanElement
  private splitHeadShieldWrap: HTMLSpanElement
  private splitHeadTitleEl: HTMLSpanElement
  private splitZoomBtn: HTMLButtonElement
  private splitCloseBtn: HTMLButtonElement
  private xtermWrapEl: HTMLDivElement
  private elevatedBarEl: HTMLDivElement
  private bellFlashEl: HTMLDivElement
  private deadBarEl: HTMLDivElement | null = null
  private deadBarReason:
    | { kind: 'early' }
    | { kind: 'failed'; error: string }
    | { kind: 'exited'; code: number }
    | null = null

  private fitAddon = new FitAddon()
  private webglAddon: WebglAddon | null = null
  private webglLossSub: IDisposable | null = null
  private webglCanvasEl: HTMLCanvasElement | null = null
  private onWebglContextRestored = (): void => {
    if (!this.disposed) this.configureWebglBlend()
  }
  private webglRecoveryTimer = 0
  private webglRecoveryAttempts = 0
  private fontsLoaded = false
  private ligaturesAddon: LigaturesAddon | null = null
  private ligaturesActive = false

  private disposables: IDisposable[] = []
  private resizeObserver: ResizeObserver
  private resizeTimer = 0
  private idleAttentionTimer = 0
  private progressClearTimer = 0
  private bellFlashTimer = 0
  private pendingAckBytes = 0
  private pendingInput: string[] = []
  private lastSentSize: { cols: number; rows: number; pw: number; ph: number } | null = null

  private inAltScreen = false
  private hasClearLineBinding = false
  private hasSilentCdBinding = false
  private lastReportedFocus: boolean | null = null
  private marks: Mark[] = []
  private jumpLine: number | null = null
  private jumpDeco: IDecoration | null = null
  private osc99Pending = new Map<string, Osc99Pending>()
  private run: {
    promptEnd?: IMarker
    promptEndX?: number
    start?: IMarker
    startX?: number
    startedAt?: number
    cwd?: string
    command?: string
  } = {}

  constructor(
    private host: PaneHostCallbacks,
    startCwd: string,
    profileId: string,
    attachId?: number,
    elevated = false
  ) {
    this.paneId = `pane-${nextPaneSeq++}`
    this.profileId = profileId
    this.cwd = startCwd
    this.requestedElevated = elevated
    this.elevated = elevated

    retainModHeld()

    this.el = h('div', 'term-pane')
    this.el.dataset.paneId = this.paneId
    this.el.classList.toggle('is-elevated', this.elevated)

    this.bgFloorEl = h('div', 'term-bg-floor')
    this.bgGradEl = h('div', 'term-bg-gradient')
    this.bgGradEl.hidden = true
    this.bgImgEl = h('div', 'term-bg-image')
    this.bgImgEl.hidden = true
    this.bgScrimEl = h('div', 'term-bg-scrim')
    this.bgScrimEl.hidden = true

    this.splitHeaderEl = h('div', 'term-pane-header')
    this.splitHeadIconWrap = h('span', 'term-pane-head-ic-wrap')
    this.splitHeadShieldWrap = h('span', 'term-pane-head-shield-wrap')
    this.splitHeadShieldWrap.append(svgIcon('shield', 'term-pane-head-shield'))
    this.splitHeadShieldWrap.hidden = !this.elevated
    this.splitHeadTitleEl = h('span', 'term-pane-head-title')

    const splitHeadLeft = h('div', 'term-pane-head-left')
    splitHeadLeft.append(this.splitHeadIconWrap, this.splitHeadShieldWrap, this.splitHeadTitleEl)
    splitHeadLeft.addEventListener('dblclick', (e) => {
      e.stopPropagation()
      this.host.onFocus(this)
      this.host.onToggleZoom()
    })

    const splitHeadActions = h('div', 'term-pane-head-actions')
    this.splitZoomBtn = h('button', 'term-pane-head-btn')
    this.splitZoomBtn.type = 'button'
    this.splitZoomBtn.title = t('terminal.zoomPane')
    this.splitZoomBtn.setAttribute('aria-label', t('terminal.zoomPane'))
    this.splitZoomBtn.setAttribute('aria-pressed', 'false')
    this.splitZoomBtn.append(svgIcon('zoom', 'ic'))
    this.splitZoomBtn.addEventListener('mousedown', (e) => e.stopPropagation())
    this.splitZoomBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.host.onFocus(this)
      this.host.onToggleZoom()
    })

    this.splitCloseBtn = h('button', 'term-pane-head-btn term-pane-head-close')
    this.splitCloseBtn.type = 'button'
    this.splitCloseBtn.title = t('terminal.closePane')
    this.splitCloseBtn.setAttribute('aria-label', t('terminal.closePane'))
    this.splitCloseBtn.append(svgIcon('close', 'ic'))
    this.splitCloseBtn.addEventListener('mousedown', (e) => e.stopPropagation())
    this.splitCloseBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.host.onClosePane(this)
    })

    splitHeadActions.append(this.splitZoomBtn, this.splitCloseBtn)
    this.splitHeaderEl.append(splitHeadLeft, splitHeadActions)

    this.xtermWrapEl = h('div', 'term-xterm-wrap term-viewport')
    this.xtermWrapEl.append(this.bgFloorEl, this.bgGradEl, this.bgImgEl, this.bgScrimEl)
    this.elevatedBarEl = h('div', 'term-elevated-bar')
    this.elevatedBarEl.hidden = !this.elevated
    this.bellFlashEl = h('div', 'term-bell-flash')

    this.el.append(
      this.elevatedBarEl,
      this.splitHeaderEl,
      this.xtermWrapEl,
      this.bellFlashEl
    )

    const p = this.profile()
    const s = this.host.getSettings()
    const build = api.sys.windowsBuild
    const transparent = this.shouldUseTransparency(s, p)
    const modLabel = isMac ? '⌘' : 'Ctrl'
    const resolvedCursor = this.resolveCursorStyle(s, p)
    const initialPalette = this.resolveEffectivePalette(s, p)
    const initialMinContrast = isLightHex(initialPalette.background) ? MIN_CONTRAST_RATIO : 1

    this.xterm = new Terminal({
      allowProposedApi: true,
      allowTransparency: transparent,
      rescaleOverlappingGlyphs: true,
      fontFamily: familyFor(p),
      fontSize: Math.max(6, (p?.fontSize ?? 13) + this.host.getZoom()),
      lineHeight: p?.lineHeight ?? 1.25,
      letterSpacing: p?.letterSpacing ?? 0,
      fontWeight: (p?.fontWeight ?? 400) as FontWeight,
      fontWeightBold: (p?.fontWeightBold ?? 700) as FontWeight,
      cursorBlink: p?.cursorBlink ?? true,
      cursorStyle: resolvedCursor,
      cursorWidth: 2,
      cursorInactiveStyle: 'outline',
      scrollback: p?.scrollback ?? 10000,
      scrollOnUserInput: p?.scrollOnInput ?? true,
      macOptionIsMeta: true,
      drawBoldTextInBrightColors: false,
      minimumContrastRatio: initialMinContrast,
      theme: this.buildTheme(s, p, transparent),
      windowsPty: build ? { backend: 'conpty', buildNumber: build } : undefined,
      linkHandler: {
        activate: (e, uri) => this.activateUri(e, uri),
        hover: (e, uri) => {
          this.el.classList.add('term-link-hover')
          const isFile = /^file:\/\//i.test(uri)
          const hint = isFile
            ? t('terminal.linkHintFile', { mod: modLabel })
            : t('terminal.linkHintUrl', { mod: modLabel })
          showLinkHint(this, hint, e.clientX, e.clientY)
        },
        leave: () => {
          this.el.classList.remove('term-link-hover')
          hideLinkHint(this)
        },
        allowNonHttpProtocols: true
      }
    })

    this.searchAddon = new SearchAddon({ highlightLimit: 1000 })
    this.xterm.loadAddon(this.fitAddon)
    this.xterm.loadAddon(new Unicode11Addon())
    this.xterm.unicode.activeVersion = '11'
    this.xterm.loadAddon(
      new WebLinksAddon(
        (e, uri) => {
          if (e.ctrlKey || e.metaKey) window.open(uri)
        },
        {
          hover: (e) => {
            this.el.classList.add('term-link-hover')
            showLinkHint(this, t('terminal.linkHintUrl', { mod: modLabel }), e.clientX, e.clientY)
          },
          leave: () => {
            this.el.classList.remove('term-link-hover')
            hideLinkHint(this)
          }
        }
      )
    )
    this.xterm.loadAddon(this.searchAddon)

    // OSC 52 ClipboardAddon gated by LIFO policy handler so 'write' never leaks reads
    // and 'off' drops all OSC 52 sequences silently.
    const clipProvider: IClipboardProvider = {
      readText: async () => {
        const policy = this.profile()?.osc52Clipboard ?? 'write'
        if (policy !== 'both') return ''
        return api.clipboard.read()
      },
      writeText: (_selection, text) => {
        const policy = this.profile()?.osc52Clipboard ?? 'write'
        if (policy === 'off') return
        api.clipboard.write(text)
      }
    }
    this.xterm.loadAddon(new ClipboardAddon(undefined, clipProvider))
    this.disposables.push(
      this.xterm.parser.registerOscHandler(52, (data) => {
        const policy = this.profile()?.osc52Clipboard ?? 'write'
        if (policy === 'off') return true
        const sep = data.indexOf(';')
        const payload = sep >= 0 ? data.slice(sep + 1) : ''
        if (payload === '?' && policy !== 'both') return true
        return false
      })
    )

    this.xterm.open(this.xtermWrapEl)
    this.syncSurface()
    this.updateSplitHeader()

    // Preload regular, bold, italic, and bold-italic faces before activating
    // ligatures + WebGL texture atlas so glyphs never fall back to system sans.
    void fontReady(
      this.xterm.options.fontFamily ?? '',
      p?.fontWeight ?? 400,
      p?.fontWeightBold ?? 700
    ).then(() => {
      if (this.disposed) return
      this.fontsLoaded = true
      if (this.profile()?.ligatures) this.enableLigatures()
      if (this.host.isTabActive() || activeWebglPanes.length < MAX_WEBGL_CONTEXTS) {
        this.enableWebgl()
      }
    })

    this.registerOscAndEvents()
    this.registerFileLinks()
    this.registerKeys()
    this.registerInternalDrop()
    this.registerMouseAndFocus()

    this.safeFit()
    const cols = Math.max(2, this.xterm.cols || 80)
    const rows = Math.max(1, this.xterm.rows || 24)
    this.lastSentSize = { cols, rows, pw: 0, ph: 0 }
    const onData = (bytes: Uint8Array): void => this.handlePtyBytes(bytes)

    // Attach xterm.onData / onBinary BEFORE spawning the PTY so early terminal
    // protocol responses (e.g., Windows ConPTY `PSEUDOCONSOLE_INHERIT_CURSOR`
    // `\x1b[6n` -> `\x1b[1;1R` or DA1 replies) are never dropped while `term_create`
    // or `term_attach` is still resolving.
    const enqueueOrWrite = (d: string): void => {
      if (this.disposed || this.status === 'exited') return
      if (this.info) {
        api.term.write(this.info.id, d)
      } else if (this.pendingInput.length < 128) {
        this.pendingInput.push(d)
      }
    }
    this.disposables.push(
      this.xterm.onData((d) => {
        if (this.disposed || this.status === 'exited') return
        if (this.jumpLine != null) this.clearJump()
        if (this.status === 'attention') this.setStatus('busy')
        if (this.profile()?.scrollOnInput && this.xterm.buffer.active.type === 'normal') {
          this.xterm.scrollToBottom()
        }
        enqueueOrWrite(d)
      }),
      this.xterm.onBinary((d) => {
        enqueueOrWrite(d)
      })
    )

    const started: Promise<TermInfo | null> =
      attachId == null
        ? api.term.create(startCwd, cols, rows, this.profileId, onData, this.requestedElevated ? { elevated: true } : undefined)
        : api.term.attach(attachId, cols, rows, onData)

    this.ready = started
      .then((info) => {
        if (this.disposed) {
          this.pendingInput.length = 0
          if (info) api.term.kill(info.id)
          return null
        }
        if (!info) {
          this.pendingInput.length = 0
          const earlyMsg = t('terminal.consoleClosedEarly')
          this.xterm.write(`\x1b[2m[${earlyMsg}]\x1b[0m\r\n`)
          this.setStatus('exited')
          this.deadBarReason = { kind: 'early' }
          this.showDeadBar(earlyMsg)
          this.host.onReady(this, null)
          return null
        }
        this.info = info
        if (this.pendingInput.length > 0) {
          const queued = this.pendingInput.splice(0)
          for (const chunk of queued) {
            api.term.write(info.id, chunk)
          }
        }
        const resolvedInfoProfile = info.profile?.trim()
        if (resolvedInfoProfile && resolvedInfoProfile !== this.profileId) {
          this.profileId = resolvedInfoProfile
          this.applySettings()
        }
        if (typeof info.elevated === 'boolean') {
          this.elevated = info.elevated
          this.el.classList.toggle('is-elevated', this.elevated)
          this.elevatedBarEl.hidden = !this.elevated
        }
        if (info.cwd) this.cwd = normalize(info.cwd)
        this.updateSplitHeader()
        if (this.pendingAckBytes > 0) {
          api.term.ack(info.id, this.pendingAckBytes)
          this.pendingAckBytes = 0
        }
        this.scheduleFit()
        this.host.onReady(this, info)
        this.host.onTitleChange(this)
        return info
      })
      .catch((err) => {
        this.pendingInput.length = 0
        if (!this.disposed) {
          const msg = err instanceof Error ? err.message : String(err)
          this.host.onStartFailed(this, msg, this.requestedElevated)
          if (!this.disposed) {
            const failMsg = t('terminal.failedToStart', { error: msg })
            this.xterm.write(`\r\n\x1b[31m[${failMsg}]\x1b[0m\r\n`)
            this.setStatus('exited')
            this.deadBarReason = { kind: 'failed', error: msg }
            this.showDeadBar(failMsg)
            this.host.onReady(this, null)
          }
        }
        return null
      })

    this.resizeObserver = new ResizeObserver(() => this.scheduleFit())
    this.resizeObserver.observe(this.xtermWrapEl)
  }

  get isInAltScreen(): boolean {
    return this.inAltScreen
  }

  get supportsSilentCd(): boolean {
    return this.hasSilentCdBinding
  }

  isTabCurrentlyActive(): boolean {
    return this.host.isTabActive()
  }

  get session(): string {
    return `${RUN_ID}-${this.info?.id ?? 0}`
  }

  get dialect(): Dialect & { shell?: string } {
    const i = this.info
    const shell = i?.shell ?? this.profile()?.shellKind ?? ''
    const shellBase = shell.split(/[\\/]/).pop() ?? shell
    return {
      msys: i?.msys,
      wsl: i?.wsl,
      windows: api.platform === 'win32' && !i?.msys && !i?.wsl && /^(pwsh|powershell|cmd)(\.exe)?$/i.test(shellBase),
      shell
    }
  }

  /**
   * Returns the safest input sequence to clear the current prompt line for this pane's shell.
   * Uses the advertised CSI `Ctrl+Shift+F12` binding when shell integration confirmed it,
   * falling back to Escape on PowerShell/cmd and Ctrl+E Ctrl+U on POSIX shells.
   */
  clearLineSequence(): string {
    if (this.hasClearLineBinding) return '\x1b[24;6~'
    const raw = this.info?.shell || this.profile()?.shellKind || ''
    const shell = (raw.split(/[\\/]/).pop() ?? raw).toLowerCase().replace(/\.exe$/, '')
    if (shell.includes('pwsh') || shell.includes('powershell') || shell === 'cmd') {
      return '\x1b'
    }
    return '\x05\x15'
  }

  profile(): Profile | undefined {
    return this.host.getProfile(this.profileId)
  }

  displayTitle(): string {
    if (this.customTitle) return this.customTitle
    if (this.info?.title) return this.info.title
    return basename(this.cwd) || this.cwd || this.profile()?.name || t('terminal.defaultTitle')
  }

  /** Converts an OS path into this shell's dialect, relative when close to CWD, quoted as needed. */
  pathForShell(p: string): string {
    const d = this.dialect
    const rel = relativeFrom(this.cwd, p)
    if (rel) return quoteFor(d.windows ? rel.replace(/\//g, '\\') : rel, d)
    return quoteFor(toDialect(p, d), d)
  }

  private handlePtyBytes(bytes: Uint8Array): void {
    if (this.disposed || !bytes.byteLength) return
    if (this.status === 'attention') {
      this.setStatus('busy')
    }
    if (this.status === 'busy') {
      this.armIdleAttentionTimer()
    }
    this.xterm.write(bytes, () => {
      if (this.disposed) return
      if (this.info) api.term.ack(this.info.id, bytes.byteLength)
      else this.pendingAckBytes += bytes.byteLength
    })
  }

  private enableLigatures(): void {
    if (this.ligaturesActive || this.disposed) return
    try {
      const addon = new LigaturesAddon()
      this.xterm.loadAddon(addon)
      this.ligaturesAddon = addon
      this.ligaturesActive = true
    } catch {
      // Font or environment does not support ligatures; fall back silently.
      this.ligaturesAddon = null
      this.ligaturesActive = false
    }
  }

  private disableLigatures(): void {
    if (!this.ligaturesActive) return
    try {
      this.ligaturesAddon?.dispose()
    } catch {
      // Ignore addon disposal errors.
    }
    this.ligaturesAddon = null
    this.ligaturesActive = false
  }

  private detachWebglCanvasListener(): void {
    if (this.webglCanvasEl) {
      this.webglCanvasEl.removeEventListener('webglcontextrestored', this.onWebglContextRestored)
      this.webglCanvasEl = null
    }
  }

  private resetBgImgProbe(): void {
    if (this.bgImgProbe) {
      this.bgImgProbe.onload = null
      this.bgImgProbe.onerror = null
      this.bgImgProbe.removeAttribute('src')
      this.bgImgProbe = null
    }
  }

  private configureWebglBlend(): void {
    const canvases = this.xtermWrapEl.querySelectorAll<HTMLCanvasElement>('.xterm-screen canvas')
    for (const canvas of canvases) {
      if (canvas.classList.contains('xterm-link-layer')) continue
      const gl = canvas.getContext('webgl2')
      if (!gl) continue
      // xterm WebglAddon defaults to blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA), which squares
      // alpha on transparent canvases (a*a) and makes glyphs look ghostly on Acrylic/translucent
      // windows. Using ONE for source alpha produces exact premultiplied compositing so glyphs
      // stay 100% opaque without falling back to the wider DOM renderer.
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      if (this.webglCanvasEl !== canvas) {
        this.detachWebglCanvasListener()
        this.webglCanvasEl = canvas
        canvas.addEventListener('webglcontextrestored', this.onWebglContextRestored)
      }
      break
    }
  }

  private enableWebgl(): void {
    if (!USE_WEBGL || this.webglAddon || this.disposed) return
    evictHiddenWebglContexts(MAX_WEBGL_CONTEXTS - 1)
    try {
      const gl = new WebglAddon()
      this.webglLossSub?.dispose()
      this.webglLossSub = gl.onContextLoss(() => {
        removeFromWebglPool(this)
        this.detachWebglCanvasListener()
        this.webglLossSub?.dispose()
        this.webglLossSub = null
        try {
          gl.dispose()
        } catch {
          // Ignore disposal error on lost context.
        }
        if (this.webglAddon === gl) this.webglAddon = null
        if (!this.disposed && this.host.isTabActive() && this.webglRecoveryAttempts < 2) {
          this.webglRecoveryAttempts++
          window.clearTimeout(this.webglRecoveryTimer)
          this.webglRecoveryTimer = window.setTimeout(() => {
            this.webglRecoveryTimer = 0
            if (!this.disposed && this.host.isTabActive()) this.enableWebgl()
          }, 250)
        }
      })
      this.xterm.loadAddon(gl)
      this.webglAddon = gl
      this.configureWebglBlend()
      touchWebglPool(this)
    } catch {
      // DOM renderer remains active.
      this.webglAddon = null
    }
  }

  /** Releases WebGL context while hidden (xterm seamlessly falls back to DOM renderer until restored). */
  suspendWebgl(): void {
    this.detachWebglCanvasListener()
    if (!this.webglAddon) return
    removeFromWebglPool(this)
    this.webglLossSub?.dispose()
    this.webglLossSub = null
    try {
      this.webglAddon.dispose()
    } catch {
      // Ignore disposal error.
    }
    this.webglAddon = null
  }

  /** Restores WebGL rendering when this pane's tab becomes visible again. */
  ensureWebgl(): void {
    if (this.disposed || !this.fontsLoaded) return
    if (this.webglAddon) {
      this.configureWebglBlend()
      touchWebglPool(this)
      return
    }
    this.webglRecoveryAttempts = 0
    this.enableWebgl()
  }

  private reactivateWebgl(): void {
    this.suspendWebgl()
    if (this.host.isTabActive() || activeWebglPanes.length < MAX_WEBGL_CONTEXTS) {
      this.enableWebgl()
    }
  }

  /** Forces WebGL texture atlas rebuild and xterm redraw after dynamic pack fonts load. */
  refreshFonts(): void {
    if (this.disposed) return
    const p = this.profile()
    const family = familyFor(p)
    const weight = p?.fontWeight ?? 400
    const boldWeight = p?.fontWeightBold ?? 700

    const redraw = (): void => {
      if (this.disposed) return
      if (this.xterm.options.fontFamily !== family) {
        this.xterm.options.fontFamily = family
      }
      if (this.webglAddon) {
        try {
          this.webglAddon.clearTextureAtlas()
        } catch {
          // Ignore atlas clear error.
        }
      }
      this.xterm.refresh(0, Math.max(0, this.xterm.rows - 1))
      this.scheduleFit()
    }

    redraw()
    void fontReady(family, weight, boldWeight).then(redraw)
  }

  /** Returns whether this pane's active terminal scheme has a dark background. */
  isPaletteDark(): boolean {
    const s = this.host.getSettings()
    const palette = this.resolveEffectivePalette(s, this.profile())
    return !isLightHex(palette.background)
  }

  /** Returns this pane's active terminal scheme solid background hex. */
  solidBackground(): string {
    const s = this.host.getSettings()
    return this.resolveEffectivePalette(s, this.profile()).background
  }

  private shouldUseTransparency(s: SettingsState, p: Profile | undefined): boolean {
    if (resolveEffectiveMaterial(s.effective.window.material) !== 'solid') return true
    if (s.effective.window.opacity < 0.99) return true
    const bg = p?.background ?? s.effective.profileDefaults.background
    const mode = resolveBackgroundMode(bg)
    if (mode === 'gradient') return true
    if (mode === 'image' && resolveBackgroundImageUrl(bg?.image)) return true
    return false
  }

  private resolveEffectiveColorProfile(s: SettingsState, p: Profile | undefined) {
    const base = p ?? {
      id: '',
      shellKind: 'custom' as const,
      colorScheme: 'byndery',
      lightColorScheme: '',
      darkColorScheme: '',
      customColors: {},
      cursorColor: '',
      background: s.effective.profileDefaults.background
    }
    const userProfiles = s.user.profiles as Record<string, { colorScheme?: string } | undefined> | undefined
    const userDefaults = s.user.profileDefaults as { colorScheme?: string } | undefined
    const userPinnedScheme = Boolean(
      (base.id && userProfiles?.[base.id]?.colorScheme?.trim()) || userDefaults?.colorScheme?.trim()
    )
    const rawScheme = base.colorScheme?.trim() ?? ''
    let colorScheme = rawScheme || 'byndery'

    if (
      rawScheme === '' ||
      rawScheme === 'auto' ||
      (!userPinnedScheme && rawScheme === 'byndery')
    ) {
      const shellDefault = defaultSchemeForShell(base.shellKind)
      if (shellDefault && allSchemes(s.effective.schemes).some((sc) => sc.id === shellDefault)) {
        colorScheme = shellDefault
      }
    }

    return {
      colorScheme,
      lightColorScheme: base.lightColorScheme,
      darkColorScheme: base.darkColorScheme,
      customColors: base.customColors,
      cursorColor: base.cursorColor,
      background: base.background
    }
  }

  private resolveEffectivePalette(s: SettingsState, p: Profile | undefined): TerminalPalette {
    const colorProfile = this.resolveEffectiveColorProfile(s, p)
    return resolveProfilePalette(colorProfile, s.effective.schemes)
  }

  private resolveCursorStyle(s: SettingsState, p: Profile | undefined): CursorStyle {
    const userProfiles = s.user.profiles as Record<string, { cursorStyle?: CursorStyle } | undefined> | undefined
    const userDefaults = s.user.profileDefaults as { cursorStyle?: CursorStyle } | undefined
    const userPinned = Boolean((p?.id && userProfiles?.[p.id]?.cursorStyle) || userDefaults?.cursorStyle)
    if (!userPinned) {
      return defaultCursorForShell(p?.shellKind)
    }
    return p?.cursorStyle ?? 'bar'
  }

  private buildTheme(s: SettingsState, p: Profile | undefined, transparentBackground: boolean): ITheme {
    const colorProfile = this.resolveEffectiveColorProfile(s, p)
    const palette = resolveProfilePalette(colorProfile, s.effective.schemes)
    const theme = terminalThemeForProfile(colorProfile, s.effective.schemes, { transparentBackground: false })

    // Guarantee a crisp, unmistakable cursor in both Light and Dark themes.
    const curRatio = theme.cursor ? (contrastRatio(theme.cursor, palette.background) ?? 0) : 0
    if (curRatio < MIN_CONTRAST_RATIO) {
      theme.cursor = palette.foreground
    }
    theme.cursorAccent = palette.background

    // Keep true palette RGB channels on transparent backgrounds so xterm's
    // minimumContrastRatio & color blending compute contrast against the real
    // light/dark surface rather than black (0, 0, 0).
    if (transparentBackground) {
      theme.background = hexWithAlpha(palette.background, 0)
    } else {
      theme.background = palette.background
    }
    return theme
  }

  /** Updates background color floor, gradient/image/scrim stack, alt-screen opacity, padding, contrast, and pane dim. */
  syncSurface(): void {
    if (this.disposed) return
    const s = this.host.getSettings()
    const p = this.profile()
    const wantsTrans = this.shouldUseTransparency(s, p)
    const opaqueAlt = this.inAltScreen && s.effective.window.opaqueInAltScreen
    const useTransparentBg = wantsTrans && !opaqueAlt
    const palette = this.resolveEffectivePalette(s, p)

    // Bind allowTransparency directly to useTransparentBg so opaque alt-screen apps
    // keep crisp subpixel LCD antialiasing and zero hole-punching.
    const alphaChanged = Boolean(this.xterm.options.allowTransparency) !== useTransparentBg
    if (alphaChanged) {
      this.xterm.options.allowTransparency = useTransparentBg
      if (this.webglAddon) this.reactivateWebgl()
    }

    if (this.fontsLoaded && !this.webglAddon) {
      if (this.host.isTabActive() || activeWebglPanes.length < MAX_WEBGL_CONTEXTS) {
        this.enableWebgl()
      }
    } else if (this.webglAddon) {
      this.configureWebglBlend()
    }

    // Enforce WCAG AA 4.5:1 minimum contrast on light palettes so PSReadLine's pale
    // gray/yellow/white tokens stay crisp even on user-imported light themes.
    const nextContrast = isLightHex(palette.background) ? MIN_CONTRAST_RATIO : 1
    if (this.xterm.options.minimumContrastRatio !== nextContrast) {
      this.xterm.options.minimumContrastRatio = nextContrast
    }
    this.xterm.options.theme = this.buildTheme(s, p, useTransparentBg)

    this.el.classList.toggle('opaque-surface', !useTransparentBg)
    this.el.style.setProperty('--term-bg', useTransparentBg ? 'transparent' : palette.background)
    this.el.style.setProperty('--term-solid-bg', palette.background)

    const pad = Math.max(0, p?.padding ?? s.effective.profileDefaults.padding ?? 10)
    this.el.style.setProperty('--term-pad', `${pad}px`)
    this.el.style.setProperty('--term-pad-left', `${Math.max(14, pad)}px`)

    // Unified monotonic floor alpha behind gradient/image & xterm canvas (never dims text).
    const termAlpha = computeSurfaceAlpha(s.effective.window.material, s.effective.window.opacity, 'terminal')
    if (!useTransparentBg) {
      this.bgFloorEl.style.background = palette.background
    } else if (termAlpha < 0.999) {
      this.bgFloorEl.style.background = hexWithAlpha(palette.background, termAlpha)
    } else {
      // Solid window with background gradient or image: solid scheme backdrop behind the blended layer.
      this.bgFloorEl.style.background = palette.background
    }

    const bg = p?.background ?? s.effective.profileDefaults.background
    const bgMode = resolveBackgroundMode(bg)

    // Layer 1A: Built-in or custom linear gradient background.
    if (bgMode === 'gradient' && !opaqueAlt) {
      const gradCss = resolveBackgroundGradientCss(bg)
      const gradOp = Math.max(0, Math.min(1, Number.isFinite(bg.gradientOpacity) ? bg.gradientOpacity : 0.45))
      if (gradCss && gradOp > 0) {
        this.bgGradEl.hidden = false
        this.bgGradEl.style.backgroundImage = gradCss
        this.bgGradEl.style.opacity = String(gradOp)
      } else {
        this.bgGradEl.hidden = true
      }
    } else {
      this.bgGradEl.hidden = true
    }

    // Layer 1B & Layer 2: Background image (with HSB filters + dynamic blur overscan) and readability scrim.
    const imgUrl = bgMode === 'image' && !opaqueAlt ? resolveBackgroundImageUrl(bg.image) : null
    if (imgUrl) {
      if (this.bgImgSrc !== imgUrl) {
        this.resetBgImgProbe()
        this.bgImgSrc = imgUrl
        this.bgImgBroken = false
        const probe = new Image()
        this.bgImgProbe = probe
        probe.onload = () => {
          if (this.disposed || this.bgImgSrc !== imgUrl) return
          this.bgImgBroken = false
        }
        probe.onerror = () => {
          if (this.disposed || this.bgImgSrc !== imgUrl) return
          this.bgImgBroken = true
          this.bgImgEl.hidden = true
          this.bgScrimEl.hidden = true
        }
        probe.src = imgUrl
        this.bgImgEl.style.backgroundImage = `url("${escapeCssUrl(imgUrl)}")`
      }

      if (!this.bgImgBroken) {
        this.bgImgEl.hidden = false
        const imgOpacity = Math.max(0, Math.min(1, Number.isFinite(bg.opacity) ? bg.opacity : 0.25))
        this.bgImgEl.style.opacity = String(imgOpacity)

        const blur = Math.max(0, Math.min(48, Number.isFinite(bg.blur) ? bg.blur : 0))
        const overscan = blur > 0 ? Math.ceil(blur * 2.2) : 0
        const brightness = Math.max(0.2, Math.min(2, Number.isFinite(bg.brightness) ? bg.brightness : 1))
        const saturation = Math.max(0, Math.min(2, Number.isFinite(bg.saturation) ? bg.saturation : 1))

        const filters: string[] = []
        if (blur > 0) filters.push(`blur(${blur}px)`)
        if (Math.abs(brightness - 1) > 0.001) filters.push(`brightness(${brightness})`)
        if (Math.abs(saturation - 1) > 0.001) filters.push(`saturate(${saturation})`)
        this.bgImgEl.style.filter = filters.join(' ')
        this.bgImgEl.style.transform = ''
        this.bgImgEl.style.inset = overscan > 0 ? `-${overscan}px` : '0'
        this.bgImgEl.style.padding = overscan > 0 ? `${overscan}px` : '0'

        const alignPos = ALIGN_TO_OBJECT_POS[bg.align] ?? 'center center'
        const stretch = bg.stretch ?? 'cover'
        if (stretch === 'tile') {
          this.bgImgEl.style.backgroundSize = 'auto'
          this.bgImgEl.style.backgroundRepeat = 'repeat'
          this.bgImgEl.style.backgroundOrigin = 'content-box'
          this.bgImgEl.style.backgroundPosition = alignPos
        } else if (stretch === 'fill') {
          this.bgImgEl.style.backgroundSize = '100% 100%'
          this.bgImgEl.style.backgroundRepeat = 'no-repeat'
          this.bgImgEl.style.backgroundOrigin = 'border-box'
          this.bgImgEl.style.backgroundPosition = 'center center'
        } else if (stretch === 'cover') {
          this.bgImgEl.style.backgroundSize = 'cover'
          this.bgImgEl.style.backgroundRepeat = 'no-repeat'
          this.bgImgEl.style.backgroundOrigin = 'border-box'
          this.bgImgEl.style.backgroundPosition = alignPos
        } else if (stretch === 'contain') {
          this.bgImgEl.style.backgroundSize = 'contain'
          this.bgImgEl.style.backgroundRepeat = 'no-repeat'
          this.bgImgEl.style.backgroundOrigin = 'content-box'
          this.bgImgEl.style.backgroundPosition = alignPos
        } else if (stretch === 'center') {
          this.bgImgEl.style.backgroundSize = 'auto'
          this.bgImgEl.style.backgroundRepeat = 'no-repeat'
          this.bgImgEl.style.backgroundOrigin = 'content-box'
          this.bgImgEl.style.backgroundPosition = 'center center'
        } else {
          this.bgImgEl.style.backgroundSize = 'auto'
          this.bgImgEl.style.backgroundRepeat = 'no-repeat'
          this.bgImgEl.style.backgroundOrigin = 'content-box'
          this.bgImgEl.style.backgroundPosition = alignPos
        }

        const scrimAlpha = Math.max(0, Math.min(0.95, Number.isFinite(bg.scrim) ? bg.scrim : 0.35))
        if (scrimAlpha > 0.001) {
          this.bgScrimEl.hidden = false
          this.bgScrimEl.style.background = hexWithAlpha(palette.background, scrimAlpha)
        } else {
          this.bgScrimEl.hidden = true
        }
      } else {
        this.bgImgEl.hidden = true
        this.bgScrimEl.hidden = true
      }
    } else {
      this.resetBgImgProbe()
      this.bgImgSrc = ''
      this.bgImgBroken = false
      this.bgImgEl.style.backgroundImage = ''
      this.bgImgEl.hidden = true
      this.bgScrimEl.hidden = true
    }

    // Unfocused split scrim factor (matches Settings slider max 35%, works in solid & translucent modes).
    const dim = Math.max(0, Math.min(0.35, p?.unfocusedPaneDim ?? s.effective.profileDefaults.unfocusedPaneDim ?? 0.18))
    this.el.style.setProperty('--unfocused-dim', String(dim))
  }

  applySettings(): void {
    if (this.disposed) return
    const s = this.host.getSettings()
    const p = this.profile()
    if (!p) {
      this.syncSurface()
      this.updateSplitHeader()
      return
    }
    const o = this.xterm.options
    const family = familyFor(p)
    const size = Math.max(6, p.fontSize + this.host.getZoom())
    const weight = (p.fontWeight || 400) as FontWeight
    const boldWeight = (p.fontWeightBold || 700) as FontWeight
    const cursorStyle = this.resolveCursorStyle(s, p)
    const fontChanged = o.fontFamily !== family || o.fontWeight !== weight || o.fontWeightBold !== boldWeight

    const apply = (): void => {
      if (this.disposed) return
      if (o.fontFamily !== family) o.fontFamily = family
      if (o.fontSize !== size) o.fontSize = size
      if (o.lineHeight !== p.lineHeight) o.lineHeight = p.lineHeight
      if (o.letterSpacing !== p.letterSpacing) o.letterSpacing = p.letterSpacing
      if (o.fontWeight !== weight) o.fontWeight = weight
      if (o.fontWeightBold !== boldWeight) o.fontWeightBold = boldWeight
      if (o.cursorStyle !== cursorStyle) o.cursorStyle = cursorStyle
      if (o.cursorBlink !== p.cursorBlink && this.status !== 'exited') o.cursorBlink = p.cursorBlink
      if (o.scrollback !== p.scrollback) o.scrollback = p.scrollback
      if (o.scrollOnUserInput !== p.scrollOnInput) o.scrollOnUserInput = p.scrollOnInput

      if (p.ligatures && !this.ligaturesActive) {
        this.enableLigatures()
        this.reactivateWebgl()
      } else if (!p.ligatures && this.ligaturesActive) {
        this.disableLigatures()
        this.reactivateWebgl()
      } else if (fontChanged && this.webglAddon) {
        this.webglAddon.clearTextureAtlas()
      }

      this.syncSurface()
      this.updateSplitHeader()
      this.scheduleFit()
    }

    if (fontChanged) void fontReady(family, p.fontWeight, p.fontWeightBold).then(apply)
    else apply()
  }

  applyTheme(): void {
    this.syncSurface()
  }

  updateSplitHeader(): void {
    if (this.disposed) return
    const p = this.profile()
    const iconName = profileIconFor(p)
    this.splitHeadIconWrap.replaceChildren(svgIcon(iconName, 'term-pane-head-ic'))
    this.splitHeadShieldWrap.hidden = !this.elevated

    const profileName = this.info?.profileName || p?.name || t('terminal.defaultTitle')
    const dirLabel = basename(this.cwd) || this.cwd
    const titleText =
      this.customTitle ||
      (dirLabel && dirLabel.toLowerCase() !== profileName.toLowerCase()
        ? `${profileName} · ${dirLabel}`
        : profileName)
    this.splitHeadTitleEl.textContent = titleText

    const nativeCwd = api.platform === 'win32' ? this.cwd.replace(/\//g, '\\') : this.cwd
    const roleLabel =
      api.platform !== 'win32' || p?.shellKind === 'wsl'
        ? t('terminal.roleRoot')
        : t('terminal.roleAdministrator')
    this.splitHeaderEl.title = this.elevated
      ? `${t('terminal.elevatedTitle', { role: roleLabel, profile: profileName })}\n${nativeCwd}`
      : `${profileName}\n${nativeCwd}`

    const zoomed = this.host.isZoomed()
    const zoomLabel = zoomed ? t('terminal.restorePaneSize') : t('terminal.zoomPane')
    this.splitZoomBtn.setAttribute('aria-pressed', String(zoomed))
    this.splitZoomBtn.title = zoomLabel
    this.splitZoomBtn.setAttribute('aria-label', zoomLabel)
    this.splitZoomBtn.replaceChildren(svgIcon(zoomed ? 'restore' : 'zoom', 'ic'))

    const closeLabel = t('terminal.closePane')
    this.splitCloseBtn.title = closeLabel
    this.splitCloseBtn.setAttribute('aria-label', closeLabel)
  }

  refreshLocale(): void {
    if (this.disposed) return
    this.updateSplitHeader()
    if (this.deadBarReason) {
      if (this.deadBarReason.kind === 'early') {
        this.showDeadBar(t('terminal.consoleClosedEarly'))
      } else if (this.deadBarReason.kind === 'failed') {
        this.showDeadBar(t('terminal.failedToStart', { error: this.deadBarReason.error }))
      } else {
        this.showDeadBar(t('terminal.processExitedBar', { code: String(this.deadBarReason.code) }))
      }
    }
  }

  setSplitActiveState(activeInTab: boolean, hasSplits: boolean): void {
    this.el.classList.toggle('active', activeInTab)
    this.el.classList.toggle('focused', activeInTab)
    this.el.classList.toggle('unfocused-split', hasSplits && !activeInTab)
    this.updateSplitHeader()
    if (activeInTab && this.host.isTabActive() && this.host.isWindowFocused()) {
      if (this.status === 'attention') this.setStatus('busy')
    }
    this.syncFocusReporting()
  }

  syncFocusReporting(): void {
    if (this.disposed) return
    const effective = this.isEffectivelyFocused()
    if (effective && this.status === 'attention') {
      this.setStatus('busy')
    }
    if (this.lastReportedFocus === effective) return
    this.lastReportedFocus = effective
    if (this.info && this.xterm.modes.sendFocusMode) {
      api.term.write(this.info.id, effective ? '\x1b[I' : '\x1b[O')
    }
  }

  isEffectivelyFocused(): boolean {
    return (
      this.host.isWindowFocused() &&
      this.host.isTabActive() &&
      this.host.isPaneActive(this.paneId) &&
      !!this.xterm.textarea &&
      document.activeElement === this.xterm.textarea
    )
  }

  async send(text: string): Promise<void> {
    const info = await this.ready
    if (this.disposed || this.status === 'exited' || !info) return
    if (text.endsWith('\r')) {
      const body = text.slice(0, -1)
      if (body) this.xterm.paste(body)
      api.term.write(info.id, '\r')
      return
    }
    this.xterm.paste(text)
  }

  async sendCommand(text: string): Promise<void> {
    const info = await this.ready
    if (this.disposed || this.status === 'exited' || !info) return
    const body = text.replace(/[\r\n]+$/, '')
    if (body) this.xterm.paste(body)
    api.term.write(info.id, '\r')
  }

  async writeRaw(data: string): Promise<void> {
    const info = await this.ready
    if (this.disposed || this.status === 'exited' || !info) return
    api.term.write(info.id, data)
  }

  focus(): void {
    if (this.disposed) return
    this.xterm.focus()
  }

  clear(): void {
    if (this.disposed) return
    this.clearJump()
    this.xterm.clear()
  }

  scheduleFit(): void {
    if (this.disposed) return
    window.clearTimeout(this.resizeTimer)
    this.resizeTimer = window.setTimeout(() => {
      if (this.disposed) return
      if (!this.host.isTabActive() || this.xtermWrapEl.clientWidth === 0 || this.xtermWrapEl.clientHeight === 0) return
      this.safeFit()
      if (this.info) {
        const screen = this.xtermWrapEl.querySelector<HTMLElement>('.xterm-screen')
        const pw = Math.max(0, Math.round(screen?.clientWidth || this.xtermWrapEl.clientWidth))
        const ph = Math.max(0, Math.round(screen?.clientHeight || this.xtermWrapEl.clientHeight))
        const prev = this.lastSentSize
        if (
          !prev ||
          prev.cols !== this.xterm.cols ||
          prev.rows !== this.xterm.rows ||
          (prev.pw !== pw && pw > 0) ||
          (prev.ph !== ph && ph > 0)
        ) {
          // On Windows ConPTY, pixel dimensions are unused; avoid a redundant ResizePseudoConsole
          // right after spawn when cols & rows did not change.
          const sameCells = prev && prev.cols === this.xterm.cols && prev.rows === this.xterm.rows
          if (!(api.platform === 'win32' && sameCells)) {
            this.lastSentSize = { cols: this.xterm.cols, rows: this.xterm.rows, pw, ph }
            api.term.resize(this.info.id, this.xterm.cols, this.xterm.rows, pw, ph)
          }
        }
      }
    }, 40)
  }

  private safeFit(): void {
    try {
      this.fitAddon.fit()
    } catch {
      // Element may be hidden or zero-sized during layout transition.
    }
  }

  markExited(code: number): void {
    if (this.disposed) return
    this.exitCode = code
    this.clearIdleAttentionTimer()
    this.setProgress({ state: 'none', value: 0 })
    this.setStatus('exited')
    this.xterm.write(`\r\n\x1b[2m[${t('terminal.processExitedWithCode', { code: String(code) })}]\x1b[0m\r\n`)
    this.xterm.options.cursorBlink = false
    this.deadBarReason = { kind: 'exited', code }
    this.showDeadBar(t('terminal.processExitedBar', { code: String(code) }))
  }

  private showDeadBar(message: string): void {
    if (this.disposed) return
    this.deadBarEl?.remove()
    const bar = h('div', 'term-dead-bar')
    bar.setAttribute('role', 'status')
    const ic = svgIcon('warning', 'term-dead-ic')
    const info = h('div', 'term-dead-info')
    info.append(
      h('span', 'term-dead-msg', message),
      h('span', 'term-dead-hint', t('terminal.deadBarHint'))
    )

    const actions = h('div', 'term-dead-actions')
    const restartBtn = h('button', 'term-dead-btn term-dead-btn-primary')
    restartBtn.type = 'button'
    restartBtn.append(svgIcon('refresh', 'term-dead-btn-ic'), h('span', '', t('terminal.restart')))
    restartBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.host.onRestartPane(this)
    })

    const closeBtn = h('button', 'term-dead-btn')
    closeBtn.type = 'button'
    closeBtn.append(svgIcon('close', 'term-dead-btn-ic'), h('span', '', t('common.close')))
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      this.host.onClosePane(this)
    })

    actions.append(restartBtn, closeBtn)
    bar.append(ic, info, actions)
    this.el.append(bar)
    this.deadBarEl = bar
  }

  private shouldTrimTrailingNewline(): boolean {
    const p = this.profile()
    if (typeof p?.trimTrailingNewlineOnPaste === 'boolean') return p.trimTrailingNewlineOnPaste
    return this.host.getSettings().effective.profileDefaults.trimTrailingNewlineOnPaste ?? true
  }

  getSelectedText(): string {
    if (!this.xterm.hasSelection()) return ''
    const raw = this.xterm.getSelection()
    if (this.profile()?.trimTrailingWhitespace) {
      return raw.replace(/[ \t]+(?=\r?\n|$)/g, '')
    }
    return raw
  }

  copySelection(): boolean {
    let sel = this.getSelectedText()
    if (!sel) return false
    if (this.shouldTrimTrailingNewline()) {
      const stripped = sel.replace(/(?:\r\n|\r|\n)+$/, '')
      if (!/[\r\n]/.test(stripped)) {
        sel = stripped
      }
    }
    if (!sel) return false
    api.clipboard.write(sel)
    return true
  }

  async pasteText(raw: string): Promise<void> {
    if (!raw || this.disposed || this.status === 'exited') return
    // Strip trailing newline(s) BEFORE path conversion and multiline confirmation so
    // single copied commands (e.g. `git status\n`) never auto-execute or trigger a false
    // multiline dialog. Skip trimming in alternate screen so vim/nano/TUIs stay untouched.
    const prepared = !this.inAltScreen && this.shouldTrimTrailingNewline()
      ? raw.replace(/(?:\r\n|\r|\n)+$/, '')
      : raw
    if (!prepared) return
    const converted = convertPaste(prepared, this.dialect)
    const p = this.profile()
    if (p?.confirmMultilinePaste && /[\r\n]/.test(converted)) {
      const lines = converted.split(/\r?\n/)
      const preview = lines
        .slice(0, 5)
        .map((l) => (l.length > 80 ? l.slice(0, 80) + '…' : l))
        .join('\n')
      const extra = lines.length > 5 ? `\n${t('terminal.pasteMoreLines', { count: lines.length - 5 })}` : ''
      const choice = await api.confirm(
        t('terminal.pasteConfirmTitle', { count: lines.length }),
        `${preview}${extra}`,
        [t('common.paste'), t('common.cancel')]
      )
      if (this.disposed) return
      if (choice !== 0) {
        this.focus()
        return
      }
    }
    this.xterm.paste(converted)
    this.focus()
  }

  /**
   * Jumps to the previous (-1) or next (+1) command prompt using OSC 133 marks
   * and outlines the command + output block.
   */
  jumpToPrompt(dir: -1 | 1): void {
    const x = this.xterm
    const lines = this.marks.filter((m) => !m.marker.isDisposed).map((m) => m.marker.line)
    if (!lines.length) return
    const live = lines.length - 1
    let i = this.jumpLine == null ? live : lines.indexOf(this.jumpLine)
    if (i < 0) i = live
    i = Math.max(0, i + dir)
    this.clearJump()
    if (i >= live) {
      x.scrollToBottom()
      return
    }
    const line = lines[i]
    const nextLine = lines[i + 1]
    const height = Math.max(1, Math.min(nextLine - line, x.rows))
    const b = x.buffer.active
    if (line < b.viewportY || line + height > b.viewportY + x.rows) x.scrollToLine(Math.max(0, line - 1))
    this.jumpLine = line
    const marker = x.registerMarker(line - (b.baseY + b.cursorY))
    if (!marker) return
    this.jumpDeco = x.registerDecoration({ marker, width: x.cols, height, layer: 'top' }) ?? null
    this.jumpDeco?.onRender((el) => el.classList.add('cmd-focus'))
    this.jumpDeco?.onDispose(() => marker.dispose())
  }

  /** Selects the jumped command block, or the most recent completed command + output. */
  selectCommand(): void {
    const x = this.xterm
    const lines = this.marks.filter((m) => !m.marker.isDisposed).map((m) => m.marker.line)
    if (lines.length < 2) return
    let idx = this.jumpLine != null ? lines.indexOf(this.jumpLine) : lines.length - 2
    if (idx < 0 || idx >= lines.length - 1) idx = lines.length - 2
    const startLine = lines[idx]
    const endLine = Math.max(startLine, lines[idx + 1] - 1)
    x.selectLines(startLine, endLine)
  }

  private clearJump(): void {
    this.jumpDeco?.dispose()
    this.jumpDeco = null
    this.jumpLine = null
  }

  private setStatus(s: PaneStatus): void {
    if (this.status === s) return
    this.status = s
    if (s !== 'busy' && s !== 'attention') this.clearIdleAttentionTimer()
    this.host.onStatusChange(this)
  }

  private armIdleAttentionTimer(): void {
    this.clearIdleAttentionTimer()
    this.idleAttentionTimer = window.setTimeout(() => {
      if (this.disposed) return
      if (this.status === 'busy' && !this.isEffectivelyFocused() && this.looksLikeWaitingForPrompt()) {
        this.setStatus('attention')
      }
    }, 2500)
  }

  private looksLikeWaitingForPrompt(): boolean {
    const b = this.xterm.buffer.active
    const end = b.baseY + b.cursorY
    for (let i = end; i >= Math.max(0, end - 2); i--) {
      const text = b.getLine(i)?.translateToString(true).trim() ?? ''
      if (!text) continue
      return INTERACTIVE_PROMPT_RE.test(text)
    }
    return false
  }

  private clearIdleAttentionTimer(): void {
    if (this.idleAttentionTimer) {
      window.clearTimeout(this.idleAttentionTimer)
      this.idleAttentionTimer = 0
    }
  }

  private setProgress(next: PaneProgress): void {
    if (this.progressClearTimer) {
      window.clearTimeout(this.progressClearTimer)
      this.progressClearTimer = 0
    }
    const clamped: PaneProgress = {
      state: next.state,
      value: Math.max(0, Math.min(100, Math.round(next.value)))
    }
    if (clamped.state !== 'none') {
      // Auto-clear stuck progress bars after 120s of silence so slow builds retain progress.
      this.progressClearTimer = window.setTimeout(() => {
        if (!this.disposed) this.setProgress({ state: 'none', value: 0 })
      }, PROGRESS_AUTO_CLEAR_MS)
    }
    if (this.progress.state === clamped.state && this.progress.value === clamped.value) return
    this.progress = clamped
    this.host.onProgressChange(this)
  }

  private updateCwd(rawPath: string): void {
    const cleaned = rawPath.trim().replace(/^"(.*)"$/, '$1')
    if (!cleaned) return
    let p = cleaned
    if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1)
    const cwd = fromDialect(p, this.dialect)
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd
      this.updateSplitHeader()
      this.host.onCwdChange(this)
      this.host.onTitleChange(this)
    }
  }

  private triggerVisualBell(): void {
    if (this.bellFlashTimer) window.clearTimeout(this.bellFlashTimer)
    this.bellFlashEl.classList.remove('flash')
    // Force reflow so consecutive bells re-trigger the animation cleanly.
    void this.bellFlashEl.offsetWidth
    this.bellFlashEl.classList.add('flash')
    this.bellFlashTimer = window.setTimeout(() => {
      this.bellFlashEl.classList.remove('flash')
      this.bellFlashTimer = 0
    }, 240)
  }

  private registerOscAndEvents(): void {
    const x = this.xterm

    // OSC 0 / 2: Dynamic tab title updates.
    this.disposables.push(
      x.onTitleChange((title) => {
        const clean = title.trim()
        if (clean !== this.customTitle) {
          this.customTitle = clean
          this.updateSplitHeader()
          this.host.onTitleChange(this)
        }
      })
    )

    // Alternate screen toggle: restore opaque floor for TUIs when enabled.
    this.disposables.push(
      x.buffer.onBufferChange((buf: IBuffer) => {
        const nextAlt = buf.type === 'alternate'
        if (nextAlt !== this.inAltScreen) {
          this.inAltScreen = nextAlt
          this.syncSurface()
        }
      })
    )

    // BEL handler honoring profile.bellStyle consistently across focused/unfocused states.
    this.disposables.push(
      x.onBell(() => {
        const style = this.profile()?.bellStyle ?? 'badge'
        if (style === 'none') return
        const focused = this.isEffectivelyFocused()
        if (style === 'sound') {
          playBellTone()
        }
        if (focused) {
          if (style === 'visual' || style === 'badge') {
            this.triggerVisualBell()
          }
          return
        }
        if (this.status === 'busy' || this.status === 'idle') {
          this.setStatus('attention')
        }
        if (style === 'badge' || style === 'sound') {
          this.host.onNotification(this, {
            title: this.displayTitle(),
            body: t('terminal.bellNotification'),
            level: 'attention',
            source: 'bell'
          })
        }
      })
    )

    // OSC 7: shell CWD as file://host/path.
    this.disposables.push(
      x.parser.registerOscHandler(7, (data) => {
        const m = /^file:\/\/[^/]*(\/.*)$/.exec(data)
        if (!m) return false
        let p = m[1]
        try {
          if (/%[0-9a-f]{2}/i.test(p)) p = decodeURIComponent(p)
        } catch {
          // Malformed percent-encoding; use raw path.
        }
        this.updateCwd(p)
        return true
      })
    )

    // OSC 9: ConEmu progress (9;4), ConEmu/WT CWD (9;9), guard 9;1..9;12, or plain notification.
    this.disposables.push(
      x.parser.registerOscHandler(9, (data) => {
        if (data === '4' || data.startsWith('4;')) {
          this.handleOsc9Progress(data.slice(2))
          return true
        }
        if (data.startsWith('9;')) {
          this.updateCwd(data.slice(2))
          return true
        }
        // CRITICAL GUARD: Do NOT treat ConEmu numeric subcommands 9;1..9;12 as notifications.
        if (/^(?:[1-9]|1[0-2])(?:;|$)/.test(data)) {
          return true
        }
        const msg = data.trim()
        if (msg && this.host.getSettings().effective.integrations.agentNotifications) {
          this.host.onNotification(this, {
            title: this.displayTitle(),
            body: msg,
            level: 'info',
            source: 'osc9'
          })
        }
        return true
      })
    )

    // OSC 777: rxvt / urxvt / GNOME notification protocol (777;notify;title;body).
    this.disposables.push(
      x.parser.registerOscHandler(777, (data) => {
        const parts = data.split(';')
        if (parts[0] !== 'notify') return false
        if (!this.host.getSettings().effective.integrations.agentNotifications) return true
        const title = (parts[1] ?? '').trim() || this.displayTitle()
        const body = parts.slice(2).join(';').trim()
        if (!this.isEffectivelyFocused() && (this.status === 'busy' || this.status === 'idle')) {
          this.setStatus('attention')
        }
        this.host.onNotification(this, {
          title,
          body,
          level: 'attention',
          source: 'osc777'
        })
        return true
      })
    )

    // OSC 99: Kitty Desktop Notification Protocol (chunked + p=? capability query).
    this.disposables.push(
      x.parser.registerOscHandler(99, (data) => {
        this.handleOsc99(data)
        return true
      })
    )

    // OSC 133: FinalTerm shell integration (A prompt, B cmd start, C output start, D finished).
    this.disposables.push(
      x.parser.registerOscHandler(133, (data) => {
        const [kind, arg] = data.split(';')
        if (kind === 'A') {
          const last = this.marks[this.marks.length - 1]
          const line = x.buffer.active.baseY + x.buffer.active.cursorY
          if (last && !last.marker.isDisposed && last.marker.line === line && last.exit === undefined) return true
          const marker = x.registerMarker(0)
          if (marker) this.marks.push({ marker })
          if (this.marks.length > 2000) {
            const removed = this.marks.splice(0, 500)
            for (const m of removed) {
              m.deco?.dispose()
              m.marker.dispose()
            }
          }
        } else if (kind === 'B') {
          const b = x.buffer.active
          this.run.start?.dispose()
          this.run.promptEnd?.dispose()
          this.run = { promptEnd: x.registerMarker(0), promptEndX: b.cursorX }
        } else if (kind === 'C') {
          this.hasSilentCdBinding = false
          this.setStatus('busy')
          this.armIdleAttentionTimer()
          const b = x.buffer.active
          this.run.start?.dispose()
          this.run = {
            ...this.run,
            start: x.registerMarker(0),
            startX: b.cursorX,
            startedAt: Date.now(),
            cwd: this.cwd
          }
        } else if (kind === 'D') {
          const code = arg != null && arg !== '' ? Number(arg) : 0
          const exitCode = Number.isFinite(code) ? code : 0
          const { command, durationSec, recorded } = this.remember(exitCode)
          const mark = this.marks[this.marks.length - 1]
          if (mark && !mark.marker.isDisposed) {
            mark.exit = exitCode
            mark.deco?.dispose()
            mark.deco = x.registerDecoration({ marker: mark.marker, x: 0, width: 1, layer: 'top' })
            mark.deco?.onRender((el) => {
              el.classList.add('cmd-mark', exitCode === 0 ? 'ok' : 'fail')
              el.title = exitCode === 0 ? '' : t('terminal.exitCode', { code: String(exitCode) })
            })
          }
          this.setStatus(exitCode === 0 ? 'idle' : 'failed')
          if (recorded) {
            void recorded.finally(() => {
              if (!this.disposed) this.host.onCommandFinished(this, exitCode)
            })
          } else {
            this.host.onCommandFinished(this, exitCode)
          }

          // Long-command completion notification when unfocused.
          const integ = this.host.getSettings().effective.integrations
          if (
            integ.agentNotifications &&
            integ.longCommandNotifySeconds > 0 &&
            durationSec >= integ.longCommandNotifySeconds &&
            !this.isEffectivelyFocused()
          ) {
            const label = command ? (command.length > 64 ? command.slice(0, 64) + '…' : command) : this.displayTitle()
            this.host.onNotification(this, {
              title: exitCode === 0 ? t('terminal.commandFinished') : t('terminal.commandFailed', { code: String(exitCode) }),
              body: `${label} (${formatDuration(durationSec)})`,
              level: exitCode === 0 ? 'info' : 'error',
              source: 'long-command'
            })
          }
        }
        return true
      })
    )

    // OSC 633: VS Code shell integration command line (E;) & properties (P;ClearLine=1, P;SilentCd=1).
    this.disposables.push(
      x.parser.registerOscHandler(633, (data) => {
        if (data.startsWith('E;')) {
          this.run = { ...this.run, command: unescapeCommandLine(data.slice(2)) }
        } else if (data.startsWith('P;')) {
          const prop = data.slice(2)
          if (prop === 'ClearLine=1') this.hasClearLineBinding = true
          else if (prop === 'ClearLine=0') this.hasClearLineBinding = false
          else if (prop === 'SilentCd=1') this.hasSilentCdBinding = true
          else if (prop === 'SilentCd=0') this.hasSilentCdBinding = false
        }
        return true
      })
    )
  }

  private handleOsc9Progress(payload: string): void {
    const [stRaw, prRaw] = payload.split(';')
    const st = Number(stRaw ?? 0)
    const pr = prRaw != null && prRaw !== '' ? Number(prRaw) : Number.NaN
    if (st === 0 || Number.isNaN(st)) {
      this.setProgress({ state: 'none', value: 0 })
    } else if (st === 1) {
      this.setProgress({ state: 'normal', value: Number.isFinite(pr) ? pr : 0 })
    } else if (st === 2) {
      this.setProgress({ state: 'error', value: Number.isFinite(pr) ? pr : 100 })
    } else if (st === 3) {
      this.setProgress({ state: 'indeterminate', value: 0 })
    } else if (st === 4) {
      this.setProgress({ state: 'paused', value: Number.isFinite(pr) ? pr : 100 })
    }
  }

  private handleOsc99(data: string): void {
    const sep = data.indexOf(';')
    const metaStr = sep >= 0 ? data.slice(0, sep) : data
    const rawPayload = sep >= 0 ? data.slice(sep + 1) : ''

    const meta = new Map<string, string>()
    if (metaStr) {
      for (const pair of metaStr.split(':')) {
        const eq = pair.indexOf('=')
        if (eq > 0) meta.set(pair.slice(0, eq), pair.slice(eq + 1))
      }
    }

    const rawId = meta.get('i') ?? ''
    // Sanitize identifier strictly to Kitty's allowed set [a-zA-Z0-9_-+.] to prevent input injection.
    const safeId = rawId.replace(/[^a-zA-Z0-9_\-+.]/g, '').slice(0, 64)
    const part = meta.get('p') ?? 'title'

    // Capability query (p=?): respond immediately so OpenCode and Kitty-aware TUIs enable rich notifications.
    if (part === '?') {
      const idSegment = safeId ? `i=${safeId}:` : ''
      const reply = `\x1b]99;${idSegment}p=?;a=focus:o=always,unfocused,invisible:p=title,body:u=0,1,2\x1b\\`
      if (this.info) api.term.write(this.info.id, reply)
      else void this.writeRaw(reply)
      return
    }

    if (part === 'close') {
      if (safeId) this.osc99Pending.delete(safeId)
      return
    }

    if (part !== 'title' && part !== 'body') return

    const done = meta.get('d') !== '0'
    const encoded = meta.get('e') === '1'
    const slotKey = safeId || '__anon__'

    let entry = this.osc99Pending.get(slotKey)
    if (!entry) {
      if (this.osc99Pending.size >= 32) {
        const firstKey = this.osc99Pending.keys().next().value
        if (firstKey !== undefined) this.osc99Pending.delete(firstKey)
      }
      entry = {
        title: '',
        body: '',
        titleB64: '',
        bodyB64: '',
        urgency: 'attention',
        occasion: 'always',
        size: 0
      }
      this.osc99Pending.set(slotKey, entry)
    }

    const u = meta.get('u')
    if (u === '0') entry.urgency = 'info'
    else if (u === '1') entry.urgency = 'attention'
    else if (u === '2') entry.urgency = 'error'

    const o = meta.get('o')
    if (o === 'always' || o === 'unfocused' || o === 'invisible') {
      entry.occasion = o
    }

    if (entry.size + rawPayload.length <= 16_384) {
      entry.size += rawPayload.length
      if (encoded) {
        // Support both chunked-before-encoding (padded per chunk) and chunked-after-encoding.
        if (rawPayload.endsWith('=') || done) {
          const combined = (part === 'body' ? entry.bodyB64 : entry.titleB64) + rawPayload
          if (part === 'body') entry.bodyB64 = ''
          else entry.titleB64 = ''
          try {
            const decoded = decodeBase64Utf8(combined)
            if (part === 'body') entry.body += decoded
            else entry.title += decoded
          } catch {
            // Drop malformed base64 fragment safely.
          }
        } else {
          if (part === 'body') entry.bodyB64 += rawPayload
          else entry.titleB64 += rawPayload
        }
      } else {
        if (part === 'body') entry.body += rawPayload
        else entry.title += rawPayload
      }
    }

    if (!done) return
    this.osc99Pending.delete(slotKey)

    // Flush any remaining buffered base64 without trailing '='.
    if (entry.titleB64) {
      try {
        entry.title += decodeBase64Utf8(entry.titleB64)
      } catch {
        // Ignore malformed tail.
      }
    }
    if (entry.bodyB64) {
      try {
        entry.body += decodeBase64Utf8(entry.bodyB64)
      } catch {
        // Ignore malformed tail.
      }
    }

    const title = entry.title.trim() || entry.body.trim()
    const body = entry.title.trim() ? entry.body.trim() : ''
    if (!title) return

    if (!this.host.getSettings().effective.integrations.agentNotifications) return
    if (entry.occasion === 'unfocused' && this.isEffectivelyFocused()) return
    if (entry.occasion === 'invisible' && this.host.isWindowFocused() && this.host.isTabActive()) return

    if (
      !this.isEffectivelyFocused() &&
      entry.urgency !== 'info' &&
      (this.status === 'busy' || this.status === 'idle')
    ) {
      this.setStatus('attention')
    }

    this.host.onNotification(this, {
      title,
      body,
      level: entry.urgency,
      source: 'osc99'
    })
  }

  private rows(from: number, to: number, firstX = 0): string {
    const b = this.xterm.buffer.active
    const out: string[] = []
    for (let i = Math.max(0, from); i < to; i++) {
      const l = b.getLine(i)
      if (!l) continue
      let s = l.translateToString(true)
      if (i === from && firstX) s = s.slice(firstX)
      if (l.isWrapped && out.length) out[out.length - 1] += s
      else out.push(s)
    }
    return out.join('\n')
  }

  private remember(exit: number): { command: string; durationSec: number; recorded: Promise<void> | null } {
    const r = this.run
    this.run = {}
    if (!this.info || !r.start || r.startedAt == null) {
      r.start?.dispose()
      r.promptEnd?.dispose()
      return { command: '', durationSec: 0, recorded: null }
    }
    const durationMs = Date.now() - r.startedAt
    const b = this.xterm.buffer.active
    const end = b.baseY + b.cursorY + (b.cursorX > 0 ? 1 : 0)
    let command = r.command
    if (command == null && r.promptEnd && !r.promptEnd.isDisposed && !r.start.isDisposed) {
      command = this.rows(r.promptEnd.line, r.start.line + (r.startX ? 1 : 0), r.promptEndX).trim()
    }
    let recorded: Promise<void> | null = null
    const histSettings = this.host.getSettings().effective.history
    if (command && histSettings.enabled) {
      let output = ''
      if (histSettings.captureOutput && !r.start.isDisposed && r.start.line >= 0 && r.start.line < end) {
        let raw = this.rows(r.start.line, end, r.startX)
        if (r.startX && raw.startsWith('\n')) raw = raw.slice(1)
        output = raw.replace(/[ \t]+\n/g, '\n').replace(/\s+$/, '')
      }
      recorded = api.history.record({
        command,
        cwd: r.cwd ?? this.cwd,
        exit,
        startedAt: r.startedAt,
        durationMs,
        output,
        truncated: r.start.isDisposed,
        shell: this.info.shell,
        session: this.session
      })
    }
    r.start.dispose()
    r.promptEnd?.dispose()
    return { command: command ?? '', durationSec: durationMs / 1000, recorded }
  }

  private registerFileLinks(): void {
    const x = this.xterm
    this.disposables.push(
      x.registerLinkProvider({
        provideLinks: (y, callback) => {
          const buf = x.buffer.active
          let first = y - 1
          while (first > 0 && buf.getLine(first)?.isWrapped) first--
          let last = y - 1
          while (buf.getLine(last + 1)?.isWrapped) last++
          if (last - first > 20) return callback(undefined)

          const rows: IBufferLine[] = []
          for (let r = first; r <= last; r++) {
            const line = buf.getLine(r)
            if (line) rows.push(line)
          }

          // Walk xterm cells explicitly with cell.getWidth() so wide CJK/emoji
          // characters and wrapped lines map every UTF-16 offset to exact 1-based buffer coords.
          const cols = x.cols
          const nullCell = buf.getNullCell()
          let text = ''
          const starts: Array<{ x: number; y: number }> = []
          const ends: Array<{ x: number; y: number }> = []

          for (let r = 0; r < rows.length; r++) {
            const line = rows[r]
            const rowNum = first + r + 1
            const isLast = r === rows.length - 1
            let maxCol = Math.min(line.length, cols)
            if (isLast) {
              while (maxCol > 0) {
                const c = line.getCell(maxCol - 1, nullCell)
                const ch = c?.getChars() ?? ''
                const w = c?.getWidth() ?? 0
                if (w === 0 || (ch !== '' && ch !== ' ')) break
                maxCol--
              }
            }
            for (let col = 0; col < maxCol; col++) {
              const cell = line.getCell(col, nullCell)
              if (!cell) continue
              const width = cell.getWidth()
              if (width === 0) continue
              let chars = cell.getChars()
              if (chars === '') {
                // Skip trailing empty wrap padding before a wide character on the next wrapped row.
                if (!isLast && col === maxCol - 1) {
                  const nextFirst = rows[r + 1]?.getCell(0, nullCell)
                  if ((nextFirst?.getWidth() ?? 1) === 2) continue
                }
                chars = ' '
              }
              const startPos = { x: col + 1, y: rowNum }
              const endPos = { x: Math.min(cols, col + width), y: rowNum }
              for (let k = 0; k < chars.length; k++) {
                starts.push(startPos)
                ends.push(endPos)
              }
              text += chars
            }
          }

          const matches = findPaths(text)
          if (!matches.length) return callback(undefined)
          const modLabel = isMac ? '⌘' : 'Ctrl'

          void Promise.all(
            matches.map(async (m): Promise<ILink | null> => {
              const start = starts[m.start]
              const end = ends[m.end - 1]
              if (!start || !end) return null
              if (end.y < y || start.y > y) return null
              const abs = this.resolvePath(m.path)
              if (!abs) return null
              const st = await statCached(abs)
              if (this.disposed || !st) return null
              return {
                range: { start, end },
                text: text.slice(m.start, m.end),
                decorations: { underline: true, pointerCursor: false },
                hover: (e) => {
                  this.el.classList.add('term-link-hover')
                  showLinkHint(this, t('terminal.linkHintFile', { mod: modLabel }), e.clientX, e.clientY)
                },
                leave: () => {
                  this.el.classList.remove('term-link-hover')
                  hideLinkHint(this)
                },
                activate: (e) => {
                  if (e.altKey) {
                    this.host.onOpenLinkInIde({ path: abs, line: m.line, col: m.col })
                    return
                  }
                  if (e.ctrlKey || e.metaKey) {
                    this.host.onOpenLink({ path: abs, line: m.line, col: m.col })
                  }
                }
              }
            })
          ).then((links) => {
            if (this.disposed) return
            const ok = links.filter((l): l is ILink => l !== null)
            callback(ok.length ? ok : undefined)
          })
        }
      })
    )
  }

  private resolvePath(p: string): string | null {
    if (p.startsWith('~/') || p.startsWith('~\\')) return join(api.sys.home, p.slice(2))
    if (isWindowsPath(p)) return normalize(p)
    if (p.startsWith('/')) return fromDialect(p, this.dialect)
    if (p.startsWith('\\')) return null
    return join(this.cwd, p)
  }

  private activateUri(e: MouseEvent, uri: string): void {
    const wantsIde = e.altKey
    const wantsOpen = e.ctrlKey || e.metaKey
    if (!wantsOpen && !wantsIde) return

    const m = /^file:\/\/[^/]*(\/.*)$/.exec(uri)
    if (m) {
      let p = m[1]
      try {
        p = decodeURIComponent(p)
      } catch {
        // Malformed percent-encoding in OSC 8 URI; fall back to raw string.
      }
      if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1)
      const lineMatch = /#L?(\d+)(?::(\d+))?$/.exec(p)
      p = p.replace(/#.*$/, '')
      const abs = fromDialect(p, this.dialect)
      const line = lineMatch ? Number(lineMatch[1]) : undefined
      const col = lineMatch?.[2] ? Number(lineMatch[2]) : undefined
      void statCached(abs).then((st) => {
        if (this.disposed || !st) return
        if (wantsIde) this.host.onOpenLinkInIde({ path: abs, line, col })
        else this.host.onOpenLink({ path: abs, line, col })
      })
    } else if (/^(?:https?|mailto):/i.test(uri) && wantsOpen) {
      window.open(uri)
    }
  }

  private registerKeys(): void {
    const x = this.xterm
    x.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      const mod = isMac ? e.metaKey : e.ctrlKey

      // Search bar shortcuts while focus stays inside the terminal.
      if (this.host.isSearchOpen()) {
        if (e.key === 'Escape' && !mod && !e.shiftKey && !e.altKey) {
          e.preventDefault()
          this.host.onCloseSearch()
          return false
        }
        if (e.key === 'F3' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault()
          this.host.onSearchStep(e.shiftKey ? -1 : 1)
          return false
        }
      }

      // Copy when text is selected; otherwise Ctrl+C passes through as SIGINT.
      if (mod && !e.altKey && e.code === 'KeyC' && x.hasSelection() && (e.shiftKey || !isMac || e.metaKey)) {
        this.copySelection()
        e.preventDefault()
        return false
      }
      // Ctrl+Shift+C copies selection when present (window shortcut handles CWD copy when empty).
      if (mod && e.shiftKey && !e.altKey && e.code === 'KeyC') {
        if (x.hasSelection()) this.copySelection()
        e.preventDefault()
        return false
      }
      // Ctrl+Insert copies, Shift+Insert pastes (Windows Terminal / conhost standard).
      if (e.code === 'Insert' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        this.copySelection()
        e.preventDefault()
        return false
      }

      // Exited / dead pane: allow restart (Enter) and close (Escape), block PTY input.
      if (this.status === 'exited') {
        if (e.key === 'Escape' && !mod && !e.shiftKey && !e.altKey) {
          e.preventDefault()
          if (x.hasSelection()) {
            x.clearSelection()
          } else {
            this.host.onClosePane(this)
          }
          return false
        }
        if (e.key === 'Enter' && !mod && !e.shiftKey && !e.altKey) {
          e.preventDefault()
          this.host.onRestartPane(this)
          return false
        }
        return false
      }

      if (e.code === 'Insert' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault()
        void api.clipboard.read().then((t) => this.pasteText(t))
        return false
      }
      // Paste via Mod+V or Mod+Shift+V.
      if (mod && !e.altKey && e.code === 'KeyV') {
        e.preventDefault()
        void api.clipboard.read().then((t) => this.pasteText(t))
        return false
      }
      // Escape clears selection when text is selected.
      if (e.key === 'Escape' && !mod && !e.shiftKey && !e.altKey && x.hasSelection()) {
        x.clearSelection()
        e.preventDefault()
        return false
      }
      // Ctrl+Shift+F opens Find bar even if not captured globally.
      if (mod && e.shiftKey && !e.altKey && e.code === 'KeyF') {
        e.preventDefault()
        this.host.onOpenSearch()
        return false
      }
      return true
    })
  }

  private registerInternalDrop(): void {
    this.el.addEventListener('dragover', (e) => {
      if (!e.dataTransfer) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      this.el.classList.add('drop-target')
    })
    this.el.addEventListener('dragleave', (e) => {
      if (e.relatedTarget instanceof Node && this.el.contains(e.relatedTarget)) return
      this.el.classList.remove('drop-target')
    })
    this.el.addEventListener('drop', (e) => {
      e.preventDefault()
      this.el.classList.remove('drop-target')
      const dt = e.dataTransfer
      if (!dt) return
      const inner = dt.getData('application/x-byndery-paths')
      let paths: string[] = []
      if (inner) {
        try {
          const parsed = JSON.parse(inner)
          if (Array.isArray(parsed)) paths = parsed.filter((v): v is string => typeof v === 'string')
        } catch {
          // Ignore malformed internal drag payload.
        }
      } else {
        // Fallback for non-Tauri browser drag-drop.
        const uriList = dt.getData('text/uri-list')
        if (uriList) {
          paths = uriList
            .split(/\r?\n/)
            .filter((l) => l && !l.startsWith('#'))
            .map((u) => {
              const m = /^file:\/\/[^/]*(\/.*)$/.exec(u)
              if (!m) return ''
              try {
                let p = decodeURIComponent(m[1])
                if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1)
                return p
              } catch {
                return ''
              }
            })
            .filter(Boolean)
        }
      }
      if (!paths.length) return
      this.dropPaths(paths)
    })
  }

  /** Formats and pastes dropped OS/tree file paths into this pane. */
  dropPaths(paths: string[]): void {
    if (!paths.length || this.disposed || this.status === 'exited') return
    const text = paths.map((p) => this.pathForShell(normalize(p))).join(' ') + ' '
    void this.send(text)
    this.host.onFocus(this)
    this.focus()
  }

  private registerMouseAndFocus(): void {
    this.el.addEventListener('mousedown', () => {
      this.host.onFocus(this)
    })

    this.el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      this.host.onFocus(this)
      if (this.profile()?.rightClickPastes && !e.shiftKey) {
        if (this.xterm.hasSelection()) {
          this.copySelection()
          this.xterm.clearSelection()
          this.focus()
          return
        }
        if (this.status === 'exited') return
        void api.clipboard.read().then((t) => this.pasteText(t))
        return
      }
      void this.openContextMenu()
    })

    this.disposables.push(
      this.xterm.onSelectionChange(() => {
        if (this.profile()?.copyOnSelect && this.xterm.hasSelection()) {
          this.copySelection()
        }
      })
    )

    // Keep DECSET 1004 focus tracking aligned with xterm's own textarea focus/blur events.
    this.xterm.textarea?.addEventListener('focus', () => {
      this.lastReportedFocus = true
      if (this.status === 'attention') this.setStatus('busy')
      this.host.onFocus(this)
    })
    this.xterm.textarea?.addEventListener('blur', () => {
      this.lastReportedFocus = false
      this.el.classList.remove('term-link-hover')
      hideLinkHint(this)
    })
  }

  private async openContextMenu(): Promise<void> {
    const hasSel = this.xterm.hasSelection()
    const isExited = this.status === 'exited'
    const hasMarks = this.marks.filter((m) => !m.marker.isDisposed).length >= 2
    const canSplitH = this.host.canSplit('horizontal')
    const canSplitV = this.host.canSplit('vertical')
    const canZoom = this.host.canZoom()
    const zoomed = this.host.isZoomed()
    const profile = this.profile()
    const profileName = this.info?.profileName ?? profile?.name ?? t('terminal.defaultTitle')
    const adminLabel =
      api.platform !== 'win32' || profile?.shellKind === 'wsl'
        ? t('terminal.roleRoot')
        : t('terminal.roleAdmin')

    const items: MenuItem[] = [
      { id: 'copy', label: t('common.copy'), accel: 'CmdOrCtrl+C', icon: 'copy', enabled: hasSel },
      { id: 'paste', label: t('common.paste'), accel: 'CmdOrCtrl+V', icon: 'clipboard', enabled: !isExited },
      { id: 'copy-cwd', label: t('terminal.copyWorkingDirectory'), accel: 'CmdOrCtrl+Shift+C', icon: 'folder', enabled: !!this.cwd },
      { separator: true },
      { id: 'find', label: t('terminal.findEllipsis'), accel: 'CmdOrCtrl+F', icon: 'search' },
      { id: 'all', label: t('common.selectAll') },
      { id: 'select-cmd', label: t('terminal.selectCommandOutput'), enabled: hasMarks },
      { id: 'clear', label: t('terminal.clearTerminal'), icon: 'trash', enabled: !isExited },
      { separator: true },
      { id: 'split-h', label: t('terminal.splitRight'), icon: 'splitH', enabled: canSplitH },
      { id: 'split-v', label: t('terminal.splitDown'), icon: 'splitV', enabled: canSplitV },
      { id: 'zoom', label: zoomed ? t('terminal.restorePaneSize') : t('terminal.zoomPane'), icon: 'zoom', enabled: canZoom },
      { separator: true },
      { id: 'new', label: t('terminal.newProfileTab', { profile: profileName }), accel: 'CmdOrCtrl+T', icon: 'plus' },
      {
        id: 'new-admin',
        label: t('terminal.newAdminProfileTab', { role: adminLabel, profile: profileName }),
        accel: 'Alt+Shift+T',
        icon: 'shield'
      },
      ...(isExited ? [{ id: 'restart', label: t('terminal.restartTerminal'), icon: 'rotateCcw' }] : []),
      { id: 'close', label: canZoom ? t('terminal.closePane') : t('terminal.closeTab'), accel: 'CmdOrCtrl+W', icon: 'close', danger: true }
    ]

    const id = await api.menu(items)

    if (this.disposed) return
    if (id === 'copy') this.copySelection()
    else if (id === 'paste') void api.clipboard.read().then((t) => this.pasteText(t))
    else if (id === 'copy-cwd' && this.cwd) {
      const nativePath = api.platform === 'win32' ? this.cwd.replace(/\//g, '\\') : this.cwd
      api.clipboard.write(nativePath)
      showToast(t('terminal.copiedWorkingDirectory'), 'info', { detail: nativePath, durationMs: 1800 })
    } else if (id === 'find') this.host.onOpenSearch()
    else if (id === 'all') this.xterm.selectAll()
    else if (id === 'select-cmd') this.selectCommand()
    else if (id === 'clear') this.clear()
    else if (id === 'split-h') this.host.onSplit('horizontal')
    else if (id === 'split-v') this.host.onSplit('vertical')
    else if (id === 'split-admin-h') this.host.onSplitAdmin('horizontal')
    else if (id === 'split-admin-v') this.host.onSplitAdmin('vertical')
    else if (id === 'zoom') this.host.onToggleZoom()
    else if (id === 'new') this.host.onNewTab()
    else if (id === 'new-admin') this.host.onNewAdminTab()
    else if (id === 'restart') this.host.onRestartPane(this)
    else if (id === 'close') this.host.onClosePane(this)

    if (id !== 'find' && id !== 'close' && id !== 'restart') this.focus()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true

    releaseModHeld()
    hideLinkHint(this)
    this.el.classList.remove('term-link-hover')
    this.deadBarEl?.remove()
    this.deadBarEl = null

    this.resizeObserver.disconnect()
    window.clearTimeout(this.resizeTimer)
    window.clearTimeout(this.webglRecoveryTimer)
    this.clearIdleAttentionTimer()
    if (this.progressClearTimer) window.clearTimeout(this.progressClearTimer)
    if (this.bellFlashTimer) window.clearTimeout(this.bellFlashTimer)

    this.clearJump()
    for (const m of this.marks) {
      m.deco?.dispose()
      m.marker.dispose()
    }
    this.marks = []
    this.run.start?.dispose()
    this.run.promptEnd?.dispose()
    this.run = {}
    this.osc99Pending.clear()
    this.pendingInput.length = 0

    for (const d of this.disposables) d.dispose()
    this.disposables = []

    this.resetBgImgProbe()
    this.disableLigatures()
    this.suspendWebgl()

    if (this.info && this.status !== 'exited') {
      api.term.kill(this.info.id)
    }

    this.xterm.dispose()
    this.el.remove()
  }
}
