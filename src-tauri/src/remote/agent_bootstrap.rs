//! Dual-OS (POSIX + Windows PowerShell) silent remote agent bootstrapper.
//!
//! Design invariants:
//! - Single `ssh -T` connection per host; explicitly disables OpenSSH
//!   `ControlMaster`/`ControlPath` so multiplexing is uniformly owned by
//!   `cliora-agent-v1` across Windows, macOS, and Linux.
//! - Fast path: passes known `expected_sha256` and immediately `exec`s into
//!   `--stdio` inside the same SSH process with zero extra probe round-trips.
//! - Single-connection install path: if missing or mismatched, streams the
//!   minisign-verified binary over the same SSH stdin, atomically verifies and
//!   installs it into a private directory, and immediately enters `--stdio`.
//! - Remembers detected OS flavor (`Posix` vs `Windows`) per target identity so
//!   Windows targets skip POSIX probing on reconnect.
//! - Strict failure boundary (R5): never falls back to legacy per-command SSH.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(all(unix, test))]
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use base64::Engine;

use super::agent_protocol::{
    read_frame, write_frame, Frame, FrameKind, RpcError, WelcomeMessage, PROTOCOL_VERSION,
};
use super::agent_store::{self, AgentStoreConfig, AgentTarget};
use super::operations::{self, Context};
use super::{password, proxy, RemoteError, RemoteTarget};

const POSIX_SCRIPT: &str = include_str!("agent_bootstrap.sh");
const WINDOWS_SCRIPT: &str = include_str!("agent_bootstrap.ps1");
const MAX_WINDOWS_COMMAND_LEN: usize = 7800;
const MAX_STDERR_BYTES: usize = 16 * 1024;
const MAX_BOOTSTRAP_LINE_BYTES: usize = 2048;
// Installs send the whole binary. On slow connections use a lower rate than
// an ordinary RPC so the SSH path can deliver a sustained upload.
const SLOW_INSTALL_PAUSE: Duration = Duration::from_millis(40);
pub(super) const RPC_BULK_PAUSE: Duration = Duration::from_millis(10);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OsFlavor {
    Posix,
    Windows,
}

#[derive(Clone, Debug)]
struct TargetHint {
    target_id: String,
    flavor: OsFlavor,
    agent_target: Option<AgentTarget>,
    pace_bulk_writes: bool,
}

fn target_hints() -> &'static Mutex<HashMap<String, TargetHint>> {
    static HINTS: LazyLock<Mutex<HashMap<String, TargetHint>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    &HINTS
}

pub fn remembered_flavor(identity: &str) -> Option<OsFlavor> {
    target_hints()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(identity)
        .map(|hint| hint.flavor)
}

pub fn remembered_agent_target(identity: &str) -> Option<AgentTarget> {
    target_hints()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(identity)
        .and_then(|hint| hint.agent_target)
}

pub fn remember_target_hint(
    identity: &str,
    target_id: &str,
    flavor: OsFlavor,
    agent_target: Option<AgentTarget>,
) {
    let mut hints = target_hints().lock().unwrap_or_else(|e| e.into_inner());
    let pace_bulk_writes = hints.get(identity).is_some_and(|hint| hint.pace_bulk_writes);
    if hints.len() >= 256 {
        hints.clear();
    }
    hints.insert(
        identity.to_owned(),
        TargetHint {
            target_id: target_id.to_owned(),
            flavor,
            agent_target,
            pace_bulk_writes,
        },
    );
}

pub(super) fn note_bulk_disconnect(identity: &str) {
    if let Some(hint) = target_hints().lock().unwrap_or_else(|e| e.into_inner()).get_mut(identity) {
        hint.pace_bulk_writes = true;
    }
}

// A dropped bulk transfer on some WAN routes succeeds when writes are spaced.
// Use this for the occasional install on a slow cold connection, and for RPCs
// only after observing a bulk disconnect from this target.
pub(super) struct SshWriter<W> {
    pub inner: W,
    pub pause: Option<Duration>,
}

impl<W: Write> Write for SshWriter<W> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if let Some(pause) = self.pause.filter(|_| bytes.len() >= 4096) {
            let written = self.inner.write(&bytes[..4096])?;
            std::thread::sleep(pause);
            Ok(written)
        } else {
            self.inner.write(bytes)
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

pub fn forget_target_hints(target_id: &str) {
    target_hints()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|_, hint| hint.target_id != target_id);
}

pub fn clear_target_hints() {
    target_hints()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/// Build POSIX `sh -c` remote bootstrap command line.
pub fn posix_bootstrap_command(expected_sha256: Option<&str>) -> String {
    let expected = expected_sha256
        .filter(|value| agent_store::valid_sha256(value))
        .unwrap_or("");
    let script = format!("expected={expected}\n{POSIX_SCRIPT}");
    format!("exec sh -c {}", super::shell_quote(&script))
}

/// Build compressed Windows PowerShell `-EncodedCommand` bootstrap invocation,
/// staying strictly below OpenSSH / `cmd.exe`'s 8191-character command limit.
pub fn windows_bootstrap_command(expected_sha256: Option<&str>) -> Result<String, String> {
    let expected = expected_sha256
        .filter(|value| agent_store::valid_sha256(value))
        .unwrap_or("");
    let script = WINDOWS_SCRIPT
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n");
    let mut compressed =
        flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::best());
    compressed
        .write_all(script.as_bytes())
        .map_err(|error| format!("压缩 Windows 引导脚本失败：{error}"))?;
    let packed = base64::engine::general_purpose::STANDARD.encode(
        compressed
            .finish()
            .map_err(|error| format!("封装 Windows 引导脚本失败：{error}"))?,
    );
    let loader = format!(
        "$expected='{expected}';$b=[Convert]::FromBase64String('{packed}');$m=[IO.MemoryStream]::new($b);$d=[IO.Compression.DeflateStream]::new($m,[IO.Compression.CompressionMode]::Decompress);$r=[IO.StreamReader]::new($d);&([ScriptBlock]::Create($r.ReadToEnd()))"
    );
    let utf16_le: Vec<u8> = loader
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16_le);
    let command = format!(
        "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {encoded}"
    );
    if command.len() > MAX_WINDOWS_COMMAND_LEN {
        return Err(format!(
            "Windows 引导命令过长（{} > {MAX_WINDOWS_COMMAND_LEN}）",
            command.len()
        ));
    }
    Ok(command)
}

/// OpenSSH arguments for the persistent `-T` multiplexed agent channel.
/// Explicitly disables OpenSSH `ControlMaster`/`ControlPath` so all platforms
/// share identical application-layer frame multiplexing.
fn agent_ssh_args(target: &RemoteTarget, proxy_option: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-T".into(),
        "-o".into(),
        "StrictHostKeyChecking=yes".into(),
        "-o".into(),
        "ConnectionAttempts=1".into(),
        "-o".into(),
        // Includes the local proxy negotiation and OpenSSH key exchange.
        // The operation watchdog still enforces shorter caller deadlines.
        "ConnectTimeout=30".into(),
        "-o".into(),
        "ServerAliveInterval=15".into(),
        "-o".into(),
        "ServerAliveCountMax=4".into(),
        "-o".into(),
        "IPQoS=none".into(),
        "-o".into(),
        "Compression=yes".into(),
        "-o".into(),
        format!("Port={}", target.port),
        "-o".into(),
        "ControlMaster=no".into(),
        "-o".into(),
        "ControlPath=none".into(),
        "-o".into(),
        "ControlPersist=no".into(),
    ];
    if target.auth_method == "password" {
        args.extend([
            "-o".into(),
            "BatchMode=no".into(),
            "-o".into(),
            "PreferredAuthentications=password".into(),
            "-o".into(),
            "PubkeyAuthentication=no".into(),
            "-o".into(),
            "GSSAPIAuthentication=no".into(),
        ]);
    } else {
        args.extend([
            "-o".into(),
            "GSSAPIAuthentication=no".into(),
            "-o".into(),
            "PreferredAuthentications=publickey".into(),
        ]);
        if let Some(identity_file) = target
            .identity_file
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            args.extend([
                "-o".into(),
                "IdentitiesOnly=yes".into(),
                "-i".into(),
                identity_file.into(),
            ]);
        }
    }
    if let Some(config) = target.ssh_config.as_deref() {
        args.extend(["-F".into(), config.into()]);
    }
    if let Some(option) = proxy_option {
        args.extend(["-o".into(), option.to_owned()]);
    }
    args.push(format!("{}@{}", target.user, target.host));
    args
}

enum ChildState {
    Running(Child),
    Exited(Option<i32>),
}

/// Owned child process with platform-specific process-tree isolation (`process_group`
/// on Unix, `JobObject` on Windows) so disconnecting a host reaps all descendants.
pub struct ManagedProcess {
    state: Mutex<ChildState>,
    pid: u32,
    #[cfg(windows)]
    job: Mutex<Option<crate::session_host::process_tree::Job>>,
    #[cfg(all(unix, test))]
    kill_pg_calls: AtomicUsize,
}

impl ManagedProcess {
    pub fn spawn(command: &mut Command) -> Result<(Self, ChildStdin, ChildStdout, std::process::ChildStderr), String> {
        super::hide_console_window(command);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0004); // CREATE_NO_WINDOW | CREATE_SUSPENDED
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command
            .spawn()
            .map_err(|error| format!("无法启动 SSH 常驻通道进程：{error}"))?;
        let pid = child.id();
        #[cfg(windows)]
        let job = match crate::session_host::process_tree::Job::resume_child(&mut child) {
            Ok(job) => Some(job),
            Err(detail) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(detail.to_owned());
            }
        };
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法获取 SSH 标准输入管道".to_owned())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取 SSH 标准输出管道".to_owned())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "无法获取 SSH 标准错误管道".to_owned())?;

        Ok((
            Self {
                state: Mutex::new(ChildState::Running(child)),
                pid,
                #[cfg(windows)]
                job: Mutex::new(job),
                #[cfg(all(unix, test))]
                kill_pg_calls: AtomicUsize::new(0),
            },
            stdin,
            stdout,
            stderr,
        ))
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    #[cfg(windows)]
    fn terminate_windows_job(&self) {
        if let Some(job) = self.job.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = job.terminate_and_wait();
        }
    }

    #[cfg(unix)]
    fn signal_owned_group_while_unreaped(&self) {
        #[cfg(test)]
        self.kill_pg_calls.fetch_add(1, Ordering::SeqCst);
        super::kill_owned_process_group(self.pid);
    }

    pub fn has_exited(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match &mut *guard {
            ChildState::Running(child) => match child.try_wait() {
                Ok(Some(status)) => {
                    let code = status.code();
                    *guard = ChildState::Exited(code);
                    #[cfg(windows)]
                    self.terminate_windows_job();
                    true
                }
                _ => false,
            },
            ChildState::Exited(_) => true,
        }
    }

    pub fn try_exit_code(&self) -> Option<i32> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match &mut *guard {
            ChildState::Running(child) => match child.try_wait() {
                Ok(Some(status)) => {
                    let code = status.code();
                    *guard = ChildState::Exited(code);
                    #[cfg(windows)]
                    self.terminate_windows_job();
                    code
                }
                _ => None,
            },
            ChildState::Exited(code) => *code,
        }
    }

    /// Wait briefly for graceful EOF exit before terminating the entire process tree.
    pub fn shutdown_gracefully(&self, grace: Duration) -> Option<i32> {
        let deadline = std::time::Instant::now() + grace;
        loop {
            {
                let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                match &mut *guard {
                    ChildState::Running(child) => {
                        if let Ok(Some(status)) = child.try_wait() {
                            let code = status.code();
                            *guard = ChildState::Exited(code);
                            // On Windows the JobObject handle remains valid and PID-reuse-safe
                            // after the leader exits. On Unix the leader PID has just been reaped,
                            // so we must never signal `-self.pid` afterward.
                            #[cfg(windows)]
                            self.terminate_windows_job();
                            return code;
                        }
                    }
                    ChildState::Exited(code) => return *code,
                }
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        self.terminate_and_reap()
    }

    pub fn terminate_and_reap(&self) -> Option<i32> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let prev = std::mem::replace(&mut *guard, ChildState::Exited(None));
        match prev {
            ChildState::Running(mut child) => {
                // Signal our owned process tree strictly BEFORE reaping `child` so the OS
                // cannot recycle `self.pid` to an unrelated process group.
                #[cfg(windows)]
                self.terminate_windows_job();
                #[cfg(unix)]
                self.signal_owned_group_while_unreaped();
                let _ = child.kill();
                let code = child.wait().ok().and_then(|status| status.code());
                *guard = ChildState::Exited(code);
                code
            }
            ChildState::Exited(code) => {
                *guard = ChildState::Exited(code);
                code
            }
        }
    }
}

impl Drop for ManagedProcess {
    fn drop(&mut self) {
        let _ = self.terminate_and_reap();
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NeedProbe {
    pub system: String,
    pub arch: String,
    pub installed: Option<String>,
}

pub fn parse_need_line(line: &str) -> Option<NeedProbe> {
    let rest = line.trim().strip_prefix("CLIORA_AGENT_NEED ")?;
    let mut system = None;
    let mut arch = None;
    let mut installed = None;
    for token in rest.split_whitespace() {
        let Some((key, value)) = token.split_once('=') else {
            continue;
        };
        match key {
            "system" if !value.is_empty() => system = Some(value.to_owned()),
            "arch" if !value.is_empty() => arch = Some(value.to_owned()),
            "installed" if value != "none" && agent_store::valid_sha256(value) => {
                installed = Some(value.to_owned());
            }
            _ => {}
        }
    }
    Some(NeedProbe {
        system: system?,
        arch: arch?,
        installed,
    })
}

pub fn parse_agent_error_stderr(stderr: &str) -> Option<(&'static str, String)> {
    for line in stderr.lines().rev() {
        let Some(rest) = line.trim().strip_prefix("CLIORA_AGENT_ERR ") else {
            continue;
        };
        let (code, detail) = match rest.split_once(' ') {
            Some((c, d)) => (c.trim(), d.trim().to_owned()),
            None => (rest.trim(), String::new()),
        };
        let stage = match code {
            "agent_remote_permission" => "agent_remote_permission",
            "agent_digest_mismatch" => "agent_verify_failed",
            _ => "agent_handshake_failed",
        };
        return Some((stage, detail));
    }
    None
}

fn should_switch_to_windows(stderr: &str, exit_code: Option<i32>, stdout_empty: bool) -> bool {
    if parse_agent_error_stderr(stderr).is_some() {
        return false;
    }
    // Only consider switching when SSH actually connected and ran a remote command
    // (OpenSSH forwards 1..=254; Windows cmd.exe may also surface 9009).
    if !matches!(exit_code, Some(1..=254 | 9009)) {
        return false;
    }
    let stage = super::classify_ssh_failure(stderr, exit_code);
    if matches!(stage, "authentication" | "host_key" | "client_arguments") {
        return false;
    }
    if stdout_empty {
        return true;
    }
    if exit_code == Some(9009) {
        return true;
    }
    let lower = stderr.to_ascii_lowercase();
    lower.contains("'exec' is not recognized")
        || lower.contains("'sh' is not recognized")
        || lower.contains("not recognized as an internal or external command")
        || lower.contains("the term 'exec' is not recognized")
        || lower.contains("the term 'sh' is not recognized")
}

/// Read one ASCII line byte-by-byte without over-reading past `\n`, keeping
/// subsequent binary `cliora-agent-v1` frame bytes intact in the OS pipe.
fn read_bootstrap_line(stdout: &mut ChildStdout) -> std::io::Result<Option<String>> {
    let mut buf = Vec::with_capacity(128);
    let mut byte = [0u8; 1];
    loop {
        match stdout.read(&mut byte) {
            Ok(0) => {
                if buf.is_empty() {
                    return Ok(None);
                }
                break;
            }
            Ok(_) => {
                if byte[0] == b'\n' {
                    break;
                }
                if byte[0] != b'\r' {
                    if buf.len() >= MAX_BOOTSTRAP_LINE_BYTES {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "bootstrap line exceeds limit",
                        ));
                    }
                    buf.push(byte[0]);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

pub struct BootstrappedChannel {
    pub(super) pace_bulk_writes: bool,
    pub process: Arc<ManagedProcess>,
    pub stdin: ChildStdin,
    pub stdout: ChildStdout,
    pub stderr_tail: Arc<Mutex<Vec<u8>>>,
    pub stderr_thread: Option<JoinHandle<()>>,
    pub welcome: WelcomeMessage,
    pub flavor: OsFlavor,
    pub agent_target: Option<AgentTarget>,
}

fn spawn_stderr_collector(
    mut stderr: std::process::ChildStderr,
    tail: Arc<Mutex<Vec<u8>>>,
) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buf = [0u8; 2048];
        let mut pending_line = Vec::new();
        while let Ok(n) = stderr.read(&mut buf) {
            if n == 0 {
                break;
            }
            let chunk = &buf[..n];
            {
                let mut guard = tail.lock().unwrap_or_else(|e| e.into_inner());
                guard.extend_from_slice(chunk);
                if guard.len() > MAX_STDERR_BYTES {
                    let drop_n = guard.len() - MAX_STDERR_BYTES;
                    guard.drain(..drop_n);
                }
            }
            pending_line.extend_from_slice(chunk);
            while let Some(pos) = pending_line.iter().position(|b| *b == b'\n') {
                let line_bytes: Vec<u8> = pending_line.drain(..=pos).collect();
                let line = String::from_utf8_lossy(&line_bytes);
                if line.contains(proxy::DIRECT_FALLBACK_MARKER) {
                    proxy::observe_ssh_stderr(&line);
                }
            }
            if pending_line.len() > 4096 {
                pending_line.clear();
            }
        }
        if !pending_line.is_empty() {
            let line = String::from_utf8_lossy(&pending_line);
            if line.contains(proxy::DIRECT_FALLBACK_MARKER) {
                proxy::observe_ssh_stderr(&line);
            }
        }
    })
}

fn read_stderr_text(tail: &Arc<Mutex<Vec<u8>>>) -> String {
    let guard = tail.lock().unwrap_or_else(|e| e.into_inner());
    String::from_utf8_lossy(&guard).trim().to_owned()
}

/// The shell could not run an installed agent whose digest it had just verified. Two
/// causes read alike to a person and need different fixes: a binary that asks for a
/// program loader the host lacks (dash: "exec: …: not found", bash: "No such file or
/// directory" for a file that exists), and a binary for another CPU ("Exec format
/// error"). Returns a message that names the cause and the remedy.
pub fn agent_exec_failure(stderr: &str) -> Option<String> {
    let line = stderr
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| line.contains("cliora-remote-agent") && !line.starts_with("CLIORA_AGENT_"))?;
    let lower = line.to_ascii_lowercase();
    if lower.contains("exec format error") || lower.contains("cannot execute binary file") {
        return Some(format!(
            "远端无法执行 Agent：可执行文件与主机 CPU 架构不匹配（{line}）。请确认远端架构属于 Linux x86_64/arm64，并删除 ~/.cliora/agent/cliora-remote-agent 后重试。"
        ));
    }
    if lower.contains("not found") || lower.contains("no such file or directory") {
        return Some(format!(
            "远端无法执行 Agent：文件已安装，但它请求的程序加载器在主机上不存在（{line}）。该版本的 Linux Agent 未完全静态链接；可在远端安装 musl 加载器（Debian/Ubuntu：apt install musl；RHEL 系：dnf install musl-libc）后重试，或升级到修复后的 Cliora 版本。"
        ));
    }
    None
}

fn classify_bootstrap_failure(
    context: &Context,
    target: &RemoteTarget,
    stderr: &str,
    exit_code: Option<i32>,
    fallback_message: &str,
    stdout_received: bool,
) -> RemoteError {
    if let Some(detail) = agent_exec_failure(stderr) {
        return context.failure_with_exit("agent_handshake_failed", &detail, exit_code);
    }
    if let Some((stage, detail)) = parse_agent_error_stderr(stderr) {
        let msg = if detail.is_empty() {
            fallback_message.to_owned()
        } else {
            detail
        };
        return context.failure_with_exit(stage, &msg, exit_code);
    }
    let stage = super::classify_ssh_failure(stderr, exit_code);
    let mapped_stage = match stage {
        "authentication" | "host_key" | "client_arguments" => stage,
        "permission" => "agent_remote_permission",
        "connect" if !stdout_received && exit_code != Some(0) => {
            proxy::invalidate_direct_for_target(target);
            "connect"
        }
        _ => "agent_handshake_failed",
    };
    let msg = if stderr.is_empty() {
        fallback_message.to_owned()
    } else {
        stderr.chars().take(500).collect()
    };
    context.failure_with_exit(mapped_stage, &msg, exit_code)
}

enum AttemptOutcome {
    Ready(Box<BootstrappedChannel>),
    SwitchWindows,
}

fn spawn_bootstrap_watchdog(
    context: &Context,
    process: Arc<ManagedProcess>,
    done: Arc<AtomicBool>,
) -> JoinHandle<()> {
    let deadline = std::time::Instant::now() + context.remaining();
    let cancel_proc = process.clone();
    let cancel_done = done.clone();
    context.on_cancel(move || {
        if !cancel_done.load(Ordering::Acquire) {
            let _ = cancel_proc.terminate_and_reap();
        }
    });
    std::thread::spawn(move || {
        while !done.load(Ordering::Acquire) {
            if std::time::Instant::now() >= deadline {
                if !done.load(Ordering::Acquire) {
                    let _ = process.terminate_and_reap();
                }
                break;
            }
            let wait = deadline
                .saturating_duration_since(std::time::Instant::now())
                .min(Duration::from_millis(25));
            if !wait.is_zero() {
                std::thread::sleep(wait);
            }
        }
    })
}

fn attempt_bootstrap(
    target: &RemoteTarget,
    identity: &str,
    flavor: OsFlavor,
    store_config: &AgentStoreConfig,
    context: &Context,
    ssh_binary: &str,
    ssh_args: &[String],
) -> Result<AttemptOutcome, RemoteError> {
    context.check()?;

    let hinted_agent_target = remembered_agent_target(identity);
    let expected_sha256 = hinted_agent_target
        .filter(|item| item.is_windows() == (flavor == OsFlavor::Windows))
        .and_then(|item| agent_store::cached_digest(store_config, item));

    let remote_cmd = match flavor {
        OsFlavor::Posix => posix_bootstrap_command(expected_sha256.as_deref()),
        OsFlavor::Windows => windows_bootstrap_command(expected_sha256.as_deref())
            .map_err(|detail| context.failure("agent_handshake_failed", &detail))?,
    };

    let mut command = Command::new(ssh_binary);
    command.args(ssh_args);
    password::apply(target, &mut command);
    command.arg(&remote_cmd);

    let started = std::time::Instant::now();
    let (process, mut stdin, mut stdout, stderr) = ManagedProcess::spawn(&mut command)
        .map_err(|detail| context.failure("launch", &detail))?;
    let process = Arc::new(process);
    let stderr_tail = Arc::new(Mutex::new(Vec::new()));
    let mut stderr_thread = Some(spawn_stderr_collector(stderr, stderr_tail.clone()));

    let done = Arc::new(AtomicBool::new(false));
    let watchdog = spawn_bootstrap_watchdog(context, process.clone(), done.clone());

    let cleanup_on_err = |process: &Arc<ManagedProcess>,
                          done: &Arc<AtomicBool>,
                          stdin: Option<ChildStdin>,
                          stderr_thread: &mut Option<JoinHandle<()>>|
     -> (Option<i32>, String) {
        done.store(true, Ordering::Release);
        drop(stdin);
        let code = process.shutdown_gracefully(Duration::from_millis(120));
        if let Some(handle) = stderr_thread.take() {
            let _ = handle.join();
        }
        (code, read_stderr_text(&stderr_tail))
    };

    let first_line = match read_bootstrap_line(&mut stdout) {
        Ok(Some(line)) => line,
        Ok(None) => {
            let (code, err_text) = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
            let _ = watchdog.join();
            context.check()?;
            if flavor == OsFlavor::Posix
                && should_switch_to_windows(&err_text, code, true)
            {
                return Ok(AttemptOutcome::SwitchWindows);
            }
            return Err(classify_bootstrap_failure(
                context,
                target,
                &err_text,
                code,
                "远端 Agent 引导意外退出",
                false,
            ));
        }
        Err(error) => {
            let (code, err_text) = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
            let _ = watchdog.join();
            context.check()?;
            return Err(classify_bootstrap_failure(
                context,
                target,
                &err_text,
                code,
                &format!("读取远端 Agent 引导响应失败：{error}"),
                false,
            ));
        }
    };

    let mut resolved_agent_target = hinted_agent_target;
    let pace_install = started.elapsed() >= Duration::from_secs(2);

    if first_line == "CLIORA_AGENT_SWITCH_WINDOWS" {
        let _ = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
        let _ = watchdog.join();
        if flavor == OsFlavor::Posix {
            return Ok(AttemptOutcome::SwitchWindows);
        }
        return Err(context.failure("agent_handshake_failed", "远端要求切换至 Windows 引导但当前不可切换"));
    } else if first_line.starts_with("CLIORA_AGENT_NEED ") {
        let Some(probe) = parse_need_line(&first_line) else {
            let (code, err_text) = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
            let _ = watchdog.join();
            return Err(classify_bootstrap_failure(
                context,
                target,
                &err_text,
                code,
                &format!("远端 Agent 探测响应无效：{first_line}"),
                true,
            ));
        };
        let Some(agent_target) = AgentTarget::from_probe(&probe.system, &probe.arch) else {
            let _ = stdin.write_all(b"ABORT\n").and_then(|_| stdin.flush());
            let _ = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
            let _ = watchdog.join();
            return Err(context.failure_with_agent(
                "agent_unsupported_platform",
                &format!(
                    "不支持的远端主机平台：{} / {}（当前仅支持 Linux x86_64/arm64、macOS arm64、Windows x86_64）",
                    probe.system, probe.arch
                ),
                Some(format!("{}-{}", probe.system, probe.arch)),
                Some(store_config.release_page_url()),
            ));
        };
        resolved_agent_target = Some(agent_target);
        remember_target_hint(identity, &target.id, flavor, Some(agent_target));

        let cached_sha = agent_store::cached_digest(store_config, agent_target);
        if let (Some(installed), Some(expected)) = (probe.installed.as_deref(), cached_sha.as_deref()) {
            if installed == expected {
                if let Err(error) = stdin
                    .write_all(format!("EXEC {expected}\n").as_bytes())
                    .and_then(|_| stdin.flush())
                {
                    let (code, err_text) =
                        cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
                    let _ = watchdog.join();
                    return Err(classify_bootstrap_failure(
                        context,
                        target,
                        &err_text,
                        code,
                        &format!("发送远端 Agent 启动指令失败：{error}"),
                        true,
                    ));
                }
            } else {
                let resolved = match agent_store::resolve_agent(store_config, agent_target, Some(context)) {
                    Ok(item) => item,
                    Err(error) => {
                        let _ = stdin.write_all(b"ABORT\n").and_then(|_| stdin.flush());
                        let _ = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
                        let _ = watchdog.join();
                        return Err(error);
                    }
                };
                if let Err(error) = write_install_or_exec(&mut stdin, probe.installed.as_deref(), &resolved, pace_install) {
                    let (code, err_text) =
                        cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
                    let _ = watchdog.join();
                    return Err(classify_bootstrap_failure(
                        context,
                        target,
                        &err_text,
                        code,
                        &error,
                        true,
                    ));
                }
            }
        } else {
            let resolved = match agent_store::resolve_agent(store_config, agent_target, Some(context)) {
                Ok(item) => item,
                Err(error) => {
                    let _ = stdin.write_all(b"ABORT\n").and_then(|_| stdin.flush());
                    let _ = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
                    let _ = watchdog.join();
                    return Err(error);
                }
            };
            if let Err(error) = write_install_or_exec(&mut stdin, probe.installed.as_deref(), &resolved, pace_install) {
                let (code, err_text) =
                    cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
                let _ = watchdog.join();
                return Err(classify_bootstrap_failure(
                    context,
                    target,
                    &err_text,
                    code,
                    &error,
                    true,
                ));
            }
        }

        // Wait for CLIORA_AGENT_READY after EXEC / INSTALL.
        match read_bootstrap_line(&mut stdout) {
            Ok(Some(line)) if line == "CLIORA_AGENT_READY" => {}
            Ok(Some(other)) => {
                let (code, err_text) =
                    cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
                let _ = watchdog.join();
                return Err(classify_bootstrap_failure(
                    context,
                    target,
                    &err_text,
                    code,
                    &format!("远端 Agent 部署后返回非预期输出：{other}"),
                    true,
                ));
            }
            Ok(None) => {
                let (code, err_text) =
                    cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
                let _ = watchdog.join();
                context.check()?;
                return Err(classify_bootstrap_failure(
                    context,
                    target,
                    &err_text,
                    code,
                    "远端 Agent 部署或启动失败",
                    true,
                ));
            }
            Err(error) => {
                let (code, err_text) =
                    cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
                let _ = watchdog.join();
                context.check()?;
                return Err(classify_bootstrap_failure(
                    context,
                    target,
                    &err_text,
                    code,
                    &format!("等待远端 Agent 就绪失败：{error}"),
                    true,
                ));
            }
        }
    } else if first_line != "CLIORA_AGENT_READY" {
        let (code, err_text) = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
        let _ = watchdog.join();
        context.check()?;
        if flavor == OsFlavor::Posix
            && should_switch_to_windows(&err_text, code, false)
        {
            return Ok(AttemptOutcome::SwitchWindows);
        }
        return Err(classify_bootstrap_failure(
            context,
            target,
            &err_text,
            code,
            &format!("远端标准输出被非预期内容污染，无法握手：{first_line}"),
            true,
        ));
    }

    // Perform cliora-agent-v1 HELLO / WELCOME handshake on the exact same SSH stream.
    let hello = Frame::hello(0, &store_config.expected_version)
        .map_err(|error| context.failure("agent_handshake_failed", &error.to_string()))?;
    if let Err(error) = write_frame(&mut stdin, &hello).and_then(|_| stdin.flush()) {
        let (code, err_text) = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
        let _ = watchdog.join();
        context.check()?;
        return Err(classify_bootstrap_failure(
            context,
            target,
            &err_text,
            code,
            &format!("发送 Agent HELLO 握手帧失败：{error}"),
            true,
        ));
    }

    let welcome_frame = match read_frame(&mut stdout) {
        Ok(Some(frame)) => frame,
        Ok(None) => {
            let (code, err_text) = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
            let _ = watchdog.join();
            context.check()?;
            return Err(classify_bootstrap_failure(
                context,
                target,
                &err_text,
                code,
                "远端 Agent 在 WELCOME 握手前关闭了连接",
                true,
            ));
        }
        Err(error) => {
            let (code, err_text) = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
            let _ = watchdog.join();
            context.check()?;
            return Err(classify_bootstrap_failure(
                context,
                target,
                &err_text,
                code,
                &format!("读取 Agent WELCOME 握手帧失败：{error}"),
                true,
            ));
        }
    };

    if welcome_frame.kind == FrameKind::Err {
        let detail = serde_json::from_slice::<RpcError>(&welcome_frame.payload)
            .map(|err| format!("{}: {}", err.code, err.message))
            .unwrap_or_else(|_| "远端 Agent 拒绝了握手".to_owned());
        let _ = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
        let _ = watchdog.join();
        return Err(context.failure("agent_handshake_failed", &detail));
    }
    if welcome_frame.kind != FrameKind::Welcome {
        let _ = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
        let _ = watchdog.join();
        return Err(context.failure(
            "agent_handshake_failed",
            &format!("远端 Agent 返回了非预期握手帧：{:?}", welcome_frame.kind),
        ));
    }
    let welcome: WelcomeMessage = match serde_json::from_slice(&welcome_frame.payload) {
        Ok(msg) => msg,
        Err(error) => {
            let _ = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
            let _ = watchdog.join();
            return Err(context.failure(
                "agent_handshake_failed",
                &format!("解析 Agent WELCOME 载荷失败：{error}"),
            ));
        }
    };
    if welcome.protocol != PROTOCOL_VERSION {
        let _ = cleanup_on_err(&process, &done, Some(stdin), &mut stderr_thread);
        let _ = watchdog.join();
        return Err(context.failure(
            "agent_handshake_failed",
            &format!(
                "远端 Agent 协议版本不兼容：{}（期望 {PROTOCOL_VERSION}）",
                welcome.protocol
            ),
        ));
    }

    done.store(true, Ordering::Release);
    let _ = watchdog.join();

    if resolved_agent_target.is_none() {
        resolved_agent_target = AgentTarget::from_probe(&welcome.os, &welcome.arch);
    }
    remember_target_hint(identity, &target.id, flavor, resolved_agent_target);

    Ok(AttemptOutcome::Ready(Box::new(BootstrappedChannel {
        pace_bulk_writes: target_hints().lock().unwrap_or_else(|e| e.into_inner()).get(identity)
            .is_some_and(|hint| hint.pace_bulk_writes),
        process,
        stdin,
        stdout,
        stderr_tail,
        stderr_thread,
        welcome,
        flavor,
        agent_target: resolved_agent_target,
    })))
}

fn write_install_or_exec(
    stdin: &mut ChildStdin,
    installed: Option<&str>,
    resolved: &agent_store::ResolvedAgent,
    pace_install: bool,
) -> Result<(), String> {
    if installed == Some(resolved.sha256.as_str()) {
        stdin
            .write_all(format!("EXEC {}\n", resolved.sha256).as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|error| format!("发送远端 Agent 启动指令失败：{error}"))
    } else {
        stdin
            .write_all(format!("INSTALL {} {}\n", resolved.sha256, resolved.bytes.len()).as_bytes())
            .and_then(|_| SshWriter {
                inner: &mut *stdin,
                pause: pace_install.then_some(SLOW_INSTALL_PAUSE),
            }.write_all(&resolved.bytes))
            .and_then(|_| stdin.flush())
            .map_err(|error| format!("流式上传远端 Agent 二进制失败：{error}"))
    }
}

fn retryable_bootstrap_disconnect(reason: &str, message: &str) -> bool {
    if !matches!(reason, "connect" | "agent_handshake_failed") {
        return false;
    }
    let message = message.to_ascii_lowercase();
    [
        "timed out during banner exchange",
        "closed by remote host",
        "connection reset by peer",
        "client_loop: send disconnect",
    ].into_iter().any(|marker| message.contains(marker))
}

/// Establish and bootstrap a persistent remote agent SSH channel for `target`.
/// Uses the conservative cold-SSH admission gate during connection setup.
pub fn bootstrap_channel(
    target: &RemoteTarget,
    store_config: &AgentStoreConfig,
    context: &Context,
    ssh_binary: &str,
) -> Result<BootstrappedChannel, RemoteError> {
    super::validate_target(target)?;
    let _cold_slot = operations::acquire(target, context)?;
    context.check()?;

    let identity = operations::target_identity(target);
    let initial_flavor = remembered_flavor(&identity).unwrap_or(OsFlavor::Posix);

    let proxy = proxy::ssh_option(target);
    let mut ssh_args = agent_ssh_args(target, proxy.as_deref());
    let attempt = |args: &[String]| {
        attempt_bootstrap(target, &identity, initial_flavor, store_config, context, ssh_binary, args)
    };
    let result = match attempt(&ssh_args) {
        Err(RemoteError::Operation(failure))
            if retryable_bootstrap_disconnect(&failure.reason, &failure.message) =>
        {
            // No application request has been dispatched. If the previous
            // attempt installed the right digest, the next bootstrap reuses it.
            // Drop only our automatic proxy. Explicit SSH config routes still apply.
            context.check()?;
            ssh_args = agent_ssh_args(target, None);
            attempt(&ssh_args)?
        }
        other => other?,
    };
    match result {
        AttemptOutcome::Ready(channel) => Ok(*channel),
        AttemptOutcome::SwitchWindows => {
            // Do not remember `OsFlavor::Windows` until Windows bootstrap actually
            // succeeds in producing a valid probe or completing handshake.
            match attempt_bootstrap(
                target,
                &identity,
                OsFlavor::Windows,
                store_config,
                context,
                ssh_binary,
                &ssh_args,
            )? {
                AttemptOutcome::Ready(channel) => Ok(*channel),
                AttemptOutcome::SwitchWindows => {
                    Err(context.failure("agent_handshake_failed", "Windows 远端 Agent 引导失败"))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_the_shell_cannot_exec_names_the_missing_loader_or_the_wrong_cpu() {
        let dash = agent_exec_failure("sh: 76: exec: /root/.cliora/agent/cliora-remote-agent: not found").unwrap();
        assert!(dash.contains("加载器"), "{dash}");
        assert!(dash.contains("apt install musl"), "{dash}");
        let bash = agent_exec_failure("bash: line 76: /home/a/.cliora/agent/cliora-remote-agent: cannot execute: required file not found").unwrap();
        assert!(bash.contains("加载器"), "{bash}");
        let cpu = agent_exec_failure("sh: 76: /root/.cliora/agent/cliora-remote-agent: Exec format error").unwrap();
        assert!(cpu.contains("架构"), "{cpu}");
        // The bootstrap's own structured errors and unrelated failures keep their paths.
        assert!(agent_exec_failure("CLIORA_AGENT_ERR agent_bootstrap_failed agent missing").is_none());
        assert!(agent_exec_failure("ssh: connect to host example.invalid port 22: Connection refused").is_none());
    }

    #[test]
    fn windows_encoded_bootstrap_command_stays_within_openssh_limit() {
        let digest = "a".repeat(64);
        let cmd = windows_bootstrap_command(Some(&digest)).unwrap();
        assert!(cmd.starts_with("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand "));
        assert!(
            cmd.len() <= MAX_WINDOWS_COMMAND_LEN,
            "windows bootstrap command too long: {}",
            cmd.len()
        );
    }

    #[test]
    fn agent_ssh_args_disables_pty_and_control_master() {
        let target = RemoteTarget {
            id: "t1".into(),
            name: "prod".into(),
            host: "example.invalid".into(),
            port: 2222,
            user: "alice".into(),
            auth_method: "key".into(),
            identity_file: Some("/home/alice/.ssh/id_ed25519".into()),
            ssh_config: Some("/home/alice/.ssh/config".into()),
            default_path: None,
            enabled: true,
            created_at: 1,
            updated_at: 1,
        };
        let args = agent_ssh_args(&target, None);
        assert!(args.iter().any(|a| a == "ConnectTimeout=30"));
        assert!(args.iter().any(|a| a == "Compression=yes"));
        let proxied = agent_ssh_args(&target, Some("ProxyCommand=fixture"));
        assert!(proxied.iter().any(|a| a == "ProxyCommand=fixture"));
        assert!(args.iter().all(|a| !a.starts_with("ProxyCommand=")));
        assert!(args.iter().any(|a| a == "-T"));
        assert!(args.iter().any(|a| a == "ControlMaster=no"));
        assert!(args.iter().any(|a| a == "ControlPath=none"));
        assert!(args.iter().any(|a| a == "ControlPersist=no"));
        assert!(args.iter().any(|a| a == "StrictHostKeyChecking=yes"));
        assert!(args.iter().any(|a| a == "Port=2222"));
        assert!(args.iter().any(|a| a == "IdentitiesOnly=yes"));
        assert_eq!(args.last().map(String::as_str), Some("alice@example.invalid"));
    }

    #[test]
    fn paced_install_and_rpc_writes_deliver_complete_payloads() {
        let bytes = vec![0x5a; 8193];
        let mut writer = SshWriter { inner: Vec::new(), pause: Some(Duration::ZERO) };
        let first = writer.write(&bytes).unwrap();
        assert_eq!(first, 4096);
        writer.write_all(&bytes[first..]).unwrap();
        assert_eq!(writer.inner, bytes);
        writer.pause = None;
        assert_eq!(writer.write(&bytes).unwrap(), bytes.len());
    }

    #[test]
    fn retries_bootstrap_transport_loss_without_retrying_trust_or_install_errors() {
        assert!(retryable_bootstrap_disconnect("connect", "Connection timed out during banner exchange"));
        assert!(retryable_bootstrap_disconnect("agent_handshake_failed", "Connection to host closed by remote host."));
        assert!(retryable_bootstrap_disconnect("agent_handshake_failed", "client_loop: send disconnect: Unknown error"));
        assert!(!retryable_bootstrap_disconnect("host_key", "Connection closed by remote host."));
        assert!(!retryable_bootstrap_disconnect("agent_verify_failed", "Connection closed by remote host."));
        assert!(!retryable_bootstrap_disconnect("agent_handshake_failed", "Agent 协议版本不兼容"));
    }

    #[test]
    fn parses_need_probe_and_agent_error_markers() {
        let digest = "b".repeat(64);
        let probe = parse_need_line(&format!(
            "CLIORA_AGENT_NEED system=Linux arch=x86_64 installed={digest}"
        ))
        .unwrap();
        assert_eq!(probe.system, "Linux");
        assert_eq!(probe.arch, "x86_64");
        assert_eq!(probe.installed.as_deref(), Some(digest.as_str()));

        let missing = parse_need_line("CLIORA_AGENT_NEED system=Windows arch=AMD64 installed=none").unwrap();
        assert_eq!(missing.installed, None);

        assert_eq!(
            parse_agent_error_stderr("noise\nCLIORA_AGENT_ERR agent_remote_permission symlink not allowed\n"),
            Some(("agent_remote_permission", "symlink not allowed".into()))
        );
        assert_eq!(
            parse_agent_error_stderr("CLIORA_AGENT_ERR agent_digest_mismatch bad hash"),
            Some(("agent_verify_failed", "bad hash".into()))
        );
    }

    #[test]
    fn windows_switch_handles_powershell_and_localized_cmd_without_false_positives() {
        // Windows OpenSSH with PowerShell default shell (English & Chinese) exits 1 on `exec`.
        assert!(should_switch_to_windows(
            "exec : The term 'exec' is not recognized as the name of a cmdlet, function, script file, or operable program.",
            Some(1),
            true,
        ));
        assert!(should_switch_to_windows(
            "exec : 无法将“exec”项识别为 cmdlet、函数、脚本文件或可运行程序的名称。",
            Some(1),
            true,
        ));
        // Non-English cmd.exe default shell (Chinese / German / Japanese) exits 1 or 9009 on `exec`.
        assert!(should_switch_to_windows(
            "'exec' 不是内部或外部命令，也不是可运行的程序或批处理文件。",
            Some(1),
            true,
        ));
        assert!(should_switch_to_windows(
            "Der Befehl \"exec\" ist entweder falsch geschrieben oder konnte nicht gefunden werden.",
            Some(9009),
            true,
        ));
        assert!(should_switch_to_windows(
            "'exec' は、内部コマンドまたは外部コマンド、操作可能なプログラムまたはバッチ ファイルとして認識されていません。",
            Some(1),
            true,
        ));

        // Must NOT switch when agent_bootstrap.sh already ran and emitted CLIORA_AGENT_ERR.
        assert!(!should_switch_to_windows(
            "CLIORA_AGENT_ERR agent_remote_permission symlink not allowed",
            Some(2),
            true,
        ));
        // Must NOT switch on SSH transport/auth/host_key/client_arguments failures or exit 0.
        assert!(!should_switch_to_windows("Permission denied (publickey).", Some(255), true));
        assert!(!should_switch_to_windows("Host key verification failed.", Some(255), true));
        assert!(!should_switch_to_windows("Host key verification failed.", Some(1), true));
        assert!(!should_switch_to_windows("usage: ssh [-46AaCfGgKkMNnqsTtVvXxYy]", Some(255), true));
        assert!(!should_switch_to_windows("usage: ssh [-46AaCfGgKkMNnqsTtVvXxYy]", Some(1), true));
        assert!(!should_switch_to_windows("Connection refused", None, true));
        assert!(!should_switch_to_windows("", Some(0), true));
        // Non-empty stdout noise with generic exit 1 should not blindly switch to Windows.
        assert!(!should_switch_to_windows("some remote profile error", Some(1), false));
    }

    #[cfg(unix)]
    #[test]
    fn managed_process_never_signals_process_group_after_reap_or_on_repeated_drop() {
        // 1. Graceful exit: reaped by shutdown_gracefully -> zero SIGKILL to -pid.
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "exit 0"]);
        let (proc_graceful, stdin, _stdout, _stderr) = ManagedProcess::spawn(&mut cmd).unwrap();
        drop(stdin);
        assert_eq!(proc_graceful.shutdown_gracefully(Duration::from_secs(2)), Some(0));
        assert!(proc_graceful.has_exited());
        assert_eq!(proc_graceful.kill_pg_calls.load(Ordering::SeqCst), 0);
        // Repeated terminate_and_reap and Drop must not signal the reaped PID.
        assert_eq!(proc_graceful.terminate_and_reap(), Some(0));
        assert_eq!(proc_graceful.kill_pg_calls.load(Ordering::SeqCst), 0);
        drop(proc_graceful);

        // 2. Exited child reaped via try_exit_code -> zero SIGKILL to -pid afterward.
        let mut cmd2 = Command::new("sh");
        cmd2.args(["-c", "exit 7"]);
        let (proc_reaped, stdin2, _stdout2, _stderr2) = ManagedProcess::spawn(&mut cmd2).unwrap();
        drop(stdin2);
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut observed = None;
        while std::time::Instant::now() < deadline {
            if let Some(code) = proc_reaped.try_exit_code() {
                observed = Some(code);
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(observed, Some(7));
        assert!(proc_reaped.has_exited());
        assert_eq!(proc_reaped.terminate_and_reap(), Some(7));
        assert_eq!(proc_reaped.kill_pg_calls.load(Ordering::SeqCst), 0);
        drop(proc_reaped);

        // 3. Running child forcibly terminated -> signals process group strictly once before wait().
        let mut cmd3 = Command::new("sh");
        cmd3.args(["-c", "sleep 30"]);
        let (proc_running, _stdin3, _stdout3, _stderr3) = ManagedProcess::spawn(&mut cmd3).unwrap();
        assert!(!proc_running.has_exited());
        let _ = proc_running.terminate_and_reap();
        assert!(proc_running.has_exited());
        assert_eq!(proc_running.kill_pg_calls.load(Ordering::SeqCst), 1);
        // Repeated terminate_and_reap and Drop must not signal again.
        let _ = proc_running.terminate_and_reap();
        assert_eq!(proc_running.kill_pg_calls.load(Ordering::SeqCst), 1);
        drop(proc_running);
    }
}
