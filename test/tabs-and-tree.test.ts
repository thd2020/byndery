import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  SVG_ICONS,
  fileIconFor,
  fileIconToneClass,
  svgIconHtml,
  symbolIconFor
} from '../src/renderer/src/icons.ts'
import {
  ClosedEditorsStack,
  TreeSelectionModel,
  countPinnedTabs,
  findReplaceablePreviewIndex,
  pinTabInList,
  promotePreviewTabs,
  reorderTabInZone,
  selectTabsForBatchClose,
  unpinTabInList,
  type TabModelItem,
  type TreeRowItem
} from '../src/renderer/src/settings/workbench-model.ts'

const VISIBLE_TREE_ROWS: TreeRowItem[] = [
  { path: '/ws/src', dir: true },
  { path: '/ws/src/a.ts', dir: false },
  { path: '/ws/src/b.ts', dir: false },
  { path: '/ws/src/c.ts', dir: false },
  { path: '/ws/README.md', dir: false }
]

test('TreeSelectionModel: plain click opens file as preview and resets multi-selection', () => {
  const model = new TreeSelectionModel()
  const req1 = model.plainClick(VISIBLE_TREE_ROWS[1])
  assert.deepEqual(req1, { path: '/ws/src/a.ts', pin: false })
  assert.deepEqual(model.selectedPaths, ['/ws/src/a.ts'])
  assert.equal(model.primaryPath, '/ws/src/a.ts')
  assert.equal(model.anchorPath, '/ws/src/a.ts')

  // Plain click on directory selects it without emitting file open
  const dirReq = model.plainClick(VISIBLE_TREE_ROWS[0])
  assert.equal(dirReq, null)
  assert.deepEqual(model.selectedPaths, ['/ws/src'])
})

test('TreeSelectionModel: Ctrl+Click multi-opens each clicked file as kept-open tab while preserving tree focus', () => {
  const model = new TreeSelectionModel()

  // User single-clicks file 1 (preview), then holds Ctrl and clicks file 2 and file 3
  const open1 = model.plainClick(VISIBLE_TREE_ROWS[1])
  assert.deepEqual(open1, { path: '/ws/src/a.ts', pin: false })

  const ctrl2 = model.toggleClick(VISIBLE_TREE_ROWS[2])
  assert.equal(ctrl2.added, true)
  assert.deepEqual(ctrl2.open, {
    path: '/ws/src/b.ts',
    pin: true,
    preserveFocus: true
  })

  const ctrl3 = model.toggleClick(VISIBLE_TREE_ROWS[3])
  assert.equal(ctrl3.added, true)
  assert.deepEqual(ctrl3.open, {
    path: '/ws/src/c.ts',
    pin: true,
    preserveFocus: true
  })

  assert.deepEqual(model.selectedPaths, ['/ws/src/a.ts', '/ws/src/b.ts', '/ws/src/c.ts'])
  assert.equal(model.primaryPath, '/ws/src/c.ts')

  // Ctrl+Clicking an already-selected file deselects it without re-opening
  const toggleOff = model.toggleClick(VISIBLE_TREE_ROWS[2])
  assert.equal(toggleOff.added, false)
  assert.equal(toggleOff.open, null)
  assert.deepEqual(model.selectedPaths, ['/ws/src/a.ts', '/ws/src/c.ts'])
})

test('TreeSelectionModel: Shift+Click range selection, selectedFilesInOrder, selectAll, and Escape collapse', () => {
  const model = new TreeSelectionModel()
  model.plainClick(VISIBLE_TREE_ROWS[1]) // anchor at /ws/src/a.ts

  // Forward Shift+Click to README.md
  const forward = model.rangeSelect(VISIBLE_TREE_ROWS, '/ws/README.md')
  assert.deepEqual(forward, ['/ws/src/a.ts', '/ws/src/b.ts', '/ws/src/c.ts', '/ws/README.md'])
  assert.equal(model.primaryPath, '/ws/README.md')
  assert.equal(model.anchorPath, '/ws/src/a.ts')

  // Reverse Shift+Click up to /ws/src (includes folder + a.ts)
  const backward = model.rangeSelect(VISIBLE_TREE_ROWS, '/ws/src')
  assert.deepEqual(backward, ['/ws/src', '/ws/src/a.ts'])
  // Only non-directory items returned by selectedFilesInOrder for multi-open
  assert.deepEqual(model.selectedFilesInOrder(VISIBLE_TREE_ROWS), ['/ws/src/a.ts'])

  // Mod+A selects all visible rows
  model.selectAll(VISIBLE_TREE_ROWS)
  assert.equal(model.size, 5)
  assert.deepEqual(model.selectedFilesInOrder(VISIBLE_TREE_ROWS), [
    '/ws/src/a.ts',
    '/ws/src/b.ts',
    '/ws/src/c.ts',
    '/ws/README.md'
  ])

  // Escape collapses multi-selection to the single primary item
  assert.equal(model.collapseToPrimary(), true)
  assert.equal(model.size, 1)
  assert.equal(model.collapseToPrimary(), false)
})

test('TreeSelectionModel: Windows case-insensitive path matching', () => {
  const model = new TreeSelectionModel(true)
  model.plainClick({ path: 'C:/Repo/FileA.ts', dir: false })
  assert.equal(model.isSelected('c:/repo/filea.ts'), true)

  const toggled = model.toggleClick({ path: 'c:/repo/filea.ts', dir: false })
  assert.equal(toggled.added, false)
  assert.equal(model.size, 0)
})

test('Preview promotion rule: opening a second file with Ctrl+Click promotes existing preview tab so both stay open', () => {
  const tabs: TabModelItem[] = [
    { id: 1, path: '/ws/src/a.ts', preview: true, pinned: false, dirty: false }
  ]

  // Before opening /ws/src/b.ts with pin: true, EditorArea promotes any preview tab
  const promoted = promotePreviewTabs(tabs)
  assert.equal(promoted.length, 1)
  assert.equal(tabs[0].preview, false)

  tabs.push({ id: 2, path: '/ws/src/b.ts', preview: false, pinned: false, dirty: false })
  assert.equal(tabs.length, 2)
  assert.equal(findReplaceablePreviewIndex(tabs), -1)
})

test('findReplaceablePreviewIndex: replaces clean unpinned preview tab, never pinned/dirty/diff/wait tabs', () => {
  const tabs: TabModelItem[] = [
    { id: 1, path: '/ws/a.ts', preview: true, pinned: true, dirty: false },
    { id: 2, path: '/ws/b.ts', preview: true, pinned: false, dirty: true },
    { id: 3, path: '/ws/c.ts', preview: true, pinned: false, dirty: false, isDiff: true },
    { id: 4, path: '/ws/d.ts', preview: true, pinned: false, dirty: false, hasWait: true },
    { id: 5, path: '/ws/e.ts', preview: true, pinned: false, dirty: false }
  ]
  assert.equal(findReplaceablePreviewIndex(tabs), 4)
})

test('VS Code pinned tabs: pin/unpin ordering, drag zone clamping, and batch close protection', () => {
  const a: TabModelItem = { id: 1, path: '/ws/a.ts', preview: false, pinned: false, dirty: false }
  const b: TabModelItem = { id: 2, path: '/ws/b.ts', preview: true, pinned: false, dirty: false }
  const c: TabModelItem = { id: 3, path: '/ws/c.ts', preview: false, pinned: false, dirty: true }
  const d: TabModelItem = { id: 4, path: '/ws/d.ts', preview: false, pinned: false, dirty: false }
  const tabs = [a, b, c, d]

  // Pinning preview tab `b` promotes preview=false and moves it to index 0 (left pinned zone)
  assert.equal(pinTabInList(tabs, b), 0)
  assert.equal(b.pinned, true)
  assert.equal(b.preview, false)
  assert.deepEqual(tabs.map((t) => t.id), [2, 1, 3, 4])

  // Pinning `d` places it right after `b` at index 1
  assert.equal(pinTabInList(tabs, d), 1)
  assert.equal(countPinnedTabs(tabs), 2)
  assert.deepEqual(tabs.map((t) => t.id), [2, 4, 1, 3])

  // Dragging unpinned `c` (index 3) towards index 0 clamps inside unpinned zone [2..3]
  assert.equal(reorderTabInZone(tabs, 3, 0), 2)
  assert.deepEqual(tabs.map((t) => t.id), [2, 4, 3, 1])

  // Dragging pinned `b` (index 0) towards index 3 clamps inside pinned zone [0..1]
  assert.equal(reorderTabInZone(tabs, 0, 3), 1)
  assert.deepEqual(tabs.map((t) => t.id), [4, 2, 3, 1])

  // Pinned tabs (4, 2) are ALWAYS skipped by Close Others, Close Right, Close Left, Close Saved, Close All
  assert.deepEqual(selectTabsForBatchClose(tabs, 'others', c).map((t) => t.id), [1])
  assert.deepEqual(selectTabsForBatchClose(tabs, 'right', b).map((t) => t.id), [3, 1])
  assert.deepEqual(selectTabsForBatchClose(tabs, 'left', a).map((t) => t.id), [3])
  assert.deepEqual(selectTabsForBatchClose(tabs, 'saved').map((t) => t.id), [1])
  assert.deepEqual(selectTabsForBatchClose(tabs, 'all').map((t) => t.id), [3, 1])

  // Unpinning `d` moves it to the start of the unpinned zone (index 1, right after remaining pinned `b`)
  assert.equal(unpinTabInList(tabs, d), 1)
  assert.equal(d.pinned, false)
  assert.deepEqual(tabs.map((t) => t.id), [2, 4, 3, 1])
})

test('ClosedEditorsStack: LIFO reopen order, deduplication, and 30-entry cap', () => {
  const stack = new ClosedEditorsStack(3)
  stack.push({ path: '/ws/1.ts', line: 10, col: 2, pinned: false })
  stack.push({ path: '/ws/2.ts', line: 20, col: 1, pinned: true })
  stack.push({ path: '/ws/1.ts', line: 45, col: 4, pinned: false }) // deduplicates & updates position
  assert.equal(stack.length, 2)

  stack.push({ path: '/ws/3.ts', pinned: false })
  stack.push({ path: '/ws/4.ts', pinned: false }) // evicts oldest (/ws/2.ts)
  assert.equal(stack.length, 3)

  assert.equal(stack.pop()?.path, '/ws/4.ts')
  assert.equal(stack.pop()?.path, '/ws/3.ts')
  const first = stack.pop()
  assert.equal(first?.path, '/ws/1.ts')
  assert.equal(first?.line, 45)
  assert.equal(stack.isEmpty, true)
})

test('Workbench & Settings UX hygiene: crisp Fluent 2 tokens, Solid default + Acrylic overlays, sharp icons, vertical tabs, encoding picker, zero pill soup', () => {
  const indexHtml = readFileSync(resolve('src/renderer/index.html'), 'utf8')
  const stylesCss = readFileSync(resolve('src/renderer/src/styles.css'), 'utf8')
  const settingsCss = readFileSync(resolve('src/renderer/src/settings/settings.css'), 'utf8')
  const terminalCss = readFileSync(resolve('src/renderer/src/terminal/terminal.css'), 'utf8')
  const editorCss = readFileSync(resolve('src/renderer/src/editor/editor.css'), 'utf8')
  const gitPanelCss = readFileSync(resolve('src/renderer/src/git-panel.css'), 'utf8')
  const iconsTs = readFileSync(resolve('src/renderer/src/icons.ts'), 'utf8')
  const settingsIndex = readFileSync(resolve('src/renderer/src/settings/index.ts'), 'utf8')
  const hostSrc = readFileSync(resolve('src/renderer/src/editor/host.ts'), 'utf8')
  const statusBarSrc = readFileSync(resolve('src/renderer/src/statusbar.ts'), 'utf8')
  const paletteSrc = readFileSync(resolve('src/renderer/src/palette.ts'), 'utf8')
  const mainSrc = readFileSync(resolve('src/renderer/src/main.ts'), 'utf8')

  // Activity rail + 3 titlebar pane toggles + top-right notification center trigger
  assert.equal(indexHtml.includes('id="activitybar"'), true)
  assert.equal(indexHtml.includes('id="sidebar-toggle"'), true)
  assert.equal(indexHtml.includes('id="terminal-toggle"'), true)
  assert.equal(indexHtml.includes('id="editor-toggle"'), true)
  assert.equal(indexHtml.includes('id="notifications-toggle"'), true)
  assert.equal(indexHtml.includes('id="layout-switcher"'), false)
  assert.equal(indexHtml.includes('palette-modes'), false)
  assert.equal(indexHtml.includes('palette-foot'), false)

  const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
  const stylesRules = stripComments(stylesCss)
  const settingsRules = stripComments(settingsCss)
  const terminalRules = stripComments(terminalCss)
  const editorRules = stripComments(editorCss)
  const gitRules = stripComments(gitPanelCss)

  // Crisp Fluent 2 architectural radii (4/6/8/10px) + Acrylic-as-Philosophy glass tokens + legacy aliases
  assert.equal(stylesRules.includes('--radius-xs: 4px'), true)
  assert.equal(stylesRules.includes('--radius-sm: 6px'), true)
  assert.equal(stylesRules.includes('--radius-md: 8px'), true)
  assert.equal(stylesRules.includes('--radius-lg: 10px'), true)
  assert.equal(stylesRules.includes('--fl-surface: #ffffff'), true)
  assert.equal(stylesRules.includes('--fl-surface: #16191f'), true)
  assert.equal(stylesRules.includes('--md-surface-container-low'), true)
  assert.equal(stylesRules.includes('--md-secondary-container'), true)
  assert.equal(stylesRules.includes('--glass-blur: blur(18px) saturate(1.25)'), true)

  // Zero cartoonish --radius-pill soup across core stylesheets
  for (const [name, rules] of [
    ['styles.css', stylesRules],
    ['editor.css', editorRules],
    ['git-panel.css', gitRules],
    ['terminal.css', terminalRules],
    ['settings.css', settingsRules]
  ] as const) {
    assert.equal(rules.includes('--radius-pill'), false, `Unexpected --radius-pill in ${name}`)
  }

  // Zero unscoped global `svg { fill: none;` that corrupts filled sharp icons
  assert.equal(/(?:^|\n)svg\s*\{[^}]*fill:\s*none/.test(stylesRules), false)
  assert.equal(iconsTs.includes('fill="currentColor" stroke="none"'), true)
  assert.equal(iconsTs.includes('export function symbolIconFor'), true)
  assert.equal(iconsTs.includes('export function fileIconToneClass'), true)

  // Zero VS Code blue top/left hairlines on tabs, rails, or split headers; zero conic-gradient slop
  assert.equal(stylesRules.includes('inset 0 2px 0 var(--accent)'), false)
  assert.equal(terminalRules.includes('inset 0 2px 0 0 var(--accent)'), false)
  assert.equal(settingsRules.includes('inset 2.5px 0 0 var(--accent)'), false)
  assert.equal(settingsRules.includes('.st-switch'), false)
  assert.equal(settingsRules.includes('conic-gradient'), false)

  // Vertical tabs & uncluttered icon-first editor header + More menu
  assert.equal(hostSrc.includes('is-vertical-tabs'), true)
  assert.equal(editorRules.includes('#editor.is-vertical-tabs'), true)
  assert.equal(hostSrc.includes('ed-mode-seg'), true)
  assert.equal(hostSrc.includes('ed-more-btn'), true)

  // VS Code-style interactive Encoding & EOL quick-pick wiring
  assert.equal(statusBarSrc.includes('sb-encoding-btn'), true)
  assert.equal(statusBarSrc.includes('sb-eol-btn'), true)
  assert.equal(paletteSrc.includes('pick<T = string>'), true)
  assert.equal(hostSrc.includes('async reopenWithEncoding('), true)
  assert.equal(hostSrc.includes('async saveWithEncoding('), true)
  assert.equal(hostSrc.includes('setActiveEol('), true)
  assert.equal(mainSrc.includes("'editor.changeEncoding'"), true)
  assert.equal(mainSrc.includes("t('workbench.cmd.reopenWithEncoding')"), true)
  assert.equal(mainSrc.includes("t('workbench.cmd.saveWithEncoding')"), true)
  for (const encId of ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be', 'gb18030', 'gbk', 'big5', 'shift-jis', 'windows-1252', 'iso-8859-1']) {
    assert.equal(hostSrc.includes(`id: '${encId}'`), true, `Expected encoding ${encId} in host.ts`)
  }

  // All 7 new EditorSettings keys exposed in Settings stream
  for (const key of [
    'inlineDiagnostics',
    'inlayHints',
    'codeLens',
    'breadcrumbs',
    'stickyScroll',
    'colorDecorators',
    'hideOfficeWatermarks'
  ]) {
    assert.equal(settingsIndex.includes(`'${key}'`), true, `Expected editor.${key} in settings/index.ts`)
  }

  // Virtual workbench URIs supported in EditorArea
  for (const uri of [
    'byndery://settings',
    'byndery://keybindings',
    'byndery://schemes',
    'byndery://extension/',
    'byndery://history/'
  ]) {
    assert.equal(hostSrc.includes(uri), true, `Expected ${uri} in editor/host.ts`)
  }
})

test('Sharp Architectural icons: rich folder/file tree categories, tonal classes, Wave 2 icons, and code-intel symbols', () => {
  // Special semantic folders (closed & open)
  assert.equal(fileIconFor('src', true, false), 'folderSrc')
  assert.equal(fileIconFor('src', true, true), 'folderSrcOpen')
  assert.equal(fileIconFor('docs', true, false), 'folderDocs')
  assert.equal(fileIconFor('tests', true, false), 'folderTest')
  assert.equal(fileIconFor('.github', true, false), 'folderGit')
  assert.equal(fileIconFor('assets', true, false), 'folderAssets')
  assert.equal(fileIconFor('scripts', true, false), 'folderConfig')
  assert.equal(fileIconFor('node_modules', true, false), 'folderPackages')
  assert.equal(fileIconFor('random-dir', true, false), 'folder')
  assert.equal(fileIconFor('random-dir', true, true), 'folderOpen')

  // Rich file categories
  assert.equal(fileIconFor('deploy.ps1', false), 'fileShell')
  assert.equal(fileIconFor('build.bat', false), 'fileShell')
  assert.equal(fileIconFor('desktop.ini', false), 'fileConfig')
  assert.equal(fileIconFor('server.log', false), 'fileLog')
  assert.equal(fileIconFor('cert.pem', false), 'fileCert')
  assert.equal(fileIconFor('Inter.woff2', false), 'font')
  assert.equal(fileIconFor('book.epub', false), 'fileBook')
  assert.equal(fileIconFor('invite.ics', false), 'fileMail')
  assert.equal(fileIconFor('region.geojson', false), 'fileMap')
  assert.equal(fileIconFor('main.py', false), 'filePy')
  assert.equal(fileIconFor('lib.rs', false), 'fileRust')
  assert.equal(fileIconFor('app.tsx', false), 'fileTs')
  assert.equal(fileIconFor('analysis.ipynb', false), 'fileNotebook')
  assert.equal(fileIconFor('package-lock.json', false), 'fileLock')

  // Every returned icon maps to a valid Sharp Architectural filled SVG and tone class
  for (const name of [
    'folderSrc', 'fileShell', 'fileLog', 'fileCert', 'filePy',
    'notifications', 'viewTabsVertical', 'symbolFunction', 'symbolClass',
    'encoding', 'wordWrap', 'inspector', 'command', 'filterOff'
  ] as const) {
    assert.ok(SVG_ICONS[name], `Missing icon path for ${name}`)
    const markup = svgIconHtml(name, 'ic')
    assert.ok(markup.includes('viewBox="0 0 24 24"'))
    assert.ok(markup.includes('fill="currentColor" stroke="none"'))
    assert.ok(fileIconToneClass(name).startsWith('ic-tone-'))
  }

  // Code intelligence symbol kind mapping
  assert.equal(symbolIconFor('function'), 'symbolFunction')
  assert.equal(symbolIconFor('cmdlet'), 'symbolFunction')
  assert.equal(symbolIconFor('class'), 'symbolClass')
  assert.equal(symbolIconFor('module'), 'symbolModule')
  assert.equal(symbolIconFor('package'), 'symbolPackage')
  assert.equal(symbolIconFor('method'), 'symbolMethod')
  assert.equal(symbolIconFor('interface'), 'symbolInterface')
})

test('Wave 3 UI discipline: SVG safety guard, compact lists, formal history & integrations, removed redundant Shell Profiles button', () => {
  const indexHtml = readFileSync(resolve('src/renderer/index.html'), 'utf8')
  const mainSrc = readFileSync(resolve('src/renderer/src/main.ts'), 'utf8')
  const stylesCss = readFileSync(resolve('src/renderer/src/styles.css'), 'utf8')
  const gitPanelCss = readFileSync(resolve('src/renderer/src/git-panel.css'), 'utf8')
  const sidebarViews = readFileSync(resolve('src/renderer/src/sidebar-views.ts'), 'utf8')
  const historyPanel = readFileSync(resolve('src/renderer/src/history-panel.ts'), 'utf8')

  const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '')
  const stylesRules = stripComments(stylesCss)
  const gitRules = stripComments(gitPanelCss)

  // #9: Redundant Shell Profiles button above Settings removed cleanly
  assert.equal(indexHtml.includes('ab-profiles-btn'), false)
  assert.equal(indexHtml.includes('id="ab-manage-btn"'), true)
  assert.equal(mainSrc.includes('ab-profiles-btn'), false)
  assert.equal(mainSrc.includes('openProfilesActivityMenu'), false)

  // #1: Global SVG safety guard & .ic-xs prevent stretched icons in flex buttons
  assert.equal(stylesRules.includes(':where(svg.ms-ic, .ic, button svg:not(.logo):not(.gp-graph-svg))'), true)
  assert.equal(stylesRules.includes('.ic-xs'), true)
  assert.equal(stylesRules.includes('width: var(--ic-sm, 16px)'), true)

  // #2: Expert font stack, zero display-font drift, compact 24px tree & 25px context menu rows
  assert.equal(stylesRules.includes("'Segoe UI Variable Text'"), true)
  assert.equal(stylesRules.includes('--font-display: var(--font-ui)'), true)
  assert.equal(stylesRules.includes('font-feature-settings: "cv02", "cv03", "cv04", "cv11"'), true)
  assert.equal(stylesRules.includes('--row: 24px'), true)
  assert.equal(stylesRules.includes('--row: 22px'), true)
  assert.equal(stylesRules.includes('height: 25px'), true)
  // Descenders (g, p, q, y, j) must not clip inside overflow:hidden tree/context rows
  assert.equal(/\.row\s*\{[^}]*line-height:\s*1\s*;/.test(stylesRules), false)
  assert.equal(gitRules.includes('height: var(--row)'), true)
  assert.equal(gitRules.includes('var(--font-display)'), false)

  // #2: Compact 2-line Extensions rows with sentence-case section headers
  assert.equal(sidebarViews.includes("t('explorer.extensions.installed')"), true)
  assert.equal(sidebarViews.includes("t('explorer.extensions.available')"), true)
  assert.equal(sidebarViews.includes("buildAccordionSection('INSTALLED'"), false)
  assert.equal(stylesRules.includes('width: 30px;\n  height: 30px;'), true)

  // #6: Formal date-grouped Command History list (no noisy green OK badges on every row)
  assert.equal(sidebarViews.includes('sb-hist-group-head'), true)
  assert.equal(sidebarViews.includes('sb-hist-exit-tag'), true)
  assert.equal(sidebarViews.includes('sb-hist-rail'), false)
  assert.equal(historyPanel.includes('history-group'), true)
  assert.equal(historyPanel.includes('sb-hist-exit-tag'), true)

  // #8: Formal engineering Integrations sidebar sections & Language Servers readout
  assert.equal(sidebarViews.includes("makeSectionHead(t('explorer.integrations.agentBridges'))"), true)
  assert.equal(sidebarViews.includes("makeSectionHead(t('explorer.integrations.clientConfigs'))"), true)
  assert.equal(sidebarViews.includes("makeSectionHead(t('explorer.integrations.systemIntegration'))"), true)
  assert.equal(sidebarViews.includes("t('explorer.integrations.languageServers')"), true)
  assert.equal(sidebarViews.includes('AGENT BRIDGES'), false)
  assert.equal(sidebarViews.includes('SYSTEM HOOKS'), false)

  // External drag-drop hook wired cleanly in main.ts for @tree-dnd-3
  assert.equal(mainSrc.includes('handleExternalDragOver'), true)
  assert.equal(mainSrc.includes('clearExternalDrag'), true)
  assert.equal(mainSrc.includes('handleExternalDrop'), true)
})
