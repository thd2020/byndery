//! Universal Local Streamable HTTP MCP Server + `/notify` hook endpoint.
//!
//! Runs a lightweight pure-Tokio HTTP/1.1 server bound strictly to `127.0.0.1:0`
//! with DNS-rebinding (`Host` + `Origin`) and Bearer token authentication, writes
//! `<data>/mcp.json` (`0600` on Unix) for `byndery-cli mcp` discovery, and exposes
//! 7 universal agent tools alongside `/notify`.

use crate::ctl_ipc::{
    normalize_layout, AgentDiffRequest, AgentNotifyEvent, AgentOpenFileRequest, IntegrationHub,
    McpSnippet, UiAction,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_SELECTION_BYTES: usize = 16 * 1024;
const IO_TIMEOUT_SECS: u64 = 15;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDiscovery {
    pub port: u16,
    pub token: String,
    pub pid: u32,
    pub workspace: Option<String>,
}

pub struct McpServer {
    port: u16,
    token: String,
    discovery_path: PathBuf,
    hub: Arc<IntegrationHub>,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl McpServer {
    /// Starts the local Streamable HTTP MCP server on `127.0.0.1:0` and writes
    /// `<discovery_path>` (`<data>/mcp.json`, `0600` on Unix).
    pub async fn start(hub: Arc<IntegrationHub>, discovery_path: PathBuf) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind MCP HTTP server: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect MCP HTTP addr: {e}"))?
            .port();
        // 256-bit random Bearer token using two UUID v4 values.
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );

        write_discovery_atomic(&discovery_path, port, &token, hub.primary_workspace())?;

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel();
        let serve_hub = hub.clone();
        let serve_token = token.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _addr)) => {
                                let hub = serve_hub.clone();
                                let token = serve_token.clone();
                                tokio::spawn(async move {
                                    let _ = tokio::time::timeout(
                                        Duration::from_secs(IO_TIMEOUT_SECS),
                                        handle_http_connection(stream, port, &token, &hub),
                                    )
                                    .await;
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
        });

        Ok(Self {
            port,
            token,
            discovery_path,
            hub,
            shutdown_tx: Some(shutdown_tx),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    #[allow(dead_code)]
    pub fn discovery_path(&self) -> &Path {
        &self.discovery_path
    }

    pub fn update_workspace(&self, workspace: Option<&str>) -> Result<(), String> {
        let ws = workspace
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| self.hub.primary_workspace());
        write_discovery_atomic(&self.discovery_path, self.port, &self.token, ws)
    }

    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = std::fs::remove_file(&self.discovery_path);
    }
}

impl Drop for McpServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Generates ready-to-copy MCP and `$EDITOR` configuration snippets for major coding agents.
pub fn config_snippets(port: u16, token: &str, cli_path: &str) -> Vec<McpSnippet> {
    let cli = if cli_path.trim().is_empty() {
        "byndery-cli"
    } else {
        cli_path.trim()
    };
    let quoted_cli = if cli.contains(' ') {
        format!("\"{cli}\"")
    } else {
        cli.to_string()
    };
    let http_url = format!("http://127.0.0.1:{port}/mcp");
    let notify_url = format!("http://127.0.0.1:{port}/notify");

    vec![
        McpSnippet {
            agent: "Claude Code".to_string(),
            label: "MCP Server + Native IDE Bridge".to_string(),
            command: Some(format!("claude mcp add byndery -- {quoted_cli} mcp")),
            config_path: Some("~/.claude.json".to_string()),
            snippet: format!(
                "# Native IDE bridge connects automatically inside Byndery terminals.\n\
                 # Add Byndery's universal MCP tools (stdio proxy survives restarts):\n\
                 claude mcp add byndery -- {quoted_cli} mcp\n\n\
                 # Or connect directly over Streamable HTTP (current session):\n\
                 claude mcp add --transport http byndery {http_url} --header \"Authorization: Bearer {token}\"\n\n\
                 # Optional Stop/Notification hook endpoint:\n\
                 # POST {notify_url}  Authorization: Bearer {token}"
            ),
        },
        McpSnippet {
            agent: "OpenAI Codex CLI".to_string(),
            label: "MCP Server (stdio / Streamable HTTP)".to_string(),
            command: Some(format!("codex mcp add byndery -- {quoted_cli} mcp")),
            config_path: Some("~/.codex/config.toml".to_string()),
            snippet: format!(
                "# Recommended CLI registration (avoids overwriting config.toml):\n\
                 codex mcp add byndery -- {quoted_cli} mcp\n\n\
                 # Or add to ~/.codex/config.toml:\n\
                 [mcp_servers.byndery]\n\
                 command = {cli_json}\n\
                 args = [\"mcp\"]",
                cli_json = serde_json::to_string(cli).unwrap_or_else(|_| "\"byndery-cli\"".into())
            ),
        },
        McpSnippet {
            agent: "Gemini / Antigravity CLI".to_string(),
            label: "MCP Server Config".to_string(),
            command: None,
            config_path: Some("~/.gemini/settings.json".to_string()),
            snippet: serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "byndery": {
                        "command": cli,
                        "args": ["mcp"]
                    }
                }
            }))
            .unwrap_or_default(),
        },
        McpSnippet {
            agent: "Cursor / Windsurf".to_string(),
            label: "MCP Server (Streamable HTTP)".to_string(),
            command: None,
            config_path: Some("~/.cursor/mcp.json".to_string()),
            snippet: serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "byndery": {
                        "url": http_url,
                        "headers": {
                            "Authorization": format!("Bearer {token}")
                        }
                    }
                }
            }))
            .unwrap_or_default(),
        },
        McpSnippet {
            agent: "$EDITOR / Git".to_string(),
            label: "Blocking Editor & Git Difftool".to_string(),
            command: Some(format!(
                "git config --global core.editor \"{cli} --wait\""
            )),
            config_path: Some("~/.gitconfig".to_string()),
            snippet: format!(
                "# Shell profile (bash / zsh):\n\
                 export EDITOR=\"{cli} --wait\"\n\
                 export VISUAL=\"$EDITOR\"\n\n\
                 # Git commit editor & difftool:\n\
                 git config --global core.editor \"{cli} --wait\"\n\
                 git config --global diff.tool byndery\n\
                 git config --global difftool.byndery.cmd '{quoted_cli} --diff \"$LOCAL\" \"$REMOTE\" --wait'"
            ),
        },
    ]
}

// ---------------------------------------------------------------------------
// Pure-Tokio HTTP/1.1 Handler + Security Guards
// ---------------------------------------------------------------------------

struct HttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn handle_http_connection(
    mut stream: TcpStream,
    listen_port: u16,
    expected_token: &str,
    hub: &Arc<IntegrationHub>,
) {
    let req = match read_http_request(&mut stream).await {
        Ok(r) => r,
        Err((status, msg)) => {
            let _ = write_http_response(&mut stream, status, "text/plain; charset=utf-8", msg.as_bytes(), &[]).await;
            return;
        }
    };

    // 1. DNS rebinding protection: verify Host is strictly loopback.
    let host = req.headers.get("host").map(String::as_str).unwrap_or("");
    if !is_allowed_loopback_host(host) {
        let _ = write_http_response(
            &mut stream,
            403,
            "application/json",
            br#"{"error":"Forbidden host"}"#,
            &[],
        )
        .await;
        return;
    }

    // 2. Cross-origin browser protection: reject foreign Origin headers.
    if let Some(origin) = req.headers.get("origin") {
        if !is_allowed_origin(origin, listen_port) {
            let _ = write_http_response(
                &mut stream,
                403,
                "application/json",
                br#"{"error":"Cross-origin requests are not allowed"}"#,
                &[],
            )
            .await;
            return;
        }
    }

    // 3. Bearer token authentication.
    let auth = req
        .headers
        .get("authorization")
        .map(String::as_str)
        .unwrap_or("");
    let provided_token = auth
        .strip_prefix("Bearer ")
        .or_else(|| auth.strip_prefix("bearer "))
        .unwrap_or("");
    if !constant_time_eq(provided_token.as_bytes(), expected_token.as_bytes()) {
        let _ = write_http_response(
            &mut stream,
            401,
            "application/json",
            br#"{"error":"Unauthorized"}"#,
            &[("WWW-Authenticate", "Bearer")],
        )
        .await;
        return;
    }

    let path = req.path.split('?').next().unwrap_or(&req.path);
    match (req.method.as_str(), path) {
        ("POST", "/mcp") => handle_mcp_post(&mut stream, &req.body, hub).await,
        ("GET", "/mcp") => {
            let _ = write_http_response(
                &mut stream,
                405,
                "application/json",
                br#"{"error":"Use POST /mcp for JSON-RPC requests"}"#,
                &[("Allow", "POST")],
            )
            .await;
        }
        ("POST", "/notify") => handle_notify_post(&mut stream, &req.body, hub).await,
        _ => {
            let _ = write_http_response(
                &mut stream,
                404,
                "application/json",
                br#"{"error":"Not found"}"#,
                &[],
            )
            .await;
        }
    }
}

async fn handle_mcp_post(stream: &mut TcpStream, body: &[u8], hub: &Arc<IntegrationHub>) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => {
            let err = json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": format!("Parse error: {e}") }
            });
            let _ = write_http_json(stream, 400, &err).await;
            return;
        }
    };

    let Some(method) = parsed.get("method").and_then(|m| m.as_str()) else {
        let err = json!({
            "jsonrpc": "2.0",
            "id": parsed.get("id").cloned().unwrap_or(Value::Null),
            "error": { "code": -32600, "message": "Invalid JSON-RPC request: missing 'method'" }
        });
        let _ = write_http_json(stream, 400, &err).await;
        return;
    };

    let id = parsed.get("id").cloned();
    let params = parsed.get("params").cloned().unwrap_or_else(|| json!({}));

    match method {
        "initialize" => {
            let proto = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-03-26");
            let resp = jsonrpc_result(
                id.unwrap_or(Value::Null),
                json!({
                    "protocolVersion": proto,
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "byndery",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
            );
            let _ = write_http_json(stream, 200, &resp).await;
        }
        "notifications/initialized" | "initialized" => {
            if let Some(req_id) = id {
                let _ = write_http_json(stream, 200, &jsonrpc_result(req_id, json!({}))).await;
            } else {
                let _ = write_http_response(stream, 202, "application/json", b"", &[]).await;
            }
        }
        "ping" => {
            let _ = write_http_json(
                stream,
                200,
                &jsonrpc_result(id.unwrap_or(Value::Null), json!({})),
            )
            .await;
        }
        "tools/list" => {
            let resp = jsonrpc_result(
                id.unwrap_or(Value::Null),
                json!({ "tools": universal_tools_schema() }),
            );
            let _ = write_http_json(stream, 200, &resp).await;
        }
        "tools/call" => {
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let result = dispatch_universal_tool(name, &args, hub).await;
            let resp = jsonrpc_result(id.unwrap_or(Value::Null), result);
            let _ = write_http_json(stream, 200, &resp).await;
        }
        other => {
            if let Some(req_id) = id {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32601, "message": format!("Method not found: {other}") }
                });
                let _ = write_http_json(stream, 200, &resp).await;
            } else {
                let _ = write_http_response(stream, 202, "application/json", b"", &[]).await;
            }
        }
    }
}

async fn handle_notify_post(stream: &mut TcpStream, body: &[u8], hub: &Arc<IntegrationHub>) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => {
            let err = json!({ "ok": false, "error": format!("Invalid JSON: {e}") });
            let _ = write_http_json(stream, 400, &err).await;
            return;
        }
    };

    let title = parsed
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Byndery")
        .to_string();
    let msg_body = parsed
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let level = sanitize_level(parsed.get("level").and_then(|v| v.as_str()));

    hub.emit(UiAction::Notify(AgentNotifyEvent {
        title,
        body: msg_body,
        level,
    }));

    let _ = write_http_json(stream, 200, &json!({ "ok": true })).await;
}

// ---------------------------------------------------------------------------
// 7 Universal MCP Tools
// ---------------------------------------------------------------------------

fn is_windows_abs_path(p: &str) -> bool {
    let b = p.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
        || p.starts_with(r"\\")
}

fn resolve_workspace_path(raw: &str, workspace: Option<&str>) -> String {
    if raw.is_empty() || Path::new(raw).is_absolute() || is_windows_abs_path(raw) {
        return raw.to_string();
    }
    if let Some(ws) = workspace.map(str::trim).filter(|w| !w.is_empty()) {
        return Path::new(ws).join(raw).to_string_lossy().into_owned();
    }
    raw.to_string()
}

fn read_regular_file_bounded(path: &str) -> String {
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
    if file.take(MAX_BODY_BYTES as u64).read_to_end(&mut buf).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&buf).into_owned()
}

fn materialize_git_base_snapshot(
    file_path: &str,
    workspace: Option<&str>,
    base_ref: &str,
) -> Result<String, String> {
    use std::io::Write;

    let target = PathBuf::from(file_path);
    let probe_dir = target
        .parent()
        .filter(|p| p.is_dir())
        .map(PathBuf::from)
        .or_else(|| workspace.map(PathBuf::from).filter(|p| p.is_dir()))
        .ok_or_else(|| format!("Cannot locate git repository for '{file_path}'."))?;

    let mut rev_cmd = std::process::Command::new("git");
    rev_cmd
        .arg("-C")
        .arg(&probe_dir)
        .args(["rev-parse", "--show-toplevel"]);
    let rev_out = crate::shell::quiet(&mut rev_cmd)
        .output()
        .map_err(|e| format!("Failed to invoke git: {e}"))?;
    if !rev_out.status.success() {
        return Err(format!("'{}' is not inside a git repository.", file_path));
    }
    let repo_root_raw = String::from_utf8_lossy(&rev_out.stdout).trim().to_string();
    let repo_root = std::fs::canonicalize(&repo_root_raw)
        .unwrap_or_else(|_| PathBuf::from(&repo_root_raw));
    let canon_target = std::fs::canonicalize(&target).unwrap_or_else(|_| {
        if let (Some(parent), Some(name)) = (target.parent(), target.file_name()) {
            std::fs::canonicalize(parent)
                .map(|p| p.join(name))
                .unwrap_or_else(|_| target.clone())
        } else {
            target.clone()
        }
    });
    let rel = canon_target
        .strip_prefix(&repo_root)
        .map_err(|_| format!("'{}' is outside git repository '{}'.", file_path, repo_root.display()))?;
    let rel_posix = rel.to_string_lossy().replace('\\', "/");

    let spec = match base_ref {
        "HEAD" => format!("HEAD:{rel_posix}"),
        "index" => format!(":{rel_posix}"),
        other => return Err(format!("Unsupported base_ref '{other}'; expected HEAD or index.")),
    };

    let mut show_cmd = std::process::Command::new("git");
    show_cmd.arg("-C").arg(&repo_root).arg("show").arg(&spec);
    let show_out = crate::shell::quiet(&mut show_cmd)
        .output()
        .map_err(|e| format!("Failed to run git show {spec}: {e}"))?;

    // If the file is newly added / untracked in that ref, show an empty baseline.
    let base_bytes = if show_out.status.success() {
        let mut b = show_out.stdout;
        if b.len() > MAX_BODY_BYTES {
            b.truncate(MAX_BODY_BYTES);
        }
        b
    } else {
        Vec::new()
    };

    let snap_dir = std::env::temp_dir().join("byndery-diff-base");
    std::fs::create_dir_all(&snap_dir)
        .map_err(|e| format!("Failed to create diff snapshot dir: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&snap_dir, std::fs::Permissions::from_mode(0o700));
    }

    // Opportunistically reap snapshots older than 24h.
    if let Ok(entries) = std::fs::read_dir(&snap_dir) {
        let cutoff = std::time::SystemTime::now()
            .checked_sub(Duration::from_secs(24 * 3600));
        for entry in entries.flatten() {
            if let (Some(cut), Ok(meta)) = (cutoff, entry.metadata()) {
                if meta.modified().is_ok_and(|modified| modified < cut) {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
    }

    let safe_name: String = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    let snap_path = snap_dir.join(format!(
        "{}-{}-{}",
        base_ref.to_ascii_lowercase(),
        uuid::Uuid::new_v4(),
        if safe_name.is_empty() { "file" } else { &safe_name }
    ));

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&snap_path)
        .map_err(|e| format!("Failed to create base snapshot file: {e}"))?;
    f.write_all(&base_bytes)
        .map_err(|e| format!("Failed to write base snapshot file: {e}"))?;

    Ok(snap_path.to_string_lossy().into_owned())
}

async fn dispatch_universal_tool(name: &str, args: &Value, hub: &Arc<IntegrationHub>) -> Value {
    match name {
        "byndery_open_file" => {
            let raw_path = args
                .get("path")
                .or_else(|| args.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if raw_path.is_empty() {
                return mcp_error("byndery_open_file requires a non-empty 'path'.");
            }
            let path = resolve_workspace_path(raw_path, hub.primary_workspace().as_deref());
            let line = args
                .get("line")
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok());
            let col = args
                .get("column")
                .or_else(|| args.get("col"))
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok());
            let view = args.get("view").and_then(|v| v.as_str()).map(String::from);
            if let Some(ref v) = view {
                if !matches!(v.as_str(), "default" | "markdown" | "source" | "visual" | "split") {
                    return mcp_error(&format!(
                        "Invalid view '{v}'; expected default, markdown, source, visual, or split."
                    ));
                }
            }
            let focus = args.get("focus").and_then(|v| v.as_bool()).or(Some(true));

            hub.emit(UiAction::OpenFile(AgentOpenFileRequest {
                file_path: path.clone(),
                line,
                col,
                preview: Some(false),
                view,
                focus,
                wait_id: None,
            }));

            mcp_json(&json!({ "ok": true, "path": path, "line": line, "column": col }))
        }
        "byndery_open_diff" => {
            let raw_path = args
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if raw_path.is_empty() {
                return mcp_error("byndery_open_diff requires a non-empty 'path'.");
            }
            let workspace = hub.primary_workspace();
            let path = resolve_workspace_path(raw_path, workspace.as_deref());

            let base_ref = args
                .get("base_ref")
                .or_else(|| args.get("baseRef"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            if let Some(ref br) = base_ref {
                if !matches!(br.as_str(), "HEAD" | "index") {
                    return mcp_error(&format!(
                        "Invalid base_ref '{br}'; expected HEAD or index."
                    ));
                }
            }

            let explicit_proposed = args
                .get("proposed_content")
                .or_else(|| args.get("proposedContent"))
                .and_then(|v| v.as_str())
                .map(String::from);

            let path_for_io = path.clone();
            let ws_for_io = workspace.clone();
            let base_ref_for_io = base_ref.clone();
            let io_res = tokio::task::spawn_blocking(move || -> Result<(String, String), String> {
                let proposed = match explicit_proposed {
                    Some(content) => content,
                    None => read_regular_file_bounded(&path_for_io),
                };
                let old_file_path = match base_ref_for_io.as_deref() {
                    Some(br) => materialize_git_base_snapshot(
                        &path_for_io,
                        ws_for_io.as_deref(),
                        br,
                    )?,
                    None => path_for_io,
                };
                Ok((old_file_path, proposed))
            })
            .await;

            let (old_file_path, proposed) = match io_res {
                Ok(Ok(pair)) => pair,
                Ok(Err(e)) => return mcp_error(&e),
                Err(e) => return mcp_error(&format!("Diff preparation failed: {e}")),
            };

            let tab_name = args
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(String::from)
                .unwrap_or_else(|| {
                    let fname = Path::new(&path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(&path);
                    match base_ref.as_deref() {
                        Some(br) => format!("Diff ({br}): {fname}"),
                        None => format!("Diff: {fname}"),
                    }
                });

            hub.emit(UiAction::OpenDiff(AgentDiffRequest {
                tab_name: tab_name.clone(),
                old_file_path,
                new_file_path: path.clone(),
                new_file_contents: proposed,
                source: "mcp".to_string(),
            }));

            mcp_json(&json!({ "ok": true, "tabName": tab_name, "path": path, "baseRef": base_ref }))
        }
        "byndery_get_active_context" => {
            let active = hub.active_editor();
            let selection = hub.current_selection().map(|mut s| {
                if s.text.len() > MAX_SELECTION_BYTES {
                    let mut end = MAX_SELECTION_BYTES;
                    while !s.text.is_char_boundary(end) && end > 0 {
                        end -= 1;
                    }
                    s.text.truncate(end);
                }
                s
            });
            mcp_json(&json!({
                "workspaceRoot": hub.primary_workspace(),
                "workspaceFolders": hub.workspace_folders(),
                "activeFile": active.as_ref().map(|e| &e.path),
                "isDirty": active.as_ref().map(|e| e.is_dirty).unwrap_or(false),
                "activeEditor": active,
                "selection": selection
            }))
        }
        "byndery_get_open_tabs" => {
            let editors = hub.open_editors();
            mcp_json(&json!({
                "workspaceRoot": hub.primary_workspace(),
                "editors": editors
            }))
        }
        "byndery_get_terminal_context" => {
            let last_commands = args
                .get("last_commands")
                .or_else(|| args.get("lastCommands"))
                .and_then(|v| v.as_u64())
                .unwrap_or(5)
                .clamp(1, 50) as usize;
            let max_chars = args
                .get("max_chars")
                .or_else(|| args.get("maxChars"))
                .and_then(|v| v.as_u64())
                .unwrap_or(8000)
                .clamp(256, 65536) as usize;
            let output = hub.get_terminal_context(last_commands, max_chars);
            mcp_json(&json!({
                "lastCommands": last_commands,
                "maxChars": max_chars,
                "context": output
            }))
        }
        "byndery_notify" => {
            let title = args
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("Byndery")
                .to_string();
            let body = args
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let level = sanitize_level(args.get("level").and_then(|v| v.as_str()));

            hub.emit(UiAction::Notify(AgentNotifyEvent {
                title: title.clone(),
                body: body.clone(),
                level: level.clone(),
            }));

            mcp_json(&json!({ "ok": true, "title": title, "level": level }))
        }
        "byndery_set_layout" => {
            let raw_layout = args
                .get("layout")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let Some(layout) = normalize_layout(raw_layout) else {
                return mcp_error(&format!(
                    "Invalid layout '{raw_layout}'; expected workspace, terminal, or reader."
                ));
            };
            hub.emit(UiAction::SetLayout {
                layout: layout.to_string(),
            });
            mcp_json(&json!({ "ok": true, "layout": layout }))
        }
        other => mcp_error(&format!("Unknown tool: {other}")),
    }
}

fn universal_tools_schema() -> Value {
    json!([
        {
            "name": "byndery_open_file",
            "description": "Open a file in Byndery at an optional line, column, and view mode.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Absolute or workspace-relative file path." },
                    "line": { "type": "integer", "minimum": 1 },
                    "column": { "type": "integer", "minimum": 1 },
                    "view": { "type": "string", "enum": ["default", "markdown", "source", "visual", "split"] },
                    "focus": { "type": "boolean" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "byndery_open_diff",
            "description": "Open a diff view in Byndery for reviewing proposed changes to a file.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "proposed_content": { "type": "string" },
                    "base_ref": { "type": "string", "enum": ["HEAD", "index"] },
                    "title": { "type": "string" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "byndery_get_active_context",
            "description": "Get the active workspace folder, active editor file, dirty state, and current text selection.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "byndery_get_open_tabs",
            "description": "List all currently open editor tabs in Byndery.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "byndery_get_terminal_context",
            "description": "Read recent redacted terminal commands and output tail from Byndery.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "last_commands": { "type": "integer", "minimum": 1, "maximum": 50, "default": 5 },
                    "max_chars": { "type": "integer", "minimum": 256, "maximum": 65536, "default": 8000 }
                }
            }
        },
        {
            "name": "byndery_notify",
            "description": "Show an attention badge or notification in Byndery.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "body": { "type": "string" },
                    "level": { "type": "string", "enum": ["info", "attention", "error"], "default": "info" }
                },
                "required": ["title", "body"]
            }
        },
        {
            "name": "byndery_set_layout",
            "description": "Switch Byndery's window layout mode.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "layout": { "type": "string", "enum": ["workspace", "terminal", "reader"] }
                },
                "required": ["layout"]
            }
        }
    ])
}

fn sanitize_level(raw: Option<&str>) -> String {
    match raw.map(str::trim) {
        Some("attention") => "attention".to_string(),
        Some("error") => "error".to_string(),
        _ => "info".to_string(),
    }
}

fn mcp_json(value: &Value) -> Value {
    json!({
        "content": [{ "type": "text", "text": value.to_string() }]
    })
}

fn mcp_error(msg: &str) -> Value {
    json!({
        "content": [{ "type": "text", "text": msg }],
        "isError": true
    })
}

fn jsonrpc_result(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result
    })
}

// ---------------------------------------------------------------------------
// HTTP/1.1 Parsing & Security Helpers
// ---------------------------------------------------------------------------

async fn read_http_request(stream: &mut TcpStream) -> Result<HttpRequest, (u16, &'static str)> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];

    let header_end = loop {
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err((431, "Request headers too large"));
        }
        let n = stream
            .read(&mut tmp)
            .await
            .map_err(|_| (400, "Failed to read request"))?;
        if n == 0 {
            return Err((400, "Unexpected EOF while reading headers"));
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let head_str = std::str::from_utf8(&buf[..header_end]).map_err(|_| (400, "Invalid UTF-8 headers"))?;
    let mut lines = head_str.split("\r\n");
    let req_line = lines.next().ok_or((400, "Missing request line"))?;
    let mut req_parts = req_line.split_whitespace();
    let method = req_parts.next().ok_or((400, "Missing HTTP method"))?.to_string();
    let path = req_parts.next().ok_or((400, "Missing HTTP target"))?.to_string();
    let _version = req_parts.next().ok_or((400, "Missing HTTP version"))?;

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            return Err((400, "Malformed header line"));
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().to_string();
        if matches!(key.as_str(), "host" | "origin" | "content-length")
            && headers.contains_key(&key)
        {
            return Err((400, "Duplicate security-sensitive header"));
        }
        headers.insert(key, val);
    }

    let body_start = header_end + 4;
    let mut body = buf[body_start..].to_vec();

    let has_te = headers.contains_key("transfer-encoding");
    if has_te && headers.contains_key("content-length") {
        return Err((400, "Conflicting Transfer-Encoding and Content-Length"));
    }

    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    if is_chunked {
        body = read_chunked_body(stream, body).await?;
    } else if let Some(cl_str) = headers.get("content-length") {
        let expected_len: usize = cl_str
            .parse()
            .map_err(|_| (400, "Invalid Content-Length"))?;
        if expected_len > MAX_BODY_BYTES {
            return Err((413, "Payload too large"));
        }
        while body.len() < expected_len {
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|_| (400, "Failed to read body"))?;
            if n == 0 {
                return Err((400, "Unexpected EOF while reading body"));
            }
            body.extend_from_slice(&tmp[..n]);
            if body.len() > MAX_BODY_BYTES {
                return Err((413, "Payload too large"));
            }
        }
        body.truncate(expected_len);
    } else {
        body.clear();
    }

    Ok(HttpRequest {
        method,
        path,
        headers,
        body,
    })
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    mut raw: Vec<u8>,
) -> Result<Vec<u8>, (u16, &'static str)> {
    let mut out = Vec::new();
    let mut tmp = [0u8; 4096];

    loop {
        // Ensure we have the chunk size line ending in \r\n.
        let line_end = loop {
            if let Some(pos) = find_crlf(&raw) {
                break pos;
            }
            if raw.len() > MAX_HEADER_BYTES {
                return Err((400, "Chunk header too long"));
            }
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|_| (400, "Failed to read chunked body"))?;
            if n == 0 {
                return Err((400, "Unexpected EOF in chunked body"));
            }
            raw.extend_from_slice(&tmp[..n]);
        };

        let size_line = std::str::from_utf8(&raw[..line_end])
            .map_err(|_| (400, "Invalid chunk header"))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| (400, "Invalid chunk size"))?;
        raw.drain(..line_end + 2);

        if chunk_len == 0 {
            break;
        }
        if out.len().saturating_add(chunk_len) > MAX_BODY_BYTES {
            return Err((413, "Payload too large"));
        }

        let needed = chunk_len + 2;
        while raw.len() < needed {
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|_| (400, "Failed to read chunk data"))?;
            if n == 0 {
                return Err((400, "Unexpected EOF in chunk data"));
            }
            raw.extend_from_slice(&tmp[..n]);
            if out.len().saturating_add(raw.len()) > MAX_BODY_BYTES + MAX_HEADER_BYTES {
                return Err((413, "Payload too large"));
            }
        }

        if &raw[chunk_len..chunk_len + 2] != b"\r\n" {
            return Err((400, "Missing CRLF after chunk data"));
        }
        out.extend_from_slice(&raw[..chunk_len]);
        raw.drain(..needed);
    }

    Ok(out)
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn find_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|w| w == b"\r\n")
}

fn is_valid_port(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && s.parse::<u16>().is_ok()
}

fn is_allowed_loopback_host(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("[::1]") {
        return rest.is_empty() || rest.strip_prefix(':').is_some_and(is_valid_port);
    }
    for base in ["localhost", "127.0.0.1"] {
        if let Some(rest) = lower.strip_prefix(base) {
            if rest.is_empty() || rest.strip_prefix(':').is_some_and(is_valid_port) {
                return true;
            }
        }
    }
    false
}

fn is_allowed_origin(origin: &str, listen_port: u16) -> bool {
    let Ok(parsed) = url::Url::parse(origin.trim()) else {
        return false;
    };
    let scheme = parsed.scheme().to_ascii_lowercase();
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if scheme == "tauri" && host == "localhost" {
        return true;
    }
    if scheme == "http" && host == "tauri.localhost" {
        return true;
    }
    if scheme == "http"
        && matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]")
        && parsed.port() == Some(listen_port)
    {
        return true;
    }
    false
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn write_http_json(stream: &mut TcpStream, status: u16, value: &Value) -> std::io::Result<()> {
    let body = value.to_string();
    write_http_response(stream, status, "application/json", body.as_bytes(), &[]).await
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    extra_headers: &[(&str, &str)],
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Internal Server Error",
    };

    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");

    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

fn write_discovery_atomic(
    path: &Path,
    port: u16,
    token: &str,
    workspace: Option<String>,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create MCP discovery dir '{}': {e}", parent.display()))?;
    }
    let payload = McpDiscovery {
        port,
        token: token.to_string(),
        pid: std::process::id(),
        workspace,
    };
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|e| format!("Failed to serialize mcp.json: {e}"))?;

    let tmp_path = path.parent().unwrap_or_else(|| Path::new(".")).join(format!(
        ".mcp.json.tmp.{}",
        uuid::Uuid::new_v4()
    ));

    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp mcp.json: {e}"))?;
        f.write_all(&bytes)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("Failed to write temp mcp.json: {e}"))?;
    }

    if let Err(e) = std::fs::rename(&tmp_path, path) {
        #[cfg(windows)]
        {
            let _ = std::fs::remove_file(path);
            if std::fs::rename(&tmp_path, path).is_ok() {
                return Ok(());
            }
        }
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to write '{}': {e}", path.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ctl_ipc::{OpenEditorInfo, SelectionSnapshot};

    async fn send_raw_http(port: u16, request: &str) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();

        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let status: u16 = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        (status, body.to_string())
    }

    fn post_request(
        port: u16,
        path: &str,
        host: &str,
        token: Option<&str>,
        origin: Option<&str>,
        body: &str,
    ) -> String {
        let mut req = format!(
            "POST {path} HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        );
        if let Some(tok) = token {
            req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
        }
        if let Some(orig) = origin {
            req.push_str(&format!("Origin: {orig}\r\n"));
        }
        req.push_str("\r\n");
        req.push_str(body);
        let _ = port;
        req
    }

    #[tokio::test]
    async fn mcp_server_auth_dns_rebinding_tools_context_and_notify() {
        let discovery = std::env::temp_dir().join(format!(
            "byndery-mcp-test-{}.json",
            uuid::Uuid::new_v4()
        ));
        let (hub, mut ui_rx) = IntegrationHub::with_workspace(Some("/repo/app".into()));
        hub.update_open_editors(vec![OpenEditorInfo {
            path: "/repo/app/src/lib.rs".into(),
            label: "lib.rs".into(),
            is_active: true,
            is_dirty: true,
            language_id: Some("rust".into()),
        }]);
        hub.update_selection(Some(SelectionSnapshot {
            text: "fn hello()".into(),
            file_path: "/repo/app/src/lib.rs".into(),
            start_line: 1,
            start_col: 0,
            end_line: 1,
            end_col: 10,
            is_empty: false,
        }));
        hub.set_terminal_context_provider(Arc::new(|last_cmds, max_chars| {
            format!("cmds={last_cmds},max={max_chars}: cargo test passed")
        }));

        let mut server = McpServer::start(hub.clone(), discovery.clone())
            .await
            .unwrap();
        let port = server.port();
        let token = server.token().to_string();

        // Discovery file exists with 0600 permissions.
        assert!(discovery.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&discovery).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let disc: McpDiscovery =
            serde_json::from_str(&std::fs::read_to_string(&discovery).unwrap()).unwrap();
        assert_eq!(disc.port, port);
        assert_eq!(disc.token, token);

        // 1. Missing Bearer token -> 401.
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }).to_string();
        let (status, _) = send_raw_http(
            port,
            &post_request(port, "/mcp", &format!("127.0.0.1:{port}"), None, None, &body),
        )
        .await;
        assert_eq!(status, 401);

        // 2. DNS rebinding bad Host -> 403.
        let (status, _) = send_raw_http(
            port,
            &post_request(port, "/mcp", "evil.example:80", Some(&token), None, &body),
        )
        .await;
        assert_eq!(status, 403);

        // 3. Cross-origin browser Origin -> 403.
        let (status, _) = send_raw_http(
            port,
            &post_request(
                port,
                "/mcp",
                &format!("127.0.0.1:{port}"),
                Some(&token),
                Some("https://evil.example"),
                &body,
            ),
        )
        .await;
        assert_eq!(status, 403);

        // 4. `tools/list` returns all 7 universal tools.
        let (status, resp_body) = send_raw_http(
            port,
            &post_request(
                port,
                "/mcp",
                &format!("127.0.0.1:{port}"),
                Some(&token),
                None,
                &body,
            ),
        )
        .await;
        assert_eq!(status, 200);
        let resp: Value = serde_json::from_str(&resp_body).unwrap();
        let tools = resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 7);
        let names: Vec<&str> = tools
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            vec![
                "byndery_open_file",
                "byndery_open_diff",
                "byndery_get_active_context",
                "byndery_get_open_tabs",
                "byndery_get_terminal_context",
                "byndery_notify",
                "byndery_set_layout",
            ]
        );

        // 5. `byndery_get_active_context`.
        let ctx_req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "byndery_get_active_context", "arguments": {} }
        })
        .to_string();
        let (status, resp_body) = send_raw_http(
            port,
            &post_request(
                port,
                "/mcp",
                &format!("127.0.0.1:{port}"),
                Some(&token),
                None,
                &ctx_req,
            ),
        )
        .await;
        assert_eq!(status, 200);
        let ctx_val: Value = serde_json::from_str(&resp_body).unwrap();
        let inner: Value =
            serde_json::from_str(ctx_val["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(inner["workspaceRoot"], "/repo/app");
        assert_eq!(inner["activeFile"], "/repo/app/src/lib.rs");
        assert_eq!(inner["isDirty"], true);
        assert_eq!(inner["selection"]["text"], "fn hello()");

        // 6. `byndery_get_terminal_context`.
        let term_req = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "byndery_get_terminal_context",
                "arguments": { "last_commands": 3, "max_chars": 1024 }
            }
        })
        .to_string();
        let (status, resp_body) = send_raw_http(
            port,
            &post_request(
                port,
                "/mcp",
                &format!("127.0.0.1:{port}"),
                Some(&token),
                None,
                &term_req,
            ),
        )
        .await;
        assert_eq!(status, 200);
        let term_val: Value = serde_json::from_str(&resp_body).unwrap();
        let inner_term: Value =
            serde_json::from_str(term_val["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(inner_term["context"], "cmds=3,max=1024: cargo test passed");

        // 7. `POST /notify`.
        let notify_body = json!({
            "title": "Build finished",
            "body": "All tests green",
            "level": "attention"
        })
        .to_string();
        let (status, resp_body) = send_raw_http(
            port,
            &post_request(
                port,
                "/notify",
                &format!("127.0.0.1:{port}"),
                Some(&token),
                None,
                &notify_body,
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(serde_json::from_str::<Value>(&resp_body).unwrap()["ok"], true);
        assert_eq!(
            ui_rx.recv().await.unwrap(),
            UiAction::Notify(AgentNotifyEvent {
                title: "Build finished".into(),
                body: "All tests green".into(),
                level: "attention".into(),
            })
        );

        // 8. `config_snippets` produces all 5 integrations.
        let snippets = config_snippets(port, &token, "/usr/local/bin/byndery-cli");
        assert_eq!(snippets.len(), 5);
        assert!(snippets[0].snippet.contains(&token));
        assert!(snippets[4].snippet.contains("--wait"));

        server.shutdown();
        assert!(!discovery.exists());
    }

    #[tokio::test]
    async fn mcp_server_handles_notifications_chunked_encoding_and_remaining_tools() {
        let discovery = std::env::temp_dir().join(format!(
            "byndery-mcp-test2-{}.json",
            uuid::Uuid::new_v4()
        ));
        let (hub, mut ui_rx) = IntegrationHub::with_workspace(Some("/repo".into()));
        // Oversized selection (> 16 KiB) with multi-byte UTF-8 chars should truncate cleanly.
        hub.update_selection(Some(SelectionSnapshot {
            text: "é".repeat(12_000),
            file_path: "/repo/doc.md".into(),
            start_line: 0,
            start_col: 0,
            end_line: 0,
            end_col: 12_000,
            is_empty: false,
        }));

        let mut server = McpServer::start(hub.clone(), discovery.clone())
            .await
            .unwrap();
        let port = server.port();
        let token = server.token().to_string();

        // 1. `notifications/initialized` -> 202 Accepted.
        let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string();
        let (status, resp_body) = send_raw_http(
            port,
            &post_request(
                port,
                "/mcp",
                &format!("127.0.0.1:{port}"),
                Some(&token),
                None,
                &notif,
            ),
        )
        .await;
        assert_eq!(status, 202);
        assert!(resp_body.is_empty());

        // 2. `GET /mcp` -> 405 Method Not Allowed.
        let get_req = format!(
            "GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (status, _) = send_raw_http(port, &get_req).await;
        assert_eq!(status, 405);

        // 3. Chunked Transfer-Encoding calling `byndery_set_layout`.
        let layout_json = json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": { "name": "byndery_set_layout", "arguments": { "layout": "reader" } }
        })
        .to_string();
        let chunked = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            layout_json.len(),
            layout_json
        );
        let (status, _) = send_raw_http(port, &chunked).await;
        assert_eq!(status, 200);
        assert_eq!(
            ui_rx.recv().await.unwrap(),
            UiAction::SetLayout {
                layout: "reader".into()
            }
        );

        // 4. Selection truncation stays <= 16 KiB on a valid UTF-8 boundary.
        let ctx_body = json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": { "name": "byndery_get_active_context", "arguments": {} }
        })
        .to_string();
        let (status, resp_body) = send_raw_http(
            port,
            &post_request(
                port,
                "/mcp",
                &format!("127.0.0.1:{port}"),
                Some(&token),
                None,
                &ctx_body,
            ),
        )
        .await;
        assert_eq!(status, 200);
        let ctx_val: Value = serde_json::from_str(&resp_body).unwrap();
        let inner: Value =
            serde_json::from_str(ctx_val["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert!(inner["selection"]["text"].as_str().unwrap().len() <= MAX_SELECTION_BYTES);

        server.shutdown();
        assert!(!discovery.exists());
    }

    #[test]
    fn loopback_host_validation_rejects_evil_suffixes_and_bad_ports() {
        assert!(is_allowed_loopback_host("localhost"));
        assert!(is_allowed_loopback_host("LOCALHOST:3000"));
        assert!(is_allowed_loopback_host("127.0.0.1"));
        assert!(is_allowed_loopback_host("127.0.0.1:65535"));
        assert!(is_allowed_loopback_host("[::1]"));
        assert!(is_allowed_loopback_host("[::1]:8080"));

        assert!(!is_allowed_loopback_host("[::1].evil.com"));
        assert!(!is_allowed_loopback_host("[::1].evil.com:80"));
        assert!(!is_allowed_loopback_host("localhost.evil.com"));
        assert!(!is_allowed_loopback_host("127.0.0.1.evil.com"));
        assert!(!is_allowed_loopback_host("127.0.0.1:abc"));
        assert!(!is_allowed_loopback_host("127.0.0.1:99999"));
        assert!(!is_allowed_loopback_host("[::1]:"));
        assert!(!is_allowed_loopback_host(""));
    }

    #[tokio::test]
    async fn mcp_server_rejects_ipv6_evil_host_and_duplicate_security_headers() {
        let discovery = std::env::temp_dir().join(format!(
            "byndery-mcp-sec-{}.json",
            uuid::Uuid::new_v4()
        ));
        let (hub, _ui_rx) = IntegrationHub::with_workspace(Some("/repo".into()));
        let mut server = McpServer::start(hub, discovery.clone()).await.unwrap();
        let port = server.port();
        let token = server.token().to_string();
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string();

        // 1. `[::1].evil.com` MUST be rejected with 403.
        let (status, _) = send_raw_http(
            port,
            &post_request(port, "/mcp", "[::1].evil.com", Some(&token), None, &body),
        )
        .await;
        assert_eq!(status, 403);

        // 2. Duplicate Host header -> 400.
        let dup_host = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nHost: evil.com\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let (status, _) = send_raw_http(port, &dup_host).await;
        assert_eq!(status, 400);

        // 3. Duplicate Origin header -> 400.
        let dup_origin = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nOrigin: https://evil.com\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let (status, _) = send_raw_http(port, &dup_origin).await;
        assert_eq!(status, 400);

        // 4. Duplicate Content-Length header -> 400.
        let dup_cl = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\nContent-Length: 0\r\n\r\n{body}",
            body.len()
        );
        let (status, _) = send_raw_http(port, &dup_cl).await;
        assert_eq!(status, 400);

        server.shutdown();
        assert!(!discovery.exists());
    }

    #[tokio::test]
    async fn mcp_open_file_and_diff_resolve_relative_paths_and_base_ref() {
        let repo = std::env::temp_dir().join(format!(
            "byndery-mcp-git-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(repo.join("src")).unwrap();
        let file = repo.join("src").join("demo.txt");
        std::fs::write(&file, "head-line\n").unwrap();

        // Initialize a small git repo with a committed HEAD version and a staged index version.
        let run_git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .arg("-C")
                .arg(&repo)
                .args(args)
                .status()
                .expect("git must be available");
            assert!(status.success(), "git {:?} failed", args);
        };
        run_git(&["init", "-q"]);
        run_git(&["config", "user.email", "test@example.com"]);
        run_git(&["config", "user.name", "Test"]);
        run_git(&["add", "src/demo.txt"]);
        run_git(&["commit", "-q", "-m", "init"]);

        // Stage a modified index version, then modify working tree further.
        std::fs::write(&file, "index-line\n").unwrap();
        run_git(&["add", "src/demo.txt"]);
        std::fs::write(&file, "worktree-line\n").unwrap();

        let discovery = repo.join("mcp.json");
        let (hub, mut ui_rx) =
            IntegrationHub::with_workspace(Some(repo.to_string_lossy().into_owned()));
        let mut server = McpServer::start(hub, discovery.clone()).await.unwrap();
        let port = server.port();
        let token = server.token().to_string();

        // 1. Relative path in byndery_open_file resolves against primary_workspace().
        let open_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "byndery_open_file",
                "arguments": { "path": "src/demo.txt", "line": 1 }
            }
        })
        .to_string();
        let (status, _) = send_raw_http(
            port,
            &post_request(port, "/mcp", &format!("127.0.0.1:{port}"), Some(&token), None, &open_body),
        )
        .await;
        assert_eq!(status, 200);
        match ui_rx.recv().await.unwrap() {
            UiAction::OpenFile(req) => {
                assert_eq!(PathBuf::from(&req.file_path), file);
            }
            other => panic!("expected OpenFile, got {other:?}"),
        }

        // 2. Relative path + base_ref = "HEAD" reads HEAD snapshot into old_file_path and worktree into new_file_contents.
        let diff_head = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "byndery_open_diff",
                "arguments": { "path": "src/demo.txt", "base_ref": "HEAD" }
            }
        })
        .to_string();
        let (status, _) = send_raw_http(
            port,
            &post_request(port, "/mcp", &format!("127.0.0.1:{port}"), Some(&token), None, &diff_head),
        )
        .await;
        assert_eq!(status, 200);
        match ui_rx.recv().await.unwrap() {
            UiAction::OpenDiff(req) => {
                assert_eq!(PathBuf::from(&req.new_file_path), file);
                assert_eq!(req.new_file_contents, "worktree-line\n");
                assert_eq!(std::fs::read_to_string(&req.old_file_path).unwrap(), "head-line\n");
                let _ = std::fs::remove_file(&req.old_file_path);
            }
            other => panic!("expected OpenDiff, got {other:?}"),
        }

        // 3. Relative path + base_ref = "index" reads staged index snapshot.
        let diff_index = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "byndery_open_diff",
                "arguments": { "path": "src/demo.txt", "base_ref": "index" }
            }
        })
        .to_string();
        let (status, _) = send_raw_http(
            port,
            &post_request(port, "/mcp", &format!("127.0.0.1:{port}"), Some(&token), None, &diff_index),
        )
        .await;
        assert_eq!(status, 200);
        match ui_rx.recv().await.unwrap() {
            UiAction::OpenDiff(req) => {
                assert_eq!(std::fs::read_to_string(&req.old_file_path).unwrap(), "index-line\n");
                assert_eq!(req.new_file_contents, "worktree-line\n");
                let _ = std::fs::remove_file(&req.old_file_path);
            }
            other => panic!("expected OpenDiff, got {other:?}"),
        }

        server.shutdown();
        let _ = std::fs::remove_dir_all(&repo);
    }
}
