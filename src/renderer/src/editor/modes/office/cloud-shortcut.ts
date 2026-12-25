// Google Workspace Cloud Shortcut Viewer (`modeId: 'cloud-shortcut'`).
// Handles local Google Drive desktop shortcut files (.gdoc, .gsheet, .gslides,
// .gdraw, .gform, .gmap, .gsite, .gscript) read-only without pretending they
// contain offline document bytes.

import { basename } from '../../../../../shared/paths.ts'
import type { EditorSettings } from '../../../../../shared/settings.ts'
import { api, h } from '../../../bridge.ts'
import { svgIcon } from '../../../icons.ts'
import {
  extensionOf,
  type EditorModeContribution,
  type EditorModeInstance,
  type ModeChromeSlots,
  type ModeCommand,
  type ModeHostContext,
  type SelectionRangeInfo
} from '../../modes.ts'
import {
  CLOUD_SHORTCUT_EXTENSIONS,
  parseCloudShortcut,
  type CloudShortcutExt,
  type CloudShortcutServiceInfo,
  type ParsedCloudShortcut
} from './cloud-shortcut-parser.ts'
import './office.css'

export {
  CLOUD_SHORTCUT_EXTENSIONS,
  parseCloudShortcut,
  type CloudShortcutExt,
  type CloudShortcutServiceInfo,
  type ParsedCloudShortcut
}

export function createCloudShortcutMode(ctx: ModeHostContext): EditorModeInstance {
  let rawText = ctx.doc.text ?? ''
  let showRawJson = false
  let rootEl: HTMLDivElement | null = null
  let slots: ModeChromeSlots | null = null

  const fileName = () => ctx.doc.untitled || basename(ctx.doc.path) || 'shortcut'
  const fileExt = () => extensionOf(fileName())

  function currentParsed(): ParsedCloudShortcut {
    return parseCloudShortcut(rawText, fileExt(), fileName())
  }

  function render(): void {
    if (!rootEl) return
    const info = currentParsed()

    const wrap = h('div', 'off-cloud-wrap')
    const card = h('div', 'off-cloud-card')
    card.style.setProperty('--cloud-accent', info.service.color)

    const head = h('div', 'off-cloud-head')
    const badge = h('span', 'off-cloud-badge')
    badge.append(svgIcon(info.service.icon, 'ic-xs'), h('span', '', info.service.serviceName))
    head.append(badge, h('h2', 'off-cloud-title', info.title))

    const meta = h('div', 'off-cloud-meta')
    if (info.email) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', 'Account'), h('span', 'off-cloud-val', info.email))
      meta.append(row)
    }
    if (info.url) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', 'URL'), h('span', 'off-cloud-val off-cloud-url', info.url))
      meta.append(row)
    }
    if (info.docId) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', 'Doc ID'), h('span', 'off-cloud-val off-cloud-url', info.docId))
      meta.append(row)
    }
    if (info.resourceId) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', 'Resource'), h('span', 'off-cloud-val', info.resourceId))
      meta.append(row)
    }
    if (info.parseError) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', 'Notice'), h('span', 'off-cloud-val', info.parseError))
      meta.append(row)
    }

    const actions = h('div', 'off-cloud-actions')
    if (info.url) {
      const openBtn = h('button', 'off-btn off-btn-primary off-btn-lg')
      openBtn.type = 'button'
      openBtn.append(svgIcon('external', 'ic-xs'), h('span', '', 'Open in Browser'))
      openBtn.addEventListener('click', () => ctx.openExternal(info.url!))

      const copyBtn = h('button', 'off-btn off-btn-lg')
      copyBtn.type = 'button'
      copyBtn.append(svgIcon('copy', 'ic-xs'), h('span', '', 'Copy Link'))
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(info.url!)
        ctx.notify('Copied Google Workspace link to clipboard', 'success')
      })

      actions.append(openBtn, copyBtn)
    }

    const jsonBtn = h('button', 'off-btn off-btn-lg')
    jsonBtn.type = 'button'
    jsonBtn.append(svgIcon('code', 'ic-xs'), h('span', '', showRawJson ? 'Hide Raw JSON' : 'View Raw JSON'))
    jsonBtn.addEventListener('click', () => {
      showRawJson = !showRawJson
      render()
    })
    actions.append(jsonBtn)

    const hint = h('div', 'off-cloud-hint', info.service.exportHint)

    card.append(head, meta, actions, hint)

    if (showRawJson) {
      card.append(h('pre', 'off-cloud-raw', info.rawJson))
    }

    wrap.append(card)
    rootEl.replaceChildren(wrap)

    if (slots) {
      slots.status.replaceChildren(
        h('span', 'ed-status-item ed-status-lang', info.service.serviceName),
        h('span', 'ed-status-item', 'Cloud Shortcut · Read-Only')
      )
      slots.toolbar.replaceChildren()
      if (info.url) {
        const tbOpen = h('button', 'ed-tb-btn')
        tbOpen.type = 'button'
        tbOpen.title = 'Open in Browser'
        tbOpen.append(svgIcon('external', 'ed-tb-ic'), h('span', '', 'Open'))
        tbOpen.addEventListener('click', () => ctx.openExternal(info.url!))
        slots.toolbar.append(tbOpen)
      }
    }
  }

  return {
    modeId: 'cloud-shortcut',
    readOnly: true,
    mount(host, nextSlots) {
      slots = nextSlots
      nextSlots.rail.hidden = true
      nextSlots.rail.replaceChildren()
      rootEl = h('div', 'off-root')
      host.replaceChildren(rootEl)
      render()
    },
    unmount() {
      rootEl?.remove()
      rootEl = null
      if (slots) {
        slots.toolbar.replaceChildren()
        slots.status.replaceChildren()
        slots = null
      }
    },
    stashState() {
      return { showRawJson }
    },
    restoreState(state) {
      if (state && typeof state === 'object' && 'showRawJson' in state) {
        showRawJson = Boolean((state as { showRawJson?: boolean }).showRawJson)
      }
    },
    getText() {
      return rawText
    },
    applyExternalChange(text) {
      rawText = text
      render()
    },
    markSaved() {},
    focus() {
      rootEl?.focus()
    },
    goto() {},
    getSelectionRange(): SelectionRangeInfo | null {
      const info = currentParsed()
      return {
        startLine: 1,
        endLine: 1,
        startCol: 1,
        endCol: 1,
        text: info.url ?? rawText,
        isEmpty: !info.url
      }
    },
    getCommands(): ModeCommand[] {
      const info = currentParsed()
      const cmds: ModeCommand[] = [
        {
          id: 'cloudShortcut.toggleJson',
          label: showRawJson ? 'Cloud Shortcut: Hide Raw JSON' : 'Cloud Shortcut: View Raw JSON',
          category: 'Editor',
          run: () => {
            showRawJson = !showRawJson
            render()
          }
        }
      ]
      if (info.url) {
        cmds.unshift(
          {
            id: 'cloudShortcut.openBrowser',
            label: `Cloud Shortcut: Open in ${info.service.serviceName}`,
            category: 'Editor',
            run: () => ctx.openExternal(info.url!)
          },
          {
            id: 'cloudShortcut.copyUrl',
            label: 'Cloud Shortcut: Copy URL',
            category: 'Editor',
            run: () => {
              api.clipboard.write(info.url!)
              ctx.notify('Copied link to clipboard', 'success')
            }
          }
        )
      }
      return cmds
    },
    configure(_settings: EditorSettings, _dark: boolean) {},
    dispose() {
      this.unmount()
    }
  }
}

export const cloudShortcutMode: EditorModeContribution = {
  id: 'cloud-shortcut',
  label: 'Cloud Shortcut',
  kind: 'text',
  priority: 120,
  matches: (_path, ext, doc) =>
    doc?.kind !== 'binary' &&
    /^(gdoc|gsheet|gslides|gdraw|gform|gmap|gsite|gscript)$/i.test(ext),
  load: async () => createCloudShortcutMode
}
