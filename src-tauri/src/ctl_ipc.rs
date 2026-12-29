//! Shared integration hub state, UI bridge actions, deep-link parser, and
//! cross-platform local control IPC server (Unix domain socket / Windows named pipe).
//!
//! All three integration servers (`claude_ide`, `mcp_server`, `ctl_ipc`) share
//! `Arc<IntegrationHub>` and communicate with the GUI solely via `UiAction`
//! messages over an unbounded channel so every server stays decoupled from Tauri
//! and fully unit-testable in pure Rust.

use crate::editors::DetectedIde;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

// ---------------------------------------------------------------------------
// Shared DTOs matching `src/shared/api.ts` 1:1 (camelCase)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationStatus {
    pub claude_bridge_port: Option<u16>,
    pub claude_clients: usize,
    pub mcp_server_port: Option<u16>,
    pub mcp_token: Option<String>,
    pub ctl_socket: Option<String>,
    pub detected_ides: Vec<DetectedIde>,
    pub explorer_menu: bool,
    pub explorer_file_menu: bool,
    pub explorer_scope: String,
    pub app_paths: bool,
    pub cli_on_path: bool,
    pub tools_on_path: bool,
    pub git_bash_for_apps: bool,
    pub git_bash_path: Option<String>,
    pub bash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSnippet {
    pub agent: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_path: Option<String>,
    pub snippet: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDiffRequest {
    pub tab_name: String,
    pub old_file_path: String,
    pub new_file_path: String,
    pub new_file_contents: String,
    /// `"claude" | "mcp" | "cli"`
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOpenFileRequest {
    pub file_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub col: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<bool>,
    /// `"default" | "markdown" | "source" | "visual" | "split"`
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentNotifyEvent {
    pub title: String,
    pub body: String,
    /// `"info" | "attention" | "error"`
    pub level: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionSnapshot {
    pub text: String,
    pub file_path: String,
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub is_empty: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenEditorInfo {
    pub path: String,
    pub label: String,
    pub is_active: bool,
    pub is_dirty: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language_id: Option<String>,
}

// ---------------------------------------------------------------------------
// UI Bridge & Shared Integration Hub
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum UiAction {
    OpenFile(AgentOpenFileRequest),
    OpenDiff(AgentDiffRequest),
    CloseDiff {
        #[serde(rename = "tabName")]
        tab_name: Option<String>,
    },
    SetLayout {
        layout: String,
    },
    Notify(AgentNotifyEvent),
    Focus {
        workspace: Option<String>,
    },
    NewWindow {
        #[serde(rename = "profileId")]
        profile_id: Option<String>,
        cwd: Option<String>,
        layout: Option<String>,
        #[serde(rename = "openFile")]
        open_file: Option<String>,
        line: Option<u32>,
        col: Option<u32>,
        #[serde(rename = "diffLeft")]
        diff_left: Option<String>,
        #[serde(rename = "diffRight")]
        diff_right: Option<String>,
        #[serde(rename = "waitId")]
        wait_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "camelCase")]
pub enum DiffResolution {
    Accept {
        #[serde(rename = "finalContents")]
        final_contents: String,
    },
    Reject,
    Closed,
}

/// Callback invoked by MCP `byndery_get_terminal_context(last_commands, max_chars)`.
pub type TerminalContextProvider = Arc<dyn Fn(usize, usize) -> String + Send + Sync>;

#[derive(Default)]
pub struct SharedUiState {
    pub workspace_folders: Vec<String>,
    pub selection: Option<SelectionSnapshot>,
    pub latest_non_empty_selection: Option<SelectionSnapshot>,
    pub open_editors: Vec<OpenEditorInfo>,
    pub pending_diffs: HashMap<String, (u64, oneshot::Sender<DiffResolution>)>,
    pub pending_waits: HashMap<String, oneshot::Sender<()>>,
}

/// Shared runtime hub connecting `claude_ide`, `mcp_server`, `ctl_ipc`, and the GUI.
pub struct IntegrationHub {
    state: RwLock<SharedUiState>,
    ui_tx: mpsc::UnboundedSender<UiAction>,
    terminal_context: RwLock<Option<TerminalContextProvider>>,
    claude_respect_focus: AtomicBool,
    next_diff_token: AtomicU64,
}

impl IntegrationHub {
    #[allow(dead_code)]
    pub fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<UiAction>) {
        Self::with_workspace(None)
    }

    pub fn with_workspace(
        workspace: Option<String>,
    ) -> (Arc<Self>, mpsc::UnboundedReceiver<UiAction>) {
        let (ui_tx, ui_rx) = mpsc::unbounded_channel();
        let mut initial = SharedUiState::default();
        if let Some(ws) = workspace.filter(|w| !w.trim().is_empty()) {
            initial.workspace_folders.push(ws);
        }
        let hub = Arc::new(Self {
            state: RwLock::new(initial),
            ui_tx,
            terminal_context: RwLock::new(None),
            claude_respect_focus: AtomicBool::new(false),
            next_diff_token: AtomicU64::new(1),
        });
        (hub, ui_rx)
    }

    pub fn emit(&self, action: UiAction) {
        let _ = self.ui_tx.send(action);
    }

    pub fn set_terminal_context_provider(&self, provider: TerminalContextProvider) {
        if let Ok(mut guard) = self.terminal_context.write() {
            *guard = Some(provider);
        }
    }

    pub fn get_terminal_context(&self, last_commands: usize, max_chars: usize) -> String {
        let provider = self
            .terminal_context
            .read()
            .ok()
            .and_then(|g| g.clone());
        match provider {
            Some(cb) => cb(last_commands, max_chars),
            None => String::new(),
        }
    }

    pub fn set_claude_respect_focus(&self, respect: bool) {
        self.claude_respect_focus.store(respect, Ordering::Relaxed);
    }

    pub fn claude_respect_focus(&self) -> bool {
        self.claude_respect_focus.load(Ordering::Relaxed)
    }

    pub fn set_workspaces(&self, folders: Vec<String>) {
        if let Ok(mut st) = self.state.write() {
            st.workspace_folders = folders
                .into_iter()
                .filter(|f| !f.trim().is_empty())
                .collect();
        }
    }

    pub fn workspace_folders(&self) -> Vec<String> {
        self.state
            .read()
            .map(|st| st.workspace_folders.clone())
            .unwrap_or_default()
    }

    pub fn primary_workspace(&self) -> Option<String> {
        self.state
            .read()
            .ok()
            .and_then(|st| st.workspace_folders.first().cloned())
    }

    pub fn update_selection(&self, sel: Option<SelectionSnapshot>) {
        if let Ok(mut st) = self.state.write() {
            if let Some(ref s) = sel {
                if !s.is_empty && !s.text.is_empty() {
                    st.latest_non_empty_selection = Some(s.clone());
                }
            }
            st.selection = sel;
        }
    }

    pub fn current_selection(&self) -> Option<SelectionSnapshot> {
        self.state.read().ok().and_then(|st| st.selection.clone())
    }

    pub fn latest_selection(&self) -> Option<SelectionSnapshot> {
        self.state
            .read()
            .ok()
            .and_then(|st| st.latest_non_empty_selection.clone().or_else(|| st.selection.clone()))
    }

    pub fn update_open_editors(&self, editors: Vec<OpenEditorInfo>) {
        if let Ok(mut st) = self.state.write() {
            st.open_editors = editors;
        }
    }

    pub fn open_editors(&self) -> Vec<OpenEditorInfo> {
        self.state
            .read()
            .map(|st| st.open_editors.clone())
            .unwrap_or_default()
    }

    pub fn active_editor(&self) -> Option<OpenEditorInfo> {
        self.state
            .read()
            .ok()
            .and_then(|st| st.open_editors.iter().find(|e| e.is_active).cloned())
    }

    /// Returns `(found_in_open_editors, is_dirty)`.
    pub fn is_document_dirty(&self, file_path: &str) -> (bool, bool) {
        let target = normalize_compare_path(file_path);
        let Ok(st) = self.state.read() else {
            return (false, false);
        };
        for ed in &st.open_editors {
            if normalize_compare_path(&ed.path) == target {
                return (true, ed.is_dirty);
            }
        }
        (false, false)
    }

    /// Registers a pending diff RPC keyed by `tab_name` and returns `(token, receiver)`.
    /// Any previously parked diff under the same `tab_name` is resolved as `Closed` first.
    pub fn register_diff(&self, tab_name: String) -> (u64, oneshot::Receiver<DiffResolution>) {
        let token = self.next_diff_token.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        if let Ok(mut st) = self.state.write() {
            if let Some((_, prev)) = st.pending_diffs.insert(tab_name, (token, tx)) {
                let _ = prev.send(DiffResolution::Closed);
            }
        }
        (token, rx)
    }

    /// Resolves a pending diff by string decision (`"accept" | "reject" | "closed"`).
    pub fn resolve_diff(
        &self,
        tab_name: &str,
        decision: &str,
        final_contents: Option<String>,
    ) -> bool {
        let resolution = match decision.trim().to_ascii_lowercase().as_str() {
            "accept" | "accepted" | "save" | "saved" => DiffResolution::Accept {
                final_contents: final_contents.unwrap_or_default(),
            },
            "reject" | "rejected" => DiffResolution::Reject,
            _ => DiffResolution::Closed,
        };
        self.resolve_diff_typed(tab_name, resolution)
    }

    pub fn resolve_diff_typed(&self, tab_name: &str, resolution: DiffResolution) -> bool {
        let tx = self
            .state
            .write()
            .ok()
            .and_then(|mut st| st.pending_diffs.remove(tab_name).map(|(_, tx)| tx));
        if let Some(tx) = tx {
            let _ = tx.send(resolution);
            true
        } else {
            false
        }
    }

    /// Resolves a pending diff ONLY if the stored token still matches `token`.
    /// Prevents a superseded or timed-out `openDiff` task from clobbering a newer
    /// diff that reused the same `tab_name`.
    pub fn resolve_diff_if_token(
        &self,
        tab_name: &str,
        token: u64,
        resolution: DiffResolution,
    ) -> bool {
        let tx = self.state.write().ok().and_then(|mut st| {
            let matches = st
                .pending_diffs
                .get(tab_name)
                .map(|(stored, _)| *stored == token)
                .unwrap_or(false);
            if matches {
                st.pending_diffs.remove(tab_name).map(|(_, tx)| tx)
            } else {
                None
            }
        });
        if let Some(tx) = tx {
            let _ = tx.send(resolution);
            true
        } else {
            false
        }
    }

    /// Resolves all parked diffs as `Closed` and emits `UiAction::CloseDiff { tab_name: None }`.
    pub fn close_all_diffs(&self) -> usize {
        let drained: Vec<oneshot::Sender<DiffResolution>> = self
            .state
            .write()
            .map(|mut st| st.pending_diffs.drain().map(|(_, (_, tx))| tx).collect())
            .unwrap_or_default();
        let count = drained.len();
        for tx in drained {
            let _ = tx.send(DiffResolution::Closed);
        }
        self.emit(UiAction::CloseDiff { tab_name: None });
        count
    }

    /// Parks a wait handle for `byndery-cli --wait`, returning `(wait_id, receiver)`.
    pub fn register_wait(&self) -> (String, oneshot::Receiver<()>) {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        if let Ok(mut st) = self.state.write() {
            st.pending_waits.insert(id.clone(), tx);
        }
        (id, rx)
    }

    /// Removes a parked wait without waking it (used when a CLI client disconnects early).
    pub fn remove_wait(&self, wait_id: &str) {
        if let Ok(mut st) = self.state.write() {
            st.pending_waits.remove(wait_id);
        }
    }

    /// Completes a parked `--wait` handle so the waiting CLI exits with code 0.
    pub fn complete_wait(&self, wait_id: &str) -> bool {
        let tx = self
            .state
            .write()
            .ok()
            .and_then(|mut st| st.pending_waits.remove(wait_id));
        if let Some(tx) = tx {
            let _ = tx.send(());
            true
        } else {
            false
        }
    }

    /// Unblocks all pending diffs and waits during application shutdown.
    pub fn cancel_all_pending(&self) {
        if let Ok(mut st) = self.state.write() {
            for (_, (_, tx)) in st.pending_diffs.drain() {
                let _ = tx.send(DiffResolution::Closed);
            }
            for (_, tx) in st.pending_waits.drain() {
                let _ = tx.send(());
            }
        }
    }
}

fn normalize_compare_path(p: &str) -> String {
    let s = p.replace('\\', "/");
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

/// Converts a local filesystem path into a RFC 8089 `file://` URI.
pub fn file_path_to_uri(path: &str) -> String {
    if path.starts_with("file://") {
        return path.to_string();
    }
    if let Ok(u) = url::Url::from_file_path(path) {
        return u.to_string();
    }
    let normalized = path.replace('\\', "/");
    if normalized.starts_with('/') {
        format!("file://{normalized}")
    } else {
        format!("file:///{normalized}")
    }
}

#[allow(dead_code)]
pub fn is_valid_layout(layout: &str) -> bool {
    matches!(layout, "workspace" | "terminal" | "reader")
}

/// Normalizes a layout mode, gracefully migrating legacy `"companion"` to `"workspace"`.
pub fn normalize_layout(layout: &str) -> Option<&'static str> {
    match layout {
        "workspace" | "companion" => Some("workspace"),
        "terminal" => Some("terminal"),
        "reader" => Some("reader"),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Control IPC Protocol (`CtlRequest` / `CtlResponse`), Deep Links, File Locations
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum CtlRequest {
    Open {
        path: String,
        #[serde(default)]
        line: Option<u32>,
        #[serde(default)]
        col: Option<u32>,
        #[serde(default)]
        layout: Option<String>,
        #[serde(default)]
        profile: Option<String>,
        #[serde(default, rename = "newWindow")]
        new_window: bool,
        #[serde(default)]
        wait: bool,
        #[serde(default)]
        cwd: Option<String>,
    },
    Diff {
        left: String,
        right: String,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        wait: bool,
    },
    Focus {
        #[serde(default)]
        workspace: Option<String>,
    },
    DeepLink {
        url: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CtlResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed: Option<bool>,
}

impl CtlResponse {
    pub fn ok() -> Self {
        Self {
            ok: true,
            error: None,
            wait_id: None,
            closed: None,
        }
    }

    pub fn ok_wait(wait_id: String) -> Self {
        Self {
            ok: true,
            error: None,
            wait_id: Some(wait_id),
            closed: None,
        }
    }

    pub fn closed() -> Self {
        Self {
            ok: true,
            error: None,
            wait_id: None,
            closed: Some(true),
        }
    }

    pub fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: Some(msg.into()),
            wait_id: None,
            closed: None,
        }
    }
}

/// Parses `path[:line[:col]]`, preserving Windows drive prefixes like `C:\foo\bar.ts:12:5`.
pub fn parse_file_location(input: &str) -> (String, Option<u32>, Option<u32>) {
    if let Some((rest1, n1)) = peel_trailing_u32(input) {
        if let Some((rest2, n2)) = peel_trailing_u32(rest1) {
            return (rest2.to_string(), Some(n2), Some(n1));
        }
        return (rest1.to_string(), Some(n1), None);
    }
    (input.to_string(), None, None)
}

fn peel_trailing_u32(s: &str) -> Option<(&str, u32)> {
    let idx = s.rfind(':')?;
    // Never split on a leading colon or a Windows drive letter (`C:`).
    if idx == 0 || (idx == 1 && s.as_bytes()[0].is_ascii_alphabetic()) {
        return None;
    }
    let tail = &s[idx + 1..];
    if tail.is_empty() || !tail.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let val = tail.parse::<u32>().ok()?;
    Some((&s[..idx], val))
}

fn contains_control_chars(s: &str) -> bool {
    s.chars().any(|c| c.is_control())
}

/// Strictly parses `byndery://` deep links, allowlisting ONLY:
/// - `byndery://open?path=...&line=...&col=...&workspace=...&layout=...&profile=...&newWindow=...`
/// - `byndery://diff?left=...&right=...&title=...`
/// - `byndery://focus?workspace=...`
///
/// Rejects unknown routes, non-`byndery` schemes, control characters, and invalid layouts.
pub fn parse_deep_link(raw: &str) -> Result<CtlRequest, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|e| format!("Invalid deep-link URL: {e}"))?;
    if !parsed.scheme().eq_ignore_ascii_case("byndery") {
        return Err(format!(
            "Unsupported URI scheme '{}'; expected 'byndery://'",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return Err("Deep-link URL must not include credentials or a port.".to_string());
    }
    let route = parsed
        .host_str()
        .ok_or_else(|| "Deep-link URL is missing an action host (open, diff, or focus).".to_string())?
        .to_ascii_lowercase();
    if parsed.path() != "" && parsed.path() != "/" {
        return Err(format!("Unexpected path '{}' in deep-link URL.", parsed.path()));
    }

    let params: HashMap<String, String> = parsed
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();

    for (k, v) in &params {
        if contains_control_chars(k) || contains_control_chars(v) {
            return Err("Deep-link URL contains disallowed control characters.".to_string());
        }
    }

    match route.as_str() {
        "open" => {
            let path = params
                .get("path")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "byndery://open requires a non-empty 'path' parameter.".to_string())?
                .to_string();
            let line = match params.get("line").filter(|s| !s.is_empty()) {
                Some(v) => Some(
                    v.parse::<u32>()
                        .map_err(|_| format!("Invalid 'line' parameter '{v}'."))?,
                ),
                None => None,
            };
            let col = match params
                .get("col")
                .or_else(|| params.get("column"))
                .filter(|s| !s.is_empty())
            {
                Some(v) => Some(
                    v.parse::<u32>()
                        .map_err(|_| format!("Invalid 'col' parameter '{v}'."))?,
                ),
                None => None,
            };
            let layout = match params.get("layout").filter(|s| !s.is_empty()) {
                Some(v) => match normalize_layout(v) {
                    Some(norm) => Some(norm.to_string()),
                    None => {
                        return Err(format!(
                            "Invalid layout '{v}'; expected workspace, terminal, or reader."
                        ));
                    }
                },
                None => None,
            };
            let profile = params
                .get("profile")
                .filter(|s| !s.is_empty())
                .cloned();
            if let Some(ref p) = profile {
                if !p
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
                {
                    return Err(format!("Invalid profile identifier '{p}'."));
                }
            }
            let cwd = params
                .get("workspace")
                .or_else(|| params.get("cwd"))
                .filter(|s| !s.is_empty())
                .cloned();
            let new_window = params
                .get("newWindow")
                .or_else(|| params.get("new_window"))
                .map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
                .unwrap_or(false);

            Ok(CtlRequest::Open {
                path,
                line,
                col,
                layout,
                profile,
                new_window,
                wait: false,
                cwd,
            })
        }
        "diff" => {
            let left = params
                .get("left")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "byndery://diff requires a non-empty 'left' parameter.".to_string())?
                .to_string();
            let right = params
                .get("right")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    "byndery://diff requires a non-empty 'right' parameter.".to_string()
                })?
                .to_string();
            let title = params.get("title").filter(|s| !s.is_empty()).cloned();
            Ok(CtlRequest::Diff {
                left,
                right,
                title,
                wait: false,
            })
        }
        "focus" => {
            let workspace = params.get("workspace").filter(|s| !s.is_empty()).cloned();
            Ok(CtlRequest::Focus { workspace })
        }
        other => Err(format!(
            "Unsupported byndery:// action '{other}'; only open, diff, and focus are allowed."
        )),
    }
}

// ---------------------------------------------------------------------------
// Default Endpoint Paths
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn current_uid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: `geteuid` is an infallible, thread-safe POSIX syscall wrapper.
    unsafe { geteuid() }
}

#[allow(dead_code)]
fn pipe_user_segment(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "user".to_string();
    }
    if trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return trimmed.to_string();
    }
    let prefix: String = trimmed
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(16)
        .collect();
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in trimmed.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    if prefix.is_empty() {
        format!("u-{hash:016x}")
    } else {
        format!("{prefix}-{hash:016x}")
    }
}

#[allow(dead_code)]
fn sanitized_user() -> String {
    #[cfg(windows)]
    let raw = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .or_else(|_| std::env::var("LOGNAME"))
        .unwrap_or_default();
    #[cfg(not(windows))]
    let raw = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .or_else(|_| std::env::var("LOGNAME"))
        .unwrap_or_default();
    pipe_user_segment(&raw)
}

#[allow(dead_code)]
pub fn default_unix_socket_path() -> PathBuf {
    if let Ok(explicit) = std::env::var("BYNDERY_CTL_SOCKET") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("byndery").join("ctl.sock");
        }
    }
    #[cfg(unix)]
    {
        PathBuf::from(format!("/tmp/byndery-{}/ctl.sock", current_uid()))
    }
    #[cfg(not(unix))]
    {
        PathBuf::from(format!("/tmp/byndery-{}/ctl.sock", sanitized_user()))
    }
}

#[allow(dead_code)]
pub fn default_windows_pipe_name() -> String {
    if let Ok(explicit) = std::env::var("BYNDERY_CTL_PIPE") {
        if !explicit.trim().is_empty() {
            return explicit;
        }
    }
    format!(r"\\.\pipe\byndery-ctl-{}", sanitized_user())
}

#[allow(dead_code)]
pub fn default_ctl_endpoint() -> String {
    #[cfg(windows)]
    {
        default_windows_pipe_name()
    }
    #[cfg(not(windows))]
    {
        default_unix_socket_path().to_string_lossy().into_owned()
    }
}

// ---------------------------------------------------------------------------
// Cross-Platform Control IPC Server
// ---------------------------------------------------------------------------

pub struct CtlServer {
    endpoint: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
    #[cfg(unix)]
    socket_path: PathBuf,
}

impl CtlServer {
    /// Starts the local control IPC server on Unix domain socket or Windows named pipe.
    ///
    /// Pass `Some(path)` to override the endpoint (e.g. `default_unix_socket_path()` or an
    /// isolated test socket).
    pub async fn start(
        hub: Arc<IntegrationHub>,
        socket_path: Option<PathBuf>,
    ) -> Result<Self, String> {
        #[cfg(unix)]
        {
            Self::start_unix(hub, socket_path.unwrap_or_else(default_unix_socket_path)).await
        }
        #[cfg(windows)]
        {
            let pipe = socket_path
                .map(|p| p.to_string_lossy().into_owned())
                .filter(|s| s.starts_with(r"\\.\pipe\"))
                .unwrap_or_else(default_windows_pipe_name);
            Self::start_windows(hub, pipe).await
        }
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&self.socket_path);
        }
    }

    #[cfg(unix)]
    async fn start_unix(hub: Arc<IntegrationHub>, socket_path: PathBuf) -> Result<Self, String> {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

        if let Some(parent) = socket_path.parent() {
            let is_shared_tmp = parent == Path::new("/tmp")
                || parent == Path::new("/var/tmp")
                || parent == std::env::temp_dir();

            if !parent.exists() {
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(parent)
                    .map_err(|e| {
                        format!("Failed to create socket dir '{}': {e}", parent.display())
                    })?;
            }

            if !is_shared_tmp {
                let meta = std::fs::symlink_metadata(parent).map_err(|e| {
                    format!("Failed to inspect socket dir '{}': {e}", parent.display())
                })?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(format!(
                        "Refusing to use non-directory or symlink socket dir '{}'.",
                        parent.display()
                    ));
                }
                if meta.uid() != current_uid() {
                    return Err(format!(
                        "Refusing to use socket dir '{}' owned by another user.",
                        parent.display()
                    ));
                }
                if meta.permissions().mode() & 0o077 != 0 {
                    std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
                        .map_err(|e| {
                            format!(
                                "Failed to set 0700 permissions on socket dir '{}': {e}",
                                parent.display()
                            )
                        })?;
                }
            }
        }

        if let Ok(meta) = std::fs::symlink_metadata(&socket_path) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to overwrite symlink at control socket path '{}'.",
                    socket_path.display()
                ));
            }
            // Check whether another instance is actively listening on this socket.
            if tokio::net::UnixStream::connect(&socket_path).await.is_ok() {
                return Err(format!(
                    "Control socket '{}' is already active in another instance.",
                    socket_path.display()
                ));
            }
            let _ = std::fs::remove_file(&socket_path);
        }

        let listener = tokio::net::UnixListener::bind(&socket_path)
            .map_err(|e| format!("Failed to bind Unix socket '{}': {e}", socket_path.display()))?;
        std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600)).map_err(
            |e| {
                let _ = std::fs::remove_file(&socket_path);
                format!(
                    "Failed to set 0600 permissions on '{}': {e}",
                    socket_path.display()
                )
            },
        )?;

        let endpoint = socket_path.to_string_lossy().into_owned();
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel();
        let cleanup_path = socket_path.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _addr)) => {
                                let hub = hub.clone();
                                tokio::spawn(async move {
                                    handle_connection(stream, hub).await;
                                });
                            }
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(25)).await;
                                continue;
                            }
                        }
                    }
                }
            }
            let _ = std::fs::remove_file(&cleanup_path);
        });

        Ok(Self {
            endpoint,
            shutdown_tx: Some(shutdown_tx),
            socket_path,
        })
    }

    #[cfg(windows)]
    fn create_windows_ctl_pipe(
        pipe_name: &str,
        first: bool,
    ) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
        use std::ffi::c_void;
        use std::mem::size_of;
        use tokio::net::windows::named_pipe::ServerOptions;

        #[repr(C)]
        struct SecurityAttributes {
            n_length: u32,
            lp_security_descriptor: *mut c_void,
            b_inherit_handle: i32,
        }

        let mut opts = ServerOptions::new();
        opts.first_pipe_instance(first).reject_remote_clients(true);

        if let Some(sid) = crate::elevated_pty::current_user_sid_string() {
            let sddl = format!("D:P(A;;GA;;;{sid})");
            if let Some(sd) = crate::elevated_pty::WinSecurityDescriptor::from_sddl(&sddl) {
                let mut sa = SecurityAttributes {
                    n_length: size_of::<SecurityAttributes>() as u32,
                    lp_security_descriptor: sd.as_ptr(),
                    b_inherit_handle: 0,
                };
                // SAFETY: `sa` points to a valid security descriptor owned by `sd` for the duration of the call.
                return unsafe {
                    opts.create_with_security_attributes_raw(
                        pipe_name,
                        &mut sa as *mut SecurityAttributes as *mut c_void,
                    )
                };
            }
        }
        opts.create(pipe_name)
    }

    #[cfg(windows)]
    async fn start_windows(hub: Arc<IntegrationHub>, pipe_name: String) -> Result<Self, String> {
        let mut last_err = None;
        let mut server_opt = None;
        for attempt in 0..4 {
            match Self::create_windows_ctl_pipe(&pipe_name, true) {
                Ok(s) => {
                    server_opt = Some(s);
                    break;
                }
                Err(e) => {
                    last_err = Some(e);
                    if attempt < 3 {
                        tokio::time::sleep(Duration::from_millis(120 * (attempt + 1) as u64)).await;
                    }
                }
            }
        }
        let mut server = match server_opt {
            Some(s) => s,
            None => Self::create_windows_ctl_pipe(&pipe_name, false).map_err(|e| {
                let first_msg = last_err
                    .map(|le| le.to_string())
                    .unwrap_or_else(|| e.to_string());
                format!("Failed to create named pipe '{pipe_name}': {first_msg}")
            })?,
        };

        let endpoint = pipe_name.clone();
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    connected = server.connect() => {
                        if connected.is_err() {
                            tokio::time::sleep(Duration::from_millis(25)).await;
                            if let Ok(next) = Self::create_windows_ctl_pipe(&pipe_name, false) {
                                server = next;
                            }
                            continue;
                        }
                        let conn = server;
                        // Create the next listening pipe instance BEFORE spawning the handler
                        // so concurrent CLI invocations never hit a gap with zero servers.
                        let next_server = Self::create_windows_ctl_pipe(&pipe_name, false);
                        let hub_clone = hub.clone();
                        tokio::spawn(async move {
                            handle_connection(conn, hub_clone).await;
                        });
                        server = match next_server {
                            Ok(next) => next,
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(25)).await;
                                match Self::create_windows_ctl_pipe(&pipe_name, false) {
                                    Ok(next) => next,
                                    Err(_) => break,
                                }
                            }
                        };
                    }
                }
            }
        });

        Ok(Self {
            endpoint,
            shutdown_tx: Some(shutdown_tx),
        })
    }
}

impl Drop for CtlServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

const MAX_CTL_LINE_BYTES: usize = 256 * 1024;
const CTL_READ_TIMEOUT: Duration = Duration::from_secs(10);

async fn read_bounded_line<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
) -> Result<Option<String>, String> {
    let mut raw = Vec::new();
    loop {
        let buf = reader
            .fill_buf()
            .await
            .map_err(|e| format!("Read error: {e}"))?;
        if buf.is_empty() {
            if raw.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(nl) = buf.iter().position(|&b| b == b'\n') {
            if raw.len() + nl + 1 > max_bytes {
                return Err("Control request exceeded maximum line length.".into());
            }
            raw.extend_from_slice(&buf[..=nl]);
            reader.consume(nl + 1);
            break;
        }
        let take = buf.len();
        if raw.len() + take > max_bytes {
            return Err("Control request exceeded maximum line length.".into());
        }
        raw.extend_from_slice(buf);
        reader.consume(take);
    }
    let text = String::from_utf8(raw).map_err(|_| "Control request is not valid UTF-8.".to_string())?;
    Ok(Some(text))
}

async fn handle_connection<S>(stream: S, hub: Arc<IntegrationHub>)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);

    let line = match tokio::time::timeout(
        CTL_READ_TIMEOUT,
        read_bounded_line(&mut reader, MAX_CTL_LINE_BYTES),
    )
    .await
    {
        Ok(Ok(Some(l))) => l,
        Ok(Ok(None)) => return,
        Ok(Err(msg)) => {
            let _ = write_json_line(&mut write_half, &CtlResponse::err(msg)).await;
            return;
        }
        Err(_) => {
            let _ = write_json_line(&mut write_half, &CtlResponse::err("Control request timed out.")).await;
            return;
        }
    };

    let req: CtlRequest = match serde_json::from_str(line.trim()) {
        Ok(r) => r,
        Err(e) => {
            let _ = write_json_line(&mut write_half, &CtlResponse::err(format!("Invalid JSON: {e}"))).await;
            return;
        }
    };

    dispatch_request(req, &hub, &mut reader, &mut write_half).await;
}

enum WaitHandle {
    None,
    WaitOnly {
        wait_id: String,
        wait_rx: oneshot::Receiver<()>,
    },
    DiffWait {
        wait_id: String,
        tab_name: String,
        diff_token: u64,
        wait_rx: oneshot::Receiver<()>,
        diff_rx: oneshot::Receiver<DiffResolution>,
    },
}

const MAX_DIFF_FILE_BYTES: u64 = 8 * 1024 * 1024;

pub fn read_regular_file_bounded(path: &str) -> String {
    use std::io::Read;
    let Ok(meta) = std::fs::metadata(path) else {
        return String::new();
    };
    if !meta.is_file() {
        return String::new();
    }
    let Ok(file) = std::fs::File::open(path) else {
        return String::new();
    };
    let mut buf = Vec::new();
    if file.take(MAX_DIFF_FILE_BYTES).read_to_end(&mut buf).is_err() {
        return String::new();
    }
    let slice = buf.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&buf);
    String::from_utf8_lossy(slice).into_owned()
}

async fn dispatch_request<R, W>(
    req: CtlRequest,
    hub: &Arc<IntegrationHub>,
    reader: &mut BufReader<R>,
    writer: &mut W,
) where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let resolved = match req {
        CtlRequest::DeepLink { url } => match parse_deep_link(&url) {
            Ok(inner) => inner,
            Err(e) => {
                let _ = write_json_line(writer, &CtlResponse::err(e)).await;
                return;
            }
        },
        other => other,
    };

    let wait_handle = match resolved {
        CtlRequest::Open {
            path,
            line,
            col,
            layout,
            profile,
            new_window,
            wait,
            cwd,
        } => {
            let layout = match layout {
                Some(l) => match normalize_layout(&l) {
                    Some(norm) => Some(norm.to_string()),
                    None => {
                        let _ = write_json_line(
                            writer,
                            &CtlResponse::err(format!(
                                "Invalid layout '{l}'; expected workspace, terminal, or reader."
                            )),
                        )
                        .await;
                        return;
                    }
                },
                None => None,
            };
            if wait && path.is_empty() && !new_window && profile.is_none() {
                let _ = write_json_line(
                    writer,
                    &CtlResponse::err("--wait requires a file path or --diff target."),
                )
                .await;
                return;
            }
            let (wait_id, handle) = if wait {
                let (id, rx) = hub.register_wait();
                (
                    Some(id.clone()),
                    WaitHandle::WaitOnly {
                        wait_id: id,
                        wait_rx: rx,
                    },
                )
            } else {
                (None, WaitHandle::None)
            };

            let target_is_dir = !path.is_empty() && Path::new(&path).is_dir();

            if new_window || profile.is_some() || target_is_dir {
                let (win_cwd, open_file) = if target_is_dir {
                    (Some(path), None)
                } else {
                    (
                        cwd,
                        if path.is_empty() { None } else { Some(path) },
                    )
                };
                hub.emit(UiAction::NewWindow {
                    profile_id: profile,
                    cwd: win_cwd,
                    layout,
                    open_file,
                    line,
                    col,
                    diff_left: None,
                    diff_right: None,
                    wait_id: wait_id.clone(),
                });
            } else {
                if let Some(l) = layout {
                    hub.emit(UiAction::SetLayout { layout: l });
                }
                if !path.is_empty() {
                    hub.emit(UiAction::OpenFile(AgentOpenFileRequest {
                        file_path: path,
                        line,
                        col,
                        preview: Some(false),
                        view: None,
                        focus: Some(true),
                        wait_id: wait_id.clone(),
                    }));
                } else {
                    hub.emit(UiAction::Focus { workspace: cwd });
                }
            }

            let ack = match wait_id {
                Some(id) => CtlResponse::ok_wait(id),
                None => CtlResponse::ok(),
            };
            if write_json_line(writer, &ack).await.is_err() {
                cleanup_wait_handle(hub, handle);
                return;
            }
            handle
        }
        CtlRequest::Diff {
            left,
            right,
            title,
            wait,
        } => {
            if left.trim().is_empty() || right.trim().is_empty() {
                let _ = write_json_line(
                    writer,
                    &CtlResponse::err("Diff requires both 'left' and 'right' paths."),
                )
                .await;
                return;
            }
            let right_for_read = right.clone();
            let right_contents = tokio::task::spawn_blocking(move || {
                read_regular_file_bounded(&right_for_read)
            })
            .await
            .unwrap_or_default();
            let (wait_id, tab_name, handle) = if wait {
                let (id, wait_rx) = hub.register_wait();
                let tab = title.unwrap_or_else(|| format!("diff:{id}"));
                let (diff_token, diff_rx) = hub.register_diff(tab.clone());
                (
                    Some(id.clone()),
                    tab.clone(),
                    WaitHandle::DiffWait {
                        wait_id: id,
                        tab_name: tab,
                        diff_token,
                        wait_rx,
                        diff_rx,
                    },
                )
            } else {
                let tab = title.unwrap_or_else(|| default_diff_title(&left, &right));
                (None, tab, WaitHandle::None)
            };

            hub.emit(UiAction::OpenDiff(AgentDiffRequest {
                tab_name,
                old_file_path: left,
                new_file_path: right,
                new_file_contents: right_contents,
                source: "cli".to_string(),
            }));

            let ack = match wait_id {
                Some(id) => CtlResponse::ok_wait(id),
                None => CtlResponse::ok(),
            };
            if write_json_line(writer, &ack).await.is_err() {
                cleanup_wait_handle(hub, handle);
                return;
            }
            handle
        }
        CtlRequest::Focus { workspace } => {
            hub.emit(UiAction::Focus { workspace });
            let _ = write_json_line(writer, &CtlResponse::ok()).await;
            WaitHandle::None
        }
        CtlRequest::DeepLink { .. } => unreachable!("DeepLink already unwrapped"),
    };

    // If `--wait` was requested, keep the connection open until GUI completes it
    // or the CLI client disconnects (e.g. Ctrl+C).
    match wait_handle {
        WaitHandle::None => {}
        WaitHandle::WaitOnly { wait_id, wait_rx } => {
            let mut eof_buf = String::new();
            tokio::select! {
                _ = wait_rx => {
                    let _ = write_json_line(writer, &CtlResponse::closed()).await;
                }
                _ = reader.read_line(&mut eof_buf) => {
                    hub.remove_wait(&wait_id);
                }
            }
        }
        WaitHandle::DiffWait {
            wait_id,
            tab_name,
            diff_token,
            wait_rx,
            diff_rx,
        } => {
            let mut eof_buf = String::new();
            tokio::select! {
                _ = wait_rx => {
                    hub.resolve_diff_if_token(&tab_name, diff_token, DiffResolution::Closed);
                    let _ = write_json_line(writer, &CtlResponse::closed()).await;
                }
                _ = diff_rx => {
                    hub.remove_wait(&wait_id);
                    let _ = write_json_line(writer, &CtlResponse::closed()).await;
                }
                _ = reader.read_line(&mut eof_buf) => {
                    hub.remove_wait(&wait_id);
                    hub.resolve_diff_if_token(&tab_name, diff_token, DiffResolution::Closed);
                }
            }
        }
    }
}

fn cleanup_wait_handle(hub: &IntegrationHub, handle: WaitHandle) {
    match handle {
        WaitHandle::None => {}
        WaitHandle::WaitOnly { wait_id, .. } => hub.remove_wait(&wait_id),
        WaitHandle::DiffWait {
            wait_id,
            tab_name,
            diff_token,
            ..
        } => {
            hub.remove_wait(&wait_id);
            hub.resolve_diff_if_token(&tab_name, diff_token, DiffResolution::Closed);
        }
    }
}

fn default_diff_title(left: &str, right: &str) -> String {
    let l = Path::new(left)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(left);
    let r = Path::new(right)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(right);
    format!("{l} <-> {r}")
}

async fn write_json_line<W: AsyncWrite + Unpin>(
    writer: &mut W,
    resp: &CtlResponse,
) -> std::io::Result<()> {
    let mut s = serde_json::to_string(resp).unwrap_or_else(|_| r#"{"ok":false}"#.to_string());
    s.push('\n');
    writer.write_all(s.as_bytes()).await?;
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_file_location_handles_unix_and_windows_paths() {
        assert_eq!(
            parse_file_location("src/main.rs:42:7"),
            ("src/main.rs".into(), Some(42), Some(7))
        );
        assert_eq!(
            parse_file_location("/abs/file.ts:12"),
            ("/abs/file.ts".into(), Some(12), None)
        );
        assert_eq!(
            parse_file_location("/abs/file.ts"),
            ("/abs/file.ts".into(), None, None)
        );
        assert_eq!(
            parse_file_location(r"C:\foo\bar.ts:12:5"),
            (r"C:\foo\bar.ts".into(), Some(12), Some(5))
        );
        assert_eq!(
            parse_file_location(r"C:\foo\bar.ts:12"),
            (r"C:\foo\bar.ts".into(), Some(12), None)
        );
        assert_eq!(
            parse_file_location(r"C:\foo\bar.ts"),
            (r"C:\foo\bar.ts".into(), None, None)
        );
        assert_eq!(
            parse_file_location(r"C:\123"),
            (r"C:\123".into(), None, None)
        );
        assert_eq!(
            parse_file_location("file:with:colons.txt:9"),
            ("file:with:colons.txt".into(), Some(9), None)
        );
    }

    #[test]
    fn parse_deep_link_allows_open_diff_focus_only() {
        let open = parse_deep_link(
            "byndery://open?path=%2Frepo%2FREADME.md&line=14&col=3&layout=reader&workspace=%2Frepo",
        )
        .unwrap();
        assert_eq!(
            open,
            CtlRequest::Open {
                path: "/repo/README.md".into(),
                line: Some(14),
                col: Some(3),
                layout: Some("reader".into()),
                profile: None,
                new_window: false,
                wait: false,
                cwd: Some("/repo".into()),
            }
        );

        let diff = parse_deep_link("byndery://diff?left=/a.txt&right=/b.txt&title=Compare").unwrap();
        assert_eq!(
            diff,
            CtlRequest::Diff {
                left: "/a.txt".into(),
                right: "/b.txt".into(),
                title: Some("Compare".into()),
                wait: false,
            }
        );

        let focus = parse_deep_link("byndery://focus?workspace=/repo").unwrap();
        assert_eq!(
            focus,
            CtlRequest::Focus {
                workspace: Some("/repo".into()),
            }
        );
    }

    #[test]
    fn parse_deep_link_rejects_unsafe_or_malformed_urls() {
        assert!(parse_deep_link("byndery://exec?cmd=rm+-rf+/").is_err());
        assert!(parse_deep_link("byndery://run?command=whoami").is_err());
        assert!(parse_deep_link("http://open?path=/etc/passwd").is_err());
        assert!(parse_deep_link("byndery://open?path=/a&layout=shell").is_err());
        assert!(parse_deep_link("byndery://open?path=").is_err());
        assert!(parse_deep_link("byndery://diff?left=/a").is_err());
        assert!(parse_deep_link("byndery://open?path=/a%0Aevil").is_err());
        assert!(parse_deep_link("byndery://open/extra?path=/a").is_err());
    }

    #[test]
    fn serde_json_keys_match_typescript_camel_case() {
        let req = AgentOpenFileRequest {
            file_path: "/a.md".into(),
            line: Some(5),
            col: Some(2),
            preview: Some(false),
            view: Some("visual".into()),
            focus: Some(true),
            wait_id: Some("w-1".into()),
        };
        let v = serde_json::to_value(&req).unwrap();
        assert_eq!(v["filePath"], "/a.md");
        assert_eq!(v["waitId"], "w-1");

        let diff = AgentDiffRequest {
            tab_name: "tab-1".into(),
            old_file_path: "/old.rs".into(),
            new_file_path: "/new.rs".into(),
            new_file_contents: "fn main() {}".into(),
            source: "claude".into(),
        };
        let dv = serde_json::to_value(&diff).unwrap();
        assert_eq!(dv["tabName"], "tab-1");
        assert_eq!(dv["oldFilePath"], "/old.rs");
        assert_eq!(dv["newFilePath"], "/new.rs");
        assert_eq!(dv["newFileContents"], "fn main() {}");

        let status = IntegrationStatus {
            claude_bridge_port: Some(12345),
            claude_clients: 2,
            mcp_server_port: Some(12346),
            mcp_token: Some("tok".into()),
            ctl_socket: Some("/tmp/byndery.sock".into()),
            detected_ides: vec![],
            explorer_menu: true,
            explorer_file_menu: true,
            explorer_scope: "machine".into(),
            app_paths: true,
            cli_on_path: true,
            tools_on_path: false,
            git_bash_for_apps: false,
            git_bash_path: None,
            bash: Some(r"C:\Program Files\Git\bin\bash.exe".into()),
        };
        let sv = serde_json::to_value(&status).unwrap();
        assert_eq!(sv["claudeBridgePort"], 12345);
        assert_eq!(sv["claudeClients"], 2);
        assert_eq!(sv["mcpServerPort"], 12346);
        assert_eq!(sv["mcpToken"], "tok");
        assert_eq!(sv["ctlSocket"], "/tmp/byndery.sock");
        assert_eq!(sv["explorerMenu"], true);
        assert_eq!(sv["explorerFileMenu"], true);
        assert_eq!(sv["explorerScope"], "machine");
        assert_eq!(sv["appPaths"], true);
        assert_eq!(sv["cliOnPath"], true);
        assert_eq!(sv["toolsOnPath"], false);
        assert_eq!(sv["gitBashForApps"], false);
        assert_eq!(sv["bash"], r"C:\Program Files\Git\bin\bash.exe");
    }

    #[test]
    fn non_ascii_pipe_user_segments_do_not_collide_and_bom_is_stripped() {
        assert_eq!(pipe_user_segment("alice"), "alice");
        assert_eq!(pipe_user_segment(""), "user");
        let zhang = pipe_user_segment("张三");
        let li = pipe_user_segment("李四");
        assert_ne!(zhang, li);
        assert!(zhang.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        assert!(li.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));

        let tmp = std::env::temp_dir().join(format!("byndery-bom-{}.txt", uuid::Uuid::new_v4()));
        std::fs::write(&tmp, b"\xEF\xBB\xBFhello bom").unwrap();
        assert_eq!(read_regular_file_bounded(&tmp.to_string_lossy()), "hello bom");
        let _ = std::fs::remove_file(tmp);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ctl_server_round_trip_and_blocking_wait_over_unix_socket() {
        let sock = std::env::temp_dir().join(format!(
            "byndery-ctl-test-{}.sock",
            uuid::Uuid::new_v4()
        ));
        let (hub, mut ui_rx) = IntegrationHub::with_workspace(Some("/repo".into()));
        let mut server = CtlServer::start(hub.clone(), Some(sock.clone()))
            .await
            .unwrap();

        // 1. Verify 0600 permissions on Unix socket.
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&sock).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // 2. Non-blocking Open request.
        {
            let mut client = tokio::net::UnixStream::connect(&sock).await.unwrap();
            let req = CtlRequest::Open {
                path: "/repo/src/lib.rs".into(),
                line: Some(10),
                col: Some(2),
                layout: Some("reader".into()),
                profile: None,
                new_window: false,
                wait: false,
                cwd: None,
            };
            let payload = format!("{}\n", serde_json::to_string(&req).unwrap());
            client.write_all(payload.as_bytes()).await.unwrap();
            let mut br = BufReader::new(client);
            let mut resp_line = String::new();
            br.read_line(&mut resp_line).await.unwrap();
            let resp: CtlResponse = serde_json::from_str(resp_line.trim()).unwrap();
            assert!(resp.ok);

            assert_eq!(
                ui_rx.recv().await.unwrap(),
                UiAction::SetLayout {
                    layout: "reader".into()
                }
            );
            assert_eq!(
                ui_rx.recv().await.unwrap(),
                UiAction::OpenFile(AgentOpenFileRequest {
                    file_path: "/repo/src/lib.rs".into(),
                    line: Some(10),
                    col: Some(2),
                    preview: Some(false),
                    view: None,
                    focus: Some(true),
                    wait_id: None,
                })
            );
        }

        // 3. Blocking `--wait` request stays open until `hub.complete_wait(wait_id)` is called.
        {
            let client = tokio::net::UnixStream::connect(&sock).await.unwrap();
            let (rd, mut wr) = tokio::io::split(client);
            let mut br = BufReader::new(rd);

            let req = CtlRequest::Open {
                path: "/repo/COMMIT_EDITMSG".into(),
                line: None,
                col: None,
                layout: None,
                profile: None,
                new_window: false,
                wait: true,
                cwd: None,
            };
            let payload = format!("{}\n", serde_json::to_string(&req).unwrap());
            wr.write_all(payload.as_bytes()).await.unwrap();

            let mut ack_line = String::new();
            br.read_line(&mut ack_line).await.unwrap();
            let ack: CtlResponse = serde_json::from_str(ack_line.trim()).unwrap();
            assert!(ack.ok);
            let wait_id = ack.wait_id.expect("expected waitId in ACK");

            match ui_rx.recv().await.unwrap() {
                UiAction::OpenFile(open) => {
                    assert_eq!(open.file_path, "/repo/COMMIT_EDITMSG");
                    assert_eq!(open.wait_id.as_deref(), Some(wait_id.as_str()));
                }
                other => panic!("unexpected action: {other:?}"),
            }

            // Simulate GUI closing the tab.
            assert!(hub.complete_wait(&wait_id));

            let mut done_line = String::new();
            br.read_line(&mut done_line).await.unwrap();
            let done: CtlResponse = serde_json::from_str(done_line.trim()).unwrap();
            assert!(done.ok);
            assert_eq!(done.closed, Some(true));
        }

        server.shutdown();
        assert!(!sock.exists());
    }

    #[tokio::test]
    async fn resolve_diff_if_token_does_not_clobber_superseded_diff() {
        let (hub, _ui_rx) = IntegrationHub::new();
        let (tok1, rx1) = hub.register_diff("shared-tab".into());
        let (tok2, rx2) = hub.register_diff("shared-tab".into());
        assert_ne!(tok1, tok2);
        assert_eq!(rx1.await.unwrap(), DiffResolution::Closed);

        // Stale task 1 trying to clean up with tok1 MUST NOT remove task 2's pending diff.
        assert!(!hub.resolve_diff_if_token("shared-tab", tok1, DiffResolution::Closed));

        // Task 2 can still be accepted normally.
        assert!(hub.resolve_diff("shared-tab", "accept", Some("new body".into())));
        assert_eq!(
            rx2.await.unwrap(),
            DiffResolution::Accept {
                final_contents: "new body".into(),
            }
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_dir_enforces_0700_and_rejects_symlink_dir() {
        use std::os::unix::fs::PermissionsExt;

        let base = std::env::temp_dir().join(format!("byndery-ctldir-{}", uuid::Uuid::new_v4()));
        let sock_dir = base.join("per-user");
        let sock = sock_dir.join("ctl.sock");
        let (hub, _ui_rx) = IntegrationHub::new();

        let mut server = CtlServer::start(hub.clone(), Some(sock.clone()))
            .await
            .unwrap();
        let dir_mode = std::fs::metadata(&sock_dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        let sock_mode = std::fs::metadata(&sock).unwrap().permissions().mode() & 0o777;
        assert_eq!(sock_mode, 0o600);
        server.shutdown();

        // Symlinked socket parent dir must be rejected.
        let real_dir = base.join("real");
        std::fs::create_dir_all(&real_dir).unwrap();
        let sym_dir = base.join("sym");
        std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
        assert!(CtlServer::start(hub, Some(sym_dir.join("ctl.sock"))).await.is_err());

        let _ = std::fs::remove_dir_all(&base);
    }
}
