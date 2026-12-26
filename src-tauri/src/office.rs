//! Binary Office/PDF file inspection, Windows `~$` Office lock detection,
//! fast `calamine` multi-format spreadsheet parsing (`.xlsx`, `.xlsm`, `.xlsb`,
//! `.xls`, `.ods`), and pure-Rust OLE2 (`cfb`) extractors for legacy Word 97-2003
//! (`.doc`) and PowerPoint 97-2003 (`.ppt`) files.

use crate::files::{atomic_write_bytes, mtime_ms};
use crate::paths::{native, normalize_path};
use base64::Engine;
use calamine::{open_workbook_auto, Data, HeaderRow, Reader};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use umya_spreadsheet as umya;

pub const MAX_BINARY_FILE: u64 = 200 * 1024 * 1024;
const MAX_EMBEDDED_IMAGES: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BinaryFileMeta {
    pub exists: bool,
    pub dir: bool,
    pub size: u64,
    pub mtime: f64,
    pub readonly: bool,
    pub write_locked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedCell {
    pub r: usize,
    pub c: usize,
    pub value: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub num: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub formula: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedMerge {
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSheet {
    pub name: String,
    pub rows: usize,
    pub cols: usize,
    pub cells: Vec<ParsedCell>,
    pub merges: Vec<ParsedMerge>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedWorkbook {
    pub sheets: Vec<ParsedSheet>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LegacyDocBlock {
    Paragraph {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        heading: Option<u8>,
    },
    Table {
        rows: Vec<Vec<String>>,
    },
    Image {
        data_url: String,
    },
    PageBreak,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyDocPayload {
    pub blocks: Vec<LegacyDocBlock>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyPptSlide {
    pub title: String,
    pub bullets: Vec<String>,
    pub notes: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LegacyPptPayload {
    pub width_pt: f64,
    pub height_pt: f64,
    pub slides: Vec<LegacyPptSlide>,
    pub warnings: Vec<String>,
}

fn error_reason_for(err: &std::io::Error) -> &'static str {
    match err.kind() {
        std::io::ErrorKind::NotFound => "missing",
        std::io::ErrorKind::PermissionDenied => "permission",
        _ => "error",
    }
}

/// Candidate sibling MS Office / LibreOffice lock files for `target`:
/// - Excel / PowerPoint / short Word names: `~$<filename>`
/// - Word names with stem >= 8 chars: replaces first 2 chars (or 1 for 7 chars) with `~$`
/// - LibreOffice: `.~lock.<filename>#`
pub fn lock_file_candidates(target: &Path) -> Vec<PathBuf> {
    let Some(parent) = target.parent() else {
        return Vec::new();
    };
    let Some(file_name) = target.file_name().and_then(|n| n.to_str()) else {
        return Vec::new();
    };
    if file_name.starts_with("~$") || file_name.starts_with(".~lock.") {
        return Vec::new();
    }

    let mut out = vec![
        parent.join(format!("~${file_name}")),
        parent.join(format!(".~lock.{file_name}#")),
    ];

    if let (Some(stem), Some(ext)) = (
        target.file_stem().and_then(|s| s.to_str()),
        target.extension().and_then(|e| e.to_str()),
    ) {
        let chars: Vec<char> = stem.chars().collect();
        if chars.len() >= 8 {
            let tail: String = chars[2..].iter().collect();
            out.push(parent.join(format!("~${tail}.{ext}")));
        }
        if chars.len() == 7 {
            let tail: String = chars[1..].iter().collect();
            out.push(parent.join(format!("~${tail}.{ext}")));
        }
    }
    out
}

/// Extracts the owner username from an MS Office `~$` lock file or LibreOffice `.~lock.*#` file.
pub fn parse_office_lock_owner(lock_path: &Path, bytes: &[u8]) -> Option<String> {
    let file_name = lock_path.file_name().and_then(|n| n.to_str()).unwrap_or("");

    // LibreOffice lock format: `,User Name,host,timestamp,path;`
    if file_name.starts_with(".~lock.") {
        let text = String::from_utf8_lossy(bytes);
        for part in text.split(',') {
            let trimmed = part.trim();
            if !trimmed.is_empty() && !trimmed.contains('/') && !trimmed.contains('\\') {
                return Some(trimmed.to_string());
            }
        }
        return None;
    }

    if bytes.is_empty() {
        return None;
    }

    // MS Word / Excel / PowerPoint `~$` lock files start with a 1-byte length `len`
    // followed by `len` single-byte characters (and often a UTF-16LE copy immediately after).
    let len = bytes[0] as usize;
    if (1..=64).contains(&len) && bytes.len() > len {
        // Check if a length-prefixed UTF-16LE string follows at `1 + len` (Excel/PowerPoint).
        let after = &bytes[1 + len..];
        if after.len() >= 2 {
            // Sometimes preceded by 2-byte char count or directly UTF-16LE of `len` code units.
            for start in [0usize, 1, 2] {
                if after.len() >= start + len * 2 {
                    let slice = &after[start..start + len * 2];
                    let units: Vec<u16> = slice
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|&c| u16::from_le_bytes(c))
                        .collect();
                    if units.iter().all(|&u| u >= 0x20 && u != 0xFFFD && u < 0xFFF0) {
                        if let Ok(s) = String::from_utf16(&units) {
                            let clean = s.trim().to_string();
                            if !clean.is_empty() {
                                return Some(clean);
                            }
                        }
                    }
                }
            }
        }

        let ascii_slice = &bytes[1..1 + len];
        let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(ascii_slice);
        let clean: String = cow
            .chars()
            .filter(|c| !c.is_control())
            .collect::<String>()
            .trim()
            .to_string();
        if !clean.is_empty() {
            return Some(clean);
        }
    }

    None
}

fn detect_lock_owner(target: &Path) -> Option<String> {
    for cand in lock_file_candidates(target) {
        if let Ok(bytes) = std::fs::read(&cand) {
            if let Some(owner) = parse_office_lock_owner(&cand, &bytes) {
                return Some(owner);
            }
            return Some("another application".to_string());
        }
    }
    None
}

fn probe_write_locked(target: &Path, readonly: bool) -> bool {
    if readonly {
        return false;
    }
    match std::fs::OpenOptions::new().read(true).write(true).open(target) {
        Ok(_) => false,
        Err(err) => {
            #[cfg(windows)]
            {
                matches!(err.raw_os_error(), Some(32 | 33))
            }
            #[cfg(not(windows))]
            {
                let _ = err;
                false
            }
        }
    }
}

pub fn inspect_binary(path: &str) -> BinaryFileMeta {
    let p = native(path);
    let m = match std::fs::metadata(&p) {
        Ok(m) => m,
        Err(e) => {
            return BinaryFileMeta {
                exists: false,
                dir: false,
                size: 0,
                mtime: 0.0,
                readonly: false,
                write_locked: false,
                locked_by: None,
                reason: Some(error_reason_for(&e).into()),
            };
        }
    };
    if m.is_dir() {
        return BinaryFileMeta {
            exists: true,
            dir: true,
            size: 0,
            mtime: mtime_ms(&m),
            readonly: false,
            write_locked: false,
            locked_by: None,
            reason: Some("directory".into()),
        };
    }
    if !m.is_file() {
        return BinaryFileMeta {
            exists: true,
            dir: false,
            size: 0,
            mtime: mtime_ms(&m),
            readonly: false,
            write_locked: false,
            locked_by: None,
            reason: Some("error".into()),
        };
    }
    let size = m.len();
    let mtime = mtime_ms(&m);
    let readonly = m.permissions().readonly();
    if size > MAX_BINARY_FILE {
        return BinaryFileMeta {
            exists: true,
            dir: false,
            size,
            mtime,
            readonly,
            write_locked: false,
            locked_by: None,
            reason: Some("too-large".into()),
        };
    }
    let locked_by = detect_lock_owner(&p);
    let write_locked = probe_write_locked(&p, readonly);

    BinaryFileMeta {
        exists: true,
        dir: false,
        size,
        mtime,
        readonly,
        write_locked,
        locked_by,
        reason: None,
    }
}

pub fn read_bytes(path: &str) -> Result<Vec<u8>, String> {
    let p = native(path);
    let m = std::fs::metadata(&p).map_err(|e| e.to_string())?;
    if m.is_dir() {
        return Err("Path is a directory".into());
    }
    if m.len() > MAX_BINARY_FILE {
        return Err(format!("File exceeds 200 MB limit ({} bytes)", m.len()));
    }
    std::fs::read(&p).map_err(|e| e.to_string())
}

pub fn write_bytes(path: &str, bytes: &[u8], create_parents: bool) -> Result<f64, String> {
    let p = native(path);
    if create_parents {
        if let Some(parent) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    if let Err(err) = atomic_write_bytes(&p, bytes) {
        let lower = err.to_ascii_lowercase();
        if lower.contains("os error 32")
            || lower.contains("os error 33")
            || lower.contains("being used by another process")
        {
            let owner = detect_lock_owner(&p);
            let who = owner
                .map(|o| format!(" ({o})"))
                .unwrap_or_default();
            return Err(format!(
                "File is currently locked by another application{who}: {}. Close it there or use Save As to save a copy.",
                normalize_path(&p)
            ));
        }
        return Err(err);
    }
    Ok(std::fs::metadata(&p).map(|m| mtime_ms(&m)).unwrap_or(0.0))
}

// ── Multi-format Spreadsheet Reader (`calamine`: .xlsx, .xlsm, .xlsb, .xls, .ods) ──

pub fn parse_spreadsheet(path: &str) -> Result<ParsedWorkbook, String> {
    let p = native(path);
    let mut wb = open_workbook_auto(&p).map_err(|e| format!("Could not parse spreadsheet: {e}"))?;
    let sheet_names = wb.sheet_names().to_vec();
    let mut sheets = Vec::with_capacity(sheet_names.len());

    for name in sheet_names {
        let range = match wb.with_header_row(HeaderRow::FirstNonEmptyRow).worksheet_range(&name) {
            Ok(r) => r,
            Err(_) => match wb.worksheet_range(&name) {
                Ok(r) => r,
                Err(_) => {
                    sheets.push(ParsedSheet {
                        name,
                        rows: 0,
                        cols: 0,
                        cells: Vec::new(),
                        merges: Vec::new(),
                    });
                    continue;
                }
            },
        };

        let formula_range = wb.worksheet_formula(&name).ok();
        let mut formula_map = std::collections::HashMap::<(usize, usize), String>::new();
        if let Some(fr) = formula_range {
            let (fr_start_r, fr_start_c) = fr.start().unwrap_or((0, 0));
            for (dr, row) in fr.rows().enumerate() {
                for (dc, f) in row.iter().enumerate() {
                    let trimmed = f.trim();
                    if !trimmed.is_empty() {
                        let normalized = if trimmed.starts_with('=') {
                            trimmed.to_string()
                        } else {
                            format!("={trimmed}")
                        };
                        formula_map.insert((fr_start_r as usize + dr, fr_start_c as usize + dc), normalized);
                    }
                }
            }
        }

        let (start_r, start_c) = range.start().unwrap_or((0, 0));
        let (end_r, end_c) = range.end().unwrap_or((0, 0));
        let mut max_r = if range.is_empty() { 0 } else { end_r as usize + 1 };
        let mut max_c = if range.is_empty() { 0 } else { end_c as usize + 1 };
        let mut cells = Vec::new();

        for (dr, row) in range.rows().enumerate() {
            let r = start_r as usize + dr;
            for (dc, cell) in row.iter().enumerate() {
                let c = start_c as usize + dc;
                let formula = formula_map.remove(&(r, c));
                let (value, kind, num) = match cell {
                    Data::Empty => {
                        if let Some(f) = formula {
                            max_r = max_r.max(r + 1);
                            max_c = max_c.max(c + 1);
                            cells.push(ParsedCell {
                                r,
                                c,
                                value: String::new(),
                                kind: "formula".into(),
                                num: None,
                                formula: Some(f),
                            });
                        }
                        continue;
                    }
                    Data::String(s) => (s.clone(), "string", None),
                    Data::Float(v) => (format_float(*v), "number", Some(*v)),
                    Data::Int(v) => (v.to_string(), "number", Some(*v as f64)),
                    Data::Bool(b) => (if *b { "TRUE".into() } else { "FALSE".into() }, "boolean", None),
                    Data::DateTime(dt) => {
                        let s = dt
                            .as_datetime()
                            .map(|d| d.to_string())
                            .unwrap_or_else(|| dt.to_string());
                        let trimmed = s.strip_suffix(" 00:00:00").unwrap_or(&s).to_string();
                        (trimmed, "datetime", None)
                    }
                    Data::DateTimeIso(s) => (s.clone(), "datetime", None),
                    Data::DurationIso(s) => (s.clone(), "string", None),
                    Data::Error(err) => (format!("{err:?}"), "error", None),
                };

                max_r = max_r.max(r + 1);
                max_c = max_c.max(c + 1);
                cells.push(ParsedCell {
                    r,
                    c,
                    value,
                    kind: kind.into(),
                    num,
                    formula,
                });
            }
        }

        // Remaining formulas outside the value bounding box
        let mut leftover: Vec<((usize, usize), String)> = formula_map.into_iter().collect();
        leftover.sort_by_key(|&(pos, _)| pos);
        for ((r, c), f) in leftover {
            max_r = max_r.max(r + 1);
            max_c = max_c.max(c + 1);
            cells.push(ParsedCell {
                r,
                c,
                value: String::new(),
                kind: "formula".into(),
                num: None,
                formula: Some(f),
            });
        }

        sheets.push(ParsedSheet {
            name,
            rows: max_r,
            cols: max_c,
            cells,
            merges: Vec::new(),
        });
    }

    drop(wb);

    // Attempt merge-cell extraction for format-specific readers that expose merge regions.
    populate_sheet_merges(&p, &mut sheets);

    Ok(ParsedWorkbook { sheets })
}

fn format_float(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e15 {
        format!("{:.0}", v)
    } else {
        let s = format!("{:.10}", v);
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn populate_sheet_merges(path: &Path, sheets: &mut [ParsedSheet]) {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "xls" => {
            if let Ok(xls) = calamine::open_workbook::<calamine::Xls<_>, _>(path) {
                for sheet in sheets.iter_mut() {
                    if let Ok(regions) = xls.merge_cells_by_sheet_name(&sheet.name) {
                        sheet.merges = regions
                            .into_iter()
                            .map(|d| ParsedMerge {
                                start_row: d.start.0 as usize,
                                start_col: d.start.1 as usize,
                                end_row: d.end.0 as usize,
                                end_col: d.end.1 as usize,
                            })
                            .collect();
                    }
                }
            }
        }
        "xlsx" | "xlsm" => {
            if let Ok(mut xlsx) = calamine::open_workbook::<calamine::Xlsx<_>, _>(path) {
                for sheet in sheets.iter_mut() {
                    if let Ok(regions) = xlsx.merge_cells_by_sheet_name(&sheet.name) {
                        sheet.merges = regions
                            .into_iter()
                            .map(|d| ParsedMerge {
                                start_row: d.start.0 as usize,
                                start_col: d.start.1 as usize,
                                end_row: d.end.0 as usize,
                                end_col: d.end.1 as usize,
                            })
                            .collect();
                    }
                }
            }
        }
        _ => {}
    }
}

// ── Embedded Raster Image Scanner (PNG & JPEG inside OLE2 streams) ──────────

fn extract_embedded_images(buf: &[u8], limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    if buf.len() < 16 || limit == 0 {
        return out;
    }

    let png_sig: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let png_end: &[u8] = &[0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82];
    let mut i = 0;

    while i + 16 < buf.len() && out.len() < limit {
        if i + 8 <= buf.len() && &buf[i..i + 8] == png_sig {
            if let Some(rel_end) = find_subslice(&buf[i + 8..], png_end) {
                let end = i + 8 + rel_end + png_end.len();
                if end - i <= 25 * 1024 * 1024 {
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf[i..end]);
                    out.push(format!("data:image/png;base64,{b64}"));
                    i = end;
                    continue;
                }
            }
        } else if i + 4 <= buf.len()
            && buf[i] == 0xFF
            && buf[i + 1] == 0xD8
            && buf[i + 2] == 0xFF
            && matches!(buf[i + 3], 0xE0 | 0xE1 | 0xDB | 0xEE)
        {
            if let Some(end) = scan_jpeg_end(buf, i) {
                if end - i >= 128 && end - i <= 25 * 1024 * 1024 {
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf[i..end]);
                    out.push(format!("data:image/jpeg;base64,{b64}"));
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }

    out
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn scan_jpeg_end(buf: &[u8], start: usize) -> Option<usize> {
    let mut p = start + 2;
    while p + 1 < buf.len() {
        if buf[p] != 0xFF {
            p += 1;
            continue;
        }
        while p < buf.len() && buf[p] == 0xFF {
            p += 1;
        }
        if p >= buf.len() {
            return None;
        }
        let marker = buf[p];
        p += 1;
        if marker == 0xD9 {
            return Some(p);
        }
        if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if p + 2 > buf.len() {
            return None;
        }
        let seg_len = u16::from_be_bytes([buf[p], buf[p + 1]]) as usize;
        if seg_len < 2 || p + seg_len > buf.len() {
            return None;
        }
        p += seg_len;
        if marker == 0xDA {
            // SOS entropy-coded scan until unstuffed 0xFF 0xD9
            while p + 1 < buf.len() {
                if buf[p] == 0xFF && buf[p + 1] == 0xD9 {
                    return Some(p + 2);
                }
                p += 1;
            }
            return None;
        }
    }
    None
}

// ── Legacy MS-DOC (`.doc` Word 97-2003 OLE2 Binary) Extractor ───────────────

fn read_u16_le(buf: &[u8], off: usize) -> Option<u16> {
    buf.get(off..off + 2).map(|b| u16::from_le_bytes([b[0], b[1]]))
}

fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    buf.get(off..off + 4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

fn read_cfb_stream<R: Read + Seek>(comp: &mut cfb::CompoundFile<R>, names: &[&str]) -> Option<Vec<u8>> {
    for name in names {
        if let Ok(mut s) = comp.open_stream(name) {
            let mut v = Vec::new();
            if s.read_to_end(&mut v).is_ok() {
                return Some(v);
            }
        }
    }
    None
}

/// Decodes the MS-DOC Word 97-2003 FIB + `Clx` Piece Table (`PlcPcd`) into character text.
pub fn extract_word97_text(word_doc: &[u8], table_0: Option<&[u8]>, table_1: Option<&[u8]>) -> Result<String, String> {
    let w_ident = read_u16_le(word_doc, 0).ok_or("Truncated WordDocument FIB")?;
    if w_ident != 0xA5EC && w_ident != 0xA5DC {
        return Err(format!("Unsupported Word binary magic: 0x{w_ident:04X}"));
    }

    let flags = read_u16_le(word_doc, 0x0A).unwrap_or(0);
    if (flags & 0x0100) != 0 {
        return Err("Encrypted legacy .doc files are not supported".into());
    }
    let use_1table = (flags & 0x0200) != 0;
    let table_stream = if use_1table {
        table_1.or(table_0)
    } else {
        table_0.or(table_1)
    };

    // Walk FIB variable sections cleanly to locate FibRgLw97 (`ccpText`) and FibRgFcLcb97 (`fcClx`, `lcbClx`).
    // FibBase is 32 bytes (0x00..0x20).
    // csw (u16 at 0x20) -> FibRgW97 (csw * 2 bytes) -> cslw (u16) -> FibRgLw97 (cslw * 4 bytes) -> cbRgFcLcb (u16) -> FibRgFcLcb blob.
    let csw = read_u16_le(word_doc, 0x20).unwrap_or(14) as usize;
    let lw_start = 0x22 + csw * 2;
    let cslw = read_u16_le(word_doc, lw_start).unwrap_or(22) as usize;
    let rg_lw_offset = lw_start + 2;
    let ccp_text = read_u32_le(word_doc, rg_lw_offset + 3 * 4).unwrap_or(0) as usize;

    let fc_lcb_count_off = rg_lw_offset + cslw * 4;
    let cb_rg_fc_lcb = read_u16_le(word_doc, fc_lcb_count_off).unwrap_or(0) as usize;
    let rg_fc_lcb_off = fc_lcb_count_off + 2;

    // `fcClx` / `lcbClx` sit at pair index 33 (byte offset +264 within FibRgFcLcb97).
    if cb_rg_fc_lcb > 33 {
        let pair_off = rg_fc_lcb_off + 33 * 8;
        let fc_clx = read_u32_le(word_doc, pair_off).unwrap_or(0) as usize;
        let lcb_clx = read_u32_le(word_doc, pair_off + 4).unwrap_or(0) as usize;

        if lcb_clx > 0 {
            if let Some(tbl) = table_stream {
                if fc_clx + lcb_clx <= tbl.len() {
                    if let Some(decoded) = decode_clx_piece_table(word_doc, &tbl[fc_clx..fc_clx + lcb_clx], ccp_text) {
                        return Ok(decoded);
                    }
                }
            }
        }
    }

    // Fallback for Word 6.0 / Word 95 non-complex FIB (`fcMin` at 0x18, `fcMac` at 0x1C).
    let fc_min = read_u32_le(word_doc, 0x18).unwrap_or(0) as usize;
    let fc_mac = read_u32_le(word_doc, 0x1C).unwrap_or(0) as usize;
    if fc_mac > fc_min && fc_mac <= word_doc.len() {
        let slice = &word_doc[fc_min..fc_mac];
        let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(slice);
        return Ok(cow.into_owned());
    }

    Err("Could not locate text piece table in legacy .doc file".into())
}

fn decode_clx_piece_table(word_doc: &[u8], clx: &[u8], ccp_text: usize) -> Option<String> {
    let mut pos = 0;
    while pos < clx.len() {
        let clxt = clx[pos];
        pos += 1;
        if clxt == 0x01 {
            // Prc: 2-byte signed/unsigned cbGrpprl
            let cb = read_u16_le(clx, pos)? as usize;
            pos += 2 + cb;
        } else if clxt == 0x02 {
            // Pcdt: 4-byte lcb followed by PlcPcd
            let lcb = read_u32_le(clx, pos)? as usize;
            pos += 4;
            if pos + lcb > clx.len() || lcb < 16 {
                return None;
            }
            let plc = &clx[pos..pos + lcb];
            // PlcPcd has (n + 1) u32 CPs followed by n 8-byte Pcds => 4*(n+1) + 8*n = lcb => 12*n = lcb - 4
            if !(lcb - 4).is_multiple_of(12) {
                return None;
            }
            let n = (lcb - 4) / 12;
            let pcd_base = (n + 1) * 4;
            let mut out = String::new();
            let mut total_chars = 0usize;
            let max_chars = if ccp_text > 0 { ccp_text } else { usize::MAX };

            for i in 0..n {
                if total_chars >= max_chars {
                    break;
                }
                let cp_start = read_u32_le(plc, i * 4)? as usize;
                let cp_end = read_u32_le(plc, (i + 1) * 4)? as usize;
                if cp_end <= cp_start {
                    continue;
                }
                let mut char_count = cp_end - cp_start;
                if total_chars + char_count > max_chars {
                    char_count = max_chars - total_chars;
                }

                let pcd_off = pcd_base + i * 8;
                let fc_raw = read_u32_le(plc, pcd_off + 2)?;
                let is_compressed = (fc_raw & 0x4000_0000) != 0;
                let fc_clean = (fc_raw & 0x3FFF_FFFF) as usize;

                if is_compressed {
                    let byte_off = fc_clean / 2;
                    let byte_end = (byte_off + char_count).min(word_doc.len());
                    if byte_off < byte_end {
                        for &b in &word_doc[byte_off..byte_end] {
                            out.push(decode_word_compressed_byte(b));
                        }
                    }
                } else {
                    let byte_off = fc_clean;
                    let byte_end = (byte_off + char_count * 2).min(word_doc.len());
                    if byte_off + 1 < byte_end {
                        let units: Vec<u16> = word_doc[byte_off..byte_end]
                            .as_chunks::<2>()
                            .0
                            .iter()
                            .map(|&c| u16::from_le_bytes(c))
                            .collect();
                        out.push_str(&String::from_utf16_lossy(&units));
                    }
                }

                total_chars += char_count;
            }
            return Some(out);
        } else {
            return None;
        }
    }
    None
}

fn decode_word_compressed_byte(b: u8) -> char {
    if (0x80..=0x9F).contains(&b) {
        let buf = [b];
        let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(&buf);
        cow.chars().next().unwrap_or(b as char)
    } else {
        b as char
    }
}

pub fn blocks_from_word_text(raw: &str, images: Vec<String>) -> Vec<LegacyDocBlock> {
    let mut blocks = Vec::new();
    let mut current_table: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();

    // Word paragraphs end with `\r` (0x0D); table cells & row terminators end with `\x07` (0x07),
    // or `\r\x07` in newer Word versions. `\x0C` is an explicit page/section break.
    let normalized = raw.replace("\r\x07", "\x07");
    let mut seg = String::new();

    let flush_table = |blocks: &mut Vec<LegacyDocBlock>, table: &mut Vec<Vec<String>>, row: &mut Vec<String>| {
        if !row.is_empty() {
            table.push(std::mem::take(row));
        }
        if !table.is_empty() {
            let max_cols = table.iter().map(|r| r.len()).max().unwrap_or(1).max(1);
            for r in table.iter_mut() {
                while r.len() < max_cols {
                    r.push(String::new());
                }
            }
            blocks.push(LegacyDocBlock::Table {
                rows: std::mem::take(table),
            });
        }
    };

    let push_paragraph = |blocks: &mut Vec<LegacyDocBlock>, text: &str| {
        let clean = clean_word_inline_controls(text);
        let trimmed = clean.trim();
        if trimmed.is_empty() {
            return;
        }
        let heading = infer_heading_level(trimmed);
        blocks.push(LegacyDocBlock::Paragraph {
            text: clean,
            heading,
        });
    };

    let chars: Vec<char> = normalized.chars().collect();
    let mut idx = 0;
    while idx < chars.len() {
        let ch = chars[idx];
        match ch {
            '\x07' => {
                // If followed immediately by another `\x07`, the preceding cell completed and this closes the table row!
                let cell_text = clean_word_inline_controls(&seg);
                seg.clear();
                if idx + 1 < chars.len() && chars[idx + 1] == '\x07' {
                    current_row.push(cell_text);
                    current_table.push(std::mem::take(&mut current_row));
                    idx += 2;
                    continue;
                } else if cell_text.is_empty() && !current_row.is_empty() {
                    current_table.push(std::mem::take(&mut current_row));
                } else {
                    current_row.push(cell_text);
                }
            }
            '\r' | '\n' => {
                flush_table(&mut blocks, &mut current_table, &mut current_row);
                push_paragraph(&mut blocks, &seg);
                seg.clear();
            }
            '\x0C' => {
                flush_table(&mut blocks, &mut current_table, &mut current_row);
                push_paragraph(&mut blocks, &seg);
                seg.clear();
                blocks.push(LegacyDocBlock::PageBreak);
            }
            '\x0B' => {
                // Manual line break inside paragraph
                seg.push('\n');
            }
            _ => {
                seg.push(ch);
            }
        }
        idx += 1;
    }

    flush_table(&mut blocks, &mut current_table, &mut current_row);
    push_paragraph(&mut blocks, &seg);

    for img in images {
        blocks.push(LegacyDocBlock::Image { data_url: img });
    }

    if blocks.is_empty() {
        blocks.push(LegacyDocBlock::Paragraph {
            text: String::new(),
            heading: None,
        });
    }

    blocks
}

fn clean_word_inline_controls(s: &str) -> String {
    // Strip Word field codes (\x13 ... \x14 visible \x15 -> keep visible result!) and control chars.
    let mut out = String::with_capacity(s.len());
    let mut in_field_instr = false;
    for ch in s.chars() {
        match ch {
            '\x13' => in_field_instr = true,
            '\x14' => in_field_instr = false,
            '\x15' => in_field_instr = false,
            '\t' | '\n' => {
                if !in_field_instr {
                    out.push(ch);
                }
            }
            c if c.is_control() => {}
            c => {
                if !in_field_instr {
                    out.push(c);
                }
            }
        }
    }
    out
}

fn infer_heading_level(trimmed: &str) -> Option<u8> {
    if trimmed.chars().count() > 80 || trimmed.ends_with('。') || trimmed.ends_with('.') {
        return None;
    }
    // Common Chinese & English engineering document section headings
    if trimmed.starts_with("第") && (trimmed.contains("章") || trimmed.contains("节")) {
        return Some(1);
    }
    let first_token = trimmed.split_whitespace().next().unwrap_or("");
    if !first_token.is_empty()
        && first_token
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.')
        && first_token.chars().any(|c| c.is_ascii_digit())
    {
        let dots = first_token.chars().filter(|&c| c == '.').count();
        if trimmed.len() > first_token.len() {
            return Some((dots as u8 + 1).clamp(1, 4));
        }
    }
    None
}

pub fn parse_legacy_doc(path: &str) -> Result<LegacyDocPayload, String> {
    let p = native(path);
    let file = std::fs::File::open(&p).map_err(|e| e.to_string())?;
    let mut comp = cfb::CompoundFile::open(file)
        .map_err(|e| format!("Not a valid OLE2 Word 97-2003 (.doc) document: {e}"))?;

    let word_doc = read_cfb_stream(&mut comp, &["/WordDocument", "WordDocument"])
        .ok_or("Missing WordDocument stream in .doc container")?;
    let table_0 = read_cfb_stream(&mut comp, &["/0Table", "0Table"]);
    let table_1 = read_cfb_stream(&mut comp, &["/1Table", "1Table"]);
    let data_stream = read_cfb_stream(&mut comp, &["/Data", "Data"]);

    let text = extract_word97_text(&word_doc, table_0.as_deref(), table_1.as_deref())?;
    let mut images = Vec::new();
    if let Some(ref ds) = data_stream {
        images.extend(extract_embedded_images(ds, MAX_EMBEDDED_IMAGES));
    }
    if images.len() < MAX_EMBEDDED_IMAGES {
        images.extend(extract_embedded_images(
            &word_doc,
            MAX_EMBEDDED_IMAGES - images.len(),
        ));
    }

    let blocks = blocks_from_word_text(&text, images);
    Ok(LegacyDocPayload {
        blocks,
        warnings: vec![
            "Opened legacy Word 97-2003 (.doc). Saving upgrades to modern .docx format.".into(),
        ],
    })
}

// ── Legacy MS-PPT (`.ppt` PowerPoint 97-2003 OLE2 Binary) Extractor ─────────

const RT_DOCUMENT: u16 = 1000;
const RT_DOCUMENT_ATOM: u16 = 1001;
const RT_SLIDE: u16 = 1006;
const RT_NOTES: u16 = 1008;
const RT_MAIN_MASTER: u16 = 1016;
const RT_DRAWING: u16 = 1036;
const RT_TEXT_HEADER_ATOM: u16 = 3999;
const RT_TEXT_CHARS_ATOM: u16 = 4000;
const RT_TEXT_BYTES_ATOM: u16 = 4008;
const RT_SLIDE_PERSIST_ATOM: u16 = 1011;
const RT_SLIDE_LIST_WITH_TEXT: u16 = 4080;

pub fn parse_ppt97_stream(ppt_stream: &[u8], pictures: Option<&[u8]>) -> Result<LegacyPptPayload, String> {
    if ppt_stream.len() < 8 {
        return Err("Truncated PowerPoint Document stream".into());
    }

    // Default 4:3 legacy deck size (720 x 540 pt) unless overridden by DocumentAtom.
    let mut width_pt = 720.0;
    let mut height_pt = 540.0;
    let mut list_slides: Vec<LegacyPptSlide> = Vec::new();
    let mut container_slides: Vec<LegacyPptSlide> = Vec::new();
    let mut notes_by_idx: Vec<String> = Vec::new();

    walk_ppt_records(
        ppt_stream,
        &mut width_pt,
        &mut height_pt,
        &mut list_slides,
        &mut container_slides,
        &mut notes_by_idx,
    );

    let mut slides = if !list_slides.is_empty() {
        list_slides
    } else {
        container_slides
    };

    for (idx, note) in notes_by_idx.into_iter().enumerate() {
        if let Some(sl) = slides.get_mut(idx) {
            if sl.notes.is_empty() && !note.trim().is_empty() {
                sl.notes = note;
            }
        }
    }

    if let Some(pic_buf) = pictures {
        let imgs = extract_embedded_images(pic_buf, slides.len().clamp(8, MAX_EMBEDDED_IMAGES));
        for (i, img) in imgs.into_iter().enumerate() {
            if let Some(sl) = slides.get_mut(i) {
                sl.image_data_url = Some(img);
            } else {
                slides.push(LegacyPptSlide {
                    title: format!("Slide {}", slides.len() + 1),
                    bullets: Vec::new(),
                    notes: String::new(),
                    image_data_url: Some(img),
                });
            }
        }
    }

    if slides.is_empty() {
        slides.push(LegacyPptSlide {
            title: "Slide 1".into(),
            bullets: Vec::new(),
            notes: String::new(),
            image_data_url: None,
        });
    }

    Ok(LegacyPptPayload {
        width_pt,
        height_pt,
        slides,
        warnings: vec![
            "Opened legacy PowerPoint 97-2003 (.ppt). Saving upgrades to modern .pptx format.".into(),
        ],
    })
}

fn is_ppt_container(ver: u16, rec_type: u16) -> bool {
    ver == 0x000F
        || matches!(
            rec_type,
            RT_DOCUMENT | RT_SLIDE | RT_NOTES | RT_DRAWING | RT_SLIDE_LIST_WITH_TEXT | 0xF002 | 0xF003 | 0xF004
        )
}

fn walk_ppt_records(
    buf: &[u8],
    width_pt: &mut f64,
    height_pt: &mut f64,
    list_slides: &mut Vec<LegacyPptSlide>,
    container_slides: &mut Vec<LegacyPptSlide>,
    notes_by_idx: &mut Vec<String>,
) {
    let mut off = 0usize;
    while off + 8 <= buf.len() {
        let ver_inst = read_u16_le(buf, off).unwrap_or(0);
        let ver = ver_inst & 0x000F;
        let inst = ver_inst >> 4;
        let rec_type = read_u16_le(buf, off + 2).unwrap_or(0);
        let rec_len = read_u32_le(buf, off + 4).unwrap_or(0) as usize;
        let body_start = off + 8;
        let body_end = body_start.saturating_add(rec_len).min(buf.len());
        let body = &buf[body_start..body_end];

        if rec_type == RT_MAIN_MASTER {
            // Skip master template placeholder text ("Click to edit Master title style").
            off = body_end;
            continue;
        }

        if rec_type == RT_DOCUMENT_ATOM && body.len() >= 8 {
            // Master units: 576 master units = 1 inch = 72 points => 1 pt = 8 master units!
            let sx = read_u32_le(body, 0).unwrap_or(0) as f64;
            let sy = read_u32_le(body, 4).unwrap_or(0) as f64;
            if sx >= 576.0 && sy >= 576.0 {
                *width_pt = (sx / 8.0).round();
                *height_pt = (sy / 8.0).round();
            }
        } else if rec_type == RT_SLIDE_LIST_WITH_TEXT {
            if inst == 0 {
                parse_slide_list_with_text(body, list_slides);
            } else if inst == 2 {
                let mut note_slides = Vec::new();
                parse_slide_list_with_text(body, &mut note_slides);
                for ns in note_slides {
                    let mut combined = ns.notes;
                    if !ns.title.is_empty() {
                        if !combined.is_empty() {
                            combined.push('\n');
                        }
                        combined.push_str(&ns.title);
                    }
                    for b in ns.bullets {
                        if !combined.is_empty() {
                            combined.push('\n');
                        }
                        combined.push_str(&b);
                    }
                    notes_by_idx.push(combined);
                }
            }
            off = body_end;
            continue;
        } else if rec_type == RT_SLIDE {
            let sl = extract_texts_from_slide_container(body);
            if !sl.title.is_empty() || !sl.bullets.is_empty() {
                container_slides.push(sl);
            }
            off = body_end;
            continue;
        } else if rec_type == RT_NOTES {
            let ns = extract_texts_from_slide_container(body);
            let mut combined = ns.title;
            for b in ns.bullets {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(&b);
            }
            if !combined.trim().is_empty() {
                notes_by_idx.push(combined);
            }
            off = body_end;
            continue;
        } else if is_ppt_container(ver, rec_type) {
            walk_ppt_records(
                body,
                width_pt,
                height_pt,
                list_slides,
                container_slides,
                notes_by_idx,
            );
            off = body_end;
            continue;
        }

        off = body_end;
    }
}

fn parse_slide_list_with_text(body: &[u8], out: &mut Vec<LegacyPptSlide>) {
    let mut off = 0usize;
    let mut current: Option<LegacyPptSlide> = None;
    let mut last_text_type: u32 = 1;

    while off + 8 <= body.len() {
        let rec_type = read_u16_le(body, off + 2).unwrap_or(0);
        let rec_len = read_u32_le(body, off + 4).unwrap_or(0) as usize;
        let start = off + 8;
        let end = start.saturating_add(rec_len).min(body.len());
        let data = &body[start..end];

        match rec_type {
            RT_SLIDE_PERSIST_ATOM => {
                if let Some(prev) = current.take() {
                    out.push(prev);
                }
                current = Some(LegacyPptSlide {
                    title: String::new(),
                    bullets: Vec::new(),
                    notes: String::new(),
                    image_data_url: None,
                });
                last_text_type = 1;
            }
            RT_TEXT_HEADER_ATOM if data.len() >= 4 => {
                last_text_type = read_u32_le(data, 0).unwrap_or(1);
            }
            RT_TEXT_CHARS_ATOM => {
                let text = decode_utf16le_ppt(data);
                let sl = current.get_or_insert_with(|| LegacyPptSlide {
                    title: String::new(),
                    bullets: Vec::new(),
                    notes: String::new(),
                    image_data_url: None,
                });
                append_ppt_text(sl, last_text_type, &text);
            }
            RT_TEXT_BYTES_ATOM => {
                let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(data);
                let sl = current.get_or_insert_with(|| LegacyPptSlide {
                    title: String::new(),
                    bullets: Vec::new(),
                    notes: String::new(),
                    image_data_url: None,
                });
                append_ppt_text(sl, last_text_type, &cow);
            }
            _ => {}
        }
        off = end;
    }

    if let Some(last) = current {
        out.push(last);
    }
}

fn extract_texts_from_slide_container(body: &[u8]) -> LegacyPptSlide {
    let mut slide = LegacyPptSlide {
        title: String::new(),
        bullets: Vec::new(),
        notes: String::new(),
        image_data_url: None,
    };
    let mut last_text_type: u32 = 1;
    collect_slide_texts_recursive(body, &mut slide, &mut last_text_type);
    slide
}

fn collect_slide_texts_recursive(buf: &[u8], slide: &mut LegacyPptSlide, last_text_type: &mut u32) {
    let mut off = 0usize;
    while off + 8 <= buf.len() {
        let ver_inst = read_u16_le(buf, off).unwrap_or(0);
        let ver = ver_inst & 0x000F;
        let rec_type = read_u16_le(buf, off + 2).unwrap_or(0);
        let rec_len = read_u32_le(buf, off + 4).unwrap_or(0) as usize;
        let start = off + 8;
        let end = start.saturating_add(rec_len).min(buf.len());
        let data = &buf[start..end];

        match rec_type {
            RT_TEXT_HEADER_ATOM if data.len() >= 4 => {
                *last_text_type = read_u32_le(data, 0).unwrap_or(1);
            }
            RT_TEXT_CHARS_ATOM => {
                let text = decode_utf16le_ppt(data);
                append_ppt_text(slide, *last_text_type, &text);
            }
            RT_TEXT_BYTES_ATOM => {
                let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(data);
                append_ppt_text(slide, *last_text_type, &cow);
            }
            _ if is_ppt_container(ver, rec_type) => {
                collect_slide_texts_recursive(data, slide, last_text_type);
            }
            _ => {}
        }
        off = end;
    }
}

fn decode_utf16le_ppt(data: &[u8]) -> String {
    let units: Vec<u16> = data
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&c| u16::from_le_bytes(c))
        .collect();
    String::from_utf16_lossy(&units)
}

fn append_ppt_text(slide: &mut LegacyPptSlide, text_type: u32, raw: &str) {
    let lines: Vec<String> = raw
        .replace('\x0B', "\n")
        .split(['\r', '\n'])
        .map(|l| l.chars().filter(|c| !c.is_control()).collect::<String>())
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && l != "*")
        .collect();

    if lines.is_empty() {
        return;
    }

    // TextHeaderAtom types: 0 = Title, 6 = CenterTitle, 2 = Notes, others = Body/HalfBody/QuarterBody
    if matches!(text_type, 0 | 6) && slide.title.is_empty() {
        slide.title = lines[0].clone();
        for extra in lines.into_iter().skip(1) {
            slide.bullets.push(extra);
        }
    } else if text_type == 2 {
        for line in lines {
            if !slide.notes.is_empty() {
                slide.notes.push('\n');
            }
            slide.notes.push_str(&line);
        }
    } else if slide.title.is_empty() && slide.bullets.is_empty() && lines.len() == 1 {
        slide.title = lines.into_iter().next().unwrap_or_default();
    } else {
        slide.bullets.extend(lines);
    }
}

pub fn parse_legacy_ppt(path: &str) -> Result<LegacyPptPayload, String> {
    let p = native(path);
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "odp" {
        let bytes = read_bytes(path)?;
        let preview_slides = preview_odp_slides(&bytes)?;
        let slides: Vec<LegacyPptSlide> = if preview_slides.is_empty() {
            vec![LegacyPptSlide {
                title: "Slide 1".into(),
                bullets: Vec::new(),
                notes: String::new(),
                image_data_url: None,
            }]
        } else {
            preview_slides
                .into_iter()
                .map(|s| LegacyPptSlide {
                    title: s.title,
                    bullets: s.bullets,
                    notes: s.notes.unwrap_or_default(),
                    image_data_url: None,
                })
                .collect()
        };
        return Ok(LegacyPptPayload {
            width_pt: 960.0,
            height_pt: 540.0,
            slides,
            warnings: vec![
                "Opened OpenDocument Presentation (.odp) in simplified slide mode; saving exports a PowerPoint (.pptx) copy.".into(),
            ],
        });
    }

    let file = std::fs::File::open(&p).map_err(|e| e.to_string())?;
    let mut comp = cfb::CompoundFile::open(file)
        .map_err(|e| format!("Not a valid OLE2 PowerPoint 97-2003 (.ppt) file: {e}"))?;

    let ppt_stream = read_cfb_stream(&mut comp, &["/PowerPoint Document", "PowerPoint Document"])
        .ok_or("Missing PowerPoint Document stream in .ppt container")?;
    let pictures = read_cfb_stream(&mut comp, &["/Pictures", "Pictures"]);

    parse_ppt97_stream(&ppt_stream, pictures.as_deref())
}

// ---------------------------------------------------------------------------
// Next-release Office Extension Backend:
//   1. `umya-spreadsheet 3.1.1` Univer <-> XLSX/XLSM surgical round-trip engine
//   2. OOXML fidelity inspectors (.docx, .pptx, .xlsx/.xlsm + legacy/ODF)
//   3. Zero-JS read-only fallback previewer across all Office/ODF/legacy formats
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BinaryWriteResult {
    pub mtime: f64,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sig: Option<String>,
}

/// Computes the exact same fast strided content signature as `host.ts:byteSignature`
/// so self-save echo suppression never needs an extra racy `readBytes` round-trip.
pub fn byte_signature(bytes: &[u8]) -> String {
    let mut h1: u32 = 0x811c_9dc5;
    let mut h2: u32 = 0x0100_0193;
    let len = bytes.len();
    let step = if len > 2 * 1024 * 1024 {
        (len / (1024 * 1024)).max(1)
    } else {
        1
    };
    let mut i = 0usize;
    while i < len {
        let b = bytes[i] as u32;
        h1 ^= b;
        h1 = h1.wrapping_mul(0x0100_0193);
        h2 ^= b.wrapping_add((i & 0xff) as u32);
        h2 = h2.wrapping_mul(0x85eb_ca6b);
        i += step;
    }
    format!("{len}:{h1}:{h2}")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UniverLoadResult {
    pub workbook: Value,
    pub warnings: Vec<String>,
    pub sheet_names: Vec<String>,
    pub has_macros: bool,
    pub has_charts: bool,
    pub has_pivots: bool,
    pub has_images: bool,
    pub is_legacy_format: bool,
    pub read_only_fallback: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OfficeFidelityReport {
    pub ext: String,
    pub warnings: Vec<String>,
    pub has_macros: bool,
    pub lossy_round_trip: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended_save_ext: Option<String>,
    #[serde(default)]
    pub doc_xml_bytes: u64,
    #[serde(default)]
    pub table_count: usize,
    #[serde(default)]
    pub table_cell_count: usize,
    #[serde(default)]
    pub header_footer_count: usize,
    #[serde(default)]
    pub section_count: usize,
    #[serde(default)]
    pub is_complex_for_html_editor: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watermark_count: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeCleanBytesResult {
    pub bytes: Vec<u8>,
    pub watermarks_stripped: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSheet {
    pub name: String,
    pub rows: Vec<Vec<String>>,
    pub total_rows: usize,
    pub total_cols: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewParagraph {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<Vec<String>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSlide {
    pub index: usize,
    pub title: String,
    pub bullets: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OfficeFallbackPreview {
    pub family: String,
    pub title: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sheets: Option<Vec<PreviewSheet>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paragraphs: Option<Vec<PreviewParagraph>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slides: Option<Vec<PreviewSlide>>,
    pub warnings: Vec<String>,
}

// ── Univer <-> umya-spreadsheet Helpers ────────────────────────────────────

fn builtin_numfmt_pattern(id: u32) -> Option<&'static str> {
    match id {
        0 => Some("General"),
        1 => Some("0"),
        2 => Some("0.00"),
        3 => Some("#,##0"),
        4 => Some("#,##0.00"),
        9 => Some("0%"),
        10 => Some("0.00%"),
        11 => Some("0.00E+00"),
        12 => Some("# ?/?"),
        13 => Some("# ??/??"),
        14 => Some("yyyy-mm-dd"),
        15 => Some("d-mmm-yy"),
        16 => Some("d-mmm"),
        17 => Some("mmm-yy"),
        18 => Some("h:mm AM/PM"),
        19 => Some("h:mm:ss AM/PM"),
        20 => Some("h:mm"),
        21 => Some("h:mm:ss"),
        22 => Some("yyyy-mm-dd h:mm"),
        37 => Some("#,##0;(#,##0)"),
        38 => Some("#,##0;[Red](#,##0)"),
        39 => Some("#,##0.00;(#,##0.00)"),
        40 => Some("#,##0.00;[Red](#,##0.00)"),
        45 => Some("mm:ss"),
        46 => Some("[h]:mm:ss"),
        47 => Some("mmss.0"),
        48 => Some("##0.0E+0"),
        49 => Some("@"),
        _ => None,
    }
}

fn color_to_hex(color: &umya::Color, theme: &umya::drawing::Theme) -> Option<String> {
    if color.automatic() {
        return None;
    }
    let resolved = color.argb_with_theme(theme);
    let clean = resolved.trim().trim_start_matches('#').to_ascii_uppercase();
    if clean.is_empty() || clean == "00000000" {
        return None;
    }
    if clean.len() == 8 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        // OOXML SpreadsheetML (e.g. openpyxl/pandas) writes opaque RGB as both `FFRRGGBB`
        // and `00RRGGBB`; empty/unset `00000000` is already filtered above.
        return Some(format!("#{}", &clean[2..8]));
    }
    if clean.len() == 6 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(format!("#{clean}"));
    }
    None
}

fn hex_to_argb8(hex: &str) -> Option<umya::ARGB8> {
    let clean = hex.trim().trim_start_matches('#').to_ascii_uppercase();
    let argb = if clean.len() == 6 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        format!("FF{clean}")
    } else if clean.len() == 8 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        clean
    } else {
        return None;
    };
    umya::Color::hex_to_argb8(&argb)
}

fn umya_border_to_univer(border: &umya::Border, theme: &umya::drawing::Theme) -> Option<Value> {
    use umya::BorderStyleValues as B;
    let code: u8 = match border.style() {
        B::None => return None,
        B::Thin => 1,
        B::Hair => 2,
        B::Dotted => 3,
        B::Dashed => 4,
        B::DashDot => 5,
        B::DashDotDot => 6,
        B::Double => 7,
        B::Medium => 8,
        B::MediumDashed => 9,
        B::MediumDashDot => 10,
        B::MediumDashDotDot => 11,
        B::SlantDashDot => 12,
        B::Thick => 13,
    };
    let mut obj = Map::new();
    obj.insert("s".into(), json!(code));
    if let Some(c) = border.color() {
        if let Some(rgb) = color_to_hex(&c, theme) {
            obj.insert("cl".into(), json!({ "rgb": rgb }));
        }
    }
    Some(Value::Object(obj))
}

fn univer_border_to_umya(val: &Value) -> Option<umya::Border> {
    use umya::BorderStyleValues as B;
    let obj = val.as_object()?;
    let code = obj.get("s").and_then(|v| v.as_u64())?;
    let style = match code {
        0 => B::None,
        1 => B::Thin,
        2 => B::Hair,
        3 => B::Dotted,
        4 => B::Dashed,
        5 => B::DashDot,
        6 => B::DashDotDot,
        7 => B::Double,
        8 => B::Medium,
        9 => B::MediumDashed,
        10 => B::MediumDashDot,
        11 => B::MediumDashDotDot,
        12 => B::SlantDashDot,
        13 => B::Thick,
        _ => B::Thin,
    };
    let mut border = umya::Border::default();
    border.set_style(style);
    if let Some(rgb) = obj
        .get("cl")
        .and_then(|c| c.get("rgb"))
        .and_then(|r| r.as_str())
    {
        if let Some(argb) = hex_to_argb8(rgb) {
            let mut color = umya::Color::default();
            color.set_argb(argb);
            border.set_color(color);
        }
    }
    Some(border)
}

fn umya_style_to_univer(style: &umya::Style, theme: &umya::drawing::Theme) -> Option<Value> {
    let mut out = Map::new();

    if let Some(font) = style.font() {
        let name = font.name().trim();
        if !name.is_empty() {
            out.insert("ff".into(), json!(name));
        }
        let size = font.size();
        if size > 0.0 {
            out.insert("fs".into(), json!(size));
        }
        if font.bold() {
            out.insert("bl".into(), json!(1));
        }
        if font.italic() {
            out.insert("it".into(), json!(1));
        }
        if *font.font_underline().val() != umya::UnderlineValues::None {
            out.insert("ul".into(), json!({ "s": 1 }));
        }
        if font.strikethrough() {
            out.insert("st".into(), json!({ "s": 1 }));
        }
        if let Some(rgb) = color_to_hex(font.color(), theme) {
            out.insert("cl".into(), json!({ "rgb": rgb }));
        }
    }

    if let Some(fill) = style.fill() {
        if let Some(pf) = fill.pattern_fill() {
            if *pf.pattern_type() == umya::PatternValues::Solid {
                let rgb = pf
                    .foreground_color()
                    .and_then(|c| color_to_hex(c, theme))
                    .or_else(|| pf.background_color().and_then(|c| color_to_hex(c, theme)));
                if let Some(rgb) = rgb {
                    out.insert("bg".into(), json!({ "rgb": rgb }));
                }
            }
        }
    }

    if let Some(borders) = style.borders() {
        let mut bd = Map::new();
        if let Some(v) = umya_border_to_univer(borders.top(), theme) {
            bd.insert("t".into(), v);
        }
        if let Some(v) = umya_border_to_univer(borders.bottom(), theme) {
            bd.insert("b".into(), v);
        }
        if let Some(v) = umya_border_to_univer(borders.left(), theme) {
            bd.insert("l".into(), v);
        }
        if let Some(v) = umya_border_to_univer(borders.right(), theme) {
            bd.insert("r".into(), v);
        }
        if !bd.is_empty() {
            out.insert("bd".into(), Value::Object(bd));
        }
    }

    if let Some(align) = style.alignment() {
        use umya::HorizontalAlignmentValues as H;
        use umya::VerticalAlignmentValues as V;
        match align.horizontal() {
            H::Left => {
                out.insert("ht".into(), json!(1));
            }
            H::Center | H::CenterContinuous => {
                out.insert("ht".into(), json!(2));
            }
            H::Right => {
                out.insert("ht".into(), json!(3));
            }
            H::Justify => {
                out.insert("ht".into(), json!(4));
            }
            H::Fill => {
                out.insert("ht".into(), json!(5));
            }
            H::Distributed => {
                out.insert("ht".into(), json!(6));
            }
            H::General => {}
        }
        match align.vertical() {
            V::Top => {
                out.insert("vt".into(), json!(1));
            }
            V::Center => {
                out.insert("vt".into(), json!(2));
            }
            V::Bottom => {
                out.insert("vt".into(), json!(3));
            }
            V::Justify | V::Distributed => {
                out.insert("vt".into(), json!(2));
            }
        }
        if align.wrap_text() {
            out.insert("tb".into(), json!(3));
        }
        let rot = align.text_rotation();
        if rot > 0 && rot <= 180 {
            let deg: i32 = if rot <= 90 {
                rot as i32
            } else {
                -((rot - 90) as i32)
            };
            out.insert("tr".into(), json!({ "a": deg }));
        }
    }

    if let Some(nf) = style.numbering_format() {
        let raw_code = nf.format_code().trim();
        let resolved = if !raw_code.is_empty() && !raw_code.eq_ignore_ascii_case("General") {
            Some(raw_code.to_string())
        } else {
            builtin_numfmt_pattern(nf.number_format_id())
                .filter(|p| !p.eq_ignore_ascii_case("General"))
                .map(String::from)
        };
        if let Some(pat) = resolved {
            out.insert("n".into(), json!({ "pattern": pat }));
        }
    }

    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

fn apply_univer_style_to_umya(style: &mut umya::Style, univer_style: &Value) {
    let Some(obj) = univer_style.as_object() else {
        return;
    };

    // Font properties
    let has_font = obj.contains_key("ff")
        || obj.contains_key("fs")
        || obj.contains_key("bl")
        || obj.contains_key("it")
        || obj.contains_key("ul")
        || obj.contains_key("st")
        || obj.contains_key("cl");
    if has_font {
        let font = style.font_mut();
        if let Some(ff) = obj.get("ff").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            font.set_name(ff);
        }
        if let Some(fs) = obj.get("fs").and_then(|v| v.as_f64()).filter(|&n| n > 0.0) {
            font.set_size(fs);
        }
        if let Some(bl) = obj.get("bl").and_then(|v| v.as_u64()) {
            font.set_bold(bl != 0);
        }
        if let Some(it) = obj.get("it").and_then(|v| v.as_u64()) {
            font.set_italic(it != 0);
        }
        if let Some(ul) = obj.get("ul") {
            let on = ul.get("s").and_then(|v| v.as_u64()).unwrap_or(0) != 0;
            font.set_underline(if on { "single" } else { "none" });
        }
        if let Some(st) = obj.get("st") {
            let on = st.get("s").and_then(|v| v.as_u64()).unwrap_or(0) != 0;
            font.set_strikethrough(on);
        }
        if let Some(rgb) = obj
            .get("cl")
            .and_then(|c| c.get("rgb"))
            .and_then(|r| r.as_str())
        {
            if let Some(argb) = hex_to_argb8(rgb) {
                font.color_mut().set_argb(argb);
            }
        }
    }

    // Background fill
    if let Some(bg) = obj.get("bg") {
        if let Some(rgb) = bg.get("rgb").and_then(|r| r.as_str()) {
            if let Some(argb) = hex_to_argb8(rgb) {
                let pf = style.fill_mut().pattern_fill_mut();
                pf.set_pattern_type(umya::PatternValues::Solid);
                pf.foreground_color_mut().set_argb(argb);
            }
        } else if bg.is_null() {
            style.remove_fill();
        }
    }

    // Borders
    if let Some(bd) = obj.get("bd").and_then(|v| v.as_object()) {
        let borders = style.borders_mut();
        if let Some(t) = bd.get("t").and_then(univer_border_to_umya) {
            borders.set_top(t);
        }
        if let Some(b) = bd.get("b").and_then(univer_border_to_umya) {
            borders.set_bottom(b);
        }
        if let Some(l) = bd.get("l").and_then(univer_border_to_umya) {
            borders.set_left(l);
        }
        if let Some(r) = bd.get("r").and_then(univer_border_to_umya) {
            borders.set_right(r);
        }
    }

    // Alignment
    if obj.contains_key("ht")
        || obj.contains_key("vt")
        || obj.contains_key("tb")
        || obj.contains_key("tr")
    {
        use umya::HorizontalAlignmentValues as H;
        use umya::VerticalAlignmentValues as V;
        let align = style.alignment_mut();
        if let Some(ht) = obj.get("ht").and_then(|v| v.as_u64()) {
            let h = match ht {
                1 => H::Left,
                2 => H::Center,
                3 => H::Right,
                4 => H::Justify,
                5 => H::Fill,
                6 => H::Distributed,
                _ => H::General,
            };
            align.set_horizontal(h);
        }
        if let Some(vt) = obj.get("vt").and_then(|v| v.as_u64()) {
            let v = match vt {
                1 => V::Top,
                2 => V::Center,
                3 => V::Bottom,
                _ => V::Bottom,
            };
            align.set_vertical(v);
        }
        if let Some(tb) = obj.get("tb").and_then(|v| v.as_u64()) {
            align.set_wrap_text(tb == 3);
        }
        if let Some(deg) = obj
            .get("tr")
            .and_then(|tr| tr.get("a"))
            .and_then(|a| a.as_i64())
        {
            let rot = if deg >= 0 {
                (deg.min(90)) as u32
            } else {
                (90 + (-deg).min(90)) as u32
            };
            align.set_text_rotation(rot);
        }
    }

    // Number format
    if let Some(pat) = obj
        .get("n")
        .and_then(|n| n.get("pattern"))
        .and_then(|p| p.as_str())
        .filter(|s| !s.is_empty())
    {
        style.numbering_format_mut().set_format_code(pat);
    }
}

fn range_to_univer_irange(r: &umya::Range) -> Option<Value> {
    let sc = r.coordinate_start_col()?.num();
    let sr = r.coordinate_start_row()?.num();
    let ec = r.coordinate_end_col().map(|c| c.num()).unwrap_or(sc);
    let er = r.coordinate_end_row().map(|row| row.num()).unwrap_or(sr);
    if sc == 0 || sr == 0 || ec == 0 || er == 0 {
        return None;
    }
    Some(json!({
        "startRow": sr - 1,
        "endRow": er - 1,
        "startColumn": sc - 1,
        "endColumn": ec - 1,
    }))
}

fn a1_range_from_univer_irange(irange: &Value) -> Option<String> {
    let sr = irange.get("startRow")?.as_u64()? as u32 + 1;
    let sc = irange.get("startColumn")?.as_u64()? as u32 + 1;
    let er = irange.get("endRow")?.as_u64()? as u32 + 1;
    let ec = irange.get("endColumn")?.as_u64()? as u32 + 1;
    let start = umya::helper::coordinate::coordinate_from_index(sc, sr);
    let end = umya::helper::coordinate::coordinate_from_index(ec, er);
    if start == end {
        Some(start)
    } else {
        Some(format!("{start}:{end}"))
    }
}

fn comment_text_to_string(ct: &umya::CommentText) -> String {
    if let Some(t) = ct.text() {
        let v = t.value();
        if !v.is_empty() {
            return v.to_string();
        }
    }
    if let Some(rt) = ct.rich_text() {
        return rt.text().into_owned();
    }
    String::new()
}

fn scan_xlsx_zip_parts(bytes: &[u8]) -> (bool, usize, bool, bool, bool, bool, bool) {
    let mut has_macros = false;
    let mut chart_parts = 0usize;
    let mut has_pivots = false;
    let mut has_slicers = false;
    let mut has_timelines = false;
    let mut has_activex = false;
    let mut has_external_links = false;

    if let Ok(mut archive) = zip::ZipArchive::new(Cursor::new(bytes)) {
        for i in 0..archive.len() {
            let Ok(entry) = archive.by_index_raw(i) else {
                continue;
            };
            let name = entry.name().unwrap_or_default().to_ascii_lowercase();
            if name == "xl/vbaproject.bin" || name.ends_with("/vbaproject.bin") {
                has_macros = true;
            } else if name.starts_with("xl/charts/chart") && name.ends_with(".xml") {
                chart_parts += 1;
            } else if name.starts_with("xl/pivottables/") {
                has_pivots = true;
            } else if name.starts_with("xl/slicers/") {
                has_slicers = true;
            } else if name.starts_with("xl/timelines/") {
                has_timelines = true;
            } else if name.starts_with("xl/activex/") {
                has_activex = true;
            } else if name.starts_with("xl/externallinks/") {
                has_external_links = true;
            }
        }
    }
    (
        has_macros,
        chart_parts,
        has_pivots,
        has_slicers,
        has_timelines,
        has_activex,
        has_external_links,
    )
}

fn sheet_xml_explicitly_hides_gridlines(sheet_head_xml: &str) -> bool {
    let Some(sv_pos) = find_tag_start(sheet_head_xml, "<sheetView") else {
        return false;
    };
    let rest = &sheet_head_xml[sv_pos..];
    let Some(gt) = rest.find('>') else {
        return false;
    };
    let tag = &rest[..=gt];
    let lower = tag.to_ascii_lowercase();
    lower.contains("showgridlines=\"0\"")
        || lower.contains("showgridlines='0'")
        || lower.contains("showgridlines=\"false\"")
        || lower.contains("showgridlines='false'")
}

/// Inspects raw worksheet `<sheetView>` tags in an `.xlsx`/`.xlsm` ZIP to find
/// sheets that explicitly set `showGridLines="0"` / `"false"`.
/// Required because `umya-spreadsheet 3.1.1` returns `false` for `show_grid_lines()`
/// both when explicitly hidden AND when the attribute is omitted (ECMA-376 default `true`).
fn scan_explicit_hidden_gridline_sheets(bytes: &[u8]) -> std::collections::HashSet<String> {
    let mut hidden = std::collections::HashSet::new();
    let Ok(mut archive) = zip::ZipArchive::new(Cursor::new(bytes)) else {
        return hidden;
    };

    // 1. Parse `xl/_rels/workbook.xml.rels` -> rId -> target path
    let mut rid_to_path: HashMap<String, String> = HashMap::new();
    if let Some(rels_xml) = read_zip_entry_string(&mut archive, "xl/_rels/workbook.xml.rels", 512 * 1024) {
        let mut rest = rels_xml.as_str();
        while let Some(pos) = find_tag_start(rest, "<Relationship") {
            let slice = &rest[pos..];
            let Some(gt) = slice.find('>') else { break };
            let tag = &slice[..=gt];
            if let (Some(id), Some(target)) = (extract_xml_attr(tag, "Id"), extract_xml_attr(tag, "Target")) {
                let norm = target.trim_start_matches('/');
                let full = if norm.starts_with("xl/") {
                    norm.to_string()
                } else {
                    format!("xl/{}", norm.trim_start_matches("./"))
                };
                rid_to_path.insert(id.to_string(), full);
            }
            rest = &slice[gt + 1..];
        }
    }

    // 2. Parse `xl/workbook.xml` -> sheet name -> worksheet XML path
    let mut sheet_targets: Vec<(String, String)> = Vec::new();
    if let Some(wb_xml) = read_zip_entry_string(&mut archive, "xl/workbook.xml", 512 * 1024) {
        let mut rest = wb_xml.as_str();
        while let Some(pos) = find_tag_start(rest, "<sheet") {
            let slice = &rest[pos..];
            let Some(gt) = slice.find('>') else { break };
            let tag = &slice[..=gt];
            if let (Some(name), Some(rid)) = (
                extract_xml_attr(tag, "name"),
                extract_xml_attr(tag, "r:id").or_else(|| extract_xml_attr(tag, "id")),
            ) {
                if let Some(path) = rid_to_path.get(rid) {
                    sheet_targets.push((unescape_xml(name), path.clone()));
                }
            }
            rest = &slice[gt + 1..];
        }
    }

    // 3. Read only the leading 16 KiB of each worksheet XML (where `<sheetViews>` lives)
    for (sheet_name, ws_path) in sheet_targets {
        if let Some(head) = read_zip_entry_string(&mut archive, &ws_path, 16 * 1024) {
            if sheet_xml_explicitly_hides_gridlines(&head) {
                hidden.insert(sheet_name);
            }
        }
    }
    hidden
}

/// Converts `.xlsx` / `.xlsm` bytes into a Univer `IWorkbookData` JSON payload
/// using `umya-spreadsheet 3.1.1`, preserving original sheet identities in
/// `custom.origName` for surgical round-trip saving and reporting fidelity warnings.
pub fn xlsx_bytes_to_univer(bytes: &[u8], workbook_name: &str) -> Result<UniverLoadResult, String> {
    let wb = umya::reader::xlsx::read_reader(Cursor::new(bytes), true)
        .map_err(|e| format!("umya-spreadsheet could not read workbook: {e}"))?;

    let (
        zip_macros,
        zip_charts,
        zip_pivots,
        has_slicers,
        has_timelines,
        has_activex,
        has_external_links,
    ) = scan_xlsx_zip_parts(bytes);
    let explicit_hidden_gridlines = scan_explicit_hidden_gridline_sheets(bytes);

    let theme = wb.theme();
    let mut style_lookup: HashMap<String, String> = HashMap::new();
    let mut styles_map = Map::new();
    let mut intern_style = |style_val: Value| -> String {
        let key = style_val.to_string();
        if let Some(existing) = style_lookup.get(&key) {
            return existing.clone();
        }
        let id = format!("s{}", style_lookup.len());
        style_lookup.insert(key, id.clone());
        styles_map.insert(id.clone(), style_val);
        id
    };

    let mut sheet_order: Vec<String> = Vec::new();
    let mut sheet_names: Vec<String> = Vec::new();
    let mut sheets_map = Map::new();

    let mut filter_plugin_data = Map::new();
    let mut note_plugin_data = Map::new();
    let mut dv_plugin_data = Map::new();
    let mut cf_plugin_data = Map::new();
    let mut hl_plugin_data = Map::new();

    let mut total_charts = 0usize;
    let mut total_images = 0usize;
    let mut total_pivots = 0usize;

    for (idx, ws) in wb.sheet_collection().iter().enumerate() {
        let sheet_id = format!("sheet_{idx}");
        let sheet_name = ws.name().to_string();
        sheet_order.push(sheet_id.clone());
        sheet_names.push(sheet_name.clone());

        total_charts += ws.chart_collection().len();
        total_images += ws.image_collection().len();
        total_pivots += ws.pivot_tables().len();

        let mut cell_data: Map<String, Value> = Map::new();
        let mut max_r: usize = 0;
        let mut max_c: usize = 0;
        let mut sheet_hyperlinks: Vec<Value> = Vec::new();

        for cell in ws.cells() {
            let col1 = cell.coordinate().col_num();
            let row1 = cell.coordinate().row_num();
            if col1 == 0 || row1 == 0 {
                continue;
            }
            let r0 = (row1 - 1) as usize;
            let c0 = (col1 - 1) as usize;

            let mut c_obj = Map::new();
            let has_formula = cell.is_formula();
            if has_formula {
                let raw_f = cell.formula().trim();
                if !raw_f.is_empty() {
                    let norm_f = if raw_f.starts_with('=') {
                        raw_f.to_string()
                    } else {
                        format!("={raw_f}")
                    };
                    c_obj.insert("f".into(), json!(norm_f));
                }
            }

            match cell.raw_value() {
                umya::CellRawValue::Numeric(n) => {
                    if n.is_finite() {
                        c_obj.insert("v".into(), json!(n));
                        c_obj.insert("t".into(), json!(2));
                    }
                }
                umya::CellRawValue::Bool(b) => {
                    c_obj.insert("v".into(), json!(if *b { 1 } else { 0 }));
                    c_obj.insert("t".into(), json!(3));
                }
                umya::CellRawValue::String(s) => {
                    c_obj.insert("v".into(), json!(s.as_ref()));
                    c_obj.insert("t".into(), json!(1));
                }
                umya::CellRawValue::RichText(rt) => {
                    c_obj.insert("v".into(), json!(rt.text().as_ref()));
                    c_obj.insert("t".into(), json!(1));
                }
                umya::CellRawValue::Error(err) => {
                    c_obj.insert("v".into(), json!(err.to_string()));
                    c_obj.insert("t".into(), json!(1));
                }
                umya::CellRawValue::Lazy(s) => {
                    if !s.is_empty() {
                        c_obj.insert("v".into(), json!(s.as_ref()));
                        c_obj.insert("t".into(), json!(1));
                    }
                }
                umya::CellRawValue::Empty => {
                    if has_formula {
                        let cached = cell.value();
                        if !cached.is_empty() {
                            if let Ok(n) = cached.parse::<f64>() {
                                if n.is_finite() {
                                    c_obj.insert("v".into(), json!(n));
                                    c_obj.insert("t".into(), json!(2));
                                }
                            } else {
                                c_obj.insert("v".into(), json!(cached.as_ref()));
                                c_obj.insert("t".into(), json!(1));
                            }
                        }
                    }
                }
            }

            if let Some(style_val) = umya_style_to_univer(cell.style(), theme) {
                let sid = intern_style(style_val);
                c_obj.insert("s".into(), json!(sid));
            }

            if let Some(hl) = cell.hyperlink() {
                let url = hl.url().trim();
                if !url.is_empty() {
                    let display = cell.value().into_owned();
                    sheet_hyperlinks.push(json!({
                        "id": format!("hl_{idx}_{r0}_{c0}"),
                        "row": r0,
                        "column": c0,
                        "payload": url,
                        "display": if display.is_empty() { url.to_string() } else { display },
                    }));
                }
            }

            if !c_obj.is_empty() {
                max_r = max_r.max(r0 + 1);
                max_c = max_c.max(c0 + 1);
                let row_entry = cell_data
                    .entry(r0.to_string())
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(row_map) = row_entry.as_object_mut() {
                    row_map.insert(c0.to_string(), Value::Object(c_obj));
                }
            }
        }

        // Column dimensions
        let mut column_data = Map::new();
        for col in ws.column_dimensions() {
            let col_num = col.col_num();
            if col_num == 0 {
                continue;
            }
            let c0 = (col_num - 1) as usize;
            let mut cd = Map::new();
            let w = col.width();
            if w > 0.0 {
                cd.insert("w".into(), json!((w * 7.0 + 5.0).round()));
            }
            if col.hidden() {
                cd.insert("hd".into(), json!(1));
            }
            if !cd.is_empty() {
                max_c = max_c.max(c0 + 1);
                column_data.insert(c0.to_string(), Value::Object(cd));
            }
        }

        // Row dimensions
        let mut row_data = Map::new();
        for row in ws.row_dimensions() {
            let row_num = row.row_num();
            if row_num == 0 {
                continue;
            }
            let r0 = (row_num - 1) as usize;
            let mut rd = Map::new();
            let h = row.height();
            if row.custom_height() && h > 0.0 {
                rd.insert("h".into(), json!((h * 96.0 / 72.0).round()));
            }
            if row.hidden() {
                rd.insert("hd".into(), json!(1));
            }
            if !rd.is_empty() {
                max_r = max_r.max(r0 + 1);
                row_data.insert(r0.to_string(), Value::Object(rd));
            }
        }

        // Merge cells
        let mut merge_data: Vec<Value> = Vec::new();
        for m in ws.merge_cells() {
            if let Some(ir) = range_to_univer_irange(m) {
                if let Some(er) = ir.get("endRow").and_then(|v| v.as_u64()) {
                    max_r = max_r.max(er as usize + 1);
                }
                if let Some(ec) = ir.get("endColumn").and_then(|v| v.as_u64()) {
                    max_c = max_c.max(ec as usize + 1);
                }
                merge_data.push(ir);
            }
        }

        // Sheet views: gridlines & freeze panes
        // OOXML ECMA-376 §18.3.1.87 defaults `showGridLines` to `true` when omitted;
        // `umya-spreadsheet` leaves unset `BooleanValue` as `false`, so only hide
        // gridlines when the sheet XML explicitly specifies `showGridLines="0"/"false"`.
        let mut show_gridlines = if explicit_hidden_gridlines.contains(&sheet_name) {
            0u8
        } else {
            1u8
        };
        let mut freeze = json!({
            "xSplit": 0,
            "ySplit": 0,
            "startColumn": -1,
            "startRow": -1,
        });
        if let Some(view) = ws.sheets_views().sheet_view_list().first() {
            if view.show_grid_lines() {
                show_gridlines = 1;
            }
            if let Some(pane) = view.pane() {
                if matches!(
                    pane.state(),
                    umya::PaneStateValues::Frozen | umya::PaneStateValues::FrozenSplit
                ) {
                    let xs = pane.horizontal_split().max(0.0).round() as i64;
                    let ys = pane.vertical_split().max(0.0).round() as i64;
                    if xs > 0 || ys > 0 {
                        freeze = json!({
                            "xSplit": xs,
                            "ySplit": ys,
                            "startColumn": xs,
                            "startRow": ys,
                        });
                    }
                }
            }
        }

        let tab_color = ws
            .tab_color()
            .and_then(|c| color_to_hex(c, theme))
            .unwrap_or_default();
        let hidden = if matches!(
            ws.state(),
            umya::SheetStateValues::Hidden | umya::SheetStateValues::VeryHidden
        ) {
            1
        } else {
            0
        };

        // Plugin: AutoFilter
        if let Some(af) = ws.auto_filter() {
            if let Some(ir) = range_to_univer_irange(af.range()) {
                filter_plugin_data.insert(
                    sheet_id.clone(),
                    json!({
                        "ref": ir,
                        "filterColumns": [],
                        "cachedFilteredOut": [],
                    }),
                );
            }
        }

        // Plugin: Notes / Comments
        if !ws.comments().is_empty() {
            let mut sheet_notes = Map::new();
            for comment in ws.comments() {
                let col1 = comment.coordinate().col_num();
                let row1 = comment.coordinate().row_num();
                if col1 == 0 || row1 == 0 {
                    continue;
                }
                let text = comment_text_to_string(comment.text());
                if text.is_empty() {
                    continue;
                }
                let r_key = (row1 - 1).to_string();
                let c_key = (col1 - 1).to_string();
                let row_obj = sheet_notes
                    .entry(r_key)
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(rm) = row_obj.as_object_mut() {
                    rm.insert(
                        c_key,
                        json!({
                            "note": text,
                            "width": 180,
                            "height": 80,
                            "show": false,
                        }),
                    );
                }
            }
            if !sheet_notes.is_empty() {
                note_plugin_data.insert(sheet_id.clone(), Value::Object(sheet_notes));
            }
        }

        // Plugin: Data Validations
        if let Some(dvs) = ws.data_validations() {
            let mut rules: Vec<Value> = Vec::new();
            for (dv_idx, dv) in dvs.data_validation_list().iter().enumerate() {
                use umya::DataValidationOperatorValues as Op;
                use umya::DataValidationValues as DvType;
                let kind = match dv.get_type() {
                    DvType::List => "list",
                    DvType::Whole => "whole",
                    DvType::Decimal => "decimal",
                    DvType::Date => "date",
                    DvType::TextLength => "textLength",
                    DvType::Custom => "custom",
                    DvType::Time | DvType::None => continue,
                };
                let operator = match dv.operator() {
                    Op::Between => "between",
                    Op::NotBetween => "notBetween",
                    Op::Equal => "equal",
                    Op::NotEqual => "notEqual",
                    Op::GreaterThan => "greaterThan",
                    Op::GreaterThanOrEqual => "greaterThanOrEqual",
                    Op::LessThan => "lessThan",
                    Op::LessThanOrEqual => "lessThanOrEqual",
                };
                let ranges: Vec<Value> = dv
                    .sequence_of_references()
                    .range_collection()
                    .iter()
                    .filter_map(range_to_univer_irange)
                    .collect();
                if ranges.is_empty() {
                    continue;
                }
                let mut rule = Map::new();
                rule.insert("uid".into(), json!(format!("dv_{idx}_{dv_idx}")));
                rule.insert("type".into(), json!(kind));
                rule.insert("ranges".into(), Value::Array(ranges));
                rule.insert("allowBlank".into(), json!(dv.allow_blank()));
                if kind != "list" && kind != "custom" {
                    rule.insert("operator".into(), json!(operator));
                }
                let f1 = dv.formula1().trim();
                if !f1.is_empty() {
                    // Univer expects plain comma-separated list for list validations without outer quotes
                    let clean_f1 = if kind == "list" && f1.starts_with('"') && f1.ends_with('"') && f1.len() >= 2 {
                        &f1[1..f1.len() - 1]
                    } else {
                        f1
                    };
                    rule.insert("formula1".into(), json!(clean_f1));
                }
                let f2 = dv.formula2().trim();
                if !f2.is_empty() {
                    rule.insert("formula2".into(), json!(f2));
                }
                rules.push(Value::Object(rule));
            }
            if !rules.is_empty() {
                dv_plugin_data.insert(sheet_id.clone(), Value::Array(rules));
            }
        }

        // Plugin: Conditional Formatting (common rules)
        if !ws.conditional_formatting_collection().is_empty() {
            let mut cf_rules: Vec<Value> = Vec::new();
            for (cf_idx, cf) in ws.conditional_formatting_collection().iter().enumerate() {
                let ranges: Vec<Value> = cf
                    .sequence_of_references()
                    .range_collection()
                    .iter()
                    .filter_map(range_to_univer_irange)
                    .collect();
                if ranges.is_empty() {
                    continue;
                }
                for (r_idx, rule) in cf.conditional_collection().iter().enumerate() {
                    use umya::ConditionalFormatValues as Cf;
                    use umya::ConditionalFormattingOperatorValues as CfOp;
                    let style_val = rule
                        .style()
                        .and_then(|s| umya_style_to_univer(s, theme))
                        .unwrap_or_else(|| json!({}));
                    let rule_obj = match rule.get_type() {
                        Cf::CellIs => {
                            let op = match rule.operator() {
                                CfOp::Between => "between",
                                CfOp::NotBetween => "notBetween",
                                CfOp::Equal => "equal",
                                CfOp::NotEqual => "notEqual",
                                CfOp::GreaterThan => "greaterThan",
                                CfOp::GreaterThanOrEqual => "greaterThanOrEqual",
                                CfOp::LessThan => "lessThan",
                                CfOp::LessThanOrEqual => "lessThanOrEqual",
                                CfOp::BeginsWith => "beginsWith",
                                CfOp::EndsWith => "endsWith",
                                CfOp::ContainsText => "containsText",
                                CfOp::NotContains => "notContainsText",
                            };
                            let val_str = rule
                                .formula()
                                .map(|f| f.address_str())
                                .unwrap_or_default();
                            let val_json = val_str
                                .parse::<f64>()
                                .map(|n| json!(n))
                                .unwrap_or_else(|_| json!(val_str));
                            json!({
                                "type": "highlightCell",
                                "subType": "number",
                                "operator": op,
                                "value": val_json,
                                "style": style_val,
                            })
                        }
                        Cf::ContainsText => json!({
                            "type": "highlightCell",
                            "subType": "text",
                            "operator": "containsText",
                            "value": rule.text(),
                            "style": style_val,
                        }),
                        Cf::DuplicateValues => json!({
                            "type": "highlightCell",
                            "subType": "duplicateValues",
                            "style": style_val,
                        }),
                        Cf::Top10 => json!({
                            "type": "highlightCell",
                            "subType": "rank",
                            "isPercent": rule.percent(),
                            "isBottom": rule.bottom(),
                            "value": rule.rank(),
                            "style": style_val,
                        }),
                        Cf::ColorScale => json!({
                            "type": "colorScale",
                            "config": [],
                        }),
                        Cf::DataBar => json!({
                            "type": "dataBar",
                            "config": {
                                "isGradient": true,
                                "isShowValue": true,
                                "positiveColor": "#638EC6",
                                "nativeColor": "#FF555A",
                            },
                        }),
                        _ => continue,
                    };
                    cf_rules.push(json!({
                        "cfId": format!("cf_{idx}_{cf_idx}_{r_idx}"),
                        "ranges": ranges,
                        "stopIfTrue": rule.stop_if_true(),
                        "rule": rule_obj,
                    }));
                }
            }
            if !cf_rules.is_empty() {
                cf_plugin_data.insert(sheet_id.clone(), Value::Array(cf_rules));
            }
        }

        if !sheet_hyperlinks.is_empty() {
            hl_plugin_data.insert(sheet_id.clone(), Value::Array(sheet_hyperlinks));
        }

        let row_count = max_r.saturating_add(100).max(1000);
        let col_count = max_c.saturating_add(10).max(26);

        sheets_map.insert(
            sheet_id.clone(),
            json!({
                "id": sheet_id,
                "name": sheet_name,
                "tabColor": tab_color,
                "hidden": hidden,
                "rowCount": row_count,
                "columnCount": col_count,
                "defaultColumnWidth": 88,
                "defaultRowHeight": 24,
                "showGridlines": show_gridlines,
                "freeze": freeze,
                "mergeData": merge_data,
                "cellData": cell_data,
                "rowData": row_data,
                "columnData": column_data,
                "custom": {
                    "origName": sheet_name,
                },
            }),
        );
    }

    // Build Univer plugin `resources` array
    let mut resources: Vec<Value> = Vec::new();
    for (plugin_name, data_map) in [
        ("SHEET_FILTER_PLUGIN", filter_plugin_data),
        ("SHEET_NOTE_PLUGIN", note_plugin_data),
        ("SHEET_DATA_VALIDATION_PLUGIN", dv_plugin_data),
        ("SHEET_CONDITIONAL_FORMATTING_PLUGIN", cf_plugin_data),
        ("SHEET_HYPER_LINK_PLUGIN", hl_plugin_data),
    ] {
        if !data_map.is_empty() {
            resources.push(json!({
                "name": plugin_name,
                "data": Value::Object(data_map).to_string(),
            }));
        }
    }

    let has_macros = wb.has_macros() || zip_macros;
    let effective_charts = total_charts.max(zip_charts);
    let has_charts = effective_charts > 0;
    let has_pivots = total_pivots > 0 || zip_pivots;
    let has_images = total_images > 0;

    let mut warnings = Vec::new();
    if has_charts && has_macros {
        warnings.push(format!(
            "Contains {effective_charts} chart(s) and VBA macros — preserved intact on save (not rendered in editor)."
        ));
    } else if has_charts {
        warnings.push(format!(
            "Contains {effective_charts} chart(s) — preserved intact on save (not rendered in editor)."
        ));
    } else if has_macros {
        warnings.push(
            "Contains VBA macros — preserved intact on .xlsm save (macros do not execute in editor).".into(),
        );
    }
    if has_pivots {
        warnings.push(
            "Contains PivotTable(s) — PivotTable caches may require refresh in desktop Excel after editing source cells.".into(),
        );
    }
    if has_slicers || has_timelines {
        warnings.push("Contains Slicers or Timelines — preserved on save (not interactive in editor).".into());
    }
    if has_activex {
        warnings.push("Contains ActiveX controls — preserved on save (not interactive in editor).".into());
    }
    if has_external_links {
        warnings.push("Contains external workbook links — cached values are shown.".into());
    }

    let workbook = json!({
        "id": "byndery-wb",
        "name": workbook_name,
        "appVersion": "0.5.0",
        "locale": "enUS",
        "styles": styles_map,
        "sheetOrder": sheet_order,
        "sheets": sheets_map,
        "resources": resources,
    });

    Ok(UniverLoadResult {
        workbook,
        warnings,
        sheet_names,
        has_macros,
        has_charts,
        has_pivots,
        has_images,
        is_legacy_format: false,
        read_only_fallback: false,
    })
}

/// Converts a legacy or ODF spreadsheet (`.xls`, `.xlsb`, `.ods`), or a malformed
/// `.xlsx` fallback, into a Univer `IWorkbookData` JSON payload via `calamine`.
pub fn legacy_spreadsheet_to_univer(path: &str) -> Result<UniverLoadResult, String> {
    legacy_spreadsheet_to_univer_inner(path, true, false, None)
}

fn legacy_spreadsheet_to_univer_inner(
    path: &str,
    is_legacy_format: bool,
    read_only_fallback: bool,
    fallback_reason: Option<String>,
) -> Result<UniverLoadResult, String> {
    let parsed = parse_spreadsheet(path)?;
    let wb_name = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Workbook");

    let mut sheet_order = Vec::with_capacity(parsed.sheets.len());
    let mut sheet_names = Vec::with_capacity(parsed.sheets.len());
    let mut sheets_map = Map::new();

    for (idx, sheet) in parsed.sheets.into_iter().enumerate() {
        let sheet_id = format!("sheet_{idx}");
        sheet_order.push(sheet_id.clone());
        sheet_names.push(sheet.name.clone());

        let mut cell_data = Map::new();
        for cell in sheet.cells {
            let mut c_obj = Map::new();
            if let Some(f) = cell.formula {
                c_obj.insert("f".into(), json!(f));
            }
            match cell.kind.as_str() {
                "number" => {
                    if let Some(n) = cell.num {
                        c_obj.insert("v".into(), json!(n));
                        c_obj.insert("t".into(), json!(2));
                    } else if !cell.value.is_empty() {
                        c_obj.insert("v".into(), json!(cell.value));
                        c_obj.insert("t".into(), json!(1));
                    }
                }
                "boolean" => {
                    let b = cell.value.eq_ignore_ascii_case("true");
                    c_obj.insert("v".into(), json!(if b { 1 } else { 0 }));
                    c_obj.insert("t".into(), json!(3));
                }
                _ => {
                    if !cell.value.is_empty() {
                        c_obj.insert("v".into(), json!(cell.value));
                        c_obj.insert("t".into(), json!(1));
                    }
                }
            }
            if !c_obj.is_empty() {
                let row_entry = cell_data
                    .entry(cell.r.to_string())
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(rm) = row_entry.as_object_mut() {
                    rm.insert(cell.c.to_string(), Value::Object(c_obj));
                }
            }
        }

        let merge_data: Vec<Value> = sheet
            .merges
            .into_iter()
            .map(|m| {
                json!({
                    "startRow": m.start_row,
                    "endRow": m.end_row,
                    "startColumn": m.start_col,
                    "endColumn": m.end_col,
                })
            })
            .collect();

        sheets_map.insert(
            sheet_id.clone(),
            json!({
                "id": sheet_id,
                "name": sheet.name,
                "tabColor": "",
                "hidden": 0,
                "rowCount": sheet.rows.saturating_add(100).max(1000),
                "columnCount": sheet.cols.saturating_add(10).max(26),
                "defaultColumnWidth": 88,
                "defaultRowHeight": 24,
                "showGridlines": 1,
                "freeze": { "xSplit": 0, "ySplit": 0, "startColumn": -1, "startRow": -1 },
                "mergeData": merge_data,
                "cellData": cell_data,
                "rowData": {},
                "columnData": {},
                "custom": { "origName": sheet.name },
            }),
        );
    }

    let mut warnings = Vec::new();
    if is_legacy_format {
        warnings.push(
            "Opened read-compatible legacy/ODF format (.xls/.xlsb/.ods); saving exports a modern .xlsx copy.".into(),
        );
    }
    if read_only_fallback {
        let detail = fallback_reason
            .map(|r| format!(" ({r})"))
            .unwrap_or_default();
        warnings.push(format!(
            "Opened in read-only compatibility fallback via calamine because strict OOXML parsing failed{detail}."
        ));
    }

    let workbook = json!({
        "id": "byndery-wb",
        "name": wb_name,
        "appVersion": "0.5.0",
        "locale": "enUS",
        "styles": {},
        "sheetOrder": sheet_order,
        "sheets": sheets_map,
        "resources": [],
    });

    Ok(UniverLoadResult {
        workbook,
        warnings,
        sheet_names,
        has_macros: false,
        has_charts: false,
        has_pivots: false,
        has_images: false,
        is_legacy_format,
        read_only_fallback,
    })
}

/// Loads any supported spreadsheet file into a Univer `IWorkbookData` payload.
/// Uses `umya-spreadsheet 3.1.1` for `.xlsx`/`.xlsm` (falling back to `calamine`
/// read-only mode if `umya` fails on malformed files) and `calamine` for
/// `.xls`/`.xlsb`/`.ods`.
pub fn load_univer(path: &str) -> Result<UniverLoadResult, String> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let wb_name = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Workbook");

    match ext.as_str() {
        "xlsx" | "xlsm" => {
            let bytes = read_bytes(path)?;
            match xlsx_bytes_to_univer(&bytes, wb_name) {
                Ok(res) => Ok(res),
                Err(umya_err) => {
                    legacy_spreadsheet_to_univer_inner(path, false, true, Some(umya_err))
                }
            }
        }
        "xls" | "xlsb" | "ods" => legacy_spreadsheet_to_univer(path),
        other => Err(format!("Unsupported spreadsheet extension: .{other}")),
    }
}

/// Surgically patches an existing `.xlsx`/`.xlsm` workbook (preserving charts,
/// images, drawings, print setup, defined names, pivot tables, and `.xlsm`
/// `vbaProject.bin`) or creates a fresh `.xlsx` workbook from a Univer
/// `IWorkbookData` JSON snapshot.
#[allow(dead_code)]
pub fn patch_xlsx_from_univer(
    original_bytes: Option<&[u8]>,
    snapshot_json: &str,
) -> Result<Vec<u8>, String> {
    patch_xlsx_from_univer_inner(original_bytes, snapshot_json, false)
}

fn patch_xlsx_from_univer_inner(
    original_bytes: Option<&[u8]>,
    snapshot_json: &str,
    strip_macros: bool,
) -> Result<Vec<u8>, String> {
    let snap: Value = serde_json::from_str(snapshot_json)
        .map_err(|e| format!("Invalid Univer workbook snapshot JSON: {e}"))?;

    let mut wb = match original_bytes {
        Some(orig) if !orig.is_empty() => {
            umya::reader::xlsx::read_reader(Cursor::new(orig), true)
                .map_err(|e| format!("Could not read original workbook for surgical save: {e}"))?
        }
        _ => umya::new_file(),
    };

    let styles_table = snap.get("styles").and_then(|v| v.as_object());
    let sheets_obj = snap
        .get("sheets")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "Univer snapshot missing 'sheets' object".to_string())?;

    let mut sheet_order: Vec<String> = snap
        .get("sheetOrder")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    if sheet_order.is_empty() {
        sheet_order = sheets_obj.keys().cloned().collect();
    }
    sheet_order.retain(|id| sheets_obj.contains_key(id));
    if sheet_order.is_empty() {
        return Err("Univer snapshot contains no worksheets".into());
    }

    // Parse Univer plugin `resources`
    let mut plugin_maps: HashMap<String, Value> = HashMap::new();
    if let Some(res_arr) = snap.get("resources").and_then(|v| v.as_array()) {
        for item in res_arr {
            if let (Some(name), Some(data_str)) = (
                item.get("name").and_then(|v| v.as_str()),
                item.get("data").and_then(|v| v.as_str()),
            ) {
                if let Ok(parsed) = serde_json::from_str::<Value>(data_str) {
                    plugin_maps.insert(name.to_string(), parsed);
                }
            }
        }
    }

    // 1. Reconcile sheets: match by `custom.origName` then current `name`
    struct DesiredSheet<'a> {
        id: String,
        target_name: String,
        orig_name: String,
        data: &'a Value,
    }
    let mut desired: Vec<DesiredSheet<'_>> = Vec::with_capacity(sheet_order.len());
    for (idx, sid) in sheet_order.iter().enumerate() {
        let sdata = &sheets_obj[sid];
        let target_name = sdata
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("Sheet{}", idx + 1));
        let orig_name = sdata
            .get("custom")
            .and_then(|c| c.get("origName"))
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| target_name.clone());
        desired.push(DesiredSheet {
            id: sid.clone(),
            target_name,
            orig_name,
            data: sdata,
        });
    }

    let existing_names: Vec<String> = wb
        .sheet_collection()
        .iter()
        .map(|ws| ws.name().to_string())
        .collect();
    let mut matched_existing: Vec<Option<usize>> = vec![None; desired.len()];
    let mut used_existing: HashSet<usize> = HashSet::new();

    // First pass: exact match on `origName`
    for (di, d) in desired.iter().enumerate() {
        if let Some(ei) = existing_names
            .iter()
            .enumerate()
            .find(|(ei, n)| !used_existing.contains(ei) && *n == &d.orig_name)
            .map(|(ei, _)| ei)
        {
            matched_existing[di] = Some(ei);
            used_existing.insert(ei);
        }
    }
    // Second pass: match on `target_name` (also reuses default "Sheet1" on fresh `new_file()`)
    for (di, d) in desired.iter().enumerate() {
        if matched_existing[di].is_some() {
            continue;
        }
        if let Some(ei) = existing_names
            .iter()
            .enumerate()
            .find(|(ei, n)| !used_existing.contains(ei) && *n == &d.target_name)
            .map(|(ei, _)| ei)
        {
            matched_existing[di] = Some(ei);
            used_existing.insert(ei);
        }
    }
    // If creating a fresh workbook (`original_bytes` is None), reuse its lone default sheet for desired[0]
    if original_bytes.is_none()
        && existing_names.len() == 1
        && matched_existing[0].is_none()
        && !used_existing.contains(&0)
    {
        matched_existing[0] = Some(0);
        used_existing.insert(0);
    }

    // Assign temporary unique names to all matched sheets that will be renamed (avoids swap collisions)
    let mut temp_name_for_desired: HashMap<usize, String> = HashMap::new();
    for (di, d) in desired.iter().enumerate() {
        if let Some(ei) = matched_existing[di] {
            if existing_names[ei] != d.target_name {
                let tmp = format!("__byndery_tmp_{di}_{}__", uuid::Uuid::new_v4().simple());
                if let Ok(ws) = wb.sheet_mut(ei) {
                    ws.set_name(&tmp);
                    temp_name_for_desired.insert(di, tmp);
                }
            }
        }
    }

    // Remove unmatched sheets (in reverse index order)
    let to_remove: Vec<usize> = (0..existing_names.len())
        .filter(|ei| !used_existing.contains(ei))
        .rev()
        .collect();
    for ei in to_remove {
        let _ = wb.remove_sheet(ei);
    }

    // Rename matched sheets from temp names to final `target_name`, and create new sheets
    for (di, d) in desired.iter().enumerate() {
        if let Some(tmp) = temp_name_for_desired.get(&di) {
            if let Ok(ws) = wb.sheet_by_name_mut(tmp) {
                ws.set_name(&d.target_name);
            }
        } else if matched_existing[di].is_none() {
            let _ = wb.new_sheet(&d.target_name);
        }
    }

    // Reorder worksheets in place to match `sheetOrder`
    let order_index: HashMap<&str, usize> = desired
        .iter()
        .enumerate()
        .map(|(i, d)| (d.target_name.as_str(), i))
        .collect();
    wb.sheet_collection_mut().sort_by_key(|ws| {
        order_index
            .get(ws.name())
            .copied()
            .unwrap_or(usize::MAX)
    });

    // 2. Patch cells, styles, dimensions, merges, freeze panes, and plugin metadata per sheet
    let theme = wb.theme().clone();

    for d in &desired {
        let Ok(ws) = wb.sheet_by_name_mut(&d.target_name) else {
            continue;
        };

        let mut incoming_coords: HashSet<(u32, u32)> = HashSet::new();

        if let Some(cell_data) = d.data.get("cellData").and_then(|v| v.as_object()) {
            for (r_str, row_val) in cell_data {
                let Ok(r0) = r_str.parse::<u32>() else {
                    continue;
                };
                let Some(row_map) = row_val.as_object() else {
                    continue;
                };
                for (c_str, c_val) in row_map {
                    let Ok(c0) = c_str.parse::<u32>() else {
                        continue;
                    };
                    let Some(c_obj) = c_val.as_object() else {
                        continue;
                    };
                    if c_obj.is_empty() {
                        continue;
                    }

                    let f_str = c_obj
                        .get("f")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let v_val = c_obj.get("v");
                    let t_val = c_obj.get("t").and_then(|v| v.as_u64());
                    let incoming_style = resolve_univer_cell_style(c_obj.get("s"), styles_table);

                    let has_value = v_val.is_some_and(|v| !v.is_null());
                    if f_str.is_none() && !has_value && incoming_style.is_none() {
                        continue;
                    }

                    let coord = (c0 + 1, r0 + 1);
                    incoming_coords.insert(coord);

                    let existing_style_json = ws
                        .cell(coord)
                        .and_then(|c| umya_style_to_univer(c.style(), &theme));

                    {
                        let cell = ws.cell_mut(coord);
                        let cv = cell.cell_value_mut();

                        if let Some(formula) = f_str {
                            cv.set_formula(formula.trim_start_matches('='));
                            match v_val {
                                Some(Value::Number(n)) if t_val != Some(3) => {
                                    if let Some(f) = n.as_f64() {
                                        cv.set_formula_result_number(f);
                                    }
                                }
                                Some(Value::Bool(b)) => {
                                    cv.set_formula_result_bool(*b);
                                }
                                Some(Value::Number(n)) if t_val == Some(3) => {
                                    cv.set_formula_result_bool(n.as_i64().unwrap_or(0) != 0);
                                }
                                Some(Value::String(s)) => {
                                    cv.set_formula_result_string(s);
                                }
                                _ => {}
                            }
                        } else {
                            cv.remove_formula();
                            if t_val == Some(3) {
                                let b = match v_val {
                                    Some(Value::Bool(b)) => *b,
                                    Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
                                    Some(Value::String(s)) => s.eq_ignore_ascii_case("true") || s == "1",
                                    _ => false,
                                };
                                cv.set_value_bool(b);
                            } else if t_val == Some(4) {
                                let s = match v_val {
                                    Some(Value::String(s)) => s.clone(),
                                    Some(other) => other.to_string(),
                                    None => String::new(),
                                };
                                cv.set_value_string(s);
                            } else {
                                match v_val {
                                    Some(Value::Number(n)) => {
                                        if let Some(f) = n.as_f64() {
                                            cv.set_value_number(f);
                                        }
                                    }
                                    Some(Value::Bool(b)) => {
                                        cv.set_value_bool(*b);
                                    }
                                    Some(Value::String(s)) => {
                                        if t_val == Some(2) {
                                            if let Ok(f) = s.parse::<f64>() {
                                                cv.set_value_number(f);
                                            } else {
                                                cv.set_value_string(s);
                                            }
                                        } else {
                                            cv.set_value_string(s);
                                        }
                                    }
                                    _ => {
                                        cv.set_blank();
                                    }
                                }
                            }
                        }
                    }

                    // Surgical style update: leave untouched cells' existing Excel styles intact!
                    if let Some(in_style) = incoming_style {
                        if existing_style_json.as_ref() != Some(&in_style) {
                            apply_univer_style_to_umya(ws.style_mut(coord), &in_style);
                        }
                    }
                }
            }
        }

        // Remove cells that were cleared/deleted in Univer
        let stale_coords: Vec<(u32, u32)> = ws
            .cells()
            .iter()
            .map(|c| (c.coordinate().col_num(), c.coordinate().row_num()))
            .filter(|coord| !incoming_coords.contains(coord))
            .collect();
        for coord in stale_coords {
            ws.remove_cell(coord);
        }

        // Column dimensions
        if let Some(col_data) = d.data.get("columnData").and_then(|v| v.as_object()) {
            for (c_str, cd_val) in col_data {
                let Ok(c0) = c_str.parse::<u32>() else {
                    continue;
                };
                let Some(cd) = cd_val.as_object() else {
                    continue;
                };
                let col_dim = ws.column_dimension_by_number_mut(c0 + 1);
                if let Some(w_px) = cd.get("w").and_then(|v| v.as_f64()).filter(|&w| w > 0.0) {
                    let excel_chars = ((w_px - 5.0) / 7.0).max(1.0);
                    col_dim.set_width(excel_chars);
                }
                if let Some(hd) = cd.get("hd").and_then(|v| v.as_u64()) {
                    col_dim.set_hidden(hd != 0);
                }
            }
        }

        // Row dimensions
        if let Some(row_data) = d.data.get("rowData").and_then(|v| v.as_object()) {
            for (r_str, rd_val) in row_data {
                let Ok(r0) = r_str.parse::<u32>() else {
                    continue;
                };
                let Some(rd) = rd_val.as_object() else {
                    continue;
                };
                let row_dim = ws.row_dimension_mut(r0 + 1);
                if let Some(h_px) = rd.get("h").and_then(|v| v.as_f64()).filter(|&h| h > 0.0) {
                    row_dim.set_height(h_px * 72.0 / 96.0);
                    row_dim.set_custom_height(true);
                }
                if let Some(hd) = rd.get("hd").and_then(|v| v.as_u64()) {
                    row_dim.set_hidden(hd != 0);
                }
            }
        }

        // Merge cells
        if let Some(merges) = d.data.get("mergeData").and_then(|v| v.as_array()) {
            ws.merge_cells_mut().clear();
            for m in merges {
                if let Some(a1) = a1_range_from_univer_irange(m) {
                    ws.add_merge_cells(a1);
                }
            }
        }

        // Freeze panes & gridlines
        let show_grid = d
            .data
            .get("showGridlines")
            .and_then(|v| v.as_u64())
            .map(|n| n != 0);
        let freeze_vals = d.data.get("freeze").map(|f| {
            let xs = f.get("xSplit").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u32;
            let ys = f.get("ySplit").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u32;
            (xs, ys)
        });
        if show_grid.is_some() || freeze_vals.is_some() {
            let sv_list = ws.sheet_views_mut().sheet_view_list_mut();
            if sv_list.is_empty() {
                sv_list.push(umya::SheetView::default());
            }
            let view = &mut sv_list[0];
            if let Some(sg) = show_grid {
                view.set_show_grid_lines(sg);
            }
            if let Some((xs, ys)) = freeze_vals {
                if xs > 0 || ys > 0 {
                    let mut pane = umya::Pane::default();
                    pane.set_horizontal_split(xs as f64);
                    pane.set_vertical_split(ys as f64);
                    pane.set_state(umya::PaneStateValues::Frozen);
                    let mut tl = umya::Coordinate::default();
                    tl.set_col_num(xs + 1);
                    tl.set_row_num(ys + 1);
                    pane.set_top_left_cell(tl);
                    view.set_pane(pane);
                }
            }
        }

        // Tab color
        if let Some(tc) = d
            .data
            .get("tabColor")
            .and_then(|v| v.as_str())
            .map(str::trim)
        {
            if tc.is_empty() {
                ws.remove_tab_color();
            } else if let Some(argb) = hex_to_argb8(tc) {
                ws.tab_color_mut().set_argb(argb);
            }
        }

        // Plugin: AutoFilter
        if let Some(af_map) = plugin_maps
            .get("SHEET_FILTER_PLUGIN")
            .and_then(|v| v.as_object())
        {
            if let Some(af_entry) = af_map.get(&d.id) {
                let ref_str = af_entry
                    .get("ref")
                    .and_then(|r| {
                        r.as_str()
                            .map(String::from)
                            .or_else(|| a1_range_from_univer_irange(r))
                    });
                if let Some(rs) = ref_str.filter(|s| !s.is_empty()) {
                    ws.set_auto_filter(rs);
                }
            }
        }

        // Plugin: Notes / Comments
        if let Some(notes_map) = plugin_maps
            .get("SHEET_NOTE_PLUGIN")
            .and_then(|v| v.as_object())
        {
            if let Some(sheet_notes) = notes_map.get(&d.id).and_then(|v| v.as_object()) {
                ws.comments_mut().clear();
                for (r_str, cols_val) in sheet_notes {
                    let Ok(r0) = r_str.parse::<u32>() else {
                        continue;
                    };
                    let Some(cols_map) = cols_val.as_object() else {
                        continue;
                    };
                    for (c_str, note_val) in cols_map {
                        let Ok(c0) = c_str.parse::<u32>() else {
                            continue;
                        };
                        let note_text = note_val
                            .get("note")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim();
                        if note_text.is_empty() {
                            continue;
                        }
                        let mut comment = umya::Comment::default();
                        comment.new_comment((c0 + 1, r0 + 1));
                        comment.set_author("Byndery");
                        comment.set_text_string(note_text);
                        ws.add_comments(comment);
                    }
                }
            }
        }

        // Plugin: Data Validations
        if let Some(dv_map) = plugin_maps
            .get("SHEET_DATA_VALIDATION_PLUGIN")
            .and_then(|v| v.as_object())
        {
            if let Some(rules) = dv_map.get(&d.id).and_then(|v| v.as_array()) {
                let mut dvs = umya::DataValidations::default();
                for r in rules {
                    use umya::DataValidationOperatorValues as Op;
                    use umya::DataValidationValues as DvType;
                    let Some(kind) = r.get("type").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let dv_type = match kind {
                        "list" => DvType::List,
                        "whole" => DvType::Whole,
                        "decimal" => DvType::Decimal,
                        "date" => DvType::Date,
                        "textLength" => DvType::TextLength,
                        "custom" => DvType::Custom,
                        _ => continue,
                    };
                    let sqref = r
                        .get("ranges")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(a1_range_from_univer_irange)
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .unwrap_or_default();
                    if sqref.is_empty() {
                        continue;
                    }
                    let mut dv = umya::DataValidation::default();
                    dv.set_type(dv_type);
                    if let Some(op) = r.get("operator").and_then(|v| v.as_str()) {
                        let op_val = match op {
                            "between" => Op::Between,
                            "notBetween" => Op::NotBetween,
                            "equal" => Op::Equal,
                            "notEqual" => Op::NotEqual,
                            "greaterThan" => Op::GreaterThan,
                            "greaterThanOrEqual" => Op::GreaterThanOrEqual,
                            "lessThan" => Op::LessThan,
                            "lessThanOrEqual" => Op::LessThanOrEqual,
                            _ => Op::Between,
                        };
                        dv.set_operator(op_val);
                    }
                    if let Some(ab) = r.get("allowBlank").and_then(|v| v.as_bool()) {
                        dv.set_allow_blank(ab);
                    }
                    if let Some(f1) = r.get("formula1").and_then(|v| v.as_str()) {
                        if kind == "list" && !f1.starts_with('=') && !f1.starts_with('"') {
                            dv.set_formula1(format!("\"{f1}\""));
                        } else {
                            dv.set_formula1(f1);
                        }
                    }
                    if let Some(f2) = r.get("formula2").and_then(|v| v.as_str()) {
                        dv.set_formula2(f2);
                    }
                    let mut seq = umya::SequenceOfReferences::default();
                    seq.set_sqref(sqref);
                    dv.set_sequence_of_references(seq);
                    dvs.add_data_validation_list(dv);
                }
                if !dvs.data_validation_list().is_empty() {
                    ws.set_data_validations(dvs);
                }
            }
        }

        // Plugin: Hyperlinks
        if let Some(hl_map) = plugin_maps
            .get("SHEET_HYPER_LINK_PLUGIN")
            .and_then(|v| v.as_object())
        {
            if let Some(links) = hl_map.get(&d.id).and_then(|v| v.as_array()) {
                for l in links {
                    if let (Some(r0), Some(c0), Some(url)) = (
                        l.get("row").and_then(|v| v.as_u64()),
                        l.get("column").and_then(|v| v.as_u64()),
                        l.get("payload").and_then(|v| v.as_str()),
                    ) {
                        if !url.trim().is_empty() {
                            ws.cell_mut((c0 as u32 + 1, r0 as u32 + 1))
                                .hyperlink_mut()
                                .set_url(url);
                        }
                    }
                }
            }
        }
    }

    if strip_macros {
        wb.remove_macros_code();
        wb.remove_jsa_macros_code();
    }

    let mut out = Vec::new();
    umya::writer::xlsx::write_writer(&wb, &mut out)
        .map_err(|e| format!("Failed to serialize workbook to .xlsx: {e}"))?;
    Ok(out)
}

fn resolve_univer_cell_style(
    s_field: Option<&Value>,
    styles_table: Option<&Map<String, Value>>,
) -> Option<Value> {
    match s_field? {
        Value::String(id) => styles_table.and_then(|tbl| tbl.get(id)).cloned(),
        Value::Object(obj) if !obj.is_empty() => Some(Value::Object(obj.clone())),
        _ => None,
    }
}

/// Saves a Univer `IWorkbookData` JSON snapshot to `path` atomically.
/// When `original_path` (or existing `path`) is `.xlsx`/`.xlsm`, performs a
/// surgical `umya-spreadsheet` patch preserving drawings, charts, print setup,
/// and `.xlsm` `vbaProject.bin`.
pub fn save_univer(
    path: &str,
    original_path: Option<&str>,
    snapshot_json: &str,
) -> Result<BinaryWriteResult, String> {
    let base_candidate = original_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let p = native(path);
            p.is_file().then_some(path)
        });

    let orig_bytes = match base_candidate {
        Some(base) => {
            let ext = Path::new(base)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if matches!(ext.as_str(), "xlsx" | "xlsm") && native(base).is_file() {
                Some(read_bytes(base)?)
            } else {
                None
            }
        }
        None => None,
    };

    let target_ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let strip_macros = target_ext != "xlsm";

    let out_bytes = patch_xlsx_from_univer_inner(orig_bytes.as_deref(), snapshot_json, strip_macros)?;
    let sig = byte_signature(&out_bytes);
    let mtime = write_bytes(path, &out_bytes, true)?;
    Ok(BinaryWriteResult {
        mtime,
        size: out_bytes.len() as u64,
        sig: Some(sig),
    })
}

// ── OOXML Fidelity Inspectors (.docx, .pptx, .xlsx/.xlsm + legacy/ODF) ─────

fn read_zip_entry_string(archive: &mut zip::ZipArchive<Cursor<&[u8]>>, name: &str, cap: usize) -> Option<String> {
    let mut entry = archive.by_name(name).ok()?;
    let mut buf = Vec::new();
    (&mut entry).take(cap as u64).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn has_non_separator_notes(xml: &str, tag_prefix: &str) -> bool {
    let mut rest = xml;
    while let Some(pos) = rest.find(tag_prefix) {
        rest = &rest[pos + tag_prefix.len()..];
        let Some(gt) = rest.find('>') else { break };
        let attrs = &rest[..gt];
        if let Some(id_val) = extract_xml_attr(attrs, "w:id") {
            let id_trim = id_val.trim();
            if id_trim != "-1" && id_trim != "0" && !id_trim.is_empty() {
                return true;
            }
        }
        rest = &rest[gt + 1..];
    }
    false
}

fn has_non_empty_wt_text(xml: &str) -> bool {
    let mut rest = xml;
    while let Some(pos) = rest.find("<w:t") {
        rest = &rest[pos + 4..];
        let Some(gt) = rest.find('>') else { break };
        let after = &rest[gt + 1..];
        if let Some(end) = after.find("</w:t>") {
            if !after[..end].trim().is_empty() {
                return true;
            }
            rest = &after[end + 6..];
        } else {
            break;
        }
    }
    false
}

#[derive(Default)]
struct DocxXmlScan {
    doc_xml_bytes: u64,
    table_count: usize,
    table_cell_count: usize,
    section_count: usize,
    has_track_changes: bool,
    has_math: bool,
    has_toc_field: bool,
    has_sdt: bool,
    has_shape: bool,
}

#[inline]
fn is_xml_tag_boundary(b: u8) -> bool {
    matches!(b, b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/')
}

/// Streams `word/document.xml` in 64 KiB overlapping chunks with zero large
/// allocations so even 64+ MB Chinese engineering `.docx` files scan in <50 ms.
fn scan_docx_document_xml<R: Read>(mut reader: R, declared_size: u64) -> DocxXmlScan {
    const CHUNK_SIZE: usize = 64 * 1024;
    const OVERLAP: usize = 32;

    let mut scan = DocxXmlScan {
        doc_xml_bytes: declared_size,
        ..Default::default()
    };
    let mut actual_bytes: u64 = 0;
    let mut has_field_tag = false;
    let mut has_toc_kw = false;

    let mut buf = vec![0u8; CHUNK_SIZE + OVERLAP];
    let mut carry = 0usize;

    loop {
        let mut read_total = 0usize;
        let mut hit_eof = false;
        while carry + read_total < buf.len() {
            match reader.read(&mut buf[carry + read_total..]) {
                Ok(0) => {
                    hit_eof = true;
                    break;
                }
                Ok(n) => {
                    read_total += n;
                    actual_bytes += n as u64;
                }
                Err(_) => {
                    hit_eof = true;
                    break;
                }
            }
        }

        let total = carry + read_total;
        if total == 0 {
            break;
        }
        let limit = if hit_eof {
            total
        } else {
            total.saturating_sub(OVERLAP)
        };

        let mut i = 0usize;
        while i < limit {
            let b = buf[i];
            if b == b'<' {
                let tail = &buf[i + 1..total];
                if tail.starts_with(b"w:") {
                    let after_w = &tail[2..];
                    if after_w.starts_with(b"tc")
                        && after_w.get(2).copied().is_some_and(is_xml_tag_boundary)
                    {
                        scan.table_cell_count += 1;
                    } else if after_w.starts_with(b"tbl")
                        && after_w.get(3).copied().is_some_and(is_xml_tag_boundary)
                    {
                        scan.table_count += 1;
                    } else if after_w.starts_with(b"sectPr")
                        && after_w.get(6).copied().is_some_and(is_xml_tag_boundary)
                    {
                        scan.section_count += 1;
                    } else if !scan.has_track_changes
                        && ((after_w.starts_with(b"ins")
                            && after_w.get(3).copied().is_some_and(is_xml_tag_boundary))
                            || (after_w.starts_with(b"del")
                                && after_w.get(3).copied().is_some_and(is_xml_tag_boundary))
                            || after_w.starts_with(b"moveFrom")
                            || after_w.starts_with(b"moveTo")
                            || after_w.starts_with(b"rPrChange")
                            || after_w.starts_with(b"pPrChange"))
                    {
                        scan.has_track_changes = true;
                    } else if !has_field_tag
                        && (after_w.starts_with(b"instrText") || after_w.starts_with(b"fldSimple"))
                    {
                        has_field_tag = true;
                    } else if !scan.has_sdt && after_w.starts_with(b"sdt") {
                        scan.has_sdt = true;
                    }
                } else if !scan.has_math && tail.starts_with(b"m:oMath") {
                    scan.has_math = true;
                } else if !scan.has_shape
                    && (tail.starts_with(b"wps:wsp") || tail.starts_with(b"v:shape"))
                {
                    scan.has_shape = true;
                }
            } else if !has_toc_kw
                && ((b == b'T' && buf[i..total].starts_with(b"TOC "))
                    || (b == b'P' && buf[i..total].starts_with(b"PAGEREF ")))
            {
                has_toc_kw = true;
            }
            i += 1;
        }

        if hit_eof {
            break;
        }
        let remain = total - limit;
        buf.copy_within(limit..total, 0);
        carry = remain;
    }

    if actual_bytes > scan.doc_xml_bytes {
        scan.doc_xml_bytes = actual_bytes;
    }
    scan.has_toc_field = has_field_tag && has_toc_kw;
    scan
}

/// Inspects a `.docx` / `.docm` / `.dotx` / `.dotm` archive in memory for
/// features that cannot be round-tripped losslessly through HTML-based editors,
/// plus streaming complexity metrics (`docXmlBytes`, tables, cells, headers/footers, sections).
pub fn inspect_docx_fidelity(bytes: &[u8]) -> OfficeFidelityReport {
    let mut warnings = Vec::new();
    let mut has_macros = false;

    let Ok(mut archive) = zip::ZipArchive::new(Cursor::new(bytes)) else {
        return OfficeFidelityReport {
            ext: "docx".into(),
            warnings: vec!["Document archive could not be parsed as OOXML.".into()],
            has_macros: false,
            lossy_round_trip: true,
            recommended_save_ext: None,
            ..Default::default()
        };
    };

    let mut entry_names: Vec<String> = Vec::with_capacity(archive.len());
    for i in 0..archive.len() {
        if let Ok(e) = archive.by_index_raw(i) {
            if let Ok(name) = e.name() {
                entry_names.push(name.to_string());
            }
        }
    }

    let mut has_diagrams = false;
    let mut has_charts = false;
    let mut header_footer_names = Vec::new();

    for name in &entry_names {
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("word/diagrams/") {
            has_diagrams = true;
        } else if lower.starts_with("word/charts/") {
            has_charts = true;
        } else if lower == "word/vbaproject.bin" {
            has_macros = true;
        } else if (lower.starts_with("word/header") || lower.starts_with("word/footer"))
            && lower.ends_with(".xml")
        {
            header_footer_names.push(name.clone());
        }
    }

    let header_footer_count = header_footer_names.len();

    if let Some(comments_xml) = read_zip_entry_string(&mut archive, "word/comments.xml", 4 * 1024 * 1024) {
        if comments_xml.contains("<w:comment ") || comments_xml.contains("<w:comment>") {
            warnings.push("Comments".into());
        }
    }
    if has_diagrams {
        warnings.push("SmartArt diagrams".into());
    }
    if has_charts {
        warnings.push("Embedded charts".into());
    }
    let has_footnotes = read_zip_entry_string(&mut archive, "word/footnotes.xml", 4 * 1024 * 1024)
        .is_some_and(|x| has_non_separator_notes(&x, "<w:footnote "));
    let has_endnotes = read_zip_entry_string(&mut archive, "word/endnotes.xml", 4 * 1024 * 1024)
        .is_some_and(|x| has_non_separator_notes(&x, "<w:endnote "));
    if has_footnotes || has_endnotes {
        warnings.push("Footnotes / Endnotes".into());
    }
    if has_macros {
        warnings.push("VBA macros".into());
    }
    if header_footer_names.iter().any(|name| {
        read_zip_entry_string(&mut archive, name, 2 * 1024 * 1024)
            .is_some_and(|xml| has_non_empty_wt_text(&xml))
    }) {
        warnings.push("Headers / Footers".into());
    }

    let xml_scan = match archive.by_name("word/document.xml") {
        Ok(entry) => {
            let declared = entry.size();
            scan_docx_document_xml(entry, declared)
        }
        Err(_) => DocxXmlScan::default(),
    };

    if xml_scan.has_track_changes {
        warnings.push("Track Changes (revisions)".into());
    }
    if xml_scan.has_math {
        warnings.push("Word OMML math equations".into());
    }
    if xml_scan.has_toc_field {
        warnings.push("Dynamic TOC / Word fields".into());
    }
    if xml_scan.has_sdt {
        warnings.push("Content controls / form fields".into());
    }
    if xml_scan.has_shape {
        warnings.push("Floating shapes / text boxes".into());
    }

    let lossy_round_trip = !warnings.is_empty();
    let recommended_save_ext = has_macros.then(|| "docx".to_string());
    let is_complex_for_html_editor = xml_scan.doc_xml_bytes > 2_000_000
        || xml_scan.table_cell_count > 5_000
        || header_footer_count > 2
        || xml_scan.section_count > 2
        || xml_scan.has_track_changes;

    let watermark_count = Some(inspect_ooxml_watermarks_bytes(bytes, "docx"));

    OfficeFidelityReport {
        ext: "docx".into(),
        warnings,
        has_macros,
        lossy_round_trip,
        recommended_save_ext,
        doc_xml_bytes: xml_scan.doc_xml_bytes,
        table_count: xml_scan.table_count,
        table_cell_count: xml_scan.table_cell_count,
        header_footer_count,
        section_count: xml_scan.section_count,
        is_complex_for_html_editor,
        watermark_count,
    }
}

/// Inspects a `.pptx` / `.pptm` / `.ppsx` / `.potx` archive in memory for
/// features that are flattened or stripped during PPTist JSON <-> PptxGenJS round-trips.
pub fn inspect_pptx_fidelity(bytes: &[u8]) -> OfficeFidelityReport {
    let mut warnings = Vec::new();
    let mut has_macros = false;

    let Ok(mut archive) = zip::ZipArchive::new(Cursor::new(bytes)) else {
        return OfficeFidelityReport {
            ext: "pptx".into(),
            warnings: vec!["Presentation archive could not be parsed as OOXML.".into()],
            has_macros: false,
            lossy_round_trip: true,
            recommended_save_ext: None,
            ..Default::default()
        };
    };

    let mut entry_names: Vec<String> = Vec::with_capacity(archive.len());
    for i in 0..archive.len() {
        if let Ok(e) = archive.by_index_raw(i) {
            if let Ok(name) = e.name() {
                entry_names.push(name.to_string());
            }
        }
    }

    let mut has_smartart = false;
    let mut slide_masters = 0usize;
    let mut slide_layouts = 0usize;
    let mut has_embedded_xlsx = false;
    let mut has_ole_embed = false;
    let mut has_av_media = false;
    let mut has_comments = false;
    let mut has_embedded_fonts = false;
    let mut slide_entries = Vec::new();
    let mut chart_entries = Vec::new();

    for name in &entry_names {
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("ppt/diagrams/") && lower.ends_with(".xml") {
            has_smartart = true;
        } else if lower.starts_with("ppt/slidemasters/slidemaster") && lower.ends_with(".xml") {
            slide_masters += 1;
        } else if lower.starts_with("ppt/slidelayouts/slidelayout") && lower.ends_with(".xml") {
            slide_layouts += 1;
        } else if lower.starts_with("ppt/embeddings/") {
            if lower.ends_with(".xlsx") || lower.ends_with(".xlsm") {
                has_embedded_xlsx = true;
            } else if lower.ends_with(".bin") || lower.ends_with(".docx") {
                has_ole_embed = true;
            }
        } else if lower.starts_with("ppt/media/") {
            let ext = lower.rsplit('.').next().unwrap_or("");
            if matches!(ext, "mp4" | "mov" | "wmv" | "avi" | "mp3" | "wav" | "m4a" | "wma") {
                has_av_media = true;
            }
        } else if lower.starts_with("ppt/comments/") && lower.ends_with(".xml") {
            has_comments = true;
        } else if lower == "ppt/vbaproject.bin" {
            has_macros = true;
        } else if lower.starts_with("ppt/fonts/") && lower.ends_with(".fntdata") {
            has_embedded_fonts = true;
        } else if lower.starts_with("ppt/slides/slide") && lower.ends_with(".xml") {
            slide_entries.push(name.clone());
        } else if lower.starts_with("ppt/charts/chart") && lower.ends_with(".xml") {
            chart_entries.push(name.clone());
        }
    }

    let mut has_anim_or_trans = false;
    let mut has_math = false;
    let mut has_grad_bg = false;

    for sname in &slide_entries {
        if let Some(xml) = read_zip_entry_string(&mut archive, sname, 4 * 1024 * 1024) {
            if !has_anim_or_trans && (xml.contains("<p:timing") || xml.contains("<p:transition")) {
                has_anim_or_trans = true;
            }
            if !has_math && (xml.contains("<a14:m") || xml.contains("<m:oMath")) {
                has_math = true;
            }
            if !has_grad_bg {
                if let Some(bg_start) = xml.find("<p:bg") {
                    if let Some(bg_rel_end) = xml[bg_start..].find("</p:bg>") {
                        if xml[bg_start..bg_start + bg_rel_end].contains("<a:gradFill") {
                            has_grad_bg = true;
                        }
                    }
                }
            }
        }
    }

    let mut has_3d_or_combo_chart = false;
    for cname in &chart_entries {
        if let Some(xml) = read_zip_entry_string(&mut archive, cname, 2 * 1024 * 1024) {
            if xml.contains("<c:bar3DChart")
                || xml.contains("<c:pie3DChart")
                || xml.contains("<c:surfaceChart")
                || xml.contains("<c:line3DChart")
                || xml.contains("<c:area3DChart")
            {
                has_3d_or_combo_chart = true;
                break;
            }
        }
    }

    if has_smartart {
        warnings.push("SmartArt diagrams".into());
    }
    if has_anim_or_trans {
        warnings.push("Animations & transitions".into());
    }
    if slide_masters > 1 || slide_layouts > 11 {
        warnings.push("Custom Slide Masters / Layouts".into());
    }
    if has_embedded_xlsx || has_3d_or_combo_chart {
        warnings.push("Embedded Excel / 3D charts".into());
    }
    if has_av_media {
        warnings.push("Embedded audio / video media".into());
    }
    if has_math {
        warnings.push("Native math equations".into());
    }
    if has_comments {
        warnings.push("Slide comments".into());
    }
    if has_macros {
        warnings.push("VBA macros".into());
    }
    if has_ole_embed {
        warnings.push("Embedded OLE objects".into());
    }
    if has_embedded_fonts {
        warnings.push("Embedded fonts".into());
    }
    if has_grad_bg {
        warnings.push("Gradient slide backgrounds".into());
    }

    let lossy_round_trip = !warnings.is_empty();
    let recommended_save_ext = has_macros.then(|| "pptx".to_string());
    let watermark_count = Some(inspect_ooxml_watermarks_bytes(bytes, "pptx"));

    OfficeFidelityReport {
        ext: "pptx".into(),
        warnings,
        has_macros,
        lossy_round_trip,
        recommended_save_ext,
        watermark_count,
        ..Default::default()
    }
}

pub fn inspect_xlsx_fidelity(bytes: &[u8], ext: &str) -> OfficeFidelityReport {
    let (
        has_macros,
        chart_parts,
        has_pivots,
        has_slicers,
        has_timelines,
        has_activex,
        has_external_links,
    ) = scan_xlsx_zip_parts(bytes);

    let mut warnings = Vec::new();
    if chart_parts > 0 {
        warnings.push(format!(
            "Contains {chart_parts} chart(s) — preserved intact on save (not rendered in editor)."
        ));
    }
    if has_macros {
        warnings.push(
            "Contains VBA macros — preserved intact on .xlsm save (macros do not execute in editor).".into(),
        );
    }
    if has_pivots {
        warnings.push(
            "Contains PivotTable(s) — PivotTable caches may require refresh in desktop Excel after editing source cells.".into(),
        );
    }
    if has_slicers || has_timelines {
        warnings.push("Contains Slicers or Timelines — preserved on save.".into());
    }
    if has_activex {
        warnings.push("Contains ActiveX controls — preserved on save.".into());
    }
    if has_external_links {
        warnings.push("Contains external workbook links — cached values shown.".into());
    }

    let watermark_count = Some(inspect_ooxml_watermarks_bytes(bytes, ext));

    OfficeFidelityReport {
        ext: ext.to_string(),
        warnings,
        has_macros,
        lossy_round_trip: false,
        recommended_save_ext: None,
        watermark_count,
        ..Default::default()
    }
}

// ── Embedded OOXML Watermark Detection & Lossless Stripping ────────────────

pub const MAX_WATERMARK_STRIP_BYTES: u64 = 64 * 1024 * 1024;

pub fn is_ooxml_watermark_ext(ext: &str) -> bool {
    matches!(
        ext.trim_start_matches('.').to_ascii_lowercase().as_str(),
        "docx" | "docm" | "dotx" | "dotm" | "xlsx" | "xlsm" | "pptx" | "pptm" | "ppsx" | "potx"
    )
}

fn feishu_app_id_regex() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?i)\bcli_[0-9a-f]{12,24}\b").expect("feishu cli regex"))
}

fn has_feishu_watermark_id(xml: &str) -> bool {
    feishu_app_id_regex().is_match(xml)
}

fn contains_ascii_ci(haystack: &str, needle_lower: &str) -> bool {
    let hb = haystack.as_bytes();
    let nb = needle_lower.as_bytes();
    if nb.is_empty() || hb.len() < nb.len() {
        return false;
    }
    hb.windows(nb.len()).any(|w| {
        w.iter()
            .zip(nb.iter())
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
    })
}

/// Scans past an XML tag starting at `start` (where `bytes[start] == b'<'`),
/// respecting single- and double-quoted attribute values.
/// Returns `(end_exclusive, is_self_closing)`.
fn scan_xml_tag_end(bytes: &[u8], start: usize) -> Option<(usize, bool)> {
    let mut i = start + 1;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = b;
            i += 1;
            continue;
        }
        if b == b'>' {
            let mut prev = i;
            while prev > start + 1 && bytes[prev - 1].is_ascii_whitespace() {
                prev -= 1;
            }
            let self_closing = prev > start + 1 && bytes[prev - 1] == b'/';
            return Some((i + 1, self_closing));
        }
        i += 1;
    }
    None
}

fn skip_special_xml_construct(bytes: &[u8], pos: usize) -> Option<usize> {
    let tail = &bytes[pos..];
    if tail.starts_with(b"<!--") {
        let rel = tail[4..].windows(3).position(|w| w == b"-->")?;
        return Some(pos + 4 + rel + 3);
    }
    if tail.starts_with(b"<![CDATA[") {
        let rel = tail[9..].windows(3).position(|w| w == b"]]>")?;
        return Some(pos + 9 + rel + 3);
    }
    if tail.starts_with(b"<?") {
        let rel = tail[2..].windows(2).position(|w| w == b"?>")?;
        return Some(pos + 2 + rel + 2);
    }
    None
}

fn matches_open_tag_at(bytes: &[u8], pos: usize, tag_bytes: &[u8]) -> bool {
    if pos + 1 + tag_bytes.len() >= bytes.len() || bytes[pos] != b'<' {
        return false;
    }
    if &bytes[pos + 1..pos + 1 + tag_bytes.len()] != tag_bytes {
        return false;
    }
    is_xml_tag_boundary(bytes[pos + 1 + tag_bytes.len()])
}

fn matches_close_tag_at(bytes: &[u8], pos: usize, tag_bytes: &[u8]) -> Option<usize> {
    if pos + 2 + tag_bytes.len() >= bytes.len()
        || bytes[pos] != b'<'
        || bytes[pos + 1] != b'/'
        || &bytes[pos + 2..pos + 2 + tag_bytes.len()] != tag_bytes
    {
        return None;
    }
    let mut i = pos + 2 + tag_bytes.len();
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'>' {
        Some(i + 1)
    } else {
        None
    }
}

/// Balanced XML block remover supporting self-closing tags, quoted `>` / `/>`
/// inside attributes, XML comments/CDATA, and nested tags of the same `tag_name`.
pub fn remove_matching_xml_blocks<F>(xml: &str, tag_name: &str, mut predicate: F) -> (String, usize)
where
    F: FnMut(&str) -> bool,
{
    remove_matching_xml_blocks_inner(xml, tag_name.as_bytes(), &mut predicate)
}

fn remove_matching_xml_blocks_inner<F>(
    xml: &str,
    tag_bytes: &[u8],
    predicate: &mut F,
) -> (String, usize)
where
    F: FnMut(&str) -> bool,
{
    let bytes = xml.as_bytes();
    let mut out = String::with_capacity(xml.len());
    let mut removed = 0usize;
    let mut last_copy = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if let Some(next_i) = skip_special_xml_construct(bytes, i) {
            i = next_i;
            continue;
        }
        if !matches_open_tag_at(bytes, i, tag_bytes) {
            i += 1;
            continue;
        }

        let block_start = i;
        let Some((open_end, self_closing)) = scan_xml_tag_end(bytes, block_start) else {
            break;
        };

        if self_closing {
            let candidate = &xml[block_start..open_end];
            if predicate(candidate) {
                out.push_str(&xml[last_copy..block_start]);
                last_copy = open_end;
                removed += 1;
            }
            i = open_end;
            continue;
        }

        // Find the balanced closing `</tag_name>` while tracking nested `<tag_name>`.
        let mut depth = 1usize;
        let mut has_nested_same_tag = false;
        let mut cursor = open_end;
        let mut matched_close: Option<(usize, usize)> = None;

        while cursor < bytes.len() {
            if bytes[cursor] != b'<' {
                cursor += 1;
                continue;
            }
            if let Some(next_c) = skip_special_xml_construct(bytes, cursor) {
                cursor = next_c;
                continue;
            }
            if let Some(close_end) = matches_close_tag_at(bytes, cursor, tag_bytes) {
                depth -= 1;
                if depth == 0 {
                    matched_close = Some((cursor, close_end));
                    break;
                }
                cursor = close_end;
                continue;
            }
            if matches_open_tag_at(bytes, cursor, tag_bytes) {
                let Some((nested_open_end, nested_self)) = scan_xml_tag_end(bytes, cursor) else {
                    break;
                };
                has_nested_same_tag = true;
                if !nested_self {
                    depth += 1;
                }
                cursor = nested_open_end;
                continue;
            }
            // Skip past other opening/closing tags cleanly so quoted `>` in unrelated tags never confuses us.
            if let Some((other_end, _)) = scan_xml_tag_end(bytes, cursor) {
                cursor = other_end;
            } else {
                break;
            }
        }

        let Some((close_start, close_end)) = matched_close else {
            break;
        };

        if has_nested_same_tag {
            let inner = &xml[open_end..close_start];
            let (clean_inner, inner_removed) =
                remove_matching_xml_blocks_inner(inner, tag_bytes, predicate);
            let rebuilt = format!(
                "{}{}{}",
                &xml[block_start..open_end],
                clean_inner,
                &xml[close_start..close_end]
            );
            if predicate(&rebuilt) {
                out.push_str(&xml[last_copy..block_start]);
                last_copy = close_end;
                removed += inner_removed.max(1);
            } else if inner_removed > 0 {
                out.push_str(&xml[last_copy..block_start]);
                out.push_str(&rebuilt);
                last_copy = close_end;
                removed += inner_removed;
            }
        } else {
            let candidate = &xml[block_start..close_end];
            if predicate(candidate) {
                out.push_str(&xml[last_copy..block_start]);
                last_copy = close_end;
                removed += 1;
            }
        }

        i = close_end;
    }

    if removed == 0 {
        (xml.to_string(), 0)
    } else {
        out.push_str(&xml[last_copy..]);
        (out, removed)
    }
}

fn is_word_sdt_watermark(block: &str) -> bool {
    let inspect_slice = if let Some(pos) = find_tag_start(block, "<w:sdtContent") {
        &block[..pos]
    } else {
        block
    };
    contains_ascii_ci(inspect_slice, "docpartgallery")
        && contains_ascii_ci(inspect_slice, "watermarks")
}

fn vml_style_has_centered_pos(lower: &str) -> bool {
    let compact: String = lower.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    compact.contains("mso-position-horizontal:center")
        && compact.contains("mso-position-vertical:center")
}

fn is_word_header_pict_watermark(block: &str) -> bool {
    if contains_ascii_ci(block, "powerpluswatermarkobject")
        || contains_ascii_ci(block, "wordpicturewatermark")
        || contains_ascii_ci(block, "watermark")
        || has_feishu_watermark_id(block)
        || contains_ascii_ci(block, "<v:textpath")
    {
        return true;
    }
    let lower = block.to_ascii_lowercase();
    lower.contains("<v:shape")
        && (lower.contains("rotation:") || vml_style_has_centered_pos(&lower))
}

fn has_behind_doc_anchor(block: &str) -> bool {
    let mut offset = 0usize;
    while let Some(rel) = block[offset..].find("<wp:anchor") {
        let start = offset + rel;
        let bytes = block.as_bytes();
        if start + 10 < bytes.len() && is_xml_tag_boundary(bytes[start + 10]) {
            if let Some((end, _)) = scan_xml_tag_end(bytes, start) {
                let attrs = &block[start..end];
                if let Some(val) = extract_xml_attr(attrs, "behindDoc") {
                    let v = val.trim();
                    if v == "1" || v.eq_ignore_ascii_case("true") {
                        return true;
                    }
                }
                offset = end;
                continue;
            }
        }
        offset = start + 10;
    }
    false
}

fn has_nonzero_rot_attr(block: &str) -> bool {
    for quote in ['"', '\''] {
        let needle = format!("rot={quote}");
        let mut rest = block;
        while let Some(pos) = rest.find(&needle) {
            let after = &rest[pos + needle.len()..];
            if let Some(end) = after.find(quote) {
                let val = after[..end].trim();
                if !val.is_empty() && val != "0" {
                    return true;
                }
                rest = &after[end + 1..];
            } else {
                break;
            }
        }
    }
    false
}

fn has_large_extent_cx(block: &str, min_emu: u64) -> bool {
    for quote in ['"', '\''] {
        let needle = format!("cx={quote}");
        let mut rest = block;
        while let Some(pos) = rest.find(&needle) {
            let after = &rest[pos + needle.len()..];
            if let Some(end) = after.find(quote) {
                if let Ok(cx) = after[..end].trim().parse::<u64>() {
                    if cx >= min_emu {
                        return true;
                    }
                }
                rest = &after[end + 1..];
            } else {
                break;
            }
        }
    }
    false
}

fn is_word_header_drawing_watermark(block: &str) -> bool {
    // Never touch inline `<wp:inline>` small header logos unless explicitly watermark-tagged.
    let explicit = contains_ascii_ci(block, "powerpluswatermarkobject")
        || contains_ascii_ci(block, "wordpicturewatermark")
        || contains_ascii_ci(block, "watermark")
        || has_feishu_watermark_id(block);
    if explicit {
        return true;
    }
    if !has_behind_doc_anchor(block) {
        return false;
    }
    has_nonzero_rot_attr(block)
        || contains_ascii_ci(block, "<wp:align>center</wp:align>")
        || has_large_extent_cx(block, 2_500_000)
}

fn sanitize_word_header_xml(xml: &str) -> (String, usize) {
    let mut total = 0usize;
    let (s1, n1) = remove_matching_xml_blocks(xml, "w:sdt", is_word_sdt_watermark);
    total += n1;
    let (s2, n2) = remove_matching_xml_blocks(&s1, "w:pict", is_word_header_pict_watermark);
    total += n2;
    let (mut s3, n3) =
        remove_matching_xml_blocks(&s2, "w:drawing", is_word_header_drawing_watermark);
    total += n3;

    // Ensure `<w:hdr>` keeps at least one `<w:p/>` child if an SDT was its sole element.
    if total > 0
        && find_tag_start(&s3, "<w:p").is_none()
        && find_tag_start(&s3, "<w:tbl").is_none()
        && find_tag_start(&s3, "<w:sdt").is_none()
    {
        if let Some(close_pos) = s3.rfind("</w:hdr>") {
            s3.insert_str(close_pos, "<w:p/>");
        }
    }
    (s3, total)
}

fn sanitize_word_document_xml(xml: &str) -> (String, usize) {
    let mut total = 0usize;
    let (s1, n1) = remove_matching_xml_blocks(xml, "w:background", |b| {
        contains_ascii_ci(b, "<v:background") || contains_ascii_ci(b, "<v:fill")
    });
    total += n1;
    let (s2, n2) = remove_matching_xml_blocks(&s1, "w:pict", |b| {
        contains_ascii_ci(b, "powerpluswatermarkobject")
            || contains_ascii_ci(b, "wordpicturewatermark")
            || has_feishu_watermark_id(b)
    });
    total += n2;
    let (s3, n3) = remove_matching_xml_blocks(&s2, "w:drawing", |b| {
        contains_ascii_ci(b, "powerpluswatermarkobject")
            || contains_ascii_ci(b, "wordpicturewatermark")
            || (has_behind_doc_anchor(b) && has_feishu_watermark_id(b))
    });
    total += n3;
    (s3, total)
}

fn cnvpr_has_watermark_meta(block: &str) -> bool {
    for tag in ["<xdr:cNvPr", "<p:cNvPr", "<a:cNvPr", "<cNvPr", "<wp:docPr"] {
        let mut offset = 0usize;
        while let Some(rel) = block[offset..].find(tag) {
            let start = offset + rel;
            let bytes = block.as_bytes();
            let after_idx = start + tag.len();
            if after_idx < bytes.len() && is_xml_tag_boundary(bytes[after_idx]) {
                if let Some((end, _)) = scan_xml_tag_end(bytes, start) {
                    let attrs = &block[start..end];
                    for attr in ["name", "descr", "title"] {
                        if let Some(val) = extract_xml_attr(attrs, attr) {
                            if contains_ascii_ci(val, "watermark") || has_feishu_watermark_id(val) {
                                return true;
                            }
                        }
                    }
                    offset = end;
                    continue;
                }
            }
            offset = after_idx;
        }
    }
    false
}

fn sanitize_excel_sheet_xml(xml: &str) -> (String, usize) {
    let (s1, n1) = remove_matching_xml_blocks(xml, "picture", |_| true);
    let (s2, n2) = remove_matching_xml_blocks(&s1, "x:picture", |_| true);
    (s2, n1 + n2)
}

fn is_drawing_or_slide_shape_watermark(block: &str) -> bool {
    cnvpr_has_watermark_meta(block) || has_feishu_watermark_id(block)
}

fn sanitize_excel_drawing_xml(xml: &str) -> (String, usize) {
    let mut cur = xml.to_string();
    let mut total = 0usize;
    for tag in [
        "xdr:twoCellAnchor",
        "xdr:oneCellAnchor",
        "xdr:absoluteAnchor",
        "twoCellAnchor",
        "oneCellAnchor",
        "absoluteAnchor",
    ] {
        let (next, n) =
            remove_matching_xml_blocks(&cur, tag, is_drawing_or_slide_shape_watermark);
        if n > 0 {
            cur = next;
            total += n;
        }
    }
    (cur, total)
}

fn sanitize_ppt_slide_xml(xml: &str) -> (String, usize) {
    let mut cur = xml.to_string();
    let mut total = 0usize;
    for tag in ["p:sp", "p:pic", "sp", "pic"] {
        let (next, n) =
            remove_matching_xml_blocks(&cur, tag, is_drawing_or_slide_shape_watermark);
        if n > 0 {
            cur = next;
            total += n;
        }
    }
    (cur, total)
}

#[derive(Clone, Copy)]
enum WatermarkPartKind {
    WordHeader,
    WordDocument,
    ExcelSheet,
    ExcelDrawing,
    PptSlide,
}

fn classify_watermark_part(entry_name: &str, family: &str) -> Option<WatermarkPartKind> {
    let lower = entry_name.replace('\\', "/").to_ascii_lowercase();
    if !lower.ends_with(".xml") {
        return None;
    }
    match family {
        "word" => {
            if lower.starts_with("word/header") {
                Some(WatermarkPartKind::WordHeader)
            } else if lower == "word/document.xml" {
                Some(WatermarkPartKind::WordDocument)
            } else {
                None
            }
        }
        "excel" => {
            if lower.starts_with("xl/worksheets/sheet") {
                Some(WatermarkPartKind::ExcelSheet)
            } else if lower.starts_with("xl/drawings/drawing") {
                Some(WatermarkPartKind::ExcelDrawing)
            } else {
                None
            }
        }
        "ppt" => {
            if lower.starts_with("ppt/slidemasters/slidemaster")
                || lower.starts_with("ppt/slidelayouts/slidelayout")
                || lower.starts_with("ppt/slides/slide")
            {
                Some(WatermarkPartKind::PptSlide)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn ooxml_watermark_family(ext: &str) -> Option<&'static str> {
    match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
        "docx" | "docm" | "dotx" | "dotm" => Some("word"),
        "xlsx" | "xlsm" => Some("excel"),
        "pptx" | "pptm" | "ppsx" | "potx" => Some("ppt"),
        _ => None,
    }
}

fn sanitize_watermark_part(xml: &str, kind: WatermarkPartKind) -> (String, usize) {
    match kind {
        WatermarkPartKind::WordHeader => sanitize_word_header_xml(xml),
        WatermarkPartKind::WordDocument => sanitize_word_document_xml(xml),
        WatermarkPartKind::ExcelSheet => sanitize_excel_sheet_xml(xml),
        WatermarkPartKind::ExcelDrawing => sanitize_excel_drawing_xml(xml),
        WatermarkPartKind::PptSlide => sanitize_ppt_slide_xml(xml),
    }
}

/// Counts embedded OOXML watermarks across Word (`header*.xml`, `document.xml`),
/// Excel (`sheet*.xml`, `drawing*.xml`), and PowerPoint (`slideMaster*.xml`,
/// `slideLayout*.xml`, `slide*.xml`) without modifying the archive.
pub fn inspect_ooxml_watermarks_bytes(bytes: &[u8], ext: &str) -> usize {
    let Some(family) = ooxml_watermark_family(ext) else {
        return 0;
    };
    let Ok(mut archive) = zip::ZipArchive::new(Cursor::new(bytes)) else {
        return 0;
    };
    let mut targets: Vec<(usize, WatermarkPartKind)> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(raw) = archive.by_index_raw(i) {
            if let Ok(name) = raw.name() {
                if let Some(kind) = classify_watermark_part(&name, family) {
                    targets.push((i, kind));
                }
            }
        }
    }
    let mut total = 0usize;
    for (idx, kind) in targets {
        let Ok(mut entry) = archive.by_index(idx) else {
            continue;
        };
        if entry.size() > 32 * 1024 * 1024 {
            continue;
        }
        let mut buf = Vec::new();
        if (&mut entry).take(32 * 1024 * 1024).read_to_end(&mut buf).is_err() {
            continue;
        }
        let Ok(xml) = std::str::from_utf8(&buf) else {
            continue;
        };
        let (_, count) = sanitize_watermark_part(xml, kind);
        total += count;
    }
    total
}

/// Losslessly strips embedded OOXML watermarks from `bytes`, copying every
/// untouched ZIP entry via `ZipWriter::raw_copy_file` so images, media, macros,
/// compression methods, and permissions suffer zero re-encoding.
pub fn strip_ooxml_watermarks_bytes(bytes: &[u8], ext: &str) -> Result<(Vec<u8>, usize), String> {
    let Some(family) = ooxml_watermark_family(ext) else {
        return Ok((bytes.to_vec(), 0));
    };
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Invalid OOXML archive: {e}"))?;

    // Pass 1: sanitize only targeted XML parts that actually contain watermarks.
    let mut sanitized_parts: HashMap<usize, (String, zip::CompressionMethod, Option<u32>, Vec<u8>)> =
        HashMap::new();
    let mut total_stripped = 0usize;

    let entry_count = archive.len();
    for i in 0..entry_count {
        let part_kind = {
            let Ok(raw) = archive.by_index_raw(i) else {
                continue;
            };
            let Ok(name) = raw.name() else {
                continue;
            };
            classify_watermark_part(&name, family)
        };
        let Some(kind) = part_kind else {
            continue;
        };
        let Ok(mut entry) = archive.by_index(i) else {
            continue;
        };
        if entry.size() > 32 * 1024 * 1024 {
            continue;
        }
        let name = entry.name().map_err(|e| e.to_string())?.to_string();
        let compression = match entry.compression() {
            zip::CompressionMethod::Stored => zip::CompressionMethod::Stored,
            _ => zip::CompressionMethod::Deflated,
        };
        let unix_mode = entry.unix_mode();
        let mut buf = Vec::new();
        (&mut entry)
            .take(32 * 1024 * 1024)
            .read_to_end(&mut buf)
            .map_err(|e| format!("Failed reading OOXML entry {name}: {e}"))?;
        let Ok(xml) = std::str::from_utf8(&buf) else {
            continue;
        };
        let (cleaned, count) = sanitize_watermark_part(xml, kind);
        if count > 0 {
            total_stripped += count;
            sanitized_parts.insert(i, (name, compression, unix_mode, cleaned.into_bytes()));
        }
    }

    if total_stripped == 0 {
        return Ok((bytes.to_vec(), 0));
    }

    // Pass 2: rebuild archive, raw-copying every untouched entry bit-for-bit.
    let mut out_cursor = Cursor::new(Vec::with_capacity(bytes.len()));
    {
        let mut writer = zip::ZipWriter::new(&mut out_cursor);
        for i in 0..entry_count {
            if let Some((name, compression, unix_mode, clean_bytes)) = sanitized_parts.remove(&i) {
                let mut opts =
                    zip::write::SimpleFileOptions::default().compression_method(compression);
                if let Some(mode) = unix_mode {
                    opts = opts.unix_permissions(mode);
                }
                writer
                    .start_file(&name, opts)
                    .map_err(|e| format!("Failed writing sanitized OOXML entry {name}: {e}"))?;
                writer
                    .write_all(&clean_bytes)
                    .map_err(|e| format!("Failed writing sanitized OOXML payload {name}: {e}"))?;
            } else {
                let raw_entry = archive
                    .by_index_raw(i)
                    .map_err(|e| format!("Failed reading raw OOXML entry #{i}: {e}"))?;
                writer
                    .raw_copy_file(raw_entry)
                    .map_err(|e| format!("Failed raw-copying OOXML entry #{i}: {e}"))?;
            }
        }
        writer
            .finish()
            .map_err(|e| format!("Failed finalizing sanitized OOXML archive: {e}"))?;
    }

    Ok((out_cursor.into_inner(), total_stripped))
}

/// Reads file bytes from disk, optionally stripping embedded OOXML watermarks
/// in memory without ever mutating the file on disk.
pub fn read_clean_bytes(path: &str, strip_watermarks: bool) -> Result<OfficeCleanBytesResult, String> {
    let bytes = read_bytes(path)?;
    if !strip_watermarks {
        return Ok(OfficeCleanBytesResult {
            bytes,
            watermarks_stripped: 0,
        });
    }
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if is_ooxml_watermark_ext(&ext) && (bytes.len() as u64) <= MAX_WATERMARK_STRIP_BYTES {
        if let Ok((clean, stripped)) = strip_ooxml_watermarks_bytes(&bytes, &ext) {
            return Ok(OfficeCleanBytesResult {
                bytes: clean,
                watermarks_stripped: stripped,
            });
        }
    }
    Ok(OfficeCleanBytesResult {
        bytes,
        watermarks_stripped: 0,
    })
}

/// Unified fidelity inspector for all Office / ODF / legacy file formats.
pub fn inspect_fidelity(path: &str) -> Result<OfficeFidelityReport, String> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    match ext.as_str() {
        "docx" | "docm" | "dotx" | "dotm" => {
            let bytes = read_bytes(path)?;
            let mut report = inspect_docx_fidelity(&bytes);
            report.ext = ext.clone();
            if matches!(ext.as_str(), "docm" | "dotx" | "dotm") && report.recommended_save_ext.is_none() {
                report.recommended_save_ext = Some("docx".into());
            }
            Ok(report)
        }
        "pptx" | "pptm" | "ppsx" | "potx" => {
            let bytes = read_bytes(path)?;
            let mut report = inspect_pptx_fidelity(&bytes);
            report.ext = ext.clone();
            if matches!(ext.as_str(), "pptm" | "ppsx" | "potx") && report.recommended_save_ext.is_none() {
                report.recommended_save_ext = Some("pptx".into());
            }
            Ok(report)
        }
        "xlsx" | "xlsm" => {
            let bytes = read_bytes(path)?;
            Ok(inspect_xlsx_fidelity(&bytes, &ext))
        }
        "xls" | "xlsb" | "ods" => Ok(OfficeFidelityReport {
            ext,
            warnings: vec![
                "Legacy/ODF spreadsheet format — saving exports a modern .xlsx copy.".into(),
            ],
            has_macros: false,
            lossy_round_trip: true,
            recommended_save_ext: Some("xlsx".into()),
            ..Default::default()
        }),
        "doc" | "odt" => Ok(OfficeFidelityReport {
            ext,
            warnings: vec![
                "Legacy/ODF document format — saving upgrades to modern .docx format.".into(),
            ],
            has_macros: false,
            lossy_round_trip: true,
            recommended_save_ext: Some("docx".into()),
            ..Default::default()
        }),
        "rtf" => Ok(OfficeFidelityReport {
            ext,
            warnings: Vec::new(),
            has_macros: false,
            lossy_round_trip: false,
            recommended_save_ext: None,
            ..Default::default()
        }),
        "ppt" | "odp" => Ok(OfficeFidelityReport {
            ext,
            warnings: vec![
                "Legacy/ODF presentation format — saving upgrades to modern .pptx format.".into(),
            ],
            has_macros: false,
            lossy_round_trip: true,
            recommended_save_ext: Some("pptx".into()),
            ..Default::default()
        }),
        _ => Ok(OfficeFidelityReport {
            ext,
            warnings: Vec::new(),
            has_macros: false,
            lossy_round_trip: false,
            recommended_save_ext: None,
            ..Default::default()
        }),
    }
}

// ── Zero-JS Read-Only Fallback Previewer ───────────────────────────────────

const PREVIEW_MAX_SHEETS: usize = 12;
const PREVIEW_MAX_ROWS: usize = 60;
const PREVIEW_MAX_COLS: usize = 20;
const PREVIEW_MAX_PARAGRAPHS: usize = 120;
const PREVIEW_MAX_SLIDES: usize = 60;

fn extract_xml_attr<'a>(attrs: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("{key}=\"");
    if let Some(pos) = attrs.find(&needle) {
        let rest = &attrs[pos + needle.len()..];
        if let Some(end) = rest.find('"') {
            return Some(&rest[..end]);
        }
    }
    let needle_sq = format!("{key}='");
    if let Some(pos) = attrs.find(&needle_sq) {
        let rest = &attrs[pos + needle_sq.len()..];
        if let Some(end) = rest.find('\'') {
            return Some(&rest[..end]);
        }
    }
    None
}

fn unescape_xml(raw: &str) -> String {
    if !raw.contains('&') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp + 1..];
        let Some(semi) = rest.find(';') else {
            out.push('&');
            break;
        };
        let ent = &rest[..semi];
        match ent {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            s if s.starts_with("#x") || s.starts_with("#X") => {
                if let Ok(code) = u32::from_str_radix(&s[2..], 16) {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                    }
                }
            }
            s if s.starts_with('#') => {
                if let Ok(code) = s[1..].parse::<u32>() {
                    if let Some(ch) = char::from_u32(code) {
                        out.push(ch);
                    }
                }
            }
            _ => {
                out.push('&');
                out.push_str(ent);
                out.push(';');
            }
        }
        rest = &rest[semi + 1..];
    }
    out.push_str(rest);
    out
}

fn collect_xml_tag_texts(xml: &str, open_prefix: &str, close_tag: &str) -> String {
    let mut out = String::new();
    let mut rest = xml;
    while let Some(pos) = rest.find(open_prefix) {
        let after_prefix = &rest[pos + open_prefix.len()..];
        // Ensure tag boundary (`>` or whitespace) so `<w:t` doesn't match `<w:tbl>`
        let next_ch = after_prefix.chars().next();
        if !matches!(next_ch, Some('>' | ' ' | '\t' | '\n' | '\r' | '/')) {
            rest = after_prefix;
            continue;
        }
        let Some(gt) = after_prefix.find('>') else {
            break;
        };
        if gt > 0 && after_prefix.as_bytes()[gt - 1] == b'/' {
            rest = &after_prefix[gt + 1..];
            continue;
        }
        let inner = &after_prefix[gt + 1..];
        let Some(end) = inner.find(close_tag) else {
            break;
        };
        out.push_str(&unescape_xml(&inner[..end]));
        rest = &inner[end + close_tag.len()..];
    }
    out
}

fn detect_docx_heading_level(p_xml: &str) -> Option<u8> {
    let pos = p_xml.find("<w:pStyle")?;
    let rest = &p_xml[pos..];
    let gt = rest.find('>')?;
    let val = extract_xml_attr(&rest[..gt], "w:val")?;
    let lower = val.to_ascii_lowercase();
    if lower == "title" {
        return Some(1);
    }
    if lower == "subtitle" {
        return Some(2);
    }
    if let Some(tail) = lower.strip_prefix("heading") {
        let digits: String = tail.chars().filter(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = digits.parse::<u8>() {
            return Some(n.clamp(1, 6));
        }
    }
    if val.starts_with("标题") || val.starts_with("標題") {
        let digits: String = val.chars().filter(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = digits.parse::<u8>() {
            return Some(n.clamp(1, 6));
        }
        return Some(1);
    }
    None
}

fn preview_docx_paragraphs(bytes: &[u8]) -> Result<Vec<PreviewParagraph>, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Could not open Word archive: {e}"))?;
    let xml = read_zip_entry_string(&mut archive, "word/document.xml", 16 * 1024 * 1024)
        .ok_or_else(|| "Missing word/document.xml".to_string())?;

    let body = xml
        .find("<w:body")
        .and_then(|s| xml[s..].find('>').map(|g| &xml[s + g + 1..]))
        .unwrap_or(&xml);

    let mut out = Vec::new();
    let mut rest = body;

    while !rest.is_empty() && out.len() < PREVIEW_MAX_PARAGRAPHS {
        let next_p = find_tag_start(rest, "<w:p");
        let next_tbl = find_tag_start(rest, "<w:tbl");

        let pick_p = match (next_p, next_tbl) {
            (None, None) => break,
            (Some(p_pos), None) => Some(p_pos),
            (Some(p_pos), Some(t_pos)) if p_pos < t_pos => Some(p_pos),
            _ => None,
        };
        if let Some(p_pos) = pick_p {
                let slice = &rest[p_pos..];
                let Some(end_rel) = slice.find("</w:p>") else {
                    break;
                };
                let p_xml = &slice[..end_rel];
                let text = collect_xml_tag_texts(p_xml, "<w:t", "</w:t>");
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    if let Some(level) = detect_docx_heading_level(p_xml) {
                        out.push(PreviewParagraph {
                            kind: "heading".into(),
                            level: Some(level),
                            text: Some(trimmed.to_string()),
                            rows: None,
                        });
                    } else if p_xml.contains("<w:numPr") {
                        out.push(PreviewParagraph {
                            kind: "list".into(),
                            level: None,
                            text: Some(trimmed.to_string()),
                            rows: None,
                        });
                    } else {
                        out.push(PreviewParagraph {
                            kind: "paragraph".into(),
                            level: None,
                            text: Some(trimmed.to_string()),
                            rows: None,
                        });
                    }
                }
                rest = &slice[end_rel + 6..];
        } else if let Some(t_pos) = next_tbl {
                let slice = &rest[t_pos..];
                let Some(end_rel) = slice.find("</w:tbl>") else {
                    break;
                };
                let tbl_xml = &slice[..end_rel];
                let mut rows = Vec::new();
                let mut tr_rest = tbl_xml;
                while let Some(tr_pos) = find_tag_start(tr_rest, "<w:tr") {
                    if rows.len() >= 30 {
                        break;
                    }
                    let tr_slice = &tr_rest[tr_pos..];
                    let Some(tr_end) = tr_slice.find("</w:tr>") else {
                        break;
                    };
                    let tr_xml = &tr_slice[..tr_end];
                    let mut cells = Vec::new();
                    let mut tc_rest = tr_xml;
                    while let Some(tc_pos) = find_tag_start(tc_rest, "<w:tc") {
                        if cells.len() >= 15 {
                            break;
                        }
                        let tc_slice = &tc_rest[tc_pos..];
                        let Some(tc_end) = tc_slice.find("</w:tc>") else {
                            break;
                        };
                        let tc_text = collect_xml_tag_texts(&tc_slice[..tc_end], "<w:t", "</w:t>");
                        cells.push(tc_text.trim().to_string());
                        tc_rest = &tc_slice[tc_end + 7..];
                    }
                    if !cells.is_empty() {
                        rows.push(cells);
                    }
                    tr_rest = &tr_slice[tr_end + 7..];
                }
                if !rows.is_empty() {
                    out.push(PreviewParagraph {
                        kind: "table".into(),
                        level: None,
                        text: None,
                        rows: Some(rows),
                    });
                }
                rest = &slice[end_rel + 8..];
        } else {
            break;
        }
    }

    Ok(out)
}

fn find_tag_start(haystack: &str, prefix: &str) -> Option<usize> {
    let mut offset = 0;
    while let Some(rel) = haystack[offset..].find(prefix) {
        let pos = offset + rel;
        let after = haystack[pos + prefix.len()..].chars().next();
        if matches!(after, Some('>' | ' ' | '\t' | '\n' | '\r' | '/')) {
            return Some(pos);
        }
        offset = pos + prefix.len();
    }
    None
}

fn strip_xml_tags(xml: &str) -> String {
    let mut raw = String::with_capacity(xml.len());
    let mut in_tag = false;
    for ch in xml.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => raw.push(ch),
            _ => {}
        }
    }
    unescape_xml(&raw)
}

fn preview_odt_paragraphs(bytes: &[u8]) -> Result<Vec<PreviewParagraph>, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Could not open ODT archive: {e}"))?;
    let xml = read_zip_entry_string(&mut archive, "content.xml", 16 * 1024 * 1024)
        .ok_or_else(|| "Missing content.xml in .odt archive".to_string())?;

    let mut out = Vec::new();
    let mut rest = xml.as_str();
    while !rest.is_empty() && out.len() < PREVIEW_MAX_PARAGRAPHS {
        let next_h = find_tag_start(rest, "<text:h");
        let next_p = find_tag_start(rest, "<text:p");
        let pick_h = match (next_h, next_p) {
            (None, None) => break,
            (Some(h_pos), None) => Some(h_pos),
            (Some(h_pos), Some(p_pos)) if h_pos < p_pos => Some(h_pos),
            _ => None,
        };
        if let Some(h_pos) = pick_h {
                let slice = &rest[h_pos..];
                let Some(gt) = slice.find('>') else { break };
                let level = extract_xml_attr(&slice[..gt], "text:outline-level")
                    .and_then(|s| s.parse::<u8>().ok())
                    .unwrap_or(1)
                    .clamp(1, 6);
                let Some(end) = slice.find("</text:h>") else { break };
                let txt = strip_xml_tags(&slice[gt + 1..end]).trim().to_string();
                if !txt.is_empty() {
                    out.push(PreviewParagraph {
                        kind: "heading".into(),
                        level: Some(level),
                        text: Some(txt),
                        rows: None,
                    });
                }
                rest = &slice[end + 9..];
        } else if let Some(p_pos) = next_p {
                let slice = &rest[p_pos..];
                let Some(gt) = slice.find('>') else { break };
                if gt > 0 && slice.as_bytes()[gt - 1] == b'/' {
                    rest = &slice[gt + 1..];
                    continue;
                }
                let Some(end) = slice.find("</text:p>") else { break };
                let txt = strip_xml_tags(&slice[gt + 1..end]).trim().to_string();
                if !txt.is_empty() {
                    out.push(PreviewParagraph {
                        kind: "paragraph".into(),
                        level: None,
                        text: Some(txt),
                        rows: None,
                    });
                }
                rest = &slice[end + 9..];
        } else {
            break;
        }
    }
    Ok(out)
}

fn preview_rtf_paragraphs(bytes: &[u8]) -> Vec<PreviewParagraph> {
    let text = String::from_utf8_lossy(bytes);
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut i = 0usize;
    let mut depth = 0usize;
    let mut skip_depth: Option<usize> = None;

    let flush = |out: &mut Vec<PreviewParagraph>, cur: &mut String| {
        let trimmed = cur.trim().to_string();
        cur.clear();
        if !trimmed.is_empty() && out.len() < PREVIEW_MAX_PARAGRAPHS {
            out.push(PreviewParagraph {
                kind: "paragraph".into(),
                level: None,
                text: Some(trimmed),
                rows: None,
            });
        }
    };

    while i < chars.len() && out.len() < PREVIEW_MAX_PARAGRAPHS {
        let ch = chars[i];
        match ch {
            '{' => {
                depth += 1;
                i += 1;
                // Skip header/destination groups
                let rest: String = chars[i..(i + 20).min(chars.len())].iter().collect();
                if skip_depth.is_none()
                    && (rest.starts_with("\\*")
                        || rest.starts_with("\\fonttbl")
                        || rest.starts_with("\\colortbl")
                        || rest.starts_with("\\stylesheet")
                        || rest.starts_with("\\info")
                        || rest.starts_with("\\pict"))
                {
                    skip_depth = Some(depth);
                }
            }
            '}' => {
                if skip_depth == Some(depth) {
                    skip_depth = None;
                }
                depth = depth.saturating_sub(1);
                i += 1;
            }
            '\\' => {
                i += 1;
                if i >= chars.len() {
                    break;
                }
                let next = chars[i];
                if matches!(next, '\\' | '{' | '}') {
                    if skip_depth.is_none() {
                        cur.push(next);
                    }
                    i += 1;
                } else if next == '\'' && i + 2 < chars.len() {
                    let hex_s: String = [chars[i + 1], chars[i + 2]].iter().collect();
                    if skip_depth.is_none() {
                        if let Ok(byte) = u8::from_str_radix(&hex_s, 16) {
                            cur.push(decode_word_compressed_byte(byte));
                        }
                    }
                    i += 3;
                } else if next == '~' {
                    if skip_depth.is_none() {
                        cur.push(' ');
                    }
                    i += 1;
                } else if next.is_ascii_alphabetic() {
                    let start = i;
                    while i < chars.len() && chars[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    let word: String = chars[start..i].iter().collect();
                    let neg = i < chars.len() && chars[i] == '-';
                    let num_start = i;
                    if neg {
                        i += 1;
                    }
                    while i < chars.len() && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                    let param: Option<i32> = if i > num_start && !(neg && i == num_start + 1) {
                        chars[num_start..i].iter().collect::<String>().parse().ok()
                    } else {
                        None
                    };
                    if i < chars.len() && chars[i] == ' ' {
                        i += 1;
                    }
                    if skip_depth.is_none() {
                        match word.as_str() {
                            "par" | "line" => flush(&mut out, &mut cur),
                            "tab" => cur.push('\t'),
                            "u" => {
                                if let Some(code) = param {
                                    let u = if code < 0 {
                                        (code + 65536) as u32
                                    } else {
                                        code as u32
                                    };
                                    if let Some(uc) = char::from_u32(u) {
                                        cur.push(uc);
                                    }
                                    // Skip replacement fallback char (e.g. `?`)
                                    if i < chars.len() && !matches!(chars[i], '\\' | '{' | '}') {
                                        i += 1;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                } else {
                    i += 1;
                }
            }
            '\r' | '\n' => {
                i += 1;
            }
            _ => {
                if skip_depth.is_none() {
                    cur.push(ch);
                }
                i += 1;
            }
        }
    }
    flush(&mut out, &mut cur);
    out
}

fn extract_a_paragraphs(xml: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut rest = xml;
    while let Some(pos) = find_tag_start(rest, "<a:p") {
        let slice = &rest[pos..];
        let Some(end) = slice.find("</a:p>") else { break };
        let txt = collect_xml_tag_texts(&slice[..end], "<a:t", "</a:t>");
        let trimmed = txt.trim();
        if !trimmed.is_empty() {
            lines.push(trimmed.to_string());
        }
        rest = &slice[end + 6..];
    }
    lines
}

fn slide_number_from_path(name: &str, prefix: &str) -> Option<usize> {
    let lower = name.to_ascii_lowercase();
    let rest = lower.strip_prefix(prefix)?.strip_suffix(".xml")?;
    rest.parse::<usize>().ok()
}

fn preview_pptx_slides(bytes: &[u8]) -> Result<Vec<PreviewSlide>, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Could not open PowerPoint archive: {e}"))?;

    let mut slide_files: Vec<(usize, String)> = Vec::new();
    let mut notes_map: HashMap<usize, String> = HashMap::new();

    for i in 0..archive.len() {
        let Ok(e) = archive.by_index_raw(i) else { continue };
        let Ok(name) = e.name() else { continue };
        if let Some(num) = slide_number_from_path(&name, "ppt/slides/slide") {
            slide_files.push((num, name.to_string()));
        } else if let Some(num) = slide_number_from_path(&name, "ppt/notesslides/notesslide") {
            notes_map.insert(num, name.to_string());
        }
    }
    slide_files.sort_by_key(|(n, _)| *n);

    let mut slides = Vec::new();
    for (idx, (num, sname)) in slide_files.into_iter().take(PREVIEW_MAX_SLIDES).enumerate() {
        let Some(xml) = read_zip_entry_string(&mut archive, &sname, 4 * 1024 * 1024) else {
            continue;
        };
        let lines = extract_a_paragraphs(&xml);
        let (title, bullets) = if let Some((first, rest)) = lines.split_first() {
            (first.clone(), rest.to_vec())
        } else {
            (format!("Slide {}", idx + 1), Vec::new())
        };
        let notes = notes_map
            .get(&num)
            .and_then(|nname| read_zip_entry_string(&mut archive, nname, 1024 * 1024))
            .map(|nxml| {
                extract_a_paragraphs(&nxml)
                    .into_iter()
                    .filter(|l| !l.chars().all(|c| c.is_ascii_digit()))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .filter(|n| !n.trim().is_empty());

        slides.push(PreviewSlide {
            index: idx + 1,
            title,
            bullets,
            notes,
        });
    }
    Ok(slides)
}

fn extract_odf_text_paragraphs(xml: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut p_rest = xml;
    while let Some(p_pos) = find_tag_start(p_rest, "<text:p") {
        let p_slice = &p_rest[p_pos..];
        let Some(gt) = p_slice.find('>') else { break };
        if gt > 0 && p_slice.as_bytes()[gt - 1] == b'/' {
            p_rest = &p_slice[gt + 1..];
            continue;
        }
        let Some(p_end) = p_slice.find("</text:p>") else { break };
        let txt = strip_xml_tags(&p_slice[gt + 1..p_end]).trim().to_string();
        if !txt.is_empty() {
            lines.push(txt);
        }
        p_rest = &p_slice[p_end + 9..];
    }
    lines
}

fn preview_odp_slides(bytes: &[u8]) -> Result<Vec<PreviewSlide>, String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("Could not open ODP archive: {e}"))?;
    let xml = read_zip_entry_string(&mut archive, "content.xml", 16 * 1024 * 1024)
        .ok_or_else(|| "Missing content.xml in .odp archive".to_string())?;

    let mut slides = Vec::new();
    let mut rest = xml.as_str();
    while let Some(pos) = find_tag_start(rest, "<draw:page") {
        if slides.len() >= PREVIEW_MAX_SLIDES {
            break;
        }
        let slice = &rest[pos..];
        let Some(end) = slice.find("</draw:page>") else { break };
        let page_xml = &slice[..end];

        // Separate `<presentation:notes>...</presentation:notes>` so speaker notes
        // populate `notes` rather than leaking into slide bullets.
        let (body_xml, notes_xml) = if let Some(n_start) = find_tag_start(page_xml, "<presentation:notes") {
            let after_start = &page_xml[n_start..];
            if let Some(n_end_rel) = after_start.find("</presentation:notes>") {
                let n_end = n_start + n_end_rel + "</presentation:notes>".len();
                let mut combined = String::with_capacity(page_xml.len() - (n_end - n_start));
                combined.push_str(&page_xml[..n_start]);
                combined.push_str(&page_xml[n_end..]);
                (combined, Some(&page_xml[n_start..n_end]))
            } else {
                (page_xml[..n_start].to_string(), Some(after_start))
            }
        } else {
            (page_xml.to_string(), None)
        };

        let lines = extract_odf_text_paragraphs(&body_xml);
        let notes = notes_xml
            .map(|nx| extract_odf_text_paragraphs(nx).join("\n"))
            .filter(|n| !n.trim().is_empty());

        let idx = slides.len() + 1;
        let (title, bullets) = if let Some((first, tail)) = lines.split_first() {
            (first.clone(), tail.to_vec())
        } else {
            (format!("Slide {idx}"), Vec::new())
        };
        slides.push(PreviewSlide {
            index: idx,
            title,
            bullets,
            notes,
        });
        rest = &slice[end + 12..];
    }
    Ok(slides)
}

/// Generates a lightweight, zero-JS-dependency read-only preview of any
/// Office, ODF, or legacy document/spreadsheet/presentation file.
pub fn preview_file(path: &str) -> Result<OfficeFallbackPreview, String> {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let title = Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Document")
        .to_string();
    let fidelity = inspect_fidelity(path).ok();
    let mut warnings = fidelity
        .map(|f| f.warnings)
        .unwrap_or_default();

    match ext.as_str() {
        "xlsx" | "xlsm" | "xlsb" | "xls" | "ods" => {
            let parsed = parse_spreadsheet(path)?;
            let sheet_count = parsed.sheets.len();
            let mut sheets = Vec::new();
            for s in parsed.sheets.into_iter().take(PREVIEW_MAX_SHEETS) {
                let capped_r = s.rows.min(PREVIEW_MAX_ROWS);
                let capped_c = s.cols.min(PREVIEW_MAX_COLS);
                let mut grid = vec![vec![String::new(); capped_c]; capped_r];
                for c in s.cells {
                    if c.r < capped_r && c.c < capped_c {
                        grid[c.r][c.c] = if !c.value.is_empty() {
                            c.value
                        } else {
                            c.formula.unwrap_or_default()
                        };
                    }
                }
                sheets.push(PreviewSheet {
                    name: s.name,
                    rows: grid,
                    total_rows: s.rows,
                    total_cols: s.cols,
                });
            }
            let summary = format!(
                "{sheet_count} sheet{}",
                if sheet_count == 1 { "" } else { "s" }
            );
            Ok(OfficeFallbackPreview {
                family: "workbook".into(),
                title,
                summary,
                sheets: Some(sheets),
                paragraphs: None,
                slides: None,
                warnings,
            })
        }
        "docx" | "docm" | "dotx" | "dotm" | "doc" | "odt" | "rtf" => {
            let paragraphs = match ext.as_str() {
                "docx" | "docm" | "dotx" | "dotm" => {
                    let bytes = read_bytes(path)?;
                    preview_docx_paragraphs(&bytes)?
                }
                "doc" => {
                    let legacy = parse_legacy_doc(path)?;
                    let mut out = Vec::new();
                    for blk in legacy.blocks.into_iter().take(PREVIEW_MAX_PARAGRAPHS) {
                        match blk {
                            LegacyDocBlock::Paragraph { text, heading } => {
                                if !text.trim().is_empty() {
                                    out.push(PreviewParagraph {
                                        kind: if heading.is_some() { "heading" } else { "paragraph" }.into(),
                                        level: heading,
                                        text: Some(text),
                                        rows: None,
                                    });
                                }
                            }
                            LegacyDocBlock::Table { rows } => {
                                out.push(PreviewParagraph {
                                    kind: "table".into(),
                                    level: None,
                                    text: None,
                                    rows: Some(rows),
                                });
                            }
                            LegacyDocBlock::Image { .. } | LegacyDocBlock::PageBreak => {}
                        }
                    }
                    out
                }
                "odt" => {
                    let bytes = read_bytes(path)?;
                    preview_odt_paragraphs(&bytes)?
                }
                "rtf" => {
                    let bytes = read_bytes(path)?;
                    preview_rtf_paragraphs(&bytes)
                }
                _ => Vec::new(),
            };
            let count = paragraphs.len();
            let summary = format!(
                "{count} block{}",
                if count == 1 { "" } else { "s" }
            );
            Ok(OfficeFallbackPreview {
                family: "document".into(),
                title,
                summary,
                sheets: None,
                paragraphs: Some(paragraphs),
                slides: None,
                warnings,
            })
        }
        "pptx" | "pptm" | "ppsx" | "potx" | "ppt" | "odp" => {
            let slides = match ext.as_str() {
                "pptx" | "pptm" | "ppsx" | "potx" => {
                    let bytes = read_bytes(path)?;
                    preview_pptx_slides(&bytes)?
                }
                "ppt" => {
                    let legacy = parse_legacy_ppt(path)?;
                    legacy
                        .slides
                        .into_iter()
                        .take(PREVIEW_MAX_SLIDES)
                        .enumerate()
                        .map(|(idx, s)| PreviewSlide {
                            index: idx + 1,
                            title: if s.title.is_empty() {
                                format!("Slide {}", idx + 1)
                            } else {
                                s.title
                            },
                            bullets: s.bullets,
                            notes: (!s.notes.trim().is_empty()).then_some(s.notes),
                        })
                        .collect()
                }
                "odp" => {
                    let bytes = read_bytes(path)?;
                    preview_odp_slides(&bytes)?
                }
                _ => Vec::new(),
            };
            let count = slides.len();
            let summary = format!(
                "{count} slide{}",
                if count == 1 { "" } else { "s" }
            );
            Ok(OfficeFallbackPreview {
                family: "presentation".into(),
                title,
                summary,
                sheets: None,
                paragraphs: None,
                slides: Some(slides),
                warnings,
            })
        }
        other => {
            warnings.push(format!("Unsupported Office preview extension: .{other}"));
            Err(format!("Unsupported Office format for preview: .{other}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_candidates_and_owner_parsing_cover_word_excel_and_libreoffice() {
        let long_doc = Path::new("C:/work/engineering_spec.docx");
        let cands = lock_file_candidates(long_doc);
        let names: Vec<String> = cands
            .iter()
            .filter_map(|p| p.file_name().and_then(|n| n.to_str()).map(String::from))
            .collect();
        assert!(names.contains(&"~$engineering_spec.docx".to_string()));
        assert!(names.contains(&"~$gineering_spec.docx".to_string()));
        assert!(names.contains(&".~lock.engineering_spec.docx#".to_string()));

        // Word-style 1-byte length + ASCII owner
        let word_lock = [4u8, b'8', b'1', b'1', b'4', 0, 0, 0];
        assert_eq!(
            parse_office_lock_owner(Path::new("~$gineering_spec.docx"), &word_lock),
            Some("8114".into())
        );

        // LibreOffice lock
        let lo_lock = b",Alice Chen,WORKSTATION,23.12.2026 16:00,file:///tmp;";
        assert_eq!(
            parse_office_lock_owner(Path::new(".~lock.sheet.ods#"), lo_lock),
            Some("Alice Chen".into())
        );
    }

    #[test]
    fn word_blocks_reconstruct_paragraphs_tables_fields_and_page_breaks() {
        let raw = "1.2 Design Scope\rFirst paragraph with \x13HYPERLINK \"https://example.com\"\x14link text\x15.\rCol A\x07Col B\x07\x07Val 1\x07Val 2\x07\x07\x0CPage two text\r";
        let blocks = blocks_from_word_text(raw, Vec::new());
        assert_eq!(
            blocks[0],
            LegacyDocBlock::Paragraph {
                text: "1.2 Design Scope".into(),
                heading: Some(2),
            }
        );
        assert_eq!(
            blocks[1],
            LegacyDocBlock::Paragraph {
                text: "First paragraph with link text.".into(),
                heading: None,
            }
        );
        assert_eq!(
            blocks[2],
            LegacyDocBlock::Table {
                rows: vec![
                    vec!["Col A".into(), "Col B".into()],
                    vec!["Val 1".into(), "Val 2".into()],
                ],
            }
        );
        assert_eq!(blocks[3], LegacyDocBlock::PageBreak);
        assert_eq!(
            blocks[4],
            LegacyDocBlock::Paragraph {
                text: "Page two text".into(),
                heading: None,
            }
        );
    }

    #[test]
    fn ppt97_record_walker_extracts_dimensions_slides_and_notes() {
        let mut stream = Vec::new();
        let push_rec = |buf: &mut Vec<u8>, ver_inst: u16, rec_type: u16, payload: &[u8]| {
            buf.extend_from_slice(&ver_inst.to_le_bytes());
            buf.extend_from_slice(&rec_type.to_le_bytes());
            buf.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            buf.extend_from_slice(payload);
        };

        // DocumentAtom: 7680 x 4320 master units => 960 x 540 pt (16:9)
        let mut doc_atom = Vec::new();
        doc_atom.extend_from_slice(&7680u32.to_le_bytes());
        doc_atom.extend_from_slice(&4320u32.to_le_bytes());
        doc_atom.resize(40, 0);
        push_rec(&mut stream, 0x0001, RT_DOCUMENT_ATOM, &doc_atom);

        // SlideListWithText (inst=0 => ver_inst = 0x000F)
        let mut slwt = Vec::new();
        push_rec(&mut slwt, 0x0000, RT_SLIDE_PERSIST_ATOM, &[0u8; 20]);
        push_rec(&mut slwt, 0x0000, RT_TEXT_HEADER_ATOM, &0u32.to_le_bytes()); // Title
        push_rec(&mut slwt, 0x0000, RT_TEXT_BYTES_ATOM, b"Project Kickoff");
        push_rec(&mut slwt, 0x0000, RT_TEXT_HEADER_ATOM, &1u32.to_le_bytes()); // Body
        push_rec(&mut slwt, 0x0000, RT_TEXT_BYTES_ATOM, b"Architecture\rSchedule");
        push_rec(&mut stream, 0x000F, RT_SLIDE_LIST_WITH_TEXT, &slwt);

        // SlideListWithText for Notes (inst=2 => ver_inst = 0x002F)
        let mut notes_slwt = Vec::new();
        push_rec(&mut notes_slwt, 0x0000, RT_SLIDE_PERSIST_ATOM, &[0u8; 20]);
        push_rec(&mut notes_slwt, 0x0000, RT_TEXT_HEADER_ATOM, &2u32.to_le_bytes());
        push_rec(&mut notes_slwt, 0x0000, RT_TEXT_BYTES_ATOM, b"Emphasize Q1 milestones.");
        push_rec(&mut stream, 0x002F, RT_SLIDE_LIST_WITH_TEXT, &notes_slwt);

        let parsed = parse_ppt97_stream(&stream, None).unwrap();
        assert_eq!(parsed.width_pt, 960.0);
        assert_eq!(parsed.height_pt, 540.0);
        assert_eq!(parsed.slides.len(), 1);
        assert_eq!(parsed.slides[0].title, "Project Kickoff");
        assert_eq!(parsed.slides[0].bullets, vec!["Architecture", "Schedule"]);
        assert_eq!(parsed.slides[0].notes, "Emphasize Q1 milestones.");
    }

    fn make_zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        use std::io::Write;
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                w.start_file(*name, opts).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        cursor.into_inner()
    }

    #[test]
    fn xlsx_surgical_roundtrip_preserves_macros_drawings_formulas_and_styles() {
        // 1. Build a rich .xlsm-like workbook with formulas, styles, merges, freeze pane,
        //    comment, auto-filter, hyperlink, page setup, image drawing, and VBA macros.
        let mut wb = umya::new_file();
        wb.set_macros_code(b"FAKE-VBA-PROJECT-BIN".to_vec());
        {
            let ws = wb.sheet_mut(0).unwrap();
            ws.set_name("Revenue");
            ws.cell_mut("A1").set_value_string("Item");
            ws.cell_mut("B1").set_value_string("Amount");
            ws.cell_mut("A2").set_value_string("Widget");
            ws.cell_mut("B2").set_value_number(120.5);
            ws.cell_mut("A3").set_value_string("Total");
            ws.cell_mut("B3")
                .set_formula("SUM(B2:B2)")
                .set_formula_result_number(120.5);
            ws.cell_mut("C1").set_value_string("DeleteMe");
            ws.cell_mut("D1").set_value_string("Docs");
            ws.cell_mut("D1").hyperlink_mut().set_url("https://univer.ai/");

            // Style A1 (bold, font color, solid fill, border) and B2 (currency format)
            let a1_style = ws.style_mut("A1");
            a1_style.font_mut().set_bold(true).set_size(14.0);
            a1_style
                .font_mut()
                .color_mut()
                .set_argb(umya::Color::hex_to_argb8("FFFFFFFF").unwrap());
            a1_style
                .fill_mut()
                .pattern_fill_mut()
                .set_pattern_type(umya::PatternValues::Solid)
                .foreground_color_mut()
                .set_argb(umya::Color::hex_to_argb8("FF1E40AF").unwrap());
            a1_style
                .borders_mut()
                .bottom_mut()
                .set_style(umya::BorderStyleValues::Medium);
            ws.style_mut("B2")
                .numbering_format_mut()
                .set_format_code("#,##0.00");

            ws.add_merge_cells("A5:B5");
            ws.set_auto_filter("A1:B3");
            ws.column_dimension_by_number_mut(1).set_width(20.0);
            ws.page_setup_mut()
                .set_orientation(umya::OrientationValues::Landscape);

            // Freeze top row
            let mut pane = umya::Pane::default();
            pane.set_vertical_split(1.0);
            pane.set_state(umya::PaneStateValues::Frozen);
            let sv_list = ws.sheet_views_mut().sheet_view_list_mut();
            if sv_list.is_empty() {
                sv_list.push(umya::SheetView::default());
            }
            sv_list[0].set_pane(pane);

            // Comment/Note on B2
            let mut comment = umya::Comment::default();
            comment.new_comment("B2");
            comment.set_author("QA");
            comment.set_text_string("Verified Q4 figure");
            ws.add_comments(comment);

            // Attach a tiny 1x1 PNG drawing to verify drawings/images survive surgical patching
            let mut marker = umya::structs::drawing::spreadsheet::MarkerType::default();
            marker.set_coordinate("E2");
            let mut img = umya::Image::default();
            let png_1x1: &[u8] = &[
                0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
                0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
                0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
                0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
                0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
            ];
            let png_tmp = std::env::temp_dir().join(format!("byndery-px-{}.png", uuid::Uuid::new_v4()));
            std::fs::write(&png_tmp, png_1x1).unwrap();
            img.new_image(png_tmp.to_str().unwrap(), marker);
            let _ = std::fs::remove_file(&png_tmp);
            ws.add_image(img);
        }
        wb.new_sheet("Notes").unwrap();
        wb.sheet_by_name_mut("Notes")
            .unwrap()
            .cell_mut("A1")
            .set_value_string("Keep me");

        let mut orig_bytes = Vec::new();
        umya::writer::xlsx::write_writer(&wb, &mut orig_bytes).unwrap();

        // 2. Load into Univer JSON and verify fidelity metadata & cell mapping
        let loaded = xlsx_bytes_to_univer(&orig_bytes, "budget.xlsm").unwrap();
        assert!(loaded.has_macros);
        assert!(loaded.has_images);
        assert!(!loaded.is_legacy_format);
        assert!(!loaded.read_only_fallback);
        assert_eq!(loaded.sheet_names, vec!["Revenue", "Notes"]);
        assert!(loaded.warnings.iter().any(|w| w.contains("VBA macros")));

        let mut snap = loaded.workbook.clone();
        assert_eq!(snap["sheets"]["sheet_0"]["cellData"]["2"]["1"]["f"], "=SUM(B2:B2)");
        assert_eq!(snap["sheets"]["sheet_0"]["freeze"]["ySplit"], 1);
        assert_eq!(snap["sheets"]["sheet_0"]["mergeData"][0]["startRow"], 4);

        // 3. Simulate Univer user edits:
        //    - Rename "Revenue" -> "Q4 Revenue" (keeping custom.origName = "Revenue")
        //    - Update B2 to 250.0 and cached B3 to 250.0
        //    - Delete C1 ("DeleteMe")
        //    - Add a brand-new sheet "Summary"
        snap["sheets"]["sheet_0"]["name"] = json!("Q4 Revenue");
        snap["sheets"]["sheet_0"]["cellData"]["1"]["1"]["v"] = json!(250.0);
        snap["sheets"]["sheet_0"]["cellData"]["2"]["1"]["v"] = json!(250.0);
        snap["sheets"]["sheet_0"]["cellData"]["0"]
            .as_object_mut()
            .unwrap()
            .remove("2");
        snap["sheetOrder"]
            .as_array_mut()
            .unwrap()
            .push(json!("sheet_2"));
        snap["sheets"]["sheet_2"] = json!({
            "id": "sheet_2",
            "name": "Summary",
            "cellData": {
                "0": { "0": { "v": "Added Sheet", "t": 1 } }
            }
        });

        let patched_bytes = patch_xlsx_from_univer(Some(&orig_bytes), &snap.to_string()).unwrap();

        // 4. Re-read patched workbook and assert surgical preservation!
        let reloaded = umya::reader::xlsx::read_reader(Cursor::new(&patched_bytes), true).unwrap();
        assert!(reloaded.has_macros(), "VBA macros must survive surgical patch");
        assert_eq!(reloaded.macros_code(), Some(&b"FAKE-VBA-PROJECT-BIN"[..]));

        let names: Vec<&str> = reloaded.sheet_collection().iter().map(|s| s.name()).collect();
        assert_eq!(names, vec!["Q4 Revenue", "Notes", "Summary"]);

        let rev = reloaded.sheet_by_name("Q4 Revenue").unwrap();
        assert_eq!(rev.cell("B2").unwrap().value_number(), Some(250.0));
        assert!(rev.cell("B3").unwrap().is_formula());
        assert_eq!(rev.cell("B3").unwrap().formula(), "SUM(B2:B2)");
        assert!(rev.cell("C1").is_none(), "Deleted cell C1 must be removed");
        assert!(
            rev.style("A1").font().unwrap().bold(),
            "Untouched cell style must remain bold"
        );
        assert_eq!(
            rev.style("B2").numbering_format().unwrap().format_code(),
            "#,##0.00"
        );
        assert_eq!(
            rev.image_collection().len(),
            1,
            "Embedded drawing/image on renamed sheet must survive surgical patch"
        );
        assert!(
            matches!(
                rev.page_setup().orientation(),
                umya::OrientationValues::Landscape
            ),
            "Page setup orientation must survive surgical patch"
        );
        assert_eq!(rev.comments().len(), 1);
        assert_eq!(
            reloaded
                .sheet_by_name("Summary")
                .unwrap()
                .cell("A1")
                .unwrap()
                .value(),
            "Added Sheet"
        );

        // 5. Verify disk save_univer + load_univer + preview_file end-to-end
        let tmp = std::env::temp_dir().join(format!("byndery-univer-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let xlsm_path = tmp.join("budget.xlsm");
        std::fs::write(&xlsm_path, &orig_bytes).unwrap();
        let xlsm_str = normalize_path(&xlsm_path);

        let write_res = save_univer(&xlsm_str, Some(&xlsm_str), &snap.to_string()).unwrap();
        assert!(write_res.size > 0);
        assert!(write_res.mtime > 0.0);
        assert_eq!(
            write_res.sig.as_deref(),
            Some(byte_signature(&std::fs::read(&xlsm_path).unwrap()).as_str())
        );

        let after_disk = load_univer(&xlsm_str).unwrap();
        assert!(after_disk.has_macros);
        assert_eq!(after_disk.sheet_names, vec!["Q4 Revenue", "Notes", "Summary"]);

        // 6. Save As `.xlsx` from `.xlsm` MUST strip `vbaProject.bin` so desktop Excel accepts it
        let xlsx_path = tmp.join("budget-clean.xlsx");
        let xlsx_str = normalize_path(&xlsx_path);
        let xlsx_write = save_univer(&xlsx_str, Some(&xlsm_str), &snap.to_string()).unwrap();
        assert!(xlsx_write.size > 0);
        assert!(xlsx_write.sig.is_some());
        let xlsx_bytes = std::fs::read(&xlsx_path).unwrap();
        {
            let mut z = zip::ZipArchive::new(Cursor::new(xlsx_bytes.as_slice())).unwrap();
            let has_vba = (0..z.len()).any(|i| {
                z.by_index_raw(i)
                    .ok()
                    .and_then(|e| e.name().ok().map(|s| s.to_ascii_lowercase()))
                    .map(|n| n.contains("vbaproject"))
                    .unwrap_or(false)
            });
            assert!(!has_vba, ".xlsx saved from .xlsm must not retain vbaProject.bin");
        }
        let after_xlsx = load_univer(&xlsx_str).unwrap();
        assert!(!after_xlsx.has_macros);
        assert_eq!(after_xlsx.sheet_names, vec!["Q4 Revenue", "Notes", "Summary"]);

        let preview = preview_file(&xlsm_str).unwrap();
        assert_eq!(preview.family, "workbook");
        assert_eq!(preview.sheets.as_ref().unwrap().len(), 3);

        // 7. Verify `.odp` loads cleanly via `parse_legacy_ppt` into `LegacyPptPayload`
        let odp_bytes = make_zip_bytes(&[(
            "content.xml",
            br#"<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0">
                <office:body><office:presentation>
                    <draw:page draw:name="page1">
                        <draw:frame><draw:text-box><text:p>ODP Roadmap</text:p><text:p>First point</text:p><text:p>Second point</text:p></draw:text-box></draw:frame>
                        <presentation:notes><draw:frame><draw:text-box><text:p>Speaker note 1</text:p></draw:text-box></draw:frame></presentation:notes>
                    </draw:page>
                    <draw:page draw:name="page2">
                        <draw:frame><draw:text-box><text:p>Next Steps</text:p></draw:text-box></draw:frame>
                    </draw:page>
                </office:presentation></office:body>
            </office:document-content>"#,
        )]);
        let odp_path = tmp.join("roadmap.odp");
        std::fs::write(&odp_path, &odp_bytes).unwrap();
        let odp_payload = parse_legacy_ppt(&normalize_path(&odp_path)).unwrap();
        assert_eq!(odp_payload.slides.len(), 2);
        assert_eq!(odp_payload.slides[0].title, "ODP Roadmap");
        assert_eq!(odp_payload.slides[0].bullets, vec!["First point", "Second point"]);
        assert_eq!(odp_payload.slides[0].notes, "Speaker note 1");
        assert_eq!(odp_payload.slides[1].title, "Next Steps");
        assert!(!odp_payload.warnings.is_empty());

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn docx_and_pptx_fidelity_inspectors_and_fallback_preview_detect_all_features() {
        // 1. Complex .docx with Track Changes, Comments, SmartArt, Charts, Footnotes, Macros, Headers, Math, TOC, SDT, Floating Shape
        let complex_docx = make_zip_bytes(&[
            (
                "word/document.xml",
                br#"<w:document><w:body>
                    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Architecture Spec</w:t></w:r></w:p>
                    <w:p><w:ins w:id="1"><w:r><w:t>Revised paragraph</w:t></w:r></w:ins><m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></w:p>
                    <w:p><w:r><w:instrText>TOC \o "1-3"</w:instrText></w:r></w:p>
                    <w:sdt><w:sdtContent><w:p><w:r><w:t>Form control</w:t></w:r></w:p></w:sdtContent></w:sdt>
                    <w:p><wps:wsp/><w:r><w:t>Text box</w:t></w:r></w:p>
                    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Col1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Col2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
                </w:body></w:document>"#,
            ),
            ("word/comments.xml", br#"<w:comments><w:comment w:id="0"><w:p/></w:comment></w:comments>"#),
            ("word/diagrams/data1.xml", br#"<dgm:dataModel/>"#),
            ("word/charts/chart1.xml", br#"<c:chartSpace/>"#),
            ("word/footnotes.xml", br#"<w:footnotes><w:footnote w:id="-1"/><w:footnote w:id="1"><w:p/></w:footnote></w:footnotes>"#),
            ("word/header1.xml", br#"<w:hdr><w:p><w:r><w:t>Confidential</w:t></w:r></w:p></w:hdr>"#),
            ("word/vbaProject.bin", b"vba"),
        ]);

        let docx_rep = inspect_docx_fidelity(&complex_docx);
        assert!(docx_rep.lossy_round_trip);
        assert!(docx_rep.has_macros);
        assert_eq!(docx_rep.recommended_save_ext.as_deref(), Some("docx"));
        for expected in [
            "Comments",
            "SmartArt diagrams",
            "Embedded charts",
            "Footnotes / Endnotes",
            "VBA macros",
            "Headers / Footers",
            "Track Changes (revisions)",
            "Word OMML math equations",
            "Dynamic TOC / Word fields",
            "Content controls / form fields",
            "Floating shapes / text boxes",
        ] {
            assert!(
                docx_rep.warnings.iter().any(|w| w == expected),
                "missing docx warning {expected:?} in {:?}",
                docx_rep.warnings
            );
        }

        // Clean .docx has zero warnings and extracts headings & tables in fallback preview
        let clean_docx = make_zip_bytes(&[(
            "word/document.xml",
            br#"<w:document><w:body>
                <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Hello World</w:t></w:r></w:p>
                <w:p><w:r><w:t>Body text &amp; more</w:t></w:r></w:p>
            </w:body></w:document>"#,
        )]);
        let clean_rep = inspect_docx_fidelity(&clean_docx);
        assert!(!clean_rep.lossy_round_trip);
        assert!(clean_rep.warnings.is_empty());
        let paras = preview_docx_paragraphs(&clean_docx).unwrap();
        assert_eq!(paras[0].kind, "heading");
        assert_eq!(paras[0].level, Some(1));
        assert_eq!(paras[0].text.as_deref(), Some("Hello World"));
        assert_eq!(paras[1].text.as_deref(), Some("Body text & more"));

        // 2. Complex .pptx with SmartArt, Animations, 2 Slide Masters, 3D chart, MP4 media, Math, Comments, VBA Macros, OLE, Fonts, Gradient BG
        let complex_pptx = make_zip_bytes(&[
            (
                "ppt/slides/slide1.xml",
                br#"<p:sld><p:cSld><p:bg><p:bgPr><a:gradFill/></p:bgPr></p:bg><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Deck Title</a:t></a:r></a:p><a:p><a:r><a:t>Bullet One</a:t></a:r></a:p><a14:m/></p:txBody></p:sp></p:spTree></p:cSld><p:transition/><p:timing/></p:sld>"#,
            ),
            ("ppt/notesSlides/notesSlide1.xml", br#"<p:notes><a:p><a:r><a:t>Speaker note</a:t></a:r></a:p></p:notes>"#),
            ("ppt/diagrams/data1.xml", br#"<dgm:dataModel/>"#),
            ("ppt/slideMasters/slideMaster1.xml", br#"<p:sldMaster/>"#),
            ("ppt/slideMasters/slideMaster2.xml", br#"<p:sldMaster/>"#),
            ("ppt/charts/chart1.xml", br#"<c:chartSpace><c:bar3DChart/></c:chartSpace>"#),
            ("ppt/media/demo.mp4", b"mp4"),
            ("ppt/comments/comment1.xml", br#"<p:cmLst/>"#),
            ("ppt/vbaProject.bin", b"vba"),
            ("ppt/embeddings/oleObject1.bin", b"ole"),
            ("ppt/fonts/font1.fntdata", b"fnt"),
        ]);

        let pptx_rep = inspect_pptx_fidelity(&complex_pptx);
        assert!(pptx_rep.lossy_round_trip);
        assert!(pptx_rep.has_macros);
        assert_eq!(pptx_rep.recommended_save_ext.as_deref(), Some("pptx"));
        for expected in [
            "SmartArt diagrams",
            "Animations & transitions",
            "Custom Slide Masters / Layouts",
            "Embedded Excel / 3D charts",
            "Embedded audio / video media",
            "Native math equations",
            "Slide comments",
            "VBA macros",
            "Embedded OLE objects",
            "Embedded fonts",
            "Gradient slide backgrounds",
        ] {
            assert!(
                pptx_rep.warnings.iter().any(|w| w == expected),
                "missing pptx warning {expected:?} in {:?}",
                pptx_rep.warnings
            );
        }

        let slides = preview_pptx_slides(&complex_pptx).unwrap();
        assert_eq!(slides.len(), 1);
        assert_eq!(slides[0].title, "Deck Title");
        assert_eq!(slides[0].bullets, vec!["Bullet One"]);
        assert_eq!(slides[0].notes.as_deref(), Some("Speaker note"));

        // 3. RTF fallback preview strips headers and decodes Unicode escapes
        let rtf = br#"{\rtf1\ansi{\fonttbl\f0 Calibri;}Hello \u20013? World\par Second line}"#;
        let rtf_paras = preview_rtf_paragraphs(rtf);
        assert_eq!(rtf_paras.len(), 2);
        assert_eq!(rtf_paras[0].text.as_deref(), Some("Hello 中 World"));
        assert_eq!(rtf_paras[1].text.as_deref(), Some("Second line"));
    }

    #[test]
    fn xlsx_openpyxl_styles_underline_00rrggbb_and_default_gridlines() {
        // Synthetic openpyxl-style .xlsx:
        // - Font 1: bold, `00FFFFFF` white text, NO `<u>` tag (must NOT emit `ul`)
        // - Font 2: explicit `<u/>` underline (MUST emit `ul: { s: 1 }`)
        // - Fill 2: solid `001F4E78` header blue (must resolve to `#1F4E78`, not dropped)
        // - Fill 3: solid `00000000` sentinel (must stay omitted)
        // - Sheet1: `<sheetView tabSelected="1" workbookViewId="0"/>` (omitted showGridLines => 1)
        // - Sheet2: `<sheetView showGridLines="0" workbookViewId="0"/>` (explicit 0 => 0)
        let openpyxl_xlsx = make_zip_bytes(&[
            (
                "[Content_Types].xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
            ),
            (
                "_rels/.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Q1 Budget" sheetId="1" r:id="rId1"/>
    <sheet name="Clean View" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#,
            ),
            (
                "xl/styles.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="3">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="00FFFFFF"/><name val="Calibri"/></font>
    <font><u/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="001F4E78"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="00000000"/></patternFill></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="4">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="0" xfId="0" applyFill="1"/>
  </cellXfs>
</styleSheet>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>
  <sheetData>
    <row r="1">
      <c r="A1" s="1" t="inlineStr"><is><t>Header</t></is></c>
      <c r="B1" s="2" t="inlineStr"><is><t>Underlined</t></is></c>
      <c r="C1" s="3" t="inlineStr"><is><t>ZeroFill</t></is></c>
    </row>
  </sheetData>
</worksheet>"#,
            ),
            (
                "xl/worksheets/sheet2.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>No Grid</t></is></c></row>
  </sheetData>
</worksheet>"#,
            ),
        ]);

        let loaded = xlsx_bytes_to_univer(&openpyxl_xlsx, "budget.xlsx").unwrap();
        let wb = &loaded.workbook;

        // 1. Default omitted showGridLines => 1; explicit showGridLines="0" => 0
        assert_eq!(wb["sheets"]["sheet_0"]["showGridlines"], 1);
        assert_eq!(wb["sheets"]["sheet_1"]["showGridlines"], 0);

        // 2. Bold header cell (A1) with 00FFFFFF font + 001F4E78 fill and NO <u> tag
        let s_a1_id = wb["sheets"]["sheet_0"]["cellData"]["0"]["0"]["s"]
            .as_str()
            .expect("A1 style id");
        let s_a1 = &wb["styles"][s_a1_id];
        assert_eq!(s_a1["bl"], 1);
        assert!(s_a1.get("ul").is_none(), "bold cell without <u> must not be underlined: {s_a1}");
        assert_eq!(s_a1["cl"]["rgb"], "#FFFFFF");
        assert_eq!(s_a1["bg"]["rgb"], "#1F4E78");

        // 3. Explicit <u> cell (B1) MUST have ul: { s: 1 }
        let s_b1_id = wb["sheets"]["sheet_0"]["cellData"]["0"]["1"]["s"]
            .as_str()
            .expect("B1 style id");
        let s_b1 = &wb["styles"][s_b1_id];
        assert_eq!(s_b1["ul"]["s"], 1);

        // 4. `00000000` fill sentinel (C1) must not produce a solid black fill
        if let Some(s_c1_id) = wb["sheets"]["sheet_0"]["cellData"]["0"]["2"]["s"].as_str() {
            assert!(wb["styles"][s_c1_id].get("bg").is_none());
        }
    }

    #[test]
    fn docx_complexity_metrics_streaming_scanner_triggers_on_thresholds() {
        // 1. Clean simple document (1 table, 2 cells, 1 section, 0 headers/footers, no track changes)
        let simple_docx = make_zip_bytes(&[(
            "word/document.xml",
            br#"<w:document><w:body><w:p><w:r><w:t>Simple</w:t></w:r></w:p><w:tbl><w:tblPr/><w:tr><w:tc><w:tcPr/><w:p/></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl><w:sectPr/></w:body></w:document>"#,
        )]);
        let rep_simple = inspect_docx_fidelity(&simple_docx);
        assert!(!rep_simple.is_complex_for_html_editor);
        assert_eq!(rep_simple.table_count, 1);
        assert_eq!(rep_simple.table_cell_count, 2);
        assert_eq!(rep_simple.section_count, 1);
        assert_eq!(rep_simple.header_footer_count, 0);
        assert!(rep_simple.doc_xml_bytes > 0);

        // 2. High cell count (> 5,000 cells, spanning multiple 64 KiB streaming chunks)
        let mut big_xml = String::from("<w:document><w:body><w:tbl><w:tr>");
        for _ in 0..5_010 {
            big_xml.push_str("<w:tc><w:tcPr/><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc>");
        }
        big_xml.push_str("</w:tr></w:tbl><w:sectPr/></w:body></w:document>");
        assert!(big_xml.len() > 200_000);
        let many_cells_docx = make_zip_bytes(&[("word/document.xml", big_xml.as_bytes())]);
        let rep_cells = inspect_docx_fidelity(&many_cells_docx);
        assert_eq!(rep_cells.table_count, 1);
        assert_eq!(rep_cells.table_cell_count, 5_010);
        assert_eq!(rep_cells.section_count, 1);
        assert_eq!(rep_cells.doc_xml_bytes, big_xml.len() as u64);
        assert!(rep_cells.is_complex_for_html_editor);

        // 3. Multi-header (> 2 header/footer XML parts) triggers complexity guard
        let multi_hf_docx = make_zip_bytes(&[
            ("word/document.xml", br#"<w:document><w:body><w:p/><w:sectPr/></w:body></w:document>"#),
            ("word/header1.xml", br#"<w:hdr><w:p><w:r><w:t>H1</w:t></w:r></w:p></w:hdr>"#),
            ("word/header2.xml", br#"<w:hdr><w:p><w:r><w:t>H2</w:t></w:r></w:p></w:hdr>"#),
            ("word/footer1.xml", br#"<w:ftr><w:p><w:r><w:t>F1</w:t></w:r></w:p></w:ftr>"#),
        ]);
        let rep_hf = inspect_docx_fidelity(&multi_hf_docx);
        assert_eq!(rep_hf.header_footer_count, 3);
        assert!(rep_hf.is_complex_for_html_editor);

        // 4. Multi-section (> 2 <w:sectPr>) triggers complexity guard
        let multi_sect_docx = make_zip_bytes(&[(
            "word/document.xml",
            br#"<w:document><w:body><w:p><w:pPr><w:sectPr/></w:pPr></w:p><w:p><w:pPr><w:sectPr/></w:pPr></w:p><w:sectPr/></w:body></w:document>"#,
        )]);
        let rep_sect = inspect_docx_fidelity(&multi_sect_docx);
        assert_eq!(rep_sect.section_count, 3);
        assert!(rep_sect.is_complex_for_html_editor);

        // 5. Track Changes (<w:ins>) triggers complexity guard
        let tracked_docx = make_zip_bytes(&[(
            "word/document.xml",
            br#"<w:document><w:body><w:p><w:ins w:id="1"><w:r><w:t>edit</w:t></w:r></w:ins></w:p><w:sectPr/></w:body></w:document>"#,
        )]);
        let rep_track = inspect_docx_fidelity(&tracked_docx);
        assert!(rep_track.is_complex_for_html_editor);
        assert!(rep_track.warnings.iter().any(|w| w == "Track Changes (revisions)"));
    }

    #[test]
    fn ooxml_watermark_inspector_and_stripper_handle_feishu_word_excel_pptx_and_preserve_logos() {
        // 1. Word DOCX with:
        //    - Feishu VML `cli_a79dd66c67ad900d` watermark in header1.xml
        //    - Feishu DrawingML `behindDoc="1"` rotated `cli_a79dd66c67ad900d` watermark in header2.xml
        //    - MS Word `<w:sdt>` gallery watermark + `PowerPlusWaterMarkObject` + `WordPictureWatermark` in header3.xml
        //    - Normal header text ("周报2024/5/17") AND inline `<wp:inline>` company logo in header1.xml (MUST remain 100% untouched!)
        let word_bytes = make_zip_bytes(&[
            (
                "word/document.xml",
                r#"<w:document><w:background w:color="FFFFFF"><v:background id="_x0000_s1025"><v:fill r:id="rId9" type="tile"/></v:background></w:background><w:body><w:p><w:r><w:t>周报2024/5/17 正文内容</w:t></w:r></w:p></w:body></w:document>"#.as_bytes(),
            ),
            (
                "word/header1.xml",
                r##"<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
                    <w:p><w:r><w:t>Acme Corp Weekly Header</w:t></w:r>
                    <w:r><w:drawing><wp:inline distT="0" distB="0"><wp:extent cx="914400" cy="304800"/><wp:docPr id="1" name="CompanyLogo.png"/><a:graphic/></wp:inline></w:drawing></w:r>
                    <w:r><w:pict><v:shape id="_x0000_s2050" style="position:absolute;width:468pt;height:117pt;rotation:315"><v:textpath string="cli_a79dd66c67ad900d"/></v:shape></w:pict></w:r></w:p>
                </w:hdr>"##.as_bytes(),
            ),
            (
                "word/header2.xml",
                r##"<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
                    <w:p><w:r><w:drawing><wp:anchor behindDoc="1" distT="0"><wp:positionH><wp:align>center</wp:align></wp:positionH><wp:extent cx="4572000" cy="2286000"/><wp:docPr id="2" name="Picture 2"/><a:graphic><a:xfrm rot="18900000"/><a:t>cli_a79dd66c67ad900d</a:t></a:graphic></wp:anchor></w:drawing></w:r></w:p>
                </w:hdr>"##.as_bytes(),
            ),
            (
                "word/header3.xml",
                r##"<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
                    <w:sdt><w:sdtPr><w:id w:val="12"/><w:docPartObj><w:docPartGallery w:val="Watermarks"/></w:docPartObj></w:sdtPr><w:sdtContent><w:p><w:r><w:pict><v:shape id="PowerPlusWaterMarkObject357" style="mso-position-horizontal:center;mso-position-vertical:center"/></w:pict></w:r></w:p></w:sdtContent></w:sdt>
                    <w:p><w:r><w:pict><v:shape id="WordPictureWatermark881" type="#_x0000_t75"><v:imagedata r:id="rId2" o:title="washout"/></v:shape></w:pict></w:r></w:p>
                </w:hdr>"##.as_bytes(),
            ),
            ("word/media/logo.png", b"\x89PNG\r\n\x1a\nRAW-BINARY-LOGO-BYTES"),
        ]);

        assert_eq!(inspect_ooxml_watermarks_bytes(&word_bytes, "docx"), 5);
        let docx_rep = inspect_docx_fidelity(&word_bytes);
        assert_eq!(docx_rep.watermark_count, Some(5));

        let (clean_word, stripped_word) = strip_ooxml_watermarks_bytes(&word_bytes, "docx").unwrap();
        assert_eq!(stripped_word, 5);
        assert_eq!(inspect_ooxml_watermarks_bytes(&clean_word, "docx"), 0);

        let mut z_word = zip::ZipArchive::new(Cursor::new(clean_word.as_slice())).unwrap();
        let h1 = read_zip_entry_string(&mut z_word, "word/header1.xml", 1024 * 1024).unwrap();
        assert!(h1.contains("Acme Corp Weekly Header"), "normal header text must remain intact");
        assert!(h1.contains("CompanyLogo.png"), "inline <wp:inline> header logo must remain intact");
        assert!(h1.contains("<wp:inline"), "inline <wp:inline> block must remain intact");
        assert!(!h1.contains("cli_a79dd66c67ad900d"), "Feishu VML watermark must be stripped");

        let h2 = read_zip_entry_string(&mut z_word, "word/header2.xml", 1024 * 1024).unwrap();
        assert!(!h2.contains("cli_a79dd66c67ad900d"));
        assert!(!h2.contains("<w:drawing>"));

        let h3 = read_zip_entry_string(&mut z_word, "word/header3.xml", 1024 * 1024).unwrap();
        assert!(!h3.contains("PowerPlusWaterMarkObject"));
        assert!(!h3.contains("WordPictureWatermark"));
        assert!(!h3.contains("Watermarks"));

        let doc_xml = read_zip_entry_string(&mut z_word, "word/document.xml", 1024 * 1024).unwrap();
        assert!(!doc_xml.contains("<w:background"));
        assert!(doc_xml.contains("周报2024/5/17 正文内容"));

        // Verify untouched binary entry survived raw_copy_file byte-for-bit
        let mut logo_buf = Vec::new();
        z_word.by_name("word/media/logo.png").unwrap().read_to_end(&mut logo_buf).unwrap();
        assert_eq!(logo_buf, b"\x89PNG\r\n\x1a\nRAW-BINARY-LOGO-BYTES");

        // 2. Nested <w:sdt>: outer content control holds normal header text + inner watermark <w:sdt>
        let nested_sdt = r#"<w:hdr><w:sdt><w:sdtPr><w:alias w:val="HeaderZone"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Keep Header Title</w:t></w:r></w:p><w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Watermarks"/></w:docPartObj></w:sdtPr><w:sdtContent><w:p><w:r><w:t>DRAFT</w:t></w:r></w:p></w:sdtContent></w:sdt></w:sdtContent></w:sdt></w:hdr>"#;
        let (nested_clean, nested_n) = sanitize_word_header_xml(nested_sdt);
        assert_eq!(nested_n, 1);
        assert!(nested_clean.contains("Keep Header Title"));
        assert!(!nested_clean.contains("Watermarks"));
        assert!(!nested_clean.contains("DRAFT"));

        // 3. Excel XLSX with `<picture r:id="rId1"/>` worksheet background + Feishu drawing anchor
        let xlsx_bytes = make_zip_bytes(&[
            (
                "xl/worksheets/sheet1.xml",
                br#"<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Data</t></is></c></row></sheetData><picture r:id="rId1"/></worksheet>"#,
            ),
            (
                "xl/drawings/drawing1.xml",
                br#"<xdr:wsDr><xdr:twoCellAnchor><xdr:sp><xdr:nvSpPr><xdr:cNvPr id="2" name="Watermark 1"/></xdr:nvSpPr></xdr:sp></xdr:twoCellAnchor><xdr:oneCellAnchor><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="3" name="ChartDiagram"/></xdr:nvPicPr></xdr:pic></xdr:oneCellAnchor></xdr:wsDr>"#,
            ),
        ]);
        assert_eq!(inspect_ooxml_watermarks_bytes(&xlsx_bytes, "xlsx"), 2);
        assert_eq!(inspect_xlsx_fidelity(&xlsx_bytes, "xlsx").watermark_count, Some(2));
        let (clean_xlsx, stripped_xlsx) = strip_ooxml_watermarks_bytes(&xlsx_bytes, "xlsx").unwrap();
        assert_eq!(stripped_xlsx, 2);
        let mut z_xlsx = zip::ZipArchive::new(Cursor::new(clean_xlsx.as_slice())).unwrap();
        let sh1 = read_zip_entry_string(&mut z_xlsx, "xl/worksheets/sheet1.xml", 1024 * 1024).unwrap();
        assert!(!sh1.contains("<picture"));
        assert!(sh1.contains("Data"));
        let dr1 = read_zip_entry_string(&mut z_xlsx, "xl/drawings/drawing1.xml", 1024 * 1024).unwrap();
        assert!(!dr1.contains("Watermark 1"));
        assert!(dr1.contains("ChartDiagram"));

        // 4. PowerPoint PPTX with slideMaster watermark + normal slide title
        let pptx_bytes = make_zip_bytes(&[
            (
                "ppt/slideMasters/slideMaster1.xml",
                br#"<p:sldMaster><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="9" name="FeishuBg"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>cli_a79dd66c67ad900d</a:t></a:r></a:p></p:txBody></p:sp><p:pic><p:nvPicPr><p:cNvPr id="10" name="MasterBrandLogo"/></p:nvPicPr></p:pic></p:spTree></p:cSld></p:sldMaster>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                br#"<p:sld><p:cSld><p:spTree><p:nvGrpSpPr/><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Q4 Review</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
            ),
        ]);
        assert_eq!(inspect_ooxml_watermarks_bytes(&pptx_bytes, "pptx"), 1);
        assert_eq!(inspect_pptx_fidelity(&pptx_bytes).watermark_count, Some(1));
        let (clean_pptx, stripped_pptx) = strip_ooxml_watermarks_bytes(&pptx_bytes, "pptx").unwrap();
        assert_eq!(stripped_pptx, 1);
        let mut z_pptx = zip::ZipArchive::new(Cursor::new(clean_pptx.as_slice())).unwrap();
        let sm1 = read_zip_entry_string(&mut z_pptx, "ppt/slideMasters/slideMaster1.xml", 1024 * 1024).unwrap();
        assert!(!sm1.contains("cli_a79dd66c67ad900d"));
        assert!(sm1.contains("MasterBrandLogo"));
        let sl1 = read_zip_entry_string(&mut z_pptx, "ppt/slides/slide1.xml", 1024 * 1024).unwrap();
        assert!(sl1.contains("Q4 Review"));
    }
}
