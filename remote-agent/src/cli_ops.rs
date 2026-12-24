//! CLI execution & parallel probing RPCs: `cli.probe_batch` and `cli.exec_owned`.
//!
//! Zero CLI-ID dispatch lives here; all executable names, args, and shell
//! snippets come from the caller (sourced from desktop adapters).

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::paths::{valid_control_free, HostEnv, HostOs};
use crate::protocol::{RpcError, RpcResponse};
use crate::server::CancelToken;

pub const MAX_PROBE_TOOLS: usize = 64;
pub const MAX_PROBE_CONCURRENCY: usize = 8;
pub const DEFAULT_PROBE_TIMEOUT_MS: u64 = 5_000;
pub const MAX_PROBE_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_EXEC_TIMEOUT_MS: u64 = 60_000;
pub const MAX_EXEC_TIMEOUT_MS: u64 = 600_000;
pub const DEFAULT_EXEC_MAX_OUTPUT: usize = 2 * 1024 * 1024;
/// Per-stream cap; combined stdout + stderr (<= 30 MiB) always fits inside `MAX_FRAME_PAYLOAD` (32 MiB).
pub const HARD_EXEC_MAX_OUTPUT: usize = 15 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeBatchParams {
    pub tools: Vec<ProbeToolSpec>,
    #[serde(default)]
    pub per_tool_timeout_ms: Option<u64>,
    #[serde(default)]
    pub extra_path_dirs: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeToolSpec {
    pub tool_id: String,
    pub executable: String,
    #[serde(default)]
    pub version_args: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeBatchResult {
    pub probes: Vec<CliProbeItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProbeItem {
    pub tool_id: String,
    pub executable: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecOwnedParams {
    #[serde(default)]
    pub program: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub shell_command: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub stdin: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub max_output_bytes: Option<usize>,
    #[serde(default = "default_true")]
    pub use_user_path: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecOwnedResult {
    pub exit_code: i32,
    pub stdout_len: usize,
    pub stderr_len: usize,
    pub timed_out: bool,
}

impl ExecOwnedResult {
    /// Splits the raw binary payload returned by `cli.exec_owned` into `(stdout, stderr)`.
    pub fn split_output<'a>(&self, binary: &'a [u8]) -> Result<(&'a [u8], &'a [u8]), RpcError> {
        let end = self
            .stdout_len
            .checked_add(self.stderr_len)
            .ok_or_else(|| RpcError::new("invalid_response", "exec output length overflow"))?;
        if end > binary.len() {
            return Err(RpcError::new(
                "invalid_response",
                "exec output lengths exceed binary payload",
            ));
        }
        Ok((&binary[..self.stdout_len], &binary[self.stdout_len..end]))
    }
}

pub fn handle_probe_batch(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: ProbeBatchParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid cli.probe_batch params: {error}"))
    })?;
    if params.tools.len() > MAX_PROBE_TOOLS {
        return Err(RpcError::new(
            "limit_exceeded",
            "Too many tools in cli.probe_batch",
        ));
    }
    for tool in &params.tools {
        if !valid_control_free(&tool.tool_id, 120) || !valid_control_free(&tool.executable, 256) {
            return Err(RpcError::invalid_path("Invalid tool_id or executable name"));
        }
    }
    if params.tools.is_empty() {
        return RpcResponse::json(ProbeBatchResult { probes: Vec::new() });
    }

    let timeout = Duration::from_millis(
        params
            .per_tool_timeout_ms
            .unwrap_or(DEFAULT_PROBE_TIMEOUT_MS)
            .clamp(200, MAX_PROBE_TIMEOUT_MS),
    );
    let path_dirs = build_search_path_dirs(env, &params.extra_path_dirs);
    let path_env = join_path_dirs(&path_dirs);

    let total = params.tools.len();
    let workers = total.clamp(1, MAX_PROBE_CONCURRENCY);
    let next_index = AtomicUsize::new(0);
    let results: Vec<std::sync::Mutex<Option<CliProbeItem>>> =
        (0..total).map(|_| std::sync::Mutex::new(None)).collect();

    std::thread::scope(|scope| {
        for _ in 0..workers {
            let tools = &params.tools;
            let next_index = &next_index;
            let results = &results;
            let path_dirs = &path_dirs;
            let path_env = &path_env;
            scope.spawn(move || loop {
                if cancel.is_cancelled() {
                    break;
                }
                let index = next_index.fetch_add(1, Ordering::Relaxed);
                if index >= tools.len() {
                    break;
                }
                let item = probe_single_tool(env, &tools[index], path_dirs, path_env, timeout, cancel);
                *results[index].lock().unwrap_or_else(|e| e.into_inner()) = Some(item);
            });
        }
    });

    cancel.check()?;
    let probes = results
        .into_iter()
        .zip(params.tools)
        .map(|(slot, spec)| {
            slot.into_inner()
                .unwrap_or_else(|e| e.into_inner())
                .unwrap_or(CliProbeItem {
                    tool_id: spec.tool_id,
                    executable: spec.executable,
                    installed: false,
                    resolved_path: None,
                    raw_version: None,
                    detail: Some("probe cancelled".to_owned()),
                })
        })
        .collect();

    RpcResponse::json(ProbeBatchResult { probes })
}

pub fn handle_exec_owned(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &CancelToken,
) -> Result<RpcResponse, RpcError> {
    let params: ExecOwnedParams = serde_json::from_value(params).map_err(|error| {
        RpcError::invalid_request(format!("invalid cli.exec_owned params: {error}"))
    })?;
    cancel.check()?;

    let timeout = Duration::from_millis(
        params
            .timeout_ms
            .unwrap_or(DEFAULT_EXEC_TIMEOUT_MS)
            .clamp(200, MAX_EXEC_TIMEOUT_MS),
    );
    let max_output = params
        .max_output_bytes
        .unwrap_or(DEFAULT_EXEC_MAX_OUTPUT)
        .min(HARD_EXEC_MAX_OUTPUT);

    let path_dirs = build_search_path_dirs(env, &[]);
    let path_env = join_path_dirs(&path_dirs);

    let mut command = match (&params.program, &params.shell_command) {
        (Some(program), None) => {
            if !valid_control_free(program, 512) {
                return Err(RpcError::invalid_request("Invalid program name"));
            }
            for arg in &params.args {
                if arg.contains('\0') {
                    return Err(RpcError::invalid_request("Argument contains NUL byte"));
                }
            }
            let resolved_prog = if params.use_user_path {
                resolve_executable(program, &path_dirs, env.os)
                    .unwrap_or_else(|| PathBuf::from(program))
            } else {
                PathBuf::from(program)
            };
            let mut cmd = Command::new(resolved_prog);
            cmd.args(&params.args);
            cmd
        }
        (None, Some(shell_cmd)) => {
            if shell_cmd.is_empty() || shell_cmd.len() > 64 * 1024 || shell_cmd.contains('\0') {
                return Err(RpcError::invalid_request("Invalid shell command"));
            }
            build_shell_command(env.os, params.shell.as_deref(), shell_cmd, params.stdin.is_some())?
        }
        _ => {
            return Err(RpcError::invalid_request(
                "cli.exec_owned requires exactly one of program or shellCommand",
            ));
        }
    };

    if let Some(cwd) = &params.cwd {
        let resolved = env.resolve_path(cwd)?;
        command.current_dir(resolved);
    }
    if params.use_user_path {
        command.env("PATH", &path_env);
    }
    if !env.os.is_windows() {
        command.env("HOME", &env.home);
    }
    for (k, v) in &params.env {
        if !valid_control_free(k, 256) || v.contains('\0') {
            return Err(RpcError::invalid_request("Invalid environment variable"));
        }
        command.env(k, v);
    }

    let stdin_bytes = params.stdin.map(|s| s.into_bytes());
    let output = run_owned_process(&mut command, stdin_bytes, timeout, max_output, cancel)?;
    let stdout_len = output.stdout.len();
    let stderr_len = output.stderr.len();
    let mut combined = Vec::with_capacity(stdout_len + stderr_len);
    combined.extend_from_slice(&output.stdout);
    combined.extend_from_slice(&output.stderr);
    RpcResponse::with_binary(
        ExecOwnedResult {
            exit_code: output.exit_code,
            stdout_len,
            stderr_len,
            timed_out: output.timed_out,
        },
        combined,
    )
}

fn build_shell_command(
    os: HostOs,
    shell: Option<&str>,
    script: &str,
    has_stdin: bool,
) -> Result<Command, RpcError> {
    match (os, shell) {
        (HostOs::Windows, Some("cmd")) => {
            let mut cmd = Command::new("cmd.exe");
            cmd.args(["/D", "/S", "/C", script]);
            Ok(cmd)
        }
        (HostOs::Windows, None | Some("powershell")) => {
            let mut cmd = Command::new("powershell.exe");
            if !has_stdin {
                // Windows PowerShell 5.1 with redirected null stdin can hang
                // unless InputFormat is explicitly None.
                cmd.args(["-InputFormat", "None"]);
            }
            cmd.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                script,
            ]);
            Ok(cmd)
        }
        (HostOs::Linux | HostOs::Macos, None | Some("sh")) => {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", script]);
            Ok(cmd)
        }
        (HostOs::Linux | HostOs::Macos, Some("bash")) => {
            let mut cmd = Command::new("bash");
            cmd.args(["-c", script]);
            Ok(cmd)
        }
        (_, Some(other)) => Err(RpcError::invalid_request(format!(
            "Unsupported shell for host OS: {other}"
        ))),
    }
}

fn probe_single_tool(
    env: &HostEnv,
    spec: &ProbeToolSpec,
    path_dirs: &[PathBuf],
    path_env: &OsString,
    timeout: Duration,
    cancel: &CancelToken,
) -> CliProbeItem {
    let Some(resolved) = resolve_executable(&spec.executable, path_dirs, env.os) else {
        return CliProbeItem {
            tool_id: spec.tool_id.clone(),
            executable: spec.executable.clone(),
            installed: false,
            resolved_path: None,
            raw_version: None,
            detail: None,
        };
    };

    let version_args: Vec<String> = spec
        .version_args
        .clone()
        .unwrap_or_else(|| vec!["--version".to_owned()]);
    let mut command = Command::new(&resolved);
    command.args(&version_args).env("PATH", path_env);
    if !env.os.is_windows() {
        command.env("HOME", &env.home);
    }

    let resolved_str = env.format_path(&resolved);
    match run_owned_process(&mut command, None, timeout, 16 * 1024, cancel) {
        Ok(out) => {
            if out.timed_out {
                return CliProbeItem {
                    tool_id: spec.tool_id.clone(),
                    executable: spec.executable.clone(),
                    installed: true,
                    resolved_path: Some(resolved_str),
                    raw_version: None,
                    detail: Some("version probe timed out".to_owned()),
                };
            }
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let first_line = stdout
                .lines()
                .chain(stderr.lines())
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(|line| line.chars().take(512).collect::<String>());
            CliProbeItem {
                tool_id: spec.tool_id.clone(),
                executable: spec.executable.clone(),
                installed: true,
                resolved_path: Some(resolved_str),
                raw_version: first_line,
                detail: None,
            }
        }
        Err(error) => CliProbeItem {
            tool_id: spec.tool_id.clone(),
            executable: spec.executable.clone(),
            installed: true,
            resolved_path: Some(resolved_str),
            raw_version: None,
            detail: Some(error.message),
        },
    }
}

pub fn build_search_path_dirs(env: &HostEnv, extra: &[String]) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push_unique = |path: PathBuf| {
        if !path.as_os_str().is_empty() && !dirs.iter().any(|seen| seen == &path) {
            dirs.push(path);
        }
    };

    for raw in extra {
        if let Ok(resolved) = env.resolve_path(raw) {
            push_unique(resolved);
        }
    }

    if env.os.is_windows() {
        push_unique(env.home.join(".local").join("bin"));
        push_unique(env.home.join(".cargo").join("bin"));
        if let Some(app_data) = &env.app_data {
            push_unique(app_data.join("npm"));
        }
        if let Some(local_app_data) = &env.local_app_data {
            push_unique(local_app_data.join("Programs"));
        }
    } else {
        push_unique(env.home.join(".local").join("bin"));
        push_unique(env.home.join("bin"));
        push_unique(env.home.join(".npm-global").join("bin"));
        push_unique(env.home.join(".cargo").join("bin"));
        push_unique(env.home.join(".volta").join("bin"));
        push_unique(env.home.join(".bun").join("bin"));
        if env.os == HostOs::Macos {
            push_unique(PathBuf::from("/opt/homebrew/bin"));
        }
        push_unique(PathBuf::from("/usr/local/bin"));
    }

    if let Some(current_path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&current_path) {
            push_unique(dir);
        }
    }
    dirs
}

fn join_path_dirs(dirs: &[PathBuf]) -> OsString {
    std::env::join_paths(dirs).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

pub fn resolve_executable(name: &str, path_dirs: &[PathBuf], os: HostOs) -> Option<PathBuf> {
    let candidate = Path::new(name);
    if name.contains('/') || (os.is_windows() && name.contains('\\')) {
        return is_executable_file(candidate, os).then(|| candidate.to_path_buf());
    }

    let extensions: Vec<String> = if os.is_windows() {
        let pathext = std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD;.PS1".to_owned());
        let mut exts: Vec<String> = pathext
            .split(';')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        if candidate.extension().is_some() {
            exts.insert(0, String::new());
        }
        exts
    } else {
        vec![String::new()]
    };

    for dir in path_dirs {
        for ext in &extensions {
            let file_name = if ext.is_empty() {
                name.to_owned()
            } else {
                format!("{name}{ext}")
            };
            let full = dir.join(file_name);
            if is_executable_file(&full, os) {
                return Some(full);
            }
        }
    }
    None
}

fn is_executable_file(path: &Path, _os: HostOs) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

struct OwnedOutput {
    exit_code: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    timed_out: bool,
}

fn run_owned_process(
    command: &mut Command,
    stdin_payload: Option<Vec<u8>>,
    timeout: Duration,
    max_output_bytes: usize,
    cancel: &CancelToken,
) -> Result<OwnedOutput, RpcError> {
    cancel.check()?;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    if stdin_payload.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = command.spawn().map_err(|error| {
        RpcError::new("exec_failed", format!("Failed spawning process: {error}"))
    })?;

    #[cfg(windows)]
    let mut job = WindowsJobGuard::attach(&child);

    let stdin_pipe = child.stdin.take();
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdin_task = stdin_payload.map(|payload| {
        std::thread::spawn(move || {
            if let Some(mut pipe) = stdin_pipe {
                let _ = pipe.write_all(&payload);
                let _ = pipe.flush();
            }
        })
    });
    let stdout_task = std::thread::spawn(move || read_pipe_capped(stdout_pipe, max_output_bytes));
    let stderr_task = std::thread::spawn(move || read_pipe_capped(stderr_pipe, max_output_bytes));

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let exit_code = loop {
        if cancel.is_cancelled() {
            terminate_process_tree(&mut child);
            #[cfg(windows)]
            drop(job.take());
            if let Some(t) = stdin_task {
                let _ = t.join();
            }
            let _ = stdout_task.join();
            let _ = stderr_task.join();
            return Err(RpcError::cancelled());
        }
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(1),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    terminate_process_tree(&mut child);
                    #[cfg(windows)]
                    drop(job.take());
                    break 124;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(error) => {
                terminate_process_tree(&mut child);
                #[cfg(windows)]
                drop(job.take());
                if let Some(t) = stdin_task {
                    let _ = t.join();
                }
                let _ = stdout_task.join();
                let _ = stderr_task.join();
                return Err(RpcError::new(
                    "exec_failed",
                    format!("Failed waiting for child process: {error}"),
                ));
            }
        }
    };

    // Ensure no orphaned descendants keep stdout/stderr pipes open.
    #[cfg(unix)]
    kill_process_group(child.id());
    #[cfg(windows)]
    drop(job.take());

    if let Some(t) = stdin_task {
        let _ = t.join();
    }
    let stdout = stdout_task.join().unwrap_or_default();
    let stderr = stderr_task.join().unwrap_or_default();

    Ok(OwnedOutput {
        exit_code,
        stdout,
        stderr,
        timed_out,
    })
}

fn read_pipe_capped<R: Read>(pipe: Option<R>, max_bytes: usize) -> Vec<u8> {
    let Some(mut pipe) = pipe else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match pipe.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = max_bytes.saturating_sub(out.len());
                if remaining > 0 {
                    out.extend_from_slice(&buf[..n.min(remaining)]);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    out
}

#[cfg(unix)]
fn kill_process_group(child_id: u32) {
    if let Ok(pgid) = i32::try_from(child_id) {
        if pgid > 1 {
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
}

fn terminate_process_tree(child: &mut Child) {
    #[cfg(unix)]
    kill_process_group(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(windows)]
pub(crate) struct WindowsJobGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl WindowsJobGuard {
    fn attach(child: &Child) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        Self::attach_handle(child.as_raw_handle())
    }
    pub(crate) fn attach_handle(process: std::os::windows::io::RawHandle) -> Option<Self> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            let configured = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(info).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            let assigned = AssignProcessToJobObject(handle, process);
            configured != 0 && assigned != 0
        };
        if !ok {
            unsafe {
                CloseHandle(handle);
            }
            return None;
        }
        Some(Self { handle })
    }
}

#[cfg(windows)]
impl Drop for WindowsJobGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            TerminateJobObject(self.handle, 1);
            CloseHandle(self.handle);
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn probe_batch_runs_concurrently_and_isolates_slow_tools() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();

        for i in 0..4 {
            let script = bin.join(format!("fast-cli-{i}"));
            std::fs::write(&script, format!("#!/bin/sh\nsleep 0.15\nprintf 'fast-cli-{i} 1.0.{i}\\n'\n")).unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let hung = bin.join("hung-cli");
        std::fs::write(&hung, "#!/bin/sh\nsleep 5\n").unwrap();
        std::fs::set_permissions(&hung, std::fs::Permissions::from_mode(0o755)).unwrap();

        let env = HostEnv::with_home(home.path().to_path_buf());
        let start = Instant::now();
        let resp = handle_probe_batch(
            &env,
            serde_json::json!({
                "tools": [
                    { "toolId": "t0", "executable": "fast-cli-0" },
                    { "toolId": "t1", "executable": "fast-cli-1" },
                    { "toolId": "t2", "executable": "fast-cli-2" },
                    { "toolId": "t3", "executable": "fast-cli-3" },
                    { "toolId": "missing", "executable": "nonexistent-cliora-bin" },
                    { "toolId": "hung", "executable": "hung-cli" }
                ],
                "perToolTimeoutMs": 450
            }),
            &CancelToken::new(),
        )
        .unwrap();
        let elapsed = start.elapsed();
        let result: ProbeBatchResult = serde_json::from_value(resp.meta).unwrap();
        assert_eq!(result.probes.len(), 6);
        assert!(result.probes[0].installed);
        assert_eq!(result.probes[0].raw_version.as_deref(), Some("fast-cli-0 1.0.0"));
        assert!(!result.probes[4].installed);
        assert!(result.probes[5].installed);
        assert!(result.probes[5].raw_version.is_none());
        assert!(result.probes[5].detail.as_deref().unwrap_or("").contains("timed out"));
        // Running 4x150ms + 1x450ms in parallel should finish well under 1.1s (serial would be >1.05s)
        assert!(elapsed < Duration::from_millis(1200), "elapsed={elapsed:?}");
    }
}
