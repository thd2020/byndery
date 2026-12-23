//! byndery's OS integration helpers (Settings > Integrations):
//! - "Open in byndery" in Windows Explorer folder / background / drive menus
//! - "Open with byndery" in Windows Explorer file menus + Windows "Open with"
//!   (`Applications\byndery.exe` + `SupportedTypes`), `App Paths\byndery.exe`,
//!   and `byndery://` URL protocol registration
//! - `CLAUDE_CODE_GIT_BASH_PATH` pointing to an installed bash (msys2-zsh pack,
//!   Git for Windows, or system MSYS2)
//! - Optional pack binaries (`<local>/packs/bin`) and MSYS2 pack tools
//!   (`<local>/packs/msys2-zsh/usr/bin`) on the user's PATH
//!
//! Reads detect both machine-wide (HKLM, from perMachine installer) and user-level
//! (HKCU) registrations using `KEY_READ` only. Per-user writes in HKCU are cleanly
//! undone by `byndery --unintegrate`, which the uninstaller runs.

use crate::paths::Dirs;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Supported file extensions registered under `Applications\byndery.exe\SupportedTypes`
/// so byndery appears cleanly in Windows "Open with" menus.
#[cfg_attr(not(windows), allow(dead_code))]
pub const SUPPORTED_FILE_TYPES: &[&str] = &[
    ".md", ".markdown", ".mdx", ".txt", ".log", ".json", ".jsonc", ".yaml", ".yml", ".toml",
    ".ini", ".cfg", ".conf", ".env", ".xml", ".csv", ".tsv", ".psv", ".tab", ".xlsx", ".xlsm",
    ".xlsb", ".xls", ".ods", ".docx", ".docm", ".dotx", ".dotm", ".doc", ".odt", ".rtf", ".pptx",
    ".pptm", ".ppsx", ".potx", ".ppt", ".odp", ".pdf", ".ts", ".tsx", ".js", ".jsx", ".mjs",
    ".cjs", ".rs", ".py", ".go", ".java", ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".rb",
    ".php", ".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ".lua", ".sql", ".html",
    ".htm", ".css", ".scss", ".less", ".vue", ".svelte", ".diff", ".patch", ".dockerfile",
    ".gitignore", ".editorconfig",
];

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
        out.push(
            home.join("scoop")
                .join("apps")
                .join("msys2")
                .join("current")
                .join("usr")
                .join("bin")
                .join("bash.exe"),
        );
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
    entries
        .flatten()
        .any(|e| e.file_type().map(|t| t.is_file() || t.is_symlink()).unwrap_or(false))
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
fn reconcile_path(
    current_path: &str,
    previously_managed: &[String],
    desired: &[String],
) -> (String, Vec<String>, bool) {
    let mut parts: Vec<String> = current_path
        .split(';')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(String::from)
        .collect();
    let orig = parts.clone();

    let contains_ci =
        |list: &[String], needle: &str| list.iter().any(|p| p.eq_ignore_ascii_case(needle));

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

/// Checks whether `byndery-cli` is present in any directory on the given PATH entries.
fn cli_present_in_path_list<'a>(dirs: impl Iterator<Item = &'a str>) -> bool {
    let bin_name = if cfg!(windows) {
        "byndery-cli.exe"
    } else {
        "byndery-cli"
    };
    for raw in dirs {
        let trimmed = raw.trim().trim_matches('"');
        if trimmed.is_empty() {
            continue;
        }
        if Path::new(trimmed).join(bin_name).is_file() {
            return true;
        }
    }
    false
}

/// Resolves the scope label from machine (HKLM) vs user (HKCU) presence.
#[cfg_attr(not(windows), allow(dead_code))]
fn compute_explorer_scope(has_machine: bool, has_user: bool) -> &'static str {
    if has_machine {
        "machine"
    } else if has_user {
        "user"
    } else {
        "none"
    }
}

#[cfg(windows)]
mod win {
    use super::{
        cli_present_in_path_list, compute_explorer_scope, find_bash, reconcile_path,
        tool_path_entries, SUPPORTED_FILE_TYPES,
    };
    use crate::paths::Dirs;
    use std::path::Path;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE};
    use winreg::RegKey;

    const FOLDER_MENU_KEYS: [&str; 3] = [
        r"Software\Classes\Directory\shell\byndery",
        r"Software\Classes\Directory\Background\shell\byndery",
        r"Software\Classes\Drive\shell\byndery",
    ];
    const FILE_MENU_KEY: &str = r"Software\Classes\*\shell\byndery";
    const APP_CLASS_KEY: &str = r"Software\Classes\Applications\byndery.exe";
    const APP_PATHS_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\App Paths\byndery.exe";
    const PROTOCOL_KEY: &str = r"Software\Classes\byndery";
    const MACHINE_ENV_KEY: &str =
        r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment";
    const BASH_VAR: &str = "CLAUDE_CODE_GIT_BASH_PATH";
    const OURS: &str = r"Software\byndery\Integration";

    fn hkcu() -> RegKey {
        RegKey::predef(HKEY_CURRENT_USER)
    }

    fn hklm() -> RegKey {
        RegKey::predef(HKEY_LOCAL_MACHINE)
    }

    fn key_exists_read(root: &RegKey, path: &str) -> bool {
        root.open_subkey_with_flags(path, KEY_READ).is_ok()
    }

    /// Checks whether a shell command key exists under HKLM and already points at `exe`.
    fn hklm_command_matches(key: &str, exe: &Path) -> bool {
        let cmd_path = format!(r"{key}\command");
        let Ok(k) = hklm().open_subkey_with_flags(&cmd_path, KEY_READ) else {
            return false;
        };
        let Ok(val): Result<String, _> = k.get_value("") else {
            return false;
        };
        let exe_str = exe.to_string_lossy();
        val.to_ascii_lowercase()
            .contains(&exe_str.to_ascii_lowercase())
    }

    pub fn explorer_folder_menu(exe: &Path, on: bool) {
        for key in FOLDER_MENU_KEYS {
            if on {
                // If perMachine installer already registered HKLM for this exact exe, avoid creating a redundant HKCU shadow.
                if hklm_command_matches(key, exe) {
                    continue;
                }
                let Ok((k, _)) = hkcu().create_subkey(key) else { continue };
                let _ = k.set_value("", &"Open in Byndery");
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
                if crate::elevated_pty::is_process_elevated() {
                    let _ = hklm().delete_subkey_all(key);
                }
            }
        }
    }

    pub fn explorer_file_menu(exe: &Path, on: bool) {
        if on {
            if !hklm_command_matches(FILE_MENU_KEY, exe) {
                if let Ok((k, _)) = hkcu().create_subkey(FILE_MENU_KEY) {
                    let _ = k.set_value("", &"Open with Byndery");
                    let _ = k.set_value("Icon", &format!("\"{}\"", exe.display()));
                    if let Ok((c, _)) = k.create_subkey("command") {
                        let _ = c.set_value("", &format!("\"{}\" \"%1\"", exe.display()));
                    }
                }
            }
            // Register Applications\byndery.exe + SupportedTypes for Windows "Open with" list.
            if !key_exists_read(&hklm(), APP_CLASS_KEY) {
                if let Ok((app_k, _)) = hkcu().create_subkey(APP_CLASS_KEY) {
                    let _ = app_k.set_value("FriendlyAppName", &"Byndery");
                    if let Ok((icon_k, _)) = app_k.create_subkey("DefaultIcon") {
                        let _ = icon_k.set_value("", &format!("\"{}\",0", exe.display()));
                    }
                    if let Ok((cmd_k, _)) = app_k.create_subkey(r"shell\open\command") {
                        let _ = cmd_k.set_value("", &format!("\"{}\" \"%1\"", exe.display()));
                    }
                    if let Ok((sup_k, _)) = app_k.create_subkey("SupportedTypes") {
                        for ext in SUPPORTED_FILE_TYPES {
                            let _ = sup_k.set_value(ext, &"");
                        }
                    }
                }
            }
        } else {
            let _ = hkcu().delete_subkey_all(FILE_MENU_KEY);
            let _ = hkcu().delete_subkey_all(APP_CLASS_KEY);
            if crate::elevated_pty::is_process_elevated() {
                let _ = hklm().delete_subkey_all(FILE_MENU_KEY);
                let _ = hklm().delete_subkey_all(APP_CLASS_KEY);
            }
        }
    }

    /// Registers `App Paths\byndery.exe` (for Win+R -> `byndery`) and `byndery://`
    /// URL protocol in HKCU when not already registered in HKLM.
    pub fn app_paths_and_protocol(exe: &Path, on: bool) {
        if on {
            if !key_exists_read(&hklm(), APP_PATHS_KEY) {
                if let Ok((k, _)) = hkcu().create_subkey(APP_PATHS_KEY) {
                    let _ = k.set_value("", &exe.to_string_lossy().to_string());
                    if let Some(parent) = exe.parent() {
                        let _ = k.set_value("Path", &parent.to_string_lossy().to_string());
                    }
                }
            }
            if !key_exists_read(&hklm(), PROTOCOL_KEY) {
                if let Ok((k, _)) = hkcu().create_subkey(PROTOCOL_KEY) {
                    let _ = k.set_value("", &"URL:Byndery Protocol");
                    let _ = k.set_value("URL Protocol", &"");
                    if let Ok((icon_k, _)) = k.create_subkey("DefaultIcon") {
                        let _ = icon_k.set_value("", &format!("\"{}\",0", exe.display()));
                    }
                    if let Ok((cmd_k, _)) = k.create_subkey(r"shell\open\command") {
                        let _ = cmd_k.set_value("", &format!("\"{}\" \"%1\"", exe.display()));
                    }
                }
            }
        } else {
            let _ = hkcu().delete_subkey_all(APP_PATHS_KEY);
            let _ = hkcu().delete_subkey_all(PROTOCOL_KEY);
        }
    }

    fn env_key_rw() -> Option<RegKey> {
        hkcu()
            .open_subkey_with_flags("Environment", KEY_READ | KEY_WRITE)
            .ok()
    }

    fn env_key_ro() -> Option<RegKey> {
        hkcu().open_subkey_with_flags("Environment", KEY_READ).ok()
    }

    fn machine_env_key_ro() -> Option<RegKey> {
        hklm().open_subkey_with_flags(MACHINE_ENV_KEY, KEY_READ).ok()
    }

    fn ours() -> Option<RegKey> {
        hkcu().create_subkey(OURS).ok().map(|(k, _)| k)
    }

    /// Lets other programs see an environment change without signing out.
    fn announce() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
        };
        let what: Vec<u16> = "Environment\0".encode_utf16().collect();
        let mut result = 0usize;
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                what.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                2000,
                &mut result,
            );
        }
    }

    /// Points Claude Code at detected bash (msys2-zsh pack, Git for Windows, or
    /// system MSYS2), unless the user set the variable to something else.
    pub fn git_bash_for_apps(dirs: &Dirs, on: bool) {
        let (Some(env), Some(ours)) = (env_key_rw(), ours()) else { return };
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
        let (Some(env), Some(ours)) = (env_key_rw(), ours()) else { return };
        let current: String = env.get_value("Path").unwrap_or_default();
        let prev_raw: String = ours.get_value("Path").unwrap_or_default();
        let prev: Vec<String> = prev_raw
            .split(';')
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(String::from)
            .collect();
        let desired: Vec<String> = if on {
            tool_path_entries(dirs)
                .into_iter()
                .map(|p| p.to_string_lossy().to_string())
                .collect()
        } else {
            Vec::new()
        };

        let (updated, now_managed, changed) = reconcile_path(&current, &prev, &desired);
        if changed {
            let _ = env.set_raw_value(
                "Path",
                &winreg::RegValue {
                    vtype: winreg::enums::REG_EXPAND_SZ,
                    bytes: to_wide(&updated),
                },
            );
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
        s.encode_utf16()
            .chain(std::iter::once(0))
            .flat_map(|u| u.to_le_bytes())
            .collect()
    }

    pub fn status(dirs: &Dirs) -> serde_json::Value {
        // Strictly read-only registry inspection (KEY_READ only).
        let env = env_key_ro();
        let machine_env = machine_env_key_ro();

        let bash_var: Option<String> = env
            .as_ref()
            .and_then(|e| e.get_value::<String, _>(BASH_VAR).ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let detected = find_bash(dirs).map(|p| p.to_string_lossy().to_string());

        let user_path: String = env
            .as_ref()
            .and_then(|e| e.get_value("Path").ok())
            .unwrap_or_default();
        let machine_path: String = machine_env
            .as_ref()
            .and_then(|e| e.get_value("Path").ok())
            .unwrap_or_default();
        let proc_path: String = std::env::var("PATH").unwrap_or_default();

        let tools_entries = tool_path_entries(dirs);
        let tools_active = !tools_entries.is_empty()
            && tools_entries.iter().all(|dir| {
                let d = dir.to_string_lossy();
                user_path
                    .split(';')
                    .any(|p| p.trim().eq_ignore_ascii_case(&d))
            });

        let cli_on_path = cli_present_in_path_list(
            machine_path
                .split(';')
                .chain(user_path.split(';'))
                .chain(proc_path.split(';')),
        );

        let hklm_folder = key_exists_read(&hklm(), FOLDER_MENU_KEYS[0]);
        let hkcu_folder = key_exists_read(&hkcu(), FOLDER_MENU_KEYS[0]);
        let hklm_file = key_exists_read(&hklm(), FILE_MENU_KEY);
        let hkcu_file = key_exists_read(&hkcu(), FILE_MENU_KEY);
        let app_paths =
            key_exists_read(&hklm(), APP_PATHS_KEY) || key_exists_read(&hkcu(), APP_PATHS_KEY);
        let explorer_scope = compute_explorer_scope(hklm_folder || hklm_file, hkcu_folder || hkcu_file);

        let git_bash_active = bash_var
            .as_deref()
            .map(|p| Path::new(p).is_file())
            .unwrap_or(false);

        serde_json::json!({
            "explorerMenu": hklm_folder || hkcu_folder,
            "explorerFileMenu": hklm_file || hkcu_file,
            "explorerScope": explorer_scope,
            "appPaths": app_paths,
            "cliOnPath": cli_on_path,
            "gitBashForApps": git_bash_active,
            "gitBashPath": bash_var,
            "toolsOnPath": tools_active,
            "bash": detected,
        })
    }

    pub fn remove_all(dirs: &Dirs, exe: &Path) {
        explorer_folder_menu(exe, false);
        explorer_file_menu(exe, false);
        app_paths_and_protocol(exe, false);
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
        win::explorer_folder_menu(&exe, i["explorerMenu"].as_bool().unwrap_or(true));
        win::explorer_file_menu(&exe, i["explorerFileMenu"].as_bool().unwrap_or(true));
        win::app_paths_and_protocol(&exe, true);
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
        let path_env = std::env::var("PATH").unwrap_or_default();
        let cli_on_path = cli_present_in_path_list(path_env.split(':'));
        serde_json::json!({
            "explorerMenu": false,
            "explorerFileMenu": false,
            "explorerScope": "none",
            "appPaths": false,
            "cliOnPath": cli_on_path,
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
        assert_eq!(first_existing(&candidates), Some(git_bash.clone()));

        std::fs::create_dir_all(pack_bash.parent().unwrap()).unwrap();
        std::fs::write(&pack_bash, "pack-bash").unwrap();
        assert_eq!(first_existing(&candidates), Some(pack_bash));

        let only_sys = vec![tmp.join("missing/bash.exe"), sys_msys.clone()];
        assert_eq!(first_existing(&only_sys), Some(sys_msys));

        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn reconcile_path_adds_updates_and_removes_only_managed() {
        let current = r"C:\Windows\System32;C:\Users\me\bin";
        let packs_bin = r"C:\Users\me\AppData\Local\com.holarky.byndery\packs\bin".to_string();
        let msys_bin =
            r"C:\Users\me\AppData\Local\com.holarky.byndery\packs\msys2-zsh\usr\bin".to_string();

        let (p1, managed1, changed1) =
            reconcile_path(current, &[], &[packs_bin.clone(), msys_bin.clone()]);
        assert!(changed1);
        assert_eq!(managed1, vec![packs_bin.clone(), msys_bin.clone()]);
        assert!(p1.ends_with(&format!("{packs_bin};{msys_bin}")));

        let (p2, managed2, changed2) =
            reconcile_path(&p1, &managed1, &[packs_bin.clone(), msys_bin.clone()]);
        assert!(!changed2);
        assert_eq!(p2, p1);
        assert_eq!(managed2, managed1);

        let (p3, managed3, changed3) =
            reconcile_path(&p2, &managed2, std::slice::from_ref(&packs_bin));
        assert!(changed3);
        assert_eq!(managed3, vec![packs_bin.clone()]);
        assert!(p3.contains(&packs_bin));
        assert!(!p3.contains(&msys_bin));

        let (p4, managed4, changed4) = reconcile_path(&p3, &managed3, &[]);
        assert!(changed4);
        assert!(managed4.is_empty());
        assert_eq!(p4, current);

        let user_has_packs = format!("{current};{packs_bin}");
        let (p5, managed5, changed5) =
            reconcile_path(&user_has_packs, &[], std::slice::from_ref(&packs_bin));
        assert!(!changed5);
        assert!(managed5.is_empty());
        let (p6, _, changed6) = reconcile_path(&p5, &managed5, &[]);
        assert!(!changed6);
        assert_eq!(p6, user_has_packs);
    }

    #[test]
    fn explorer_scope_and_supported_file_types() {
        assert_eq!(compute_explorer_scope(true, false), "machine");
        assert_eq!(compute_explorer_scope(true, true), "machine");
        assert_eq!(compute_explorer_scope(false, true), "user");
        assert_eq!(compute_explorer_scope(false, false), "none");
        assert!(SUPPORTED_FILE_TYPES.contains(&".md"));
        assert!(SUPPORTED_FILE_TYPES.contains(&".ts"));
        assert!(SUPPORTED_FILE_TYPES.contains(&".rs"));
        assert!(SUPPORTED_FILE_TYPES.contains(&".json"));
    }

    #[test]
    fn cli_on_path_detection() {
        let tmp = std::env::temp_dir().join(format!("byndery-clipath-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let s = tmp.to_string_lossy().to_string();
        assert!(!cli_present_in_path_list(std::iter::once(s.as_str())));
        let bin = if cfg!(windows) {
            "byndery-cli.exe"
        } else {
            "byndery-cli"
        };
        std::fs::write(tmp.join(bin), b"").unwrap();
        assert!(cli_present_in_path_list(std::iter::once(s.as_str())));
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn settings_section_prefers_integrations_with_legacy_fallback() {
        let modern = json!({ "integrations": { "explorerMenu": false, "explorerFileMenu": false } });
        assert_eq!(integration_section(&modern)["explorerMenu"], json!(false));
        assert_eq!(integration_section(&modern)["explorerFileMenu"], json!(false));
        let legacy = json!({ "integration": { "explorerMenu": true } });
        assert_eq!(integration_section(&legacy)["explorerMenu"], json!(true));
    }
}
