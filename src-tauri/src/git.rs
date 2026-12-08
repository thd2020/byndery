//! `git status` for the tree's colours and branch, HEAD file lookups, and
//! per-file staging / reverting for Agent Changes review.

use crate::paths::{local_dir, native, normalize, normalize_path};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitState {
    pub root: Option<String>,
    pub branch: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub files: BTreeMap<String, String>,
    pub ignored: Vec<String>,
}

fn find_on_path_var(path_var: Option<&std::ffi::OsStr>, bin: &str) -> Option<PathBuf> {
    let path_var = path_var?;
    for dir in std::env::split_paths(path_var) {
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

/// Resolves the `git` binary: prefers system `PATH`, then an explicit or installed
/// MSYS2 pack (`<local>/packs/msys2-zsh/usr/bin/git.exe`), then common Windows
/// Git / MSYS2 installs, falling back to `"git"`.
pub fn git_executable(msys_dir: Option<&Path>) -> PathBuf {
    git_executable_with_path(std::env::var_os("PATH").as_deref(), msys_dir)
}

/// Runs a read-only `git` command with `--no-optional-locks` so background status
/// checks never contend on `.git/index.lock` with user or agent commands.
fn git_readonly(cwd: &str, args: &[&str], msys_dir: Option<&Path>) -> Option<String> {
    let mut cmd = Command::new(git_executable(msys_dir));
    cmd.arg("--no-optional-locks").args(args).current_dir(native(cwd));
    let out = crate::shell::quiet(&mut cmd).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Runs a mutating `git` command (staging, checkout, rm) and returns stderr on failure.
fn git_mutate(cwd: &str, args: &[&str], msys_dir: Option<&Path>) -> Result<String, String> {
    let mut cmd = Command::new(git_executable(msys_dir));
    cmd.args(args).current_dir(native(cwd));
    let out = crate::shell::quiet(&mut cmd).output().map_err(|e| format!("Failed to run git: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("git exited with status {}", out.status)
        };
        Err(msg)
    }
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
        branch: None,
        ahead: 0,
        behind: 0,
        files: BTreeMap::new(),
        ignored: Vec::new(),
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

fn resolve_repo_rel(path: &str, msys_dir: Option<&Path>) -> Option<(String, String)> {
    let p = normalize(path);
    let dir = existing_dir_for(&p);
    let top = git_readonly(&dir, &["rev-parse", "--show-toplevel"], msys_dir)?;
    let root = normalize(top.trim());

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

#[allow(dead_code)]
pub fn status(dir: &str) -> GitState {
    status_with_msys(dir, None)
}

pub fn status_with_msys(dir: &str, msys_dir: Option<&Path>) -> GitState {
    let Some(top) = git_readonly(dir, &["rev-parse", "--show-toplevel"], msys_dir) else {
        return empty(None);
    };
    let root = normalize(top.trim());
    // --ignored=matching reports an ignored directory once instead of every file inside it.
    match git_readonly(
        &root,
        &[
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--untracked-files=normal",
            "--ignored=matching",
        ],
        msys_dir,
    ) {
        Some(out) => parse(&root, &out),
        None => empty(Some(root)),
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

fn after(r: &str, n: usize) -> String {
    r.splitn(n + 1, ' ').nth(n).unwrap_or("").to_string()
}

pub fn parse(root: &str, out: &str) -> GitState {
    let mut branch: Option<String> = None;
    let (mut ahead, mut behind) = (0i64, 0i64);
    let mut files = BTreeMap::new();
    let mut ignored = Vec::new();
    let recs: Vec<&str> = out.split('\0').collect();
    let mut i = 0;
    while i < recs.len() {
        let r = recs[i];
        if let Some(b) = r.strip_prefix("# branch.head ") {
            branch = if b == "(detached)" { None } else { Some(b.to_string()) };
        } else if let Some(ab) = r.strip_prefix("# branch.ab ") {
            let mut it = ab.split(' ');
            ahead = it.next().and_then(|x| x.trim_start_matches('+').parse().ok()).unwrap_or(0);
            behind = it.next().and_then(|x| x.trim_start_matches('-').parse().ok()).unwrap_or(0);
        } else if r.starts_with('1') {
            let xy = r.split(' ').nth(1).unwrap_or("");
            files.insert(join(root, &after(r, 8)), code(xy).to_string());
        } else if r.starts_with('2') {
            files.insert(join(root, &after(r, 9)), "R".to_string());
            i += 1;
        } else if r.starts_with('u') {
            files.insert(join(root, &after(r, 10)), "C".to_string());
        } else if let Some(p) = r.strip_prefix("? ") {
            files.insert(join(root, p), "U".to_string());
        } else if let Some(p) = r.strip_prefix("! ") {
            ignored.push(join(root, p));
        }
        i += 1;
    }
    GitState {
        root: Some(normalize(root)),
        branch,
        ahead,
        behind,
        files,
        ignored,
    }
}

/// The file as it is in HEAD.
pub fn show(path: &str) -> Option<String> {
    show_with_msys(path, None)
}

pub fn show_with_msys(path: &str, msys_dir: Option<&Path>) -> Option<String> {
    let (root, rel) = resolve_repo_rel(path, msys_dir)?;
    git_readonly(&root, &["show", &format!("HEAD:{rel}")], msys_dir)
}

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

/// Reverts a single file back to `HEAD` (`git --literal-pathspecs checkout HEAD -- <rel>`). If the file
/// does not exist in `HEAD` (untracked or newly staged), unstages it from the index
/// and moves it to trash (falling back to deletion if trash is unavailable).
#[allow(dead_code)]
pub fn revert_file(path: &str) -> Result<(), String> {
    revert_file_with_msys(path, None)
}

pub fn revert_file_with_msys(path: &str, msys_dir: Option<&Path>) -> Result<(), String> {
    let (root, rel) = resolve_repo_rel(path, msys_dir)
        .ok_or_else(|| format!("Path is not inside a git repository: {path}"))?;

    let in_head = git_readonly(&root, &["cat-file", "-e", &format!("HEAD:{rel}")], msys_dir).is_some();
    if in_head {
        git_mutate(&root, &["--literal-pathspecs", "checkout", "HEAD", "--", &rel], msys_dir).map(|_| ())
    } else {
        // Unstage if newly added to the index; ignore if it was purely untracked.
        let _ = git_mutate(
            &root,
            &["--literal-pathspecs", "rm", "--cached", "--quiet", "--ignore-unmatch", "--", &rel],
            msys_dir,
        );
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn porcelain() {
        let out = "# branch.head main\0# branch.ab +2 -1\x001 .M N... 100644 100644 100644 a b src/a b.ts\0? new.txt\0! node_modules/\x002 R. N... 100644 100644 100644 a b R100 to.ts\0from.ts\0";
        let s = parse("C:/r", out);
        assert_eq!(s.branch.as_deref(), Some("main"));
        assert_eq!(s.ahead, 2);
        assert_eq!(s.behind, 1);
        assert_eq!(s.files.get("C:/r/src/a b.ts").map(String::as_str), Some("M"));
        assert_eq!(s.files.get("C:/r/new.txt").map(String::as_str), Some("U"));
        assert_eq!(s.files.get("C:/r/to.ts").map(String::as_str), Some("R"));
        assert_eq!(s.ignored, vec!["C:/r/node_modules".to_string()]);

        // Verify JSON shape matches TypeScript GitState 1:1.
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["root"], "C:/r");
        assert_eq!(v["branch"], "main");
        assert_eq!(v["ahead"], 2);
        assert_eq!(v["behind"], 1);
        assert_eq!(v["files"]["C:/r/src/a b.ts"], "M");
        assert_eq!(v["ignored"][0], "C:/r/node_modules");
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
        let dir = std::env::temp_dir().join(format!("byndery-git-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = normalize_path(&dir);

        let run_git = |args: &[&str]| {
            let out = Command::new("git").args(args).current_dir(&dir).output().unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };

        run_git(&["init"]);
        run_git(&["config", "core.autocrlf", "false"]);
        run_git(&["config", "user.email", "test@byndery.local"]);
        run_git(&["config", "user.name", "Byndery Test"]);

        let tracked = dir.join("hello.txt");
        std::fs::write(&tracked, "v1\n").unwrap();
        run_git(&["add", "hello.txt"]);
        run_git(&["commit", "-m", "init"]);

        let tracked_str = normalize_path(&tracked);
        assert_eq!(show(&tracked_str).as_deref(), Some("v1\n"));

        // Modify, stage, then revert back to HEAD.
        std::fs::write(&tracked, "v2\n").unwrap();
        let st = status(&root);
        assert_eq!(st.files.get(&tracked_str).map(String::as_str), Some("M"));

        stage_file(&tracked_str).unwrap();
        revert_file(&tracked_str).unwrap();
        assert_eq!(std::fs::read_to_string(&tracked).unwrap(), "v1\n");
        assert!(status(&root).files.is_empty());

        // Untracked file revert removes it.
        let untracked = dir.join("scratch.txt");
        std::fs::write(&untracked, "temp\n").unwrap();
        let untracked_str = normalize_path(&untracked);
        assert_eq!(status(&root).files.get(&untracked_str).map(String::as_str), Some("U"));
        revert_file(&untracked_str).unwrap();
        assert!(!untracked.exists());
        assert!(status(&root).files.is_empty());

        // Newly staged (not in HEAD) file revert unstages and removes it.
        let added = dir.join("added.txt");
        std::fs::write(&added, "new\n").unwrap();
        let added_str = normalize_path(&added);
        stage_file(&added_str).unwrap();
        assert_eq!(status(&root).files.get(&added_str).map(String::as_str), Some("A"));
        revert_file(&added_str).unwrap();
        assert!(!added.exists());
        assert!(status(&root).files.is_empty());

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
        revert_file(&glob_str).unwrap();
        assert!(!glob_named.exists());
        assert!(sibling.exists());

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

        let _ = std::fs::remove_dir_all(dir);
    }
}
