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

use crate::office::{
    is_ooxml_watermark_ext, strip_ooxml_watermarks_bytes, MAX_BINARY_FILE,
    MAX_WATERMARK_STRIP_BYTES,
};
use crate::packs::{sanitize_rel_path, PackManager};
use crate::paths::{native, Dirs};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

const MAX_HEADER_BYTES: usize = 32 * 1024;
const IO_TIMEOUT_SECS: u64 = 15;
const KEEP_ALIVE_IDLE_SECS: u64 = 10;
const MAX_STATIC_FILE_BYTES: u64 = 128 * 1024 * 1024; // 128 MiB cap per asset
const MAX_REGISTERED_BLOBS: usize = 256;

/// ONLYOFFICE ODTTF 16-byte XOR key (verified against `sdkjs/common/Drawings/Externals.js:126-132`).
/// Applied ONLY to the first 32 bytes of served font files.
pub const GUID_ODTTF: [u8; 16] = [
    0xA0, 0x66, 0xD6, 0x20, 0x14, 0x96, 0x47, 0xFA,
    0x95, 0x69, 0xB8, 0x50, 0xB0, 0x41, 0x49, 0x48,
];

pub const IFRAME_OFFLINE_CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self' data: blob:; media-src 'self' data: blob:;";
/// Scoped exclusively to `office-onlyoffice` (ONLYOFFICE sdkjs/x2t requires `unsafe-eval`,
/// and `DocsAPI.DocEditor` spawns same-origin/blob inner frames, while keeping zero
/// external HTTP/HTTPS origins).
pub const IFRAME_ONLYOFFICE_CSP: &str = "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self' blob:; frame-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self' data: blob:; media-src 'self' data: blob:;";

pub fn html_csp_for_pack(pack_id: &str) -> &'static str {
    if pack_id == "office-onlyoffice" {
        IFRAME_ONLYOFFICE_CSP
    } else {
        IFRAME_OFFLINE_CSP
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OfficePackEndpoint {
    pub url: String,
    pub origin: String,
    pub pack_id: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OfficeBlobEndpoint {
    pub url: String,
    pub blob_id: String,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watermarks_stripped: Option<usize>,
}

#[derive(Clone)]
pub enum RegisteredBlob {
    File(PathBuf),
    Memory(Arc<Vec<u8>>),
}

pub struct PreparedOfficeBlob {
    entry: RegisteredBlob,
    size: u64,
    watermarks_stripped: Option<usize>,
}

type BlobRegistry = Arc<Mutex<HashMap<String, RegisteredBlob>>>;

pub struct OfficeServer {
    port: u16,
    token: String,
    dirs: Dirs,
    packs: Arc<PackManager>,
    blobs: BlobRegistry,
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
        let blobs: BlobRegistry = Arc::new(Mutex::new(HashMap::new()));
        let serve_dirs = dirs.clone();
        let serve_packs = packs.clone();
        let serve_token = token.clone();
        let serve_blobs = blobs.clone();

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
                                let bl = serve_blobs.clone();
                                tokio::spawn(async move {
                                    handle_connection(stream, port, &tok, &d, &p, &bl).await;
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
            blobs,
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

    /// Registers an existing readable file (`<= MAX_BINARY_FILE`) for token-scoped
    /// streaming via `/s/<token>/blob/<blob-id>`, optionally sanitizing embedded
    /// OOXML watermarks into an in-memory blob (`<= 64 MiB`).
    #[allow(dead_code)]
    pub fn register_file_blob(
        &self,
        path: &str,
        strip_watermarks: bool,
    ) -> Result<OfficeBlobEndpoint, String> {
        let prepared = prepare_file_blob(path, strip_watermarks)?;
        self.insert_prepared_blob(prepared)
    }

    pub fn insert_prepared_blob(
        &self,
        prepared: PreparedOfficeBlob,
    ) -> Result<OfficeBlobEndpoint, String> {
        let blob_id = uuid::Uuid::new_v4().simple().to_string();
        {
            let mut map = self.blobs.lock().unwrap();
            if map.len() >= MAX_REGISTERED_BLOBS {
                return Err("Too many concurrent Office file blobs registered".into());
            }
            map.insert(blob_id.clone(), prepared.entry);
        }
        let url = format!(
            "http://127.0.0.1:{}/s/{}/blob/{}",
            self.port, self.token, blob_id
        );
        Ok(OfficeBlobEndpoint {
            url,
            blob_id,
            size: prepared.size,
            watermarks_stripped: prepared.watermarks_stripped,
        })
    }

    /// Releases a previously registered file blob ID.
    pub fn release_file_blob(&self, blob_id: &str) -> bool {
        self.blobs.lock().unwrap().remove(blob_id).is_some()
    }

    pub fn shutdown(&mut self) {
        self.blobs.lock().unwrap().clear();
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Validates that `path` points to an existing, readable regular file within
/// `MAX_BINARY_FILE` and returns its canonical path and byte length.
pub fn validate_blob_file(path: &str) -> Result<(PathBuf, u64), String> {
    let p = native(path);
    let meta = std::fs::metadata(&p).map_err(|e| format!("Cannot read file: {e}"))?;
    if !meta.is_file() {
        return Err("Path is not a regular file".into());
    }
    let size = meta.len();
    if size > MAX_BINARY_FILE {
        return Err(format!("File exceeds 200 MB limit ({size} bytes)"));
    }
    std::fs::File::open(&p).map_err(|e| format!("Cannot open file for reading: {e}"))?;
    let canon = std::fs::canonicalize(&p).map_err(|e| format!("Cannot resolve file path: {e}"))?;
    Ok((canon, size))
}

/// Validates `path` and, when `strip_watermarks` is requested on an OOXML file
/// (`<= 64 MiB`), strips embedded watermarks in memory without modifying disk.
pub fn prepare_file_blob(path: &str, strip_watermarks: bool) -> Result<PreparedOfficeBlob, String> {
    let (canon, size) = validate_blob_file(path)?;
    if strip_watermarks && size <= MAX_WATERMARK_STRIP_BYTES {
        let ext = canon
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if is_ooxml_watermark_ext(&ext) {
            if let Ok(raw_bytes) = std::fs::read(&canon) {
                if let Ok((clean_bytes, stripped)) = strip_ooxml_watermarks_bytes(&raw_bytes, &ext)
                {
                    if stripped > 0 {
                        let clean_len = clean_bytes.len() as u64;
                        return Ok(PreparedOfficeBlob {
                            entry: RegisteredBlob::Memory(Arc::new(clean_bytes)),
                            size: clean_len,
                            watermarks_stripped: Some(stripped),
                        });
                    }
                }
            }
        }
    }
    Ok(PreparedOfficeBlob {
        entry: RegisteredBlob::File(canon),
        size,
        watermarks_stripped: None,
    })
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
    blobs: &BlobRegistry,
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
            blobs,
            close_conn,
        )
        .await;

        if close_conn || !keep_going {
            return;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_request(
    stream: &mut TcpStream,
    req: &HttpRequest,
    listen_port: u16,
    expected_token: &str,
    dirs: &Dirs,
    packs: &Arc<PackManager>,
    blobs: &BlobRegistry,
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

    let Some((segment, raw_rel)) = rest.split_once('/') else {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    };
    if segment.is_empty() || raw_rel.is_empty() {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    }

    // 5a. Token-scoped registered file blob streaming: `/s/<token>/blob/<blob-id>`
    if segment == "blob" {
        return serve_registered_blob(stream, raw_rel, listen_port, blobs, is_head, close_conn).await;
    }

    // 5b. Local OS system font registry for ONLYOFFICE: `/s/<token>/sys-fonts/...`
    if segment == "sys-fonts" {
        return serve_sys_font_route(stream, raw_rel, listen_port, is_head, close_conn).await;
    }

    // 5c. Transparent ONLYOFFICE pack font interception (zero patches to upstream sdkjs):
    //     - `office-onlyoffice/sdkjs/common/AllFonts.js` -> `sys-fonts/AllFonts.js`
    //     - `office-onlyoffice/fonts/sys_<N>` -> `sys-fonts/f/sys_<N>`
    if segment == "office-onlyoffice" {
        let intercept_target = if raw_rel == "sdkjs/common/AllFonts.js" {
            Some("AllFonts.js".to_string())
        } else if let Some(fid) = raw_rel.strip_prefix("fonts/") {
            parse_sys_font_id(fid).map(|_| format!("f/{fid}"))
        } else {
            None
        };
        if let Some(sys_rel) = intercept_target {
            let dirs_check = dirs.clone();
            let packs_check = packs.clone();
            let healthy = tokio::task::spawn_blocking(move || {
                packs_check
                    .resolve_installed_office_editor(&dirs_check, "office-onlyoffice")
                    .is_ok()
            })
            .await
            .unwrap_or(false);
            if !healthy {
                let _ = write_error_response(
                    stream,
                    404,
                    "Office extension not installed or unavailable",
                    &[],
                    close_conn,
                )
                .await;
                return !close_conn;
            }
            return serve_sys_font_route(stream, &sys_rel, listen_port, is_head, close_conn).await;
        }
    }

    // 5d. Validate `<pack-id>` is an installed, healthy `PackKind::OfficeEditor` pack
    //     and resolve `<rel-path>` strictly inside `pack_dir` with zero symlink escape.
    let pack_id = segment;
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
        extra.push(("Content-Security-Policy", html_csp_for_pack(pack_id)));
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

async fn serve_registered_blob(
    stream: &mut TcpStream,
    blob_id: &str,
    listen_port: u16,
    blobs: &BlobRegistry,
    is_head: bool,
    close_conn: bool,
) -> bool {
    if blob_id.is_empty() || !blob_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    }
    let entry = { blobs.lock().unwrap().get(blob_id).cloned() };
    let Some(registered) = entry else {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    };

    let origin = format!("http://127.0.0.1:{listen_port}");
    let conn = if close_conn { "close" } else { "keep-alive" };

    match registered {
        RegisteredBlob::Memory(bytes) => {
            if bytes.len() as u64 > MAX_BINARY_FILE {
                let _ = write_error_response(stream, 413, "File Too Large", &[], true).await;
                return false;
            }
            let head = format!(
                "HTTP/1.1 200 OK\r\n\
                 Content-Type: application/octet-stream\r\n\
                 Content-Length: {}\r\n\
                 X-Content-Type-Options: nosniff\r\n\
                 Cache-Control: no-store\r\n\
                 Access-Control-Allow-Origin: {origin}\r\n\
                 Connection: {conn}\r\n\r\n",
                bytes.len()
            );
            if stream.write_all(head.as_bytes()).await.is_err() {
                return false;
            }
            if !is_head && stream.write_all(&bytes).await.is_err() {
                return false;
            }
            stream.flush().await.is_ok()
        }
        RegisteredBlob::File(file_path) => {
            let mut file = match tokio::fs::File::open(&file_path).await {
                Ok(f) => f,
                Err(_) => {
                    let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
                    return !close_conn;
                }
            };
            let meta = match file.metadata().await {
                Ok(m) if m.is_file() => m,
                _ => {
                    let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
                    return !close_conn;
                }
            };
            if meta.len() > MAX_BINARY_FILE {
                let _ = write_error_response(stream, 413, "File Too Large", &[], true).await;
                return false;
            }

            let head = format!(
                "HTTP/1.1 200 OK\r\n\
                 Content-Type: application/octet-stream\r\n\
                 Content-Length: {}\r\n\
                 X-Content-Type-Options: nosniff\r\n\
                 Cache-Control: no-store\r\n\
                 Access-Control-Allow-Origin: {origin}\r\n\
                 Connection: {conn}\r\n\r\n",
                meta.len()
            );

            if stream.write_all(head.as_bytes()).await.is_err() {
                return false;
            }
            if !is_head && tokio::io::copy(&mut file, stream).await.is_err() {
                return false;
            }
            stream.flush().await.is_ok()
        }
    }
}

// ---------------------------------------------------------------------------
// Local OS System Font Registry (`/s/<token>/sys-fonts/`) for ONLYOFFICE
// ---------------------------------------------------------------------------

/// Applies ONLYOFFICE's 32-byte ODTTF XOR mask (ONLY bytes `0..32`; remaining bytes untouched).
pub fn apply_odttf_xor(bytes: &mut [u8]) {
    let n = bytes.len().min(32);
    for (i, b) in bytes[..n].iter_mut().enumerate() {
        *b ^= GUID_ODTTF[i % 16];
    }
}

/// Strictly parses `^sys_[0-9]+$` font IDs; rejects traversal, slashes, and non-digits.
pub fn parse_sys_font_id(id: &str) -> Option<usize> {
    let digits = id.strip_prefix("sys_")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok()
}

#[derive(Clone, Debug)]
struct FontFaceEntry {
    path: PathBuf,
    face_index: u32,
    weight: u16,
    is_italic: bool,
    is_monospaced: bool,
    families: Vec<String>,
}

#[derive(Clone, Copy, Debug)]
struct FontSlot {
    file_idx: usize,
    face_idx: u32,
    weight: u16,
    dist: u16,
    is_monospaced: bool,
}

#[derive(Clone, Default, Debug)]
struct FontStyleSlots {
    r: Option<FontSlot>,
    i: Option<FontSlot>,
    b: Option<FontSlot>,
    bi: Option<FontSlot>,
    first: Option<(usize, u32)>,
}

impl FontStyleSlots {
    fn insert(
        &mut self,
        file_idx: usize,
        face_idx: u32,
        weight: u16,
        is_italic: bool,
        is_monospaced: bool,
    ) {
        if self.first.is_none() {
            self.first = Some((file_idx, face_idx));
        }
        let is_bold = weight >= 600;
        let target_w = if is_bold { 700u16 } else { 400u16 };
        let dist = weight.abs_diff(target_w);
        let slot = match (is_bold, is_italic) {
            (false, false) => &mut self.r,
            (false, true) => &mut self.i,
            (true, false) => &mut self.b,
            (true, true) => &mut self.bi,
        };
        if slot.is_none_or(|prev| dist < prev.dist) {
            *slot = Some(FontSlot {
                file_idx,
                face_idx,
                weight,
                dist,
                is_monospaced,
            });
        }
    }

    fn pair(slot: Option<FontSlot>) -> (i64, i64) {
        match slot {
            Some(s) => (s.file_idx as i64, s.face_idx as i64),
            None => (-1, -1),
        }
    }

    fn regular_pair(&self) -> (i64, i64) {
        if let Some(s) = self.r {
            (s.file_idx as i64, s.face_idx as i64)
        } else if let Some((fi, face)) = self.first {
            (fi as i64, face as i64)
        } else {
            (-1, -1)
        }
    }
}

/// OpenType/TrueType metadata normalized to ONLYOFFICE's `g_fonts_selection_bin` v2
/// (1000 units-per-em metrics, matching `sdkjs/{word,cell,slide}/sdk-all.js` `fromStream`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct SfntFontMetrics {
    is_fixed: bool,
    panose: [u8; 10],
    unicode_ranges: [u32; 4],
    code_page_ranges: [u32; 2],
    weight: u16,
    width: u16,
    family_class: i16,
    font_format: i16, // 1 = TrueType / TTC, 2 = OpenType CFF ('OTTO')
    avg_char_width: i16,
    ascent: i16,
    descent: i16,
    line_gap: i16,
    x_height: i16,
    cap_height: i16,
    fs_type: u16,
}

#[derive(Default, Clone, Copy)]
struct SfntTableDirectory {
    font_format: i16,
    head: Option<(u32, u32)>,
    hhea: Option<(u32, u32)>,
    os2: Option<(u32, u32)>,
    post: Option<(u32, u32)>,
    cmap: Option<(u32, u32)>,
}

const CJK_UNIFIED_UR2_BIT: u32 = 1 << 27; // OS/2 ulUnicodeRange2 bit 59 (CJK Unified Ideographs)
const CP936_SIMPLIFIED_CHINESE_BIT: u32 = 0x0004_0000; // OS/2 ulCodePageRange1 bit 18
const CP_CHINESE_MASK: u32 = 0x0014_0000; // 1310720 = CP936 (bit 18) | CP950 (bit 20)
const CP1252_LATIN1_BIT: u32 = 0x0000_0001;
const MAX_CMAP_BYTES: usize = 4 * 1024 * 1024;

fn scale_to_1000(val: i16, upm: u16) -> i16 {
    let denom = i64::from(upm.max(1));
    ((i64::from(val) * 1000) / denom).clamp(i64::from(i16::MIN), i64::from(i16::MAX)) as i16
}

fn read_be_u16(buf: &[u8], off: usize) -> Option<u16> {
    let b = buf.get(off..off + 2)?;
    Some(u16::from_be_bytes([b[0], b[1]]))
}

fn read_be_i16(buf: &[u8], off: usize) -> Option<i16> {
    let b = buf.get(off..off + 2)?;
    Some(i16::from_be_bytes([b[0], b[1]]))
}

fn read_be_u32(buf: &[u8], off: usize) -> Option<u32> {
    let b = buf.get(off..off + 4)?;
    Some(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
}

fn read_sfnt_directory<R: Read + Seek>(r: &mut R, face_index: u32) -> Option<SfntTableDirectory> {
    r.seek(SeekFrom::Start(0)).ok()?;
    let mut hdr = [0u8; 12];
    r.read_exact(&mut hdr).ok()?;

    let sfnt_hdr = if &hdr[0..4] == b"ttcf" {
        let num_fonts = read_be_u32(&hdr, 8)?;
        if face_index >= num_fonts || num_fonts > 4096 {
            return None;
        }
        let off_pos = 12u64.checked_add(u64::from(face_index) * 4)?;
        r.seek(SeekFrom::Start(off_pos)).ok()?;
        let mut off_buf = [0u8; 4];
        r.read_exact(&mut off_buf).ok()?;
        let sfnt_offset = u32::from_be_bytes(off_buf);
        r.seek(SeekFrom::Start(u64::from(sfnt_offset))).ok()?;
        let mut face_hdr = [0u8; 12];
        r.read_exact(&mut face_hdr).ok()?;
        face_hdr
    } else {
        if face_index != 0 {
            return None;
        }
        hdr
    };

    let font_format = match &sfnt_hdr[0..4] {
        b"OTTO" => 2i16,
        [0x00, 0x01, 0x00, 0x00] | b"true" | b"typ1" => 1i16,
        _ => return None,
    };

    let num_tables = usize::from(read_be_u16(&sfnt_hdr, 4)?);
    if num_tables == 0 || num_tables > 512 {
        return None;
    }

    let mut dir_bytes = vec![0u8; num_tables * 16];
    r.read_exact(&mut dir_bytes).ok()?;

    let mut dir = SfntTableDirectory {
        font_format,
        ..Default::default()
    };
    for chunk in dir_bytes.as_chunks::<16>().0 {
        let tag = &chunk[0..4];
        let offset = u32::from_be_bytes([chunk[8], chunk[9], chunk[10], chunk[11]]);
        let length = u32::from_be_bytes([chunk[12], chunk[13], chunk[14], chunk[15]]);
        match tag {
            b"head" => dir.head = Some((offset, length)),
            b"hhea" => dir.hhea = Some((offset, length)),
            b"OS/2" => dir.os2 = Some((offset, length)),
            b"post" => dir.post = Some((offset, length)),
            b"cmap" => dir.cmap = Some((offset, length)),
            _ => {}
        }
    }
    Some(dir)
}

fn read_table_prefix<R: Read + Seek>(
    r: &mut R,
    loc: Option<(u32, u32)>,
    buf: &mut [u8],
) -> usize {
    let Some((offset, length)) = loc else {
        return 0;
    };
    let to_read = (length as usize).min(buf.len());
    if to_read == 0 {
        return 0;
    }
    if r.seek(SeekFrom::Start(u64::from(offset))).is_err() {
        return 0;
    }
    if r.read_exact(&mut buf[..to_read]).is_err() {
        return 0;
    }
    to_read
}

fn parse_sfnt_metrics_from_reader<R: Read + Seek>(
    r: &mut R,
    face_index: u32,
    fallback_weight: u16,
    fallback_fixed: bool,
) -> Option<SfntFontMetrics> {
    let dir = read_sfnt_directory(r, face_index)?;

    let mut head_buf = [0u8; 54];
    let head_len = read_table_prefix(r, dir.head, &mut head_buf);
    let upm = if head_len >= 20 {
        match read_be_u16(&head_buf, 18).unwrap_or(1000) {
            0 => 1000,
            v => v,
        }
    } else {
        1000
    };

    let mut hhea_buf = [0u8; 36];
    let hhea_len = read_table_prefix(r, dir.hhea, &mut hhea_buf);
    let (hhea_asc, hhea_desc, hhea_gap) = if hhea_len >= 10 {
        (
            read_be_i16(&hhea_buf, 4).unwrap_or(0),
            read_be_i16(&hhea_buf, 6).unwrap_or(0),
            read_be_i16(&hhea_buf, 8).unwrap_or(0),
        )
    } else {
        (0, 0, 0)
    };

    let mut post_buf = [0u8; 32];
    let post_len = read_table_prefix(r, dir.post, &mut post_buf);
    let is_fixed = if post_len >= 16 {
        read_be_u32(&post_buf, 12).unwrap_or(0) != 0
    } else {
        fallback_fixed
    };

    let mut os2_buf = [0u8; 96];
    let os2_len = read_table_prefix(r, dir.os2, &mut os2_buf);

    let mut panose = [0u8; 10];
    let mut unicode_ranges = [0u32; 4];
    let mut code_page_ranges = [0u32; 2];
    let mut weight = if fallback_weight == 0 {
        400
    } else {
        fallback_weight
    };
    let mut width = 5u16;
    let mut family_class = 0i16;
    let mut avg_w_raw = 0i16;
    let mut asc_raw = hhea_asc;
    let mut desc_raw = hhea_desc;
    let mut gap_raw = hhea_gap;
    let mut x_height_raw = 0i16;
    let mut cap_height_raw = 0i16;
    let mut fs_type = 0u16;

    if os2_len >= 68 {
        let os2_ver = read_be_u16(&os2_buf, 0).unwrap_or(0);
        avg_w_raw = read_be_i16(&os2_buf, 2).unwrap_or(0);
        let w_cls = read_be_u16(&os2_buf, 4).unwrap_or(0);
        if w_cls > 0 {
            weight = w_cls;
        }
        let wd_cls = read_be_u16(&os2_buf, 6).unwrap_or(0);
        if wd_cls > 0 {
            width = wd_cls;
        }
        fs_type = read_be_u16(&os2_buf, 8).unwrap_or(0);
        family_class = read_be_i16(&os2_buf, 30).unwrap_or(0);
        panose.copy_from_slice(&os2_buf[32..42]);
        unicode_ranges = [
            read_be_u32(&os2_buf, 42).unwrap_or(0),
            read_be_u32(&os2_buf, 46).unwrap_or(0),
            read_be_u32(&os2_buf, 50).unwrap_or(0),
            read_be_u32(&os2_buf, 54).unwrap_or(0),
        ];
        if os2_len >= 74 {
            let t_asc = read_be_i16(&os2_buf, 68).unwrap_or(0);
            let t_desc = read_be_i16(&os2_buf, 70).unwrap_or(0);
            let t_gap = read_be_i16(&os2_buf, 72).unwrap_or(0);
            if t_asc != 0 || t_desc != 0 {
                asc_raw = t_asc;
                desc_raw = t_desc;
                gap_raw = t_gap;
            }
        }
        if os2_ver >= 1 && os2_len >= 86 {
            code_page_ranges = [
                read_be_u32(&os2_buf, 78).unwrap_or(0),
                read_be_u32(&os2_buf, 82).unwrap_or(0),
            ];
        }
        if os2_ver >= 2 && os2_len >= 90 {
            x_height_raw = read_be_i16(&os2_buf, 86).unwrap_or(0);
            cap_height_raw = read_be_i16(&os2_buf, 88).unwrap_or(0);
        }
    }

    // OS/2 v0 (or fonts omitting codepage bits): infer Latin / CJK bits so ONLYOFFICE's
    // script selector never rejects valid installed fonts.
    if code_page_ranges[0] == 0 && code_page_ranges[1] == 0 {
        if unicode_ranges[0] & 0x1 != 0 || unicode_ranges == [0; 4] {
            code_page_ranges[0] |= CP1252_LATIN1_BIT;
        }
        if unicode_ranges[1] & CJK_UNIFIED_UR2_BIT != 0 {
            code_page_ranges[0] |= CP936_SIMPLIFIED_CHINESE_BIT;
        }
    }

    Some(SfntFontMetrics {
        is_fixed,
        panose,
        unicode_ranges,
        code_page_ranges,
        weight,
        width,
        family_class,
        font_format: dir.font_format,
        avg_char_width: scale_to_1000(avg_w_raw, upm),
        ascent: scale_to_1000(asc_raw, upm),
        descent: scale_to_1000(desc_raw, upm),
        line_gap: scale_to_1000(gap_raw, upm),
        x_height: scale_to_1000(x_height_raw, upm),
        cap_height: scale_to_1000(cap_height_raw, upm),
        fs_type,
    })
}

fn default_fallback_metrics(weight: u16, is_fixed: bool, is_cjk: bool) -> SfntFontMetrics {
    SfntFontMetrics {
        is_fixed,
        panose: [0; 10],
        unicode_ranges: [
            0x0000_0001,
            if is_cjk { CJK_UNIFIED_UR2_BIT } else { 0 },
            0,
            0,
        ],
        code_page_ranges: [
            if is_cjk {
                CP936_SIMPLIFIED_CHINESE_BIT | CP1252_LATIN1_BIT
            } else {
                CP1252_LATIN1_BIT
            },
            0,
        ],
        weight: if weight == 0 { 400 } else { weight },
        width: 5,
        family_class: 0,
        font_format: 1,
        avg_char_width: 500,
        ascent: 800,
        descent: -200,
        line_gap: 200,
        x_height: 500,
        cap_height: 700,
        fs_type: 0,
    }
}

fn is_chinese_office_family(name: &str) -> bool {
    if name.chars().any(|c| ('\u{4E00}'..='\u{9FFF}').contains(&c)) {
        return true;
    }
    matches!(
        name.to_ascii_lowercase().as_str(),
        "simsun"
            | "nsimsun"
            | "simhei"
            | "fangsong"
            | "fangsong_gb2312"
            | "fangsong sc"
            | "kaiti"
            | "kaiti_gb2312"
            | "kaiti sc"
            | "microsoft yahei"
            | "microsoft yahei ui"
            | "dengxian"
            | "stzhongsong"
            | "stsong"
            | "stfangsong"
            | "stkaiti"
            | "stxihei"
            | "stheiti"
            | "lisu"
            | "youyuan"
            | "fzxiaobiaosong-b05s"
            | "songti sc"
            | "heiti sc"
            | "pingfang sc"
            | "pingfang tc"
            | "pingfang hk"
            | "hiragino sans gb"
            | "source han sans"
            | "source han sans sc"
            | "source han sans cn"
            | "source han serif sc"
            | "source han serif cn"
            | "noto sans sc"
            | "noto sans cjk sc"
            | "noto serif sc"
            | "noto serif cjk sc"
            | "ar pl uming cn"
            | "ar pl ukai cn"
            | "wenquanyi micro hei"
            | "wenquanyi zen hei"
            | "misans"
            | "harmonyos sans sc"
            | "alibaba puhuiti"
            | "larkhacksafarifont"
    )
}

/// Extracts sorted, coalesced Unicode codepoint intervals (`start..=end`, skipping
/// control chars `< 0x20` and UTF-16 surrogates) from a font face's `cmap` table
/// (format 12 full Unicode preferred, falling back to format 4 BMP).
fn parse_cmap_ranges_from_reader<R: Read + Seek>(
    r: &mut R,
    face_index: u32,
) -> Vec<(u32, u32)> {
    let Some(dir) = read_sfnt_directory(r, face_index) else {
        return Vec::new();
    };
    let Some((cmap_off, cmap_len)) = dir.cmap else {
        return Vec::new();
    };
    let len = cmap_len as usize;
    if !(4..=MAX_CMAP_BYTES).contains(&len) {
        return Vec::new();
    }
    if r.seek(SeekFrom::Start(u64::from(cmap_off))).is_err() {
        return Vec::new();
    }
    let mut cmap = vec![0u8; len];
    if r.read_exact(&mut cmap).is_err() {
        return Vec::new();
    }

    let num_subtables = usize::from(read_be_u16(&cmap, 2).unwrap_or(0));
    let mut best_fmt12: Option<usize> = None;
    let mut best_fmt4: Option<usize> = None;
    for i in 0..num_subtables {
        let rec = 4 + i * 8;
        let Some(platform_id) = read_be_u16(&cmap, rec) else {
            break;
        };
        let Some(encoding_id) = read_be_u16(&cmap, rec + 2) else {
            break;
        };
        let Some(sub_off) = read_be_u32(&cmap, rec + 4).map(|v| v as usize) else {
            break;
        };
        let Some(fmt) = read_be_u16(&cmap, sub_off) else {
            continue;
        };
        if fmt == 12
            && ((platform_id == 3 && encoding_id == 10)
                || (platform_id == 0 && (encoding_id == 4 || encoding_id == 6)))
        {
            best_fmt12 = Some(sub_off);
            if platform_id == 3 {
                break;
            }
        } else if fmt == 4
            && ((platform_id == 3 && encoding_id == 1)
                || (platform_id == 0 && encoding_id <= 3))
            && best_fmt4.is_none()
        {
            best_fmt4 = Some(sub_off);
        }
    }

    let mut raw: Vec<(u32, u32)> = Vec::new();
    if let Some(off) = best_fmt12 {
        let num_groups = read_be_u32(&cmap, off + 12).unwrap_or(0) as usize;
        let max_groups = cmap.len().saturating_sub(off + 16) / 12;
        for g in 0..num_groups.min(max_groups) {
            let p = off + 16 + g * 12;
            let mut start = read_be_u32(&cmap, p).unwrap_or(0);
            let end = read_be_u32(&cmap, p + 4).unwrap_or(0);
            let start_gid = read_be_u32(&cmap, p + 8).unwrap_or(0);
            if start_gid == 0 {
                if start >= end {
                    continue;
                }
                start += 1;
            }
            push_sanitized_cp_range(&mut raw, start, end);
        }
    } else if let Some(off) = best_fmt4 {
        let seg_count_x2 = usize::from(read_be_u16(&cmap, off + 6).unwrap_or(0));
        let seg_count = seg_count_x2 / 2;
        let end_off = off + 14;
        let start_off = end_off + seg_count_x2 + 2;
        let delta_off = start_off + seg_count_x2;
        let range_off = delta_off + seg_count_x2;
        if range_off + seg_count_x2 <= cmap.len() {
            for s in 0..seg_count {
                let end = read_be_u16(&cmap, end_off + s * 2).unwrap_or(0xFFFF);
                let start = read_be_u16(&cmap, start_off + s * 2).unwrap_or(0xFFFF);
                if start == 0xFFFF && end == 0xFFFF {
                    break;
                }
                if start > end {
                    continue;
                }
                let id_delta = read_be_u16(&cmap, delta_off + s * 2).unwrap_or(0);
                let id_range_pos = range_off + s * 2;
                let id_range_offset = read_be_u16(&cmap, id_range_pos).unwrap_or(0);
                if id_range_offset == 0 {
                    // Only one codepoint in `start..=end` can map to glyph 0: `c == 0u16.wrapping_sub(id_delta)`.
                    let zero_cp = 0u16.wrapping_sub(id_delta);
                    if (start..=end).contains(&zero_cp) {
                        if zero_cp > start {
                            push_sanitized_cp_range(&mut raw, u32::from(start), u32::from(zero_cp - 1));
                        }
                        if zero_cp < end {
                            push_sanitized_cp_range(&mut raw, u32::from(zero_cp + 1), u32::from(end));
                        }
                    } else {
                        push_sanitized_cp_range(&mut raw, u32::from(start), u32::from(end));
                    }
                } else {
                    let mut run_start: Option<u32> = None;
                    let mut run_end = 0u32;
                    for c in start..=end {
                        let glyph_pos = id_range_pos
                            + usize::from(id_range_offset)
                            + usize::from(c - start) * 2;
                        let gid_raw = read_be_u16(&cmap, glyph_pos).unwrap_or(0);
                        let gid = if gid_raw == 0 {
                            0
                        } else {
                            gid_raw.wrapping_add(id_delta)
                        };
                        if gid != 0 {
                            let cp = u32::from(c);
                            match run_start {
                                Some(_) if cp == run_end + 1 => run_end = cp,
                                Some(rs) => {
                                    push_sanitized_cp_range(&mut raw, rs, run_end);
                                    run_start = Some(cp);
                                    run_end = cp;
                                }
                                None => {
                                    run_start = Some(cp);
                                    run_end = cp;
                                }
                            }
                        }
                    }
                    if let Some(rs) = run_start {
                        push_sanitized_cp_range(&mut raw, rs, run_end);
                    }
                }
            }
        }
    }

    coalesce_cp_ranges(raw)
}

fn push_sanitized_cp_range(out: &mut Vec<(u32, u32)>, mut start: u32, mut end: u32) {
    if end < 0x20 || start > 0x10_FFFF || start > end {
        return;
    }
    if start < 0x20 {
        start = 0x20;
    }
    if end > 0x10_FFFF {
        end = 0x10_FFFF;
    }
    // Split around UTF-16 surrogates (0xD800..=0xDFFF).
    if start <= 0xDFFF && end >= 0xD800 {
        if start < 0xD800 {
            out.push((start, 0xD7FF));
        }
        if end > 0xDFFF {
            out.push((0xE000, end));
        }
    } else {
        out.push((start, end));
    }
}

fn coalesce_cp_ranges(mut ranges: Vec<(u32, u32)>) -> Vec<(u32, u32)> {
    if ranges.is_empty() {
        return ranges;
    }
    ranges.sort_unstable();
    let mut merged: Vec<(u32, u32)> = Vec::with_capacity(ranges.len());
    for (s, e) in ranges {
        if let Some(last) = merged.last_mut() {
            if s <= last.1.saturating_add(1) {
                if e > last.1 {
                    last.1 = e;
                }
                continue;
            }
        }
        merged.push((s, e));
    }
    merged
}

/// Priority fallback fonts for ONLYOFFICE's `window["__fonts_ranges"]` ("No-Squares Mode").
/// Only matched installed fonts from this short list have their `cmap` parsed (<5 ms total).
const RANGE_FALLBACK_FAMILIES: &[&str] = &[
    "Arial",
    "Segoe UI",
    "Liberation Sans",
    "DejaVu Sans",
    "Helvetica Neue",
    "Noto Sans",
    "Microsoft YaHei",
    "SimSun",
    "PingFang SC",
    "Noto Sans CJK SC",
    "Noto Serif CJK SC",
    "SimHei",
    "Cambria Math",
    "Segoe UI Symbol",
    "STIX Two Math",
    "Apple Symbols",
    "Noto Sans Symbols",
    "SimSun-ExtB",
    "SimSun-ExtG",
    "MingLiU-ExtB",
    "Malgun Gothic",
    "Yu Gothic",
    "Meiryo",
    "MS Mincho",
    "Tahoma",
    "Nirmala UI",
    "Segoe UI Emoji",
    "Segoe UI Historic",
    "Arial Unicode MS",
];

fn build_fonts_ranges(
    files: &[PathBuf],
    info_order: &[(&str, &FontStyleSlots)],
) -> Vec<(u32, u32, usize)> {
    let mut name_to_info: HashMap<String, (usize, usize, u32)> = HashMap::new();
    for (info_idx, (name, slots)) in info_order.iter().enumerate() {
        let (file_idx, face_idx) = slots.regular_pair();
        if file_idx >= 0 && face_idx >= 0 {
            name_to_info.insert(name.to_lowercase(), (info_idx, file_idx as usize, face_idx as u32));
        }
    }

    // Maintain sorted disjoint `(start, end, info_idx)` triples; earlier priority fonts win.
    let mut covered: Vec<(u32, u32, usize)> = Vec::new();
    let mut seen_faces: HashMap<(usize, u32), ()> = HashMap::new();

    for &fam in RANGE_FALLBACK_FAMILIES {
        let Some(&(info_idx, file_idx, face_idx)) = name_to_info.get(&fam.to_lowercase()) else {
            continue;
        };
        if seen_faces.insert((file_idx, face_idx), ()).is_some() {
            continue;
        }
        let Ok(mut file) = std::fs::File::open(&files[file_idx]) else {
            continue;
        };
        let font_ranges = parse_cmap_ranges_from_reader(&mut file, face_idx);
        if font_ranges.is_empty() {
            continue;
        }

        // Subtract already-covered intervals in O(N + M) two-pointer pass.
        let mut additions: Vec<(u32, u32, usize)> = Vec::new();
        let mut ci = 0usize;
        for (mut s, e) in font_ranges {
            while ci < covered.len() && covered[ci].1 < s {
                ci += 1;
            }
            let mut scan = ci;
            while scan < covered.len() && s <= e {
                let (cs, ce, _) = covered[scan];
                if cs > e {
                    break;
                }
                if s < cs {
                    additions.push((s, cs - 1, info_idx));
                }
                if ce >= e {
                    s = e.saturating_add(1);
                    break;
                }
                s = ce + 1;
                scan += 1;
            }
            if s <= e {
                additions.push((s, e, info_idx));
            }
        }
        if additions.is_empty() {
            continue;
        }

        // Merge sorted `covered` and `additions`, coalescing adjacent intervals with the same `info_idx`.
        let mut merged: Vec<(u32, u32, usize)> = Vec::with_capacity(covered.len() + additions.len());
        let mut i = 0usize;
        let mut j = 0usize;
        while i < covered.len() || j < additions.len() {
            let next = if j >= additions.len()
                || (i < covered.len() && covered[i].0 < additions[j].0)
            {
                let v = covered[i];
                i += 1;
                v
            } else {
                let v = additions[j];
                j += 1;
                v
            };
            if let Some(last) = merged.last_mut() {
                if last.2 == next.2 && next.0 == last.1.saturating_add(1) {
                    last.1 = next.1;
                    continue;
                }
            }
            merged.push(next);
        }
        covered = merged;
    }

    covered
}

struct FontSelectionRecord<'a> {
    font_name: &'a str,
    alt_names: Vec<String>,
    font_path: String,
    face_index: i32,
    is_italic: bool,
    is_bold: bool,
    metrics: SfntFontMetrics,
}

fn write_utf8_len_prefixed(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

/// Serializes `g_fonts_selection_bin` (v2, little-endian `AscCommon.FileStream`, standard Base64)
/// bit-for-bit compatible with `sdkjs/{word,cell,slide}/sdk-all.js` `g.prototype.fromStream`.
fn encode_fonts_selection_bin(records: &[FontSelectionRecord<'_>]) -> String {
    let mut out = Vec::with_capacity(4 + records.len() * 144);
    out.extend_from_slice(&(records.len() as u32).to_le_bytes());
    for rec in records {
        let start = out.len();
        out.extend_from_slice(&0u32.to_le_bytes()); // patched with total record byte length
        write_utf8_len_prefixed(&mut out, rec.font_name);
        out.extend_from_slice(&(rec.alt_names.len() as u32).to_le_bytes());
        for alt in &rec.alt_names {
            write_utf8_len_prefixed(&mut out, alt);
        }
        write_utf8_len_prefixed(&mut out, &rec.font_path);
        out.extend_from_slice(&rec.face_index.to_le_bytes());
        out.extend_from_slice(&(i32::from(rec.is_italic)).to_le_bytes());
        out.extend_from_slice(&(i32::from(rec.is_bold)).to_le_bytes());
        out.extend_from_slice(&(i32::from(rec.metrics.is_fixed)).to_le_bytes());
        out.extend_from_slice(&10i32.to_le_bytes());
        out.extend_from_slice(&rec.metrics.panose);
        for ur in rec.metrics.unicode_ranges {
            out.extend_from_slice(&ur.to_le_bytes());
        }
        for cpr in rec.metrics.code_page_ranges {
            out.extend_from_slice(&cpr.to_le_bytes());
        }
        out.extend_from_slice(&rec.metrics.weight.to_le_bytes());
        out.extend_from_slice(&rec.metrics.width.to_le_bytes());
        out.extend_from_slice(&rec.metrics.family_class.to_le_bytes());
        out.extend_from_slice(&rec.metrics.font_format.to_le_bytes());
        out.extend_from_slice(&rec.metrics.avg_char_width.to_le_bytes());
        out.extend_from_slice(&rec.metrics.ascent.to_le_bytes());
        out.extend_from_slice(&rec.metrics.descent.to_le_bytes());
        out.extend_from_slice(&rec.metrics.line_gap.to_le_bytes());
        out.extend_from_slice(&rec.metrics.x_height.to_le_bytes());
        out.extend_from_slice(&rec.metrics.cap_height.to_le_bytes());
        out.extend_from_slice(&rec.metrics.fs_type.to_le_bytes());
        let rec_len = (out.len() - start) as u32;
        out[start..start + 4].copy_from_slice(&rec_len.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(&out)
}

fn parse_metrics_for_file(
    path: &Path,
    faces: &[(u32, u16, bool)],
    out: &mut HashMap<(usize, u32), SfntFontMetrics>,
    file_idx: usize,
) {
    let Ok(mut file) = std::fs::File::open(path) else {
        return;
    };
    for &(face_idx, weight, is_monospaced) in faces {
        if let Some(m) = parse_sfnt_metrics_from_reader(&mut file, face_idx, weight, is_monospaced)
        {
            out.insert((file_idx, face_idx), m);
        }
    }
}

struct SysFontRegistry {
    files: Vec<PathBuf>,
    all_fonts_js: String,
}

static SYS_FONT_REGISTRY: OnceLock<SysFontRegistry> = OnceLock::new();

fn get_sys_font_registry() -> &'static SysFontRegistry {
    SYS_FONT_REGISTRY.get_or_init(scan_system_fonts_for_onlyoffice)
}

fn scan_system_fonts_for_onlyoffice() -> SysFontRegistry {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();
    #[cfg(windows)]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let user_fonts = PathBuf::from(local)
            .join("Microsoft")
            .join("Windows")
            .join("Fonts");
        if user_fonts.is_dir() {
            db.load_fonts_dir(&user_fonts);
        }
    }

    let mut entries = Vec::new();
    for face in db.faces() {
        let fontdb::Source::File(ref path) = face.source else {
            continue;
        };
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "ttf" | "otf" | "ttc" | "otc") {
            continue;
        }
        let families: Vec<String> = face
            .families
            .iter()
            .map(|(name, _)| name.trim().to_string())
            .filter(|n| !n.is_empty())
            .collect();
        if families.is_empty() {
            continue;
        }
        entries.push(FontFaceEntry {
            path: path.clone(),
            face_index: face.index,
            weight: face.weight.0,
            is_italic: face.style != fontdb::Style::Normal,
            is_monospaced: face.monospaced,
            families,
        });
    }

    build_sys_font_registry_from_entries(&entries)
}

/// Alias & cross-platform fallback table for Chinese GB2312 / Office engineering fonts
/// and core Latin Office fonts (per ONLYOFFICE font resolution contract).
const OFFICE_FONT_ALIASES: &[(&str, &[&str])] = &[
    // Chinese Song / SimSun family
    ("SimSun", &["SimSun", "宋体", "NSimSun", "新宋体", "Songti SC", "STSong", "Noto Serif CJK SC", "AR PL UMing CN"]),
    ("宋体", &["宋体", "SimSun", "NSimSun", "新宋体", "Songti SC", "STSong", "Noto Serif CJK SC", "AR PL UMing CN"]),
    ("NSimSun", &["NSimSun", "新宋体", "SimSun", "宋体", "Songti SC", "STSong", "Noto Serif CJK SC", "AR PL UMing CN"]),
    ("新宋体", &["新宋体", "NSimSun", "SimSun", "宋体", "Songti SC", "STSong", "Noto Serif CJK SC", "AR PL UMing CN"]),
    // Chinese Hei / SimHei family
    ("SimHei", &["SimHei", "黑体", "Heiti SC", "STHeiti", "Noto Sans CJK SC", "WenQuanYi Zen Hei"]),
    ("黑体", &["黑体", "SimHei", "Heiti SC", "STHeiti", "Noto Sans CJK SC", "WenQuanYi Zen Hei"]),
    // Chinese FangSong / GB2312 family
    ("FangSong", &["FangSong", "仿宋", "仿宋_GB2312", "FangSong_GB2312", "STFangsong", "SimSun", "宋体", "Songti SC", "Noto Serif CJK SC"]),
    ("仿宋", &["仿宋", "FangSong", "仿宋_GB2312", "FangSong_GB2312", "STFangsong", "SimSun", "宋体", "Songti SC", "Noto Serif CJK SC"]),
    ("仿宋_GB2312", &["仿宋_GB2312", "FangSong_GB2312", "FangSong", "仿宋", "STFangsong", "SimSun", "宋体", "Songti SC", "Noto Serif CJK SC"]),
    ("FangSong_GB2312", &["FangSong_GB2312", "仿宋_GB2312", "FangSong", "仿宋", "STFangsong", "SimSun", "宋体", "Songti SC", "Noto Serif CJK SC"]),
    // Chinese KaiTi / GB2312 family
    ("KaiTi", &["KaiTi", "楷体", "楷体_GB2312", "KaiTi_GB2312", "Kaiti SC", "STKaiti", "AR PL UKai CN", "Noto Serif CJK SC"]),
    ("楷体", &["楷体", "KaiTi", "楷体_GB2312", "KaiTi_GB2312", "Kaiti SC", "STKaiti", "AR PL UKai CN", "Noto Serif CJK SC"]),
    ("楷体_GB2312", &["楷体_GB2312", "KaiTi_GB2312", "KaiTi", "楷体", "Kaiti SC", "STKaiti", "AR PL UKai CN", "Noto Serif CJK SC"]),
    ("KaiTi_GB2312", &["KaiTi_GB2312", "楷体_GB2312", "KaiTi", "楷体", "Kaiti SC", "STKaiti", "AR PL UKai CN", "Noto Serif CJK SC"]),
    // Microsoft YaHei / DengXian & cross-platform Sans-Serif CJK (macOS / Feishu / WPS / Linux)
    ("Microsoft YaHei", &["Microsoft YaHei", "微软雅黑", "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "SimHei", "黑体"]),
    ("微软雅黑", &["微软雅黑", "Microsoft YaHei", "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "SimHei", "黑体"]),
    ("Microsoft YaHei UI", &["Microsoft YaHei UI", "Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "SimHei", "黑体"]),
    ("DengXian", &["DengXian", "等线", "Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "SimHei"]),
    ("等线", &["等线", "DengXian", "Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "SimHei"]),
    ("PingFang SC", &["PingFang SC", "苹方-简", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "SimHei", "黑体"]),
    ("苹方-简", &["苹方-简", "PingFang SC", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "SimHei", "黑体"]),
    ("PingFang TC", &["PingFang TC", "苹方-繁", "Microsoft JhengHei", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK TC", "Noto Sans CJK SC", "SimHei"]),
    ("苹方-繁", &["苹方-繁", "PingFang TC", "Microsoft JhengHei", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK TC", "Noto Sans CJK SC", "SimHei"]),
    ("PingFang HK", &["PingFang HK", "Microsoft JhengHei", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK HK", "Noto Sans CJK SC", "SimHei"]),
    ("Heiti SC", &["Heiti SC", "黑体-简", "Microsoft YaHei", "微软雅黑", "SimHei", "黑体", "Noto Sans CJK SC", "Noto Sans SC"]),
    ("黑体-简", &["黑体-简", "Heiti SC", "Microsoft YaHei", "微软雅黑", "SimHei", "黑体", "Noto Sans CJK SC", "Noto Sans SC"]),
    ("STHeiti", &["STHeiti", "华文黑体", "Microsoft YaHei", "微软雅黑", "SimHei", "黑体", "Heiti SC", "Noto Sans CJK SC"]),
    ("Source Han Sans SC", &["Source Han Sans SC", "思源黑体", "Source Han Sans CN", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", "微软雅黑", "PingFang SC", "SimHei"]),
    ("Source Han Sans CN", &["Source Han Sans CN", "思源黑体 CN", "Source Han Sans SC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", "微软雅黑", "PingFang SC", "SimHei"]),
    ("Source Han Sans", &["Source Han Sans", "Source Han Sans SC", "思源黑体", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", "微软雅黑", "PingFang SC", "SimHei"]),
    ("思源黑体", &["思源黑体", "Source Han Sans SC", "Source Han Sans CN", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", "微软雅黑", "PingFang SC", "SimHei"]),
    ("思源黑体 CN", &["思源黑体 CN", "Source Han Sans CN", "Source Han Sans SC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", "微软雅黑", "PingFang SC", "SimHei"]),
    ("Noto Sans SC", &["Noto Sans SC", "Noto Sans CJK SC", "Source Han Sans SC", "Microsoft YaHei", "微软雅黑", "PingFang SC", "SimHei"]),
    ("Noto Sans CJK SC", &["Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", "微软雅黑", "PingFang SC", "SimHei"]),
    ("Hiragino Sans GB", &["Hiragino Sans GB", "冬青黑体简体中文", "PingFang SC", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK SC", "SimHei"]),
    ("冬青黑体简体中文", &["冬青黑体简体中文", "Hiragino Sans GB", "PingFang SC", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK SC", "SimHei"]),
    ("WenQuanYi Micro Hei", &["WenQuanYi Micro Hei", "文泉驿微米黑", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK SC", "WenQuanYi Zen Hei", "SimHei"]),
    ("文泉驿微米黑", &["文泉驿微米黑", "WenQuanYi Micro Hei", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK SC", "WenQuanYi Zen Hei", "SimHei"]),
    ("WenQuanYi Zen Hei", &["WenQuanYi Zen Hei", "文泉驿正黑", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK SC", "SimHei", "黑体"]),
    ("文泉驿正黑", &["文泉驿正黑", "WenQuanYi Zen Hei", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK SC", "SimHei", "黑体"]),
    ("MiSans", &["MiSans", "Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "SimHei"]),
    ("HarmonyOS Sans SC", &["HarmonyOS Sans SC", "Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "SimHei"]),
    ("Alibaba PuHuiTi", &["Alibaba PuHuiTi", "阿里巴巴普惠体", "Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "SimHei"]),
    ("阿里巴巴普惠体", &["阿里巴巴普惠体", "Alibaba PuHuiTi", "Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "SimHei"]),
    ("LarkHackSafariFont", &["LarkHackSafariFont", "Microsoft YaHei", "微软雅黑", "PingFang SC", "Noto Sans CJK SC", "SimHei"]),
    // Cross-platform Serif CJK -> SimSun family
    ("Songti SC", &["Songti SC", "宋体-简", "SimSun", "宋体", "NSimSun", "STSong", "Source Han Serif SC", "Noto Serif CJK SC", "Noto Serif SC"]),
    ("宋体-简", &["宋体-简", "Songti SC", "SimSun", "宋体", "NSimSun", "STSong", "Source Han Serif SC", "Noto Serif CJK SC", "Noto Serif SC"]),
    ("Source Han Serif SC", &["Source Han Serif SC", "思源宋体", "Source Han Serif CN", "Noto Serif CJK SC", "Noto Serif SC", "Songti SC", "SimSun", "宋体"]),
    ("Source Han Serif CN", &["Source Han Serif CN", "思源宋体 CN", "Source Han Serif SC", "Noto Serif CJK SC", "Noto Serif SC", "Songti SC", "SimSun", "宋体"]),
    ("思源宋体", &["思源宋体", "Source Han Serif SC", "Source Han Serif CN", "Noto Serif CJK SC", "Noto Serif SC", "Songti SC", "SimSun", "宋体"]),
    ("思源宋体 CN", &["思源宋体 CN", "Source Han Serif CN", "Source Han Serif SC", "Noto Serif CJK SC", "Noto Serif SC", "Songti SC", "SimSun", "宋体"]),
    ("Noto Serif SC", &["Noto Serif SC", "Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", "SimSun", "宋体"]),
    ("Noto Serif CJK SC", &["Noto Serif CJK SC", "Noto Serif SC", "Source Han Serif SC", "Songti SC", "SimSun", "宋体"]),
    // Cross-platform Kaiti / Fangsong
    ("Kaiti SC", &["Kaiti SC", "楷体-简", "KaiTi", "楷体", "楷体_GB2312", "STKaiti", "AR PL UKai CN", "SimSun", "宋体"]),
    ("楷体-简", &["楷体-简", "Kaiti SC", "KaiTi", "楷体", "楷体_GB2312", "STKaiti", "AR PL UKai CN", "SimSun", "宋体"]),
    ("Fangsong SC", &["Fangsong SC", "仿宋-简", "FangSong", "仿宋", "仿宋_GB2312", "STFangsong", "SimSun", "宋体"]),
    ("仿宋-简", &["仿宋-简", "Fangsong SC", "FangSong", "仿宋", "仿宋_GB2312", "STFangsong", "SimSun", "宋体"]),
    // ST / FangZheng Chinese engineering & official document fonts
    ("STZhongsong", &["STZhongsong", "华文中宋", "STSong", "华文宋体", "SimSun", "宋体", "Songti SC", "Noto Serif CJK SC"]),
    ("华文中宋", &["华文中宋", "STZhongsong", "STSong", "华文宋体", "SimSun", "宋体", "Songti SC", "Noto Serif CJK SC"]),
    ("STSong", &["STSong", "华文宋体", "Songti SC", "SimSun", "宋体", "Noto Serif CJK SC"]),
    ("华文宋体", &["华文宋体", "STSong", "Songti SC", "SimSun", "宋体", "Noto Serif CJK SC"]),
    ("STFangsong", &["STFangsong", "华文仿宋", "FangSong", "仿宋", "SimSun", "宋体", "Noto Serif CJK SC"]),
    ("华文仿宋", &["华文仿宋", "STFangsong", "FangSong", "仿宋", "SimSun", "宋体", "Noto Serif CJK SC"]),
    ("STKaiti", &["STKaiti", "华文楷体", "KaiTi", "楷体", "Kaiti SC", "Noto Serif CJK SC"]),
    ("华文楷体", &["华文楷体", "STKaiti", "KaiTi", "楷体", "Kaiti SC", "Noto Serif CJK SC"]),
    ("STXihei", &["STXihei", "华文细黑", "SimHei", "黑体", "Heiti SC", "Noto Sans CJK SC"]),
    ("华文细黑", &["华文细黑", "STXihei", "SimHei", "黑体", "Heiti SC", "Noto Sans CJK SC"]),
    ("LiSu", &["LiSu", "隶书", "KaiTi", "楷体", "SimSun", "宋体"]),
    ("隶书", &["隶书", "LiSu", "KaiTi", "楷体", "SimSun", "宋体"]),
    ("YouYuan", &["YouYuan", "幼圆", "Microsoft YaHei", "微软雅黑", "SimHei", "黑体"]),
    ("幼圆", &["幼圆", "YouYuan", "Microsoft YaHei", "微软雅黑", "SimHei", "黑体"]),
    ("FZXiaoBiaoSong-B05S", &["FZXiaoBiaoSong-B05S", "方正小标宋简体", "STZhongsong", "华文中宋", "SimSun", "宋体"]),
    ("方正小标宋简体", &["方正小标宋简体", "FZXiaoBiaoSong-B05S", "STZhongsong", "华文中宋", "SimSun", "宋体"]),
    // Latin Office core fonts
    ("Calibri", &["Calibri", "Carlito", "Liberation Sans", "DejaVu Sans", "Arial"]),
    ("Cambria", &["Cambria", "Caladea", "Liberation Serif", "DejaVu Serif", "Times New Roman"]),
    ("Times New Roman", &["Times New Roman", "Liberation Serif", "Tinos", "DejaVu Serif", "Georgia"]),
    ("Arial", &["Arial", "Liberation Sans", "Arimo", "Helvetica", "DejaVu Sans"]),
    ("Segoe UI", &["Segoe UI", "Helvetica Neue", "Liberation Sans", "DejaVu Sans", "Arial"]),
    ("Consolas", &["Consolas", "Liberation Mono", "DejaVu Sans Mono", "Menlo", "Courier New"]),
    ("Courier New", &["Courier New", "Liberation Mono", "Cousine", "DejaVu Sans Mono"]),
];

fn build_sys_font_registry_from_entries(entries: &[FontFaceEntry]) -> SysFontRegistry {
    let mut path_to_idx: HashMap<PathBuf, usize> = HashMap::new();
    let mut files: Vec<PathBuf> = Vec::new();
    let mut families: BTreeMap<String, FontStyleSlots> = BTreeMap::new();
    let mut lower_index: HashMap<String, String> = HashMap::new();
    let mut file_faces: HashMap<usize, Vec<(u32, u16, bool)>> = HashMap::new();
    let mut face_sibling_names: HashMap<(usize, u32), Vec<String>> = HashMap::new();

    for entry in entries {
        let file_idx = match path_to_idx.get(&entry.path) {
            Some(&idx) => idx,
            None => {
                let idx = files.len();
                files.push(entry.path.clone());
                path_to_idx.insert(entry.path.clone(), idx);
                idx
            }
        };
        let flist = file_faces.entry(file_idx).or_default();
        if !flist.iter().any(|&(fi, _, _)| fi == entry.face_index) {
            flist.push((entry.face_index, entry.weight, entry.is_monospaced));
        }
        let siblings = face_sibling_names
            .entry((file_idx, entry.face_index))
            .or_default();
        for fam in &entry.families {
            if !siblings.iter().any(|s| s == fam) {
                siblings.push(fam.clone());
            }
            let slots = families.entry(fam.clone()).or_default();
            slots.insert(
                file_idx,
                entry.face_index,
                entry.weight,
                entry.is_italic,
                entry.is_monospaced,
            );
            lower_index
                .entry(fam.to_lowercase())
                .or_insert_with(|| fam.clone());
        }
    }

    // Add standard Chinese GB2312 & Latin Office aliases pointing to installed fonts or fallbacks.
    for &(alias, candidates) in OFFICE_FONT_ALIASES {
        if lower_index.contains_key(&alias.to_lowercase()) {
            continue;
        }
        let resolved = candidates
            .iter()
            .find_map(|c| lower_index.get(&c.to_lowercase()).and_then(|k| families.get(k)))
            .cloned();
        if let Some(slots) = resolved {
            families.insert(alias.to_string(), slots);
            lower_index.insert(alias.to_lowercase(), alias.to_string());
        }
    }

    // Parse OS/2 + head + hhea + post table headers once per unique font file (<1 KB I/O/file).
    let mut parsed_metrics: HashMap<(usize, u32), SfntFontMetrics> = HashMap::new();
    for (file_idx, path) in files.iter().enumerate() {
        if let Some(faces) = file_faces.get(&file_idx) {
            parse_metrics_for_file(path, faces, &mut parsed_metrics, file_idx);
        }
    }

    // Collect emitted `__fonts_infos` rows in exact index order (excluding any empty slots).
    let info_order: Vec<(&str, &FontStyleSlots)> = families
        .iter()
        .filter(|(_, slots)| slots.regular_pair().0 >= 0)
        .map(|(name, slots)| (name.as_str(), slots))
        .collect();

    // Build `g_fonts_selection_bin` records in exact 1:1 bijection with `__fonts_infos` names,
    // with `m_wsFontPath = "sys_<file_idx>"` matching `__fonts_files` so `ListMap[fa.id]` and
    // `AscFonts.g_map_font_index[m_wsFontName]` ALWAYS resolve cleanly across Word/Cell/Slide.
    let mut selection_records: Vec<FontSelectionRecord<'_>> =
        Vec::with_capacity(info_order.len() * 2);
    for &(name, slots) in &info_order {
        let is_cjk_name = is_chinese_office_family(name);
        let style_slots: [(Option<FontSlot>, bool, bool); 4] = [
            (slots.r, false, false),
            (slots.i, true, false),
            (slots.b, false, true),
            (slots.bi, true, true),
        ];
        let mut emitted_any = false;
        for (slot_opt, is_italic, is_bold) in style_slots {
            let Some(slot) = slot_opt else {
                continue;
            };
            emitted_any = true;
            let mut metrics = parsed_metrics
                .get(&(slot.file_idx, slot.face_idx))
                .copied()
                .unwrap_or_else(|| {
                    default_fallback_metrics(slot.weight, slot.is_monospaced, is_cjk_name)
                });
            if is_cjk_name && (metrics.code_page_ranges[0] & CP_CHINESE_MASK) == 0 {
                metrics.code_page_ranges[0] |= CP936_SIMPLIFIED_CHINESE_BIT;
                if (metrics.unicode_ranges[1] & CJK_UNIFIED_UR2_BIT) == 0 {
                    metrics.unicode_ranges[1] |= CJK_UNIFIED_UR2_BIT;
                }
            }
            let alt_names = face_sibling_names
                .get(&(slot.file_idx, slot.face_idx))
                .map(|sibs| {
                    sibs.iter()
                        .filter(|s| s.as_str() != name)
                        .cloned()
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            selection_records.push(FontSelectionRecord {
                font_name: name,
                alt_names,
                font_path: format!("sys_{}", slot.file_idx),
                face_index: slot.face_idx as i32,
                is_italic,
                is_bold,
                metrics,
            });
        }
        // Defensive fallback if `first` was somehow set without populating r/i/b/bi.
        if !emitted_any {
            if let Some((file_idx, face_idx)) = slots.first {
                let mut metrics = parsed_metrics
                    .get(&(file_idx, face_idx))
                    .copied()
                    .unwrap_or_else(|| default_fallback_metrics(400, false, is_cjk_name));
                if is_cjk_name && (metrics.code_page_ranges[0] & CP_CHINESE_MASK) == 0 {
                    metrics.code_page_ranges[0] |= CP936_SIMPLIFIED_CHINESE_BIT;
                }
                selection_records.push(FontSelectionRecord {
                    font_name: name,
                    alt_names: Vec::new(),
                    font_path: format!("sys_{file_idx}"),
                    face_index: face_idx as i32,
                    is_italic: false,
                    is_bold: false,
                    metrics,
                });
            }
        }
    }

    let selection_b64 = encode_fonts_selection_bin(&selection_records);
    let fonts_ranges = build_fonts_ranges(&files, &info_order);

    // Build exact ONLYOFFICE AllFonts.js v2 script:
    //   window["__all_fonts_js_version__"] = 2;
    //   window["__fonts_files"] = ["sys_0", ...];
    //   window["__fonts_infos"] = [[name, idxR, faceR, idxI, faceI, idxB, faceB, idxBI, faceBI], ...];
    //   window["__fonts_ranges"] = [start, end, infoIdx, ...];
    //   window["g_fonts_selection_bin"] = "<base64>";
    let mut js = String::with_capacity(
        files.len() * 16 + info_order.len() * 56 + fonts_ranges.len() * 16 + selection_b64.len() + 256,
    );
    js.push_str("window[\"__all_fonts_js_version__\"] = 2;\n");
    js.push_str("window[\"__fonts_files\"] = [");
    for i in 0..files.len() {
        if i > 0 {
            js.push(',');
        }
        js.push_str(&format!("\"sys_{i}\""));
    }
    js.push_str("];\n");

    js.push_str("window[\"__fonts_infos\"] = [\n");
    for (idx, &(name, slots)) in info_order.iter().enumerate() {
        let (idx_r, face_r) = slots.regular_pair();
        let (idx_i, face_i) = FontStyleSlots::pair(slots.i);
        let (idx_b, face_b) = FontStyleSlots::pair(slots.b);
        let (idx_bi, face_bi) = FontStyleSlots::pair(slots.bi);
        if idx > 0 {
            js.push_str(",\n");
        }
        let escaped = serde_json::to_string(name).unwrap_or_else(|_| "\"\"".into());
        // EXACT ONLYOFFICE TUPLE ORDER: ITALIC (idxI, faceI) BEFORE BOLD (idxB, faceB)!
        js.push_str(&format!(
            "[{escaped},{idx_r},{face_r},{idx_i},{face_i},{idx_b},{face_b},{idx_bi},{face_bi}]"
        ));
    }
    js.push_str("\n];\n");

    js.push_str("window[\"__fonts_ranges\"] = [");
    for (idx, &(start, end, info_idx)) in fonts_ranges.iter().enumerate() {
        if idx > 0 {
            js.push(',');
        }
        js.push_str(&format!("{start},{end},{info_idx}"));
    }
    js.push_str("];\n");
    js.push_str("window[\"g_fonts_selection_bin\"] = \"");
    js.push_str(&selection_b64);
    js.push_str("\";\n");

    SysFontRegistry {
        files,
        all_fonts_js: js,
    }
}

async fn serve_sys_font_route(
    stream: &mut TcpStream,
    raw_rel: &str,
    listen_port: u16,
    is_head: bool,
    close_conn: bool,
) -> bool {
    let origin = format!("http://127.0.0.1:{listen_port}");

    if raw_rel == "AllFonts.js" {
        let reg = match tokio::task::spawn_blocking(get_sys_font_registry).await {
            Ok(r) => r,
            Err(_) => {
                let _ = write_error_response(stream, 500, "Internal Server Error", &[], true).await;
                return false;
            }
        };
        let bytes = reg.all_fonts_js.as_bytes();
        let body = if is_head { &[][..] } else { bytes };
        let extra = [
            ("Cache-Control", "public, max-age=3600"),
            ("Access-Control-Allow-Origin", origin.as_str()),
        ];
        return write_http_response(
            stream,
            200,
            "application/javascript; charset=utf-8",
            bytes.len(),
            body,
            &extra,
            close_conn,
        )
        .await
        .is_ok();
    }

    let (apply_xor, font_id) = if let Some(fid) = raw_rel.strip_prefix("f/") {
        (true, fid)
    } else if let Some(fid) = raw_rel.strip_prefix("raw/") {
        (false, fid)
    } else {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    };

    let Some(idx) = parse_sys_font_id(font_id) else {
        let _ = write_error_response(stream, 400, "Bad Request", &[], close_conn).await;
        return !close_conn;
    };

    let reg = match tokio::task::spawn_blocking(get_sys_font_registry).await {
        Ok(r) => r,
        Err(_) => {
            let _ = write_error_response(stream, 500, "Internal Server Error", &[], true).await;
            return false;
        }
    };
    let Some(font_path) = reg.files.get(idx) else {
        let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
        return !close_conn;
    };

    let mut file = match tokio::fs::File::open(font_path).await {
        Ok(f) => f,
        Err(_) => {
            let _ = write_error_response(stream, 404, "Not Found", &[], close_conn).await;
            return !close_conn;
        }
    };
    let meta = match file.metadata().await {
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

    let conn = if close_conn { "close" } else { "keep-alive" };
    let head = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: application/octet-stream\r\n\
         Content-Length: {}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Cache-Control: public, max-age=3600\r\n\
         Access-Control-Allow-Origin: {origin}\r\n\
         Connection: {conn}\r\n\r\n",
        meta.len()
    );
    if stream.write_all(head.as_bytes()).await.is_err() {
        return false;
    }
    if is_head {
        return stream.flush().await.is_ok();
    }

    if apply_xor {
        // Read ONLY up to 32 bytes for ODTTF XOR mask, then stream the rest directly.
        let mut prefix = [0u8; 32];
        let mut filled = 0usize;
        while filled < prefix.len() {
            match file.read(&mut prefix[filled..]).await {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(_) => return false,
            }
        }
        apply_odttf_xor(&mut prefix[..filled]);
        if stream.write_all(&prefix[..filled]).await.is_err() {
            return false;
        }
    }

    if tokio::io::copy(&mut file, stream).await.is_err() {
        return false;
    }
    stream.flush().await.is_ok()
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
        "br" => "application/octet-stream",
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

        // 10. Per-pack CSP: `office-onlyoffice` gets `IFRAME_ONLYOFFICE_CSP`, while Univer keeps strict `IFRAME_OFFLINE_CSP`.
        let _oo_dir = seed_healthy_office_pack(&dirs, "office-onlyoffice");
        let (status, hdrs, _) = send_http(
            port,
            &format!(
                "GET /s/{token}/office-onlyoffice/index.html HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            hdrs.get("content-security-policy").map(String::as_str),
            Some(IFRAME_ONLYOFFICE_CSP)
        );

        // 11. Registered file blob streaming (`/s/<token>/blob/<blob-id>`) + release
        let sample_doc = tmp.join("large-report.docx");
        let sample_bytes = b"PK\x03\x04dummy-docx-stream-payload-1234567890";
        std::fs::write(&sample_doc, sample_bytes).unwrap();
        let blob_ep = server
            .register_file_blob(&crate::paths::normalize_path(&sample_doc), false)
            .unwrap();
        assert_eq!(blob_ep.size, sample_bytes.len() as u64);
        assert!(blob_ep.url.starts_with(&format!("http://127.0.0.1:{port}/s/{token}/blob/")));

        let (status, hdrs, body) = send_http(
            port,
            &format!(
                "GET /s/{token}/blob/{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
                blob_ep.blob_id
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body.as_slice(), sample_bytes);
        assert_eq!(hdrs.get("cache-control").map(String::as_str), Some("no-store"));
        assert_eq!(
            hdrs.get("access-control-allow-origin").map(String::as_str),
            Some(format!("http://127.0.0.1:{port}").as_str())
        );

        let (status, hdrs, body) = send_http(
            port,
            &format!(
                "HEAD /s/{token}/blob/{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
                blob_ep.blob_id
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert!(body.is_empty());
        assert_eq!(
            hdrs.get("content-length").map(String::as_str),
            Some(sample_bytes.len().to_string().as_str())
        );

        // Wrong token on blob -> 401
        let (status, _, _) = send_http(
            port,
            &format!(
                "GET /s/wrongtoken/blob/{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
                blob_ep.blob_id
            ),
        )
        .await;
        assert_eq!(status, 401);

        // Releasing blob immediately yields 404
        assert!(server.release_file_blob(&blob_ep.blob_id));
        let (status, _, _) = send_http(
            port,
            &format!(
                "GET /s/{token}/blob/{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
                blob_ep.blob_id
            ),
        )
        .await;
        assert_eq!(status, 404);

        server.shutdown();
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[derive(Debug, PartialEq, Eq)]
    struct DecodedSelectionRecord {
        rec_len: u32,
        font_name: String,
        alt_names: Vec<String>,
        font_path: String,
        face_index: i32,
        is_italic: bool,
        is_bold: bool,
        is_fixed: bool,
        panose: [u8; 10],
        unicode_ranges: [u32; 4],
        code_page_ranges: [u32; 2],
        weight: u16,
        width: u16,
        family_class: i16,
        font_format: i16,
        avg_char_width: i16,
        ascent: i16,
        descent: i16,
        line_gap: i16,
        x_height: i16,
        cap_height: i16,
        fs_type: u16,
    }

    /// Bit-exact Rust mirror of `sdkjs/{word,cell,slide}/sdk-all.js`
    /// `k.prototype.Init` + `g.prototype.fromStream` (`__all_fonts_js_version__ == 2`).
    fn decode_sdk_selection_bin_v2(b64: &str) -> Vec<DecodedSelectionRecord> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .expect("valid base64");
        let mut cur = 0usize;

        let read_u32 = |c: &mut usize| -> u32 {
            let v = u32::from_le_bytes(bytes[*c..*c + 4].try_into().unwrap());
            *c += 4;
            v
        };
        let read_i32 = |c: &mut usize| -> i32 {
            let v = i32::from_le_bytes(bytes[*c..*c + 4].try_into().unwrap());
            *c += 4;
            v
        };
        let read_u16 = |c: &mut usize| -> u16 {
            let v = u16::from_le_bytes(bytes[*c..*c + 2].try_into().unwrap());
            *c += 2;
            v
        };
        let read_i16 = |c: &mut usize| -> i16 {
            let v = i16::from_le_bytes(bytes[*c..*c + 2].try_into().unwrap());
            *c += 2;
            v
        };
        let read_utf8 = |c: &mut usize| -> String {
            let len = read_u32(c) as usize;
            let s = std::str::from_utf8(&bytes[*c..*c + len])
                .expect("valid utf8")
                .to_string();
            *c += len;
            s
        };

        let count = read_u32(&mut cur) as usize;
        let mut records = Vec::with_capacity(count);
        for _ in 0..count {
            let start = cur;
            let rec_len = read_u32(&mut cur);
            let font_name = read_utf8(&mut cur);
            let alt_count = read_u32(&mut cur) as usize;
            let mut alt_names = Vec::with_capacity(alt_count);
            for _ in 0..alt_count {
                alt_names.push(read_utf8(&mut cur));
            }
            let font_path = read_utf8(&mut cur);
            let face_index = read_i32(&mut cur);
            let is_italic = read_i32(&mut cur) == 1;
            let is_bold = read_i32(&mut cur) == 1;
            let is_fixed = read_i32(&mut cur) == 1;
            let pan_len = read_i32(&mut cur);
            assert_eq!(pan_len, 10, "PANOSE length must be 10");
            let mut panose = [0u8; 10];
            panose.copy_from_slice(&bytes[cur..cur + 10]);
            cur += 10;
            let unicode_ranges = [
                read_u32(&mut cur),
                read_u32(&mut cur),
                read_u32(&mut cur),
                read_u32(&mut cur),
            ];
            let code_page_ranges = [read_u32(&mut cur), read_u32(&mut cur)];
            let weight = read_u16(&mut cur);
            let width = read_u16(&mut cur);
            let family_class = read_i16(&mut cur);
            let font_format = read_i16(&mut cur);
            let avg_char_width = read_i16(&mut cur);
            let ascent = read_i16(&mut cur);
            let descent = read_i16(&mut cur);
            let line_gap = read_i16(&mut cur);
            let x_height = read_i16(&mut cur);
            let cap_height = read_i16(&mut cur);
            let fs_type = read_u16(&mut cur);

            assert_eq!(
                cur - start,
                rec_len as usize,
                "record byte length mismatch for {font_name}"
            );
            records.push(DecodedSelectionRecord {
                rec_len,
                font_name,
                alt_names,
                font_path,
                face_index,
                is_italic,
                is_bold,
                is_fixed,
                panose,
                unicode_ranges,
                code_page_ranges,
                weight,
                width,
                family_class,
                font_format,
                avg_char_width,
                ascent,
                descent,
                line_gap,
                x_height,
                cap_height,
                fs_type,
            });
        }
        assert_eq!(
            cur,
            bytes.len(),
            "zero leftover trailing bytes expected in g_fonts_selection_bin"
        );
        records
    }

    fn extract_js_string_var<'a>(js: &'a str, var_name: &str) -> &'a str {
        let prefix = format!("window[\"{var_name}\"] = \"");
        let start = js
            .find(&prefix)
            .unwrap_or_else(|| panic!("missing {var_name}"))
            + prefix.len();
        let rest = &js[start..];
        let end = rest.find("\";").expect("closing quote");
        &rest[..end]
    }

    fn extract_js_json_array(js: &str, var_name: &str) -> serde_json::Value {
        let prefix = format!("window[\"{var_name}\"] = ");
        let start = js
            .find(&prefix)
            .unwrap_or_else(|| panic!("missing {var_name}"))
            + prefix.len();
        let rest = &js[start..];
        let end = rest.find(";\n").expect("closing semicolon");
        serde_json::from_str(&rest[..end]).expect("valid JSON array")
    }

    /// Builds a minimal synthetic SFNT font buffer with `head`, `hhea`, `OS/2`, `post`, and optional `cmap`.
    #[allow(clippy::too_many_arguments)]
    fn build_synthetic_sfnt(
        sfnt_tag: [u8; 4],
        upm: u16,
        os2_ver: u16,
        panose: [u8; 10],
        ur: [u32; 4],
        cpr: [u32; 2],
        weight: u16,
        width: u16,
        fs_type: u16,
        family_class: i16,
        avg_w: i16,
        typo_asc: i16,
        typo_desc: i16,
        typo_gap: i16,
        x_height: i16,
        cap_height: i16,
        is_fixed: bool,
        cmap: Option<Vec<u8>>,
    ) -> Vec<u8> {
        let mut head = vec![0u8; 54];
        head[18..20].copy_from_slice(&upm.to_be_bytes());

        let mut hhea = vec![0u8; 36];
        hhea[4..6].copy_from_slice(&typo_asc.to_be_bytes());
        hhea[6..8].copy_from_slice(&typo_desc.to_be_bytes());
        hhea[8..10].copy_from_slice(&typo_gap.to_be_bytes());

        let os2_len = match os2_ver {
            0 => 78,
            1 => 86,
            _ => 96,
        };
        let mut os2 = vec![0u8; os2_len];
        os2[0..2].copy_from_slice(&os2_ver.to_be_bytes());
        os2[2..4].copy_from_slice(&avg_w.to_be_bytes());
        os2[4..6].copy_from_slice(&weight.to_be_bytes());
        os2[6..8].copy_from_slice(&width.to_be_bytes());
        os2[8..10].copy_from_slice(&fs_type.to_be_bytes());
        os2[30..32].copy_from_slice(&family_class.to_be_bytes());
        os2[32..42].copy_from_slice(&panose);
        for i in 0..4 {
            os2[42 + i * 4..46 + i * 4].copy_from_slice(&ur[i].to_be_bytes());
        }
        os2[68..70].copy_from_slice(&typo_asc.to_be_bytes());
        os2[70..72].copy_from_slice(&typo_desc.to_be_bytes());
        os2[72..74].copy_from_slice(&typo_gap.to_be_bytes());
        if os2_ver >= 1 {
            os2[78..82].copy_from_slice(&cpr[0].to_be_bytes());
            os2[82..86].copy_from_slice(&cpr[1].to_be_bytes());
        }
        if os2_ver >= 2 {
            os2[86..88].copy_from_slice(&x_height.to_be_bytes());
            os2[88..90].copy_from_slice(&cap_height.to_be_bytes());
        }

        let mut post = vec![0u8; 32];
        post[12..16].copy_from_slice(&(if is_fixed { 1u32 } else { 0u32 }).to_be_bytes());

        let mut tables: Vec<([u8; 4], Vec<u8>)> = vec![
            (*b"OS/2", os2),
            (*b"head", head),
            (*b"hhea", hhea),
            (*b"post", post),
        ];
        if let Some(c) = cmap {
            tables.push((*b"cmap", c));
        }

        let num_tables = tables.len() as u16;
        let header_size = 12 + tables.len() * 16;
        let mut out = Vec::new();
        out.extend_from_slice(&sfnt_tag);
        out.extend_from_slice(&num_tables.to_be_bytes());
        out.extend_from_slice(&[0u8; 6]);

        let mut offset = header_size as u32;
        for (tag, data) in &tables {
            out.extend_from_slice(tag);
            out.extend_from_slice(&0u32.to_be_bytes());
            out.extend_from_slice(&offset.to_be_bytes());
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            offset += ((data.len() + 3) & !3) as u32;
        }
        for (_, data) in tables {
            out.extend_from_slice(&data);
            while !out.len().is_multiple_of(4) {
                out.push(0);
            }
        }
        out
    }

    fn build_synthetic_cmap_fmt12(groups: &[(u32, u32, u32)]) -> Vec<u8> {
        let sub_off = 12u32;
        let sub_len = (16 + groups.len() * 12) as u32;
        let mut out = Vec::with_capacity(sub_off as usize + sub_len as usize);
        out.extend_from_slice(&0u16.to_be_bytes()); // version
        out.extend_from_slice(&1u16.to_be_bytes()); // numTables
        out.extend_from_slice(&3u16.to_be_bytes()); // platform 3 (Windows)
        out.extend_from_slice(&10u16.to_be_bytes()); // encoding 10 (Unicode full)
        out.extend_from_slice(&sub_off.to_be_bytes());
        // Format 12 subtable
        out.extend_from_slice(&12u16.to_be_bytes());
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&sub_len.to_be_bytes());
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(&(groups.len() as u32).to_be_bytes());
        for &(s, e, gid) in groups {
            out.extend_from_slice(&s.to_be_bytes());
            out.extend_from_slice(&e.to_be_bytes());
            out.extend_from_slice(&gid.to_be_bytes());
        }
        out
    }

    fn build_synthetic_cmap_fmt4(segs: &[(u16, u16, u16)]) -> Vec<u8> {
        // Each segment has idRangeOffset = 0, idDelta = seg.2
        let seg_count = segs.len() + 1; // + sentinel 0xFFFF
        let seg_count_x2 = (seg_count * 2) as u16;
        let sub_len = (16 + seg_count * 8) as u16;
        let sub_off = 12u32;
        let mut out = Vec::new();
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&3u16.to_be_bytes()); // Windows
        out.extend_from_slice(&1u16.to_be_bytes()); // Unicode BMP
        out.extend_from_slice(&sub_off.to_be_bytes());
        // Format 4 header
        out.extend_from_slice(&4u16.to_be_bytes());
        out.extend_from_slice(&sub_len.to_be_bytes());
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&seg_count_x2.to_be_bytes());
        out.extend_from_slice(&[0u8; 6]); // searchRange, entrySelector, rangeShift
        // endCode
        for &(_, end, _) in segs {
            out.extend_from_slice(&end.to_be_bytes());
        }
        out.extend_from_slice(&0xFFFFu16.to_be_bytes());
        // reservedPad
        out.extend_from_slice(&0u16.to_be_bytes());
        // startCode
        for &(start, _, _) in segs {
            out.extend_from_slice(&start.to_be_bytes());
        }
        out.extend_from_slice(&0xFFFFu16.to_be_bytes());
        // idDelta
        for &(_, _, delta) in segs {
            out.extend_from_slice(&delta.to_be_bytes());
        }
        out.extend_from_slice(&1u16.to_be_bytes());
        // idRangeOffset (all 0)
        for _ in 0..seg_count {
            out.extend_from_slice(&0u16.to_be_bytes());
        }
        out
    }

    /// Bundles two standalone SFNT buffers into a valid `.ttc` TrueType Collection.
    fn build_synthetic_ttc(faces: &[Vec<u8>]) -> Vec<u8> {
        let ttc_hdr_len = 12 + faces.len() * 4;
        let mut offsets = Vec::with_capacity(faces.len());
        let mut cur_off = ttc_hdr_len as u32;
        for f in faces {
            offsets.push(cur_off);
            cur_off += ((f.len() + 3) & !3) as u32;
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"ttcf");
        out.extend_from_slice(&0x0001_0000u32.to_be_bytes());
        out.extend_from_slice(&(faces.len() as u32).to_be_bytes());
        for &o in &offsets {
            out.extend_from_slice(&o.to_be_bytes());
        }
        for (face_bytes, &base_off) in faces.iter().zip(&offsets) {
            let mut patched = face_bytes.clone();
            let num_tables = u16::from_be_bytes([patched[4], patched[5]]) as usize;
            for t in 0..num_tables {
                let off_pos = 12 + t * 16 + 8;
                let rel = u32::from_be_bytes(patched[off_pos..off_pos + 4].try_into().unwrap());
                patched[off_pos..off_pos + 4].copy_from_slice(&(rel + base_off).to_be_bytes());
            }
            out.extend_from_slice(&patched);
            while !out.len().is_multiple_of(4) {
                out.push(0);
            }
        }
        out
    }

    #[test]
    fn odttf_xor_masks_only_first_32_bytes_and_tuple_order_and_aliases() {
        // 1. ODTTF 32-byte XOR mask: mutates only bytes 0..32, leaves 32.. untouched, reversible
        let orig: Vec<u8> = (0u8..128u8).collect();
        let mut masked = orig.clone();
        apply_odttf_xor(&mut masked);
        for i in 0..32 {
            assert_eq!(masked[i], orig[i] ^ GUID_ODTTF[i % 16]);
        }
        assert_eq!(&masked[32..], &orig[32..]);
        apply_odttf_xor(&mut masked);
        assert_eq!(masked, orig);

        // 2. Font ID parser strictly accepts `^sys_[0-9]+$`
        assert_eq!(parse_sys_font_id("sys_0"), Some(0));
        assert_eq!(parse_sys_font_id("sys_42"), Some(42));
        for bad in ["", "sys_", "sys_abc", "sys_-1", "../sys_0", "sys_0/extra", "0"] {
            assert_eq!(parse_sys_font_id(bad), None, "expected None for {bad:?}");
        }

        // 3. AllFonts.js v2 tuple slot order (Italic BEFORE Bold!), `.ttc` face indices,
        //    Chinese GB2312 / Latin Office alias generation, and non-empty `g_fonts_selection_bin`
        let entries = vec![
            FontFaceEntry {
                path: PathBuf::from("/fonts/simsun.ttc"),
                face_index: 0,
                weight: 400,
                is_italic: false,
                is_monospaced: false,
                families: vec!["SimSun".into(), "宋体".into()],
            },
            FontFaceEntry {
                path: PathBuf::from("/fonts/simsun.ttc"),
                face_index: 1,
                weight: 400,
                is_italic: false,
                is_monospaced: true,
                families: vec!["NSimSun".into()],
            },
            FontFaceEntry {
                path: PathBuf::from("/fonts/simhei.ttf"),
                face_index: 0,
                weight: 400,
                is_italic: false,
                is_monospaced: false,
                families: vec!["SimHei".into()],
            },
            FontFaceEntry {
                path: PathBuf::from("/fonts/arial_r.ttf"),
                face_index: 0,
                weight: 400,
                is_italic: false,
                is_monospaced: false,
                families: vec!["Arial".into()],
            },
            FontFaceEntry {
                path: PathBuf::from("/fonts/arial_b.ttf"),
                face_index: 0,
                weight: 700,
                is_italic: false,
                is_monospaced: false,
                families: vec!["Arial".into()],
            },
            FontFaceEntry {
                path: PathBuf::from("/fonts/arial_i.ttf"),
                face_index: 0,
                weight: 400,
                is_italic: true,
                is_monospaced: false,
                families: vec!["Arial".into()],
            },
            FontFaceEntry {
                path: PathBuf::from("/fonts/arial_bi.ttf"),
                face_index: 0,
                weight: 700,
                is_italic: true,
                is_monospaced: false,
                families: vec!["Arial".into()],
            },
        ];

        let reg = build_sys_font_registry_from_entries(&entries);
        // simsun.ttc shared across 2 faces => 6 distinct files (0..5)
        assert_eq!(reg.files.len(), 6);
        let js = &reg.all_fonts_js;
        assert!(js.contains("window[\"__all_fonts_js_version__\"] = 2;"));
        assert!(js.contains("window[\"__fonts_files\"] = [\"sys_0\",\"sys_1\",\"sys_2\",\"sys_3\",\"sys_4\",\"sys_5\"];"));
        assert!(js.contains("window[\"__fonts_ranges\"] = [];"));

        // Arial: R=2, B=3, I=4, BI=5 -> tuple order MUST be [name, R, I, B, BI] = [2,0, 4,0, 3,0, 5,0]
        assert!(
            js.contains("[\"Arial\",2,0,4,0,3,0,5,0]"),
            "expected Italic (4,0) BEFORE Bold (3,0) in:\n{js}"
        );
        // NSimSun uses .ttc face_index = 1 on file 0
        assert!(js.contains("[\"NSimSun\",0,1,-1,-1,-1,-1,-1,-1]"));
        // Chinese aliases: 黑体 -> SimHei (file 1), 仿宋_GB2312 -> fallback SimSun (file 0)
        assert!(js.contains("[\"宋体\",0,0,-1,-1,-1,-1,-1,-1]"));
        assert!(js.contains("[\"黑体\",1,0,-1,-1,-1,-1,-1,-1]"));
        assert!(js.contains("[\"仿宋_GB2312\",0,0,-1,-1,-1,-1,-1,-1]"));
        // Latin fallback: Calibri -> Arial when Carlito/Calibri absent
        assert!(js.contains("[\"Calibri\",2,0,4,0,3,0,5,0]"));

        // g_fonts_selection_bin MUST be non-empty and decode cleanly via sdk-all.js v2 reader
        let sel_b64 = extract_js_string_var(js, "g_fonts_selection_bin");
        assert!(!sel_b64.is_empty());
        let decoded = decode_sdk_selection_bin_v2(sel_b64);
        assert!(decoded.len() >= 10);

        let arial_recs: Vec<_> = decoded.iter().filter(|r| r.font_name == "Arial").collect();
        assert_eq!(arial_recs.len(), 4);
        assert!(arial_recs.iter().any(|r| r.font_path == "sys_2" && !r.is_italic && !r.is_bold));
        assert!(arial_recs.iter().any(|r| r.font_path == "sys_4" && r.is_italic && !r.is_bold));
        assert!(arial_recs.iter().any(|r| r.font_path == "sys_3" && !r.is_italic && r.is_bold));
        assert!(arial_recs.iter().any(|r| r.font_path == "sys_5" && r.is_italic && r.is_bold));

        let simsun = decoded.iter().find(|r| r.font_name == "SimSun").unwrap();
        assert_eq!(simsun.font_path, "sys_0");
        assert_eq!(simsun.face_index, 0);
        assert_eq!(simsun.alt_names, vec!["宋体"]);
        assert_ne!(simsun.code_page_ranges[0] & CP_CHINESE_MASK, 0);

        let fangsong_gb = decoded.iter().find(|r| r.font_name == "仿宋_GB2312").unwrap();
        assert_eq!(fangsong_gb.font_path, "sys_0");
        assert_ne!(fangsong_gb.code_page_ranges[0] & CP_CHINESE_MASK, 0);
    }

    #[test]
    fn sfnt_ttc_metrics_cmap_and_selection_bin_bit_exact_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("byndery-sfnt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();

        // 1. 2048-UPM TrueType Latin font (Calibri-like metrics + cmap format 4)
        let latin_path = tmp.join("calibri_synth.ttf");
        let latin_cmap = build_synthetic_cmap_fmt4(&[(0x0020, 0x007E, 1), (0x00A0, 0x00FF, 1)]);
        let latin_bytes = build_synthetic_sfnt(
            [0x00, 0x01, 0x00, 0x00],
            2048,
            3,
            [2, 15, 5, 2, 2, 2, 4, 3, 2, 4],
            [0xE400_2EFF, 0xC000_247B, 0x9, 0x0],
            [0x2000_01FF, 0x0],
            400,
            5,
            8,
            2048,
            1067,
            1536,
            -512,
            452,
            951,
            1294,
            false,
            Some(latin_cmap),
        );
        std::fs::write(&latin_path, &latin_bytes).unwrap();

        // 2. 256-UPM 2-face `.ttc` CJK collection (SimSun face 0 + NSimSun face 1 + cmap format 12)
        let cjk_path = tmp.join("simsun_synth.ttc");
        let cjk_cmap = build_synthetic_cmap_fmt12(&[
            (0x0020, 0x007E, 1),
            (0x3000, 0x303F, 100),
            (0x4E00, 0x9FFF, 200),
        ]);
        let simsun_face = build_synthetic_sfnt(
            [0x00, 0x01, 0x00, 0x00],
            256,
            3,
            [2, 1, 6, 0, 3, 1, 1, 1, 1, 1],
            [0x0203, 0x288F_0000, 0x6, 0x0],
            [0x0004_0001, 0x0],
            400,
            5,
            8,
            0,
            128,
            220,
            -36,
            36,
            116,
            175,
            false,
            Some(cjk_cmap.clone()),
        );
        let nsimsun_face = build_synthetic_sfnt(
            [0x00, 0x01, 0x00, 0x00],
            256,
            0, // OS/2 v0 (no codePageRange fields — must auto-infer CP936 from UR2 bit 27!)
            [2, 1, 6, 9, 3, 1, 1, 1, 1, 1],
            [0x0203, 0x288F_0000, 0x6, 0x0],
            [0, 0],
            400,
            5,
            8,
            0,
            128,
            220,
            -36,
            36,
            0,
            0,
            true,
            Some(cjk_cmap),
        );
        std::fs::write(&cjk_path, build_synthetic_ttc(&[simsun_face, nsimsun_face])).unwrap();

        // 3. 1000-UPM OpenType CFF (`OTTO`) font
        let otf_path = tmp.join("custom_cff.otf");
        let otf_bytes = build_synthetic_sfnt(
            *b"OTTO",
            1000,
            3,
            [2, 2, 6, 3, 5, 4, 5, 2, 3, 4],
            [0x0001, 0, 0, 0],
            [0x0001, 0],
            700,
            5,
            0,
            261,
            510,
            810,
            -210,
            150,
            500,
            710,
            false,
            None,
        );
        std::fs::write(&otf_path, &otf_bytes).unwrap();

        let entries = vec![
            FontFaceEntry {
                path: latin_path,
                face_index: 0,
                weight: 400,
                is_italic: false,
                is_monospaced: false,
                families: vec!["Arial".into()],
            },
            FontFaceEntry {
                path: cjk_path.clone(),
                face_index: 0,
                weight: 400,
                is_italic: false,
                is_monospaced: false,
                families: vec!["SimSun".into(), "宋体".into()],
            },
            FontFaceEntry {
                path: cjk_path,
                face_index: 1,
                weight: 400,
                is_italic: false,
                is_monospaced: true,
                families: vec!["NSimSun".into()],
            },
            FontFaceEntry {
                path: otf_path,
                face_index: 0,
                weight: 700,
                is_italic: true,
                is_monospaced: false,
                families: vec!["CustomCFF".into()],
            },
        ];

        let reg = build_sys_font_registry_from_entries(&entries);
        let js = &reg.all_fonts_js;
        let sel_b64 = extract_js_string_var(js, "g_fonts_selection_bin");
        let decoded = decode_sdk_selection_bin_v2(sel_b64);

        // Verify exact 1000-em scaling on 2048-UPM Calibri-like font (matches ONLYOFFICE allfontsgen!)
        let arial = decoded.iter().find(|r| r.font_name == "Arial").unwrap();
        assert_eq!(arial.font_path, "sys_0");
        assert_eq!(arial.font_format, 1);
        assert_eq!(arial.panose, [2, 15, 5, 2, 2, 2, 4, 3, 2, 4]);
        assert_eq!(arial.avg_char_width, 520);
        assert_eq!(arial.ascent, 750);
        assert_eq!(arial.descent, -250);
        assert_eq!(arial.line_gap, 220);
        assert_eq!(arial.x_height, 464);
        assert_eq!(arial.cap_height, 631);
        assert_eq!(arial.fs_type, 8);
        assert_eq!(arial.code_page_ranges, [0x2000_01FF, 0]);

        // Verify 256-UPM `.ttc` face 0 (`SimSun`) & face 1 (`NSimSun` with OS/2 v0 CP936 inference)
        let simsun = decoded.iter().find(|r| r.font_name == "SimSun").unwrap();
        assert_eq!(simsun.font_path, "sys_1");
        assert_eq!(simsun.face_index, 0);
        assert_eq!(simsun.avg_char_width, 500);
        assert_eq!(simsun.ascent, 859);
        assert_eq!(simsun.descent, -140);
        assert_eq!(simsun.line_gap, 140);
        assert_eq!(simsun.code_page_ranges[0], 0x0004_0001);
        assert!(!simsun.is_fixed);

        let nsimsun = decoded.iter().find(|r| r.font_name == "NSimSun").unwrap();
        assert_eq!(nsimsun.font_path, "sys_1");
        assert_eq!(nsimsun.face_index, 1);
        assert!(nsimsun.is_fixed);
        assert_ne!(
            nsimsun.code_page_ranges[0] & CP936_SIMPLIFIED_CHINESE_BIT,
            0,
            "OS/2 v0 CJK face must infer CP936 bit"
        );

        // Verify OpenType CFF (`OTTO`) sets `eFontFormat = 2` and preserves bold+italic
        let cff = decoded.iter().find(|r| r.font_name == "CustomCFF").unwrap();
        assert_eq!(cff.font_path, "sys_2");
        assert_eq!(cff.font_format, 2);
        assert!(cff.is_bold && cff.is_italic);
        assert_eq!(cff.weight, 700);
        assert_eq!(cff.ascent, 810);

        // Verify `__fonts_ranges`: Arial owns ASCII (0x20..=0x7E) & Latin-1 (0xA0..=0xFF),
        // SimSun fills uncovered CJK (0x3000..=0x303F, 0x4E00..=0x9FFF), sorted & disjoint!
        let infos = extract_js_json_array(js, "__fonts_infos");
        let info_arr = infos.as_array().unwrap();
        let arial_idx = info_arr
            .iter()
            .position(|v| v[0].as_str() == Some("Arial"))
            .unwrap();
        let simsun_idx = info_arr
            .iter()
            .position(|v| v[0].as_str() == Some("SimSun"))
            .unwrap();
        let ranges = extract_js_json_array(js, "__fonts_ranges");
        let r = ranges.as_array().unwrap();
        assert_eq!(r.len(), 12, "expected 4 triples, got {r:?}");
        let triples: Vec<(u64, u64, u64)> = r
            .as_chunks::<3>()
            .0
            .iter()
            .map(|c| (c[0].as_u64().unwrap(), c[1].as_u64().unwrap(), c[2].as_u64().unwrap()))
            .collect();
        assert_eq!(
            triples,
            vec![
                (0x0020, 0x007E, arial_idx as u64),
                (0x00A0, 0x00FF, arial_idx as u64),
                (0x3000, 0x303F, simsun_idx as u64),
                (0x4E00, 0x9FFF, simsun_idx as u64),
            ]
        );

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn live_os_fonts_selection_bin_and_ranges_invariants() {
        let t0 = std::time::Instant::now();
        let reg = scan_system_fonts_for_onlyoffice();
        let elapsed_ms = t0.elapsed().as_millis();

        let js = &reg.all_fonts_js;
        let files = extract_js_json_array(js, "__fonts_files");
        let file_set: std::collections::HashSet<&str> = files
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let infos = extract_js_json_array(js, "__fonts_infos");
        let info_arr = infos.as_array().unwrap();
        let info_names: std::collections::HashSet<&str> = info_arr
            .iter()
            .map(|v| v[0].as_str().unwrap())
            .collect();

        let sel_b64 = extract_js_string_var(js, "g_fonts_selection_bin");
        let decoded = decode_sdk_selection_bin_v2(sel_b64);

        if !reg.files.is_empty() {
            assert!(!sel_b64.is_empty());
            assert!(!decoded.is_empty());
        }

        // Critical ONLYOFFICE invariants:
        // 1. Every `m_wsFontName` in `g_fonts_selection_bin` MUST exist in `__fonts_infos`
        //    so `AscFonts.g_map_font_index[w.m_wsFontName]` never returns `undefined`.
        // 2. Every `m_wsFontPath` MUST exist in `__fonts_files` (`sys_<N>`) so `ListMap[fa.id]`
        //    never returns `undefined` in `checkPasteText` / `selectNeedFont`.
        // 3. Every family in `__fonts_infos` MUST appear in `g_fonts_selection_bin`.
        let mut sel_names: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for rec in &decoded {
            assert!(
                info_names.contains(rec.font_name.as_str()),
                "selection record {:?} missing from __fonts_infos",
                rec.font_name
            );
            assert!(
                file_set.contains(rec.font_path.as_str()),
                "selection path {:?} missing from __fonts_files",
                rec.font_path
            );
            sel_names.insert(rec.font_name.as_str());
        }
        assert_eq!(
            sel_names.len(),
            info_names.len(),
            "exact 1:1 bijection between __fonts_infos and g_fonts_selection_bin families"
        );

        // Verify `__fonts_ranges` is strictly sorted ascending, disjoint, and in bounds.
        let ranges = extract_js_json_array(js, "__fonts_ranges");
        let r = ranges.as_array().unwrap();
        assert_eq!(r.len() % 3, 0);
        let mut prev_end: Option<u64> = None;
        for c in r.as_chunks::<3>().0 {
            let s = c[0].as_u64().unwrap();
            let e = c[1].as_u64().unwrap();
            let idx = c[2].as_u64().unwrap() as usize;
            assert!(s <= e, "invalid range {s}..={e}");
            assert!(idx < info_arr.len(), "range info_idx {idx} out of bounds");
            if let Some(pe) = prev_end {
                assert!(s > pe, "overlapping/unsorted range: prev_end={pe}, start={s}");
            }
            prev_end = Some(e);
        }

        // On Windows desktop environments with standard CJK/Latin fonts, verify key Office fonts
        // are indexed with valid CJK codepage bits.
        #[cfg(windows)]
        if info_names.contains("SimSun") {
            for cjk in [
                "SimSun",
                "宋体",
                "SimHei",
                "黑体",
                "FangSong",
                "仿宋",
                "仿宋_GB2312",
                "KaiTi",
                "楷体",
                "楷体_GB2312",
                "Microsoft YaHei",
                "微软雅黑",
            ] {
                let rec = decoded
                    .iter()
                    .find(|r| r.font_name == cjk)
                    .unwrap_or_else(|| panic!("expected Windows CJK font/alias {cjk} in selection_bin"));
                assert_ne!(
                    rec.code_page_ranges[0] & CP_CHINESE_MASK,
                    0,
                    "CJK font {cjk} must match ONLYOFFICE Chinese CodePage1Mask (1310720)"
                );
            }
            for latin in ["Arial", "Calibri", "Times New Roman"] {
                assert!(
                    decoded.iter().any(|r| r.font_name == latin),
                    "expected Latin Office font {latin}"
                );
            }
        }

        eprintln!(
            "[sys-fonts] scanned {} files, {} families, {} selection records, {} range triples, g_fonts_selection_bin={} bytes base64, total AllFonts.js={} bytes in {} ms",
            reg.files.len(),
            info_arr.len(),
            decoded.len(),
            r.len() / 3,
            sel_b64.len(),
            js.len(),
            elapsed_ms
        );
    }

    #[tokio::test]
    async fn office_server_serves_sys_fonts_and_intercepts_onlyoffice_font_routes() {
        let tmp = std::env::temp_dir().join(format!("byndery-sysfont-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let dirs = test_dirs(&tmp);
        let packs = Arc::new(PackManager::new());
        let _oo_dir = seed_healthy_office_pack(&dirs, "office-onlyoffice");

        let mut server = OfficeServer::start(dirs.clone(), packs.clone())
            .await
            .unwrap();
        let port = server.port();
        let token = server.token().to_string();

        // 1. Direct `/s/<token>/sys-fonts/AllFonts.js`
        let (status, hdrs, body_direct) = send_http(
            port,
            &format!(
                "GET /s/{token}/sys-fonts/AllFonts.js HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            hdrs.get("content-type").map(String::as_str),
            Some("application/javascript; charset=utf-8")
        );
        assert_eq!(
            hdrs.get("access-control-allow-origin").map(String::as_str),
            Some(format!("http://127.0.0.1:{port}").as_str())
        );
        let js_text = String::from_utf8(body_direct.clone()).unwrap();
        assert!(js_text.contains("window[\"__all_fonts_js_version__\"] = 2;"));
        assert!(js_text.contains("window[\"__fonts_files\"] = ["));
        assert!(js_text.contains("window[\"__fonts_infos\"] = ["));

        // 2. Transparent interception: `office-onlyoffice/sdkjs/common/AllFonts.js`
        let (status, _, body_intercept) = send_http(
            port,
            &format!(
                "GET /s/{token}/office-onlyoffice/sdkjs/common/AllFonts.js HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body_intercept, body_direct);

        // 3. CSP includes `frame-src 'self' blob:;` for `office-onlyoffice`
        assert!(IFRAME_ONLYOFFICE_CSP.contains("frame-src 'self' blob:;"));

        // 4. Font file XOR + raw parity & transparent `office-onlyoffice/fonts/sys_0` interception
        if !get_sys_font_registry().files.is_empty() {
            let (st_f, hdrs_f, body_f) = send_http(
                port,
                &format!(
                    "GET /s/{token}/sys-fonts/f/sys_0 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st_f, 200);
            assert_eq!(
                hdrs_f.get("content-type").map(String::as_str),
                Some("application/octet-stream")
            );

            let (st_r, _, body_raw) = send_http(
                port,
                &format!(
                    "GET /s/{token}/sys-fonts/raw/sys_0 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st_r, 200);
            assert_eq!(body_f.len(), body_raw.len());
            assert!(body_raw.len() > 32);

            let mut expected = body_raw.clone();
            apply_odttf_xor(&mut expected);
            assert_eq!(body_f, expected);
            assert_eq!(&body_f[32..], &body_raw[32..]);

            let (st_i, _, body_inter_f) = send_http(
                port,
                &format!(
                    "GET /s/{token}/office-onlyoffice/fonts/sys_0 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st_i, 200);
            assert_eq!(body_inter_f, body_f);

            let (st_h, hdrs_h, body_h) = send_http(
                port,
                &format!(
                    "HEAD /s/{token}/sys-fonts/f/sys_0 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert_eq!(st_h, 200);
            assert!(body_h.is_empty());
            assert_eq!(
                hdrs_h.get("content-length").map(String::as_str),
                Some(body_raw.len().to_string().as_str())
            );
        }

        // 5. Invalid font IDs & traversal attempts rejected with 400/404
        for bad_path in [
            "sys-fonts/f/../../secret.txt",
            "sys-fonts/f/not_a_sys_font",
            "sys-fonts/f/sys_99999999",
            "sys-fonts/raw/sys_abc",
            "sys-fonts/unknown.js",
        ] {
            let (status, _, _) = send_http(
                port,
                &format!(
                    "GET /s/{token}/{bad_path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
                ),
            )
            .await;
            assert!(
                matches!(status, 400 | 404),
                "expected 400/404 for {bad_path}, got {status}"
            );
        }

        server.shutdown();
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn cross_platform_cjk_aliases_resolve_and_yahei_precedes_simsun_in_fallback_ranges() {
        let yahei_pos = RANGE_FALLBACK_FAMILIES
            .iter()
            .position(|&f| f == "Microsoft YaHei")
            .expect("Microsoft YaHei in RANGE_FALLBACK_FAMILIES");
        let simsun_pos = RANGE_FALLBACK_FAMILIES
            .iter()
            .position(|&f| f == "SimSun")
            .expect("SimSun in RANGE_FALLBACK_FAMILIES");
        assert!(
            yahei_pos < simsun_pos,
            "Microsoft YaHei ({yahei_pos}) must precede SimSun ({simsun_pos}) in RANGE_FALLBACK_FAMILIES"
        );

        let entries = vec![
            FontFaceEntry {
                path: PathBuf::from("/fonts/msyh.ttc"),
                face_index: 0,
                weight: 400,
                is_italic: false,
                is_monospaced: false,
                families: vec!["Microsoft YaHei".into()],
            },
            FontFaceEntry {
                path: PathBuf::from("/fonts/simsun.ttc"),
                face_index: 0,
                weight: 400,
                is_italic: false,
                is_monospaced: false,
                families: vec!["SimSun".into()],
            },
        ];

        let reg = build_sys_font_registry_from_entries(&entries);
        let sel_b64 = extract_js_string_var(&reg.all_fonts_js, "g_fonts_selection_bin");
        let decoded = decode_sdk_selection_bin_v2(sel_b64);

        for sans_alias in [
            "PingFang SC",
            "苹方-简",
            "Noto Sans SC",
            "Source Han Sans SC",
            "思源黑体",
            "LarkHackSafariFont",
        ] {
            let rec = decoded
                .iter()
                .find(|r| r.font_name == sans_alias)
                .unwrap_or_else(|| panic!("missing sans-serif CJK alias {sans_alias}"));
            assert_eq!(rec.font_path, "sys_0", "{sans_alias} should map to Microsoft YaHei (sys_0)");
            assert_ne!(rec.code_page_ranges[0] & CP_CHINESE_MASK, 0);
        }

        for serif_alias in ["Songti SC", "宋体-简", "Source Han Serif SC", "Noto Serif SC"] {
            let rec = decoded
                .iter()
                .find(|r| r.font_name == serif_alias)
                .unwrap_or_else(|| panic!("missing serif CJK alias {serif_alias}"));
            assert_eq!(rec.font_path, "sys_1", "{serif_alias} should map to SimSun (sys_1)");
            assert_ne!(rec.code_page_ranges[0] & CP_CHINESE_MASK, 0);
        }
    }

    #[tokio::test]
    async fn office_server_serves_sanitized_memory_blob_and_untouched_file_blob() {
        use std::io::Write;

        let tmp = std::env::temp_dir().join(format!("byndery-wmblob-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let dirs = test_dirs(&tmp);
        let packs = Arc::new(PackManager::new());

        let docx_path = tmp.join("feishu_weekly.docx");
        {
            let f = std::fs::File::create(&docx_path).unwrap();
            let mut z = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            z.start_file("word/document.xml", opts).unwrap();
            z.write_all(b"<w:document><w:body><w:p><w:r><w:t>Body</w:t></w:r></w:p></w:body></w:document>")
                .unwrap();
            z.start_file("word/header1.xml", opts).unwrap();
            z.write_all(
                br#"<w:hdr><w:p><w:r><w:t>HeaderText</w:t></w:r><w:r><w:pict><v:shape id="wm1" style="rotation:315"><v:textpath string="cli_a79dd66c67ad900d"/></v:shape></w:pict></w:r></w:p></w:hdr>"#,
            )
            .unwrap();
            z.finish().unwrap();
        }
        let raw_disk_bytes = std::fs::read(&docx_path).unwrap();
        let docx_str = docx_path.to_string_lossy().to_string();

        let mut server = OfficeServer::start(dirs, packs).await.unwrap();
        let port = server.port();
        let token = server.token().to_string();

        // 1. strip_watermarks = true -> RegisteredBlob::Memory with watermarks_stripped = Some(1)
        let clean_ep = server.register_file_blob(&docx_str, true).unwrap();
        assert_eq!(clean_ep.watermarks_stripped, Some(1));

        let (st_clean, _, body_clean) = send_http(
            port,
            &format!(
                "GET /s/{token}/blob/{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
                clean_ep.blob_id
            ),
        )
        .await;
        assert_eq!(st_clean, 200);
        assert_eq!(body_clean.len() as u64, clean_ep.size);
        assert_eq!(
            crate::office::inspect_ooxml_watermarks_bytes(&body_clean, "docx"),
            0
        );
        // Verify original file on disk was NOT mutated!
        assert_eq!(std::fs::read(&docx_path).unwrap(), raw_disk_bytes);

        // Verify HEAD request on RegisteredBlob::Memory returns exact Content-Length with empty body
        let (st_head, hdrs_head, body_head) = send_http(
            port,
            &format!(
                "HEAD /s/{token}/blob/{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
                clean_ep.blob_id
            ),
        )
        .await;
        assert_eq!(st_head, 200);
        assert!(body_head.is_empty());
        assert_eq!(
            hdrs_head.get("content-length").map(String::as_str),
            Some(clean_ep.size.to_string().as_str())
        );

        // 2. strip_watermarks = false -> RegisteredBlob::File untouched
        let raw_ep = server.register_file_blob(&docx_str, false).unwrap();
        assert_eq!(raw_ep.watermarks_stripped, None);
        let (st_raw, _, body_raw) = send_http(
            port,
            &format!(
                "GET /s/{token}/blob/{} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n",
                raw_ep.blob_id
            ),
        )
        .await;
        assert_eq!(st_raw, 200);
        assert_eq!(body_raw, raw_disk_bytes);

        server.shutdown();
        let _ = std::fs::remove_dir_all(tmp);
    }
}
