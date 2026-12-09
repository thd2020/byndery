//! External IDE auto-detection and call-out (`file:line:col` + workspace).
//!
//! Detection always probes known OS installation roots BEFORE searching `PATH`
//! because forks such as Cursor and Windsurf frequently shadow `code` on `PATH`.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IdeFamily {
    Vscode,
    Zed,
    Jetbrains,
    Nvim,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedIde {
    pub id: String,
    pub name: String,
    pub command: String,
    pub family: IdeFamily,
    pub available: bool,
}

/// Resolved executable and argument list for launching an external IDE.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdeCommand {
    pub program: String,
    pub args: Vec<String>,
}

struct IdeSpec {
    id: &'static str,
    name: &'static str,
    family: IdeFamily,
    path_names: &'static [&'static str],
    /// Avoid false positives when another IDE shadows this CLI on `PATH`.
    path_exclude_substrings: &'static [&'static str],
    /// JetBrains-specific metadata: Windows executable name and app directory prefixes.
    jb_win_exe: Option<&'static str>,
    jb_app_prefixes: &'static [&'static str],
}

const IDE_SPECS: &[IdeSpec] = &[
    IdeSpec {
        id: "vscode",
        name: "Visual Studio Code",
        family: IdeFamily::Vscode,
        path_names: &["code"],
        path_exclude_substrings: &["cursor", "windsurf", "antigravity"],
        jb_win_exe: None,
        jb_app_prefixes: &[],
    },
    IdeSpec {
        id: "vscode-insiders",
        name: "Visual Studio Code - Insiders",
        family: IdeFamily::Vscode,
        path_names: &["code-insiders"],
        path_exclude_substrings: &["cursor", "windsurf", "antigravity"],
        jb_win_exe: None,
        jb_app_prefixes: &[],
    },
    IdeSpec {
        id: "cursor",
        name: "Cursor",
        family: IdeFamily::Vscode,
        path_names: &["cursor"],
        path_exclude_substrings: &[],
        jb_win_exe: None,
        jb_app_prefixes: &[],
    },
    IdeSpec {
        id: "windsurf",
        name: "Windsurf",
        family: IdeFamily::Vscode,
        path_names: &["windsurf"],
        path_exclude_substrings: &[],
        jb_win_exe: None,
        jb_app_prefixes: &[],
    },
    IdeSpec {
        id: "antigravity",
        name: "Antigravity",
        family: IdeFamily::Vscode,
        path_names: &["antigravity", "agy"],
        path_exclude_substrings: &[],
        jb_win_exe: None,
        jb_app_prefixes: &[],
    },
    IdeSpec {
        id: "zed",
        name: "Zed",
        family: IdeFamily::Zed,
        path_names: &["zed", "zeditor"],
        path_exclude_substrings: &[],
        jb_win_exe: None,
        jb_app_prefixes: &[],
    },
    IdeSpec {
        id: "idea",
        name: "IntelliJ IDEA",
        family: IdeFamily::Jetbrains,
        path_names: &["idea"],
        path_exclude_substrings: &[],
        jb_win_exe: Some("idea64.exe"),
        jb_app_prefixes: &["IntelliJ IDEA", "idea"],
    },
    IdeSpec {
        id: "pycharm",
        name: "PyCharm",
        family: IdeFamily::Jetbrains,
        path_names: &["pycharm"],
        path_exclude_substrings: &[],
        jb_win_exe: Some("pycharm64.exe"),
        jb_app_prefixes: &["PyCharm", "pycharm"],
    },
    IdeSpec {
        id: "webstorm",
        name: "WebStorm",
        family: IdeFamily::Jetbrains,
        path_names: &["webstorm"],
        path_exclude_substrings: &[],
        jb_win_exe: Some("webstorm64.exe"),
        jb_app_prefixes: &["WebStorm", "webstorm"],
    },
    IdeSpec {
        id: "goland",
        name: "GoLand",
        family: IdeFamily::Jetbrains,
        path_names: &["goland"],
        path_exclude_substrings: &[],
        jb_win_exe: Some("goland64.exe"),
        jb_app_prefixes: &["GoLand", "goland"],
    },
    IdeSpec {
        id: "rustrover",
        name: "RustRover",
        family: IdeFamily::Jetbrains,
        path_names: &["rustrover"],
        path_exclude_substrings: &[],
        jb_win_exe: Some("rustrover64.exe"),
        jb_app_prefixes: &["RustRover", "rustrover"],
    },
    IdeSpec {
        id: "clion",
        name: "CLion",
        family: IdeFamily::Jetbrains,
        path_names: &["clion"],
        path_exclude_substrings: &[],
        jb_win_exe: Some("clion64.exe"),
        jb_app_prefixes: &["CLion", "clion"],
    },
    IdeSpec {
        id: "rider",
        name: "Rider",
        family: IdeFamily::Jetbrains,
        path_names: &["rider"],
        path_exclude_substrings: &[],
        jb_win_exe: Some("rider64.exe"),
        jb_app_prefixes: &["Rider", "rider"],
    },
    IdeSpec {
        id: "nvim",
        name: "Neovim",
        family: IdeFamily::Nvim,
        path_names: &["nvim"],
        path_exclude_substrings: &[],
        jb_win_exe: None,
        jb_app_prefixes: &[],
    },
];

type IdeCacheSlot = Mutex<Option<(Instant, Vec<DetectedIde>)>>;

const IDE_CACHE_TTL: Duration = Duration::from_secs(30);
static IDE_CACHE: OnceLock<IdeCacheSlot> = OnceLock::new();

fn ide_cache() -> &'static IdeCacheSlot {
    IDE_CACHE.get_or_init(|| Mutex::new(None))
}

/// Auto-detects installed IDEs with a 30-second in-memory TTL cache so repeated
/// `integrations_status` calls never block on filesystem/PATH scans.
pub fn detect_ides_cached() -> Vec<DetectedIde> {
    {
        let guard = ide_cache().lock().unwrap();
        if let Some((at, ref list)) = *guard {
            if at.elapsed() < IDE_CACHE_TTL {
                return list.clone();
            }
        }
    }
    let fresh = detect_ides();
    *ide_cache().lock().unwrap() = Some((Instant::now(), fresh.clone()));
    fresh
}

/// Auto-detects installed IDEs on Windows, macOS, and Linux.
///
/// Known installation roots are always probed before `PATH`.
pub fn detect_ides() -> Vec<DetectedIde> {
    let mut found = Vec::new();
    for spec in IDE_SPECS {
        if let Some(cmd) = probe_ide(spec) {
            found.push(DetectedIde {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                command: cmd,
                family: spec.family,
                available: true,
            });
        }
    }
    found
}

/// Target location to open in an external IDE.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IdeTarget<'a> {
    pub workspace: &'a str,
    pub file: &'a str,
    pub line: Option<u32>,
    pub col: Option<u32>,
}

/// Opens a file (and optional line/column) in the requested IDE or custom command template.
///
/// `ide_id` may be `"auto"` (picks the first detected IDE, or `custom_cmd` if none are detected),
/// `"custom"` (always uses `custom_cmd`), or a detected IDE id such as `"vscode"` or `"zed"`.
pub fn open_in_ide(
    ide_id: &str,
    custom_cmd: &str,
    workspace: &str,
    file: &str,
    line: Option<u32>,
    col: Option<u32>,
) -> Result<(), String> {
    let nvim_server = std::env::var("NVIM").ok().filter(|v| !v.trim().is_empty());
    let target = IdeTarget {
        workspace,
        file,
        line,
        col,
    };
    let detected = detect_ides();
    let (cmd, family) = resolve_ide_command_with_family(
        ide_id,
        custom_cmd,
        target,
        nvim_server.as_deref(),
        &detected,
    )?;
    spawn_ide_command(&cmd, family == IdeFamily::Nvim)
}

/// Resolves an IDE id and parameters into an executable + arguments without spawning.
#[allow(dead_code)]
pub fn resolve_ide_command(
    ide_id: &str,
    custom_cmd: &str,
    target: IdeTarget<'_>,
    nvim_server: Option<&str>,
    detected: &[DetectedIde],
) -> Result<IdeCommand, String> {
    resolve_ide_command_with_family(ide_id, custom_cmd, target, nvim_server, detected)
        .map(|(cmd, _)| cmd)
}

fn resolve_ide_command_with_family(
    ide_id: &str,
    custom_cmd: &str,
    target: IdeTarget<'_>,
    nvim_server: Option<&str>,
    detected: &[DetectedIde],
) -> Result<(IdeCommand, IdeFamily), String> {
    let trimmed = ide_id.trim();
    if trimmed.eq_ignore_ascii_case("custom") {
        let cmd = build_ide_command(IdeFamily::Custom, "", custom_cmd, target, nvim_server)?;
        return Ok((cmd, IdeFamily::Custom));
    }

    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("auto") {
        if let Some(ide) = detected.iter().find(|i| i.available) {
            let cmd = build_ide_command(ide.family, &ide.command, custom_cmd, target, nvim_server)?;
            return Ok((cmd, ide.family));
        }
        if !custom_cmd.trim().is_empty() {
            let cmd = build_ide_command(IdeFamily::Custom, "", custom_cmd, target, nvim_server)?;
            return Ok((cmd, IdeFamily::Custom));
        }
        return Err(
            "No supported IDE was found on this machine. Install an editor or set a custom IDE command in Settings > Integrations."
                .to_string(),
        );
    }

    if let Some(ide) = detected
        .iter()
        .find(|i| i.available && i.id.eq_ignore_ascii_case(trimmed))
    {
        let cmd = build_ide_command(ide.family, &ide.command, custom_cmd, target, nvim_server)?;
        return Ok((cmd, ide.family));
    }

    Err(format!(
        "IDE '{trimmed}' is not installed or could not be found."
    ))
}

/// Builds the exact program and argument vector for an IDE family.
pub fn build_ide_command(
    family: IdeFamily,
    command: &str,
    custom_cmd: &str,
    target: IdeTarget<'_>,
    nvim_server: Option<&str>,
) -> Result<IdeCommand, String> {
    let IdeTarget {
        workspace,
        file,
        line,
        col,
    } = target;
    match family {
        IdeFamily::Vscode => {
            if command.trim().is_empty() {
                return Err("IDE command path is empty.".to_string());
            }
            let mut args = Vec::new();
            if !workspace.is_empty() {
                args.push(workspace.to_string());
            }
            args.push("--reuse-window".to_string());
            if !file.is_empty() {
                args.push("--goto".to_string());
                args.push(format_goto_target(file, line, col));
            }
            Ok(IdeCommand {
                program: command.to_string(),
                args,
            })
        }
        IdeFamily::Zed => {
            if command.trim().is_empty() {
                return Err("Zed command path is empty.".to_string());
            }
            let mut args = Vec::new();
            if !workspace.is_empty() {
                args.push(workspace.to_string());
            }
            if !file.is_empty() {
                args.push(format_goto_target(file, line, col));
            }
            Ok(IdeCommand {
                program: command.to_string(),
                args,
            })
        }
        IdeFamily::Jetbrains => {
            if command.trim().is_empty() {
                return Err("JetBrains IDE command path is empty.".to_string());
            }
            // Workspace MUST come before `--line`/`--column` so JetBrains routes
            // to the open project window instead of LightEdit mode.
            let mut args = Vec::new();
            if !workspace.is_empty() {
                args.push(workspace.to_string());
            }
            if let Some(l) = line {
                args.push("--line".to_string());
                args.push(l.to_string());
            }
            if let Some(c) = col {
                args.push("--column".to_string());
                args.push(c.to_string());
            }
            if !file.is_empty() {
                args.push(file.to_string());
            }
            Ok(IdeCommand {
                program: command.to_string(),
                args,
            })
        }
        IdeFamily::Nvim => {
            let program = if command.trim().is_empty() {
                "nvim".to_string()
            } else {
                command.to_string()
            };
            let mut args = Vec::new();
            if let Some(server) = nvim_server.filter(|s| !s.trim().is_empty()) {
                args.push("--server".to_string());
                args.push(server.to_string());
                args.push("--remote".to_string());
                if let Some(l) = line {
                    args.push(format!("+{l}"));
                }
                if !file.is_empty() {
                    args.push("--".to_string());
                    args.push(file.to_string());
                } else if !workspace.is_empty() {
                    args.push("--".to_string());
                    args.push(workspace.to_string());
                }
            } else {
                match (line, col) {
                    (Some(l), Some(c)) => args.push(format!("+call cursor({l},{c})")),
                    (Some(l), None) => args.push(format!("+{l}")),
                    _ => {}
                }
                if !file.is_empty() {
                    args.push("--".to_string());
                    args.push(file.to_string());
                } else if !workspace.is_empty() {
                    args.push("--".to_string());
                    args.push(workspace.to_string());
                }
            }
            Ok(IdeCommand { program, args })
        }
        IdeFamily::Custom => {
            let tokens = split_command_template(custom_cmd);
            if tokens.is_empty() {
                return Err(
                    "Custom IDE command is empty. Set it in Settings > Integrations.".to_string(),
                );
            }
            let line_str = line.unwrap_or(1).to_string();
            let col_str = col.unwrap_or(1).to_string();
            let replace_vars = |tok: String| -> String {
                tok.replace("{workspace}", workspace)
                    .replace("{file}", file)
                    .replace("{line}", &line_str)
                    .replace("{col}", &col_str)
            };
            let mut iter = tokens.into_iter().map(replace_vars);
            let program = iter.next().unwrap_or_default();
            if program.is_empty() {
                return Err("Custom IDE command resolved to an empty program name.".to_string());
            }
            let args: Vec<String> = iter.collect();
            Ok(IdeCommand { program, args })
        }
    }
}

fn format_goto_target(file: &str, line: Option<u32>, col: Option<u32>) -> String {
    match (line, col) {
        (Some(l), Some(c)) => format!("{file}:{l}:{c}"),
        (Some(l), None) => format!("{file}:{l}"),
        _ => file.to_string(),
    }
}

/// Splits a custom command template respecting single and double quotes while
/// preserving Windows backslashes unless immediately escaping a quote.
fn split_command_template(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut has_token = false;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                cur.push(ch);
            }
        } else if in_double {
            if ch == '"' {
                in_double = false;
            } else if ch == '\\' && matches!(chars.peek(), Some('"')) {
                cur.push(chars.next().unwrap());
            } else {
                cur.push(ch);
            }
        } else {
            match ch {
                '\'' => {
                    in_single = true;
                    has_token = true;
                }
                '"' => {
                    in_double = true;
                    has_token = true;
                }
                c if c.is_whitespace() => {
                    if has_token {
                        tokens.push(std::mem::take(&mut cur));
                        has_token = false;
                    }
                }
                c => {
                    cur.push(c);
                    has_token = true;
                }
            }
        }
    }

    if has_token {
        tokens.push(cur);
    }
    tokens
}

fn is_windows_batch_file(program: &str) -> bool {
    let lower = program.trim().to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// Rejects arguments containing `cmd.exe` metacharacters (`&`, `|`, `^`, `<`, `>`,
/// `%`, `!`, control chars) when launching a `.cmd`/`.bat` shim so batch argument
/// expansion can never trigger command injection.
fn validate_batch_command(cmd: &IdeCommand) -> Result<(), String> {
    if !is_windows_batch_file(&cmd.program) {
        return Ok(());
    }
    const FORBIDDEN: &[char] = &['&', '|', '^', '<', '>', '%', '!', '\r', '\n', '\0'];
    for arg in &cmd.args {
        if arg.chars().any(|c| FORBIDDEN.contains(&c)) {
            return Err(format!(
                "Refusing to pass unsafe shell metacharacter to batch shim '{}': configure a native .exe IDE path instead.",
                cmd.program
            ));
        }
    }
    Ok(())
}

fn spawn_ide_command(cmd: &IdeCommand, is_terminal_editor: bool) -> Result<(), String> {
    #[cfg(windows)]
    validate_batch_command(cmd)?;
    #[cfg(not(windows))]
    let _ = validate_batch_command;

    let mut process = build_os_process(cmd, is_terminal_editor);
    process
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to launch '{}': {e}", cmd.program))
}

fn build_os_process(cmd: &IdeCommand, is_terminal_editor: bool) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // Launch `.exe` directly (and rely on Rust std's CVE-2024-24576-hardened
        // batch launcher rather than manual `cmd.exe /C`, which breaks quoted paths
        // containing spaces and enables metacharacter injection).
        let mut proc = Command::new(&cmd.program);
        proc.args(&cmd.args);
        if !is_terminal_editor {
            proc.creation_flags(CREATE_NO_WINDOW);
        }
        proc
    }
    #[cfg(not(windows))]
    {
        let _ = is_terminal_editor;
        let mut c = Command::new(&cmd.program);
        c.args(&cmd.args);
        c
    }
}

fn probe_ide(spec: &IdeSpec) -> Option<String> {
    // 1. Always probe known OS installation roots first.
    let known = known_candidates(spec);
    if let Some(found) = first_existing_file(&known) {
        return Some(found.to_string_lossy().into_owned());
    }

    // 2. Only fall back to PATH when no known installation root matched.
    let path_var = std::env::var_os("PATH")?;
    probe_in_path_list(spec, std::env::split_paths(&path_var))
}

fn first_existing_file(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|p| is_executable_file(p)).cloned()
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn probe_in_path_list<I>(spec: &IdeSpec, dirs: I) -> Option<String>
where
    I: IntoIterator<Item = PathBuf>,
{
    let dir_list: Vec<PathBuf> = dirs.into_iter().collect();
    for name in spec.path_names {
        for dir in &dir_list {
            for candidate in path_candidates_in_dir(dir, name, spec.jb_win_exe) {
                if !is_executable_file(&candidate) {
                    continue;
                }
                if is_excluded_path(&candidate, spec.path_exclude_substrings) {
                    continue;
                }
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

fn is_excluded_path(path: &Path, exclude_substrings: &[&str]) -> bool {
    if exclude_substrings.is_empty() {
        return false;
    }
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let lower = resolved.to_string_lossy().to_ascii_lowercase();
    exclude_substrings
        .iter()
        .any(|needle| lower.contains(&needle.to_ascii_lowercase()))
}

fn path_candidates_in_dir(dir: &Path, name: &str, jb_win_exe: Option<&str>) -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        // Always prefer native `.exe` binaries over `.cmd`/`.bat` shims.
        let mut out = Vec::new();
        if let Some(exe) = jb_win_exe {
            out.push(dir.join(exe));
        }
        out.push(dir.join(format!("{name}.exe")));
        out.push(dir.join(format!("{name}.cmd")));
        out.push(dir.join(format!("{name}.bat")));
        out.push(dir.join(name));
        out
    }
    #[cfg(not(windows))]
    {
        let _ = jb_win_exe;
        vec![dir.join(name)]
    }
}

fn known_candidates(spec: &IdeSpec) -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        known_candidates_windows(spec)
    }
    #[cfg(target_os = "macos")]
    {
        known_candidates_macos(spec)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        known_candidates_linux(spec)
    }
}

#[cfg(windows)]
fn known_candidates_windows(spec: &IdeSpec) -> Vec<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(dirs::data_local_dir);
    let pf = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let pf86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);
    known_windows_candidates_for_roots(spec, local.as_deref(), pf.as_deref(), pf86.as_deref())
}

#[cfg(any(windows, test))]
fn known_windows_candidates_for_roots(
    spec: &IdeSpec,
    local: Option<&Path>,
    pf: Option<&Path>,
    pf86: Option<&Path>,
) -> Vec<PathBuf> {
    let mut out = Vec::new();

    match spec.id {
        "vscode" => {
            // Prefer native `Code.exe` BEFORE `bin\code.cmd` shims so paths with spaces
            // and `cmd.exe` metacharacters (`&`, `|`, `^`, `%VAR%`) work safely.
            if let Some(d) = local {
                out.push(d.join("Programs").join("Microsoft VS Code").join("Code.exe"));
            }
            if let Some(d) = pf {
                out.push(d.join("Microsoft VS Code").join("Code.exe"));
            }
            if let Some(d) = pf86 {
                out.push(d.join("Microsoft VS Code").join("Code.exe"));
            }
            if let Some(d) = local {
                out.push(d.join("Programs").join("Microsoft VS Code").join("bin").join("code.cmd"));
            }
            if let Some(d) = pf {
                out.push(d.join("Microsoft VS Code").join("bin").join("code.cmd"));
            }
            if let Some(d) = pf86 {
                out.push(d.join("Microsoft VS Code").join("bin").join("code.cmd"));
            }
        }
        "vscode-insiders" => {
            if let Some(d) = local {
                out.push(
                    d.join("Programs")
                        .join("Microsoft VS Code Insiders")
                        .join("Code - Insiders.exe"),
                );
            }
            if let Some(d) = pf {
                out.push(
                    d.join("Microsoft VS Code Insiders")
                        .join("Code - Insiders.exe"),
                );
            }
            if let Some(d) = local {
                out.push(
                    d.join("Programs")
                        .join("Microsoft VS Code Insiders")
                        .join("bin")
                        .join("code-insiders.cmd"),
                );
            }
            if let Some(d) = pf {
                out.push(
                    d.join("Microsoft VS Code Insiders")
                        .join("bin")
                        .join("code-insiders.cmd"),
                );
            }
        }
        "cursor" => {
            if let Some(d) = local {
                out.push(d.join("Programs").join("cursor").join("Cursor.exe"));
                out.push(d.join("Programs").join("Cursor").join("Cursor.exe"));
            }
            if let Some(d) = pf {
                out.push(d.join("Cursor").join("Cursor.exe"));
            }
            if let Some(d) = local {
                out.push(
                    d.join("Programs")
                        .join("cursor")
                        .join("resources")
                        .join("app")
                        .join("bin")
                        .join("cursor.cmd"),
                );
                out.push(
                    d.join("Programs")
                        .join("Cursor")
                        .join("resources")
                        .join("app")
                        .join("bin")
                        .join("cursor.cmd"),
                );
            }
            if let Some(d) = pf {
                out.push(
                    d.join("Cursor")
                        .join("resources")
                        .join("app")
                        .join("bin")
                        .join("cursor.cmd"),
                );
            }
        }
        "windsurf" => {
            if let Some(d) = local {
                out.push(d.join("Programs").join("Windsurf").join("Windsurf.exe"));
            }
            if let Some(d) = pf {
                out.push(d.join("Windsurf").join("Windsurf.exe"));
            }
            if let Some(d) = local {
                out.push(d.join("Programs").join("Windsurf").join("bin").join("windsurf.cmd"));
            }
            if let Some(d) = pf {
                out.push(d.join("Windsurf").join("bin").join("windsurf.cmd"));
            }
        }
        "antigravity" => {
            if let Some(d) = local {
                out.push(d.join("Programs").join("Antigravity").join("Antigravity.exe"));
            }
            if let Some(d) = pf {
                out.push(d.join("Antigravity").join("Antigravity.exe"));
            }
            if let Some(d) = local {
                out.push(
                    d.join("Programs")
                        .join("Antigravity")
                        .join("bin")
                        .join("antigravity.cmd"),
                );
                out.push(d.join("Programs").join("Antigravity").join("bin").join("agy.cmd"));
            }
            if let Some(d) = pf {
                out.push(d.join("Antigravity").join("bin").join("antigravity.cmd"));
                out.push(d.join("Antigravity").join("bin").join("agy.cmd"));
            }
        }
        "zed" => {
            if let Some(d) = local {
                out.push(d.join("Programs").join("Zed").join("bin").join("zed.exe"));
                out.push(d.join("Programs").join("Zed").join("Zed.exe"));
            }
            if let Some(d) = pf {
                out.push(d.join("Zed").join("bin").join("zed.exe"));
            }
        }
        "nvim" => {
            if let Some(d) = pf {
                out.push(d.join("Neovim").join("bin").join("nvim.exe"));
            }
            if let Some(d) = local {
                out.push(d.join("Programs").join("Neovim").join("bin").join("nvim.exe"));
            }
        }
        _ if spec.family == IdeFamily::Jetbrains => {
            let cli = spec.path_names.first().copied().unwrap_or(spec.id);
            // Prefer native JetBrains `.exe` launchers before Toolbox `.cmd` shims.
            if let (Some(d), Some(exe)) = (local, spec.jb_win_exe) {
                let apps_dir = d.join("JetBrains").join("Toolbox").join("apps");
                collect_jetbrains_toolbox_windows(&apps_dir, spec.jb_app_prefixes, exe, &mut out);
            }
            if let (Some(d), Some(exe)) = (pf, spec.jb_win_exe) {
                let jb_dir = d.join("JetBrains");
                let rel = PathBuf::from("bin").join(exe);
                collect_matching_subdirs(
                    &jb_dir,
                    spec.jb_app_prefixes,
                    &rel.to_string_lossy(),
                    &mut out,
                );
            }
            if let Some(d) = local {
                out.push(
                    d.join("JetBrains")
                        .join("Toolbox")
                        .join("scripts")
                        .join(format!("{cli}.cmd")),
                );
            }
        }
        _ => {}
    }

    out
}

#[cfg(any(windows, test))]
fn collect_jetbrains_toolbox_windows(
    apps_dir: &Path,
    prefixes: &[&str],
    exe: &str,
    out: &mut Vec<PathBuf>,
) {
    let Ok(entries) = std::fs::read_dir(apps_dir) else {
        return;
    };
    let mut app_dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && matches_any_prefix(p, prefixes))
        .collect();
    app_dirs.sort();
    app_dirs.reverse();

    for app in app_dirs {
        let Ok(channels) = std::fs::read_dir(&app) else {
            continue;
        };
        for ch in channels.flatten().map(|e| e.path()).filter(|p| p.is_dir()) {
            let Ok(builds) = std::fs::read_dir(&ch) else {
                continue;
            };
            let mut build_dirs: Vec<PathBuf> = builds
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            build_dirs.sort();
            build_dirs.reverse();
            for b in build_dirs {
                out.push(b.join("bin").join(exe));
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn known_candidates_macos(spec: &IdeSpec) -> Vec<PathBuf> {
    let home = dirs::home_dir();
    let mut out = Vec::new();
    let app_roots: Vec<PathBuf> = {
        let mut r = vec![PathBuf::from("/Applications")];
        if let Some(ref h) = home {
            r.push(h.join("Applications"));
            r.push(h.join("Applications/JetBrains Toolbox"));
        }
        r
    };

    match spec.id {
        "vscode" => {
            for root in &app_roots {
                out.push(root.join("Visual Studio Code.app/Contents/Resources/app/bin/code"));
            }
        }
        "vscode-insiders" => {
            for root in &app_roots {
                out.push(
                    root.join(
                        "Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code-insiders",
                    ),
                );
            }
        }
        "cursor" => {
            for root in &app_roots {
                out.push(root.join("Cursor.app/Contents/Resources/app/bin/cursor"));
            }
        }
        "windsurf" => {
            for root in &app_roots {
                out.push(root.join("Windsurf.app/Contents/Resources/app/bin/windsurf"));
            }
        }
        "antigravity" => {
            for root in &app_roots {
                out.push(root.join("Antigravity.app/Contents/Resources/app/bin/antigravity"));
                out.push(root.join("Antigravity.app/Contents/Resources/app/bin/agy"));
            }
        }
        "zed" => {
            for root in &app_roots {
                out.push(root.join("Zed.app/Contents/MacOS/cli"));
            }
            out.push(PathBuf::from("/usr/local/bin/zed"));
        }
        "nvim" => {
            out.push(PathBuf::from("/opt/homebrew/bin/nvim"));
            out.push(PathBuf::from("/usr/local/bin/nvim"));
        }
        _ if spec.family == IdeFamily::Jetbrains => {
            let cli = spec.path_names.first().copied().unwrap_or(spec.id);
            if let Some(ref h) = home {
                out.push(h.join(format!(
                    "Library/Application Support/JetBrains/Toolbox/scripts/{cli}"
                )));
            }
            out.push(PathBuf::from(format!("/usr/local/bin/{cli}")));
            for root in &app_roots {
                collect_matching_subdirs(
                    root,
                    spec.jb_app_prefixes,
                    &format!("Contents/MacOS/{cli}"),
                    &mut out,
                );
            }
        }
        _ => {}
    }

    out
}

#[cfg(all(unix, not(target_os = "macos")))]
fn known_candidates_linux(spec: &IdeSpec) -> Vec<PathBuf> {
    let home = dirs::home_dir();
    let mut out = Vec::new();

    match spec.id {
        "vscode" => {
            out.push(PathBuf::from("/usr/share/code/bin/code"));
            out.push(PathBuf::from("/opt/visual-studio-code/bin/code"));
            out.push(PathBuf::from("/snap/code/current/usr/share/code/bin/code"));
            out.push(PathBuf::from("/usr/bin/code"));
        }
        "vscode-insiders" => {
            out.push(PathBuf::from("/usr/share/code-insiders/bin/code-insiders"));
            out.push(PathBuf::from("/opt/visual-studio-code-insiders/bin/code-insiders"));
            out.push(PathBuf::from("/usr/bin/code-insiders"));
        }
        "cursor" => {
            out.push(PathBuf::from("/usr/share/cursor/bin/cursor"));
            out.push(PathBuf::from("/opt/cursor/resources/app/bin/cursor"));
            out.push(PathBuf::from("/opt/Cursor/resources/app/bin/cursor"));
            out.push(PathBuf::from("/opt/cursor/cursor"));
            if let Some(ref h) = home {
                out.push(h.join(".local/bin/cursor"));
            }
            out.push(PathBuf::from("/usr/bin/cursor"));
        }
        "windsurf" => {
            out.push(PathBuf::from("/usr/share/windsurf/bin/windsurf"));
            out.push(PathBuf::from("/opt/windsurf/bin/windsurf"));
            if let Some(ref h) = home {
                out.push(h.join(".local/bin/windsurf"));
            }
            out.push(PathBuf::from("/usr/bin/windsurf"));
        }
        "antigravity" => {
            out.push(PathBuf::from("/usr/share/antigravity/bin/antigravity"));
            out.push(PathBuf::from("/opt/antigravity/bin/antigravity"));
            if let Some(ref h) = home {
                out.push(h.join(".local/bin/antigravity"));
                out.push(h.join(".local/bin/agy"));
            }
            out.push(PathBuf::from("/usr/bin/antigravity"));
            out.push(PathBuf::from("/usr/bin/agy"));
        }
        "zed" => {
            if let Some(ref h) = home {
                out.push(h.join(".local/bin/zed"));
            }
            out.push(PathBuf::from("/usr/local/bin/zed"));
            out.push(PathBuf::from("/usr/bin/zed"));
            out.push(PathBuf::from("/usr/bin/zeditor"));
        }
        "nvim" => {
            out.push(PathBuf::from("/usr/local/bin/nvim"));
            out.push(PathBuf::from("/usr/bin/nvim"));
            out.push(PathBuf::from("/snap/bin/nvim"));
        }
        _ if spec.family == IdeFamily::Jetbrains => {
            let cli = spec.path_names.first().copied().unwrap_or(spec.id);
            if let Some(ref h) = home {
                out.push(h.join(format!(".local/share/JetBrains/Toolbox/scripts/{cli}")));
            }
            collect_matching_subdirs(
                Path::new("/opt"),
                spec.jb_app_prefixes,
                &format!("bin/{cli}.sh"),
                &mut out,
            );
            collect_matching_subdirs(
                Path::new("/opt"),
                spec.jb_app_prefixes,
                &format!("bin/{cli}"),
                &mut out,
            );
            out.push(PathBuf::from(format!("/snap/{cli}/current/bin/{cli}.sh")));
        }
        _ => {}
    }

    out
}

fn collect_matching_subdirs(
    root: &Path,
    prefixes: &[&str],
    relative_bin: &str,
    out: &mut Vec<PathBuf>,
) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && matches_any_prefix(p, prefixes))
        .collect();
    // Sort reverse so newer versions (e.g. 2026.2 before 2025.3) win first.
    dirs.sort();
    dirs.reverse();
    for dir in dirs {
        out.push(dir.join(relative_bin));
    }
}

fn matches_any_prefix(path: &Path, prefixes: &[&str]) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    prefixes
        .iter()
        .any(|p| lower.starts_with(&p.to_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vscode_family_args_with_line_and_col() {
        let cmd = build_ide_command(
            IdeFamily::Vscode,
            "/usr/share/code/bin/code",
            "",
            IdeTarget {
                workspace: "/repo",
                file: "/repo/src/main.rs",
                line: Some(42),
                col: Some(7),
            },
            None,
        )
        .unwrap();
        assert_eq!(cmd.program, "/usr/share/code/bin/code");
        assert_eq!(
            cmd.args,
            vec!["/repo", "--reuse-window", "--goto", "/repo/src/main.rs:42:7"]
        );
    }

    #[test]
    fn vscode_family_args_line_only() {
        let cmd = build_ide_command(
            IdeFamily::Vscode,
            "cursor",
            "",
            IdeTarget {
                workspace: "/repo",
                file: "/repo/README.md",
                line: Some(10),
                col: None,
            },
            None,
        )
        .unwrap();
        assert_eq!(
            cmd.args,
            vec!["/repo", "--reuse-window", "--goto", "/repo/README.md:10"]
        );
    }

    #[test]
    fn zed_args_with_workspace_and_goto() {
        let cmd = build_ide_command(
            IdeFamily::Zed,
            "/usr/local/bin/zed",
            "",
            IdeTarget {
                workspace: "/repo",
                file: "/repo/src/lib.rs",
                line: Some(15),
                col: Some(3),
            },
            None,
        )
        .unwrap();
        assert_eq!(cmd.program, "/usr/local/bin/zed");
        assert_eq!(cmd.args, vec!["/repo", "/repo/src/lib.rs:15:3"]);
    }

    #[test]
    fn jetbrains_places_workspace_before_line_and_column() {
        let cmd = build_ide_command(
            IdeFamily::Jetbrains,
            "rustrover",
            "",
            IdeTarget {
                workspace: "/repo",
                file: "/repo/src/main.rs",
                line: Some(99),
                col: Some(12),
            },
            None,
        )
        .unwrap();
        assert_eq!(cmd.program, "rustrover");
        assert_eq!(
            cmd.args,
            vec!["/repo", "--line", "99", "--column", "12", "/repo/src/main.rs"]
        );
    }

    #[test]
    fn nvim_uses_remote_server_when_env_set() {
        let cmd = build_ide_command(
            IdeFamily::Nvim,
            "/usr/bin/nvim",
            "",
            IdeTarget {
                workspace: "/repo",
                file: "/repo/app.ts",
                line: Some(28),
                col: Some(4),
            },
            Some("/run/user/1000/nvim.1234.0"),
        )
        .unwrap();
        assert_eq!(cmd.program, "/usr/bin/nvim");
        assert_eq!(
            cmd.args,
            vec![
                "--server",
                "/run/user/1000/nvim.1234.0",
                "--remote",
                "+28",
                "--",
                "/repo/app.ts"
            ]
        );
    }

    #[test]
    fn nvim_spawns_directly_without_server() {
        let cmd = build_ide_command(
            IdeFamily::Nvim,
            "/usr/bin/nvim",
            "",
            IdeTarget {
                workspace: "/repo",
                file: "/repo/app.ts",
                line: Some(28),
                col: Some(4),
            },
            None,
        )
        .unwrap();
        assert_eq!(cmd.args, vec!["+call cursor(28,4)", "--", "/repo/app.ts"]);
    }

    #[test]
    fn nvim_guards_dash_and_plus_prefixed_filenames_with_double_dash() {
        let dash_cmd = build_ide_command(
            IdeFamily::Nvim,
            "/usr/bin/nvim",
            "",
            IdeTarget {
                workspace: "/repo",
                file: "-u",
                line: None,
                col: None,
            },
            None,
        )
        .unwrap();
        assert_eq!(dash_cmd.args, vec!["--", "-u"]);

        let plus_remote = build_ide_command(
            IdeFamily::Nvim,
            "/usr/bin/nvim",
            "",
            IdeTarget {
                workspace: "/repo",
                file: "+!id",
                line: Some(5),
                col: None,
            },
            Some("/tmp/nvim.sock"),
        )
        .unwrap();
        assert_eq!(
            plus_remote.args,
            vec!["--server", "/tmp/nvim.sock", "--remote", "+5", "--", "+!id"]
        );
    }

    #[test]
    fn custom_template_replaces_placeholders_and_preserves_quotes() {
        let cmd = build_ide_command(
            IdeFamily::Custom,
            "",
            "\"/opt/My Editor/subl\" --project \"{workspace}\" \"{file}:{line}:{col}\"",
            IdeTarget {
                workspace: "/work/my repo",
                file: "/work/my repo/doc.md",
                line: Some(12),
                col: Some(5),
            },
            None,
        )
        .unwrap();
        assert_eq!(cmd.program, "/opt/My Editor/subl");
        assert_eq!(
            cmd.args,
            vec!["--project", "/work/my repo", "/work/my repo/doc.md:12:5"]
        );
    }

    #[test]
    fn custom_template_defaults_line_and_col_to_one() {
        let cmd = build_ide_command(
            IdeFamily::Custom,
            "",
            "hx {file}:{line}:{col}",
            IdeTarget {
                workspace: "/repo",
                file: "/repo/a.rs",
                line: None,
                col: None,
            },
            None,
        )
        .unwrap();
        assert_eq!(cmd.program, "hx");
        assert_eq!(cmd.args, vec!["/repo/a.rs:1:1"]);
    }

    #[test]
    fn resolve_auto_picks_first_available_and_falls_back_to_custom() {
        let detected = vec![DetectedIde {
            id: "zed".into(),
            name: "Zed".into(),
            command: "/usr/bin/zed".into(),
            family: IdeFamily::Zed,
            available: true,
        }];
        let target = IdeTarget {
            workspace: "/repo",
            file: "/repo/a.ts",
            line: Some(2),
            col: None,
        };
        let cmd = resolve_ide_command("auto", "subl {file}", target, None, &detected).unwrap();
        assert_eq!(cmd.program, "/usr/bin/zed");

        let fallback = resolve_ide_command("auto", "subl {file}:{line}", target, None, &[]).unwrap();
        assert_eq!(fallback.program, "subl");
        assert_eq!(fallback.args, vec!["/repo/a.ts:2"]);
    }

    #[test]
    fn vscode_path_probe_skips_cursor_shadow() {
        let temp = std::env::temp_dir().join(format!(
            "byndery-editors-test-{}",
            uuid::Uuid::new_v4()
        ));
        let cursor_dir = temp.join("cursor").join("bin");
        let real_dir = temp.join("real-bin");
        std::fs::create_dir_all(&cursor_dir).unwrap();
        std::fs::create_dir_all(&real_dir).unwrap();

        let fake_shadow = cursor_dir.join("code");
        let real_code = real_dir.join("code");
        std::fs::write(&fake_shadow, "#!/bin/sh\n").unwrap();
        std::fs::write(&real_code, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake_shadow, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::set_permissions(&real_code, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let spec = &IDE_SPECS[0]; // vscode
        let picked = probe_in_path_list(spec, vec![cursor_dir.clone(), real_dir.clone()]);
        assert_eq!(picked.as_deref(), Some(real_code.to_string_lossy().as_ref()));

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn windows_candidates_prefer_native_exe_over_cmd_shims() {
        let local = Path::new("/fake/LocalAppData");
        let pf = Path::new("/fake/ProgramFiles");
        let pf86 = Path::new("/fake/ProgramFiles86");

        let expected_exes = [
            ("vscode", "Code.exe"),
            ("vscode-insiders", "Code - Insiders.exe"),
            ("cursor", "Cursor.exe"),
            ("windsurf", "Windsurf.exe"),
            ("antigravity", "Antigravity.exe"),
        ];

        for (id, exe_name) in expected_exes {
            let spec = IDE_SPECS.iter().find(|s| s.id == id).unwrap();
            let cands =
                known_windows_candidates_for_roots(spec, Some(local), Some(pf), Some(pf86));
            let first_exe = cands
                .iter()
                .position(|p| p.file_name().and_then(|n| n.to_str()) == Some(exe_name))
                .unwrap_or_else(|| panic!("{id} missing {exe_name}"));
            let first_cmd = cands
                .iter()
                .position(|p| p.extension().and_then(|e| e.to_str()) == Some("cmd"))
                .unwrap_or_else(|| panic!("{id} missing .cmd fallback"));
            assert!(
                first_exe < first_cmd,
                "{id}: expected native {exe_name} (idx {first_exe}) before .cmd shim (idx {first_cmd})"
            );
        }
    }

    #[test]
    fn batch_validator_blocks_cmd_metacharacters_and_allows_native_exe() {
        let evil_batch = IdeCommand {
            program: r"C:\Users\me\AppData\Local\Programs\Microsoft VS Code\bin\code.cmd".into(),
            args: vec![r"C:\R&D\notes.md".into()],
        };
        assert!(validate_batch_command(&evil_batch).is_err());

        let env_batch = IdeCommand {
            program: r"C:\tools\ide.BAT".into(),
            args: vec!["%COMSPEC%".into()],
        };
        assert!(validate_batch_command(&env_batch).is_err());

        let native_exe = IdeCommand {
            program: r"C:\Users\me\AppData\Local\Programs\Microsoft VS Code\Code.exe".into(),
            args: vec![r"C:\R&D\notes.md".into(), "--goto".into(), r"C:\a|b^c\x.rs:1".into()],
        };
        assert!(validate_batch_command(&native_exe).is_ok());
    }
}
