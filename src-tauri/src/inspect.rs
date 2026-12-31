//! Read-only binary, media, archive, SQLite, and font inspection backend.
//!
//! All inspection entry points are strictly bounded in memory and I/O so large
//! binaries, corrupted headers, zip bombs, and untrusted SQLite files cannot
//! crash, hang, or mutate files on disk.

use crate::files::ReadResult;
use crate::paths::{native, normalize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant, UNIX_EPOCH};

const MAX_TEXT: u64 = 8 * 1024 * 1024;
const SNIFF_BYTES: usize = 8 * 1024;
const JPEG_SCAN_CAP: usize = 64 * 1024;
const MAX_HEX_READ: usize = 65_536;
const MAX_SHA256_BYTES: u64 = 32 * 1024 * 1024;
const HEADER_PARSE_BYTES: usize = 256 * 1024;
const STRING_SCAN_BYTES: usize = 256 * 1024;
const MAX_STRINGS: usize = 200;
const MIN_STRING_LEN: usize = 4;
const MAX_STRING_LEN: usize = 256;
const MAX_ARCHIVE_ENTRIES: usize = 5_000;
const MAX_ARCHIVE_PREVIEW_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ARCHIVE_BINARY_ENTRY_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SQLITE_QUERY_LIMIT: usize = 500;
const MAX_SECTIONS: usize = 256;

// ---------------------------------------------------------------------------
// Public API types (camelCase matching src/shared/api.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileProbe {
    pub path: String,
    pub size: u64,
    pub mtime: f64,
    pub kind: String,
    pub mime: String,
    pub magic_label: String,
    pub is_text: bool,
    pub too_large_for_text: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<BTreeMap<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BinaryStructureField {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BinarySection {
    pub name: String,
    pub offset: String,
    pub size: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flags: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BinaryStructure {
    pub format: String,
    pub summary: String,
    pub fields: Vec<BinaryStructureField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sections: Option<Vec<BinarySection>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HexSlice {
    pub path: String,
    pub total_size: u64,
    pub offset: u64,
    pub bytes: Vec<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub magic_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structure: Option<BinaryStructure>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub strings: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveEntry {
    pub path: String,
    pub dir: bool,
    pub size: u64,
    pub compressed_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<f64>,
    pub encrypted: bool,
    pub previewable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveListing {
    pub path: String,
    pub format: String,
    pub total_entries: usize,
    pub truncated: bool,
    pub total_uncompressed: u64,
    pub total_compressed: u64,
    pub entries: Vec<ArchiveEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SqliteObject {
    pub kind: String,
    pub name: String,
    pub table_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub row_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sql: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SqliteOverview {
    pub path: String,
    pub page_size: u64,
    pub page_count: u64,
    pub encoding: String,
    pub journal_mode: String,
    pub objects: Vec<SqliteObject>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SqliteQueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_rows: Option<u64>,
    pub truncated: bool,
    pub elapsed_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FontFaceInfo {
    pub family: String,
    pub post_script_name: String,
    pub weight: u16,
    pub style: String,
    pub stretch: String,
    pub monospaced: bool,
    pub index: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FontOverview {
    pub path: String,
    pub size: u64,
    pub format: String,
    pub faces: Vec<FontFaceInfo>,
}

// ---------------------------------------------------------------------------
// Low-level safe readers & formatting helpers
// ---------------------------------------------------------------------------

fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn read_exact_up_to<R: Read>(reader: &mut R, limit: usize) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(limit.min(65_536));
    reader.take(limit as u64).read_to_end(&mut buf)?;
    Ok(buf)
}

fn read_at(file: &mut File, offset: u64, len: usize) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(offset)).ok()?;
    read_exact_up_to(file, len).ok()
}

fn u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let bytes: [u8; 2] = buf.get(off..off.checked_add(2)?)?.try_into().ok()?;
    Some(u16::from_le_bytes(bytes))
}

fn u16_be(buf: &[u8], off: usize) -> Option<u16> {
    let bytes: [u8; 2] = buf.get(off..off.checked_add(2)?)?.try_into().ok()?;
    Some(u16::from_be_bytes(bytes))
}

fn u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let bytes: [u8; 4] = buf.get(off..off.checked_add(4)?)?.try_into().ok()?;
    Some(u32::from_le_bytes(bytes))
}

fn u32_be(buf: &[u8], off: usize) -> Option<u32> {
    let bytes: [u8; 4] = buf.get(off..off.checked_add(4)?)?.try_into().ok()?;
    Some(u32::from_be_bytes(bytes))
}

fn i32_le(buf: &[u8], off: usize) -> Option<i32> {
    let bytes: [u8; 4] = buf.get(off..off.checked_add(4)?)?.try_into().ok()?;
    Some(i32::from_le_bytes(bytes))
}

fn u64_le(buf: &[u8], off: usize) -> Option<u64> {
    let bytes: [u8; 8] = buf.get(off..off.checked_add(8)?)?.try_into().ok()?;
    Some(u64::from_le_bytes(bytes))
}

fn u64_be(buf: &[u8], off: usize) -> Option<u64> {
    let bytes: [u8; 8] = buf.get(off..off.checked_add(8)?)?.try_into().ok()?;
    Some(u64::from_be_bytes(bytes))
}

fn u16_endian(buf: &[u8], off: usize, little: bool) -> Option<u16> {
    if little {
        u16_le(buf, off)
    } else {
        u16_be(buf, off)
    }
}

fn u32_endian(buf: &[u8], off: usize, little: bool) -> Option<u32> {
    if little {
        u32_le(buf, off)
    } else {
        u32_be(buf, off)
    }
}

fn u64_endian(buf: &[u8], off: usize, little: bool) -> Option<u64> {
    if little {
        u64_le(buf, off)
    } else {
        u64_be(buf, off)
    }
}

fn ext_lower(path: &str) -> String {
    let base = path.rsplit(['/', '\\']).next().unwrap_or("");
    match base.rfind('.') {
        Some(dot) if dot > 0 => base[dot + 1..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

fn filename_lower(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn format_size_short(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.0)
    } else if bytes < 1024 * 1024 * 1024 {
        format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2} GiB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

fn field(label: impl Into<String>, value: impl Into<String>) -> BinaryStructureField {
    BinaryStructureField {
        label: label.into(),
        value: value.into(),
    }
}

fn text_mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "json" | "jsonc" | "json5" | "jsonl" | "ndjson" => "application/json",
        "md" | "markdown" | "mdx" => "text/markdown",
        "html" | "htm" | "xhtml" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" | "jsx" => "text/javascript",
        "ts" | "mts" | "cts" | "tsx" => "text/typescript",
        "xml" | "xsl" | "xsd" | "plist" | "kml" | "gpx" | "opf" | "ncx" => "application/xml",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "ics" => "text/calendar",
        "eml" => "message/rfc822",
        "vcf" => "text/vcard",
        "geojson" => "application/geo+json",
        "pem" | "crt" | "cer" | "csr" => "application/x-pem-file",
        _ => "text/plain",
    }
}

// ---------------------------------------------------------------------------
// 1. Magic-byte classification & lightweight metadata extraction (`probe`)
// ---------------------------------------------------------------------------

struct SniffClassification {
    kind: &'static str,
    mime: &'static str,
    magic_label: String,
    is_text: bool,
    encoding: Option<&'static str>,
    bom: Option<bool>,
    cert_format: Option<&'static str>,
}

fn is_asn1_der_sequence(head: &[u8], total_size: u64) -> bool {
    if head.len() < 4 || head[0] != 0x30 {
        return false;
    }
    let len_byte = head[1];
    let (hdr_len, content_len) = if len_byte < 0x80 {
        (2usize, len_byte as u64)
    } else {
        let num_bytes = (len_byte & 0x7F) as usize;
        if num_bytes == 0 || num_bytes > 4 || head.len() < 2 + num_bytes {
            return false;
        }
        let mut v = 0u64;
        for &b in &head[2..2 + num_bytes] {
            v = (v << 8) | (b as u64);
        }
        (2 + num_bytes, v)
    };
    let expected = (hdr_len as u64).saturating_add(content_len);
    expected > 16 && expected <= total_size.saturating_add(4)
}

fn is_pe_magic(head: &[u8]) -> bool {
    if !head.starts_with(b"MZ") || head.len() < 64 {
        return false;
    }
    let Some(pe_off) = u32_le(head, 60).map(|v| v as usize) else {
        return false;
    };
    head.get(pe_off..pe_off.saturating_add(4)) == Some(b"PE\0\0")
}

fn is_bmp_magic(head: &[u8], ext: &str) -> bool {
    if !head.starts_with(b"BM") || head.len() < 26 {
        return false;
    }
    let dib_size = u32_le(head, 14).unwrap_or(0);
    let valid_dib = matches!(dib_size, 12 | 40 | 52 | 56 | 64 | 108 | 124);
    let reserved_zero = u32_le(head, 6) == Some(0);
    if ext == "bmp" {
        valid_dib || reserved_zero
    } else {
        valid_dib && reserved_zero
    }
}

fn is_valid_sfnt_otto(head: &[u8]) -> bool {
    if head.len() < 12 || !head.starts_with(b"OTTO") {
        return false;
    }
    let num_tables = u16_be(head, 4).unwrap_or(0);
    let search_range = u16_be(head, 6).unwrap_or(0);
    let entry_selector = u16_be(head, 8).unwrap_or(0);
    let range_shift = u16_be(head, 10).unwrap_or(0);
    (1..=256).contains(&num_tables)
        && search_range >= 16
        && search_range.is_multiple_of(16)
        && (search_range / 16).is_power_of_two()
        && entry_selector <= 12
        && range_shift == num_tables.saturating_mul(16).saturating_sub(search_range)
}

fn is_valid_id3v2(head: &[u8]) -> bool {
    // 10-byte ID3v2 header: "ID3", major version (2..=4), revision (0),
    // flags (low 4 bits unused/zero), and 4 syncsafe size bytes (MSB clear).
    head.len() >= 10
        && head.starts_with(b"ID3")
        && matches!(head[3], 2..=4)
        && head[4] == 0
        && (head[5] & 0x0F) == 0
        && ((head[6] | head[7] | head[8] | head[9]) & 0x80) == 0
}

fn is_ttf_magic(head: &[u8], ext: &str) -> bool {
    if head.len() < 12 {
        return false;
    }
    if head.starts_with(&[0x00, 0x01, 0x00, 0x00]) {
        let num_tables = u16_be(head, 4).unwrap_or(0);
        return ext == "ttf" || (1..=256).contains(&num_tables);
    }
    head.starts_with(b"true") && ext == "ttf"
}

fn is_ico_magic(head: &[u8], ext: &str) -> bool {
    if !head.starts_with(&[0x00, 0x00, 0x01, 0x00]) || head.len() < 22 {
        return false;
    }
    let count = u16_le(head, 4).unwrap_or(0);
    if count == 0 {
        return false;
    }
    ext == "ico" || (count <= 64 && head.get(9) == Some(&0))
}

fn ftyp_has_brand(head: &[u8], target: &[u8; 4]) -> bool {
    if head.len() < 12 || &head[4..8] != b"ftyp" {
        return false;
    }
    if &head[8..12] == target {
        return true;
    }
    let box_size = u32_be(head, 0).unwrap_or(0) as usize;
    let end = box_size.min(head.len()).min(256);
    let mut off = 16usize;
    while off + 4 <= end {
        if &head[off..off + 4] == target {
            return true;
        }
        off += 4;
    }
    false
}

fn is_macho_fat(head: &[u8], ext: &str) -> bool {
    if head.len() < 8 || !head.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE]) {
        return false;
    }
    if ext == "class" {
        return false;
    }
    let nfat = u32_be(head, 4).unwrap_or(0);
    (1..=20).contains(&nfat)
}

fn classify_head(head: &[u8], path: &str, size: u64) -> SniffClassification {
    let ext = ext_lower(path);
    let fname = filename_lower(path);
    let truncated = size > head.len() as u64;
    let bin = |kind: &'static str, mime: &'static str, magic_label: String| SniffClassification {
        kind,
        mime,
        magic_label,
        is_text: false,
        encoding: None,
        bom: None,
        cert_format: None,
    };

    // 1. SQLite 3 database.
    if head.starts_with(b"SQLite format 3\0") {
        return bin("sqlite", "application/vnd.sqlite3", "SQLite 3 Database".into());
    }

    // 2. PDF (ASCII prefix without NUL bytes; must precede text classification!).
    if head.starts_with(b"%PDF-") {
        return bin("pdf", "application/pdf", "PDF Document".into());
    }

    // 3. Raster images.
    if head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return bin("image", "image/png", "PNG Image".into());
    }
    if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return bin("image", "image/jpeg", "JPEG Image".into());
    }
    if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        return bin("image", "image/gif", "GIF Image".into());
    }
    if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        return bin("image", "image/webp", "WebP Image".into());
    }
    if is_bmp_magic(head, &ext) {
        return bin("image", "image/bmp", "BMP Image".into());
    }
    if is_ico_magic(head, &ext) {
        return bin("image", "image/x-icon", "Windows Icon (ICO)".into());
    }
    if ftyp_has_brand(head, b"avif") || ftyp_has_brand(head, b"avis") {
        return bin("image", "image/avif", "AVIF Image".into());
    }

    // 4. Fonts.
    if head.starts_with(b"wOF2") {
        return bin("font", "font/woff2", "WOFF2 Web Font".into());
    }
    if head.starts_with(b"wOFF") {
        return bin("font", "font/woff", "WOFF Web Font".into());
    }
    if is_valid_sfnt_otto(head) {
        return bin("font", "font/otf", "OpenType Font (OTF)".into());
    }
    if head.starts_with(b"ttcf") {
        return bin(
            "font",
            "font/collection",
            if ext == "otc" {
                "OpenType Collection (OTC)".into()
            } else {
                "TrueType Collection (TTC)".into()
            },
        );
    }
    if is_ttf_magic(head, &ext) {
        return bin("font", "font/ttf", "TrueType Font (TTF)".into());
    }

    // 5. Audio.
    if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WAVE" {
        return bin("audio", "audio/wav", "RIFF WAVE Audio".into());
    }
    if head.starts_with(b"fLaC") {
        return bin("audio", "audio/flac", "FLAC Audio".into());
    }
    if is_valid_id3v2(head)
        || (ext == "mp3" && head.len() >= 2 && head[0] == 0xFF && (head[1] & 0xE0) == 0xE0)
    {
        return bin("audio", "audio/mpeg", "MP3 Audio".into());
    }
    if head.starts_with(b"OggS") {
        let is_video = ext == "ogv" || head.windows(7).any(|w| w == b"\x80theora");
        if is_video {
            return bin("video", "video/ogg", "Ogg Video".into());
        }
        return bin(
            "audio",
            if ext == "opus" { "audio/opus" } else { "audio/ogg" },
            if ext == "opus" {
                "Opus Audio".into()
            } else {
                "Ogg Audio".into()
            },
        );
    }
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        if ext == "m4a"
            || ftyp_has_brand(head, b"M4A ")
            || ftyp_has_brand(head, b"M4B ")
        {
            return bin("audio", "audio/mp4", "MPEG-4 Audio (M4A)".into());
        }
        if ext == "mov" || &head[8..12] == b"qt  " {
            return bin("video", "video/quicktime", "QuickTime Video (MOV)".into());
        }
        return bin("video", "video/mp4", "MP4 Video".into());
    }

    // 6. Video (EBML: WebM / Matroska).
    if head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        let is_webm = ext == "webm" || head.windows(4).any(|w| w == b"webm");
        return bin(
            "video",
            if is_webm {
                "video/webm"
            } else {
                "video/x-matroska"
            },
            if is_webm {
                "WebM Video".into()
            } else {
                "Matroska Video (MKV)".into()
            },
        );
    }

    // 7. Archives.
    if head.starts_with(&[0x50, 0x4B, 0x03, 0x04])
        || head.starts_with(&[0x50, 0x4B, 0x05, 0x06])
        || head.starts_with(&[0x50, 0x4B, 0x07, 0x08])
    {
        let (mime, label) = match ext.as_str() {
            "jar" => ("application/java-archive", "Java Archive (JAR)"),
            "whl" => ("application/zip", "Python Wheel (WHL)"),
            "vsix" => ("application/zip", "VS Code Extension (VSIX)"),
            "nupkg" => ("application/zip", "NuGet Package (NUPKG)"),
            "xpi" => ("application/x-xpinstall", "Firefox Extension (XPI)"),
            "docx" => (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "Word Document (DOCX)",
            ),
            "xlsx" => (
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                "Excel Workbook (XLSX)",
            ),
            "pptx" => (
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                "PowerPoint Presentation (PPTX)",
            ),
            "odt" => ("application/vnd.oasis.opendocument.text", "OpenDocument Text (ODT)"),
            "ods" => ("application/vnd.oasis.opendocument.spreadsheet", "OpenDocument Spreadsheet (ODS)"),
            "odp" => ("application/vnd.oasis.opendocument.presentation", "OpenDocument Presentation (ODP)"),
            "apk" => ("application/vnd.android.package-archive", "Android Package (APK)"),
            "epub" => ("application/epub+zip", "EPUB Archive"),
            _ => ("application/zip", "ZIP Archive"),
        };
        return bin("archive", mime, label.into());
    }
    if head.starts_with(&[0x1F, 0x8B]) {
        let is_tar = fname.ends_with(".tar.gz") || fname.ends_with(".tgz");
        return bin(
            if is_tar { "archive" } else { "binary" },
            "application/gzip",
            if is_tar {
                "Gzipped TAR Archive".into()
            } else {
                "GZIP Compressed Data".into()
            },
        );
    }
    if head.starts_with(&[0x28, 0xB5, 0x2F, 0xFD]) {
        let is_tar = fname.ends_with(".tar.zst") || fname.ends_with(".tzst");
        return bin(
            if is_tar { "archive" } else { "binary" },
            "application/zstd",
            if is_tar {
                "Zstandard TAR Archive".into()
            } else {
                "Zstandard Compressed Data".into()
            },
        );
    }
    if head.get(257..262) == Some(b"ustar") || (ext == "tar" && size >= 512) {
        return bin("archive", "application/x-tar", "TAR Archive".into());
    }

    // 8. Executables & bytecode binaries.
    if head.starts_with(b"\x7fELF") {
        let label = match head.get(4).copied() {
            Some(1) => "ELF 32-bit Binary",
            Some(2) => "ELF 64-bit Binary",
            _ => "ELF Binary",
        };
        return bin("binary", "application/x-elf", label.into());
    }
    if is_pe_magic(head)
        || (head.starts_with(b"MZ")
            && matches!(ext.as_str(), "exe" | "dll" | "sys" | "ocx" | "efi")
            && head.contains(&0))
    {
        return bin(
            "binary",
            "application/vnd.microsoft.portable-executable",
            "Windows PE Executable".into(),
        );
    }
    if head.starts_with(&[0xFE, 0xED, 0xFA, 0xCE])
        || head.starts_with(&[0xCE, 0xFA, 0xED, 0xFE])
        || head.starts_with(&[0xFE, 0xED, 0xFA, 0xCF])
        || head.starts_with(&[0xCF, 0xFA, 0xED, 0xFE])
    {
        return bin("binary", "application/x-mach-binary", "Mach-O Binary".into());
    }
    if is_macho_fat(head, &ext) {
        return bin(
            "binary",
            "application/x-mach-binary",
            "Mach-O Universal Binary".into(),
        );
    }
    if head.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE]) {
        return bin("binary", "application/java-vm", "Java Class File".into());
    }
    if head.starts_with(b"\0asm") {
        return bin("binary", "application/wasm", "WebAssembly Binary".into());
    }

    // 8b. Binary ASN.1 DER X.509 certificates (`.der`, `.crt`, `.cer`, `.p7b`).
    if matches!(ext.as_str(), "der" | "crt" | "cer" | "p7b") && is_asn1_der_sequence(head, size) {
        return SniffClassification {
            kind: "binary",
            mime: "application/pkix-cert",
            magic_label: "DER X.509 Certificate".into(),
            is_text: false,
            encoding: None,
            bom: None,
            cert_format: Some("der"),
        };
    }

    // 9. Extension fallbacks for raw containerless audio/video streams.
    if matches!(ext.as_str(), "aac" | "m4a" | "opus")
        && (head.contains(&0)
            || crate::files::sniff_text_encoding(head, size, truncated).is_none())
    {
        let (mime, label) = match ext.as_str() {
            "aac" => ("audio/aac", "AAC Audio"),
            "m4a" => ("audio/mp4", "MPEG-4 Audio (M4A)"),
            _ => ("audio/opus", "Opus Audio"),
        };
        return bin("audio", mime, label.into());
    }
    if matches!(ext.as_str(), "ogv" | "mp4" | "m4v" | "mov" | "webm" | "mkv")
        && (head.contains(&0)
            || crate::files::sniff_text_encoding(head, size, truncated).is_none())
    {
        let (mime, label) = match ext.as_str() {
            "ogv" => ("video/ogg", "Ogg Video"),
            "mov" => ("video/quicktime", "QuickTime Video (MOV)"),
            "webm" => ("video/webm", "WebM Video"),
            "mkv" => ("video/x-matroska", "Matroska Video (MKV)"),
            _ => ("video/mp4", "MP4 Video"),
        };
        return bin("video", mime, label.into());
    }

    // 10. Text detection across UTF-8, UTF-16 LE/BE (with/without BOM), and legacy encodings
    // (GB18030, Shift-JIS, Big5, Windows-1252).
    if let Some(sniff) = crate::files::sniff_text_encoding(head, size, truncated) {
        if ext == "svg" && sniff.sample_text.to_ascii_lowercase().contains("<svg") {
            return SniffClassification {
                kind: "svg",
                mime: "image/svg+xml",
                magic_label: "SVG Vector Image".into(),
                is_text: true,
                encoding: Some(sniff.encoding),
                bom: Some(sniff.bom),
                cert_format: None,
            };
        }
        let is_pem_cert = matches!(ext.as_str(), "pem" | "crt" | "cer" | "csr")
            && sniff.sample_text.contains("-----BEGIN ");
        if is_pem_cert {
            return SniffClassification {
                kind: "text",
                mime: "application/x-pem-file",
                magic_label: "PEM Certificate / Key".into(),
                is_text: true,
                encoding: Some(sniff.encoding),
                bom: Some(sniff.bom),
                cert_format: Some("pem"),
            };
        }
        return SniffClassification {
            kind: "text",
            mime: text_mime_for_ext(&ext),
            magic_label: crate::files::format_encoding_label(sniff.encoding, sniff.bom),
            is_text: true,
            encoding: Some(sniff.encoding),
            bom: Some(sniff.bom),
            cert_format: None,
        };
    }

    // 11. Generic binary fallback.
    bin("binary", "application/octet-stream", "Binary Data".into())
}

fn png_color_type_name(ct: u8) -> &'static str {
    match ct {
        0 => "Grayscale",
        2 => "RGB",
        3 => "Indexed",
        4 => "Grayscale+Alpha",
        6 => "RGBA",
        _ => "Unknown",
    }
}

fn extract_png_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    if head.len() < 29 || head.get(12..16) != Some(b"IHDR") {
        return;
    }
    if let (Some(w), Some(h)) = (u32_be(head, 16), u32_be(head, 20)) {
        out.insert("width".into(), json!(w));
        out.insert("height".into(), json!(h));
    }
    if let Some(&depth) = head.get(24) {
        out.insert("bitDepth".into(), json!(depth));
    }
    if let Some(&ct) = head.get(25) {
        out.insert("colorType".into(), json!(png_color_type_name(ct)));
    }
}

fn parse_jpeg_sof(buf: &[u8]) -> Option<(u16, u16, u8, bool)> {
    if buf.len() < 4 || !buf.starts_with(&[0xFF, 0xD8]) {
        return None;
    }
    let mut i = 2usize;
    let mut steps = 0usize;
    while i < buf.len() && steps < 256 {
        steps += 1;
        // Advance to next 0xFF marker prefix.
        while i < buf.len() && buf[i] != 0xFF {
            i += 1;
        }
        while i < buf.len() && buf[i] == 0xFF {
            i += 1;
        }
        let marker = *buf.get(i)?;
        i += 1;
        if marker == 0x00 || marker == 0xD9 || marker == 0xDA {
            // Stuffed zero, EOI, or SOS (start of compressed scan).
            break;
        }
        if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        let seg_len = u16_be(buf, i)? as usize;
        if seg_len < 2 {
            break;
        }
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && seg_len >= 8 {
            let depth = *buf.get(i + 2)?;
            let height = u16_be(buf, i + 3)?;
            let width = u16_be(buf, i + 5)?;
            let progressive = marker == 0xC2 || marker == 0xCA;
            return Some((width, height, depth, progressive));
        }
        i = i.checked_add(seg_len)?;
    }
    None
}

fn extract_jpeg_meta(head: &[u8], file: &mut File, out: &mut BTreeMap<String, Value>) {
    let sof = parse_jpeg_sof(head).or_else(|| {
        let extended = read_at(file, 0, JPEG_SCAN_CAP)?;
        parse_jpeg_sof(&extended)
    });
    if let Some((w, h, depth, progressive)) = sof {
        out.insert("width".into(), json!(w));
        out.insert("height".into(), json!(h));
        out.insert("bitDepth".into(), json!(depth));
        if progressive {
            out.insert("progressive".into(), json!(true));
        }
    }
}

fn extract_gif_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    if let (Some(w), Some(h)) = (u16_le(head, 6), u16_le(head, 8)) {
        out.insert("width".into(), json!(w));
        out.insert("height".into(), json!(h));
    }
    if let Some(ver) = head.get(3..6).and_then(|b| std::str::from_utf8(b).ok()) {
        out.insert("version".into(), json!(ver));
    }
}

fn extract_bmp_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    let Some(dib_size) = u32_le(head, 14) else {
        return;
    };
    if dib_size == 12 {
        if let (Some(w), Some(h)) = (u16_le(head, 18), u16_le(head, 20)) {
            out.insert("width".into(), json!(w));
            out.insert("height".into(), json!(h));
        }
        if let Some(depth) = u16_le(head, 24) {
            out.insert("bitDepth".into(), json!(depth));
        }
    } else if dib_size >= 40 {
        if let (Some(w), Some(h)) = (i32_le(head, 18), i32_le(head, 22)) {
            out.insert("width".into(), json!(w.unsigned_abs()));
            out.insert("height".into(), json!(h.unsigned_abs()));
        }
        if let Some(depth) = u16_le(head, 28) {
            out.insert("bitDepth".into(), json!(depth));
        }
    }
}

fn extract_webp_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    let Some(chunk) = head.get(12..16) else {
        return;
    };
    match chunk {
        b"VP8 " => {
            if head.get(23..26) == Some(&[0x9D, 0x01, 0x2A]) {
                if let (Some(w), Some(h)) = (u16_le(head, 26), u16_le(head, 28)) {
                    out.insert("width".into(), json!(w & 0x3FFF));
                    out.insert("height".into(), json!(h & 0x3FFF));
                }
            }
        }
        b"VP8L" => {
            if head.get(20) == Some(&0x2F) {
                if let Some(bits) = u32_le(head, 21) {
                    let w = (bits & 0x3FFF) + 1;
                    let h = ((bits >> 14) & 0x3FFF) + 1;
                    out.insert("width".into(), json!(w));
                    out.insert("height".into(), json!(h));
                    out.insert("lossless".into(), json!(true));
                }
            }
        }
        b"VP8X" => {
            if let Some(b) = head.get(20..30) {
                let flags = b[0];
                let w = 1 + (b[4] as u32 | ((b[5] as u32) << 8) | ((b[6] as u32) << 16));
                let h = 1 + (b[7] as u32 | ((b[8] as u32) << 8) | ((b[9] as u32) << 16));
                out.insert("width".into(), json!(w));
                out.insert("height".into(), json!(h));
                if flags & 0x10 != 0 {
                    out.insert("alpha".into(), json!(true));
                }
                if flags & 0x02 != 0 {
                    out.insert("animated".into(), json!(true));
                }
            }
        }
        _ => {}
    }
}

fn extract_ico_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    if let Some(count) = u16_le(head, 4) {
        out.insert("imageCount".into(), json!(count));
    }
    if let (Some(&w), Some(&h)) = (head.get(6), head.get(7)) {
        out.insert("width".into(), json!(if w == 0 { 256u32 } else { w as u32 }));
        out.insert("height".into(), json!(if h == 0 { 256u32 } else { h as u32 }));
    }
}

fn extract_wav_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    let mut off = 12usize;
    let mut byte_rate = 0u32;
    let mut data_size: Option<u32> = None;
    let mut steps = 0usize;
    while off + 8 <= head.len() && steps < 64 {
        steps += 1;
        let id = &head[off..off + 4];
        let Some(chunk_len) = u32_le(head, off + 4) else {
            break;
        };
        let payload = off + 8;
        if id == b"fmt " && payload + 16 <= head.len() {
            if let Some(ch) = u16_le(head, payload + 2) {
                out.insert("channels".into(), json!(ch));
            }
            if let Some(sr) = u32_le(head, payload + 4) {
                out.insert("sampleRate".into(), json!(sr));
            }
            if let Some(br) = u32_le(head, payload + 8) {
                byte_rate = br;
            }
            if let Some(bits) = u16_le(head, payload + 14) {
                out.insert("bitDepth".into(), json!(bits));
            }
        } else if id == b"data" {
            data_size = Some(chunk_len);
            break;
        }
        let padded = (chunk_len as usize).saturating_add(chunk_len as usize & 1);
        let Some(next) = payload.checked_add(padded) else {
            break;
        };
        if next <= off {
            break;
        }
        off = next;
    }
    if let Some(ds) = data_size {
        if byte_rate > 0 {
            let secs = ((ds as f64 / byte_rate as f64) * 100.0).round() / 100.0;
            out.insert("durationSec".into(), json!(secs));
        }
    }
}

fn extract_flac_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    // Magic "fLaC" (4 bytes) + block header (4 bytes) + STREAMINFO (34 bytes).
    if head.len() < 42 || !head.starts_with(b"fLaC") {
        return;
    }
    let block_type = head[4] & 0x7F;
    let block_len = ((head[5] as usize) << 16) | ((head[6] as usize) << 8) | (head[7] as usize);
    if block_type != 0 || block_len < 34 {
        return;
    }
    // STREAMINFO starts at byte 8; sampleRate/channels/bps/totalSamples sit at offset +10..+18.
    let s = &head[18..26];
    let sample_rate = ((s[0] as u32) << 12) | ((s[1] as u32) << 4) | ((s[2] as u32) >> 4);
    let channels = ((s[2] >> 1) & 0x07) + 1;
    let bits_per_sample = (((s[2] & 0x01) << 4) | (s[3] >> 4)) + 1;
    let total_samples = (((s[3] & 0x0F) as u64) << 32)
        | ((s[4] as u64) << 24)
        | ((s[5] as u64) << 16)
        | ((s[6] as u64) << 8)
        | (s[7] as u64);

    if sample_rate > 0 {
        out.insert("sampleRate".into(), json!(sample_rate));
    }
    out.insert("channels".into(), json!(channels));
    out.insert("bitsPerSample".into(), json!(bits_per_sample));
    if sample_rate > 0 && total_samples > 0 {
        let secs = ((total_samples as f64 / sample_rate as f64) * 100.0).round() / 100.0;
        out.insert("durationSec".into(), json!(secs));
    }
}

fn synchsafe_u32(bytes: &[u8]) -> Option<u32> {
    if bytes.len() < 4 || bytes[..4].iter().any(|&b| b & 0x80 != 0) {
        return None;
    }
    Some(
        ((bytes[0] as u32) << 21)
            | ((bytes[1] as u32) << 14)
            | ((bytes[2] as u32) << 7)
            | (bytes[3] as u32),
    )
}

fn decode_id3_text(payload: &[u8]) -> Option<String> {
    let (&enc, raw) = payload.split_first()?;
    let decoded = match enc {
        0 => {
            // ISO-8859-1
            let trimmed = raw.split(|&b| b == 0).next().unwrap_or(raw);
            trimmed.iter().map(|&b| b as char).collect::<String>()
        }
        1 => {
            // UTF-16 with BOM
            if raw.len() < 2 {
                return None;
            }
            let (le, body) = match (raw[0], raw[1]) {
                (0xFF, 0xFE) => (true, &raw[2..]),
                (0xFE, 0xFF) => (false, &raw[2..]),
                _ => (true, raw),
            };
            let mut units = Vec::with_capacity(body.len() / 2);
            let mut idx = 0usize;
            while idx + 1 < body.len() {
                let u = if le {
                    u16::from_le_bytes([body[idx], body[idx + 1]])
                } else {
                    u16::from_be_bytes([body[idx], body[idx + 1]])
                };
                if u == 0 {
                    break;
                }
                units.push(u);
                idx += 2;
            }
            String::from_utf16_lossy(&units)
        }
        2 => {
            // UTF-16BE without BOM
            let mut units = Vec::with_capacity(raw.len() / 2);
            let mut idx = 0usize;
            while idx + 1 < raw.len() {
                let u = u16::from_be_bytes([raw[idx], raw[idx + 1]]);
                if u == 0 {
                    break;
                }
                units.push(u);
                idx += 2;
            }
            String::from_utf16_lossy(&units)
        }
        3 => {
            // UTF-8
            let trimmed = raw.split(|&b| b == 0).next().unwrap_or(raw);
            String::from_utf8_lossy(trimmed).into_owned()
        }
        _ => return None,
    };
    let clean = decoded.trim().to_string();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn extract_id3_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    if head.len() < 10 || !head.starts_with(b"ID3") {
        return;
    }
    let ver_major = head[3];
    let flags = head[5];
    let Some(tag_size) = synchsafe_u32(&head[6..10]).map(|v| v as usize) else {
        return;
    };
    let tag_end = (10usize.saturating_add(tag_size)).min(head.len());
    let mut off = 10usize;
    // Skip optional extended header for v2.3 / v2.4.
    if (ver_major == 3 || ver_major == 4) && (flags & 0x40 != 0) && off + 4 <= tag_end {
        let ext_len = if ver_major == 4 {
            synchsafe_u32(&head[off..off + 4]).unwrap_or(0) as usize
        } else {
            (u32_be(head, off).unwrap_or(0) as usize).saturating_add(4)
        };
        off = off.saturating_add(ext_len).min(tag_end);
    }

    let mut steps = 0usize;
    if ver_major == 2 {
        while off + 6 <= tag_end && steps < 64 {
            steps += 1;
            let id = &head[off..off + 3];
            if id == [0, 0, 0] {
                break;
            }
            let frame_len = ((head[off + 3] as usize) << 16)
                | ((head[off + 4] as usize) << 8)
                | (head[off + 5] as usize);
            let payload_start = off + 6;
            let Some(payload_end) = payload_start.checked_add(frame_len) else {
                break;
            };
            if frame_len == 0 || payload_end > tag_end {
                break;
            }
            let key = match id {
                b"TT2" => Some("title"),
                b"TP1" => Some("artist"),
                b"TAL" => Some("album"),
                _ => None,
            };
            if let Some(k) = key {
                if let Some(val) = decode_id3_text(&head[payload_start..payload_end]) {
                    out.entry(k.into()).or_insert_with(|| json!(val));
                }
            }
            off = payload_end;
        }
    } else if ver_major == 3 || ver_major == 4 {
        while off + 10 <= tag_end && steps < 64 {
            steps += 1;
            let id = &head[off..off + 4];
            if id == [0, 0, 0, 0] {
                break;
            }
            let frame_len = if ver_major == 4 {
                synchsafe_u32(&head[off + 4..off + 8]).unwrap_or(0) as usize
            } else {
                u32_be(head, off + 4).unwrap_or(0) as usize
            };
            let payload_start = off + 10;
            let Some(payload_end) = payload_start.checked_add(frame_len) else {
                break;
            };
            if frame_len == 0 || payload_end > tag_end {
                break;
            }
            let key = match id {
                b"TIT2" => Some("title"),
                b"TPE1" => Some("artist"),
                b"TALB" => Some("album"),
                b"TYER" | b"TDRC" => Some("year"),
                _ => None,
            };
            if let Some(k) = key {
                if let Some(val) = decode_id3_text(&head[payload_start..payload_end]) {
                    out.entry(k.into()).or_insert_with(|| json!(val));
                }
            }
            off = payload_end;
        }
    }
}

fn extract_pdf_meta(head: &[u8], out: &mut BTreeMap<String, Value>) {
    if !head.starts_with(b"%PDF-") {
        return;
    }
    let ver: String = head[5..]
        .iter()
        .take(12)
        .copied()
        .take_while(|&b| b.is_ascii_digit() || b == b'.')
        .map(|b| b as char)
        .collect();
    if !ver.is_empty() {
        out.insert("version".into(), json!(ver));
    }
}

/// Probes a file on disk using only its metadata and first 8 KiB (never loads the whole file).
/// Returns `None` if the path does not exist or is not a regular file.
pub fn probe(path: &str) -> Option<FileProbe> {
    let native_path = native(path);
    let meta = std::fs::metadata(&native_path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    let mtime = mtime_ms(&meta);

    let mut file = File::open(&native_path).ok()?;
    let head = read_exact_up_to(&mut file, SNIFF_BYTES).ok()?;
    let cls = classify_head(&head, path, size);

    let mut metadata = BTreeMap::new();
    if let Some(enc) = cls.encoding {
        metadata.insert("encoding".into(), json!(enc));
    }
    if let Some(bom) = cls.bom {
        metadata.insert("bom".into(), json!(bom));
    }
    if let Some(cf) = cls.cert_format {
        metadata.insert("certFormat".into(), json!(cf));
    }
    match cls.mime {
        "image/png" => extract_png_meta(&head, &mut metadata),
        "image/jpeg" => extract_jpeg_meta(&head, &mut file, &mut metadata),
        "image/gif" => extract_gif_meta(&head, &mut metadata),
        "image/bmp" => extract_bmp_meta(&head, &mut metadata),
        "image/webp" => extract_webp_meta(&head, &mut metadata),
        "image/x-icon" => extract_ico_meta(&head, &mut metadata),
        "audio/wav" => extract_wav_meta(&head, &mut metadata),
        "audio/flac" => extract_flac_meta(&head, &mut metadata),
        "audio/mpeg" => extract_id3_meta(&head, &mut metadata),
        "application/pdf" => extract_pdf_meta(&head, &mut metadata),
        _ => {}
    }

    Some(FileProbe {
        path: normalize(path),
        size,
        mtime,
        kind: cls.kind.to_string(),
        mime: cls.mime.to_string(),
        magic_label: cls.magic_label,
        is_text: cls.is_text,
        too_large_for_text: cls.is_text && size > MAX_TEXT,
        metadata: if metadata.is_empty() {
            None
        } else {
            Some(metadata)
        },
    })
}

// ---------------------------------------------------------------------------
// 2. Hex inspector, SHA-256, structured binary header parsers, strings (`read_hex`)
// ---------------------------------------------------------------------------

fn compute_sha256(file: &mut File) -> Option<String> {
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(hex::encode(hasher.finalize()))
}

fn extract_ascii_strings(buf: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    for (i, &b) in buf.iter().enumerate() {
        let printable = (0x20..=0x7E).contains(&b);
        if printable {
            if start.is_none() {
                start = Some(i);
            }
        } else if let Some(s) = start.take() {
            if i - s >= MIN_STRING_LEN {
                let end = i.min(s + MAX_STRING_LEN);
                if let Ok(text) = std::str::from_utf8(&buf[s..end]) {
                    let trimmed = text.trim();
                    if trimmed.len() >= MIN_STRING_LEN {
                        out.push(trimmed.to_string());
                        if out.len() >= MAX_STRINGS {
                            return out;
                        }
                    }
                }
            }
        }
    }
    if let Some(s) = start {
        if buf.len() - s >= MIN_STRING_LEN && out.len() < MAX_STRINGS {
            let end = buf.len().min(s + MAX_STRING_LEN);
            if let Ok(text) = std::str::from_utf8(&buf[s..end]) {
                let trimmed = text.trim();
                if trimmed.len() >= MIN_STRING_LEN {
                    out.push(trimmed.to_string());
                }
            }
        }
    }
    out
}

fn read_c_string(table: &[u8], offset: usize, max_len: usize) -> Option<String> {
    let slice = table.get(offset..)?;
    let end = slice
        .iter()
        .take(max_len)
        .position(|&b| b == 0)
        .unwrap_or_else(|| slice.len().min(max_len));
    let s = std::str::from_utf8(&slice[..end]).ok()?.trim();
    if s.is_empty() {
        None
    } else {
        Some(s.to_string())
    }
}

fn read_slice_from_buf_or_file(
    head: &[u8],
    file: Option<&mut File>,
    offset: u64,
    len: usize,
) -> Option<Vec<u8>> {
    if len == 0 {
        return Some(Vec::new());
    }
    if let Ok(start) = usize::try_from(offset) {
        if let Some(end) = start.checked_add(len) {
            if end <= head.len() {
                return Some(head[start..end].to_vec());
            }
        }
    }
    let f = file?;
    let data = read_at(f, offset, len)?;
    if data.len() == len {
        Some(data)
    } else {
        None
    }
}

fn parse_elf(head: &[u8], mut file: Option<&mut File>, total_size: u64) -> Option<BinaryStructure> {
    if head.len() < 52 || !head.starts_with(b"\x7fELF") {
        return None;
    }
    let class = head[4];
    let data_enc = head[5];
    let osabi = head[7];

    let is_64 = match class {
        1 => false,
        2 => true,
        _ => return None,
    };
    if is_64 && head.len() < 64 {
        return None;
    }
    let little = match data_enc {
        1 => true,
        2 => false,
        _ => return None,
    };

    let e_type = u16_endian(head, 16, little)?;
    let e_machine = u16_endian(head, 18, little)?;
    let (e_entry, e_shoff, e_phnum, e_shentsize, e_shnum, e_shstrndx) = if is_64 {
        (
            u64_endian(head, 24, little)?,
            u64_endian(head, 40, little)?,
            u16_endian(head, 56, little)?,
            u16_endian(head, 58, little)?,
            u16_endian(head, 60, little)?,
            u16_endian(head, 62, little)?,
        )
    } else {
        (
            u32_endian(head, 24, little)? as u64,
            u32_endian(head, 32, little)? as u64,
            u16_endian(head, 44, little)?,
            u16_endian(head, 46, little)?,
            u16_endian(head, 48, little)?,
            u16_endian(head, 50, little)?,
        )
    };

    let class_str = if is_64 { "ELF64 (64-bit)" } else { "ELF32 (32-bit)" };
    let endian_str = if little { "Little Endian" } else { "Big Endian" };
    let osabi_str = match osabi {
        0 => "UNIX System V",
        1 => "HP-UX",
        2 => "NetBSD",
        3 => "GNU/Linux",
        6 => "Solaris",
        9 => "FreeBSD",
        12 => "OpenBSD",
        _ => "Other",
    };
    let type_str = match e_type {
        1 => "ET_REL (Relocatable)",
        2 => "ET_EXEC (Executable)",
        3 => "ET_DYN (Shared / PIE)",
        4 => "ET_CORE (Core dump)",
        _ => "Unknown",
    };
    let machine_str = match e_machine {
        3 => "x86 (i386)",
        8 => "MIPS",
        20 => "PowerPC",
        21 => "PowerPC64",
        40 => "ARM",
        50 => "IA-64",
        62 => "x86_64 (AMD64)",
        183 => "AArch64 (ARM64)",
        243 => "RISC-V",
        _ => "Other",
    };
    let entry_str = if is_64 {
        format!("0x{e_entry:016x}")
    } else {
        format!("0x{e_entry:08x}")
    };

    let fields = vec![
        field("Class", class_str),
        field("Endianness", endian_str),
        field("OS/ABI", osabi_str),
        field("Type", type_str),
        field("Machine", machine_str),
        field("Entry Point", entry_str),
        field("Program Headers", e_phnum.to_string()),
        field("Section Headers", e_shnum.to_string()),
    ];

    let mut sections = Vec::new();
    let min_ent = if is_64 { 64usize } else { 40usize };
    let sh_ent = e_shentsize as usize;
    let sh_count = (e_shnum as usize).min(MAX_SECTIONS);

    if e_shoff > 0 && sh_count > 0 && sh_ent >= min_ent && sh_ent <= 256 {
        if let Some(table_len) = sh_count.checked_mul(sh_ent) {
            if e_shoff.saturating_add(table_len as u64) <= total_size {
                if let Some(sh_table) =
                    read_slice_from_buf_or_file(head, file.as_deref_mut(), e_shoff, table_len)
                {
                    // Load .shstrtab if index is valid and within 64 KiB cap.
                    let shstrtab = if (e_shstrndx as usize) < sh_count {
                        let str_off = (e_shstrndx as usize) * sh_ent;
                        let (tab_file_off, tab_size) = if is_64 {
                            (
                                u64_endian(&sh_table, str_off + 24, little).unwrap_or(0),
                                u64_endian(&sh_table, str_off + 32, little).unwrap_or(0),
                            )
                        } else {
                            (
                                u32_endian(&sh_table, str_off + 16, little).unwrap_or(0) as u64,
                                u32_endian(&sh_table, str_off + 20, little).unwrap_or(0) as u64,
                            )
                        };
                        if tab_size > 0
                            && tab_size <= 64 * 1024
                            && tab_file_off.saturating_add(tab_size) <= total_size
                        {
                            read_slice_from_buf_or_file(
                                head,
                                file,
                                tab_file_off,
                                tab_size as usize,
                            )
                        } else {
                            None
                        }
                    } else {
                        None
                    };

                    for i in 0..sh_count {
                        let base = i * sh_ent;
                        let Some(sh_name_off) = u32_endian(&sh_table, base, little) else {
                            break;
                        };
                        let Some(sh_type) = u32_endian(&sh_table, base + 4, little) else {
                            break;
                        };
                        let (sh_flags, sh_offset, sh_size) = if is_64 {
                            (
                                u64_endian(&sh_table, base + 8, little).unwrap_or(0),
                                u64_endian(&sh_table, base + 24, little).unwrap_or(0),
                                u64_endian(&sh_table, base + 32, little).unwrap_or(0),
                            )
                        } else {
                            (
                                u32_endian(&sh_table, base + 8, little).unwrap_or(0) as u64,
                                u32_endian(&sh_table, base + 16, little).unwrap_or(0) as u64,
                                u32_endian(&sh_table, base + 20, little).unwrap_or(0) as u64,
                            )
                        };

                        if i == 0 && sh_type == 0 && sh_size == 0 {
                            continue;
                        }

                        let name = shstrtab
                            .as_deref()
                            .and_then(|t| read_c_string(t, sh_name_off as usize, 128))
                            .unwrap_or_else(|| format!("section_{i}"));

                        let mut fl = String::new();
                        if sh_flags & 0x1 != 0 {
                            fl.push('W');
                        }
                        if sh_flags & 0x2 != 0 {
                            fl.push('A');
                        }
                        if sh_flags & 0x4 != 0 {
                            fl.push('X');
                        }
                        let flags = if fl.is_empty() { None } else { Some(fl) };

                        let detail = match sh_type {
                            1 => "PROGBITS",
                            2 => "SYMTAB",
                            3 => "STRTAB",
                            4 => "RELA",
                            5 => "HASH",
                            6 => "DYNAMIC",
                            7 => "NOTE",
                            8 => "NOBITS",
                            9 => "REL",
                            11 => "DYNSYM",
                            14 => "INIT_ARRAY",
                            15 => "FINI_ARRAY",
                            _ => "OTHER",
                        };

                        sections.push(BinarySection {
                            name,
                            offset: format!("0x{sh_offset:08x}"),
                            size: format_size_short(sh_size),
                            flags,
                            detail: Some(detail.to_string()),
                        });
                    }
                }
            }
        }
    }

    let summary = format!(
        "{} · {} · {} · {} sections",
        if is_64 { "ELF64" } else { "ELF32" },
        machine_str,
        type_str.split(' ').next().unwrap_or("ELF"),
        e_shnum
    );

    Some(BinaryStructure {
        format: "ELF (Executable and Linkable Format)".into(),
        summary,
        fields,
        sections: if sections.is_empty() {
            None
        } else {
            Some(sections)
        },
    })
}

fn parse_pe(head: &[u8]) -> Option<BinaryStructure> {
    if head.len() < 64 || !head.starts_with(b"MZ") {
        return None;
    }
    let pe_off = u32_le(head, 60)? as usize;
    if head.get(pe_off..pe_off.checked_add(4)?) != Some(b"PE\0\0") {
        return None;
    }
    let coff = pe_off.checked_add(4)?;
    if coff.checked_add(20)? > head.len() {
        return None;
    }
    let machine = u16_le(head, coff)?;
    let num_sections = u16_le(head, coff + 2)?;
    let timestamp = u32_le(head, coff + 4)?;
    let opt_size = u16_le(head, coff + 16)? as usize;
    let characteristics = u16_le(head, coff + 18)?;

    let machine_str = match machine {
        0x8664 => "x64 (AMD64)",
        0x014C => "x86 (i386)",
        0xAA64 => "ARM64 (AArch64)",
        0x01C4 => "ARMv7 Thumb-2",
        0x5064 => "RISC-V 64",
        _ => "Unknown",
    };

    let opt = coff + 20;
    let opt_magic = if opt_size >= 2 {
        u16_le(head, opt)
    } else {
        None
    };
    let pe_variant = match opt_magic {
        Some(0x010B) => "PE32 (32-bit)",
        Some(0x020B) => "PE32+ (64-bit)",
        Some(0x0107) => "ROM Image",
        _ => "COFF",
    };
    let entry_rva = if opt_size >= 20 {
        u32_le(head, opt + 16)
    } else {
        None
    };
    let subsystem = if opt_size >= 70 {
        u16_le(head, opt + 68)
    } else {
        None
    };
    let subsystem_str = match subsystem {
        Some(1) => "Native",
        Some(2) => "Windows GUI",
        Some(3) => "Windows Console",
        Some(7) => "POSIX CUI",
        Some(9) => "Windows CE GUI",
        Some(10) => "EFI Application",
        Some(11) => "EFI Boot Service Driver",
        Some(12) => "EFI Runtime Driver",
        Some(14) => "Xbox",
        Some(v) => return_pe_subsystem_other(v),
        None => "None",
    };

    let mut fields = vec![
        field("Format", pe_variant),
        field("Machine", machine_str),
        field("Subsystem", subsystem_str),
        field("Sections", num_sections.to_string()),
        field("Timestamp", format!("0x{timestamp:08x} ({timestamp})")),
    ];
    if let Some(rva) = entry_rva {
        fields.push(field("Entry Point RVA", format!("0x{rva:08x}")));
    }
    let kind_flag = if characteristics & 0x2000 != 0 {
        "DLL"
    } else if characteristics & 0x0002 != 0 {
        "Executable"
    } else {
        "Object"
    };
    fields.push(field("Image Type", kind_flag));

    let mut sections = Vec::new();
    if let Some(sec_base) = opt.checked_add(opt_size) {
        let count = (num_sections as usize).min(MAX_SECTIONS);
        for i in 0..count {
            let Some(s_off) = sec_base.checked_add(i * 40) else {
                break;
            };
            if s_off.saturating_add(40) > head.len() {
                break;
            }
            let raw_name = &head[s_off..s_off + 8];
            let end = raw_name.iter().position(|&b| b == 0).unwrap_or(8);
            let name = String::from_utf8_lossy(&raw_name[..end]).trim().to_string();
            let name = if name.is_empty() {
                format!("section_{i}")
            } else {
                name
            };
            let virtual_size = u32_le(head, s_off + 8).unwrap_or(0);
            let virtual_addr = u32_le(head, s_off + 12).unwrap_or(0);
            let raw_size = u32_le(head, s_off + 16).unwrap_or(0);
            let raw_ptr = u32_le(head, s_off + 20).unwrap_or(0);
            let sec_chars = u32_le(head, s_off + 36).unwrap_or(0);

            let mut fl = String::new();
            if sec_chars & 0x4000_0000 != 0 {
                fl.push('R');
            }
            if sec_chars & 0x8000_0000 != 0 {
                fl.push('W');
            }
            if sec_chars & 0x2000_0000 != 0 {
                fl.push('X');
            }

            sections.push(BinarySection {
                name,
                offset: format!("0x{raw_ptr:08x}"),
                size: format_size_short(raw_size as u64),
                flags: if fl.is_empty() { None } else { Some(fl) },
                detail: Some(format!(
                    "VA 0x{virtual_addr:08x} · VSize {}",
                    format_size_short(virtual_size as u64)
                )),
            });
        }
    }

    let summary = format!("{pe_variant} · {machine_str} · {subsystem_str} · {num_sections} sections");
    Some(BinaryStructure {
        format: "PE / COFF (Portable Executable)".into(),
        summary,
        fields,
        sections: if sections.is_empty() {
            None
        } else {
            Some(sections)
        },
    })
}

fn return_pe_subsystem_other(v: u16) -> &'static str {
    match v {
        0 => "Unknown",
        _ => "Custom",
    }
}

fn macho_cpu_name(cputype: u32) -> &'static str {
    match cputype {
        0x0100_0007 => "x86_64",
        0x0100_000C => "ARM64",
        0x0200_000C => "ARM64_32",
        0x0000_0007 => "x86 (i386)",
        0x0000_000C => "ARM",
        0x0000_0012 => "PowerPC",
        0x0100_0012 => "PowerPC64",
        _ => "Unknown CPU",
    }
}

fn parse_macho(head: &[u8]) -> Option<BinaryStructure> {
    if head.len() < 8 {
        return None;
    }
    let magic_be = u32_be(head, 0)?;

    // Universal Fat Binary (CAFEBABE with plausible nfat_arch 1..=20).
    if magic_be == 0xCAFE_BABE {
        let nfat = u32_be(head, 4)?;
        if !(1..=20).contains(&nfat) {
            return None;
        }
        let mut sections = Vec::new();
        for i in 0..(nfat as usize) {
            let base = 8 + i * 20;
            if base + 20 > head.len() {
                break;
            }
            let cputype = u32_be(head, base).unwrap_or(0);
            let offset = u32_be(head, base + 8).unwrap_or(0);
            let size = u32_be(head, base + 12).unwrap_or(0);
            let align = u32_be(head, base + 16).unwrap_or(0);
            sections.push(BinarySection {
                name: macho_cpu_name(cputype).to_string(),
                offset: format!("0x{offset:08x}"),
                size: format_size_short(size as u64),
                flags: None,
                detail: Some(format!("align 2^{align}")),
            });
        }
        let arch_list: Vec<&str> = sections.iter().map(|s| s.name.as_str()).collect();
        let summary = format!(
            "Universal Fat · {} slice{} ({})",
            nfat,
            if nfat == 1 { "" } else { "s" },
            arch_list.join(", ")
        );
        return Some(BinaryStructure {
            format: "Mach-O Universal Fat Binary".into(),
            summary,
            fields: vec![
                field("Magic", "0xCAFEBABE"),
                field("Architectures", nfat.to_string()),
            ],
            sections: if sections.is_empty() {
                None
            } else {
                Some(sections)
            },
        });
    }

    let (is_64, little, magic_label) = match magic_be {
        0xFEED_FACE => (false, false, "0xFEEDFACE (32-bit BE)"),
        0xCEFA_EDFE => (false, true, "0xFEEDFACE (32-bit LE)"),
        0xFEED_FACF => (true, false, "0xFEEDFACF (64-bit BE)"),
        0xCFFA_EDFE => (true, true, "0xFEEDFACF (64-bit LE)"),
        _ => return None,
    };

    let hdr_len = if is_64 { 32 } else { 28 };
    if head.len() < hdr_len {
        return None;
    }
    let cputype = u32_endian(head, 4, little)?;
    let filetype = u32_endian(head, 12, little)?;
    let ncmds = u32_endian(head, 16, little)?;
    let sizeofcmds = u32_endian(head, 20, little)?;

    let cpu_str = macho_cpu_name(cputype);
    let ftype_str = match filetype {
        1 => "Object (MH_OBJECT)",
        2 => "Executable (MH_EXECUTE)",
        4 => "Core (MH_CORE)",
        5 => "Preload (MH_PRELOAD)",
        6 => "Dynamic Library (MH_DYLIB)",
        7 => "Dynamic Linker (MH_DYLINKER)",
        8 => "Bundle (MH_BUNDLE)",
        10 => "Debug Symbols (MH_DSYM)",
        _ => "Other",
    };

    let fields = vec![
        field("Magic", magic_label),
        field("CPU Type", cpu_str),
        field("File Type", ftype_str),
        field("Load Commands", ncmds.to_string()),
        field("Commands Size", format_size_short(sizeofcmds as u64)),
    ];

    let mut sections = Vec::new();
    let mut off = hdr_len;
    let cmd_limit = (ncmds as usize).min(MAX_SECTIONS);
    for _ in 0..cmd_limit {
        if off + 8 > head.len() {
            break;
        }
        let cmd = u32_endian(head, off, little).unwrap_or(0);
        let cmdsize = u32_endian(head, off + 4, little).unwrap_or(0) as usize;
        if cmdsize < 8 || off.saturating_add(cmdsize) > head.len() {
            break;
        }
        if cmd == 0x19 && cmdsize >= 72 {
            // LC_SEGMENT_64
            let raw = &head[off + 8..off + 24];
            let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
            let segname = String::from_utf8_lossy(&raw[..end]).into_owned();
            let vmaddr = u64_endian(head, off + 24, little).unwrap_or(0);
            let fileoff = u64_endian(head, off + 40, little).unwrap_or(0);
            let filesize = u64_endian(head, off + 48, little).unwrap_or(0);
            let initprot = u32_endian(head, off + 60, little).unwrap_or(0);
            sections.push(BinarySection {
                name: if segname.is_empty() {
                    "LC_SEGMENT_64".into()
                } else {
                    segname
                },
                offset: format!("0x{fileoff:08x}"),
                size: format_size_short(filesize),
                flags: macho_prot_flags(initprot),
                detail: Some(format!("VM 0x{vmaddr:016x}")),
            });
        } else if cmd == 0x01 && cmdsize >= 56 {
            // LC_SEGMENT
            let raw = &head[off + 8..off + 24];
            let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
            let segname = String::from_utf8_lossy(&raw[..end]).into_owned();
            let vmaddr = u32_endian(head, off + 24, little).unwrap_or(0);
            let fileoff = u32_endian(head, off + 32, little).unwrap_or(0);
            let filesize = u32_endian(head, off + 36, little).unwrap_or(0);
            let initprot = u32_endian(head, off + 44, little).unwrap_or(0);
            sections.push(BinarySection {
                name: if segname.is_empty() {
                    "LC_SEGMENT".into()
                } else {
                    segname
                },
                offset: format!("0x{fileoff:08x}"),
                size: format_size_short(filesize as u64),
                flags: macho_prot_flags(initprot),
                detail: Some(format!("VM 0x{vmaddr:08x}")),
            });
        }
        off += cmdsize;
    }

    let summary = format!(
        "Mach-O {} · {} · {} · {} load commands",
        if is_64 { "64-bit" } else { "32-bit" },
        cpu_str,
        ftype_str.split(' ').next().unwrap_or("Binary"),
        ncmds
    );

    Some(BinaryStructure {
        format: "Mach-O Binary".into(),
        summary,
        fields,
        sections: if sections.is_empty() {
            None
        } else {
            Some(sections)
        },
    })
}

fn macho_prot_flags(prot: u32) -> Option<String> {
    let mut s = String::new();
    if prot & 1 != 0 {
        s.push('R');
    }
    if prot & 2 != 0 {
        s.push('W');
    }
    if prot & 4 != 0 {
        s.push('X');
    }
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn read_uleb128(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    for _ in 0..10 {
        let &byte = buf.get(*pos)?;
        *pos += 1;
        let low = (byte & 0x7F) as u64;
        if shift >= 64 || (shift == 63 && low > 1) {
            return None;
        }
        result |= low << shift;
        if byte & 0x80 == 0 {
            return Some(result);
        }
        shift += 7;
    }
    None
}

fn parse_wasm(head: &[u8], total_size: u64) -> Option<BinaryStructure> {
    if head.len() < 8 || !head.starts_with(b"\0asm") {
        return None;
    }
    let version = u32_le(head, 4)?;
    let mut sections = Vec::new();
    let mut pos = 8usize;
    let mut steps = 0usize;

    while pos < head.len() && steps < MAX_SECTIONS {
        steps += 1;
        let sec_offset = pos;
        let sec_id = head[pos];
        pos += 1;
        let Some(sec_size_u64) = read_uleb128(head, &mut pos) else {
            break;
        };
        let payload_start = pos;
        let (name, detail) = match sec_id {
            0 => {
                // Custom section: ULEB128 name length + UTF-8 name.
                let mut name_pos = payload_start;
                let custom_name = read_uleb128(head, &mut name_pos)
                    .and_then(|nlen| usize::try_from(nlen).ok())
                    .filter(|&nlen| nlen <= 128 && (nlen as u64) <= sec_size_u64)
                    .and_then(|nlen| head.get(name_pos..name_pos.checked_add(nlen)?))
                    .and_then(|b| std::str::from_utf8(b).ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let label = match custom_name {
                    Some(n) => format!("Custom: {n} (0)"),
                    None => "Custom (0)".to_string(),
                };
                (label, "Custom / debug section")
            }
            1 => ("Type (1)".into(), "Function signatures"),
            2 => ("Import (2)".into(), "Imported items"),
            3 => ("Function (3)".into(), "Declared functions"),
            4 => ("Table (4)".into(), "Indirect call tables"),
            5 => ("Memory (5)".into(), "Linear memory"),
            6 => ("Global (6)".into(), "Global variables"),
            7 => ("Export (7)".into(), "Exported symbols"),
            8 => ("Start (8)".into(), "Start function"),
            9 => ("Element (9)".into(), "Table segments"),
            10 => ("Code (10)".into(), "Function bodies"),
            11 => ("Data (11)".into(), "Data segments"),
            12 => ("DataCount (12)".into(), "Data segment count"),
            other => (format!("Section ({other})"), "WebAssembly section"),
        };

        sections.push(BinarySection {
            name,
            offset: format!("0x{sec_offset:08x}"),
            size: format_size_short(sec_size_u64),
            flags: None,
            detail: Some(detail.to_string()),
        });

        let Some(sec_size) = usize::try_from(sec_size_u64).ok() else {
            break;
        };
        let Some(next) = payload_start.checked_add(sec_size) else {
            break;
        };
        if next > head.len() {
            break;
        }
        pos = next;
    }

    let summary = format!(
        "WebAssembly v{version} module · {} section{}",
        sections.len(),
        if sections.len() == 1 { "" } else { "s" }
    );
    let fields = vec![
        field("Magic", "00 61 73 6D (\\0asm)"),
        field("Version", version.to_string()),
        field("Size", format_size_short(total_size)),
    ];

    Some(BinaryStructure {
        format: "WebAssembly (WASM)".into(),
        summary,
        fields,
        sections: if sections.is_empty() {
            None
        } else {
            Some(sections)
        },
    })
}

fn parse_png_structure(
    head: &[u8],
    mut file: Option<&mut File>,
    total_size: u64,
) -> Option<BinaryStructure> {
    if head.len() < 24 || !head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return None;
    }
    let mut fields = Vec::new();
    if head.len() >= 29 && &head[12..16] == b"IHDR" {
        let w = u32_be(head, 16)?;
        let h = u32_be(head, 20)?;
        let depth = head[24];
        let color = png_color_type_name(head[25]);
        let interlace = if head[28] == 1 { "Adam7" } else { "None" };
        fields.push(field("Dimensions", format!("{w} × {h}")));
        fields.push(field("Bit Depth", format!("{depth}-bit")));
        fields.push(field("Color Type", color));
        fields.push(field("Interlace", interlace));
    }
    fields.push(field("File Size", format_size_short(total_size)));

    let mut sections = Vec::new();
    let mut off = 8u64;
    let mut steps = 0usize;
    while off.saturating_add(12) <= total_size && steps < 64 {
        steps += 1;
        let Some(hdr) = read_slice_from_buf_or_file(head, file.as_deref_mut(), off, 8) else {
            break;
        };
        let chunk_len = u32_be(&hdr, 0)? as u64;
        let kind_bytes = &hdr[4..8];
        if !kind_bytes.iter().all(|b| b.is_ascii_alphabetic()) {
            break;
        }
        let kind = std::str::from_utf8(kind_bytes).ok()?.to_string();
        let critical = if kind_bytes[0].is_ascii_uppercase() {
            "Critical"
        } else {
            "Ancillary"
        };
        sections.push(BinarySection {
            name: kind.clone(),
            offset: format!("0x{off:08x}"),
            size: format_size_short(chunk_len),
            flags: Some(critical.to_string()),
            detail: png_chunk_detail(&kind).map(String::from),
        });
        if kind == "IEND" {
            break;
        }
        let Some(next) = off.checked_add(12).and_then(|v| v.checked_add(chunk_len)) else {
            break;
        };
        if next <= off {
            break;
        }
        off = next;
    }

    let summary = format!(
        "PNG Image · {} chunk{}",
        sections.len(),
        if sections.len() == 1 { "" } else { "s" }
    );
    Some(BinaryStructure {
        format: "PNG (Portable Network Graphics)".into(),
        summary,
        fields,
        sections: if sections.is_empty() {
            None
        } else {
            Some(sections)
        },
    })
}

fn png_chunk_detail(kind: &str) -> Option<&'static str> {
    match kind {
        "IHDR" => Some("Image header"),
        "PLTE" => Some("Palette"),
        "IDAT" => Some("Compressed image data"),
        "IEND" => Some("Image trailer"),
        "tRNS" => Some("Transparency"),
        "gAMA" => Some("Gamma"),
        "cHRM" => Some("Primary chromaticities"),
        "sRGB" => Some("Standard RGB color space"),
        "iCCP" => Some("Embedded ICC profile"),
        "tEXt" | "zTXt" | "iTXt" => Some("Text metadata"),
        "pHYs" => Some("Physical pixel dimensions"),
        "tIME" => Some("Last modification time"),
        _ => None,
    }
}

fn parse_pdf_structure(head: &[u8], total_size: u64) -> Option<BinaryStructure> {
    if !head.starts_with(b"%PDF-") {
        return None;
    }
    let ver: String = head[5..]
        .iter()
        .take(12)
        .copied()
        .take_while(|&b| b.is_ascii_digit() || b == b'.')
        .map(|b| b as char)
        .collect();
    let ver = if ver.is_empty() { "Unknown".into() } else { ver };
    let linearized = head[..head.len().min(1024)]
        .windows(11)
        .any(|w| w == b"/Linearized");

    Some(BinaryStructure {
        format: "PDF (Portable Document Format)".into(),
        summary: format!("PDF {ver} · {}", format_size_short(total_size)),
        fields: vec![
            field("Version", ver),
            field("File Size", format_size_short(total_size)),
            field("Linearized", if linearized { "Yes" } else { "No" }),
        ],
        sections: None,
    })
}

fn parse_sqlite_structure(head: &[u8], total_size: u64) -> Option<BinaryStructure> {
    if head.len() < 100 || !head.starts_with(b"SQLite format 3\0") {
        return None;
    }
    let raw_ps = u16_be(head, 16)?;
    let page_size: u32 = if raw_ps == 1 { 65_536 } else { raw_ps as u32 };
    let write_ver = head[18];
    let read_ver = head[19];
    let change_counter = u32_be(head, 24)?;
    let page_count = u32_be(head, 28)?;
    let freelist_pages = u32_be(head, 36)?;
    let schema_format = u32_be(head, 44)?;
    let encoding = match u32_be(head, 56)? {
        1 => "UTF-8",
        2 => "UTF-16le",
        3 => "UTF-16be",
        _ => "Unknown",
    };
    let user_version = u32_be(head, 60)?;
    let sqlite_ver = u32_be(head, 96)?;
    let ver_str = format!(
        "{}.{}.{}",
        sqlite_ver / 1_000_000,
        (sqlite_ver / 1_000) % 1_000,
        sqlite_ver % 1_000
    );
    let journal = if write_ver == 2 || read_ver == 2 {
        "WAL"
    } else {
        "Legacy"
    };

    Some(BinaryStructure {
        format: "SQLite 3 Database".into(),
        summary: format!("SQLite 3 · {page_size} B pages · {page_count} pages · {encoding}"),
        fields: vec![
            field("Page Size", format!("{page_size} bytes")),
            field("Page Count", page_count.to_string()),
            field("Freelist Pages", freelist_pages.to_string()),
            field("Text Encoding", encoding),
            field("Journal Mode", journal),
            field("Schema Format", schema_format.to_string()),
            field("Change Counter", change_counter.to_string()),
            field("User Version", user_version.to_string()),
            field("SQLite Writer", ver_str),
            field("File Size", format_size_short(total_size)),
        ],
        sections: None,
    })
}

fn parse_zip_structure(head: &[u8], total_size: u64) -> Option<BinaryStructure> {
    if head.len() < 22 {
        return None;
    }
    if head.starts_with(&[0x50, 0x4B, 0x05, 0x06]) {
        let entries = u16_le(head, 10).unwrap_or(0);
        return Some(BinaryStructure {
            format: "ZIP Archive".into(),
            summary: format!("Empty ZIP archive · {entries} entries"),
            fields: vec![
                field("Signature", "PK\\x05\\x06 (EOCD)"),
                field("Entries", entries.to_string()),
                field("File Size", format_size_short(total_size)),
            ],
            sections: None,
        });
    }
    if !head.starts_with(&[0x50, 0x4B, 0x03, 0x04]) || head.len() < 30 {
        return None;
    }
    let ver_needed = u16_le(head, 4)?;
    let flags = u16_le(head, 6)?;
    let method = u16_le(head, 8)?;
    let name_len = u16_le(head, 26)? as usize;
    let first_name = head
        .get(30..30usize.saturating_add(name_len).min(head.len()))
        .map(|b| String::from_utf8_lossy(b).into_owned())
        .unwrap_or_default();
    let method_str = match method {
        0 => "Stored (0)",
        8 => "Deflate (8)",
        12 => "BZIP2 (12)",
        14 => "LZMA (14)",
        93 => "Zstandard (93)",
        _ => "Other",
    };

    let mut fields = vec![
        field("Signature", "PK\\x03\\x04 (Local File Header)"),
        field("Version Needed", format!("{}.{}", ver_needed / 10, ver_needed % 10)),
        field("Compression", method_str),
        field("Encrypted", if flags & 1 != 0 { "Yes" } else { "No" }),
        field("File Size", format_size_short(total_size)),
    ];
    if !first_name.is_empty() {
        fields.push(field("First Entry", first_name));
    }

    Some(BinaryStructure {
        format: "ZIP Archive".into(),
        summary: format!("ZIP Archive · {method_str} · {}", format_size_short(total_size)),
        fields,
        sections: None,
    })
}

fn read_der_tlv(buf: &[u8], off: usize) -> Option<(u8, usize, usize, usize)> {
    let &tag = buf.get(off)?;
    let &lb = buf.get(off + 1)?;
    let (hdr_len, len) = if lb < 0x80 {
        (2usize, lb as usize)
    } else {
        let n = (lb & 0x7F) as usize;
        if n == 0 || n > 4 || off + 2 + n > buf.len() {
            return None;
        }
        let mut v = 0usize;
        for &b in &buf[off + 2..off + 2 + n] {
            v = (v << 8) | (b as usize);
        }
        (2 + n, v)
    };
    let val_start = off.checked_add(hdr_len)?;
    let val_end = val_start.checked_add(len)?;
    if val_end > buf.len() {
        return None;
    }
    Some((tag, val_start, val_end, val_end))
}

fn parse_der_cert_structure(head: &[u8], total_size: u64) -> Option<BinaryStructure> {
    if !is_asn1_der_sequence(head, total_size) {
        return None;
    }
    let (root_tag, root_s, root_e, _) = read_der_tlv(head, 0)?;
    if root_tag != 0x30 {
        return None;
    }
    // TBSCertificate is the first SEQUENCE inside outer Certificate SEQUENCE.
    let (tbs_tag, tbs_s, tbs_e, _) = read_der_tlv(&head[..root_e], root_s)?;
    if tbs_tag != 0x30 {
        return None;
    }
    let tbs = &head[tbs_s..tbs_e];
    let mut pos = 0usize;
    let mut version = "v1".to_string();
    if let Some((tag, vs, ve, next)) = read_der_tlv(tbs, pos) {
        if tag == 0xA0 {
            if let Some((0x02, is, ie, _)) = read_der_tlv(&tbs[..ve], vs) {
                if let Some(&vbyte) = tbs.get(is..ie).and_then(|s| s.last()) {
                    version = format!("v{}", vbyte.saturating_add(1));
                }
            }
            pos = next;
        }
    }
    let mut fields = vec![
        field("Encoding", "ASN.1 DER"),
        field("X.509 Version", version.clone()),
        field("Size", format_size_short(total_size)),
    ];
    if let Some((0x02, ss, se, _)) = read_der_tlv(tbs, pos) {
        let serial_hex = hex::encode(&tbs[ss..se.min(ss + 24)]);
        fields.push(field("Serial Number", serial_hex));
    }

    // Scan printable/UTF-8 CommonName (OID 2.5.4.3 = 55 04 03) and UTCTime/GeneralizedTime tags.
    let mut common_names: Vec<String> = Vec::new();
    let mut times: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i + 5 < tbs.len() {
        if tbs[i..].starts_with(&[0x06, 0x03, 0x55, 0x04, 0x03]) {
            if let Some((t, vs, ve, _)) = read_der_tlv(tbs, i + 5) {
                if matches!(t, 0x0C | 0x13 | 0x16 | 0x14) {
                    if let Ok(cn) = std::str::from_utf8(&tbs[vs..ve]) {
                        let clean = cn.trim();
                        if !clean.is_empty() && common_names.len() < 4 {
                            common_names.push(clean.to_string());
                        }
                    }
                }
            }
            i += 5;
            continue;
        }
        if matches!(tbs[i], 0x17 | 0x18) && times.len() < 2 {
            if let Some((_, vs, ve, next)) = read_der_tlv(tbs, i) {
                if let Ok(ts) = std::str::from_utf8(&tbs[vs..ve]) {
                    if ts.ends_with('Z') && ts.len() >= 13 && ts.len() <= 17 {
                        times.push(ts.to_string());
                        i = next;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    if let Some(issuer) = common_names.first() {
        fields.push(field("Issuer CN", issuer.clone()));
    }
    if let Some(subject) = common_names.get(1) {
        fields.push(field("Subject CN", subject.clone()));
    }
    if let Some(nb) = times.first() {
        fields.push(field("Not Before", nb.clone()));
    }
    if let Some(na) = times.get(1) {
        fields.push(field("Not After", na.clone()));
    }

    let summary = match (common_names.get(1), common_names.first()) {
        (Some(sub), Some(iss)) => format!("X.509 {version} · CN={sub} (issued by {iss})"),
        (None, Some(cn)) => format!("X.509 {version} · CN={cn}"),
        _ => format!("ASN.1 DER Certificate ({version}) · {}", format_size_short(total_size)),
    };
    Some(BinaryStructure {
        format: "X.509 / ASN.1 DER Certificate".into(),
        summary,
        fields,
        sections: None,
    })
}

fn parse_binary_structure(
    head: &[u8],
    file: Option<&mut File>,
    total_size: u64,
    ext: &str,
) -> Option<BinaryStructure> {
    if head.starts_with(b"\x7fELF") {
        parse_elf(head, file, total_size)
    } else if head.starts_with(b"MZ") {
        parse_pe(head)
    } else if head.starts_with(b"\0asm") {
        parse_wasm(head, total_size)
    } else if head.starts_with(&[0xFE, 0xED, 0xFA, 0xCE])
        || head.starts_with(&[0xCE, 0xFA, 0xED, 0xFE])
        || head.starts_with(&[0xFE, 0xED, 0xFA, 0xCF])
        || head.starts_with(&[0xCF, 0xFA, 0xED, 0xFE])
        || head.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE])
    {
        parse_macho(head)
    } else if head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        parse_png_structure(head, file, total_size)
    } else if head.starts_with(b"%PDF-") {
        parse_pdf_structure(head, total_size)
    } else if head.starts_with(b"SQLite format 3\0") {
        parse_sqlite_structure(head, total_size)
    } else if head.starts_with(&[0x50, 0x4B, 0x03, 0x04])
        || head.starts_with(&[0x50, 0x4B, 0x05, 0x06])
    {
        parse_zip_structure(head, total_size)
    } else if matches!(ext, "der" | "crt" | "cer" | "p7b") {
        parse_der_cert_structure(head, total_size)
    } else {
        None
    }
}

/// Reads a bounded slice of bytes for hex inspection, optionally computing SHA-256,
/// structured binary headers (ELF, PE, Mach-O, WASM, PNG, PDF, SQLite, ZIP, DER), and ASCII strings.
pub fn read_hex(
    path: &str,
    offset: u64,
    length: usize,
    include_meta: bool,
) -> Result<HexSlice, String> {
    let native_path = native(path);
    let meta = std::fs::metadata(&native_path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Target is not a regular file".into());
    }
    let total_size = meta.len();
    let clamped_len = length.clamp(1, MAX_HEX_READ);

    let mut file = File::open(&native_path).map_err(|e| e.to_string())?;

    let bytes = if offset < total_size {
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| e.to_string())?;
        read_exact_up_to(&mut file, clamped_len).map_err(|e| e.to_string())?
    } else {
        Vec::new()
    };

    let ext = ext_lower(path);
    let (magic_label, sha256, structure, strings) = if include_meta {
        let head = read_at(&mut file, 0, HEADER_PARSE_BYTES.max(STRING_SCAN_BYTES))
            .unwrap_or_default();
        let sniff_len = head.len().min(SNIFF_BYTES);
        let cls = classify_head(&head[..sniff_len], path, total_size);
        let structure = parse_binary_structure(&head, Some(&mut file), total_size, &ext);
        let strings = extract_ascii_strings(&head[..head.len().min(STRING_SCAN_BYTES)]);
        let sha256 = if total_size <= MAX_SHA256_BYTES {
            compute_sha256(&mut file)
        } else {
            None
        };
        (cls.magic_label, sha256, structure, Some(strings))
    } else {
        let head = if offset == 0 && bytes.len() >= SNIFF_BYTES.min(total_size as usize) {
            bytes[..bytes.len().min(SNIFF_BYTES)].to_vec()
        } else {
            read_at(&mut file, 0, SNIFF_BYTES).unwrap_or_default()
        };
        let cls = classify_head(&head, path, total_size);
        (cls.magic_label, None, None, None)
    };

    Ok(HexSlice {
        path: normalize(path),
        total_size,
        offset,
        bytes,
        sha256,
        magic_label,
        structure,
        strings,
    })
}

// ---------------------------------------------------------------------------
// 3. Archive inspection & safe bounded entry preview
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ArchiveKind {
    Zip,
    Tar,
    TarGz,
    TarZst,
}

fn detect_archive_kind(path: &str, head: &[u8]) -> Result<ArchiveKind, String> {
    let fname = filename_lower(path);
    let ext = ext_lower(path);

    if head.starts_with(&[0x50, 0x4B, 0x03, 0x04])
        || head.starts_with(&[0x50, 0x4B, 0x05, 0x06])
        || head.starts_with(&[0x50, 0x4B, 0x07, 0x08])
    {
        return Ok(ArchiveKind::Zip);
    }
    if head.starts_with(&[0x1F, 0x8B]) {
        if fname.ends_with(".tar.gz") || fname.ends_with(".tgz") {
            return Ok(ArchiveKind::TarGz);
        }
        return Err("Standalone GZIP stream is not a TAR archive".into());
    }
    if head.starts_with(&[0x28, 0xB5, 0x2F, 0xFD]) {
        if fname.ends_with(".tar.zst") || fname.ends_with(".tzst") {
            return Ok(ArchiveKind::TarZst);
        }
        return Err("Standalone Zstandard stream is not a TAR archive".into());
    }
    if head.get(257..262) == Some(b"ustar") {
        return Ok(ArchiveKind::Tar);
    }

    if fname.ends_with(".tar.gz") || fname.ends_with(".tgz") {
        Ok(ArchiveKind::TarGz)
    } else if fname.ends_with(".tar.zst") || fname.ends_with(".tzst") {
        Ok(ArchiveKind::TarZst)
    } else if ext == "tar" {
        Ok(ArchiveKind::Tar)
    } else if matches!(
        ext.as_str(),
        "zip"
            | "jar"
            | "whl"
            | "vsix"
            | "nupkg"
            | "xpi"
            | "docx"
            | "xlsx"
            | "pptx"
            | "odt"
            | "ods"
            | "odp"
            | "epub"
            | "apk"
    ) {
        Ok(ArchiveKind::Zip)
    } else {
        Err("Unsupported archive format".into())
    }
}

fn clean_archive_entry_path(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|seg| !seg.is_empty() && *seg != ".")
        .collect();
    parts.join("/")
}

/// Validates a caller-supplied archive entry path against traversal, absolute paths,
/// NUL bytes, and Windows drive prefixes.
fn validate_entry_path(raw: &str) -> Result<String, String> {
    if raw.contains('\0') {
        return Err("Invalid archive entry path: contains NUL byte".into());
    }
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Err("Invalid archive entry path: path is empty".into());
    }
    if trimmed.starts_with('/') {
        return Err("Invalid archive entry path: absolute paths are not allowed".into());
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("Invalid archive entry path: drive-prefixed paths are not allowed".into());
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("Invalid archive entry path: parent traversal ('..') is not allowed".into());
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Err("Invalid archive entry path: path resolves to root".into());
    }
    Ok(parts.join("/"))
}

fn is_safe_archive_path(raw: &str) -> bool {
    validate_entry_path(raw).is_ok()
}

fn is_previewable_text_name(path: &str) -> bool {
    let ext = ext_lower(path);
    if matches!(
        ext.as_str(),
        "txt"
            | "md"
            | "markdown"
            | "mdx"
            | "rst"
            | "adoc"
            | "org"
            | "log"
            | "csv"
            | "tsv"
            | "json"
            | "jsonc"
            | "json5"
            | "jsonl"
            | "ndjson"
            | "yaml"
            | "yml"
            | "toml"
            | "ini"
            | "inf"
            | "reg"
            | "cfg"
            | "conf"
            | "env"
            | "properties"
            | "pem"
            | "crt"
            | "csr"
            | "ics"
            | "eml"
            | "vcf"
            | "geojson"
            | "kml"
            | "gpx"
            | "opf"
            | "ncx"
            | "xml"
            | "xsl"
            | "xslt"
            | "xsd"
            | "svg"
            | "html"
            | "htm"
            | "xhtml"
            | "css"
            | "scss"
            | "sass"
            | "less"
            | "js"
            | "mjs"
            | "cjs"
            | "jsx"
            | "ts"
            | "mts"
            | "cts"
            | "tsx"
            | "rs"
            | "py"
            | "pyi"
            | "rb"
            | "go"
            | "java"
            | "kt"
            | "kts"
            | "scala"
            | "swift"
            | "c"
            | "h"
            | "cc"
            | "cpp"
            | "cxx"
            | "hpp"
            | "hh"
            | "cs"
            | "fs"
            | "php"
            | "pl"
            | "pm"
            | "lua"
            | "r"
            | "jl"
            | "ex"
            | "exs"
            | "erl"
            | "hrl"
            | "hs"
            | "ml"
            | "mli"
            | "clj"
            | "cljs"
            | "el"
            | "lisp"
            | "scm"
            | "zig"
            | "nim"
            | "v"
            | "dart"
            | "groovy"
            | "gradle"
            | "sh"
            | "bash"
            | "zsh"
            | "fish"
            | "ps1"
            | "psm1"
            | "bat"
            | "cmd"
            | "awk"
            | "sed"
            | "sql"
            | "graphql"
            | "gql"
            | "proto"
            | "thrift"
            | "prisma"
            | "tf"
            | "tfvars"
            | "hcl"
            | "nix"
            | "dhall"
            | "cue"
            | "star"
            | "bzl"
            | "cmake"
            | "mk"
            | "make"
            | "dockerfile"
            | "tex"
            | "bib"
            | "diff"
            | "patch"
            | "gitignore"
            | "gitattributes"
            | "gitmodules"
            | "npmrc"
            | "yarnrc"
            | "eslintrc"
            | "prettierrc"
            | "editorconfig"
            | "lock"
            | "sum"
            | "mod"
            | "plist"
            | "manifest"
            | "nuspec"
            | "csproj"
            | "vbproj"
            | "fsproj"
            | "sln"
            | "pbxproj"
            | "map"
            | "wat"
            | "wast"
            | "glsl"
            | "wgsl"
            | "hlsl"
            | "metal"
            | "vue"
            | "svelte"
            | "astro"
            | "erb"
            | "ejs"
            | "hbs"
            | "mustache"
            | "jinja"
            | "j2"
            | "twig"
            | "liquid"
            | "rels"
    ) {
        return true;
    }

    let name = filename_lower(path);
    matches!(
        name.as_str(),
        "readme"
            | "license"
            | "licence"
            | "copying"
            | "notice"
            | "authors"
            | "changelog"
            | "changes"
            | "makefile"
            | "gnumakefile"
            | "dockerfile"
            | "containerfile"
            | "justfile"
            | "rakefile"
            | "gemfile"
            | "procfile"
            | "vagrantfile"
            | "cmakelists.txt"
            | ".gitignore"
            | ".gitattributes"
            | ".gitmodules"
            | ".editorconfig"
            | ".env"
            | ".npmrc"
            | ".nvmrc"
            | ".prettierrc"
            | ".eslintrc"
            | "manifest.mf"
            | "metadata"
            | "wheel"
            | "record"
    )
}

fn dos_datetime_to_unix_ms(dt: zip::DateTime) -> Option<f64> {
    let year = dt.year() as i64;
    let month = dt.month() as i64;
    let day = dt.day() as i64;
    if !(1980..=2107).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Howard Hinnant's days-from-civil algorithm (days since 1970-01-01).
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    let secs = days * 86_400
        + (dt.hour() as i64) * 3_600
        + (dt.minute() as i64) * 60
        + (dt.second() as i64);
    if secs < 0 {
        None
    } else {
        Some((secs as f64) * 1000.0)
    }
}

fn inspect_zip_archive(file: File, norm_path: String) -> Result<ArchiveListing, String> {
    let archive = zip::ZipArchive::new(file).map_err(|e| format!("Invalid ZIP archive: {e}"))?;
    let total_entries = archive.len();
    let truncated = total_entries > MAX_ARCHIVE_ENTRIES;
    let mut entries = Vec::with_capacity(total_entries.min(MAX_ARCHIVE_ENTRIES));
    let mut total_uncompressed = 0u64;
    let mut total_compressed = 0u64;

    for i in 0..total_entries {
        let Ok(entry) = archive.by_index_data(i) else {
            continue;
        };
        let Ok(raw_name) = entry.name() else {
            continue;
        };
        let clean = clean_archive_entry_path(&raw_name);
        if clean.is_empty() || clean == "." {
            continue;
        }
        let dir = entry.is_dir();
        let size = entry.size();
        let compressed_size = entry.compressed_size();
        let encrypted = entry.encrypted();
        total_uncompressed = total_uncompressed.saturating_add(size);
        total_compressed = total_compressed.saturating_add(compressed_size);

        if entries.len() < MAX_ARCHIVE_ENTRIES {
            let previewable = !dir
                && !encrypted
                && !entry.is_symlink()
                && size <= MAX_ARCHIVE_PREVIEW_BYTES
                && entry.enclosed_name().is_some()
                && is_safe_archive_path(&clean)
                && is_previewable_text_name(&clean);
            let mtime = entry.last_modified().and_then(dos_datetime_to_unix_ms);
            entries.push(ArchiveEntry {
                path: clean,
                dir,
                size,
                compressed_size,
                mtime,
                encrypted,
                previewable,
            });
        }
    }

    Ok(ArchiveListing {
        path: norm_path,
        format: "ZIP".into(),
        total_entries,
        truncated,
        total_uncompressed,
        total_compressed,
        entries,
    })
}

fn inspect_tar_stream<R: Read>(
    reader: R,
    norm_path: String,
    format: &'static str,
    archive_disk_size: u64,
) -> Result<ArchiveListing, String> {
    let mut archive = tar::Archive::new(reader);
    let iter = archive
        .entries()
        .map_err(|e| format!("Invalid {format} archive: {e}"))?;

    let mut entries = Vec::new();
    let mut total_entries = 0usize;
    let mut truncated = false;
    let mut total_uncompressed = 0u64;

    for item in iter {
        let entry = item.map_err(|e| format!("Failed reading {format} entry: {e}"))?;
        let raw_path = entry
            .path()
            .map_err(|e| format!("Invalid TAR entry path: {e}"))?
            .to_string_lossy()
            .into_owned();
        let clean = clean_archive_entry_path(&raw_path);
        if clean.is_empty() || clean == "." {
            continue;
        }

        total_entries += 1;
        let hdr = entry.header();
        let etype = hdr.entry_type();
        let dir = etype.is_dir();
        let size = hdr.size().unwrap_or(0);
        total_uncompressed = total_uncompressed.saturating_add(size);

        if entries.len() >= MAX_ARCHIVE_ENTRIES {
            truncated = true;
            break;
        }

        let mtime = hdr
            .mtime()
            .ok()
            .filter(|&t| t > 0)
            .map(|t| (t as f64) * 1000.0);
        let previewable = !dir
            && (etype.is_file() || etype.is_contiguous())
            && size <= MAX_ARCHIVE_PREVIEW_BYTES
            && is_safe_archive_path(&clean)
            && is_previewable_text_name(&clean);

        entries.push(ArchiveEntry {
            path: clean,
            dir,
            size,
            compressed_size: 0,
            mtime,
            encrypted: false,
            previewable,
        });
    }

    Ok(ArchiveListing {
        path: norm_path,
        format: format.into(),
        total_entries,
        truncated,
        total_uncompressed,
        total_compressed: archive_disk_size,
        entries,
    })
}

const MAX_TAR_DECOMPRESSED_BYTES: u64 = 256 * 1024 * 1024;

struct BoundedRead<R> {
    inner: R,
    read: u64,
    limit: u64,
}

impl<R: Read> BoundedRead<R> {
    fn new(inner: R, limit: u64) -> Self {
        Self { inner, read: 0, limit }
    }
}

impl<R: Read> Read for BoundedRead<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read = self.read.saturating_add(n as u64);
        if self.read > self.limit {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Archive exceeds safe decompressed inspection limit (256 MiB)",
            ));
        }
        Ok(n)
    }
}

/// Lists entries of a ZIP, TAR, TAR.GZ, or TAR.ZST archive without extracting to disk.
pub fn inspect_archive(path: &str) -> Result<ArchiveListing, String> {
    let native_path = native(path);
    let meta = std::fs::metadata(&native_path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Archive path is not a regular file".into());
    }
    let disk_size = meta.len();
    let mut file = File::open(&native_path).map_err(|e| e.to_string())?;
    let head = read_exact_up_to(&mut file, 512).map_err(|e| e.to_string())?;
    let kind = detect_archive_kind(path, &head)?;
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;

    let norm = normalize(path);
    match kind {
        ArchiveKind::Zip => inspect_zip_archive(file, norm),
        ArchiveKind::Tar => inspect_tar_stream(BufReader::new(file), norm, "TAR", disk_size),
        ArchiveKind::TarGz => {
            let gz = BoundedRead::new(
                flate2::read::GzDecoder::new(BufReader::new(file)),
                MAX_TAR_DECOMPRESSED_BYTES,
            );
            inspect_tar_stream(gz, norm, "TAR.GZ", disk_size)
        }
        ArchiveKind::TarZst => {
            let zst = zstd::stream::read::Decoder::new(BufReader::new(file))
                .map_err(|e| format!("Invalid Zstandard stream: {e}"))?;
            inspect_tar_stream(
                BoundedRead::new(zst, MAX_TAR_DECOMPRESSED_BYTES),
                norm,
                "TAR.ZST",
                disk_size,
            )
        }
    }
}

fn bytes_to_read_result(buf: Vec<u8>, mtime: f64) -> ReadResult {
    let size = buf.len() as u64;
    if size > MAX_ARCHIVE_PREVIEW_BYTES {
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
    let Some(decoded) = crate::files::decode_text_bytes(&buf, None) else {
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

fn read_zip_entry(file: File, target: &str) -> Result<ReadResult, String> {
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Invalid ZIP archive: {e}"))?;
    let mut matched_idx = None;
    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index_data(i) else {
            continue;
        };
        let Ok(raw_name) = entry.name() else {
            continue;
        };
        if clean_archive_entry_path(&raw_name) == target {
            if entry.enclosed_name().is_none() {
                return Err("Archive entry path is unsafe".into());
            }
            matched_idx = Some((
                i,
                entry.is_dir(),
                entry.encrypted(),
                entry.size(),
                entry.last_modified().and_then(dos_datetime_to_unix_ms).unwrap_or(0.0),
            ));
            break;
        }
    }

    let Some((idx, is_dir, encrypted, declared_size, mtime)) = matched_idx else {
        return Err(format!("Archive entry not found: {target}"));
    };
    if is_dir {
        return Ok(ReadResult {
            text: None,
            reason: Some("directory".into()),
            size: 0,
            mtime,
            bom: None,
            eol: None,
            encoding: None,
        });
    }
    if encrypted {
        return Err("Archive entry is encrypted and cannot be previewed".into());
    }
    if declared_size > MAX_ARCHIVE_PREVIEW_BYTES {
        return Ok(ReadResult {
            text: None,
            reason: Some("too-large".into()),
            size: declared_size,
            mtime,
            bom: None,
            eol: None,
            encoding: None,
        });
    }

    let mut entry = archive
        .by_index(idx)
        .map_err(|e| format!("Failed to read ZIP entry: {e}"))?;
    let mut buf = Vec::with_capacity((declared_size as usize).min(65_536));
    (&mut entry)
        .take(MAX_ARCHIVE_PREVIEW_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed decompressing ZIP entry: {e}"))?;

    Ok(bytes_to_read_result(buf, mtime))
}

fn read_tar_entry<R: Read>(reader: R, target: &str) -> Result<ReadResult, String> {
    let mut archive = tar::Archive::new(reader);
    let iter = archive
        .entries()
        .map_err(|e| format!("Invalid TAR archive: {e}"))?;

    for item in iter {
        let mut entry = item.map_err(|e| format!("Failed reading TAR entry: {e}"))?;
        let raw_path = entry
            .path()
            .map_err(|e| format!("Invalid TAR entry path: {e}"))?
            .to_string_lossy()
            .into_owned();
        if clean_archive_entry_path(&raw_path) != target {
            continue;
        }
        if !is_safe_archive_path(&raw_path) {
            return Err("Archive entry path is unsafe".into());
        }
        let hdr = entry.header();
        let etype = hdr.entry_type();
        let mtime = hdr
            .mtime()
            .ok()
            .filter(|&t| t > 0)
            .map(|t| (t as f64) * 1000.0)
            .unwrap_or(0.0);
        if etype.is_dir() {
            return Ok(ReadResult {
                text: None,
                reason: Some("directory".into()),
                size: 0,
                mtime,
                bom: None,
                eol: None,
                encoding: None,
            });
        }
        if !etype.is_file() && !etype.is_contiguous() {
            return Err("Archive entry is not a regular file".into());
        }
        let declared_size = hdr.size().unwrap_or(0);
        if declared_size > MAX_ARCHIVE_PREVIEW_BYTES {
            return Ok(ReadResult {
                text: None,
                reason: Some("too-large".into()),
                size: declared_size,
                mtime,
                bom: None,
                eol: None,
                encoding: None,
            });
        }
        let mut buf = Vec::with_capacity((declared_size as usize).min(65_536));
        (&mut entry)
            .take(MAX_ARCHIVE_PREVIEW_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|e| format!("Failed extracting TAR entry: {e}"))?;
        return Ok(bytes_to_read_result(buf, mtime));
    }

    Err(format!("Archive entry not found: {target}"))
}

fn read_zip_entry_raw(file: File, target: &str) -> Result<Vec<u8>, String> {
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Invalid ZIP archive: {e}"))?;
    let mut matched = None;
    for i in 0..archive.len() {
        let Ok(entry) = archive.by_index_data(i) else {
            continue;
        };
        let Ok(raw_name) = entry.name() else {
            continue;
        };
        if clean_archive_entry_path(&raw_name) == target {
            if entry.enclosed_name().is_none() {
                return Err("Archive entry path is unsafe".into());
            }
            matched = Some((i, entry.is_dir(), entry.encrypted(), entry.size()));
            break;
        }
    }
    let Some((idx, is_dir, encrypted, declared_size)) = matched else {
        return Err(format!("Archive entry not found: {target}"));
    };
    if is_dir {
        return Err("Archive entry is a directory".into());
    }
    if encrypted {
        return Err("Archive entry is encrypted".into());
    }
    if declared_size > MAX_ARCHIVE_BINARY_ENTRY_BYTES {
        return Err("Archive entry exceeds 8 MiB limit".into());
    }
    let mut entry = archive
        .by_index(idx)
        .map_err(|e| format!("Failed to read ZIP entry: {e}"))?;
    let mut buf = Vec::with_capacity((declared_size as usize).min(65_536));
    (&mut entry)
        .take(MAX_ARCHIVE_BINARY_ENTRY_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed decompressing ZIP entry: {e}"))?;
    if buf.len() as u64 > MAX_ARCHIVE_BINARY_ENTRY_BYTES {
        return Err("Archive entry exceeds 8 MiB limit".into());
    }
    Ok(buf)
}

fn read_tar_entry_raw<R: Read>(reader: R, target: &str) -> Result<Vec<u8>, String> {
    let mut archive = tar::Archive::new(reader);
    let iter = archive
        .entries()
        .map_err(|e| format!("Invalid TAR archive: {e}"))?;
    for item in iter {
        let mut entry = item.map_err(|e| format!("Failed reading TAR entry: {e}"))?;
        let raw_path = entry
            .path()
            .map_err(|e| format!("Invalid TAR entry path: {e}"))?
            .to_string_lossy()
            .into_owned();
        if clean_archive_entry_path(&raw_path) != target {
            continue;
        }
        if !is_safe_archive_path(&raw_path) {
            return Err("Archive entry path is unsafe".into());
        }
        let hdr = entry.header();
        let etype = hdr.entry_type();
        if !etype.is_file() && !etype.is_contiguous() {
            return Err("Archive entry is not a regular file".into());
        }
        let declared_size = hdr.size().unwrap_or(0);
        if declared_size > MAX_ARCHIVE_BINARY_ENTRY_BYTES {
            return Err("Archive entry exceeds 8 MiB limit".into());
        }
        let mut buf = Vec::with_capacity((declared_size as usize).min(65_536));
        (&mut entry)
            .take(MAX_ARCHIVE_BINARY_ENTRY_BYTES + 1)
            .read_to_end(&mut buf)
            .map_err(|e| format!("Failed extracting TAR entry: {e}"))?;
        if buf.len() as u64 > MAX_ARCHIVE_BINARY_ENTRY_BYTES {
            return Err("Archive entry exceeds 8 MiB limit".into());
        }
        return Ok(buf);
    }
    Err(format!("Archive entry not found: {target}"))
}

/// Reads a single archive entry as raw bytes (capped at 8 MiB), e.g. for EPUB/container viewers.
pub fn read_archive_entry_bytes(path: &str, entry_path: &str) -> Result<Vec<u8>, String> {
    let target = validate_entry_path(entry_path)?;
    let native_path = native(path);
    let meta = std::fs::metadata(&native_path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Archive path is not a regular file".into());
    }
    let mut file = File::open(&native_path).map_err(|e| e.to_string())?;
    let head = read_exact_up_to(&mut file, 512).map_err(|e| e.to_string())?;
    let kind = detect_archive_kind(path, &head)?;
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;

    match kind {
        ArchiveKind::Zip => read_zip_entry_raw(file, &target),
        ArchiveKind::Tar => read_tar_entry_raw(BufReader::new(file), &target),
        ArchiveKind::TarGz => {
            let gz = BoundedRead::new(
                flate2::read::GzDecoder::new(BufReader::new(file)),
                MAX_TAR_DECOMPRESSED_BYTES,
            );
            read_tar_entry_raw(gz, &target)
        }
        ArchiveKind::TarZst => {
            let zst = zstd::stream::read::Decoder::new(BufReader::new(file))
                .map_err(|e| format!("Invalid Zstandard stream: {e}"))?;
            read_tar_entry_raw(BoundedRead::new(zst, MAX_TAR_DECOMPRESSED_BYTES), &target)
        }
    }
}

/// Reads a single archive entry into memory (capped at 2 MiB) for read-only text preview.
pub fn read_archive_entry(path: &str, entry_path: &str) -> Result<ReadResult, String> {
    let target = validate_entry_path(entry_path)?;
    let native_path = native(path);
    let meta = std::fs::metadata(&native_path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Archive path is not a regular file".into());
    }
    let mut file = File::open(&native_path).map_err(|e| e.to_string())?;
    let head = read_exact_up_to(&mut file, 512).map_err(|e| e.to_string())?;
    let kind = detect_archive_kind(path, &head)?;
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;

    match kind {
        ArchiveKind::Zip => read_zip_entry(file, &target),
        ArchiveKind::Tar => read_tar_entry(BufReader::new(file), &target),
        ArchiveKind::TarGz => {
            let gz = BoundedRead::new(
                flate2::read::GzDecoder::new(BufReader::new(file)),
                MAX_TAR_DECOMPRESSED_BYTES,
            );
            read_tar_entry(gz, &target)
        }
        ArchiveKind::TarZst => {
            let zst = zstd::stream::read::Decoder::new(BufReader::new(file))
                .map_err(|e| format!("Invalid Zstandard stream: {e}"))?;
            read_tar_entry(BoundedRead::new(zst, MAX_TAR_DECOMPRESSED_BYTES), &target)
        }
    }
}

// ---------------------------------------------------------------------------
// 4. Read-only SQLite inspector & query runner
// ---------------------------------------------------------------------------

const SQLITE_QUERY_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_SQLITE_OFFSET: usize = 1_000_000;
const MAX_SQLITE_TEXT_CELL_BYTES: usize = 64 * 1024;
const MAX_FONT_INSPECT_BYTES: u64 = 64 * 1024 * 1024;

/// RAII watchdog that interrupts a long-running SQLite statement if it exceeds `timeout`,
/// and exits immediately on drop when normal queries complete in milliseconds.
struct SqliteInterruptWatchdog {
    done: std::sync::Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
}

impl SqliteInterruptWatchdog {
    fn start(conn: &rusqlite::Connection, timeout: Duration) -> Self {
        let handle = conn.get_interrupt_handle();
        let done = std::sync::Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
        let done_bg = std::sync::Arc::clone(&done);
        std::thread::spawn(move || {
            let (lock, cvar) = &*done_bg;
            let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if *guard {
                return;
            }
            let (guard, _) = cvar
                .wait_timeout(guard, timeout)
                .unwrap_or_else(|e| e.into_inner());
            if !*guard {
                handle.interrupt();
            }
        });
        Self { done }
    }
}

impl Drop for SqliteInterruptWatchdog {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.done;
        if let Ok(mut guard) = lock.lock() {
            *guard = true;
            cvar.notify_all();
        }
    }
}

fn open_sqlite_readonly(path: &str) -> Result<rusqlite::Connection, String> {
    let native_path = native(path);
    if !native_path.is_file() {
        return Err(format!("SQLite file not found: {}", normalize(path)));
    }
    let flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = rusqlite::Connection::open_with_flags(&native_path, flags)
        .map_err(|e| format!("Failed to open SQLite database: {e}"))?;
    conn.busy_timeout(Duration::from_millis(2000))
        .map_err(|e| format!("Failed to configure SQLite busy timeout: {e}"))?;
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;")
        .map_err(|e| format!("Failed to enforce SQLite read-only mode: {e}"))?;
    Ok(conn)
}

fn quote_sqlite_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Inspects a SQLite database schema and pragmas strictly read-only.
pub fn inspect_sqlite(path: &str) -> Result<SqliteOverview, String> {
    let conn = open_sqlite_readonly(path)?;
    let _watchdog = SqliteInterruptWatchdog::start(&conn, SQLITE_QUERY_TIMEOUT);

    let page_size: u64 = conn
        .query_row("PRAGMA page_size;", [], |r| r.get::<_, i64>(0))
        .ok()
        .and_then(|v| u64::try_from(v).ok())
        .unwrap_or(0);
    let page_count: u64 = conn
        .query_row("PRAGMA page_count;", [], |r| r.get::<_, i64>(0))
        .ok()
        .and_then(|v| u64::try_from(v).ok())
        .unwrap_or(0);
    let encoding: String = conn
        .query_row("PRAGMA encoding;", [], |r| r.get::<_, String>(0))
        .unwrap_or_else(|_| "UTF-8".into());
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode;", [], |r| r.get::<_, String>(0))
        .unwrap_or_else(|_| "delete".into());

    let mut stmt = conn
        .prepare(
            "SELECT type, name, tbl_name, sql
             FROM sqlite_master
             WHERE type IN ('table', 'view', 'index', 'trigger')
             ORDER BY
               CASE type
                 WHEN 'table' THEN 0
                 WHEN 'view' THEN 1
                 WHEN 'index' THEN 2
                 WHEN 'trigger' THEN 3
                 ELSE 4
               END,
               name COLLATE NOCASE ASC",
        )
        .map_err(|e| format!("Failed reading sqlite_master: {e}"))?;

    let raw_rows: Vec<(String, String, String, Option<String>)> = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(|e| format!("Failed querying sqlite_master: {e}"))?
        .filter_map(Result::ok)
        .collect();

    let has_user_objects = raw_rows.iter().any(|(_, name, _, _)| !name.starts_with("sqlite_"));
    let mut objects = Vec::new();
    for (kind, name, table_name, sql) in raw_rows {
        if has_user_objects && name.starts_with("sqlite_") {
            continue;
        }
        // Only count base tables (skip views, which can contain unbounded recursive CTEs).
        let row_count = if kind == "table" {
            let count_sql = format!("SELECT COUNT(*) FROM {}", quote_sqlite_ident(&name));
            conn.query_row(&count_sql, [], |r| r.get::<_, i64>(0))
                .ok()
                .and_then(|n| u64::try_from(n).ok())
        } else {
            None
        };
        objects.push(SqliteObject {
            kind,
            name,
            table_name,
            row_count,
            sql,
        });
    }

    Ok(SqliteOverview {
        path: normalize(path),
        page_size,
        page_count,
        encoding,
        journal_mode,
        objects,
    })
}

/// Skips leading SQL whitespace and `--` / `/* ... */` comments, returning the remaining slice.
fn skip_sql_ws_and_comments(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        if let Some(rest) = s.strip_prefix("--") {
            match rest.find('\n') {
                Some(nl) => s = &rest[nl + 1..],
                None => return "",
            }
        } else if let Some(rest) = s.strip_prefix("/*") {
            match rest.find("*/") {
                Some(end) => s = &rest[end + 2..],
                None => return "",
            }
        } else {
            return s;
        }
    }
}

/// Validates that `sql` is a single read-only SQL statement (`SELECT`, `WITH`, `EXPLAIN`,
/// or read-only `PRAGMA`). Defense-in-depth alongside `SQLITE_OPEN_READ_ONLY`,
/// `PRAGMA query_only = ON`, and `Statement::readonly()`.
fn validate_readonly_sql(sql: &str) -> Result<String, String> {
    let trimmed = skip_sql_ws_and_comments(sql);
    if trimmed.is_empty() {
        return Err("SQL query is empty".into());
    }

    // Scan quotes and comments to detect multi-statement semicolons and PRAGMA assignments.
    let bytes = trimmed.as_bytes();
    let mut i = 0usize;
    let mut saw_semicolon = false;
    let mut has_equals_outside_quotes = false;
    let mut stmt_end = bytes.len();

    while i < bytes.len() {
        let b = bytes[i];
        // Line comment `-- ...`
        if b == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment `/* ... */`
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        if saw_semicolon {
            if !b.is_ascii_whitespace() {
                return Err("Multiple SQL statements are not allowed".into());
            }
            i += 1;
            continue;
        }
        // Single/double/backtick quoted strings & identifiers.
        if b == b'\'' || b == b'"' || b == b'`' {
            let quote = b;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == quote {
                    if bytes.get(i + 1) == Some(&quote) {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            continue;
        }
        // Bracketed identifier `[...]`
        if b == b'[' {
            i += 1;
            while i < bytes.len() && bytes[i] != b']' {
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            continue;
        }
        if b == b';' {
            saw_semicolon = true;
            stmt_end = i;
            i += 1;
            continue;
        }
        if b == b'=' {
            has_equals_outside_quotes = true;
        }
        i += 1;
    }

    let clean_stmt = trimmed[..stmt_end].trim();
    if clean_stmt.is_empty() {
        return Err("SQL query is empty".into());
    }

    let first_word: String = clean_stmt
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<String>()
        .to_ascii_uppercase();

    match first_word.as_str() {
        "SELECT" | "WITH" | "EXPLAIN" => Ok(clean_stmt.to_string()),
        "PRAGMA" => {
            if has_equals_outside_quotes {
                return Err("Mutating PRAGMA assignments are not allowed in read-only mode".into());
            }
            Ok(clean_stmt.to_string())
        }
        _ => Err(format!(
            "Only read-only queries (SELECT, WITH, EXPLAIN, PRAGMA) are allowed; got '{first_word}'"
        )),
    }
}

fn sqlite_value_to_json(v: rusqlite::types::ValueRef<'_>) -> Value {
    use rusqlite::types::ValueRef;
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(Value::Number)
            .unwrap_or_else(|| Value::String(f.to_string())),
        ValueRef::Text(b) => {
            if b.len() > MAX_SQLITE_TEXT_CELL_BYTES {
                let mut end = MAX_SQLITE_TEXT_CELL_BYTES.min(b.len());
                // Back up at most 3 bytes so we don't split a valid UTF-8 sequence at the cut point,
                // staying strictly O(1) even if earlier bytes contain invalid UTF-8.
                let floor = end.saturating_sub(3);
                while end > floor && (b[end] & 0xC0) == 0x80 {
                    end -= 1;
                }
                let prefix = String::from_utf8_lossy(&b[..end]);
                Value::String(format!("{prefix}… (truncated {} bytes)", b.len()))
            } else {
                Value::String(String::from_utf8_lossy(b).into_owned())
            }
        }
        ValueRef::Blob(b) => Value::String(format!("<BLOB {} bytes>", b.len())),
    }
}

/// Runs a single read-only SQL query against a SQLite database with pagination.
pub fn query_sqlite(
    path: &str,
    sql: &str,
    limit: usize,
    offset: usize,
) -> Result<SqliteQueryResult, String> {
    let started = Instant::now();
    if offset > MAX_SQLITE_OFFSET {
        return Err(format!(
            "Row offset exceeds maximum supported limit ({MAX_SQLITE_OFFSET})"
        ));
    }
    let validated_sql = validate_readonly_sql(sql)?;
    let clamped_limit = limit.clamp(1, MAX_SQLITE_QUERY_LIMIT);

    let conn = open_sqlite_readonly(path)?;
    let _watchdog = SqliteInterruptWatchdog::start(&conn, SQLITE_QUERY_TIMEOUT);
    let mut stmt = conn
        .prepare(&validated_sql)
        .map_err(|e| format!("SQL error: {e}"))?;

    if !stmt.readonly() {
        return Err("Only read-only SQL statements are allowed".into());
    }

    let columns: Vec<String> = stmt.column_names().into_iter().map(String::from).collect();
    let col_count = columns.len();

    let mut rows_cursor = stmt.query([]).map_err(|e| format!("Query failed: {e}"))?;
    let mut rows = Vec::with_capacity(clamped_limit.min(256));
    let mut skipped = 0usize;
    let mut truncated = false;

    while let Some(row) = rows_cursor.next().map_err(|e| format!("Row read failed: {e}"))? {
        if skipped < offset {
            skipped += 1;
            continue;
        }
        if rows.len() >= clamped_limit {
            truncated = true;
            break;
        }
        let mut vals = Vec::with_capacity(col_count);
        for c in 0..col_count {
            let v = row
                .get_ref(c)
                .map(sqlite_value_to_json)
                .unwrap_or(Value::Null);
            vals.push(v);
        }
        rows.push(vals);
    }

    let total_rows = if truncated {
        None
    } else {
        Some((skipped + rows.len()) as u64)
    };
    let elapsed_ms = ((started.elapsed().as_secs_f64() * 1000.0) * 100.0).round() / 100.0;

    Ok(SqliteQueryResult {
        columns,
        rows,
        total_rows,
        truncated,
        elapsed_ms,
    })
}

// ---------------------------------------------------------------------------
// 5. Font inspection (`inspect_font`)
// ---------------------------------------------------------------------------

fn font_style_label(style: fontdb::Style) -> &'static str {
    match style {
        fontdb::Style::Normal => "Normal",
        fontdb::Style::Italic => "Italic",
        fontdb::Style::Oblique => "Oblique",
    }
}

fn font_stretch_label(stretch: fontdb::Stretch) -> &'static str {
    match stretch {
        fontdb::Stretch::UltraCondensed => "Ultra Condensed",
        fontdb::Stretch::ExtraCondensed => "Extra Condensed",
        fontdb::Stretch::Condensed => "Condensed",
        fontdb::Stretch::SemiCondensed => "Semi Condensed",
        fontdb::Stretch::Normal => "Normal",
        fontdb::Stretch::SemiExpanded => "Semi Expanded",
        fontdb::Stretch::Expanded => "Expanded",
        fontdb::Stretch::ExtraExpanded => "Extra Expanded",
        fontdb::Stretch::UltraExpanded => "Ultra Expanded",
    }
}

fn detect_font_format(head: &[u8], ext: &str) -> (&'static str, bool) {
    if head.starts_with(b"wOF2") {
        ("WOFF2", true)
    } else if head.starts_with(b"wOFF") {
        ("WOFF", true)
    } else if is_valid_sfnt_otto(head) {
        ("OpenType (OTF)", false)
    } else if head.starts_with(b"ttcf") {
        if ext == "otc" {
            ("OpenType Collection (OTC)", false)
        } else {
            ("TrueType Collection (TTC)", false)
        }
    } else if head.starts_with(&[0x00, 0x01, 0x00, 0x00]) || head.starts_with(b"true") {
        ("TrueType (TTF)", false)
    } else {
        match ext {
            "woff2" => ("WOFF2", true),
            "woff" => ("WOFF", true),
            "otf" => ("OpenType (OTF)", false),
            "ttc" => ("TrueType Collection (TTC)", false),
            "otc" => ("OpenType Collection (OTC)", false),
            "ttf" => ("TrueType (TTF)", false),
            _ => ("Unknown", false),
        }
    }
}

fn fallback_font_name(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Font")
        .to_string()
}

/// Extracts face metadata from TTF, OTF, TTC/OTC font files (and graceful metadata
/// fallback for WOFF/WOFF2 web fonts that `fontdb` does not parse directly).
pub fn inspect_font(path: &str) -> Result<FontOverview, String> {
    let native_path = native(path);
    let meta = std::fs::metadata(&native_path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Font path is not a regular file".into());
    }
    let size = meta.len();
    if size > MAX_FONT_INSPECT_BYTES {
        return Err("Font file exceeds 64 MiB inspection limit".into());
    }
    let mut file = File::open(&native_path).map_err(|e| e.to_string())?;
    let head = read_exact_up_to(&mut file, 16).map_err(|e| e.to_string())?;
    let ext = ext_lower(path);
    let (format, is_web_font) = detect_font_format(&head, &ext);

    let mut db = fontdb::Database::new();
    let _ = db.load_font_file(&native_path);

    let mut faces: Vec<FontFaceInfo> = db
        .faces()
        .map(|f| {
            let family = f
                .families
                .first()
                .map(|(n, _)| n.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| fallback_font_name(&native_path));
            let post_script_name = if f.post_script_name.trim().is_empty() {
                family.clone()
            } else {
                f.post_script_name.clone()
            };
            let monospaced = f.monospaced || crate::fonts::is_known_monospace_family(&family);
            FontFaceInfo {
                family,
                post_script_name,
                weight: f.weight.0,
                style: font_style_label(f.style).to_string(),
                stretch: font_stretch_label(f.stretch).to_string(),
                monospaced,
                index: f.index,
            }
        })
        .collect();
    faces.sort_by_key(|f| f.index);

    if faces.is_empty() {
        if is_web_font {
            let name = fallback_font_name(&native_path);
            let monospaced = crate::fonts::is_known_monospace_family(&name);
            faces.push(FontFaceInfo {
                family: name.clone(),
                post_script_name: name,
                weight: 400,
                style: "Normal".into(),
                stretch: "Normal".into(),
                monospaced,
                index: 0,
            });
        } else {
            return Err("Unrecognized or corrupted font file".into());
        }
    }

    Ok(FontOverview {
        path: normalize(path),
        size,
        format: format.to_string(),
        faces,
    })
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::path::PathBuf;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "byndery-inspect-{tag}-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }

        fn write(&self, name: &str, bytes: &[u8]) -> String {
            let p = self.0.join(name);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&p, bytes).unwrap();
            normalize(&p.to_string_lossy())
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn make_png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        // IHDR chunk (length 13)
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&height.to_be_bytes());
        out.push(8); // bit depth
        out.push(6); // RGBA
        out.push(0); // compression
        out.push(0); // filter
        out.push(0); // interlace
        out.extend_from_slice(&0u32.to_be_bytes()); // dummy CRC
        // IDAT chunk (length 4)
        out.extend_from_slice(&4u32.to_be_bytes());
        out.extend_from_slice(b"IDAT");
        out.extend_from_slice(&[0x78, 0x9C, 0x03, 0x00]);
        out.extend_from_slice(&0u32.to_be_bytes());
        // IEND chunk (length 0)
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(b"IEND");
        out.extend_from_slice(&0u32.to_be_bytes());
        out
    }

    fn make_wav(sample_rate: u32, channels: u16, bits: u16, data_bytes: u32) -> Vec<u8> {
        let byte_rate = sample_rate * (channels as u32) * (bits as u32 / 8);
        let block_align = channels * (bits / 8);
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // PCM
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&byte_rate.to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&bits.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_bytes.to_le_bytes());
        out.resize(out.len() + data_bytes as usize, 0);
        out
    }

    fn make_minimal_elf64() -> Vec<u8> {
        // 64-byte ELF64 header + .shstrtab at 64 + 3 section headers (NULL, .text, .shstrtab).
        let shstrtab = b"\0.text\0.shstrtab\0";
        let shstrtab_off = 64u64;
        let shoff = 128u64;
        let mut buf = vec![0u8; 128 + 3 * 64];
        // e_ident
        buf[0..4].copy_from_slice(b"\x7fELF");
        buf[4] = 2; // ELF64
        buf[5] = 1; // Little Endian
        buf[6] = 1; // EV_CURRENT
        buf[7] = 3; // GNU/Linux
        // e_type = ET_DYN (3), e_machine = EM_X86_64 (62)
        buf[16..18].copy_from_slice(&3u16.to_le_bytes());
        buf[18..20].copy_from_slice(&62u16.to_le_bytes());
        buf[20..24].copy_from_slice(&1u32.to_le_bytes());
        // e_entry = 0x401000
        buf[24..32].copy_from_slice(&0x401000u64.to_le_bytes());
        // e_shoff
        buf[40..48].copy_from_slice(&shoff.to_le_bytes());
        // e_phnum = 2, e_shentsize = 64, e_shnum = 3, e_shstrndx = 2
        buf[56..58].copy_from_slice(&2u16.to_le_bytes());
        buf[58..60].copy_from_slice(&64u16.to_le_bytes());
        buf[60..62].copy_from_slice(&3u16.to_le_bytes());
        buf[62..64].copy_from_slice(&2u16.to_le_bytes());
        // .shstrtab contents
        buf[shstrtab_off as usize..shstrtab_off as usize + shstrtab.len()]
            .copy_from_slice(shstrtab);
        // Section 1: .text (PROGBITS, SHF_ALLOC | SHF_EXECINSTR = 0x6)
        let s1 = shoff as usize + 64;
        buf[s1..s1 + 4].copy_from_slice(&1u32.to_le_bytes()); // ".text"
        buf[s1 + 4..s1 + 8].copy_from_slice(&1u32.to_le_bytes()); // SHT_PROGBITS
        buf[s1 + 8..s1 + 16].copy_from_slice(&6u64.to_le_bytes()); // AX
        buf[s1 + 24..s1 + 32].copy_from_slice(&0x1000u64.to_le_bytes()); // sh_offset
        buf[s1 + 32..s1 + 40].copy_from_slice(&256u64.to_le_bytes()); // sh_size
        // Section 2: .shstrtab (STRTAB)
        let s2 = shoff as usize + 128;
        buf[s2..s2 + 4].copy_from_slice(&7u32.to_le_bytes()); // ".shstrtab"
        buf[s2 + 4..s2 + 8].copy_from_slice(&3u32.to_le_bytes()); // SHT_STRTAB
        buf[s2 + 24..s2 + 32].copy_from_slice(&shstrtab_off.to_le_bytes());
        buf[s2 + 32..s2 + 40].copy_from_slice(&(shstrtab.len() as u64).to_le_bytes());
        buf
    }

    fn make_minimal_pe64() -> Vec<u8> {
        let pe_off = 0x80usize;
        let opt_size = 112usize;
        let sec_off = pe_off + 4 + 20 + opt_size;
        let mut buf = vec![0u8; sec_off + 40];
        buf[0..2].copy_from_slice(b"MZ");
        buf[60..64].copy_from_slice(&(pe_off as u32).to_le_bytes());
        buf[pe_off..pe_off + 4].copy_from_slice(b"PE\0\0");
        let coff = pe_off + 4;
        buf[coff..coff + 2].copy_from_slice(&0x8664u16.to_le_bytes()); // x64
        buf[coff + 2..coff + 4].copy_from_slice(&1u16.to_le_bytes()); // 1 section
        buf[coff + 4..coff + 8].copy_from_slice(&1_700_000_000u32.to_le_bytes());
        buf[coff + 16..coff + 18].copy_from_slice(&(opt_size as u16).to_le_bytes());
        buf[coff + 18..coff + 20].copy_from_slice(&0x0002u16.to_le_bytes()); // executable
        let opt = coff + 20;
        buf[opt..opt + 2].copy_from_slice(&0x020Bu16.to_le_bytes()); // PE32+
        buf[opt + 16..opt + 20].copy_from_slice(&0x1000u32.to_le_bytes()); // Entry RVA
        buf[opt + 68..opt + 70].copy_from_slice(&3u16.to_le_bytes()); // Console
        // Section .text
        buf[sec_off..sec_off + 5].copy_from_slice(b".text");
        buf[sec_off + 8..sec_off + 12].copy_from_slice(&512u32.to_le_bytes()); // VSize
        buf[sec_off + 12..sec_off + 16].copy_from_slice(&0x1000u32.to_le_bytes()); // VA
        buf[sec_off + 16..sec_off + 20].copy_from_slice(&512u32.to_le_bytes()); // RawSize
        buf[sec_off + 20..sec_off + 24].copy_from_slice(&0x0200u32.to_le_bytes()); // RawPtr
        buf[sec_off + 36..sec_off + 40].copy_from_slice(&0x6000_0020u32.to_le_bytes()); // R + X
        buf
    }

    fn make_minimal_wasm() -> Vec<u8> {
        // \0asm v1 + Type(1) + Export(7) + Custom "name"(0)
        let mut out = vec![0x00, b'a', b's', b'm', 0x01, 0x00, 0x00, 0x00];
        // Type section (id=1, size=4)
        out.extend_from_slice(&[1, 4, 1, 0x60, 0, 0]);
        // Export section (id=7, size=7)
        out.extend_from_slice(&[7, 7, 1, 3, b'a', b'd', b'd', 0, 0]);
        // Custom section "name" (id=0, size=7)
        out.extend_from_slice(&[0, 7, 4, b'n', b'a', b'm', b'e', 1, 0]);
        out
    }

    fn make_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let f = File::create(path).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, data) in entries {
            w.start_file(*name, opts).unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap();
    }

    fn make_tar_gz(path: &Path, entries: &[(&str, &[u8])]) {
        let f = File::create(path).unwrap();
        let gz = flate2::write::GzEncoder::new(f, flate2::Compression::default());
        let mut builder = tar::Builder::new(gz);
        for (name, data) in entries {
            let mut hdr = tar::Header::new_gnu();
            hdr.set_size(data.len() as u64);
            hdr.set_mode(0o644);
            hdr.set_mtime(1_700_000_000);
            hdr.set_cksum();
            builder.append_data(&mut hdr, *name, *data).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();
    }

    #[test]
    fn probe_detects_formats_and_metadata() {
        let tmp = TempDir::new("probe");

        // PNG with IHDR dimensions
        let png = tmp.write("sample.png", &make_png(640, 480));
        let p = probe(&png).unwrap();
        assert_eq!(p.kind, "image");
        assert_eq!(p.mime, "image/png");
        assert!(!p.is_text);
        let meta = p.metadata.unwrap();
        assert_eq!(meta["width"], json!(640));
        assert_eq!(meta["height"], json!(480));
        assert_eq!(meta["bitDepth"], json!(8));
        assert_eq!(meta["colorType"], json!("RGBA"));

        // PDF with zero NUL bytes must NEVER be misclassified as text!
        let pdf = tmp.write("doc.pdf", b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
        let p = probe(&pdf).unwrap();
        assert_eq!(p.kind, "pdf");
        assert_eq!(p.mime, "application/pdf");
        assert!(!p.is_text);
        assert_eq!(p.metadata.unwrap()["version"], json!("1.7"));

        // WAV with sample rate, channels, bitDepth, durationSec
        let wav = tmp.write("beep.wav", &make_wav(44_100, 2, 16, 176_400));
        let p = probe(&wav).unwrap();
        assert_eq!(p.kind, "audio");
        assert_eq!(p.mime, "audio/wav");
        let meta = p.metadata.unwrap();
        assert_eq!(meta["sampleRate"], json!(44_100));
        assert_eq!(meta["channels"], json!(2));
        assert_eq!(meta["bitDepth"], json!(16));
        assert_eq!(meta["durationSec"], json!(1.0));

        // SQLite
        let db_path = tmp.0.join("data.sqlite");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)", []).unwrap();
        }
        let p = probe(&db_path.to_string_lossy()).unwrap();
        assert_eq!(p.kind, "sqlite");
        assert_eq!(p.mime, "application/vnd.sqlite3");

        // ZIP
        let zip_path = tmp.0.join("bundle.zip");
        make_zip(&zip_path, &[("hello.txt", b"hello")]);
        let p = probe(&zip_path.to_string_lossy()).unwrap();
        assert_eq!(p.kind, "archive");
        assert_eq!(p.mime, "application/zip");

        // WASM
        let wasm = tmp.write("mod.wasm", &make_minimal_wasm());
        let p = probe(&wasm).unwrap();
        assert_eq!(p.kind, "binary");
        assert_eq!(p.mime, "application/wasm");

        // SVG (text XML with <svg)
        let svg = tmp.write("icon.svg", b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
        let p = probe(&svg).unwrap();
        assert_eq!(p.kind, "svg");
        assert!(p.is_text);

        // UTF-8 text (including non-ASCII & BOM)
        let txt = tmp.write("notes.md", b"\xEF\xBB\xBF# Hello \xE4\xB8\x96\xE7\x95\x8C\n");
        let p = probe(&txt).unwrap();
        assert_eq!(p.kind, "text");
        assert_eq!(p.mime, "text/markdown");
        assert!(p.is_text);
        assert!(!p.too_large_for_text);

        // Missing file and directory return None
        assert!(probe(&tmp.0.join("missing.bin").to_string_lossy()).is_none());
        assert!(probe(&tmp.0.to_string_lossy()).is_none());
    }

    #[test]
    fn read_hex_and_structured_parsers() {
        let tmp = TempDir::new("hex");

        // ELF64
        let elf = tmp.write("app.elf", &make_minimal_elf64());
        let h = read_hex(&elf, 0, 64, true).unwrap();
        assert_eq!(h.bytes.len(), 64);
        assert!(h.sha256.as_ref().is_some_and(|s| s.len() == 64));
        let st = h.structure.expect("ELF64 structure");
        assert!(st.format.contains("ELF"));
        assert!(st.fields.iter().any(|f| f.label == "Machine" && f.value.contains("x86_64")));
        assert!(st.fields.iter().any(|f| f.label == "Entry Point" && f.value.contains("401000")));
        let secs = st.sections.expect("ELF sections");
        assert!(secs.iter().any(|s| s.name == ".text" && s.flags.as_deref() == Some("AX")));
        assert!(h.strings.as_ref().is_some_and(|s| s.iter().any(|x| x.contains(".text"))));

        // PE64
        let pe = tmp.write("app.exe", &make_minimal_pe64());
        let h = read_hex(&pe, 0, 128, true).unwrap();
        let st = h.structure.expect("PE structure");
        assert!(st.format.contains("PE"));
        assert!(st.fields.iter().any(|f| f.label == "Format" && f.value.contains("PE32+")));
        assert!(st.fields.iter().any(|f| f.label == "Subsystem" && f.value.contains("Console")));
        let secs = st.sections.expect("PE sections");
        assert_eq!(secs[0].name, ".text");
        assert_eq!(secs[0].flags.as_deref(), Some("RX"));

        // WASM
        let wasm = tmp.write("mod.wasm", &make_minimal_wasm());
        let h = read_hex(&wasm, 0, 64, true).unwrap();
        let st = h.structure.expect("WASM structure");
        assert!(st.format.contains("WebAssembly"));
        let secs = st.sections.expect("WASM sections");
        assert_eq!(secs.len(), 3);
        assert_eq!(secs[0].name, "Type (1)");
        assert_eq!(secs[1].name, "Export (7)");
        assert_eq!(secs[2].name, "Custom: name (0)");

        // PNG chunks
        let png = tmp.write("img.png", &make_png(32, 16));
        let h = read_hex(&png, 0, 32, true).unwrap();
        let st = h.structure.expect("PNG structure");
        let secs = st.sections.expect("PNG chunks");
        assert_eq!(secs[0].name, "IHDR");
        assert_eq!(secs[1].name, "IDAT");
        assert_eq!(secs[2].name, "IEND");

        // Offset reading with include_meta = false
        let h2 = read_hex(&wasm, 4, 4, false).unwrap();
        assert_eq!(h2.bytes, vec![1, 0, 0, 0]);
        assert!(h2.sha256.is_none());
        assert!(h2.structure.is_none());
        assert!(h2.strings.is_none());
    }

    #[test]
    fn binary_parsers_never_panic_on_malformed_truncated_buffers() {
        let cases: &[&[u8]] = &[
            b"\x7fELF",
            b"\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00",
            &[0x7f, b'E', b'L', b'F', 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 62, 0],
            b"MZ\x90\x00\xFF\xFF\xFF\xFF",
            b"\0asm",
            b"\0asm\x01\x00\x00\x00\x00\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF",
            b"\0asm\x01\x00\x00\x00\x01\x7F",
            &[0xFE, 0xED, 0xFA, 0xCF, 0, 0],
            &[0xCA, 0xFE, 0xBA, 0xBE, 0, 0, 0, 5],
            &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0xFF, 0xFF, 0xFF, 0xFF],
            b"%PDF-",
            b"SQLite format 3\0short",
            b"PK\x03\x04short",
        ];
        for buf in cases {
            let _ = parse_binary_structure(buf, None, buf.len() as u64, "bin");
            let _ = classify_head(buf, "malformed.bin", buf.len() as u64);
        }
    }

    #[test]
    fn archive_inspect_and_safe_entry_preview() {
        let tmp = TempDir::new("archive");

        // ZIP archive with text, binary, and nested entry
        let zip_path = tmp.0.join("test.zip");
        make_zip(
            &zip_path,
            &[
                ("README.md", b"\xEF\xBB\xBFLine 1\r\nLine 2\r\n"),
                ("src/main.rs", b"fn main() {}\n"),
                ("assets/raw.bin", &[0x00, 0x01, 0x02, 0x03]),
            ],
        );
        let zip_str = normalize(&zip_path.to_string_lossy());
        let listing = inspect_archive(&zip_str).unwrap();
        assert_eq!(listing.format, "ZIP");
        assert_eq!(listing.total_entries, 3);
        assert!(!listing.truncated);
        assert!(listing.entries.iter().any(|e| e.path == "README.md" && e.previewable));
        assert!(listing.entries.iter().any(|e| e.path == "assets/raw.bin" && !e.previewable));

        // Read UTF-8 BOM + CRLF entry -> stripped BOM & normalized LF
        let r = read_archive_entry(&zip_str, "README.md").unwrap();
        assert_eq!(r.text.as_deref(), Some("Line 1\nLine 2\n"));
        assert_eq!(r.bom, Some(true));
        assert_eq!(r.eol.as_deref(), Some("\r\n"));

        // Read binary entry -> reason = "binary"
        let rb = read_archive_entry(&zip_str, "assets/raw.bin").unwrap();
        assert!(rb.text.is_none());
        assert_eq!(rb.reason.as_deref(), Some("binary"));

        // Traversal & absolute paths must be rejected
        assert!(read_archive_entry(&zip_str, "../etc/passwd").is_err());
        assert!(read_archive_entry(&zip_str, "/etc/passwd").is_err());
        assert!(read_archive_entry(&zip_str, "src/../../secret").is_err());
        assert!(read_archive_entry(&zip_str, "C:/Windows/win.ini").is_err());

        // TAR.GZ archive
        let tgz_path = tmp.0.join("bundle.tar.gz");
        make_tar_gz(
            &tgz_path,
            &[
                ("pkg/config.json", b"{\"ok\": true}\n"),
                ("pkg/blob.bin", &[0, 9, 8, 7]),
            ],
        );
        let tgz_str = normalize(&tgz_path.to_string_lossy());
        let tl = inspect_archive(&tgz_str).unwrap();
        assert_eq!(tl.format, "TAR.GZ");
        assert_eq!(tl.total_entries, 2);
        let tr = read_archive_entry(&tgz_str, "pkg/config.json").unwrap();
        assert_eq!(tr.text.as_deref(), Some("{\"ok\": true}\n"));
        assert!(read_archive_entry(&tgz_str, "../escape").is_err());

        // Oversized entry (> 2 MiB) capped and returns reason = "too-large"
        let big_zip = tmp.0.join("big.zip");
        let big_payload = vec![b'A'; (MAX_ARCHIVE_PREVIEW_BYTES as usize) + 1024];
        make_zip(&big_zip, &[("huge.txt", &big_payload)]);
        let big_res = read_archive_entry(&normalize(&big_zip.to_string_lossy()), "huge.txt").unwrap();
        assert!(big_res.text.is_none());
        assert_eq!(big_res.reason.as_deref(), Some("too-large"));
    }

    #[test]
    fn sqlite_inspect_and_readonly_queries() {
        let tmp = TempDir::new("sqlite");
        let db_path = tmp.0.join("sample.sqlite");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, payload BLOB);
                 CREATE INDEX idx_items_name ON items(name);
                 CREATE VIEW item_names AS SELECT name FROM items;
                 INSERT INTO items VALUES (1, 'alpha', X'DEADBEEF');
                 INSERT INTO items VALUES (2, 'beta', NULL);
                 INSERT INTO items VALUES (3, 'gamma', X'0102');",
            )
            .unwrap();
        }
        let db_str = normalize(&db_path.to_string_lossy());

        let ov = inspect_sqlite(&db_str).unwrap();
        assert!(ov.page_size > 0);
        assert!(ov.page_count > 0);
        assert_eq!(ov.encoding, "UTF-8");
        let tbl = ov
            .objects
            .iter()
            .find(|o| o.kind == "table" && o.name == "items")
            .expect("items table");
        assert_eq!(tbl.row_count, Some(3));
        assert!(ov.objects.iter().any(|o| o.kind == "index" && o.name == "idx_items_name"));
        assert!(ov.objects.iter().any(|o| o.kind == "view" && o.name == "item_names"));

        // Paginated SELECT query + BLOB formatting
        let res = query_sqlite(&db_str, "SELECT id, name, payload FROM items ORDER BY id", 2, 0)
            .unwrap();
        assert_eq!(res.columns, vec!["id", "name", "payload"]);
        assert_eq!(res.rows.len(), 2);
        assert!(res.truncated);
        assert_eq!(res.rows[0][0], json!(1));
        assert_eq!(res.rows[0][1], json!("alpha"));
        assert_eq!(res.rows[0][2], json!("<BLOB 4 bytes>"));
        assert_eq!(res.rows[1][2], Value::Null);

        // Second page with offset
        let res2 =
            query_sqlite(&db_str, "/* comment */\n-- line\nSELECT id, name FROM items ORDER BY id;", 2, 2)
                .unwrap();
        assert_eq!(res2.rows.len(), 1);
        assert!(!res2.truncated);
        assert_eq!(res2.total_rows, Some(3));

        // CTE & read-only PRAGMA allowed
        let cte = query_sqlite(&db_str, "WITH c AS (SELECT COUNT(*) AS n FROM items) SELECT n FROM c", 10, 0).unwrap();
        assert_eq!(cte.rows[0][0], json!(3));
        let pragma = query_sqlite(&db_str, "PRAGMA table_info('items')", 50, 0).unwrap();
        assert_eq!(pragma.rows.len(), 3);

        // Write & multi-statement queries strictly rejected
        assert!(query_sqlite(&db_str, "DROP TABLE items", 10, 0).is_err());
        assert!(query_sqlite(&db_str, "INSERT INTO items VALUES (4, 'x', NULL)", 10, 0).is_err());
        assert!(query_sqlite(&db_str, "DELETE FROM items", 10, 0).is_err());
        assert!(query_sqlite(&db_str, "UPDATE items SET name = 'z'", 10, 0).is_err());
        assert!(query_sqlite(&db_str, "PRAGMA user_version = 9", 10, 0).is_err());
        assert!(query_sqlite(&db_str, "SELECT 1; DROP TABLE items", 10, 0).is_err());
        assert!(query_sqlite(
            &db_str,
            "WITH x AS (SELECT 4) INSERT INTO items(id, name) SELECT * FROM x, (SELECT 'bad')",
            10,
            0
        )
        .is_err());

        // Confirm DB remained untouched (still 3 rows)
        let check = query_sqlite(&db_str, "SELECT COUNT(*) FROM items", 10, 0).unwrap();
        assert_eq!(check.rows[0][0], json!(3));
    }

    #[test]
    fn font_inspect_woff2_fallback_and_system_font() {
        let tmp = TempDir::new("font");

        // Graceful WOFF2 fallback
        let woff2 = tmp.write("JetBrainsMono.woff2", b"wOF2\x00\x01\x00\x00\x00\x00\x00\x20");
        let ov = inspect_font(&woff2).unwrap();
        assert_eq!(ov.format, "WOFF2");
        assert_eq!(ov.faces.len(), 1);
        assert_eq!(ov.faces[0].family, "JetBrainsMono");
        assert!(ov.faces[0].monospaced);

        // Corrupted non-font rejected
        let bad = tmp.write("notafont.bin", b"not a font at all");
        assert!(inspect_font(&bad).is_err());

        // If any real TTF/OTF exists in system font dirs, verify fontdb extracts faces cleanly
        let mut sys = fontdb::Database::new();
        sys.load_system_fonts();
        let sample_path = sys.faces().find_map(|f| match &f.source {
            fontdb::Source::File(p) if p.is_file() => Some(p.clone()),
            _ => None,
        });
        if let Some(sample_path) = sample_path {
            let sys_ov = inspect_font(&normalize(&sample_path.to_string_lossy())).unwrap();
            assert!(!sys_ov.faces.is_empty());
            assert!(!sys_ov.faces[0].family.is_empty());
        }
    }

    #[test]
    fn probe_media_headers_and_split_utf8_boundary() {
        let tmp = TempDir::new("media-extra");

        // JPEG SOF0 (800x600)
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00];
        // SOF0 marker (0xFF 0xC0), length 11, precision 8, height 600, width 800, 3 comps
        jpeg.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x0B, 8]);
        jpeg.extend_from_slice(&600u16.to_be_bytes());
        jpeg.extend_from_slice(&800u16.to_be_bytes());
        jpeg.extend_from_slice(&[3, 1, 0x11, 0]);
        jpeg.extend_from_slice(&[0xFF, 0xD9]);
        let jp = probe(&tmp.write("photo.jpg", &jpeg)).unwrap();
        assert_eq!(jp.kind, "image");
        assert_eq!(jp.mime, "image/jpeg");
        let jm = jp.metadata.unwrap();
        assert_eq!(jm["width"], json!(800));
        assert_eq!(jm["height"], json!(600));

        // GIF89a (320x240)
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&320u16.to_le_bytes());
        gif.extend_from_slice(&240u16.to_le_bytes());
        gif.extend_from_slice(&[0, 0, 0]);
        let gp = probe(&tmp.write("anim.gif", &gif)).unwrap();
        assert_eq!(gp.kind, "image");
        let gm = gp.metadata.unwrap();
        assert_eq!(gm["width"], json!(320));
        assert_eq!(gm["height"], json!(240));

        // WebP VP8L (128x64)
        let bits: u32 = (128 - 1) | ((64 - 1) << 14);
        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&20u32.to_le_bytes());
        webp.extend_from_slice(b"WEBPVP8L");
        webp.extend_from_slice(&5u32.to_le_bytes());
        webp.push(0x2F);
        webp.extend_from_slice(&bits.to_le_bytes());
        let wp = probe(&tmp.write("pic.webp", &webp)).unwrap();
        assert_eq!(wp.kind, "image");
        assert_eq!(wp.mime, "image/webp");
        let wm = wp.metadata.unwrap();
        assert_eq!(wm["width"], json!(128));
        assert_eq!(wm["height"], json!(64));

        // FLAC (48000 Hz, 2 channels, 24-bit, 48000 samples = 1.0s)
        let mut flac = b"fLaC".to_vec();
        flac.extend_from_slice(&[0x80, 0x00, 0x00, 34]); // last block, STREAMINFO, len=34
        flac.extend_from_slice(&[0u8; 10]); // min/max block/frame sizes
        let sr = 48_000u32;
        let ch_m1 = 1u8; // 2 channels
        let bps_m1 = 23u8; // 24-bit
        let total = 48_000u64;
        flac.push((sr >> 12) as u8);
        flac.push((sr >> 4) as u8);
        flac.push((((sr & 0x0F) as u8) << 4) | (ch_m1 << 1) | (bps_m1 >> 4));
        flac.push(((bps_m1 & 0x0F) << 4) | ((total >> 32) as u8 & 0x0F));
        flac.extend_from_slice(&(total as u32).to_be_bytes());
        flac.extend_from_slice(&[0u8; 16]); // MD5
        let fp = probe(&tmp.write("track.flac", &flac)).unwrap();
        assert_eq!(fp.kind, "audio");
        assert_eq!(fp.mime, "audio/flac");
        let fm = fp.metadata.unwrap();
        assert_eq!(fm["sampleRate"], json!(48_000));
        assert_eq!(fm["channels"], json!(2));
        assert_eq!(fm["bitsPerSample"], json!(24));
        assert_eq!(fm["durationSec"], json!(1.0));

        // MP3 ID3v2.3 with TIT2 (UTF-8) and TPE1 (UTF-16LE BOM)
        let mut id3_body = Vec::new();
        // TIT2: encoding 3 (UTF-8) + "Dawn"
        id3_body.extend_from_slice(b"TIT2");
        id3_body.extend_from_slice(&5u32.to_be_bytes());
        id3_body.extend_from_slice(&[0, 0]);
        id3_body.push(3);
        id3_body.extend_from_slice(b"Dawn");
        // TPE1: encoding 1 (UTF-16LE with BOM) + "Sky"
        let utf16_payload: Vec<u8> = [
            1u8, 0xFF, 0xFE, b'S', 0, b'k', 0, b'y', 0, 0, 0,
        ]
        .to_vec();
        id3_body.extend_from_slice(b"TPE1");
        id3_body.extend_from_slice(&(utf16_payload.len() as u32).to_be_bytes());
        id3_body.extend_from_slice(&[0, 0]);
        id3_body.extend_from_slice(&utf16_payload);

        let sz = id3_body.len() as u32;
        let mut mp3 = vec![
            b'I',
            b'D',
            b'3',
            3,
            0,
            0,
            ((sz >> 21) & 0x7F) as u8,
            ((sz >> 14) & 0x7F) as u8,
            ((sz >> 7) & 0x7F) as u8,
            (sz & 0x7F) as u8,
        ];
        mp3.extend_from_slice(&id3_body);
        let mp = probe(&tmp.write("song.mp3", &mp3)).unwrap();
        assert_eq!(mp.kind, "audio");
        assert_eq!(mp.mime, "audio/mpeg");
        let mm = mp.metadata.unwrap();
        assert_eq!(mm["title"], json!("Dawn"));
        assert_eq!(mm["artist"], json!("Sky"));

        // Plain text starting with "BM" must NOT be misclassified as BMP
        let bm_txt = tmp.write("bmi.txt", b"BMI = 22.5 is normal and definitely plain text\n");
        let bp = probe(&bm_txt).unwrap();
        assert_eq!(bp.kind, "text");
        assert!(bp.is_text);

        // Multi-byte UTF-8 char straddling byte 8192 must still be classified as text
        let mut big_utf8 = vec![b'a'; SNIFF_BYTES - 1];
        big_utf8.extend_from_slice("世界\n".as_bytes());
        let up = probe(&tmp.write("cjk.txt", &big_utf8)).unwrap();
        assert_eq!(up.kind, "text");
        assert!(up.is_text);
    }

    #[test]
    fn macho_fat_and_tar_zst_and_camel_case_json() {
        let tmp = TempDir::new("extra");

        // Mach-O Universal Fat (ARM64 + x86_64)
        let mut fat = Vec::new();
        fat.extend_from_slice(&0xCAFE_BABEu32.to_be_bytes());
        fat.extend_from_slice(&2u32.to_be_bytes());
        // slice 0: ARM64
        fat.extend_from_slice(&0x0100_000Cu32.to_be_bytes());
        fat.extend_from_slice(&0u32.to_be_bytes());
        fat.extend_from_slice(&0x4000u32.to_be_bytes());
        fat.extend_from_slice(&0x8000u32.to_be_bytes());
        fat.extend_from_slice(&14u32.to_be_bytes());
        // slice 1: x86_64
        fat.extend_from_slice(&0x0100_0007u32.to_be_bytes());
        fat.extend_from_slice(&3u32.to_be_bytes());
        fat.extend_from_slice(&0xC000u32.to_be_bytes());
        fat.extend_from_slice(&0x7000u32.to_be_bytes());
        fat.extend_from_slice(&12u32.to_be_bytes());

        let fat_path = tmp.write("universal.macho", &fat);
        let h = read_hex(&fat_path, 0, 64, true).unwrap();
        let st = h.structure.as_ref().expect("Mach-O Fat structure");
        assert!(st.format.contains("Universal Fat"));
        let secs = st.sections.as_ref().expect("Fat slices");
        assert_eq!(secs.len(), 2);
        assert_eq!(secs[0].name, "ARM64");
        assert_eq!(secs[1].name, "x86_64");

        // Verify camelCase JSON shape of HexSlice
        let hv = serde_json::to_value(&h).unwrap();
        assert!(hv.get("totalSize").is_some());
        assert!(hv.get("magicLabel").is_some());
        assert!(hv.get("total_size").is_none());

        // TAR.ZST archive round-trip
        let tzst_path = tmp.0.join("pack.tar.zst");
        {
            let f = File::create(&tzst_path).unwrap();
            let enc = zstd::stream::write::Encoder::new(f, 3)
                .unwrap()
                .auto_finish();
            let mut builder = tar::Builder::new(enc);
            let data = b"name = \"byndery\"\n";
            let mut hdr = tar::Header::new_gnu();
            hdr.set_size(data.len() as u64);
            hdr.set_mode(0o644);
            hdr.set_cksum();
            builder.append_data(&mut hdr, "Cargo.toml", &data[..]).unwrap();
            builder.finish().unwrap();
        }
        let tzst_str = normalize(&tzst_path.to_string_lossy());
        let listing = inspect_archive(&tzst_str).unwrap();
        assert_eq!(listing.format, "TAR.ZST");
        assert_eq!(listing.total_entries, 1);
        let lv = serde_json::to_value(&listing).unwrap();
        assert!(lv.get("totalEntries").is_some());
        assert!(lv.get("totalUncompressed").is_some());
        assert!(lv.get("totalCompressed").is_some());
        assert!(lv["entries"][0].get("compressedSize").is_some());
        let preview = read_archive_entry(&tzst_str, "Cargo.toml").unwrap();
        assert_eq!(preview.text.as_deref(), Some("name = \"byndery\"\n"));
    }

    #[test]
    fn probe_classifies_utf16_and_gb18030_ini_as_text_and_handles_certs_and_raw_archive_bytes() {
        let tmp = TempDir::new("encoding-and-certs");

        let make_u16 = |s: &str, little: bool, bom: bool| -> Vec<u8> {
            let mut out = Vec::new();
            if bom {
                out.extend_from_slice(if little { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
            }
            for u in s.encode_utf16() {
                out.extend_from_slice(&if little { u.to_le_bytes() } else { u.to_be_bytes() });
            }
            out
        };

        let ini = "[.ShellClassInfo]\r\nLocalizedResourceName=中文\r\n";

        // UTF-16 LE BOM desktop.ini -> text, NOT binary!
        let p_le_bom = probe(&tmp.write("desktop.ini", &make_u16(ini, true, true))).unwrap();
        assert_eq!(p_le_bom.kind, "text");
        assert!(p_le_bom.is_text);
        assert_eq!(p_le_bom.metadata.as_ref().unwrap()["encoding"], json!("utf-16le"));
        assert_eq!(p_le_bom.metadata.as_ref().unwrap()["bom"], json!(true));

        // UTF-16 LE without BOM -> text!
        let p_le = probe(&tmp.write("nobom.ini", &make_u16(ini, true, false))).unwrap();
        assert_eq!(p_le.kind, "text");
        assert!(p_le.is_text);
        assert_eq!(p_le.metadata.as_ref().unwrap()["encoding"], json!("utf-16le"));
        assert_eq!(p_le.metadata.as_ref().unwrap()["bom"], json!(false));

        // UTF-16 BE BOM -> text!
        let p_be = probe(&tmp.write("be.ini", &make_u16(ini, false, true))).unwrap();
        assert_eq!(p_be.kind, "text");
        assert!(p_be.is_text);
        assert_eq!(p_be.metadata.as_ref().unwrap()["encoding"], json!("utf-16be"));

        // GB18030 .ini -> text!
        let (gb, _, _) = encoding_rs::GB18030.encode("[配置]\r\n名称=简体中文\r\n");
        let p_gb = probe(&tmp.write("cn.ini", &gb)).unwrap();
        assert_eq!(p_gb.kind, "text");
        assert!(p_gb.is_text);
        assert_eq!(p_gb.metadata.as_ref().unwrap()["encoding"], json!("gb18030"));

        // PEM certificate -> text with certFormat = pem
        let pem = tmp.write(
            "server.pem",
            b"-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----\n",
        );
        let p_pem = probe(&pem).unwrap();
        assert_eq!(p_pem.kind, "text");
        assert!(p_pem.is_text);
        assert_eq!(p_pem.mime, "application/x-pem-file");
        assert_eq!(p_pem.metadata.as_ref().unwrap()["certFormat"], json!("pem"));

        // Minimal ASN.1 DER certificate -> binary DER cert + structured hex fields
        let mut tbs = Vec::new();
        tbs.extend_from_slice(&[0xA0, 0x03, 0x02, 0x01, 0x02]); // v3
        tbs.extend_from_slice(&[0x02, 0x02, 0x12, 0x34]); // serial
        tbs.extend_from_slice(&[0x06, 0x03, 0x55, 0x04, 0x03, 0x0C, 0x07]); // OID CN + UTF8String
        tbs.extend_from_slice(b"Root CA");
        tbs.extend_from_slice(&[0x06, 0x03, 0x55, 0x04, 0x03, 0x0C, 0x0B]); // OID CN + UTF8String
        tbs.extend_from_slice(b"example.com");
        let mut tbs_seq = vec![0x30, tbs.len() as u8];
        tbs_seq.extend_from_slice(&tbs);
        let mut der = vec![0x30, tbs_seq.len() as u8];
        der.extend_from_slice(&tbs_seq);
        let der_path = tmp.write("cert.der", &der);
        let p_der = probe(&der_path).unwrap();
        assert_eq!(p_der.kind, "binary");
        assert_eq!(p_der.mime, "application/pkix-cert");
        assert_eq!(p_der.metadata.as_ref().unwrap()["certFormat"], json!("der"));
        let h_der = read_hex(&der_path, 0, 64, true).unwrap();
        let st_der = h_der.structure.expect("DER structure");
        assert!(st_der.summary.contains("example.com"));
        assert!(st_der.fields.iter().any(|f| f.label == "X.509 Version" && f.value == "v3"));

        // UTF-16 entry inside ZIP previews cleanly + raw bytes extraction works
        let zip_path = tmp.0.join("book.epub");
        let u16_entry = make_u16("[Meta]\r\nTitle=测试\r\n", true, true);
        make_zip(&zip_path, &[("meta.ini", &u16_entry), ("cover.bin", &[1, 2, 3, 4])]);
        let zip_str = normalize(&zip_path.to_string_lossy());
        let entry_txt = read_archive_entry(&zip_str, "meta.ini").unwrap();
        assert_eq!(entry_txt.encoding.as_deref(), Some("utf-16le"));
        assert!(entry_txt.text.as_deref().unwrap().contains("Title=测试"));
        let raw_bytes = read_archive_entry_bytes(&zip_str, "cover.bin").unwrap();
        assert_eq!(raw_bytes, vec![1, 2, 3, 4]);

        // Invalid UTF-8 large SQLite cell truncates in O(1) without hanging
        let mut bad_utf8 = vec![0xFFu8; MAX_SQLITE_TEXT_CELL_BYTES + 128];
        bad_utf8[0] = b'X';
        let jv = sqlite_value_to_json(rusqlite::types::ValueRef::Text(&bad_utf8));
        assert!(jv.as_str().unwrap().contains("truncated"));
    }
}
