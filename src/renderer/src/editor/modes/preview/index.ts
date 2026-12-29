// Registry descriptors for all in-place Preview & Format Modes.
// Every mode is lazy-loaded via dynamic import() so initial renderer boot stays lean.

import { basename } from '../../../../../shared/paths'
import type { EditorDocument, EditorModeContribution } from '../../modes'
import './preview.css'

const IMAGE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'bmp', 'ico', 'cur', 'avif', 'svg',
  'tif', 'tiff', 'heic', 'heif', 'jxl', 'qoi', 'tga'
])
const AUDIO_EXTS = new Set([
  'mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'm4b', 'aac', 'opus', 'weba', 'aif', 'aiff', 'wma'
])
const VIDEO_EXTS = new Set([
  'mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv', 'avi', 'wmv', 'flv', 'mpeg', 'mpg', '3gp'
])
const CSV_EXTS = new Set(['csv', 'tsv'])
const SQLITE_EXTS = new Set(['sqlite', 'sqlite3', 'db', 'db3', 's3db', 'sl3'])
const ARCHIVE_EXTS = new Set([
  'zip', 'jar', 'war', 'ear', 'whl', 'vsix', 'nupkg', 'xpi', 'crx',
  'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub', 'apk', 'aab', 'ipa',
  'tar', 'tgz', 'tzst', 'tbz2', 'txz', 'gz', 'zst', 'xz', 'bz2', '7z', 'rar', 'deb', 'rpm'
])
const FONT_EXTS = new Set(['ttf', 'otf', 'ttc', 'otc', 'woff', 'woff2'])
const LOG_EXTS = new Set(['log', 'out', 'err', 'trace', 'syslog', 'jsonl', 'ndjson'])
const CERT_EXTS = new Set(['pem', 'crt', 'cer', 'der', 'csr', 'p7b'])
const PIM_EXTS = new Set(['eml', 'ics', 'ifb', 'vcf', 'vcard'])
const GEO_EXTS = new Set(['geojson', 'kml', 'gpx'])
const PATCH_EXTS = new Set(['diff', 'patch'])
const CONFIG_INSPECTOR_EXTS = new Set([
  'ini', 'cfg', 'conf', 'inf', 'reg', 'properties', 'env', 'toml',
  'yaml', 'yml', 'json', 'jsonc', 'json5', 'xml', 'plist'
])
const CONFIG_INSPECTOR_NAMES = new Set([
  '.env', '.editorconfig', '.gitconfig', '.npmrc', 'cargo.lock', 'pipfile'
])

function isFileDoc(doc?: EditorDocument): boolean {
  return !doc?.diff && !doc?.untitled
}

function isLogPath(path: string, ext: string): boolean {
  return LOG_EXTS.has(ext) || /\.log\.\d+$/i.test(path)
}

function isConfigInspectorPath(path: string, ext: string): boolean {
  if (CONFIG_INSPECTOR_EXTS.has(ext)) return true
  const base = basename(path).toLowerCase()
  return CONFIG_INSPECTOR_NAMES.has(base) || base.startsWith('.env.')
}

export const PREVIEW_MODES: EditorModeContribution[] = [
  {
    id: 'epub-reader',
    label: 'EPUB Reader',
    kind: 'binary',
    priority: 95,
    matches: (_path, ext, doc) => isFileDoc(doc) && ext === 'epub',
    load: async () => (await import('./epub-reader')).createEpubReaderMode
  },
  {
    id: 'image-preview',
    label: 'Image Preview',
    kind: 'any',
    priority: 90,
    matches: (_path, ext, doc) =>
      isFileDoc(doc) &&
      (doc?.detectedKind === 'image' || doc?.detectedKind === 'svg' || IMAGE_EXTS.has(ext)),
    load: async () => (await import('./image-preview')).createImagePreviewMode
  },
  {
    id: 'audio-preview',
    label: 'Audio Player',
    kind: 'binary',
    priority: 90,
    matches: (_path, ext, doc) =>
      isFileDoc(doc) && (doc?.detectedKind === 'audio' || AUDIO_EXTS.has(ext)),
    load: async () => (await import('./audio-preview')).createAudioPreviewMode
  },
  {
    id: 'video-preview',
    label: 'Video Player',
    kind: 'binary',
    priority: 90,
    matches: (_path, ext, doc) =>
      isFileDoc(doc) && (doc?.detectedKind === 'video' || VIDEO_EXTS.has(ext)),
    load: async () => (await import('./video-preview')).createVideoPreviewMode
  },
  {
    id: 'cert-inspector',
    label: 'Certificate Inspector',
    kind: 'any',
    priority: 90,
    matches: (_path, ext, doc) =>
      isFileDoc(doc) &&
      (CERT_EXTS.has(ext) || typeof doc?.probe?.metadata?.certFormat === 'string'),
    fileKindFor: (_path, ext, doc) =>
      doc?.kind ?? (ext === 'der' || ext === 'p7b' || doc?.probe?.metadata?.certFormat === 'der' ? 'binary' : 'text'),
    load: async () => (await import('./cert-inspector')).createCertInspectorMode
  },
  {
    id: 'pim-preview',
    label: 'Mail / Calendar / Contact',
    kind: 'text',
    priority: 90,
    matches: (_path, ext, doc) => isFileDoc(doc) && doc?.kind !== 'binary' && PIM_EXTS.has(ext),
    load: async () => (await import('./pim-preview')).createPimPreviewMode
  },
  {
    id: 'geo-preview',
    label: 'Geo Map Preview',
    kind: 'text',
    priority: 90,
    matches: (_path, ext, doc) => isFileDoc(doc) && doc?.kind !== 'binary' && GEO_EXTS.has(ext),
    load: async () => (await import('./geo-preview')).createGeoPreviewMode
  },
  {
    id: 'log-studio',
    label: 'Log Studio',
    kind: 'any',
    priority: 88,
    matches: (path, ext, doc) => isFileDoc(doc) && isLogPath(path, ext),
    fileKindFor: (_path, _ext, doc) => (doc?.kind === 'binary' ? 'binary' : 'text'),
    load: async () => (await import('./log-studio')).createLogStudioMode
  },
  {
    id: 'csv-preview',
    label: 'Table Preview',
    kind: 'text',
    priority: 85,
    matches: (_path, ext, doc) =>
      !doc?.diff && doc?.kind !== 'binary' && CSV_EXTS.has(ext),
    load: async () => (await import('./csv-preview')).createCsvPreviewMode
  },
  {
    id: 'patch-preview',
    label: 'Patch Viewer',
    kind: 'text',
    priority: 85,
    matches: (_path, ext, doc) => !doc?.diff && doc?.kind !== 'binary' && PATCH_EXTS.has(ext),
    load: async () => (await import('./patch-preview')).createPatchPreviewMode
  },
  {
    id: 'sqlite-preview',
    label: 'SQLite Inspector',
    kind: 'binary',
    priority: 90,
    matches: (_path, ext, doc) =>
      isFileDoc(doc) &&
      (doc?.detectedKind === 'sqlite' || (SQLITE_EXTS.has(ext) && doc?.kind !== 'text')),
    load: async () => (await import('./sqlite-preview')).createSqlitePreviewMode
  },
  {
    id: 'archive-preview',
    label: 'Archive Explorer',
    kind: 'binary',
    priority: 90,
    matches: (path, ext, doc) =>
      isFileDoc(doc) &&
      (doc?.detectedKind === 'archive' ||
        ARCHIVE_EXTS.has(ext) ||
        /\.tar\.(gz|bz2|xz|zst|lz4)$/i.test(path)),
    load: async () => (await import('./archive-preview')).createArchivePreviewMode
  },
  {
    id: 'font-preview',
    label: 'Font Specimen',
    kind: 'binary',
    priority: 90,
    matches: (_path, ext, doc) =>
      isFileDoc(doc) && (doc?.detectedKind === 'font' || FONT_EXTS.has(ext)),
    load: async () => (await import('./font-preview')).createFontPreviewMode
  },
  {
    id: 'pdf-preview',
    label: 'PDF Preview',
    kind: 'binary',
    priority: 90,
    matches: (_path, ext, doc) =>
      isFileDoc(doc) && (doc?.detectedKind === 'pdf' || ext === 'pdf'),
    load: async () => (await import('./pdf-preview')).createPdfPreviewMode
  },
  {
    id: 'config-inspector',
    label: 'Structured Config Inspector',
    kind: 'text',
    // Priority -5 sits below Source Code (0) so config files default to effortless Code editing
    // while exposing 1-click Inspector toggle in Code mode AND Reopen With -> Config Inspector!
    priority: -5,
    matches: (path, ext, doc) =>
      isFileDoc(doc) && doc?.kind !== 'binary' && isConfigInspectorPath(path, ext),
    load: async () => (await import('./config-inspector')).createConfigInspectorMode
  },
  {
    id: 'hex-preview',
    label: 'Hex & Binary Inspector',
    kind: 'any',
    // Priority -10 sits below Source Code (0) so text files still default to Source Code
    // while allowing any file to reopen in Hex Inspector and serving as the universal binary fallback.
    priority: -10,
    matches: (_path, _ext, doc) => isFileDoc(doc),
    load: async () => (await import('./hex-preview')).createHexPreviewMode
  }
]
