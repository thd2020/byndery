//! byndery's OS integration helpers (Settings > Integrations on Windows):
//! - "Open in byndery" in Windows Explorer context menus
//! - `CLAUDE_CODE_GIT_BASH_PATH` pointing to an installed bash (msys2-zsh pack,
//!   Git for Windows, or system MSYS2)
//! - Optional pack binaries (`<local>/packs/bin`) and MSYS2 pack tools
//!   (`<local>/packs/msys2-zsh/usr/bin`) on the user's PATH
//!
//! Everything is per-user (HKCU) and cleanly undone by `byndery --unintegrate`,
//! which the uninstaller runs.

use crate::paths::Dirs;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Builds the ordered Windows candidate list for locating `bash.exe`:
/// 1. Installed `msys2-zsh` optional pack (`<local>/packs/msys2-zsh/usr/bin/bash.exe`)
/// 2. System Git for Windows (`C:\Program Files\Git\bin\bash.exe` and common installs)
/// 3. System MSYS2 (`C:\msys64\usr\bin\bash.exe` and Scoop MSYS2)
#[cfg_attr(not(windows), allow(dead_code))]
fn bash_candidates(dirs: &Dirs) -> Vec<PathBuf> {
    let mut out = Vec::new();
    // (a) Installed msys2-zsh pack
    out.push(dirs.msys_pack_dir().join("usr").join("bin").join("bash.exe"));

    // (b) System Git for Windows
    let env_path = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty()).map(PathBuf::from);
    let mut git_roots: Vec<PathBuf> = Vec::new();
    for k in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(p) = env_path(k) {
            git_roots.push(p.join("Git"));
        }
    }
    let default_git = PathBuf::from(r"C:\Program Files\Git");
    if !git_roots.iter().any(|p| p == &default_git) {
        git_roots.push(default_git);
    }
    if let Some(p) = env_path("LOCALAPPDATA") {
        git_roots.push(p.join("Programs").join("Git"));
    }
    if let Some(home) = dirs::home_dir() {
        git_roots.push(home.join("scoop").join("apps").join("git").join("current"));
        git_roots.push(home.join("scoop").join("apps").join("git-with-openssh").join("current"));
    }
    for root in git_roots {
        out.push(root.join("bin").join("bash.exe"));
    }

    // (c) System MSYS2
    out.push(PathBuf::from(r"C:\msys64\usr\bin\bash.exe"));
    if let Some(home) = dirs::home_dir() {
        out.push(home.join("scoop").join("apps").join("msys2").join("current").join("usr").join("bin").join("bash.exe"));
    }
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
fn first_existing(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|p| p.is_file()).cloned()
}

/// Finds the best available `bash.exe` for tools such as Claude Code:
/// msys2-zsh pack -> Git for Windows -> system MSYS2.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn find_bash(dirs: &Dirs) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        first_existing(&bash_candidates(dirs))
    }
    #[cfg(not(windows))]
    {
        let _ = dirs;
        None
    }
}

/// Returns whether a directory contains at least one regular file or symlink.
#[cfg_attr(not(windows), allow(dead_code))]
fn dir_has_files(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    entries.flatten().any(|e| e.file_type().map(|t| t.is_file() || t.is_symlink()).unwrap_or(false))
}

/// Tool bin directories provided by currently installed optional packs.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn tool_path_entries(dirs: &Dirs) -> Vec<PathBuf> {
    let mut entries = Vec::new();
    let packs_bin = dirs.packs_bin_dir();
    if dir_has_files(&packs_bin) {
        entries.push(packs_bin);
    }
    let msys_bin = dirs.msys_pack_dir().join("usr").join("bin");
    if msys_bin.join("bash.exe").is_file() {
        entries.push(msys_bin);
    }
    entries
}

/// Reconciles a semicolon-delimited PATH string against the entries previously
/// managed by byndery and the entries currently desired.
///
/// Never removes entries that the user added themselves; always appends newly
/// managed entries at the end so system tools take precedence.
/// Returns `(new_path, now_managed, changed)`.
#[cfg_attr(not(windows), allow(dead_code))]
fn reconcile_path(current_path: &str, previously_managed: &[String], desired: &[String]) -> (String, Vec<String>, bool) {
    let mut parts: Vec<String> = current_path.split(';').map(str::trim).filter(|p| !p.is_empty()).map(String::from).collect();
    let orig = parts.clone();

    let contains_ci = |list: &[String], needle: &str| list.iter().any(|p| p.eq_ignore_ascii_case(needle));

    // Drop entries we previously added that are no longer desired (or were uninstalled).
    parts.retain(|p| !contains_ci(previously_managed, p) || contains_ci(desired, p));

    let mut now_managed: Vec<String> = Vec::new();
    for entry in desired {
        if contains_ci(&parts, entry) {
            if contains_ci(previously_managed, entry) && !contains_ci(&now_managed, entry) {
                now_managed.push(entry.clone());
            }
        } else {
            parts.push(entry.clone());
            now_managed.push(entry.clone());
        }
    }

    let changed = parts != orig;
    (parts.join(";"), now_managed, changed)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn integration_section(settings: &Value) -> &Value {
    settings
        .get("integrations")
        .filter(|v| v.is_object())
        .or_else(|| settings.get("integration"))
        .unwrap_or(&Value::Null)
}

#[cfg(windows)]
mod win {
    use super::{find_bash, reconcile_path, tool_path_entries};
    use crate::paths::Dirs;
    use std::path::Path;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
    use winreg::RegKey;

    const MENU_KEYS: [&str; 3] = [
        r"Software\Classes\Directory\shell\byndery",
        r"Software\Classes\Directory\Background\shell\byndery",
        r"Software\Classes\Drive\shell\byndery",
    ];
    const BASH_VAR: &str = "CLAUDE_CODE_GIT_BASH_PATH";
    const OURS: &str = r"Software\byndery\Integration";

    fn hkcu() -> RegKey {
        RegKey::predef(HKEY_CURRENT_USER)
    }

    pub fn explorer_menu(exe: &Path, on: bool) {
        for key in MENU_KEYS {
            if on {
                let Ok((k, _)) = hkcu().create_subkey(key) else { continue };
                let _ = k.set_value("", &"Open in byndery");
                let _ = k.set_value("Icon", &format!("\"{}\"", exe.display()));
                if let Ok((c, _)) = k.create_subkey("command") {
                    // `%V` works across directories, backgrounds, and drive roots. On `Drive\shell`,
                    // `%V` always ends with `\` (`C:\`), which would escape the closing quote in
                    // `"%V"`; appending `.` produces `"C:\."`. `lib.rs` also trims stray trailing `"`
                    // from `Directory\Background\shell` when invoked inside a drive root.
                    let arg = if key.contains("Drive") { "%V." } else { "%V" };
                    let _ = c.set_value("", &format!("\"{}\" \"{}\"", exe.display(), arg));
                }
            } else {
                let _ = hkcu().delete_subkey_all(key);
            }
        }
    }

    fn env_key() -> Option<RegKey> {
        hkcu().open_subkey_with_flags("Environment", KEY_READ | KEY_WRITE).ok()
    }

    fn ours() -> Option<RegKey> {
        hkcu().create_subkey(OURS).ok().map(|(k, _)| k)
    }

    /// Lets other programs see an environment change without signing out.
    fn announce() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE};
        let what: Vec<u16> = "Environment\0".encode_utf16().collect();
        let mut result = 0usize;
        unsafe {
            SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, what.as_ptr() as isize, SMTO_ABORTIFHUNG, 2000, &mut result);
        }
    }

    /// Points Claude Code at detected bash (msys2-zsh pack, Git for Windows, or
    /// system MSYS2), unless the user set the variable to something else.
    pub fn git_bash_for_apps(dirs: &Dirs, on: bool) {
        let (Some(env), Some(ours)) = (env_key(), ours()) else { return };
        let current: Option<String> = env.get_value(BASH_VAR).ok();
        let mine: Option<String> = ours.get_value(BASH_VAR).ok();
        if on {
            if let Some(bash_path) = find_bash(dirs) {
                let bash = bash_path.to_string_lossy().to_string();
                if (current.is_none() || current == mine) && current.as_deref() != Some(&bash) {
                    let _ = env.set_value(BASH_VAR, &bash);
                    let _ = ours.set_value(BASH_VAR, &bash);
                    announce();
                }
                return;
            }
        }
        if current.is_some() && current == mine {
            let _ = env.delete_value(BASH_VAR);
            let _ = ours.delete_value(BASH_VAR);
            announce();
        }
    }

    /// Appends installed pack tool directories (`<local>/packs/bin` and
    /// `<local>/packs/msys2-zsh/usr/bin`) to the user PATH, after everything
    /// else so Windows' own tools win.
    pub fn tools_on_path(dirs: &Dirs, on: bool) {
        let (Some(env), Some(ours)) = (env_key(), ours()) else { return };
        let current: String = env.get_value("Path").unwrap_or_default();
        let prev_raw: String = ours.get_value("Path").unwrap_or_default();
        let prev: Vec<String> = prev_raw.split(';').map(str::trim).filter(|p| !p.is_empty()).map(String::from).collect();
        let desired: Vec<String> = if on {
            tool_path_entries(dirs).into_iter().map(|p| p.to_string_lossy().to_string()).collect()
        } else {
            Vec::new()
        };

        let (updated, now_managed, changed) = reconcile_path(&current, &prev, &desired);
        if changed {
            let _ = env.set_raw_value("Path", &winreg::RegValue { vtype: winreg::enums::REG_EXPAND_SZ, bytes: to_wide(&updated) });
        }
        if now_managed.is_empty() {
            let _ = ours.delete_value("Path");
        } else {
            let _ = ours.set_value("Path", &now_managed.join(";"));
        }
        if changed {
            announce();
        }
    }

    fn to_wide(s: &str) -> Vec<u8> {
        s.encode_utf16().chain(std::iter::once(0)).flat_map(|u| u.to_le_bytes()).collect()
    }

    pub fn status(dirs: &Dirs) -> serde_json::Value {
        let env = env_key();
        let bash_var: Option<String> = env.as_ref().and_then(|e| e.get_value(BASH_VAR).ok());
        let detected = find_bash(dirs).map(|p| p.to_string_lossy().to_string());
        let path_val: String = env.as_ref().and_then(|e| e.get_value("Path").ok()).unwrap_or_default();
        let tools_entries = tool_path_entries(dirs);
        let tools_active = !tools_entries.is_empty()
            && tools_entries.iter().all(|dir| {
                let d = dir.to_string_lossy();
                path_val.split(';').any(|p| p.trim().eq_ignore_ascii_case(&d))
            });
        serde_json::json!({
            "explorerMenu": hkcu().open_subkey(MENU_KEYS[0]).is_ok(),
            "gitBashForApps": bash_var.is_some(),
            "gitBashPath": bash_var,
            "toolsOnPath": tools_active,
            "bash": detected,
        })
    }

    pub fn remove_all(dirs: &Dirs, exe: &Path) {
        explorer_menu(exe, false);
        git_bash_for_apps(dirs, false);
        tools_on_path(dirs, false);
        let _ = hkcu().delete_subkey_all(OURS);
    }
}

/// Brings the registry in line with Settings > Integrations.
pub fn apply(dirs: &Dirs, settings: &Value) {
    #[cfg(windows)]
    {
        let Ok(exe) = std::env::current_exe() else { return };
        let i = integration_section(settings);
        win::explorer_menu(&exe, i["explorerMenu"].as_bool().unwrap_or(true));
        win::git_bash_for_apps(dirs, i["gitBashForApps"].as_bool().unwrap_or(false));
        win::tools_on_path(dirs, i["toolsOnPath"].as_bool().unwrap_or(false));
    }
    #[cfg(not(windows))]
    let _ = (dirs, settings);
}

pub fn status(dirs: &Dirs) -> Value {
    #[cfg(windows)]
    {
        win::status(dirs)
    }
    #[cfg(not(windows))]
    {
        let _ = dirs;
        serde_json::json!({
            "explorerMenu": false,
            "gitBashForApps": false,
            "gitBashPath": null,
            "toolsOnPath": false,
            "bash": null
        })
    }
}

/// Undoes everything; the uninstaller runs `byndery --unintegrate`.
pub fn remove_all(dirs: &Dirs) {
    #[cfg(windows)]
    if let Ok(exe) = std::env::current_exe() {
        win::remove_all(dirs, &exe);
    }
    #[cfg(not(windows))]
    let _ = dirs;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn first_existing_respects_priority() {
        let tmp = std::env::temp_dir().join(format!("byndery-int-{}", uuid::Uuid::new_v4()));
        let pack_bash = tmp.join("packs/msys2-zsh/usr/bin/bash.exe");
        let git_bash = tmp.join("Git/bin/bash.exe");
        let sys_msys = tmp.join("msys64/usr/bin/bash.exe");
        std::fs::create_dir_all(git_bash.parent().unwrap()).unwrap();
        std::fs::create_dir_all(sys_msys.parent().unwrap()).unwrap();
        std::fs::write(&git_bash, "git-bash").unwrap();
        std::fs::write(&sys_msys, "sys-msys").unwrap();

        let candidates = vec![pack_bash.clone(), git_bash.clone(), sys_msys.clone()];
        // Without msys2-zsh pack, falls back to Git for Windows.
        assert_eq!(first_existing(&candidates), Some(git_bash.clone()));

        // Once msys2-zsh pack is installed, it takes priority.
        std::fs::create_dir_all(pack_bash.parent().unwrap()).unwrap();
        std::fs::write(&pack_bash, "pack-bash").unwrap();
        assert_eq!(first_existing(&candidates), Some(pack_bash));

        // If only system MSYS2 exists, it is selected.
        let only_sys = vec![tmp.join("missing/bash.exe"), sys_msys.clone()];
        assert_eq!(first_existing(&only_sys), Some(sys_msys));

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn reconcile_path_adds_updates_and_removes_only_managed() {
        let current = r"C:\Windows\System32;C:\Users\me\bin";
        let packs_bin = r"C:\Users\me\AppData\Local\com.holarky.byndery\packs\bin".to_string();
        let msys_bin = r"C:\Users\me\AppData\Local\com.holarky.byndery\packs\msys2-zsh\usr\bin".to_string();

        // Enable with both pack directories.
        let (p1, managed1, changed1) = reconcile_path(current, &[], &[packs_bin.clone(), msys_bin.clone()]);
        assert!(changed1);
        assert_eq!(managed1, vec![packs_bin.clone(), msys_bin.clone()]);
        assert!(p1.ends_with(&format!("{packs_bin};{msys_bin}")));

        // Re-running with the same desired list is a no-op.
        let (p2, managed2, changed2) = reconcile_path(&p1, &managed1, &[packs_bin.clone(), msys_bin.clone()]);
        assert!(!changed2);
        assert_eq!(p2, p1);
        assert_eq!(managed2, managed1);

        // Uninstalling msys2-zsh drops only msys_bin while keeping packs_bin.
        let (p3, managed3, changed3) = reconcile_path(&p2, &managed2, std::slice::from_ref(&packs_bin));
        assert!(changed3);
        assert_eq!(managed3, vec![packs_bin.clone()]);
        assert!(p3.contains(&packs_bin));
        assert!(!p3.contains(&msys_bin));

        // Disabling / --unintegrate removes remaining managed entries and leaves user PATH untouched.
        let (p4, managed4, changed4) = reconcile_path(&p3, &managed3, &[]);
        assert!(changed4);
        assert!(managed4.is_empty());
        assert_eq!(p4, current);

        // User-owned entry already in PATH is never claimed or deleted on disable.
        let user_has_packs = format!("{current};{packs_bin}");
        let (p5, managed5, changed5) = reconcile_path(&user_has_packs, &[], std::slice::from_ref(&packs_bin));
        assert!(!changed5);
        assert!(managed5.is_empty());
        let (p6, _, changed6) = reconcile_path(&p5, &managed5, &[]);
        assert!(!changed6);
        assert_eq!(p6, user_has_packs);
    }

    #[test]
    fn settings_section_prefers_integrations_with_legacy_fallback() {
        let modern = json!({ "integrations": { "explorerMenu": false } });
        assert_eq!(integration_section(&modern)["explorerMenu"], json!(false));
        let legacy = json!({ "integration": { "explorerMenu": true } });
        assert_eq!(integration_section(&legacy)["explorerMenu"], json!(true));
    }
}
