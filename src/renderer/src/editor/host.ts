// Editor host & mode registry wiring.
// Manages VS Code-parity tab lifecycle (preview promotion, left-zone pinned tabs,
// drag-and-drop reorder, batch close, closed-editor reopen stack, MRU Ctrl+Tab),
// virtual workbench tabs (byndery://settings, keybindings, schemes, extension, history),
// lazy Editor Mode loading, lossless BOM/EOL persistence, external reload & conflict
// resolution, --wait tracking, and Claude Code openDiff lifecycles.

import type {
  FileChange,
  MenuItem,
  OpenEditorInfo,
  SelectionSnapshot
} from '../../../shared/api'
import { onUiLocaleChange, t } from '../../../shared/i18n/index.ts'
import { basename, dirname, normalize, relative, relativeFrom } from '../../../shared/paths'
import type { Settings, SettingsState } from '../../../shared/settings'
import { api, Emitter, h } from '../bridge'
import { anchorFromElement } from '../context-menu'
import { fileIconFor, fileIconToneClass, svgIcon, type IconName } from '../icons'
import type { Keymap } from '../keymap'
import { revealInOsLabel, toOsPath } from '../pathbar'
import { SettingsEditorView } from '../settings/index'
import { HistoryOutputView } from '../settings/integrations-page'
import { KeybindingsView } from '../settings/keys-page'
import { ExtensionDetailView } from '../settings/packs-page'
import { SchemesView } from '../settings/schemes-page'
import {
  ClosedEditorsStack,
  countPinnedTabs,
  findReplaceablePreviewIndex,
  pinTabInList,
  promotePreviewTabs,
  reorderTabInZone,
  selectTabsForBatchClose,
  unpinTabInList,
  type BatchCloseKind
} from '../settings/workbench-model'
import { isDark, onThemeChange } from '../theme'
import { showToast } from '../toast'
import { isSelfOrDescendantPath, parseUriListPaths } from '../tree-dnd-model'
import {
  EditorModeRegistry,
  extensionOf,
  modeDisplayLabel,
  resolveTabDirtyChange,
  type EditorDocument,
  type EditorModeContribution,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext
} from './modes'
import { PREVIEW_MODES } from './modes/preview/index'

export interface TextEncodingSpec {
  id: string
  label: string
  shortLabel: string
  description: string
  bom: boolean
  aliases?: string[]
}

export const TEXT_ENCODINGS: readonly TextEncodingSpec[] = [
  { id: 'utf-8', label: 'UTF-8', shortLabel: 'UTF-8', get description() { return t('editor.encoding.desc.utf8') }, bom: false, aliases: ['utf8'] },
  { id: 'utf-8-bom', get label() { return t('editor.encoding.utf8Bom') }, shortLabel: 'UTF-8 BOM', get description() { return t('editor.encoding.desc.utf8Bom') }, bom: true, aliases: ['utf8bom'] },
  { id: 'utf-16le', label: 'UTF-16 LE', shortLabel: 'UTF-16 LE', get description() { return t('editor.encoding.desc.utf16le') }, bom: true, aliases: ['utf16le', 'ucs2'] },
  { id: 'utf-16le-nobom', get label() { return t('editor.encoding.utf16leNoBom') }, get shortLabel() { return t('editor.encoding.utf16leNoBom') }, get description() { return t('editor.encoding.desc.utf16leNoBom') }, bom: false, aliases: ['utf16le'] },
  { id: 'utf-16be', label: 'UTF-16 BE', shortLabel: 'UTF-16 BE', get description() { return t('editor.encoding.desc.utf16be') }, bom: true, aliases: ['utf16be'] },
  { id: 'utf-16be-nobom', get label() { return t('editor.encoding.utf16beNoBom') }, get shortLabel() { return t('editor.encoding.utf16beNoBom') }, get description() { return t('editor.encoding.desc.utf16beNoBom') }, bom: false, aliases: ['utf16be'] },
  { id: 'gb18030', label: 'GB18030', shortLabel: 'GB18030', get description() { return t('editor.encoding.desc.gb18030') }, bom: false, aliases: ['chinese', 'zh', 'cn'] },
  { id: 'gbk', label: 'GBK', shortLabel: 'GBK', get description() { return t('editor.encoding.desc.gbk') }, bom: false, aliases: ['cp936', 'gb2312', 'chinese', 'zh'] },
  { id: 'big5', label: 'Big5', shortLabel: 'Big5', get description() { return t('editor.encoding.desc.big5') }, bom: false, aliases: ['cp950', 'chinese', 'zh-tw'] },
  { id: 'shift-jis', label: 'Shift-JIS', shortLabel: 'Shift-JIS', get description() { return t('editor.encoding.desc.shiftJis') }, bom: false, aliases: ['sjis', 'cp932', 'japanese', 'ja'] },
  { id: 'euc-jp', label: 'EUC-JP', shortLabel: 'EUC-JP', get description() { return t('editor.encoding.desc.eucJp') }, bom: false, aliases: ['japanese', 'ja'] },
  { id: 'euc-kr', label: 'EUC-KR', shortLabel: 'EUC-KR', get description() { return t('editor.encoding.desc.eucKr') }, bom: false, aliases: ['cp949', 'korean', 'ko'] },
  { id: 'windows-1252', label: 'Windows-1252', shortLabel: 'Windows-1252', get description() { return t('editor.encoding.desc.windows1252') }, bom: false, aliases: ['cp1252', 'ansi', 'western'] },
  { id: 'windows-1251', label: 'Windows-1251', shortLabel: 'Windows-1251', get description() { return t('editor.encoding.desc.windows1251') }, bom: false, aliases: ['cp1251', 'cyrillic'] },
  { id: 'iso-8859-1', label: 'ISO-8859-1', shortLabel: 'ISO-8859-1', get description() { return t('editor.encoding.desc.iso88591') }, bom: false, aliases: ['latin1'] },
  { id: 'iso-8859-2', label: 'ISO-8859-2', shortLabel: 'ISO-8859-2', get description() { return t('editor.encoding.desc.iso88592') }, bom: false, aliases: ['latin2'] }
]

const ENCODING_ALIAS_MAP: Record<string, string> = {
  utf8: 'utf-8',
  'utf-8': 'utf-8',
  utf8bom: 'utf-8-bom',
  'utf-8-bom': 'utf-8-bom',
  utf16le: 'utf-16le',
  'utf-16le': 'utf-16le',
  'utf-16le-nobom': 'utf-16le-nobom',
  utf16be: 'utf-16be',
  'utf-16be': 'utf-16be',
  'utf-16be-nobom': 'utf-16be-nobom',
  gb18030: 'gb18030',
  gbk: 'gbk',
  cp936: 'gbk',
  gb2312: 'gbk',
  big5: 'big5',
  cp950: 'big5',
  'shift-jis': 'shift-jis',
  shift_jis: 'shift-jis',
  sjis: 'shift-jis',
  cp932: 'shift-jis',
  'euc-jp': 'euc-jp',
  euc_jp: 'euc-jp',
  'euc-kr': 'euc-kr',
  euc_kr: 'euc-kr',
  cp949: 'euc-kr',
  'windows-1252': 'windows-1252',
  cp1252: 'windows-1252',
  'windows-1251': 'windows-1251',
  cp1251: 'windows-1251',
  'iso-8859-1': 'iso-8859-1',
  latin1: 'iso-8859-1',
  'iso-8859-2': 'iso-8859-2',
  latin2: 'iso-8859-2'
}

export function canonicalEncodingId(encoding?: string, bom?: boolean): string {
  const raw = (encoding ?? '').trim().toLowerCase()
  const mapped = ENCODING_ALIAS_MAP[raw] ?? (raw || 'utf-8')
  if (mapped === 'utf-8' && bom) return 'utf-8-bom'
  if (mapped === 'utf-16le' && bom === false) return 'utf-16le-nobom'
  if (mapped === 'utf-16be' && bom === false) return 'utf-16be-nobom'
  return mapped
}

export function encodingSpecById(id: string): TextEncodingSpec | undefined {
  const norm = ENCODING_ALIAS_MAP[id.trim().toLowerCase()] ?? id.trim().toLowerCase()
  return TEXT_ENCODINGS.find((e) => e.id === norm)
}

export function formatEncodingDisplay(encoding?: string, bom?: boolean): string {
  const id = canonicalEncodingId(encoding, bom)
  const spec = TEXT_ENCODINGS.find((e) => e.id === id)
  if (spec) return spec.shortLabel
  const base = (encoding || 'UTF-8').toUpperCase()
  return bom ? `${base} BOM` : base
}

export interface EditorFormatInfo {
  path: string
  title: string
  untitled: boolean
  encodingId: string
  encodingLabel: string
  bom: boolean
  eol: '\n' | '\r\n' | '\r'
  canReopenWithEncoding: boolean
  canSaveWithEncoding: boolean
  canChangeEol: boolean
}

function modeIconFor(modeId: string): IconName {
  switch (modeId) {
    case 'code':
      return 'code'
    case 'markdown':
      return 'eye'
    case 'log-studio':
      return 'fileLog'
    case 'config-inspector':
      return 'inspector'
    case 'cert-inspector':
      return 'fileCert'
    case 'delimited':
    case 'csv-preview':
    case 'workbook':
      return 'table'
    case 'vector-diagram':
      return 'diagram'
    case 'notebook':
      return 'fileNotebook'
    case 'hex-preview':
      return 'fileBinary'
    case 'document':
    case 'pdf':
    case 'epub':
      return 'book'
    case 'presentation':
      return 'fileSlide'
    case 'geo':
      return 'map'
    case 'pim':
      return 'calendar'
    case 'patch':
      return 'diff'
    default:
      return 'layers'
  }
}

export interface OpenOptions {
  line?: number
  col?: number
  pin?: boolean
  pinned?: boolean
  mode?: string
  waitId?: string
  section?: string
}

export interface OpenDiffRequest {
  tabName: string
  filePath: string
  originalText: string
  proposedText: string
  source: 'claude' | 'mcp' | 'cli' | 'git' | 'session' | 'conflict'
  editable?: boolean
  waitId?: string
  staged?: boolean
  gitRoot?: string
  gitRelPath?: string
  leftLabel?: string
  rightLabel?: string
}

export interface WorkbenchTabBridge {
  getSettingsState: () => SettingsState
  getActiveProfileId: () => string
  keymap: Keymap
  onOpenNewWindow: (profileId: string) => void
  onOpenTab?: (profileId: string, elevated: boolean) => void
  onPasteToTerminal?: (command: string) => void
  onPacksChanged?: () => void
}

interface EditorTab {
  id: number
  doc: EditorDocument
  modeId: string
  instance: EditorModeInstance | null
  mounted: boolean
  keepAliveHostEl?: HTMLDivElement
  stashed: unknown
  preview: boolean
  pinned: boolean
  dirty: boolean
  closed: boolean
  virtualUri?: string
  customTitle?: string
  customTitleSpec?: { kind: 'extension'; name: string } | { kind: 'history'; command: string }
  pendingSection?: string
  el: HTMLDivElement
  waitIds: Set<string>
  diffResolved: boolean
  prevDiskText: string | null
  lastSavedSig?: string
  reloadSeq: number
  explicitEncoding?: string
  deletedOnDisk: boolean
  unreadableOnDisk?: 'binary' | 'too-large' | 'permission' | 'directory' | 'error'
  conflictMeta?: { mtime: number; bom: boolean; eol: '\n' | '\r\n' | '\r'; encoding?: string }
  externalNoticeTimer?: number
  externalNoticeVisible: boolean
}

const EXTERNAL_NOTICE_MS = 6500
const EDITABLE_BINARY_MODES = new Set(['workbook', 'document', 'presentation', 'pdf'])

export function isVirtualUri(path: string): boolean {
  return /^byndery:\/\//i.test(path.trim())
}

function normalizeVirtualUri(raw: string): string {
  const trimmed = raw.trim()
  const qIdx = trimmed.indexOf('?')
  return qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed
}

function byteSignature(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const len = bytes.byteLength
  const step = len > 2 * 1024 * 1024 ? Math.max(1, Math.floor(len / (1024 * 1024))) : 1
  for (let i = 0; i < len; i += step) {
    const b = bytes[i]
    h1 ^= b
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= b + (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${len}:${h1 >>> 0}:${h2 >>> 0}`
}

function replaceExtension(filePath: string, newExt: string): string {
  const cleanExt = newExt.replace(/^\./, '')
  const slash = filePath.lastIndexOf('/')
  const dot = filePath.lastIndexOf('.')
  if (dot > slash + 1) return `${filePath.slice(0, dot)}.${cleanExt}`
  return `${filePath}.${cleanExt}`
}

function isLockFileTouchFor(changedPath: string, targetPath: string): boolean {
  if (dirname(changedPath) !== dirname(targetPath)) return false
  const changedBase = basename(changedPath)
  if (!changedBase.startsWith('~$') && !changedBase.startsWith('.~lock.')) return false
  const targetBase = basename(targetPath).toLowerCase()
  const lowerChanged = changedBase.toLowerCase()
  if (lowerChanged === `~$${targetBase}` || lowerChanged === `.~lock.${targetBase}#`) return true
  const dot = targetBase.lastIndexOf('.')
  const stem = dot > 0 ? targetBase.slice(0, dot) : targetBase
  const ext = dot > 0 ? targetBase.slice(dot) : ''
  if (stem.length >= 8 && lowerChanged === `~$${stem.slice(2)}${ext}`) return true
  if (stem.length === 7 && lowerChanged === `~$${stem.slice(1)}${ext}`) return true
  return false
}

function isDelimitedPath(path: string): boolean {
  return /^(csv|tsv|psv|tab)$/i.test(extensionOf(path))
}

function saveFiltersForExt(ext: string): { name: string; extensions: string[] }[] | undefined {
  switch (ext.toLowerCase()) {
    case 'xlsx':
    case 'xlsm':
    case 'xlsb':
    case 'xls':
    case 'ods':
      return [
        { name: t('editor.filter.excelWorkbook'), extensions: ['xlsx'] },
        { name: t('editor.filter.excelMacroWorkbook'), extensions: ['xlsm'] },
        { name: 'CSV', extensions: ['csv'] }
      ]
    case 'docx':
    case 'docm':
    case 'dotx':
    case 'dotm':
    case 'doc':
    case 'odt':
    case 'rtf':
      return [
        { name: t('editor.filter.wordDocument'), extensions: ['docx'] },
        { name: t('editor.filter.rtf'), extensions: ['rtf'] },
        { name: t('editor.mode.markdown'), extensions: ['md'] },
        { name: 'HTML', extensions: ['html'] }
      ]
    case 'pptx':
    case 'pptm':
    case 'ppsx':
    case 'potx':
    case 'ppt':
    case 'odp':
      return [{ name: t('editor.filter.powerpointPresentation'), extensions: ['pptx'] }]
    case 'pdf':
      return [{ name: t('editor.filter.pdfDocument'), extensions: ['pdf'] }]
    default:
      return undefined
  }
}

function samePath(a: string, b: string): boolean {
  if (isVirtualUri(a) || isVirtualUri(b)) {
    return normalizeVirtualUri(a).toLowerCase() === normalizeVirtualUri(b).toLowerCase()
  }
  const na = normalize(a)
  const nb = normalize(b)
  return api.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function isMarkdownPath(path: string): boolean {
  return /^(md|markdown|mdx)$/i.test(extensionOf(path))
}

function normalizeRequestedMode(
  mode?: string,
  filePath = ''
): {
  modeId?: string
  mdView?: 'visual' | 'split' | 'source'
  wbView?: 'grid' | 'split' | 'source'
  preferPreview?: boolean
} {
  if (!mode || mode === 'default') return {}
  const lower = mode.toLowerCase()
  if (lower === 'code') return { modeId: 'code' }
  if (lower === 'delimited') return { modeId: 'delimited' }
  if (lower === 'source') {
    if (isMarkdownPath(filePath)) return { modeId: 'markdown', mdView: 'source' }
    if (isDelimitedPath(filePath)) return { modeId: 'delimited', wbView: 'source' }
    return { modeId: 'code' }
  }
  if (lower === 'visual' || lower === 'grid') {
    if (isDelimitedPath(filePath)) return { modeId: 'delimited', wbView: 'grid' }
    return { modeId: 'markdown', mdView: 'visual' }
  }
  if (lower === 'markdown') return { modeId: 'markdown' }
  if (lower === 'split') {
    if (isDelimitedPath(filePath)) return { modeId: 'delimited', wbView: 'split' }
    return { modeId: 'markdown', mdView: 'split' }
  }
  if (lower === 'hex' || lower === 'hex-preview' || lower === 'binary') return { modeId: 'hex-preview' }
  if (lower === 'csv-preview') return { modeId: 'csv-preview' }
  if (lower === 'table' || lower === 'csv') return { modeId: 'delimited', wbView: 'grid' }
  if (lower === 'preview') return { preferPreview: true }
  return { modeId: lower }
}

function guessLanguageId(path: string, modeId: string): string | undefined {
  if (modeId === 'workbench-view') return undefined
  if (modeId === 'diff') return 'diff'
  if (modeId === 'notebook') return 'json'
  if (
    modeId === 'workbook' ||
    modeId === 'delimited' ||
    modeId === 'document' ||
    modeId === 'presentation' ||
    modeId === 'pdf' ||
    modeId === 'cloud-shortcut' ||
    modeId === 'vector-diagram'
  ) {
    return extensionOf(path) || modeId
  }
  const ext = extensionOf(path)
  if (!ext) return undefined
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown'
  if (ext === 'ts' || ext === 'mts' || ext === 'cts') return 'typescript'
  if (ext === 'tsx') return 'typescriptreact'
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return 'javascript'
  if (ext === 'jsx') return 'javascriptreact'
  if (ext === 'rs') return 'rust'
  if (ext === 'py') return 'python'
  if (ext === 'json' || ext === 'jsonc') return 'json'
  if (ext === 'yml' || ext === 'yaml') return 'yaml'
  return ext
}

export class EditorArea {
  readonly registry = new EditorModeRegistry()

  readonly onVisibility = new Emitter<boolean>()
  readonly onSend = new Emitter<string>()
  readonly onSelectionChange = new Emitter<SelectionSnapshot | null>()
  readonly onTabsChange = new Emitter<OpenEditorInfo[]>()
  readonly onFormatChange = new Emitter<EditorFormatInfo | null>()
  readonly onOpenInIde = new Emitter<{ path: string; line?: number; col?: number }>()
  readonly onRevealInTree = new Emitter<string>()

  private readonly tabs: EditorTab[] = []
  private readonly mruIds: number[] = []
  private mruCycleSnapshot: number[] | null = null
  private mruCycleIdx = 0
  private readonly closedEditorsStack = new ClosedEditorsStack(30)

  private active: EditorTab | null = null
  private nextTabId = 1
  private untitledCount = 0
  private activateSeq = 0
  private suppressTabClick = false
  private readonly opening = new Map<string, Promise<void>>()
  private readonly watchedFiles = new Set<string>()
  private workbenchBridge: WorkbenchTabBridge | null = null

  private readonly noticeEl: HTMLDivElement
  private readonly modeMountEl: HTMLDivElement
  private readonly ephemeralMountEl: HTMLDivElement
  private readonly emptyEl: HTMLDivElement
  private readonly modeToolbarSlot: HTMLDivElement
  private readonly modeSwitcherEl: HTMLDivElement
  private readonly moreBtn: HTMLButtonElement
  private readonly overflowBtn: HTMLButtonElement
  private verticalTabs = false

  private readonly unsubTheme: () => void
  private readonly unsubLocale: () => void
  private readonly onBeforeUnload: () => void
  private readonly onKeyUpResetMru: (e: KeyboardEvent) => void
  private readonly onTreePathsDeleted: (e: Event) => void

  constructor(
    private readonly el: HTMLElement,
    private readonly tabsEl: HTMLElement,
    private readonly hostEl: HTMLElement,
    private readonly toolbarEl: HTMLElement,
    private readonly railEl: HTMLElement,
    private readonly statusEl: HTMLElement,
    private readonly root: () => string,
    private readonly settings: () => Settings,
    private readonly onGitMutated?: () => void,
    workbenchBridge?: WorkbenchTabBridge
  ) {
    this.workbenchBridge = workbenchBridge ?? null
    this.registerBuiltinModes()

    this.tabsEl.setAttribute('role', 'tablist')
    this.tabsEl.setAttribute('aria-label', t('editor.tabs.openEditors'))
    this.tabsEl.addEventListener('keydown', (e) => this.handleTablistKeydown(e))

    // Horizontal mouse-wheel scrolling on #editor-tabs (only in horizontal tab layout)
    const tabHeaderEl = this.tabsEl.parentElement ?? this.tabsEl
    tabHeaderEl.addEventListener(
      'wheel',
      (e) => {
        if (this.verticalTabs) return
        if (this.tabsEl.scrollWidth <= this.tabsEl.clientWidth) return
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault()
          this.tabsEl.scrollLeft += e.deltaY
        }
      },
      { passive: false }
    )

    // Double-clicking empty space on #editor-tabs creates a new untitled tab
    tabHeaderEl.addEventListener('dblclick', (e) => {
      const target = e.target as HTMLElement | null
      if (!target || target.closest('.tab, button, input, select')) return
      e.preventDefault()
      void this.newUntitled()
    })

    // Open-editors overflow menu button (only shown when horizontal tabs overflow)
    this.overflowBtn = h('button', 'icon-btn ed-tabs-overflow-btn')
    this.overflowBtn.type = 'button'
    this.overflowBtn.title = t('editor.tabs.showOpenEditors')
    this.overflowBtn.setAttribute('aria-label', t('editor.tabs.showOpenEditors'))
    this.overflowBtn.hidden = true
    this.overflowBtn.append(svgIcon('chevronDown', 'ic'))
    this.overflowBtn.addEventListener('click', () => void this.openOverflowMenu())

    if (this.tabsEl.parentElement) {
      this.tabsEl.parentElement.insertBefore(this.overflowBtn, this.toolbarEl)
    }
    new ResizeObserver(() => this.syncOverflowButton()).observe(this.tabsEl)

    try {
      this.verticalTabs = localStorage.getItem('byndery.editor.tabLayout') === 'vertical'
    } catch {
      this.verticalTabs = false
    }
    this.applyTabLayoutState()

    // Partition hostEl so modes never overwrite notice or empty/unreadable states.
    this.hostEl.classList.add('ed-host-root')
    this.noticeEl = h('div', 'ed-notice')
    this.noticeEl.hidden = true
    this.modeMountEl = h('div', 'ed-mode-mount')
    this.ephemeralMountEl = h('div', 'ed-ephemeral-slot')
    this.modeMountEl.append(this.ephemeralMountEl)
    this.emptyEl = h('div', 'ed-empty')
    this.emptyEl.hidden = true
    this.hostEl.replaceChildren(this.noticeEl, this.modeMountEl, this.emptyEl)

    this.toolbarEl.classList.add('ed-toolbar-root')
    this.modeToolbarSlot = h('div', 'ed-mode-toolbar')
    this.modeSwitcherEl = h('div', 'ed-mode-switcher')
    this.modeSwitcherEl.hidden = true
    this.moreBtn = h('button', 'icon-btn ed-more-btn')
    this.moreBtn.type = 'button'
    this.moreBtn.title = t('editor.host.moreActions')
    this.moreBtn.setAttribute('aria-label', t('editor.host.moreActions'))
    this.moreBtn.setAttribute('aria-haspopup', 'menu')
    this.moreBtn.hidden = true
    this.moreBtn.append(svgIcon('more', 'ic'))
    this.moreBtn.addEventListener('click', () => void this.openEditorMoreMenu())
    this.toolbarEl.replaceChildren(this.modeToolbarSlot, this.modeSwitcherEl, this.moreBtn)

    // Keep editor header clutter-free if an active mode provides its own More menu trigger
    new MutationObserver(() => this.syncMoreButtonVisibility()).observe(this.modeToolbarSlot, {
      childList: true,
      subtree: true
    })

    this.railEl.hidden = true

    this.el.addEventListener('byndery:open-in-ide', (ev) => {
      const detail = (ev as CustomEvent<{ path: string; line?: number; col?: number }>).detail
      if (detail?.path) this.onOpenInIde.emit(detail)
    })

    this.unsubTheme = onThemeChange(() => this.applySettings())
    this.unsubLocale = onUiLocaleChange(() => this.refreshLocale())

    this.onBeforeUnload = () => {
      for (const tab of this.tabs) {
        this.finalizeExternalHandles(tab)
      }
    }
    window.addEventListener('beforeunload', this.onBeforeUnload)

    this.onKeyUpResetMru = (e: KeyboardEvent) => {
      if (e.key === 'Control' || e.key === 'Meta') {
        this.mruCycleSnapshot = null
      }
    }
    window.addEventListener('keyup', this.onKeyUpResetMru)

    this.onTreePathsDeleted = (ev: Event) => {
      const detail = (ev as CustomEvent<{ paths?: string[] }>).detail
      if (detail?.paths?.length) {
        this.handlePathsDeleted(detail.paths)
      }
    }
    window.addEventListener('byndery:paths-deleted', this.onTreePathsDeleted)

    // Accept HTML5 file drops onto the Editor tab bar or pane to open files directly.
    const hasFileDragPayload = (dt: DataTransfer | null): boolean => {
      if (!dt) return false
      const types = Array.from(dt.types ?? [])
      return (
        types.includes('application/x-byndery-paths') ||
        types.includes('text/uri-list') ||
        types.includes('Files')
      )
    }

    this.el.addEventListener('dragover', (e) => {
      if (!hasFileDragPayload(e.dataTransfer)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      this.el.classList.add('drop-target')
    })

    this.el.addEventListener('dragleave', (e) => {
      const next = e.relatedTarget as Node | null
      if (!next || !this.el.contains(next)) {
        this.el.classList.remove('drop-target')
      }
    })

    this.el.addEventListener('drop', (e) => {
      this.el.classList.remove('drop-target')
      const dt = e.dataTransfer
      if (!dt) return
      let paths: string[] = []
      const inner = dt.getData('application/x-byndery-paths')
      if (inner) {
        try {
          const parsed = JSON.parse(inner)
          if (Array.isArray(parsed)) {
            paths = parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(normalize)
          }
        } catch {
          // Ignore malformed internal drag payload.
        }
      } else {
        paths = parseUriListPaths(dt.getData('text/uri-list'))
      }
      if (!paths.length) return
      e.preventDefault()
      e.stopPropagation()
      void (async () => {
        for (const p of paths) {
          const st = await api.fs.stat(p).catch(() => null)
          if (st?.dir) continue
          await this.open(p, { pin: true })
        }
      })()
    })

    this.renderEmptyState()
  }

  setWorkbenchBridge(bridge: WorkbenchTabBridge): void {
    this.workbenchBridge = bridge
  }

  private registerBuiltinModes(): void {
    const workbenchDescriptor: EditorModeContribution = {
      id: 'workbench-view',
      label: 'Workbench View',
      getLabel: () => t('editor.mode.workbenchView'),
      kind: 'text',
      priority: 300,
      matches: (path) => isVirtualUri(path),
      load: async () => (ctx) => this.createVirtualWorkbenchInstance(ctx)
    }

    const diffDescriptor: EditorModeContribution = {
      id: 'diff',
      label: 'Diff Review',
      getLabel: () => t('editor.mode.diff'),
      kind: 'text',
      priority: 200,
      matches: (_path, _ext, doc) => !!doc?.diff,
      load: async () => (await import('./modes/diff')).createDiffMode
    }

    const cloudShortcutDescriptor: EditorModeContribution = {
      id: 'cloud-shortcut',
      label: 'Cloud Shortcut',
      getLabel: () => t('editor.mode.cloudShortcut'),
      kind: 'text',
      priority: 120,
      matches: (_path, ext, doc) =>
        doc?.kind !== 'binary' &&
        /^(gdoc|gsheet|gslides|gdraw|gform|gmap|gsite|gscript)$/i.test(ext),
      load: async () => (await import('./modes/office/cloud-shortcut')).createCloudShortcutMode
    }

    const delimitedDescriptor: EditorModeContribution = {
      id: 'delimited',
      label: 'Delimited Table',
      getLabel: () => t('editor.mode.delimited'),
      kind: 'text',
      priority: 120,
      matches: (_path, ext, doc) => doc?.kind !== 'binary' && /^(csv|tsv|psv|tab)$/i.test(ext),
      load: async () => (await import('./modes/delimited/index')).createDelimitedMode
    }

    const workbookDescriptor: EditorModeContribution = {
      id: 'workbook',
      label: 'Workbook',
      getLabel: () => t('editor.mode.workbook'),
      kind: 'binary',
      priority: 120,
      matches: (_path, ext) => /^(xlsx|xlsm|xlsb|xls|ods)$/i.test(ext),
      load: async () => (await import('./modes/office/index')).createOfficeWorkbookMode
    }

    const documentDescriptor: EditorModeContribution = {
      id: 'document',
      label: 'Document',
      getLabel: () => t('editor.mode.document'),
      kind: 'binary',
      priority: 120,
      matches: (_path, ext) => /^(docx|docm|dotx|dotm|doc|odt|rtf)$/i.test(ext),
      fileKindFor: (_path, ext) => (ext.toLowerCase() === 'rtf' ? 'text' : 'binary'),
      load: async () => (await import('./modes/office/index')).createOfficeDocumentMode
    }

    const presentationDescriptor: EditorModeContribution = {
      id: 'presentation',
      label: 'Presentation',
      getLabel: () => t('editor.mode.presentation'),
      kind: 'binary',
      priority: 120,
      matches: (_path, ext) => /^(pptx|pptm|ppsx|potx|ppt|odp)$/i.test(ext),
      load: async () => (await import('./modes/office/index')).createOfficePresentationMode
    }

    const pdfDescriptor: EditorModeContribution = {
      id: 'pdf',
      label: 'PDF',
      getLabel: () => t('editor.mode.pdf'),
      kind: 'binary',
      priority: 120,
      matches: (_path, ext) => ext.toLowerCase() === 'pdf',
      load: async () => (await import('./modes/pdf/index')).createPdfMode
    }

    const notebookDescriptor: EditorModeContribution = {
      id: 'notebook',
      label: 'Jupyter Notebook',
      getLabel: () => t('editor.mode.notebook'),
      kind: 'text',
      priority: 115,
      matches: (_path, ext, doc) => !doc?.diff && doc?.kind !== 'binary' && ext.toLowerCase() === 'ipynb',
      load: async () => (await import('./modes/notebook/index')).createNotebookMode
    }

    const vectorDiagramDescriptor: EditorModeContribution = {
      id: 'vector-diagram',
      label: 'SVG & Mermaid Studio',
      getLabel: () => t('editor.mode.vectorDiagram'),
      kind: 'text',
      priority: 110,
      matches: (_path, ext, doc) =>
        !doc?.diff && doc?.kind !== 'binary' && /^(svg|mmd|mermaid)$/i.test(ext),
      load: async () => (await import('./modes/vector-diagram/index')).createVectorDiagramMode
    }

    const markdownDescriptor: EditorModeContribution = {
      id: 'markdown',
      label: 'Markdown',
      getLabel: () => t('editor.mode.markdown'),
      kind: 'text',
      priority: 100,
      matches: (_path, ext, doc) => doc?.kind !== 'binary' && /^(md|markdown|mdx)$/i.test(ext),
      load: async () => (await import('./modes/markdown/index')).createMarkdownMode
    }

    const codeDescriptor: EditorModeContribution = {
      id: 'code',
      label: 'Source Code',
      getLabel: () => t('editor.mode.code'),
      kind: 'text',
      priority: 0,
      matches: (_path, _ext, doc) => doc?.kind !== 'binary',
      load: async () => (await import('./modes/code')).createCodeMode
    }

    this.registry.register(workbenchDescriptor)
    this.registry.register(diffDescriptor)
    this.registry.register(cloudShortcutDescriptor)
    this.registry.register(delimitedDescriptor)
    this.registry.register(workbookDescriptor)
    this.registry.register(documentDescriptor)
    this.registry.register(presentationDescriptor)
    this.registry.register(pdfDescriptor)
    this.registry.register(notebookDescriptor)
    this.registry.register(vectorDiagramDescriptor)
    this.registry.register(markdownDescriptor)
    this.registry.register(codeDescriptor)
    for (const previewMode of PREVIEW_MODES) {
      this.registry.register(previewMode)
    }
  }

  private createVirtualWorkbenchInstance(ctx: ModeHostContext): EditorModeInstance {
    const uri = normalizeVirtualUri(ctx.doc.path)
    const tab = this.tabs.find((t) => t.doc === ctx.doc) ?? null
    const bridge = this.workbenchBridge

    let rootEl: HTMLElement = h('div')
    let focusFn = (): void => {}
    let actionFn = (_actionId: string): boolean => false
    let syncFn = (): void => {}
    let disposeFn = (): void => {}

    if (uri.toLowerCase() === 'byndery://settings' && bridge) {
      const view = new SettingsEditorView({
        getExternalState: bridge.getSettingsState,
        getActiveProfileId: bridge.getActiveProfileId,
        keymap: bridge.keymap,
        onOpenFile: (p) => void this.open(p, { pin: true }),
        onOpenNewWindow: bridge.onOpenNewWindow,
        onOpenTab: bridge.onOpenTab,
        onOpenKeybindingsTab: () => void this.openWorkbenchTab('byndery://keybindings', { pin: true }),
        onOpenSchemesTab: () => void this.openWorkbenchTab('byndery://schemes', { pin: true })
      })
      rootEl = view.el
      focusFn = () => view.focus()
      syncFn = () => view.syncAll()
      disposeFn = () => view.dispose()
      actionFn = (act) => {
        if (act.startsWith('navigate:')) {
          view.navigate(act.slice(9))
          return true
        }
        return false
      }
      if (tab?.pendingSection) {
        const sec = tab.pendingSection
        tab.pendingSection = undefined
        requestAnimationFrame(() => view.navigate(sec))
      }
    } else if (uri.toLowerCase() === 'byndery://keybindings' && bridge) {
      const isKeyMod = (st: SettingsState, id: string): boolean => {
        const u = (st.user.keys as Record<string, string[] | undefined> | undefined)?.[id]
        if (u === undefined) return false
        const def = bridge.keymap.get(id)?.keys ?? []
        return JSON.stringify(u) !== JSON.stringify(def)
      }
      const view = new KeybindingsView({
        getState: bridge.getSettingsState,
        keymap: bridge.keymap,
        setKeyOverride: (id, chords) => void api.settings.set(['keys', id], chords),
        resetKeyOverride: (id) => void api.settings.reset(['keys', id]),
        resetAllKeys: () => void api.settings.reset(['keys']),
        isModified: isKeyMod,
        onOpenJson: () => {
          const file = bridge.getSettingsState().file
          if (file) void this.open(file, { pin: true })
        }
      })
      rootEl = view.el
      focusFn = () => view.focus()
      syncFn = () => view.sync(bridge.getSettingsState())
    } else if (uri.toLowerCase() === 'byndery://schemes' && bridge) {
      const view = new SchemesView({
        getState: bridge.getSettingsState,
        getActiveProfileId: bridge.getActiveProfileId,
        setSetting: (p, v) => void api.settings.set(p, v),
        resetSetting: (p) => void api.settings.reset(p),
        onImportWindowsTerminal: async () => {
          const res = await api.settings.importWindowsTerminal()
          if (!res || !res.schemes.length) {
            showToast(t('editor.host.noWtSchemes'), 'info')
            return
          }
          const cur = { ...(bridge.getSettingsState().effective.schemes ?? {}) }
          for (const s of res.schemes) {
            cur[`${s.id}-wt`] = { ...s, id: `${s.id}-wt`, builtIn: false }
          }
          await api.settings.set(['schemes'], cur)
          showToast(t('editor.host.importedWtSchemes', { count: res.schemes.length }), 'success')
        }
      })
      rootEl = view.el
      focusFn = () => view.focus()
      syncFn = () => view.sync(bridge.getSettingsState())
    } else if (/^byndery:\/\/extension\//i.test(uri)) {
      const packId = uri.slice('byndery://extension/'.length)
      const view = new ExtensionDetailView({
        packId,
        getState: () =>
          bridge?.getSettingsState() ?? {
            effective: this.settings(),
            user: {},
            profiles: [],
            file: ''
          },
        onTitleResolved: (name) => {
          if (tab) {
            tab.customTitleSpec = { kind: 'extension', name }
            this.renderTab(tab)
            this.emitTabs()
          }
        },
        onOpenSettingsSection: (sec) => void this.openWorkbenchTab('byndery://settings', { pin: true, section: sec }),
        onOpenSchemes: () => void this.openWorkbenchTab('byndery://schemes', { pin: true }),
        onOpenNewWindow: (pid) => bridge?.onOpenNewWindow(pid),
        onPacksChanged: () => bridge?.onPacksChanged?.()
      })
      rootEl = view.el
      syncFn = () => view.sync()
      disposeFn = () => view.dispose()
    } else if (/^byndery:\/\/history\//i.test(uri)) {
      const entryId = Number(uri.slice('byndery://history/'.length))
      const view = new HistoryOutputView(
        entryId,
        (shortCmd) => {
          if (tab) {
            tab.customTitleSpec = { kind: 'history', command: shortCmd }
            this.renderTab(tab)
            this.emitTabs()
          }
        },
        bridge?.onPasteToTerminal
      )
      rootEl = view.el
    }

    return {
      modeId: 'workbench-view',
      readOnly: true,
      keepAlive: true,
      mount(container) {
        container.replaceChildren(rootEl)
      },
      reactivate() {
        syncFn()
      },
      unmount() {
        rootEl.remove()
      },
      dispose() {
        disposeFn()
      },
      focus() {
        focusFn()
      },
      getText: () => '',
      markSaved: () => {},
      applyExternalChange: () => {},
      configure() {
        syncFn()
      },
      goto: () => {},
      getSelectionRange: () => null,
      getCommands: () => [],
      handleAction: (id) => actionFn(id),
      stashState: () => null,
      restoreState: () => {}
    }
  }

  // ── Getters ────────────────────────────────────────────────────────────────

  get visible(): boolean {
    return !this.el.hidden
  }

  get activePath(): string | null {
    const tab = this.active
    if (!tab) return null
    if (tab.virtualUri) return null
    if (tab.doc.diff) return tab.doc.diff.filePath || null
    if (tab.doc.untitled) return null
    return tab.doc.path
  }

  get activeSelection(): SelectionSnapshot | null {
    return this.buildSelectionSnapshot()
  }

  get canReopenClosed(): boolean {
    return !this.closedEditorsStack.isEmpty
  }

  getActiveFormatInfo(): EditorFormatInfo | null {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.diff) return null
    const isText = tab.doc.kind === 'text' && !tab.doc.unreadable
    const canReopenBinaryAsText =
      !tab.doc.untitled &&
      (tab.modeId === 'hex-preview' || tab.doc.unreadable === 'binary')
    if (!isText && !canReopenBinaryAsText) return null

    const rawEnc =
      tab.doc.encoding ||
      (typeof tab.doc.probe?.metadata?.encoding === 'string' ? tab.doc.probe.metadata.encoding : '') ||
      'utf-8'
    const encodingId = canonicalEncodingId(rawEnc, tab.doc.bom)
    const encodingLabel = formatEncodingDisplay(rawEnc, tab.doc.bom)
    return {
      path: tab.doc.path,
      title: this.titleOf(tab),
      untitled: !!tab.doc.untitled,
      encodingId,
      encodingLabel,
      bom: !!tab.doc.bom,
      eol: tab.doc.eol ?? '\n',
      canReopenWithEncoding: !tab.doc.untitled,
      canSaveWithEncoding: isText && !tab.instance?.readOnly,
      canChangeEol: isText && !tab.instance?.readOnly
    }
  }

  async reopenWithEncoding(encodingId: string): Promise<boolean> {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.diff || tab.doc.untitled) return false

    const spec = encodingSpecById(encodingId)
    const targetId = spec?.id ?? encodingId
    const targetLabel = spec?.label ?? encodingId.toUpperCase()

    if (this.isTabDirty(tab)) {
      const choice = await api.confirm(
        t('editor.encoding.reopenConfirmTitle', { title: this.titleOf(tab), encoding: targetLabel }),
        t('editor.encoding.reopenConfirmBody'),
        [t('editor.encoding.reopenAction'), t('common.cancel')]
      )
      if (choice !== 0) return false
    }

    tab.reloadSeq++
    try {
      const r = await api.fs.read(tab.doc.path, { encoding: targetId, allowLarge: true })
      if (r.text == null) {
        showToast(t('editor.encoding.decodeError', { title: this.titleOf(tab), encoding: targetLabel }), 'error', {
          detail: r.reason ? t('editor.encoding.reasonDetail', { reason: r.reason }) : undefined
        })
        return false
      }

      tab.reloadSeq++
      const wasBinaryOrUnreadable = tab.doc.kind === 'binary' || !!tab.doc.unreadable
      tab.doc.kind = 'text'
      tab.doc.unreadable = undefined
      tab.doc.encoding = r.encoding ?? targetId
      tab.explicitEncoding = targetId
      tab.doc.bom = r.bom ?? (spec?.bom ?? false)
      tab.doc.eol = r.eol ?? '\n'
      tab.doc.mtime = r.mtime
      tab.doc.text = r.text
      tab.doc.savedText = r.text
      tab.doc.conflict = undefined
      tab.conflictMeta = undefined
      tab.deletedOnDisk = false
      tab.unreadableOnDisk = undefined
      tab.dirty = false
      this.clearExternalNotice(tab)

      if (wasBinaryOrUnreadable || tab.modeId === 'hex-preview') {
        this.disposeTabInstance(tab)
        tab.stashed = undefined
        tab.modeId = 'code'
        this.active = null
        await this.activate(tab)
      } else {
        if (tab.instance?.readOnly && tab.instance.reloadExternal) {
          tab.instance.reloadExternal(tab.doc)
        } else {
          tab.instance?.applyExternalChange(r.text, { flash: false })
        }
        tab.instance?.handleAction?.('editor.refreshStatus')
      }

      this.renderTab(tab)
      this.renderChrome()
      this.emitTabs()
      this.emitFormat()
      showToast(t('editor.encoding.reopenedToast', { title: this.titleOf(tab), encoding: targetLabel }), 'success', { durationMs: 2400 })
      return true
    } catch (err) {
      showToast(t('editor.encoding.reopenError', { title: this.titleOf(tab), encoding: targetLabel }), 'error', {
        detail: String(err)
      })
      return false
    }
  }

  async saveWithEncoding(encodingId: string): Promise<boolean> {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.diff || tab.doc.unreadable || tab.doc.kind !== 'text') {
      return false
    }

    const spec = encodingSpecById(encodingId)
    const targetId = spec?.id ?? encodingId
    const targetLabel = spec?.label ?? encodingId.toUpperCase()
    const nextBom = spec ? spec.bom : targetId === 'utf-8-bom' || targetId === 'utf-16le' || targetId === 'utf-16be'

    tab.doc.encoding = targetId
    tab.doc.bom = nextBom
    tab.explicitEncoding = targetId

    if (tab.doc.untitled) {
      this.emitFormat()
      await this.saveAs()
      return !tab.doc.untitled
    }

    tab.reloadSeq++
    try {
      const text =
        tab.instance && !tab.instance.readOnly ? tab.instance.getText() : (tab.doc.text ?? '')
      const mtime = await api.fs.write(tab.doc.path, text, {
        bom: nextBom,
        eol: tab.doc.eol,
        encoding: targetId
      })
      tab.reloadSeq++
      tab.doc.mtime = mtime
      tab.doc.text = text
      tab.doc.savedText = text
      tab.doc.conflict = undefined
      tab.conflictMeta = undefined
      tab.deletedOnDisk = false
      tab.unreadableOnDisk = undefined
      tab.dirty = false
      this.clearExternalNotice(tab)
      if (!tab.instance?.readOnly) {
        tab.instance?.markSaved(text)
      }
      tab.instance?.handleAction?.('editor.refreshStatus')
      this.keepOpen(tab)
      this.renderTab(tab)
      this.renderChrome()
      this.emitTabs()
      this.emitFormat()
      showToast(t('editor.encoding.savedToast', { title: this.titleOf(tab), encoding: targetLabel }), 'success', { durationMs: 2400 })
      return true
    } catch (err) {
      showToast(t('editor.encoding.saveError', { title: this.titleOf(tab), encoding: targetLabel }), 'error', {
        detail: String(err)
      })
      return false
    }
  }

  setActiveEol(nextEol: '\n' | '\r\n'): boolean {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.diff || tab.doc.unreadable || tab.doc.kind !== 'text') {
      return false
    }
    const label = nextEol === '\r\n' ? 'CRLF' : 'LF'
    if (tab.doc.eol === nextEol) {
      this.emitFormat()
      showToast(t('editor.eol.alreadyToast', { eol: label }), 'info', { durationMs: 1600 })
      return true
    }

    const handled = tab.instance?.handleAction?.(
      nextEol === '\r\n' ? 'editor.setEol:crlf' : 'editor.setEol:lf'
    )
    if (!handled || tab.doc.eol !== nextEol) {
      tab.doc.eol = nextEol
      if (!tab.instance?.readOnly) {
        tab.dirty = true
        this.keepOpen(tab)
      }
      tab.instance?.handleAction?.('editor.refreshStatus')
    }

    this.renderTab(tab)
    this.emitTabs()
    this.emitFormat()
    showToast(t('editor.eol.setToast', { eol: label }), 'info', { durationMs: 1800 })
    return true
  }

  // ── Opening virtual workbench tabs, files & diffs ──────────────────────────

  async openWorkbenchTab(uri: string, opts: { pin?: boolean; pinned?: boolean; section?: string } = {}): Promise<void> {
    await this.open(uri, {
      pin: opts.pin ?? true,
      pinned: opts.pinned,
      section: opts.section
    })
  }

  private promoteExistingPreviews(): void {
    const promoted = promotePreviewTabs(this.tabs)
    for (const t of promoted) {
      this.renderTab(t)
    }
  }

  private resolveRequestedModeId(
    normPath: string,
    doc: EditorDocument,
    reqMode: { modeId?: string; preferPreview?: boolean }
  ): string {
    if (reqMode.preferPreview) {
      const compat = this.registry.compatibleModes(normPath, doc)
      const nonCode = compat.find((m) => m.id !== 'code')
      if (nonCode) return nonCode.id
    }
    if (reqMode.modeId) {
      const desc = this.registry.get(reqMode.modeId)
      if (desc && !(doc.kind === 'binary' && desc.kind === 'text')) {
        return desc.id
      }
    }
    return this.registry.resolve(normPath, doc).id
  }

  private watchExternalFileIfNeeded(normPath: string): void {
    if (isVirtualUri(normPath)) return
    const wsRoot = this.root()
    if (wsRoot && relative(wsRoot, normPath) != null) return
    const key = api.platform === 'win32' ? normPath.toLowerCase() : normPath
    if (this.watchedFiles.has(key)) return
    this.watchedFiles.add(key)
    void api.fs.watchFile(normPath).catch(() => {})
  }

  private unwatchExternalFileIfUnused(normPath: string): void {
    if (isVirtualUri(normPath)) return
    const key = api.platform === 'win32' ? normPath.toLowerCase() : normPath
    if (!this.watchedFiles.has(key)) return
    const stillOpen = this.tabs.some(
      (t) => !t.closed && !t.virtualUri && !t.doc.diff && !t.doc.untitled && samePath(t.doc.path, normPath)
    )
    if (stillOpen) return
    this.watchedFiles.delete(key)
    void api.fs.unwatchFile(normPath).catch(() => {})
  }

  async open(path: string, opts: OpenOptions = {}): Promise<void> {
    // Crucial VS Code + Ctrl+Click Preview Promotion Rule:
    // Whenever opening with `pin: true` or `pinned: true`, promote any existing
    // preview tab first so single-clicking File A then Ctrl+Clicking File B keeps BOTH open!
    if (opts.pin || opts.pinned) {
      this.promoteExistingPreviews()
    }

    if (isVirtualUri(path)) {
      await this.openVirtualTab(normalizeVirtualUri(path), opts)
      return
    }

    const normPath = normalize(path)
    const key = api.platform === 'win32' ? normPath.toLowerCase() : normPath

    const pending = this.opening.get(key)
    if (pending) {
      await pending
      return this.open(normPath, opts)
    }

    const existing = this.tabs.find(
      (t) => !t.virtualUri && !t.doc.diff && !t.doc.untitled && samePath(t.doc.path, normPath)
    )
    if (existing) {
      if (opts.waitId) existing.waitIds.add(opts.waitId)
      if (opts.pinned) this.pinEditor(existing)
      else if (opts.pin) this.keepOpen(existing)
      const reqMode = normalizeRequestedMode(opts.mode, normPath)
      const targetModeId =
        reqMode.modeId || reqMode.preferPreview
          ? this.resolveRequestedModeId(normPath, existing.doc, reqMode)
          : undefined
      if (targetModeId && targetModeId !== existing.modeId && this.registry.get(targetModeId)) {
        await this.switchTabMode(existing, targetModeId)
      } else {
        await this.activate(existing)
      }
      if (reqMode.mdView && existing.modeId === 'markdown') {
        existing.instance?.handleAction?.(`markdown.view.${reqMode.mdView}`)
      }
      if (reqMode.wbView && existing.modeId === 'delimited') {
        existing.instance?.handleAction?.(`delimited.view.${reqMode.wbView}`)
      }
      if (opts.line && (existing.doc.kind !== 'binary' || EDITABLE_BINARY_MODES.has(existing.modeId))) {
        existing.instance?.goto(opts.line, opts.col)
      }
      return
    }

    const p = this.openNewFile(normPath, opts)
    this.opening.set(key, p)
    try {
      await p
    } finally {
      this.opening.delete(key)
    }
  }

  private async openVirtualTab(uri: string, opts: OpenOptions): Promise<void> {
    const existing = this.tabs.find((t) => t.virtualUri && samePath(t.virtualUri, uri))
    if (existing) {
      if (opts.pinned) this.pinEditor(existing)
      else if (opts.pin) this.keepOpen(existing)
      if (opts.section) {
        if (existing.instance) existing.instance.handleAction?.(`navigate:${opts.section}`)
        else existing.pendingSection = opts.section
      }
      await this.activate(existing)
      return
    }

    const doc: EditorDocument = {
      path: uri,
      kind: 'text',
      text: '',
      savedText: '',
      bom: false,
      eol: '\n',
      mtime: 0
    }
    const isPreview = !opts.pin && !opts.pinned
    const tab = this.createTab(doc, 'workbench-view', isPreview)
    tab.virtualUri = uri
    tab.pendingSection = opts.section
    this.insertTab(tab)
    if (opts.pinned) this.pinEditor(tab)
    await this.activate(tab)
  }

  private async openNewFile(normPath: string, opts: OpenOptions): Promise<void> {
    const reqMode = normalizeRequestedMode(opts.mode, normPath)
    const initialMode =
      (reqMode.modeId && this.registry.get(reqMode.modeId)) || this.registry.resolve(normPath)
    const initialFileKind = this.registry.resolveFileKind(initialMode, normPath)
    const probe = await api.fs.probe(normPath).catch(() => null)
    const isPreview = !opts.pin && !opts.pinned && !opts.waitId

    if (initialFileKind === 'binary' && EDITABLE_BINARY_MODES.has(initialMode.id)) {
      const meta = await api.fs.inspectBinary(normPath)
      let bytes: Uint8Array | null = null
      let unreadable = meta.reason
      if (meta.exists && !unreadable) {
        try {
          bytes = await api.fs.readBytes(normPath)
        } catch {
          unreadable = 'error'
        }
      } else if (!meta.exists && !unreadable) {
        unreadable = 'missing'
      }

      const doc: EditorDocument = {
        path: normPath,
        kind: 'binary',
        text: null,
        savedText: null,
        bytes,
        binaryRev: 1,
        size: meta.size,
        bom: false,
        eol: '\n',
        mtime: meta.mtime,
        mime: probe?.mime,
        detectedKind: probe?.kind,
        probe,
        lockedBy: meta.lockedBy ?? null,
        writeLocked: !!meta.writeLocked,
        unreadable
      }

      const tab = this.createTab(doc, initialMode.id, isPreview)
      if (bytes) tab.lastSavedSig = byteSignature(bytes)
      if (opts.waitId) tab.waitIds.add(opts.waitId)

      this.insertTab(tab)
      if (opts.pinned) this.pinEditor(tab)
      if (!doc.unreadable) {
        this.watchExternalFileIfNeeded(normPath)
      }
      await this.activate(tab)

      if (opts.line && !doc.unreadable) {
        tab.instance?.goto(opts.line, opts.col)
      }
      return
    }

    let doc: EditorDocument

    if (probe && (!probe.isText || probe.tooLargeForText)) {
      doc = {
        path: normPath,
        kind: 'binary',
        text: null,
        savedText: null,
        bom: false,
        eol: '\n',
        mtime: probe.mtime,
        size: probe.size,
        mime: probe.mime,
        detectedKind: probe.kind,
        probe,
        unreadable: undefined
      }
    } else {
      const r = await api.fs.read(normPath)
      if (r.text != null) {
        void api.fs.captureBaseline(normPath, r.text).catch(() => {})
        doc = {
          path: normPath,
          kind: 'text',
          text: r.text,
          savedText: r.text,
          encoding: r.encoding,
          bom: !!r.bom,
          eol: r.eol ?? '\n',
          mtime: r.mtime,
          size: probe?.size,
          mime: probe?.mime,
          detectedKind: probe?.kind,
          probe,
          unreadable: undefined
        }
      } else if (r.reason === 'binary' || r.reason === 'too-large') {
        doc = {
          path: normPath,
          kind: 'binary',
          text: null,
          savedText: null,
          bom: false,
          eol: '\n',
          mtime: r.mtime || probe?.mtime || 0,
          size: probe?.size,
          mime: probe?.mime,
          detectedKind: probe?.kind ?? 'binary',
          probe,
          unreadable: undefined
        }
      } else {
        doc = {
          path: normPath,
          kind: 'text',
          text: null,
          savedText: null,
          bom: !!r.bom,
          eol: r.eol ?? '\n',
          mtime: r.mtime,
          size: probe?.size,
          mime: probe?.mime,
          detectedKind: probe?.kind,
          probe,
          unreadable: r.reason ?? 'missing'
        }
      }
    }

    const chosenModeId = this.resolveRequestedModeId(normPath, doc, reqMode)

    const tab = this.createTab(doc, chosenModeId, isPreview)
    if (opts.waitId) tab.waitIds.add(opts.waitId)

    this.insertTab(tab)
    if (opts.pinned) this.pinEditor(tab)
    if (!doc.unreadable) {
      this.watchExternalFileIfNeeded(normPath)
    }
    await this.activate(tab)

    if (reqMode.mdView && tab.modeId === 'markdown') {
      tab.instance?.handleAction?.(`markdown.view.${reqMode.mdView}`)
    }
    if (reqMode.wbView && tab.modeId === 'delimited') {
      tab.instance?.handleAction?.(`delimited.view.${reqMode.wbView}`)
    }
    if (opts.line && !doc.unreadable && (doc.kind !== 'binary' || EDITABLE_BINARY_MODES.has(tab.modeId))) {
      tab.instance?.goto(opts.line, opts.col)
    }
  }

  async openDiff(req: OpenDiffRequest): Promise<void> {
    const normFile = normalize(req.filePath)
    const existing = this.tabs.find((t) => t.doc.diff?.tabName === req.tabName)
    if (existing) {
      if (req.waitId) existing.waitIds.add(req.waitId)
      existing.diffResolved = false
      existing.dirty = false
      existing.doc.diff = {
        tabName: req.tabName,
        filePath: normFile,
        originalText: req.originalText,
        proposedText: req.proposedText,
        source: req.source,
        editable: req.editable ?? true,
        staged: req.staged,
        gitRoot: req.gitRoot,
        gitRelPath: req.gitRelPath,
        leftLabel: req.leftLabel,
        rightLabel: req.rightLabel
      }
      existing.doc.text = req.proposedText
      existing.doc.savedText = req.proposedText
      if (existing.instance) {
        this.disposeTabInstance(existing)
        existing.stashed = undefined
      }
      this.renderTab(existing)
      await this.activate(existing)
      return
    }

    const doc: EditorDocument = {
      path: `diff:${req.tabName}`,
      kind: 'text',
      text: req.proposedText,
      savedText: req.proposedText,
      bom: false,
      eol: '\n',
      mtime: Date.now(),
      diff: {
        tabName: req.tabName,
        filePath: normFile,
        originalText: req.originalText,
        proposedText: req.proposedText,
        source: req.source,
        editable: req.editable ?? true,
        staged: req.staged,
        gitRoot: req.gitRoot,
        gitRelPath: req.gitRelPath,
        leftLabel: req.leftLabel,
        rightLabel: req.rightLabel
      }
    }

    const tab = this.createTab(doc, 'diff', false)
    if (req.waitId) tab.waitIds.add(req.waitId)
    this.insertTab(tab)
    await this.activate(tab)
  }

  closeDiff(tabName: string | null): void {
    const targets =
      tabName === null
        ? this.tabs.filter((t) => !!t.doc.diff)
        : this.tabs.filter((t) => t.doc.diff?.tabName === tabName)

    for (const tab of targets) {
      tab.diffResolved = true
      void this.closeTab(tab, { force: true })
    }
  }

  async newUntitled(name?: string, content = ''): Promise<void> {
    this.promoteExistingPreviews()
    const n = ++this.untitledCount
    const label = name?.trim() || `Untitled-${n}.md`
    const virtualPath = `untitled:${n}/${label}`
    const mode = this.registry.resolve(virtualPath)
    const kind = this.registry.resolveFileKind(mode, virtualPath)

    const doc: EditorDocument =
      kind === 'binary'
        ? {
            path: virtualPath,
            untitled: label,
            kind: 'binary',
            text: null,
            savedText: null,
            bytes: new Uint8Array(0),
            binaryRev: 1,
            bom: false,
            eol: '\n',
            mtime: 0
          }
        : {
            path: virtualPath,
            untitled: label,
            kind: 'text',
            text: content,
            savedText: '',
            bom: false,
            eol: '\n',
            mtime: 0
          }

    const tab = this.createTab(doc, mode.id, false)
    if (kind === 'binary' || content.length > 0) tab.dirty = true
    this.insertTab(tab)
    await this.activate(tab)
    this.focus()
  }

  async newOfficeUntitled(ext: 'xlsx' | 'docx' | 'pptx'): Promise<void> {
    const n = this.untitledCount + 1
    const stem = ext === 'xlsx' ? 'Workbook' : ext === 'docx' ? 'Document' : 'Presentation'
    await this.newUntitled(`${stem}-${n}.${ext}`)
  }

  // ── Saving ─────────────────────────────────────────────────────────────────

  async save(): Promise<void> {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.unreadable) return
    if (tab.instance?.readOnly && !this.isTabDirty(tab)) return

    if (tab.doc.diff) {
      const src = tab.doc.diff.source
      if (src === 'claude' || src === 'mcp' || src === 'conflict') {
        const text = tab.instance?.getText() ?? tab.doc.text ?? ''
        await this.resolveDiffTab(tab, 'accept', text)
      } else if (tab.doc.diff.editable && this.isTabDirty(tab)) {
        const text = tab.instance?.getText() ?? tab.doc.text ?? ''
        await this.resolveDiffTab(tab, 'accept', text)
      } else {
        showToast(t('editor.host.noDiffEdits'), 'info', { durationMs: 1800 })
      }
      return
    }

    if (tab.doc.untitled) {
      await this.saveAs()
      return
    }

    if (tab.instance?.readOnly) return

    if (tab.doc.kind === 'binary') {
      const prefExt = tab.instance?.preferredSaveExtension?.()?.replace(/^\./, '').toLowerCase()
      const curExt = extensionOf(tab.doc.path)
      if (prefExt && prefExt !== curExt) {
        await this.saveAs(replaceExtension(tab.doc.path, prefExt))
        return
      }
      if (!tab.instance?.saveToPath && !tab.instance?.serializeBytes) {
        showToast(t('editor.host.useSaveAsExport'), 'info', { durationMs: 2200 })
        return
      }

      tab.reloadSeq++
      try {
        let mtime = 0
        let size = 0
        let outBytes: Uint8Array | null = null

        const directSaved = tab.instance.saveToPath
          ? await tab.instance.saveToPath(tab.doc.path, curExt)
          : null

        if (directSaved) {
          mtime = directSaved.mtime
          size = directSaved.size
          outBytes = directSaved.bytes ?? null
          if (directSaved.sig) {
            tab.lastSavedSig = directSaved.sig
          } else if (outBytes) {
            tab.lastSavedSig = byteSignature(outBytes)
          }
        } else {
          if (!tab.instance.serializeBytes) {
            showToast(t('editor.host.useSaveAsExport'), 'info', { durationMs: 2200 })
            return
          }
          outBytes = await tab.instance.serializeBytes(curExt)
          tab.lastSavedSig = byteSignature(outBytes)
          mtime = await api.fs.writeBytes(tab.doc.path, outBytes)
          size = outBytes.byteLength
        }

        tab.reloadSeq++
        tab.doc.mtime = mtime
        if (outBytes) tab.doc.bytes = outBytes
        tab.doc.size = size
        tab.doc.binaryRev = (tab.doc.binaryRev ?? 1) + 1
        tab.doc.binaryConflict = undefined
        tab.doc.writeLocked = false
        tab.deletedOnDisk = false
        tab.unreadableOnDisk = undefined
        this.clearExternalNotice(tab)
        tab.dirty = false
        tab.instance.markSaved('')
        this.keepOpen(tab)
        this.renderTab(tab)
        this.renderChrome()
        this.emitTabs()
      } catch (err) {
        const msg = String(err)
        const isLocked = /locked|being used by another process|os error 32|os error 33/i.test(msg)
        showToast(t('editor.host.couldNotSave', { title: this.titleOf(tab) }), 'error', {
          detail: msg,
          ...(isLocked ? { action: { label: t('editor.host.saveCopyAs'), run: () => void this.saveAs() } } : {})
        })
      }
      return
    }

    const textPrefExt = tab.instance?.preferredSaveExtension?.()?.replace(/^\./, '').toLowerCase()
    const textCurExt = extensionOf(tab.doc.path)
    if (textPrefExt && textPrefExt !== textCurExt) {
      await this.saveAs(replaceExtension(tab.doc.path, textPrefExt))
      return
    }

    if (this.settings().editor.formatOnSave && tab.instance && !tab.instance.readOnly) {
      tab.instance.handleAction?.('editor.formatSilent')
    }

    tab.reloadSeq++
    try {
      let text: string
      if (tab.instance && !tab.instance.readOnly && tab.instance.serializeBytes) {
        const outBytes = await tab.instance.serializeBytes(textCurExt)
        text = new TextDecoder('utf-8').decode(outBytes)
      } else {
        text = tab.instance && !tab.instance.readOnly ? tab.instance.getText() : (tab.doc.text ?? '')
      }
      const mtime = await api.fs.write(tab.doc.path, text, {
        bom: tab.doc.bom,
        eol: tab.doc.eol,
        encoding: tab.doc.encoding
      })
      tab.reloadSeq++
      tab.doc.mtime = mtime
      tab.doc.text = text
      tab.doc.savedText = text
      tab.doc.conflict = undefined
      tab.conflictMeta = undefined
      tab.deletedOnDisk = false
      tab.unreadableOnDisk = undefined
      this.clearExternalNotice(tab)
      tab.dirty = false
      if (!tab.instance?.readOnly) {
        tab.instance?.markSaved(text)
      }
      this.keepOpen(tab)
      this.renderTab(tab)
      this.renderChrome()
      this.emitTabs()
    } catch (err) {
      showToast(t('editor.host.couldNotSave', { title: this.titleOf(tab) }), 'error', { detail: String(err) })
    }
  }

  async saveAs(suggestedOverride?: string): Promise<void> {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.unreadable || tab.doc.diff || tab.instance?.readOnly) return

    const prefExt = tab.instance?.preferredSaveExtension?.()?.replace(/^\./, '').toLowerCase()
    const rawDefault = suggestedOverride
      ? suggestedOverride
      : tab.doc.untitled
        ? `${this.root()}/${prefExt ? replaceExtension(tab.doc.untitled, prefExt) : tab.doc.untitled}`
        : prefExt && prefExt !== extensionOf(tab.doc.path)
          ? replaceExtension(tab.doc.path, prefExt)
          : tab.doc.path

    const filters = tab.instance?.saveFilters?.() ?? saveFiltersForExt(extensionOf(rawDefault))
    const dest = await api.workspace.saveAs(rawDefault, filters)
    if (!dest) return

    const normDest = normalize(dest)
    const destExt = extensionOf(normDest)
    const resolvedMode = this.registry.resolve(normDest)
    const nextKind = this.registry.resolveFileKind(resolvedMode, normDest)
    const kindChanged = tab.doc.kind !== nextKind
    const modeChanged = resolvedMode.id !== tab.modeId

    if (nextKind === 'binary') {
      if (!tab.instance?.saveToPath && !tab.instance?.serializeBytes && !tab.doc.bytes) {
        showToast(t('editor.host.cannotConvertBinary'), 'error')
        return
      }
      tab.reloadSeq++
      try {
        let mtime = 0
        let size = 0
        let outBytes: Uint8Array | null = null

        const directSaved =
          !modeChanged && tab.instance?.saveToPath
            ? await tab.instance.saveToPath(normDest, destExt)
            : null

        if (directSaved) {
          mtime = directSaved.mtime
          size = directSaved.size
          outBytes = directSaved.bytes ?? null
          if (directSaved.sig) {
            tab.lastSavedSig = directSaved.sig
          } else if (outBytes) {
            tab.lastSavedSig = byteSignature(outBytes)
          }
        } else {
          outBytes = tab.instance?.serializeBytes
            ? await tab.instance.serializeBytes(destExt)
            : (tab.doc.bytes ?? new Uint8Array(0))
          tab.lastSavedSig = byteSignature(outBytes)
          mtime = await api.fs.writeBytes(normDest, outBytes, { createParents: true })
          size = outBytes.byteLength
        }
        tab.reloadSeq++

        const dup = this.tabs.find(
          (other) => other !== tab && !other.virtualUri && !other.doc.diff && !other.doc.untitled && samePath(other.doc.path, normDest)
        )
        if (dup) {
          await this.closeTab(dup, { force: true })
        }

        const prevPath = !tab.doc.untitled ? tab.doc.path : null
        tab.doc.path = normDest
        tab.doc.untitled = undefined
        tab.doc.kind = 'binary'
        tab.doc.text = null
        tab.doc.savedText = null
        tab.doc.mtime = mtime
        if (outBytes) tab.doc.bytes = outBytes
        tab.doc.size = size
        tab.doc.binaryRev = (tab.doc.binaryRev ?? 1) + 1
        tab.doc.conflict = undefined
        tab.conflictMeta = undefined
        tab.doc.binaryConflict = undefined
        tab.doc.lockedBy = null
        tab.doc.writeLocked = false
        tab.deletedOnDisk = false
        tab.unreadableOnDisk = undefined
        tab.dirty = false
        this.clearExternalNotice(tab)
        this.keepOpen(tab)
        if (prevPath && !samePath(prevPath, normDest)) {
          this.unwatchExternalFileIfUnused(prevPath)
        }
        this.watchExternalFileIfNeeded(normDest)

        if (modeChanged || kindChanged) {
          this.disposeTabInstance(tab)
          tab.stashed = undefined
          tab.modeId = resolvedMode.id
          if (this.active === tab) this.active = null
          await this.activate(tab)
        } else {
          tab.instance?.markSaved('')
        }

        this.renderAllTabs()
        this.renderChrome()
        this.emitTabs()
        this.emitSelection()
        showToast(t('editor.host.savedFile', { name: basename(normDest) }), 'success', { durationMs: 2000 })
      } catch (err) {
        showToast(t('editor.host.couldNotSaveFile'), 'error', { detail: String(err) })
      }
      return
    }

    tab.reloadSeq++
    try {
      let text: string
      if (tab.instance && !tab.instance.readOnly && tab.instance.serializeBytes) {
        const outBytes = await tab.instance.serializeBytes(destExt)
        text = new TextDecoder('utf-8').decode(outBytes)
      } else if (tab.doc.kind === 'binary') {
        text = tab.instance?.getText() ?? ''
      } else {
        text = tab.instance && !tab.instance.readOnly ? tab.instance.getText() : (tab.doc.text ?? '')
      }
      const bom = tab.doc.kind === 'text' ? tab.doc.bom : false
      const eol = tab.doc.kind === 'text' ? tab.doc.eol : '\n'
      const encoding = tab.doc.kind === 'text' ? tab.doc.encoding : undefined
      const mtime = await api.fs.write(normDest, text, { bom, eol, encoding })
      tab.reloadSeq++

      const dup = this.tabs.find(
        (other) => other !== tab && !other.virtualUri && !other.doc.diff && !other.doc.untitled && samePath(other.doc.path, normDest)
      )
      if (dup) {
        await this.closeTab(dup, { force: true })
      }

      const prevPath = !tab.doc.untitled ? tab.doc.path : null
      tab.doc.path = normDest
      tab.doc.untitled = undefined
      tab.doc.kind = 'text'
      tab.doc.bytes = null
      tab.doc.bom = bom
      tab.doc.eol = eol
      tab.doc.encoding = encoding
      tab.doc.mtime = mtime
      tab.doc.text = text
      tab.doc.savedText = text
      tab.doc.conflict = undefined
      tab.conflictMeta = undefined
      tab.doc.binaryConflict = undefined
      tab.doc.lockedBy = null
      tab.doc.writeLocked = false
      tab.deletedOnDisk = false
      tab.unreadableOnDisk = undefined
      tab.dirty = false
      this.clearExternalNotice(tab)
      this.keepOpen(tab)
      if (prevPath && !samePath(prevPath, normDest)) {
        this.unwatchExternalFileIfUnused(prevPath)
      }
      this.watchExternalFileIfNeeded(normDest)

      void api.fs.captureBaseline(normDest, text).catch(() => {})

      if (modeChanged || kindChanged) {
        this.disposeTabInstance(tab)
        tab.stashed = undefined
        tab.modeId = resolvedMode.id
        if (this.active === tab) this.active = null
        await this.activate(tab)
      } else if (!tab.instance?.readOnly) {
        tab.instance?.markSaved(text)
      }

      this.renderAllTabs()
      this.renderChrome()
      this.emitTabs()
      this.emitSelection()
    } catch (err) {
      showToast(t('editor.host.couldNotSaveFile'), 'error', { detail: String(err) })
    }
  }

  // ── Pinning, Preview Promotion, Batch Close & Closed-Editor Reopen ─────────

  keepOpen(tab: EditorTab | null = this.active): void {
    if (!tab || !tab.preview) return
    tab.preview = false
    this.renderTab(tab)
  }

  pinEditor(tab: EditorTab | null = this.active): void {
    if (!tab || tab.doc.diff || tab.pinned) return
    pinTabInList(this.tabs, tab)
    this.syncTabsDomOrder()
    this.renderAllTabs()
    this.emitTabs()
  }

  unpinEditor(tab: EditorTab | null = this.active): void {
    if (!tab || !tab.pinned) return
    unpinTabInList(this.tabs, tab)
    this.syncTabsDomOrder()
    this.renderAllTabs()
    this.emitTabs()
  }

  togglePinEditor(tab: EditorTab | null = this.active): void {
    if (!tab || tab.doc.diff) return
    if (tab.pinned) this.unpinEditor(tab)
    else this.pinEditor(tab)
  }

  async batchClose(kind: BatchCloseKind, anchor: EditorTab | null = this.active): Promise<void> {
    const targets = selectTabsForBatchClose(
      this.tabs,
      kind,
      anchor ?? undefined,
      (t) => this.isTabDirty(t)
    )
    for (const t of targets) {
      const ok = await this.closeTab(t)
      if (!ok) break
    }
  }

  async closeOthers(tab: EditorTab | null = this.active): Promise<void> {
    if (!tab) return
    await this.batchClose('others', tab)
  }

  async closeToRight(tab: EditorTab | null = this.active): Promise<void> {
    if (!tab) return
    await this.batchClose('right', tab)
  }

  async closeToLeft(tab: EditorTab | null = this.active): Promise<void> {
    if (!tab) return
    await this.batchClose('left', tab)
  }

  async closeSaved(): Promise<void> {
    await this.batchClose('saved')
  }

  async closeAll(): Promise<void> {
    await this.batchClose('all')
  }

  async reopenClosedEditor(): Promise<boolean> {
    while (!this.closedEditorsStack.isEmpty) {
      const rec = this.closedEditorsStack.pop()
      if (!rec) break
      if (rec.virtualUri) {
        await this.open(rec.virtualUri, { pin: true, pinned: rec.pinned })
        return true
      }
      const st = await api.fs.stat(rec.path).catch(() => null)
      if (!st || st.dir) continue
      await this.open(rec.path, {
        pin: true,
        pinned: rec.pinned,
        line: rec.line,
        col: rec.col,
        mode: rec.modeId
      })
      return true
    }
    if (!this.visible) {
      this.reopen()
      return true
    }
    return false
  }

  close(index?: number): void {
    const tab = index !== undefined ? this.tabs[index] : this.active
    if (!tab) return
    void this.closeTab(tab)
  }

  private async closeTab(tab: EditorTab, opts?: { force?: boolean; skipHistory?: boolean }): Promise<boolean> {
    if (tab.closed) return true
    if (!opts?.force && tab.doc.diff && !tab.diffResolved && this.isTabDirty(tab)) {
      if (this.active !== tab) await this.activate(tab)
      const isAgent = tab.doc.diff.source === 'claude' || tab.doc.diff.source === 'mcp'
      const applyLabel = isAgent ? t('editor.host.accept') : t('common.apply')
      const choice = await api.confirm(
        t('editor.host.discardDiffTitle', { title: this.titleOf(tab) }),
        t('editor.host.discardDiffBody'),
        [applyLabel, t('editor.host.discard'), t('common.cancel')]
      )
      if (choice === 2) return false
      if (choice === 0) {
        const text = tab.instance?.getText() ?? tab.doc.text ?? ''
        await this.resolveDiffTab(tab, 'accept', text)
        return tab.closed
      }
    } else if (!opts?.force && !tab.doc.diff && this.isTabDirty(tab)) {
      if (this.active !== tab) await this.activate(tab)
      const choice = await api.confirm(
        t('editor.host.saveChangesTitle', { title: this.titleOf(tab) }),
        t('editor.host.saveChangesBody'),
        [t('common.save'), t('editor.host.dontSave'), t('common.cancel')]
      )
      if (choice === 2) return false
      if (choice === 0) {
        await this.save()
        if (this.isTabDirty(tab)) return false
      }
    }

    // Push onto ClosedEditorsStack (excluding untitled scratch buffers and transient diffs)
    if (!opts?.skipHistory && !tab.doc.untitled && !tab.doc.diff) {
      const sel = tab.instance?.getSelectionRange()
      this.closedEditorsStack.push(
        {
          path: tab.doc.path,
          virtualUri: tab.virtualUri,
          line: sel?.startLine,
          col: sel?.startCol,
          pinned: tab.pinned,
          modeId: tab.virtualUri ? undefined : tab.modeId
        },
        api.platform === 'win32'
      )
    }

    tab.closed = true
    this.clearExternalNotice(tab)
    this.finalizeExternalHandles(tab)
    if (!tab.virtualUri && !tab.doc.diff && !tab.doc.untitled) {
      this.unwatchExternalFileIfUnused(tab.doc.path)
    }

    this.disposeTabInstance(tab)

    const mruIdx = this.mruIds.indexOf(tab.id)
    if (mruIdx >= 0) this.mruIds.splice(mruIdx, 1)

    const idx = this.tabs.indexOf(tab)
    if (idx >= 0) this.tabs.splice(idx, 1)
    tab.el.remove()

    if (this.active === tab) {
      this.active = null
      // Prefer MRU neighbor first, falling back to adjacent index
      const mruNext = this.mruIds.length > 0 ? this.tabs.find((t) => t.id === this.mruIds[0]) : undefined
      const neighbor = mruNext ?? this.tabs[Math.min(idx, this.tabs.length - 1)]
      if (neighbor) {
        await this.activate(neighbor)
      } else {
        this.clearModeChrome()
        this.renderEmptyState()
        this.show(false)
        this.emitSelection()
        this.emitFormat()
      }
    }

    this.renderAllTabs()
    this.emitTabs()
    return true
  }

  private finalizeExternalHandles(tab: EditorTab): void {
    if (tab.doc.diff && !tab.diffResolved) {
      tab.diffResolved = true
      if (
        tab.doc.diff.source === 'claude' ||
        tab.doc.diff.source === 'mcp' ||
        tab.doc.diff.source === 'cli'
      ) {
        void api.integrations.resolveDiff(tab.doc.diff.tabName, 'closed').catch(() => {})
      }
    }
    if (tab.waitIds.size > 0) {
      for (const waitId of tab.waitIds) {
        api.integrations.completeWait(waitId)
      }
      tab.waitIds.clear()
    }
  }

  /** Linear tab switch (`Mod+PageDown` / `Mod+PageUp`). */
  next(): void {
    this.cycle(1)
  }

  prev(): void {
    this.cycle(-1)
  }

  private cycle(dir: 1 | -1): void {
    if (!this.active || this.tabs.length < 2) return
    const i = this.tabs.indexOf(this.active)
    const target = this.tabs[(i + dir + this.tabs.length) % this.tabs.length]
    void this.activate(target).then(() => this.focus())
  }

  /** MRU tab switch (`Ctrl+Tab` / `Ctrl+Shift+Tab`). */
  cycleMru(dir: 1 | -1): void {
    if (this.tabs.length < 2) return
    if (!this.mruCycleSnapshot || this.mruCycleSnapshot.length !== this.tabs.length) {
      const orderedIds = [
        ...this.mruIds.filter((id) => this.tabs.some((t) => t.id === id)),
        ...this.tabs.map((t) => t.id).filter((id) => !this.mruIds.includes(id))
      ]
      this.mruCycleSnapshot = orderedIds
      this.mruCycleIdx = 0
    }
    this.mruCycleIdx = (this.mruCycleIdx + dir + this.mruCycleSnapshot.length) % this.mruCycleSnapshot.length
    const targetId = this.mruCycleSnapshot[this.mruCycleIdx]
    const target = this.tabs.find((t) => t.id === targetId)
    if (target) {
      void this.activate(target, { preserveMruCycle: true }).then(() => this.focus())
    }
  }

  hide(): void {
    this.show(false)
  }

  reopen(): void {
    if (!this.active) this.renderEmptyState()
    this.show(true)
  }

  private show(on: boolean): void {
    if (this.el.hidden === !on) return
    this.el.hidden = !on
    this.onVisibility.emit(on)
  }

  focus(): void {
    if (this.active && !this.active.doc.unreadable) {
      this.active.instance?.focus()
    }
  }

  goto(line: number, col = 1): void {
    if (!this.active || this.active.doc.unreadable) return
    this.active.instance?.goto(line, col)
  }

  // ── Selection send & mode actions ──────────────────────────────────────────

  sendSelection(): void {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.unreadable || tab.doc.untitled) return
    const filePath = tab.doc.diff ? tab.doc.diff.filePath : tab.doc.path
    if (!filePath) return
    const rel = relativeFrom(this.root(), filePath) ?? filePath
    const customRef = tab.instance?.getAgentReference?.(rel)
    if (customRef) {
      this.onSend.emit(customRef)
      return
    }
    let ref = `@${rel.includes(' ') ? `"${rel}"` : rel}`
    const sel = tab.instance?.getSelectionRange()
    if (sel && !sel.isEmpty) {
      ref += sel.startLine === sel.endLine ? `#L${sel.startLine}` : `#L${sel.startLine}-${sel.endLine}`
    }
    this.onSend.emit(ref)
  }

  toggleMode(): void {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.unreadable || tab.doc.diff) return
    if (tab.instance?.handleAction?.('editor.toggleMarkdown')) return

    const modes = this.registry.compatibleModes(tab.doc.path, tab.doc).filter((m) => m.id !== 'workbench-view')
    if (modes.length < 2) return
    const curIdx = modes.findIndex((m) => m.id === tab.modeId)
    const next = modes[(curIdx + 1) % modes.length]
    void this.switchTabMode(tab, next.id)
  }

  handleAction(actionId: string): boolean {
    const tab = this.active
    if (tab?.instance?.handleAction?.(actionId)) return true
    if (actionId === 'editor.toggleMarkdown' || actionId === 'editor.source') {
      if (tab && !tab.virtualUri && !tab.doc.unreadable && !tab.doc.diff) {
        const modes = this.registry.compatibleModes(tab.doc.path, tab.doc).filter((m) => m.id !== 'workbench-view')
        if (modes.length > 1) {
          this.toggleMode()
          return true
        }
      }
      return false
    }
    if (actionId === 'editor.save') {
      void this.save()
      return true
    }
    if (actionId === 'editor.saveAs') {
      void this.saveAs()
      return true
    }
    if (actionId === 'editor.new') {
      void this.newUntitled()
      return true
    }
    return false
  }

  // ── External disk changes ──────────────────────────────────────────────────

  onDiskChanges(changes: FileChange[]): void {
    const paths = changes.map((c) => normalize(c.path))
    if (paths.length === 0) return
    for (const tab of this.tabs) {
      if (tab.virtualUri || tab.doc.diff || tab.doc.untitled) continue
      if (paths.some((p) => samePath(p, tab.doc.path))) {
        if (tab.doc.kind === 'binary' && (tab.doc.bytes != null || EDITABLE_BINARY_MODES.has(tab.modeId))) {
          void this.reconcileBinaryDiskChange(tab)
        } else {
          void this.reconcileDiskChange(tab)
        }
      } else if (tab.doc.kind === 'binary' && paths.some((p) => isLockFileTouchFor(p, tab.doc.path))) {
        void this.refreshBinaryLockState(tab)
      }
    }
  }

  private async refreshBinaryLockState(tab: EditorTab): Promise<void> {
    if (tab.closed || tab.doc.kind !== 'binary' || tab.doc.untitled) return
    const meta = await api.fs.inspectBinary(tab.doc.path).catch(() => null)
    if (!meta || tab.closed) return
    const nextLockedBy = meta.lockedBy ?? null
    const nextWriteLocked = !!meta.writeLocked
    if (tab.doc.lockedBy !== nextLockedBy || !!tab.doc.writeLocked !== nextWriteLocked) {
      tab.doc.lockedBy = nextLockedBy
      tab.doc.writeLocked = nextWriteLocked
      if (this.active === tab) this.renderNoticeBar()
    }
  }

  private async reconcileBinaryDiskChange(tab: EditorTab): Promise<void> {
    const seq = ++tab.reloadSeq
    const meta = await api.fs.inspectBinary(tab.doc.path)
    if (tab.closed || seq !== tab.reloadSeq) return

    tab.doc.lockedBy = meta.lockedBy ?? null
    tab.doc.writeLocked = !!meta.writeLocked

    if (!meta.exists || meta.reason) {
      const reason = meta.reason ?? 'missing'
      if (reason === 'missing') {
        if (this.isTabDirty(tab)) {
          tab.deletedOnDisk = true
          tab.unreadableOnDisk = undefined
          tab.doc.unreadable = undefined
          tab.doc.binaryConflict = undefined
          this.renderTab(tab)
          if (tab === this.active) this.renderChrome()
        } else {
          tab.deletedOnDisk = false
          tab.doc.unreadable = 'missing'
          this.deactivateTabInstance(tab)
          this.renderTab(tab)
          if (tab === this.active) {
            this.clearModeChrome()
            this.renderChrome()
          }
        }
        return
      }
      if (this.isTabDirty(tab)) {
        tab.unreadableOnDisk = reason
        tab.deletedOnDisk = false
        tab.doc.unreadable = undefined
        this.renderTab(tab)
        if (tab === this.active) this.renderChrome()
      } else {
        tab.deletedOnDisk = false
        tab.unreadableOnDisk = undefined
        tab.doc.unreadable = reason
        this.deactivateTabInstance(tab)
        this.renderTab(tab)
        if (tab === this.active) {
          this.clearModeChrome()
          this.renderChrome()
        }
      }
      return
    }

    let bytes: Uint8Array
    try {
      bytes = await api.fs.readBytes(tab.doc.path)
    } catch {
      return
    }
    if (tab.closed || seq !== tab.reloadSeq) return

    const wasUnreadable = !!tab.doc.unreadable
    const wasDeleted = tab.deletedOnDisk || !!tab.unreadableOnDisk
    if (wasUnreadable) tab.doc.unreadable = undefined
    if (wasDeleted) {
      tab.deletedOnDisk = false
      tab.unreadableOnDisk = undefined
    }

    const sig = byteSignature(bytes)
    if (!wasUnreadable && !wasDeleted && sig === tab.lastSavedSig) {
      tab.doc.mtime = meta.mtime
      tab.doc.size = meta.size
      if (tab.doc.binaryConflict) {
        tab.doc.binaryConflict = undefined
        this.renderTab(tab)
      }
      if (tab === this.active) this.renderChrome()
      return
    }

    if (this.isTabDirty(tab)) {
      tab.doc.binaryConflict = { mtime: meta.mtime, size: meta.size }
      this.renderTab(tab)
      if (tab === this.active) this.renderChrome()
      return
    }

    tab.lastSavedSig = sig
    tab.doc.mtime = meta.mtime
    tab.doc.size = meta.size
    tab.doc.bytes = bytes
    tab.doc.binaryRev = (tab.doc.binaryRev ?? 1) + 1
    tab.doc.binaryConflict = undefined
    tab.dirty = false

    if (tab.instance?.applyExternalBytes) {
      await tab.instance.applyExternalBytes(bytes, { flash: true })
    }
    this.showExternalNotice(tab)
    this.renderTab(tab)
    if (tab === this.active) {
      if (wasUnreadable) await this.activate(tab)
      else this.renderChrome()
    }
    this.emitTabs()
  }

  private async reconcileDiskChange(tab: EditorTab): Promise<void> {
    const seq = ++tab.reloadSeq

    if (tab.doc.kind === 'binary') {
      const probe = await api.fs.probe(tab.doc.path).catch(() => null)
      if (tab.closed || seq !== tab.reloadSeq) return

      if (!probe) {
        tab.deletedOnDisk = false
        tab.doc.unreadable = 'missing'
        this.deactivateTabInstance(tab)
        this.renderTab(tab)
        if (tab === this.active) {
          this.clearModeChrome()
          this.renderChrome()
        }
        return
      }

      const wasUnreadable = !!tab.doc.unreadable
      tab.doc.unreadable = undefined
      tab.deletedOnDisk = false
      tab.unreadableOnDisk = undefined
      const changed = wasUnreadable || probe.mtime !== tab.doc.mtime || probe.size !== tab.doc.size
      tab.doc.mtime = probe.mtime
      tab.doc.size = probe.size
      tab.doc.mime = probe.mime
      tab.doc.detectedKind = probe.kind
      tab.doc.probe = probe

      if (changed) {
        tab.instance?.reloadExternal?.(tab.doc)
        this.renderTab(tab)
        if (tab === this.active) {
          if (wasUnreadable) await this.activate(tab)
          else this.renderChrome()
        }
        this.emitTabs()
      }
      return
    }

    const r = await api.fs.read(
      tab.doc.path,
      tab.explicitEncoding ? { encoding: tab.explicitEncoding } : undefined
    )
    if (tab.closed || seq !== tab.reloadSeq) return

    if (r.text == null) {
      const reason = r.reason ?? 'missing'
      if (reason === 'missing') {
        if (this.isTabDirty(tab)) {
          tab.deletedOnDisk = true
          tab.unreadableOnDisk = undefined
          tab.doc.unreadable = undefined
          tab.doc.conflict = undefined
          tab.conflictMeta = undefined
          this.renderTab(tab)
          if (tab === this.active) this.renderChrome()
        } else {
          tab.deletedOnDisk = false
          tab.doc.unreadable = 'missing'
          this.deactivateTabInstance(tab)
          this.renderTab(tab)
          if (tab === this.active) {
            this.clearModeChrome()
            this.renderChrome()
          }
        }
        return
      }

      if (
        reason === 'binary' ||
        reason === 'too-large' ||
        reason === 'permission' ||
        reason === 'directory' ||
        reason === 'error'
      ) {
        if (this.isTabDirty(tab)) {
          tab.unreadableOnDisk = reason
          tab.deletedOnDisk = false
          tab.doc.unreadable = undefined
          this.renderTab(tab)
          if (tab === this.active) this.renderChrome()
        } else {
          tab.deletedOnDisk = false
          tab.unreadableOnDisk = undefined
          tab.doc.unreadable = reason
          this.deactivateTabInstance(tab)
          this.renderTab(tab)
          if (tab === this.active) {
            this.clearModeChrome()
            this.renderChrome()
          }
        }
      }
      return
    }

    const wasUnreadable = !!tab.doc.unreadable
    const wasDeleted = tab.deletedOnDisk || !!tab.unreadableOnDisk
    if (wasUnreadable) tab.doc.unreadable = undefined
    if (wasDeleted) {
      tab.deletedOnDisk = false
      tab.unreadableOnDisk = undefined
    }

    if (!wasUnreadable && !wasDeleted && r.text === tab.doc.savedText) {
      tab.doc.mtime = r.mtime
      if (tab.doc.conflict != null) {
        tab.doc.conflict = undefined
        tab.conflictMeta = undefined
        this.renderTab(tab)
        if (tab === this.active) this.renderChrome()
      }
      return
    }

    const currentText =
      tab.instance && !tab.instance.readOnly ? tab.instance.getText() : (tab.doc.text ?? '')
    if (currentText === r.text) {
      tab.doc.mtime = r.mtime
      tab.doc.bom = !!r.bom
      tab.doc.eol = r.eol ?? '\n'
      tab.doc.encoding = r.encoding
      tab.doc.savedText = r.text
      tab.doc.conflict = undefined
      tab.conflictMeta = undefined
      tab.dirty = false
      if (!tab.instance?.readOnly) {
        tab.instance?.markSaved(r.text)
      }
      this.renderTab(tab)
      if (tab === this.active) {
        if (wasUnreadable) await this.activate(tab)
        else this.renderChrome()
      }
      this.emitTabs()
      return
    }

    if (this.isTabDirty(tab)) {
      tab.doc.conflict = r.text
      tab.conflictMeta = { mtime: r.mtime, bom: !!r.bom, eol: r.eol ?? '\n', encoding: r.encoding }
      this.renderTab(tab)
      if (tab === this.active) this.renderChrome()
      return
    }

    tab.prevDiskText = currentText
    tab.doc.mtime = r.mtime
    tab.doc.bom = !!r.bom
    tab.doc.eol = r.eol ?? '\n'
    tab.doc.encoding = r.encoding
    tab.doc.text = r.text
    tab.doc.savedText = r.text
    tab.doc.conflict = undefined
    tab.conflictMeta = undefined
    tab.dirty = false

    if (tab.instance) {
      if (tab.instance.readOnly && tab.instance.reloadExternal) {
        tab.instance.reloadExternal(tab.doc)
      } else {
        tab.instance.applyExternalChange(r.text, { flash: true })
      }
    }
    this.showExternalNotice(tab)
    this.renderTab(tab)
    if (tab === this.active) {
      if (wasUnreadable) await this.activate(tab)
      else this.renderChrome()
    }
    this.emitTabs()
  }

  private showExternalNotice(tab: EditorTab): void {
    this.clearExternalNotice(tab)
    tab.externalNoticeVisible = true
    tab.externalNoticeTimer = window.setTimeout(() => {
      tab.externalNoticeTimer = undefined
      tab.externalNoticeVisible = false
      if (this.active === tab) this.renderNoticeBar()
    }, EXTERNAL_NOTICE_MS)
  }

  private clearExternalNotice(tab: EditorTab): void {
    if (tab.externalNoticeTimer !== undefined) {
      window.clearTimeout(tab.externalNoticeTimer)
      tab.externalNoticeTimer = undefined
    }
    tab.externalNoticeVisible = false
  }

  // ── Settings, commands, introspection ──────────────────────────────────────

  applySettings(): void {
    const edSettings = this.settings().editor
    const dark = isDark()
    for (const tab of this.tabs) {
      tab.instance?.configure(edSettings, dark)
    }
  }

  private refreshLocale(): void {
    this.tabsEl.setAttribute('aria-label', t('editor.tabs.openEditors'))
    const showOpenLabel = t('editor.tabs.showOpenEditors')
    this.overflowBtn.title = showOpenLabel
    this.overflowBtn.setAttribute('aria-label', showOpenLabel)
    const moreLabel = t('editor.host.moreActions')
    this.moreBtn.title = moreLabel
    this.moreBtn.setAttribute('aria-label', moreLabel)

    for (const tab of this.tabs) {
      if (tab.instance && tab.mounted) {
        tab.instance.refreshLocale?.()
      }
    }
    this.renderAllTabs()
    if (this.active) {
      this.renderChrome()
    } else {
      this.renderEmptyState()
    }
    this.emitTabs()
    this.emitFormat()
  }

  getCommands(): ModeCommand[] {
    const cmds: ModeCommand[] = []
    const tab = this.active
    if (tab && !tab.virtualUri && !tab.doc.unreadable) {
      if (tab.instance) cmds.push(...tab.instance.getCommands())

      if (!tab.doc.diff) {
        cmds.push({
          id: 'editor.toggleVerticalTabs',
          label: this.verticalTabs ? t('editor.tabs.switchHorizontal') : t('editor.tabs.switchVertical'),
          category: t('editor.category.view'),
          run: () => this.setVerticalTabs(!this.verticalTabs)
        })

        const modes = this.registry.compatibleModes(tab.doc.path, tab.doc).filter((m) => m.id !== 'workbench-view')
        for (const m of modes) {
          if (m.id === tab.modeId) continue
          cmds.push({
            id: `editor.reopenWith.${m.id}`,
            label: t('editor.tabs.reopenWith', { mode: modeDisplayLabel(m) }),
            category: t('editor.category.editor'),
            run: () => void this.switchTabMode(tab, m.id)
          })
        }

        if (!tab.doc.untitled && tab.doc.kind === 'text') {
          cmds.push({
            id: 'editor.compareGitHead',
            label: t('editor.host.compareGitHead'),
            category: t('editor.category.diff'),
            run: () => void this.openGitHeadDiff(tab)
          })
          cmds.push({
            id: 'editor.compareBaseline',
            label: t('editor.host.compareBaseline'),
            category: t('editor.category.diff'),
            run: () => void this.openBaselineDiff(tab)
          })
        }

        if (!tab.instance?.readOnly) {
          cmds.push({
            id: 'editor.saveAs',
            label: t('editor.host.saveFileAs'),
            category: t('editor.category.file'),
            run: () => void this.saveAs()
          })
        }
        if (tab.doc.kind === 'binary' && !tab.doc.untitled) {
          cmds.push({
            id: 'editor.openExternally',
            label: t('editor.host.openFileExternally'),
            category: t('editor.category.file'),
            run: () => api.fs.openExternal(tab.doc.path)
          })
        }
      }
    }
    return cmds
  }

  getOpenTabs(): OpenEditorInfo[] {
    return this.tabs
      .filter((tab) => !tab.virtualUri)
      .map((tab) => ({
        path: tab.doc.diff ? tab.doc.diff.filePath : tab.doc.path,
        label: this.titleOf(tab),
        isActive: tab === this.active,
        isDirty: this.isTabDirty(tab),
        languageId: guessLanguageId(tab.doc.diff ? tab.doc.diff.filePath : tab.doc.path, tab.modeId)
      }))
  }

  hasOpenTabs(): boolean {
    return this.tabs.length > 0
  }

  hasDirty(): boolean {
    return this.tabs.some((t) => !t.virtualUri && !t.doc.diff && this.isTabDirty(t))
  }

  /** Synchronizes open tabs immediately when files or folders are deleted from the File Tree. */
  handlePathsDeleted(deletedPaths: string[]): void {
    if (!deletedPaths.length) return
    const isWin = api.platform === 'win32'
    const normalized = deletedPaths.map((p) => normalize(p))
    const affected = [...this.tabs].filter(
      (tab) =>
        !tab.virtualUri &&
        !tab.doc.diff &&
        !tab.doc.untitled &&
        normalized.some((del) => isSelfOrDescendantPath(del, tab.doc.path, isWin))
    )
    for (const tab of affected) {
      if (!this.isTabDirty(tab)) {
        void this.closeTab(tab, { force: true, skipHistory: true })
      } else {
        tab.deletedOnDisk = true
        tab.unreadableOnDisk = undefined
        tab.doc.unreadable = undefined
        tab.doc.conflict = undefined
        tab.doc.binaryConflict = undefined
        this.renderTab(tab)
        if (tab === this.active) this.renderChrome()
      }
    }
  }

  dispose(): void {
    this.unsubTheme()
    this.unsubLocale()
    window.removeEventListener('beforeunload', this.onBeforeUnload)
    window.removeEventListener('keyup', this.onKeyUpResetMru)
    window.removeEventListener('byndery:paths-deleted', this.onTreePathsDeleted)
    for (const tab of [...this.tabs]) {
      this.clearExternalNotice(tab)
      this.finalizeExternalHandles(tab)
      this.disposeTabInstance(tab)
    }
    for (const p of this.watchedFiles) {
      void api.fs.unwatchFile(p).catch(() => {})
    }
    this.watchedFiles.clear()
    this.tabs.length = 0
    this.active = null
  }

  // ── Internal tab management, drag reorder & mode mounting ──────────────────

  private createTab(doc: EditorDocument, modeId: string, preview: boolean): EditorTab {
    const el = h('div', 'tab')
    el.setAttribute('role', 'tab')
    el.setAttribute('aria-selected', 'false')
    el.tabIndex = -1

    const tab: EditorTab = {
      id: this.nextTabId++,
      doc,
      modeId,
      instance: null,
      mounted: false,
      stashed: undefined,
      preview,
      pinned: false,
      dirty: false,
      closed: false,
      el,
      waitIds: new Set(),
      diffResolved: false,
      prevDiskText: null,
      reloadSeq: 0,
      deletedOnDisk: false,
      externalNoticeVisible: false
    }

    el.addEventListener('click', () => {
      if (this.suppressTabClick) {
        this.suppressTabClick = false
        return
      }
      void this.activate(tab).then(() => this.focus())
    })
    el.addEventListener('dblclick', () => this.keepOpen(tab))
    el.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        e.preventDefault()
        // Middle-click never accidentally closes a pinned tab!
        if (!tab.pinned) {
          void this.closeTab(tab)
        }
      }
    })
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      void this.showTabContextMenu(tab)
    })
    el.addEventListener('pointerdown', (e) => this.onTabPointerDown(tab, e))

    return tab
  }

  /** Pointer drag-and-drop tab reordering within pinned / unpinned zones. */
  private onTabPointerDown(tab: EditorTab, e: PointerEvent): void {
    if (e.button !== 0 || this.tabs.length < 2) return
    if ((e.target as HTMLElement).closest('button')) return

    const startX = e.clientX
    let dragging = false
    let dropTargetTab: EditorTab | null = null
    let dropAfter = false

    const clearDropIndicators = (): void => {
      for (const t of this.tabs) {
        t.el.classList.remove('tab-drop-before', 'tab-drop-after', 'is-dragging')
      }
    }

    const onMove = (ev: PointerEvent): void => {
      if (!dragging) {
        if (Math.abs(ev.clientX - startX) < 6) return
        dragging = true
        this.suppressTabClick = true
        tab.el.classList.add('is-dragging')
      }

      for (const t of this.tabs) {
        t.el.classList.remove('tab-drop-before', 'tab-drop-after')
      }
      dropTargetTab = null

      const pinnedCount = countPinnedTabs(this.tabs)
      const zoneStart = tab.pinned ? 0 : pinnedCount
      const zoneEnd = tab.pinned ? pinnedCount - 1 : this.tabs.length - 1
      if (zoneEnd < zoneStart) return

      for (let i = zoneStart; i <= zoneEnd; i++) {
        const candidate = this.tabs[i]
        const rect = candidate.el.getBoundingClientRect()
        const inBounds = this.verticalTabs
          ? ev.clientY >= rect.top && ev.clientY <= rect.bottom
          : ev.clientX >= rect.left && ev.clientX <= rect.right
        if (inBounds) {
          dropTargetTab = candidate
          dropAfter = this.verticalTabs
            ? ev.clientY > rect.top + rect.height / 2
            : ev.clientX > rect.left + rect.width / 2
          if (candidate !== tab) {
            candidate.el.classList.add(dropAfter ? 'tab-drop-after' : 'tab-drop-before')
          }
          break
        }
      }

      if (!dropTargetTab) {
        const first = this.tabs[zoneStart]
        const last = this.tabs[zoneEnd]
        const beforeFirst = first
          ? this.verticalTabs
            ? ev.clientY < first.el.getBoundingClientRect().top
            : ev.clientX < first.el.getBoundingClientRect().left
          : false
        const afterLast = last
          ? this.verticalTabs
            ? ev.clientY > last.el.getBoundingClientRect().bottom
            : ev.clientX > last.el.getBoundingClientRect().right
          : false
        if (first && beforeFirst) {
          dropTargetTab = first
          dropAfter = false
          if (first !== tab) first.el.classList.add('tab-drop-before')
        } else if (last && afterLast) {
          dropTargetTab = last
          dropAfter = true
          if (last !== tab) last.el.classList.add('tab-drop-after')
        }
      }
    }

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      clearDropIndicators()
    }

    const onUp = (): void => {
      const wasDragging = dragging
      const target = dropTargetTab
      const after = dropAfter
      cleanup()
      if (!wasDragging) return
      requestAnimationFrame(() => {
        this.suppressTabClick = false
      })
      if (!target || target === tab) return

      const fromIdx = this.tabs.indexOf(tab)
      const targetIdx = this.tabs.indexOf(target)
      if (fromIdx < 0 || targetIdx < 0) return

      let desiredIdx = after ? targetIdx + 1 : targetIdx
      if (fromIdx < desiredIdx) desiredIdx -= 1

      reorderTabInZone(this.tabs, fromIdx, desiredIdx)
      this.syncTabsDomOrder()
      this.renderAllTabs()
      this.emitTabs()
    }

    const onCancel = (): void => {
      cleanup()
      this.suppressTabClick = false
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  private syncTabsDomOrder(): void {
    for (const t of this.tabs) {
      this.tabsEl.append(t.el)
    }
    this.syncOverflowButton()
  }

  private syncOverflowButton(): void {
    const hasOverflow =
      !this.verticalTabs && this.tabs.length > 1 && this.tabsEl.scrollWidth > this.tabsEl.clientWidth + 2
    this.overflowBtn.hidden = !hasOverflow
  }

  private async openOverflowMenu(): Promise<void> {
    if (!this.tabs.length) return
    const items: MenuItem[] = this.tabs.map((tab) => ({
      id: `tab:${tab.id}`,
      label: `${this.isTabDirty(tab) ? '● ' : ''}${this.titleOf(tab)}`,
      icon: this.iconOf(tab),
      checked: tab === this.active,
      hint: tab.pinned ? t('editor.tabs.pinned') : tab.preview ? t('editor.tabs.preview') : undefined
    }))
    items.push(
      { separator: true },
      { id: 'close-saved', label: t('editor.tabs.closeSaved'), icon: 'close' },
      { id: 'close-all', label: t('editor.tabs.closeAll'), icon: 'close' }
    )
    const picked = await api.menu(items, anchorFromElement(this.overflowBtn, { align: 'right' }))
    if (!picked) return
    if (picked === 'close-saved') await this.closeSaved()
    else if (picked === 'close-all') await this.closeAll()
    else if (picked.startsWith('tab:')) {
      const id = Number(picked.slice(4))
      const found = this.tabs.find((t) => t.id === id)
      if (found) await this.activate(found).then(() => this.focus())
    }
  }

  private insertTab(tab: EditorTab): void {
    const previewIdx = tab.preview
      ? findReplaceablePreviewIndex(
          this.tabs.map((t) => ({
            id: t.id,
            path: t.doc.path,
            preview: t.preview,
            pinned: t.pinned,
            dirty: this.isTabDirty(t),
            isDiff: !!t.doc.diff,
            hasWait: t.waitIds.size > 0,
            untitled: !!t.doc.untitled
          }))
        )
      : -1

    if (previewIdx >= 0) {
      const oldPreview = this.tabs[previewIdx]
      this.clearExternalNotice(oldPreview)
      oldPreview.closed = true
      if (!oldPreview.virtualUri && !oldPreview.doc.diff && !oldPreview.doc.untitled) {
        this.unwatchExternalFileIfUnused(oldPreview.doc.path)
      }
      this.disposeTabInstance(oldPreview)
      const mruIdx = this.mruIds.indexOf(oldPreview.id)
      if (mruIdx >= 0) this.mruIds.splice(mruIdx, 1)
      this.tabs.splice(previewIdx, 1, tab)
      oldPreview.el.replaceWith(tab.el)
      if (this.active === oldPreview) this.active = null
    } else {
      this.tabs.push(tab)
      this.tabsEl.append(tab.el)
    }

    this.renderAllTabs()
    this.syncOverflowButton()
    this.emitTabs()
  }

  private deactivateTabInstance(tab: EditorTab): void {
    if (!tab.instance || !tab.mounted) return
    tab.stashed = tab.instance.stashState()
    if (tab.instance.keepAlive && tab.keepAliveHostEl) {
      tab.instance.deactivate?.()
      tab.keepAliveHostEl.hidden = true
      return
    }
    if (tab.doc.kind === 'text' && !tab.instance.readOnly) {
      tab.doc.text = tab.instance.getText()
    }
    tab.instance.unmount()
    tab.mounted = false
    this.ephemeralMountEl.replaceChildren()
  }

  private disposeTabInstance(tab: EditorTab): void {
    if (tab.instance) {
      if (tab.mounted) {
        tab.instance.unmount()
        tab.mounted = false
      }
      tab.instance.dispose()
      tab.instance = null
    }
    if (tab.keepAliveHostEl) {
      tab.keepAliveHostEl.remove()
      tab.keepAliveHostEl = undefined
    }
  }

  private touchMru(tab: EditorTab): void {
    const idx = this.mruIds.indexOf(tab.id)
    if (idx >= 0) this.mruIds.splice(idx, 1)
    this.mruIds.unshift(tab.id)
  }

  private async activate(tab: EditorTab, opts?: { preserveMruCycle?: boolean }): Promise<void> {
    if (tab.closed) return
    const seq = ++this.activateSeq
    const switching = this.active !== tab

    if (switching && this.active) {
      this.deactivateTabInstance(this.active)
    }

    this.active = tab
    if (!opts?.preserveMruCycle) {
      this.mruCycleSnapshot = null
    }
    this.touchMru(tab)
    this.show(true)
    this.updateTabSelectionClasses()
    tab.el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    this.renderChrome()

    if (tab.doc.unreadable) {
      this.deactivateTabInstance(tab)
      this.ephemeralMountEl.hidden = true
      this.clearModeChrome()
      this.emitTabs()
      this.emitSelection()
      return
    }

    const needsSurface =
      switching ||
      !tab.instance ||
      !tab.mounted ||
      (tab.instance.keepAlive && !!tab.keepAliveHostEl?.hidden)

    if (needsSurface) {
      if (!tab.instance) {
        const desc = this.registry.get(tab.modeId) ?? this.registry.resolve(tab.doc.path, tab.doc)
        tab.modeId = desc.id
        let factory: (ctx: ModeHostContext) => EditorModeInstance
        try {
          factory = await desc.load()
        } catch (err) {
          if (seq !== this.activateSeq || this.active !== tab || tab.closed) return
          showToast(t('editor.mode.loadError', { mode: modeDisplayLabel(desc) }), 'error', { detail: String(err) })
          const fallbackId = tab.doc.kind === 'binary' ? 'hex-preview' : 'code'
          if (desc.id !== fallbackId) {
            tab.modeId = fallbackId
            const fallback = this.registry.get(fallbackId)
            if (!fallback) return
            factory = await fallback.load()
          } else {
            return
          }
        }
        if (seq !== this.activateSeq || this.active !== tab || tab.closed) return
        tab.instance = factory(this.makeContext(tab))
        if (tab.stashed !== undefined) {
          tab.instance.restoreState(tab.stashed)
        }
      }

      if (seq !== this.activateSeq || this.active !== tab || tab.closed) return

      for (const other of this.tabs) {
        if (other !== tab && other.keepAliveHostEl) {
          other.keepAliveHostEl.hidden = true
        }
      }

      if (tab.instance.keepAlive) {
        this.ephemeralMountEl.hidden = true
        if (tab.mounted && tab.keepAliveHostEl) {
          tab.keepAliveHostEl.hidden = false
          tab.instance.reactivate?.(this.modeSlots())
        } else {
          const slotEl = h('div', 'ed-keepalive-slot')
          this.modeMountEl.append(slotEl)
          tab.keepAliveHostEl = slotEl
          tab.instance.mount(slotEl, this.modeSlots())
          tab.mounted = true
        }
      } else {
        this.ephemeralMountEl.hidden = false
        tab.instance.mount(this.ephemeralMountEl, this.modeSlots())
        tab.mounted = true
      }
    }

    this.renderChrome()
    this.emitTabs()
    this.emitSelection()
  }

  private async switchTabMode(tab: EditorTab, nextModeId: string): Promise<void> {
    if (tab.virtualUri) return
    const desc = this.registry.get(nextModeId)
    if (!desc || tab.modeId === nextModeId) return
    const descKind = desc.fileKindFor
      ? desc.fileKindFor(tab.doc.path, extensionOf(tab.doc.path), tab.doc)
      : desc.kind
    if (tab.doc.kind === 'binary' && descKind === 'text') return
    if (tab.doc.kind === 'text' && descKind === 'binary') return

    if ((tab.doc.kind === 'binary' || !!tab.instance?.serializeBytes) && this.isTabDirty(tab)) {
      // Save changes to ${this.titleOf(tab)} before switching mode?
      const choice = await api.confirm(
        t('editor.mode.switchDirtyTitle', { title: this.titleOf(tab) }),
        t('editor.mode.switchDirtyBody'),
        [t('common.save'), t('editor.host.discard'), t('common.cancel')]
      )
      if (choice === 2) return
      if (choice === 0) {
        if (this.active !== tab) await this.activate(tab)
        await this.save()
        if (this.isTabDirty(tab)) return
      } else {
        tab.dirty = false
      }
    }

    if (
      tab.doc.kind === 'binary' &&
      tab.doc.bytes == null &&
      !tab.doc.untitled &&
      EDITABLE_BINARY_MODES.has(nextModeId)
    ) {
      try {
        const meta = await api.fs.inspectBinary(tab.doc.path)
        if (meta.exists && !meta.reason) {
          tab.doc.bytes = await api.fs.readBytes(tab.doc.path)
          tab.doc.binaryRev = (tab.doc.binaryRev ?? 0) + 1
          tab.doc.lockedBy = meta.lockedBy ?? null
          tab.doc.writeLocked = !!meta.writeLocked
          tab.lastSavedSig = byteSignature(tab.doc.bytes)
        }
      } catch (err) {
        showToast(t('editor.host.loadBinaryError', { error: String(err) }), 'error')
        return
      }
    }

    const outgoingReadOnly = !!tab.instance?.readOnly
    const currentText =
      tab.doc.kind === 'text'
        ? !outgoingReadOnly && tab.instance
          ? tab.instance.getText()
          : (tab.doc.text ?? '')
        : null
    const prevSel = tab.doc.kind === 'text' ? tab.instance?.getSelectionRange() : null

    this.disposeTabInstance(tab)

    if (tab.doc.kind === 'text') {
      tab.doc.text = currentText
    }
    tab.stashed = undefined
    tab.modeId = nextModeId

    const wasActive = this.active === tab
    if (wasActive) {
      this.active = null
    }
    await this.activate(tab)
    const mountedInstance = tab.instance as EditorModeInstance | null
    if (prevSel && mountedInstance && tab.doc.kind !== 'binary') {
      mountedInstance.goto(prevSel.startLine, prevSel.startCol)
    }
    if (wasActive) this.focus()
  }

  private makeContext(tab: EditorTab): ModeHostContext {
    return {
      doc: tab.doc,
      root: () => this.root(),
      settings: () => this.settings().editor,
      isDark: () => isDark(),
      openFile: (p, opts) => this.open(p, opts),
      openExternal: (url) => {
        if (/^(https?:|mailto:)/i.test(url)) window.open(url)
        else api.fs.openExternal(url)
      },
      saveAsset: async (bytes, suggestedName) => {
        try {
          const docPath = tab.doc.untitled
            ? `${this.root()}/${tab.doc.untitled}`
            : tab.doc.path
          return await api.fs.saveAsset(
            docPath,
            bytes,
            suggestedName,
            this.settings().editor.markdownAssetDir
          )
        } catch (err) {
          showToast(t('editor.host.saveAssetError'), 'error', { detail: String(err) })
          return null
        }
      },
      exportHtml: async (suggestedName, html) => {
        try {
          const baseDir = tab.doc.untitled ? this.root() : dirname(tab.doc.path)
          const saved = await api.fs.exportFile(`${baseDir}/${suggestedName}`, html)
          if (saved) showToast(t('editor.host.exportedFile', { name: basename(saved) }), 'success')
          return saved
        } catch (err) {
          showToast(t('editor.host.exportFailed'), 'error', { detail: String(err) })
          return null
        }
      },
      exportBytes: async (suggestedName, bytes, filters) => {
        try {
          const baseDir = tab.doc.untitled ? this.root() : dirname(tab.doc.path)
          const defaultPath =
            suggestedName.includes('/') || suggestedName.includes('\\')
              ? suggestedName
              : `${baseDir}/${suggestedName}`
          const saved = await api.fs.exportBytes(defaultPath, bytes, filters)
          if (saved) showToast(t('editor.host.exportedFile', { name: basename(saved) }), 'success')
          return saved
        } catch (err) {
          showToast(t('editor.host.exportFailed'), 'error', { detail: String(err) })
          return null
        }
      },
      requestSave: async (opts) => {
        if (this.active !== tab) await this.activate(tab)
        if (opts?.saveAs || opts?.suggestedPath) {
          await this.saveAs(opts.suggestedPath)
        } else {
          await this.save()
        }
      },
      sendSelection: () => {
        if (this.active !== tab) return
        this.sendSelection()
      },
      notify: (message, kind) => showToast(message, kind),
      onDirtyChange: (dirty) => {
        const res = resolveTabDirtyChange(
          {
            closed: tab.closed,
            readOnly: !!tab.instance?.readOnly,
            kind: tab.doc.kind,
            dirty: tab.dirty,
            preview: tab.preview
          },
          dirty
        )
        if (res.ignored) return
        tab.dirty = res.dirty
        if (res.shouldPin) this.keepOpen(tab)
        if (res.changed) {
          this.renderTab(tab)
          this.emitTabs()
        }
      },
      onSelectionChange: () => {
        if (tab === this.active && !tab.closed) {
          this.emitSelection()
        }
      },
      onCommandsChange: () => {},
      onDiffResolve: (decision, finalContents) => {
        void this.resolveDiffTab(tab, decision, finalContents)
      },
      onGitMutated: () => {
        this.onGitMutated?.()
      }
    }
  }

  private modeSlots(): ModeChromeSlots {
    return {
      toolbar: this.modeToolbarSlot,
      rail: this.railEl,
      status: this.statusEl
    }
  }

  private clearModeChrome(): void {
    this.modeToolbarSlot.replaceChildren()
    this.modeSwitcherEl.replaceChildren()
    this.modeSwitcherEl.hidden = true
    this.moreBtn.hidden = true
    this.railEl.replaceChildren()
    this.railEl.hidden = true
    this.statusEl.replaceChildren()
    this.noticeEl.replaceChildren()
    this.noticeEl.hidden = true
  }

  // ── Diff Resolution ────────────────────────────────────────────────────────

  private async readPreservedFormat(
    filePath: string,
    openTab?: EditorTab
  ): Promise<{ bom?: boolean; eol?: '\n' | '\r\n' | '\r'; encoding?: string }> {
    if (openTab) {
      return { bom: openTab.doc.bom, eol: openTab.doc.eol, encoding: openTab.doc.encoding }
    }
    const existing = await api.fs.read(filePath).catch(() => null)
    if (existing && existing.text != null) {
      return { bom: !!existing.bom, eol: existing.eol ?? '\n', encoding: existing.encoding }
    }
    return {}
  }

  private async resolveDiffTab(
    tab: EditorTab,
    decision: 'accept' | 'reject',
    finalContents?: string
  ): Promise<void> {
    const diff = tab.doc.diff
    if (!diff || tab.diffResolved) return
    tab.diffResolved = true

    if (diff.source === 'claude') {
      try {
        await api.integrations.resolveDiff(
          diff.tabName,
          decision,
          decision === 'accept' ? (finalContents ?? tab.instance?.getText() ?? '') : undefined
        )
      } catch (err) {
        tab.diffResolved = false
        showToast(t('editor.host.diffClaudeError'), 'error', { detail: String(err) })
        return
      }
      showToast(decision === 'accept' ? t('editor.host.diffAccepted') : t('editor.host.diffRejected'), 'info')
      await this.closeTab(tab, { force: true })
      return
    }

    if (diff.source === 'conflict') {
      const name = basename(diff.filePath)
      if (decision === 'accept') {
        const content = finalContents ?? tab.instance?.getText() ?? ''
        const ok = await this.writeDiffResultToDisk(diff.filePath, content)
        if (!ok) {
          tab.diffResolved = false
          return
        }
        await this.closeTab(tab, { force: true })
        return
      }
      await this.syncOpenFileTabFromDisk(diff.filePath)
      showToast(t('editor.host.loadedDiskVersion', { name }), 'info')
      await this.closeTab(tab, { force: true })
      return
    }

    if (diff.source === 'mcp') {
      const content = finalContents ?? tab.instance?.getText() ?? ''
      await api.integrations
        .resolveDiff(diff.tabName, decision, decision === 'accept' ? content : undefined)
        .catch(() => {})
      if (decision === 'accept' && diff.editable && diff.filePath) {
        await this.writeDiffResultToDisk(diff.filePath, content)
      }
      await this.closeTab(tab, { force: true })
      return
    }

    if (diff.source === 'cli') {
      const content = finalContents ?? tab.instance?.getText() ?? ''
      if (decision === 'accept' && diff.editable && diff.filePath) {
        const ok = await this.writeDiffResultToDisk(diff.filePath, content)
        if (!ok) {
          tab.diffResolved = false
          return
        }
      }
      await api.integrations
        .resolveDiff(diff.tabName, decision, decision === 'accept' ? content : undefined)
        .catch(() => {})
      await this.closeTab(tab, { force: true })
      return
    }

    if (decision === 'accept') {
      const content = finalContents ?? tab.instance?.getText() ?? ''
      if (diff.editable && diff.filePath) {
        const ok = await this.writeDiffResultToDisk(diff.filePath, content)
        if (!ok) {
          tab.diffResolved = false
          return
        }
      }
      await this.closeTab(tab, { force: true })
      return
    }

    const name = basename(diff.filePath)
    const detail =
      diff.source === 'git'
        ? t('editor.host.revertGitDetail')
        : t('editor.host.revertSessionDetail')
    const choice = await api.confirm(
      t('editor.host.revertTitle', { name }),
      detail,
      [t('editor.host.revert'), t('common.cancel')]
    )
    if (choice !== 0) {
      tab.diffResolved = false
      return
    }

    try {
      const openTab = this.tabs.find(
        (t) => !t.virtualUri && !t.doc.diff && !t.doc.untitled && samePath(t.doc.path, diff.filePath)
      )
      const format = await this.readPreservedFormat(diff.filePath, openTab)
      if (diff.source === 'git') {
        try {
          await api.git.revertFile(diff.filePath)
        } catch {
          await api.fs.write(diff.filePath, diff.originalText, format)
        }
      } else {
        await api.fs.write(diff.filePath, diff.originalText, format)
      }
      await this.syncOpenFileTabFromDisk(diff.filePath)
      showToast(t('editor.host.revertedToast', { name }), 'info')
      await this.closeTab(tab, { force: true })
    } catch (err) {
      tab.diffResolved = false
      showToast(t('editor.host.revertError', { name }), 'error', { detail: String(err) })
    }
  }

  private async writeDiffResultToDisk(filePath: string, content: string): Promise<boolean> {
    const openTab = this.tabs.find(
      (t) => !t.virtualUri && !t.doc.diff && !t.doc.untitled && samePath(t.doc.path, filePath)
    )
    try {
      const format = await this.readPreservedFormat(filePath, openTab)
      if (openTab) openTab.reloadSeq++
      const mtime = await api.fs.write(filePath, content, format)
      if (openTab) {
        openTab.reloadSeq++
        openTab.doc.mtime = mtime
        openTab.doc.text = content
        openTab.doc.savedText = content
        openTab.doc.conflict = undefined
        openTab.conflictMeta = undefined
        openTab.deletedOnDisk = false
        openTab.unreadableOnDisk = undefined
        openTab.dirty = false
        openTab.instance?.applyExternalChange(content, { flash: true })
        this.renderTab(openTab)
        if (this.active === openTab) this.renderChrome()
        this.emitTabs()
      }
      showToast(t('editor.host.appliedChanges', { name: basename(filePath) }), 'success')
      return true
    } catch (err) {
      showToast(t('editor.host.writeError', { name: basename(filePath) }), 'error', { detail: String(err) })
      return false
    }
  }

  private async syncOpenFileTabFromDisk(filePath: string): Promise<void> {
    const openTab = this.tabs.find(
      (t) => !t.virtualUri && !t.doc.diff && !t.doc.untitled && samePath(t.doc.path, filePath)
    )
    if (!openTab) return
    const seq = ++openTab.reloadSeq
    const r = await api.fs.read(
      filePath,
      openTab.explicitEncoding ? { encoding: openTab.explicitEncoding } : undefined
    )
    if (openTab.closed || seq !== openTab.reloadSeq || r.text == null) return
    openTab.doc.mtime = r.mtime
    openTab.doc.bom = !!r.bom
    openTab.doc.eol = r.eol ?? '\n'
    openTab.doc.encoding = r.encoding
    openTab.doc.text = r.text
    openTab.doc.savedText = r.text
    openTab.doc.conflict = undefined
    openTab.conflictMeta = undefined
    openTab.deletedOnDisk = false
    openTab.unreadableOnDisk = undefined
    openTab.dirty = false
    openTab.instance?.applyExternalChange(r.text, { flash: true })
    this.renderTab(openTab)
    if (this.active === openTab) this.renderChrome()
    this.emitTabs()
  }

  private async openGitHeadDiff(tab: EditorTab): Promise<void> {
    if (tab.doc.kind === 'binary') return
    const head = await api.git.show(tab.doc.path)
    if (head == null) {
      showToast(t('editor.host.noGitHead', { title: this.titleOf(tab) }), 'info')
      return
    }
    const current =
      tab.instance && !tab.instance.readOnly ? tab.instance.getText() : (tab.doc.text ?? '')
    await this.openDiff({
      tabName: `git:${tab.doc.path}`,
      filePath: tab.doc.path,
      originalText: head,
      proposedText: current,
      source: 'git',
      editable: true,
      leftLabel: t('editor.host.gitHeadLabel'),
      rightLabel: t('editor.host.workingTreeLabel')
    })
  }

  private async openBaselineDiff(tab: EditorTab): Promise<void> {
    if (tab.doc.kind === 'binary') return
    const base = (await api.fs.getBaseline(tab.doc.path)) ?? tab.prevDiskText
    if (base == null) {
      showToast(t('editor.host.noBaseline', { title: this.titleOf(tab) }), 'info')
      return
    }
    const current =
      tab.instance && !tab.instance.readOnly ? tab.instance.getText() : (tab.doc.text ?? '')
    await this.openDiff({
      tabName: `baseline:${tab.doc.path}`,
      filePath: tab.doc.path,
      originalText: base,
      proposedText: current,
      source: 'session',
      editable: true,
      leftLabel: t('editor.host.sessionBaselineLabel'),
      rightLabel: t('editor.host.workingTreeLabel')
    })
  }

  // ── Rendering: tabs, mode switcher, notices, empty/unreadable ──────────────

  private isTabDirty(tab: EditorTab): boolean {
    if (tab.virtualUri || tab.doc.unreadable || tab.instance?.readOnly) return false
    if (tab.doc.kind === 'binary') return tab.dirty
    if (tab.dirty) return true
    if (tab.doc.diff) {
      const current = tab.instance ? tab.instance.getText() : tab.doc.text
      return current != null && current !== tab.doc.diff.proposedText
    }
    const current = tab.instance && !tab.instance.readOnly ? tab.instance.getText() : tab.doc.text
    return current !== tab.doc.savedText
  }

  private titleOf(tab: EditorTab): string {
    if (tab.customTitleSpec) {
      return tab.customTitleSpec.kind === 'extension'
        ? t('editor.tabs.extensionTitle', { name: tab.customTitleSpec.name })
        : t('editor.tabs.outputTitle', { command: tab.customTitleSpec.command })
    }
    if (tab.customTitle) return tab.customTitle
    if (tab.virtualUri) {
      const low = tab.virtualUri.toLowerCase()
      if (low === 'byndery://settings') return t('editor.tabs.settings')
      if (low === 'byndery://keybindings') return t('editor.tabs.keybindings')
      if (low === 'byndery://schemes') return t('editor.tabs.schemes')
      if (low.startsWith('byndery://extension/')) {
        return t('editor.tabs.extensionTitle', { name: tab.virtualUri.slice('byndery://extension/'.length) })
      }
      if (low.startsWith('byndery://history/')) {
        return t('editor.tabs.outputId', { id: tab.virtualUri.slice('byndery://history/'.length) })
      }
    }
    if (tab.doc.diff) return basename(tab.doc.diff.filePath || tab.doc.diff.tabName)
    return tab.doc.untitled ?? basename(tab.doc.path)
  }

  private iconOf(tab: EditorTab): IconName {
    if (tab.virtualUri) {
      const low = tab.virtualUri.toLowerCase()
      if (low === 'byndery://settings') return 'gear'
      if (low === 'byndery://keybindings') return 'keyboard'
      if (low === 'byndery://schemes') return 'palette'
      if (low.startsWith('byndery://extension/')) return 'extensions'
      if (low.startsWith('byndery://history/')) return 'history'
    }
    if (tab.doc.diff) return 'diff'
    return fileIconFor(this.titleOf(tab), false)
  }

  private updateTabSelectionClasses(): void {
    for (const t of this.tabs) {
      const isAct = t === this.active
      t.el.classList.toggle('active', isAct)
      t.el.classList.toggle('is-active', isAct)
      t.el.setAttribute('aria-selected', String(isAct))
      t.el.tabIndex = isAct ? 0 : -1
    }
  }

  private renderAllTabs(): void {
    const pinnedTotal = countPinnedTabs(this.tabs)
    for (let i = 0; i < this.tabs.length; i++) {
      this.renderTab(this.tabs[i], pinnedTotal)
    }
    this.syncPinnedStickyOffsets()
    this.syncOverflowButton()
  }

  setVerticalTabs(vertical: boolean): void {
    if (this.verticalTabs === vertical) return
    this.verticalTabs = vertical
    try {
      localStorage.setItem('byndery.editor.tabLayout', vertical ? 'vertical' : 'horizontal')
    } catch {
      // Ignore storage errors.
    }
    this.applyTabLayoutState()
    this.syncPinnedStickyOffsets()
    this.syncOverflowButton()
  }

  private applyTabLayoutState(): void {
    this.el.classList.toggle('is-vertical-tabs', this.verticalTabs)
    this.tabsEl.setAttribute('aria-orientation', this.verticalTabs ? 'vertical' : 'horizontal')
  }

  private syncPinnedStickyOffsets(): void {
    if (this.verticalTabs) {
      for (const t of this.tabs) {
        t.el.style.position = ''
        t.el.style.left = ''
      }
      return
    }
    let leftPx = 0
    const pinnedTotal = countPinnedTabs(this.tabs)
    // Only cascade sticky offsets up to 3 pinned tabs so narrow viewports keep scroll room.
    const stickyCap = Math.min(pinnedTotal, 3)
    for (let i = 0; i < this.tabs.length; i++) {
      const t = this.tabs[i]
      if (t.pinned && i < stickyCap) {
        t.el.style.position = 'sticky'
        t.el.style.left = `${leftPx}px`
        leftPx += t.el.offsetWidth || 108
      } else {
        t.el.style.position = ''
        t.el.style.left = ''
      }
    }
  }

  private renderTab(tab: EditorTab, pinnedTotalOverride?: number): void {
    const title = this.titleOf(tab)
    const isAct = tab === this.active
    const isDirty = this.isTabDirty(tab)
    const isDiff = !!tab.doc.diff
    const idx = this.tabs.indexOf(tab)
    const pinnedTotal = pinnedTotalOverride ?? countPinnedTabs(this.tabs)
    const isLastPinned = tab.pinned && idx === pinnedTotal - 1 && this.tabs.length > pinnedTotal

    const dup =
      !tab.virtualUri &&
      !tab.doc.untitled &&
      !isDiff &&
      this.tabs.some(
        (other) =>
          other !== tab &&
          !other.virtualUri &&
          !other.doc.diff &&
          !other.doc.untitled &&
          basename(other.doc.path) === title
      )

    tab.el.className = 'tab'
    tab.el.classList.toggle('active', isAct)
    tab.el.classList.toggle('is-active', isAct)
    tab.el.classList.toggle('preview', tab.preview)
    tab.el.classList.toggle('is-preview', tab.preview)
    tab.el.classList.toggle('is-pinned', tab.pinned)
    tab.el.classList.toggle('is-last-pinned', isLastPinned)
    tab.el.classList.toggle('dirty', isDirty)
    tab.el.classList.toggle(
      'conflict',
      tab.doc.conflict != null || tab.doc.binaryConflict != null || tab.deletedOnDisk || !!tab.unreadableOnDisk
    )
    tab.el.classList.toggle('diff-tab', isDiff)
    tab.el.setAttribute('aria-selected', String(isAct))
    tab.el.tabIndex = isAct ? 0 : -1

    const tooltipPath = tab.virtualUri
      ? title
      : tab.doc.diff
        ? `${tab.doc.diff.filePath} (${tab.doc.diff.source})`
        : tab.doc.untitled ?? (relative(this.root(), tab.doc.path) || tab.doc.path)
    tab.el.title = tab.deletedOnDisk
      ? t('editor.tabs.removedFromDiskTooltip', { path: tooltipPath })
      : tooltipPath

    const iconName = this.iconOf(tab)
    const iconBadge = h('span', `tab-ic-badge ic-${iconName} ${fileIconToneClass(iconName)}`)
    iconBadge.append(svgIcon(iconName, 'tab-ic'))

    const labelEl = h('span', 'label tab-title', title)
    if (tab.doc.unreadable === 'missing' || tab.deletedOnDisk) labelEl.style.textDecoration = 'line-through'

    const textWrap = h('span', 'tab-text')
    textWrap.append(labelEl)

    let parentSub = ''
    if (!tab.virtualUri && !tab.doc.untitled && !isDiff) {
      const rel = relative(this.root(), tab.doc.path)
      if (rel) {
        const slash = rel.lastIndexOf('/')
        if (slash > 0) parentSub = rel.slice(0, slash)
      } else {
        const d = dirname(tab.doc.path)
        if (d !== tab.doc.path) parentSub = basename(d) || d
      }
    } else if (isDiff && tab.doc.diff?.filePath) {
      const rel = relative(this.root(), tab.doc.diff.filePath)
      if (rel) {
        const slash = rel.lastIndexOf('/')
        if (slash > 0) parentSub = rel.slice(0, slash)
      } else {
        const d = dirname(tab.doc.diff.filePath)
        if (d !== tab.doc.diff.filePath) parentSub = basename(d) || d
      }
    }

    if (parentSub) {
      textWrap.append(h('span', 'tab-sub', parentSub))
    }

    const parts: Element[] = [iconBadge, textWrap]

    if (isDiff) {
      const tag = tab.doc.diff!.source === 'claude' ? 'Claude' : t('editor.tabs.diffBadge')
      parts.push(h('span', 'tab-badge', tag))
    } else if (dup) {
      const rel = relative(this.root(), tab.doc.path) ?? tab.doc.path
      const parent = rel.split('/').slice(-2, -1)[0] ?? ''
      if (parent) parts.push(h('span', 'meta', parent))
    }

    const actionBtn = h('button', `close${tab.pinned ? ' is-pin-btn' : ''}`)
    actionBtn.type = 'button'
    actionBtn.tabIndex = -1
    if (tab.pinned) {
      const unpinLabel = t('editor.tabs.unpinTitle', { title })
      actionBtn.title = unpinLabel
      actionBtn.setAttribute('aria-label', unpinLabel)
      actionBtn.append(svgIcon('pinned'))
      actionBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        this.unpinEditor(tab)
      })
    } else {
      actionBtn.title = t('common.close')
      actionBtn.setAttribute('aria-label', t('editor.tabs.closeTitle', { title }))
      actionBtn.append(svgIcon('close'))
      actionBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void this.closeTab(tab)
      })
    }

    tab.el.replaceChildren(...parts, actionBtn)
  }

  private renderChrome(): void {
    const tab = this.active
    if (!tab) {
      this.renderEmptyState()
      return
    }

    this.renderModeSwitcher(tab)
    this.syncMoreButtonVisibility()
    this.renderNoticeBar()
    this.emitFormat()

    if (tab.doc.unreadable) {
      this.modeMountEl.hidden = true
      this.renderUnreadableBanner(tab)
      this.emptyEl.hidden = false
    } else {
      this.modeMountEl.hidden = false
      this.emptyEl.hidden = true
    }
  }

  private syncMoreButtonVisibility(): void {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.unreadable || tab.doc.diff) {
      this.moreBtn.hidden = true
      return
    }
    const moreText = t('common.more').toLowerCase()
    const modeHasOwnMore =
      !!this.modeToolbarSlot.querySelector('[data-editor-more], button[aria-label*="More" i]') ||
      Array.from(this.modeToolbarSlot.querySelectorAll('button[aria-label]')).some((b) =>
        (b.getAttribute('aria-label') || '').toLowerCase().includes(moreText)
      )
    this.moreBtn.hidden = modeHasOwnMore
  }

  private async openEditorMoreMenu(): Promise<void> {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.unreadable || tab.doc.diff) return

    const modeCmds = tab.instance?.getCommands() ?? []
    const secondaryIds = new Set([
      'code.formatDocument',
      'code.minifyDocument',
      'code.toggleWrap',
      'code.find',
      'code.foldAll',
      'code.unfoldAll',
      'log.toggleWrap',
      'log.copyFiltered',
      'log.toggleView'
    ])
    const cmdItems = modeCmds.filter((c) => secondaryIds.has(c.id))
    const fmtInfo = this.getActiveFormatInfo()
    const modes = this.registry
      .compatibleModes(tab.doc.path, tab.doc)
      .filter((m) => m.id !== 'workbench-view')

    const items: MenuItem[] = []
    for (const c of cmdItems) {
      items.push({
        id: `cmd:${c.id}`,
        label: c.label,
        accel: c.shortcut,
        icon:
          c.id === 'code.formatDocument'
            ? 'sparkle'
            : c.id === 'code.toggleWrap' || c.id === 'log.toggleWrap'
              ? 'wordWrap'
              : c.id === 'code.find'
                ? 'search'
                : c.id === 'log.copyFiltered'
                  ? 'copy'
                  : c.id === 'log.toggleView'
                    ? 'code'
                    : undefined
      })
    }

    if (fmtInfo) {
      if (items.length > 0) items.push({ separator: true })
      items.push({
        id: 'change-encoding',
        label: t('editor.encoding.changeEncoding'),
        icon: 'encoding',
        hint: fmtInfo.encodingLabel
      })
      if (fmtInfo.canChangeEol) {
        items.push({
          id: 'change-eol',
          label: t('editor.eol.changeEol'),
          hint: fmtInfo.eol === '\r\n' ? 'CRLF' : 'LF'
        })
      }
    }

    if (items.length > 0) items.push({ separator: true })
    items.push({
      id: 'toggle-vertical-tabs',
      label: this.verticalTabs ? t('editor.tabs.switchHorizontal') : t('editor.tabs.switchVertical'),
      icon: this.verticalTabs ? 'viewTabsHorizontal' : 'viewTabsVertical'
    })

    if (modes.length > 1) {
      items.push({
        id: 'reopen-with',
        label: t('editor.tabs.reopenEditorWith'),
        icon: 'layers',
        submenu: modes.map((m) => ({
          id: `mode:${m.id}`,
          label: modeDisplayLabel(m),
          icon: modeIconFor(m.id),
          checked: m.id === tab.modeId,
          enabled: m.id !== tab.modeId
        }))
      })
    }

    if (!tab.doc.untitled) {
      items.push({ separator: true })
      if (tab.doc.kind === 'text') {
        items.push({ id: 'diff-git', label: t('editor.host.compareWithGitHead'), icon: 'diff' })
      }
      items.push({ id: 'open-ide', label: t('editor.host.openInExternalIde'), icon: 'externalLink' })
    }

    const picked = await api.menu(items, anchorFromElement(this.moreBtn, { preferAbove: false, align: 'right' }))
    if (!picked) return
    if (picked.startsWith('cmd:')) {
      const targetId = picked.slice(4)
      cmdItems.find((c) => c.id === targetId)?.run()
    } else if (picked === 'change-encoding') {
      window.dispatchEvent(new CustomEvent('byndery:change-encoding', { bubbles: true, cancelable: true }))
    } else if (picked === 'change-eol') {
      window.dispatchEvent(new CustomEvent('byndery:change-eol', { bubbles: true, cancelable: true }))
    } else if (picked === 'toggle-vertical-tabs') {
      this.setVerticalTabs(!this.verticalTabs)
    } else if (picked.startsWith('mode:')) {
      await this.switchTabMode(tab, picked.slice(5))
    } else if (picked === 'diff-git') {
      await this.openGitHeadDiff(tab)
    } else if (picked === 'open-ide') {
      const sel = tab.instance?.getSelectionRange() ?? null
      this.onOpenInIde.emit({
        path: tab.doc.path,
        line: sel?.startLine ?? 1,
        col: sel?.startCol ?? 1
      })
    }
  }

  private renderModeSwitcher(tab: EditorTab): void {
    if (tab.virtualUri || tab.doc.unreadable || tab.doc.diff) {
      this.modeSwitcherEl.hidden = true
      this.modeSwitcherEl.replaceChildren()
      return
    }

    const modes = this.registry.compatibleModes(tab.doc.path, tab.doc).filter((m) => m.id !== 'workbench-view')
    if (modes.length <= 1) {
      this.modeSwitcherEl.hidden = true
      this.modeSwitcherEl.replaceChildren()
      return
    }

    // Ultra-compact icon-only segmented pair when 2 views exist (e.g. [Log Studio | Source Code])
    if (modes.length === 2) {
      const seg = h('div', 'ed-mode-seg')
      seg.setAttribute('role', 'group')
      seg.setAttribute('aria-label', t('editor.mode.viewModeGroup'))
      for (const m of modes) {
        const isCurrent = m.id === tab.modeId
        const mLabel = modeDisplayLabel(m)
        const b = h('button', 'ed-mode-seg-btn')
        b.type = 'button'
        b.setAttribute('aria-pressed', String(isCurrent))
        b.title = isCurrent
          ? t('editor.mode.activeTooltip', { mode: mLabel })
          : t('editor.mode.switchToTooltip', { mode: mLabel })
        b.setAttribute('aria-label', mLabel)
        b.append(svgIcon(modeIconFor(m.id), 'ic'))
        if (!isCurrent) {
          b.addEventListener('click', () => void this.switchTabMode(tab, m.id))
        }
        seg.append(b)
      }
      this.modeSwitcherEl.replaceChildren(seg)
      this.modeSwitcherEl.hidden = false
      return
    }

    // Compact icon + caret trigger when 3+ views exist (zero wide text pill crowding tabs)
    const activeDesc = this.registry.get(tab.modeId)
    const label = activeDesc ? modeDisplayLabel(activeDesc) : tab.modeId
    const btn = h('button', 'ed-mode-btn')
    btn.type = 'button'
    btn.title = t('editor.mode.viewSwitchTooltip', { mode: label })
    btn.setAttribute('aria-label', t('editor.mode.switchViewAria', { mode: label }))
    btn.setAttribute('aria-haspopup', 'menu')
    btn.append(
      svgIcon(modeIconFor(tab.modeId), 'ed-tb-ic'),
      svgIcon('chevronDown', 'ed-mode-caret')
    )
    btn.addEventListener('click', async () => {
      const chosen = await api.menu(
        modes.map((m) => ({
          id: m.id,
          label: modeDisplayLabel(m),
          icon: modeIconFor(m.id),
          checked: m.id === tab.modeId,
          enabled: m.id !== tab.modeId
        })),
        anchorFromElement(btn, { preferAbove: false, align: 'right' })
      )
      if (chosen && chosen !== tab.modeId) {
        await this.switchTabMode(tab, chosen)
      }
    })

    this.modeSwitcherEl.replaceChildren(btn)
    this.modeSwitcherEl.hidden = false
  }

  private renderNoticeBar(): void {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.unreadable || tab.doc.diff) {
      this.noticeEl.hidden = true
      this.noticeEl.replaceChildren()
      return
    }

    if (tab.deletedOnDisk) {
      this.noticeEl.className = 'ed-notice conflict'
      const ic = svgIcon('warning', 'ed-notice-ic')
      const msg = h('span', 'ed-notice-msg', t('editor.notice.deletedOnDisk'))

      const saveBtn = h('button', 'ed-notice-btn ed-notice-btn-primary', t('common.save'))
      saveBtn.type = 'button'
      saveBtn.addEventListener('click', () => void this.save())

      const saveAsBtn = h('button', 'ed-notice-btn', t('editor.host.saveAsEllipsis'))
      saveAsBtn.type = 'button'
      saveAsBtn.addEventListener('click', () => void this.saveAs())

      const closeBtn = h('button', 'ed-notice-btn', t('editor.tabs.closeTab'))
      closeBtn.type = 'button'
      closeBtn.addEventListener('click', () => void this.closeTab(tab, { force: true }))

      this.noticeEl.replaceChildren(ic, msg, h('span', 'spacer'), saveBtn, saveAsBtn, closeBtn)
      this.noticeEl.hidden = false
      return
    }

    if (tab.unreadableOnDisk) {
      this.noticeEl.className = 'ed-notice conflict'
      const ic = svgIcon('warning', 'ed-notice-ic')
      const kindLabel =
        tab.unreadableOnDisk === 'binary'
          ? t('editor.notice.kindBinary')
          : tab.unreadableOnDisk === 'too-large'
            ? t('editor.notice.kindTooLarge')
            : tab.unreadableOnDisk === 'permission'
              ? t('editor.notice.kindPermission')
              : tab.unreadableOnDisk === 'directory'
                ? t('editor.notice.kindDirectory')
                : t('editor.notice.kindUnreadable')
      const msg = h(
        'span',
        'ed-notice-msg',
        t('editor.notice.becameUnreadable', { title: this.titleOf(tab), kind: kindLabel })
      )

      const saveBtn = h('button', 'ed-notice-btn ed-notice-btn-primary', t('editor.notice.saveOverwrite'))
      saveBtn.type = 'button'
      saveBtn.addEventListener('click', () => void this.save())

      const saveAsBtn = h('button', 'ed-notice-btn', t('editor.host.saveAsEllipsis'))
      saveAsBtn.type = 'button'
      saveAsBtn.addEventListener('click', () => void this.saveAs())

      this.noticeEl.replaceChildren(ic, msg, h('span', 'spacer'), saveBtn, saveAsBtn)
      this.noticeEl.hidden = false
      return
    }

    if (tab.doc.conflict != null) {
      this.noticeEl.className = 'ed-notice conflict'
      const ic = svgIcon('warning', 'ed-notice-ic')
      const msg = h('span', 'ed-notice-msg', t('editor.notice.changedConflict', { title: this.titleOf(tab) }))

      const diffBtn = h('button', 'ed-notice-btn', t('editor.notice.viewDiff'))
      diffBtn.type = 'button'
      diffBtn.addEventListener('click', () => {
        const current = tab.instance?.getText() ?? tab.doc.text ?? ''
        void this.openDiff({
          tabName: `conflict:${tab.doc.path}`,
          filePath: tab.doc.path,
          originalText: tab.doc.conflict!,
          proposedText: current,
          source: 'conflict',
          editable: true
        })
      })

      const reloadBtn = h('button', 'ed-notice-btn', t('editor.notice.useDiskVersion'))
      reloadBtn.type = 'button'
      reloadBtn.addEventListener('click', () => {
        tab.reloadSeq++
        const nextText = tab.doc.conflict!
        if (tab.conflictMeta) {
          tab.doc.mtime = tab.conflictMeta.mtime
          tab.doc.bom = tab.conflictMeta.bom
          tab.doc.eol = tab.conflictMeta.eol
          tab.doc.encoding = tab.conflictMeta.encoding
        }
        tab.doc.text = nextText
        tab.doc.savedText = nextText
        tab.doc.conflict = undefined
        tab.conflictMeta = undefined
        tab.dirty = false
        tab.instance?.applyExternalChange(nextText, { flash: true })
        this.renderTab(tab)
        this.renderNoticeBar()
        this.emitTabs()
      })

      const keepBtn = h('button', 'ed-notice-btn ed-notice-btn-primary', t('editor.notice.keepMine'))
      keepBtn.type = 'button'
      keepBtn.addEventListener('click', () => {
        if (tab.conflictMeta) {
          tab.doc.mtime = tab.conflictMeta.mtime
        }
        if (tab.doc.conflict != null) {
          tab.doc.savedText = tab.doc.conflict
        }
        tab.doc.conflict = undefined
        tab.conflictMeta = undefined
        tab.dirty = true
        this.renderTab(tab)
        this.renderNoticeBar()
        this.emitTabs()
      })

      this.noticeEl.replaceChildren(ic, msg, h('span', 'spacer'), diffBtn, reloadBtn, keepBtn)
      this.noticeEl.hidden = false
      return
    }

    if (tab.doc.binaryConflict != null) {
      this.noticeEl.className = 'ed-notice conflict'
      const ic = svgIcon('warning', 'ed-notice-ic')
      const msg = h('span', 'ed-notice-msg', t('editor.notice.changedConflict', { title: this.titleOf(tab) }))

      const reloadBtn = h('button', 'ed-notice-btn', t('editor.notice.useDiskVersion'))
      reloadBtn.type = 'button'
      reloadBtn.addEventListener('click', () => {
        void (async () => {
          try {
            const bytes = await api.fs.readBytes(tab.doc.path)
            const meta = await api.fs.inspectBinary(tab.doc.path)
            tab.reloadSeq++
            tab.lastSavedSig = byteSignature(bytes)
            tab.doc.bytes = bytes
            tab.doc.binaryRev = (tab.doc.binaryRev ?? 1) + 1
            tab.doc.mtime = meta.mtime
            tab.doc.size = meta.size
            tab.doc.binaryConflict = undefined
            tab.dirty = false
            await tab.instance?.applyExternalBytes?.(bytes, { flash: true })
            this.renderTab(tab)
            this.renderNoticeBar()
            this.emitTabs()
          } catch (err) {
            showToast(t('editor.notice.reloadError'), 'error', { detail: String(err) })
          }
        })()
      })

      const saveCopyBtn = h('button', 'ed-notice-btn', t('editor.host.saveCopyAs'))
      saveCopyBtn.type = 'button'
      saveCopyBtn.addEventListener('click', () => void this.saveAs())

      const keepBtn = h('button', 'ed-notice-btn ed-notice-btn-primary', t('editor.notice.keepMine'))
      keepBtn.type = 'button'
      keepBtn.addEventListener('click', () => {
        tab.doc.binaryConflict = undefined
        tab.dirty = true
        this.renderTab(tab)
        this.renderNoticeBar()
        this.emitTabs()
      })

      this.noticeEl.replaceChildren(ic, msg, h('span', 'spacer'), reloadBtn, saveCopyBtn, keepBtn)
      this.noticeEl.hidden = false
      return
    }

    if (tab.doc.kind === 'binary' && (tab.doc.writeLocked || tab.doc.lockedBy)) {
      this.noticeEl.className = 'ed-notice external'
      const ic = svgIcon('info', 'ed-notice-ic')
      const lockText = tab.doc.writeLocked
        ? tab.doc.lockedBy
          ? t('editor.notice.writeLockedBy', { owner: tab.doc.lockedBy })
          : t('editor.notice.writeLocked')
        : tab.doc.lockedBy
          ? t('editor.notice.lockDetectedBy', { owner: tab.doc.lockedBy })
          : t('editor.notice.lockDetected')
      const msg = h('span', 'ed-notice-msg', lockText)
      const saveCopyBtn = h('button', 'ed-notice-link', t('editor.host.saveCopyAs'))
      saveCopyBtn.type = 'button'
      saveCopyBtn.addEventListener('click', () => void this.saveAs())

      this.noticeEl.replaceChildren(ic, msg, h('span', 'spacer'), saveCopyBtn)
      this.noticeEl.hidden = false
      return
    }

    if (tab.externalNoticeVisible) {
      this.noticeEl.className = 'ed-notice external'
      const dot = h('span', 'ed-notice-dot')
      const msg = h('span', 'ed-notice-msg', t('editor.notice.updatedExternally'))
      const children: HTMLElement[] = [dot, msg]
      if (tab.doc.kind === 'text') {
        const viewDiffBtn = h('button', 'ed-notice-link', t('editor.notice.viewDiff'))
        viewDiffBtn.type = 'button'
        viewDiffBtn.addEventListener('click', () => {
          this.clearExternalNotice(tab)
          this.renderNoticeBar()
          void this.openBaselineDiff(tab)
        })
        children.push(viewDiffBtn)
      }
      const dismissBtn = h('button', 'ed-notice-dismiss')
      dismissBtn.type = 'button'
      dismissBtn.setAttribute('aria-label', t('common.dismiss'))
      dismissBtn.append(svgIcon('close'))
      dismissBtn.addEventListener('click', () => {
        this.clearExternalNotice(tab)
        this.renderNoticeBar()
      })

      children.push(h('span', 'spacer'), dismissBtn)
      this.noticeEl.replaceChildren(...children)
      this.noticeEl.hidden = false
      return
    }

    this.noticeEl.hidden = true
    this.noticeEl.replaceChildren()
  }

  private renderEmptyState(): void {
    this.modeMountEl.hidden = true
    this.noticeEl.hidden = true
    this.modeSwitcherEl.hidden = true
    this.moreBtn.hidden = true
    this.emitFormat()

    const card = h('div', 'ed-empty-card')
    const title = h('div', 'ed-empty-title', t('editor.empty.title'))
    const actions = h('div', 'ed-empty-actions')

    const newNoteBtn = h('button', 'ed-empty-btn ed-empty-btn-primary')
    newNoteBtn.type = 'button'
    newNoteBtn.append(svgIcon('fileMd', 'ed-empty-ic'), h('span', '', t('editor.empty.newFile')))
    newNoteBtn.addEventListener('click', () => void this.newUntitled())

    const newSheetBtn = h('button', 'ed-empty-btn')
    newSheetBtn.type = 'button'
    newSheetBtn.append(svgIcon('fileSheet', 'ed-empty-ic'), h('span', '', t('editor.empty.newWorkbook')))
    newSheetBtn.addEventListener('click', () => void this.newOfficeUntitled('xlsx'))

    const newDocBtn = h('button', 'ed-empty-btn')
    newDocBtn.type = 'button'
    newDocBtn.append(svgIcon('fileDoc', 'ed-empty-ic'), h('span', '', t('editor.empty.newDocument')))
    newDocBtn.addEventListener('click', () => void this.newOfficeUntitled('docx'))

    const openFileBtn = h('button', 'ed-empty-btn')
    openFileBtn.type = 'button'
    openFileBtn.append(svgIcon('folderOpen', 'ed-empty-ic'), h('span', '', t('editor.empty.openFile')))
    openFileBtn.addEventListener('click', async () => {
      const picked = await api.workspace.pickFile()
      if (picked) await this.open(picked, { pin: true })
    })

    actions.append(newNoteBtn, newSheetBtn, newDocBtn, openFileBtn)
    card.append(title, actions)
    this.emptyEl.replaceChildren(card)
    this.emptyEl.hidden = false
  }

  private renderUnreadableBanner(tab: EditorTab): void {
    const reason = tab.doc.unreadable
    const card = h('div', 'ed-empty-card ed-unreadable-card')

    const iconName =
      reason === 'missing' || reason === 'permission' || reason === 'error'
        ? 'warning'
        : reason === 'directory'
          ? 'folder'
          : 'file'
    const heading =
      reason === 'binary'
        ? t('editor.unreadable.binaryTitle')
        : reason === 'too-large'
          ? t('editor.unreadable.tooLargeTitle', { limit: tab.doc.kind === 'binary' ? '200 MB' : '8 MB' })
          : reason === 'permission'
            ? t('editor.unreadable.permissionTitle')
            : reason === 'directory'
              ? t('editor.unreadable.directoryTitle')
              : reason === 'error'
                ? t('editor.unreadable.errorTitle')
                : t('editor.unreadable.missingTitle')
    const subtitle =
      reason === 'binary'
        ? t('editor.unreadable.binarySubtitle')
        : reason === 'too-large'
          ? tab.doc.kind === 'binary'
            ? t('editor.unreadable.tooLargeBinarySubtitle')
            : t('editor.unreadable.tooLargeTextSubtitle')
          : reason === 'permission'
            ? t('editor.unreadable.permissionSubtitle')
            : reason === 'directory'
              ? t('editor.unreadable.directorySubtitle')
              : reason === 'error'
                ? t('editor.unreadable.errorSubtitle')
                : t('editor.unreadable.missingSubtitle')

    card.append(
      svgIcon(iconName, 'ed-unreadable-ic'),
      h('div', 'ed-empty-title', heading),
      h('div', 'ed-empty-sub', subtitle)
    )

    const actions = h('div', 'ed-empty-actions')
    if (reason !== 'missing') {
      const openExt = h('button', 'ed-empty-btn ed-empty-btn-primary')
      openExt.type = 'button'
      openExt.append(svgIcon('external', 'ed-empty-ic'), h('span', '', t('editor.host.openExternally')))
      openExt.addEventListener('click', () => api.fs.openExternal(tab.doc.path))

      const revealBtn = h('button', 'ed-empty-btn')
      revealBtn.type = 'button'
      revealBtn.append(svgIcon('folder', 'ed-empty-ic'), h('span', '', revealInOsLabel()))
      revealBtn.addEventListener('click', () => api.fs.reveal(tab.doc.path))
      actions.append(openExt, revealBtn)
    } else {
      const closeBtn = h('button', 'ed-empty-btn')
      closeBtn.type = 'button'
      closeBtn.append(svgIcon('close', 'ed-empty-ic'), h('span', '', t('editor.tabs.closeTab')))
      closeBtn.addEventListener('click', () => void this.closeTab(tab, { force: true }))
      actions.append(closeBtn)
    }

    card.append(actions)
    this.emptyEl.replaceChildren(card)
  }

  // ── Full VS Code Tab Context Menu & Keyboard Navigation ────────────────────

  private async showTabContextMenu(tab: EditorTab): Promise<void> {
    const isRealFile = !tab.virtualUri && !tab.doc.untitled && !tab.doc.diff
    const isBinary = tab.doc.kind === 'binary'
    const modes =
      !tab.virtualUri && !tab.doc.diff && !tab.doc.unreadable
        ? this.registry.compatibleModes(tab.doc.path, tab.doc).filter((m) => m.id !== 'workbench-view')
        : []
    const revealLabel =
      api.platform === 'darwin'
        ? t('editor.tabs.revealFinder')
        : api.platform === 'win32'
          ? t('editor.tabs.revealExplorer')
          : t('editor.tabs.revealFileManager')

    const hasOthers = selectTabsForBatchClose(this.tabs, 'others', tab, (item) => this.isTabDirty(item)).length > 0
    const hasRight = selectTabsForBatchClose(this.tabs, 'right', tab, (item) => this.isTabDirty(item)).length > 0
    const hasLeft = selectTabsForBatchClose(this.tabs, 'left', tab, (item) => this.isTabDirty(item)).length > 0
    const hasSaved = selectTabsForBatchClose(this.tabs, 'saved', tab, (item) => this.isTabDirty(item)).length > 0
    const hasUnpinned = selectTabsForBatchClose(this.tabs, 'all', tab, (item) => this.isTabDirty(item)).length > 0

    const items: MenuItem[] = [
      { id: 'close', label: t('common.close'), accel: 'Mod+W', icon: 'close' },
      { id: 'others', label: t('editor.tabs.closeOthers'), enabled: hasOthers },
      { id: 'right', label: t('editor.tabs.closeToRight'), enabled: hasRight },
      { id: 'left', label: t('editor.tabs.closeToLeft'), enabled: hasLeft },
      { id: 'saved', label: t('editor.tabs.closeSaved'), accel: 'Mod+K U', enabled: hasSaved },
      { id: 'all', label: t('editor.tabs.closeAll'), accel: 'Mod+K Mod+W', enabled: hasUnpinned },
      { separator: true },
      ...(tab.preview ? [{ id: 'keep-open', label: t('editor.tabs.keepOpen'), accel: 'Mod+K Enter', icon: 'check' }] : []),
      ...(!tab.doc.diff
        ? [
            {
              id: tab.pinned ? 'unpin' : 'pin',
              label: tab.pinned ? t('editor.tabs.unpin') : t('editor.tabs.pin'),
              accel: 'Mod+K Shift+Enter',
              icon: tab.pinned ? 'pinned' : 'pin'
            }
          ]
        : []),
      {
        id: 'reopen-closed',
        label: t('editor.tabs.reopenClosed'),
        accel: 'Mod+Shift+T',
        enabled: !this.closedEditorsStack.isEmpty
      },
      {
        id: 'toggle-vertical-tabs',
        label: this.verticalTabs ? t('editor.tabs.switchHorizontal') : t('editor.tabs.switchVertical'),
        icon: this.verticalTabs ? 'viewTabsHorizontal' : 'viewTabsVertical'
      },
      ...(modes.length > 1
        ? [
            { separator: true },
            ...modes
              .filter((m) => m.id !== tab.modeId)
              .map((m) => ({
                id: `mode:${m.id}`,
                label: t('editor.tabs.reopenWith', { mode: modeDisplayLabel(m) }),
                icon: 'code'
              }))
          ]
        : []),
      ...(isRealFile
        ? [
            { separator: true },
            { id: 'copy', label: t('editor.tabs.copyPath'), accel: 'Mod+Shift+C', icon: 'copy' },
            { id: 'copy-rel', label: t('editor.tabs.copyRelativePath'), icon: 'clipboard' },
            {
              id: 'reveal-tree',
              label: t('editor.tabs.revealInExplorerView'),
              icon: 'files',
              enabled: relative(this.root(), tab.doc.path) != null
            },
            { id: 'reveal', label: revealLabel, icon: 'folderOpen' },
            ...(isBinary
              ? [{ id: 'open-external', label: t('editor.host.openExternally'), icon: 'external' }]
              : [
                  { separator: true },
                  { id: 'ide', label: t('editor.host.openInExternalIde'), icon: 'external' },
                  { id: 'diff-git', label: t('editor.host.compareWithGitHead'), icon: 'diff' }
                ])
          ]
        : [])
    ]

    const id = await api.menu(items, anchorFromElement(tab.el))
    if (!id) return

    switch (id) {
      case 'close':
        await this.closeTab(tab)
        break
      case 'others':
        await this.closeOthers(tab)
        break
      case 'right':
        await this.closeToRight(tab)
        break
      case 'left':
        await this.closeToLeft(tab)
        break
      case 'saved':
        await this.closeSaved()
        break
      case 'all':
        await this.closeAll()
        break
      case 'keep-open':
        this.keepOpen(tab)
        break
      case 'pin':
        this.pinEditor(tab)
        break
      case 'unpin':
        this.unpinEditor(tab)
        break
      case 'reopen-closed':
        await this.reopenClosedEditor()
        break
      case 'toggle-vertical-tabs':
        this.setVerticalTabs(!this.verticalTabs)
        break
      case 'open-external':
        api.fs.openExternal(tab.doc.path)
        break
      case 'ide': {
        const sel = tab === this.active ? tab.instance?.getSelectionRange() : null
        this.onOpenInIde.emit({
          path: tab.doc.path,
          line: sel?.startLine ?? 1,
          col: sel?.startCol ?? 1
        })
        break
      }
      case 'diff-git':
        await this.openGitHeadDiff(tab)
        break
      case 'copy': {
        const nativePath = toOsPath(tab.doc.path)
        api.clipboard.write(nativePath)
        showToast(t('editor.tabs.copiedPath', { path: nativePath }), 'info', { durationMs: 1800 })
        break
      }
      case 'copy-rel': {
        const rel = relative(this.root(), tab.doc.path) || basename(tab.doc.path)
        api.clipboard.write(rel)
        showToast(t('editor.tabs.copiedRelativePath', { path: rel }), 'info', { durationMs: 1800 })
        break
      }
      case 'reveal-tree':
        this.onRevealInTree.emit(tab.doc.path)
        break
      case 'reveal':
        api.fs.reveal(tab.doc.path)
        break
      default:
        if (id.startsWith('mode:')) {
          await this.switchTabMode(tab, id.slice(5))
        }
        break
    }
  }

  private handleTablistKeydown(e: KeyboardEvent): void {
    if (this.tabs.length === 0) return
    const focusedIdx = this.tabs.findIndex((t) => t.el === document.activeElement)
    if (focusedIdx < 0) return

    let nextIdx = -1
    if (e.key === 'ArrowRight' || (this.verticalTabs && e.key === 'ArrowDown')) {
      nextIdx = (focusedIdx + 1) % this.tabs.length
    } else if (e.key === 'ArrowLeft' || (this.verticalTabs && e.key === 'ArrowUp')) {
      nextIdx = (focusedIdx - 1 + this.tabs.length) % this.tabs.length
    } else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = this.tabs.length - 1
    else if (e.key === 'Enter' || (!this.verticalTabs && e.key === 'ArrowDown')) {
      e.preventDefault()
      void this.activate(this.tabs[focusedIdx]).then(() => this.focus())
      return
    } else if (e.key === 'Delete') {
      e.preventDefault()
      void this.closeTab(this.tabs[focusedIdx])
      return
    }

    if (nextIdx >= 0) {
      e.preventDefault()
      const target = this.tabs[nextIdx]
      void this.activate(target)
      target.el.focus()
    }
  }

  // ── Emitters ───────────────────────────────────────────────────────────────

  private buildSelectionSnapshot(): SelectionSnapshot | null {
    const tab = this.active
    if (!tab || tab.virtualUri || tab.doc.unreadable || tab.doc.untitled) return null
    const filePath = tab.doc.diff ? tab.doc.diff.filePath : tab.doc.path
    if (!filePath) return null
    const sel = tab.instance?.getSelectionRange()
    if (!sel) return null
    return {
      text: sel.text,
      filePath,
      startLine: sel.startLine,
      startCol: sel.startCol,
      endLine: sel.endLine,
      endCol: sel.endCol,
      isEmpty: sel.isEmpty
    }
  }

  private emitSelection(): void {
    this.onSelectionChange.emit(this.buildSelectionSnapshot())
  }

  private emitTabs(): void {
    this.onTabsChange.emit(this.getOpenTabs())
  }

  private emitFormat(): void {
    this.onFormatChange.emit(this.getActiveFormatInfo())
  }
}
