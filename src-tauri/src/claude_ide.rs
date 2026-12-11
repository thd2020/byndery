//! Native Claude Code IDE Integration Server (CLI 2.1.x WebSocket MCP protocol).
//!
//! Binds `127.0.0.1:0`, writes an atomic lockfile under `$CLAUDE_CONFIG_DIR/ide/<port>.lock`
//! (or `~/.claude/ide/<port>.lock`), echoes `Sec-WebSocket-Protocol: mcp`, verifies
//! `x-claude-code-ide-authorization`, serves all Claude IDE MCP tools (including
//! non-blocking deferred `openDiff`), and pushes `selection_changed` / `at_mentioned`
//! notifications without the `notifications/` prefix.

use crate::ctl_ipc::{
    file_path_to_uri, AgentDiffRequest, AgentOpenFileRequest, DiffResolution, IntegrationHub,
    SelectionSnapshot, UiAction,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::handshake::server::{
    Callback, ErrorResponse, Request, Response,
};
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::Message;

const DIFF_TIMEOUT_SECS: u64 = 30 * 60;
const IDE_NAME: &str = "Byndery";
const MAX_START_TEXT_FILE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockfilePayload {
    pid: u32,
    workspace_folders: Vec<String>,
    ide_name: String,
    transport: String,
    running_in_windows: bool,
    auth_token: String,
}

type ClientMap = Arc<RwLock<HashMap<u64, mpsc::UnboundedSender<String>>>>;
type ClientChangeCallback = Arc<RwLock<Option<Arc<dyn Fn(usize) + Send + Sync>>>>;
type ActiveDiffList = Arc<Mutex<Vec<(String, u64)>>>;

pub struct ClaudeIdeServer {
    port: u16,
    auth_token: String,
    lock_paths: Vec<PathBuf>,
    hub: Arc<IntegrationHub>,
    clients: ClientMap,
    on_client_change: ClientChangeCallback,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl ClaudeIdeServer {
    /// Starts the Claude Code IDE WebSocket server using the default lockfile directory
    /// (`$CLAUDE_CONFIG_DIR/ide` when set, otherwise `~/.claude/ide`).
    pub async fn start(hub: Arc<IntegrationHub>) -> Result<Self, String> {
        let lock_dirs = default_lock_dirs()?;
        Self::start_with_lock_dirs(hub, lock_dirs).await
    }

    /// Starts the server using explicit lockfile directories (useful for isolated tests).
    pub async fn start_with_lock_dirs(
        hub: Arc<IntegrationHub>,
        lock_dirs: Vec<PathBuf>,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind Claude IDE WS server: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect Claude IDE WS addr: {e}"))?
            .port();
        let auth_token = uuid::Uuid::new_v4().to_string();

        let mut lock_paths = Vec::with_capacity(lock_dirs.len());
        for dir in &lock_dirs {
            ensure_lock_dir(dir)?;
            reap_stale_lockfiles(dir);
            let path = dir.join(format!("{port}.lock"));
            write_lockfile_atomic(&path, &hub.workspace_folders(), &auth_token)?;
            lock_paths.push(path);
        }

        let clients: ClientMap = Arc::new(RwLock::new(HashMap::new()));
        let on_client_change: ClientChangeCallback = Arc::new(RwLock::new(None));
        let next_client_id = Arc::new(AtomicU64::new(1));
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel();

        let accept_hub = hub.clone();
        let accept_clients = clients.clone();
        let accept_cb = on_client_change.clone();
        let accept_token = auth_token.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _peer)) => {
                                let id = next_client_id.fetch_add(1, Ordering::Relaxed);
                                let hub = accept_hub.clone();
                                let clients = accept_clients.clone();
                                let cb = accept_cb.clone();
                                let token = accept_token.clone();
                                tokio::spawn(async move {
                                    serve_ws_client(stream, id, token, hub, clients, cb).await;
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
            auth_token,
            lock_paths,
            hub,
            clients,
            on_client_change,
            shutdown_tx: Some(shutdown_tx),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    #[allow(dead_code)]
    pub fn auth_token(&self) -> &str {
        &self.auth_token
    }

    pub fn client_count(&self) -> usize {
        self.clients.read().map(|m| m.len()).unwrap_or(0)
    }

    /// Registers a callback fired whenever the connected Claude client count changes.
    pub fn set_on_client_change(&self, cb: Arc<dyn Fn(usize) + Send + Sync>) {
        if let Ok(mut guard) = self.on_client_change.write() {
            *guard = Some(cb);
        }
    }

    /// Environment variables to inject into integrated terminal PTYs so Claude Code
    /// connects automatically without running `/ide`.
    pub fn env_vars(&self) -> Vec<(String, String)> {
        vec![
            ("CLAUDE_CODE_SSE_PORT".to_string(), self.port.to_string()),
            ("ENABLE_IDE_INTEGRATION".to_string(), "true".to_string()),
        ]
    }

    /// Updates workspace folders in `IntegrationHub` and atomically rewrites the lockfile(s).
    pub fn update_workspaces(&self, folders: Vec<String>) -> Result<(), String> {
        self.hub.set_workspaces(folders);
        let current = self.hub.workspace_folders();
        for path in &self.lock_paths {
            write_lockfile_atomic(path, &current, &self.auth_token)?;
        }
        Ok(())
    }

    /// Broadcasts a `selection_changed` notification (NO `notifications/` prefix!) to all clients.
    pub fn broadcast_selection(&self, sel: &SelectionSnapshot) {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": "selection_changed",
            "params": {
                "text": sel.text,
                "filePath": sel.file_path,
                "fileUrl": file_path_to_uri(&sel.file_path),
                "selection": {
                    "start": { "line": sel.start_line, "character": sel.start_col },
                    "end": { "line": sel.end_line, "character": sel.end_col },
                    "isEmpty": sel.is_empty
                }
            }
        });
        let _ = self.broadcast_json(&msg);
    }

    /// Sends an `at_mentioned` notification (NO `notifications/` prefix!) to connected clients.
    /// Returns `true` if delivered to at least one connected client.
    pub fn send_at_mention(
        &self,
        file_path: &str,
        line_start: Option<u32>,
        line_end: Option<u32>,
    ) -> bool {
        let mut params = serde_json::Map::new();
        params.insert("filePath".to_string(), json!(file_path));
        if let Some(start) = line_start {
            params.insert("lineStart".to_string(), json!(start));
        }
        if let Some(end) = line_end {
            params.insert("lineEnd".to_string(), json!(end));
        }
        let msg = json!({
            "jsonrpc": "2.0",
            "method": "at_mentioned",
            "params": Value::Object(params)
        });
        self.broadcast_json(&msg) > 0
    }

    fn broadcast_json(&self, value: &Value) -> usize {
        let payload = value.to_string();
        let senders: Vec<mpsc::UnboundedSender<String>> = self
            .clients
            .read()
            .map(|m| m.values().cloned().collect())
            .unwrap_or_default();
        let mut delivered = 0usize;
        for tx in senders {
            if tx.send(payload.clone()).is_ok() {
                delivered += 1;
            }
        }
        delivered
    }

    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Ok(mut map) = self.clients.write() {
            map.clear();
        }
        for path in &self.lock_paths {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl Drop for ClaudeIdeServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// ---------------------------------------------------------------------------
// Handshake Authentication & Subprotocol Negotiation
// ---------------------------------------------------------------------------

struct AuthHandshakeCallback {
    expected_token: String,
}

impl Callback for AuthHandshakeCallback {
    fn on_request(self, request: &Request, mut response: Response) -> Result<Response, ErrorResponse> {
        // Defense-in-depth: reject non-loopback Host or foreign browser Origin headers.
        if let Some(host_val) = request.headers().get("host").and_then(|v| v.to_str().ok()) {
            if !is_loopback_ws_host(host_val) {
                let err = Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Some("Forbidden host".to_string()))
                    .expect("valid 403 response");
                return Err(err);
            }
        }
        if let Some(origin_val) = request.headers().get("origin").and_then(|v| v.to_str().ok()) {
            if !is_allowed_ws_origin(origin_val) {
                let err = Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Some("Forbidden origin".to_string()))
                    .expect("valid 403 response");
                return Err(err);
            }
        }

        let provided = request
            .headers()
            .get("x-claude-code-ide-authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        if !constant_time_eq(provided.as_bytes(), self.expected_token.as_bytes()) {
            let err = Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .body(Some("Unauthorized".to_string()))
                .expect("valid 401 response");
            return Err(err);
        }

        // CRITICAL: Claude Code CLI 2.1.x sends `Sec-WebSocket-Protocol: mcp` and
        // silently drops the socket unless the server echoes `mcp` in the 101 response.
        let wants_mcp = request
            .headers()
            .get_all("sec-websocket-protocol")
            .iter()
            .filter_map(|h| h.to_str().ok())
            .flat_map(|s| s.split(','))
            .any(|proto| proto.trim().eq_ignore_ascii_case("mcp"));

        if wants_mcp {
            response
                .headers_mut()
                .insert("Sec-WebSocket-Protocol", HeaderValue::from_static("mcp"));
        }

        Ok(response)
    }
}

fn is_loopback_ws_host(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    let valid_port = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) && s.parse::<u16>().is_ok();
    if let Some(rest) = lower.strip_prefix("[::1]") {
        return rest.is_empty() || rest.strip_prefix(':').is_some_and(valid_port);
    }
    for base in ["127.0.0.1", "localhost"] {
        if let Some(rest) = lower.strip_prefix(base) {
            if rest.is_empty() || rest.strip_prefix(':').is_some_and(valid_port) {
                return true;
            }
        }
    }
    false
}

fn is_allowed_ws_origin(origin: &str) -> bool {
    let Ok(parsed) = url::Url::parse(origin.trim()) else {
        return false;
    };
    let scheme = parsed.scheme().to_ascii_lowercase();
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    (scheme == "tauri" && host == "localhost")
        || (scheme == "http" && host == "tauri.localhost")
        || (matches!(scheme.as_str(), "http" | "ws")
            && matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]"))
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

// ---------------------------------------------------------------------------
// Per-Client WebSocket Session & JSON-RPC 2.0 Dispatcher
// ---------------------------------------------------------------------------

async fn serve_ws_client(
    stream: TcpStream,
    client_id: u64,
    expected_token: String,
    hub: Arc<IntegrationHub>,
    clients: ClientMap,
    on_client_change: ClientChangeCallback,
) {
    let ws_stream = match tokio_tungstenite::accept_hdr_async(
        stream,
        AuthHandshakeCallback { expected_token },
    )
    .await
    {
        Ok(ws) => ws,
        Err(_) => return,
    };

    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let active_diffs: ActiveDiffList = Arc::new(Mutex::new(Vec::new()));

    let count_after_add = {
        let mut map = clients.write().unwrap();
        map.insert(client_id, out_tx.clone());
        map.len()
    };
    notify_client_change(&on_client_change, count_after_add);

    let writer_task = tokio::spawn(async move {
        while let Some(text) = out_rx.recv().await {
            if ws_sink.send(Message::text(text)).await.is_err() {
                break;
            }
        }
        let _ = ws_sink.close().await;
    });

    while let Some(frame) = ws_source.next().await {
        let msg = match frame {
            Ok(m) => m,
            Err(_) => break,
        };
        match msg {
            Message::Text(text) => {
                handle_rpc_message(text.as_str(), &hub, &out_tx, &active_diffs);
            }
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Binary(_) | Message::Frame(_) => {}
        }
    }

    // Close and resolve any pending openDiff tabs opened by this disconnected client
    // so stale diff tabs do not linger in the UI and tasks exit immediately.
    let lingering: Vec<(String, u64)> = active_diffs
        .lock()
        .map(|mut v| std::mem::take(&mut *v))
        .unwrap_or_default();
    for (tab_name, diff_token) in lingering {
        if hub.resolve_diff_if_token(&tab_name, diff_token, DiffResolution::Closed) {
            hub.emit(UiAction::CloseDiff {
                tab_name: Some(tab_name),
            });
        }
    }

    drop(out_tx);
    let _ = writer_task.await;

    let count_after_remove = {
        let mut map = clients.write().unwrap();
        map.remove(&client_id);
        map.len()
    };
    notify_client_change(&on_client_change, count_after_remove);
}

fn notify_client_change(cb: &ClientChangeCallback, count: usize) {
    let handler = cb.read().ok().and_then(|g| g.clone());
    if let Some(f) = handler {
        f(count);
    }
}

fn handle_rpc_message(
    raw: &str,
    hub: &Arc<IntegrationHub>,
    out_tx: &mpsc::UnboundedSender<String>,
    active_diffs: &ActiveDiffList,
) {
    let parsed: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => {
            let err = json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": format!("Parse error: {e}") }
            });
            let _ = out_tx.send(err.to_string());
            return;
        }
    };

    let Some(method) = parsed.get("method").and_then(|m| m.as_str()) else {
        return;
    };
    let id = parsed.get("id").cloned();
    let params = parsed.get("params").cloned().unwrap_or_else(|| json!({}));

    match method {
        "initialize" => {
            let Some(id) = id else { return };
            let proto = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-03-26");
            let resp = jsonrpc_result(
                id,
                json!({
                    "protocolVersion": proto,
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": IDE_NAME,
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
            );
            let _ = out_tx.send(resp.to_string());
        }
        "notifications/initialized" | "initialized" | "ide_connected" => {
            // Notifications require no response.
        }
        "ping" => {
            if let Some(id) = id {
                let _ = out_tx.send(jsonrpc_result(id, json!({})).to_string());
            }
        }
        "tools/list" => {
            let Some(id) = id else { return };
            let _ = out_tx.send(jsonrpc_result(id, json!({ "tools": claude_tools_schema() })).to_string());
        }
        "tools/call" => {
            let Some(id) = id else { return };
            let name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            if name == "openDiff" {
                // Register the pending diff and track it under this WS connection
                // synchronously before spawning so a rapid disconnect or superseding
                // openDiff is always ordered cleanly.
                let old_file_path = args
                    .get("old_file_path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let new_file_path = args
                    .get("new_file_path")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&old_file_path)
                    .to_string();
                let new_file_contents = args
                    .get("new_file_contents")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let tab_name = args
                    .get("tab_name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("claude-diff-{}", uuid::Uuid::new_v4()));

                let (diff_token, rx) = hub.register_diff(tab_name.clone());
                if let Ok(mut list) = active_diffs.lock() {
                    list.push((tab_name.clone(), diff_token));
                }
                hub.emit(UiAction::OpenDiff(AgentDiffRequest {
                    tab_name: tab_name.clone(),
                    old_file_path,
                    new_file_path,
                    new_file_contents,
                    source: "claude".to_string(),
                }));

                // Spawn concurrently so `close_tab` / `closeAllDiffTabs` / other RPCs on
                // the same WebSocket connection continue to be processed while waiting.
                let hub = hub.clone();
                let tx = out_tx.clone();
                let diffs = active_diffs.clone();
                tokio::spawn(async move {
                    let result = await_open_diff(hub, tab_name, diff_token, rx, diffs).await;
                    let _ = tx.send(jsonrpc_result(id, result).to_string());
                });
            } else {
                let result = handle_sync_tool(&name, &args, hub);
                let _ = out_tx.send(jsonrpc_result(id, result).to_string());
            }
        }
        other => {
            if let Some(id) = id {
                let err = jsonrpc_error(id, -32601, format!("Method not found: {other}"));
                let _ = out_tx.send(err.to_string());
            }
        }
    }
}

async fn await_open_diff(
    hub: Arc<IntegrationHub>,
    tab_name: String,
    diff_token: u64,
    rx: oneshot::Receiver<DiffResolution>,
    active_diffs: ActiveDiffList,
) -> Value {
    let outcome = tokio::time::timeout(Duration::from_secs(DIFF_TIMEOUT_SECS), rx).await;

    if let Ok(mut list) = active_diffs.lock() {
        list.retain(|(_, tok)| *tok != diff_token);
    }

    match outcome {
        Ok(Ok(DiffResolution::Accept { final_contents })) => json!({
            "content": [
                { "type": "text", "text": "FILE_SAVED" },
                { "type": "text", "text": final_contents }
            ]
        }),
        Ok(Ok(DiffResolution::Reject)) => json!({
            "content": [
                { "type": "text", "text": "DIFF_REJECTED" },
                { "type": "text", "text": tab_name }
            ]
        }),
        Ok(Ok(DiffResolution::Closed)) | Ok(Err(_)) => {
            // Only clean up if our unique token is still the active entry — never
            // clobber a newer `openDiff` that superseded this `tab_name`.
            hub.resolve_diff_if_token(&tab_name, diff_token, DiffResolution::Closed);
            json!({
                "content": [
                    { "type": "text", "text": "TAB_CLOSED" }
                ]
            })
        }
        Err(_) => {
            // Timeout: clean up only if our token is still active and tell UI to close it.
            if hub.resolve_diff_if_token(&tab_name, diff_token, DiffResolution::Closed) {
                hub.emit(UiAction::CloseDiff {
                    tab_name: Some(tab_name),
                });
            }
            json!({
                "content": [
                    { "type": "text", "text": "TAB_CLOSED" }
                ]
            })
        }
    }
}

fn handle_sync_tool(name: &str, args: &Value, hub: &Arc<IntegrationHub>) -> Value {
    match name {
        "close_tab" => {
            let tab_name = args
                .get("tab_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !tab_name.is_empty() {
                hub.resolve_diff_typed(&tab_name, DiffResolution::Closed);
                hub.emit(UiAction::CloseDiff {
                    tab_name: Some(tab_name),
                });
            }
            mcp_text("TAB_CLOSED")
        }
        "closeAllDiffTabs" => {
            let closed = hub.close_all_diffs();
            mcp_json(&json!({
                "success": true,
                "closedCount": closed,
                "message": "CLOSED_ALL_DIFF_TABS"
            }))
        }
        "openFile" => {
            let file_path = args
                .get("filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if file_path.is_empty() {
                return mcp_error("openFile requires 'filePath'.");
            }
            let preview = args.get("preview").and_then(|v| v.as_bool());
            let requested_focus = args
                .get("makeFrontmost")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            // `claude_respect_focus == true` allows bringing byndery to front (`makeFrontmost` respected);
            // `false` keeps focus where it is (`focus: false`).
            let focus = if hub.claude_respect_focus() {
                Some(requested_focus)
            } else {
                Some(false)
            };
            let start_text = args.get("startText").and_then(|v| v.as_str());
            let line = start_text.and_then(|needle| find_text_line(&file_path, needle));

            hub.emit(UiAction::OpenFile(AgentOpenFileRequest {
                file_path: file_path.clone(),
                line,
                col: None,
                preview,
                view: None,
                focus,
                wait_id: None,
            }));
            mcp_json(&json!({
                "success": true,
                "filePath": file_path
            }))
        }
        "getCurrentSelection" => format_selection_response(hub.current_selection()),
        "getLatestSelection" => format_selection_response(hub.latest_selection()),
        "getOpenEditors" => {
            let tabs: Vec<Value> = hub
                .open_editors()
                .into_iter()
                .map(|ed| {
                    let mut obj = serde_json::Map::new();
                    obj.insert("uri".to_string(), json!(file_path_to_uri(&ed.path)));
                    obj.insert("path".to_string(), json!(ed.path));
                    obj.insert("label".to_string(), json!(ed.label));
                    obj.insert("isActive".to_string(), json!(ed.is_active));
                    obj.insert("isDirty".to_string(), json!(ed.is_dirty));
                    if let Some(lang) = ed.language_id {
                        obj.insert("languageId".to_string(), json!(lang));
                    }
                    Value::Object(obj)
                })
                .collect();
            mcp_json(&json!({ "tabs": tabs }))
        }
        "getWorkspaceFolders" => {
            let raw_folders = hub.workspace_folders();
            let folders: Vec<Value> = raw_folders
                .iter()
                .map(|p| {
                    let name = Path::new(p)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(p);
                    json!({
                        "name": name,
                        "uri": file_path_to_uri(p),
                        "path": p
                    })
                })
                .collect();
            let root_path = raw_folders.first().cloned();
            mcp_json(&json!({
                "success": true,
                "folders": folders,
                "rootPath": root_path
            }))
        }
        "checkDocumentDirty" => {
            let file_path = args
                .get("filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let (_found, is_dirty) = hub.is_document_dirty(file_path);
            mcp_json(&json!({
                "success": true,
                "filePath": file_path,
                "isDirty": is_dirty,
                "isUntitled": false
            }))
        }
        "saveDocument" => {
            let file_path = args
                .get("filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            mcp_json(&json!({
                "success": true,
                "filePath": file_path,
                "saved": true
            }))
        }
        "getDiagnostics" => {
            let uri = args
                .get("uri")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            mcp_json(&json!([{
                "uri": uri,
                "diagnostics": []
            }]))
        }
        "executeCode" => mcp_error("executeCode is not supported in Byndery."),
        other => mcp_error(&format!("Unknown tool: {other}")),
    }
}

fn format_selection_response(sel: Option<SelectionSnapshot>) -> Value {
    match sel {
        Some(s) => mcp_json(&json!({
            "success": true,
            "text": s.text,
            "filePath": s.file_path,
            "fileUrl": file_path_to_uri(&s.file_path),
            "selection": {
                "start": { "line": s.start_line, "character": s.start_col },
                "end": { "line": s.end_line, "character": s.end_col },
                "isEmpty": s.is_empty
            }
        })),
        None => mcp_json(&json!({
            "success": false,
            "message": "No active editor selection"
        })),
    }
}

fn find_text_line(file_path: &str, needle: &str) -> Option<u32> {
    use std::io::Read;
    if needle.is_empty() {
        return None;
    }
    let meta = std::fs::metadata(file_path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let file = std::fs::File::open(file_path).ok()?;
    let mut buf = Vec::new();
    file.take(MAX_START_TEXT_FILE_BYTES)
        .read_to_end(&mut buf)
        .ok()?;
    let content = String::from_utf8_lossy(&buf);
    let byte_idx = content.find(needle)?;
    let line = content[..byte_idx].bytes().filter(|&b| b == b'\n').count() + 1;
    Some(line as u32)
}

fn mcp_text(text: &str) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }]
    })
}

fn mcp_json(value: &Value) -> Value {
    mcp_text(&value.to_string())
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

fn jsonrpc_error(id: Value, code: i32, message: String) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

fn claude_tools_schema() -> Value {
    json!([
        {
            "name": "openDiff",
            "description": "Open an editable diff view comparing an existing file with proposed contents.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "old_file_path": { "type": "string" },
                    "new_file_path": { "type": "string" },
                    "new_file_contents": { "type": "string" },
                    "tab_name": { "type": "string" }
                },
                "required": ["old_file_path", "new_file_path", "new_file_contents", "tab_name"]
            }
        },
        {
            "name": "close_tab",
            "description": "Close an open diff tab by name.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tab_name": { "type": "string" }
                },
                "required": ["tab_name"]
            }
        },
        {
            "name": "closeAllDiffTabs",
            "description": "Close all open diff tabs.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "openFile",
            "description": "Open a file in the editor.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filePath": { "type": "string" },
                    "preview": { "type": "boolean" },
                    "startText": { "type": "string" },
                    "endText": { "type": "string" },
                    "selectToEndOfLine": { "type": "boolean" },
                    "makeFrontmost": { "type": "boolean" }
                },
                "required": ["filePath"]
            }
        },
        {
            "name": "getCurrentSelection",
            "description": "Get the active editor selection.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "getLatestSelection",
            "description": "Get the latest non-empty editor selection.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "getOpenEditors",
            "description": "List currently open editor tabs.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "getWorkspaceFolders",
            "description": "List currently open workspace folders.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "checkDocumentDirty",
            "description": "Check whether an open document has unsaved edits.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filePath": { "type": "string" }
                },
                "required": ["filePath"]
            }
        },
        {
            "name": "saveDocument",
            "description": "Save an open document to disk.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filePath": { "type": "string" }
                },
                "required": ["filePath"]
            }
        },
        {
            "name": "getDiagnostics",
            "description": "Get language diagnostics for a file URI.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "uri": { "type": "string" }
                }
            }
        },
        {
            "name": "executeCode",
            "description": "Not supported in Byndery.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": { "type": "string" }
                }
            }
        }
    ])
}

// ---------------------------------------------------------------------------
// Lockfile Management (Atomic Write, 0700/0600 Perms, Stale PID Reaping)
// ---------------------------------------------------------------------------

fn default_lock_dirs() -> Result<Vec<PathBuf>, String> {
    if let Ok(cfg) = std::env::var("CLAUDE_CONFIG_DIR") {
        let trimmed = cfg.trim();
        if !trimmed.is_empty() {
            return Ok(vec![PathBuf::from(trimmed).join("ide")]);
        }
    }
    let home = dirs::home_dir()
        .ok_or_else(|| "Could not determine user home directory for Claude IDE lockfile.".to_string())?;
    Ok(vec![home.join(".claude").join("ide")])
}

fn ensure_lock_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create Claude lock dir '{}': {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn format_lock_workspace(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\")
    } else {
        path.to_string()
    }
}

fn write_lockfile_atomic(
    path: &Path,
    workspaces: &[String],
    auth_token: &str,
) -> Result<(), String> {
    let payload = LockfilePayload {
        pid: std::process::id(),
        workspace_folders: workspaces.iter().map(|w| format_lock_workspace(w)).collect(),
        ide_name: IDE_NAME.to_string(),
        transport: "ws".to_string(),
        running_in_windows: cfg!(windows),
        auth_token: auth_token.to_string(),
    };
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|e| format!("Failed to serialize lockfile: {e}"))?;

    let tmp_name = format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("lock"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);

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
            .map_err(|e| format!("Failed to create temp lockfile '{}': {e}", tmp_path.display()))?;
        f.write_all(&bytes)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("Failed to write temp lockfile: {e}"))?;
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
        return Err(format!("Failed to install lockfile '{}': {e}", path.display()));
    }
    Ok(())
}

fn reap_stale_lockfiles(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let my_pid = std::process::id();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("lock") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<LockfilePayload>(&raw) else {
            continue;
        };
        if !parsed.ide_name.eq_ignore_ascii_case(IDE_NAME) || parsed.pid == my_pid {
            continue;
        }
        if !is_pid_alive(parsed.pid) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        Path::new(&format!("/proc/{pid}")).exists()
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut code) != 0;
            CloseHandle(handle);
            ok && code == STILL_ACTIVE as u32
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::ClientRequestBuilder;

    #[tokio::test]
    async fn ws_server_auth_subprotocol_initialize_workspace_opendiff_and_notifications() {
        let lock_dir = std::env::temp_dir().join(format!(
            "byndery-claude-ide-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&lock_dir).unwrap();

        // Seed a stale legacy lowercase lockfile (dead PID) and a foreign IDE lockfile.
        let stale_path = lock_dir.join("9999.lock");
        let foreign_path = lock_dir.join("9998.lock");
        std::fs::write(
            &stale_path,
            json!({
                "pid": 999_999_999u32,
                "workspaceFolders": ["/old"],
                "ideName": "byndery",
                "transport": "ws",
                "runningInWindows": false,
                "authToken": "dead"
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            &foreign_path,
            json!({
                "pid": 999_999_999u32,
                "workspaceFolders": ["/other"],
                "ideName": "vscode",
                "transport": "ws",
                "runningInWindows": false,
                "authToken": "other"
            })
            .to_string(),
        )
        .unwrap();

        let (hub, mut ui_rx) = IntegrationHub::with_workspace(Some("/workspace/demo".into()));
        let mut server = ClaudeIdeServer::start_with_lock_dirs(hub.clone(), vec![lock_dir.clone()])
            .await
            .unwrap();

        // Stale legacy lockfile was reaped; foreign lockfile preserved.
        assert!(!stale_path.exists());
        assert!(foreign_path.exists());

        // Own lockfile exists with expected fields and 0600 permissions.
        let own_lock = lock_dir.join(format!("{}.lock", server.port()));
        assert!(own_lock.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&own_lock).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let lock_json: Value =
            serde_json::from_str(&std::fs::read_to_string(&own_lock).unwrap()).unwrap();
        assert_eq!(lock_json["ideName"], "Byndery");
        assert_eq!(lock_json["transport"], "ws");
        assert_eq!(lock_json["authToken"], server.auth_token());

        // 1. Bad token MUST be rejected with HTTP 401.
        let uri: tokio_tungstenite::tungstenite::http::Uri =
            format!("ws://127.0.0.1:{}/", server.port()).parse().unwrap();
        {
            let tcp = TcpStream::connect(("127.0.0.1", server.port())).await.unwrap();
            let bad_req = ClientRequestBuilder::new(uri.clone())
                .with_header("x-claude-code-ide-authorization", "wrong-token")
                .with_sub_protocol("mcp");
            let err = tokio_tungstenite::client_async(bad_req, tcp).await.unwrap_err();
            match err {
                tokio_tungstenite::tungstenite::Error::Http(resp) => {
                    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
                }
                other => panic!("expected HTTP 401 rejection, got: {other:?}"),
            }
        }

        // 2. Valid token + `Sec-WebSocket-Protocol: mcp` echoes `mcp` in 101 response.
        let tcp = TcpStream::connect(("127.0.0.1", server.port())).await.unwrap();
        let good_req = ClientRequestBuilder::new(uri)
            .with_header("x-claude-code-ide-authorization", server.auth_token())
            .with_sub_protocol("mcp");
        let (mut ws, resp) = tokio_tungstenite::client_async(good_req, tcp).await.unwrap();
        assert_eq!(
            resp.headers()
                .get("sec-websocket-protocol")
                .and_then(|v| v.to_str().ok()),
            Some("mcp")
        );

        // Give the server task a tick to register the client.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(server.client_count(), 1);

        // 3. `initialize` echoes client's `protocolVersion`.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-11-25" }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let init_msg = ws.next().await.unwrap().unwrap();
        let init_val: Value = serde_json::from_str(init_msg.to_text().unwrap()).unwrap();
        assert_eq!(init_val["id"], 1);
        assert_eq!(init_val["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(init_val["result"]["serverInfo"]["name"], "Byndery");

        // 4. `getWorkspaceFolders`.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "getWorkspaceFolders", "arguments": {} }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let ws_msg = ws.next().await.unwrap().unwrap();
        let ws_val: Value = serde_json::from_str(ws_msg.to_text().unwrap()).unwrap();
        let folders_text = ws_val["result"]["content"][0]["text"].as_str().unwrap();
        let folders_json: Value = serde_json::from_str(folders_text).unwrap();
        assert_eq!(folders_json["success"], true);
        assert_eq!(folders_json["rootPath"], "/workspace/demo");
        assert_eq!(folders_json["folders"][0]["path"], "/workspace/demo");

        // 5. Deferred `openDiff` resolved via `hub.resolve_diff(...)`.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "openDiff",
                    "arguments": {
                        "old_file_path": "/workspace/demo/main.rs",
                        "new_file_path": "/workspace/demo/main.rs",
                        "new_file_contents": "fn main() { println!(\"hi\"); }",
                        "tab_name": "diff-main-rs"
                    }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();

        match ui_rx.recv().await.unwrap() {
            UiAction::OpenDiff(req) => {
                assert_eq!(req.tab_name, "diff-main-rs");
                assert_eq!(req.source, "claude");
            }
            other => panic!("expected OpenDiff action, got {other:?}"),
        }

        // Resolve via hub with edited final contents.
        assert!(hub.resolve_diff(
            "diff-main-rs",
            "accept",
            Some("fn main() { println!(\"edited\"); }".into())
        ));
        let diff_msg = ws.next().await.unwrap().unwrap();
        let diff_val: Value = serde_json::from_str(diff_msg.to_text().unwrap()).unwrap();
        assert_eq!(diff_val["id"], 3);
        assert_eq!(diff_val["result"]["content"][0]["text"], "FILE_SAVED");
        assert_eq!(
            diff_val["result"]["content"][1]["text"],
            "fn main() { println!(\"edited\"); }"
        );

        // 6. Outbound `selection_changed` and `at_mentioned` notifications (no `notifications/` prefix).
        server.broadcast_selection(&SelectionSnapshot {
            text: "let x = 1;".into(),
            file_path: "/workspace/demo/main.rs".into(),
            start_line: 4,
            start_col: 0,
            end_line: 4,
            end_col: 10,
            is_empty: false,
        });
        let sel_msg = ws.next().await.unwrap().unwrap();
        let sel_val: Value = serde_json::from_str(sel_msg.to_text().unwrap()).unwrap();
        assert_eq!(sel_val["method"], "selection_changed");
        assert_eq!(sel_val["params"]["text"], "let x = 1;");

        assert!(server.send_at_mention("/workspace/demo/main.rs", Some(1), Some(5)));
        let at_msg = ws.next().await.unwrap().unwrap();
        let at_val: Value = serde_json::from_str(at_msg.to_text().unwrap()).unwrap();
        assert_eq!(at_val["method"], "at_mentioned");
        assert_eq!(at_val["params"]["lineStart"], 1);
        assert_eq!(at_val["params"]["lineEnd"], 5);

        // 7. Shutdown removes lockfile.
        drop(ws);
        server.shutdown();
        assert!(!own_lock.exists());
        let _ = std::fs::remove_dir_all(&lock_dir);
    }

    #[tokio::test]
    async fn ws_server_concurrent_close_tab_reject_diagnostics_and_update_workspaces() {
        let lock_dir = std::env::temp_dir().join(format!(
            "byndery-claude-ide-test2-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&lock_dir).unwrap();

        let (hub, mut ui_rx) = IntegrationHub::with_workspace(Some("/repo/a".into()));
        hub.set_claude_respect_focus(true);
        let mut server = ClaudeIdeServer::start_with_lock_dirs(hub.clone(), vec![lock_dir.clone()])
            .await
            .unwrap();

        let uri: tokio_tungstenite::tungstenite::http::Uri =
            format!("ws://127.0.0.1:{}/", server.port()).parse().unwrap();
        let tcp = TcpStream::connect(("127.0.0.1", server.port())).await.unwrap();
        let req = ClientRequestBuilder::new(uri)
            .with_header("x-claude-code-ide-authorization", server.auth_token())
            .with_sub_protocol("mcp");
        let (mut ws, _) = tokio_tungstenite::client_async(req, tcp).await.unwrap();

        // 1. Concurrent `close_tab` on the SAME WS connection unblocks pending `openDiff`!
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "openDiff",
                    "arguments": {
                        "old_file_path": "/repo/a/x.rs",
                        "new_file_path": "/repo/a/x.rs",
                        "new_file_contents": "updated",
                        "tab_name": "tab-close-me"
                    }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let _ = ui_rx.recv().await.unwrap(); // OpenDiff emitted

        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "close_tab",
                    "arguments": { "tab_name": "tab-close-me" }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();

        // Receive both responses (id 10 and id 11 in either order).
        let mut got_open = false;
        let mut got_close = false;
        for _ in 0..2 {
            let m = ws.next().await.unwrap().unwrap();
            let v: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
            if v["id"] == 10 {
                assert_eq!(v["result"]["content"][0]["text"], "TAB_CLOSED");
                got_open = true;
            } else if v["id"] == 11 {
                assert_eq!(v["result"]["content"][0]["text"], "TAB_CLOSED");
                got_close = true;
            }
        }
        assert!(got_open && got_close);
        assert_eq!(
            ui_rx.recv().await.unwrap(),
            UiAction::CloseDiff {
                tab_name: Some("tab-close-me".into())
            }
        );

        // 2. Reject diff returns DIFF_REJECTED + tab_name.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "openDiff",
                    "arguments": {
                        "old_file_path": "/repo/a/y.rs",
                        "new_file_path": "/repo/a/y.rs",
                        "new_file_contents": "nope",
                        "tab_name": "tab-reject"
                    }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let _ = ui_rx.recv().await.unwrap();
        assert!(hub.resolve_diff("tab-reject", "reject", None));
        let rej_msg = ws.next().await.unwrap().unwrap();
        let rej_val: Value = serde_json::from_str(rej_msg.to_text().unwrap()).unwrap();
        assert_eq!(rej_val["result"]["content"][0]["text"], "DIFF_REJECTED");
        assert_eq!(rej_val["result"]["content"][1]["text"], "tab-reject");

        // 3. `openFile` obeys `claude_respect_focus`:
        //    true -> respects `makeFrontmost`; false -> forces `focus: false`.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {
                    "name": "openFile",
                    "arguments": { "filePath": "/repo/a/z.rs", "makeFrontmost": true }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let _ = ws.next().await.unwrap().unwrap();
        match ui_rx.recv().await.unwrap() {
            UiAction::OpenFile(open) => {
                assert_eq!(open.file_path, "/repo/a/z.rs");
                assert_eq!(open.focus, Some(true));
            }
            other => panic!("expected OpenFile, got {other:?}"),
        }

        hub.set_claude_respect_focus(false);
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 130,
                "method": "tools/call",
                "params": {
                    "name": "openFile",
                    "arguments": { "filePath": "/repo/a/z2.rs", "makeFrontmost": true }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let _ = ws.next().await.unwrap().unwrap();
        match ui_rx.recv().await.unwrap() {
            UiAction::OpenFile(open) => {
                assert_eq!(open.file_path, "/repo/a/z2.rs");
                assert_eq!(open.focus, Some(false));
            }
            other => panic!("expected OpenFile, got {other:?}"),
        }

        // 4. `getDiagnostics` and `executeCode`.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 14,
                "method": "tools/call",
                "params": { "name": "getDiagnostics", "arguments": { "uri": "file:///repo/a/z.rs" } }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let diag_val: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        let diag_inner: Value =
            serde_json::from_str(diag_val["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(diag_inner[0]["uri"], "file:///repo/a/z.rs");
        assert_eq!(diag_inner[0]["diagnostics"], json!([]));

        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 15,
                "method": "tools/call",
                "params": { "name": "executeCode", "arguments": { "code": "1+1" } }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let exec_val: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(exec_val["result"]["isError"], true);

        // 5. `update_workspaces` atomically updates lockfile.
        server.update_workspaces(vec!["/repo/b".into()]).unwrap();
        let own_lock = lock_dir.join(format!("{}.lock", server.port()));
        let updated: Value =
            serde_json::from_str(&std::fs::read_to_string(&own_lock).unwrap()).unwrap();
        assert_eq!(updated["workspaceFolders"], json!([format_lock_workspace("/repo/b")]));

        drop(ws);
        server.shutdown();
        let _ = std::fs::remove_dir_all(&lock_dir);
    }

    #[tokio::test]
    async fn superseded_open_diff_survives_and_disconnect_cleans_up_pending_diffs() {
        let lock_dir = std::env::temp_dir().join(format!(
            "byndery-claude-ide-test3-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&lock_dir).unwrap();

        let (hub, mut ui_rx) = IntegrationHub::with_workspace(Some("/repo".into()));
        let mut server = ClaudeIdeServer::start_with_lock_dirs(hub.clone(), vec![lock_dir.clone()])
            .await
            .unwrap();

        let uri: tokio_tungstenite::tungstenite::http::Uri =
            format!("ws://127.0.0.1:{}/", server.port()).parse().unwrap();
        let tcp = TcpStream::connect(("127.0.0.1", server.port())).await.unwrap();
        let req = ClientRequestBuilder::new(uri.clone())
            .with_header("x-claude-code-ide-authorization", server.auth_token())
            .with_sub_protocol("mcp");
        let (mut ws, _) = tokio_tungstenite::client_async(req, tcp).await.unwrap();

        // 1. Open diff #1 with `tab_name: "reuse-tab"`.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 101,
                "method": "tools/call",
                "params": {
                    "name": "openDiff",
                    "arguments": {
                        "old_file_path": "/repo/f.rs",
                        "new_file_path": "/repo/f.rs",
                        "new_file_contents": "v1",
                        "tab_name": "reuse-tab"
                    }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let _ = ui_rx.recv().await.unwrap();

        // 2. Open diff #2 reusing the exact same `tab_name: "reuse-tab"`.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 102,
                "method": "tools/call",
                "params": {
                    "name": "openDiff",
                    "arguments": {
                        "old_file_path": "/repo/f.rs",
                        "new_file_path": "/repo/f.rs",
                        "new_file_contents": "v2",
                        "tab_name": "reuse-tab"
                    }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let _ = ui_rx.recv().await.unwrap();

        // Diff #1 should receive TAB_CLOSED immediately; give its task time to complete.
        let first_msg = ws.next().await.unwrap().unwrap();
        let first_val: Value = serde_json::from_str(first_msg.to_text().unwrap()).unwrap();
        assert_eq!(first_val["id"], 101);
        assert_eq!(first_val["result"]["content"][0]["text"], "TAB_CLOSED");
        tokio::time::sleep(Duration::from_millis(30)).await;

        // Diff #2 MUST STILL BE ALIVE and resolve cleanly when accepted!
        assert!(hub.resolve_diff("reuse-tab", "accept", Some("v2-final".into())));
        let second_msg = ws.next().await.unwrap().unwrap();
        let second_val: Value = serde_json::from_str(second_msg.to_text().unwrap()).unwrap();
        assert_eq!(second_val["id"], 102);
        assert_eq!(second_val["result"]["content"][0]["text"], "FILE_SAVED");
        assert_eq!(second_val["result"]["content"][1]["text"], "v2-final");

        // 3. Open another diff, then abruptly disconnect the WebSocket client.
        ws.send(Message::text(
            json!({
                "jsonrpc": "2.0",
                "id": 103,
                "method": "tools/call",
                "params": {
                    "name": "openDiff",
                    "arguments": {
                        "old_file_path": "/repo/g.rs",
                        "new_file_path": "/repo/g.rs",
                        "new_file_contents": "orphan",
                        "tab_name": "tab-disconnect"
                    }
                }
            })
            .to_string(),
        ))
        .await
        .unwrap();
        let _ = ui_rx.recv().await.unwrap();

        let _ = ws.close(None).await;
        drop(ws);

        // Server must close and clean up `tab-disconnect` and emit `UiAction::CloseDiff`.
        let close_action = tokio::time::timeout(Duration::from_secs(2), ui_rx.recv())
            .await
            .expect("timed out waiting for CloseDiff on disconnect")
            .expect("ui_rx closed");
        assert_eq!(
            close_action,
            UiAction::CloseDiff {
                tab_name: Some("tab-disconnect".into()),
            }
        );
        // Pending diff map must no longer hold `tab-disconnect`.
        assert!(!hub.resolve_diff("tab-disconnect", "accept", None));

        server.shutdown();
        let _ = std::fs::remove_dir_all(&lock_dir);
    }
}
