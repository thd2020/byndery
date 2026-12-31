// Lightweight browser-only Bridge fallback used when previewing the Vite
// renderer outside Tauri. Never executed inside the desktop Tauri runtime.

import type {
  Bridge,
  DeclarativeGrammar,
  DirEntry,
  FileProbe,
  GitBranchInfo,
  GitCommitFile,
  GitCommitInfo,
  GitFileEntry,
  GitStashEntry,
  GitState,
  SessionChange
} from '../../shared/api'
import {
  capOutput,
  outputAllowed,
  redact,
  shouldRemember,
  type HistoryEntry
} from '../../shared/history'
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
title: Byndery Release Notes
status: active
tags: [terminal, editor, git, previews]
updated: 2026-12-13
---

# Byndery Workspace Guide

Byndery combines a **multi-shell terminal**, a *fast file explorer*, an **IDE-grade Source Control panel**, in-place media/binary previews, and a multi-format code & Markdown editor. Press ==Ctrl+E== to toggle views at any time.

> [!TIP]+ Keyboard-first workflow
> Type \`/\` on any blank line for the block picker, press \`F8\` to jump between lint diagnostics, or press \`Ctrl+Shift+G\` to open Source Control.

## Feature Comparison

| Capability | Built-in | Extensions | Lossless Git Diff |
| :--- | :---: | :---: | ---: |
| Syntax & Standard Lint | Instant Local | LSP + Heavy Lint | 100% Exact |
| In-Place Previews | Media, DB, Hex, CSV | Custom Manifests | Read-Only Safe |
| Source Control | Stage, Commit, Graph | Git Aliases | Native Porcelain v2 |

## Code Example

\`\`\`typescript
export async function openInWorkspace(path: string, line = 1): Promise<void> {
  await api.editors.openIn('auto', workspaceRoot, path, line)
}
\`\`\`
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

const SAMPLE_CSV = `language,category,lint_tier,extension_lsp,startup_ms
TypeScript,Code,Built-in Lezer,typescript-language-server,12
Python,Code,Built-in Lezer,ruff / pyright,14
Rust,Code,Built-in Lezer,rust-analyzer,18
JSON,Config,Built-in Strict + Format,none,3
YAML,Config,Built-in Parser,none,5
TOML,Config,Built-in Validator,none,4
Zig,Systems,Declarative Extension,zls,6
`

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f2027"/>
      <stop offset="50%" stop-color="#203a43"/>
      <stop offset="100%" stop-color="#2c5364"/>
    </linearGradient>
  </defs>
  <rect width="320" height="180" rx="14" fill="url(#bg)"/>
  <circle cx="96" cy="90" r="36" fill="none" stroke="#2bb68b" stroke-width="5"/>
  <path d="M84 90 l10 10 l18 -22" fill="none" stroke="#80f2cc" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="150" y="84" fill="#eef4f8" font-family="system-ui, sans-serif" font-size="22" font-weight="600">Byndery</text>
  <text x="150" y="108" fill="#9fb6c4" font-family="ui-monospace, monospace" font-size="12">SVG Live Preview</text>
</svg>
`

const SAMPLE_JSON = `{
  "name": "byndery-demo",
  "version": "0.2.0",
  "lint": {
    "standard": true,
    "extensions": ["lang-typescript", "lang-rust"]
  }
}
`

function buildTinyWavDataUrl(): string {
  const sampleRate = 8000
  const seconds = 1.5
  const numSamples = Math.floor(sampleRate * seconds)
  const buf = new ArrayBuffer(44 + numSamples * 2)
  const view = new DataView(buf)
  const writeStr = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + numSamples * 2, true)
  writeStr(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, numSamples * 2, true)
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate
    const env = Math.sin(Math.PI * (i / numSamples))
    const sample = Math.sin(2 * Math.PI * 440 * t) * 0.45 * env + Math.sin(2 * Math.PI * 660 * t) * 0.25 * env
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true)
  }
  const bytes = new Uint8Array(buf)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return `data:audio/wav;base64,${btoa(bin)}`
}

const SAMPLE_WASM_BYTES = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01,
  0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01,
  0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x09,
  0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a,
  0x0b, 0x00, 0x10, 0x04, 0x6e, 0x61, 0x6d, 0x65,
  0x01, 0x06, 0x01, 0x00, 0x03, 0x61, 0x64, 0x64
]

export function createBrowserPreviewBridge(): Bridge {
  let userLayer: Record<string, unknown> = {}
  const settingsListeners = new Set<(s: SettingsState) => void>()
  const packsListeners = new Set<() => void>()
  const openTabListeners = new Set<(req: { profileId: string; elevated?: boolean }) => void>()
  const exitListeners = new Set<(id: number, code: number) => void>()
  const termStreams = new Map<number, (b: Uint8Array) => void>()
  let nextTermId = 1

  const wavDataUrl = typeof btoa === 'function' ? buildTinyWavDataUrl() : ''
  const svgDataUrl =
    typeof btoa === 'function' ? `data:image/svg+xml;base64,${btoa(SAMPLE_SVG)}` : ''

  const files = new Map<string, string>([
    ['/workspace/README.md', SAMPLE_MD],
    ['/workspace/src/terminal.ts', SAMPLE_TS],
    ['/workspace/docs/architecture.md', '# Architecture\n\nClean multi-shell windows.\n'],
    ['/workspace/package.json', SAMPLE_JSON],
    ['/workspace/data/metrics.csv', SAMPLE_CSV],
    ['/workspace/assets/badge.svg', SAMPLE_SVG]
  ])
  const binaryFiles = new Map<string, Uint8Array>()
  const baselines = new Map<string, string>([
    [
      '/workspace/src/terminal.ts',
      `import { resolveSchemePalette } from '../shared/schemes'\n\nexport function createTerminalTheme(schemeId: string, dark: boolean) {\n  return resolveSchemePalette(schemeId, dark)\n}\n`
    ]
  ])

  let currentBranch = 'feat/v0.2'
  let gitEntries: GitFileEntry[] = [
    {
      path: '/workspace/src/terminal.ts',
      relPath: 'src/terminal.ts',
      indexStatus: 'M',
      worktreeStatus: '.',
      code: 'M',
      staged: true,
      unstaged: false,
      untracked: false,
      conflicted: false,
      added: 7,
      removed: 0
    },
    {
      path: '/workspace/README.md',
      relPath: 'README.md',
      indexStatus: '.',
      worktreeStatus: 'M',
      code: 'M',
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
      added: 14,
      removed: 3
    },
    {
      path: '/workspace/data/metrics.csv',
      relPath: 'data/metrics.csv',
      indexStatus: '?',
      worktreeStatus: '?',
      code: 'U',
      staged: false,
      unstaged: false,
      untracked: true,
      conflicted: false,
      added: 8,
      removed: 0
    }
  ]

  let gitCommits: GitCommitInfo[] = [
    {
      oid: 'a7f3c91d4b82e10a9f4c2b6d8e1a3c5f7b9d0e2a',
      shortOid: 'a7f3c91',
      parents: ['5dc8d6a1234567890abcdef1234567890abcdef1'],
      refs: ['HEAD -> feat/v0.2', 'origin/feat/v0.2'],
      author: 'Byndery Developer',
      email: 'dev@byndery.dev',
      timestamp: Math.floor(Date.now() / 1000) - 1800,
      subject: 'feat(editor): add built-in linting and language extensions',
      body: 'Adds standard Lezer/format diagnostics built-in and LSP integration via extensions.'
    },
    {
      oid: '5dc8d6a1234567890abcdef1234567890abcdef1',
      shortOid: '5dc8d6a',
      parents: ['9c70ed91234567890abcdef1234567890abcdef2', 'e12b34c1234567890abcdef1234567890abcdef3'],
      refs: ['main', 'origin/main', 'tag: v0.1.2'],
      author: 'Byndery Developer',
      email: 'dev@byndery.dev',
      timestamp: Math.floor(Date.now() / 1000) - 86400,
      subject: 'merge: release v0.1.2 standalone settings and multi-shell tabs',
      body: ''
    },
    {
      oid: 'e12b34c1234567890abcdef1234567890abcdef3',
      shortOid: 'e12b34c',
      parents: ['9c70ed91234567890abcdef1234567890abcdef2'],
      refs: ['feat/previews'],
      author: 'Byndery Developer',
      email: 'dev@byndery.dev',
      timestamp: Math.floor(Date.now() / 1000) - 120000,
      subject: 'feat(preview): add image, audio, SQLite, archive, and hex viewers',
      body: ''
    },
    {
      oid: '9c70ed91234567890abcdef1234567890abcdef2',
      shortOid: '9c70ed9',
      parents: [],
      refs: [],
      author: 'Byndery Developer',
      email: 'dev@byndery.dev',
      timestamp: Math.floor(Date.now() / 1000) - 210000,
      subject: 'docs(readme): overhaul README with mature project structure',
      body: ''
    }
  ]

  let gitBranches: GitBranchInfo[] = [
    {
      name: 'feat/v0.2',
      remote: false,
      current: true,
      upstream: 'origin/feat/v0.2',
      ahead: 2,
      behind: 0,
      oid: 'a7f3c91',
      subject: 'feat(editor): add built-in linting and language extensions'
    },
    {
      name: 'main',
      remote: false,
      current: false,
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      oid: '5dc8d6a',
      subject: 'merge: release v0.1.2 standalone settings and multi-shell tabs'
    },
    {
      name: 'origin/main',
      remote: true,
      current: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      oid: '5dc8d6a',
      subject: 'merge: release v0.1.2 standalone settings and multi-shell tabs'
    }
  ]

  let gitStashes: GitStashEntry[] = [
    {
      refName: 'stash@{0}',
      index: 0,
      branch: 'feat/v0.2',
      message: 'WIP: translucent pane gradient experiments',
      timestamp: Math.floor(Date.now() / 1000) - 5400
    }
  ]

  const buildGitState = (): GitState => {
    const fileMap: Record<string, GitState['files'][string]> = {}
    for (const e of gitEntries) fileMap[e.path] = e.code
    return {
      root: '/workspace',
      gitDir: '/workspace/.git',
      branch: currentBranch,
      headOid: gitCommits[0]?.shortOid ?? 'a7f3c91',
      upstream: `origin/${currentBranch}`,
      ahead: 2,
      behind: 0,
      unborn: false,
      operation: null,
      files: fileMap,
      entries: [...gitEntries],
      ignored: [],
      error: null
    }
  }

  const profiles: Profile[] = [
    {
      ...DEFAULT_SETTINGS.profileDefaults,
      id: 'zsh',
      name: 'Zsh',
      icon: 'zsh',
      accent: '#2bb68b',
      shellKind: 'zsh',
      command: '',
      program: '/bin/zsh',
      args: [],
      startIn: '',
      env: {},
      hidden: false,
      detected: true
    },
    {
      ...DEFAULT_SETTINGS.profileDefaults,
      id: 'bash',
      name: 'Bash',
      icon: 'bash',
      accent: '#68a063',
      shellKind: 'bash',
      command: '',
      program: '/bin/bash',
      args: [],
      startIn: '',
      env: {},
      hidden: false,
      detected: true
    },
    {
      ...DEFAULT_SETTINGS.profileDefaults,
      id: 'pwsh',
      name: 'PowerShell 7',
      icon: 'pwsh',
      accent: '#4f8fe6',
      shellKind: 'pwsh',
      command: '',
      program: 'pwsh',
      args: [],
      startIn: '',
      env: {},
      hidden: false,
      detected: true
    }
  ]

  const buildSettings = (): SettingsState => {
    const effective = merge(DEFAULT_SETTINGS, userLayer) as Settings
    const userPd = (
      userLayer.profileDefaults && typeof userLayer.profileDefaults === 'object' ? userLayer.profileDefaults : {}
    ) as Record<string, unknown>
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
        id: 'lang-nix-zig-hcl',
        name: 'Systems & Infrastructure Grammars',
        version: '1.0.0',
        kind: 'language',
        summary: 'Declarative syntax highlighting for Zig, Nix, HCL/Terraform, Justfile, Cue, and Starlark.',
        description:
          'Adds lightweight declarative grammars for systems and infrastructure formats without relaxing editor security.',
        license: 'MIT',
        homepage: 'https://github.com/thd2020/byndery',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: {
          grammars: [
            { id: 'zig', name: 'Zig', extensions: ['zig'], grammarFile: 'grammars/zig.json' },
            { id: 'nix', name: 'Nix', extensions: ['nix'], grammarFile: 'grammars/nix.json' },
            { id: 'hcl', name: 'HCL / Terraform', extensions: ['tf', 'tfvars', 'hcl'], grammarFile: 'grammars/hcl.json' }
          ]
        }
      },
      supported: true,
      installed: true,
      installedVersion: '1.0.0',
      updateAvailable: false,
      healthy: true,
      missing: [],
      installPath: '/home/user/.local/share/byndery/packs/lang-nix-zig-hcl'
    },
    {
      manifest: {
        id: 'lang-typescript',
        name: 'TypeScript & JavaScript Intelligence',
        version: '1.0.0',
        kind: 'language',
        summary: 'Cross-file type checking, hover documentation, completions, and go-to-definition via LSP.',
        description:
          'Connects Byndery to typescript-language-server for multi-file symbol resolution and strict TypeScript diagnostics.',
        license: 'Apache-2.0',
        homepage: 'https://github.com/typescript-language-server/typescript-language-server',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: {
          lsp: [
            {
              id: 'typescript-language-server',
              name: 'TypeScript Language Server',
              command: 'typescript-language-server',
              args: ['--stdio'],
              languageIds: ['typescript', 'javascript', 'typescriptreact', 'javascriptreact'],
              extensions: ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'],
              rootMarkers: ['tsconfig.json', 'package.json'],
              installCommand: 'npm install -g typescript-language-server typescript'
            }
          ]
        }
      },
      supported: true,
      installed: false,
      installedVersion: null,
      updateAvailable: false,
      healthy: false,
      missing: [],
      installPath: null
    },
    {
      manifest: {
        id: 'lang-rust',
        name: 'Rust Intelligence (rust-analyzer)',
        version: '1.0.0',
        kind: 'language',
        summary: 'Macro expansion, borrow/type checking, hover types, and go-to-definition for Rust.',
        description: 'Connects Byndery to rust-analyzer over stdio JSON-RPC for full Cargo workspace intelligence.',
        license: 'MIT / Apache-2.0',
        homepage: 'https://rust-analyzer.github.io',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: {
          lsp: [
            {
              id: 'rust-analyzer',
              name: 'rust-analyzer',
              command: 'rust-analyzer',
              args: [],
              languageIds: ['rust'],
              extensions: ['rs'],
              rootMarkers: ['Cargo.toml'],
              installCommand: 'rustup component add rust-analyzer'
            }
          ]
        }
      },
      supported: true,
      installed: false,
      installedVersion: null,
      updateAvailable: false,
      healthy: false,
      missing: [],
      installPath: null
    },
    {
      manifest: {
        id: 'office-onlyoffice',
        name: 'ONLYOFFICE Suite',
        version: '1.0.0',
        kind: 'office-editor',
        summary: 'Full offline 3-in-1 MS Office suite (Word, Excel, PowerPoint) with high-fidelity Canvas rendering.',
        description:
          'Optional unmodified offline ONLYOFFICE web suite (Word, Excel, PowerPoint) using x2t-wasm and your local OS fonts for near-100% MS Office fidelity on large engineering documents.',
        license: 'AGPL-3.0-only',
        homepage: 'https://www.onlyoffice.com/',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: {
          editorEngine: {
            id: 'onlyoffice',
            name: 'ONLYOFFICE Suite',
            family: 'suite',
            extensions: [
              'docx', 'docm', 'dotx', 'dotm', 'doc', 'odt', 'rtf',
              'xlsx', 'xlsm', 'xlsb', 'xls', 'ods',
              'pptx', 'pptm', 'ppsx', 'potx', 'ppt', 'odp'
            ],
            entryHtml: 'index.html',
            licenseNotice:
              'ONLYOFFICE Desktop/Web Editors are licensed under GNU AGPL-3.0-only with Section 7 additional terms (preserving ONLYOFFICE branding and notices). It installs as an optional unmodified standalone web extension in your local data directory; full license text and upstream source notice are included inside the pack.'
          }
        },
        healthCheck: ['index.html', 'LICENSE']
      },
      supported: true,
      installed: false,
      installedVersion: null,
      updateAvailable: false,
      healthy: false,
      missing: [],
      installPath: null,
      downloadSizeBytes: 48_000_000
    },
    {
      manifest: {
        id: 'office-univer-sheets',
        name: 'Univer Sheets',
        version: '1.0.0',
        kind: 'office-editor',
        summary: 'Full-featured Excel spreadsheet editor (.xlsx, .xlsm, .xls, .xlsb, .ods) with formulas and styles.',
        description:
          'Optional offline Univer Sheets extension with 400+ Excel formulas, filtering, conditional formatting, data validation, and surgical .xlsx/.xlsm round-trip saving.',
        license: 'Apache-2.0',
        homepage: 'https://univer.ai/',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: {
          editorEngine: {
            id: 'univer-sheets',
            name: 'Univer Sheets',
            family: 'workbook',
            extensions: ['xlsx', 'xlsm', 'xlsb', 'xls', 'ods'],
            entryHtml: 'index.html'
          }
        }
      },
      supported: true,
      installed: false,
      installedVersion: null,
      updateAvailable: false,
      healthy: false,
      missing: [],
      installPath: null
    },
    {
      manifest: {
        id: 'office-umo-editor',
        name: 'Umo Editor',
        version: '1.0.0',
        kind: 'office-editor',
        summary: 'Paginated Word document studio (.docx, .doc, .odt, .rtf) with rich ribbon, tables, and print layout.',
        description:
          'Optional offline Umo Editor extension with paginated print view, styles, tables, headers/footers, and .docx import/export.',
        license: 'MIT',
        homepage: 'https://editor.umodoc.com/',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: {
          editorEngine: {
            id: 'umo-editor',
            name: 'Umo Editor',
            family: 'document',
            extensions: ['docx', 'docm', 'dotx', 'dotm', 'doc', 'odt', 'rtf'],
            entryHtml: 'index.html'
          }
        }
      },
      supported: true,
      installed: false,
      installedVersion: null,
      updateAvailable: false,
      healthy: false,
      missing: [],
      installPath: null
    },
    {
      manifest: {
        id: 'office-pptist',
        name: 'PPTist Presentation Studio',
        version: '1.0.0',
        kind: 'office-editor',
        summary: 'Modern PowerPoint slide editor (.pptx, .ppt, .odp) with vector shapes, charts, and Presenter mode.',
        description:
          'Optional offline PPTist slide editor with full canvas manipulation, charts, tables, themes, and fullscreen Presenter view.',
        license: 'AGPL-3.0-only',
        homepage: 'https://github.com/pipipi-pikachu/PPTist',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: {
          editorEngine: {
            id: 'pptist',
            name: 'PPTist',
            family: 'presentation',
            extensions: ['pptx', 'pptm', 'ppsx', 'potx', 'ppt', 'odp'],
            entryHtml: 'index.html',
            licenseNotice:
              'PPTist is licensed under GNU AGPL-3.0-only. It installs as an optional standalone web extension in your local data directory; full license text and upstream source notice are included inside the pack.'
          }
        }
      },
      supported: true,
      installed: false,
      installedVersion: null,
      updateAvailable: false,
      healthy: false,
      missing: [],
      installPath: null
    },
    {
      manifest: {
        id: 'msys2-zsh',
        name: 'MSYS2 + Zsh Environment',
        version: '2026.11',
        kind: 'shell-env',
        summary: 'Optional Unix shell environment for Windows x64 with zsh, git, and pacman.',
        description:
          'Installs an isolated UCRT64 MSYS2 toolchain on demand with Tsinghua TUNA and global mirror support.',
        license: 'GPL-3.0 / MIT',
        homepage: 'https://www.msys2.org',
        official: true,
        platforms: { 'windows-x64': { artifacts: [] } },
        provides: { profiles: ['msys2-zsh'] }
      },
      supported: true,
      installed: false,
      installedVersion: null,
      updateAvailable: false,
      healthy: false,
      missing: [],
      installPath: null
    },
    {
      manifest: {
        id: 'starship',
        name: 'Starship Prompt',
        version: '1.22.1',
        kind: 'prompt',
        summary: 'Cross-shell prompt written in Rust for zsh, bash, PowerShell, and cmd.',
        description: 'Installs the Starship prompt binary inside Byndery extensions without modifying global PATH unless enabled.',
        license: 'ISC',
        homepage: 'https://starship.rs',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: { prompt: 'starship', bins: ['starship'] }
      },
      supported: true,
      installed: true,
      installedVersion: '1.22.1',
      updateAvailable: false,
      healthy: true,
      missing: [],
      installPath: '/home/user/.local/share/byndery/packs/starship'
    },
    {
      manifest: {
        id: 'nerd-symbols',
        name: 'Symbols Nerd Font Mono',
        version: '3.3.0',
        kind: 'font',
        summary: 'Fallback symbol font adding Nerd icons to any monospace font.',
        description: 'Lightweight ~2 MB symbol fallback font loaded dynamically into terminals.',
        license: 'MIT',
        homepage: 'https://www.nerdfonts.com',
        official: true,
        platforms: { any: { artifacts: [] } },
        provides: { fonts: [] }
      },
      supported: true,
      installed: true,
      installedVersion: '3.3.0',
      updateAvailable: false,
      healthy: true,
      missing: [],
      installPath: '/home/user/.local/share/byndery/packs/nerd-symbols'
    }
  ]

  const previewGrammars: DeclarativeGrammar[] = [
    {
      id: 'zig',
      name: 'Zig',
      extensions: ['zig'],
      lineComment: '//',
      keywords: ['const', 'var', 'fn', 'pub', 'return', 'if', 'else', 'while', 'for', 'switch', 'struct', 'enum', 'union', 'try', 'catch', 'defer', 'errdefer', 'comptime', 'inline', 'test'],
      types: ['u8', 'u16', 'u32', 'u64', 'usize', 'i8', 'i16', 'i32', 'i64', 'isize', 'f32', 'f64', 'bool', 'void', 'anyerror', 'type'],
      constants: ['true', 'false', 'null', 'undefined']
    }
  ]

  let nextHistoryId = 100
  const demoNow = Date.now()
  const previewHistory: Array<{ entry: HistoryEntry; output: string }> = [
    {
      entry: {
        id: 1,
        command: 'cargo test --manifest-path src-tauri/Cargo.toml',
        cwd: '/workspace',
        exit: 0,
        durationMs: 1420,
        startedAt: demoNow - 45_000,
        session: 'preview-1',
        host: 'byndery',
        shell: 'pwsh',
        preview: 'test result: ok. 48 passed; 0 failed; 0 ignored',
        outputBytes: 312,
        outputTruncated: false
      },
      output:
        'running 48 tests\n' +
        'test history::tests::fts_trigram_search ... ok\n' +
        'test history::tests::v2_migration_heals_1970_timestamps_deletes_comments_and_redacts_secrets ... ok\n' +
        'test redact::tests::cli_passwords_url_creds_and_pwsh_secure_string ... ok\n' +
        'test packs::tests::official_catalog_validates_and_matches_platforms ... ok\n' +
        'test result: ok. 48 passed; 0 failed; 0 ignored; 0 measured; finished in 0.42s\n'
    },
    {
      entry: {
        id: 2,
        command: 'npm run build',
        cwd: '/workspace',
        exit: 2,
        durationMs: 3840,
        startedAt: demoNow - 240_000,
        session: 'preview-1',
        host: 'byndery',
        shell: 'pwsh',
        preview: 'error TS2345: Argument of type "string" is not assignable to parameter of type "number".',
        outputBytes: 248,
        outputTruncated: false
      },
      output:
        '> byndery@0.2.1 build\n' +
        '> tsc --noEmit && vite build\n\n' +
        'src/renderer/src/terminal/pane.ts(1862,28): error TS2345: Argument of type "string" is not assignable to parameter of type "number".\n' +
        'Found 1 error in src/renderer/src/terminal/pane.ts:1862\n'
    },
    {
      entry: {
        id: 3,
        command: 'git status -sb',
        cwd: '/workspace/src',
        exit: 0,
        durationMs: 18,
        startedAt: demoNow - 420_000,
        session: 'preview-1',
        host: 'byndery',
        shell: 'zsh',
        preview: `## ${currentBranch}...origin/${currentBranch} [ahead 2]`,
        outputBytes: 124,
        outputTruncated: false
      },
      output:
        `## ${currentBranch}...origin/${currentBranch} [ahead 2]\n` +
        'M  src/terminal.ts\n' +
        ' M README.md\n' +
        '?? data/metrics.csv\n'
    },
    {
      entry: {
        id: 4,
        command: 'rg -n "133;D" resources/shell',
        cwd: '/workspace/docs',
        exit: 0,
        durationMs: 64,
        startedAt: demoNow - 3_600_000,
        session: 'preview-old',
        host: 'byndery',
        shell: 'bash',
        preview: 'resources/shell/pwsh-integration.ps1:142:        $pre += "$e]133;D;$status$b"',
        outputBytes: 220,
        outputTruncated: true
      },
      output:
        'resources/shell/pwsh-integration.ps1:142:        $pre += "$e]133;D;$status$b"\n' +
        'resources/shell/bash-integration.sh:34:      printf \'\\e]133;D;%s\\a\' "$status"\n' +
        'resources/shell/zsh/integration.zsh:13:    print -n "\\e]133;D;${code}\\a"\n'
    },
    {
      entry: {
        id: 5,
        command: 'docker compose up -d --build',
        cwd: '',
        exit: null,
        durationMs: 0,
        startedAt: 0,
        session: 'imported',
        host: 'byndery',
        shell: 'pwsh',
        preview: '',
        outputBytes: 0,
        outputTruncated: false
      },
      output: ''
    },
    {
      entry: {
        id: 6,
        command: 'sshpass -p ‹redacted› ssh deploy@prod.internal',
        cwd: '',
        exit: null,
        durationMs: 0,
        startedAt: 0,
        session: 'imported',
        host: 'byndery',
        shell: 'zsh',
        preview: '',
        outputBytes: 0,
        outputTruncated: false
      },
      output: ''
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
        return () => {
          openTabListeners.delete(cb)
        }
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
      onMouseNav: () => () => {},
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
          onData(
            enc.encode(
              `\x1b]7;file://localhost${cwd}\x07` +
                `\x1b]133;A\x07\x1b[38;5;79m➜\x1b[0m \x1b[1;38;5;110mbyndery\x1b[0m \x1b[38;5;244mgit:(\x1b[38;5;214m${currentBranch}\x1b[38;5;244m)\x1b[0m $ ` +
                `npm test\r\n` +
                `\x1b[38;5;79m✓\x1b[0m TypeScript suite passed (142ms)\r\n` +
                `\x1b[38;5;79m✓\x1b[0m Rust backend suite passed (0.09s)\r\n` +
                `\x1b[38;5;244m  modified: \x1b[4msrc/terminal.ts:10:3\x1b[0m\r\n` +
                `\x1b]133;D;0\x07\x1b]133;A\x07\x1b[38;5;79m➜\x1b[0m \x1b[1;38;5;110mbyndery\x1b[0m \x1b[38;5;244mgit:(\x1b[38;5;214m${currentBranch}\x1b[38;5;244m)\x1b[0m $ `
            )
          )
        }, 40)
        const p = profiles.find((x) => x.id === profile) ?? profiles[0]
        return {
          id,
          shell: p.shellKind,
          profile: p.id,
          profileName: p.name,
          cwd,
          integrated: true,
          elevated: !!opts?.elevated
        }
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
        return () => {
          exitListeners.delete(cb)
        }
      },
      attach: async () => null,
      handoffs: async () => [],
      onHandoff: () => {}
    },
    fs: {
      list: async (dir): Promise<DirEntry[]> => {
        if (dir === '/workspace') {
          return [
            { name: 'assets', path: '/workspace/assets', dir: true, symlink: false },
            { name: 'data', path: '/workspace/data', dir: true, symlink: false },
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
        if (dir === '/workspace/data') {
          return [
            { name: 'metrics.csv', path: '/workspace/data/metrics.csv', dir: false, symlink: false },
            { name: 'history.sqlite', path: '/workspace/data/history.sqlite', dir: false, symlink: false },
            { name: 'bundle.zip', path: '/workspace/data/bundle.zip', dir: false, symlink: false },
            { name: 'module.wasm', path: '/workspace/data/module.wasm', dir: false, symlink: false }
          ]
        }
        if (dir === '/workspace/assets') {
          return [
            { name: 'badge.svg', path: '/workspace/assets/badge.svg', dir: false, symlink: false },
            { name: 'chime.wav', path: '/workspace/assets/chime.wav', dir: false, symlink: false }
          ]
        }
        return []
      },
      read: async (path) => {
        const text = files.get(path)
        if (text == null) {
          if (/\.(sqlite|zip|wasm|wav|png|jpg|mp4|pdf|ttf)$/i.test(path)) {
            return { text: null, reason: 'binary', size: 4096, mtime: Date.now() }
          }
          return { text: null, reason: 'missing', size: 0, mtime: 0 }
        }
        return { text, size: text.length, mtime: Date.now(), bom: false, eol: '\n' }
      },
      probe: async (path): Promise<FileProbe | null> => {
        const mtime = Date.now()
        if (path.endsWith('.svg')) {
          return { path, size: SAMPLE_SVG.length, mtime, kind: 'svg', mime: 'image/svg+xml', magicLabel: 'SVG Vector Image', isText: true, tooLargeForText: false }
        }
        if (path.endsWith('.wav')) {
          return { path, size: 24044, mtime, kind: 'audio', mime: 'audio/wav', magicLabel: 'RIFF WAVE Audio', isText: false, tooLargeForText: false, metadata: { sampleRate: 8000, channels: 1, bitDepth: 16 } }
        }
        if (path.endsWith('.sqlite')) {
          return { path, size: 32768, mtime, kind: 'sqlite', mime: 'application/vnd.sqlite3', magicLabel: 'SQLite 3 Database', isText: false, tooLargeForText: false }
        }
        if (path.endsWith('.zip')) {
          return { path, size: 18420, mtime, kind: 'archive', mime: 'application/zip', magicLabel: 'ZIP Archive', isText: false, tooLargeForText: false }
        }
        if (path.endsWith('.wasm')) {
          return { path, size: SAMPLE_WASM_BYTES.length, mtime, kind: 'binary', mime: 'application/wasm', magicLabel: 'WebAssembly Binary', isText: false, tooLargeForText: false }
        }
        const text = files.get(path)
        if (text != null) {
          return { path, size: text.length, mtime, kind: 'text', mime: 'text/plain', magicLabel: 'UTF-8 Text', isText: true, tooLargeForText: false }
        }
        return null
      },
      readHex: async (path, offset, length) => ({
        path,
        totalSize: SAMPLE_WASM_BYTES.length,
        offset,
        bytes: SAMPLE_WASM_BYTES.slice(offset, offset + length),
        sha256: '4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a',
        magicLabel: 'WebAssembly Binary',
        structure: {
          format: 'WebAssembly (WASM)',
          summary: 'WebAssembly v1 module · 4 sections',
          fields: [
            { label: 'Magic', value: '00 61 73 6D (\\0asm)' },
            { label: 'Version', value: '1' },
            { label: 'Size', value: `${SAMPLE_WASM_BYTES.length} bytes` }
          ],
          sections: [
            { name: 'Type (1)', offset: '0x00000008', size: '7 B', detail: 'Function signatures' },
            { name: 'Function (3)', offset: '0x00000011', size: '2 B', detail: 'Declared functions' },
            { name: 'Export (7)', offset: '0x00000015', size: '7 B', detail: 'Exported symbols' },
            { name: 'Code (10)', offset: '0x0000001E', size: '9 B', detail: 'Function bodies' },
            { name: 'Custom: name (0)', offset: '0x00000029', size: '16 B', detail: 'Debug names' }
          ]
        },
        strings: ['asm', 'add', 'name']
      }),
      inspectArchive: async (path) => ({
        path,
        format: 'ZIP',
        totalEntries: 3,
        truncated: false,
        totalUncompressed: 4120,
        totalCompressed: 1890,
        entries: [
          { path: 'manifest.json', dir: false, size: 420, compressedSize: 210, mtime: Date.now(), encrypted: false, previewable: true },
          { path: 'README.txt', dir: false, size: 1200, compressedSize: 580, mtime: Date.now(), encrypted: false, previewable: true },
          { path: 'assets/icon.png', dir: false, size: 2500, compressedSize: 1100, mtime: Date.now(), encrypted: false, previewable: false }
        ]
      }),
      readArchiveEntry: async (_path, entryPath) => ({
        text: entryPath.endsWith('.json')
          ? '{\n  "id": "demo-bundle",\n  "version": "1.0.0"\n}\n'
          : 'Byndery Archive Preview\n\nInspecting entries in place without extracting to disk.\n',
        size: 80,
        mtime: Date.now()
      }),
      inspectSqlite: async (path) => ({
        path,
        pageSize: 4096,
        pageCount: 8,
        encoding: 'UTF-8',
        journalMode: 'wal',
        objects: [
          { kind: 'table', name: 'commands', tableName: 'commands', rowCount: 3, sql: 'CREATE TABLE commands (id INTEGER PRIMARY KEY, cmd TEXT, cwd TEXT, exit_code INTEGER, duration_ms INTEGER)' },
          { kind: 'index', name: 'idx_commands_cwd', tableName: 'commands', rowCount: null, sql: 'CREATE INDEX idx_commands_cwd ON commands(cwd)' }
        ]
      }),
      querySqlite: async () => ({
        columns: ['id', 'cmd', 'cwd', 'exit_code', 'duration_ms'],
        rows: [
          [1, 'npm test', '/workspace', 0, 240],
          [2, 'git status -sb', '/workspace', 0, 18],
          [3, 'cargo clippy --all-targets', '/workspace', 0, 1420]
        ],
        totalRows: 3,
        truncated: false,
        elapsedMs: 1.2
      }),
      inspectFont: async (path) => ({
        path,
        size: 148000,
        format: 'TrueType (TTF)',
        faces: [
          { family: 'MesloLGS NF', postScriptName: 'MesloLGS-NF-Regular', weight: 400, style: 'Normal', stretch: 'Normal', monospaced: true, index: 0 }
        ]
      }),
      write: async (path, text) => {
        files.set(path, text)
        return Date.now()
      },
      inspectBinary: async (path) => {
        const bin = binaryFiles.get(path)
        if (bin) {
          return { exists: true, dir: false, size: bin.byteLength, mtime: Date.now(), readonly: false, writeLocked: false }
        }
        const txt = files.get(path)
        if (txt != null) {
          return { exists: true, dir: false, size: txt.length, mtime: Date.now(), readonly: false, writeLocked: false }
        }
        return { exists: false, dir: false, size: 0, mtime: 0, readonly: false, writeLocked: false, reason: 'missing' }
      },
      readBytes: async (path) => binaryFiles.get(path) ?? enc.encode(files.get(path) ?? ''),
      writeBytes: async (path, bytes) => { binaryFiles.set(path, new Uint8Array(bytes)); return Date.now() },
      exportBytes: async (p, bytes) => { binaryFiles.set(p, new Uint8Array(bytes)); return p },
      saveAsset: async (_docPath, _bytes, name) => `./README.assets/${name}`,
      exportFile: async (p) => p,
      stat: async (path) =>
        files.has(path) ? { dir: false, size: files.get(path)!.length, mtime: Date.now() } : null,
      watch: async () => {},
      unwatch: async () => {},
      watchFile: async () => {},
      unwatchFile: async () => {},
      onChange: () => {},
      reveal: () => {},
      openExternal: () => {},
      drives: async () => ['/'],
      find: async () => [
        'README.md',
        'package.json',
        'src/terminal.ts',
        'docs/architecture.md',
        'data/metrics.csv',
        'data/history.sqlite',
        'data/bundle.zip',
        'data/module.wasm',
        'assets/badge.svg',
        'assets/chime.wav'
      ],
      rename: async (from, to) => {
        const text = files.get(from)
        if (text != null) {
          files.delete(from)
          files.set(to, text)
        }
        const bin = binaryFiles.get(from)
        if (bin != null) {
          binaryFiles.delete(from)
          binaryFiles.set(to, bin)
        }
      },
      copy: async (src, dst) => {
        const text = files.get(src)
        if (text != null) files.set(dst, text)
        const bin = binaryFiles.get(src)
        if (bin != null) binaryFiles.set(dst, new Uint8Array(bin))
        return dst
      },
      trash: async (p) => {
        files.delete(p)
        binaryFiles.delete(p)
      },
      deletePermanent: async (p) => {
        files.delete(p)
        binaryFiles.delete(p)
      },
      startDrag: async () => 'cancelled',
      create: async (p, dir) => {
        if (!dir) files.set(p, '')
      },
      captureBaseline: async (p, t) => {
        if (!baselines.has(p)) baselines.set(p, t)
      },
      getBaseline: async (p) => baselines.get(p) ?? null,
      listSessionChanges: async (): Promise<SessionChange[]> => [
        { path: '/workspace/src/terminal.ts', relPath: 'src/terminal.ts', source: 'both', gitCode: 'M', added: 7, removed: 0 }
      ],
      resetBaselines: async () => {
        baselines.clear()
      }
    },
    office: {
      parseSpreadsheet: async () => ({ sheets: [] }),
      parseLegacyDoc: async () => ({ blocks: [], warnings: [] }),
      parseLegacyPpt: async () => ({ widthPt: 960, heightPt: 540, slides: [], warnings: [] }),
      packEntryUrl: async (packId) => {
        throw new Error(`Office pack '${packId}' is unavailable in browser preview mode.`)
      },
      registerFileBlob: async (path) => {
        throw new Error(`File blob streaming for '${path}' is unavailable in browser preview mode.`)
      },
      releaseFileBlob: async () => {},
      readCleanBytes: async (path) => ({
        bytes: binaryFiles.get(path) ?? enc.encode(files.get(path) ?? ''),
        watermarksStripped: 0
      }),
      loadUniver: async () => ({
        workbook: { id: 'preview', name: 'Workbook', sheetOrder: ['sheet1'], sheets: { sheet1: { id: 'sheet1', name: 'Sheet1', cellData: {} } } },
        warnings: [],
        sheetNames: ['Sheet1'],
        hasMacros: false,
        hasCharts: false,
        hasPivots: false,
        hasImages: false,
        isLegacyFormat: false,
        readOnlyFallback: false
      }),
      saveUniver: async (_path, _orig, snapshotJson) => ({ mtime: Date.now(), size: snapshotJson.length }),
      inspectFidelity: async (path) => ({
        ext: path.split('.').pop()?.toLowerCase() ?? '',
        warnings: [],
        hasMacros: false,
        lossyRoundTrip: false,
        recommendedSaveExt: null,
        docXmlBytes: 0,
        tableCount: 0,
        tableCellCount: 0,
        headerFooterCount: 0,
        sectionCount: 0,
        isComplexForHtmlEditor: false
      }),
      previewFile: async (path) => ({
        family: /\.(xlsx|xlsm|xlsb|xls|ods)$/i.test(path)
          ? 'workbook'
          : /\.(pptx|pptm|ppsx|potx|ppt|odp)$/i.test(path)
            ? 'presentation'
            : 'document',
        title: path.split('/').pop() ?? path,
        summary: 'Preview unavailable in browser mode.',
        warnings: []
      })
    },
    git: {
      status: async () => buildGitState(),
      show: async (p) => baselines.get(p) ?? files.get(p) ?? null,
      showRef: async (_root, spec) => {
        const idx = spec.indexOf(':')
        const rel = idx >= 0 ? spec.slice(idx + 1) : spec
        const full = `/workspace/${rel}`
        return baselines.get(full) ?? files.get(full) ?? null
      },
      stageFile: async (path) => {
        gitEntries = gitEntries.map((e) =>
          e.path === path ? { ...e, staged: true, unstaged: false, untracked: false, indexStatus: e.untracked ? 'A' : 'M', worktreeStatus: '.' } : e
        )
      },
      unstageFile: async (path) => {
        gitEntries = gitEntries.map((e) =>
          e.path === path ? { ...e, staged: false, unstaged: true, indexStatus: '.', worktreeStatus: 'M' } : e
        )
      },
      stageFiles: async (_root, paths) => {
        const set = new Set(paths)
        gitEntries = gitEntries.map((e) =>
          set.has(e.path) ? { ...e, staged: true, unstaged: false, untracked: false, indexStatus: e.untracked ? 'A' : 'M', worktreeStatus: '.' } : e
        )
      },
      unstageFiles: async (_root, paths) => {
        const set = new Set(paths)
        gitEntries = gitEntries.map((e) =>
          set.has(e.path) ? { ...e, staged: false, unstaged: true, indexStatus: '.', worktreeStatus: 'M' } : e
        )
      },
      stageAll: async () => {
        gitEntries = gitEntries.map((e) => ({ ...e, staged: true, unstaged: false, untracked: false, indexStatus: e.untracked ? 'A' : 'M', worktreeStatus: '.' }))
      },
      unstageAll: async () => {
        gitEntries = gitEntries.map((e) => ({ ...e, staged: false, unstaged: true, indexStatus: '.', worktreeStatus: 'M' }))
      },
      revertFile: async (path) => {
        gitEntries = gitEntries.filter((e) => e.path !== path)
      },
      discardAll: async () => {
        gitEntries = gitEntries.filter((e) => e.staged)
      },
      applyPatch: async () => {},
      commit: async (_root, message) => {
        const oid = Math.random().toString(16).slice(2, 9).padEnd(7, '0')
        gitCommits = [
          {
            oid: oid.padEnd(40, 'a'),
            shortOid: oid,
            parents: gitCommits[0] ? [gitCommits[0].oid] : [],
            refs: [`HEAD -> ${currentBranch}`],
            author: 'Byndery Developer',
            email: 'dev@byndery.dev',
            timestamp: Math.floor(Date.now() / 1000),
            subject: message.split('\n')[0] || 'Commit',
            body: message.split('\n').slice(1).join('\n').trim()
          },
          ...gitCommits.map((c) => ({ ...c, refs: c.refs.filter((r) => !r.startsWith('HEAD')) }))
        ]
        gitEntries = gitEntries.filter((e) => !e.staged)
        return oid
      },
      lastCommitMessage: async () => gitCommits[0]?.subject ?? '',
      undoLastCommit: async () => {
        if (gitCommits.length > 1) gitCommits = gitCommits.slice(1)
      },
      branches: async () => [...gitBranches],
      checkout: async (_root, target, createNew) => {
        if (createNew && !gitBranches.some((b) => b.name === target)) {
          gitBranches.push({
            name: target,
            remote: false,
            current: true,
            upstream: null,
            ahead: 0,
            behind: 0,
            oid: gitCommits[0]?.shortOid ?? 'a7f3c91',
            subject: gitCommits[0]?.subject ?? ''
          })
        }
        currentBranch = target
        gitBranches = gitBranches.map((b) => ({ ...b, current: !b.remote && b.name === target }))
      },
      createBranch: async (_root, name) => {
        gitBranches.push({
          name,
          remote: false,
          current: false,
          upstream: null,
          ahead: 0,
          behind: 0,
          oid: gitCommits[0]?.shortOid ?? 'a7f3c91',
          subject: gitCommits[0]?.subject ?? ''
        })
      },
      deleteBranch: async (_root, name) => {
        gitBranches = gitBranches.filter((b) => b.name !== name)
      },
      mergeBranch: async (_root, name) => `Merged ${name} into ${currentBranch}`,
      fetch: async () => 'Fetched origin',
      pull: async () => 'Already up to date.',
      push: async () => `Pushed ${currentBranch} to origin`,
      init: async () => {},
      log: async (_root, opts) => {
        const q = opts?.query?.trim().toLowerCase() ?? ''
        const filtered = q
          ? gitCommits.filter(
              (c) =>
                c.subject.toLowerCase().includes(q) ||
                c.author.toLowerCase().includes(q) ||
                c.shortOid.toLowerCase().includes(q) ||
                (c.refs ?? []).some((r) => r.toLowerCase().includes(q))
            )
          : gitCommits
        const skip = Math.max(0, opts?.skip ?? 0)
        const limit = Math.max(1, opts?.limit ?? 60)
        return filtered.slice(skip, skip + limit)
      },
      commitFiles: async (): Promise<GitCommitFile[]> => [
        { path: 'src/terminal.ts', status: 'M', added: 28, removed: 6 },
        { path: 'README.md', status: 'M', added: 14, removed: 3 }
      ],
      stashes: async () => [...gitStashes],
      stashPush: async (_root, message) => {
        gitStashes.unshift({
          refName: `stash@{${gitStashes.length}}`,
          index: 0,
          branch: currentBranch,
          message: message || `WIP on ${currentBranch}`,
          timestamp: Math.floor(Date.now() / 1000)
        })
      },
      stashPop: async (_root, refName) => {
        gitStashes = gitStashes.filter((s) => s.refName !== refName)
      },
      stashApply: async () => {},
      stashDrop: async (_root, refName) => {
        gitStashes = gitStashes.filter((s) => s.refName !== refName)
      },
      operationAction: async () => {},
      resolveConflict: async () => {},
      gutterDiff: async () => [
        { line: 4, kind: 'added' },
        { line: 5, kind: 'added' },
        { line: 9, kind: 'modified' }
      ],
      blame: async () => []
    },
    lsp: {
      statuses: async () => [
        {
          packId: 'lang-typescript',
          languageId: 'typescript',
          command: 'typescript-language-server',
          available: false,
          running: false,
          resolvedPath: null,
          installCommand: 'npm install -g typescript-language-server typescript',
          error: null
        }
      ],
      openDocument: async () => false,
      changeDocument: async () => {},
      saveDocument: async () => {},
      closeDocument: async () => {},
      hover: async () => null,
      completion: async () => [],
      definition: async () => [],
      references: async () => [],
      signatureHelp: async () => null,
      rename: async () => null,
      documentSymbols: async () => [],
      onDiagnostics: () => () => {}
    },
    symbols: {
      lookupDefinitions: async (root, symbol) => {
        const out: import('../../shared/api').WorkspaceSymbolMatch[] = []
        const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const defRe = new RegExp(`\\b(?:export\\s+)?(?:async\\s+)?(function|interface|type|class|const|let|enum)\\s+(${escaped})\\b`)
        for (const [path, text] of files.entries()) {
          const lines = text.split('\n')
          for (let i = 0; i < lines.length; i++) {
            const m = defRe.exec(lines[i])
            if (m) {
              const col = lines[i].indexOf(symbol) + 1
              out.push({
                name: symbol,
                kind: m[1] === 'const' || m[1] === 'let' ? 'variable' : m[1],
                path,
                relPath: path.startsWith(root + '/') ? path.slice(root.length + 1) : path,
                line: i + 1,
                col,
                endCol: col + symbol.length,
                signature: lines[i].trim(),
                exported: /\bexport\b/.test(lines[i])
              })
            }
          }
        }
        return out
      },
      findReferences: async (root, symbol) => {
        const out: import('../../shared/api').WorkspaceReferenceMatch[] = []
        const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`\\b${escaped}\\b`, 'g')
        for (const [path, text] of files.entries()) {
          const lines = text.split('\n')
          for (let i = 0; i < lines.length; i++) {
            re.lastIndex = 0
            let m: RegExpExecArray | null
            while ((m = re.exec(lines[i])) !== null) {
              out.push({
                path,
                relPath: path.startsWith(root + '/') ? path.slice(root.length + 1) : path,
                line: i + 1,
                col: m.index + 1,
                endCol: m.index + 1 + symbol.length,
                lineText: lines[i],
                isDefinition: /\b(?:function|interface|type|class|const|let|enum)\b/.test(lines[i])
              })
            }
          }
        }
        return out
      },
      resolveImport: async (_root, fromPath, specifier) => {
        if (!specifier.startsWith('.')) return null
        const dir = fromPath.slice(0, Math.max(0, fromPath.lastIndexOf('/')))
        const parts = `${dir}/${specifier}`.split('/')
        const stack: string[] = []
        for (const p of parts) {
          if (!p || p === '.') continue
          if (p === '..') stack.pop()
          else stack.push(p)
        }
        const base = '/' + stack.join('/')
        for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.md`, `${base}/index.ts`]) {
          if (files.has(cand)) return cand
        }
        return null
      },
      searchText: async (root, query, opts) => {
        if (!query) return { files: [], totalMatches: 0, totalFiles: 0, truncated: false }
        const flags = opts?.caseSensitive ? 'g' : 'gi'
        const src = opts?.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const pattern = opts?.wholeWord ? `\\b(?:${src})\\b` : src
        let re: RegExp
        try {
          re = new RegExp(pattern, flags)
        } catch {
          return { files: [], totalMatches: 0, totalFiles: 0, truncated: false }
        }
        const resFiles: import('../../shared/api').WorkspaceSearchFileResult[] = []
        let totalMatches = 0
        const limit = opts?.limit ?? 1000
        let truncated = false
        for (const [path, text] of files.entries()) {
          const lines = text.split('\n')
          const matches: import('../../shared/api').WorkspaceSearchMatch[] = []
          for (let i = 0; i < lines.length; i++) {
            re.lastIndex = 0
            let m: RegExpExecArray | null
            while ((m = re.exec(lines[i])) !== null) {
              if (m[0].length === 0) {
                re.lastIndex++
                continue
              }
              matches.push({
                line: i + 1,
                col: m.index + 1,
                endCol: m.index + 1 + m[0].length,
                lineText: lines[i]
              })
              totalMatches++
              if (totalMatches >= limit) {
                truncated = true
                break
              }
            }
            if (truncated) break
          }
          if (matches.length > 0) {
            resFiles.push({
              path,
              relPath: path.startsWith(root + '/') ? path.slice(root.length + 1) : path,
              matches
            })
          }
          if (truncated) break
        }
        return { files: resFiles, totalMatches, totalFiles: resFiles.length, truncated }
      },
      replaceInFiles: async (_root, query, replacement, opts) => {
        if (!query) return { filesChanged: 0, replacements: 0 }
        const flags = opts?.caseSensitive ? 'g' : 'gi'
        const src = opts?.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const pattern = opts?.wholeWord ? `\\b(?:${src})\\b` : src
        const re = new RegExp(pattern, flags)
        const filterSet = opts?.paths ? new Set(opts.paths) : null
        let filesChanged = 0
        let replacements = 0
        for (const [path, text] of files.entries()) {
          if (filterSet && !filterSet.has(path)) continue
          let count = 0
          const next = text.replace(re, () => {
            count++
            return replacement
          })
          if (count > 0 && next !== text) {
            files.set(path, next)
            filesChanged++
            replacements += count
          }
        }
        return { filesChanged, replacements }
      }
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
      readGrammars: async () => previewGrammars,
      install: async (id, onProgress) => {
        onProgress({ packId: id, stage: 'downloading', fraction: 0.4 })
        await new Promise((r) => setTimeout(r, 150))
        onProgress({ packId: id, stage: 'done', fraction: 1 })
        const p = packs.find((x) => x.manifest.id === id)!
        p.installed = true
        p.healthy = true
        p.installedVersion = p.manifest.version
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
        p.installed = false
        p.healthy = false
        p.installedVersion = null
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
        return () => {
          packsListeners.delete(cb)
        }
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
        claudeBridgePort: 54321,
        claudeClients: 1,
        mcpServerPort: 54322,
        mcpToken: 'preview-token',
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
        {
          agent: 'Claude Code',
          label: 'Native IDE Bridge (Automatic)',
          snippet: 'Connected automatically in integrated terminals via CLAUDE_CODE_SSE_PORT.'
        },
        {
          agent: 'OpenAI Codex CLI',
          label: 'MCP Server',
          command: 'codex mcp add byndery -- byndery-cli mcp',
          snippet: 'codex mcp add byndery -- byndery-cli mcp'
        },
        {
          agent: 'Git / $EDITOR',
          label: 'Blocking Editor Mode',
          snippet: 'export EDITOR="byndery-cli --wait"'
        }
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
      onStatusChange: () => () => {}
    },
    clipboard: {
      write: (t) => void navigator.clipboard?.writeText(t).catch(() => {}),
      read: async () => (await navigator.clipboard?.readText().catch(() => '')) ?? '',
      readImagePng: async () => null
    },
    history: {
      record: async (r) => {
        if (!shouldRemember(r.command)) return
        const safeCmd = redact(r.command.trim())
        const out = outputAllowed(r.command) ? capOutput(redact(r.output)) : { text: '', capped: false }
        const preview = out.text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? ''
        previewHistory.unshift({
          entry: {
            id: nextHistoryId++,
            command: safeCmd,
            cwd: r.cwd,
            exit: r.exit,
            durationMs: Math.max(0, Math.round(r.durationMs)),
            startedAt: Math.round(r.startedAt),
            session: r.session,
            host: 'byndery',
            shell: r.shell,
            preview,
            outputBytes: out.text.length,
            outputTruncated: r.truncated || out.capped
          },
          output: out.text
        })
      },
      get: async (id) => previewHistory.find((item) => item.entry.id === id)?.entry ?? null,
      search: async (q) => {
        const text = (q.text ?? '').trim().toLowerCase()
        const limit = q.limit ?? 200
        const filtered = previewHistory.filter(({ entry, output }) => {
          if (q.source === 'recorded' && entry.session === 'imported') return false
          if (q.source === 'imported' && entry.session !== 'imported') return false
          if (q.failedOnly && (entry.exit == null || entry.exit === 0)) return false
          if (q.scope === 'workspace' && q.root) {
            if (entry.cwd !== q.root && !entry.cwd.startsWith(`${q.root}/`)) return false
          } else if (q.scope === 'folder' && q.cwd) {
            if (entry.cwd !== q.cwd) return false
          } else if (q.scope === 'session' && q.session) {
            if (entry.session !== q.session) return false
          }
          if (text) {
            return entry.command.toLowerCase().includes(text) || output.toLowerCase().includes(text)
          }
          return true
        })
        filtered.sort((a, b) => b.entry.startedAt - a.entry.startedAt || b.entry.id - a.entry.id)
        if (!text) {
          const seen = new Set<string>()
          const deduped: HistoryEntry[] = []
          for (const { entry } of filtered) {
            if (seen.has(entry.command)) continue
            seen.add(entry.command)
            deduped.push(entry)
            if (deduped.length >= limit) break
          }
          return deduped
        }
        return filtered.slice(0, limit).map((x) => x.entry)
      },
      output: async (id) => {
        const hit = previewHistory.find((item) => item.entry.id === id)
        return hit ? { text: hit.output, truncated: Boolean(hit.entry.outputTruncated) } : null
      },
      remove: async (id) => {
        const idx = previewHistory.findIndex((item) => item.entry.id === id)
        if (idx >= 0) previewHistory.splice(idx, 1)
      },
      clear: async () => {
        previewHistory.length = 0
      }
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
      onChange: (cb) => {
        settingsListeners.add(cb)
        return () => {
          settingsListeners.delete(cb)
        }
      }
    },
    updates: {
      get: async () => ({
        currentVersion: '0.3.0',
        availableVersion: null,
        releasePage: null,
        status: 'idle',
        progress: 0,
        canCheck: true,
        supportsAutoUpdate: false,
        installSupported: false,
        canInstall: false,
        autoEnabled: true,
        error: null
      }),
      check: async () => ({
        currentVersion: '0.3.0',
        availableVersion: null,
        releasePage: null,
        status: 'idle',
        progress: 0,
        canCheck: true,
        supportsAutoUpdate: false,
        installSupported: false,
        canInstall: false,
        autoEnabled: true,
        error: null
      }),
      setEnabled: async () => ({
        currentVersion: '0.3.0',
        availableVersion: null,
        releasePage: null,
        status: 'idle',
        progress: 0,
        canCheck: true,
        supportsAutoUpdate: false,
        installSupported: false,
        canInstall: false,
        autoEnabled: true,
        error: null
      }),
      install: async () => ({
        currentVersion: '0.3.0',
        availableVersion: null,
        releasePage: null,
        status: 'idle',
        progress: 0,
        canCheck: true,
        supportsAutoUpdate: false,
        installSupported: false,
        canInstall: false,
        autoEnabled: true,
        error: null
      }),
      onChange: () => () => {}
    },
    defaultTerminal: {
      get: async () => ({ available: false, supported: false, enabled: false, terminalProxy: false, error: null }),
      set: async () => ({ available: false, supported: false, enabled: false, terminalProxy: false, error: null })
    },
    fileUrl: (abs) => {
      if (abs.endsWith('.wav') && wavDataUrl) return wavDataUrl
      if (abs.endsWith('.svg') && svgDataUrl) return svgDataUrl
      return abs
    },
    menu: async (_items, _anchor) => null,
    confirm: async () => 0,
    devtools: () => {}
  }
}
