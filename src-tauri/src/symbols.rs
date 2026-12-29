//! Fast cross-file workspace symbol indexer, multi-language import resolver,
//! and atomic workspace text search & replace engine.
//!
//! Line and column coordinates match the renderer editor convention (`1`-based
//! line numbers and `1`-based UTF-16 character offsets).

use crate::files::{self, mtime_ms};
use crate::paths::{native, normalize, normalize_path};
use regex::{NoExpand, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const MAX_SYMBOL_FILE_BYTES: u64 = 1_536 * 1024; // 1.5 MiB
const MAX_EXTERNAL_FILE_BYTES: u64 = 512 * 1024; // 512 KiB per library file
const MAX_CACHE_ENTRIES: usize = 6_000;
const EVICT_BATCH_SIZE: usize = 1_000;
const MAX_DOC_CHARS: usize = 600;
const MAX_EXTERNAL_DOC_CHARS: usize = 4_000;
const MAX_EXTERNAL_MEMBERS: usize = 40;
const MAX_LINE_PREVIEW_CHARS: usize = 1_000;
const RUNTIME_ENV_TTL: Duration = Duration::from_secs(60);

// ---------------------------------------------------------------------------
// UTF-8 Char-Boundary Safety Helpers
// ---------------------------------------------------------------------------

#[inline]
fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

#[inline]
fn ceil_char_boundary(s: &str, mut idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

#[inline]
fn next_char_boundary(s: &str, idx: usize) -> usize {
    let start = floor_char_boundary(s, idx);
    match s[start..].chars().next() {
        Some(ch) => start + ch.len_utf8(),
        None => s.len(),
    }
}

// ---------------------------------------------------------------------------
// Public Serde Schema (1:1 camelCase mirror of src/shared/api.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSymbolMatch {
    pub name: String,
    pub kind: String,
    pub path: String,
    pub rel_path: String,
    pub line: usize,
    pub col: usize,
    pub end_col: usize,
    pub signature: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc: Option<String>,
    pub exported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReferenceMatch {
    pub path: String,
    pub rel_path: String,
    pub line: usize,
    pub col: usize,
    pub end_col: usize,
    pub line_text: String,
    pub is_definition: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchMatch {
    pub line: usize,
    pub col: usize,
    pub end_col: usize,
    pub line_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchFileResult {
    pub path: String,
    pub rel_path: String,
    pub matches: Vec<WorkspaceSearchMatch>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchOpts {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regex: bool,
    pub include_glob: Option<String>,
    pub exclude_glob: Option<String>,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchResponse {
    pub files: Vec<WorkspaceSearchFileResult>,
    pub total_matches: usize,
    pub total_files: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReplaceResult {
    pub files_changed: usize,
    pub replacements: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSymbolMember {
    pub name: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSymbolDoc {
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub language: String,
    pub source_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc: Option<String>,
    #[serde(default)]
    pub members: Vec<ExternalSymbolMember>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docs_url: Option<String>,
}

// ---------------------------------------------------------------------------
// Thread-Safe Per-File Symbol Cache
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct ExtractedSymbol {
    name: String,
    kind: String,
    line: usize,
    col: usize,
    end_col: usize,
    signature: String,
    doc: Option<String>,
    exported: bool,
}

struct CachedFileEntry {
    mtime_bits: u64,
    size: u64,
    last_tick: u64,
    symbols: Arc<Vec<ExtractedSymbol>>,
}

#[derive(Default)]
struct WorkspaceSymbolCache {
    tick: u64,
    entries: HashMap<String, CachedFileEntry>,
}

static SYMBOL_CACHE: OnceLock<Mutex<WorkspaceSymbolCache>> = OnceLock::new();

fn symbol_cache() -> &'static Mutex<WorkspaceSymbolCache> {
    SYMBOL_CACHE.get_or_init(|| Mutex::new(WorkspaceSymbolCache::default()))
}

fn cache_key_for_path(native_path: &Path) -> String {
    let canon = std::fs::canonicalize(native_path).unwrap_or_else(|_| native_path.to_path_buf());
    let norm = normalize_path(&canon);
    if cfg!(windows) {
        norm.to_ascii_lowercase()
    } else {
        norm
    }
}

fn path_cmp_key(norm_path: &str) -> String {
    if cfg!(windows) {
        norm_path.to_ascii_lowercase()
    } else {
        norm_path.to_string()
    }
}

fn join_norm(root_norm: &str, rel: &str) -> String {
    let clean_rel = rel.replace('\\', "/");
    let trimmed = clean_rel.trim_start_matches('/');
    if root_norm.ends_with('/') {
        format!("{root_norm}{trimmed}")
    } else {
        format!("{root_norm}/{trimmed}")
    }
}

fn parent_dir_norm(path_norm: &str) -> &str {
    match path_norm.rfind('/') {
        Some(idx) if idx > 0 => &path_norm[..idx],
        _ => "",
    }
}

fn is_binary_ext(ext: &str) -> bool {
    matches!(
        ext,
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "avif"
            | "mp3"
            | "wav"
            | "ogg"
            | "flac"
            | "m4a"
            | "aac"
            | "opus"
            | "mp4"
            | "webm"
            | "mov"
            | "mkv"
            | "avi"
            | "pdf"
            | "zip"
            | "tar"
            | "gz"
            | "tgz"
            | "zst"
            | "tzst"
            | "7z"
            | "rar"
            | "jar"
            | "whl"
            | "vsix"
            | "wasm"
            | "exe"
            | "dll"
            | "so"
            | "dylib"
            | "bin"
            | "o"
            | "a"
            | "obj"
            | "lib"
            | "pdb"
            | "pyc"
            | "class"
            | "db"
            | "sqlite"
            | "sqlite3"
            | "docx"
            | "docm"
            | "dotx"
            | "dotm"
            | "doc"
            | "xlsx"
            | "xlsm"
            | "xlsb"
            | "xls"
            | "pptx"
            | "pptm"
            | "ppsx"
            | "potx"
            | "ppt"
            | "odt"
            | "ods"
            | "odp"
            | "ttf"
            | "otf"
            | "ttc"
            | "otc"
            | "woff"
            | "woff2"
            | "eot"
            | "pfx"
    )
}

fn ext_lower(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .and_then(|name| name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()))
        .unwrap_or_default()
}

fn read_small_text_file(native_path: &Path) -> Option<(u64, u64, String)> {
    let meta = std::fs::metadata(native_path).ok()?;
    if !meta.is_file() || meta.len() > MAX_SYMBOL_FILE_BYTES {
        return None;
    }
    let size = meta.len();
    let mtime_bits = mtime_ms(&meta).to_bits();
    let buf = std::fs::read(native_path).ok()?;
    let decoded = files::decode_text_bytes(&buf, None)?;
    Some((mtime_bits, size, decoded.text))
}

fn get_or_extract_file_symbols(full_norm: &str, ext: &str) -> Option<Arc<Vec<ExtractedSymbol>>> {
    if is_binary_ext(ext) {
        return None;
    }
    let np = native(full_norm);
    let meta = std::fs::metadata(&np).ok()?;
    if !meta.is_file() || meta.len() > MAX_SYMBOL_FILE_BYTES {
        return None;
    }
    let size = meta.len();
    let mtime_bits = mtime_ms(&meta).to_bits();
    let key = cache_key_for_path(&np);

    {
        let mut cache = symbol_cache().lock().unwrap_or_else(|e| e.into_inner());
        cache.tick = cache.tick.wrapping_add(1);
        let tick = cache.tick;
        if let Some(entry) = cache.entries.get_mut(&key) {
            if entry.mtime_bits == mtime_bits && entry.size == size {
                entry.last_tick = tick;
                return Some(entry.symbols.clone());
            }
        }
    }

    let (_, _, text) = read_small_text_file(&np)?;
    let extracted = Arc::new(extract_symbols_from_text(&text, ext));

    {
        let mut cache = symbol_cache().lock().unwrap_or_else(|e| e.into_inner());
        if cache.entries.len() >= MAX_CACHE_ENTRIES && !cache.entries.contains_key(&key) {
            let mut ticks: Vec<(u64, String)> = cache
                .entries
                .iter()
                .map(|(k, v)| (v.last_tick, k.clone()))
                .collect();
            ticks.sort_unstable_by_key(|(t, _)| *t);
            for (_, k) in ticks.into_iter().take(EVICT_BATCH_SIZE) {
                cache.entries.remove(&k);
            }
        }
        cache.tick = cache.tick.wrapping_add(1);
        let tick = cache.tick;
        cache.entries.insert(
            key,
            CachedFileEntry {
                mtime_bits,
                size,
                last_tick: tick,
                symbols: extracted.clone(),
            },
        );
    }

    Some(extracted)
}

// ---------------------------------------------------------------------------
// UTF-16 Column & Doc Comment Helpers
// ---------------------------------------------------------------------------

fn utf16_cols(line: &str, byte_start: usize, byte_end: usize) -> (usize, usize) {
    let start = floor_char_boundary(line, byte_start);
    let end = floor_char_boundary(line, byte_end).max(start);
    let col = line[..start].encode_utf16().count() + 1;
    let span = line[start..end].encode_utf16().count();
    (col, col + span)
}

fn clip_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        s.chars().take(max_chars).collect()
    }
}

fn clean_signature(line: &str) -> String {
    let trimmed = line.trim();
    let without_brace = trimmed
        .strip_suffix('{')
        .map(str::trim_end)
        .unwrap_or(trimmed);
    clip_chars(without_brace, 240)
}

fn extract_preceding_doc(lines: &[&str], def_idx: usize, ext: &str) -> Option<String> {
    let mut out_lines: Vec<String> = Vec::new();
    let mut i = def_idx;

    // Step over contiguous attributes/decorators right above a declaration (`#[...]`, `@...`).
    while i > 0 {
        let prev = lines[i - 1].trim();
        if prev.starts_with("#[") || (prev.starts_with('@') && !prev.starts_with("@param")) {
            i -= 1;
        } else {
            break;
        }
    }

    if i > 0 {
        let prev_trim = lines[i - 1].trim();
        // 1. Block JSDoc / C block comment `/** ... */` or `/* ... */`
        if prev_trim.ends_with("*/") {
            let mut j = i - 1;
            let mut block = Vec::new();
            loop {
                let raw = lines[j].trim();
                block.push(raw);
                if raw.starts_with("/*") {
                    break;
                }
                if j == 0 {
                    block.clear();
                    break;
                }
                j -= 1;
            }
            if !block.is_empty() {
                block.reverse();
                for bl in block {
                    let s = bl
                        .trim_start_matches("/**")
                        .trim_start_matches("/*")
                        .trim_end_matches("*/")
                        .trim();
                    let s = s.strip_prefix('*').map(str::trim).unwrap_or(s);
                    if !s.is_empty() {
                        out_lines.push(s.to_string());
                    }
                }
            }
        } else {
            // 2. Line doc comments (`///`, `//!`, `//`, `#`)
            let mut j = i;
            while j > 0 {
                let raw = lines[j - 1].trim();
                if let Some(rest) = raw
                    .strip_prefix("///")
                    .or_else(|| raw.strip_prefix("//!"))
                    .or_else(|| raw.strip_prefix("//"))
                {
                    out_lines.push(rest.trim().to_string());
                    j -= 1;
                } else if raw.starts_with('#')
                    && !raw.starts_with("#!")
                    && !raw.starts_with("#[")
                    && !matches!(ext, "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "cs")
                {
                    out_lines.push(raw.trim_start_matches('#').trim().to_string());
                    j -= 1;
                } else {
                    break;
                }
            }
            out_lines.reverse();
        }
    }

    // 3. Python docstring immediately inside `def` / `class` body
    if out_lines.is_empty() && matches!(ext, "py" | "pyi") {
        let mut k = def_idx + 1;
        while k < lines.len() && lines[k].trim().is_empty() {
            k += 1;
        }
        if let Some(first_body) = lines.get(k).map(|l| l.trim()) {
            for delim in ["\"\"\"", "'''"] {
                if let Some(after_open) = first_body.strip_prefix(delim) {
                    if let Some(end_pos) = after_open.find(delim) {
                        let single = after_open[..end_pos].trim();
                        if !single.is_empty() {
                            out_lines.push(single.to_string());
                        }
                    } else {
                        if !after_open.trim().is_empty() {
                            out_lines.push(after_open.trim().to_string());
                        }
                        let mut m = k + 1;
                        while m < lines.len() && out_lines.len() < 20 {
                            let body_line = lines[m].trim();
                            if let Some(end_pos) = body_line.find(delim) {
                                let before = body_line[..end_pos].trim();
                                if !before.is_empty() {
                                    out_lines.push(before.to_string());
                                }
                                break;
                            }
                            out_lines.push(body_line.to_string());
                            m += 1;
                        }
                    }
                    break;
                }
            }
        }
    }

    let joined = out_lines.join("\n").trim().to_string();
    if joined.is_empty() {
        None
    } else {
        Some(clip_chars(&joined, MAX_DOC_CHARS))
    }
}

// ---------------------------------------------------------------------------
// Multi-Language Definition Extractors
// ---------------------------------------------------------------------------

fn is_ident_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || c == '$'
}

fn is_ident_continue(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

fn parse_ident_prefix(s: &str) -> Option<&str> {
    let mut chars = s.char_indices();
    let (_, first) = chars.next()?;
    if !is_ident_start(first) {
        return None;
    }
    for (idx, ch) in chars {
        if !is_ident_continue(ch) {
            return Some(&s[..idx]);
        }
    }
    Some(s)
}

fn find_ident_span_in_line(line: &str, ident: &str, min_byte_offset: usize) -> Option<(usize, usize)> {
    if ident.is_empty() {
        return None;
    }
    let mut offset = ceil_char_boundary(line, min_byte_offset);
    while offset < line.len() {
        let Some(rel) = line[offset..].find(ident) else {
            break;
        };
        let start = offset + rel;
        let end = start + ident.len();
        let prev_ok = line[..start]
            .chars()
            .next_back()
            .is_none_or(|c| !is_ident_continue(c));
        let next_ok = line[end..]
            .chars()
            .next()
            .is_none_or(|c| !is_ident_continue(c));
        if prev_ok && next_ok {
            return Some((start, end));
        }
        offset = next_char_boundary(line, start);
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn push_sym(
    out: &mut Vec<ExtractedSymbol>,
    lines: &[&str],
    line_idx: usize,
    ext: &str,
    name: &str,
    kind: &str,
    exported: bool,
    min_offset: usize,
) {
    let line = lines[line_idx];
    let (byte_start, byte_end) = find_ident_span_in_line(line, name, min_offset)
        .or_else(|| line.find(name).map(|s| (s, s + name.len())))
        .unwrap_or((0, 0));
    let (col, end_col) = utf16_cols(line, byte_start, byte_end);
    out.push(ExtractedSymbol {
        name: name.to_string(),
        kind: kind.to_string(),
        line: line_idx + 1,
        col,
        end_col,
        signature: clean_signature(line),
        doc: extract_preceding_doc(lines, line_idx, ext),
        exported,
    });
}

fn strip_leading_kw<'a>(s: &'a str, kw: &str) -> Option<&'a str> {
    let rest = s.strip_prefix(kw)?;
    let first = rest.chars().next()?;
    if first.is_whitespace() {
        Some(rest.trim_start())
    } else {
        None
    }
}

fn extract_ts_js_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    const CONTROL_KWS: &[&str] = &[
        "if", "for", "while", "switch", "catch", "return", "throw", "new", "typeof", "delete",
        "await", "yield", "super", "import", "export", "else", "do", "try", "finally",
    ];
    let mut out = Vec::new();
    let mut in_block_comment = false;

    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if in_block_comment {
            if let Some(end) = trimmed.find("*/") {
                in_block_comment = false;
                let after = trimmed[end + 2..].trim();
                if after.is_empty() {
                    continue;
                }
            } else {
                continue;
            }
        }
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        if trimmed.starts_with("/*") && !trimmed.contains("*/") {
            in_block_comment = true;
            continue;
        }

        let indent = raw_line.len() - raw_line.trim_start().len();
        let mut cur = trimmed;
        let mut exported = false;

        if let Some(r) = strip_leading_kw(cur, "export") {
            exported = true;
            cur = r;
        }
        if let Some(r) = strip_leading_kw(cur, "default") {
            cur = r;
        }
        if let Some(r) = strip_leading_kw(cur, "declare") {
            cur = r;
        }
        if let Some(r) = strip_leading_kw(cur, "abstract") {
            cur = r;
        }
        if let Some(r) = strip_leading_kw(cur, "async") {
            cur = r;
        }

        if let Some(r) = cur.strip_prefix("function*").map(str::trim_start).or_else(|| strip_leading_kw(cur, "function")) {
            if let Some(name) = parse_ident_prefix(r) {
                push_sym(&mut out, lines, idx, ext, name, "function", exported, indent);
            }
            continue;
        }
        if let Some(r) = strip_leading_kw(cur, "class") {
            if let Some(name) = parse_ident_prefix(r) {
                push_sym(&mut out, lines, idx, ext, name, "class", exported, indent);
            }
            continue;
        }
        if let Some(r) = strip_leading_kw(cur, "interface") {
            if let Some(name) = parse_ident_prefix(r) {
                push_sym(&mut out, lines, idx, ext, name, "interface", exported, indent);
            }
            continue;
        }
        if let Some(r) = strip_leading_kw(cur, "type") {
            if let Some(name) = parse_ident_prefix(r) {
                let after = r[name.len()..].trim_start();
                if after.starts_with('=') || after.starts_with('<') {
                    push_sym(&mut out, lines, idx, ext, name, "type", exported, indent);
                    continue;
                }
            }
        }
        if let Some(r) = strip_leading_kw(cur, "const")
            .and_then(|x| strip_leading_kw(x, "enum"))
            .or_else(|| strip_leading_kw(cur, "enum"))
        {
            if let Some(name) = parse_ident_prefix(r) {
                push_sym(&mut out, lines, idx, ext, name, "enum", exported, indent);
            }
            continue;
        }
        if let Some(r) = strip_leading_kw(cur, "namespace").or_else(|| strip_leading_kw(cur, "module")) {
            if let Some(name) = parse_ident_prefix(r) {
                push_sym(&mut out, lines, idx, ext, name, "module", exported, indent);
            }
            continue;
        }

        // Variable / Constant / Arrow Function declarations (top-level or exported)
        for (decl_kw, base_kind) in [("const", "constant"), ("let", "variable"), ("var", "variable")] {
            if let Some(r) = strip_leading_kw(cur, decl_kw) {
                if exported || indent == 0 {
                    if let Some(name) = parse_ident_prefix(r) {
                        let rhs = r[name.len()..].trim_start();
                        if rhs.starts_with('=') || rhs.starts_with(':') {
                            let is_fn = rhs.contains("=>") || rhs.contains("function");
                            let kind = if is_fn { "function" } else { base_kind };
                            push_sym(&mut out, lines, idx, ext, name, kind, exported, indent);
                        }
                    }
                }
                cur = "";
                break;
            }
        }
        if cur.is_empty() {
            continue;
        }

        // Indented class / object method definitions
        if indent > 0 && indent <= 8 && (trimmed.ends_with('{') || trimmed.contains("):")) {
            let mut mcur = trimmed;
            loop {
                let mut stripped = false;
                for mkw in [
                    "public",
                    "private",
                    "protected",
                    "static",
                    "readonly",
                    "override",
                    "abstract",
                    "async",
                    "get",
                    "set",
                ] {
                    if let Some(r) = strip_leading_kw(mcur, mkw) {
                        mcur = r;
                        stripped = true;
                    }
                }
                if !stripped {
                    break;
                }
            }
            if let Some(name) = parse_ident_prefix(mcur) {
                if !CONTROL_KWS.contains(&name) {
                    let after = mcur[name.len()..].trim_start();
                    if after.starts_with('(') || after.starts_with('<') {
                        push_sym(&mut out, lines, idx, ext, name, "method", false, indent);
                    }
                }
            }
        }
    }
    out
}

fn strip_rust_vis(s: &str) -> (&str, bool) {
    let Some(after_pub) = s.strip_prefix("pub") else {
        return (s, false);
    };
    if let Some(rest) = after_pub.strip_prefix('(') {
        if let Some(close) = rest.find(')') {
            let tail = &rest[close + 1..];
            if tail.chars().next().is_some_and(char::is_whitespace) {
                let is_world_pub = rest[..close].trim().is_empty();
                return (tail.trim_start(), is_world_pub || true);
            }
        }
    }
    if after_pub.chars().next().is_some_and(char::is_whitespace) {
        return (after_pub.trim_start(), true);
    }
    (s, false)
}

fn extract_rust_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('#') {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();

        if let Some(r) = trimmed
            .strip_prefix("macro_rules!")
            .map(str::trim_start)
        {
            if let Some(name) = parse_ident_prefix(r) {
                push_sym(&mut out, lines, idx, ext, name, "macro", true, indent);
            }
            continue;
        }

        let (mut cur, exported) = strip_rust_vis(trimmed);
        loop {
            let mut changed = false;
            for kw in ["default", "unsafe", "async", "const"] {
                // Only strip `const` when followed by `fn` or `unsafe` so `const FOO:` isn't eaten!
                if kw == "const" {
                    if let Some(r) = strip_leading_kw(cur, "const") {
                        if r.starts_with("fn ") || r.starts_with("unsafe ") {
                            cur = r;
                            changed = true;
                        }
                    }
                } else if let Some(r) = strip_leading_kw(cur, kw) {
                    cur = r;
                    changed = true;
                }
            }
            if let Some(r) = strip_leading_kw(cur, "extern") {
                cur = r;
                if cur.starts_with('"') {
                    if let Some(end_q) = cur[1..].find('"') {
                        cur = cur[end_q + 2..].trim_start();
                    }
                }
                changed = true;
            }
            if !changed {
                break;
            }
        }

        for (kw, kind) in [
            ("fn", if indent > 0 { "method" } else { "function" }),
            ("struct", "struct"),
            ("enum", "enum"),
            ("trait", "trait"),
            ("type", "type"),
            ("mod", "module"),
            ("const", "constant"),
        ] {
            if let Some(r) = strip_leading_kw(cur, kw) {
                if let Some(name) = parse_ident_prefix(r) {
                    push_sym(&mut out, lines, idx, ext, name, kind, exported, indent);
                }
                break;
            }
        }
        if let Some(r) = strip_leading_kw(cur, "static") {
            let r = strip_leading_kw(r, "mut").unwrap_or(r);
            if let Some(name) = parse_ident_prefix(r) {
                push_sym(&mut out, lines, idx, ext, name, "constant", exported, indent);
            }
        }
    }
    out
}

fn extract_python_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    const PY_KWS: &[&str] = &[
        "if", "elif", "else", "for", "while", "try", "except", "finally", "with", "return",
        "yield", "import", "from", "pass", "break", "continue", "raise", "assert", "del", "global",
        "nonlocal", "class", "def", "async",
    ];
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();
        let cur = strip_leading_kw(trimmed, "async").unwrap_or(trimmed);

        if let Some(r) = strip_leading_kw(cur, "def") {
            if let Some(name) = parse_ident_prefix(r) {
                let kind = if indent > 0 { "method" } else { "function" };
                let exported = indent == 0 && !name.starts_with('_');
                push_sym(&mut out, lines, idx, ext, name, kind, exported, indent);
            }
            continue;
        }
        if let Some(r) = strip_leading_kw(trimmed, "class") {
            if let Some(name) = parse_ident_prefix(r) {
                let exported = indent == 0 && !name.starts_with('_');
                push_sym(&mut out, lines, idx, ext, name, "class", exported, indent);
            }
            continue;
        }
        if indent == 0 {
            if let Some(name) = parse_ident_prefix(trimmed) {
                if !PY_KWS.contains(&name) {
                    let after = trimmed[name.len()..].trim_start();
                    let is_assign = (after.starts_with('=') && !after.starts_with("=="))
                        || (after.starts_with(':') && after.contains('='));
                    if is_assign {
                        let is_upper = name.chars().any(|c| c.is_ascii_uppercase())
                            && name
                                .chars()
                                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
                        let kind = if is_upper { "constant" } else { "variable" };
                        push_sym(
                            &mut out,
                            lines,
                            idx,
                            ext,
                            name,
                            kind,
                            !name.starts_with('_'),
                            0,
                        );
                    }
                }
            }
        }
    }
    out
}

fn extract_go_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    let mut block_kind: Option<&'static str> = None;

    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();

        if let Some(bk) = block_kind {
            if trimmed.starts_with(')') {
                block_kind = None;
                continue;
            }
            if let Some(name) = parse_ident_prefix(trimmed) {
                let exported = name.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                push_sym(&mut out, lines, idx, ext, name, bk, exported, indent);
            }
            continue;
        }

        if let Some(r) = strip_leading_kw(trimmed, "func") {
            if r.starts_with('(') {
                if let Some(close) = r.find(')') {
                    let after_recv = r[close + 1..].trim_start();
                    if let Some(name) = parse_ident_prefix(after_recv) {
                        let exported = name.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                        let min_off = raw_line.find(')').map(|p| p + 1).unwrap_or(indent);
                        push_sym(&mut out, lines, idx, ext, name, "method", exported, min_off);
                    }
                }
            } else if let Some(name) = parse_ident_prefix(r) {
                let exported = name.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                push_sym(&mut out, lines, idx, ext, name, "function", exported, indent);
            }
            continue;
        }

        if let Some(r) = strip_leading_kw(trimmed, "type") {
            if r.starts_with('(') {
                block_kind = Some("type");
                continue;
            }
            if let Some(name) = parse_ident_prefix(r) {
                let after = r[name.len()..].trim_start();
                let kind = if after.starts_with("struct") {
                    "struct"
                } else if after.starts_with("interface") {
                    "interface"
                } else {
                    "type"
                };
                let exported = name.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                push_sym(&mut out, lines, idx, ext, name, kind, exported, indent);
            }
            continue;
        }

        for (kw, kind) in [("const", "constant"), ("var", "variable")] {
            if let Some(r) = strip_leading_kw(trimmed, kw) {
                if r.starts_with('(') {
                    block_kind = Some(kind);
                } else if let Some(name) = parse_ident_prefix(r) {
                    let exported = name.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                    push_sym(&mut out, lines, idx, ext, name, kind, exported, indent);
                }
                break;
            }
        }
    }
    out
}

fn extract_c_family_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    const SKIP_FN_NAMES: &[&str] = &[
        "if", "for", "while", "switch", "catch", "return", "sizeof", "alignof", "decltype",
        "else", "new", "delete", "throw",
    ];
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('*') {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();

        if let Some(r) = trimmed.strip_prefix("#define").and_then(|x| strip_leading_kw(trimmed, "#define").or(Some(x.trim_start()))) {
            if trimmed.starts_with("#define ") || trimmed.starts_with("#define\t") {
                if let Some(name) = parse_ident_prefix(r) {
                    push_sym(&mut out, lines, idx, ext, name, "macro", true, indent);
                }
                continue;
            }
        }

        let mut cur = trimmed;
        let mut exported = indent == 0;
        loop {
            let mut changed = false;
            for mod_kw in [
                "public",
                "private",
                "protected",
                "internal",
                "export",
                "open",
                "final",
                "abstract",
                "static",
                "virtual",
                "override",
                "inline",
                "constexpr",
                "extern",
                "async",
                "suspend",
                "sealed",
                "data",
            ] {
                if let Some(r) = strip_leading_kw(cur, mod_kw) {
                    if mod_kw == "public" || mod_kw == "export" {
                        exported = true;
                    } else if mod_kw == "private" {
                        exported = false;
                    }
                    cur = r;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        for (kw, kind) in [
            ("class", "class"),
            ("struct", "struct"),
            ("interface", "interface"),
            ("protocol", "interface"),
            ("namespace", "module"),
            ("fun", "function"),
            ("func", "function"),
        ] {
            if let Some(r) = strip_leading_kw(cur, kw) {
                if let Some(name) = parse_ident_prefix(r) {
                    push_sym(&mut out, lines, idx, ext, name, kind, exported, indent);
                    cur = "";
                }
                break;
            }
        }
        if cur.is_empty() {
            continue;
        }
        if let Some(r) = strip_leading_kw(cur, "enum") {
            let r = strip_leading_kw(r, "class").or_else(|| strip_leading_kw(r, "struct")).unwrap_or(r);
            if let Some(name) = parse_ident_prefix(r) {
                push_sym(&mut out, lines, idx, ext, name, "enum", exported, indent);
            }
            continue;
        }

        // Top-level / class method function signature heuristic: `<type> <name>(...) {`
        if indent <= 8 && !cur.ends_with(';') && !cur.contains('=') {
            if let Some(paren) = cur.find('(') {
                let before_paren = cur[..paren].trim_end();
                if let Some((space_pos, ch)) = before_paren
                    .char_indices()
                    .rev()
                    .find(|&(_, c)| c.is_whitespace() || c == '*' || c == '&')
                {
                    let candidate = before_paren[space_pos + ch.len_utf8()..].trim();
                    let candidate = candidate.rsplit("::").next().unwrap_or(candidate);
                    if let Some(name) = parse_ident_prefix(candidate) {
                        if name == candidate && !SKIP_FN_NAMES.contains(&name) {
                            let kind = if indent > 0 { "method" } else { "function" };
                            push_sym(&mut out, lines, idx, ext, name, kind, exported, indent);
                        }
                    }
                }
            }
        }
    }
    out
}

fn extract_css_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with("/*") || trimmed.starts_with('*') || trimmed.starts_with("//") {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();

        if trimmed.starts_with("--") {
            if let Some(colon) = trimmed.find(':') {
                let prop = trimmed[..colon].trim();
                if prop.len() > 2
                    && prop[2..]
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    push_sym(&mut out, lines, idx, ext, prop, "property", true, indent);
                }
            }
            continue;
        }

        if (trimmed.starts_with('.') || trimmed.starts_with('#')) && (trimmed.contains('{') || trimmed.ends_with(',')) {
            let Some(prefix) = trimmed.chars().next() else {
                continue;
            };
            let rest = &trimmed[prefix.len_utf8()..];
            let end = rest
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
                .unwrap_or(rest.len());
            if end > 0 {
                let sel = format!("{prefix}{}", &rest[..end]);
                let byte_start = raw_line.find(&sel).unwrap_or(indent);
                let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + sel.len());
                out.push(ExtractedSymbol {
                    name: sel,
                    kind: "selector".into(),
                    line: idx + 1,
                    col,
                    end_col,
                    signature: clean_signature(raw_line),
                    doc: extract_preceding_doc(lines, idx, ext),
                    exported: true,
                });
            }
        }
    }
    out
}

fn extract_markdown_symbols(lines: &[&str]) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    let mut in_fence = false;
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || !trimmed.starts_with('#') {
            continue;
        }
        let hashes = trimmed.chars().take_while(|&c| c == '#').count();
        if (1..=6).contains(&hashes) {
            let after = &trimmed[hashes..];
            if after.starts_with(' ') || after.starts_with('\t') {
                let title = after.trim().trim_end_matches('#').trim();
                if !title.is_empty() {
                    let byte_start = raw_line.find(title).unwrap_or(0);
                    let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + title.len());
                    out.push(ExtractedSymbol {
                        name: title.to_string(),
                        kind: "heading".into(),
                        line: idx + 1,
                        col,
                        end_col,
                        signature: clean_signature(raw_line),
                        doc: None,
                        exported: true,
                    });
                }
            }
        }
    }
    out
}

fn extract_config_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    match ext {
        "json" | "jsonc" => {
            let mut brace_depth = 0i32;
            for (idx, &raw_line) in lines.iter().enumerate() {
                let trimmed = raw_line.trim();
                if trimmed.starts_with("//") || trimmed.starts_with("/*") {
                    continue;
                }
                if brace_depth == 1 && trimmed.starts_with('"') {
                    if let Some(end_q) = trimmed[1..].find('"') {
                        let key = &trimmed[1..1 + end_q];
                        let after = trimmed[1 + end_q + 1..].trim_start();
                        if !key.is_empty() && after.starts_with(':') {
                            let byte_start = raw_line.find(key).unwrap_or(0);
                            let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + key.len());
                            out.push(ExtractedSymbol {
                                name: key.to_string(),
                                kind: "key".into(),
                                line: idx + 1,
                                col,
                                end_col,
                                signature: clean_signature(raw_line),
                                doc: None,
                                exported: true,
                            });
                        }
                    }
                }
                let mut in_str = false;
                let mut esc = false;
                for ch in trimmed.chars() {
                    if in_str {
                        if esc {
                            esc = false;
                        } else if ch == '\\' {
                            esc = true;
                        } else if ch == '"' {
                            in_str = false;
                        }
                    } else if ch == '"' {
                        in_str = true;
                    } else if ch == '{' {
                        brace_depth += 1;
                    } else if ch == '}' {
                        brace_depth -= 1;
                    }
                }
            }
        }
        "yaml" | "yml" => {
            for (idx, &raw_line) in lines.iter().enumerate() {
                let indent = raw_line.len() - raw_line.trim_start().len();
                let trimmed = raw_line.trim();
                if indent != 0 || trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('-') {
                    continue;
                }
                if let Some(colon) = trimmed.find(':') {
                    let key = trimmed[..colon].trim().trim_matches(['"', '\'']);
                    if !key.is_empty() && !key.contains(' ') {
                        let byte_start = raw_line.find(key).unwrap_or(0);
                        let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + key.len());
                        out.push(ExtractedSymbol {
                            name: key.to_string(),
                            kind: "key".into(),
                            line: idx + 1,
                            col,
                            end_col,
                            signature: clean_signature(raw_line),
                            doc: extract_preceding_doc(lines, idx, ext),
                            exported: true,
                        });
                    }
                }
            }
        }
        "toml" | "ini" | "cfg" => {
            for (idx, &raw_line) in lines.iter().enumerate() {
                let trimmed = raw_line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
                    continue;
                }
                if trimmed.starts_with('[') {
                    let open_brackets = if trimmed.starts_with("[[") { 2 } else { 1 };
                    let close_pat = if open_brackets == 2 { "]]" } else { "]" };
                    if let Some(end_b) = trimmed[open_brackets..].find(close_pat) {
                        let sec = trimmed[open_brackets..open_brackets + end_b].trim();
                        if !sec.is_empty() {
                            let byte_start = raw_line.find(sec).unwrap_or(0);
                            let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + sec.len());
                            out.push(ExtractedSymbol {
                                name: sec.to_string(),
                                kind: "module".into(),
                                line: idx + 1,
                                col,
                                end_col,
                                signature: clean_signature(raw_line),
                                doc: extract_preceding_doc(lines, idx, ext),
                                exported: true,
                            });
                        }
                    }
                    continue;
                }
                if let Some(eq) = trimmed.find('=') {
                    let key = trimmed[..eq].trim().trim_matches(['"', '\'']);
                    if !key.is_empty() && !key.contains(' ') {
                        let byte_start = raw_line.find(key).unwrap_or(0);
                        let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + key.len());
                        out.push(ExtractedSymbol {
                            name: key.to_string(),
                            kind: "key".into(),
                            line: idx + 1,
                            col,
                            end_col,
                            signature: clean_signature(raw_line),
                            doc: extract_preceding_doc(lines, idx, ext),
                            exported: true,
                        });
                    }
                }
            }
        }
        _ => {}
    }
    out
}

fn strip_leading_kw_ci<'a>(s: &'a str, kw: &str) -> Option<&'a str> {
    if !s
        .as_bytes()
        .get(..kw.len())
        .is_some_and(|b| b.eq_ignore_ascii_case(kw.as_bytes()))
    {
        return None;
    }
    let rest = &s[kw.len()..];
    let first = rest.chars().next()?;
    if first.is_whitespace() {
        Some(rest.trim_start())
    } else {
        None
    }
}

fn extract_shell_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    let is_ps = matches!(ext, "ps1" | "psm1" | "psd1");
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();

        if is_ps {
            for (kw, kind) in [
                ("function", "function"),
                ("filter", "function"),
                ("workflow", "function"),
                ("configuration", "function"),
                ("class", "class"),
                ("enum", "enum"),
            ] {
                if let Some(r) = strip_leading_kw_ci(trimmed, kw) {
                    let end = r
                        .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '-' | ':')))
                        .unwrap_or(r.len());
                    if end > 0 {
                        let name = &r[..end];
                        let byte_start = raw_line
                            .get(indent..)
                            .and_then(|s| s.find(name).map(|o| indent + o))
                            .unwrap_or(indent);
                        let (col, end_col) =
                            utf16_cols(raw_line, byte_start, byte_start + name.len());
                        out.push(ExtractedSymbol {
                            name: name.to_string(),
                            kind: kind.into(),
                            line: idx + 1,
                            col,
                            end_col,
                            signature: clean_signature(raw_line),
                            doc: extract_preceding_doc(lines, idx, ext),
                            exported: true,
                        });
                    }
                    break;
                }
            }
            // Top-level `$script:Foo = ...` or `$Foo = ...` variable assignments
            if indent == 0 && trimmed.starts_with('$') {
                if let Some(eq) = trimmed.find('=') {
                    let lhs = trimmed[..eq].trim();
                    if !lhs.contains(' ') && lhs.len() > 1 {
                        let byte_start = raw_line.find(lhs).unwrap_or(0);
                        let (col, end_col) =
                            utf16_cols(raw_line, byte_start, byte_start + lhs.len());
                        out.push(ExtractedSymbol {
                            name: lhs.to_string(),
                            kind: "variable".into(),
                            line: idx + 1,
                            col,
                            end_col,
                            signature: clean_signature(raw_line),
                            doc: extract_preceding_doc(lines, idx, ext),
                            exported: true,
                        });
                    }
                }
            }
            continue;
        }

        if let Some(r) = strip_leading_kw(trimmed, "function") {
            let end = r
                .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '-' | ':')))
                .unwrap_or(r.len());
            if end > 0 {
                let name = &r[..end];
                let byte_start = raw_line
                    .get(indent..)
                    .and_then(|s| s.find(name).map(|o| indent + o))
                    .unwrap_or(indent);
                let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + name.len());
                out.push(ExtractedSymbol {
                    name: name.to_string(),
                    kind: "function".into(),
                    line: idx + 1,
                    col,
                    end_col,
                    signature: clean_signature(raw_line),
                    doc: extract_preceding_doc(lines, idx, ext),
                    exported: true,
                });
            }
            continue;
        }

        if let Some(paren) = trimmed.find("()") {
            let name = trimmed[..paren].trim();
            let after = trimmed[paren + 2..].trim_start();
            if !name.is_empty()
                && (after.is_empty() || after.starts_with('{'))
                && name
                    .chars()
                    .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
            {
                let byte_start = raw_line.find(name).unwrap_or(indent);
                let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + name.len());
                out.push(ExtractedSymbol {
                    name: name.to_string(),
                    kind: "function".into(),
                    line: idx + 1,
                    col,
                    end_col,
                    signature: clean_signature(raw_line),
                    doc: extract_preceding_doc(lines, idx, ext),
                    exported: true,
                });
            }
        }
    }
    out
}

fn extract_batch_symbols(lines: &[&str]) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("::")
            || strip_leading_kw_ci(trimmed, "rem").is_some()
        {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();
        // `:label` definitions
        if let Some(rest) = trimmed.strip_prefix(':') {
            let end = rest
                .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '-' | '.')))
                .unwrap_or(rest.len());
            if end > 0 {
                let name = &rest[..end];
                let byte_start = raw_line.find(name).unwrap_or(indent);
                let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + name.len());
                out.push(ExtractedSymbol {
                    name: name.to_string(),
                    kind: "function".into(),
                    line: idx + 1,
                    col,
                    end_col,
                    signature: clean_signature(raw_line),
                    doc: None,
                    exported: true,
                });
            }
            continue;
        }
        // `set [/a|/p] VAR=...`
        let cur = trimmed.strip_prefix('@').unwrap_or(trimmed).trim_start();
        if let Some(mut r) = strip_leading_kw_ci(cur, "set") {
            if let Some(after_flag) = strip_leading_kw_ci(r, "/a")
                .or_else(|| strip_leading_kw_ci(r, "/p"))
            {
                r = after_flag;
            }
            let r = r.trim_start_matches('"');
            if let Some(eq) = r.find('=') {
                let name = r[..eq].trim();
                if !name.is_empty()
                    && name
                        .chars()
                        .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
                {
                    let byte_start = raw_line.find(name).unwrap_or(indent);
                    let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + name.len());
                    out.push(ExtractedSymbol {
                        name: name.to_string(),
                        kind: "variable".into(),
                        line: idx + 1,
                        col,
                        end_col,
                        signature: clean_signature(raw_line),
                        doc: None,
                        exported: true,
                    });
                }
            }
        }
    }
    out
}

fn extract_sql_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with("--") {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();
        if let Some(mut r) = strip_leading_kw_ci(trimmed, "create") {
            if let Some(after) = strip_leading_kw_ci(r, "or")
                .and_then(|x| strip_leading_kw_ci(x, "replace"))
            {
                r = after;
            }
            if let Some(after) = strip_leading_kw_ci(r, "temporary")
                .or_else(|| strip_leading_kw_ci(r, "temp"))
                .or_else(|| strip_leading_kw_ci(r, "unique"))
                .or_else(|| strip_leading_kw_ci(r, "materialized"))
            {
                r = after;
            }
            for (kw, kind) in [
                ("table", "struct"),
                ("view", "interface"),
                ("function", "function"),
                ("procedure", "function"),
                ("trigger", "function"),
                ("index", "key"),
                ("type", "type"),
            ] {
                if let Some(mut after) = strip_leading_kw_ci(r, kw) {
                    if let Some(a2) = strip_leading_kw_ci(after, "if")
                        .and_then(|x| strip_leading_kw_ci(x, "not"))
                        .and_then(|x| strip_leading_kw_ci(x, "exists"))
                    {
                        after = a2;
                    }
                    let token = after
                        .split(|c: char| c.is_whitespace() || matches!(c, '(' | ';'))
                        .next()
                        .unwrap_or("")
                        .trim_matches(['"', '`', '[', ']']);
                    if !token.is_empty() {
                        let byte_start = raw_line.find(token).unwrap_or(indent);
                        let (col, end_col) =
                            utf16_cols(raw_line, byte_start, byte_start + token.len());
                        out.push(ExtractedSymbol {
                            name: token.to_string(),
                            kind: kind.into(),
                            line: idx + 1,
                            col,
                            end_col,
                            signature: clean_signature(raw_line),
                            doc: extract_preceding_doc(lines, idx, ext),
                            exported: true,
                        });
                    }
                    break;
                }
            }
        }
    }
    out
}

fn extract_extra_lang_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("//") || trimmed.starts_with("--") {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();
        match ext {
            "rb" => {
                for (kw, kind) in [("module", "module"), ("class", "class"), ("def", "function")] {
                    if let Some(r) = strip_leading_kw(trimmed, kw) {
                        let r = r.strip_prefix("self.").unwrap_or(r);
                        if let Some(name) = parse_ident_prefix(r) {
                            let eff_kind = if kw == "def" && indent > 0 { "method" } else { kind };
                            push_sym(&mut out, lines, idx, ext, name, eff_kind, true, indent);
                        }
                        break;
                    }
                }
            }
            "php" => {
                let mut cur = trimmed;
                let mut exported = true;
                for mkw in ["public", "private", "protected", "static", "abstract", "final", "readonly"] {
                    if let Some(r) = strip_leading_kw(cur, mkw) {
                        if mkw == "private" {
                            exported = false;
                        }
                        cur = r;
                    }
                }
                for (kw, kind) in [
                    ("namespace", "module"),
                    ("class", "class"),
                    ("interface", "interface"),
                    ("trait", "trait"),
                    ("enum", "enum"),
                    ("function", "function"),
                    ("const", "constant"),
                ] {
                    if let Some(r) = strip_leading_kw(cur, kw) {
                        let r = r.trim_start_matches('&');
                        if let Some(name) = parse_ident_prefix(r) {
                            let eff_kind = if kw == "function" && indent > 0 { "method" } else { kind };
                            push_sym(&mut out, lines, idx, ext, name, eff_kind, exported, indent);
                        }
                        break;
                    }
                }
            }
            "lua" => {
                let (cur, exported) = match strip_leading_kw(trimmed, "local") {
                    Some(r) => (r, false),
                    None => (trimmed, true),
                };
                if let Some(r) = strip_leading_kw(cur, "function") {
                    let end = r
                        .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.' | ':')))
                        .unwrap_or(r.len());
                    if end > 0 {
                        let full = &r[..end];
                        let name = full.rsplit(['.', ':']).next().unwrap_or(full);
                        if !name.is_empty() {
                            push_sym(&mut out, lines, idx, ext, name, "function", exported, indent);
                        }
                    }
                }
            }
            "dart" => {
                let cur = strip_leading_kw(trimmed, "abstract")
                    .or_else(|| strip_leading_kw(trimmed, "sealed"))
                    .or_else(|| strip_leading_kw(trimmed, "base"))
                    .or_else(|| strip_leading_kw(trimmed, "final"))
                    .unwrap_or(trimmed);
                for (kw, kind) in [
                    ("class", "class"),
                    ("mixin", "trait"),
                    ("enum", "enum"),
                    ("extension", "module"),
                    ("typedef", "type"),
                ] {
                    if let Some(r) = strip_leading_kw(cur, kw) {
                        if let Some(name) = parse_ident_prefix(r) {
                            push_sym(&mut out, lines, idx, ext, name, kind, !name.starts_with('_'), indent);
                        }
                        break;
                    }
                }
            }
            "zig" => {
                let (cur, exported) = match strip_leading_kw(trimmed, "pub") {
                    Some(r) => (r, true),
                    None => (trimmed, false),
                };
                if let Some(r) = strip_leading_kw(cur, "fn") {
                    if let Some(name) = parse_ident_prefix(r) {
                        push_sym(&mut out, lines, idx, ext, name, if indent > 0 { "method" } else { "function" }, exported, indent);
                    }
                } else if let Some(r) = strip_leading_kw(cur, "const") {
                    if let Some(name) = parse_ident_prefix(r) {
                        let after = r[name.len()..].trim_start();
                        let kind = if after.contains("struct") {
                            "struct"
                        } else if after.contains("enum") {
                            "enum"
                        } else if after.contains("union") {
                            "type"
                        } else {
                            "constant"
                        };
                        push_sym(&mut out, lines, idx, ext, name, kind, exported, indent);
                    }
                }
            }
            "tf" | "tfvars" | "hcl" => {
                for (kw, kind) in [
                    ("resource", "struct"),
                    ("data", "struct"),
                    ("module", "module"),
                    ("variable", "variable"),
                    ("output", "property"),
                    ("provider", "module"),
                ] {
                    if let Some(r) = strip_leading_kw(trimmed, kw) {
                        let labels: Vec<&str> = r
                            .split('"')
                            .enumerate()
                            .filter(|(i, _)| i % 2 == 1)
                            .map(|(_, s)| s)
                            .collect();
                        if let Some(name) = labels.last().copied().filter(|s| !s.is_empty()) {
                            let byte_start = raw_line.find(name).unwrap_or(indent);
                            let (col, end_col) = utf16_cols(raw_line, byte_start, byte_start + name.len());
                            out.push(ExtractedSymbol {
                                name: name.to_string(),
                                kind: kind.into(),
                                line: idx + 1,
                                col,
                                end_col,
                                signature: clean_signature(raw_line),
                                doc: extract_preceding_doc(lines, idx, ext),
                                exported: true,
                            });
                        }
                        break;
                    }
                }
            }
            "proto" => {
                for (kw, kind) in [
                    ("message", "struct"),
                    ("enum", "enum"),
                    ("service", "interface"),
                    ("rpc", "method"),
                ] {
                    if let Some(r) = strip_leading_kw(trimmed, kw) {
                        if let Some(name) = parse_ident_prefix(r) {
                            push_sym(&mut out, lines, idx, ext, name, kind, true, indent);
                        }
                        break;
                    }
                }
            }
            "graphql" | "gql" => {
                for (kw, kind) in [
                    ("type", "struct"),
                    ("interface", "interface"),
                    ("input", "struct"),
                    ("enum", "enum"),
                    ("union", "type"),
                    ("scalar", "type"),
                    ("fragment", "function"),
                    ("query", "function"),
                    ("mutation", "function"),
                    ("subscription", "function"),
                ] {
                    if let Some(r) = strip_leading_kw(trimmed, kw) {
                        if let Some(name) = parse_ident_prefix(r) {
                            push_sym(&mut out, lines, idx, ext, name, kind, true, indent);
                        }
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

fn extract_symbols_from_text(text: &str, ext: &str) -> Vec<ExtractedSymbol> {
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    match ext {
        "ts" | "tsx" | "js" | "jsx" | "mts" | "cts" | "mjs" | "cjs" => {
            extract_ts_js_symbols(&lines, ext)
        }
        "rs" => extract_rust_symbols(&lines, ext),
        "py" | "pyi" | "pyw" => extract_python_symbols(&lines, ext),
        "go" => extract_go_symbols(&lines, ext),
        "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" | "java" | "cs" | "kt" | "kts"
        | "swift" => extract_c_family_symbols(&lines, ext),
        "css" | "scss" | "less" => extract_css_symbols(&lines, ext),
        "md" | "markdown" | "mdx" => extract_markdown_symbols(&lines),
        "json" | "jsonc" | "yaml" | "yml" | "toml" | "ini" | "inf" | "cfg" | "conf" => {
            extract_config_symbols(&lines, ext)
        }
        "sh" | "bash" | "zsh" | "ps1" | "psm1" | "psd1" => extract_shell_symbols(&lines, ext),
        "bat" | "cmd" => extract_batch_symbols(&lines),
        "sql" => extract_sql_symbols(&lines, ext),
        "rb" | "php" | "lua" | "dart" | "zig" | "tf" | "tfvars" | "hcl" | "proto"
        | "graphql" | "gql" => extract_extra_lang_symbols(&lines, ext),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// 1. Cross-File Symbol Definitions Lookup
// ---------------------------------------------------------------------------

pub fn lookup_definitions(
    root: &str,
    symbol: &str,
    from_path: Option<&str>,
    limit: usize,
) -> Result<Vec<WorkspaceSymbolMatch>, String> {
    let query = symbol.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.clamp(1, 200);
    let root_norm = normalize(root);
    let from_norm = from_path.map(normalize).unwrap_or_default();
    let from_cmp = path_cmp_key(&from_norm);
    let from_dir_cmp = path_cmp_key(parent_dir_norm(&from_norm));
    let query_lower = query.to_lowercase();
    let query_bare = query.trim_start_matches(['.', '#']);

    let rel_files = files::find_bounded(&root_norm, 6_000, 12, Duration::from_millis(1_500));
    let deadline = Instant::now() + Duration::from_millis(2_500);
    let mut exact_matches: Vec<(u8, WorkspaceSymbolMatch)> = Vec::new();
    let mut prefix_matches: Vec<(u8, WorkspaceSymbolMatch)> = Vec::new();

    for (idx, rel) in rel_files.into_iter().enumerate() {
        if idx & 31 == 0 && Instant::now() >= deadline {
            break;
        }
        let rel_norm = rel.replace('\\', "/");
        let ext = ext_lower(&rel_norm);
        let full_norm = join_norm(&root_norm, &rel_norm);
        let Some(syms) = get_or_extract_file_symbols(&full_norm, &ext) else {
            continue;
        };
        let file_cmp = path_cmp_key(&full_norm);
        let dir_cmp = path_cmp_key(parent_dir_norm(&full_norm));
        let same_file = !from_cmp.is_empty() && file_cmp == from_cmp;
        let same_dir = !from_dir_cmp.is_empty() && dir_cmp == from_dir_cmp;

        for sym in syms.iter() {
            let is_exact = sym.name == query
                || (sym.kind == "selector"
                    && !query_bare.is_empty()
                    && sym.name.trim_start_matches(['.', '#']) == query_bare);
            let sym_lower = if is_exact {
                String::new()
            } else {
                sym.name.to_lowercase()
            };
            let is_ci_exact = !is_exact && sym_lower == query_lower;
            let is_prefix = !is_exact && !is_ci_exact && sym_lower.starts_with(&query_lower);

            if !is_exact && !is_ci_exact && !is_prefix {
                continue;
            }

            let rank = match (same_dir, sym.exported, same_file) {
                (true, true, false) => 0,
                (true, true, true) => 1,
                (true, false, _) => 2,
                (false, true, _) => 3,
                (false, false, _) => 4,
            };

            let item = WorkspaceSymbolMatch {
                name: sym.name.clone(),
                kind: sym.kind.clone(),
                path: full_norm.clone(),
                rel_path: rel_norm.clone(),
                line: sym.line,
                col: sym.col,
                end_col: sym.end_col,
                signature: sym.signature.clone(),
                doc: sym.doc.clone(),
                exported: sym.exported,
            };

            if is_exact {
                exact_matches.push((rank, item));
            } else if is_ci_exact {
                prefix_matches.push((rank, item));
            } else {
                prefix_matches.push((rank + 10, item));
            }
        }
    }

    exact_matches.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.rel_path.cmp(&b.1.rel_path))
            .then_with(|| a.1.line.cmp(&b.1.line))
    });

    let mut out: Vec<WorkspaceSymbolMatch> = exact_matches
        .into_iter()
        .take(cap)
        .map(|(_, m)| m)
        .collect();

    if out.len() < cap && !prefix_matches.is_empty() {
        prefix_matches.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| a.1.name.len().cmp(&b.1.name.len()))
                .then_with(|| a.1.rel_path.cmp(&b.1.rel_path))
                .then_with(|| a.1.line.cmp(&b.1.line))
        });
        let remaining = cap - out.len();
        out.extend(prefix_matches.into_iter().take(remaining).map(|(_, m)| m));
    }

    Ok(out)
}

// ---------------------------------------------------------------------------
// 2. Cross-File Symbol References Finder
// ---------------------------------------------------------------------------

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

pub fn find_references(
    root: &str,
    symbol: &str,
    limit: usize,
) -> Result<Vec<WorkspaceReferenceMatch>, String> {
    let query = symbol.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let cap = limit.clamp(1, 5_000);
    let root_norm = normalize(root);
    let check_start_boundary = query.chars().next().is_some_and(is_word_char);
    let check_end_boundary = query.chars().next_back().is_some_and(is_word_char);

    let rel_files = files::find_bounded(&root_norm, 20_000, 16, Duration::from_millis(2_500));
    let deadline = Instant::now() + Duration::from_millis(4_000);
    let mut out = Vec::new();

    for (file_i, rel) in rel_files.into_iter().enumerate() {
        if out.len() >= cap || (file_i & 31 == 0 && Instant::now() >= deadline) {
            break;
        }
        let rel_norm = rel.replace('\\', "/");
        let ext = ext_lower(&rel_norm);
        if is_binary_ext(&ext) {
            continue;
        }
        let full_norm = join_norm(&root_norm, &rel_norm);
        let np = native(&full_norm);
        let Some((_, _, content)) = read_small_text_file(&np) else {
            continue;
        };
        // Fast substring pre-filter skips >95% of workspace files without line scanning!
        if !content.contains(query) {
            continue;
        }

        let def_lines: HashSet<(usize, usize)> = get_or_extract_file_symbols(&full_norm, &ext)
            .map(|syms| {
                syms.iter()
                    .filter(|s| s.name == query)
                    .map(|s| (s.line, s.col))
                    .collect()
            })
            .unwrap_or_default();

        for (line_idx, raw_line) in content.split('\n').enumerate() {
            if out.len() >= cap {
                break;
            }
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if !line.contains(query) {
                continue;
            }
            let mut offset = 0usize;
            while let Some(rel_pos) = line[offset..].find(query) {
                let start = offset + rel_pos;
                let end = start + query.len();
                let start_ok = !check_start_boundary
                    || line[..start]
                        .chars()
                        .next_back()
                        .is_none_or(|c| !is_word_char(c));
                let end_ok = !check_end_boundary
                    || line[end..].chars().next().is_none_or(|c| !is_word_char(c));

                if start_ok && end_ok {
                    let (col, end_col) = utf16_cols(line, start, end);
                    let is_definition = def_lines.contains(&(line_idx + 1, col));
                    out.push(WorkspaceReferenceMatch {
                        path: full_norm.clone(),
                        rel_path: rel_norm.clone(),
                        line: line_idx + 1,
                        col,
                        end_col,
                        line_text: clip_chars(line, MAX_LINE_PREVIEW_CHARS),
                        is_definition,
                    });
                    if out.len() >= cap {
                        break;
                    }
                    offset = end;
                } else {
                    offset = next_char_boundary(line, start);
                }
            }
        }
    }

    Ok(out)
}

// ---------------------------------------------------------------------------
// 3. Cross-Language Import & Link Resolver
// ---------------------------------------------------------------------------

const PROBE_EXTENSIONS: &[&str] = &[
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".mts",
    ".cts",
    ".d.ts",
    "/index.ts",
    "/index.tsx",
    "/index.js",
    "/index.jsx",
    ".py",
    "/__init__.py",
    ".rs",
    "/mod.rs",
    ".go",
    ".css",
    ".scss",
    ".json",
    ".md",
];

fn probe_candidate_file(base: &Path) -> Option<PathBuf> {
    if base.is_file() {
        return Some(base.to_path_buf());
    }

    let base_str = base.to_string_lossy();

    // TypeScript ESM convention: `import './foo.js'` -> `./foo.ts` / `./foo.tsx` / `./foo.d.ts`
    for (js_ext, ts_replacements) in [
        (".js", &[".ts", ".tsx", ".d.ts"][..]),
        (".jsx", &[".tsx", ".ts"][..]),
        (".mjs", &[".mts", ".d.mts"][..]),
        (".cjs", &[".cts", ".d.cts"][..]),
    ] {
        if let Some(stem) = base_str.strip_suffix(js_ext) {
            for rep in ts_replacements {
                let cand = PathBuf::from(format!("{stem}{rep}"));
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }

    for suffix in PROBE_EXTENSIONS {
        let cand = if let Some(rel_idx) = suffix.strip_prefix('/') {
            base.join(rel_idx)
        } else {
            PathBuf::from(format!("{base_str}{suffix}"))
        };
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn resolve_tsconfig_import(root_native: &Path, from_dir: &Path, spec: &str) -> Option<PathBuf> {
    let mut cur = Some(from_dir);
    while let Some(dir) = cur {
        for cfg_name in ["tsconfig.json", "jsconfig.json"] {
            let cfg_path = dir.join(cfg_name);
            if cfg_path.is_file() {
                if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
                    let clean = crate::settings::strip_comments(&raw);
                    if let Ok(val) = serde_json::from_str::<Value>(&clean) {
                        if let Some(co) = val.get("compilerOptions").and_then(|v| v.as_object()) {
                            let base_dir = co
                                .get("baseUrl")
                                .and_then(|b| b.as_str())
                                .map(|b| dir.join(b))
                                .unwrap_or_else(|| dir.to_path_buf());

                            if let Some(paths_map) = co.get("paths").and_then(|p| p.as_object()) {
                                for (pattern, targets) in paths_map {
                                    let Some(arr) = targets.as_array() else {
                                        continue;
                                    };
                                    let captured = if let Some((pre, suf)) = pattern.split_once('*') {
                                        if spec.starts_with(pre)
                                            && spec.ends_with(suf)
                                            && spec.len() >= pre.len() + suf.len()
                                        {
                                            spec.get(pre.len()..spec.len() - suf.len())
                                        } else {
                                            None
                                        }
                                    } else if pattern == spec {
                                        Some("")
                                    } else {
                                        None
                                    };
                                    if let Some(wild) = captured {
                                        for t in arr.iter().filter_map(|v| v.as_str()) {
                                            let mapped = t.replace('*', wild);
                                            let cand_base = base_dir.join(mapped.replace('/', std::path::MAIN_SEPARATOR_STR));
                                            if let Some(found) = probe_candidate_file(&cand_base) {
                                                return Some(found);
                                            }
                                        }
                                    }
                                }
                            }

                            if co.contains_key("baseUrl") {
                                let cand_base = base_dir.join(spec.replace('/', std::path::MAIN_SEPARATOR_STR));
                                if let Some(found) = probe_candidate_file(&cand_base) {
                                    return Some(found);
                                }
                            }
                        }
                    }
                }
            }
        }
        if dir == root_native {
            break;
        }
        cur = dir.parent();
    }
    None
}

fn find_rust_crate_src_dir(root_native: &Path, from_dir: &Path) -> PathBuf {
    let mut cur = Some(from_dir);
    while let Some(dir) = cur {
        if dir.join("Cargo.toml").is_file() {
            let src = dir.join("src");
            if src.is_dir() {
                return src;
            }
            return dir.to_path_buf();
        }
        if dir == root_native {
            break;
        }
        cur = dir.parent();
    }
    let root_src = root_native.join("src");
    if root_src.is_dir() {
        root_src
    } else {
        root_native.to_path_buf()
    }
}

fn probe_rust_segments(base_dir: &Path, segments: &[&str]) -> Option<PathBuf> {
    // Probe full segment chain down to 1 segment (since trailing segment may be a type/fn item).
    for len in (1..=segments.len()).rev() {
        let mut p = base_dir.to_path_buf();
        for seg in &segments[..len] {
            p.push(seg);
        }
        if let Some(found) = probe_candidate_file(&p) {
            return Some(found);
        }
    }
    None
}

fn resolve_rust_module(root_native: &Path, from_file: &Path, from_dir: &Path, spec: &str) -> Option<PathBuf> {
    let clean = spec
        .trim()
        .trim_end_matches(';')
        .split('{')
        .next()
        .unwrap_or(spec)
        .trim();

    if let Some(rest) = clean.strip_prefix("crate::") {
        let crate_src = find_rust_crate_src_dir(root_native, from_dir);
        let segs: Vec<&str> = rest.split("::").filter(|s| !s.is_empty()).collect();
        return probe_rust_segments(&crate_src, &segs);
    }

    let file_name = from_file.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let is_mod_root = matches!(file_name, "lib.rs" | "main.rs" | "mod.rs");
    let current_mod_dir = if is_mod_root {
        from_dir.to_path_buf()
    } else {
        let stem = from_file.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        let sub = from_dir.join(stem);
        if sub.is_dir() {
            sub
        } else {
            from_dir.to_path_buf()
        }
    };

    if let Some(rest) = clean.strip_prefix("self::") {
        let segs: Vec<&str> = rest.split("::").filter(|s| !s.is_empty()).collect();
        return probe_rust_segments(&current_mod_dir, &segs);
    }

    if clean.starts_with("super::") {
        let mut rest = clean;
        let mut anchor = if is_mod_root {
            from_dir.parent().unwrap_or(from_dir).to_path_buf()
        } else {
            from_dir.to_path_buf()
        };
        let mut first = true;
        while let Some(next) = rest.strip_prefix("super::") {
            if !first {
                anchor = anchor.parent().unwrap_or(&anchor).to_path_buf();
            }
            first = false;
            rest = next;
        }
        let segs: Vec<&str> = rest.split("::").filter(|s| !s.is_empty()).collect();
        if segs.is_empty() {
            for mod_file in ["mod.rs", "lib.rs", "main.rs"] {
                let f = anchor.join(mod_file);
                if f.is_file() {
                    return Some(f);
                }
            }
        }
        return probe_rust_segments(&anchor, &segs);
    }

    if clean.contains("::") {
        let segs: Vec<&str> = clean.split("::").filter(|s| !s.is_empty()).collect();
        if let Some(found) = probe_rust_segments(&current_mod_dir, &segs) {
            return Some(found);
        }
        let crate_src = find_rust_crate_src_dir(root_native, from_dir);
        return probe_rust_segments(&crate_src, &segs);
    }

    // Bare `mod foo`: check `<current_mod_dir>/foo.rs` or `<current_mod_dir>/foo/mod.rs`
    if from_file.extension().and_then(|e| e.to_str()) == Some("rs") {
        return probe_rust_segments(&current_mod_dir, &[clean]);
    }
    None
}

fn resolve_python_module(root_native: &Path, from_dir: &Path, spec: &str) -> Option<PathBuf> {
    // Relative dotted imports: `.foo`, `..bar.baz`
    if spec.starts_with('.') && !spec.starts_with("./") && !spec.starts_with("../") {
        let dots = spec.chars().take_while(|&c| c == '.').count();
        let rest = &spec[dots..];
        let mut base = from_dir.to_path_buf();
        for _ in 1..dots {
            base = base.parent()?.to_path_buf();
        }
        if rest.is_empty() {
            let init = base.join("__init__.py");
            if init.is_file() {
                return Some(init);
            }
            return None;
        }
        let segs: Vec<&str> = rest.split('.').filter(|s| !s.is_empty()).collect();
        for len in (1..=segs.len()).rev() {
            let mut p = base.clone();
            for s in &segs[..len] {
                p.push(s);
            }
            if let Some(found) = probe_candidate_file(&p) {
                return Some(found);
            }
        }
        return None;
    }

    // Absolute dotted Python modules (`pkg.sub.mod`)
    if !spec.contains('/') && !spec.contains('\\') && spec.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '.') {
        let segs: Vec<&str> = spec.split('.').filter(|s| !s.is_empty()).collect();
        if !segs.is_empty() {
            for search_base in [from_dir.to_path_buf(), root_native.to_path_buf(), root_native.join("src")] {
                for len in (1..=segs.len()).rev() {
                    let mut p = search_base.clone();
                    for s in &segs[..len] {
                        p.push(s);
                    }
                    for py_cand in [
                        PathBuf::from(format!("{}.py", p.to_string_lossy())),
                        PathBuf::from(format!("{}.pyi", p.to_string_lossy())),
                        p.join("__init__.py"),
                    ] {
                        if py_cand.is_file() {
                            return Some(py_cand);
                        }
                    }
                }
            }
        }
    }
    None
}

pub fn resolve_import(
    root: &str,
    from_path: &str,
    specifier: &str,
) -> Result<Option<String>, String> {
    let trimmed = specifier.trim().trim_matches(['"', '\'', '`']);
    if trimmed.is_empty()
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("mailto:")
        || trimmed.starts_with("data:")
    {
        return Ok(None);
    }

    // Strip Markdown/URL `#anchor` and `?query` suffixes.
    let clean = trimmed
        .split(['#', '?'])
        .next()
        .unwrap_or(trimmed)
        .trim();
    if clean.is_empty() {
        return Ok(None);
    }

    let root_norm = normalize(root);
    let root_native = native(&root_norm);
    let from_norm = normalize(from_path);
    let from_native = native(&from_norm);
    let from_dir = from_native
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(&root_native);
    let from_ext = ext_lower(&from_norm);

    let finalize = |p: PathBuf| -> Option<String> {
        let canon = std::fs::canonicalize(&p).unwrap_or(p);
        Some(normalize_path(&canon))
    };

    // 1. Explicit relative `./` or `../`
    if clean.starts_with("./") || clean.starts_with("../") || clean == "." || clean == ".." {
        let cand = from_dir.join(clean.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(found) = probe_candidate_file(&cand) {
            return Ok(finalize(found));
        }
    }

    // 2. Workspace-root relative `/foo/bar`
    if let Some(stripped) = clean.strip_prefix('/') {
        let ws_cand = root_native.join(stripped.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(found) = probe_candidate_file(&ws_cand) {
            return Ok(finalize(found));
        }
        let abs_cand = native(clean);
        if let Some(found) = probe_candidate_file(&abs_cand) {
            return Ok(finalize(found));
        }
    }

    // 3. Rust `crate::`, `super::`, `self::`, or `mod` paths
    if clean.contains("::") || from_ext == "rs" {
        if let Some(found) = resolve_rust_module(&root_native, &from_native, from_dir, clean) {
            return Ok(finalize(found));
        }
    }

    // 4. Python dotted / relative module paths
    if from_ext == "py"
        || from_ext == "pyi"
        || (clean.starts_with('.') && !clean.contains('/'))
    {
        if let Some(found) = resolve_python_module(&root_native, from_dir, clean) {
            return Ok(finalize(found));
        }
    }

    // 5. TypeScript / JavaScript `tsconfig.json` `baseUrl` & `paths`
    if let Some(found) = resolve_tsconfig_import(&root_native, from_dir, clean) {
        return Ok(finalize(found));
    }

    // 6. Markdown / relative sibling or workspace-relative fallback
    for base_dir in [from_dir, root_native.as_path()] {
        let cand = base_dir.join(clean.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(found) = probe_candidate_file(&cand) {
            return Ok(finalize(found));
        }
    }

    // 7. Dotted module fallback even when invoked from non-`.py` files
    if clean.contains('.') && !clean.contains('/') {
        if let Some(found) = resolve_python_module(&root_native, from_dir, clean) {
            return Ok(finalize(found));
        }
    }

    Ok(None)
}

// ---------------------------------------------------------------------------
// 4. Workspace Text Search & Atomic Multi-File Replace
// ---------------------------------------------------------------------------

fn glob_to_regex(glob: &str) -> Option<Regex> {
    let g = glob.trim().replace('\\', "/");
    let g = g.trim_start_matches("./");
    if g.is_empty() {
        return None;
    }

    let has_slash = g.contains('/');
    let mut rx = String::new();
    if has_slash {
        rx.push('^');
    } else {
        rx.push_str("(?:^|/)");
    }

    let chars: Vec<char> = g.chars().collect();
    let mut i = 0usize;
    let mut in_brace = false;

    while i < chars.len() {
        let c = chars[i];
        if c == '*' && chars.get(i + 1) == Some(&'*') {
            if chars.get(i + 2) == Some(&'/') {
                rx.push_str("(?:.+/)?");
                i += 3;
            } else {
                rx.push_str(".*");
                i += 2;
            }
            continue;
        }
        match c {
            '*' => rx.push_str("[^/]*"),
            '?' => rx.push_str("[^/]"),
            '{' => {
                in_brace = true;
                rx.push_str("(?:");
            }
            '}' if in_brace => {
                in_brace = false;
                rx.push(')');
            }
            ',' if in_brace => rx.push('|'),
            '.' | '+' | '^' | '$' | '(' | ')' | '[' | ']' | '|' | '\\' => {
                rx.push('\\');
                rx.push(c);
            }
            _ => rx.push(c),
        }
        i += 1;
    }
    if in_brace {
        rx.push(')');
    }
    rx.push('$');

    RegexBuilder::new(&rx)
        .case_insensitive(cfg!(windows))
        .build()
        .ok()
}

struct GlobFilter {
    includes: Vec<Regex>,
    excludes: Vec<Regex>,
}

impl GlobFilter {
    fn from_opts(include_glob: Option<&str>, exclude_glob: Option<&str>) -> Self {
        let mut includes = Vec::new();
        let mut excludes = Vec::new();

        if let Some(inc) = include_glob {
            for part in split_glob_list(inc) {
                if let Some(neg) = part.strip_prefix('!') {
                    if let Some(r) = glob_to_regex(neg) {
                        excludes.push(r);
                    }
                } else if let Some(r) = glob_to_regex(&part) {
                    includes.push(r);
                }
            }
        }
        if let Some(exc) = exclude_glob {
            for part in split_glob_list(exc) {
                let clean = part.strip_prefix('!').unwrap_or(&part);
                if let Some(r) = glob_to_regex(clean) {
                    excludes.push(r);
                }
            }
        }

        Self { includes, excludes }
    }

    fn matches(&self, rel_path: &str) -> bool {
        if !self.includes.is_empty() && !self.includes.iter().any(|r| r.is_match(rel_path)) {
            return false;
        }
        if self.excludes.iter().any(|r| r.is_match(rel_path)) {
            return false;
        }
        true
    }
}

/// Splits comma-separated globs while keeping `{a,b}` brace groups intact.
fn split_glob_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut brace_depth = 0usize;
    for ch in raw.chars() {
        match ch {
            '{' => {
                brace_depth += 1;
                cur.push(ch);
            }
            '}' => {
                brace_depth = brace_depth.saturating_sub(1);
                cur.push(ch);
            }
            ',' if brace_depth == 0 => {
                let t = cur.trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    let t = cur.trim();
    if !t.is_empty() {
        out.push(t.to_string());
    }
    out
}

fn build_query_regex(query: &str, opts: &WorkspaceSearchOpts) -> Result<Regex, String> {
    let base = if opts.regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    let pattern = if opts.whole_word {
        format!(r"\b(?:{base})\b")
    } else {
        base
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!opts.case_sensitive)
        .build()
        .map_err(|e| format!("Invalid search pattern: {e}"))
}

pub fn search_text(
    root: &str,
    query: &str,
    opts: WorkspaceSearchOpts,
) -> Result<WorkspaceSearchResponse, String> {
    if query.is_empty() {
        return Ok(WorkspaceSearchResponse {
            files: Vec::new(),
            total_matches: 0,
            total_files: 0,
            truncated: false,
        });
    }

    let re = build_query_regex(query, &opts)?;
    let filter = GlobFilter::from_opts(opts.include_glob.as_deref(), opts.exclude_glob.as_deref());
    let cap = if opts.limit == 0 { 1_000 } else { opts.limit.min(20_000) };
    let root_norm = normalize(root);
    let can_fast_prefilter = !opts.regex && opts.case_sensitive;

    let rel_files = files::find_bounded(&root_norm, 25_000, 20, Duration::from_millis(3_500));
    let deadline = Instant::now() + Duration::from_millis(6_000);
    let mut file_results = Vec::new();
    let mut total_matches = 0usize;
    let mut truncated = false;

    for (file_i, rel) in rel_files.into_iter().enumerate() {
        if truncated {
            break;
        }
        if file_i & 31 == 0 && Instant::now() >= deadline {
            truncated = true;
            break;
        }
        let rel_norm = rel.replace('\\', "/");
        if !filter.matches(&rel_norm) {
            continue;
        }
        let ext = ext_lower(&rel_norm);
        if is_binary_ext(&ext) {
            continue;
        }
        let full_norm = join_norm(&root_norm, &rel_norm);
        let np = native(&full_norm);
        let Some((_, _, content)) = read_small_text_file(&np) else {
            continue;
        };
        if can_fast_prefilter && !content.contains(query) {
            continue;
        }

        let mut matches_in_file = Vec::new();
        for (line_idx, raw_line) in content.split('\n').enumerate() {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if can_fast_prefilter && !line.contains(query) {
                continue;
            }
            let mut search_from = 0usize;
            while search_from <= line.len() {
                let Some(m) = re.find_at(line, search_from) else {
                    break;
                };
                if m.start() == m.end() {
                    let next = next_char_boundary(line, m.end());
                    if next <= search_from {
                        break;
                    }
                    search_from = next;
                    continue;
                }
                let (col, end_col) = utf16_cols(line, m.start(), m.end());
                matches_in_file.push(WorkspaceSearchMatch {
                    line: line_idx + 1,
                    col,
                    end_col,
                    line_text: clip_chars(line, MAX_LINE_PREVIEW_CHARS),
                });
                total_matches += 1;
                if total_matches >= cap {
                    truncated = true;
                    break;
                }
                search_from = m.end();
            }
            if truncated {
                break;
            }
        }

        if !matches_in_file.is_empty() {
            file_results.push(WorkspaceSearchFileResult {
                path: full_norm,
                rel_path: rel_norm,
                matches: matches_in_file,
            });
        }
    }

    let total_files = file_results.len();
    Ok(WorkspaceSearchResponse {
        files: file_results,
        total_matches,
        total_files,
        truncated,
    })
}

pub fn replace_in_files(
    root: &str,
    query: &str,
    replacement: &str,
    opts: WorkspaceSearchOpts,
    paths: Option<Vec<String>>,
) -> Result<WorkspaceReplaceResult, String> {
    if query.is_empty() {
        return Ok(WorkspaceReplaceResult {
            files_changed: 0,
            replacements: 0,
        });
    }

    let re = build_query_regex(query, &opts)?;
    let filter = GlobFilter::from_opts(opts.include_glob.as_deref(), opts.exclude_glob.as_deref());
    let root_norm = normalize(root);
    let allowed_paths: Option<HashSet<String>> = paths.map(|list| {
        list.into_iter()
            .map(|p| {
                let norm = normalize(&p);
                let full = if Path::new(&p).is_absolute() || (p.len() >= 2 && p.as_bytes()[1] == b':') {
                    norm
                } else {
                    join_norm(&root_norm, &norm)
                };
                path_cmp_key(&full)
            })
            .collect()
    });

    let can_fast_prefilter = !opts.regex && opts.case_sensitive;
    let rel_files = files::find(&root_norm);
    let mut files_changed = 0usize;
    let mut total_replacements = 0usize;

    for rel in rel_files {
        let rel_norm = rel.replace('\\', "/");
        if !filter.matches(&rel_norm) {
            continue;
        }
        let ext = ext_lower(&rel_norm);
        if is_binary_ext(&ext) {
            continue;
        }
        let full_norm = join_norm(&root_norm, &rel_norm);
        if let Some(ref set) = allowed_paths {
            if !set.contains(&path_cmp_key(&full_norm)) {
                continue;
            }
        }

        // `files::read` detects BOM and original EOL (`\r\n` vs `\n` vs `\r`) losslessly!
        let read_res = files::read(&full_norm);
        let Some(text) = read_res.text else {
            continue;
        };
        if text.len() as u64 > MAX_SYMBOL_FILE_BYTES {
            continue;
        }
        if can_fast_prefilter && !text.contains(query) {
            continue;
        }

        // Replace line-by-line so single-line regexes match identically to `search_text`.
        let mut new_lines: Vec<String> = Vec::new();
        let mut file_replacements = 0usize;

        for line in text.split('\n') {
            let line_count = re.find_iter(line).filter(|m| m.start() < m.end()).count();
            if line_count == 0 {
                new_lines.push(line.to_string());
            } else {
                file_replacements += line_count;
                let replaced = if opts.regex {
                    re.replace_all(line, replacement).into_owned()
                } else {
                    re.replace_all(line, NoExpand(replacement)).into_owned()
                };
                new_lines.push(replaced);
            }
        }

        if file_replacements > 0 {
            let next_text = new_lines.join("\n");
            if next_text != text {
                files::write_with_encoding(
                    &full_norm,
                    &next_text,
                    read_res.bom,
                    read_res.eol,
                    read_res.encoding,
                )?;
                files_changed += 1;
                total_replacements += file_replacements;
            }
        }
    }

    Ok(WorkspaceReplaceResult {
        files_changed,
        replacements: total_replacements,
    })
}

// ---------------------------------------------------------------------------
// 5. External Library & Runtime Symbol Introspection (`lookup_external`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct PythonEnvPaths {
    stdlib_dirs: Vec<PathBuf>,
    site_packages_dirs: Vec<PathBuf>,
    python_version: Option<String>,
    discovered_at: Instant,
}

static PYTHON_ENV_CACHE: OnceLock<Mutex<HashMap<String, PythonEnvPaths>>> = OnceLock::new();

fn python_env_cache() -> &'static Mutex<HashMap<String, PythonEnvPaths>> {
    PYTHON_ENV_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn read_bounded_lib_text(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_EXTERNAL_FILE_BYTES {
        return None;
    }
    let buf = std::fs::read(path).ok()?;
    files::decode_text_bytes(&buf, None).map(|d| d.text)
}

fn dedent_doc(raw: &str) -> String {
    let lines: Vec<&str> = raw
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    let min_indent = lines
        .iter()
        .skip(1)
        .filter(|l| !l.trim().is_empty())
        .map(|l| l.len() - l.trim_start().len())
        .min()
        .unwrap_or(0);
    let mut cleaned: Vec<String> = Vec::with_capacity(lines.len());
    for (idx, line) in lines.iter().enumerate() {
        if idx == 0 {
            cleaned.push(line.trim().to_string());
        } else if line.trim().is_empty() {
            cleaned.push(String::new());
        } else {
            let cut = floor_char_boundary(line, min_indent.min(line.len()));
            cleaned.push(line[cut..].trim_end().to_string());
        }
    }
    let joined = cleaned.join("\n").trim().to_string();
    clip_chars(&joined, MAX_EXTERNAL_DOC_CHARS)
}

fn first_doc_summary(doc: &str) -> Option<String> {
    let mut parts = Vec::new();
    for line in doc.lines() {
        let t = line.trim();
        if t.is_empty() {
            if !parts.is_empty() {
                break;
            }
            continue;
        }
        parts.push(t);
        if parts.len() >= 3 {
            break;
        }
    }
    let joined = parts.join(" ");
    if joined.is_empty() {
        None
    } else {
        Some(clip_chars(&joined, 260))
    }
}

fn detect_python_version_near(base_dir: &Path) -> Option<String> {
    // Check `pyvenv.cfg` first (`version = 3.13.2`)
    let cfg = base_dir.join("pyvenv.cfg");
    if let Ok(text) = std::fs::read_to_string(&cfg) {
        for line in text.lines() {
            if let Some((k, v)) = line.split_once('=') {
                if k.trim().eq_ignore_ascii_case("version") {
                    let ver = v.trim();
                    if !ver.is_empty() {
                        return Some(ver.to_string());
                    }
                }
            }
        }
    }
    // Windows `python313.dll` -> `3.13`
    if let Ok(rd) = std::fs::read_dir(base_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if let Some(rest) = name.strip_prefix("python3").and_then(|s| s.strip_suffix(".dll")) {
                if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                    return Some(format!("3.{rest}"));
                }
            }
        }
    }
    // Unix `lib/python3.12`
    if let Ok(rd) = std::fs::read_dir(base_dir.join("lib")) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(rest) = name.strip_prefix("python") {
                if rest.starts_with('3') && rest.contains('.') {
                    return Some(rest.to_string());
                }
            }
        }
    }
    None
}

fn push_python_prefix_dirs(
    prefix: &Path,
    stdlib_dirs: &mut Vec<PathBuf>,
    site_dirs: &mut Vec<PathBuf>,
    version: &mut Option<String>,
) {
    if !prefix.is_dir() {
        return;
    }
    if version.is_none() {
        *version = detect_python_version_near(prefix);
    }
    let add_unique = |target: &mut Vec<PathBuf>, p: PathBuf| {
        if p.is_dir() && !target.contains(&p) {
            target.push(p);
        }
    };
    // Follow `pyvenv.cfg` `home = ...` so a workspace `.venv` also finds its base stdlib `Lib`!
    let cfg = prefix.join("pyvenv.cfg");
    if let Ok(text) = std::fs::read_to_string(&cfg) {
        for line in text.lines() {
            if let Some((k, v)) = line.split_once('=') {
                if k.trim().eq_ignore_ascii_case("home") {
                    let home_dir = PathBuf::from(v.trim());
                    let base = if home_dir.file_name().is_some_and(|n| {
                        let s = n.to_string_lossy();
                        s.eq_ignore_ascii_case("bin") || s.eq_ignore_ascii_case("Scripts")
                    }) {
                        home_dir.parent().unwrap_or(&home_dir).to_path_buf()
                    } else {
                        home_dir
                    };
                    if base != prefix && base.is_dir() {
                        push_python_prefix_dirs(&base, stdlib_dirs, site_dirs, version);
                    }
                }
            }
        }
    }
    // Windows layout: `<prefix>/Lib` and `<prefix>/Lib/site-packages`
    let win_lib = prefix.join("Lib");
    if win_lib.is_dir() {
        add_unique(site_dirs, win_lib.join("site-packages"));
        if win_lib.join("os.py").is_file() || win_lib.join("asyncio").is_dir() {
            add_unique(stdlib_dirs, win_lib);
        }
    }
    // Unix layout: `<prefix>/lib/python3.x` and `<prefix>/lib/python3.x/site-packages`
    let unix_lib = prefix.join("lib");
    if let Ok(rd) = std::fs::read_dir(&unix_lib) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("python3") {
                let p = entry.path();
                add_unique(site_dirs, p.join("site-packages"));
                add_unique(site_dirs, p.join("dist-packages"));
                if p.join("os.py").is_file() || p.join("asyncio").is_dir() {
                    add_unique(stdlib_dirs, p);
                }
            }
        }
    }
}

fn discover_python_env(root_norm: &str) -> PythonEnvPaths {
    let key = path_cmp_key(root_norm);
    {
        let cache = python_env_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get(&key) {
            if entry.discovered_at.elapsed() < RUNTIME_ENV_TTL {
                return entry.clone();
            }
        }
    }

    let mut stdlib_dirs = Vec::new();
    let mut site_dirs = Vec::new();
    let mut version = None;

    let root_native = native(root_norm);
    // 1. Workspace virtualenvs (`.venv`, `venv`, `.env`, `env`)
    if root_native.is_dir() {
        for name in [".venv", "venv", ".env", "env"] {
            push_python_prefix_dirs(&root_native.join(name), &mut stdlib_dirs, &mut site_dirs, &mut version);
        }
    }

    // 2. Active environment variables
    for env_key in ["VIRTUAL_ENV", "CONDA_PREFIX"] {
        if let Some(val) = std::env::var_os(env_key).filter(|v| !v.is_empty()) {
            push_python_prefix_dirs(&PathBuf::from(val), &mut stdlib_dirs, &mut site_dirs, &mut version);
        }
    }
    if let Some(pypath) = std::env::var_os("PYTHONPATH") {
        for d in std::env::split_paths(&pypath) {
            if d.is_dir() && !site_dirs.contains(&d) {
                site_dirs.push(d);
            }
        }
    }

    // 3. `python` / `python3` on PATH (skipping UNC paths)
    if let Some(path_var) = std::env::var_os("PATH") {
        let exe_names: &[&str] = if cfg!(windows) {
            &["python.exe", "python3.exe"]
        } else {
            &["python3", "python"]
        };
        for dir in std::env::split_paths(&path_var) {
            let ds = dir.to_string_lossy();
            if ds.is_empty() || ds.starts_with(r"\\") || ds.starts_with("//") {
                continue;
            }
            for exe in exe_names {
                let cand = dir.join(exe);
                if cand.is_file() {
                    let prefix = if dir.file_name().is_some_and(|n| {
                        let s = n.to_string_lossy();
                        s.eq_ignore_ascii_case("bin") || s.eq_ignore_ascii_case("Scripts")
                    }) {
                        dir.parent().unwrap_or(&dir).to_path_buf()
                    } else {
                        dir.clone()
                    };
                    push_python_prefix_dirs(&prefix, &mut stdlib_dirs, &mut site_dirs, &mut version);
                    break;
                }
            }
        }
    }

    // 4. Common Windows / Unix system Python & Conda roots + user site-packages
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let lp = PathBuf::from(local);
            for sub in ["anaconda3", "miniconda3"] {
                push_python_prefix_dirs(&lp.join(sub), &mut stdlib_dirs, &mut site_dirs, &mut version);
            }
            let py_prog = lp.join("Programs").join("Python");
            if let Ok(rd) = std::fs::read_dir(&py_prog) {
                for e in rd.flatten() {
                    push_python_prefix_dirs(&e.path(), &mut stdlib_dirs, &mut site_dirs, &mut version);
                }
            }
        }
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            let py_roam = PathBuf::from(appdata).join("Python");
            if let Ok(rd) = std::fs::read_dir(&py_roam) {
                for e in rd.flatten() {
                    let sp = e.path().join("site-packages");
                    if sp.is_dir() && !site_dirs.contains(&sp) {
                        site_dirs.push(sp);
                    }
                }
            }
        }
        if let Some(home) = dirs::home_dir() {
            for sub in ["anaconda3", "miniconda3"] {
                push_python_prefix_dirs(&home.join(sub), &mut stdlib_dirs, &mut site_dirs, &mut version);
            }
        }
    }
    #[cfg(not(windows))]
    {
        for base in ["/usr/local", "/usr", "/opt/homebrew"] {
            push_python_prefix_dirs(Path::new(base), &mut stdlib_dirs, &mut site_dirs, &mut version);
        }
        if let Some(home) = dirs::home_dir() {
            for sub in ["anaconda3", "miniconda3"] {
                push_python_prefix_dirs(&home.join(sub), &mut stdlib_dirs, &mut site_dirs, &mut version);
            }
        }
    }

    let env = PythonEnvPaths {
        stdlib_dirs,
        site_packages_dirs: site_dirs,
        python_version: version,
        discovered_at: Instant::now(),
    };
    python_env_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, env.clone());
    env
}

fn pep503_norm(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut prev_sep = false;
    for c in name.chars() {
        if c == '-' || c == '_' || c == '.' {
            if !prev_sep {
                out.push('-');
                prev_sep = true;
            }
        } else {
            out.push(c.to_ascii_lowercase());
            prev_sep = false;
        }
    }
    out
}

#[derive(Debug, Default, Clone)]
struct PyDistMetadata {
    name: Option<String>,
    version: Option<String>,
    summary: Option<String>,
    docs_url: Option<String>,
}

fn find_python_dist_metadata(site_dirs: &[PathBuf], top_pkg: &str) -> PyDistMetadata {
    let want = pep503_norm(top_pkg);
    for dir in site_dirs {
        let Ok(rd) = std::fs::read_dir(dir) else { continue };
        for entry in rd.flatten() {
            let fname = entry.file_name().to_string_lossy().to_string();
            if !fname.ends_with(".dist-info") {
                continue;
            }
            let stem = fname.trim_end_matches(".dist-info");
            let dist_name = stem.split('-').next().unwrap_or(stem);
            let mut matched = pep503_norm(dist_name) == want;
            if !matched {
                // Check `top_level.txt` for packages whose import name differs from dist name (e.g. PIL -> pillow).
                if let Ok(tl) = std::fs::read_to_string(entry.path().join("top_level.txt")) {
                    matched = tl.lines().any(|l| pep503_norm(l.trim()) == want);
                }
            }
            if !matched {
                continue;
            }
            let meta_path = entry.path().join("METADATA");
            let Ok(raw) = std::fs::read_to_string(&meta_path) else {
                continue;
            };
            let mut info = PyDistMetadata::default();
            for line in raw.lines() {
                if line.trim().is_empty() {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    let val = v.trim();
                    if val.is_empty() {
                        continue;
                    }
                    match k.trim().to_ascii_lowercase().as_str() {
                        "name" if info.name.is_none() => info.name = Some(val.to_string()),
                        "version" if info.version.is_none() => info.version = Some(val.to_string()),
                        "summary" if info.summary.is_none() => info.summary = Some(val.to_string()),
                        "home-page" if info.docs_url.is_none() => {
                            if val.starts_with("http://") || val.starts_with("https://") {
                                info.docs_url = Some(val.to_string());
                            }
                        }
                        "project-url" => {
                            if let Some((label, url)) = val.split_once(',') {
                                let ll = label.trim().to_ascii_lowercase();
                                let u = url.trim();
                                if (u.starts_with("http://") || u.starts_with("https://"))
                                    && (ll.contains("doc") || ll.contains("home") || info.docs_url.is_none())
                                {
                                    info.docs_url = Some(u.to_string());
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            return info;
        }
    }
    PyDistMetadata::default()
}

fn resolve_py_module_in_dirs(dirs: &[PathBuf], segments: &[&str]) -> Option<(PathBuf, bool)> {
    if segments.is_empty() {
        return None;
    }
    for dir in dirs {
        let mut base = dir.clone();
        for seg in segments {
            base.push(seg);
        }
        let init_py = base.join("__init__.py");
        if init_py.is_file() {
            return Some((init_py, true));
        }
        let py_file = PathBuf::from(format!("{}.py", base.to_string_lossy()));
        if py_file.is_file() {
            return Some((py_file, false));
        }
        let init_pyi = base.join("__init__.pyi");
        if init_pyi.is_file() {
            return Some((init_pyi, true));
        }
        let pyi_file = PathBuf::from(format!("{}.pyi", base.to_string_lossy()));
        if pyi_file.is_file() {
            return Some((pyi_file, false));
        }
    }
    None
}

fn parse_py_triple_quoted_at(lines: &[&str], start_idx: usize) -> Option<(String, usize)> {
    let first = lines.get(start_idx)?.trim();
    // Strip optional string prefixes (`r`, `u`, `f`, `fr`, `rf`, `b`, etc.)
    let after_prefix = first.trim_start_matches(['r', 'R', 'u', 'U', 'f', 'F', 'b', 'B']);
    let delim = if after_prefix.starts_with("\"\"\"") {
        "\"\"\""
    } else if after_prefix.starts_with("'''") {
        "'''"
    } else {
        return None;
    };
    let rest = &after_prefix[3..];
    if let Some(end_pos) = rest.find(delim) {
        return Some((dedent_doc(&rest[..end_pos]), start_idx + 1));
    }
    let mut parts = vec![rest];
    let mut i = start_idx + 1;
    let limit = (start_idx + 160).min(lines.len());
    while i < limit {
        let line = lines[i];
        if let Some(end_pos) = line.find(delim) {
            parts.push(&line[..end_pos]);
            return Some((dedent_doc(&parts.join("\n")), i + 1));
        }
        parts.push(line);
        i += 1;
    }
    None
}

fn extract_py_module_docstring(lines: &[&str]) -> Option<String> {
    let mut i = 0usize;
    while i < lines.len().min(60) {
        let t = lines[i].trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with("from __future__") {
            i += 1;
            continue;
        }
        if let Some((doc, _)) = parse_py_triple_quoted_at(lines, i) {
            if !doc.is_empty() {
                return Some(doc);
            }
        }
        break;
    }
    None
}

fn extract_py_signature_block(lines: &[&str], def_idx: usize) -> (String, usize) {
    let mut parts: Vec<String> = Vec::new();
    let mut paren_depth: i32 = 0;
    let mut saw_paren = false;
    let mut i = def_idx;
    let limit = (def_idx + 18).min(lines.len());
    while i < limit {
        let t = lines[i].trim();
        if t.is_empty() && i > def_idx {
            break;
        }
        let mut in_sq = false;
        let mut in_dq = false;
        let mut esc = false;
        let mut end_colon = false;
        for ch in t.chars() {
            if in_sq || in_dq {
                if esc {
                    esc = false;
                } else if ch == '\\' {
                    esc = true;
                } else if (in_sq && ch == '\'') || (in_dq && ch == '"') {
                    in_sq = false;
                    in_dq = false;
                }
                continue;
            }
            match ch {
                '#' => break,
                '\'' => in_sq = true,
                '"' => in_dq = true,
                '(' => {
                    paren_depth += 1;
                    saw_paren = true;
                }
                ')' => paren_depth -= 1,
                ':' if paren_depth <= 0 => {
                    end_colon = true;
                    break;
                }
                _ => {}
            }
        }
        let clean = t.split('#').next().unwrap_or(t).trim_end();
        parts.push(clean.to_string());
        if end_colon || (!saw_paren && clean.ends_with(':')) {
            return (
                clip_chars(parts.join(" ").trim_end_matches(':').trim(), 480),
                i + 1,
            );
        }
        i += 1;
    }
    (
        clip_chars(parts.join(" ").trim_end_matches(':').trim(), 480),
        (def_idx + 1).min(lines.len()),
    )
}

fn extract_py_all_exports(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let Some(pos) = text.find("__all__") else {
        return out;
    };
    let tail = &text[pos..];
    let Some(eq) = tail.find('=') else { return out };
    let after_eq = tail[eq + 1..].trim_start();
    let (open_ch, close_ch) = if after_eq.starts_with('[') {
        ('[', ']')
    } else if after_eq.starts_with('(') {
        ('(', ')')
    } else {
        return out;
    };
    let _ = open_ch;
    let body = &after_eq[1..];
    let Some(close) = body.find(close_ch) else {
        return out;
    };
    let inside = &body[..close];
    let mut chars = inside.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\'' || c == '"' {
            let quote = c;
            let mut item = String::new();
            for nc in chars.by_ref() {
                if nc == quote {
                    break;
                }
                item.push(nc);
            }
            let trimmed = item.trim();
            if !trimmed.is_empty() && !out.iter().any(|x| x == trimmed) {
                out.push(trimmed.to_string());
                if out.len() >= MAX_EXTERNAL_MEMBERS {
                    break;
                }
            }
        }
    }
    out
}

#[derive(Debug)]
struct PyImportBinding {
    from_module: String,
    original_name: String,
    local_name: String,
}

fn parse_py_reexports(text: &str) -> (Vec<PyImportBinding>, Vec<String>) {
    let mut bindings = Vec::new();
    let mut star_modules = Vec::new();
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let mut i = 0usize;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        if let Some(rest) = strip_leading_kw(trimmed, "from") {
            let mut stmt = rest.to_string();
            if rest.contains('(') && !rest.contains(')') {
                let mut j = i + 1;
                while j < lines.len().min(i + 40) {
                    stmt.push(' ');
                    stmt.push_str(lines[j].trim());
                    if lines[j].contains(')') {
                        i = j;
                        break;
                    }
                    j += 1;
                }
            }
            if let Some((mod_part, imp_part)) = stmt.split_once(" import ") {
                let mod_name = mod_part.trim().to_string();
                let clean_imp = imp_part
                    .split('#')
                    .next()
                    .unwrap_or(imp_part)
                    .trim()
                    .trim_start_matches('(')
                    .trim_end_matches(')');
                if clean_imp.trim() == "*" {
                    if !star_modules.contains(&mod_name) {
                        star_modules.push(mod_name);
                    }
                } else {
                    for piece in clean_imp.split(',') {
                        let p = piece.split('#').next().unwrap_or(piece).trim();
                        if p.is_empty() {
                            continue;
                        }
                        if let Some((orig, alias)) = p.split_once(" as ") {
                            let o = orig.trim();
                            let a = alias.trim();
                            if !o.is_empty() && !a.is_empty() {
                                bindings.push(PyImportBinding {
                                    from_module: mod_name.clone(),
                                    original_name: o.to_string(),
                                    local_name: a.to_string(),
                                });
                            }
                        } else if parse_ident_prefix(p) == Some(p) {
                            bindings.push(PyImportBinding {
                                from_module: mod_name.clone(),
                                original_name: p.to_string(),
                                local_name: p.to_string(),
                            });
                        }
                    }
                }
            }
        }
        i += 1;
    }
    (bindings, star_modules)
}

fn resolve_py_relative_target(
    current_file: &Path,
    from_module: &str,
    search_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if from_module.starts_with('.') {
        let dots = from_module.chars().take_while(|&c| c == '.').count();
        let rest = &from_module[dots..];
        let mut base = current_file.parent()?.to_path_buf();
        for _ in 1..dots {
            base = base.parent()?.to_path_buf();
        }
        if rest.is_empty() {
            let init = base.join("__init__.py");
            return init.is_file().then_some(init);
        }
        let segs: Vec<&str> = rest.split('.').filter(|s| !s.is_empty()).collect();
        return resolve_py_module_in_dirs(&[base], &segs).map(|(p, _)| p);
    }
    let segs: Vec<&str> = from_module.split('.').filter(|s| !s.is_empty()).collect();
    resolve_py_module_in_dirs(search_dirs, &segs).map(|(p, _)| p)
}

struct PyDefInfo {
    kind: String,
    signature: String,
    doc: Option<String>,
    members: Vec<ExternalSymbolMember>,
    line: usize,
}

struct ResolvedPyDef {
    file: PathBuf,
    def: PyDefInfo,
}

fn find_py_definition_in_file(file_path: &Path, symbol: &str) -> Option<PyDefInfo> {
    let text = read_bounded_lib_text(file_path)?;
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();

    for (idx, &raw_line) in lines.iter().enumerate() {
        let indent = raw_line.len() - raw_line.trim_start().len();
        if indent != 0 {
            continue;
        }
        let trimmed = raw_line.trim();
        let cur = strip_leading_kw(trimmed, "async").unwrap_or(trimmed);

        if let Some(r) = strip_leading_kw(cur, "def") {
            if parse_ident_prefix(r) == Some(symbol) {
                let (sig, body_start) = extract_py_signature_block(&lines, idx);
                let mut k = body_start;
                while k < lines.len() && lines[k].trim().is_empty() {
                    k += 1;
                }
                let doc = parse_py_triple_quoted_at(&lines, k).map(|(d, _)| d);
                return Some(PyDefInfo {
                    kind: "function".into(),
                    signature: sig,
                    doc,
                    members: Vec::new(),
                    line: idx + 1,
                });
            }
        } else if let Some(r) = strip_leading_kw(trimmed, "class") {
            if parse_ident_prefix(r) == Some(symbol) {
                let (mut sig, body_start) = extract_py_signature_block(&lines, idx);
                let mut k = body_start;
                while k < lines.len() && lines[k].trim().is_empty() {
                    k += 1;
                }
                let doc = parse_py_triple_quoted_at(&lines, k).map(|(d, _)| d);

                // Extract class methods and `__init__` signature
                let mut members = Vec::new();
                let mut m = body_start;
                while m < lines.len() && members.len() < MAX_EXTERNAL_MEMBERS {
                    let ml = lines[m];
                    let mt = ml.trim();
                    if mt.is_empty() || mt.starts_with('#') {
                        m += 1;
                        continue;
                    }
                    let mindent = ml.len() - ml.trim_start().len();
                    if mindent == 0 {
                        break;
                    }
                    let mcur = strip_leading_kw(mt, "async").unwrap_or(mt);
                    if let Some(mr) = strip_leading_kw(mcur, "def") {
                        if let Some(mname) = parse_ident_prefix(mr) {
                            let (msig, mbody) = extract_py_signature_block(&lines, m);
                            if mname == "__init__" && sig.len() < 300 {
                                sig = format!("{sig}\n  {msig}");
                            }
                            if !mname.starts_with('_') || mname == "__init__" {
                                let mut dk = mbody;
                                while dk < lines.len() && lines[dk].trim().is_empty() {
                                    dk += 1;
                                }
                                let msum = parse_py_triple_quoted_at(&lines, dk)
                                    .and_then(|(d, _)| first_doc_summary(&d));
                                members.push(ExternalSymbolMember {
                                    name: mname.to_string(),
                                    kind: "method".into(),
                                    signature: Some(msig),
                                    summary: msum,
                                    line: Some(m + 1),
                                });
                            }
                        }
                    }
                    m += 1;
                }
                return Some(PyDefInfo {
                    kind: "class".into(),
                    signature: sig,
                    doc,
                    members,
                    line: idx + 1,
                });
            }
        } else if let Some(name) = parse_ident_prefix(trimmed) {
            if name == symbol {
                let after = trimmed[name.len()..].trim_start();
                let is_assign = (after.starts_with('=') && !after.starts_with("=="))
                    || (after.starts_with(':') && !after.starts_with("::"));
                if is_assign {
                    let is_upper = name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
                    let kind = if is_upper { "constant" } else { "variable" };
                    let doc = extract_preceding_doc(&lines, idx, "py");
                    return Some(PyDefInfo {
                        kind: kind.into(),
                        signature: clean_signature(raw_line),
                        doc,
                        members: Vec::new(),
                        line: idx + 1,
                    });
                }
            }
        }
    }
    None
}

fn lookup_python_symbol_with_reexports(
    start_file: &Path,
    symbol: &str,
    search_dirs: &[PathBuf],
    depth: usize,
    visited: &mut HashSet<PathBuf>,
) -> Option<ResolvedPyDef> {
    if depth > 3 || !visited.insert(start_file.to_path_buf()) {
        return None;
    }
    if let Some(def) = find_py_definition_in_file(start_file, symbol) {
        return Some(ResolvedPyDef {
            file: start_file.to_path_buf(),
            def,
        });
    }
    let text = read_bounded_lib_text(start_file)?;
    let (bindings, star_modules) = parse_py_reexports(&text);

    // 1. Direct re-export `from .sub import Symbol` (or alias)
    for b in &bindings {
        if b.local_name == symbol {
            if let Some(target_file) = resolve_py_relative_target(start_file, &b.from_module, search_dirs) {
                if let Some(found) = lookup_python_symbol_with_reexports(
                    &target_file,
                    &b.original_name,
                    search_dirs,
                    depth + 1,
                    visited,
                ) {
                    return Some(found);
                }
            }
        }
    }

    // 2. Wildcard re-exports `from .runners import *` (bounded to first 16 submodules)
    for star_mod in star_modules.iter().take(16) {
        if let Some(target_file) = resolve_py_relative_target(start_file, star_mod, search_dirs) {
            if let Some(found) = lookup_python_symbol_with_reexports(
                &target_file,
                symbol,
                search_dirs,
                depth + 1,
                visited,
            ) {
                return Some(found);
            }
        }
    }
    None
}

fn collect_py_module_members(
    file_path: &Path,
    text: &str,
    search_dirs: &[PathBuf],
) -> Vec<ExternalSymbolMember> {
    let mut members: Vec<ExternalSymbolMember> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let local_syms = extract_python_symbols(&lines, "py");

    // 1. Top-level definitions in this file
    for sym in &local_syms {
        if sym.exported && seen.insert(sym.name.clone()) {
            members.push(ExternalSymbolMember {
                name: sym.name.clone(),
                kind: sym.kind.clone(),
                signature: Some(sym.signature.clone()),
                summary: sym.doc.as_deref().and_then(first_doc_summary),
                line: Some(sym.line),
            });
            if members.len() >= MAX_EXTERNAL_MEMBERS {
                return members;
            }
        }
    }

    // 2. Explicit `__all__` and `from .sub import ...` re-exports
    let all_names = extract_py_all_exports(text);
    let (bindings, _) = parse_py_reexports(text);

    for name in all_names {
        if !seen.insert(name.clone()) {
            continue;
        }
        let mut resolved_sig = None;
        let mut resolved_kind = "symbol".to_string();
        let mut resolved_sum = None;
        let mut resolved_line = None;
        if let Some(b) = bindings.iter().find(|b| b.local_name == name) {
            if let Some(target) = resolve_py_relative_target(file_path, &b.from_module, search_dirs) {
                if let Some(info) = find_py_definition_in_file(&target, &b.original_name) {
                    resolved_kind = info.kind;
                    resolved_sig = Some(info.signature);
                    resolved_sum = info.doc.as_deref().and_then(first_doc_summary);
                    resolved_line = Some(info.line);
                }
            }
        }
        members.push(ExternalSymbolMember {
            name,
            kind: resolved_kind,
            signature: resolved_sig,
            summary: resolved_sum,
            line: resolved_line,
        });
        if members.len() >= MAX_EXTERNAL_MEMBERS {
            return members;
        }
    }

    for b in bindings {
        if !b.local_name.starts_with('_') && seen.insert(b.local_name.clone()) {
            members.push(ExternalSymbolMember {
                name: b.local_name,
                kind: "symbol".into(),
                signature: Some(format!("from {} import {}", b.from_module, b.original_name)),
                summary: None,
                line: None,
            });
            if members.len() >= MAX_EXTERNAL_MEMBERS {
                break;
            }
        }
    }
    members
}

fn lookup_python_external(
    root_norm: &str,
    module: &str,
    symbol: Option<&str>,
) -> Option<ExternalSymbolDoc> {
    let env = discover_python_env(root_norm);
    let clean_mod = module.trim().trim_matches('.');
    if clean_mod.is_empty() {
        return None;
    }
    let segs: Vec<&str> = clean_mod.split('.').filter(|s| !s.is_empty()).collect();
    if segs.is_empty() {
        return None;
    }
    let top_pkg = segs[0];

    let mut all_dirs = Vec::with_capacity(env.site_packages_dirs.len() + env.stdlib_dirs.len());
    all_dirs.extend(env.site_packages_dirs.iter().cloned());
    all_dirs.extend(env.stdlib_dirs.iter().cloned());

    // Prefer site-packages for third-party packages and stdlib for stdlib packages.
    let (resolved_file, is_pkg, is_stdlib) = if let Some((p, pkg)) = resolve_py_module_in_dirs(&env.stdlib_dirs, &segs) {
        (p, pkg, true)
    } else if let Some((p, pkg)) = resolve_py_module_in_dirs(&env.site_packages_dirs, &segs) {
        (p, pkg, false)
    } else {
        return None;
    };

    let dist = if is_stdlib {
        PyDistMetadata {
            name: Some(top_pkg.to_string()),
            version: env.python_version.clone(),
            summary: None,
            docs_url: Some(format!("https://docs.python.org/3/library/{top_pkg}.html")),
        }
    } else {
        find_python_dist_metadata(&env.site_packages_dirs, top_pkg)
    };
    let source_label = if is_stdlib {
        "Python stdlib"
    } else {
        "site-packages"
    };

    if let Some(sym) = symbol.map(str::trim).filter(|s| !s.is_empty()) {
        // Check if `module.symbol` is itself a submodule first.
        let mut sub_segs = segs.clone();
        sub_segs.push(sym);
        let sub_dirs = if is_stdlib {
            &env.stdlib_dirs
        } else {
            &env.site_packages_dirs
        };
        if let Some((sub_file, sub_pkg)) = resolve_py_module_in_dirs(sub_dirs, &sub_segs) {
            let text = read_bounded_lib_text(&sub_file).unwrap_or_default();
            let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
            let doc = extract_py_module_docstring(&lines);
            let summary = doc.as_deref().and_then(first_doc_summary);
            let members = collect_py_module_members(&sub_file, &text, &all_dirs);
            let qname = format!("{clean_mod}.{sym}");
            return Some(ExternalSymbolDoc {
                name: sym.to_string(),
                qualified_name: qname.clone(),
                kind: if sub_pkg { "package" } else { "module" }.into(),
                language: "python".into(),
                source_label: source_label.into(),
                package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
                version: dist.version,
                signature: Some(format!("module {qname}")),
                summary,
                doc,
                members,
                source_path: Some(normalize_path(&sub_file)),
                line: Some(1),
                docs_url: dist.docs_url,
            });
        }

        let mut visited = HashSet::new();
        if let Some(resolved) =
            lookup_python_symbol_with_reexports(&resolved_file, sym, &all_dirs, 0, &mut visited)
        {
            let summary = resolved.def.doc.as_deref().and_then(first_doc_summary);
            return Some(ExternalSymbolDoc {
                name: sym.to_string(),
                qualified_name: format!("{clean_mod}.{sym}"),
                kind: resolved.def.kind,
                language: "python".into(),
                source_label: source_label.into(),
                package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
                version: dist.version,
                signature: Some(resolved.def.signature),
                summary,
                doc: resolved.def.doc,
                members: resolved.def.members,
                source_path: Some(normalize_path(&resolved.file)),
                line: Some(resolved.def.line),
                docs_url: dist.docs_url,
            });
        }
        return None;
    }

    let text = read_bounded_lib_text(&resolved_file).unwrap_or_default();
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let doc = extract_py_module_docstring(&lines).or_else(|| dist.summary.clone());
    let summary = doc
        .as_deref()
        .and_then(first_doc_summary)
        .or_else(|| dist.summary.clone());
    let members = collect_py_module_members(&resolved_file, &text, &all_dirs);

    Some(ExternalSymbolDoc {
        name: segs.last().copied().unwrap_or(clean_mod).to_string(),
        qualified_name: clean_mod.to_string(),
        kind: if is_pkg { "package" } else { "module" }.into(),
        language: "python".into(),
        source_label: source_label.into(),
        package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
        version: dist.version,
        signature: Some(format!("module {clean_mod}")),
        summary,
        doc,
        members,
        source_path: Some(normalize_path(&resolved_file)),
        line: Some(1),
        docs_url: dist.docs_url,
    })
}

fn split_npm_pkg_and_subpath(spec: &str) -> (&str, Option<&str>) {
    let trimmed = spec.trim().trim_matches(['"', '\'', '`']);
    if let Some(rest) = trimmed.strip_prefix('@') {
        let mut parts = rest.splitn(3, '/');
        if let (Some(scope), Some(name)) = (parts.next(), parts.next()) {
            let pkg_len = 1 + scope.len() + 1 + name.len();
            let sub = parts.next().filter(|s| !s.is_empty());
            return (&trimmed[..pkg_len], sub);
        }
        return (trimmed, None);
    }
    match trimmed.split_once('/') {
        Some((pkg, sub)) if !sub.is_empty() => (pkg, Some(sub)),
        _ => (trimmed, None),
    }
}

fn mangle_types_pkg(pkg: &str) -> String {
    if let Some(rest) = pkg.strip_prefix('@') {
        rest.replace('/', "__")
    } else {
        pkg.to_string()
    }
}

fn find_node_module_dir(root_native: &Path, from_path: Option<&str>, pkg: &str) -> Option<(PathBuf, bool)> {
    let start_dir = from_path
        .map(|p| native(&normalize(p)))
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| root_native.to_path_buf());

    let pkg_rel = pkg.replace('/', std::path::MAIN_SEPARATOR_STR);
    let types_rel = format!("@types{}{}", std::path::MAIN_SEPARATOR, mangle_types_pkg(pkg));

    let mut cur = Some(start_dir.as_path());
    let mut hops = 0usize;
    while let Some(dir) = cur {
        let nm = dir.join("node_modules");
        let direct = nm.join(&pkg_rel);
        if direct.is_dir() {
            return Some((direct, false));
        }
        let types_dir = nm.join(&types_rel);
        if types_dir.is_dir() {
            return Some((types_dir, true));
        }
        hops += 1;
        if hops > 8 {
            break;
        }
        cur = dir.parent();
    }
    None
}

fn resolve_ts_dts_entry(pkg_dir: &Path, pkg_json: Option<&Value>, subpath: Option<&str>) -> Option<PathBuf> {
    if let Some(sub) = subpath {
        let cand = pkg_dir.join(sub.replace('/', std::path::MAIN_SEPARATOR_STR));
        for ext in [".d.ts", ".ts", ".js", ".mjs"] {
            let p = PathBuf::from(format!("{}{ext}", cand.to_string_lossy()));
            if p.is_file() {
                return Some(p);
            }
        }
        for idx in ["index.d.ts", "index.ts", "index.js"] {
            let p = cand.join(idx);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(val) = pkg_json {
        for field_key in ["types", "typings", "main", "module"] {
            if let Some(rel) = val.get(field_key).and_then(|v| v.as_str()) {
                let p = pkg_dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
                if p.is_file() {
                    return Some(p);
                }
                if let Some(found) = probe_candidate_file(&p) {
                    return Some(found);
                }
            }
        }
    }
    for default_name in ["index.d.ts", "dist/index.d.ts", "lib/index.d.ts", "index.js"] {
        let p = pkg_dir.join(default_name.replace('/', std::path::MAIN_SEPARATOR_STR));
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn lookup_js_ts_external(
    root_norm: &str,
    from_path: Option<&str>,
    module: &str,
    symbol: Option<&str>,
    language: &str,
) -> Option<ExternalSymbolDoc> {
    let (pkg, subpath) = split_npm_pkg_and_subpath(module);
    if pkg.is_empty() || pkg.starts_with('.') {
        return None;
    }
    let root_native = native(root_norm);
    let (pkg_dir, is_types_pkg) = find_node_module_dir(&root_native, from_path, pkg)?;
    let pkg_json: Option<Value> = std::fs::read_to_string(pkg_dir.join("package.json"))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok());

    let version = pkg_json
        .as_ref()
        .and_then(|v| v.get("version"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let description = pkg_json
        .as_ref()
        .and_then(|v| v.get("description"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let docs_url = pkg_json
        .as_ref()
        .and_then(|v| v.get("homepage").and_then(|h| h.as_str()))
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
        .map(String::from);

    // Check companion `@types` package if main package has no `.d.ts`
    let mut entry_file = resolve_ts_dts_entry(&pkg_dir, pkg_json.as_ref(), subpath);
    let mut source_label = if is_types_pkg { "@types" } else { "node_modules" };
    if !is_types_pkg
        && entry_file
            .as_ref()
            .is_none_or(|p| !p.to_string_lossy().ends_with(".d.ts"))
    {
        if let Some(nm_parent) = pkg_dir.parent() {
            let nm_dir = if pkg.starts_with('@') {
                nm_parent.parent().unwrap_or(nm_parent)
            } else {
                nm_parent
            };
            let types_dir = nm_dir.join("@types").join(mangle_types_pkg(pkg));
            if types_dir.is_dir() {
                let tjson: Option<Value> = std::fs::read_to_string(types_dir.join("package.json"))
                    .ok()
                    .and_then(|raw| serde_json::from_str(&raw).ok());
                if let Some(t_entry) = resolve_ts_dts_entry(&types_dir, tjson.as_ref(), subpath) {
                    entry_file = Some(t_entry);
                    source_label = "@types";
                }
            }
        }
    }

    let entry_path = entry_file?;
    let text = read_bounded_lib_text(&entry_path).unwrap_or_default();
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let syms = extract_ts_js_symbols(&lines, "ts");

    if let Some(sym) = symbol.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = syms.iter().find(|s| s.name == sym) {
            return Some(ExternalSymbolDoc {
                name: found.name.clone(),
                qualified_name: format!("{module}.{sym}"),
                kind: found.kind.clone(),
                language: language.to_string(),
                source_label: source_label.into(),
                package_name: Some(pkg.to_string()),
                version,
                signature: Some(found.signature.clone()),
                summary: found.doc.as_deref().and_then(first_doc_summary),
                doc: found.doc.clone(),
                members: Vec::new(),
                source_path: Some(normalize_path(&entry_path)),
                line: Some(found.line),
                docs_url,
            });
        }
        // 1-hop `export * from './...'` / `export { sym } from './...'`
        let entry_dir = entry_path.parent().unwrap_or(&pkg_dir);
        for line in &lines {
            let t = line.trim();
            if t.starts_with("export ") && t.contains(" from ") {
                if let Some((_, rhs)) = t.split_once(" from ") {
                    let rel = rhs.trim().trim_end_matches(';').trim_matches(['"', '\'']);
                    if rel.starts_with('.') {
                        let cand = entry_dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
                        if let Some(sub_file) = probe_candidate_file(&cand) {
                            if let Some(sub_txt) = read_bounded_lib_text(&sub_file) {
                                let sub_lines: Vec<&str> = sub_txt.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
                                let sub_syms = extract_ts_js_symbols(&sub_lines, "ts");
                                if let Some(found) = sub_syms.iter().find(|s| s.name == sym) {
                                    return Some(ExternalSymbolDoc {
                                        name: found.name.clone(),
                                        qualified_name: format!("{module}.{sym}"),
                                        kind: found.kind.clone(),
                                        language: language.to_string(),
                                        source_label: source_label.into(),
                                        package_name: Some(pkg.to_string()),
                                        version,
                                        signature: Some(found.signature.clone()),
                                        summary: found.doc.as_deref().and_then(first_doc_summary),
                                        doc: found.doc.clone(),
                                        members: Vec::new(),
                                        source_path: Some(normalize_path(&sub_file)),
                                        line: Some(found.line),
                                        docs_url,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
        return None;
    }

    let members: Vec<ExternalSymbolMember> = syms
        .iter()
        .filter(|s| s.exported)
        .take(MAX_EXTERNAL_MEMBERS)
        .map(|s| ExternalSymbolMember {
            name: s.name.clone(),
            kind: s.kind.clone(),
            signature: Some(s.signature.clone()),
            summary: s.doc.as_deref().and_then(first_doc_summary),
            line: Some(s.line),
        })
        .collect();

    Some(ExternalSymbolDoc {
        name: module.to_string(),
        qualified_name: module.to_string(),
        kind: "package".into(),
        language: language.to_string(),
        source_label: source_label.into(),
        package_name: Some(pkg.to_string()),
        version,
        signature: Some(format!("module \"{module}\"")),
        summary: description.clone(),
        doc: description,
        members,
        source_path: Some(normalize_path(&entry_path)),
        line: Some(1),
        docs_url,
    })
}

fn find_rust_sysroot_library(crate_name: &str) -> Option<PathBuf> {
    if let Some(src) = std::env::var_os("RUST_SRC_PATH").filter(|v| !v.is_empty()) {
        let cand = PathBuf::from(src).join(crate_name).join("src");
        if cand.is_dir() {
            return Some(cand);
        }
    }
    let home = dirs::home_dir()?;
    let toolchains = home.join(".rustup").join("toolchains");
    let rd = std::fs::read_dir(&toolchains).ok()?;
    for entry in rd.flatten() {
        let cand = entry
            .path()
            .join("lib")
            .join("rustlib")
            .join("src")
            .join("rust")
            .join("library")
            .join(crate_name)
            .join("src");
        if cand.is_dir() {
            return Some(cand);
        }
    }
    None
}

struct CargoCrateInfo {
    src_dir: PathBuf,
    version: Option<String>,
    description: Option<String>,
    docs_url: Option<String>,
}

fn find_cargo_registry_crate(crate_name: &str) -> Option<CargoCrateInfo> {
    let cargo_home = std::env::var_os("CARGO_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".cargo")))?;
    let reg_src = cargo_home.join("registry").join("src");
    let prefix_dash = format!("{}-", crate_name.replace('_', "-"));
    let prefix_under = format!("{crate_name}-");
    let mut best: Option<(String, PathBuf)> = None;

    for idx_dir in std::fs::read_dir(&reg_src).ok()?.flatten() {
        let Ok(crates_rd) = std::fs::read_dir(idx_dir.path()) else {
            continue;
        };
        for cdir in crates_rd.flatten() {
            let fname = cdir.file_name().to_string_lossy().to_string();
            let ver = fname
                .strip_prefix(&prefix_dash)
                .or_else(|| fname.strip_prefix(&prefix_under));
            if let Some(v) = ver {
                if v.chars().next().is_some_and(|c| c.is_ascii_digit())
                    && cdir.path().join("src").is_dir()
                    && best.as_ref().is_none_or(|(bv, _)| v > bv.as_str())
                {
                    best = Some((v.to_string(), cdir.path()));
                }
            }
        }
    }

    let (ver, crate_dir) = best?;
    let mut desc = None;
    let mut docs_url = None;
    if let Ok(toml_raw) = std::fs::read_to_string(crate_dir.join("Cargo.toml")) {
        for line in toml_raw.lines() {
            let t = line.trim();
            if let Some((k, v)) = t.split_once('=') {
                let val = v.trim().trim_matches('"');
                match k.trim() {
                    "description" if desc.is_none() && !val.is_empty() => desc = Some(val.to_string()),
                    "documentation" | "homepage" if docs_url.is_none() && val.starts_with("http") => {
                        docs_url = Some(val.to_string());
                    }
                    _ => {}
                }
            }
        }
    }
    Some(CargoCrateInfo {
        src_dir: crate_dir.join("src"),
        version: Some(ver),
        description: desc,
        docs_url,
    })
}

fn lookup_rust_external(module: &str, symbol: Option<&str>) -> Option<ExternalSymbolDoc> {
    let segs: Vec<&str> = module.trim().split("::").filter(|s| !s.is_empty()).collect();
    let &crate_name = segs.first()?;
    let (src_dir, source_label, version, desc, docs_url) =
        if matches!(crate_name, "std" | "core" | "alloc") {
            let d = find_rust_sysroot_library(crate_name)?;
            (
                d,
                "Rust std",
                None,
                None,
                Some(format!("https://doc.rust-lang.org/{crate_name}/")),
            )
        } else {
            let info = find_cargo_registry_crate(crate_name)?;
            let doc_link = info
                .docs_url
                .or_else(|| Some(format!("https://docs.rs/{crate_name}")));
            (
                info.src_dir,
                "crates.io",
                info.version,
                info.description,
                doc_link,
            )
        };

    let target_file = if segs.len() > 1 {
        probe_rust_segments(&src_dir, &segs[1..]).unwrap_or_else(|| src_dir.join("lib.rs"))
    } else {
        src_dir.join("lib.rs")
    };
    let text = read_bounded_lib_text(&target_file)?;
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let syms = extract_rust_symbols(&lines, "rs");

    if let Some(sym) = symbol.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = syms.iter().find(|s| s.name == sym) {
            return Some(ExternalSymbolDoc {
                name: found.name.clone(),
                qualified_name: format!("{module}::{sym}"),
                kind: found.kind.clone(),
                language: "rust".into(),
                source_label: source_label.into(),
                package_name: Some(crate_name.to_string()),
                version,
                signature: Some(found.signature.clone()),
                summary: found.doc.as_deref().and_then(first_doc_summary),
                doc: found.doc.clone(),
                members: Vec::new(),
                source_path: Some(normalize_path(&target_file)),
                line: Some(found.line),
                docs_url,
            });
        }
        return None;
    }

    // Collect `//!` crate/module inner doc comments
    let mod_doc: String = lines
        .iter()
        .take(60)
        .filter_map(|l| l.trim().strip_prefix("//!").map(|r| r.trim()))
        .collect::<Vec<_>>()
        .join("\n");
    let doc = if !mod_doc.trim().is_empty() {
        Some(clip_chars(mod_doc.trim(), MAX_EXTERNAL_DOC_CHARS))
    } else {
        desc
    };
    let members = syms
        .iter()
        .filter(|s| s.exported)
        .take(MAX_EXTERNAL_MEMBERS)
        .map(|s| ExternalSymbolMember {
            name: s.name.clone(),
            kind: s.kind.clone(),
            signature: Some(s.signature.clone()),
            summary: s.doc.as_deref().and_then(first_doc_summary),
            line: Some(s.line),
        })
        .collect();

    Some(ExternalSymbolDoc {
        name: segs.last().copied().unwrap_or(crate_name).to_string(),
        qualified_name: module.to_string(),
        kind: "module".into(),
        language: "rust".into(),
        source_label: source_label.into(),
        package_name: Some(crate_name.to_string()),
        version,
        signature: Some(format!("crate {module}")),
        summary: doc.as_deref().and_then(first_doc_summary),
        doc,
        members,
        source_path: Some(normalize_path(&target_file)),
        line: Some(1),
        docs_url,
    })
}

fn find_go_pkg_dir(module: &str) -> Option<(PathBuf, &'static str)> {
    let rel = module.trim().trim_matches('"').replace('/', std::path::MAIN_SEPARATOR_STR);
    if rel.is_empty() {
        return None;
    }
    let mut goroot_cands = Vec::new();
    if let Some(gr) = std::env::var_os("GOROOT").filter(|v| !v.is_empty()) {
        goroot_cands.push(PathBuf::from(gr));
    }
    if cfg!(windows) {
        goroot_cands.push(PathBuf::from(r"C:\Program Files\Go"));
    } else {
        goroot_cands.push(PathBuf::from("/usr/local/go"));
        goroot_cands.push(PathBuf::from("/opt/homebrew/opt/go/libexec"));
    }
    for gr in goroot_cands {
        let p = gr.join("src").join(&rel);
        if p.is_dir() {
            return Some((p, "Go stdlib"));
        }
    }
    let modcache = std::env::var_os("GOMODCACHE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("GOPATH")
                .filter(|v| !v.is_empty())
                .map(|g| PathBuf::from(g).join("pkg").join("mod"))
        })
        .or_else(|| dirs::home_dir().map(|h| h.join("go").join("pkg").join("mod")))?;
    let direct = modcache.join(&rel);
    if direct.is_dir() {
        return Some((direct, "GOMODCACHE"));
    }
    None
}

fn lookup_go_external(module: &str, symbol: Option<&str>) -> Option<ExternalSymbolDoc> {
    let clean_mod = module.trim().trim_matches('"');
    let (pkg_dir, source_label) = find_go_pkg_dir(clean_mod)?;
    let mut go_files: Vec<PathBuf> = std::fs::read_dir(&pkg_dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension().is_some_and(|e| e == "go")
                && !p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.ends_with("_test.go"))
        })
        .collect();
    go_files.sort();
    let docs_url = Some(format!("https://pkg.go.dev/{clean_mod}"));

    if let Some(sym) = symbol.map(str::trim).filter(|s| !s.is_empty()) {
        for f in &go_files {
            let Some(text) = read_bounded_lib_text(f) else { continue };
            let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
            let syms = extract_go_symbols(&lines, "go");
            if let Some(found) = syms.iter().find(|s| s.name == sym) {
                return Some(ExternalSymbolDoc {
                    name: found.name.clone(),
                    qualified_name: format!("{clean_mod}.{sym}"),
                    kind: found.kind.clone(),
                    language: "go".into(),
                    source_label: source_label.into(),
                    package_name: Some(clean_mod.to_string()),
                    version: None,
                    signature: Some(found.signature.clone()),
                    summary: found.doc.as_deref().and_then(first_doc_summary),
                    doc: found.doc.clone(),
                    members: Vec::new(),
                    source_path: Some(normalize_path(f)),
                    line: Some(found.line),
                    docs_url,
                });
            }
        }
        return None;
    }

    let mut pkg_doc = None;
    let mut primary_file = go_files.first().cloned();
    let mut members = Vec::new();
    for f in go_files.iter().take(24) {
        let Some(text) = read_bounded_lib_text(f) else { continue };
        let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
        if pkg_doc.is_none() {
            if let Some(pkg_idx) = lines.iter().position(|l| l.trim().starts_with("package ")) {
                if let Some(d) = extract_preceding_doc(&lines, pkg_idx, "go") {
                    pkg_doc = Some(d);
                    primary_file = Some(f.clone());
                }
            }
        }
        for s in extract_go_symbols(&lines, "go") {
            if s.exported && members.len() < MAX_EXTERNAL_MEMBERS {
                members.push(ExternalSymbolMember {
                    name: s.name,
                    kind: s.kind,
                    signature: Some(s.signature),
                    summary: s.doc.as_deref().and_then(first_doc_summary),
                    line: Some(s.line),
                });
            }
        }
    }

    Some(ExternalSymbolDoc {
        name: clean_mod.rsplit('/').next().unwrap_or(clean_mod).to_string(),
        qualified_name: clean_mod.to_string(),
        kind: "package".into(),
        language: "go".into(),
        source_label: source_label.into(),
        package_name: Some(clean_mod.to_string()),
        version: None,
        signature: Some(format!("package {clean_mod}")),
        summary: pkg_doc.as_deref().and_then(first_doc_summary),
        doc: pkg_doc,
        members,
        source_path: primary_file.as_deref().map(normalize_path),
        line: Some(1),
        docs_url,
    })
}

/// Resolves an external library module or symbol on disk (Python stdlib/site-packages,
/// JS/TS `node_modules`/`@types`, Rust stdlib/Cargo registry, Go stdlib/GOMODCACHE)
/// without requiring an LSP server to be installed.
pub fn lookup_external(
    root: &str,
    language_id: &str,
    module: &str,
    symbol: Option<&str>,
    from_path: Option<&str>,
) -> Result<Option<ExternalSymbolDoc>, String> {
    let mod_clean = module.trim();
    if mod_clean.is_empty() {
        return Ok(None);
    }
    let root_norm = normalize(root);
    let lang = language_id.trim().to_ascii_lowercase();
    let res = match lang.as_str() {
        "python" | "py" | "pyi" => lookup_python_external(&root_norm, mod_clean, symbol),
        "typescript" | "typescriptreact" | "tsx" | "javascript" | "javascriptreact" | "jsx"
        | "ts" | "js" | "mjs" | "cjs" => {
            let canonical = if lang.contains("java") || lang == "js" || lang == "jsx" || lang == "mjs" || lang == "cjs" {
                "javascript"
            } else {
                "typescript"
            };
            lookup_js_ts_external(&root_norm, from_path, mod_clean, symbol, canonical)
        }
        "rust" | "rs" => lookup_rust_external(mod_clean, symbol),
        "go" | "golang" => lookup_go_external(mod_clean, symbol),
        _ => None,
    };
    Ok(res)
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_sample_workspace() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("byndery-symbols-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("src").join("utils")).unwrap();
        std::fs::create_dir_all(dir.join("pkg")).unwrap();
        std::fs::create_dir_all(dir.join("docs")).unwrap();

        std::fs::write(
            dir.join("tsconfig.json"),
            r#"{
                // JSONC comment in tsconfig
                "compilerOptions": {
                    "baseUrl": ".",
                    "paths": {
                        "@utils/*": ["src/utils/*"],
                    }
                }
            }"#,
        )
        .unwrap();

        std::fs::write(
            dir.join("Cargo.toml"),
            "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n",
        )
        .unwrap();

        std::fs::write(
            dir.join("src/utils/math.ts"),
            "/**\n * Computes harmonic sum.\n */\nexport function computeScore(a: number, b: number): number {\n  return a + b\n}\n\nconst internalHelper = () => computeScore(1, 2)\n",
        )
        .unwrap();

        std::fs::write(
            dir.join("src/app.ts"),
            "import { computeScore } from '@utils/math'\n\nexport class ScoreTracker {\n  recordValue(v: number): number {\n    return computeScore(v, 10)\n  }\n}\n",
        )
        .unwrap();

        std::fs::write(
            dir.join("src/lib.rs"),
            "pub mod engine;\n\n/// Primary entry struct.\npub struct WorkspaceIndex {\n    pub count: usize,\n}\n",
        )
        .unwrap();

        std::fs::write(
            dir.join("src/engine.rs"),
            "use crate::WorkspaceIndex;\n\npub fn build_index() -> WorkspaceIndex {\n    WorkspaceIndex { count: 1 }\n}\n",
        )
        .unwrap();

        std::fs::write(
            dir.join("pkg/__init__.py"),
            "DEFAULT_PORT = 8080\n",
        )
        .unwrap();

        std::fs::write(
            dir.join("pkg/worker.py"),
            "class TaskRunner:\n    \"\"\"Executes background jobs.\"\"\"\n    def run_job(self):\n        return DEFAULT_PORT\n",
        )
        .unwrap();

        // CRLF file to verify replace_in_files preserves `\r\n` line endings!
        std::fs::write(
            dir.join("docs/guide.md"),
            b"# Getting Started\r\n\r\nSee [Math Utils](../src/utils/math.ts#L4) and computeScore.\r\n",
        )
        .unwrap();

        dir
    }

    #[test]
    fn lookup_definitions_extracts_ts_rust_python_markdown_and_doc_comments() {
        let ws = setup_sample_workspace();
        let root = normalize_path(&ws);

        // TS function + JSDoc
        let defs = lookup_definitions(&root, "computeScore", Some(&format!("{root}/src/app.ts")), 10).unwrap();
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].name, "computeScore");
        assert_eq!(defs[0].kind, "function");
        assert_eq!(defs[0].rel_path, "src/utils/math.ts");
        assert_eq!(defs[0].line, 4);
        assert!(defs[0].exported);
        assert_eq!(defs[0].doc.as_deref(), Some("Computes harmonic sum."));

        // TS class + method
        let cls = lookup_definitions(&root, "ScoreTracker", None, 10).unwrap();
        assert_eq!(cls.len(), 1);
        assert_eq!(cls[0].kind, "class");
        let meth = lookup_definitions(&root, "recordValue", None, 10).unwrap();
        assert_eq!(meth.len(), 1);
        assert_eq!(meth[0].kind, "method");

        // Rust struct + doc comment
        let rs_def = lookup_definitions(&root, "WorkspaceIndex", None, 10).unwrap();
        assert_eq!(rs_def.len(), 1);
        assert_eq!(rs_def[0].kind, "struct");
        assert_eq!(rs_def[0].doc.as_deref(), Some("Primary entry struct."));

        // Python class + docstring & constant
        let py_cls = lookup_definitions(&root, "TaskRunner", None, 10).unwrap();
        assert_eq!(py_cls.len(), 1);
        assert_eq!(py_cls[0].kind, "class");
        assert_eq!(py_cls[0].doc.as_deref(), Some("Executes background jobs."));
        let py_const = lookup_definitions(&root, "DEFAULT_PORT", None, 10).unwrap();
        assert_eq!(py_const.len(), 1);
        assert_eq!(py_const[0].kind, "constant");

        // Markdown heading
        let md_h = lookup_definitions(&root, "Getting Started", None, 10).unwrap();
        assert_eq!(md_h.len(), 1);
        assert_eq!(md_h[0].kind, "heading");

        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn find_references_locates_definitions_and_usages_across_files() {
        let ws = setup_sample_workspace();
        let root = normalize_path(&ws);

        let refs = find_references(&root, "computeScore", 50).unwrap();
        assert_eq!(refs.len(), 5, "expected 5 occurrences across math.ts, app.ts, guide.md: {refs:?}");
        assert!(refs.iter().any(|r| r.rel_path == "src/utils/math.ts" && r.is_definition && r.line == 4));
        assert!(refs.iter().any(|r| r.rel_path == "src/app.ts" && !r.is_definition));
        assert!(refs.iter().any(|r| r.rel_path == "docs/guide.md" && !r.is_definition));

        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn resolve_import_handles_relative_tsconfig_paths_rust_python_and_markdown_anchors() {
        let ws = setup_sample_workspace();
        let root = normalize_path(&ws);

        // 1. tsconfig `paths` (`@utils/math` -> `src/utils/math.ts`)
        let r_ts = resolve_import(&root, &format!("{root}/src/app.ts"), "@utils/math")
            .unwrap()
            .expect("resolve @utils/math");
        assert!(r_ts.ends_with("/src/utils/math.ts"), "got {r_ts}");

        // 2. TypeScript ESM `.js` import mapping to `.ts`
        let r_esm = resolve_import(&root, &format!("{root}/src/app.ts"), "./utils/math.js")
            .unwrap()
            .expect("resolve ./utils/math.js");
        assert!(r_esm.ends_with("/src/utils/math.ts"), "got {r_esm}");

        // 3. Rust `crate::engine` & `crate::WorkspaceIndex`
        let r_rs_mod = resolve_import(&root, &format!("{root}/src/lib.rs"), "crate::engine::build_index")
            .unwrap()
            .expect("resolve crate::engine::build_index");
        assert!(r_rs_mod.ends_with("/src/engine.rs"), "got {r_rs_mod}");

        // 4. Python dotted package & submodule (`pkg.worker`, `pkg`)
        let r_py = resolve_import(&root, &format!("{root}/pkg/__init__.py"), "pkg.worker")
            .unwrap()
            .expect("resolve pkg.worker");
        assert!(r_py.ends_with("/pkg/worker.py"), "got {r_py}");
        let r_py_rel = resolve_import(&root, &format!("{root}/pkg/worker.py"), ".")
            .unwrap()
            .expect("resolve .");
        assert!(r_py_rel.ends_with("/pkg/__init__.py"), "got {r_py_rel}");

        // 5. Markdown link with `#L4` anchor stripped
        let r_md = resolve_import(&root, &format!("{root}/docs/guide.md"), "../src/utils/math.ts#L4")
            .unwrap()
            .expect("resolve markdown link");
        assert!(r_md.ends_with("/src/utils/math.ts"), "got {r_md}");

        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn search_text_and_replace_in_files_support_globs_whole_word_and_preserve_crlf() {
        let ws = setup_sample_workspace();
        let root = normalize_path(&ws);

        // Search with include_glob = "*.ts" and exclude_glob = "src/app.ts"
        let res = search_text(
            &root,
            "computeScore",
            WorkspaceSearchOpts {
                case_sensitive: true,
                whole_word: true,
                regex: false,
                include_glob: Some("*.ts".into()),
                exclude_glob: Some("src/app.ts".into()),
                limit: 100,
            },
        )
        .unwrap();
        assert_eq!(res.total_files, 1);
        assert_eq!(res.files[0].rel_path, "src/utils/math.ts");
        assert_eq!(res.total_matches, 2);
        assert!(!res.truncated);

        // Replace `computeScore` -> `calcTotal` across `.ts` and `.md`, verifying CRLF in guide.md survives!
        let rep = replace_in_files(
            &root,
            "computeScore",
            "calcTotal",
            WorkspaceSearchOpts {
                case_sensitive: true,
                whole_word: true,
                regex: false,
                include_glob: Some("*.ts, *.md".into()),
                exclude_glob: None,
                limit: 1000,
            },
            None,
        )
        .unwrap();
        assert_eq!(rep.files_changed, 3);
        assert_eq!(rep.replacements, 5);

        let raw_md = std::fs::read(ws.join("docs/guide.md")).unwrap();
        let raw_md_str = std::str::from_utf8(&raw_md).unwrap();
        assert!(
            raw_md_str.contains("calcTotal.\r\n"),
            "CRLF line endings must be preserved in guide.md: {raw_md_str:?}"
        );
        assert!(!raw_md_str.contains("computeScore"));

        let _ = std::fs::remove_dir_all(ws);
    }

    #[test]
    fn cjk_emoji_and_multibyte_utf8_never_panic_across_all_extractors_and_search() {
        // 1. Direct regression test for crash dump site: `find_ident_span_in_line`
        //    Previously did `offset = start + 1` inside multi-byte CJK chars -> 0xc0000409!
        let cjk_line = "const 中文标识符_prefix = 中文标识符 + \"🚀测试\"";
        assert!(find_ident_span_in_line(cjk_line, "中文标识符", 0).is_some());
        // Pass a deliberate mid-char byte offset (byte 7 inside `中` at bytes 6..9) -> must ceil safely!
        assert!(find_ident_span_in_line(cjk_line, "中文标识符", 7).is_some());
        assert_eq!(find_ident_span_in_line("中文foo中文", "foo", 1), None);

        // 2. Go method with CJK receiver (previously passed `indent + close` mid-UTF-8!)
        let go_src = "package main\nfunc (接收器 *中文结构体) 处理请求(参数 string) error {\n\treturn nil\n}\n";
        let go_syms = extract_symbols_from_text(go_src, "go");
        assert!(go_syms.iter().any(|s| s.name == "处理请求" && s.kind == "method"));

        // 3. C/C++ with full-width CJK space `\u{3000}` and NBSP `\u{00A0}` (previously panicked at `space_pos + 1`!)
        let cpp_src = "int\u{3000}处理函数(int x) {\n  return x;\n}\nvoid\u{00A0}helper_fn() {}\n";
        let cpp_syms = extract_symbols_from_text(cpp_src, "cpp");
        assert!(cpp_syms.iter().any(|s| s.name == "处理函数" && s.kind == "function"));
        assert!(cpp_syms.iter().any(|s| s.name == "helper_fn" && s.kind == "function"));

        // 4. Python, TS, Rust, Markdown, CSS, JSON, INI, PowerShell, Batch, SQL, Proto, GraphQL with CJK & emoji
        let cases: &[(&str, &str)] = &[
            ("ts", "export function 🚀计算总和(值: number) { return 值 }\nconst 中文变量 = 1\n"),
            ("rs", "/// 中文文档 🚀\npub fn 处理数据() {}\n"),
            ("py", "class 中文类:\n    \"\"\"文档说明 🚀\"\"\"\n    def 方法(self): pass\n"),
            ("md", "# 🚀 第一章：快速开始\n## 中文小节\n"),
            ("css", ".中文-按钮 { color: red; }\n--accent-color: #0e7c86;\n"),
            ("json", "{\n  \"中文键\": \"🚀值\"\n}\n"),
            ("ini", "[中文节]\n键=值\n"),
            ("ps1", "function Get-中文状态 { param($x) }\nclass 配置项 {}\n$script:版本 = '1.0'\n"),
            ("bat", "@echo off\nset APP_NAME=测试\n:开始处理\necho ok\n"),
            ("sql", "CREATE TABLE IF NOT EXISTS 用户表 (id INT);\n"),
            ("rb", "module 工具\n  class 解析器\n    def 运行\n    end\n  end\nend\n"),
            ("php", "class 服务 {\n  public function 处理() {}\n}\n"),
            ("lua", "local function 处理() end\n"),
            ("zig", "pub fn build() void {}\npub const Config = struct {};\n"),
            ("tf", "resource \"aws_s3_bucket\" \"assets\" {}\nvariable \"region\" {}\n"),
            ("proto", "message UserRequest {}\nservice AuthService {\n  rpc Login(UserRequest) returns (UserRequest);\n}\n"),
            ("graphql", "type Query {\n  user: String\n}\n"),
        ];
        for (ext, src) in cases {
            let syms = extract_symbols_from_text(src, ext);
            assert!(!syms.is_empty(), "expected symbols extracted for .{ext}");
        }

        // 5. Workspace lookup, references, search & replace on CJK + emoji + UTF-16 INI files
        let dir = std::env::temp_dir().join(format!("byndery-cjk-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("目录")).unwrap();
        std::fs::write(
            dir.join("目录/测试.py"),
            "def 计算分数(值):\n    \"\"\"计算中文分数 🚀\"\"\"\n    return 值 + 1\n\n结果 = 计算分数(42)\n",
        )
        .unwrap();
        // UTF-16 LE BOM INI file should also be indexed and searchable!
        let mut u16_ini = vec![0xFFu8, 0xFE];
        for u in "[AppConfig]\r\nMode=中文模式\r\n".encode_utf16() {
            u16_ini.extend_from_slice(&u.to_le_bytes());
        }
        std::fs::write(dir.join("config.ini"), &u16_ini).unwrap();

        let root = normalize_path(&dir);
        let defs = lookup_definitions(&root, "计算分数", None, 10).unwrap();
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].name, "计算分数");

        let refs = find_references(&root, "计算分数", 20).unwrap();
        assert_eq!(refs.len(), 2);

        let srch = search_text(
            &root,
            "中文模式",
            WorkspaceSearchOpts {
                case_sensitive: true,
                whole_word: false,
                regex: false,
                include_glob: None,
                exclude_glob: None,
                limit: 50,
            },
        )
        .unwrap();
        assert_eq!(srch.total_matches, 1);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn external_lookup_resolves_python_reexports_metadata_and_node_modules() {
        let dir = std::env::temp_dir().join(format!("byndery-ext-{}", uuid::Uuid::new_v4()));
        let site = if cfg!(windows) {
            dir.join(".venv").join("Lib").join("site-packages")
        } else {
            dir.join(".venv").join("lib").join("python3.12").join("site-packages")
        };
        let pkg = site.join("demo_agent_sdk");
        let dist = site.join("demo_agent_sdk-0.4.2.dist-info");
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::create_dir_all(&dist).unwrap();

        std::fs::write(
            dist.join("METADATA"),
            "Metadata-Version: 2.1\nName: demo-agent-sdk\nVersion: 0.4.2\nSummary: Demo Agent SDK\nHome-page: https://example.dev/sdk\n",
        )
        .unwrap();
        std::fs::write(
            pkg.join("__init__.py"),
            "\"\"\"Top-level Demo Agent SDK package.\"\"\"\nfrom .client import (\n    DemoClient,\n)\nfrom .helpers import *\n\n__all__ = [\"DemoClient\", \"run_task\"]\n",
        )
        .unwrap();
        std::fs::write(
            pkg.join("client.py"),
            "class DemoClient:\n    \"\"\"Interactive client for agent sessions.\n\n    Supports streaming replies.\n    \"\"\"\n\n    def __init__(self, api_key: str, timeout: float = 30.0) -> None:\n        pass\n\n    async def query(self, prompt: str) -> str:\n        \"\"\"Send a prompt and stream back the response.\"\"\"\n        return prompt\n",
        )
        .unwrap();
        std::fs::write(
            pkg.join("helpers.py"),
            "async def run_task(\n    name: str,\n    retries: int = 3,\n) -> bool:\n    \"\"\"Execute a named background task.\"\"\"\n    return True\n",
        )
        .unwrap();

        // Synthetic node_modules package with .d.ts
        let nm_pkg = dir.join("node_modules").join("tiny-kit");
        std::fs::create_dir_all(&nm_pkg).unwrap();
        std::fs::write(
            nm_pkg.join("package.json"),
            r#"{"name":"tiny-kit","version":"2.1.0","description":"Tiny utility kit","types":"index.d.ts","homepage":"https://tiny.dev"}"#,
        )
        .unwrap();
        std::fs::write(
            nm_pkg.join("index.d.ts"),
            "/** Formats a duration cleanly. */\nexport declare function formatMs(ms: number): string;\n",
        )
        .unwrap();

        let root = normalize_path(&dir);

        // 1. Module lookup for `demo_agent_sdk`
        let mod_doc = lookup_external(&root, "python", "demo_agent_sdk", None, None)
            .unwrap()
            .expect("resolve demo_agent_sdk module");
        assert_eq!(mod_doc.kind, "package");
        assert_eq!(mod_doc.version.as_deref(), Some("0.4.2"));
        assert_eq!(mod_doc.source_label, "site-packages");
        assert!(mod_doc.doc.as_deref().unwrap().contains("Top-level Demo Agent SDK"));
        assert!(mod_doc.members.iter().any(|m| m.name == "DemoClient"));

        // 2. Multi-line re-export chase for `DemoClient` -> client.py + class methods + __init__!
        let cls_doc = lookup_external(&root, "python", "demo_agent_sdk", Some("DemoClient"), None)
            .unwrap()
            .expect("resolve DemoClient");
        assert_eq!(cls_doc.kind, "class");
        assert_eq!(cls_doc.qualified_name, "demo_agent_sdk.DemoClient");
        assert!(cls_doc.source_path.as_deref().unwrap().ends_with("client.py"));
        assert!(cls_doc.signature.as_deref().unwrap().contains("def __init__"));
        assert!(cls_doc.doc.as_deref().unwrap().contains("Interactive client"));
        assert!(cls_doc.members.iter().any(|m| m.name == "query"));

        // 3. Star re-export chase (`from .helpers import *`) for `run_task`!
        let fn_doc = lookup_external(&root, "python", "demo_agent_sdk", Some("run_task"), None)
            .unwrap()
            .expect("resolve star-imported run_task");
        assert_eq!(fn_doc.kind, "function");
        assert!(fn_doc.signature.as_deref().unwrap().contains("retries: int = 3"));
        assert!(fn_doc.source_path.as_deref().unwrap().ends_with("helpers.py"));

        // 4. JS/TS node_modules `.d.ts` lookup
        let js_mod = lookup_external(&root, "typescript", "tiny-kit", None, None)
            .unwrap()
            .expect("resolve tiny-kit");
        assert_eq!(js_mod.version.as_deref(), Some("2.1.0"));
        assert_eq!(js_mod.source_label, "node_modules");
        let js_fn = lookup_external(&root, "typescript", "tiny-kit", Some("formatMs"), None)
            .unwrap()
            .expect("resolve formatMs");
        assert_eq!(js_fn.kind, "function");
        assert!(js_fn.doc.as_deref().unwrap().contains("Formats a duration"));

        // 5. Real host Python stdlib `asyncio` smoke test (if Python is present on host)
        if let Ok(Some(aio)) = lookup_external(&root, "python", "asyncio", None, None) {
            assert_eq!(aio.source_label, "Python stdlib");
            assert!(aio.source_path.as_deref().unwrap_or("").contains("asyncio"));
            let run_doc = lookup_external(&root, "python", "asyncio", Some("run"), None).unwrap();
            assert!(run_doc.is_some(), "expected asyncio.run to resolve via star re-exports");
        }

        let _ = std::fs::remove_dir_all(dir);
    }
}
