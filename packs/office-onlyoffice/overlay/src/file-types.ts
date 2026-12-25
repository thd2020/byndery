// ONLYOFFICE numeric file type constants (Asc.c_oAscFileType) and extension routing.

export type OnlyOfficeDocType = 'word' | 'cell' | 'slide'

export const oAscFileType = {
  UNKNOWN: 0,
  PDF: 513,
  PDFA: 521,
  DOCX: 65,
  DOC: 66,
  ODT: 67,
  RTF: 68,
  TXT: 69,
  HTML: 70,
  DOCM: 75,
  DOTX: 76,
  DOTM: 77,
  FODT: 78,
  OTT: 79,
  XLSX: 257,
  XLS: 258,
  ODS: 259,
  CSV: 260,
  XLSM: 261,
  XLTX: 262,
  XLTM: 263,
  XLSB: 264,
  FODS: 265,
  OTS: 266,
  PPTX: 129,
  PPT: 130,
  ODP: 131,
  PPSX: 132,
  PPTM: 133,
  PPSM: 134,
  POTX: 135,
  POTM: 136,
  FODP: 137,
  OTP: 138,
} as const

/** Headless save formats supported cleanly by ONLYOFFICE x2t-wasm without modal dialogs. */
export const SUPPORTED_SAVE_EXTS = [
  'docx',
  'odt',
  'rtf',
  'txt',
  'xlsx',
  'xlsm',
  'ods',
  'pptx',
  'odp',
] as const

const ALLOWED_SAVE_EXTS_BY_TYPE: Record<OnlyOfficeDocType, ReadonlySet<string>> = {
  word: new Set(['docx', 'odt', 'rtf', 'txt', 'pdf']),
  cell: new Set(['xlsx', 'xlsm', 'ods', 'pdf']),
  slide: new Set(['pptx', 'odp', 'pdf']),
}

const UPGRADE_SAVE_EXT: Record<string, string> = {
  doc: 'docx',
  docm: 'docx',
  dotx: 'docx',
  dotm: 'docx',
  xls: 'xlsx',
  xlsb: 'xlsx',
  xltx: 'xlsx',
  xltm: 'xlsx',
  ppt: 'pptx',
  pptm: 'pptx',
  ppsx: 'pptx',
  ppsm: 'pptx',
  potx: 'pptx',
  potm: 'pptx',
}

const EXT_TO_DOC_TYPE: Record<string, OnlyOfficeDocType> = {
  docx: 'word',
  docm: 'word',
  dotx: 'word',
  dotm: 'word',
  doc: 'word',
  odt: 'word',
  fodt: 'word',
  ott: 'word',
  rtf: 'word',
  txt: 'word',
  xlsx: 'cell',
  xlsm: 'cell',
  xlsb: 'cell',
  xltx: 'cell',
  xltm: 'cell',
  xls: 'cell',
  ods: 'cell',
  fods: 'cell',
  ots: 'cell',
  csv: 'cell',
  pptx: 'slide',
  pptm: 'slide',
  ppsx: 'slide',
  ppsm: 'slide',
  potx: 'slide',
  potm: 'slide',
  ppt: 'slide',
  odp: 'slide',
  fodp: 'slide',
  otp: 'slide',
}

export function normalizeExt(ext: string): string {
  return ext.replace(/^\./, '').trim().toLowerCase()
}

export function documentTypeForExt(ext: string): OnlyOfficeDocType {
  return EXT_TO_DOC_TYPE[normalizeExt(ext)] ?? 'word'
}

export function defaultSaveExtForDocType(docType: OnlyOfficeDocType): string {
  if (docType === 'cell') return 'xlsx'
  if (docType === 'slide') return 'pptx'
  return 'docx'
}

export type SaveFormatResolution =
  | { ok: true; ext: string; code: number }
  | { ok: false; error: string }

/**
 * Resolves a requested target extension into ONLYOFFICE's numeric AscFileType
 * code and normalized extension string. Rejects unsupported targets (e.g. `.md`,
 * `.html`, `.csv`, `.tsv`) cleanly rather than silently emitting binary OOXML.
 */
export function resolveSaveFormat(
  requestedExt: string,
  docType: OnlyOfficeDocType
): SaveFormatResolution {
  const clean = normalizeExt(requestedExt)
  const effective = clean ? (UPGRADE_SAVE_EXT[clean] ?? clean) : defaultSaveExtForDocType(docType)
  const allowed = ALLOWED_SAVE_EXTS_BY_TYPE[docType]

  if (!allowed.has(effective)) {
    const supportedList = [...allowed].map((e) => `.${e}`).join(', ')
    return {
      ok: false,
      error: `Saving as .${clean || effective} is not supported by ONLYOFFICE Suite for this document type. Use ${supportedList}.`,
    }
  }

  const key = effective.toUpperCase() as keyof typeof oAscFileType
  const code = oAscFileType[key]
  if (typeof code !== 'number' || code <= 0) {
    return {
      ok: false,
      error: `Unsupported ONLYOFFICE export format: .${effective}`,
    }
  }
  return { ok: true, ext: effective, code }
}

/**
 * Maps Byndery's BCP-47 locale (e.g. `zh-CN`, `zh-TW`, `en-US`) to one of the
 * shipped ONLYOFFICE UI locale codes (`en`, `zh`, `zh-tw`).
 */
export function resolveOnlyOfficeLang(locale: string): string {
  const lower = (locale || 'en').trim().toLowerCase()
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-hant')) {
    return 'zh-tw'
  }
  if (lower.startsWith('zh')) {
    return 'zh'
  }
  return 'en'
}
