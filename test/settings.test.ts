import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BACKGROUND_GRADIENTS,
  DEFAULT_SETTINGS,
  GLASS_PRESETS,
  deletePath,
  merge,
  migrate,
  pruneUserDefaults,
  setPath,
  stripComments,
  valuesEqual
} from '../src/shared/settings.ts'

test('the user layer merges over the defaults, nested objects deep-merge, arrays replace', () => {
  const s = merge(DEFAULT_SETTINGS, {
    profileDefaults: {
      fontSize: 15,
      fallbackFonts: ['JetBrains Mono'],
      background: { blur: 8 }
    }
  })
  assert.equal(s.profileDefaults.fontSize, 15)
  assert.deepEqual(s.profileDefaults.fallbackFonts, ['JetBrains Mono'])
  assert.equal(s.profileDefaults.background.blur, 8)
  assert.equal(s.profileDefaults.background.stretch, 'cover')
  assert.equal(s.profileDefaults.background.mode, 'none')
  assert.equal(s.profileDefaults.fontFamily, 'MesloLGS NF')
  assert.equal(s.profileDefaults.trimTrailingNewlineOnPaste, true)
  assert.equal(DEFAULT_SETTINGS.profileDefaults.fontSize, 13, 'defaults are not mutated')
  assert.equal(DEFAULT_SETTINGS.general.restoreSession, false)
  assert.equal(DEFAULT_SETTINGS.integrations.explorerMenu, true)
  assert.equal(DEFAULT_SETTINGS.integrations.explorerFileMenu, true)
  assert.equal(DEFAULT_SETTINGS.window.material, 'acrylic')
  assert.equal(DEFAULT_SETTINGS.window.opacity, 0.84)
  assert.equal(DEFAULT_SETTINGS.window.glassSheen, true)
  assert.equal(DEFAULT_SETTINGS.general.accentColor, '#0e7c86')
  assert.equal(DEFAULT_SETTINGS.editor.lintEnabled, true)
  assert.equal(DEFAULT_SETTINGS.editor.lspEnabled, true)
  assert.equal(DEFAULT_SETTINGS.git.confirmDiscard, true)
  assert.equal(DEFAULT_SETTINGS.git.showGutterIndicators, true)
})

test('a reset removes the value and the objects it leaves empty', () => {
  const user: Record<string, unknown> = {}
  setPath(user, ['profiles', 'zsh', 'background', 'blur'], 12)
  assert.deepEqual(user, { profiles: { zsh: { background: { blur: 12 } } } })
  deletePath(user, ['profiles', 'zsh', 'background', 'blur'])
  assert.deepEqual(user, {})
})

test('toggle ON -> OFF and default-equal values prune cleanly from user layer', () => {
  assert.equal(valuesEqual(1, 1.0), true)
  assert.equal(valuesEqual({ a: 1, b: [true] }, { a: 1.0, b: [true] }), true)
  assert.equal(valuesEqual(0.95, 1), false)

  let user: Record<string, unknown> = {}
  setPath(user, ['window', 'alwaysOnTop'], true)
  user = pruneUserDefaults(user)
  assert.deepEqual(user, { window: { alwaysOnTop: true } })

  setPath(user, ['window', 'alwaysOnTop'], false)
  user = pruneUserDefaults(user)
  assert.deepEqual(user, {})

  setPath(user, ['window', 'opacity'], 0.92)
  setPath(user, ['integrations', 'defaultIde'], 'vscode')
  user = pruneUserDefaults(user)
  assert.deepEqual(user, { window: { opacity: 0.92 }, integrations: { defaultIde: 'vscode' } })

  setPath(user, ['window', 'opacity'], DEFAULT_SETTINGS.window.opacity)
  setPath(user, ['integrations', 'defaultIde'], 'auto')
  user = pruneUserDefaults(user)
  assert.deepEqual(user, {})

  setPath(user, ['profiles', 'pwsh', 'fontSize'], 15)
  user = pruneUserDefaults(user)
  assert.deepEqual(user, { profiles: { pwsh: { fontSize: 15 } } })

  setPath(user, ['profiles', 'pwsh', 'fontSize'], 13)
  user = pruneUserDefaults(user)
  assert.deepEqual(user, {})
})

test('legacy shell-blending commands, companion layout, and old settings keys migrate cleanly', () => {
  const migrated = migrate({
    commands: { order: ['linux', 'powershell', 'cmd'], overrides: { dir: 'cmd' } },
    memory: false,
    integration: { explorerMenu: false, toolsOnPath: false },
    integrations: { explorerMenu: true },
    general: { defaultLayout: 'companion', theme: 'dark' },
    window: { padding: 14, opacity: 0.9 },
    profileDefaults: { background: { image: '/wallpapers/hero.png', opacity: 0.2 } },
    profiles: {
      zsh: { background: { image: '/wallpapers/zsh.jpg' } }
    },
    editor: { markdownPreview: false, markdownAutoToc: true },
    packs: { customRegistries: ['https://example.com'] }
  })
  assert.equal('commands' in migrated, false)
  assert.deepEqual(migrated.history, { enabled: false })
  assert.deepEqual(migrated.integrations, { explorerMenu: true, toolsOnPath: false })
  assert.deepEqual(migrated.general, { defaultLayout: 'workspace', theme: 'dark' })
  assert.deepEqual(migrated.window, { opacity: 0.9 })
  assert.deepEqual(migrated.profileDefaults, {
    padding: 14,
    background: { image: '/wallpapers/hero.png', opacity: 0.2, mode: 'image' }
  })
  assert.deepEqual(migrated.profiles, {
    zsh: { background: { image: '/wallpapers/zsh.jpg', mode: 'image' } }
  })
  assert.deepEqual(migrated.editor, { defaultMarkdownView: 'source' })
  assert.deepEqual(migrated.packs, {})
  assert.deepEqual(pruneUserDefaults(migrated).packs, undefined)
})

test('glass presets and background gradients have distinct IDs and valid ranges', () => {
  assert.ok(GLASS_PRESETS.length >= 4)
  assert.equal(new Set(GLASS_PRESETS.map((p) => p.id)).size, GLASS_PRESETS.length)
  for (const p of GLASS_PRESETS) {
    assert.ok(p.opacity >= 0.5 && p.opacity <= 1)
  }

  assert.ok(BACKGROUND_GRADIENTS.length >= 8)
  assert.equal(new Set(BACKGROUND_GRADIENTS.map((g) => g.id)).size, BACKGROUND_GRADIENTS.length)
  for (const g of BACKGROUND_GRADIENTS) {
    assert.match(g.from, /^#[0-9a-f]{6}$/i)
    assert.match(g.to, /^#[0-9a-f]{6}$/i)
    assert.ok(g.angle >= 0 && g.angle <= 360)
  }
})

test('settings.json strips comments and trailing commas including before comments', () => {
  const text = '// mine\n{ "a": "x // not a comment", /* note */ "b": [1, 2, // trailing\n ], "c": 3, /* end */\n}\n'
  assert.deepEqual(JSON.parse(stripComments(text)), { a: 'x // not a comment', b: [1, 2], c: 3 })
  assert.deepEqual(JSON.parse(stripComments('{ "s": "a,}" }')), { s: 'a,}' })
})
