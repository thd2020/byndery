//! Lazy loopback HTTP/1.1 static asset server for Optional Office Editor packs
//! (`office-univer-sheets`, `office-umo-editor`, `office-pptist`).
//!
//! Security guarantees (modeled after `mcp_server.rs`):
//! - Binds strictly to `127.0.0.1:0` only on first request (lazy start).
//! - Requires a 256-bit random per-session token in the URL path
//!   `/s/<token>/<pack-id>/<rel-path>` compared in constant time.
//! - Rejects any HTTP method other than `GET` / `HEAD` (`405`).
//! - Enforces strict `Host` header check (`127.0.0.1:<port>` or `localhost:<port>`)
//!   to prevent DNS rebinding.
//! - Serves ONLY installed, healthy `PackKind::OfficeEditor` packs — never
//!   `msys2-zsh`, fonts, or arbitrary filesystem paths.
//! - Rejects path traversal (`..`, backslashes, drive prefixes, NULs, percent-encoded
//!   traversal), canonicalizes to verify strict prefix containment inside `pack_dir`,
//!   and blocks symlink escapes.
//! - Sends `X-Content-Type-Options: nosniff` on every response and a strict
//!   offline-enforcing CSP header on `.html` responses.

use crate::packs::{sanitize_rel_path, PackManager};
use crate::paths::Dirs;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

const MAX_HEADER_BYTES: usize = 32 * 1024;
const IO_TIMEOUT_SECS: u64 = 15;
const KEEP_ALIVE_IDLE_SECS: u64 = 10;
const MAX_STATIC_FILE_BYTES: u64 = 128 * 1024 * 1024; // 128 MiB cap per asset

pub const IFRAME_OFFLINE_CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self' data: blob:; media-src 'self' data: blob:;";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OfficePackEndpoint {
    pub url: String,
    pub origin: String,
    pub pack_id: String,
    pub version: String,
}

pub struct OfficeServer {
    port: u16,
    token: String,
    dirs: Dirs,
    packs: Arc<PackManager>,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl OfficeServer {
    /// Starts the local loopback HTTP/1.1 server on `127.0.0.1:0` with a fresh
    /// 256-bit session token.
    pub async fn start(dirs: Dirs, packs: Arc<PackManager>) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to bind Office extension server: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect Office extension server address: {e}"))?
            .port();
        // 256-bit random session token using two UUID v4 values.
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );

        let (shutdown_tx, mut shutdown_rx) = oneshot::channel();
        let serve_dirs = dirs.clone();
        let serve_packs = packs.clone();
        let serve_token = token.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        match accepted {
                            Ok((stream, _addr)) => {
                                let d = serve_dirs.clone();
                                let p = serve_packs.clone();
                                let tok = serve_token.clone();
                                tokio::spawn(async move {
                                    handle_connection(stream, port, &tok, &d, &p).await;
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
            dirs,
            packs,
            shutdown_tx: Some(shutdown_tx),
        })
    }

    #[cfg(test)]
    pub fn port(&self) -> u16 {
        self.port
    }

    #[cfg(test)]
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Validates that `pack_id` is an installed, healthy `PackKind::OfficeEditor`
    /// pack and returns its authenticated loopback entry endpoint.
    pub fn endpoint_for_pack(&self, pack_id: &str) -> Result<OfficePackEndpoint, String> {
        let editor = self
            .packs
            .resolve_installed_office_editor(&self.dirs, pack_id)?;
        let origin = format!("http://127.0.0.1:{}", self.port);
        let url = format!(
            "{origin}/s/{}/{}/{}",
            self.token, editor.pack_id, editor.entry_html
        );
        Ok(OfficePackEndpoint {
            url,
            origin,
            pack_id: editor.pack_id,
            version: editor.version,
        })
    }

    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for OfficeServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// ---------------------------------------------------------------------------
// HTTP/1.1 Connection & Request Handling
// ---------------------------------------------------------------------------

struct HttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
}

enum ReadOutcome {
    Request(HttpRequest),
    CleanEof,
    Error(u16, &'static str),
}

async fn handle_connection(
    mut stream: TcpStream,
    listen_port: u16,
    expected_token: &str,
    dirs: &Dirs,
    packs: &Arc<PackManager>,
) {
    let mut first = true;
    loop {
        let timeout_secs = if first {
            IO_TIMEOUT_SECS
        } else {
            KEEP_ALIVE_IDLE_SECS
        };
        first = false;

        let req = match tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            read_http_request(&mut stream),
        )
        .await
        {
            Ok(ReadOutcome::Request(r)) => r,
            Ok(ReadOutcome::CleanEof) | Err(_) => return,
            Ok(ReadOutcome::Error(status, msg)) => {
                let _ = write_error_response(&mut stream, status, msg, &[], true).await;
                return;
            }
        };

        let close_conn = req
            .headers
            .get("connection")
            .map(|v| v.to_ascii_lowercase().contains("close"))
            .unwrap_or(false);

        let keep_going = dispatch_request(
            &mut stream,
            &req,
            listen_port,
            expected_token,
            dirs,
            packs,
            close_conn,
        )
        .await;

        if close_conn || !keep_going {
            return;
        }
    }
}

async fn dispatch_request(
    stream: &mut TcpStream,
    req: &HttpRequest,
    listen_port: u16,
    expected_token: &str,
    dirs: &Dirs,
    packs: &Arc<PackManager>,
    close_conn: bool,
) -> bool {
    // 1. Strictly GET or HEAD only.
    let is_head = match req.method.as_str() {
        "GET" => false,
        "HEAD" => true,
        _ => {
            let _ = write_error_response(
                stream,
                405,
                "Method Not Allowed",
                &[("Allow", "GET, HEAD")],
                true,
            )
            .await;
            return false;
        }
    };

    // 2. DNS rebinding protection: Host MUST be `127.0.0.1:<port>` or `localhost:<port>`.
    let host = req.headers.get("host").map(String::as_str).unwrap_or("");
    if !is_allowed_loopback_host(host, listen_port) {
        let _ = write_error_response(stream, 403, "Forbidden Host", &[], true).await;
        return false;
    }

    // 3. Parse `/s/<token>/<pack-id>/<rel-path>` (strip query string and fragment).
    let path_only = req
        .target
        .split(['?', '#'])
        .next()
        .unwrap_or(&req.target);

    let Some(after_s) = path_only.strip_prefix("/s/") else {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    };

    let Some((provided_token, rest)) = after_s.split_once('/') else {
        let _ = write_error_response(stream, 401, "Unauthorized", &[], true).await;
        return false;
    };

    // 4. Constant-time session token check.
    if !constant_time_eq(provided_token.as_bytes(), expected_token.as_bytes()) {
        let _ = write_error_response(stream, 401, "Unauthorized", &[], true).await;
        return false;
    }

    let Some((pack_id, raw_rel)) = rest.split_once('/') else {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    };
    if pack_id.is_empty() || raw_rel.is_empty() {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    }

    // 5. Validate `<pack-id>` is an installed, healthy `PackKind::OfficeEditor` pack
    //    and resolve `<rel-path>` strictly inside `pack_dir` with zero symlink escape.
    let dirs_cloned = dirs.clone();
    let packs_cloned = packs.clone();
    let pack_id_owned = pack_id.to_string();
    let raw_rel_owned = raw_rel.to_string();

    let resolved = tokio::task::spawn_blocking(move || {
        resolve_pack_asset(&dirs_cloned, &packs_cloned, &pack_id_owned, &raw_rel_owned)
    })
    .await;

    let file_path = match resolved {
        Ok(Ok(path)) => path,
        Ok(Err((status, msg))) => {
            let _ = write_error_response(stream, status, msg, &[], close_conn).await;
            return !close_conn;
        }
        Err(_) => {
            let _ = write_error_response(stream, 500, "Internal Server Error", &[], true).await;
            return false;
        }
    };

    // 6. Read and serve file with MIME type, `X-Content-Type-Options: nosniff`,
    //    and strict offline CSP on `.html` responses.
    let meta = match tokio::fs::metadata(&file_path).await {
        Ok(m) if m.is_file() => m,
        _ => {
            let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
            return !close_conn;
        }
    };
    if meta.len() > MAX_STATIC_FILE_BYTES {
        let _ = write_error_response(stream, 413, "Asset Too Large", &[], true).await;
        return false;
    }

    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let content_type = mime_for_ext(&ext);
    let is_html = matches!(ext.as_str(), "html" | "htm");

    let body = if is_head {
        Vec::new()
    } else {
        match tokio::fs::read(&file_path).await {
            Ok(b) => b,
            Err(_) => {
                let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
                return !close_conn;
            }
        }
    };

    let content_len = if is_head {
        meta.len() as usize
    } else {
        body.len()
    };

    let cache_control = if is_html {
        "no-store"
    } else {
        "public, max-age=3600"
    };
    let mut extra: Vec<(&str, &str)> = vec![("Cache-Control", cache_control)];
    if is_html {
        extra.push(("Content-Security-Policy", IFRAME_OFFLINE_CSP));
    }

    write_http_response(
        stream,
        200,
        content_type,
        content_len,
        &body,
        &extra,
        close_conn,
    )
    .await
    .is_ok()
}

/// Validates pack eligibility (`PackKind::OfficeEditor`, installed & healthy),
/// sanitizes `raw_rel` (both raw and percent-decoded), enforces canonical prefix
/// containment inside `pack_dir`, and blocks symlink escapes.
pub fn resolve_pack_asset(
    dirs: &Dirs,
    packs: &PackManager,
    pack_id: &str,
    raw_rel: &str,
) -> Result<PathBuf, (u16, &'static str)> {
    // Reject obvious traversal or NUL before decoding.
    if raw_rel.is_empty() || raw_rel.contains('\0') || raw_rel.contains('\\') {
        return Err((403, "Forbidden"));
    }
    let decoded = percent_decode_strict(raw_rel).ok_or((400, "Bad Request"))?;
    if decoded.is_empty() || decoded.contains('\0') || decoded.contains('\\') {
        return Err((403, "Forbidden"));
    }
    let rel = sanitize_rel_path(&decoded).map_err(|_| (403, "Forbidden"))?;

    let editor = packs
        .resolve_installed_office_editor(dirs, pack_id)
        .map_err(|_| (404, "Office extension not installed or unavailable"))?;

    let canon_root = std::fs::canonicalize(&editor.pack_dir).map_err(|_| (404, "Not Found"))?;

    // Inspect each component along the path so symlink escapes and dangling symlinks
    // return 403 rather than following links outside `pack_dir`.
    let mut cur = editor.pack_dir.clone();
    for comp in rel.components() {
        cur.push(comp);
        if let Ok(meta) = std::fs::symlink_metadata(&cur) {
            if meta.file_type().is_symlink() {
                let target_canon = std::fs::canonicalize(&cur).map_err(|_| (403, "Forbidden"))?;
                if !target_canon.starts_with(&canon_root) {
                    return Err((403, "Forbidden"));
                }
            }
        }
    }

    if !cur.exists() {
        return Err((404, "Not Found"));
    }
    let canon_target = std::fs::canonicalize(&cur).map_err(|_| (404, "Not Found"))?;
    if !canon_target.starts_with(&canon_root) {
        return Err((403, "Forbidden"));
    }
    if !canon_target.is_file() {
        return Err((404, "Not Found"));
    }
    Ok(canon_target)
}

async fn read_http_request(stream: &mut TcpStream) -> ReadOutcome {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 2048];

    let header_end = loop {
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return ReadOutcome::Error(431, "Request headers too large");
        }
        match stream.read(&mut tmp).await {
            Ok(0) => {
                if buf.is_empty() {
                    return ReadOutcome::CleanEof;
                }
                return ReadOutcome::Error(400, "Unexpected EOF while reading headers");
            }
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(_) => return ReadOutcome::CleanEof,
        }
    };

    let Ok(head_str) = std::str::from_utf8(&buf[..header_end]) else {
        return ReadOutcome::Error(400, "Invalid UTF-8 headers");
    };
    let mut lines = head_str.split("\r\n");
    let Some(req_line) = lines.next() else {
        return ReadOutcome::Error(400, "Missing request line");
    };
    let mut req_parts = req_line.split_whitespace();
    let Some(method) = req_parts.next() else {
        return ReadOutcome::Error(400, "Missing HTTP method");
    };
    let Some(target) = req_parts.next() else {
        return ReadOutcome::Error(400, "Missing HTTP target");
    };
    if req_parts.next().is_none() {
        return ReadOutcome::Error(400, "Missing HTTP version");
    }

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            return ReadOutcome::Error(400, "Malformed header line");
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().to_string();
        if matches!(key.as_str(), "host" | "content-length") && headers.contains_key(&key) {
            return ReadOutcome::Error(400, "Duplicate security-sensitive header");
        }
        headers.insert(key, val);
    }

    ReadOutcome::Request(HttpRequest {
        method: method.to_string(),
        target: target.to_string(),
        headers,
    })
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// Strictly validates `Host` header equals `127.0.0.1:<listen_port>` or `localhost:<listen_port>`.
pub fn is_allowed_loopback_host(host: &str, listen_port: u16) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    lower == format!("127.0.0.1:{listen_port}") || lower == format!("localhost:{listen_port}")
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

fn percent_decode_strict(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len()
                || !b[i + 1].is_ascii_hexdigit()
                || !b[i + 2].is_ascii_hexdigit()
            {
                return None;
            }
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok()?;
            let v = u8::from_str_radix(hex, 16).ok()?;
            if v == 0 {
                return None;
            }
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "wasm" => "application/wasm",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => "application/octet-stream",
    }
}

async fn write_error_response(
    stream: &mut TcpStream,
    status: u16,
    msg: &str,
    extra: &[(&str, &str)],
    close_conn: bool,
) -> std::io::Result<()> {
    let mut headers = Vec::with_capacity(extra.len() + 1);
    headers.push(("Cache-Control", "no-store"));
    headers.extend_from_slice(extra);
    write_http_response(
        stream,
        status,
        "text/plain; charset=utf-8",
        msg.len(),
        msg.as_bytes(),
        &headers,
        close_conn,
    )
    .await
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    content_length: usize,
    body: &[u8],
    extra_headers: &[(&str, &str)],
    close_conn: bool,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Internal Server Error",
    };
    let conn = if close_conn { "close" } else { "keep-alive" };
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {content_length}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Connection: {conn}\r\n"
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::packs::InstalledReceipt;
    use std::path::Path;

    fn test_dirs(tmp: &Path) -> Dirs {
        Dirs {
            data: tmp.join("data"),
            local: tmp.join("local"),
            integration: tmp.join("integration"),
            vendor: tmp.join("vendor"),
            helpers: tmp.join("helpers"),
        }
    }

    fn seed_healthy_office_pack(dirs: &Dirs, pack_id: &str) -> PathBuf {
        let pack_dir = dirs.pack_dir(pack_id);
        std::fs::create_dir_all(pack_dir.join("assets")).unwrap();
        std::fs::write(pack_dir.join("index.html"), "<!doctype html><html><body>ok</body></html>").unwrap();
        std::fs::write(pack_dir.join("LICENSE"), "Apache-2.0 License").unwrap();
        std::fs::write(pack_dir.join("assets/app.js"), "console.log('hi');").unwrap();
        std::fs::write(pack_dir.join("assets/style.css"), "body{margin:0}").unwrap();
        std::fs::write(pack_dir.join("assets/engine.wasm"), b"\0asm\x01\0\0\0").unwrap();
        let receipt = InstalledReceipt {
            id: pack_id.into(),
            version: "1.0.0".into(),
            installed_at: "2026-12-25T00:00:00Z".into(),
            installed_at_ms: Some(1_798_156_800_000),
            linked_bins: vec![],
        };
        std::fs::write(
            pack_dir.join("pack.installed.json"),
            serde_json::to_string_pretty(&receipt).unwrap(),
        )
        .unwrap();
        pack_dir
    }

    async fn send_http(port: u16, raw: &str) -> (u16, HashMap<String, String>, Vec<u8>) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(raw.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();

        let split = buf
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("valid HTTP response");
        let head = std::str::from_utf8(&buf[..split]).unwrap();
        let body = buf[split + 4..].to_vec();

        let mut lines = head.split("\r\n");
        let status: u16 = lines
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let mut headers = HashMap::new();
        for l in lines {
            if let Some((k, v)) = l.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        (status, headers, body)
    }

    #[tokio::test]
    async fn office_server_enforces_auth_host_method_csp_mime_and_traversal_guards() {
        let tmp = std::env::temp_dir().join(format!("byndery-off-srv-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let dirs = test_dirs(&tmp);
        let packs = Arc::new(PackManager::new());

        // Seed one healthy office editor pack and one non-office pack (`starship`).
        let pack_dir = seed_healthy_office_pack(&dirs, "office-univer-sheets");
        let starship_dir = dirs.pack_dir("starship");
        std::fs::create_dir_all(&starship_dir).unwrap();
        std::fs::write(starship_dir.join("starship"), "bin").unwrap();
        std::fs::write(
            starship_dir.join("pack.installed.json"),
            r#"{"id":"starship","version":"1.27.0","installedAt":"2026-12-25T00:00:00Z"}"#,
        )
        .unwrap();

        // Secret file outside pack_dir to test traversal and symlink escapes.
        let secret = tmp.join("secret.txt");
        std::fs::write(&secret, "top-secret").unwrap();

        let mut server = OfficeServer::start(dirs.clone(), packs.clone())
            .await
            .unwrap();
        let port = server.port();
        let token = server.token().to_string();

        // Endpoint resolution succeeds for healthy office pack, rejects uninstalled & non-office packs.
        let ep = server.endpoint_for_pack("office-univer-sheets").unwrap();
        assert_eq!(ep.origin, format!("http://127.0.0.1:{port}"));
        assert_eq!(
            ep.url,
            format!("http://127.0.0.1:{port}/s/{token}/office-univer-sheets/index.html")
        );
        assert!(server.endpoint_for_pack("office-umo-editor").is_err());
        assert!(server.endpoint_for_pack("starship").is_err());

        // 1. Valid HTML GET returns 200, text/html, nosniff, and strict offline CSP.
        let (status, hdrs, body) = send_http(
            port,
            &format!(
                "GET /s/{token}/office-univer-sheets/index.html HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(hdrs.get("content-type").map(String::as_str), Some("text/html; charset=utf-8"));
        assert_eq!(hdrs.get("x-content-type-options").map(String::as_str), Some("nosniff"));
        assert_eq!(hdrs.get("content-security-policy").map(String::as_str), Some(IFRAME_OFFLINE_CSP));
        assert_eq!(hdrs.get("cache-control").map(String::as_str), Some("no-store"));
        assert!(String::from_utf8_lossy(&body).contains("<body>ok</body>"));

        // 2. Valid HEAD returns 200 with Content-Length and empty body; localhost:<port> accepted.
        let (status, hdrs, body) = send_http(
            port,
            &format!(
                "HEAD /s/{token}/office-univer-sheets/assets/app.js HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(hdrs.get("content-type").map(String::as_str), Some("text/javascript; charset=utf-8"));
        assert_eq!(hdrs.get("content-length").map(String::as_str), Some("18"));
        assert!(body.is_empty());

        // 3. WASM MIME type check.
        let (status, hdrs, _) = send_http(
            port,
            &format!(
                "GET /s/{token}/office-univer-sheets/assets/engine.wasm HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(hdrs.get("content-type").map(String::as_str), Some("application/wasm"));

        // 4. POST rejected with 405.
        let (status, _, _) = send_http(
            port,
            &format!(
                "POST /s/{token}/office-univer-sheets/index.html HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 405);

        // 5. Bad Host (DNS rebinding / wrong port) rejected with 403.
        for bad_host in ["evil.example:80", "127.0.0.1:1", "127.0.0.1"] {
            let (status, _, _) = send_http(
                port,
                &format!(
                    "GET /s/{token}/office-univer-sheets/index.html HTTP/1.1\r\nHost: {bad_host}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(status, 403, "expected 403 for Host {bad_host}");
        }

        // 6. Wrong token rejected with 401.
        let (status, _, _) = send_http(
            port,
            &format!(
                "GET /s/wrongtoken/office-univer-sheets/index.html HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 401);

        // 7. Non-office pack (`starship`) rejected with 404.
        let (status, _, _) = send_http(
            port,
            &format!(
                "GET /s/{token}/starship/starship HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 404);

        // 8. Path traversal (raw, percent-encoded, backslash, NUL) rejected with 403/400.
        for bad_rel in [
            "../../../secret.txt",
            "assets/../../secret.txt",
            "%2e%2e/%2e%2e/secret.txt",
            "assets%5c..%5c..%5csecret.txt",
            "index.html%00.txt",
        ] {
            let (status, _, _) = send_http(
                port,
                &format!(
                    "GET /s/{token}/office-univer-sheets/{bad_rel} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert!(
                matches!(status, 400 | 403),
                "expected 400/403 for traversal {bad_rel}, got {status}"
            );
        }

        // 9. Symlink pointing outside pack_dir rejected with 403.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, pack_dir.join("escape.txt")).unwrap();
            let (status, _, _) = send_http(
                port,
                &format!(
                    "GET /s/{token}/office-univer-sheets/escape.txt HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(status, 403);
        }
        #[cfg(not(unix))]
        let _ = pack_dir;

        server.shutdown();
        let _ = std::fs::remove_dir_all(tmp);
    }
}
