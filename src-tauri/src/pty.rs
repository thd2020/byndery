//! Terminal sessions. Output is coalesced for 5 ms before crossing to the
//! renderer as raw binary bytes over a per-session `tauri::ipc::Channel`,
//! avoiding JSON escaping and UTF-8 re-encoding. Reading pauses while the
//! renderer has more than `HIGH_WATER` unacknowledged bytes.

use crate::shell::ShellSpec;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Emitter};

const BATCH: Duration = Duration::from_millis(5);
const HIGH_WATER: usize = 512 * 1024;
const LOW_WATER: usize = 64 * 1024;
/// Rolling per-session text tail kept for MCP `byndery_get_terminal_context`.
const TAIL_CAP: usize = 16 * 1024;

/// What a session drives: keystrokes in, size changes, and ending it.
pub trait Proc: Send + Sync {
    fn write(&self, data: &[u8]);
    fn resize(&self, cols: u16, rows: u16, pixel_width: u16, pixel_height: u16);
    fn kill(&self);
}

/// The process behind a session; empty until it starts.
pub struct Slot {
    inner: Mutex<Option<Box<dyn Proc>>>,
    pub(crate) size: Mutex<(u16, u16, u16, u16)>,
}

impl Slot {
    fn new(cols: u16, rows: u16, pixel_width: u16, pixel_height: u16) -> Arc<Slot> {
        Arc::new(Slot {
            inner: Mutex::new(None),
            size: Mutex::new((cols, rows, pixel_width, pixel_height)),
        })
    }

    pub fn fill(&self, p: Box<dyn Proc>) {
        let (c, r, pw, ph) = *self.size.lock().unwrap();
        p.resize(c, r, pw, ph);
        *self.inner.lock().unwrap() = Some(p);
    }
}

struct Session {
    owner: Option<String>,
    channel: Option<Channel<Response>>,
    slot: Arc<Slot>,
    info: Value,
    pending: Vec<u8>,
    tail: VecDeque<u8>,
    last_activity: u64,
    unacked: usize,
    exit_code: Option<i32>,
    closed: bool,
}

#[derive(Clone)]
pub struct Sessions {
    inner: Arc<(Mutex<State>, Condvar)>,
    app: AppHandle,
}

struct State {
    map: HashMap<u32, Session>,
    next: u32,
    activity_seq: u64,
    dirty: bool,
}

/// Turns bytes into text, keeping a UTF-8 sequence split across reads for the next one.
#[allow(dead_code)]
#[derive(Default)]
pub struct Utf8Stream {
    rest: Vec<u8>,
}

#[allow(dead_code)]
impl Utf8Stream {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.rest.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.rest) {
                Ok(s) => {
                    out.push_str(s);
                    self.rest.clear();
                    break;
                }
                Err(e) => {
                    let good = e.valid_up_to();
                    out.push_str(std::str::from_utf8(&self.rest[..good]).unwrap());
                    match e.error_len() {
                        Some(n) => {
                            out.push('\u{FFFD}');
                            self.rest.drain(..good + n);
                        }
                        None => {
                            self.rest.drain(..good);
                            break;
                        }
                    }
                }
            }
        }
        out
    }
}

fn push_tail(tail: &mut VecDeque<u8>, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    if bytes.len() >= TAIL_CAP {
        tail.clear();
        tail.extend(&bytes[bytes.len() - TAIL_CAP..]);
        return;
    }
    let total = tail.len() + bytes.len();
    if total > TAIL_CAP {
        tail.drain(..total - TAIL_CAP);
    }
    tail.extend(bytes);
}

fn decode_tail(tail: &VecDeque<u8>, max_chars: usize) -> String {
    if tail.is_empty() || max_chars == 0 {
        return String::new();
    }
    let mut raw = Vec::with_capacity(tail.len());
    let (a, b) = tail.as_slices();
    raw.extend_from_slice(a);
    raw.extend_from_slice(b);

    // Skip up to 3 leading UTF-8 continuation bytes if ring eviction sliced a multi-byte char.
    let mut start = 0;
    while start < raw.len() && start < 3 && (raw[start] & 0xC0) == 0x80 {
        start += 1;
    }
    let text = String::from_utf8_lossy(&raw[start..]);
    let count = text.chars().count();
    if count <= max_chars {
        text.into_owned()
    } else {
        text.chars().skip(count - max_chars).collect()
    }
}

impl Sessions {
    pub fn new(app: AppHandle) -> Sessions {
        let s = Sessions {
            inner: Arc::new((
                Mutex::new(State {
                    map: HashMap::new(),
                    next: 1,
                    activity_seq: 0,
                    dirty: false,
                }),
                Condvar::new(),
            )),
            app,
        };
        let flusher = s.clone();
        std::thread::spawn(move || flusher.flush_loop());
        s
    }

    /// Creates and spawns a new PTY session bound to `owner` and binary `channel`.
    /// When `elevated` is true and the process is not already elevated:
    /// - Windows spawns an in-place UAC ConPTY broker over a secured named pipe.
    /// - Unix wraps the shell in `sudo -E` inside the normal PTY.
    #[allow(clippy::too_many_arguments)]
    pub fn create(
        &self,
        owner: String,
        spec: &ShellSpec,
        cwd: &str,
        cols: u16,
        rows: u16,
        pixel_width: u16,
        pixel_height: u16,
        info: Value,
        extra_env: &[(String, String)],
        channel: Channel<Response>,
        elevated: bool,
    ) -> Result<Value, String> {
        let (id, slot, info) = self.add(
            Some(owner),
            Some(channel),
            info,
            cols.max(2),
            rows.max(1),
            pixel_width,
            pixel_height,
        );
        let spawn_res = if elevated && !crate::elevated_pty::is_process_elevated() {
            #[cfg(windows)]
            {
                crate::elevated_pty::spawn_windows_elevated(self, id, &slot, spec, cwd, extra_env)
            }
            #[cfg(not(windows))]
            {
                let wrapped = crate::elevated_pty::wrap_unix_sudo(spec);
                spawn(self, id, &slot, &wrapped, cwd, extra_env)
            }
        } else {
            spawn(self, id, &slot, spec, cwd, extra_env)
        };
        if let Err(e) = spawn_res {
            self.kill(id);
            return Err(e);
        }
        Ok(info)
    }

    /// Registers a session entry; `owner` and `channel` are `None` for newly handed-off consoles.
    #[allow(clippy::too_many_arguments)]
    pub fn add(
        &self,
        owner: Option<String>,
        channel: Option<Channel<Response>>,
        mut info: Value,
        cols: u16,
        rows: u16,
        pixel_width: u16,
        pixel_height: u16,
    ) -> (u32, Arc<Slot>, Value) {
        let (lock, _) = &*self.inner;
        let mut st = lock.lock().unwrap();
        let id = st.next;
        st.next += 1;
        let seq = st.activity_seq.wrapping_add(1);
        st.activity_seq = seq;
        info["id"] = Value::from(id);
        let slot = Slot::new(cols, rows, pixel_width, pixel_height);
        st.map.insert(
            id,
            Session {
                owner,
                channel,
                slot: slot.clone(),
                info: info.clone(),
                pending: Vec::new(),
                tail: VecDeque::new(),
                last_activity: seq,
                unacked: 0,
                exit_code: None,
                closed: false,
            },
        );
        (id, slot, info)
    }

    /// Non-blocking output fast path. Returns `false` only when backpressure (`unacked > HIGH_WATER`)
    /// requires the caller to wait via [`Self::output_bytes`].
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn try_output_bytes(&self, id: u32, bytes: &[u8]) -> bool {
        if bytes.is_empty() {
            return true;
        }
        let (lock, cv) = &*self.inner;
        let mut st = lock.lock().unwrap();
        let needs_wait = match st.map.get(&id) {
            Some(s) if !s.closed && s.unacked > HIGH_WATER => true,
            Some(s) if s.closed => return true,
            None => return true,
            _ => false,
        };
        if needs_wait {
            return false;
        }
        let seq = st.activity_seq.wrapping_add(1);
        st.activity_seq = seq;
        if let Some(s) = st.map.get_mut(&id) {
            s.pending.extend_from_slice(bytes);
            s.unacked += bytes.len();
            s.last_activity = seq;
            push_tail(&mut s.tail, bytes);
            if s.channel.is_some() {
                st.dirty = true;
                cv.notify_all();
            }
        }
        true
    }

    /// Raw binary output from the process. Blocks the caller while the renderer is behind.
    pub fn output_bytes(&self, id: u32, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let (lock, cv) = &*self.inner;
        let mut st = lock.lock().unwrap();
        loop {
            match st.map.get(&id) {
                Some(s) if !s.closed && s.unacked > HIGH_WATER => {
                    st = cv.wait_timeout(st, Duration::from_millis(250)).unwrap().0;
                }
                _ => break,
            }
        }
        let seq = st.activity_seq.wrapping_add(1);
        st.activity_seq = seq;
        if let Some(s) = st.map.get_mut(&id) {
            if s.closed {
                return;
            }
            s.pending.extend_from_slice(bytes);
            s.unacked += bytes.len();
            s.last_activity = seq;
            push_tail(&mut s.tail, bytes);
            if s.channel.is_some() {
                st.dirty = true;
                cv.notify_all();
            }
        }
    }

    /// Convenience UTF-8 wrapper around [`Self::output_bytes`].
    #[allow(dead_code)]
    pub fn output(&self, id: u32, text: &str) {
        self.output_bytes(id, text.as_bytes());
    }

    pub fn exited(&self, id: u32, code: i32) {
        self.flush_one(id);
        let (lock, cv) = &*self.inner;
        let mut st = lock.lock().unwrap();
        let Some(s) = st.map.get_mut(&id) else { return };
        s.closed = true;
        match s.owner.clone() {
            // Kept until a window attaches, so its tab can show early output and exit code.
            None => {
                s.exit_code = Some(code);
                cv.notify_all();
            }
            Some(label) => {
                st.map.remove(&id);
                cv.notify_all();
                drop(st);
                let _ = self.app.emit_to(label.as_str(), "term:exit", (id, code));
            }
        }
    }

    pub fn ack(&self, id: u32, bytes: usize) {
        let (lock, cv) = &*self.inner;
        let mut st = lock.lock().unwrap();
        if let Some(s) = st.map.get_mut(&id) {
            s.unacked = s.unacked.saturating_sub(bytes);
            if s.unacked < LOW_WATER {
                cv.notify_all();
            }
        }
    }

    pub fn write(&self, id: u32, data: &str) {
        if let Some(slot) = self.slot(id) {
            if let Some(p) = slot.inner.lock().unwrap().as_ref() {
                p.write(data.as_bytes());
            }
        }
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16, pixel_width: u16, pixel_height: u16) {
        if cols < 2 || rows < 1 {
            return;
        }
        if let Some(slot) = self.slot(id) {
            *slot.size.lock().unwrap() = (cols, rows, pixel_width, pixel_height);
            if let Some(p) = slot.inner.lock().unwrap().as_ref() {
                p.resize(cols, rows, pixel_width, pixel_height);
            }
        }
    }

    pub fn kill(&self, id: u32) {
        let (lock, cv) = &*self.inner;
        let slot = {
            let mut st = lock.lock().unwrap();
            if let Some(s) = st.map.get_mut(&id) {
                s.closed = true;
            }
            let s = st.map.remove(&id);
            cv.notify_all();
            s.map(|s| s.slot)
        };
        if let Some(slot) = slot {
            if let Some(p) = slot.inner.lock().unwrap().as_ref() {
                p.kill();
            }
        }
    }

    /// Terminates every session owned by window `label`.
    pub fn kill_window(&self, label: &str) {
        let ids: Vec<u32> = {
            let st = self.inner.0.lock().unwrap();
            st.map
                .iter()
                .filter(|(_, s)| s.owner.as_deref() == Some(label))
                .map(|(id, _)| *id)
                .collect()
        };
        for id in ids {
            self.kill(id);
        }
    }

    /// Compatibility alias for [`Self::kill_window`].
    #[allow(dead_code)]
    pub fn kill_owned(&self, label: &str) {
        self.kill_window(label);
    }

    pub fn kill_all(&self) {
        let ids: Vec<u32> = self.inner.0.lock().unwrap().map.keys().copied().collect();
        for id in ids {
            self.kill(id);
        }
    }

    /// Attaches an adopted (handed-off) session to window `label` and binary `channel`,
    /// flushing any early buffered output immediately with no sleep or race.
    pub fn attach(
        &self,
        label: &str,
        id: u32,
        cols: u16,
        rows: u16,
        channel: Channel<Response>,
    ) -> Option<Value> {
        let (info, early_bytes, exit_code) = {
            let (lock, cv) = &*self.inner;
            let mut st = lock.lock().unwrap();
            let s = st.map.get_mut(&id)?;
            if s.owner.is_some() || s.channel.is_some() {
                return None;
            }
            s.owner = Some(label.to_string());
            s.channel = Some(channel.clone());
            let early = std::mem::take(&mut s.pending);
            let info = s.info.clone();
            let code = s.exit_code;
            if code.is_some() {
                st.map.remove(&id);
            }
            cv.notify_all();
            (info, early, code)
        };

        if exit_code.is_none() {
            self.resize(id, cols, rows, 0, 0);
        }
        if !early_bytes.is_empty() {
            let _ = channel.send(Response::new(early_bytes));
        }
        if let Some(code) = exit_code {
            let _ = self.app.emit_to(label, "term:exit", (id, code));
        }
        Some(info)
    }

    /// Returns up to `max_chars` of the most recent terminal output for session `id`
    /// (or the most recently active session when `id == 0`).
    pub fn tail_output(&self, id: u32, max_chars: usize) -> String {
        let st = self.inner.0.lock().unwrap();
        let session = if id != 0 {
            st.map.get(&id)
        } else {
            st.map.values().max_by_key(|s| s.last_activity)
        };
        match session {
            Some(s) => decode_tail(&s.tail, max_chars),
            None => String::new(),
        }
    }

    /// Returns the IDs of currently active sessions.
    #[allow(dead_code)]
    pub fn active_session_ids(&self) -> Vec<u32> {
        let mut ids: Vec<u32> = self.inner.0.lock().unwrap().map.keys().copied().collect();
        ids.sort_unstable();
        ids
    }

    fn slot(&self, id: u32) -> Option<Arc<Slot>> {
        self.inner.0.lock().unwrap().map.get(&id).map(|s| s.slot.clone())
    }

    fn flush_one(&self, id: u32) {
        let (channel, bytes) = {
            let mut st = self.inner.0.lock().unwrap();
            let Some(s) = st.map.get_mut(&id) else { return };
            let Some(ch) = s.channel.clone() else { return };
            if s.pending.is_empty() {
                return;
            }
            (ch, std::mem::take(&mut s.pending))
        };
        let _ = channel.send(Response::new(bytes));
    }

    fn flush_loop(&self) {
        let (lock, cv) = &*self.inner;
        loop {
            {
                let mut st = lock.lock().unwrap();
                while !st.dirty {
                    st = cv.wait(st).unwrap();
                }
                st.dirty = false;
            }
            std::thread::sleep(BATCH);
            let ids: Vec<u32> = lock
                .lock()
                .unwrap()
                .map
                .iter()
                .filter(|(_, s)| s.channel.is_some() && !s.pending.is_empty())
                .map(|(id, _)| *id)
                .collect();
            for id in ids {
                self.flush_one(id);
            }
        }
    }
}

#[cfg(windows)]
pub(crate) mod win_job {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *const c_void, lp_name: *const u16) -> HANDLE;
    }

    pub struct WinJob(HANDLE);

    // Kernel job handles can be safely terminated and closed from any thread.
    unsafe impl Send for WinJob {}
    unsafe impl Sync for WinJob {}

    impl WinJob {
        pub fn attach_pid(pid: u32) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const c_void,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(job);
                    return None;
                }
                let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if proc.is_null() {
                    CloseHandle(job);
                    return None;
                }
                let assigned = AssignProcessToJobObject(job, proc);
                CloseHandle(proc);
                if assigned == 0 {
                    CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }

        pub fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for WinJob {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

struct PtyProc {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    #[cfg(windows)]
    job: Option<win_job::WinJob>,
}

impl Proc for PtyProc {
    fn write(&self, data: &[u8]) {
        let mut w = self.writer.lock().unwrap();
        let _ = w.write_all(data);
        let _ = w.flush();
    }

    fn resize(&self, cols: u16, rows: u16, pixel_width: u16, pixel_height: u16) {
        let _ = self
            .master
            .lock()
            .unwrap()
            .resize(PtySize { rows, cols, pixel_width, pixel_height });
    }

    fn kill(&self) {
        #[cfg(windows)]
        if let Some(job) = self.job.as_ref() {
            job.terminate();
        }
        let _ = self.killer.lock().unwrap().kill();
    }
}

/// Starts `spec` in a PTY and wires raw binary output to session `id`.
pub fn spawn(
    sessions: &Sessions,
    id: u32,
    slot: &Arc<Slot>,
    spec: &ShellSpec,
    cwd: &str,
    extra_env: &[(String, String)],
) -> Result<(), String> {
    let (cols, rows, pixel_width, pixel_height) = *slot.size.lock().unwrap();
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width, pixel_height })
        .map_err(|e| e.to_string())?;

    let mut cmd = CommandBuilder::new(&spec.file);
    cmd.args(&spec.args);
    let dir = crate::paths::native(cwd);
    if dir.is_dir() {
        cmd.cwd(dir);
    }

    // Standard terminal identity env vars (can be augmented/overridden by profile or extra_env).
    cmd.env("TERM_PROGRAM", "byndery");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM", "xterm-256color");

    for (k, v) in &spec.env {
        if v.is_empty() {
            cmd.env_remove(k);
        } else {
            cmd.env(k, v);
        }
    }
    for (k, v) in extra_env {
        if v.is_empty() {
            cmd.env_remove(k);
        } else {
            cmd.env(k, v);
        }
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Could not start {}: {e}", spec.file))?;
    drop(pair.slave);

    #[cfg(windows)]
    let job = child.process_id().and_then(win_job::WinJob::attach_pid);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let killer = child.clone_killer();
    slot.fill(Box::new(PtyProc {
        master: Mutex::new(pair.master),
        writer: Mutex::new(writer),
        killer: Mutex::new(killer),
        #[cfg(windows)]
        job,
    }));

    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let out = sessions.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => out.output_bytes(id, &buf[..n]),
            }
        }
        let _ = done_tx.send(());
    });

    let waiter = sessions.clone();
    let slot = slot.clone();
    std::thread::spawn(move || {
        let code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(1);
        // Let the last output through; ConPTY only ends the reader once the pty closes.
        if done_rx.recv_timeout(Duration::from_millis(300)).is_err() {
            *slot.inner.lock().unwrap() = None;
            let _ = done_rx.recv_timeout(Duration::from_millis(500));
        }
        waiter.exited(id, code);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{decode_tail, push_tail, Utf8Stream, TAIL_CAP};
    use std::collections::VecDeque;

    #[test]
    fn split_utf8() {
        let mut u = Utf8Stream::default();
        let bytes = "héllo 世界".as_bytes();
        let mut out = String::new();
        for b in bytes {
            out.push_str(&u.push(&[*b]));
        }
        assert_eq!(out, "héllo 世界");
        assert_eq!(u.push(&[0xff, b'a']), "\u{FFFD}a");
    }

    #[test]
    fn tail_ring_buffer_caps_and_handles_utf8_boundaries() {
        let mut ring = VecDeque::new();
        // Fill past TAIL_CAP with 3-byte UTF-8 characters so eviction slices mid-character.
        let chunk = "世界".repeat(1000); // 6000 bytes
        push_tail(&mut ring, chunk.as_bytes());
        push_tail(&mut ring, chunk.as_bytes());
        push_tail(&mut ring, chunk.as_bytes());
        assert_eq!(ring.len(), TAIL_CAP);

        let tail = decode_tail(&ring, 20);
        assert_eq!(tail.chars().count(), 20);
        assert!(!tail.starts_with('\u{FFFD}'));
        assert!(tail.ends_with("世界"));

        // Exact short tail.
        let mut small = VecDeque::new();
        push_tail(&mut small, b"hello world\n");
        assert_eq!(decode_tail(&small, 6), "world\n");
        assert_eq!(decode_tail(&small, 100), "hello world\n");
        assert_eq!(decode_tail(&small, 0), "");
    }
}
