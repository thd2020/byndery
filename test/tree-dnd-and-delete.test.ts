import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  canDropTreeItemsIntoDir,
  filterTopLevelDragItems,
  filterTopLevelPaths,
  isSelfOrDescendantPath,
  parseUriListPaths,
  type DragTreeItem
} from '../src/renderer/src/tree-dnd-model.ts'

test('isSelfOrDescendantPath: guards self and nested descendants on POSIX and Windows', () => {
  assert.equal(isSelfOrDescendantPath('/ws/src', '/ws/src', false), true)
  assert.equal(isSelfOrDescendantPath('/ws/src', '/ws/src/nested/file.ts', false), true)
  assert.equal(isSelfOrDescendantPath('/ws/src', '/ws/src2/file.ts', false), false)
  assert.equal(isSelfOrDescendantPath('/ws/src', '/ws/docs', false), false)

  // Windows case-insensitive paths
  assert.equal(isSelfOrDescendantPath('C:/Repo/Src', 'c:/repo/src', true), true)
  assert.equal(isSelfOrDescendantPath('C:/Repo/Src', 'c:/repo/src/sub/a.ts', true), true)
  assert.equal(isSelfOrDescendantPath('C:/Repo/Src', 'c:/repo/src-extra/a.ts', true), false)
})

test('filterTopLevelDragItems: deduplicates and strips descendants of selected folders', () => {
  const items: DragTreeItem[] = [
    { path: 'C:/Repo/src', dir: true },
    { path: 'c:/repo/src/a.ts', dir: false },
    { path: 'C:/Repo/src/nested', dir: true },
    { path: 'C:/Repo/src/nested/b.ts', dir: false },
    { path: 'C:/Repo/README.md', dir: false },
    { path: 'c:/repo/readme.md', dir: false }
  ]
  const top = filterTopLevelDragItems(items, true)
  assert.deepEqual(
    top.map((i) => i.path),
    ['C:/Repo/src', 'C:/Repo/README.md']
  )
})

test('filterTopLevelPaths: normalizes and removes nested external drop paths', () => {
  const out = filterTopLevelPaths(
    [
      'C:\\Users\\demo\\folder',
      'c:/users/demo/folder/child.txt',
      'C:\\Users\\demo\\standalone.docx',
      '  ',
      'C:/Users/demo/standalone.docx'
    ],
    true
  )
  assert.deepEqual(out, ['C:/Users/demo/folder', 'C:/Users/demo/standalone.docx'])
})

test('canDropTreeItemsIntoDir: enforces Move vs Copy rules and cycle protection', () => {
  const fileA: DragTreeItem = { path: 'C:/Repo/src/a.ts', dir: false }
  const folderSrc: DragTreeItem = { path: 'C:/Repo/src', dir: true }

  // Moving a file into its own current parent folder is a no-op -> false
  assert.equal(canDropTreeItemsIntoDir([fileA], 'C:/Repo/src', 'move', true), false)
  // Copying (Ctrl+Drag) a file into its own current parent folder duplicates -> true
  assert.equal(canDropTreeItemsIntoDir([fileA], 'C:/Repo/src', 'copy', true), true)
  // Moving/copying into a sibling folder -> true
  assert.equal(canDropTreeItemsIntoDir([fileA], 'C:/Repo/docs', 'move', true), true)
  assert.equal(canDropTreeItemsIntoDir([fileA], 'C:/Repo/docs', 'copy', true), true)

  // Dropping a folder onto itself or its own descendant is ALWAYS forbidden (Move and Copy)
  assert.equal(canDropTreeItemsIntoDir([folderSrc], 'C:/Repo/src', 'move', true), false)
  assert.equal(canDropTreeItemsIntoDir([folderSrc], 'C:/Repo/src', 'copy', true), false)
  assert.equal(canDropTreeItemsIntoDir([folderSrc], 'c:/repo/src/deep/child', 'move', true), false)
  assert.equal(canDropTreeItemsIntoDir([folderSrc], 'c:/repo/src/deep/child', 'copy', true), false)

  // Dropping a folder into an unrelated folder is allowed
  assert.equal(canDropTreeItemsIntoDir([folderSrc], 'C:/Repo/archive', 'move', true), true)
  assert.equal(canDropTreeItemsIntoDir([folderSrc], 'C:/Repo/archive', 'copy', true), true)
})

test('parseUriListPaths: decodes file:// URIs on Windows, UNC, and POSIX', () => {
  const parsed = parseUriListPaths(
    [
      '# comment line',
      'file:///C:/Users/Alice/My%20Doc.docx',
      'file://server/share/report%201.xlsx',
      'file:///home/user/notes.md',
      'https://example.com/ignored'
    ].join('\r\n')
  )
  assert.deepEqual(parsed, [
    'C:/Users/Alice/My Doc.docx',
    '//server/share/report 1.xlsx',
    '/home/user/notes.md'
  ])
})

test('Wave 3 Office & Mode CSS SVG safety guards prevent stretched chevrons and clipped labels', () => {
  const officeFrame = readFileSync(resolve('src/renderer/src/editor/modes/office/office-frame.ts'), 'utf8')
  const officeCss = readFileSync(resolve('src/renderer/src/editor/modes/office/office.css'), 'utf8')
  const pdfCss = readFileSync(resolve('src/renderer/src/editor/modes/pdf/pdf.css'), 'utf8')
  const delimitedCss = readFileSync(resolve('src/renderer/src/editor/modes/delimited/delimited.css'), 'utf8')
  const previewCss = readFileSync(resolve('src/renderer/src/editor/modes/preview/preview.css'), 'utf8')
  const notebookCss = readFileSync(resolve('src/renderer/src/editor/modes/notebook/notebook.css'), 'utf8')
  const vectorCss = readFileSync(resolve('src/renderer/src/editor/modes/vector-diagram/vector-diagram.css'), 'utf8')

  // Office engine switcher uses explicitly sized icon + chevron + non-clipping label
  assert.equal(officeFrame.includes("svgIcon('chevronDown', 'off-engine-chev')"), true)
  assert.equal(officeFrame.includes("h('span', 'off-engine-label', curMeta.displayName)"), true)
  assert.equal(officeCss.includes('.off-engine-switch-btn svg'), true)
  assert.equal(officeCss.includes('.off-engine-pill svg'), true)
  assert.equal(officeCss.includes('min-width: max-content'), true)
  assert.equal(officeCss.includes('.off-root .ic-xs'), true)

  // Every mode CSS that renders .ic-xs or .pv-ic-lg defines explicit non-stretching dimensions
  assert.equal(pdfCss.includes('.pdf-root .ic-xs'), true)
  assert.equal(pdfCss.includes('.pdf-pw-icon svg'), true)
  assert.equal(delimitedCss.includes('.wb-root .ic-xs'), true)
  assert.equal(previewCss.includes('.pv-ic-lg'), true)
  assert.equal(notebookCss.includes('.nb-root .pv-ic-xs'), true)
  assert.equal(vectorCss.includes('.vd-rail .pv-ic'), true)
})

test('Wave 3 Permanent Delete UI & Native Explorer-parity DnD wiring', () => {
  const apiSrc = readFileSync(resolve('src/shared/api.ts'), 'utf8')
  const bridgeSrc = readFileSync(resolve('src/renderer/src/bridge.ts'), 'utf8')
  const treeSrc = readFileSync(resolve('src/renderer/src/tree.ts'), 'utf8')
  const hostSrc = readFileSync(resolve('src/renderer/src/editor/host.ts'), 'utf8')
  const termSrc = readFileSync(resolve('src/renderer/src/terminal/index.ts'), 'utf8')

  // IPC contract wired in api.ts & bridge.ts
  assert.equal(apiSrc.includes('deletePermanent(path: string): Promise<void>'), true)
  assert.equal(apiSrc.includes("startDrag(paths: string[], mode?: 'copy' | 'move')"), true)
  assert.equal(apiSrc.includes('copy(src: string, dst: string, opts?: { autoRename?: boolean }): Promise<string>'), true)
  assert.equal(bridgeSrc.includes("invoke('fs_delete_permanent'"), true)
  assert.equal(bridgeSrc.includes("invoke('fs_start_drag'"), true)
  assert.equal(bridgeSrc.includes("invoke('fs_copy'"), true)

  // Permanent Delete UI in tree.ts (context menu, Shift+Delete, mandatory confirmation, error handling)
  assert.equal(treeSrc.includes("id: 'delete-permanent'"), true)
  assert.equal(treeSrc.includes("label: t('explorer.menu.deletePermanently')"), true)
  assert.equal(treeSrc.includes("accel: 'Shift+Delete'"), true)
  assert.equal(treeSrc.includes("t('explorer.menu.moveToRecycleBin')"), true)
  assert.equal(treeSrc.includes("t('explorer.confirm.deletePermanentMultiDetail')"), true)
  assert.equal(treeSrc.includes("[t('explorer.menu.deletePermanently'), t('common.cancel')]"), true)
  assert.equal(treeSrc.includes('api.fs.deletePermanent('), true)

  // Full DnD hooks: external drop into tree, native outbound drag, Ctrl copy, 500ms auto-expand, 24px row fallback
  assert.equal(treeSrc.includes('handleExternalDragOver(x: number, y: number): boolean'), true)
  assert.equal(treeSrc.includes('clearExternalDrag(): void'), true)
  assert.equal(treeSrc.includes('handleExternalDrop(paths: string[], x: number, y: number): boolean'), true)
  assert.equal(/\bapi\.fs\s*\.\s*startDrag\(/.test(treeSrc), true)
  assert.equal(/\bapi\.fs\s*\.\s*copy\(/.test(treeSrc), true)
  assert.equal(treeSrc.includes('}, 500)'), true)
  assert.equal(treeSrc.includes('Math.round(raw) : 24'), true)

  // Editor drop & deleted-tab sync + Terminal pane/tabbar drop support
  assert.equal(hostSrc.includes('handlePathsDeleted('), true)
  assert.equal(hostSrc.includes("'byndery:paths-deleted'"), true)
  assert.equal(hostSrc.includes("this.el.addEventListener('drop'"), true)
  assert.equal(termSrc.includes('sendPaths(paths: string[]): void'), true)
  assert.equal(termSrc.includes('inRect(this.hostEl) || inRect(this.tabsEl)'), true)
})
