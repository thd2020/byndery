// The contract between the renderer and the Rust backend (src-tauri).

import { t } from './i18n/index.ts'
import type { MsysMounts } from './paths'
import type { CommandRecord, HistoryEntry, HistoryQuery } from './history'
import type { LayoutMode, SettingsState, WindowMaterial } from './settings'
import type { MirrorProbeResult, PackProgressEvent, PackStatus } from './packs'
import type { ColorScheme } from './schemes'

export interface TermInfo {
  id: number
  shell: string
  /** The shell profile this terminal session runs. */
  profile: string
  profileName: string
  cwd: string
  integrated: boolean
  elevated?: boolean
  msys?: MsysMounts
  wsl?: string
  title?: string
}

export interface DirEntry {
  name: string
  path: string
  dir: boolean
  symlink: boolean
}

export type GitCode = 'M' | 'A' | 'D' | 'R' | 'U' | 'C'

export type GitOperationState = 'merging' | 'rebasing' | 'cherry-picking' | 'reverting' | 'bisecting'

export interface GitFileEntry {
  path: string
  relPath: string
  origPath?: string | null
  indexStatus: string
  worktreeStatus: string
  code: GitCode
  staged: boolean
  unstaged: boolean
  untracked: boolean
  conflicted: boolean
  conflictKind?: string | null
  added?: number
  removed?: number
  stagedAdded?: number
  stagedRemoved?: number
  unstagedAdded?: number
  unstagedRemoved?: number
}

export interface GitState {
  root: string | null
  gitDir?: string | null
  branch: string | null
  headOid?: string | null
  upstream?: string | null
  ahead: number
  behind: number
  unborn?: boolean
  operation?: GitOperationState | null
  files: Record<string, GitCode>
  entries?: GitFileEntry[]
  ignored: string[]
  error?: string | null
}

export interface GitBranchInfo {
  name: string
  remote: boolean
  current: boolean
  upstream?: string | null
  ahead: number
  behind: number
  oid: string
  subject: string
}

export interface GitCommitInfo {
  oid: string
  shortOid: string
  parents: string[]
  refs: string[]
  author: string
  email: string
  timestamp: number
  subject: string
  body: string
}

export interface GitCommitFile {
  path: string
  origPath?: string | null
  status: string
  added: number
  removed: number
}

export interface GitStashEntry {
  refName: string
  index: number
  branch: string
  message: string
  timestamp: number
}

export interface GitBlameLine {
  line: number
  oid: string
  author: string
  timestamp: number
  summary: string
}

export interface GitDiffLineMarker {
  line: number
  kind: 'added' | 'modified' | 'deleted'
}

export interface FileChange {
  kind: 'change' | 'rename'
  path: string
}

export interface ReadResult {
  text: string | null
  reason?: 'binary' | 'too-large' | 'missing' | 'permission' | 'directory' | 'error'
  size: number
  mtime: number
  bom?: boolean
  eol?: '\n' | '\r\n' | '\r'
  encoding?: string
}

export type DetectedFileKind =
  | 'text'
  | 'image'
  | 'svg'
  | 'audio'
  | 'video'
  | 'pdf'
  | 'font'
  | 'archive'
  | 'sqlite'
  | 'binary'

export interface FileProbe {
  path: string
  size: number
  mtime: number
  kind: DetectedFileKind
  mime: string
  magicLabel: string
  isText: boolean
  tooLargeForText: boolean
  metadata?: Record<string, string | number | boolean>
}

export interface BinaryStructureField {
  label: string
  value: string
}

export interface BinarySection {
  name: string
  offset: string
  size: string
  flags?: string
  detail?: string
}

export interface BinaryStructure {
  format: string
  summary: string
  fields: BinaryStructureField[]
  sections?: BinarySection[]
}

export interface HexSlice {
  path: string
  totalSize: number
  offset: number
  bytes: number[]
  sha256?: string | null
  magicLabel: string
  structure?: BinaryStructure | null
  strings?: string[]
}

export interface ArchiveEntry {
  path: string
  dir: boolean
  size: number
  compressedSize: number
  mtime?: number | null
  encrypted: boolean
  previewable: boolean
}

export interface ArchiveListing {
  path: string
  format: string
  totalEntries: number
  truncated: boolean
  totalUncompressed: number
  totalCompressed: number
  entries: ArchiveEntry[]
}

export interface SqliteObject {
  kind: 'table' | 'view' | 'index' | 'trigger'
  name: string
  tableName: string
  rowCount?: number | null
  sql?: string | null
}

export interface SqliteOverview {
  path: string
  pageSize: number
  pageCount: number
  encoding: string
  journalMode: string
  objects: SqliteObject[]
}

export interface SqliteQueryResult {
  columns: string[]
  rows: (string | number | boolean | null)[][]
  totalRows?: number | null
  truncated: boolean
  elapsedMs: number
}

export interface FontFaceInfo {
  family: string
  postScriptName: string
  weight: number
  style: string
  stretch: string
  monospaced: boolean
  index: number
}

export interface FontOverview {
  path: string
  size: number
  format: string
  faces: FontFaceInfo[]
}

export interface DeclarativeGrammar {
  id: string
  name: string
  extensions: string[]
  filenames?: string[]
  aliases?: string[]
  lineComment?: string
  blockComment?: [string, string]
  keywords?: string[]
  types?: string[]
  builtins?: string[]
  constants?: string[]
  operators?: string
  stringDelimiters?: string[]
  numberPattern?: string
  caseInsensitive?: boolean
}

export interface LspDiagnostic {
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  source?: string
  code?: string
}

export interface LspDiagnosticsEvent {
  uri: string
  path: string
  diagnostics: LspDiagnostic[]
}

export interface LspHoverResult {
  contents: string
  startLine?: number
  startCol?: number
  endLine?: number
  endCol?: number
}

export interface LspCompletionItem {
  label: string
  kind?: string
  detail?: string
  documentation?: string
  insertText?: string
}

export interface LspLocation {
  path: string
  line: number
  col: number
}

export interface LspDocumentSymbol {
  name: string
  kind: string
  line: number
  col: number
  detail?: string
}

export interface LspSignatureParameter {
  label: string
  documentation?: string
}

export interface LspSignatureInfo {
  label: string
  documentation?: string
  parameters: LspSignatureParameter[]
  activeParameter?: number
}

export interface LspSignatureHelp {
  signatures: LspSignatureInfo[]
  activeSignature: number
  activeParameter: number
}

export interface LspTextEdit {
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  newText: string
}

export interface LspFileEdit {
  path: string
  edits: LspTextEdit[]
}

export interface LspWorkspaceEdit {
  changes: LspFileEdit[]
}

export type WorkspaceSymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'struct'
  | 'interface'
  | 'type'
  | 'enum'
  | 'trait'
  | 'module'
  | 'constant'
  | 'variable'
  | 'property'
  | 'macro'
  | 'heading'
  | 'selector'
  | 'key'

export interface WorkspaceSymbolMatch {
  name: string
  kind: WorkspaceSymbolKind | string
  path: string
  relPath: string
  line: number
  col: number
  endCol: number
  signature: string
  doc?: string | null
  exported: boolean
}

export interface WorkspaceReferenceMatch {
  path: string
  relPath: string
  line: number
  col: number
  endCol: number
  lineText: string
  isDefinition: boolean
}

export interface ExternalSymbolMember {
  name: string
  kind: string
  signature?: string | null
  summary?: string | null
  line?: number | null
}

export interface ExternalSymbolParam {
  name: string
  typeName?: string | null
  defaultValue?: string | null
  description?: string | null
  mandatory?: boolean | null
  position?: string | null
  pipeline?: string | null
  aliases?: string[]
  validValues?: string[]
  parameterSets?: string[]
}

export interface ExternalSymbolDoc {
  name: string
  qualifiedName: string
  kind: string
  language: string
  sourceLabel: string
  packageName?: string | null
  version?: string | null
  signature?: string | null
  returnType?: string | null
  summary?: string | null
  doc?: string | null
  parameters?: ExternalSymbolParam[]
  members: ExternalSymbolMember[]
  sourcePath?: string | null
  line?: number | null
  docsUrl?: string | null
}

export interface WorkspaceSearchMatch {
  line: number
  col: number
  endCol: number
  lineText: string
}

export interface WorkspaceSearchFileResult {
  path: string
  relPath: string
  matches: WorkspaceSearchMatch[]
}

export interface WorkspaceSearchOptions {
  caseSensitive?: boolean
  wholeWord?: boolean
  regex?: boolean
  includeGlob?: string
  excludeGlob?: string
  limit?: number
}

export interface WorkspaceSearchResponse {
  files: WorkspaceSearchFileResult[]
  totalMatches: number
  totalFiles: number
  truncated: boolean
}

export interface WorkspaceReplaceResult {
  filesChanged: number
  replacements: number
}

export interface LspServerStatus {
  packId: string
  languageId: string
  languageIds?: string[]
  command: string
  available: boolean
  running: boolean
  resolvedPath?: string | null
  installCommand?: string | null
  error?: string | null
}

export interface BinaryFileMeta {
  exists: boolean
  dir: boolean
  size: number
  mtime: number
  readonly: boolean
  writeLocked: boolean
  lockedBy?: string
  reason?: 'too-large' | 'missing' | 'permission' | 'directory' | 'error'
}

export interface ParsedCell {
  r: number
  c: number
  value: string
  kind: 'string' | 'number' | 'boolean' | 'datetime' | 'error' | 'formula'
  num?: number
  formula?: string
}

export interface ParsedMerge {
  startRow: number
  startCol: number
  endRow: number
  endCol: number
}

export interface ParsedSheet {
  name: string
  rows: number
  cols: number
  cells: ParsedCell[]
  merges: ParsedMerge[]
}

export interface ParsedWorkbook {
  sheets: ParsedSheet[]
}

export type LegacyDocBlock =
  | { type: 'paragraph'; text: string; heading?: number }
  | { type: 'table'; rows: string[][] }
  | { type: 'image'; dataUrl: string }
  | { type: 'pageBreak' }

export interface LegacyDocPayload {
  blocks: LegacyDocBlock[]
  warnings: string[]
}

export interface LegacyPptSlide {
  title: string
  bullets: string[]
  notes: string
  imageDataUrl?: string
}

export interface LegacyPptPayload {
  widthPt: number
  heightPt: number
  slides: LegacyPptSlide[]
  warnings: string[]
}

export interface OfficePackEndpoint {
  url: string
  origin: string
  packId: string
  version: string
}

export interface OfficeBlobEndpoint {
  url: string
  blobId: string
  size: number
  watermarksStripped?: number
}

export interface OfficeCleanBytesResult {
  bytes: Uint8Array
  watermarksStripped: number
}

export interface UniverLoadResult {
  workbook: unknown
  warnings: string[]
  sheetNames: string[]
  hasMacros: boolean
  hasCharts: boolean
  hasPivots: boolean
  hasImages: boolean
  isLegacyFormat: boolean
  readOnlyFallback: boolean
}

export interface BinaryWriteResult {
  mtime: number
  size: number
  sig?: string
}

export interface OfficeFidelityReport {
  ext: string
  warnings: string[]
  hasMacros: boolean
  lossyRoundTrip: boolean
  recommendedSaveExt?: string | null
  docXmlBytes?: number
  tableCount?: number
  tableCellCount?: number
  headerFooterCount?: number
  sectionCount?: number
  isComplexForHtmlEditor?: boolean
  watermarkCount?: number
}

export interface OfficeFallbackPreviewSheet {
  name: string
  rows: string[][]
  totalRows: number
  totalCols: number
}

export interface OfficeFallbackPreviewParagraph {
  kind: 'heading' | 'paragraph' | 'list' | 'table'
  level?: number
  text?: string
  rows?: string[][]
}

export interface OfficeFallbackPreviewSlide {
  index: number
  title: string
  bullets: string[]
  notes?: string
}

export interface OfficeFallbackPreview {
  family: 'workbook' | 'document' | 'presentation'
  title: string
  summary: string
  sheets?: OfficeFallbackPreviewSheet[]
  paragraphs?: OfficeFallbackPreviewParagraph[]
  slides?: OfficeFallbackPreviewSlide[]
  warnings: string[]
}

export interface SystemFont {
  family: string
  monospaced: boolean
  weights: number[]
  fromPack?: string
}

export interface DetectedIde {
  id: string
  name: string
  command: string
  family: 'vscode' | 'zed' | 'jetbrains' | 'nvim' | 'custom'
  available: boolean
}

export interface IntegrationStatus {
  claudeBridgePort: number | null
  claudeClients: number
  mcpServerPort: number | null
  mcpToken: string | null
  ctlSocket: string | null
  detectedIdes: DetectedIde[]
  explorerMenu: boolean
  explorerFileMenu?: boolean
  explorerScope?: 'machine' | 'user' | 'none'
  appPaths?: boolean
  cliOnPath?: boolean
  toolsOnPath?: boolean
  gitBashForApps: boolean
  gitBashPath: string | null
  bash?: string | null
}

export interface McpSnippet {
  agent: string
  label: string
  command?: string
  configPath?: string
  snippet: string
}

export interface AgentDiffRequest {
  tabName: string
  oldFilePath: string
  newFilePath: string
  newFileContents: string
  source: 'claude' | 'mcp' | 'cli'
}

export interface AgentOpenFileRequest {
  filePath: string
  line?: number
  col?: number
  preview?: boolean
  view?: 'default' | 'markdown' | 'source' | 'visual' | 'split' | 'preview' | 'hex' | 'table'
  focus?: boolean
  waitId?: string
}

export interface AgentNotifyEvent {
  title: string
  body: string
  level: 'info' | 'attention' | 'error'
}

export interface SelectionSnapshot {
  text: string
  filePath: string
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  isEmpty: boolean
}

export interface OpenEditorInfo {
  path: string
  label: string
  isActive: boolean
  isDirty: boolean
  languageId?: string
}

export interface SessionChange {
  path: string
  relPath: string
  source: 'git' | 'session' | 'both'
  gitCode?: GitCode
  added: number
  removed: number
}

export interface UpdateState {
  currentVersion: string
  availableVersion: string | null
  releasePage: string | null
  status: 'idle' | 'checking' | 'downloading' | 'ready' | 'error'
  progress: number
  canCheck: boolean
  supportsAutoUpdate: boolean
  installSupported: boolean
  canInstall: boolean
  autoEnabled: boolean
  error: string | null
}

export interface UpdateNotification {
  key: string
  message: string
  detail?: string
  actionLabel: string
}

/**
 * Returns a user-facing notification for an update state, or `null` while still
 * checking, downloading, or waiting silently for an auto-download to finish.
 */
export function describeUpdateNotification(u: UpdateState): UpdateNotification | null {
  const ver = u.availableVersion?.trim()
  if (!ver) return null
  if (u.status === 'ready' && u.canInstall && u.installSupported) {
    return {
      key: `ready:${ver}`,
      message: t('common.updateReady', { version: ver }),
      detail: u.autoEnabled ? t('common.updateReadyDetail') : undefined,
      actionLabel: t('common.updateRestartNow')
    }
  }
  if (u.status !== 'idle') return null
  if (u.installSupported) {
    if (u.autoEnabled) return null
    return {
      key: `avail:${ver}`,
      message: t('common.updateAvailable', { version: ver }),
      actionLabel: t('common.updateDownloadInstall')
    }
  }
  if (u.releasePage) {
    return {
      key: `manual:${ver}`,
      message: t('common.updateAvailable', { version: ver }),
      actionLabel: t('common.updateReleaseNotes')
    }
  }
  return null
}

export interface DefaultTerminalState {
  available: boolean
  supported: boolean
  enabled: boolean
  terminalProxy: boolean
  error: string | null
}

export interface WindowLaunchSpec {
  profileId?: string
  cwd?: string
  layout?: LayoutMode
  elevated?: boolean
  openFile?: string
  line?: number
  col?: number
  diffLeft?: string
  diffRight?: string
}

export interface WindowBootInfo {
  windowsBuild?: number
  home: string
  handoff: boolean
  isElevated?: boolean
  /** Start the initial terminal tab elevated when launched from "Run as Administrator". */
  initialElevated?: boolean
  /** Initial shell profile ID for this window (tabs may use any profile). */
  profileId?: string
  layout?: LayoutMode
  /** Window view role: normal workspace window or standalone native Settings window. */
  view?: 'workspace' | 'settings'
  /** Optional initial Settings page when `view === 'settings'`. */
  settingsPage?: string | null
  openFile?: string
  line?: number
  col?: number
  diffLeft?: string
  diffRight?: string
  waitId?: string
}

export interface WindowsTerminalImportResult {
  schemes: ColorScheme[]
  defaultProfileName?: string
  sourcePath: string
}

export interface Bridge {
  platform: NodeJS.Platform
  win: {
    minimize(): void
    toggleMaximize(): void
    close(): void
    forceClose(): void
    newWindow(spec?: WindowLaunchSpec): Promise<void>
    openSettings?(page?: string, activeProfileId?: string): Promise<void>
    onSettingsNavigate(cb: (page: string | null) => void): () => void
    openFileInMain(path: string): Promise<void>
    openTabInMain(profileId: string, opts?: { elevated?: boolean }): Promise<void>
    onOpenTab(cb: (req: { profileId: string; elevated?: boolean }) => void): () => void
    setTitleBarColors(bg: string, fg: string): void
    setTheme(theme: 'system' | 'light' | 'dark'): void
    setEffects(material: WindowMaterial, dark: boolean): Promise<void>
    setAlwaysOnTop(on: boolean): Promise<void>
    setProgressBar(status: 'none' | 'normal' | 'error' | 'indeterminate' | 'paused', progress?: number): void
    requestAttention(critical?: boolean): void
    onMaximized(cb: (max: boolean) => void): void
    onFocusChange(cb: (focused: boolean) => void): void
    onCloseRequested(cb: () => void): () => void
    onMouseNav?(cb: (dir: 'back' | 'forward') => void): () => void
    onDragDrop(cb: (ev: { type: 'enter' | 'over' | 'drop' | 'leave'; paths: string[]; x: number; y: number }) => void): void
    ready(): void
  }
  workspace: {
    initial(): Promise<string>
    pick(): Promise<string | null>
    pickFile(filters?: { name: string; extensions: string[] }[]): Promise<string | null>
    saveAs(defaultPath: string, filters?: { name: string; extensions: string[] }[]): Promise<string | null>
  }
  term: {
    /** Starts a terminal using the requested profile (or active window/default profile). */
    create(
      cwd: string,
      cols: number,
      rows: number,
      profile: string,
      onData: (bytes: Uint8Array) => void,
      opts?: { elevated?: boolean }
    ): Promise<TermInfo>
    write(id: number, data: string): void
    silentCd(id: number, dir: string): Promise<boolean>
    ack(id: number, chars: number): void
    resize(id: number, cols: number, rows: number, pixelWidth?: number, pixelHeight?: number): void
    kill(id: number): void
    onExit(cb: (id: number, code: number) => void): () => void
    attach(id: number, cols: number, rows: number, onData: (bytes: Uint8Array) => void): Promise<TermInfo | null>
    handoffs(): Promise<number[]>
    onHandoff(cb: (id: number) => void): void
  }
  fs: {
    list(dir: string): Promise<DirEntry[]>
    read(path: string, opts?: { encoding?: string | null; allowLarge?: boolean | null }): Promise<ReadResult>
    probe(path: string): Promise<FileProbe | null>
    readHex(path: string, offset: number, length: number, includeMeta?: boolean): Promise<HexSlice>
    inspectArchive(path: string): Promise<ArchiveListing>
    readArchiveEntry(path: string, entryPath: string): Promise<ReadResult>
    readArchiveEntryBytes?(path: string, entryPath: string): Promise<Uint8Array>
    inspectSqlite(path: string): Promise<SqliteOverview>
    querySqlite(path: string, sql: string, limit?: number, offset?: number): Promise<SqliteQueryResult>
    inspectFont(path: string): Promise<FontOverview>
    write(
      path: string,
      text: string,
      opts?: { bom?: boolean; eol?: '\n' | '\r\n' | '\r'; encoding?: string | null }
    ): Promise<number>
    inspectBinary(path: string): Promise<BinaryFileMeta>
    readBytes(path: string): Promise<Uint8Array>
    writeBytes(path: string, bytes: Uint8Array, opts?: { createParents?: boolean }): Promise<number>
    exportBytes(
      defaultPath: string,
      bytes: Uint8Array,
      filters?: { name: string; extensions: string[] }[]
    ): Promise<string | null>
    saveAsset(docPath: string, bytes: Uint8Array, suggestedName: string, assetDirPattern: string): Promise<string>
    exportFile(defaultPath: string, content: string): Promise<string | null>
    stat(path: string): Promise<{ dir: boolean; size: number; mtime: number } | null>
    watch(root: string): Promise<void>
    unwatch(): Promise<void>
    watchFile(path: string): Promise<void>
    unwatchFile(path: string): Promise<void>
    onChange(cb: (changes: FileChange[]) => void): void
    reveal(path: string): void
    openExternal(path: string): void
    drives(): Promise<string[]>
    find(root: string): Promise<string[]>
    rename(from: string, to: string): Promise<void>
    copy(src: string, dst: string, opts?: { autoRename?: boolean }): Promise<string>
    trash(path: string): Promise<void>
    deletePermanent(path: string): Promise<void>
    startDrag(paths: string[], mode?: 'copy' | 'move'): Promise<'copied' | 'moved' | 'cancelled'>
    create(path: string, dir: boolean): Promise<void>
    /** Snapshot baseline helpers for Agent Changes review. */
    captureBaseline(path: string, text: string): Promise<void>
    getBaseline(path: string): Promise<string | null>
    listSessionChanges(root: string): Promise<SessionChange[]>
    resetBaselines(root: string): Promise<void>
  }
  office: {
    parseSpreadsheet(path: string): Promise<ParsedWorkbook>
    parseLegacyDoc(path: string): Promise<LegacyDocPayload>
    parseLegacyPpt(path: string): Promise<LegacyPptPayload>
    packEntryUrl(packId: string): Promise<OfficePackEndpoint>
    registerFileBlob(path: string, opts?: { stripWatermarks?: boolean }): Promise<OfficeBlobEndpoint>
    releaseFileBlob(blobId: string): Promise<void>
    readCleanBytes(path: string, stripWatermarks: boolean): Promise<OfficeCleanBytesResult>
    loadUniver(path: string): Promise<UniverLoadResult>
    saveUniver(path: string, originalPath: string | null, snapshotJson: string): Promise<BinaryWriteResult>
    inspectFidelity(path: string): Promise<OfficeFidelityReport>
    previewFile(path: string): Promise<OfficeFallbackPreview>
  }
  git: {
    status(root: string): Promise<GitState>
    show(path: string): Promise<string | null>
    showRef(root: string, spec: string): Promise<string | null>
    stageFile(path: string): Promise<void>
    unstageFile(path: string): Promise<void>
    stageFiles(root: string, paths: string[]): Promise<void>
    unstageFiles(root: string, paths: string[]): Promise<void>
    stageAll(root: string): Promise<void>
    unstageAll(root: string): Promise<void>
    revertFile(path: string): Promise<void>
    discardAll(root: string, includeUntracked?: boolean): Promise<void>
    applyPatch(root: string, patch: string, opts?: { cached?: boolean; reverse?: boolean }): Promise<void>
    commit(root: string, message: string, opts?: { amend?: boolean; noVerify?: boolean; signOff?: boolean }): Promise<string>
    lastCommitMessage(root: string): Promise<string>
    undoLastCommit(root: string): Promise<void>
    branches(root: string): Promise<GitBranchInfo[]>
    checkout(root: string, target: string, createNew?: boolean): Promise<void>
    createBranch(root: string, name: string, startPoint?: string): Promise<void>
    deleteBranch(root: string, name: string, force?: boolean): Promise<void>
    mergeBranch(root: string, name: string): Promise<string>
    fetch(root: string): Promise<string>
    pull(root: string, rebase?: boolean): Promise<string>
    push(root: string, setUpstream?: boolean): Promise<string>
    init(root: string): Promise<void>
    log(root: string, opts?: { limit?: number; skip?: number; branch?: string; path?: string; query?: string }): Promise<GitCommitInfo[]>
    commitFiles(root: string, oid: string): Promise<GitCommitFile[]>
    stashes(root: string): Promise<GitStashEntry[]>
    stashPush(root: string, message?: string, includeUntracked?: boolean): Promise<void>
    stashPop(root: string, refName: string): Promise<void>
    stashApply(root: string, refName: string): Promise<void>
    stashDrop(root: string, refName: string): Promise<void>
    operationAction(root: string, action: 'continue' | 'abort' | 'skip'): Promise<void>
    resolveConflict(path: string, side: 'ours' | 'theirs'): Promise<void>
    gutterDiff(path: string): Promise<GitDiffLineMarker[]>
    blame(path: string): Promise<GitBlameLine[]>
  }
  lsp: {
    statuses(root?: string): Promise<LspServerStatus[]>
    openDocument(root: string, path: string, languageId: string, text: string): Promise<boolean>
    changeDocument(path: string, version: number, text: string): Promise<void>
    saveDocument(path: string, text: string): Promise<void>
    closeDocument(path: string): Promise<void>
    hover(path: string, line: number, col: number): Promise<LspHoverResult | null>
    completion(path: string, line: number, col: number): Promise<LspCompletionItem[]>
    definition(path: string, line: number, col: number): Promise<LspLocation[]>
    references(path: string, line: number, col: number): Promise<LspLocation[]>
    signatureHelp(path: string, line: number, col: number): Promise<LspSignatureHelp | null>
    rename(path: string, line: number, col: number, newName: string): Promise<LspWorkspaceEdit | null>
    documentSymbols(path: string): Promise<LspDocumentSymbol[]>
    onDiagnostics(cb: (ev: LspDiagnosticsEvent) => void): () => void
  }
  symbols: {
    lookupDefinitions(
      root: string,
      symbol: string,
      fromPath?: string | null,
      limit?: number
    ): Promise<WorkspaceSymbolMatch[]>
    findReferences(root: string, symbol: string, limit?: number): Promise<WorkspaceReferenceMatch[]>
    resolveImport(root: string, fromPath: string, specifier: string): Promise<string | null>
    lookupExternal?(
      root: string,
      languageId: string,
      module: string,
      symbol?: string | null,
      fromPath?: string | null
    ): Promise<ExternalSymbolDoc | null>
    searchText(
      root: string,
      query: string,
      opts?: WorkspaceSearchOptions
    ): Promise<WorkspaceSearchResponse>
    replaceInFiles(
      root: string,
      query: string,
      replacement: string,
      opts?: WorkspaceSearchOptions & { paths?: string[] }
    ): Promise<WorkspaceReplaceResult>
  }
  fonts: {
    list(): Promise<SystemFont[]>
  }
  packs: {
    list(): Promise<PackStatus[]>
    readGrammars(): Promise<DeclarativeGrammar[]>
    install(id: string, onProgress: (ev: PackProgressEvent) => void): Promise<PackStatus>
    repair(id: string, onProgress: (ev: PackProgressEvent) => void): Promise<PackStatus>
    uninstall(id: string): Promise<PackStatus>
    cancel(id: string): Promise<void>
    addCustom(source: string): Promise<PackStatus>
    removeCustom(id: string): Promise<void>
    probeMirrors(): Promise<MirrorProbeResult[]>
    onChanged(cb: () => void): () => void
  }
  editors: {
    detect(): Promise<DetectedIde[]>
    openIn(ideId: string, workspace: string, file: string, line?: number, col?: number): Promise<void>
  }
  integrations: {
    status(): Promise<IntegrationStatus>
    snippets(): Promise<McpSnippet[]>
    updateWorkspace(root: string): Promise<void>
    reportSelection(sel: SelectionSnapshot | null): void
    reportEditors(tabs: OpenEditorInfo[]): void
    sendAtMention(filePath: string, lineStart?: number, lineEnd?: number): Promise<boolean>
    resolveDiff(tabName: string, decision: 'accept' | 'reject' | 'closed', finalContents?: string): Promise<void>
    completeWait(waitId: string): void
    onOpenFile(cb: (req: AgentOpenFileRequest) => void): void
    onOpenDiff(cb: (req: AgentDiffRequest) => void): void
    onCloseDiff(cb: (tabName: string | null) => void): void
    onSetLayout(cb: (layout: LayoutMode) => void): void
    onNotify(cb: (ev: AgentNotifyEvent) => void): void
    onStatusChange(cb: (status: IntegrationStatus) => void): () => void
  }
  clipboard: {
    write(text: string): void
    read(): Promise<string>
    readImagePng(): Promise<Uint8Array | null>
  }
  history: {
    record(r: CommandRecord): Promise<void>
    get(id: number): Promise<HistoryEntry | null>
    search(q: HistoryQuery): Promise<HistoryEntry[]>
    output(id: number): Promise<{ text: string; truncated: boolean } | null>
    remove(id: number): Promise<void>
    clear(): Promise<void>
  }
  settings: {
    get(): Promise<SettingsState>
    set(path: string[], value: unknown): Promise<SettingsState>
    reset(path: string[]): Promise<SettingsState>
    importWindowsTerminal(): Promise<WindowsTerminalImportResult | null>
    onChange(cb: (s: SettingsState) => void): () => void
  }
  updates: {
    get(): Promise<UpdateState>
    check(): Promise<UpdateState>
    setEnabled(enabled: boolean): Promise<UpdateState>
    install(): Promise<UpdateState>
    onChange(cb: (state: UpdateState) => void): () => void
  }
  defaultTerminal: {
    get(): Promise<DefaultTerminalState>
    set(enabled: boolean): Promise<DefaultTerminalState>
  }
  fileUrl(path: string): string
  menu(items: MenuItem[], anchor?: MenuAnchor): Promise<string | null>
  confirm(message: string, detail: string, buttons: string[]): Promise<number>
  devtools(): void
  sys: WindowBootInfo
}

export interface MenuAnchor {
  x: number
  y: number
  rect?: DOMRect
  preferAbove?: boolean
  align?: 'left' | 'right'
}

export interface MenuItem {
  id?: string
  label?: string
  accel?: string
  enabled?: boolean
  separator?: boolean
  icon?: string
  danger?: boolean
  checked?: boolean
  hint?: string
  header?: boolean
  submenu?: MenuItem[]
}
