// Writes build/tauri.bundle.json, merged into src-tauri/tauri.conf.json by
// `tauri build --config`.
//
// Core installers stay lightweight: MSYS2, Powerlevel10k, zsh plugins, fonts,
// and CLI tools are optional downloadable packs built by `scripts/build-packs.mjs`
// and installed on demand via Settings > Packs.

import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const target = (process.env.BYNDERY_TARGET || '').trim()
const releaseDir = target
  ? join(root, 'src-tauri', 'target', target, 'release')
  : join(root, 'src-tauri', 'target', 'release')
const fromTauri = (p) => '../' + p

const resources = {
  [fromTauri('resources/shell/')]: 'shell/',
  [fromTauri('THIRD-PARTY-NOTICES.md')]: 'THIRD-PARTY-NOTICES.md'
}

const optional = []

if (process.platform === 'win32') {
  optional.push(
    ['build/handoff/byndery-handoff.exe', 'handoff/byndery-handoff.exe'],
    ['vendor/conpty/conpty.dll', 'conpty.dll'],
    ['vendor/conpty/OpenConsole.exe', 'OpenConsole.exe']
  )
}

for (const [src, dst] of optional) {
  if (existsSync(join(root, src))) resources[fromTauri(src)] = dst
  else console.log(`[bundle-config] not bundled (absent): ${src}`)
}

// Stage companion byndery-cli into build/cli/ so Tauri never copies a file onto
// itself in src-tauri/target/release/. Tauri places bundled resources alongside
// byndery.exe on Windows ($INSTDIR\byndery-cli.exe), under Contents/Resources/
// on macOS, and under the package resource dir on Linux.
const cliBin = process.platform === 'win32' ? 'byndery-cli.exe' : 'byndery-cli'
const cliRelease = join(releaseDir, cliBin)
const cliStagedRel = `build/cli/${cliBin}`
const cliStaged = join(root, cliStagedRel)
if (existsSync(cliRelease)) {
  mkdirSync(join(root, 'build', 'cli'), { recursive: true })
  copyFileSync(cliRelease, cliStaged)
  if (process.platform !== 'win32') {
    chmodSync(cliStaged, 0o755)
  }
  resources[fromTauri(cliStagedRel)] = cliBin
} else {
  rmSync(cliStaged, { force: true })
  console.log(`[bundle-config] not bundled (absent): ${cliBin}`)
}

const targets = { win32: ['nsis'], darwin: ['dmg'], linux: ['appimage', 'deb', 'rpm'] }[process.platform]
// Clear stale bundles (e.g. restored from CI caches under a previous productName or version)
// so collect-packages.mjs always finds exactly one newly built installer per target.
rmSync(join(releaseDir, 'bundle'), { recursive: true, force: true })
mkdirSync(join(root, 'build'), { recursive: true })
writeFileSync(join(root, 'build', 'tauri.bundle.json'), JSON.stringify({ bundle: { targets, resources } }, null, 2) + '\n')
console.log(`[bundle-config] ${Object.keys(resources).length} resources, targets ${targets.join(', ')}`)
