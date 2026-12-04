import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BUILTIN_SCHEMES,
  contrastRatio,
  exportWindowsTerminalScheme,
  importGhosttyScheme,
  importItermColors,
  importWindowsTerminalSchemes,
  resolveSchemePalette
} from '../src/shared/schemes.ts'

test('built-in catalog ships at least 20 distinct schemes with valid contrast', () => {
  assert.ok(BUILTIN_SCHEMES.length >= 20)
  const ids = new Set(BUILTIN_SCHEMES.map((s) => s.id))
  assert.equal(ids.size, BUILTIN_SCHEMES.length)
  const dark = resolveSchemePalette('byndery', true)
  const light = resolveSchemePalette('byndery', false)
  assert.notEqual(dark.background, light.background)
  assert.ok((contrastRatio(dark.foreground, dark.background) ?? 0) > 10)
  assert.ok((contrastRatio(light.foreground, light.background) ?? 0) > 10)
})

test('Windows Terminal JSON import/export round-trips cleanly', () => {
  const mocha = BUILTIN_SCHEMES.find((s) => s.id === 'catppuccin-mocha')!
  const wt = exportWindowsTerminalScheme(mocha)
  const imported = importWindowsTerminalSchemes({ schemes: [wt] })
  assert.equal(imported.length, 1)
  assert.equal(imported[0].name, mocha.name)
  assert.equal(imported[0].palette.background, mocha.palette.background)
  assert.equal(imported[0].palette.magenta, mocha.palette.magenta)
  assert.equal(imported[0].appearance, 'dark')
})

test('Ghostty theme text imports accurately', () => {
  const txt = `
# sample ghostty theme
background = #1a1b26
foreground = #c0caf5
cursor-color = #c0caf5
palette = 0=#15161e
palette = 1=#f7768e
palette = 2=#9ece6a
`
  const s = importGhosttyScheme(txt, 'My Ghostty')
  assert.ok(s)
  assert.equal(s.id, 'my-ghostty')
  assert.equal(s.palette.background, '#1a1b26')
  assert.equal(s.palette.red, '#f7768e')
  assert.equal(s.palette.green, '#9ece6a')
})

test('iTerm2 .itermcolors XML plist imports accurately', () => {
  const xml = `
<plist><dict>
  <key>Background Color</key><dict>
    <key>Red Component</key><real>0.1</real>
    <key>Green Component</key><real>0.2</real>
    <key>Blue Component</key><real>0.3</real>
  </dict>
  <key>Foreground Color</key><dict>
    <key>Red Component</key><real>1.0</real>
    <key>Green Component</key><real>1.0</real>
    <key>Blue Component</key><real>1.0</real>
  </dict>
  <key>Ansi 1 Color</key><dict>
    <key>Red Component</key><real>1.0</real>
    <key>Green Component</key><real>0.0</real>
    <key>Blue Component</key><real>0.0</real>
  </dict>
</dict></plist>`
  const s = importItermColors(xml, 'Custom iTerm')
  assert.ok(s)
  assert.equal(s.palette.background, '#1a334d')
  assert.equal(s.palette.foreground, '#ffffff')
  assert.equal(s.palette.red, '#ff0000')
})
