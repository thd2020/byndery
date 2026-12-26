// Runtime guards for ONLYOFFICE 9.3.0.133 running offline inside Byndery's
// same-origin loopback iframe (`IFRAME_ONLYOFFICE_CSP`).
//
// Preserves ALL upstream ONLYOFFICE branding, logos, and About legal notices
// intact pursuant to GNU AGPL-3.0 Section 7.

import { matchBridgedHostChord, type BridgedHostChord } from './protocol.ts'

export interface SavePoint {
  frame: Window
  index: number
  head: unknown
  items: unknown[] | null
}

export interface QueuedExportMeta {
  isHostRequest: boolean
  savePoint: SavePoint | null
}

export interface FrameGuardHooks {
  /** Absolute pack-relative URL to `sdkjs/common/wasm/x2t/x2t.worker.js`. */
  workerUrl: string
  /** Invoked during x2t-wasm conversion to update host progress & reset RPC watchdog. */
  onProgress?: (stage: string) => void
  /** Invoked when user clicks Save inside ONLYOFFICE chrome (forwards Mod+S to host). */
  onUserSaveIntent?: () => void
  /** Invoked when user presses a bridged Byndery host shortcut inside the editor iframe. */
  onHostShortcut?: (chord: BridgedHostChord) => void
  /** Invoked when the user focuses or interacts with the editor iframe. */
  onFrameFocus?: () => void
  /** Invoked when user-initiated or host-requested export queues a stream entry. */
  onExportQueued?: (win: Window, meta: QueuedExportMeta) => void
  /** Invoked if a host-requested `convertFromBin` fails before emitting a stream. */
  onHostSaveFailed?: (error: string) => void
  /** Returns true when a host `request-save` is currently triggering `asc_DownloadAs` or a deferred `downloadAs`. */
  isHostSaveTriggering?: () => boolean
  /** Runs a callback while marking the current synchronous turn as owned by a host `request-save`. */
  runWithHostSaveScope?: <T>(fn: () => T) => T
  /** Checks whether an `asc_CDownloadOptions` instance belongs to a host `request-save`. */
  isOwnedExportOptions?: (value: object) => boolean
}

// ── SDK Undo-History Save Point (post-save dirty tracking) ──────────────────

type SdkHistory = {
  Index?: number
  Points?: unknown[]
  Reset_SavedIndex?: (isUserSave?: boolean) => void
}

type HistoryFrameWindow = Window & {
  AscCommon?: { History?: SdkHistory }
  Asc?: { editor?: { CheckChangedDocument?: () => void } }
}

/** Captures the current ONLYOFFICE undo-history position for post-save dirty sync. */
export function captureSavePoint(win: Window): SavePoint | null {
  try {
    const frame = win as HistoryFrameWindow
    const history = frame.AscCommon?.History
    if (!history || typeof history.Index !== 'number' || !Array.isArray(history.Points)) {
      return null
    }
    const head = history.Points[history.Index]
    const items = (head as { Items?: unknown[] } | undefined)?.Items
    return {
      frame,
      index: history.Index,
      head,
      items: Array.isArray(items) ? [...items] : null,
    }
  } catch {
    return null
  }
}

/** Returns true if no undo-history edits occurred since `point` was captured. */
export function isSavePointCurrent(point: SavePoint | null): boolean {
  if (!point) return false
  try {
    const frame = point.frame as HistoryFrameWindow
    const history = frame.AscCommon?.History
    const api = frame.Asc?.editor
    if (!history || !api) return false
    if (typeof history.Reset_SavedIndex !== 'function' || typeof api.CheckChangedDocument !== 'function') {
      return false
    }
    if (history.Index !== point.index || history.Points?.[point.index] !== point.head) {
      return false
    }
    const items = (point.head as { Items?: unknown[] } | undefined)?.Items
    if (
      point.items &&
      (!Array.isArray(items) ||
        items.length !== point.items.length ||
        items.some((item, i) => item !== point.items![i]))
    ) {
      return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Advances ONLYOFFICE's internal `History.SavedIndex` and triggers
 * `CheckChangedDocument()` if no edits happened since `point` was captured,
 * so subsequent edits cleanly emit `onDocumentStateChange(true)` again.
 */
export function commitSavePoint(point: SavePoint | null): boolean {
  if (!isSavePointCurrent(point)) return false
  try {
    const frame = point!.frame as HistoryFrameWindow
    frame.AscCommon!.History!.Reset_SavedIndex!(true)
    frame.Asc!.editor!.CheckChangedDocument!()
    return true
  } catch {
    return false
  }
}

// ── Shared Font System Readiness (prevents cold-load -82 race) ───────────────

type FontSystemWindow = Window & {
  AscCommon?: {
    fetchFonts?: (cb: (fonts: unknown[]) => void) => unknown
    g_font_loader?: FontLoaderLike
    x2t?: X2tConverterLike
    sendImgUrls?: unknown
    g_oDocumentUrls?: DocumentUrlsLike
  }
  AscFonts?: {
    g_font_infos?: Array<Record<string, unknown>>
    getFontStream?: (index: number) => { data?: Uint8Array; size?: number }
  }
}

type FontLoaderLike = {
  fonts_loading?: Array<{
    indexR: number
    indexI: number
    indexB: number
    indexBI: number
    needR?: boolean
    needI?: boolean
    needB?: boolean
    needBI?: boolean
    NeedStyles?: number
  }>
  fontFiles?: Array<{
    Id?: string
    CheckLoaded?: () => boolean
    LoadFontAsync?: (path: string, cb: unknown) => unknown
    GetStreamIndex?: () => number
  }>
  fontFilesPath?: string
  LoadDocumentFonts?: (...args: unknown[]) => unknown
  LoadDocumentFonts2?: (...args: unknown[]) => unknown
}

type X2tConverterLike = {
  convertToBin?: (data: unknown, fileName?: string, fileExt?: string) => Promise<unknown>
  convertFromBin?: (request: Record<string, unknown>) => Promise<unknown>
  downloadFile?: (binary: object, fileName: string) => void
  __ooWorkerProxied?: boolean
  __ooSaveStreamTracked?: boolean
}

type DocumentUrlsLike = {
  mediaPrefix?: string
  addImageUrl: (name: string, url: string) => void
  getLocal: (url: string) => string | null
  getUrl: (path: string) => string | null
  getUrls: () => Record<string, string>
  getImageLocal: (url: string) => string | null
}

const FONT_SYSTEM_WAIT_MS = 15_000
const FONT_SYSTEM_POLL_MS = 50

export function isFontSystemReady(win: FontSystemWindow): boolean {
  const infos = win.AscFonts?.g_font_infos
  if (!Array.isArray(infos)) return false
  if (infos.length === 0) return true
  const files = win.AscCommon?.g_font_loader?.fontFiles
  return Array.isArray(files) && files.length > 0
}

async function waitForFontSystem(win: FontSystemWindow): Promise<boolean> {
  if (isFontSystemReady(win)) return true
  let waited = 0
  while (waited < FONT_SYSTEM_WAIT_MS) {
    await new Promise((r) => setTimeout(r, FONT_SYSTEM_POLL_MS))
    waited += FONT_SYSTEM_POLL_MS
    try {
      if (isFontSystemReady(win)) return true
    } catch {
      return false
    }
  }
  return false
}

// ── 1. SharedWorker Shadow (WKWebView & cold-profile stability) ──────────────

export function shadowSharedWorker(frame: Window): boolean {
  const win = frame as Window & { __bynderySharedWorkerShadowed?: boolean }
  if (!win.__bynderySharedWorkerShadowed) {
    try {
      Object.defineProperty(win, 'SharedWorker', { value: undefined, configurable: true })
      win.__bynderySharedWorkerShadowed = true
    } catch {
      return false
    }
  }
  return Boolean(win.__bynderySharedWorkerShadowed)
}

// ── 2. Local Chrome CSS (preserves ALL ONLYOFFICE logos & About intact!) ─────

export function injectBynderyFrameChromeCss(doc: Document): void {
  if (doc.getElementById('byndery-oo-chrome-css')) return
  const style = doc.createElement('style')
  style.id = 'byndery-oo-chrome-css'
  // Only hide co-authoring user presence widgets (non-existent in local mode)
  // and style our dynamic OS font picker labels. Never hide ONLYOFFICE logos
  // or About branding (AGPL-3.0 Section 7 intact).
  style.textContent = [
    '.btn-current-user, #tlb-box-users { display: none !important; }',
    '.combobox.fonts .font-item { display: flex !important; align-items: center !important; padding: 0 10px !important; }',
    '.byndery-font-tile { display: block; width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 28px; color: inherit; pointer-events: none; }',
  ].join('\n')
  ;(doc.head || doc.documentElement).appendChild(style)
}

// ── 3. Dynamic OS Font Picker Guard (replaces static 202-tile sprite sheet) ──

type FontModelLike = { get?: (field: string) => unknown }
type ComboBoxFontsInstance = {
  el?: HTMLElement
  store?: {
    length: number
    at: (idx: number) => FontModelLike | undefined
  }
  tiles?: Array<HTMLElement | null>
  spriteThumbs?: { width: number; heightOne: number; getImage: (idx: number) => HTMLElement }
}

export function installDynamicFontPickerGuard(win: Window): boolean {
  const frame = win as Window & {
    Common?: {
      UI?: {
        ComboBoxFonts?: {
          prototype?: Record<string, unknown> & { __bynderyDynamicFonts?: boolean }
        }
      }
    }
    $?: (sel: unknown) => {
      find: (s: string) => {
        css: (prop: string) => string
        height: () => number
        length: number
        [idx: number]: HTMLElement | undefined
      }
    }
    __bynderyFontPickerGuarded?: boolean
  }

  if (frame.__bynderyFontPickerGuarded) return true
  const proto = frame.Common?.UI?.ComboBoxFonts?.prototype
  if (!proto) return false

  if (!proto.__bynderyDynamicFonts) {
    const doc = win.document

    const makeFontTile = (name: string): HTMLSpanElement => {
      const span = doc.createElement('span')
      span.className = 'byndery-font-tile'
      span.textContent = name
      span.title = name
      if (name) {
        const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        span.style.fontFamily = `"${escaped}", system-ui, -apple-system, sans-serif`
      }
      return span
    }

    proto.loadSprite = function (this: ComboBoxFontsInstance, cb?: () => void) {
      this.spriteThumbs = {
        width: 300,
        heightOne: 28,
        getImage: () => makeFontTile(''),
      }
      if (typeof cb === 'function') cb()
    }

    proto.getImageUri = function () {
      return undefined
    }

    proto.flushVisibleFontsTiles = function (this: ComboBoxFontsInstance) {
      if (!Array.isArray(this.tiles)) return
      for (let i = this.tiles.length - 1; i >= 0; --i) {
        const node = this.tiles[i]
        if (node && node.parentNode) {
          node.parentNode.removeChild(node)
        }
        this.tiles[i] = null
      }
    }

    proto.updateVisibleFontsTiles = function (this: ComboBoxFontsInstance, _evt?: unknown, scrollTop?: number) {
      if (!this.store || !this.el) return
      const count = this.store.length
      if (!this.tiles) this.tiles = []
      while (this.tiles.length < count) this.tiles.unshift(null)
      if (this.tiles.length > count) this.tiles.length = count

      let offset = scrollTop
      if (offset === undefined || offset === null || Number.isNaN(offset)) {
        const rail = this.el.querySelector<HTMLElement>('.ps-scrollbar-x-rail')
        const rawBottom = rail ? parseInt(win.getComputedStyle(rail).bottom || '0', 10) : 0
        offset = Number.isFinite(rawBottom) ? rawBottom : 0
      }

      const menu = this.el.querySelector<HTMLElement>('.dropdown-menu')
      const menuHeight = menu ? menu.clientHeight || 280 : 280
      const visibleCount = Math.max(Math.floor(menuHeight / 28) + 4, 1)
      const firstVisible = Math.max(Math.floor(-offset / 28) - 1, 0)
      const lastVisible = firstVisible + visibleCount
      const anchors = this.el.querySelectorAll<HTMLElement>('a.font-item')

      for (let idx = 0; idx < count; idx++) {
        if (idx >= firstVisible && idx < lastVisible) {
          if (this.tiles[idx] === null) {
            const anchor = anchors[idx]
            if (!anchor) continue
            const model = this.store.at(idx)
            const name = String(model?.get?.('name') ?? '')
            const tile = makeFontTile(name)
            this.tiles[idx] = tile
            anchor.textContent = ''
            anchor.appendChild(tile)
          }
        } else {
          const existing = this.tiles[idx]
          if (existing) {
            existing.parentNode?.removeChild(existing)
            this.tiles[idx] = null
          }
        }
      }
    }

    proto.__bynderyDynamicFonts = true
  }

  frame.__bynderyFontPickerGuarded = true
  return true
}

// ── 3b. HarfBuzz Font Scale & FreeType DPI Guard (fixes CJK char overlap) ───

type HbFontFileLike = {
  m_pHBFont?: number
  m_fSize?: number
  m_unHorDpi?: number
  m_unVerDpi?: number
  m_pFace?: number
  GetFace?: () => number
  GetHBFont?: (() => number) & { __bynderyHbGuardedGetter?: boolean }
  SetHBFont?: ((ptr: number) => void) & { __bynderyHbGuardedSetter?: boolean }
  SetSizeAndDpi?: (size: number, hDpi: number, vDpi: number) => void
  __bynderyHbSize?: number
  __bynderyHbHDpi?: number
  __bynderyHbVDpi?: number
  __bynderyHbFace?: number
}

type FontInfoLike = {
  NeedStyles?: number
  needR?: boolean
  needI?: boolean
  needB?: boolean
  needBI?: boolean
  GetBaseStyle?: (style: number) => number
  CheckFontLoadStyles?: (() => void) & { __bynderyLoadStylesFixed?: boolean }
}

type HbAscFontsLike = {
  MEASURE_FONTSIZE?: number
  HB_FontFree?: (ptr: number) => void
  HB_ShapeText?: ((fontFile: HbFontFileLike, ...rest: unknown[]) => unknown) & {
    __bynderyHbShapeGuarded?: boolean
  }
  HB_ShapeString?: ((
    shaper: unknown,
    fontNameId: unknown,
    style: unknown,
    fontFile: HbFontFileLike,
    ...rest: unknown[]
  ) => unknown) & {
    __bynderyHbStringGuarded?: boolean
  }
  FT_Set_Char_Size?: (face: number, charWidth: number, charHeight: number, horzRes: number, vertRes: number) => unknown
  CFontFile?: {
    prototype?: HbFontFileLike & { __bynderyHbProtoGuarded?: boolean }
  }
  CFontInfo?: {
    prototype?: FontInfoLike
  }
}

type HbGuardWindow = Window & {
  AscFonts?: HbAscFontsLike
  Module?: {
    _ASC_HB_FontFree?: (ptr: number) => void
  }
  WebAssembly?: typeof WebAssembly & { __bynderyFontsWasmSniffed?: boolean }
  __bynderyHbFontFreeWasm?: (ptr: number) => void
}

function captureFontsWasmExports(fWin: HbGuardWindow, resolved: unknown): void {
  if (!resolved || typeof resolved !== 'object') return
  const inst = ('instance' in resolved ? (resolved as { instance?: unknown }).instance : resolved) as
    | { exports?: Record<string, unknown> }
    | undefined
  const exp = inst?.exports
  if (!exp) return
  // ONLYOFFICE 9.3.0.133 fonts.wasm exports: $a = _ASC_HB_ShapeText (7 args),
  // ab = _ASC_HB_FontFree (1 arg), Ua = _ASC_FT_Set_Char_Size (5 args).
  const shape = exp.$a
  const free = exp.ab
  const setSize = exp.Ua
  if (
    typeof shape === 'function' &&
    shape.length === 7 &&
    typeof free === 'function' &&
    free.length === 1 &&
    typeof setSize === 'function' &&
    setSize.length === 5
  ) {
    fWin.__bynderyHbFontFreeWasm = free as (ptr: number) => void
    if (fWin.AscFonts && typeof fWin.AscFonts.HB_FontFree !== 'function') {
      fWin.AscFonts.HB_FontFree = fWin.__bynderyHbFontFreeWasm
    }
  }
}

export function installFontsWasmExportSniffer(win: Window): void {
  const fWin = win as HbGuardWindow
  const wa = fWin.WebAssembly
  if (!wa || wa.__bynderyFontsWasmSniffed) return
  try {
    if (typeof wa.instantiate === 'function') {
      const origInstantiate = wa.instantiate.bind(wa)
      wa.instantiate = ((...args: Parameters<typeof WebAssembly.instantiate>) =>
        origInstantiate(...args).then((res) => {
          captureFontsWasmExports(fWin, res)
          return res
        })) as typeof WebAssembly.instantiate
    }
    if (typeof wa.instantiateStreaming === 'function') {
      const origStreaming = wa.instantiateStreaming.bind(wa)
      wa.instantiateStreaming = ((...args: Parameters<typeof WebAssembly.instantiateStreaming>) =>
        origStreaming(...args).then((res) => {
          captureFontsWasmExports(fWin, res)
          return res
        })) as typeof WebAssembly.instantiateStreaming
    }
    wa.__bynderyFontsWasmSniffed = true
  } catch {
    // WebAssembly methods non-writable in restricted host; fallback to Module._ASC_HB_FontFree
  }
}

function repairHbFontFree(fWin: HbGuardWindow): ((ptr: number) => void) | undefined {
  const ascFonts = fWin.AscFonts
  const mod = fWin.Module
  if (ascFonts && typeof ascFonts.HB_FontFree !== 'function') {
    if (typeof mod?._ASC_HB_FontFree === 'function') {
      ascFonts.HB_FontFree = mod._ASC_HB_FontFree.bind(mod)
    } else if (typeof fWin.__bynderyHbFontFreeWasm === 'function') {
      ascFonts.HB_FontFree = fWin.__bynderyHbFontFreeWasm
    }
  }
  if (typeof ascFonts?.HB_FontFree === 'function') return ascFonts.HB_FontFree
  if (typeof mod?._ASC_HB_FontFree === 'function') return mod._ASC_HB_FontFree.bind(mod)
  if (typeof fWin.__bynderyHbFontFreeWasm === 'function') return fWin.__bynderyHbFontFreeWasm
  return undefined
}

function syncFreeTypeCharSize(fWin: HbGuardWindow, ff: HbFontFileLike): void {
  if (
    ff.m_pFace &&
    typeof fWin.AscFonts?.FT_Set_Char_Size === 'function' &&
    typeof ff.m_fSize === 'number' &&
    ff.m_fSize > 0
  ) {
    fWin.AscFonts.FT_Set_Char_Size(
      ff.m_pFace,
      0,
      (64 * ff.m_fSize) >> 0,
      ff.m_unHorDpi || 72,
      ff.m_unVerDpi || 72
    )
  }
}

function recordHbScaleSnapshot(ff: HbFontFileLike, ptr: number): void {
  if (ptr) {
    ff.__bynderyHbSize = ff.m_fSize
    ff.__bynderyHbHDpi = ff.m_unHorDpi
    ff.__bynderyHbVDpi = ff.m_unVerDpi
    ff.__bynderyHbFace = ff.m_pFace
  } else {
    ff.__bynderyHbSize = undefined
    ff.__bynderyHbHDpi = undefined
    ff.__bynderyHbVDpi = undefined
    ff.__bynderyHbFace = undefined
  }
}

function validateAndGetHbFontPtr(
  fWin: HbGuardWindow,
  ff: HbFontFileLike,
  readPtr: () => number,
  writePtr: (ptr: number) => void
): number {
  const ptr = readPtr() || 0
  if (ptr) {
    if (
      ff.__bynderyHbSize !== ff.m_fSize ||
      ff.__bynderyHbHDpi !== ff.m_unHorDpi ||
      ff.__bynderyHbVDpi !== ff.m_unVerDpi ||
      ff.__bynderyHbFace !== ff.m_pFace
    ) {
      const freeFn = repairHbFontFree(fWin)
      if (typeof freeFn === 'function') {
        try {
          freeFn(ptr)
        } catch {
          // ignore WASM free error on stale handle
        }
      }
      writePtr(0)
      recordHbScaleSnapshot(ff, 0)
      syncFreeTypeCharSize(fWin, ff)
      return 0
    }
    return ptr
  }
  syncFreeTypeCharSize(fWin, ff)
  return 0
}

/**
 * Prevents ONLYOFFICE 9.3.0.133's `CFontFile` from reusing a stale `hb_font_t*`
 * across `SetSizeAndDpi` transitions (e.g. `22pt` canvas draw -> `576pt` `TextMeasurer`),
 * which otherwise collapses CJK glyph advances (`22 / 576 = 3.8%` em) and stacks characters.
 * Also repairs `AscFonts.HB_FontFree` (`Module["_ASC_HB_FontFree"]`).
 */
export function installHarfBuzzFontScaleGuard(win: Window): boolean {
  const fWin = win as HbGuardWindow
  installFontsWasmExportSniffer(win)
  const ascFonts = fWin.AscFonts
  if (!ascFonts) return false

  repairHbFontFree(fWin)

  const proto = ascFonts.CFontFile?.prototype
  let protoGuarded = Boolean(proto?.__bynderyHbProtoGuarded)
  if (proto && !proto.__bynderyHbProtoGuarded) {
    const origGet = proto.GetHBFont
    const origSet = proto.SetHBFont
    if (typeof origGet === 'function' && typeof origSet === 'function') {
      const guardedSet: HbFontFileLike['SetHBFont'] = function (this: HbFontFileLike, ptr: number) {
        origSet.call(this, ptr)
        recordHbScaleSnapshot(this, ptr)
      }
      guardedSet.__bynderyHbGuardedSetter = true

      const guardedGet: HbFontFileLike['GetHBFont'] = function (this: HbFontFileLike): number {
        return validateAndGetHbFontPtr(
          fWin,
          this,
          () => origGet.call(this),
          (nextPtr) => origSet.call(this, nextPtr)
        )
      }
      guardedGet.__bynderyHbGuardedGetter = true

      proto.SetHBFont = guardedSet
      proto.GetHBFont = guardedGet
      proto.__bynderyHbProtoGuarded = true
      protoGuarded = true
    }
  }

  let shapeGuarded = Boolean(ascFonts.HB_ShapeText?.__bynderyHbShapeGuarded)
  if (typeof ascFonts.HB_ShapeText === 'function' && !shapeGuarded) {
    const origShapeText = ascFonts.HB_ShapeText
    const wrappedShapeText: NonNullable<HbAscFontsLike['HB_ShapeText']> = function (
      this: unknown,
      fontFile: HbFontFileLike,
      ...rest: unknown[]
    ) {
      repairHbFontFree(fWin)
      const usesCustomWrapper =
        Boolean(fontFile) &&
        typeof fontFile === 'object' &&
        !fontFile.GetHBFont?.__bynderyHbGuardedGetter

      if (usesCustomWrapper) {
        validateAndGetHbFontPtr(
          fWin,
          fontFile,
          () => (typeof fontFile.GetHBFont === 'function' ? fontFile.GetHBFont() : fontFile.m_pHBFont ?? 0),
          (nextPtr) => {
            if (typeof fontFile.SetHBFont === 'function') fontFile.SetHBFont(nextPtr)
            else fontFile.m_pHBFont = nextPtr
          }
        )
      }

      const out = origShapeText.call(this, fontFile, ...rest)

      if (
        Boolean(fontFile) &&
        typeof fontFile === 'object' &&
        !fontFile.SetHBFont?.__bynderyHbGuardedSetter
      ) {
        const afterPtr =
          (typeof fontFile.GetHBFont === 'function' ? fontFile.GetHBFont() : fontFile.m_pHBFont) || 0
        if (afterPtr) {
          recordHbScaleSnapshot(fontFile, afterPtr)
        }
      }

      return out
    }
    wrappedShapeText.__bynderyHbShapeGuarded = true
    ascFonts.HB_ShapeText = wrappedShapeText
    shapeGuarded = true
  }

  // Defense-in-depth: HB_ShapeString always normalizes HarfBuzz x_advance by
  // AscFonts.MEASURE_FONTSIZE (576pt at 72 DPI). If a fallback font arrives at
  // a canvas size (e.g. 26pt or 16pt when the primary bold face hasn't loaded),
  // temporarily sync fontFile to MEASURE_FONTSIZE so CJK advances stay 1.0em.
  let shapeStringGuarded =
    !ascFonts.HB_ShapeString || Boolean(ascFonts.HB_ShapeString.__bynderyHbStringGuarded)
  if (typeof ascFonts.HB_ShapeString === 'function' && !ascFonts.HB_ShapeString.__bynderyHbStringGuarded) {
    const origShapeString = ascFonts.HB_ShapeString
    const wrappedShapeString: NonNullable<HbAscFontsLike['HB_ShapeString']> = function (
      this: unknown,
      shaper: unknown,
      fontNameId: unknown,
      style: unknown,
      fontFile: HbFontFileLike,
      ...rest: unknown[]
    ) {
      const measureSize =
        typeof ascFonts.MEASURE_FONTSIZE === 'number' && ascFonts.MEASURE_FONTSIZE > 0
          ? ascFonts.MEASURE_FONTSIZE
          : 576
      const needsSync =
        Boolean(fontFile) &&
        typeof fontFile === 'object' &&
        typeof fontFile.SetSizeAndDpi === 'function' &&
        (fontFile.m_fSize !== measureSize || fontFile.m_unHorDpi !== 72 || fontFile.m_unVerDpi !== 72)

      if (!needsSync) {
        return origShapeString.call(this, shaper, fontNameId, style, fontFile, ...rest)
      }

      const prevSize = fontFile.m_fSize
      const prevHDpi = fontFile.m_unHorDpi
      const prevVDpi = fontFile.m_unVerDpi
      fontFile.SetSizeAndDpi!(measureSize, 72, 72)
      try {
        return origShapeString.call(this, shaper, fontNameId, style, fontFile, ...rest)
      } finally {
        if (typeof prevSize === 'number' && prevSize > 0) {
          fontFile.SetSizeAndDpi!(prevSize, prevHDpi || 72, prevVDpi || 72)
        }
      }
    }
    wrappedShapeString.__bynderyHbStringGuarded = true
    ascFonts.HB_ShapeString = wrappedShapeString
    shapeStringGuarded = true
  }

  // Fix ONLYOFFICE 9.3.0.133 upstream bit-swap in CFontInfo.prototype.CheckFontLoadStyles:
  // AscFonts.FontStyleBold === 1 and FontStyleItalic === 2, yet upstream mapped w[1] -> needI
  // and w[2] -> needB, starving Bold faces on CJK fonts that have no Italic face (indexI === -1).
  const fontInfoProto = ascFonts.CFontInfo?.prototype
  let loadStylesGuarded =
    !fontInfoProto?.CheckFontLoadStyles || Boolean(fontInfoProto.CheckFontLoadStyles.__bynderyLoadStylesFixed)
  if (
    fontInfoProto &&
    typeof fontInfoProto.CheckFontLoadStyles === 'function' &&
    !fontInfoProto.CheckFontLoadStyles.__bynderyLoadStylesFixed
  ) {
    const fixedCheckFontLoadStyles: NonNullable<FontInfoLike['CheckFontLoadStyles']> = function (
      this: FontInfoLike
    ) {
      const mask = typeof this.NeedStyles === 'number' ? this.NeedStyles & 15 : 15
      if (mask === 15) {
        this.needR = true
        this.needI = true
        this.needB = true
        this.needBI = true
        return
      }
      const w = [false, false, false, false]
      const base = (style: number) =>
        typeof this.GetBaseStyle === 'function' ? this.GetBaseStyle(style) : style
      if ((mask & 1) !== 0) w[base(0)] = true // FontStyleRegular = 0
      if ((mask & 2) !== 0) w[base(2)] = true // FontStyleItalic  = 2
      if ((mask & 4) !== 0) w[base(1)] = true // FontStyleBold    = 1
      if ((mask & 8) !== 0) w[base(3)] = true // FontStyleBoldItalic = 3
      if (w[0]) this.needR = true
      if (w[1]) this.needB = true
      if (w[2]) this.needI = true
      if (w[3]) this.needBI = true
    }
    fixedCheckFontLoadStyles.__bynderyLoadStylesFixed = true
    fontInfoProto.CheckFontLoadStyles = fixedCheckFontLoadStyles
    loadStylesGuarded = true
  }

  return protoGuarded && shapeGuarded && shapeStringGuarded && loadStylesGuarded
}

// ── 4. FetchFonts Readiness Guard ────────────────────────────────────────────

export function installFetchFontsGuard(win: Window): boolean {
  const fWin = win as FontSystemWindow & { __bynderyFetchFontsGuarded?: boolean }
  if (fWin.__bynderyFetchFontsGuarded) return true
  if (!fWin.AscCommon || typeof fWin.AscCommon.fetchFonts !== 'function') return false

  const origFetchFonts = fWin.AscCommon.fetchFonts
  fWin.AscCommon.fetchFonts = function (cb: (fonts: unknown[]) => void) {
    if (isFontSystemReady(fWin)) {
      return origFetchFonts.call(fWin.AscCommon, cb)
    }
    let waited = 0
    const timer = win.setInterval(() => {
      waited += FONT_SYSTEM_POLL_MS
      let ready = false
      try {
        ready = isFontSystemReady(fWin)
      } catch {
        win.clearInterval(timer)
        return
      }
      if (!ready && waited < FONT_SYSTEM_WAIT_MS) return
      win.clearInterval(timer)
      try {
        if (ready) origFetchFonts.call(fWin.AscCommon, cb)
        else cb([])
      } catch {
        try {
          cb([])
        } catch {
          // frame closed
        }
      }
    }, FONT_SYSTEM_POLL_MS)
  }
  fWin.__bynderyFetchFontsGuarded = true
  return true
}

// ── 5. Font-Load Acceleration (parallel loopback prefetch, no NeedStyles clamp) ─

const NEED_STYLE_ALL = 15

export function installFontLoadAcceleration(win: Window): boolean {
  type EditorApi = {
    IsNeedDefaultFonts?: () => boolean
    FontLoader?: FontLoaderLike
  }
  const fWin = win as FontSystemWindow & {
    Asc?: { editor?: EditorApi }
    __bynderyFontLoadAccelerated?: boolean
  }
  const api = fWin.Asc?.editor
  if (!api) return false

  // Ensure HB_ShapeString and CFontInfo.CheckFontLoadStyles are hooked now that sdk-all.js has initialized.
  installHarfBuzzFontScaleGuard(win)

  const loader = fWin.AscCommon?.g_font_loader ?? api.FontLoader
  if (loader && typeof loader.LoadDocumentFonts === 'function' && !fWin.__bynderyFontLoadAccelerated) {
    api.IsNeedDefaultFonts = () => false
    if (api.FontLoader !== loader) api.FontLoader = loader

    const prefetchQueued = () => {
      const files = loader.fontFiles
      const path = loader.fontFilesPath
      if (!files || typeof path !== 'string') return
      for (const info of loader.fonts_loading || []) {
        const wantAll = info.NeedStyles === undefined || (info.NeedStyles & NEED_STYLE_ALL) === NEED_STYLE_ALL
        const faces: Array<[boolean | undefined, number]> = [
          [wantAll || info.needR, info.indexR],
          [wantAll || info.needI, info.indexI],
          [wantAll || info.needB, info.indexB],
          [wantAll || info.needBI, info.indexBI],
        ]
        for (const [need, idx] of faces) {
          if (!need || idx < 0) continue
          const file = files[idx]
          if (!file || file.CheckLoaded?.()) continue
          try {
            file.LoadFontAsync?.(path, null)
          } catch {
            // fallback to vendor serial loader
          }
        }
      }
    }

    const origLoad = loader.LoadDocumentFonts.bind(loader)
    loader.LoadDocumentFonts = (...args: unknown[]) => {
      // Do NOT clamp NeedStyles away from 15: all document faces load fast over
      // 127.0.0.1 loopback in parallel, and keeping NeedStyles = 15 ensures Bold
      // CJK faces (e.g. Dengb.ttf, msyhbd.ttc) are always loaded cleanly.
      const out = origLoad(...args)
      try {
        prefetchQueued()
      } catch {
        // best-effort
      }
      return out
    }

    if (typeof loader.LoadDocumentFonts2 === 'function') {
      const origLoad2 = loader.LoadDocumentFonts2.bind(loader)
      loader.LoadDocumentFonts2 = (...args: unknown[]) => {
        const out = origLoad2(...args)
        try {
          prefetchQueued()
        } catch {
          // best-effort
        }
        return out
      }
    }

    fWin.__bynderyFontLoadAccelerated = true
  }

  return Boolean(fWin.__bynderyFontLoadAccelerated)
}

// ── 6. Serverless Image Pipeline (prevents x2t hang on pasted images) ────────

export function installServerlessImagePipeline(win: Window): boolean {
  const imgWin = win as FontSystemWindow & {
    Asc?: { editor?: unknown }
    editor?: unknown
    __bynderyImagePipelinePatched?: boolean
  }
  if (imgWin.__bynderyImagePipelinePatched) return true
  const ac = imgWin.AscCommon
  const editorApi = imgWin.Asc?.editor || imgWin.editor
  if (!ac?.g_oDocumentUrls || !ac.x2t || !editorApi) return false

  const docUrls = ac.g_oDocumentUrls
  const MEDIA = docUrls.mediaPrefix || 'media/'
  let imgSeq = 0

  const extFromSrc = (src: string): string => {
    const dataMime = /^data:image\/([a-z0-9+.-]+)/i.exec(src)
    if (dataMime) {
      const sub = dataMime[1].toLowerCase()
      return sub === 'svg+xml' ? 'svg' : sub === 'jpeg' ? 'jpg' : sub
    }
    const fromPath = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(src)
    return fromPath ? fromPath[1].toLowerCase() : 'png'
  }

  const registerSrc = (src: unknown): string | null => {
    if (typeof src !== 'string' || !/^(data:image|blob:|https?:)/i.test(src)) return null
    const existing = docUrls.getLocal(src)
    if (existing) return existing
    let name: string
    do {
      name = `image_oo${imgSeq++}.${extFromSrc(src)}`
    } while (docUrls.getUrl(MEDIA + name))
    docUrls.addImageUrl(name, src)
    return MEDIA + name
  }

  docUrls.getImageLocal = function (url: string) {
    let local = this.getLocal(url) || registerSrc(url)
    if (local && local.startsWith(MEDIA)) local = local.slice(MEDIA.length)
    return local || null
  }

  ac.sendImgUrls = function (
    _api: unknown,
    images: string[],
    callback: (r: Array<{ url: string; path: string }>) => void
  ) {
    const out = (images || []).map((src) => {
      const path = registerSrc(src)
      return path ? { url: src, path } : { url: 'error', path: 'error' }
    })
    win.setTimeout(() => callback(out), 0)
  }

  const x2tProto = Object.getPrototypeOf(ac.x2t) as {
    convertFromBin?: (obj: { medias?: Record<string, string> }) => unknown
  }
  if (typeof x2tProto?.convertFromBin === 'function') {
    const origConvertFromBin = x2tProto.convertFromBin
    x2tProto.convertFromBin = function (obj: { medias?: Record<string, string> }) {
      if (obj && (!obj.medias || Object.keys(obj.medias).length === 0)) {
        const urls = docUrls.getUrls() || {}
        const medias: Record<string, string> = {}
        for (const key of Object.keys(urls)) {
          if (key.startsWith(MEDIA)) medias[key] = urls[key]
        }
        if (Object.keys(medias).length > 0) obj.medias = medias
      }
      return origConvertFromBin.call(this, obj)
    }
  }

  imgWin.__bynderyImagePipelinePatched = true
  return true
}

// ── 7. Transient x2t Web Worker Proxy (reclaims 283–794 MB WASM heap) ────────

const WORKER_IDLE_TERMINATE_MS = 90_000
/** Recycle transient x2t worker immediately once idle after any >10 MiB conversion to free 340-794 MB WASM heap. */
const LARGE_CONVERSION_RECYCLE_BYTES = 10 * 1024 * 1024

function byteSizeOf(value: unknown): number {
  if (!value) return 0
  if (ArrayBuffer.isView(value)) return value.byteLength
  if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    return (value as ArrayBuffer).byteLength
  }
  return 0
}

function conversionResultBytes(result: unknown): number {
  if (!result || typeof result !== 'object') return 0
  const rec = result as { binary?: unknown; media?: Record<string, { bytes?: unknown }> }
  let total = byteSizeOf(rec.binary)
  if (rec.media && typeof rec.media === 'object') {
    for (const item of Object.values(rec.media)) {
      total += byteSizeOf(item?.bytes)
    }
  }
  return total
}

const FONT_STYLE_SUFFIX: Record<string, string> = {
  indexR: '',
  indexB: '_Bold',
  indexBI: '_Bold_Italic',
  indexI: '_Italic',
}

const FONT_FACE_NEED_BIT: Record<string, number> = {
  indexR: 1,
  indexI: 2,
  indexB: 4,
  indexBI: 8,
}

type FontSource = { fileName: string; url: string; bytes?: Uint8Array }
type MediaPayload = { bytes: Uint8Array; mime: string }

interface X2tWorkerHandle {
  terminate: () => void
}

const activeWorkers = new Set<X2tWorkerHandle>()

export function terminateAllX2tWorkers(): void {
  for (const w of activeWorkers) {
    try {
      w.terminate()
    } catch {
      // ignore
    }
  }
  activeWorkers.clear()
}

function looksLikeUrl(value: string): boolean {
  if (/^(data|blob|file|https?):/i.test(value.trim())) return true
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

async function toBytes(value: unknown): Promise<Uint8Array | null> {
  if (value == null) return null
  if (typeof value === 'string') {
    if (!looksLikeUrl(value)) return null
    const response = await fetch(value)
    if (!response.ok) throw new Error(`Failed to fetch document data (${response.status})`)
    return new Uint8Array(await response.arrayBuffer())
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  const tag = Object.prototype.toString.call(value)
  if (tag === '[object ArrayBuffer]') return new Uint8Array(value as ArrayBuffer)
  if (tag === '[object Blob]' || tag === '[object File]') {
    return new Uint8Array(await (value as Blob).arrayBuffer())
  }
  return null
}

async function mediaToBytes(medias: unknown): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {}
  if (!medias || typeof medias !== 'object') return out
  for (const [path, url] of Object.entries(medias as Record<string, unknown>)) {
    try {
      const bytes = await toBytes(url)
      if (bytes) out[path] = bytes
      else if (url != null) out[path] = url as Uint8Array
    } catch {
      // skip unreadable media
    }
  }
  return out
}

function mintMediaUrls(media: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!media || typeof media !== 'object') return out
  for (const [path, value] of Object.entries(media as Record<string, MediaPayload>)) {
    if (!value?.bytes) continue
    out[path] = URL.createObjectURL(
      new Blob([value.bytes as BlobPart], { type: value.mime || 'application/octet-stream' })
    )
  }
  return out
}

function collectFontSources(win: FontSystemWindow): FontSource[] {
  const infos = win.AscFonts?.g_font_infos
  const loader = win.AscCommon?.g_font_loader
  if (!infos || !loader?.fontFiles) return []
  const base = loader.fontFilesPath || ''
  const sources: FontSource[] = []

  for (const info of infos) {
    const needStyles = Number(info?.NeedStyles)
    if (!info || !needStyles) continue
    const safeName = String(info.Name ?? '').replace(/[/\\:\0]/g, '_')
    if (!safeName) continue

    for (const field of Object.keys(FONT_STYLE_SUFFIX)) {
      const bit = FONT_FACE_NEED_BIT[field] ?? 0
      if (!(needStyles & bit)) continue
      const index = info[field]
      if (typeof index !== 'number' || index === -1) continue
      const file = loader.fontFiles[index]
      if (!file?.Id) continue

      const source: FontSource = {
        fileName: `${safeName}${FONT_STYLE_SUFFIX[field]}.ttf`,
        url: new URL(base + file.Id, win.location.href).href,
      }

      if (info.Name === 'ASCW3' && file.GetStreamIndex && win.AscFonts?.getFontStream) {
        try {
          const stream = win.AscFonts.getFontStream(file.GetStreamIndex())
          const { data, size } = stream
          if (
            data &&
            ArrayBuffer.isView(data) &&
            typeof size === 'number' &&
            Number.isInteger(size) &&
            size > 0 &&
            size <= 65536 &&
            size <= data.byteLength
          ) {
            source.bytes = new Uint8Array(data.buffer, data.byteOffset, size).slice()
          }
        } catch {
          // retain URL fallback
        }
      }
      sources.push(source)
    }
  }
  return sources
}

export function installX2tWorkerProxy(win: Window, hooks: FrameGuardHooks): boolean {
  const frame = win as FontSystemWindow & {
    Worker?: typeof Worker
    __bynderyX2tWorkerGuard?: boolean
  }
  if (frame.__bynderyX2tWorkerGuard) return true

  const converter = frame.AscCommon?.x2t
  if (!converter || typeof converter.convertToBin !== 'function') return false
  if (!frame.Worker) {
    frame.__bynderyX2tWorkerGuard = true
    return true
  }
  if (converter.__ooWorkerProxied) {
    frame.__bynderyX2tWorkerGuard = true
    return true
  }

  let worker: Worker | null = null
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let recycleAfterDrain = false
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

  const terminate = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    recycleAfterDrain = false
    if (worker) {
      worker.terminate()
      worker = null
    }
  }

  const handle: X2tWorkerHandle = { terminate }
  activeWorkers.add(handle)

  const failAll = (err: Error) => {
    for (const p of pending.values()) p.reject(err)
    pending.clear()
  }

  const scheduleIdleOrRecycle = () => {
    if (pending.size > 0) return
    if (recycleAfterDrain) {
      terminate()
      return
    }
    if (idleTimer !== null) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (pending.size === 0) terminate()
    }, WORKER_IDLE_TERMINATE_MS)
  }

  const ensureWorker = (): Worker => {
    if (worker) return worker
    const WorkerCtor = frame.Worker!
    const w = new WorkerCtor(hooks.workerUrl)
    w.onmessage = (event: MessageEvent) => {
      const data = (event.data ?? {}) as { id?: number; ok?: boolean; result?: unknown; error?: string }
      if (data.id === undefined) return
      const item = pending.get(data.id)
      if (!item) return
      pending.delete(data.id)
      if (data.ok) {
        if (conversionResultBytes(data.result) > LARGE_CONVERSION_RECYCLE_BYTES) {
          recycleAfterDrain = true
        }
        item.resolve(data.result)
      } else {
        item.reject(new Error(data.error || 'x2t-wasm conversion failed'))
      }
      scheduleIdleOrRecycle()
    }
    w.onerror = (event: ErrorEvent) => {
      const err = new Error(`x2t-wasm worker failed: ${event.message || 'worker error'}`)
      failAll(err)
      terminate()
    }
    worker = w
    return w
  }

  const sendToWorker = (
    op: string,
    payload: Record<string, unknown>,
    fonts: FontSource[],
    inputBytes = 0
  ): Promise<unknown> => {
    const w = ensureWorker()
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    if (inputBytes > LARGE_CONVERSION_RECYCLE_BYTES) {
      recycleAfterDrain = true
    }
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      w.postMessage({ id, op, payload, fonts })
    })
  }

  converter.convertToBin = async (data: unknown, fileName?: string, fileExt?: string) => {
    if (data == null) throw new Error('Document conversion failed: empty input')
    hooks.onProgress?.('Fetching file bytes…')
    const payload = (await toBytes(data)) ?? data
    const inputBytes = byteSizeOf(payload)
    hooks.onProgress?.('Converting document via x2t-wasm…')
    await waitForFontSystem(frame)
    const fonts = collectFontSources(frame)
    const result = (await sendToWorker(
      'convertToBin',
      { data: payload, fileName, fileExt },
      fonts,
      inputBytes
    )) as Record<string, unknown>
    hooks.onProgress?.('Rendering document canvas…')
    return { ...result, media: mintMediaUrls(result.media) }
  }

  converter.convertFromBin = async (request: Record<string, unknown>) => {
    hooks.onProgress?.('Saving document via x2t-wasm…')
    const binary = await toBytes(request.binary)
    const medias = await mediaToBytes(request.medias)
    let inputBytes = byteSizeOf(binary ?? request.binary)
    for (const m of Object.values(medias)) inputBytes += byteSizeOf(m)
    await waitForFontSystem(frame)
    const fonts = collectFontSources(frame)
    const result = (await sendToWorker(
      'convertFromBin',
      { request: { ...request, binary: binary ?? request.binary, medias } },
      fonts,
      inputBytes
    )) as Record<string, unknown>
    return { ...result, media: mintMediaUrls(result.media) }
  }

  converter.__ooWorkerProxied = true
  frame.__bynderyX2tWorkerGuard = true
  return true
}

// ── 8. Serverless Save Semantics & Export Stream Ownership ───────────────────

type NativeExportMethod = (this: Record<string, unknown>, ...args: unknown[]) => unknown
const trackedNativeExportMethods = new WeakSet<NativeExportMethod>()

/**
 * Wraps ONLYOFFICE's internal `downloadAs` and `_downloadAsFromLocal` methods so
 * deferred exports (e.g. pagination / CheckPrint on large multi-page docs) carry
 * their host-save ownership through asynchronous resumption via the exact
 * `asc_CDownloadOptions` object identity.
 */
function installNativeExportOwnership(win: Window, hooks: FrameGuardHooks): void {
  const api = (win as Window & { Asc?: { editor?: Record<string, unknown> } }).Asc?.editor
  if (!api) return
  for (const name of ['downloadAs', '_downloadAsFromLocal'] as const) {
    const method = api[name] as NativeExportMethod | undefined
    if (typeof method !== 'function' || trackedNativeExportMethods.has(method)) continue
    const tracked: NativeExportMethod = function (...args: unknown[]) {
      const owned = args.some(
        (arg) => Boolean(arg) && typeof arg === 'object' && Boolean(hooks.isOwnedExportOptions?.(arg as object))
      )
      if (owned && hooks.runWithHostSaveScope) {
        return hooks.runWithHostSaveScope(() => method.apply(this, args))
      }
      return method.apply(this, args)
    }
    trackedNativeExportMethods.add(tracked)
    api[name] = tracked
  }
}

export function installServerlessSaveSemantics(win: Window, hooks: FrameGuardHooks): boolean {
  installNativeExportOwnership(win, hooks)

  const saveWin = win as FontSystemWindow & {
    Asc?: {
      editor?: {
        autoSaveGap?: number
        autoSaveGapFast?: number
        autoSaveGapRealTime?: number
        asc_setAutoSaveGap?: (gap: number) => void
        asc_Save?: (isAutoSave?: boolean, isUndoRequest?: boolean) => boolean
        asc_DownloadAs?: (options: unknown) => void
        documentFormatSave?: number
      }
      asc_CDownloadOptions?: new (fileType: number) => unknown
    }
    __bynderyServerlessSavePatched?: boolean
  }

  const saveApi = saveWin.Asc?.editor
  if (
    saveApi &&
    typeof saveApi.asc_Save === 'function' &&
    saveWin.Asc?.asc_CDownloadOptions &&
    !saveWin.__bynderyServerlessSavePatched
  ) {
    // Disable co-authoring autosave loop so ONLYOFFICE never clears dirty state on its own.
    saveApi.autoSaveGap = 0
    saveApi.autoSaveGapFast = 0
    saveApi.autoSaveGapRealTime = 0
    saveApi.asc_setAutoSaveGap = function () {
      this.autoSaveGap = 0
    }

    const origSave = saveApi.asc_Save
    const DownloadOptions = saveWin.Asc.asc_CDownloadOptions
    saveApi.asc_Save = function (isAutoSave?: boolean, isUndoRequest?: boolean) {
      if (isAutoSave) return origSave.call(this, isAutoSave, isUndoRequest)
      // Route toolbar Save / File -> Save through Byndery host's canonical save flow!
      if (hooks.onUserSaveIntent) {
        hooks.onUserSaveIntent()
        return true
      }
      const format = typeof this.documentFormatSave === 'number' ? this.documentFormatSave : undefined
      if (format === undefined || typeof this.asc_DownloadAs !== 'function') {
        return origSave.call(this, isAutoSave, isUndoRequest)
      }
      this.asc_DownloadAs(new DownloadOptions(format))
      return true
    }

    saveWin.__bynderyServerlessSavePatched = true
  }

  // Track convertFromBin -> downloadFile stream ownership + undo-history save point
  // so host `request-save` never collides with user-initiated File -> Download As
  // and `mark-saved` accurately advances ONLYOFFICE's SavedIndex.
  const converter = saveWin.AscCommon?.x2t
  if (converter && typeof converter.convertFromBin === 'function' && typeof converter.downloadFile === 'function') {
    if (!converter.__ooSaveStreamTracked) {
      const outputs = new WeakMap<object, QueuedExportMeta>()
      const origConvert = converter.convertFromBin
      const origDownload = converter.downloadFile
      converter.convertFromBin = function (input: Record<string, unknown>) {
        const isHostRequest = Boolean(hooks.isHostSaveTriggering?.())
        const savePoint = isHostRequest ? captureSavePoint(win) : null
        return origConvert.call(this, input).then(
          (res) => {
            const obj = res as { binary?: unknown } | null
            if (obj?.binary && typeof obj.binary === 'object') {
              outputs.set(obj.binary as object, { isHostRequest, savePoint })
            }
            return res
          },
          (err) => {
            if (isHostRequest) {
              const message = err instanceof Error ? err.message : String(err)
              hooks.onHostSaveFailed?.(message)
            }
            throw err
          }
        )
      }
      converter.downloadFile = function (binary: object, fileName: string) {
        const meta = outputs.get(binary) ?? { isHostRequest: false, savePoint: null }
        outputs.delete(binary)
        hooks.onExportQueued?.(win, meta)
        return origDownload.call(this, binary, fileName)
      }
      converter.__ooSaveStreamTracked = true
    }
  }

  return Boolean(saveWin.__bynderyServerlessSavePatched && converter?.__ooSaveStreamTracked)
}

// ── 9. Unload Prompt Suppression (Byndery owns dirty-tab confirmation) ───────

export function installUnloadGuards(win: Window): boolean {
  const target = win as Window & { __bynderyUnloadGuarded?: boolean }
  if (target.__bynderyUnloadGuarded) return true
  try {
    Object.defineProperty(win, 'onbeforeunload', {
      configurable: true,
      get: () => null,
      set: () => {},
    })
  } catch {
    // ignore if non-configurable
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(win, 'onunload')
    if (!desc || desc.configurable) {
      let handler = win.onunload
      win.onunload = null
      Object.defineProperty(win, 'onunload', {
        configurable: true,
        get: () => handler,
        set: (value: unknown) => {
          handler = typeof value === 'function' ? (value as Window['onunload']) : null
        },
      })
      win.addEventListener('pagehide', (event) => {
        try {
          handler?.call(win, event)
        } catch {
          // ignore
        }
      })
    }
  } catch {
    // ignore
  }
  target.__bynderyUnloadGuarded = true
  return true
}

// ── 10. Production Stability Guards (from upstream offline hardening) ────────

function installLongActionLeakGuard(win: Window): boolean {
  const laWin = win as Window & {
    Asc?: {
      editor?: {
        IsLongActionCurrent?: number
        sync_EndAction?: (type: number, id: number) => void
        asc_editChartInFrameEditor?: (...args: unknown[]) => unknown
        asc_editOleTableInFrameEditor?: (...args: unknown[]) => unknown
        asc_runAutostartMacroses?: (...args: unknown[]) => unknown
      }
      c_oAscAsyncActionType?: { BlockInteraction?: number }
    }
    __bynderyLongActionGuarded?: boolean
  }
  if (laWin.__bynderyLongActionGuarded) return true
  const api = laWin.Asc?.editor
  if (!api) return false

  const releaseTo = (target: NonNullable<typeof api>, before: number) => {
    if (typeof target.IsLongActionCurrent !== 'number' || target.IsLongActionCurrent <= before) return
    const block = laWin.Asc?.c_oAscAsyncActionType?.BlockInteraction
    while (target.IsLongActionCurrent > before) {
      if (typeof block === 'number' && typeof target.sync_EndAction === 'function') {
        target.sync_EndAction(block, 0)
      } else {
        target.IsLongActionCurrent -= 1
      }
    }
  }

  const wrap = (
    name: 'asc_editChartInFrameEditor' | 'asc_editOleTableInFrameEditor' | 'asc_runAutostartMacroses',
    releaseOnReturn: boolean
  ) => {
    const orig = api[name]
    if (typeof orig !== 'function') return
    api[name] = function (this: NonNullable<typeof api>, ...args: unknown[]) {
      const before = typeof this.IsLongActionCurrent === 'number' ? this.IsLongActionCurrent : 0
      try {
        const out = orig.apply(this, args)
        if (releaseOnReturn) releaseTo(this, before)
        return out
      } catch {
        releaseTo(this, before)
        return undefined
      }
    }
  }

  wrap('asc_editChartInFrameEditor', false)
  wrap('asc_editOleTableInFrameEditor', false)
  wrap('asc_runAutostartMacroses', true)
  laWin.__bynderyLongActionGuarded = true
  return true
}

function installHintFallbackGuard(win: Window): void {
  const frame = win as Window & {
    Common?: { UI?: Record<string, { prototype?: { updateHint?: (...a: unknown[]) => unknown; __hintGuarded?: boolean } }> }
    __bynderyHintGuarded?: boolean
  }
  if (frame.__bynderyHintGuarded || !frame.Common?.UI) return
  for (const comp of Object.values(frame.Common.UI)) {
    const proto = comp?.prototype
    if (!proto || typeof proto.updateHint !== 'function' || proto.__hintGuarded) continue
    const orig = proto.updateHint
    proto.updateHint = function (hint?: unknown, ...rest: unknown[]) {
      if (hint === undefined || hint === null) return undefined
      return orig.call(this, hint, ...rest)
    }
    proto.__hintGuarded = true
  }
  frame.__bynderyHintGuarded = true
}

function installSeriesAndCommentGuards(win: Window): void {
  const frame = win as Window & {
    Asc?: {
      editor?: Record<string, unknown> & {
        asc_GetSeriesSettings?: () => unknown
        wb?: {
          getWorksheet?: () => {
            _getSelection?: () => unknown
            setSelection?: (range: unknown) => void
            model?: {
              selectionRange?: { getLast?: () => { r1: number; c1: number; r2: number; c2: number } }
              getRowsCount?: () => number
              getColsCount?: () => number
            }
          } | null
        }
      }
      Range?: new (c1: number, r1: number, c2: number, r2: number) => unknown
    }
    __bynderyCellGuards?: boolean
  }
  if (frame.__bynderyCellGuards || !frame.Asc?.editor) return
  const api = frame.Asc.editor

  if (typeof api.asc_GetSeriesSettings === 'function' && frame.Asc.Range) {
    const RangeCtor = frame.Asc.Range
    const origSeries = api.asc_GetSeriesSettings
    api.asc_GetSeriesSettings = function (this: typeof api) {
      try {
        const ws = this.wb?.getWorksheet?.()
        const model = ws?.model
        const last = model?.selectionRange?.getLast?.()
        if (ws && model && last && typeof ws.setSelection === 'function') {
          const area = (last.r2 - last.r1 + 1) * (last.c2 - last.c1 + 1)
          if (area > 200_000) {
            const rows = Math.max(1, model.getRowsCount?.() ?? 1)
            const cols = Math.max(1, model.getColsCount?.() ?? 1)
            const saved = { ...last }
            ws.setSelection(new RangeCtor(last.c1, last.r1, Math.min(last.c2, cols), Math.min(last.r2, rows)))
            try {
              return origSeries.call(this)
            } finally {
              ws.setSelection(new RangeCtor(saved.c1, saved.r1, saved.c2, saved.r2))
            }
          }
        }
      } catch {
        // fallback to vendor
      }
      return origSeries.call(this)
    }
  }

  for (const name of ['asc_RemoveAllComments', 'asc_ResolveAllComments'] as const) {
    const orig = api[name]
    if (typeof orig !== 'function') continue
    api[name] = function (this: typeof api, ...args: unknown[]) {
      if (args[1]) {
        const sheet = this.wb?.getWorksheet?.()
        if (!sheet || !sheet._getSelection?.()) return undefined
      }
      return (orig as (...a: unknown[]) => unknown).apply(this, args)
    }
  }

  frame.__bynderyCellGuards = true
}

function installCanvasLossGuard(win: Window, doc: Document): void {
  const frame = win as Window & {
    Asc?: {
      editor?: { WordControl?: { OnResize?: () => void; OnScroll?: () => void }; asc_Resize?: () => void }
    }
    __bynderyCanvasLossGuarded?: boolean
  }
  if (frame.__bynderyCanvasLossGuarded) return
  const repaint = () => {
    const api = frame.Asc?.editor
    try {
      if (typeof api?.WordControl?.OnResize === 'function') api.WordControl.OnResize()
      else if (typeof api?.WordControl?.OnScroll === 'function') api.WordControl.OnScroll()
      else if (typeof api?.asc_Resize === 'function') api.asc_Resize()
    } catch {
      // ignore
    }
  }
  doc.addEventListener('contextlost', () => win.setTimeout(repaint, 500), true)
  doc.addEventListener('contextrestored', repaint, true)
  frame.__bynderyCanvasLossGuarded = true
}

function installWasmBinaryRelease(win: Window): void {
  type X2tMod = { wasmBinary?: ArrayBuffer; calledRun?: boolean }
  const w = win as Window & {
    Module?: X2tMod
    wasmBinary?: ArrayBuffer
    __bynderyWasmWatched?: boolean
  }
  if (w.__bynderyWasmWatched) return
  const release = (mod: X2tMod) => {
    if (!mod.wasmBinary && !w.wasmBinary) return
    mod.wasmBinary = undefined
    w.wasmBinary = undefined
  }
  const watchRun = (mod: X2tMod) => {
    if (mod.calledRun) {
      release(mod)
      return
    }
    try {
      let val: boolean | undefined = mod.calledRun
      Object.defineProperty(mod, 'calledRun', {
        configurable: true,
        enumerable: true,
        get: () => val,
        set: (next: boolean) => {
          val = next
          if (next) release(mod)
        },
      })
    } catch {
      // ignore
    }
  }
  try {
    let cur = w.Module
    Object.defineProperty(w, 'Module', {
      configurable: true,
      enumerable: true,
      get: () => cur,
      set: (next: X2tMod | undefined) => {
        cur = next
        if (next) watchRun(next)
      },
    })
    if (cur) watchRun(cur)
    w.__bynderyWasmWatched = true
  } catch {
    // ignore
  }
}

// ── 11. Keyboard Shortcut & Focus Forwarding inside Frame ────────────────────

export function installFrameShortcutAndFocusBridge(
  win: Window,
  doc: Document,
  hooks: FrameGuardHooks
): void {
  const frame = win as Window & { __bynderyInputBridged?: boolean }
  if (frame.__bynderyInputBridged) return

  doc.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      const chord = matchBridgedHostChord(e)
      if (!chord) return
      e.preventDefault()
      e.stopPropagation()
      hooks.onHostShortcut?.(chord)
    },
    true
  )

  const notifyFocus = () => hooks.onFrameFocus?.()
  doc.addEventListener('pointerdown', notifyFocus, true)
  doc.addEventListener('focusin', notifyFocus, true)

  frame.__bynderyInputBridged = true
}

// ── Pre-Vendor Bootstrap & Polling Orchestrator ──────────────────────────────

/**
 * Invoked synchronously from `<head>` of ONLYOFFICE's editor iframe via
 * `web-apps/apps/common/editor-frame-bootstrap.js` before any vendor script runs.
 */
export function registerBootstrapHost(hooks: FrameGuardHooks): void {
  const host = window as Window & { __ooBootstrapEditorFrame?: (frame: Window) => void }
  host.__ooBootstrapEditorFrame = (frameWin: Window) => {
    try {
      shadowSharedWorker(frameWin)
      installUnloadGuards(frameWin)
      installWasmBinaryRelease(frameWin)
      installFontsWasmExportSniffer(frameWin)
      if (frameWin.document) {
        injectBynderyFrameChromeCss(frameWin.document)
        installFrameShortcutAndFocusBridge(frameWin, frameWin.document, hooks)
      }
      // Poll briefly to catch Common.UI.ComboBoxFonts and AscFonts HarfBuzz hooks before `fonts:load` / shaping fires.
      let elapsed = 0
      const fastPoll = frameWin.setInterval(() => {
        elapsed += 30
        try {
          const pickerOk = installDynamicFontPickerGuard(frameWin)
          const hbOk = installHarfBuzzFontScaleGuard(frameWin)
          if ((pickerOk && hbOk) || elapsed > 20_000) {
            frameWin.clearInterval(fastPoll)
          }
        } catch {
          frameWin.clearInterval(fastPoll)
        }
      }, 30)
    } catch {
      // ignore cross-origin or detached frame
    }
  }
}

/**
 * Idempotently applies all guards to every same-origin inner editor iframe.
 * Returns true once every critical guard has landed.
 */
export function prepareEditorIframes(hooks: FrameGuardHooks): boolean {
  let allReady = false
  for (let i = 0; i < window.frames.length; i++) {
    try {
      const win = window.frames[i]
      const doc = win.document
      if (!doc) continue

      injectBynderyFrameChromeCss(doc)
      installFrameShortcutAndFocusBridge(win, doc, hooks)
      const sw = shadowSharedWorker(win)
      const unload = installUnloadGuards(win)
      const fontPicker = installDynamicFontPickerGuard(win)
      const hbScale = installHarfBuzzFontScaleGuard(win)
      const fetchFonts = installFetchFontsGuard(win)
      const fontAccel = installFontLoadAcceleration(win)
      const imgPipe = installServerlessImagePipeline(win)
      const x2tWorker = installX2tWorkerProxy(win, hooks)
      // Wrap save stream tracking AFTER x2t worker proxy so convertFromBin wraps the final method.
      const saveSem = installServerlessSaveSemantics(win, hooks)
      const longAct = installLongActionLeakGuard(win)
      installHintFallbackGuard(win)
      installSeriesAndCommentGuards(win)
      installCanvasLossGuard(win, doc)
      installWasmBinaryRelease(win)

      if (
        sw &&
        unload &&
        fontPicker &&
        hbScale &&
        fetchFonts &&
        fontAccel &&
        imgPipe &&
        x2tWorker &&
        saveSem &&
        longAct
      ) {
        allReady = true
      }
    } catch {
      // ignore cross-origin or mid-navigation frame
    }
  }
  return allReady
}
