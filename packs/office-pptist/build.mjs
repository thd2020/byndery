// Reproducible builder for Byndery's optional `office-pptist` extension pack
// (GNU AGPL-3.0-only). Shallow-fetches pinned upstream `pipipi-pikachu/PPTist`,
// applies Byndery's lean offline/CSP/bridge overlay, trims heavy CJK `.woff2`
// fonts in favor of OS CJK font stacks, builds with Vite, and outputs a
// self-contained static bundle into `packs/office-pptist/dist/`.
//
//   node packs/office-pptist/build.mjs [--force]

import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

const UPSTREAM_REPO = 'https://github.com/pipipi-pikachu/PPTist.git'
const UPSTREAM_COMMIT = '65eae0196b7c4e33f35372cabf9f0e3a2647ef37'

const args = process.argv.slice(2)
const force = args.includes('--force')

const packDir = resolve(import.meta.dirname)
const repoRoot = resolve(packDir, '..', '..')
const overlayDir = join(packDir, 'overlay')
const distDir = join(packDir, 'dist')
const srcDir = join(repoRoot, 'build', 'packs-work', 'pptist-src')

const log = (msg) => console.log(`[office-pptist] ${msg}`)

function run(cmd, cmdArgs, opts = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    stdio: 'inherit',
    ...opts,
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${cmdArgs.join(' ')}`)
  }
}

function runNpm(cmdArgs, cwd) {
  if (process.platform === 'win32') {
    run('cmd.exe', ['/d', '/s', '/c', 'npm', ...cmdArgs], { cwd })
  }
  else {
    run('npm', cmdArgs, { cwd })
  }
}

function getHeadSha(dir) {
  if (!existsSync(join(dir, '.git'))) return ''
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : ''
}

function ensureUpstreamCheckout() {
  mkdirSync(resolve(srcDir, '..'), { recursive: true })

  if (getHeadSha(srcDir) === UPSTREAM_COMMIT) {
    log(`reusing cached PPTist checkout at ${UPSTREAM_COMMIT.slice(0, 10)}`)
  }
  else {
    if (!existsSync(join(srcDir, '.git'))) {
      mkdirSync(srcDir, { recursive: true })
      log(`initializing shallow PPTist clone (${UPSTREAM_COMMIT.slice(0, 10)})`)
      run('git', ['init'], { cwd: srcDir })
      run('git', ['config', 'core.symlinks', 'false'], { cwd: srcDir })
      run('git', ['remote', 'add', 'origin', UPSTREAM_REPO], { cwd: srcDir })
    }
    log(`fetching pinned commit ${UPSTREAM_COMMIT}`)
    run('git', ['fetch', '--depth', '1', 'origin', UPSTREAM_COMMIT], { cwd: srcDir })
    run('git', ['checkout', '--force', 'FETCH_HEAD'], { cwd: srcDir })
  }

  // Always reset tracked files and purge stale untracked files while keeping
  // `node_modules/` warm so overlay + patches are 100% deterministic.
  run('git', ['reset', '--hard', UPSTREAM_COMMIT], { cwd: srcDir })
  run('git', ['clean', '-fdx', '-e', 'node_modules'], { cwd: srcDir })
}

function patchFile(relPath, replacer) {
  const fullPath = join(srcDir, relPath)
  const before = readFileSync(fullPath, 'utf8')
  const after = replacer(before)
  if (after === before) {
    throw new Error(`Patch had no effect on ${relPath} (upstream anchor changed?)`)
  }
  writeFileSync(fullPath, after, 'utf8')
}

function replaceExact(content, target, replacement, label) {
  // Normalize CRLF for resilient matching on Windows git checkouts.
  const normContent = content.replace(/\r\n/g, '\n')
  const normTarget = target.replace(/\r\n/g, '\n')
  if (!normContent.includes(normTarget)) {
    throw new Error(`Exact patch target not found: ${label}`)
  }
  return normContent.replace(normTarget, replacement)
}

function trimHeavyAssets() {
  // Strip the 11 heavy CJK .woff2 files (43.6 MB) while preserving the 10 lean
  // Latin .woff2 fonts (~0.62 MB) and wiring OS-native CJK font fallbacks.
  const KEEP_LATIN_FONTS = [
    'SourceSerif4',
    'Inter',
    'JetBrainsMono',
    'Literata',
    'Roboto',
    'OpenSans',
    'Montserrat',
    'SourceSansPro',
    'Merriweather',
    'Lato',
  ]
  const keepSet = new Set(KEEP_LATIN_FONTS.map((f) => `${f}.woff2`))
  const fontsDir = join(srcDir, 'src', 'assets', 'fonts')
  let strippedBytes = 0
  let strippedCount = 0
  if (existsSync(fontsDir)) {
    for (const file of readdirSync(fontsDir)) {
      if (!keepSet.has(file)) {
        const p = join(fontsDir, file)
        strippedBytes += statSync(p).size
        rmSync(p, { force: true })
        strippedCount++
      }
    }
  }
  log(`trimmed ${strippedCount} heavy CJK fonts (${(strippedBytes / 2 ** 20).toFixed(1)} MiB)`)

  writeFileSync(
    join(srcDir, 'src', 'assets', 'styles', 'font.scss'),
    `$fonts: ${KEEP_LATIN_FONTS.map((f) => `'${f}'`).join(', ')};\n\n` +
      `@each $font in $fonts {\n` +
      `  @font-face {\n` +
      `    font-display: swap;\n` +
      `    font-family: $font;\n` +
      `    src: url('../fonts/#{$font}.woff2') format('woff2');\n` +
      `  }\n` +
      `}\n`,
    'utf8',
  )

  patchFile('src/configs/font.ts', (src) => {
    const startIdx = src.indexOf('export const FONTS = [')
    if (startIdx < 0) throw new Error('FONTS array not found in src/configs/font.ts')
    const replacement = `export const FONTS = [
  { label: '默认字体', value: '' },
  { label: '微软雅黑', value: 'Microsoft YaHei' },
  { label: '苹方', value: 'PingFang SC' },
  { label: '思源黑体 (系统)', value: 'Noto Sans CJK SC' },
  { label: '宋体', value: 'SimSun' },
  { label: '黑体', value: 'SimHei' },
  { label: '楷体', value: 'KaiTi' },
  { label: '仿宋', value: 'FangSong' },
  { label: 'Arial', value: 'Arial' },
  { label: 'Calibri', value: 'Calibri' },
  { label: 'Georgia', value: 'Georgia' },
  { label: 'Inter', value: 'Inter' },
  { label: 'Roboto', value: 'Roboto' },
  { label: 'Open Sans', value: 'OpenSans' },
  { label: 'Lato', value: 'Lato' },
  { label: 'Montserrat', value: 'Montserrat' },
  { label: 'Source Sans Pro', value: 'SourceSansPro' },
  { label: 'Source Serif 4', value: 'SourceSerif4' },
  { label: 'Merriweather', value: 'Merriweather' },
  { label: 'Literata', value: 'Literata' },
  { label: 'JetBrains Mono', value: 'JetBrainsMono' },
]
`
    return src.slice(0, startIdx) + replacement
  })

  // Remove unused AI / demo mock files.
  for (const rel of [
    'public/mocks/AIPPT.json',
    'public/mocks/AIPPT_Outline.md',
    'public/mocks/imgs.json',
    'public/mocks/slides.json',
  ]) {
    rmSync(join(srcDir, rel), { force: true })
  }
}

function applyOverlayAndPatches() {
  cpSync(overlayDir, srcDir, { recursive: true, force: true })

  // Patch 1: Remove inline <script> from index.html (strict offline CSP).
  patchFile('index.html', (src) => {
    const norm = src.replace(/\r\n/g, '\n')
    const out = norm.replace(/\n?\s*<script>\s*document\.oncontextmenu\s*=\s*e\s*=>\s*e\.preventDefault\(\)\s*<\/script>\s*/m, '\n')
    if (out === norm) throw new Error('Inline contextmenu script not found in index.html')
    return out
  })

  // Patch 2: Import Byndery dark-theme.scss and move contextmenu suppression into src/main.ts.
  patchFile('src/main.ts', (src) =>
    replaceExact(
      src,
      "import '@/assets/styles/font.scss'",
      "import '@/assets/styles/font.scss'\nimport '@/byndery/dark-theme.scss'\n\ndocument.addEventListener('contextmenu', e => e.preventDefault())",
      'main.ts dark-theme & contextmenu',
    ),
  )

  // Patch 3: Neutralize loadGoogleFonts in src/utils/font.ts (zero fonts.googleapis.com calls).
  patchFile('src/utils/font.ts', (src) => {
    const idx = src.indexOf('const requestedCustomFonts')
    if (idx < 0) throw new Error('loadGoogleFonts section not found in src/utils/font.ts')
    return (
      src.slice(0, idx) +
      '// Offline-only build for Byndery: never fetch remote Google Fonts.\n' +
      'export const loadGoogleFonts = (_usedFonts: string[]) => {\n  return\n}\n'
    )
  })

  // Patch 4: Neutralize server.pptist.cn endpoints in src/services/index.ts.
  patchFile('src/services/index.ts', () => `import axios from './axios'

export const SERVER_URL = ''

const offlineDisabled = (feature: string): Promise<never> =>
  Promise.reject(new Error(\`\${feature} is disabled in offline Byndery mode\`))

export default {
  getMockData(filename: string): Promise<any> {
    return axios.get(\`./mocks/\${filename}.json\`)
  },
  searchImage(_body: Record<string, unknown>): Promise<any> {
    return offlineDisabled('Online image search')
  },
  AIPPT_Outline(_payload: Record<string, unknown>): Promise<any> {
    return offlineDisabled('AIPPT')
  },
  AIPPT(_payload: Record<string, unknown>): Promise<any> {
    return offlineDisabled('AIPPT')
  },
  AI_Writing(_payload: Record<string, unknown>): Promise<any> {
    return offlineDisabled('AI writing')
  },
}
`)

  // Patch 5: src/App.vue — remove window.onbeforeunload, wire initBynderyBridge()
  // in embedded mode, skip mock slides fetch when embedded.
  patchFile('src/App.vue', (src) => {
    let out = replaceExact(
      src,
      "import api from '@/services'",
      "import api from '@/services'\nimport { initBynderyBridge, isBynderyEmbedded } from '@/byndery/bridge'",
      'App.vue bridge import',
    )
    out = replaceExact(
      out,
      `if (import.meta.env.MODE !== 'development') {
  window.onbeforeunload = () => false
}`,
      `if (import.meta.env.MODE !== 'development' && !isBynderyEmbedded()) {
  window.onbeforeunload = () => false
}`,
      'App.vue onbeforeunload guard',
    )
    out = replaceExact(
      out,
      `  else {
    const slides = await api.getMockData('slides')
    slidesStore.setSlides(slides)

    await deleteDiscardedDB()
    snapshotStore.initSnapshotDatabase()
  }`,
      `  else if (isBynderyEmbedded()) {
    await deleteDiscardedDB()
    initBynderyBridge()
  }
  else {
    const slides = await api.getMockData('slides')
    slidesStore.setSlides(slides)

    await deleteDiscardedDB()
    snapshotStore.initSnapshotDatabase()
  }`,
      'App.vue embedded bootstrap',
    )
    return out
  })

  // Patch 6a: EditorHeader/index.vue — hide AIPPT online buttons, route links via bridge.
  patchFile('src/views/Editor/EditorHeader/index.vue', (src) => {
    let out = replaceExact(
      src,
      `          <div class="main-menu">
            <div class="ai-menu" @click="openAIPPTDialog(); mainMenuVisible = false">
              <div class="icon"><i-custom:click /></div>
              <div class="aippt-content">
                <div class="aippt"><span>AIPPT</span></div>
                <div class="aippt-subtitle">输入一句话，智能生成演示文稿</div>
              </div>
            </div>
          </div>
          <Divider :margin="10" />`,
      `          <div class="main-menu"></div>`,
      'EditorHeader hide main-menu AIPPT',
    )
    out = replaceExact(
      out,
      `      <div class="menu-item" v-tooltip="'AI生成PPT'" @click="openAIPPTDialog(); mainMenuVisible = false">
        <span class="text ai">AI</span>
      </div>`,
      '',
      'EditorHeader hide topbar AI button',
    )
    out = replaceExact(
      out,
      `      <a class="github-link" v-tooltip="'Copyright © 2020-PRESENT pipipi-pikachu'" href="https://github.com/pipipi-pikachu/PPTist" target="_blank">`,
      `      <a class="github-link" v-tooltip="'Copyright © 2020-PRESENT pipipi-pikachu'" href="https://github.com/pipipi-pikachu/PPTist" @click.prevent="goLink('https://github.com/pipipi-pikachu/PPTist')">`,
      'EditorHeader route GitHub attribution via bridge',
    )
    out = replaceExact(
      out,
      "import useSlideHandler from '@/hooks/useSlideHandler'",
      "import useSlideHandler from '@/hooks/useSlideHandler'\nimport { openExternalViaBridge } from '@/byndery/bridge'",
      'EditorHeader bridge import',
    )
    out = replaceExact(
      out,
      `const goLink = (url: string) => {
  window.open(url)
  mainMenuVisible.value = false
}`,
      `const goLink = (url: string) => {
  openExternalViaBridge(url)
  mainMenuVisible.value = false
}`,
      'EditorHeader goLink via bridge',
    )
    return out
  })

  // Patch 6b: CanvasTool/index.vue — hide online image gallery menu item.
  patchFile('src/views/Editor/CanvasTool/index.vue', (src) =>
    replaceExact(
      src,
      `<PopoverMenuItem center @click="openImageLibPanel(); imageMenuVisible = false"><i-icon-park-outline:picture class="icon" /> 在线图库</PopoverMenuItem>`,
      '',
      'CanvasTool hide online image lib',
    ),
  )

  // Patch 6c: PresenterView.vue — hide Audience popup button inside embedded iframe.
  patchFile('src/views/Screen/PresenterView.vue', (src) =>
    replaceExact(
      src,
      `<div class="tool-btn" @click="openAudienceView()"><i-icon-park-outline:peoples-two class="tool-icon" /><span>观众视图</span></div>`,
      '',
      'PresenterView hide popup audience button',
    ),
  )

  // Patch 7: src/hooks/useImport.ts — expose async importPPTXBuffer(ArrayBuffer).
  patchFile('src/hooks/useImport.ts', (src) => {
    let out = replaceExact(
      src,
      `  // 导入PPTX文件
  const importPPTXFile = (files: FileList | File[], options?: { cover?: boolean; fixedViewport?: boolean }) => {
    const defaultOptions = {
      cover: false,
      fixedViewport: false, 
    }
    const { cover, fixedViewport } = { ...defaultOptions, ...options }

    const file = files[0]
    if (!file) return

    exporting.value = true

    const shapeList: ShapePoolItem[] = []
    for (const item of SHAPE_LIST) {
      shapeList.push(...item.children)
    }
    
    const reader = new FileReader()
    reader.onload = async e => {
      let json: Awaited<ReturnType<typeof parse>>
      try {
        json = await parse(e.target!.result as ArrayBuffer, {
          imageMode: 'base64',
          videoMode: 'blob',
          audioMode: 'blob',
          singleLineSpacingFactor: 1.15,
        })
      }
      catch {
        exporting.value = false
        message.error('无法正确读取 / 解析该文件')
        return
      }`,
      `  // 直接导入 PPTX ArrayBuffer（供 Byndery 宿主桥接和本地文件导入共用）
  const importPPTXBuffer = async (
    arrayBuffer: ArrayBuffer,
    options?: { cover?: boolean; fixedViewport?: boolean; skipSnapshot?: boolean },
  ): Promise<void> => {
    const defaultOptions = {
      cover: false,
      fixedViewport: false,
      skipSnapshot: false,
    }
    const { cover, fixedViewport, skipSnapshot } = { ...defaultOptions, ...options }

    exporting.value = true

    const shapeList: ShapePoolItem[] = []
    for (const item of SHAPE_LIST) {
      shapeList.push(...item.children)
    }

    let json: Awaited<ReturnType<typeof parse>>
    try {
      json = await parse(arrayBuffer, {
        imageMode: 'base64',
        videoMode: 'blob',
        audioMode: 'blob',
        singleLineSpacingFactor: 1.15,
      })
    }
    catch (err) {
      exporting.value = false
      throw err
    }`,
      'useImport importPPTXBuffer header',
    )

    out = replaceExact(
      out,
      `      if (cover) {
        slidesStore.updateSlideIndex(0)
        slidesStore.setSlides(slides)
        if (aspectRatio !== viewportRatio.value) slidesStore.setViewportRatio(aspectRatio)
        addHistorySnapshot()
      }
      else if (isEmptySlide.value) {
        slidesStore.setSlides(slides)
        if (aspectRatio !== viewportRatio.value) slidesStore.setViewportRatio(aspectRatio)
        addHistorySnapshot()
      }
      else addSlidesFromData(slides)

      exporting.value = false
    }
    reader.readAsArrayBuffer(file)
  }

  return {
    importSpecificFile,
    importJSON,
    importPPTXFile,
    exporting,
  }`,
      `    if (cover) {
      slidesStore.updateSlideIndex(0)
      slidesStore.setSlides(slides)
      if (aspectRatio !== viewportRatio.value) slidesStore.setViewportRatio(aspectRatio)
      if (!skipSnapshot) addHistorySnapshot()
    }
    else if (isEmptySlide.value) {
      slidesStore.setSlides(slides)
      if (aspectRatio !== viewportRatio.value) slidesStore.setViewportRatio(aspectRatio)
      if (!skipSnapshot) addHistorySnapshot()
    }
    else addSlidesFromData(slides)

    exporting.value = false
  }

  // 导入PPTX文件
  const importPPTXFile = (files: FileList | File[], options?: { cover?: boolean; fixedViewport?: boolean }) => {
    const file = files[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = async e => {
      try {
        await importPPTXBuffer(e.target!.result as ArrayBuffer, options)
      }
      catch {
        message.error('无法正确读取 / 解析该文件')
      }
    }
    reader.readAsArrayBuffer(file)
  }

  return {
    importSpecificFile,
    importJSON,
    importPPTXFile,
    importPPTXBuffer,
    exporting,
  }`,
      'useImport importPPTXBuffer tail',
    )

    return out
  })

  // Patch 8: src/hooks/useExport.ts — expose async exportPPTXBuffer() returning ArrayBuffer
  // and route ExportDialog downloads cleanly through Byndery's native save dialog.
  patchFile('src/hooks/useExport.ts', (src) => {
    let out = replaceExact(
      src,
      "import { saveAs } from 'file-saver'",
      "import { saveAs } from 'file-saver'\nimport { exportBytesViaBridge } from '@/byndery/bridge'",
      'useExport bridge import',
    )

    out = replaceExact(
      out,
      `      toImage(domRef, config).then(dataUrl => {
        exporting.value = false
        saveAs(dataUrl, \`\${title.value}.\${format}\`)
      }).catch(() => {`,
      `      toImage(domRef, config).then(async dataUrl => {
        exporting.value = false
        if (!(await exportBytesViaBridge(\`\${title.value}.\${format}\`, format, dataUrl))) {
          saveAs(dataUrl, \`\${title.value}.\${format}\`)
        }
      }).catch(() => {`,
      'useExport exportImage bridge',
    )

    out = replaceExact(
      out,
      `        pptx.writeFile({ fileName: \`\${title.value}.pptx\` }).then(() => exporting.value = false)`,
      `        pptx.write({ outputType: 'arraybuffer' }).then(async buf => {
          exporting.value = false
          const ab = buf instanceof ArrayBuffer ? buf : (buf as Uint8Array).slice().buffer
          if (!(await exportBytesViaBridge(\`\${title.value}.pptx\`, 'pptx', ab))) {
            saveAs(new Blob([ab], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }), \`\${title.value}.pptx\`)
          }
        })`,
      'useExport exportImagePPTX bridge',
    )

    out = replaceExact(
      out,
      `    const blob = new Blob([encrypt(JSON.stringify(json))], { type: '' })
    saveAs(blob, \`\${title.value}.pptist\`)`,
      `    const blob = new Blob([encrypt(JSON.stringify(json))], { type: '' })
    void exportBytesViaBridge(\`\${title.value}.pptist\`, 'pptist', blob).then(handled => {
      if (!handled) saveAs(blob, \`\${title.value}.pptist\`)
    })`,
      'useExport exportSpecificFile bridge',
    )

    out = replaceExact(
      out,
      `    const blob = new Blob([JSON.stringify(json)], { type: '' })
    saveAs(blob, \`\${title.value}.json\`)`,
      `    const blob = new Blob([JSON.stringify(json)], { type: '' })
    void exportBytesViaBridge(\`\${title.value}.json\`, 'json', blob).then(handled => {
      if (!handled) saveAs(blob, \`\${title.value}.json\`)
    })`,
      'useExport exportJSON bridge',
    )

    out = replaceExact(
      out,
      `  // 导出PPTX文件
  const exportPPTX = (_slides: Slide[], masterOverwrite: boolean, ignoreMedia: boolean) => {
    exporting.value = true
    const pptx = new pptxgen()`,
      `  // 构建 PPTX 文档对象
  const buildPPTX = (_slides: Slide[], masterOverwrite: boolean, ignoreMedia: boolean): pptxgen => {
    const pptx = new pptxgen()`,
      'useExport buildPPTX header',
    )

    out = replaceExact(
      out,
      `    setTimeout(() => {
      pptx.writeFile({ fileName: \`\${title.value}.pptx\` }).then(() => exporting.value = false).catch(() => {
        exporting.value = false
        message.error('导出失败')
      })
    }, 200)
  }

  return {
    exporting,
    exportImage,
    exportImagePPTX,
    exportJSON,
    exportSpecificFile,
    exportPPTX,
  }`,
      `    return pptx
  }

  // 直接导出 PPTX ArrayBuffer（供 Byndery 宿主保存）
  const exportPPTXBuffer = async (
    _slides: Slide[],
    masterOverwrite = false,
    ignoreMedia = false,
  ): Promise<ArrayBuffer> => {
    const pptx = buildPPTX(_slides, masterOverwrite, ignoreMedia)
    const out = await pptx.write({ outputType: 'arraybuffer' })
    if (out instanceof ArrayBuffer) return out
    if (out instanceof Uint8Array) return out.slice().buffer
    throw new Error('Unexpected PPTX export payload')
  }

  // 导出PPTX文件
  const exportPPTX = (_slides: Slide[], masterOverwrite: boolean, ignoreMedia: boolean) => {
    exporting.value = true
    setTimeout(() => {
      exportPPTXBuffer(_slides, masterOverwrite, ignoreMedia)
        .then(async buf => {
          exporting.value = false
          if (!(await exportBytesViaBridge(\`\${title.value}.pptx\`, 'pptx', buf))) {
            saveAs(
              new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }),
              \`\${title.value}.pptx\`,
            )
          }
        })
        .catch(() => {
          exporting.value = false
          message.error('导出失败')
        })
    }, 200)
  }

  return {
    exporting,
    exportImage,
    exportImagePPTX,
    exportJSON,
    exportSpecificFile,
    exportPPTX,
    exportPPTXBuffer,
  }`,
      'useExport buildPPTX & exportPPTXBuffer tail',
    )

    return out
  })
}

function verifyBuiltDist() {
  const indexHtmlPath = join(distDir, 'index.html')
  const licensePath = join(distDir, 'LICENSE')
  const noticePath = join(distDir, 'UPSTREAM-NOTICE.txt')

  if (!existsSync(indexHtmlPath)) throw new Error('Missing dist/index.html')
  if (!existsSync(licensePath)) throw new Error('Missing dist/LICENSE')
  if (!existsSync(noticePath)) throw new Error('Missing dist/UPSTREAM-NOTICE.txt')

  const html = readFileSync(indexHtmlPath, 'utf8')
  const inlineScripts = html.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi) || []
  if (inlineScripts.length > 0) {
    throw new Error(`Found ${inlineScripts.length} inline <script> block(s) in dist/index.html`)
  }

  const forbidden = ['server.pptist.cn', 'fonts.googleapis.com', 'fonts.gstatic.com']
  const assetsDir = join(distDir, 'assets')
  if (existsSync(assetsDir)) {
    for (const file of readdirSync(assetsDir)) {
      if (!file.endsWith('.js') && !file.endsWith('.css')) continue
      const content = readFileSync(join(assetsDir, file), 'utf8')
      for (const needle of forbidden) {
        if (content.includes(needle)) {
          throw new Error(`Forbidden external URL "${needle}" leaked into dist/assets/${file}`)
        }
      }
    }
  }

  log('verified dist/index.html (0 inline scripts), dist/LICENSE, and 0 forbidden external URLs')
}

function measureDir(dir) {
  let bytes = 0
  let files = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = measureDir(p)
      bytes += sub.bytes
      files += sub.files
    }
    else {
      bytes += statSync(p).size
      files++
    }
  }
  return { bytes, files }
}

ensureUpstreamCheckout()
trimHeavyAssets()
applyOverlayAndPatches()

if (!existsSync(join(srcDir, 'node_modules')) || force) {
  log('installing upstream PPTist dependencies')
  runNpm(existsSync(join(srcDir, 'package-lock.json')) ? ['ci', '--no-audit', '--no-fund'] : ['install', '--no-audit', '--no-fund'], srcDir)
}

log('running Vite production build')
runNpm(['run', 'build-only'], srcDir)

rmSync(distDir, { recursive: true, force: true })
cpSync(join(srcDir, 'dist'), distDir, { recursive: true })
copyFileSync(join(srcDir, 'LICENSE'), join(distDir, 'LICENSE'))
copyFileSync(join(packDir, 'UPSTREAM-NOTICE.txt'), join(distDir, 'UPSTREAM-NOTICE.txt'))

verifyBuiltDist()
const stats = measureDir(distDir)
log(`output ready at ${distDir} (${stats.files} files, ${(stats.bytes / 2 ** 20).toFixed(2)} MiB uncompressed)`)
