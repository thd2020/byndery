// Lightweight non-blocking toast notifications for user feedback.

import { h } from './bridge'
import { svgIcon, type IconName } from './icons'

export type ToastKind = 'info' | 'success' | 'warn' | 'error'

let host: HTMLElement | null = null

function ensureHost(): HTMLElement {
  if (host && document.body.contains(host)) return host
  host = h('div', 'toast-stack')
  host.setAttribute('role', 'status')
  host.setAttribute('aria-live', 'polite')
  document.body.append(host)
  return host
}

const ICONS: Record<ToastKind, IconName> = {
  info: 'callout',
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
  const el = h('div', `toast toast-${kind}`)
  const ic = svgIcon(ICONS[kind], 'toast-ic')
  const body = h('div', 'toast-body')
  body.append(h('div', 'toast-msg', message))
  if (opts?.detail) body.append(h('div', 'toast-detail', opts.detail))
  el.append(ic, body)

  if (opts?.action) {
    const btn = h('button', 'toast-act', opts.action.label)
    btn.type = 'button'
    btn.addEventListener('click', () => {
      opts.action?.run()
      dismiss()
    })
    el.append(btn)
  }

  const close = h('button', 'toast-close')
  close.type = 'button'
  close.setAttribute('aria-label', 'Dismiss')
  close.append(svgIcon('close'))
  el.append(close)

  let timer: number | undefined
  const dismiss = () => {
    if (timer) window.clearTimeout(timer)
    el.classList.add('leaving')
    window.setTimeout(() => el.remove(), 180)
  }
  close.addEventListener('click', dismiss)

  stack.append(el)
  requestAnimationFrame(() => el.classList.add('show'))
  const ms = opts?.durationMs ?? (kind === 'error' ? 6000 : 3600)
  if (ms > 0) timer = window.setTimeout(dismiss, ms)
}
