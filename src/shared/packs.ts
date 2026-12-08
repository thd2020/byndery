// Declarative optional packs schema: shell environments (MSYS2+zsh, Clink),
// prompt engines (Starship, Powerlevel10k+plugins), Nerd Fonts, and CLI tools.

export type PackKind = 'shell-env' | 'prompt' | 'font' | 'cli-tools' | 'theme-bundle'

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

export interface PackProvides {
  profiles?: string[]
  bins?: string[]
  fonts?: { family: string; file: string; weight?: number; style?: 'normal' | 'italic' }[]
  prompt?: 'starship' | 'p10k'
  zshPlugins?: boolean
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
  /** Official built-in registry pack vs user-added third-party manifest. */
  official: boolean
  /** Platform keys like "windows-x64", "windows-arm64", "macos-arm64", "linux-x64", or "any". */
  platforms: Record<string, { artifacts: PackArtifact[]; postInstallSteps?: string[] }>
  provides: PackProvides
  /** Relative paths checked to verify pack health. */
  healthCheck?: string[]
}

export interface PackInstalledItem {
  kind: 'profile' | 'bin' | 'font' | 'prompt' | 'plugin' | 'theme' | 'file'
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
  /** For MSYS2 pack: extra pacman packages added by the user that repair preserves. */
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
  'shell-env': 'Shell Environments',
  prompt: 'Prompts & Shell UX',
  font: 'Fonts & Icons',
  'cli-tools': 'CLI Tools',
  'theme-bundle': 'Theme Packs'
}
