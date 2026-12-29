//! Where byndery keeps things, and the path forms shared with the renderer.
//!
//! Paths cross to the renderer in one canonical form: forward slashes and an
//! upper-case drive letter, as in `src/shared/paths.ts`.

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// The folders byndery uses on this machine.
#[derive(Clone, Debug)]
pub struct Dirs {
    /// Settings, history and window state (%APPDATA%\byndery on Windows).
    pub data: PathBuf,
    /// Large per-machine files: optional packs (MSYS2, prompts, fonts, CLI tools).
    pub local: PathBuf,
    /// byndery's shell integration scripts.
    pub integration: PathBuf,
    /// Optional vendor resources in development or custom builds.
    pub vendor: PathBuf,
    /// Helper programs shipped beside the app (byndery-handoff.exe).
    pub helpers: PathBuf,
}

impl Dirs {
    pub fn new(app: &AppHandle, data_override: Option<PathBuf>) -> Dirs {
        let base = |d: Option<PathBuf>| d.unwrap_or_else(std::env::temp_dir).join("byndery");
        let data = data_override
            .or_else(|| {
                std::env::var_os("BYNDERY_DATA_DIR")
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| base(dirs::config_dir()));
        let local = local_dir();
        let resources = app.path().resource_dir().ok();
        // Development runs use the repository's folders.
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let pick = |packaged: &str, dev: PathBuf| -> PathBuf {
            if let Some(r) = &resources {
                let p = r.join(packaged);
                if p.exists() {
                    return p;
                }
            }
            dev
        };
        let integration = pick("shell", repo.join("resources").join("shell"));
        let vendor = pick("vendor", repo.join("vendor"));
        let helpers = pick("handoff", repo.join("build").join("handoff"));
        let _ = std::fs::create_dir_all(&data);
        Dirs { data, local, integration, vendor, helpers }
    }

    /// Folders for headless / CLI invocations where no Tauri AppHandle exists.
    pub fn standalone(exe_dir: &Path) -> Dirs {
        let base = |d: Option<PathBuf>| d.unwrap_or_else(std::env::temp_dir).join("byndery");
        Dirs {
            data: base(dirs::config_dir()),
            local: local_dir(),
            integration: exe_dir.join("shell"),
            vendor: exe_dir.join("vendor"),
            helpers: exe_dir.join("handoff"),
        }
    }

    pub fn managed_zsh(&self) -> PathBuf {
        self.data.join("shell").join("managed.zsh")
    }

    pub fn managed_sh(&self) -> PathBuf {
        self.data.join("shell").join("managed.sh")
    }

    pub fn managed_shell_file(&self, zsh: bool) -> PathBuf {
        if zsh {
            self.managed_zsh()
        } else {
            self.managed_sh()
        }
    }

    /// Root directory for all optional installed packs.
    pub fn packs_dir(&self) -> PathBuf {
        self.local.join("packs")
    }

    /// Install directory for a specific pack id.
    pub fn pack_dir(&self, id: &str) -> PathBuf {
        self.packs_dir().join(id)
    }

    /// Shared bin directory where CLI tool packs install executables.
    pub fn packs_bin_dir(&self) -> PathBuf {
        self.packs_dir().join("bin")
    }

    /// Optional MSYS2 + zsh shell environment pack directory.
    pub fn msys_pack_dir(&self) -> PathBuf {
        self.pack_dir("msys2-zsh")
    }

    /// Compatibility alias pointing to the MSYS2 pack directory.
    #[allow(dead_code)]
    pub fn msys(&self) -> PathBuf {
        self.msys_pack_dir()
    }

    /// User-registered custom third-party pack manifests.
    pub fn custom_packs_file(&self) -> PathBuf {
        self.data.join("custom-packs.json")
    }

    /// Local MCP server discovery file (`{ port, token, pid, workspace }`).
    pub fn mcp_discovery_file(&self) -> PathBuf {
        self.data.join("mcp.json")
    }

    /// Directory where downloaded app updates are staged.
    #[allow(dead_code)]
    pub fn updates_dir(&self) -> PathBuf {
        self.data.join("updates")
    }

    /// Control IPC endpoint path.
    ///
    /// On Unix, `$XDG_RUNTIME_DIR/byndery-ctl.sock` or `/tmp/byndery-ctl-<user>.sock`.
    /// On Windows, a placeholder path since control IPC uses a named pipe.
    #[allow(dead_code)]
    pub fn ctl_socket_path(&self) -> PathBuf {
        #[cfg(unix)]
        {
            if let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR") {
                if !runtime.is_empty() {
                    return PathBuf::from(runtime).join("byndery-ctl.sock");
                }
            }
            let raw_user = std::env::var("USER")
                .or_else(|_| std::env::var("LOGNAME"))
                .unwrap_or_default();
            let user = sanitize_user(&raw_user);
            PathBuf::from(format!("/tmp/byndery-ctl-{user}.sock"))
        }
        #[cfg(not(unix))]
        {
            let raw_user = std::env::var("USERNAME").unwrap_or_default();
            let user = sanitize_user(&raw_user);
            PathBuf::from(format!(r"\\.\pipe\byndery-ctl-{user}"))
        }
    }
}

#[allow(dead_code)]
fn sanitize_user(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "user".to_string();
    }
    if trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return trimmed.to_string();
    }
    let prefix: String = trimmed
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(16)
        .collect();
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in trimmed.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    if prefix.is_empty() {
        format!("u-{hash:016x}")
    } else {
        format!("{prefix}-{hash:016x}")
    }
}

/// Large per-machine files. Named after the bundle id: the install folder is
/// %LOCALAPPDATA%\byndery, and the uninstaller's "delete app data" box
/// removes this one.
pub fn local_dir() -> PathBuf {
    dirs::data_local_dir().unwrap_or_else(std::env::temp_dir).join("com.holarky.byndery")
}

pub fn is_windows_path(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

/// Replaces backslashes with forward slashes without otherwise rewriting the path.
pub fn to_forward_slash(p: &str) -> String {
    p.replace('\\', "/")
}

/// Forward slashes, upper-case drive letter, stripped Windows `\\?\` verbatim
/// prefix, no doubled or trailing slash.
pub fn normalize(p: &str) -> String {
    let mut s = to_forward_slash(p);
    // Strip Windows extended-length verbatim prefixes (`\\?\C:\...`, `\\?\UNC\server\share`).
    if s.as_bytes()
        .get(..8)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"//?/UNC/"))
    {
        s = format!("//{}", &s[8..]);
    } else if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    if s.len() >= 2 && s.as_bytes()[1] == b':' && s.as_bytes()[0].is_ascii_lowercase() {
        s = s[..1].to_ascii_uppercase() + &s[1..];
    }
    // UNC paths (//server/share, //wsl.localhost/Ubuntu) keep their leading //.
    let unc = s.starts_with("//") && s.as_bytes().get(2).map(|c| *c != b'/').unwrap_or(false);
    while s.contains("//") {
        s = s.replace("//", "/");
    }
    if unc {
        s.insert(0, '/');
    }
    let drive_root = s.len() == 3 && s.as_bytes()[1] == b':' && s.ends_with('/');
    if s.len() > 1 && s.ends_with('/') && !drive_root {
        s.pop();
    }
    s
}

pub fn normalize_path(p: &Path) -> String {
    normalize(&p.to_string_lossy())
}

/// C:/Users/me -> /c/Users/me, the form MSYS shells take.
pub fn to_msys(p: &str) -> String {
    let s = normalize(p);
    let b = s.as_bytes();
    if b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic() {
        let rest = &s[2..];
        return format!("/{}{}", (b[0] as char).to_ascii_lowercase(), rest);
    }
    s
}

/// C:/Users/me -> /mnt/c/Users/me; //wsl.localhost/<distro>/x -> /x.
#[allow(dead_code)]
pub fn to_wsl(p: &str) -> String {
    let s = normalize(p);
    let lower = s.to_ascii_lowercase();
    for prefix in ["//wsl.localhost/", "//wsl$/"] {
        if lower.starts_with(prefix) {
            let rest = &s[prefix.len()..];
            return match rest.find('/') {
                Some(idx) => rest[idx..].to_string(),
                None => "/".to_string(),
            };
        }
    }
    let b = s.as_bytes();
    if b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic() {
        let rest = &s[2..];
        let rest = if rest == "/" { "" } else { rest };
        return format!("/mnt/{}{}", (b[0] as char).to_ascii_lowercase(), rest);
    }
    s
}

/// Path dialect conversion for a shell environment.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathDialect {
    Posix,
    Windows,
    Msys,
    Wsl,
}

/// Converts a canonical path into the requested shell path dialect.
#[allow(dead_code)]
pub fn to_dialect(p: &str, dialect: PathDialect) -> String {
    match dialect {
        PathDialect::Posix => normalize(p),
        PathDialect::Windows => normalize(p).replace('/', "\\"),
        PathDialect::Msys => to_msys(p),
        PathDialect::Wsl => to_wsl(p),
    }
}

/// A path from the renderer, in the platform's own form.
pub fn native(p: &str) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(p.replace('/', "\\"))
    } else {
        PathBuf::from(p)
    }
}

pub fn home() -> String {
    dirs::home_dir().map(|h| normalize_path(&h)).unwrap_or_else(|| "/".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dirs() -> Dirs {
        Dirs {
            data: PathBuf::from("/tmp/byndery-data"),
            local: PathBuf::from("/tmp/byndery-local"),
            integration: PathBuf::from("/tmp/byndery-shell"),
            vendor: PathBuf::from("/tmp/byndery-vendor"),
            helpers: PathBuf::from("/tmp/byndery-helpers"),
        }
    }

    #[test]
    fn forms() {
        assert_eq!(normalize("c:\\Users\\me\\"), "C:/Users/me");
        assert_eq!(normalize(r"\\?\c:\Users\me\"), "C:/Users/me");
        assert_eq!(normalize(r"\\?\C:\"), "C:/");
        assert_eq!(normalize(r"\\?\UNC\wsl.localhost\Ubuntu\home\"), "//wsl.localhost/Ubuntu/home");
        assert_eq!(normalize(r"\\?\unc\server\share\dir\"), "//server/share/dir");
        assert_eq!(normalize("C:/"), "C:/");
        assert_eq!(normalize("/usr//bin/"), "/usr/bin");
        assert_eq!(normalize("\\\\wsl.localhost\\Ubuntu\\home\\"), "//wsl.localhost/Ubuntu/home");
        assert_eq!(to_forward_slash("a\\b\\c"), "a/b/c");
        assert_eq!(to_msys("C:\\Users\\me"), "/c/Users/me");
        assert_eq!(to_wsl("C:\\Users\\me"), "/mnt/c/Users/me");
        assert_eq!(to_wsl("C:\\"), "/mnt/c");
        assert_eq!(to_wsl("\\\\wsl.localhost\\Ubuntu\\home\\me"), "/home/me");
        assert_eq!(to_dialect("C:/Users/me", PathDialect::Windows), "C:\\Users\\me");
        assert_eq!(to_dialect("C:/Users/me", PathDialect::Msys), "/c/Users/me");
        assert_eq!(to_dialect("C:/Users/me", PathDialect::Wsl), "/mnt/c/Users/me");
        assert!(is_windows_path("d:\\x"));
        assert!(!is_windows_path("/c/x"));
        // Multi-byte CJK straddling byte index 8 must never panic.
        assert_eq!(normalize("C:\\中文\\目录\\配置.ini"), "C:/中文/目录/配置.ini");
        assert_eq!(normalize("中文中文中文\\文件.txt"), "中文中文中文/文件.txt");
        assert_eq!(to_wsl("\\\\wsl.localhost\\Ubuntu\\中文\\测试.py"), "/中文/测试.py");
    }

    #[test]
    fn pack_and_integration_paths() {
        let d = test_dirs();
        assert_eq!(d.packs_dir(), PathBuf::from("/tmp/byndery-local/packs"));
        assert_eq!(d.pack_dir("starship"), PathBuf::from("/tmp/byndery-local/packs/starship"));
        assert_eq!(d.packs_bin_dir(), PathBuf::from("/tmp/byndery-local/packs/bin"));
        assert_eq!(d.msys_pack_dir(), PathBuf::from("/tmp/byndery-local/packs/msys2-zsh"));
        assert_eq!(d.custom_packs_file(), PathBuf::from("/tmp/byndery-data/custom-packs.json"));
        assert_eq!(d.mcp_discovery_file(), PathBuf::from("/tmp/byndery-data/mcp.json"));
        assert_eq!(d.managed_shell_file(true), PathBuf::from("/tmp/byndery-data/shell/managed.zsh"));
        assert_eq!(d.managed_shell_file(false), PathBuf::from("/tmp/byndery-data/shell/managed.sh"));
        assert!(d.ctl_socket_path().to_string_lossy().contains("byndery-ctl"));
    }
}
