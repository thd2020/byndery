// Reusable Signature Pad & Stamp Popover for PDF Studio.
// Supports smooth pointer-captured Bezier signature drawing, auto-cropped transparent PNG export,
// clipboard image paste, PNG/JPEG file picker, and crisp editorial quick-stamps.

import { t } from '../../../../../shared/i18n/index.ts'
import { api, h } from '../../../bridge'
import { svgIcon } from '../../../icons'

export interface StampPayload {
  imageBytes: Uint8Array
  mimeType: 'image/png' | 'image/jpeg'
  aspectRatio: number
  label: string
}

export interface SignaturePadOptions {
  anchorEl: HTMLElement
  savedStamps: readonly StampPayload[]
  onSelectStamp: (stamp: StampPayload, remember?: boolean) => void
  onNotify: (msg: string, kind?: 'info' | 'success' | 'warn' | 'error') => void
  onClose: () => void
}

const SIG_COLORS = [
  { labelKey: 'modes.pdf.color.ink', hex: '#18181b' },
  { labelKey: 'modes.pdf.sig.colorRoyalBlue', hex: '#1d4ed8' },
  { labelKey: 'modes.pdf.sig.colorCrimsonInk', hex: '#b91c1c' }
] as const

const QUICK_STAMPS = [
  { labelKey: 'modes.pdf.sig.stampApproved', color: '#158058' },
  { labelKey: 'modes.pdf.sig.stampReviewed', color: '#1d4ed8' },
  { labelKey: 'modes.pdf.sig.stampConfidential', color: '#bf392f' },
  { labelKey: 'modes.pdf.sig.stampDraft', color: '#9c6006' }
] as const

export async function measureImageBytesAspect(
  bytes: Uint8Array,
  mimeType: 'image/png' | 'image/jpeg'
): Promise<number> {
  // Fast header parse for PNG IHDR (bytes 16..23) so we don't even have to wait if valid PNG
  if (
    bytes.length >= 24 &&
    bytes[0] === 137 &&
    bytes[1] === 80 &&
    bytes[2] === 78 &&
    bytes[3] === 71
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const w = view.getUint32(16, false)
    const h = view.getUint32(20, false)
    if (w > 0 && h > 0) return w / h
  }

  if (typeof Image === 'undefined' || typeof URL === 'undefined') return 2.4
  const blob = new Blob([bytes.slice()], { type: mimeType })
  const url = URL.createObjectURL(blob)
  try {
    const ratio = await new Promise<number>((resolve) => {
      const img = new Image()
      img.onload = () => {
        resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : 2.2)
      }
      img.onerror = () => resolve(2.2)
      img.src = url
    })
    return ratio
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function renderQuickBadgeStamp(text: string, hexColor: string): Promise<StampPayload | null> {
  const dpr = 3
  const wCss = 188
  const hCss = 56
  const canvas = document.createElement('canvas')
  canvas.width = wCss * dpr
  canvas.height = hCss * dpr
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  ctx.scale(dpr, dpr)
  ctx.clearRect(0, 0, wCss, hCss)

  ctx.strokeStyle = hexColor
  ctx.lineWidth = 2.4
  roundRectPath(ctx, 4, 4, wCss - 8, hCss - 8, 6)
  ctx.stroke()

  ctx.lineWidth = 1
  roundRectPath(ctx, 8, 8, wCss - 16, hCss - 16, 3.5)
  ctx.stroke()

  ctx.fillStyle = hexColor
  ctx.font = `700 18px 'Segoe UI Variable', 'Segoe UI', system-ui, sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, wCss / 2, hCss / 2 + 0.5)

  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'))
  if (!blob) return null
  return {
    imageBytes: new Uint8Array(await blob.arrayBuffer()),
    mimeType: 'image/png',
    aspectRatio: wCss / hCss,
    label: t('modes.pdf.sig.stampLabel', { label: text })
  }
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + r)
  ctx.lineTo(x + w, y + h - r)
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  ctx.lineTo(x + r, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

export class SignaturePadPopover {
  readonly el: HTMLDivElement
  private activeTab: 'draw' | 'stamp' = 'draw'
  private inkColor: string = SIG_COLORS[0].hex
  private strokes: Array<{ color: string; points: Array<{ x: number; y: number }> }> = []
  private canvasEl!: HTMLCanvasElement
  private canvasCtx: CanvasRenderingContext2D | null = null
  private placeBtn!: HTMLButtonElement
  private readonly dpr = Math.min(3, Math.max(2, window.devicePixelRatio || 2))
  private readonly padW = 324
  private readonly padH = 132
  private closed = false

  private readonly onOutsideDown = (e: MouseEvent): void => {
    const target = e.target as Node | null
    if (this.el.contains(target) || this.opts.anchorEl.contains(target)) return
    this.close()
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      this.close()
    }
  }

  constructor(private readonly opts: SignaturePadOptions) {
    this.el = h('div', 'pdf-sig-popover')
    this.el.setAttribute('role', 'dialog')
    this.el.setAttribute('aria-label', t('modes.pdf.sig.dialogAria'))
    this.el.setAttribute('data-own-keys', '1')

    this.render()
    document.body.append(this.el)
    this.positionNearAnchor()

    document.addEventListener('mousedown', this.onOutsideDown, true)
    document.addEventListener('keydown', this.onKeyDown, true)
  }

  refreshLocale(): void {
    if (this.closed) return
    this.el.setAttribute('aria-label', t('modes.pdf.sig.dialogAria'))
    this.render()
    this.positionNearAnchor()
  }

  private positionNearAnchor(): void {
    const r = this.opts.anchorEl.getBoundingClientRect()
    const w = this.el.offsetWidth || 352
    const hgt = this.el.offsetHeight || 290
    const left = Math.max(10, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 10))
    const top = Math.min(window.innerHeight - hgt - 10, r.bottom + 8)
    this.el.style.left = `${Math.round(left)}px`
    this.el.style.top = `${Math.round(Math.max(10, top))}px`
  }

  private render(): void {
    const head = h('div', 'pdf-sig-head')
    const tabs = h('div', 'pdf-sig-tabs')

    const drawTabBtn = h(
      'button',
      `pdf-sig-tab${this.activeTab === 'draw' ? ' is-active' : ''}`,
      t('modes.pdf.sig.tabDraw')
    )
    drawTabBtn.type = 'button'
    drawTabBtn.addEventListener('click', () => {
      this.activeTab = 'draw'
      this.render()
    })

    const stampTabBtn = h(
      'button',
      `pdf-sig-tab${this.activeTab === 'stamp' ? ' is-active' : ''}`,
      t('modes.pdf.sig.tabStamp')
    )
    stampTabBtn.type = 'button'
    stampTabBtn.addEventListener('click', () => {
      this.activeTab = 'stamp'
      this.render()
    })

    tabs.append(drawTabBtn, stampTabBtn)

    const closeBtn = h('button', 'pdf-icon-btn')
    closeBtn.type = 'button'
    closeBtn.title = t('common.close')
    closeBtn.append(svgIcon('close', 'ic-xs'))
    closeBtn.addEventListener('click', () => this.close())

    head.append(tabs, closeBtn)

    const body = h('div', 'pdf-sig-body')
    if (this.activeTab === 'draw') {
      this.buildDrawPane(body)
    } else {
      this.buildStampPane(body)
    }

    if (this.opts.savedStamps.length > 0) {
      const savedWrap = h('div', 'pdf-sig-saved')
      savedWrap.append(h('div', 'pdf-sig-sub', t('modes.pdf.sig.recentInSession')))
      const row = h('div', 'pdf-sig-saved-row')
      for (const st of this.opts.savedStamps.slice(0, 4)) {
        const itemBtn = h('button', 'pdf-sig-saved-item')
        itemBtn.type = 'button'
        itemBtn.title = t('modes.pdf.sig.placeStampTitle', { label: st.label })
        const blob = new Blob([st.imageBytes.slice()], { type: st.mimeType })
        const url = URL.createObjectURL(blob)
        const img = document.createElement('img')
        img.src = url
        img.alt = st.label
        img.onload = () => URL.revokeObjectURL(url)
        itemBtn.append(img)
        itemBtn.addEventListener('click', () => {
          this.opts.onSelectStamp(st, false)
          this.close()
        })
        row.append(itemBtn)
      }
      savedWrap.append(row)
      body.append(savedWrap)
    }

    this.el.replaceChildren(head, body)
  }

  private buildDrawPane(container: HTMLElement): void {
    const padFrame = h('div', 'pdf-sig-canvas-wrap')
    const canvas = document.createElement('canvas')
    canvas.className = 'pdf-sig-canvas'
    canvas.width = this.padW * this.dpr
    canvas.height = this.padH * this.dpr
    canvas.style.width = `${this.padW}px`
    canvas.style.height = `${this.padH}px`

    const baseline = h('div', 'pdf-sig-baseline')
    const hint = h('span', 'pdf-sig-hint', t('modes.pdf.sig.signHere'))
    hint.hidden = this.strokes.length > 0
    padFrame.append(canvas, baseline, hint)

    this.canvasEl = canvas
    this.canvasCtx = canvas.getContext('2d')
    this.redrawPad()

    let drawing: { color: string; points: Array<{ x: number; y: number }> } | null = null

    const localPt = (ev: PointerEvent): { x: number; y: number } => {
      const rect = canvas.getBoundingClientRect()
      return {
        x: ((ev.clientX - rect.left) / (rect.width || this.padW)) * this.padW,
        y: ((ev.clientY - rect.top) / (rect.height || this.padH)) * this.padH
      }
    }

    canvas.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return
      ev.preventDefault()
      canvas.setPointerCapture(ev.pointerId)
      hint.hidden = true
      drawing = { color: this.inkColor, points: [localPt(ev)] }
      this.strokes.push(drawing)
      this.redrawPad()
      this.syncPlaceBtn()
    })

    canvas.addEventListener('pointermove', (ev) => {
      if (!drawing) return
      const pt = localPt(ev)
      const prev = drawing.points[drawing.points.length - 1]
      if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 1.2) {
        drawing.points.push(pt)
        this.redrawPad()
      }
    })

    const finishStroke = (ev: PointerEvent): void => {
      if (!drawing) return
      drawing = null
      if (canvas.hasPointerCapture(ev.pointerId)) {
        try {
          canvas.releasePointerCapture(ev.pointerId)
        } catch {
          // ignore
        }
      }
      this.syncPlaceBtn()
    }

    canvas.addEventListener('pointerup', finishStroke)
    canvas.addEventListener('pointercancel', finishStroke)

    const foot = h('div', 'pdf-sig-foot')
    const swatches = h('div', 'pdf-sig-swatches')
    for (const c of SIG_COLORS) {
      const sw = h('button', `pdf-color-dot${this.inkColor === c.hex ? ' is-active' : ''}`)
      sw.type = 'button'
      sw.title = t(c.labelKey)
      sw.style.setProperty('--swatch', c.hex)
      sw.addEventListener('click', () => {
        this.inkColor = c.hex
        for (const el of swatches.children) el.classList.remove('is-active')
        sw.classList.add('is-active')
      })
      swatches.append(sw)
    }

    const actions = h('div', 'pdf-sig-actions')
    const clearBtn = h('button', 'pdf-btn-ghost', t('common.clear'))
    clearBtn.type = 'button'
    clearBtn.addEventListener('click', () => {
      this.strokes = []
      hint.hidden = false
      this.redrawPad()
      this.syncPlaceBtn()
    })

    const placeBtn = h('button', 'pdf-btn-primary', t('modes.pdf.sig.useSignature'))
    placeBtn.type = 'button'
    placeBtn.disabled = this.strokes.length === 0
    placeBtn.addEventListener('click', () => {
      void this.exportCroppedSignature()
    })
    this.placeBtn = placeBtn

    actions.append(clearBtn, placeBtn)
    foot.append(swatches, actions)
    container.append(padFrame, foot)
  }

  private syncPlaceBtn(): void {
    if (this.placeBtn) {
      this.placeBtn.disabled = this.strokes.length === 0
    }
  }

  private redrawPad(): void {
    const ctx = this.canvasCtx
    if (!ctx) return
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height)
    ctx.scale(this.dpr, this.dpr)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 2.35

    for (const s of this.strokes) {
      if (s.points.length === 0) continue
      ctx.strokeStyle = s.color
      ctx.fillStyle = s.color
      if (s.points.length === 1) {
        ctx.beginPath()
        ctx.arc(s.points[0].x, s.points[0].y, 1.3, 0, Math.PI * 2)
        ctx.fill()
        continue
      }
      ctx.beginPath()
      ctx.moveTo(s.points[0].x, s.points[0].y)
      for (let i = 1; i < s.points.length - 1; i++) {
        const cur = s.points[i]
        const next = s.points[i + 1]
        ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) * 0.5, (cur.y + next.y) * 0.5)
      }
      const last = s.points[s.points.length - 1]
      ctx.lineTo(last.x, last.y)
      ctx.stroke()
    }
    ctx.restore()
  }

  private async exportCroppedSignature(): Promise<void> {
    if (this.strokes.length === 0) return
    let minX = this.padW
    let minY = this.padH
    let maxX = 0
    let maxY = 0
    for (const s of this.strokes) {
      for (const p of s.points) {
        minX = Math.min(minX, p.x)
        minY = Math.min(minY, p.y)
        maxX = Math.max(maxX, p.x)
        maxY = Math.max(maxY, p.y)
      }
    }
    const pad = 10
    const cropX = Math.max(0, Math.floor(minX - pad))
    const cropY = Math.max(0, Math.floor(minY - pad))
    const cropW = Math.max(24, Math.min(this.padW - cropX, Math.ceil(maxX - minX + pad * 2)))
    const cropH = Math.max(18, Math.min(this.padH - cropY, Math.ceil(maxY - minY + pad * 2)))

    const out = document.createElement('canvas')
    out.width = cropW * this.dpr
    out.height = cropH * this.dpr
    const octx = out.getContext('2d')
    if (!octx) return
    octx.drawImage(
      this.canvasEl,
      cropX * this.dpr,
      cropY * this.dpr,
      cropW * this.dpr,
      cropH * this.dpr,
      0,
      0,
      cropW * this.dpr,
      cropH * this.dpr
    )

    const blob = await new Promise<Blob | null>((res) => out.toBlob(res, 'image/png'))
    if (!blob) return
    const bytes = new Uint8Array(await blob.arrayBuffer())
    this.opts.onSelectStamp(
      {
        imageBytes: bytes,
        mimeType: 'image/png',
        aspectRatio: cropW / cropH,
        label: t('modes.pdf.sig.signatureLabel')
      },
      true
    )
    this.close()
  }

  private buildStampPane(container: HTMLElement): void {
    const uploadActions = h('div', 'pdf-sig-upload-row')

    const pickBtn = h('button', 'pdf-sig-upload-btn')
    pickBtn.type = 'button'
    pickBtn.append(svgIcon('image', 'ic-xs'), h('span', '', t('modes.pdf.sig.chooseImage')))
    pickBtn.addEventListener('click', () => {
      void (async () => {
        const picked = await api.workspace.pickFile([
          { name: t('modes.pdf.sig.filterImages'), extensions: ['png', 'jpg', 'jpeg'] }
        ])
        if (!picked) return
        try {
          const bytes = await api.fs.readBytes(picked)
          const isJpg = /\.jpe?g$/i.test(picked) || (bytes[0] === 0xff && bytes[1] === 0xd8)
          const mimeType = isJpg ? 'image/jpeg' : 'image/png'
          const aspectRatio = await measureImageBytesAspect(bytes, mimeType)
          const name = picked.split('/').pop() ?? t('modes.pdf.sig.imageStampLabel')
          this.opts.onSelectStamp({ imageBytes: bytes, mimeType, aspectRatio, label: name }, true)
          this.close()
        } catch (err) {
          this.opts.onNotify(t('modes.pdf.sig.couldNotLoadImage', { error: String(err) }), 'error')
        }
      })()
    })

    const pasteBtn = h('button', 'pdf-sig-upload-btn')
    pasteBtn.type = 'button'
    pasteBtn.append(svgIcon('clipboard', 'ic-xs'), h('span', '', t('modes.pdf.sig.pasteFromClipboard')))
    pasteBtn.addEventListener('click', () => {
      void (async () => {
        const bytes = await api.clipboard.readImagePng()
        if (!bytes || bytes.byteLength === 0) {
          this.opts.onNotify(t('modes.pdf.sig.noClipboardImage'), 'info')
          return
        }
        const aspectRatio = await measureImageBytesAspect(bytes, 'image/png')
        this.opts.onSelectStamp(
          {
            imageBytes: bytes,
            mimeType: 'image/png',
            aspectRatio,
            label: t('modes.pdf.sig.clipboardStampLabel')
          },
          true
        )
        this.close()
      })()
    })

    uploadActions.append(pickBtn, pasteBtn)

    const quickSec = h('div', 'pdf-sig-quick')
    quickSec.append(h('div', 'pdf-sig-sub', t('modes.pdf.sig.editorialQuickStamps')))
    const grid = h('div', 'pdf-sig-quick-grid')
    for (const q of QUICK_STAMPS) {
      const label = t(q.labelKey)
      const btn = h('button', 'pdf-quick-stamp-chip', label)
      btn.type = 'button'
      btn.style.setProperty('--stamp-c', q.color)
      btn.addEventListener('click', () => {
        void (async () => {
          const payload = await renderQuickBadgeStamp(t(q.labelKey), q.color)
          if (!payload) return
          this.opts.onSelectStamp(payload, true)
          this.close()
        })()
      })
      grid.append(btn)
    }
    quickSec.append(grid)
    container.append(uploadActions, quickSec)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    document.removeEventListener('mousedown', this.onOutsideDown, true)
    document.removeEventListener('keydown', this.onKeyDown, true)
    this.el.remove()
    this.opts.onClose()
  }
}
