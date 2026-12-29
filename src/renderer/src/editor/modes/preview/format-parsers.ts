// Pure, zero-DOM / zero-Tauri parsers shared by all new Format Preview Modes
// and Node unit tests (`test/languages-and-formats.test.ts`).

import { unzipSync } from 'fflate'
import { parseAllDocuments } from 'yaml'
import { basename } from '../../../../../shared/paths.ts'
import { stripComments } from '../../../../../shared/settings.ts'
import { extensionOf } from '../../modes.ts'

// ── 1. Log Studio Parser ─────────────────────────────────────────────────────

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'other'

export interface ParsedLogEntry {
  index: number
  /** 1-based line number in source file */
  line: number
  level: LogLevel
  /** Original raw severity tag when more specific than `level` (e.g. 'VERBOSE1', 'CRITICAL', 'HTTP 502') */
  levelDetail?: string | null
  timestamp: string | null
  source: string | null
  /** Full unshortened source path/logger when `source` was shortened (shown in tooltip) */
  sourceFull?: string | null
  pid?: string | null
  tid?: string | null
  message: string
  raw: string
  jsonPayload?: Record<string, unknown> | null
  stackFrames: string[]
  stackLines: string[]
}

export interface ParsedLogDocument {
  entries: ParsedLogEntry[]
  counts: Record<LogLevel, number>
  totalLines: number
  isJsonl: boolean
  buckets: Array<{ total: number; errors: number; warns: number; startIdx: number }>
}

const BUCKET_COUNT = 48
const ISO_TS_RE =
  /^\[?(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s*/
const SHORT_TS_RE =
  /^\[?(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\]?\s*/
const SYSLOG_TS_RE =
  /^((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*/
const APACHE_TS_RE =
  /\[(\d{2}\/[A-Z][a-z]{2}\/\d{4}:\d{2}:\d{2}:\d{2}(?:\s+[+-]\d{4})?)\]/

// Chromium / Electron / Chrome Updater: `[pid:tid:MMDD/HHMMSS.mmm:VERBOSE1:path\file.cc:509] msg`
const CHROMIUM_LOG_RE =
  /^\[(\d+)(?::(\d+))?:(?:(\d{4})(\d{2})(\d{2})\/|(\d{2})(\d{2})\/)?(\d{2})(\d{2})(\d{2})(?:\.(\d{1,6}))?:(VERBOSE\d*|VLOG\d*|INFO|WARN(?:ING)?|ERROR|FATAL|DFATAL|DEBUG|TRACE):([^\]]+)\]\s*(.*)$/i

// Google glog: `I20261229 16:58:34.865123 23872 file.cc:509] msg` or `W1119 16:58:34.865 23872 file.cc:12] msg`
const GLOG_RE =
  /^([IWEFV])(\d{4}|\d{8})\s+(\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)\s+(\d+)\s+([^\]]+)\]\s*(.*)$/

// Windows CBS / DISM: `2026-12-29 11:40:01, Info                  CBS    Message`
const WIN_CBS_RE =
  /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?),\s*(Info|Warning|Warn|Error|Fatal|Critical|Debug|Trace|Verbose)\s+([A-Za-z0-9_.-]{2,32})\s+(.*)$/i

// Windows MSI Installer: `MSI (s) (A4:BC) [11:40:01:234]: Message`
const WIN_MSI_RE =
  /^MSI\s+\(([a-z])\)\s+\(([0-9A-Fa-f]+):([0-9A-Fa-f]+)\)\s+\[([^\]]+)\]:\s*(.*)$/i

// Windows SetupAPI: `>>>  [Section]`, `<<<  Section end`, `!!!  dvi: err`, `!    sig: warn`
const WIN_SETUPAPI_RE = /^(>>>|<<<|!!!|!)\s+(?:([a-z]{2,8}):\s+)?(.*)$/i

// RFC 5424 Syslog: `<134>1 2026-12-29T16:58:34Z host app 1234 - - message`
const RFC5424_RE =
  /^<(\d{1,3})>(\d)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(?:-|\[[^\]]+\])\s*(.*)$/

// BSD Syslog / journald: `Dec 29 16:58:34 host sshd[1234]: message`
const BSD_SYSLOG_RE =
  /^((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+\S+\s+([A-Za-z0-9_./@-]+?)(?:\[(\d+)\])?:\s*(.*)$/

// Nginx error log: `2026/12/29 16:58:34 [error] 1234#5678: *99 message`
const NGINX_ERR_RE =
  /^(\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2})\s+\[(emerg|alert|crit|error|warn|notice|info|debug)\]\s+(\d+)#(\d+):\s*(.*)$/i

// Apache error log: `[Tue Dec 29 16:58:34.123456 2026] [ssl:warn] [pid 1234:tid 5678] msg`
const APACHE_ERR_RE =
  /^\[([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+\d{4})\]\s+\[(?:([^:\]]+):)?(emerg|alert|crit|error|warn|notice|info|debug|trace\d*)\](?:\s+\[pid\s+(\d+)(?::tid\s+(\d+))?\])?\s*(.*)$/i

// Apache / Nginx CLF access log: `127.0.0.1 - - [29/Dec/2026:16:58:34 +0000] "GET /x HTTP/1.1" 200 123`
const ACCESS_CLF_RE =
  /^(\S+)\s+\S+\s+\S+\s+\[(\d{2}\/[A-Z][a-z]{2}\/\d{4}:\d{2}:\d{2}:\d{2}(?:\s+[+-]\d{4})?)\]\s+"([A-Z]+)\s+([^"]+)"\s+(\d{3})\s+(\S+)(.*)$/

// Serilog compact: `[16:58:34 INF] message` or `2026-12-29 16:58:34.865 +08:00 [WRN] message`
const SERILOG_SHORT_RE =
  /^\[(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+(FTL|CRIT|ERR|WRN|INF|DBG|TRC|VRB|FATAL|ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|VERBOSE)\]\s*(?:\[([^\]]+)\]\s*)?(.*)$/i

const SERILOG_TS_RE =
  /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:\s*[+-]\d{2}:?\d{2}|Z)?)\s+\[(FTL|CRIT|ERR|WRN|INF|DBG|TRC|VRB|FATAL|ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|VERBOSE\d*)\]\s*(?:\[([^\]]+)\]\s*)?(.*)$/i

// Rust `env_logger`: `[2026-12-29T16:58:34Z WARN  crate::mod] message`
const RUST_ENV_LOGGER_RE =
  /^\[(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)\s+(FATAL|ERROR|ERR|WARN(?:ING)?|INFO|DEBUG|DBG|TRACE|TRC)\s+([^\]]+)\]\s*(.*)$/i

// Rust `tracing`: `2026-12-29T16:58:34.123456Z  INFO my_crate::server: listening`
const RUST_TRACING_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)\s+(FATAL|ERROR|WARN|INFO|DEBUG|TRACE)\s+([A-Za-z0-9_]+(?:::[A-Za-z0-9_]+)+):\s*(.*)$/

// Java Log4j / Logback / SLF4J:
// `2026-12-29 16:58:34.865 [main] INFO  com.example.App - Started`
// `2026-12-29 16:58:34,865 WARN  [http-nio-1] com.example.App : Slow`
const JAVA_LOG4J_A_RE =
  /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+\[([^\]]{1,48})\]\s+(FATAL|ERROR|SEVERE|WARN(?:ING)?|INFO|DEBUG|TRACE|FINE(?:R|ST)?)\s+([A-Za-z0-9_.$]{2,80})\s*[-:]\s*(.*)$/i
const JAVA_LOG4J_B_RE =
  /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+(FATAL|ERROR|SEVERE|WARN(?:ING)?|INFO|DEBUG|TRACE|FINE(?:R|ST)?)\s+(?:\d+\s+---\s+)?\[([^\]]{1,48})\]\s+([A-Za-z0-9_.$]{2,80})\s*[:\-]\s*(.*)$/i

// Python logging:
// `2026-12-29 16:58:34,865 - my_app.worker - WARNING - Retrying`
// `WARNING:urllib3.connectionpool:Retrying`
const PY_DASH_LOG_RE =
  /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+-\s+([A-Za-z0-9_.-]{1,64})\s+-\s+(CRITICAL|FATAL|ERROR|WARNING|WARN|INFO|DEBUG|TRACE|NOTSET)\s+-\s+(.*)$/i
const PY_COLON_LOG_RE =
  /^(CRITICAL|FATAL|ERROR|WARNING|WARN|INFO|DEBUG|TRACE):([A-Za-z0-9_.-]{1,64}):(.*)$/

// MSBuild / Cargo / Clang / Rustc / TypeScript compiler diagnostics:
// `src/main.rs:42:10: error[E0382]: borrow of moved value`
// `C:\repo\app.cpp(128,5): warning C4101: unreferenced local variable`
const COMPILER_DIAG_RE =
  /^((?:[A-Za-z]:)?[^:\r\n(]+?(?:\.\w{1,8}))(?::(\d+)(?::\d+)?|\((\d+)(?:,\d+)?\)):\s*(fatal error|error|warning|note|info)(?:\s*[\[(]?([A-Za-z0-9_-]+)[\])]?)?:\s*(.*)$/i
const CARGO_BARE_DIAG_RE =
  /^(error|warning)(?:\[([A-Za-z0-9_-]+)\])?:\s+(.+)$/

const LEVEL_TOKEN_SRC =
  'FATAL|FTL|CRITICAL|CRIT|EMERG(?:ENCY)?|ALERT|PANIC|DFATAL|ERROR|ERR|SEVERE|WARN(?:ING)?|WRN|INFO(?:RMATION)?|INF|NOTICE|DEBUG|DBG|TRACE|TRC|VERBOSE\\d*|VLOG\\d*|VRB|VERB|FINEST|FINER|FINE'

const GENERIC_LEVEL_STRIP_RE = new RegExp(
  `^(?:\\[\\s*|\\(\\s*)?(${LEVEL_TOKEN_SRC})(?:\\s*\\]|\\s*\\))?[\\s:|\\-]+`,
  'i'
)

function shortenSourcePath(rawSource: string): { short: string; full: string } {
  const full = rawSource.trim()
  if (!full) return { short: '', full: '' }
  // Extract optional trailing `:line` or `:line:col` or `(line)` / `(line,col)`
  let base = full
  let suffix = ''
  const colonLine = /:(\d+)(?::\d+)?$/.exec(full)
  if (colonLine) {
    base = full.slice(0, colonLine.index)
    suffix = `:${colonLine[1]}`
  } else {
    const parenLine = /\((\d+)(?:,\d+)?\)$/.exec(full)
    if (parenLine) {
      base = full.slice(0, parenLine.index)
      suffix = `:${parenLine[1]}`
    }
  }
  const slashIdx = Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'))
  if (slashIdx >= 0 && slashIdx < base.length - 1) {
    return { short: `${base.slice(slashIdx + 1)}${suffix}`, full: `${base}${suffix}` }
  }
  // Shorten very long Java/dotted logger names (`com.example.foo.bar.Baz` -> `c.e.f.b.Baz` or `Baz`)
  if (!suffix && base.length > 30 && base.includes('.')) {
    const parts = base.split('.')
    if (parts.length >= 3) {
      const compact = `${parts.slice(0, -1).map((p) => p[0] || '').join('.')}.${parts[parts.length - 1]}`
      return { short: compact, full }
    }
  }
  return { short: `${base}${suffix}`, full: `${base}${suffix}` }
}

function classifyLevelFromString(raw: string): LogLevel {
  const s = raw.trim().toLowerCase()
  if (
    s === 'fatal' ||
    s === 'ftl' ||
    s === 'critical' ||
    s === 'crit' ||
    s === 'emerg' ||
    s === 'emergency' ||
    s === 'alert' ||
    s === 'panic' ||
    s === 'dfatal' ||
    s === 'fatal error' ||
    s === '60'
  ) {
    return 'fatal'
  }
  if (
    s === 'error' ||
    s === 'err' ||
    s === 'e' ||
    s === 'severe' ||
    s === 'fail' ||
    s === 'failed' ||
    s === 'failure' ||
    s === '50'
  ) {
    return 'error'
  }
  if (s === 'warn' || s === 'warning' || s === 'wrn' || s === 'w' || s === 'caution' || s === '40') {
    return 'warn'
  }
  if (s === 'info' || s === 'inf' || s === 'information' || s === 'i' || s === 'notice' || s === 'note' || s === 'ok' || s === '30') {
    return 'info'
  }
  if (s === 'debug' || s === 'dbg' || s === 'd' || s === 'fine' || s === '20') {
    return 'debug'
  }
  if (
    s === 'trace' ||
    s === 'trc' ||
    s === 't' ||
    s === 'vrb' ||
    s === 'verb' ||
    s === 'verbose' ||
    s === 'finer' ||
    s === 'finest' ||
    s === '10' ||
    /^(?:verbose|vlog|trace)\d+$/.test(s)
  ) {
    return 'trace'
  }
  return 'other'
}

function extractLevelDetail(rawTag: string, normalized: LogLevel): string | null {
  const upper = rawTag.trim().toUpperCase()
  if (!upper) return null
  if (/^(?:VERBOSE\d*|VLOG\d*)$/.test(upper)) return upper
  if (
    upper === 'CRITICAL' ||
    upper === 'CRIT' ||
    upper === 'ALERT' ||
    upper === 'EMERG' ||
    upper === 'PANIC' ||
    upper === 'SEVERE' ||
    upper === 'NOTICE' ||
    upper === 'FINE' ||
    upper === 'FINER' ||
    upper === 'FINEST' ||
    upper === 'VRB' ||
    upper === 'FTL'
  ) {
    return upper
  }
  if (normalized === 'trace' && upper !== 'TRACE' && upper !== 'TRC') return upper
  return null
}

function detectLineLevel(line: string): { level: LogLevel; detail: string | null } {
  const fatalM = /(?:^|[\s\[(|,:])(FATAL|FTL|CRITICAL|CRIT|EMERG(?:ENCY)?|ALERT|PANIC|DFATAL|SEGFAULT|Segmentation fault|SIGSEGV|OutOfMemoryError|OOMKilled)\b/i.exec(line)
  if (fatalM) return { level: 'fatal', detail: extractLevelDetail(fatalM[1], 'fatal') }

  const errM = /(?:^|[\s\[(|,:])(ERROR|ERR|SEVERE|UnhandledException|Traceback \(most recent call last\):)\b|^[A-Za-z_][\w.]*(?:Exception|Error):/i.exec(line)
  if (errM) return { level: 'error', detail: errM[1] ? extractLevelDetail(errM[1], 'error') : null }

  const warnM = /(?:^|[\s\[(|,:])(WARN(?:ING)?|WRN|DEPRECATED|ETIMEDOUT|ECONNREFUSED|timed?\s*out|HTTP\/[\d.]+"\s*(?:429|500|502|503|504)\b)/i.exec(line)
  if (warnM) return { level: 'warn', detail: null }

  const infoM = /(?:^|[\s\[(|,:])(INFO|INF|NOTICE|READY|STARTED)\b/i.exec(line)
  if (infoM) return { level: 'info', detail: extractLevelDetail(infoM[1], 'info') }

  const dbgM = /(?:^|[\s\[(|,:])(DEBUG|DBG|FINE)\b/i.exec(line)
  if (dbgM) return { level: 'debug', detail: extractLevelDetail(dbgM[1], 'debug') }

  const trcM = /(?:^|[\s\[(|,:])(TRACE|TRC|VERBOSE\d*|VLOG\d*|VRB|FINER|FINEST)\b/i.exec(line)
  if (trcM) return { level: 'trace', detail: extractLevelDetail(trcM[1], 'trace') }

  return { level: 'other', detail: null }
}

function isErrorStackFrame(rawLine: string): boolean {
  return (
    /^(?:\s+(?:at\s+|in\s+|File\s+"|\.\.\.\s+\d+\s+more|from\s+|-->\s+)|Caused by:|--- End of |goroutine\s+\d+\s+\[)/.test(rawLine) ||
    /^\t[^\s]+\.go:\d+/.test(rawLine) ||
    /^\s+\^+\s*$/.test(rawLine)
  )
}

function startsNewLogRecord(trimmed: string): boolean {
  return (
    trimmed.startsWith('{') ||
    CHROMIUM_LOG_RE.test(trimmed) ||
    GLOG_RE.test(trimmed) ||
    WIN_CBS_RE.test(trimmed) ||
    WIN_MSI_RE.test(trimmed) ||
    WIN_SETUPAPI_RE.test(trimmed) ||
    RFC5424_RE.test(trimmed) ||
    BSD_SYSLOG_RE.test(trimmed) ||
    NGINX_ERR_RE.test(trimmed) ||
    APACHE_ERR_RE.test(trimmed) ||
    ACCESS_CLF_RE.test(trimmed) ||
    SERILOG_SHORT_RE.test(trimmed) ||
    SERILOG_TS_RE.test(trimmed) ||
    RUST_ENV_LOGGER_RE.test(trimmed) ||
    RUST_TRACING_RE.test(trimmed) ||
    JAVA_LOG4J_A_RE.test(trimmed) ||
    JAVA_LOG4J_B_RE.test(trimmed) ||
    PY_DASH_LOG_RE.test(trimmed) ||
    PY_COLON_LOG_RE.test(trimmed) ||
    COMPILER_DIAG_RE.test(trimmed) ||
    ISO_TS_RE.test(trimmed) ||
    SYSLOG_TS_RE.test(trimmed) ||
    SHORT_TS_RE.test(trimmed)
  )
}

function isIndentedContinuation(rawLine: string, prevEntry: ParsedLogEntry): boolean {
  if (/^(?:\t| {2,})\S/.test(rawLine)) {
    return !startsNewLogRecord(rawLine.trim())
  }
  const trimmed = rawLine.trim()
  // Rust / Clang diagnostic gutter lines (` | ...`, `12 | ...`, `= note: ...`, `= help: ...`)
  if (/^(?:\d*\s*\||=\s*(?:note|help):)/.test(trimmed)) return true
  // Closing brace/bracket of a multi-line pretty JSON block attached to previous entry
  if (/^[\]}],?$/.test(trimmed)) {
    const prevTail = prevEntry.stackFrames.length > 0 ? prevEntry.stackFrames[prevEntry.stackFrames.length - 1] : prevEntry.raw
    if (/[{\[]\s*$/.test(prevEntry.raw) || /^\s+/.test(prevTail)) return true
  }
  // Python exception line right after a `Traceback` / `File "..."` stack frame
  if (
    prevEntry.stackFrames.length > 0 &&
    /^[A-Za-z_][\w.]*(?:Error|Exception|Warning|Interrupt|Exit)(?::|$)/.test(trimmed)
  ) {
    return true
  }
  return false
}

function parseLogfmtLine(trimmed: string): {
  level: LogLevel
  levelDetail: string | null
  timestamp: string | null
  source: string | null
  sourceFull: string | null
  pid: string | null
  tid: string | null
  message: string
  payload: Record<string, unknown> | null
} | null {
  if (!/(?:^|\s)level=[^\s]+/i.test(trimmed) || !/(?:^|\s)(?:msg|message|time|ts)=/i.test(trimmed)) {
    return null
  }
  const pairs: Record<string, string> = {}
  const kvRe = /([A-Za-z0-9_.-]+)=("(?:[^"\\]|\\.)*"|\S+)/g
  let m: RegExpExecArray | null
  while ((m = kvRe.exec(trimmed)) !== null) {
    const key = m[1]
    let val = m[2]
    if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    }
    pairs[key] = val
  }
  const rawLvl = pairs.level ?? pairs.lvl ?? pairs.severity
  if (!rawLvl) return null
  const level = classifyLevelFromString(rawLvl)
  const levelDetail = extractLevelDetail(rawLvl, level)
  const timestamp = pairs.time ?? pairs.ts ?? pairs.timestamp ?? null
  const rawSrc = pairs.source ?? pairs.logger ?? pairs.component ?? pairs.target ?? pairs.module ?? null
  const srcInfo = rawSrc ? shortenSourcePath(rawSrc) : null
  const pid = pairs.pid ?? null
  const tid = pairs.tid ?? null
  const msgCore = pairs.msg ?? pairs.message ?? pairs.event ?? ''

  const extraPairs: Record<string, unknown> = {}
  const extraInline: string[] = []
  const skip = new Set(['level', 'lvl', 'severity', 'time', 'ts', 'timestamp', 'source', 'logger', 'component', 'target', 'module', 'pid', 'tid', 'msg', 'message', 'event'])
  for (const [k, v] of Object.entries(pairs)) {
    if (skip.has(k)) continue
    extraPairs[k] = v
    extraInline.push(`${k}=${v}`)
  }
  const message = msgCore
    ? extraInline.length > 0
      ? `${msgCore}  ${extraInline.join(' ')}`
      : msgCore
    : trimmed

  return {
    level,
    levelDetail,
    timestamp,
    source: srcInfo?.short || null,
    sourceFull: srcInfo && srcInfo.full !== srcInfo.short ? srcInfo.full : null,
    pid,
    tid,
    message,
    payload: Object.keys(extraPairs).length > 0 ? extraPairs : null
  }
}

function tryExtractTrailingJson(rest: string): Record<string, unknown> | null {
  const braceIdx = rest.indexOf('{')
  if (braceIdx >= 0 && rest.endsWith('}')) {
    try {
      const obj = JSON.parse(rest.slice(braceIdx))
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj as Record<string, unknown>
      }
    } catch {
      // ignore invalid trailing JSON
    }
  }
  return null
}

/** Pure parser for Chromium/glog, Windows CBS/DISM/MSI/SetupAPI, Python/Java/Rust/Go/Serilog, Syslog, Nginx/Apache, compiler diagnostics, stack traces, and JSONL/NDJSON. */
export function parseLogDocument(text: string): ParsedLogDocument {
  const lines = text.split(/\r?\n/)
  const entries: ParsedLogEntry[] = []
  const counts: Record<LogLevel, number> = { fatal: 0, error: 0, warn: 0, info: 0, debug: 0, trace: 0, other: 0 }
  let jsonLines = 0
  let nonEmpty = 0

  const pushEntry = (e: Omit<ParsedLogEntry, 'index' | 'stackFrames' | 'stackLines'>, stack: string[] = []): void => {
    const entry: ParsedLogEntry = {
      ...e,
      index: entries.length,
      stackFrames: stack,
      stackLines: stack
    }
    entries.push(entry)
    counts[entry.level]++
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed) continue
    nonEmpty++

    // Multi-line continuation & stack-trace grouping (prevents false OTHER explosion)
    if (entries.length > 0) {
      const prev = entries[entries.length - 1]
      const isErrFrame = isErrorStackFrame(raw)
      if (isErrFrame || isIndentedContinuation(raw, prev)) {
        prev.stackFrames.push(raw)
        if (isErrFrame && prev.level === 'other') {
          counts.other = Math.max(0, counts.other - 1)
          prev.level = 'error'
          counts.error++
        }
        continue
      }
    }

    const lineNum = i + 1

    // 1. JSONL / NDJSON
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          jsonLines++
          const obj = parsed as Record<string, unknown>
          const rawLvl = obj.level ?? obj.severity ?? obj.lvl ?? obj.log_level ?? obj.levelname ?? obj['@l'] ?? obj.severityText
          let level: LogLevel
          let levelDetail: string | null = null
          if (rawLvl != null) {
            const s = String(rawLvl)
            level = classifyLevelFromString(s)
            levelDetail = extractLevelDetail(s, level)
          } else {
            const det = detectLineLevel(trimmed)
            level = det.level
            levelDetail = det.detail
          }
          const rawTs = obj.timestamp ?? obj.time ?? obj.ts ?? obj['@timestamp'] ?? obj['@t'] ?? obj.date ?? obj.asctime
          const timestamp = rawTs != null ? String(rawTs) : null
          const rawSrc = obj.logger ?? obj.service ?? obj.component ?? obj.target ?? obj.module ?? obj.name ?? obj.SourceContext ?? obj.source
          const srcInfo = rawSrc != null ? shortenSourcePath(String(rawSrc)) : null
          const rawPid = obj.pid ?? obj.process ?? obj.proc_id
          const rawTid = obj.tid ?? obj.thread ?? obj.thread_id
          const rawMsg = obj.msg ?? obj.message ?? obj['@m'] ?? obj['@mt'] ?? obj.event ?? obj.error ?? obj.err
          const message = rawMsg != null ? String(rawMsg) : trimmed
          const rawStack = obj.stack ?? obj.stack_trace ?? obj.traceback ?? obj['@x']
          const frames = typeof rawStack === 'string' ? rawStack.split('\n').slice(1).filter(Boolean) : []
          pushEntry(
            {
              line: lineNum,
              level,
              levelDetail,
              timestamp,
              source: srcInfo?.short || null,
              sourceFull: srcInfo && srcInfo.full !== srcInfo.short ? srcInfo.full : null,
              pid: rawPid != null ? String(rawPid) : null,
              tid: rawTid != null ? String(rawTid) : null,
              message,
              raw,
              jsonPayload: obj
            },
            frames
          )
          continue
        }
      } catch {
        // Fall through
      }
    }

    // 2. Chromium / Electron / Chrome Updater: `[pid:tid:MMDD/HHMMSS.mmm:VERBOSE1:path\file.cc:509] msg`
    const chrM = CHROMIUM_LOG_RE.exec(trimmed)
    if (chrM) {
      const pid = chrM[1]
      const tid = chrM[2] ?? null
      const dateStr = chrM[3]
        ? `${chrM[3]}-${chrM[4]}-${chrM[5]} `
        : chrM[6]
          ? `${chrM[6]}-${chrM[7]} `
          : ''
      const frac = chrM[11] ? `.${chrM[11]}` : ''
      const timestamp = `${dateStr}${chrM[8]}:${chrM[9]}:${chrM[10]}${frac}`
      const rawTag = chrM[12].toUpperCase()
      const level = classifyLevelFromString(rawTag)
      const levelDetail = extractLevelDetail(rawTag, level)
      const srcInfo = shortenSourcePath(chrM[13])
      const message = chrM[14] || ''
      pushEntry({
        line: lineNum,
        level,
        levelDetail,
        timestamp,
        source: srcInfo.short || null,
        sourceFull: srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid,
        tid,
        message,
        raw,
        jsonPayload: tryExtractTrailingJson(message)
      })
      continue
    }

    // 3. Google glog: `I20261229 16:58:34.865123 23872 file.cc:509] msg`
    const glogM = GLOG_RE.exec(trimmed)
    if (glogM) {
      const tagMap: Record<string, { lvl: LogLevel; det: string | null }> = {
        I: { lvl: 'info', det: null },
        W: { lvl: 'warn', det: null },
        E: { lvl: 'error', det: null },
        F: { lvl: 'fatal', det: null },
        V: { lvl: 'trace', det: 'VLOG' }
      }
      const mapped = tagMap[glogM[1]] ?? { lvl: 'info', det: null }
      const rawDate = glogM[2]
      const fmtDate =
        rawDate.length === 8
          ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
          : `${rawDate.slice(0, 2)}-${rawDate.slice(2, 4)}`
      const srcInfo = shortenSourcePath(glogM[5])
      const message = glogM[6] || ''
      pushEntry({
        line: lineNum,
        level: mapped.lvl,
        levelDetail: mapped.det,
        timestamp: `${fmtDate} ${glogM[3]}`,
        source: srcInfo.short || null,
        sourceFull: srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid: glogM[4],
        tid: null,
        message,
        raw,
        jsonPayload: tryExtractTrailingJson(message)
      })
      continue
    }

    // 4. Windows CBS / DISM: `2026-12-29 11:40:01, Info                  CBS    msg`
    const cbsM = WIN_CBS_RE.exec(trimmed)
    if (cbsM) {
      const level = classifyLevelFromString(cbsM[2])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(cbsM[2], level),
        timestamp: cbsM[1],
        source: cbsM[3],
        sourceFull: null,
        pid: null,
        tid: null,
        message: cbsM[4],
        raw,
        jsonPayload: null
      })
      continue
    }

    // 5. Windows MSI Installer: `MSI (s) (A4:BC) [11:40:01:234]: msg`
    const msiM = WIN_MSI_RE.exec(trimmed)
    if (msiM) {
      const det = detectLineLevel(msiM[5])
      pushEntry({
        line: lineNum,
        level: det.level === 'other' ? 'info' : det.level,
        levelDetail: det.detail,
        timestamp: msiM[4],
        source: `MSI (${msiM[1]})`,
        sourceFull: null,
        pid: msiM[2],
        tid: msiM[3],
        message: msiM[5],
        raw,
        jsonPayload: null
      })
      continue
    }

    // 6. Windows SetupAPI
    const setupM = WIN_SETUPAPI_RE.exec(trimmed)
    if (setupM) {
      const sym = setupM[1]
      const level: LogLevel = sym === '!!!' ? 'error' : sym === '!' ? 'warn' : 'info'
      pushEntry({
        line: lineNum,
        level,
        levelDetail: null,
        timestamp: null,
        source: setupM[2] || 'SetupAPI',
        sourceFull: null,
        pid: null,
        tid: null,
        message: setupM[3],
        raw,
        jsonPayload: null
      })
      continue
    }

    // 7. RFC 5424 Syslog
    const rfcM = RFC5424_RE.exec(trimmed)
    if (rfcM) {
      const sev = Number(rfcM[1]) % 8
      const level: LogLevel = sev <= 2 ? 'fatal' : sev === 3 ? 'error' : sev === 4 ? 'warn' : sev <= 6 ? 'info' : 'debug'
      const levelDetail = sev === 0 ? 'EMERG' : sev === 1 ? 'ALERT' : sev === 2 ? 'CRIT' : sev === 5 ? 'NOTICE' : null
      pushEntry({
        line: lineNum,
        level,
        levelDetail,
        timestamp: rfcM[3] !== '-' ? rfcM[3] : null,
        source: rfcM[5] !== '-' ? rfcM[5] : rfcM[4] !== '-' ? rfcM[4] : null,
        sourceFull: null,
        pid: rfcM[6] !== '-' ? rfcM[6] : null,
        tid: null,
        message: rfcM[8],
        raw,
        jsonPayload: tryExtractTrailingJson(rfcM[8])
      })
      continue
    }

    // 8. Apache / Nginx Error & Access Logs
    const ngxM = NGINX_ERR_RE.exec(trimmed)
    if (ngxM) {
      const level = classifyLevelFromString(ngxM[2])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(ngxM[2], level),
        timestamp: ngxM[1],
        source: 'nginx',
        sourceFull: null,
        pid: ngxM[3],
        tid: ngxM[4],
        message: ngxM[5],
        raw,
        jsonPayload: null
      })
      continue
    }

    const apErrM = APACHE_ERR_RE.exec(trimmed)
    if (apErrM) {
      const level = classifyLevelFromString(apErrM[3])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(apErrM[3], level),
        timestamp: apErrM[1],
        source: apErrM[2] || 'apache',
        sourceFull: null,
        pid: apErrM[4] ?? null,
        tid: apErrM[5] ?? null,
        message: apErrM[6],
        raw,
        jsonPayload: null
      })
      continue
    }

    const clfM = ACCESS_CLF_RE.exec(trimmed)
    if (clfM) {
      const status = Number(clfM[5])
      const level: LogLevel = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info'
      pushEntry({
        line: lineNum,
        level,
        levelDetail: `HTTP ${status}`,
        timestamp: clfM[2],
        source: clfM[1],
        sourceFull: null,
        pid: null,
        tid: null,
        message: `${clfM[3]} ${clfM[4]} (${status}, ${clfM[6]} B)`,
        raw,
        jsonPayload: null
      })
      continue
    }

    // 9. Go slog / logfmt (`time=... level=... msg=...`)
    const logfmt = parseLogfmtLine(trimmed)
    if (logfmt) {
      pushEntry({
        line: lineNum,
        level: logfmt.level,
        levelDetail: logfmt.levelDetail,
        timestamp: logfmt.timestamp,
        source: logfmt.source,
        sourceFull: logfmt.sourceFull,
        pid: logfmt.pid,
        tid: logfmt.tid,
        message: logfmt.message,
        raw,
        jsonPayload: logfmt.payload
      })
      continue
    }

    // 10. .NET Serilog (`[16:58:34 INF]` / `2026-12-29 ... [WRN]`)
    const seriM = SERILOG_SHORT_RE.exec(trimmed) ?? SERILOG_TS_RE.exec(trimmed)
    if (seriM) {
      const level = classifyLevelFromString(seriM[2])
      const srcInfo = seriM[3] ? shortenSourcePath(seriM[3]) : null
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(seriM[2], level),
        timestamp: seriM[1],
        source: srcInfo?.short || null,
        sourceFull: srcInfo && srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid: null,
        tid: null,
        message: seriM[4],
        raw,
        jsonPayload: tryExtractTrailingJson(seriM[4])
      })
      continue
    }

    // 11. Rust `env_logger` & `tracing`
    const envLogM = RUST_ENV_LOGGER_RE.exec(trimmed) ?? RUST_TRACING_RE.exec(trimmed)
    if (envLogM) {
      const level = classifyLevelFromString(envLogM[2])
      const srcInfo = shortenSourcePath(envLogM[3])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(envLogM[2], level),
        timestamp: envLogM[1],
        source: srcInfo.short || null,
        sourceFull: srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid: null,
        tid: null,
        message: envLogM[4],
        raw,
        jsonPayload: tryExtractTrailingJson(envLogM[4])
      })
      continue
    }

    // 12. Java Log4j / Logback / SLF4J
    const jA = JAVA_LOG4J_A_RE.exec(trimmed)
    if (jA) {
      const level = classifyLevelFromString(jA[3])
      const srcInfo = shortenSourcePath(jA[4])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(jA[3], level),
        timestamp: jA[1],
        source: srcInfo.short || null,
        sourceFull: srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid: null,
        tid: jA[2],
        message: jA[5],
        raw,
        jsonPayload: tryExtractTrailingJson(jA[5])
      })
      continue
    }
    const jB = JAVA_LOG4J_B_RE.exec(trimmed)
    if (jB) {
      const level = classifyLevelFromString(jB[2])
      const srcInfo = shortenSourcePath(jB[4])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(jB[2], level),
        timestamp: jB[1],
        source: srcInfo.short || null,
        sourceFull: srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid: null,
        tid: jB[3],
        message: jB[5],
        raw,
        jsonPayload: tryExtractTrailingJson(jB[5])
      })
      continue
    }

    // 13. Python `logging`
    const pyDash = PY_DASH_LOG_RE.exec(trimmed)
    if (pyDash) {
      const level = classifyLevelFromString(pyDash[3])
      const srcInfo = shortenSourcePath(pyDash[2])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(pyDash[3], level),
        timestamp: pyDash[1],
        source: srcInfo.short || null,
        sourceFull: srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid: null,
        tid: null,
        message: pyDash[4],
        raw,
        jsonPayload: tryExtractTrailingJson(pyDash[4])
      })
      continue
    }
    const pyCol = PY_COLON_LOG_RE.exec(trimmed)
    if (pyCol) {
      const level = classifyLevelFromString(pyCol[1])
      const srcInfo = shortenSourcePath(pyCol[2])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: extractLevelDetail(pyCol[1], level),
        timestamp: null,
        source: srcInfo.short || null,
        sourceFull: srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid: null,
        tid: null,
        message: pyCol[3].trim(),
        raw,
        jsonPayload: tryExtractTrailingJson(pyCol[3].trim())
      })
      continue
    }

    // 14. BSD Syslog / journald (`Dec 29 16:58:34 host sshd[1234]: msg`)
    const bsdM = BSD_SYSLOG_RE.exec(trimmed)
    if (bsdM) {
      const det = detectLineLevel(bsdM[4])
      pushEntry({
        line: lineNum,
        level: det.level === 'other' ? 'info' : det.level,
        levelDetail: det.detail,
        timestamp: bsdM[1],
        source: bsdM[2],
        sourceFull: null,
        pid: bsdM[3] ?? null,
        tid: null,
        message: bsdM[4],
        raw,
        jsonPayload: tryExtractTrailingJson(bsdM[4])
      })
      continue
    }

    // 15. MSBuild / Cargo / Clang / Rustc / TS compiler diagnostics
    const compM = COMPILER_DIAG_RE.exec(trimmed)
    if (compM) {
      const fullLoc = `${compM[1]}:${compM[2] ?? compM[3]}`
      const srcInfo = shortenSourcePath(fullLoc)
      const level = classifyLevelFromString(compM[4])
      const code = compM[5] ? `[${compM[5]}] ` : ''
      pushEntry({
        line: lineNum,
        level,
        levelDetail: compM[5] || null,
        timestamp: null,
        source: srcInfo.short,
        sourceFull: srcInfo.full !== srcInfo.short ? srcInfo.full : null,
        pid: null,
        tid: null,
        message: `${code}${compM[6]}`,
        raw,
        jsonPayload: null
      })
      continue
    }
    const cargoM = CARGO_BARE_DIAG_RE.exec(trimmed)
    if (cargoM) {
      const level = classifyLevelFromString(cargoM[1])
      pushEntry({
        line: lineNum,
        level,
        levelDetail: cargoM[2] || null,
        timestamp: null,
        source: 'compiler',
        sourceFull: null,
        pid: null,
        tid: null,
        message: cargoM[3],
        raw,
        jsonPayload: null
      })
      continue
    }

    // 16. Generic timestamp + level + [source] + message fallback
    let rest = trimmed
    let timestamp: string | null = null
    let source: string | null = null
    let sourceFull: string | null = null

    const tsM = ISO_TS_RE.exec(rest) ?? SYSLOG_TS_RE.exec(rest) ?? SHORT_TS_RE.exec(rest)
    if (tsM) {
      timestamp = tsM[1]
      rest = rest.slice(tsM[0].length)
    } else {
      const apM = APACHE_TS_RE.exec(rest)
      if (apM) timestamp = apM[1]
    }
    const det = detectLineLevel(trimmed)
    let level = det.level
    let levelDetail = det.detail
    const lvlStrip = GENERIC_LEVEL_STRIP_RE.exec(rest)
    if (lvlStrip) {
      level = classifyLevelFromString(lvlStrip[1])
      levelDetail = extractLevelDetail(lvlStrip[1], level)
      rest = rest.slice(lvlStrip[0].length)
    }
    const srcM = /^\[([A-Za-z0-9_.:/@\\ -]{1,48})\]\s*/.exec(rest)
    if (srcM) {
      const srcInfo = shortenSourcePath(srcM[1])
      source = srcInfo.short
      sourceFull = srcInfo.full !== srcInfo.short ? srcInfo.full : null
      rest = rest.slice(srcM[0].length)
    }
    const jsonPayload = tryExtractTrailingJson(rest)
    const message = rest || trimmed

    pushEntry({
      line: lineNum,
      level,
      levelDetail,
      timestamp,
      source,
      sourceFull,
      pid: null,
      tid: null,
      message,
      raw,
      jsonPayload
    })
  }

  const bucketCount = Math.min(BUCKET_COUNT, Math.max(1, entries.length))
  const buckets: ParsedLogDocument['buckets'] = []
  if (entries.length > 0) {
    const perBucket = entries.length / bucketCount
    for (let b = 0; b < bucketCount; b++) {
      const start = Math.floor(b * perBucket)
      const end = Math.min(entries.length, Math.floor((b + 1) * perBucket))
      let errors = 0
      let warns = 0
      for (let k = start; k < end; k++) {
        const lvl = entries[k].level
        if (lvl === 'fatal' || lvl === 'error') errors++
        else if (lvl === 'warn') warns++
      }
      buckets.push({ total: Math.max(0, end - start), errors, warns, startIdx: start })
    }
  }

  return { entries, counts, totalLines: lines.length, isJsonl: nonEmpty > 0 && jsonLines / nonEmpty >= 0.6, buckets }
}

// ── 2. Structured Config & Data Inspector Parser ─────────────────────────────

export type ConfigFormat = 'json' | 'yaml' | 'toml' | 'ini' | 'reg' | 'env' | 'xml' | 'plist'

export interface ConfigTreeNode {
  key: string
  path: string
  valueType: 'object' | 'array' | 'section' | 'string' | 'number' | 'boolean' | 'null'
  value: string | null
  line?: number
  duplicate?: boolean
  sensitive?: boolean
  children?: ConfigTreeNode[]
}

export interface ParsedConfigData {
  format: ConfigFormat
  formatLabel: string
  nodes: ConfigTreeNode[]
  totalKeys: number
  sections: number
  duplicates: string[]
  error?: string
}

const SENSITIVE_KEY_RE =
  /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth|credential|dsn|connection[_-]?string)/i

export function detectConfigFormat(path: string, langId?: string): ConfigFormat | null {
  const lower = basename(path).toLowerCase()
  const ext = extensionOf(path)
  if (lower === '.env' || lower.startsWith('.env.') || ext === 'env' || langId === 'dotenv') return 'env'
  if (ext === 'reg') return 'reg'
  if (
    ext === 'ini' || ext === 'cfg' || ext === 'conf' || ext === 'inf' || ext === 'properties' ||
    lower === '.editorconfig' || lower === '.gitconfig' || lower === '.npmrc' || langId === 'ini'
  ) return 'ini'
  if (ext === 'toml' || lower === 'cargo.lock' || lower === 'pipfile' || langId === 'toml') return 'toml'
  if (ext === 'yaml' || ext === 'yml' || langId === 'yaml') return 'yaml'
  if (ext === 'json' || ext === 'jsonc' || ext === 'json5' || langId === 'json' || langId === 'jsonc') return 'json'
  if (ext === 'plist') return 'plist'
  if (ext === 'xml' || ext === 'csproj' || ext === 'xaml' || ext === 'xsd' || langId === 'xml') return 'xml'
  return null
}

function inferPrimitiveType(val: string): 'number' | 'boolean' | 'null' | 'string' {
  const t = val.trim()
  if (/^(?:true|false|yes|no|on|off)$/i.test(t)) return 'boolean'
  if (/^(?:null|none|~)$/i.test(t)) return 'null'
  if (/^[+-]?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)$/.test(t)) return 'number'
  return 'string'
}

function unknownToNode(key: string, path: string, val: unknown): ConfigTreeNode {
  const sensitive = SENSITIVE_KEY_RE.test(key)
  if (val === null || val === undefined) return { key, path, valueType: 'null', value: 'null', sensitive }
  if (Array.isArray(val)) {
    const children = val.map((item, idx) => unknownToNode(`[${idx}]`, path ? `${path}[${idx}]` : `[${idx}]`, item))
    return { key, path, valueType: 'array', value: `[${children.length}]`, children }
  }
  if (typeof val === 'object') {
    const children = Object.entries(val as Record<string, unknown>).map(([k, v]) =>
      unknownToNode(k, path ? `${path}.${k}` : k, v)
    )
    return { key, path, valueType: 'object', value: `{${children.length}}`, children }
  }
  if (typeof val === 'boolean') return { key, path, valueType: 'boolean', value: String(val), sensitive }
  if (typeof val === 'number') return { key, path, valueType: 'number', value: String(val), sensitive }
  return { key, path, valueType: 'string', value: String(val), sensitive }
}

function valueToTreeNodes(val: unknown, parentPath = ''): ConfigTreeNode[] {
  if (val === null || val === undefined) return []
  if (Array.isArray(val)) return val.map((item, idx) => unknownToNode(`[${idx}]`, parentPath ? `${parentPath}[${idx}]` : `[${idx}]`, item))
  if (typeof val === 'object') return Object.entries(val as Record<string, unknown>).map(([k, v]) => unknownToNode(k, parentPath ? `${parentPath}.${k}` : k, v))
  return [unknownToNode('value', parentPath || 'value', val)]
}

function countTreeStats(nodes: ConfigTreeNode[]): { totalKeys: number; sections: number } {
  let totalKeys = 0
  let sections = 0
  const walk = (list: ConfigTreeNode[]): void => {
    for (const n of list) {
      if (n.children && n.children.length > 0) { sections++; walk(n.children) }
      else totalKeys++
    }
  }
  walk(nodes)
  return { totalKeys, sections }
}

export function parseStructuredConfig(text: string, format: ConfigFormat): ParsedConfigData {
  if (!text.trim()) return { format, formatLabel: format.toUpperCase(), nodes: [], totalKeys: 0, sections: 0, duplicates: [] }

  if (format === 'ini' || format === 'env' || format === 'reg') {
    const lines = text.split(/\r?\n/)
    const rootNodes: ConfigTreeNode[] = []
    const sectionMap = new Map<string, ConfigTreeNode>()
    const seenKeys = new Map<string, Set<string>>([['', new Set()]])
    const duplicates: string[] = []
    let currentSection = ''
    let currentList = rootNodes

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (!trimmed || trimmed.startsWith('#') || (format !== 'env' && trimmed.startsWith(';'))) continue
      if (format === 'reg' && /^(?:Windows Registry Editor Version|REGEDIT4)/i.test(trimmed)) continue
      if (format !== 'env' && trimmed.startsWith('[') && trimmed.endsWith(']')) {
        const secName = trimmed.slice(1, -1).trim()
        currentSection = secName
        const secKey = secName.toLowerCase()
        let secNode = sectionMap.get(secKey)
        if (!secNode) {
          secNode = { key: secName, path: `[${secName}]`, valueType: 'section', value: null, line: i + 1, children: [] }
          sectionMap.set(secKey, secNode)
          rootNodes.push(secNode)
          seenKeys.set(secKey, new Set())
        }
        currentList = secNode.children!
        continue
      }
      const body = format === 'env' ? trimmed.replace(/^export\s+/, '') : trimmed
      const eqIdx = body.indexOf('=')
      if (eqIdx <= 0) continue
      const rawKey = body.slice(0, eqIdx).trim().replace(/^"|"$/g, '')
      let rawVal = body.slice(eqIdx + 1).trim()
      if (format === 'reg') {
        while (rawVal.endsWith('\\') && i + 1 < lines.length) rawVal = rawVal.slice(0, -1) + lines[++i].trim()
      }
      if ((rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) || (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)) {
        rawVal = rawVal.slice(1, -1)
      }
      const secLookup = currentSection.toLowerCase()
      const seen = seenKeys.get(secLookup) ?? new Set<string>()
      const kNorm = format === 'env' ? rawKey : rawKey.toLowerCase()
      const isDup = seen.has(kNorm)
      if (isDup) duplicates.push(currentSection ? `[${currentSection}].${rawKey}` : rawKey)
      else { seen.add(kNorm); seenKeys.set(secLookup, seen) }

      let valDisplay = rawVal
      let valueType: ConfigTreeNode['valueType'] = inferPrimitiveType(rawVal)
      if (format === 'reg' && /^dword:([0-9a-fA-F]+)$/i.test(rawVal)) {
        const hex = rawVal.slice(6)
        valDisplay = `0x${hex.toLowerCase()} (${Number.parseInt(hex, 16)})`
        valueType = 'number'
      }
      currentList.push({
        key: rawKey,
        path: currentSection ? `${currentSection}.${rawKey}` : rawKey,
        valueType,
        value: valDisplay,
        line: i + 1,
        duplicate: isDup,
        sensitive: SENSITIVE_KEY_RE.test(rawKey)
      })
    }
    for (const s of sectionMap.values()) s.value = `${s.children?.length ?? 0} keys`
    const stats = countTreeStats(rootNodes)
    return { format, formatLabel: format === 'env' ? '.env' : format === 'reg' ? 'Windows Registry' : 'INI Config', nodes: rootNodes, totalKeys: stats.totalKeys, sections: sectionMap.size, duplicates }
  }

  if (format === 'toml') {
    const lines = text.split(/\r?\n/)
    const rootNodes: ConfigTreeNode[] = []
    const sections = new Map<string, ConfigTreeNode>()
    const seenBySection = new Map<string, Set<string>>([['', new Set()]])
    const duplicates: string[] = []
    let curSection = ''
    let curList = rootNodes
    let arrayCounter = 0

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const hdrM = /^(\[\[?)([^\]]+)(\]\]?)/.exec(trimmed)
      if (hdrM) {
        const isArr = hdrM[1] === '[['
        const name = hdrM[2].trim()
        const key = isArr ? `${name}[${arrayCounter++}]` : name
        curSection = key
        const node: ConfigTreeNode = { key: isArr ? `[[${name}]]` : `[${name}]`, path: key, valueType: isArr ? 'array' : 'section', value: null, line: i + 1, children: [] }
        if (!isArr && sections.has(name)) { node.duplicate = true; duplicates.push(`[${name}]`) }
        sections.set(key, node)
        seenBySection.set(key, new Set())
        rootNodes.push(node)
        curList = node.children!
        continue
      }
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx <= 0) continue
      const rawKey = trimmed.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '')
      let rawVal = trimmed.slice(eqIdx + 1).replace(/\s+#.*$/, '').trim()
      if ((rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) || (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)) rawVal = rawVal.slice(1, -1)
      const seen = seenBySection.get(curSection)!
      const isDup = seen.has(rawKey)
      if (isDup) duplicates.push(curSection ? `${curSection}.${rawKey}` : rawKey)
      else seen.add(rawKey)
      curList.push({
        key: rawKey,
        path: curSection ? `${curSection}.${rawKey}` : rawKey,
        valueType: rawVal.startsWith('[') ? 'array' : rawVal.startsWith('{') ? 'object' : inferPrimitiveType(rawVal),
        value: rawVal,
        line: i + 1,
        duplicate: isDup,
        sensitive: SENSITIVE_KEY_RE.test(rawKey)
      })
    }
    for (const s of sections.values()) s.value = `${s.children?.length ?? 0} keys`
    const stats = countTreeStats(rootNodes)
    return { format: 'toml', formatLabel: 'TOML', nodes: rootNodes, totalKeys: stats.totalKeys, sections: sections.size, duplicates }
  }

  if (format === 'xml' || format === 'plist') {
    const isPlist = format === 'plist'
    const root: ConfigTreeNode = { key: 'root', path: '', valueType: 'object', value: null, children: [] }
    const stack: ConfigTreeNode[] = [root]
    const tokenRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z][\w:-]*)\s*>|<([A-Za-z][\w:-]*)([^>]*?)(\/?)>|([^<]+)/g
    let m: RegExpExecArray | null
    let pendingPlistKey: string | null = null
    while ((m = tokenRe.exec(text)) !== null) {
      const parent = stack[stack.length - 1]
      if (m[1] !== undefined) { const txt = m[1].trim(); if (txt && parent !== root) parent.value = (parent.value ?? '') + txt; continue }
      if (m[2]) {
        if (isPlist && m[2].toLowerCase() === 'key' && parent !== root) {
          pendingPlistKey = parent.value?.trim() || null
          stack.pop()
          stack[stack.length - 1]?.children?.pop()
          continue
        }
        if (stack.length > 1) stack.pop()
        continue
      }
      if (m[3]) {
        const tag = m[3]
        const selfClose = m[5] === '/'
        const label = isPlist && pendingPlistKey ? pendingPlistKey : tag
        pendingPlistKey = null
        const path = parent.path ? `${parent.path}.${label}` : label
        const node: ConfigTreeNode = {
          key: label,
          path,
          valueType: isPlist && (tag === 'true' || tag === 'false') ? 'boolean' : 'object',
          value: isPlist && (tag === 'true' || tag === 'false') ? tag : null,
          children: []
        }
        const attrRe = /([A-Za-z][\w:-]*)\s*=\s*(["'])([^"']*)\2/g
        let am: RegExpExecArray | null
        while ((am = attrRe.exec(m[4] ?? '')) !== null) {
          node.children!.push({ key: `@${am[1]}`, path: `${path}.@${am[1]}`, valueType: inferPrimitiveType(am[3]), value: am[3] })
        }
        parent.children!.push(node)
        if (!selfClose) stack.push(node)
        continue
      }
      if (m[6]) {
        const txt = m[6].trim()
        if (txt && parent !== root) {
          parent.value = txt
          if (!parent.children || parent.children.length === 0) parent.valueType = inferPrimitiveType(txt)
        }
      }
    }
    const clean = (list: ConfigTreeNode[]): void => {
      for (const n of list) {
        if (n.children && n.children.length === 0) { delete n.children; if (n.valueType === 'object' && n.value == null) n.value = '' }
        else if (n.children) { clean(n.children); if (!n.value) n.value = `${n.children.length} items` }
      }
    }
    const nodes = root.children ?? []
    clean(nodes)
    const stats = countTreeStats(nodes)
    return { format, formatLabel: isPlist ? 'Apple Plist' : 'XML', nodes, totalKeys: stats.totalKeys, sections: stats.sections, duplicates: [] }
  }

  if (format === 'json') {
    try {
      const nodes = valueToTreeNodes(JSON.parse(stripComments(text)))
      const stats = countTreeStats(nodes)
      return { format: 'json', formatLabel: 'JSON', nodes, totalKeys: stats.totalKeys, sections: stats.sections, duplicates: [] }
    } catch (err) {
      return { format: 'json', formatLabel: 'JSON', nodes: [], totalKeys: 0, sections: 0, duplicates: [], error: err instanceof Error ? err.message : String(err) }
    }
  }

  try {
    const docs = parseAllDocuments(text, { prettyErrors: false })
    const firstErr = docs.find((d) => d.errors.length > 0)?.errors[0]
    const nodes = docs.length === 1 ? valueToTreeNodes(docs[0].toJSON()) : docs.map((d, idx) => unknownToNode(`Document #${idx + 1}`, `doc[${idx}]`, d.toJSON()))
    const stats = countTreeStats(nodes)
    return { format: 'yaml', formatLabel: 'YAML', nodes, totalKeys: stats.totalKeys, sections: stats.sections, duplicates: [], error: firstErr?.message.split('\n')[0] }
  } catch (err) {
    return { format: 'yaml', formatLabel: 'YAML', nodes: [], totalKeys: 0, sections: 0, duplicates: [], error: err instanceof Error ? err.message : String(err) }
  }
}

// ── 3. Certificate & Key ASN.1 / X.509 Parser ────────────────────────────────

interface Asn1Node {
  tag: number
  constructed: boolean
  headerLen: number
  offset: number
  length: number
  bytes: Uint8Array
  children?: Asn1Node[]
}

export interface ParsedCertBlock {
  kind: 'certificate' | 'csr' | 'public-key' | 'private-key' | 'pkcs7' | 'unknown'
  pemLabel: string
  der: Uint8Array
  version?: string
  serialNumber?: string
  signatureAlgorithm?: string
  issuer?: Record<string, string>
  subject?: Record<string, string>
  notBefore?: Date | null
  notAfter?: Date | null
  publicKeyAlgorithm?: string
  publicKeyBits?: number | null
  sans: string[]
  isCa?: boolean | null
  keyUsages: string[]
  extKeyUsages: string[]
  rawPem?: string
  parseError?: string
}

const OID_MAP: Record<string, string> = {
  '2.5.4.3': 'CN', '2.5.4.6': 'C', '2.5.4.7': 'L', '2.5.4.8': 'ST', '2.5.4.10': 'O', '2.5.4.11': 'OU',
  '1.2.840.113549.1.9.1': 'emailAddress', '1.2.840.113549.1.1.1': 'RSA',
  '1.2.840.113549.1.1.5': 'sha1WithRSAEncryption', '1.2.840.113549.1.1.11': 'sha256WithRSAEncryption',
  '1.2.840.113549.1.1.12': 'sha384WithRSAEncryption', '1.2.840.113549.1.1.13': 'sha512WithRSAEncryption',
  '1.2.840.113549.1.1.10': 'RSASSA-PSS', '1.2.840.10045.2.1': 'EC',
  '1.2.840.10045.3.1.7': 'P-256 (prime256v1)', '1.3.132.0.34': 'P-384 (secp384r1)', '1.3.132.0.35': 'P-521 (secp521r1)',
  '1.2.840.10045.4.3.2': 'ecdsa-with-SHA256', '1.2.840.10045.4.3.3': 'ecdsa-with-SHA384', '1.2.840.10045.4.3.4': 'ecdsa-with-SHA512',
  '1.3.101.112': 'Ed25519', '1.3.101.113': 'Ed448',
  '2.5.29.15': 'keyUsage', '2.5.29.17': 'subjectAltName', '2.5.29.19': 'basicConstraints', '2.5.29.37': 'extKeyUsage',
  '1.3.6.1.5.5.7.3.1': 'Server Auth (TLS)', '1.3.6.1.5.5.7.3.2': 'Client Auth',
  '1.3.6.1.5.5.7.3.3': 'Code Signing', '1.3.6.1.5.5.7.3.4': 'Email Protection', '1.3.6.1.5.5.7.3.8': 'Time Stamping'
}
const KEY_USAGE_BITS = ['Digital Signature', 'Content Commitment', 'Key Encipherment', 'Data Encipherment', 'Key Agreement', 'Key Cert Sign', 'CRL Sign', 'Encipher Only', 'Decipher Only']

function parseAsn1(buf: Uint8Array, offset = 0, limit = buf.length): Asn1Node | null {
  if (offset >= limit) return null
  const tag = buf[offset]
  const constructed = (tag & 0x20) !== 0
  let pos = offset + 1
  if (pos >= limit) return null
  let length = buf[pos++]
  if (length & 0x80) {
    const numBytes = length & 0x7f
    if (numBytes === 0 || numBytes > 4 || pos + numBytes > limit) return null
    length = 0
    for (let i = 0; i < numBytes; i++) length = (length << 8) | buf[pos++]
  }
  if (pos + length > limit) return null
  const headerLen = pos - offset
  const bytes = buf.subarray(pos, pos + length)
  const node: Asn1Node = { tag, constructed, headerLen, offset, length, bytes }
  if (constructed) {
    const children: Asn1Node[] = []
    let cPos = pos
    const end = pos + length
    while (cPos < end) {
      const child = parseAsn1(buf, cPos, end)
      if (!child) break
      children.push(child)
      cPos += child.headerLen + child.length
    }
    node.children = children
  }
  return node
}

function decodeOid(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  const parts: number[] = [Math.floor(bytes[0] / 40), bytes[0] % 40]
  let val = 0
  for (let i = 1; i < bytes.length; i++) {
    val = (val << 7) | (bytes[i] & 0x7f)
    if ((bytes[i] & 0x80) === 0) { parts.push(val); val = 0 }
  }
  return parts.join('.')
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

export function toHexColons(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':')
}

function decodeBase64Bytes(raw: string): Uint8Array {
  const clean = raw.replace(/[^A-Za-z0-9+/=]/g, '')
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(clean, 'base64'))
  const bin = atob(clean)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function decodeAsn1Time(node: Asn1Node): Date | null {
  const s = decodeUtf8(node.bytes).trim()
  if (node.tag === 0x17) {
    const m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z?$/.exec(s)
    if (!m) return null
    const yy = Number(m[1])
    return new Date(Date.UTC(yy >= 50 ? 1900 + yy : 2000 + yy, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || '0')))
  }
  if (node.tag === 0x18) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/.exec(s)
    if (!m) return null
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || '0')))
  }
  return null
}

function parseDn(node: Asn1Node): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rdn of node.children ?? []) {
    for (const atv of rdn.children ?? []) {
      const kids = atv.children ?? []
      if (kids.length >= 2 && kids[0].tag === 0x06) {
        const oid = decodeOid(kids[0].bytes)
        const key = OID_MAP[oid] ?? oid
        const val = decodeUtf8(kids[1].bytes)
        out[key] = out[key] ? `${out[key]}, ${val}` : val
      }
    }
  }
  return out
}

function parseSpki(spki: Asn1Node): { algo: string; bits: number | null } {
  const kids = spki.children ?? []
  if (kids.length < 2) return { algo: 'Unknown', bits: null }
  const algKids = kids[0].children ?? []
  const oid = algKids[0]?.tag === 0x06 ? decodeOid(algKids[0].bytes) : ''
  const paramOid = algKids[1]?.tag === 0x06 ? decodeOid(algKids[1].bytes) : ''
  const algoBase = OID_MAP[oid] ?? (oid || 'Unknown')
  const curve = paramOid ? OID_MAP[paramOid] : undefined
  const bitStr = kids[1].bytes
  if (algoBase === 'RSA' && bitStr.length > 2) {
    const inner = parseAsn1(bitStr.subarray(1))
    const mod = inner?.children?.[0]?.bytes
    if (mod) return { algo: 'RSA', bits: (mod[0] === 0 ? mod.length - 1 : mod.length) * 8 }
  }
  if (algoBase === 'EC') {
    const bits = curve?.includes('256') ? 256 : curve?.includes('384') ? 384 : curve?.includes('521') ? 521 : null
    return { algo: curve ? `ECDSA (${curve})` : 'ECDSA', bits }
  }
  if (algoBase === 'Ed25519') return { algo: 'Ed25519', bits: 256 }
  if (algoBase === 'Ed448') return { algo: 'Ed448', bits: 448 }
  return { algo: algoBase, bits: bitStr.length > 1 ? (bitStr.length - 1) * 8 : null }
}

function decodeDerCertificate(der: Uint8Array, pemLabel = 'CERTIFICATE', rawPem?: string): ParsedCertBlock {
  const base: ParsedCertBlock = { kind: 'certificate', pemLabel, der, sans: [], keyUsages: [], extKeyUsages: [], rawPem }
  const root = parseAsn1(der)
  if (!root || root.tag !== 0x30 || !root.children || root.children.length < 3) {
    base.parseError = 'Not a valid ASN.1 DER X.509 certificate structure'
    return base
  }
  const tbs = root.children[0]
  if (root.children[1]?.children?.[0]?.tag === 0x06) {
    const oid = decodeOid(root.children[1].children[0].bytes)
    base.signatureAlgorithm = OID_MAP[oid] ?? oid
  }
  const fields = tbs.children ?? []
  let idx = 0
  if (fields[idx]?.tag === 0xa0) { base.version = `v${(fields[idx].children?.[0]?.bytes?.[0] ?? 0) + 1}`; idx++ }
  else base.version = 'v1'
  if (fields[idx]?.tag === 0x02) { base.serialNumber = toHexColons(fields[idx].bytes); idx++ }
  if (fields[idx]?.tag === 0x30) idx++
  if (fields[idx]?.tag === 0x30) { base.issuer = parseDn(fields[idx]); idx++ }
  if (fields[idx]?.tag === 0x30 && (fields[idx].children?.length ?? 0) >= 2) {
    base.notBefore = decodeAsn1Time(fields[idx].children![0])
    base.notAfter = decodeAsn1Time(fields[idx].children![1])
    idx++
  }
  if (fields[idx]?.tag === 0x30) { base.subject = parseDn(fields[idx]); idx++ }
  if (fields[idx]?.tag === 0x30) {
    const pk = parseSpki(fields[idx])
    base.publicKeyAlgorithm = pk.algo
    base.publicKeyBits = pk.bits
    idx++
  }
  for (let k = idx; k < fields.length; k++) {
    if (fields[k].tag !== 0xa3) continue
    for (const ext of fields[k].children?.[0]?.children ?? []) {
      const kids = ext.children ?? []
      if (kids.length < 2 || kids[0].tag !== 0x06) continue
      const oid = decodeOid(kids[0].bytes)
      const valNode = kids[kids.length - 1]
      if (valNode.tag !== 0x04) continue
      if (oid === '2.5.29.17') {
        const inner = parseAsn1(valNode.bytes)
        for (const name of inner?.children ?? []) {
          const tagNum = name.tag & 0x1f
          if (tagNum === 2) base.sans.push(`DNS:${decodeUtf8(name.bytes)}`)
          else if (tagNum === 1) base.sans.push(`Email:${decodeUtf8(name.bytes)}`)
          else if (tagNum === 6) base.sans.push(`URI:${decodeUtf8(name.bytes)}`)
          else if (tagNum === 7 && name.bytes.length === 4) base.sans.push(`IP:${Array.from(name.bytes).join('.')}`)
        }
      } else if (oid === '2.5.29.19') {
        const first = parseAsn1(valNode.bytes)?.children?.[0]
        base.isCa = first?.tag === 0x01 ? first.bytes[0] !== 0 : false
      } else if (oid === '2.5.29.15') {
        const inner = parseAsn1(valNode.bytes)
        if (inner && inner.tag === 0x03 && inner.bytes.length >= 2) {
          for (let bit = 0; bit < 8; bit++) if (inner.bytes[1] & (0x80 >> bit)) base.keyUsages.push(KEY_USAGE_BITS[bit])
          if ((inner.bytes[2] ?? 0) & 0x80) base.keyUsages.push(KEY_USAGE_BITS[8])
        }
      } else if (oid === '2.5.29.37') {
        for (const eku of parseAsn1(valNode.bytes)?.children ?? []) {
          if (eku.tag === 0x06) { const o = decodeOid(eku.bytes); base.extKeyUsages.push(OID_MAP[o] ?? o) }
        }
      }
    }
  }
  return base
}

export function parseCertificateInput(input: string | Uint8Array): ParsedCertBlock[] {
  if (typeof input === 'string') {
    const pemRe = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g
    const blocks: ParsedCertBlock[] = []
    let m: RegExpExecArray | null
    while ((m = pemRe.exec(input)) !== null) {
      const label = m[1].trim()
      const der = decodeBase64Bytes(m[2])
      if (label.includes('CERTIFICATE REQUEST')) {
        const root = parseAsn1(der)
        const cri = root?.children?.[0]
        const pk = cri?.children?.[2] ? parseSpki(cri.children[2]) : { algo: 'Unknown', bits: null }
        blocks.push({
          kind: 'csr',
          pemLabel: label,
          der,
          version: `v${(cri?.children?.[0]?.bytes?.[0] ?? 0) + 1}`,
          subject: cri?.children?.[1] ? parseDn(cri.children[1]) : undefined,
          publicKeyAlgorithm: pk.algo,
          publicKeyBits: pk.bits,
          sans: [],
          keyUsages: [],
          extKeyUsages: [],
          rawPem: m[0]
        })
      } else if (label.includes('CERTIFICATE') && !label.includes('CRL')) {
        blocks.push(decodeDerCertificate(der, label, m[0]))
      } else if (label.includes('PUBLIC KEY')) {
        const spki = parseAsn1(der)
        const pk = spki ? parseSpki(spki) : { algo: label, bits: null }
        blocks.push({ kind: 'public-key', pemLabel: label, der, publicKeyAlgorithm: pk.algo, publicKeyBits: pk.bits, sans: [], keyUsages: [], extKeyUsages: [], rawPem: m[0] })
      } else if (label.includes('PRIVATE KEY')) {
        blocks.push({ kind: 'private-key', pemLabel: label, der, publicKeyAlgorithm: label, sans: [], keyUsages: [], extKeyUsages: [], rawPem: m[0] })
      } else {
        blocks.push({ kind: label.includes('PKCS7') ? 'pkcs7' : 'unknown', pemLabel: label, der, sans: [], keyUsages: [], extKeyUsages: [], rawPem: m[0] })
      }
    }
    return blocks
  }
  const head = decodeUtf8(input.subarray(0, Math.min(input.length, 64)))
  if (head.includes('-----BEGIN ')) return parseCertificateInput(decodeUtf8(input))
  return [decodeDerCertificate(input, 'DER CERTIFICATE')]
}

// ── 4. EML / ICS / VCF Parsers ───────────────────────────────────────────────

export interface EmlAttachment {
  filename: string
  contentType: string
  bytes: Uint8Array
}

export interface ParsedEml {
  subject: string
  from: string
  to: string
  cc: string
  date: string
  messageId: string
  headers: Array<{ name: string; value: string }>
  textBody: string | null
  htmlBody: string | null
  attachments: EmlAttachment[]
}

function decodeQuotedPrintable(raw: string): string {
  const joined = raw.replace(/=\r?\n/g, '')
  const bytes: number[] = []
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(joined.slice(i + 1, i + 3), 16))
      i += 2
    } else bytes.push(joined.charCodeAt(i) & 0xff)
  }
  return decodeUtf8(new Uint8Array(bytes))
}

function decodeRfc2047(raw: string): string {
  return raw.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_all, charset: string, enc: string, payload: string) => {
    try {
      const bytes =
        enc.toUpperCase() === 'B'
          ? decodeBase64Bytes(payload)
          : (() => {
              const qp = payload.replace(/_/g, ' ')
              const arr: number[] = []
              for (let i = 0; i < qp.length; i++) {
                if (qp[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(qp.slice(i + 1, i + 3))) {
                  arr.push(Number.parseInt(qp.slice(i + 1, i + 3), 16)); i += 2
                } else arr.push(qp.charCodeAt(i) & 0xff)
              }
              return new Uint8Array(arr)
            })()
      return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes)
    } catch { return payload }
  })
}

export function parseEml(raw: string): ParsedEml {
  const split = (s: string) => {
    const m = /\r?\n\r?\n/.exec(s)
    return m ? { h: s.slice(0, m.index), b: s.slice(m.index + m[0].length) } : { h: s, b: '' }
  }
  const parseHdrs = (hText: string) => {
    const out: Array<{ name: string; value: string }> = []
    for (const line of hText.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
      const idx = line.indexOf(':')
      if (idx > 0) out.push({ name: line.slice(0, idx).trim(), value: decodeRfc2047(line.slice(idx + 1).trim()) })
    }
    return out
  }
  const getH = (hdrs: Array<{ name: string; value: string }>, k: string) =>
    hdrs.find((x) => x.name.toLowerCase() === k.toLowerCase())?.value ?? ''

  const top = split(raw)
  const headers = parseHdrs(top.h)
  let textBody: string | null = null
  let htmlBody: string | null = null
  const attachments: EmlAttachment[] = []

  const walk = (pHdrs: Array<{ name: string; value: string }>, pBody: string): void => {
    const ct = getH(pHdrs, 'content-type') || 'text/plain; charset=utf-8'
    const cd = getH(pHdrs, 'content-disposition')
    const cte = getH(pHdrs, 'content-transfer-encoding').trim().toLowerCase()
    const ctLower = ct.toLowerCase()
    if (ctLower.startsWith('multipart/')) {
      const bM = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(ct)
      const boundary = bM?.[1] ?? bM?.[2]
      if (!boundary) return
      const segs = pBody.split(`--${boundary}`)
      for (let i = 1; i < segs.length; i++) {
        if (segs[i].startsWith('--')) break
        const clean = segs[i].replace(/^\r?\n/, '').replace(/\r?\n$/, '')
        const inner = split(clean)
        walk(parseHdrs(inner.h), inner.b)
      }
      return
    }
    const bytes = cte === 'base64' ? decodeBase64Bytes(pBody) : new TextEncoder().encode(cte === 'quoted-printable' ? decodeQuotedPrintable(pBody) : pBody)
    const text = cte === 'base64' ? decodeUtf8(bytes) : cte === 'quoted-printable' ? decodeQuotedPrintable(pBody) : pBody
    const fileM = /(?:filename|name)\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(`${cd}; ${ct}`)
    if (/attachment/i.test(cd) || (!!fileM && !ctLower.startsWith('text/'))) {
      attachments.push({ filename: decodeRfc2047(fileM?.[1] ?? fileM?.[2] ?? 'attachment.bin'), contentType: ct.split(';')[0].trim(), bytes })
    } else if (ctLower.startsWith('text/html') && htmlBody === null) htmlBody = text
    else if (ctLower.startsWith('text/plain') && textBody === null) textBody = text
    else if (!textBody && !htmlBody) textBody = text
  }

  walk(headers, top.b)
  return {
    subject: getH(headers, 'subject') || '(No Subject)',
    from: getH(headers, 'from'),
    to: getH(headers, 'to'),
    cc: getH(headers, 'cc'),
    date: getH(headers, 'date'),
    messageId: getH(headers, 'message-id'),
    headers,
    textBody,
    htmlBody,
    attachments
  }
}

export interface ParsedIcsEvent {
  kind: 'VEVENT' | 'VTODO' | 'VJOURNAL'
  summary: string
  start: string
  end: string
  location: string
  description: string
  organizer: string
  attendees: string[]
  status: string
  rrule: string
  url: string
}

export interface ParsedIcs {
  calName: string
  prodId: string
  events: ParsedIcsEvent[]
}

function unescapeIcsText(s: string): string {
  return s.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\')
}

export function parseIcs(raw: string): ParsedIcs {
  const fmtDate = (v: string) => {
    const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v.trim())
    if (dt) return `${dt[1]}-${dt[2]}-${dt[3]} ${dt[4]}:${dt[5]}${dt[7] ? ' UTC' : ''}`
    const d = /^(\d{4})(\d{2})(\d{2})$/.exec(v.trim())
    return d ? `${d[1]}-${d[2]}-${d[3]} (All day)` : v.trim()
  }
  const lines = raw.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
  let calName = ''
  let prodId = ''
  const events: ParsedIcsEvent[] = []
  let cur: ParsedIcsEvent | null = null
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    if (t === 'BEGIN:VEVENT' || t === 'BEGIN:VTODO' || t === 'BEGIN:VJOURNAL') {
      cur = { kind: t.slice(6) as ParsedIcsEvent['kind'], summary: '(Untitled)', start: '', end: '', location: '', description: '', organizer: '', attendees: [], status: '', rrule: '', url: '' }
      continue
    }
    if (t === 'END:VEVENT' || t === 'END:VTODO' || t === 'END:VJOURNAL') { if (cur) events.push(cur); cur = null; continue }
    const col = t.indexOf(':')
    if (col <= 0) continue
    const lhs = t.slice(0, col)
    const val = t.slice(col + 1)
    const prop = lhs.split(';')[0].toUpperCase()
    if (!cur) {
      if (prop === 'X-WR-CALNAME') calName = unescapeIcsText(val)
      else if (prop === 'PRODID') prodId = val
      continue
    }
    if (prop === 'SUMMARY') cur.summary = unescapeIcsText(val)
    else if (prop === 'DTSTART') cur.start = fmtDate(val)
    else if (prop === 'DTEND' || prop === 'DUE') cur.end = fmtDate(val)
    else if (prop === 'LOCATION') cur.location = unescapeIcsText(val)
    else if (prop === 'DESCRIPTION') cur.description = unescapeIcsText(val)
    else if (prop === 'STATUS') cur.status = val
    else if (prop === 'RRULE') cur.rrule = val
    else if (prop === 'URL') cur.url = val
    else if (prop === 'ORGANIZER') {
      const cn = /CN=([^;:]+)/i.exec(lhs)?.[1]?.replace(/^"|"$/g, '')
      const addr = val.replace(/^mailto:/i, '')
      cur.organizer = cn ? `${cn} <${addr}>` : addr
    } else if (prop === 'ATTENDEE') {
      const cn = /CN=([^;:]+)/i.exec(lhs)?.[1]?.replace(/^"|"$/g, '')
      const ps = /PARTSTAT=([^;:]+)/i.exec(lhs)?.[1]
      const addr = val.replace(/^mailto:/i, '')
      const lbl = cn ? `${cn} (${addr})` : addr
      cur.attendees.push(ps ? `${lbl} · ${ps}` : lbl)
    }
  }
  return { calName, prodId, events }
}

export interface ParsedVCard {
  fullName: string
  org: string
  title: string
  emails: Array<{ type: string; value: string }>
  phones: Array<{ type: string; value: string }>
  urls: string[]
  addresses: string[]
  note: string
  photoDataUrl?: string
}

export function parseVcf(raw: string): ParsedVCard[] {
  const lines = raw.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
  const cards: ParsedVCard[] = []
  let cur: ParsedVCard | null = null
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    if (/^BEGIN:VCARD$/i.test(t)) { cur = { fullName: '', org: '', title: '', emails: [], phones: [], urls: [], addresses: [], note: '' }; continue }
    if (/^END:VCARD$/i.test(t)) { if (cur) { if (!cur.fullName) cur.fullName = cur.org || cur.emails[0]?.value || 'Unnamed Contact'; cards.push(cur) }; cur = null; continue }
    if (!cur) continue
    const col = t.indexOf(':')
    if (col <= 0) continue
    const lhs = t.slice(0, col)
    const val = t.slice(col + 1)
    const parts = lhs.split(';')
    const prop = parts[0].replace(/^[^.]+\./, '').toUpperCase()
    const typeParam = parts.slice(1).map((p) => p.replace(/^TYPE=/i, '')).filter((p) => !/^(?:ENCODING|CHARSET|VALUE|PREF)/i.test(p)).join(', ') || 'Other'
    const decodedVal = /ENCODING=QUOTED-PRINTABLE/i.test(lhs) ? decodeQuotedPrintable(val) : unescapeIcsText(val)
    if (prop === 'FN') cur.fullName = decodedVal
    else if (prop === 'N' && !cur.fullName) cur.fullName = decodedVal.split(';').filter(Boolean).reverse().join(' ').trim()
    else if (prop === 'ORG') cur.org = decodedVal.replace(/;/g, ' · ').replace(/ · $/, '')
    else if (prop === 'TITLE') cur.title = decodedVal
    else if (prop === 'EMAIL') cur.emails.push({ type: typeParam, value: decodedVal })
    else if (prop === 'TEL') cur.phones.push({ type: typeParam, value: decodedVal })
    else if (prop === 'URL') cur.urls.push(decodedVal)
    else if (prop === 'ADR') { const a = decodedVal.split(';').map((s) => s.trim()).filter(Boolean).join(', '); if (a) cur.addresses.push(a) }
    else if (prop === 'NOTE') cur.note = decodedVal
    else if (prop === 'PHOTO' && /ENCODING=(?:B|BASE64)/i.test(lhs)) {
      const imgType = /TYPE=([A-Za-z0-9]+)/i.exec(lhs)?.[1]?.toLowerCase() ?? 'jpeg'
      cur.photoDataUrl = `data:image/${imgType};base64,${val.replace(/\s+/g, '')}`
    }
  }
  return cards
}

// ── 5. EPUB Book Parser ──────────────────────────────────────────────────────

export interface EpubChapter {
  index: number
  id: string
  href: string
  title: string
  html: string
}

export interface ParsedEpubBook {
  title: string
  author: string
  publisher: string
  language: string
  drmEncrypted: boolean
  chapters: EpubChapter[]
  files: Record<string, Uint8Array>
  opfDir: string
}

export function resolveZipPath(baseDir: string, href: string): string {
  const cleanHref = decodeURIComponent(href.split('#')[0].split('?')[0]).replace(/^\/+/, '')
  const combined = baseDir ? `${baseDir}/${cleanHref}` : cleanHref
  const parts: string[] = []
  for (const seg of combined.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/')
}

export function findZipEntry(files: Record<string, Uint8Array>, target: string): Uint8Array | undefined {
  if (files[target]) return files[target]
  const lower = target.toLowerCase()
  for (const [k, v] of Object.entries(files)) if (k.toLowerCase() === lower) return v
  return undefined
}

export function parseEpubBytes(bytes: Uint8Array): ParsedEpubBook {
  const files = unzipSync(bytes)
  const drmEncrypted = !!findZipEntry(files, 'META-INF/encryption.xml')
  const tagText = (xml: string, tag: string) => {
    const m = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${tag}>`, 'i').exec(xml)
    return m ? m[1].replace(/<[^>]+>/g, '').trim() : ''
  }
  const attrsOf = (s: string) => {
    const out: Record<string, string> = {}
    const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    let m: RegExpExecArray | null
    while ((m = re.exec(s)) !== null) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? ''
    return out
  }

  let opfPath = ''
  const containerBytes = findZipEntry(files, 'META-INF/container.xml')
  if (containerBytes) {
    const m = /full-path\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(decodeUtf8(containerBytes))
    opfPath = m?.[1] ?? m?.[2] ?? ''
  }
  if (!opfPath) opfPath = Object.keys(files).find((k) => k.toLowerCase().endsWith('.opf')) ?? ''
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : ''
  const opfBytes = opfPath ? findZipEntry(files, opfPath) : undefined
  const opfXml = opfBytes ? decodeUtf8(opfBytes) : ''

  const title = tagText(opfXml, 'title') || 'Untitled EPUB'
  const author = tagText(opfXml, 'creator')
  const publisher = tagText(opfXml, 'publisher')
  const language = tagText(opfXml, 'language')

  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>()
  for (const m of opfXml.matchAll(/<item\b([^>]*?)\/?>/gi)) {
    const a = attrsOf(m[1])
    if (a.id && a.href) manifest.set(a.id, { href: a.href, mediaType: a['media-type'] ?? '', properties: a.properties ?? '' })
  }

  const tocTitles = new Map<string, string>()
  for (const item of manifest.values()) {
    const isNcx = item.mediaType.includes('dtbncx') || item.href.toLowerCase().endsWith('.ncx')
    const isNav = /\bnav\b/i.test(item.properties)
    if (!isNcx && !isNav) continue
    const tocPath = resolveZipPath(opfDir, item.href)
    const tocBytes = findZipEntry(files, tocPath)
    if (!tocBytes) continue
    const tocXml = decodeUtf8(tocBytes)
    const tocDir = tocPath.includes('/') ? tocPath.slice(0, tocPath.lastIndexOf('/')) : ''
    if (isNcx) {
      for (const nm of tocXml.matchAll(/<navPoint\b[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src\s*=\s*["']([^"']+)["']/gi)) {
        const lbl = nm[1].replace(/<[^>]+>/g, '').trim()
        const res = resolveZipPath(tocDir, nm[2])
        if (lbl && !tocTitles.has(res)) tocTitles.set(res, lbl)
      }
    } else {
      for (const am of tocXml.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        const lbl = am[2].replace(/<[^>]+>/g, '').trim()
        const res = resolveZipPath(tocDir, am[1])
        if (lbl && !tocTitles.has(res)) tocTitles.set(res, lbl)
      }
    }
  }

  const spineIds = [...opfXml.matchAll(/<itemref\b([^>]*?)\/?>/gi)].map((m) => attrsOf(m[1]).idref).filter(Boolean)
  const chapters: EpubChapter[] = []
  const addChap = (id: string, resolved: string) => {
    const entry = findZipEntry(files, resolved)
    if (!entry) return
    const rawHtml = decodeUtf8(entry)
    const bodyHtml = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(rawHtml)?.[1] ?? rawHtml
    const hTitle = tocTitles.get(resolved) || tagText(rawHtml, 'title') || tagText(bodyHtml, 'h1') || tagText(bodyHtml, 'h2') || `Chapter ${chapters.length + 1}`
    chapters.push({ index: chapters.length, id, href: resolved, title: hTitle, html: bodyHtml })
  }
  if (spineIds.length > 0) {
    for (const idref of spineIds) {
      const it = manifest.get(idref)
      if (it) addChap(idref, resolveZipPath(opfDir, it.href))
    }
  } else {
    for (const k of Object.keys(files).filter((x) => /\.(?:xhtml|html|htm)$/i.test(x)).sort()) addChap(k, k)
  }

  return { title, author, publisher, language, drmEncrypted, chapters, files, opfDir }
}

// ── 6. GeoJSON / KML / GPX Parser ────────────────────────────────────────────

export type GeoCoord = [number, number, number?]

export interface GeoFeatureItem {
  id: number
  name: string
  geometryType: 'Point' | 'LineString' | 'Polygon'
  coords: GeoCoord[][]
  properties: Record<string, string | number | boolean | null>
}

export interface ParsedGeoDataset {
  format: 'geojson' | 'kml' | 'gpx'
  features: GeoFeatureItem[]
  bounds: { minLon: number; maxLon: number; minLat: number; maxLat: number } | null
  totalDistanceKm: number
  error?: string
}

function haversineKm(a: GeoCoord, b: GeoCoord): number {
  const R = 6371
  const dLat = ((b[1] - a[1]) * Math.PI) / 180
  const dLon = ((b[0] - a[0]) * Math.PI) / 180
  const hVal = Math.sin(dLat / 2) ** 2 + Math.cos((a[1] * Math.PI) / 180) * Math.cos((b[1] * Math.PI) / 180) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(hVal)))
}

export function parseGeoData(text: string, format: 'geojson' | 'kml' | 'gpx'): ParsedGeoDataset {
  const features: GeoFeatureItem[] = []
  const flatten = (geom: Record<string, unknown> | null | undefined, props: Record<string, string | number | boolean | null>): void => {
    if (!geom || typeof geom !== 'object') return
    const type = String(geom.type ?? '')
    const name = String(props.name ?? props.title ?? props.id ?? `${type} #${features.length + 1}`)
    if (type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
      const c = geom.coordinates as number[]
      features.push({ id: features.length, name, geometryType: 'Point', coords: [[[Number(c[0]), Number(c[1])]]], properties: props })
    } else if (type === 'MultiPoint' && Array.isArray(geom.coordinates)) {
      for (const pt of geom.coordinates as number[][]) if (pt.length >= 2) features.push({ id: features.length, name, geometryType: 'Point', coords: [[[Number(pt[0]), Number(pt[1])]]], properties: props })
    } else if (type === 'LineString' && Array.isArray(geom.coordinates)) {
      features.push({ id: features.length, name, geometryType: 'LineString', coords: [(geom.coordinates as number[][]).map((p) => [Number(p[0]), Number(p[1])] as GeoCoord)], properties: props })
    } else if (type === 'MultiLineString' && Array.isArray(geom.coordinates)) {
      for (const l of geom.coordinates as number[][][]) features.push({ id: features.length, name, geometryType: 'LineString', coords: [l.map((p) => [Number(p[0]), Number(p[1])] as GeoCoord)], properties: props })
    } else if (type === 'Polygon' && Array.isArray(geom.coordinates)) {
      features.push({ id: features.length, name, geometryType: 'Polygon', coords: (geom.coordinates as number[][][]).map((r) => r.map((p) => [Number(p[0]), Number(p[1])] as GeoCoord)), properties: props })
    } else if (type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
      for (const poly of geom.coordinates as number[][][][]) features.push({ id: features.length, name, geometryType: 'Polygon', coords: poly.map((r) => r.map((p) => [Number(p[0]), Number(p[1])] as GeoCoord)), properties: props })
    } else if (type === 'GeometryCollection' && Array.isArray(geom.geometries)) {
      for (const g of geom.geometries as Record<string, unknown>[]) flatten(g, props)
    }
  }

  if (format === 'geojson') {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>
      const propsOf = (p: unknown) => {
        const res: Record<string, string | number | boolean | null> = {}
        if (p && typeof p === 'object' && !Array.isArray(p)) {
          for (const [k, v] of Object.entries(p as Record<string, unknown>)) res[k] = typeof v === 'object' && v !== null ? JSON.stringify(v) : (v as string | number | boolean | null)
        }
        return res
      }
      if (obj.type === 'FeatureCollection' && Array.isArray(obj.features)) {
        for (const f of obj.features as Record<string, unknown>[]) flatten(f.geometry as Record<string, unknown>, propsOf(f.properties))
      } else if (obj.type === 'Feature') flatten(obj.geometry as Record<string, unknown>, propsOf(obj.properties))
      else flatten(obj, {})
    } catch (err) {
      return { format, features: [], bounds: null, totalDistanceKm: 0, error: err instanceof Error ? err.message : String(err) }
    }
  } else if (format === 'kml') {
    const parseCoords = (raw: string): GeoCoord[] =>
      raw.trim().split(/\s+/).map((tok) => tok.split(',')).filter((p) => p.length >= 2).map((p) => [Number(p[0]), Number(p[1])] as GeoCoord).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b))
    for (const m of text.matchAll(/<Placemark\b[^>]*>([\s\S]*?)<\/Placemark>/gi)) {
      const body = m[1]
      const name = /<name>([\s\S]*?)<\/name>/i.exec(body)?.[1]?.replace(/<[^>]+>/g, '').trim() || `Placemark #${features.length + 1}`
      const props: Record<string, string | number | boolean | null> = { name }
      const polyM = /<Polygon\b[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>[\s\S]*?<\/Polygon>/i.exec(body)
      const lineM = /<LineString\b[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>[\s\S]*?<\/LineString>/i.exec(body)
      const ptM = /<Point\b[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>[\s\S]*?<\/Point>/i.exec(body)
      if (polyM) { const pts = parseCoords(polyM[1]); if (pts.length >= 3) features.push({ id: features.length, name, geometryType: 'Polygon', coords: [pts], properties: props }) }
      else if (lineM) { const pts = parseCoords(lineM[1]); if (pts.length >= 2) features.push({ id: features.length, name, geometryType: 'LineString', coords: [pts], properties: props }) }
      else if (ptM) { const pts = parseCoords(ptM[1]); if (pts.length >= 1) features.push({ id: features.length, name, geometryType: 'Point', coords: [[pts[0]]], properties: props }) }
    }
  } else {
    for (const wm of text.matchAll(/<wpt\b([^>]*)>([\s\S]*?)<\/wpt>/gi)) {
      const lat = Number(/lat=["']([^"']+)["']/i.exec(wm[1])?.[1])
      const lon = Number(/lon=["']([^"']+)["']/i.exec(wm[1])?.[1])
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue
      const name = /<name>([\s\S]*?)<\/name>/i.exec(wm[2])?.[1]?.trim() || `Waypoint #${features.length + 1}`
      features.push({ id: features.length, name, geometryType: 'Point', coords: [[[lon, lat]]], properties: { name, lat, lon } })
    }
    for (const tm of text.matchAll(/<(trk|rte)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const name = /<name>([\s\S]*?)<\/name>/i.exec(tm[2])?.[1]?.trim() || `${tm[1].toUpperCase()} #${features.length + 1}`
      const ptTag = tm[1] === 'trk' ? 'trkpt' : 'rtept'
      const pts: GeoCoord[] = []
      for (const pm of tm[2].matchAll(new RegExp(`<${ptTag}\\b([^>]*)>`, 'gi'))) {
        const lat = Number(/lat=["']([^"']+)["']/i.exec(pm[1])?.[1])
        const lon = Number(/lon=["']([^"']+)["']/i.exec(pm[1])?.[1])
        if (Number.isFinite(lat) && Number.isFinite(lon)) pts.push([lon, lat])
      }
      if (pts.length >= 2) features.push({ id: features.length, name, geometryType: 'LineString', coords: [pts], properties: { name, points: pts.length } })
    }
  }

  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity, dist = 0
  for (const f of features) {
    for (const ring of f.coords) {
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i]
        if (pt[0] < minLon) minLon = pt[0]
        if (pt[0] > maxLon) maxLon = pt[0]
        if (pt[1] < minLat) minLat = pt[1]
        if (pt[1] > maxLat) maxLat = pt[1]
        if (f.geometryType === 'LineString' && i > 0) dist += haversineKm(ring[i - 1], pt)
      }
    }
  }
  return {
    format,
    features,
    bounds: Number.isFinite(minLon) ? { minLon, maxLon, minLat, maxLat } : null,
    totalDistanceKm: Number(dist.toFixed(2))
  }
}

// ── 7. Unified Patch Parser ──────────────────────────────────────────────────

export interface PatchLine {
  kind: 'add' | 'del' | 'ctx' | 'hunk' | 'meta'
  oldLine: number | null
  newLine: number | null
  text: string
}

export interface PatchFileEntry {
  oldPath: string
  newPath: string
  displayPath: string
  added: number
  removed: number
  lines: PatchLine[]
}

export function parseUnifiedPatch(text: string): PatchFileEntry[] {
  const files: PatchFileEntry[] = []
  let cur: PatchFileEntry | null = null
  let oldLn = 0
  let newLn = 0
  const ensure = (name: string) => {
    const e: PatchFileEntry = { oldPath: name, newPath: name, displayPath: name, added: 0, removed: 0, lines: [] }
    files.push(e)
    return e
  }
  for (const line of text.split(/\r?\n/)) {
    const gitM = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
    if (gitM) { cur = ensure(gitM[2]); cur.oldPath = gitM[1]; cur.newPath = gitM[2]; continue }
    if (line.startsWith('--- ')) { const p = line.slice(4).trim().replace(/^a\//, ''); if (!cur) cur = ensure(p); cur.oldPath = p; continue }
    if (line.startsWith('+++ ')) { const p = line.slice(4).trim().replace(/^b\//, ''); if (!cur) cur = ensure(p); cur.newPath = p; cur.displayPath = p !== '/dev/null' ? p : cur.oldPath; continue }
    const hunkM = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(line)
    if (hunkM) { if (!cur) cur = ensure('patch'); oldLn = Number(hunkM[1]); newLn = Number(hunkM[2]); cur.lines.push({ kind: 'hunk', oldLine: null, newLine: null, text: line }); continue }
    if (!cur) continue
    if (line.startsWith('+')) { cur.added++; cur.lines.push({ kind: 'add', oldLine: null, newLine: newLn++, text: line.slice(1) }) }
    else if (line.startsWith('-')) { cur.removed++; cur.lines.push({ kind: 'del', oldLine: oldLn++, newLine: null, text: line.slice(1) }) }
    else if (line.startsWith(' ') || line === '') cur.lines.push({ kind: 'ctx', oldLine: oldLn++, newLine: newLn++, text: line.slice(1) })
    else if (line.startsWith('\\')) cur.lines.push({ kind: 'meta', oldLine: null, newLine: null, text: line })
  }
  return files
}

// ── 8. OpenType / SFNT Font Metadata Parser ──────────────────────────────────

export interface OpenTypeMetrics {
  sfntKind: string
  unitsPerEm: number | null
  numGlyphs: number | null
  ascender: number | null
  descender: number | null
  lineGap: number | null
  weightClass: number | null
  variableAxes: Array<{ tag: string; min: number; def: number; max: number }>
  tableTags: string[]
}

export function parseOpenTypeMetadata(bytes: Uint8Array): OpenTypeMetrics | null {
  if (bytes.byteLength < 12) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const sig = view.getUint32(0, false)
  let sfntKind = 'OpenType'
  if (sig === 0x00010000 || sig === 0x74727565) sfntKind = 'TrueType (TTF)'
  else if (sig === 0x4f54544f) sfntKind = 'OpenType CFF (OTF)'
  else if (sig === 0x774f4646) return { sfntKind: 'WOFF 1.0', unitsPerEm: null, numGlyphs: null, ascender: null, descender: null, lineGap: null, weightClass: null, variableAxes: [], tableTags: [] }
  else if (sig === 0x774f4632) return { sfntKind: 'WOFF 2.0', unitsPerEm: null, numGlyphs: null, ascender: null, descender: null, lineGap: null, weightClass: null, variableAxes: [], tableTags: [] }
  else return null

  const numTables = view.getUint16(4, false)
  if (numTables === 0 || 12 + numTables * 16 > bytes.byteLength) return null
  const tables = new Map<string, { offset: number; length: number }>()
  for (let i = 0; i < numTables; i++) {
    const base = 12 + i * 16
    const tag = String.fromCharCode(bytes[base], bytes[base + 1], bytes[base + 2], bytes[base + 3])
    const offset = view.getUint32(base + 8, false)
    const length = view.getUint32(base + 12, false)
    if (offset + length <= bytes.byteLength) tables.set(tag, { offset, length })
  }

  let unitsPerEm: number | null = null
  let numGlyphs: number | null = null
  let ascender: number | null = null
  let descender: number | null = null
  let lineGap: number | null = null
  let weightClass: number | null = null
  const variableAxes: OpenTypeMetrics['variableAxes'] = []

  const head = tables.get('head')
  if (head && head.length >= 20) unitsPerEm = view.getUint16(head.offset + 18, false)
  const maxp = tables.get('maxp')
  if (maxp && maxp.length >= 6) numGlyphs = view.getUint16(maxp.offset + 4, false)
  const hhea = tables.get('hhea')
  if (hhea && hhea.length >= 10) {
    ascender = view.getInt16(hhea.offset + 4, false)
    descender = view.getInt16(hhea.offset + 6, false)
    lineGap = view.getInt16(hhea.offset + 8, false)
  }
  const os2 = tables.get('OS/2')
  if (os2 && os2.length >= 6) weightClass = view.getUint16(os2.offset + 4, false)
  const fvar = tables.get('fvar')
  if (fvar && fvar.length >= 16) {
    const axesOffset = view.getUint16(fvar.offset + 4, false)
    const axisCount = view.getUint16(fvar.offset + 8, false)
    const axisSize = view.getUint16(fvar.offset + 10, false)
    for (let i = 0; i < Math.min(axisCount, 12); i++) {
      const p = fvar.offset + axesOffset + i * axisSize
      if (p + 16 > bytes.byteLength) break
      const tag = String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3])
      variableAxes.push({
        tag,
        min: Math.round((view.getInt32(p + 4, false) / 65536) * 10) / 10,
        def: Math.round((view.getInt32(p + 8, false) / 65536) * 10) / 10,
        max: Math.round((view.getInt32(p + 12, false) / 65536) * 10) / 10
      })
    }
  }
  return { sfntKind, unitsPerEm, numGlyphs, ascender, descender, lineGap, weightClass, variableAxes, tableTags: [...tables.keys()].sort() }
}
