// Lightweight non-blocking toast notifications for user feedback.
// Supports deduplication, stack capping (max 4), hover/focus pause, and
// assertive ARIA alerts for error notifications.

import { h } from './bridge'
import { svgIcon, type IconName } from './icons'

export type ToastKind = 'info' | 'success' | 'warn' | 'error'

const MAX_TOASTS = 4

interface ActiveToast {
  key: string
  el: HTMLElement
  hovered: boolean
  focused: boolean
  dismissed: boolean
  actionRun?: () => void
  resetTimer: (ms: number) => void
  dismiss: () => void
}

let host: HTMLElement | null = null
const activeToasts: ActiveToast[] = []

function ensureHost(): HTMLElement {
  if (host && document.body.contains(host)) return host
  host = h('div', 'toast-stack')
  document.body.append(host)
  return host
}

const ICONS: Record<ToastKind, IconName> = {
  info: 'info',
  success: 'check',
  warn: 'warning',
  error: 'warning'
}

export function showToast(
  message: string,
  kind: ToastKind = 'info',
  opts?: { detail?: string; durationMs?: number; action?: { label: string; run: () => void } }
): void {
  const stack = ensureHost()
  const ms = opts?.durationMs ?? (kind === 'error' ? 6000 : 3600)
  const key = `${kind}\0${message}\0${opts?.detail ?? ''}\0${opts?.action?.label ?? ''}`

  // Deduplicate identical active toasts by refreshing timer in place.
  const existing = activeToasts.find((t) => !t.dismissed && t.key === key)
  if (existing) {
    if (opts?.action) existing.actionRun = opts.action.run
    existing.resetTimer(ms)
    existing.el.classList.remove('toast-bump')
    void existing.el.offsetWidth
    existing.el.classList.add('toast-bump')
    return
  }

  // Cap stack to MAX_TOASTS by dismissing oldest non-hovered toast first.
  while (activeToasts.length >= MAX_TOASTS) {
    const victim = activeToasts.find((t) => !t.hovered && !t.focused) ?? activeToasts[0]
    if (!victim) break
    victim.dismiss()
  }

  const el = h('div', `toast toast-${kind}`)
  if (kind === 'error') {
    el.setAttribute('role', 'alert')
    el.setAttribute('aria-live', 'assertive')
  } else {
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
  }
  el.setAttribute('aria-atomic', 'true')

  const ic = svgIcon(ICONS[kind], 'toast-ic')
  const body = h('div', 'toast-body')
  body.append(h('div', 'toast-msg', message))
  if (opts?.detail) body.append(h('div', 'toast-detail', opts.detail))
  el.append(ic, body)

  let timer: number | undefined
  let remainingMs = ms
  let startedAt = 0

  const record: ActiveToast = {
    key,
    el,
    hovered: false,
    focused: false,
    dismissed: false,
    actionRun: opts?.action?.run,
    resetTimer: (nextMs: number) => {
      remainingMs = nextMs
      clearTimer()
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
    if (timer !== undefined) {
      remainingMs = Math.max(1200, remainingMs - (Date.now() - startedAt))
      clearTimer()
    }
  }

  const resumeIfIdle = (): void => {
    if (!record.hovered && !record.focused && !record.dismissed && remainingMs > 0) {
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
    window.setTimeout(() => el.remove(), 180)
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
  close.setAttribute('aria-label', 'Dismiss')
  close.append(svgIcon('close'))
  close.addEventListener('click', dismiss)
  el.append(close)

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
