//! On-demand MCP runtime liveness probe & tool discovery (R6).
//!
//! Strictly manual/on-demand (never polled in the background). Enforces a hard
//! 10-second timeout, resolves credentials on the backend only, redacts secret
//! values from stderr/errors, isolates stdio child processes in a Unix process
//! group / Windows Job Object for zero-zombie cleanup, and disables HTTP
//! redirects for HTTP/SSE servers.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use indexmap::IndexMap;
use rmcp::ServiceExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::AsyncReadExt;

use crate::adapters::Registry;
use crate::database::Database;
use crate::resources::mcp::{self, McpTargetRequest, McpTransport};

pub const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_STDERR_CAPTURE_BYTES: usize = 16 * 1024;
const MAX_STDERR_EXCERPT_CHARS: usize = 2048;
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_SSE_EVENTS: usize = 64;

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum McpProbeTarget {
    /// Probe a saved library MCP definition by ID (reads full env/headers from DB).
    Definition { definition_id: String },
    /// Probe a native CLI MCP entry by target + name (reads unredacted env/headers on backend).
    Native {
        target: McpTargetRequest,
        name: String,
    },
    /// Probe an inline MCP specification directly (used by tests or unsaved drafts).
    Spec {
        name: String,
        transport: McpTransport,
        #[serde(default)]
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        cwd: String,
        #[serde(default)]
        url: String,
        #[serde(default)]
        env: IndexMap<String, String>,
        #[serde(default)]
        headers: IndexMap<String, String>,
    },
}

#[derive(Clone, Debug)]
pub struct ResolvedMcpSpec {
    pub name: String,
    pub transport: McpTransport,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub url: String,
    pub env: IndexMap<String, String>,
    pub headers: IndexMap<String, String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProbedTool {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub parameters: Vec<String>,
    pub schema_bytes: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeResult {
    pub ok: bool,
    pub transport: McpTransport,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
    pub tools: Vec<McpProbedTool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_count: Option<usize>,
    /// Approximate prompt context token footprint derived from serialized tool schemas (~bytes/4).
    pub estimated_context_tokens: usize,
    pub estimated_context_is_approximate: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_category: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stderr_excerpt: Option<String>,
    pub checked_at: u64,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Resolves `${VAR}` / `{env:VAR}` (including `Bearer ${VAR}`) from the current
/// process environment on the backend only.
fn resolve_env_reference(value: &str) -> String {
    let (prefix, inner) = if let Some(rest) = value.strip_prefix("Bearer ") {
        ("Bearer ", rest)
    } else {
        ("", value)
    };
    let var_name = inner
        .strip_prefix("${")
        .or_else(|| inner.strip_prefix("{env:"))
        .and_then(|tail| tail.strip_suffix('}'))
        .filter(|name| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        });
    if let Some(name) = var_name {
        if let Ok(resolved) = std::env::var(name) {
            return format!("{prefix}{resolved}");
        }
    }
    value.to_owned()
}

fn resolve_map_and_collect_secrets(
    map: &IndexMap<String, String>,
    secrets: &mut Vec<String>,
) -> IndexMap<String, String> {
    let mut resolved = IndexMap::new();
    for (key, raw_value) in map {
        let final_value = resolve_env_reference(raw_value);
        let is_sensitive = mcp::sensitive_key(key)
            || raw_value.starts_with("Bearer ")
            || final_value.starts_with("Bearer ");
        if is_sensitive {
            for candidate in [raw_value.as_str(), final_value.as_str()] {
                let trimmed = candidate.trim();
                if trimmed.len() >= 4 && !mcp::is_reference(trimmed) {
                    secrets.push(trimmed.to_owned());
                }
                if let Some(token) = trimmed.strip_prefix("Bearer ").map(str::trim) {
                    if token.len() >= 4 && !mcp::is_reference(token) {
                        secrets.push(token.to_owned());
                    }
                }
            }
        }
        resolved.insert(key.clone(), final_value);
    }
    resolved
}

pub(crate) fn redact_secrets(text: &str, secrets: &[String]) -> String {
    if text.is_empty() || secrets.is_empty() {
        return text.to_owned();
    }
    let mut sorted: Vec<&str> = secrets
        .iter()
        .map(String::as_str)
        .filter(|s| s.len() >= 4)
        .collect();
    sorted.sort_by_key(|a| std::cmp::Reverse(a.len()));
    sorted.dedup();
    let mut out = text.to_owned();
    for secret in sorted {
        if out.contains(secret) {
            out = out.replace(secret, "[REDACTED]");
        }
    }
    out
}

fn sanitize_and_truncate_stderr(raw: &[u8], secrets: &[String]) -> Option<String> {
    let text = String::from_utf8_lossy(raw);
    let cleaned = redact_secrets(text.trim(), secrets);
    if cleaned.is_empty() {
        return None;
    }
    let mut excerpt: String = cleaned
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .take(MAX_STDERR_EXCERPT_CHARS)
        .collect();
    if cleaned.chars().count() > MAX_STDERR_EXCERPT_CHARS {
        excerpt.push('…');
    }
    Some(excerpt)
}

fn extract_tool_parameters(schema: &Value) -> Vec<String> {
    let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
        return Vec::new();
    };
    let required: std::collections::HashSet<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    properties
        .keys()
        .map(|key| {
            if required.contains(key.as_str()) {
                format!("{key}*")
            } else {
                key.clone()
            }
        })
        .collect()
}

fn estimate_tokens_from_tools(tools: &[McpProbedTool]) -> usize {
    let total_bytes: usize = tools.iter().map(|tool| tool.schema_bytes).sum();
    if total_bytes == 0 {
        0
    } else {
        total_bytes.div_ceil(4)
    }
}

fn failed_result(
    transport: McpTransport,
    started: Instant,
    category: &'static str,
    message: String,
    stderr_excerpt: Option<String>,
    secrets: &[String],
) -> McpProbeResult {
    McpProbeResult {
        ok: false,
        transport,
        latency_ms: started.elapsed().as_millis() as u64,
        server_name: None,
        server_version: None,
        protocol_version: None,
        tools: Vec::new(),
        resource_count: None,
        prompt_count: None,
        estimated_context_tokens: 0,
        estimated_context_is_approximate: true,
        error_category: Some(category),
        error: Some(redact_secrets(&message, secrets)),
        stderr_excerpt,
        checked_at: now_secs(),
    }
}

/// Resolves an `McpProbeTarget` on the backend into a full `ResolvedMcpSpec`.
pub fn resolve_target(
    db: &Database,
    registry: &Registry,
    home: &Path,
    target: McpProbeTarget,
) -> Result<ResolvedMcpSpec, String> {
    match target {
        McpProbeTarget::Definition { definition_id } => {
            let def = mcp::get_definition(db, &definition_id)?;
            Ok(ResolvedMcpSpec {
                name: def.name,
                transport: def.transport,
                command: def.command,
                args: def.args,
                cwd: def.cwd,
                url: def.url,
                env: def.env,
                headers: def.headers,
            })
        }
        McpProbeTarget::Native { target, name } => {
            let entry = mcp::resolve_native_entry_for_probe(db, registry, home, &target, &name)?;
            Ok(ResolvedMcpSpec {
                name: entry.name,
                transport: entry.transport,
                command: entry.command,
                args: entry.args,
                cwd: entry.cwd,
                url: entry.url,
                env: entry.env,
                headers: entry.headers,
            })
        }
        McpProbeTarget::Spec {
            name,
            transport,
            command,
            args,
            cwd,
            url,
            env,
            headers,
        } => Ok(ResolvedMcpSpec {
            name,
            transport,
            command,
            args,
            cwd,
            url,
            env,
            headers,
        }),
    }
}

/// Entry point for on-demand MCP probing (hard 10s timeout).
pub async fn probe_mcp_server(
    db: &Database,
    registry: &Registry,
    home: &Path,
    target: McpProbeTarget,
) -> Result<McpProbeResult, String> {
    let spec = resolve_target(db, registry, home, target)?;
    Ok(probe_mcp_spec(spec, PROBE_TIMEOUT).await)
}

/// Probes a resolved MCP specification with a hard timeout.
pub async fn probe_mcp_spec(spec: ResolvedMcpSpec, timeout: Duration) -> McpProbeResult {
    match spec.transport {
        McpTransport::Stdio => probe_stdio(spec, timeout).await,
        McpTransport::Http => probe_http(spec, timeout).await,
        McpTransport::Sse => probe_sse(spec, timeout).await,
    }
}

struct ProcessGroupGuard {
    child: Option<tokio::process::Child>,
    pid: Option<u32>,
    #[cfg(windows)]
    job: Option<cliora_core::process_tree::Job>,
}

impl ProcessGroupGuard {
    fn new(child: tokio::process::Child) -> Self {
        let pid = child.id();
        #[cfg(windows)]
        let job = child
            .raw_handle()
            .and_then(cliora_core::process_tree::Job::assign);
        Self {
            child: Some(child),
            pid,
            #[cfg(windows)]
            job,
        }
    }

    fn kill_tree(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            let _ = crate::background_process::kill_process_group(pid);
        }
        #[cfg(windows)]
        {
            // Dropping the Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            // terminates the entire process tree atomically.
            self.job.take();
        }
        if let Some(child) = self.child.as_mut() {
            let _ = child.start_kill();
        }
    }

    async fn cleanup(mut self) {
        self.kill_tree();
        if let Some(mut child) = self.child.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        }
        self.pid = None;
    }
}

impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        self.kill_tree();
        if let Some(child) = self.child.as_mut() {
            let _ = child.try_wait();
        }
    }
}

fn has_windows_spawn_extension(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("exe")
                || ext.eq_ignore_ascii_case("cmd")
                || ext.eq_ignore_ascii_case("bat")
                || ext.eq_ignore_ascii_case("com")
        })
}

fn resolve_stdio_executable_in_dirs(
    command: &str,
    dirs: &[PathBuf],
    windows: bool,
) -> PathBuf {
    let trimmed = command.trim();
    let direct = Path::new(trimmed);
    if direct.components().count() > 1 || direct.is_absolute() {
        return direct.to_path_buf();
    }
    let suffixes: &[&str] = if windows {
        if has_windows_spawn_extension(trimmed) {
            &[""]
        } else {
            &[".exe", ".cmd", ".bat"]
        }
    } else {
        &[""]
    };
    for dir in dirs {
        for suffix in suffixes {
            let candidate = dir.join(format!("{trimmed}{suffix}"));
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    direct.to_path_buf()
}

fn resolve_stdio_executable(command: &str) -> PathBuf {
    let dirs = crate::process_environment::directories();
    #[cfg(windows)]
    {
        let trimmed = command.trim();
        let direct = Path::new(trimmed);
        if direct.components().count() > 1 || direct.is_absolute() {
            return direct.to_path_buf();
        }
        let suffixes: &[&str] = if has_windows_spawn_extension(trimmed) {
            &[""]
        } else {
            crate::process_environment::windows_spawn_suffixes()
        };
        for dir in &dirs {
            for suffix in suffixes {
                let candidate = dir.join(format!("{trimmed}{suffix}"));
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
        direct.to_path_buf()
    }
    #[cfg(not(windows))]
    {
        resolve_stdio_executable_in_dirs(command, &dirs, false)
    }
}

#[cfg(any(windows, test))]
fn format_windows_batch_invocation(program: &Path, args: &[String]) -> String {
    if args.is_empty() {
        format!("\"{}\"", program.display())
    } else {
        format!(
            "\"{}\" {}",
            program.display(),
            args.iter()
                .map(|arg| format!("\"{}\"", arg.replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(" ")
        )
    }
}

fn build_stdio_command(executable: &Path, args: &[String]) -> tokio::process::Command {
    #[cfg(windows)]
    {
        if let Some(native) = crate::process_environment::npm_shim_native_entry(executable) {
            let mut cmd = tokio::process::Command::new(native);
            cmd.args(args);
            return cmd;
        }
        if crate::adapters::acp_needs_command_interpreter(executable) {
            let comspec = std::env::var_os("COMSPEC")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(r"C:\Windows\System32\cmd.exe"));
            let line = format_windows_batch_invocation(executable, args);
            let mut cmd = tokio::process::Command::new(comspec);
            cmd.raw_arg(format!("/D /V:OFF /S /C \"{line}\""));
            return cmd;
        }
    }
    let mut cmd = tokio::process::Command::new(executable);
    cmd.args(args);
    cmd
}

async fn probe_stdio(spec: ResolvedMcpSpec, timeout: Duration) -> McpProbeResult {
    let started = Instant::now();
    let mut secrets = Vec::new();
    let resolved_env = resolve_map_and_collect_secrets(&spec.env, &mut secrets);

    if spec.command.trim().is_empty() {
        return failed_result(
            McpTransport::Stdio,
            started,
            "invalid_config",
            "stdio MCP 缺少可执行命令".into(),
            None,
            &secrets,
        );
    }

    let executable = resolve_stdio_executable(&spec.command);
    let mut cmd = build_stdio_command(&executable, &spec.args);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    if !spec.cwd.trim().is_empty() {
        cmd.current_dir(spec.cwd.trim());
    }
    if let Some(path) = crate::process_environment::path() {
        cmd.env("PATH", path);
    }
    for (k, v) in &resolved_env {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            return failed_result(
                McpTransport::Stdio,
                started,
                "spawn_failed",
                format!("无法启动 MCP 进程（{}）：{error}", spec.command),
                None,
                &secrets,
            );
        }
    };

    let Some(stdout) = child.stdout.take() else {
        let guard = ProcessGroupGuard::new(child);
        guard.cleanup().await;
        return failed_result(
            McpTransport::Stdio,
            started,
            "spawn_failed",
            "无法接管 MCP 进程标准输出".into(),
            None,
            &secrets,
        );
    };
    let Some(stdin) = child.stdin.take() else {
        let guard = ProcessGroupGuard::new(child);
        guard.cleanup().await;
        return failed_result(
            McpTransport::Stdio,
            started,
            "spawn_failed",
            "无法接管 MCP 进程标准输入".into(),
            None,
            &secrets,
        );
    };
    let stderr_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let stderr_task = child.stderr.take().map(|mut stderr| {
        let buf = Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut chunk = [0u8; 2048];
            while let Ok(read) = stderr.read(&mut chunk).await {
                if read == 0 {
                    break;
                }
                if let Ok(mut guard) = buf.lock() {
                    let remaining = MAX_STDERR_CAPTURE_BYTES.saturating_sub(guard.len());
                    if remaining > 0 {
                        guard.extend_from_slice(&chunk[..read.min(remaining)]);
                    }
                }
            }
        })
    });

    let guard = ProcessGroupGuard::new(child);

    let handshake = async {
        let client = ()
            .serve((stdout, stdin))
            .await
            .map_err(|error| format!("MCP initialize 握手失败：{error}"))?;
        let peer_info = client.peer_info();
        let server_name = peer_info
            .as_ref()
            .and_then(|info| info.server_info.as_ref())
            .map(|si| si.name.clone());
        let server_version = peer_info
            .as_ref()
            .and_then(|info| info.server_info.as_ref())
            .map(|si| si.version.clone());
        let protocol_version = peer_info
            .as_ref()
            .map(|info| format!("{:?}", info.protocol_version));
        let supports_resources = peer_info
            .as_ref()
            .is_some_and(|info| info.capabilities.resources.is_some());
        let supports_prompts = peer_info
            .as_ref()
            .is_some_and(|info| info.capabilities.prompts.is_some());

        let raw_tools = client
            .list_all_tools()
            .await
            .map_err(|error| format!("MCP tools/list 调用失败：{error}"))?;
        let resource_count = if supports_resources {
            client.list_all_resources().await.ok().map(|items| items.len())
        } else {
            None
        };
        let prompt_count = if supports_prompts {
            client.list_all_prompts().await.ok().map(|items| items.len())
        } else {
            None
        };
        let _ = client.cancel().await;
        Ok::<_, String>((
            server_name,
            server_version,
            protocol_version,
            raw_tools,
            resource_count,
            prompt_count,
        ))
    };

    let outcome = tokio::time::timeout(timeout, handshake).await;
    // Always terminate the entire process group / Windows Job and reap the child before returning.
    guard.cleanup().await;
    if let Some(task) = stderr_task {
        let _ = tokio::time::timeout(Duration::from_millis(200), task).await;
    }
    let stderr_excerpt = stderr_buf
        .lock()
        .ok()
        .and_then(|bytes| sanitize_and_truncate_stderr(&bytes, &secrets));

    match outcome {
        Ok(Ok((server_name, server_version, protocol_version, raw_tools, resource_count, prompt_count))) => {
            let tools: Vec<McpProbedTool> = raw_tools
                .into_iter()
                .map(|tool| {
                    let schema_value = serde_json::to_value(&tool).unwrap_or(Value::Null);
                    let schema_bytes = serde_json::to_vec(&schema_value).map_or(0, |v| v.len());
                    let parameters = schema_value
                        .get("inputSchema")
                        .map(extract_tool_parameters)
                        .unwrap_or_default();
                    McpProbedTool {
                        name: redact_secrets(tool.name.as_ref(), &secrets),
                        description: tool
                            .description
                            .map(|desc| redact_secrets(desc.as_ref(), &secrets)),
                        parameters,
                        schema_bytes,
                    }
                })
                .collect();
            let estimated_context_tokens = estimate_tokens_from_tools(&tools);
            McpProbeResult {
                ok: true,
                transport: McpTransport::Stdio,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name: server_name.map(|s| redact_secrets(&s, &secrets)),
                server_version: server_version.map(|s| redact_secrets(&s, &secrets)),
                protocol_version,
                tools,
                resource_count,
                prompt_count,
                estimated_context_tokens,
                estimated_context_is_approximate: true,
                error_category: None,
                error: None,
                stderr_excerpt,
                checked_at: now_secs(),
            }
        }
        Ok(Err(message)) => failed_result(
            McpTransport::Stdio,
            started,
            "protocol_error",
            message,
            stderr_excerpt,
            &secrets,
        ),
        Err(_) => failed_result(
            McpTransport::Stdio,
            started,
            "timeout",
            format!("MCP 探测超时（>{} 秒），已回收子进程树", timeout.as_secs()),
            stderr_excerpt,
            &secrets,
        ),
    }
}

fn validate_remote_mcp_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "MCP 地址不是合法 URL".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("MCP 地址只支持 HTTP 或 HTTPS".into());
    }
    Ok(parsed)
}

fn is_sensitive_query_param(key: &str) -> bool {
    if mcp::sensitive_key(key) {
        return true;
    }
    let lower = key.to_ascii_lowercase();
    ["auth", "sig", "signature", "credential", "pass"]
        .iter()
        .any(|word| lower.contains(word))
}

fn collect_url_secrets(url: &url::Url, secrets: &mut Vec<String>) {
    let push_secret = |secrets: &mut Vec<String>, candidate: &str| {
        let trimmed = candidate.trim();
        if trimmed.len() >= 4 {
            secrets.push(trimmed.to_owned());
        }
    };
    if !url.username().is_empty() {
        push_secret(secrets, url.username());
    }
    if let Some(password) = url.password() {
        push_secret(secrets, password);
        if !url.username().is_empty() {
            push_secret(secrets, &format!("{}:{password}", url.username()));
        }
    }
    for (key, value) in url.query_pairs() {
        if is_sensitive_query_param(&key) {
            push_secret(secrets, &value);
        }
    }
    if let Some(raw_query) = url.query() {
        for pair in raw_query.split('&') {
            if let Some((raw_k, raw_v)) = pair.split_once('=') {
                if is_sensitive_query_param(raw_k) {
                    push_secret(secrets, raw_v);
                }
            }
        }
    }
}

fn parse_jsonrpc_body(content_type: &str, body: &[u8]) -> Result<Value, String> {
    let text = std::str::from_utf8(body).map_err(|_| "MCP 响应不是有效 UTF-8".to_owned())?;
    if content_type.contains("text/event-stream") || text.trim_start().starts_with("data:") || text.trim_start().starts_with("event:") {
        for line in text.lines() {
            if let Some(data) = line.strip_prefix("data:") {
                let trimmed = data.trim();
                if trimmed.is_empty() || trimmed == "[DONE]" {
                    continue;
                }
                if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
                    if value.get("result").is_some() || value.get("error").is_some() {
                        return Ok(value);
                    }
                }
            }
        }
        return Err("SSE 响应中未找到有效的 JSON-RPC 结果".into());
    }
    serde_json::from_str::<Value>(text).map_err(|_| "MCP 响应不是有效的 JSON-RPC 对象".to_owned())
}

fn tools_from_jsonrpc_result(result: &Value, secrets: &[String]) -> Vec<McpProbedTool> {
    result
        .get("tools")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let name = item.get("name")?.as_str()?;
                    let description = item
                        .get("description")
                        .and_then(Value::as_str)
                        .map(|d| redact_secrets(d, secrets));
                    let parameters = item
                        .get("inputSchema")
                        .map(extract_tool_parameters)
                        .unwrap_or_default();
                    let schema_bytes = serde_json::to_vec(item).map_or(0, |v| v.len());
                    Some(McpProbedTool {
                        name: redact_secrets(name, secrets),
                        description,
                        parameters,
                        schema_bytes,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

async fn read_bounded_response(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("读取 MCP 响应失败：{}", error.without_url()))?
    {
        if bytes.len() + chunk.len() > MAX_HTTP_BODY_BYTES {
            return Err("MCP 响应体超过 4 MiB 上限".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn build_http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| format!("无法创建 HTTP 客户端：{error}"))
}

fn apply_headers(
    mut request: reqwest::RequestBuilder,
    headers: &IndexMap<String, String>,
    session_id: Option<&str>,
) -> reqwest::RequestBuilder {
    for (key, value) in headers {
        request = request.header(key.as_str(), value.as_str());
    }
    if let Some(session_id) = session_id {
        request = request.header("Mcp-Session-Id", session_id);
    }
    request
}

async fn probe_http(spec: ResolvedMcpSpec, timeout: Duration) -> McpProbeResult {
    let started = Instant::now();
    let mut secrets = Vec::new();
    let resolved_headers = resolve_map_and_collect_secrets(&spec.headers, &mut secrets);
    let url = match validate_remote_mcp_url(&spec.url) {
        Ok(url) => {
            collect_url_secrets(&url, &mut secrets);
            url
        }
        Err(error) => {
            return failed_result(
                McpTransport::Http,
                started,
                "invalid_config",
                error,
                None,
                &secrets,
            );
        }
    };
    let client = match build_http_client(timeout) {
        Ok(client) => client,
        Err(error) => {
            return failed_result(
                McpTransport::Http,
                started,
                "unreachable",
                error,
                None,
                &secrets,
            );
        }
    };

    let init_payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "cliora-mcp-probe", "version": env!("CARGO_PKG_VERSION") }
        }
    });

    let run = async {
        let init_response = apply_headers(
            client
                .post(url.clone())
                .header("Accept", "application/json, text/event-stream")
                .json(&init_payload),
            &resolved_headers,
            None,
        )
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                ("timeout", "HTTP MCP 握手超时".to_owned())
            } else {
                (
                    "unreachable",
                    format!("无法连接 HTTP MCP 服务：{}", error.without_url()),
                )
            }
        })?;

        let status = init_response.status();
        if status.is_redirection() {
            return Err((
                "redirect_blocked",
                format!(
                    "HTTP MCP 返回重定向（HTTP {}），出于凭据安全已中止探测",
                    status.as_u16()
                ),
            ));
        }
        if matches!(status.as_u16(), 401 | 403) {
            return Err((
                "auth_failed",
                format!("HTTP MCP 认证失败（HTTP {}）", status.as_u16()),
            ));
        }
        if !status.is_success() {
            return Err((
                "http_error",
                format!("HTTP MCP 返回 HTTP {}", status.as_u16()),
            ));
        }

        let session_id = init_response
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let content_type = init_response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let body = read_bounded_response(init_response)
            .await
            .map_err(|msg| ("protocol_error", msg))?;
        let init_json =
            parse_jsonrpc_body(&content_type, &body).map_err(|msg| ("protocol_error", msg))?;
        if let Some(err) = init_json.get("error") {
            return Err(("protocol_error", format!("MCP initialize 返回错误：{err}")));
        }
        let init_result = init_json
            .get("result")
            .ok_or(("protocol_error", "MCP initialize 缺少 result".to_owned()))?;
        let server_name = init_result
            .pointer("/serverInfo/name")
            .and_then(Value::as_str)
            .map(|s| redact_secrets(s, &secrets));
        let server_version = init_result
            .pointer("/serverInfo/version")
            .and_then(Value::as_str)
            .map(|s| redact_secrets(s, &secrets));
        let protocol_version = init_result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let supports_resources = init_result.pointer("/capabilities/resources").is_some();
        let supports_prompts = init_result.pointer("/capabilities/prompts").is_some();

        // Best-effort initialized notification
        let _ = apply_headers(
            client
                .post(url.clone())
                .header("Accept", "application/json, text/event-stream")
                .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })),
            &resolved_headers,
            session_id.as_deref(),
        )
        .send()
        .await;

        let tools_response = apply_headers(
            client
                .post(url.clone())
                .header("Accept", "application/json, text/event-stream")
                .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} })),
            &resolved_headers,
            session_id.as_deref(),
        )
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                ("timeout", "MCP tools/list 请求超时".to_owned())
            } else {
                (
                    "protocol_error",
                    format!("MCP tools/list 请求失败：{}", error.without_url()),
                )
            }
        })?;
        let tools_status = tools_response.status();
        if tools_status.is_redirection() {
            return Err((
                "redirect_blocked",
                "MCP tools/list 发生重定向，出于凭据安全已中止".to_owned(),
            ));
        }
        if matches!(tools_status.as_u16(), 401 | 403) {
            return Err((
                "auth_failed",
                format!("MCP tools/list 认证失败（HTTP {}）", tools_status.as_u16()),
            ));
        }
        if !tools_status.is_success() {
            return Err((
                "http_error",
                format!("MCP tools/list 返回 HTTP {}", tools_status.as_u16()),
            ));
        }
        let tools_ct = tools_response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let tools_body = read_bounded_response(tools_response)
            .await
            .map_err(|msg| ("protocol_error", msg))?;
        let tools_json =
            parse_jsonrpc_body(&tools_ct, &tools_body).map_err(|msg| ("protocol_error", msg))?;
        if let Some(err) = tools_json.get("error") {
            return Err(("protocol_error", format!("MCP tools/list 返回错误：{err}")));
        }
        let tools_result = tools_json
            .get("result")
            .ok_or(("protocol_error", "MCP tools/list 缺少 result".to_owned()))?;
        let tools = tools_from_jsonrpc_result(tools_result, &secrets);

        let resource_count = if supports_resources {
            http_count_collection(&client, &url, &resolved_headers, session_id.as_deref(), "resources/list", "resources", 3).await
        } else {
            None
        };
        let prompt_count = if supports_prompts {
            http_count_collection(&client, &url, &resolved_headers, session_id.as_deref(), "prompts/list", "prompts", 4).await
        } else {
            None
        };

        Ok::<_, (&'static str, String)>((
            server_name,
            server_version,
            protocol_version,
            tools,
            resource_count,
            prompt_count,
        ))
    };

    match tokio::time::timeout(timeout, run).await {
        Ok(Ok((server_name, server_version, protocol_version, tools, resource_count, prompt_count))) => {
            let estimated_context_tokens = estimate_tokens_from_tools(&tools);
            McpProbeResult {
                ok: true,
                transport: McpTransport::Http,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name,
                server_version,
                protocol_version,
                tools,
                resource_count,
                prompt_count,
                estimated_context_tokens,
                estimated_context_is_approximate: true,
                error_category: None,
                error: None,
                stderr_excerpt: None,
                checked_at: now_secs(),
            }
        }
        Ok(Err((category, message))) => {
            failed_result(McpTransport::Http, started, category, message, None, &secrets)
        }
        Err(_) => failed_result(
            McpTransport::Http,
            started,
            "timeout",
            format!("HTTP MCP 探测超时（>{} 秒）", timeout.as_secs()),
            None,
            &secrets,
        ),
    }
}

async fn http_count_collection(
    client: &reqwest::Client,
    url: &url::Url,
    headers: &IndexMap<String, String>,
    session_id: Option<&str>,
    method: &str,
    field: &str,
    id: u64,
) -> Option<usize> {
    let response = apply_headers(
        client
            .post(url.clone())
            .header("Accept", "application/json, text/event-stream")
            .json(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": {} })),
        headers,
        session_id,
    )
    .send()
    .await
    .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let ct = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let body = read_bounded_response(response).await.ok()?;
    let parsed = parse_jsonrpc_body(&ct, &body).ok()?;
    parsed
        .get("result")
        .and_then(|r| r.get(field))
        .and_then(Value::as_array)
        .map(Vec::len)
}

async fn next_sse_event(
    response: &mut reqwest::Response,
    buffer: &mut String,
) -> Result<Option<(Option<String>, String)>, String> {
    loop {
        if let Some(pos) = buffer.find("\n\n").or_else(|| buffer.find("\r\n\r\n")) {
            let sep_len = if buffer[pos..].starts_with("\r\n\r\n") { 4 } else { 2 };
            let block = buffer[..pos].to_owned();
            buffer.drain(..pos + sep_len);
            let mut event_name = None;
            let mut data_lines = Vec::new();
            for raw_line in block.lines() {
                let line = raw_line.trim_end_matches('\r');
                if let Some(rest) = line.strip_prefix("event:") {
                    event_name = Some(rest.trim().to_owned());
                } else if let Some(rest) = line.strip_prefix("data:") {
                    data_lines.push(rest.trim_start().to_owned());
                }
            }
            if !data_lines.is_empty() {
                return Ok(Some((event_name, data_lines.join("\n"))));
            }
            continue;
        }
        let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| format!("读取 SSE 流失败：{}", error.without_url()))?
        else {
            return Ok(None);
        };
        if buffer.len() + chunk.len() > MAX_HTTP_BODY_BYTES {
            return Err("SSE 响应超过 4 MiB 上限".into());
        }
        buffer.push_str(&String::from_utf8_lossy(&chunk));
    }
}

async fn probe_sse(spec: ResolvedMcpSpec, timeout: Duration) -> McpProbeResult {
    let started = Instant::now();
    let mut secrets = Vec::new();
    let resolved_headers = resolve_map_and_collect_secrets(&spec.headers, &mut secrets);
    let url = match validate_remote_mcp_url(&spec.url) {
        Ok(url) => {
            collect_url_secrets(&url, &mut secrets);
            url
        }
        Err(error) => {
            return failed_result(
                McpTransport::Sse,
                started,
                "invalid_config",
                error,
                None,
                &secrets,
            );
        }
    };
    let client = match build_http_client(timeout) {
        Ok(client) => client,
        Err(error) => {
            return failed_result(
                McpTransport::Sse,
                started,
                "unreachable",
                error,
                None,
                &secrets,
            );
        }
    };

    let run = async {
        let mut sse_response = apply_headers(
            client.get(url.clone()).header("Accept", "text/event-stream"),
            &resolved_headers,
            None,
        )
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                ("timeout", "SSE MCP 连接超时".to_owned())
            } else {
                (
                    "unreachable",
                    format!("无法连接 SSE MCP 服务：{}", error.without_url()),
                )
            }
        })?;

        let status = sse_response.status();
        if status.is_redirection() {
            return Err((
                "redirect_blocked",
                format!(
                    "SSE MCP 返回重定向（HTTP {}），出于凭据安全已中止探测",
                    status.as_u16()
                ),
            ));
        }
        if matches!(status.as_u16(), 401 | 403) {
            return Err((
                "auth_failed",
                format!("SSE MCP 认证失败（HTTP {}）", status.as_u16()),
            ));
        }
        if !status.is_success() {
            return Err((
                "http_error",
                format!("SSE MCP 返回 HTTP {}", status.as_u16()),
            ));
        }

        let mut buffer = String::new();
        let mut endpoint_url: Option<url::Url> = None;
        for _ in 0..MAX_SSE_EVENTS {
            let Some((event_name, data)) = next_sse_event(&mut sse_response, &mut buffer)
                .await
                .map_err(|msg| ("protocol_error", msg))?
            else {
                break;
            };
            if event_name.as_deref() == Some("endpoint") {
                let candidate = url
                    .join(data.trim())
                    .map_err(|_| ("protocol_error", "SSE endpoint 地址无效".to_owned()))?;
                if candidate.origin() != url.origin() {
                    return Err((
                        "redirect_blocked",
                        "SSE endpoint 指向不同源地址，出于凭据安全已中止".to_owned(),
                    ));
                }
                endpoint_url = Some(candidate);
                break;
            }
        }
        let post_url = endpoint_url
            .ok_or(("protocol_error", "SSE 流未返回 endpoint 事件".to_owned()))?;
        collect_url_secrets(&post_url, &mut secrets);

        // Send initialize
        let init_post = apply_headers(
            client.post(post_url.clone()).json(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "cliora-mcp-probe", "version": env!("CARGO_PKG_VERSION") }
                }
            })),
            &resolved_headers,
            None,
        )
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                ("timeout", "SSE initialize 请求超时".to_owned())
            } else {
                (
                    "protocol_error",
                    format!("SSE initialize 发送失败：{}", error.without_url()),
                )
            }
        })?;
        if init_post.status().is_redirection() {
            return Err((
                "redirect_blocked",
                "SSE initialize 发生重定向，出于凭据安全已中止".to_owned(),
            ));
        }
        if matches!(init_post.status().as_u16(), 401 | 403) {
            return Err((
                "auth_failed",
                format!("SSE initialize 认证失败（HTTP {}）", init_post.status().as_u16()),
            ));
        }
        if !init_post.status().is_success() {
            return Err((
                "http_error",
                format!("SSE initialize 返回 HTTP {}", init_post.status().as_u16()),
            ));
        }

        // Wait for id=1 JSON-RPC response on SSE stream
        let init_json = read_sse_jsonrpc_id(&mut sse_response, &mut buffer, 1)
            .await
            .map_err(|msg| ("protocol_error", msg))?;
        if let Some(err) = init_json.get("error") {
            return Err(("protocol_error", format!("SSE initialize 返回错误：{err}")));
        }
        let init_result = init_json
            .get("result")
            .ok_or(("protocol_error", "SSE initialize 缺少 result".to_owned()))?;
        let server_name = init_result
            .pointer("/serverInfo/name")
            .and_then(Value::as_str)
            .map(|s| redact_secrets(s, &secrets));
        let server_version = init_result
            .pointer("/serverInfo/version")
            .and_then(Value::as_str)
            .map(|s| redact_secrets(s, &secrets));
        let protocol_version = init_result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .map(str::to_owned);

        let _ = apply_headers(
            client
                .post(post_url.clone())
                .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })),
            &resolved_headers,
            None,
        )
        .send()
        .await;

        let tools_post = apply_headers(
            client
                .post(post_url.clone())
                .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} })),
            &resolved_headers,
            None,
        )
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                ("timeout", "SSE tools/list 请求超时".to_owned())
            } else {
                (
                    "protocol_error",
                    format!("SSE tools/list 发送失败：{}", error.without_url()),
                )
            }
        })?;
        if tools_post.status().is_redirection() {
            return Err((
                "redirect_blocked",
                "SSE tools/list 发生重定向，出于凭据安全已中止".to_owned(),
            ));
        }
        if matches!(tools_post.status().as_u16(), 401 | 403) {
            return Err((
                "auth_failed",
                format!("SSE tools/list 认证失败（HTTP {}）", tools_post.status().as_u16()),
            ));
        }
        if !tools_post.status().is_success() {
            return Err((
                "http_error",
                format!("SSE tools/list 返回 HTTP {}", tools_post.status().as_u16()),
            ));
        }
        let tools_json = read_sse_jsonrpc_id(&mut sse_response, &mut buffer, 2)
            .await
            .map_err(|msg| ("protocol_error", msg))?;
        if let Some(err) = tools_json.get("error") {
            return Err(("protocol_error", format!("SSE tools/list 返回错误：{err}")));
        }
        let tools_result = tools_json
            .get("result")
            .ok_or(("protocol_error", "SSE tools/list 缺少 result".to_owned()))?;
        let tools = tools_from_jsonrpc_result(tools_result, &secrets);

        Ok::<_, (&'static str, String)>((server_name, server_version, protocol_version, tools))
    };

    match tokio::time::timeout(timeout, run).await {
        Ok(Ok((server_name, server_version, protocol_version, tools))) => {
            let estimated_context_tokens = estimate_tokens_from_tools(&tools);
            McpProbeResult {
                ok: true,
                transport: McpTransport::Sse,
                latency_ms: started.elapsed().as_millis() as u64,
                server_name,
                server_version,
                protocol_version,
                tools,
                resource_count: None,
                prompt_count: None,
                estimated_context_tokens,
                estimated_context_is_approximate: true,
                error_category: None,
                error: None,
                stderr_excerpt: None,
                checked_at: now_secs(),
            }
        }
        Ok(Err((category, message))) => {
            failed_result(McpTransport::Sse, started, category, message, None, &secrets)
        }
        Err(_) => failed_result(
            McpTransport::Sse,
            started,
            "timeout",
            format!("SSE MCP 探测超时（>{} 秒）", timeout.as_secs()),
            None,
            &secrets,
        ),
    }
}

async fn read_sse_jsonrpc_id(
    response: &mut reqwest::Response,
    buffer: &mut String,
    expected_id: u64,
) -> Result<Value, String> {
    for _ in 0..MAX_SSE_EVENTS {
        let Some((_event, data)) = next_sse_event(response, buffer).await? else {
            break;
        };
        if let Ok(value) = serde_json::from_str::<Value>(&data) {
            if value.get("id").and_then(Value::as_u64) == Some(expected_id) {
                return Ok(value);
            }
        }
    }
    Err(format!("SSE 流未返回请求 id={expected_id} 的响应"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[test]
    fn redacts_sensitive_env_and_bearer_tokens_from_stderr() {
        let mut env = IndexMap::new();
        env.insert("OPENAI_API_KEY".into(), "sk-secret-value-99999".into());
        env.insert("Authorization".into(), "Bearer tok-xyz-88888".into());
        let mut secrets = Vec::new();
        let _ = resolve_map_and_collect_secrets(&env, &mut secrets);
        let raw = b"fatal: invalid key sk-secret-value-99999 with header Bearer tok-xyz-88888\n";
        let excerpt = sanitize_and_truncate_stderr(raw, &secrets).unwrap();
        assert!(!excerpt.contains("sk-secret-value-99999"));
        assert!(!excerpt.contains("tok-xyz-88888"));
        assert!(excerpt.contains("[REDACTED]"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdio_timeout_kills_entire_process_group_leaving_zero_zombies_and_redacts_stderr() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("grandchild.pid");
        let script = format!(
            "sleep 60 &\necho $! > {}\necho \"leaked=$MY_API_KEY\" >&2\nsleep 60\n",
            pid_file.display()
        );
        let mut env = IndexMap::new();
        env.insert("MY_API_KEY".into(), "super-secret-canary-4242".into());

        let result = probe_mcp_spec(
            ResolvedMcpSpec {
                name: "hanging-mcp".into(),
                transport: McpTransport::Stdio,
                command: "/bin/sh".into(),
                args: vec!["-c".into(), script],
                cwd: String::new(),
                url: String::new(),
                env,
                headers: IndexMap::new(),
            },
            Duration::from_millis(450),
        )
        .await;

        assert!(!result.ok);
        assert_eq!(result.error_category, Some("timeout"));
        let stderr = result.stderr_excerpt.as_deref().unwrap_or("");
        assert!(!stderr.contains("super-secret-canary-4242"), "stderr leaked secret: {stderr}");
        assert!(stderr.contains("[REDACTED]"), "expected redaction marker in: {stderr}");

        // Verify the grandchild spawned by the MCP process was terminated via process_group(0).
        tokio::time::sleep(Duration::from_millis(120)).await;
        if let Ok(pid_text) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_text.trim().parse::<i32>() {
                let alive = unsafe { libc::kill(pid, 0) == 0 };
                assert!(!alive, "grandchild pid {pid} survived MCP probe cleanup");
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdio_rmcp_probe_completes_handshake_lists_tools_and_estimates_tokens() {
        // Minimal compliant stdio MCP JSON-RPC responder in POSIX sh.
        let script = r#"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"demo-stdio","version":"1.2.3"}}}\n'
      ;;
    *'"method":"tools/list"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"echo","description":"Echo text","inputSchema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}}]}}\n'
      ;;
  esac
done
"#;
        let result = probe_mcp_spec(
            ResolvedMcpSpec {
                name: "demo-stdio".into(),
                transport: McpTransport::Stdio,
                command: "/bin/sh".into(),
                args: vec!["-c".into(), script.into()],
                cwd: String::new(),
                url: String::new(),
                env: IndexMap::new(),
                headers: IndexMap::new(),
            },
            Duration::from_secs(5),
        )
        .await;

        assert!(result.ok, "expected ok, got: {:?}", result.error);
        assert_eq!(result.server_name.as_deref(), Some("demo-stdio"));
        assert_eq!(result.server_version.as_deref(), Some("1.2.3"));
        assert_eq!(result.tools.len(), 1);
        assert_eq!(result.tools[0].name, "echo");
        assert_eq!(result.tools[0].parameters, vec!["text*".to_owned()]);
        assert!(result.estimated_context_tokens > 0);
        assert!(result.estimated_context_is_approximate);
    }

    #[tokio::test]
    async fn http_mcp_probe_lists_tools_and_blocks_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for step in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                reader.read_line(&mut req_line).unwrap();
                let mut content_len = 0usize;
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    if header == "\r\n" || header.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = header.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0 {
                    std::io::Read::read_exact(&mut reader, &mut body).unwrap();
                }
                if req_line.contains("/redirect") {
                    write!(
                        stream,
                        "HTTP/1.1 302 Found\r\nLocation: http://{addr}/mcp\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                    continue;
                }
                let response_body = match step {
                    0 => r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"http-mcp","version":"0.9.0"}}}"#,
                    1 => "",
                    _ => r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"search_docs","description":"Search documentation","inputSchema":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"integer"}},"required":["query"]}}]}}"#,
                };
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: sess-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response_body.len(),
                    response_body
                )
                .unwrap();
            }
        });

        let ok_res = probe_mcp_spec(
            ResolvedMcpSpec {
                name: "http-mcp".into(),
                transport: McpTransport::Http,
                command: String::new(),
                args: Vec::new(),
                cwd: String::new(),
                url: format!("http://{addr}/mcp"),
                env: IndexMap::new(),
                headers: IndexMap::new(),
            },
            Duration::from_secs(5),
        )
        .await;
        assert!(ok_res.ok, "expected ok, got {:?}", ok_res.error);
        assert_eq!(ok_res.server_name.as_deref(), Some("http-mcp"));
        assert_eq!(ok_res.tools.len(), 1);
        assert_eq!(ok_res.tools[0].name, "search_docs");
        assert!(ok_res.tools[0].parameters.contains(&"query*".to_owned()));
        assert!(ok_res.estimated_context_tokens > 0);

        let redir_res = probe_mcp_spec(
            ResolvedMcpSpec {
                name: "redir-mcp".into(),
                transport: McpTransport::Http,
                command: String::new(),
                args: Vec::new(),
                cwd: String::new(),
                url: format!("http://{addr}/redirect"),
                env: IndexMap::new(),
                headers: IndexMap::new(),
            },
            Duration::from_secs(5),
        )
        .await;
        assert!(!redir_res.ok);
        assert_eq!(redir_res.error_category, Some("redirect_blocked"));

        server.join().unwrap();
    }

    #[test]
    fn windows_stdio_resolution_skips_unix_shim_and_formats_batch_invocation() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("npx"), "#!/bin/sh\n").unwrap();
        std::fs::write(dir.path().join("npx.cmd"), "@echo off\r\n").unwrap();
        std::fs::write(dir.path().join("tool.exe"), "MZ").unwrap();
        std::fs::write(dir.path().join("tool.cmd"), "@echo off\r\n").unwrap();

        let npx = resolve_stdio_executable_in_dirs("npx", &[dir.path().to_path_buf()], true);
        assert_eq!(npx, dir.path().join("npx.cmd"));

        let tool = resolve_stdio_executable_in_dirs("tool", &[dir.path().to_path_buf()], true);
        assert_eq!(tool, dir.path().join("tool.exe"));

        let line = format_windows_batch_invocation(
            Path::new(r"C:\Program Files\nodejs\npx.cmd"),
            &["-y".into(), "@modelcontextprotocol/server-memory".into()],
        );
        assert_eq!(
            line,
            r#""C:\Program Files\nodejs\npx.cmd" "-y" "@modelcontextprotocol/server-memory""#
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdio_probe_injects_process_environment_path_and_allows_custom_path_override() {
        let script = r#"
printf 'PATH=%s\n' "$PATH" >&2
exit 1
"#;
        let expected_path = crate::process_environment::path()
            .expect("process_environment::path")
            .to_string_lossy()
            .into_owned();
        let default_res = probe_mcp_spec(
            ResolvedMcpSpec {
                name: "path-check".into(),
                transport: McpTransport::Stdio,
                command: "/bin/sh".into(),
                args: vec!["-c".into(), script.into()],
                cwd: String::new(),
                url: String::new(),
                env: IndexMap::new(),
                headers: IndexMap::new(),
            },
            Duration::from_secs(3),
        )
        .await;
        let stderr = default_res.stderr_excerpt.as_deref().unwrap_or("");
        assert!(
            stderr.contains(&format!("PATH={}", &expected_path[..expected_path.len().min(64)])),
            "expected recovered PATH in child env, got stderr: {stderr}"
        );

        let mut custom_env = IndexMap::new();
        custom_env.insert("PATH".into(), "/custom/mcp/bin:/usr/bin".into());
        let override_res = probe_mcp_spec(
            ResolvedMcpSpec {
                name: "path-override".into(),
                transport: McpTransport::Stdio,
                command: "/bin/sh".into(),
                args: vec!["-c".into(), script.into()],
                cwd: String::new(),
                url: String::new(),
                env: custom_env,
                headers: IndexMap::new(),
            },
            Duration::from_secs(3),
        )
        .await;
        let override_stderr = override_res.stderr_excerpt.as_deref().unwrap_or("");
        assert!(
            override_stderr.contains("PATH=/custom/mcp/bin:/usr/bin"),
            "expected custom PATH override, got: {override_stderr}"
        );
    }

    #[tokio::test]
    async fn http_mcp_probe_fails_on_tools_list_non_2xx_and_jsonrpc_error() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            // Two probes x 3 requests each (initialize, notifications/initialized, tools/list)
            for req_idx in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut req_line = String::new();
                reader.read_line(&mut req_line).unwrap();
                let mut content_len = 0usize;
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    if header == "\r\n" || header.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = header.split_once(':') {
                        if k.eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; content_len];
                if content_len > 0 {
                    std::io::Read::read_exact(&mut reader, &mut body).unwrap();
                }
                match req_idx {
                    0 | 3 => {
                        let resp = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"http-mcp","version":"1.0"}}}"#;
                        write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            resp.len(),
                            resp
                        )
                        .unwrap();
                    }
                    1 | 4 => {
                        write!(
                            stream,
                            "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        )
                        .unwrap();
                    }
                    2 => {
                        // First probe: tools/list returns HTTP 401
                        let resp = r#"{"error":"unauthorized"}"#;
                        write!(
                            stream,
                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            resp.len(),
                            resp
                        )
                        .unwrap();
                    }
                    _ => {
                        // Second probe: tools/list returns HTTP 200 with JSON-RPC error object
                        let resp = r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"Method not found"}}"#;
                        write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            resp.len(),
                            resp
                        )
                        .unwrap();
                    }
                }
            }
        });

        let spec = ResolvedMcpSpec {
            name: "http-fail".into(),
            transport: McpTransport::Http,
            command: String::new(),
            args: Vec::new(),
            cwd: String::new(),
            url: format!("http://{addr}/mcp"),
            env: IndexMap::new(),
            headers: IndexMap::new(),
        };

        let auth_fail = probe_mcp_spec(spec.clone(), Duration::from_secs(5)).await;
        assert!(!auth_fail.ok, "HTTP 401 on tools/list must fail");
        assert_eq!(auth_fail.error_category, Some("auth_failed"));

        let rpc_fail = probe_mcp_spec(spec, Duration::from_secs(5)).await;
        assert!(!rpc_fail.ok, "JSON-RPC error on tools/list must fail");
        assert_eq!(rpc_fail.error_category, Some("protocol_error"));

        server.join().unwrap();
    }

    #[tokio::test]
    async fn http_and_sse_connection_errors_redact_url_userinfo_and_query_secrets() {
        // Bind and immediately drop a loopback listener to obtain a closed port.
        let closed_port = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let secret_url = format!(
            "http://alice:super-pass-99@127.0.0.1:{closed_port}/mcp?api_key=sk-query-secret-77&token=tok-leak-88"
        );

        for transport in [McpTransport::Http, McpTransport::Sse] {
            let res = probe_mcp_spec(
                ResolvedMcpSpec {
                    name: "secret-url".into(),
                    transport,
                    command: String::new(),
                    args: Vec::new(),
                    cwd: String::new(),
                    url: secret_url.clone(),
                    env: IndexMap::new(),
                    headers: IndexMap::new(),
                },
                Duration::from_secs(3),
            )
            .await;
            assert!(!res.ok);
            let error = res.error.as_deref().unwrap_or("");
            for leaked in ["alice", "super-pass-99", "sk-query-secret-77", "tok-leak-88"] {
                assert!(
                    !error.contains(leaked),
                    "transport {:?} error leaked URL secret `{leaked}`: {error}",
                    transport
                );
            }
        }
    }
}
