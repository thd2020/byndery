//! In-place elevated (Administrator / root) and de-elevated (standard user)
//! terminal sessions.
//!
//! - On Windows:
//!   - When byndery is standard-privilege and an Admin tab is requested, spawns a
//!     hidden elevated broker (`byndery.exe --elevated-pty <spec.json>`) via
//!     `ShellExecuteExW("runas")` over an overlapped local named pipe secured with
//!     an explicit DACL (current user SID + `BUILTIN\Administrators`,
//!     `PIPE_REJECT_REMOTE_CLIENTS`) and a 256-bit random session token.
//!   - When byndery is already elevated and a standard-privilege tab is requested,
//!     spawns the same hidden broker at Medium Integrity via
//!     `CreateProcessWithTokenW` using the desktop shell (`explorer.exe`) token
//!     over a named pipe labeled `S:(ML;;NW;;;ME)` with the same strict DACL and
//!     256-bit session token.
//!   - For WSL profiles, elevation also injects `-u root` so the Linux shell
//!     starts as `uid=0(root)` rather than the default unprivileged distro user.
//! - On Unix (macOS / Linux):
//!   - Elevation wraps the shell in `sudo -- /usr/bin/env ...` (compatible with
//!     `env_reset` sudoers where `sudo -E` is forbidden).
//!   - De-elevation (when started as root under `SUDO_USER`) wraps the shell in
//!     `sudo -u <SUDO_USER> -- /usr/bin/env ...`.

use crate::shell::ShellSpec;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{self, Read, Write};

#[cfg_attr(not(windows), allow(dead_code))]
pub const FRAME_AUTH: u8 = 1;
#[cfg_attr(not(windows), allow(dead_code))]
pub const FRAME_OUTPUT: u8 = 2;
#[cfg_attr(not(windows), allow(dead_code))]
pub const FRAME_INPUT: u8 = 3;
#[cfg_attr(not(windows), allow(dead_code))]
pub const FRAME_RESIZE: u8 = 4;
#[cfg_attr(not(windows), allow(dead_code))]
pub const FRAME_KILL: u8 = 5;
#[cfg_attr(not(windows), allow(dead_code))]
pub const FRAME_EXIT: u8 = 6;

/// Maximum permitted payload size for a single elevated-PTY frame (16 MiB).
#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_FRAME_SIZE: usize = 16 * 1024 * 1024;

/// JSON launch specification passed once to the elevated Windows broker via a
/// temporary file (deleted immediately by the broker on read).
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElevatedPtySpec {
    pub token: String,
    pub pipe_name: String,
    pub file: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub pixel_width: u16,
    pub pixel_height: u16,
}

/// Returns `true` if the current process already holds administrative privileges
/// (elevated token on Windows, effective UID 0 on Unix).
pub fn is_process_elevated() -> bool {
    #[cfg(windows)]
    {
        win::is_process_elevated()
    }
    #[cfg(unix)]
    {
        extern "C" {
            fn geteuid() -> u32;
        }
        // SAFETY: `geteuid` is an infallible POSIX syscall.
        unsafe { geteuid() == 0 }
    }
    #[cfg(not(any(windows, unix)))]
    {
        false
    }
}

/// Generates a 32-byte (64 lowercase hex character) random session token.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn generate_auth_token() -> String {
    let mut bytes = [0u8; 32];
    #[cfg(windows)]
    {
        if !win::fill_random_bytes(&mut bytes) {
            let a = uuid::Uuid::new_v4();
            let b = uuid::Uuid::new_v4();
            bytes[..16].copy_from_slice(a.as_bytes());
            bytes[16..].copy_from_slice(b.as_bytes());
        }
    }
    #[cfg(not(windows))]
    {
        let a = uuid::Uuid::new_v4();
        let b = uuid::Uuid::new_v4();
        bytes[..16].copy_from_slice(a.as_bytes());
        bytes[16..].copy_from_slice(b.as_bytes());
    }
    hex::encode(bytes)
}

/// Constant-time token verification against the expected lowercase hex token.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn verify_token(expected: &str, candidate: &[u8]) -> bool {
    let exp = expected.as_bytes();
    if exp.is_empty() || exp.len() != candidate.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&a, &b) in exp.iter().zip(candidate.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// Encodes a framed message `[kind: u8][len: u32 LE][payload]`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn encode_frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn encode_resize(cols: u16, rows: u16, pixel_width: u16, pixel_height: u16) -> Vec<u8> {
    let mut payload = [0u8; 8];
    payload[0..2].copy_from_slice(&cols.to_le_bytes());
    payload[2..4].copy_from_slice(&rows.to_le_bytes());
    payload[4..6].copy_from_slice(&pixel_width.to_le_bytes());
    payload[6..8].copy_from_slice(&pixel_height.to_le_bytes());
    encode_frame(FRAME_RESIZE, &payload)
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn decode_resize(payload: &[u8]) -> Option<(u16, u16, u16, u16)> {
    if payload.len() < 8 {
        return None;
    }
    Some((
        u16::from_le_bytes([payload[0], payload[1]]),
        u16::from_le_bytes([payload[2], payload[3]]),
        u16::from_le_bytes([payload[4], payload[5]]),
        u16::from_le_bytes([payload[6], payload[7]]),
    ))
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn encode_exit(code: i32) -> Vec<u8> {
    encode_frame(FRAME_EXIT, &code.to_le_bytes())
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn decode_exit(payload: &[u8]) -> Option<i32> {
    if payload.len() < 4 {
        return None;
    }
    Some(i32::from_le_bytes([
        payload[0], payload[1], payload[2], payload[3],
    ]))
}

/// Writes a single frame to `w` and flushes.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn write_frame<W: Write>(w: &mut W, kind: u8, payload: &[u8]) -> io::Result<()> {
    if payload.len() > MAX_FRAME_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "elevated PTY frame exceeds MAX_FRAME_SIZE",
        ));
    }
    let buf = encode_frame(kind, payload);
    w.write_all(&buf)?;
    w.flush()
}

/// Reads the next framed message from `r`.
///
/// Returns `Ok(None)` on clean EOF at a frame boundary, `Err(InvalidData)` when
/// the declared payload exceeds [`MAX_FRAME_SIZE`], or `Err(UnexpectedEof)` on
/// a truncated header or payload.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn read_frame<R: Read>(r: &mut R) -> io::Result<Option<(u8, Vec<u8>)>> {
    let mut head = [0u8; 5];
    let mut got = 0usize;
    while got < head.len() {
        match r.read(&mut head[got..]) {
            Ok(0) => {
                if got == 0 {
                    return Ok(None);
                }
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated elevated PTY frame header",
                ));
            }
            Ok(n) => got += n,
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }

    let kind = head[0];
    let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len > MAX_FRAME_SIZE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("elevated PTY frame size {len} exceeds limit {MAX_FRAME_SIZE}"),
        ));
    }

    let mut payload = vec![0u8; len];
    let mut read_payload = 0usize;
    while read_payload < len {
        match r.read(&mut payload[read_payload..]) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated elevated PTY frame payload",
                ));
            }
            Ok(n) => read_payload += n,
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }

    Ok(Some((kind, payload)))
}

/// Returns `true` when `spec` launches WSL (`wsl.exe` / `wsl` or `spec.wsl.is_some()`).
pub fn is_wsl_spec(spec: &ShellSpec) -> bool {
    if spec.wsl.is_some() {
        return true;
    }
    let base = std::path::Path::new(&spec.file)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&spec.file)
        .to_ascii_lowercase();
    base == "wsl.exe" || base == "wsl"
}

/// Applies shell-specific privilege adjustments before launching an elevated
/// session.
///
/// For WSL profiles, running `wsl.exe` with a Windows Administrator token alone
/// still opens the distro's default unprivileged Linux account; this injects
/// `-u root` (or overrides an existing `-u` / `--user` flag before `--`/`-e`)
/// so the session genuinely starts as Linux `root` (`uid=0`).
pub fn prepare_elevated_spec(spec: &ShellSpec) -> ShellSpec {
    if !is_wsl_spec(spec) {
        return spec.clone();
    }
    let mut out = spec.clone();
    let mut new_args: Vec<String> = Vec::with_capacity(spec.args.len() + 2);
    let mut i = 0usize;
    let mut replaced = false;
    let mut inserted = false;

    while i < spec.args.len() {
        let a = &spec.args[i];
        // Everything at or after `--`, `-e`, or `--exec` is the command passed
        // to the Linux distro, not a `wsl.exe` flag.
        if !inserted && (a == "--" || a == "-e" || a == "--exec") {
            if !replaced {
                new_args.push("-u".into());
                new_args.push("root".into());
            }
            inserted = true;
            new_args.extend(spec.args[i..].iter().cloned());
            break;
        }
        if a == "-u" || a == "--user" {
            if !replaced {
                new_args.push("-u".into());
                new_args.push("root".into());
                replaced = true;
            }
            i += if i + 1 < spec.args.len() { 2 } else { 1 };
            continue;
        }
        if a.starts_with("--user=") {
            if !replaced {
                new_args.push("-u".into());
                new_args.push("root".into());
                replaced = true;
            }
            i += 1;
            continue;
        }
        new_args.push(a.clone());
        i += 1;
    }

    if !replaced && !inserted {
        new_args.push("-u".into());
        new_args.push("root".into());
    }
    out.args = new_args;
    out
}

/// Appends `/usr/bin/env` arguments for `spec` + `extra_env` followed by the
/// target shell executable and its arguments.
#[cfg_attr(windows, allow(dead_code))]
fn append_unix_env_command(
    args: &mut Vec<String>,
    spec: &ShellSpec,
    extra_env: &[(String, String)],
) {
    let mut env = build_merged_env(spec, extra_env);
    // Avoid forwarding empty unset keys except as explicit `-u KEY`.
    let mut unsets: Vec<String> = Vec::new();
    env.retain(|k, v| {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            return false;
        }
        if v.is_empty() {
            unsets.push(k.clone());
            return false;
        }
        true
    });

    args.push("/usr/bin/env".to_string());
    for k in unsets {
        args.push("-u".to_string());
        args.push(k);
    }
    for (k, v) in env {
        args.push(format!("{k}={v}"));
    }
    args.push(spec.file.clone());
    args.extend(spec.args.iter().cloned());
}

/// Wraps a Unix `ShellSpec` with `sudo -- /usr/bin/env ...` when not already
/// UID 0 so authentication happens cleanly in-place without requiring `SETENV`
/// (`sudo -E` fails under default `env_reset` sudoers policies).
#[cfg_attr(windows, allow(dead_code))]
pub fn wrap_unix_sudo(spec: &ShellSpec, extra_env: &[(String, String)]) -> ShellSpec {
    if is_process_elevated() {
        return spec.clone();
    }
    let mut args = Vec::with_capacity(spec.args.len() + spec.env.len() + extra_env.len() + 8);
    args.push("--".to_string());
    append_unix_env_command(&mut args, spec, extra_env);
    ShellSpec {
        name: spec.name.clone(),
        file: "sudo".to_string(),
        args,
        env: spec.env.clone(),
        integrated: spec.integrated,
        msys: spec.msys.clone(),
        wsl: spec.wsl.clone(),
    }
}

/// Wraps a Unix `ShellSpec` to drop back to `SUDO_USER` when byndery itself is
/// running as root (`geteuid() == 0`) and the user opens a standard-privilege tab.
#[cfg_attr(windows, allow(dead_code))]
pub fn wrap_unix_deelevate(
    spec: &ShellSpec,
    extra_env: &[(String, String)],
) -> Option<ShellSpec> {
    let target = std::env::var("SUDO_USER").ok()?;
    let target = target.trim();
    if target.is_empty() || target == "root" {
        return None;
    }
    let mut args = Vec::with_capacity(spec.args.len() + spec.env.len() + extra_env.len() + 10);
    args.push("-u".to_string());
    args.push(target.to_string());
    args.push("--".to_string());
    append_unix_env_command(&mut args, spec, extra_env);
    Some(ShellSpec {
        name: spec.name.clone(),
        file: "sudo".to_string(),
        args,
        env: spec.env.clone(),
        integrated: spec.integrated,
        msys: spec.msys.clone(),
        wsl: spec.wsl.clone(),
    })
}

/// Builds the merged environment table passed to an elevated Windows broker.
/// Empty string values are preserved so the broker can remove those variables.
#[cfg_attr(not(windows), allow(dead_code))]
fn build_merged_env(spec: &ShellSpec, extra_env: &[(String, String)]) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    env.insert("TERM_PROGRAM".into(), "byndery".into());
    env.insert("TERM_PROGRAM_VERSION".into(), env!("CARGO_PKG_VERSION").into());
    env.insert("COLORTERM".into(), "truecolor".into());
    env.insert("TERM".into(), "xterm-256color".into());
    for (k, v) in &spec.env {
        env.insert(k.clone(), v.clone());
    }
    for (k, v) in extra_env {
        env.insert(k.clone(), v.clone());
    }
    env
}

/// Spawns an elevated terminal session on Windows via the hidden `runas` broker.
#[cfg(windows)]
pub fn spawn_windows_elevated(
    sessions: &crate::pty::Sessions,
    id: u32,
    slot: &std::sync::Arc<crate::pty::Slot>,
    spec: &ShellSpec,
    cwd: &str,
    extra_env: &[(String, String)],
) -> Result<(), String> {
    win::spawn_windows_broker(sessions, id, slot, spec, cwd, extra_env, true)
}

/// Spawns a standard-privilege (Medium-Integrity) terminal session on Windows
/// from an elevated Administrator byndery process via the hidden broker.
#[cfg(windows)]
pub fn spawn_windows_unelevated(
    sessions: &crate::pty::Sessions,
    id: u32,
    slot: &std::sync::Arc<crate::pty::Slot>,
    spec: &ShellSpec,
    cwd: &str,
    extra_env: &[(String, String)],
) -> Result<(), String> {
    win::spawn_windows_broker(sessions, id, slot, spec, cwd, extra_env, false)
}

/// Entry point when invoked as `byndery.exe --elevated-pty <spec-file>`.
/// Returns the process exit code (always runs and exits on Windows; no-op on Unix).
pub fn run_broker(spec_path: &str) -> i32 {
    #[cfg(windows)]
    {
        win::run_broker(spec_path)
    }
    #[cfg(not(windows))]
    {
        let _ = spec_path;
        1
    }
}

/// Returns the current Windows user's SID in SDDL string form (e.g. `S-1-5-21-...`),
/// reusable by other Windows named-pipe servers (such as `ctl_ipc`).
#[cfg(windows)]
pub fn current_user_sid_string() -> Option<String> {
    win::current_user_sid_string()
}

/// RAII wrapper around a Win32 `SECURITY_DESCRIPTOR` parsed from an SDDL string.
#[cfg(windows)]
pub struct WinSecurityDescriptor {
    sd: *mut std::ffi::c_void,
}

#[cfg(windows)]
unsafe impl Send for WinSecurityDescriptor {}
#[cfg(windows)]
unsafe impl Sync for WinSecurityDescriptor {}

#[cfg(windows)]
impl WinSecurityDescriptor {
    pub fn from_sddl(sddl: &str) -> Option<Self> {
        win::sddl_to_sd(sddl).map(|sd| Self { sd })
    }

    pub fn as_ptr(&self) -> *mut std::ffi::c_void {
        self.sd
    }
}

#[cfg(windows)]
impl Drop for WinSecurityDescriptor {
    fn drop(&mut self) {
        if !self.sd.is_null() {
            win::local_free(self.sd);
            self.sd = std::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::pty::{win_job::WinJob, Proc, Sessions, Slot};
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::path::PathBuf;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, CREATE_NO_WINDOW, PROCESS_INFORMATION,
        PROCESS_QUERY_INFORMATION, STARTF_USESHOWWINDOW, STARTUPINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, GetShellWindow, GetWindowThreadProcessId,
    };

    const TOKEN_ASSIGN_PRIMARY: u32 = 0x0001;
    const TOKEN_DUPLICATE: u32 = 0x0002;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_ADJUST_DEFAULT: u32 = 0x0080;
    const TOKEN_ADJUST_SESSIONID: u32 = 0x0100;
    const SECURITY_IMPERSONATION: u32 = 2;
    const TOKEN_PRIMARY: u32 = 1;
    const TOKEN_USER_CLASS: u32 = 1;
    const TOKEN_LINKED_TOKEN_CLASS: u32 = 19;
    const TOKEN_ELEVATION_CLASS: u32 = 20;
    const SDDL_REVISION_1: u32 = 1;
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;

    const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
    const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    const PIPE_WAIT: u32 = 0x0000_0000;
    const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;

    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const OPEN_EXISTING: u32 = 3;

    const ERROR_IO_PENDING: u32 = 997;
    const ERROR_PIPE_CONNECTED: u32 = 535;
    const ERROR_PIPE_BUSY: u32 = 231;
    const ERROR_BROKEN_PIPE: u32 = 109;
    const ERROR_NO_DATA: u32 = 232;
    const ERROR_CANCELLED: u32 = 1223;
    const ERROR_OPERATION_ABORTED: u32 = 995;

    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;
    const INFINITE: u32 = 0xFFFF_FFFF;

    const SEE_MASK_NOCLOSEPROCESS: u32 = 0x0000_0040;
    const SEE_MASK_FLAG_NO_UI: u32 = 0x0000_0400;
    const SW_HIDE: i32 = 0;

    #[repr(C)]
    struct TokenElevation {
        token_is_elevated: u32,
    }

    #[repr(C)]
    struct SidAndAttributes {
        sid: *mut c_void,
        attributes: u32,
    }

    #[repr(C)]
    struct TokenUser {
        user: SidAndAttributes,
    }

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: HANDLE,
    }

    #[repr(C)]
    struct ShellExecuteInfoW {
        cb_size: u32,
        f_mask: u32,
        hwnd: *mut c_void,
        lp_verb: *const u16,
        lp_file: *const u16,
        lp_parameters: *const u16,
        lp_directory: *const u16,
        n_show: i32,
        h_inst_app: *mut c_void,
        lp_id_list: *mut c_void,
        lp_class: *const u16,
        hkey_class: *mut c_void,
        dw_hot_key: u32,
        h_icon_or_monitor: *mut c_void,
        h_process: HANDLE,
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            process_handle: HANDLE,
            desired_access: u32,
            token_handle: *mut HANDLE,
        ) -> i32;
        fn GetTokenInformation(
            token_handle: HANDLE,
            token_information_class: u32,
            token_information: *mut c_void,
            token_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
        fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> i32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string_sd: *const u16,
            string_sd_revision: u32,
            security_descriptor: *mut *mut c_void,
            security_descriptor_size: *mut u32,
        ) -> i32;
        fn DuplicateTokenEx(
            h_existing_token: HANDLE,
            dw_desired_access: u32,
            lp_token_attributes: *const c_void,
            impersonation_level: u32,
            token_type: u32,
            ph_new_token: *mut HANDLE,
        ) -> i32;
        fn CreateProcessWithTokenW(
            h_token: HANDLE,
            dw_logon_flags: u32,
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            dw_creation_flags: u32,
            lp_environment: *const c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *const STARTUPINFOW,
            lp_process_information: *mut PROCESS_INFORMATION,
        ) -> i32;
    }

    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteExW(p_exec_info: *mut ShellExecuteInfoW) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
        fn CreateNamedPipeW(
            lp_name: *const u16,
            dw_open_mode: u32,
            dw_pipe_mode: u32,
            n_max_instances: u32,
            n_out_buffer_size: u32,
            n_in_buffer_size: u32,
            n_default_time_out: u32,
            lp_security_attributes: *const SecurityAttributes,
        ) -> HANDLE;
        fn ConnectNamedPipe(h_named_pipe: HANDLE, lp_overlapped: *mut Overlapped) -> i32;
        fn DisconnectNamedPipe(h_named_pipe: HANDLE) -> i32;
        fn WaitNamedPipeW(lp_named_pipe_name: *const u16, n_time_out: u32) -> i32;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *const c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: HANDLE,
        ) -> HANDLE;
        fn ReadFile(
            h_file: HANDLE,
            lp_buffer: *mut c_void,
            n_number_of_bytes_to_read: u32,
            lp_number_of_bytes_read: *mut u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        fn WriteFile(
            h_file: HANDLE,
            lp_buffer: *const c_void,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        fn FlushFileBuffers(h_file: HANDLE) -> i32;
        fn CreateEventW(
            lp_event_attributes: *const c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> HANDLE;
        fn WaitForSingleObject(h_handle: HANDLE, dw_milliseconds: u32) -> u32;
        fn WaitForMultipleObjects(
            n_count: u32,
            lp_handles: *const HANDLE,
            b_wait_all: i32,
            dw_milliseconds: u32,
        ) -> u32;
        fn GetOverlappedResult(
            h_file: HANDLE,
            lp_overlapped: *mut Overlapped,
            lp_number_of_bytes_transferred: *mut u32,
            b_wait: i32,
        ) -> i32;
        fn CancelIoEx(h_file: HANDLE, lp_overlapped: *const Overlapped) -> i32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn local_free(ptr: *mut c_void) {
        unsafe {
            LocalFree(ptr);
        }
    }

    pub fn fill_random_bytes(buf: &mut [u8]) -> bool {
        let status = unsafe {
            BCryptGenRandom(
                null_mut(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        status == 0
    }

    pub fn is_process_elevated() -> bool {
        unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return false;
            }
            let mut elevation = TokenElevation {
                token_is_elevated: 0,
            };
            let mut ret_len: u32 = 0;
            let ok = GetTokenInformation(
                token,
                TOKEN_ELEVATION_CLASS,
                &mut elevation as *mut _ as *mut c_void,
                size_of::<TokenElevation>() as u32,
                &mut ret_len,
            );
            CloseHandle(token);
            ok != 0 && elevation.token_is_elevated != 0
        }
    }

    pub fn current_user_sid_string() -> Option<String> {
        unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return None;
            }
            let mut needed: u32 = 0;
            GetTokenInformation(token, TOKEN_USER_CLASS, null_mut(), 0, &mut needed);
            if needed == 0 {
                CloseHandle(token);
                return None;
            }
            let mut buf = vec![0u8; needed as usize];
            let ok = GetTokenInformation(
                token,
                TOKEN_USER_CLASS,
                buf.as_mut_ptr() as *mut c_void,
                needed,
                &mut needed,
            );
            CloseHandle(token);
            if ok == 0 {
                return None;
            }
            let user = &*(buf.as_ptr() as *const TokenUser);
            let mut sid_w: *mut u16 = null_mut();
            if ConvertSidToStringSidW(user.user.sid, &mut sid_w) == 0 || sid_w.is_null() {
                return None;
            }
            let mut len = 0usize;
            while *sid_w.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(sid_w, len);
            let s = String::from_utf16_lossy(slice);
            LocalFree(sid_w as *mut c_void);
            Some(s)
        }
    }

    pub fn sddl_to_sd(sddl: &str) -> Option<*mut c_void> {
        let wide = to_wide(sddl);
        let mut sd: *mut c_void = null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok != 0 && !sd.is_null() {
            Some(sd)
        } else {
            None
        }
    }

    struct WinHandle(HANDLE);
    unsafe impl Send for WinHandle {}
    unsafe impl Sync for WinHandle {}

    impl Drop for WinHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    /// Overlapped duplex Win32 named pipe handle supporting safe concurrent reads
    /// and writes from distinct threads without blocking each other.
    struct OverlappedPipe {
        handle: HANDLE,
        is_server: bool,
        closed: AtomicBool,
    }

    unsafe impl Send for OverlappedPipe {}
    unsafe impl Sync for OverlappedPipe {}

    impl OverlappedPipe {
        fn new(handle: HANDLE, is_server: bool) -> Arc<Self> {
            Arc::new(Self {
                handle,
                is_server,
                closed: AtomicBool::new(false),
            })
        }

        fn cancel_io(&self) {
            self.closed.store(true, Ordering::SeqCst);
            unsafe {
                CancelIoEx(self.handle, null());
            }
        }

        fn read_with_timeout(&self, buf: &mut [u8], timeout_ms: u32) -> io::Result<usize> {
            if self.closed.load(Ordering::SeqCst) {
                return Ok(0);
            }
            let ev = unsafe { CreateEventW(null(), 1, 0, null()) };
            if ev.is_null() {
                return Err(io::Error::last_os_error());
            }
            let _ev_guard = WinHandle(ev);
            let mut ov: Overlapped = unsafe { zeroed() };
            ov.h_event = ev;
            let mut read_bytes: u32 = 0;

            let ok = unsafe {
                ReadFile(
                    self.handle,
                    buf.as_mut_ptr() as *mut c_void,
                    buf.len().min(u32::MAX as usize) as u32,
                    &mut read_bytes,
                    &mut ov,
                )
            };
            if ok != 0 {
                return Ok(read_bytes as usize);
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_BROKEN_PIPE || err == ERROR_NO_DATA || err == ERROR_OPERATION_ABORTED {
                return Ok(0);
            }
            if err != ERROR_IO_PENDING {
                return Err(io::Error::from_raw_os_error(err as i32));
            }
            let wait = unsafe { WaitForSingleObject(ev, timeout_ms) };
            if wait == WAIT_TIMEOUT {
                unsafe {
                    CancelIoEx(self.handle, &ov);
                    let mut dummy: u32 = 0;
                    GetOverlappedResult(self.handle, &mut ov, &mut dummy, 1);
                }
                return Err(io::Error::new(io::ErrorKind::TimedOut, "pipe read timed out"));
            }
            if wait != WAIT_OBJECT_0 {
                return Err(io::Error::last_os_error());
            }
            let got = unsafe { GetOverlappedResult(self.handle, &mut ov, &mut read_bytes, 0) };
            if got == 0 {
                let gerr = unsafe { GetLastError() };
                if gerr == ERROR_BROKEN_PIPE
                    || gerr == ERROR_NO_DATA
                    || gerr == ERROR_OPERATION_ABORTED
                {
                    return Ok(0);
                }
                return Err(io::Error::from_raw_os_error(gerr as i32));
            }
            Ok(read_bytes as usize)
        }

        fn write_all_overlapped(&self, mut data: &[u8]) -> io::Result<()> {
            while !data.is_empty() {
                if self.closed.load(Ordering::SeqCst) {
                    return Err(io::Error::new(io::ErrorKind::BrokenPipe, "pipe closed"));
                }
                let ev = unsafe { CreateEventW(null(), 1, 0, null()) };
                if ev.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let _ev_guard = WinHandle(ev);
                let mut ov: Overlapped = unsafe { zeroed() };
                ov.h_event = ev;
                let mut written: u32 = 0;

                let ok = unsafe {
                    WriteFile(
                        self.handle,
                        data.as_ptr() as *const c_void,
                        data.len().min(u32::MAX as usize) as u32,
                        &mut written,
                        &mut ov,
                    )
                };
                if ok == 0 {
                    let err = unsafe { GetLastError() };
                    if err != ERROR_IO_PENDING {
                        return Err(io::Error::from_raw_os_error(err as i32));
                    }
                    let wait = unsafe { WaitForSingleObject(ev, 10_000) };
                    if wait != WAIT_OBJECT_0 {
                        unsafe {
                            CancelIoEx(self.handle, &ov);
                            let mut dummy: u32 = 0;
                            GetOverlappedResult(self.handle, &mut ov, &mut dummy, 1);
                        }
                        return Err(io::Error::new(io::ErrorKind::TimedOut, "pipe write timed out"));
                    }
                    let got = unsafe { GetOverlappedResult(self.handle, &mut ov, &mut written, 0) };
                    if got == 0 {
                        return Err(io::Error::last_os_error());
                    }
                }
                if written == 0 {
                    return Err(io::Error::new(io::ErrorKind::WriteZero, "pipe wrote zero bytes"));
                }
                data = &data[written as usize..];
            }
            Ok(())
        }

        fn flush(&self) {
            unsafe {
                FlushFileBuffers(self.handle);
            }
        }
    }

    impl Drop for OverlappedPipe {
        fn drop(&mut self) {
            unsafe {
                CancelIoEx(self.handle, null());
                if self.is_server {
                    DisconnectNamedPipe(self.handle);
                }
                CloseHandle(self.handle);
            }
        }
    }

    struct PipeReader {
        pipe: Arc<OverlappedPipe>,
        timeout_ms: u32,
    }

    impl Read for PipeReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            self.pipe.read_with_timeout(buf, self.timeout_ms)
        }
    }

    struct PipeWriter {
        pipe: Arc<OverlappedPipe>,
    }

    impl Write for PipeWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.pipe.write_all_overlapped(buf)?;
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct SpecFileGuard(Option<PathBuf>);
    impl Drop for SpecFileGuard {
        fn drop(&mut self) {
            if let Some(p) = self.0.take() {
                let _ = std::fs::remove_file(p);
            }
        }
    }

    struct ElevatedPtyProc {
        tx: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
        pipe: Arc<OverlappedPipe>,
    }

    impl Proc for ElevatedPtyProc {
        fn write(&self, data: &[u8]) {
            if let Some(tx) = self.tx.lock().unwrap().as_ref() {
                let _ = tx.send(encode_frame(FRAME_INPUT, data));
            }
        }

        fn resize(&self, cols: u16, rows: u16, pixel_width: u16, pixel_height: u16) {
            if let Some(tx) = self.tx.lock().unwrap().as_ref() {
                let _ = tx.send(encode_resize(cols, rows, pixel_width, pixel_height));
            }
        }

        fn kill(&self) {
            if let Some(tx) = self.tx.lock().unwrap().take() {
                let _ = tx.send(encode_frame(FRAME_KILL, &[]));
            }
            self.pipe.cancel_io();
        }
    }

    fn create_secured_pipe(
        pipe_name: &str,
        allow_medium_client: bool,
    ) -> Result<Arc<OverlappedPipe>, String> {
        let user_sid = current_user_sid_string()
            .ok_or_else(|| "Could not determine current user SID for PTY broker pipe.".to_string())?;
        // Protected DACL: ONLY current user SID + BUILTIN\Administrators.
        // When an elevated host launches a Medium-Integrity (unelevated) broker,
        // attach `S:(ML;;NW;;;ME)` so the Medium-Integrity client can connect
        // across the High -> Medium Mandatory Integrity boundary while keeping
        // the exact same SID DACL + 256-bit auth token protection.
        let sddl = if allow_medium_client {
            format!("D:P(A;;GA;;;{user_sid})(A;;GA;;;BA)S:(ML;;NW;;;ME)")
        } else {
            format!("D:P(A;;GA;;;{user_sid})(A;;GA;;;BA)")
        };
        let sd = WinSecurityDescriptor::from_sddl(&sddl)
            .ok_or_else(|| "Failed to build security descriptor for PTY broker pipe.".to_string())?;

        let sa = SecurityAttributes {
            n_length: size_of::<SecurityAttributes>() as u32,
            lp_security_descriptor: sd.as_ptr(),
            b_inherit_handle: 0,
        };
        let wide_name = to_wide(pipe_name);
        let handle = unsafe {
            CreateNamedPipeW(
                wide_name.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                64 * 1024,
                64 * 1024,
                0,
                &sa,
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(format!(
                "Failed to create elevated PTY pipe '{}': {}",
                pipe_name,
                io::Error::last_os_error()
            ));
        }
        Ok(OverlappedPipe::new(handle, true))
    }

    fn launch_elevated_broker(spec_path: &std::path::Path) -> Result<Option<WinHandle>, String> {
        let exe = std::env::current_exe().map_err(|e| format!("Could not resolve current exe: {e}"))?;
        let verb_w = to_wide("runas");
        let file_w = to_wide(&exe.to_string_lossy());
        let params = format!("--elevated-pty \"{}\"", spec_path.to_string_lossy());
        let params_w = to_wide(&params);

        let mut sei: ShellExecuteInfoW = unsafe { zeroed() };
        sei.cb_size = size_of::<ShellExecuteInfoW>() as u32;
        sei.f_mask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI;
        sei.lp_verb = verb_w.as_ptr();
        sei.lp_file = file_w.as_ptr();
        sei.lp_parameters = params_w.as_ptr();
        sei.n_show = SW_HIDE;

        let ok = unsafe { ShellExecuteExW(&mut sei) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_CANCELLED {
                return Err("Administrator permission was cancelled.".to_string());
            }
            return Err(format!(
                "Failed to request Administrator permission (Win32 error {err})."
            ));
        }
        let proc_handle = if !sei.h_process.is_null() && sei.h_process != INVALID_HANDLE_VALUE {
            Some(WinHandle(sei.h_process))
        } else {
            None
        };
        Ok(proc_handle)
    }

    fn wait_for_broker_connect(
        pipe: &OverlappedPipe,
        broker_proc: Option<&WinHandle>,
        timeout_ms: u32,
    ) -> Result<(), String> {
        let ev = unsafe { CreateEventW(null(), 1, 0, null()) };
        if ev.is_null() {
            return Err(format!(
                "Failed to create pipe connect event: {}",
                io::Error::last_os_error()
            ));
        }
        let _ev_guard = WinHandle(ev);
        let mut ov: Overlapped = unsafe { zeroed() };
        ov.h_event = ev;

        let ok = unsafe { ConnectNamedPipe(pipe.handle, &mut ov) };
        if ok != 0 {
            return Ok(());
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_PIPE_CONNECTED {
            return Ok(());
        }
        if err != ERROR_IO_PENDING {
            return Err(format!(
                "Failed waiting for elevated broker pipe connection: {}",
                io::Error::from_raw_os_error(err as i32)
            ));
        }

        let wait_res = if let Some(proc_h) = broker_proc {
            let handles = [ev, proc_h.0];
            unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, timeout_ms) }
        } else {
            unsafe { WaitForSingleObject(ev, timeout_ms) }
        };

        if wait_res == WAIT_OBJECT_0 {
            let mut transferred: u32 = 0;
            let got = unsafe { GetOverlappedResult(pipe.handle, &mut ov, &mut transferred, 0) };
            if got == 0 {
                return Err(format!(
                    "Elevated broker pipe connection failed: {}",
                    io::Error::last_os_error()
                ));
            }
            return Ok(());
        }

        unsafe {
            CancelIoEx(pipe.handle, &ov);
            let mut dummy: u32 = 0;
            GetOverlappedResult(pipe.handle, &mut ov, &mut dummy, 1);
        }

        if wait_res == WAIT_OBJECT_0 + 1 {
            Err("Elevated terminal broker exited before connecting.".to_string())
        } else {
            Err("Timed out waiting for elevated terminal broker to connect.".to_string())
        }
    }

    fn find_desktop_shell_pid() -> Option<u32> {
        unsafe {
            let mut hwnd = GetShellWindow();
            if hwnd.is_null() {
                let progman = to_wide("Progman");
                hwnd = FindWindowW(progman.as_ptr(), null());
            }
            if hwnd.is_null() {
                let tray = to_wide("Shell_TrayWnd");
                hwnd = FindWindowW(tray.as_ptr(), null());
            }
            if hwnd.is_null() {
                return None;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            (pid != 0).then_some(pid)
        }
    }

    fn obtain_unelevated_primary_token() -> Result<WinHandle, String> {
        let desired = TOKEN_QUERY
            | TOKEN_DUPLICATE
            | TOKEN_ASSIGN_PRIMARY
            | TOKEN_ADJUST_DEFAULT
            | TOKEN_ADJUST_SESSIONID;

        // Primary path: duplicate the interactive desktop shell (`explorer.exe`)
        // Medium-Integrity primary token.
        if let Some(shell_pid) = find_desktop_shell_pid() {
            unsafe {
                let proc_h = OpenProcess(PROCESS_QUERY_INFORMATION, 0, shell_pid);
                if !proc_h.is_null() {
                    let _proc_guard = WinHandle(proc_h);
                    let mut shell_tok: HANDLE = null_mut();
                    if OpenProcessToken(proc_h, TOKEN_DUPLICATE, &mut shell_tok) != 0
                        && !shell_tok.is_null()
                    {
                        let _tok_guard = WinHandle(shell_tok);
                        let mut primary: HANDLE = null_mut();
                        if DuplicateTokenEx(
                            shell_tok,
                            desired,
                            null(),
                            SECURITY_IMPERSONATION,
                            TOKEN_PRIMARY,
                            &mut primary,
                        ) != 0
                            && !primary.is_null()
                        {
                            return Ok(WinHandle(primary));
                        }
                    }
                }
            }
        }

        // Secondary fallback: query the current split-token's linked Medium-Integrity token.
        unsafe {
            let mut cur_tok: HANDLE = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut cur_tok) != 0
                && !cur_tok.is_null()
            {
                let _cur_guard = WinHandle(cur_tok);
                let mut linked: HANDLE = null_mut();
                let mut ret_len: u32 = 0;
                if GetTokenInformation(
                    cur_tok,
                    TOKEN_LINKED_TOKEN_CLASS,
                    &mut linked as *mut _ as *mut c_void,
                    size_of::<HANDLE>() as u32,
                    &mut ret_len,
                ) != 0
                    && !linked.is_null()
                {
                    let _linked_guard = WinHandle(linked);
                    let mut primary: HANDLE = null_mut();
                    if DuplicateTokenEx(
                        linked,
                        desired,
                        null(),
                        SECURITY_IMPERSONATION,
                        TOKEN_PRIMARY,
                        &mut primary,
                    ) != 0
                        && !primary.is_null()
                    {
                        return Ok(WinHandle(primary));
                    }
                }
            }
        }

        Err("Could not obtain a standard-privilege user token.".to_string())
    }

    fn launch_unelevated_broker(spec_path: &std::path::Path) -> Result<Option<WinHandle>, String> {
        let primary_tok = obtain_unelevated_primary_token()?;
        let exe = std::env::current_exe().map_err(|e| format!("Could not resolve current exe: {e}"))?;
        let exe_s = exe.to_string_lossy();
        let exe_w = to_wide(&exe_s);
        let mut cmd_w = to_wide(&format!("\"{exe_s}\" --elevated-pty \"{}\"", spec_path.to_string_lossy()));

        let mut si: STARTUPINFOW = unsafe { zeroed() };
        si.cb = size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_HIDE as u16;
        let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };

        let ok = unsafe {
            CreateProcessWithTokenW(
                primary_tok.0,
                0,
                exe_w.as_ptr(),
                cmd_w.as_mut_ptr(),
                CREATE_NO_WINDOW,
                null(),
                null(),
                &si,
                &mut pi,
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            return Err(format!(
                "Failed to launch standard-privilege terminal broker (Win32 error {err})."
            ));
        }
        if !pi.hThread.is_null() && pi.hThread != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(pi.hThread);
            }
        }
        let proc_handle = if !pi.hProcess.is_null() && pi.hProcess != INVALID_HANDLE_VALUE {
            Some(WinHandle(pi.hProcess))
        } else {
            None
        };
        Ok(proc_handle)
    }

    pub fn spawn_windows_broker(
        sessions: &Sessions,
        id: u32,
        slot: &Arc<Slot>,
        spec: &ShellSpec,
        cwd: &str,
        extra_env: &[(String, String)],
        elevated: bool,
    ) -> Result<(), String> {
        let (cols, rows, pixel_width, pixel_height) = *slot.size.lock().unwrap();
        let token = generate_auth_token();
        let tag = if elevated { "elev" } else { "std" };
        let pipe_name = format!(
            r"\\.\pipe\byndery-{}-{}-{}",
            tag,
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        );

        let pipe = create_secured_pipe(&pipe_name, !elevated)?;

        let spec_path = std::env::temp_dir().join(format!(
            "byndery-{}-{}-{}.json",
            tag,
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let launch_spec = ElevatedPtySpec {
            token: token.clone(),
            pipe_name,
            file: spec.file.clone(),
            args: spec.args.clone(),
            env: build_merged_env(spec, extra_env),
            cwd: cwd.to_string(),
            cols,
            rows,
            pixel_width,
            pixel_height,
        };
        let payload = serde_json::to_string(&launch_spec).map_err(|e| e.to_string())?;
        std::fs::write(&spec_path, payload)
            .map_err(|e| format!("Failed to write PTY broker launch spec: {e}"))?;
        let spec_guard = SpecFileGuard(Some(spec_path.clone()));

        let broker_proc = if elevated {
            launch_elevated_broker(&spec_path)?
        } else {
            launch_unelevated_broker(&spec_path)?
        };

        wait_for_broker_connect(&pipe, broker_proc.as_ref(), 30_000)?;
        drop(spec_guard);

        // Authenticate the first frame with a bounded timeout before registering the session.
        let mut auth_reader = PipeReader {
            pipe: pipe.clone(),
            timeout_ms: 5_000,
        };
        let auth_frame = read_frame(&mut auth_reader)
            .map_err(|e| format!("Elevated broker authentication failed: {e}"))?
            .ok_or_else(|| "Elevated broker disconnected before authenticating.".to_string())?;
        if auth_frame.0 != FRAME_AUTH || !verify_token(&token, &auth_frame.1) {
            return Err("Elevated broker authentication token mismatch.".to_string());
        }

        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let writer_pipe = pipe.clone();
        std::thread::spawn(move || {
            let mut w = PipeWriter { pipe: writer_pipe };
            while let Ok(frame_bytes) = rx.recv() {
                if w.write_all(&frame_bytes).is_err() {
                    break;
                }
            }
            w.pipe.flush();
        });

        slot.fill(
            Arc::new(ElevatedPtyProc {
                tx: Mutex::new(Some(tx)),
                pipe: pipe.clone(),
            }),
            Some((cols, rows, pixel_width, pixel_height)),
        );

        let out_sessions = sessions.clone();
        let read_pipe = pipe;
        std::thread::spawn(move || {
            let _keep_proc = broker_proc;
            let mut reader = PipeReader {
                pipe: read_pipe,
                timeout_ms: INFINITE,
            };
            let mut exit_code = 1i32;
            loop {
                match read_frame(&mut reader) {
                    Ok(Some((FRAME_OUTPUT, data))) => {
                        out_sessions.output_bytes(id, &data);
                    }
                    Ok(Some((FRAME_EXIT, payload))) => {
                        if let Some(code) = decode_exit(&payload) {
                            exit_code = code;
                        }
                        break;
                    }
                    Ok(Some(_)) => {}
                    Ok(None) | Err(_) => break,
                }
            }
            out_sessions.exited(id, exit_code);
        });

        Ok(())
    }

    fn connect_client_pipe(pipe_name: &str, timeout: Duration) -> io::Result<Arc<OverlappedPipe>> {
        let wide = to_wide(pipe_name);
        let deadline = Instant::now() + timeout;
        loop {
            let h = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    null(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED,
                    null_mut(),
                )
            };
            if !h.is_null() && h != INVALID_HANDLE_VALUE {
                return Ok(OverlappedPipe::new(h, false));
            }
            let err = unsafe { GetLastError() };
            if Instant::now() >= deadline {
                return Err(io::Error::from_raw_os_error(err as i32));
            }
            if err == ERROR_PIPE_BUSY {
                unsafe {
                    WaitNamedPipeW(wide.as_ptr(), 250);
                }
            } else {
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }

    pub fn run_broker(spec_path: &str) -> i32 {
        let raw = std::fs::read_to_string(spec_path);
        // Immediately delete the spec file regardless of parse outcome so the
        // auth token never lingers in %TEMP%.
        let _ = std::fs::remove_file(spec_path);

        let Ok(raw_json) = raw else {
            return 2;
        };
        let Ok(spec) = serde_json::from_str::<ElevatedPtySpec>(&raw_json) else {
            return 2;
        };

        let Ok(pipe) = connect_client_pipe(&spec.pipe_name, Duration::from_secs(10)) else {
            return 3;
        };

        // Send authentication frame first.
        {
            let mut w = PipeWriter { pipe: pipe.clone() };
            if write_frame(&mut w, FRAME_AUTH, spec.token.as_bytes()).is_err() {
                return 4;
            }
        }

        let pair = match native_pty_system().openpty(PtySize {
            rows: spec.rows.max(1),
            cols: spec.cols.max(2),
            pixel_width: spec.pixel_width,
            pixel_height: spec.pixel_height,
        }) {
            Ok(p) => p,
            Err(_) => {
                let mut w = PipeWriter { pipe: pipe.clone() };
                let _ = w.write_all(&encode_exit(1));
                pipe.flush();
                return 5;
            }
        };

        let mut cmd = CommandBuilder::new(&spec.file);
        cmd.args(&spec.args);
        let dir = crate::paths::native(&spec.cwd);
        if dir.is_dir() {
            cmd.cwd(dir);
        }
        for (k, v) in &spec.env {
            if v.is_empty() {
                cmd.env_remove(k);
            } else {
                cmd.env(k, v);
            }
        }

        let mut child = match pair.slave.spawn_command(cmd) {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("\r\nCould not start {}: {e}\r\n", spec.file);
                let mut w = PipeWriter { pipe: pipe.clone() };
                let _ = write_frame(&mut w, FRAME_OUTPUT, msg.as_bytes());
                let _ = w.write_all(&encode_exit(1));
                pipe.flush();
                return 6;
            }
        };
        drop(pair.slave);

        let job = Arc::new(child.process_id().and_then(WinJob::attach_pid));
        let Ok(mut pty_reader) = pair.master.try_clone_reader() else {
            if let Some(j) = job.as_ref() {
                j.terminate();
            }
            return 7;
        };
        let Ok(pty_writer) = pair.master.take_writer() else {
            if let Some(j) = job.as_ref() {
                j.terminate();
            }
            return 7;
        };

        let master = Arc::new(Mutex::new(Some(pair.master)));
        let pty_writer = Arc::new(Mutex::new(pty_writer));
        let killer = Arc::new(Mutex::new(child.clone_killer()));

        // Dedicated writer thread serializes FRAME_OUTPUT and FRAME_EXIT onto the pipe.
        let (out_tx, out_rx) = mpsc::sync_channel::<Vec<u8>>(64);
        let out_pipe = pipe.clone();
        let writer_handle = std::thread::spawn(move || {
            let mut w = PipeWriter { pipe: out_pipe };
            while let Ok(frame_bytes) = out_rx.recv() {
                if w.write_all(&frame_bytes).is_err() {
                    break;
                }
            }
            w.pipe.flush();
        });

        // PTY output -> pipe.
        let (pty_eof_tx, pty_eof_rx) = mpsc::channel::<()>();
        let pty_out_tx = out_tx.clone();
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match pty_reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if pty_out_tx
                            .send(encode_frame(FRAME_OUTPUT, &buf[..n]))
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
            let _ = pty_eof_tx.send(());
        });

        // Pipe input / resize / kill -> PTY. If the host pipe drops, terminate the
        // elevated Job Object immediately so no orphan elevated process survives.
        let in_pipe = pipe.clone();
        let in_master = master.clone();
        let in_writer = pty_writer.clone();
        let in_killer = killer.clone();
        let in_job = job.clone();
        std::thread::spawn(move || {
            let mut reader = PipeReader {
                pipe: in_pipe,
                timeout_ms: INFINITE,
            };
            loop {
                match read_frame(&mut reader) {
                    Ok(Some((FRAME_INPUT, data))) => {
                        if let Ok(mut w) = in_writer.lock() {
                            let _ = w.write_all(&data);
                            let _ = w.flush();
                        }
                    }
                    Ok(Some((FRAME_RESIZE, payload))) => {
                        if let Some((cols, rows, pixel_width, pixel_height)) =
                            decode_resize(&payload)
                        {
                            if cols >= 2 && rows >= 1 {
                                if let Ok(m) = in_master.lock() {
                                    if let Some(pty_master) = m.as_ref() {
                                        let _ = pty_master.resize(PtySize {
                                            rows,
                                            cols,
                                            pixel_width,
                                            pixel_height,
                                        });
                                    }
                                }
                            }
                        }
                    }
                    Ok(Some((FRAME_KILL, _))) | Ok(None) | Err(_) => {
                        if let Some(j) = in_job.as_ref() {
                            j.terminate();
                        }
                        if let Ok(mut k) = in_killer.lock() {
                            let _ = k.kill();
                        }
                        break;
                    }
                    Ok(Some(_)) => {}
                }
            }
        });

        let exit_code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(1);
        // Drain final ConPTY output before closing master.
        if pty_eof_rx.recv_timeout(Duration::from_millis(300)).is_err() {
            *master.lock().unwrap() = None;
            let _ = pty_eof_rx.recv_timeout(Duration::from_millis(500));
        }

        if let Some(j) = job.as_ref() {
            j.terminate();
        }
        let _ = out_tx.send(encode_exit(exit_code));
        drop(out_tx);
        let _ = writer_handle.join();
        pipe.cancel_io();
        exit_code
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn frame_round_trip_and_helpers() {
        let mut wire = Vec::new();
        write_frame(&mut wire, FRAME_AUTH, b"deadbeef").unwrap();
        write_frame(&mut wire, FRAME_OUTPUT, b"hello \x1b[32madmin\x1b[0m\r\n").unwrap();
        wire.extend_from_slice(&encode_resize(120, 40, 960, 640));
        write_frame(&mut wire, FRAME_INPUT, b"whoami\r").unwrap();
        write_frame(&mut wire, FRAME_KILL, &[]).unwrap();
        wire.extend_from_slice(&encode_exit(0));

        let mut cursor = Cursor::new(wire);
        assert_eq!(read_frame(&mut cursor).unwrap(), Some((FRAME_AUTH, b"deadbeef".to_vec())));
        assert_eq!(
            read_frame(&mut cursor).unwrap(),
            Some((FRAME_OUTPUT, b"hello \x1b[32madmin\x1b[0m\r\n".to_vec()))
        );
        let (rk, rp) = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(rk, FRAME_RESIZE);
        assert_eq!(decode_resize(&rp), Some((120, 40, 960, 640)));
        assert_eq!(read_frame(&mut cursor).unwrap(), Some((FRAME_INPUT, b"whoami\r".to_vec())));
        assert_eq!(read_frame(&mut cursor).unwrap(), Some((FRAME_KILL, vec![])));
        let (ek, ep) = read_frame(&mut cursor).unwrap().unwrap();
        assert_eq!(ek, FRAME_EXIT);
        assert_eq!(decode_exit(&ep), Some(0));
        // Clean EOF returns Ok(None).
        assert_eq!(read_frame(&mut cursor).unwrap(), None);
    }

    #[test]
    fn frame_rejects_oversized_and_truncated() {
        let mut oversized = vec![FRAME_OUTPUT];
        oversized.extend_from_slice(&((MAX_FRAME_SIZE as u32) + 1).to_le_bytes());
        let err = read_frame(&mut Cursor::new(oversized)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);

        let truncated_hdr = vec![FRAME_OUTPUT, 0x05, 0x00];
        let err2 = read_frame(&mut Cursor::new(truncated_hdr)).unwrap_err();
        assert_eq!(err2.kind(), io::ErrorKind::UnexpectedEof);

        let truncated_body = vec![FRAME_OUTPUT, 10, 0, 0, 0, 1, 2, 3];
        let err3 = read_frame(&mut Cursor::new(truncated_body)).unwrap_err();
        assert_eq!(err3.kind(), io::ErrorKind::UnexpectedEof);

        assert_eq!(decode_resize(&[0, 1, 2]), None);
        assert_eq!(decode_exit(&[1, 2]), None);
    }

    #[test]
    fn auth_token_generation_and_verification() {
        let tok1 = generate_auth_token();
        let tok2 = generate_auth_token();
        assert_eq!(tok1.len(), 64);
        assert!(tok1.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(tok1, tok2);

        assert!(verify_token(&tok1, tok1.as_bytes()));
        assert!(!verify_token(&tok1, tok2.as_bytes()));
        assert!(!verify_token(&tok1, &tok1.as_bytes()[..63]));
        assert!(!verify_token("", b""));

        let mut flipped = tok1.clone().into_bytes();
        flipped[0] ^= 0x01;
        assert!(!verify_token(&tok1, &flipped));
    }

    #[test]
    fn unix_sudo_wrapping_uses_usr_bin_env() {
        let spec = ShellSpec {
            name: "zsh".into(),
            file: "/bin/zsh".into(),
            args: vec!["-l".into(), "-i".into()],
            env: BTreeMap::from([("ZDOTDIR".into(), "/tmp/z".into())]),
            integrated: true,
            msys: None,
            wsl: None,
        };
        if !is_process_elevated() {
            let wrapped = wrap_unix_sudo(
                &spec,
                &[("BYNDERY_CD_FILE".into(), "/tmp/cd-1".into())],
            );
            assert_eq!(wrapped.file, "sudo");
            assert_eq!(wrapped.args[0], "--");
            assert_eq!(wrapped.args[1], "/usr/bin/env");
            assert!(wrapped.args.contains(&"ZDOTDIR=/tmp/z".to_string()));
            assert!(wrapped.args.contains(&"BYNDERY_CD_FILE=/tmp/cd-1".to_string()));
            let tail = &wrapped.args[wrapped.args.len() - 3..];
            assert_eq!(tail, ["/bin/zsh", "-l", "-i"]);
            assert_eq!(wrapped.name, "zsh");
            assert!(wrapped.integrated);
        }
    }

    #[test]
    fn prepare_elevated_spec_injects_wsl_root_user() {
        let wsl_spec = ShellSpec {
            name: "wsl".into(),
            file: "wsl.exe".into(),
            args: vec!["-d".into(), "Ubuntu".into()],
            env: BTreeMap::new(),
            integrated: false,
            msys: None,
            wsl: Some("Ubuntu".into()),
        };
        assert_eq!(
            prepare_elevated_spec(&wsl_spec).args,
            vec!["-d", "Ubuntu", "-u", "root"]
        );

        let wsl_with_cmd = ShellSpec {
            args: vec!["-d".into(), "Ubuntu".into(), "--".into(), "bash".into(), "-l".into()],
            ..wsl_spec.clone()
        };
        assert_eq!(
            prepare_elevated_spec(&wsl_with_cmd).args,
            vec!["-d", "Ubuntu", "-u", "root", "--", "bash", "-l"]
        );

        let wsl_custom_user = ShellSpec {
            args: vec!["-d".into(), "Ubuntu".into(), "--user=alice".into(), "-e".into(), "zsh".into()],
            wsl: None,
            ..wsl_spec.clone()
        };
        assert_eq!(
            prepare_elevated_spec(&wsl_custom_user).args,
            vec!["-d", "Ubuntu", "-u", "root", "-e", "zsh"]
        );

        let non_wsl = ShellSpec {
            name: "cmd".into(),
            file: r"C:\Windows\System32\cmd.exe".into(),
            args: vec!["/K".into()],
            env: BTreeMap::new(),
            integrated: false,
            msys: None,
            wsl: None,
        };
        assert_eq!(prepare_elevated_spec(&non_wsl).args, vec!["/K"]);
    }

    #[test]
    fn elevated_spec_serde_round_trip() {
        let spec = ElevatedPtySpec {
            token: "a".repeat(64),
            pipe_name: r"\\.\pipe\byndery-elev-123-abc".into(),
            file: r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe".into(),
            args: vec!["-NoLogo".into()],
            env: BTreeMap::from([("TERM_PROGRAM".into(), "byndery".into())]),
            cwd: "C:/Users/me".into(),
            cols: 120,
            rows: 30,
            pixel_width: 0,
            pixel_height: 0,
        };
        let encoded = serde_json::to_string(&spec).unwrap();
        let decoded: ElevatedPtySpec = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, spec);
    }

    #[cfg(windows)]
    #[test]
    fn windows_sid_and_sddl_build_cleanly() {
        let sid = current_user_sid_string().expect("current user SID");
        assert!(sid.starts_with("S-1-"));
        let sddl = format!("D:P(A;;GA;;;{sid})(A;;GA;;;BA)");
        assert!(WinSecurityDescriptor::from_sddl(&sddl).is_some());
        let med_sddl = format!("D:P(A;;GA;;;{sid})(A;;GA;;;BA)S:(ML;;NW;;;ME)");
        assert!(WinSecurityDescriptor::from_sddl(&med_sddl).is_some());
    }
}
