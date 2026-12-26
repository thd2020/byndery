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

const MAX_SYMBOL_FILE_BYTES: u64 = 1_536 * 1024; // 1.5 MiB
const MAX_CACHE_ENTRIES: usize = 6_000;
const EVICT_BATCH_SIZE: usize = 1_000;
const MAX_DOC_CHARS: usize = 600;
const MAX_LINE_PREVIEW_CHARS: usize = 1_000;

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
    if buf[..buf.len().min(8192)].contains(&0) {
        return None;
    }
    let content_bytes = buf.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&buf);
    let text = String::from_utf8(content_bytes.to_vec())
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Some((mtime_bits, size, text))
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
        let mut cache = symbol_cache().lock().unwrap();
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
        let mut cache = symbol_cache().lock().unwrap();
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
    let col = line[..byte_start].encode_utf16().count() + 1;
    let span = line[byte_start..byte_end].encode_utf16().count();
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
    let mut offset = min_byte_offset.min(line.len());
    while let Some(rel) = line[offset..].find(ident) {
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
        offset = start + 1;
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
                        push_sym(&mut out, lines, idx, ext, name, "method", exported, indent + close);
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
                if let Some(space_pos) = before_paren.rfind(|c: char| c.is_whitespace() || c == '*' || c == '&') {
                    let candidate = before_paren[space_pos + 1..].trim();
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
            let prefix = trimmed.chars().next().unwrap();
            let rest = &trimmed[1..];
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

fn extract_shell_symbols(lines: &[&str], ext: &str) -> Vec<ExtractedSymbol> {
    let mut out = Vec::new();
    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = raw_line.len() - raw_line.trim_start().len();

        if let Some(r) = strip_leading_kw(trimmed, "function") {
            let end = r
                .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '-' | ':')))
                .unwrap_or(r.len());
            if end > 0 {
                let name = &r[..end];
                let byte_start = raw_line[indent..].find(name).map(|o| indent + o).unwrap_or(indent);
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
        "py" | "pyi" => extract_python_symbols(&lines, ext),
        "go" => extract_go_symbols(&lines, ext),
        "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" | "java" | "cs" | "kt" | "kts"
        | "swift" => extract_c_family_symbols(&lines, ext),
        "css" | "scss" | "less" => extract_css_symbols(&lines, ext),
        "md" | "markdown" | "mdx" => extract_markdown_symbols(&lines),
        "json" | "jsonc" | "yaml" | "yml" | "toml" | "ini" | "cfg" => {
            extract_config_symbols(&lines, ext)
        }
        "sh" | "bash" | "zsh" | "ps1" | "psm1" => extract_shell_symbols(&lines, ext),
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

    let rel_files = files::find(&root_norm);
    let mut exact_matches: Vec<(u8, WorkspaceSymbolMatch)> = Vec::new();
    let mut prefix_matches: Vec<(u8, WorkspaceSymbolMatch)> = Vec::new();

    for rel in rel_files {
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

    let rel_files = files::find(&root_norm);
    let mut out = Vec::new();

    for rel in rel_files {
        if out.len() >= cap {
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
                    offset = start + query.chars().next().map_or(1, char::len_utf8);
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
                                            Some(&spec[pre.len()..spec.len() - suf.len()])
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

    let rel_files = files::find(&root_norm);
    let mut file_results = Vec::new();
    let mut total_matches = 0usize;
    let mut truncated = false;

    for rel in rel_files {
        if truncated {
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
                    let step = line[m.end()..].chars().next().map_or(1, char::len_utf8);
                    search_from = m.end() + step;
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
                files::write(&full_norm, &next_text, read_res.bom, read_res.eol)?;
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
}
