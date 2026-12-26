// Command memory: the pieces shared by the renderer, which captures each
// command and its output from the terminal, and the main process, which
// stores and searches them.

export interface CommandRecord {
  command: string
  cwd: string
  exit: number | null
  startedAt: number
  durationMs: number
  output: string
  /** True when the start of the output had already left the scrollback. */
  truncated: boolean
  shell: string
  /** One id per terminal tab and app run, for the "this terminal" filter. */
  session: string
}

export interface HistoryEntry {
  id: number
  command: string
  cwd: string
  exit: number | null
  startedAt: number
  durationMs: number
  session: string
  host: string
  shell?: string
  /** First line of the output, for the list. */
  preview: string
  outputBytes: number
  outputTruncated?: boolean
}

export type HistoryScope = 'all' | 'workspace' | 'folder' | 'session'
export type HistorySource = 'all' | 'recorded' | 'imported'

export interface HistoryQuery {
  text: string
  scope: HistoryScope
  source?: HistorySource
  cwd?: string
  session?: string
  /** The folder byndery has open, for the "this workspace" scope. */
  root?: string
  failedOnly?: boolean
  limit?: number
}

/** Valid Unix-millisecond timestamps are >= 1973-03-03 (filters out 0 and legacy synthetic indices). */
export function isValidTimestamp(ts: number | null | undefined): ts is number {
  return typeof ts === 'number' && Number.isFinite(ts) && ts >= 1e11
}

export function isImportedEntry(entry: Pick<HistoryEntry, 'session'> | null | undefined): boolean {
  return entry?.session === 'imported'
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const secs = ms / 1000
  if (secs < 60) return `${secs.toFixed(1)}s`
  const totalSec = Math.round(secs)
  const mins = Math.floor(totalSec / 60)
  const remSec = totalSec % 60
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMin = mins % 60
  return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`
}

export function formatRelativeTime(ts: number | null | undefined, now = Date.now()): string {
  if (!isValidTimestamp(ts)) return ''
  const sec = Math.max(0, Math.floor((now - ts) / 1000))
  if (sec < 45) return 'just now'
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`
  if (sec < 86400 * 14) return `${Math.floor(sec / 86400)}d ago`
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export function formatShellName(shell: string | null | undefined): string {
  const s = (shell ?? '').trim().toLowerCase()
  if (!s) return ''
  if (s === 'pwsh' || s === 'pwsh.exe') return 'PowerShell'
  if (s === 'powershell' || s === 'powershell.exe') return 'Windows PowerShell'
  if (s === 'bash' || s === 'bash.exe' || s === 'git-bash') return 'Bash'
  if (s === 'zsh' || s === 'zsh.exe') return 'Zsh'
  if (s === 'cmd' || s === 'cmd.exe') return 'Command Prompt'
  if (s === 'fish') return 'Fish'
  if (s === 'nu' || s === 'nushell') return 'Nushell'
  if (s === 'wsl' || s === 'wsl.exe') return 'WSL'
  return (shell ?? '').trim()
}

export function formatByteSize(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Decodes VS Code's OSC 633;E escaping: \\ is a backslash, \xNN a byte. */
export function unescapeCommandLine(s: string): string {
  return s.replace(/\\(\\|x([0-9a-fA-F]{2}))/g, (_m, all: string, hex?: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : all
  )
}

// Shapes of credentials that should never be written to disk. The list
// follows the provider formats Atuin's secrets filter recognises, plus
// private key blocks, CLI password flags, URL credentials, and password assignments.
const SECRET_PATTERNS: RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g, // GitLab
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\b[rs]k_live_[A-Za-z0-9]{20,}\b/g, // Stripe
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g, // OpenAI and Anthropic keys
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API keys
  /\bhf_[A-Za-z0-9]{20,}\b/g, // Hugging Face
  /\bxai-[A-Za-z0-9_-]{20,}\b/g, // xAI
  /\bgsk_[A-Za-z0-9]{20,}\b/g, // Groq
  /\bpypi-[A-Za-z0-9_-]{20,}\b/g, // PyPI
  /\bdckr_pat_[A-Za-z0-9_-]{20,}\b/g, // Docker Hub PAT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:eyJ[A-Za-z0-9_-]{10,}\.){2}[A-Za-z0-9_-]{10,}\b/g // JWTs
]
// Bearer tokens (e.g. `Authorization: Bearer <secret>` or standalone `Bearer <secret>`).
const SECRET_BEARER = /(\bBearer[ \t]+)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"']{4,}))/gi
// Key/value assignments and CLI secret flags, where only the value is hidden.
// Requires key words to either be a CLI flag (`--password val` / `-token val`), be followed by `=` or `:`,
// or be a known env var (`SSHPASS=`, `MYSQL_PWD=`, `REDISCLI_AUTH=`), so bare words like `gh secret list`,
// `npm token list`, or `fix token parsing` are never redacted.
const SECRET_ASSIGN =
  /((?:(?:^|[\s;|&(])-+(?:[\w-]*?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[\w-]*)(?:[ \t]*(?:=|:)[ \t]*|[ \t]+)|(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[\w-]*[ \t]*(?:=|:)[ \t]*|\b(?:authorization|auth)[ \t]*(?:=|:)[ \t]*|\b(?:SSHPASS|MYSQL_PWD|REDISCLI_AUTH)[ \t]*=[ \t]*)(?:(?:Bearer|Basic)[ \t]+)?)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"']{4,}))/gi
// sshpass -p <pw> or sshpass -p<pw>
const SECRET_SSHPASS =
  /(\b[sS][sS][hH][pP][aA][sS][sS]\b[^\r\n;|&]*?[ \t]-p[ \t]*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';|&]+))/g
// Inline URL credentials: scheme://user:pass@host
const SECRET_URL_CREDS =
  /(\b(?:https?|ftps?|postgres(?:ql)?|mysql|mariadb|rediss?|mongodb(?:\+srv)?|amqps?|mssql|ssh|socks5h?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi
// curl -u user:pass / --user user:pass
const SECRET_CURL_USER =
  /(\b[cC][uU][rR][lL]\b[^\r\n;|&]*?[ \t](?:-u|--user)(?:=|[ \t]+))(?:"([^:\s"]+:)([^"\r\n]+)"|'([^:\s']+:)([^'\r\n]+)'|([^:\s"']+:)([^\s"';|&]+))/g
// mysql/mysqldump/mariadb -p<pw> or -p <pw> (lowercase -p only, not -P <port>, not bare `-p` before a flag or EOL)
const SECRET_MYSQL_PASS =
  /(\b(?:[mM][yY][sS][qQ][lL](?:[dD][uU][mM][pP])?|[mM][aA][rR][iI][aA][dD][bB])\b[^\r\n;|&]*?[ \t]-p[ \t]*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';|&-][^\s"';|&]*))/g
// redis-cli -a <pw>
const SECRET_REDIS_AUTH =
  /(\b[rR][eE][dD][iI][sS]-[cC][lL][iI]\b[^\r\n;|&]*?[ \t]-a[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';|&]+))/g
// 7z/7za/7zr -p<pw> (lowercase -p, attached) and unzip -P <pw> (uppercase -P only)
const SECRET_ARCHIVE_PASS =
  /(\b7[zZ][aArR]?\b[^\r\n;|&]*?[ \t]-p|\b[uU][nN][zZ][iI][pP]\b[^\r\n;|&]*?[ \t]-P[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';|&]+))/g
// openssl -pass pass:<pw> / -passin pass:<pw> / -passout pass:<pw>
// Matched per openssl command segment so commands with both -passin and -passout redact all of them.
const SECRET_OPENSSL_CMD = /\bopenssl\b[^\r\n;|&]*/gi
const SECRET_OPENSSL_PASS =
  /([ \t]-pass(?:in|out)?[ \t]+)(?:"pass:([^"\r\n]+)"|'pass:([^'\r\n]+)'|pass:([^\s"';|&]+))/gi
// PowerShell ConvertTo-SecureString '<pw>' -AsPlainText (and -AsPlainText ... -String '<pw>', either arg order)
const SECRET_PWSH_SECURE_PRE =
  /(\bConvertTo-SecureString\b(?:[ \t]+-String)?[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)')([^\r\n;|&]*?-AsPlainText\b)/gi
const SECRET_PWSH_SECURE_POST =
  /(\bConvertTo-SecureString\b[^\r\n;|&]*?-AsPlainText\b[^\r\n;|&]*?-String[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi

export const REDACTED = '‹redacted›'

function replaceQuoted(text: string, re: RegExp): string {
  return text.replace(re, (_m, prefix: string, dq?: string, sq?: string) => {
    if (dq !== undefined) return `${prefix}"${REDACTED}"`
    if (sq !== undefined) return `${prefix}'${REDACTED}'`
    return `${prefix}${REDACTED}`
  })
}

export function redact(text: string): string {
  let out = text
  for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED)
  out = out.replace(SECRET_URL_CREDS, (_m, prefix: string, _pw: string, at: string) => `${prefix}${REDACTED}${at}`)
  out = replaceQuoted(out, SECRET_SSHPASS)
  out = out.replace(
    SECRET_CURL_USER,
    (_m, prefix: string, dUser?: string, _dPw?: string, sUser?: string, _sPw?: string, uUser?: string) => {
      if (dUser !== undefined) return `${prefix}"${dUser}${REDACTED}"`
      if (sUser !== undefined) return `${prefix}'${sUser}${REDACTED}'`
      return `${prefix}${uUser ?? ''}${REDACTED}`
    }
  )
  out = replaceQuoted(out, SECRET_MYSQL_PASS)
  out = replaceQuoted(out, SECRET_REDIS_AUTH)
  out = replaceQuoted(out, SECRET_ARCHIVE_PASS)
  out = out.replace(SECRET_OPENSSL_CMD, (seg) =>
    seg.replace(SECRET_OPENSSL_PASS, (_m, prefix: string, dq?: string, sq?: string) => {
      if (dq !== undefined) return `${prefix}"pass:${REDACTED}"`
      if (sq !== undefined) return `${prefix}'pass:${REDACTED}'`
      return `${prefix}pass:${REDACTED}`
    })
  )
  out = out.replace(
    SECRET_PWSH_SECURE_PRE,
    (_m, prefix: string, dq: string | undefined, _sq: string | undefined, suffix: string) =>
      dq !== undefined ? `${prefix}"${REDACTED}"${suffix}` : `${prefix}'${REDACTED}'${suffix}`
  )
  out = replaceQuoted(out, SECRET_PWSH_SECURE_POST)
  out = replaceQuoted(out, SECRET_BEARER)
  out = replaceQuoted(out, SECRET_ASSIGN)
  return out
}

/** Keeps the first and last halves of long output, as Atuin does, with the gap marked. */
export function capOutput(text: string, max = 1024 * 1024): { text: string; capped: boolean } {
  if (text.length <= max) return { text, capped: false }
  const head = Math.floor(max / 2)
  const tail = max - head
  const dropped = text.length - head - tail
  return {
    text: `${text.slice(0, head)}\n… ${dropped.toLocaleString('en')} characters not kept …\n${text.slice(-tail)}`,
    capped: true
  }
}

// Commands whose whole purpose is to print a secret. They are remembered, but
// their output never is, whatever it looks like. The list is Atuin's.
const SECRET_PRINTERS = [
  /^\s*(?:sudo\s+)?printenv\b/,
  /^\s*(?:sudo\s+)?env\s*$/,
  /^\s*gh\s+auth\s+token\b/,
  /^\s*kubectl\s+get\s+secrets?\b/,
  /^\s*vault\s+(?:kv\s+)?(?:get|read)\b/,
  /^\s*op\s+read\b/,
  /^\s*aws\s+configure\s+get\b/,
  /^\s*(?:cat|type|bat|less|more|Get-Content|gc)\s+(?:\S*[\\/])?\.env(?:\.\S*)?\s*$/i,
  /^\s*(?:Get-ChildItem|gci|ls|dir)\s+env:/i
]

export function outputAllowed(command: string): boolean {
  return !SECRET_PRINTERS.some((re) => re.test(command))
}

function isCommentOnlyLine(line: string): boolean {
  const t = line.trim()
  if (!t) return true
  if (t.startsWith('#') || t.startsWith('::')) return true
  if (/^rem(?:\s|$)/i.test(t)) return true
  return false
}

/** Commands not worth remembering: empty ones, leading-space ones, and pure comment pastes. */
export function shouldRemember(command: string): boolean {
  if (command.trim().length === 0 || /^\s/.test(command)) return false
  const lines = command.split(/\r?\n/)
  return lines.some((l) => !isCommentOnlyLine(l))
}
