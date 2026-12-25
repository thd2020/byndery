// Pure Google Workspace Cloud Shortcut JSON parser (zero DOM/CSS dependencies).
// Handles .gdoc, .gsheet, .gslides, .gdraw, .gform, .gmap, .gsite, .gscript.

export const CLOUD_SHORTCUT_EXTENSIONS = [
  'gdoc',
  'gsheet',
  'gslides',
  'gdraw',
  'gform',
  'gmap',
  'gsite',
  'gscript'
] as const

export type CloudShortcutExt = (typeof CLOUD_SHORTCUT_EXTENSIONS)[number]

export type CloudShortcutIconName =
  | 'fileDoc'
  | 'fileSheet'
  | 'fileSlide'
  | 'fileImage'
  | 'fileCode'
  | 'external'

export interface CloudShortcutServiceInfo {
  ext: string
  serviceName: string
  color: string
  icon: CloudShortcutIconName
  exportHint: string
  urlPrefix: string
}

const SERVICE_TABLE: Record<CloudShortcutExt, CloudShortcutServiceInfo> = {
  gdoc: {
    ext: 'gdoc',
    serviceName: 'Google Docs',
    color: '#2563EB',
    icon: 'fileDoc',
    exportHint: 'Download as .docx from Google Drive to edit locally with Byndery’s Umo Editor extension.',
    urlPrefix: 'https://docs.google.com/document/d/'
  },
  gsheet: {
    ext: 'gsheet',
    serviceName: 'Google Sheets',
    color: '#15803D',
    icon: 'fileSheet',
    exportHint: 'Download as .xlsx or .csv from Google Drive to edit locally with Univer Sheets or Byndery CSV mode.',
    urlPrefix: 'https://docs.google.com/spreadsheets/d/'
  },
  gslides: {
    ext: 'gslides',
    serviceName: 'Google Slides',
    color: '#D97706',
    icon: 'fileSlide',
    exportHint: 'Download as .pptx from Google Drive to edit locally with Byndery’s PPTist extension.',
    urlPrefix: 'https://docs.google.com/presentation/d/'
  },
  gdraw: {
    ext: 'gdraw',
    serviceName: 'Google Drawings',
    color: '#DC2626',
    icon: 'fileImage',
    exportHint: 'Export as .svg or .png from Google Drive to preview locally in Byndery.',
    urlPrefix: 'https://docs.google.com/drawings/d/'
  },
  gform: {
    ext: 'gform',
    serviceName: 'Google Forms',
    color: '#7C3AED',
    icon: 'fileDoc',
    exportHint: 'Google Forms shortcuts open in your browser; export responses as .csv or .xlsx for local analysis.',
    urlPrefix: 'https://docs.google.com/forms/d/'
  },
  gmap: {
    ext: 'gmap',
    serviceName: 'Google My Maps',
    color: '#0891B2',
    icon: 'external',
    exportHint: 'Google My Maps shortcuts point to cloud maps and open in your web browser.',
    urlPrefix: 'https://www.google.com/maps/d/edit?mid='
  },
  gsite: {
    ext: 'gsite',
    serviceName: 'Google Sites',
    color: '#4F46E5',
    icon: 'external',
    exportHint: 'Google Sites shortcuts point to cloud web sites and open in your web browser.',
    urlPrefix: 'https://sites.google.com/d/'
  },
  gscript: {
    ext: 'gscript',
    serviceName: 'Google Apps Script',
    color: '#0284C7',
    icon: 'fileCode',
    exportHint: 'Google Apps Script shortcuts open in the browser; use clasp to sync .gs/.ts files locally.',
    urlPrefix: 'https://script.google.com/d/'
  }
}

export interface ParsedCloudShortcut {
  valid: boolean
  title: string
  service: CloudShortcutServiceInfo
  url: string | null
  docId: string | null
  email: string | null
  resourceId: string | null
  rawJson: string
  parseError?: string
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

function stripExt(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

/**
 * Pure parser for Google Drive cloud shortcut JSON files (`.gdoc`, `.gsheet`,
 * `.gslides`, `.gdraw`, `.gform`, `.gmap`, `.gsite`, `.gscript`).
 */
export function parseCloudShortcut(
  rawText: string,
  extRaw: string,
  fileName: string
): ParsedCloudShortcut {
  const ext = extRaw.replace(/^\./, '').toLowerCase()
  const service: CloudShortcutServiceInfo =
    SERVICE_TABLE[ext as CloudShortcutExt] ?? {
      ext,
      serviceName: 'Google Workspace Shortcut',
      color: '#2563EB',
      icon: 'external',
      exportHint: 'Export this cloud document to .docx, .xlsx, or .pptx to edit it locally in Byndery.',
      urlPrefix: 'https://drive.google.com/open?id='
    }

  const title = stripExt(fileName || 'Untitled')
  const trimmed = (rawText ?? '').trim()
  if (!trimmed) {
    return {
      valid: false,
      title,
      service,
      url: null,
      docId: null,
      email: null,
      resourceId: null,
      rawJson: rawText ?? '',
      parseError: 'Shortcut file is empty.'
    }
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        valid: false,
        title,
        service,
        url: null,
        docId: null,
        email: null,
        resourceId: null,
        rawJson: rawText,
        parseError: 'Expected a JSON object inside Google Workspace shortcut file.'
      }
    }

    const rawUrl = typeof parsed.url === 'string' ? parsed.url.trim() : ''
    const docId =
      typeof parsed.doc_id === 'string' && parsed.doc_id.trim()
        ? parsed.doc_id.trim()
        : null
    const email =
      typeof parsed.email === 'string' && parsed.email.trim()
        ? parsed.email.trim()
        : null
    const resourceId =
      typeof parsed.resource_id === 'string' && parsed.resource_id.trim()
        ? parsed.resource_id.trim()
        : typeof parsed.resource_key === 'string' && parsed.resource_key.trim()
          ? parsed.resource_key.trim()
          : null

    let resolvedUrl: string | null = null
    if (rawUrl && isSafeHttpUrl(rawUrl)) {
      resolvedUrl = rawUrl
    } else if (docId) {
      const candidate =
        service.ext === 'gmap'
          ? `${service.urlPrefix}${encodeURIComponent(docId)}`
          : `${service.urlPrefix}${encodeURIComponent(docId)}/edit`
      if (isSafeHttpUrl(candidate)) resolvedUrl = candidate
    }

    let formattedJson = rawText
    try {
      formattedJson = JSON.stringify(parsed, null, 2)
    } catch {
      // Keep original text
    }

    return {
      valid: Boolean(resolvedUrl || docId),
      title,
      service,
      url: resolvedUrl,
      docId,
      email,
      resourceId,
      rawJson: formattedJson,
      ...(!resolvedUrl && !docId
        ? { parseError: 'No valid https:// URL or doc_id found in shortcut.' }
        : {})
    }
  } catch (err) {
    return {
      valid: false,
      title,
      service,
      url: null,
      docId: null,
      email: null,
      resourceId: null,
      rawJson: rawText,
      parseError: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`
    }
  }
}
