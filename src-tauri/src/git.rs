//! Structured Git backend for the file tree, Source Control panel, diff/blame
//! views, hunk staging, branching, history, stashes, and Agent Changes review.

use crate::paths::{local_dir, native, normalize, normalize_path};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const LOCAL_TIMEOUT: Duration = Duration::from_secs(15);
const NETWORK_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_SHOW_BYTES: usize = 8 * 1024 * 1024;
const MAX_BLAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_BLAME_LINES: usize = 10_000;
const MAX_UNTRACKED_ENTRIES: usize = 2_000;
const MAX_UNTRACKED_STAT_FILES: usize = 200;
const MAX_UNTRACKED_STAT_BYTES: u64 = 512 * 1024;
const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileEntry {
    pub path: String,
    pub rel_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orig_path: Option<String>,
    pub index_status: String,
    pub worktree_status: String,
    pub code: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflicted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_added: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged_removed: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unstaged_added: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unstaged_removed: Option<usize>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitState {
    pub root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_dir: Option<String>,
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_oid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    #[serde(default)]
    pub unborn: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    pub files: BTreeMap<String, String>,
    #[serde(default)]
    pub entries: Vec<GitFileEntry>,
    pub ignored: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchInfo {
    pub name: String,
    pub remote: bool,
    pub current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub oid: String,
    pub subject: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitInfo {
    pub oid: String,
    pub short_oid: String,
    pub parents: Vec<String>,
    pub refs: Vec<String>,
    pub author: String,
    pub email: String,
    pub timestamp: i64,
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orig_path: Option<String>,
    pub status: String,
    pub added: usize,
    pub removed: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStashEntry {
    pub ref_name: String,
    pub index: usize,
    pub branch: String,
    pub message: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameLine {
    pub line: usize,
    pub oid: String,
    pub author: String,
    pub timestamp: i64,
    pub summary: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffLineMarker {
    pub line: usize,
    pub kind: String,
}

// ---------------------------------------------------------------------------
// Git executable discovery (cached, UNC/SMB-safe)
// ---------------------------------------------------------------------------

static GIT_EXE_CACHE: OnceLock<Mutex<HashMap<Option<PathBuf>, PathBuf>>> = OnceLock::new();

fn git_exe_cache() -> &'static Mutex<HashMap<Option<PathBuf>, PathBuf>> {
    GIT_EXE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_unc_path_entry(dir: &Path) -> bool {
    let s = dir.to_string_lossy();
    s.starts_with(r"\\") || s.starts_with("//")
}

fn find_on_path_var(path_var: Option<&std::ffi::OsStr>, bin: &str) -> Option<PathBuf> {
    let path_var = path_var?;
    for dir in std::env::split_paths(path_var) {
        if dir.as_os_str().is_empty() || is_unc_path_entry(&dir) {
            continue;
        }
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn git_executable_with_path(path_var: Option<&std::ffi::OsStr>, msys_dir: Option<&Path>) -> PathBuf {
    let bin_name = if cfg!(windows) { "git.exe" } else { "git" };
    if let Some(p) = find_on_path_var(path_var, bin_name) {
        return p;
    }
    if let Some(msys) = msys_dir {
        let candidate = msys.join("usr").join("bin").join(bin_name);
        if candidate.is_file() {
            return candidate;
        }
    }
    #[cfg(windows)]
    {
        let local = local_dir();
        let mut candidates = vec![
            local.join("packs").join("msys2-zsh").join("usr").join("bin").join("git.exe"),
            local.join("msys64").join("usr").join("bin").join("git.exe"),
            PathBuf::from(r"C:\msys64\usr\bin\git.exe"),
        ];
        for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
            if let Some(base) = std::env::var_os(key).map(PathBuf::from) {
                candidates.push(base.join("Git").join("cmd").join("git.exe"));
                candidates.push(base.join("Git").join("bin").join("git.exe"));
            }
        }
        if let Some(base) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            candidates.push(base.join("Programs").join("Git").join("cmd").join("git.exe"));
        }
        for c in candidates {
            if c.is_file() {
                return c;
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = local_dir;
    }
    PathBuf::from("git")
}

/// Clears the cached git executable paths (e.g. after installing/uninstalling packs).
#[allow(dead_code)]
pub fn invalidate_git_executable_cache() {
    if let Ok(mut guard) = git_exe_cache().lock() {
        guard.clear();
    }
}

/// Resolves the `git` binary (cached per `msys_dir`): prefers system `PATH`
/// (skipping UNC/SMB entries), then an explicit or installed MSYS2 pack
/// (`<local>/packs/msys2-zsh/usr/bin/git.exe`), then common Windows Git / MSYS2
/// installs, falling back to `"git"`.
pub fn git_executable(msys_dir: Option<&Path>) -> PathBuf {
    let key = msys_dir.map(Path::to_path_buf);
    let bin_name = if cfg!(windows) { "git.exe" } else { "git" };
    if let Ok(guard) = git_exe_cache().lock() {
        if let Some(cached) = guard.get(&key) {
            // If we cached bare `"git"` fallback and MSYS2 pack was later installed, refresh.
            let msys_appeared = cached.as_os_str() == "git"
                && msys_dir.is_some_and(|m| m.join("usr").join("bin").join(bin_name).is_file());
            if !msys_appeared {
                return cached.clone();
            }
        }
    }
    let resolved = git_executable_with_path(std::env::var_os("PATH").as_deref(), msys_dir);
    if let Ok(mut guard) = git_exe_cache().lock() {
        guard.insert(key, resolved.clone());
    }
    resolved
}

// ---------------------------------------------------------------------------
// Hardened subprocess runner (env, timeout, stdout cap, stdin)
// ---------------------------------------------------------------------------

struct RunOpts<'a> {
    readonly: bool,
    timeout: Duration,
    stdin_data: Option<&'a [u8]>,
    max_stdout: Option<usize>,
    extra_env: &'a [(&'a str, &'a str)],
}

impl<'a> RunOpts<'a> {
    fn readonly() -> Self {
        Self {
            readonly: true,
            timeout: LOCAL_TIMEOUT,
            stdin_data: None,
            max_stdout: None,
            extra_env: &[],
        }
    }

    fn mutate() -> Self {
        Self {
            readonly: false,
            timeout: LOCAL_TIMEOUT,
            stdin_data: None,
            max_stdout: None,
            extra_env: &[],
        }
    }

    fn network() -> Self {
        Self {
            readonly: false,
            timeout: NETWORK_TIMEOUT,
            stdin_data: None,
            max_stdout: None,
            extra_env: &[],
        }
    }
}

struct GitOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

enum GitExecError {
    Spawn(String),
    TimedOut(Duration),
    OutputTooLarge,
}

impl GitExecError {
    fn message(&self) -> String {
        match self {
            GitExecError::Spawn(msg) => format!("Failed to run git: {msg}"),
            GitExecError::TimedOut(d) => format!("git command timed out after {}s", d.as_secs()),
            GitExecError::OutputTooLarge => "git output exceeded size limit".to_string(),
        }
    }
}

fn format_git_failure(out: &GitOutput) -> String {
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !stderr.is_empty() && !stdout.is_empty() && stdout.contains("CONFLICT") && !stderr.contains("CONFLICT") {
        format!("{stderr}\n{stdout}")
    } else if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("git exited with status {}", out.status)
    }
}

fn run_git_raw(
    cwd: &str,
    args: &[&str],
    msys_dir: Option<&Path>,
    opts: RunOpts<'_>,
) -> Result<GitOutput, GitExecError> {
    let mut cmd = Command::new(git_executable(msys_dir));
    if opts.readonly {
        cmd.arg("--no-optional-locks");
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
        cmd.env("LC_ALL", "C");
    } else {
        // Preserve user LC_CTYPE/UTF-8 so pre-commit / pre-push hooks do not crash on non-ASCII.
        cmd.env("LC_MESSAGES", "C");
    }
    cmd.args(args)
        .current_dir(native(cwd))
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if opts.stdin_data.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    for (k, v) in opts.extra_env {
        cmd.env(k, v);
    }
    crate::shell::quiet(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| GitExecError::Spawn(e.to_string()))?;

    if let Some(data) = opts.stdin_data {
        if let Some(mut stdin) = child.stdin.take() {
            let owned = data.to_vec();
            std::thread::spawn(move || {
                let _ = stdin.write_all(&owned);
            });
        }
    }

    let exceeded = Arc::new(AtomicBool::new(false));
    let exceeded_reader = Arc::clone(&exceeded);
    let max_stdout = opts.max_stdout;

    let mut stdout_pipe = child.stdout.take();
    let (out_tx, out_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout_pipe {
            if let Some(limit) = max_stdout {
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            if buf.len().saturating_add(n) > limit {
                                exceeded_reader.store(true, Ordering::Relaxed);
                                break;
                            }
                            buf.extend_from_slice(&chunk[..n]);
                        }
                        Err(_) => break,
                    }
                }
            } else {
                let _ = pipe.read_to_end(&mut buf);
            }
        }
        let _ = out_tx.send(buf);
    });

    let mut stderr_pipe = child.stderr.take();
    let (err_tx, err_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stderr_pipe {
            let mut chunk = [0u8; 4096];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if buf.len() < 256 * 1024 {
                            let take = n.min(256 * 1024 - buf.len());
                            buf.extend_from_slice(&chunk[..take]);
                        }
                    }
                    Err(_) => break,
                }
            }
        }
        let _ = err_tx.send(buf);
    });

    let deadline = Instant::now() + opts.timeout;
    let mut poll_iter: u32 = 0;
    loop {
        if exceeded.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(GitExecError::OutputTooLarge);
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let drain = deadline
                    .saturating_duration_since(Instant::now())
                    .max(Duration::from_secs(5));
                let stdout = out_rx
                    .recv_timeout(drain)
                    .map_err(|_| GitExecError::TimedOut(opts.timeout))?;
                let err_drain = deadline
                    .saturating_duration_since(Instant::now())
                    .max(Duration::from_secs(2));
                let stderr = err_rx.recv_timeout(err_drain).unwrap_or_default();
                if exceeded.load(Ordering::Relaxed) {
                    return Err(GitExecError::OutputTooLarge);
                }
                return Ok(GitOutput { status, stdout, stderr });
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(GitExecError::TimedOut(opts.timeout));
                }
                let sleep_ms = if poll_iter < 10 {
                    1
                } else if poll_iter < 30 {
                    5
                } else {
                    25
                };
                poll_iter = poll_iter.saturating_add(1);
                std::thread::sleep(Duration::from_millis(sleep_ms));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(GitExecError::Spawn(e.to_string()));
            }
        }
    }
}

/// Runs a read-only `git` command with `--no-optional-locks` + `GIT_OPTIONAL_LOCKS=0`.
fn git_readonly(cwd: &str, args: &[&str], msys_dir: Option<&Path>) -> Option<String> {
    let out = run_git_raw(cwd, args, msys_dir, RunOpts::readonly()).ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Runs a read-only `git` command and returns detailed stderr/timeout errors.
fn git_readonly_result(cwd: &str, args: &[&str], msys_dir: Option<&Path>) -> Result<String, String> {
    let out = run_git_raw(cwd, args, msys_dir, RunOpts::readonly()).map_err(|e| e.message())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(format_git_failure(&out))
    }
}

/// Runs a mutating `git` command and returns stdout on success or stderr/stdout on failure.
fn git_mutate(cwd: &str, args: &[&str], msys_dir: Option<&Path>) -> Result<String, String> {
    let out = run_git_raw(cwd, args, msys_dir, RunOpts::mutate()).map_err(|e| e.message())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(format_git_failure(&out))
    }
}

fn git_mutate_with_opts(
    cwd: &str,
    args: &[&str],
    msys_dir: Option<&Path>,
    opts: RunOpts<'_>,
) -> Result<GitOutput, String> {
    let out = run_git_raw(cwd, args, msys_dir, opts).map_err(|e| e.message())?;
    if out.status.success() {
        Ok(out)
    } else {
        Err(format_git_failure(&out))
    }
}

// ---------------------------------------------------------------------------
// Path normalization & repository resolution
// ---------------------------------------------------------------------------

fn from_msys_if_windows(p: &str, is_windows: bool) -> String {
    let s = normalize(p);
    if !is_windows {
        return s;
    }
    if let Some(rest) = s.strip_prefix("/cygdrive/") {
        let b = rest.as_bytes();
        if !b.is_empty() && b[0].is_ascii_alphabetic() && (b.len() == 1 || b[1] == b'/') {
            let drive = (b[0] as char).to_ascii_uppercase();
            let tail = if b.len() > 1 { &rest[1..] } else { "/" };
            return normalize(&format!("{drive}:{tail}"));
        }
    }
    let b = s.as_bytes();
    if b.len() >= 2 && b[0] == b'/' && b[1].is_ascii_alphabetic() && (b.len() == 2 || b[2] == b'/') {
        let drive = (b[1] as char).to_ascii_uppercase();
        let tail = if b.len() > 2 { &s[2..] } else { "/" };
        return normalize(&format!("{drive}:{tail}"));
    }
    s
}

/// Normalizes paths returned by `git` (including MSYS2 `/c/...` roots on Windows).
fn normalize_git_path(p: &str) -> String {
    from_msys_if_windows(p.trim(), cfg!(windows))
}

fn join(root: &str, rel: &str) -> String {
    let r = normalize(root);
    let rel = rel.trim_start_matches('/');
    if r.ends_with('/') {
        normalize(&format!("{r}{rel}"))
    } else {
        normalize(&format!("{r}/{rel}"))
    }
}

fn empty(root: Option<String>) -> GitState {
    GitState {
        root,
        ..Default::default()
    }
}

fn parent_dir(p: &str) -> String {
    let norm = normalize(p);
    if norm == "/" {
        return "/".into();
    }
    let b = norm.as_bytes();
    if b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/' {
        return norm;
    }
    match norm.rfind('/') {
        Some(0) => "/".into(),
        Some(2) if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' => norm[..3].to_string(),
        Some(i) => norm[..i].to_string(),
        None => ".".into(),
    }
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let mut s_chars = s.char_indices();
    for pc in prefix.chars() {
        let (_, sc) = s_chars.next()?;
        if !sc.eq_ignore_ascii_case(&pc) && sc.to_lowercase().ne(pc.to_lowercase()) {
            return None;
        }
    }
    let next_byte = s_chars.next().map(|(i, _)| i).unwrap_or(s.len());
    Some(&s[next_byte..])
}

fn relative_to_root_inner(path: &str, root: &str, case_insensitive: bool) -> Option<String> {
    let p = normalize(path);
    let r = normalize(root);
    if p.is_empty() || r.is_empty() {
        return None;
    }
    let rest = if case_insensitive {
        strip_prefix_ci(&p, &r)?
    } else {
        p.strip_prefix(&r)?
    };
    let rel = if r.ends_with('/') {
        rest.trim_start_matches('/')
    } else {
        rest.strip_prefix('/')?
    };
    if rel.is_empty() {
        None
    } else {
        Some(rel.to_string())
    }
}

/// Computes `path` relative to `root` in POSIX form, handling drive roots (`C:/`),
/// Unix root (`/`), and case-insensitive prefixes on Windows.
pub fn relative_to_root(path: &str, root: &str) -> Option<String> {
    relative_to_root_inner(path, root, cfg!(windows))
}

/// Finds the nearest existing directory for `path` (falling back up the tree for deleted files).
fn existing_dir_for(path: &str) -> String {
    let mut cur = native(path);
    if cur.is_dir() {
        return normalize_path(&cur);
    }
    while let Some(parent) = cur.parent() {
        if parent.as_os_str().is_empty() {
            break;
        }
        if parent.is_dir() {
            return normalize_path(parent);
        }
        cur = parent.to_path_buf();
    }
    parent_dir(path)
}

fn is_not_a_repo_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    // Broken `.git` gitdir pointers emit `fatal: not a git repository: <target>` (without
    // `(or any`), which is a real corrupt-worktree/submodule error rather than an ordinary non-repo folder.
    let plain_not_repo =
        lower.contains("not a git repository") && (!lower.contains("not a git repository:") || lower.contains("(or any"));
    plain_not_repo
        || lower.contains("must be run in a work tree")
        || lower.contains("not in a git directory")
}

/// Resolves `(repo_root, git_dir)` for `dir`.
/// Returns `Ok(Some((root, git_dir)))` inside a repo, `Ok(None)` when simply not a repo,
/// and `Err(msg)` on real repository errors (dubious ownership, missing git, timeout).
fn resolve_repo_info(dir: &str, msys_dir: Option<&Path>) -> Result<Option<(String, String)>, String> {
    if !native(dir).is_dir() {
        return Ok(None);
    }
    let out = run_git_raw(
        dir,
        &["rev-parse", "--show-toplevel", "--absolute-git-dir"],
        msys_dir,
        RunOpts::readonly(),
    )
    .map_err(|e| e.message())?;

    if !out.status.success() {
        let err = format_git_failure(&out);
        if is_not_a_repo_error(&err) {
            return Ok(None);
        }
        return Err(err);
    }

    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut lines = stdout.lines().map(str::trim).filter(|l| !l.is_empty());
    let Some(raw_top) = lines.next() else {
        return Ok(None);
    };
    let root = normalize_git_path(raw_top);
    let git_dir = match lines.next() {
        Some(raw_gd) => {
            let norm_gd = normalize_git_path(raw_gd);
            if Path::new(&norm_gd).is_absolute()
                || (norm_gd.len() >= 2 && norm_gd.as_bytes()[1] == b':')
            {
                norm_gd
            } else {
                join(&root, &norm_gd)
            }
        }
        None => join(&root, ".git"),
    };
    Ok(Some((root, git_dir)))
}

fn resolve_repo_root(dir: &str, msys_dir: Option<&Path>) -> Result<String, String> {
    let d = existing_dir_for(dir);
    match resolve_repo_info(&d, msys_dir)? {
        Some((root, _)) => Ok(root),
        None => Err(format!("Not inside a git repository: {dir}")),
    }
}

fn resolve_repo_rel(path: &str, msys_dir: Option<&Path>) -> Option<(String, String)> {
    let p = normalize(path);
    let dir = existing_dir_for(&p);
    let top = git_readonly(&dir, &["rev-parse", "--show-toplevel"], msys_dir)?;
    let root = normalize_git_path(&top);

    if let Some(rel) = relative_to_root(&p, &root) {
        return Some((root, rel));
    }

    // Handle symlinked paths (e.g. macOS `/var` -> `/private/var`) by canonicalizing
    // either the path itself or its existing parent + file name.
    let nat = native(&p);
    if let Ok(canon) = std::fs::canonicalize(&nat) {
        if let Some(rel) = relative_to_root(&normalize_path(&canon), &root) {
            return Some((root, rel));
        }
    } else if let (Some(parent), Some(name)) = (nat.parent(), nat.file_name()) {
        if let Ok(canon_parent) = std::fs::canonicalize(parent) {
            let joined = normalize_path(&canon_parent.join(name));
            if let Some(rel) = relative_to_root(&joined, &root) {
                return Some((root, rel));
            }
        }
    }
    None
}

fn rel_for_root(repo_root: &str, path: &str) -> Option<String> {
    let p = normalize(path);
    if p.is_empty() {
        return None;
    }
    if let Some(rel) = relative_to_root(&p, repo_root) {
        return Some(rel);
    }
    let nat = native(&p);
    if let Ok(canon) = std::fs::canonicalize(&nat) {
        if let Some(rel) = relative_to_root(&normalize_path(&canon), repo_root) {
            return Some(rel);
        }
    } else if let (Some(parent), Some(name)) = (nat.parent(), nat.file_name()) {
        if let Ok(canon_parent) = std::fs::canonicalize(parent) {
            let joined = normalize_path(&canon_parent.join(name));
            if let Some(rel) = relative_to_root(&joined, repo_root) {
                return Some(rel);
            }
        }
    }
    // Accept already repo-relative POSIX paths (rejecting absolute paths and `..` traversal).
    let b = p.as_bytes();
    let has_drive = b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':';
    if !p.starts_with('/') && !has_drive {
        let trimmed = p.trim_start_matches("./");
        if !trimmed.is_empty() && !trimmed.split('/').any(|seg| seg == "..") {
            return Some(trimmed.to_string());
        }
    }
    None
}

fn has_head_commit(root: &str, msys_dir: Option<&Path>) -> bool {
    git_readonly(root, &["rev-parse", "--verify", "-q", "HEAD"], msys_dir).is_some()
}

fn validate_ref_arg(value: &str, label: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} cannot be empty"));
    }
    if trimmed.starts_with('-') {
        return Err(format!("Invalid {label}: {trimmed}"));
    }
    Ok(trimmed.to_string())
}

// ---------------------------------------------------------------------------
// Operation detection & Porcelain v2 parsing & numstat batching
// ---------------------------------------------------------------------------

/// Detects an in-progress git operation from sentinel files in `git_dir`.
fn detect_operation(git_dir: &str) -> Option<String> {
    let gd = native(git_dir);
    if gd.join("rebase-merge").exists() || gd.join("rebase-apply").exists() {
        Some("rebasing".into())
    } else if gd.join("MERGE_HEAD").is_file() {
        Some("merging".into())
    } else if gd.join("CHERRY_PICK_HEAD").is_file() {
        Some("cherry-picking".into())
    } else if gd.join("REVERT_HEAD").is_file() {
        Some("reverting".into())
    } else if gd.join("BISECT_LOG").is_file() {
        Some("bisecting".into())
    } else {
        None
    }
}

fn code(xy: &str) -> &'static str {
    if xy.contains('D') {
        "D"
    } else if xy.starts_with('A') {
        "A"
    } else if xy.contains('R') {
        "R"
    } else {
        "M"
    }
}

fn split_xy(xy: &str) -> (String, String) {
    let mut chars = xy.chars();
    let x = chars.next().unwrap_or('.');
    let y = chars.next().unwrap_or('.');
    (x.to_string(), y.to_string())
}

fn after(r: &str, n: usize) -> String {
    r.splitn(n + 1, ' ').nth(n).unwrap_or("").to_string()
}

/// Parses `git status --porcelain=v2 -z --branch` output into a structured `GitState`.
pub fn parse(root: &str, out: &str) -> GitState {
    let norm_root = normalize(root);
    let mut branch: Option<String> = None;
    let mut head_oid: Option<String> = None;
    let mut upstream: Option<String> = None;
    let mut unborn = false;
    let (mut ahead, mut behind) = (0i64, 0i64);
    let mut files = BTreeMap::new();
    let mut entries = Vec::new();
    let mut ignored = Vec::new();
    let mut untracked_count = 0usize;

    let recs: Vec<&str> = out.split('\0').collect();
    let mut i = 0;
    while i < recs.len() {
        let r = recs[i];
        if let Some(oid) = r.strip_prefix("# branch.oid ") {
            if oid == "(initial)" {
                unborn = true;
                head_oid = None;
            } else if !oid.is_empty() {
                unborn = false;
                head_oid = Some(oid.chars().take(7).collect());
            }
        } else if let Some(b) = r.strip_prefix("# branch.head ") {
            branch = if b == "(detached)" { None } else { Some(b.to_string()) };
        } else if let Some(up) = r.strip_prefix("# branch.upstream ") {
            if !up.is_empty() {
                upstream = Some(up.to_string());
            }
        } else if let Some(ab) = r.strip_prefix("# branch.ab ") {
            let mut it = ab.split(' ');
            ahead = it.next().and_then(|x| x.trim_start_matches('+').parse().ok()).unwrap_or(0);
            behind = it.next().and_then(|x| x.trim_start_matches('-').parse().ok()).unwrap_or(0);
        } else if r.starts_with("1 ") {
            let xy = r.split(' ').nth(1).unwrap_or("..");
            let (idx_st, wt_st) = split_xy(xy);
            let rel_path = after(r, 8).replace('\\', "/");
            let full = join(&norm_root, &rel_path);
            let c = code(xy).to_string();
            files.insert(full.clone(), c.clone());
            entries.push(GitFileEntry {
                path: full,
                rel_path,
                orig_path: None,
                staged: idx_st != ".",
                unstaged: wt_st != ".",
                index_status: idx_st,
                worktree_status: wt_st,
                code: c,
                untracked: false,
                conflicted: false,
                conflict_kind: None,
                added: None,
                removed: None,
                staged_added: None,
                staged_removed: None,
                unstaged_added: None,
                unstaged_removed: None,
            });
        } else if r.starts_with("2 ") {
            let xy = r.split(' ').nth(1).unwrap_or("R.");
            let (idx_st, wt_st) = split_xy(xy);
            let rel_path = after(r, 9).replace('\\', "/");
            let orig_path = recs
                .get(i + 1)
                .map(|s| s.replace('\\', "/"))
                .filter(|s| !s.is_empty());
            let full = join(&norm_root, &rel_path);
            files.insert(full.clone(), "R".to_string());
            entries.push(GitFileEntry {
                path: full,
                rel_path,
                orig_path,
                staged: idx_st != ".",
                unstaged: wt_st != ".",
                index_status: idx_st,
                worktree_status: wt_st,
                code: "R".to_string(),
                untracked: false,
                conflicted: false,
                conflict_kind: None,
                added: None,
                removed: None,
                staged_added: None,
                staged_removed: None,
                unstaged_added: None,
                unstaged_removed: None,
            });
            i += 1;
        } else if r.starts_with("u ") {
            let xy = r.split(' ').nth(1).unwrap_or("UU");
            let (idx_st, wt_st) = split_xy(xy);
            let rel_path = after(r, 10).replace('\\', "/");
            let full = join(&norm_root, &rel_path);
            files.insert(full.clone(), "C".to_string());
            entries.push(GitFileEntry {
                path: full,
                rel_path,
                orig_path: None,
                index_status: idx_st,
                worktree_status: wt_st,
                code: "C".to_string(),
                staged: false,
                unstaged: false,
                untracked: false,
                conflicted: true,
                conflict_kind: Some(xy.to_string()),
                added: None,
                removed: None,
                staged_added: None,
                staged_removed: None,
                unstaged_added: None,
                unstaged_removed: None,
            });
        } else if let Some(p) = r.strip_prefix("? ") {
            if untracked_count < MAX_UNTRACKED_ENTRIES {
                untracked_count += 1;
                let rel_path = p.replace('\\', "/").trim_end_matches('/').to_string();
                let full = join(&norm_root, &rel_path);
                files.insert(full.clone(), "U".to_string());
                entries.push(GitFileEntry {
                    path: full,
                    rel_path,
                    orig_path: None,
                    index_status: "?".to_string(),
                    worktree_status: "?".to_string(),
                    code: "U".to_string(),
                    staged: false,
                    unstaged: false,
                    untracked: true,
                    conflicted: false,
                    conflict_kind: None,
                    added: None,
                    removed: None,
                    staged_added: None,
                    staged_removed: None,
                    unstaged_added: None,
                    unstaged_removed: None,
                });
            }
        } else if let Some(p) = r.strip_prefix("! ") {
            ignored.push(join(&norm_root, p));
        }
        i += 1;
    }

    GitState {
        root: Some(norm_root),
        git_dir: None,
        branch,
        head_oid,
        upstream,
        ahead,
        behind,
        unborn,
        operation: None,
        files,
        entries,
        ignored,
        error: None,
    }
}

/// Parses `git diff --numstat -z` output into `rel_path -> (added, removed)`.
/// Binary entries (`-\t-\tpath`) are omitted so their counts stay `None`.
/// Handles the `-z` rename format (`added\tremoved\t\0old_path\0new_path\0`).
fn parse_numstat_z(out: &str) -> HashMap<String, (usize, usize)> {
    let mut map = HashMap::new();
    let recs: Vec<&str> = out.split('\0').collect();
    let mut i = 0;
    while i < recs.len() {
        let r = recs[i];
        if r.is_empty() {
            i += 1;
            continue;
        }
        let mut parts = r.splitn(3, '\t');
        let Some(a_str) = parts.next() else {
            i += 1;
            continue;
        };
        let Some(r_str) = parts.next() else {
            i += 1;
            continue;
        };
        let Some(path_part) = parts.next() else {
            i += 1;
            continue;
        };
        let rel_path = if path_part.is_empty() {
            // Rename/copy format: `added\tremoved\t\0old_path\0new_path\0`
            let new_p = recs.get(i + 2).copied().unwrap_or("");
            i += 2;
            new_p
        } else {
            path_part
        };
        if !rel_path.is_empty() {
            if let (Ok(a), Ok(d)) = (a_str.trim().parse::<usize>(), r_str.trim().parse::<usize>()) {
                let norm_rel = rel_path.replace('\\', "/");
                map.entry(norm_rel)
                    .and_modify(|(ea, ed)| {
                        *ea += a;
                        *ed += d;
                    })
                    .or_insert((a, d));
            }
        }
        i += 1;
    }
    map
}

fn count_untracked_lines(full_path: &str) -> Option<usize> {
    let p = native(full_path);
    let meta = std::fs::metadata(&p).ok()?;
    if !meta.is_file() || meta.len() > MAX_UNTRACKED_STAT_BYTES {
        return None;
    }
    let bytes = std::fs::read(&p).ok()?;
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return None;
    }
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    let text = String::from_utf8_lossy(body);
    let clean = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if clean.is_empty() {
        return Some(0);
    }
    if clean.contains('\r') {
        Some(clean.replace("\r\n", "\n").replace('\r', "\n").lines().count())
    } else {
        Some(clean.lines().count())
    }
}

fn populate_entry_stats(root: &str, entries: &mut [GitFileEntry], msys_dir: Option<&Path>) {
    let has_unstaged = entries.iter().any(|e| e.unstaged || e.conflicted);
    let has_staged = entries.iter().any(|e| e.staged);
    let has_both = entries.iter().any(|e| e.staged && (e.unstaged || e.conflicted));

    let unstaged_map = if has_unstaged {
        git_readonly(
            root,
            &["-c", "core.quotepath=false", "diff", "--numstat", "-z"],
            msys_dir,
        )
        .map(|out| parse_numstat_z(&out))
        .unwrap_or_default()
    } else {
        HashMap::new()
    };

    let staged_map = if has_staged {
        git_readonly(
            root,
            &["-c", "core.quotepath=false", "diff", "--cached", "--numstat", "-z"],
            msys_dir,
        )
        .map(|out| parse_numstat_z(&out))
        .unwrap_or_default()
    } else {
        HashMap::new()
    };

    // Only run `diff HEAD` when at least one file has both staged & unstaged edits,
    // avoiding double-counting overlapping lines with zero extra spawns in the common case.
    let head_map = if has_both {
        git_readonly(
            root,
            &["-c", "core.quotepath=false", "diff", "--numstat", "-z", "HEAD"],
            msys_dir,
        )
        .map(|out| parse_numstat_z(&out))
        .unwrap_or_default()
    } else {
        HashMap::new()
    };

    let mut untracked_counted = 0usize;
    for entry in entries.iter_mut() {
        if entry.untracked {
            if untracked_counted < MAX_UNTRACKED_STAT_FILES {
                untracked_counted += 1;
                if let Some(lines) = count_untracked_lines(&entry.path) {
                    entry.added = Some(lines);
                    entry.removed = Some(0);
                    entry.unstaged_added = Some(lines);
                    entry.unstaged_removed = Some(0);
                }
            }
            continue;
        }
        let s_stat = staged_map.get(&entry.rel_path).copied();
        let u_stat = unstaged_map.get(&entry.rel_path).copied();
        if let Some((a, d)) = s_stat {
            entry.staged_added = Some(a);
            entry.staged_removed = Some(d);
        }
        if let Some((a, d)) = u_stat {
            entry.unstaged_added = Some(a);
            entry.unstaged_removed = Some(d);
        }
        let net = if entry.staged && (entry.unstaged || entry.conflicted) {
            head_map
                .get(&entry.rel_path)
                .copied()
                .or(u_stat)
                .or(s_stat)
        } else {
            u_stat.or(s_stat)
        };
        if let Some((a, d)) = net {
            entry.added = Some(a);
            entry.removed = Some(d);
        }
    }
}

#[allow(dead_code)]
pub fn status(dir: &str) -> GitState {
    status_with_msys(dir, None)
}

pub fn status_with_msys(dir: &str, msys_dir: Option<&Path>) -> GitState {
    let (root, git_dir) = match resolve_repo_info(dir, msys_dir) {
        Ok(Some(info)) => info,
        Ok(None) => return empty(None),
        Err(err) => {
            return GitState {
                error: Some(err),
                ..Default::default()
            };
        }
    };

    let operation = detect_operation(&git_dir);

    let out = match git_readonly_result(
        &root,
        &[
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--untracked-files=all",
            "--ignored=matching",
        ],
        msys_dir,
    ) {
        Ok(s) => s,
        Err(err) => {
            return GitState {
                root: Some(root),
                git_dir: Some(git_dir),
                operation,
                error: Some(err),
                ..Default::default()
            };
        }
    };

    let mut state = parse(&root, &out);
    state.git_dir = Some(git_dir);
    state.operation = operation;
    populate_entry_stats(&root, &mut state.entries, msys_dir);
    state
}

// ---------------------------------------------------------------------------
// Blob reading (`show` / `show_ref`) — 8 MiB cap, binary NUL check, BOM strip
// ---------------------------------------------------------------------------

fn decode_git_text_blob(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_SHOW_BYTES {
        return None;
    }
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return None;
    }
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = String::from_utf8_lossy(body);
    let stripped = text.strip_prefix('\u{feff}').unwrap_or(&text);
    Some(stripped.to_string())
}

fn normalize_git_spec(spec: &str) -> String {
    let trimmed = spec.trim();
    // Preserve `<rev>:` or `:<stage>:` prefix while turning Windows backslashes in the path into `/`.
    let colon_idx = if let Some(rest) = trimmed.strip_prefix(':') {
        if rest.len() >= 2 && matches!(rest.as_bytes()[0], b'0'..=b'3') && rest.as_bytes()[1] == b':' {
            Some(2)
        } else {
            Some(0)
        }
    } else {
        trimmed.find(':')
    };
    if let Some(idx) = colon_idx {
        let (prefix, path_part) = trimmed.split_at(idx + 1);
        format!("{prefix}{}", path_part.replace('\\', "/"))
    } else {
        trimmed.to_string()
    }
}

/// The file as it is in HEAD.
pub fn show(path: &str) -> Option<String> {
    show_with_msys(path, None)
}

pub fn show_with_msys(path: &str, msys_dir: Option<&Path>) -> Option<String> {
    let (root, rel) = resolve_repo_rel(path, msys_dir)?;
    show_ref_with_msys(&root, &format!("HEAD:{rel}"), msys_dir)
}

/// Reads a git object spec (`HEAD:rel`, `:rel`, `<oid>:rel`, `:1:rel`/`:2:rel`/`:3:rel`)
/// capped at 8 MiB, stripping UTF-8 BOM and returning `None` for binary files.
#[allow(dead_code)]
pub fn show_ref(root: &str, spec: &str) -> Option<String> {
    show_ref_with_msys(root, spec, None)
}

pub fn show_ref_with_msys(root: &str, spec: &str, msys_dir: Option<&Path>) -> Option<String> {
    let clean_spec = normalize_git_spec(spec);
    if clean_spec.is_empty() || clean_spec.starts_with('-') {
        return None;
    }
    let repo_root = resolve_repo_root(root, msys_dir).ok()?;
    let mut opts = RunOpts::readonly();
    opts.max_stdout = Some(MAX_SHOW_BYTES);
    let out = run_git_raw(&repo_root, &["show", &clean_spec], msys_dir, opts).ok()?;
    if !out.status.success() {
        return None;
    }
    decode_git_text_blob(&out.stdout)
}

// ---------------------------------------------------------------------------
// Staging, unstaging, reverting, discarding, hunk patch application
// ---------------------------------------------------------------------------

/// Stages a single file (`git --literal-pathspecs add -- <rel>`).
#[allow(dead_code)]
pub fn stage_file(path: &str) -> Result<(), String> {
    stage_file_with_msys(path, None)
}

pub fn stage_file_with_msys(path: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let (root, rel) = resolve_repo_rel(path, msys_dir)
        .ok_or_else(|| format!("Path is not inside a git repository: {path}"))?;
    git_mutate(&root, &["--literal-pathspecs", "add", "--", &rel], msys_dir).map(|_| ())
}

fn unstage_rels(root: &str, rels: &[String], msys_dir: Option<&Path>) -> Result<(), String> {
    if rels.is_empty() {
        return Ok(());
    }
    let has_head = has_head_commit(root, msys_dir);
    for chunk in rels.chunks(200) {
        if has_head {
            let mut args: Vec<&str> = vec!["--literal-pathspecs", "restore", "--staged", "--"];
            args.extend(chunk.iter().map(String::as_str));
            if git_mutate(root, &args, msys_dir).is_err() {
                let mut fallback: Vec<&str> = vec!["--literal-pathspecs", "reset", "HEAD", "--"];
                fallback.extend(chunk.iter().map(String::as_str));
                git_mutate(root, &fallback, msys_dir)?;
            }
        } else {
            let mut args: Vec<&str> = vec![
                "--literal-pathspecs",
                "rm",
                "--cached",
                "--quiet",
                "--ignore-unmatch",
                "--",
            ];
            args.extend(chunk.iter().map(String::as_str));
            git_mutate(root, &args, msys_dir)?;
        }
    }
    Ok(())
}

/// Unstages a single file (`git restore --staged`, with `reset HEAD` / unborn `rm --cached` fallbacks).
#[allow(dead_code)]
pub fn unstage_file(path: &str) -> Result<(), String> {
    unstage_file_with_msys(path, None)
}

pub fn unstage_file_with_msys(path: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let (root, rel) = resolve_repo_rel(path, msys_dir)
        .ok_or_else(|| format!("Path is not inside a git repository: {path}"))?;
    unstage_rels(&root, &[rel], msys_dir)
}

/// Stages a batch of files under `root`.
#[allow(dead_code)]
pub fn stage_files(root: &str, paths: &[String]) -> Result<(), String> {
    stage_files_with_msys(root, paths, None)
}

pub fn stage_files_with_msys(root: &str, paths: &[String], msys_dir: Option<&Path>) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let rels: Vec<String> = paths
        .iter()
        .filter_map(|p| rel_for_root(&repo_root, p))
        .collect();
    if rels.is_empty() {
        return Ok(());
    }
    for chunk in rels.chunks(200) {
        let mut args: Vec<&str> = vec!["--literal-pathspecs", "add", "--"];
        args.extend(chunk.iter().map(String::as_str));
        git_mutate(&repo_root, &args, msys_dir)?;
    }
    Ok(())
}

/// Unstages a batch of files under `root`.
#[allow(dead_code)]
pub fn unstage_files(root: &str, paths: &[String]) -> Result<(), String> {
    unstage_files_with_msys(root, paths, None)
}

pub fn unstage_files_with_msys(root: &str, paths: &[String], msys_dir: Option<&Path>) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let rels: Vec<String> = paths
        .iter()
        .filter_map(|p| rel_for_root(&repo_root, p))
        .collect();
    unstage_rels(&repo_root, &rels, msys_dir)
}

/// Stages all modified, added, deleted, and untracked files (`git add -A`).
#[allow(dead_code)]
pub fn stage_all(root: &str) -> Result<(), String> {
    stage_all_with_msys(root, None)
}

pub fn stage_all_with_msys(root: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    git_mutate(&repo_root, &["add", "-A"], msys_dir).map(|_| ())
}

/// Unstages all staged files (`git reset`, or `git rm -r --cached` on unborn repos).
#[allow(dead_code)]
pub fn unstage_all(root: &str) -> Result<(), String> {
    unstage_all_with_msys(root, None)
}

pub fn unstage_all_with_msys(root: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    if has_head_commit(&repo_root, msys_dir) {
        git_mutate(&repo_root, &["reset"], msys_dir).map(|_| ())
    } else {
        git_mutate(
            &repo_root,
            &["rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "."],
            msys_dir,
        )
        .map(|_| ())
    }
}

/// Discards working-tree edits for a single file.
///
/// - If the file is tracked in the Git index (including newly staged files or staged renames),
///   restores only the working tree from the index (`git --literal-pathspecs checkout -- <rel>`)
///   so staged hunks and staged renames are preserved.
/// - Otherwise, if the file exists in `HEAD` (e.g. removed from the index via `git rm`), restores
///   it from `HEAD`.
/// - Otherwise (genuinely untracked), moves it to trash (falling back to deletion if trash is
///   unavailable).
#[allow(dead_code)]
pub fn revert_file(path: &str) -> Result<(), String> {
    revert_file_with_msys(path, None)
}

pub fn revert_file_with_msys(path: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let (root, rel) = resolve_repo_rel(path, msys_dir)
        .ok_or_else(|| format!("Path is not inside a git repository: {path}"))?;

    let in_index = git_readonly(
        &root,
        &["--literal-pathspecs", "ls-files", "--error-unmatch", "--", &rel],
        msys_dir,
    )
    .is_some();
    if in_index {
        return git_mutate(&root, &["--literal-pathspecs", "checkout", "--", &rel], msys_dir)
            .map(|_| ());
    }

    let in_head = git_readonly(&root, &["cat-file", "-e", &format!("HEAD:{rel}")], msys_dir).is_some();
    if in_head {
        return git_mutate(&root, &["--literal-pathspecs", "checkout", "HEAD", "--", &rel], msys_dir)
            .map(|_| ());
    }

    // Genuinely untracked file: move to trash (falling back to direct deletion).
    let full = native(&join(&root, &rel));
    if full.symlink_metadata().is_ok() && trash::delete(&full).is_err() {
        if full.symlink_metadata().map(|m| m.is_dir()).unwrap_or(false) {
            std::fs::remove_dir_all(&full).map_err(|e| e.to_string())?;
        } else {
            std::fs::remove_file(&full).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Discards all unstaged working tree changes, and optionally removes untracked files (`git clean -fd`).
#[allow(dead_code)]
pub fn discard_all(root: &str, include_untracked: bool) -> Result<(), String> {
    discard_all_with_msys(root, include_untracked, None)
}

pub fn discard_all_with_msys(
    root: &str,
    include_untracked: bool,
    msys_dir: Option<&Path>,
) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let has_tracked = git_readonly(&repo_root, &["ls-files", "--"], msys_dir)
        .is_some_and(|s| !s.trim().is_empty());
    if has_tracked {
        git_mutate(&repo_root, &["checkout", "--", "."], msys_dir)?;
    }
    if include_untracked {
        git_mutate(&repo_root, &["clean", "-fd"], msys_dir)?;
    }
    Ok(())
}

/// Applies a unified diff patch via stdin (`git apply --unidiff-zero [--cached] [-R]`).
#[allow(dead_code)]
pub fn apply_patch(root: &str, patch: &str, cached: bool, reverse: bool) -> Result<(), String> {
    apply_patch_with_msys(root, patch, cached, reverse, None)
}

pub fn apply_patch_with_msys(
    root: &str,
    patch: &str,
    cached: bool,
    reverse: bool,
    msys_dir: Option<&Path>,
) -> Result<(), String> {
    if patch.trim().is_empty() {
        return Err("Patch content is empty".into());
    }
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let mut args = vec!["apply", "--unidiff-zero"];
    if cached {
        args.push("--cached");
    }
    if reverse {
        args.push("-R");
    }
    let mut opts = RunOpts::mutate();
    opts.stdin_data = Some(patch.as_bytes());
    git_mutate_with_opts(&repo_root, &args, msys_dir, opts).map(|_| ())
}

// ---------------------------------------------------------------------------
// Commits
// ---------------------------------------------------------------------------

/// Creates (or amends) a commit and returns its new short OID.
#[allow(dead_code)]
pub fn commit(
    root: &str,
    message: &str,
    amend: bool,
    no_verify: bool,
    sign_off: bool,
) -> Result<String, String> {
    commit_with_msys(root, message, amend, no_verify, sign_off, None)
}

pub fn commit_with_msys(
    root: &str,
    message: &str,
    amend: bool,
    no_verify: bool,
    sign_off: bool,
    msys_dir: Option<&Path>,
) -> Result<String, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    if !amend && message.trim().is_empty() {
        return Err("Commit message cannot be empty".into());
    }
    let mut args = vec!["commit"];
    if amend {
        args.push("--amend");
    }
    if no_verify {
        args.push("--no-verify");
    }
    if sign_off {
        args.push("--signoff");
    }
    let mut opts = RunOpts::mutate();
    if amend && message.trim().is_empty() {
        args.push("--no-edit");
    } else {
        args.push("-F");
        args.push("-");
        opts.stdin_data = Some(message.as_bytes());
    }
    git_mutate_with_opts(&repo_root, &args, msys_dir, opts)?;
    let oid = git_readonly_result(&repo_root, &["rev-parse", "--short", "HEAD"], msys_dir)?;
    Ok(oid.trim().to_string())
}

/// Returns the full commit message (`%B`) of `HEAD`.
#[allow(dead_code)]
pub fn last_commit_message(root: &str) -> Result<String, String> {
    last_commit_message_with_msys(root, None)
}

pub fn last_commit_message_with_msys(root: &str, msys_dir: Option<&Path>) -> Result<String, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let msg = git_readonly_result(&repo_root, &["log", "-1", "--pretty=%B"], msys_dir)?;
    Ok(msg.trim_end_matches(['\r', '\n']).to_string())
}

/// Soft-undoes the latest commit (`git reset --soft HEAD~1`), keeping changes staged.
/// Safely handles single-commit repositories by deleting the current branch ref so HEAD becomes unborn.
#[allow(dead_code)]
pub fn undo_last_commit(root: &str) -> Result<(), String> {
    undo_last_commit_with_msys(root, None)
}

pub fn undo_last_commit_with_msys(root: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    if !has_head_commit(&repo_root, msys_dir) {
        return Err("Repository has no commits to undo".into());
    }
    let has_parent = git_readonly(&repo_root, &["rev-parse", "--verify", "-q", "HEAD~1"], msys_dir).is_some();
    if has_parent {
        git_mutate(&repo_root, &["reset", "--soft", "HEAD~1"], msys_dir).map(|_| ())
    } else {
        let sym = git_readonly(&repo_root, &["symbolic-ref", "-q", "HEAD"], msys_dir)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Cannot undo the initial root commit while in detached HEAD state".to_string())?;
        git_mutate(&repo_root, &["update-ref", "-d", &sym], msys_dir).map(|_| ())
    }
}

// ---------------------------------------------------------------------------
// Branches & Merge
// ---------------------------------------------------------------------------

fn parse_track_counts(track: &str) -> (i64, i64) {
    let mut ahead = 0i64;
    let mut behind = 0i64;
    let inner = track.trim().trim_start_matches('[').trim_end_matches(']');
    for part in inner.split(',') {
        let p = part.trim();
        if let Some(n) = p.strip_prefix("ahead ") {
            ahead = n.trim().parse().unwrap_or(0);
        } else if let Some(n) = p.strip_prefix("behind ") {
            behind = n.trim().parse().unwrap_or(0);
        }
    }
    (ahead, behind)
}

/// Lists all local and remote branches via a single `git for-each-ref` call.
#[allow(dead_code)]
pub fn branches(root: &str) -> Result<Vec<GitBranchInfo>, String> {
    branches_with_msys(root, None)
}

pub fn branches_with_msys(root: &str, msys_dir: Option<&Path>) -> Result<Vec<GitBranchInfo>, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let out = git_readonly_result(
        &repo_root,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(symref)%1f%(upstream:short)%1f%(upstream:track)%1f%(objectname:short)%1f%(contents:subject)%1e",
            "refs/heads",
            "refs/remotes",
        ],
        msys_dir,
    )?;

    let mut local = Vec::new();
    let mut remote_list = Vec::new();

    for rec in out.split('\x1e') {
        let rec = rec.trim_start_matches(['\r', '\n']);
        if rec.is_empty() {
            continue;
        }
        let fields: Vec<&str> = rec.split('\x1f').collect();
        if fields.len() < 8 {
            continue;
        }
        let head_flag = fields[0].trim();
        let refname = fields[1].trim();
        let short_name = fields[2].trim();
        let symref = fields[3].trim();
        let upstream_raw = fields[4].trim();
        let track_raw = fields[5].trim();
        let oid = fields[6].trim();
        let subject = fields[7].trim();

        let is_remote = refname.starts_with("refs/remotes/");
        if is_remote && !symref.is_empty() {
            // Skip symbolic remote HEAD pointers like `refs/remotes/origin/HEAD`.
            continue;
        }
        let (ahead, behind) = parse_track_counts(track_raw);
        let info = GitBranchInfo {
            name: short_name.to_string(),
            remote: is_remote,
            current: head_flag == "*",
            upstream: if upstream_raw.is_empty() {
                None
            } else {
                Some(upstream_raw.to_string())
            },
            ahead,
            behind,
            oid: oid.to_string(),
            subject: subject.to_string(),
        };
        if is_remote {
            remote_list.push(info);
        } else {
            local.push(info);
        }
    }

    // Place the active branch first among local branches, then remotes.
    local.sort_by_key(|b| !b.current);
    local.extend(remote_list);
    Ok(local)
}

/// Checks out a branch, tag, commit, or remote tracking branch (auto-creating a local
/// tracking branch when checking out a remote ref).
#[allow(dead_code)]
pub fn checkout(root: &str, target: &str, create_new: bool) -> Result<(), String> {
    checkout_with_msys(root, target, create_new, None)
}

pub fn checkout_with_msys(
    root: &str,
    target: &str,
    create_new: bool,
    msys_dir: Option<&Path>,
) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let target = validate_ref_arg(target, "branch or ref")?;
    if create_new {
        return git_mutate(&repo_root, &["checkout", "-b", &target], msys_dir).map(|_| ());
    }

    let local_exists = git_readonly(
        &repo_root,
        &["show-ref", "--verify", "--quiet", &format!("refs/heads/{target}")],
        msys_dir,
    )
    .is_some();
    let remote_exists = !local_exists
        && git_readonly(
            &repo_root,
            &["show-ref", "--verify", "--quiet", &format!("refs/remotes/{target}")],
            msys_dir,
        )
        .is_some();

    if remote_exists {
        if let Some((_, local_name)) = target.split_once('/') {
            let local_track_exists = git_readonly(
                &repo_root,
                &["show-ref", "--verify", "--quiet", &format!("refs/heads/{local_name}")],
                msys_dir,
            )
            .is_some();
            if local_track_exists {
                return git_mutate(&repo_root, &["checkout", local_name], msys_dir).map(|_| ());
            }
            return git_mutate(&repo_root, &["checkout", "--track", &target], msys_dir).map(|_| ());
        }
    }

    git_mutate(&repo_root, &["checkout", &target], msys_dir).map(|_| ())
}

#[allow(dead_code)]
pub fn create_branch(root: &str, name: &str, start_point: Option<&str>) -> Result<(), String> {
    create_branch_with_msys(root, name, start_point, None)
}

pub fn create_branch_with_msys(
    root: &str,
    name: &str,
    start_point: Option<&str>,
    msys_dir: Option<&Path>,
) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let name = validate_ref_arg(name, "branch name")?;
    if let Some(sp) = start_point.map(str::trim).filter(|s| !s.is_empty()) {
        let sp = validate_ref_arg(sp, "start point")?;
        git_mutate(&repo_root, &["branch", &name, &sp], msys_dir).map(|_| ())
    } else {
        git_mutate(&repo_root, &["branch", &name], msys_dir).map(|_| ())
    }
}

#[allow(dead_code)]
pub fn delete_branch(root: &str, name: &str, force: bool) -> Result<(), String> {
    delete_branch_with_msys(root, name, force, None)
}

pub fn delete_branch_with_msys(
    root: &str,
    name: &str,
    force: bool,
    msys_dir: Option<&Path>,
) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let name = validate_ref_arg(name, "branch name")?;
    let flag = if force { "-D" } else { "-d" };
    git_mutate(&repo_root, &["branch", flag, &name], msys_dir).map(|_| ())
}

#[allow(dead_code)]
pub fn merge_branch(root: &str, name: &str) -> Result<String, String> {
    merge_branch_with_msys(root, name, None)
}

pub fn merge_branch_with_msys(
    root: &str,
    name: &str,
    msys_dir: Option<&Path>,
) -> Result<String, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let name = validate_ref_arg(name, "branch name")?;
    let out = git_mutate_with_opts(
        &repo_root,
        &["merge", "--no-edit", &name],
        msys_dir,
        RunOpts::mutate(),
    )?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Ok(if !stdout.is_empty() { stdout } else { stderr })
}

// ---------------------------------------------------------------------------
// Network operations (fetch / pull / push) & init
// ---------------------------------------------------------------------------

fn combined_success_output(out: &GitOutput, fallback: &str) -> String {
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !stdout.is_empty() {
        stdout
    } else if !stderr.is_empty() {
        stderr
    } else {
        fallback.to_string()
    }
}

#[allow(dead_code)]
pub fn fetch(root: &str) -> Result<String, String> {
    fetch_with_msys(root, None)
}

pub fn fetch_with_msys(root: &str, msys_dir: Option<&Path>) -> Result<String, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let out = git_mutate_with_opts(
        &repo_root,
        &["fetch", "--all", "--prune"],
        msys_dir,
        RunOpts::network(),
    )?;
    Ok(combined_success_output(&out, "Fetched remotes"))
}

#[allow(dead_code)]
pub fn pull(root: &str, rebase: bool) -> Result<String, String> {
    pull_with_msys(root, rebase, None)
}

pub fn pull_with_msys(root: &str, rebase: bool, msys_dir: Option<&Path>) -> Result<String, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let args: &[&str] = if rebase { &["pull", "--rebase"] } else { &["pull"] };
    let out = git_mutate_with_opts(&repo_root, args, msys_dir, RunOpts::network())?;
    Ok(combined_success_output(&out, "Already up to date."))
}

#[allow(dead_code)]
pub fn push(root: &str, set_upstream: bool) -> Result<String, String> {
    push_with_msys(root, set_upstream, None)
}

pub fn push_with_msys(
    root: &str,
    set_upstream: bool,
    msys_dir: Option<&Path>,
) -> Result<String, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let has_upstream = git_readonly(
        &repo_root,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
        msys_dir,
    )
    .is_some();

    let out = if set_upstream || !has_upstream {
        let branch = git_readonly(&repo_root, &["symbolic-ref", "--short", "HEAD"], msys_dir)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Cannot push from detached HEAD without specifying a branch".to_string())?;
        let remotes_raw = git_readonly_result(&repo_root, &["remote"], msys_dir)?;
        let remotes: Vec<&str> = remotes_raw
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        let remote = if remotes.contains(&"origin") {
            "origin"
        } else {
            remotes
                .first()
                .copied()
                .ok_or_else(|| "No git remote configured".to_string())?
        };
        git_mutate_with_opts(
            &repo_root,
            &["push", "-u", remote, &branch],
            msys_dir,
            RunOpts::network(),
        )?
    } else {
        git_mutate_with_opts(&repo_root, &["push"], msys_dir, RunOpts::network())?
    };

    Ok(combined_success_output(&out, "Pushed"))
}

#[allow(dead_code)]
pub fn init(root: &str) -> Result<(), String> {
    init_with_msys(root, None)
}

pub fn init_with_msys(root: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    if !native(root).is_dir() {
        return Err(format!("Directory does not exist: {root}"));
    }
    git_mutate(root, &["init"], msys_dir).map(|_| ())
}

// ---------------------------------------------------------------------------
// History (`log`, `commit_files`)
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub fn log(
    root: &str,
    limit: usize,
    skip: usize,
    branch: Option<&str>,
    path: Option<&str>,
    query: Option<&str>,
) -> Result<Vec<GitCommitInfo>, String> {
    log_with_msys(root, limit, skip, branch, path, query, None)
}

pub fn log_with_msys(
    root: &str,
    limit: usize,
    skip: usize,
    branch: Option<&str>,
    path: Option<&str>,
    query: Option<&str>,
    msys_dir: Option<&Path>,
) -> Result<Vec<GitCommitInfo>, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let clamped_limit = if limit == 0 { 80 } else { limit.min(500) };
    let limit_arg = format!("--max-count={clamped_limit}");
    let skip_arg = format!("--skip={skip}");

    let mut args: Vec<String> = vec![
        "--literal-pathspecs".into(),
        "log".into(),
        limit_arg,
        skip_arg,
        "--decorate=short".into(),
        "--format=%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b%x1e".into(),
    ];

    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--regexp-ignore-case".into());
        args.push("--fixed-strings".into());
        args.push(format!("--grep={q}"));
    }

    if let Some(b) = branch.map(str::trim).filter(|s| !s.is_empty()) {
        if b == "--all" {
            args.push("--all".into());
        } else {
            args.push(validate_ref_arg(b, "branch")?);
        }
    }

    if let Some(p) = path.map(str::trim).filter(|s| !s.is_empty()) {
        let rel = rel_for_root(&repo_root, p).unwrap_or_else(|| p.replace('\\', "/"));
        args.push("--".into());
        args.push(rel);
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = match git_readonly_result(&repo_root, &arg_refs, msys_dir) {
        Ok(s) => s,
        Err(err) => {
            let lower = err.to_ascii_lowercase();
            if lower.contains("does not have any commits yet")
                || lower.contains("bad default revision")
                || lower.contains("your current branch") && lower.contains("does not have any commits")
            {
                return Ok(Vec::new());
            }
            return Err(err);
        }
    };

    let mut commits = Vec::new();
    for rec in out.split('\x1e') {
        let rec = rec.trim_start_matches(['\r', '\n']);
        if rec.is_empty() {
            continue;
        }
        let fields: Vec<&str> = rec.split('\x1f').collect();
        if fields.len() < 9 {
            continue;
        }
        let oid = fields[0].trim().to_string();
        if oid.is_empty() {
            continue;
        }
        let short_oid = fields[1].trim().to_string();
        let parents = fields[2]
            .split_whitespace()
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        let refs = fields[3]
            .split(", ")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        let author = fields[4].trim().to_string();
        let email = fields[5].trim().to_string();
        let timestamp = fields[6].trim().parse::<i64>().unwrap_or(0);
        let subject = fields[7].trim().to_string();
        let body = fields[8].trim().to_string();

        commits.push(GitCommitInfo {
            oid,
            short_oid,
            parents,
            refs,
            author,
            email,
            timestamp,
            subject,
            body,
        });
    }
    Ok(commits)
}

#[allow(dead_code)]
pub fn commit_files(root: &str, oid: &str) -> Result<Vec<GitCommitFile>, String> {
    commit_files_with_msys(root, oid, None)
}

pub fn commit_files_with_msys(
    root: &str,
    oid: &str,
    msys_dir: Option<&Path>,
) -> Result<Vec<GitCommitFile>, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let oid = validate_ref_arg(oid, "commit oid")?;

    let status_out = git_readonly_result(
        &repo_root,
        &[
            "-c",
            "core.quotepath=false",
            "show",
            "--format=",
            "--name-status",
            "-M",
            "-m",
            "--first-parent",
            "-z",
            &oid,
        ],
        msys_dir,
    )?;

    let numstat_out = git_readonly(
        &repo_root,
        &[
            "-c",
            "core.quotepath=false",
            "show",
            "--format=",
            "--numstat",
            "-M",
            "-m",
            "--first-parent",
            "-z",
            &oid,
        ],
        msys_dir,
    )
    .unwrap_or_default();
    let stats = parse_numstat_z(&numstat_out);

    let tokens: Vec<&str> = status_out.split('\0').collect();
    let mut files = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let raw_st = tokens[i].trim_start_matches(['\r', '\n']);
        if raw_st.is_empty() {
            i += 1;
            continue;
        }
        let first = raw_st.chars().next().unwrap_or('M');
        if first == 'R' || first == 'C' {
            let orig = tokens.get(i + 1).copied().unwrap_or("").replace('\\', "/");
            let new_p = tokens.get(i + 2).copied().unwrap_or("").replace('\\', "/");
            i += 3;
            if new_p.is_empty() {
                continue;
            }
            let (added, removed) = stats.get(&new_p).copied().unwrap_or((0, 0));
            files.push(GitCommitFile {
                path: new_p,
                orig_path: (!orig.is_empty()).then_some(orig),
                status: first.to_string(),
                added,
                removed,
            });
        } else {
            let path = tokens.get(i + 1).copied().unwrap_or("").replace('\\', "/");
            i += 2;
            if path.is_empty() {
                continue;
            }
            let (added, removed) = stats.get(&path).copied().unwrap_or((0, 0));
            files.push(GitCommitFile {
                path,
                orig_path: None,
                status: first.to_string(),
                added,
                removed,
            });
        }
    }
    Ok(files)
}

// ---------------------------------------------------------------------------
// Stashes
// ---------------------------------------------------------------------------

fn parse_stash_index(ref_name: &str, fallback: usize) -> usize {
    ref_name
        .strip_prefix("stash@{")
        .and_then(|s| s.strip_suffix('}'))
        .and_then(|n| n.parse::<usize>().ok())
        .unwrap_or(fallback)
}

fn parse_stash_subject(gs: &str) -> (String, String) {
    let trimmed = gs.trim();
    if let Some(rest) = trimmed.strip_prefix("WIP on ").or_else(|| trimmed.strip_prefix("On ")) {
        if let Some((branch, msg)) = rest.split_once(": ") {
            return (branch.trim().to_string(), msg.trim().to_string());
        }
    }
    (String::new(), trimmed.to_string())
}

#[allow(dead_code)]
pub fn stashes(root: &str) -> Result<Vec<GitStashEntry>, String> {
    stashes_with_msys(root, None)
}

pub fn stashes_with_msys(root: &str, msys_dir: Option<&Path>) -> Result<Vec<GitStashEntry>, String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let out = git_readonly_result(
        &repo_root,
        &["stash", "list", "--format=%gd%x1f%at%x1f%gs%x1e"],
        msys_dir,
    )?;

    let mut list = Vec::new();
    for (idx, rec) in out.split('\x1e').enumerate() {
        let rec = rec.trim_start_matches(['\r', '\n']);
        if rec.is_empty() {
            continue;
        }
        let fields: Vec<&str> = rec.split('\x1f').collect();
        if fields.len() < 3 {
            continue;
        }
        let ref_name = fields[0].trim().to_string();
        if ref_name.is_empty() {
            continue;
        }
        let timestamp = fields[1].trim().parse::<i64>().unwrap_or(0);
        let (branch, message) = parse_stash_subject(fields[2]);
        let index = parse_stash_index(&ref_name, idx);
        list.push(GitStashEntry {
            ref_name,
            index,
            branch,
            message,
            timestamp,
        });
    }
    Ok(list)
}

#[allow(dead_code)]
pub fn stash_push(root: &str, message: Option<&str>, include_untracked: bool) -> Result<(), String> {
    stash_push_with_msys(root, message, include_untracked, None)
}

pub fn stash_push_with_msys(
    root: &str,
    message: Option<&str>,
    include_untracked: bool,
    msys_dir: Option<&Path>,
) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let mut args = vec!["stash", "push"];
    if include_untracked {
        args.push("-u");
    }
    let msg_owned = message.map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    if let Some(ref m) = msg_owned {
        args.push("-m");
        args.push(m.as_str());
    }
    git_mutate(&repo_root, &args, msys_dir).map(|_| ())
}

#[allow(dead_code)]
pub fn stash_pop(root: &str, ref_name: &str) -> Result<(), String> {
    stash_pop_with_msys(root, ref_name, None)
}

pub fn stash_pop_with_msys(root: &str, ref_name: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let ref_name = validate_ref_arg(ref_name, "stash ref")?;
    git_mutate(&repo_root, &["stash", "pop", &ref_name], msys_dir).map(|_| ())
}

#[allow(dead_code)]
pub fn stash_apply(root: &str, ref_name: &str) -> Result<(), String> {
    stash_apply_with_msys(root, ref_name, None)
}

pub fn stash_apply_with_msys(root: &str, ref_name: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let ref_name = validate_ref_arg(ref_name, "stash ref")?;
    git_mutate(&repo_root, &["stash", "apply", &ref_name], msys_dir).map(|_| ())
}

#[allow(dead_code)]
pub fn stash_drop(root: &str, ref_name: &str) -> Result<(), String> {
    stash_drop_with_msys(root, ref_name, None)
}

pub fn stash_drop_with_msys(root: &str, ref_name: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let repo_root = resolve_repo_root(root, msys_dir)?;
    let ref_name = validate_ref_arg(ref_name, "stash ref")?;
    git_mutate(&repo_root, &["stash", "drop", &ref_name], msys_dir).map(|_| ())
}

// ---------------------------------------------------------------------------
// Operation actions (continue / abort / skip) & conflict resolution
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub fn operation_action(root: &str, action: &str) -> Result<(), String> {
    operation_action_with_msys(root, action, None)
}

pub fn operation_action_with_msys(
    root: &str,
    action: &str,
    msys_dir: Option<&Path>,
) -> Result<(), String> {
    let dir = existing_dir_for(root);
    let Some((repo_root, git_dir)) = resolve_repo_info(&dir, msys_dir)? else {
        return Err(format!("Not inside a git repository: {root}"));
    };
    let op = detect_operation(&git_dir)
        .ok_or_else(|| "No git merge, rebase, cherry-pick, revert, or bisect is in progress".to_string())?;

    let args: &[&str] = match (op.as_str(), action.trim()) {
        ("merging", "continue") => &["-c", "core.editor=true", "merge", "--continue"],
        ("merging", "abort") => &["merge", "--abort"],
        ("rebasing", "continue") => &["-c", "core.editor=true", "rebase", "--continue"],
        ("rebasing", "abort") => &["rebase", "--abort"],
        ("rebasing", "skip") => &["rebase", "--skip"],
        ("cherry-picking", "continue") => &["-c", "core.editor=true", "cherry-pick", "--continue"],
        ("cherry-picking", "abort") => &["cherry-pick", "--abort"],
        ("cherry-picking", "skip") => &["cherry-pick", "--skip"],
        ("reverting", "continue") => &["-c", "core.editor=true", "revert", "--continue"],
        ("reverting", "abort") => &["revert", "--abort"],
        ("reverting", "skip") => &["revert", "--skip"],
        ("bisecting", "abort") => &["bisect", "reset"],
        _ => {
            return Err(format!(
                "Action '{action}' is not supported while {op}"
            ));
        }
    };

    let mut opts = RunOpts::mutate();
    opts.extra_env = &[("GIT_EDITOR", "true")];
    git_mutate_with_opts(&repo_root, args, msys_dir, opts).map(|_| ())
}

/// Resolves an unmerged conflict by taking `"ours"` or `"theirs"` and staging the result.
#[allow(dead_code)]
pub fn resolve_conflict(path: &str, side: &str) -> Result<(), String> {
    resolve_conflict_with_msys(path, side, None)
}

pub fn resolve_conflict_with_msys(
    path: &str,
    side: &str,
    msys_dir: Option<&Path>,
) -> Result<(), String> {
    let (flag, stage) = match side.trim() {
        "ours" => ("--ours", "2"),
        "theirs" => ("--theirs", "3"),
        other => return Err(format!("Invalid conflict resolution side: {other}")),
    };
    let (root, rel) = resolve_repo_rel(path, msys_dir)
        .ok_or_else(|| format!("Path is not inside a git repository: {path}"))?;

    let stage_exists = git_readonly(&root, &["cat-file", "-e", &format!(":{stage}:{rel}")], msys_dir).is_some();
    if stage_exists {
        git_mutate(&root, &["--literal-pathspecs", "checkout", flag, "--", &rel], msys_dir)?;
        git_mutate(&root, &["--literal-pathspecs", "add", "--", &rel], msys_dir).map(|_| ())
    } else {
        // Chosen side deleted the file (modify/delete conflict).
        git_mutate(&root, &["--literal-pathspecs", "rm", "-f", "--", &rel], msys_dir).map(|_| ())
    }
}

// ---------------------------------------------------------------------------
// Editor Gutter Diff & Blame
// ---------------------------------------------------------------------------

fn parse_hunk_range(token: &str) -> Option<(usize, usize)> {
    let body = token.get(1..)?;
    match body.split_once(',') {
        Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
        None => Some((body.parse().ok()?, 1)),
    }
}

fn parse_gutter_diff(diff_out: &str) -> Vec<GitDiffLineMarker> {
    let mut markers = Vec::new();
    for line in diff_out.lines() {
        if !line.starts_with("@@ ") {
            continue;
        }
        let mut parts = line.split_whitespace();
        let _at = parts.next();
        let Some(old_tok) = parts.next() else { continue };
        let Some(new_tok) = parts.next() else { continue };
        if !old_tok.starts_with('-') || !new_tok.starts_with('+') {
            continue;
        }
        let Some((_, old_count)) = parse_hunk_range(old_tok) else { continue };
        let Some((new_start, new_count)) = parse_hunk_range(new_tok) else { continue };

        if old_count == 0 && new_count > 0 {
            for ln in new_start..new_start + new_count {
                markers.push(GitDiffLineMarker {
                    line: ln,
                    kind: "added".into(),
                });
            }
        } else if old_count > 0 && new_count == 0 {
            markers.push(GitDiffLineMarker {
                line: new_start.max(1),
                kind: "deleted".into(),
            });
        } else if old_count > 0 && new_count > 0 {
            let mod_count = old_count.min(new_count);
            for ln in new_start..new_start + mod_count {
                markers.push(GitDiffLineMarker {
                    line: ln,
                    kind: "modified".into(),
                });
            }
            for ln in (new_start + mod_count)..(new_start + new_count) {
                markers.push(GitDiffLineMarker {
                    line: ln,
                    kind: "added".into(),
                });
            }
        }
    }
    markers
}

/// Returns per-line gutter diff markers (`added` / `modified` / `deleted`) relative to `HEAD`.
#[allow(dead_code)]
pub fn gutter_diff(path: &str) -> Vec<GitDiffLineMarker> {
    gutter_diff_with_msys(path, None)
}

pub fn gutter_diff_with_msys(path: &str, msys_dir: Option<&Path>) -> Vec<GitDiffLineMarker> {
    let Some((root, rel)) = resolve_repo_rel(path, msys_dir) else {
        return Vec::new();
    };
    let diff = git_readonly(
        &root,
        &["--literal-pathspecs", "diff", "-U0", "--no-color", "HEAD", "--", &rel],
        msys_dir,
    )
    .or_else(|| {
        // Unborn repo fallback: compare working tree against empty tree for staged files.
        if !has_head_commit(&root, msys_dir) {
            git_readonly(
                &root,
                &[
                    "--literal-pathspecs",
                    "diff",
                    "-U0",
                    "--no-color",
                    EMPTY_TREE_OID,
                    "--",
                    &rel,
                ],
                msys_dir,
            )
        } else {
            None
        }
    });
    diff.map(|d| parse_gutter_diff(&d)).unwrap_or_default()
}

fn parse_blame_porcelain(out: &str) -> Vec<GitBlameLine> {
    let mut lines = Vec::new();
    let mut cur_oid = String::new();
    let mut cur_line = 0usize;
    let mut cur_author = String::new();
    let mut cur_time = 0i64;
    let mut cur_summary = String::new();
    let mut meta_cache: HashMap<String, (String, i64, String)> = HashMap::new();

    for raw in out.lines() {
        if raw.starts_with('\t') {
            if cur_line > 0 && !cur_oid.is_empty() {
                if cur_author.is_empty() {
                    if let Some((a, t, s)) = meta_cache.get(&cur_oid) {
                        cur_author = a.clone();
                        cur_time = *t;
                        cur_summary = s.clone();
                    }
                } else {
                    meta_cache.insert(
                        cur_oid.clone(),
                        (cur_author.clone(), cur_time, cur_summary.clone()),
                    );
                }
                lines.push(GitBlameLine {
                    line: cur_line,
                    oid: cur_oid.clone(),
                    author: cur_author.clone(),
                    timestamp: cur_time,
                    summary: cur_summary.clone(),
                });
                if lines.len() >= MAX_BLAME_LINES {
                    break;
                }
            }
            cur_oid.clear();
            cur_line = 0;
            cur_author.clear();
            cur_time = 0;
            cur_summary.clear();
            continue;
        }

        if cur_oid.is_empty() {
            let mut parts = raw.split_whitespace();
            if let (Some(oid), Some(_orig), Some(final_ln)) = (parts.next(), parts.next(), parts.next()) {
                if oid.len() >= 40 && oid.bytes().all(|b| b.is_ascii_hexdigit()) {
                    if let Ok(n) = final_ln.parse::<usize>() {
                        cur_oid = oid.to_string();
                        cur_line = n;
                    }
                }
            }
        } else if let Some(a) = raw.strip_prefix("author ") {
            cur_author = a.to_string();
        } else if let Some(t) = raw.strip_prefix("author-time ") {
            cur_time = t.trim().parse::<i64>().unwrap_or(0);
        } else if let Some(s) = raw.strip_prefix("summary ") {
            cur_summary = s.to_string();
        }
    }
    lines
}

/// Runs `git blame --line-porcelain` for `path`, capped at 16 MiB / 10,000 lines.
#[allow(dead_code)]
pub fn blame(path: &str) -> Result<Vec<GitBlameLine>, String> {
    blame_with_msys(path, None)
}

pub fn blame_with_msys(path: &str, msys_dir: Option<&Path>) -> Result<Vec<GitBlameLine>, String> {
    let (root, rel) = resolve_repo_rel(path, msys_dir)
        .ok_or_else(|| format!("Path is not inside a git repository: {path}"))?;

    // Skip huge or binary files cleanly before invoking git blame.
    if let Ok(meta) = std::fs::metadata(native(path)) {
        if meta.len() > 4 * 1024 * 1024 {
            return Ok(Vec::new());
        }
    }

    let mut opts = RunOpts::readonly();
    opts.max_stdout = Some(MAX_BLAME_BYTES);
    let out = match run_git_raw(
        &root,
        &["--literal-pathspecs", "blame", "--line-porcelain", "--", &rel],
        msys_dir,
        opts,
    ) {
        Ok(o) => o,
        Err(GitExecError::OutputTooLarge) => return Ok(Vec::new()),
        Err(e) => return Err(e.message()),
    };

    if !out.status.success() {
        let err = format_git_failure(&out);
        let lower = err.to_ascii_lowercase();
        if lower.contains("no such path")
            || lower.contains("does not have any commits")
            || lower.contains("no commits yet")
        {
            return Ok(Vec::new());
        }
        return Err(err);
    }

    let text = String::from_utf8_lossy(&out.stdout);
    Ok(parse_blame_porcelain(&text))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_repo(prefix: &str) -> (PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("byndery-git-{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = normalize_path(&dir);
        (dir, root)
    }

    fn run_git_in(dir: &Path, args: &[&str]) {
        let out = Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}\n{}",
            args,
            String::from_utf8_lossy(&out.stderr),
            String::from_utf8_lossy(&out.stdout),
        );
    }

    fn init_repo(prefix: &str) -> (PathBuf, String) {
        let (dir, root) = temp_repo(prefix);
        run_git_in(&dir, &["init", "-b", "main"]);
        run_git_in(&dir, &["config", "core.autocrlf", "false"]);
        run_git_in(&dir, &["config", "user.email", "test@byndery.local"]);
        run_git_in(&dir, &["config", "user.name", "Byndery Test"]);
        (dir, root)
    }

    #[test]
    fn porcelain() {
        let out = "# branch.oid 0123456789abcdef0123456789abcdef01234567\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\x001 .M N... 100644 100644 100644 a b src/a b.ts\0? new.txt\0! node_modules/\x002 R. N... 100644 100644 100644 a b R100 to.ts\0from.ts\0u UU N... 100644 100644 100644 100644 a b c conflict.rs\0";
        let s = parse("C:/r", out);
        assert_eq!(s.branch.as_deref(), Some("main"));
        assert_eq!(s.head_oid.as_deref(), Some("0123456"));
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert!(!s.unborn);
        assert_eq!(s.ahead, 2);
        assert_eq!(s.behind, 1);
        assert_eq!(s.files.get("C:/r/src/a b.ts").map(String::as_str), Some("M"));
        assert_eq!(s.files.get("C:/r/new.txt").map(String::as_str), Some("U"));
        assert_eq!(s.files.get("C:/r/to.ts").map(String::as_str), Some("R"));
        assert_eq!(s.files.get("C:/r/conflict.rs").map(String::as_str), Some("C"));
        assert_eq!(s.ignored, vec!["C:/r/node_modules".to_string()]);
        assert_eq!(s.entries.len(), 4);

        let e_mod = &s.entries[0];
        assert_eq!(e_mod.rel_path, "src/a b.ts");
        assert_eq!(e_mod.index_status, ".");
        assert_eq!(e_mod.worktree_status, "M");
        assert!(!e_mod.staged && e_mod.unstaged && !e_mod.untracked && !e_mod.conflicted);

        let e_untracked = &s.entries[1];
        assert_eq!(e_untracked.rel_path, "new.txt");
        assert!(e_untracked.untracked && !e_untracked.staged && !e_untracked.unstaged);

        let e_ren = &s.entries[2];
        assert_eq!(e_ren.rel_path, "to.ts");
        assert_eq!(e_ren.orig_path.as_deref(), Some("from.ts"));
        assert!(e_ren.staged && !e_ren.unstaged);

        let e_conf = &s.entries[3];
        assert_eq!(e_conf.rel_path, "conflict.rs");
        assert!(e_conf.conflicted);
        assert_eq!(e_conf.conflict_kind.as_deref(), Some("UU"));

        // Verify JSON shape matches TypeScript GitState 1:1.
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["root"], "C:/r");
        assert_eq!(v["branch"], "main");
        assert_eq!(v["headOid"], "0123456");
        assert_eq!(v["upstream"], "origin/main");
        assert_eq!(v["ahead"], 2);
        assert_eq!(v["behind"], 1);
        assert_eq!(v["unborn"], false);
        assert_eq!(v["files"]["C:/r/src/a b.ts"], "M");
        assert_eq!(v["ignored"][0], "C:/r/node_modules");
        assert_eq!(v["entries"][2]["origPath"], "from.ts");
        assert_eq!(v["entries"][3]["conflictKind"], "UU");
    }

    #[test]
    fn porcelain_detached_and_unborn() {
        let detached = "# branch.oid deadbeef1234567890abcdef1234567890abcdef\0# branch.head (detached)\0";
        let sd = parse("/repo", detached);
        assert_eq!(sd.branch, None);
        assert_eq!(sd.head_oid.as_deref(), Some("deadbee"));
        assert!(!sd.unborn);

        let unborn = "# branch.oid (initial)\0# branch.head main\0? first.txt\0";
        let su = parse("/repo", unborn);
        assert_eq!(su.branch.as_deref(), Some("main"));
        assert_eq!(su.head_oid, None);
        assert!(su.unborn);
        assert_eq!(su.entries.len(), 1);
    }

    #[test]
    fn msys_path_and_unc_skipping() {
        assert_eq!(from_msys_if_windows("/c/Users/me/repo", true), "C:/Users/me/repo");
        assert_eq!(from_msys_if_windows("/d", true), "D:/");
        assert_eq!(from_msys_if_windows("/cygdrive/e/work", true), "E:/work");
        assert_eq!(from_msys_if_windows("/c/Users/me/repo", false), "/c/Users/me/repo");
        assert_eq!(from_msys_if_windows("C:/Users/me/repo", true), "C:/Users/me/repo");

        assert!(is_unc_path_entry(Path::new(r"\\fileserver\share\bin")));
        assert!(is_unc_path_entry(Path::new("//fileserver/share/bin")));
        assert!(!is_unc_path_entry(Path::new("/usr/bin")));
        assert!(!is_unc_path_entry(Path::new(r"C:\Program Files\Git\cmd")));
    }

    #[test]
    fn relative_paths_and_drive_roots() {
        // Windows drive roots (regression for naive `root.len() + 1` bug)
        assert_eq!(relative_to_root_inner("C:/foo.txt", "C:/", true).as_deref(), Some("foo.txt"));
        assert_eq!(relative_to_root_inner("c:\\src\\main.rs", "C:/", true).as_deref(), Some("src/main.rs"));
        assert_eq!(relative_to_root_inner("C:/Repo/src/a.rs", "C:/repo", true).as_deref(), Some("src/a.rs"));
        assert_eq!(relative_to_root_inner("C:/repo2/src/a.rs", "C:/repo", true), None);
        assert_eq!(relative_to_root_inner("C:/repo", "C:/repo", true), None);

        // Unix root and case sensitivity
        assert_eq!(relative_to_root_inner("/foo.txt", "/", false).as_deref(), Some("foo.txt"));
        assert_eq!(relative_to_root_inner("/home/u/repo/a/b.rs", "/home/u/repo", false).as_deref(), Some("a/b.rs"));
        assert_eq!(relative_to_root_inner("/home/u/Repo/a/b.rs", "/home/u/repo", false), None);
        assert_eq!(relative_to_root_inner("/home/u/repo2/a.rs", "/home/u/repo", false), None);

        // Parent dir edge cases
        assert_eq!(parent_dir("C:/foo.txt"), "C:/");
        assert_eq!(parent_dir("C:/"), "C:/");
        assert_eq!(parent_dir("/foo.txt"), "/");
        assert_eq!(parent_dir("/"), "/");
        assert_eq!(parent_dir("C:/repo/src/lib.rs"), "C:/repo/src");

        // Join on roots should not turn "/" into UNC "//foo"
        assert_eq!(join("/", "foo.txt"), "/foo.txt");
        assert_eq!(join("C:/", "foo.txt"), "C:/foo.txt");
    }

    #[test]
    fn stage_and_revert_lifecycle() {
        let (dir, root) = init_repo("stage-revert");

        let tracked = dir.join("hello.txt");
        std::fs::write(&tracked, "v1\n").unwrap();
        run_git_in(&dir, &["add", "hello.txt"]);
        run_git_in(&dir, &["commit", "-m", "init"]);

        let tracked_str = normalize_path(&tracked);
        assert_eq!(show(&tracked_str).as_deref(), Some("v1\n"));

        // Modify, stage v2, then make unstaged edit v3: discard restores v2 while keeping v2 staged!
        std::fs::write(&tracked, "v2\n").unwrap();
        let st = status(&root);
        assert_eq!(st.files.get(&tracked_str).map(String::as_str), Some("M"));

        stage_file(&tracked_str).unwrap();
        std::fs::write(&tracked, "v3\n").unwrap();
        revert_file(&tracked_str).unwrap();
        assert_eq!(std::fs::read_to_string(&tracked).unwrap(), "v2\n");
        let st_after = status(&root);
        assert!(st_after.entries.iter().any(|e| e.rel_path == "hello.txt" && e.staged && !e.unstaged));

        // Unstage back to worktree, then discard worktree restores v1 cleanly.
        unstage_files(&root, std::slice::from_ref(&tracked_str)).unwrap();
        revert_file(&tracked_str).unwrap();
        assert_eq!(std::fs::read_to_string(&tracked).unwrap(), "v1\n");
        assert!(status(&root).files.is_empty());

        // Untracked file discard removes it.
        let untracked = dir.join("scratch.txt");
        std::fs::write(&untracked, "temp\n").unwrap();
        let untracked_str = normalize_path(&untracked);
        assert_eq!(status(&root).files.get(&untracked_str).map(String::as_str), Some("U"));
        revert_file(&untracked_str).unwrap();
        assert!(!untracked.exists());
        assert!(status(&root).files.is_empty());

        // Staged rename + unstaged edit: discard restores staged renamed content without deleting the file.
        let renamed = dir.join("renamed.txt");
        run_git_in(&dir, &["mv", "hello.txt", "renamed.txt"]);
        let renamed_str = normalize_path(&renamed);
        std::fs::write(&renamed, "dirty-rename\n").unwrap();
        revert_file(&renamed_str).unwrap();
        assert!(renamed.exists());
        assert_eq!(std::fs::read_to_string(&renamed).unwrap(), "v1\n");
        let st_ren = status(&root);
        assert!(st_ren.entries.iter().any(|e| e.rel_path == "renamed.txt" && e.staged && !e.unstaged));

        // Pathspec glob characters (e.g. `[1]`) must be treated literally and not affect sibling files.
        let sibling = dir.join("a1.txt");
        let glob_named = dir.join("a[1].txt");
        std::fs::write(&sibling, "keep\n").unwrap();
        std::fs::write(&glob_named, "glob\n").unwrap();
        let glob_str = normalize_path(&glob_named);
        stage_file(&glob_str).unwrap();
        let st_glob = status(&root);
        assert_eq!(st_glob.files.get(&glob_str).map(String::as_str), Some("A"));
        assert_eq!(st_glob.files.get(&normalize_path(&sibling)).map(String::as_str), Some("U"));
        // Staged file discard restores from the index without deleting the file or touching siblings.
        std::fs::write(&glob_named, "glob-dirty\n").unwrap();
        revert_file(&glob_str).unwrap();
        assert!(glob_named.exists());
        assert_eq!(std::fs::read_to_string(&glob_named).unwrap(), "glob\n");
        assert!(sibling.exists());
        // Unstaging turns it back into an untracked file, which discard removes literally.
        unstage_files(&root, std::slice::from_ref(&glob_str)).unwrap();
        revert_file(&glob_str).unwrap();
        assert!(!glob_named.exists());
        assert!(sibling.exists());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stage_unstage_commit_amend_undo_and_show_ref() {
        let (dir, root) = init_repo("commit-flow");

        // Unborn repo: stage, unstage, restage, commit, then undo root commit!
        let f1 = dir.join("alpha.txt");
        std::fs::write(&f1, b"\xEF\xBB\xBFline1\nline2\n").unwrap();
        let f1_str = normalize_path(&f1);

        let st0 = status(&root);
        assert!(st0.unborn);
        assert_eq!(st0.entries.len(), 1);
        assert!(st0.entries[0].untracked);
        assert_eq!(st0.entries[0].added, Some(2));
        assert_eq!(st0.entries[0].removed, Some(0));

        stage_file(&f1_str).unwrap();
        let st1 = status(&root);
        assert!(st1.entries[0].staged);
        assert_eq!(st1.entries[0].added, Some(2));

        // Unstage on unborn repo works via `git rm --cached`.
        unstage_file(&f1_str).unwrap();
        assert!(status(&root).entries[0].untracked);

        stage_all(&root).unwrap();
        let oid1 = commit(&root, "initial commit", false, false, false).unwrap();
        assert!(oid1.len() >= 7);
        assert_eq!(last_commit_message(&root).unwrap(), "initial commit");
        assert!(!status(&root).unborn);

        // BOM stripped in show / show_ref!
        assert_eq!(show(&f1_str).as_deref(), Some("line1\nline2\n"));
        assert_eq!(show_ref(&root, "HEAD:alpha.txt").as_deref(), Some("line1\nline2\n"));

        // Binary blob returns None in show_ref.
        let bin = dir.join("img.bin");
        std::fs::write(&bin, b"\x89PNG\r\n\x1a\n\x00\x01\x02").unwrap();
        stage_file(&normalize_path(&bin)).unwrap();
        assert_eq!(show_ref(&root, ":img.bin"), None);
        unstage_file(&normalize_path(&bin)).unwrap();
        std::fs::remove_file(&bin).unwrap();

        // Undo single root commit returns repo to unborn with changes still staged.
        undo_last_commit(&root).unwrap();
        let st_undone = status(&root);
        assert!(st_undone.unborn);
        assert!(st_undone.entries[0].staged);

        // Re-commit, make second commit, amend, then undo second commit.
        let _ = commit(&root, "first commit", false, false, false).unwrap();
        std::fs::write(&f1, b"\xEF\xBB\xBFline1\nline2\nline3\n").unwrap();
        let st_mod = status(&root);
        assert_eq!(st_mod.entries[0].added, Some(1));
        assert_eq!(st_mod.entries[0].removed, Some(0));

        stage_files(&root, std::slice::from_ref(&f1_str)).unwrap();
        assert_eq!(show_ref(&root, ":alpha.txt").as_deref(), Some("line1\nline2\nline3\n"));
        unstage_files(&root, std::slice::from_ref(&f1_str)).unwrap();
        assert!(status(&root).entries[0].unstaged);

        stage_all(&root).unwrap();
        let oid2 = commit(&root, "second commit", false, false, false).unwrap();
        let oid2_amended = commit(&root, "second commit amended", true, false, false).unwrap();
        assert_ne!(oid2, oid2_amended);
        assert_eq!(last_commit_message(&root).unwrap(), "second commit amended");

        undo_last_commit(&root).unwrap();
        assert_eq!(last_commit_message(&root).unwrap(), "first commit");
        assert!(status(&root).entries[0].staged);
        unstage_all(&root).unwrap();
        assert!(status(&root).entries[0].unstaged);
        discard_all(&root, false).unwrap();
        assert!(status(&root).entries.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn branches_merge_log_commit_files_and_conflicts() {
        let (dir, root) = init_repo("branches-log");
        let f = dir.join("shared.txt");
        std::fs::write(&f, "base\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "root commit\n\nwith body details", false, false, false).unwrap();

        create_branch(&root, "feat/clean", None).unwrap();
        checkout(&root, "feat/clean", false).unwrap();
        std::fs::write(dir.join("feat.txt"), "hello\nworld\n").unwrap();
        stage_all(&root).unwrap();
        let feat_oid = commit(&root, "add feat file", false, false, false).unwrap();

        let br = branches(&root).unwrap();
        assert_eq!(br.len(), 2);
        assert_eq!(br[0].name, "feat/clean");
        assert!(br[0].current);
        assert!(!br[0].remote);

        checkout(&root, "main", false).unwrap();
        let merge_msg = merge_branch(&root, "feat/clean").unwrap();
        assert!(!merge_msg.is_empty());
        delete_branch(&root, "feat/clean", false).unwrap();
        assert_eq!(branches(&root).unwrap().len(), 1);

        // Log + query + commit_files
        let commits = log(&root, 20, 0, None, None, None).unwrap();
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].short_oid, feat_oid);
        assert_eq!(commits[0].subject, "add feat file");
        assert_eq!(commits[1].subject, "root commit");
        assert_eq!(commits[1].body, "with body details");

        let filtered = log(&root, 20, 0, None, None, Some("BODY DETAILS")).unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].subject, "root commit");

        let cfiles = commit_files(&root, &commits[0].oid).unwrap();
        assert_eq!(cfiles.len(), 1);
        assert_eq!(cfiles[0].path, "feat.txt");
        assert_eq!(cfiles[0].status, "A");
        assert_eq!((cfiles[0].added, cfiles[0].removed), (2, 0));

        // Merge conflict + operation detection + resolve_conflict + operation_action(continue)
        checkout(&root, "conflict-branch", true).unwrap();
        std::fs::write(&f, "theirs\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "theirs change", false, false, false).unwrap();

        checkout(&root, "main", false).unwrap();
        std::fs::write(&f, "ours\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "ours change", false, false, false).unwrap();

        let merge_err = merge_branch(&root, "conflict-branch").unwrap_err();
        assert!(merge_err.contains("CONFLICT") || merge_err.to_lowercase().contains("conflict"));

        let st_conf = status(&root);
        assert_eq!(st_conf.operation.as_deref(), Some("merging"));
        let conf_entry = st_conf.entries.iter().find(|e| e.rel_path == "shared.txt").unwrap();
        assert!(conf_entry.conflicted);
        assert_eq!(conf_entry.conflict_kind.as_deref(), Some("UU"));
        assert_eq!(show_ref(&root, ":2:shared.txt").as_deref(), Some("ours\n"));
        assert_eq!(show_ref(&root, ":3:shared.txt").as_deref(), Some("theirs\n"));

        resolve_conflict(&normalize_path(&f), "theirs").unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "theirs\n");
        operation_action(&root, "continue").unwrap();
        assert_eq!(status(&root).operation, None);
        assert!(status(&root).entries.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stash_apply_patch_gutter_diff_and_blame() {
        let (dir, root) = init_repo("stash-patch-gutter");
        let f = dir.join("code.txt");
        std::fs::write(&f, "L1\nL2\nL3\nL4\nL5\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "base code", false, false, false).unwrap();

        let f_str = normalize_path(&f);

        // Stash push / list / apply / drop / pop
        std::fs::write(&f, "L1\nL2-stashed\nL3\nL4\nL5\n").unwrap();
        stash_push(&root, Some("work in progress"), false).unwrap();
        assert!(status(&root).entries.is_empty());

        let sl = stashes(&root).unwrap();
        assert_eq!(sl.len(), 1);
        assert_eq!(sl[0].ref_name, "stash@{0}");
        assert_eq!(sl[0].index, 0);
        assert_eq!(sl[0].branch, "main");
        assert_eq!(sl[0].message, "work in progress");

        stash_apply(&root, "stash@{0}").unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "L1\nL2-stashed\nL3\nL4\nL5\n");
        stash_drop(&root, "stash@{0}").unwrap();
        assert!(stashes(&root).unwrap().is_empty());

        // Push another stash and pop it
        stash_push(&root, None, false).unwrap();
        assert_eq!(stashes(&root).unwrap().len(), 1);
        stash_pop(&root, "stash@{0}").unwrap();
        assert!(stashes(&root).unwrap().is_empty());

        // Reset and test hunk staging with apply_patch
        discard_all(&root, false).unwrap();
        std::fs::write(&f, "L1-mod\nL2\nL3\nL4\nL5-mod\nL6-added\n").unwrap();

        let hunk1 = "\
diff --git a/code.txt b/code.txt
--- a/code.txt
+++ b/code.txt
@@ -1,1 +1,1 @@
-L1
+L1-mod
";
        apply_patch(&root, hunk1, true, false).unwrap();
        // Index should have L1-mod but NOT L5-mod!
        assert_eq!(
            show_ref(&root, ":code.txt").as_deref(),
            Some("L1-mod\nL2\nL3\nL4\nL5\n")
        );
        // Reverse-unstage the hunk from index.
        apply_patch(&root, hunk1, true, true).unwrap();
        assert_eq!(
            show_ref(&root, ":code.txt").as_deref(),
            Some("L1\nL2\nL3\nL4\nL5\n")
        );

        // Gutter diff markers: L1 modified, L5 modified, L6 added.
        let markers = gutter_diff(&f_str);
        assert!(markers.contains(&GitDiffLineMarker { line: 1, kind: "modified".into() }));
        assert!(markers.contains(&GitDiffLineMarker { line: 5, kind: "modified".into() }));
        assert!(markers.contains(&GitDiffLineMarker { line: 6, kind: "added".into() }));

        // Deletion gutter marker
        std::fs::write(&f, "L1\nL3\nL4\nL5\n").unwrap();
        let del_markers = gutter_diff(&f_str);
        assert_eq!(del_markers, vec![GitDiffLineMarker { line: 1, kind: "deleted".into() }]);

        // Blame
        discard_all(&root, false).unwrap();
        let bl = blame(&f_str).unwrap();
        assert_eq!(bl.len(), 5);
        assert_eq!(bl[0].line, 1);
        assert_eq!(bl[0].author, "Byndery Test");
        assert_eq!(bl[0].summary, "base code");
        assert_eq!(bl[0].oid.len(), 40);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn init_and_non_repo_status() {
        let (dir, root) = temp_repo("init-test");
        let st_before = status(&root);
        assert_eq!(st_before.root, None);
        assert_eq!(st_before.error, None);

        init(&root).unwrap();
        let st_after = status(&root);
        assert!(st_after.root.is_some());
        assert!(st_after.git_dir.is_some());
        assert!(st_after.unborn);
        assert_eq!(st_after.error, None);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn msys_pack_git_fallback() {
        let dir = std::env::temp_dir().join(format!("byndery-msys-git-{}", uuid::Uuid::new_v4()));
        let bin_dir = dir.join("usr").join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let bin_name = if cfg!(windows) { "git.exe" } else { "git" };
        let fake_git = bin_dir.join(bin_name);
        std::fs::write(&fake_git, b"").unwrap();

        let empty_path = std::ffi::OsStr::new("");
        let resolved = git_executable_with_path(Some(empty_path), Some(&dir));
        assert_eq!(resolved, fake_git);

        // UNC entries on PATH must be skipped rather than probed.
        let unc_path = std::env::join_paths([
            PathBuf::from(r"\\nonexistent-server\share\bin"),
            PathBuf::from("//another-unc/share/bin"),
            bin_dir.clone(),
        ])
        .unwrap();
        assert_eq!(git_executable_with_path(Some(unc_path.as_os_str()), None), fake_git);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn operation_sentinel_detection_all_states() {
        let (dir, _) = temp_repo("op-sentinels");
        let gd = normalize_path(&dir);
        assert_eq!(detect_operation(&gd), None);

        std::fs::write(dir.join("BISECT_LOG"), "").unwrap();
        assert_eq!(detect_operation(&gd).as_deref(), Some("bisecting"));

        std::fs::write(dir.join("REVERT_HEAD"), "abc\n").unwrap();
        assert_eq!(detect_operation(&gd).as_deref(), Some("reverting"));

        std::fs::write(dir.join("CHERRY_PICK_HEAD"), "abc\n").unwrap();
        assert_eq!(detect_operation(&gd).as_deref(), Some("cherry-picking"));

        std::fs::write(dir.join("MERGE_HEAD"), "abc\n").unwrap();
        assert_eq!(detect_operation(&gd).as_deref(), Some("merging"));

        std::fs::create_dir(dir.join("rebase-merge")).unwrap();
        assert_eq!(detect_operation(&gd).as_deref(), Some("rebasing"));
        std::fs::remove_dir(dir.join("rebase-merge")).unwrap();

        std::fs::create_dir(dir.join("rebase-apply")).unwrap();
        assert_eq!(detect_operation(&gd).as_deref(), Some("rebasing"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn remote_push_fetch_pull_and_remote_branch_checkout() {
        let (bare_dir, bare_root) = temp_repo("bare-origin");
        run_git_in(&bare_dir, &["init", "--bare", "-b", "main"]);

        let (dir_a, root_a) = init_repo("remote-a");
        run_git_in(&dir_a, &["remote", "add", "origin", &bare_root]);
        std::fs::write(dir_a.join("readme.md"), "hello\n").unwrap();
        stage_all(&root_a).unwrap();
        commit(&root_a, "initial", false, false, true).unwrap();
        assert!(last_commit_message(&root_a).unwrap().contains("Signed-off-by:"));

        // Auto `-u origin main` when no upstream is configured yet.
        let push_out = push(&root_a, false).unwrap();
        assert!(!push_out.is_empty());

        let st_a = status(&root_a);
        assert_eq!(st_a.upstream.as_deref(), Some("origin/main"));
        assert_eq!((st_a.ahead, st_a.behind), (0, 0));

        // Create and push a feature branch from repo A.
        checkout(&root_a, "feat/remote-branch", true).unwrap();
        std::fs::write(dir_a.join("feature.txt"), "from A\n").unwrap();
        stage_all(&root_a).unwrap();
        commit(&root_a, "add feature", false, true, false).unwrap();
        push(&root_a, true).unwrap();

        // Clone into repo B, fetch, verify remote branches + tracking checkout + pull.
        let (dir_b, root_b) = temp_repo("remote-b");
        std::fs::remove_dir_all(&dir_b).unwrap();
        let clone_out = Command::new("git")
            .args(["clone", &bare_root, &root_b])
            .output()
            .unwrap();
        assert!(clone_out.status.success());
        run_git_in(&dir_b, &["config", "core.autocrlf", "false"]);
        run_git_in(&dir_b, &["config", "user.email", "b@byndery.local"]);
        run_git_in(&dir_b, &["config", "user.name", "Repo B"]);

        fetch(&root_b).unwrap();
        let br_b = branches(&root_b).unwrap();
        assert!(br_b.iter().any(|b| b.remote && b.name == "origin/feat/remote-branch"));

        // Checking out remote branch creates local tracking branch instead of detached HEAD.
        checkout(&root_b, "origin/feat/remote-branch", false).unwrap();
        let st_b = status(&root_b);
        assert_eq!(st_b.branch.as_deref(), Some("feat/remote-branch"));
        assert_eq!(st_b.upstream.as_deref(), Some("origin/feat/remote-branch"));

        // Push another commit from A on feat/remote-branch and pull in B.
        std::fs::write(dir_a.join("feature.txt"), "from A v2\n").unwrap();
        stage_all(&root_a).unwrap();
        commit(&root_a, "update feature", false, false, false).unwrap();
        push(&root_a, false).unwrap();

        pull(&root_b, false).unwrap();
        assert_eq!(std::fs::read_to_string(dir_b.join("feature.txt")).unwrap(), "from A v2\n");

        let _ = std::fs::remove_dir_all(dir_a);
        let _ = std::fs::remove_dir_all(dir_b);
        let _ = std::fs::remove_dir_all(bare_dir);
    }

    #[test]
    fn commit_files_rename_and_merge_first_parent_and_abort() {
        let (dir, root) = init_repo("rename-merge-abort");
        std::fs::write(dir.join("old.txt"), "line1\nline2\nline3\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "init", false, false, false).unwrap();

        // Rename + modify -> verify commit_files reports status "R" and origPath.
        std::fs::rename(dir.join("old.txt"), dir.join("new.txt")).unwrap();
        std::fs::write(dir.join("new.txt"), "line1\nline2\nline3\nline4\n").unwrap();
        stage_all(&root).unwrap();
        let st_ren = status(&root);
        let ren_entry = st_ren.entries.iter().find(|e| e.rel_path == "new.txt").unwrap();
        assert_eq!(ren_entry.code, "R");
        assert_eq!(ren_entry.orig_path.as_deref(), Some("old.txt"));
        assert_eq!((ren_entry.added, ren_entry.removed), (Some(1), Some(0)));

        let ren_oid = commit(&root, "rename old to new", false, false, false).unwrap();
        let ren_files = commit_files(&root, &ren_oid).unwrap();
        assert_eq!(ren_files.len(), 1);
        assert_eq!(ren_files[0].status, "R");
        assert_eq!(ren_files[0].path, "new.txt");
        assert_eq!(ren_files[0].orig_path.as_deref(), Some("old.txt"));
        assert_eq!((ren_files[0].added, ren_files[0].removed), (1, 0));

        // Merge commit with --first-parent should show only the merged branch's file, not main's.
        checkout(&root, "side", true).unwrap();
        std::fs::write(dir.join("side.txt"), "side\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "side commit", false, false, false).unwrap();

        checkout(&root, "main", false).unwrap();
        std::fs::write(dir.join("main_only.txt"), "main\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "main commit", false, false, false).unwrap();

        run_git_in(&dir, &["merge", "--no-ff", "-m", "merge side", "side"]);
        let merge_files = commit_files(&root, "HEAD").unwrap();
        assert_eq!(merge_files.len(), 1);
        assert_eq!(merge_files[0].path, "side.txt");

        // Stash with include_untracked = true + operation_action abort
        std::fs::write(dir.join("untracked_stash.txt"), "u\n").unwrap();
        stash_push(&root, Some("with untracked"), true).unwrap();
        assert!(!dir.join("untracked_stash.txt").exists());
        stash_pop(&root, "stash@{0}").unwrap();
        assert!(dir.join("untracked_stash.txt").exists());
        discard_all(&root, true).unwrap();
        assert!(!dir.join("untracked_stash.txt").exists());

        // Trigger merge conflict and abort via operation_action("abort")
        checkout(&root, "abort-side", true).unwrap();
        std::fs::write(dir.join("new.txt"), "side conflict\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "side conflict", false, false, false).unwrap();

        checkout(&root, "main", false).unwrap();
        std::fs::write(dir.join("new.txt"), "main conflict\n").unwrap();
        stage_all(&root).unwrap();
        commit(&root, "main conflict", false, false, false).unwrap();

        assert!(merge_branch(&root, "abort-side").is_err());
        assert_eq!(status(&root).operation.as_deref(), Some("merging"));
        operation_action(&root, "abort").unwrap();
        assert_eq!(status(&root).operation, None);
        assert_eq!(std::fs::read_to_string(dir.join("new.txt")).unwrap(), "main conflict\n");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_repo_surfaces_error_in_git_state() {
        let (dir, root) = temp_repo("corrupt-git");
        // Write a broken `.git` gitdir pointer so git exits 128 with a non-"not a git repo" error.
        std::fs::write(dir.join(".git"), "gitdir: /nonexistent/path/to/gitdir\n").unwrap();
        let st = status(&root);
        assert_eq!(st.root, None);
        assert!(
            st.error.is_some(),
            "expected repository error to be surfaced in GitState.error, got {:?}",
            st
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
