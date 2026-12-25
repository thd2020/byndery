// Reproducible builder for Byndery's optional `office-onlyoffice` 3-in-1
// extension pack (GNU AGPL-3.0-only with Section 7 intact branding).
//
// Shallow-fetches pinned `ranuts/document` (ONLYOFFICE 9.3.0.133 Personal
// offline build + cryptpad x2t-wasm) into gitignored `build/packs-work/onlyoffice-src/`,
// compiles Byndery's lean TypeScript overlay with Vite, copies ONLY the stripped
// 3-in-1 Desktop EN+ZH tree (Word + Excel + PowerPoint, zero bundled fonts,
// zero PDF editor, zero Monaco, zero mobile/embed, zero help GIFs, zero static
// font thumbnail sprites), decompresses `x2t.wasm.br` -> `x2t.wasm`, restores
// ONLYOFFICE upstream logos/branding, externalizes inline `<script>` & `onload`
// attributes for strict CSP, and outputs a self-contained static bundle into
// `packs/office-onlyoffice/dist/`.
//
//   node packs/office-onlyoffice/build.mjs [--force]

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
import { basename, dirname, extname, join, resolve } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

const UPSTREAM_REPO = 'https://github.com/ranuts/document.git'
const UPSTREAM_COMMIT = 'f4ed85418ea6c40c2587dc6190a06f4f5fa51e28'

const args = process.argv.slice(2)
const force = args.includes('--force')

const packDir = resolve(import.meta.dirname)
const repoRoot = resolve(packDir, '..', '..')
const distDir = join(packDir, 'dist')
const srcDir = join(repoRoot, 'build', 'packs-work', 'onlyoffice-src')
const pubDir = join(srcDir, 'public')

const log = (msg) => console.log(`[office-onlyoffice] ${msg}`)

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

function getHeadSha(dir) {
  if (!existsSync(join(dir, '.git'))) return ''
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' })
  return res.status === 0 ? res.stdout.trim() : ''
}

function ensureUpstreamCheckout() {
  mkdirSync(resolve(srcDir, '..'), { recursive: true })

  if (getHeadSha(srcDir) === UPSTREAM_COMMIT && !force) {
    log(`reusing cached ranuts/document checkout at ${UPSTREAM_COMMIT.slice(0, 10)}`)
  } else {
    if (!existsSync(join(srcDir, '.git'))) {
      mkdirSync(srcDir, { recursive: true })
      log(`initializing shallow clone of ${UPSTREAM_REPO} (${UPSTREAM_COMMIT.slice(0, 10)})`)
      run('git', ['init'], { cwd: srcDir })
      run('git', ['config', 'core.symlinks', 'false'], { cwd: srcDir })
      run('git', ['remote', 'add', 'origin', UPSTREAM_REPO], { cwd: srcDir })
    }
    log(`fetching pinned commit ${UPSTREAM_COMMIT}`)
    run('git', ['fetch', '--depth', '1', 'origin', UPSTREAM_COMMIT], { cwd: srcDir })
    run('git', ['checkout', '--force', 'FETCH_HEAD'], { cwd: srcDir })
  }

  run('git', ['reset', '--hard', UPSTREAM_COMMIT], { cwd: srcDir })
  run('git', ['clean', '-fdx'], { cwd: srcDir })
}

function buildOverlayWithVite() {
  const viteBin = join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js')
  if (!existsSync(viteBin)) {
    throw new Error(`Workspace Vite binary not found at ${viteBin}; run npm install in repo root first.`)
  }
  log('building Byndery ONLYOFFICE bridge overlay with Vite')
  run(process.execPath, [viteBin, 'build', '--config', join(packDir, 'vite.config.ts')], {
    cwd: repoRoot,
  })
}

const KEEP_LOCALE_RE = /^(en|zh)([._-].*)?\.json$/i

function copyTreeFiltered(srcRoot, dstRoot, shouldSkip) {
  mkdirSync(dstRoot, { recursive: true })
  for (const ent of readdirSync(srcRoot, { withFileTypes: true })) {
    const srcPath = join(srcRoot, ent.name)
    const dstPath = join(dstRoot, ent.name)
    if (shouldSkip(srcPath, ent.name, ent.isDirectory())) continue
    if (ent.isDirectory()) {
      copyTreeFiltered(srcPath, dstPath, shouldSkip)
    } else {
      copyFileSync(srcPath, dstPath)
    }
  }
}

function copyStrippedOnlyOfficeTree() {
  log('copying stripped 3-in-1 ONLYOFFICE Desktop (EN + ZH) tree')

  // 1. sdkjs/common (drop static fonts_thumbnail* sprites, x2t.wasm.br, and stale AllFonts.js)
  copyTreeFiltered(join(pubDir, 'sdkjs', 'common'), join(distDir, 'sdkjs', 'common'), (_src, name, isDir) => {
    if (!isDir && name.startsWith('fonts_thumbnail')) return true
    if (!isDir && name === 'x2t.wasm.br') return true
    if (!isDir && name === 'AllFonts.js') return true
    return false
  })

  // Write minimal AllFonts.js stub (at runtime, Byndery's Rust office_server.rs
  // transparently intercepts `office-onlyoffice/sdkjs/common/AllFonts.js` and
  // serves the live local OS font catalog from `fontdb`).
  writeFileSync(
    join(distDir, 'sdkjs', 'common', 'AllFonts.js'),
    [
      'window["__all_fonts_js_version__"] = 2;',
      'window["__fonts_files"] = [];',
      'window["__fonts_infos"] = [];',
      'window["__fonts_ranges"] = [];',
      'window["g_fonts_selection_bin"] = "";',
      '',
    ].join('\n'),
    'utf8'
  )

  // 2. Decompress x2t.wasm.br -> x2t.wasm for zero-overhead application/wasm streaming
  const brPath = join(pubDir, 'sdkjs', 'common', 'wasm', 'x2t', 'x2t.wasm.br')
  const wasmOutPath = join(distDir, 'sdkjs', 'common', 'wasm', 'x2t', 'x2t.wasm')
  const wasmBytes = brotliDecompressSync(readFileSync(brPath))
  if (
    wasmBytes.length < 4 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d
  ) {
    throw new Error('Decompressed x2t.wasm failed WebAssembly magic header check (\\0asm)')
  }
  writeFileSync(wasmOutPath, wasmBytes)
  log(`decompressed x2t.wasm.br -> x2t.wasm (${(wasmBytes.length / 2 ** 20).toFixed(2)} MiB)`)

  // Patch x2t_helper.js & x2t.worker.js to load plain `x2t.wasm` and accept all 18 OOXML/ODF/RTF extensions.
  const helperPath = join(distDir, 'sdkjs', 'common', 'wasm', 'x2t', 'x2t_helper.js')
  let helperJs = readFileSync(helperPath, 'utf8').replace(/\r\n/g, '\n')
  if (!helperJs.includes('x2t.wasm.br')) {
    throw new Error('Expected x2t.wasm.br reference in x2t_helper.js')
  }
  helperJs = helperJs.replace(/x2t\.wasm\.br/g, 'x2t.wasm')
  const mapTarget = `        this.DOCUMENT_TYPE_MAP = {\n            docx: 'word',`
  if (!helperJs.includes(mapTarget)) {
    throw new Error('Expected DOCUMENT_TYPE_MAP anchor in x2t_helper.js')
  }
  helperJs = helperJs.replace(
    mapTarget,
    `        this.DOCUMENT_TYPE_MAP = {\n            docx: 'word',\n            docm: 'word',\n            dotx: 'word',\n            dotm: 'word',\n            xlsm: 'cell',\n            xlsb: 'cell',\n            xltx: 'cell',\n            xltm: 'cell',\n            pptm: 'slide',\n            ppsx: 'slide',\n            potx: 'slide',\n            potm: 'slide',`
  )
  writeFileSync(helperPath, helperJs, 'utf8')

  const workerPath = join(distDir, 'sdkjs', 'common', 'wasm', 'x2t', 'x2t.worker.js')
  let workerJs = readFileSync(workerPath, 'utf8')
  if (!workerJs.includes('x2t.wasm.br')) {
    throw new Error('Expected x2t.wasm.br reference in x2t.worker.js')
  }
  workerJs = workerJs.replace(/x2t\.wasm\.br/g, 'x2t.wasm')
  writeFileSync(workerPath, workerJs, 'utf8')

  // 3. sdkjs/word, sdkjs/cell, sdkjs/slide (intact)
  for (const engine of ['word', 'cell', 'slide']) {
    cpSync(join(pubDir, 'sdkjs', engine), join(distDir, 'sdkjs', engine), { recursive: true })
  }

  // 4. web-apps/apps/api & web-apps/apps/common
  cpSync(join(pubDir, 'web-apps', 'apps', 'api'), join(distDir, 'web-apps', 'apps', 'api'), { recursive: true })
  cpSync(join(pubDir, 'web-apps', 'apps', 'common'), join(distDir, 'web-apps', 'apps', 'common'), {
    recursive: true,
  })

  // 5. web-apps/apps/{documenteditor,spreadsheeteditor,presentationeditor}/main
  //    Filter out non-EN/ZH locale & formula-lang JSON files and any help folders.
  for (const app of ['documenteditor', 'spreadsheeteditor', 'presentationeditor']) {
    const srcApp = join(pubDir, 'web-apps', 'apps', app, 'main')
    const dstApp = join(distDir, 'web-apps', 'apps', app, 'main')
    copyTreeFiltered(srcApp, dstApp, (fullPath, name, isDir) => {
      if (isDir && name === 'help') return true
      const norm = fullPath.replace(/\\/g, '/')
      if (!isDir && (norm.includes('/locale/') || norm.includes('/formula-lang/'))) {
        return !KEEP_LOCALE_RE.test(name)
      }
      return false
    })
  }

  // 6. web-apps/vendor (exclude Monaco 15.16 MiB)
  copyTreeFiltered(join(pubDir, 'web-apps', 'vendor'), join(distDir, 'web-apps', 'vendor'), (_src, name, isDir) => {
    return isDir && name === 'monaco'
  })
}

/**
 * Restores ONLYOFFICE's upstream branding (AGPL-3.0 Section 7) and externalizes
 * all inline `<script>` tags and `onload` stylesheet handlers across every HTML
 * file under `dist/web-apps/` so the pack executes cleanly under Byndery's
 * strict offline CSP (zero `'unsafe-inline'` scripts).
 */
function hardenWebAppsHtmlForCspAndSection7() {
  let processedHtmlCount = 0
  let extractedScriptCount = 0

  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full)
        continue
      }
      if (!ent.name.endsWith('.html') && !ent.name.endsWith('.htm')) continue

      let html = readFileSync(full, 'utf8')
      const stem = basename(full, extname(full))
      const parent = dirname(full)

      // 1. Remove ranuts/document's logo-hiding CSS so ONLYOFFICE logos stay 100% intact.
      html = html.replace(
        /\s*<!--\s*Modified 2026-09-26: neutral presentation;[^>]*-->\s*/gi,
        '\n    '
      )
      html = html.replace(
        /\s*<style\s+id=["']neutral-product-presentation["'][^>]*>[\s\S]*?<\/style>\s*/gi,
        '\n'
      )

      // 2. Replace `<link rel="stylesheet" href="..." media="print" onload="this.media='all'">`
      //    with standard eager `<link rel="stylesheet" href="...">` (no inline onload!).
      html = html.replace(
        /<link\b([^>]*?)\s+media=["']print["']\s+onload=["']this\.media=['"]all['"]["']([^>]*)>/gi,
        '<link$1$2>'
      )

      // 3. Externalize every inline `<script>...</script>` into an adjacent classic `.js` file.
      let idx = 0
      html = html.replace(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi, (_match, attrs, body) => {
        const trimmed = String(body).trim()
        // Drop empty / comment-only script tags (e.g., neutralized SW comment).
        const withoutLineComments = trimmed.replace(/^\s*\/\/.*$/gm, '').trim()
        if (!withoutLineComments) return ''
        idx++
        extractedScriptCount++
        const jsFilename = `${stem}.csp-inline-${idx}.js`
        writeFileSync(join(parent, jsFilename), `${trimmed}\n`, 'utf8')
        return `<script${attrs} src="./${jsFilename}"></script>`
      })

      writeFileSync(full, html, 'utf8')
      processedHtmlCount++
    }
  }

  walk(join(distDir, 'web-apps'))
  log(
    `processed ${processedHtmlCount} ONLYOFFICE HTML shells (restored Section 7 branding, externalized ${extractedScriptCount} inline scripts)`
  )
}

function verifyBuiltDist() {
  const required = [
    'index.html',
    'LICENSE',
    'UPSTREAM-NOTICE.txt',
    'sdkjs/common/AllFonts.js',
    'sdkjs/common/wasm/x2t/x2t.wasm',
    'sdkjs/common/wasm/x2t/x2t.js',
    'sdkjs/common/wasm/x2t/x2t_helper.js',
    'sdkjs/common/wasm/x2t/x2t.worker.js',
    'sdkjs/word/sdk-all.js',
    'sdkjs/cell/sdk-all.js',
    'sdkjs/slide/sdk-all.js',
    'web-apps/apps/api/documents/api.js',
    'web-apps/apps/documenteditor/main/index.html',
    'web-apps/apps/spreadsheeteditor/main/index.html',
    'web-apps/apps/presentationeditor/main/index.html',
  ]
  for (const rel of required) {
    const p = join(distDir, ...rel.split('/'))
    if (!existsSync(p)) {
      throw new Error(`Built dist missing required file: ${rel}`)
    }
  }

  const licenseText = readFileSync(join(distDir, 'LICENSE'), 'utf8')
  if (!licenseText.includes('GNU AFFERO GENERAL PUBLIC LICENSE')) {
    throw new Error('dist/LICENSE does not contain GNU AFFERO GENERAL PUBLIC LICENSE')
  }

  // Ensure forbidden bloated directories/files are completely absent.
  const forbiddenPaths = [
    'fonts',
    'sdkjs/pdf',
    'sdkjs/common/wasm/x2t/x2t.wasm.br',
    'web-apps/apps/pdfeditor',
    'web-apps/vendor/monaco',
    'web-apps/apps/documenteditor/mobile',
    'web-apps/apps/spreadsheeteditor/mobile',
    'web-apps/apps/presentationeditor/mobile',
  ]
  for (const rel of forbiddenPaths) {
    if (existsSync(join(distDir, ...rel.split('/')))) {
      throw new Error(`Forbidden bloated path leaked into dist: ${rel}`)
    }
  }

  // Verify ZERO inline scripts, ZERO inline on*= handlers, ZERO neutral-product-presentation across ALL HTML files!
  let htmlChecked = 0
  const checkHtmlWalk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        checkHtmlWalk(full)
        continue
      }
      if (ent.name.startsWith('fonts_thumbnail')) {
        throw new Error(`Stale static font thumbnail sprite leaked into dist: ${full}`)
      }
      if (!ent.name.endsWith('.html') && !ent.name.endsWith('.htm')) continue
      htmlChecked++
      const html = readFileSync(full, 'utf8')
      const inlineScripts = html.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi) || []
      if (inlineScripts.length > 0) {
        throw new Error(`Found ${inlineScripts.length} inline <script> block(s) in ${full}`)
      }
      const inlineHandlers = html.match(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*')/gi) || []
      if (inlineHandlers.length > 0) {
        throw new Error(`Found inline event handler(s) ${inlineHandlers.join(', ')} in ${full}`)
      }
      if (html.includes('neutral-product-presentation')) {
        throw new Error(`Logo-hiding style leaked into ${full}`)
      }
    }
  }
  checkHtmlWalk(distDir)

  // Verify zero external CDN URLs in our compiled bridge bundle.
  const assetsDir = join(distDir, 'assets')
  if (existsSync(assetsDir)) {
    const forbiddenUrls = ['fonts.googleapis.com', 'fonts.gstatic.com', 'edit.chaxus.com', 'cdn.jsdelivr.net']
    for (const f of readdirSync(assetsDir)) {
      if (!f.endsWith('.js') && !f.endsWith('.css')) continue
      const content = readFileSync(join(assetsDir, f), 'utf8')
      for (const needle of forbiddenUrls) {
        if (content.includes(needle)) {
          throw new Error(`Forbidden external URL "${needle}" leaked into dist/assets/${f}`)
        }
      }
    }
  }

  log(`verified ${htmlChecked} HTML files (0 inline scripts, 0 inline handlers, Section 7 branding intact), AGPL LICENSE, and plain x2t.wasm`)
}

function measureDir(dir) {
  let bytes = 0
  let files = 0
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      const sub = measureDir(p)
      bytes += sub.bytes
      files += sub.files
    } else {
      bytes += statSync(p).size
      files++
    }
  }
  return { bytes, files }
}

ensureUpstreamCheckout()
rmSync(distDir, { recursive: true, force: true })
mkdirSync(distDir, { recursive: true })

buildOverlayWithVite()
copyStrippedOnlyOfficeTree()
hardenWebAppsHtmlForCspAndSection7()

copyFileSync(join(srcDir, 'LICENSE'), join(distDir, 'LICENSE'))
copyFileSync(join(packDir, 'UPSTREAM-NOTICE.txt'), join(distDir, 'UPSTREAM-NOTICE.txt'))

verifyBuiltDist()
const stats = measureDir(distDir)
log(`output ready at ${distDir} (${stats.files} files, ${(stats.bytes / 2 ** 20).toFixed(2)} MiB uncompressed)`)
