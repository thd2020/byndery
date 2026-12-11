//! Lightweight standalone `byndery-cli` console binary.
//!
//! Intentionally decoupled from `byndery_lib` / Tauri / WebKit so `$EDITOR --wait`,
//! `git difftool`, deep-link forwarding, and the headless `byndery-cli mcp` stdio
//! proxy start instantaneously with zero GUI library overhead.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

const CONNECT_RETRY_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_RETRY_INTERVAL: Duration = Duration::from_millis(100);
const MAX_HTTP_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum CtlRequest {
    Open {
        path: String,
        #[serde(default)]
        line: Option<u32>,
        #[serde(default)]
        col: Option<u32>,
        #[serde(default)]
        layout: Option<String>,
        #[serde(default)]
        profile: Option<String>,
        #[serde(default, rename = "newWindow")]
        new_window: bool,
        #[serde(default)]
        wait: bool,
        #[serde(default)]
        cwd: Option<String>,
    },
    Diff {
        left: String,
        right: String,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        wait: bool,
    },
    Focus {
        #[serde(default)]
        workspace: Option<String>,
    },
    DeepLink {
        url: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CtlResponse {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    wait_id: Option<String>,
    #[serde(default)]
    closed: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpDiscovery {
    port: u16,
    token: String,
    #[serde(default)]
    #[allow(dead_code)]
    pid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum CliAction {
    Help,
    Version,
    McpProxy,
    Control { request: CtlRequest, wait: bool },
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    let action = match parse_args(&args, &cwd) {
        Ok(a) => a,
        Err(msg) => {
            eprintln!("byndery-cli: {msg}");
            eprintln!("Run `byndery-cli --help` for usage.");
            std::process::exit(2);
        }
    };

    match action {
        CliAction::Help => {
            print_usage();
        }
        CliAction::Version => {
            println!("byndery-cli {}", env!("CARGO_PKG_VERSION"));
        }
        CliAction::McpProxy => {
            let rt = build_runtime();
            if let Err(e) = rt.block_on(run_mcp_stdio_proxy()) {
                eprintln!("byndery-cli mcp: {e}");
                std::process::exit(1);
            }
        }
        CliAction::Control { request, wait } => {
            let rt = build_runtime();
            if let Err(e) = rt.block_on(run_control_request(request, wait)) {
                eprintln!("byndery-cli: {e}");
                std::process::exit(1);
            }
        }
    }
}

fn build_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("failed to initialize tokio runtime")
}

fn print_usage() {
    println!(
        "\
byndery-cli {} — control a running Byndery workspace or proxy MCP over stdio

USAGE:
  byndery-cli [OPTIONS] [path[:line[:col]]]
  byndery-cli --diff <left> <right> [--title <title>] [--wait]
  byndery-cli --url <byndery://...>
  byndery-cli mcp

OPTIONS:
  --open <path[:line[:col]]>   Open a file or folder (same as positional argument)
  --diff <left> <right>        Open a side-by-side diff view
  --title <title>              Optional tab title for --diff
  -w, --wait                   Wait until the opened tab closes (for $EDITOR / git)
  --layout <mode>              Switch layout: workspace | terminal | reader
  --profile <id>               Open with a specific shell profile
  -n, --new-window             Open in a new Byndery window
  --url <byndery://...>        Forward a byndery:// deep link
  -h, --help                   Show this help message
  -V, --version                Print version

SUBCOMMANDS:
  mcp                          Headless stdio MCP proxy forwarding to local Byndery",
        env!("CARGO_PKG_VERSION")
    );
}

// ---------------------------------------------------------------------------
// Argument & Location Parsing
// ---------------------------------------------------------------------------

fn parse_args(args: &[String], cwd: &Path) -> Result<CliAction, String> {
    if args.is_empty() {
        return Ok(CliAction::Control {
            request: CtlRequest::Focus { workspace: None },
            wait: false,
        });
    }

    if args[0] == "mcp" {
        if args.len() > 1 {
            return Err(format!("Unexpected argument '{}' after `mcp`.", args[1]));
        }
        return Ok(CliAction::McpProxy);
    }

    let mut open_target: Option<String> = None;
    let mut diff_pair: Option<(String, String)> = None;
    let mut diff_title: Option<String> = None;
    let mut wait = false;
    let mut layout: Option<String> = None;
    let mut profile: Option<String> = None;
    let mut new_window = false;
    let mut deep_link: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        match arg.as_str() {
            "-h" | "--help" => return Ok(CliAction::Help),
            "-V" | "--version" => return Ok(CliAction::Version),
            "-w" | "--wait" => wait = true,
            "-n" | "--new-window" => new_window = true,
            "--open" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--open requires a path argument.".to_string())?;
                open_target = Some(val.clone());
                i += 1;
            }
            "--diff" => {
                let left = args
                    .get(i + 1)
                    .ok_or_else(|| "--diff requires <left> and <right> paths.".to_string())?;
                let right = args
                    .get(i + 2)
                    .ok_or_else(|| "--diff requires <left> and <right> paths.".to_string())?;
                diff_pair = Some((left.clone(), right.clone()));
                i += 2;
            }
            "--title" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--title requires a value.".to_string())?;
                diff_title = Some(val.clone());
                i += 1;
            }
            "--layout" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--layout requires a mode.".to_string())?;
                layout = Some(validate_layout(val)?.to_string());
                i += 1;
            }
            "--profile" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--profile requires a profile id.".to_string())?;
                profile = Some(val.clone());
                i += 1;
            }
            "--url" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| "--url requires a byndery:// URL.".to_string())?;
                deep_link = Some(val.clone());
                i += 1;
            }
            "--" => {
                if let Some(rest) = args.get(i + 1) {
                    open_target = Some(rest.clone());
                }
                break;
            }
            s if s.starts_with("--open=") => {
                open_target = Some(s["--open=".len()..].to_string());
            }
            s if s.starts_with("--title=") => {
                diff_title = Some(s["--title=".len()..].to_string());
            }
            s if s.starts_with("--layout=") => {
                let val = &s["--layout=".len()..];
                layout = Some(validate_layout(val)?.to_string());
            }
            s if s.starts_with("--profile=") => {
                profile = Some(s["--profile=".len()..].to_string());
            }
            s if s.starts_with("--url=") => {
                deep_link = Some(s["--url=".len()..].to_string());
            }
            s if s.starts_with('-') => {
                return Err(format!("Unknown option '{s}'."));
            }
            positional => {
                if open_target.is_some() {
                    return Err(format!("Unexpected extra positional argument '{positional}'."));
                }
                open_target = Some(positional.to_string());
            }
        }
        i += 1;
    }

    if let Some(url) = deep_link {
        if wait {
            return Err("--wait requires a file path or --diff <left> <right> target.".to_string());
        }
        return Ok(CliAction::Control {
            request: CtlRequest::DeepLink { url },
            wait: false,
        });
    }

    if let Some((left_raw, right_raw)) = diff_pair {
        let left = resolve_against_cwd(&left_raw, cwd);
        let right = resolve_against_cwd(&right_raw, cwd);
        return Ok(CliAction::Control {
            request: CtlRequest::Diff {
                left,
                right,
                title: diff_title,
                wait,
            },
            wait,
        });
    }

    if let Some(target) = open_target {
        let literal_abs = resolve_against_cwd(&target, cwd);
        let (abs_path, line, col) = if Path::new(&literal_abs).is_file() || Path::new(&literal_abs).is_dir() {
            (literal_abs, None, None)
        } else {
            let (raw_path, line, col) = parse_file_location(&target);
            if wait && raw_path.trim().is_empty() {
                return Err("--wait requires a file path or --diff <left> <right> target.".to_string());
            }
            (resolve_against_cwd(&raw_path, cwd), line, col)
        };
        return Ok(CliAction::Control {
            request: CtlRequest::Open {
                path: abs_path,
                line,
                col,
                layout,
                profile,
                new_window,
                wait,
                cwd: Some(cwd.to_string_lossy().into_owned()),
            },
            wait,
        });
    }

    if wait {
        return Err("--wait requires a file path or --diff <left> <right> target.".to_string());
    }

    // Flags without an explicit file target (e.g. `--layout reader`, `--new-window --profile pwsh`).
    Ok(CliAction::Control {
        request: CtlRequest::Open {
            path: String::new(),
            line: None,
            col: None,
            layout,
            profile,
            new_window,
            wait: false,
            cwd: Some(cwd.to_string_lossy().into_owned()),
        },
        wait: false,
    })
}

fn validate_layout(layout: &str) -> Result<&'static str, String> {
    match layout {
        "workspace" | "companion" => Ok("workspace"),
        "terminal" => Ok("terminal"),
        "reader" => Ok("reader"),
        other => Err(format!(
            "Invalid layout '{other}'; expected workspace, terminal, or reader."
        )),
    }
}

/// Parses `path[:line[:col]]`, preserving Windows drive prefixes like `C:\foo\bar.ts:12:5`.
fn parse_file_location(input: &str) -> (String, Option<u32>, Option<u32>) {
    if let Some((rest1, n1)) = peel_trailing_u32(input) {
        if let Some((rest2, n2)) = peel_trailing_u32(rest1) {
            return (rest2.to_string(), Some(n2), Some(n1));
        }
        return (rest1.to_string(), Some(n1), None);
    }
    (input.to_string(), None, None)
}

fn peel_trailing_u32(s: &str) -> Option<(&str, u32)> {
    let idx = s.rfind(':')?;
    if idx == 0 || (idx == 1 && s.as_bytes()[0].is_ascii_alphabetic()) {
        return None;
    }
    let tail = &s[idx + 1..];
    if tail.is_empty() || !tail.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let val = tail.parse::<u32>().ok()?;
    Some((&s[..idx], val))
}

fn is_windows_abs(p: &str) -> bool {
    let b = p.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
        || p.starts_with(r"\\")
}

fn resolve_against_cwd(path: &str, cwd: &Path) -> String {
    if path.is_empty() || Path::new(path).is_absolute() || is_windows_abs(path) || path.starts_with('/') {
        return path.to_string();
    }
    let cwd_s = cwd.to_string_lossy();
    if cwd_s.starts_with('/') && !cwd_s.contains('\\') {
        let base = cwd_s.trim_end_matches('/');
        let rel = path.trim_start_matches("./");
        return format!("{base}/{rel}");
    }
    cwd.join(path).to_string_lossy().into_owned()
}

// ---------------------------------------------------------------------------
// Control IPC Client (Unix Domain Socket / Windows Named Pipe + Auto-Spawn)
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn current_uid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: `geteuid` is an infallible, thread-safe POSIX syscall wrapper.
    unsafe { geteuid() }
}

#[cfg(windows)]
fn pipe_user_segment(raw: &str) -> String {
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

#[cfg(windows)]
fn sanitized_user() -> String {
    let raw = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .or_else(|_| std::env::var("LOGNAME"))
        .unwrap_or_default();
    pipe_user_segment(&raw)
}

#[cfg(unix)]
fn control_socket_path() -> PathBuf {
    if let Ok(explicit) = std::env::var("BYNDERY_CTL_SOCKET") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("byndery").join("ctl.sock");
        }
    }
    PathBuf::from(format!("/tmp/byndery-{}/ctl.sock", current_uid()))
}

#[cfg(windows)]
fn control_pipe_name() -> String {
    if let Ok(explicit) = std::env::var("BYNDERY_CTL_PIPE") {
        if !explicit.trim().is_empty() {
            return explicit;
        }
    }
    format!(r"\\.\pipe\byndery-ctl-{}", sanitized_user())
}

fn mcp_discovery_path() -> PathBuf {
    if let Ok(explicit) = std::env::var("BYNDERY_MCP_FILE") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    dirs::config_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("byndery")
        .join("mcp.json")
}

fn sibling_gui_binary() -> PathBuf {
    let bin_name = if cfg!(windows) { "byndery.exe" } else { "byndery" };
    if let Ok(exe) = std::env::current_exe() {
        // Avoid `std::fs::canonicalize` on Windows so we never introduce a `\\?\` verbatim prefix.
        #[cfg(windows)]
        let resolved = {
            let s = exe.to_string_lossy();
            if let Some(stripped) = s.strip_prefix(r"\\?\") {
                PathBuf::from(stripped)
            } else {
                exe
            }
        };
        #[cfg(not(windows))]
        let resolved = std::fs::canonicalize(&exe).unwrap_or(exe);
        if let Some(dir) = resolved.parent() {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from(bin_name)
}

fn spawn_gui_detached() -> Result<(), String> {
    let bin = sibling_gui_binary();
    let mut cmd = Command::new(&bin);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }

    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to start '{}': {e}", bin.display()))
}

#[cfg(unix)]
async fn connect_ctl_once(path: &Path) -> std::io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(path).await
}

#[cfg(windows)]
async fn connect_ctl_once(
    pipe: &str,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    ClientOptions::new().open(pipe)
}

async fn run_control_request(request: CtlRequest, wait: bool) -> Result<(), String> {
    #[cfg(unix)]
    {
        let sock = control_socket_path();
        let stream = match connect_ctl_once(&sock).await {
            Ok(s) => s,
            Err(_) => {
                spawn_gui_detached()?;
                let deadline = Instant::now() + CONNECT_RETRY_TIMEOUT;
                loop {
                    tokio::time::sleep(CONNECT_RETRY_INTERVAL).await;
                    if let Ok(s) = connect_ctl_once(&sock).await {
                        break s;
                    }
                    if Instant::now() >= deadline {
                        return Err(format!(
                            "Timed out waiting for Byndery control socket '{}'.",
                            sock.display()
                        ));
                    }
                }
            }
        };
        send_and_await_ctl(stream, &request, wait).await
    }

    #[cfg(windows)]
    {
        const ERROR_ACCESS_DENIED: i32 = 5;
        const ERROR_PIPE_BUSY: i32 = 231;

        let pipe = control_pipe_name();
        let stream = match connect_ctl_once(&pipe).await {
            Ok(s) => s,
            Err(first_err) => {
                if first_err.raw_os_error() == Some(ERROR_ACCESS_DENIED) {
                    return Err(format!(
                        "Access denied connecting to Byndery control pipe '{pipe}' (is Byndery running under another account?)."
                    ));
                }
                // ERROR_PIPE_BUSY (231) means GUI is already running; otherwise spawn it.
                if first_err.raw_os_error() != Some(ERROR_PIPE_BUSY) {
                    spawn_gui_detached()?;
                }
                let deadline = Instant::now() + CONNECT_RETRY_TIMEOUT;
                loop {
                    tokio::time::sleep(CONNECT_RETRY_INTERVAL).await;
                    match connect_ctl_once(&pipe).await {
                        Ok(s) => break s,
                        Err(err) if err.raw_os_error() == Some(ERROR_ACCESS_DENIED) => {
                            return Err(format!(
                                "Access denied connecting to Byndery control pipe '{pipe}'."
                            ));
                        }
                        Err(_) => {}
                    }
                    if Instant::now() >= deadline {
                        return Err(format!(
                            "Timed out waiting for Byndery control pipe '{pipe}'."
                        ));
                    }
                }
            }
        };
        send_and_await_ctl(stream, &request, wait).await
    }
}

async fn send_and_await_ctl<S>(stream: S, request: &CtlRequest, wait: bool) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (rd, mut wr) = tokio::io::split(stream);
    let mut reader = BufReader::new(rd);

    let mut payload = serde_json::to_string(request)
        .map_err(|e| format!("Failed to encode control request: {e}"))?;
    payload.push('\n');
    wr.write_all(payload.as_bytes())
        .await
        .map_err(|e| format!("Failed to send control request: {e}"))?;
    wr.flush()
        .await
        .map_err(|e| format!("Failed to flush control request: {e}"))?;

    let mut ack_line = String::new();
    let n = reader
        .read_line(&mut ack_line)
        .await
        .map_err(|e| format!("Failed to read response from Byndery: {e}"))?;
    if n == 0 {
        return Err("Byndery closed the control connection before acknowledging.".to_string());
    }
    let ack: CtlResponse = serde_json::from_str(ack_line.trim())
        .map_err(|e| format!("Invalid control response from Byndery: {e}"))?;
    if !ack.ok {
        return Err(ack
            .error
            .unwrap_or_else(|| "Byndery rejected the request.".to_string()));
    }

    if wait && ack.closed != Some(true) {
        loop {
            let mut next_line = String::new();
            let read_n = reader
                .read_line(&mut next_line)
                .await
                .map_err(|e| format!("Connection error while waiting for tab close: {e}"))?;
            if read_n == 0 {
                // Server exited cleanly; unblock the caller.
                break;
            }
            if let Ok(msg) = serde_json::from_str::<CtlResponse>(next_line.trim()) {
                if msg.closed == Some(true) || !msg.ok {
                    break;
                }
            }
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Headless Stdio MCP Proxy (`byndery-cli mcp`)
// ---------------------------------------------------------------------------

async fn run_mcp_stdio_proxy() -> Result<(), String> {
    let disc_path = mcp_discovery_path();
    let mut discovery = load_or_launch_mcp_discovery(&disc_path).await?;

    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    proxy_stdio_loop(&mut reader, &mut writer, &disc_path, &mut discovery).await
}

async fn load_or_launch_mcp_discovery(path: &Path) -> Result<McpDiscovery, String> {
    if let Some(d) = read_mcp_discovery(path) {
        if TcpStream::connect(("127.0.0.1", d.port)).await.is_ok() {
            return Ok(d);
        }
    }

    // GUI not running yet — spawn sibling `byndery` and wait up to 5s for mcp.json.
    let _ = spawn_gui_detached();
    let deadline = Instant::now() + CONNECT_RETRY_TIMEOUT;
    loop {
        if let Some(d) = read_mcp_discovery(path) {
            if TcpStream::connect(("127.0.0.1", d.port)).await.is_ok() {
                return Ok(d);
            }
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "Could not reach Byndery MCP server (expected '{}'). Ensure Byndery is running and MCP server is enabled in Settings > Integrations.",
                path.display()
            ));
        }
        tokio::time::sleep(CONNECT_RETRY_INTERVAL).await;
    }
}

fn read_mcp_discovery(path: &Path) -> Option<McpDiscovery> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn emit_jsonrpc_error<W: std::io::Write>(
    output: &mut W,
    req_line: &str,
    code: i32,
    message: String,
) -> Result<(), String> {
    if let Ok(req_val) = serde_json::from_str::<serde_json::Value>(req_line) {
        if let Some(id) = req_val.get("id").cloned() {
            let err_resp = serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": code, "message": message }
            });
            let mut s = err_resp.to_string();
            s.push('\n');
            output
                .write_all(s.as_bytes())
                .map_err(|w| format!("Failed to write stdout: {w}"))?;
            output
                .flush()
                .map_err(|w| format!("Failed to flush stdout: {w}"))?;
        }
    }
    Ok(())
}

fn should_retry_mcp(res: &Result<SimpleHttpResponse, String>) -> bool {
    match res {
        Err(_) => true,
        Ok(resp) => resp.status == 401,
    }
}

async fn proxy_stdio_loop<R, W>(
    input: &mut R,
    output: &mut W,
    disc_path: &Path,
    discovery: &mut McpDiscovery,
) -> Result<(), String>
where
    R: std::io::BufRead,
    W: std::io::Write,
{
    let mut line = String::new();
    loop {
        line.clear();
        let n = input
            .read_line(&mut line)
            .map_err(|e| format!("Failed to read stdin: {e}"))?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let first = post_mcp_http(discovery.port, &discovery.token, trimmed.as_bytes()).await;
        let final_res = if should_retry_mcp(&first) {
            // Re-read discovery once in case Byndery restarted with a new port or Bearer token.
            if let Some(refreshed) = read_mcp_discovery(disc_path) {
                *discovery = refreshed;
            }
            post_mcp_http(discovery.port, &discovery.token, trimmed.as_bytes()).await
        } else {
            first
        };

        match final_res {
            Ok(resp) if resp.status == 202 => {
                // Notifications return 202 Accepted with an empty body; do not emit blank lines.
                continue;
            }
            Ok(resp) if (200..300).contains(&resp.status) => {
                if resp.body.is_empty() {
                    continue;
                }
                let mut out_bytes = resp.body;
                if !out_bytes.ends_with(b"\n") {
                    out_bytes.push(b'\n');
                }
                output
                    .write_all(&out_bytes)
                    .map_err(|e| format!("Failed to write stdout: {e}"))?;
                output
                    .flush()
                    .map_err(|e| format!("Failed to flush stdout: {e}"))?;
            }
            Ok(resp) => {
                let already_jsonrpc = serde_json::from_slice::<serde_json::Value>(&resp.body)
                    .ok()
                    .is_some_and(|v| {
                        v.get("jsonrpc") == Some(&serde_json::json!("2.0"))
                            && v.get("error").is_some()
                    });
                if already_jsonrpc {
                    let mut out_bytes = resp.body;
                    if !out_bytes.ends_with(b"\n") {
                        out_bytes.push(b'\n');
                    }
                    output
                        .write_all(&out_bytes)
                        .map_err(|e| format!("Failed to write stdout: {e}"))?;
                    output
                        .flush()
                        .map_err(|e| format!("Failed to flush stdout: {e}"))?;
                } else {
                    let detail = String::from_utf8_lossy(&resp.body).trim().to_string();
                    let msg = if detail.is_empty() {
                        format!("Byndery MCP HTTP error {}", resp.status)
                    } else {
                        format!("Byndery MCP HTTP {}: {detail}", resp.status)
                    };
                    emit_jsonrpc_error(output, trimmed, -32000, msg)?;
                }
            }
            Err(e) => {
                emit_jsonrpc_error(
                    output,
                    trimmed,
                    -32000,
                    format!("Byndery MCP unreachable: {e}"),
                )?;
            }
        }
    }
    Ok(())
}

struct SimpleHttpResponse {
    status: u16,
    body: Vec<u8>,
}

const MCP_HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MCP_HTTP_IO_TIMEOUT: Duration = Duration::from_secs(30);

async fn post_mcp_http(port: u16, token: &str, body: &[u8]) -> Result<SimpleHttpResponse, String> {
    let mut stream = tokio::time::timeout(
        MCP_HTTP_CONNECT_TIMEOUT,
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .map_err(|_| format!("connect 127.0.0.1:{port}: timed out"))?
    .map_err(|e| format!("connect 127.0.0.1:{port}: {e}"))?;

    let head = format!(
        "POST /mcp HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Authorization: Bearer {token}\r\n\
         Content-Type: application/json\r\n\
         Accept: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         \r\n",
        body.len()
    );
    tokio::time::timeout(MCP_HTTP_IO_TIMEOUT, async {
        stream
            .write_all(head.as_bytes())
            .await
            .map_err(|e| format!("write headers: {e}"))?;
        stream
            .write_all(body)
            .await
            .map_err(|e| format!("write body: {e}"))?;
        stream
            .flush()
            .await
            .map_err(|e| format!("flush request: {e}"))?;

        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = stream
                .read(&mut buf)
                .await
                .map_err(|e| format!("read response: {e}"))?;
            if n == 0 {
                break;
            }
            if raw.len() + n > MAX_HTTP_RESPONSE_BYTES {
                return Err("MCP HTTP response exceeded size limit".to_string());
            }
            raw.extend_from_slice(&buf[..n]);
        }
        Ok::<Vec<u8>, String>(raw)
    })
    .await
    .map_err(|_| format!("request to 127.0.0.1:{port} timed out"))?
    .and_then(|raw| {
        let split_pos = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or_else(|| "Malformed HTTP response from Byndery MCP server".to_string())?;
        let head_str = std::str::from_utf8(&raw[..split_pos])
            .map_err(|_| "Invalid UTF-8 in HTTP response headers".to_string())?;
        let status: u16 = head_str
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| "Missing HTTP status code".to_string())?;

        let resp_body = raw[split_pos + 4..].to_vec();
        Ok(SimpleHttpResponse {
            status,
            body: resp_body,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_positional_and_windows_file_locations() {
        let cwd = Path::new("/work/project");
        let a = parse_args(&["src/app.ts:42:9".into(), "--wait".into()], cwd).unwrap();
        assert_eq!(
            a,
            CliAction::Control {
                request: CtlRequest::Open {
                    path: "/work/project/src/app.ts".into(),
                    line: Some(42),
                    col: Some(9),
                    layout: None,
                    profile: None,
                    new_window: false,
                    wait: true,
                    cwd: Some("/work/project".into()),
                },
                wait: true,
            }
        );

        let win = parse_args(&[r"C:\foo\bar.ts:12:5".into()], cwd).unwrap();
        assert_eq!(
            win,
            CliAction::Control {
                request: CtlRequest::Open {
                    path: r"C:\foo\bar.ts".into(),
                    line: Some(12),
                    col: Some(5),
                    layout: None,
                    profile: None,
                    new_window: false,
                    wait: false,
                    cwd: Some("/work/project".into()),
                },
                wait: false,
            }
        );
    }

    #[test]
    fn parses_diff_layout_profile_url_and_mcp_subcommand() {
        let cwd = Path::new("/repo");
        assert_eq!(parse_args(&["mcp".into()], cwd).unwrap(), CliAction::McpProxy);

        let diff = parse_args(
            &[
                "--diff".into(),
                "a.rs".into(),
                "/tmp/b.rs".into(),
                "--title".into(),
                "Review".into(),
                "-w".into(),
            ],
            cwd,
        )
        .unwrap();
        assert_eq!(
            diff,
            CliAction::Control {
                request: CtlRequest::Diff {
                    left: "/repo/a.rs".into(),
                    right: "/tmp/b.rs".into(),
                    title: Some("Review".into()),
                    wait: true,
                },
                wait: true,
            }
        );

        let layout = parse_args(
            &[
                "--layout".into(),
                "reader".into(),
                "--profile".into(),
                "pwsh".into(),
                "-n".into(),
            ],
            cwd,
        )
        .unwrap();
        assert_eq!(
            layout,
            CliAction::Control {
                request: CtlRequest::Open {
                    path: String::new(),
                    line: None,
                    col: None,
                    layout: Some("reader".into()),
                    profile: Some("pwsh".into()),
                    new_window: true,
                    wait: false,
                    cwd: Some("/repo".into()),
                },
                wait: false,
            }
        );

        // Legacy `--layout companion` migrates gracefully to `workspace`.
        let legacy_layout = parse_args(&["--layout".into(), "companion".into()], cwd).unwrap();
        assert_eq!(
            legacy_layout,
            CliAction::Control {
                request: CtlRequest::Open {
                    path: String::new(),
                    line: None,
                    col: None,
                    layout: Some("workspace".into()),
                    profile: None,
                    new_window: false,
                    wait: false,
                    cwd: Some("/repo".into()),
                },
                wait: false,
            }
        );

        let url = parse_args(&["--url".into(), "byndery://focus?workspace=/repo".into()], cwd)
            .unwrap();
        assert_eq!(
            url,
            CliAction::Control {
                request: CtlRequest::DeepLink {
                    url: "byndery://focus?workspace=/repo".into(),
                },
                wait: false,
            }
        );

        assert!(parse_args(&["--layout".into(), "bogus".into()], cwd).is_err());
    }

    #[tokio::test]
    async fn stdio_mcp_proxy_forwards_jsonrpc_and_skips_202_notifications() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = "secret-proxy-token".to_string();

        let expected_auth = format!("authorization: bearer {token}");
        let server_task = tokio::spawn(async move {
            // Expect 2 requests: initialize (200) and notifications/initialized (202).
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                assert!(req.to_ascii_lowercase().contains(&expected_auth));
                let body = req.split_once("\r\n\r\n").unwrap().1;
                let v: serde_json::Value = serde_json::from_str(body).unwrap();
                if v["method"] == "initialize" {
                    let resp_body =
                        r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    let resp =
                        "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let stdin_data = concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "\n"
        );
        let mut reader = std::io::Cursor::new(stdin_data.as_bytes().to_vec());
        let mut out_buf: Vec<u8> = Vec::new();
        let mut disc = McpDiscovery {
            port,
            token,
            pid: std::process::id(),
        };

        proxy_stdio_loop(&mut reader, &mut out_buf, Path::new("/nonexistent"), &mut disc)
            .await
            .unwrap();
        server_task.await.unwrap();

        let out_str = String::from_utf8(out_buf).unwrap();
        let lines: Vec<&str> = out_str.lines().collect();
        assert_eq!(lines.len(), 1);
        let parsed: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(parsed["id"], 1);
        assert_eq!(parsed["result"]["protocolVersion"], "2025-03-26");
    }

    #[test]
    fn wait_without_file_or_diff_target_returns_error() {
        let cwd = Path::new("/repo");
        assert!(parse_args(&["--wait".into()], cwd).is_err());
        assert!(parse_args(&["-w".into()], cwd).is_err());
        assert!(parse_args(&["--layout".into(), "reader".into(), "--wait".into()], cwd).is_err());
        assert!(parse_args(
            &["--url".into(), "byndery://focus".into(), "--wait".into()],
            cwd
        )
        .is_err());
    }

    #[tokio::test]
    async fn stdio_mcp_proxy_retries_on_401_and_emits_jsonrpc_error_on_final_failure() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let fresh_token = "fresh-token-after-restart".to_string();

        let disc_path = std::env::temp_dir().join(format!(
            "byndery-cli-mcp-disc-{}.json",
            std::process::id()
        ));
        std::fs::write(
            &disc_path,
            serde_json::json!({
                "port": port,
                "token": fresh_token,
                "pid": std::process::id()
            })
            .to_string(),
        )
        .unwrap();

        let expected_auth = format!("authorization: bearer {fresh_token}");
        let server_task = tokio::spawn(async move {
            // Request 1a: stale token -> 401
            // Request 1b: refreshed token -> 200 OK
            // Request 2a & 2b: server rejects with 401 both times -> client emits JSON-RPC -32000
            for idx in 0..4 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                if idx == 1 && req.contains(&expected_auth) {
                    let resp_body = r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true}}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    let resp_body = r#"{"error":"Unauthorized"}"#;
                    let resp = format!(
                        "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let stdin_data = concat!(
            r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":8,"method":"ping"}"#,
            "\n"
        );
        let mut reader = std::io::Cursor::new(stdin_data.as_bytes().to_vec());
        let mut out_buf: Vec<u8> = Vec::new();
        let mut disc = McpDiscovery {
            port,
            token: "stale-token".into(),
            pid: std::process::id(),
        };

        proxy_stdio_loop(&mut reader, &mut out_buf, &disc_path, &mut disc)
            .await
            .unwrap();
        server_task.await.unwrap();
        let _ = std::fs::remove_file(&disc_path);

        let out_str = String::from_utf8(out_buf).unwrap();
        let lines: Vec<&str> = out_str.lines().collect();
        assert_eq!(lines.len(), 2);

        // First line recovered cleanly after refreshing mcp.json.
        let r1: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(r1["jsonrpc"], "2.0");
        assert_eq!(r1["id"], 7);
        assert_eq!(r1["result"]["ok"], true);
        assert_eq!(disc.token, fresh_token);

        // Second line failed after retry -> emitted valid JSON-RPC 2.0 error (-32000), NOT raw HTTP JSON.
        let r2: serde_json::Value = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(r2["jsonrpc"], "2.0");
        assert_eq!(r2["id"], 8);
        assert_eq!(r2["error"]["code"], -32000);
        assert!(r2["error"]["message"].as_str().unwrap().contains("401"));
    }
}
