// Lightweight browser-only Bridge fallback used when previewing the Vite
// renderer outside Tauri. Never executed inside the desktop Tauri runtime.

import type { Bridge, DirEntry, SessionChange } from '../../shared/api'
import type { PackStatus } from '../../shared/packs'
import { defaultCursorForShell, defaultSchemeForShell } from '../../shared/schemes'
import {
  DEFAULT_SETTINGS,
  deletePath,
  merge,
  pruneUserDefaults,
  setPath,
  type Profile,
  type Settings,
  type SettingsState
} from '../../shared/settings'

const SAMPLE_MD = `---
title: Byndery Architecture Notes
status: production
tags: [terminal, markdown, agents]
updated: 2026-12-04
---

# Byndery Workspace Guide

Byndery combines a **multi-shell terminal**, a *fast file explorer*, and a \`WYSIWYG\` Markdown editor in one lightweight window. Press ==Ctrl+E== to switch between **Visual**, **Split**, and **Source** modes at any time.

> [!TIP]+ Keyboard-first workflow
> Type \`/\` on any blank line for the block picker, select text for the floating formatting toolbar, or press \`Ctrl+L\` to send lines straight to Claude Code or Codex as \`@path#L1-10\`.

> [!TIP]
> Open any installed shell (PowerShell, Git Bash, WSL, Command Prompt, or Zsh) as a tab or split pane in the same window, or open it in its own window.

## Feature Comparison

| Capability | Visual Mode | Source Mode | Lossless Git Diff |
| :--- | :---: | :---: | ---: |
| Interactive Tables | Live Grid | Pipe Syntax | 100% Exact |
| Math Equations | KaTeX Render | LaTeX | 100% Exact |
| Mermaid Diagrams | Live SVG | Fenced Block | 100% Exact |
| Agent Reload | Highlight Glow | Highlight Glow | Native O(1) |

## Inline & Block Mathematics

The terminal flow-control watermark holds at $W = 512\\,\\text{KiB}$ with batching interval $\\Delta t = 5\\,\\text{ms}$.

$$
\\text{Throughput} = \\frac{1}{N} \\sum_{i=1}^{N} \\frac{\\text{bytes}_i}{t_i} \\ge 120\\,\\text{MB/s}
$$

## System Data Flow

\`\`\`mermaid
flowchart LR
  PTY["Native PTY (ConPTY / Unix)"] -->|"Binary Channel"| XTerm["xterm.js WebGL2"]
  FS["File Watcher & Git"] --> Tree["File Tree + Changes"]
  Agent["Claude Code / Codex / MCP"] <-->|"WebSocket / HTTP MCP"| Editor["Markdown & Diff Modes"]
\`\`\`

## Code Example

\`\`\`typescript
export async function openInWorkspace(path: string, line = 1): Promise<void> {
  await api.editors.openIn('auto', workspaceRoot, path, line)
}
\`\`\`

## Release Checklist

- [x] Remove prompt-level shell blending; enforce one shell per window
- [x] Upgrade PTY IPC to binary channels with split panes and search
- [x] Build 3-zone Settings Studio with live terminal preview and 25 schemes
- [ ] Publish optional MSYS2, Starship, Clink, and Nerd Font packs[^1]

[^1]: Optional packs install on demand with SHA-256 verification and China/Global mirror support.
`

const SAMPLE_TS = `import { resolveSchemePalette } from '../shared/schemes'

export interface PaneNode {
  id: string
  kind: 'leaf' | 'split'
  direction?: 'horizontal' | 'vertical'
  ratio?: number
}

export function createTerminalTheme(schemeId: string, dark: boolean) {
  return resolveSchemePalette(schemeId, dark)
}
`

export function createBrowserPreviewBridge(): Bridge {
  let userLayer: Record<string, unknown> = {}
  const settingsListeners = new Set<(s: SettingsState) => void>()
  const packsListeners = new Set<() => void>()
  const openTabListeners = new Set<(req: { profileId: string; elevated?: boolean }) => void>()
  const exitListeners = new Set<(id: number, code: number) => void>()
  const termStreams = new Map<number, (b: Uint8Array) => void>()
  let nextTermId = 1

  const files = new Map<string, string>([
    ['/workspace/README.md', SAMPLE_MD],
    ['/workspace/src/terminal.ts', SAMPLE_TS],
    ['/workspace/docs/architecture.md', '# Architecture\n\nClean single-shell windows.\n'],
    ['/workspace/package.json', '{\n  "name": "byndery",\n  "version": "0.1.0"\n}\n']
  ])
  const baselines = new Map<string, string>([
    ['/workspace/src/terminal.ts', `import { resolveSchemePalette } from '../shared/schemes'\n\nexport function createTerminalTheme(schemeId: string, dark: boolean) {\n  return resolveSchemePalette(schemeId, dark)\n}\n`]
  ])

  const profiles: Profile[] = [
    {
      ...DEFAULT_SETTINGS.profileDefaults,
      id: 'zsh', name: 'Zsh', icon: 'zsh', accent: '#2bb68b', shellKind: 'zsh',
      command: '', program: '/bin/zsh', args: [], startIn: '', env: {}, hidden: false, detected: true
    },
    {
      ...DEFAULT_SETTINGS.profileDefaults,
      id: 'bash', name: 'Bash', icon: 'bash', accent: '#68a063', shellKind: 'bash',
      command: '', program: '/bin/bash', args: [], startIn: '', env: {}, hidden: false, detected: true
    },
    {
      ...DEFAULT_SETTINGS.profileDefaults,
      id: 'pwsh', name: 'PowerShell 7', icon: 'pwsh', accent: '#4f8fe6', shellKind: 'pwsh',
      command: '', program: 'pwsh', args: [], startIn: '', env: {}, hidden: false, detected: true
    }
  ]

  const buildSettings = (): SettingsState => {
    const effective = merge(DEFAULT_SETTINGS, userLayer) as Settings
    const userPd = (userLayer.profileDefaults && typeof userLayer.profileDefaults === 'object'
      ? userLayer.profileDefaults
      : {}) as Record<string, unknown>
    const resolved = profiles.map((p) => {
      const ov = effective.profiles[p.id] ?? {}
      const shellBase = {
        ...DEFAULT_SETTINGS.profileDefaults,
        colorScheme: defaultSchemeForShell(p.shellKind),
        cursorStyle: defaultCursorForShell(p.shellKind)
      }
      const withUserPd = merge(shellBase, userPd)
      return merge({ ...p, ...withUserPd }, ov) as Profile
    })
    return {
      effective,
      user: userLayer as SettingsState['user'],
      profiles: resolved,
      file: '/home/user/.config/byndery/settings.json'
    }
  }

  const packs: PackStatus[] = [
    {
      manifest: {
        id: 'msys2-zsh', name: 'MSYS2 + Zsh Environment', version: '2026.11', kind: 'shell-env',
        summary: 'Optional Unix shell environment for Windows x64 with zsh, git, and pacman.',
        description: 'Installs an isolated UCRT64 MSYS2 toolchain on demand with Tsinghua TUNA and global mirror support.',
        license: 'GPL-3.0 / MIT', homepage: 'https://www.msys2.org', official: true,
        platforms: { 'windows-x64': { artifacts: [] } }, provides: { profiles: ['msys2-zsh'] }
      },
      supported: true, installed: false, installedVersion: null, updateAvailable: false, healthy: false, missing: [], installPath: null
    },
    {
      manifest: {
        id: 'starship', name: 'Starship Prompt', version: '1.22.1', kind: 'prompt',
        summary: 'Cross-shell prompt written in Rust for zsh, bash, PowerShell, and cmd.',
        description: 'Installs the Starship prompt binary inside Byndery packs without modifying global PATH unless enabled.',
        license: 'ISC', homepage: 'https://starship.rs', official: true,
        platforms: { any: { artifacts: [] } }, provides: { prompt: 'starship', bins: ['starship'] }
      },
      supported: true, installed: true, installedVersion: '1.22.1', updateAvailable: false, healthy: true, missing: [], installPath: '/home/user/.local/share/byndery/packs/starship'
    },
    {
      manifest: {
        id: 'nerd-symbols', name: 'Symbols Nerd Font Mono', version: '3.3.0', kind: 'font',
        summary: 'Fallback symbol font adding Nerd icons to any monospace font.',
        description: 'Lightweight ~2 MB symbol fallback font loaded dynamically into terminals.',
        license: 'MIT', homepage: 'https://www.nerdfonts.com', official: true,
        platforms: { any: { artifacts: [] } }, provides: { fonts: [] }
      },
      supported: true, installed: true, installedVersion: '3.3.0', updateAvailable: false, healthy: true, missing: [], installPath: '/home/user/.local/share/byndery/packs/nerd-symbols'
    },
    {
      manifest: {
        id: 'cli-essentials', name: 'CLI Essentials (rg, fd, fzf, bat, jq)', version: '2026.11', kind: 'cli-tools',
        summary: 'Standalone search and inspection tools (rg, fd, fzf, bat, jq) for terminal sessions.',
        description: 'Installs ripgrep, fd, fzf, bat, and jq into your local packs bin folder.',
        license: 'MIT / Apache-2.0', homepage: 'https://github.com/thd2020/byndery', official: true,
        platforms: { any: { artifacts: [] } }, provides: { bins: ['rg', 'fd', 'fzf', 'bat', 'jq'] }
      },
      supported: true, installed: false, installedVersion: null, updateAvailable: false, healthy: false, missing: [], installPath: null
    }
  ]

  const enc = new TextEncoder()

  return {
    platform: 'linux',
    sys: { home: '/home/user', handoff: false, isElevated: false, profileId: 'zsh', layout: 'workspace' },
    win: {
      minimize: () => {},
      toggleMaximize: () => {},
      close: () => {},
      forceClose: () => {},
      newWindow: async () => {},
      onSettingsNavigate: () => () => {},
      openFileInMain: async () => {},
      openTabInMain: async (profileId, opts) => {
        for (const fn of openTabListeners) fn({ profileId, elevated: !!opts?.elevated })
      },
      onOpenTab: (cb) => {
        openTabListeners.add(cb)
        return () => { openTabListeners.delete(cb) }
      },
      setTitleBarColors: () => {},
      setTheme: () => {},
      setEffects: async () => {},
      setAlwaysOnTop: async () => {},
      setProgressBar: () => {},
      requestAttention: () => {},
      onMaximized: () => {},
      onFocusChange: () => {},
      onCloseRequested: () => () => {},
      onDragDrop: () => {},
      ready: () => {}
    },
    workspace: {
      initial: async () => '/workspace',
      pick: async () => '/workspace',
      pickFile: async () => null,
      saveAs: async (p) => p
    },
    term: {
      create: async (cwd, _cols, _rows, profile, onData, opts) => {
        const id = nextTermId++
        termStreams.set(id, onData)
        setTimeout(() => {
          onData(enc.encode(
            `\x1b]7;file://localhost${cwd}\x07` +
            `\x1b]133;A\x07\x1b[38;5;79m➜\x1b[0m \x1b[1;38;5;110mbyndery\x1b[0m \x1b[38;5;244mgit:(\x1b[38;5;214mfeat/overhaul\x1b[38;5;244m)\x1b[0m $ ` +
            `npm test\r\n` +
            `\x1b[38;5;79m✓\x1b[0m 42 TypeScript tests passed (180ms)\r\n` +
            `\x1b[38;5;79m✓\x1b[0m 28 Rust backend tests passed (0.06s)\r\n` +
            `\x1b[38;5;244m  modified: \x1b[4msrc/terminal.ts:10:3\x1b[0m\r\n` +
            `\x1b]133;D;0\x07\x1b]133;A\x07\x1b[38;5;79m➜\x1b[0m \x1b[1;38;5;110mbyndery\x1b[0m \x1b[38;5;244mgit:(\x1b[38;5;214mfeat/overhaul\x1b[38;5;244m)\x1b[0m $ `
          ))
        }, 40)
        const p = profiles.find((x) => x.id === profile) ?? profiles[0]
        return { id, shell: p.shellKind, profile: p.id, profileName: p.name, cwd, integrated: true, elevated: !!opts?.elevated }
      },
      write: (id, data) => {
        const fn = termStreams.get(id)
        if (!fn) return
        if (data === '\r') fn(enc.encode('\r\n\x1b[38;5;79m➜\x1b[0m \x1b[1;38;5;110mbyndery\x1b[0m $ '))
        else fn(enc.encode(data))
      },
      silentCd: async (id, dir) => {
        const fn = termStreams.get(id)
        if (!fn) return false
        fn(enc.encode(`\x1b]7;file://localhost${dir}\x07`))
        return true
      },
      ack: () => {},
      resize: () => {},
      kill: (id) => {
        termStreams.delete(id)
        for (const fn of exitListeners) fn(id, 0)
      },
      onExit: (cb) => {
        exitListeners.add(cb)
        return () => { exitListeners.delete(cb) }
      },
      attach: async () => null,
      handoffs: async () => [],
      onHandoff: () => {}
    },
    fs: {
      list: async (dir): Promise<DirEntry[]> => {
        if (dir === '/workspace') {
          return [
            { name: 'docs', path: '/workspace/docs', dir: true, symlink: false },
            { name: 'src', path: '/workspace/src', dir: true, symlink: false },
            { name: 'README.md', path: '/workspace/README.md', dir: false, symlink: false },
            { name: 'package.json', path: '/workspace/package.json', dir: false, symlink: false }
          ]
        }
        if (dir === '/workspace/src') {
          return [{ name: 'terminal.ts', path: '/workspace/src/terminal.ts', dir: false, symlink: false }]
        }
        if (dir === '/workspace/docs') {
          return [{ name: 'architecture.md', path: '/workspace/docs/architecture.md', dir: false, symlink: false }]
        }
        return []
      },
      read: async (path) => {
        const text = files.get(path)
        if (text == null) return { text: null, reason: 'missing', size: 0, mtime: 0 }
        return { text, size: text.length, mtime: Date.now(), bom: false, eol: '\n' }
      },
      write: async (path, text) => { files.set(path, text); return Date.now() },
      saveAsset: async (_docPath, _bytes, name) => `./README.assets/${name}`,
      exportFile: async (p) => p,
      stat: async (path) => files.has(path) ? { dir: false, size: files.get(path)!.length, mtime: Date.now() } : null,
      watch: async () => {},
      unwatch: async () => {},
      watchFile: async () => {},
      unwatchFile: async () => {},
      onChange: () => {},
      reveal: () => {},
      openExternal: () => {},
      drives: async () => ['/'],
      find: async () => [...files.keys()].map((k) => k.replace('/workspace/', '')),
      rename: async () => {},
      trash: async () => {},
      create: async (p, dir) => { if (!dir) files.set(p, '') },
      captureBaseline: async (p, t) => { if (!baselines.has(p)) baselines.set(p, t) },
      getBaseline: async (p) => baselines.get(p) ?? null,
      listSessionChanges: async (): Promise<SessionChange[]> => [
        { path: '/workspace/src/terminal.ts', relPath: 'src/terminal.ts', source: 'both', gitCode: 'M', added: 7, removed: 0 },
        { path: '/workspace/README.md', relPath: 'README.md', source: 'git', gitCode: 'M', added: 18, removed: 4 }
      ],
      resetBaselines: async () => { baselines.clear() }
    },
    git: {
      status: async () => ({
        root: '/workspace',
        branch: 'feat/overhaul',
        ahead: 2,
        behind: 0,
        files: { '/workspace/src/terminal.ts': 'M', '/workspace/README.md': 'M' },
        ignored: []
      }),
      show: async (p) => baselines.get(p) ?? files.get(p) ?? null,
      stageFile: async () => {},
      revertFile: async () => {}
    },
    fonts: {
      list: async () => [
        { family: 'MesloLGS NF', monospaced: true, weights: [400, 700] },
        { family: 'JetBrains Mono', monospaced: true, weights: [400, 500, 700] },
        { family: 'Cascadia Mono', monospaced: true, weights: [400, 600, 700] },
        { family: 'Fira Code', monospaced: true, weights: [400, 500, 700] },
        { family: 'Source Serif 4', monospaced: false, weights: [400, 600, 700] },
        { family: 'Inter', monospaced: false, weights: [400, 500, 600, 700] }
      ]
    },
    packs: {
      list: async () => packs,
      install: async (id, onProgress) => {
        onProgress({ packId: id, stage: 'downloading', fraction: 0.4 })
        await new Promise((r) => setTimeout(r, 200))
        onProgress({ packId: id, stage: 'done', fraction: 1 })
        const p = packs.find((x) => x.manifest.id === id)!
        p.installed = true; p.healthy = true; p.installedVersion = p.manifest.version
        for (const fn of packsListeners) fn()
        return p
      },
      repair: async (id, onProgress) => {
        onProgress({ packId: id, stage: 'done', fraction: 1 })
        for (const fn of packsListeners) fn()
        return packs.find((x) => x.manifest.id === id)!
      },
      uninstall: async (id) => {
        const p = packs.find((x) => x.manifest.id === id)!
        p.installed = false; p.healthy = false; p.installedVersion = null
        for (const fn of packsListeners) fn()
        return p
      },
      cancel: async () => {},
      addCustom: async () => packs[0],
      removeCustom: async () => {
        for (const fn of packsListeners) fn()
      },
      probeMirrors: async () => [
        { preset: 'global', latencyMs: 42, recommended: true },
        { preset: 'china', latencyMs: 118, recommended: false }
      ],
      onChanged: (cb) => {
        packsListeners.add(cb)
        return () => { packsListeners.delete(cb) }
      }
    },
    editors: {
      detect: async () => [
        { id: 'vscode', name: 'Visual Studio Code', command: 'code', family: 'vscode', available: true },
        { id: 'cursor', name: 'Cursor', command: 'cursor', family: 'vscode', available: true },
        { id: 'zed', name: 'Zed', command: 'zed', family: 'zed', available: true }
      ],
      openIn: async () => {}
    },
    integrations: {
      status: async () => ({
        claudeBridgePort: 54321, claudeClients: 1,
        mcpServerPort: 54322, mcpToken: 'preview-token',
        ctlSocket: '/tmp/byndery-ctl.sock',
        detectedIdes: [
          { id: 'vscode', name: 'Visual Studio Code', command: 'code', family: 'vscode', available: true },
          { id: 'cursor', name: 'Cursor', command: 'cursor', family: 'vscode', available: true }
        ],
        explorerMenu: true,
        explorerFileMenu: true,
        explorerScope: 'user',
        appPaths: false,
        cliOnPath: true,
        toolsOnPath: false,
        gitBashForApps: false,
        gitBashPath: null,
        bash: null
      }),
      snippets: async () => [
        { agent: 'Claude Code', label: 'Native IDE Bridge (Automatic)', snippet: 'Connected automatically in integrated terminals via CLAUDE_CODE_SSE_PORT.' },
        { agent: 'OpenAI Codex CLI', label: 'MCP Server', command: 'codex mcp add byndery -- byndery-cli mcp', snippet: 'codex mcp add byndery -- byndery-cli mcp' },
        { agent: 'Git / $EDITOR', label: 'Blocking Editor Mode', snippet: 'export EDITOR="byndery-cli --wait"' }
      ],
      updateWorkspace: async () => {},
      reportSelection: () => {},
      reportEditors: () => {},
      sendAtMention: async () => true,
      resolveDiff: async () => {},
      completeWait: () => {},
      onOpenFile: () => {},
      onOpenDiff: () => {},
      onCloseDiff: () => {},
      onSetLayout: () => {},
      onNotify: () => {},
      onStatusChange: () => {}
    },
    clipboard: {
      write: (t) => void navigator.clipboard?.writeText(t).catch(() => {}),
      read: async () => navigator.clipboard?.readText().catch(() => '') ?? '',
      readImagePng: async () => null
    },
    history: {
      record: () => {},
      search: async () => [
        { id: 1, command: 'npm test', cwd: '/workspace', exit: 0, durationMs: 240, startedAt: Date.now() - 60000, session: 's1', host: 'byndery', preview: '42 tests passed', outputBytes: 64 },
        { id: 2, command: 'git status -sb', cwd: '/workspace', exit: 0, durationMs: 18, startedAt: Date.now() - 120000, session: 's1', host: 'byndery', preview: '## feat/overhaul', outputBytes: 18 }
      ],
      output: async () => ({ text: '✓ 42 TypeScript tests passed\n✓ 28 Rust backend tests passed\n', truncated: false }),
      remove: async () => {},
      clear: async () => {}
    },
    settings: {
      get: async () => buildSettings(),
      set: async (path, value) => {
        setPath(userLayer, path, value)
        userLayer = pruneUserDefaults(
          userLayer,
          DEFAULT_SETTINGS,
          (pid) => {
            const prof = profiles.find((p) => p.id === pid)
            return prof ? defaultSchemeForShell(prof.shellKind) : undefined
          },
          (pid) => {
            const prof = profiles.find((p) => p.id === pid)
            return prof ? defaultCursorForShell(prof.shellKind) : undefined
          }
        )
        const s = buildSettings()
        for (const fn of settingsListeners) fn(s)
        return s
      },
      reset: async (path) => {
        deletePath(userLayer, path)
        const s = buildSettings()
        for (const fn of settingsListeners) fn(s)
        return s
      },
      importWindowsTerminal: async () => null,
      onChange: (cb) => { settingsListeners.add(cb) }
    },
    updates: {
      get: async () => ({
        currentVersion: '0.1.0', availableVersion: null, releasePage: null,
        status: 'idle', progress: 0, canCheck: true, supportsAutoUpdate: false,
        installSupported: false, canInstall: false, autoEnabled: true, error: null
      }),
      check: async () => ({
        currentVersion: '0.1.0', availableVersion: null, releasePage: null,
        status: 'idle', progress: 0, canCheck: true, supportsAutoUpdate: false,
        installSupported: false, canInstall: false, autoEnabled: true, error: null
      }),
      setEnabled: async () => ({
        currentVersion: '0.1.0', availableVersion: null, releasePage: null,
        status: 'idle', progress: 0, canCheck: true, supportsAutoUpdate: false,
        installSupported: false, canInstall: false, autoEnabled: true, error: null
      }),
      install: async () => ({
        currentVersion: '0.1.0', availableVersion: null, releasePage: null,
        status: 'idle', progress: 0, canCheck: true, supportsAutoUpdate: false,
        installSupported: false, canInstall: false, autoEnabled: true, error: null
      }),
      onChange: () => {}
    },
    defaultTerminal: {
      get: async () => ({ available: false, supported: false, enabled: false, terminalProxy: false, error: null }),
      set: async () => ({ available: false, supported: false, enabled: false, terminalProxy: false, error: null })
    },
    fileUrl: (abs) => abs,
    menu: async (_items, _anchor) => null,
    confirm: async () => 0,
    devtools: () => {}
  }
}
