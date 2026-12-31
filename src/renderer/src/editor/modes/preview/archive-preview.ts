// In-place Archive Explorer Mode.
// Inspects ZIP / TAR / TGZ / TZST / JAR / WHL / VSIX / DOCX / XLSX / EPUB / APK
// without extracting to disk, with searchable entry list, compression ratios,
// encrypted lock badges, and instant split-pane text entry preview.

import type { ArchiveEntry, ArchiveListing } from '../../../../../shared/api'
import { formatBytes, formatPercent, t } from '../../../../../shared/i18n/index.ts'
import type { EditorSettings } from '../../../../../shared/settings'
import { api, h } from '../../../bridge'
import { fileIconFor, svgIcon } from '../../../icons'
import type {
  EditorDocument,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes'

type SortKey = 'path' | 'size' | 'compressedSize' | 'ratio'
type SortDir = 'asc' | 'desc'

interface StashedArchiveState {
  filter: string
  selectedEntryPath: string | null
  wrapPreview: boolean
  sortKey: SortKey
  sortDir: SortDir
}

type EntryNotice =
  | { kind: 'dir' }
  | { kind: 'encrypted' }
  | { kind: 'binaryOrLarge'; size: number }
  | { kind: 'tooLarge'; size: number | undefined }
  | { kind: 'binary' }
  | { kind: 'readError'; reason: string | null }
  | { kind: 'raw'; message: string }

function fmtBytes(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—'
  return formatBytes(bytes)
}

function formatEntryNotice(notice: EntryNotice): string {
  switch (notice.kind) {
    case 'dir':
      return t('modes.preview.archive.noticeDirectory')
    case 'encrypted':
      return t('modes.preview.archive.noticeEncrypted')
    case 'binaryOrLarge':
      return t('modes.preview.archive.noticeBinaryOrLarge', { size: fmtBytes(notice.size) })
    case 'tooLarge':
      return t('modes.preview.archive.noticeTooLarge', { size: fmtBytes(notice.size) })
    case 'binary':
      return t('modes.preview.archive.noticeBinary')
    case 'readError':
      return t('modes.preview.archive.noticeReadError', {
        reason: notice.reason ?? t('modes.preview.archive.reasonError')
      })
    case 'raw':
      return notice.message
  }
}

function savedPct(uncompressed: number, compressed: number): number {
  if (uncompressed <= 0) return 0
  return Math.round(((uncompressed - compressed) / uncompressed) * 100)
}

export function createArchivePreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let listSeq = 0
  let entrySeq = 0

  let listing: ArchiveListing | null = null
  let listError: string | null = null
  let loadingList = false
  let filter = ''
  let sortKey: SortKey = 'path'
  let sortDir: SortDir = 'asc'

  let selectedEntry: ArchiveEntry | null = null
  let entryText: string | null = null
  let entryNotice: EntryNotice | null = null
  let loadingEntry = false
  let wrapPreview = false

  // Mounted DOM
  let slots: ModeChromeSlots | null = null
  let rootEl: HTMLDivElement | null = null
  let filterInputEl: HTMLInputElement | null = null
  let countBadgeEl: HTMLSpanElement | null = null
  let truncBannerEl: HTMLDivElement | null = null
  let listWrapEl: HTMLDivElement | null = null
  let previewPaneEl: HTMLDivElement | null = null
  let previewPathEl: HTMLSpanElement | null = null
  let previewBodyEl: HTMLDivElement | null = null
  let copyBtnEl: HTMLButtonElement | null = null
  let copyBtnLabelEl: HTMLSpanElement | null = null
  let wrapBtnEl: HTMLButtonElement | null = null
  let closePreviewBtnEl: HTMLButtonElement | null = null

  async function loadListing(): Promise<void> {
    const seq = ++listSeq
    loadingList = true
    listError = null
    renderEntries()

    try {
      const res = await api.fs.inspectArchive(doc.path)
      if (seq !== listSeq || disposed) return
      listing = res
      loadingList = false
      if (selectedEntry) {
        const match = res.entries.find((e) => e.path === selectedEntry?.path)
        selectedEntry = match ?? null
        if (selectedEntry && selectedEntry.previewable) {
          void openEntry(selectedEntry)
        } else {
          renderPreviewPane()
        }
      }
      renderEntries()
      updateStatus()
    } catch (err) {
      if (seq !== listSeq || disposed) return
      loadingList = false
      listing = null
      listError = String(err)
      renderEntries()
      updateStatus()
    }
  }

  async function openEntry(entry: ArchiveEntry): Promise<void> {
    selectedEntry = entry
    entryText = null
    entryNotice = null
    renderEntries()

    if (entry.dir) {
      entryNotice = { kind: 'dir' }
      loadingEntry = false
      renderPreviewPane()
      return
    }
    if (entry.encrypted) {
      entryNotice = { kind: 'encrypted' }
      loadingEntry = false
      renderPreviewPane()
      return
    }
    if (!entry.previewable) {
      entryNotice = { kind: 'binaryOrLarge', size: entry.size }
      loadingEntry = false
      renderPreviewPane()
      return
    }

    const seq = ++entrySeq
    loadingEntry = true
    renderPreviewPane()

    try {
      const res = await api.fs.readArchiveEntry(doc.path, entry.path)
      if (seq !== entrySeq || disposed) return
      loadingEntry = false
      if (res.text != null) {
        entryText = res.text
        entryNotice = null
      } else {
        entryText = null
        entryNotice =
          res.reason === 'too-large'
            ? { kind: 'tooLarge', size: res.size }
            : res.reason === 'binary'
              ? { kind: 'binary' }
              : { kind: 'readError', reason: res.reason ?? null }
      }
      renderPreviewPane()
    } catch (err) {
      if (seq !== entrySeq || disposed) return
      loadingEntry = false
      entryText = null
      entryNotice = { kind: 'raw', message: String(err) }
      renderPreviewPane()
    }
  }

  function closePreview(): void {
    selectedEntry = null
    entryText = null
    entryNotice = null
    entrySeq++
    renderEntries()
    renderPreviewPane()
  }

  function renderEntries(): void {
    if (!listWrapEl) return

    if (truncBannerEl) {
      if (listing?.truncated) {
        truncBannerEl.hidden = false
        truncBannerEl.textContent = t('modes.preview.archive.truncatedBanner', {
          shown: listing.entries.length,
          total: listing.totalEntries
        })
      } else {
        truncBannerEl.hidden = true
      }
    }

    if (loadingList) {
      listWrapEl.replaceChildren(h('div', 'pv-center-state', t('modes.preview.archive.loading')))
      return
    }

    if (listError) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon('alertCircle'),
        h('div', 'pv-center-title', t('modes.preview.archive.inspectError')),
        h('div', 'pv-center-sub', listError)
      )
      listWrapEl.replaceChildren(box)
      return
    }

    if (!listing) return

    const q = filter.trim().toLowerCase()
    const filtered = q
      ? listing.entries.filter((e) => e.path.toLowerCase().includes(q))
      : listing.entries.slice()

    const mul = sortDir === 'asc' ? 1 : -1
    filtered.sort((a, b) => {
      if (sortKey === 'path') return a.path.localeCompare(b.path) * mul
      if (sortKey === 'size') return (a.size - b.size) * mul
      if (sortKey === 'compressedSize') return (a.compressedSize - b.compressedSize) * mul
      return (savedPct(a.size, a.compressedSize) - savedPct(b.size, b.compressedSize)) * mul
    })

    if (countBadgeEl) {
      countBadgeEl.textContent = q
        ? t('modes.preview.archive.filteredCount', { filtered: filtered.length, total: listing.entries.length })
        : t('modes.preview.archive.entriesCount', { count: listing.totalEntries })
    }

    const tbl = h('table', 'pv-table')
    const thead = document.createElement('thead')
    const htr = document.createElement('tr')

    const cols: { key: SortKey; label: string }[] = [
      { key: 'path', label: t('modes.preview.archive.colPath') },
      { key: 'size', label: t('modes.preview.archive.colSize') },
      { key: 'compressedSize', label: t('modes.preview.archive.colCompressed') },
      { key: 'ratio', label: t('modes.preview.archive.colSaved') }
    ]

    for (const col of cols) {
      const th = h('th', 'is-sortable')
      th.append(h('span', '', col.label))
      if (sortKey === col.key) {
        th.append(h('span', 'pv-sort-ind', sortDir === 'asc' ? '▲' : '▼'))
      }
      th.addEventListener('click', () => {
        if (sortKey === col.key) sortDir = sortDir === 'asc' ? 'desc' : 'asc'
        else {
          sortKey = col.key
          sortDir = col.key === 'path' ? 'asc' : 'desc'
        }
        renderEntries()
      })
      htr.append(th)
    }
    thead.append(htr)

    const tbody = document.createElement('tbody')
    const frag = document.createDocumentFragment()

    for (const entry of filtered) {
      const tr = h('tr', 'pv-archive-row')
      if (selectedEntry?.path === entry.path) tr.classList.add('is-selected')
      tr.addEventListener('click', () => void openEntry(entry))

      const pathTd = document.createElement('td')
      const cell = h('div', entry.dir ? 'pv-entry-cell pv-entry-dir' : 'pv-entry-cell')
      const nameOnly = entry.path.replace(/\/$/, '').split('/').pop() ?? entry.path
      cell.append(svgIcon(fileIconFor(nameOnly, entry.dir), 'pv-ic'))
      cell.append(h('span', '', entry.path))
      if (entry.encrypted) {
        const lock = h('span', 'pv-badge pv-badge-warn')
        lock.append(svgIcon('shield', 'pv-ic-xs'), h('span', '', t('modes.preview.archive.locked')))
        cell.append(lock)
      } else if (!entry.dir && entry.previewable) {
        const pv = h('span', 'pv-badge pv-badge-accent')
        pv.title = t('modes.preview.archive.clickToPreview')
        pv.append(svgIcon('eye', 'pv-ic-xs'))
        cell.append(pv)
      }
      pathTd.title = entry.path
      pathTd.append(cell)

      const noPerEntryComp = entry.dir || (entry.compressedSize === 0 && listing.format.toUpperCase().startsWith('TAR'))
      const sizeTd = h('td', 'is-num', entry.dir ? '—' : fmtBytes(entry.size))
      const compTd = h('td', 'is-num', noPerEntryComp ? '—' : fmtBytes(entry.compressedSize))
      const pct = savedPct(entry.size, entry.compressedSize)
      const ratioTd = h('td', 'is-num', noPerEntryComp || entry.size === 0 ? '—' : formatPercent(pct / 100))

      tr.append(pathTd, sizeTd, compTd, ratioTd)
      frag.append(tr)
    }

    if (filtered.length === 0) {
      const emptyTr = document.createElement('tr')
      const emptyTd = document.createElement('td')
      emptyTd.colSpan = 4
      emptyTd.style.textAlign = 'center'
      emptyTd.style.padding = '20px'
      emptyTd.style.color = 'var(--text-3)'
      emptyTd.textContent = q ? t('modes.preview.archive.noMatchingEntries') : t('modes.preview.archive.emptyArchive')
      emptyTr.append(emptyTd)
      tbody.append(emptyTr)
    } else {
      tbody.append(frag)
    }

    tbl.replaceChildren(thead, tbody)
    listWrapEl.replaceChildren(tbl)
  }

  function renderPreviewPane(): void {
    if (!previewPaneEl || !previewPathEl || !previewBodyEl) return
    if (!selectedEntry) {
      previewPaneEl.hidden = true
      return
    }
    previewPaneEl.hidden = false
    previewPathEl.textContent = selectedEntry.path
    previewPathEl.title = selectedEntry.path

    if (copyBtnEl) copyBtnEl.disabled = entryText == null
    if (wrapBtnEl) wrapBtnEl.setAttribute('aria-pressed', String(wrapPreview))

    if (loadingEntry) {
      previewBodyEl.replaceChildren(h('div', 'pv-center-state', t('modes.preview.archive.readingEntry')))
      return
    }

    if (entryNotice) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon(selectedEntry.encrypted ? 'shield' : 'fileArchive'),
        h('div', 'pv-center-title', selectedEntry.path.split('/').pop() || selectedEntry.path),
        h('div', 'pv-center-sub', formatEntryNotice(entryNotice))
      )
      previewBodyEl.replaceChildren(box)
      return
    }

    if (entryText != null) {
      const codeWrap = h('div', wrapPreview ? 'pv-archive-code-wrap is-wrap' : 'pv-archive-code-wrap')
      const lines = entryText.split(/\r?\n/)
      const frag = document.createDocumentFragment()
      const maxLines = Math.min(lines.length, 5000)
      for (let i = 0; i < maxLines; i++) {
        const lineEl = h('div', 'pv-code-line')
        lineEl.append(h('span', 'pv-code-ln', String(i + 1)), h('span', 'pv-code-txt', lines[i]))
        frag.append(lineEl)
      }
      if (lines.length > maxLines) {
        const more = h('div', 'pv-code-line')
        more.style.color = 'var(--text-3)'
        more.style.padding = '8px 12px'
        more.textContent = t('modes.preview.archive.linesTruncated', { count: lines.length - maxLines })
        frag.append(more)
      }
      codeWrap.append(frag)
      previewBodyEl.replaceChildren(codeWrap)
    }
  }

  function renderToolbar(toolbar: HTMLElement): void {
    toolbar.replaceChildren()

    const refBtn = h('button', 'ed-tb-btn ed-tb-icon')
    refBtn.type = 'button'
    refBtn.title = t('modes.preview.archive.reloadArchive')
    refBtn.setAttribute('aria-label', t('modes.preview.archive.reloadArchive'))
    refBtn.append(svgIcon('refresh', 'ed-tb-ic'))
    refBtn.addEventListener('click', () => void loadListing())

    const extBtn = h('button', 'ed-tb-btn ed-tb-icon')
    extBtn.type = 'button'
    extBtn.title = t('modes.preview.archive.openExternally')
    extBtn.setAttribute('aria-label', t('modes.preview.archive.openExternally'))
    extBtn.append(svgIcon('external', 'ed-tb-ic'))
    extBtn.addEventListener('click', () => ctx.openExternal(doc.path))

    toolbar.append(refBtn, extBtn)
  }

  function updateStatus(): void {
    if (!slots) return
    const items = h('div', 'ed-status-items')
    if (listing) {
      const saved = savedPct(listing.totalUncompressed, listing.totalCompressed)
      items.append(
        h('span', 'ed-status-item ed-status-lang', listing.format),
        h('span', 'ed-status-item', t('modes.preview.archive.entriesCount', { count: listing.totalEntries })),
        h(
          'span',
          'ed-status-item',
          t('modes.preview.archive.compressionSummary', {
            uncompressed: fmtBytes(listing.totalUncompressed),
            compressed: fmtBytes(listing.totalCompressed),
            percent: formatPercent(saved / 100)
          })
        )
      )
    } else {
      items.append(
        h('span', 'ed-status-item ed-status-lang', doc.probe?.magicLabel ?? t('modes.preview.archive.fallbackLabel')),
        h('span', 'ed-status-item', fmtBytes(doc.size ?? doc.probe?.size))
      )
    }
    slots.status.replaceChildren(items)
  }

  const instance: EditorModeInstance = {
    modeId: 'archive-preview',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()

      const root = h('div', 'pv-root pv-archive-root')
      rootEl = root

      // Top search bar
      const bar = h('div', 'pv-bar')
      const searchWrap = h('div', 'pv-input-wrap')
      searchWrap.style.flex = '1 1 200px'
      searchWrap.style.maxWidth = '380px'
      const searchInp = document.createElement('input')
      searchInp.type = 'search'
      searchInp.placeholder = t('modes.preview.archive.filterPlaceholder')
      searchInp.value = filter
      searchInp.setAttribute('data-own-keys', '1')
      searchInp.addEventListener('input', () => {
        filter = searchInp.value
        renderEntries()
      })
      filterInputEl = searchInp
      searchWrap.append(svgIcon('search', 'pv-ic-xs'), searchInp)

      const countBadge = h('span', 'pv-badge', '')
      countBadgeEl = countBadge
      bar.append(searchWrap, countBadge)

      const truncBanner = h('div', 'pv-hex-banner')
      truncBanner.hidden = true
      truncBannerEl = truncBanner

      // Split view
      const split = h('div', 'pv-archive-split')
      const listPane = h('div', 'pv-archive-list-pane')
      const listWrap = h('div', 'pv-table-wrap')
      listWrapEl = listWrap
      listPane.append(listWrap)

      const pvPane = h('div', 'pv-archive-preview-pane')
      pvPane.hidden = true
      previewPaneEl = pvPane

      const pvHead = h('div', 'pv-archive-preview-head')
      const pvPath = h('span', 'pv-archive-preview-path', '')
      previewPathEl = pvPath

      const pvActs = h('div', 'pv-sql-actions')
      const wrapBtn = h('button', 'pv-btn pv-btn-ghost', t('modes.preview.archive.wrap'))
      wrapBtn.type = 'button'
      wrapBtn.setAttribute('aria-pressed', String(wrapPreview))
      wrapBtn.addEventListener('click', () => {
        wrapPreview = !wrapPreview
        renderPreviewPane()
      })
      wrapBtnEl = wrapBtn

      const copyBtn = h('button', 'pv-btn')
      copyBtn.type = 'button'
      copyBtn.disabled = true
      const copyLbl = h('span', '', t('common.copy'))
      copyBtnLabelEl = copyLbl
      copyBtn.append(svgIcon('copy', 'pv-ic-xs'), copyLbl)
      copyBtn.addEventListener('click', () => {
        if (entryText == null) return
        api.clipboard.write(entryText)
        ctx.notify(t('modes.preview.archive.copiedEntry'), 'info')
      })
      copyBtnEl = copyBtn

      const closeBtn = h('button', 'pv-icon-btn')
      closeBtn.type = 'button'
      closeBtn.title = t('modes.preview.archive.closePreview')
      closeBtn.setAttribute('aria-label', t('modes.preview.archive.closePreview'))
      closeBtn.append(svgIcon('close', 'pv-ic-xs'))
      closeBtn.addEventListener('click', () => closePreview())
      closePreviewBtnEl = closeBtn

      pvActs.append(wrapBtn, copyBtn, closeBtn)
      pvHead.append(pvPath, pvActs)

      const pvBody = h('div', 'pv-table-wrap')
      pvBody.style.display = 'flex'
      pvBody.style.flexDirection = 'column'
      previewBodyEl = pvBody

      pvPane.append(pvHead, pvBody)
      split.append(listPane, pvPane)

      root.append(bar, truncBanner, split)
      host.replaceChildren(root)

      renderToolbar(nextSlots.toolbar)
      updateStatus()
      void loadListing()
    },

    unmount(): void {
      listSeq++
      entrySeq++
      if (rootEl) {
        rootEl.remove()
        rootEl = null
      }
      filterInputEl = null
      countBadgeEl = null
      truncBannerEl = null
      listWrapEl = null
      previewPaneEl = null
      previewPathEl = null
      previewBodyEl = null
      copyBtnEl = null
      copyBtnLabelEl = null
      wrapBtnEl = null
      closePreviewBtnEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },

    stashState(): unknown {
      return {
        filter,
        selectedEntryPath: selectedEntry?.path ?? null,
        wrapPreview,
        sortKey,
        sortDir
      } satisfies StashedArchiveState
    },

    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as Partial<StashedArchiveState>
      if (typeof s.filter === 'string') filter = s.filter
      if (typeof s.wrapPreview === 'boolean') wrapPreview = s.wrapPreview
      if (s.sortKey === 'path' || s.sortKey === 'size' || s.sortKey === 'compressedSize' || s.sortKey === 'ratio') {
        sortKey = s.sortKey
      }
      if (s.sortDir === 'asc' || s.sortDir === 'desc') sortDir = s.sortDir
      if (filterInputEl) filterInputEl.value = filter
      if (s.selectedEntryPath && listing) {
        const match = listing.entries.find((e) => e.path === s.selectedEntryPath)
        if (match) void openEntry(match)
      }
      renderEntries()
    },

    getText(): string {
      return ''
    },

    applyExternalChange(): void {},

    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      void loadListing()
    },

    markSaved(): void {},

    focus(): void {
      filterInputEl?.focus()
    },

    goto(): void {},

    getSelectionRange(): SelectionRangeInfo | null {
      return null
    },

    getCommands(): ModeCommand[] {
      const category = t('modes.preview.archive.category')
      return [
        { id: 'archive.filter', label: t('modes.preview.archive.cmdFilter'), category, shortcut: 'Mod+F', run: () => filterInputEl?.focus() },
        { id: 'archive.reload', label: t('modes.preview.archive.cmdReload'), category, run: () => void loadListing() },
        { id: 'archive.openExternal', label: t('modes.preview.archive.cmdOpenExternal'), category, run: () => ctx.openExternal(doc.path) }
      ]
    },

    configure(_settings: EditorSettings, _dark: boolean): void {},

    handleAction(actionId: string): boolean {
      if (actionId === 'editor.find' && filterInputEl) {
        filterInputEl.focus()
        filterInputEl.select()
        return true
      }
      return false
    },

    refreshLocale(): void {
      if (!slots) return
      if (filterInputEl) filterInputEl.placeholder = t('modes.preview.archive.filterPlaceholder')
      if (wrapBtnEl) wrapBtnEl.textContent = t('modes.preview.archive.wrap')
      if (copyBtnLabelEl) copyBtnLabelEl.textContent = t('common.copy')
      if (closePreviewBtnEl) {
        const closeLbl = t('modes.preview.archive.closePreview')
        closePreviewBtnEl.title = closeLbl
        closePreviewBtnEl.setAttribute('aria-label', closeLbl)
      }
      renderToolbar(slots.toolbar)
      renderEntries()
      renderPreviewPane()
      updateStatus()
      ctx.onCommandsChange()
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
      listing = null
      selectedEntry = null
      entryText = null
    }
  }

  return instance
}
