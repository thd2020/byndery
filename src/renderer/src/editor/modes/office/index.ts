// Public entry point for Byndery's thin core Office Modes (routing to Optional
// Extension Packs via loopback iframe + BynderyOfficeBridge) and Google Cloud
// Shortcut Viewer.

import type { EditorModeInstance, ModeHostContext } from '../../modes.ts'
import {
  CLOUD_SHORTCUT_EXTENSIONS,
  cloudShortcutMode,
  createCloudShortcutMode,
  parseCloudShortcut,
  type CloudShortcutExt,
  type CloudShortcutServiceInfo,
  type ParsedCloudShortcut
} from './cloud-shortcut.ts'
import {
  OFFICE_PACK_META,
  ONLYOFFICE_SUITE_META,
  createOfficeMode,
  getOfficePackMeta,
  legacyDocToHtml,
  rtfToSimpleHtml
} from './office-frame.ts'

export function createOfficeWorkbookMode(ctx: ModeHostContext): EditorModeInstance {
  return createOfficeMode('workbook', ctx)
}

export function createOfficeDocumentMode(ctx: ModeHostContext): EditorModeInstance {
  return createOfficeMode('document', ctx)
}

export function createOfficePresentationMode(ctx: ModeHostContext): EditorModeInstance {
  return createOfficeMode('presentation', ctx)
}

export {
  CLOUD_SHORTCUT_EXTENSIONS,
  OFFICE_PACK_META,
  ONLYOFFICE_SUITE_META,
  cloudShortcutMode,
  createCloudShortcutMode,
  getOfficePackMeta,
  legacyDocToHtml,
  parseCloudShortcut,
  rtfToSimpleHtml,
  type CloudShortcutExt,
  type CloudShortcutServiceInfo,
  type ParsedCloudShortcut
}
