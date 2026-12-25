// Builds distributable optional pack archives (`msys2-zsh`, `zsh-powerlevel10k`,
// `office-univer-sheets`, `office-umo-editor`, `office-pptist`, `office-onlyoffice`),
// writes `.sha256` sidecars, and generates `dist/packs/catalog.json` for GitHub
// Releases hosting. Never writes into `vendor/` so core app installers stay tiny.
//
//   node scripts/build-packs.mjs [--pack all|msys2-zsh|zsh-powerlevel10k|office-all|office-univer-sheets|office-umo-editor|office-pptist|office-onlyoffice]
//                                [--mirror official|tuna|ustc]
//                                [--release-tag packs-v1]
//                                [--version <ver>]
//                                [--catalog-only]
//                                [--force]

import { createHash } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

const REPO = 'thd2020/byndery'

// Pinned MSYS2 base archive (signature verified against MSYS2's release key
// 0EBF 782C 5D53 F7E5 FB02 A667 46BD 761F 7A49 B0EC).
const MSYS2 = {
  version: '2026.09.27',
  file: 'msys2-base-x86_64-20260927.tar.xz',
  sha256: 'ea2f31a0b6ade63914ce441ffb022f0f6aa96982bfefa2326460a26d5fb01322'
}

const P10K_VERSION = '1.0.0'
const OFFICE_PACK_VERSION = '1.0.0'

const OFFICE_PACKS = [
  {
    id: 'office-univer-sheets',
    name: 'Univer Sheets',
    version: OFFICE_PACK_VERSION,
    summary: 'Full-featured offline Excel spreadsheet editor powered by Univer Sheets.',
    description:
      'Installs the Apache-2.0 Univer Sheets web editor into Byndery local app data for offline .xlsx, .xlsm, .xlsb, .xls, and .ods editing with formulas, formatting, filters, data validation, and conditional formatting.',
    license: 'Apache-2.0',
    homepage: 'https://univer.ai/',
    editorEngine: {
      id: 'univer-sheets',
      name: 'Univer Sheets',
      family: 'workbook',
      extensions: ['xlsx', 'xlsm', 'xlsb', 'xls', 'ods'],
      entryHtml: 'index.html'
    },
    healthCheck: ['index.html', 'LICENSE'],
    buildKind: 'npm'
  },
  {
    id: 'office-umo-editor',
    name: 'Umo Editor',
    version: OFFICE_PACK_VERSION,
    summary: 'Full-featured offline paginated Word document editor powered by Umo Editor.',
    description:
      'Installs the MIT-licensed Umo Editor web bundle into Byndery local app data for offline .docx, .docm, .dotx, .dotm, .doc, .odt, and .rtf editing with print pagination, tables, diagrams, math, and Markdown/PDF export.',
    license: 'MIT',
    homepage: 'https://editor.umodoc.com/',
    editorEngine: {
      id: 'umo-editor',
      name: 'Umo Editor',
      family: 'document',
      extensions: ['docx', 'docm', 'dotx', 'dotm', 'doc', 'odt', 'rtf'],
      entryHtml: 'index.html'
    },
    healthCheck: ['index.html', 'LICENSE'],
    buildKind: 'npm'
  },
  {
    id: 'office-pptist',
    name: 'PPTist',
    version: OFFICE_PACK_VERSION,
    summary: 'Full-featured offline PowerPoint slide editor & presenter powered by PPTist.',
    description:
      'Installs the optional AGPL-3.0-only PPTist presentation editor into Byndery local app data for offline .pptx, .pptm, .ppsx, .potx, .ppt, and .odp slide editing, charts, shapes, speaker notes, and fullscreen presenter mode.',
    license: 'AGPL-3.0-only',
    homepage: 'https://github.com/pipipi-pikachu/PPTist',
    editorEngine: {
      id: 'pptist',
      name: 'PPTist',
      family: 'presentation',
      extensions: ['pptx', 'pptm', 'ppsx', 'potx', 'ppt', 'odp'],
      entryHtml: 'index.html',
      licenseNotice:
        'PPTist is licensed under GNU AGPL-3.0-only. It installs as an optional standalone web extension in your local data directory; full license text and upstream source notice are included inside the pack.'
    },
    healthCheck: ['index.html', 'LICENSE'],
    buildKind: 'script'
  },
  {
    id: 'office-onlyoffice',
    name: 'ONLYOFFICE Suite',
    version: OFFICE_PACK_VERSION,
    summary:
      'Full-fidelity 3-in-1 MS Office suite (Word, Excel, PowerPoint, ODF, RTF) powered by unmodified ONLYOFFICE Web Editors + local x2t-wasm.',
    description:
      "Installs the unmodified offline ONLYOFFICE 3-in-1 editor suite into Byndery's local data directory. Handles massive multi-section Word documents, complex tables, Track Changes, Excel charts/formulas, PowerPoint decks, and local system fonts with lossless OOXML round-trip.",
    license: 'AGPL-3.0-only',
    homepage: 'https://www.onlyoffice.com/',
    editorEngine: {
      id: 'onlyoffice',
      name: 'ONLYOFFICE Suite',
      family: 'suite',
      extensions: [
        'docx',
        'docm',
        'dotx',
        'dotm',
        'doc',
        'odt',
        'rtf',
        'xlsx',
        'xlsm',
        'xlsb',
        'xls',
        'ods',
        'pptx',
        'pptm',
        'ppsx',
        'potx',
        'ppt',
        'odp'
      ],
      entryHtml: 'index.html',
      licenseNotice:
        'ONLYOFFICE Desktop/Web Editors are licensed under GNU AGPL-3.0-only with Section 7 additional terms (preserving ONLYOFFICE branding and notices). It installs as an optional unmodified standalone web extension in your local data directory; full license text and upstream source notice are included inside the pack.'
    },
    healthCheck: ['index.html', 'LICENSE'],
    buildKind: 'script'
  }
]

const MIRRORS = {
  official: { distrib: 'https://repo.msys2.org/distrib/x86_64/', repo: 'https://repo.msys2.org/' },
  tuna: { distrib: 'https://mirrors.tuna.tsinghua.edu.cn/msys2/distrib/x86_64/', repo: 'https://mirrors.tuna.tsinghua.edu.cn/msys2/' },
  ustc: { distrib: 'https://mirrors.ustc.edu.cn/msys2/distrib/x86_64/', repo: 'https://mirrors.ustc.edu.cn/msys2/' }
}

const P10K_REPOS = [
  'https://github.com/romkatv/powerlevel10k.git',
  'https://gitee.com/romkatv/powerlevel10k.git'
]

const MSYS_PACKAGES = ['zsh', 'git', 'zstd']

const ZSH_PLUGINS = [
  ['zsh-autosuggestions', 'https://github.com/zsh-users/zsh-autosuggestions.git'],
  ['zsh-syntax-highlighting', 'https://github.com/zsh-users/zsh-syntax-highlighting.git'],
  ['zsh-completions', 'https://github.com/zsh-users/zsh-completions.git'],
  ['zsh-history-substring-search', 'https://github.com/zsh-users/zsh-history-substring-search.git']
]

const OMZ_GIT = [
  ['lib/git.zsh', 'git-lib.zsh'],
  ['plugins/git/git.plugin.zsh', 'git.plugin.zsh'],
  ['LICENSE.txt', 'LICENSE']
]

const PRUNE_DOCS = [
  'usr/share/locale',
  'usr/share/man',
  'usr/share/doc',
  'usr/share/info',
  'usr/share/gtk-doc',
  'ucrt64/share/locale',
  'ucrt64/share/man',
  'ucrt64/share/doc',
  'ucrt64/share/info'
]

// Shallow clones with symlinks materialized as regular files so archives extract
// cleanly on Windows without requiring Developer Mode or elevation.
const CLONE = ['-c', 'core.symlinks=false', 'clone', '--depth', '1']

const args = process.argv.slice(2)
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def
}
const packSelection = opt('pack', 'all')
const mirrorKey = opt('mirror', process.env.BYNDERY_MSYS2_MIRROR || 'official')
const mirror = MIRRORS[mirrorKey] ?? MIRRORS.official
const releaseTag = opt('release-tag', 'packs-v1')
const overrideVersion = opt('version', '')
const catalogOnly = args.includes('--catalog-only')
const force = args.includes('--force')

const root = resolve(import.meta.dirname, '..')
const workDir = join(root, 'build', 'packs-work')
const cacheDir = join(workDir, '.cache')
const outDir = join(root, 'dist', 'packs')
mkdirSync(cacheDir, { recursive: true })
mkdirSync(outDir, { recursive: true })

const log = (msg) => console.log(`[build-packs] ${msg}`)

async function download(url, dest) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${res.status} ${url}`)
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
}

async function sha256File(file) {
  return await new Promise((resolveHash, reject) => {
    const hash = createHash('sha256')
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolveHash(hash.digest('hex')))
  })
}

async function writeChecksumSidecar(archivePath) {
  const digest = await sha256File(archivePath)
  const filename = archivePath.slice(outDir.length + 1)
  writeFileSync(`${archivePath}.sha256`, `${digest}  ${filename}\n`)
  return { filename, sha256: digest, size: statSync(archivePath).size }
}

function mirrorUrls(filename) {
  const globalUrl = `https://github.com/${REPO}/releases/download/${releaseTag}/${filename}`
  return {
    global: globalUrl,
    china: `https://ghfast.top/${globalUrl}`
  }
}

function hasCommand(cmd) {
  const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore' })
  return !probe.error && probe.status === 0
}

function findZstdBinary() {
  if (hasCommand('zstd')) return 'zstd'
  if (process.platform === 'win32') {
    const candidates = [
      join(process.env.ProgramFiles || '', 'Git', 'usr', 'bin', 'zstd.exe'),
      join(process.env['ProgramFiles(x86)'] || '', 'Git', 'usr', 'bin', 'zstd.exe'),
      'C:\\msys64\\usr\\bin\\zstd.exe',
      'C:\\msys64\\ucrt64\\bin\\zstd.exe',
      join(process.env.LOCALAPPDATA || '', 'anaconda3', 'Library', 'bin', 'zstd.exe'),
      join(process.env.USERPROFILE || '', 'scoop', 'shims', 'zstd.exe')
    ]
    for (const c of candidates) {
      if (c && existsSync(c)) return c
    }
  }
  return null
}

function findTarCommand() {
  if (process.platform === 'win32') {
    const gnu = gnuTar()
    if (gnu) {
      return {
        cmd: gnu.tar,
        args: ['--format=gnu', '-cf', '-', '.'],
        env: { ...process.env, PATH: gnu.path.join(';') + ';' + (process.env.PATH || '') }
      }
    }
    return { cmd: 'tar.exe', args: ['-cf', '-', '.'], env: process.env }
  }
  return { cmd: 'tar', args: ['-cf', '-', '.'], env: process.env }
}

async function packTarZst(sourceDir, outFile, { msysBash } = {}) {
  rmSync(outFile, { force: true })
  if (msysBash) {
    const src = sourceDir.replace(/\\/g, '/')
    const dst = outFile.replace(/\\/g, '/')
    msysBash(`cd "$(cygpath -u '${src}')" && tar --format=gnu -cf - . | zstd -19 -T0 -q -o "$(cygpath -u '${dst}')"`)
    return
  }

  const zstdBin = findZstdBinary()
  if (!zstdBin) {
    throw new Error('zstd is required on PATH (or in Git/MSYS2/conda) to build .tar.zst pack archives')
  }

  const tarSpec = findTarCommand()
  await new Promise((resolvePack, rejectPack) => {
    const tarProc = spawn(tarSpec.cmd, tarSpec.args, {
      cwd: sourceDir,
      env: tarSpec.env,
      stdio: ['ignore', 'pipe', 'inherit']
    })
    const zstdProc = spawn(zstdBin, ['-19', '-T0', '-q', '-o', outFile], {
      stdio: ['pipe', 'inherit', 'inherit']
    })

    let settled = false
    let tarExit = null
    let zstdExit = null

    const fail = (err) => {
      if (settled) return
      settled = true
      tarProc.kill()
      zstdProc.kill()
      rejectPack(err)
    }

    const maybeFinish = () => {
      if (settled || tarExit === null || zstdExit === null) return
      settled = true
      if (tarExit !== 0) {
        rejectPack(new Error(`tar exited with code ${tarExit} while packing ${outFile}`))
      } else if (zstdExit !== 0) {
        rejectPack(new Error(`zstd exited with code ${zstdExit} while packing ${outFile}`))
      } else {
        resolvePack()
      }
    }

    tarProc.on('error', fail)
    zstdProc.on('error', fail)
    zstdProc.stdin.on('error', (err) => {
      if (err.code !== 'EPIPE') fail(err)
    })

    tarProc.stdout.pipe(zstdProc.stdin)
    tarProc.on('close', (code) => {
      tarExit = code ?? 1
      maybeFinish()
    })
    zstdProc.on('close', (code) => {
      zstdExit = code ?? 1
      maybeFinish()
    })
  })
}

// ---------------------------------------------------------------------------
// Pack 1: msys2-zsh (Windows x64)
// ---------------------------------------------------------------------------

function gnuTar() {
  for (const dir of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
    const tar = join(dir, 'Git', 'usr', 'bin', 'tar.exe')
    if (existsSync(tar)) {
      return { tar, path: [join(dir, 'Git', 'mingw64', 'bin'), join(dir, 'Git', 'usr', 'bin')] }
    }
  }
  return null
}

async function fetchMsysBaseArchive() {
  const dest = join(cacheDir, MSYS2.file)
  if (existsSync(dest) && (await sha256File(dest)) === MSYS2.sha256) return dest
  for (const m of [mirror, MIRRORS.official]) {
    log(`downloading ${MSYS2.file} from ${new URL(m.distrib).host}`)
    try {
      await download(m.distrib + MSYS2.file, dest)
      if ((await sha256File(dest)) === MSYS2.sha256) return dest
      log('checksum mismatch, trying the next mirror')
    } catch (e) {
      log(`download failed: ${e.message}`)
    }
  }
  rmSync(dest, { force: true })
  throw new Error('could not download a verified MSYS2 base archive')
}

async function buildMsys2Pack() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    if (packSelection === 'msys2-zsh') {
      throw new Error('msys2-zsh pack must be built on Windows x64')
    }
    log('skipping msys2-zsh pack (requires Windows x64)')
    return null
  }

  const version = overrideVersion || MSYS2.version
  const archiveName = `byndery-msys2-zsh-${version}-windows-x64.tar.zst`
  const outFile = join(outDir, archiveName)
  if (existsSync(outFile) && !force) {
    log(`reusing existing ${archiveName}`)
    return await writeChecksumSidecar(outFile)
  }

  const stageParent = join(workDir, 'msys2-zsh')
  const msys = join(stageParent, 'msys64')
  mkdirSync(stageParent, { recursive: true })

  const baseArchive = await fetchMsysBaseArchive()
  if (!existsSync(join(msys, 'usr', 'bin', 'bash.exe')) || force) {
    rmSync(msys, { recursive: true, force: true })
    log('unpacking MSYS2 base archive')
    const gnu = gnuTar()
    if (gnu) {
      const env = { ...process.env, PATH: gnu.path.join(';') + ';' + process.env.PATH }
      execFileSync(gnu.tar, ['--force-local', '-xJf', baseArchive.replace(/\\/g, '/'), '-C', stageParent.replace(/\\/g, '/')], {
        env,
        stdio: 'inherit'
      })
    } else {
      execFileSync('tar.exe', ['-xf', baseArchive, '-C', stageParent], { stdio: 'inherit' })
    }
  }

  // Configure home directory and /tmp mount.
  const nss = join(msys, 'etc', 'nsswitch.conf')
  const nssText = readFileSync(nss, 'utf8')
  if (!/^db_home:\s*windows/m.test(nssText)) {
    writeFileSync(nss, nssText.replace(/^db_home:.*$/m, 'db_home: windows'))
  }
  const fstab = join(msys, 'etc', 'fstab')
  const fstabText = readFileSync(fstab, 'utf8')
  if (!/^\s*none\s+\/tmp\s+usertemp/m.test(fstabText)) {
    writeFileSync(fstab, fstabText.trimEnd() + '\nnone /tmp usertemp binary,posix=0 0 0\n')
  }
  if (mirror !== MIRRORS.official) {
    const dir = join(msys, 'etc', 'pacman.d')
    for (const f of readdirSync(dir).filter((f) => f.startsWith('mirrorlist.'))) {
      const p = join(dir, f)
      const body = readFileSync(p, 'utf8')
      const sub = f === 'mirrorlist.msys' ? 'msys/$arch/' : `mingw/${f.slice('mirrorlist.'.length)}/`
      const line = `Server = ${mirror.repo}${sub}`
      if (!body.includes(line)) writeFileSync(p, `${line}\n${body}`)
    }
  }

  const msysBash = (script, { allowFail = false } = {}) => {
    const r = spawnSync(join(msys, 'usr', 'bin', 'bash.exe'), ['-lc', script], {
      env: { ...process.env, MSYSTEM: 'MSYS', CHERE_INVOKING: '1', MSYS2_PATH_TYPE: 'minimal' },
      cwd: msys,
      stdio: 'inherit'
    })
    if (r.status !== 0 && !allowFail) throw new Error(`bash failed (${r.status}): ${script}`)
    return r.status
  }

  const havePkgs = MSYS_PACKAGES.every((p) => existsSync(join(msys, 'usr', 'bin', `${p}.exe`)))
  if (!havePkgs || force) {
    log('initializing pacman keyring and installing zsh + git + zstd')
    msysBash('true')
    msysBash('pacman -Syuu --noconfirm --disable-download-timeout', { allowFail: true })
    msysBash('pacman -Syuu --noconfirm --disable-download-timeout')
    msysBash(`pacman -S --needed --noconfirm --disable-download-timeout ${MSYS_PACKAGES.join(' ')}`)
    msysBash('pacman -Scc --noconfirm', { allowFail: true })
  }

  // Record base package manifest inside the pack root so Repair knows which
  // packages the user added later.
  const qi = spawnSync(join(msys, 'usr', 'bin', 'bash.exe'), ['-lc', 'pacman -Qi'], {
    env: { ...process.env, MSYSTEM: 'MSYS', CHERE_INVOKING: '1' },
    encoding: 'utf8'
  })
  const rows = []
  let pkgName = ''
  let pkgVer = ''
  for (const line of qi.stdout.split(/\r?\n/)) {
    const [k, ...rest] = line.split(':')
    const v = rest.join(':').trim()
    if (k.trim() === 'Name') pkgName = v
    else if (k.trim() === 'Version') pkgVer = v
    else if (k.trim() === 'Licenses') rows.push(`${pkgName}\t${pkgVer}\t${v.replace(/^spdx:/, '')}`)
  }
  const pkgHeader = [
    `# Packages in byndery's msys2-zsh pack, built from ${MSYS2.file}.`,
    '# Sources for every package and version: https://repo.msys2.org/msys/sources/',
    '# name\tversion\tlicence'
  ]
  writeFileSync(join(msys, 'msys2-packages.txt'), [...pkgHeader, ...rows, ''].join('\n'))
  log(`recorded ${rows.length} base MSYS2 packages`)

  // Drop redundant git-*.exe copies (keep upload-pack, receive-pack, upload-archive).
  const keepGit = new Set(['git-upload-pack.exe', 'git-receive-pack.exe', 'git-upload-archive.exe'])
  const gitRef = join(msys, 'usr', 'bin', 'git.exe')
  if (existsSync(gitRef)) {
    const refSize = statSync(gitRef).size
    const refHash = await sha256File(gitRef)
    let dropped = 0
    for (const dir of [join(msys, 'usr', 'bin'), join(msys, 'usr', 'lib', 'git-core')]) {
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir)) {
        if (!/^git-.+\.exe$/i.test(f) || keepGit.has(f.toLowerCase())) continue
        const p = join(dir, f)
        if (statSync(p).size !== refSize || (await sha256File(p)) !== refHash) continue
        rmSync(p)
        dropped++
      }
    }
    log(`removed ${dropped} duplicate git-*.exe binaries`)
  }

  // Prune translations, man pages and docs, and instruct pacman to skip them going forward.
  for (const rel of PRUNE_DOCS) rmSync(join(msys, ...rel.split('/')), { recursive: true, force: true })
  const pacmanConf = join(msys, 'etc', 'pacman.conf')
  const confText = readFileSync(pacmanConf, 'utf8')
  if (!confText.includes('# byndery: NoExtract')) {
    const rule = `# byndery: NoExtract\nNoExtract = ${PRUNE_DOCS.map((d) => `${d}/*`).join(' ')}\n`
    writeFileSync(pacmanConf, confText.replace(/^\[options\]\r?\n/m, (m) => m + rule))
  }

  log(`packing ${archiveName}`)
  await packTarZst(msys, outFile, { msysBash })
  const meta = await writeChecksumSidecar(outFile)
  log(`built ${meta.filename} (${(meta.size / 2 ** 20).toFixed(1)} MiB, sha256=${meta.sha256.slice(0, 12)}...)`)
  return meta
}

// ---------------------------------------------------------------------------
// Pack 2: zsh-powerlevel10k (cross-platform: any)
// ---------------------------------------------------------------------------

async function buildZshP10kPack() {
  const version = overrideVersion || P10K_VERSION
  const archiveName = `byndery-zsh-powerlevel10k-${version}-any.tar.zst`
  const outFile = join(outDir, archiveName)
  if (existsSync(outFile) && !force) {
    log(`reusing existing ${archiveName}`)
    return await writeChecksumSidecar(outFile)
  }

  const stage = join(workDir, 'zsh-powerlevel10k')
  const p10kDir = join(stage, 'powerlevel10k')
  const gitstatusDir = join(stage, 'gitstatus')
  const pluginsDir = join(stage, 'zsh-plugins')
  mkdirSync(stage, { recursive: true })

  if (!existsSync(join(p10kDir, 'powerlevel10k.zsh-theme')) || force) {
    rmSync(p10kDir, { recursive: true, force: true })
    let ok = false
    for (const url of P10K_REPOS) {
      log(`cloning ${url}`)
      const r = spawnSync('git', CLONE.concat(url, p10kDir), { stdio: 'inherit' })
      if (r.status === 0) {
        rmSync(join(p10kDir, '.git'), { recursive: true, force: true })
        ok = true
        break
      }
    }
    if (!ok) throw new Error('could not clone Powerlevel10k')
  }

  mkdirSync(gitstatusDir, { recursive: true })
  const hasGitstatus = readdirSync(gitstatusDir).some((f) => f.startsWith('gitstatusd'))
  if (!hasGitstatus || force) {
    const installScript = join(p10kDir, 'gitstatus', 'install')
    if (existsSync(installScript) && process.platform !== 'win32') {
      log('fetching gitstatusd for host platform')
      const r = spawnSync('sh', [installScript, '-f'], {
        env: { ...process.env, GITSTATUS_CACHE_DIR: gitstatusDir },
        stdio: 'inherit'
      })
      if (r.status !== 0) log('warning: gitstatusd fetch failed; powerlevel10k will fetch on demand if needed')
    }
  }

  mkdirSync(pluginsDir, { recursive: true })
  for (const [name, url] of ZSH_PLUGINS) {
    const dest = join(pluginsDir, name)
    if (existsSync(dest) && !force) continue
    rmSync(dest, { recursive: true, force: true })
    log(`cloning ${name}`)
    const r = spawnSync('git', CLONE.concat(url, dest), { stdio: 'inherit' })
    if (r.status !== 0) throw new Error(`could not clone ${name}`)
    rmSync(join(dest, '.git'), { recursive: true, force: true })
  }

  const omzDir = join(pluginsDir, 'ohmyzsh-git')
  if (!existsSync(omzDir) || force) {
    mkdirSync(omzDir, { recursive: true })
    for (const [src, out] of OMZ_GIT) {
      log(`fetching Oh My Zsh ${src}`)
      await download(`https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/${src}`, join(omzDir, out))
    }
  }

  log(`packing ${archiveName}`)
  await packTarZst(stage, outFile)
  const meta = await writeChecksumSidecar(outFile)
  log(`built ${meta.filename} (${(meta.size / 2 ** 20).toFixed(1)} MiB, sha256=${meta.sha256.slice(0, 12)}...)`)
  return meta
}

// ---------------------------------------------------------------------------
// Packs 3-5: Optional Office Editor Extensions (cross-platform: any)
// ---------------------------------------------------------------------------

function runSubprocess(cmd, cmdArgs, cwd) {
  const res = spawnSync(cmd, cmdArgs, { cwd, stdio: 'inherit' })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${cmdArgs.join(' ')}`)
  }
}

function runNpmIn(cwd, cmdArgs) {
  if (process.platform === 'win32') {
    runSubprocess('cmd.exe', ['/d', '/s', '/c', 'npm', ...cmdArgs], cwd)
  } else {
    runSubprocess('npm', cmdArgs, cwd)
  }
}

async function buildOfficePack(spec) {
  const version = overrideVersion || spec.version
  const archiveName = `byndery-${spec.id}-${version}-any.tar.zst`
  const outFile = join(outDir, archiveName)

  const packDir = join(root, 'packs', spec.id)
  if (!existsSync(packDir)) {
    throw new Error(`Office pack workspace not found: ${packDir}`)
  }

  if (spec.buildKind === 'script') {
    const scriptPath = join(packDir, 'build.mjs')
    log(`running ${spec.id}/build.mjs`)
    runSubprocess(process.execPath, [scriptPath, ...(force ? ['--force'] : [])], root)
  } else {
    const hasLock = existsSync(join(packDir, 'package-lock.json'))
    if (!existsSync(join(packDir, 'node_modules')) || force) {
      log(`installing dependencies for ${spec.id}`)
      runNpmIn(packDir, [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund'])
    }
    log(`building ${spec.id}`)
    runNpmIn(packDir, ['run', 'build'])
  }

  const distDir = join(packDir, 'dist')
  for (const required of spec.healthCheck) {
    const reqPath = join(distDir, required)
    if (!existsSync(reqPath)) {
      throw new Error(`${spec.id} build output missing required health-check file: ${reqPath}`)
    }
  }

  log(`packing ${archiveName}`)
  await packTarZst(distDir, outFile)
  const meta = await writeChecksumSidecar(outFile)
  log(`built ${meta.filename} (${(meta.size / 2 ** 20).toFixed(2)} MiB, sha256=${meta.sha256.slice(0, 12)}...)`)
  return meta
}

// ---------------------------------------------------------------------------
// Catalog generation (dist/packs/catalog.json)
// ---------------------------------------------------------------------------

async function buildCatalog() {
  const files = readdirSync(outDir).filter((f) => f.endsWith('.tar.zst')).sort()
  const manifests = []

  const msysArchive = files.find((f) => f.startsWith('byndery-msys2-zsh-'))
  if (msysArchive) {
    const full = join(outDir, msysArchive)
    const meta = await writeChecksumSidecar(full)
    const match = msysArchive.match(/^byndery-msys2-zsh-(.+)-windows-x64\.tar\.zst$/)
    const version = match ? match[1] : MSYS2.version
    manifests.push({
      id: 'msys2-zsh',
      name: 'MSYS2 + Zsh + Git',
      version,
      kind: 'shell-env',
      summary: 'Complete MSYS2 UCRT64 shell environment with zsh, git, and pacman on Windows.',
      description: 'Installs an isolated MSYS2 UCRT64 tree with zsh, git, zstd, and pacman inside Byndery local app data. Repair restores base files while preserving packages you installed with pacman.',
      license: 'GPL-3.0-or-later / MIT / BSD',
      homepage: 'https://www.msys2.org/',
      official: true,
      platforms: {
        'windows-x64': {
          artifacts: [
            {
              filename: meta.filename,
              urls: mirrorUrls(meta.filename),
              sha256: meta.sha256,
              size: meta.size,
              format: 'tar.zst'
            }
          ],
          postInstallSteps: ['msys2_configure']
        }
      },
      provides: {
        profiles: ['zsh']
      },
      healthCheck: [
        'usr/bin/msys-2.0.dll',
        'usr/bin/zsh.exe',
        'usr/bin/bash.exe',
        'usr/bin/git.exe',
        'usr/bin/pacman.exe',
        'etc/fstab',
        'etc/nsswitch.conf'
      ]
    })
  }

  const p10kArchive = files.find((f) => f.startsWith('byndery-zsh-powerlevel10k-'))
  if (p10kArchive) {
    const full = join(outDir, p10kArchive)
    const meta = await writeChecksumSidecar(full)
    const match = p10kArchive.match(/^byndery-zsh-powerlevel10k-(.+)-any\.tar\.zst$/)
    const version = match ? match[1] : P10K_VERSION
    manifests.push({
      id: 'zsh-powerlevel10k',
      name: 'Powerlevel10k + Zsh Plugins',
      version,
      kind: 'prompt',
      summary: 'Powerlevel10k prompt, gitstatusd, autosuggestions, syntax highlighting, completions, and git aliases.',
      description: 'Adds Powerlevel10k with pre-bundled gitstatusd, zsh-autosuggestions, zsh-syntax-highlighting, zsh-completions, zsh-history-substring-search, and Oh My Zsh git aliases.',
      license: 'MIT / BSD-3-Clause',
      homepage: 'https://github.com/romkatv/powerlevel10k',
      official: true,
      platforms: {
        any: {
          artifacts: [
            {
              filename: meta.filename,
              urls: mirrorUrls(meta.filename),
              sha256: meta.sha256,
              size: meta.size,
              format: 'tar.zst'
            }
          ]
        }
      },
      provides: {
        prompt: 'p10k',
        zshPlugins: true
      },
      healthCheck: [
        'powerlevel10k/powerlevel10k.zsh-theme',
        'zsh-plugins/zsh-autosuggestions/zsh-autosuggestions.zsh',
        'zsh-plugins/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh'
      ]
    })
  }

  for (const spec of OFFICE_PACKS) {
    const prefix = `byndery-${spec.id}-`
    const archive = files.find((f) => f.startsWith(prefix))
    if (!archive) continue
    const full = join(outDir, archive)
    const meta = await writeChecksumSidecar(full)
    const re = new RegExp(`^byndery-${spec.id}-(.+)-any\\.tar\\.zst$`)
    const match = archive.match(re)
    const version = match ? match[1] : spec.version
    manifests.push({
      id: spec.id,
      name: spec.name,
      version,
      kind: 'office-editor',
      summary: spec.summary,
      description: spec.description,
      license: spec.license,
      homepage: spec.homepage,
      official: true,
      platforms: {
        any: {
          artifacts: [
            {
              filename: meta.filename,
              urls: mirrorUrls(meta.filename),
              sha256: meta.sha256,
              size: meta.size,
              format: 'tar.zst'
            }
          ]
        }
      },
      provides: {
        editorEngine: spec.editorEngine
      },
      healthCheck: spec.healthCheck
    })
  }

  const catalogPath = join(outDir, 'catalog.json')
  writeFileSync(catalogPath, JSON.stringify({ schemaVersion: 1, releaseTag, packs: manifests }, null, 2) + '\n')
  log(`wrote ${catalogPath} (${manifests.length} pack${manifests.length === 1 ? '' : 's'})`)
}

const selected = new Set(
  packSelection
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
)

const wants = (id, group) =>
  selected.has('all') || selected.has(id) || (group && selected.has(group))

if (!catalogOnly) {
  if (wants('msys2-zsh')) {
    await buildMsys2Pack()
  }
  if (wants('zsh-powerlevel10k')) {
    await buildZshP10kPack()
  }
  for (const spec of OFFICE_PACKS) {
    if (wants(spec.id, 'office-all')) {
      await buildOfficePack(spec)
    }
  }
}
await buildCatalog()
log('done')
