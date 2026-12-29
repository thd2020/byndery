//! Async JSON-RPC 2.0 stdio Language Server Protocol (LSP) Client Manager.
//!
//! Manages lazy per-workspace language servers declared by installed language
//! extensions (`PackManager::installed_lsp_specs`), supporting diagnostics,
//! hover, completions, go-to-definition, and document symbols over framed
//! `Content-Length` stdio streams.
//!
//! All line and column coordinates follow the LSP specification: 0-based line
//! numbers and 0-based UTF-16 character offsets.

use crate::packs::{PackLspSpec, PackManager};
use crate::paths::{native, normalize, normalize_path, Dirs};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, Mutex};

const MAX_LSP_MESSAGE_BYTES: usize = 16 * 1024 * 1024; // 16 MiB safety cap
const MAX_LSP_HEADER_LINE_BYTES: usize = 8 * 1024; // 8 KiB per header line
const MAX_LSP_HEADERS: usize = 64;
const MAX_COMPLETION_ITEMS: usize = 80;
const MAX_SYMBOL_DEPTH: usize = 32;
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(800);

// ---------------------------------------------------------------------------
// Public Serde schema (1:1 camelCase mirror of src/shared/api.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnostic {
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub severity: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticsEvent {
    pub uri: String,
    pub path: String,
    pub diagnostics: Vec<LspDiagnostic>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspHoverResult {
    pub contents: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_col: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_col: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspCompletionItem {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documentation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insert_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspLocation {
    pub path: String,
    pub line: u32,
    pub col: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDocumentSymbol {
    pub name: String,
    pub kind: String,
    pub line: u32,
    pub col: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspSignatureParameter {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documentation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspSignatureInfo {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub documentation: Option<String>,
    pub parameters: Vec<LspSignatureParameter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_parameter: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspSignatureHelp {
    pub signatures: Vec<LspSignatureInfo>,
    pub active_signature: u32,
    pub active_parameter: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspTextEdit {
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub new_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspFileEdit {
    pub path: String,
    pub edits: Vec<LspTextEdit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspWorkspaceEdit {
    pub changes: Vec<LspFileEdit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspServerStatus {
    pub pack_id: String,
    pub language_id: String,
    #[serde(default)]
    pub language_ids: Vec<String>,
    pub command: String,
    pub available: bool,
    pub running: bool,
    pub resolved_path: Option<String>,
    pub install_command: Option<String>,
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// File URI conversion helpers (POSIX + Windows + percent encoding/decoding)
// ---------------------------------------------------------------------------

fn is_uri_unreserved_or_slash(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~' | b'/')
}

fn percent_encode_path(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for b in s.as_bytes() {
        if is_uri_unreserved_or_slash(*b) {
            out.push(*b as char);
        } else {
            out.push('%');
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

/// Converts a filesystem path (POSIX `/a/b`, Windows `C:/a/b` or `C:\a\b`, or
/// UNC `//server/share/a`) to a `file://` URI with percent-encoding.
pub fn path_to_file_uri(path: &str) -> String {
    let norm = normalize(path);
    let bytes = norm.as_bytes();
    // Windows drive path: `C:/a/b` -> `file:///C:/a/b`
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = (bytes[0] as char).to_ascii_uppercase();
        let rest = &norm[2..];
        let rest_with_slash = if rest.is_empty() {
            "/".to_string()
        } else if rest.starts_with('/') {
            rest.to_string()
        } else {
            format!("/{rest}")
        };
        return format!("file:///{drive}:{}", percent_encode_path(&rest_with_slash));
    }
    // UNC path: `//server/share/a` -> `file://server/share/a`
    if let Some(rest) = norm.strip_prefix("//") {
        return format!("file://{}", percent_encode_path(rest));
    }
    let posix = if norm.starts_with('/') {
        norm
    } else {
        format!("/{norm}")
    };
    format!("file://{}", percent_encode_path(&posix))
}

/// Converts a `file://` URI back into Byndery's canonical normalized path form
/// (forward slashes, uppercase Windows drive letter).
pub fn file_uri_to_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if !trimmed
        .as_bytes()
        .get(..7)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"file://"))
    {
        return None;
    }
    let after_scheme = &trimmed[7..];
    // Strip optional query / fragment
    let without_qf = after_scheme
        .split(['?', '#'])
        .next()
        .unwrap_or(after_scheme);

    let raw_path = if without_qf.starts_with('/') {
        without_qf.to_string()
    } else if without_qf
        .as_bytes()
        .get(..10)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"localhost/"))
    {
        without_qf[9..].to_string()
    } else {
        let slash = without_qf.find('/')?;
        // UNC authority: `file://server/share/path` -> `//server/share/path`
        format!("//{}{}", &without_qf[..slash], &without_qf[slash..])
    };

    let decoded = percent_decode(&raw_path);
    let b = decoded.as_bytes();
    let adjusted = if b.len() >= 3
        && b[0] == b'/'
        && b[1].is_ascii_alphabetic()
        && b[2] == b':'
    {
        &decoded[1..]
    } else {
        decoded.as_str()
    };
    Some(normalize(adjusted))
}

fn doc_key(path: &str) -> String {
    let norm = normalize(path);
    if cfg!(windows) {
        norm.to_ascii_lowercase()
    } else {
        norm
    }
}

fn root_key(root: &str) -> String {
    let norm = normalize(root);
    if cfg!(windows) {
        norm.to_ascii_lowercase()
    } else {
        norm
    }
}

// ---------------------------------------------------------------------------
// Binary resolution (override -> pack bin -> packs/bin -> PATH skipping UNC)
// ---------------------------------------------------------------------------

fn is_safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && !s.contains('/')
        && !s.contains('\\')
        && !s.contains('\0')
        && !s.contains(':')
}

fn is_executable_file(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.is_file()
            && std::fs::metadata(path)
                .map(|m| m.permissions().mode() & 0o111 != 0)
                .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

fn bin_candidates(command: &str) -> Vec<String> {
    if cfg!(windows) {
        let lower = command.to_ascii_lowercase();
        if lower.ends_with(".exe")
            || lower.ends_with(".cmd")
            || lower.ends_with(".bat")
            || lower.ends_with(".com")
        {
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
    }
}

fn find_on_path_safe(command: &str) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path_var = std::env::var_os("PATH")?;
    #[cfg(windows)]
    let exts: Vec<String> = if Path::new(trimmed).extension().is_some() {
        vec![String::new()]
    } else {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
            .split(';')
            .map(|e| e.trim().to_string())
            .filter(|e| !e.is_empty())
            .collect()
    };

    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        // Always skip Windows UNC/SMB entries so disconnected shares cannot stall resolution.
        let dir_s = dir.to_string_lossy();
        if dir_s.starts_with(r"\\") || dir_s.starts_with("//") {
            continue;
        }
        #[cfg(windows)]
        {
            for ext in &exts {
                let candidate = if ext.is_empty() {
                    dir.join(trimmed)
                } else {
                    dir.join(format!("{trimmed}{ext}"))
                };
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        #[cfg(not(windows))]
        {
            let candidate = dir.join(trimmed);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_in_dir(dir: &Path, names: &[String]) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }
    for name in names {
        let cand = dir.join(name);
        if is_executable_file(&cand) {
            return Some(cand);
        }
    }
    None
}

fn extra_toolchain_bin_dirs(root: Option<&str>) -> Vec<PathBuf> {
    let mut dirs_list = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && !dirs_list.contains(&p) {
            dirs_list.push(p);
        }
    };

    // 1. Workspace-local Python virtualenvs & Node binaries (highest priority for project tooling)
    if let Some(r) = root.filter(|s| !s.trim().is_empty()) {
        let rn = native(r);
        for venv in [".venv", "venv", ".env", "env"] {
            let base = rn.join(venv);
            if cfg!(windows) {
                push_unique(base.join("Scripts"));
            } else {
                push_unique(base.join("bin"));
            }
        }
        push_unique(rn.join("node_modules").join(".bin"));
    }

    // 2. Active virtual / conda environments
    for env_key in ["VIRTUAL_ENV", "CONDA_PREFIX"] {
        if let Some(val) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
            let p = PathBuf::from(val);
            if cfg!(windows) {
                push_unique(p.join("Scripts"));
                push_unique(p.clone());
            } else {
                push_unique(p.join("bin"));
            }
        }
    }

    // 3. Common user / language-manager tool directories (covers GUI apps launched with minimal PATH)
    if let Some(home) = dirs::home_dir() {
        push_unique(home.join(".cargo").join("bin"));
        push_unique(home.join(".local").join("bin"));
        push_unique(home.join("go").join("bin"));
        if cfg!(windows) {
            push_unique(home.join("anaconda3").join("Scripts"));
            push_unique(home.join("miniconda3").join("Scripts"));
            push_unique(home.join("miniforge3").join("Scripts"));
            push_unique(home.join("scoop").join("shims"));
        } else {
            push_unique(home.join("anaconda3").join("bin"));
            push_unique(home.join("miniconda3").join("bin"));
            push_unique(home.join("miniforge3").join("bin"));
            push_unique(home.join(".npm-global").join("bin"));
        }
    }

    if let Some(gopath) = std::env::var_os("GOPATH").filter(|v| !v.is_empty()) {
        push_unique(PathBuf::from(gopath).join("bin"));
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            let ap = PathBuf::from(appdata);
            push_unique(ap.join("npm"));
            // User-site Python Scripts (`%APPDATA%\Python\Python3*\Scripts`)
            let py_dir = ap.join("Python");
            if let Ok(rd) = std::fs::read_dir(&py_dir) {
                for entry in rd.flatten() {
                    let s = entry.path().join("Scripts");
                    if s.is_dir() {
                        push_unique(s);
                    }
                }
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let lp = PathBuf::from(local);
            push_unique(lp.join("anaconda3").join("Scripts"));
            push_unique(lp.join("miniconda3").join("Scripts"));
            push_unique(lp.join("miniforge3").join("Scripts"));
            let py_prog = lp.join("Programs").join("Python");
            push_unique(py_prog.join("Scripts"));
            if let Ok(rd) = std::fs::read_dir(&py_prog) {
                for entry in rd.flatten() {
                    let s = entry.path().join("Scripts");
                    if s.is_dir() {
                        push_unique(s);
                    }
                }
            }
        }
        push_unique(PathBuf::from(r"C:\Program Files\LLVM\bin"));
    }

    dirs_list
}

/// Resolves an LSP server binary in priority order:
/// 1. User override (`overrides[command]`, from `packs.languageBinOverrides`)
/// 2. `<packs_dir>/<pack_id>/bin/<cmd(.exe|.cmd|.bat)>`
/// 3. `<packs_dir>/bin/<cmd(.exe|.cmd|.bat)>`
/// 4. Workspace local tool bins (`.venv/Scripts`, `node_modules/.bin`)
/// 5. System `PATH` (skipping Windows UNC/SMB entries `\\` and `//`)
/// 6. Standard language toolchain locations (conda, `%APPDATA%\npm`, `~/.cargo/bin`, `~/.local/bin`, `GOPATH/bin`, LLVM)
pub fn resolve_lsp_binary_for_root(
    packs_dir: &Path,
    pack_id: &str,
    command: &str,
    overrides: &HashMap<String, String>,
    root: Option<&str>,
) -> Option<PathBuf> {
    let cmd = command.trim();
    if cmd.is_empty() {
        return None;
    }

    // 1. User binary override
    if let Some(raw_ov) = overrides.get(cmd) {
        let ov = raw_ov.trim().trim_matches('"');
        if !ov.is_empty() {
            let p = PathBuf::from(ov);
            if p.is_file() {
                return Some(p);
            }
            if !ov.contains('/') && !ov.contains('\\') {
                return find_on_path_safe(ov);
            }
            return None;
        }
    }

    let names = bin_candidates(cmd);

    // 2. `<packs_dir>/<pack_id>/bin/<cmd>`
    if is_safe_segment(pack_id) && is_safe_segment(cmd) {
        if let Some(found) = find_in_dir(&packs_dir.join(pack_id).join("bin"), &names) {
            return Some(found);
        }
    }

    // 3. `<packs_dir>/bin/<cmd>`
    if is_safe_segment(cmd) {
        if let Some(found) = find_in_dir(&packs_dir.join("bin"), &names) {
            return Some(found);
        }
    }

    // 4. Workspace-local bins FIRST (project venv / node_modules/.bin win over global)
    if let Some(r) = root.filter(|s| !s.trim().is_empty()) {
        let rn = native(r);
        let local_dirs = if cfg!(windows) {
            vec![
                rn.join(".venv").join("Scripts"),
                rn.join("venv").join("Scripts"),
                rn.join("node_modules").join(".bin"),
            ]
        } else {
            vec![
                rn.join(".venv").join("bin"),
                rn.join("venv").join("bin"),
                rn.join("node_modules").join(".bin"),
            ]
        };
        for d in local_dirs {
            if let Some(found) = find_in_dir(&d, &names) {
                return Some(found);
            }
        }
    }

    // 5. System PATH (skipping UNC/SMB entries)
    if let Some(found) = find_on_path_safe(cmd) {
        return Some(found);
    }

    // 6. Standard user / language-manager tool directories
    for dir in extra_toolchain_bin_dirs(root) {
        if let Some(found) = find_in_dir(&dir, &names) {
            return Some(found);
        }
    }

    None
}

/// Backwards-compatible wrapper resolving without a workspace root.
#[allow(dead_code)]
pub fn resolve_lsp_binary(
    packs_dir: &Path,
    pack_id: &str,
    command: &str,
    overrides: &HashMap<String, String>,
) -> Option<PathBuf> {
    resolve_lsp_binary_for_root(packs_dir, pack_id, command, overrides, None)
}

/// Built-in auto-discoverable language servers so Byndery immediately attaches
/// system/venv/conda/npm/cargo LSP servers already installed on the user's machine
/// without requiring a separate pack installation receipt.
fn builtin_lsp_specs() -> Vec<(String, PackLspSpec)> {
    let mk = |pack_id: &str,
              id: &str,
              name: &str,
              command: &str,
              args: &[&str],
              langs: &[&str],
              install: &str| {
        (
            pack_id.to_string(),
            PackLspSpec {
                id: id.to_string(),
                name: name.to_string(),
                command: command.to_string(),
                args: args.iter().map(|s| s.to_string()).collect(),
                language_ids: langs.iter().map(|s| s.to_string()).collect(),
                extensions: Vec::new(),
                root_markers: Vec::new(),
                install_command: Some(install.to_string()),
                homepage: None,
            },
        )
    };
    vec![
        mk(
            "lang-python",
            "basedpyright",
            "Basedpyright Language Server",
            "basedpyright-langserver",
            &["--stdio"],
            &["python"],
            "pip install basedpyright",
        ),
        mk(
            "lang-python",
            "pyright",
            "Pyright Language Server",
            "pyright-langserver",
            &["--stdio"],
            &["python"],
            "npm install -g pyright",
        ),
        mk(
            "lang-python",
            "pylsp",
            "Python LSP Server (pylsp)",
            "pylsp",
            &[],
            &["python"],
            "pip install python-lsp-server",
        ),
        mk(
            "lang-python",
            "jedi-language-server",
            "Jedi Language Server",
            "jedi-language-server",
            &[],
            &["python"],
            "pip install jedi-language-server",
        ),
        mk(
            "lang-python",
            "ruff",
            "Ruff LSP",
            "ruff",
            &["server"],
            &["python"],
            "uv tool install ruff",
        ),
        mk(
            "lang-typescript",
            "typescript-language-server",
            "TypeScript Language Server",
            "typescript-language-server",
            &["--stdio"],
            &[
                "typescript",
                "javascript",
                "typescriptreact",
                "javascriptreact",
                "tsx",
                "jsx",
            ],
            "npm install -g typescript-language-server typescript",
        ),
        mk(
            "lang-rust",
            "rust-analyzer",
            "rust-analyzer",
            "rust-analyzer",
            &[],
            &["rust"],
            "rustup component add rust-analyzer",
        ),
        mk(
            "lang-go",
            "gopls",
            "gopls",
            "gopls",
            &[],
            &["go"],
            "go install golang.org/x/tools/gopls@latest",
        ),
        mk(
            "lang-cpp",
            "clangd",
            "clangd",
            "clangd",
            &[],
            &["c", "cpp"],
            "winget install LLVM.LLVM",
        ),
        mk(
            "lang-shell",
            "bash-language-server",
            "Bash Language Server",
            "bash-language-server",
            &["start"],
            &["shell", "bash", "sh"],
            "npm install -g bash-language-server",
        ),
        mk(
            "lang-powershell",
            "powershell-editor-services",
            "PowerShell Editor Services",
            "powershell-editor-services",
            &[],
            &["powershell"],
            "Install-Module PowerShellEditorServices -Scope CurrentUser",
        ),
        mk(
            "lang-yaml",
            "yaml-language-server",
            "YAML Language Server",
            "yaml-language-server",
            &["--stdio"],
            &["yaml"],
            "npm install -g yaml-language-server",
        ),
        mk(
            "lang-json",
            "vscode-json-language-server",
            "JSON Language Server",
            "vscode-json-language-server",
            &["--stdio"],
            &["json", "jsonc"],
            "npm install -g vscode-langservers-extracted",
        ),
        mk(
            "lang-toml",
            "taplo",
            "Taplo TOML LSP",
            "taplo",
            &["lsp", "stdio"],
            &["toml"],
            "cargo install taplo-cli --features lsp",
        ),
    ]
}

fn is_auxiliary_linter_lsp(spec_id: &str) -> bool {
    matches!(spec_id, "ruff")
}

fn merge_lsp_specs(
    primary: Vec<(String, PackLspSpec)>,
    fallback: Vec<(String, PackLspSpec)>,
) -> Vec<(String, PackLspSpec)> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut main_specs = Vec::new();
    let mut aux_specs = Vec::new();
    for (pid, spec) in primary.into_iter().chain(fallback) {
        if seen.insert(spec.id.clone()) {
            if is_auxiliary_linter_lsp(&spec.id) {
                aux_specs.push((pid, spec));
            } else {
                main_specs.push((pid, spec));
            }
        }
    }
    main_specs.extend(aux_specs);
    main_specs
}

fn is_python_primary_lsp(spec_id: &str) -> bool {
    matches!(
        spec_id,
        "basedpyright" | "pyright" | "pylsp" | "jedi-language-server"
    )
}

fn pylsp_ruff_dedup_settings() -> Value {
    json!({
        "pylsp": {
            "plugins": {
                "pycodestyle": { "enabled": false },
                "pyflakes": { "enabled": false },
                "mccabe": { "enabled": false },
                "flake8": { "enabled": false },
                "pylint": { "enabled": false },
                "pydocstyle": { "enabled": false },
                "autopep8": { "enabled": false },
                "yapf": { "enabled": false },
                "jedi_hover": { "enabled": true },
                "jedi_completion": { "enabled": true },
                "jedi_definition": { "enabled": true },
                "jedi_references": { "enabled": true },
                "jedi_signature_help": { "enabled": true },
                "jedi_symbols": { "enabled": true }
            }
        }
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LspServerCapabilities {
    hover: bool,
    completion: bool,
    definition: bool,
    references: bool,
    signature_help: bool,
    rename: bool,
    document_symbol: bool,
}

impl Default for LspServerCapabilities {
    fn default() -> Self {
        Self {
            hover: true,
            completion: true,
            definition: true,
            references: true,
            signature_help: true,
            rename: true,
            document_symbol: true,
        }
    }
}

fn cap_enabled(caps: &serde_json::Map<String, Value>, key: &str) -> bool {
    match caps.get(key) {
        Some(Value::Bool(b)) => *b,
        Some(Value::Object(_)) => true,
        _ => false,
    }
}

fn parse_server_capabilities(init_result: &Value) -> LspServerCapabilities {
    let Some(caps) = init_result.get("capabilities").and_then(|v| v.as_object()) else {
        return LspServerCapabilities::default();
    };
    if caps.is_empty() {
        return LspServerCapabilities::default();
    }
    LspServerCapabilities {
        hover: cap_enabled(caps, "hoverProvider"),
        completion: cap_enabled(caps, "completionProvider"),
        definition: cap_enabled(caps, "definitionProvider"),
        references: cap_enabled(caps, "referencesProvider"),
        signature_help: cap_enabled(caps, "signatureHelpProvider"),
        rename: cap_enabled(caps, "renameProvider"),
        document_symbol: cap_enabled(caps, "documentSymbolProvider"),
    }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 `Content-Length` framing
// ---------------------------------------------------------------------------

/// Writes a single JSON-RPC 2.0 message framed with `Content-Length: N\r\n\r\n`.
pub async fn write_lsp_message<W: AsyncWrite + Unpin>(
    writer: &mut W,
    msg: &Value,
) -> Result<(), String> {
    let body = serde_json::to_vec(msg).map_err(|e| format!("Failed serializing LSP message: {e}"))?;
    if body.len() > MAX_LSP_MESSAGE_BYTES {
        return Err(format!(
            "Outgoing LSP message exceeds {MAX_LSP_MESSAGE_BYTES} byte limit"
        ));
    }
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    writer
        .write_all(header.as_bytes())
        .await
        .map_err(|e| format!("Failed writing LSP header: {e}"))?;
    writer
        .write_all(&body)
        .await
        .map_err(|e| format!("Failed writing LSP body: {e}"))?;
    writer
        .flush()
        .await
        .map_err(|e| format!("Failed flushing LSP stream: {e}"))?;
    Ok(())
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_len: usize,
) -> Result<Option<String>, String> {
    let mut buf = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|e| format!("Failed reading LSP header: {e}"))?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Err("Unexpected EOF inside LSP header line".into());
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() + take > max_len {
                return Err("LSP header line exceeds safety limit".into());
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            break;
        } else {
            let len = available.len();
            if buf.len() + len > max_len {
                return Err("LSP header line exceeds safety limit".into());
            }
            buf.extend_from_slice(available);
            reader.consume(len);
        }
    }
    String::from_utf8(buf).map(Some).map_err(|_| "LSP header is not valid UTF-8".to_string())
}

/// Reads a single JSON-RPC 2.0 `Content-Length`-framed message.
///
/// Returns `Ok(None)` on clean EOF at a message boundary. Rejects malformed
/// headers or payloads exceeding 16 MiB so misbehaving servers cannot OOM.
pub async fn read_lsp_message<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<Value>, String> {
    let mut content_length: Option<usize> = None;
    let mut saw_any_header = false;
    let mut header_count = 0usize;

    loop {
        let Some(line) = read_bounded_line(reader, MAX_LSP_HEADER_LINE_BYTES).await? else {
            if !saw_any_header {
                return Ok(None);
            }
            return Err("Unexpected EOF while reading LSP headers".into());
        };
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            if !saw_any_header {
                // Ignore stray leading blank lines gracefully.
                continue;
            }
            break;
        }
        saw_any_header = true;
        header_count += 1;
        if header_count > MAX_LSP_HEADERS {
            return Err("Too many LSP headers before payload".into());
        }
        let Some((name, value)) = trimmed.split_once(':') else {
            return Err(format!("Malformed LSP header line: {trimmed:?}"));
        };
        if name.trim().eq_ignore_ascii_case("content-length") {
            let parsed = value
                .trim()
                .parse::<usize>()
                .map_err(|_| format!("Invalid Content-Length header: {:?}", value.trim()))?;
            if parsed > MAX_LSP_MESSAGE_BYTES {
                return Err(format!(
                    "LSP payload size {parsed} exceeds {MAX_LSP_MESSAGE_BYTES} byte limit"
                ));
            }
            content_length = Some(parsed);
        }
    }

    let len = content_length.ok_or_else(|| "Missing Content-Length header in LSP message".to_string())?;
    let mut body = vec![0u8; len];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|e| format!("Failed reading LSP body ({len} bytes): {e}"))?;
    let val: Value =
        serde_json::from_slice(&body).map_err(|e| format!("Invalid JSON in LSP payload: {e}"))?;
    Ok(Some(val))
}

// ---------------------------------------------------------------------------
// LSP response & notification parsers
// ---------------------------------------------------------------------------

fn parse_pos(val: &Value) -> Option<(u32, u32)> {
    let line = val.get("line")?.as_u64()? as u32;
    let col = val.get("character")?.as_u64()? as u32;
    Some((line, col))
}

fn parse_range(val: &Value) -> Option<(u32, u32, u32, u32)> {
    let (sl, sc) = parse_pos(val.get("start")?)?;
    let (el, ec) = parse_pos(val.get("end")?)?;
    Some((sl, sc, el, ec))
}

/// Parses a `textDocument/publishDiagnostics` notification payload.
pub fn parse_diagnostics(params: &Value, default_source: Option<&str>) -> Option<LspDiagnosticsEvent> {
    let uri = params.get("uri")?.as_str()?.to_string();
    let path = file_uri_to_path(&uri).unwrap_or_else(|| uri.clone());
    let arr = params.get("diagnostics")?.as_array()?;
    let mut diagnostics = Vec::with_capacity(arr.len());

    for item in arr {
        let (start_line, start_col, end_line, end_col) = item
            .get("range")
            .and_then(parse_range)
            .unwrap_or((0, 0, 0, 0));
        let severity = match item.get("severity").and_then(|v| v.as_u64()) {
            Some(1) => "error",
            Some(2) => "warning",
            Some(3) => "info",
            Some(4) => "hint",
            _ => "warning",
        }
        .to_string();
        let message = item
            .get("message")
            .and_then(|m| {
                m.as_str()
                    .map(String::from)
                    .or_else(|| m.get("value").and_then(|v| v.as_str()).map(String::from))
            })
            .unwrap_or_default();
        if message.is_empty() {
            continue;
        }
        let source = item
            .get("source")
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| default_source.map(String::from));
        let code = item.get("code").and_then(|c| {
            if let Some(s) = c.as_str() {
                (!s.is_empty()).then(|| s.to_string())
            } else if let Some(n) = c.as_i64() {
                Some(n.to_string())
            } else {
                c.as_u64().map(|n| n.to_string())
            }
        });
        diagnostics.push(LspDiagnostic {
            start_line,
            start_col,
            end_line,
            end_col,
            severity,
            message,
            source,
            code,
        });
    }

    Some(LspDiagnosticsEvent {
        uri,
        path,
        diagnostics,
    })
}

fn extract_marked_string(val: &Value) -> Option<String> {
    if let Some(s) = val.as_str() {
        return (!s.trim().is_empty()).then(|| s.to_string());
    }
    if let Some(obj) = val.as_object() {
        let text = obj.get("value")?.as_str()?;
        if text.trim().is_empty() {
            return None;
        }
        if let Some(lang) = obj.get("language").and_then(|l| l.as_str()) {
            return Some(format!("```{lang}\n{text}\n```"));
        }
        return Some(text.to_string());
    }
    None
}

/// Parses a `textDocument/hover` response supporting `MarkupContent`,
/// `MarkedString`, and `MarkedString[]`.
pub fn parse_hover(val: &Value) -> Option<LspHoverResult> {
    if val.is_null() {
        return None;
    }
    let contents_val = val.get("contents")?;
    let contents = if let Some(arr) = contents_val.as_array() {
        let parts: Vec<String> = arr.iter().filter_map(extract_marked_string).collect();
        parts.join("\n\n")
    } else {
        extract_marked_string(contents_val)?
    };
    if contents.trim().is_empty() {
        return None;
    }
    let (start_line, start_col, end_line, end_col) = match val.get("range").and_then(parse_range) {
        Some((sl, sc, el, ec)) => (Some(sl), Some(sc), Some(el), Some(ec)),
        None => (None, None, None, None),
    };
    Some(LspHoverResult {
        contents,
        start_line,
        start_col,
        end_line,
        end_col,
    })
}

fn completion_kind_name(kind: u64) -> &'static str {
    match kind {
        1 => "text",
        2 => "method",
        3 => "function",
        4 => "constructor",
        5 => "field",
        6 => "variable",
        7 => "class",
        8 => "interface",
        9 => "module",
        10 => "property",
        11 => "unit",
        12 => "value",
        13 => "enum",
        14 => "keyword",
        15 => "snippet",
        16 => "color",
        17 => "file",
        18 => "reference",
        19 => "folder",
        20 => "enum-member",
        21 => "constant",
        22 => "struct",
        23 => "event",
        24 => "operator",
        25 => "type-parameter",
        _ => "text",
    }
}

/// Parses a `textDocument/completion` response supporting both `CompletionList`
/// and `CompletionItem[]`, capped at 80 items.
pub fn parse_completions(val: &Value) -> Vec<LspCompletionItem> {
    let items = if let Some(arr) = val.as_array() {
        arr
    } else if let Some(arr) = val.get("items").and_then(|v| v.as_array()) {
        arr
    } else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(items.len().min(MAX_COMPLETION_ITEMS));
    for item in items.iter().take(MAX_COMPLETION_ITEMS) {
        let Some(label) = item.get("label").and_then(|v| v.as_str()) else {
            continue;
        };
        if label.is_empty() {
            continue;
        }
        let kind = item
            .get("kind")
            .and_then(|v| v.as_u64())
            .map(|k| completion_kind_name(k).to_string());
        let detail = item
            .get("detail")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from);
        let documentation = item.get("documentation").and_then(|d| {
            d.as_str()
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| {
                    d.get("value")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                })
        });
        let insert_text = item
            .get("insertText")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                item.get("textEdit")
                    .and_then(|te| te.get("newText"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            });
        out.push(LspCompletionItem {
            label: label.to_string(),
            kind,
            detail,
            documentation,
            insert_text,
        });
    }
    out
}

fn parse_single_location(item: &Value) -> Option<LspLocation> {
    // LocationLink: `{ targetUri, targetSelectionRange?, targetRange }`
    if let Some(target_uri) = item.get("targetUri").and_then(|v| v.as_str()) {
        let path = file_uri_to_path(target_uri)?;
        let (line, col) = item
            .get("targetSelectionRange")
            .and_then(parse_range)
            .or_else(|| item.get("targetRange").and_then(parse_range))
            .map(|(sl, sc, _, _)| (sl, sc))
            .unwrap_or((0, 0));
        return Some(LspLocation { path, line, col });
    }
    // Location: `{ uri, range }`
    let uri = item.get("uri").and_then(|v| v.as_str())?;
    let path = file_uri_to_path(uri)?;
    let (line, col) = item
        .get("range")
        .and_then(parse_range)
        .map(|(sl, sc, _, _)| (sl, sc))
        .unwrap_or((0, 0));
    Some(LspLocation { path, line, col })
}

/// Parses a `textDocument/definition` response supporting `Location`,
/// `Location[]`, and `LocationLink[]`.
pub fn parse_locations(val: &Value) -> Vec<LspLocation> {
    if val.is_null() {
        return Vec::new();
    }
    let mut raw = Vec::new();
    if let Some(arr) = val.as_array() {
        for item in arr {
            if let Some(loc) = parse_single_location(item) {
                raw.push(loc);
            }
        }
    } else if let Some(loc) = parse_single_location(val) {
        raw.push(loc);
    }

    let mut seen: HashSet<(String, u32, u32)> = HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for loc in raw {
        if seen.insert((loc.path.clone(), loc.line, loc.col)) {
            out.push(loc);
        }
    }
    out
}

fn symbol_kind_name(kind: u64) -> &'static str {
    match kind {
        1 => "file",
        2 => "module",
        3 => "namespace",
        4 => "package",
        5 => "class",
        6 => "method",
        7 => "property",
        8 => "field",
        9 => "constructor",
        10 => "enum",
        11 => "interface",
        12 => "function",
        13 => "variable",
        14 => "constant",
        15 => "string",
        16 => "number",
        17 => "boolean",
        18 => "array",
        19 => "object",
        20 => "key",
        21 => "null",
        22 => "enum-member",
        23 => "struct",
        24 => "event",
        25 => "operator",
        26 => "type-parameter",
        _ => "symbol",
    }
}

fn collect_document_symbols(
    arr: &[Value],
    parent_name: Option<&str>,
    depth: usize,
    out: &mut Vec<LspDocumentSymbol>,
) {
    if depth > MAX_SYMBOL_DEPTH {
        return;
    }
    for item in arr {
        let Some(name) = item.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let kind = item
            .get("kind")
            .and_then(|v| v.as_u64())
            .map(symbol_kind_name)
            .unwrap_or("symbol")
            .to_string();

        // Hierarchical DocumentSymbol has `selectionRange` / `range`;
        // flat SymbolInformation has `location.range`.
        let (line, col) = item
            .get("selectionRange")
            .and_then(parse_range)
            .or_else(|| item.get("range").and_then(parse_range))
            .or_else(|| {
                item.get("location")
                    .and_then(|loc| loc.get("range"))
                    .and_then(parse_range)
            })
            .map(|(sl, sc, _, _)| (sl, sc))
            .unwrap_or((0, 0));

        let detail = item
            .get("detail")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                item.get("containerName")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
            })
            .or_else(|| parent_name.map(String::from));

        out.push(LspDocumentSymbol {
            name: name.to_string(),
            kind,
            line,
            col,
            detail,
        });

        if let Some(children) = item.get("children").and_then(|v| v.as_array()) {
            collect_document_symbols(children, Some(name), depth + 1, out);
        }
    }
}

/// Parses a `textDocument/documentSymbol` response, flattening hierarchical
/// `DocumentSymbol` trees or flat `SymbolInformation` arrays.
pub fn parse_symbols(val: &Value) -> Vec<LspDocumentSymbol> {
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    collect_document_symbols(arr, None, 0, &mut out);
    out
}

fn extract_doc_string(val: Option<&Value>) -> Option<String> {
    let v = val?;
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            v.get("value")
                .and_then(|x| x.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
}

fn slice_utf16_range(s: &str, start_u16: usize, end_u16: usize) -> Option<String> {
    if start_u16 > end_u16 {
        return None;
    }
    let units: Vec<u16> = s.encode_utf16().collect();
    if end_u16 > units.len() {
        return None;
    }
    String::from_utf16(&units[start_u16..end_u16]).ok()
}

/// Parses a `textDocument/signatureHelp` response supporting both string and
/// `[startUtf16, endUtf16]` parameter labels.
pub fn parse_signature_help(val: &Value) -> Option<LspSignatureHelp> {
    if val.is_null() {
        return None;
    }
    let sigs_arr = val.get("signatures")?.as_array()?;
    if sigs_arr.is_empty() {
        return None;
    }

    let mut signatures = Vec::with_capacity(sigs_arr.len());
    for sig in sigs_arr {
        let Some(sig_label) = sig.get("label").and_then(|v| v.as_str()) else {
            continue;
        };
        if sig_label.is_empty() {
            continue;
        }
        let documentation = extract_doc_string(sig.get("documentation"));
        let mut parameters = Vec::new();
        if let Some(params_arr) = sig.get("parameters").and_then(|v| v.as_array()) {
            for p in params_arr {
                let param_label = if let Some(s) = p.get("label").and_then(|v| v.as_str()) {
                    Some(s.to_string())
                } else if let Some(pair) = p.get("label").and_then(|v| v.as_array()) {
                    if pair.len() == 2 {
                        match (pair[0].as_u64(), pair[1].as_u64()) {
                            (Some(s), Some(e)) => {
                                slice_utf16_range(sig_label, s as usize, e as usize)
                            }
                            _ => None,
                        }
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(lbl) = param_label {
                    parameters.push(LspSignatureParameter {
                        label: lbl,
                        documentation: extract_doc_string(p.get("documentation")),
                    });
                }
            }
        }
        let active_parameter = sig
            .get("activeParameter")
            .and_then(|v| v.as_u64())
            .map(|n| n as u32);
        signatures.push(LspSignatureInfo {
            label: sig_label.to_string(),
            documentation,
            parameters,
            active_parameter,
        });
    }

    if signatures.is_empty() {
        return None;
    }

    let active_signature = val
        .get("activeSignature")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).min(signatures.len() - 1) as u32)
        .unwrap_or(0);
    let active_parameter = val
        .get("activeParameter")
        .and_then(|v| v.as_u64())
        .map(|n| n as u32)
        .or_else(|| {
            signatures
                .get(active_signature as usize)
                .and_then(|s| s.active_parameter)
        })
        .unwrap_or(0);

    Some(LspSignatureHelp {
        signatures,
        active_signature,
        active_parameter,
    })
}

fn parse_text_edit_item(item: &Value) -> Option<LspTextEdit> {
    let range_val = item
        .get("range")
        .or_else(|| item.get("insert"))
        .or_else(|| item.get("replace"))?;
    let (start_line, start_col, end_line, end_col) = parse_range(range_val)?;
    let new_text = item.get("newText")?.as_str()?.to_string();
    Some(LspTextEdit {
        start_line,
        start_col,
        end_line,
        end_col,
        new_text,
    })
}

/// Parses a `textDocument/rename` `WorkspaceEdit` response supporting both
/// `WorkspaceEdit.documentChanges` and `WorkspaceEdit.changes`.
pub fn parse_workspace_edit(val: &Value) -> Option<LspWorkspaceEdit> {
    if val.is_null() {
        return None;
    }

    let mut order: Vec<String> = Vec::new();
    let mut by_path: HashMap<String, Vec<LspTextEdit>> = HashMap::new();

    let mut push_edits = |uri: &str, edits_arr: &[Value]| {
        let Some(path) = file_uri_to_path(uri) else {
            return;
        };
        let parsed: Vec<LspTextEdit> = edits_arr.iter().filter_map(parse_text_edit_item).collect();
        if parsed.is_empty() {
            return;
        }
        if !by_path.contains_key(&path) {
            order.push(path.clone());
        }
        by_path.entry(path).or_default().extend(parsed);
    };

    if let Some(doc_changes) = val.get("documentChanges").and_then(|v| v.as_array()) {
        for entry in doc_changes {
            if entry.get("kind").is_some() {
                // Skip CreateFile / RenameFile / DeleteFile resource ops
                continue;
            }
            let Some(uri) = entry
                .get("textDocument")
                .and_then(|td| td.get("uri"))
                .and_then(|u| u.as_str())
            else {
                continue;
            };
            let Some(edits) = entry.get("edits").and_then(|e| e.as_array()) else {
                continue;
            };
            push_edits(uri, edits);
        }
    } else if let Some(changes_obj) = val.get("changes").and_then(|v| v.as_object()) {
        let mut sorted_uris: Vec<&String> = changes_obj.keys().collect();
        sorted_uris.sort();
        for uri in sorted_uris {
            if let Some(edits) = changes_obj.get(uri).and_then(|e| e.as_array()) {
                push_edits(uri, edits);
            }
        }
    }

    if order.is_empty() {
        return None;
    }

    let changes = order
        .into_iter()
        .filter_map(|path| {
            by_path
                .remove(&path)
                .filter(|e| !e.is_empty())
                .map(|edits| LspFileEdit { path, edits })
        })
        .collect::<Vec<_>>();

    (!changes.is_empty()).then_some(LspWorkspaceEdit { changes })
}

// ---------------------------------------------------------------------------
// Single stdio LSP client process
// ---------------------------------------------------------------------------

type PendingMap = HashMap<i64, oneshot::Sender<Result<Value, String>>>;
type RawDiagnosticsCallback = Arc<dyn Fn(Value) + Send + Sync>;

struct LspClient {
    write_tx: mpsc::UnboundedSender<Value>,
    pending: Arc<Mutex<PendingMap>>,
    next_id: AtomicI64,
    alive: Arc<AtomicBool>,
    last_stderr: Arc<Mutex<Option<String>>>,
    capabilities: Arc<std::sync::Mutex<LspServerCapabilities>>,
    child: Arc<Mutex<Option<tokio::process::Child>>>,
}

impl LspClient {
    async fn spawn(
        bin: &Path,
        args: &[String],
        root_norm: &str,
        workspace_config: Option<Value>,
        on_raw_diagnostics: RawDiagnosticsCallback,
    ) -> Result<Arc<Self>, String> {
        let mut cmd = tokio::process::Command::new(bin);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let cwd = native(root_norm);
        if cwd.is_dir() {
            cmd.current_dir(&cwd);
        }

        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed spawning LSP server '{}': {e}", bin.display()))?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| "LSP server stdin pipe unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "LSP server stdout pipe unavailable".to_string())?;
        let stderr = child.stderr.take();

        let (write_tx, mut write_rx) = mpsc::unbounded_channel::<Value>();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let last_stderr: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

        // Drain stderr continuously so chatty servers never block on a full OS pipe.
        if let Some(err_stream) = stderr {
            let last_stderr_bg = last_stderr.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        let clipped: String = trimmed.chars().take(512).collect();
                        *last_stderr_bg.lock().await = Some(clipped);
                    }
                }
            });
        }

        // Dedicated writer task serializing framed JSON-RPC messages onto stdin.
        let alive_writer = alive.clone();
        tokio::spawn(async move {
            while let Some(msg) = write_rx.recv().await {
                if write_lsp_message(&mut stdin, &msg).await.is_err() {
                    alive_writer.store(false, Ordering::SeqCst);
                    break;
                }
            }
            let _ = stdin.shutdown().await;
        });

        let child_slot = Arc::new(Mutex::new(Some(child)));

        // Dedicated reader task demultiplexing responses, server requests, and diagnostics.
        let pending_reader = pending.clone();
        let alive_reader = alive.clone();
        let child_reader = child_slot.clone();
        let reply_tx = write_tx.clone();
        let root_uri = path_to_file_uri(root_norm);
        let root_name = Path::new(root_norm)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("workspace")
            .to_string();
        let ws_cfg_reader = workspace_config.clone();

        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            while let Ok(Some(msg)) = read_lsp_message(&mut reader).await {
                let method = msg.get("method").and_then(|m| m.as_str());
                let id = msg.get("id");

                match (method, id) {
                    // Server-initiated request: reply immediately so server never stalls.
                    (Some(m), Some(req_id)) => {
                        let result = match m {
                            "workspace/configuration" => {
                                let items = msg
                                    .get("params")
                                    .and_then(|p| p.get("items"))
                                    .and_then(|i| i.as_array());
                                let out: Vec<Value> = match items {
                                    Some(arr) => arr
                                        .iter()
                                        .map(|item| {
                                            let sec = item.get("section").and_then(|s| s.as_str());
                                            match (&ws_cfg_reader, sec) {
                                                (Some(cfg), Some(s)) if !s.is_empty() => {
                                                    cfg.get(s).cloned().unwrap_or_else(|| json!({}))
                                                }
                                                (Some(cfg), _) => cfg.clone(),
                                                _ => json!({}),
                                            }
                                        })
                                        .collect(),
                                    None => Vec::new(),
                                };
                                Value::Array(out)
                            }
                            "workspace/workspaceFolders" => {
                                json!([{ "uri": root_uri, "name": root_name }])
                            }
                            _ => Value::Null,
                        };
                        let _ = reply_tx.send(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": result,
                        }));
                    }
                    // Server notification.
                    (Some("textDocument/publishDiagnostics"), None) => {
                        if let Some(params) = msg.get("params").cloned() {
                            on_raw_diagnostics(params);
                        }
                    }
                    (Some(_), None) => {}
                    // Response to a client request.
                    (None, Some(resp_id)) => {
                        if let Some(num_id) = resp_id.as_i64() {
                            let tx = pending_reader.lock().await.remove(&num_id);
                            if let Some(tx) = tx {
                                if let Some(err) = msg.get("error") {
                                    let err_msg = err
                                        .get("message")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("LSP request error")
                                        .to_string();
                                    let _ = tx.send(Err(err_msg));
                                } else {
                                    let res = msg.get("result").cloned().unwrap_or(Value::Null);
                                    let _ = tx.send(Ok(res));
                                }
                            }
                        }
                    }
                    (None, None) => {}
                }
            }

            alive_reader.store(false, Ordering::SeqCst);
            let mut map = pending_reader.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("Language server exited unexpectedly".into()));
            }
            drop(map);
            // Reap exited child process cleanly so crashed servers never linger as zombies.
            if let Some(mut c) = child_reader.lock().await.take() {
                let _ = tokio::time::timeout(Duration::from_millis(500), c.wait()).await;
            }
        });

        let client = Arc::new(Self {
            write_tx,
            pending,
            next_id: AtomicI64::new(1),
            alive,
            last_stderr,
            capabilities: Arc::new(std::sync::Mutex::new(LspServerCapabilities::default())),
            child: child_slot,
        });

        if let Err(err) = client.initialize(root_norm, workspace_config.as_ref()).await {
            let stderr_hint = client.last_stderr.lock().await.clone();
            client.shutdown().await;
            let full_err = match stderr_hint {
                Some(hint) => format!("{err} ({hint})"),
                None => err,
            };
            return Err(full_err);
        }

        Ok(client)
    }

    fn caps(&self) -> LspServerCapabilities {
        self.capabilities
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        if !self.is_alive() {
            return Err("Language server is not running".into());
        }
        self.write_tx
            .send(json!({
                "jsonrpc": "2.0",
                "method": method,
                "params": params,
            }))
            .map_err(|_| "Language server stdin closed".to_string())
    }

    async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        if !self.is_alive() {
            return Err("Language server is not running".into());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        if self
            .write_tx
            .send(json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            }))
            .is_err()
        {
            self.pending.lock().await.remove(&id);
            return Err("Language server stdin closed".into());
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(format!("Language server closed while awaiting {method}")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("LSP request '{method}' timed out"))
            }
        }
    }

    async fn initialize(
        &self,
        root_norm: &str,
        workspace_config: Option<&Value>,
    ) -> Result<(), String> {
        let root_uri = path_to_file_uri(root_norm);
        let root_name = Path::new(root_norm)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("workspace");

        let params = json!({
            "processId": std::process::id(),
            "clientInfo": {
                "name": "Byndery",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "rootPath": root_norm,
            "rootUri": root_uri,
            "workspaceFolders": [{
                "uri": root_uri,
                "name": root_name,
            }],
            "capabilities": {
                "textDocument": {
                    "synchronization": {
                        "dynamicRegistration": false,
                        "didSave": true
                    },
                    "hover": {
                        "contentFormat": ["markdown", "plaintext"]
                    },
                    "completion": {
                        "completionItem": {
                            "snippetSupport": false,
                            "documentationFormat": ["markdown", "plaintext"]
                        }
                    },
                    "definition": {
                        "linkSupport": true
                    },
                    "references": {
                        "dynamicRegistration": false
                    },
                    "signatureHelp": {
                        "signatureInformation": {
                            "documentationFormat": ["markdown", "plaintext"],
                            "parameterInformation": {
                                "labelOffsetSupport": true
                            },
                            "activeParameterSupport": true
                        }
                    },
                    "rename": {
                        "dynamicRegistration": false,
                        "prepareSupport": false
                    },
                    "documentSymbol": {
                        "hierarchicalDocumentSymbolSupport": true
                    },
                    "publishDiagnostics": {
                        "relatedInformation": false
                    }
                },
                "workspace": {
                    "workspaceFolders": true,
                    "configuration": true,
                    "workspaceEdit": {
                        "documentChanges": true
                    }
                }
            }
        });

        let init_res = self.request("initialize", params, INITIALIZE_TIMEOUT).await?;
        *self.capabilities.lock().unwrap_or_else(|e| e.into_inner()) =
            parse_server_capabilities(&init_res);
        self.notify("initialized", json!({}))?;
        if let Some(cfg) = workspace_config {
            let _ = self.notify("workspace/didChangeConfiguration", json!({ "settings": cfg }));
        }
        Ok(())
    }

    async fn shutdown(&self) {
        if self.is_alive() {
            let _ = self.request("shutdown", Value::Null, SHUTDOWN_TIMEOUT).await;
            let _ = self.notify("exit", Value::Null);
        }
        self.alive.store(false, Ordering::SeqCst);
        let mut child_slot = self.child.lock().await;
        if let Some(mut child) = child_slot.take() {
            let exited = tokio::time::timeout(Duration::from_millis(300), child.wait()).await;
            if exited.is_err() {
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Multi-workspace LSP Manager
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct OpenDoc {
    #[allow(dead_code)]
    root: String,
    server_keys: Vec<(String, String)>,
    uri: String,
    #[allow(dead_code)]
    language_id: String,
    version: i64,
}

type ServerKey = (String, String); // (normalized root key, spec.id)
type DiagnosticsByDoc = HashMap<String, HashMap<String, Vec<LspDiagnostic>>>;

pub struct LspManager {
    dirs: Dirs,
    servers: Arc<Mutex<HashMap<ServerKey, Arc<LspClient>>>>,
    spawn_locks: Arc<Mutex<HashMap<ServerKey, Arc<Mutex<()>>>>>,
    open_docs: Arc<Mutex<HashMap<String, OpenDoc>>>,
    diagnostics_by_doc: Arc<Mutex<DiagnosticsByDoc>>,
    last_errors: Arc<Mutex<HashMap<String, String>>>,
    on_diagnostics: Arc<dyn Fn(LspDiagnosticsEvent) + Send + Sync>,
}

impl LspManager {
    pub fn new(
        dirs: Dirs,
        on_diagnostics: Arc<dyn Fn(LspDiagnosticsEvent) + Send + Sync>,
    ) -> Self {
        Self {
            dirs,
            servers: Arc::new(Mutex::new(HashMap::new())),
            spawn_locks: Arc::new(Mutex::new(HashMap::new())),
            open_docs: Arc::new(Mutex::new(HashMap::new())),
            diagnostics_by_doc: Arc::new(Mutex::new(HashMap::new())),
            last_errors: Arc::new(Mutex::new(HashMap::new())),
            on_diagnostics,
        }
    }

    /// Returns server availability and running status across all official and
    /// custom LSP language extensions, optionally restricting `running` to
    /// servers attached to a specific workspace `root`.
    pub async fn statuses_for_root(
        &self,
        packs: &PackManager,
        overrides: &HashMap<String, String>,
        root: Option<&str>,
    ) -> Vec<LspServerStatus> {
        let pack_specs: Vec<(String, PackLspSpec)> = packs
            .all_lsp_specs(&self.dirs)
            .into_iter()
            .map(|(pack_id, _installed, spec)| (pack_id, spec))
            .collect();
        let all_specs = merge_lsp_specs(pack_specs, builtin_lsp_specs());
        let packs_dir = self.dirs.packs_dir();
        let overrides_owned = overrides.clone();
        let root_owned = root.map(String::from);
        let root_filter = root.filter(|r| !r.trim().is_empty()).map(root_key);

        // Run filesystem / PATH binary probes on the blocking pool before touching async mutexes.
        let probed: Vec<(String, PackLspSpec, Option<PathBuf>)> =
            tokio::task::spawn_blocking(move || {
                all_specs
                    .into_iter()
                    .map(|(pack_id, spec)| {
                        let resolved = resolve_lsp_binary_for_root(
                            &packs_dir,
                            &pack_id,
                            &spec.command,
                            &overrides_owned,
                            root_owned.as_deref(),
                        );
                        (pack_id, spec, resolved)
                    })
                    .collect()
            })
            .await
            .unwrap_or_default();

        let servers_guard = self.servers.lock().await;
        let errors_guard = self.last_errors.lock().await;

        probed
            .into_iter()
            .map(|(pack_id, spec, resolved)| {
                let available = resolved.is_some();
                let running = servers_guard.iter().any(|((rk, sid), client)| {
                    sid == &spec.id
                        && client.is_alive()
                        && match &root_filter {
                            None => true,
                            Some(rf) => rf == rk,
                        }
                });
                let error = if running {
                    None
                } else {
                    errors_guard.get(&spec.id).cloned()
                };
                LspServerStatus {
                    pack_id,
                    language_id: spec.language_ids.first().cloned().unwrap_or_default(),
                    language_ids: spec.language_ids,
                    command: spec.command,
                    available,
                    running,
                    resolved_path: resolved.as_ref().map(|p| normalize_path(p)),
                    install_command: spec.install_command,
                    error,
                }
            })
            .collect()
    }

    async fn ensure_server(
        &self,
        root_norm: &str,
        spec: &PackLspSpec,
        bin: &Path,
        workspace_config: Option<Value>,
    ) -> Result<Arc<LspClient>, String> {
        let key: ServerKey = (root_key(root_norm), spec.id.clone());

        // Fast path: already running.
        {
            let mut map = self.servers.lock().await;
            if let Some(existing) = map.get(&key) {
                if existing.is_alive() {
                    return Ok(existing.clone());
                }
                map.remove(&key);
            }
        }

        // Per-server spawn lock prevents duplicate spawns under concurrent document opens.
        let spawn_lock = {
            let mut locks = self.spawn_locks.lock().await;
            locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _spawn_guard = spawn_lock.lock().await;

        // Re-check after acquiring spawn lock.
        {
            let mut map = self.servers.lock().await;
            if let Some(existing) = map.get(&key) {
                if existing.is_alive() {
                    return Ok(existing.clone());
                }
                map.remove(&key);
            }
        }

        // Process publishDiagnostics strictly in FIFO order via one dedicated queue per server,
        // and drop late notifications for documents that have already been closed.
        let (diag_tx, mut diag_rx) = mpsc::unbounded_channel::<Value>();
        let diag_store = self.diagnostics_by_doc.clone();
        let open_docs_ref = self.open_docs.clone();
        let on_diag = self.on_diagnostics.clone();
        let server_id = spec.id.clone();
        let server_name = spec.name.clone();

        tokio::spawn(async move {
            while let Some(params) = diag_rx.recv().await {
                let Some(ev) = parse_diagnostics(&params, Some(&server_name)) else {
                    continue;
                };
                let dkey = doc_key(&ev.path);
                let is_open = open_docs_ref.lock().await.contains_key(&dkey);
                if !is_open && !ev.diagnostics.is_empty() {
                    // Ignore late non-empty diagnostics for already-closed documents so they cannot leak.
                    continue;
                }
                let merged = {
                    let mut guard = diag_store.lock().await;
                    if !is_open {
                        guard.remove(&dkey);
                        Vec::new()
                    } else {
                        let per_server = guard.entry(dkey).or_default();
                        if ev.diagnostics.is_empty() {
                            per_server.remove(&server_id);
                        } else {
                            per_server.insert(server_id.clone(), ev.diagnostics);
                        }
                        let mut combined = Vec::new();
                        for list in per_server.values() {
                            combined.extend(list.iter().cloned());
                        }
                        combined
                    }
                };
                on_diag(LspDiagnosticsEvent {
                    uri: ev.uri,
                    path: ev.path,
                    diagnostics: merged,
                });
            }
        });

        let callback: RawDiagnosticsCallback = Arc::new(move |params: Value| {
            let _ = diag_tx.send(params);
        });

        match LspClient::spawn(bin, &spec.args, root_norm, workspace_config, callback).await {
            Ok(client) => {
                self.servers.lock().await.insert(key, client.clone());
                self.last_errors.lock().await.remove(&spec.id);
                Ok(client)
            }
            Err(err) => {
                self.last_errors.lock().await.insert(spec.id.clone(), err.clone());
                Err(err)
            }
        }
    }

    /// Attaches a document to any installed OR auto-discovered available LSP server(s)
    /// matching `language_id`, lazily spawning and initializing them if needed.
    ///
    /// Returns `Ok(false)` cleanly when no language server handles `language_id` or
    /// when no server binary is installed, so regular editing never surfaces noisy errors.
    pub async fn open_document(
        &self,
        packs: &PackManager,
        overrides: &HashMap<String, String>,
        root: &str,
        path: &str,
        language_id: &str,
        text: &str,
    ) -> Result<bool, String> {
        let lang = language_id.trim();
        if lang.is_empty() || path.trim().is_empty() {
            return Ok(false);
        }

        // Merge installed pack LSP specs with built-in auto-discoverable system/venv/conda specs.
        let merged_specs = merge_lsp_specs(
            packs.installed_lsp_specs(&self.dirs),
            builtin_lsp_specs(),
        );
        let matching: Vec<(String, PackLspSpec)> = merged_specs
            .into_iter()
            .filter(|(_, spec)| {
                spec.language_ids
                    .iter()
                    .any(|id| id.eq_ignore_ascii_case(lang))
            })
            .collect();

        if matching.is_empty() {
            return Ok(false);
        }

        let norm_path = normalize(path);
        let norm_root = if root.trim().is_empty() {
            Path::new(&norm_path)
                .parent()
                .map(normalize_path)
                .unwrap_or_else(|| "/".into())
        } else {
            normalize(root)
        };
        let uri = path_to_file_uri(&norm_path);
        let dkey = doc_key(&norm_path);
        let packs_dir = self.dirs.packs_dir();

        // If already open, close cleanly first so servers do not reject duplicate didOpen.
        let prev_doc = self.open_docs.lock().await.remove(&dkey);
        if let Some(prev) = prev_doc {
            let servers = self.servers.lock().await;
            for sk in &prev.server_keys {
                if let Some(client) = servers.get(sk) {
                    if client.is_alive() {
                        let _ = client.notify(
                            "textDocument/didClose",
                            json!({ "textDocument": { "uri": prev.uri } }),
                        );
                    }
                }
            }
        }

        // Resolve binaries off the async executor so PATH/venv filesystem checks never stall.
        let overrides_owned = overrides.clone();
        let root_for_probe = norm_root.clone();
        let resolved_candidates: Vec<(PackLspSpec, PathBuf)> = tokio::task::spawn_blocking(move || {
            let mut found = Vec::new();
            let mut has_primary_python = false;
            for (pack_id, spec) in matching {
                if is_python_primary_lsp(&spec.id) && has_primary_python {
                    continue;
                }
                if let Some(bin) = resolve_lsp_binary_for_root(
                    &packs_dir,
                    &pack_id,
                    &spec.command,
                    &overrides_owned,
                    Some(&root_for_probe),
                ) {
                    if is_python_primary_lsp(&spec.id) {
                        has_primary_python = true;
                    }
                    found.push((spec, bin));
                }
            }
            found
        })
        .await
        .unwrap_or_default();

        let has_ruff_companion = resolved_candidates.iter().any(|(s, _)| s.id == "ruff");

        // Initialize resolved language servers concurrently so slow servers (e.g. cold `pylsp`)
        // never block fast companions (`ruff`), while preserving priority order in `attached_keys`.
        let spawn_futs = resolved_candidates.into_iter().map(|(spec, bin)| {
            let root_ref = norm_root.clone();
            let ws_cfg = if spec.id == "pylsp" && has_ruff_companion {
                Some(pylsp_ruff_dedup_settings())
            } else {
                None
            };
            async move {
                let res = self.ensure_server(&root_ref, &spec, &bin, ws_cfg).await;
                (spec.id, res)
            }
        });
        let spawned = futures_util::future::join_all(spawn_futs).await;

        let mut attached_keys: Vec<ServerKey> = Vec::new();
        for (spec_id, res) in spawned {
            let Ok(client) = res else {
                continue;
            };
            let did_open = client.notify(
                "textDocument/didOpen",
                json!({
                    "textDocument": {
                        "uri": uri,
                        "languageId": lang,
                        "version": 1,
                        "text": text,
                    }
                }),
            );
            if did_open.is_ok() {
                attached_keys.push((root_key(&norm_root), spec_id));
            }
        }

        if attached_keys.is_empty() {
            return Ok(false);
        }

        self.open_docs.lock().await.insert(
            dkey,
            OpenDoc {
                root: norm_root,
                server_keys: attached_keys,
                uri,
                language_id: lang.to_string(),
                version: 1,
            },
        );
        Ok(true)
    }

    async fn doc_clients(&self, path: &str) -> Option<(String, Vec<Arc<LspClient>>)> {
        let dkey = doc_key(path);
        let doc = self.open_docs.lock().await.get(&dkey).cloned()?;
        let servers = self.servers.lock().await;
        let clients: Vec<Arc<LspClient>> = doc
            .server_keys
            .iter()
            .filter_map(|sk| servers.get(sk).filter(|c| c.is_alive()).cloned())
            .collect();
        if clients.is_empty() {
            None
        } else {
            Some((doc.uri, clients))
        }
    }

    /// Sends a full-document `textDocument/didChange` update for an open document.
    pub async fn change_document(&self, path: &str, version: i64, text: &str) -> Result<(), String> {
        let dkey = doc_key(path);
        let doc = {
            let mut docs = self.open_docs.lock().await;
            let Some(entry) = docs.get_mut(&dkey) else {
                return Ok(());
            };
            entry.version = version;
            entry.clone()
        };
        let servers = self.servers.lock().await;
        for sk in &doc.server_keys {
            if let Some(client) = servers.get(sk) {
                if client.is_alive() {
                    let _ = client.notify(
                        "textDocument/didChange",
                        json!({
                            "textDocument": {
                                "uri": doc.uri,
                                "version": version,
                            },
                            "contentChanges": [{ "text": text }],
                        }),
                    );
                }
            }
        }
        Ok(())
    }

    /// Sends `textDocument/didSave` for an open document.
    pub async fn save_document(&self, path: &str, text: &str) -> Result<(), String> {
        let Some((uri, clients)) = self.doc_clients(path).await else {
            return Ok(());
        };
        for client in clients {
            let _ = client.notify(
                "textDocument/didSave",
                json!({
                    "textDocument": { "uri": uri },
                    "text": text,
                }),
            );
        }
        Ok(())
    }

    /// Sends `textDocument/didClose` and clears tracked state for a document.
    pub async fn close_document(&self, path: &str) -> Result<(), String> {
        let dkey = doc_key(path);
        let Some(doc) = self.open_docs.lock().await.remove(&dkey) else {
            return Ok(());
        };
        self.diagnostics_by_doc.lock().await.remove(&dkey);
        let servers = self.servers.lock().await;
        for sk in &doc.server_keys {
            if let Some(client) = servers.get(sk) {
                if client.is_alive() {
                    let _ = client.notify(
                        "textDocument/didClose",
                        json!({ "textDocument": { "uri": doc.uri } }),
                    );
                }
            }
        }
        Ok(())
    }

    /// Requests hover documentation at 0-based `(line, col)` with a 5s timeout.
    pub async fn hover(
        &self,
        path: &str,
        line: u32,
        col: u32,
    ) -> Result<Option<LspHoverResult>, String> {
        let Some((uri, clients)) = self.doc_clients(path).await else {
            return Ok(None);
        };
        for client in clients {
            if !client.caps().hover {
                continue;
            }
            if let Ok(val) = client
                .request(
                    "textDocument/hover",
                    json!({
                        "textDocument": { "uri": uri },
                        "position": { "line": line, "character": col },
                    }),
                    REQUEST_TIMEOUT,
                )
                .await
            {
                if let Some(hover) = parse_hover(&val) {
                    return Ok(Some(hover));
                }
            }
        }
        Ok(None)
    }

    /// Requests completion items at 0-based `(line, col)` with a 5s timeout (capped at 80 items).
    pub async fn completion(
        &self,
        path: &str,
        line: u32,
        col: u32,
    ) -> Result<Vec<LspCompletionItem>, String> {
        let Some((uri, clients)) = self.doc_clients(path).await else {
            return Ok(Vec::new());
        };
        for client in clients {
            if !client.caps().completion {
                continue;
            }
            if let Ok(val) = client
                .request(
                    "textDocument/completion",
                    json!({
                        "textDocument": { "uri": uri },
                        "position": { "line": line, "character": col },
                    }),
                    REQUEST_TIMEOUT,
                )
                .await
            {
                let items = parse_completions(&val);
                if !items.is_empty() {
                    return Ok(items);
                }
            }
        }
        Ok(Vec::new())
    }

    /// Requests go-to-definition locations at 0-based `(line, col)` with a 5s timeout.
    pub async fn definition(
        &self,
        path: &str,
        line: u32,
        col: u32,
    ) -> Result<Vec<LspLocation>, String> {
        let Some((uri, clients)) = self.doc_clients(path).await else {
            return Ok(Vec::new());
        };
        for client in clients {
            if !client.caps().definition {
                continue;
            }
            if let Ok(val) = client
                .request(
                    "textDocument/definition",
                    json!({
                        "textDocument": { "uri": uri },
                        "position": { "line": line, "character": col },
                    }),
                    REQUEST_TIMEOUT,
                )
                .await
            {
                let locs = parse_locations(&val);
                if !locs.is_empty() {
                    return Ok(locs);
                }
            }
        }
        Ok(Vec::new())
    }

    /// Requests symbol references (`includeDeclaration: true`) at 0-based `(line, col)` with a 5s timeout.
    pub async fn references(
        &self,
        path: &str,
        line: u32,
        col: u32,
    ) -> Result<Vec<LspLocation>, String> {
        let Some((uri, clients)) = self.doc_clients(path).await else {
            return Ok(Vec::new());
        };
        for client in clients {
            if !client.caps().references {
                continue;
            }
            if let Ok(val) = client
                .request(
                    "textDocument/references",
                    json!({
                        "textDocument": { "uri": uri },
                        "position": { "line": line, "character": col },
                        "context": { "includeDeclaration": true },
                    }),
                    REQUEST_TIMEOUT,
                )
                .await
            {
                let locs = parse_locations(&val);
                if !locs.is_empty() {
                    return Ok(locs);
                }
            }
        }
        Ok(Vec::new())
    }

    /// Requests function call signature help at 0-based `(line, col)` with a 5s timeout.
    pub async fn signature_help(
        &self,
        path: &str,
        line: u32,
        col: u32,
    ) -> Result<Option<LspSignatureHelp>, String> {
        let Some((uri, clients)) = self.doc_clients(path).await else {
            return Ok(None);
        };
        for client in clients {
            if !client.caps().signature_help {
                continue;
            }
            if let Ok(val) = client
                .request(
                    "textDocument/signatureHelp",
                    json!({
                        "textDocument": { "uri": uri },
                        "position": { "line": line, "character": col },
                    }),
                    REQUEST_TIMEOUT,
                )
                .await
            {
                if let Some(help) = parse_signature_help(&val) {
                    return Ok(Some(help));
                }
            }
        }
        Ok(None)
    }

    /// Requests a workspace-wide rename edit at 0-based `(line, col)` with a 5s timeout.
    pub async fn rename(
        &self,
        path: &str,
        line: u32,
        col: u32,
        new_name: &str,
    ) -> Result<Option<LspWorkspaceEdit>, String> {
        let trimmed = new_name.trim();
        if trimmed.is_empty() {
            return Err("New symbol name cannot be empty".into());
        }
        let Some((uri, clients)) = self.doc_clients(path).await else {
            return Ok(None);
        };
        let mut last_err: Option<String> = None;
        for client in clients {
            if !client.caps().rename {
                continue;
            }
            match client
                .request(
                    "textDocument/rename",
                    json!({
                        "textDocument": { "uri": uri },
                        "position": { "line": line, "character": col },
                        "newName": trimmed,
                    }),
                    REQUEST_TIMEOUT,
                )
                .await
            {
                Ok(val) => {
                    if let Some(edit) = parse_workspace_edit(&val) {
                        return Ok(Some(edit));
                    }
                }
                Err(err) => {
                    last_err = Some(err);
                }
            }
        }
        if let Some(err) = last_err {
            return Err(err);
        }
        Ok(None)
    }

    /// Requests flattened document symbols with a 5s timeout.
    pub async fn document_symbols(&self, path: &str) -> Result<Vec<LspDocumentSymbol>, String> {
        let Some((uri, clients)) = self.doc_clients(path).await else {
            return Ok(Vec::new());
        };
        for client in clients {
            if !client.caps().document_symbol {
                continue;
            }
            if let Ok(val) = client
                .request(
                    "textDocument/documentSymbol",
                    json!({ "textDocument": { "uri": uri } }),
                    REQUEST_TIMEOUT,
                )
                .await
            {
                let syms = parse_symbols(&val);
                if !syms.is_empty() {
                    return Ok(syms);
                }
            }
        }
        Ok(Vec::new())
    }

    /// Cleanly shuts down any running LSP servers provided by `pack_id` before
    /// the pack is uninstalled or removed, releasing file locks on Windows.
    pub async fn shutdown_for_pack(&self, pack_id: &str, packs: &PackManager) {
        let server_ids: std::collections::HashSet<String> = packs
            .all_lsp_specs(&self.dirs)
            .into_iter()
            .filter(|(pid, _, _)| pid == pack_id)
            .map(|(_, _, spec)| spec.id)
            .collect();
        if server_ids.is_empty() {
            return;
        }

        let clients: Vec<Arc<LspClient>> = {
            let mut map = self.servers.lock().await;
            let doomed: Vec<ServerKey> = map
                .keys()
                .filter(|(_, sid)| server_ids.contains(sid))
                .cloned()
                .collect();
            doomed.into_iter().filter_map(|k| map.remove(&k)).collect()
        };

        // Detach any open documents and diagnostics owned by those server IDs.
        {
            let mut docs = self.open_docs.lock().await;
            for doc in docs.values_mut() {
                doc.server_keys.retain(|(_, sid)| !server_ids.contains(sid));
            }
            docs.retain(|_, doc| !doc.server_keys.is_empty());
        }
        {
            let mut diags = self.diagnostics_by_doc.lock().await;
            for per_server in diags.values_mut() {
                per_server.retain(|sid, _| !server_ids.contains(sid));
            }
            diags.retain(|_, per_server| !per_server.is_empty());
        }

        for client in clients {
            client.shutdown().await;
        }
    }

    /// Cleanly shuts down all running LSP servers (`shutdown` + `exit`) and
    /// terminates any lingering child processes.
    pub async fn shutdown_all(&self) {
        self.open_docs.lock().await.clear();
        self.diagnostics_by_doc.lock().await.clear();
        let clients: Vec<Arc<LspClient>> = {
            let mut map = self.servers.lock().await;
            map.drain().map(|(_, c)| c).collect()
        };
        for client in clients {
            client.shutdown().await;
        }
    }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn uri_round_trip_unix_windows_spaces_and_unicode() {
        // POSIX path
        let unix_uri = path_to_file_uri("/home/alice/project/src/main.rs");
        assert_eq!(unix_uri, "file:///home/alice/project/src/main.rs");
        assert_eq!(
            file_uri_to_path(&unix_uri).as_deref(),
            Some("/home/alice/project/src/main.rs")
        );

        // Windows drive path (forward slash and backslash)
        let win_uri = path_to_file_uri("C:/Users/Alice/src/app.ts");
        assert_eq!(win_uri, "file:///C:/Users/Alice/src/app.ts");
        assert_eq!(
            file_uri_to_path(&win_uri).as_deref(),
            Some("C:/Users/Alice/src/app.ts")
        );

        let win_bs_uri = path_to_file_uri(r"d:\work\My Project\file #1.rs");
        assert_eq!(win_bs_uri, "file:///D:/work/My%20Project/file%20%231.rs");
        assert_eq!(
            file_uri_to_path(&win_bs_uri).as_deref(),
            Some("D:/work/My Project/file #1.rs")
        );

        // Lowercase percent-encoded drive colon (common from VS Code / tsserver)
        assert_eq!(
            file_uri_to_path("file:///c%3A/Users/Bob/index.ts").as_deref(),
            Some("C:/Users/Bob/index.ts")
        );

        // Spaces and Unicode (CJK)
        let unicode_path = "/tmp/中文 目录/测试 #2.py";
        let unicode_uri = path_to_file_uri(unicode_path);
        assert!(unicode_uri.starts_with("file:///tmp/"));
        assert!(!unicode_uri.contains(' '));
        assert!(!unicode_uri.contains('#'));
        assert_eq!(file_uri_to_path(&unicode_uri).as_deref(), Some(unicode_path));

        // Non-file URI rejected cleanly
        assert_eq!(file_uri_to_path("https://example.com/a.rs"), None);
    }

    #[tokio::test]
    async fn content_length_framing_round_trip_and_malformed_headers() {
        let mut wire = Vec::new();
        let msg1 = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "locale": "中文" } });
        let msg2 = json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} });
        write_lsp_message(&mut wire, &msg1).await.unwrap();
        write_lsp_message(&mut wire, &msg2).await.unwrap();

        let mut reader = BufReader::new(Cursor::new(wire));
        assert_eq!(read_lsp_message(&mut reader).await.unwrap(), Some(msg1));
        assert_eq!(read_lsp_message(&mut reader).await.unwrap(), Some(msg2));
        // Clean EOF at boundary returns Ok(None)
        assert_eq!(read_lsp_message(&mut reader).await.unwrap(), None);

        // Additional headers (e.g. Content-Type) and case-insensitive Content-Length work
        let with_extra = b"content-type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: 14\r\n\r\n{\"hello\":\"ok\"}";
        let mut r2 = BufReader::new(Cursor::new(&with_extra[..]));
        assert_eq!(
            read_lsp_message(&mut r2).await.unwrap(),
            Some(json!({ "hello": "ok" }))
        );

        // Missing Content-Length rejected
        let missing_cl = b"Content-Type: text/plain\r\n\r\n{}";
        let mut r3 = BufReader::new(Cursor::new(&missing_cl[..]));
        assert!(read_lsp_message(&mut r3).await.is_err());

        // Malformed header without colon rejected
        let malformed = b"NotAValidHeader\r\n\r\n{}";
        let mut r4 = BufReader::new(Cursor::new(&malformed[..]));
        assert!(read_lsp_message(&mut r4).await.is_err());

        // Oversized Content-Length (> 16 MiB) rejected before allocating
        let huge = format!("Content-Length: {}\r\n\r\n{{}}", MAX_LSP_MESSAGE_BYTES + 1);
        let mut r5 = BufReader::new(Cursor::new(huge.into_bytes()));
        assert!(read_lsp_message(&mut r5).await.is_err());

        // Truncated body rejected
        let truncated = b"Content-Length: 50\r\n\r\n{\"short\":1}";
        let mut r6 = BufReader::new(Cursor::new(&truncated[..]));
        assert!(read_lsp_message(&mut r6).await.is_err());
    }

    #[test]
    fn parse_diagnostics_handles_severities_codes_and_sources() {
        let params = json!({
            "uri": "file:///C:/proj/src/main.ts",
            "diagnostics": [
                {
                    "range": {
                        "start": { "line": 4, "character": 2 },
                        "end": { "line": 4, "character": 10 }
                    },
                    "severity": 1,
                    "code": 2322,
                    "source": "ts",
                    "message": "Type 'string' is not assignable to type 'number'."
                },
                {
                    "range": {
                        "start": { "line": 9, "character": 0 },
                        "end": { "line": 9, "character": 5 }
                    },
                    "severity": 2,
                    "code": "F401",
                    "message": "Unused import"
                },
                {
                    "range": {
                        "start": { "line": 12, "character": 1 },
                        "end": { "line": 12, "character": 3 }
                    },
                    "severity": 4,
                    "message": "Consider simplifying"
                }
            ]
        });

        let ev = parse_diagnostics(&params, Some("Ruff")).unwrap();
        assert_eq!(ev.path, "C:/proj/src/main.ts");
        assert_eq!(ev.diagnostics.len(), 3);
        assert_eq!(ev.diagnostics[0].severity, "error");
        assert_eq!(ev.diagnostics[0].code.as_deref(), Some("2322"));
        assert_eq!(ev.diagnostics[0].source.as_deref(), Some("ts"));
        assert_eq!(ev.diagnostics[0].start_line, 4);
        assert_eq!(ev.diagnostics[0].end_col, 10);

        assert_eq!(ev.diagnostics[1].severity, "warning");
        assert_eq!(ev.diagnostics[1].code.as_deref(), Some("F401"));
        assert_eq!(ev.diagnostics[1].source.as_deref(), Some("Ruff"));

        assert_eq!(ev.diagnostics[2].severity, "hint");

        // Verify camelCase wire JSON matches src/shared/api.ts
        let wire = serde_json::to_value(&ev).unwrap();
        assert_eq!(wire["diagnostics"][0]["startLine"], 4);
        assert_eq!(wire["diagnostics"][0]["startCol"], 2);
        assert_eq!(wire["diagnostics"][0]["endLine"], 4);
        assert_eq!(wire["diagnostics"][0]["endCol"], 10);
    }

    #[test]
    fn parse_hover_handles_markup_marked_string_and_array() {
        // MarkupContent with range
        let markup = json!({
            "contents": { "kind": "markdown", "value": "```rust\nfn main()\n```" },
            "range": {
                "start": { "line": 1, "character": 3 },
                "end": { "line": 1, "character": 7 }
            }
        });
        let h1 = parse_hover(&markup).unwrap();
        assert_eq!(h1.contents, "```rust\nfn main()\n```");
        assert_eq!(h1.start_line, Some(1));
        assert_eq!(h1.start_col, Some(3));
        assert_eq!(h1.end_line, Some(1));
        assert_eq!(h1.end_col, Some(7));

        // Legacy MarkedString array
        let arr = json!({
            "contents": [
                { "language": "ts", "value": "const x: number" },
                "The value of x."
            ]
        });
        let h2 = parse_hover(&arr).unwrap();
        assert_eq!(h2.contents, "```ts\nconst x: number\n```\n\nThe value of x.");
        assert_eq!(h2.start_line, None);

        // Plain string and null
        assert_eq!(
            parse_hover(&json!({ "contents": "plain doc" })).unwrap().contents,
            "plain doc"
        );
        assert!(parse_hover(&Value::Null).is_none());
        assert!(parse_hover(&json!({ "contents": "" })).is_none());
    }

    #[test]
    fn parse_completions_handles_list_array_and_caps_at_80() {
        let list = json!({
            "isIncomplete": false,
            "items": [
                {
                    "label": "println!",
                    "kind": 3,
                    "detail": "macro",
                    "documentation": { "kind": "markdown", "value": "Prints to stdout" },
                    "insertText": "println!()"
                },
                {
                    "label": "foo",
                    "kind": 6,
                    "textEdit": { "newText": "foo_bar" }
                }
            ]
        });
        let items = parse_completions(&list);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].label, "println!");
        assert_eq!(items[0].kind.as_deref(), Some("function"));
        assert_eq!(items[0].documentation.as_deref(), Some("Prints to stdout"));
        assert_eq!(items[0].insert_text.as_deref(), Some("println!()"));
        assert_eq!(items[1].kind.as_deref(), Some("variable"));
        assert_eq!(items[1].insert_text.as_deref(), Some("foo_bar"));

        // Direct array > 80 items gets capped cleanly at 80
        let many: Vec<Value> = (0..120).map(|i| json!({ "label": format!("sym_{i}"), "kind": 2 })).collect();
        let capped = parse_completions(&Value::Array(many));
        assert_eq!(capped.len(), 80);
        assert_eq!(capped[0].kind.as_deref(), Some("method"));
    }

    #[test]
    fn parse_locations_handles_single_array_and_location_link() {
        // Single Location
        let single = json!({
            "uri": "file:///workspace/src/lib.rs",
            "range": {
                "start": { "line": 10, "character": 4 },
                "end": { "line": 10, "character": 12 }
            }
        });
        let l1 = parse_locations(&single);
        assert_eq!(
            l1,
            vec![LspLocation {
                path: "/workspace/src/lib.rs".into(),
                line: 10,
                col: 4,
            }]
        );

        // LocationLink[] preferring targetSelectionRange
        let links = json!([
            {
                "targetUri": "file:///C:/repo/a.ts",
                "targetRange": { "start": { "line": 20, "character": 0 }, "end": { "line": 25, "character": 1 } },
                "targetSelectionRange": { "start": { "line": 21, "character": 6 }, "end": { "line": 21, "character": 12 } }
            },
            {
                "targetUri": "file:///C:/repo/a.ts",
                "targetRange": { "start": { "line": 20, "character": 0 }, "end": { "line": 25, "character": 1 } },
                "targetSelectionRange": { "start": { "line": 21, "character": 6 }, "end": { "line": 21, "character": 12 } }
            }
        ]);
        let l2 = parse_locations(&links);
        assert_eq!(l2.len(), 1); // deduplicated
        assert_eq!(l2[0].path, "C:/repo/a.ts");
        assert_eq!(l2[0].line, 21);
        assert_eq!(l2[0].col, 6);
    }

    #[test]
    fn parse_symbols_flattens_hierarchical_and_symbol_information() {
        let hierarchical = json!([
            {
                "name": "Server",
                "kind": 23,
                "detail": "struct",
                "range": { "start": { "line": 2, "character": 0 }, "end": { "line": 20, "character": 1 } },
                "selectionRange": { "start": { "line": 2, "character": 11 }, "end": { "line": 2, "character": 17 } },
                "children": [
                    {
                        "name": "start",
                        "kind": 6,
                        "range": { "start": { "line": 5, "character": 4 }, "end": { "line": 12, "character": 5 } },
                        "selectionRange": { "start": { "line": 5, "character": 11 }, "end": { "line": 5, "character": 16 } }
                    }
                ]
            }
        ]);
        let s1 = parse_symbols(&hierarchical);
        assert_eq!(s1.len(), 2);
        assert_eq!(s1[0].name, "Server");
        assert_eq!(s1[0].kind, "struct");
        assert_eq!(s1[0].line, 2);
        assert_eq!(s1[0].col, 11);
        assert_eq!(s1[0].detail.as_deref(), Some("struct"));
        assert_eq!(s1[1].name, "start");
        assert_eq!(s1[1].kind, "method");
        assert_eq!(s1[1].line, 5);
        assert_eq!(s1[1].detail.as_deref(), Some("Server"));

        let flat = json!([
            {
                "name": "helper",
                "kind": 12,
                "containerName": "utils",
                "location": {
                    "uri": "file:///a.py",
                    "range": { "start": { "line": 3, "character": 0 }, "end": { "line": 8, "character": 0 } }
                }
            }
        ]);
        let s2 = parse_symbols(&flat);
        assert_eq!(s2.len(), 1);
        assert_eq!(s2[0].name, "helper");
        assert_eq!(s2[0].kind, "function");
        assert_eq!(s2[0].line, 3);
        assert_eq!(s2[0].detail.as_deref(), Some("utils"));
    }

    #[test]
    fn resolve_lsp_binary_checks_override_pack_bin_and_shared_bin() {
        let tmp = std::env::temp_dir().join(format!("byndery-lsp-bin-{}", uuid::Uuid::new_v4()));
        let pack_bin_dir = tmp.join("lang-demo").join("bin");
        let shared_bin_dir = tmp.join("bin");
        let custom_dir = tmp.join("custom");
        std::fs::create_dir_all(&pack_bin_dir).unwrap();
        std::fs::create_dir_all(&shared_bin_dir).unwrap();
        std::fs::create_dir_all(&custom_dir).unwrap();

        let make_exec = |p: &Path| {
            std::fs::write(p, "#!/bin/sh\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        };

        let shared_bin = shared_bin_dir.join("demo-ls");
        make_exec(&shared_bin);
        let empty_overrides = HashMap::new();
        assert_eq!(
            resolve_lsp_binary(&tmp, "lang-demo", "demo-ls", &empty_overrides),
            Some(shared_bin.clone())
        );

        let pack_bin = pack_bin_dir.join("demo-ls");
        make_exec(&pack_bin);
        assert_eq!(
            resolve_lsp_binary(&tmp, "lang-demo", "demo-ls", &empty_overrides),
            Some(pack_bin.clone())
        );

        let override_bin = custom_dir.join("my-demo-ls");
        make_exec(&override_bin);
        let overrides = HashMap::from([(
            "demo-ls".to_string(),
            override_bin.to_string_lossy().into_owned(),
        )]);
        assert_eq!(
            resolve_lsp_binary(&tmp, "lang-demo", "demo-ls", &overrides),
            Some(override_bin)
        );

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn parse_signature_help_and_workspace_edit_cover_changes_and_document_changes() {
        let sig_val = json!({
            "signatures": [
                {
                    "label": "fn connect(host: &str, port: u16) -> Result<()>",
                    "documentation": { "kind": "markdown", "value": "Opens TCP socket." },
                    "parameters": [
                        { "label": [11, 21], "documentation": "Target hostname" },
                        { "label": "port: u16" }
                    ]
                }
            ],
            "activeSignature": 0,
            "activeParameter": 1
        });
        let sh = parse_signature_help(&sig_val).unwrap();
        assert_eq!(sh.active_signature, 0);
        assert_eq!(sh.active_parameter, 1);
        assert_eq!(sh.signatures.len(), 1);
        assert_eq!(sh.signatures[0].documentation.as_deref(), Some("Opens TCP socket."));
        assert_eq!(sh.signatures[0].parameters[0].label, "host: &str");
        assert_eq!(sh.signatures[0].parameters[0].documentation.as_deref(), Some("Target hostname"));
        assert_eq!(sh.signatures[0].parameters[1].label, "port: u16");

        // WorkspaceEdit.changes
        let edit_changes = json!({
            "changes": {
                "file:///C:/repo/src/a.ts": [
                    {
                        "range": { "start": { "line": 2, "character": 6 }, "end": { "line": 2, "character": 9 } },
                        "newText": "bar"
                    }
                ]
            }
        });
        let we1 = parse_workspace_edit(&edit_changes).unwrap();
        assert_eq!(we1.changes.len(), 1);
        assert_eq!(we1.changes[0].path, "C:/repo/src/a.ts");
        assert_eq!(we1.changes[0].edits[0].start_line, 2);
        assert_eq!(we1.changes[0].edits[0].start_col, 6);
        assert_eq!(we1.changes[0].edits[0].end_col, 9);
        assert_eq!(we1.changes[0].edits[0].new_text, "bar");

        // WorkspaceEdit.documentChanges
        let edit_doc_changes = json!({
            "documentChanges": [
                {
                    "textDocument": { "uri": "file:///C:/repo/src/b.rs", "version": 1 },
                    "edits": [
                        {
                            "range": { "start": { "line": 10, "character": 4 }, "end": { "line": 10, "character": 11 } },
                            "newText": "renamed"
                        }
                    ]
                }
            ]
        });
        let we2 = parse_workspace_edit(&edit_doc_changes).unwrap();
        assert_eq!(we2.changes.len(), 1);
        assert_eq!(we2.changes[0].path, "C:/repo/src/b.rs");
        assert_eq!(we2.changes[0].edits[0].new_text, "renamed");
    }

    #[test]
    fn file_uri_to_path_never_panics_on_multibyte_utf8_boundaries() {
        // Multi-byte CJK straddling byte indices 7 and 10 must never panic.
        assert_eq!(file_uri_to_path("中文中文中文中文"), None);
        assert!(file_uri_to_path("file://中文中文中文/a.py").is_some());
        assert!(file_uri_to_path("file://loc中文/x.rs").is_some());
    }

    #[test]
    fn workspace_local_venv_and_node_modules_lsp_discovery() {
        let tmp = std::env::temp_dir().join(format!("byndery-lsp-ws-{}", uuid::Uuid::new_v4()));
        let packs_dir = tmp.join("packs");
        let ws_dir = tmp.join("ws");
        let venv_bin = if cfg!(windows) {
            ws_dir.join(".venv").join("Scripts")
        } else {
            ws_dir.join(".venv").join("bin")
        };
        let nm_bin = ws_dir.join("node_modules").join(".bin");
        std::fs::create_dir_all(&venv_bin).unwrap();
        std::fs::create_dir_all(&nm_bin).unwrap();

        let py_srv = if cfg!(windows) {
            venv_bin.join("fake-pyright-ls.exe")
        } else {
            venv_bin.join("fake-pyright-ls")
        };
        let ts_srv = if cfg!(windows) {
            nm_bin.join("fake-ts-ls.cmd")
        } else {
            nm_bin.join("fake-ts-ls")
        };
        std::fs::write(&py_srv, b"").unwrap();
        std::fs::write(&ts_srv, b"").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&py_srv, std::fs::Permissions::from_mode(0o755));
            let _ = std::fs::set_permissions(&ts_srv, std::fs::Permissions::from_mode(0o755));
        }

        let ws_str = normalize_path(&ws_dir);
        let empty = HashMap::new();
        assert_eq!(
            resolve_lsp_binary_for_root(&packs_dir, "lang-python", "fake-pyright-ls", &empty, Some(&ws_str)),
            Some(py_srv)
        );
        assert_eq!(
            resolve_lsp_binary_for_root(&packs_dir, "lang-typescript", "fake-ts-ls", &empty, Some(&ws_str)),
            Some(ts_srv)
        );
        assert!(builtin_lsp_specs().iter().any(|(_, s)| s.id == "pylsp"));
        assert!(builtin_lsp_specs().iter().any(|(_, s)| s.id == "basedpyright"));
        assert!(builtin_lsp_specs().iter().any(|(_, s)| s.id == "ruff"));
        assert!(builtin_lsp_specs().iter().any(|(_, s)| s.id == "typescript-language-server"));
        assert!(builtin_lsp_specs().iter().any(|(_, s)| s.id == "rust-analyzer"));

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn merge_lsp_specs_prioritizes_primary_python_lsps_ahead_of_ruff_and_parses_capabilities() {
        let pack_specs = vec![
            (
                "lang-python".to_string(),
                PackLspSpec {
                    id: "pyright".into(),
                    name: "Pyright".into(),
                    command: "pyright-langserver".into(),
                    args: vec!["--stdio".into()],
                    language_ids: vec!["python".into()],
                    extensions: vec![],
                    root_markers: vec![],
                    install_command: None,
                    homepage: None,
                },
            ),
            (
                "lang-python".to_string(),
                PackLspSpec {
                    id: "ruff".into(),
                    name: "Ruff".into(),
                    command: "ruff".into(),
                    args: vec!["server".into()],
                    language_ids: vec!["python".into()],
                    extensions: vec![],
                    root_markers: vec![],
                    install_command: None,
                    homepage: None,
                },
            ),
        ];

        let merged = merge_lsp_specs(pack_specs, builtin_lsp_specs());
        let pylsp_pos = merged.iter().position(|(_, s)| s.id == "pylsp").unwrap();
        let ruff_pos = merged.iter().position(|(_, s)| s.id == "ruff").unwrap();
        assert!(
            pylsp_pos < ruff_pos,
            "pylsp ({pylsp_pos}) must precede ruff ({ruff_pos}) so hover/def hit pylsp first"
        );

        // Ruff-like capabilities (no hover/definition/completion)
        let ruff_caps = parse_server_capabilities(&json!({
            "capabilities": {
                "codeActionProvider": true,
                "diagnosticProvider": { "identifier": "Ruff" }
            }
        }));
        assert!(!ruff_caps.hover);
        assert!(!ruff_caps.definition);
        assert!(!ruff_caps.completion);

        // pylsp-like capabilities
        let pylsp_caps = parse_server_capabilities(&json!({
            "capabilities": {
                "hoverProvider": true,
                "definitionProvider": true,
                "completionProvider": { "triggerCharacters": ["."] },
                "referencesProvider": true,
                "signatureHelpProvider": { "triggerCharacters": ["(", ","] },
                "renameProvider": true,
                "documentSymbolProvider": true
            }
        }));
        assert!(pylsp_caps.hover);
        assert!(pylsp_caps.definition);
        assert!(pylsp_caps.completion);
        assert!(pylsp_caps.references);
        assert!(pylsp_caps.signature_help);
        assert!(pylsp_caps.rename);
        assert!(pylsp_caps.document_symbol);

        // Dedup config disables noisy linters while keeping Jedi intelligence enabled
        let cfg = pylsp_ruff_dedup_settings();
        assert_eq!(cfg["pylsp"]["plugins"]["pycodestyle"]["enabled"], json!(false));
        assert_eq!(cfg["pylsp"]["plugins"]["pyflakes"]["enabled"], json!(false));
        assert_eq!(cfg["pylsp"]["plugins"]["jedi_hover"]["enabled"], json!(true));
    }
}
