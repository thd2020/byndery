//! Binary Office/PDF file inspection, Windows `~$` Office lock detection,
//! fast `calamine` multi-format spreadsheet parsing (`.xlsx`, `.xlsm`, `.xlsb`,
//! `.xls`, `.ods`), and pure-Rust OLE2 (`cfb`) extractors for legacy Word 97-2003
//! (`.doc`) and PowerPoint 97-2003 (`.ppt`) files.

use crate::files::{atomic_write_bytes, mtime_ms};
use crate::paths::{native, normalize_path};
use base64::Engine;
use calamine::{open_workbook_auto, Data, HeaderRow, Reader};
use serde::{Deserialize, Serialize};
use std::io::{Read, Seek};
use std::path::{Path, PathBuf};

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
                        .chunks_exact(2)
                        .map(|c| u16::from_le_bytes([c[0], c[1]]))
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
            if (lcb - 4) % 12 != 0 {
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
                            .chunks_exact(2)
                            .map(|c| u16::from_le_bytes([c[0], c[1]]))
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
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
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
    let file = std::fs::File::open(&p).map_err(|e| e.to_string())?;
    let mut comp = cfb::CompoundFile::open(file)
        .map_err(|e| format!("Not a valid OLE2 PowerPoint 97-2003 (.ppt) file: {e}"))?;

    let ppt_stream = read_cfb_stream(&mut comp, &["/PowerPoint Document", "PowerPoint Document"])
        .ok_or("Missing PowerPoint Document stream in .ppt container")?;
    let pictures = read_cfb_stream(&mut comp, &["/Pictures", "Pictures"]);

    parse_ppt97_stream(&ppt_stream, pictures.as_deref())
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
}
