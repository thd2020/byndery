import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import {
  installFontLoadAcceleration,
  installFontsWasmExportSniffer,
  installHarfBuzzFontScaleGuard
} from '../packs/office-onlyoffice/overlay/src/guards.ts'

test('installHarfBuzzFontScaleGuard fixes CheckFontLoadStyles Bold/Italic swap and enforces MEASURE_FONTSIZE in HB_ShapeString', () => {
  const seenSizesDuringShapeString: number[] = []

  function CFontFile(this: {
    m_pFace: number
    m_pHBFont: number
    m_fSize: number
    m_unHorDpi: number
    m_unVerDpi: number
    SetSizeAndDpi: (size: number, hDpi: number, vDpi: number) => void
  }) {
    this.m_pFace = 7
    this.m_pHBFont = 0
    this.m_fSize = 26
    this.m_unHorDpi = 72
    this.m_unVerDpi = 72
    this.SetSizeAndDpi = (size: number, hDpi: number, vDpi: number) => {
      this.m_fSize = size
      this.m_unHorDpi = hDpi
      this.m_unVerDpi = vDpi
    }
  }
  CFontFile.prototype.GetHBFont = function () {
    return this.m_pHBFont
  }
  CFontFile.prototype.SetHBFont = function (ptr: number) {
    this.m_pHBFont = ptr
  }

  function CFontInfo(this: {
    NeedStyles: number
    needR: boolean
    needI: boolean
    needB: boolean
    needBI: boolean
    GetBaseStyle: (style: number) => number
  }) {
    this.NeedStyles = 5 // Regular (1) | Bold (4) — typical CJK heading without Italic
    this.needR = false
    this.needI = false
    this.needB = false
    this.needBI = false
    // Simulates CJK font like DengXian/Microsoft YaHei: Regular (0) + Bold (1), NO Italic (-1 -> 0)
    this.GetBaseStyle = (style: number) => (style === 1 ? 1 : 0)
  }
  let loadAsyncCalledWith: unknown = null
  CFontInfo.prototype.CheckFontLoadStyles = function (loader: unknown) {
    loadAsyncCalledWith = loader
    // Mirrors ONLYOFFICE 9.3.0.133: 15-mask fast path loads all styles cleanly;
    // partial masks hit the upstream w[1]/w[2] swap bug and skip needB!
    if ((this.NeedStyles & 15) === 15) {
      this.needR = true
      this.needI = true
      this.needB = true
      this.needBI = true
      return true
    }
    this.needR = true
    this.needI = true
    this.needB = false
    return true
  }

  const mockWin = {
    AscFonts: {
      MEASURE_FONTSIZE: 576,
      CFontFile,
      CFontInfo,
      HB_ShapeText(ff: { m_fSize: number }) {
        return ff.m_fSize * 64
      },
      HB_ShapeString(_shaper: unknown, _id: unknown, _style: unknown, ff: { m_fSize: number }) {
        seenSizesDuringShapeString.push(ff.m_fSize)
        return ff.m_fSize * 64
      }
    }
  }

  assert.equal(installHarfBuzzFontScaleGuard(mockWin as unknown as Window), true)

  // 1. CheckFontLoadStyles MUST delegate to original (preserving LoadFontAsync + return boolean!)
  //    and promote partial Bold masks (5 or 7) to 15 so Bold CJK faces load cleanly.
  const dengXian = new (CFontInfo as unknown as new () => {
    NeedStyles: number
    needR: boolean
    needI: boolean
    needB: boolean
    needBI: boolean
    CheckFontLoadStyles: (loader: unknown) => boolean
  })()
  dengXian.NeedStyles = 7
  const fakeLoader = { tag: 'loader' }
  const stillLoading = dengXian.CheckFontLoadStyles(fakeLoader)
  assert.equal(stillLoading, true, 'Original CheckFontLoadStyles return value preserved')
  assert.equal(loadAsyncCalledWith, fakeLoader, 'Original CheckFontLoadStyles invoked with loader arg')
  assert.equal(dengXian.needR, true)
  assert.equal(dengXian.needB, true, 'Bold CJK face MUST be requested even with partial NeedStyles')

  // 2. HB_ShapeString MUST temporarily sync fallback font from 26pt -> 576pt and restore 26pt afterwards
  const fallback = new (CFontFile as unknown as new () => {
    m_fSize: number
    m_unHorDpi: number
    m_unVerDpi: number
    SetSizeAndDpi: (s: number, h: number, v: number) => void
  })()
  const adv = mockWin.AscFonts.HB_ShapeString({}, 0, 1, fallback)
  assert.deepEqual(seenSizesDuringShapeString, [576])
  assert.equal(adv, 576 * 64)
  assert.equal(fallback.m_fSize, 26, 'Original canvas font size restored after HB_ShapeString')

  // 3. installFontLoadAcceleration MUST NOT clamp NeedStyles down from 15!
  const fontsObj = { DengXian: { name: 'DengXian', NeedStyles: 15 } }
  const loadedUrls: string[] = []
  const loader = {
    fonts_loading: [{ indexR: 0, indexI: -1, indexB: 1, indexBI: -1, NeedStyles: 15 }],
    fontFilesPath: 'fonts/',
    fontFiles: [
      { CheckLoaded: () => false, LoadFontAsync: (p: string) => loadedUrls.push(`${p}Deng.ttf`) },
      { CheckLoaded: () => false, LoadFontAsync: (p: string) => loadedUrls.push(`${p}Dengb.ttf`) }
    ],
    LoadDocumentFonts(_fonts?: unknown) {
      return 'ok'
    }
  }
  const accelWin = {
    Asc: { editor: { FontLoader: loader } },
    AscCommon: { g_font_loader: loader },
    AscFonts: mockWin.AscFonts
  }
  assert.equal(installFontLoadAcceleration(accelWin as unknown as Window), true)
  loader.LoadDocumentFonts(fontsObj)
  assert.equal(fontsObj.DengXian.NeedStyles, 15, 'NeedStyles stays 15 so Bold CJK faces load cleanly')
  assert.deepEqual(loadedUrls, ['fonts/Deng.ttf', 'fonts/Dengb.ttf'])
})

test('installHarfBuzzFontScaleGuard repairs HB_FontFree and invalidates stale hb_font_t across SetSizeAndDpi scales', () => {
  const freedPtrs: number[] = []
  const charSizeCalls: Array<{ face: number; w: number; h: number; hDpi: number; vDpi: number }> = []
  let nextHbPtr = 1000
  let activeFtScale = 64

  function CFontFile(this: {
    m_pFace: number
    m_pHBFont: number
    m_fSize: number
    m_unHorDpi: number
    m_unVerDpi: number
    SetFace: (face: number) => void
    SetSizeAndDpi: (size: number, hDpi: number, vDpi: number) => void
  }) {
    this.m_pFace = 0
    this.m_pHBFont = 0
    this.m_fSize = 0
    this.m_unHorDpi = 0
    this.m_unVerDpi = 0
    this.SetFace = (face: number) => {
      this.m_pFace = face
      this.m_fSize = 1
      mockWin.AscFonts.FT_Set_Char_Size(face, 0, 64 * 1, 0, 0)
    }
    // Mirrors ONLYOFFICE 9.3.0.133: updates FT_Set_Char_Size WITHOUT zeroing m_pHBFont!
    this.SetSizeAndDpi = (size: number, hDpi: number, vDpi: number) => {
      this.m_fSize = size
      this.m_unHorDpi = hDpi
      this.m_unVerDpi = vDpi
      mockWin.AscFonts.FT_Set_Char_Size(this.m_pFace, 0, (64 * size) >> 0, hDpi, vDpi)
    }
  }
  CFontFile.prototype.GetFace = function () {
    return this.m_pFace
  }
  CFontFile.prototype.GetHBFont = function () {
    return this.m_pHBFont
  }
  CFontFile.prototype.SetHBFont = function (ptr: number) {
    this.m_pHBFont = ptr
  }

  const hbScaleByPtr = new Map<number, number>()

  const mockWin = {
    Module: {
      _ASC_HB_FontFree(ptr: number) {
        freedPtrs.push(ptr)
        hbScaleByPtr.delete(ptr)
      }
    },
    AscFonts: {
      // Mirrors fonts.js:50280 bug where Module["ASC_HB_FontFree"] was undefined
      HB_FontFree: undefined as ((ptr: number) => void) | undefined,
      CFontFile,
      FT_Set_Char_Size(face: number, w: number, h: number, hDpi: number, vDpi: number) {
        activeFtScale = h * ((hDpi || 72) / 72)
        charSizeCalls.push({ face, w, h, hDpi, vDpi })
      },
      HB_ShapeText(fontFile: { GetFace: () => number; GetHBFont: () => number; SetHBFont: (p: number) => void }) {
        let hbPtr = fontFile.GetHBFont()
        if (hbPtr === 0) {
          hbPtr = nextHbPtr++
          hbScaleByPtr.set(hbPtr, activeFtScale)
          fontFile.SetHBFont(hbPtr)
        }
        const xAdv = hbScaleByPtr.get(hbPtr) ?? 0
        return { hbPtr, xAdv }
      }
    }
  }

  assert.equal(installHarfBuzzFontScaleGuard(mockWin as unknown as Window), true)
  // Idempotent on subsequent calls
  assert.equal(installHarfBuzzFontScaleGuard(mockWin as unknown as Window), true)
  assert.equal(typeof mockWin.AscFonts.HB_FontFree, 'function')

  // Simulate CFontFile lifecycle: 1pt (SetFace with 0,0 DPI) -> 22pt (Canvas) -> 576pt (TextMeasurer) -> 22pt
  const simsun = new (CFontFile as unknown as new () => {
    m_pHBFont: number
    SetFace: (f: number) => void
    SetSizeAndDpi: (s: number, hd: number, vd: number) => void
    GetFace: () => number
    GetHBFont: () => number
    SetHBFont: (p: number) => void
  })()
  simsun.SetFace(42)

  // 1. Shape at 1pt right after SetFace(0, 0 DPI): guard enforces 72 DPI
  const r1 = mockWin.AscFonts.HB_ShapeText(simsun) as { hbPtr: number; xAdv: number }
  assert.equal(r1.hbPtr, 1000)
  assert.equal(r1.xAdv, 64)
  assert.equal(charSizeCalls.at(-1)?.hDpi, 72)
  assert.equal(charSizeCalls.at(-1)?.vDpi, 72)

  // 2. Canvas draw at 22pt: stale 1pt ptr (1000) is freed & replaced with fresh 22pt ptr (1001)
  simsun.SetSizeAndDpi(22, 72, 72)
  const r22 = mockWin.AscFonts.HB_ShapeText(simsun) as { hbPtr: number; xAdv: number }
  assert.deepEqual(freedPtrs, [1000])
  assert.equal(r22.hbPtr, 1001)
  assert.equal(r22.xAdv, 22 * 64)

  // Repeated shape at same 22pt reuses cached 1001 without freeing
  const r22Again = mockWin.AscFonts.HB_ShapeText(simsun) as { hbPtr: number; xAdv: number }
  assert.equal(r22Again.hbPtr, 1001)
  assert.deepEqual(freedPtrs, [1000])

  // 3. TextMeasurer at MEASURE_FONTSIZE = 576pt: stale 22pt ptr (1001) MUST be freed & recreated at 576pt!
  simsun.SetSizeAndDpi(576, 72, 72)
  const r576 = mockWin.AscFonts.HB_ShapeText(simsun) as { hbPtr: number; xAdv: number }
  assert.deepEqual(freedPtrs, [1000, 1001])
  assert.equal(r576.hbPtr, 1002)
  assert.equal(r576.xAdv, 576 * 64)
  // Normalized em advance = xAdv / (576 * 64) === 1.0 em (never 22/576 = 0.038 em!)
  assert.equal(r576.xAdv / (576 * 64), 1)

  // 4. Back to 22pt canvas draw: frees 1002 and creates fresh 22pt ptr (1003)
  simsun.SetSizeAndDpi(22, 72, 72)
  const r22Back = mockWin.AscFonts.HB_ShapeText(simsun) as { hbPtr: number; xAdv: number }
  assert.deepEqual(freedPtrs, [1000, 1001, 1002])
  assert.equal(r22Back.hbPtr, 1003)
  assert.equal(r22Back.xAdv, 22 * 64)

  // 5. Defense-in-depth: custom fontFile wrapper not inheriting CFontFile.prototype
  const customFont = {
    m_pFace: 99,
    m_pHBFont: 0,
    m_fSize: 22,
    m_unHorDpi: 72,
    m_unVerDpi: 72,
    GetFace() {
      return this.m_pFace
    },
    GetHBFont() {
      return this.m_pHBFont
    },
    SetHBFont(p: number) {
      this.m_pHBFont = p
    }
  }
  const c22 = mockWin.AscFonts.HB_ShapeText(customFont) as { hbPtr: number; xAdv: number }
  assert.equal(c22.xAdv, 22 * 64)
  customFont.m_fSize = 576
  mockWin.AscFonts.FT_Set_Char_Size(99, 0, 64 * 576, 72, 72)
  const c576 = mockWin.AscFonts.HB_ShapeText(customFont) as { hbPtr: number; xAdv: number }
  assert.equal(c576.xAdv, 576 * 64)
  assert.notEqual(c576.hbPtr, c22.hbPtr)
})

test('real ONLYOFFICE fonts.wasm + SimSun/Microsoft YaHei shapes "周报2024/5/17" with full 1.0em CJK advances across 1pt -> 22pt -> 576pt -> 22pt', async (t) => {
  const localAppData = process.env.LOCALAPPDATA || ''
  const engineDir = join(
    localAppData,
    'com.holarky.byndery',
    'packs',
    'office-onlyoffice',
    'sdkjs',
    'common',
    'libfont',
    'engine'
  )
  const fontsJsPath = join(engineDir, 'fonts.js')
  const fontsWasmPath = join(engineDir, 'fonts.wasm')
  const winFontsDir = join(process.env.WINDIR || 'C:\\Windows', 'Fonts')
  const fontCandidates = [
    join(winFontsDir, 'simsun.ttc'),
    join(winFontsDir, 'msyh.ttc'),
    join(winFontsDir, 'simhei.ttf')
  ].filter((p) => existsSync(p))

  if (!existsSync(fontsJsPath) || !existsSync(fontsWasmPath) || fontCandidates.length === 0) {
    t.skip('Local ONLYOFFICE pack or Windows CJK fonts not present on this machine')
    return
  }

  const wasmBinary = readFileSync(fontsWasmPath)
  const wasmArrayBuffer = wasmBinary.buffer.slice(
    wasmBinary.byteOffset,
    wasmBinary.byteOffset + wasmBinary.byteLength
  )
  const fontsJsSource = readFileSync(fontsJsPath, 'utf8')

  // Create an isolated WebAssembly facade for the VM context so our pre-vendor sniffer hooks cleanly
  const sandboxWebAssembly = {
    Module: WebAssembly.Module,
    Instance: WebAssembly.Instance,
    Memory: WebAssembly.Memory,
    Table: WebAssembly.Table,
    CompileError: WebAssembly.CompileError,
    LinkError: WebAssembly.LinkError,
    RuntimeError: WebAssembly.RuntimeError,
    validate: WebAssembly.validate.bind(WebAssembly),
    compile: WebAssembly.compile.bind(WebAssembly),
    instantiate: WebAssembly.instantiate.bind(WebAssembly)
  }

  // Minimal Emscripten/AscFonts host environment matching ONLYOFFICE editor iframe
  const sandbox: Record<string, unknown> = {
    console,
    Math,
    Date,
    ArrayBuffer,
    Uint8Array,
    Uint8ClampedArray,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    DataView,
    WebAssembly: sandboxWebAssembly,
    TextDecoder,
    TextEncoder,
    setTimeout,
    clearTimeout,
    navigator: { userAgent: 'Mozilla/5.0' },
    location: { href: 'http://127.0.0.1/', protocol: 'http:' },
    fetch: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => wasmArrayBuffer
    })
  }

  // fonts.js invokes AscFonts.onLoadModule() TWICE: once synchronously at script tail,
  // and a second time from __ATPOSTRUN__ after fonts.wasm finishes async instantiation!
  let onLoadCalls = 0
  let wasmReadyResolve!: () => void
  const wasmReady = new Promise<void>((res) => {
    wasmReadyResolve = res
  })

  sandbox.AscFonts = {
    onLoadModule() {
      onLoadCalls += 1
      if (onLoadCalls >= 2) wasmReadyResolve()
    }
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  sandbox.globalThis = sandbox

  // Install pre-vendor fonts.wasm export sniffer (just as registerBootstrapHost does in <head>)
  installFontsWasmExportSniffer(sandbox as unknown as Window)

  const ctx = vm.createContext(sandbox)
  vm.runInContext(fontsJsSource, ctx)
  await wasmReady

  const AscFonts = sandbox.AscFonts as Record<string, (...args: unknown[]) => unknown> & {
    CFontFile?: unknown
    HB_FontFree?: unknown
  }

  // Attach real ONLYOFFICE CFontFile class onto AscFonts
  function RealCFontFile(this: Record<string, unknown>) {
    this.m_pFace = 0
    this.m_pData = 0
    this.m_pHBFont = 0
    this.m_fSize = 0
    this.m_unHorDpi = 0
    this.m_unVerDpi = 0
    this.SetFace = (face: number, dataPtr: number) => {
      this.m_pFace = face
      this.m_pData = dataPtr
      this.m_fSize = 1
      AscFonts.FT_Set_Char_Size(face, 0, 64 * 1, 0, 0)
    }
    this.SetSizeAndDpi = (size: number, hDpi: number, vDpi: number) => {
      this.m_fSize = size
      this.m_unHorDpi = hDpi
      this.m_unVerDpi = vDpi
      AscFonts.FT_Set_Char_Size(this.m_pFace, 0, (64 * size) >> 0, hDpi, vDpi)
    }
  }
  RealCFontFile.prototype.GetFace = function () {
    return this.m_pFace
  }
  RealCFontFile.prototype.GetHBFont = function () {
    return this.m_pHBFont
  }
  RealCFontFile.prototype.SetHBFont = function (p: number) {
    this.m_pHBFont = p
  }
  AscFonts.CFontFile = RealCFontFile

  // Pre-vendor installFontsWasmExportSniffer repaired AscFonts.HB_FontFree as soon as fonts.wasm instantiated!
  assert.equal(typeof AscFonts.HB_FontFree, 'function', 'HB_FontFree repaired from live fonts.wasm export')

  // Binary reader matching ONLYOFFICE sdk-all-min.js CMemoryReader for HB_ShapeText
  const makeReader = () => {
    let buf: Int8Array | Uint8Array | null = null
    let pos = 0
    const readByte = () => buf![pos++] & 0xff
    const readInt = () => {
      const v =
        (buf![pos] & 0xff) |
        ((buf![pos + 1] & 0xff) << 8) |
        ((buf![pos + 2] & 0xff) << 16) |
        ((buf![pos + 3] & 0xff) << 24)
      pos += 4
      return v
    }
    return {
      init(heap8: Int8Array, offset: number, _length: number) {
        buf = heap8
        pos = offset
      },
      readPointer64() {
        const lo = readInt() >>> 0
        const hi = readInt() >>> 0
        return lo + hi * 4294967296
      },
      readGlyphAdvances(count: number): number[] {
        // Exact 26-byte glyph struct from sdk-all-min.js HB_Shape:
        // type (u8), flags (u8), gid (i32), cluster (i32), x_advance (i32), y_advance (i32), x_offset (i32), y_offset (i32)
        const advances: number[] = []
        for (let i = 0; i < count; i++) {
          readByte() // type
          readByte() // flags
          readInt() // gid
          readInt() // cluster
          const xAdv = readInt()
          readInt() // y_advance
          readInt() // x_offset
          readInt() // y_offset
          advances.push(xAdv)
        }
        return advances
      }
    }
  }

  const lib = AscFonts.FT_CreateLibrary() as number
  assert.ok(lib !== 0, 'FT_CreateLibrary succeeded')

  // Allocate NUL-terminated UTF-8 CShapeString for "周报2024/5/17"
  const sample = '周报2024/5/17'
  const utf8 = new TextEncoder().encode(sample)
  const shapeStr = AscFonts.AllocString(utf8.byteLength + 1) as {
    pointer: number
    set: (idx: number, val: number) => void
    free: () => void
  }
  for (let i = 0; i < utf8.byteLength; i++) shapeStr.set(i, utf8[i])
  shapeStr.set(utf8.byteLength, 0)

  const charCount = Array.from(sample).length

  // First prove the unguarded upstream bug on fontCandidates[0]: 22pt -> 576pt stays stuck at ~1408 (3.8% of 576pt em)!
  {
    const rawBytes = readFileSync(fontCandidates[0])
    const ptr = AscFonts.CopyStreamToMemory(rawBytes, rawBytes.byteLength) as number
    const face = AscFonts.FT_Open_Face(lib, ptr, rawBytes.byteLength, 0) as number
    const unguarded = new (RealCFontFile as unknown as new () => {
      SetFace: (f: number, d: number) => void
      SetSizeAndDpi: (s: number, hd: number, vd: number) => void
      GetHBFont: () => number
    })()
    unguarded.SetFace(face, ptr)
    unguarded.SetSizeAndDpi(22, 72, 72)
    const r22 = makeReader()
    const out22 = AscFonts.HB_ShapeText(unguarded, shapeStr, 0, 0x48616e69, 4, 'zh-CN', r22) as {
      count: number
      free: () => void
    }
    const unguarded22 = r22.readGlyphAdvances(out22.count)[0]
    out22.free()

    unguarded.SetSizeAndDpi(576, 72, 72)
    const r576 = makeReader()
    const out576 = AscFonts.HB_ShapeText(unguarded, shapeStr, 0, 0x48616e69, 4, 'zh-CN', r576) as {
      count: number
      free: () => void
    }
    const unguarded576 = r576.readGlyphAdvances(out576.count)[0]
    out576.free()
    assert.equal(unguarded576, unguarded22, 'Without guard, 576pt returns stale 22pt advance!')

    const hb = unguarded.GetHBFont()
    if (hb) (AscFonts.HB_FontFree as (p: number) => void)(hb)
    AscFonts.FT_Done_Face?.(face)
  }

  // Now install our production HarfBuzz font scale guard and verify SimSun & Microsoft YaHei!
  assert.equal(installHarfBuzzFontScaleGuard(sandbox as unknown as Window), true)

  for (const fontPath of fontCandidates.slice(0, 2)) {
    const fontBytes = readFileSync(fontPath)
    const fontPtr = AscFonts.CopyStreamToMemory(fontBytes, fontBytes.byteLength) as number
    assert.ok(fontPtr !== 0)
    const face = AscFonts.FT_Open_Face(lib, fontPtr, fontBytes.byteLength, 0) as number
    assert.ok(face !== 0, `FT_Open_Face opened ${fontPath}`)

    const ff = new (RealCFontFile as unknown as new () => {
      SetFace: (f: number, d: number) => void
      SetSizeAndDpi: (s: number, hd: number, vd: number) => void
      GetHBFont: () => number
    })()
    ff.SetFace(face, fontPtr)

    const shapeAt = (ptSize?: number): number[] => {
      if (ptSize !== undefined) {
        ff.SetSizeAndDpi(ptSize, 72, 72)
      }
      const reader = makeReader()
      // script = 0x48616e69 ('Hani'), direction = 4 (HB_DIRECTION_LTR)
      const res = AscFonts.HB_ShapeText(
        ff,
        shapeStr,
        0,
        0x48616e69,
        4,
        'zh-CN',
        reader
      ) as { error: number; count: number; free: () => void }
      assert.equal(res.error, 0)
      assert.equal(res.count, charCount)
      const adv = reader.readGlyphAdvances(res.count)
      res.free()
      return adv
    }

    // 1pt -> 22pt -> 576pt (MEASURE_FONTSIZE) -> 22pt
    const adv1 = shapeAt() // 1pt initial SetFace (0,0 DPI repaired to 72 DPI => ~64 units)
    const adv22 = shapeAt(22)
    const adv576 = shapeAt(576)
    const adv22After = shapeAt(22)

    // For full-width CJK characters "周" (idx 0) and "报" (idx 1), advance MUST equal ~1.0 em (pt * 64)!
    assert.ok(adv1[0] >= 56 && adv1[0] <= 72, `1pt CJK x_adv=${adv1[0]} (~64)`)
    assert.ok(adv22[0] >= 22 * 58 && adv22[0] <= 22 * 68, `22pt CJK x_adv=${adv22[0]} (~1408)`)
    assert.ok(
      adv576[0] >= 576 * 60 && adv576[0] <= 576 * 68,
      `576pt TextMeasurer CJK x_adv=${adv576[0]} MUST scale to ~36864 (never stale 64 or 1408!)`
    )
    assert.equal(adv576[0], adv576[1], '"周" and "报" share full-width CJK advance at 576pt')
    assert.deepEqual(adv22After, adv22, '22pt shaping after 576pt measurement matches original 22pt')

    const hb = ff.GetHBFont()
    if (hb) (AscFonts.HB_FontFree as (p: number) => void)(hb)
    AscFonts.FT_Done_Face?.(face)
  }

  shapeStr.free()
  AscFonts.FT_Done_Library?.(lib)
})
