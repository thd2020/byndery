// Crisp, instant, accessible custom confirmation dialog for byndery.
// Replaces blocking native Win32 MessageBox dialogs so confirmations paint in 0ms,
// match the active Light/Dark theme, support full keyboard navigation & focus
// trapping, and allow selecting/copying detail text.

import { t } from '../../shared/i18n/index.ts'
import { h } from './bridge'
import { svgIcon } from './icons'

interface PendingConfirm {
  key: string
  message: string
  detail: string
  buttons: string[]
  resolvers: ((index: number) => void)[]
}

const DESTRUCTIVE_RE =
  /\b(delete|remove|uninstall|revert|discard|trash|close anyway|overwrite|reset|clear|erase|destroy|don't save)\b/i
const CANCEL_RE = /^(cancel|close|keep|no|dismiss)$/i

const queue: PendingConfirm[] = []
let activeReq: PendingConfirm | null = null
let activePrimaryBtn: HTMLButtonElement | null = null

function confirmKey(message: string, detail: string, buttons: string[]): string {
  return `${message}\u0000${detail}\u0000${buttons.join('\u0001')}`
}

function isCancelLabel(label: string): boolean {
  const s = label.trim()
  if (!s) return false
  if (CANCEL_RE.test(s)) return true
  const lower = s.toLowerCase()
  return (
    lower === t('common.cancel').toLowerCase() ||
    lower === t('common.close').toLowerCase() ||
    lower === t('common.no').toLowerCase() ||
    lower === t('common.dismiss').toLowerCase()
  )
}

function isDestructiveLabel(label: string): boolean {
  const s = label.trim()
  if (!s || isCancelLabel(s)) return false
  if (DESTRUCTIVE_RE.test(s)) return true
  const lower = s.toLowerCase()
  const localizedDanger = [
    t('common.delete'),
    t('common.remove'),
    t('common.uninstall'),
    t('common.reset'),
    t('common.clear'),
    t('common.clearAll'),
    t('workbench.closeAnyway')
  ]
  return localizedDanger.some((w) => {
    const lw = w.trim().toLowerCase()
    return lw.length >= 2 && (lower === lw || lower.includes(lw))
  })
}

function findCancelIndex(buttons: string[]): number {
  for (let i = buttons.length - 1; i >= 0; i--) {
    if (isCancelLabel(buttons[i])) return i
  }
  return buttons.length - 1
}

function pumpQueue(): void {
  if (activeReq || queue.length === 0) return
  activeReq = queue.shift()!
  mountDialog(activeReq)
}

function mountDialog(req: PendingConfirm): void {
  const buttons = req.buttons.length > 0 ? req.buttons : [t('common.ok'), t('common.cancel')]
  const cancelIdx = findCancelIndex(buttons)
  const primaryDanger = isDestructiveLabel(buttons[0])
  const restoreFocusEl = document.activeElement as HTMLElement | null

  const titleId = `byndery-modal-title-${Date.now().toString(36)}`
  const detailId = `byndery-modal-detail-${Date.now().toString(36)}`

  const backdrop = h('div', 'modal-dialog-backdrop')
  backdrop.dataset.ownKeys = ''

  const dialog = h('div', `modal-dialog${primaryDanger ? ' is-danger' : ''}`)
  dialog.setAttribute('role', 'alertdialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-labelledby', titleId)
  if (req.detail) dialog.setAttribute('aria-describedby', detailId)
  dialog.dataset.ownKeys = ''
  dialog.tabIndex = -1

  const header = h('div', 'modal-dialog-head')
  const iconWrap = h('span', `modal-dialog-ic-wrap${primaryDanger ? ' danger' : ''}`)
  iconWrap.append(svgIcon(primaryDanger ? 'warning' : 'info', 'modal-dialog-ic'))

  const textCol = h('div', 'modal-dialog-body')
  const titleEl = h('h2', 'modal-dialog-title', req.message)
  titleEl.id = titleId
  textCol.append(titleEl)

  if (req.detail) {
    const detailEl = h('p', 'modal-dialog-detail', req.detail)
    detailEl.id = detailId
    textCol.append(detailEl)
  }

  header.append(iconWrap, textCol)

  const footer = h('div', 'modal-dialog-foot')
  const btnEls: HTMLButtonElement[] = []

  // Render buttons cleanly in visual order: Cancel / secondary on left, primary action on right
  // (familiar Windows/Linux/macOS desktop confirmation order) while preserving original `buttons` indices.
  const orderedIndices: number[] = []
  for (let i = buttons.length - 1; i >= 1; i--) orderedIndices.push(i)
  orderedIndices.push(0)

  let closed = false
  const inertSiblings: HTMLElement[] = []

  const close = (choice: number): void => {
    if (closed) return
    closed = true
    window.removeEventListener('keydown', onKeyDown, true)
    backdrop.remove()
    for (const el of inertSiblings) {
      el.inert = false
    }
    if (restoreFocusEl && document.contains(restoreFocusEl)) {
      restoreFocusEl.focus({ preventScroll: true })
    }
    activeReq = null
    activePrimaryBtn = null
    for (const resolve of req.resolvers) resolve(choice)
    pumpQueue()
  }

  for (const idx of orderedIndices) {
    const label = buttons[idx]
    const isPrimary = idx === 0
    const isDanger = isDestructiveLabel(label)
    const cls = ['modal-btn']
    if (isPrimary && isDanger) cls.push('modal-btn-danger')
    else if (isPrimary) cls.push('modal-btn-primary')
    else if (isDanger) cls.push('modal-btn-danger-ghost')

    const btn = h('button', cls.join(' '), label)
    btn.type = 'button'
    btn.dataset.choice = String(idx)
    btn.addEventListener('click', () => close(idx))
    btnEls.push(btn)
    footer.append(btn)
  }

  const primaryBtn = btnEls[btnEls.length - 1] ?? null

  dialog.append(header, footer)
  backdrop.append(dialog)

  // Clicking the dimmed backdrop cancels without leaking click behind the modal.
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) {
      e.preventDefault()
      e.stopPropagation()
      close(cancelIdx)
    }
  })

  const onKeyDown = (e: KeyboardEvent): void => {
    if (closed) return

    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      close(cancelIdx)
      return
    }

    if (e.key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      const focusedBtn = btnEls.find((b) => b === document.activeElement)
      if (focusedBtn?.dataset.choice != null) {
        close(Number(focusedBtn.dataset.choice))
      } else {
        close(0)
      }
      return
    }

    if (e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      if (!btnEls.length) return
      const curIdx = btnEls.indexOf(document.activeElement as HTMLButtonElement)
      const nextIdx =
        curIdx < 0
          ? e.shiftKey
            ? btnEls.length - 1
            : 0
          : (curIdx + (e.shiftKey ? -1 : 1) + btnEls.length) % btnEls.length
      btnEls[nextIdx].focus()
      return
    }

    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      if (!btnEls.length) return
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      const dir = e.key === 'ArrowRight' ? 1 : -1
      const curIdx = btnEls.indexOf(document.activeElement as HTMLButtonElement)
      const nextIdx = curIdx < 0 ? btnEls.length - 1 : (curIdx + dir + btnEls.length) % btnEls.length
      btnEls[nextIdx].focus()
      return
    }

    // Allow Ctrl+C / Cmd+C inside dialog so users can copy selected detail text.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
      return
    }

    // Swallow other single-key shortcuts so nothing fires underneath the modal.
    e.stopPropagation()
  }

  for (const child of Array.from(document.body.children)) {
    if (child instanceof HTMLElement && !child.inert) {
      child.inert = true
      inertSiblings.push(child)
    }
  }
  document.body.append(backdrop)
  window.addEventListener('keydown', onKeyDown, true)
  activePrimaryBtn = primaryBtn

  // Instant focus onto primary action so Enter immediately confirms primary.
  if (primaryBtn) primaryBtn.focus({ preventScroll: true })
  else dialog.focus({ preventScroll: true })

  // Mark open synchronously on next frame for subtle entrance without delaying first paint.
  backdrop.classList.add('open')
}

/**
 * Displays a crisp, non-blocking custom confirmation modal and resolves to the
 * clicked button's index in `buttons` (or the Cancel button index on Escape / backdrop click).
 * Deduplicates identical concurrent prompts so double-clicks never stack duplicate modals.
 */
export function showConfirmDialog(
  message: string,
  detail: string,
  buttons: string[]
): Promise<number> {
  const key = confirmKey(message, detail, buttons)
  return new Promise<number>((resolve) => {
    if (activeReq && activeReq.key === key) {
      activeReq.resolvers.push(resolve)
      activePrimaryBtn?.focus({ preventScroll: true })
      return
    }
    const existing = queue.find((item) => item.key === key)
    if (existing) {
      existing.resolvers.push(resolve)
      return
    }
    queue.push({ key, message, detail, buttons: [...buttons], resolvers: [resolve] })
    pumpQueue()
  })
}
