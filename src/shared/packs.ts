// Declarative optional extensions schema: shell environments (MSYS2+zsh, Clink),
// prompt engines (Starship, Powerlevel10k+plugins), Nerd Fonts, CLI tools,
// and language grammars / LSP / external linters.

export type PackKind =
  | 'shell-env'
  | 'prompt'
  | 'font'
  | 'cli-tools'
  | 'language'
  | 'office-editor'
  | 'theme-bundle'

export type PackArchiveFormat = 'tar.zst' | 'tar.gz' | 'zip' | 'raw'

export type PackMirrorPreset = 'auto' | 'global' | 'china' | 'custom'

export interface PackArtifact {
  /** Logical filename saved during download. */
  filename: string
  /** Mirror key ('global', 'china', 'jsdelivr', etc.) -> URL. */
  urls: Record<string, string>
  /** Expected lowercase SHA-256 hex digest (empty only for unverified third-party drafts, warned in UI). */
  sha256: string
  /** Expected download size in bytes. */
  size: number
  format: PackArchiveFormat
  /** Optional subdirectory inside the pack folder to extract into. */
  targetSubdir?: string
}

export interface PackGrammarSpec {
  id: string
  name: string
  extensions: string[]
  filenames?: string[]
  aliases?: string[]
  /** Relative path to declarative JSON grammar file inside the extension directory. */
  grammarFile: string
}

export interface PackLspSpec {
  id: string
  name: string
  /** Executable name (checked in extension bin dir first, then PATH or user override). */
  command: string
  args: string[]
  languageIds: string[]
  extensions: string[]
  rootMarkers: string[]
  /** Copyable command shown in Settings when the language server binary is not yet installed. */
  installCommand?: string
  homepage?: string
}

export interface PackLinterSpec {
  id: string
  name: string
  command: string
  args: string[]
  extensions: string[]
  languageIds: string[]
  format: 'json-ruff' | 'json-eslint' | 'json-biome' | 'line-regex'
  stdin?: boolean
}

export interface PackEditorEngineSpec {
  id: string
  name: string
  family: 'suite' | 'workbook' | 'document' | 'presentation'
  extensions: string[]
  /** Relative path to entry HTML file inside the extension directory (e.g. "index.html"). */
  entryHtml: string
  /** Optional license notice shown before install (and confirmed for copyleft packs). */
  licenseNotice?: string
}

export interface PackProvides {
  profiles?: string[]
  bins?: string[]
  fonts?: { family: string; file: string; weight?: number; style?: 'normal' | 'italic' }[]
  prompt?: 'starship' | 'p10k'
  zshPlugins?: boolean
  grammars?: PackGrammarSpec[]
  lsp?: PackLspSpec[]
  linters?: PackLinterSpec[]
  editorEngine?: PackEditorEngineSpec
}

export interface PackUsageTip {
  title: string
  detail: string
  shortcut?: string
  settingsSection?: string
}

export interface PackRelatedSetting {
  label: string
  section: string
  query?: string
}

export interface PackManifest {
  id: string
  name: string
  version: string
  kind: PackKind
  summary: string
  description: string
  license: string
  homepage: string
  /** Official built-in registry extension vs user-added third-party manifest. */
  official: boolean
  /** Optional rich publisher label (e.g. "Byndery · Univer"). */
  publisher?: string
  /** Concise capability bullets shown in the extension Overview tab. */
  highlights?: string[]
  /** Actionable post-install guidance & shortcuts. */
  usageTips?: PackUsageTip[]
  /** Deep-links into related Byndery Settings sections. */
  relatedSettings?: PackRelatedSetting[]
  /** Clarifies bundled payload vs instant offline config / external binary integration. */
  runtimeMode?: 'bundled' | 'offline-config' | 'external-binary'
  /** Short discovery chips (e.g. ["LSP", "Hover", "Offline"]). */
  tags?: string[]
  /** Platform keys like "windows-x64", "windows-arm64", "macos-arm64", "linux-x64", or "any". */
  platforms: Record<string, { artifacts: PackArtifact[]; postInstallSteps?: string[] }>
  provides: PackProvides
  /** Relative paths checked to verify extension health. */
  healthCheck?: string[]
}

export interface PackInstalledItem {
  kind:
    | 'profile'
    | 'bin'
    | 'font'
    | 'prompt'
    | 'plugin'
    | 'theme'
    | 'grammar'
    | 'lsp'
    | 'linter'
    | 'editor-engine'
    | 'file'
  label: string
  detail?: string
  path?: string
  active?: boolean
}

export interface PackStatus {
  manifest: PackManifest
  supported: boolean
  installed: boolean
  installedVersion: string | null
  updateAvailable: boolean
  healthy: boolean
  missing: string[]
  installPath: string | null
  installedAt?: number | null
  installedSizeBytes?: number | null
  downloadSizeBytes?: number | null
  installedItems?: PackInstalledItem[]
  /** For MSYS2 extension: extra packages added by the user that repair preserves. */
  extraPackages?: string[]
}

export interface PackProgressEvent {
  packId: string
  stage: 'downloading' | 'verifying' | 'extracting' | 'configuring' | 'done' | 'error' | 'cancelled'
  fraction: number
  bytesDownloaded?: number
  bytesTotal?: number
  message?: string
}

export interface MirrorProbeResult {
  preset: 'global' | 'china'
  latencyMs: number | null
  recommended: boolean
}

export const PACK_KIND_LABELS: Record<PackKind, string> = {
  language: 'Languages & Intelligence',
  'office-editor': 'Office Editors',
  'shell-env': 'Shell Environments',
  prompt: 'Prompts & Shell UX',
  font: 'Fonts & Icons',
  'cli-tools': 'CLI Tools',
  'theme-bundle': 'Color Theme Bundles'
}
