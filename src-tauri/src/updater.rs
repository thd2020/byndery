//! Updates from GitHub Releases. Every download is checked against the
//! SHA-256 digest GitHub publishes, or the release's .sha256 file. Windows
//! installs and Linux AppImages update themselves; the other packages open
//! the release page. Asset names are the same as 0.0.1's, so its updater
//! finds this version's files too.

use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const REPO: &str = "thd2020/byndery";
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Nsis,
    AppImage,
    Manual,
}

pub fn target() -> (&'static str, &'static str, Kind) {
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    if cfg!(windows) {
        let exe = std::env::current_exe().unwrap_or_default();
        let nsis = exe.parent().map(|d| d.join("uninstall.exe").exists()).unwrap_or(false);
        ("win", arch, if nsis { Kind::Nsis } else { Kind::Manual })
    } else if cfg!(target_os = "linux") {
        ("linux", arch, if std::env::var_os("APPIMAGE").is_some() { Kind::AppImage } else { Kind::Manual })
    } else {
        ("mac", arch, Kind::Manual)
    }
}

pub fn asset_name(version: &str, os: &str, arch: &str, kind: Kind) -> String {
    let ext = if kind == Kind::AppImage { "AppImage" } else if os == "win" { "exe" } else { "dmg" };
    // AppImages carry the Linux arch name: x86_64, arm64.
    let arch = if kind == Kind::AppImage && arch == "x64" { "x86_64" } else { arch };
    format!("byndery-{version}-{os}-{arch}.{ext}")
}

/// SemVer 2.0.0 version comparison: parses `major.minor.patch`, optional `-pre`
/// identifiers (`0.1.0-beta.1 < 0.1.0`), and ignores `+build` metadata.
pub fn compare(a: &str, b: &str) -> Ordering {
    fn split_semver(raw: &str) -> (Vec<u64>, Option<&str>) {
        let trimmed = raw.trim().trim_start_matches(['v', 'V']);
        let without_build = trimmed.split('+').next().unwrap_or(trimmed);
        let (core, pre) = match without_build.split_once('-') {
            Some((c, p)) if !p.is_empty() => (c, Some(p)),
            Some((c, _)) => (c, None),
            None => (without_build, None),
        };
        let nums = core.split('.').map(|p| p.parse::<u64>().unwrap_or(0)).collect();
        (nums, pre)
    }

    fn cmp_pre(a: &str, b: &str) -> Ordering {
        let mut ia = a.split('.');
        let mut ib = b.split('.');
        loop {
            match (ia.next(), ib.next()) {
                (None, None) => return Ordering::Equal,
                (None, Some(_)) => return Ordering::Less,
                (Some(_), None) => return Ordering::Greater,
                (Some(pa), Some(pb)) => {
                    let ord = match (pa.parse::<u64>(), pb.parse::<u64>()) {
                        (Ok(na), Ok(nb)) => na.cmp(&nb),
                        // Numeric identifiers always have lower precedence than non-numeric.
                        (Ok(_), Err(_)) => Ordering::Less,
                        (Err(_), Ok(_)) => Ordering::Greater,
                        (Err(_), Err(_)) => pa.cmp(pb),
                    };
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
            }
        }
    }

    let (x, pre_a) = split_semver(a);
    let (y, pre_b) = split_semver(b);
    for i in 0..x.len().max(y.len()) {
        let o = x.get(i).unwrap_or(&0).cmp(y.get(i).unwrap_or(&0));
        if o != Ordering::Equal {
            return o;
        }
    }
    match (pre_a, pre_b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(pa), Some(pb)) => cmp_pre(pa, pb),
    }
}

pub struct Updater {
    state: Mutex<Value>,
    release: Mutex<Option<Value>>,
    installer: Mutex<Option<PathBuf>>,
    checking: tokio::sync::Mutex<()>,
    data: PathBuf,
}

fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

fn find_asset(release: &Value, name: &str) -> Option<Value> {
    release["assets"]
        .as_array()
        .and_then(|a| a.iter().find(|x| x["name"].as_str().map(|n| n.eq_ignore_ascii_case(name)).unwrap_or(false)).cloned())
}

impl Updater {
    pub fn new(data: PathBuf) -> Updater {
        let (_, _, kind) = target();
        let packaged = !cfg!(debug_assertions);
        let auto = std::fs::read_to_string(data.join("update-settings.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .map(|v| v["autoEnabled"] != json!(false))
            .unwrap_or(true);
        let state = json!({
            "currentVersion": version(), "availableVersion": null, "releasePage": null, "status": "idle", "progress": 0,
            "canCheck": packaged, "supportsAutoUpdate": packaged && kind != Kind::Manual, "installSupported": false,
            "canInstall": false, "autoEnabled": auto, "error": null
        });
        Updater { state: Mutex::new(state), release: Mutex::new(None), installer: Mutex::new(None), checking: tokio::sync::Mutex::new(()), data }
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.data.join("updates")
    }

    pub fn get(&self) -> Value {
        self.state.lock().unwrap().clone()
    }

    fn patch(&self, app: &AppHandle, p: Value) {
        let s = {
            let mut s = self.state.lock().unwrap();
            if let (Some(o), Some(n)) = (s.as_object_mut(), p.as_object()) {
                for (k, v) in n {
                    o.insert(k.clone(), v.clone());
                }
            }
            s.clone()
        };
        let _ = app.emit("updates:changed", s);
    }

    pub fn set_enabled(&self, app: &AppHandle, on: bool) -> Value {
        let _ = std::fs::create_dir_all(&self.data);
        let _ = std::fs::write(self.data.join("update-settings.json"), json!({ "autoEnabled": on }).to_string());
        self.patch(app, json!({ "autoEnabled": on }));
        self.get()
    }

    pub async fn check(&self, app: &AppHandle) -> Value {
        if cfg!(debug_assertions) {
            return self.get();
        }
        let Ok(_g) = self.checking.try_lock() else { return self.get() };
        self.patch(app, json!({ "status": "checking", "error": null, "progress": 0 }));
        match self.check_inner(app).await {
            Ok(()) => {}
            Err(e) => self.patch(app, json!({ "status": "error", "error": e })),
        }
        self.get()
    }

    async fn check_inner(&self, app: &AppHandle) -> Result<(), String> {
        let (os, arch, kind) = target();
        let release = fetch_release(os, arch, kind).await?;
        let tag = release["tag_name"].as_str().unwrap_or("").to_string();
        let ver = tag.trim_start_matches('v').to_string();
        let page = release["html_url"].clone();
        if compare(&ver, &version()) != Ordering::Greater {
            *self.release.lock().unwrap() = None;
            self.patch(app, json!({ "status": "idle", "availableVersion": null, "releasePage": page, "installSupported": false, "canInstall": false }));
            return Ok(());
        }
        let name = asset_name(&ver, os, arch, kind);
        let asset = find_asset(&release, &name);
        *self.release.lock().unwrap() = Some(release.clone());
        let supported = kind != Kind::Manual && asset.is_some();
        self.patch(app, json!({ "availableVersion": ver, "releasePage": page, "installSupported": supported, "canInstall": false, "status": "idle", "progress": 0 }));
        if supported && self.get()["autoEnabled"] == json!(true) {
            self.download(app, &asset.unwrap(), &tag).await?;
        }
        Ok(())
    }

    async fn download(&self, app: &AppHandle, asset: &Value, tag: &str) -> Result<PathBuf, String> {
        let name = asset["name"].as_str().unwrap_or("").to_string();
        let url = asset["browser_download_url"].as_str().unwrap_or("").to_string();
        let size = asset["size"].as_u64().unwrap_or(0);
        let expected = match asset["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")) {
            Some(d) => d.to_lowercase(),
            None => sidecar(&format!("https://github.com/{REPO}/releases/download/{tag}/{name}"), &name).await.ok_or(format!("No SHA-256 checksum was published for {name}"))?,
        };
        let dir = self.updates_dir();
        tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
        cleanup_stale_updates(&dir, &name).await;
        let file = dir.join(&name);
        if tokio::fs::try_exists(&file).await.unwrap_or(false) && sha256_file_async(&file).await == expected {
            return Ok(self.ready(app, file));
        }
        let part = dir.join(format!("{name}.part"));
        let resp = download_client().get(&url).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Could not download {name}"));
        }
        let mut out = tokio::fs::File::create(&part).await.map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut got = 0u64;
        let mut last = 0f64;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| e.to_string())?;
            out.write_all(&chunk).await.map_err(|e| e.to_string())?;
            hasher.update(&chunk);
            got += chunk.len() as u64;
            let p = if size > 0 { got as f64 / size as f64 } else { 0.0 };
            if p - last > 0.02 {
                last = p;
                self.patch(app, json!({ "status": "downloading", "progress": p.min(1.0) }));
            }
        }
        out.flush().await.map_err(|e| e.to_string())?;
        drop(out);
        if hex::encode(hasher.finalize()) != expected {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(format!("Checksum mismatch for {name}"));
        }
        tokio::fs::rename(&part, &file).await.map_err(|e| e.to_string())?;
        Ok(self.ready(app, file))
    }

    fn ready(&self, app: &AppHandle, file: PathBuf) -> PathBuf {
        *self.installer.lock().unwrap() = Some(file.clone());
        self.patch(app, json!({ "status": "ready", "canInstall": true, "progress": 1 }));
        file
    }

    pub async fn install_now(&self, app: &AppHandle) -> Value {
        let s = self.get();
        let (os, arch, kind) = target();
        if kind == Kind::Manual || s["installSupported"] != json!(true) {
            if let Some(page) = s["releasePage"].as_str() {
                use tauri_plugin_opener::OpenerExt;
                let _ = app.opener().open_url(page, None::<&str>);
            }
            return self.get();
        }
        let have_installer = self.installer.lock().unwrap().as_ref().map(|p| p.is_file()).unwrap_or(false);
        if !have_installer {
            let release = self.release.lock().unwrap().clone();
            let Some(release) = release else { return self.get() };
            let ver = s["availableVersion"].as_str().unwrap_or("").to_string();
            let name = asset_name(&ver, os, arch, kind);
            let asset = find_asset(&release, &name);
            let Some(asset) = asset else {
                self.patch(app, json!({ "status": "error", "error": format!("The release has no installer for {os} {arch}") }));
                return self.get();
            };
            if let Err(e) = self.download(app, &asset, release["tag_name"].as_str().unwrap_or("")).await {
                self.patch(app, json!({ "status": "error", "error": e }));
                return self.get();
            }
        }
        self.patch(app, json!({ "error": null }));
        match self.install(true) {
            Ok(()) => app.exit(0),
            Err(e) => self.patch(app, json!({ "status": "error", "error": e, "canInstall": true })),
        }
        self.get()
    }

    /// On quit, in automatic mode, a downloaded update installs without reopening byndery.
    pub fn install_on_quit(&self) {
        if self.get()["autoEnabled"] == json!(true) && self.get()["status"] == json!("ready") {
            let _ = self.install(false);
        }
    }

    fn install(&self, relaunch: bool) -> Result<(), String> {
        let file = self.installer.lock().unwrap().clone().ok_or("Nothing to install")?;
        let (_, _, kind) = target();
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let result = match kind {
            Kind::Nsis => install_nsis(&file, &exe, relaunch),
            Kind::AppImage => {
                let dest = PathBuf::from(std::env::var_os("APPIMAGE").ok_or("not an AppImage")?);
                let staged = dest.with_extension("new");
                std::fs::copy(&file, &staged).map_err(|e| e.to_string())?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755));
                }
                std::fs::rename(&staged, &dest).map_err(|e| e.to_string())?;
                let _ = std::fs::remove_file(&file);
                if relaunch {
                    let _ = std::process::Command::new(&dest).spawn();
                }
                Ok(())
            }
            Kind::Manual => Err("The update cannot replace this installation.".into()),
        };
        if result.is_ok() {
            *self.installer.lock().unwrap() = None;
        }
        result
    }
}

/// Removes stale installer files and partial downloads from earlier updates.
async fn cleanup_stale_updates(dir: &Path, keep_name: &str) {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else { return };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.eq_ignore_ascii_case(keep_name) {
            continue;
        }
        if let Ok(ft) = entry.file_type().await {
            if ft.is_file() || ft.is_symlink() {
                let _ = tokio::fs::remove_file(entry.path()).await;
            }
        }
    }
}

/// Command-line flags for silent NSIS updates: `/S` skips UI, `/UPDATE` preserves
/// install location and options without running the uninstall pass, and `/R`
/// reopens byndery unelevated via `nsis_tauri_utils::RunAsUser` afterwards.
#[cfg_attr(not(windows), allow(dead_code))]
fn nsis_update_args(relaunch: bool) -> &'static str {
    if relaunch {
        "/S /UPDATE /R"
    } else {
        "/S /UPDATE"
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn format_shell_execute_error(ret: isize, last_err: u32) -> String {
    const ERROR_CANCELLED: u32 = 1223;
    const SE_ERR_ACCESSDENIED: isize = 5;
    const ERROR_FILE_NOT_FOUND: isize = 2;
    const ERROR_PATH_NOT_FOUND: isize = 3;

    if last_err == ERROR_CANCELLED {
        return "Administrator permission was cancelled.".into();
    }
    match ret {
        SE_ERR_ACCESSDENIED => "Administrator permission was denied or cancelled.".into(),
        ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => "The downloaded installer could not be found.".into(),
        _ if last_err != 0 => format!(
            "Could not launch the installer (code {ret}: {}).",
            std::io::Error::from_raw_os_error(last_err as i32)
        ),
        _ => format!("Could not launch the installer (ShellExecuteW code {ret})."),
    }
}

/// Runs the per-machine NSIS installer silently via Win32 `ShellExecuteW` (`"runas"`).
///
/// Using `Command::new().spawn()` (`CreateProcessW`) fails with `ERROR_ELEVATION_REQUIRED`
/// (740) because the per-machine installer carries `RequestExecutionLevel admin`.
/// `ShellExecuteW` triggers UAC cleanly and lets the elevated installer wait for byndery to quit.
fn install_nsis(file: &Path, _exe: &Path, relaunch: bool) -> Result<(), String> {
    if !file.is_file() {
        return Err("The downloaded installer could not be found.".into());
    }

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::{GetLastError, SetLastError};

        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: isize,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }

        const SW_SHOWNORMAL: i32 = 1;

        let to_wide = |s: &std::ffi::OsStr| -> Vec<u16> {
            s.encode_wide().chain(std::iter::once(0)).collect()
        };

        let verb: Vec<u16> = "runas\0".encode_utf16().collect();
        let file_w = to_wide(file.as_os_str());
        let params: Vec<u16> = format!("{}\0", nsis_update_args(relaunch)).encode_utf16().collect();
        let dir_w = file.parent().map(|p| to_wide(p.as_os_str()));
        let dir_ptr = dir_w.as_ref().map_or(std::ptr::null(), |v| v.as_ptr());

        let (ret, last_err) = unsafe {
            SetLastError(0);
            let r = ShellExecuteW(0, verb.as_ptr(), file_w.as_ptr(), params.as_ptr(), dir_ptr, SW_SHOWNORMAL);
            let err = GetLastError();
            (r, err)
        };
        if ret > 32 {
            Ok(())
        } else {
            Err(format_shell_execute_error(ret, last_err))
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (file, relaunch);
        Err("NSIS updates are only supported on Windows.".into())
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(format!("byndery/{}", version()))
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .build()
        .unwrap()
}

fn download_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(format!("byndery/{}", version()))
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .read_timeout(HTTP_REQUEST_TIMEOUT)
        .build()
        .unwrap()
}

async fn sha256_file_async(p: &Path) -> String {
    let Ok(mut f) = tokio::fs::File::open(p).await else { return String::new() };
    let mut h = Sha256::new();
    // Heap-allocate the read buffer so the async state machine stays tiny on
    // Windows' 1 MB UI/IPC thread stack (avoids 0xc00000fd stack overflow).
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match f.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => h.update(&buf[..n]),
            Err(_) => return String::new(),
        }
    }
    hex::encode(h.finalize())
}

async fn sidecar(url: &str, name: &str) -> Option<String> {
    let text = client().get(format!("{url}.sha256")).send().await.ok()?.text().await.ok()?;
    let mut it = text.split_whitespace();
    let (hash, file) = (it.next()?, it.next()?.trim_start_matches('*'));
    (hash.len() == 64 && file.eq_ignore_ascii_case(name)).then(|| hash.to_lowercase())
}

/// The latest release, from the API or, when it is rate-limited, from the release page and .sha256 files.
async fn fetch_release(os: &str, arch: &str, kind: Kind) -> Result<Value, String> {
    let api = client().get(format!("https://api.github.com/repos/{REPO}/releases/latest")).header("Accept", "application/vnd.github+json").send().await;
    if let Ok(r) = api {
        if r.status().is_success() {
            return r.json::<Value>().await.map_err(|e| e.to_string());
        }
    }
    let no_redirect = reqwest::Client::builder()
        .user_agent(format!("byndery/{}", version()))
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let r = no_redirect.head(format!("https://github.com/{REPO}/releases/latest")).send().await.map_err(|e| e.to_string())?;
    let page = r.headers().get("location").and_then(|l| l.to_str().ok()).ok_or("GitHub could not be reached")?.to_string();
    let tag = page.rsplit('/').next().unwrap_or("").to_string();
    let ver = tag.trim_start_matches('v');
    let name = asset_name(ver, os, arch, kind);
    let url = format!("https://github.com/{REPO}/releases/download/{tag}/{name}");
    let assets = match sidecar(&url, &name).await {
        Some(d) => json!([{ "name": name, "browser_download_url": url, "size": 0, "digest": format!("sha256:{d}") }]),
        None => json!([]),
    };
    Ok(json!({ "tag_name": tag, "html_url": page, "assets": assets }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_match_0_0_1() {
        assert_eq!(asset_name("0.0.2", "win", "x64", Kind::Nsis), "byndery-0.0.2-win-x64.exe");
        assert_eq!(asset_name("0.0.2", "linux", "x64", Kind::AppImage), "byndery-0.0.2-linux-x86_64.AppImage");
        assert_eq!(asset_name("0.0.2", "linux", "arm64", Kind::AppImage), "byndery-0.0.2-linux-arm64.AppImage");
        assert_eq!(asset_name("0.0.2", "mac", "arm64", Kind::Manual), "byndery-0.0.2-mac-arm64.dmg");
        assert_eq!(compare("0.0.10", "0.0.9"), Ordering::Greater);
        assert_eq!(compare("v0.0.2", "0.0.2"), Ordering::Equal);
    }

    #[test]
    fn semver_prerelease_precedence() {
        assert_eq!(compare("0.1.0-beta.1", "0.1.0"), Ordering::Less);
        assert_eq!(compare("0.1.0", "0.1.0-beta.1"), Ordering::Greater);
        assert_eq!(compare("0.1.0-alpha", "0.1.0-alpha.1"), Ordering::Less);
        assert_eq!(compare("0.1.0-alpha.1", "0.1.0-alpha.beta"), Ordering::Less);
        assert_eq!(compare("0.1.0-alpha.beta", "0.1.0-beta"), Ordering::Less);
        assert_eq!(compare("0.1.0-beta", "0.1.0-beta.2"), Ordering::Less);
        assert_eq!(compare("0.1.0-beta.2", "0.1.0-beta.11"), Ordering::Less);
        assert_eq!(compare("0.1.0-beta.11", "0.1.0-rc.1"), Ordering::Less);
        assert_eq!(compare("0.1.0-rc.1", "0.1.0"), Ordering::Less);
        assert_eq!(compare("v0.2.0-rc.1+build.42", "0.2.0-rc.1+build.99"), Ordering::Equal);
        assert_eq!(compare("0.1.0-beta.1", "0.0.9"), Ordering::Greater);
    }

    #[test]
    fn case_insensitive_asset_lookup() {
        let release = json!({
            "assets": [
                { "name": "Byndery-0.2.0-Win-X64.EXE", "browser_download_url": "https://example.com/a.exe" }
            ]
        });
        assert!(find_asset(&release, "byndery-0.2.0-win-x64.exe").is_some());
        assert!(find_asset(&release, "byndery-0.2.0-mac-arm64.dmg").is_none());
    }

    #[tokio::test]
    async fn cleanup_removes_stale_installers() {
        let tmp = std::env::temp_dir().join(format!("byndery-updater-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&tmp).await.unwrap();
        let keep = tmp.join("byndery-0.2.0-win-x64.exe");
        let old = tmp.join("byndery-0.1.0-win-x64.exe");
        let part = tmp.join("byndery-0.2.0-win-x64.exe.part");
        tokio::fs::write(&keep, b"new").await.unwrap();
        tokio::fs::write(&old, b"old").await.unwrap();
        tokio::fs::write(&part, b"partial").await.unwrap();

        cleanup_stale_updates(&tmp, "byndery-0.2.0-win-x64.exe").await;

        assert!(tokio::fs::try_exists(&keep).await.unwrap());
        assert!(!tokio::fs::try_exists(&old).await.unwrap());
        assert!(!tokio::fs::try_exists(&part).await.unwrap());
        assert_eq!(sha256_file_async(&keep).await.len(), 64);

        let _ = tokio::fs::remove_dir_all(&tmp).await;
    }

    #[test]
    fn nsis_args_and_shell_execute_errors() {
        assert_eq!(nsis_update_args(true), "/S /UPDATE /R");
        assert_eq!(nsis_update_args(false), "/S /UPDATE");
        assert_eq!(format_shell_execute_error(5, 1223), "Administrator permission was cancelled.");
        assert_eq!(format_shell_execute_error(5, 0), "Administrator permission was denied or cancelled.");
        assert_eq!(format_shell_execute_error(2, 2), "The downloaded installer could not be found.");
        assert!(format_shell_execute_error(31, 0).contains("31"));
        let _ = client();
        let _ = download_client();
    }

    #[test]
    fn failed_install_preserves_staged_installer() {
        let tmp = std::env::temp_dir().join(format!("byndery-upd-keep-{}", uuid::Uuid::new_v4()));
        let updater = Updater::new(tmp.clone());
        let missing = tmp.join("missing-setup.exe");
        *updater.installer.lock().unwrap() = Some(missing.clone());
        let err = updater.install(true).unwrap_err();
        assert!(!err.is_empty());
        assert_eq!(updater.installer.lock().unwrap().as_ref(), Some(&missing));
    }

    #[test]
    fn async_futures_stay_small_for_ui_thread_stack() {
        let p = PathBuf::from("byndery.exe");
        let f_hash = sha256_file_async(&p);
        assert!(
            std::mem::size_of_val(&f_hash) < 4096,
            "sha256_file_async future too large: {} bytes",
            std::mem::size_of_val(&f_hash)
        );
        let f_rel = fetch_release("win", "x64", Kind::Nsis);
        assert!(
            std::mem::size_of_val(&f_rel) < 4096,
            "fetch_release future too large: {} bytes",
            std::mem::size_of_val(&f_rel)
        );
    }
}
