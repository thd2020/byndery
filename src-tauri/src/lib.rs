//! byndery's backend: multi-window multi-shell terminals, binary PTY channels,
//! lossless file I/O & baselines, git, FTS5 command memory, optional packs,
//! system fonts, Claude Code IDE bridge, universal MCP server, and local CLI IPC.

#![warn(clippy::large_futures)]

mod claude_ide;
mod ctl_ipc;
mod editors;
mod elevated_pty;
mod files;
mod fonts;
mod git;
mod handoff;
mod history;
mod inspect;
mod integrate;
mod lsp;
mod mcp_server;
mod office;
mod office_server;
mod packs;
mod paths;
mod pty;
mod redact;
mod settings;
mod shell;
mod symbols;
mod updater;

use ctl_ipc::{IntegrationHub, OpenEditorInfo, SelectionSnapshot, UiAction};
use paths::{normalize, Dirs};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::ipc::{Channel, Response};
use tauri::menu::{Menu, MenuItemBuilder, PredefinedMenuItem};
#[cfg(any(windows, target_os = "macos"))]
use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, State, UserAttentionType, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

struct WindowStateSave {
    timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pending: Mutex<Value>,
}

impl Default for WindowStateSave {
    fn default() -> Self {
        Self {
            timer: Mutex::new(None),
            pending: Mutex::new(json!({})),
        }
    }
}

struct Servers {
    claude: Option<claude_ide::ClaudeIdeServer>,
    mcp: Option<mcp_server::McpServer>,
    ctl: Option<ctl_ipc::CtlServer>,
    office: Option<office_server::OfficeServer>,
}

struct App {
    dirs: Dirs,
    settings: Arc<settings::Store>,
    sessions: pty::Sessions,
    watchers: files::Watchers,
    baselines: files::Baselines,
    history: Arc<history::History>,
    updater: updater::Updater,
    packs: Arc<packs::PackManager>,
    lsp: Arc<lsp::LspManager>,
    probed_files: Mutex<std::collections::VecDeque<std::path::PathBuf>>,
    hub: Arc<IntegrationHub>,
    servers: Mutex<Servers>,
    server_sync_lock: Arc<tokio::sync::Mutex<()>>,
    office_server_lock: Arc<tokio::sync::Mutex<()>>,
    handoff_windows: Mutex<HashSet<String>>,
    waiting_handoffs: Mutex<HashMap<String, Vec<u32>>>,
    main_handoff_claimed: Mutex<bool>,
    ready_windows: Mutex<HashSet<String>>,
    force_close_windows: Mutex<HashSet<String>>,
    #[cfg(windows)]
    window_shadow_disabled: Mutex<HashSet<String>>,
    queued_actions: Mutex<Vec<UiAction>>,
    window_waits: Mutex<HashMap<String, Vec<String>>>,
    window_diffs: Mutex<HashMap<String, Vec<String>>>,
    window_profiles: Mutex<HashMap<String, String>>,
    window_workspaces: Mutex<HashMap<String, String>>,
    cached_state: Mutex<Value>,
    state_saver: WindowStateSave,
    launched_for_handoff: bool,
    isolated: bool,
    initial_folder: Option<String>,
    menu: Mutex<Option<(u64, tokio::sync::oneshot::Sender<Option<String>>)>>,
    menu_seq: Mutex<u64>,
    window_seq: Mutex<u32>,
}

type R<T> = Result<T, String>;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowLaunchSpec {
    profile_id: Option<String>,
    cwd: Option<String>,
    layout: Option<String>,
    open_file: Option<String>,
    line: Option<u32>,
    col: Option<u32>,
    diff_left: Option<String>,
    diff_right: Option<String>,
    wait_id: Option<String>,
    elevated: Option<bool>,
    handoff: Option<bool>,
    #[serde(skip)]
    handoff_id: Option<u32>,
}

// Persistent window state (bounds, maximized, last workspace) in `<data>/state.json`.

fn state_path(dirs: &Dirs) -> std::path::PathBuf {
    dirs.data.join("state.json")
}

fn load_state(dirs: &Dirs) -> Value {
    std::fs::read_to_string(state_path(dirs))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| json!({}))
}

fn save_state_now(dirs: &Dirs, patch: Value) {
    let mut s = load_state(dirs);
    if let (Some(o), Some(p)) = (s.as_object_mut(), patch.as_object()) {
        for (k, v) in p {
            o.insert(k.clone(), v.clone());
        }
    }
    let path = state_path(dirs);
    let tmp = dirs
        .data
        .join(format!(".state.json.{}.tmp", uuid::Uuid::new_v4()));
    if std::fs::write(&tmp, s.to_string()).is_ok() {
        if settings::rename_with_retry(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    } else {
        let _ = std::fs::remove_file(&tmp);
    }
}

fn schedule_state_save(app: &AppHandle, patch: Value) {
    let st: State<App> = app.state();
    {
        if let (Some(cs), Some(p)) = (st.cached_state.lock().unwrap_or_else(|e| e.into_inner()).as_object_mut(), patch.as_object()) {
            for (k, v) in p {
                cs.insert(k.clone(), v.clone());
            }
        }
        let mut pending = st.state_saver.pending.lock().unwrap_or_else(|e| e.into_inner());
        if let (Some(o), Some(p)) = (pending.as_object_mut(), patch.as_object()) {
            for (k, v) in p {
                o.insert(k.clone(), v.clone());
            }
        }
    }
    let dirs = st.dirs.clone();
    let app_clone = app.clone();
    let mut slot = st.state_saver.timer.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(h) = slot.take() {
        h.abort();
    }
    *slot = Some(tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let to_save = {
            let st: State<App> = app_clone.state();
            let mut p = st.state_saver.pending.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *p, json!({}))
        };
        if to_save.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
            let _ = tauri::async_runtime::spawn_blocking(move || save_state_now(&dirs, to_save)).await;
        }
    }));
}

fn windows_build() -> Option<u32> {
    static BUILD: OnceLock<Option<u32>> = OnceLock::new();
    *BUILD.get_or_init(|| {
        #[cfg(windows)]
        {
            let key = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
                .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
                .ok()?;
            let b: String = key.get_value("CurrentBuildNumber").ok()?;
            b.parse().ok()
        }
        #[cfg(not(windows))]
        {
            None
        }
    })
}

fn os_prefers_dark() -> bool {
    #[cfg(windows)]
    {
        if let Ok(key) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
            .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        {
            if let Ok(light) = key.get_value::<u32, _>("AppsUseLightTheme") {
                return light == 0;
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("defaults")
            .args(["read", "-g", "AppleInterfaceStyle"])
            .output()
        {
            return out.status.success()
                && String::from_utf8_lossy(&out.stdout)
                    .trim()
                    .eq_ignore_ascii_case("dark");
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(theme) = std::env::var("GTK_THEME") {
            let lower = theme.to_ascii_lowercase();
            if lower.contains("dark") {
                return true;
            }
            if lower.contains("light") {
                return false;
            }
        }
        if let Ok(out) = std::process::Command::new("gsettings")
            .args(["get", "org.gnome.desktop.interface", "color-scheme"])
            .output()
        {
            if out.status.success() {
                let txt = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
                if txt.contains("prefer-dark") {
                    return true;
                }
                if txt.contains("prefer-light") || txt.contains("default") {
                    return false;
                }
            }
        }
    }
    true
}

fn is_dark_theme(s: &Value) -> bool {
    match s["general"]["theme"].as_str() {
        Some("dark") => true,
        Some("light") => false,
        _ => os_prefers_dark(),
    }
}

fn theme_solid_bg_for_dark(dark: bool) -> tauri::window::Color {
    if dark {
        tauri::window::Color(18, 19, 22, 255)
    } else {
        tauri::window::Color(246, 247, 250, 255)
    }
}

fn theme_solid_bg(s: &Value) -> tauri::window::Color {
    theme_solid_bg_for_dark(is_dark_theme(s))
}

fn platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn resolve_profile_id_from_cached(
    cached: &[shell::Detected],
    s: &Value,
    requested: Option<&str>,
) -> String {
    if let Some(req) = requested.filter(|r| !r.is_empty()) {
        return req.to_string();
    }
    let default_id = s["general"]["defaultProfile"].as_str().unwrap_or("");
    let profiles_map = s["profiles"].as_object();
    let is_hidden = |id: &str| {
        profiles_map
            .and_then(|m| m.get(id))
            .and_then(|p| p.get("hidden"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    };
    if !default_id.is_empty()
        && !is_hidden(default_id)
        && cached.iter().any(|d| d.id == default_id)
    {
        return default_id.to_string();
    }
    cached
        .iter()
        .find(|d| !is_hidden(&d.id))
        .or_else(|| cached.first())
        .map(|d| d.id.clone())
        .unwrap_or_default()
}

/// Clamps a logical window rectangle `(x, y, w, h)` to a monitor's logical work area
/// `(wx, wy, ww, wh)` so borderless windows never overlap top bars (e.g. Seelen UI /
/// macOS menu bar) or taskbars or overflow off-screen when restored from `state.json`.
fn clamp_bounds_rect(
    (x, y, w, h): (f64, f64, f64, f64),
    (wx, wy, ww, wh): (f64, f64, f64, f64),
) -> (f64, f64, f64, f64) {
    let cw = w.clamp(320.0, ww.max(320.0));
    let ch = h.clamp(360.0, wh.max(360.0));
    let max_x = (wx + ww - cw).max(wx);
    let max_y = (wy + wh - ch).max(wy);
    let cx = x.clamp(wx, max_x);
    let cy = y.clamp(wy, max_y);
    (cx, cy, cw, ch)
}

fn clamp_bounds_to_work_area(
    app: &AppHandle,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Option<(f64, f64, f64, f64)> {
    let monitors = app.available_monitors().ok()?;
    if monitors.is_empty() {
        return None;
    }
    let center_x = x + w * 0.5;
    let center_y = y + h * 0.5;
    let pick = monitors
        .iter()
        .find(|m| {
            let scale = m.scale_factor();
            let mp = m.position().to_logical::<f64>(scale);
            let ms = m.size().to_logical::<f64>(scale);
            center_x >= mp.x
                && center_x <= mp.x + ms.width
                && center_y >= mp.y
                && center_y <= mp.y + ms.height
        })
        .or_else(|| {
            monitors.iter().find(|m| {
                let scale = m.scale_factor();
                let mp = m.position().to_logical::<f64>(scale);
                let ms = m.size().to_logical::<f64>(scale);
                x + w > mp.x + 60.0
                    && x < mp.x + ms.width - 60.0
                    && y + h > mp.y + 40.0
                    && y < mp.y + ms.height - 40.0
            })
        })?;
    let scale = pick.scale_factor();
    let wa = pick.work_area();
    let wp = wa.position.to_logical::<f64>(scale);
    let ws = wa.size.to_logical::<f64>(scale);
    Some(clamp_bounds_rect((x, y, w, h), (wp.x, wp.y, ws.width, ws.height)))
}

fn clamp_size_to_primary_work_area(app: &AppHandle, w: f64, h: f64) -> (f64, f64) {
    if let Ok(Some(m)) = app.primary_monitor() {
        let scale = m.scale_factor();
        let ws = m.work_area().size.to_logical::<f64>(scale);
        return (w.clamp(320.0, ws.width.max(320.0)), h.clamp(360.0, ws.height.max(360.0)));
    }
    (w.max(320.0), h.max(360.0))
}

/// Resolves the actual OS-supported window material for the current platform/build.
/// On Windows 10 (`build < 22000`), Mica and Tabbed are unsupported by DWM and fall back to `"solid"`.
fn effective_material_for_build(material: &str, win_build: Option<u32>) -> &'static str {
    #[cfg(windows)]
    {
        let build = win_build.unwrap_or(0);
        if build >= 22000 {
            match material {
                "mica" => "mica",
                "tabbed" => "tabbed",
                "acrylic" => "acrylic",
                _ => "solid",
            }
        } else {
            match material {
                "acrylic" if build == 0 || build >= 17134 => "acrylic",
                _ => "solid",
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = win_build;
        match material {
            "vibrancy" | "mica" | "tabbed" | "acrylic" => "vibrancy",
            _ => "solid",
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (material, win_build);
        "solid"
    }
}

fn is_window_translucent_for_build(s: &Value, win_build: Option<u32>) -> bool {
    let material = s["window"]["material"].as_str().unwrap_or("solid");
    let eff = effective_material_for_build(material, win_build);
    #[cfg(windows)]
    {
        eff != "solid"
    }
    #[cfg(target_os = "macos")]
    {
        let opacity = s["window"]["opacity"].as_f64().unwrap_or(1.0);
        eff != "solid" || opacity < 0.99
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (s, eff);
        false
    }
}

fn is_window_translucent(s: &Value) -> bool {
    is_window_translucent_for_build(s, windows_build())
}

fn sync_hub_workspaces(st: &App, primary: Option<&str>) {
    let mut folders: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_unique = |dir: &str| {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            return;
        }
        let norm = normalize(trimmed);
        let key = if cfg!(windows) {
            norm.to_ascii_lowercase()
        } else {
            norm.clone()
        };
        if seen.insert(key) {
            folders.push(norm);
        }
    };
    if let Some(p) = primary {
        push_unique(p);
    }
    let mut others: Vec<String> = st
        .window_workspaces
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .cloned()
        .collect();
    others.sort();
    for dir in others {
        push_unique(&dir);
    }
    st.hub.set_workspaces(folders.clone());
    let srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref c) = srv.claude {
        let _ = c.update_workspaces(folders.clone());
    }
    if let Some(ref m) = srv.mcp {
        let _ = m.update_workspace(folders.first().map(String::as_str));
    }
}

fn record_window_wait(st: &App, label: &str, wait_id: Option<&str>) {
    if let Some(wid) = wait_id.filter(|w| !w.is_empty()) {
        let mut map = st.window_waits.lock().unwrap_or_else(|e| e.into_inner());
        let list = map.entry(label.to_string()).or_default();
        if !list.iter().any(|x| x == wid) {
            list.push(wid.to_string());
        }
    }
}

fn remove_window_wait(st: &App, wait_id: &str) {
    let mut map = st.window_waits.lock().unwrap_or_else(|e| e.into_inner());
    for list in map.values_mut() {
        list.retain(|x| x != wait_id);
    }
    map.retain(|_, list| !list.is_empty());
}

fn record_window_diff(st: &App, label: &str, tab_name: &str) {
    if tab_name.is_empty() {
        return;
    }
    let mut map = st.window_diffs.lock().unwrap_or_else(|e| e.into_inner());
    for (win_label, list) in map.iter_mut() {
        if win_label != label {
            list.retain(|x| x != tab_name);
        }
    }
    let list = map.entry(label.to_string()).or_default();
    if !list.iter().any(|x| x == tab_name) {
        list.push(tab_name.to_string());
    }
}

fn remove_window_diff(st: &App, tab_name: &str) {
    let mut map = st.window_diffs.lock().unwrap_or_else(|e| e.into_inner());
    for list in map.values_mut() {
        list.retain(|x| x != tab_name);
    }
    map.retain(|_, list| !list.is_empty());
}

fn create_window(app: &AppHandle, spec: WindowLaunchSpec) -> R<WebviewWindow> {
    let st: State<App> = app.state();
    let label = {
        let mut n = st.window_seq.lock().unwrap_or_else(|e| e.into_inner());
        *n += 1;
        if *n == 1 {
            "main".to_string()
        } else {
            format!("w{}", *n)
        }
    };

    let saved = st.cached_state.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let settings_val = st.settings.get();
    // Never block window creation on synchronous shell probing (`wsl.exe` / PATH walks).
    // Use explicit spec profile, cached detected profile, or user's configured defaultProfile;
    // async `settings_get` hydrates the full detected profile list off the main thread.
    let profile_id = if let Some(req) = spec.profile_id.as_deref().filter(|r| !r.is_empty()) {
        req.to_string()
    } else if let Some(cached) = shell::detect_cached() {
        resolve_profile_id_from_cached(&cached, &settings_val, None)
    } else {
        settings_val["general"]["defaultProfile"]
            .as_str()
            .unwrap_or("")
            .to_string()
    };
    let is_handoff = spec.handoff.unwrap_or(st.launched_for_handoff && label == "main");
    let raw_layout = spec.layout.clone().unwrap_or_else(|| {
        if is_handoff {
            "terminal".to_string()
        } else {
            settings_val["general"]["defaultLayout"]
                .as_str()
                .unwrap_or("workspace")
                .to_string()
        }
    });
    let layout = ctl_ipc::normalize_layout(&raw_layout)
        .unwrap_or("workspace")
        .to_string();

    let mut inserted_ws: Option<String> = None;
    if let Some(ref dir) = spec.cwd {
        if paths::native(dir).is_dir() {
            let norm = normalize(dir);
            st.window_workspaces
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(label.clone(), norm.clone());
            inserted_ws = Some(norm);
        }
    }
    if !profile_id.is_empty() {
        st.window_profiles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(label.clone(), profile_id.clone());
    }

    if let Some(hid) = spec.handoff_id {
        let _ready_guard = st.handoff_windows.lock().unwrap_or_else(|e| e.into_inner());
        st.waiting_handoffs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(label.clone())
            .or_default()
            .push(hid);
    }
    record_window_wait(&st, &label, spec.wait_id.as_deref());

    let boot_sys = json!({
        "windowsBuild": windows_build(),
        "home": paths::home(),
        "handoff": is_handoff,
        "isElevated": elevated_pty::is_process_elevated(),
        "view": "workspace",
        "profileId": if profile_id.is_empty() { Value::Null } else { json!(profile_id) },
        "layout": layout,
        "openFile": spec.open_file,
        "line": spec.line,
        "col": spec.col,
        "diffLeft": spec.diff_left,
        "diffRight": spec.diff_right,
        "waitId": spec.wait_id,
        "initialElevated": spec.elevated.unwrap_or(false),
    });
    let init = format!(
        "window.__BYNDERY__ = {};",
        json!({ "platform": platform(), "sys": boot_sys })
    );

    let raw_w = saved["bounds"]["width"].as_f64().unwrap_or(1280.0).max(320.0);
    let raw_h = saved["bounds"]["height"].as_f64().unwrap_or(800.0).max(360.0);
    let offset = if label == "main" { 0.0 } else { 28.0 };
    let restored = match (saved["bounds"]["x"].as_f64(), saved["bounds"]["y"].as_f64()) {
        (Some(x), Some(y)) => clamp_bounds_to_work_area(app, x + offset, y + offset, raw_w, raw_h),
        _ => None,
    };
    let (width, height) = match restored {
        Some((_, _, cw, ch)) => (cw, ch),
        None => clamp_size_to_primary_work_area(app, raw_w, raw_h),
    };

    let nav_app = app.clone();
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("Byndery")
        .inner_size(width, height)
        .min_inner_size(320.0, 360.0)
        .visible(false)
        .initialization_script(&init)
        .on_navigation(move |url| {
            // Never allow top-level navigation to local file protocol URLs (e.g. raw SVGs).
            if url.scheme() == "byndery-file" || url.host_str() == Some("byndery-file.localhost") {
                return false;
            }
            let internal = url.scheme() == "tauri"
                || matches!(
                    url.host_str(),
                    Some("tauri.localhost") | Some("localhost") | Some("127.0.0.1")
                );
            if !internal && (url.scheme() == "http" || url.scheme() == "https") {
                use tauri_plugin_opener::OpenerExt;
                let _ = nav_app.opener().open_url(url.as_str(), None::<&str>);
            }
            internal
        });

    if let Some((cx, cy, _, _)) = restored {
        b = b.position(cx, cy);
    }
    if st.isolated {
        let webview_dir = st.dirs.data.join("webview");
        let _ = std::fs::create_dir_all(&webview_dir);
        b = b.data_directory(webview_dir);
    }

    // Restrict `.transparent(true)` to macOS ONLY: on Windows, tao's `.transparent(true)`
    // enables legacy `DwmEnableBlurBehindWindow`, which conflicts with Win11
    // `DWMWA_SYSTEMBACKDROP_TYPE` and causes backdrop bleed / bright top Acrylic strip.
    #[cfg(target_os = "macos")]
    {
        b = b
            .transparent(true)
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(12.0, 18.0));
    }
    #[cfg(not(target_os = "macos"))]
    {
        b = b.decorations(false);
    }
    #[cfg(windows)]
    let boot_disable_shadow = {
        let boot_mat = settings_val["window"]["material"].as_str().unwrap_or("solid");
        if uses_win10_swca_acrylic(boot_mat) {
            b = b.shadow(false);
            true
        } else {
            false
        }
    };

    let w = match b.build() {
        Ok(w) => w,
        Err(e) => {
            st.window_profiles.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
            st.window_workspaces.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
            if let Some(ids) = st.waiting_handoffs.lock().unwrap_or_else(|e| e.into_inner()).remove(&label) {
                for id in ids {
                    st.sessions.kill(id);
                }
            }
            if let Some(waits) = st.window_waits.lock().unwrap_or_else(|e| e.into_inner()).remove(&label) {
                for wid in waits {
                    st.hub.complete_wait(&wid);
                }
            }
            return Err(e.to_string());
        }
    };
    #[cfg(windows)]
    if boot_disable_shadow {
        st.window_shadow_disabled.lock().unwrap_or_else(|e| e.into_inner()).insert(label.clone());
    }
    #[cfg(windows)]
    {
        let w_sub = w.clone();
        let _ = w.run_on_main_thread(move || {
            install_maximized_workarea_subclass(&w_sub);
        });
    }
    let dark = is_dark_theme(&settings_val);
    let material = settings_val["window"]["material"].as_str().unwrap_or("solid");
    let opacity = settings_val["window"]["opacity"].as_f64().unwrap_or(1.0);
    // Apply solid theme-matched background or DWM material immediately so there is zero white/blank flash.
    apply_theme_to_window(&w, &settings_val);
    apply_window_effects(&w, material, dark, opacity);
    if settings_val["window"]["alwaysOnTop"] == json!(true) {
        let _ = w.set_always_on_top(true);
    }
    if let Some(ref ws) = inserted_ws {
        sync_hub_workspaces(&st, Some(ws));
    }

    // Short safety fallback reveal (800ms max) if the renderer fails to signal `win_ready`.
    let late = w.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        if !late.is_visible().unwrap_or(true) {
            let _ = late.show();
        }
    });

    Ok(w)
}

#[cfg(windows)]
fn set_windows_immersive_dark(window: &WebviewWindow, dark: bool) {
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
    let Ok(hwnd) = window.hwnd() else { return };
    let val: i32 = if dark { 1 } else { 0 };
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd.0 as windows_sys::Win32::Foundation::HWND,
            DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
            &val as *const i32 as *const _,
            std::mem::size_of::<i32>() as u32,
        );
    }
}

#[cfg(windows)]
fn set_windows_corner_preference(
    hwnd: windows_sys::Win32::Foundation::HWND,
    maximized: bool,
) {
    let build = windows_build().unwrap_or(0);
    if build < 22000 {
        return;
    }
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUND,
    };
    let pref: i32 = if maximized {
        DWMWCP_DONOTROUND
    } else {
        DWMWCP_ROUND
    };
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            &pref as *const i32 as *const _,
            std::mem::size_of::<i32>() as u32,
        );
    }
}

fn apply_theme_to_window(w: &WebviewWindow, s: &Value) {
    let theme = match s["general"]["theme"].as_str() {
        Some("light") => Some(tauri::Theme::Light),
        Some("dark") => Some(tauri::Theme::Dark),
        _ => None,
    };
    let _ = w.set_theme(theme);
    #[cfg(windows)]
    set_windows_immersive_dark(w, is_dark_theme(s));
    if w.label() == "settings" && !is_window_translucent(s) {
        let _ = w.set_background_color(Some(theme_solid_bg(s)));
    }
}

fn apply_theme(app: &AppHandle, s: &Value) {
    for w in app.webview_windows().values() {
        apply_theme_to_window(w, s);
    }
}

/// Computes `(max_pos_x, max_pos_y, max_size_x, max_size_y)` for Win32 `WM_GETMINMAXINFO`
/// given a monitor's `rcWork` and `rcMonitor` rectangles `(left, top, right, bottom)`.
/// Clamping maximized undecorated windows (both `shadow(true)` and `shadow(false)` SWCA Acrylic)
/// strictly to `rcWork` guarantees zero blur/frame invasion into top bars (e.g. Seelen UI) or docks.
#[cfg_attr(not(windows), allow(dead_code))]
fn compute_win32_max_minmax(
    work: (i32, i32, i32, i32),
    monitor: (i32, i32, i32, i32),
) -> Option<(i32, i32, i32, i32)> {
    let work_w = work.2 - work.0;
    let work_h = work.3 - work.1;
    if work_w <= 0 || work_h <= 0 {
        return None;
    }
    Some((work.0 - monitor.0, work.1 - monitor.1, work_w, work_h))
}

/// Computes an adjusted `(x, y, cx, cy)` for Win32 `WM_WINDOWPOSCHANGING` given:
/// - proposed `wp = (x, y, cx, cy)`,
/// - target monitor's `work = (wl, wt, wr, wb)` and `monitor = (ml, mt, mr, mb)`,
/// - whether `IsZoomed(hwnd)` is currently true, whether `WS_THICKFRAME` is set,
/// - and whether the user is actively dragging/resizing (`in_size_move`).
///
/// Guarantees:
/// 1. Maximized windows AND windows transitioning into maximized (where Win32 sends
///    `WM_WINDOWPOSCHANGING` *before* setting `WS_MAXIMIZE`, expanding by `-8px` on all 4 sides
///    even on secondary monitors!) are strictly clamped to `(wl, wt, wr - wl, wb - wt)`.
/// 2. Restored / programmatically positioned unmaximized windows (`!in_size_move`) never start
///    with `WindowRect.top < rcWork.top` (e.g. underneath Seelen UI's top bar).
/// 3. Minimized sentinel coordinates (`-32000, -32000`), interactive user drags across stacked
///    monitors, Aero Snap halves (`cx < work_w`), and borderless fullscreen are never disturbed.
#[cfg_attr(not(windows), allow(dead_code))]
fn compute_win32_windowpos_clamp(
    wp: (i32, i32, i32, i32),
    work: (i32, i32, i32, i32),
    monitor: (i32, i32, i32, i32),
    is_zoomed: bool,
    has_thickframe: bool,
    in_size_move: bool,
) -> Option<(i32, i32, i32, i32)> {
    let (x, y, cx, cy) = wp;
    let work_w = work.2 - work.0;
    let work_h = work.3 - work.1;
    // Skip degenerate or Win32 minimized sentinel coords (-32000, -32000).
    if work_w <= 0 || work_h <= 0 || cx <= 0 || cy <= 0 || x <= -30_000 || y <= -30_000 {
        return None;
    }

    // Never block interactive user dragging or resizing (including dragging a work-area-sized
    // unmaximized window or dragging off a maximized titlebar); WM_EXITSIZEMOVE guards topbar
    // overlap cleanly after release.
    if in_size_move {
        return None;
    }

    let right = x.saturating_add(cx);
    let bottom = y.saturating_add(cy);
    let covers_work = cx >= work_w && cy >= work_h;
    // Detect Win32 ShowWindow(SW_MAXIMIZE) -8px WS_THICKFRAME overhang before WS_MAXIMIZE flips,
    // without misclassifying a work-area-sized unmaximized window shifted by a few pixels.
    let symmetric_maximize_overhang = x < work.0 && y < work.1 && right > work.2;
    let is_borderless_fullscreen = !is_zoomed
        && !has_thickframe
        && x == monitor.0
        && y == monitor.1
        && right == monitor.2
        && bottom == monitor.3;

    // 1. Maximized or transitioning into maximized (e.g. ShowWindow(SW_MAXIMIZE) before WS_MAXIMIZE
    //    is set, or Win+Shift+Arrow onto a secondary monitor with -8px WS_THICKFRAME overhang).
    if !is_borderless_fullscreen && covers_work && (is_zoomed || symmetric_maximize_overhang) {
        if x != work.0 || y != work.1 || cx != work_w || cy != work_h {
            return Some((work.0, work.1, work_w, work_h));
        }
        return None;
    }

    // 2. Unmaximized restore / placement guard: never start with top above rcWork.top.
    if !is_borderless_fullscreen && y < work.1 {
        let clamped_h = if cy > work_h { work_h } else { cy };
        return Some((x, work.1, cx, clamped_h));
    }

    None
}

/// Computes the exact client rect for a maximized borderless window in `WM_NCCALCSIZE`.
/// When `proposed` (`rgrc[0]`) is already clamped within `work` (`rcWork`), returns `proposed`
/// unchanged so `ClientRect == WindowRect == DwmExtendedFrame == rcWork` with zero `+8px` gap
/// and zero `-8px` overhang into system top bars. If `proposed` still overhangs `work`, intersects
/// it strictly with `work`.
#[cfg_attr(not(windows), allow(dead_code))]
fn compute_win32_maximized_nccalcsize(
    proposed: (i32, i32, i32, i32),
    work: (i32, i32, i32, i32),
) -> (i32, i32, i32, i32) {
    if proposed.0 >= work.0
        && proposed.1 >= work.1
        && proposed.2 <= work.2
        && proposed.3 <= work.3
    {
        return proposed;
    }
    let l = proposed.0.max(work.0);
    let t = proposed.1.max(work.1);
    let r = proposed.2.min(work.2);
    let b = proposed.3.min(work.3);
    if r > l && b > t {
        (l, t, r, b)
    } else {
        work
    }
}

/// Computes window-relative `(x1, y1, x2, y2)` clip bounds when a maximized Win32 `WS_THICKFRAME`
/// window's `WindowRect` overflows `rcWork` (e.g. Windows 10's `(-8, 20, 1928, 1028)` around
/// `rcWork (0, 28, 1920, 1020)`). Clipping the window region strictly to `rcWork` prevents Win10
/// SWCA Acrylic (`ACCENT_ENABLE_ACRYLICBLURBEHIND`) from painting blur into top bars or docks.
/// Returns `None` if `window_rect` already fits strictly inside `work_rect`.
#[cfg_attr(not(windows), allow(dead_code))]
fn compute_win32_workarea_clip_region(
    window_rect: (i32, i32, i32, i32),
    work_rect: (i32, i32, i32, i32),
) -> Option<(i32, i32, i32, i32)> {
    let win_w = window_rect.2 - window_rect.0;
    let win_h = window_rect.3 - window_rect.1;
    if win_w <= 0 || win_h <= 0 {
        return None;
    }
    let overflows = window_rect.0 < work_rect.0
        || window_rect.1 < work_rect.1
        || window_rect.2 > work_rect.2
        || window_rect.3 > work_rect.3;
    if !overflows {
        return None;
    }
    let x1 = (work_rect.0 - window_rect.0).clamp(0, win_w);
    let y1 = (work_rect.1 - window_rect.1).clamp(0, win_h);
    let x2 = (work_rect.2 - window_rect.0).clamp(0, win_w);
    let y2 = (work_rect.3 - window_rect.1).clamp(0, win_h);
    if x2 <= x1 || y2 <= y1 {
        return None;
    }
    Some((x1, y1, x2, y2))
}

/// Computes whether `WS_CAPTION` (`0x00C0_0000`) should be temporarily stripped while a
/// borderless `WS_THICKFRAME` window is maximized and restored upon unmaximizing.
///
/// On Windows 10 (`win32kfull.sys`), any `WS_MAXIMIZE | WS_CAPTION` window positioned at a
/// primary monitor's exact `rcWork` is forcefully expanded by `±8px` (`(-8, 20, 1928, 1028)`)
/// between `WM_WINDOWPOSCHANGING` and `WM_NCCALCSIZE`, invading top bars like Seelen UI's
/// Fancy Toolbar (`0..28`). Temporarily clearing `WS_CAPTION` while `IsZoomed` is true (while
/// keeping `WS_THICKFRAME` and `WS_MAXIMIZE` intact) lets `SetWindowPos` settle cleanly at
/// `WindowRect == ClientScreen == DwmExtendedFrame == rcWork` with 0px overhang.
#[cfg_attr(not(windows), allow(dead_code))]
fn compute_win32_maximized_caption_style(
    style: u32,
    is_zoomed: bool,
    is_iconic: bool,
    previously_stripped: bool,
) -> (Option<u32>, bool) {
    const WS_CAPTION_BITS: u32 = 0x00C0_0000;
    const WS_THICKFRAME_BIT: u32 = 0x0004_0000;
    let has_thickframe = (style & WS_THICKFRAME_BIT) != 0;
    let has_caption = (style & WS_CAPTION_BITS) == WS_CAPTION_BITS;

    if is_zoomed && has_thickframe {
        if has_caption {
            return (Some(style & !WS_CAPTION_BITS), true);
        }
        return (None, previously_stripped);
    }
    if is_iconic {
        // Keep tracked state while minimized so restoring back to maximized stays clamped.
        return (None, previously_stripped);
    }
    if previously_stripped {
        if has_thickframe && !has_caption {
            return (Some(style | WS_CAPTION_BITS), false);
        }
        return (None, false);
    }
    (None, false)
}

#[cfg(windows)]
const WORKAREA_SUBCLASS_ID: usize = 0x4259_4E44;

#[cfg(windows)]
thread_local! {
    static WORKAREA_IN_SIZEMOVE: std::cell::RefCell<HashSet<isize>> =
        std::cell::RefCell::new(HashSet::new());
    static WORKAREA_STRIPPED_CAPTION: std::cell::RefCell<HashSet<isize>> =
        std::cell::RefCell::new(HashSet::new());
    static WORKAREA_CLAMPING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static WORKAREA_WINDOWS: std::cell::RefCell<HashMap<isize, WebviewWindow>> =
        std::cell::RefCell::new(HashMap::new());
    static RAW_MOUSE_SINK_HWND: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
}

#[cfg(windows)]
fn register_raw_mouse_sink(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::UI::Input::{
        RegisterRawInputDevices, RAWINPUTDEVICE, RIDEV_INPUTSINK,
    };
    const HID_USAGE_PAGE_GENERIC: u16 = 0x01;
    const HID_USAGE_GENERIC_MOUSE: u16 = 0x02;
    let rid = RAWINPUTDEVICE {
        usUsagePage: HID_USAGE_PAGE_GENERIC,
        usUsage: HID_USAGE_GENERIC_MOUSE,
        dwFlags: RIDEV_INPUTSINK,
        hwndTarget: hwnd,
    };
    unsafe {
        if RegisterRawInputDevices(&rid, 1, std::mem::size_of::<RAWINPUTDEVICE>() as u32) != 0 {
            RAW_MOUSE_SINK_HWND.with(|c| c.set(hwnd as isize));
        }
    }
}

#[cfg(windows)]
fn unregister_raw_mouse_sink() {
    use windows_sys::Win32::UI::Input::{
        RegisterRawInputDevices, RAWINPUTDEVICE, RIDEV_REMOVE,
    };
    const HID_USAGE_PAGE_GENERIC: u16 = 0x01;
    const HID_USAGE_GENERIC_MOUSE: u16 = 0x02;
    let rid = RAWINPUTDEVICE {
        usUsagePage: HID_USAGE_PAGE_GENERIC,
        usUsage: HID_USAGE_GENERIC_MOUSE,
        dwFlags: RIDEV_REMOVE,
        hwndTarget: std::ptr::null_mut(),
    };
    unsafe {
        let _ = RegisterRawInputDevices(&rid, 1, std::mem::size_of::<RAWINPUTDEVICE>() as u32);
    }
    RAW_MOUSE_SINK_HWND.with(|c| c.set(0));
}

#[cfg(windows)]
fn handle_win32_raw_mouse_nav(lparam: windows_sys::Win32::Foundation::LPARAM) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::Input::{
        GetRawInputData, HRAWINPUT, RAWINPUT, RAWINPUTHEADER, RID_INPUT, RIM_TYPEMOUSE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetCursorPos, GetForegroundWindow, WindowFromPoint, GA_ROOT,
        RI_MOUSE_BUTTON_4_DOWN, RI_MOUSE_BUTTON_5_DOWN,
    };

    let mut raw: RAWINPUT = unsafe { std::mem::zeroed() };
    let mut size = std::mem::size_of::<RAWINPUT>() as u32;
    let got = unsafe {
        GetRawInputData(
            lparam as HRAWINPUT,
            RID_INPUT,
            &mut raw as *mut RAWINPUT as *mut _,
            &mut size,
            std::mem::size_of::<RAWINPUTHEADER>() as u32,
        )
    };
    if got == u32::MAX || raw.header.dwType != RIM_TYPEMOUSE {
        return;
    }

    let button_flags = unsafe { raw.data.mouse.Anonymous.Anonymous.usButtonFlags } as u32;
    let dir = if (button_flags & RI_MOUSE_BUTTON_4_DOWN) != 0 {
        "back"
    } else if (button_flags & RI_MOUSE_BUTTON_5_DOWN) != 0 {
        "forward"
    } else {
        return;
    };

    // Route only when the cursor or foreground focus belongs to one of Byndery's own windows
    // (WebView2's cross-process Chrome_RenderWidgetHostHWND is a child of our top-level HWND,
    // so `GetAncestor(WindowFromPoint(pt), GA_ROOT)` resolves directly to our HWND).
    let mut pt = POINT { x: 0, y: 0 };
    let root_under = unsafe {
        if GetCursorPos(&mut pt) != 0 {
            let child = WindowFromPoint(pt);
            if !child.is_null() {
                GetAncestor(child, GA_ROOT) as isize
            } else {
                0
            }
        } else {
            0
        }
    };
    let fg = unsafe { GetForegroundWindow() as isize };

    let target_win = WORKAREA_WINDOWS.with(|m| {
        let map = m.borrow();
        if root_under != 0 {
            if let Some(w) = map.get(&root_under) {
                return Some(w.clone());
            }
        }
        if fg != 0 && root_under == 0 {
            if let Some(w) = map.get(&fg) {
                return Some(w.clone());
            }
        }
        None
    });

    if let Some(w) = target_win {
        let _ = w.emit_to(w.label(), "win:mouse-nav", dir);
    }
}

#[cfg(windows)]
fn sync_maximized_caption_style(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, IsIconic, IsZoomed, SetWindowLongW, GWL_STYLE,
    };
    let key = hwnd as isize;
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 };
    let is_zoomed = unsafe { IsZoomed(hwnd) != 0 };
    let is_iconic = unsafe { IsIconic(hwnd) != 0 };
    let prev = WORKAREA_STRIPPED_CAPTION.with(|s| s.borrow().contains(&key));
    let (next_style, next_tracked) =
        compute_win32_maximized_caption_style(style, is_zoomed, is_iconic, prev);
    WORKAREA_STRIPPED_CAPTION.with(|s| {
        let mut set = s.borrow_mut();
        if next_tracked {
            set.insert(key);
        } else {
            set.remove(&key);
        }
    });
    if let Some(ns) = next_style {
        unsafe {
            let _ = SetWindowLongW(hwnd, GWL_STYLE, ns as i32);
        }
        return true;
    }
    false
}

#[cfg(windows)]
fn restore_maximized_caption_style_now(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, SetWindowLongW, GWL_STYLE, WS_CAPTION, WS_THICKFRAME,
    };
    let key = hwnd as isize;
    let was_stripped = WORKAREA_STRIPPED_CAPTION.with(|s| s.borrow_mut().remove(&key));
    if !was_stripped {
        return;
    }
    let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 };
    if (style & WS_THICKFRAME) != 0 && (style & WS_CAPTION) != WS_CAPTION {
        unsafe {
            let _ = SetWindowLongW(hwnd, GWL_STYLE, (style | WS_CAPTION) as i32);
        }
    }
}

#[cfg(windows)]
fn has_autohide_appbar_on_monitor(
    edge: u32,
    mon: windows_sys::Win32::Foundation::RECT,
) -> bool {
    use windows_sys::Win32::UI::Shell::{SHAppBarMessage, ABM_GETAUTOHIDEBAR, APPBARDATA};
    const ABM_GETAUTOHIDEBAREX: u32 = 0x0000_000B;

    let mut data: APPBARDATA = unsafe { std::mem::zeroed() };
    data.cbSize = std::mem::size_of::<APPBARDATA>() as u32;
    data.uEdge = edge;
    data.rc = mon;
    if unsafe { SHAppBarMessage(ABM_GETAUTOHIDEBAREX, &mut data) != 0 } {
        return true;
    }
    // Fall back to primary-monitor query ONLY when checking the primary monitor (0, 0).
    if mon.left == 0 && mon.top == 0 {
        let mut fallback: APPBARDATA = unsafe { std::mem::zeroed() };
        fallback.cbSize = std::mem::size_of::<APPBARDATA>() as u32;
        fallback.uEdge = edge;
        return unsafe { SHAppBarMessage(ABM_GETAUTOHIDEBAR, &mut fallback) != 0 };
    }
    false
}

#[cfg(windows)]
fn monitor_work_and_full_rect_for_rect(
    hwnd: windows_sys::Win32::Foundation::HWND,
    proposed: Option<windows_sys::Win32::Foundation::RECT>,
) -> Option<(
    windows_sys::Win32::Foundation::RECT,
    windows_sys::Win32::Foundation::RECT,
)> {
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromRect, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::UI::Shell::{ABE_BOTTOM, ABE_LEFT, ABE_RIGHT, ABE_TOP};

    let hmon = match proposed {
        Some(r) if r.right > r.left && r.bottom > r.top => unsafe {
            MonitorFromRect(&r, MONITOR_DEFAULTTONEAREST)
        },
        _ => unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) },
    };
    if hmon.is_null() {
        return None;
    }
    let mut mi: MONITORINFO = unsafe { std::mem::zeroed() };
    mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if unsafe { GetMonitorInfoW(hmon, &mut mi) } == 0 {
        return None;
    }
    let mut work = mi.rcWork;
    let mon = mi.rcMonitor;
    // Match tao's WM_NCCALCSIZE 1px auto-hide taskbar allowance ONLY on edges where rcWork touches
    // rcMonitor on THAT monitor (never subtracting from fixed AppBars like Seelen UI Fancy Toolbar).
    if work.bottom == mon.bottom && has_autohide_appbar_on_monitor(ABE_BOTTOM, mon) {
        work.bottom -= 1;
    }
    if work.top == mon.top && has_autohide_appbar_on_monitor(ABE_TOP, mon) {
        work.top += 1;
    }
    if work.left == mon.left && has_autohide_appbar_on_monitor(ABE_LEFT, mon) {
        work.left += 1;
    }
    if work.right == mon.right && has_autohide_appbar_on_monitor(ABE_RIGHT, mon) {
        work.right -= 1;
    }
    Some((work, mon))
}

#[cfg(windows)]
fn monitor_work_and_full_rect(
    hwnd: windows_sys::Win32::Foundation::HWND,
) -> Option<(
    windows_sys::Win32::Foundation::RECT,
    windows_sys::Win32::Foundation::RECT,
)> {
    monitor_work_and_full_rect_for_rect(hwnd, None)
}

#[cfg(windows)]
fn is_placement_maximized(hwnd: windows_sys::Win32::Foundation::HWND) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowPlacement, SW_SHOWMAXIMIZED, WINDOWPLACEMENT,
    };
    let mut wp: WINDOWPLACEMENT = unsafe { std::mem::zeroed() };
    wp.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
    unsafe { GetWindowPlacement(hwnd, &mut wp) != 0 && wp.showCmd == SW_SHOWMAXIMIZED as u32 }
}

#[cfg(windows)]
fn sync_maximized_workarea_region(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Gdi::{
        CreateRectRgn, DeleteObject, GetWindowRgnBox, SetWindowRgn,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsZoomed};

    let clear_region = || unsafe {
        let mut cur = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetWindowRgnBox(hwnd, &mut cur) != 0 {
            let _ = SetWindowRgn(hwnd, std::ptr::null_mut(), 1);
        }
    };

    if unsafe { IsZoomed(hwnd) } == 0 {
        clear_region();
        return;
    }
    let Some((work, _)) = monitor_work_and_full_rect(hwnd) else {
        return;
    };
    let mut wr = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if unsafe { GetWindowRect(hwnd, &mut wr) } == 0 {
        return;
    }
    let Some((x1, y1, x2, y2)) = compute_win32_workarea_clip_region(
        (wr.left, wr.top, wr.right, wr.bottom),
        (work.left, work.top, work.right, work.bottom),
    ) else {
        clear_region();
        return;
    };

    let mut cur = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    unsafe {
        if GetWindowRgnBox(hwnd, &mut cur) != 0
            && cur.left == x1
            && cur.top == y1
            && cur.right == x2
            && cur.bottom == y2
        {
            return;
        }
        let rgn = CreateRectRgn(x1, y1, x2, y2);
        if !rgn.is_null() && SetWindowRgn(hwnd, rgn, 1) == 0 {
            let _ = DeleteObject(rgn);
        }
    }
}

#[cfg(windows)]
fn clamp_maximized_window_to_work_area(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsZoomed, SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
        SWP_NOSIZE, SWP_NOZORDER,
    };

    if unsafe { IsZoomed(hwnd) } == 0 {
        if sync_maximized_caption_style(hwnd) {
            let already = WORKAREA_CLAMPING.with(|c| c.replace(true));
            if !already {
                unsafe {
                    let _ = SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                    );
                }
                WORKAREA_CLAMPING.with(|c| c.set(false));
            }
        }
        sync_maximized_workarea_region(hwnd);
        return;
    }
    let Some((work, _)) = monitor_work_and_full_rect(hwnd) else {
        return;
    };
    let work_w = work.right - work.left;
    let work_h = work.bottom - work.top;
    if work_w <= 0 || work_h <= 0 {
        return;
    }
    let style_changed = sync_maximized_caption_style(hwnd);
    let mut wr = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let needs_clamp = style_changed
        || unsafe {
            GetWindowRect(hwnd, &mut wr) == 0
                || wr.left != work.left
                || wr.top != work.top
                || wr.right != work.right
                || wr.bottom != work.bottom
        };
    if needs_clamp {
        let already = WORKAREA_CLAMPING.with(|c| c.replace(true));
        if !already {
            unsafe {
                let _ = SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    work.left,
                    work.top,
                    work_w,
                    work_h,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
            WORKAREA_CLAMPING.with(|c| c.set(false));
        }
    }
    // Safety net: clear region once WindowRect == rcWork, or clip if OS forced an overhang.
    sync_maximized_workarea_region(hwnd);
}

#[cfg(windows)]
fn clamp_unmaximized_window_below_topbar(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Foundation::{POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONULL};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsIconic, IsZoomed, SetWindowPos, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
    };

    if unsafe { IsZoomed(hwnd) != 0 || IsIconic(hwnd) != 0 } {
        return;
    }
    let mut wr = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if unsafe { GetWindowRect(hwnd, &mut wr) } == 0 {
        return;
    }
    let Some((work, mon)) = monitor_work_and_full_rect_for_rect(hwnd, Some(wr)) else {
        return;
    };
    if wr.top >= work.top {
        return;
    }
    // Nudge down if top edge sits inside THIS monitor's topbar band (mon.top..work.top),
    // or if the titlebar top edge is off-screen above every monitor (never blocking vertical
    // dual-monitor dragging when another monitor exists above).
    let in_topbar_band = work.top > mon.top && wr.top >= mon.top - 16;
    let center_x = wr.left + (wr.right - wr.left) / 2;
    let top_offscreen = unsafe {
        MonitorFromPoint(POINT { x: center_x, y: wr.top }, MONITOR_DEFAULTTONULL).is_null()
    };
    if in_topbar_band || top_offscreen {
        unsafe {
            let _ = SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                wr.left,
                work.top,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }
}

#[cfg(windows)]
unsafe extern "system" fn maximized_workarea_subclass_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
    uid_subclass: usize,
    _ref_data: usize,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, GetWindowRect, IsIconic, IsZoomed, SetWindowPos, GWL_STYLE, HTCAPTION,
        MINMAXINFO, NCCALCSIZE_PARAMS, SC_MOVE, SC_RESTORE, SC_SIZE, SIZE_MAXIMIZED,
        SPI_SETWORKAREA, SWP_FRAMECHANGED, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, WINDOWPOS, WM_DISPLAYCHANGE, WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE,
        WM_GETMINMAXINFO, WM_NCCALCSIZE, WM_NCDESTROY, WM_NCLBUTTONDBLCLK, WM_NCLBUTTONDOWN,
        WM_NCLBUTTONUP, WM_SETTINGCHANGE, WM_SIZE, WM_SYSCOMMAND, WM_WINDOWPOSCHANGED,
        WM_WINDOWPOSCHANGING, WS_THICKFRAME,
    };

    match msg {
        WM_GETMINMAXINFO => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if lparam != 0 {
                if let Some((work, mon)) = monitor_work_and_full_rect(hwnd) {
                    if let Some((px, py, sx, sy)) = compute_win32_max_minmax(
                        (work.left, work.top, work.right, work.bottom),
                        (mon.left, mon.top, mon.right, mon.bottom),
                    ) {
                        let mmi = &mut *(lparam as *mut MINMAXINFO);
                        mmi.ptMaxPosition.x = px;
                        mmi.ptMaxPosition.y = py;
                        mmi.ptMaxSize.x = sx;
                        mmi.ptMaxSize.y = sy;
                        if mmi.ptMaxTrackSize.x < sx {
                            mmi.ptMaxTrackSize.x = sx;
                        }
                        if mmi.ptMaxTrackSize.y < sy {
                            mmi.ptMaxTrackSize.y = sy;
                        }
                    }
                }
            }
            res
        }
        WM_WINDOWPOSCHANGING => {
            // Run DefSubclassProc first so DefWindowProc cannot undo our clamp afterwards.
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if lparam != 0 {
                let wp = &mut *(lparam as *mut WINDOWPOS);
                let hiding = (wp.flags & SWP_HIDEWINDOW) != 0;
                let changing_pos = (wp.flags & SWP_NOMOVE) == 0;
                let changing_size = (wp.flags & SWP_NOSIZE) == 0;
                if !hiding && (changing_pos || changing_size) {
                    let mut cur = RECT {
                        left: 0,
                        top: 0,
                        right: 0,
                        bottom: 0,
                    };
                    let have_cur = GetWindowRect(hwnd, &mut cur) != 0;
                    let eff_x = if changing_pos { wp.x } else if have_cur { cur.left } else { wp.x };
                    let eff_y = if changing_pos { wp.y } else if have_cur { cur.top } else { wp.y };
                    let eff_cx = if changing_size {
                        wp.cx
                    } else if have_cur {
                        cur.right - cur.left
                    } else {
                        wp.cx
                    };
                    let eff_cy = if changing_size {
                        wp.cy
                    } else if have_cur {
                        cur.bottom - cur.top
                    } else {
                        wp.cy
                    };
                    let proposed = RECT {
                        left: eff_x,
                        top: eff_y,
                        right: eff_x.saturating_add(eff_cx),
                        bottom: eff_y.saturating_add(eff_cy),
                    };
                    if let Some((work, mon)) = monitor_work_and_full_rect_for_rect(hwnd, Some(proposed)) {
                        let is_zoomed = IsZoomed(hwnd) != 0;
                        let has_thickframe =
                            (GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_THICKFRAME) != 0;
                        let in_size_move =
                            WORKAREA_IN_SIZEMOVE.with(|s| s.borrow().contains(&(hwnd as isize)));
                        if let Some((nx, ny, ncx, ncy)) = compute_win32_windowpos_clamp(
                            (eff_x, eff_y, eff_cx, eff_cy),
                            (work.left, work.top, work.right, work.bottom),
                            (mon.left, mon.top, mon.right, mon.bottom),
                            is_zoomed,
                            has_thickframe,
                            in_size_move,
                        ) {
                            if nx != eff_x || ny != eff_y {
                                wp.x = nx;
                                wp.y = ny;
                                wp.flags &= !SWP_NOMOVE;
                            }
                            if ncx != eff_cx || ncy != eff_cy {
                                wp.cx = ncx;
                                wp.cy = ncy;
                                wp.flags &= !SWP_NOSIZE;
                            }
                        }
                    }
                }
            }
            res
        }
        WM_NCCALCSIZE if lparam != 0 => {
            let zoomed = IsZoomed(hwnd) != 0 || is_placement_maximized(hwnd);
            let has_thickframe = (GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_THICKFRAME) != 0;
            if zoomed && has_thickframe {
                let client_rect = if wparam == 0 {
                    &mut *(lparam as *mut RECT)
                } else {
                    &mut (*(lparam as *mut NCCALCSIZE_PARAMS)).rgrc[0]
                };
                if let Some((work, _)) =
                    monitor_work_and_full_rect_for_rect(hwnd, Some(*client_rect))
                {
                    let work_w = work.right - work.left;
                    let work_h = work.bottom - work.top;
                    let prop_w = client_rect.right - client_rect.left;
                    let prop_h = client_rect.bottom - client_rect.top;
                    // Only intercept maximized rects (covering >= work_w x work_h); let restoring
                    // smaller rects pass through to tao's unmaximized shadow-inset calculation.
                    if work_w > 0 && work_h > 0 && prop_w >= work_w && prop_h >= work_h {
                        let (l, t, r, b) = compute_win32_maximized_nccalcsize(
                            (
                                client_rect.left,
                                client_rect.top,
                                client_rect.right,
                                client_rect.bottom,
                            ),
                            (work.left, work.top, work.right, work.bottom),
                        );
                        client_rect.left = l;
                        client_rect.top = t;
                        client_rect.right = r;
                        client_rect.bottom = b;
                        // Return 0 directly without calling DefSubclassProc so tao does NOT inset
                        // by +8px or subtract global autohide margins from our clamped rcWork!
                        return 0;
                    }
                }
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK => {
            // Tauri's `data-tauri-drag-region` (`startDragging`) sends WM_NCLBUTTONDOWN(HTCAPTION),
            // and titlebar double-click sends WM_NCLBUTTONDBLCLK(HTCAPTION). DefWindowProc ignores
            // both when WS_CAPTION is stripped, so restore WS_CAPTION before delegating.
            if wparam == HTCAPTION as usize && IsZoomed(hwnd) != 0 {
                restore_maximized_caption_style_now(hwnd);
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        WM_NCLBUTTONUP => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if wparam == HTCAPTION as usize && IsZoomed(hwnd) != 0 {
                clamp_maximized_window_to_work_area(hwnd);
            }
            res
        }
        WM_SYSCOMMAND => {
            let cmd = (wparam & 0xFFF0) as u32;
            if (cmd == SC_RESTORE || cmd == SC_MOVE || cmd == SC_SIZE) && IsZoomed(hwnd) != 0 {
                restore_maximized_caption_style_now(hwnd);
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        WM_ENTERSIZEMOVE => {
            WORKAREA_IN_SIZEMOVE.with(|s| {
                s.borrow_mut().insert(hwnd as isize);
            });
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        WM_EXITSIZEMOVE => {
            WORKAREA_IN_SIZEMOVE.with(|s| {
                s.borrow_mut().remove(&(hwnd as isize));
            });
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if IsZoomed(hwnd) != 0 {
                clamp_maximized_window_to_work_area(hwnd);
            } else {
                clamp_maximized_window_to_work_area(hwnd);
                clamp_unmaximized_window_below_topbar(hwnd);
            }
            res
        }
        WM_SIZE => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if wparam == SIZE_MAXIMIZED as usize {
                clamp_maximized_window_to_work_area(hwnd);
            } else {
                if !WORKAREA_CLAMPING.with(|c| c.get())
                    && IsZoomed(hwnd) == 0
                    && IsIconic(hwnd) == 0
                    && sync_maximized_caption_style(hwnd)
                {
                    let already = WORKAREA_CLAMPING.with(|c| c.replace(true));
                    if !already {
                        let _ = SetWindowPos(
                            hwnd,
                            std::ptr::null_mut(),
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE
                                | SWP_NOSIZE
                                | SWP_NOZORDER
                                | SWP_NOACTIVATE
                                | SWP_FRAMECHANGED,
                        );
                        WORKAREA_CLAMPING.with(|c| c.set(false));
                    }
                }
                sync_maximized_workarea_region(hwnd);
            }
            res
        }
        WM_WINDOWPOSCHANGED => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if !WORKAREA_CLAMPING.with(|c| c.get())
                && IsZoomed(hwnd) == 0
                && IsIconic(hwnd) == 0
                && sync_maximized_caption_style(hwnd)
            {
                let already = WORKAREA_CLAMPING.with(|c| c.replace(true));
                if !already {
                    let _ = SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE
                            | SWP_NOSIZE
                            | SWP_NOZORDER
                            | SWP_NOACTIVATE
                            | SWP_FRAMECHANGED,
                    );
                    WORKAREA_CLAMPING.with(|c| c.set(false));
                }
            }
            sync_maximized_workarea_region(hwnd);
            res
        }
        WM_SETTINGCHANGE if wparam == SPI_SETWORKAREA as usize => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if IsZoomed(hwnd) != 0 {
                clamp_maximized_window_to_work_area(hwnd);
            } else {
                clamp_unmaximized_window_below_topbar(hwnd);
            }
            res
        }
        WM_DISPLAYCHANGE => {
            let res = DefSubclassProc(hwnd, msg, wparam, lparam);
            if IsZoomed(hwnd) != 0 {
                clamp_maximized_window_to_work_area(hwnd);
            }
            res
        }
        0x00FF /* WM_INPUT */ => {
            handle_win32_raw_mouse_nav(lparam);
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        0x0319 /* WM_APPCOMMAND */ => {
            const APPCOMMAND_BROWSER_BACKWARD: u32 = 1;
            const APPCOMMAND_BROWSER_FORWARD: u32 = 2;
            let cmd = (((lparam as usize) >> 16) & 0x0FFF) as u32;
            if cmd == APPCOMMAND_BROWSER_BACKWARD || cmd == APPCOMMAND_BROWSER_FORWARD {
                let win = WORKAREA_WINDOWS.with(|m| m.borrow().get(&(hwnd as isize)).cloned());
                if let Some(w) = win {
                    let dir = if cmd == APPCOMMAND_BROWSER_BACKWARD {
                        "back"
                    } else {
                        "forward"
                    };
                    let _ = w.emit_to(w.label(), "win:mouse-nav", dir);
                    return 1;
                }
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        0x020B /* WM_XBUTTONDOWN */ => {
            let xbtn = ((wparam >> 16) & 0xFFFF) as u32;
            if xbtn == 1 || xbtn == 2 {
                let win = WORKAREA_WINDOWS.with(|m| m.borrow().get(&(hwnd as isize)).cloned());
                if let Some(w) = win {
                    let dir = if xbtn == 1 { "back" } else { "forward" };
                    let _ = w.emit_to(w.label(), "win:mouse-nav", dir);
                    return 1;
                }
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        WM_NCDESTROY => {
            WORKAREA_IN_SIZEMOVE.with(|s| {
                s.borrow_mut().remove(&(hwnd as isize));
            });
            WORKAREA_STRIPPED_CAPTION.with(|s| {
                s.borrow_mut().remove(&(hwnd as isize));
            });
            let remaining_hwnd = WORKAREA_WINDOWS.with(|m| {
                let mut map = m.borrow_mut();
                map.remove(&(hwnd as isize));
                map.keys().next().copied()
            });
            if RAW_MOUSE_SINK_HWND.with(|c| c.get()) == hwnd as isize {
                if let Some(next_h) = remaining_hwnd {
                    register_raw_mouse_sink(next_h as windows_sys::Win32::Foundation::HWND);
                } else {
                    unregister_raw_mouse_sink();
                }
            }
            let _ = RemoveWindowSubclass(hwnd, Some(maximized_workarea_subclass_proc), uid_subclass);
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        _ => DefSubclassProc(hwnd, msg, wparam, lparam),
    }
}

#[cfg(windows)]
fn install_maximized_workarea_subclass(window: &WebviewWindow) {
    if window.label() == "settings" {
        return;
    }
    let Ok(hwnd) = window.hwnd() else { return };
    let raw_hwnd = hwnd.0 as windows_sys::Win32::Foundation::HWND;
    WORKAREA_WINDOWS.with(|m| {
        m.borrow_mut().insert(raw_hwnd as isize, window.clone());
    });
    use windows_sys::Win32::UI::Shell::SetWindowSubclass;
    unsafe {
        let _ = SetWindowSubclass(
            raw_hwnd,
            Some(maximized_workarea_subclass_proc),
            WORKAREA_SUBCLASS_ID,
            0,
        );
    }
    if RAW_MOUSE_SINK_HWND.with(|c| c.get()) == 0 {
        register_raw_mouse_sink(raw_hwnd);
    }
}

/// On Windows 10 / 11 21H2 (`build < 22523`), Acrylic uses `SetWindowCompositionAttribute`
/// (`ACCENT_ENABLE_ACRYLICBLURBEHIND`), which paints over the full `WindowRect` including
/// tao's invisible `WS_THICKFRAME` shadow/resize insets (`+14px` width, `+7px` height).
/// Disabling `MARKER_UNDECORATED_SHADOW` (`shadow(false)`) collapses `WindowRect == ClientRect`
/// while preserving tao's full 8-edge `WM_NCHITTEST` resizing.
#[cfg(windows)]
fn uses_win10_swca_acrylic(material: &str) -> bool {
    let build = windows_build().unwrap_or(0);
    build < 22523 && effective_material_for_build(material, Some(build)) == "acrylic"
}

#[cfg(windows)]
fn apply_windows_backdrop_inner(
    window: &WebviewWindow,
    eff_mat: &str,
    dark: bool,
    _eff_opacity: f64,
    set_shadow_to: Option<bool>,
) {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Dwm::{
        DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMWA_SYSTEMBACKDROP_TYPE,
    };
    use windows_sys::Win32::UI::Controls::MARGINS;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClientRect, GetWindowRect, SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOZORDER,
    };

    install_maximized_workarea_subclass(window);
    set_windows_immersive_dark(window, dark);
    let hwnd = window
        .hwnd()
        .ok()
        .map(|h| h.0 as windows_sys::Win32::Foundation::HWND);
    let build = windows_build().unwrap_or(0);
    let is_undecorated = window.label() != "settings";

    // Toggle undecorated shadow while keeping the visible client screen rect identical
    // (0px shift, 0px width/height jump) on unmaximized windows, and strictly clamped to
    // monitor `rcWork` on maximized windows.
    if let Some(want_shadow) = set_shadow_to {
        let maximized = window.is_maximized().unwrap_or(false);
        let before = if !maximized {
            window.inner_position().ok().zip(window.inner_size().ok())
        } else {
            None
        };
        let _ = window.set_shadow(want_shadow);
        if maximized {
            if let Some(h) = hwnd {
                if is_undecorated {
                    clamp_maximized_window_to_work_area(h);
                }
            }
        } else if let (Some(h), Some((cli_pos, cli_size))) = (hwnd, before) {
            let mut wr = RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            let mut cr = RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            unsafe {
                if GetWindowRect(h, &mut wr) != 0 && GetClientRect(h, &mut cr) != 0 {
                    let dx = (wr.right - wr.left) - (cr.right - cr.left);
                    let dy = (wr.bottom - wr.top) - (cr.bottom - cr.top);
                    let (left_inset, top_inset) =
                        match (window.inner_position().ok(), window.outer_position().ok()) {
                            (Some(ip), Some(op)) => (ip.x - op.x, ip.y - op.y),
                            _ => (dx / 2, 0),
                        };
                    let target_x = cli_pos.x - left_inset;
                    let target_y = cli_pos.y - top_inset;
                    let target_w = (cli_size.width as i32) + dx;
                    let target_h = (cli_size.height as i32) + dy;
                    let _ = SetWindowPos(
                        h,
                        std::ptr::null_mut(),
                        target_x,
                        target_y,
                        target_w,
                        target_h,
                        SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                    );
                }
            }
        }
    }

    let extend_margins = |h: windows_sys::Win32::Foundation::HWND, all: i32| {
        let margins = MARGINS {
            cxLeftWidth: all,
            cxRightWidth: all,
            cyTopHeight: all,
            cyBottomHeight: all,
        };
        unsafe {
            let _ = DwmExtendFrameIntoClientArea(h, &margins);
        }
    };
    let set_backdrop = |h: windows_sys::Win32::Foundation::HWND, val: i32| {
        if build >= 22523 {
            unsafe {
                let _ = DwmSetWindowAttribute(
                    h,
                    DWMWA_SYSTEMBACKDROP_TYPE as u32,
                    &val as *const i32 as *const _,
                    std::mem::size_of::<i32>() as u32,
                );
            }
        }
    };

    let maximized = window.is_maximized().unwrap_or(false);

    if eff_mat != "solid" {
        if let Some(h) = hwnd {
            extend_margins(h, -1);
            set_windows_corner_preference(h, maximized);
        }
        let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
        if build >= 22523 {
            // Directly set DWMWA_SYSTEMBACKDROP_TYPE without first calling `set_effects(None)`
            // so switching theme/material never flashes a 1-frame opaque solid background.
            let backdrop = match eff_mat {
                "mica" => 2,    // DWMSBT_MAINWINDOW
                "acrylic" => 3, // DWMSBT_TRANSIENTWINDOW
                "tabbed" => 4,  // DWMSBT_TABBEDWINDOW
                _ => 1,         // DWMSBT_NONE
            };
            if let Some(h) = hwnd {
                set_backdrop(h, backdrop);
            }
        } else {
            let eff = match eff_mat {
                "mica" | "tabbed" => Effect::Mica,
                _ => Effect::Acrylic,
            };
            // Minimal tint alpha (24/255) enables crisp SWCA blur on Win10 while letting the
            // renderer's unified --win-opacity drive the visible frost monotonically.
            let tint = if dark {
                tauri::window::Color(18, 19, 22, 24)
            } else {
                tauri::window::Color(246, 247, 250, 24)
            };
            let mut builder = EffectsBuilder::new()
                .effect(eff)
                .state(EffectState::FollowsWindowActiveState);
            if matches!(eff, Effect::Acrylic) {
                builder = builder.color(tint);
            }
            let _ = window.set_effects(builder.build());
        }
    } else {
        if build < 22523 {
            let _ = window.set_effects(None);
        }
        if let Some(h) = hwnd {
            set_backdrop(h, 1); // DWMSBT_NONE
            extend_margins(h, 0);
            set_windows_corner_preference(h, maximized);
        }
        let _ = window.set_background_color(Some(theme_solid_bg_for_dark(dark)));
    }

    // Re-clamp maximized undecorated windows after any backdrop/frame change so Acrylic
    // or Mica blur NEVER overflows `rcWork` into top bars or docks by even 1 pixel.
    if maximized && is_undecorated {
        if let Some(h) = hwnd {
            clamp_maximized_window_to_work_area(h);
        }
    }
}

/// Applies platform window backdrop material and opacity cleanly without ever using
/// `SetLayeredWindowAttributes` window-wide alpha (which would make text/menus transparent).
fn apply_window_effects(window: &WebviewWindow, material: &str, dark: bool, opacity: f64) {
    let eff_mat = effective_material_for_build(material, windows_build());
    let eff_opacity = opacity;

    #[cfg(windows)]
    {
        let is_settings = window.label() == "settings";
        // Only borderless workspace windows disable tao's undecorated shadow under Win10 SWCA;
        // the native decorated Settings window keeps its standard OS frame intact.
        let want_shadow = is_settings || !uses_win10_swca_acrylic(eff_mat);
        let set_shadow_to = if !is_settings {
            let st: State<App> = window.state();
            let mut disabled = st
                .window_shadow_disabled
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let currently_shadow = !disabled.contains(window.label());
            if currently_shadow != want_shadow {
                if want_shadow {
                    disabled.remove(window.label());
                } else {
                    disabled.insert(window.label().to_string());
                }
                Some(want_shadow)
            } else {
                None
            }
        } else {
            None
        };

        // Always execute DWM + WebView2 backdrop updates sequentially on the UI thread
        // so `set_effects(None)` can never race ahead/behind `DwmSetWindowAttribute`.
        let win = window.clone();
        let mat = eff_mat.to_string();
        let _ = window.run_on_main_thread(move || {
            apply_windows_backdrop_inner(&win, &mat, dark, eff_opacity, set_shadow_to);
        });
    }

    #[cfg(target_os = "macos")]
    {
        if eff_mat == "vibrancy" {
            let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
            let cfg = EffectsBuilder::new()
                .effect(Effect::UnderWindowBackground)
                .state(EffectState::FollowsWindowActiveState)
                .build();
            let _ = window.set_effects(cfg);
        } else {
            let _ = window.set_effects(None);
            if eff_opacity >= 0.99 {
                let _ = window.set_background_color(Some(theme_solid_bg_for_dark(dark)));
            } else {
                let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
            }
        }
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (eff_mat, eff_opacity);
        let _ = window.set_effects(None);
        let _ = window.set_background_color(Some(theme_solid_bg_for_dark(dark)));
    }
}

fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    let app = window.app_handle();
    let st: State<App> = app.state();
    let label = window.label().to_string();
    match event {
        WindowEvent::Focused(focused) => {
            let _ = app.emit_to(label.as_str(), "win:focus", *focused);
            if *focused {
                let ws = st.window_workspaces.lock().unwrap_or_else(|e| e.into_inner()).get(&label).cloned();
                if let Some(ws) = ws {
                    sync_hub_workspaces(&st, Some(&ws));
                }
            }
        }
        WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
            let max = window.is_maximized().unwrap_or(false);
            let _ = app.emit_to(label.as_str(), "win:maximized", max);
            #[cfg(windows)]
            if matches!(event, WindowEvent::Resized(_)) {
                if let Ok(hwnd) = window.hwnd() {
                    set_windows_corner_preference(
                        hwnd.0 as windows_sys::Win32::Foundation::HWND,
                        max,
                    );
                }
            }
            if label == "main" {
                if max {
                    schedule_state_save(app, json!({ "maximized": true }));
                } else if let (Ok(pos), Ok(size), Ok(scale)) =
                    (window.outer_position(), window.inner_size(), window.scale_factor())
                {
                    let (p, s) = (pos.to_logical::<f64>(scale), size.to_logical::<f64>(scale));
                    if s.width > 100.0 && s.height > 100.0 {
                        // Clamp against the monitor's work area so invisible Windows DWM
                        // border offsets (e.g. x=-8, y=work_area.y-8) never persist and
                        // push the next launch into top bars like Seelen UI.
                        let (bx, by, bw, bh) = window
                            .current_monitor()
                            .ok()
                            .flatten()
                            .map(|m| {
                                let ms = m.scale_factor();
                                let wa = m.work_area();
                                let wp = wa.position.to_logical::<f64>(ms);
                                let ws = wa.size.to_logical::<f64>(ms);
                                clamp_bounds_rect((p.x, p.y, s.width, s.height), (wp.x, wp.y, ws.width, ws.height))
                            })
                            .unwrap_or((p.x, p.y, s.width, s.height));
                        schedule_state_save(
                            app,
                            json!({
                                "maximized": false,
                                "bounds": { "x": bx, "y": by, "width": bw, "height": bh }
                            }),
                        );
                    }
                }
            }
        }
        WindowEvent::CloseRequested { api, .. } => {
            if label == "settings" {
                return;
            }
            let forced = st.force_close_windows.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
            if !forced {
                let confirm = st.settings.get()["general"]["confirmClose"]
                    .as_bool()
                    .unwrap_or(true);
                let is_ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner()).contains(&label);
                if confirm && is_ready {
                    api.prevent_close();
                    let _ = app.emit_to(label.as_str(), "win:close-requested", ());
                }
            }
        }
        WindowEvent::Destroyed => {
            st.sessions.kill_window(&label);
            st.watchers.unwatch_all(&label);
            st.ready_windows.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
            st.force_close_windows.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
            #[cfg(windows)]
            st.window_shadow_disabled.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
            let orphaned_handoffs = {
                let mut ready = st.handoff_windows.lock().unwrap_or_else(|e| e.into_inner());
                let mut waiting = st.waiting_handoffs.lock().unwrap_or_else(|e| e.into_inner());
                ready.remove(&label);
                waiting.remove(&label).unwrap_or_default()
            };
            for id in orphaned_handoffs {
                st.sessions.kill(id);
            }
            if let Some(waits) = st.window_waits.lock().unwrap_or_else(|e| e.into_inner()).remove(&label) {
                for wid in waits {
                    st.hub.complete_wait(&wid);
                }
            }
            if let Some(diffs) = st.window_diffs.lock().unwrap_or_else(|e| e.into_inner()).remove(&label) {
                for tab_name in diffs {
                    st.hub.resolve_diff(&tab_name, "closed", None);
                }
            }
            st.window_profiles.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
            st.window_workspaces.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
            sync_hub_workspaces(&st, None);
        }
        _ => {}
    }
}

fn has_workspace_windows(app: &AppHandle) -> bool {
    app.webview_windows()
        .values()
        .any(|w| w.label() != "settings")
}

fn focused_or_any_window(app: &AppHandle) -> Option<WebviewWindow> {
    let windows: Vec<WebviewWindow> = app
        .webview_windows()
        .into_values()
        .filter(|w| w.label() != "settings")
        .collect();
    windows
        .iter()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| windows.iter().find(|w| w.label() == "main"))
        .or(windows.first())
        .cloned()
}

fn focused_or_any_ready_window(app: &AppHandle, ready: &HashSet<String>) -> Option<WebviewWindow> {
    let windows: Vec<WebviewWindow> = app
        .webview_windows()
        .into_values()
        .filter(|w| w.label() != "settings" && ready.contains(w.label()))
        .collect();
    windows
        .iter()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| windows.iter().find(|w| w.label() == "main"))
        .or(windows.first())
        .cloned()
}

fn server_snapshot(st: &App) -> (Option<u16>, usize, Option<u16>, Option<String>, Option<String>) {
    let srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
    (
        srv.claude.as_ref().map(|c| c.port()),
        srv.claude.as_ref().map(|c| c.client_count()).unwrap_or(0),
        srv.mcp.as_ref().map(|m| m.port()),
        srv.mcp.as_ref().map(|m| m.token().to_string()),
        srv.ctl.as_ref().map(|c| c.endpoint().to_string()),
    )
}

fn build_integration_status_blocking(
    dirs: &Dirs,
    snap: (Option<u16>, usize, Option<u16>, Option<String>, Option<String>),
) -> ctl_ipc::IntegrationStatus {
    let (claude_port, claude_clients, mcp_port, mcp_token, ctl_socket) = snap;
    let integ = integrate::status(dirs);
    ctl_ipc::IntegrationStatus {
        claude_bridge_port: claude_port,
        claude_clients,
        mcp_server_port: mcp_port,
        mcp_token,
        ctl_socket,
        detected_ides: editors::detect_ides_cached(),
        explorer_menu: integ["explorerMenu"].as_bool().unwrap_or(false),
        explorer_file_menu: integ["explorerFileMenu"].as_bool().unwrap_or(false),
        explorer_scope: integ["explorerScope"]
            .as_str()
            .unwrap_or("none")
            .to_string(),
        app_paths: integ["appPaths"].as_bool().unwrap_or(false),
        cli_on_path: integ["cliOnPath"].as_bool().unwrap_or(false),
        tools_on_path: integ["toolsOnPath"].as_bool().unwrap_or(false),
        git_bash_for_apps: integ["gitBashForApps"].as_bool().unwrap_or(false),
        git_bash_path: integ["gitBashPath"].as_str().map(String::from),
        bash: integ["bash"].as_str().map(String::from),
    }
}

fn emit_integration_status(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (dirs, snap) = {
            let st: State<App> = app.state();
            (st.dirs.clone(), server_snapshot(&st))
        };
        if let Ok(status) = tauri::async_runtime::spawn_blocking(move || {
            build_integration_status_blocking(&dirs, snap)
        })
        .await
        {
            let _ = app.emit("integration:status", status);
        }
    });
}

fn sync_integration_servers(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let st: State<App> = app.state();
        let sync_lock = st.server_sync_lock.clone();
        let _sync_guard = sync_lock.lock().await;

        let s = st.settings.get();
        let want_claude = s["integrations"]["claudeIdeBridge"].as_bool().unwrap_or(true);
        let want_mcp = s["integrations"]["mcpServer"].as_bool().unwrap_or(true);
        st.hub
            .set_claude_respect_focus(s["integrations"]["claudeRespectFocus"].as_bool().unwrap_or(false));

        let (need_start_claude, need_start_mcp, mut changed) = {
            let mut srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
            let mut ch = false;
            if !want_claude {
                if let Some(mut c) = srv.claude.take() {
                    c.shutdown();
                    ch = true;
                }
            }
            if !want_mcp {
                if let Some(mut m) = srv.mcp.take() {
                    m.shutdown();
                    ch = true;
                }
            }
            (want_claude && srv.claude.is_none(), want_mcp && srv.mcp.is_none(), ch)
        };

        if need_start_claude {
            if let Ok(mut c) = claude_ide::ClaudeIdeServer::start(st.hub.clone()).await {
                let app_ev = app.clone();
                c.set_on_client_change(Arc::new(move |_| {
                    emit_integration_status(&app_ev);
                }));
                let mut srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
                if srv.claude.is_none() {
                    srv.claude = Some(c);
                    changed = true;
                } else {
                    c.shutdown();
                }
            }
        }

        if need_start_mcp {
            if let Ok(mut m) = mcp_server::McpServer::start(st.hub.clone(), st.dirs.mcp_discovery_file()).await {
                let mut srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
                if srv.mcp.is_none() {
                    srv.mcp = Some(m);
                    changed = true;
                } else {
                    m.shutdown();
                }
            }
        }

        if changed {
            emit_integration_status(&app);
        }
    });
}

fn dispatch_ui_action(app: &AppHandle, action: UiAction) {
    let st: State<App> = app.state();
    match action {
        UiAction::OpenFile(req) => {
            let (target, dropped_wait) = {
                let ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner());
                let mut queued = st.queued_actions.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(w) = focused_or_any_ready_window(app, &ready) {
                    (Some(w), None)
                } else if has_workspace_windows(app) {
                    if queued.len() < 128 {
                        queued.push(UiAction::OpenFile(req));
                        return;
                    } else {
                        (None, req.wait_id.clone())
                    }
                } else {
                    (None, None)
                }
            };
            if let Some(wid) = dropped_wait {
                st.hub.complete_wait(&wid);
                return;
            }
            if let Some(w) = target {
                record_window_wait(&st, w.label(), req.wait_id.as_deref());
                let _ = app.emit_to(w.label(), "integration:open-file", &req);
                let should_focus = req
                    .focus
                    .unwrap_or_else(|| st.hub.claude_respect_focus());
                if should_focus {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            } else {
                let wait_fallback = req.wait_id.clone();
                if create_window(
                    app,
                    WindowLaunchSpec {
                        open_file: Some(req.file_path),
                        line: req.line,
                        col: req.col,
                        wait_id: req.wait_id,
                        ..Default::default()
                    },
                )
                .is_err()
                {
                    if let Some(wid) = wait_fallback {
                        st.hub.complete_wait(&wid);
                    }
                }
            }
        }
        UiAction::OpenDiff(req) => {
            let (target, should_spawn, dropped) = {
                let ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner());
                let mut queued = st.queued_actions.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(w) = focused_or_any_ready_window(app, &ready) {
                    (Some(w), false, false)
                } else {
                    let empty = !has_workspace_windows(app);
                    if queued.len() < 128 {
                        queued.push(UiAction::OpenDiff(req.clone()));
                        (None, empty, false)
                    } else {
                        (None, false, true)
                    }
                }
            };
            if dropped {
                st.hub.resolve_diff(&req.tab_name, "closed", None);
                return;
            }
            if let Some(w) = target {
                record_window_diff(&st, w.label(), &req.tab_name);
                let _ = app.emit_to(w.label(), "integration:open-diff", &req);
                let should_focus = if req.source == "claude" {
                    st.hub.claude_respect_focus()
                } else {
                    true
                };
                if should_focus {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            } else if should_spawn && create_window(app, WindowLaunchSpec::default()).is_err() {
                st.hub.resolve_diff(&req.tab_name, "closed", None);
            }
        }
        UiAction::CloseDiff { tab_name } => {
            {
                let _ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner());
                let mut queued = st.queued_actions.lock().unwrap_or_else(|e| e.into_inner());
                queued.retain(|a| match (&tab_name, a) {
                    (None, UiAction::OpenDiff(_)) => false,
                    (Some(t), UiAction::OpenDiff(r)) if r.tab_name == *t => false,
                    _ => true,
                });
            }
            if let Some(ref t) = tab_name {
                remove_window_diff(&st, t);
            } else {
                st.window_diffs.lock().unwrap_or_else(|e| e.into_inner()).clear();
            }
            for w in app.webview_windows().values() {
                if w.label() != "settings" {
                    let _ = app.emit_to(w.label(), "integration:close-diff", &tab_name);
                }
            }
        }
        UiAction::SetLayout { layout } => {
            let target = {
                let ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner());
                let mut queued = st.queued_actions.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(w) = focused_or_any_ready_window(app, &ready) {
                    Some(w)
                } else {
                    if has_workspace_windows(app) && queued.len() < 128 {
                        queued.push(UiAction::SetLayout { layout });
                    }
                    return;
                }
            };
            if let Some(w) = target {
                let _ = app.emit_to(w.label(), "integration:set-layout", &layout);
            }
        }
        UiAction::Notify(ev) => {
            let target = {
                let ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner());
                let mut queued = st.queued_actions.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(w) = focused_or_any_ready_window(app, &ready) {
                    Some(w)
                } else {
                    if has_workspace_windows(app) && queued.len() < 128 {
                        queued.push(UiAction::Notify(ev));
                    }
                    return;
                }
            };
            if let Some(w) = target {
                let _ = app.emit_to(w.label(), "integration:notify", &ev);
                if !w.is_focused().unwrap_or(false) {
                    let kind = if ev.level == "error" {
                        UserAttentionType::Critical
                    } else {
                        UserAttentionType::Informational
                    };
                    let _ = w.request_user_attention(Some(kind));
                }
            }
        }
        UiAction::Focus { workspace } => {
            let matching_window = workspace.as_deref().and_then(|ws| {
                let norm = normalize(ws);
                let map = st.window_workspaces.lock().unwrap_or_else(|e| e.into_inner());
                let label = map.iter().find_map(|(l, w)| {
                    let same = if cfg!(windows) {
                        w.eq_ignore_ascii_case(&norm)
                    } else {
                        w == &norm
                    };
                    same.then(|| l.clone())
                })?;
                app.get_webview_window(&label)
            });
            if let Some(w) = matching_window.or_else(|| focused_or_any_window(app)) {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
                if let Some(ws) = workspace {
                    let is_ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner()).contains(w.label());
                    let ev = ctl_ipc::AgentNotifyEvent {
                        title: "Focused workspace".into(),
                        body: ws,
                        level: "info".into(),
                    };
                    if is_ready {
                        let _ = app.emit_to(w.label(), "integration:notify", &ev);
                    } else {
                        let _ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner());
                        let mut queued = st.queued_actions.lock().unwrap_or_else(|e| e.into_inner());
                        if queued.len() < 128 {
                            queued.push(UiAction::Notify(ev));
                        }
                    }
                }
            } else {
                let _ = create_window(
                    app,
                    WindowLaunchSpec {
                        cwd: workspace,
                        ..Default::default()
                    },
                );
            }
        }
        UiAction::NewWindow {
            profile_id,
            cwd,
            layout,
            open_file,
            line,
            col,
            diff_left,
            diff_right,
            wait_id,
        } => {
            let _ = create_window(
                app,
                WindowLaunchSpec {
                    profile_id,
                    cwd,
                    layout,
                    open_file,
                    line,
                    col,
                    diff_left,
                    diff_right,
                    wait_id,
                    ..Default::default()
                },
            );
        }
    }
}

fn pump_ui_actions(app: AppHandle, mut rx: tokio::sync::mpsc::UnboundedReceiver<UiAction>) {
    tauri::async_runtime::spawn(async move {
        while let Some(action) = rx.recv().await {
            dispatch_ui_action(&app, action);
        }
    });
}

// ---------- Window Commands ----------

#[tauri::command]
fn win_minimize(window: WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
fn win_toggle_maximize(window: WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        #[cfg(windows)]
        if window.label() != "settings" {
            let w_cap = window.clone();
            let _ = window.run_on_main_thread(move || {
                if let Ok(hwnd) = w_cap.hwnd() {
                    restore_maximized_caption_style_now(
                        hwnd.0 as windows_sys::Win32::Foundation::HWND,
                    );
                }
            });
        }
        let _ = window.unmaximize();
    } else {
        #[cfg(windows)]
        {
            let w_sub = window.clone();
            let _ = window.run_on_main_thread(move || {
                install_maximized_workarea_subclass(&w_sub);
            });
        }
        let _ = window.maximize();
        #[cfg(windows)]
        if window.label() != "settings" {
            let w_clamp = window.clone();
            let _ = window.run_on_main_thread(move || {
                if let Ok(hwnd) = w_clamp.hwnd() {
                    clamp_maximized_window_to_work_area(
                        hwnd.0 as windows_sys::Win32::Foundation::HWND,
                    );
                }
            });
        }
    }
}

#[tauri::command]
fn win_close(window: WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
fn win_force_close(window: WebviewWindow, st: State<App>) {
    st.force_close_windows
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(window.label().to_string());
    let _ = window.close();
}

#[tauri::command]
async fn win_new(app: AppHandle, spec: WindowLaunchSpec) -> R<()> {
    create_window(&app, spec).map(|_| ())
}

#[tauri::command]
async fn win_open_settings(
    app: AppHandle,
    st: State<'_, App>,
    page: Option<String>,
    active_profile_id: Option<String>,
) -> R<()> {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        if let Some(pid) = active_profile_id.filter(|p| !p.is_empty()) {
            let _ = app.emit_to("settings", "win:profile-changed", pid);
        }
        let _ = app.emit_to("settings", "settings:navigate", page);
        return Ok(());
    }

    let settings_val = st.settings.get();
    let boot_sys = json!({
        "windowsBuild": windows_build(),
        "home": paths::home(),
        "handoff": false,
        "isElevated": elevated_pty::is_process_elevated(),
        "profileId": active_profile_id,
        "view": "settings",
        "settingsPage": page,
    });
    let init = format!(
        "window.__BYNDERY__ = {};",
        json!({ "platform": platform(), "sys": boot_sys })
    );

    let nav_app = app.clone();
    let mut sb = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App("index.html?view=settings".into()))
        .title("Byndery Settings")
        .inner_size(1240.0, 780.0)
        .min_inner_size(860.0, 560.0)
        .center()
        .decorations(true)
        .visible(false)
        .initialization_script(&init)
        .on_navigation(move |url| {
            if url.scheme() == "byndery-file" || url.host_str() == Some("byndery-file.localhost") {
                return false;
            }
            let internal = url.scheme() == "tauri"
                || matches!(
                    url.host_str(),
                    Some("tauri.localhost") | Some("localhost") | Some("127.0.0.1")
                );
            if !internal && (url.scheme() == "http" || url.scheme() == "https") {
                use tauri_plugin_opener::OpenerExt;
                let _ = nav_app.opener().open_url(url.as_str(), None::<&str>);
            }
            internal
        });
    if st.isolated {
        let webview_dir = st.dirs.data.join("webview");
        let _ = std::fs::create_dir_all(&webview_dir);
        sb = sb.data_directory(webview_dir);
    }
    let w = sb
        .build()
        .map_err(|e| e.to_string())?;

    let dark = is_dark_theme(&settings_val);
    let material = settings_val["window"]["material"].as_str().unwrap_or("solid");
    let opacity = settings_val["window"]["opacity"].as_f64().unwrap_or(1.0);
    apply_theme_to_window(&w, &settings_val);
    apply_window_effects(&w, material, dark, opacity);

    let late = w.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        if !late.is_visible().unwrap_or(true) {
            let _ = late.show();
        }
    });
    Ok(())
}

#[tauri::command]
async fn win_open_file_in_main(app: AppHandle, path: String) -> R<()> {
    let norm = normalize(&path);
    if norm.trim().is_empty() {
        return Ok(());
    }
    dispatch_ui_action(
        &app,
        UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
            file_path: norm,
            line: None,
            col: None,
            preview: Some(false),
            view: None,
            focus: Some(true),
            wait_id: None,
        }),
    );
    Ok(())
}

#[tauri::command]
async fn win_open_tab_in_main(
    app: AppHandle,
    st: State<'_, App>,
    profile_id: String,
    elevated: Option<bool>,
) -> R<()> {
    let pid = profile_id.trim().to_string();
    let want_elevated = elevated.unwrap_or(false);
    let target = {
        let ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner());
        focused_or_any_ready_window(&app, &ready).or_else(|| focused_or_any_window(&app))
    };
    if let Some(w) = target {
        let _ = app.emit_to(
            w.label(),
            "win:open-tab",
            json!({ "profileId": pid, "elevated": want_elevated }),
        );
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    create_window(
        &app,
        WindowLaunchSpec {
            profile_id: (!pid.is_empty()).then_some(pid),
            elevated: Some(want_elevated),
            ..Default::default()
        },
    )
    .map(|_| ())
}

#[tauri::command]
async fn win_ready(window: WebviewWindow, app: AppHandle, st: State<'_, App>) -> R<()> {
    let label = window.label().to_string();
    if label == "main" {
        let should_max = st.cached_state.lock().unwrap_or_else(|e| e.into_inner())["maximized"] == json!(true);
        if should_max {
            #[cfg(windows)]
            {
                let w_sub = window.clone();
                let _ = window.run_on_main_thread(move || {
                    install_maximized_workarea_subclass(&w_sub);
                });
            }
            let _ = window.maximize();
            #[cfg(windows)]
            {
                let w_clamp = window.clone();
                let _ = window.run_on_main_thread(move || {
                    if let Ok(hwnd) = w_clamp.hwnd() {
                        clamp_maximized_window_to_work_area(
                            hwnd.0 as windows_sys::Win32::Foundation::HWND,
                        );
                    }
                });
            }
        }
    }
    let _ = window.show();
    let _ = window.set_focus();

    if label == "settings" {
        return Ok(());
    }

    let pending: Vec<UiAction> = {
        let mut ready = st.ready_windows.lock().unwrap_or_else(|e| e.into_inner());
        let mut queued = st.queued_actions.lock().unwrap_or_else(|e| e.into_inner());
        ready.insert(label);
        std::mem::take(&mut *queued)
    };
    for action in pending {
        dispatch_ui_action(&app, action);
    }
    Ok(())
}

#[tauri::command]
fn win_background(
    window: WebviewWindow,
    st: State<App>,
    color: String,
    _fg: Option<String>,
    translucent: Option<bool>,
) {
    let settings_val = st.settings.get();
    let allowed_translucent = is_window_translucent(&settings_val);
    let want_translucent = translucent.unwrap_or(allowed_translucent) && allowed_translucent;
    if want_translucent {
        let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
        return;
    }
    if color.trim().eq_ignore_ascii_case("transparent") {
        let _ = window.set_background_color(Some(theme_solid_bg(&settings_val)));
        return;
    }
    let hex = color.trim().trim_start_matches('#');
    if hex.len() == 6 {
        if let Ok(v) = u32::from_str_radix(hex, 16) {
            let _ = window.set_background_color(Some(tauri::window::Color(
                (v >> 16) as u8,
                (v >> 8) as u8,
                v as u8,
                255,
            )));
        }
    }
}

#[tauri::command]
fn win_set_theme(window: WebviewWindow, theme: String) {
    let t = match theme.as_str() {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    };
    let _ = window.set_theme(t);
    #[cfg(windows)]
    {
        let dark = match theme.as_str() {
            "dark" => true,
            "light" => false,
            _ => os_prefers_dark(),
        };
        set_windows_immersive_dark(&window, dark);
    }
}

#[tauri::command]
async fn win_set_effects(window: WebviewWindow, st: State<'_, App>, material: String, dark: bool) -> R<()> {
    let opacity = st.settings.get()["window"]["opacity"].as_f64().unwrap_or(1.0);
    apply_window_effects(&window, &material, dark, opacity);
    Ok(())
}

#[tauri::command]
async fn win_set_always_on_top(window: WebviewWindow, on: bool) -> R<()> {
    window.set_always_on_top(on).map_err(|e| e.to_string())
}

#[tauri::command]
fn win_set_progress_bar(window: WebviewWindow, status: String, progress: Option<u64>) {
    let st = match status.as_str() {
        "normal" => ProgressBarStatus::Normal,
        "error" => ProgressBarStatus::Error,
        "indeterminate" => ProgressBarStatus::Indeterminate,
        "paused" => ProgressBarStatus::Paused,
        _ => ProgressBarStatus::None,
    };
    let _ = window.set_progress_bar(ProgressBarState {
        status: Some(st),
        progress,
    });
}

#[tauri::command]
fn win_request_attention(window: WebviewWindow, critical: bool) {
    let kind = if critical {
        UserAttentionType::Critical
    } else {
        UserAttentionType::Informational
    };
    let _ = window.request_user_attention(Some(kind));
}

#[tauri::command]
fn win_devtools(window: WebviewWindow) {
    #[cfg(debug_assertions)]
    {
        if window.is_devtools_open() {
            window.close_devtools();
        } else {
            window.open_devtools();
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = window;
}

// ---------- Workspace Commands ----------

#[tauri::command]
async fn ws_initial(window: WebviewWindow, st: State<'_, App>) -> R<String> {
    let win_ws = st.window_workspaces.lock().unwrap_or_else(|e| e.into_inner()).get(window.label()).cloned();
    let cached_ws = st.cached_state.lock().unwrap_or_else(|e| e.into_inner())["workspace"].as_str().map(String::from);
    let initial_folder = st.initial_folder.clone();
    let restore_session = st.settings.get()["general"]["restoreSession"]
        .as_bool()
        .unwrap_or(false);
    let res = tauri::async_runtime::spawn_blocking(move || {
        if let Some(dir) = win_ws {
            if paths::native(&dir).is_dir() {
                return dir;
            }
        }
        let saved_ws = if restore_session { cached_ws } else { None };
        for c in [initial_folder, saved_ws].into_iter().flatten() {
            if paths::native(&c).is_dir() {
                return normalize(&c);
            }
        }
        if cfg!(debug_assertions) {
            if let Ok(cwd) = std::env::current_dir() {
                return paths::normalize_path(&cwd);
            }
        }
        paths::home()
    })
    .await
    .unwrap_or_else(|_| paths::home());
    Ok(res)
}

#[tauri::command]
async fn ws_save(window: WebviewWindow, app: AppHandle, st: State<'_, App>, dir: String) -> R<()> {
    let norm = normalize(&dir);
    st.window_workspaces
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(window.label().to_string(), norm.clone());
    sync_hub_workspaces(&st, Some(&norm));
    schedule_state_save(&app, json!({ "workspace": norm }));
    Ok(())
}

// ---------- Terminal Commands (Multi-Shell Tabs Per Window + Binary Channel) ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateArgs {
    cwd: String,
    cols: u16,
    rows: u16,
    profile: Option<String>,
    #[serde(default)]
    elevated: Option<bool>,
}

#[tauri::command]
async fn term_create(
    window: WebviewWindow,
    st: State<'_, App>,
    args: CreateArgs,
    on_data: Channel<Response>,
) -> R<Value> {
    let label = window.label().to_string();
    // Allow any valid requested shell profile inside any window; fall back to this
    // window's initial/tracked profile when no explicit profile is specified.
    let fallback_profile = {
        let map = st.window_profiles.lock().unwrap_or_else(|e| e.into_inner());
        map.get(&label).cloned()
    };
    let want = args
        .profile
        .clone()
        .filter(|p| !p.trim().is_empty())
        .or(fallback_profile);
    let want_elevated = args.elevated.unwrap_or(false);

    let dirs = st.dirs.clone();
    let s = st.settings.get();
    let user_layer = st.settings.user();
    let sessions = st.sessions.clone();
    let cwd = args.cwd.clone();
    let cols = args.cols.max(2);
    let rows = args.rows.max(1);

    let extra_env = {
        let srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
        srv.claude.as_ref().map(|c| c.env_vars()).unwrap_or_default()
    };

    let (info, resolved_id) = tauri::async_runtime::spawn_blocking(move || -> R<(Value, String)> {
        let profiles = shell::resolve_profiles_with_user(&dirs, &s, &user_layer);
        let default = s["general"]["defaultProfile"].as_str().unwrap_or("").to_string();
        let visible = |p: &&Value| p["hidden"] != json!(true);
        let p = profiles
            .iter()
            .find(|p| want.as_deref().map(|w| p["id"] == json!(w)).unwrap_or(false))
            .or_else(|| profiles.iter().filter(visible).find(|p| p["id"] == json!(default)))
            .or_else(|| profiles.iter().find(visible))
            .or_else(|| profiles.first())
            .cloned()
            .ok_or("No shell was found on this system.")?;

        let resolved_id = p["id"].as_str().unwrap_or("shell").to_string();
        // Only fall back to profile `startIn` when `args.cwd` is empty.
        let mut start = if cwd.trim().is_empty() {
            String::new()
        } else {
            normalize(&cwd)
        };
        if start.is_empty() {
            match p["startIn"].as_str() {
                Some("~") => start = paths::home(),
                Some(dir) if !dir.is_empty() && paths::native(dir).is_dir() => start = normalize(dir),
                _ => start = paths::home(),
            }
        }
        let spec = shell::spec_for(&dirs, &s, &p);
        let info = json!({
            "shell": spec.name,
            "profile": p["id"],
            "profileName": p["name"],
            "cwd": start,
            "integrated": spec.integrated,
            "elevated": want_elevated,
            "msys": spec.msys,
            "wsl": spec.wsl
        });
        let created = sessions.create(
            label,
            &spec,
            &start,
            cols,
            rows,
            0,
            0,
            info,
            &extra_env,
            on_data,
            want_elevated,
        )?;
        Ok((created, resolved_id))
    })
    .await
    .map_err(|e| e.to_string())??;

    st.window_profiles
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(window.label().to_string())
        .or_insert(resolved_id);
    Ok(info)
}

#[tauri::command]
async fn term_write(st: State<'_, App>, id: u32, data: String) -> R<()> {
    let sessions = st.sessions.clone();
    tauri::async_runtime::spawn_blocking(move || sessions.write(id, &data))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn term_silent_cd(st: State<'_, App>, id: u32, dir: String) -> R<bool> {
    let sessions = st.sessions.clone();
    tauri::async_runtime::spawn_blocking(move || sessions.silent_cd(id, &dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn term_ack(st: State<'_, App>, id: u32, n: usize) {
    st.sessions.ack(id, n);
}

#[tauri::command]
async fn term_resize(
    st: State<'_, App>,
    id: u32,
    cols: u16,
    rows: u16,
    pixel_width: Option<u16>,
    pixel_height: Option<u16>,
) -> R<()> {
    let sessions = st.sessions.clone();
    let pw = pixel_width.unwrap_or(0);
    let ph = pixel_height.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || sessions.resize(id, cols, rows, pw, ph))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn term_kill(st: State<'_, App>, id: u32) -> R<()> {
    let sessions = st.sessions.clone();
    tauri::async_runtime::spawn_blocking(move || sessions.kill(id))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn term_attach(
    window: WebviewWindow,
    st: State<'_, App>,
    id: u32,
    cols: u16,
    rows: u16,
    on_data: Channel<Response>,
) -> R<Option<Value>> {
    let sessions = st.sessions.clone();
    let label = window.label().to_string();
    let res = tauri::async_runtime::spawn_blocking(move || sessions.attach(&label, id, cols, rows, on_data))
        .await
        .map_err(|e| e.to_string())?;
    Ok(res)
}

#[tauri::command]
fn term_handoffs(window: WebviewWindow, st: State<'_, App>) -> Vec<u32> {
    let label = window.label().to_string();
    let mut ready = st.handoff_windows.lock().unwrap_or_else(|e| e.into_inner());
    let mut waiting = st.waiting_handoffs.lock().unwrap_or_else(|e| e.into_inner());
    ready.insert(label.clone());
    waiting.remove(&label).unwrap_or_default()
}

/// Strictly enforce one-shell-per-window for Windows Default Terminal console handoffs:
/// - On cold-start `--handoff`, the first incoming console reuses `"main"` if it has not
///   claimed a handoff yet instead of spawning a second window.
/// - Classified known shells follow `general.handoffWindowing`:
///   - `newWindow` (default): spawn a fresh lightweight Terminal-mode window for that shell.
///   - `reuseSameShell`: attach ONLY to an existing window running the exact same profile ID;
///     otherwise spawn a new Terminal-mode window for that shell.
/// - Non-shell console programs (python, installers, .bat) ALWAYS get their own lightweight window.
#[cfg_attr(not(windows), allow(dead_code))]
fn receive_console(app: &AppHandle, id: u32, header: handoff::Header) {
    let st: State<App> = app.state();
    let s = st.settings.get();
    let user = st.settings.user();
    let profiles = shell::resolve_profiles_with_user(&st.dirs, &s, &user);
    let classified = shell::classify_handoff_profile(&header.program, &header.title, &profiles);
    let policy = s["general"]["handoffWindowing"].as_str().unwrap_or("newWindow");

    // On cold-start `--handoff`, reuse `"main"` for the very first console handoff
    // rather than spawning a second empty window alongside `"main"`.
    let cold_main = if st.launched_for_handoff {
        let mut claimed = st.main_handoff_claimed.lock().unwrap_or_else(|e| e.into_inner());
        if !*claimed {
            if let Some(w) = app.get_webview_window("main") {
                *claimed = true;
                Some(w)
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    if let Some(main_win) = cold_main {
        if let Some(ref pid) = classified {
            st.window_profiles
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert("main".to_string(), pid.clone());
            let _ = app.emit_to("main", "win:profile-changed", pid);
        }
        let main_ready = {
            let ready = st.handoff_windows.lock().unwrap_or_else(|e| e.into_inner());
            let mut waiting = st.waiting_handoffs.lock().unwrap_or_else(|e| e.into_inner());
            if ready.contains("main") {
                true
            } else {
                waiting.entry("main".to_string()).or_default().push(id);
                false
            }
        };
        if main_ready {
            let _ = app.emit_to("main", "term:handoff", id);
            let _ = main_win.unminimize();
            let _ = main_win.show();
            let _ = main_win.set_focus();
        }
        return;
    }

    let target = if policy == "reuseSameShell" {
        if let Some(ref pid) = classified {
            let ready_labels = st.handoff_windows.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let win_profiles = st.window_profiles.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let matching: Vec<WebviewWindow> = app
                .webview_windows()
                .into_values()
                .filter(|w| {
                    ready_labels.contains(w.label())
                        && win_profiles.get(w.label()).map(|p| p == pid).unwrap_or(false)
                })
                .collect();
            matching
                .iter()
                .find(|w| w.is_focused().unwrap_or(false))
                .or(matching.first())
                .cloned()
        } else {
            None
        }
    } else {
        None
    };

    match target {
        Some(w) => {
            let _ = app.emit_to(w.label(), "term:handoff", id);
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
        None => {
            // `create_window` inserts `handoff_id` under the newly allocated window label
            // before building the webview so `term_handoffs` drains ONLY its own console.
            let _ = create_window(
                app,
                WindowLaunchSpec {
                    profile_id: classified,
                    cwd: header.cwd,
                    layout: Some("terminal".into()),
                    handoff: Some(true),
                    handoff_id: Some(id),
                    ..Default::default()
                },
            );
        }
    }
}

// ---------- Files, Baselines & Git Commands ----------

#[tauri::command]
async fn fs_list(dir: String) -> R<Vec<files::DirEntry>> {
    tauri::async_runtime::spawn_blocking(move || files::list(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_read(
    path: String,
    encoding: Option<String>,
    allow_large: Option<bool>,
) -> R<files::ReadResult> {
    let large = allow_large.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        files::read_with_options(&path, encoding.as_deref(), large)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_write(
    path: String,
    text: String,
    bom: Option<bool>,
    eol: Option<String>,
    encoding: Option<String>,
) -> R<f64> {
    tauri::async_runtime::spawn_blocking(move || {
        files::write_with_encoding(&path, &text, bom, eol, encoding)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_save_asset(
    doc_path: String,
    bytes: Vec<u8>,
    suggested_name: String,
    asset_dir_pattern: String,
) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || {
        files::save_asset(&doc_path, &bytes, &suggested_name, &asset_dir_pattern)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_export_file(path: String, content: String) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || files::export_file(&path, &content))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_inspect_binary(path: String) -> R<office::BinaryFileMeta> {
    tauri::async_runtime::spawn_blocking(move || office::inspect_binary(&path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_read_bytes(path: String) -> R<Response> {
    let bytes = tauri::async_runtime::spawn_blocking(move || office::read_bytes(&path))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Response::new(bytes))
}

#[tauri::command]
async fn fs_write_bytes(request: tauri::ipc::Request<'_>) -> R<f64> {
    let raw_path = request
        .headers()
        .get("x-byndery-path")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .filter(|p| !p.is_empty())
        .ok_or_else(|| "Missing x-byndery-path header".to_string())?;
    let create_parents = request
        .headers()
        .get("x-create-parents")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    let payload: Vec<u8> = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        tauri::ipc::InvokeBody::Json(val) => {
            if let Some(arr) = val.get("bytes").and_then(|b| b.as_array()) {
                arr.iter()
                    .map(|n| n.as_u64().unwrap_or(0) as u8)
                    .collect()
            } else {
                return Err("Expected raw binary payload for fs_write_bytes".into());
            }
        }
    };

    tauri::async_runtime::spawn_blocking(move || office::write_bytes(&raw_path, &payload, create_parents))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn office_parse_spreadsheet(path: String) -> R<office::ParsedWorkbook> {
    tauri::async_runtime::spawn_blocking(move || office::parse_spreadsheet(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn office_parse_legacy_doc(path: String) -> R<office::LegacyDocPayload> {
    tauri::async_runtime::spawn_blocking(move || office::parse_legacy_doc(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn office_parse_legacy_ppt(path: String) -> R<office::LegacyPptPayload> {
    tauri::async_runtime::spawn_blocking(move || office::parse_legacy_ppt(&path))
        .await
        .map_err(|e| e.to_string())?
}

async fn ensure_office_server_started(st: &App) -> Result<(), String> {
    let _guard = st.office_server_lock.lock().await;
    let needs_start = st.servers.lock().unwrap_or_else(|e| e.into_inner()).office.is_none();
    if needs_start {
        let srv = office_server::OfficeServer::start(st.dirs.clone(), st.packs.clone()).await?;
        st.servers.lock().unwrap_or_else(|e| e.into_inner()).office = Some(srv);
    }
    Ok(())
}

#[tauri::command]
async fn office_pack_entry_url(
    st: State<'_, App>,
    pack_id: String,
) -> R<office_server::OfficePackEndpoint> {
    // Verify the pack is an installed, healthy OfficeEditor BEFORE binding any loopback port.
    let packs = st.packs.clone();
    let dirs = st.dirs.clone();
    let pid_check = pack_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        packs.resolve_installed_office_editor(&dirs, &pid_check)
    })
    .await
    .map_err(|e| e.to_string())??;

    ensure_office_server_started(&st).await?;
    let srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
    srv.office
        .as_ref()
        .ok_or_else(|| "Office extension server unavailable".to_string())?
        .endpoint_for_pack(&pack_id)
}

#[tauri::command]
async fn office_register_file_blob(
    st: State<'_, App>,
    path: String,
    strip_watermarks: Option<bool>,
) -> R<office_server::OfficeBlobEndpoint> {
    // Validate & optionally strip OOXML watermarks off the async executor BEFORE binding loopback port.
    let check_path = path.clone();
    let strip = strip_watermarks.unwrap_or(false);
    let prepared = tauri::async_runtime::spawn_blocking(move || {
        office_server::prepare_file_blob(&check_path, strip)
    })
    .await
    .map_err(|e| e.to_string())??;

    ensure_office_server_started(&st).await?;
    let srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
    srv.office
        .as_ref()
        .ok_or_else(|| "Office extension server unavailable".to_string())?
        .insert_prepared_blob(prepared)
}

#[tauri::command]
async fn office_release_file_blob(st: State<'_, App>, blob_id: String) -> R<()> {
    if let Some(srv) = st.servers.lock().unwrap_or_else(|e| e.into_inner()).office.as_ref() {
        srv.release_file_blob(&blob_id);
    }
    Ok(())
}

#[tauri::command]
async fn office_read_clean_bytes(
    path: String,
    strip_watermarks: Option<bool>,
) -> R<office::OfficeCleanBytesResult> {
    let strip = strip_watermarks.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || office::read_clean_bytes(&path, strip))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn office_load_univer(path: String) -> R<office::UniverLoadResult> {
    tauri::async_runtime::spawn_blocking(move || office::load_univer(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn office_save_univer(
    path: String,
    original_path: Option<String>,
    snapshot_json: String,
) -> R<office::BinaryWriteResult> {
    tauri::async_runtime::spawn_blocking(move || {
        office::save_univer(&path, original_path.as_deref(), &snapshot_json)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn office_inspect_fidelity(path: String) -> R<office::OfficeFidelityReport> {
    tauri::async_runtime::spawn_blocking(move || office::inspect_fidelity(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn office_preview_file(path: String) -> R<office::OfficeFallbackPreview> {
    tauri::async_runtime::spawn_blocking(move || office::preview_file(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_stat(path: String) -> R<Option<files::FileStat>> {
    tauri::async_runtime::spawn_blocking(move || files::stat(&path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_watch(app: AppHandle, window: WebviewWindow, st: State<'_, App>, root: String) -> R<()> {
    let watchers = st.watchers.clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || watchers.watch(&app, &label, &root))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn fs_unwatch(window: WebviewWindow, st: State<'_, App>) -> R<()> {
    let watchers = st.watchers.clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || watchers.unwatch(&label))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn fs_watch_file(
    app: AppHandle,
    window: WebviewWindow,
    st: State<'_, App>,
    path: String,
) -> R<()> {
    let watchers = st.watchers.clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || watchers.watch_file(&app, &label, &path))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn fs_unwatch_file(window: WebviewWindow, st: State<'_, App>, path: String) -> R<()> {
    let watchers = st.watchers.clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || watchers.unwatch_file(&label, &path))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn fs_drives() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(files::drives)
        .await
        .unwrap_or_else(|_| vec!["/".into()])
}

#[tauri::command]
async fn fs_find(root: String) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || files::find(&root))
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn fs_rename(from: String, to: String) -> R<()> {
    tauri::async_runtime::spawn_blocking(move || files::rename(&from, &to))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_copy(src: String, dst: String, auto_rename: Option<bool>) -> R<String> {
    let rename_on_collision = auto_rename.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        if rename_on_collision {
            files::copy_path(&src, &dst)
        } else {
            files::copy_path_with_options(&src, &dst, false)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_trash(path: String) -> R<()> {
    tauri::async_runtime::spawn_blocking(move || files::trash(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_delete_permanent(path: String) -> R<()> {
    tauri::async_runtime::spawn_blocking(move || files::delete_permanent(&path))
        .await
        .map_err(|e| e.to_string())?
}

static OS_DRAG_ACTIVE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

struct DragActiveGuard;

impl Drop for DragActiveGuard {
    fn drop(&mut self) {
        OS_DRAG_ACTIVE.store(false, std::sync::atomic::Ordering::Release);
    }
}

fn png_crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            crc = if (crc & 1) != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(payload);
    let crc = png_crc32(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

/// Generates a compact 32x32 RGBA PNG preview badge (file, folder, or multi-item stack)
/// in memory for native OS drag-and-drop (`IDragSourceHelper` / `NSImage` / `GdkPixbuf`).
fn build_drag_preview_png(is_dir: bool, multi: bool) -> Vec<u8> {
    use flate2::{write::ZlibEncoder, Compression};
    use std::io::Write;

    const W: usize = 32;
    const H: usize = 32;
    let mut rgba = vec![0u8; W * H * 4];
    let mut set_px = |x: usize, y: usize, r: u8, g: u8, b: u8, a: u8| {
        if x < W && y < H {
            let i = (y * W + x) * 4;
            rgba[i] = r;
            rgba[i + 1] = g;
            rgba[i + 2] = b;
            rgba[i + 3] = a;
        }
    };

    // Optional back card for multi-item selection
    if multi {
        for y in 3..25 {
            for x in 9..28 {
                let border = x == 9 || x == 27 || y == 3 || y == 24;
                if border {
                    set_px(x, y, 76, 122, 184, 210);
                } else {
                    set_px(x, y, 224, 236, 250, 195);
                }
            }
        }
    }

    if is_dir {
        // Fluent folder glyph: top tab (4..15, 6..10) + body (4..27, 9..27)
        for y in 6..10 {
            for x in 4..15 {
                let border = x == 4 || x == 14 || y == 6;
                if border {
                    set_px(x, y, 184, 134, 42, 240);
                } else {
                    set_px(x, y, 245, 206, 114, 235);
                }
            }
        }
        for y in 9..27 {
            for x in 4..28 {
                let corner = (x == 4 || x == 27) && (y == 9 || y == 26);
                if corner {
                    continue;
                }
                let border = x == 4 || x == 27 || y == 9 || y == 26;
                if border {
                    set_px(x, y, 184, 134, 42, 245);
                } else {
                    set_px(x, y, 250, 218, 138, 232);
                }
            }
        }
    } else {
        // Fluent document sheet (6..25, 5..28) with folded top-right corner
        for y in 5..29 {
            for x in 6..26 {
                let fold_cut = x >= 20 && y <= 10 && (x - 20) + (10 - y) > 5;
                if fold_cut {
                    continue;
                }
                let border = x == 6
                    || x == 25
                    || y == 5
                    || y == 28
                    || (x >= 20 && y <= 10 && (x - 20) + (10 - y) == 5)
                    || (x == 20 && y <= 10)
                    || (y == 10 && x >= 20);
                if border {
                    set_px(x, y, 48, 118, 214, 245);
                } else if (y == 15 || y == 19 || y == 23) && (10..22).contains(&x) {
                    set_px(x, y, 102, 148, 206, 220);
                } else {
                    set_px(x, y, 240, 246, 254, 238);
                }
            }
        }
    }

    // Encode PNG scanlines (filter byte 0 per row)
    let mut raw = Vec::with_capacity(H * (1 + W * 4));
    for y in 0..H {
        raw.push(0u8);
        let row = &rgba[y * W * 4..(y + 1) * W * 4];
        raw.extend_from_slice(row);
    }
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    let _ = encoder.write_all(&raw);
    let compressed = encoder.finish().unwrap_or_default();

    let mut png = Vec::with_capacity(compressed.len() + 64);
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&(W as u32).to_be_bytes());
    ihdr[4..8].copy_from_slice(&(H as u32).to_be_bytes());
    ihdr[8] = 8; // 8-bit depth
    ihdr[9] = 6; // RGBA
    push_png_chunk(&mut png, b"IHDR", &ihdr);
    push_png_chunk(&mut png, b"IDAT", &compressed);
    push_png_chunk(&mut png, b"IEND", &[]);
    png
}

fn drag_preview_png(is_dir: bool, count: usize) -> Vec<u8> {
    static FILE_SINGLE: OnceLock<Vec<u8>> = OnceLock::new();
    static DIR_SINGLE: OnceLock<Vec<u8>> = OnceLock::new();
    static MULTI_ITEMS: OnceLock<Vec<u8>> = OnceLock::new();
    if count > 1 {
        MULTI_ITEMS
            .get_or_init(|| build_drag_preview_png(is_dir, true))
            .clone()
    } else if is_dir {
        DIR_SINGLE
            .get_or_init(|| build_drag_preview_png(true, false))
            .clone()
    } else {
        FILE_SINGLE
            .get_or_init(|| build_drag_preview_png(false, false))
            .clone()
    }
}

fn prepare_drag_paths(paths: &[String]) -> R<(Vec<std::path::PathBuf>, bool)> {
    if paths.is_empty() {
        return Err("No paths provided for native drag".into());
    }
    let mut seen = HashSet::new();
    let mut resolved = Vec::with_capacity(paths.len());
    let mut first_is_dir = false;
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let norm = normalize(trimmed);
        let dedup_key = if cfg!(windows) {
            norm.to_ascii_lowercase()
        } else {
            norm.clone()
        };
        if !seen.insert(dedup_key) {
            continue;
        }
        let mut native_p = paths::native(&norm);
        if !native_p.is_absolute() {
            if let Ok(cwd) = std::env::current_dir() {
                native_p = cwd.join(native_p);
            }
        }
        let meta = std::fs::metadata(&native_p)
            .map_err(|e| format!("Cannot drag '{}': {e}", norm))?;
        if resolved.is_empty() {
            first_is_dir = meta.is_dir();
        }
        resolved.push(native_p);
    }
    if resolved.is_empty() {
        return Err("No valid existing paths provided for native drag".into());
    }
    Ok((resolved, first_is_dir))
}

#[tauri::command]
async fn fs_start_drag(
    window: WebviewWindow,
    paths: Vec<String>,
    mode: Option<String>,
) -> R<String> {
    let (native_paths, first_is_dir) =
        tauri::async_runtime::spawn_blocking(move || prepare_drag_paths(&paths))
            .await
            .map_err(|e| e.to_string())??;

    if OS_DRAG_ACTIVE
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        )
        .is_err()
    {
        return Ok("cancelled".into());
    }
    let guard = DragActiveGuard;
    let is_move = mode
        .as_deref()
        .is_some_and(|m| m.eq_ignore_ascii_case("move"));
    let drag_mode = if is_move {
        drag::DragMode::Move
    } else {
        drag::DragMode::Copy
    };
    let preview_png = drag_preview_png(first_is_dir, native_paths.len());

    let (tx, rx) = tokio::sync::oneshot::channel::<R<String>>();
    let shared_state = Arc::new(Mutex::new(Some((tx, guard))));
    let state_cb = shared_state.clone();
    let state_err = shared_state.clone();
    let win_main = window.clone();

    if let Err(e) = window.run_on_main_thread(move || {
        let on_drop = move |res: drag::DragResult, _cursor: drag::CursorPosition| {
            if let Some((tx, _guard)) = state_cb
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let outcome = match res {
                    drag::DragResult::Dropped => {
                        if is_move {
                            "moved"
                        } else {
                            "copied"
                        }
                    }
                    drag::DragResult::Cancel => "cancelled",
                };
                let _ = tx.send(Ok(outcome.to_string()));
            }
        };
        let opts = drag::Options {
            skip_animatation_on_cancel_or_failure: false,
            mode: drag_mode,
        };
        let item = drag::DragItem::Files(native_paths);
        let image = drag::Image::Raw(preview_png);

        #[cfg(target_os = "linux")]
        let drag_res: Result<(), String> = match win_main.gtk_window() {
            Ok(gtk_win) => drag::start_drag(&gtk_win, item, image, on_drop, opts)
                .map_err(|err| err.to_string()),
            Err(err) => Err(err.to_string()),
        };

        #[cfg(any(windows, target_os = "macos"))]
        let drag_res: Result<(), String> =
            drag::start_drag(&win_main, item, image, on_drop, opts)
                .map_err(|err| err.to_string());

        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        let drag_res: Result<(), String> = {
            let _ = (win_main, item, image, on_drop, opts);
            Err("Native drag-and-drop is not supported on this platform".into())
        };

        if let Err(err) = drag_res {
            if let Some((tx, _guard)) = state_err
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = tx.send(Err(err));
            }
        }
    }) {
        if let Some((tx, _guard)) = shared_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(Err(e.to_string()));
        }
    }

    rx.await
        .unwrap_or_else(|_| Ok("cancelled".to_string()))
}

#[tauri::command]
async fn fs_create(path: String, dir: bool) -> R<()> {
    tauri::async_runtime::spawn_blocking(move || files::create(&path, dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn fs_capture_baseline(st: State<'_, App>, path: String, text: String) {
    st.baselines.capture(&path, text);
}

#[tauri::command]
fn fs_get_baseline(st: State<'_, App>, path: String) -> Option<String> {
    st.baselines.get(&path)
}

#[tauri::command]
async fn fs_list_session_changes(st: State<'_, App>, root: String) -> R<Vec<files::SessionChange>> {
    let baselines = st.baselines.clone();
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || {
        let gs = git::status_with_msys(&root, Some(&msys));
        baselines.list_changes_with_msys(&root, &gs, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn fs_reset_baselines(st: State<'_, App>, root: String) {
    st.baselines.reset(&root);
}

#[tauri::command]
async fn fs_probe(st: State<'_, App>, path: String) -> R<Option<inspect::FileProbe>> {
    // Register probed path into byndery-file:// scope immediately so previews
    // for out-of-workspace files never race with reportEditors().
    let trimmed = path.trim();
    if !trimmed.is_empty() {
        let p = paths::native(trimmed);
        let mut ring = st.probed_files.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = ring.iter().position(|existing| existing == &p) {
            ring.remove(pos);
        }
        if ring.len() >= 256 {
            ring.pop_front();
        }
        ring.push_back(p);
    }
    tauri::async_runtime::spawn_blocking(move || inspect::probe(&path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_read_hex(
    path: String,
    offset: u64,
    length: usize,
    include_meta: Option<bool>,
) -> R<inspect::HexSlice> {
    let meta = include_meta.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || inspect::read_hex(&path, offset, length, meta))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_inspect_archive(path: String) -> R<inspect::ArchiveListing> {
    tauri::async_runtime::spawn_blocking(move || inspect::inspect_archive(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_read_archive_entry(path: String, entry_path: String) -> R<files::ReadResult> {
    tauri::async_runtime::spawn_blocking(move || inspect::read_archive_entry(&path, &entry_path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_read_archive_entry_bytes(path: String, entry_path: String) -> R<Response> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        inspect::read_archive_entry_bytes(&path, &entry_path)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(Response::new(bytes))
}

#[tauri::command]
async fn fs_inspect_sqlite(path: String) -> R<inspect::SqliteOverview> {
    tauri::async_runtime::spawn_blocking(move || inspect::inspect_sqlite(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_query_sqlite(
    path: String,
    sql: String,
    limit: Option<usize>,
    offset: Option<usize>,
) -> R<inspect::SqliteQueryResult> {
    let lim = limit.unwrap_or(200);
    let off = offset.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || inspect::query_sqlite(&path, &sql, lim, off))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn fs_inspect_font(path: String) -> R<inspect::FontOverview> {
    tauri::async_runtime::spawn_blocking(move || inspect::inspect_font(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_status(st: State<'_, App>, root: String) -> R<git::GitState> {
    let msys = st.dirs.msys_pack_dir();
    Ok(tauri::async_runtime::spawn_blocking(move || git::status_with_msys(&root, Some(&msys)))
        .await
        .unwrap_or_default())
}

#[tauri::command]
async fn git_show(st: State<'_, App>, path: String) -> R<Option<String>> {
    let msys = st.dirs.msys_pack_dir();
    Ok(tauri::async_runtime::spawn_blocking(move || git::show_with_msys(&path, Some(&msys)))
        .await
        .ok()
        .flatten())
}

#[tauri::command]
async fn git_show_ref(st: State<'_, App>, root: String, spec: String) -> R<Option<String>> {
    let msys = st.dirs.msys_pack_dir();
    Ok(
        tauri::async_runtime::spawn_blocking(move || git::show_ref_with_msys(&root, &spec, Some(&msys)))
            .await
            .ok()
            .flatten(),
    )
}

#[tauri::command]
async fn git_stage_file(st: State<'_, App>, path: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::stage_file_with_msys(&path, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_unstage_file(st: State<'_, App>, path: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::unstage_file_with_msys(&path, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_stage_files(st: State<'_, App>, root: String, paths: Vec<String>) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::stage_files_with_msys(&root, &paths, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_unstage_files(st: State<'_, App>, root: String, paths: Vec<String>) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || {
        git::unstage_files_with_msys(&root, &paths, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_stage_all(st: State<'_, App>, root: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::stage_all_with_msys(&root, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_unstage_all(st: State<'_, App>, root: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::unstage_all_with_msys(&root, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_revert_file(st: State<'_, App>, path: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::revert_file_with_msys(&path, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_discard_all(
    st: State<'_, App>,
    root: String,
    include_untracked: Option<bool>,
) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    let untracked = include_untracked.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        git::discard_all_with_msys(&root, untracked, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_apply_patch(
    st: State<'_, App>,
    root: String,
    patch: String,
    cached: Option<bool>,
    reverse: Option<bool>,
) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    let c = cached.unwrap_or(false);
    let r = reverse.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        git::apply_patch_with_msys(&root, &patch, c, r, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_commit(
    st: State<'_, App>,
    root: String,
    message: String,
    amend: Option<bool>,
    no_verify: Option<bool>,
    sign_off: Option<bool>,
) -> R<String> {
    let msys = st.dirs.msys_pack_dir();
    let am = amend.unwrap_or(false);
    let nv = no_verify.unwrap_or(false);
    let so = sign_off.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        git::commit_with_msys(&root, &message, am, nv, so, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_last_commit_message(st: State<'_, App>, root: String) -> R<String> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::last_commit_message_with_msys(&root, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_undo_last_commit(st: State<'_, App>, root: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::undo_last_commit_with_msys(&root, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_branches(st: State<'_, App>, root: String) -> R<Vec<git::GitBranchInfo>> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::branches_with_msys(&root, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_checkout(
    st: State<'_, App>,
    root: String,
    target: String,
    create_new: Option<bool>,
) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    let create = create_new.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        git::checkout_with_msys(&root, &target, create, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_create_branch(
    st: State<'_, App>,
    root: String,
    name: String,
    start_point: Option<String>,
) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || {
        git::create_branch_with_msys(&root, &name, start_point.as_deref(), Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_delete_branch(
    st: State<'_, App>,
    root: String,
    name: String,
    force: Option<bool>,
) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    let f = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        git::delete_branch_with_msys(&root, &name, f, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_merge_branch(st: State<'_, App>, root: String, name: String) -> R<String> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::merge_branch_with_msys(&root, &name, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_fetch(st: State<'_, App>, root: String) -> R<String> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::fetch_with_msys(&root, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_pull(st: State<'_, App>, root: String, rebase: Option<bool>) -> R<String> {
    let msys = st.dirs.msys_pack_dir();
    let rb = rebase.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || git::pull_with_msys(&root, rb, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_push(st: State<'_, App>, root: String, set_upstream: Option<bool>) -> R<String> {
    let msys = st.dirs.msys_pack_dir();
    let su = set_upstream.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || git::push_with_msys(&root, su, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_init(st: State<'_, App>, root: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::init_with_msys(&root, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_log(
    st: State<'_, App>,
    root: String,
    limit: Option<usize>,
    skip: Option<usize>,
    branch: Option<String>,
    path: Option<String>,
    query: Option<String>,
) -> R<Vec<git::GitCommitInfo>> {
    let msys = st.dirs.msys_pack_dir();
    let lim = limit.unwrap_or(80);
    let sk = skip.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || {
        git::log_with_msys(
            &root,
            lim,
            sk,
            branch.as_deref(),
            path.as_deref(),
            query.as_deref(),
            Some(&msys),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_commit_files(st: State<'_, App>, root: String, oid: String) -> R<Vec<git::GitCommitFile>> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::commit_files_with_msys(&root, &oid, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_stashes(st: State<'_, App>, root: String) -> R<Vec<git::GitStashEntry>> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::stashes_with_msys(&root, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_stash_push(
    st: State<'_, App>,
    root: String,
    message: Option<String>,
    include_untracked: Option<bool>,
) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    let untracked = include_untracked.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        git::stash_push_with_msys(&root, message.as_deref(), untracked, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_stash_pop(st: State<'_, App>, root: String, ref_name: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || {
        git::stash_pop_with_msys(&root, &ref_name, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_stash_apply(st: State<'_, App>, root: String, ref_name: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || {
        git::stash_apply_with_msys(&root, &ref_name, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_stash_drop(st: State<'_, App>, root: String, ref_name: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || {
        git::stash_drop_with_msys(&root, &ref_name, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_operation_action(st: State<'_, App>, root: String, action: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || {
        git::operation_action_with_msys(&root, &action, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_resolve_conflict(st: State<'_, App>, path: String, side: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || {
        git::resolve_conflict_with_msys(&path, &side, Some(&msys))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_gutter_diff(st: State<'_, App>, path: String) -> R<Vec<git::GitDiffLineMarker>> {
    let msys = st.dirs.msys_pack_dir();
    Ok(
        tauri::async_runtime::spawn_blocking(move || git::gutter_diff_with_msys(&path, Some(&msys)))
            .await
            .unwrap_or_default(),
    )
}

#[tauri::command]
async fn git_blame(st: State<'_, App>, path: String) -> R<Vec<git::GitBlameLine>> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::blame_with_msys(&path, Some(&msys)))
        .await
        .map_err(|e| e.to_string())?
}

// ---------- Language Server Protocol (LSP) Commands ----------

fn lsp_bin_overrides(settings: &Value) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(obj) = settings["packs"]["languageBinOverrides"].as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    map.insert(k.clone(), t.to_string());
                }
            }
        }
    }
    map
}

#[tauri::command]
async fn lsp_statuses(st: State<'_, App>, root: Option<String>) -> R<Vec<lsp::LspServerStatus>> {
    let overrides = lsp_bin_overrides(&st.settings.get());
    Ok(st
        .lsp
        .statuses_for_root(&st.packs, &overrides, root.as_deref())
        .await)
}

#[tauri::command]
async fn lsp_open_document(
    st: State<'_, App>,
    root: String,
    path: String,
    language_id: String,
    text: String,
) -> R<bool> {
    let overrides = lsp_bin_overrides(&st.settings.get());
    st.lsp
        .open_document(&st.packs, &overrides, &root, &path, &language_id, &text)
        .await
}

#[tauri::command]
async fn lsp_change_document(
    st: State<'_, App>,
    path: String,
    version: i64,
    text: String,
) -> R<()> {
    st.lsp.change_document(&path, version, &text).await
}

#[tauri::command]
async fn lsp_save_document(st: State<'_, App>, path: String, text: String) -> R<()> {
    st.lsp.save_document(&path, &text).await
}

#[tauri::command]
async fn lsp_close_document(st: State<'_, App>, path: String) -> R<()> {
    st.lsp.close_document(&path).await
}

#[tauri::command]
async fn lsp_hover(
    st: State<'_, App>,
    path: String,
    line: u32,
    col: u32,
) -> R<Option<lsp::LspHoverResult>> {
    st.lsp.hover(&path, line, col).await
}

#[tauri::command]
async fn lsp_completion(
    st: State<'_, App>,
    path: String,
    line: u32,
    col: u32,
) -> R<Vec<lsp::LspCompletionItem>> {
    st.lsp.completion(&path, line, col).await
}

#[tauri::command]
async fn lsp_definition(
    st: State<'_, App>,
    path: String,
    line: u32,
    col: u32,
) -> R<Vec<lsp::LspLocation>> {
    st.lsp.definition(&path, line, col).await
}

#[tauri::command]
async fn lsp_references(
    st: State<'_, App>,
    path: String,
    line: u32,
    col: u32,
) -> R<Vec<lsp::LspLocation>> {
    st.lsp.references(&path, line, col).await
}

#[tauri::command]
async fn lsp_signature_help(
    st: State<'_, App>,
    path: String,
    line: u32,
    col: u32,
) -> R<Option<lsp::LspSignatureHelp>> {
    st.lsp.signature_help(&path, line, col).await
}

#[tauri::command]
async fn lsp_rename(
    st: State<'_, App>,
    path: String,
    line: u32,
    col: u32,
    new_name: String,
) -> R<Option<lsp::LspWorkspaceEdit>> {
    st.lsp.rename(&path, line, col, &new_name).await
}

#[tauri::command]
async fn lsp_document_symbols(st: State<'_, App>, path: String) -> R<Vec<lsp::LspDocumentSymbol>> {
    st.lsp.document_symbols(&path).await
}

// ---------- Cross-File Workspace Symbols & Text Search Commands ----------

#[tauri::command]
async fn symbols_lookup_definitions(
    root: String,
    symbol: String,
    from_path: Option<String>,
    limit: Option<usize>,
) -> R<Vec<symbols::WorkspaceSymbolMatch>> {
    let lim = limit.unwrap_or(24);
    tauri::async_runtime::spawn_blocking(move || {
        symbols::lookup_definitions(&root, &symbol, from_path.as_deref(), lim)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn symbols_find_references(
    root: String,
    symbol: String,
    limit: Option<usize>,
) -> R<Vec<symbols::WorkspaceReferenceMatch>> {
    let lim = limit.unwrap_or(200);
    tauri::async_runtime::spawn_blocking(move || symbols::find_references(&root, &symbol, lim))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn symbols_resolve_import(
    root: String,
    from_path: String,
    specifier: String,
) -> R<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
        symbols::resolve_import(&root, &from_path, &specifier)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn symbols_lookup_external(
    root: String,
    language_id: String,
    module: String,
    symbol: Option<String>,
    from_path: Option<String>,
) -> R<Option<symbols::ExternalSymbolDoc>> {
    tauri::async_runtime::spawn_blocking(move || {
        symbols::lookup_external(
            &root,
            &language_id,
            &module,
            symbol.as_deref(),
            from_path.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn workspace_search_text(
    root: String,
    query: String,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex: Option<bool>,
    include_glob: Option<String>,
    exclude_glob: Option<String>,
    limit: Option<usize>,
) -> R<symbols::WorkspaceSearchResponse> {
    let opts = symbols::WorkspaceSearchOpts {
        case_sensitive: case_sensitive.unwrap_or(false),
        whole_word: whole_word.unwrap_or(false),
        regex: regex.unwrap_or(false),
        include_glob,
        exclude_glob,
        limit: limit.unwrap_or(1000),
    };
    tauri::async_runtime::spawn_blocking(move || symbols::search_text(&root, &query, opts))
        .await
        .map_err(|e| e.to_string())?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn workspace_replace_in_files(
    root: String,
    query: String,
    replacement: String,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex: Option<bool>,
    include_glob: Option<String>,
    exclude_glob: Option<String>,
    paths: Option<Vec<String>>,
) -> R<symbols::WorkspaceReplaceResult> {
    let opts = symbols::WorkspaceSearchOpts {
        case_sensitive: case_sensitive.unwrap_or(false),
        whole_word: whole_word.unwrap_or(false),
        regex: regex.unwrap_or(false),
        include_glob,
        exclude_glob,
        limit: usize::MAX,
    };
    tauri::async_runtime::spawn_blocking(move || {
        symbols::replace_in_files(&root, &query, &replacement, opts, paths)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- Fonts & Optional Packs Commands ----------

#[tauri::command]
async fn fonts_list(st: State<'_, App>) -> R<Vec<fonts::SystemFont>> {
    let dirs = st.dirs.clone();
    tauri::async_runtime::spawn_blocking(move || fonts::list(&dirs))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn packs_list(st: State<'_, App>) -> R<Vec<packs::PackStatus>> {
    let pm = st.packs.clone();
    let dirs = st.dirs.clone();
    let overrides = lsp_bin_overrides(&st.settings.get());
    tauri::async_runtime::spawn_blocking(move || pm.list_with_overrides(&dirs, &overrides))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn packs_read_grammars(st: State<'_, App>) -> R<Vec<packs::DeclarativeGrammar>> {
    let pm = st.packs.clone();
    let dirs = st.dirs.clone();
    tauri::async_runtime::spawn_blocking(move || pm.read_installed_grammars(&dirs))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn packs_install(
    app: AppHandle,
    st: State<'_, App>,
    id: String,
    on_progress: Channel<packs::PackProgressEvent>,
) -> R<packs::PackStatus> {
    let pm = st.packs.clone();
    let dirs = st.dirs.clone();
    let s = st.settings.get();
    let mirror = s["packs"]["mirror"].as_str().unwrap_or("auto").to_string();
    let custom_mirror = s["packs"]["customMirrorUrl"].as_str().unwrap_or("").to_string();
    let status = pm
        .install(&dirs, &id, &mirror, &custom_mirror, move |ev| {
            let _ = on_progress.send(ev);
        })
        .await?;
    fonts::invalidate_cache();
    let d2 = dirs.clone();
    let s2 = s.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || integrate::apply(&d2, &s2)).await;
    emit_settings_changed(&app).await;
    emit_integration_status(&app);
    let _ = app.emit("packs:changed", ());
    Ok(status)
}

#[tauri::command]
async fn packs_repair(
    app: AppHandle,
    st: State<'_, App>,
    id: String,
    on_progress: Channel<packs::PackProgressEvent>,
) -> R<packs::PackStatus> {
    let pm = st.packs.clone();
    let dirs = st.dirs.clone();
    let s = st.settings.get();
    let mirror = s["packs"]["mirror"].as_str().unwrap_or("auto").to_string();
    let custom_mirror = s["packs"]["customMirrorUrl"].as_str().unwrap_or("").to_string();
    let status = pm
        .repair(&dirs, &id, &mirror, &custom_mirror, move |ev| {
            let _ = on_progress.send(ev);
        })
        .await?;
    fonts::invalidate_cache();
    let d2 = dirs.clone();
    let s2 = s.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || integrate::apply(&d2, &s2)).await;
    emit_settings_changed(&app).await;
    emit_integration_status(&app);
    let _ = app.emit("packs:changed", ());
    Ok(status)
}

#[tauri::command]
async fn packs_uninstall(app: AppHandle, st: State<'_, App>, id: String) -> R<packs::PackStatus> {
    st.lsp.shutdown_for_pack(&id, &st.packs).await;
    let pm = st.packs.clone();
    let dirs = st.dirs.clone();
    let status = pm.uninstall(&dirs, &id).await?;
    fonts::invalidate_cache();
    let s = st.settings.get();
    let d2 = dirs.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || integrate::apply(&d2, &s)).await;
    emit_settings_changed(&app).await;
    emit_integration_status(&app);
    let _ = app.emit("packs:changed", ());
    Ok(status)
}

#[tauri::command]
fn packs_cancel(st: State<'_, App>, id: String) {
    st.packs.cancel(&id);
}

#[tauri::command]
async fn packs_add_custom(app: AppHandle, st: State<'_, App>, source: String) -> R<packs::PackStatus> {
    let status = st.packs.add_custom(&st.dirs, &source).await?;
    emit_integration_status(&app);
    let _ = app.emit("packs:changed", ());
    Ok(status)
}

#[tauri::command]
async fn packs_remove_custom(app: AppHandle, st: State<'_, App>, id: String) -> R<()> {
    st.lsp.shutdown_for_pack(&id, &st.packs).await;
    let pm = st.packs.clone();
    let dirs = st.dirs.clone();
    tauri::async_runtime::spawn_blocking(move || pm.remove_custom(&dirs, &id))
        .await
        .map_err(|e| e.to_string())??;
    fonts::invalidate_cache();
    let d2 = st.dirs.clone();
    let s = st.settings.get();
    let _ = tauri::async_runtime::spawn_blocking(move || integrate::apply(&d2, &s)).await;
    emit_settings_changed(&app).await;
    emit_integration_status(&app);
    let _ = app.emit("packs:changed", ());
    Ok(())
}

#[tauri::command]
async fn packs_probe_mirrors(st: State<'_, App>) -> R<Vec<packs::MirrorProbeResult>> {
    Ok(st.packs.probe_mirrors().await)
}

// ---------- External IDE & Agent Integration Commands ----------

#[tauri::command]
async fn editors_detect() -> Vec<editors::DetectedIde> {
    tauri::async_runtime::spawn_blocking(editors::detect_ides_cached)
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn editors_open_in(
    st: State<'_, App>,
    ide_id: String,
    workspace: String,
    file: String,
    line: Option<u32>,
    col: Option<u32>,
) -> R<()> {
    let custom_cmd = st.settings.get()["integrations"]["customIdeCommand"]
        .as_str()
        .unwrap_or("")
        .to_string();
    tauri::async_runtime::spawn_blocking(move || {
        editors::open_in_ide(&ide_id, &custom_cmd, &workspace, &file, line, col)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn integrations_status(st: State<'_, App>) -> R<ctl_ipc::IntegrationStatus> {
    let dirs = st.dirs.clone();
    let snap = server_snapshot(&st);
    tauri::async_runtime::spawn_blocking(move || build_integration_status_blocking(&dirs, snap))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn integrations_snippets(st: State<'_, App>) -> R<Vec<ctl_ipc::McpSnippet>> {
    let (port, token) = {
        let srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
        (
            srv.mcp.as_ref().map(|m| m.port()).unwrap_or(0),
            srv.mcp
                .as_ref()
                .map(|m| m.token().to_string())
                .unwrap_or_default(),
        )
    };
    let cli_path = std::env::current_exe()
        .ok()
        .and_then(|e| {
            let name = if cfg!(windows) { "byndery-cli.exe" } else { "byndery-cli" };
            let sib = e.parent()?.join(name);
            if sib.exists() {
                Some(sib.to_string_lossy().into_owned())
            } else {
                None
            }
        })
        .unwrap_or_else(|| "byndery-cli".into());
    Ok(mcp_server::config_snippets(port, &token, &cli_path))
}

#[tauri::command]
async fn integrations_update_workspace(
    window: WebviewWindow,
    st: State<'_, App>,
    root: String,
) -> R<()> {
    let norm = normalize(&root);
    st.window_workspaces
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(window.label().to_string(), norm.clone());
    sync_hub_workspaces(&st, Some(&norm));
    Ok(())
}

#[tauri::command]
fn integrations_report_selection(st: State<'_, App>, selection: Option<SelectionSnapshot>) {
    st.hub.update_selection(selection.clone());
    if let Some(ref sel) = selection {
        let srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref c) = srv.claude {
            c.broadcast_selection(sel);
        }
    }
}

#[tauri::command]
fn integrations_report_editors(st: State<'_, App>, tabs: Vec<OpenEditorInfo>) {
    st.hub.update_open_editors(tabs);
}

#[tauri::command]
fn integrations_send_at_mention(
    st: State<'_, App>,
    file_path: String,
    line_start: Option<u32>,
    line_end: Option<u32>,
) -> bool {
    let srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
    srv.claude
        .as_ref()
        .map(|c| c.send_at_mention(&file_path, line_start, line_end))
        .unwrap_or(false)
}

#[tauri::command]
fn integrations_resolve_diff(
    st: State<'_, App>,
    tab_name: String,
    decision: String,
    final_contents: Option<String>,
) {
    remove_window_diff(&st, &tab_name);
    st.hub.resolve_diff(&tab_name, &decision, final_contents);
}

#[tauri::command]
fn integrations_complete_wait(st: State<'_, App>, wait_id: String) {
    remove_window_wait(&st, &wait_id);
    st.hub.complete_wait(&wait_id);
}

// ---------- History Commands ----------

#[tauri::command]
async fn history_record(st: State<'_, App>, mut record: history::Record) -> R<()> {
    let s = st.settings.get();
    if s["history"]["enabled"] == json!(false) {
        return Ok(());
    }
    if s["history"]["captureOutput"] == json!(false) {
        record.output.clear();
        record.truncated = false;
    }
    let max_output_mb = s["history"]["maxOutputMb"].as_u64();
    let h = st.history.clone();
    tauri::async_runtime::spawn_blocking(move || h.record_with_budget(record, max_output_mb))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_get(st: State<'_, App>, id: i64) -> R<Option<history::HistoryEntry>> {
    let h = st.history.clone();
    tauri::async_runtime::spawn_blocking(move || h.get(id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_search(st: State<'_, App>, query: history::Query) -> R<Vec<history::HistoryEntry>> {
    let h = st.history.clone();
    tauri::async_runtime::spawn_blocking(move || h.search(query))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_output(st: State<'_, App>, id: i64) -> R<Option<history::HistoryOutput>> {
    let h = st.history.clone();
    tauri::async_runtime::spawn_blocking(move || h.output(id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_remove(st: State<'_, App>, id: i64) -> R<()> {
    let h = st.history.clone();
    tauri::async_runtime::spawn_blocking(move || h.remove(id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn history_clear(st: State<'_, App>) -> R<()> {
    let h = st.history.clone();
    tauri::async_runtime::spawn_blocking(move || h.clear())
        .await
        .map_err(|e| e.to_string())?
}

// ---------- Settings Commands ----------

fn compute_settings_state(dirs: &Dirs, store: &settings::Store) -> Value {
    let s = store.get();
    let user = store.user();
    json!({
        "effective": s,
        "user": user,
        "profiles": shell::resolve_profiles_with_user(dirs, &s, &user),
        "file": paths::normalize_path(&store.file()),
        "error": store.error()
    })
}

async fn emit_settings_changed(app: &AppHandle) -> Value {
    let st: State<App> = app.state();
    let dirs = st.dirs.clone();
    let store = st.settings.clone();
    let snapshot = tauri::async_runtime::spawn_blocking(move || compute_settings_state(&dirs, &store))
        .await
        .unwrap_or(Value::Null);
    let effective = st.settings.get();
    apply_theme(app, &effective);
    let dark = is_dark_theme(&effective);
    let material = effective["window"]["material"].as_str().unwrap_or("solid");
    let opacity = effective["window"]["opacity"].as_f64().unwrap_or(1.0);
    for w in app.webview_windows().values() {
        apply_window_effects(w, material, dark, opacity);
    }
    sync_integration_servers(app);
    let _ = app.emit("settings:changed", &snapshot);
    snapshot
}

fn affects_os_integration(path: &[String]) -> bool {
    match path {
        [] => true,
        [first] => first == "integrations" || first == "integration",
        [first, second, ..] => {
            (first == "integrations" || first == "integration")
                && matches!(
                    second.as_str(),
                    "explorerMenu" | "explorerFileMenu" | "gitBashForApps" | "toolsOnPath"
                )
        }
    }
}

#[tauri::command]
async fn settings_get(st: State<'_, App>) -> R<Value> {
    let dirs = st.dirs.clone();
    let store = st.settings.clone();
    tauri::async_runtime::spawn_blocking(move || compute_settings_state(&dirs, &store))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn settings_set(app: AppHandle, st: State<'_, App>, path: Vec<String>, value: Value) -> R<Value> {
    let is_os_integration = affects_os_integration(&path);
    let store = st.settings.clone();
    tauri::async_runtime::spawn_blocking(move || store.set(&path, value))
        .await
        .map_err(|e| e.to_string())?;
    if is_os_integration {
        let dirs = st.dirs.clone();
        let eff = st.settings.get();
        let _ = tauri::async_runtime::spawn_blocking(move || integrate::apply(&dirs, &eff)).await;
    }
    let snapshot = emit_settings_changed(&app).await;
    if is_os_integration {
        emit_integration_status(&app);
    }
    Ok(snapshot)
}

#[tauri::command]
async fn settings_reset(app: AppHandle, st: State<'_, App>, path: Vec<String>) -> R<Value> {
    let is_os_integration = affects_os_integration(&path);
    let store = st.settings.clone();
    tauri::async_runtime::spawn_blocking(move || store.reset(&path))
        .await
        .map_err(|e| e.to_string())?;
    if is_os_integration {
        let dirs = st.dirs.clone();
        let eff = st.settings.get();
        let _ = tauri::async_runtime::spawn_blocking(move || integrate::apply(&dirs, &eff)).await;
    }
    let snapshot = emit_settings_changed(&app).await;
    if is_os_integration {
        emit_integration_status(&app);
    }
    Ok(snapshot)
}

#[tauri::command]
async fn settings_import_wt() -> R<Option<Value>> {
    tauri::async_runtime::spawn_blocking(settings::import_windows_terminal)
        .await
        .map_err(|e| e.to_string())?
}

// ---------- Updates & Default Terminal & Menus ----------

#[tauri::command]
fn updates_get(st: State<'_, App>) -> Value {
    st.updater.get()
}

#[tauri::command]
async fn updates_check(app: AppHandle) -> Value {
    app.state::<App>().updater.check(&app).await
}

#[tauri::command]
fn updates_set_enabled(app: AppHandle, st: State<'_, App>, enabled: bool) -> Value {
    let v = st.updater.set_enabled(&app, enabled);
    if enabled {
        let a = app.clone();
        tauri::async_runtime::spawn(async move {
            a.state::<App>().updater.check(&a).await;
        });
    }
    v
}

#[tauri::command]
async fn updates_install(app: AppHandle) -> Value {
    app.state::<App>().updater.install_now(&app).await
}

#[tauri::command]
async fn defterm_get(app: AppHandle) -> Value {
    let dirs = app.state::<App>().dirs.clone();
    tauri::async_runtime::spawn_blocking(move || handoff::state(&dirs))
        .await
        .unwrap_or(Value::Null)
}

#[tauri::command]
async fn defterm_set(app: AppHandle, enabled: bool) -> Value {
    let dirs = app.state::<App>().dirs.clone();
    tauri::async_runtime::spawn_blocking(move || handoff::set(&dirs, enabled))
        .await
        .unwrap_or(Value::Null)
}

#[derive(Deserialize)]
struct MenuItemSpec {
    id: Option<String>,
    label: Option<String>,
    accel: Option<String>,
    enabled: Option<bool>,
    separator: Option<bool>,
}

#[tauri::command]
async fn menu_popup(app: AppHandle, window: WebviewWindow, items: Vec<MenuItemSpec>) -> R<Option<String>> {
    let st: State<App> = app.state();
    let seq = {
        let mut n = st.menu_seq.lock().unwrap_or_else(|e| e.into_inner());
        *n += 1;
        *n
    };
    let menu = Menu::new(&app).map_err(|e| e.to_string())?;
    for it in items {
        if it.separator == Some(true) {
            menu.append(&PredefinedMenuItem::separator(&app).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
            continue;
        }
        let id = format!("ctx:{seq}:{}", it.id.unwrap_or_default());
        let mut b = MenuItemBuilder::with_id(id, it.label.unwrap_or_default()).enabled(it.enabled != Some(false));
        if let Some(a) = it.accel.filter(|a| !a.is_empty()) {
            b = b.accelerator(a);
        }
        menu.append(&b.build(&app).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    if let Some((_, old)) = st.menu.lock().unwrap_or_else(|e| e.into_inner()).replace((seq, tx)) {
        let _ = old.send(None);
    }
    window.popup_menu(&menu).map_err(|e| e.to_string())?;
    let wait = if cfg!(target_os = "linux") { 600 } else { 120 };
    Ok(tokio::time::timeout(std::time::Duration::from_secs(wait), rx)
        .await
        .ok()
        .and_then(|r| r.ok())
        .flatten())
}

fn on_menu_event(app: &AppHandle, id: &str) {
    let Some(rest) = id.strip_prefix("ctx:") else { return };
    let mut parts = rest.splitn(2, ':');
    let seq: u64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let item = parts.next().unwrap_or("").to_string();
    let st: State<App> = app.state();
    let mut g = st.menu.lock().unwrap_or_else(|e| e.into_inner());
    if g.as_ref().map(|(s, _)| *s == seq).unwrap_or(false) {
        if let Some((_, tx)) = g.take() {
            let _ = tx.send(if item.is_empty() { None } else { Some(item) });
        }
    }
}

fn watch_settings(app: &AppHandle) {
    let st: State<App> = app.state();
    let dir = st.dirs.data.clone();
    let a = app.clone();
    std::thread::spawn(move || {
        use notify::Watcher;
        let (tx, rx) = std::sync::mpsc::channel();
        let Ok(mut w) = notify::recommended_watcher(tx) else { return };
        if w.watch(&dir, notify::RecursiveMode::NonRecursive).is_err() {
            return;
        }
        while let Ok(ev) = rx.recv() {
            let Ok(ev) = ev else { continue };
            if !ev
                .paths
                .iter()
                .any(|p| p.file_name().map(|n| n == "settings.json").unwrap_or(false))
            {
                continue;
            }
            std::thread::sleep(std::time::Duration::from_millis(120));
            while rx.try_recv().is_ok() {}
            if a.state::<App>().settings.read() {
                let a2 = a.clone();
                tauri::async_runtime::spawn(async move {
                    emit_settings_changed(&a2).await;
                });
            }
        }
    });
}

/// Cleans Windows Explorer drive-root quote escaping (`C:"`, `C:\"`, `C:\.`) before
/// checking `is_dir()` or opening paths.
fn clean_cli_path_arg(arg: &str) -> String {
    let trimmed = arg.trim_end_matches('"');
    let b = trimmed.as_bytes();
    if b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return format!("{trimmed}/");
    }
    if b.len() == 4
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && (b[2] == b'\\' || b[2] == b'/')
        && b[3] == b'.'
    {
        return format!("{}/", &trimmed[..2]);
    }
    trimmed.to_string()
}

fn resolve_cli_path(raw: &str, base_cwd: &std::path::Path) -> String {
    let cleaned = clean_cli_path_arg(raw);
    if cleaned.is_empty() {
        return String::new();
    }
    let p = std::path::Path::new(&cleaned);
    if p.is_absolute()
        || paths::is_windows_path(&cleaned)
        || cleaned.starts_with(r"\\")
        || cleaned.starts_with("//")
    {
        normalize(&cleaned)
    } else {
        normalize(&base_cwd.join(&cleaned).to_string_lossy())
    }
}

/// Resolves a CLI target into `(normalized_path, line, col)`, checking whether the
/// literal path exists as a file or directory BEFORE peeling `:line[:col]`.
fn resolve_cli_location(raw: &str, base_cwd: &std::path::Path) -> (String, Option<u32>, Option<u32>) {
    let cleaned = clean_cli_path_arg(raw);
    let literal = resolve_cli_path(&cleaned, base_cwd);
    let literal_native = paths::native(&literal);
    if literal_native.is_file() || literal_native.is_dir() {
        return (literal, None, None);
    }
    let (stripped, line, col) = ctl_ipc::parse_file_location(&cleaned);
    (resolve_cli_path(&stripped, base_cwd), line, col)
}

fn existing_dir_parent(file_path: &str) -> Option<String> {
    let native_file = paths::native(file_path);
    native_file
        .parent()
        .filter(|p| !p.as_os_str().is_empty() && p.is_dir())
        .map(paths::normalize_path)
}

fn find_window_by_workspace(app: &AppHandle, st: &App, dir: &str) -> Option<WebviewWindow> {
    let norm = normalize(dir);
    let label = {
        let map = st.window_workspaces.lock().unwrap_or_else(|e| e.into_inner());
        map.iter().find_map(|(l, w)| {
            let same = if cfg!(windows) {
                w.eq_ignore_ascii_case(&norm)
            } else {
                w == &norm
            };
            same.then(|| l.clone())
        })
    }?;
    app.get_webview_window(&label)
}

fn emit_async_diff(hub: Arc<IntegrationHub>, left: String, right: String, title: Option<String>) {
    tauri::async_runtime::spawn(async move {
        let right_read = right.clone();
        let new_contents = tauri::async_runtime::spawn_blocking(move || {
            ctl_ipc::read_regular_file_bounded(&right_read)
        })
        .await
        .unwrap_or_default();
        let tab_name = title.unwrap_or_else(|| {
            let l = std::path::Path::new(&left)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&left);
            let r = std::path::Path::new(&right)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&right);
            format!("{l} <-> {r}")
        });
        hub.emit(UiAction::OpenDiff(ctl_ipc::AgentDiffRequest {
            tab_name,
            old_file_path: left,
            new_file_path: right,
            new_file_contents: new_contents,
            source: "cli".into(),
        }));
    });
}

fn handle_forwarded_args(app: &AppHandle, args: &[String], cwd: &str) {
    let st: State<App> = app.state();
    let base_cwd = std::path::PathBuf::from(cwd);
    let mut profile_id: Option<String> = None;
    let mut layout: Option<String> = None;
    let mut new_win = false;
    let mut diff_pair: Option<(String, String)> = None;
    let mut diff_title: Option<String> = None;
    let mut targets: Vec<String> = Vec::new();
    let mut deep_link: Option<String> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--isolated" => {
                i += 1;
            }
            "--data-dir" if i + 1 < args.len() => {
                i += 2;
            }
            s if s.starts_with("--data-dir=") => {
                i += 1;
            }
            "--profile" | "-p" if i + 1 < args.len() => {
                profile_id = Some(args[i + 1].clone());
                i += 2;
            }
            s if s.starts_with("--profile=") => {
                profile_id = Some(s["--profile=".len()..].to_string());
                i += 1;
            }
            "--layout" if i + 1 < args.len() => {
                if let Some(norm) = ctl_ipc::normalize_layout(&args[i + 1]) {
                    layout = Some(norm.to_string());
                }
                i += 2;
            }
            s if s.starts_with("--layout=") => {
                if let Some(norm) = ctl_ipc::normalize_layout(&s["--layout=".len()..]) {
                    layout = Some(norm.to_string());
                }
                i += 1;
            }
            "--open" if i + 1 < args.len() => {
                targets.push(args[i + 1].clone());
                i += 2;
            }
            s if s.starts_with("--open=") => {
                targets.push(s["--open=".len()..].to_string());
                i += 1;
            }
            "--diff" if i + 2 < args.len() => {
                diff_pair = Some((
                    resolve_cli_path(&args[i + 1], &base_cwd),
                    resolve_cli_path(&args[i + 2], &base_cwd),
                ));
                i += 3;
            }
            "--title" if i + 1 < args.len() => {
                diff_title = Some(args[i + 1].clone());
                i += 2;
            }
            s if s.starts_with("--title=") => {
                diff_title = Some(s["--title=".len()..].to_string());
                i += 1;
            }
            "--url" if i + 1 < args.len() => {
                deep_link = Some(args[i + 1].clone());
                i += 2;
            }
            s if s.starts_with("--url=") => {
                deep_link = Some(s["--url=".len()..].to_string());
                i += 1;
            }
            "--new-window" | "-n" => {
                new_win = true;
                i += 1;
            }
            "--handoff" => {
                i += 1;
            }
            a if a.starts_with("byndery://") => {
                deep_link = Some(a.to_string());
                i += 1;
            }
            a if !a.starts_with('-') => {
                targets.push(a.to_string());
                i += 1;
            }
            _ => i += 1,
        }
    }

    if let Some(url) = deep_link {
        if let Ok(req) = ctl_ipc::parse_deep_link(&url) {
            match req {
                ctl_ipc::CtlRequest::Open {
                    path,
                    line,
                    col,
                    layout: l,
                    profile,
                    new_window,
                    cwd: req_cwd,
                    ..
                } => {
                    let norm_path = resolve_cli_path(&path, &base_cwd);
                    let is_dir = paths::native(&norm_path).is_dir();
                    if is_dir {
                        if !new_window && profile.is_none() {
                            if let Some(w) = find_window_by_workspace(app, &st, &norm_path) {
                                let _ = w.unminimize();
                                let _ = w.show();
                                let _ = w.set_focus();
                                if let Some(layout_val) = l {
                                    let _ = app.emit_to(w.label(), "integration:set-layout", &layout_val);
                                }
                                return;
                            }
                        }
                        st.hub.emit(UiAction::NewWindow {
                            profile_id: profile,
                            cwd: Some(norm_path),
                            layout: l,
                            open_file: None,
                            line: None,
                            col: None,
                            diff_left: None,
                            diff_right: None,
                            wait_id: None,
                        });
                    } else if new_window || profile.is_some() {
                        let win_cwd = req_cwd
                            .map(|c| resolve_cli_path(&c, &base_cwd))
                            .or_else(|| existing_dir_parent(&norm_path));
                        st.hub.emit(UiAction::NewWindow {
                            profile_id: profile,
                            cwd: win_cwd,
                            layout: l,
                            open_file: Some(norm_path),
                            line,
                            col,
                            diff_left: None,
                            diff_right: None,
                            wait_id: None,
                        });
                    } else {
                        if let Some(layout_val) = l {
                            st.hub.emit(UiAction::SetLayout { layout: layout_val });
                        }
                        st.hub.emit(UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
                            file_path: norm_path,
                            line,
                            col,
                            preview: Some(false),
                            view: None,
                            focus: Some(true),
                            wait_id: None,
                        }));
                    }
                }
                ctl_ipc::CtlRequest::Diff {
                    left,
                    right,
                    title,
                    ..
                } => {
                    emit_async_diff(
                        st.hub.clone(),
                        resolve_cli_path(&left, &base_cwd),
                        resolve_cli_path(&right, &base_cwd),
                        title,
                    );
                }
                ctl_ipc::CtlRequest::Focus { workspace } => {
                    st.hub.emit(UiAction::Focus { workspace });
                }
                ctl_ipc::CtlRequest::DeepLink { .. } => {}
            }
        }
        return;
    }

    if let Some((left, right)) = diff_pair {
        if let Some(l) = layout {
            st.hub.emit(UiAction::SetLayout { layout: l });
        }
        emit_async_diff(st.hub.clone(), left, right, diff_title);
        return;
    }

    if !targets.is_empty() {
        let mut folders: Vec<String> = Vec::new();
        let mut files: Vec<(String, Option<u32>, Option<u32>)> = Vec::new();
        for t in targets {
            let (resolved, line, col) = resolve_cli_location(&t, &base_cwd);
            if resolved.is_empty() {
                continue;
            }
            if paths::native(&resolved).is_dir() {
                folders.push(resolved);
            } else {
                files.push((resolved, line, col));
            }
        }

        if let Some(folder) = folders.first().cloned() {
            if !new_win && profile_id.is_none() {
                if let Some(w) = find_window_by_workspace(app, &st, &folder) {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                    if let Some(ref l) = layout {
                        let _ = app.emit_to(w.label(), "integration:set-layout", l);
                    }
                    for (fp, line, col) in files {
                        st.hub.emit(UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
                            file_path: fp,
                            line,
                            col,
                            preview: Some(false),
                            view: None,
                            focus: Some(true),
                            wait_id: None,
                        }));
                    }
                    return;
                }
            }
            let first_file = files.first().cloned();
            st.hub.emit(UiAction::NewWindow {
                profile_id,
                cwd: Some(folder),
                layout,
                open_file: first_file.as_ref().map(|(p, _, _)| p.clone()),
                line: first_file.as_ref().and_then(|(_, l, _)| *l),
                col: first_file.as_ref().and_then(|(_, _, c)| *c),
                diff_left: None,
                diff_right: None,
                wait_id: None,
            });
            for (fp, line, col) in files.into_iter().skip(1) {
                st.hub.emit(UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
                    file_path: fp,
                    line,
                    col,
                    preview: Some(false),
                    view: None,
                    focus: Some(true),
                    wait_id: None,
                }));
            }
            return;
        }

        if !files.is_empty() {
            if new_win || profile_id.is_some() {
                let first = files[0].clone();
                let win_cwd = existing_dir_parent(&first.0).or_else(|| Some(normalize(cwd)));
                st.hub.emit(UiAction::NewWindow {
                    profile_id,
                    cwd: win_cwd,
                    layout,
                    open_file: Some(first.0),
                    line: first.1,
                    col: first.2,
                    diff_left: None,
                    diff_right: None,
                    wait_id: None,
                });
                for (fp, line, col) in files.into_iter().skip(1) {
                    st.hub.emit(UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
                        file_path: fp,
                        line,
                        col,
                        preview: Some(false),
                        view: None,
                        focus: Some(true),
                        wait_id: None,
                    }));
                }
            } else {
                if let Some(l) = layout {
                    st.hub.emit(UiAction::SetLayout { layout: l });
                }
                for (fp, line, col) in files {
                    st.hub.emit(UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
                        file_path: fp,
                        line,
                        col,
                        preview: Some(false),
                        view: None,
                        focus: Some(true),
                        wait_id: None,
                    }));
                }
            }
            return;
        }
    }

    if new_win || profile_id.is_some() {
        st.hub.emit(UiAction::NewWindow {
            profile_id,
            cwd: Some(normalize(cwd)),
            layout,
            open_file: None,
            line: None,
            col: None,
            diff_left: None,
            diff_right: None,
            wait_id: None,
        });
    } else if let Some(l) = layout {
        st.hub.emit(UiAction::SetLayout { layout: l });
        if let Some(w) = focused_or_any_window(app) {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
    } else if let Some(w) = focused_or_any_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    } else {
        let _ = create_window(app, WindowLaunchSpec::default());
    }
}

const MAX_FILE_PROTOCOL_BYTES: u64 = 32 * 1024 * 1024;

fn expand_tilde_path(raw: &str) -> std::path::PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return dirs::home_dir().unwrap_or_else(|| paths::native(trimmed));
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest.replace('/', std::path::MAIN_SEPARATOR_STR));
        }
    }
    paths::native(trimmed)
}

fn collect_file_protocol_scope(st: &App) -> (Vec<std::path::PathBuf>, Vec<std::path::PathBuf>) {
    let mut roots: Vec<std::path::PathBuf> = Vec::new();
    for ws in st.window_workspaces.lock().unwrap_or_else(|e| e.into_inner()).values() {
        roots.push(paths::native(ws));
    }
    if let Some(ref f) = st.initial_folder {
        roots.push(paths::native(f));
    }
    roots.push(st.dirs.packs_dir());
    roots.push(st.dirs.data.clone());
    if let Some(home) = dirs::home_dir() {
        roots.push(home);
    }
    for ed in st.hub.open_editors() {
        if let Some(parent) = paths::native(&ed.path).parent() {
            if !parent.as_os_str().is_empty() {
                roots.push(parent.to_path_buf());
            }
        }
    }

    let mut exact_files: Vec<std::path::PathBuf> = Vec::new();
    for probed in st.probed_files.lock().unwrap_or_else(|e| e.into_inner()).iter() {
        exact_files.push(probed.clone());
    }
    let settings_val = st.settings.get();
    if let Some(img) = settings_val["profileDefaults"]["background"]["image"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        exact_files.push(expand_tilde_path(img));
    }
    if let Some(profiles) = settings_val["profiles"].as_object() {
        for prof in profiles.values() {
            if let Some(img) = prof["background"]["image"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                exact_files.push(expand_tilde_path(img));
            }
        }
    }
    (roots, exact_files)
}

fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let data_dir = dirs::config_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("byndery");
        let _ = std::fs::create_dir_all(&data_dir);
        let log_path = data_dir.join("crash.log");

        // Cap crash.log at 2 MiB so repeated non-fatal background unwinds never fill disk.
        if let Ok(meta) = std::fs::metadata(&log_path) {
            if meta.len() > 2 * 1024 * 1024 {
                let _ = std::fs::write(&log_path, b"");
            }
        }

        let ts_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let thread = std::thread::current();
        let thread_name = thread.name().unwrap_or("unnamed");
        let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "<non-string panic payload>".to_string()
        };
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let bt = std::backtrace::Backtrace::force_capture();
        let entry = format!(
            "\n=== BYNDERY PANIC ts_ms={ts_ms} pid={} thread={thread_name} ===\nlocation: {loc}\npayload: {payload}\nbacktrace:\n{bt}\n",
            std::process::id()
        );
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
        {
            use std::io::Write;
            let _ = f.write_all(entry.as_bytes());
        }
        prev(info);
    }));
}

pub fn run() {
    install_panic_hook();
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Intercept `--elevated-pty <spec-file>` BEFORE Tauri or single-instance init so
    // the elevated broker stays completely headless and exits when its ConPTY ends.
    if let Some(pos) = args.iter().position(|a| a == "--elevated-pty") {
        let spec_path = args.get(pos + 1).map(String::as_str).unwrap_or("");
        let code = elevated_pty::run_broker(spec_path);
        std::process::exit(code);
    }

    if args.iter().any(|a| a == "--unintegrate") {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|p| p.to_path_buf()))
            .unwrap_or_default();
        integrate::remove_all(&Dirs::standalone(&exe_dir));
        std::process::exit(0);
    }

    let base_cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let launched_for_handoff = args.iter().any(|a| a == "--handoff");
    let isolated = args.iter().any(|a| a == "--isolated")
        || std::env::var("BYNDERY_ISOLATED")
            .ok()
            .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let mut data_dir_override: Option<std::path::PathBuf> = None;
    let mut boot_spec = WindowLaunchSpec {
        handoff: Some(launched_for_handoff),
        ..Default::default()
    };
    let mut initial_folder: Option<String> = None;
    let mut extra_cold_actions: Vec<UiAction> = Vec::new();

    let push_cold_file = |file_path: String,
                              line: Option<u32>,
                              col: Option<u32>,
                              boot: &mut WindowLaunchSpec,
                              extra: &mut Vec<UiAction>| {
        if boot.open_file.is_none() {
            boot.open_file = Some(file_path);
            boot.line = line;
            boot.col = col;
        } else {
            extra.push(UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
                file_path,
                line,
                col,
                preview: Some(false),
                view: None,
                focus: Some(true),
                wait_id: None,
            }));
        }
    };

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--isolated" => {
                i += 1;
            }
            "--data-dir" if i + 1 < args.len() => {
                data_dir_override = Some(std::path::PathBuf::from(&args[i + 1]));
                i += 2;
            }
            s if s.starts_with("--data-dir=") => {
                data_dir_override = Some(std::path::PathBuf::from(&s["--data-dir=".len()..]));
                i += 1;
            }
            "--profile" | "-p" if i + 1 < args.len() => {
                boot_spec.profile_id = Some(args[i + 1].clone());
                i += 2;
            }
            s if s.starts_with("--profile=") => {
                boot_spec.profile_id = Some(s["--profile=".len()..].to_string());
                i += 1;
            }
            "--layout" if i + 1 < args.len() => {
                if let Some(norm) = ctl_ipc::normalize_layout(&args[i + 1]) {
                    boot_spec.layout = Some(norm.to_string());
                }
                i += 2;
            }
            s if s.starts_with("--layout=") => {
                if let Some(norm) = ctl_ipc::normalize_layout(&s["--layout=".len()..]) {
                    boot_spec.layout = Some(norm.to_string());
                }
                i += 1;
            }
            "--open" if i + 1 < args.len() => {
                let (resolved, l, c) = resolve_cli_location(&args[i + 1], &base_cwd);
                if !resolved.is_empty() {
                    if paths::native(&resolved).is_dir() && initial_folder.is_none() {
                        initial_folder = Some(resolved.clone());
                        boot_spec.cwd = Some(resolved);
                    } else {
                        push_cold_file(resolved, l, c, &mut boot_spec, &mut extra_cold_actions);
                    }
                }
                i += 2;
            }
            s if s.starts_with("--open=") => {
                let (resolved, l, c) = resolve_cli_location(&s["--open=".len()..], &base_cwd);
                if !resolved.is_empty() {
                    if paths::native(&resolved).is_dir() && initial_folder.is_none() {
                        initial_folder = Some(resolved.clone());
                        boot_spec.cwd = Some(resolved);
                    } else {
                        push_cold_file(resolved, l, c, &mut boot_spec, &mut extra_cold_actions);
                    }
                }
                i += 1;
            }
            "--diff" if i + 2 < args.len() => {
                boot_spec.diff_left = Some(resolve_cli_path(&args[i + 1], &base_cwd));
                boot_spec.diff_right = Some(resolve_cli_path(&args[i + 2], &base_cwd));
                i += 3;
            }
            "--url" if i + 1 < args.len() => {
                if let Ok(req) = ctl_ipc::parse_deep_link(&args[i + 1]) {
                    match req {
                        ctl_ipc::CtlRequest::Open {
                            path,
                            line,
                            col,
                            layout,
                            profile,
                            cwd,
                            ..
                        } => {
                            if let Some(l) = layout {
                                boot_spec.layout = Some(l);
                            }
                            if let Some(p) = profile {
                                boot_spec.profile_id = Some(p);
                            }
                            if let Some(c) = cwd {
                                let norm_c = resolve_cli_path(&c, &base_cwd);
                                if paths::native(&norm_c).is_dir() && initial_folder.is_none() {
                                    initial_folder = Some(norm_c.clone());
                                    boot_spec.cwd = Some(norm_c);
                                }
                            }
                            let norm_p = resolve_cli_path(&path, &base_cwd);
                            if paths::native(&norm_p).is_dir() {
                                initial_folder = Some(norm_p.clone());
                                boot_spec.cwd = Some(norm_p);
                            } else if !norm_p.is_empty() {
                                push_cold_file(norm_p, line, col, &mut boot_spec, &mut extra_cold_actions);
                            }
                        }
                        ctl_ipc::CtlRequest::Diff { left, right, .. } => {
                            boot_spec.diff_left = Some(resolve_cli_path(&left, &base_cwd));
                            boot_spec.diff_right = Some(resolve_cli_path(&right, &base_cwd));
                        }
                        ctl_ipc::CtlRequest::Focus { workspace } => {
                            if let Some(ws) = workspace {
                                let norm_ws = resolve_cli_path(&ws, &base_cwd);
                                if paths::native(&norm_ws).is_dir() {
                                    initial_folder = Some(norm_ws.clone());
                                    boot_spec.cwd = Some(norm_ws);
                                }
                            }
                        }
                        ctl_ipc::CtlRequest::DeepLink { .. } => {}
                    }
                }
                i += 2;
            }
            a if a.starts_with("byndery://") => {
                if let Ok(req) = ctl_ipc::parse_deep_link(a) {
                    match req {
                        ctl_ipc::CtlRequest::Open {
                            path,
                            line,
                            col,
                            layout,
                            profile,
                            cwd,
                            ..
                        } => {
                            if let Some(l) = layout {
                                boot_spec.layout = Some(l);
                            }
                            if let Some(p) = profile {
                                boot_spec.profile_id = Some(p);
                            }
                            if let Some(c) = cwd {
                                let norm_c = resolve_cli_path(&c, &base_cwd);
                                if paths::native(&norm_c).is_dir() && initial_folder.is_none() {
                                    initial_folder = Some(norm_c.clone());
                                    boot_spec.cwd = Some(norm_c);
                                }
                            }
                            let norm_p = resolve_cli_path(&path, &base_cwd);
                            if paths::native(&norm_p).is_dir() {
                                initial_folder = Some(norm_p.clone());
                                boot_spec.cwd = Some(norm_p);
                            } else if !norm_p.is_empty() {
                                push_cold_file(norm_p, line, col, &mut boot_spec, &mut extra_cold_actions);
                            }
                        }
                        ctl_ipc::CtlRequest::Diff { left, right, .. } => {
                            boot_spec.diff_left = Some(resolve_cli_path(&left, &base_cwd));
                            boot_spec.diff_right = Some(resolve_cli_path(&right, &base_cwd));
                        }
                        ctl_ipc::CtlRequest::Focus { workspace } => {
                            if let Some(ws) = workspace {
                                let norm_ws = resolve_cli_path(&ws, &base_cwd);
                                if paths::native(&norm_ws).is_dir() {
                                    initial_folder = Some(norm_ws.clone());
                                    boot_spec.cwd = Some(norm_ws);
                                }
                            }
                        }
                        ctl_ipc::CtlRequest::DeepLink { .. } => {}
                    }
                }
                i += 1;
            }
            a if !a.starts_with('-') => {
                let (resolved, l, c) = resolve_cli_location(a, &base_cwd);
                if !resolved.is_empty() {
                    if paths::native(&resolved).is_dir() && initial_folder.is_none() {
                        initial_folder = Some(resolved.clone());
                        boot_spec.cwd = Some(resolved);
                    } else {
                        // Allow opening both existing and non-existent file paths.
                        push_cold_file(resolved, l, c, &mut boot_spec, &mut extra_cold_actions);
                    }
                }
                i += 1;
            }
            _ => i += 1,
        }
    }

    // If launching with a file and no explicit folder argument, root the workspace at the file's parent dir.
    if initial_folder.is_none() {
        if let Some(ref open_file) = boot_spec.open_file {
            if let Some(parent) = existing_dir_parent(open_file) {
                initial_folder = Some(parent.clone());
                boot_spec.cwd = Some(parent);
            }
        }
    }

    let mut builder = tauri::Builder::default();
    if !isolated {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            handle_forwarded_args(app, &argv, &cwd);
        }));
    }
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .register_asynchronous_uri_scheme_protocol("byndery-file", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let raw = request.uri().path().to_string();
            let is_head = request.method().as_str().eq_ignore_ascii_case("HEAD");
            let range_hdr = request
                .headers()
                .get("range")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            tauri::async_runtime::spawn(async move {
                let (roots, exact_files) = {
                    let st: State<App> = app.state();
                    collect_file_protocol_scope(&st)
                };
                let resolved = tauri::async_runtime::spawn_blocking(move || {
                    resolve_scoped_file_path(&raw, &roots, &exact_files)
                })
                .await
                .unwrap_or(Err(500));

                let resp = match resolved {
                    Err(status) => tauri::http::Response::builder().status(status).body(Vec::new()),
                    Ok((canon, ext)) => {
                        match serve_file_protocol(&canon, &ext, range_hdr.as_deref(), is_head).await
                        {
                            Ok(r) => Ok(r),
                            Err(status) => {
                                tauri::http::Response::builder().status(status).body(Vec::new())
                            }
                        }
                    }
                };
                if let Ok(r) = resp {
                    responder.respond(r);
                }
            });
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let dirs = Dirs::new(&handle, data_dir_override.clone());
            let store = Arc::new(settings::Store::new(dirs.clone()));
            store.read_only();
            let initial_state = load_state(&dirs);
            // Warm shell detection & write derived managed shell files off the main thread.
            shell::warm_cache(dirs.clone());
            {
                let store_bg = store.clone();
                tauri::async_runtime::spawn_blocking(move || store_bg.write_shell_files());
            }
            let sessions = pty::Sessions::new(handle.clone());
            let history = Arc::new(history::History::new(dirs.data.join("history.db")));
            let (hub, ui_rx) = IntegrationHub::with_workspace(initial_folder.clone());
            hub.set_claude_respect_focus(
                store.get()["integrations"]["claudeRespectFocus"]
                    .as_bool()
                    .unwrap_or(false),
            );

            // Connect terminal context provider for MCP `byndery_get_terminal_context`.
            {
                let h_ctx = history.clone();
                let s_ctx = sessions.clone();
                hub.set_terminal_context_provider(Arc::new(move |last_commands, max_chars| {
                    let mut out = String::new();
                    if last_commands > 0 {
                        if let Ok(entries) = h_ctx.search(history::Query {
                            text: String::new(),
                            scope: "all".into(),
                            source: None,
                            cwd: None,
                            session: None,
                            root: None,
                            failed_only: None,
                            limit: Some(last_commands as i64),
                        }) {
                            for e in entries {
                                let cmd = redact::redact(&e.command);
                                out.push_str(&format!(
                                    "$ {} [exit={:?}, cwd={}]\n",
                                    cmd, e.exit, e.cwd
                                ));
                                if let Ok(Some(o)) = h_ctx.output(e.id) {
                                    if !o.text.is_empty() {
                                        let safe = redact::redact(&o.text);
                                        let slice: String = safe.chars().take(600).collect();
                                        out.push_str(&slice);
                                        if !out.ends_with('\n') {
                                            out.push('\n');
                                        }
                                    }
                                }
                            }
                        }
                    }
                    let tail = redact::redact(&s_ctx.tail_output(0, max_chars / 2));
                    if !tail.is_empty() {
                        out.push_str("--- Active Terminal Tail ---\n");
                        out.push_str(&tail);
                    }
                    if out.chars().count() > max_chars {
                        out.chars().take(max_chars).collect()
                    } else {
                        out
                    }
                }));
            }

            let lsp_handle = handle.clone();
            let lsp_mgr = Arc::new(lsp::LspManager::new(
                dirs.clone(),
                Arc::new(move |ev| {
                    let _ = lsp_handle.emit("lsp:diagnostics", ev);
                }),
            ));

            app.manage(App {
                history,
                updater: updater::Updater::new(dirs.data.clone()),
                packs: Arc::new(packs::PackManager::new()),
                lsp: lsp_mgr,
                probed_files: Mutex::new(std::collections::VecDeque::new()),
                dirs: dirs.clone(),
                settings: store.clone(),
                sessions: sessions.clone(),
                watchers: files::Watchers::default(),
                baselines: files::Baselines::default(),
                hub: hub.clone(),
                servers: Mutex::new(Servers {
                    claude: None,
                    mcp: None,
                    ctl: None,
                    office: None,
                }),
                server_sync_lock: Arc::new(tokio::sync::Mutex::new(())),
                office_server_lock: Arc::new(tokio::sync::Mutex::new(())),
                handoff_windows: Mutex::new(HashSet::new()),
                waiting_handoffs: Mutex::new(HashMap::new()),
                main_handoff_claimed: Mutex::new(false),
                ready_windows: Mutex::new(HashSet::new()),
                force_close_windows: Mutex::new(HashSet::new()),
                #[cfg(windows)]
                window_shadow_disabled: Mutex::new(HashSet::new()),
                queued_actions: Mutex::new(extra_cold_actions),
                window_waits: Mutex::new(HashMap::new()),
                window_diffs: Mutex::new(HashMap::new()),
                window_profiles: Mutex::new(HashMap::new()),
                window_workspaces: Mutex::new(HashMap::new()),
                cached_state: Mutex::new(initial_state),
                state_saver: WindowStateSave::default(),
                launched_for_handoff,
                isolated,
                initial_folder: initial_folder.clone(),
                menu: Mutex::new(None),
                menu_seq: Mutex::new(0),
                window_seq: Mutex::new(0),
            });

            if !isolated {
                let h_ctl = handle.clone();
                let hub_ctl = hub.clone();
                #[cfg(unix)]
                let sock_path = Some(ctl_ipc::default_unix_socket_path());
                #[cfg(not(unix))]
                let sock_path = None;
                tauri::async_runtime::spawn(async move {
                    if let Ok(ctl) = ctl_ipc::CtlServer::start(hub_ctl, sock_path).await {
                        let st: State<App> = h_ctl.state();
                        st.servers.lock().unwrap_or_else(|e| e.into_inner()).ctl = Some(ctl);
                        emit_integration_status(&h_ctl);
                    }
                });
            }

            pump_ui_actions(handle.clone(), ui_rx);
            if !isolated {
                sync_integration_servers(&handle);
            }
            watch_settings(&handle);
            create_window(&handle, boot_spec.clone()).map_err(Box::<dyn std::error::Error>::from)?;

            // Start the Windows Default Terminal handoff listener AFTER `"main"` exists
            // so a cold-start `--handoff` console can immediately claim `"main"`.
            #[cfg(windows)]
            if !isolated {
                let h = handle.clone();
                handoff::server::start(sessions, move |id, header| receive_console(&h, id, header));
            } else {
                let _ = sessions;
            }
            #[cfg(not(windows))]
            let _ = sessions;

            let h = handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let st: State<App> = h.state();
                integrate::apply(&st.dirs, &st.settings.get());
                if !cfg!(debug_assertions) {
                    handoff::refresh(&st.dirs);
                }
            });

            let h = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                loop {
                    h.state::<App>().updater.check(&h).await;
                    tokio::time::sleep(std::time::Duration::from_secs(6 * 3600)).await;
                }
            });
            Ok(())
        })
        .on_window_event(on_window_event)
        .on_menu_event(|app, ev| on_menu_event(app, ev.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_force_close,
            win_new,
            win_open_settings,
            win_open_file_in_main,
            win_open_tab_in_main,
            win_ready,
            win_background,
            win_set_theme,
            win_set_effects,
            win_set_always_on_top,
            win_set_progress_bar,
            win_request_attention,
            win_devtools,
            ws_initial,
            ws_save,
            term_create,
            term_write,
            term_silent_cd,
            term_ack,
            term_resize,
            term_kill,
            term_attach,
            term_handoffs,
            fs_list,
            fs_read,
            fs_probe,
            fs_read_hex,
            fs_inspect_archive,
            fs_read_archive_entry,
            fs_read_archive_entry_bytes,
            fs_inspect_sqlite,
            fs_query_sqlite,
            fs_inspect_font,
            fs_write,
            fs_save_asset,
            fs_export_file,
            fs_inspect_binary,
            fs_read_bytes,
            fs_write_bytes,
            office_parse_spreadsheet,
            office_parse_legacy_doc,
            office_parse_legacy_ppt,
            office_pack_entry_url,
            office_register_file_blob,
            office_release_file_blob,
            office_read_clean_bytes,
            office_load_univer,
            office_save_univer,
            office_inspect_fidelity,
            office_preview_file,
            fs_stat,
            fs_watch,
            fs_unwatch,
            fs_watch_file,
            fs_unwatch_file,
            fs_drives,
            fs_find,
            fs_rename,
            fs_copy,
            fs_trash,
            fs_delete_permanent,
            fs_start_drag,
            fs_create,
            fs_capture_baseline,
            fs_get_baseline,
            fs_list_session_changes,
            fs_reset_baselines,
            git_status,
            git_show,
            git_show_ref,
            git_stage_file,
            git_unstage_file,
            git_stage_files,
            git_unstage_files,
            git_stage_all,
            git_unstage_all,
            git_revert_file,
            git_discard_all,
            git_apply_patch,
            git_commit,
            git_last_commit_message,
            git_undo_last_commit,
            git_branches,
            git_checkout,
            git_create_branch,
            git_delete_branch,
            git_merge_branch,
            git_fetch,
            git_pull,
            git_push,
            git_init,
            git_log,
            git_commit_files,
            git_stashes,
            git_stash_push,
            git_stash_pop,
            git_stash_apply,
            git_stash_drop,
            git_operation_action,
            git_resolve_conflict,
            git_gutter_diff,
            git_blame,
            lsp_statuses,
            lsp_open_document,
            lsp_change_document,
            lsp_save_document,
            lsp_close_document,
            lsp_hover,
            lsp_completion,
            lsp_definition,
            lsp_references,
            lsp_signature_help,
            lsp_rename,
            lsp_document_symbols,
            symbols_lookup_definitions,
            symbols_find_references,
            symbols_resolve_import,
            symbols_lookup_external,
            workspace_search_text,
            workspace_replace_in_files,
            fonts_list,
            packs_list,
            packs_read_grammars,
            packs_install,
            packs_repair,
            packs_uninstall,
            packs_cancel,
            packs_add_custom,
            packs_remove_custom,
            packs_probe_mirrors,
            editors_detect,
            editors_open_in,
            integrations_status,
            integrations_snippets,
            integrations_update_workspace,
            integrations_report_selection,
            integrations_report_editors,
            integrations_send_at_mention,
            integrations_resolve_diff,
            integrations_complete_wait,
            history_record,
            history_get,
            history_search,
            history_output,
            history_remove,
            history_clear,
            settings_get,
            settings_set,
            settings_reset,
            settings_import_wt,
            updates_get,
            updates_check,
            updates_set_enabled,
            updates_install,
            defterm_get,
            defterm_set,
            menu_popup
        ])
        .build(tauri::generate_context!())
        .expect("Byndery could not start")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let st: State<App> = app.state();
                st.hub.cancel_all_pending();
                {
                    let mut srv = st.servers.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(mut c) = srv.claude.take() {
                        c.shutdown();
                    }
                    if let Some(mut m) = srv.mcp.take() {
                        m.shutdown();
                    }
                    if let Some(mut ctl) = srv.ctl.take() {
                        ctl.shutdown();
                    }
                    if let Some(mut off) = srv.office.take() {
                        off.shutdown();
                    }
                }
                let lsp_mgr = st.lsp.clone();
                tauri::async_runtime::block_on(async move {
                    lsp_mgr.shutdown_all().await;
                });
                st.sessions.kill_all();
                st.updater.install_on_quit();
            }
        });
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && b[i + 1].is_ascii_hexdigit()
            && b[i + 2].is_ascii_hexdigit()
        {
            if let Ok(hex) = std::str::from_utf8(&b[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_allowed_asset_ext(ext: &str) -> bool {
    matches!(
        ext,
        "png" | "jpg" | "jpeg" | "gif" | "svg" | "webp" | "bmp" | "ico" | "avif"
            | "mp3" | "wav" | "ogg" | "flac" | "m4a" | "aac" | "opus" | "weba"
            | "mp4" | "webm" | "mov" | "mkv" | "m4v" | "ogv"
            | "pdf"
            | "ttf" | "otf" | "ttc" | "otc" | "woff" | "woff2"
    )
}

fn path_ext_lower(p: &std::path::Path) -> String {
    p.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Returns true iff `p` is a valid WSL UNC path (`//wsl.localhost/<distro>/...` or `//wsl$/<distro>/...`).
fn is_wsl_unc_path_str(p: &str) -> bool {
    let norm = p.replace('\\', "/");
    let canonical = if norm
        .as_bytes()
        .get(..8)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"//?/UNC/"))
    {
        format!("//{}", &norm[8..])
    } else if let Some(rest) = norm.strip_prefix('/') {
        if rest.starts_with("//") {
            rest.to_string()
        } else {
            norm
        }
    } else {
        norm
    };
    let lower = canonical.to_ascii_lowercase();
    for prefix in ["//wsl.localhost/", "//wsl$/"] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if let Some(slash) = rest.find('/') {
                if slash > 0 {
                    return true;
                }
            }
        }
    }
    false
}

fn is_verbatim_drive_path(p: &str) -> bool {
    let Some(rest) = p.strip_prefix(r"\\?\") else {
        return false;
    };
    let b = rest.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

fn is_unc_path_str(p: &str) -> bool {
    p.starts_with("//")
        || p.starts_with("\\\\")
        || p.starts_with("/\\\\")
        || p.starts_with("/\\")
        || p.starts_with("\\/")
        || p.starts_with(r"\\?\UNC\")
        || p.starts_with(r"\\?\unc\")
}

fn is_wsl_root_match(candidate_wsl: &str, allowed_roots: &[std::path::PathBuf], allowed_exact: &[std::path::PathBuf]) -> bool {
    let norm_cand = normalize(candidate_wsl).to_ascii_lowercase();
    let in_roots = allowed_roots.iter().any(|r| {
        let nr = paths::normalize_path(r).to_ascii_lowercase();
        is_wsl_unc_path_str(&nr)
            && (norm_cand == nr || norm_cand.starts_with(&format!("{nr}/")))
    });
    if in_roots {
        return true;
    }
    allowed_exact.iter().any(|e| {
        let ne = paths::normalize_path(e).to_ascii_lowercase();
        is_wsl_unc_path_str(&ne) && norm_cand == ne
    })
}

fn has_forbidden_components(p: &std::path::Path, allow_wsl_unc: bool) -> bool {
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => return true,
            #[cfg(windows)]
            std::path::Component::Prefix(pre) => {
                use std::path::Prefix;
                match pre.kind() {
                    Prefix::UNC(server, _) | Prefix::VerbatimUNC(server, _) => {
                        let s = server.to_string_lossy();
                        let is_wsl = s.eq_ignore_ascii_case("wsl.localhost")
                            || s.eq_ignore_ascii_case("wsl$");
                        if !(allow_wsl_unc && is_wsl) {
                            return true;
                        }
                    }
                    Prefix::DeviceNS(..) => return true,
                    _ => {}
                }
            }
            _ => {}
        }
    }
    #[cfg(not(windows))]
    let _ = allow_wsl_unc;
    false
}

/// Validates and canonicalizes a `byndery-file://` URI path, rejecting NUL bytes,
/// `..` traversal, arbitrary Windows UNC paths (while allowing explicit WSL UNC
/// workspace roots `//wsl.localhost/...` / `//wsl$/...` when inside `allowed_roots`),
/// disallowed extensions (on both raw and canonical paths), and files outside
/// `allowed_roots` / `allowed_exact_files`.
fn resolve_scoped_file_path(
    raw_uri_path: &str,
    allowed_roots: &[std::path::PathBuf],
    allowed_exact_files: &[std::path::PathBuf],
) -> Result<(std::path::PathBuf, String), u16> {
    let mut p = percent_decode(raw_uri_path);
    if p.is_empty() || p.contains('\0') {
        return Err(403);
    }
    let wsl_unc = is_wsl_unc_path_str(&p);
    if is_unc_path_str(&p) && !wsl_unc {
        return Err(403);
    }
    let pb = p.as_bytes();
    if pb.len() >= 3 && pb[0] == b'/' && pb[1].is_ascii_alphabetic() && pb[2] == b':' {
        p.remove(0);
    }
    if wsl_unc {
        // Normalize `///wsl.localhost/...` or `/\\wsl.localhost\...` to `//wsl.localhost/...`.
        let norm_wsl = normalize(p.trim_start_matches('/'));
        p = if norm_wsl.starts_with("//") {
            norm_wsl
        } else {
            format!("//{norm_wsl}")
        };
        // Reject WSL UNC paths BEFORE touching the filesystem unless explicitly in an allowed WSL root.
        if !is_wsl_root_match(&p, allowed_roots, allowed_exact_files) {
            return Err(403);
        }
    }
    if (!wsl_unc && is_unc_path_str(&p)) || p.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(403);
    }
    let raw_ext = p
        .rsplit(['/', '\\'])
        .next()
        .and_then(|name| name.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()))
        .unwrap_or_default();
    if !is_allowed_asset_ext(&raw_ext) {
        return Err(403);
    }

    let native_path = paths::native(&p);
    if has_forbidden_components(&native_path, wsl_unc) {
        return Err(403);
    }

    let canon = std::fs::canonicalize(&native_path).map_err(|_| 404u16)?;
    let canon_str = canon.to_string_lossy();
    let canon_is_wsl = is_wsl_unc_path_str(&canon_str);
    let canon_is_local_verbatim = is_verbatim_drive_path(&canon_str);
    if has_forbidden_components(&canon, wsl_unc)
        || (is_unc_path_str(&canon_str) && !canon_is_local_verbatim && !(wsl_unc && canon_is_wsl))
    {
        return Err(403);
    }
    if !canon.is_file() {
        return Err(404);
    }

    // Re-check extension on canonical target so a `.png` symlink cannot serve non-asset files.
    let canon_ext = path_ext_lower(&canon);
    if !is_allowed_asset_ext(&canon_ext) {
        return Err(403);
    }

    let in_root = allowed_roots.iter().any(|root| {
        std::fs::canonicalize(root)
            .map(|cr| canon.starts_with(&cr))
            .unwrap_or(false)
    });
    let in_exact = !in_root
        && allowed_exact_files.iter().any(|exact| {
            std::fs::canonicalize(exact)
                .map(|ce| canon == ce)
                .unwrap_or(false)
        });
    if !in_root && !in_exact {
        return Err(403);
    }
    Ok((canon, canon_ext))
}

const MAX_RANGE_CHUNK_BYTES: u64 = 8 * 1024 * 1024;

/// Parses a single HTTP `Range: bytes=start-end` header against `total_len`.
/// Returns `Ok((start, end_inclusive))` or `Err(())` when invalid/unsatisfiable.
fn parse_byte_range(header: &str, total_len: u64) -> Result<(u64, u64), ()> {
    if total_len == 0 {
        return Err(());
    }
    let spec = header.trim().strip_prefix("bytes=").ok_or(())?.trim();
    // Only handle a single range (first comma-separated part if multipart requested).
    let first = spec.split(',').next().ok_or(())?.trim();
    let (start_s, end_s) = first.split_once('-').ok_or(())?;
    if start_s.is_empty() {
        // Suffix range: bytes=-N (clamped to MAX_RANGE_CHUNK_BYTES to avoid OOM on multi-GB files)
        let suffix: u64 = end_s.trim().parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let clamped = suffix.min(total_len).min(MAX_RANGE_CHUNK_BYTES);
        let start = total_len.saturating_sub(clamped);
        return Ok((start, total_len - 1));
    }
    let start: u64 = start_s.trim().parse().map_err(|_| ())?;
    if start >= total_len {
        return Err(());
    }
    let end = if end_s.trim().is_empty() {
        (start.saturating_add(MAX_RANGE_CHUNK_BYTES - 1)).min(total_len - 1)
    } else {
        let req_end: u64 = end_s.trim().parse().map_err(|_| ())?;
        if req_end < start {
            return Err(());
        }
        req_end
            .min(total_len - 1)
            .min(start.saturating_add(MAX_RANGE_CHUNK_BYTES - 1))
    };
    Ok((start, end))
}

async fn serve_file_protocol(
    path: &std::path::Path,
    ext: &str,
    range_header: Option<&str>,
    is_head: bool,
) -> Result<tauri::http::Response<Vec<u8>>, u16> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let meta = tokio::fs::metadata(path).await.map_err(|_| 404u16)?;
    if !meta.is_file() {
        return Err(404);
    }
    let total_len = meta.len();

    let mut builder = tauri::http::Response::builder()
        .header("Content-Type", mime_for_ext(ext))
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-cache")
        .header("X-Content-Type-Options", "nosniff")
        .header("Access-Control-Allow-Origin", "*");
    if ext == "svg" {
        builder = builder.header("Content-Security-Policy", "default-src 'none'; sandbox");
    }

    if let Some(range_raw) = range_header {
        let Ok((start, end)) = parse_byte_range(range_raw, total_len) else {
            return tauri::http::Response::builder()
                .status(416)
                .header("Content-Range", format!("bytes */{total_len}"))
                .body(Vec::new())
                .map_err(|_| 500u16);
        };
        let chunk_len = end - start + 1;
        builder = builder
            .status(206)
            .header("Content-Range", format!("bytes {start}-{end}/{total_len}"))
            .header("Content-Length", chunk_len.to_string());
        if is_head {
            return builder.body(Vec::new()).map_err(|_| 500u16);
        }
        let mut file = tokio::fs::File::open(path).await.map_err(|_| 404u16)?;
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|_| 500u16)?;
        let mut bytes = Vec::with_capacity((chunk_len as usize).min(256 * 1024));
        file.take(chunk_len)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| 404u16)?;
        return builder.body(bytes).map_err(|_| 500u16);
    }

    builder = builder.header("Content-Length", total_len.to_string());
    if is_head {
        return builder.body(Vec::new()).map_err(|_| 500u16);
    }
    if total_len > MAX_FILE_PROTOCOL_BYTES {
        return Err(413);
    }
    let file = tokio::fs::File::open(path).await.map_err(|_| 404u16)?;
    let mut bytes = Vec::with_capacity((total_len as usize).min(256 * 1024));
    file.take(MAX_FILE_PROTOCOL_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| 404u16)?;
    if bytes.len() as u64 > MAX_FILE_PROTOCOL_BYTES {
        return Err(413);
    }
    builder.body(bytes).map_err(|_| 500u16)
}

fn mime_for_ext(ext: &str) -> &'static str {
    match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "weba" => "audio/webm",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "ogv" => "video/ogg",
        "pdf" => "application/pdf",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "ttc" | "otc" => "font/collection",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn percent_decode_handles_multibyte_and_malformed_sequences_without_panicking() {
        assert_eq!(percent_decode("/tmp/hello%20world.png"), "/tmp/hello world.png");
        assert_eq!(percent_decode("/tmp/%E4%B8%AD%E6%96%87.png"), "/tmp/中文.png");
        // Multi-byte UTF-8 immediately after `%` previously panicked on str slicing.
        assert_eq!(percent_decode("/tmp/%中.png"), "/tmp/%中.png");
        assert_eq!(percent_decode("/tmp/%é.png"), "/tmp/%é.png");
        assert_eq!(percent_decode("/tmp/100%.png"), "/tmp/100%.png");
        assert_eq!(percent_decode("/tmp/bad%ZZ%2"), "/tmp/bad%ZZ%2");
    }

    #[test]
    fn byte_range_parsing_supports_open_closed_and_suffix_ranges() {
        assert_eq!(parse_byte_range("bytes=0-1", 100), Ok((0, 1)));
        assert_eq!(parse_byte_range("bytes=10-19", 100), Ok((10, 19)));
        assert_eq!(parse_byte_range("bytes=90-", 100), Ok((90, 99)));
        assert_eq!(parse_byte_range("bytes=-16", 100), Ok((84, 99)));
        assert_eq!(
            parse_byte_range("bytes=-999999999", 100 * 1024 * 1024),
            Ok((100 * 1024 * 1024 - MAX_RANGE_CHUNK_BYTES, 100 * 1024 * 1024 - 1))
        );
        assert_eq!(parse_byte_range("bytes=0-999999", 100), Ok((0, 99)));
        assert!(parse_byte_range("bytes=100-105", 100).is_err());
        assert!(parse_byte_range("bytes=20-10", 100).is_err());
        assert!(parse_byte_range("bytes=-0", 100).is_err());
        assert!(parse_byte_range("bytes=0-1", 0).is_err());
    }

    #[test]
    fn clean_cli_path_arg_fixes_windows_explorer_drive_root_quotes() {
        assert_eq!(clean_cli_path_arg(r#"C:""#), "C:/");
        assert_eq!(clean_cli_path_arg(r#"D:\""#), r"D:\");
        assert_eq!(clean_cli_path_arg(r"C:\."), "C:/");
        assert_eq!(clean_cli_path_arg("C:/."), "C:/");
        assert_eq!(clean_cli_path_arg(r#"C:\Users\me""#), r"C:\Users\me");
        assert_eq!(clean_cli_path_arg("/home/user/project"), "/home/user/project");
    }

    #[test]
    fn scoped_file_protocol_enforces_roots_traversal_unc_and_extensions() {
        let base = std::env::temp_dir().join(format!("byndery-fp-{}", uuid::Uuid::new_v4()));
        let allowed_dir = base.join("workspace");
        let outside_dir = base.join("outside");
        std::fs::create_dir_all(&allowed_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let ok_png = allowed_dir.join("pic.png");
        let ok_svg = allowed_dir.join("diagram.svg");
        let ok_font = allowed_dir.join("Meslo.woff2");
        let ok_wav = allowed_dir.join("clip.wav");
        let ok_pdf = allowed_dir.join("doc.pdf");
        let bad_txt = allowed_dir.join("secret.txt");
        let outside_png = outside_dir.join("bg.png");
        let other_outside_png = outside_dir.join("other.png");
        std::fs::write(&ok_png, b"png").unwrap();
        std::fs::write(&ok_svg, b"<svg/>").unwrap();
        std::fs::write(&ok_font, b"woff2").unwrap();
        std::fs::write(&ok_wav, b"RIFF").unwrap();
        std::fs::write(&ok_pdf, b"%PDF-1.7").unwrap();
        std::fs::write(&bad_txt, b"nope").unwrap();
        std::fs::write(&outside_png, b"bg").unwrap();
        std::fs::write(&other_outside_png, b"nope").unwrap();

        let roots = vec![allowed_dir.clone()];
        let exact = vec![outside_png.clone()];

        let to_uri = |p: &PathBuf| {
            let norm = paths::normalize_path(p);
            if norm.starts_with('/') { norm } else { format!("/{norm}") }
        };

        // Allowed assets inside workspace root succeed.
        let (_, ext_png) = resolve_scoped_file_path(&to_uri(&ok_png), &roots, &exact).unwrap();
        assert_eq!(ext_png, "png");
        let (_, ext_svg) = resolve_scoped_file_path(&to_uri(&ok_svg), &roots, &exact).unwrap();
        assert_eq!(ext_svg, "svg");
        let (_, ext_font) = resolve_scoped_file_path(&to_uri(&ok_font), &roots, &exact).unwrap();
        assert_eq!(ext_font, "woff2");
        assert!(is_allowed_asset_ext(&ext_font));
        let (_, ext_wav) = resolve_scoped_file_path(&to_uri(&ok_wav), &roots, &exact).unwrap();
        assert_eq!(ext_wav, "wav");
        assert_eq!(mime_for_ext(&ext_wav), "audio/wav");
        let (_, ext_pdf) = resolve_scoped_file_path(&to_uri(&ok_pdf), &roots, &exact).unwrap();
        assert_eq!(ext_pdf, "pdf");
        assert_eq!(mime_for_ext(&ext_pdf), "application/pdf");

        // Exact profile background match succeeds, sibling outside root is rejected.
        assert!(resolve_scoped_file_path(&to_uri(&outside_png), &roots, &exact).is_ok());
        assert_eq!(
            resolve_scoped_file_path(&to_uri(&other_outside_png), &roots, &exact).unwrap_err(),
            403
        );

        // Disallowed extension is rejected.
        assert_eq!(resolve_scoped_file_path(&to_uri(&bad_txt), &roots, &exact).unwrap_err(), 403);

        // Traversal, percent-encoded traversal, NUL, and UNC are rejected.
        let trav = format!("{}/../outside/bg.png", to_uri(&allowed_dir));
        assert_eq!(resolve_scoped_file_path(&trav, &roots, &exact).unwrap_err(), 403);
        let enc_trav = format!("{}/%2e%2e/outside/bg.png", to_uri(&allowed_dir));
        assert_eq!(resolve_scoped_file_path(&enc_trav, &roots, &exact).unwrap_err(), 403);
        let nul = format!("{}%00.png", to_uri(&ok_png));
        assert_eq!(resolve_scoped_file_path(&nul, &roots, &exact).unwrap_err(), 403);
        assert_eq!(resolve_scoped_file_path("//server/share/a.png", &roots, &exact).unwrap_err(), 403);
        assert_eq!(resolve_scoped_file_path("/%5C%5Cserver/share/a.png", &roots, &exact).unwrap_err(), 403);

        // Symlink inside workspace pointing to a non-asset file is rejected.
        #[cfg(unix)]
        {
            let link_txt = allowed_dir.join("evil.png");
            std::os::unix::fs::symlink(&bad_txt, &link_txt).unwrap();
            assert_eq!(resolve_scoped_file_path(&to_uri(&link_txt), &roots, &exact).unwrap_err(), 403);

            let link_outside = allowed_dir.join("escape.png");
            std::os::unix::fs::symlink(&other_outside_png, &link_outside).unwrap();
            assert_eq!(
                resolve_scoped_file_path(&to_uri(&link_outside), &roots, &exact).unwrap_err(),
                403
            );
        }

        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn settings_helpers_and_translucency() {
        assert!(affects_os_integration(&[]));
        assert!(affects_os_integration(&["integrations".into()]));
        assert!(affects_os_integration(&["integrations".into(), "explorerMenu".into()]));
        assert!(affects_os_integration(&["integrations".into(), "explorerFileMenu".into()]));
        assert!(affects_os_integration(&["integrations".into(), "gitBashForApps".into()]));
        assert!(affects_os_integration(&["integrations".into(), "toolsOnPath".into()]));
        assert!(!affects_os_integration(&["integrations".into(), "mcpServer".into()]));
        assert!(!affects_os_integration(&["general".into(), "theme".into()]));

        assert!(is_wsl_unc_path_str("//wsl.localhost/Ubuntu/home/me/img.png"));
        assert!(is_wsl_unc_path_str(r"\\wsl$\Debian\repo\pic.png"));
        assert!(is_wsl_unc_path_str(r"\\?\UNC\wsl.localhost\Ubuntu\home\pic.png"));
        assert!(!is_wsl_unc_path_str("//server/share/img.png"));
        assert!(!is_wsl_unc_path_str("//wsl.localhost/"));
        // Multi-byte CJK straddling byte index 8 must never panic.
        assert!(!is_wsl_unc_path_str("C:/中文/目录/pic.png"));
        assert!(!is_wsl_unc_path_str("中文中文中文.png"));
        assert!(is_allowed_asset_ext("ttc"));
        assert!(is_allowed_asset_ext("otc"));
        assert_eq!(mime_for_ext("ttc"), "font/collection");

        // WSL UNC outside allowed_roots must still be rejected with 403 before touching FS.
        assert_eq!(
            resolve_scoped_file_path("//wsl.localhost/Ubuntu/home/pic.png", &[], &[]).unwrap_err(),
            403
        );

        assert!(!is_window_translucent_for_build(
            &json!({ "window": { "material": "solid", "opacity": 1.0 } }),
            Some(22631)
        ));
        #[cfg(any(windows, target_os = "macos"))]
        assert!(is_window_translucent_for_build(
            &json!({ "window": { "material": "mica", "opacity": 1.0 } }),
            Some(22631)
        ));
        #[cfg(not(any(windows, target_os = "macos")))]
        assert!(!is_window_translucent_for_build(
            &json!({ "window": { "material": "mica", "opacity": 1.0 } }),
            Some(22631)
        ));
        #[cfg(target_os = "macos")]
        assert!(is_window_translucent_for_build(
            &json!({ "window": { "material": "solid", "opacity": 0.9 } }),
            Some(22631)
        ));
        #[cfg(not(target_os = "macos"))]
        assert!(!is_window_translucent_for_build(
            &json!({ "window": { "material": "solid", "opacity": 0.9 } }),
            Some(22631)
        ));
        // On Windows 10 (build < 22000), Mica and Tabbed fall back cleanly to solid.
        #[cfg(windows)]
        {
            assert_eq!(effective_material_for_build("mica", Some(19045)), "solid");
            assert_eq!(effective_material_for_build("tabbed", Some(19045)), "solid");
            assert_eq!(effective_material_for_build("acrylic", Some(19045)), "acrylic");
            assert!(!is_window_translucent_for_build(
                &json!({ "window": { "material": "mica", "opacity": 1.0 } }),
                Some(19045)
            ));
            assert!(!is_window_translucent_for_build(
                &json!({ "window": { "material": "tabbed", "opacity": 1.0 } }),
                Some(19045)
            ));
            assert!(is_window_translucent_for_build(
                &json!({ "window": { "material": "acrylic", "opacity": 1.0 } }),
                Some(19045)
            ));
        }
    }

    #[test]
    fn clamp_bounds_rect_prevents_topbar_overlap_and_overflow() {
        let work = (0.0, 28.0, 1920.0, 992.0);
        assert_eq!(
            clamp_bounds_rect((-8.0, 20.0, 1920.0, 992.0), work),
            (0.0, 28.0, 1920.0, 992.0)
        );
        assert_eq!(
            clamp_bounds_rect((100.0, 10.0, 2200.0, 1100.0), work),
            (0.0, 28.0, 1920.0, 992.0)
        );
        assert_eq!(
            clamp_bounds_rect((120.0, 80.0, 1280.0, 800.0), work),
            (120.0, 80.0, 1280.0, 800.0)
        );
    }

    #[test]
    fn win32_max_minmax_clamps_to_work_area_for_primary_and_secondary_monitors() {
        // Primary 1080p monitor with Seelen UI top bar (28px) and bottom dock (60px):
        // rcMonitor = (0, 0, 1920, 1080), rcWork = (0, 28, 1920, 1020)
        assert_eq!(
            compute_win32_max_minmax((0, 28, 1920, 1020), (0, 0, 1920, 1080)),
            Some((0, 28, 1920, 992))
        );
        // Secondary monitor to the left at (-2560, 0, 0, 1440) with top bar (32px) and bottom dock (48px)
        assert_eq!(
            compute_win32_max_minmax((-2560, 32, 0, 1392), (-2560, 0, 0, 1440)),
            Some((0, 32, 2560, 1360))
        );
        // Secondary monitor to the right at (1920, -200, 3840, 880) with left dock (40px)
        assert_eq!(
            compute_win32_max_minmax((1960, -200, 3840, 840), (1920, -200, 3840, 880)),
            Some((40, 0, 1880, 1040))
        );
        // Degenerate empty rect rejected safely
        assert_eq!(compute_win32_max_minmax((0, 0, 0, 100), (0, 0, 1920, 1080)), None);
    }

    #[test]
    fn win32_workarea_clip_region_eliminates_maximized_8px_overhang() {
        // Windows 10 maximized WS_THICKFRAME window overflows rcWork (0, 28, 1920, 1020) by ±8px
        assert_eq!(
            compute_win32_workarea_clip_region((-8, 20, 1928, 1028), (0, 28, 1920, 1020)),
            Some((8, 8, 1928, 1000))
        );
        // Exact-fit window requires no region clip
        assert_eq!(
            compute_win32_workarea_clip_region((0, 28, 1920, 1020), (0, 28, 1920, 1020)),
            None
        );
        // Normal unmaximized window inside rcWork requires no region clip
        assert_eq!(
            compute_win32_workarea_clip_region((120, 60, 1560, 940), (0, 28, 1920, 1020)),
            None
        );
    }

    #[test]
    fn win32_windowpos_clamp_fixes_secondary_monitor_maximize_transition_and_restore() {
        // Live Monitor 2 repro with Seelen UI Fancy Toolbar (0..28):
        // Monitor rcMonitor = (1920, 0, 3840, 1080), rcWork = (1920, 28, 3840, 1080)
        let work2 = (1920, 28, 3840, 1080);
        let mon2 = (1920, 0, 3840, 1080);

        // Transitioning into maximize BEFORE WS_MAXIMIZE is set (is_zoomed == false!):
        // DefWindowProc expands WindowRect by -8px on all 4 sides -> (1912, 20, 1936, 1068)
        assert_eq!(
            compute_win32_windowpos_clamp((1912, 20, 1936, 1068), work2, mon2, false, true, false),
            Some((1920, 28, 1920, 1052))
        );

        // Already zoomed with -8px overhang is also strictly clamped
        assert_eq!(
            compute_win32_windowpos_clamp((1912, 20, 1936, 1068), work2, mon2, true, true, false),
            Some((1920, 28, 1920, 1052))
        );

        // Already exact rcWork returns None (no-op)
        assert_eq!(
            compute_win32_windowpos_clamp((1920, 28, 1920, 1052), work2, mon2, true, true, false),
            None
        );

        // Restoring from maximized while IsZoomed is still true: smaller restored rect is NOT
        // forced back to maximized size, but its top IS guarded against topbar overlap (20 < 28)
        assert_eq!(
            compute_win32_windowpos_clamp((2100, 20, 1280, 800), work2, mon2, true, true, false),
            Some((2100, 28, 1280, 800))
        );

        // Normal restored window strictly below topbar passes through untouched
        assert_eq!(
            compute_win32_windowpos_clamp((2100, 80, 1280, 800), work2, mon2, false, true, false),
            None
        );

        // Aero Snap left half (x=1913 for 7px shadow inset, y=28 == work.top, cx=974 < 1920) passes untouched
        assert_eq!(
            compute_win32_windowpos_clamp((1913, 28, 974, 1059), work2, mon2, false, true, false),
            None
        );

        // Interactive drag across vertical monitors (in_size_move == true) is NOT blocked
        assert_eq!(
            compute_win32_windowpos_clamp((2100, 10, 1280, 800), work2, mon2, false, true, true),
            None
        );

        // Regression: dragging a work-area-sized unmaximized window (e.g. 1920x1052 shifted by 1px)
        // or dragging off a maximized titlebar (in_size_move == true) MUST NEVER freeze the window!
        assert_eq!(
            compute_win32_windowpos_clamp((1921, 28, 1920, 1052), work2, mon2, false, true, true),
            None
        );
        assert_eq!(
            compute_win32_windowpos_clamp((1921, 28, 1920, 1052), work2, mon2, false, true, false),
            None
        );
        assert_eq!(
            compute_win32_windowpos_clamp((1925, 40, 1920, 1052), work2, mon2, true, true, true),
            None
        );

        // Minimized sentinel (-32000, -32000) is NEVER clamped
        assert_eq!(
            compute_win32_windowpos_clamp((-32000, -32000, 160, 28), work2, mon2, false, true, false),
            None
        );

        // True borderless fullscreen (no WS_THICKFRAME, exact rcMonitor) is NEVER clamped
        assert_eq!(
            compute_win32_windowpos_clamp((1920, 0, 1920, 1080), work2, mon2, false, false, false),
            None
        );
    }

    #[test]
    fn win32_maximized_nccalcsize_preserves_clamped_workarea_and_clips_overhang() {
        let work2 = (1920, 28, 3840, 1080);

        // Already clamped WindowRect == rcWork -> returns exact rcWork (0px inset gap!)
        assert_eq!(
            compute_win32_maximized_nccalcsize((1920, 28, 3840, 1080), work2),
            (1920, 28, 3840, 1080)
        );

        // Overhanging WindowRect (1912, 20, 3848, 1088) -> intersected cleanly to rcWork
        assert_eq!(
            compute_win32_maximized_nccalcsize((1912, 20, 3848, 1088), work2),
            (1920, 28, 3840, 1080)
        );

        // Primary monitor with topbar (28px) and bottom dock (60px)
        let work1 = (0, 28, 1920, 1020);
        assert_eq!(
            compute_win32_maximized_nccalcsize((-8, 20, 1928, 1028), work1),
            (0, 28, 1920, 1020)
        );
    }

    #[test]
    fn win32_maximized_caption_style_strips_on_zoom_and_restores_on_unmaximize() {
        const STYLE_MAX: u32 = 0x15CF_0000; // WS_VISIBLE | WS_CLIPSIBLINGS | WS_MAXIMIZE | WS_CAPTION | WS_SYSMENU | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX
        const STYLE_MAX_NO_CAP: u32 = 0x150F_0000;
        const STYLE_RESTORED_NO_CAP: u32 = 0x140F_0000;
        const STYLE_RESTORED: u32 = 0x14CF_0000;

        // Maximizing strips WS_CAPTION while keeping WS_THICKFRAME & WS_MAXIMIZE
        assert_eq!(
            compute_win32_maximized_caption_style(STYLE_MAX, true, false, false),
            (Some(STYLE_MAX_NO_CAP), true)
        );
        // Already stripped while maximized is a no-op
        assert_eq!(
            compute_win32_maximized_caption_style(STYLE_MAX_NO_CAP, true, false, true),
            (None, true)
        );
        // Minimizing while maximized preserves tracked state
        assert_eq!(
            compute_win32_maximized_caption_style(STYLE_RESTORED_NO_CAP, false, true, true),
            (None, true)
        );
        // Restoring to unmaximized re-applies WS_CAPTION cleanly
        assert_eq!(
            compute_win32_maximized_caption_style(STYLE_RESTORED_NO_CAP, false, false, true),
            (Some(STYLE_RESTORED), false)
        );
        // Fullscreen window (no WS_THICKFRAME) never gets WS_CAPTION added back
        assert_eq!(
            compute_win32_maximized_caption_style(0x1400_0000, false, false, true),
            (None, false)
        );
    }

    #[test]
    fn drag_preview_png_and_prepare_drag_paths_validate_correctly() {
        // Generated PNG preview badges carry valid PNG signature and IHDR/IDAT/IEND chunks
        for (is_dir, count) in [(false, 1), (true, 1), (false, 3)] {
            let png = drag_preview_png(is_dir, count);
            assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
            assert!(png.windows(4).any(|w| w == b"IHDR"));
            assert!(png.windows(4).any(|w| w == b"IDAT"));
            assert!(png.windows(4).any(|w| w == b"IEND"));
        }

        // Empty or missing paths are rejected cleanly before invoking OS drag
        assert!(prepare_drag_paths(&[]).is_err());
        assert!(prepare_drag_paths(&["   ".into()]).is_err());
        assert!(prepare_drag_paths(&["C:/__definitely_missing_byndery_drag_test__".into()]).is_err());

        // Existing paths are deduplicated and classified cleanly
        let dir = std::env::temp_dir().join(format!("byndery-drag-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("sample.txt");
        std::fs::write(&f, "hello").unwrap();
        let f_str = paths::normalize_path(&f);
        let d_str = paths::normalize_path(&dir);

        let (res_f, is_dir_f) = prepare_drag_paths(&[f_str.clone(), f_str]).unwrap();
        assert_eq!(res_f.len(), 1);
        assert!(!is_dir_f);

        let (res_d, is_dir_d) = prepare_drag_paths(&[d_str]).unwrap();
        assert_eq!(res_d.len(), 1);
        assert!(is_dir_d);

        let _ = std::fs::remove_dir_all(dir);
    }
}
