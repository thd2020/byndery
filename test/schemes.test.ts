import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ANSI_KEYS,
  BUILTIN_SCHEMES,
  contrastRatio,
  defaultCursorForShell,
  defaultSchemeForShell,
  exportWindowsTerminalScheme,
  importGhosttyScheme,
  importItermColors,
  importWindowsTerminalSchemes,
  isLightHex,
  parseHexColor,
  resolveSchemePalette
} from '../src/shared/schemes.ts'

test('parseHexColor supports 3-, 6-, and 8-digit hex formats cleanly', () => {
  assert.deepEqual(parseHexColor('#abc'), [0xaa, 0xbb, 0xcc])
  assert.deepEqual(parseHexColor('#1a2b3c'), [0x1a, 0x2b, 0x3c])
  assert.deepEqual(parseHexColor('#1a2b3c80'), [0x1a, 0x2b, 0x3c])
  assert.equal(parseHexColor('not-a-color'), null)
  assert.equal(parseHexColor('#12345'), null)
})

test('built-in catalog ships at least 25 distinct schemes with per-shell adaptive palettes', () => {
  assert.ok(BUILTIN_SCHEMES.length >= 25)
  const ids = new Set(BUILTIN_SCHEMES.map((s) => s.id))
  assert.equal(ids.size, BUILTIN_SCHEMES.length)

  for (const id of ['shell-powershell', 'shell-cmd', 'shell-gitbash', 'shell-wsl', 'shell-zsh']) {
    const scheme = BUILTIN_SCHEMES.find((s) => s.id === id)
    assert.ok(scheme, `missing per-shell scheme ${id}`)
    assert.equal(scheme.appearance, 'adaptive')
    assert.ok(scheme.lightPalette, `${id} must provide a lightPalette`)
    assert.equal(isLightHex(scheme.palette.background), false, `${id} dark bg must be dark`)
    assert.equal(isLightHex(scheme.lightPalette.background), true, `${id} light bg must be light`)
  }

  assert.equal(defaultSchemeForShell('pwsh'), 'shell-powershell')
  assert.equal(defaultSchemeForShell('powershell'), 'shell-powershell')
  assert.equal(defaultSchemeForShell('cmd'), 'shell-cmd')
  assert.equal(defaultSchemeForShell('bash'), 'shell-gitbash')
  assert.equal(defaultSchemeForShell('wsl'), 'shell-wsl')
  assert.equal(defaultSchemeForShell('zsh'), 'shell-zsh')
  assert.equal(defaultSchemeForShell('custom'), 'byndery')

  assert.equal(defaultCursorForShell('pwsh'), 'bar')
  assert.equal(defaultCursorForShell('cmd'), 'underline')
  assert.equal(defaultCursorForShell('wsl'), 'block')
  assert.equal(defaultCursorForShell('zsh'), 'bar')
})

test('all built-in light and adaptive-light palettes enforce WCAG contrast across all 16 ANSI colors', () => {
  for (const scheme of BUILTIN_SCHEMES) {
    const lightPalettes =
      scheme.appearance === 'light'
        ? [scheme.palette]
        : scheme.appearance === 'adaptive' && scheme.lightPalette
          ? [scheme.lightPalette]
          : []
    for (const p of lightPalettes) {
      const fgRatio = contrastRatio(p.foreground, p.background) ?? 0
      assert.ok(
        fgRatio >= 7.0,
        `${scheme.id} light foreground ${p.foreground} on ${p.background} has low contrast ${fgRatio.toFixed(2)}`
      )
      for (const k of ANSI_KEYS) {
        const ratio = contrastRatio(p[k], p.background) ?? 0
        assert.ok(
          ratio >= 4.5,
          `${scheme.id} light ANSI ${k}=${p[k]} on ${p.background} has contrast ${ratio.toFixed(2)} (< 4.5)`
        )
      }
      assert.notEqual(p.white.toLowerCase(), p.background.toLowerCase())
      assert.notEqual(p.brightWhite.toLowerCase(), p.background.toLowerCase())
    }
  }
})

test('all built-in dark and adaptive-dark palettes enforce strong foreground and bright ANSI readability', () => {
  const curatedAdaptive = new Set([
    'byndery',
    'byndery-dark',
    'shell-powershell',
    'shell-cmd',
    'shell-gitbash',
    'shell-wsl',
    'shell-zsh'
  ])

  for (const scheme of BUILTIN_SCHEMES) {
    const darkPalettes = scheme.appearance === 'light' ? [] : [scheme.palette]
    for (const p of darkPalettes) {
      const fgRatio = contrastRatio(p.foreground, p.background) ?? 0
      const minFg = curatedAdaptive.has(scheme.id) ? 10.0 : 4.5
      assert.ok(
        fgRatio >= minFg,
        `${scheme.id} dark foreground ${p.foreground} on ${p.background} has low contrast ${fgRatio.toFixed(2)}`
      )
      const whiteRatio = contrastRatio(p.white, p.background) ?? 0
      const brightWhiteRatio = contrastRatio(p.brightWhite, p.background) ?? 0
      assert.ok(whiteRatio >= 4.5, `${scheme.id} dark white contrast ${whiteRatio.toFixed(2)}`)
      assert.ok(brightWhiteRatio >= 5.0, `${scheme.id} dark brightWhite contrast ${brightWhiteRatio.toFixed(2)}`)

      if (curatedAdaptive.has(scheme.id)) {
        for (const k of [
          'red', 'green', 'yellow', 'blue', 'magenta', 'cyan',
          'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan'
        ] as const) {
          const ratio = contrastRatio(p[k], p.background) ?? 0
          assert.ok(
            ratio >= 4.5,
            `${scheme.id} dark ${k}=${p[k]} on ${p.background} has contrast ${ratio.toFixed(2)} (< 4.5)`
          )
        }
      }
    }
  }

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
