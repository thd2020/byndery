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
const MAX_TEXT_ALLOW_LARGE: u64 = 32 * 1024 * 1024;
const SNIFF_WINDOW: usize = 8 * 1024;
const FIND_CAP: usize = 50_000;
const FIND_BROAD_CAP: usize = 2_500;
const FIND_HOME_CAP: usize = 8_000;
const FIND_DEFAULT_MAX_DEPTH: usize = 32;
const FIND_BROAD_MAX_DEPTH: usize = 3;
const FIND_HOME_MAX_DEPTH: usize = 5;
const FIND_DEFAULT_BUDGET: Duration = Duration::from_millis(6_000);
const FIND_BROAD_BUDGET: Duration = Duration::from_millis(1_800);
const DEBOUNCE_WINDOW: Duration = Duration::from_millis(60);
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
const MAX_WATCH_DIRS: usize = 4_096;

const HIDDEN: [&str; 6] = [".git", ".hg", ".svn", "CVS", ".DS_Store", "Thumbs.db"];
const SKIP_DIRS: [&str; 32] = [
    ".git",
    "node_modules",
    ".hg",
    ".svn",
    "__pycache__",
    ".venv",
    "venv",
    "dist",
    "out",
    "build",
    "target",
    ".next",
    "AppData",
    ".cache",
    ".cargo",
    ".rustup",
    ".npm",
    ".pnpm-store",
    ".gradle",
    ".m2",
    ".nuget",
    "anaconda3",
    "miniconda3",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".tox",
    "Windows",
    "$Recycle.Bin",
    "System Volume Information",
    "ProgramData",
    "WinSxS",
];
const WATCH_IGNORED_DIRS: [&str; 13] = [
    "node_modules",
    "target",
    "dist",
    "out",
    ".next",
    "__pycache__",
    ".venv",
    "venv",
    "AppData",
    ".cache",
    ".cargo",
    ".rustup",
    "anaconda3",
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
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

#[cfg(windows)]
fn is_reparse_point_path(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    std::fs::symlink_metadata(path)
        .map(|m| (m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn is_reparse_point_path(_path: &Path) -> bool {
    false
}

/// Returns true for Windows legacy compatibility junctions (e.g. `Application Data`,
/// `My Documents`, `「开始」菜单`) which carry `ReparsePoint` + (`System` or `Hidden`)
/// and deny directory enumeration with `ERROR_ACCESS_DENIED`.
#[cfg(windows)]
fn is_inaccessible_windows_junction(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0002;
    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x0004;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    let attrs = meta.file_attributes();
    let is_junction = (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        && (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
    if !is_junction {
        return false;
    }
    if (attrs & (FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_HIDDEN)) == 0 {
        return false;
    }
    matches!(
        std::fs::read_dir(path),
        Err(ref e) if e.kind() == std::io::ErrorKind::PermissionDenied
    )
}

#[cfg(not(windows))]
fn is_inaccessible_windows_junction(_path: &Path) -> bool {
    false
}

pub fn list(dir: &str) -> Result<Vec<DirEntry>, String> {
    let rd = std::fs::read_dir(native(dir)).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if HIDDEN.iter().any(|h| eq_seg(&name, h, cfg!(windows))) {
            continue;
        }
        let entry_path = e.path();
        if is_inaccessible_windows_junction(&entry_path) {
            continue;
        }
        // Skip unreadable or vanished entries rather than aborting the whole directory.
        let Ok(ft) = e.file_type() else { continue };
        let link = ft.is_symlink();
        let is_dir = if link {
            std::fs::metadata(&entry_path).map(|m| m.is_dir()).unwrap_or(false)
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

// ---------------------------------------------------------------------------
// Text Encoding Detection, Decoding & Lossless Re-Encoding
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TextSniff {
    pub encoding: &'static str,
    pub bom: bool,
    pub sample_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DecodedText {
    pub text: String,
    pub encoding: &'static str,
    pub bom: bool,
    pub eol: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EncodingKind {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16LeNoBom,
    Utf16Be,
    Utf16BeNoBom,
    Gb18030,
    Gbk,
    Big5,
    ShiftJis,
    EucJp,
    EucKr,
    Windows1252,
    Windows1251,
    Iso88591,
    Iso88592,
}

fn parse_encoding_kind(raw: &str) -> Option<EncodingKind> {
    let norm: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c == '_' || c == ' ' { '-' } else { c })
        .collect();
    match norm.as_str() {
        "utf-8" | "utf8" => Some(EncodingKind::Utf8),
        "utf-8-bom" | "utf8bom" | "utf8-bom" | "utf-8-with-bom" => Some(EncodingKind::Utf8Bom),
        "utf-16le" | "utf16le" | "utf-16" | "utf16" | "utf-16le-bom" | "utf16le-bom"
        | "utf-16-le" | "ucs2" | "ucs-2" => Some(EncodingKind::Utf16Le),
        "utf-16le-nobom" | "utf16le-nobom" | "utf-16le-no-bom" | "utf-16-le-nobom"
        | "utf-16-le-no-bom" => Some(EncodingKind::Utf16LeNoBom),
        "utf-16be" | "utf16be" | "utf-16be-bom" | "utf16be-bom" | "utf-16-be" => {
            Some(EncodingKind::Utf16Be)
        }
        "utf-16be-nobom" | "utf16be-nobom" | "utf-16be-no-bom" | "utf-16-be-nobom"
        | "utf-16-be-no-bom" => Some(EncodingKind::Utf16BeNoBom),
        "gb18030" | "gb-18030" => Some(EncodingKind::Gb18030),
        "gbk" | "cp936" | "gb2312" | "gb-2312" | "x-gbk" | "ms936" | "windows-936" | "cn-gb" => {
            Some(EncodingKind::Gbk)
        }
        "big5" | "big-5" | "cp950" | "big5-hkscs" | "csbig5" => Some(EncodingKind::Big5),
        "shift-jis" | "shiftjis" | "sjis" | "cp932" | "ms932" | "windows-31j" | "x-sjis" => {
            Some(EncodingKind::ShiftJis)
        }
        "euc-jp" | "eucjp" | "x-euc-jp" => Some(EncodingKind::EucJp),
        "euc-kr" | "euckr" | "cp949" | "ks-c-5601-1987" | "korean" | "windows-949" => {
            Some(EncodingKind::EucKr)
        }
        "windows-1252" | "cp1252" | "win1252" | "win-1252" | "ansi" | "x-cp1252" => {
            Some(EncodingKind::Windows1252)
        }
        "windows-1251" | "cp1251" | "win1251" | "win-1251" | "cyrillic" | "x-cp1251" => {
            Some(EncodingKind::Windows1251)
        }
        "iso-8859-1" | "iso88591" | "iso8859-1" | "latin1" | "latin-1" | "l1" => {
            Some(EncodingKind::Iso88591)
        }
        "iso-8859-2" | "iso88592" | "iso8859-2" | "latin2" | "latin-2" | "l2" => {
            Some(EncodingKind::Iso88592)
        }
        _ => None,
    }
}

pub(crate) fn format_encoding_label(encoding: &str, bom: bool) -> String {
    let base = match parse_encoding_kind(encoding) {
        Some(EncodingKind::Utf16Le | EncodingKind::Utf16LeNoBom) => "UTF-16 LE Text",
        Some(EncodingKind::Utf16Be | EncodingKind::Utf16BeNoBom) => "UTF-16 BE Text",
        Some(EncodingKind::Gb18030) => "GB18030 Text",
        Some(EncodingKind::Gbk) => "GBK Text",
        Some(EncodingKind::Big5) => "Big5 Text",
        Some(EncodingKind::ShiftJis) => "Shift-JIS Text",
        Some(EncodingKind::EucJp) => "EUC-JP Text",
        Some(EncodingKind::EucKr) => "EUC-KR Text",
        Some(EncodingKind::Windows1252) => "Windows-1252 Text",
        Some(EncodingKind::Windows1251) => "Windows-1251 Text",
        Some(EncodingKind::Iso88591) => "ISO-8859-1 Text",
        Some(EncodingKind::Iso88592) => "ISO-8859-2 Text",
        Some(EncodingKind::Utf8Bom) => return "UTF-8 Text (BOM)".to_string(),
        _ => "UTF-8 Text",
    };
    if bom {
        format!("{base} (BOM)")
    } else {
        base.to_string()
    }
}

fn is_allowed_text_control_byte(b: u8) -> bool {
    matches!(b, b'\t' | b'\n' | b'\r' | 0x08 | 0x0C | 0x1B)
}

fn is_allowed_text_char(c: char) -> bool {
    !c.is_control() || matches!(c, '\t' | '\n' | '\r' | '\u{0008}' | '\u{000C}' | '\u{001B}')
}

fn decode_utf16_slice(bytes: &[u8], little: bool, truncated: bool) -> Option<String> {
    let even_len = if truncated {
        bytes.len() & !1
    } else if !bytes.len().is_multiple_of(2) {
        return None;
    } else {
        bytes.len()
    };
    let slice = &bytes[..even_len];
    let mut units = Vec::with_capacity(slice.len() / 2);
    for pair in slice.chunks_exact(2) {
        let u = if little {
            u16::from_le_bytes([pair[0], pair[1]])
        } else {
            u16::from_be_bytes([pair[0], pair[1]])
        };
        if u == 0 {
            return None;
        }
        units.push(u);
    }
    // If truncated right after a leading UTF-16 surrogate, drop that trailing half so validation succeeds.
    if truncated {
        if let Some(&last) = units.last() {
            if (0xD800..=0xDBFF).contains(&last) {
                units.pop();
            }
        }
    }
    let decoded = String::from_utf16(&units).ok()?;
    let total_chars = decoded.chars().count();
    if total_chars > 0 {
        let bad_ctrl = decoded.chars().filter(|&c| !is_allowed_text_char(c)).count();
        if bad_ctrl > 0 && (total_chars < 64 || bad_ctrl * 50 > total_chars) {
            return None;
        }
    }
    Some(decoded)
}

/// Heuristic detection for BOM-less UTF-16 LE / BE text files (e.g. Windows `.ini`, `.inf`,
/// `.reg`, `.ps1`, `.bat`, `.log`).
fn sniff_bomless_utf16(sample: &[u8], full_size: u64, truncated: bool) -> Option<(&'static str, String)> {
    if sample.len() < 4 || !full_size.is_multiple_of(2) {
        return None;
    }
    let even_len = sample.len() & !1;
    let slice = &sample[..even_len];
    let mut even_nuls = 0usize;
    let mut odd_nuls = 0usize;
    for pair in slice.chunks_exact(2) {
        if pair[0] == 0 && pair[1] == 0 {
            return None;
        }
        if pair[0] == 0 {
            even_nuls += 1;
        }
        if pair[1] == 0 {
            odd_nuls += 1;
        }
    }
    let pair_count = slice.len() / 2;
    let (little, dominant_nuls, minor_nuls) = if odd_nuls >= even_nuls {
        (true, odd_nuls, even_nuls)
    } else {
        (false, even_nuls, odd_nuls)
    };
    if dominant_nuls < 2 || dominant_nuls < minor_nuls.saturating_mul(3) {
        return None;
    }
    // Require at least ~25% ASCII-range code units (high byte == 0) so random binary data is rejected.
    if dominant_nuls * 4 < pair_count {
        return None;
    }

    let decoded = decode_utf16_slice(slice, little, truncated)?;
    let mut printable = 0usize;
    let mut total = 0usize;
    for c in decoded.chars() {
        total += 1;
        if is_allowed_text_char(c) {
            printable += 1;
        }
    }
    if total == 0 || printable * 100 < total * 92 {
        return None;
    }
    Some((if little { "utf-16le" } else { "utf-16be" }, decoded))
}

fn decode_legacy_sample(
    enc: &'static encoding_rs::Encoding,
    sample: &[u8],
    truncated: bool,
) -> Option<String> {
    let max_trim = if truncated { 3.min(sample.len()) } else { 0 };
    for trim in 0..=max_trim {
        let candidate = &sample[..sample.len() - trim];
        if let Some(cow) = enc.decode_without_bom_handling_and_without_replacement(candidate) {
            let text = cow.into_owned();
            // Reject decoded text containing C0 or C1 control characters (common in binary noise).
            let mut total = 0usize;
            let mut bad = 0usize;
            for c in text.chars() {
                total += 1;
                if !is_allowed_text_char(c) || ('\u{0080}'..='\u{009F}').contains(&c) {
                    bad += 1;
                }
            }
            if bad == 0 || (total >= 128 && bad * 100 <= total) {
                return Some(text);
            }
            return None;
        }
    }
    None
}

fn score_cjk_text(s: &str, prefer_kana: bool) -> i64 {
    let mut score: i64 = 0;
    for c in s.chars() {
        match c {
            '\u{3040}'..='\u{309F}' | '\u{30A0}'..='\u{30FF}' => {
                score += if prefer_kana { 8 } else { 2 };
            }
            '\u{4E00}'..='\u{9FFF}' => score += 4,
            '\u{3000}'..='\u{303F}' | '\u{FF00}'..='\u{FFEF}' => score += 3,
            '\u{0020}'..='\u{007E}' | '\n' | '\r' | '\t' => score += 1,
            c if c.is_control() => score -= 20,
            _ => {}
        }
    }
    score
}

/// Sniffs whether `buf` represents text (UTF-8 with/without BOM, UTF-16 LE/BE with/without BOM,
/// or legacy GB18030 / Shift-JIS / Big5 / Windows-1252) rather than binary data.
pub(crate) fn sniff_text_encoding(buf: &[u8], full_size: u64, truncated: bool) -> Option<TextSniff> {
    if buf.is_empty() {
        return Some(TextSniff {
            encoding: "utf-8",
            bom: false,
            sample_text: String::new(),
        });
    }

    // 1. UTF-8 BOM (`EF BB BF`)
    if buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let slice = &buf[3..];
        if !slice.contains(&0) {
            let text = match std::str::from_utf8(slice) {
                Ok(s) => Some(s),
                Err(e) if truncated && e.error_len().is_none() && slice.len() - e.valid_up_to() < 4 => {
                    std::str::from_utf8(&slice[..e.valid_up_to()]).ok()
                }
                Err(_) => None,
            };
            if let Some(t) = text {
                let bad_ctrl = slice
                    .iter()
                    .filter(|&&b| b < 0x20 && !is_allowed_text_control_byte(b))
                    .count();
                if slice.is_empty() || bad_ctrl * 10 <= slice.len() * 3 {
                    return Some(TextSniff {
                        encoding: "utf-8",
                        bom: true,
                        sample_text: t.to_string(),
                    });
                }
            }
        }
    }

    // 2. UTF-16 LE BOM (`FF FE`) — exclude UTF-32 LE BOM (`FF FE 00 00`).
    if buf.len() >= 2 && buf[0] == 0xFF && buf[1] == 0xFE {
        let is_utf32_le = buf.len() >= 4 && buf[2] == 0x00 && buf[3] == 0x00;
        if !is_utf32_le {
            if let Some(decoded) = decode_utf16_slice(&buf[2..], true, truncated) {
                return Some(TextSniff {
                    encoding: "utf-16le",
                    bom: true,
                    sample_text: decoded,
                });
            }
        }
    }

    // 3. UTF-16 BE BOM (`FE FF`)
    if buf.len() >= 2 && buf[0] == 0xFE && buf[1] == 0xFF {
        if let Some(decoded) = decode_utf16_slice(&buf[2..], false, truncated) {
            return Some(TextSniff {
                encoding: "utf-16be",
                bom: true,
                sample_text: decoded,
            });
        }
    }

    // 4. Presence of NUL bytes -> check BOM-less UTF-16 LE/BE, otherwise binary!
    if buf.contains(&0) {
        if let Some((enc, decoded)) = sniff_bomless_utf16(buf, full_size, truncated) {
            return Some(TextSniff {
                encoding: enc,
                bom: false,
                sample_text: decoded,
            });
        }
        return None;
    }

    // 5. Valid UTF-8 without BOM
    let utf8_ok = match std::str::from_utf8(buf) {
        Ok(s) => Some(s),
        Err(e) if truncated && e.error_len().is_none() && buf.len() - e.valid_up_to() < 4 => {
            std::str::from_utf8(&buf[..e.valid_up_to()]).ok()
        }
        Err(_) => None,
    };
    if let Some(t) = utf8_ok {
        let non_printable = buf
            .iter()
            .filter(|&&b| b < 0x20 && !is_allowed_text_control_byte(b))
            .count();
        if non_printable * 10 > buf.len() * 3 {
            return None;
        }
        return Some(TextSniff {
            encoding: "utf-8",
            bom: false,
            sample_text: t.to_string(),
        });
    }

    // 6. Legacy non-UTF-8 text without NUL bytes (GB18030/GBK, Shift-JIS, Big5, Windows-1252).
    // Reject obvious binary blobs carrying disallowed C0 control bytes or DEL (0x7F).
    let bad_ctrl = buf
        .iter()
        .filter(|&&b| (b < 0x20 && !is_allowed_text_control_byte(b)) || b == 0x7F)
        .count();
    if bad_ctrl > 0 && (buf.len() < 64 || bad_ctrl * 50 > buf.len()) {
        return None;
    }

    let gb = decode_legacy_sample(encoding_rs::GB18030, buf, truncated);
    let sjis = decode_legacy_sample(encoding_rs::SHIFT_JIS, buf, truncated);
    let big5 = decode_legacy_sample(encoding_rs::BIG5, buf, truncated);
    let euc_jp = decode_legacy_sample(encoding_rs::EUC_JP, buf, truncated);
    let euc_kr = decode_legacy_sample(encoding_rs::EUC_KR, buf, truncated);

    let has_cjk_or_kana = |s: &str| {
        s.chars().any(|c| {
            matches!(
                c,
                '\u{3040}'..='\u{30FF}' | '\u{4E00}'..='\u{9FFF}' | '\u{3000}'..='\u{303F}'
            )
        })
    };

    let mut best_cjk: Option<(&'static str, String, i64)> = None;
    if let Some(ref s) = sjis {
        let kana = s
            .chars()
            .filter(|&c| matches!(c, '\u{3040}'..='\u{309F}' | '\u{30A0}'..='\u{30FF}'))
            .count();
        if kana >= 2 {
            let sc = score_cjk_text(s, true) + (kana as i64) * 6;
            best_cjk = Some(("shift-jis", s.clone(), sc));
        }
    }
    if let Some(ref s) = euc_jp {
        let kana = s
            .chars()
            .filter(|&c| matches!(c, '\u{3040}'..='\u{309F}' | '\u{30A0}'..='\u{30FF}'))
            .count();
        if kana >= 2 {
            let sc = score_cjk_text(s, true) + (kana as i64) * 6;
            if best_cjk.as_ref().is_none_or(|b| sc > b.2) {
                best_cjk = Some(("euc-jp", s.clone(), sc));
            }
        }
    }
    if let Some(ref s) = gb {
        if has_cjk_or_kana(s) {
            // Favor GB18030 slightly as Windows CP936 default for Simplified Chinese text.
            let sc = score_cjk_text(s, false) + 4;
            if best_cjk.as_ref().is_none_or(|b| sc > b.2) {
                best_cjk = Some(("gb18030", s.clone(), sc));
            }
        }
    }
    if let Some(ref s) = big5 {
        if has_cjk_or_kana(s) {
            let sc = score_cjk_text(s, false);
            if best_cjk.as_ref().is_none_or(|b| sc > b.2) {
                best_cjk = Some(("big5", s.clone(), sc));
            }
        }
    }
    if let Some(ref s) = sjis {
        if best_cjk.is_none() && has_cjk_or_kana(s) {
            let sc = score_cjk_text(s, true);
            best_cjk = Some(("shift-jis", s.clone(), sc));
        }
    }
    // Only auto-select EUC-KR when neither GB18030/Big5/Shift-JIS/EUC-JP matched (CP949
    // overlaps almost the entire GB18030 2-byte space); explicit `euc-kr` Reopen always works.
    if best_cjk.is_none() {
        if let Some(ref s) = euc_kr {
            let hangul = s
                .chars()
                .filter(|&c| ('\u{AC00}'..='\u{D7A3}').contains(&c))
                .count();
            if hangul >= 2 {
                best_cjk = Some(("euc-kr", s.clone(), hangul as i64));
            }
        }
    }

    if let Some((enc, sample_text, _)) = best_cjk {
        return Some(TextSniff {
            encoding: enc,
            bom: false,
            sample_text,
        });
    }

    // Fallback to Windows-1252 when bytes decode cleanly without C1 control noise.
    if let Some(sample_text) = decode_legacy_sample(encoding_rs::WINDOWS_1252, buf, truncated) {
        return Some(TextSniff {
            encoding: "windows-1252",
            bom: false,
            sample_text,
        });
    }

    None
}

fn decode_iso_8859_1(buf: &[u8]) -> String {
    let mut out = String::with_capacity(buf.len());
    for &b in buf {
        out.push(b as char);
    }
    out
}

fn decode_with_kind(buf: &[u8], kind: EncodingKind) -> (&'static str, bool, String) {
    match kind {
        EncodingKind::Utf8 => {
            let bom = buf.starts_with(&[0xEF, 0xBB, 0xBF]);
            let slice = if bom { &buf[3..] } else { buf };
            ("utf-8", bom, String::from_utf8_lossy(slice).into_owned())
        }
        EncodingKind::Utf8Bom => {
            let has_bom = buf.starts_with(&[0xEF, 0xBB, 0xBF]);
            let slice = if has_bom { &buf[3..] } else { buf };
            ("utf-8", true, String::from_utf8_lossy(slice).into_owned())
        }
        EncodingKind::Utf16Le => {
            let bom = buf.starts_with(&[0xFF, 0xFE]);
            let slice = if bom { &buf[2..] } else { buf };
            let (cow, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(slice);
            ("utf-16le", bom, cow.into_owned())
        }
        EncodingKind::Utf16LeNoBom => {
            let (cow, _) = encoding_rs::UTF_16LE.decode_without_bom_handling(buf);
            ("utf-16le", false, cow.into_owned())
        }
        EncodingKind::Utf16Be => {
            let bom = buf.starts_with(&[0xFE, 0xFF]);
            let slice = if bom { &buf[2..] } else { buf };
            let (cow, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(slice);
            ("utf-16be", bom, cow.into_owned())
        }
        EncodingKind::Utf16BeNoBom => {
            let (cow, _) = encoding_rs::UTF_16BE.decode_without_bom_handling(buf);
            ("utf-16be", false, cow.into_owned())
        }
        EncodingKind::Gb18030 => {
            let (cow, _) = encoding_rs::GB18030.decode_without_bom_handling(buf);
            ("gb18030", false, cow.into_owned())
        }
        EncodingKind::Gbk => {
            let (cow, _) = encoding_rs::GBK.decode_without_bom_handling(buf);
            ("gbk", false, cow.into_owned())
        }
        EncodingKind::Big5 => {
            let (cow, _) = encoding_rs::BIG5.decode_without_bom_handling(buf);
            ("big5", false, cow.into_owned())
        }
        EncodingKind::ShiftJis => {
            let (cow, _) = encoding_rs::SHIFT_JIS.decode_without_bom_handling(buf);
            ("shift-jis", false, cow.into_owned())
        }
        EncodingKind::EucJp => {
            let (cow, _) = encoding_rs::EUC_JP.decode_without_bom_handling(buf);
            ("euc-jp", false, cow.into_owned())
        }
        EncodingKind::EucKr => {
            let (cow, _) = encoding_rs::EUC_KR.decode_without_bom_handling(buf);
            ("euc-kr", false, cow.into_owned())
        }
        EncodingKind::Windows1252 => {
            let (cow, _) = encoding_rs::WINDOWS_1252.decode_without_bom_handling(buf);
            ("windows-1252", false, cow.into_owned())
        }
        EncodingKind::Windows1251 => {
            let (cow, _) = encoding_rs::WINDOWS_1251.decode_without_bom_handling(buf);
            ("windows-1251", false, cow.into_owned())
        }
        EncodingKind::Iso88591 => ("iso-8859-1", false, decode_iso_8859_1(buf)),
        EncodingKind::Iso88592 => {
            let (cow, _) = encoding_rs::ISO_8859_2.decode_without_bom_handling(buf);
            ("iso-8859-2", false, cow.into_owned())
        }
    }
}

/// Decodes a full byte buffer into LF-normalized text, detecting encoding/BOM/EOL
/// (or applying an explicit `encoding_override`). Returns `None` ONLY during auto-detect
/// when the file appears to be binary; explicit `encoding_override` always decodes.
pub(crate) fn decode_text_bytes(buf: &[u8], encoding_override: Option<&str>) -> Option<DecodedText> {
    let explicit_req = encoding_override.map(str::trim).filter(|s| !s.is_empty());
    let (enc_label, has_bom, raw_text) = if let Some(req) = explicit_req {
        let kind = parse_encoding_kind(req).unwrap_or(EncodingKind::Utf8);
        decode_with_kind(buf, kind)
    } else {
        let sniff_len = buf.len().min(SNIFF_WINDOW);
        let sniff = sniff_text_encoding(&buf[..sniff_len], buf.len() as u64, buf.len() > sniff_len)?;
        let raw = if buf.len() <= sniff_len {
            sniff.sample_text
        } else {
            let kind = parse_encoding_kind(sniff.encoding).unwrap_or(EncodingKind::Utf8);
            decode_with_kind(buf, kind).2
        };
        (sniff.encoding, sniff.bom, raw)
    };

    let eol = detect_eol(&raw_text);
    let text = normalize_newlines(&raw_text);
    Some(DecodedText {
        text,
        encoding: enc_label,
        bom: has_bom,
        eol,
    })
}

/// Lossless text read: detects UTF-8 / UTF-16 LE/BE / legacy encodings, BOM, and
/// dominant line ending (`\n`, `\r\n`, `\r`) before normalizing in-memory text to `\n`.
pub fn read(path: &str) -> ReadResult {
    read_with_options(path, None, false)
}

pub fn read_with_options(
    path: &str,
    encoding_override: Option<&str>,
    allow_large: bool,
) -> ReadResult {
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
                encoding: None,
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
            encoding: None,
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
            encoding: None,
        };
    }
    let (size, mtime) = (m.len(), mtime_ms(&m));
    let cap = if allow_large { MAX_TEXT_ALLOW_LARGE } else { MAX_TEXT };
    if size > cap {
        return ReadResult {
            text: None,
            reason: Some("too-large".into()),
            size,
            mtime,
            bom: None,
            eol: None,
            encoding: None,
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
                encoding: None,
            };
        }
    };
    let Some(decoded) = decode_text_bytes(&buf, encoding_override) else {
        return ReadResult {
            text: None,
            reason: Some("binary".into()),
            size,
            mtime,
            bom: None,
            eol: None,
            encoding: None,
        };
    };
    ReadResult {
        text: Some(decoded.text),
        reason: None,
        size,
        mtime,
        bom: Some(decoded.bom),
        eol: Some(decoded.eol.to_string()),
        encoding: Some(decoded.encoding.to_string()),
    }
}

/// Encodes `body` into a legacy `encoding_rs` codepage without emitting HTML entities (`&#...;`).
/// When `upgrade_utf8_on_unmappable` is true (auto-detected implicit save) and an unmappable
/// scalar value is encountered, falls back cleanly to UTF-8; on explicit "Save with Encoding",
/// substitutes `?` for unmappable characters just like VS Code / iconv.
fn encode_legacy_clean(
    enc: &'static encoding_rs::Encoding,
    body: &str,
    upgrade_utf8_on_unmappable: bool,
) -> Vec<u8> {
    let mut encoder = enc.new_encoder();
    let mut out = Vec::with_capacity(body.len());
    let mut chunk = [0u8; 2048];
    let mut src = body;
    loop {
        let (res, read, written) = encoder.encode_from_utf8_without_replacement(src, &mut chunk, true);
        out.extend_from_slice(&chunk[..written]);
        src = &src[read..];
        match res {
            encoding_rs::EncoderResult::InputEmpty => break,
            encoding_rs::EncoderResult::OutputFull => continue,
            encoding_rs::EncoderResult::Unmappable(_) => {
                if upgrade_utf8_on_unmappable {
                    return body.as_bytes().to_vec();
                }
                out.push(b'?');
            }
        }
    }
    out
}

fn encode_iso_8859_1(body: &str, upgrade_utf8_on_unmappable: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len());
    for c in body.chars() {
        let cp = c as u32;
        if cp <= 0xFF {
            out.push(cp as u8);
        } else if upgrade_utf8_on_unmappable {
            return body.as_bytes().to_vec();
        } else {
            out.push(b'?');
        }
    }
    out
}

fn encode_with_bom_eol_encoding(
    text: &str,
    bom: Option<bool>,
    eol: Option<&str>,
    encoding: Option<&str>,
    explicit_encoding: bool,
) -> Vec<u8> {
    let body = match eol {
        Some("\r\n") => normalize_newlines(text).replace('\n', "\r\n"),
        Some("\r") => normalize_newlines(text).replace('\n', "\r"),
        Some("\n") => normalize_newlines(text),
        _ => text.strip_prefix('\u{feff}').unwrap_or(text).to_string(),
    };
    let kind = encoding
        .and_then(parse_encoding_kind)
        .unwrap_or(EncodingKind::Utf8);

    match kind {
        EncodingKind::Utf8 => {
            let add_bom = bom == Some(true) && !body.starts_with('\u{feff}');
            let mut out = Vec::with_capacity(body.len() + if add_bom { 3 } else { 0 });
            if add_bom {
                out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            }
            out.extend_from_slice(body.as_bytes());
            out
        }
        EncodingKind::Utf8Bom => {
            let mut out = Vec::with_capacity(body.len() + 3);
            if !body.starts_with('\u{feff}') {
                out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            }
            out.extend_from_slice(body.as_bytes());
            out
        }
        EncodingKind::Utf16Le => {
            // `utf-16le` defaults to writing the FF FE BOM unless `bom: Some(false)` is explicitly given.
            let add_bom = bom != Some(false);
            let mut out = Vec::with_capacity(body.len() * 2 + if add_bom { 2 } else { 0 });
            if add_bom {
                out.extend_from_slice(&[0xFF, 0xFE]);
            }
            for u in body.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            out
        }
        EncodingKind::Utf16LeNoBom => {
            let mut out = Vec::with_capacity(body.len() * 2);
            for u in body.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            out
        }
        EncodingKind::Utf16Be => {
            let add_bom = bom != Some(false);
            let mut out = Vec::with_capacity(body.len() * 2 + if add_bom { 2 } else { 0 });
            if add_bom {
                out.extend_from_slice(&[0xFE, 0xFF]);
            }
            for u in body.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
            out
        }
        EncodingKind::Utf16BeNoBom => {
            let mut out = Vec::with_capacity(body.len() * 2);
            for u in body.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
            out
        }
        EncodingKind::Gb18030 => encode_legacy_clean(encoding_rs::GB18030, &body, false),
        EncodingKind::Gbk => encode_legacy_clean(encoding_rs::GBK, &body, !explicit_encoding),
        EncodingKind::Big5 => encode_legacy_clean(encoding_rs::BIG5, &body, !explicit_encoding),
        EncodingKind::ShiftJis => {
            encode_legacy_clean(encoding_rs::SHIFT_JIS, &body, !explicit_encoding)
        }
        EncodingKind::EucJp => encode_legacy_clean(encoding_rs::EUC_JP, &body, !explicit_encoding),
        EncodingKind::EucKr => encode_legacy_clean(encoding_rs::EUC_KR, &body, !explicit_encoding),
        EncodingKind::Windows1252 => {
            encode_legacy_clean(encoding_rs::WINDOWS_1252, &body, !explicit_encoding)
        }
        EncodingKind::Windows1251 => {
            encode_legacy_clean(encoding_rs::WINDOWS_1251, &body, !explicit_encoding)
        }
        EncodingKind::Iso88591 => encode_iso_8859_1(&body, !explicit_encoding),
        EncodingKind::Iso88592 => {
            encode_legacy_clean(encoding_rs::ISO_8859_2, &body, !explicit_encoding)
        }
    }
}

fn sniff_existing_file_encoding(target: &Path) -> Option<(&'static str, bool)> {
    use std::io::Read;
    let real = resolve_save_target(target);
    let meta = std::fs::metadata(&real).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_TEXT_ALLOW_LARGE {
        return None;
    }
    let mut f = std::fs::File::open(&real).ok()?;
    let mut buf = Vec::with_capacity(SNIFF_WINDOW.min(meta.len() as usize));
    (&mut f).take(SNIFF_WINDOW as u64).read_to_end(&mut buf).ok()?;
    let sniff = sniff_text_encoding(&buf, meta.len(), meta.len() > buf.len() as u64)?;
    Some((sniff.encoding, sniff.bom))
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

/// Atomic file write, optionally re-applying BOM, line endings (`\n`, `\r\n`, `\r`),
/// and text encoding. When `encoding` is `None` and the file already exists on disk in
/// a non-UTF-8 encoding (e.g. UTF-16 LE `.ini` or GB18030), preserves the on-disk encoding.
#[allow(dead_code)]
pub fn write(path: &str, text: &str, bom: Option<bool>, eol: Option<String>) -> Result<f64, String> {
    write_with_encoding(path, text, bom, eol, None)
}

pub fn write_with_encoding(
    path: &str,
    text: &str,
    bom: Option<bool>,
    eol: Option<String>,
    encoding: Option<String>,
) -> Result<f64, String> {
    let p = native(path);
    let explicit = encoding.as_deref().is_some_and(|e| !e.trim().is_empty());
    let (eff_encoding, eff_bom) = if explicit {
        (encoding, bom)
    } else if let Some((disk_enc, disk_bom)) = sniff_existing_file_encoding(&p) {
        if disk_enc != "utf-8" {
            (Some(disk_enc.to_string()), bom.or(Some(disk_bom)))
        } else {
            (None, bom)
        }
    } else {
        (None, bom)
    };
    let bytes = encode_with_bom_eol_encoding(
        text,
        eff_bom,
        eol.as_deref(),
        eff_encoding.as_deref(),
        explicit,
    );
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

/// Returns `true` if `raw` is empty, relative dot/dotdot, or a filesystem/drive/UNC root
/// that must never be permanently deleted.
fn is_protected_root_path(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let norm = normalize(trimmed);
    if norm.is_empty() || norm == "/" || norm == "." || norm == ".." {
        return true;
    }
    let nb = norm.as_bytes();
    // Windows drive root: `C:` or `C:/`
    if nb.len() == 2 && nb[0].is_ascii_alphabetic() && nb[1] == b':' {
        return true;
    }
    if nb.len() == 3 && nb[0].is_ascii_alphabetic() && nb[1] == b':' && nb[2] == b'/' {
        return true;
    }
    // UNC server or share root: `//server` or `//server/share` (including `//wsl.localhost/Ubuntu`)
    if let Some(rest) = norm.strip_prefix("//") {
        let segs = rest.split('/').filter(|s| !s.is_empty()).count();
        if segs <= 2 {
            return true;
        }
    }
    let p = native(&norm);
    p.file_name().is_none()
}

/// Returns `true` when `path` is a symlink or (on Windows) an NTFS directory junction /
/// symlink reparse point, without mistaking OneDrive cloud placeholders for junctions.
fn is_symlink_or_junction(path: &Path, meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
        use windows_sys::Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW};

        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
        const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;

        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            let wide: Vec<u16> = path
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let mut data: WIN32_FIND_DATAW = unsafe { std::mem::zeroed() };
            let handle = unsafe { FindFirstFileW(wide.as_ptr(), &mut data) };
            if handle == INVALID_HANDLE_VALUE {
                // Fail safe: never recurse into an uninspectable reparse point.
                return true;
            }
            unsafe {
                FindClose(handle);
            }
            return matches!(
                data.dwReserved0,
                IO_REPARSE_TAG_MOUNT_POINT | IO_REPARSE_TAG_SYMLINK
            );
        }
    }
    let _ = path;
    false
}

/// Clears the read-only attribute on a regular file or directory (never called on symlinks).
fn clear_readonly_if_needed(path: &Path, meta: &std::fs::Metadata) {
    if meta.permissions().readonly() {
        let mut perms = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        let _ = std::fs::set_permissions(path, perms);
    }
}

/// Removes ONLY a symlink or Windows directory junction without ever touching its target.
fn remove_link_only(path: &Path, meta: &std::fs::Metadata) -> Result<(), String> {
    #[cfg(windows)]
    {
        if meta.is_dir() {
            match std::fs::remove_dir(path) {
                Ok(()) => Ok(()),
                Err(_) => std::fs::remove_file(path).map_err(|e| e.to_string()),
            }
        } else {
            match std::fs::remove_file(path) {
                Ok(()) => Ok(()),
                Err(_) => std::fs::remove_dir(path).map_err(|e| e.to_string()),
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        std::fs::remove_file(path).map_err(|e| e.to_string())
    }
}

fn remove_dir_recursive_force(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(dir) {
        clear_readonly_if_needed(dir, &meta);
    }
    let rd = std::fs::read_dir(dir).map_err(|e| e.to_string())?;
    for entry in rd {
        let entry = entry.map_err(|e| e.to_string())?;
        let ep = entry.path();
        let em = std::fs::symlink_metadata(&ep).map_err(|e| e.to_string())?;
        if is_symlink_or_junction(&ep, &em) {
            remove_link_only(&ep, &em)?;
        } else if em.is_dir() {
            remove_dir_recursive_force(&ep)?;
        } else {
            clear_readonly_if_needed(&ep, &em);
            std::fs::remove_file(&ep).map_err(|e| e.to_string())?;
        }
    }
    std::fs::remove_dir(dir).map_err(|e| e.to_string())
}

/// Permanently deletes a file, directory, symlink, or Windows junction directly from disk
/// (bypassing the Recycle Bin / Trash).
///
/// Safety guarantees:
/// - Refuses empty paths and filesystem/drive/UNC roots.
/// - Unlinks symlinks and Windows directory junctions without recursing into their targets.
/// - Clears Windows/Unix read-only bits recursively on normal files/dirs (e.g. `.git` repos).
pub fn delete_permanent(path: &str) -> Result<(), String> {
    if is_protected_root_path(path) {
        return Err(format!("Refusing to permanently delete root or invalid path: {path}"));
    }
    let p = native(&normalize(path));
    let meta = std::fs::symlink_metadata(&p).map_err(|e| e.to_string())?;
    if is_symlink_or_junction(&p, &meta) {
        return remove_link_only(&p, &meta);
    }
    if meta.is_dir() {
        return remove_dir_recursive_force(&p);
    }
    clear_readonly_if_needed(&p, &meta);
    std::fs::remove_file(&p).map_err(|e| e.to_string())
}

/// Resolves a path (which may not exist yet) against the canonical form of its nearest
/// existing ancestor so self/descendant containment checks remain accurate across symlinks
/// and case-insensitive volumes.
fn canonicalize_loose(path: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(path) {
        return c;
    }
    let mut tail = Vec::new();
    let mut cur = path.to_path_buf();
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        if !cur.pop() {
            break;
        }
        if cur.exists() {
            if let Ok(mut base) = std::fs::canonicalize(&cur) {
                for seg in tail.into_iter().rev() {
                    base.push(seg);
                }
                return base;
            }
            break;
        }
    }
    path.to_path_buf()
}

fn is_strict_descendant(src_dir: &Path, candidate: &Path) -> bool {
    let src_norm = normalize_path(&canonicalize_loose(src_dir));
    let dst_norm = normalize_path(&canonicalize_loose(candidate));
    let prefix = if src_norm.ends_with('/') {
        src_norm
    } else {
        format!("{src_norm}/")
    };
    if cfg!(windows) {
        dst_norm.len() > prefix.len()
            && dst_norm
                .get(..prefix.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(&prefix))
    } else {
        dst_norm.starts_with(&prefix) && dst_norm.len() > prefix.len()
    }
}

fn is_same_resolved_path(a: &Path, b: &Path) -> bool {
    let na = normalize_path(&canonicalize_loose(a));
    let nb = normalize_path(&canonicalize_loose(b));
    if cfg!(windows) {
        na.eq_ignore_ascii_case(&nb)
    } else {
        na == nb
    }
}

/// Generates a non-colliding Explorer-style copy name (`name - Copy.ext`, `name - Copy (2).ext`,
/// or `folder - Copy`, `folder - Copy (2)` for directories).
fn unique_copy_destination(dst: &Path, is_dir: bool) -> PathBuf {
    if std::fs::symlink_metadata(dst).is_err() {
        return dst.to_path_buf();
    }
    let parent = dst.parent().unwrap_or_else(|| Path::new("."));
    let name = dst
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "item".to_string());
    let (stem, ext) = if is_dir {
        (name.as_str(), "")
    } else {
        split_stem_ext(&name)
    };
    let first = parent.join(format!("{stem} - Copy{ext}"));
    if std::fs::symlink_metadata(&first).is_err() {
        return first;
    }
    let mut n = 2u32;
    loop {
        let cand = parent.join(format!("{stem} - Copy ({n}){ext}"));
        if std::fs::symlink_metadata(&cand).is_err() {
            return cand;
        }
        n += 1;
    }
}

fn copy_symlink_entry(src: &Path, dst: &Path, src_meta: &std::fs::Metadata) -> Result<(), String> {
    let target = std::fs::read_link(src).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        let _ = src_meta;
        std::os::unix::fs::symlink(&target, dst).map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        let is_dir_link = src_meta.is_dir();
        let res = if is_dir_link {
            std::os::windows::fs::symlink_dir(&target, dst)
        } else {
            std::os::windows::fs::symlink_file(&target, dst)
        };
        match res {
            Ok(()) => Ok(()),
            // On Windows without Developer Mode / SeCreateSymbolicLinkPrivilege, gracefully
            // copy regular file symlink target contents instead of failing the whole copy.
            Err(e) if !is_dir_link && e.raw_os_error() == Some(1314) => {
                std::fs::copy(src, dst).map(|_| ()).map_err(|ce| ce.to_string())
            }
            Err(e) => Err(e.to_string()),
        }
    }
}

fn copy_dir_recursive(
    src: &Path,
    dst: &Path,
    visited: &mut std::collections::HashSet<PathBuf>,
) -> Result<(), String> {
    if let Ok(canon) = std::fs::canonicalize(src) {
        if !visited.insert(canon) {
            return Ok(());
        }
    }
    std::fs::create_dir(dst).map_err(|e| e.to_string())?;
    let rd = std::fs::read_dir(src).map_err(|e| e.to_string())?;
    for entry in rd {
        let entry = entry.map_err(|e| e.to_string())?;
        let ep = entry.path();
        let dp = dst.join(entry.file_name());
        let em = std::fs::symlink_metadata(&ep).map_err(|e| e.to_string())?;
        if is_symlink_or_junction(&ep, &em) {
            copy_symlink_entry(&ep, &dp, &em)?;
        } else if em.is_dir() {
            copy_dir_recursive(&ep, &dp, visited)?;
        } else {
            std::fs::copy(&ep, &dp).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Copies a file or directory recursively from `src` to `dst`.
///
/// When `auto_rename` is `true`, collisions at `dst` automatically generate
/// Explorer-style sibling names (`name - Copy.ext`, `name - Copy (2).ext`).
/// Always refuses copying a directory into itself or any of its descendants.
/// Returns the final normalized destination path.
pub fn copy_path_with_options(src: &str, dst: &str, auto_rename: bool) -> Result<String, String> {
    let norm_src = normalize(src.trim());
    let norm_dst = normalize(dst.trim());
    if norm_src.is_empty() || norm_dst.is_empty() {
        return Err("Source and destination paths must not be empty".into());
    }
    let src_p = native(&norm_src);
    let raw_dst = native(&norm_dst);
    let src_meta = std::fs::symlink_metadata(&src_p).map_err(|e| e.to_string())?;
    let src_is_link = is_symlink_or_junction(&src_p, &src_meta);
    let src_is_real_dir = !src_is_link && src_meta.is_dir();

    if src_is_real_dir && is_strict_descendant(&src_p, &raw_dst) {
        return Err("Cannot copy a folder into itself or one of its subfolders".into());
    }

    let final_dst = if std::fs::symlink_metadata(&raw_dst).is_ok() {
        if auto_rename {
            unique_copy_destination(&raw_dst, src_is_real_dir)
        } else {
            return Err(format!("Destination already exists: {norm_dst}"));
        }
    } else {
        raw_dst
    };

    if src_is_real_dir
        && (is_same_resolved_path(&src_p, &final_dst) || is_strict_descendant(&src_p, &final_dst))
    {
        return Err("Cannot copy a folder into itself or one of its subfolders".into());
    }

    let Some(parent) = final_dst.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return Err("Destination path has no parent directory".into());
    };
    if !parent.is_dir() {
        return Err(format!(
            "Destination parent directory does not exist: {}",
            normalize_path(parent)
        ));
    }

    if src_is_link {
        copy_symlink_entry(&src_p, &final_dst, &src_meta)?;
    } else if src_is_real_dir {
        let mut visited = std::collections::HashSet::new();
        if let Err(e) = copy_dir_recursive(&src_p, &final_dst, &mut visited) {
            let _ = remove_dir_recursive_force(&final_dst);
            return Err(e);
        }
    } else {
        std::fs::copy(&src_p, &final_dst).map_err(|e| e.to_string())?;
    }

    Ok(normalize_path(&final_dst))
}

/// Copies a file or directory recursively from `src` to `dst`, auto-generating
/// `"name - Copy.ext"` on collision and returning the final normalized destination path.
pub fn copy_path(src: &str, dst: &str) -> Result<String, String> {
    copy_path_with_options(src, dst, true)
}

fn is_cross_device_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::CrossesDevices {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_NOT_SAME_DEVICE = 17
        err.raw_os_error() == Some(17)
    }
    #[cfg(not(windows))]
    {
        // EXDEV = 18 on Linux/macOS
        err.raw_os_error() == Some(18)
    }
}

fn move_via_copy_then_delete(norm_from: &str, norm_to: &str) -> Result<(), String> {
    let copied = copy_path_with_options(norm_from, norm_to, false)?;
    delete_permanent(norm_from)
        .map_err(|e| format!("Copied to {copied} but failed to remove source: {e}"))
}

pub fn rename(from: &str, to: &str) -> Result<(), String> {
    let norm_from = normalize(from);
    let norm_to = normalize(to);
    if norm_from == norm_to {
        return Ok(());
    }
    let src = native(&norm_from);
    let dst = native(&norm_to);
    let src_meta = std::fs::symlink_metadata(&src).map_err(|e| e.to_string())?;
    let src_is_real_dir = !is_symlink_or_junction(&src, &src_meta) && src_meta.is_dir();
    if src_is_real_dir && is_strict_descendant(&src, &dst) {
        return Err("Cannot move a folder into itself or one of its subfolders".into());
    }
    let case_only =
        cfg!(any(windows, target_os = "macos")) && norm_from.eq_ignore_ascii_case(&norm_to);
    if !case_only && std::fs::symlink_metadata(&dst).is_ok() {
        return Err(format!("Destination already exists: {norm_to}"));
    }
    match std::fs::rename(&src, &dst) {
        Ok(()) => Ok(()),
        Err(e) if is_cross_device_error(&e) => move_via_copy_then_delete(&norm_from, &norm_to),
        Err(e) => Err(e.to_string()),
    }
}

pub fn trash(path: &str) -> Result<(), String> {
    trash::delete(native(path)).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RootBreadth {
    Normal,
    UserHome,
    OsRoot,
}

/// Classifies whether `root` is a broad OS / drive / profile root (e.g. `C:/`, `/`,
/// `C:/Users`, `C:/Windows`, or `%USERPROFILE%`) so directory walks and file watchers
/// never hang or overload the system when opened directly.
pub(crate) fn classify_root_breadth(root: &str) -> RootBreadth {
    let norm = normalize(root);
    let trimmed = norm.trim_end_matches('/');
    if trimmed.is_empty() {
        return RootBreadth::OsRoot;
    }
    // Windows drive root (`C:` / `C:/`)
    let tb = trimmed.as_bytes();
    if tb.len() == 2 && tb[0].is_ascii_alphabetic() && tb[1] == b':' {
        return RootBreadth::OsRoot;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "/users" | "/home" | "/var" | "/usr" | "/etc" | "/opt" | "/system" | "/library" | "/mnt"
    ) {
        return RootBreadth::OsRoot;
    }
    if tb.len() > 3 && tb[0].is_ascii_alphabetic() && tb[1] == b':' && tb[2] == b'/' {
        let after_drive = &lower[3..];
        if matches!(
            after_drive,
            "users"
                | "windows"
                | "program files"
                | "program files (x86)"
                | "programdata"
                | "perflogs"
        ) {
            return RootBreadth::OsRoot;
        }
    }
    if let Some(home) = dirs::home_dir() {
        let home_norm = normalize_path(&home);
        if eq_seg(trimmed, home_norm.trim_end_matches('/'), cfg!(windows)) {
            return RootBreadth::UserHome;
        }
    }
    RootBreadth::Normal
}

/// Bounded file enumeration under `root` (relative POSIX paths). Uses `git ls-files`
/// inside a Git repository, or a depth/count/time-bounded BFS walk that skips symlinks,
/// Windows reparse points, and noisy build/system directories.
pub(crate) fn find_bounded(
    root: &str,
    max_files: usize,
    max_depth: usize,
    budget: Duration,
) -> Vec<String> {
    let norm_root = normalize(root);
    let root_native = native(&norm_root);
    let breadth = classify_root_breadth(&norm_root);

    // Only invoke `git ls-files` when `root` itself is inside a git repo (never on `C:/` or `C:/Users`).
    if breadth != RootBreadth::OsRoot && root_native.join(".git").exists()
        || (breadth == RootBreadth::Normal && root_native.is_dir())
    {
        let mut cmd = std::process::Command::new(git_executable(None));
        cmd.args([
            "--no-optional-locks",
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ])
        .current_dir(&root_native);
        if let Ok(out) = crate::shell::quiet(&mut cmd).output() {
            if out.status.success() {
                return String::from_utf8_lossy(&out.stdout)
                    .split('\0')
                    .filter(|s| !s.is_empty())
                    .take(max_files)
                    .map(String::from)
                    .collect();
            }
        }
    }

    let (eff_cap, eff_depth, eff_budget) = match breadth {
        RootBreadth::OsRoot => (
            max_files.min(FIND_BROAD_CAP),
            max_depth.min(FIND_BROAD_MAX_DEPTH),
            budget.min(FIND_BROAD_BUDGET),
        ),
        RootBreadth::UserHome => (
            max_files.min(FIND_HOME_CAP),
            max_depth.min(FIND_HOME_MAX_DEPTH),
            budget.min(FIND_BROAD_BUDGET),
        ),
        RootBreadth::Normal => (max_files, max_depth, budget),
    };

    let deadline = Instant::now() + eff_budget;
    let mut out = Vec::new();
    let mut queue: VecDeque<(String, usize)> = VecDeque::from([(String::new(), 0usize)]);
    let mut steps = 0usize;

    while let Some((rel, depth)) = queue.pop_front() {
        if out.len() >= eff_cap {
            break;
        }
        steps += 1;
        if steps & 31 == 0 && Instant::now() >= deadline {
            break;
        }
        let dir = if rel.is_empty() {
            root_native.clone()
        } else {
            native(&join(&norm_root, &rel))
        };
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in rd.flatten() {
            if out.len() >= eff_cap {
                break;
            }
            let Ok(ft) = e.file_type() else { continue };
            // Never traverse symlinks or Windows NTFS junctions/reparse points.
            if ft.is_symlink() {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            let r = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            if ft.is_dir() {
                if depth < eff_depth
                    && !SKIP_DIRS.iter().any(|s| eq_seg(&name, s, cfg!(windows)))
                    && !is_reparse_point_path(&e.path())
                {
                    queue.push_back((r, depth + 1));
                }
            } else if ft.is_file() {
                out.push(r);
            }
        }
    }
    out
}

/// Every file under root, relative. Uses git's list in a repository, so ignores are honoured.
pub fn find(root: &str) -> Vec<String> {
    find_bounded(root, FIND_CAP, FIND_DEFAULT_MAX_DEPTH, FIND_DEFAULT_BUDGET)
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
        let watched_ok = {
            let mode = match classify_root_breadth(&base) {
                RootBreadth::OsRoot => RecursiveMode::NonRecursive,
                RootBreadth::UserHome | RootBreadth::Normal => RecursiveMode::Recursive,
            };
            raw_watcher.watch(&root_path, mode).is_ok()
        };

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

        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                label.to_string(),
                WatchEntry {
                    _watcher: watcher_arc,
                    stop_tx: tx,
                },
            );
    }

    pub fn unwatch(&self, label: &str) {
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
    }

    /// Watches a single file outside the workspace root by observing its parent
    /// directory non-recursively so atomic save-via-rename events are caught.
    pub fn watch_file(&self, app: &AppHandle, label: &str, path: &str) {
        let norm = normalize(path);
        let key = baseline_key(&norm);
        if self
            .file_watches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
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
            .unwrap_or_else(|e| e.into_inner())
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
        let mut guard = self.file_watches.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(files) = guard.get_mut(label) {
            files.remove(&key);
            if files.is_empty() {
                guard.remove(label);
            }
        }
    }

    pub fn unwatch_all(&self, label: &str) {
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
        self.file_watches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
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
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(key)
            .or_insert((norm, text));
    }

    pub fn get(&self, path: &str) -> Option<String> {
        let key = baseline_key(&normalize(path));
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .map(|(_, text)| text.clone())
    }

    /// Clears all captured baselines under `root` (or all baselines if `root` is empty).
    pub fn reset(&self, root: &str) {
        let mut guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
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
            let guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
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

    fn utf16_bytes(s: &str, little: bool, bom: bool) -> Vec<u8> {
        let mut out = Vec::new();
        if bom {
            out.extend_from_slice(if little { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
        }
        for u in s.encode_utf16() {
            out.extend_from_slice(&if little { u.to_le_bytes() } else { u.to_be_bytes() });
        }
        out
    }

    #[test]
    fn utf16_le_and_be_ini_round_trip_with_and_without_bom() {
        let dir = temp_dir("utf16-ini");
        let ini_body = "[.ShellClassInfo]\r\nLocalizedResourceName=@%SystemRoot%\\system32\\shell32.dll,-21787\r\nComment=中文配置\r\n";

        // 1. UTF-16 LE with BOM (standard Windows desktop.ini)
        let le_bom_path = dir.join("desktop.ini");
        std::fs::write(&le_bom_path, utf16_bytes(ini_body, true, true)).unwrap();
        let le_bom_str = normalize_path(&le_bom_path);
        let r1 = read(&le_bom_str);
        assert_eq!(r1.reason, None);
        assert_eq!(r1.encoding.as_deref(), Some("utf-16le"));
        assert_eq!(r1.bom, Some(true));
        assert_eq!(r1.eol.as_deref(), Some("\r\n"));
        assert_eq!(
            r1.text.as_deref(),
            Some("[.ShellClassInfo]\nLocalizedResourceName=@%SystemRoot%\\system32\\shell32.dll,-21787\nComment=中文配置\n")
        );

        // Saving even WITHOUT passing explicit encoding preserves UTF-16 LE + BOM + CRLF!
        write(&le_bom_str, "[.ShellClassInfo]\nComment=已更新\n", r1.bom, r1.eol.clone()).unwrap();
        let saved_le_bom = std::fs::read(&le_bom_path).unwrap();
        assert_eq!(saved_le_bom, utf16_bytes("[.ShellClassInfo]\r\nComment=已更新\r\n", true, true));

        // 2. UTF-16 LE WITHOUT BOM
        let le_nobom_path = dir.join("nobom_le.ini");
        std::fs::write(&le_nobom_path, utf16_bytes(ini_body, true, false)).unwrap();
        let le_nobom_str = normalize_path(&le_nobom_path);
        let r2 = read(&le_nobom_str);
        assert_eq!(r2.reason, None);
        assert_eq!(r2.encoding.as_deref(), Some("utf-16le"));
        assert_eq!(r2.bom, Some(false));
        assert!(r2.text.as_deref().unwrap().contains("Comment=中文配置"));
        write_with_encoding(
            &le_nobom_str,
            "[Section]\nKey=Value\n",
            r2.bom,
            r2.eol.clone(),
            r2.encoding.clone(),
        )
        .unwrap();
        assert_eq!(
            std::fs::read(&le_nobom_path).unwrap(),
            utf16_bytes("[Section]\r\nKey=Value\r\n", true, false)
        );

        // 3. UTF-16 BE with BOM
        let be_bom_path = dir.join("be_bom.ini");
        std::fs::write(&be_bom_path, utf16_bytes(ini_body, false, true)).unwrap();
        let be_bom_str = normalize_path(&be_bom_path);
        let r3 = read(&be_bom_str);
        assert_eq!(r3.reason, None);
        assert_eq!(r3.encoding.as_deref(), Some("utf-16be"));
        assert_eq!(r3.bom, Some(true));
        assert!(r3.text.as_deref().unwrap().contains("LocalizedResourceName"));

        // 4. UTF-16 BE WITHOUT BOM
        let be_nobom_path = dir.join("be_nobom.ini");
        std::fs::write(&be_nobom_path, utf16_bytes(ini_body, false, false)).unwrap();
        let be_nobom_str = normalize_path(&be_nobom_path);
        let r4 = read(&be_nobom_str);
        assert_eq!(r4.reason, None);
        assert_eq!(r4.encoding.as_deref(), Some("utf-16be"));
        assert_eq!(r4.bom, Some(false));
        assert!(r4.text.as_deref().unwrap().contains("Comment=中文配置"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn legacy_gb18030_shiftjis_and_win1252_text_and_binary_rejection() {
        let dir = temp_dir("legacy-enc");

        // GB18030 / CP936 Chinese .ini
        let gb_text = "[设置]\r\n标题=简体中文测试\r\n路径=C:\\测试\\文件\r\n";
        let (gb_bytes, _, _) = encoding_rs::GB18030.encode(gb_text);
        let gb_path = dir.join("gbk.ini");
        std::fs::write(&gb_path, &*gb_bytes).unwrap();
        let gb_str = normalize_path(&gb_path);
        let r_gb = read(&gb_str);
        assert_eq!(r_gb.reason, None);
        assert_eq!(r_gb.encoding.as_deref(), Some("gb18030"));
        assert!(r_gb.text.as_deref().unwrap().contains("简体中文测试"));
        // Saving preserves GB18030 automatically.
        write(&gb_str, "[设置]\n标题=更新成功\n", r_gb.bom, r_gb.eol.clone()).unwrap();
        let r_gb2 = read(&gb_str);
        assert_eq!(r_gb2.encoding.as_deref(), Some("gb18030"));
        assert!(r_gb2.text.as_deref().unwrap().contains("更新成功"));

        // Shift-JIS Japanese text
        let sjis_text = "こんにちは世界\nテスト設定=1\n";
        let (sjis_bytes, _, _) = encoding_rs::SHIFT_JIS.encode(sjis_text);
        let sjis_path = dir.join("jp.ini");
        std::fs::write(&sjis_path, &*sjis_bytes).unwrap();
        let r_sjis = read(&normalize_path(&sjis_path));
        assert_eq!(r_sjis.reason, None);
        assert_eq!(r_sjis.encoding.as_deref(), Some("shift-jis"));
        assert!(r_sjis.text.as_deref().unwrap().contains("こんにちは世界"));

        // Windows-1252 accented Western text
        let w1252_path = dir.join("europe.ini");
        std::fs::write(&w1252_path, b"[Info]\ncafe=caf\xe9 \xa9 2026\n").unwrap();
        let r_w1252 = read(&normalize_path(&w1252_path));
        assert_eq!(r_w1252.reason, None);
        assert_eq!(r_w1252.encoding.as_deref(), Some("windows-1252"));
        assert!(r_w1252.text.as_deref().unwrap().contains("café © 2026"));

        // Real binaries with NUL pairs or control bytes are still rejected as binary
        let bin_nul_pairs = dir.join("zeros.bin");
        std::fs::write(&bin_nul_pairs, b"\x00\x00\x01\x00\x02\x00\x00\x00").unwrap();
        assert_eq!(read(&normalize_path(&bin_nul_pairs)).reason.as_deref(), Some("binary"));

        let bin_ctrl = dir.join("ctrl.bin");
        std::fs::write(&bin_ctrl, [0x80, 0x01, 0x02, 0x03, 0x04, 0xFF, 0xFE, 0x07, 0x11, 0x12]).unwrap();
        assert_eq!(read(&normalize_path(&bin_ctrl)).reason.as_deref(), Some("binary"));

        // Explicit Reopen with Encoding ALWAYS decodes even if auto-detect treated bytes as binary!
        let forced = read_with_options(&normalize_path(&bin_ctrl), Some("iso-8859-1"), false);
        assert_eq!(forced.reason, None);
        assert!(forced.text.is_some());
        assert_eq!(forced.encoding.as_deref(), Some("iso-8859-1"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn vscode_encoding_reopen_and_save_conversions_across_all_16_encodings() {
        let dir = temp_dir("vscode-enc-all");
        let p = dir.join("convert.txt");
        let ps = normalize_path(&p);

        // 1. UTF-8 -> GB18030 -> UTF-16 LE (BOM) -> UTF-16 LE (no BOM) -> UTF-16 BE (BOM) -> UTF-16 BE (no BOM) -> UTF-8 (BOM) -> UTF-8
        let zh = "标题: Byndery 编码转换测试\n第二行: 简体中文 123\n";
        write_with_encoding(&ps, zh, None, Some("\n".into()), Some("utf-8".into())).unwrap();
        assert!(!std::fs::read(&p).unwrap().starts_with(&[0xEF, 0xBB, 0xBF]));

        // Save as GB18030 (and reopen with alias CP936 / GBK)
        write_with_encoding(&ps, zh, None, Some("\r\n".into()), Some("gb18030".into())).unwrap();
        let r_gb = read_with_options(&ps, Some("cp936"), false);
        assert_eq!(r_gb.text.as_deref(), Some(zh));
        assert_eq!(r_gb.encoding.as_deref(), Some("gbk"));
        assert_eq!(r_gb.eol.as_deref(), Some("\r\n"));

        // Save as UTF-16 LE (with BOM by default when bom is None)
        write_with_encoding(&ps, zh, None, Some("\n".into()), Some("utf-16le".into())).unwrap();
        let raw_u16le = std::fs::read(&p).unwrap();
        assert!(raw_u16le.starts_with(&[0xFF, 0xFE]));
        let r_u16le = read(&ps);
        assert_eq!(r_u16le.encoding.as_deref(), Some("utf-16le"));
        assert_eq!(r_u16le.bom, Some(true));
        assert_eq!(r_u16le.text.as_deref(), Some(zh));

        // Save as UTF-16 LE without BOM (overrides even stale bom: Some(true))
        write_with_encoding(&ps, zh, Some(true), Some("\n".into()), Some("utf-16le-nobom".into())).unwrap();
        let raw_u16le_nb = std::fs::read(&p).unwrap();
        assert!(!raw_u16le_nb.starts_with(&[0xFF, 0xFE]));
        let r_u16le_nb = read_with_options(&ps, Some("utf-16le-nobom"), false);
        assert_eq!(r_u16le_nb.text.as_deref(), Some(zh));
        assert_eq!(r_u16le_nb.bom, Some(false));

        // Save as UTF-16 BE (with BOM) and UTF-16 BE without BOM
        write_with_encoding(&ps, zh, None, Some("\n".into()), Some("utf-16be".into())).unwrap();
        assert!(std::fs::read(&p).unwrap().starts_with(&[0xFE, 0xFF]));
        assert_eq!(read(&ps).text.as_deref(), Some(zh));
        write_with_encoding(&ps, zh, Some(true), Some("\n".into()), Some("utf-16be-nobom".into())).unwrap();
        assert!(!std::fs::read(&p).unwrap().starts_with(&[0xFE, 0xFF]));
        assert_eq!(read_with_options(&ps, Some("utf-16be-nobom"), false).text.as_deref(), Some(zh));

        // Save as UTF-8 with BOM via `utf-8-bom` and alias `utf8bom`
        write_with_encoding(&ps, zh, Some(false), Some("\n".into()), Some("utf-8-bom".into())).unwrap();
        assert!(std::fs::read(&p).unwrap().starts_with(&[0xEF, 0xBB, 0xBF]));
        let r_u8b = read(&ps);
        assert_eq!(r_u8b.encoding.as_deref(), Some("utf-8"));
        assert_eq!(r_u8b.bom, Some(true));
        assert_eq!(r_u8b.text.as_deref(), Some(zh));

        // Save back to UTF-8 without BOM
        write_with_encoding(&ps, zh, Some(false), Some("\n".into()), Some("UTF8".into())).unwrap();
        assert!(!std::fs::read(&p).unwrap().starts_with(&[0xEF, 0xBB, 0xBF]));

        // 2. Round-trips across GBK, Big5, Shift-JIS, EUC-JP, EUC-KR, Windows-1252, Windows-1251, ISO-8859-1, ISO-8859-2
        let cases: &[(&str, &str, &str)] = &[
            ("gbk", "gb2312", "简体中文 GBK 编码测试\n"),
            ("big5", "cp950", "繁體中文 Big5 編碼測試\n"),
            ("shift-jis", "sjis", "日本語シフトJISテスト\n"),
            ("euc-jp", "eucjp", "日本語EUC-JPテスト\n"),
            ("euc-kr", "cp949", "한국어 EUC-KR 인코딩 테스트\n"),
            ("windows-1252", "cp1252", "Café €10 — naïve résumé\n"),
            ("windows-1251", "cp1251", "Привет, мир! Кириллица\n"),
            ("iso-8859-1", "latin1", "Café © 2026 ñ ü ß\n"),
            ("iso-8859-2", "latin2", "Zażółć gęślą jaźń ČŘŠ\n"),
        ];
        for &(save_enc, read_alias, sample) in cases {
            let f = dir.join(format!("{save_enc}.txt"));
            let fs_path = normalize_path(&f);
            write_with_encoding(&fs_path, sample, None, Some("\n".into()), Some(save_enc.into())).unwrap();
            let reopened = read_with_options(&fs_path, Some(read_alias), false);
            assert_eq!(reopened.reason, None, "failed reopen for {save_enc}/{read_alias}");
            assert_eq!(
                reopened.encoding.as_deref(),
                Some(save_enc),
                "wrong canonical encoding for alias {read_alias}"
            );
            assert_eq!(
                reopened.text.as_deref(),
                Some(sample),
                "round-trip text mismatch for {save_enc}"
            );
        }

        // Explicit legacy save replaces unmappable chars with `?` (never HTML entities `&#...;`).
        let lossy_path = normalize_path(&dir.join("lossy.txt"));
        write_with_encoding(&lossy_path, "Hello 中文", None, Some("\n".into()), Some("windows-1252".into())).unwrap();
        let lossy_bytes = std::fs::read(dir.join("lossy.txt")).unwrap();
        assert_eq!(lossy_bytes, b"Hello ??");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn root_breadth_guard_and_bounded_find() {
        assert_eq!(classify_root_breadth("C:/"), RootBreadth::OsRoot);
        assert_eq!(classify_root_breadth("C:/Users"), RootBreadth::OsRoot);
        assert_eq!(classify_root_breadth("C:/Windows"), RootBreadth::OsRoot);
        assert_eq!(classify_root_breadth("/"), RootBreadth::OsRoot);
        assert_eq!(classify_root_breadth("/Users"), RootBreadth::OsRoot);

        let dir = temp_dir("bounded-find");
        std::fs::create_dir_all(dir.join("a/b/c/d/e")).unwrap();
        std::fs::create_dir_all(dir.join("AppData/Local")).unwrap();
        std::fs::write(dir.join("root.txt"), "ok").unwrap();
        std::fs::write(dir.join("a/b/shallow.txt"), "ok").unwrap();
        std::fs::write(dir.join("a/b/c/d/e/deep.txt"), "ok").unwrap();
        std::fs::write(dir.join("AppData/Local/skip.txt"), "skip").unwrap();

        let limited = find_bounded(&normalize_path(&dir), 100, 2, Duration::from_secs(2));
        assert!(limited.iter().any(|p| p == "root.txt"));
        assert!(limited.iter().any(|p| p == "a/b/shallow.txt"));
        assert!(!limited.iter().any(|p| p.contains("deep.txt")));
        assert!(!limited.iter().any(|p| p.contains("AppData")));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn delete_permanent_refuses_roots_clears_readonly_and_preserves_symlink_targets() {
        // 1. Refuse empty paths and filesystem/drive/UNC roots
        for bad in [
            "",
            "   ",
            ".",
            "..",
            "/",
            "\\",
            "C:",
            "C:/",
            "C:\\",
            r"\\?\C:\",
            "//server",
            "//server/share",
            "//server/share/",
            r"\\server\share",
            "//wsl.localhost/Ubuntu",
            "//wsl$/Debian",
        ] {
            assert!(
                delete_permanent(bad).is_err(),
                "delete_permanent should refuse root/invalid path {bad:?}"
            );
        }

        let dir = temp_dir("delete-perm");

        // 2. Delete regular file (including read-only file)
        let ro_file = dir.join("readonly.txt");
        std::fs::write(&ro_file, "locked").unwrap();
        let mut perms = std::fs::metadata(&ro_file).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&ro_file, perms).unwrap();
        delete_permanent(&normalize_path(&ro_file)).unwrap();
        assert!(!ro_file.exists());

        // 3. Delete nested directory containing read-only files (like .git/objects)
        let repo = dir.join("nested_repo");
        let obj_dir = repo.join(".git").join("objects").join("ab");
        std::fs::create_dir_all(&obj_dir).unwrap();
        let obj_file = obj_dir.join("123456");
        std::fs::write(&obj_file, "git-blob").unwrap();
        let mut obj_perms = std::fs::metadata(&obj_file).unwrap().permissions();
        obj_perms.set_readonly(true);
        std::fs::set_permissions(&obj_file, obj_perms).unwrap();
        delete_permanent(&normalize_path(&repo)).unwrap();
        assert!(!repo.exists());

        // 4. Symlink / Windows junction deletion must NEVER touch the target!
        let precious_dir = dir.join("precious_target");
        std::fs::create_dir_all(&precious_dir).unwrap();
        let precious_file = precious_dir.join("keep.txt");
        std::fs::write(&precious_file, "do-not-delete").unwrap();

        #[cfg(unix)]
        {
            let link = dir.join("dir_link");
            std::os::unix::fs::symlink(&precious_dir, &link).unwrap();
            delete_permanent(&normalize_path(&link)).unwrap();
            assert!(std::fs::symlink_metadata(&link).is_err());
            assert!(precious_file.exists());
            assert_eq!(std::fs::read_to_string(&precious_file).unwrap(), "do-not-delete");

            // Symlink nested inside a deleted parent folder must also leave target intact.
            let wrapper = dir.join("wrapper");
            std::fs::create_dir_all(&wrapper).unwrap();
            let nested_link = wrapper.join("inner_link");
            std::os::unix::fs::symlink(&precious_dir, &nested_link).unwrap();
            delete_permanent(&normalize_path(&wrapper)).unwrap();
            assert!(!wrapper.exists());
            assert!(precious_file.exists());
        }

        #[cfg(windows)]
        {
            // Create an NTFS directory junction via `cmd /C mklink /J` (works without admin!).
            let junction = dir.join("dir_junction");
            let status = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &junction.to_string_lossy(),
                    &precious_dir.to_string_lossy(),
                ])
                .output();
            if status.is_ok_and(|o| o.status.success()) {
                delete_permanent(&normalize_path(&junction)).unwrap();
                assert!(std::fs::symlink_metadata(&junction).is_err());
                assert!(precious_file.exists());
                assert_eq!(std::fs::read_to_string(&precious_file).unwrap(), "do-not-delete");

                // Nested junction inside a deleted parent directory must also preserve target!
                let wrapper = dir.join("wrapper_win");
                std::fs::create_dir_all(&wrapper).unwrap();
                let nested_j = wrapper.join("inner_junction");
                let st2 = std::process::Command::new("cmd")
                    .args([
                        "/C",
                        "mklink",
                        "/J",
                        &nested_j.to_string_lossy(),
                        &precious_dir.to_string_lossy(),
                    ])
                    .output();
                if st2.is_ok_and(|o| o.status.success()) {
                    delete_permanent(&normalize_path(&wrapper)).unwrap();
                    assert!(!wrapper.exists());
                    assert!(precious_file.exists());
                    assert_eq!(std::fs::read_to_string(&precious_file).unwrap(), "do-not-delete");
                }
            }
        }

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn copy_path_and_cross_device_move_handle_files_dirs_collisions_and_self_descendants() {
        let dir = temp_dir("copy-move");

        // 1. Copy single file + Explorer-style auto-rename on collision
        let src_file = dir.join("notes.md");
        std::fs::write(&src_file, "# Notes\n").unwrap();
        let src_str = normalize_path(&src_file);

        let dest_dir = dir.join("dest");
        std::fs::create_dir_all(&dest_dir).unwrap();
        let dst1 = normalize_path(&dest_dir.join("notes.md"));
        let res1 = copy_path(&src_str, &dst1).unwrap();
        assert_eq!(res1, dst1);
        assert_eq!(std::fs::read_to_string(dest_dir.join("notes.md")).unwrap(), "# Notes\n");

        // Colliding copy with auto_rename=true creates "notes - Copy.md" then "notes - Copy (2).md"
        let res2 = copy_path(&src_str, &dst1).unwrap();
        assert_eq!(res2, normalize_path(&dest_dir.join("notes - Copy.md")));
        let res3 = copy_path(&src_str, &dst1).unwrap();
        assert_eq!(res3, normalize_path(&dest_dir.join("notes - Copy (2).md")));

        // Colliding copy with auto_rename=false fails cleanly
        assert!(copy_path_with_options(&src_str, &dst1, false).is_err());

        // 2. Recursive directory copy + duplicate in same parent + self/descendant refusal
        let folder = dir.join("pkg");
        std::fs::create_dir_all(folder.join("src").join("sub")).unwrap();
        std::fs::write(folder.join("Cargo.toml"), "[package]\n").unwrap();
        std::fs::write(folder.join("src").join("sub").join("mod.rs"), "pub fn ok() {}\n").unwrap();
        let folder_str = normalize_path(&folder);

        // Copying folder into its own descendant MUST fail (both auto_rename true & false)
        let inside_dst = normalize_path(&folder.join("src").join("pkg"));
        assert!(copy_path(&folder_str, &inside_dst).is_err());
        assert!(copy_path_with_options(&folder_str, &inside_dst, false).is_err());

        // Moving folder into its own descendant MUST fail
        assert!(rename(&folder_str, &inside_dst).is_err());

        // Duplicating folder onto itself with auto_rename=true creates "pkg - Copy" sibling cleanly!
        let dup = copy_path(&folder_str, &folder_str).unwrap();
        assert_eq!(dup, normalize_path(&dir.join("pkg - Copy")));
        assert_eq!(
            std::fs::read_to_string(dir.join("pkg - Copy").join("src").join("sub").join("mod.rs"))
                .unwrap(),
            "pub fn ok() {}\n"
        );

        // 3. Cross-folder rename + cross-device fallback (move_via_copy_then_delete)
        let moved_file = dir.join("dest").join("moved-notes.md");
        rename(&src_str, &normalize_path(&moved_file)).unwrap();
        assert!(!src_file.exists());
        assert_eq!(std::fs::read_to_string(&moved_file).unwrap(), "# Notes\n");

        // Test cross-device error detection helper
        assert!(is_cross_device_error(&std::io::Error::from(
            std::io::ErrorKind::CrossesDevices
        )));
        #[cfg(windows)]
        assert!(is_cross_device_error(&std::io::Error::from_raw_os_error(17)));
        #[cfg(not(windows))]
        assert!(is_cross_device_error(&std::io::Error::from_raw_os_error(18)));

        // Test move_via_copy_then_delete directly on a nested directory with a read-only file
        let xdev_src = dir.join("xdev_src");
        std::fs::create_dir_all(xdev_src.join("inner")).unwrap();
        let xdev_ro = xdev_src.join("inner").join("ro.txt");
        std::fs::write(&xdev_ro, "across-drives").unwrap();
        let mut p = std::fs::metadata(&xdev_ro).unwrap().permissions();
        p.set_readonly(true);
        std::fs::set_permissions(&xdev_ro, p).unwrap();

        let xdev_dst = dir.join("dest").join("xdev_dst");
        move_via_copy_then_delete(&normalize_path(&xdev_src), &normalize_path(&xdev_dst)).unwrap();
        assert!(!xdev_src.exists());
        assert_eq!(
            std::fs::read_to_string(xdev_dst.join("inner").join("ro.txt")).unwrap(),
            "across-drives"
        );

        let _ = remove_dir_recursive_force(&dir);
    }
}
