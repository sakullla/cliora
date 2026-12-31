//! Independent per-user local IPC for Agent Team coordination.
//!
//! Physically isolated from `src-tauri/src/secrets/ipc.rs`:
//! - Unix: `0o700` directory under `<data_dir>/com.cliora.desktop/team-broker/team.sock`
//!   with `0o600` socket permissions.
//! - Windows: `\\.\pipe\cliora-team-broker-<sid_hash>` with `PIPE_REJECT_REMOTE_CLIENTS`
//!   and the current-user/SYSTEM DACL from `crate::windows_security::pipe_security()`.
//!
//! Every team member receives a per-session random bearer token; unknown or
//! revoked tokens are rejected before touching any database state. The listener
//! starts lazily only when an active team needs it and stops cleanly with zero
//! residual socket files when no live team remains.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::team::store::CreateTeamTaskInput;

pub const PROTOCOL_VERSION: u32 = 1;
pub const CODE_OK: &str = "ok";
pub const CODE_PROTOCOL: &str = "protocol_invalid";
pub const CODE_UNAUTHORIZED: &str = "unauthorized";
pub const CODE_BUSY: &str = "broker_busy";
pub const CODE_OFFLINE: &str = "broker_offline";
pub const CODE_ERROR: &str = "team_error";

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const MAX_RESPONSE_BYTES: usize = 512 * 1024;
const MAX_CONNECTIONS: usize = 16;
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(40);
const IO_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum TeamIpcOperation {
    TeamStatus {
        #[serde(default)]
        offset: u32,
    },
    ListReadyTasks {
        #[serde(default)]
        offset: u32,
    },
    TaskContext {
        #[serde(rename = "taskId")]
        task_id: String,
    },
    CreateTasks {
        #[serde(rename = "requestId", default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        tasks: Vec<CreateTeamTaskInput>,
    },
    UpdateTask {
        patch: super::store::LeadTaskPatch,
    },
    ClaimTask {
        #[serde(rename = "taskId")]
        task_id: String,
    },
    CompleteTask {
        #[serde(rename = "taskId")]
        task_id: String,
        #[serde(rename = "resultSummary", default)]
        result_summary: String,
        #[serde(rename = "reviewerDecision", default)]
        reviewer_decision: Option<String>,
        #[serde(rename = "reviewerNotes", default)]
        reviewer_notes: Option<String>,
    },
    SendMessage {
        #[serde(rename = "inboxOnly", default, skip_serializing_if = "std::ops::Not::not")]
        inbox_only: bool,
        #[serde(rename = "requestId", default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(rename = "toMemberId", default)]
        to_member_id: Option<String>,
        #[serde(rename = "taskId", default)]
        task_id: Option<String>,
        #[serde(default)]
        subject: Option<String>,
        body: String,
    },
    ReadInbox {
        #[serde(rename = "includeRead", default)]
        include_read: bool,
        #[serde(rename = "messageId", default)]
        message_id: Option<String>,
        #[serde(rename = "beforeMessageId", default)]
        before_message_id: Option<String>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamIpcRequest {
    pub version: u32,
    pub token: String,
    pub operation: TeamIpcOperation,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamIpcResponse {
    pub ok: bool,
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl TeamIpcResponse {
    pub fn success(data: Value) -> Self {
        Self {
            ok: true,
            code: CODE_OK.to_owned(),
            message: String::new(),
            data: Some(data),
        }
    }

    pub fn failure(code: &str, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            code: code.to_owned(),
            message: message.into(),
            data: None,
        }
    }
}

/// Authenticated session grant bound to one member's single-session token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MemberTokenGrant {
    pub team_id: String,
    pub member_id: String,
    pub session_id: Option<String>,
}

/// In-memory registry of active single-session member tokens. Tokens are never
/// written to SQLite or restore records.
#[derive(Default)]
pub struct TokenRegistry {
    grants: Mutex<HashMap<String, MemberTokenGrant>>,
}

impl TokenRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn issue(&self, team_id: &str, member_id: &str, session_id: Option<&str>) -> Result<String, String> {
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        let token = crate::hex_lower(&bytes);
        let mut map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        if map.values().any(|grant| {
            (grant.team_id == team_id && grant.member_id == member_id)
                || (session_id.is_some() && session_id == grant.session_id.as_deref())
        }) {
            return Err("团队成员已启动或正在启动，请勿重复启动".into());
        }
        map.insert(
            token.clone(),
            MemberTokenGrant {
                team_id: team_id.to_owned(),
                member_id: member_id.to_owned(),
                session_id: session_id.map(ToOwned::to_owned),
            },
        );
        Ok(token)
    }

    pub fn bind_session(&self, token: &str, team_id: &str, member_id: &str, session_id: &str) -> bool {
        let mut map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        if session_id.trim().is_empty() || map.values().any(|grant| grant.session_id.as_deref() == Some(session_id)) {
            return false;
        }
        let Some(grant) = map.get_mut(token) else { return false; };
        if grant.team_id != team_id || grant.member_id != member_id || grant.session_id.is_some() {
            return false;
        }
        grant.session_id = Some(session_id.to_owned());
        true
    }

    pub fn find_session(&self, session_id: &str) -> Option<MemberTokenGrant> {
        if session_id.is_empty() {
            return None;
        }
        let map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        map.values()
            .find(|grant| grant.session_id.as_deref() == Some(session_id))
            .cloned()
    }

    pub fn verify(&self, token: &str) -> Option<MemberTokenGrant> {
        if token.is_empty() {
            return None;
        }
        let map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        map.get(token).cloned()
    }

    pub(super) fn mask_tokens(&self, mut text: String) -> String {
        if text.len() >= 64 {
            let grants = self.grants.lock().unwrap_or_else(|e| e.into_inner());
            for token in grants.keys() {
                if text.contains(token) {
                    text = text.replace(token, "[REDACTED]");
                }
            }
        }
        text
    }

    pub fn revoke_token(&self, token: &str) {
        let mut map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(token);
    }

    pub fn revoke_member(&self, team_id: &str, member_id: &str) {
        let mut map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, grant| !(grant.team_id == team_id && grant.member_id == member_id));
    }

    pub fn revoke_session(&self, session_id: &str) -> Option<MemberTokenGrant> {
        let mut map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        let found_token = map
            .iter()
            .find(|(_, grant)| grant.session_id.as_deref() == Some(session_id))
            .map(|(token, _)| token.clone());
        found_token.and_then(|token| map.remove(&token))
    }

    pub fn revoke_team(&self, team_id: &str) {
        let mut map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, grant| grant.team_id != team_id);
    }

    pub(super) fn has_team(&self, team_id: &str) -> bool {
        let map = self.grants.lock().unwrap_or_else(|e| e.into_inner());
        map.values().any(|grant| grant.team_id == team_id)
    }

    pub fn is_empty(&self) -> bool {
        self.grants.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
    }

    pub fn clear(&self) {
        self.grants.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

pub trait TeamIpcHandler: Send + Sync + 'static {
    fn handle(&self, grant: MemberTokenGrant, operation: TeamIpcOperation) -> TeamIpcResponse;
}

pub struct TeamIpcServer {
    address: String,
    stopped: Arc<AtomicBool>,
    join: Mutex<Option<thread::JoinHandle<()>>>,
}

impl TeamIpcServer {
    pub fn start(
        address: Option<String>,
        tokens: Arc<TokenRegistry>,
        handler: Arc<dyn TeamIpcHandler>,
    ) -> Result<Self, String> {
        Self::start_with_io_timeout(address, tokens, handler, IO_TIMEOUT)
    }

    pub(crate) fn start_with_io_timeout(
        address: Option<String>,
        tokens: Arc<TokenRegistry>,
        handler: Arc<dyn TeamIpcHandler>,
        io_timeout: Duration,
    ) -> Result<Self, String> {
        let address = match address {
            Some(addr) if !addr.trim().is_empty() => addr,
            _ => default_address()?,
        };
        platform::prepare_bind(&address)?;
        let listener = platform::Listener::bind(&address)?;
        platform::restrict(&address)?;
        // Block in the OS until a client arrives. stop() opens one local
        // connection to release accept without an idle polling timer.
        listener.set_blocking(true)?;

        let stopped = Arc::new(AtomicBool::new(false));
        let stop_flag = stopped.clone();
        let active_conns = Arc::new(AtomicUsize::new(0));
        let addr_clone = address.clone();

        let handle = thread::Builder::new()
            .name("cliora-team-ipc".into())
            .spawn(move || {
                while !stop_flag.load(Ordering::SeqCst) {
                    match listener.accept(&stop_flag) {
                        Some(mut stream) => {
                            if stop_flag.load(Ordering::SeqCst) {
                                break;
                            }
                            let Some(slot) = Slot::acquire(&active_conns, MAX_CONNECTIONS) else {
                                let _ = stream.set_io_timeout(Some(io_timeout));
                                let _ = write_frame(
                                    &mut stream,
                                    &TeamIpcResponse::failure(CODE_BUSY, "团队协调通道繁忙，请稍后重试"),
                                );
                                continue;
                            };
                            let tokens = tokens.clone();
                            let handler = handler.clone();
                            let _ = thread::Builder::new()
                                .name("cliora-team-ipc-conn".into())
                                .spawn(move || {
                                    let _slot = slot;
                                    serve_connection(stream, tokens, handler, io_timeout);
                                });
                        }
                        None => {
                            if stop_flag.load(Ordering::SeqCst) {
                                break;
                            }
                            thread::sleep(ACCEPT_ERROR_BACKOFF);
                        }
                    }
                }
                drop(listener);
                platform::remove(&addr_clone);
            })
            .map_err(|e| format!("无法启动团队协调 IPC 监听线程：{e}"))?;

        Ok(Self {
            address,
            stopped,
            join: Mutex::new(Some(handle)),
        })
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    pub fn stop(&self) {
        let _ = self.try_stop();
    }

    pub(super) fn try_stop(&self) -> Result<(), String> {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let mut finished = true;
        // On Windows, `ConnectNamedPipe` blocks synchronously; a local probe wakes
        // the accept loop immediately instead of stalling for `STOP_TIMEOUT` and leaking.
        platform::wake_listener(&self.address);
        if let Some(handle) = self.join.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let deadline = Instant::now() + STOP_TIMEOUT;
            let mut next_poke = Instant::now() + Duration::from_millis(50);
            while !handle.is_finished() && Instant::now() < deadline {
                if Instant::now() >= next_poke {
                    platform::wake_listener(&self.address);
                    next_poke = Instant::now() + Duration::from_millis(100);
                }
                thread::sleep(Duration::from_millis(10));
            }
            finished = handle.is_finished();
            if finished {
                let _ = handle.join();
            }
        }
        platform::remove(&self.address);
        if finished {
            Ok(())
        } else {
            Err("无法停止团队协调服务，请稍后重试".into())
        }
    }
}

impl Drop for TeamIpcServer {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn acquire(counter: &Arc<AtomicUsize>, limit: usize) -> Option<Self> {
        let slot = Self(counter.clone());
        if counter.fetch_add(1, Ordering::SeqCst) < limit {
            Some(slot)
        } else {
            None
        }
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn serve_connection(
    mut stream: platform::Stream,
    tokens: Arc<TokenRegistry>,
    handler: Arc<dyn TeamIpcHandler>,
    io_timeout: Duration,
) {
    let _ = stream.set_io_timeout(Some(io_timeout));
    let request = match read_frame(&mut stream, MAX_REQUEST_BYTES, Some(io_timeout)).and_then(
        |bytes| {
            serde_json::from_slice::<TeamIpcRequest>(&bytes)
                .map_err(|_| "团队协调请求格式无效".to_owned())
        },
    ) {
        Ok(req) => req,
        Err(message) => {
            let _ = write_frame(&mut stream, &TeamIpcResponse::failure(CODE_PROTOCOL, message));
            return;
        }
    };
    if request.version != PROTOCOL_VERSION {
        let _ = write_frame(
            &mut stream,
            &TeamIpcResponse::failure(CODE_PROTOCOL, "团队协调协议版本不受支持"),
        );
        return;
    }
    let Some(grant) = tokens.verify(&request.token).filter(|grant| grant.session_id.is_some()) else {
        let _ = write_frame(
            &mut stream,
            &TeamIpcResponse::failure(CODE_UNAUTHORIZED, "团队会话令牌无效或已失效"),
        );
        return;
    };
    let response = handler.handle(grant, request.operation);
    let _ = write_frame(&mut stream, &response);
}

fn read_frame(
    reader: &mut impl Read,
    max: usize,
    timeout: Option<Duration>,
) -> Result<Vec<u8>, String> {
    let deadline = timeout.map(|d| Instant::now() + d);
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(limit) = deadline {
            if Instant::now() >= limit {
                return Err("读取团队协调请求超时".into());
            }
        }
        match reader.read(&mut chunk) {
            Ok(0) => return Err("连接已关闭".into()),
            Ok(read) => {
                let line_end = chunk[..read].iter().position(|b| *b == b'\n');
                let size = line_end.unwrap_or(read);
                if size > max.saturating_sub(bytes.len()) {
                    return Err("消息超过上限".into());
                }
                bytes.extend_from_slice(&chunk[..size]);
                if line_end.is_some() {
                    return Ok(bytes);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                return Err("读取团队协调请求超时".into());
            }
            Err(_) => return Err("无法读取消息".into()),
        }
    }
}

fn write_frame(writer: &mut impl Write, response: &TeamIpcResponse) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(response).map_err(|_| "无法序列化团队响应".to_owned())?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        bytes = serde_json::to_vec(&TeamIpcResponse::failure(
            CODE_PROTOCOL,
            "团队协调响应超过上限",
        ))
        .map_err(|_| "无法序列化团队响应".to_owned())?;
    }
    bytes.push(b'\n');
    writer
        .write_all(&bytes)
        .and_then(|_| writer.flush())
        .map_err(|_| "无法写入团队响应".to_owned())
}

/// Client call to the running Team IPC broker at `address` (or default per-user address).
pub fn call(
    address: Option<&str>,
    token: &str,
    operation: TeamIpcOperation,
) -> Result<TeamIpcResponse, String> {
    let resolved = match address {
        Some(addr) if !addr.trim().is_empty() => addr.trim().to_owned(),
        _ => default_address()?,
    };
    let mut stream = platform::Stream::connect(&resolved)
        .map_err(|_| "团队已暂停：Cliora 未运行或团队协调已停止，请等待用户在桌面端继续".to_owned())?;
    // A command gate is synchronous and can run until its own deadline.
    let timeout = if matches!(operation, TeamIpcOperation::CompleteTask { .. }) {
        Duration::from_secs(super::scheduler::MAX_GATE_TIMEOUT_SECS + 15)
    } else {
        IO_TIMEOUT
    };
    stream.set_io_timeout(Some(timeout)).map_err(|_| "无法设置本机团队协调通道超时")?;
    let request = TeamIpcRequest {
        version: PROTOCOL_VERSION,
        token: token.to_owned(),
        operation,
    };
    let mut bytes = serde_json::to_vec(&request).map_err(|_| "无法整理团队请求".to_owned())?;
    if bytes.len() > MAX_REQUEST_BYTES {
        return Err("团队协调请求超过体积上限".into());
    }
    bytes.push(b'\n');
    stream
        .write_all(&bytes)
        .and_then(|_| stream.flush())
        .map_err(|_| "无法发送请求到本机团队协调通道".to_owned())?;
    let reply = read_frame(&mut stream, MAX_RESPONSE_BYTES, Some(timeout))?;
    serde_json::from_slice(&reply).map_err(|_| "本机团队协调通道返回了无法识别的结果".to_owned())
}

pub fn default_address() -> Result<String, String> {
    platform::default_address()
}

pub fn transport() -> &'static str {
    platform::TRANSPORT
}

#[cfg(unix)]
mod platform {
    use std::io::{self, Read, Write};
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::AtomicBool;
    use std::time::Duration;

    pub const TRANSPORT: &str = "unix_socket";

    pub fn default_address() -> Result<String, String> {
        #[cfg(test)]
        let root = std::env::temp_dir().join(format!("cliora-team-broker-test-{}", std::process::id()));
        #[cfg(not(test))]
        let root = dirs::data_dir()
            .ok_or("无法定位本机数据目录")?
            .join("com.cliora.desktop")
            .join("team-broker");
        ensure_private_dir(&root)?;
        Ok(root.join("team.sock").to_string_lossy().into_owned())
    }

    fn ensure_private_dir(dir: &Path) -> Result<(), String> {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(dir)
            .map_err(|_| "无法创建本机团队协调目录".to_owned())?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "无法限制本机团队协调目录权限".to_owned())?;
        Ok(())
    }

    pub fn prepare_bind(address: &str) -> Result<(), String> {
        let path = PathBuf::from(address);
        if let Some(parent) = path.parent() {
            ensure_private_dir(parent)?;
        }
        if path.exists() {
            if UnixStream::connect(&path).is_ok() {
                return Err("本机团队协调通道已被占用".into());
            }
            let _ = std::fs::remove_file(&path);
        }
        Ok(())
    }

    pub fn restrict(address: &str) -> Result<(), String> {
        std::fs::set_permissions(address, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| "无法限制本机团队协调 Socket 权限".to_owned())
    }

    pub fn remove(address: &str) {
        let _ = std::fs::remove_file(address);
    }

    pub fn wake_listener(address: &str) {
        let _ = UnixStream::connect(address);
    }

    pub struct Stream(UnixStream);

    impl Stream {
        pub fn connect(address: &str) -> Result<Self, String> {
            UnixStream::connect(address)
                .map(Self)
                .map_err(|_| "未找到本机团队协调通道".to_owned())
        }

        pub fn set_io_timeout(&mut self, timeout: Option<Duration>) -> io::Result<()> {
            self.0.set_read_timeout(timeout)?;
            self.0.set_write_timeout(timeout)?;
            Ok(())
        }
    }

    impl Read for Stream {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            self.0.read(buf)
        }
    }

    impl Write for Stream {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.write(buf)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.0.flush()
        }
    }

    pub struct Listener(UnixListener);

    impl Listener {
        pub fn bind(address: &str) -> Result<Self, String> {
            UnixListener::bind(address)
                .map(Self)
                .map_err(|_| "无法建立本机团队协调 Socket".to_owned())
        }

        pub fn accept(&self, _stopped: &AtomicBool) -> Option<Stream> {
            let (stream, _) = self.0.accept().ok()?;
            stream.set_nonblocking(false).ok()?;
            Some(Stream(stream))
        }

        pub fn set_blocking(&self, blocking: bool) -> Result<(), String> {
            self.0
                .set_nonblocking(!blocking)
                .map_err(|_| "无法设置本机团队协调 Socket 状态".to_owned())
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::OsStr;
    use std::io::{self, Read, Write};
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    use sha2::{Digest, Sha256};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, HANDLE,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, WriteFile, FILE_GENERIC_READ, FILE_GENERIC_WRITE, OPEN_EXISTING,
        PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, PeekNamedPipe, WaitNamedPipeW, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };

    pub const TRANSPORT: &str = "named_pipe";

    fn wide(text: &str) -> Vec<u16> {
        OsStr::new(text).encode_wide().chain([0]).collect()
    }

    pub fn default_address() -> Result<String, String> {
        let sid = crate::windows_security::current_sid()?;
        let mut hasher = Sha256::new();
        hasher.update(sid.as_bytes());
        let hash: String = hasher
            .finalize()
            .iter()
            .take(8)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        #[cfg(test)]
        return Ok(format!(r"\\.\pipe\cliora-team-broker-{hash}-test-{}", std::process::id()));
        #[cfg(not(test))]
        Ok(format!(r"\\.\pipe\cliora-team-broker-{hash}"))
    }

    pub fn prepare_bind(_address: &str) -> Result<(), String> {
        Ok(())
    }

    pub fn restrict(_address: &str) -> Result<(), String> {
        Ok(())
    }

    pub fn remove(_address: &str) {}

    /// Perform a single non-waiting local client probe to unblock a synchronous
    /// `ConnectNamedPipe` call so the listener thread exits immediately on stop.
    pub fn wake_listener(address: &str) {
        let path = wide(address);
        let handle = unsafe {
            CreateFileW(
                path.as_ptr(),
                FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        if handle != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(handle) };
        }
    }

    #[derive(Clone, Copy)]
    struct Handle(HANDLE);

    // SAFETY: `Handle` owns a unique kernel handle value passed across threads one owner at a time.
    unsafe impl Send for Handle {}

    pub struct Stream {
        handle: Handle,
        read_timeout: Option<Duration>,
    }

    impl Drop for Stream {
        fn drop(&mut self) {
            if self.handle.0 != INVALID_HANDLE_VALUE && !self.handle.0.is_null() {
                unsafe { CloseHandle(self.handle.0) };
                self.handle.0 = INVALID_HANDLE_VALUE;
            }
        }
    }

    impl Stream {
        fn new(handle: Handle) -> Self {
            Self {
                handle,
                read_timeout: None,
            }
        }

        pub fn connect(name: &str) -> Result<Self, String> {
            let path = wide(name);
            for attempt in 0..2 {
                let handle = unsafe {
                    CreateFileW(
                        path.as_ptr(),
                        FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                        0,
                        std::ptr::null(),
                        OPEN_EXISTING,
                        0,
                        std::ptr::null_mut(),
                    )
                };
                if handle != INVALID_HANDLE_VALUE {
                    return Ok(Self::new(Handle(handle)));
                }
                if unsafe { GetLastError() } == ERROR_PIPE_BUSY && attempt == 0 {
                    unsafe { WaitNamedPipeW(path.as_ptr(), 5_000) };
                    continue;
                }
                return Err("未找到正在运行的本机团队协调通道".into());
            }
            Err("未找到正在运行的本机团队协调通道".into())
        }

        pub fn set_io_timeout(&mut self, timeout: Option<Duration>) -> io::Result<()> {
            self.read_timeout = timeout;
            Ok(())
        }
    }

    impl Read for Stream {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if let Some(timeout) = self.read_timeout {
                let deadline = Instant::now() + timeout;
                loop {
                    let mut available = 0u32;
                    let ok = unsafe {
                        PeekNamedPipe(
                            self.handle.0,
                            std::ptr::null_mut(),
                            0,
                            std::ptr::null_mut(),
                            &mut available,
                            std::ptr::null_mut(),
                        )
                    };
                    if ok == 0 {
                        return Err(io::Error::last_os_error());
                    }
                    if available > 0 {
                        break;
                    }
                    if Instant::now() >= deadline {
                        return Err(io::Error::new(
                            io::ErrorKind::TimedOut,
                            "named pipe read timed out",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            let mut read = 0u32;
            let ok = unsafe {
                ReadFile(
                    self.handle.0,
                    buf.as_mut_ptr(),
                    buf.len().min(u32::MAX as usize) as u32,
                    &mut read,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(read as usize)
        }
    }

    impl Write for Stream {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let mut written = 0u32;
            for chunk in buf.chunks(32 * 1024) {
                let ok = unsafe {
                    WriteFile(
                        self.handle.0,
                        chunk.as_ptr(),
                        chunk.len() as u32,
                        &mut written,
                        std::ptr::null_mut(),
                    )
                };
                if ok == 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn create_instance(name: &[u16]) -> Result<HANDLE, String> {
        let descriptor = crate::windows_security::pipe_security()?;
        let attributes = descriptor.attributes();
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                64 * 1024,
                64 * 1024,
                0,
                &attributes,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err("无法建立本机团队协调命名管道".into());
        }
        Ok(handle)
    }

    pub struct Listener {
        name: Vec<u16>,
        pending: Mutex<Handle>,
    }

    impl Drop for Listener {
        fn drop(&mut self) {
            if let Ok(mut pending) = self.pending.lock() {
                if pending.0 != INVALID_HANDLE_VALUE && !pending.0.is_null() {
                    unsafe { CloseHandle(pending.0) };
                    pending.0 = INVALID_HANDLE_VALUE;
                }
            }
        }
    }

    impl Listener {
        pub fn bind(address: &str) -> Result<Self, String> {
            let name = wide(address);
            let handle = create_instance(&name)?;
            Ok(Self {
                name,
                pending: Mutex::new(Handle(handle)),
            })
        }

        pub fn accept(&self, stopped: &AtomicBool) -> Option<Stream> {
            let handle = *self.pending.lock().ok()?;
            if handle.0 == INVALID_HANDLE_VALUE || handle.0.is_null() {
                return None;
            }
            if unsafe { ConnectNamedPipe(handle.0, std::ptr::null_mut()) } == 0
                && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED
            {
                return None;
            }
            if stopped.load(Ordering::SeqCst) {
                if let Ok(mut pending) = self.pending.lock() {
                    *pending = Handle(INVALID_HANDLE_VALUE);
                }
                drop(Stream::new(handle));
                return None;
            }
            match create_instance(&self.name) {
                Ok(next) => {
                    if let Ok(mut pending) = self.pending.lock() {
                        *pending = Handle(next);
                    }
                }
                Err(_) => {
                    if let Ok(mut pending) = self.pending.lock() {
                        *pending = Handle(INVALID_HANDLE_VALUE);
                    }
                    drop(Stream::new(handle));
                    return None;
                }
            }
            Some(Stream::new(handle))
        }

        pub fn set_blocking(&self, _: bool) -> Result<(), String> {
            Ok(())
        }
    }
}
