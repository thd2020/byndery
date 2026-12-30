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
pub struct ExternalSymbolParam {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub mandatory: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<i32>,
    #[serde(default)]
    pub pipeline: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub valid_values: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parameter_sets: Vec<String>,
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
    pub return_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doc: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parameters: Vec<ExternalSymbolParam>,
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
    distill_external_doc(doc).0
}

/// Strips raw Sphinx/reST markup, CPython module header boilerplate walls (`This exports:` /
/// tutorial notes), and redundant leading `D.pop(k[,d]) -> v, ` prefixes to produce a crisp
/// IDE-grade `(summary, cleaned_doc)` pair.
fn distill_external_doc(raw: &str) -> (Option<String>, Option<String>) {
    static RST_ROLE_RE: OnceLock<Regex> = OnceLock::new();
    let role_re = RST_ROLE_RE.get_or_init(|| {
        Regex::new(r":[a-zA-Z0-9_.-]+:`~?([^`]+)`").expect("valid rst role regex")
    });
    static SIG_ECHO_RE: OnceLock<Regex> = OnceLock::new();
    let sig_echo_re = SIG_ECHO_RE.get_or_init(|| {
        Regex::new(r"^[A-Za-z_][A-Za-z0-9_.]*\([^)]*\)\s*(?:->|--)\s*[^.,;\n]*[.,;]?\s*")
            .expect("valid sig echo regex")
    });

    let mut clean_lines: Vec<String> = Vec::new();
    let mut skip_exports_block = false;
    let mut skip_boilerplate_para = false;

    for raw_line in raw.lines() {
        let trimmed = raw_line.trim();
        let lower = trimmed.to_ascii_lowercase();

        if skip_exports_block {
            if trimmed.is_empty() {
                skip_exports_block = false;
            }
            continue;
        }
        if skip_boilerplate_para {
            if trimmed.is_empty() {
                skip_boilerplate_para = false;
            }
            continue;
        }

        // Skip CPython `os.py`-style "This exports: - ..." walls and generic tutorial prose.
        if lower.starts_with("this exports:")
            || lower.starts_with("this module exports:")
            || lower.starts_with("exports:")
        {
            skip_exports_block = true;
            continue;
        }
        if lower.starts_with("programs that import and use")
            || lower.starts_with("copyright (c)")
            || lower.starts_with("all rights reserved")
        {
            skip_boilerplate_para = true;
            continue;
        }

        // Skip reST underline banners (`====`, `----`, `~~~~`) and Sphinx directives (`.. versionadded::`).
        if trimmed.len() >= 3
            && (trimmed.bytes().all(|b| b == b'=')
                || trimmed.bytes().all(|b| b == b'-')
                || trimmed.bytes().all(|b| b == b'~'))
        {
            continue;
        }
        if trimmed.starts_with(".. ") && trimmed.contains("::") {
            continue;
        }

        let no_roles = role_re.replace_all(raw_line, "`$1`");
        let no_double_ticks = no_roles.replace("``", "`");
        clean_lines.push(no_double_ticks.trim_end().to_string());
    }

    // Collapse multiple consecutive blank lines and trim outer blanks.
    let mut collapsed: Vec<String> = Vec::new();
    let mut prev_blank = true;
    for l in clean_lines {
        if l.trim().is_empty() {
            if !prev_blank {
                collapsed.push(String::new());
                prev_blank = true;
            }
        } else {
            collapsed.push(l);
            prev_blank = false;
        }
    }
    while collapsed.last().is_some_and(|l| l.trim().is_empty()) {
        collapsed.pop();
    }

    let cleaned_doc = collapsed.join("\n").trim().to_string();
    if cleaned_doc.is_empty() {
        return (None, None);
    }

    // Build concise summary from the first non-empty paragraph (up to 3 lines).
    let mut para_parts: Vec<&str> = Vec::new();
    for line in cleaned_doc.lines() {
        let t = line.trim();
        if t.is_empty() {
            if !para_parts.is_empty() {
                break;
            }
            continue;
        }
        if t.starts_with("Parameters")
            || t.starts_with("Returns")
            || t.starts_with("Raises")
            || t.starts_with("Args:")
            || t.starts_with("Examples")
            || t.starts_with(">>>")
        {
            break;
        }
        para_parts.push(t);
        if para_parts.len() >= 3 {
            break;
        }
    }
    let mut summary_raw = para_parts.join(" ");
    let stripped_echo = sig_echo_re.replace(&summary_raw, "").trim().to_string();
    if !stripped_echo.is_empty() {
        summary_raw = stripped_echo;
    }
    // Capitalize first ASCII letter if stripping `D.pop(...) -> v, remove...` left lowercase.
    let summary = if summary_raw.is_empty() {
        None
    } else {
        let mut chars = summary_raw.chars();
        let formatted = match chars.next() {
            Some(c) if c.is_ascii_lowercase() => {
                format!("{}{}", c.to_ascii_uppercase(), chars.as_str())
            }
            _ => summary_raw,
        };
        Some(clip_chars(&formatted, 260))
    };

    (summary, Some(clip_chars(&cleaned_doc, 2_000)))
}

fn clean_py_signature(sig: &str) -> String {
    let mut s = sig
        .replace("=__marker", "=...")
        .replace("= __marker", "= ...")
        .replace("=_sentinel", "=...")
        .replace("= _sentinel", "= ...")
        .replace("=_UNSET", "=...")
        .replace("=_MISSING", "=...")
        .replace("=_NoValue", "=...");
    while s.contains("  ") {
        s = s.replace("  ", " ");
    }
    s.trim().to_string()
}

fn split_top_level_commas(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut depth = 0i32;
    let mut in_sq = false;
    let mut in_dq = false;
    let mut esc = false;
    for ch in s.chars() {
        if in_sq || in_dq {
            cur.push(ch);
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
            '\'' => {
                in_sq = true;
                cur.push(ch);
            }
            '"' => {
                in_dq = true;
                cur.push(ch);
            }
            '(' | '[' | '{' => {
                depth += 1;
                cur.push(ch);
            }
            ')' | ']' | '}' => {
                depth -= 1;
                cur.push(ch);
            }
            ',' if depth == 0 => {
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

fn extract_py_return_type(sig: &str) -> Option<String> {
    let first_line = sig.lines().next().unwrap_or(sig);
    let mut depth = 0i32;
    let bytes = first_line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth -= 1,
            b'-' if depth == 0 && bytes.get(i + 1) == Some(&b'>') => {
                let ret = first_line[i + 2..].trim().trim_end_matches(':').trim();
                if !ret.is_empty() {
                    return Some(ret.to_string());
                }
                break;
            }
            _ => {}
        }
        i += 1;
    }
    None
}

fn parse_py_signature_params(sig: &str) -> Vec<ExternalSymbolParam> {
    let first_line = sig.lines().next().unwrap_or(sig);
    let Some(open) = first_line.find('(') else {
        return Vec::new();
    };
    let mut depth = 0i32;
    let mut close = None;
    for (idx, ch) in first_line[open..].char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(open + idx);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(end) = close else {
        return Vec::new();
    };
    let inner = &first_line[open + 1..end];
    let mut params = Vec::new();
    let mut pos_idx: i32 = 0;
    let mut kw_only = false;

    for piece in split_top_level_commas(inner) {
        let p = piece.trim();
        if p.is_empty() || p == "/" {
            continue;
        }
        if p == "*" {
            kw_only = true;
            continue;
        }
        // Split `name[: type] [= default]` at top level
        let mut depth = 0i32;
        let mut eq_pos = None;
        let mut colon_pos = None;
        for (idx, ch) in p.char_indices() {
            match ch {
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => depth -= 1,
                ':' if depth == 0 && colon_pos.is_none() && eq_pos.is_none() => {
                    colon_pos = Some(idx);
                }
                '=' if depth == 0 && eq_pos.is_none() => {
                    eq_pos = Some(idx);
                    break;
                }
                _ => {}
            }
        }
        let (lhs, default_val) = match eq_pos {
            Some(eq) => (
                p[..eq].trim(),
                Some(p[eq + 1..].trim().to_string()).filter(|v| !v.is_empty()),
            ),
            None => (p, None),
        };
        let (name_raw, type_name) = match colon_pos {
            Some(c) if c < lhs.len() => (
                lhs[..c].trim(),
                Some(lhs[c + 1..].trim().to_string()).filter(|t| !t.is_empty()),
            ),
            _ => (lhs, None),
        };
        if matches!(name_raw, "self" | "cls") {
            continue;
        }
        let is_varargs = name_raw.starts_with('*');
        let position = if !kw_only && !is_varargs {
            let cur_pos = pos_idx;
            pos_idx += 1;
            Some(cur_pos)
        } else {
            None
        };
        if name_raw.starts_with('*') && !name_raw.starts_with("**") {
            kw_only = true;
        }
        params.push(ExternalSymbolParam {
            name: name_raw.to_string(),
            type_name,
            mandatory: default_val.is_none() && !is_varargs,
            default_value: default_val,
            description: None,
            position,
            pipeline: false,
            aliases: Vec::new(),
            valid_values: Vec::new(),
            parameter_sets: Vec::new(),
        });
    }
    params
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

#[derive(Debug)]
struct PyModuleAlias {
    module_name: String,
    local_name: String,
}

fn parse_py_reexports_full(text: &str) -> (Vec<PyImportBinding>, Vec<String>, Vec<PyModuleAlias>) {
    let mut bindings = Vec::new();
    let mut star_modules = Vec::new();
    let mut module_aliases = Vec::new();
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
        } else if let Some(rest) = strip_leading_kw(trimmed, "import") {
            let clean = rest.split('#').next().unwrap_or(rest).trim();
            for piece in clean.split(',') {
                let p = piece.trim();
                if p.is_empty() {
                    continue;
                }
                if let Some((mod_name, alias)) = p.split_once(" as ") {
                    let m = mod_name.trim();
                    let a = alias.trim();
                    if !m.is_empty() && !a.is_empty() {
                        module_aliases.push(PyModuleAlias {
                            module_name: m.to_string(),
                            local_name: a.to_string(),
                        });
                    }
                } else if p.chars().all(|c| is_ident_continue(c) || c == '.') {
                    let local = p.split('.').next().unwrap_or(p);
                    module_aliases.push(PyModuleAlias {
                        module_name: p.to_string(),
                        local_name: local.to_string(),
                    });
                }
            }
        }
        i += 1;
    }
    (bindings, star_modules, module_aliases)
}

fn parse_py_reexports(text: &str) -> (Vec<PyImportBinding>, Vec<String>) {
    let (b, s, _) = parse_py_reexports_full(text);
    (b, s)
}

fn extract_py_class_bases(sig: &str) -> Vec<String> {
    let first = sig.lines().next().unwrap_or(sig);
    let Some(open) = first.find('(') else {
        return Vec::new();
    };
    let mut depth = 0i32;
    let mut close = None;
    for (idx, ch) in first[open..].char_indices() {
        match ch {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(open + idx);
                    break;
                }
            }
            _ => {}
        }
    }
    let Some(end) = close else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for piece in split_top_level_commas(&first[open + 1..end]) {
        let p = piece.trim();
        if p.is_empty() || p.contains('=') {
            continue;
        }
        // Strip generic subscript `[...]` (e.g. `MutableMapping[str, str]` -> `MutableMapping`)
        let base = p.split('[').next().unwrap_or(p).trim();
        if !base.is_empty() && base != "object" && base != "Generic" {
            out.push(base.to_string());
        }
    }
    out
}

/// Inspects a top-level Python assignment line (`environ = _createenviron()`, `x: Type = ...`,
/// `p = Path(...)`, `fspath = _fspath`) to infer either a target class/type name or an alias.
fn infer_py_assignment_target(lines: &[&str], def_idx: usize, symbol: &str) -> Option<String> {
    let raw = lines.get(def_idx)?.trim();
    let after_name = raw.strip_prefix(symbol)?.trim_start();

    // 1. Explicit type annotation (`environ: _Environ[str, str] = ...` or `stdout: TextIO`)
    if let Some(after_colon) = after_name.strip_prefix(':') {
        let ann = after_colon
            .split('=')
            .next()
            .unwrap_or(after_colon)
            .split('#')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches(['"', '\'']);
        let base_type = ann.split('[').next().unwrap_or(ann).trim();
        let base_type = base_type.split('|').next().unwrap_or(base_type).trim();
        if !base_type.is_empty() && base_type != "Any" && base_type != "None" {
            return Some(base_type.to_string());
        }
    }

    // 2. Assignment RHS (`= rhs`)
    let eq_idx = after_name.find('=')?;
    if after_name[eq_idx..].starts_with("==") {
        return None;
    }
    let rhs = after_name[eq_idx + 1..]
        .split('#')
        .next()
        .unwrap_or("")
        .trim();
    if rhs.is_empty() {
        return None;
    }

    // Literal constructors
    if rhs.starts_with('{') {
        return Some("dict".into());
    }
    if rhs.starts_with('[') {
        return Some("list".into());
    }
    if rhs.starts_with('"') || rhs.starts_with('\'') {
        return Some("str".into());
    }

    // Call expression `callee(...)` (e.g. `_createenviron()` or `_Environ(...)`)
    if let Some(paren) = rhs.find('(') {
        let callee = rhs[..paren].trim();
        if callee.is_empty() {
            return None;
        }
        // Check if `def <callee>` exists in this file and infer its return class!
        if !callee.contains('.') {
            if let Some(ret_cls) = infer_py_function_return_class(lines, callee) {
                return Some(ret_cls);
            }
        }
        return Some(callee.to_string());
    }

    // Direct alias `fspath = _fspath`
    if rhs.chars().all(|c| is_ident_continue(c) || c == '.') {
        return Some(rhs.to_string());
    }
    None
}

fn infer_py_function_return_class(lines: &[&str], fn_name: &str) -> Option<String> {
    for (idx, &raw_line) in lines.iter().enumerate() {
        let indent = raw_line.len() - raw_line.trim_start().len();
        if indent != 0 {
            continue;
        }
        let trimmed = raw_line.trim();
        let cur = strip_leading_kw(trimmed, "async").unwrap_or(trimmed);
        let Some(r) = strip_leading_kw(cur, "def") else {
            continue;
        };
        if parse_ident_prefix(r) != Some(fn_name) {
            continue;
        }
        let (sig, body_start) = extract_py_signature_block(lines, idx);
        if let Some(ret) = extract_py_return_type(&sig) {
            let base = ret.split('[').next().unwrap_or(&ret).trim();
            if !base.is_empty() && base != "None" && base != "Any" {
                return Some(base.to_string());
            }
        }
        // Scan function body for `return ClassName(...)`, skipping nested `def`/`class` bodies
        // (e.g. `os._createenviron()` defines nested `check_str`/`encodekey` before `return _Environ(...)`).
        let limit = (body_start + 120).min(lines.len());
        let mut nested_skip_indent: Option<usize> = None;
        let mut fallback_return: Option<String> = None;
        for &bl in &lines[body_start..limit] {
            let bt = bl.trim();
            if bt.is_empty() || bt.starts_with('#') {
                continue;
            }
            let bindent = bl.len() - bl.trim_start().len();
            if bindent == 0 {
                break;
            }
            if let Some(skip_at) = nested_skip_indent {
                if bindent > skip_at {
                    continue;
                }
                nested_skip_indent = None;
            }
            let bcur = strip_leading_kw(bt, "async").unwrap_or(bt);
            if strip_leading_kw(bcur, "def").is_some() || strip_leading_kw(bt, "class").is_some() {
                nested_skip_indent = Some(bindent);
                continue;
            }
            if let Some(ret_expr) = strip_leading_kw(bt, "return") {
                let expr = ret_expr.split('#').next().unwrap_or(ret_expr).trim();
                if let Some(paren) = expr.find('(') {
                    let callee = expr[..paren].trim();
                    if callee.chars().all(|c| is_ident_continue(c) || c == '.') && !callee.is_empty() {
                        // Prefer a callee starting with uppercase or `_Uppercase` (a class constructor like `_Environ`).
                        let looks_like_class = callee
                            .rsplit('.')
                            .next()
                            .unwrap_or(callee)
                            .trim_start_matches('_')
                            .chars()
                            .next()
                            .is_some_and(|c| c.is_ascii_uppercase());
                        if looks_like_class {
                            return Some(callee.to_string());
                        }
                        if fallback_return.is_none() {
                            fallback_return = Some(callee.to_string());
                        }
                    }
                }
            }
        }
        return fallback_return;
    }
    None
}

fn find_py_member_in_class_in_file(
    file_path: &Path,
    class_name: &str,
    member: &str,
) -> Option<PyDefInfo> {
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
        let Some(r) = strip_leading_kw(trimmed, "class") else {
            continue;
        };
        if parse_ident_prefix(r) != Some(class_name) {
            continue;
        }
        let (_, body_start) = extract_py_signature_block(&lines, idx);
        let mut class_body_indent: Option<usize> = None;
        let mut m = body_start;
        let mut saw_property = false;

        while m < lines.len() {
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
            let target_indent = *class_body_indent.get_or_insert(mindent);
            if mindent != target_indent {
                m += 1;
                continue;
            }
            if mt.starts_with('@') {
                if mt.starts_with("@property") || mt.starts_with("@cached_property") {
                    saw_property = true;
                }
                m += 1;
                continue;
            }
            let mcur = strip_leading_kw(mt, "async").unwrap_or(mt);
            if let Some(mr) = strip_leading_kw(mcur, "def") {
                if parse_ident_prefix(mr) == Some(member) {
                    let (msig, mbody) = extract_py_signature_block(&lines, m);
                    let mut dk = mbody;
                    while dk < lines.len() && lines[dk].trim().is_empty() {
                        dk += 1;
                    }
                    let doc = parse_py_triple_quoted_at(&lines, dk).map(|(d, _)| d);
                    let kind = if saw_property { "property" } else { "method" };
                    return Some(PyDefInfo {
                        kind: kind.into(),
                        signature: clean_py_signature(&msig),
                        doc,
                        members: Vec::new(),
                        line: m + 1,
                    });
                }
                saw_property = false;
            } else if let Some(aname) = parse_ident_prefix(mt) {
                saw_property = false;
                if aname == member {
                    let after = mt[aname.len()..].trim_start();
                    if (after.starts_with('=') && !after.starts_with("=="))
                        || (after.starts_with(':') && !after.starts_with("::"))
                    {
                        return Some(PyDefInfo {
                            kind: "property".into(),
                            signature: clean_signature(ml),
                            doc: extract_preceding_doc(&lines, m, "py"),
                            members: Vec::new(),
                            line: m + 1,
                        });
                    }
                }
            } else {
                saw_property = false;
            }
            m += 1;
        }
        break;
    }
    None
}

fn find_py_member_in_class_hierarchy(
    start_file: &Path,
    class_name: &str,
    member: &str,
    search_dirs: &[PathBuf],
    depth: usize,
    visited: &mut HashSet<(PathBuf, String)>,
) -> Option<ResolvedPyDef> {
    if depth > 6 || !visited.insert((start_file.to_path_buf(), class_name.to_string())) {
        return None;
    }
    // 1. Direct method/property on `class_name` in `start_file`
    if let Some(def) = find_py_member_in_class_in_file(start_file, class_name, member) {
        return Some(ResolvedPyDef {
            file: start_file.to_path_buf(),
            def,
        });
    }

    // 2. Locate the class definition (possibly re-exported from another file) to get its bases.
    let mut sym_visited = HashSet::new();
    let cls_resolved = lookup_python_symbol_with_reexports(
        start_file,
        class_name,
        search_dirs,
        0,
        &mut sym_visited,
    )?;

    if cls_resolved.file != start_file {
        if let Some(def) = find_py_member_in_class_in_file(&cls_resolved.file, class_name, member) {
            return Some(ResolvedPyDef {
                file: cls_resolved.file,
                def,
            });
        }
    }

    let bases = extract_py_class_bases(&cls_resolved.def.signature);
    let cls_text = read_bounded_lib_text(&cls_resolved.file).unwrap_or_default();
    let (bindings, _, module_aliases) = parse_py_reexports_full(&cls_text);

    for base in bases {
        // Qualified base e.g. `collections.abc.MutableMapping` or `abc.Mapping`
        if let Some((mod_prefix, base_cls)) = base.rsplit_once('.') {
            let resolved_mod = module_aliases
                .iter()
                .find(|a| a.local_name == mod_prefix)
                .map(|a| a.module_name.as_str())
                .unwrap_or(mod_prefix);
            let segs: Vec<&str> = resolved_mod.split('.').filter(|s| !s.is_empty()).collect();
            if let Some((base_file, _)) = resolve_py_module_in_dirs(search_dirs, &segs) {
                if let Some(found) = find_py_member_in_class_hierarchy(
                    &base_file,
                    base_cls,
                    member,
                    search_dirs,
                    depth + 1,
                    visited,
                ) {
                    return Some(found);
                }
            }
            continue;
        }

        // Unqualified base in same file
        if find_py_definition_in_file(&cls_resolved.file, &base).is_some() {
            if let Some(found) = find_py_member_in_class_hierarchy(
                &cls_resolved.file,
                &base,
                member,
                search_dirs,
                depth + 1,
                visited,
            ) {
                return Some(found);
            }
        }

        // Unqualified base imported via `from X import Base`
        for b in &bindings {
            if b.local_name == base {
                if let Some(target_file) =
                    resolve_py_relative_target(&cls_resolved.file, &b.from_module, search_dirs)
                {
                    if let Some(found) = find_py_member_in_class_hierarchy(
                        &target_file,
                        &b.original_name,
                        member,
                        search_dirs,
                        depth + 1,
                        visited,
                    ) {
                        return Some(found);
                    }
                }
            }
        }

        // Fallback: check `_collections_abc` for standard Python ABC bases!
        if matches!(
            base.as_str(),
            "MutableMapping"
                | "Mapping"
                | "MutableSequence"
                | "Sequence"
                | "MutableSet"
                | "Set"
                | "Collection"
                | "Iterable"
                | "Iterator"
        ) {
            if let Some((abc_file, _)) = resolve_py_module_in_dirs(search_dirs, &["_collections_abc"]) {
                if let Some(found) = find_py_member_in_class_hierarchy(
                    &abc_file,
                    &base,
                    member,
                    search_dirs,
                    depth + 1,
                    visited,
                ) {
                    return Some(found);
                }
            }
        }
    }
    None
}

fn collect_inherited_py_class_members(
    start_file: &Path,
    class_name: &str,
    search_dirs: &[PathBuf],
    depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<ExternalSymbolMember>,
) {
    if depth > 4 || out.len() >= MAX_EXTERNAL_MEMBERS {
        return;
    }
    let mut vis = HashSet::new();
    let Some(cls) = lookup_python_symbol_with_reexports(start_file, class_name, search_dirs, 0, &mut vis) else {
        return;
    };
    for m in cls.def.members {
        if !m.name.starts_with('_') && seen.insert(m.name.clone()) {
            out.push(m);
            if out.len() >= MAX_EXTERNAL_MEMBERS {
                return;
            }
        }
    }
    let bases = extract_py_class_bases(&cls.def.signature);
    let cls_text = read_bounded_lib_text(&cls.file).unwrap_or_default();
    let (bindings, _, _) = parse_py_reexports_full(&cls_text);
    for base in bases {
        if out.len() >= MAX_EXTERNAL_MEMBERS {
            break;
        }
        if let Some(b) = bindings.iter().find(|b| b.local_name == base) {
            if let Some(tf) = resolve_py_relative_target(&cls.file, &b.from_module, search_dirs) {
                collect_inherited_py_class_members(&tf, &b.original_name, search_dirs, depth + 1, seen, out);
                continue;
            }
        }
        if find_py_definition_in_file(&cls.file, &base).is_some() {
            collect_inherited_py_class_members(&cls.file, &base, search_dirs, depth + 1, seen, out);
        } else if matches!(
            base.as_str(),
            "MutableMapping" | "Mapping" | "MutableSequence" | "Sequence" | "MutableSet" | "Set"
        ) {
            if let Some((abc_file, _)) = resolve_py_module_in_dirs(search_dirs, &["_collections_abc"]) {
                collect_inherited_py_class_members(&abc_file, &base, search_dirs, depth + 1, seen, out);
            }
        }
    }
}

struct BuiltinMethodSpec {
    name: &'static str,
    kind: &'static str,
    signature: &'static str,
    return_type: &'static str,
    summary: &'static str,
}

fn python_builtin_type_spec(
    type_name: &str,
) -> Option<(&'static str, &'static str, &'static str, &'static [BuiltinMethodSpec])> {
    const DICT_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "pop",
            kind: "method",
            signature: "def pop(self, key: _KT, default: _T = ...) -> _VT | _T",
            return_type: "_VT | _T",
            summary: "Remove the specified key and return its value. If key is not found, return default when provided; otherwise raise KeyError.",
        },
        BuiltinMethodSpec {
            name: "get",
            kind: "method",
            signature: "def get(self, key: _KT, default: _T = None) -> _VT | _T",
            return_type: "_VT | _T",
            summary: "Return the value for key if key is present in the mapping, else default (None by default).",
        },
        BuiltinMethodSpec {
            name: "setdefault",
            kind: "method",
            signature: "def setdefault(self, key: _KT, default: _VT = None) -> _VT",
            return_type: "_VT",
            summary: "If key is present, return its value; otherwise insert key with default and return default.",
        },
        BuiltinMethodSpec {
            name: "update",
            kind: "method",
            signature: "def update(self, other: Mapping[_KT, _VT] | Iterable[tuple[_KT, _VT]] = (), **kwargs: _VT) -> None",
            return_type: "None",
            summary: "Update the mapping with key/value pairs from other and keyword arguments, overwriting existing keys.",
        },
        BuiltinMethodSpec {
            name: "keys",
            kind: "method",
            signature: "def keys(self) -> KeysView[_KT]",
            return_type: "KeysView[_KT]",
            summary: "Return a dynamic view object displaying all keys in the mapping.",
        },
        BuiltinMethodSpec {
            name: "values",
            kind: "method",
            signature: "def values(self) -> ValuesView[_VT]",
            return_type: "ValuesView[_VT]",
            summary: "Return a dynamic view object displaying all values in the mapping.",
        },
        BuiltinMethodSpec {
            name: "items",
            kind: "method",
            signature: "def items(self) -> ItemsView[_KT, _VT]",
            return_type: "ItemsView[_KT, _VT]",
            summary: "Return a dynamic view object of (key, value) tuple pairs in the mapping.",
        },
        BuiltinMethodSpec {
            name: "popitem",
            kind: "method",
            signature: "def popitem(self) -> tuple[_KT, _VT]",
            return_type: "tuple[_KT, _VT]",
            summary: "Remove and return a (key, value) pair in LIFO order. Raises KeyError if the mapping is empty.",
        },
        BuiltinMethodSpec {
            name: "clear",
            kind: "method",
            signature: "def clear(self) -> None",
            return_type: "None",
            summary: "Remove all items from the mapping.",
        },
        BuiltinMethodSpec {
            name: "copy",
            kind: "method",
            signature: "def copy(self) -> dict[_KT, _VT]",
            return_type: "dict[_KT, _VT]",
            summary: "Return a shallow copy of the mapping.",
        },
    ];
    const LIST_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "append",
            kind: "method",
            signature: "def append(self, object: _T) -> None",
            return_type: "None",
            summary: "Append object to the end of the list in place.",
        },
        BuiltinMethodSpec {
            name: "extend",
            kind: "method",
            signature: "def extend(self, iterable: Iterable[_T]) -> None",
            return_type: "None",
            summary: "Extend the list in place by appending all elements from iterable.",
        },
        BuiltinMethodSpec {
            name: "pop",
            kind: "method",
            signature: "def pop(self, index: int = -1) -> _T",
            return_type: "_T",
            summary: "Remove and return the item at index (default last). Raises IndexError if list is empty or index is out of range.",
        },
        BuiltinMethodSpec {
            name: "insert",
            kind: "method",
            signature: "def insert(self, index: int, object: _T) -> None",
            return_type: "None",
            summary: "Insert object before index.",
        },
        BuiltinMethodSpec {
            name: "remove",
            kind: "method",
            signature: "def remove(self, value: _T) -> None",
            return_type: "None",
            summary: "Remove the first occurrence of value. Raises ValueError if value is not present.",
        },
        BuiltinMethodSpec {
            name: "sort",
            kind: "method",
            signature: "def sort(self, *, key: Callable[[_T], Any] | None = None, reverse: bool = False) -> None",
            return_type: "None",
            summary: "Sort the list in place using a stable Timsort algorithm.",
        },
        BuiltinMethodSpec {
            name: "reverse",
            kind: "method",
            signature: "def reverse(self) -> None",
            return_type: "None",
            summary: "Reverse the elements of the list in place.",
        },
        BuiltinMethodSpec {
            name: "index",
            kind: "method",
            signature: "def index(self, value: _T, start: int = 0, stop: int = ...) -> int",
            return_type: "int",
            summary: "Return zero-based index of the first occurrence of value. Raises ValueError if not found.",
        },
        BuiltinMethodSpec {
            name: "count",
            kind: "method",
            signature: "def count(self, value: _T) -> int",
            return_type: "int",
            summary: "Return the number of occurrences of value in the sequence.",
        },
        BuiltinMethodSpec {
            name: "clear",
            kind: "method",
            signature: "def clear(self) -> None",
            return_type: "None",
            summary: "Remove all items from the list.",
        },
        BuiltinMethodSpec {
            name: "copy",
            kind: "method",
            signature: "def copy(self) -> list[_T]",
            return_type: "list[_T]",
            summary: "Return a shallow copy of the list.",
        },
    ];
    const STR_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "split",
            kind: "method",
            signature: "def split(self, sep: str | None = None, maxsplit: int = -1) -> list[str]",
            return_type: "list[str]",
            summary: "Return a list of substrings split by sep (or runs of whitespace when sep is None).",
        },
        BuiltinMethodSpec {
            name: "join",
            kind: "method",
            signature: "def join(self, iterable: Iterable[str]) -> str",
            return_type: "str",
            summary: "Concatenate any number of strings using this string as separator.",
        },
        BuiltinMethodSpec {
            name: "strip",
            kind: "method",
            signature: "def strip(self, chars: str | None = None) -> str",
            return_type: "str",
            summary: "Return a copy of the string with leading and trailing characters removed (whitespace by default).",
        },
        BuiltinMethodSpec {
            name: "replace",
            kind: "method",
            signature: "def replace(self, old: str, new: str, count: int = -1) -> str",
            return_type: "str",
            summary: "Return a copy with all occurrences (or at most count) of substring old replaced by new.",
        },
        BuiltinMethodSpec {
            name: "startswith",
            kind: "method",
            signature: "def startswith(self, prefix: str | tuple[str, ...], start: int = 0, end: int = ...) -> bool",
            return_type: "bool",
            summary: "Return True if the string starts with the specified prefix (or any prefix in a tuple).",
        },
        BuiltinMethodSpec {
            name: "endswith",
            kind: "method",
            signature: "def endswith(self, suffix: str | tuple[str, ...], start: int = 0, end: int = ...) -> bool",
            return_type: "bool",
            summary: "Return True if the string ends with the specified suffix (or any suffix in a tuple).",
        },
        BuiltinMethodSpec {
            name: "encode",
            kind: "method",
            signature: "def encode(self, encoding: str = 'utf-8', errors: str = 'strict') -> bytes",
            return_type: "bytes",
            summary: "Encode the string into bytes using the specified codec.",
        },
        BuiltinMethodSpec {
            name: "format",
            kind: "method",
            signature: "def format(self, *args: Any, **kwargs: Any) -> str",
            return_type: "str",
            summary: "Perform a string formatting operation replacing `{}` fields with arguments.",
        },
        BuiltinMethodSpec {
            name: "splitlines",
            kind: "method",
            signature: "def splitlines(self, keepends: bool = False) -> list[str]",
            return_type: "list[str]",
            summary: "Return a list of the lines in the string, breaking at line boundaries.",
        },
        BuiltinMethodSpec {
            name: "lower",
            kind: "method",
            signature: "def lower(self) -> str",
            return_type: "str",
            summary: "Return a copy of the string converted to lowercase.",
        },
        BuiltinMethodSpec {
            name: "upper",
            kind: "method",
            signature: "def upper(self) -> str",
            return_type: "str",
            summary: "Return a copy of the string converted to uppercase.",
        },
        BuiltinMethodSpec {
            name: "find",
            kind: "method",
            signature: "def find(self, sub: str, start: int = 0, end: int = ...) -> int",
            return_type: "int",
            summary: "Return the lowest index where substring sub is found, or -1 if not found.",
        },
    ];
    const SET_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "add",
            kind: "method",
            signature: "def add(self, element: _T) -> None",
            return_type: "None",
            summary: "Add an element to the set; has no effect if already present.",
        },
        BuiltinMethodSpec {
            name: "discard",
            kind: "method",
            signature: "def discard(self, element: _T) -> None",
            return_type: "None",
            summary: "Remove an element from the set if it is a member (does not raise if absent).",
        },
        BuiltinMethodSpec {
            name: "remove",
            kind: "method",
            signature: "def remove(self, element: _T) -> None",
            return_type: "None",
            summary: "Remove an element from the set; raises KeyError if not a member.",
        },
        BuiltinMethodSpec {
            name: "pop",
            kind: "method",
            signature: "def pop(self) -> _T",
            return_type: "_T",
            summary: "Remove and return an arbitrary set element. Raises KeyError if the set is empty.",
        },
        BuiltinMethodSpec {
            name: "union",
            kind: "method",
            signature: "def union(self, *others: Iterable[_S]) -> set[_T | _S]",
            return_type: "set[_T | _S]",
            summary: "Return a new set with elements from this set and all others.",
        },
        BuiltinMethodSpec {
            name: "intersection",
            kind: "method",
            signature: "def intersection(self, *others: Iterable[Any]) -> set[_T]",
            return_type: "set[_T]",
            summary: "Return a new set with elements common to this set and all others.",
        },
        BuiltinMethodSpec {
            name: "difference",
            kind: "method",
            signature: "def difference(self, *others: Iterable[Any]) -> set[_T]",
            return_type: "set[_T]",
            summary: "Return a new set with elements in this set that are not in the others.",
        },
        BuiltinMethodSpec {
            name: "update",
            kind: "method",
            signature: "def update(self, *others: Iterable[_T]) -> None",
            return_type: "None",
            summary: "Update the set in place, adding elements from all others.",
        },
    ];
    const BYTES_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "decode",
            kind: "method",
            signature: "def decode(self, encoding: str = 'utf-8', errors: str = 'strict') -> str",
            return_type: "str",
            summary: "Decode bytes into a str using the registered codec for encoding.",
        },
        BuiltinMethodSpec {
            name: "hex",
            kind: "method",
            signature: "def hex(self, sep: str | bytes = ..., bytes_per_sep: int = 1) -> str",
            return_type: "str",
            summary: "Return a string containing two hexadecimal digits for each byte.",
        },
        BuiltinMethodSpec {
            name: "split",
            kind: "method",
            signature: "def split(self, sep: bytes | None = None, maxsplit: int = -1) -> list[bytes]",
            return_type: "list[bytes]",
            summary: "Split the bytes object into a list of byte sequences using sep.",
        },
        BuiltinMethodSpec {
            name: "replace",
            kind: "method",
            signature: "def replace(self, old: bytes, new: bytes, count: int = -1) -> bytes",
            return_type: "bytes",
            summary: "Return a copy with occurrences of old replaced by new.",
        },
    ];
    const TUPLE_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "count",
            kind: "method",
            signature: "def count(self, value: Any) -> int",
            return_type: "int",
            summary: "Return number of occurrences of value in the tuple.",
        },
        BuiltinMethodSpec {
            name: "index",
            kind: "method",
            signature: "def index(self, value: Any, start: int = 0, stop: int = ...) -> int",
            return_type: "int",
            summary: "Return first index of value; raises ValueError if not present.",
        },
    ];
    const INT_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "to_bytes",
            kind: "method",
            signature: "def to_bytes(self, length: int = 1, byteorder: Literal['little', 'big'] = 'big', *, signed: bool = False) -> bytes",
            return_type: "bytes",
            summary: "Return an array of bytes representing the integer.",
        },
        BuiltinMethodSpec {
            name: "from_bytes",
            kind: "method",
            signature: "def from_bytes(cls, bytes: Iterable[int] | SupportsBytes, byteorder: Literal['little', 'big'] = 'big', *, signed: bool = False) -> int",
            return_type: "int",
            summary: "Return the integer represented by the given array of bytes.",
        },
        BuiltinMethodSpec {
            name: "bit_length",
            kind: "method",
            signature: "def bit_length(self) -> int",
            return_type: "int",
            summary: "Return the number of bits necessary to represent the integer in binary, excluding sign and leading zeros.",
        },
    ];
    const FLOAT_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "is_integer",
            kind: "method",
            signature: "def is_integer(self) -> bool",
            return_type: "bool",
            summary: "Return True if the float instance is finite with an integral value.",
        },
        BuiltinMethodSpec {
            name: "as_integer_ratio",
            kind: "method",
            signature: "def as_integer_ratio(self) -> tuple[int, int]",
            return_type: "tuple[int, int]",
            summary: "Return a pair of integers whose ratio equals the original float.",
        },
    ];
    const PATH_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "read_text",
            kind: "method",
            signature: "def read_text(self, encoding: str | None = None, errors: str | None = None, newline: str | None = None) -> str",
            return_type: "str",
            summary: "Open the file in text mode, read its decoded contents as a string, and close it.",
        },
        BuiltinMethodSpec {
            name: "write_text",
            kind: "method",
            signature: "def write_text(self, data: str, encoding: str | None = None, errors: str | None = None, newline: str | None = None) -> int",
            return_type: "int",
            summary: "Open the file in text mode, write data to it, and close it, returning characters written.",
        },
        BuiltinMethodSpec {
            name: "read_bytes",
            kind: "method",
            signature: "def read_bytes(self) -> bytes",
            return_type: "bytes",
            summary: "Return the binary contents of the pointed-to file as a bytes object.",
        },
        BuiltinMethodSpec {
            name: "write_bytes",
            kind: "method",
            signature: "def write_bytes(self, data: Buffer) -> int",
            return_type: "int",
            summary: "Open the file in binary mode, write data to it, and close it.",
        },
        BuiltinMethodSpec {
            name: "exists",
            kind: "method",
            signature: "def exists(self, *, follow_symlinks: bool = True) -> bool",
            return_type: "bool",
            summary: "Return True if the path points to an existing file or directory.",
        },
        BuiltinMethodSpec {
            name: "mkdir",
            kind: "method",
            signature: "def mkdir(self, mode: int = 0o777, parents: bool = False, exist_ok: bool = False) -> None",
            return_type: "None",
            summary: "Create a new directory at this path, optionally creating missing parents.",
        },
        BuiltinMethodSpec {
            name: "resolve",
            kind: "method",
            signature: "def resolve(self, strict: bool = False) -> Path",
            return_type: "Path",
            summary: "Make the path absolute, resolving any symlinks.",
        },
        BuiltinMethodSpec {
            name: "glob",
            kind: "method",
            signature: "def glob(self, pattern: str, *, case_sensitive: bool | None = None) -> Iterator[Path]",
            return_type: "Iterator[Path]",
            summary: "Iterate over this subtree and yield all existing files matching pattern.",
        },
        BuiltinMethodSpec {
            name: "open",
            kind: "method",
            signature: "def open(self, mode: str = 'r', buffering: int = -1, encoding: str | None = None, errors: str | None = None, newline: str | None = None) -> IO[Any]",
            return_type: "IO[Any]",
            summary: "Open the file pointed to by this path, like the built-in open() function.",
        },
    ];
    const TEXTIO_METHODS: &[BuiltinMethodSpec] = &[
        BuiltinMethodSpec {
            name: "read",
            kind: "method",
            signature: "def read(self, size: int = -1) -> str",
            return_type: "str",
            summary: "Read and return at most size characters from the stream (or until EOF if negative).",
        },
        BuiltinMethodSpec {
            name: "readline",
            kind: "method",
            signature: "def readline(self, limit: int = -1) -> str",
            return_type: "str",
            summary: "Read and return one line from the stream, keeping trailing newline.",
        },
        BuiltinMethodSpec {
            name: "readlines",
            kind: "method",
            signature: "def readlines(self, hint: int = -1) -> list[str]",
            return_type: "list[str]",
            summary: "Read and return a list of lines from the stream.",
        },
        BuiltinMethodSpec {
            name: "write",
            kind: "method",
            signature: "def write(self, s: str) -> int",
            return_type: "int",
            summary: "Write string s to the stream and return the number of characters written.",
        },
        BuiltinMethodSpec {
            name: "flush",
            kind: "method",
            signature: "def flush(self) -> None",
            return_type: "None",
            summary: "Flush the write buffers of the stream if applicable.",
        },
        BuiltinMethodSpec {
            name: "close",
            kind: "method",
            signature: "def close(self) -> None",
            return_type: "None",
            summary: "Flush and close the stream; subsequent I/O operations raise ValueError.",
        },
    ];

    match type_name {
        "dict" => Some((
            "dict",
            "Mutable hash-table mapping keys to values preserving insertion order.",
            "https://docs.python.org/3/library/stdtypes.html#mapping-types-dict",
            DICT_METHODS,
        )),
        "Mapping" | "MutableMapping" => Some((
            if type_name == "Mapping" { "Mapping" } else { "MutableMapping" },
            "Abstract base class for Python mapping containers supporting key lookup and mutation.",
            "https://docs.python.org/3/library/collections.abc.html#collections.abc.MutableMapping",
            DICT_METHODS,
        )),
        "list" | "Sequence" | "MutableSequence" => Some((
            match type_name {
                "Sequence" => "Sequence",
                "MutableSequence" => "MutableSequence",
                _ => "list",
            },
            "Ordered, indexable sequence container.",
            "https://docs.python.org/3/library/stdtypes.html#sequence-types-list-tuple-range",
            LIST_METHODS,
        )),
        "str" => Some((
            "str",
            "Immutable sequence of Unicode code points.",
            "https://docs.python.org/3/library/stdtypes.html#text-sequence-type-str",
            STR_METHODS,
        )),
        "set" | "frozenset" => Some((
            if type_name == "frozenset" { "frozenset" } else { "set" },
            "Unordered collection of distinct hashable objects.",
            "https://docs.python.org/3/library/stdtypes.html#set-types-set-frozenset",
            SET_METHODS,
        )),
        "bytes" | "bytearray" => Some((
            if type_name == "bytearray" { "bytearray" } else { "bytes" },
            "Sequence of single 8-bit integers in the range 0 <= x < 256.",
            "https://docs.python.org/3/library/stdtypes.html#binary-sequence-types-bytes-bytearray-memoryview",
            BYTES_METHODS,
        )),
        "tuple" => Some((
            "tuple",
            "Immutable ordered sequence typically used for heterogeneous records.",
            "https://docs.python.org/3/library/stdtypes.html#tuple",
            TUPLE_METHODS,
        )),
        "int" => Some((
            "int",
            "Arbitrary-precision signed integer type.",
            "https://docs.python.org/3/library/functions.html#int",
            INT_METHODS,
        )),
        "float" => Some((
            "float",
            "IEEE 754 double-precision floating-point number.",
            "https://docs.python.org/3/library/functions.html#float",
            FLOAT_METHODS,
        )),
        "Path" | "PurePath" => Some((
            if type_name == "PurePath" { "PurePath" } else { "Path" },
            "Object-oriented filesystem path representing concrete OS paths and file operations.",
            "https://docs.python.org/3/library/pathlib.html#pathlib.Path",
            PATH_METHODS,
        )),
        "TextIO" | "BinaryIO" | "IO" => Some((
            match type_name {
                "BinaryIO" => "BinaryIO",
                "IO" => "IO",
                _ => "TextIO",
            },
            "Buffered I/O stream interface returned by open() and standard streams.",
            "https://docs.python.org/3/library/io.html#io.TextIOBase",
            TEXTIO_METHODS,
        )),
        _ => None,
    }
}

fn lookup_python_builtin_type(
    type_name: &str,
    member: Option<&str>,
    qualified_override: Option<&str>,
    py_version: Option<String>,
) -> Option<ExternalSymbolDoc> {
    let (canon, type_summary, docs_url, methods) = python_builtin_type_spec(type_name)?;
    if let Some(mname) = member {
        let m = methods.iter().find(|x| x.name == mname)?;
        let qname = qualified_override
            .map(String::from)
            .unwrap_or_else(|| format!("{canon}.{mname}"));
        return Some(ExternalSymbolDoc {
            name: m.name.to_string(),
            qualified_name: qname,
            kind: m.kind.to_string(),
            language: "python".into(),
            source_label: "Python builtins".into(),
            package_name: Some("builtins".into()),
            version: py_version,
            signature: Some(m.signature.to_string()),
            return_type: Some(m.return_type.to_string()),
            summary: Some(m.summary.to_string()),
            doc: Some(m.summary.to_string()),
            parameters: parse_py_signature_params(m.signature),
            members: Vec::new(),
            source_path: None,
            line: None,
            docs_url: Some(docs_url.to_string()),
        });
    }
    let members = methods
        .iter()
        .map(|m| ExternalSymbolMember {
            name: m.name.to_string(),
            kind: m.kind.to_string(),
            signature: Some(m.signature.to_string()),
            summary: Some(m.summary.to_string()),
            line: None,
        })
        .collect();
    Some(ExternalSymbolDoc {
        name: canon.to_string(),
        qualified_name: qualified_override.unwrap_or(canon).to_string(),
        kind: "class".into(),
        language: "python".into(),
        source_label: "Python builtins".into(),
        package_name: Some("builtins".into()),
        version: py_version,
        signature: Some(format!("class {canon}")),
        return_type: None,
        summary: Some(type_summary.to_string()),
        doc: Some(type_summary.to_string()),
        parameters: Vec::new(),
        members,
        source_path: None,
        line: None,
        docs_url: Some(docs_url.to_string()),
    })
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
    let mut chain: Vec<&str> = clean_mod.split('.').filter(|s| !s.is_empty()).collect();
    if let Some(sym_raw) = symbol.map(str::trim).filter(|s| !s.is_empty()) {
        for seg in sym_raw.split('.').filter(|s| !s.is_empty()) {
            chain.push(seg);
        }
    }
    if chain.is_empty() {
        return None;
    }

    let mut all_dirs = Vec::with_capacity(env.site_packages_dirs.len() + env.stdlib_dirs.len());
    all_dirs.extend(env.site_packages_dirs.iter().cloned());
    all_dirs.extend(env.stdlib_dirs.iter().cloned());

    // 1. Direct Python builtin/ABC types (e.g. `dict.pop`, `builtins.str.split`, `MutableMapping.pop`, `Path.read_text`)
    let builtin_slice: &[&str] = if chain[0] == "builtins" && chain.len() >= 2 {
        &chain[1..]
    } else {
        &chain[..]
    };
    if !builtin_slice.is_empty() && python_builtin_type_spec(builtin_slice[0]).is_some() {
        let btype = builtin_slice[0];
        let bmember = builtin_slice.get(1).copied();
        let qname = chain.join(".");
        // Prefer real stdlib source when querying ABCs (`Mapping`/`MutableMapping`/`Sequence`) or `Path`
        if let Some(mname) = bmember {
            if matches!(btype, "Mapping" | "MutableMapping" | "Sequence" | "MutableSequence") {
                if let Some((abc_file, _)) = resolve_py_module_in_dirs(&env.stdlib_dirs, &["_collections_abc"]) {
                    let mut hvis = HashSet::new();
                    if let Some(found) = find_py_member_in_class_hierarchy(
                        &abc_file,
                        btype,
                        mname,
                        &all_dirs,
                        0,
                        &mut hvis,
                    ) {
                        let sig = clean_py_signature(&found.def.signature);
                        let (summary, doc) = found
                            .def
                            .doc
                            .as_deref()
                            .map(distill_external_doc)
                            .unwrap_or((None, None));
                        return Some(ExternalSymbolDoc {
                            name: mname.to_string(),
                            qualified_name: qname,
                            kind: found.def.kind,
                            language: "python".into(),
                            source_label: "Python stdlib".into(),
                            package_name: Some("collections.abc".into()),
                            version: env.python_version.clone(),
                            return_type: extract_py_return_type(&sig),
                            parameters: parse_py_signature_params(&sig),
                            signature: Some(sig),
                            summary,
                            doc,
                            members: Vec::new(),
                            source_path: Some(normalize_path(&found.file)),
                            line: Some(found.def.line),
                            docs_url: Some("https://docs.python.org/3/library/collections.abc.html".into()),
                        });
                    }
                }
            }
        }
        return lookup_python_builtin_type(btype, bmember, Some(&qname), env.python_version.clone());
    }

    // 2. Find the LONGEST module/package prefix in `chain` that exists on disk.
    let mut found_mod: Option<(PathBuf, bool, bool, usize)> = None;
    for split_len in (1..=chain.len()).rev() {
        let prefix = &chain[..split_len];
        if let Some((p, pkg)) = resolve_py_module_in_dirs(&env.stdlib_dirs, prefix) {
            found_mod = Some((p, pkg, true, split_len));
            break;
        }
        if let Some((p, pkg)) = resolve_py_module_in_dirs(&env.site_packages_dirs, prefix) {
            found_mod = Some((p, pkg, false, split_len));
            break;
        }
    }
    let (mut cur_file, is_pkg, is_stdlib, split_len) = found_mod?;
    let top_pkg = chain[0];
    let mod_qname = chain[..split_len].join(".");
    let full_qname = chain.join(".");
    let attr_segs = &chain[split_len..];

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

    // 3. Exact module lookup (no remaining attribute hops)
    if attr_segs.is_empty() {
        let text = read_bounded_lib_text(&cur_file).unwrap_or_default();
        let lines: Vec<&str> = text
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .collect();
        let raw_doc = extract_py_module_docstring(&lines);
        let (distilled_sum, distilled_doc) = raw_doc
            .as_deref()
            .map(distill_external_doc)
            .unwrap_or((None, None));
        let summary = distilled_sum.or_else(|| dist.summary.clone());
        let doc = distilled_doc.or_else(|| dist.summary.clone());
        let members = collect_py_module_members(&cur_file, &text, &all_dirs);
        return Some(ExternalSymbolDoc {
            name: chain[split_len - 1].to_string(),
            qualified_name: mod_qname.clone(),
            kind: if is_pkg { "package" } else { "module" }.into(),
            language: "python".into(),
            source_label: source_label.into(),
            package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
            version: dist.version,
            signature: Some(format!("module {mod_qname}")),
            return_type: None,
            summary,
            doc,
            parameters: Vec::new(),
            members,
            source_path: Some(normalize_path(&cur_file)),
            line: Some(1),
            docs_url: dist.docs_url,
        });
    }

    // 4. Multi-hop resolution across submodules (`import ntpath as path`), re-exports,
    //    assignments + factory functions (`environ = _createenviron()` -> `_Environ`),
    //    and class hierarchies (`_Environ(MutableMapping)` -> `_collections_abc.MutableMapping.pop`).
    let mut cur_class: Option<(PathBuf, String)> = None;
    let mut cur_builtin: Option<&'static str> = None;
    let mut last_resolved: Option<ResolvedPyDef> = None;

    for (hop_idx, &seg) in attr_segs.iter().enumerate() {
        let is_last = hop_idx + 1 == attr_segs.len();

        // 4a. Currently on a Python builtin type (e.g. from `x: dict` / `x = {}`)
        if let Some(btype) = cur_builtin {
            if is_last {
                return lookup_python_builtin_type(
                    btype,
                    Some(seg),
                    Some(&full_qname),
                    env.python_version.clone(),
                );
            }
            return None;
        }

        // 4b. Currently on a class in `cls_file` -> resolve method/property/attribute on class hierarchy
        if let Some((ref cls_file, ref cls_name)) = cur_class {
            let mut hvis = HashSet::new();
            if let Some(member_def) = find_py_member_in_class_hierarchy(
                cls_file,
                cls_name,
                seg,
                &all_dirs,
                0,
                &mut hvis,
            ) {
                if is_last {
                    let sig = clean_py_signature(&member_def.def.signature);
                    let (summary, doc) = member_def
                        .def
                        .doc
                        .as_deref()
                        .map(distill_external_doc)
                        .unwrap_or((None, None));
                    return Some(ExternalSymbolDoc {
                        name: seg.to_string(),
                        qualified_name: full_qname,
                        kind: member_def.def.kind,
                        language: "python".into(),
                        source_label: source_label.into(),
                        package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
                        version: dist.version,
                        return_type: extract_py_return_type(&sig),
                        parameters: parse_py_signature_params(&sig),
                        signature: Some(sig),
                        summary,
                        doc,
                        members: member_def.def.members,
                        source_path: Some(normalize_path(&member_def.file)),
                        line: Some(member_def.def.line),
                        docs_url: dist.docs_url,
                    });
                }
                // Intermediate hop returned a property/method with return type annotation?
                if let Some(ret) = extract_py_return_type(&member_def.def.signature) {
                    let ret_base = ret.split('[').next().unwrap_or(&ret).trim();
                    if let Some((canon, _, _, _)) = python_builtin_type_spec(ret_base) {
                        cur_builtin = Some(canon);
                        cur_class = None;
                        continue;
                    }
                    cur_class = Some((member_def.file.clone(), ret_base.to_string()));
                    continue;
                }
                return None;
            }
            // Fallback to builtin type catalog if class or any base maps to a builtin/ABC type
            if let Some((canon, _, _, _)) = python_builtin_type_spec(cls_name) {
                if is_last {
                    return lookup_python_builtin_type(
                        canon,
                        Some(seg),
                        Some(&full_qname),
                        env.python_version.clone(),
                    );
                }
            }
            return None;
        }

        // 4c. Currently on a Python module file (`cur_file`)
        let mod_text = read_bounded_lib_text(&cur_file).unwrap_or_default();
        let (_, _, mod_aliases) = parse_py_reexports_full(&mod_text);

        // Check `import <mod> as <seg>` (e.g. `os.py`: `import ntpath as path` / `import posixpath as path`)
        let matching_aliases: Vec<&PyModuleAlias> = mod_aliases
            .iter()
            .filter(|a| a.local_name == seg)
            .collect();
        if !matching_aliases.is_empty() {
            // On Windows prefer `ntpath` over `posixpath`; on Unix prefer `posixpath` over `ntpath`.
            let preferred = matching_aliases
                .iter()
                .find(|a| {
                    if cfg!(windows) {
                        a.module_name == "ntpath"
                    } else {
                        a.module_name == "posixpath"
                    }
                })
                .or_else(|| matching_aliases.first());
            if let Some(alias) = preferred {
                let alias_segs: Vec<&str> = alias.module_name.split('.').filter(|s| !s.is_empty()).collect();
                if let Some((target_file, target_is_pkg)) = resolve_py_module_in_dirs(&all_dirs, &alias_segs) {
                    cur_file = target_file;
                    if is_last {
                        let t_text = read_bounded_lib_text(&cur_file).unwrap_or_default();
                        let t_lines: Vec<&str> = t_text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
                        let raw_doc = extract_py_module_docstring(&t_lines);
                        let (summary, doc) = raw_doc
                            .as_deref()
                            .map(distill_external_doc)
                            .unwrap_or((None, None));
                        let members = collect_py_module_members(&cur_file, &t_text, &all_dirs);
                        return Some(ExternalSymbolDoc {
                            name: seg.to_string(),
                            qualified_name: full_qname.clone(),
                            kind: if target_is_pkg { "package" } else { "module" }.into(),
                            language: "python".into(),
                            source_label: source_label.into(),
                            package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
                            version: dist.version,
                            signature: Some(format!("module {full_qname} ({})", alias.module_name)),
                            return_type: None,
                            summary,
                            doc,
                            parameters: Vec::new(),
                            members,
                            source_path: Some(normalize_path(&cur_file)),
                            line: Some(1),
                            docs_url: dist.docs_url,
                        });
                    }
                    continue;
                }
            }
        }

        // Look up symbol definition (direct or re-exported) in `cur_file`
        let mut sym_vis = HashSet::new();
        let resolved = lookup_python_symbol_with_reexports(&cur_file, seg, &all_dirs, 0, &mut sym_vis)?;

        if resolved.def.kind == "class" {
            if is_last {
                let sig = clean_py_signature(&resolved.def.signature);
                let (summary, doc) = resolved
                    .def
                    .doc
                    .as_deref()
                    .map(distill_external_doc)
                    .unwrap_or((None, None));
                let mut members = resolved.def.members;
                let mut seen: HashSet<String> = members.iter().map(|m| m.name.clone()).collect();
                collect_inherited_py_class_members(
                    &resolved.file,
                    seg,
                    &all_dirs,
                    0,
                    &mut seen,
                    &mut members,
                );
                return Some(ExternalSymbolDoc {
                    name: seg.to_string(),
                    qualified_name: full_qname,
                    kind: "class".into(),
                    language: "python".into(),
                    source_label: source_label.into(),
                    package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
                    version: dist.version,
                    return_type: None,
                    parameters: Vec::new(),
                    signature: Some(sig),
                    summary,
                    doc,
                    members,
                    source_path: Some(normalize_path(&resolved.file)),
                    line: Some(resolved.def.line),
                    docs_url: dist.docs_url,
                });
            }
            cur_class = Some((resolved.file.clone(), seg.to_string()));
            last_resolved = Some(resolved);
            continue;
        }

        // Variable / constant assignment: infer its underlying class/type (e.g. `environ = _createenviron()` -> `_Environ`)!
        if matches!(resolved.def.kind.as_str(), "variable" | "constant") {
            let file_txt = read_bounded_lib_text(&resolved.file).unwrap_or_default();
            let file_lines: Vec<&str> = file_txt.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
            let inferred = infer_py_assignment_target(
                &file_lines,
                resolved.def.line.saturating_sub(1),
                seg,
            );
            if is_last {
                let mut sig = clean_py_signature(&resolved.def.signature);
                let mut members = Vec::new();
                let (mut summary, mut doc) = resolved
                    .def
                    .doc
                    .as_deref()
                    .map(distill_external_doc)
                    .unwrap_or((None, None));
                if let Some(ref target_name) = inferred {
                    if let Some((canon, bsum, _, _)) = python_builtin_type_spec(target_name) {
                        sig = format!("{seg}: {canon}");
                        if summary.is_none() {
                            summary = Some(bsum.to_string());
                        }
                    } else {
                        let mut cvis = HashSet::new();
                        if let Some(cls) = lookup_python_symbol_with_reexports(
                            &resolved.file,
                            target_name,
                            &all_dirs,
                            0,
                            &mut cvis,
                        ) {
                            if cls.def.kind == "class" {
                                let bases = extract_py_class_bases(&cls.def.signature);
                                if bases.is_empty() {
                                    sig = format!("{seg}: {target_name}");
                                } else {
                                    sig = format!("{seg}: {target_name} ({})", bases.join(", "));
                                }
                                if summary.is_none() {
                                    let (cs, cd) = cls
                                        .def
                                        .doc
                                        .as_deref()
                                        .map(distill_external_doc)
                                        .unwrap_or((None, None));
                                    summary = cs;
                                    if doc.is_none() {
                                        doc = cd;
                                    }
                                }
                                let mut seen = HashSet::new();
                                collect_inherited_py_class_members(
                                    &cls.file,
                                    target_name,
                                    &all_dirs,
                                    0,
                                    &mut seen,
                                    &mut members,
                                );
                            }
                        }
                    }
                }
                return Some(ExternalSymbolDoc {
                    name: seg.to_string(),
                    qualified_name: full_qname,
                    kind: resolved.def.kind,
                    language: "python".into(),
                    source_label: source_label.into(),
                    package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
                    version: dist.version,
                    return_type: None,
                    parameters: Vec::new(),
                    signature: Some(sig),
                    summary,
                    doc,
                    members,
                    source_path: Some(normalize_path(&resolved.file)),
                    line: Some(resolved.def.line),
                    docs_url: dist.docs_url,
                });
            }
            if let Some(target_name) = inferred {
                if let Some((canon, _, _, _)) = python_builtin_type_spec(&target_name) {
                    cur_builtin = Some(canon);
                    continue;
                }
                cur_class = Some((resolved.file.clone(), target_name));
                last_resolved = Some(resolved);
                continue;
            }
            return None;
        }

        // Function definition
        if is_last {
            let sig = clean_py_signature(&resolved.def.signature);
            let (summary, doc) = resolved
                .def
                .doc
                .as_deref()
                .map(distill_external_doc)
                .unwrap_or((None, None));
            return Some(ExternalSymbolDoc {
                name: seg.to_string(),
                qualified_name: full_qname,
                kind: resolved.def.kind,
                language: "python".into(),
                source_label: source_label.into(),
                package_name: dist.name.or_else(|| Some(top_pkg.to_string())),
                version: dist.version,
                return_type: extract_py_return_type(&sig),
                parameters: parse_py_signature_params(&sig),
                signature: Some(sig),
                summary,
                doc,
                members: resolved.def.members,
                source_path: Some(normalize_path(&resolved.file)),
                line: Some(resolved.def.line),
                docs_url: dist.docs_url,
            });
        }
        // Chaining off a function call return type annotation (e.g. `re.compile(...).search`)
        if let Some(ret) = extract_py_return_type(&resolved.def.signature) {
            let ret_base = ret.split('[').next().unwrap_or(&ret).trim();
            if let Some((canon, _, _, _)) = python_builtin_type_spec(ret_base) {
                cur_builtin = Some(canon);
                continue;
            }
            cur_class = Some((resolved.file.clone(), ret_base.to_string()));
            last_resolved = Some(resolved);
            continue;
        }
        return None;
    }

    let _ = last_resolved;
    None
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

fn find_ts_member_in_lines(lines: &[&str], container: &str, member: &str) -> Option<(String, String, Option<String>, usize)> {
    for (idx, &raw_line) in lines.iter().enumerate() {
        let t = raw_line.trim();
        let is_container = t.contains(&format!("class {container}"))
            || t.contains(&format!("interface {container}"))
            || t.contains(&format!("namespace {container}"));
        if !is_container {
            continue;
        }
        let mut depth = 0i32;
        let mut saw_open = false;
        let mut i = idx;
        while i < lines.len().min(idx + 300) {
            let l = lines[i];
            let lt = l.trim();
            if saw_open && depth == 1 && !lt.is_empty() && !lt.starts_with("//") && !lt.starts_with('*') {
                let mut cur = lt;
                for kw in ["export", "declare", "public", "private", "protected", "static", "readonly", "async", "function"] {
                    if let Some(r) = strip_leading_kw(cur, kw) {
                        cur = r;
                    }
                }
                if parse_ident_prefix(cur) == Some(member) {
                    let after = cur[member.len()..].trim_start();
                    let kind = if after.starts_with('(') || after.starts_with('<') {
                        "method"
                    } else if after.starts_with(':') || after.starts_with("?:") {
                        "property"
                    } else {
                        "member"
                    };
                    if kind != "member" {
                        let doc = extract_preceding_doc(lines, i, "ts");
                        return Some((kind.into(), clean_signature(l), doc, i + 1));
                    }
                }
            }
            for ch in l.chars() {
                if ch == '{' {
                    depth += 1;
                    saw_open = true;
                } else if ch == '}' {
                    depth -= 1;
                }
            }
            if saw_open && depth <= 0 {
                break;
            }
            i += 1;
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
        // Multi-hop `Container.member` (e.g. `Client.query`, `promises.readFile`)
        if let Some((container, member)) = sym.split_once('.') {
            if let Some((kind, sig, doc, line)) = find_ts_member_in_lines(&lines, container, member) {
                let (summary, clean_doc) = doc
                    .as_deref()
                    .map(distill_external_doc)
                    .unwrap_or((None, None));
                return Some(ExternalSymbolDoc {
                    name: member.to_string(),
                    qualified_name: format!("{module}.{sym}"),
                    kind,
                    language: language.to_string(),
                    source_label: source_label.into(),
                    package_name: Some(pkg.to_string()),
                    version,
                    signature: Some(sig),
                    return_type: None,
                    summary,
                    doc: clean_doc,
                    parameters: Vec::new(),
                    members: Vec::new(),
                    source_path: Some(normalize_path(&entry_path)),
                    line: Some(line),
                    docs_url,
                });
            }
            // Try subpath `<pkg>/<container>` for namespace re-exports like `fs/promises`
            let sub_spec = match subpath {
                Some(s) => format!("{s}/{container}"),
                None => container.to_string(),
            };
            if let Some(sub_entry) = resolve_ts_dts_entry(&pkg_dir, pkg_json.as_ref(), Some(&sub_spec)) {
                if let Some(sub_txt) = read_bounded_lib_text(&sub_entry) {
                    let sub_lines: Vec<&str> = sub_txt.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
                    let sub_syms = extract_ts_js_symbols(&sub_lines, "ts");
                    if let Some(found) = sub_syms.iter().find(|s| s.name == member) {
                        let (summary, clean_doc) = found
                            .doc
                            .as_deref()
                            .map(distill_external_doc)
                            .unwrap_or((None, None));
                        return Some(ExternalSymbolDoc {
                            name: found.name.clone(),
                            qualified_name: format!("{module}.{sym}"),
                            kind: found.kind.clone(),
                            language: language.to_string(),
                            source_label: source_label.into(),
                            package_name: Some(pkg.to_string()),
                            version,
                            signature: Some(found.signature.clone()),
                            return_type: None,
                            summary,
                            doc: clean_doc,
                            parameters: Vec::new(),
                            members: Vec::new(),
                            source_path: Some(normalize_path(&sub_entry)),
                            line: Some(found.line),
                            docs_url,
                        });
                    }
                }
            }
        }

        if let Some(found) = syms.iter().find(|s| s.name == sym) {
            let (summary, clean_doc) = found
                .doc
                .as_deref()
                .map(distill_external_doc)
                .unwrap_or((None, None));
            return Some(ExternalSymbolDoc {
                name: found.name.clone(),
                qualified_name: format!("{module}.{sym}"),
                kind: found.kind.clone(),
                language: language.to_string(),
                source_label: source_label.into(),
                package_name: Some(pkg.to_string()),
                version,
                signature: Some(found.signature.clone()),
                return_type: None,
                summary,
                doc: clean_doc,
                parameters: Vec::new(),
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
                                    let (summary, clean_doc) = found
                                        .doc
                                        .as_deref()
                                        .map(distill_external_doc)
                                        .unwrap_or((None, None));
                                    return Some(ExternalSymbolDoc {
                                        name: found.name.clone(),
                                        qualified_name: format!("{module}.{sym}"),
                                        kind: found.kind.clone(),
                                        language: language.to_string(),
                                        source_label: source_label.into(),
                                        package_name: Some(pkg.to_string()),
                                        version,
                                        signature: Some(found.signature.clone()),
                                        return_type: None,
                                        summary,
                                        doc: clean_doc,
                                        parameters: Vec::new(),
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
        return_type: None,
        summary: description.clone(),
        doc: description,
        parameters: Vec::new(),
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

fn find_rust_impl_method_in_lines(
    lines: &[&str],
    type_name: &str,
    method: &str,
) -> Option<(String, Option<String>, usize)> {
    let mut in_impl = false;
    let mut depth = 0i32;
    let mut saw_open = false;

    for (idx, &raw_line) in lines.iter().enumerate() {
        let t = raw_line.trim();
        if !in_impl
            && t.starts_with("impl")
            && find_ident_span_in_line(t, type_name, 4).is_some()
            && !t.contains(" for ")
        {
            in_impl = true;
            depth = 0;
            saw_open = false;
        }
        if in_impl {
            if saw_open && depth == 1 {
                let (after_vis, _) = strip_rust_vis(t);
                let cur = strip_leading_kw(after_vis, "const")
                    .or_else(|| strip_leading_kw(after_vis, "async"))
                    .or_else(|| strip_leading_kw(after_vis, "unsafe"))
                    .unwrap_or(after_vis);
                if let Some(r) = strip_leading_kw(cur, "fn") {
                    if parse_ident_prefix(r) == Some(method) {
                        let doc = extract_preceding_doc(lines, idx, "rs");
                        return Some((clean_signature(raw_line), doc, idx + 1));
                    }
                }
            }
            for ch in raw_line.chars() {
                if ch == '{' {
                    depth += 1;
                    saw_open = true;
                } else if ch == '}' {
                    depth -= 1;
                }
            }
            if saw_open && depth <= 0 {
                in_impl = false;
            }
        }
    }
    None
}

fn lookup_rust_external(module: &str, symbol: Option<&str>) -> Option<ExternalSymbolDoc> {
    let mut chain: Vec<&str> = module.trim().split("::").filter(|s| !s.is_empty()).collect();
    if let Some(sym_raw) = symbol.map(str::trim).filter(|s| !s.is_empty()) {
        for seg in sym_raw.split("::").flat_map(|p| p.split('.')).filter(|s| !s.is_empty()) {
            chain.push(seg);
        }
    }
    let &crate_name = chain.first()?;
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

    // Find longest module path prefix that resolves to a `.rs` source file.
    let mut mod_end = 1usize;
    let mut target_file = src_dir.join("lib.rs");
    for split_len in (2..=chain.len()).rev() {
        if let Some(f) = probe_rust_segments(&src_dir, &chain[1..split_len]) {
            target_file = f;
            mod_end = split_len;
            break;
        }
    }

    let text = read_bounded_lib_text(&target_file)?;
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let syms = extract_rust_symbols(&lines, "rs");
    let attr_segs = &chain[mod_end..];
    let full_qname = chain.join("::");

    if !attr_segs.is_empty() {
        if attr_segs.len() >= 2 {
            let type_name = attr_segs[attr_segs.len() - 2];
            let method = attr_segs[attr_segs.len() - 1];
            if let Some((sig, doc, line)) = find_rust_impl_method_in_lines(&lines, type_name, method) {
                let (summary, clean_doc) = doc
                    .as_deref()
                    .map(distill_external_doc)
                    .unwrap_or((None, None));
                return Some(ExternalSymbolDoc {
                    name: method.to_string(),
                    qualified_name: full_qname,
                    kind: "method".into(),
                    language: "rust".into(),
                    source_label: source_label.into(),
                    package_name: Some(crate_name.to_string()),
                    version,
                    signature: Some(sig),
                    return_type: None,
                    summary,
                    doc: clean_doc,
                    parameters: Vec::new(),
                    members: Vec::new(),
                    source_path: Some(normalize_path(&target_file)),
                    line: Some(line),
                    docs_url,
                });
            }
        }
        let target_sym = attr_segs[attr_segs.len() - 1];
        if let Some(found) = syms.iter().find(|s| s.name == target_sym) {
            let (summary, clean_doc) = found
                .doc
                .as_deref()
                .map(distill_external_doc)
                .unwrap_or((None, None));
            return Some(ExternalSymbolDoc {
                name: found.name.clone(),
                qualified_name: full_qname,
                kind: found.kind.clone(),
                language: "rust".into(),
                source_label: source_label.into(),
                package_name: Some(crate_name.to_string()),
                version,
                signature: Some(found.signature.clone()),
                return_type: None,
                summary,
                doc: clean_doc,
                parameters: Vec::new(),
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
    let raw_doc = if !mod_doc.trim().is_empty() {
        Some(clip_chars(mod_doc.trim(), MAX_EXTERNAL_DOC_CHARS))
    } else {
        desc
    };
    let (summary, clean_doc) = raw_doc
        .as_deref()
        .map(distill_external_doc)
        .unwrap_or((None, None));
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
        name: chain.last().copied().unwrap_or(crate_name).to_string(),
        qualified_name: full_qname.clone(),
        kind: "module".into(),
        language: "rust".into(),
        source_label: source_label.into(),
        package_name: Some(crate_name.to_string()),
        version,
        signature: Some(format!("crate {full_qname}")),
        return_type: None,
        summary,
        doc: clean_doc,
        parameters: Vec::new(),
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
        // Multi-hop `ReceiverType.Method` (e.g. `Request.WithContext`)
        if let Some((recv_type, method)) = sym.split_once('.') {
            for f in &go_files {
                let Some(text) = read_bounded_lib_text(f) else { continue };
                let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
                for (idx, &raw_line) in lines.iter().enumerate() {
                    let t = raw_line.trim();
                    if let Some(after_func) = t.strip_prefix("func (") {
                        if let Some(close) = after_func.find(')') {
                            let recv = &after_func[..close];
                            let after_recv = after_func[close + 1..].trim_start();
                            if find_ident_span_in_line(recv, recv_type, 0).is_some()
                                && parse_ident_prefix(after_recv) == Some(method)
                            {
                                let doc = extract_preceding_doc(&lines, idx, "go");
                                let (summary, clean_doc) = doc
                                    .as_deref()
                                    .map(distill_external_doc)
                                    .unwrap_or((None, None));
                                return Some(ExternalSymbolDoc {
                                    name: method.to_string(),
                                    qualified_name: format!("{clean_mod}.{sym}"),
                                    kind: "method".into(),
                                    language: "go".into(),
                                    source_label: source_label.into(),
                                    package_name: Some(clean_mod.to_string()),
                                    version: None,
                                    signature: Some(clean_signature(raw_line)),
                                    return_type: None,
                                    summary,
                                    doc: clean_doc,
                                    parameters: Vec::new(),
                                    members: Vec::new(),
                                    source_path: Some(normalize_path(f)),
                                    line: Some(idx + 1),
                                    docs_url,
                                });
                            }
                        }
                    }
                }
            }
        }
        for f in &go_files {
            let Some(text) = read_bounded_lib_text(f) else { continue };
            let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
            let syms = extract_go_symbols(&lines, "go");
            if let Some(found) = syms.iter().find(|s| s.name == sym) {
                let (summary, clean_doc) = found
                    .doc
                    .as_deref()
                    .map(distill_external_doc)
                    .unwrap_or((None, None));
                return Some(ExternalSymbolDoc {
                    name: found.name.clone(),
                    qualified_name: format!("{clean_mod}.{sym}"),
                    kind: found.kind.clone(),
                    language: "go".into(),
                    source_label: source_label.into(),
                    package_name: Some(clean_mod.to_string()),
                    version: None,
                    signature: Some(found.signature.clone()),
                    return_type: None,
                    summary,
                    doc: clean_doc,
                    parameters: Vec::new(),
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

    let (summary, clean_doc) = pkg_doc
        .as_deref()
        .map(distill_external_doc)
        .unwrap_or((None, None));
    Some(ExternalSymbolDoc {
        name: clean_mod.rsplit('/').next().unwrap_or(clean_mod).to_string(),
        qualified_name: clean_mod.to_string(),
        kind: "package".into(),
        language: "go".into(),
        source_label: source_label.into(),
        package_name: Some(clean_mod.to_string()),
        version: None,
        signature: Some(format!("package {clean_mod}")),
        return_type: None,
        summary,
        doc: clean_doc,
        parameters: Vec::new(),
        members,
        source_path: primary_file.as_deref().map(normalize_path),
        line: Some(1),
        docs_url,
    })
}

// ---------------------------------------------------------------------------
// 5b. Official PowerShell Cmdlet & Parameter Reflection Engine
// ---------------------------------------------------------------------------

const MAX_PS_CACHE_ENTRIES: usize = 256;
const PS_REFLECTION_TIMEOUT: Duration = Duration::from_secs(10);

/// Quote-free static PowerShell script reading the strictly validated command name from
/// `$env:BYNDERY_PS_CMD` (zero string interpolation / zero command injection possible).
const PS_REFLECTION_SCRIPT: &str = r#"$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
$n = $env:BYNDERY_PS_CMD
if ([string]::IsNullOrWhiteSpace($n)) { exit 1 }
$cmd = Get-Command -Name $n -ErrorAction Stop | Select-Object -First 1
$aliasFor = $null
$resolved = $cmd
if ($cmd.CommandType -eq 'Alias') {
  $targetName = if ($cmd.ResolvedCommand) { $cmd.ResolvedCommand.Name } else { [string]$cmd.Definition }
  if (-not [string]::IsNullOrWhiteSpace($targetName)) {
    $aliasFor = $targetName.Trim()
    try {
      $resolved = Get-Command -Name $aliasFor -ErrorAction Stop | Select-Object -First 1
    } catch {}
  }
}
$help = Get-Help -Name $resolved.Name -ErrorAction SilentlyContinue
$defText = ([string]$resolved.Definition).Trim()
$rawSynopsis = ([string]$help.Synopsis).Trim()
$synopsis = if ($rawSynopsis -and $rawSynopsis -ne $defText -and -not $rawSynopsis.StartsWith(($resolved.Name + ' ['))) { $rawSynopsis } else { '' }
$desc = (($help.description | ForEach-Object { $_.Text }) -join [char]10).Trim()
$helpUri = ''
if ($resolved.HelpUri) { $helpUri = [string]$resolved.HelpUri }
elseif ($help.relatedLinks -and $help.relatedLinks.navigationLink) {
  $firstUri = ($help.relatedLinks.navigationLink | Where-Object { $_.uri } | Select-Object -First 1).uri
  if ($firstUri) { $helpUri = [string]$firstUri }
}
$helpParamDesc = @{}
if ($help.parameters -and $help.parameters.parameter) {
  foreach ($hp in $help.parameters.parameter) {
    $pName = [string]$hp.name
    $pText = (($hp.description | ForEach-Object { $_.Text }) -join ' ').Trim()
    if ($pName -and $pText) { $helpParamDesc[$pName.ToLowerInvariant()] = $pText }
  }
}
$syntaxLines = @()
if ($resolved.ParameterSets) {
  foreach ($ps in $resolved.ParameterSets) {
    $s = ($resolved.Name + ' ' + $ps.ToString()).Trim()
    if ($s) { $syntaxLines += $s }
  }
}
if ($syntaxLines.Count -eq 0 -and $defText) {
  $syntaxLines = @($defText -split '\r?\n' | Where-Object { $_.Trim() -ne '' } | Select-Object -First 6)
}
$paramMap = [ordered]@{}
if ($resolved.ParameterSets) {
  foreach ($ps in $resolved.ParameterSets) {
    foreach ($p in $ps.Parameters) {
      $k = $p.Name.ToLowerInvariant()
      if (-not $paramMap.Contains($k)) {
        $validVals = @()
        try {
          if ($p.ParameterType -and $p.ParameterType.IsEnum) {
            $validVals = @([Enum]::GetNames($p.ParameterType) | Select-Object -First 24)
          }
        } catch {}
        if ($validVals.Count -eq 0 -and $p.Attributes) {
          foreach ($attr in $p.Attributes) {
            if ($attr -is [System.Management.Automation.ValidateSetAttribute]) {
              $validVals = @($attr.ValidValues | Select-Object -First 24)
              break
            }
          }
        }
        $pDesc = if ($helpParamDesc.ContainsKey($k)) { $helpParamDesc[$k] } else { '' }
        $paramMap[$k] = [pscustomobject]@{
          name = $p.Name
          type = if ($p.ParameterType) { $p.ParameterType.Name } else { 'Object' }
          mandatory = [bool]$p.IsMandatory
          position = if ($p.Position -ge 0) { [int]$p.Position } else { $null }
          pipeline = [bool]($p.ValueFromPipeline -or $p.ValueFromPipelineByPropertyName)
          aliases = @($p.Aliases)
          validValues = $validVals
          parameterSets = @($ps.Name)
          description = $pDesc
        }
      } else {
        $ex = $paramMap[$k]
        if ($p.IsMandatory) { $ex.mandatory = $true }
        if ($null -eq $ex.position -and $p.Position -ge 0) { $ex.position = [int]$p.Position }
        if ($p.ValueFromPipeline -or $p.ValueFromPipelineByPropertyName) { $ex.pipeline = $true }
        if ($ex.parameterSets -notcontains $ps.Name) { $ex.parameterSets += $ps.Name }
      }
    }
  }
}
$result = [pscustomobject]@{
  psVersion = $PSVersionTable.PSVersion.ToString()
  name = $resolved.Name
  queriedName = $cmd.Name
  aliasFor = $aliasFor
  commandType = [string]$resolved.CommandType
  moduleName = [string]$resolved.ModuleName
  moduleVersion = if ($resolved.Module -and $resolved.Module.Version) { $resolved.Module.Version.ToString() } else { '' }
  helpUri = $helpUri
  syntax = $syntaxLines
  synopsis = $synopsis
  description = $desc
  parameters = @($paramMap.Values)
}
$result | ConvertTo-Json -Depth 6 -Compress"#;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PsRawParam {
    name: String,
    #[serde(default, rename = "type")]
    type_name: String,
    #[serde(default)]
    mandatory: bool,
    #[serde(default)]
    position: Option<i32>,
    #[serde(default)]
    pipeline: bool,
    #[serde(default)]
    aliases: Vec<String>,
    #[serde(default)]
    valid_values: Vec<String>,
    #[serde(default)]
    parameter_sets: Vec<String>,
    #[serde(default)]
    description: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PsCmdletMeta {
    #[serde(default)]
    ps_version: String,
    name: String,
    #[serde(default)]
    queried_name: String,
    #[serde(default)]
    alias_for: Option<String>,
    #[serde(default)]
    command_type: String,
    #[serde(default)]
    module_name: String,
    #[serde(default)]
    module_version: String,
    #[serde(default)]
    help_uri: String,
    #[serde(default)]
    syntax: Vec<String>,
    #[serde(default)]
    synopsis: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    parameters: Vec<PsRawParam>,
}

static PS_CMD_CACHE: OnceLock<Mutex<HashMap<String, Option<PsCmdletMeta>>>> = OnceLock::new();

fn ps_cmd_cache() -> &'static Mutex<HashMap<String, Option<PsCmdletMeta>>> {
    PS_CMD_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_valid_ps_command_name(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z][A-Za-z0-9_.-]{0,80}$").expect("ps cmd regex"))
        .is_match(name)
}

fn is_valid_ps_param_name(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z][A-Za-z0-9_]{0,80}$").expect("ps param regex"))
        .is_match(name)
}

fn is_valid_exec_name(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    !name.contains("..")
        && RE
            .get_or_init(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_.+-]{0,80}$").expect("exec regex"))
            .is_match(name)
}

fn is_ps_common_parameter(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "verbose"
            | "debug"
            | "erroraction"
            | "warningaction"
            | "informationaction"
            | "progressaction"
            | "errorvariable"
            | "warningvariable"
            | "informationvariable"
            | "outvariable"
            | "outbuffer"
            | "pipelinevariable"
    )
}

fn find_executable_on_path(name: &str) -> Option<PathBuf> {
    let trimmed = name.trim();
    if !is_valid_exec_name(trimmed) {
        return None;
    }

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let ds = dir.to_string_lossy();
            if ds.is_empty() || ds.starts_with(r"\\") || ds.starts_with("//") {
                continue;
            }
            if !search_dirs.contains(&dir) {
                search_dirs.push(dir);
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let win_apps = PathBuf::from(local).join("Microsoft").join("WindowsApps");
            if win_apps.is_dir() && !search_dirs.contains(&win_apps) {
                search_dirs.push(win_apps);
            }
        }
        let ps7 = PathBuf::from(r"C:\Program Files\PowerShell\7");
        if ps7.is_dir() && !search_dirs.contains(&ps7) {
            search_dirs.push(ps7);
        }
    }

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

    for dir in search_dirs {
        #[cfg(windows)]
        {
            for ext in &exts {
                let cand = if ext.is_empty() {
                    dir.join(trimmed)
                } else {
                    dir.join(format!("{trimmed}{ext}"))
                };
                // Note: Windows App Execution Aliases (like `wt.exe`) can be reparse points;
                // `symlink_metadata` / `exists` detects them cleanly!
                if cand.is_file() || std::fs::symlink_metadata(&cand).is_ok_and(|m| !m.is_dir()) {
                    return Some(cand);
                }
            }
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let cand = dir.join(trimmed);
            if cand.is_file()
                && std::fs::metadata(&cand)
                    .map(|m| m.permissions().mode() & 0o111 != 0)
                    .unwrap_or(false)
            {
                return Some(cand);
            }
        }
    }
    None
}

fn find_powershell_host_binary() -> Option<PathBuf> {
    if let Some(p) = find_executable_on_path("pwsh") {
        return Some(p);
    }
    #[cfg(windows)]
    {
        if let Some(p) = find_executable_on_path("powershell.exe") {
            return Some(p);
        }
        let sys_ps = PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        if sys_ps.is_file() {
            return Some(sys_ps);
        }
    }
    None
}

fn run_ps_reflection_subprocess(cmd_name: &str) -> Option<PsCmdletMeta> {
    let host_bin = find_powershell_host_binary()?;
    let mut cmd = std::process::Command::new(&host_bin);
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-OutputFormat",
        "Text",
        "-Command",
        PS_REFLECTION_SCRIPT,
    ])
    .env("BYNDERY_PS_CMD", cmd_name)
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;

    // Read stdout on a tiny helper thread so large JSON never fills the OS pipe buffer and deadlocks.
    let reader = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::with_capacity(4096);
        let _ = (&mut stdout).take(512 * 1024).read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + PS_REFLECTION_TIMEOUT;
    let exited_ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break false;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };

    let raw_bytes = reader.join().ok()?;
    if !exited_ok || raw_bytes.is_empty() {
        return None;
    }
    let text = String::from_utf8_lossy(&raw_bytes);
    let trimmed = text.trim();
    // Skip any stray leading BOM or prefix before JSON `{`
    let json_start = trimmed.find('{')?;
    serde_json::from_str::<PsCmdletMeta>(&trimmed[json_start..]).ok()
}

fn query_ps_cmdlet_cached(cmd_name: &str) -> Option<PsCmdletMeta> {
    if !is_valid_ps_command_name(cmd_name) {
        return None;
    }
    let key = cmd_name.to_ascii_lowercase();
    {
        let cache = ps_cmd_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.get(&key) {
            return cached.clone();
        }
    }
    let fetched = run_ps_reflection_subprocess(cmd_name);
    {
        let mut cache = ps_cmd_cache().lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= MAX_PS_CACHE_ENTRIES && !cache.contains_key(&key) {
            cache.clear();
        }
        cache.insert(key, fetched.clone());
    }
    fetched
}

fn format_ps_param_signature(p: &PsRawParam) -> String {
    let t = p.type_name.trim();
    if t.eq_ignore_ascii_case("SwitchParameter") || t.is_empty() {
        format!("-{}", p.name)
    } else {
        format!("-{} <{t}>", p.name)
    }
}

fn to_external_ps_param(p: &PsRawParam) -> ExternalSymbolParam {
    ExternalSymbolParam {
        name: format!("-{}", p.name),
        type_name: (!p.type_name.trim().is_empty()).then(|| p.type_name.clone()),
        default_value: None,
        description: (!p.description.trim().is_empty()).then(|| p.description.trim().to_string()),
        mandatory: p.mandatory,
        position: p.position,
        pipeline: p.pipeline,
        aliases: p.aliases.clone(),
        valid_values: p.valid_values.clone(),
        parameter_sets: p
            .parameter_sets
            .iter()
            .filter(|s| *s != "__AllParameterSets")
            .cloned()
            .collect(),
    }
}

fn lookup_path_executable(exec_name: &str) -> Option<ExternalSymbolDoc> {
    let clean = exec_name.trim().trim_matches(['"', '\'']);
    let resolved = find_executable_on_path(clean)?;
    let norm = normalize_path(&resolved);
    let fname = resolved
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(clean)
        .to_string();
    let size_note = std::fs::metadata(&resolved)
        .ok()
        .filter(|m| m.len() > 0)
        .map(|m| {
            if m.len() >= 1024 * 1024 {
                format!(" ({:.1} MiB)", m.len() as f64 / (1024.0 * 1024.0))
            } else if m.len() >= 1024 {
                format!(" ({:.1} KiB)", m.len() as f64 / 1024.0)
            } else {
                format!(" ({} B)", m.len())
            }
        })
        .unwrap_or_default();
    let summary = format!("Executable resolved on PATH at {norm}{size_note}.");
    Some(ExternalSymbolDoc {
        name: fname.clone(),
        qualified_name: fname,
        kind: "executable".into(),
        language: "powershell".into(),
        source_label: "PATH executable".into(),
        package_name: None,
        version: None,
        signature: Some(norm.clone()),
        return_type: None,
        summary: Some(summary.clone()),
        doc: Some(summary),
        parameters: Vec::new(),
        members: Vec::new(),
        source_path: Some(norm),
        line: None,
        docs_url: None,
    })
}

fn lookup_powershell_external(module: &str, symbol: Option<&str>) -> Option<ExternalSymbolDoc> {
    let mod_clean = module.trim();
    if mod_clean == "__exec__" {
        let exec = symbol.map(str::trim).filter(|s| !s.is_empty())?;
        return lookup_path_executable(exec);
    }

    let meta = query_ps_cmdlet_cached(mod_clean)?;
    let source_label = if !meta.ps_version.is_empty() {
        let major_minor: Vec<&str> = meta.ps_version.split('.').take(2).collect();
        format!("PowerShell {}", major_minor.join("."))
    } else {
        "PowerShell".to_string()
    };
    let package_name = (!meta.module_name.trim().is_empty()).then(|| meta.module_name.clone());
    let version = (!meta.module_version.trim().is_empty()).then(|| meta.module_version.clone());
    let docs_url = (!meta.help_uri.trim().is_empty()).then(|| meta.help_uri.clone());

    // Parameter lookup: e.g. `module: "Start-Process"`, `symbol: Some("-Verb")` or `Some("Verb")`
    if let Some(raw_param) = symbol.map(str::trim).filter(|s| !s.is_empty()) {
        let clean_param = raw_param.trim_start_matches('-');
        if !is_valid_ps_param_name(clean_param) {
            return None;
        }
        let found = meta.parameters.iter().find(|p| {
            p.name.eq_ignore_ascii_case(clean_param)
                || p.aliases
                    .iter()
                    .any(|a| a.eq_ignore_ascii_case(clean_param))
        })?;

        let param_struct = to_external_ps_param(found);
        let sig = format_ps_param_signature(found);
        let mut meta_notes: Vec<String> = Vec::new();
        meta_notes.push(if found.mandatory {
            "Required".into()
        } else {
            "Optional".into()
        });
        if let Some(pos) = found.position {
            meta_notes.push(format!("Position {pos}"));
        } else {
            meta_notes.push("Named".into());
        }
        if found.pipeline {
            meta_notes.push("Accepts pipeline input".into());
        }
        let non_all_sets: Vec<&str> = found
            .parameter_sets
            .iter()
            .map(String::as_str)
            .filter(|s| *s != "__AllParameterSets")
            .collect();
        if !non_all_sets.is_empty() {
            meta_notes.push(format!("Parameter set: {}", non_all_sets.join(", ")));
        }
        if !found.valid_values.is_empty() {
            meta_notes.push(format!("Allowed values: {}", found.valid_values.join(", ")));
        }
        if !found.aliases.is_empty() {
            let alias_list: Vec<String> = found.aliases.iter().map(|a| format!("-{a}")).collect();
            meta_notes.push(format!("Aliases: {}", alias_list.join(", ")));
        }

        let help_desc = found.description.trim();
        let summary = if !help_desc.is_empty() {
            Some(clip_chars(help_desc, 260))
        } else {
            None
        };
        let doc = if !help_desc.is_empty() {
            Some(format!("{help_desc}\n\n{}", meta_notes.join(" · ")))
        } else {
            Some(meta_notes.join(" · "))
        };

        return Some(ExternalSymbolDoc {
            name: format!("-{}", found.name),
            qualified_name: format!("{} -{}", meta.name, found.name),
            kind: "parameter".into(),
            language: "powershell".into(),
            source_label,
            package_name,
            version,
            signature: Some(sig),
            return_type: (!found.type_name.trim().is_empty()).then(|| found.type_name.clone()),
            summary,
            doc,
            parameters: vec![param_struct],
            members: Vec::new(),
            source_path: None,
            line: None,
            docs_url,
        });
    }

    // Cmdlet / Function / Alias lookup
    let kind = match meta.command_type.to_ascii_lowercase().as_str() {
        "cmdlet" => "cmdlet",
        "function" | "filter" => "function",
        "alias" => "alias",
        "application" => "executable",
        _ => "cmdlet",
    };

    let visible_params: Vec<&PsRawParam> = meta
        .parameters
        .iter()
        .filter(|p| !is_ps_common_parameter(&p.name))
        .collect();
    let parameters: Vec<ExternalSymbolParam> = visible_params
        .iter()
        .map(|p| to_external_ps_param(p))
        .collect();
    let members: Vec<ExternalSymbolMember> = visible_params
        .iter()
        .take(MAX_EXTERNAL_MEMBERS)
        .map(|p| ExternalSymbolMember {
            name: format!("-{}", p.name),
            kind: "parameter".into(),
            signature: Some(format_ps_param_signature(p)),
            summary: (!p.description.trim().is_empty())
                .then(|| clip_chars(p.description.trim(), 160)),
            line: None,
        })
        .collect();

    let signature = if !meta.syntax.is_empty() {
        Some(meta.syntax.join("\n"))
    } else {
        Some(meta.name.clone())
    };
    let synopsis = meta.synopsis.trim();
    let description = meta.description.trim();
    let summary = if !synopsis.is_empty() {
        Some(clip_chars(synopsis, 260))
    } else if !description.is_empty() {
        first_doc_summary(description)
    } else {
        meta.alias_for
            .as_ref()
            .map(|target| format!("Alias for {target}."))
    };
    let doc = if !description.is_empty() {
        Some(clip_chars(description, 2_000))
    } else {
        summary.clone()
    };
    let qname = if !meta.queried_name.is_empty()
        && !meta.queried_name.eq_ignore_ascii_case(&meta.name)
    {
        format!("{} ({})", meta.name, meta.queried_name)
    } else {
        meta.name.clone()
    };

    Some(ExternalSymbolDoc {
        name: meta.name,
        qualified_name: qname,
        kind: kind.into(),
        language: "powershell".into(),
        source_label,
        package_name,
        version,
        signature,
        return_type: None,
        summary,
        doc,
        parameters,
        members,
        source_path: None,
        line: None,
        docs_url,
    })
}

/// Resolves an external library module, multi-hop symbol chain, or PowerShell cmdlet/parameter
/// (Python stdlib/site-packages/builtins, PowerShell reflection + PATH executables,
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
        "powershell" | "ps1" | "psm1" | "psd1" | "pwsh" => {
            lookup_powershell_external(mod_clean, symbol)
        }
        "typescript" | "typescriptreact" | "tsx" | "javascript" | "javascriptreact" | "jsx"
        | "ts" | "js" | "mjs" | "cjs" => {
            let canonical = if lang.contains("java")
                || lang == "js"
                || lang == "jsx"
                || lang == "mjs"
                || lang == "cjs"
            {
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

    #[test]
    fn multi_hop_python_resolution_distills_docs_and_walks_factory_bases_and_builtins() {
        // 1. Docstring distiller strips `This exports:` walls, Sphinx markup, and `D.pop(...) -> v,` echoes
        let raw_os_doc = "OS routines for NT or Posix depending on what system we're on.\n\nThis exports:\n  - all functions from posix or nt\n  - os.path is either posixpath or ntpath\n\nPrograms that import and use 'os' stand a better chance of being portable.\n";
        let (sum, cleaned) = distill_external_doc(raw_os_doc);
        assert_eq!(
            sum.as_deref(),
            Some("OS routines for NT or Posix depending on what system we're on.")
        );
        assert!(!cleaned.as_deref().unwrap().contains("This exports:"));
        assert!(!cleaned.as_deref().unwrap().contains("Programs that import"));

        let (pop_sum, _) = distill_external_doc("D.pop(k[,d]) -> v, remove specified key and return the corresponding value.");
        assert_eq!(
            pop_sum.as_deref(),
            Some("Remove specified key and return the corresponding value.")
        );

        // 2. Python signature cleanup & parameter parsing
        let cleaned_sig = clean_py_signature("def pop(self, key: str, default=__marker) -> str:");
        assert_eq!(cleaned_sig, "def pop(self, key: str, default=...) -> str:");
        let params = parse_py_signature_params(&cleaned_sig);
        assert_eq!(params.len(), 2);
        assert_eq!(params[0].name, "key");
        assert_eq!(params[0].type_name.as_deref(), Some("str"));
        assert!(params[0].mandatory);
        assert_eq!(params[1].name, "default");
        assert_eq!(params[1].default_value.as_deref(), Some("..."));
        assert!(!params[1].mandatory);

        // 3. Synthetic multi-hop Python package: factory function -> class -> cross-file base -> method + alias submodule
        let dir = std::env::temp_dir().join(format!("byndery-multihop-{}", uuid::Uuid::new_v4()));
        let site = if cfg!(windows) {
            dir.join(".venv").join("Lib").join("site-packages")
        } else {
            dir.join(".venv").join("lib").join("python3.12").join("site-packages")
        };
        std::fs::create_dir_all(&site).unwrap();
        std::fs::write(
            site.join("fake_abc.py"),
            "class FakeMapping:\n    def get(self, key, default=None):\n        \"\"\"D.get(k[,d]) -> D[k] if k in D, else d.\"\"\"\n        return default\n\nclass FakeMutableMapping(FakeMapping):\n    def pop(self, key, default=__marker):\n        \"\"\"D.pop(k[,d]) -> v, remove specified key and return the corresponding value.\"\"\"\n        pass\n",
        )
        .unwrap();
        std::fs::write(
            site.join("fake_path_impl.py"),
            "def join(a: str, *paths: str) -> str:\n    \"\"\"Join two or more pathname components.\"\"\"\n    return a\n",
        )
        .unwrap();
        std::fs::write(
            site.join("fake_os.py"),
            "\"\"\"Operating system helpers.\n\nThis exports:\n  - lots of noise\n\"\"\"\nfrom fake_abc import FakeMutableMapping\nimport fake_path_impl as path\n\nclass _FakeEnviron(FakeMutableMapping):\n    \"\"\"Mapping representing process environment variables.\"\"\"\n    def copy(self):\n        return {}\n\ndef _createenviron():\n    return _FakeEnviron()\n\nenviron = _createenviron()\n",
        )
        .unwrap();

        let root = normalize_path(&dir);

        // `fake_os` + `environ.pop` AND `fake_os.environ` + `pop` both resolve to `fake_abc.py`!
        for (m, s) in [("fake_os", Some("environ.pop")), ("fake_os.environ", Some("pop"))] {
            let doc = lookup_external(&root, "python", m, s, None)
                .unwrap()
                .expect("resolve multi-hop environ.pop");
            assert_eq!(doc.name, "pop");
            assert_eq!(doc.qualified_name, "fake_os.environ.pop");
            assert_eq!(doc.kind, "method");
            assert!(doc.signature.as_deref().unwrap().contains("default=..."));
            assert!(doc.source_path.as_deref().unwrap().ends_with("fake_abc.py"));
            assert!(doc.summary.as_deref().unwrap().starts_with("Remove specified key"));
            assert_eq!(doc.parameters.len(), 2);
        }

        // 2-level inheritance: `_FakeEnviron` -> `FakeMutableMapping` -> `FakeMapping.get`!
        let get_doc = lookup_external(&root, "python", "fake_os", Some("environ.get"), None)
            .unwrap()
            .expect("resolve 2-level inherited environ.get");
        assert_eq!(get_doc.name, "get");
        assert!(get_doc.source_path.as_deref().unwrap().ends_with("fake_abc.py"));

        // `fake_os.environ` returns variable with inferred type + inherited members (`pop`, `get`, `copy`)!
        let env_doc = lookup_external(&root, "python", "fake_os", Some("environ"), None)
            .unwrap()
            .expect("resolve fake_os.environ");
        assert!(env_doc.signature.as_deref().unwrap().contains("_FakeEnviron"));
        assert!(env_doc.members.iter().any(|m| m.name == "pop"));
        assert!(env_doc.members.iter().any(|m| m.name == "copy"));

        // `fake_os.path.join` follows `import fake_path_impl as path`!
        let join_doc = lookup_external(&root, "python", "fake_os.path", Some("join"), None)
            .unwrap()
            .expect("resolve fake_os.path.join");
        assert_eq!(join_doc.name, "join");
        assert_eq!(join_doc.return_type.as_deref(), Some("str"));
        assert!(join_doc.source_path.as_deref().unwrap().ends_with("fake_path_impl.py"));

        // Builtin types resolve directly (`dict.pop`, `str.split`, `Path.read_text`)
        let dict_pop = lookup_external(&root, "python", "dict", Some("pop"), None)
            .unwrap()
            .expect("resolve dict.pop");
        assert_eq!(dict_pop.kind, "method");
        assert_eq!(dict_pop.return_type.as_deref(), Some("_VT | _T"));
        assert_eq!(dict_pop.parameters.len(), 2);

        let str_split = lookup_external(&root, "python", "builtins", Some("str.split"), None)
            .unwrap()
            .expect("resolve builtins.str.split");
        assert_eq!(str_split.return_type.as_deref(), Some("list[str]"));

        // 4. Real host Python stdlib test for `os.environ.pop`, `os.path.join`, and `pathlib.Path.read_text`!
        if let Ok(Some(os_mod)) = lookup_external(&root, "python", "os", None, None) {
            assert!(!os_mod.doc.as_deref().unwrap_or("").contains("This exports:"));
            let pop_real = lookup_external(&root, "python", "os", Some("environ.pop"), None)
                .unwrap()
                .expect("real host os.environ.pop must resolve");
            assert_eq!(pop_real.name, "pop");
            assert_eq!(pop_real.qualified_name, "os.environ.pop");
            assert!(pop_real.signature.as_deref().unwrap().contains("def pop("));
            assert!(!pop_real.signature.as_deref().unwrap().contains("__marker"));
            assert!(pop_real.source_path.as_deref().unwrap_or("").contains("_collections_abc.py"));

            let pop_alt = lookup_external(&root, "python", "os.environ", Some("pop"), None)
                .unwrap()
                .expect("real host (os.environ, pop) must resolve");
            assert_eq!(pop_alt.name, "pop");

            let join_real = lookup_external(&root, "python", "os.path", Some("join"), None)
                .unwrap()
                .expect("real host os.path.join must resolve");
            assert_eq!(join_real.name, "join");

            let read_text = lookup_external(&root, "python", "pathlib", Some("Path.read_text"), None)
                .unwrap()
                .expect("real host pathlib.Path.read_text must resolve");
            assert_eq!(read_text.name, "read_text");
        }

        // 5. JS/TS multi-hop class member resolution
        let nm_pkg = dir.join("node_modules").join("multi-kit");
        std::fs::create_dir_all(&nm_pkg).unwrap();
        std::fs::write(
            nm_pkg.join("package.json"),
            r#"{"name":"multi-kit","version":"1.0.0","types":"index.d.ts"}"#,
        )
        .unwrap();
        std::fs::write(
            nm_pkg.join("index.d.ts"),
            "export declare class ApiClient {\n  /** Sends an RPC request. */\n  send(endpoint: string): Promise<Response>;\n}\n",
        )
        .unwrap();
        let ts_meth = lookup_external(&root, "typescript", "multi-kit", Some("ApiClient.send"), None)
            .unwrap()
            .expect("resolve multi-kit ApiClient.send");
        assert_eq!(ts_meth.kind, "method");
        assert!(ts_meth.summary.as_deref().unwrap().contains("RPC request"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn powershell_reflection_validates_inputs_and_resolves_start_process_and_verb() {
        // Strict validation blocks injection payloads before spawning anything.
        assert!(is_valid_ps_command_name("Start-Process"));
        assert!(is_valid_ps_command_name("Get-ChildItem"));
        assert!(!is_valid_ps_command_name("Start-Process; calc"));
        assert!(!is_valid_ps_command_name("$(whoami)"));
        assert!(!is_valid_ps_command_name("Start-Process | Out-Null"));
        assert!(!is_valid_ps_command_name("Start-Process`nwhoami"));
        assert!(!is_valid_ps_param_name("Verb; rm -rf"));
        assert!(!is_valid_exec_name("../cmd.exe"));
        assert!(!is_valid_exec_name("wt.exe;calc"));

        assert_eq!(
            lookup_external("", "powershell", "Start-Process; calc", None, None).unwrap(),
            None
        );

        // Live host PowerShell reflection check when pwsh or powershell.exe is installed
        if find_powershell_host_binary().is_some() {
            let sp = lookup_external("", "powershell", "Start-Process", None, None)
                .unwrap()
                .expect("resolve Start-Process via PowerShell reflection");
            assert_eq!(sp.name, "Start-Process");
            assert_eq!(sp.kind, "cmdlet");
            assert_eq!(sp.package_name.as_deref(), Some("Microsoft.PowerShell.Management"));
            assert!(sp.signature.as_deref().unwrap().contains("-FilePath"));
            assert!(sp.parameters.iter().any(|p| p.name == "-FilePath" && p.mandatory && p.position == Some(0)));

            // Parameter-specific lookup that exists across Windows, Linux, and macOS: `-FilePath`
            let fp = lookup_external("", "powershell", "Start-Process", Some("-FilePath"), None)
                .unwrap()
                .expect("resolve Start-Process -FilePath");
            assert_eq!(fp.name, "-FilePath");
            assert_eq!(fp.qualified_name, "Start-Process -FilePath");
            assert_eq!(fp.kind, "parameter");
            assert_eq!(fp.signature.as_deref(), Some("-FilePath <String>"));
            assert_eq!(fp.parameters.len(), 1);
            assert!(fp.parameters[0].mandatory);

            // Windows-only Start-Process parameters (`-Verb`, `-WindowStyle`, `UseShellExecute` set)
            #[cfg(windows)]
            {
                assert!(sp.parameters.iter().any(|p| p.name == "-Verb"));
                let ws_param = sp
                    .parameters
                    .iter()
                    .find(|p| p.name == "-WindowStyle")
                    .expect("-WindowStyle param present");
                assert!(ws_param.valid_values.iter().any(|v| v == "Hidden"));

                let verb = lookup_external("", "powershell", "Start-Process", Some("-Verb"), None)
                    .unwrap()
                    .expect("resolve Start-Process -Verb");
                assert_eq!(verb.name, "-Verb");
                assert_eq!(verb.qualified_name, "Start-Process -Verb");
                assert_eq!(verb.kind, "parameter");
                assert_eq!(verb.signature.as_deref(), Some("-Verb <String>"));
                assert_eq!(verb.parameters.len(), 1);
                assert!(verb.parameters[0].parameter_sets.iter().any(|s| s == "UseShellExecute"));
            }

            // Alias lookup (`saps` -> `Start-Process`)
            let alias = lookup_external("", "powershell", "saps", None, None)
                .unwrap()
                .expect("resolve alias saps");
            assert_eq!(alias.name, "Start-Process");

            // Executable lookup via `__exec__`
            let ps_exec = lookup_external("", "powershell", "__exec__", Some("powershell.exe"), None).unwrap();
            #[cfg(windows)]
            {
                let ex = ps_exec.expect("resolve powershell.exe on PATH");
                assert_eq!(ex.kind, "executable");
                assert!(ex.source_path.as_deref().unwrap().to_ascii_lowercase().ends_with("powershell.exe"));
            }
            #[cfg(not(windows))]
            let _ = ps_exec;
        }
    }
}
