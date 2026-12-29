// Email (.eml), Calendar (.ics / .ifb), and Contact (.vcf / .vcard) Viewer Mode.
// Pure-TS RFC 5322 / MIME, RFC 5545 iCalendar, and vCard 2.1/3.0/4.0 parsers with
// DOMPurify-sanitized HTML email rendering, attachment export, and Raw Source toggle.

import DOMPurify from 'dompurify'
import type { EditorSettings } from '../../../../../shared/settings.ts'
import { api, h } from '../../../bridge.ts'
import { svgIcon } from '../../../icons.ts'
import {
  extensionOf,
  type EditorDocument,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes.ts'
import {
  parseEml,
  parseIcs,
  parseVcf,
  type EmlAttachment,
  type ParsedEml,
  type ParsedIcs,
  type ParsedIcsEvent,
  type ParsedVCard
} from './format-parsers'

export {
  parseEml,
  parseIcs,
  parseVcf,
  type EmlAttachment,
  type ParsedEml,
  type ParsedIcs,
  type ParsedIcsEvent,
  type ParsedVCard
}

// ── Unified PIM Preview Mode ─────────────────────────────────────────────────

export function createPimPreviewMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let viewMode: 'preview' | 'raw' = 'preview'
  let emailBodyMode: 'html' | 'text' = 'html'
  let showHeaders = false
  let search = ''
  let hostEl: HTMLElement | null = null
  let slots: ModeChromeSlots | null = null

  const ext = extensionOf(doc.path)
  const kind: 'eml' | 'ics' | 'vcf' = ext === 'ics' || ext === 'ifb' ? 'ics' : ext === 'vcf' || ext === 'vcard' ? 'vcf' : 'eml'

  function renderToolbar(): void {
    if (!slots) return
    slots.toolbar.replaceChildren()
    const seg = h('div', 'pv-seg')
    const label = kind === 'eml' ? 'Email' : kind === 'ics' ? 'Calendar' : 'Contacts'
    const iconName = kind === 'eml' ? 'mail' : kind === 'ics' ? 'calendar' : 'info'
    const pvBtn = h('button', 'pv-seg-btn')
    pvBtn.type = 'button'
    pvBtn.title = `${label} View`
    pvBtn.setAttribute('aria-label', `${label} View`)
    pvBtn.setAttribute('aria-pressed', String(viewMode === 'preview'))
    pvBtn.append(svgIcon(iconName, 'pv-ic-xs'), h('span', '', label))
    pvBtn.addEventListener('click', () => {
      viewMode = 'preview'
      render()
    })
    const rawBtn = h('button', 'pv-seg-btn')
    rawBtn.type = 'button'
    rawBtn.title = 'Raw Source (Ctrl+E)'
    rawBtn.setAttribute('aria-label', 'Raw Source')
    rawBtn.setAttribute('aria-pressed', String(viewMode === 'raw'))
    rawBtn.append(svgIcon('code', 'pv-ic-xs'), h('span', '', 'Source'))
    rawBtn.addEventListener('click', () => {
      viewMode = 'raw'
      render()
    })
    seg.append(pvBtn, rawBtn)
    slots.toolbar.append(seg)
  }

  function render(): void {
    if (!hostEl || !slots) return
    renderToolbar()
    slots.rail.hidden = true
    slots.rail.replaceChildren()

    const root = h('div', 'pv-root pv-pim-root')
    const text = doc.text ?? ''

    if (viewMode === 'raw') {
      root.append(h('pre', 'pv-raw-source', text))
      hostEl.replaceChildren(root)
      return
    }

    if (kind === 'eml') {
      const eml = parseEml(text)
      const scroll = h('div', 'pv-struct-scroll')

      const headCard = h('div', 'pv-struct-card')
      headCard.append(h('div', 'pv-pim-subject', eml.subject))
      const kv = h('div', 'pv-kv-list')
      const addRow = (k: string, v: string): void => {
        if (!v) return
        const r = h('div', 'pv-kv-row')
        r.append(h('span', 'pv-kv-key', k), h('span', 'pv-kv-val', v))
        kv.append(r)
      }
      addRow('From', eml.from)
      addRow('To', eml.to)
      addRow('Cc', eml.cc)
      addRow('Date', eml.date)
      headCard.append(kv)

      const ctrlRow = h('div', 'pv-chip-list')
      if (eml.htmlBody && eml.textBody) {
        const htmlToggle = h('button', 'pv-btn', emailBodyMode === 'html' ? 'Show Plain Text' : 'Show HTML')
        htmlToggle.type = 'button'
        htmlToggle.addEventListener('click', () => {
          emailBodyMode = emailBodyMode === 'html' ? 'text' : 'html'
          render()
        })
        ctrlRow.append(htmlToggle)
      }
      const hdrBtn = h('button', 'pv-btn pv-btn-ghost', showHeaders ? 'Hide Headers' : `Headers (${eml.headers.length})`)
      hdrBtn.type = 'button'
      hdrBtn.addEventListener('click', () => {
        showHeaders = !showHeaders
        render()
      })
      ctrlRow.append(hdrBtn)
      headCard.append(ctrlRow)

      if (showHeaders) {
        const hdrKv = h('div', 'pv-kv-list pv-pim-headers')
        for (const item of eml.headers) addRow(item.name, item.value)
        headCard.append(hdrKv)
      }

      if (eml.attachments.length > 0) {
        const attWrap = h('div', 'pv-chip-list')
        for (const att of eml.attachments) {
          const btn = h('button', 'pv-btn', `${att.filename} (${Math.max(1, Math.round(att.bytes.byteLength / 1024))} KB)`)
          btn.type = 'button'
          btn.title = 'Save attachment…'
          btn.prepend(svgIcon('download', 'pv-ic-xs'))
          btn.addEventListener('click', () => {
            void ctx.exportBytes(att.filename, att.bytes).then((saved) => {
              if (saved) ctx.notify(`Saved ${att.filename}`, 'success')
            })
          })
          attWrap.append(btn)
        }
        headCard.append(attWrap)
      }
      scroll.append(headCard)

      const bodyCard = h('div', 'pv-struct-card pv-pim-body-card')
      if (eml.htmlBody && (emailBodyMode === 'html' || !eml.textBody)) {
        const htmlDiv = h('div', 'pv-pim-html')
        htmlDiv.innerHTML = DOMPurify.sanitize(eml.htmlBody, {
          FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
          FORBID_ATTR: ['onerror', 'onload', 'onclick']
        })
        bodyCard.append(htmlDiv)
      } else {
        bodyCard.append(h('pre', 'pv-pim-text', eml.textBody ?? '(Empty message body)'))
      }
      scroll.append(bodyCard)
      root.append(scroll)

      const st = h('div', 'ed-status-items')
      st.append(
        h('span', 'ed-status-item ed-status-lang', 'Email (.eml)'),
        h('span', 'ed-status-item', `${eml.attachments.length} attachment${eml.attachments.length === 1 ? '' : 's'}`)
      )
      slots.status.replaceChildren(st)
    } else if (kind === 'ics') {
      const ics = parseIcs(text)
      const bar = h('div', 'pv-bar')
      const inpWrap = h('div', 'pv-input-wrap')
      inpWrap.style.flex = '1 1 200px'
      const inp = document.createElement('input')
      inp.type = 'search'
      inp.placeholder = 'Filter events…'
      inp.value = search
      inp.setAttribute('data-own-keys', '1')
      inp.addEventListener('input', () => {
        search = inp.value
        render()
      })
      inpWrap.append(svgIcon('search', 'pv-ic-xs'), inp)
      bar.append(inpWrap, h('span', 'pv-badge pv-badge-accent', ics.calName || 'iCalendar'), h('span', 'pv-badge', `${ics.events.length} items`))
      root.append(bar)

      const scroll = h('div', 'pv-struct-scroll')
      const q = search.trim().toLowerCase()
      const visible = q
        ? ics.events.filter((e) =>
            `${e.summary} ${e.location} ${e.description} ${e.organizer}`.toLowerCase().includes(q)
          )
        : ics.events

      for (const ev of visible) {
        const card = h('div', 'pv-struct-card')
        const top = h('div', 'pv-cert-hero-top')
        top.append(h('div', 'pv-pim-subject', ev.summary))
        top.append(h('span', 'pv-badge pv-badge-accent', ev.kind === 'VTODO' ? 'Task' : ev.kind === 'VJOURNAL' ? 'Note' : 'Event'))
        if (ev.status) top.append(h('span', 'pv-badge', ev.status))
        card.append(top)

        const kv = h('div', 'pv-kv-list')
        const add = (k: string, v: string): void => {
          if (!v) return
          const r = h('div', 'pv-kv-row')
          r.append(h('span', 'pv-kv-key', k), h('span', 'pv-kv-val', v))
          kv.append(r)
        }
        add('Start', ev.start)
        add('End', ev.end)
        add('Location', ev.location)
        add('Organizer', ev.organizer)
        add('Recurrence', ev.rrule)
        add('URL', ev.url)
        card.append(kv)

        if (ev.attendees.length > 0) {
          const chips = h('div', 'pv-chip-list')
          for (const a of ev.attendees) chips.append(h('span', 'pv-badge', a))
          card.append(chips)
        }
        if (ev.description) {
          card.append(h('pre', 'pv-pim-text', ev.description))
        }
        scroll.append(card)
      }
      root.append(scroll)

      const st = h('div', 'ed-status-items')
      st.append(h('span', 'ed-status-item ed-status-lang', 'iCalendar (.ics)'), h('span', 'ed-status-item', `${ics.events.length} events`))
      slots.status.replaceChildren(st)
    } else {
      const cards = parseVcf(text)
      const bar = h('div', 'pv-bar')
      const inpWrap = h('div', 'pv-input-wrap')
      inpWrap.style.flex = '1 1 200px'
      const inp = document.createElement('input')
      inp.type = 'search'
      inp.placeholder = 'Filter contacts…'
      inp.value = search
      inp.setAttribute('data-own-keys', '1')
      inp.addEventListener('input', () => {
        search = inp.value
        render()
      })
      inpWrap.append(svgIcon('search', 'pv-ic-xs'), inp)
      bar.append(inpWrap, h('span', 'pv-badge pv-badge-accent', `${cards.length} contact${cards.length === 1 ? '' : 's'}`))
      root.append(bar)

      const scroll = h('div', 'pv-struct-scroll')
      const q = search.trim().toLowerCase()
      const visible = q
        ? cards.filter((c) => `${c.fullName} ${c.org} ${c.title} ${c.emails.map((e) => e.value).join(' ')}`.toLowerCase().includes(q))
        : cards

      for (const c of visible) {
        const card = h('div', 'pv-struct-card')
        const head = h('div', 'pv-audio-head')
        const avatar = h('div', 'pv-audio-art')
        if (c.photoDataUrl) {
          const img = document.createElement('img')
          img.src = c.photoDataUrl
          img.alt = c.fullName
          img.style.width = '100%'
          img.style.height = '100%'
          img.style.objectFit = 'cover'
          img.style.borderRadius = 'inherit'
          avatar.append(img)
        } else {
          const initials = c.fullName
            .split(/\s+/)
            .slice(0, 2)
            .map((w) => w[0]?.toUpperCase() ?? '')
            .join('')
          avatar.textContent = initials || '?'
        }
        const meta = h('div', 'pv-audio-meta-head')
        meta.append(h('div', 'pv-audio-title', c.fullName))
        if (c.title || c.org) {
          meta.append(h('div', 'pv-audio-subtitle', [c.title, c.org].filter(Boolean).join(' · ')))
        }
        head.append(avatar, meta)
        card.append(head)

        const kv = h('div', 'pv-kv-list')
        const addCopy = (k: string, v: string): void => {
          const r = h('div', 'pv-kv-row')
          const valEl = h('span', 'pv-kv-val pv-kv-copyable', v)
          valEl.title = 'Click to copy'
          valEl.addEventListener('click', () => {
            api.clipboard.write(v)
            ctx.notify(`Copied ${v}`, 'info')
          })
          r.append(h('span', 'pv-kv-key', k), valEl)
          kv.append(r)
        }
        for (const em of c.emails) addCopy(`Email (${em.type})`, em.value)
        for (const ph of c.phones) addCopy(`Phone (${ph.type})`, ph.value)
        for (const u of c.urls) addCopy('URL', u)
        for (const a of c.addresses) addCopy('Address', a)
        if (c.note) addCopy('Note', c.note)
        card.append(kv)
        scroll.append(card)
      }
      root.append(scroll)

      const st = h('div', 'ed-status-items')
      st.append(h('span', 'ed-status-item ed-status-lang', 'vCard (.vcf)'), h('span', 'ed-status-item', `${cards.length} contacts`))
      slots.status.replaceChildren(st)
    }

    hostEl.replaceChildren(root)
  }

  const instance: EditorModeInstance = {
    modeId: 'pim-preview',
    readOnly: true,
    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      hostEl = host
      slots = nextSlots
      render()
    },
    unmount(): void {
      hostEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots.rail.replaceChildren()
        slots.rail.hidden = true
        slots = null
      }
    },
    stashState: () => ({ viewMode, emailBodyMode, showHeaders, search }),
    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as { viewMode?: 'preview' | 'raw'; emailBodyMode?: 'html' | 'text'; showHeaders?: boolean; search?: string }
      if (s.viewMode) viewMode = s.viewMode
      if (s.emailBodyMode) emailBodyMode = s.emailBodyMode
      if (typeof s.showHeaders === 'boolean') showHeaders = s.showHeaders
      if (typeof s.search === 'string') search = s.search
    },
    getText: () => doc.text ?? '',
    applyExternalChange(text: string): void {
      doc.text = text
      render()
    },
    markSaved: () => {},
    focus: () => {},
    goto: () => {},
    getSelectionRange: (): SelectionRangeInfo | null => null,
    getCommands: (): ModeCommand[] => [
      {
        id: 'pim.toggleRaw',
        label: 'Toggle Raw Source',
        category: 'Preview',
        shortcut: 'Mod+E',
        run: () => {
          viewMode = viewMode === 'preview' ? 'raw' : 'preview'
          render()
        }
      }
    ],
    configure(_settings: EditorSettings, _dark: boolean): void {},
    handleAction(actionId: string): boolean {
      if (actionId === 'editor.toggleView') {
        viewMode = viewMode === 'preview' ? 'raw' : 'preview'
        render()
        return true
      }
      return false
    },
    dispose(): void {
      disposed = true
      instance.unmount()
    }
  }
  return instance
}
