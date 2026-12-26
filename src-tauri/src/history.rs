//! Every command with its output, folder, exit code and timing, in SQLite.
//! Search uses an FTS5 index with the trigram tokenizer, so any substring of
//! three characters or more matches, in any script. Records are always redacted
//! server-side (`crate::redact::redact`) in addition to renderer-side redaction
//! and capping (`src/shared/history.ts`). The schema is backwards-compatible
//! with 0.0.1 and migrates existing databases cleanly.

use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Mutex;

const MAX_ROWS: i64 = 100_000;
const OUTPUT_BUDGET: i64 = 512 * 1024 * 1024;
const MAX_LIMIT: i64 = 10_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub command: String,
    pub cwd: String,
    pub exit: Option<i64>,
    pub started_at: f64,
    pub duration_ms: f64,
    pub output: String,
    pub truncated: bool,
    pub shell: String,
    pub session: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    pub text: String,
    pub scope: String,
    #[serde(default)]
    pub source: Option<String>,
    pub cwd: Option<String>,
    pub session: Option<String>,
    pub root: Option<String>,
    pub failed_only: Option<bool>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub command: String,
    pub cwd: String,
    pub exit: Option<i64>,
    pub started_at: i64,
    pub duration_ms: i64,
    pub session: String,
    pub host: String,
    pub shell: String,
    pub preview: String,
    pub output_bytes: i64,
    #[serde(rename = "outputTruncated")]
    pub output_truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryOutput {
    pub text: String,
    pub truncated: bool,
}

pub struct History {
    path: PathBuf,
    db: Mutex<Option<Connection>>,
    since_check: Mutex<u32>,
    host: String,
}

const SCHEMA: &str = "
    pragma busy_timeout = 5000;
    pragma journal_mode = wal;
    pragma synchronous = normal;
    create table if not exists history (
      id integer primary key,
      uuid text not null unique,
      started_at integer not null,
      duration_ms integer not null default 0,
      exit integer,
      command text not null,
      cwd text not null default '',
      session text not null default '',
      host text not null default '',
      shell text not null default '',
      output text not null default '',
      output_truncated integer not null default 0,
      deleted_at integer
    );
    create index if not exists history_started on history(started_at);
    create index if not exists history_cwd on history(cwd);
    create virtual table if not exists history_fts using fts5(
      command, output, content='history', content_rowid='id', tokenize='trigram'
    );
    create trigger if not exists history_ai after insert on history begin
      insert into history_fts(rowid, command, output) values (new.id, new.command, new.output);
    end;
    create trigger if not exists history_ad after delete on history begin
      insert into history_fts(history_fts, rowid, command, output) values ('delete', old.id, old.command, old.output);
    end;
    create trigger if not exists history_au after update of command, output on history begin
      insert into history_fts(history_fts, rowid, command, output) values ('delete', old.id, old.command, old.output);
      insert into history_fts(rowid, command, output) values (new.id, new.command, new.output);
    end;
";

fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn prune_db(d: &Connection, max_rows: i64, output_budget: i64) -> rusqlite::Result<()> {
    let tx = d.unchecked_transaction()?;
    let rows: i64 = tx.query_row("select count(*) from history", [], |r| r.get(0))?;
    if rows > max_rows {
        tx.execute(
            "delete from history where id in (select id from history order by started_at asc, id asc limit ?1)",
            [rows - max_rows],
        )?;
    }
    let mut total: i64 = tx.query_row("select coalesce(sum(length(output)), 0) from history", [], |r| r.get(0))?;
    if total > output_budget {
        let old: Vec<(i64, i64)> = {
            let mut st = tx.prepare("select id, length(output) from history where output != '' order by started_at asc, id asc")?;
            let mapped = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.flatten().collect();
            mapped
        };
        let target = output_budget * 9 / 10;
        for (id, len) in old {
            if total <= target {
                break;
            }
            tx.execute("update history set output = '', output_truncated = 1 where id = ?1", [id])?;
            total -= len;
        }
    }
    tx.commit()
}

fn migrate_v2(conn: &Connection) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    // 1. Heal synthetic 1970 timestamps written by earlier undated imports.
    tx.execute(
        "update history set started_at = 0 where session = 'imported' and started_at > 0 and started_at < 100000000000",
        [],
    )?;
    // 2. Delete imported entries that fail `should_remember` (e.g. pure comment pastes).
    let to_delete: Vec<i64> = {
        let mut st = tx.prepare("select id, command from history where session = 'imported'")?;
        let mapped = st
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .filter_map(|res| res.ok())
            .filter(|(_, cmd)| !should_remember(cmd))
            .map(|(id, _)| id)
            .collect();
        mapped
    };
    for id in to_delete {
        tx.execute("delete from history where id = ?1", [id])?;
    }
    // 3. Re-redact existing command and output values using expanded secret patterns.
    //    The `history_au` trigger updates `history_fts` automatically.
    let to_redact: Vec<(i64, String, String)> = {
        let mut st = tx.prepare("select id, command, output from history")?;
        let mapped = st
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .filter_map(|res| res.ok())
            .filter_map(|(id, cmd, out)| {
                let r_cmd = crate::redact::redact(&cmd);
                let r_out = crate::redact::redact(&out);
                if r_cmd != cmd || r_out != out {
                    Some((id, r_cmd, r_out))
                } else {
                    None
                }
            })
            .collect();
        mapped
    };
    for (id, cmd, out) in to_redact {
        tx.execute(
            "update history set command = ?1, output = ?2 where id = ?3",
            params![cmd, out, id],
        )?;
    }
    // 4. Mark v2 migration complete.
    tx.pragma_update(None, "user_version", 2)?;
    tx.commit()
}

fn row_to_entry(r: &rusqlite::Row<'_>) -> rusqlite::Result<HistoryEntry> {
    let head: String = r.get(9)?;
    let preview = head.lines().find(|l| !l.trim().is_empty()).unwrap_or("").to_string();
    Ok(HistoryEntry {
        id: r.get(0)?,
        command: r.get(1)?,
        cwd: r.get(2)?,
        exit: r.get(3)?,
        started_at: r.get(4)?,
        duration_ms: r.get(5)?,
        session: r.get(6)?,
        host: r.get(7)?,
        shell: r.get(8)?,
        preview,
        output_bytes: r.get(10)?,
        output_truncated: r.get::<_, i64>(11)? != 0,
    })
}

impl History {
    pub fn new(path: PathBuf) -> History {
        History {
            path,
            db: Mutex::new(None),
            since_check: Mutex::new(0),
            host: gethostname::gethostname().to_string_lossy().into_owned(),
        }
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
        let mut g = self.db.lock().unwrap();
        if g.is_none() {
            let fresh = !self.path.exists();
            if let Some(parent) = self.path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let conn = Connection::open(&self.path).map_err(|e| e.to_string())?;
            let _ = conn.busy_timeout(std::time::Duration::from_millis(5000));
            // Detect databases created before `history_au` existed so we can rebuild `history_fts`
            // and repair any index entries desynced by earlier output-budget UPDATEs.
            let had_fts: bool = conn
                .query_row("select 1 from sqlite_master where type = 'table' and name = 'history_fts'", [], |_| Ok(true))
                .unwrap_or(false);
            let had_au: bool = conn
                .query_row("select 1 from sqlite_master where type = 'trigger' and name = 'history_au'", [], |_| Ok(true))
                .unwrap_or(false);
            conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
            if had_fts && !had_au {
                conn.execute("insert into history_fts(history_fts) values ('rebuild')", [])
                    .map_err(|e| e.to_string())?;
            }
            if fresh {
                import_shell_history(&conn, &self.host);
                conn.pragma_update(None, "user_version", 2)
                    .map_err(|e| e.to_string())?;
            } else {
                let uv: i64 = conn
                    .pragma_query_value(None, "user_version", |r| r.get(0))
                    .unwrap_or(0);
                if uv < 2 {
                    migrate_v2(&conn).map_err(|e| e.to_string())?;
                }
            }
            *g = Some(conn);
        }
        f(g.as_ref().unwrap()).map_err(|e| e.to_string())
    }

    #[allow(dead_code)]
    pub fn record(&self, r: Record) -> Result<(), String> {
        self.record_with_budget(r, None)
    }

    pub fn record_with_budget(&self, r: Record, max_output_mb: Option<u64>) -> Result<(), String> {
        if !should_remember(&r.command) {
            return Ok(());
        }
        let host = self.host.clone();
        // Always redact server-side rather than relying solely on the renderer.
        let command = crate::redact::redact(r.command.trim());
        let output = crate::redact::redact(&r.output);
        let cwd = if r.cwd.trim().is_empty() {
            String::new()
        } else {
            crate::paths::normalize(&r.cwd)
        };
        let budget_bytes = max_output_mb
            .map(|mb| (mb.clamp(1, 16_384) as i64) * 1024 * 1024)
            .unwrap_or(OUTPUT_BUDGET);
        self.with(|d| {
            d.execute(
                "insert into history (uuid, started_at, duration_ms, exit, command, cwd, session, host, shell, output, output_truncated)
                 values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    uuid(),
                    r.started_at as i64,
                    r.duration_ms.max(0.0).round() as i64,
                    r.exit,
                    command,
                    cwd,
                    r.session,
                    host,
                    r.shell,
                    output,
                    r.truncated as i64
                ],
            )
            .map(|_| ())
        })?;
        let mut n = self.since_check.lock().unwrap();
        *n += 1;
        if *n < 200 {
            return Ok(());
        }
        *n = 0;
        self.with(|d| prune_db(d, MAX_ROWS, budget_bytes))
    }

    pub fn get(&self, id: i64) -> Result<Option<HistoryEntry>, String> {
        self.with(|d| {
            let r = d.query_row(
                "select h.id, h.command, h.cwd, h.exit, h.started_at, h.duration_ms,
                        h.session, h.host, h.shell, substr(h.output, 1, 300), length(h.output),
                        h.output_truncated
                 from history h where h.id = ?1 and h.deleted_at is null",
                [id],
                row_to_entry,
            );
            match r {
                Ok(entry) => Ok(Some(entry)),
                Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
                Err(e) => Err(e),
            }
        })
    }

    pub fn search(&self, q: Query) -> Result<Vec<HistoryEntry>, String> {
        let limit = q.limit.unwrap_or(200).clamp(0, MAX_LIMIT) as usize;
        if limit == 0 {
            return Ok(Vec::new());
        }
        let escape = |s: &str| s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
        let text = q.text.replace('\0', "").trim().to_string();
        let dedup_by_command = text.is_empty();
        let mut wh = vec!["h.deleted_at is null".to_string()];
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        let mut from = "history h";
        if text.chars().count() >= 3 {
            from = "history_fts f join history h on h.id = f.rowid";
            wh.push("history_fts match ?".into());
            args.push(format!("\"{}\"", text.replace('"', "\"\"")).into());
        } else if !text.is_empty() {
            wh.push("h.command like ? escape '\\'".into());
            args.push(format!("%{}%", escape(&text)).into());
        }
        match (q.scope.as_str(), &q.root, &q.cwd, &q.session) {
            ("workspace", Some(root), _, _) if !root.is_empty() => {
                let norm_root = crate::paths::normalize(root);
                if cfg!(windows) {
                    wh.push("(h.cwd = ? collate nocase or h.cwd like ? escape '\\')".into());
                } else {
                    wh.push("(h.cwd = ? or h.cwd like ? escape '\\')".into());
                }
                let prefix = if norm_root.ends_with('/') {
                    format!("{}%", escape(&norm_root))
                } else {
                    format!("{}/%", escape(&norm_root))
                };
                args.push(norm_root.into());
                args.push(prefix.into());
            }
            ("folder", _, Some(cwd), _) if !cwd.is_empty() => {
                let norm_cwd = crate::paths::normalize(cwd);
                if cfg!(windows) {
                    wh.push("h.cwd = ? collate nocase".into());
                } else {
                    wh.push("h.cwd = ?".into());
                }
                args.push(norm_cwd.into());
            }
            ("session", _, _, Some(s)) if !s.is_empty() => {
                wh.push("h.session = ?".into());
                args.push(s.clone().into());
            }
            _ => {}
        }
        match q.source.as_deref() {
            Some("recorded") => wh.push("h.session != 'imported'".into()),
            Some("imported") => wh.push("h.session = 'imported'".into()),
            _ => {}
        }
        if q.failed_only.unwrap_or(false) {
            wh.push("h.exit is not null and h.exit != 0".into());
        }

        // When deduplicating identical commands, stream from the cursor without a premature SQL
        // LIMIT so repeated commands (e.g. 200 runs of `ls`) never starve distinct results.
        let sql = if dedup_by_command {
            format!(
                "select h.id, h.command, h.cwd, h.exit, h.started_at, h.duration_ms,
                        h.session, h.host, h.shell, substr(h.output, 1, 300), length(h.output),
                        h.output_truncated
                 from {from} where {} order by h.started_at desc, h.id desc",
                wh.join(" and ")
            )
        } else {
            args.push((limit as i64).into());
            format!(
                "select h.id, h.command, h.cwd, h.exit, h.started_at, h.duration_ms,
                        h.session, h.host, h.shell, substr(h.output, 1, 300), length(h.output),
                        h.output_truncated
                 from {from} where {} order by h.started_at desc, h.id desc limit ?",
                wh.join(" and ")
            )
        };

        self.with(|d| {
            let mut st = d.prepare(&sql)?;
            let mut rows = st.query(params_from_iter(args.iter()))?;
            let mut seen: HashSet<String> = HashSet::new();
            let mut out = Vec::with_capacity(limit.min(256));
            while let Some(r) = rows.next()? {
                let command: String = r.get(1)?;
                if dedup_by_command && !seen.insert(command.clone()) {
                    continue;
                }
                let head: String = r.get(9)?;
                let preview = head.lines().find(|l| !l.trim().is_empty()).unwrap_or("").to_string();
                out.push(HistoryEntry {
                    id: r.get(0)?,
                    command,
                    cwd: r.get(2)?,
                    exit: r.get(3)?,
                    started_at: r.get(4)?,
                    duration_ms: r.get(5)?,
                    session: r.get(6)?,
                    host: r.get(7)?,
                    shell: r.get(8)?,
                    preview,
                    output_bytes: r.get(10)?,
                    output_truncated: r.get::<_, i64>(11)? != 0,
                });
                if out.len() >= limit {
                    break;
                }
            }
            Ok(out)
        })
    }

    pub fn output(&self, id: i64) -> Result<Option<HistoryOutput>, String> {
        self.with(|d| {
            let r = d.query_row(
                "select output, output_truncated from history where id = ?1",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            );
            Ok(match r {
                Ok((text, t)) => Some(HistoryOutput { text, truncated: t != 0 }),
                Err(_) => None,
            })
        })
    }

    pub fn remove(&self, id: i64) -> Result<(), String> {
        self.with(|d| d.execute("delete from history where id = ?1", [id]).map(|_| ()))
    }

    pub fn clear(&self) -> Result<(), String> {
        self.with(|d| d.execute_batch("delete from history; vacuum;"))
    }
}

fn is_comment_only_line(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() || t.starts_with('#') || t.starts_with("::") {
        return true;
    }
    if t.len() >= 3 && t.as_bytes()[..3].eq_ignore_ascii_case(b"rem") {
        let rest = &t[3..];
        return rest.is_empty() || rest.starts_with(char::is_whitespace);
    }
    false
}

/// Commands not worth remembering: empty ones, leading-space ones, and pure comment pastes.
fn should_remember(c: &str) -> bool {
    if c.trim().is_empty() || c.starts_with(char::is_whitespace) {
        return false;
    }
    c.lines().any(|l| !is_comment_only_line(l))
}

/// Extended zsh history: ": 1731130000:0;command", with backslash-newline continuations
/// (supporting both LF and CRLF line endings).
pub fn parse_zsh_history(text: &str) -> Vec<(i64, i64, String)> {
    let normalized = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let text = normalized.replace("\\\n", "\n");
    let mut rows: Vec<(i64, i64, String)> = Vec::new();
    for line in text.split('\n') {
        let parsed = line.strip_prefix(": ").and_then(|rest| {
            let (ts, rest) = rest.split_once(':')?;
            let (dur, cmd) = rest.split_once(';')?;
            Some((ts.parse::<i64>().ok()? * 1000, dur.parse::<i64>().ok()? * 1000, cmd.to_string()))
        });
        match parsed {
            Some(r) => rows.push(r),
            // A continuation line of the previous command.
            None => {
                if let Some(last) = rows.last_mut() {
                    last.2.push('\n');
                    last.2.push_str(line);
                }
            }
        }
    }
    for r in rows.iter_mut() {
        r.2 = r.2.trim_end_matches('\n').to_string();
    }
    if rows.is_empty() {
        return text
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| (0, 0, l.to_string()))
            .collect();
    }
    rows
}

/// PowerShell PSReadLine `ConsoleHost_history.txt`: one command per line, with multi-line
/// commands escaped using a trailing backtick before the newline.
pub fn parse_psreadline_history(text: &str) -> Vec<(i64, i64, String)> {
    let normalized = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let mut rows: Vec<(i64, i64, String)> = Vec::new();
    let mut current: Option<String> = None;

    for line in normalized.split('\n') {
        let trailing_backticks = line.chars().rev().take_while(|&c| c == '`').count();
        let continues = trailing_backticks % 2 == 1;
        let piece = if continues { &line[..line.len() - 1] } else { line };

        match &mut current {
            Some(buf) => {
                buf.push('\n');
                buf.push_str(piece);
            }
            None => {
                if continues || !piece.trim().is_empty() {
                    current = Some(piece.to_string());
                }
            }
        }

        if !continues {
            if let Some(cmd) = current.take() {
                if !cmd.trim().is_empty() {
                    rows.push((0, 0, cmd));
                }
            }
        }
    }
    if let Some(cmd) = current.take() {
        if !cmd.trim().is_empty() {
            rows.push((0, 0, cmd));
        }
    }
    rows
}

fn psreadline_history_path() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(dirs::config_dir)
            .map(|d| {
                d.join("Microsoft")
                    .join("Windows")
                    .join("PowerShell")
                    .join("PSReadLine")
                    .join("ConsoleHost_history.txt")
            })
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| dirs::home_dir().map(|h| h.join(".local").join("share")))
            .map(|d| d.join("powershell").join("PSReadLine").join("ConsoleHost_history.txt"))
    }
}

/// On first run, earlier commands come in from zsh, bash, and PowerShell PSReadLine history files.
fn import_shell_history(d: &Connection, host: &str) {
    let home = dirs::home_dir().unwrap_or_default();
    let histfile = std::env::var("HISTFILE").ok().map(|h| {
        let b = h.as_bytes();
        if b.len() > 2 && b[0] == b'/' && b[2] == b'/' && b[1].is_ascii_alphabetic() {
            format!("{}:{}", (b[1] as char).to_ascii_uppercase(), &h[2..])
        } else {
            h
        }
    });
    let mut rows: Vec<(i64, i64, String, &'static str)> = Vec::new();
    let zsh = histfile.clone().map(PathBuf::from).unwrap_or_else(|| home.join(".zsh_history"));
    if let Ok(bytes) = std::fs::read(&zsh) {
        rows.extend(
            parse_zsh_history(&String::from_utf8_lossy(&bytes))
                .into_iter()
                .map(|(at, dur, cmd)| (at, dur, cmd, "zsh")),
        );
    }
    if histfile.is_none() {
        if let Ok(bytes) = std::fs::read(home.join(".bash_history")) {
            let text = String::from_utf8_lossy(&bytes);
            let mut at = 0i64;
            for line in text.lines() {
                if let Some(ts) = line.strip_prefix('#').filter(|t| t.len() >= 9 && t.chars().all(|c| c.is_ascii_digit())) {
                    at = ts.parse::<i64>().unwrap_or(0) * 1000;
                } else if !line.trim().is_empty() {
                    rows.push((at, 0, line.to_string(), "bash"));
                }
            }
        }
        if let Some(ps_path) = psreadline_history_path() {
            if let Ok(bytes) = std::fs::read(&ps_path) {
                rows.extend(
                    parse_psreadline_history(&String::from_utf8_lossy(&bytes))
                        .into_iter()
                        .map(|(at, dur, cmd)| (at, dur, cmd, "pwsh")),
                );
            }
        }
    }
    if rows.is_empty() {
        return;
    }
    let _ = d.execute_batch("begin");
    for (at, dur, cmd, shell) in &rows {
        if !should_remember(cmd) {
            continue;
        }
        // Commands imported from files have not been through the renderer's redaction.
        // Undated imports keep `started_at = 0`; insertion order preserves recency via `id DESC`.
        let cmd = crate::redact::redact(cmd.trim());
        let _ = d.execute(
            "insert into history (uuid, started_at, duration_ms, exit, command, cwd, session, host, shell, output, output_truncated)
             values (?1, ?2, ?3, null, ?4, '', 'imported', ?5, ?6, '', 0)",
            params![uuid(), *at, dur, cmd, host, shell],
        );
    }
    let _ = d.execute_batch("commit");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_history() -> (PathBuf, History) {
        let dir = std::env::temp_dir().join(format!("byndery-hist-{}", uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("h.db");
        // Pre-create schema so tests do not pull in the developer machine's shell history.
        Connection::open(&path).unwrap().execute_batch(SCHEMA).unwrap();
        let h = History {
            path,
            db: Mutex::new(None),
            since_check: Mutex::new(0),
            host: "t".into(),
        };
        (dir, h)
    }

    fn mk_rec(c: &str, o: &str, at: f64) -> Record {
        Record {
            command: c.into(),
            cwd: "C:/w".into(),
            exit: Some(0),
            started_at: at,
            duration_ms: 5.0,
            output: o.into(),
            truncated: false,
            shell: "zsh".into(),
            session: "s".into(),
        }
    }

    fn mk_query(t: &str, limit: Option<i64>) -> Query {
        Query {
            text: t.into(),
            scope: "all".into(),
            source: None,
            cwd: None,
            session: None,
            root: None,
            failed_only: None,
            limit,
        }
    }

    #[test]
    fn zsh_extended() {
        let rows = parse_zsh_history(": 100:2;ls -la\n: 200:0;echo a\\\nb\n: 300:0;pwd\n");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0], (100_000, 2000, "ls -la".to_string()));
        assert_eq!(rows[1].2, "echo a\nb");
        let plain = parse_zsh_history("ls\npwd\n");
        assert_eq!(plain.len(), 2);

        // CRLF line endings and `\\\r\n` continuations with BOM
        let crlf = parse_zsh_history("\u{feff}: 100:2;ls -la\r\n: 200:0;echo a\\\r\nb\r\n: 300:0;pwd\r\n");
        assert_eq!(crlf.len(), 3);
        assert_eq!(crlf[0], (100_000, 2000, "ls -la".to_string()));
        assert_eq!(crlf[1], (200_000, 0, "echo a\nb".to_string()));
        assert_eq!(crlf[2], (300_000, 0, "pwd".to_string()));
    }

    #[test]
    fn psreadline_import() {
        let raw = "\u{feff}Get-ChildItem -Force\r\nGet-Process `\r\n| Sort-Object CPU\r\necho literal``\r\n\r\npwd /tmp\r\n";
        let rows = parse_psreadline_history(raw);
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0].2, "Get-ChildItem -Force");
        assert_eq!(rows[1].2, "Get-Process \n| Sort-Object CPU");
        assert_eq!(rows[2].2, "echo literal``");
        assert_eq!(rows[3].2, "pwd /tmp");
    }

    #[test]
    fn fts_trigram_search() {
        let (dir, h) = temp_history();
        h.record(mk_rec("Get-Date", "2026年十一月13日", 1.0)).unwrap();
        h.record(mk_rec("ls", "a.txt", 2.0)).unwrap();
        let found = h.search(mk_query("十一月", None)).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].command, "Get-Date");
        assert_eq!(h.search(mk_query("", None)).unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn fts_survives_output_pruning_and_delete() {
        let (dir, h) = temp_history();
        h.record(mk_rec("cmd-old", &"alpha_unique_payload_".repeat(20), 1.0)).unwrap();
        h.record(mk_rec("cmd-new", &"beta_unique_payload_".repeat(20), 2.0)).unwrap();

        // Trigger output pruning with a tight budget so `cmd-old` has its output cleared via UPDATE.
        h.with(|d| prune_db(d, 100, 500)).unwrap();

        // Old output must no longer match FTS5, and the row's output is truncated.
        assert!(h.search(mk_query("alpha_unique", None)).unwrap().is_empty());
        assert_eq!(h.search(mk_query("beta_unique", None)).unwrap().len(), 1);

        let all = h.search(mk_query("", None)).unwrap();
        let old_id = all.iter().find(|e| e.command == "cmd-old").unwrap().id;
        assert_eq!(h.output(old_id).unwrap(), Some(HistoryOutput { text: String::new(), truncated: true }));

        // Deleting the pruned row previously threw SQLITE_CORRUPT_VTAB because FTS5 was desynced.
        h.remove(old_id).unwrap();

        // Verify FTS5 internal integrity check passes without error.
        h.with(|d| d.execute("insert into history_fts(history_fts) values ('integrity-check')", [])).unwrap();
        assert_eq!(h.search(mk_query("cmd-old", None)).unwrap().len(), 0);
        assert_eq!(h.search(mk_query("cmd-new", None)).unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn fts_migrates_legacy_db_without_au_trigger() {
        let dir = std::env::temp_dir().join(format!("byndery-hist-mig-{}", uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("h.db");
        {
            // Simulate a 0.0.1 database lacking `history_au` that already ran an output-pruning UPDATE.
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "create table history (
                    id integer primary key, uuid text not null unique, started_at integer not null,
                    duration_ms integer not null default 0, exit integer, command text not null,
                    cwd text not null default '', session text not null default '',
                    host text not null default '', shell text not null default '',
                    output text not null default '', output_truncated integer not null default 0,
                    deleted_at integer
                );
                create virtual table history_fts using fts5(
                    command, output, content='history', content_rowid='id', tokenize='trigram'
                );
                create trigger history_ai after insert on history begin
                    insert into history_fts(rowid, command, output) values (new.id, new.command, new.output);
                end;
                create trigger history_ad after delete on history begin
                    insert into history_fts(history_fts, rowid, command, output) values ('delete', old.id, old.command, old.output);
                end;
                insert into history (uuid, started_at, command, output) values ('u1', 1, 'legacy-cmd', 'stale_output_text');
                update history set output = '', output_truncated = 1 where uuid = 'u1';",
            )
            .unwrap();
        }

        let h = History::new(path);
        let rows = h.search(mk_query("", None)).unwrap();
        assert_eq!(rows.len(), 1);
        // Deleting the legacy pruned row must succeed because opening migrated & rebuilt FTS5.
        h.remove(rows[0].id).unwrap();
        h.with(|d| d.execute("insert into history_fts(history_fts) values ('integrity-check')", [])).unwrap();

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn dedup_pagination_returns_full_limit() {
        let (dir, h) = temp_history();
        // Record 5 distinct older commands, then 40 identical recent `ls` runs.
        for i in 1..=5 {
            h.record(mk_rec(&format!("cmd-{i}"), "", i as f64)).unwrap();
        }
        for i in 10..50 {
            h.record(mk_rec("ls", "", i as f64)).unwrap();
        }
        // Asking for limit=5 must return 5 distinct commands (not just `ls`!).
        let found = h.search(mk_query("", Some(5))).unwrap();
        assert_eq!(found.len(), 5);
        assert_eq!(found[0].command, "ls");
        assert_eq!(found[1].command, "cmd-5");
        assert_eq!(found[2].command, "cmd-4");
        assert_eq!(found[3].command, "cmd-3");
        assert_eq!(found[4].command, "cmd-2");

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn record_redacts_secrets_server_side_and_fts_strips_nul() {
        let (dir, h) = temp_history();
        h.record(mk_rec(
            "curl -H \"Authorization: Bearer super_secret_token_999\" https://example.com",
            "returned token=secret_value_abc123",
            1.0,
        ))
        .unwrap();
        let found = h.search(mk_query("curl", None)).unwrap();
        assert_eq!(found.len(), 1);
        assert!(!found[0].command.contains("super_secret_token_999"));
        assert!(found[0].command.contains("Authorization: Bearer "));
        assert!(found[0].command.contains(crate::redact::REDACTED));
        let out = h.output(found[0].id).unwrap().unwrap();
        assert!(!out.text.contains("secret_value_abc123"));
        assert!(out.text.contains(crate::redact::REDACTED));

        // Searching with embedded NUL bytes must not cause an FTS5 syntax error.
        let nul_found = h.search(mk_query("cur\0l", None)).unwrap();
        assert_eq!(nul_found.len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_cwd_scope_filtering_is_case_insensitive() {
        let (dir, h) = temp_history();
        let mut r1 = mk_rec("cargo test", "", 1.0);
        r1.cwd = "C:/Users/Dev/Repo".into();
        let mut r2 = mk_rec("git status", "", 2.0);
        r2.cwd = "C:/Users/Dev/Repo/SubDir".into();
        h.record(r1).unwrap();
        h.record(r2).unwrap();

        let ws = h
            .search(Query {
                text: String::new(),
                scope: "workspace".into(),
                source: None,
                cwd: None,
                session: None,
                root: Some(r"c:\users\dev\repo".into()),
                failed_only: None,
                limit: Some(10),
            })
            .unwrap();
        assert_eq!(ws.len(), 2);

        let folder = h
            .search(Query {
                text: String::new(),
                scope: "folder".into(),
                source: None,
                cwd: Some("C:/USERS/DEV/REPO".into()),
                session: None,
                root: None,
                failed_only: None,
                limit: Some(10),
            })
            .unwrap();
        assert_eq!(folder.len(), 1);
        assert_eq!(folder[0].command, "cargo test");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn comment_filtering_rejects_pure_comments_and_keeps_mixed_multiline() {
        assert!(!should_remember(""));
        assert!(!should_remember("   "));
        assert!(!should_remember(" ls"));
        assert!(!should_remember("# On your local machine:"));
        assert!(!should_remember("# line 1\n# line 2\n"));
        assert!(!should_remember(":: batch comment"));
        assert!(!should_remember("REM batch comment"));
        assert!(!should_remember("rem"));
        assert!(!should_remember("Rem\tindented"));
        // Executable commands starting with `rem` as prefix (e.g. `remove-item`) MUST be kept.
        assert!(should_remember("Remove-Item foo.txt"));
        assert!(should_remember("remark README.md"));
        // Multi-line command with comment header + executable line MUST be kept.
        assert!(should_remember("# build step\ncargo build --release"));
        assert!(should_remember(":: setup\necho ok"));
    }

    #[test]
    fn v2_migration_heals_1970_timestamps_deletes_comments_and_redacts_secrets() {
        let dir = std::env::temp_dir().join(format!("byndery-hist-v2-{}", uuid()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("h.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(SCHEMA).unwrap();
            // Seed legacy v0/v1 rows:
            // 1. Imported row with synthetic 1970 timestamp (`started_at = 42`)
            conn.execute(
                "insert into history (uuid, started_at, duration_ms, exit, command, cwd, session, host, shell, output, output_truncated)
                 values ('u-1970', 42, 0, null, 'git pull', '', 'imported', 'h', 'pwsh', '', 0)",
                [],
            )
            .unwrap();
            // 2. Imported row with valid modern timestamp (must remain untouched)
            let real_ts: i64 = 1_740_000_000_000;
            conn.execute(
                "insert into history (uuid, started_at, duration_ms, exit, command, cwd, session, host, shell, output, output_truncated)
                 values ('u-real', ?1, 0, null, 'cargo check', '', 'imported', 'h', 'zsh', '', 0)",
                [real_ts],
            )
            .unwrap();
            // 3. Imported pure-comment paste (must be deleted)
            conn.execute(
                "insert into history (uuid, started_at, duration_ms, exit, command, cwd, session, host, shell, output, output_truncated)
                 values ('u-cmt', 7, 0, null, '# On your local machine:', '', 'imported', 'h', 'pwsh', '', 0)",
                [],
            )
            .unwrap();
            // 4. Previously recorded command + output with sshpass & inline URL password (must be retroactively redacted)
            conn.execute(
                "insert into history (uuid, started_at, duration_ms, exit, command, cwd, session, host, shell, output, output_truncated)
                 values ('u-sec', ?1, 150, 0, 'sshpass -p hunter2 ssh deploy@srv', 'C:/app', 's1', 'h', 'bash', 'connected https://admin:topsecret@db.local/app', 0)",
                [real_ts + 1000],
            )
            .unwrap();
        }

        let h = History::new(path);
        let all = h.search(mk_query("", Some(50))).unwrap();
        assert_eq!(all.len(), 3, "pure comment import should be removed");

        // 1970 synthetic timestamp healed to 0; real timestamp preserved.
        let healed = all.iter().find(|e| e.command == "git pull").unwrap();
        assert_eq!(healed.started_at, 0);
        assert_eq!(healed.shell, "pwsh");
        let real = all.iter().find(|e| e.command == "cargo check").unwrap();
        assert_eq!(real.started_at, 1_740_000_000_000);

        // Retroactive redaction updated both command and output (and FTS index).
        let sec = all.iter().find(|e| e.command.starts_with("sshpass")).unwrap();
        assert!(!sec.command.contains("hunter2"));
        assert!(sec.command.contains(crate::redact::REDACTED));
        let sec_out = h.output(sec.id).unwrap().unwrap();
        assert!(!sec_out.text.contains("topsecret"));
        assert!(sec_out.text.contains("https://admin:"));
        assert!(sec_out.text.contains(crate::redact::REDACTED));

        // FTS5 no longer matches old plaintext secrets and passes integrity-check.
        assert!(h.search(mk_query("hunter2", None)).unwrap().is_empty());
        assert!(h.search(mk_query("topsecret", None)).unwrap().is_empty());
        h.with(|d| d.execute("insert into history_fts(history_fts) values ('integrity-check')", []))
            .unwrap();

        // user_version is now 2.
        let uv: i64 = h
            .with(|d| d.pragma_query_value(None, "user_version", |r| r.get(0)))
            .unwrap();
        assert_eq!(uv, 2);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn get_by_id_source_filter_and_metadata_fields() {
        let (dir, h) = temp_history();
        let mut r1 = mk_rec("cargo test", "ok", 1_750_000_000_000.0);
        r1.shell = "pwsh".into();
        r1.truncated = true;
        h.record(r1).unwrap();

        // Insert an imported row directly to test source filtering.
        h.with(|d| {
            d.execute(
                "insert into history (uuid, started_at, duration_ms, exit, command, cwd, session, host, shell, output, output_truncated)
                 values ('u-imp', 0, 0, null, 'docker ps', '', 'imported', 't', 'zsh', '', 0)",
                [],
            )
        })
        .unwrap();

        let recorded_only = h
            .search(Query {
                source: Some("recorded".into()),
                ..mk_query("", Some(20))
            })
            .unwrap();
        assert_eq!(recorded_only.len(), 1);
        assert_eq!(recorded_only[0].command, "cargo test");
        assert_eq!(recorded_only[0].shell, "pwsh");
        assert!(recorded_only[0].output_truncated);

        let imported_only = h
            .search(Query {
                source: Some("imported".into()),
                ..mk_query("", Some(20))
            })
            .unwrap();
        assert_eq!(imported_only.len(), 1);
        assert_eq!(imported_only[0].command, "docker ps");
        assert_eq!(imported_only[0].shell, "zsh");
        assert!(!imported_only[0].output_truncated);

        let all = h
            .search(Query {
                source: Some("all".into()),
                ..mk_query("", Some(20))
            })
            .unwrap();
        assert_eq!(all.len(), 2);

        // History::get(id) returns exact metadata and None for unknown id.
        let fetched = h.get(recorded_only[0].id).unwrap().unwrap();
        assert_eq!(fetched, recorded_only[0]);
        assert_eq!(h.get(999_999).unwrap(), None);

        let _ = std::fs::remove_dir_all(dir);
    }
}
