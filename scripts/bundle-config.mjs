// Writes build/tauri.bundle.json, merged into src-tauri/tauri.conf.json by
// `tauri build --config`.
//
// Core installers stay lightweight: MSYS2, Powerlevel10k, zsh plugins, fonts,
// and CLI tools are optional downloadable packs built by `scripts/build-packs.mjs`
// and installed on demand via Settings > Packs.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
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

// Include the companion byndery-cli binary alongside the app if it has been built.
const cliBin = process.platform === 'win32' ? 'byndery-cli.exe' : 'byndery-cli'
const cliCandidates = [`build/cli/${cliBin}`, `src-tauri/target/release/${cliBin}`]
const builtCli = cliCandidates.find((rel) => existsSync(join(root, rel)))
if (builtCli) {
  resources[fromTauri(builtCli)] = cliBin
} else {
  console.log(`[bundle-config] not bundled (absent): ${cliBin}`)
}

const targets = { win32: ['nsis'], darwin: ['dmg'], linux: ['appimage', 'deb', 'rpm'] }[process.platform]
mkdirSync(join(root, 'build'), { recursive: true })
writeFileSync(join(root, 'build', 'tauri.bundle.json'), JSON.stringify({ bundle: { targets, resources } }, null, 2) + '\n')
console.log(`[bundle-config] ${Object.keys(resources).length} resources, targets ${targets.join(', ')}`)
