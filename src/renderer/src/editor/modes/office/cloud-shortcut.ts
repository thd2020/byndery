// Google Workspace Cloud Shortcut Viewer (`modeId: 'cloud-shortcut'`).
// Handles local Google Drive desktop shortcut files (.gdoc, .gsheet, .gslides,
// .gdraw, .gform, .gmap, .gsite, .gscript) read-only without pretending they
// contain offline document bytes.

import { t } from '../../../../../shared/i18n/index.ts'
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

function localizedServiceName(service: CloudShortcutServiceInfo): string {
  if (service.serviceName === 'Google Workspace Shortcut') {
    return t('modes.office.cloud.serviceFallback')
  }
  return service.serviceName
}

function localizedExportHint(ext: string): string {
  switch (ext) {
    case 'gdoc':
      return t('modes.office.cloud.hint.gdoc')
    case 'gsheet':
      return t('modes.office.cloud.hint.gsheet')
    case 'gslides':
      return t('modes.office.cloud.hint.gslides')
    case 'gdraw':
      return t('modes.office.cloud.hint.gdraw')
    case 'gform':
      return t('modes.office.cloud.hint.gform')
    case 'gmap':
      return t('modes.office.cloud.hint.gmap')
    case 'gsite':
      return t('modes.office.cloud.hint.gsite')
    case 'gscript':
      return t('modes.office.cloud.hint.gscript')
    default:
      return t('modes.office.cloud.hint.default')
  }
}

function localizedParseError(err: string): string {
  if (err === 'Shortcut file is empty.') {
    return t('modes.office.cloud.error.empty')
  }
  if (err === 'Expected a JSON object inside Google Workspace shortcut file.') {
    return t('modes.office.cloud.error.expectedJsonObject')
  }
  if (err === 'No valid https:// URL or doc_id found in shortcut.') {
    return t('modes.office.cloud.error.noValidUrlOrDocId')
  }
  if (err.startsWith('Invalid JSON: ')) {
    return t('modes.office.cloud.error.invalidJson', {
      error: err.slice('Invalid JSON: '.length)
    })
  }
  return err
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
    const svcName = localizedServiceName(info.service)

    const wrap = h('div', 'off-cloud-wrap')
    const card = h('div', 'off-cloud-card')
    card.style.setProperty('--cloud-accent', info.service.color)

    const head = h('div', 'off-cloud-head')
    const badge = h('span', 'off-cloud-badge')
    badge.append(svgIcon(info.service.icon, 'ic-xs'), h('span', '', svcName))
    head.append(badge, h('h2', 'off-cloud-title', info.title))

    const meta = h('div', 'off-cloud-meta')
    if (info.email) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', t('modes.office.cloud.account')), h('span', 'off-cloud-val', info.email))
      meta.append(row)
    }
    if (info.url) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', t('modes.office.cloud.url')), h('span', 'off-cloud-val off-cloud-url', info.url))
      meta.append(row)
    }
    if (info.docId) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', t('modes.office.cloud.docId')), h('span', 'off-cloud-val off-cloud-url', info.docId))
      meta.append(row)
    }
    if (info.resourceId) {
      const row = h('div', 'off-cloud-row')
      row.append(h('span', 'off-cloud-key', t('modes.office.cloud.resource')), h('span', 'off-cloud-val', info.resourceId))
      meta.append(row)
    }
    if (info.parseError) {
      const row = h('div', 'off-cloud-row')
      row.append(
        h('span', 'off-cloud-key', t('modes.office.cloud.notice')),
        h('span', 'off-cloud-val', localizedParseError(info.parseError))
      )
      meta.append(row)
    }

    const actions = h('div', 'off-cloud-actions')
    if (info.url) {
      const openBtn = h('button', 'off-btn off-btn-primary off-btn-lg')
      openBtn.type = 'button'
      openBtn.append(svgIcon('external', 'ic-xs'), h('span', '', t('modes.office.cloud.openInBrowser')))
      openBtn.addEventListener('click', () => ctx.openExternal(info.url!))

      const copyBtn = h('button', 'off-btn off-btn-lg')
      copyBtn.type = 'button'
      copyBtn.append(svgIcon('copy', 'ic-xs'), h('span', '', t('modes.office.cloud.copyLink')))
      copyBtn.addEventListener('click', () => {
        api.clipboard.write(info.url!)
        ctx.notify(t('modes.office.cloud.copiedWorkspaceLink'), 'success')
      })

      actions.append(openBtn, copyBtn)
    }

    const jsonBtn = h('button', 'off-btn off-btn-lg')
    jsonBtn.type = 'button'
    jsonBtn.append(
      svgIcon('code', 'ic-xs'),
      h('span', '', showRawJson ? t('modes.office.cloud.hideRawJson') : t('modes.office.cloud.viewRawJson'))
    )
    jsonBtn.addEventListener('click', () => {
      showRawJson = !showRawJson
      render()
    })
    actions.append(jsonBtn)

    const hint = h('div', 'off-cloud-hint', localizedExportHint(info.service.ext))

    card.append(head, meta, actions, hint)

    if (showRawJson) {
      card.append(h('pre', 'off-cloud-raw', info.rawJson))
    }

    wrap.append(card)
    rootEl.replaceChildren(wrap)

    if (slots) {
      slots.status.replaceChildren(
        h('span', 'ed-status-item ed-status-lang', svcName),
        h('span', 'ed-status-item', t('modes.office.cloud.statusReadOnly'))
      )
      slots.toolbar.replaceChildren()
      if (info.url) {
        const tbOpen = h('button', 'ed-tb-btn')
        tbOpen.type = 'button'
        tbOpen.title = t('modes.office.cloud.openInBrowser')
        tbOpen.append(svgIcon('external', 'ed-tb-ic'), h('span', '', t('common.open')))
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
      const svcName = localizedServiceName(info.service)
      const category = t('modes.office.cloud.category.editor')
      const cmds: ModeCommand[] = [
        {
          id: 'cloudShortcut.toggleJson',
          label: showRawJson
            ? t('modes.office.cloud.cmd.hideRawJson')
            : t('modes.office.cloud.cmd.viewRawJson'),
          category,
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
            label: t('modes.office.cloud.cmd.openInService', { service: svcName }),
            category,
            run: () => ctx.openExternal(info.url!)
          },
          {
            id: 'cloudShortcut.copyUrl',
            label: t('modes.office.cloud.cmd.copyUrl'),
            category,
            run: () => {
              api.clipboard.write(info.url!)
              ctx.notify(t('modes.office.cloud.copiedLink'), 'success')
            }
          }
        )
      }
      return cmds
    },
    configure(_settings: EditorSettings, _dark: boolean) {},
    refreshLocale() {
      render()
      ctx.onCommandsChange()
    },
    dispose() {
      this.unmount()
    }
  }
}

export const cloudShortcutMode: EditorModeContribution = {
  id: 'cloud-shortcut',
  label: 'Cloud Shortcut',
  getLabel: () => t('modes.office.cloud.modeLabel'),
  kind: 'text',
  priority: 120,
  matches: (_path, ext, doc) =>
    doc?.kind !== 'binary' &&
    /^(gdoc|gsheet|gslides|gdraw|gform|gmap|gsite|gscript)$/i.test(ext),
  load: async () => createCloudShortcutMode
}
