//! Optional isolated `cloudflared` quick tunnel manager for desktop Mobile Remote Control (R4, ADR-4).
//!
//! Guarantees:
//! - Zero hard dependency on `cloudflared`: detects binary via `process_environment::directories()`
//!   and cleanly reports `available: false` when absent.
//! - Spawns `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>` inside an isolated
//!   Unix process group (`process_group(0)`) or Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`).
//! - Parses `https://<subdomain>.trycloudflare.com` from stderr, reports unexpected exits via
//!   `cliora:mobile-remote-changed`, and guarantees full process-tree cleanup on stop, service
//!   disable, `mobile_remote::shutdown()`, and handle `Drop`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::AppHandle;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;

use crate::mobile_remote::events::{emit_desktop_changed, MobileRemoteChangedEvent};
use crate::mobile_remote::storage::unix_now_secs;

pub const DEFAULT_TUNNEL_STARTUP_TIMEOUT: Duration = Duration::from_secs(20);

/// Observable `cloudflared` quick tunnel status surfaced to desktop Settings UI & handoff dialog.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickTunnelStatus {
    /// Whether `cloudflared` binary was detected on this desktop machine.
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    /// `idle` | `starting` | `running` | `error`
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
}

/// Detect `cloudflared` on the system PATH (including Homebrew / standard desktop dirs).
pub fn detect_cloudflared_binary() -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(windows) {
        &["cloudflared.exe", "cloudflared.cmd", "cloudflared.bat"]
    } else {
        &["cloudflared"]
    };

    for dir in crate::process_environment::directories() {
        for name in candidates {
            let path = dir.join(name);
            if is_executable_file(&path) {
                return Some(path);
            }
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Build an idle `QuickTunnelStatus` reflecting whether `cloudflared` is installed.
pub fn idle_quick_tunnel_status() -> QuickTunnelStatus {
    let binary = detect_cloudflared_binary();
    QuickTunnelStatus {
        available: binary.is_some(),
        binary_path: binary.map(|p| p.to_string_lossy().into_owned()),
        state: "idle".to_owned(),
        public_url: None,
        error: None,
        started_at: None,
    }
}

/// Extract a valid `https://<subdomain>.trycloudflare.com` URL from a `cloudflared` stderr line.
pub fn parse_trycloudflare_url(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let rest = &line[start..];
    let token_end = rest
        .find(|ch: char| {
            ch.is_whitespace() || matches!(ch, '|' | '"' | '\'' | '<' | '>' | ')' | ']' | ',')
        })
        .unwrap_or(rest.len());
    let candidate = rest[..token_end].trim_end_matches(['/', '.', ';']);
    let parsed = url::Url::parse(candidate).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if !host.ends_with(".trycloudflare.com") || host == ".trycloudflare.com" {
        return None;
    }
    let subdomain = host.strip_suffix(".trycloudflare.com")?;
    if subdomain.is_empty()
        || !subdomain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    Some(format!("https://{host}"))
}

#[cfg(windows)]
mod win_job {
    use std::os::raw::c_void;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct JobHandle(HANDLE);

    // SAFETY: Win32 Job Object handles are process-wide kernel objects safe to close/terminate
    // from any thread when synchronized behind a Mutex.
    unsafe impl Send for JobHandle {}

    impl JobHandle {
        pub fn assign(process_handle: HANDLE) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok_cfg = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                let ok_assign = AssignProcessToJobObject(job, process_handle);
                if ok_cfg == 0 || ok_assign == 0 {
                    CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }

        pub fn terminate(&self) {
            unsafe {
                let _ = TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for JobHandle {
        fn drop(&mut self) {
            unsafe {
                let _ = TerminateJobObject(self.0, 1);
                CloseHandle(self.0);
            }
        }
    }
}

struct ProcessCleanup {
    pid: Option<u32>,
    #[cfg(windows)]
    job: Option<win_job::JobHandle>,
}

impl ProcessCleanup {
    fn kill_tree(&mut self) {
        #[cfg(windows)]
        {
            if let Some(job) = self.job.take() {
                job.terminate();
                drop(job);
            } else if let Some(pid) = self.pid.take() {
                if let Some(root) = std::env::var_os("SystemRoot") {
                    let _ = crate::background_process::command(
                        PathBuf::from(root).join("System32/taskkill.exe"),
                    )
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                }
            }
        }
        #[cfg(unix)]
        {
            if let Some(pid) = self.pid.take() {
                let _ = crate::background_process::kill_process_group(pid);
            }
        }
    }
}

impl Drop for ProcessCleanup {
    fn drop(&mut self) {
        self.kill_tree();
    }
}

/// Handle to a running isolated `cloudflared` quick tunnel process.
pub struct QuickTunnelHandle {
    shutdown_tx: watch::Sender<bool>,
    status: Arc<Mutex<QuickTunnelStatus>>,
    shared_url: Option<Arc<Mutex<Option<String>>>>,
    cleanup: Arc<Mutex<Option<ProcessCleanup>>>,
    task: Option<JoinHandle<()>>,
}

impl QuickTunnelHandle {
    pub fn status(&self) -> QuickTunnelStatus {
        self.status
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|_| idle_quick_tunnel_status())
    }

    pub fn public_url(&self) -> Option<String> {
        self.status
            .lock()
            .ok()
            .filter(|s| s.state == "running")
            .and_then(|s| s.public_url.clone())
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(shared) = &self.shared_url {
            if let Ok(mut guard) = shared.lock() {
                *guard = None;
            }
        }
        if let Ok(mut guard) = self.cleanup.lock() {
            if let Some(mut proc_cleanup) = guard.take() {
                proc_cleanup.kill_tree();
            }
        }
        if let Some(task) = self.task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(3), task).await;
        }
    }

    pub fn stop_nonblocking(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(shared) = &self.shared_url {
            if let Ok(mut guard) = shared.lock() {
                *guard = None;
            }
        }
        if let Ok(mut guard) = self.cleanup.lock() {
            if let Some(mut proc_cleanup) = guard.take() {
                proc_cleanup.kill_tree();
            }
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
        if let Ok(mut status) = self.status.lock() {
            status.state = "idle".to_owned();
            status.public_url = None;
            status.error = None;
            status.started_at = None;
        }
    }
}

impl Drop for QuickTunnelHandle {
    fn drop(&mut self) {
        self.stop_nonblocking();
    }
}

/// Awaitable readiness future returned immediately after spawning `cloudflared` so the caller can
/// register [`QuickTunnelHandle`] into runtime state and release locks before waiting for the URL.
pub struct QuickTunnelReady {
    rx: oneshot::Receiver<Result<String, String>>,
    timeout: Duration,
}

impl QuickTunnelReady {
    /// Wait until `cloudflared` publishes a `https://*.trycloudflare.com` URL, fails, is cancelled,
    /// or exceeds the startup timeout.
    pub async fn wait_ready(self) -> Result<String, String> {
        match tokio::time::timeout(self.timeout, self.rx).await {
            Ok(Ok(Ok(url))) => Ok(url),
            Ok(Ok(Err(err))) => Err(err),
            Ok(Err(_)) => Err("cloudflared 快捷隧道在启动期间已中止".to_owned()),
            Err(_) => Err("等待 cloudflared 分配公网地址超时，请检查网络或重试".to_owned()),
        }
    }
}

/// Spawn a `cloudflared` quick tunnel forwarding to `http://127.0.0.1:<local_port>`, immediately
/// returning the live process handle and an awaitable readiness gate.
pub fn spawn_quick_tunnel(
    local_port: u16,
    app: Option<AppHandle>,
    shared_url: Option<Arc<Mutex<Option<String>>>>,
) -> Result<(QuickTunnelHandle, QuickTunnelReady), String> {
    let Some(binary) = detect_cloudflared_binary() else {
        return Err("未检测到 cloudflared，请先安装后再一键启动快捷隧道".to_owned());
    };
    spawn_quick_tunnel_with_binary(
        binary,
        local_port,
        app,
        shared_url,
        DEFAULT_TUNNEL_STARTUP_TIMEOUT,
    )
}

/// Spawn a quick tunnel using an explicit binary path and return `(QuickTunnelHandle, QuickTunnelReady)`
/// immediately so callers can register the handle for cancellation/shutdown before awaiting readiness.
pub fn spawn_quick_tunnel_with_binary(
    binary: PathBuf,
    local_port: u16,
    app: Option<AppHandle>,
    shared_url: Option<Arc<Mutex<Option<String>>>>,
    startup_timeout: Duration,
) -> Result<(QuickTunnelHandle, QuickTunnelReady), String> {
    let mut std_cmd = crate::background_process::command(&binary);
    std_cmd
        .args([
            "tunnel",
            "--no-autoupdate",
            "--url",
            &format!("http://127.0.0.1:{local_port}"),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        std_cmd.process_group(0);
    }

    let mut tokio_cmd = tokio::process::Command::from(std_cmd);
    tokio_cmd.kill_on_drop(true);

    let mut child = tokio_cmd
        .spawn()
        .map_err(|err| format!("启动 cloudflared 快捷隧道失败：{err}"))?;

    let pid = child.id();
    #[cfg(windows)]
    let job = child
        .raw_handle()
        .and_then(|handle| win_job::JobHandle::assign(handle as _));

    let cleanup = Arc::new(Mutex::new(Some(ProcessCleanup {
        pid,
        #[cfg(windows)]
        job,
    })));

    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法读取 cloudflared 隧道日志输出".to_owned())?;

    let binary_str = binary.to_string_lossy().into_owned();
    let status = Arc::new(Mutex::new(QuickTunnelStatus {
        available: true,
        binary_path: Some(binary_str),
        state: "starting".to_owned(),
        public_url: None,
        error: None,
        started_at: None,
    }));

    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let (ready_tx, ready_rx) = oneshot::channel::<Result<String, String>>();

    let task_status = Arc::clone(&status);
    let task_shared_url = shared_url.clone();
    let task_cleanup = Arc::clone(&cleanup);
    let task_app = app.clone();

    let task = tokio::spawn(async move {
        let mut ready_tx = Some(ready_tx);
        let mut lines = BufReader::new(stderr).lines();
        let mut last_error_hint: Option<String> = None;

        // Phase 1: read stderr until we observe the `https://*.trycloudflare.com` public URL
        // or the process terminates / shutdown is requested.
        let mut found_url: Option<String> = None;
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                next_line = lines.next_line() => {
                    match next_line {
                        Ok(Some(line)) => {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                last_error_hint = Some(trimmed.chars().take(160).collect());
                            }
                            if let Some(url) = parse_trycloudflare_url(&line) {
                                found_url = Some(url.clone());
                                let now = unix_now_secs();
                                if let Ok(mut s) = task_status.lock() {
                                    s.state = "running".to_owned();
                                    s.public_url = Some(url.clone());
                                    s.error = None;
                                    s.started_at = Some(now);
                                }
                                if let Some(shared) = &task_shared_url {
                                    if let Ok(mut guard) = shared.lock() {
                                        *guard = Some(url.clone());
                                    }
                                }
                                if let Some(tx) = ready_tx.take() {
                                    let _ = tx.send(Ok(url));
                                }
                                emit_tunnel_event(task_app.as_ref(), "running", None);
                                break;
                            }
                        }
                        Ok(None) | Err(_) => {
                            break;
                        }
                    }
                }
            }
        }

        if found_url.is_none() {
            if let Ok(mut guard) = task_cleanup.lock() {
                if let Some(mut proc_cleanup) = guard.take() {
                    proc_cleanup.kill_tree();
                }
            }
            let _ = child.kill().await;
            let exit_status = child.wait().await.ok();
            let err_msg = if *shutdown_rx.borrow() {
                "快捷隧道已取消启动".to_owned()
            } else if let Some(hint) = last_error_hint {
                format!("cloudflared 启动失败：{hint}")
            } else if let Some(st) = exit_status {
                format!("cloudflared 异常退出（{st}）")
            } else {
                "未能从 cloudflared 输出中获取到公网地址".to_owned()
            };
            if let Ok(mut s) = task_status.lock() {
                s.state = if *shutdown_rx.borrow() {
                    "idle".to_owned()
                } else {
                    "error".to_owned()
                };
                s.public_url = None;
                s.error = if *shutdown_rx.borrow() {
                    None
                } else {
                    Some(err_msg.clone())
                };
                s.started_at = None;
            }
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(Err(err_msg.clone()));
            }
            if !*shutdown_rx.borrow() {
                emit_tunnel_event(task_app.as_ref(), "error", Some(err_msg));
            }
            return;
        }

        // Phase 2: drain remaining stderr so pipe never blocks `cloudflared`, and watch for exit.
        let exit_reason: Option<String> = loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break None;
                    }
                }
                line_res = lines.next_line() => {
                    match line_res {
                        Ok(Some(line)) => {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                last_error_hint = Some(trimmed.chars().take(160).collect());
                            }
                        }
                        Ok(None) | Err(_) => {
                            // stderr closed; wait for child exit status.
                            let status = child.wait().await.ok();
                            if *shutdown_rx.borrow() {
                                break None;
                            }
                            let msg = match (status, last_error_hint.as_deref()) {
                                (Some(st), Some(hint)) => {
                                    format!("快捷隧道意外退出（{st}）：{hint}")
                                }
                                (Some(st), None) => format!("快捷隧道意外退出（{st}）"),
                                (None, Some(hint)) => format!("快捷隧道连接已意外断开：{hint}"),
                                (None, None) => "快捷隧道连接已意外断开".to_owned(),
                            };
                            break Some(msg);
                        }
                    }
                }
                wait_res = child.wait() => {
                    if *shutdown_rx.borrow() {
                        break None;
                    }
                    let msg = match (wait_res, last_error_hint.as_deref()) {
                        (Ok(st), Some(hint)) => format!("快捷隧道意外退出（{st}）：{hint}"),
                        (Ok(st), None) => format!("快捷隧道意外退出（{st}）"),
                        (Err(_), Some(hint)) => format!("快捷隧道连接已意外断开：{hint}"),
                        (Err(_), None) => "快捷隧道连接已意外断开".to_owned(),
                    };
                    break Some(msg);
                }
            }
        };

        // Ensure process tree is fully reaped.
        if let Ok(mut guard) = task_cleanup.lock() {
            if let Some(mut proc_cleanup) = guard.take() {
                proc_cleanup.kill_tree();
            }
        }
        let _ = child.kill().await;
        let _ = child.wait().await;

        if let Some(shared) = &task_shared_url {
            if let Ok(mut guard) = shared.lock() {
                *guard = None;
            }
        }
        if let Some(err_msg) = exit_reason {
            if let Ok(mut s) = task_status.lock() {
                s.state = "error".to_owned();
                s.public_url = None;
                s.error = Some(err_msg.clone());
                s.started_at = None;
            }
            emit_tunnel_event(task_app.as_ref(), "error", Some(err_msg));
        } else {
            if let Ok(mut s) = task_status.lock() {
                s.state = "idle".to_owned();
                s.public_url = None;
                s.error = None;
                s.started_at = None;
            }
            emit_tunnel_event(task_app.as_ref(), "idle", None);
        }
    });

    emit_tunnel_event(app.as_ref(), "starting", None);

    let handle = QuickTunnelHandle {
        shutdown_tx,
        status,
        shared_url,
        cleanup,
        task: Some(task),
    };

    Ok((
        handle,
        QuickTunnelReady {
            rx: ready_rx,
            timeout: startup_timeout,
        },
    ))
}

/// Convenience helper that spawns a quick tunnel and awaits its `trycloudflare.com` URL.
#[cfg(test)]
pub async fn start_quick_tunnel_with_binary(
    binary: PathBuf,
    local_port: u16,
    app: Option<AppHandle>,
    shared_url: Option<Arc<Mutex<Option<String>>>>,
    startup_timeout: Duration,
) -> Result<QuickTunnelHandle, String> {
    let (handle, ready) =
        spawn_quick_tunnel_with_binary(binary, local_port, app, shared_url, startup_timeout)?;
    match ready.wait_ready().await {
        Ok(_url) => Ok(handle),
        Err(err) => {
            handle.shutdown().await;
            Err(err)
        }
    }
}

fn emit_tunnel_event(app: Option<&AppHandle>, state: &str, error: Option<String>) {
    let mut evt = MobileRemoteChangedEvent::simple("tunnel_changed");
    evt.state = Some(state.to_owned());
    evt.error = error;
    emit_desktop_changed(app, evt);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_trycloudflare_url_from_stderr_lines() {
        let line = "2026-12-15T12:00:00Z INF |  https://jade-studio-42.trycloudflare.com  |";
        assert_eq!(
            parse_trycloudflare_url(line),
            Some("https://jade-studio-42.trycloudflare.com".to_owned())
        );

        assert_eq!(
            parse_trycloudflare_url("INF https://demo.trycloudflare.com/"),
            Some("https://demo.trycloudflare.com".to_owned())
        );

        // Must reject http, non-trycloudflare domains, or malformed hostnames.
        assert_eq!(
            parse_trycloudflare_url("http://jade-studio-42.trycloudflare.com"),
            None
        );
        assert_eq!(
            parse_trycloudflare_url("https://evil.example.com"),
            None
        );
        assert_eq!(parse_trycloudflare_url("https://.trycloudflare.com"), None);
    }

    #[cfg(unix)]
    fn write_mock_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn quick_tunnel_parses_url_and_cleans_up_process_group_on_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let child_pid_file = dir.path().join("descendant.pid");
        let script = write_mock_script(
            dir.path(),
            "mock-cloudflared",
            &format!(
                "#!/bin/sh\n\
                 sleep 30 &\n\
                 echo $! > '{}'\n\
                 echo '2026-12-15 INF |  https://mock-unit-test.trycloudflare.com  |' >&2\n\
                 wait\n",
                child_pid_file.display()
            ),
        );

        let handle =
            start_quick_tunnel_with_binary(script, 37219, None, None, Duration::from_secs(5))
                .await
                .expect("mock tunnel starts");
        let st = handle.status();
        assert_eq!(st.state, "running");
        assert_eq!(
            st.public_url.as_deref(),
            Some("https://mock-unit-test.trycloudflare.com")
        );

        let descendant_pid: i32 = std::fs::read_to_string(&child_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();

        handle.shutdown().await;
        tokio::time::sleep(Duration::from_millis(120)).await;

        // Verify the background descendant inside the isolated process group was terminated.
        let alive = std::process::Command::new("/bin/kill")
            .args(["-0", &descendant_pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(
            !alive,
            "descendant pid {descendant_pid} must be terminated when quick tunnel shuts down"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn quick_tunnel_reports_unexpected_exit_after_startup() {
        let dir = tempfile::tempdir().unwrap();
        let script = write_mock_script(
            dir.path(),
            "mock-cloudflared-crash",
            "#!/bin/sh\n\
             echo 'INF | https://crash-test.trycloudflare.com |' >&2\n\
             sleep 0.15\n\
             echo 'connection lost' >&2\n\
             exit 1\n",
        );

        let handle =
            start_quick_tunnel_with_binary(script, 37219, None, None, Duration::from_secs(5))
                .await
                .expect("mock tunnel starts before crashing");
        assert_eq!(handle.status().state, "running");

        tokio::time::sleep(Duration::from_millis(350)).await;
        let crashed = handle.status();
        assert_eq!(crashed.state, "error");
        assert!(crashed.public_url.is_none());
        assert!(crashed.error.is_some());

        handle.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn quick_tunnel_returns_error_when_exiting_before_url() {
        let dir = tempfile::tempdir().unwrap();
        let script = write_mock_script(
            dir.path(),
            "mock-cloudflared-fail",
            "#!/bin/sh\n\
             echo 'ERR failed to connect to edge' >&2\n\
             exit 2\n",
        );

        let err = start_quick_tunnel_with_binary(script, 37219, None, None, Duration::from_secs(5))
            .await
            .err()
            .expect("must fail when binary exits before emitting URL");
        assert!(err.contains("failed to connect to edge"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn quick_tunnel_abort_during_in_flight_startup_reaps_process_group() {
        let dir = tempfile::tempdir().unwrap();
        let child_pid_file = dir.path().join("slow_descendant.pid");
        // Mock binary that spawns a descendant and hangs without printing a URL.
        let script = write_mock_script(
            dir.path(),
            "mock-cloudflared-hang",
            &format!(
                "#!/bin/sh\n\
                 sleep 30 &\n\
                 echo $! > '{}'\n\
                 echo 'INF connecting to edge...' >&2\n\
                 wait\n",
                child_pid_file.display()
            ),
        );

        let (mut handle, ready) =
            spawn_quick_tunnel_with_binary(script, 37219, None, None, Duration::from_secs(20))
                .expect("spawn succeeds immediately");
        assert_eq!(handle.status().state, "starting");

        // Wait briefly for the mock script to spawn its descendant and write the PID file.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while !child_pid_file.exists() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let descendant_pid: i32 = std::fs::read_to_string(&child_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();

        // Simulate `mobile_remote::shutdown()` calling `stop_nonblocking()` during startup.
        let started_abort = tokio::time::Instant::now();
        handle.stop_nonblocking();
        let ready_res = ready.wait_ready().await;
        assert!(ready_res.is_err(), "aborted startup must fail readiness");
        assert!(
            started_abort.elapsed() < Duration::from_secs(2),
            "readiness wait must unblock immediately on stop_nonblocking"
        );

        tokio::time::sleep(Duration::from_millis(120)).await;
        let alive = std::process::Command::new("/bin/kill")
            .args(["-0", &descendant_pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(
            !alive,
            "descendant pid {descendant_pid} must be reaped when in-flight startup is aborted"
        );
    }
}
