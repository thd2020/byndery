// The contract between the renderer and the Rust backend (src-tauri).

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

export interface GitState {
  root: string | null
  branch: string | null
  ahead: number
  behind: number
  files: Record<string, GitCode>
  ignored: string[]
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
  view?: 'default' | 'markdown' | 'source' | 'visual' | 'split'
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
    openSettings?(page?: string): Promise<void>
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
    onDragDrop(cb: (ev: { type: 'enter' | 'over' | 'drop' | 'leave'; paths: string[]; x: number; y: number }) => void): void
    ready(): void
  }
  workspace: {
    initial(): Promise<string>
    pick(): Promise<string | null>
    pickFile(filters?: { name: string; extensions: string[] }[]): Promise<string | null>
    saveAs(defaultPath: string): Promise<string | null>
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
    read(path: string): Promise<ReadResult>
    write(path: string, text: string, opts?: { bom?: boolean; eol?: '\n' | '\r\n' | '\r' }): Promise<number>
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
    trash(path: string): Promise<void>
    create(path: string, dir: boolean): Promise<void>
    /** Snapshot baseline helpers for Agent Changes review. */
    captureBaseline(path: string, text: string): Promise<void>
    getBaseline(path: string): Promise<string | null>
    listSessionChanges(root: string): Promise<SessionChange[]>
    resetBaselines(root: string): Promise<void>
  }
  git: {
    status(root: string): Promise<GitState>
    show(path: string): Promise<string | null>
    stageFile(path: string): Promise<void>
    revertFile(path: string): Promise<void>
  }
  fonts: {
    list(): Promise<SystemFont[]>
  }
  packs: {
    list(): Promise<PackStatus[]>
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
    onStatusChange(cb: (status: IntegrationStatus) => void): void
  }
  clipboard: {
    write(text: string): void
    read(): Promise<string>
    readImagePng(): Promise<Uint8Array | null>
  }
  history: {
    record(r: CommandRecord): void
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
    onChange(cb: (s: SettingsState) => void): void
  }
  updates: {
    get(): Promise<UpdateState>
    check(): Promise<UpdateState>
    setEnabled(enabled: boolean): Promise<UpdateState>
    install(): Promise<UpdateState>
    onChange(cb: (state: UpdateState) => void): void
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
