// Fluent 2 × Acrylic Philosophy Notification System & Notification Center.
// - Top-right floating stack (tucked below titlebar, clear of editor/statusbar)
// - Crisp 6px transient confirmations & translucent layered 8px semantic cards
// - Direct prominent semantic icons (zero shrunk icons in pastel squircles)
// - Smart deduplication, repeat badges, hover/focus timer pause, visual progress hairline
// - Gentle suppression of noisy Windows protected-junction permission errors
// - Top-right titlebar Notification Center trigger & frosted popover drawer

import { onUiLocaleChange, t } from '../../shared/i18n/index.ts'
import { h } from './bridge'
import { svgIcon, type IconName } from './icons'

export type ToastKind = 'info' | 'success' | 'warn' | 'error'

export interface NotificationAction {
  label: string
  run: () => void
}

export interface ToastOptions {
  detail?: string
  durationMs?: number
  action?: NotificationAction
  /** When true, displays as a brief pill and does not add to Notification Center history. */
  silent?: boolean
}

export interface NotificationRecord {
  id: number
  key: string
  message: string
  detail?: string
  kind: ToastKind
  timestamp: number
  count: number
  read: boolean
  action?: NotificationAction
}

const MAX_VISIBLE_TOASTS = 3
const MAX_HISTORY = 50

// Windows protected junction / legacy compatibility reparse-point errors that should
// never spam the user when browsing C:\Users or system directories.
const PROTECTED_JUNCTION_RE =
  /(?:access is denied|os error 5|permission denied).*(?:application data|cookies|local settings|my documents|nethood|printhood|recent|sendto|start menu|templates|「开始」菜单|开始菜单|documents and settings)/i
const PROTECTED_JUNCTION_REV_RE =
  /(?:application data|cookies|local settings|my documents|nethood|printhood|recent|sendto|start menu|templates|「开始」菜单|开始菜单|documents and settings).*(?:access is denied|os error 5|permission denied)/i

interface ActiveToast {
  key: string
  el: HTMLElement
  countEl: HTMLElement | null
  count: number
  hovered: boolean
  focused: boolean
  dismissed: boolean
  actionRun?: () => void
  resetTimer: (ms: number) => void
  dismiss: () => void
}

let stackHost: HTMLElement | null = null
const activeToasts: ActiveToast[] = []
const history: NotificationRecord[] = []
let nextRecordId = 1
const suppressedKeys = new Map<string, number>()

// Notification Center state
let triggerBtn: HTMLButtonElement | null = null
let badgeEl: HTMLElement | null = null
let centerPopover: HTMLDivElement | null = null
let centerOpen = false
let activeFilter: 'all' | ToastKind = 'all'
let centerBound = false

const ICONS: Record<ToastKind, IconName> = {
  info: 'info',
  success: 'checkCircle',
  warn: 'warning',
  error: 'error'
}

function isSuppressedJunctionNoise(message: string, detail?: string): boolean {
  const combined = detail ? `${message} ${detail}` : message
  return PROTECTED_JUNCTION_RE.test(combined) || PROTECTED_JUNCTION_REV_RE.test(combined)
}

function ensureStackHost(): HTMLElement {
  if (stackHost && document.body.contains(stackHost)) return stackHost
  stackHost = h('div', 'toast-stack')
  stackHost.setAttribute('aria-label', t('workbench.notifications'))
  document.body.append(stackHost)
  return stackHost
}

function formatAge(ts: number): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diff < 15) return t('common.justNow')
  if (diff < 60) return t('common.secondsAgo', { count: diff })
  const mins = Math.floor(diff / 60)
  if (mins < 60) return t('common.minutesAgo', { count: mins })
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return t('common.hoursAgo', { count: hrs })
  return t('common.daysAgo', { count: Math.floor(hrs / 24) })
}

function unreadCount(): number {
  let n = 0
  for (const r of history) if (!r.read) n++
  return n
}

function highestUnreadSeverity(): ToastKind | null {
  let best: ToastKind | null = null
  for (const r of history) {
    if (r.read) continue
    if (r.kind === 'error') return 'error'
    if (r.kind === 'warn') best = 'warn'
    else if (!best) best = r.kind
  }
  return best
}

function syncTriggerBadge(): void {
  if (!triggerBtn) {
    const found = document.getElementById('notifications-toggle') as HTMLButtonElement | null
    if (found) bindNotificationTrigger(found)
  }
  if (!triggerBtn) return

  const unread = unreadCount()
  const sev = highestUnreadSeverity()
  triggerBtn.classList.toggle('has-unread', unread > 0)
  triggerBtn.classList.toggle('sev-error', sev === 'error')
  triggerBtn.classList.toggle('sev-warn', sev === 'warn')
  triggerBtn.setAttribute('aria-expanded', String(centerOpen))

  const label =
    unread > 0
      ? t('workbench.notificationsUnread', { count: unread })
      : history.length > 0
        ? t('workbench.notificationsCount', { count: history.length })
        : t('workbench.notifications')
  triggerBtn.title = label
  triggerBtn.setAttribute('aria-label', label)

  if (badgeEl) {
    if (unread > 0) {
      badgeEl.textContent = unread > 99 ? '99+' : String(unread)
      badgeEl.hidden = false
    } else {
      badgeEl.textContent = ''
      badgeEl.hidden = true
    }
  }
}

function bindNotificationTrigger(btn: HTMLButtonElement): void {
  if (centerBound && triggerBtn === btn) return
  triggerBtn = btn
  centerBound = true

  let ic = btn.querySelector('.notif-trigger-ic')
  if (!ic) {
    ic = svgIcon('notifications', 'ic notif-trigger-ic')
    btn.prepend(ic)
  }
  badgeEl = btn.querySelector('#notifications-badge') as HTMLElement | null
  if (!badgeEl) {
    badgeEl = h('span', 'notif-badge')
    badgeEl.id = 'notifications-badge'
    badgeEl.hidden = true
    btn.append(badgeEl)
  }

  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    toggleNotificationCenter()
  })
  syncTriggerBadge()
}

export function initNotificationCenter(btn?: HTMLButtonElement | null): void {
  const el = btn ?? (document.getElementById('notifications-toggle') as HTMLButtonElement | null)
  if (el) bindNotificationTrigger(el)
}

function closeNotificationCenter(): void {
  if (!centerOpen) return
  centerOpen = false
  if (centerPopover) {
    centerPopover.classList.remove('open')
    const el = centerPopover
    window.setTimeout(() => {
      if (!centerOpen) el.remove()
    }, 170)
    centerPopover = null
  }
  window.removeEventListener('pointerdown', onOutsidePointerDown, true)
  window.removeEventListener('keydown', onCenterKeyDown, true)
  syncTriggerBadge()
}

function onOutsidePointerDown(e: PointerEvent): void {
  const target = e.target as Node | null
  if (!target) return
  if (centerPopover?.contains(target) || triggerBtn?.contains(target)) return
  closeNotificationCenter()
}

function onCenterKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    closeNotificationCenter()
    triggerBtn?.focus({ preventScroll: true })
  }
}

function renderNotificationCenter(): void {
  if (!centerPopover) return

  const head = h('div', 'nc-head')
  const titleWrap = h('div', 'nc-title-wrap')
  titleWrap.append(h('span', 'nc-title', t('workbench.notifications')))
  if (history.length > 0) {
    titleWrap.append(h('span', 'nc-count-pill', String(history.length)))
  }

  const headActions = h('div', 'nc-head-actions')
  if (unreadCount() > 0) {
    const readBtn = h('button', 'nc-text-btn', t('workbench.markRead'))
    readBtn.type = 'button'
    readBtn.addEventListener('click', () => {
      for (const r of history) r.read = true
      syncTriggerBadge()
      renderNotificationCenter()
    })
    headActions.append(readBtn)
  }
  if (history.length > 0) {
    const clearBtn = h('button', 'nc-text-btn', t('common.clearAll'))
    clearBtn.type = 'button'
    clearBtn.addEventListener('click', () => {
      clearNotificationHistory()
    })
    headActions.append(clearBtn)
  }
  head.append(titleWrap, headActions)

  const distinctKinds = new Set(history.map((r) => r.kind))
  let filterBar: HTMLDivElement | null = null
  if (distinctKinds.size > 1) {
    filterBar = h('div', 'nc-filters')
    const defs: { id: 'all' | ToastKind; label: string }[] = [
      { id: 'all', label: t('common.all') },
      ...(distinctKinds.has('error') ? [{ id: 'error' as const, label: t('common.errors') }] : []),
      ...(distinctKinds.has('warn') ? [{ id: 'warn' as const, label: t('common.warnings') }] : []),
      ...(distinctKinds.has('info') || distinctKinds.has('success') ? [{ id: 'info' as const, label: t('common.info') }] : [])
    ]
    for (const f of defs) {
      const chip = h('button', `nc-filter-chip${activeFilter === f.id ? ' is-active' : ''}`, f.label)
      chip.type = 'button'
      chip.setAttribute('aria-pressed', String(activeFilter === f.id))
      chip.addEventListener('click', () => {
        activeFilter = f.id
        renderNotificationCenter()
      })
      filterBar.append(chip)
    }
  } else {
    activeFilter = 'all'
  }

  const list = h('div', 'nc-list')
  const visible =
    activeFilter === 'all'
      ? history
      : activeFilter === 'info'
        ? history.filter((r) => r.kind === 'info' || r.kind === 'success')
        : history.filter((r) => r.kind === activeFilter)

  if (visible.length === 0) {
    const empty = h('div', 'nc-empty')
    empty.append(svgIcon('notificationsOff', 'ic nc-empty-ic'), h('div', 'nc-empty-text', t('workbench.noNotifications')))
    list.append(empty)
  } else {
    for (const rec of visible) {
      const item = h('div', `nc-item nc-kind-${rec.kind}${rec.read ? '' : ' is-unread'}`)
      const icPill = h('span', 'nc-ic-pill')
      icPill.append(svgIcon(ICONS[rec.kind], 'ic'))

      const body = h('div', 'nc-item-body')
      const top = h('div', 'nc-item-top')
      top.append(h('span', 'nc-item-msg', rec.message))
      if (rec.count > 1) {
        top.append(h('span', 'nc-repeat-pill', `×${rec.count}`))
      }
      body.append(top)

      if (rec.detail) {
        body.append(h('div', 'nc-item-detail', rec.detail))
      }

      const foot = h('div', 'nc-item-foot')
      foot.append(h('span', 'nc-item-time', formatAge(rec.timestamp)))
      if (rec.action) {
        const actBtn = h('button', 'nc-item-act', rec.action.label)
        actBtn.type = 'button'
        actBtn.addEventListener('click', () => {
          rec.read = true
          rec.action?.run()
          closeNotificationCenter()
        })
        foot.append(actBtn)
      }
      body.append(foot)

      const delBtn = h('button', 'icon-btn nc-item-close')
      delBtn.type = 'button'
      delBtn.title = t('common.dismiss')
      delBtn.setAttribute('aria-label', t('common.dismiss'))
      delBtn.append(svgIcon('close', 'ic'))
      delBtn.addEventListener('click', () => {
        const idx = history.indexOf(rec)
        if (idx >= 0) history.splice(idx, 1)
        syncTriggerBadge()
        renderNotificationCenter()
      })

      item.append(icPill, body, delBtn)
      list.append(item)
    }
  }

  centerPopover.replaceChildren(head, ...(filterBar ? [filterBar] : []), list)
}

export function toggleNotificationCenter(): void {
  if (centerOpen) {
    closeNotificationCenter()
    return
  }
  centerOpen = true

  // Mark items read after opening so badge clears cleanly when inspected
  for (const r of history) r.read = true
  syncTriggerBadge()

  const pop = h('div', 'notif-center')
  pop.setAttribute('role', 'dialog')
  pop.setAttribute('aria-label', t('workbench.notificationCenter'))
  pop.dataset.ownKeys = ''
  centerPopover = pop
  renderNotificationCenter()
  document.body.append(pop)

  if (triggerBtn) {
    const rect = triggerBtn.getBoundingClientRect()
    const rightOffset = Math.max(12, Math.round(window.innerWidth - rect.right))
    pop.style.right = `${rightOffset}px`
    pop.style.top = `${Math.round(rect.bottom + 8)}px`
  }

  requestAnimationFrame(() => pop.classList.add('open'))
  window.addEventListener('pointerdown', onOutsidePointerDown, true)
  window.addEventListener('keydown', onCenterKeyDown, true)
}

export function getNotificationHistory(): readonly NotificationRecord[] {
  return history
}

export function clearNotificationHistory(): void {
  history.length = 0
  activeFilter = 'all'
  syncTriggerBadge()
  if (centerOpen) renderNotificationCenter()
}

function recordNotification(
  key: string,
  message: string,
  kind: ToastKind,
  opts?: ToastOptions
): void {
  const existing = history.find((r) => r.key === key)
  if (existing) {
    existing.count++
    existing.timestamp = Date.now()
    existing.read = centerOpen
    if (opts?.action) existing.action = opts.action
    const idx = history.indexOf(existing)
    if (idx > 0) {
      history.splice(idx, 1)
      history.unshift(existing)
    }
  } else {
    history.unshift({
      id: nextRecordId++,
      key,
      message,
      detail: opts?.detail,
      kind,
      timestamp: Date.now(),
      count: 1,
      read: centerOpen,
      action: opts?.action
    })
    if (history.length > MAX_HISTORY) history.length = MAX_HISTORY
  }
  syncTriggerBadge()
  if (centerOpen) renderNotificationCenter()
}

export function showToast(
  message: string,
  kind: ToastKind = 'info',
  opts?: ToastOptions
): void {
  // Suppress noisy repeated OS protected-junction permission errors gracefully.
  if (kind === 'error' && isSuppressedJunctionNoise(message, opts?.detail)) {
    const now = Date.now()
    const last = suppressedKeys.get('junction-noise') ?? 0
    if (now - last < 30_000) return
    suppressedKeys.set('junction-noise', now)
    // Record silently in Notification Center without flashing a red error banner
    recordNotification('junction-noise', t('workbench.skippedProtectedFolder'), 'info', {
      detail: opts?.detail
    })
    return
  }

  const stack = ensureStackHost()
  const ms = opts?.durationMs ?? (kind === 'error' ? 6200 : kind === 'warn' ? 4600 : 3400)
  const isCompact =
    opts?.silent === true ||
    ((kind === 'info' || kind === 'success') && !opts?.detail && !opts?.action && ms <= 2800)

  const key = `${kind}\0${message}\0${opts?.detail ?? ''}\0${opts?.action?.label ?? ''}`

  if (!isCompact) {
    recordNotification(key, message, kind, opts)
  }

  // Deduplicate identical active toasts by refreshing timer & bumping repeat counter.
  const existing = activeToasts.find((t) => !t.dismissed && t.key === key)
  if (existing) {
    existing.count++
    if (opts?.action) existing.actionRun = opts.action.run
    if (existing.countEl) {
      existing.countEl.textContent = `×${existing.count}`
      existing.countEl.hidden = false
    }
    existing.resetTimer(ms)
    existing.el.classList.remove('toast-bump')
    void existing.el.offsetWidth
    existing.el.classList.add('toast-bump')
    return
  }

  // Cap visible stack to MAX_VISIBLE_TOASTS by dismissing oldest idle toast first.
  while (activeToasts.length >= MAX_VISIBLE_TOASTS) {
    const victim = activeToasts.find((t) => !t.hovered && !t.focused) ?? activeToasts[0]
    if (!victim) break
    victim.dismiss()
  }

  const el = h('div', `toast toast-${kind}${isCompact ? ' toast-compact' : ''}`)
  if (kind === 'error') {
    el.setAttribute('role', 'alert')
    el.setAttribute('aria-live', 'assertive')
  } else {
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
  }
  el.setAttribute('aria-atomic', 'true')
  el.style.setProperty('--toast-ms', `${ms}ms`)

  const icWrap = h('span', 'toast-ic-pill')
  icWrap.append(svgIcon(ICONS[kind], 'toast-ic'))

  const body = h('div', 'toast-body')
  const headRow = h('div', 'toast-head-row')
  headRow.append(h('div', 'toast-msg', message))
  const countEl = h('span', 'toast-repeat-pill')
  countEl.hidden = true
  headRow.append(countEl)
  body.append(headRow)

  if (opts?.detail) {
    body.append(h('div', 'toast-detail', opts.detail))
  }

  el.append(icWrap, body)

  let timer: number | undefined
  let remainingMs = ms
  let startedAt = 0

  const progressBar = h('div', 'toast-progress')

  const restartProgressBar = (durationMs: number): void => {
    progressBar.style.animation = 'none'
    void progressBar.offsetWidth
    progressBar.style.setProperty('--toast-ms', `${durationMs}ms`)
    progressBar.style.animation = ''
  }

  const record: ActiveToast = {
    key,
    el,
    countEl,
    count: 1,
    hovered: false,
    focused: false,
    dismissed: false,
    actionRun: opts?.action?.run,
    resetTimer: (nextMs: number) => {
      remainingMs = nextMs
      clearTimer()
      restartProgressBar(nextMs)
      if (!record.hovered && !record.focused) schedule(remainingMs)
    },
    dismiss: () => dismiss()
  }

  const clearTimer = (): void => {
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timer = undefined
    }
  }

  const schedule = (delay: number): void => {
    if (delay <= 0 || record.dismissed) return
    clearTimer()
    startedAt = Date.now()
    timer = window.setTimeout(dismiss, delay)
  }

  const pause = (): void => {
    el.classList.add('is-paused')
    if (timer !== undefined) {
      remainingMs = Math.max(1200, remainingMs - (Date.now() - startedAt))
      clearTimer()
    }
  }

  const resumeIfIdle = (): void => {
    if (!record.hovered && !record.focused && !record.dismissed && remainingMs > 0) {
      el.classList.remove('is-paused')
      schedule(remainingMs)
    }
  }

  const dismiss = (): void => {
    if (record.dismissed) return
    record.dismissed = true
    clearTimer()
    const idx = activeToasts.indexOf(record)
    if (idx >= 0) activeToasts.splice(idx, 1)
    el.classList.add('leaving')
    window.setTimeout(() => el.remove(), 220)
  }

  if (opts?.action) {
    const btn = h('button', 'toast-act', opts.action.label)
    btn.type = 'button'
    btn.addEventListener('click', () => {
      record.actionRun?.()
      dismiss()
    })
    el.append(btn)
  }

  const close = h('button', 'toast-close')
  close.type = 'button'
  close.setAttribute('aria-label', t('common.dismiss'))
  close.append(svgIcon('close', 'ic'))
  close.addEventListener('click', dismiss)
  el.append(close)

  if (!isCompact) {
    el.append(progressBar)
  }

  el.addEventListener('mouseenter', () => {
    record.hovered = true
    pause()
  })
  el.addEventListener('mouseleave', () => {
    record.hovered = false
    resumeIfIdle()
  })
  el.addEventListener('focusin', () => {
    record.focused = true
    pause()
  })
  el.addEventListener('focusout', (ev) => {
    const next = ev.relatedTarget as Node | null
    if (next && el.contains(next)) return
    record.focused = false
    resumeIfIdle()
  })

  activeToasts.push(record)
  stack.append(el)
  requestAnimationFrame(() => el.classList.add('show'))
  schedule(ms)
}

// Auto-bind to titlebar notification trigger once DOM is loaded
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initNotificationCenter(), { once: true })
  } else {
    queueMicrotask(() => initNotificationCenter())
  }
}

onUiLocaleChange(() => {
  stackHost?.setAttribute('aria-label', t('workbench.notifications'))
  syncTriggerBadge()
  if (centerOpen && centerPopover) {
    centerPopover.setAttribute('aria-label', t('workbench.notificationCenter'))
    renderNotificationCenter()
  }
  const dismissLabel = t('common.dismiss')
  for (const active of activeToasts) {
    active.el.querySelector<HTMLButtonElement>('.toast-close')?.setAttribute('aria-label', dismissLabel)
  }
})
