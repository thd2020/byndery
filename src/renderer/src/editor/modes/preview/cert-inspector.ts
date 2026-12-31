// Pure-TS Certificate & Key Inspector Mode (`.pem`, `.crt`, `.cer`, `.der`, `.csr`, `.p7b`).
// Decodes PEM armor chains & binary ASN.1 DER X.509 v1/v3 certificates and PKCS#10 CSRs:
// Subject, Issuer, Validity & expiration badge, SANs, Key Usage, Public Key algorithm &
// bit length, SHA-256 / SHA-1 fingerprints, plus Raw PEM source toggle.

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
import { parseCertificateInput, type ParsedCertBlock } from './format-parsers'

export { parseCertificateInput, type ParsedCertBlock }

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

function toHexColons(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).toUpperCase().padStart(2, '0'))
    .join(':')
}

async function computeDigestHex(algo: 'SHA-256' | 'SHA-1', bytes: Uint8Array): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const digest = await crypto.subtle.digest(algo, copy.buffer)
      return toHexColons(new Uint8Array(digest))
    }
  } catch {
    // Fallback below
  }
  return '—'
}

function validityBadge(notBefore?: Date | null, notAfter?: Date | null): { text: string; cls: string } {
  const now = Date.now()
  if (!notAfter) return { text: t('modes.preview.cert.noExpiry'), cls: 'pv-badge' }
  if (notBefore && now < notBefore.getTime()) {
    return { text: t('modes.preview.cert.notYetValid'), cls: 'pv-badge pv-badge-warn' }
  }
  const diffDays = Math.round((notAfter.getTime() - now) / (86400 * 1000))
  if (diffDays < 0) {
    return { text: t('modes.preview.cert.expiredDaysAgo', { count: Math.abs(diffDays) }), cls: 'pv-badge pv-badge-danger' }
  }
  if (diffDays <= 30) {
    return { text: t('modes.preview.cert.expiresInDays', { count: diffDays }), cls: 'pv-badge pv-badge-warn' }
  }
  return { text: t('modes.preview.cert.validDaysLeft', { count: diffDays }), cls: 'pv-badge pv-badge-ok' }
}

export function createCertInspectorMode(ctx: ModeHostContext): EditorModeInstance {
  let doc: EditorDocument = ctx.doc
  let disposed = false
  let viewMode: 'inspector' | 'raw' = 'inspector'
  let blocks: ParsedCertBlock[] = []
  let activeIdx = 0
  let rawSourceText: string | null = doc.text ?? null
  let lastLoadError: string | null = null
  let slots: ModeChromeSlots | null = null
  let hostEl: HTMLElement | null = null
  let sha256Cache = new Map<number, { sha256: string; sha1: string }>()

  async function loadCert(): Promise<void> {
    sha256Cache.clear()
    lastLoadError = null
    if (doc.text != null) {
      rawSourceText = doc.text
      blocks = parseCertificateInput(doc.text)
    } else {
      try {
        const bytes = await api.fs.readBytes(doc.path)
        if (disposed) return
        const head = decodeText(bytes.subarray(0, Math.min(bytes.length, 64)))
        if (head.includes('-----BEGIN ')) {
          rawSourceText = decodeText(bytes)
          blocks = parseCertificateInput(rawSourceText)
        } else {
          rawSourceText = null
          blocks = parseCertificateInput(bytes)
        }
      } catch (err) {
        blocks = []
        lastLoadError = String(err)
        render(lastLoadError)
        return
      }
    }
    activeIdx = Math.min(activeIdx, Math.max(0, blocks.length - 1))
    render()
    for (let i = 0; i < blocks.length; i++) {
      const der = blocks[i].der
      const [sha256, sha1] = await Promise.all([
        computeDigestHex('SHA-256', der),
        computeDigestHex('SHA-1', der)
      ])
      if (disposed) return
      sha256Cache.set(i, { sha256, sha1 })
      if (i === activeIdx && viewMode === 'inspector') render()
    }
  }

  function renderToolbar(): void {
    if (!slots) return
    slots.toolbar.replaceChildren()
    const seg = h('div', 'pv-seg')
    const inspBtn = h('button', 'pv-seg-btn')
    inspBtn.type = 'button'
    const inspectorLabel = t('modes.preview.cert.inspectorView')
    inspBtn.title = inspectorLabel
    inspBtn.setAttribute('aria-label', inspectorLabel)
    inspBtn.setAttribute('aria-pressed', String(viewMode === 'inspector'))
    inspBtn.append(svgIcon('shield', 'pv-ic-xs'), h('span', '', t('modes.preview.cert.certTab')))
    inspBtn.addEventListener('click', () => {
      viewMode = 'inspector'
      render()
    })
    const rawBtn = h('button', 'pv-seg-btn')
    rawBtn.type = 'button'
    rawBtn.disabled = rawSourceText == null
    const rawPemLabel = t('modes.preview.cert.rawPemSource')
    rawBtn.title = rawPemLabel
    rawBtn.setAttribute('aria-label', rawPemLabel)
    rawBtn.setAttribute('aria-pressed', String(viewMode === 'raw'))
    rawBtn.append(svgIcon('code', 'pv-ic-xs'), h('span', '', t('modes.preview.cert.pemTab')))
    rawBtn.addEventListener('click', () => {
      viewMode = 'raw'
      render()
    })
    seg.append(inspBtn, rawBtn)
    slots.toolbar.append(seg)
  }

  function render(loadErr?: string): void {
    if (!hostEl || !slots) return
    const effectiveErr = loadErr ?? lastLoadError ?? undefined
    renderToolbar()
    slots.rail.hidden = true
    slots.rail.replaceChildren()

    const root = h('div', 'pv-root pv-cert-root')

    if (viewMode === 'raw' && rawSourceText != null) {
      const pre = h('pre', 'pv-raw-source', rawSourceText)
      root.append(pre)
      hostEl.replaceChildren(root)
      return
    }

    if (effectiveErr || blocks.length === 0) {
      const box = h('div', 'pv-center-state')
      box.append(
        svgIcon('shield'),
        h(
          'div',
          'pv-center-title',
          effectiveErr ? t('modes.preview.cert.inspectError') : t('modes.preview.cert.noBlocksFound')
        ),
        h('div', 'pv-center-sub', effectiveErr ?? t('modes.preview.cert.noBlocksHint'))
      )
      root.append(box)
      hostEl.replaceChildren(root)
      return
    }

    if (blocks.length > 1) {
      const chainBar = h('div', 'pv-bar')
      chainBar.append(
        h('span', 'pv-badge pv-badge-accent', t('modes.preview.cert.chainCount', { count: blocks.length }))
      )
      const seg = h('div', 'pv-seg')
      blocks.forEach((b, idx) => {
        const title = b.subject?.CN ?? `${b.pemLabel} #${idx + 1}`
        const btn = h('button', 'pv-seg-btn', title)
        btn.type = 'button'
        btn.setAttribute('aria-pressed', String(idx === activeIdx))
        btn.addEventListener('click', () => {
          activeIdx = idx
          render()
        })
        seg.append(btn)
      })
      chainBar.append(seg)
      root.append(chainBar)
    }

    const blk = blocks[activeIdx]
    const scroll = h('div', 'pv-struct-scroll')

    // Header Hero Card
    const hero = h('div', 'pv-struct-card pv-cert-hero')
    const heroTop = h('div', 'pv-cert-hero-top')
    const titleText = blk.subject?.CN ?? blk.subject?.O ?? blk.pemLabel
    const titleWrap = h('div', 'pv-cert-title-wrap')
    titleWrap.append(
      svgIcon('shield', 'pv-ic'),
      h('div', 'pv-cert-title', titleText),
      h('span', 'pv-badge', blk.pemLabel)
    )
    heroTop.append(titleWrap)

    if (blk.kind === 'certificate') {
      const vBadge = validityBadge(blk.notBefore, blk.notAfter)
      heroTop.append(h('span', vBadge.cls, vBadge.text))
    } else if (blk.kind === 'private-key') {
      heroTop.append(h('span', 'pv-badge pv-badge-warn', t('modes.preview.cert.privateKeyMaterial')))
    }
    hero.append(heroTop)

    if (blk.parseError) {
      hero.append(h('div', 'pv-error-banner', blk.parseError))
    }

    const summaryGrid = h('div', 'pv-struct-grid')
    const addField = (grid: HTMLElement, label: string, value: string, copyable = false): void => {
      const f = h('div', 'pv-struct-field')
      f.append(h('div', 'pv-struct-field-label', label))
      const val = h('div', copyable ? 'pv-struct-field-val pv-kv-copyable' : 'pv-struct-field-val', value)
      if (copyable) {
        val.title = t('modes.preview.cert.clickToCopy')
        val.addEventListener('click', () => {
          api.clipboard.write(value)
          ctx.notify(t('modes.preview.cert.copiedItem', { item: label }), 'info')
        })
      }
      f.append(val)
      grid.append(f)
    }

    if (blk.version) addField(summaryGrid, t('modes.preview.cert.fieldVersion'), blk.version)
    if (blk.publicKeyAlgorithm) {
      addField(
        summaryGrid,
        t('modes.preview.cert.fieldPublicKey'),
        blk.publicKeyBits
          ? t('modes.preview.cert.publicKeyWithBits', {
              algorithm: blk.publicKeyAlgorithm,
              bits: String(blk.publicKeyBits)
            })
          : blk.publicKeyAlgorithm
      )
    }
    if (blk.signatureAlgorithm) {
      addField(summaryGrid, t('modes.preview.cert.fieldSignatureAlgorithm'), blk.signatureAlgorithm)
    }
    if (blk.serialNumber) {
      addField(summaryGrid, t('modes.preview.cert.fieldSerialNumber'), blk.serialNumber, true)
    }
    if (blk.notBefore) {
      addField(
        summaryGrid,
        t('modes.preview.cert.fieldValidFrom'),
        blk.notBefore.toISOString().replace('T', ' ').slice(0, 19)
      )
    }
    if (blk.notAfter) {
      addField(
        summaryGrid,
        t('modes.preview.cert.fieldValidUntil'),
        blk.notAfter.toISOString().replace('T', ' ').slice(0, 19)
      )
    }
    if (blk.isCa != null) {
      addField(
        summaryGrid,
        t('modes.preview.cert.fieldBasicConstraints'),
        blk.isCa
          ? t('modes.preview.cert.basicConstraintsCa')
          : t('modes.preview.cert.basicConstraintsEndEntity')
      )
    }
    hero.append(summaryGrid)
    scroll.append(hero)

    // Subject & Issuer Cards
    if (blk.subject && Object.keys(blk.subject).length > 0) {
      const card = h('div', 'pv-struct-card')
      card.append(h('div', 'pv-font-section-label', t('modes.preview.cert.subjectDn')))
      const grid = h('div', 'pv-struct-grid')
      for (const [k, v] of Object.entries(blk.subject)) addField(grid, k, v, true)
      card.append(grid)
      scroll.append(card)
    }

    if (blk.issuer && Object.keys(blk.issuer).length > 0) {
      const card = h('div', 'pv-struct-card')
      card.append(h('div', 'pv-font-section-label', t('modes.preview.cert.issuerDn')))
      const grid = h('div', 'pv-struct-grid')
      for (const [k, v] of Object.entries(blk.issuer)) addField(grid, k, v, true)
      card.append(grid)
      scroll.append(card)
    }

    // Subject Alternative Names & Key Usage
    if (blk.sans.length > 0 || blk.keyUsages.length > 0 || blk.extKeyUsages.length > 0) {
      const card = h('div', 'pv-struct-card')
      if (blk.sans.length > 0) {
        card.append(
          h('div', 'pv-font-section-label', t('modes.preview.cert.sansHeading', { count: blk.sans.length }))
        )
        const chips = h('div', 'pv-chip-list')
        for (const san of blk.sans) {
          const c = h('button', 'pv-badge pv-badge-accent', san)
          c.type = 'button'
          c.addEventListener('click', () => {
            api.clipboard.write(san.replace(/^[A-Za-z]+:/, ''))
            ctx.notify(t('modes.preview.cert.copiedItem', { item: san }), 'info')
          })
          chips.append(c)
        }
        card.append(chips)
      }
      if (blk.keyUsages.length > 0 || blk.extKeyUsages.length > 0) {
        card.append(h('div', 'pv-font-section-label', t('modes.preview.cert.keyUsageHeading')))
        const chips = h('div', 'pv-chip-list')
        for (const ku of [...blk.keyUsages, ...blk.extKeyUsages]) {
          chips.append(h('span', 'pv-badge', ku))
        }
        card.append(chips)
      }
      scroll.append(card)
    }

    // Fingerprints Card
    const fp = sha256Cache.get(activeIdx)
    const fpCard = h('div', 'pv-struct-card')
    fpCard.append(h('div', 'pv-font-section-label', t('modes.preview.cert.fingerprintsHeading')))
    const fpGrid = h('div', 'pv-struct-grid')
    const computingText = t('modes.preview.cert.computing')
    addField(fpGrid, 'SHA-256', fp?.sha256 ?? computingText, !!fp)
    addField(fpGrid, 'SHA-1', fp?.sha1 ?? computingText, !!fp)
    addField(
      fpGrid,
      t('modes.preview.cert.fieldDerSize'),
      t('modes.preview.cert.derSizeBytes', { count: blk.der.byteLength })
    )
    fpCard.append(fpGrid)
    scroll.append(fpCard)

    root.append(scroll)
    hostEl.replaceChildren(root)

    const items = h('div', 'ed-status-items')
    items.append(
      h('span', 'ed-status-item ed-status-lang', t('modes.preview.cert.inspectorView')),
      h('span', 'ed-status-item', blk.pemLabel),
      h('span', 'ed-status-item', t('modes.preview.cert.blocksCount', { count: blocks.length }))
    )
    slots.status.replaceChildren(items)
  }

  const instance: EditorModeInstance = {
    modeId: 'cert-inspector',
    readOnly: true,

    mount(host: HTMLElement, nextSlots: ModeChromeSlots): void {
      if (disposed) return
      hostEl = host
      slots = nextSlots
      void loadCert()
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

    stashState: () => ({ viewMode, activeIdx }),
    restoreState(raw: unknown): void {
      if (!raw || typeof raw !== 'object') return
      const s = raw as { viewMode?: 'inspector' | 'raw'; activeIdx?: number }
      if (s.viewMode === 'inspector' || s.viewMode === 'raw') viewMode = s.viewMode
      if (typeof s.activeIdx === 'number') activeIdx = s.activeIdx
    },
    getText: () => rawSourceText ?? '',
    applyExternalChange(text: string): void {
      doc.text = text
      rawSourceText = text
      void loadCert()
    },
    reloadExternal(nextDoc: EditorDocument): void {
      doc = nextDoc
      void loadCert()
    },
    markSaved: () => {},
    focus: () => {},
    goto: () => {},
    getSelectionRange: (): SelectionRangeInfo | null => null,
    getCommands: (): ModeCommand[] => [
      {
        id: 'cert.toggleRaw',
        label: t('modes.preview.cert.cmdToggleRaw'),
        category: t('modes.preview.cert.commandCategory'),
        run: () => {
          if (rawSourceText != null) {
            viewMode = viewMode === 'inspector' ? 'raw' : 'inspector'
            render()
          }
        }
      }
    ],
    configure(_settings: EditorSettings, _dark: boolean): void {},
    refreshLocale(): void {
      render()
      if (slots) ctx.onCommandsChange()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      instance.unmount()
    }
  }

  return instance
}
