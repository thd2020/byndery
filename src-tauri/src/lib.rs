//! byndery's backend: multi-window single-shell terminals, binary PTY channels,
//! lossless file I/O & baselines, git, FTS5 command memory, optional packs,
//! system fonts, Claude Code IDE bridge, universal MCP server, and local CLI IPC.

mod claude_ide;
mod ctl_ipc;
mod editors;
mod files;
mod fonts;
mod git;
mod handoff;
mod history;
mod integrate;
mod mcp_server;
mod packs;
mod paths;
mod pty;
mod redact;
mod settings;
mod shell;
mod updater;

use ctl_ipc::{IntegrationHub, OpenEditorInfo, SelectionSnapshot, UiAction};
use paths::{normalize, Dirs};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tauri::ipc::{Channel, Response};
use tauri::menu::{Menu, MenuItemBuilder, PredefinedMenuItem};
#[cfg(any(windows, target_os = "macos"))]
use tauri::window::Effect;
use tauri::window::{EffectState, EffectsBuilder, ProgressBarState, ProgressBarStatus};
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
    hub: Arc<IntegrationHub>,
    servers: Mutex<Servers>,
    server_sync_lock: Arc<tokio::sync::Mutex<()>>,
    handoff_windows: Mutex<HashSet<String>>,
    waiting_handoffs: Mutex<HashMap<String, Vec<u32>>>,
    main_handoff_claimed: Mutex<bool>,
    ready_windows: Mutex<HashSet<String>>,
    queued_actions: Mutex<Vec<UiAction>>,
    window_waits: Mutex<HashMap<String, Vec<String>>>,
    window_diffs: Mutex<HashMap<String, Vec<String>>>,
    window_profiles: Mutex<HashMap<String, String>>,
    window_workspaces: Mutex<HashMap<String, String>>,
    state_saver: WindowStateSave,
    launched_for_handoff: bool,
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
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, s.to_string()).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

fn schedule_state_save(app: &AppHandle, patch: Value) {
    let st: State<App> = app.state();
    {
        let mut pending = st.state_saver.pending.lock().unwrap();
        if let (Some(o), Some(p)) = (pending.as_object_mut(), patch.as_object()) {
            for (k, v) in p {
                o.insert(k.clone(), v.clone());
            }
        }
    }
    let dirs = st.dirs.clone();
    let app_clone = app.clone();
    let mut slot = st.state_saver.timer.lock().unwrap();
    if let Some(h) = slot.take() {
        h.abort();
    }
    *slot = Some(tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let to_save = {
            let st: State<App> = app_clone.state();
            let mut p = st.state_saver.pending.lock().unwrap();
            std::mem::replace(&mut *p, json!({}))
        };
        if to_save.as_object().map(|m| !m.is_empty()).unwrap_or(false) {
            let _ = tauri::async_runtime::spawn_blocking(move || save_state_now(&dirs, to_save)).await;
        }
    }));
}

fn windows_build() -> Option<u32> {
    #[cfg(windows)]
    {
        let key = winreg::RegKey::predef(winreg::enums::HKEY_LOCAL_MACHINE)
            .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
            .ok()?;
        let b: String = key.get_value("CurrentBuildNumber").ok()?;
        b.parse().ok()
    }
    #[cfg(not(windows))]
    None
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

fn resolve_profile_id(st: &App, requested: Option<&str>) -> String {
    let s = st.settings.get();
    let profiles = shell::resolve_profiles(&st.dirs, &s);
    if let Some(req) = requested.filter(|r| !r.is_empty()) {
        if let Some(found) = profiles.iter().find(|p| p["id"].as_str() == Some(req)) {
            return found["id"].as_str().unwrap_or(req).to_string();
        }
    }
    let default_id = s["general"]["defaultProfile"].as_str().unwrap_or("");
    let visible = |p: &&Value| p["hidden"] != json!(true);
    profiles
        .iter()
        .filter(visible)
        .find(|p| p["id"].as_str() == Some(default_id))
        .or_else(|| profiles.iter().find(visible))
        .or_else(|| profiles.first())
        .and_then(|p| p["id"].as_str())
        .unwrap_or("shell")
        .to_string()
}

fn position_visible_on_monitors(app: &AppHandle, x: f64, y: f64, w: f64, h: f64) -> bool {
    let Ok(monitors) = app.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    monitors.iter().any(|m| {
        let scale = m.scale_factor();
        let mp = m.position().to_logical::<f64>(scale);
        let ms = m.size().to_logical::<f64>(scale);
        x + w > mp.x + 60.0 && x < mp.x + ms.width - 60.0 && y + h > mp.y + 40.0 && y < mp.y + ms.height - 40.0
    })
}

fn is_window_translucent(s: &Value) -> bool {
    let material = s["window"]["material"].as_str().unwrap_or("solid");
    let opacity = s["window"]["opacity"].as_f64().unwrap_or(1.0);
    material != "solid" || opacity < 0.99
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
        .unwrap()
        .values()
        .cloned()
        .collect();
    others.sort();
    for dir in others {
        push_unique(&dir);
    }
    st.hub.set_workspaces(folders.clone());
    let srv = st.servers.lock().unwrap();
    if let Some(ref c) = srv.claude {
        let _ = c.update_workspaces(folders.clone());
    }
    if let Some(ref m) = srv.mcp {
        let _ = m.update_workspace(folders.first().map(String::as_str));
    }
}

fn record_window_wait(st: &App, label: &str, wait_id: Option<&str>) {
    if let Some(wid) = wait_id.filter(|w| !w.is_empty()) {
        let mut map = st.window_waits.lock().unwrap();
        let list = map.entry(label.to_string()).or_default();
        if !list.iter().any(|x| x == wid) {
            list.push(wid.to_string());
        }
    }
}

fn remove_window_wait(st: &App, wait_id: &str) {
    let mut map = st.window_waits.lock().unwrap();
    for list in map.values_mut() {
        list.retain(|x| x != wait_id);
    }
    map.retain(|_, list| !list.is_empty());
}

fn record_window_diff(st: &App, label: &str, tab_name: &str) {
    if tab_name.is_empty() {
        return;
    }
    let mut map = st.window_diffs.lock().unwrap();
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
    let mut map = st.window_diffs.lock().unwrap();
    for list in map.values_mut() {
        list.retain(|x| x != tab_name);
    }
    map.retain(|_, list| !list.is_empty());
}

fn create_window(app: &AppHandle, spec: WindowLaunchSpec) -> R<WebviewWindow> {
    let st: State<App> = app.state();
    let label = {
        let mut n = st.window_seq.lock().unwrap();
        *n += 1;
        if *n == 1 {
            "main".to_string()
        } else {
            format!("w{}", *n)
        }
    };

    let saved = load_state(&st.dirs);
    let settings_val = st.settings.get();
    let profile_id = resolve_profile_id(&st, spec.profile_id.as_deref());
    let is_handoff = spec.handoff.unwrap_or(st.launched_for_handoff && label == "main");
    let layout = spec.layout.clone().unwrap_or_else(|| {
        if is_handoff {
            "terminal".to_string()
        } else {
            settings_val["general"]["defaultLayout"]
                .as_str()
                .unwrap_or("workspace")
                .to_string()
        }
    });

    let mut inserted_ws: Option<String> = None;
    if let Some(ref dir) = spec.cwd {
        if paths::native(dir).is_dir() {
            let norm = normalize(dir);
            st.window_workspaces
                .lock()
                .unwrap()
                .insert(label.clone(), norm.clone());
            inserted_ws = Some(norm);
        }
    }
    st.window_profiles
        .lock()
        .unwrap()
        .insert(label.clone(), profile_id.clone());

    if let Some(hid) = spec.handoff_id {
        let _ready_guard = st.handoff_windows.lock().unwrap();
        st.waiting_handoffs
            .lock()
            .unwrap()
            .entry(label.clone())
            .or_default()
            .push(hid);
    }
    record_window_wait(&st, &label, spec.wait_id.as_deref());

    let boot_sys = json!({
        "windowsBuild": windows_build(),
        "home": paths::home(),
        "handoff": is_handoff,
        "profileId": profile_id,
        "layout": layout,
        "openFile": spec.open_file,
        "line": spec.line,
        "col": spec.col,
        "diffLeft": spec.diff_left,
        "diffRight": spec.diff_right,
        "waitId": spec.wait_id,
    });
    let init = format!(
        "window.__BYNDERY__ = {};",
        json!({ "platform": platform(), "sys": boot_sys })
    );

    let width = saved["bounds"]["width"].as_f64().unwrap_or(1280.0).max(320.0);
    let height = saved["bounds"]["height"].as_f64().unwrap_or(800.0).max(360.0);
    let offset = if label == "main" { 0.0 } else { 28.0 };

    let nav_app = app.clone();
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title("byndery")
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

    if let (Some(x), Some(y)) = (saved["bounds"]["x"].as_f64(), saved["bounds"]["y"].as_f64()) {
        let nx = x + offset;
        let ny = y + offset;
        if position_visible_on_monitors(app, nx, ny, width, height) {
            b = b.position(nx, ny);
        }
    }

    #[cfg(any(windows, target_os = "macos"))]
    {
        b = b.transparent(true);
    }

    #[cfg(target_os = "macos")]
    {
        b = b
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(12.0, 18.0));
    }
    #[cfg(not(target_os = "macos"))]
    {
        b = b.decorations(false);
    }

    let w = match b.build() {
        Ok(w) => w,
        Err(e) => {
            st.window_profiles.lock().unwrap().remove(&label);
            st.window_workspaces.lock().unwrap().remove(&label);
            if let Some(ids) = st.waiting_handoffs.lock().unwrap().remove(&label) {
                for id in ids {
                    st.sessions.kill(id);
                }
            }
            if let Some(waits) = st.window_waits.lock().unwrap().remove(&label) {
                for wid in waits {
                    st.hub.complete_wait(&wid);
                }
            }
            return Err(e.to_string());
        }
    };
    if is_window_translucent(&settings_val) {
        let _ = w.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    }
    if settings_val["window"]["alwaysOnTop"] == json!(true) {
        let _ = w.set_always_on_top(true);
    }
    if let Some(ref ws) = inserted_ws {
        sync_hub_workspaces(&st, Some(ws));
    }

    // Fallback reveal if the renderer fails to signal ready.
    let late = w.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        if !late.is_visible().unwrap_or(true) {
            let _ = late.show();
        }
    });

    apply_theme_to_window(&w, &settings_val);
    Ok(w)
}

fn apply_theme_to_window(w: &WebviewWindow, s: &Value) {
    let theme = match s["general"]["theme"].as_str() {
        Some("light") => Some(tauri::Theme::Light),
        Some("dark") => Some(tauri::Theme::Dark),
        _ => None,
    };
    let _ = w.set_theme(theme);
}

fn apply_theme(app: &AppHandle, s: &Value) {
    for w in app.webview_windows().values() {
        apply_theme_to_window(w, s);
    }
}

fn apply_window_effects(window: &WebviewWindow, material: &str, dark: bool) {
    let effect = match material {
        #[cfg(windows)]
        "mica" => Some(Effect::Mica),
        #[cfg(windows)]
        "tabbed" => Some(Effect::Tabbed),
        #[cfg(windows)]
        "acrylic" => Some(Effect::Acrylic),
        #[cfg(target_os = "macos")]
        "vibrancy" | "mica" | "tabbed" | "acrylic" => {
            Some(if dark { Effect::HudWindow } else { Effect::Popover })
        }
        _ => None,
    };
    let _ = dark;
    match effect {
        Some(eff) => {
            let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
            let cfg = EffectsBuilder::new()
                .effect(eff)
                .state(EffectState::FollowsWindowActiveState)
                .build();
            let _ = window.set_effects(cfg);
        }
        None => {
            let _ = window.set_effects(None);
        }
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
                let ws = st.window_workspaces.lock().unwrap().get(&label).cloned();
                if let Some(ws) = ws {
                    sync_hub_workspaces(&st, Some(&ws));
                }
            }
        }
        WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
            let max = window.is_maximized().unwrap_or(false);
            let _ = app.emit_to(label.as_str(), "win:maximized", max);
            if label == "main" {
                if max {
                    schedule_state_save(app, json!({ "maximized": true }));
                } else if let (Ok(pos), Ok(size), Ok(scale)) =
                    (window.outer_position(), window.inner_size(), window.scale_factor())
                {
                    let (p, s) = (pos.to_logical::<f64>(scale), size.to_logical::<f64>(scale));
                    if s.width > 100.0 && s.height > 100.0 {
                        schedule_state_save(
                            app,
                            json!({
                                "maximized": false,
                                "bounds": { "x": p.x, "y": p.y, "width": s.width, "height": s.height }
                            }),
                        );
                    }
                }
            }
        }
        WindowEvent::Destroyed => {
            st.sessions.kill_window(&label);
            st.watchers.unwatch(&label);
            st.ready_windows.lock().unwrap().remove(&label);
            let orphaned_handoffs = {
                let mut ready = st.handoff_windows.lock().unwrap();
                let mut waiting = st.waiting_handoffs.lock().unwrap();
                ready.remove(&label);
                waiting.remove(&label).unwrap_or_default()
            };
            for id in orphaned_handoffs {
                st.sessions.kill(id);
            }
            if let Some(waits) = st.window_waits.lock().unwrap().remove(&label) {
                for wid in waits {
                    st.hub.complete_wait(&wid);
                }
            }
            if let Some(diffs) = st.window_diffs.lock().unwrap().remove(&label) {
                for tab_name in diffs {
                    st.hub.resolve_diff(&tab_name, "closed", None);
                }
            }
            st.window_profiles.lock().unwrap().remove(&label);
            st.window_workspaces.lock().unwrap().remove(&label);
            sync_hub_workspaces(&st, None);
        }
        _ => {}
    }
}

fn focused_or_any_window(app: &AppHandle) -> Option<WebviewWindow> {
    let windows: Vec<WebviewWindow> = app.webview_windows().into_values().collect();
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
        .filter(|w| ready.contains(w.label()))
        .collect();
    windows
        .iter()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| windows.iter().find(|w| w.label() == "main"))
        .or(windows.first())
        .cloned()
}

fn build_integration_status(st: &App) -> ctl_ipc::IntegrationStatus {
    let (claude_port, claude_clients, mcp_port, mcp_token, ctl_socket) = {
        let srv = st.servers.lock().unwrap();
        (
            srv.claude.as_ref().map(|c| c.port()),
            srv.claude.as_ref().map(|c| c.client_count()).unwrap_or(0),
            srv.mcp.as_ref().map(|m| m.port()),
            srv.mcp.as_ref().map(|m| m.token().to_string()),
            srv.ctl.as_ref().map(|c| c.endpoint().to_string()),
        )
    };
    let integ = integrate::status(&st.dirs);
    ctl_ipc::IntegrationStatus {
        claude_bridge_port: claude_port,
        claude_clients,
        mcp_server_port: mcp_port,
        mcp_token,
        ctl_socket,
        detected_ides: editors::detect_ides(),
        explorer_menu: integ["explorerMenu"].as_bool().unwrap_or(false),
        git_bash_for_apps: integ["gitBashForApps"].as_bool().unwrap_or(false),
        git_bash_path: integ["gitBashPath"].as_str().map(String::from),
    }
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
            let mut srv = st.servers.lock().unwrap();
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
                    let st: State<App> = app_ev.state();
                    let _ = app_ev.emit("integration:status", build_integration_status(&st));
                }));
                let mut srv = st.servers.lock().unwrap();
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
                let mut srv = st.servers.lock().unwrap();
                if srv.mcp.is_none() {
                    srv.mcp = Some(m);
                    changed = true;
                } else {
                    m.shutdown();
                }
            }
        }

        if changed {
            let _ = app.emit("integration:status", build_integration_status(&st));
        }
    });
}

fn dispatch_ui_action(app: &AppHandle, action: UiAction) {
    let st: State<App> = app.state();
    match action {
        UiAction::OpenFile(req) => {
            let target = {
                let ready = st.ready_windows.lock().unwrap();
                let mut queued = st.queued_actions.lock().unwrap();
                if let Some(w) = focused_or_any_ready_window(app, &ready) {
                    Some(w)
                } else if !app.webview_windows().is_empty() {
                    if queued.len() < 128 {
                        queued.push(UiAction::OpenFile(req));
                    }
                    return;
                } else {
                    None
                }
            };
            if let Some(w) = target {
                record_window_wait(&st, w.label(), req.wait_id.as_deref());
                let _ = app.emit_to(w.label(), "integration:open-file", &req);
                if req.focus.unwrap_or(true) {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            } else {
                let _ = create_window(
                    app,
                    WindowLaunchSpec {
                        open_file: Some(req.file_path),
                        line: req.line,
                        col: req.col,
                        wait_id: req.wait_id,
                        ..Default::default()
                    },
                );
            }
        }
        UiAction::OpenDiff(req) => {
            let (target, should_spawn) = {
                let ready = st.ready_windows.lock().unwrap();
                let mut queued = st.queued_actions.lock().unwrap();
                if let Some(w) = focused_or_any_ready_window(app, &ready) {
                    (Some(w), false)
                } else {
                    let empty = app.webview_windows().is_empty();
                    if queued.len() < 128 {
                        queued.push(UiAction::OpenDiff(req.clone()));
                    }
                    (None, empty)
                }
            };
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
                let _ready = st.ready_windows.lock().unwrap();
                let mut queued = st.queued_actions.lock().unwrap();
                queued.retain(|a| match (&tab_name, a) {
                    (None, UiAction::OpenDiff(_)) => false,
                    (Some(t), UiAction::OpenDiff(r)) if r.tab_name == *t => false,
                    _ => true,
                });
            }
            if let Some(ref t) = tab_name {
                remove_window_diff(&st, t);
            } else {
                st.window_diffs.lock().unwrap().clear();
            }
            for w in app.webview_windows().values() {
                let _ = app.emit_to(w.label(), "integration:close-diff", &tab_name);
            }
        }
        UiAction::SetLayout { layout } => {
            let target = {
                let ready = st.ready_windows.lock().unwrap();
                let mut queued = st.queued_actions.lock().unwrap();
                if let Some(w) = focused_or_any_ready_window(app, &ready) {
                    Some(w)
                } else {
                    if !app.webview_windows().is_empty() && queued.len() < 128 {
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
                let ready = st.ready_windows.lock().unwrap();
                let mut queued = st.queued_actions.lock().unwrap();
                if let Some(w) = focused_or_any_ready_window(app, &ready) {
                    Some(w)
                } else {
                    if !app.webview_windows().is_empty() && queued.len() < 128 {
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
                let map = st.window_workspaces.lock().unwrap();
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
                    let is_ready = st.ready_windows.lock().unwrap().contains(w.label());
                    let ev = ctl_ipc::AgentNotifyEvent {
                        title: "Focused workspace".into(),
                        body: ws,
                        level: "info".into(),
                    };
                    if is_ready {
                        let _ = app.emit_to(w.label(), "integration:notify", &ev);
                    } else {
                        let _ready = st.ready_windows.lock().unwrap();
                        let mut queued = st.queued_actions.lock().unwrap();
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
                    handoff: None,
                    handoff_id: None,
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
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
fn win_close(window: WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
async fn win_new(app: AppHandle, spec: WindowLaunchSpec) -> R<()> {
    create_window(&app, spec).map(|_| ())
}

#[tauri::command]
fn win_ready(window: WebviewWindow, app: AppHandle, st: State<App>) {
    let label = window.label().to_string();
    if label == "main" {
        let saved = load_state(&st.dirs);
        if saved["maximized"] == json!(true) {
            let _ = window.maximize();
        }
    }
    let _ = window.show();
    let _ = window.set_focus();

    let pending: Vec<UiAction> = {
        let mut ready = st.ready_windows.lock().unwrap();
        let mut queued = st.queued_actions.lock().unwrap();
        ready.insert(label);
        std::mem::take(&mut *queued)
    };
    for action in pending {
        dispatch_ui_action(&app, action);
    }
}

#[tauri::command]
fn win_background(
    window: WebviewWindow,
    st: State<App>,
    color: String,
    _fg: Option<String>,
    translucent: Option<bool>,
) {
    let is_translucent = translucent.unwrap_or_else(|| is_window_translucent(&st.settings.get()));
    if is_translucent || color.trim().eq_ignore_ascii_case("transparent") {
        let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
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
}

#[tauri::command]
async fn win_set_effects(window: WebviewWindow, material: String, dark: bool) -> R<()> {
    apply_window_effects(&window, &material, dark);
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
    if let Some(dir) = st.window_workspaces.lock().unwrap().get(window.label()).cloned() {
        if paths::native(&dir).is_dir() {
            return Ok(dir);
        }
    }
    let dirs = st.dirs.clone();
    let initial_folder = st.initial_folder.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let saved = load_state(&dirs);
        for c in [initial_folder, saved["workspace"].as_str().map(String::from)]
            .into_iter()
            .flatten()
        {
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
        .unwrap()
        .insert(window.label().to_string(), norm.clone());
    sync_hub_workspaces(&st, Some(&norm));
    schedule_state_save(&app, json!({ "workspace": norm }));
    Ok(())
}

// ---------- Terminal Commands (Strict One-Shell-Per-Window + Binary Channel) ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateArgs {
    cwd: String,
    cols: u16,
    rows: u16,
    profile: Option<String>,
}

#[tauri::command]
async fn term_create(
    window: WebviewWindow,
    app: AppHandle,
    st: State<'_, App>,
    args: CreateArgs,
    on_data: Channel<Response>,
) -> R<Value> {
    let label = window.label().to_string();
    // Rigorously enforce one shell profile per window: once a window has a locked
    // profile, all tabs and splits in that window use that exact profile.
    let locked_profile = {
        let map = st.window_profiles.lock().unwrap();
        map.get(&label).cloned()
    };
    let want = locked_profile.or(args.profile.clone());

    let dirs = st.dirs.clone();
    let s = st.settings.get();
    let sessions = st.sessions.clone();
    let cwd = args.cwd.clone();
    let cols = args.cols.max(2);
    let rows = args.rows.max(1);

    let extra_env = {
        let srv = st.servers.lock().unwrap();
        srv.claude.as_ref().map(|c| c.env_vars()).unwrap_or_default()
    };

    let (info, resolved_id, start_dir) = tauri::async_runtime::spawn_blocking(move || -> R<(Value, String, String)> {
        let profiles = shell::resolve_profiles(&dirs, &s);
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
        let mut start = cwd.clone();
        match p["startIn"].as_str() {
            Some("~") => start = paths::home(),
            Some(dir) if !dir.is_empty() && paths::native(dir).is_dir() => start = normalize(dir),
            _ => {}
        }
        let spec = shell::spec_for(&dirs, &s, &p);
        let info = json!({
            "shell": spec.name,
            "profile": p["id"],
            "profileName": p["name"],
            "cwd": start,
            "integrated": spec.integrated,
            "msys": spec.msys,
            "wsl": spec.wsl
        });
        let created = sessions.create(label, &spec, &start, cols, rows, 0, 0, info, &extra_env, on_data)?;
        Ok((created, resolved_id, start))
    })
    .await
    .map_err(|e| e.to_string())??;

    st.window_profiles
        .lock()
        .unwrap()
        .insert(window.label().to_string(), resolved_id);
    schedule_state_save(&app, json!({ "workspace": start_dir }));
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
    let mut ready = st.handoff_windows.lock().unwrap();
    let mut waiting = st.waiting_handoffs.lock().unwrap();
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
    let profiles = shell::resolve_profiles(&st.dirs, &s);
    let classified = shell::classify_handoff_profile(&header.program, &header.title, &profiles);
    let policy = s["general"]["handoffWindowing"].as_str().unwrap_or("newWindow");

    // On cold-start `--handoff`, reuse `"main"` for the very first console handoff
    // rather than spawning a second empty window alongside `"main"`.
    let cold_main = if st.launched_for_handoff {
        let mut claimed = st.main_handoff_claimed.lock().unwrap();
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
                .unwrap()
                .insert("main".to_string(), pid.clone());
        }
        let main_ready = {
            let ready = st.handoff_windows.lock().unwrap();
            let mut waiting = st.waiting_handoffs.lock().unwrap();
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
            let ready_labels = st.handoff_windows.lock().unwrap().clone();
            let win_profiles = st.window_profiles.lock().unwrap().clone();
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
async fn fs_read(path: String) -> R<files::ReadResult> {
    tauri::async_runtime::spawn_blocking(move || files::read(&path))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn fs_write(path: String, text: String, bom: Option<bool>, eol: Option<String>) -> R<f64> {
    tauri::async_runtime::spawn_blocking(move || files::write(&path, &text, bom, eol))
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
async fn fs_trash(path: String) -> R<()> {
    tauri::async_runtime::spawn_blocking(move || files::trash(&path))
        .await
        .map_err(|e| e.to_string())?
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
        baselines.list_changes(&root, &gs)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn fs_reset_baselines(st: State<'_, App>, root: String) {
    st.baselines.reset(&root);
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
async fn git_stage_file(st: State<'_, App>, path: String) -> R<()> {
    let msys = st.dirs.msys_pack_dir();
    tauri::async_runtime::spawn_blocking(move || git::stage_file_with_msys(&path, Some(&msys)))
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
    tauri::async_runtime::spawn_blocking(move || pm.list(&dirs))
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
    emit_settings_changed(&app).await;
    Ok(status)
}

#[tauri::command]
async fn packs_uninstall(app: AppHandle, st: State<'_, App>, id: String) -> R<packs::PackStatus> {
    let pm = st.packs.clone();
    let dirs = st.dirs.clone();
    let status = pm.uninstall(&dirs, &id).await?;
    fonts::invalidate_cache();
    let s = st.settings.get();
    let d2 = dirs.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || integrate::apply(&d2, &s)).await;
    emit_settings_changed(&app).await;
    Ok(status)
}

#[tauri::command]
fn packs_cancel(st: State<'_, App>, id: String) {
    st.packs.cancel(&id);
}

#[tauri::command]
async fn packs_add_custom(st: State<'_, App>, source: String) -> R<packs::PackStatus> {
    st.packs.add_custom(&st.dirs, &source).await
}

#[tauri::command]
async fn packs_remove_custom(st: State<'_, App>, id: String) -> R<()> {
    let pm = st.packs.clone();
    let dirs = st.dirs.clone();
    tauri::async_runtime::spawn_blocking(move || pm.remove_custom(&dirs, &id))
        .await
        .map_err(|e| e.to_string())??;
    fonts::invalidate_cache();
    Ok(())
}

#[tauri::command]
async fn packs_probe_mirrors(st: State<'_, App>) -> R<Vec<packs::MirrorProbeResult>> {
    Ok(st.packs.probe_mirrors().await)
}

// ---------- External IDE & Agent Integration Commands ----------

#[tauri::command]
async fn editors_detect() -> Vec<editors::DetectedIde> {
    tauri::async_runtime::spawn_blocking(editors::detect_ides)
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
    Ok(build_integration_status(&st))
}

#[tauri::command]
async fn integrations_snippets(st: State<'_, App>) -> R<Vec<ctl_ipc::McpSnippet>> {
    let (port, token) = {
        let srv = st.servers.lock().unwrap();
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
        .unwrap()
        .insert(window.label().to_string(), norm.clone());
    sync_hub_workspaces(&st, Some(&norm));
    Ok(())
}

#[tauri::command]
fn integrations_report_selection(st: State<'_, App>, selection: Option<SelectionSnapshot>) {
    st.hub.update_selection(selection.clone());
    if let Some(ref sel) = selection {
        let srv = st.servers.lock().unwrap();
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
    let srv = st.servers.lock().unwrap();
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
async fn history_record(st: State<'_, App>, record: history::Record) -> R<()> {
    if st.settings.get()["history"]["enabled"] == json!(false) {
        return Ok(());
    }
    let h = st.history.clone();
    tauri::async_runtime::spawn_blocking(move || h.record(record))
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
    json!({
        "effective": s,
        "user": store.user(),
        "profiles": shell::resolve_profiles(dirs, &s),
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
                && matches!(second.as_str(), "explorerMenu" | "gitBashForApps" | "toolsOnPath")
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
    Ok(emit_settings_changed(&app).await)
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
    Ok(emit_settings_changed(&app).await)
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
        let mut n = st.menu_seq.lock().unwrap();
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
    if let Some((_, old)) = st.menu.lock().unwrap().replace((seq, tx)) {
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
    let mut g = st.menu.lock().unwrap();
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

fn handle_forwarded_args(app: &AppHandle, args: &[String], cwd: &str) {
    let st: State<App> = app.state();
    let mut profile_id: Option<String> = None;
    let mut layout: Option<String> = None;
    let mut new_win = false;
    let mut target: Option<String> = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--profile" | "-p" if i + 1 < args.len() => {
                profile_id = Some(args[i + 1].clone());
                i += 2;
            }
            "--layout" if i + 1 < args.len() => {
                layout = Some(args[i + 1].clone());
                i += 2;
            }
            "--new-window" | "-n" => {
                new_win = true;
                i += 1;
            }
            "--handoff" => {
                i += 1;
            }
            a if a.starts_with("byndery://") => {
                if let Ok(req) = ctl_ipc::parse_deep_link(a) {
                    match req {
                        ctl_ipc::CtlRequest::Open { path, line, col, layout: l, profile, new_window, .. } => {
                            if new_window || profile.is_some() {
                                st.hub.emit(UiAction::NewWindow {
                                    profile_id: profile,
                                    cwd: None,
                                    layout: l,
                                    open_file: Some(path),
                                    line,
                                    col,
                                    diff_left: None,
                                    diff_right: None,
                                    wait_id: None,
                                });
                            } else {
                                st.hub.emit(UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
                                    file_path: path,
                                    line,
                                    col,
                                    preview: Some(false),
                                    view: None,
                                    focus: Some(true),
                                    wait_id: None,
                                }));
                            }
                        }
                        ctl_ipc::CtlRequest::Diff { left, right, title, .. } => {
                            let new_contents = std::fs::read_to_string(&right).unwrap_or_default();
                            st.hub.emit(UiAction::OpenDiff(ctl_ipc::AgentDiffRequest {
                                tab_name: title.unwrap_or_else(|| right.clone()),
                                old_file_path: left,
                                new_file_path: right,
                                new_file_contents: new_contents,
                                source: "cli".into(),
                            }));
                        }
                        ctl_ipc::CtlRequest::Focus { workspace } => {
                            st.hub.emit(UiAction::Focus { workspace });
                        }
                        ctl_ipc::CtlRequest::DeepLink { .. } => {}
                    }
                }
                return;
            }
            a if !a.starts_with('-') && target.is_none() => {
                target = Some(a.to_string());
                i += 1;
            }
            _ => i += 1,
        }
    }

    if let Some(t) = target {
        let cleaned = clean_cli_path_arg(&t);
        let (raw_path, line, col) = ctl_ipc::parse_file_location(&cleaned);
        let resolved = if std::path::Path::new(&raw_path).is_absolute()
            || paths::is_windows_path(&raw_path)
        {
            normalize(&raw_path)
        } else {
            normalize(&std::path::Path::new(cwd).join(&raw_path).to_string_lossy())
        };
        if paths::native(&resolved).is_dir() {
            st.hub.emit(UiAction::NewWindow {
                profile_id,
                cwd: Some(resolved),
                layout,
                open_file: None,
                line: None,
                col: None,
                diff_left: None,
                diff_right: None,
                wait_id: None,
            });
            return;
        }
        if new_win || profile_id.is_some() {
            st.hub.emit(UiAction::NewWindow {
                profile_id,
                cwd: Some(normalize(cwd)),
                layout,
                open_file: Some(resolved),
                line,
                col,
                diff_left: None,
                diff_right: None,
                wait_id: None,
            });
        } else {
            st.hub.emit(UiAction::OpenFile(ctl_ipc::AgentOpenFileRequest {
                file_path: resolved,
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

    if new_win || profile_id.is_some() || layout.is_some() {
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
    } else if let Some(w) = focused_or_any_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

const MAX_FILE_PROTOCOL_BYTES: u64 = 32 * 1024 * 1024;

fn collect_file_protocol_scope(st: &App) -> (Vec<std::path::PathBuf>, Vec<std::path::PathBuf>) {
    let mut roots: Vec<std::path::PathBuf> = Vec::new();
    for ws in st.window_workspaces.lock().unwrap().values() {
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
    let settings_val = st.settings.get();
    if let Some(img) = settings_val["profileDefaults"]["background"]["image"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        exact_files.push(paths::native(img));
    }
    if let Some(profiles) = settings_val["profiles"].as_object() {
        for prof in profiles.values() {
            if let Some(img) = prof["background"]["image"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                exact_files.push(paths::native(img));
            }
        }
    }
    (roots, exact_files)
}

pub fn run() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--unintegrate") {
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|p| p.to_path_buf()))
            .unwrap_or_default();
        integrate::remove_all(&Dirs::standalone(&exe_dir));
        std::process::exit(0);
    }

    let launched_for_handoff = args.iter().any(|a| a == "--handoff");
    let mut boot_spec = WindowLaunchSpec {
        handoff: Some(launched_for_handoff),
        ..Default::default()
    };
    let mut initial_folder: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--profile" | "-p" if i + 1 < args.len() => {
                boot_spec.profile_id = Some(args[i + 1].clone());
                i += 2;
            }
            "--layout" if i + 1 < args.len() => {
                boot_spec.layout = Some(args[i + 1].clone());
                i += 2;
            }
            "--open" if i + 1 < args.len() => {
                let cleaned = clean_cli_path_arg(&args[i + 1]);
                let (p, l, c) = ctl_ipc::parse_file_location(&cleaned);
                boot_spec.open_file = Some(normalize(&p));
                boot_spec.line = l;
                boot_spec.col = c;
                i += 2;
            }
            "--diff" if i + 2 < args.len() => {
                boot_spec.diff_left = Some(normalize(&clean_cli_path_arg(&args[i + 1])));
                boot_spec.diff_right = Some(normalize(&clean_cli_path_arg(&args[i + 2])));
                i += 3;
            }
            a if !a.starts_with('-') => {
                let cleaned = clean_cli_path_arg(a);
                if paths::native(&cleaned).is_dir() && initial_folder.is_none() {
                    initial_folder = Some(normalize(&cleaned));
                    boot_spec.cwd = initial_folder.clone();
                } else if boot_spec.open_file.is_none() {
                    let (p, l, c) = ctl_ipc::parse_file_location(&cleaned);
                    if paths::native(&p).is_file() {
                        boot_spec.open_file = Some(normalize(&p));
                        boot_spec.line = l;
                        boot_spec.col = c;
                    }
                }
                i += 1;
            }
            _ => i += 1,
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            handle_forwarded_args(app, &argv, &cwd);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .register_asynchronous_uri_scheme_protocol("byndery-file", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let raw = request.uri().path().to_string();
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
                    Ok((canon, ext)) => match read_capped_file(&canon, MAX_FILE_PROTOCOL_BYTES).await {
                        Ok(bytes) => {
                            let mut builder = tauri::http::Response::builder()
                                .header("Content-Type", mime_for_ext(&ext))
                                .header("Cache-Control", "max-age=300")
                                .header("X-Content-Type-Options", "nosniff");
                            if ext == "svg" {
                                builder = builder.header(
                                    "Content-Security-Policy",
                                    "default-src 'none'; sandbox",
                                );
                            }
                            if is_font_ext(&ext) {
                                builder = builder.header("Access-Control-Allow-Origin", "*");
                            }
                            builder.body(bytes)
                        }
                        Err(status) => tauri::http::Response::builder().status(status).body(Vec::new()),
                    },
                };
                responder.respond(resp.unwrap());
            });
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let dirs = Dirs::new(&handle);
            let store = Arc::new(settings::Store::new(dirs.clone()));
            store.read();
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

            app.manage(App {
                history,
                updater: updater::Updater::new(dirs.data.clone()),
                packs: Arc::new(packs::PackManager::new()),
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
                }),
                server_sync_lock: Arc::new(tokio::sync::Mutex::new(())),
                handoff_windows: Mutex::new(HashSet::new()),
                waiting_handoffs: Mutex::new(HashMap::new()),
                main_handoff_claimed: Mutex::new(false),
                ready_windows: Mutex::new(HashSet::new()),
                queued_actions: Mutex::new(Vec::new()),
                window_waits: Mutex::new(HashMap::new()),
                window_diffs: Mutex::new(HashMap::new()),
                window_profiles: Mutex::new(HashMap::new()),
                window_workspaces: Mutex::new(HashMap::new()),
                state_saver: WindowStateSave::default(),
                launched_for_handoff,
                initial_folder: initial_folder.clone(),
                menu: Mutex::new(None),
                menu_seq: Mutex::new(0),
                window_seq: Mutex::new(0),
            });

            {
                let h_ctl = handle.clone();
                let hub_ctl = hub.clone();
                #[cfg(unix)]
                let sock_path = Some(ctl_ipc::default_unix_socket_path());
                #[cfg(not(unix))]
                let sock_path = None;
                tauri::async_runtime::spawn(async move {
                    if let Ok(ctl) = ctl_ipc::CtlServer::start(hub_ctl, sock_path).await {
                        let st: State<App> = h_ctl.state();
                        st.servers.lock().unwrap().ctl = Some(ctl);
                        let _ = h_ctl.emit("integration:status", build_integration_status(&st));
                    }
                });
            }

            pump_ui_actions(handle.clone(), ui_rx);
            sync_integration_servers(&handle);
            watch_settings(&handle);
            create_window(&handle, boot_spec.clone()).map_err(Box::<dyn std::error::Error>::from)?;

            // Start the Windows Default Terminal handoff listener AFTER `"main"` exists
            // so a cold-start `--handoff` console can immediately claim `"main"`.
            #[cfg(windows)]
            {
                let h = handle.clone();
                handoff::server::start(sessions, move |id, header| receive_console(&h, id, header));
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
            win_new,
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
            term_ack,
            term_resize,
            term_kill,
            term_attach,
            term_handoffs,
            fs_list,
            fs_read,
            fs_write,
            fs_save_asset,
            fs_export_file,
            fs_stat,
            fs_watch,
            fs_drives,
            fs_find,
            fs_rename,
            fs_trash,
            fs_create,
            fs_capture_baseline,
            fs_get_baseline,
            fs_list_session_changes,
            fs_reset_baselines,
            git_status,
            git_show,
            git_stage_file,
            git_revert_file,
            fonts_list,
            packs_list,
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
        .expect("byndery could not start")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let st: State<App> = app.state();
                st.hub.cancel_all_pending();
                {
                    let mut srv = st.servers.lock().unwrap();
                    if let Some(mut c) = srv.claude.take() {
                        c.shutdown();
                    }
                    if let Some(mut m) = srv.mcp.take() {
                        m.shutdown();
                    }
                    if let Some(mut ctl) = srv.ctl.take() {
                        ctl.shutdown();
                    }
                }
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
            | "ttf" | "otf" | "woff" | "woff2"
    )
}

fn is_font_ext(ext: &str) -> bool {
    matches!(ext, "ttf" | "otf" | "woff" | "woff2")
}

fn path_ext_lower(p: &std::path::Path) -> String {
    p.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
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

fn has_forbidden_components(p: &std::path::Path) -> bool {
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => return true,
            #[cfg(windows)]
            std::path::Component::Prefix(pre) => {
                use std::path::Prefix;
                if matches!(
                    pre.kind(),
                    Prefix::UNC(..) | Prefix::VerbatimUNC(..) | Prefix::DeviceNS(..)
                ) {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

/// Validates and canonicalizes a `byndery-file://` URI path, rejecting NUL bytes,
/// `..` traversal, Windows UNC paths, disallowed extensions (on both raw and canonical
/// paths), and files outside `allowed_roots` / `allowed_exact_files`.
fn resolve_scoped_file_path(
    raw_uri_path: &str,
    allowed_roots: &[std::path::PathBuf],
    allowed_exact_files: &[std::path::PathBuf],
) -> Result<(std::path::PathBuf, String), u16> {
    let mut p = percent_decode(raw_uri_path);
    if p.is_empty() || p.contains('\0') || is_unc_path_str(&p) {
        return Err(403);
    }
    let pb = p.as_bytes();
    if pb.len() >= 3 && pb[0] == b'/' && pb[1].is_ascii_alphabetic() && pb[2] == b':' {
        p.remove(0);
    }
    if is_unc_path_str(&p) || p.split(['/', '\\']).any(|seg| seg == "..") {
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
    if has_forbidden_components(&native_path) {
        return Err(403);
    }

    let canon = std::fs::canonicalize(&native_path).map_err(|_| 404u16)?;
    if has_forbidden_components(&canon) || is_unc_path_str(&canon.to_string_lossy()) {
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

async fn read_capped_file(path: &std::path::Path, max_bytes: u64) -> Result<Vec<u8>, u16> {
    use tokio::io::AsyncReadExt;

    let meta = tokio::fs::metadata(path).await.map_err(|_| 404u16)?;
    if !meta.is_file() {
        return Err(404);
    }
    if meta.len() > max_bytes {
        return Err(413);
    }
    let file = tokio::fs::File::open(path).await.map_err(|_| 404u16)?;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(256 * 1024));
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| 404u16)?;
    if bytes.len() as u64 > max_bytes {
        return Err(413);
    }
    Ok(bytes)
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
        "ttf" => "font/ttf",
        "otf" => "font/otf",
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
        let bad_txt = allowed_dir.join("secret.txt");
        let outside_png = outside_dir.join("bg.png");
        let other_outside_png = outside_dir.join("other.png");
        std::fs::write(&ok_png, b"png").unwrap();
        std::fs::write(&ok_svg, b"<svg/>").unwrap();
        std::fs::write(&ok_font, b"woff2").unwrap();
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
        assert!(is_font_ext(&ext_font));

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
        assert!(affects_os_integration(&["integrations".into(), "gitBashForApps".into()]));
        assert!(affects_os_integration(&["integrations".into(), "toolsOnPath".into()]));
        assert!(!affects_os_integration(&["integrations".into(), "mcpServer".into()]));
        assert!(!affects_os_integration(&["general".into(), "theme".into()]));

        assert!(!is_window_translucent(&json!({ "window": { "material": "solid", "opacity": 1.0 } })));
        assert!(is_window_translucent(&json!({ "window": { "material": "mica", "opacity": 1.0 } })));
        assert!(is_window_translucent(&json!({ "window": { "material": "solid", "opacity": 0.9 } })));
    }
}
