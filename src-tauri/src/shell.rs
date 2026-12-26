//! The shells byndery can start: detected on this machine (or provided by
//! optional installed packs), plus user-defined profiles from settings.
//!
//! Each terminal tab or split pane runs its own native shell profile cleanly
//! without shell blending or cross-shell command routing.

use crate::paths::{is_windows_path, normalize, normalize_path, to_msys, Dirs};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_millis(900);

#[derive(Clone, Debug, Serialize)]
pub struct MsysMounts {
    pub root: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmp: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ShellSpec {
    /// Short name shown on the tab.
    pub name: String,
    pub file: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// Reports OSC 133 and OSC 7 through byndery's integration scripts.
    pub integrated: bool,
    pub msys: Option<MsysMounts>,
    /// The WSL distribution, for wsl.exe profiles.
    pub wsl: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Detected {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub accent: String,
    pub shell_kind: String,
    pub spec: ShellSpec,
    pub pack_id: Option<String>,
}

fn tmp_dir() -> Option<String> {
    std::env::var("TEMP").ok().map(|t| normalize(&t))
}

fn exists(p: &Path) -> bool {
    p.exists()
}

/// Hides console windows of helper processes on Windows.
pub fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

/// Runs a probe subprocess with a bounded timeout so slow OS tools never stall detection.
/// Never blocks on `reader.join()` after timeout so a grandchild that inherited the stdout
/// pipe (e.g. `wsl.exe` / `WslService`) cannot hang startup indefinitely.
fn output_with_timeout(cmd: &mut Command, timeout: Duration) -> Option<Vec<u8>> {
    let mut child = quiet(cmd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let remaining = deadline
                    .saturating_duration_since(Instant::now())
                    .max(Duration::from_millis(150));
                return rx.recv_timeout(remaining).ok();
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// The first match of `exe` on PATH, scanned in-process without spawning a child shell.
pub fn on_path(exe: &str) -> Option<String> {
    let trimmed = exe.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path_var = std::env::var_os("PATH")?;
    #[cfg(windows)]
    let has_ext = Path::new(trimmed).extension().is_some();
    #[cfg(windows)]
    let exts: Vec<String> = if has_ext {
        vec![String::new()]
    } else {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
            .split(';')
            .map(|e| e.trim().to_string())
            .filter(|e| !e.is_empty())
            .collect()
    };

    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        #[cfg(windows)]
        {
            // Skip UNC / network share PATH entries during startup shell detection so a
            // disconnected SMB share never triggers a 21s Windows timeout per probe.
            let dir_s = dir.to_string_lossy();
            if dir_s.starts_with(r"\\") || dir_s.starts_with("//") {
                continue;
            }
            for ext in &exts {
                let candidate = if ext.is_empty() {
                    dir.join(trimmed)
                } else {
                    dir.join(format!("{trimmed}{ext}"))
                };
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
        #[cfg(not(windows))]
        {
            let candidate = dir.join(trimmed);
            if let Ok(meta) = std::fs::metadata(&candidate) {
                use std::os::unix::fs::PermissionsExt;
                if meta.is_file() && (meta.permissions().mode() & 0o111 != 0) {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
    }
    None
}

/// Git for Windows' bash.exe launcher.
pub fn find_git_bash() -> Option<PathBuf> {
    let env = |k: &str| std::env::var(k).ok().map(PathBuf::from);
    let home = dirs::home_dir().unwrap_or_default();
    let mut roots: Vec<PathBuf> = Vec::new();
    for k in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(p) = env(k) {
            roots.push(p.join("Git"));
        }
    }
    if let Some(p) = env("LOCALAPPDATA") {
        roots.push(p.join("Programs").join("Git"));
    }
    roots.push(home.join("scoop").join("apps").join("git").join("current"));
    roots.push(home.join("scoop").join("apps").join("git-with-openssh").join("current"));
    for r in roots {
        let bash = r.join("bin").join("bash.exe");
        if exists(&bash) {
            return Some(bash);
        }
    }
    let git = on_path("git")?;
    let bash = Path::new(&git).parent()?.parent()?.join("bin").join("bash.exe");
    exists(&bash).then_some(bash)
}

/// Finds an installed MSYS2 tree containing zsh.exe, tagging pack-provided installs
/// with `Some("msys2-zsh")`. Never synthesizes a phantom profile before installation.
pub fn find_msys2_with_pack(dirs: &Dirs) -> Option<(PathBuf, Option<String>)> {
    let pack = dirs.msys_pack_dir();
    if pack.join("pack.installed.json").is_file()
        && pack.join("usr").join("bin").join("zsh.exe").is_file()
    {
        return Some((pack, Some("msys2-zsh".into())));
    }
    let home = dirs::home_dir().unwrap_or_default();
    let system_candidates = [
        PathBuf::from("C:\\msys64"),
        home.join("scoop").join("apps").join("msys2").join("current"),
    ];
    for root in system_candidates {
        if root.join("usr").join("bin").join("zsh.exe").is_file() {
            return Some((root, None));
        }
    }
    None
}

/// An installed MSYS2 tree with zsh: optional pack first, then system installs.
#[allow(dead_code)]
pub fn find_msys2(dirs: &Dirs) -> Option<PathBuf> {
    find_msys2_with_pack(dirs).map(|(p, _)| p)
}

/// Resolves optional Powerlevel10k, gitstatusd, and zsh plugins directories from
/// the `zsh-powerlevel10k` pack (with development vendor fallback if present).
fn find_zsh_prompt_pack(dirs: &Dirs) -> (Option<PathBuf>, Option<PathBuf>, Option<PathBuf>) {
    let pack = dirs.pack_dir("zsh-powerlevel10k");
    let p10k = [
        pack.join("powerlevel10k"),
        pack.clone(),
        dirs.vendor.join("powerlevel10k"),
    ]
    .into_iter()
    .find(|d| d.join("powerlevel10k.zsh-theme").is_file());

    let gitstatus = [pack.join("gitstatus"), dirs.vendor.join("gitstatus")]
        .into_iter()
        .find(|d| d.is_dir());

    let plugins = [pack.join("zsh-plugins"), dirs.vendor.join("zsh-plugins")]
        .into_iter()
        .find(|d| d.is_dir());

    (p10k, gitstatus, plugins)
}

/// Resolves optional Starship binary from the `starship` pack or shared packs bin dir.
fn find_starship_bin(dirs: &Dirs) -> Option<PathBuf> {
    let bin = if cfg!(windows) { "starship.exe" } else { "starship" };
    let pack = dirs.pack_dir("starship");
    [pack.join(bin), pack.join("bin").join(bin), dirs.packs_bin_dir().join(bin)]
        .into_iter()
        .find(|p| p.is_file())
}

/// Resolves optional Clink launcher from the `clink` pack for Windows `cmd.exe`.
fn find_clink_pack(dirs: &Dirs) -> Option<(PathBuf, PathBuf)> {
    let pack = dirs.pack_dir("clink");
    if !pack.is_dir() {
        return None;
    }
    let names = if cfg!(target_arch = "aarch64") {
        ["clink.bat", "clink_arm64.exe", "clink_x64.exe", "clink.exe"]
    } else {
        ["clink.bat", "clink_x64.exe", "clink_arm64.exe", "clink.exe"]
    };
    let bin_dir = pack.join("bin");
    for base in [pack.as_path(), bin_dir.as_path()] {
        for name in names {
            let p = base.join(name);
            if p.is_file() {
                return Some((p, pack.clone()));
            }
        }
    }
    None
}

fn default_icon_for_kind(kind: &str) -> &'static str {
    match kind {
        "zsh" => "zsh",
        "bash" => "bash",
        "pwsh" => "pwsh",
        "powershell" => "powershell",
        "cmd" => "cmd",
        "wsl" => "wsl",
        "fish" => "fish",
        "nu" => "nu",
        _ => "terminal",
    }
}

fn default_accent_for_kind(kind: &str, id: &str) -> &'static str {
    if id == "git-bash" {
        return "#e06c4f";
    }
    match kind {
        "zsh" => "#2bb68b",
        "bash" => "#4da86b",
        "pwsh" => "#4e9af1",
        "powershell" => "#3b78d8",
        "cmd" => "#8b929e",
        "wsl" => "#e95420",
        "fish" => "#d9822b",
        "nu" => "#4e9a06",
        _ => "#2bb68b",
    }
}

/// Curated adaptive (Light + Dark) built-in color scheme ID for each shell family.
pub fn default_scheme_for_shell(kind: &str) -> &'static str {
    match kind.trim().to_ascii_lowercase().as_str() {
        "pwsh" | "powershell" => "shell-powershell",
        "cmd" => "shell-cmd",
        "bash" | "git-bash" | "sh" => "shell-gitbash",
        "wsl" => "shell-wsl",
        "zsh" | "fish" | "nu" => "shell-zsh",
        _ => "byndery",
    }
}

/// Default cursor style per shell family (matches `defaultCursorForShell` in `schemes.ts`).
pub fn default_cursor_for_shell(kind: &str) -> &'static str {
    match kind.trim().to_ascii_lowercase().as_str() {
        "cmd" => "underline",
        "wsl" | "bash" | "git-bash" | "sh" => "block",
        _ => "bar",
    }
}

/// Infers the shell family from a built-in detected profile ID for default-value pruning.
pub fn default_scheme_for_profile_id(id: &str) -> Option<&'static str> {
    let lower = id.trim().to_ascii_lowercase();
    if lower == "pwsh" || lower == "powershell" {
        Some("shell-powershell")
    } else if lower == "cmd" {
        Some("shell-cmd")
    } else if lower == "git-bash" || lower == "bash" || lower == "sh" {
        Some("shell-gitbash")
    } else if lower == "wsl" || lower.starts_with("wsl-") {
        Some("shell-wsl")
    } else if lower == "zsh" || lower == "fish" || lower == "nu" {
        Some("shell-zsh")
    } else {
        None
    }
}

/// Infers the default cursor style from a built-in detected profile ID for default-value pruning.
pub fn default_cursor_for_profile_id(id: &str) -> Option<&'static str> {
    let lower = id.trim().to_ascii_lowercase();
    if lower == "pwsh" || lower == "powershell" || lower == "zsh" || lower == "fish" || lower == "nu" {
        Some("bar")
    } else if lower == "cmd" {
        Some("underline")
    } else if lower == "git-bash" || lower == "bash" || lower == "sh" || lower == "wsl" || lower.starts_with("wsl-") {
        Some("block")
    } else {
        None
    }
}

pub fn infer_shell_kind(program: &str) -> &'static str {
    let base = program
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim_end_matches(".exe")
        .trim_end_matches(".EXE")
        .to_ascii_lowercase();
    match base.as_str() {
        "zsh" => "zsh",
        "bash" => "bash",
        "pwsh" => "pwsh",
        "powershell" => "powershell",
        "cmd" => "cmd",
        "wsl" | "wslhost" => "wsl",
        "fish" => "fish",
        "nu" => "nu",
        "sh" | "dash" | "ash" => "sh",
        _ => "custom",
    }
}

fn zsh_env(dirs: &Dirs) -> BTreeMap<String, String> {
    let zdot = normalize_path(&dirs.integration.join("zsh"));
    let mut env = BTreeMap::new();
    env.insert("ZDOTDIR".into(), zdot.clone());
    env.insert("BYNDERY_ZDOTDIR".into(), zdot);
    env.insert("BYNDERY_USER_ZDOTDIR".into(), std::env::var("ZDOTDIR").unwrap_or_default());
    env.insert("BYNDERY_MANAGED".into(), normalize_path(&dirs.managed_zsh()));

    let (p10k, gitstatus, plugins) = find_zsh_prompt_pack(dirs);
    if let Some(plugins_dir) = plugins {
        env.insert("BYNDERY_ZSH_PLUGINS".into(), normalize_path(&plugins_dir));
    }
    if let Some(p10k_dir) = p10k {
        env.insert("BYNDERY_P10K".into(), normalize_path(&p10k_dir));
        if let Some(gs_dir) = gitstatus {
            env.insert("GITSTATUS_CACHE_DIR".into(), normalize_path(&gs_dir));
        }
        env.insert("GITSTATUS_AUTO_INSTALL".into(), "0".into());
    }
    if let Some(starship) = find_starship_bin(dirs) {
        env.insert("BYNDERY_STARSHIP".into(), normalize_path(&starship));
    }
    env
}

/// zsh under MSYS treats C:/x as relative, so single-path values go in /c/x form.
/// Never rewrite `PATH` (Win32 PATH must remain semicolon-delimited for MSYS2_PATH_TYPE=inherit).
fn msys_env(env: BTreeMap<String, String>) -> BTreeMap<String, String> {
    env.into_iter()
        .map(|(k, v)| {
            if !k.eq_ignore_ascii_case("PATH") && is_windows_path(&v) {
                (k, to_msys(&v))
            } else {
                (k, v)
            }
        })
        .collect()
}

fn msys_zsh(dirs: &Dirs, msys: &Path) -> ShellSpec {
    let mut env = zsh_env(dirs);
    // UCRT64 is the environment MSYS2 recommends; inheriting the Windows PATH
    // keeps node, claude, codex and every other Windows tool on hand.
    env.insert("MSYSTEM".into(), "UCRT64".into());
    env.insert("MSYS2_PATH_TYPE".into(), "inherit".into());
    env.insert("CHERE_INVOKING".into(), "1".into());
    ShellSpec {
        name: "zsh".into(),
        file: msys.join("usr").join("bin").join("zsh.exe").to_string_lossy().into(),
        args: vec!["-l".into(), "-i".into()],
        env: msys_env(env),
        integrated: true,
        msys: Some(MsysMounts { root: normalize_path(msys), tmp: tmp_dir() }),
        wsl: None,
    }
}

fn bash_spec(dirs: &Dirs, file: &str, msys_root: Option<&Path>) -> ShellSpec {
    let script = dirs.integration.join("bash-integration.sh");
    let script = if msys_root.is_some() {
        normalize_path(&script)
    } else {
        script.to_string_lossy().into()
    };
    let mut env = BTreeMap::new();
    env.insert(
        "BYNDERY_MANAGED_SH".into(),
        if msys_root.is_some() {
            to_msys(&normalize_path(&dirs.managed_sh()))
        } else {
            normalize_path(&dirs.managed_sh())
        },
    );
    if let Some(starship) = find_starship_bin(dirs) {
        let s = normalize_path(&starship);
        env.insert(
            "BYNDERY_STARSHIP".into(),
            if msys_root.is_some() { to_msys(&s) } else { s },
        );
    }
    if msys_root.is_some() {
        env.insert("BYNDERY_SHELL_LOGIN".into(), "1".into());
        env.insert("MSYSTEM".into(), "MINGW64".into());
        env.insert("CHERE_INVOKING".into(), "1".into());
    } else if cfg!(target_os = "macos") {
        env.insert("BYNDERY_SHELL_LOGIN".into(), "1".into());
    }
    ShellSpec {
        name: "bash".into(),
        file: file.into(),
        // --init-file only applies to a non-login shell; the script replays the login files itself.
        args: vec!["--init-file".into(), script, "-i".into()],
        env,
        integrated: true,
        msys: msys_root.map(|r| MsysMounts { root: normalize_path(r), tmp: tmp_dir() }),
        wsl: None,
    }
}

/// PowerShell with byndery's prompt hooks (OSC 133, 633;E and OSC 7).
fn pwsh_spec(dirs: &Dirs, name: &str, file: &str) -> ShellSpec {
    let script = dirs.integration.join("pwsh-integration.ps1");
    let (args, integrated) = if exists(&script) {
        let quoted = script.to_string_lossy().replace('\'', "''");
        (
            vec![
                "-NoLogo".into(),
                "-NoExit".into(),
                "-ExecutionPolicy".into(),
                "Bypass".into(),
                "-Command".into(),
                format!(". '{quoted}'"),
            ],
            true,
        )
    } else {
        (vec!["-NoLogo".into()], false)
    };
    let mut env = BTreeMap::new();
    if let Some(starship) = find_starship_bin(dirs) {
        env.insert("BYNDERY_STARSHIP".into(), starship.to_string_lossy().into());
    }
    ShellSpec { name: name.into(), file: file.into(), args, env, integrated, msys: None, wsl: None }
}

/// Windows Command Prompt, automatically enhanced with the optional `clink` pack when installed.
fn cmd_spec(dirs: &Dirs, file: &str) -> ShellSpec {
    let mut env = BTreeMap::new();
    if let Some(starship) = find_starship_bin(dirs) {
        env.insert("BYNDERY_STARSHIP".into(), starship.to_string_lossy().into());
    }
    if let Some((clink_launcher, clink_pack)) = find_clink_pack(dirs) {
        let profile_dir = dirs.data.join("clink");
        let _ = std::fs::create_dir_all(&profile_dir);
        env.insert("CLINK_PROFILE".into(), profile_dir.to_string_lossy().into());
        let scripts_dir = clink_pack.join("scripts");
        let clink_path = if scripts_dir.is_dir() {
            format!("{};{}", clink_pack.display(), scripts_dir.display())
        } else {
            clink_pack.to_string_lossy().into()
        };
        env.insert("CLINK_PATH".into(), clink_path);
        let cmdline = format!("\"{}\" inject --quiet", clink_launcher.to_string_lossy());
        return ShellSpec {
            name: "cmd".into(),
            file: file.into(),
            args: vec!["/k".into(), cmdline],
            env,
            integrated: true,
            msys: None,
            wsl: None,
        };
    }
    ShellSpec {
        name: "cmd".into(),
        file: file.into(),
        args: vec![],
        env,
        integrated: false,
        msys: None,
        wsl: None,
    }
}

/// WSL distributions, from `wsl.exe -l -q` (which prints UTF-16) with a bounded timeout.
fn wsl_distros() -> Vec<String> {
    if on_path("wsl.exe").is_none() {
        return vec![];
    }
    let mut cmd = Command::new("wsl.exe");
    cmd.args(["-l", "-q"]);
    let Some(stdout) = output_with_timeout(&mut cmd, PROBE_TIMEOUT) else {
        return vec![];
    };
    parse_wsl_list(&stdout)
}

#[allow(clippy::manual_is_multiple_of)]
pub fn parse_wsl_list(bytes: &[u8]) -> Vec<String> {
    let text = if bytes.len() >= 2
        && bytes.len() % 2 == 0
        && bytes.iter().skip(1).step_by(2).all(|b| *b == 0)
    {
        let units: Vec<u16> = bytes.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    text.lines()
        .map(|l| l.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}' || c == '\0').to_string())
        .filter(|l| !l.is_empty() && !l.starts_with("docker-desktop"))
        .collect()
}

/// Cached detection state paired with a generation counter and in-flight flag
/// so concurrent boot callers (`warm_cache`, `settings_get`, `term_create`)
/// share one probe instead of spawning duplicate `wsl.exe` / PATH walks.
struct DetectCache {
    gen: u64,
    value: Option<Vec<Detected>>,
    probing: bool,
}

static DETECTED: OnceLock<(Mutex<DetectCache>, Condvar)> = OnceLock::new();

fn cache_cell() -> &'static (Mutex<DetectCache>, Condvar) {
    DETECTED.get_or_init(|| {
        (
            Mutex::new(DetectCache {
                gen: 0,
                value: None,
                probing: false,
            }),
            Condvar::new(),
        )
    })
}

/// Forgets the shells found so far, e.g. after installing or uninstalling a pack.
pub fn forget_detected() {
    let (lock, cv) = cache_cell();
    let mut guard = lock.lock().unwrap();
    guard.gen = guard.gen.wrapping_add(1);
    guard.value = None;
    cv.notify_all();
}

/// Returns cached detected shells without running any OS probes.
pub fn detect_cached() -> Option<Vec<Detected>> {
    cache_cell().0.lock().unwrap().value.clone()
}

/// Pre-warms shell detection on a detached background thread so initial window creation never blocks.
pub fn warm_cache(dirs: Dirs) {
    if detect_cached().is_some() {
        return;
    }
    std::thread::spawn(move || {
        let _ = detect(&dirs);
    });
}

/// Shells on this computer, best first. Coalesces concurrent probes and never
/// holds the global cache lock during subprocess probes.
pub fn detect(dirs: &Dirs) -> Vec<Detected> {
    let (lock, cv) = cache_cell();
    let gen = {
        let mut guard = lock.lock().unwrap();
        loop {
            if let Some(d) = guard.value.as_ref() {
                return d.clone();
            }
            if guard.probing {
                guard = cv.wait(guard).unwrap();
                continue;
            }
            guard.probing = true;
            break guard.gen;
        }
    };

    struct ProbeGuard;
    impl Drop for ProbeGuard {
        fn drop(&mut self) {
            let (lock, cv) = cache_cell();
            let mut guard = lock.lock().unwrap();
            if guard.probing {
                guard.probing = false;
                cv.notify_all();
            }
        }
    }
    let _probe_guard = ProbeGuard;

    let out = probe_shells(dirs);

    let mut guard = lock.lock().unwrap();
    if guard.gen == gen {
        guard.value = Some(out.clone());
    }
    guard.probing = false;
    cv.notify_all();
    out
}

fn probe_shells(dirs: &Dirs) -> Vec<Detected> {
    let mut out: Vec<Detected> = Vec::new();
    if cfg!(windows) {
        if let Some(pwsh) = on_path("pwsh.exe") {
            out.push(Detected {
                id: "pwsh".into(),
                name: "PowerShell 7".into(),
                icon: default_icon_for_kind("pwsh").into(),
                accent: default_accent_for_kind("pwsh", "pwsh").into(),
                shell_kind: "pwsh".into(),
                spec: pwsh_spec(dirs, "pwsh", &pwsh),
                pack_id: None,
            });
        }
        // Only surface MSYS2 zsh when actually installed (pack or system install).
        if let Some((msys_root, pack_id)) = find_msys2_with_pack(dirs) {
            out.push(Detected {
                id: "zsh".into(),
                name: if pack_id.is_some() { "zsh (MSYS2 Pack)".into() } else { "zsh".into() },
                icon: default_icon_for_kind("zsh").into(),
                accent: default_accent_for_kind("zsh", "zsh").into(),
                shell_kind: "zsh".into(),
                spec: msys_zsh(dirs, &msys_root),
                pack_id,
            });
        }
        if let Some(bash) = find_git_bash() {
            let root = bash.parent().and_then(|p| p.parent()).map(|p| p.to_path_buf());
            out.push(Detected {
                id: "git-bash".into(),
                name: "Git Bash".into(),
                icon: default_icon_for_kind("bash").into(),
                accent: default_accent_for_kind("bash", "git-bash").into(),
                shell_kind: "bash".into(),
                spec: bash_spec(dirs, &bash.to_string_lossy(), root.as_deref()),
                pack_id: None,
            });
        }
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let ps = Path::new(&root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        out.push(Detected {
            id: "powershell".into(),
            name: "Windows PowerShell 5.1".into(),
            icon: default_icon_for_kind("powershell").into(),
            accent: default_accent_for_kind("powershell", "powershell").into(),
            shell_kind: "powershell".into(),
            spec: pwsh_spec(dirs, "powershell", &ps.to_string_lossy()),
            pack_id: None,
        });
        for distro in wsl_distros() {
            out.push(Detected {
                id: format!(
                    "wsl-{}",
                    distro
                        .to_lowercase()
                        .replace(|c: char| !c.is_ascii_alphanumeric(), "-")
                ),
                name: format!("{distro} (WSL)"),
                icon: default_icon_for_kind("wsl").into(),
                accent: default_accent_for_kind("wsl", "wsl").into(),
                shell_kind: "wsl".into(),
                // wsl.exe starts in the Windows folder it is given, as /mnt/c/...
                spec: ShellSpec {
                    name: "wsl".into(),
                    file: "wsl.exe".into(),
                    args: vec!["-d".into(), distro.clone()],
                    env: BTreeMap::new(),
                    integrated: false,
                    msys: None,
                    wsl: Some(distro),
                },
                pack_id: None,
            });
        }
        if let Some(nu) = on_path("nu.exe") {
            out.push(Detected {
                id: "nu".into(),
                name: "Nushell".into(),
                icon: default_icon_for_kind("nu").into(),
                accent: default_accent_for_kind("nu", "nu").into(),
                shell_kind: "nu".into(),
                spec: ShellSpec {
                    name: "nu".into(),
                    file: nu,
                    args: vec![],
                    env: BTreeMap::new(),
                    integrated: false,
                    msys: None,
                    wsl: None,
                },
                pack_id: None,
            });
        }
        let cmd = Path::new(&root).join("System32").join("cmd.exe");
        let has_clink = find_clink_pack(dirs).is_some();
        out.push(Detected {
            id: "cmd".into(),
            name: "Command Prompt".into(),
            icon: default_icon_for_kind("cmd").into(),
            accent: default_accent_for_kind("cmd", "cmd").into(),
            shell_kind: "cmd".into(),
            spec: cmd_spec(dirs, &cmd.to_string_lossy()),
            pack_id: has_clink.then(|| "clink".into()),
        });
    } else {
        let login = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut seen: Vec<String> = Vec::new();
        let mut candidates: Vec<String> = vec![
            login,
            "/bin/zsh".into(),
            "/usr/bin/zsh".into(),
            "/opt/homebrew/bin/zsh".into(),
            "/bin/bash".into(),
            "/usr/bin/bash".into(),
            "/opt/homebrew/bin/fish".into(),
            "/usr/bin/fish".into(),
            "/opt/homebrew/bin/nu".into(),
            "/usr/bin/nu".into(),
            "/usr/local/bin/nu".into(),
            "/usr/bin/pwsh".into(),
            "/opt/homebrew/bin/pwsh".into(),
        ];
        if let Some(pwsh) = on_path("pwsh") {
            candidates.push(pwsh);
        }
        for file in candidates {
            if !exists(Path::new(&file)) {
                continue;
            }
            let base = file.rsplit('/').next().unwrap_or("sh").to_string();
            if seen.contains(&base) {
                continue;
            }
            seen.push(base.clone());
            let kind = infer_shell_kind(&file);
            let spec = match base.as_str() {
                "zsh" => ShellSpec {
                    name: "zsh".into(),
                    file: file.clone(),
                    args: if cfg!(target_os = "macos") {
                        vec!["-l".into(), "-i".into()]
                    } else {
                        vec!["-i".into()]
                    },
                    env: zsh_env(dirs),
                    integrated: true,
                    msys: None,
                    wsl: None,
                },
                "bash" => bash_spec(dirs, &file, None),
                "pwsh" => pwsh_spec(dirs, "pwsh", &file),
                _ => ShellSpec {
                    name: base.clone(),
                    file: file.clone(),
                    args: vec!["-l".into()],
                    env: BTreeMap::new(),
                    integrated: false,
                    msys: None,
                    wsl: None,
                },
            };
            let display_name = match base.as_str() {
                "pwsh" => "PowerShell 7".into(),
                "nu" => "Nushell".into(),
                _ => base.clone(),
            };
            out.push(Detected {
                id: base.clone(),
                name: display_name,
                icon: default_icon_for_kind(kind).into(),
                accent: default_accent_for_kind(kind, &base).into(),
                shell_kind: kind.into(),
                spec,
                pack_id: None,
            });
        }
    }
    out
}

/// Detected shells and user-defined profiles, merged in strict priority order:
/// `defaults.profileDefaults` < per-shell default style (`colorScheme`, `cursorStyle`)
/// < `user["profileDefaults"]` < `base_meta` (identity) < `user["profiles"][id]`.
#[allow(dead_code)]
pub fn resolve_profiles(dirs: &Dirs, s: &Value) -> Vec<Value> {
    resolve_profiles_from(&detect(dirs), s, None)
}

/// Same as `resolve_profiles`, taking the explicit user override layer so
/// `user["profileDefaults"]` overrides per-shell defaults with zero ambiguity.
pub fn resolve_profiles_with_user(dirs: &Dirs, s: &Value, user: &Value) -> Vec<Value> {
    resolve_profiles_from(&detect(dirs), s, Some(user))
}

fn infer_user_profile_defaults(effective_pd: &Value) -> Value {
    let base_pd = crate::settings::defaults()["profileDefaults"].clone();
    let (Some(eff), Some(base)) = (effective_pd.as_object(), base_pd.as_object()) else {
        return json!({});
    };
    let mut diff = Map::new();
    for (k, v) in eff {
        match base.get(k) {
            Some(bv) if crate::settings::json_eq(v, bv) => {}
            _ => {
                diff.insert(k.clone(), v.clone());
            }
        }
    }
    Value::Object(diff)
}

fn resolve_profiles_from(detected: &[Detected], s: &Value, user: Option<&Value>) -> Vec<Value> {
    let entries = s["profiles"].as_object().cloned().unwrap_or_default();
    let base_defaults_pd = crate::settings::defaults()["profileDefaults"].clone();
    let user_pd = match user {
        Some(u) if u["profileDefaults"].is_object() => u["profileDefaults"].clone(),
        Some(_) => json!({}),
        None => infer_user_profile_defaults(&s["profileDefaults"]),
    };

    let make = |id: &str,
                name: &str,
                icon: &str,
                accent: &str,
                shell_kind: &str,
                is_detected: bool,
                pack_id: Option<&str>,
                fallback_program: &str|
     -> Value {
        let mut shell_style = Map::new();
        shell_style.insert("colorScheme".into(), json!(default_scheme_for_shell(shell_kind)));
        shell_style.insert("cursorStyle".into(), json!(default_cursor_for_shell(shell_kind)));

        let mut base_meta = Map::new();
        base_meta.insert("name".into(), json!(name));
        base_meta.insert("icon".into(), json!(icon));
        base_meta.insert("accent".into(), json!(accent));
        base_meta.insert("shellKind".into(), json!(shell_kind));
        base_meta.insert("command".into(), json!(""));
        base_meta.insert("program".into(), json!(""));
        base_meta.insert("args".into(), json!([]));
        base_meta.insert("startIn".into(), json!(""));
        base_meta.insert("env".into(), json!({}));
        base_meta.insert("hidden".into(), json!(false));
        base_meta.insert("detected".into(), json!(is_detected));
        if let Some(pid) = pack_id {
            base_meta.insert("packId".into(), json!(pid));
        }

        // Strict merge precedence:
        // defaults.profileDefaults < per-shell style < user["profileDefaults"] < base_meta < user["profiles"][id]
        let mut merged = crate::settings::merge(&base_defaults_pd, &Value::Object(shell_style));
        merged = crate::settings::merge(&merged, &user_pd);
        merged = crate::settings::merge(&merged, &Value::Object(base_meta));
        if let Some(user_entry) = entries.get(id) {
            if user_entry.is_object() {
                merged = crate::settings::merge(&merged, user_entry);
            }
        }

        if let Some(obj) = merged.as_object_mut() {
            obj.insert("id".into(), json!(id));
            let command = obj
                .get("command")
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .to_string();
            let program = if command.is_empty() {
                fallback_program.to_string()
            } else {
                command.clone()
            };
            obj.insert("program".into(), json!(program));

            // Keep shellKind accurate if this is a custom profile or command changed.
            if !is_detected || !command.is_empty() {
                let inferred = infer_shell_kind(&program);
                obj.insert("shellKind".into(), json!(inferred));
                let user_set_icon = entries
                    .get(id)
                    .and_then(|e| e.get("icon"))
                    .and_then(|v| v.as_str())
                    .map(|v| !v.is_empty())
                    .unwrap_or(false);
                if !user_set_icon {
                    obj.insert("icon".into(), json!(default_icon_for_kind(inferred)));
                }
                let user_set_accent = entries
                    .get(id)
                    .and_then(|e| e.get("accent"))
                    .and_then(|v| v.as_str())
                    .map(|v| !v.is_empty())
                    .unwrap_or(false);
                if !user_set_accent {
                    obj.insert("accent".into(), json!(default_accent_for_kind(inferred, id)));
                }
                let user_set_scheme = entries
                    .get(id)
                    .and_then(|e| e.get("colorScheme"))
                    .and_then(|v| v.as_str())
                    .map(|v| !v.is_empty())
                    .unwrap_or(false)
                    || user_pd
                        .get("colorScheme")
                        .and_then(|v| v.as_str())
                        .map(|v| !v.is_empty())
                        .unwrap_or(false);
                if !user_set_scheme {
                    obj.insert("colorScheme".into(), json!(default_scheme_for_shell(inferred)));
                }
                let user_set_cursor = entries
                    .get(id)
                    .and_then(|e| e.get("cursorStyle"))
                    .and_then(|v| v.as_str())
                    .map(|v| !v.is_empty())
                    .unwrap_or(false)
                    || user_pd
                        .get("cursorStyle")
                        .and_then(|v| v.as_str())
                        .map(|v| !v.is_empty())
                        .unwrap_or(false);
                if !user_set_cursor {
                    obj.insert("cursorStyle".into(), json!(default_cursor_for_shell(inferred)));
                }
            }
            // Never expose legacy shell-blending field.
            obj.remove("routes");
        }
        merged
    };

    let mut list: Vec<Value> = Vec::new();
    for d in detected {
        list.push(make(
            &d.id,
            &d.name,
            &d.icon,
            &d.accent,
            &d.shell_kind,
            true,
            d.pack_id.as_deref(),
            &d.spec.file,
        ));
    }
    for (id, e) in &entries {
        if !list.iter().any(|p| p["id"] == json!(id)) {
            let name = e
                .get("name")
                .and_then(|n| n.as_str())
                .filter(|n| !n.is_empty())
                .unwrap_or(id)
                .to_string();
            let cmd = e.get("command").and_then(|c| c.as_str()).unwrap_or("");
            let kind = infer_shell_kind(cmd);
            list.push(make(
                id,
                &name,
                default_icon_for_kind(kind),
                default_accent_for_kind(kind, id),
                kind,
                false,
                None,
                "",
            ));
        }
    }
    list
}

fn prepend_path(existing: &str, dir: &Path) -> String {
    let sep = if cfg!(windows) { ';' } else { ':' };
    let dir_str = dir.to_string_lossy().to_string();
    let already = existing.split(sep).any(|seg| {
        if cfg!(windows) {
            seg.trim().eq_ignore_ascii_case(&dir_str)
        } else {
            seg.trim() == dir_str
        }
    });
    if already {
        existing.to_string()
    } else if existing.is_empty() {
        dir_str
    } else {
        format!("{dir_str}{sep}{existing}")
    }
}

fn append_path(existing: &str, dir: &str) -> String {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return existing.to_string();
    }
    let sep = if cfg!(windows) { ';' } else { ':' };
    let already = existing.split(sep).any(|seg| {
        if cfg!(windows) {
            seg.trim().eq_ignore_ascii_case(trimmed)
        } else {
            seg.trim() == trimmed
        }
    });
    if already {
        existing.to_string()
    } else if existing.is_empty() {
        trimmed.to_string()
    } else {
        format!("{existing}{sep}{trimmed}")
    }
}

fn valid_env_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// How to start a profile. A detected profile keeps byndery's integration unless its command changed.
pub fn spec_for(dirs: &Dirs, settings: &Value, p: &Value) -> ShellSpec {
    let id = p["id"].as_str().unwrap_or("");
    let command = p["command"].as_str().unwrap_or("");
    let args: Vec<String> = p["args"]
        .as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let found = detect(dirs).into_iter().find(|d| d.id == id);
    let mut spec = match (&found, command.is_empty()) {
        (Some(f), true) => {
            let mut s = f.spec.clone();
            if !args.is_empty() {
                s.args = args.clone();
                s.integrated = false;
            }
            s
        }
        _ => {
            let file = if !command.is_empty() {
                command.to_string()
            } else if let Some(f) = &found {
                f.spec.file.clone()
            } else if cfg!(windows) {
                "cmd.exe".into()
            } else {
                "/bin/sh".into()
            };
            let base = file
                .replace('\\', "/")
                .rsplit('/')
                .next()
                .unwrap_or("")
                .trim_end_matches(".exe")
                .trim_end_matches(".EXE")
                .to_lowercase();
            let mut s = if base == "zsh" && !cfg!(windows) {
                ShellSpec {
                    name: "zsh".into(),
                    file: file.clone(),
                    args: vec!["-i".into()],
                    env: zsh_env(dirs),
                    integrated: true,
                    msys: None,
                    wsl: None,
                }
            } else if base == "bash" && !cfg!(windows) {
                bash_spec(dirs, &file, None)
            } else if base == "pwsh" || base == "powershell" {
                pwsh_spec(dirs, &base, &file)
            } else if base == "cmd" && cfg!(windows) {
                cmd_spec(dirs, &file)
            } else {
                ShellSpec {
                    name: base,
                    file,
                    args: vec![],
                    env: BTreeMap::new(),
                    integrated: false,
                    msys: None,
                    wsl: None,
                }
            };
            if !args.is_empty() {
                s.args = args.clone();
                s.integrated = false;
            }
            s
        }
    };

    // Prompt style env injection (auto | none | starship | rainbow | lean; legacy "own" -> "none").
    if let Some(raw_style) = p["promptStyle"].as_str() {
        let style = if raw_style == "own" { "none" } else { raw_style };
        spec.env.insert("BYNDERY_PROMPT_STYLE".into(), style.into());
    }
    if let Some(starship) = find_starship_bin(dirs) {
        let path_str = if spec.msys.is_some() {
            to_msys(&normalize_path(&starship))
        } else if cfg!(windows) {
            starship.to_string_lossy().into()
        } else {
            normalize_path(&starship)
        };
        spec.env.entry("BYNDERY_STARSHIP".into()).or_insert(path_str);
    }

    // Add shared packs bin directory to terminal PATH when enabled and present.
    let add_bins = settings["packs"]["addBinsToPath"].as_bool().unwrap_or(true);
    let bins_dir = dirs.packs_bin_dir();
    if add_bins && bins_dir.is_dir() {
        let current_path = spec
            .env
            .get("PATH")
            .cloned()
            .or_else(|| std::env::var("PATH").ok())
            .unwrap_or_default();
        spec.env.insert("PATH".into(), prepend_path(&current_path, &bins_dir));
    }

    // Shared `shell.env` and `shell.path` from Settings apply across all profiles
    // (PowerShell, Command Prompt, Git Bash, Zsh, etc.) before per-profile overrides.
    if let Some(shared_env) = settings["shell"]["env"].as_object() {
        for (k, v) in shared_env {
            if let (true, Some(v)) = (valid_env_name(k), v.as_str()) {
                let val = if spec.msys.is_some()
                    && !k.eq_ignore_ascii_case("PATH")
                    && is_windows_path(v)
                {
                    to_msys(v)
                } else {
                    v.to_string()
                };
                spec.env.insert(k.clone(), val);
            }
        }
    }
    if let Some(shared_paths) = settings["shell"]["path"].as_array() {
        let entries: Vec<String> = shared_paths
            .iter()
            .filter_map(|p| p.as_str())
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(|p| {
                if cfg!(windows) {
                    crate::paths::native(p).to_string_lossy().into_owned()
                } else {
                    p.to_string()
                }
            })
            .collect();
        if !entries.is_empty() {
            let mut current_path = spec
                .env
                .get("PATH")
                .cloned()
                .or_else(|| std::env::var("PATH").ok())
                .unwrap_or_default();
            for entry in entries {
                current_path = append_path(&current_path, &entry);
            }
            spec.env.insert("PATH".into(), current_path);
        }
    }

    // Per-profile environment overrides (highest precedence).
    if let Some(env) = p["env"].as_object() {
        for (k, v) in env {
            if let Some(v) = v.as_str() {
                let v = if spec.msys.is_some()
                    && !k.eq_ignore_ascii_case("PATH")
                    && is_windows_path(v)
                {
                    to_msys(v)
                } else {
                    v.to_string()
                };
                spec.env.insert(k.clone(), v);
            }
        }
    }
    spec
}

/// Classifies a Windows Default Terminal handoff (`program`, `title`) into the exact
/// matching profile ID so `lib.rs` can enforce strict one-shell-per-window routing.
///
/// Returns `None` for non-shell console programs (e.g. `python.exe`, installers) so
/// they open in a dedicated lightweight Terminal window without hijacking a workspace.
pub fn classify_handoff_profile(program: &str, title: &str, profiles: &[Value]) -> Option<String> {
    let norm_prog = program
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let stem = norm_prog.strip_suffix(".exe").unwrap_or(&norm_prog);
    let title_lower = title.trim().to_ascii_lowercase();

    let find_by_id = |id: &str| -> Option<String> {
        profiles
            .iter()
            .find(|p| p["id"].as_str().map(|s| s.eq_ignore_ascii_case(id)).unwrap_or(false))
            .and_then(|p| p["id"].as_str().map(String::from))
    };
    let find_by_kind = |kind: &str| -> Option<String> {
        profiles
            .iter()
            .find(|p| p["shellKind"].as_str().map(|s| s.eq_ignore_ascii_case(kind)).unwrap_or(false))
            .and_then(|p| p["id"].as_str().map(String::from))
    };

    let match_wsl = || -> Option<String> {
        // Try matching a specific distro name mentioned in the console title first.
        if !title_lower.is_empty() {
            for p in profiles {
                let is_wsl = p["shellKind"].as_str() == Some("wsl")
                    || p["id"].as_str().map(|s| s.starts_with("wsl-")).unwrap_or(false);
                if !is_wsl {
                    continue;
                }
                let id = p["id"].as_str().unwrap_or("");
                let name = p["name"].as_str().unwrap_or("");
                let distro = name
                    .strip_suffix(" (WSL)")
                    .unwrap_or(name)
                    .trim()
                    .to_ascii_lowercase();
                if !distro.is_empty() && title_lower.contains(&distro) {
                    return Some(id.to_string());
                }
            }
        }
        find_by_kind("wsl").or_else(|| {
            profiles
                .iter()
                .find(|p| p["id"].as_str().map(|s| s.starts_with("wsl-")).unwrap_or(false))
                .and_then(|p| p["id"].as_str().map(String::from))
        })
    };

    match stem {
        "cmd" => find_by_id("cmd").or_else(|| find_by_kind("cmd")),
        "pwsh" => find_by_id("pwsh").or_else(|| find_by_kind("pwsh")),
        "powershell" => find_by_id("powershell").or_else(|| find_by_kind("powershell")),
        "wsl" | "wslhost" => match_wsl(),
        "zsh" => find_by_id("zsh").or_else(|| find_by_kind("zsh")),
        "bash" => find_by_id("git-bash")
            .or_else(|| find_by_id("bash"))
            .or_else(|| find_by_kind("bash")),
        "nu" => find_by_id("nu").or_else(|| find_by_kind("nu")),
        "fish" => find_by_id("fish").or_else(|| find_by_kind("fish")),
        "" => {
            // Fallback when program name could not be queried: match clear shell titles only.
            let title_base = title_lower
                .replace('\\', "/")
                .rsplit('/')
                .next()
                .unwrap_or("")
                .to_string();
            if title_base == "cmd.exe" || title_lower.contains("command prompt") {
                find_by_id("cmd").or_else(|| find_by_kind("cmd"))
            } else if title_base == "pwsh.exe" || title_lower.starts_with("powershell 7") {
                find_by_id("pwsh").or_else(|| find_by_kind("pwsh"))
            } else if title_base == "powershell.exe" || title_lower.contains("windows powershell") {
                find_by_id("powershell").or_else(|| find_by_kind("powershell"))
            } else if title_base == "wsl.exe" {
                match_wsl()
            } else if title_lower.contains("git bash") || title_lower.starts_with("mingw64:") {
                find_by_id("git-bash").or_else(|| find_by_kind("bash"))
            } else {
                None
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dirs(root: &Path) -> Dirs {
        Dirs {
            data: root.join("data"),
            local: root.join("local"),
            integration: root.join("shell"),
            vendor: root.join("vendor"),
            helpers: root.join("helpers"),
        }
    }

    #[test]
    fn wsl_list() {
        let utf16: Vec<u8> = "Ubuntu\r\nDebian\r\ndocker-desktop\r\n"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        assert_eq!(parse_wsl_list(&utf16), vec!["Ubuntu", "Debian"]);
        assert!(parse_wsl_list(b"").is_empty());
    }

    #[test]
    fn resolve_profiles_deep_merges_nested_overrides() {
        let detected = vec![Detected {
            id: "pwsh".into(),
            name: "PowerShell".into(),
            icon: "pwsh".into(),
            accent: "#4e9af1".into(),
            shell_kind: "pwsh".into(),
            spec: ShellSpec {
                name: "pwsh".into(),
                file: "/usr/bin/pwsh".into(),
                args: vec!["-NoLogo".into()],
                env: BTreeMap::new(),
                integrated: true,
                msys: None,
                wsl: None,
            },
            pack_id: None,
        }];
        let mut settings = crate::settings::defaults();
        settings["profiles"] = json!({
            "pwsh": {
                "background": { "image": "/img/space.png", "opacity": 0.45 },
                "customColors": { "background": "#0f111a" },
                "env": { "FOO": "bar" }
            },
            "custom-fish": {
                "name": "My Fish",
                "command": "/usr/bin/fish"
            }
        });
        let profiles = resolve_profiles_from(&detected, &settings, None);
        assert_eq!(profiles.len(), 2);

        let pwsh = &profiles[0];
        assert_eq!(pwsh["id"], json!("pwsh"));
        assert_eq!(pwsh["icon"], json!("pwsh"));
        assert_eq!(pwsh["accent"], json!("#4e9af1"));
        assert_eq!(pwsh["shellKind"], json!("pwsh"));
        assert_eq!(pwsh["colorScheme"], json!("shell-powershell"));
        assert_eq!(pwsh["cursorStyle"], json!("bar"));
        assert_eq!(pwsh["detected"], json!(true));
        assert!(pwsh.get("routes").is_none());
        assert!(pwsh.get("packId").is_none());
        // Deep merge keeps default stretch/align/blur!
        assert_eq!(pwsh["background"]["image"], json!("/img/space.png"));
        assert_eq!(pwsh["background"]["opacity"], json!(0.45));
        assert_eq!(pwsh["background"]["stretch"], json!("cover"));
        assert_eq!(pwsh["background"]["align"], json!("center"));
        assert_eq!(pwsh["background"]["blur"], json!(0));
        assert_eq!(pwsh["customColors"]["background"], json!("#0f111a"));
        assert_eq!(pwsh["env"]["FOO"], json!("bar"));

        let fish = &profiles[1];
        assert_eq!(fish["id"], json!("custom-fish"));
        assert_eq!(fish["shellKind"], json!("fish"));
        assert_eq!(fish["colorScheme"], json!("shell-zsh"));
        assert_eq!(fish["icon"], json!("fish"));
        assert_eq!(fish["program"], json!("/usr/bin/fish"));
        assert_eq!(fish["detected"], json!(false));

        // Explicit user profileDefaults.colorScheme overrides per-shell defaults,
        // while per-profile colorScheme still wins over profileDefaults.
        let user = json!({
            "profileDefaults": { "colorScheme": "tokyo-night" },
            "profiles": {
                "pwsh": { "colorScheme": "dracula" }
            }
        });
        let eff = crate::settings::merge(&crate::settings::defaults(), &user);
        let with_user = resolve_profiles_from(&detected, &eff, Some(&user));
        assert_eq!(with_user[0]["colorScheme"], json!("dracula"));
        let detected_cmd = vec![Detected {
            id: "cmd".into(),
            name: "Command Prompt".into(),
            icon: "cmd".into(),
            accent: "#8b929e".into(),
            shell_kind: "cmd".into(),
            spec: ShellSpec {
                name: "cmd".into(),
                file: "cmd.exe".into(),
                args: vec![],
                env: BTreeMap::new(),
                integrated: false,
                msys: None,
                wsl: None,
            },
            pack_id: None,
        }];
        let cmd_default = resolve_profiles_from(&detected_cmd, &crate::settings::defaults(), Some(&json!({})));
        assert_eq!(cmd_default[0]["colorScheme"], json!("shell-cmd"));
        assert_eq!(cmd_default[0]["cursorStyle"], json!("underline"));
        let cmd_overridden = resolve_profiles_from(&detected_cmd, &eff, Some(&user));
        assert_eq!(cmd_overridden[0]["colorScheme"], json!("tokyo-night"));
    }

    #[test]
    fn handoff_classification_maps_shells_and_rejects_non_shells() {
        let profiles = vec![
            json!({ "id": "pwsh", "name": "PowerShell", "shellKind": "pwsh" }),
            json!({ "id": "powershell", "name": "Windows PowerShell", "shellKind": "powershell" }),
            json!({ "id": "cmd", "name": "Command Prompt", "shellKind": "cmd" }),
            json!({ "id": "wsl-ubuntu", "name": "Ubuntu (WSL)", "shellKind": "wsl" }),
            json!({ "id": "wsl-debian", "name": "Debian (WSL)", "shellKind": "wsl" }),
            json!({ "id": "git-bash", "name": "Git Bash", "shellKind": "bash" }),
            json!({ "id": "zsh", "name": "zsh (MSYS2 Pack)", "shellKind": "zsh" }),
        ];
        assert_eq!(classify_handoff_profile("cmd.exe", "C:\\Windows\\System32\\cmd.exe", &profiles), Some("cmd".into()));
        assert_eq!(classify_handoff_profile("CMD.EXE", "", &profiles), Some("cmd".into()));
        assert_eq!(classify_handoff_profile("pwsh.exe", "PowerShell 7", &profiles), Some("pwsh".into()));
        assert_eq!(classify_handoff_profile("powershell.exe", "Windows PowerShell", &profiles), Some("powershell".into()));
        assert_eq!(classify_handoff_profile("wsl.exe", "Debian", &profiles), Some("wsl-debian".into()));
        assert_eq!(classify_handoff_profile("wsl.exe", "", &profiles), Some("wsl-ubuntu".into()));
        assert_eq!(classify_handoff_profile("bash.exe", "", &profiles), Some("git-bash".into()));
        assert_eq!(classify_handoff_profile("zsh.exe", "", &profiles), Some("zsh".into()));
        // Arbitrary non-shell programs must NOT match a shell profile.
        assert_eq!(classify_handoff_profile("python.exe", "script.py", &profiles), None);
        assert_eq!(classify_handoff_profile("node.exe", "server.js", &profiles), None);
    }

    #[test]
    fn optional_pack_detection_and_path_injection() {
        let tmp = std::env::temp_dir().join(format!("byndery-shell-{}", uuid::Uuid::new_v4()));
        let dirs = test_dirs(&tmp);

        // Without pack.installed.json, MSYS2 pack is NOT detected.
        std::fs::create_dir_all(dirs.msys_pack_dir().join("usr/bin")).unwrap();
        std::fs::write(dirs.msys_pack_dir().join("usr/bin/zsh.exe"), b"").unwrap();
        assert!(find_msys2_with_pack(&dirs).and_then(|(_, pid)| pid).is_none());

        // Once pack.installed.json exists, MSYS2 pack IS detected with packId = "msys2-zsh".
        std::fs::write(dirs.msys_pack_dir().join("pack.installed.json"), "{}").unwrap();
        let (root, pack_id) = find_msys2_with_pack(&dirs).unwrap();
        assert_eq!(root, dirs.msys_pack_dir());
        assert_eq!(pack_id.as_deref(), Some("msys2-zsh"));

        // Optional zsh-powerlevel10k and starship packs inject env vars cleanly.
        let p10k = dirs.pack_dir("zsh-powerlevel10k");
        std::fs::create_dir_all(p10k.join("powerlevel10k")).unwrap();
        std::fs::create_dir_all(p10k.join("gitstatus")).unwrap();
        std::fs::create_dir_all(p10k.join("zsh-plugins")).unwrap();
        std::fs::write(p10k.join("powerlevel10k/powerlevel10k.zsh-theme"), "").unwrap();

        let starship_bin = dirs.pack_dir("starship").join(if cfg!(windows) { "starship.exe" } else { "starship" });
        std::fs::create_dir_all(starship_bin.parent().unwrap()).unwrap();
        std::fs::write(&starship_bin, "").unwrap();

        let env = zsh_env(&dirs);
        assert!(env.contains_key("BYNDERY_P10K"));
        assert!(env.contains_key("BYNDERY_ZSH_PLUGINS"));
        assert!(env.contains_key("GITSTATUS_CACHE_DIR"));
        assert!(env.contains_key("BYNDERY_STARSHIP"));
        assert!(!env.contains_key("BYNDERY_ROUTING_FILE"));
        assert!(!env.contains_key("BYNDERY_TMP"));

        // Clink pack detection wires /k inject + CLINK_PROFILE for cmd.exe.
        let clink_pack = dirs.pack_dir("clink");
        std::fs::create_dir_all(&clink_pack).unwrap();
        std::fs::write(clink_pack.join("clink.bat"), "@echo off").unwrap();
        let cmd = cmd_spec(&dirs, "C:\\Windows\\System32\\cmd.exe");
        assert!(cmd.integrated);
        assert_eq!(cmd.args.len(), 2);
        assert_eq!(cmd.args[0], "/k");
        assert!(cmd.args[1].contains("inject --quiet"));
        assert!(cmd.env.contains_key("CLINK_PROFILE"));

        // packs/bin prepended to PATH when addBinsToPath is true, and shared shell.env / shell.path propagate.
        std::fs::create_dir_all(dirs.packs_bin_dir()).unwrap();
        let mut settings = crate::settings::defaults();
        settings["shell"]["env"] = json!({ "SHARED_VAR": "from-shell", "OVERRIDE_ME": "shared" });
        settings["shell"]["path"] = json!(["/opt/shared-tools/bin"]);
        let profile = json!({
            "id": "custom-sh",
            "command": "/bin/sh",
            "promptStyle": "starship",
            "env": { "OVERRIDE_ME": "profile" }
        });
        let spec = spec_for(&dirs, &settings, &profile);
        assert_eq!(spec.env.get("BYNDERY_PROMPT_STYLE").map(|s| s.as_str()), Some("starship"));
        assert_eq!(spec.env.get("SHARED_VAR").map(|s| s.as_str()), Some("from-shell"));
        assert_eq!(spec.env.get("OVERRIDE_ME").map(|s| s.as_str()), Some("profile"));
        let path_val = spec.env.get("PATH").unwrap();
        assert!(path_val.contains("packs"));
        assert!(path_val.contains("shared-tools"));

        // Custom user args replacing detected integration args must clear `integrated = false`.
        std::fs::create_dir_all(&dirs.integration).unwrap();
        std::fs::write(dirs.integration.join("pwsh-integration.ps1"), "# hook").unwrap();
        let default_pwsh = spec_for(
            &dirs,
            &settings,
            &json!({ "id": "custom-pwsh", "command": "pwsh.exe" }),
        );
        assert!(default_pwsh.integrated);
        let custom_args_pwsh = spec_for(
            &dirs,
            &settings,
            &json!({ "id": "custom-pwsh", "command": "pwsh.exe", "args": ["-NoProfile"] }),
        );
        assert!(!custom_args_pwsh.integrated);
        assert_eq!(custom_args_pwsh.args, vec!["-NoProfile"]);

        let _ = std::fs::remove_dir_all(tmp);
    }
}
