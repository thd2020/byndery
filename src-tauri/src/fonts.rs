//! System and pack-provided font enumeration via `fontdb`.
//!
//! Scans OS fonts (including `%LOCALAPPDATA%\Microsoft\Windows\Fonts` on Windows)
//! plus installed font packs in `<local>/packs/*/fonts/`, deduplicates by family,
//! aggregates sorted weights (100..=900), and returns monospace families first.

use crate::paths::Dirs;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFont {
    pub family: String,
    pub monospaced: bool,
    pub weights: Vec<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_pack: Option<String>,
}

static CACHE: OnceLock<Mutex<(u64, Option<Vec<SystemFont>>)>> = OnceLock::new();

fn cache_cell() -> &'static Mutex<(u64, Option<Vec<SystemFont>>)> {
    CACHE.get_or_init(|| Mutex::new((0, None)))
}

/// Invalidates the cached font list (call after installing or uninstalling a font pack).
pub fn invalidate_cache() {
    let mut guard = cache_cell().lock().unwrap();
    guard.0 = guard.0.wrapping_add(1);
    guard.1 = None;
}

/// Returns all discovered system + pack fonts, sorted monospace-first then alphabetically.
/// Cached after first scan; never holds the global mutex while scanning disk.
pub fn list(dirs: &Dirs) -> Vec<SystemFont> {
    let gen = {
        let guard = cache_cell().lock().unwrap();
        if let Some(cached) = guard.1.as_ref() {
            return cached.clone();
        }
        guard.0
    };

    let fonts = scan(dirs);

    let mut guard = cache_cell().lock().unwrap();
    if guard.0 == gen {
        guard.1 = Some(fonts.clone());
    }
    fonts
}

struct FontAccum {
    family: String,
    monospaced: bool,
    weights: BTreeSet<u16>,
    from_pack: Option<String>,
    is_system: bool,
}

/// Performs an uncached scan of system fonts and installed font packs.
pub fn scan(dirs: &Dirs) -> Vec<SystemFont> {
    let mut acc: BTreeMap<String, FontAccum> = BTreeMap::new();

    // 1. System fonts.
    let mut sys_db = fontdb::Database::new();
    sys_db.load_system_fonts();
    #[cfg(windows)]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let user_fonts = std::path::PathBuf::from(local)
            .join("Microsoft")
            .join("Windows")
            .join("Fonts");
        if user_fonts.is_dir() {
            sys_db.load_fonts_dir(&user_fonts);
        }
    }
    collect_db(&sys_db, None, &mut acc);

    // 2. Installed font packs under `<local>/packs/*/fonts/` (and root font files in installed packs).
    let packs_root = dirs.packs_dir();
    if let Ok(entries) = std::fs::read_dir(&packs_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let Some(pack_id) = path.file_name().and_then(|n| n.to_str()).map(String::from) else {
                continue;
            };
            // Skip shared bin directory and internal temp/staging/backup/download folders.
            if pack_id == "bin" || pack_id.starts_with('.') {
                continue;
            }
            // Only load fonts from genuinely installed packs with a valid receipt.
            if !path.join("pack.installed.json").is_file() {
                continue;
            }
            let mut pack_db = fontdb::Database::new();
            let fonts_sub = path.join("fonts");
            if fonts_sub.is_dir() {
                pack_db.load_fonts_dir(&fonts_sub);
            }
            load_top_level_font_files(&mut pack_db, &path);
            collect_db(&pack_db, Some(&pack_id), &mut acc);
        }
    }

    finalize(acc)
}

fn load_top_level_font_files(db: &mut fontdb::Database, dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(ext.as_str(), "ttf" | "otf" | "ttc" | "otc") {
            let _ = db.load_font_file(&path);
        }
    }
}

fn collect_db(
    db: &fontdb::Database,
    pack_id: Option<&str>,
    acc: &mut BTreeMap<String, FontAccum>,
) {
    for face in db.faces() {
        let weight = face.weight.0.clamp(100, 900);
        // Keep all non-hidden family aliases advertised by the font face.
        let mut seen_keys = BTreeSet::new();
        for (raw_family, _) in &face.families {
            let family = raw_family.trim();
            // Skip empty or hidden macOS system internal faces (e.g. ".SF NS Mono").
            if family.is_empty() || family.starts_with('.') {
                continue;
            }
            let key = family.to_ascii_lowercase();
            if !seen_keys.insert(key.clone()) {
                continue;
            }
            let mono = face.monospaced || is_known_monospace_family(family);

            let entry = acc.entry(key).or_insert_with(|| FontAccum {
                family: family.to_string(),
                monospaced: mono,
                weights: BTreeSet::new(),
                from_pack: pack_id.map(String::from),
                is_system: pack_id.is_none(),
            });
            entry.monospaced |= mono;
            entry.weights.insert(weight);
            // Never overwrite a system font's `from_pack` with a pack ID.
            if pack_id.is_none() {
                entry.is_system = true;
                entry.from_pack = None;
            } else if !entry.is_system && entry.from_pack.is_none() {
                entry.from_pack = pack_id.map(String::from);
            }
        }
    }
}

fn finalize(acc: BTreeMap<String, FontAccum>) -> Vec<SystemFont> {
    let mut out: Vec<SystemFont> = acc
        .into_values()
        .map(|a| SystemFont {
            family: a.family,
            monospaced: a.monospaced,
            weights: if a.weights.is_empty() {
                vec![400]
            } else {
                a.weights.into_iter().collect()
            },
            from_pack: a.from_pack,
        })
        .collect();
    out.sort_by(|a, b| {
        b.monospaced
            .cmp(&a.monospaced)
            .then_with(|| a.family.to_ascii_lowercase().cmp(&b.family.to_ascii_lowercase()))
            .then_with(|| a.family.cmp(&b.family))
    });
    out
}

/// Heuristic fallback for programming/Nerd fonts whose OS/2 `isFixedPitch` bit is unset
/// (common in dual-width CJK/Nerd-Font patched fonts like Maple Mono NF CN or MesloLGS NF).
pub fn is_known_monospace_family(family: &str) -> bool {
    let lower = family.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    let contains_any = [
        "mono",
        "nerd font",
        "consolas",
        "courier",
        "menlo",
        "monaco",
        "meslo",
        "cascadia",
        "fira code",
        "source code",
        "iosevka",
        "inconsolata",
        "terminus",
        "fixedsys",
        "lucida console",
        "sarasa term",
        "pragmata",
        "fantasque",
        "victor",
        "recursive",
        "blex",
        "jetbrains",
    ];
    if contains_any.iter().any(|pat| lower.contains(pat)) {
        return true;
    }
    if lower == "hack" || lower.starts_with("hack ") || lower.starts_with("hack-") {
        return true;
    }
    // Nerd Font short suffixes ("MesloLGS NF", "Hack NFM", "Maple NF CN").
    lower.ends_with(" nf")
        || lower.ends_with(" nfm")
        || lower.ends_with(" nfp")
        || lower.contains(" nf ")
        || lower.contains(" nfm ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn monospace_heuristics() {
        assert!(is_known_monospace_family("JetBrains Mono"));
        assert!(is_known_monospace_family("MesloLGS NF"));
        assert!(is_known_monospace_family("Maple Mono NF CN"));
        assert!(is_known_monospace_family("Symbols Nerd Font Mono"));
        assert!(is_known_monospace_family("Cascadia Code"));
        assert!(is_known_monospace_family("Fira Code"));
        assert!(is_known_monospace_family("Consolas"));
        assert!(is_known_monospace_family("Hack"));
        assert!(is_known_monospace_family("Sarasa Term SC"));

        assert!(!is_known_monospace_family("Inter"));
        assert!(!is_known_monospace_family("Segoe UI"));
        assert!(!is_known_monospace_family("Arial"));
        assert!(!is_known_monospace_family("Times New Roman"));
        assert!(!is_known_monospace_family("Noto Sans"));
        assert!(!is_known_monospace_family("Info Display"));
    }

    #[test]
    fn sorting_dedup_and_weight_aggregation() {
        let mut acc: BTreeMap<String, FontAccum> = BTreeMap::new();
        acc.insert(
            "arial".into(),
            FontAccum {
                family: "Arial".into(),
                monospaced: false,
                weights: [700, 400].into_iter().collect(),
                from_pack: None,
                is_system: true,
            },
        );
        acc.insert(
            "jetbrains mono".into(),
            FontAccum {
                family: "JetBrains Mono".into(),
                monospaced: true,
                weights: [700, 400, 500].into_iter().collect(),
                from_pack: Some("jetbrains-mono-nf".into()),
                is_system: false,
            },
        );
        acc.insert(
            "cascadia mono".into(),
            FontAccum {
                family: "Cascadia Mono".into(),
                monospaced: true,
                weights: [400].into_iter().collect(),
                from_pack: None,
                is_system: true,
            },
        );
        let list = finalize(acc);
        assert_eq!(list.len(), 3);
        // Monospace first, alphabetically.
        assert_eq!(list[0].family, "Cascadia Mono");
        assert!(list[0].monospaced);
        assert_eq!(list[1].family, "JetBrains Mono");
        assert_eq!(list[1].weights, vec![400, 500, 700]);
        assert_eq!(list[1].from_pack.as_deref(), Some("jetbrains-mono-nf"));
        // Proportional after monospace.
        assert_eq!(list[2].family, "Arial");
        assert!(!list[2].monospaced);
        assert_eq!(list[2].weights, vec![400, 700]);

        // Verify camelCase serde shape matches src/shared/api.ts SystemFont.
        let v = serde_json::to_value(&list[1]).unwrap();
        assert_eq!(v["family"], "JetBrains Mono");
        assert_eq!(v["monospaced"], true);
        assert_eq!(v["weights"], serde_json::json!([400, 500, 700]));
        assert_eq!(v["fromPack"], "jetbrains-mono-nf");
        let v_sys = serde_json::to_value(&list[0]).unwrap();
        assert!(v_sys.get("fromPack").is_none());
    }

    #[test]
    fn list_and_cache_invalidation_work() {
        let tmp = std::env::temp_dir().join(format!("byndery-fonts-{}", uuid::Uuid::new_v4()));
        let dirs = Dirs {
            data: tmp.join("data"),
            local: tmp.join("local"),
            integration: tmp.join("shell"),
            vendor: tmp.join("vendor"),
            helpers: tmp.join("helpers"),
        };
        invalidate_cache();
        let fonts = list(&dirs);
        // Ensure weights are bounded 100..=900 and monospace fonts precede proportional fonts.
        let mut seen_non_mono = false;
        for f in &fonts {
            assert!(!f.family.is_empty());
            assert!(!f.weights.is_empty());
            for &w in &f.weights {
                assert!((100..=900).contains(&w));
            }
            if !f.monospaced {
                seen_non_mono = true;
            } else {
                assert!(!seen_non_mono, "monospace font appeared after proportional font: {}", f.family);
            }
        }
        // Cache returns identical list and invalidation works cleanly.
        assert_eq!(list(&dirs), fonts);
        invalidate_cache();
        assert_eq!(list(&dirs), fonts);
        let _ = PathBuf::from(&tmp);
        let _ = std::fs::remove_dir_all(tmp);
    }
}
