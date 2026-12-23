//! The file tree's filesystem calls, lossless read/atomic write, Markdown asset
//! saving, session snapshot baselines for Agent Changes review, and one
//! debounced watcher per window.

use crate::git::{git_executable, relative_to_root, GitState};
use crate::paths::{native, normalize, normalize_path};
use notify::{EventKind, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use similar::{ChangeTag, TextDiff};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const MAX_TEXT: u64 = 8 * 1024 * 1024;
const FIND_CAP: usize = 50_000;
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(60);
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
const MAX_WATCH_DIRS: usize = 4_096;

const HIDDEN: [&str; 6] = [".git", ".hg", ".svn", "CVS", ".DS_Store", "Thumbs.db"];
const SKIP_DIRS: [&str; 11] = [
    ".git",
    "node_modules",
    ".hg",
    ".svn",
    "__pycache__",
    ".venv",
    "dist",
    "out",
    "build",
    "target",
    ".next",
];
const WATCH_IGNORED_DIRS: [&str; 9] = [
    "node_modules",
    "target",
    "dist",
    "out",
    ".next",
    "__pycache__",
    ".venv",
    "AppData",
    ".cache",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub symlink: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub dir: bool,
    pub size: u64,
    pub mtime: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadResult {
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub size: u64,
    pub mtime: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bom: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eol: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub kind: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionChange {
    pub path: String,
    pub rel_path: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_code: Option<String>,
    pub added: usize,
    pub removed: usize,
}

fn join(dir: &str, name: &str) -> String {
    let d = normalize(dir);
    let name = name.trim_start_matches('/');
    if d.ends_with('/') {
        format!("{d}{name}")
    } else {
        format!("{d}/{name}")
    }
}

pub(crate) fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn eq_seg(a: &str, b: &str, case_insensitive: bool) -> bool {
    if case_insensitive {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let mut s_chars = s.char_indices();
    for pc in prefix.chars() {
        let (_, sc) = s_chars.next()?;
        if !sc.eq_ignore_ascii_case(&pc) && sc.to_lowercase().ne(pc.to_lowercase()) {
            return None;
        }
    }
    let next_byte = s_chars.next().map(|(i, _)| i).unwrap_or(s.len());
    Some(&s[next_byte..])
}

/// Natural order, as Intl.Collator with numeric: a2 before a10, case ignored.
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (x.peek().copied(), y.peek().copied()) {
            (None, None) => return a.cmp(b),
            (None, _) => return std::cmp::Ordering::Less,
            (_, None) => return std::cmp::Ordering::Greater,
            (Some(c), Some(d)) if c.is_ascii_digit() && d.is_ascii_digit() => {
                let mut n1 = String::new();
                while let Some(c) = x.peek().copied().filter(|c| c.is_ascii_digit()) {
                    n1.push(c);
                    x.next();
                }
                let mut n2 = String::new();
                while let Some(c) = y.peek().copied().filter(|c| c.is_ascii_digit()) {
                    n2.push(c);
                    y.next();
                }
                let (t1, t2) = (n1.trim_start_matches('0'), n2.trim_start_matches('0'));
                let o = t1.len().cmp(&t2.len()).then(t1.cmp(t2));
                if o != std::cmp::Ordering::Equal {
                    return o;
                }
            }
            (Some(c), Some(d)) => {
                let o = c.to_lowercase().cmp(d.to_lowercase());
                if o != std::cmp::Ordering::Equal {
                    return o;
                }
                x.next();
                y.next();
            }
        }
    }
}

pub fn list(dir: &str) -> Result<Vec<DirEntry>, String> {
    let rd = std::fs::read_dir(native(dir)).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if HIDDEN.iter().any(|h| eq_seg(&name, h, cfg!(windows))) {
            continue;
        }
        // Skip unreadable or vanished entries rather than aborting the whole directory.
        let Ok(ft) = e.file_type() else { continue };
        let link = ft.is_symlink();
        let is_dir = if link {
            std::fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false)
        } else {
            ft.is_dir()
        };
        out.push(DirEntry {
            path: join(dir, &name),
            name,
            dir: is_dir,
            symlink: link,
        });
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| natural_cmp(&a.name, &b.name)));
    Ok(out)
}

fn detect_eol(s: &str) -> &'static str {
    let bytes = s.as_bytes();
    let (mut crlf, mut lf, mut cr) = (0usize, 0usize, 0usize);
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                if bytes.get(i + 1) == Some(&b'\n') {
                    crlf += 1;
                    i += 2;
                } else {
                    cr += 1;
                    i += 1;
                }
            }
            b'\n' => {
                lf += 1;
                i += 1;
            }
            _ => i += 1,
        }
    }
    if crlf > lf && crlf > cr {
        "\r\n"
    } else if cr > lf && cr >= crlf {
        "\r"
    } else {
        "\n"
    }
}

fn normalize_newlines(s: &str) -> String {
    let s = s.strip_prefix('\u{feff}').unwrap_or(s);
    if s.contains('\r') {
        s.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        s.to_string()
    }
}

fn error_reason_for(err: &std::io::Error) -> &'static str {
    match err.kind() {
        std::io::ErrorKind::NotFound => "missing",
        std::io::ErrorKind::PermissionDenied => "permission",
        _ => "error",
    }
}

/// Lossless text read: detects UTF-8 BOM and dominant line ending (`\n`, `\r\n`, `\r`)
/// before normalizing in-memory text to `\n`.
pub fn read(path: &str) -> ReadResult {
    let p = native(path);
    let m = match std::fs::metadata(&p) {
        Ok(m) => m,
        Err(e) => {
            return ReadResult {
                text: None,
                reason: Some(error_reason_for(&e).into()),
                size: 0,
                mtime: 0.0,
                bom: None,
                eol: None,
            };
        }
    };
    if m.is_dir() {
        return ReadResult {
            text: None,
            reason: Some("directory".into()),
            size: 0,
            mtime: mtime_ms(&m),
            bom: None,
            eol: None,
        };
    }
    if !m.is_file() {
        return ReadResult {
            text: None,
            reason: Some("error".into()),
            size: 0,
            mtime: mtime_ms(&m),
            bom: None,
            eol: None,
        };
    }
    let (size, mtime) = (m.len(), mtime_ms(&m));
    if size > MAX_TEXT {
        return ReadResult {
            text: None,
            reason: Some("too-large".into()),
            size,
            mtime,
            bom: None,
            eol: None,
        };
    }
    let buf = match std::fs::read(&p) {
        Ok(b) => b,
        Err(e) => {
            return ReadResult {
                text: None,
                reason: Some(error_reason_for(&e).into()),
                size,
                mtime,
                bom: None,
                eol: None,
            };
        }
    };
    // A NUL byte in the first 8 KB is how git decides a file is binary, too.
    if buf[..buf.len().min(8192)].contains(&0) {
        return ReadResult {
            text: None,
            reason: Some("binary".into()),
            size,
            mtime,
            bom: None,
            eol: None,
        };
    }
    let has_bom = buf.starts_with(&[0xEF, 0xBB, 0xBF]);
    let content_bytes = if has_bom { &buf[3..] } else { &buf[..] };
    let raw = String::from_utf8_lossy(content_bytes);
    let eol = detect_eol(&raw);
    let text = if raw.contains('\r') {
        raw.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        raw.into_owned()
    };
    ReadResult {
        text: Some(text),
        reason: None,
        size,
        mtime,
        bom: Some(has_bom),
        eol: Some(eol.to_string()),
    }
}

fn encode_with_bom_eol(text: &str, bom: Option<bool>, eol: Option<&str>) -> Vec<u8> {
    let body = match eol {
        Some("\r\n") => normalize_newlines(text).replace('\n', "\r\n"),
        Some("\r") => normalize_newlines(text).replace('\n', "\r"),
        Some("\n") => normalize_newlines(text),
        _ => text.to_string(),
    };
    let add_bom = bom == Some(true) && !body.starts_with('\u{feff}');
    let mut out = Vec::with_capacity(body.len() + if add_bom { 3 } else { 0 });
    if add_bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    out.extend_from_slice(body.as_bytes());
    out
}

/// Resolves a symlink destination so saving edits the symlink target rather
/// than replacing the symlink itself with a regular file.
fn resolve_save_target(target: &Path) -> PathBuf {
    if std::fs::symlink_metadata(target).is_ok_and(|m| m.file_type().is_symlink()) {
        if let Ok(canon) = std::fs::canonicalize(target) {
            return canon;
        }
        if let Ok(link_dest) = std::fs::read_link(target) {
            if link_dest.is_absolute() {
                return link_dest;
            }
            if let Some(parent) = target.parent() {
                return parent.join(link_dest);
            }
        }
    }
    target.to_path_buf()
}

/// Atomically writes `bytes` to `target` via a sibling temp file + `sync_all()` +
/// ACL/symlink/read-only-safe replace.
pub(crate) fn atomic_write_bytes(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let real_target = resolve_save_target(target);
    let existing_meta = std::fs::metadata(&real_target).ok();
    if let Some(ref meta) = existing_meta {
        if meta.is_dir() {
            return Err("Cannot overwrite a directory".into());
        }
        if meta.permissions().readonly() {
            return Err(format!(
                "Cannot save read-only file: {}",
                normalize_path(&real_target)
            ));
        }
    }

    let parent = real_target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let name = real_target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp = parent.join(format!(
        ".{name}.byndery-tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));

    let write_res: Result<(), String> = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }

    #[cfg(unix)]
    if let Some(ref meta) = existing_meta {
        let _ = std::fs::set_permissions(&tmp, meta.permissions());
    }

    let rename_res = rename_replace(&tmp, &real_target, existing_meta.is_some());
    if let Err(e) = rename_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

#[cfg(windows)]
fn try_windows_replace_file(tmp: &Path, target: &Path) -> Result<(), std::io::Error> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    const REPLACEFILE_IGNORE_MERGE_ERRORS: u32 = 0x0000_0002;
    const REPLACEFILE_IGNORE_ACL_ERRORS: u32 = 0x0000_0004;

    #[link(name = "kernel32")]
    extern "system" {
        fn ReplaceFileW(
            lp_replaced_file_name: *const u16,
            lp_replacement_file_name: *const u16,
            lp_backup_file_name: *const u16,
            dw_replace_flags: u32,
            lp_exclude: *mut c_void,
            lp_reserved: *mut c_void,
        ) -> i32;
    }

    let target_w: Vec<u16> = target
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let tmp_w: Vec<u16> = tmp
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let ok = unsafe {
        ReplaceFileW(
            target_w.as_ptr(),
            tmp_w.as_ptr(),
            std::ptr::null(),
            REPLACEFILE_IGNORE_MERGE_ERRORS | REPLACEFILE_IGNORE_ACL_ERRORS,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

fn rename_replace(tmp: &Path, target: &Path, target_existed: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        // When replacing an existing file on Windows, prefer `ReplaceFileW` so NTFS
        // ACLs, owner, and creation timestamp are preserved; fall back to `rename`
        // (MoveFileExW) for filesystems that do not support ReplaceFileW.
        let mut last_err = None;
        for attempt in 0..4 {
            if target_existed {
                match try_windows_replace_file(tmp, target) {
                    Ok(()) => return Ok(()),
                    Err(rep_err) => {
                        let code = rep_err.raw_os_error();
                        if !matches!(code, Some(5 | 32 | 33 | 1175 | 1176))
                            && std::fs::rename(tmp, target).is_ok()
                        {
                            return Ok(());
                        }
                        last_err = Some(rep_err);
                    }
                }
            } else {
                match std::fs::rename(tmp, target) {
                    Ok(()) => return Ok(()),
                    Err(e) => last_err = Some(e),
                }
            }
            if attempt < 3 {
                std::thread::sleep(Duration::from_millis(15 * (attempt + 1) as u64));
            }
        }
        Err(last_err.map(|e| e.to_string()).unwrap_or_else(|| "rename failed".into()))
    }
    #[cfg(not(windows))]
    {
        let _ = target_existed;
        std::fs::rename(tmp, target).map_err(|e| e.to_string())
    }
}

/// Atomic file write, optionally re-applying UTF-8 BOM and line endings (`\n`, `\r\n`, `\r`).
pub fn write(path: &str, text: &str, bom: Option<bool>, eol: Option<String>) -> Result<f64, String> {
    let p = native(path);
    let bytes = encode_with_bom_eol(text, bom, eol.as_deref());
    atomic_write_bytes(&p, &bytes)?;
    Ok(std::fs::metadata(&p).map(|m| mtime_ms(&m)).unwrap_or(0.0))
}

/// Atomically writes exported content (e.g. HTML or Markdown) to `path`, creating
/// parent directories if needed, and returns the normalized path.
pub fn export_file(path: &str, content: &str) -> Result<String, String> {
    let p = native(path);
    if let Some(parent) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    atomic_write_bytes(&p, content.as_bytes())?;
    Ok(normalize(path))
}

fn sanitize_asset_filename(suggested: &str) -> String {
    let base = suggested
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    if base.is_empty() {
        return "image.png".into();
    }

    let clean_part = |s: &str| -> String {
        let mapped: String = s
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        let mut out = String::with_capacity(mapped.len());
        let mut prev_sep = false;
        for c in mapped.chars() {
            if c == '-' {
                if !prev_sep {
                    out.push(c);
                }
                prev_sep = true;
            } else {
                out.push(c);
                prev_sep = false;
            }
        }
        out.trim_matches(|c| c == '.' || c == '-').to_string()
    };

    let (raw_stem, raw_ext) = match base.rfind('.') {
        Some(idx) => (&base[..idx], Some(&base[idx + 1..])),
        None => (base, None),
    };

    let stem = clean_part(raw_stem).replace("..", ".");
    let stem = stem.trim_matches(|c| c == '.' || c == '-').to_string();
    let ext = raw_ext
        .map(|e| {
            e.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect::<String>()
        })
        .filter(|e| !e.is_empty());

    match (stem.is_empty(), ext) {
        (true, Some(e)) => format!("image.{e}"),
        (true, None) => "image.png".into(),
        (false, Some(e)) => format!("{stem}.{e}"),
        (false, None) => stem,
    }
}

fn split_stem_ext(filename: &str) -> (&str, &str) {
    match filename.rfind('.') {
        Some(idx) if idx > 0 => (&filename[..idx], &filename[idx..]),
        _ => (filename, ""),
    }
}

/// Saves a pasted/dropped Markdown asset atomically next to `doc_path` using
/// `asset_dir_pattern` (default `./${doc}.assets`), rejecting any path traversal
/// outside the document's parent directory, sanitizing & deduplicating the file
/// name, and returning a clean POSIX relative path (e.g. `./README.assets/img.png`).
pub fn save_asset(
    doc_path: &str,
    bytes: &[u8],
    suggested_name: &str,
    asset_dir_pattern: &str,
) -> Result<String, String> {
    let doc_norm = normalize(doc_path);
    let doc_native = native(&doc_norm);
    let doc_parent = doc_native
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "Document path has no parent directory".to_string())?;
    if !doc_parent.exists() {
        return Err(format!("Document directory does not exist: {}", normalize_path(doc_parent)));
    }
    let canon_parent = std::fs::canonicalize(doc_parent).map_err(|e| e.to_string())?;

    let raw_stem = doc_native
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .unwrap_or("document");
    let doc_stem = raw_stem.replace(['/', '\\', '\0'], "-");

    let pattern = if asset_dir_pattern.trim().is_empty() {
        "./${doc}.assets"
    } else {
        asset_dir_pattern.trim()
    };
    let resolved = pattern.replace("${doc}", &doc_stem).replace('\\', "/");

    if resolved.contains('\0') {
        return Err("Asset directory pattern contains invalid NUL character".into());
    }
    let rb = resolved.as_bytes();
    let has_drive = rb.len() >= 2 && rb[0].is_ascii_alphabetic() && rb[1] == b':';
    if resolved.starts_with('/') || has_drive || Path::new(&resolved).is_absolute() {
        return Err("Asset directory pattern must be relative to the document directory".into());
    }

    let mut segments: Vec<String> = Vec::new();
    for seg in resolved.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("Asset directory pattern cannot escape the document directory".into());
        }
        segments.push(seg.to_string());
    }

    // Verify no pre-existing prefix is a symlink escaping `canon_parent` before creating dirs.
    let mut target_dir = doc_parent.to_path_buf();
    for seg in &segments {
        target_dir.push(seg);
        if target_dir.exists() {
            let canon = std::fs::canonicalize(&target_dir).map_err(|e| e.to_string())?;
            if !canon.starts_with(&canon_parent) {
                return Err("Asset directory resolves outside the document directory".into());
            }
        }
    }

    std::fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;
    let canon_target_dir = std::fs::canonicalize(&target_dir).map_err(|e| e.to_string())?;
    if !canon_target_dir.starts_with(&canon_parent) {
        return Err("Asset directory resolves outside the document directory".into());
    }

    let clean_name = sanitize_asset_filename(suggested_name);
    let (stem, ext) = split_stem_ext(&clean_name);
    let mut final_name = clean_name.clone();
    let mut candidate = target_dir.join(&final_name);
    let mut n = 2u32;
    while candidate.exists() {
        final_name = format!("{stem}-{n}{ext}");
        candidate = target_dir.join(&final_name);
        n += 1;
    }

    atomic_write_bytes(&candidate, bytes)?;

    if segments.is_empty() {
        Ok(format!("./{final_name}"))
    } else {
        Ok(format!("./{}/{final_name}", segments.join("/")))
    }
}

pub fn stat(path: &str) -> Option<FileStat> {
    std::fs::metadata(native(path)).ok().map(|m| FileStat {
        dir: m.is_dir(),
        size: m.len(),
        mtime: mtime_ms(&m),
    })
}

pub fn create(path: &str, dir: bool) -> Result<(), String> {
    let p = native(path);
    if dir {
        std::fs::create_dir_all(p).map_err(|e| e.to_string())
    } else {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(p)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

pub fn rename(from: &str, to: &str) -> Result<(), String> {
    let norm_from = normalize(from);
    let norm_to = normalize(to);
    if norm_from == norm_to {
        return Ok(());
    }
    let src = native(&norm_from);
    let dst = native(&norm_to);
    let case_only =
        cfg!(any(windows, target_os = "macos")) && norm_from.eq_ignore_ascii_case(&norm_to);
    if !case_only && std::fs::symlink_metadata(&dst).is_ok() {
        return Err(format!("Destination already exists: {norm_to}"));
    }
    std::fs::rename(src, dst).map_err(|e| e.to_string())
}

pub fn trash(path: &str) -> Result<(), String> {
    trash::delete(native(path)).map_err(|e| e.to_string())
}

/// Every file under root, relative. Uses git's list in a repository, so ignores are honoured.
pub fn find(root: &str) -> Vec<String> {
    let mut cmd = std::process::Command::new(git_executable(None));
    cmd.args(["--no-optional-locks", "ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .current_dir(native(root));
    if let Ok(out) = crate::shell::quiet(&mut cmd).output() {
        if out.status.success() {
            return String::from_utf8_lossy(&out.stdout)
                .split('\0')
                .filter(|s| !s.is_empty())
                .take(FIND_CAP)
                .map(String::from)
                .collect();
        }
    }
    let mut out = Vec::new();
    let mut queue: VecDeque<String> = VecDeque::from([String::new()]);
    while let Some(rel) = queue.pop_front() {
        if out.len() >= FIND_CAP {
            break;
        }
        let dir = if rel.is_empty() {
            native(root)
        } else {
            native(&join(root, &rel))
        };
        let Ok(rd) = std::fs::read_dir(dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let r = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                if !SKIP_DIRS.iter().any(|s| eq_seg(&name, s, cfg!(windows))) {
                    queue.push_back(r);
                }
            } else {
                out.push(r);
            }
        }
    }
    out
}

/// Drive roots on Windows (C:/, D:/), or "/" elsewhere.
pub fn drives() -> Vec<String> {
    if !cfg!(windows) {
        return vec!["/".into()];
    }
    (b'A'..=b'Z')
        .map(|l| format!("{}:/", l as char))
        .filter(|d| Path::new(d).exists())
        .collect()
}

// ---------------------------------------------------------------------------
// File Watcher (single persistent debouncer thread per window, filtered dirs)
// ---------------------------------------------------------------------------

fn is_ignored_dir_name(name: &str, case_insensitive: bool) -> bool {
    WATCH_IGNORED_DIRS.iter().any(|d| eq_seg(name, d, case_insensitive))
}

fn is_temp_save_name(name: &str) -> bool {
    name.contains(".byndery-tmp-")
}

fn rel_from_base<'a>(path: &'a str, base: &str, case_insensitive: bool) -> Option<&'a str> {
    let rest = if case_insensitive {
        strip_prefix_ci(path, base)
    } else {
        path.strip_prefix(base)
    };
    match rest {
        Some("") => Some(""),
        Some(r) if base.ends_with('/') => Some(r.trim_start_matches('/')),
        Some(r) if r.starts_with('/') => Some(r.trim_start_matches('/')),
        _ => None,
    }
}

fn should_ignore_rel(rel: &str, case_insensitive: bool) -> bool {
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        return false;
    }
    if rel.rsplit('/').next().is_some_and(is_temp_save_name) {
        return true;
    }
    let mut parts = rel.split('/');
    let first = parts.next().unwrap_or("");
    // Inside .git, only index, HEAD, and refs/* affect `git status`.
    if eq_seg(first, ".git", case_insensitive) {
        let Some(second) = parts.next() else {
            return false;
        };
        let keep = eq_seg(second, "index", case_insensitive)
            || eq_seg(second, "HEAD", case_insensitive)
            || eq_seg(second, "refs", case_insensitive);
        return !keep;
    }
    if is_ignored_dir_name(first, case_insensitive) {
        return true;
    }
    parts.any(|seg| is_ignored_dir_name(seg, case_insensitive))
}

/// Collects non-ignored subdirectories under `root` for selective non-recursive
/// Unix/inotify watching so large repos with `node_modules`/`target`/`.git/objects`
/// never exhaust OS watch limits.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn collect_watch_dirs(root: &Path, case_insensitive: bool, cap: usize) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if !root.is_dir() || cap == 0 {
        return dirs;
    }
    let mut queue = VecDeque::from([root.to_path_buf()]);
    while let Some(dir) = queue.pop_front() {
        if dirs.len() >= cap {
            break;
        }
        dirs.push(dir.clone());
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if !ft.is_dir() || ft.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if eq_seg(&name, ".git", case_insensitive) {
                // Watch `.git` (for HEAD/index) and `.git/refs/**` (for branch/tag updates),
                // but never descend into `.git/objects` or `.git/logs`.
                let git_dir = entry.path();
                if dirs.len() < cap {
                    dirs.push(git_dir.clone());
                }
                let refs_dir = git_dir.join("refs");
                if refs_dir.is_dir() {
                    let mut rq = VecDeque::from([refs_dir]);
                    while let Some(rdir) = rq.pop_front() {
                        if dirs.len() >= cap {
                            break;
                        }
                        dirs.push(rdir.clone());
                        let Ok(rrd) = std::fs::read_dir(&rdir) else { continue };
                        for re in rrd.flatten() {
                            if let Ok(rft) = re.file_type() {
                                if rft.is_dir() && !rft.is_symlink() {
                                    rq.push_back(re.path());
                                }
                            }
                        }
                    }
                }
                continue;
            }
            if is_ignored_dir_name(&name, case_insensitive) {
                continue;
            }
            queue.push_back(entry.path());
        }
    }
    dirs
}

enum WatchMsg {
    Event(notify::Event),
    Stop,
}

fn spawn_debouncer<F>(
    rx: mpsc::Receiver<WatchMsg>,
    base: String,
    canon_base: Option<String>,
    debounce: Duration,
    watcher_weak: Option<std::sync::Weak<Mutex<notify::RecommendedWatcher>>>,
    mut emit: F,
) where
    F: FnMut(Vec<FileChange>) + Send + 'static,
{
    std::thread::spawn(move || {
        let mut pending: HashMap<String, FileChange> = HashMap::new();
        let mut flush_at: Option<Instant> = None;

        loop {
            let msg = match flush_at {
                None => match rx.recv() {
                    Ok(m) => Some(m),
                    Err(_) => break,
                },
                Some(deadline) => {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    match rx.recv_timeout(rem) {
                        Ok(m) => Some(m),
                        Err(RecvTimeoutError::Timeout) => {
                            flush_at = None;
                            if !pending.is_empty() {
                                let batch: Vec<FileChange> = pending.drain().map(|(_, v)| v).collect();
                                emit(batch);
                            }
                            None
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
            };

            let Some(msg) = msg else { continue };
            match msg {
                WatchMsg::Stop => break,
                WatchMsg::Event(ev) => {
                    let kind = match ev.kind {
                        EventKind::Create(_)
                        | EventKind::Remove(_)
                        | EventKind::Modify(notify::event::ModifyKind::Name(_)) => "rename",
                        EventKind::Modify(_) => "change",
                        _ => continue,
                    };
                    for p in ev.paths {
                        let raw_path = normalize_path(&p);
                        if raw_path.rsplit('/').next().is_some_and(is_temp_save_name) {
                            continue;
                        }
                        let (rel_owned, path) =
                            if let Some(rel) = rel_from_base(&raw_path, &base, cfg!(windows)) {
                                (rel.to_string(), raw_path)
                            } else if let Some(rel) = canon_base
                                .as_deref()
                                .and_then(|cb| rel_from_base(&raw_path, cb, cfg!(windows)))
                            {
                                let mapped = if rel.is_empty() {
                                    base.clone()
                                } else {
                                    join(&base, rel)
                                };
                                (rel.to_string(), mapped)
                            } else {
                                (raw_path.trim_start_matches('/').to_string(), raw_path)
                            };
                        if should_ignore_rel(&rel_owned, cfg!(windows)) {
                            continue;
                        }
                        // On selective Unix watchers, dynamically add non-recursive watches
                        // for newly created non-ignored directories.
                        #[cfg(all(unix, not(target_os = "macos")))]
                        if kind == "rename" && p.is_dir() && !p.is_symlink() {
                            if let Some(w_arc) = watcher_weak.as_ref().and_then(|w| w.upgrade()) {
                                if let Ok(mut w) = w_arc.lock() {
                                    for sub in collect_watch_dirs(&p, false, 256) {
                                        let _ = w.watch(&sub, RecursiveMode::NonRecursive);
                                    }
                                }
                            }
                        }
                        #[cfg(not(all(unix, not(target_os = "macos"))))]
                        let _ = &watcher_weak;

                        pending
                            .entry(path.clone())
                            .and_modify(|existing| {
                                if kind == "rename" {
                                    existing.kind = "rename".into();
                                }
                            })
                            .or_insert_with(|| FileChange {
                                kind: kind.into(),
                                path,
                            });
                    }
                    if !pending.is_empty() && flush_at.is_none() {
                        flush_at = Some(Instant::now() + debounce);
                    }
                }
            }
        }
    });
}

fn spawn_file_debouncer<F>(
    rx: mpsc::Receiver<WatchMsg>,
    target_path: String,
    canon_target: Option<String>,
    debounce: Duration,
    mut emit: F,
) where
    F: FnMut(Vec<FileChange>) + Send + 'static,
{
    std::thread::spawn(move || {
        let mut pending: Option<FileChange> = None;
        let mut flush_at: Option<Instant> = None;

        let matches_target = |candidate: &str| -> bool {
            let eq = |a: &str, b: &str| {
                if cfg!(windows) {
                    a.eq_ignore_ascii_case(b)
                } else {
                    a == b
                }
            };
            eq(candidate, &target_path)
                || canon_target.as_deref().is_some_and(|c| eq(candidate, c))
        };

        loop {
            let msg = match flush_at {
                None => match rx.recv() {
                    Ok(m) => Some(m),
                    Err(_) => break,
                },
                Some(deadline) => {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    match rx.recv_timeout(rem) {
                        Ok(m) => Some(m),
                        Err(RecvTimeoutError::Timeout) => {
                            flush_at = None;
                            if let Some(ch) = pending.take() {
                                emit(vec![ch]);
                            }
                            None
                        }
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
            };

            let Some(msg) = msg else { continue };
            match msg {
                WatchMsg::Stop => break,
                WatchMsg::Event(ev) => {
                    let kind = match ev.kind {
                        EventKind::Create(_)
                        | EventKind::Remove(_)
                        | EventKind::Modify(notify::event::ModifyKind::Name(_)) => "rename",
                        EventKind::Modify(_) => "change",
                        _ => continue,
                    };
                    let hit = ev.paths.iter().any(|p| {
                        let norm = normalize_path(p);
                        !norm.rsplit('/').next().is_some_and(is_temp_save_name)
                            && matches_target(&norm)
                    });
                    if !hit {
                        continue;
                    }
                    match pending.as_mut() {
                        Some(existing) if kind == "rename" => existing.kind = "rename".into(),
                        Some(_) => {}
                        None => {
                            pending = Some(FileChange {
                                kind: kind.into(),
                                path: target_path.clone(),
                            });
                        }
                    }
                    if flush_at.is_none() {
                        flush_at = Some(Instant::now() + debounce);
                    }
                }
            }
        }
    });
}

struct WatchEntry {
    _watcher: Arc<Mutex<notify::RecommendedWatcher>>,
    stop_tx: Sender<WatchMsg>,
}

impl Drop for WatchEntry {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(WatchMsg::Stop);
    }
}

/// One workspace watcher plus optional per-file extra watches per window.
/// Events are coalesced for 60 ms on a single persistent worker thread per
/// watcher, filtering noisy directories and avoiding Linux inotify exhaustion.
#[derive(Default, Clone)]
pub struct Watchers {
    map: Arc<Mutex<HashMap<String, WatchEntry>>>,
    file_watches: Arc<Mutex<HashMap<String, HashMap<String, WatchEntry>>>>,
}

impl Watchers {
    pub fn watch(&self, app: &AppHandle, label: &str, root: &str) {
        self.unwatch(label);
        let base = normalize(root);
        let root_path = native(&base);
        let canon_base = std::fs::canonicalize(&root_path)
            .ok()
            .map(|p| normalize_path(&p))
            .filter(|c| !eq_seg(c, &base, cfg!(windows)));
        let (tx, rx) = mpsc::channel::<WatchMsg>();
        let event_tx = tx.clone();

        let Ok(mut raw_watcher) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(ev) = res {
                let _ = event_tx.send(WatchMsg::Event(ev));
            }
        }) else {
            return;
        };

        #[cfg(all(unix, not(target_os = "macos")))]
        let watched_ok = {
            let dirs = collect_watch_dirs(&root_path, false, MAX_WATCH_DIRS);
            let mut root_ok = false;
            for (idx, d) in dirs.into_iter().enumerate() {
                let res = raw_watcher.watch(&d, RecursiveMode::NonRecursive);
                if idx == 0 {
                    root_ok = res.is_ok();
                    if !root_ok {
                        break;
                    }
                }
            }
            root_ok
        };

        #[cfg(not(all(unix, not(target_os = "macos"))))]
        let watched_ok = raw_watcher.watch(&root_path, RecursiveMode::Recursive).is_ok();

        if !watched_ok {
            return;
        }

        let watcher_arc = Arc::new(Mutex::new(raw_watcher));
        let watcher_weak = Arc::downgrade(&watcher_arc);
        let (app2, label2) = (app.clone(), label.to_string());
        spawn_debouncer(
            rx,
            base,
            canon_base,
            DEBOUNCE_WINDOW,
            Some(watcher_weak),
            move |batch| {
                let _ = app2.emit_to(label2.as_str(), "fs:change", batch);
            },
        );

        self.map.lock().unwrap().insert(
            label.to_string(),
            WatchEntry {
                _watcher: watcher_arc,
                stop_tx: tx,
            },
        );
    }

    pub fn unwatch(&self, label: &str) {
        self.map.lock().unwrap().remove(label);
    }

    /// Watches a single file outside the workspace root by observing its parent
    /// directory non-recursively so atomic save-via-rename events are caught.
    pub fn watch_file(&self, app: &AppHandle, label: &str, path: &str) {
        let norm = normalize(path);
        let key = baseline_key(&norm);
        if self
            .file_watches
            .lock()
            .unwrap()
            .get(label)
            .is_some_and(|m| m.contains_key(&key))
        {
            return;
        }
        let native_file = native(&norm);
        let Some(parent) = native_file.parent().filter(|p| !p.as_os_str().is_empty()) else {
            return;
        };
        if !parent.is_dir() {
            return;
        }
        let canon_target = std::fs::canonicalize(parent)
            .ok()
            .and_then(|cp| native_file.file_name().map(|n| normalize_path(&cp.join(n))))
            .filter(|c| !eq_seg(c, &norm, cfg!(windows)));

        let (tx, rx) = mpsc::channel::<WatchMsg>();
        let event_tx = tx.clone();
        let Ok(mut raw_watcher) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            if let Ok(ev) = res {
                let _ = event_tx.send(WatchMsg::Event(ev));
            }
        }) else {
            return;
        };
        if raw_watcher.watch(parent, RecursiveMode::NonRecursive).is_err() {
            return;
        }

        let watcher_arc = Arc::new(Mutex::new(raw_watcher));
        let (app2, label2) = (app.clone(), label.to_string());
        spawn_file_debouncer(rx, norm, canon_target, DEBOUNCE_WINDOW, move |batch| {
            let _ = app2.emit_to(label2.as_str(), "fs:change", batch);
        });

        self.file_watches
            .lock()
            .unwrap()
            .entry(label.to_string())
            .or_default()
            .insert(
                key,
                WatchEntry {
                    _watcher: watcher_arc,
                    stop_tx: tx,
                },
            );
    }

    pub fn unwatch_file(&self, label: &str, path: &str) {
        let key = baseline_key(&normalize(path));
        let mut guard = self.file_watches.lock().unwrap();
        if let Some(files) = guard.get_mut(label) {
            files.remove(&key);
            if files.is_empty() {
                guard.remove(label);
            }
        }
    }

    pub fn unwatch_all(&self, label: &str) {
        self.map.lock().unwrap().remove(label);
        self.file_watches.lock().unwrap().remove(label);
    }
}

// ---------------------------------------------------------------------------
// Session Snapshot Baselines (for Direction #4 Agent Changes Review)
// ---------------------------------------------------------------------------

fn diff_line_counts(old: &str, new: &str) -> (usize, usize) {
    let diff = TextDiff::from_lines(old, new);
    let (mut added, mut removed) = (0usize, 0usize);
    for change in diff.iter_all_changes() {
        match change.tag() {
            ChangeTag::Insert => added += 1,
            ChangeTag::Delete => removed += 1,
            ChangeTag::Equal => {}
        }
    }
    (added, removed)
}

fn baseline_key(norm_path: &str) -> String {
    if cfg!(windows) {
        norm_path.to_ascii_lowercase()
    } else {
        norm_path.to_string()
    }
}

/// Thread-safe store of normalized file paths -> pre-agent original text captured
/// during the current session.
#[derive(Default, Clone)]
pub struct Baselines {
    /// Keyed by `baseline_key(&norm_path)` -> `(norm_path, original_text)`.
    map: Arc<Mutex<HashMap<String, (String, String)>>>,
}

impl Baselines {
    /// Captures the baseline text for `path` ONLY if no baseline has been recorded
    /// for `path` yet, preserving the true pre-agent original.
    pub fn capture(&self, path: &str, text: String) {
        let norm = normalize(path);
        let key = baseline_key(&norm);
        self.map.lock().unwrap().entry(key).or_insert((norm, text));
    }

    pub fn get(&self, path: &str) -> Option<String> {
        let key = baseline_key(&normalize(path));
        self.map.lock().unwrap().get(&key).map(|(_, text)| text.clone())
    }

    /// Clears all captured baselines under `root` (or all baselines if `root` is empty).
    pub fn reset(&self, root: &str) {
        let mut guard = self.map.lock().unwrap();
        if root.trim().is_empty() {
            guard.clear();
            return;
        }
        let r = normalize(root);
        guard.retain(|_, (path, _)| relative_to_root(path, &r).is_none());
    }

    /// Lists all git-modified and session-modified files under `root` with
    /// `(added, removed)` line counts. Reuses batched numstat counts already in
    /// `git_state.entries` so git-only changes require zero extra git processes,
    /// while still computing exact diffs against in-memory session baselines.
    #[allow(dead_code)]
    pub fn list_changes(&self, root: &str, git_state: &GitState) -> Vec<SessionChange> {
        self.list_changes_with_msys(root, git_state, None)
    }

    pub fn list_changes_with_msys(
        &self,
        root: &str,
        git_state: &GitState,
        msys_dir: Option<&Path>,
    ) -> Vec<SessionChange> {
        let norm_root = normalize(root);
        let baselines_snapshot: Vec<(String, String)> = {
            let guard = self.map.lock().unwrap();
            guard
                .values()
                .filter_map(|(path, text)| {
                    relative_to_root(path, &norm_root).map(|_| (path.clone(), text.clone()))
                })
                .collect()
        };

        // Precomputed batched numstat counts from `GitState.entries` keyed by `baseline_key`.
        let mut entry_stats: HashMap<String, (Option<usize>, Option<usize>)> =
            HashMap::with_capacity(git_state.entries.len());
        for entry in &git_state.entries {
            let norm_path = normalize(&entry.path);
            entry_stats.insert(baseline_key(&norm_path), (entry.added, entry.removed));
        }

        // Unified map: baseline_key -> (display_path, rel_path, Option<git_code>, Option<baseline_text>)
        let mut combined: BTreeMap<String, (String, String, Option<String>, Option<String>)> = BTreeMap::new();

        for (path, code) in &git_state.files {
            let norm_path = normalize(path);
            if let Some(rel) = relative_to_root(&norm_path, &norm_root) {
                let key = baseline_key(&norm_path);
                combined.insert(key, (norm_path, rel, Some(code.clone()), None));
            }
        }

        for (path, base_text) in baselines_snapshot {
            if let Some(rel) = relative_to_root(&path, &norm_root) {
                let key = baseline_key(&path);
                combined
                    .entry(key)
                    .and_modify(|entry| entry.3 = Some(base_text.clone()))
                    .or_insert_with(|| (path, rel, None, Some(base_text)));
            }
        }

        let fallback_git_counts = |path: &str, code: &str, current: Option<&str>| -> (usize, usize) {
            let cur_owned;
            let cur = match current {
                Some(s) => s,
                None => {
                    cur_owned = if code == "D" {
                        String::new()
                    } else {
                        read(path).text.unwrap_or_default()
                    };
                    &cur_owned
                }
            };
            let old = if code == "U" || code == "A" {
                String::new()
            } else {
                let shown = match msys_dir {
                    Some(dir) => crate::git::show_with_msys(path, Some(dir)),
                    None => crate::git::show(path),
                };
                shown.map(|s| normalize_newlines(&s)).unwrap_or_default()
            };
            diff_line_counts(&old, cur)
        };

        let mut changes = Vec::new();
        for (key, (path, rel_path, git_code, baseline)) in combined {
            match (git_code, baseline) {
                (Some(code), Some(base_raw)) => {
                    let current = if code == "D" {
                        String::new()
                    } else {
                        read(&path).text.unwrap_or_default()
                    };
                    let base = normalize_newlines(&base_raw);
                    if base != current {
                        let (added, removed) = diff_line_counts(&base, &current);
                        changes.push(SessionChange {
                            path,
                            rel_path,
                            source: "both".into(),
                            git_code: Some(code),
                            added,
                            removed,
                        });
                    } else {
                        let (added, removed) = match entry_stats.get(&key) {
                            Some(&(a, r)) => (a.unwrap_or(0), r.unwrap_or(0)),
                            None => fallback_git_counts(&path, &code, Some(&current)),
                        };
                        changes.push(SessionChange {
                            path,
                            rel_path,
                            source: "git".into(),
                            git_code: Some(code),
                            added,
                            removed,
                        });
                    }
                }
                (Some(code), None) => {
                    let (added, removed) = match entry_stats.get(&key) {
                        Some(&(a, r)) => (a.unwrap_or(0), r.unwrap_or(0)),
                        None => fallback_git_counts(&path, &code, None),
                    };
                    changes.push(SessionChange {
                        path,
                        rel_path,
                        source: "git".into(),
                        git_code: Some(code),
                        added,
                        removed,
                    });
                }
                (None, Some(base_raw)) => {
                    let current = read(&path).text.unwrap_or_default();
                    let base = normalize_newlines(&base_raw);
                    if base == current {
                        continue;
                    }
                    let (added, removed) = diff_line_counts(&base, &current);
                    changes.push(SessionChange {
                        path,
                        rel_path,
                        source: "session".into(),
                        git_code: None,
                        added,
                        removed,
                    });
                }
                (None, None) => {}
            }
        }

        changes.sort_by(|a, b| natural_cmp(&a.rel_path, &b.rel_path));
        changes
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cmp::Ordering::*;

    fn temp_dir(prefix: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("byndery-{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn natural() {
        assert_eq!(natural_cmp("a2", "a10"), Less);
        assert_eq!(natural_cmp("B", "a"), Greater);
        assert_eq!(natural_cmp("file", "File"), Greater);
    }

    #[test]
    fn bom_eol_round_trip_and_atomic_write() {
        let dir = temp_dir("bom-eol");

        // CRLF + UTF-8 BOM round-trip
        let p_crlf = dir.join("win.txt");
        std::fs::write(&p_crlf, b"\xEF\xBB\xBFline1\r\nline2\r\nline3\r\n").unwrap();
        let p_crlf_str = normalize_path(&p_crlf);
        let r = read(&p_crlf_str);
        assert_eq!(r.text.as_deref(), Some("line1\nline2\nline3\n"));
        assert_eq!(r.bom, Some(true));
        assert_eq!(r.eol.as_deref(), Some("\r\n"));
        assert_eq!(r.reason, None);

        let mtime = write(&p_crlf_str, "line1\nline2-edited\nline3\n", r.bom, r.eol.clone()).unwrap();
        assert!(mtime > 0.0);
        let disk = std::fs::read(&p_crlf).unwrap();
        assert_eq!(disk, b"\xEF\xBB\xBFline1\r\nline2-edited\r\nline3\r\n");

        // Legacy CR-only file round-trip without BOM
        let p_cr = dir.join("mac.txt");
        std::fs::write(&p_cr, b"a\rb\rc\r").unwrap();
        let p_cr_str = normalize_path(&p_cr);
        let r_cr = read(&p_cr_str);
        assert_eq!(r_cr.text.as_deref(), Some("a\nb\nc\n"));
        assert_eq!(r_cr.bom, Some(false));
        assert_eq!(r_cr.eol.as_deref(), Some("\r"));
        write(&p_cr_str, "x\ny\n", r_cr.bom, r_cr.eol).unwrap();
        assert_eq!(std::fs::read(&p_cr).unwrap(), b"x\ry\r");

        // Binary detection
        let p_bin = dir.join("bin.dat");
        std::fs::write(&p_bin, b"\x89PNG\r\n\x1a\n\x00\x00").unwrap();
        let r_bin = read(&normalize_path(&p_bin));
        assert_eq!(r_bin.text, None);
        assert_eq!(r_bin.reason.as_deref(), Some("binary"));

        // Verify no leftover temp files remain in directory.
        let leftover: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains("byndery-tmp"))
            .collect();
        assert!(leftover.is_empty());

        // Export helper writes atomically and creates nested dirs.
        let exp = dir.join("nested").join("export.html");
        let exp_res = export_file(&normalize_path(&exp), "<h1>Hello</h1>").unwrap();
        assert_eq!(exp_res, normalize_path(&exp));
        assert_eq!(std::fs::read_to_string(&exp).unwrap(), "<h1>Hello</h1>");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn save_asset_dedup_sanitize_and_traversal_rejection() {
        let dir = temp_dir("assets");
        let doc = dir.join("README.md");
        std::fs::write(&doc, "# Hello\n").unwrap();
        let doc_str = normalize_path(&doc);

        // Default pattern (`./${doc}.assets`) + deduplication
        let rel1 = save_asset(&doc_str, b"png1", "img.png", "").unwrap();
        assert_eq!(rel1, "./README.assets/img.png");
        let rel2 = save_asset(&doc_str, b"png2", "img.png", "./${doc}.assets").unwrap();
        assert_eq!(rel2, "./README.assets/img-2.png");
        let rel3 = save_asset(&doc_str, b"png3", "img.png", "./${doc}.assets").unwrap();
        assert_eq!(rel3, "./README.assets/img-3.png");
        assert_eq!(std::fs::read(dir.join("README.assets").join("img.png")).unwrap(), b"png1");
        assert_eq!(std::fs::read(dir.join("README.assets").join("img-2.png")).unwrap(), b"png2");
        assert_eq!(std::fs::read(dir.join("README.assets").join("img-3.png")).unwrap(), b"png3");

        // Sanitization & fallback
        let rel_san = save_asset(&doc_str, b"x", "My Photo (1).png", "images").unwrap();
        assert_eq!(rel_san, "./images/My-Photo-1.png");
        let rel_fallback = save_asset(&doc_str, b"x", "   ...  ", "images").unwrap();
        assert_eq!(rel_fallback, "./images/image.png");

        // Traversal & absolute path rejections
        assert!(save_asset(&doc_str, b"x", "a.png", "../outside").is_err());
        assert!(save_asset(&doc_str, b"x", "a.png", "sub/../../outside").is_err());
        assert!(save_asset(&doc_str, b"x", "a.png", "/etc/evil").is_err());
        assert!(save_asset(&doc_str, b"x", "a.png", "C:/Windows/Temp").is_err());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn baselines_diff_line_counting_and_reset() {
        let dir = temp_dir("baselines");
        let root = normalize_path(&dir);

        let f_session = dir.join("notes.md");
        let f_git = dir.join("app.ts");
        let f_unchanged = dir.join("same.txt");
        let f_both = dir.join("both.rs");

        std::fs::write(&f_session, "line1\nline2-edited\nline3\nline4\n").unwrap();
        std::fs::write(&f_git, "export const a = 1;\nexport const b = 2;\n").unwrap();
        std::fs::write(&f_unchanged, "untouched\n").unwrap();
        std::fs::write(&f_both, "fn main() {\n    println!(\"new\");\n}\n").unwrap();

        let baselines = Baselines::default();
        // Capture-once semantics: second capture must NOT overwrite the original pre-agent text.
        baselines.capture(&normalize_path(&f_session), "line1\nline2\nline3\n".into());
        baselines.capture(&normalize_path(&f_session), "overwritten_should_be_ignored".into());
        assert_eq!(
            baselines.get(&normalize_path(&f_session)).as_deref(),
            Some("line1\nline2\nline3\n")
        );

        baselines.capture(&normalize_path(&f_unchanged), "untouched\n".into());
        baselines.capture(
            &normalize_path(&f_both),
            "fn main() {\n    println!(\"old\");\n}\n".into(),
        );

        let mut git_files = BTreeMap::new();
        git_files.insert(normalize_path(&f_git), "U".into());
        git_files.insert(normalize_path(&f_both), "M".into());
        let git_state = GitState {
            root: Some(root.clone()),
            branch: Some("main".into()),
            ahead: 0,
            behind: 0,
            files: git_files,
            ignored: vec![],
            ..Default::default()
        };

        let changes = baselines.list_changes(&root, &git_state);
        assert_eq!(changes.len(), 3);

        let c_git = changes.iter().find(|c| c.rel_path == "app.ts").unwrap();
        assert_eq!(c_git.source, "git");
        assert_eq!(c_git.git_code.as_deref(), Some("U"));
        assert_eq!((c_git.added, c_git.removed), (2, 0));

        let c_both = changes.iter().find(|c| c.rel_path == "both.rs").unwrap();
        assert_eq!(c_both.source, "both");
        assert_eq!(c_both.git_code.as_deref(), Some("M"));
        assert_eq!((c_both.added, c_both.removed), (1, 1));

        let c_sess = changes.iter().find(|c| c.rel_path == "notes.md").unwrap();
        assert_eq!(c_sess.source, "session");
        assert_eq!(c_sess.git_code, None);
        assert_eq!((c_sess.added, c_sess.removed), (2, 1));

        // Precomputed numstat counts in `GitState.entries` must be reused without spawning `git show`.
        let precomputed_path = normalize_path(&dir.join("precomputed.rs"));
        let mut pre_files = BTreeMap::new();
        pre_files.insert(precomputed_path.clone(), "M".into());
        let pre_state = GitState {
            root: Some(root.clone()),
            branch: Some("main".into()),
            files: pre_files,
            entries: vec![crate::git::GitFileEntry {
                path: precomputed_path.clone(),
                rel_path: "precomputed.rs".into(),
                index_status: ".".into(),
                worktree_status: "M".into(),
                code: "M".into(),
                unstaged: true,
                added: Some(17),
                removed: Some(4),
                ..Default::default()
            }],
            ..Default::default()
        };
        let pre_changes = baselines.list_changes(&root, &pre_state);
        let c_pre = pre_changes.iter().find(|c| c.rel_path == "precomputed.rs").unwrap();
        assert_eq!(c_pre.source, "git");
        assert_eq!((c_pre.added, c_pre.removed), (17, 4));

        // Reset scoped to root clears entries under root but keeps outside entries.
        baselines.capture("/other/workspace/file.txt", "keep".into());
        baselines.reset(&root);
        assert!(baselines.get(&normalize_path(&f_session)).is_none());
        assert_eq!(baselines.get("/other/workspace/file.txt").as_deref(), Some("keep"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn watcher_filters_and_selective_dirs_and_debouncer() {
        // Case-insensitive filtering on Windows and case-sensitive on Unix
        assert!(should_ignore_rel("node_modules/pkg/index.js", false));
        assert!(should_ignore_rel("Node_Modules/pkg/index.js", true));
        assert!(should_ignore_rel("sub/target/debug/app", false));
        assert!(should_ignore_rel("DIST/bundle.js", true));
        assert!(should_ignore_rel("out/a.js", false));
        assert!(should_ignore_rel(".next/cache/x", false));
        assert!(should_ignore_rel("pkg/__pycache__/a.pyc", false));
        assert!(should_ignore_rel(".venv/lib/python", false));
        assert!(should_ignore_rel(".git/objects/ab/1234", false));
        assert!(should_ignore_rel(".GIT/OBJECTS/ab/1234", true));
        assert!(should_ignore_rel("src/.a.rs.byndery-tmp-123-abc", false));
        assert!(!should_ignore_rel(".git/index", false));
        assert!(!should_ignore_rel(".GIT/HEAD", true));
        assert!(!should_ignore_rel(".git/refs/heads/main", false));
        assert!(!should_ignore_rel("src/main.rs", false));

        // Selective directory walk skips ignored dirs & .git/objects, keeps src & .git/refs
        let dir = temp_dir("watch-dirs");
        std::fs::create_dir_all(dir.join("src").join("sub")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules").join("a")).unwrap();
        std::fs::create_dir_all(dir.join("target").join("debug")).unwrap();
        std::fs::create_dir_all(dir.join(".git").join("objects").join("ab")).unwrap();
        std::fs::create_dir_all(dir.join(".git").join("refs").join("heads")).unwrap();

        let watched = collect_watch_dirs(&dir, false, 100);
        assert!(watched.contains(&dir));
        assert!(watched.contains(&dir.join("src")));
        assert!(watched.contains(&dir.join("src").join("sub")));
        assert!(watched.contains(&dir.join(".git")));
        assert!(watched.contains(&dir.join(".git").join("refs")));
        assert!(watched.contains(&dir.join(".git").join("refs").join("heads")));
        assert!(!watched.iter().any(|p| p.ends_with("node_modules") || p.ends_with("target") || p.ends_with("objects")));

        // Single debouncer thread coalesces burst events cleanly and stops on WatchMsg::Stop
        let (tx, rx) = mpsc::channel();
        let (batch_tx, batch_rx) = mpsc::channel();
        let base = normalize_path(&dir);
        spawn_debouncer(rx, base, None, Duration::from_millis(25), None, move |batch| {
            let _ = batch_tx.send(batch);
        });

        let ev_modify = notify::Event {
            kind: EventKind::Modify(notify::event::ModifyKind::Data(notify::event::DataChange::Content)),
            paths: vec![dir.join("src").join("a.rs"), dir.join("node_modules").join("x.js")],
            attrs: Default::default(),
        };
        let ev_create = notify::Event {
            kind: EventKind::Create(notify::event::CreateKind::File),
            paths: vec![dir.join("src").join("a.rs")],
            attrs: Default::default(),
        };
        tx.send(WatchMsg::Event(ev_modify)).unwrap();
        tx.send(WatchMsg::Event(ev_create)).unwrap();

        let batch = batch_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].path, normalize_path(&dir.join("src").join("a.rs")));
        assert_eq!(batch[0].kind, "rename");

        tx.send(WatchMsg::Stop).unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn resilient_list_handles_sorting_hidden_and_dangling_symlinks() {
        let dir = temp_dir("list");
        std::fs::create_dir(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a10.txt"), "").unwrap();
        std::fs::write(dir.join("a2.txt"), "").unwrap();
        std::fs::write(dir.join(".DS_Store"), "").unwrap();
        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(dir.join("does-not-exist"), dir.join("broken_link"));

        let entries = list(&normalize_path(&dir)).unwrap();
        assert!(!entries.iter().any(|e| e.name == ".DS_Store"));
        assert_eq!(entries[0].name, "sub");
        assert!(entries[0].dir);
        let a2_pos = entries.iter().position(|e| e.name == "a2.txt").unwrap();
        let a10_pos = entries.iter().position(|e| e.name == "a10.txt").unwrap();
        assert!(a2_pos < a10_pos);
        #[cfg(unix)]
        {
            let broken = entries.iter().find(|e| e.name == "broken_link").unwrap();
            assert!(broken.symlink);
            assert!(!broken.dir);
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn read_distinguishes_directory_and_missing_and_rename_refuses_overwrite() {
        let dir = temp_dir("read-rename");
        let sub = dir.join("subdir");
        std::fs::create_dir(&sub).unwrap();
        let r_dir = read(&normalize_path(&sub));
        assert_eq!(r_dir.text, None);
        assert_eq!(r_dir.reason.as_deref(), Some("directory"));

        let r_miss = read(&normalize_path(&dir.join("nope.txt")));
        assert_eq!(r_miss.text, None);
        assert_eq!(r_miss.reason.as_deref(), Some("missing"));

        let a = dir.join("a.txt");
        let b = dir.join("b.txt");
        std::fs::write(&a, "alpha").unwrap();
        std::fs::write(&b, "beta").unwrap();
        assert!(rename(&normalize_path(&a), &normalize_path(&b)).is_err());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "alpha");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "beta");

        let c = dir.join("c.txt");
        rename(&normalize_path(&a), &normalize_path(&c)).unwrap();
        assert_eq!(std::fs::read_to_string(&c).unwrap(), "alpha");

        let _ = std::fs::remove_dir_all(dir);
    }
}
