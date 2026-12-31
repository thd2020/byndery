// In-place EPUB Reader Mode (`.epub`).
// Uses already-installed `fflate` (ZIP unpack) and `DOMPurify` (HTML sanitizer) to parse
// container.xml -> OPF manifest/spine + NCX/EPUB3 NAV TOC and render clean, readable
// chapters with collapsible TOC rail, adjustable font size, and embedded image resolution.

import DOMPurify from 'dompurify'
import { t } from '../../../../../shared/i18n/index.ts'
import type { EditorSettings } from '../../../../../shared/settings.ts'
import { api, h } from '../../../bridge.ts'
import { svgIcon } from '../../../icons.ts'
import type {
  EditorDocument,
  EditorModeInstance,
  ModeChromeSlots,
  ModeCommand,
  ModeHostContext,
  SelectionRangeInfo
} from '../../modes.ts'
import {
  findZipEntry,
  parseEpubBytes,
  resolveZipPath,
  type EpubChapter,
  type ParsedEpubBook
} from './format-parsers'

export { parseEpubBytes, type EpubChapter, type ParsedEpubBook }

function guessImageMime(path: string): string {
  const lower = path.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  return 'image/jpeg'
}

export function createEpubReaderMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let book: ParsedEpubBook | null = null
  let loadError: string | null = null
  let loading = false
  let chapterIdx = 0
  let fontSize = 17
  let tocOpen = true
  let blobUrls: string[] = []

  let hostEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null
  let proseScrollEl: HTMLDivElement | null = null

  function revokeBlobs(): void {
    for (const u of blobUrls) URL.revokeObjectURL(u)
    blobUrls = []
  }

  async function loadBook(): Promise<void> {
    loading = true
    loadError = null
    render()
    try {
      const bytes = await api.fs.readBytes(doc.path)
      if (disposed) return
      book = parseEpubBytes(bytes)
      chapterIdx = Math.min(chapterIdx, Math.max(0, book.chapters.length - 1))
      loading = false
      render()
    } catch (err) {
      if (disposed) return
      loading = false
      book = null
      loadError = String(err)
      render()
    }
  }

  function renderToolbar(): void {
    if (!slots) return
    slots.toolbar.replaceChildren()

    const prevBtn = h('button', 'ed-tb-btn ed-tb-icon')
    prevBtn.type = 'button'
    const prevChapterLabel = t('modes.preview.epub.previousChapter')
    prevBtn.title = prevChapterLabel
    prevBtn.setAttribute('aria-label', prevChapterLabel)
    prevBtn.disabled = !book || chapterIdx <= 0
    prevBtn.append(svgIcon('chevronLeft', 'ed-tb-ic'))
    prevBtn.addEventListener('click', () => {
      if (chapterIdx > 0) {
        chapterIdx--
        render()
      }
    })

    const nextBtn = h('button', 'ed-tb-btn ed-tb-icon')
    nextBtn.type = 'button'
    const nextChapterLabel = t('modes.preview.epub.nextChapter')
    nextBtn.title = nextChapterLabel
    nextBtn.setAttribute('aria-label', nextChapterLabel)
    nextBtn.disabled = !book || chapterIdx >= book.chapters.length - 1
    nextBtn.append(svgIcon('chevronRight', 'ed-tb-ic'))
    nextBtn.addEventListener('click', () => {
      if (book && chapterIdx < book.chapters.length - 1) {
        chapterIdx++
        render()
      }
    })

    const decBtn = h('button', 'ed-tb-btn', 'A-')
    decBtn.type = 'button'
    const decLabel = t('modes.preview.epub.decreaseFontSize')
    decBtn.title = decLabel
    decBtn.setAttribute('aria-label', decLabel)
    decBtn.addEventListener('click', () => {
      fontSize = Math.max(13, fontSize - 1)
      render()
    })

    const incBtn = h('button', 'ed-tb-btn', 'A+')
    incBtn.type = 'button'
    const incLabel = t('modes.preview.epub.increaseFontSize')
    incBtn.title = incLabel
    incBtn.setAttribute('aria-label', incLabel)
    incBtn.addEventListener('click', () => {
      fontSize = Math.min(26, fontSize + 1)
      render()
    })

    const tocBtn = h('button', 'ed-tb-btn ed-tb-icon')
    tocBtn.type = 'button'
    tocBtn.title = tocOpen ? t('modes.preview.epub.hideToc') : t('modes.preview.epub.showToc')
    tocBtn.setAttribute('aria-label', t('modes.preview.epub.toggleToc'))
    tocBtn.setAttribute('aria-pressed', String(tocOpen))
    tocBtn.append(svgIcon('outline', 'ed-tb-ic'))
    tocBtn.addEventListener('click', () => {
      tocOpen = !tocOpen
      render()
    })

    slots.toolbar.append(prevBtn, nextBtn, decBtn, incBtn, tocBtn)
  }

  function renderTocRail(): void {
    if (!slots) return
    if (!tocOpen || !book) {
      slots.rail.hidden = true
      slots.rail.replaceChildren()
      return
    }
    const rail = h('div', 'pv-rail')
    const head = h('div', 'pv-rail-head')
    head.append(
      h('div', 'pv-rail-title', book.title),
      h('span', 'pv-badge', t('modes.preview.epub.chaptersShort', { count: book.chapters.length }))
    )
    const body = h('div', 'pv-rail-body')
    if (book.author) {
      body.append(
        h(
          'div',
          'pv-eyedrop-hint',
          book.publisher
            ? t('modes.preview.epub.byAuthorPublisher', { author: book.author, publisher: book.publisher })
            : t('modes.preview.epub.byAuthor', { author: book.author })
        )
      )
    }
    const list = h('div', 'code-outline-list')
    book.chapters.forEach((ch, idx) => {
      const btn = h('button', `code-outline-item${idx === chapterIdx ? ' is-active' : ''}`)
      btn.type = 'button'
      btn.append(h('span', 'code-outline-line', String(idx + 1)), h('span', 'code-outline-text', ch.title))
      btn.addEventListener('click', () => {
        chapterIdx = idx
        render()
      })
      list.append(btn)
    })
    body.append(list)
    rail.append(head, body)
    slots.rail.replaceChildren(rail)
    slots.rail.hidden = false
  }

  function render(): void {
    if (!hostEl || !slots) return
    revokeBlobs()
    renderToolbar()
    renderTocRail()

    const root = h('div', 'pv-root pv-epub-root')

    if (loading) {
      root.append(h('div', 'pv-center-state', t('modes.preview.epub.opening')))
      hostEl.replaceChildren(root)
      return
    }

    if (loadError || !book) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon('alertCircle'),
        h('div', 'pv-center-title', t('modes.preview.epub.openErrorTitle')),
        h('div', 'pv-center-sub', loadError ?? t('modes.preview.epub.unrecognizedStructure'))
      )
      root.append(box)
      hostEl.replaceChildren(root)
      return
    }

    if (book.drmEncrypted && book.chapters.length === 0) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon('shield'),
        h('div', 'pv-center-title', t('modes.preview.epub.drmTitle')),
        h('div', 'pv-center-sub', t('modes.preview.epub.drmDescription'))
      )
      root.append(box)
      hostEl.replaceChildren(root)
      return
    }

    const chapter = book.chapters[chapterIdx]
    const scroll = h('div', 'pv-epub-scroll')
    proseScrollEl = scroll
    const article = h('article', 'pv-epub-prose')
    article.style.fontSize = `${fontSize}px`

    if (chapter) {
      const cleanHtml = DOMPurify.sanitize(chapter.html, {
        FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'style'],
        FORBID_ATTR: ['onerror', 'onload', 'onclick']
      })
      article.innerHTML = cleanHtml

      // Hydrate relative image `src` and SVG `href` from EPUB zip bytes
      const chDir = chapter.href.includes('/') ? chapter.href.slice(0, chapter.href.lastIndexOf('/')) : ''
      for (const img of article.querySelectorAll('img')) {
        const rawSrc = img.getAttribute('src')
        if (!rawSrc || /^https?:|^data:/i.test(rawSrc)) continue
        const target = resolveZipPath(chDir, rawSrc)
        const imgBytes = findZipEntry(book.files, target)
        if (imgBytes) {
          const copy = new Uint8Array(imgBytes.byteLength)
          copy.set(imgBytes)
          const blob = new Blob([copy.buffer], { type: guessImageMime(target) })
          const url = URL.createObjectURL(blob)
          blobUrls.push(url)
          img.src = url
        }
      }

      // Intercept internal chapter links
      for (const a of article.querySelectorAll('a[href]')) {
        a.addEventListener('click', (ev) => {
          const href = a.getAttribute('href') ?? ''
          if (/^https?:/i.test(href)) {
            ev.preventDefault()
            ctx.openExternal(href)
            return
          }
          ev.preventDefault()
          const target = resolveZipPath(chDir, href)
          const idx = book?.chapters.findIndex((c) => c.href === target) ?? -1
          if (idx >= 0) {
            chapterIdx = idx
            render()
          }
        })
      }
    }

    // Chapter navigation footer inside reading flow
    const navFooter = h('div', 'pv-epub-nav')
    const pBtn = h('button', 'pv-btn', t('modes.preview.epub.prevChapterBtn'))
    pBtn.type = 'button'
    pBtn.disabled = chapterIdx <= 0
    pBtn.addEventListener('click', () => {
      if (chapterIdx > 0) {
        chapterIdx--
        render()
      }
    })
    const nBtn = h('button', 'pv-btn pv-btn-primary', t('modes.preview.epub.nextChapterBtn'))
    nBtn.type = 'button'
    nBtn.disabled = chapterIdx >= book.chapters.length - 1
    nBtn.addEventListener('click', () => {
      if (book && chapterIdx < book.chapters.length - 1) {
        chapterIdx++
        render()
      }
    })
    navFooter.append(
      pBtn,
      h(
        'span',
        'pv-badge',
        t('modes.preview.epub.chapterProgressShort', {
          current: chapterIdx + 1,
          total: book.chapters.length
        })
      ),
      nBtn
    )

    scroll.append(article, navFooter)
    root.append(scroll)
    hostEl.replaceChildren(root)
    scroll.scrollTop = 0

    const st = h('div', 'ed-status-items')
    st.append(
      h('span', 'ed-status-item ed-status-lang', book.title),
      h('span', 'ed-status-item', chapter?.title ?? ''),
      h(
        'span',
        'ed-status-item',
        t('modes.preview.epub.chapterOfTotal', {
          current: chapterIdx + 1,
          total: book.chapters.length
        })
      ),
      h('span', 'ed-status-item', `${fontSize}px`)
    )
    slots.status.replaceChildren(st)
  }

  const instance: EditorModeInstance = {
    modeId: 'epub-reader',
    readOnly: true,
    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      hostEl = host
      slots = nextSlots
      void loadBook()
    },
    unmount(): void {
      revokeBlobs()
      hostEl = null
      proseScrollEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },
    stashState: () => ({ chapterIdx, fontSize, tocOpen }),
    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as { chapterIdx?: number; fontSize?: number; tocOpen?: boolean }
      if (typeof s.chapterIdx === 'number') chapterIdx = Math.max(0, s.chapterIdx)
      if (typeof s.fontSize === 'number') fontSize = Math.max(13, Math.min(26, s.fontSize))
      if (typeof s.tocOpen === 'boolean') tocOpen = s.tocOpen
    },
    getText: () => '',
    applyExternalChange: () => {},
    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      void loadBook()
    },
    markSaved: () => {},
    focus: () => proseScrollEl?.focus(),
    goto: () => {},
    getSelectionRange: (): SelectionRangeInfo | null => null,
    getCommands: (): ModeCommand[] => {
      const category = t('modes.preview.epub.commandCategory')
      return [
        {
          id: 'epub.nextChapter',
          label: t('modes.preview.epub.cmdNextChapter'),
          category,
          run: () => {
            if (book && chapterIdx < book.chapters.length - 1) {
              chapterIdx++
              render()
            }
          }
        },
        {
          id: 'epub.prevChapter',
          label: t('modes.preview.epub.cmdPrevChapter'),
          category,
          run: () => {
            if (chapterIdx > 0) {
              chapterIdx--
              render()
            }
          }
        }
      ]
    },
    configure(_settings: EditorSettings, _dark: boolean): void {},
    refreshLocale(): void {
      const prevScroll = proseScrollEl?.scrollTop ?? 0
      render()
      if (proseScrollEl && prevScroll > 0) proseScrollEl.scrollTop = prevScroll
      if (slots) ctx.onCommandsChange()
    },
    dispose(): void {
      disposed = true
      book = null
      instance.unmount()
    }
  }
  return instance
}
