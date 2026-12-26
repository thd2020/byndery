// Modern themed custom context menu for byndery.
// Replaces native OS popups with an accessible, keyboard-navigable, submenu-capable
// surface matching byndery's refined editorial/craft design system.

import type { MenuAnchor, MenuItem } from '../../shared/api'
import { api, h } from './bridge'
import { hasIcon, shellIconFor, svgIcon, type IconName } from './icons'
import { formatKey } from './keymap'

export type { MenuAnchor }
export type RichMenuItem = MenuItem

interface MenuEntry {
  item: RichMenuItem
  el: HTMLButtonElement
  disabled: boolean
  hasSubmenu: boolean
  labelLower: string
}

interface MenuPanel {
  el: HTMLDivElement
  entries: MenuEntry[]
  activeIdx: number
  parentEntry: MenuEntry | null
  openSubmenuFor: MenuEntry | null
  depth: number
}

const VIEWPORT_PAD = 8
const SUBMENU_OPEN_DELAY_MS = 85
const SUBMENU_CLOSE_DELAY_MS = 120
const TYPEAHEAD_RESET_MS = 600

const ICON_ALIASES: Record<string, IconName> = {
  'external-link': 'externalLink',
  'folder-open': 'folderOpen',
  'folder-plus': 'folderPlus',
  'folder-up': 'folderUp',
  'file-plus': 'filePlus',
  'rotate-ccw': 'rotateCcw',
  'alert-triangle': 'warning',
  'chevron-right': 'chevronRight',
  'chevron-down': 'chevronDown',
  'chevron-up': 'chevronUp',
  'arrow-up': 'arrowUp',
  'arrow-down': 'chevronDown',
  'arrow-left': 'arrowLeft',
  'arrow-right': 'arrowRight',
  'arrow-up-right': 'arrowUpRight',
  'git-branch': 'gitBranch',
  'split-h': 'splitH',
  'split-v': 'splitV',
  'window-new': 'windowNew',
  cut: 'scissors',
  paste: 'clipboard',
  rename: 'edit',
  delete: 'trash',
  admin: 'shield'
}

// Track the last pointer position globally so any `api.menu(items)` without
// an explicit anchor opens directly under the cursor.
let lastPointer = { x: 24, y: 24 }

if (typeof window !== 'undefined') {
  const recordPointer = (e: MouseEvent): void => {
    if (e.clientX === 0 && e.clientY === 0 && e.type === 'contextmenu') {
      // Keyboard-invoked context menu (Shift+F10 / Menu key): anchor near focused element.
      const active = document.activeElement as HTMLElement | null
      if (active && active !== document.body) {
        const r = active.getBoundingClientRect()
        if (r.width > 0 || r.height > 0) {
          lastPointer = {
            x: Math.round(Math.min(r.left + 24, r.right)),
            y: Math.round(r.top + Math.min(r.height, 28))
          }
          return
        }
      }
      return
    }
    if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      lastPointer = { x: e.clientX, y: e.clientY }
    }
  }
  window.addEventListener('contextmenu', recordPointer, true)
  window.addEventListener('mousedown', recordPointer, true)
  window.addEventListener('pointerdown', recordPointer, true)
}

export function anchorFromElement(
  el: HTMLElement,
  opts: { preferAbove?: boolean; align?: 'left' | 'right' } = {}
): MenuAnchor {
  const rect = el.getBoundingClientRect()
  const preferAbove = !!opts.preferAbove
  const align = opts.align ?? 'left'
  return {
    x: align === 'right' ? rect.right : rect.left,
    y: preferAbove ? rect.top - 4 : rect.bottom + 4,
    rect,
    preferAbove,
    align
  }
}

function resolveMenuIcon(name?: string): IconName | null {
  if (!name) return null
  const trimmed = name.trim()
  if (!trimmed) return null
  if (hasIcon(trimmed)) return trimmed
  const lower = trimmed.toLowerCase()
  if (ICON_ALIASES[lower]) return ICON_ALIASES[lower]
  if (lower.startsWith('shell:')) return shellIconFor(lower.slice(6))
  return null
}

function formatAccelerator(accel: string): string {
  const normalized = accel
    .replace(/\bCmdOrCtrl\b/gi, 'Mod')
    .replace(/\bCommandOrControl\b/gi, 'Mod')
    .trim()
  return formatKey(normalized) || accel
}

function sanitizeItems(raw: RichMenuItem[]): RichMenuItem[] {
  const out: RichMenuItem[] = []
  for (const item of raw) {
    if (item.separator) {
      if (out.length === 0 || out[out.length - 1].separator) continue
      out.push(item)
      continue
    }
    if (!item.label && !item.header) continue
    out.push(item)
  }
  while (out.length > 0 && out[out.length - 1].separator) out.pop()
  return out
}

interface ActiveMenuSession {
  close: (result: string | null, restoreFocus?: boolean) => void
}

export interface MenuClickModifiers {
  shift: boolean
  ctrl: boolean
  alt: boolean
  meta: boolean
}

let activeSession: ActiveMenuSession | null = null
let lastModifiers: MenuClickModifiers = { shift: false, ctrl: false, alt: false, meta: false }

export function lastMenuClickModifiers(): MenuClickModifiers {
  return { ...lastModifiers }
}

export function closeActiveContextMenu(): void {
  activeSession?.close(null, false)
}

/**
 * Displays a modern themed custom context menu and resolves with the selected
 * item's `id`, or `null` if dismissed.
 */
export function showContextMenu(
  rawItems: RichMenuItem[],
  anchor?: { x: number; y: number } & Partial<MenuAnchor>
): Promise<string | null> {
  activeSession?.close(null, false)
  lastModifiers = { shift: false, ctrl: false, alt: false, meta: false }

  const items = sanitizeItems(rawItems)
  if (!items.length) return Promise.resolve(null)

  return new Promise<string | null>((resolve) => {
    const restoreFocusEl = document.activeElement as HTMLElement | null
    const panels: MenuPanel[] = []
    let closed = false
    let hoverOpenTimer = 0
    let hoverCloseTimer = 0
    let typeBuffer = ''
    let typeTimer = 0

    const clearHoverTimers = (): void => {
      if (hoverOpenTimer) {
        window.clearTimeout(hoverOpenTimer)
        hoverOpenTimer = 0
      }
      if (hoverCloseTimer) {
        window.clearTimeout(hoverCloseTimer)
        hoverCloseTimer = 0
      }
    }

    const cleanup = (): void => {
      clearHoverTimers()
      if (typeTimer) {
        window.clearTimeout(typeTimer)
        typeTimer = 0
      }
      window.removeEventListener('pointerdown', onOutsidePointerDown, true)
      window.removeEventListener('mousedown', onOutsideMouseDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onWindowDismiss)
      window.removeEventListener('resize', onWindowDismiss)
      window.removeEventListener('scroll', onScroll, true)
      for (const p of panels) p.el.remove()
      panels.length = 0
    }

    const finish = (result: string | null, restoreFocus = false): void => {
      if (closed) return
      closed = true
      if (activeSession?.close === finish) activeSession = null
      cleanup()
      if (restoreFocus && restoreFocusEl && document.contains(restoreFocusEl)) {
        restoreFocusEl.focus({ preventScroll: true })
      }
      resolve(result)
    }

    activeSession = { close: finish }

    const isInsideAnyPanel = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false
      return panels.some((p) => p.el.contains(target))
    }

    const swallowNextClick = (): void => {
      const stopper = (ev: MouseEvent): void => {
        ev.preventDefault()
        ev.stopPropagation()
      }
      window.addEventListener('click', stopper, { capture: true, once: true })
      window.setTimeout(() => window.removeEventListener('click', stopper, true), 350)
    }

    const onOutsidePointerDown = (e: PointerEvent): void => {
      if (isInsideAnyPanel(e.target)) return
      if (e.button === 0) {
        e.preventDefault()
        e.stopPropagation()
        swallowNextClick()
      }
      finish(null, false)
    }

    const onOutsideMouseDown = (e: MouseEvent): void => {
      if (isInsideAnyPanel(e.target)) return
      if (e.button === 0) {
        e.preventDefault()
        e.stopPropagation()
        swallowNextClick()
      }
      finish(null, false)
    }

    const onWindowDismiss = (): void => finish(null, false)

    const onScroll = (e: Event): void => {
      if (isInsideAnyPanel(e.target)) return
      finish(null, false)
    }

    const closePanelsFrom = (depth: number): void => {
      while (panels.length > depth) {
        const popped = panels.pop()!
        if (popped.parentEntry) {
          popped.parentEntry.el.setAttribute('aria-expanded', 'false')
          popped.parentEntry.el.classList.remove('submenu-open')
        }
        popped.el.remove()
      }
      const top = panels[panels.length - 1]
      if (top) top.openSubmenuFor = null
    }

    const setActiveEntry = (panel: MenuPanel, idx: number, focus = false): void => {
      for (let i = 0; i < panel.entries.length; i++) {
        const isAct = i === idx
        panel.entries[i].el.classList.toggle('active', isAct)
        panel.entries[i].el.tabIndex = isAct ? 0 : -1
      }
      panel.activeIdx = idx
      if (idx >= 0 && panel.entries[idx]) {
        const btn = panel.entries[idx].el
        if (focus) btn.focus({ preventScroll: true })
        btn.scrollIntoView({ block: 'nearest' })
      }
    }

    const firstEnabledIndex = (panel: MenuPanel): number =>
      panel.entries.findIndex((entry) => !entry.disabled)

    const lastEnabledIndex = (panel: MenuPanel): number => {
      for (let i = panel.entries.length - 1; i >= 0; i--) {
        if (!panel.entries[i].disabled) return i
      }
      return -1
    }

    const nextEnabledIndex = (panel: MenuPanel, from: number, dir: 1 | -1): number => {
      const n = panel.entries.length
      if (!n) return -1
      let idx = from < 0 ? (dir === 1 ? -1 : 0) : from
      for (let step = 0; step < n; step++) {
        idx = (idx + dir + n) % n
        if (!panel.entries[idx].disabled) return idx
      }
      return -1
    }

    const positionRootPanel = (panelEl: HTMLDivElement, rawAnchor?: Partial<MenuAnchor>): void => {
      const vw = window.innerWidth
      const vh = window.innerHeight
      const w = panelEl.offsetWidth
      const hgt = panelEl.offsetHeight

      let x = rawAnchor?.x ?? lastPointer.x
      let y = rawAnchor?.y ?? lastPointer.y
      let flippedX = false
      let flippedY = false

      if (rawAnchor?.rect) {
        const rect = rawAnchor.rect
        if (rawAnchor.align === 'right') {
          x = rect.right - w
          if (x < VIEWPORT_PAD) x = rect.left
          else flippedX = true
        } else {
          x = rect.left
          if (x + w > vw - VIEWPORT_PAD) {
            x = Math.max(VIEWPORT_PAD, rect.right - w)
            flippedX = true
          }
        }
        if (rawAnchor.preferAbove) {
          y = rect.top - hgt - 4
          flippedY = true
          if (y < VIEWPORT_PAD) {
            y = rect.bottom + 4
            flippedY = false
          }
        } else {
          y = rect.bottom + 4
          if (y + hgt > vh - VIEWPORT_PAD && rect.top - hgt - 4 >= VIEWPORT_PAD) {
            y = rect.top - hgt - 4
            flippedY = true
          }
        }
      } else {
        if (x + w > vw - VIEWPORT_PAD) {
          x = x - w
          flippedX = true
        }
        if (y + hgt > vh - VIEWPORT_PAD) {
          y = y - hgt
          flippedY = true
        }
      }

      const minTop = Math.max(VIEWPORT_PAD, (document.getElementById('titlebar')?.offsetHeight ?? 32) + 2)
      x = Math.max(VIEWPORT_PAD, Math.min(x, vw - w - VIEWPORT_PAD))
      y = Math.max(minTop, Math.min(y, vh - hgt - VIEWPORT_PAD))

      panelEl.style.left = `${Math.round(x)}px`
      panelEl.style.top = `${Math.round(y)}px`
      panelEl.style.transformOrigin = `${flippedY ? 'bottom' : 'top'} ${flippedX ? 'right' : 'left'}`
    }

    const positionSubmenuPanel = (panelEl: HTMLDivElement, parentBtn: HTMLButtonElement): void => {
      const vw = window.innerWidth
      const vh = window.innerHeight
      const pr = parentBtn.getBoundingClientRect()
      const w = panelEl.offsetWidth
      const hgt = panelEl.offsetHeight

      let x = pr.right - 3
      let flippedX = false
      if (x + w > vw - VIEWPORT_PAD) {
        x = pr.left - w + 3
        flippedX = true
      }
      x = Math.max(VIEWPORT_PAD, Math.min(x, vw - w - VIEWPORT_PAD))

      let y = pr.top - 5
      let flippedY = false
      if (y + hgt > vh - VIEWPORT_PAD) {
        y = Math.max(VIEWPORT_PAD, pr.bottom - hgt + 5)
        flippedY = true
      }
      y = Math.max(VIEWPORT_PAD, Math.min(y, vh - hgt - VIEWPORT_PAD))

      panelEl.style.left = `${Math.round(x)}px`
      panelEl.style.top = `${Math.round(y)}px`
      panelEl.style.transformOrigin = `${flippedY ? 'bottom' : 'top'} ${flippedX ? 'right' : 'left'}`
    }

    const openSubmenu = (parentPanel: MenuPanel, entry: MenuEntry, focusFirst: boolean): void => {
      clearHoverTimers()
      const subItems = entry.item.submenu ? sanitizeItems(entry.item.submenu) : []
      if (!subItems.length) return
      if (parentPanel.openSubmenuFor === entry && panels[parentPanel.depth + 1]) {
        const existing = panels[parentPanel.depth + 1]
        if (focusFirst) {
          const first = firstEnabledIndex(existing)
          if (first >= 0) setActiveEntry(existing, first, true)
        }
        return
      }

      closePanelsFrom(parentPanel.depth + 1)
      parentPanel.openSubmenuFor = entry
      entry.el.setAttribute('aria-expanded', 'true')
      entry.el.classList.add('submenu-open')

      const child = buildPanel(subItems, parentPanel.depth + 1, entry)
      panels.push(child)
      document.body.append(child.el)
      positionSubmenuPanel(child.el, entry.el)
      requestAnimationFrame(() => child.el.classList.add('open'))

      if (focusFirst) {
        const first = firstEnabledIndex(child)
        if (first >= 0) setActiveEntry(child, first, true)
        else child.el.focus({ preventScroll: true })
      }
    }

    const buildPanel = (
      panelItems: RichMenuItem[],
      depth: number,
      parentEntry: MenuEntry | null
    ): MenuPanel => {
      const el = h('div', 'ctx-menu')
      el.setAttribute('role', 'menu')
      el.tabIndex = -1
      el.dataset.ownKeys = ''
      el.style.zIndex = String(9800 + depth * 2)

      const hasIcons = panelItems.some(
        (it) => !it.separator && !it.header && (!!resolveMenuIcon(it.icon) || it.checked !== undefined)
      )
      if (hasIcons) el.classList.add('has-icons')

      const panel: MenuPanel = {
        el,
        entries: [],
        activeIdx: -1,
        parentEntry,
        openSubmenuFor: null,
        depth
      }

      el.addEventListener('pointerenter', () => {
        if (hoverCloseTimer) {
          window.clearTimeout(hoverCloseTimer)
          hoverCloseTimer = 0
        }
      })

      el.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        e.stopPropagation()
      })

      for (const item of panelItems) {
        if (item.separator) {
          const sep = h('div', 'ctx-sep')
          sep.setAttribute('role', 'separator')
          el.append(sep)
          continue
        }

        if (item.header) {
          const hdr = h('div', 'ctx-header', item.label ?? '')
          hdr.setAttribute('role', 'presentation')
          el.append(hdr)
          continue
        }

        const disabled = item.enabled === false
        const hasSubmenu = !!(item.submenu && sanitizeItems(item.submenu).length > 0)
        const btn = h('button', 'ctx-item')
        btn.type = 'button'
        btn.tabIndex = -1
        if (item.checked !== undefined) {
          btn.setAttribute('role', 'menuitemcheckbox')
          btn.setAttribute('aria-checked', String(!!item.checked))
        } else {
          btn.setAttribute('role', 'menuitem')
        }
        if (disabled) {
          btn.disabled = true
          btn.classList.add('disabled')
          btn.setAttribute('aria-disabled', 'true')
        }
        if (item.danger) btn.classList.add('danger')
        if (item.checked) btn.classList.add('checked')
        if (hasSubmenu) {
          btn.setAttribute('aria-haspopup', 'menu')
          btn.setAttribute('aria-expanded', 'false')
        }

        const iconName = resolveMenuIcon(item.icon)
        if (hasIcons) {
          const icSlot = h('span', 'ctx-ic-slot')
          if (item.checked && !iconName) {
            icSlot.append(svgIcon('check', 'ctx-ic ctx-check-ic'))
          } else if (iconName) {
            icSlot.append(svgIcon(iconName, 'ctx-ic'))
          }
          btn.append(icSlot)
        }

        const labelWrap = h('span', 'ctx-label-wrap')
        labelWrap.append(h('span', 'ctx-label', item.label ?? ''))
        if (item.hint) labelWrap.append(h('span', 'ctx-hint', item.hint))
        btn.append(labelWrap)

        if (item.checked && iconName && !hasSubmenu) {
          btn.append(svgIcon('check', 'ctx-check-end'))
        }

        if (hasSubmenu) {
          btn.append(svgIcon('chevronRight', 'ctx-sub-chev'))
        } else if (item.accel) {
          btn.append(h('kbd', 'ctx-accel', formatAccelerator(item.accel)))
        }

        const entryIdx = panel.entries.length
        const entry: MenuEntry = {
          item,
          el: btn,
          disabled,
          hasSubmenu,
          labelLower: (item.label ?? '').toLowerCase()
        }
        panel.entries.push(entry)

        btn.addEventListener('pointerenter', () => {
          if (disabled) return
          setActiveEntry(panel, entryIdx, false)
          if (hasSubmenu) {
            if (hoverCloseTimer) {
              window.clearTimeout(hoverCloseTimer)
              hoverCloseTimer = 0
            }
            if (panel.openSubmenuFor !== entry) {
              if (hoverOpenTimer) window.clearTimeout(hoverOpenTimer)
              hoverOpenTimer = window.setTimeout(() => {
                hoverOpenTimer = 0
                openSubmenu(panel, entry, false)
              }, SUBMENU_OPEN_DELAY_MS)
            }
          } else {
            if (hoverOpenTimer) {
              window.clearTimeout(hoverOpenTimer)
              hoverOpenTimer = 0
            }
            if (panel.openSubmenuFor) {
              if (hoverCloseTimer) window.clearTimeout(hoverCloseTimer)
              hoverCloseTimer = window.setTimeout(() => {
                hoverCloseTimer = 0
                closePanelsFrom(panel.depth + 1)
              }, SUBMENU_CLOSE_DELAY_MS)
            }
          }
        })

        btn.addEventListener('mousedown', (e) => {
          // Keep focus from bouncing before click fires.
          e.preventDefault()
        })

        btn.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          if (disabled) return
          if (hasSubmenu) {
            openSubmenu(panel, entry, true)
            return
          }
          lastModifiers = { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey }
          finish(item.id ?? null, false)
        })

        el.append(btn)
      }

      return panel
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (closed || !panels.length) return
      const top = panels[panels.length - 1]

      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (panels.length > 1) {
          const parentPanel = panels[panels.length - 2]
          const parentEntry = top.parentEntry
          closePanelsFrom(panels.length - 1)
          const idx = parentEntry ? parentPanel.entries.indexOf(parentEntry) : parentPanel.activeIdx
          if (idx >= 0) setActiveEntry(parentPanel, idx, true)
        } else {
          finish(null, true)
        }
        return
      }

      if (e.key === 'Tab') {
        e.preventDefault()
        e.stopPropagation()
        return
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopPropagation()
        const next = nextEnabledIndex(top, top.activeIdx, 1)
        if (next >= 0) setActiveEntry(top, next, true)
        return
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        const prev = nextEnabledIndex(top, top.activeIdx, -1)
        if (prev >= 0) setActiveEntry(top, prev, true)
        return
      }

      if (e.key === 'Home') {
        e.preventDefault()
        e.stopPropagation()
        const first = firstEnabledIndex(top)
        if (first >= 0) setActiveEntry(top, first, true)
        return
      }

      if (e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        const last = lastEnabledIndex(top)
        if (last >= 0) setActiveEntry(top, last, true)
        return
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault()
        e.stopPropagation()
        const cur = top.entries[top.activeIdx]
        if (cur && !cur.disabled && cur.hasSubmenu) {
          openSubmenu(top, cur, true)
        }
        return
      }

      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        e.stopPropagation()
        if (panels.length > 1) {
          const parentPanel = panels[panels.length - 2]
          const parentEntry = top.parentEntry
          closePanelsFrom(panels.length - 1)
          const idx = parentEntry ? parentPanel.entries.indexOf(parentEntry) : parentPanel.activeIdx
          if (idx >= 0) setActiveEntry(parentPanel, idx, true)
        }
        return
      }

      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        e.stopPropagation()
        const cur = top.entries[top.activeIdx]
        if (!cur || cur.disabled) return
        if (cur.hasSubmenu) {
          openSubmenu(top, cur, true)
          return
        }
        lastModifiers = { shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, meta: e.metaKey }
        finish(cur.item.id ?? null, false)
        return
      }

      // Single-character type-ahead search across enabled items.
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1 && /\S/.test(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        typeBuffer += e.key.toLowerCase()
        if (typeTimer) window.clearTimeout(typeTimer)
        typeTimer = window.setTimeout(() => {
          typeBuffer = ''
          typeTimer = 0
        }, TYPEAHEAD_RESET_MS)

        const n = top.entries.length
        const start = top.activeIdx >= 0 ? top.activeIdx : 0
        let found = -1
        // Prefer prefix match starting from current or next item.
        for (let offset = 0; offset < n; offset++) {
          const idx = (start + (typeBuffer.length === 1 ? offset + 1 : offset)) % n
          const cand = top.entries[idx]
          if (!cand.disabled && cand.labelLower.startsWith(typeBuffer)) {
            found = idx
            break
          }
        }
        if (found < 0) {
          for (let offset = 0; offset < n; offset++) {
            const idx = (start + offset) % n
            const cand = top.entries[idx]
            if (!cand.disabled && cand.labelLower.includes(typeBuffer)) {
              found = idx
              break
            }
          }
        }
        if (found >= 0) setActiveEntry(top, found, true)
      }
    }

    const rootPanel = buildPanel(items, 0, null)
    panels.push(rootPanel)
    document.body.append(rootPanel.el)
    positionRootPanel(rootPanel.el, anchor)
    rootPanel.el.focus({ preventScroll: true })
    requestAnimationFrame(() => rootPanel.el.classList.add('open'))

    window.addEventListener('pointerdown', onOutsidePointerDown, true)
    window.addEventListener('mousedown', onOutsideMouseDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onWindowDismiss)
    window.addEventListener('resize', onWindowDismiss)
    window.addEventListener('scroll', onScroll, true)
  })
}

/**
 * Convenience wrapper that invokes `api.menu` with rich items and optional anchor.
 */
export function popupMenu(items: RichMenuItem[], anchor?: MenuAnchor): Promise<string | null> {
  return api.menu(items, anchor)
}
