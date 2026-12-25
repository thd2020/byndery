<template>
  <div
    ref="rootRef"
    class="byndery-umo-root"
    :class="{ 'byndery-reload-flash': reloadFlash }"
  >
    <UmoEditor
      v-if="editorMounted"
      ref="umoRef"
      v-bind="editorOptions"
      @created="handleCreated"
      @changed="handleChanged"
      @changed:selection="handleSelectionChanged"
      @changed:page-size="handlePageDirty"
      @changed:page-orientation="handlePageDirty"
      @changed:page-margin="handlePageDirty"
      @changed:page-background="handlePageDirty"
      @changed:toolbar="handleToolbarChanged"
      @changed:page-layout="handleLayoutChanged"
    >
      <template #toolbar_export>
        <div class="byndery-export-btn-group">
          <button
            type="button"
            class="byndery-export-btn"
            :disabled="exporting"
            title="Export as Word (.docx)"
            @click="handleExportDocx"
          >
            DOCX
          </button>
          <button
            type="button"
            class="byndery-export-btn"
            :disabled="exporting"
            title="Export as Markdown (.md)"
            @click="handleExportMarkdown"
          >
            Markdown
          </button>
          <button
            type="button"
            class="byndery-export-btn"
            :disabled="exporting"
            title="Export as PNG image"
            @click="handleExportImage"
          >
            PNG
          </button>
          <button
            type="button"
            class="byndery-export-btn"
            :disabled="exporting"
            title="Print / Save as PDF"
            @click="handlePrint"
          >
            Print / PDF
          </button>
        </div>
      </template>
    </UmoEditor>
  </div>
</template>

<script setup lang="ts">
import { UmoEditor } from '@umoteam/editor'
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { UmoOfficeBridge } from './bridge'
import {
  exportDocxBuffer,
  exportMarkdownBuffer,
  importDocxBuffer,
  printDocumentCspSafe,
  type DocxPageSetup,
  type UmoPageSnapshot,
} from './docx-io'
import { isLegacyDocPayload, legacyDocPayloadToHtml } from './importers/legacy-doc'
import { importOdtBuffer } from './importers/odt'
import { exportRtfBuffer, importRtfText } from './importers/rtf'
import type {
  OfficeFileDescriptor,
  OfficeHostMessage,
  OfficeLoadPayload,
  OfficeThemePayload,
} from './protocol'

interface UmoTocItem {
  id?: string
  level?: number
  textContent?: string
  pos?: number
}

interface UmoEditorExposed {
  setContent: (
    content: string,
    options?: { emitUpdate?: boolean; focusPosition?: string | number | null }
  ) => void
  getHTML: () => string
  getText: () => string
  getPage: () => UmoPageSnapshot
  getImage: (type?: 'blob' | 'png' | 'jpeg') => Promise<Blob | string>
  setTheme: (theme: 'light' | 'dark' | 'auto') => void
  setToolbar: (params: { mode?: 'ribbon' | 'classic'; show?: boolean }) => void
  setLayout: (layout: 'page' | 'web') => void
  setPage: (params: Record<string, unknown>) => void
  setDocument: (params: Record<string, unknown>) => void
  setReadOnly: (readOnly?: boolean) => void
  useEditor: () => {
    state?: {
      selection?: { from: number; to: number }
      doc?: {
        content?: { size: number }
        forEach?: (cb: (node: unknown, offset: number, index: number) => void) => void
      }
    }
    commands?: {
      undo?: () => boolean
      redo?: () => boolean
      setTextSelection?: (pos: number) => boolean
      scrollIntoView?: () => boolean
    }
  } | null
  getTableOfContents: () => UmoTocItem[] | undefined
  getSelectionText: () => string
  focus: (pos?: string) => void
  destroy: () => void
}

interface PersistedViewState {
  scrollTop?: number
  layout?: 'page' | 'web'
  toolbarMode?: 'ribbon' | 'classic'
  userOverrodeResponsive?: boolean
}

const OFFLINE_SYSTEM_FONTS = [
  { label: { en_US: 'Default Font', zh_CN: '默认字体' }, value: null },
  { label: { en_US: 'Calibri', zh_CN: 'Calibri' }, value: 'Calibri' },
  { label: { en_US: 'Cambria', zh_CN: 'Cambria' }, value: 'Cambria' },
  { label: { en_US: 'Arial', zh_CN: 'Arial' }, value: 'Arial' },
  { label: { en_US: 'Georgia', zh_CN: 'Georgia' }, value: 'Georgia' },
  { label: { en_US: 'Times New Roman', zh_CN: 'Times New Roman' }, value: 'Times New Roman' },
  { label: { en_US: 'Segoe UI', zh_CN: 'Segoe UI' }, value: 'Segoe UI' },
  { label: { en_US: 'Helvetica Neue', zh_CN: 'Helvetica Neue' }, value: 'Helvetica Neue' },
  { label: { en_US: 'Consolas', zh_CN: 'Consolas' }, value: 'Consolas' },
  { label: { en_US: 'Microsoft YaHei', zh_CN: '微软雅黑' }, value: 'Microsoft YaHei' },
  { label: { en_US: 'PingFang SC', zh_CN: '苹方' }, value: 'PingFang SC' },
  { label: { en_US: 'Songti (SimSun)', zh_CN: '宋体' }, value: 'SimSun' },
  { label: { en_US: 'Heiti (SimHei)', zh_CN: '黑体' }, value: 'SimHei' },
  { label: { en_US: 'Kaiti', zh_CN: '楷体' }, value: 'KaiTi' },
  { label: { en_US: 'FangSong', zh_CN: '仿宋' }, value: 'FangSong' },
  { label: { en_US: 'Noto Sans CJK SC', zh_CN: '思源黑体 (本地)' }, value: 'Noto Sans CJK SC' },
  { label: { en_US: 'Noto Serif CJK SC', zh_CN: '思源宋体 (本地)' }, value: 'Noto Serif CJK SC' },
]

// Exact verified extension keys in @umoteam/editor@11.1.1 to eliminate all external fetches
// and host-redundant controls while preserving full offline rich-document authoring.
const DISABLED_EXTENSIONS = [
  'diagrams',
  'web-page',
  'file',
  'audio',
  'video',
  'share',
  'embed',
  'template',
  'mention',
  'theme',
  'locale',
  'fullscreen',
  'print',
  'export-pdf',
]

const NARROW_BREAKPOINT_PX = 780

const rootRef = ref<HTMLElement | null>(null)
const umoRef = ref<UmoEditorExposed | null>(null)
const editorMounted = ref(false)
const reloadFlash = ref(false)
const exporting = ref(false)
const editorOptions = ref<Record<string, unknown>>({})

let bridge: UmoOfficeBridge | null = null
let resizeObserver: ResizeObserver | null = null
let linkClickHandler: ((e: MouseEvent) => void) | null = null

let currentFile: OfficeFileDescriptor | null = null
let isLoading = false
let isDirty = false
let userOverrodeResponsive = false
let applyingResponsive = false
let currentLayout: 'page' | 'web' = 'page'
let currentToolbarMode: 'ribbon' | 'classic' = 'ribbon'

let selectionTimer: number | null = null
let viewStateTimer: number | null = null
let pendingInit: Extract<OfficeHostMessage, { type: 'init' }> | null = null

function normalizeLocale(raw: string | undefined): 'en-US' | 'zh-CN' {
  return raw && raw.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
}

function applyThemeTokens(theme: OfficeThemePayload): void {
  const mode = theme.dark ? 'dark' : 'light'
  document.documentElement.setAttribute('theme-mode', mode)
  try {
    localStorage.setItem('umo-editor:theme', mode)
  } catch {
    // ignore storage quota errors
  }

  const style = document.documentElement.style
  if (theme.tokens) {
    style.setProperty('--byndery-bg', theme.tokens.bg)
    style.setProperty('--byndery-surface', theme.tokens.surface)
    style.setProperty('--byndery-surface-2', theme.tokens.surface2)
    style.setProperty('--byndery-border', theme.tokens.border)
    style.setProperty('--byndery-text', theme.tokens.text)
    style.setProperty('--byndery-muted', theme.tokens.muted)
    style.setProperty('--byndery-accent', theme.tokens.accent)
  }

  if (umoRef.value) {
    try {
      umoRef.value.setTheme(mode)
    } catch {
      // ignore if called mid-teardown
    }
  }
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('Failed to read local file'))
    reader.readAsDataURL(file)
  })
}

function buildUmoOptions(
  file: OfficeFileDescriptor,
  theme: OfficeThemePayload,
  locale: 'en-US' | 'zh-CN',
  initialNarrow: boolean
): Record<string, unknown> {
  const mode = theme.dark ? 'dark' : 'light'
  currentToolbarMode = initialNarrow ? 'classic' : 'ribbon'
  currentLayout = initialNarrow ? 'web' : 'page'

  return {
    editorKey: 'byndery-umo',
    locale,
    theme: mode,
    skin: 'default',
    height: '100%',
    cdnUrl: './external',
    shareUrl: '',
    templates: [],
    webPages: [],
    diagrams: { domain: '', params: {} },
    file: {
      allowedMimeTypes: [],
      maxSize: 50 * 1024 * 1024,
      preview: [],
    },
    dicts: {
      fonts: OFFLINE_SYSTEM_FONTS,
    },
    toolbar: {
      showSaveLabel: false,
      defaultMode: currentToolbarMode,
      menus: ['base', 'insert', 'table', 'tools', 'page', 'view', 'export'],
    },
    page: {
      layouts: ['page', 'web'],
      defaultOrientation: 'portrait',
      defaultBackground: '#fff',
      defaultMargin: { left: 3.18, right: 3.18, top: 2.54, bottom: 2.54 },
      showBreakMarks: false,
      showLineNumber: false,
      showBookmark: false,
      showToc: false,
    },
    document: {
      title: file.name.replace(/\.[^.]+$/, ''),
      content: '',
      readOnly: Boolean(file.readOnly),
      enableMarkdown: true,
      enableBubbleMenu: true,
      enableBlockMenu: true,
      enableSpellcheck: true,
      autofocus: false,
      autoSave: {
        enabled: false,
        interval: 300_000,
      },
    },
    disableExtensions: DISABLED_EXTENSIONS,
    async onFileUpload(uploadedFile: File) {
      const url = await fileToDataUrl(uploadedFile)
      const id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      return { id, url }
    },
    onFileDelete() {
      // Images are stored inline as base64 data URLs; no remote cleanup required
    },
    async onSave() {
      // Host owns Ctrl+S save lifecycle via BynderyOfficeBridge
      return true
    },
  }
}

async function decodePayloadToHtml(
  file: OfficeFileDescriptor,
  payload: OfficeLoadPayload
): Promise<{ html: string; pageSetup?: DocxPageSetup; warnings: string[] }> {
  const ext = (payload.ext || file.ext || '').toLowerCase()

  if (payload.format === 'html') {
    const cleanRtfCandidate = payload.html.replace(/^\uFEFF/, '')
    if (ext === 'rtf' && cleanRtfCandidate.trimStart().startsWith('{\\rtf')) {
      return importRtfText(cleanRtfCandidate)
    }
    return {
      html: payload.html && payload.html.trim() ? payload.html : '<p></p>',
      warnings: [],
    }
  }

  if (payload.format === 'bytes') {
    if (ext === 'docx' || ext === 'docm' || ext === 'dotx' || ext === 'dotm') {
      return await importDocxBuffer(payload.buffer)
    }
    if (ext === 'odt') {
      return importOdtBuffer(payload.buffer)
    }
    if (ext === 'rtf') {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(payload.buffer)
      return importRtfText(text)
    }
    // Check if host passed serialized JSON LegacyDocPayload in bytes
    const text = new TextDecoder('utf-8', { fatal: false }).decode(payload.buffer)
    if (ext === 'doc') {
      try {
        const parsed = JSON.parse(text)
        if (isLegacyDocPayload(parsed)) return legacyDocPayloadToHtml(parsed)
      } catch {
        // fall through to plain text
      }
    }
    return { html: text || '<p></p>', warnings: [] }
  }

  if (payload.format === 'legacy-slides' && isLegacyDocPayload(payload.payload)) {
    return legacyDocPayloadToHtml(payload.payload)
  }

  return { html: '<p></p>', warnings: [`Unsupported load payload format: ${payload.format}`] }
}

function applyResponsiveMode(width: number): void {
  if (!umoRef.value || userOverrodeResponsive) return
  const narrow = width > 0 && width < NARROW_BREAKPOINT_PX
  const targetToolbar: 'ribbon' | 'classic' = narrow ? 'classic' : 'ribbon'
  const targetLayout: 'page' | 'web' = narrow ? 'web' : 'page'
  if (targetToolbar === currentToolbarMode && targetLayout === currentLayout) return

  applyingResponsive = true
  try {
    currentToolbarMode = targetToolbar
    currentLayout = targetLayout
    umoRef.value.setToolbar({ mode: targetToolbar, show: true })
    umoRef.value.setLayout(targetLayout)
  } catch {
    // ignore if editor is not ready
  } finally {
    queueMicrotask(() => {
      applyingResponsive = false
    })
  }
}

function restoreViewState(raw: unknown): void {
  if (!raw || typeof raw !== 'object' || !umoRef.value) return
  const st = raw as PersistedViewState
  if (st.userOverrodeResponsive) userOverrodeResponsive = true
  if (st.toolbarMode === 'ribbon' || st.toolbarMode === 'classic') {
    applyingResponsive = true
    currentToolbarMode = st.toolbarMode
    try {
      umoRef.value.setToolbar({ mode: st.toolbarMode, show: true })
    } catch {
      // ignore
    }
    applyingResponsive = false
  }
  if (st.layout === 'page' || st.layout === 'web') {
    applyingResponsive = true
    currentLayout = st.layout
    try {
      umoRef.value.setLayout(st.layout)
    } catch {
      // ignore
    }
    applyingResponsive = false
  }
  if (typeof st.scrollTop === 'number' && st.scrollTop > 0) {
    requestAnimationFrame(() => {
      const scroller = rootRef.value?.querySelector('.umo-zoomable-container')
      if (scroller) scroller.scrollTop = st.scrollTop!
    })
  }
}

function scheduleViewStateEmit(): void {
  if (viewStateTimer !== null) window.clearTimeout(viewStateTimer)
  viewStateTimer = window.setTimeout(() => {
    viewStateTimer = null
    const scroller = rootRef.value?.querySelector('.umo-zoomable-container')
    const state: PersistedViewState = {
      scrollTop: scroller ? scroller.scrollTop : 0,
      layout: currentLayout,
      toolbarMode: currentToolbarMode,
      userOverrodeResponsive,
    }
    bridge?.send({ type: 'view-state', state })
  }, 250)
}

async function loadDocumentIntoEditor(
  reqId: string,
  file: OfficeFileDescriptor,
  payload: OfficeLoadPayload,
  opts?: { viewState?: unknown; flash?: boolean }
): Promise<void> {
  if (!umoRef.value) return
  isLoading = true
  currentFile = file
  try {
    const { html, pageSetup, warnings } = await decodePayloadToHtml(file, payload)

    umoRef.value.setReadOnly(Boolean(file.readOnly))
    umoRef.value.setDocument({ title: file.name.replace(/\.[^.]+$/, '') })

    if (pageSetup) {
      try {
        umoRef.value.setPage({
          size: pageSetup.size,
          orientation: pageSetup.orientation,
          margin: pageSetup.margin,
        })
      } catch {
        // Some custom page sizes may not exist in Umo dicts; keep defaults
      }
    }

    // Pass `emitUpdate: true` under the `isLoading` guard so Umo's status-bar
    // characterCount & tableOfContents listeners refresh immediately on open/reload
    // without emitting `dirty: true` to the Byndery host.
    umoRef.value.setContent(html, { emitUpdate: true, focusPosition: null })
    await nextTick()

    if (opts?.viewState) {
      restoreViewState(opts.viewState)
    }

    if (opts?.flash) {
      reloadFlash.value = false
      await nextTick()
      reloadFlash.value = true
      window.setTimeout(() => {
        reloadFlash.value = false
      }, 700)
    }

    isDirty = false
    bridge?.send({ type: 'dirty', dirty: false })
    bridge?.send({
      type: 'loaded',
      reqId,
      ok: true,
      meta: warnings.length > 0 ? { warnings } : undefined,
    })
  } catch (err) {
    bridge?.send({
      type: 'loaded',
      reqId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  } finally {
    // Allow Umo's asynchronous ProseMirror sync tick to settle before enabling dirty tracking
    window.setTimeout(() => {
      isLoading = false
    }, 60)
  }
}

async function handleCreated(): Promise<void> {
  const initMsg = pendingInit
  pendingInit = null
  if (!initMsg) return
  applyThemeTokens(initMsg.theme)
  await loadDocumentIntoEditor(initMsg.reqId, initMsg.file, initMsg.payload, {
    viewState: initMsg.viewState,
  })
}

function markDirty(): void {
  if (isLoading || currentFile?.readOnly) return
  if (!isDirty) {
    isDirty = true
    bridge?.send({ type: 'dirty', dirty: true })
  }
}

function handleChanged(): void {
  markDirty()
}

function handlePageDirty(): void {
  markDirty()
}

function handleToolbarChanged(payload: { toolbar?: { mode?: 'ribbon' | 'classic' } }): void {
  const mode = payload?.toolbar?.mode
  if (mode === 'ribbon' || mode === 'classic') {
    currentToolbarMode = mode
    if (!applyingResponsive && !isLoading) {
      userOverrodeResponsive = true
      scheduleViewStateEmit()
    }
  }
}

function handleLayoutChanged(payload: { pageLayout?: 'page' | 'web' }): void {
  const layout = payload?.pageLayout
  if (layout === 'page' || layout === 'web') {
    currentLayout = layout
    if (!applyingResponsive && !isLoading) {
      userOverrodeResponsive = true
      scheduleViewStateEmit()
    }
  }
}

function slugifyHeading(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 48) || 'section'
  )
}

function handleSelectionChanged(): void {
  if (selectionTimer !== null) window.clearTimeout(selectionTimer)
  selectionTimer = window.setTimeout(() => {
    selectionTimer = null
    if (!umoRef.value) return
    const selectedText = (umoRef.value.getSelectionText() || '').trim()
    const ed = umoRef.value.useEditor()
    const fromPos = ed?.state?.selection?.from ?? 0
    const toc = umoRef.value.getTableOfContents() || []

    let nearestHeading: UmoTocItem | null = null
    for (const item of toc) {
      if (typeof item.pos === 'number' && item.pos <= fromPos) {
        nearestHeading = item
      } else if (typeof item.pos === 'number' && item.pos > fromPos) {
        break
      }
    }

    const headingText = (nearestHeading?.textContent || '').trim()
    const anchor = headingText ? slugifyHeading(headingText) : 'body'
    const label = headingText
      ? `§ "${headingText.slice(0, 48)}"`
      : currentFile?.name || 'Document'

    if (!selectedText && !headingText) {
      bridge?.send({ type: 'selection', selection: null })
      return
    }

    bridge?.send({
      type: 'selection',
      selection: {
        kind: 'doc-selection',
        anchor,
        label,
        text: selectedText || headingText,
      },
    })
  }, 120)
}

function stemName(): string {
  return (currentFile?.name || 'document').replace(/\.[^.]+$/, '')
}

async function handleExportDocx(): Promise<void> {
  if (!umoRef.value || exporting.value) return
  exporting.value = true
  try {
    const buffer = await exportDocxBuffer(umoRef.value.getHTML(), umoRef.value.getPage(), {
      title: stemName(),
      liveContainer: rootRef.value,
    })
    bridge?.send(
      {
        type: 'request-export',
        suggestedName: `${stemName()}.docx`,
        ext: 'docx',
        buffer,
      },
      [buffer]
    )
  } catch (err) {
    bridge?.send({
      type: 'notify',
      level: 'error',
      message: `DOCX export failed: ${err instanceof Error ? err.message : String(err)}`,
    })
  } finally {
    exporting.value = false
  }
}

async function handleExportMarkdown(): Promise<void> {
  if (!umoRef.value || exporting.value) return
  exporting.value = true
  try {
    const buffer = exportMarkdownBuffer(umoRef.value.getHTML())
    bridge?.send(
      {
        type: 'request-export',
        suggestedName: `${stemName()}.md`,
        ext: 'md',
        buffer,
      },
      [buffer]
    )
  } catch (err) {
    bridge?.send({
      type: 'notify',
      level: 'error',
      message: `Markdown export failed: ${err instanceof Error ? err.message : String(err)}`,
    })
  } finally {
    exporting.value = false
  }
}

async function handleExportImage(): Promise<void> {
  if (!umoRef.value || exporting.value) return
  exporting.value = true
  try {
    const blob = await umoRef.value.getImage('blob')
    if (!(blob instanceof Blob)) {
      throw new Error('Image export did not return binary data')
    }
    const buffer = await blob.arrayBuffer()
    bridge?.send(
      {
        type: 'request-export',
        suggestedName: `${stemName()}.png`,
        ext: 'png',
        buffer,
      },
      [buffer]
    )
  } catch (err) {
    bridge?.send({
      type: 'notify',
      level: 'error',
      message: `PNG export failed: ${err instanceof Error ? err.message : String(err)}`,
    })
  } finally {
    exporting.value = false
  }
}

function handlePrint(): void {
  printDocumentCspSafe(rootRef.value, umoRef.value?.getPage(), stemName())
}

function handleCommand(commandId: string, args?: unknown): void {
  if (!umoRef.value) return
  const ed = umoRef.value.useEditor()
  switch (commandId) {
    case 'undo':
      ed?.commands?.undo?.()
      break
    case 'redo':
      ed?.commands?.redo?.()
      break
    case 'find': {
      // Trigger Umo's built-in search/replace panel button if present
      const btn = rootRef.value?.querySelector<HTMLElement>(
        '[data-menu="search-replace"], .umo-menu-button[title*="Search"], .umo-menu-button[title*="查找"]'
      )
      btn?.click()
      break
    }
    case 'print':
      handlePrint()
      break
    case 'zoom-reset': {
      const btn = rootRef.value?.querySelector<HTMLElement>('.umo-zoom-level-text')
      btn?.click()
      break
    }
    case 'goto': {
      const gotoObj =
        args && typeof args === 'object'
          ? (args as { anchor?: unknown; line?: unknown; col?: unknown })
          : null
      const anchor =
        typeof args === 'string'
          ? args.trim()
          : typeof gotoObj?.anchor === 'string'
            ? gotoObj.anchor.trim()
            : ''
      const line =
        typeof gotoObj?.line === 'number' && Number.isFinite(gotoObj.line)
          ? Math.floor(gotoObj.line)
          : undefined

      if (anchor) {
        const norm = anchor.replace(/^#/, '').toLowerCase()
        const toc = umoRef.value.getTableOfContents() || []
        let match = toc.find(
          (item) =>
            slugifyHeading(item.textContent || '') === norm ||
            (item.textContent || '').trim().toLowerCase() === norm
        )
        if (!match) {
          const idxMatch = norm.match(/^heading-(\d+)$/)
          if (idxMatch) {
            const idx = Number(idxMatch[1]) - 1
            if (idx >= 0 && idx < toc.length) match = toc[idx]
          }
        }
        if (match && typeof match.pos === 'number') {
          ed?.commands?.setTextSelection?.(match.pos)
          ed?.commands?.scrollIntoView?.()
          break
        }
      }

      if (typeof line === 'number' && line >= 1 && ed?.state?.doc?.forEach) {
        const blockOffsets: number[] = []
        ed.state.doc.forEach((_node, offset) => {
          blockOffsets.push(offset)
        })
        if (blockOffsets.length > 0) {
          const targetIdx = Math.min(Math.max(0, line - 1), blockOffsets.length - 1)
          const docSize = ed.state.doc.content?.size ?? 1
          const targetPos = Math.min(Math.max(1, blockOffsets[targetIdx] + 1), Math.max(1, docSize))
          ed.commands?.setTextSelection?.(targetPos)
          ed.commands?.scrollIntoView?.()
        }
      }
      break
    }
  }
}

onMounted(() => {
  // Intercept anchor clicks inside editor content and route external URLs to host opener
  linkClickHandler = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null
    const link = target?.closest('a[href]') as HTMLAnchorElement | null
    if (!link) return
    const href = link.getAttribute('href') || ''
    if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
      e.preventDefault()
      bridge?.send({ type: 'open-external', url: href })
    }
  }
  document.addEventListener('click', linkClickHandler, true)

  resizeObserver = new ResizeObserver((entries) => {
    const width = entries[0]?.contentRect.width ?? window.innerWidth
    applyResponsiveMode(width)
  })
  resizeObserver.observe(document.documentElement)

  bridge = new UmoOfficeBridge({
    async onInit(msg) {
      const locale = normalizeLocale(msg.locale)
      applyThemeTokens(msg.theme)
      try {
        localStorage.setItem('umo-editor:locale', locale)
        localStorage.setItem('umo-editor:theme', msg.theme.dark ? 'dark' : 'light')
      } catch {
        // ignore storage errors
      }

      const initialNarrow = window.innerWidth > 0 && window.innerWidth < NARROW_BREAKPOINT_PX
      editorOptions.value = buildUmoOptions(msg.file, msg.theme, locale, initialNarrow)
      pendingInit = msg

      if (editorMounted.value && umoRef.value) {
        // Already mounted: load directly
        pendingInit = null
        await loadDocumentIntoEditor(msg.reqId, msg.file, msg.payload, {
          viewState: msg.viewState,
        })
      } else {
        editorMounted.value = true
      }
    },

    async onReload(msg) {
      await loadDocumentIntoEditor(msg.reqId, msg.file, msg.payload, { flash: msg.flash })
    },

    async onRequestSave(msg) {
      if (!umoRef.value) {
        bridge?.send({
          type: 'save-result',
          reqId: msg.reqId,
          ok: false,
          error: 'Umo Editor is not initialized',
        })
        return
      }
      try {
        const html = umoRef.value.getHTML()
        const targetExt = (msg.targetExt || currentFile?.preferredSaveExt || 'docx').toLowerCase()

        if (targetExt === 'rtf') {
          const buffer = exportRtfBuffer(html)
          bridge?.send(
            {
              type: 'save-result',
              reqId: msg.reqId,
              ok: true,
              payload: { format: 'bytes', ext: 'rtf', buffer },
            },
            [buffer]
          )
          return
        }

        if (targetExt === 'md' || targetExt === 'markdown') {
          const buffer = exportMarkdownBuffer(html)
          bridge?.send(
            {
              type: 'save-result',
              reqId: msg.reqId,
              ok: true,
              payload: { format: 'bytes', ext: 'md', buffer },
            },
            [buffer]
          )
          return
        }

        if (targetExt === 'html' || targetExt === 'htm') {
          bridge?.send({
            type: 'save-result',
            reqId: msg.reqId,
            ok: true,
            payload: { format: 'html', ext: 'html', html },
          })
          return
        }

        // Default: save modern .docx bytes
        const buffer = await exportDocxBuffer(html, umoRef.value.getPage(), {
          title: stemName(),
          liveContainer: rootRef.value,
        })
        bridge?.send(
          {
            type: 'save-result',
            reqId: msg.reqId,
            ok: true,
            payload: { format: 'bytes', ext: 'docx', buffer },
          },
          [buffer]
        )
      } catch (err) {
        bridge?.send({
          type: 'save-result',
          reqId: msg.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },

    onMarkSaved() {
      isDirty = false
      bridge?.send({ type: 'dirty', dirty: false })
    },

    onTheme(msg) {
      applyThemeTokens(msg.theme)
    },

    onCommand(msg) {
      handleCommand(msg.commandId, msg.args)
    },

    onFocus() {
      try {
        umoRef.value?.focus()
      } catch {
        // ignore if unmounted
      }
    },

    onDispose(msg) {
      try {
        umoRef.value?.destroy()
      } catch {
        // ignore
      }
      editorMounted.value = false
      bridge?.send({ type: 'disposed', reqId: msg.reqId })
      bridge?.dispose()
    },
  })

  bridge.sendReady('11.1.1', {
    canEdit: true,
    canExportPdf: true,
    canPresent: false,
    darkDocumentToggle: false,
    supportedSaveExts: ['docx', 'rtf', 'md', 'html'],
  })
})

onBeforeUnmount(() => {
  if (selectionTimer !== null) window.clearTimeout(selectionTimer)
  if (viewStateTimer !== null) window.clearTimeout(viewStateTimer)
  if (linkClickHandler) document.removeEventListener('click', linkClickHandler, true)
  resizeObserver?.disconnect()
  try {
    umoRef.value?.destroy()
  } catch {
    // ignore
  }
  bridge?.dispose()
})
</script>
