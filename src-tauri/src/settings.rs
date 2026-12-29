//! settings.json: only what the user changed, over defaults kept in code, as
//! in VS Code and Windows Terminal. The file may have // and /* */ comments
//! and trailing commas. When a hand edit cannot be read, the last good
//! settings stay in force and Settings shows the error.
//!
//! The shape matches `src/shared/settings.ts`, which the renderer types.

use crate::paths::{normalize_path, to_msys, Dirs};
use serde_json::{json, Map, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// The defaults, shared with the renderer (src/shared/default-settings.json).
pub fn defaults() -> Value {
    serde_json::from_str(include_str!("../../src/shared/default-settings.json"))
        .expect("default-settings.json")
}

/// Deep-merges objects key by key; arrays and scalars from `over` replace.
pub fn merge(base: &Value, over: &Value) -> Value {
    match (base, over) {
        (Value::Object(b), Value::Object(o)) => {
            let mut out = b.clone();
            for (k, v) in o {
                if v.is_null() {
                    continue;
                }
                let merged = match out.get(k) {
                    Some(existing) => merge(existing, v),
                    None => v.clone(),
                };
                out.insert(k.clone(), merged);
            }
            Value::Object(out)
        }
        (_, Value::Null) => base.clone(),
        _ => over.clone(),
    }
}

pub fn set_path(obj: &mut Value, path: &[String], value: Value) {
    if path.is_empty() {
        return;
    }
    if !obj.is_object() {
        *obj = Value::Object(Map::new());
    }
    let mut cur = obj;
    for k in &path[..path.len() - 1] {
        let map = cur.as_object_mut().unwrap();
        if !map.get(k).map(|v| v.is_object()).unwrap_or(false) {
            map.insert(k.clone(), Value::Object(Map::new()));
        }
        cur = map.get_mut(k).unwrap();
    }
    cur.as_object_mut().unwrap().insert(path[path.len() - 1].clone(), value);
}

/// Removes a value and any objects it leaves empty.
pub fn delete_path(obj: &mut Value, path: &[String]) {
    fn go(v: &mut Value, path: &[String]) {
        let Some(map) = v.as_object_mut() else { return };
        if path.len() == 1 {
            map.remove(&path[0]);
            return;
        }
        if let Some(child) = map.get_mut(&path[0]) {
            go(child, &path[1..]);
            if child.as_object().map(|m| m.is_empty()).unwrap_or(false) {
                map.remove(&path[0]);
            }
        }
    }
    if !path.is_empty() {
        go(obj, path);
    }
}

/// Numeric-aware JSON equality (`json!(1)` equals `json!(1.0)`).
pub fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            if let (Some(xi), Some(yi)) = (x.as_i64(), y.as_i64()) {
                return xi == yi;
            }
            if let (Some(xu), Some(yu)) = (x.as_u64(), y.as_u64()) {
                return xu == yu;
            }
            match (x.as_f64(), y.as_f64()) {
                (Some(xf), Some(yf)) => (xf - yf).abs() < 1e-12,
                _ => false,
            }
        }
        (Value::Array(aa), Value::Array(bb)) => {
            aa.len() == bb.len() && aa.iter().zip(bb.iter()).all(|(x, y)| json_eq(x, y))
        }
        (Value::Object(oa), Value::Object(ob)) => {
            oa.len() == ob.len()
                && oa
                    .iter()
                    .all(|(k, v)| ob.get(k).map(|bv| json_eq(v, bv)).unwrap_or(false))
        }
        _ => a == b,
    }
}

fn prune_object_against(user_obj: &mut Map<String, Value>, default_obj: &Map<String, Value>, skip: &[&str]) {
    let keys: Vec<String> = user_obj.keys().cloned().collect();
    for key in keys {
        if skip.contains(&key.as_str()) {
            continue;
        }
        let Some(d_val) = default_obj.get(&key) else {
            continue;
        };
        let remove = match (user_obj.get_mut(&key), d_val) {
            (Some(Value::Object(u_map)), Value::Object(d_map)) => {
                if d_map.is_empty() {
                    u_map.is_empty()
                } else {
                    prune_object_against(u_map, d_map, &[]);
                    u_map.is_empty()
                }
            }
            (Some(u_val), d_val) => json_eq(u_val, d_val),
            _ => false,
        };
        if remove {
            user_obj.remove(&key);
        }
    }
}

/// Removes entries from `user` whose values equal their effective default
/// (`DEFAULT_SETTINGS` for global keys, inherited `profileDefaults` + per-shell
/// defaults for `profiles.<id>.*`), pruning any empty parent objects left behind.
pub fn prune_defaults(user: &mut Value) {
    let Some(root) = user.as_object_mut() else {
        return;
    };
    let defs = defaults();
    if let Some(defs_obj) = defs.as_object() {
        prune_object_against(root, defs_obj, &["profiles", "schemes", "keys"]);
    }

    let user_pd = root
        .get("profileDefaults")
        .cloned()
        .unwrap_or(Value::Null);
    let eff_pd = merge(&defs["profileDefaults"], &user_pd);
    let user_set_pd_scheme = user_pd
        .as_object()
        .and_then(|o| o.get("colorScheme"))
        .is_some();
    let user_set_pd_cursor = user_pd
        .as_object()
        .and_then(|o| o.get("cursorStyle"))
        .is_some();

    if let Some(Value::Object(profiles_map)) = root.get_mut("profiles") {
        let pids: Vec<String> = profiles_map.keys().cloned().collect();
        for pid in pids {
            let remove_profile = if let Some(Value::Object(entry)) = profiles_map.get_mut(&pid) {
                let fields: Vec<String> = entry.keys().cloned().collect();
                for field in fields {
                    let remove_field = if field == "colorScheme" {
                        let inherited = if !user_set_pd_scheme {
                            crate::shell::default_scheme_for_profile_id(&pid)
                                .map(|s| json!(s))
                                .unwrap_or_else(|| eff_pd["colorScheme"].clone())
                        } else {
                            eff_pd["colorScheme"].clone()
                        };
                        entry.get(&field).map(|v| json_eq(v, &inherited)).unwrap_or(false)
                    } else if field == "cursorStyle" {
                        let inherited = if !user_set_pd_cursor {
                            crate::shell::default_cursor_for_profile_id(&pid)
                                .map(|s| json!(s))
                                .unwrap_or_else(|| eff_pd["cursorStyle"].clone())
                        } else {
                            eff_pd["cursorStyle"].clone()
                        };
                        entry.get(&field).map(|v| json_eq(v, &inherited)).unwrap_or(false)
                    } else if let Some(d_val) = eff_pd.as_object().and_then(|o| o.get(&field)) {
                        match (entry.get_mut(&field), d_val) {
                            (Some(Value::Object(u_map)), Value::Object(d_map)) => {
                                if d_map.is_empty() {
                                    u_map.is_empty()
                                } else {
                                    prune_object_against(u_map, d_map, &[]);
                                    u_map.is_empty()
                                }
                            }
                            (Some(u_val), d_val) => json_eq(u_val, d_val),
                            _ => false,
                        }
                    } else {
                        match (field.as_str(), entry.get(&field)) {
                            ("hidden", Some(Value::Bool(false))) => true,
                            ("command", Some(Value::String(s))) if s.is_empty() => true,
                            ("startIn", Some(Value::String(s))) if s.is_empty() => true,
                            ("args", Some(Value::Array(a))) if a.is_empty() => true,
                            ("env", Some(Value::Object(m))) if m.is_empty() => true,
                            _ => false,
                        }
                    };
                    if remove_field {
                        entry.remove(&field);
                    }
                }
                entry.is_empty()
            } else {
                false
            };
            if remove_profile {
                profiles_map.remove(&pid);
            }
        }
        if profiles_map.is_empty() {
            root.remove("profiles");
        }
    }

    for dyn_key in ["schemes", "keys"] {
        if root
            .get(dyn_key)
            .and_then(|v| v.as_object())
            .map(|m| m.is_empty())
            .unwrap_or(false)
        {
            root.remove(dyn_key);
        }
    }
}

fn migrate_background(bg: &mut Map<String, Value>) {
    if !bg.contains_key("mode") {
        let has_img = bg
            .get("image")
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if has_img {
            bg.insert("mode".into(), Value::String("image".into()));
        }
    }
}

/// Migrates legacy settings files (drops removed shell-blending `commands`, maps old keys).
pub fn migrate(mut raw: Value) -> Value {
    if let Some(map) = raw.as_object_mut() {
        // Drop removed shell blending router section.
        map.remove("commands");

        if let Some(Value::Object(gen)) = map.get_mut("general") {
            if gen.get("defaultLayout").and_then(|v| v.as_str()) == Some("companion") {
                gen.insert("defaultLayout".into(), Value::String("workspace".into()));
            }
            if gen.get("uiFont").and_then(|v| v.as_str()) == Some("serif") {
                gen.insert("uiFont".into(), Value::String("sans".into()));
            }
        }

        if let Some(Value::Bool(m)) = map.remove("memory") {
            let mut h = map
                .get("history")
                .cloned()
                .filter(|v| v.is_object())
                .unwrap_or_else(|| json!({}));
            h["enabled"] = Value::Bool(m);
            map.insert("history".into(), h);
        }

        if let Some(Value::Object(old_int)) = map.remove("integration") {
            match map.get_mut("integrations") {
                Some(Value::Object(existing)) => {
                    for (k, v) in old_int {
                        existing.entry(k).or_insert(v);
                    }
                }
                _ => {
                    map.insert("integrations".into(), Value::Object(old_int));
                }
            }
        }

        let migrated_win_pad = map
            .get_mut("window")
            .and_then(|w| w.as_object_mut())
            .and_then(|w| w.remove("padding"))
            .filter(|v| v.is_number());
        if let Some(pad) = migrated_win_pad {
            let pd = map
                .entry("profileDefaults")
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(pd_obj) = pd.as_object_mut() {
                pd_obj.entry("padding").or_insert(pad);
            }
        }

        if let Some(Value::Object(pd)) = map.get_mut("profileDefaults") {
            if let Some(Value::Object(bg)) = pd.get_mut("background") {
                migrate_background(bg);
            }
        }

        if let Some(Value::Object(profiles)) = map.get_mut("profiles") {
            for (_, entry) in profiles.iter_mut() {
                if let Some(Value::Object(bg)) =
                    entry.as_object_mut().and_then(|e| e.get_mut("background"))
                {
                    migrate_background(bg);
                }
            }
        }

        if let Some(Value::Object(ed)) = map.get_mut("editor") {
            if let Some(Value::Bool(preview)) = ed.remove("markdownPreview") {
                if !ed.contains_key("defaultMarkdownView") {
                    ed.insert(
                        "defaultMarkdownView".into(),
                        Value::String(if preview { "visual" } else { "source" }.into()),
                    );
                }
            }
            ed.remove("markdownAutoToc");
        }

        if let Some(Value::Object(p)) = map.get_mut("packs") {
            p.remove("customRegistries");
        }
    }
    raw
}

/// Strips `//` and `/* */` comments and trailing commas from JSONC using a 2-pass
/// scanner so a trailing comma followed by a comment before `}` or `]` strips cleanly.
pub fn strip_comments(text: &str) -> String {
    // Pass 1: strip line and block comments while respecting JSON strings and preserving newlines.
    let chars: Vec<char> = text.chars().collect();
    let mut no_comments = String::with_capacity(text.len());
    let mut i = 0;
    let mut in_string = false;
    while i < chars.len() {
        let ch = chars[i];
        if in_string {
            no_comments.push(ch);
            if ch == '\\' && i + 1 < chars.len() {
                no_comments.push(chars[i + 1]);
                i += 1;
            } else if ch == '"' {
                in_string = false;
            }
        } else if ch == '"' {
            in_string = true;
            no_comments.push(ch);
        } else if ch == '/' && chars.get(i + 1) == Some(&'/') {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            if i < chars.len() && chars[i] == '\n' {
                no_comments.push('\n');
            }
        } else if ch == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                if chars[i] == '\n' {
                    no_comments.push('\n');
                }
                i += 1;
            }
            if i + 1 < chars.len() {
                i += 1; // consume the closing '/' on the loop increment
            }
        } else {
            no_comments.push(ch);
        }
        i += 1;
    }

    // Pass 2: strip trailing commas immediately before `}` or `]` (ignoring whitespace).
    let stripped: Vec<char> = no_comments.chars().collect();
    let mut out = String::with_capacity(no_comments.len());
    let mut j = 0;
    in_string = false;
    while j < stripped.len() {
        let ch = stripped[j];
        if in_string {
            out.push(ch);
            if ch == '\\' && j + 1 < stripped.len() {
                out.push(stripped[j + 1]);
                j += 1;
            } else if ch == '"' {
                in_string = false;
            }
        } else if ch == '"' {
            in_string = true;
            out.push(ch);
        } else if ch == ',' {
            let next_non_ws = stripped[j + 1..].iter().find(|c| !c.is_whitespace());
            if !matches!(next_non_ws, Some('}') | Some(']')) {
                out.push(ch);
            }
        } else {
            out.push(ch);
        }
        j += 1;
    }
    out
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn valid_name(n: &str) -> bool {
    !n.is_empty()
        && !n.starts_with(|c: char| c.is_ascii_digit())
        && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn valid_alias(n: &str) -> bool {
    !n.is_empty() && n.chars().all(|c| c.is_alphanumeric() || "_.+-".contains(c))
}

/// Settings -> Shell as zsh (`zsh = true`) or bash: plugins, aliases, environment and PATH.
pub fn managed_shell(shell: &Value, zsh: bool) -> String {
    let mut out = vec![
        "# Written by Byndery from Settings > Extensions. Edit there; this file is replaced.".to_string(),
    ];
    if zsh {
        let names = [
            ("autosuggestions", "autosuggestions"),
            ("syntaxHighlighting", "syntax-highlighting"),
            ("completions", "completions"),
            ("historySubstringSearch", "history-substring-search"),
            ("gitAliases", "git-aliases"),
        ];
        let off: Vec<&str> = names
            .iter()
            .filter(|(k, _)| shell["plugins"][*k].as_bool() == Some(false))
            .map(|(_, n)| *n)
            .collect();
        out.push(format!("typeset -g BYNDERY_PLUGINS_OFF={}", sh_quote(&off.join(" "))));
        out.push(format!(
            "typeset -g BYNDERY_OFFER_INSTALL={}",
            if shell["offerInstall"].as_bool() == Some(true) { 1 } else { 0 }
        ));
    }
    if let Some(env) = shell["env"].as_object() {
        for (k, v) in env {
            if let (true, Some(v)) = (valid_name(k), v.as_str()) {
                let v = if cfg!(windows) && crate::paths::is_windows_path(v) {
                    to_msys(v)
                } else {
                    v.to_string()
                };
                out.push(format!("export {}={}", k, sh_quote(&v)));
            }
        }
    }
    if let Some(paths) = shell["path"].as_array() {
        for p in paths
            .iter()
            .filter_map(|p| p.as_str())
            .filter(|p| !p.trim().is_empty())
        {
            let p = if cfg!(windows) { to_msys(p.trim()) } else { p.trim().to_string() };
            // Idempotent: the file is read twice per zsh start.
            out.push(format!(
                "case \":$PATH:\" in *:{q}:*) ;; *) export PATH=\"$PATH:\"{q} ;; esac",
                q = sh_quote(&p)
            ));
        }
    }
    if let Some(aliases) = shell["aliases"].as_object() {
        for (k, v) in aliases {
            if let (true, Some(v)) = (valid_alias(k), v.as_str()) {
                out.push(format!("alias {}={}", k, sh_quote(v)));
            }
        }
    }
    out.join("\n") + "\n"
}

/// Writes `content` atomically to `target` via a temporary file in the same directory.
fn atomic_write(target: &Path, content: &str, sync_to_disk: bool) -> std::io::Result<()> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)?;
    let name = target.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = parent.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4()));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(content.as_bytes())?;
        if sync_to_disk {
            f.sync_all()?;
        }
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    let rename_res = rename_with_retry(&tmp, target);
    if let Err(e) = rename_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// Atomic rename with transient AV-lock retries on Windows.
pub(crate) fn rename_with_retry(tmp: &Path, target: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let mut last_err = None;
        for attempt in 0..5 {
            match std::fs::rename(tmp, target) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    last_err = Some(e);
                    if attempt < 4 {
                        std::thread::sleep(std::time::Duration::from_millis(15 * (attempt + 1) as u64));
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(tmp, target)
    }
}

struct Inner {
    user: Value,
    effective: Value,
    error: Option<String>,
    last_text: String,
}

pub struct Store {
    inner: Mutex<Inner>,
    pub dirs: Dirs,
}

impl Store {
    pub fn new(dirs: Dirs) -> Store {
        let d = defaults();
        Store {
            inner: Mutex::new(Inner {
                user: json!({}),
                effective: d,
                error: None,
                last_text: String::new(),
            }),
            dirs,
        }
    }

    pub fn file(&self) -> PathBuf {
        self.dirs.data.join("settings.json")
    }

    pub fn get(&self) -> Value {
        self.inner.lock().unwrap().effective.clone()
    }

    pub fn user(&self) -> Value {
        self.inner.lock().unwrap().user.clone()
    }

    pub fn error(&self) -> Option<String> {
        self.inner.lock().unwrap().error.clone()
    }

    /// Reads settings.json without writing managed shell files synchronously.
    /// Returns true when the content changed.
    pub fn read_only(&self) -> bool {
        let text = std::fs::read_to_string(self.file()).unwrap_or_default();
        let mut g = self.inner.lock().unwrap();
        if text == g.last_text && !g.last_text.is_empty() {
            return false;
        }
        g.last_text = text.clone();
        if text.trim().is_empty() {
            g.user = json!({});
            g.error = None;
        } else {
            match serde_json::from_str::<Value>(&strip_comments(&text)) {
                Ok(v) if v.is_object() => {
                    let mut migrated = migrate(v);
                    prune_defaults(&mut migrated);
                    g.user = migrated;
                    g.error = None;
                }
                Ok(_) => {
                    g.error = Some(
                        "settings.json could not be read: the file must hold one { } object".into(),
                    );
                }
                Err(e) => g.error = Some(format!("settings.json could not be read: {e}")),
            }
        }
        let user = g.user.clone();
        g.effective = effective_of(&user);
        true
    }

    /// Reads settings.json and refreshes managed shell files; returns true when changed.
    pub fn read(&self) -> bool {
        if !self.read_only() {
            return false;
        }
        self.write_shell_files();
        true
    }

    pub fn set(&self, path: &[String], value: Value) {
        let mut g = self.inner.lock().unwrap();
        set_path(&mut g.user, path, value);
        prune_defaults(&mut g.user);
        self.save(g);
    }

    pub fn reset(&self, path: &[String]) {
        let mut g = self.inner.lock().unwrap();
        delete_path(&mut g.user, path);
        prune_defaults(&mut g.user);
        self.save(g);
    }

    fn save(&self, mut g: std::sync::MutexGuard<Inner>) {
        let user = g.user.clone();
        g.effective = effective_of(&user);
        g.error = None;
        g.last_text = serde_json::to_string_pretty(&user).unwrap_or_default() + "\n";
        let text = g.last_text.clone();
        drop(g);
        let _ = atomic_write(&self.file(), &text, true);
        self.write_shell_files();
    }

    /// Writes managed zsh/sh shell configuration files (no shell-blending routing file).
    pub fn write_shell_files(&self) {
        let s = self.get();
        let _ = atomic_write(&self.dirs.managed_shell_file(true), &managed_shell(&s["shell"], true), false);
        let _ = atomic_write(&self.dirs.managed_shell_file(false), &managed_shell(&s["shell"], false), false);
    }
}

fn effective_of(user: &Value) -> Value {
    merge(&defaults(), user)
}

// ---------------------------------------------------------------------------
// Windows Terminal settings import

fn slugify_scheme_id(name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "custom-scheme".into()
    } else {
        out
    }
}

fn parse_hex_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let s = hex.trim().strip_prefix('#')?;
    if s.len() == 3 {
        let r = u8::from_str_radix(&s[0..1], 16).ok()?;
        let g = u8::from_str_radix(&s[1..2], 16).ok()?;
        let b = u8::from_str_radix(&s[2..3], 16).ok()?;
        return Some((r * 17, g * 17, b * 17));
    }
    if s.len() == 6 {
        let r = u8::from_str_radix(&s[0..2], 16).ok()?;
        let g = u8::from_str_radix(&s[2..4], 16).ok()?;
        let b = u8::from_str_radix(&s[4..6], 16).ok()?;
        return Some((r, g, b));
    }
    None
}

fn is_light_hex(hex: &str) -> bool {
    let Some((r, g, b)) = parse_hex_rgb(hex) else { return false };
    let to_lin = |c: u8| {
        let s = c as f64 / 255.0;
        if s <= 0.03928 { s / 12.92 } else { ((s + 0.055) / 1.055).powf(2.4) }
    };
    let lum = 0.2126 * to_lin(r) + 0.7152 * to_lin(g) + 0.0722 * to_lin(b);
    lum > 0.35
}

fn convert_wt_scheme(raw: &Value) -> Option<Value> {
    let o = raw.as_object()?;
    let str_or = |key: &str, fallback: &str| -> String {
        o.get(key)
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback)
            .to_string()
    };
    let name = str_or("name", "");
    let bg = o.get("background").and_then(|v| v.as_str())?;
    let fg = o.get("foreground").and_then(|v| v.as_str())?;
    if name.is_empty() || bg.is_empty() || fg.is_empty() {
        return None;
    }
    let magenta = o
        .get("purple")
        .or_else(|| o.get("magenta"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("#cc00cc");
    let bright_magenta = o
        .get("brightPurple")
        .or_else(|| o.get("brightMagenta"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("#ff55ff");

    Some(json!({
        "id": slugify_scheme_id(&name),
        "name": name,
        "appearance": if is_light_hex(bg) { "light" } else { "dark" },
        "builtIn": false,
        "palette": {
            "background": bg,
            "foreground": fg,
            "cursor": str_or("cursorColor", fg),
            "cursorAccent": bg,
            "selectionBackground": str_or("selectionBackground", "rgba(128, 160, 255, 0.3)"),
            "black": str_or("black", "#000000"),
            "red": str_or("red", "#cc0000"),
            "green": str_or("green", "#00cc00"),
            "yellow": str_or("yellow", "#cccc00"),
            "blue": str_or("blue", "#0000cc"),
            "magenta": magenta,
            "cyan": str_or("cyan", "#00cccc"),
            "white": str_or("white", "#cccccc"),
            "brightBlack": str_or("brightBlack", "#555555"),
            "brightRed": str_or("brightRed", "#ff5555"),
            "brightGreen": str_or("brightGreen", "#55ff55"),
            "brightYellow": str_or("brightYellow", "#ffff55"),
            "brightBlue": str_or("brightBlue", "#5555ff"),
            "brightMagenta": bright_magenta,
            "brightCyan": str_or("brightCyan", "#55ffff"),
            "brightWhite": str_or("brightWhite", "#ffffff")
        }
    }))
}

/// Parses a Windows Terminal `settings.json` document into `WindowsTerminalImportResult`.
pub fn parse_windows_terminal_settings(text: &str, source_path: &str) -> Result<Value, String> {
    let cleaned = strip_comments(text);
    let root: Value = serde_json::from_str(&cleaned)
        .map_err(|e| format!("Could not parse Windows Terminal settings.json: {e}"))?;

    let schemes: Vec<Value> = root
        .get("schemes")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(convert_wt_scheme).collect())
        .unwrap_or_default();

    let default_guid = root
        .get("defaultProfile")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let profiles_list = root
        .get("profiles")
        .and_then(|p| p.get("list").and_then(|l| l.as_array()).or_else(|| p.as_array()));
    let default_profile_name = if !default_guid.is_empty() {
        profiles_list.and_then(|list| {
            list.iter().find_map(|p| {
                let guid = p.get("guid").and_then(|g| g.as_str())?;
                if guid.eq_ignore_ascii_case(default_guid) {
                    p.get("name").and_then(|n| n.as_str()).map(String::from)
                } else {
                    None
                }
            })
        })
    } else {
        None
    };

    let mut out = Map::new();
    out.insert("schemes".into(), Value::Array(schemes));
    if let Some(name) = default_profile_name {
        out.insert("defaultProfileName".into(), Value::String(name));
    }
    out.insert("sourcePath".into(), Value::String(source_path.to_string()));
    Ok(Value::Object(out))
}

fn windows_terminal_candidates() -> Vec<PathBuf> {
    let Some(local) = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::data_local_dir)
    else {
        return Vec::new();
    };
    vec![
        local
            .join("Packages")
            .join("Microsoft.WindowsTerminal_8wekyb3d8bbwe")
            .join("LocalState")
            .join("settings.json"),
        local
            .join("Packages")
            .join("Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe")
            .join("LocalState")
            .join("settings.json"),
        local
            .join("Packages")
            .join("Microsoft.WindowsTerminalCanary_8wekyb3d8bbwe")
            .join("LocalState")
            .join("settings.json"),
        local.join("Microsoft").join("Windows Terminal").join("settings.json"),
    ]
}

/// Probes standard Windows Terminal `settings.json` locations and imports color schemes
/// and default profile name. Returns `Ok(None)` when Windows Terminal is not found.
pub fn import_windows_terminal() -> Result<Option<Value>, String> {
    if !cfg!(windows) {
        return Ok(None);
    }
    for path in windows_terminal_candidates() {
        if path.is_file() {
            let text = std::fs::read_to_string(&path)
                .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
            let parsed = parse_windows_terminal_settings(&text, &normalize_path(&path))?;
            return Ok(Some(parsed));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_and_paths() {
        let d = defaults();
        let u = json!({
            "general": { "theme": "dark" },
            "profileDefaults": {
                "background": { "image": "/wall.png", "opacity": 0.35 },
                "customColors": { "cursor": "#ff00ff" }
            }
        });
        let e = effective_of(&u);
        assert_eq!(e["general"]["theme"], "dark");
        assert_eq!(e["general"]["confirmClose"], true);
        // Deep merge preserves untouched sibling keys inside nested objects.
        assert_eq!(e["profileDefaults"]["background"]["image"], "/wall.png");
        assert_eq!(e["profileDefaults"]["background"]["opacity"], 0.35);
        assert_eq!(e["profileDefaults"]["background"]["stretch"], "cover");
        assert_eq!(e["profileDefaults"]["background"]["align"], "center");
        assert_eq!(e["profileDefaults"]["background"]["blur"], 0);
        assert_eq!(e["profileDefaults"]["customColors"]["cursor"], "#ff00ff");
        assert_eq!(e["profileDefaults"]["fontSize"], 13);

        let mut x = json!({});
        set_path(&mut x, &["a".into(), "b".into()], json!(1));
        assert_eq!(x, json!({ "a": { "b": 1 } }));
        delete_path(&mut x, &["a".into(), "b".into()]);
        assert_eq!(x, json!({}));
        assert!(d["shell"]["plugins"]["autosuggestions"].as_bool().unwrap());
    }

    #[test]
    fn comments_and_trailing_comma_before_comment() {
        let t = r#"{
            // leading comment
            "a": "https://example.com, /* not a comment */", // inline
            /* block
               comment */
            "b": [
                1,
                2, // trailing comma followed by line comment!
            ], /* trailing comma before block comment */
            "c": {
                "nested": true, /* comment before brace */
            }, // final trailing comma with comment
        }"#;
        let v: Value = serde_json::from_str(&strip_comments(t)).unwrap();
        assert_eq!(
            v,
            json!({
                "a": "https://example.com, /* not a comment */",
                "b": [1, 2],
                "c": { "nested": true }
            })
        );
    }

    #[test]
    fn migration_drops_commands_and_maps_legacy_keys() {
        let legacy = json!({
            "commands": { "order": ["linux", "powershell", "cmd"], "overrides": { "dir": "cmd" } },
            "general": { "uiFont": "serif", "defaultLayout": "companion" },
            "memory": false,
            "integration": { "explorerMenu": false, "toolsOnPath": true },
            "editor": { "markdownPreview": false, "fontSize": 14 }
        });
        let migrated = migrate(legacy);
        assert!(migrated.get("commands").is_none());
        assert!(migrated.get("memory").is_none());
        assert!(migrated.get("integration").is_none());
        assert_eq!(migrated["general"]["uiFont"], json!("sans"));
        assert_eq!(migrated["general"]["defaultLayout"], json!("workspace"));
        assert_eq!(migrated["history"]["enabled"], json!(false));
        assert_eq!(migrated["integrations"]["explorerMenu"], json!(false));
        assert_eq!(migrated["integrations"]["toolsOnPath"], json!(true));
        assert_eq!(migrated["editor"]["defaultMarkdownView"], json!("source"));
        assert!(migrated["editor"].get("markdownPreview").is_none());
        assert_eq!(migrated["editor"]["fontSize"], json!(14));
    }

    #[test]
    fn managed() {
        let s = json!({
            "plugins": { "autosuggestions": false },
            "aliases": { "gs": "git status", "bad name": "x" },
            "env": { "EDITOR": "vim", "1X": "no" },
            "path": ["/opt/bin"],
            "offerInstall": false
        });
        let z = managed_shell(&s, true);
        assert!(z.contains("BYNDERY_PLUGINS_OFF='autosuggestions'"));
        assert!(z.contains("alias gs='git status'"));
        assert!(!z.contains("bad name"));
        assert!(z.contains("export EDITOR='vim'"));
        assert!(!z.contains("1X"));
        assert!(z.contains("BYNDERY_OFFER_INSTALL=0"));
        let b = managed_shell(&s, false);
        assert!(!b.contains("PLUGINS_OFF"));
    }

    #[test]
    fn atomic_save_writes_settings_and_managed_shell_only() {
        let tmp = std::env::temp_dir().join(format!("byndery-settings-{}", uuid::Uuid::new_v4()));
        let dirs = Dirs {
            data: tmp.join("data"),
            local: tmp.join("local"),
            integration: tmp.join("shell"),
            vendor: tmp.join("vendor"),
            helpers: tmp.join("helpers"),
        };
        let store = Store::new(dirs.clone());
        store.set(&["general".into(), "theme".into()], json!("dark"));
        assert!(store.file().is_file());
        assert!(dirs.managed_zsh().is_file());
        assert!(dirs.managed_sh().is_file());
        // No routing file should ever be created.
        assert!(!dirs.data.join("shell").join("routing").exists());
        // Ensure no leftover .tmp files exist.
        let leftover_tmps: Vec<_> = std::fs::read_dir(&dirs.data)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmps.is_empty());

        let reloaded = Store::new(dirs);
        assert!(reloaded.read());
        assert_eq!(reloaded.get()["general"]["theme"], json!("dark"));
        let _ = std::fs::remove_dir_all(tmp);
    }

    #[test]
    fn windows_terminal_import_parser() {
        let wt_jsonc = r##"{
            // Windows Terminal config
            "defaultProfile": "{574e775e-4f2a-5b96-ac1e-a2962a402336}",
            "profiles": {
                "list": [
                    { "guid": "{574e775e-4f2a-5b96-ac1e-a2962a402336}", "name": "PowerShell" },
                ],
            },
            "schemes": [
                {
                    "name": "My Night",
                    "background": "#101218",
                    "foreground": "#e0e4ee",
                    "purple": "#aa66dd",
                    "brightPurple": "#cc88ff", // trailing comma + comment
                },
                {
                    "name": "Paper Day",
                    "background": "#fafafa",
                    "foreground": "#222222"
                }
            ]
        }"##;
        let res = parse_windows_terminal_settings(wt_jsonc, "C:/Users/me/settings.json").unwrap();
        assert_eq!(res["defaultProfileName"], json!("PowerShell"));
        assert_eq!(res["sourcePath"], json!("C:/Users/me/settings.json"));
        let schemes = res["schemes"].as_array().unwrap();
        assert_eq!(schemes.len(), 2);
        assert_eq!(schemes[0]["id"], json!("my-night"));
        assert_eq!(schemes[0]["appearance"], json!("dark"));
        assert_eq!(schemes[0]["palette"]["magenta"], json!("#aa66dd"));
        assert_eq!(schemes[0]["palette"]["brightMagenta"], json!("#cc88ff"));
        assert_eq!(schemes[1]["id"], json!("paper-day"));
        assert_eq!(schemes[1]["appearance"], json!("light"));
    }

    #[test]
    fn default_value_pruning_keeps_user_clean_on_toggle_and_load() {
        assert!(json_eq(&json!(1), &json!(1.0)));
        assert!(json_eq(&json!(0), &json!(0.0)));
        assert!(!json_eq(&json!(0.95), &json!(1)));

        let tmp = std::env::temp_dir().join(format!("byndery-prune-{}", uuid::Uuid::new_v4()));
        let dirs = Dirs {
            data: tmp.join("data"),
            local: tmp.join("local"),
            integration: tmp.join("shell"),
            vendor: tmp.join("vendor"),
            helpers: tmp.join("helpers"),
        };
        let store = Store::new(dirs.clone());

        // Toggle alwaysOnTop ON -> OFF leaves user completely empty.
        store.set(&["window".into(), "alwaysOnTop".into()], json!(true));
        assert_eq!(store.user(), json!({ "window": { "alwaysOnTop": true } }));
        store.set(&["window".into(), "alwaysOnTop".into()], json!(false));
        assert_eq!(store.user(), json!({}));

        // Float matches configured default for window.opacity regardless of default-settings.json tuning.
        let default_opacity = defaults()["window"]["opacity"].clone();
        store.set(&["window".into(), "opacity".into()], json!(0.73));
        assert_eq!(store.user(), json!({ "window": { "opacity": 0.73 } }));
        store.set(&["window".into(), "opacity".into()], default_opacity.clone());
        assert_eq!(store.user(), json!({}));

        // Integrations defaultIde -> custom -> "auto" prunes cleanly.
        store.set(&["integrations".into(), "defaultIde".into()], json!("vscode"));
        assert_eq!(store.user(), json!({ "integrations": { "defaultIde": "vscode" } }));
        store.set(&["integrations".into(), "defaultIde".into()], json!("auto"));
        assert_eq!(store.user(), json!({}));

        // Profile overrides prune against inherited profileDefaults and per-shell defaults.
        store.set(&["profiles".into(), "pwsh".into(), "fontSize".into()], json!(15));
        assert_eq!(store.user(), json!({ "profiles": { "pwsh": { "fontSize": 15 } } }));
        store.set(&["profiles".into(), "pwsh".into(), "fontSize".into()], json!(13));
        assert_eq!(store.user(), json!({}));

        // Explicit profileDefaults override makes equal per-profile value redundant.
        store.set(&["profiles".into(), "pwsh".into(), "fontSize".into()], json!(15));
        store.set(&["profileDefaults".into(), "fontSize".into()], json!(15));
        assert_eq!(store.user(), json!({ "profileDefaults": { "fontSize": 15 } }));
        store.set(&["profileDefaults".into(), "fontSize".into()], json!(13));
        assert_eq!(store.user(), json!({}));

        // Per-shell default colorScheme prunes when set back to shell default, but preserves explicit "byndery".
        store.set(&["profiles".into(), "pwsh".into(), "colorScheme".into()], json!("byndery"));
        assert_eq!(store.user(), json!({ "profiles": { "pwsh": { "colorScheme": "byndery" } } }));
        store.set(&["profiles".into(), "pwsh".into(), "colorScheme".into()], json!("shell-powershell"));
        assert_eq!(store.user(), json!({}));

        // Loading a legacy file with default-equal values and "companion" layout self-heals on read().
        std::fs::create_dir_all(&dirs.data).unwrap();
        std::fs::write(
            store.file(),
            format!(
                r#"{{
              "general": {{ "defaultLayout": "companion", "theme": "dark" }},
              "window": {{ "opacity": {}, "alwaysOnTop": false }},
              "integrations": {{ "defaultIde": "auto" }}
            }}"#,
                default_opacity
            ),
        )
        .unwrap();
        let reloaded = Store::new(dirs);
        assert!(reloaded.read());
        assert_eq!(reloaded.user(), json!({ "general": { "theme": "dark" } }));
        assert_eq!(reloaded.get()["general"]["defaultLayout"], json!("workspace"));

        let _ = std::fs::remove_dir_all(tmp);
    }
}
