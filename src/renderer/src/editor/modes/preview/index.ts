// Registry descriptors for all 9 in-place Preview Modes.
// Each mode is lazy-loaded via dynamic import() so initial renderer boot stays lean.

import type { EditorDocument, EditorModeContribution } from '../../modes'
import './preview.css'

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'svg'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus', 'weba'])
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv'])
const CSV_EXTS = new Set(['csv', 'tsv'])
const SQLITE_EXTS = new Set(['sqlite', 'sqlite3', 'db'])
const ARCHIVE_EXTS = new Set(['zip', 'jar', 'whl', 'vsix', 'docx', 'xlsx', 'epub', 'apk', 'tar', 'tgz', 'tzst'])
const FONT_EXTS = new Set(['ttf', 'otf', 'ttc', 'otc', 'woff', 'woff2'])

function isFileDoc(doc?: EditorDocument): boolean {
  return !doc?.diff && !doc?.untitled
}

export const PREVIEW_MODES: EditorModeContribution[] = [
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
    id: 'csv-preview',
    label: 'Table Preview',
    kind: 'text',
    priority: 85,
    matches: (_path, ext, doc) =>
      !doc?.diff && doc?.kind !== 'binary' && CSV_EXTS.has(ext),
    load: async () => (await import('./csv-preview')).createCsvPreviewMode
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
        /\.tar\.(gz|zst)$/i.test(path)),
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
