//! Custom local stdio ACP agents: CRUD, `CredentialStore`-backed env secrets,
//! handshake test, and read-only launch catalog summaries (R16).
//!
//! Stored locally in `app_settings['acp_custom_agents_v1']` (never synced via
//! WebDAV, never exported with secrets). Sensitive environment variables persist
//! ONLY their `CredentialStore` reference ID and are resolved strictly at spawn
//! time. Mobile companion clients receive only sanitized `AcpCustomAgentSummary`
//! rows (read-only selection, zero edit/delete, zero env/secret values).

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::adapters::{AcpCommand, AcpYolo, LaunchMode};
use crate::credentials::CredentialStore;
use crate::database::Database;

use super::capabilities::AcpAgentDescriptor;
use super::protocol::{ProtocolPreference, SessionEnvironment};
use super::AcpStart;

pub const APP_SETTINGS_KEY: &str = "acp_custom_agents_v1";
pub const CUSTOM_TOOL_ID_PREFIX: &str = "custom:";
const SECRET_REF_PREFIX: &str = "acp-custom-env-";
const MAX_AGENTS: usize = 64;
const MAX_ARGS: usize = 64;
const MAX_ENV_VARS: usize = 64;
const MAX_TEXT: usize = 512;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
// The entire collection is one settings row. Do not race read/modify/write
// across an editor, an installation and a delete on different worker threads.
static AGENT_WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct Document {
    version: u32,
    agents: Vec<AcpCustomAgent>,
}

impl Document {
    fn parse(raw: &str) -> Result<Self, String> {
        let doc: Document =
            serde_json::from_str(raw).map_err(|_| "自定义 ACP Agent 配置格式无法识别".to_string())?;
        if doc.version != 1 {
            return Err("自定义 ACP Agent 配置版本暂不支持".into());
        }
        Ok(doc)
    }
}

/// One environment variable on a custom stdio ACP agent.
///
/// Non-sensitive entries set `value` and leave `credential_reference` as `None`.
/// Sensitive entries store ONLY `credential_reference` (pointing into `CredentialStore`)
/// and NEVER persist plaintext values in SQLite.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCustomAgentEnvVar {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_reference: Option<String>,
}

/// Full local desktop configuration for a custom stdio ACP agent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCustomAgent {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: Vec<AcpCustomAgentEnvVar>,
    #[serde(default = "default_true")]
    pub probe_capabilities: bool,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_spec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub updated_at: u64,
}

fn default_true() -> bool {
    true
}

/// Read-only sanitized summary exposed to desktop launcher and mobile `LaunchCatalog`.
/// Never carries environment variables or credential references.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCustomAgentSummary {
    pub id: String,
    pub tool_id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub enabled: bool,
    pub confirmed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_spec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

impl From<&AcpCustomAgent> for AcpCustomAgentSummary {
    fn from(agent: &AcpCustomAgent) -> Self {
        Self {
            id: agent.id.clone(),
            tool_id: tool_id_for(&agent.id),
            name: agent.name.clone(),
            command: agent.command.clone(),
            args: agent.args.clone(),
            enabled: agent.enabled,
            confirmed: agent.confirmed,
            source_url: agent.source_url.clone(),
            package_spec: agent.package_spec.clone(),
            version: agent.version.clone(),
            description: agent.description.clone(),
        }
    }
}

/// Outcome of a real stdio JSON-RPC `initialize` handshake test.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAgentHandshakeResult {
    pub ok: bool,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    pub protocol_version: Option<u32>,
    pub capabilities: Option<AcpAgentDescriptor>,
    pub error: Option<String>,
    pub diagnostics: Vec<String>,
}

/// Optional launch overrides when starting a custom local stdio ACP session.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomAgentLaunchOptions {
    pub protocol: Option<ProtocolPreference>,
    pub mode: Option<LaunchMode>,
    pub project_id: Option<String>,
    pub resume_native_id: Option<String>,
    pub session_environment: Option<SessionEnvironment>,
    pub initial_prompt: Option<String>,
    #[serde(default)]
    pub environment: Option<crate::launch::LaunchEnvironmentSelection>,
}

pub fn tool_id_for(id: &str) -> String {
    if id.starts_with(CUSTOM_TOOL_ID_PREFIX) {
        id.to_owned()
    } else {
        format!("{CUSTOM_TOOL_ID_PREFIX}{id}")
    }
}

pub fn valid_secret_ref(reference: &str) -> bool {
    let trimmed = reference.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return false;
    }
    (trimmed.starts_with(SECRET_REF_PREFIX) || crate::native::profile::valid_connection_secret_ref(trimmed))
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// Store a sensitive environment variable value in `CredentialStore` and return
/// its opaque reference ID for persistence in `AcpCustomAgentEnvVar`.
pub fn store_env_secret(
    credentials: &dyn CredentialStore,
    existing_ref: Option<&str>,
    secret_value: &str,
) -> Result<String, String> {
    if secret_value.is_empty() {
        return Err("环境变量密钥值不能为空".into());
    }
    let reference = match existing_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(existing) if valid_secret_ref(existing) => existing.to_owned(),
        _ => format!("{SECRET_REF_PREFIX}{}", uuid::Uuid::new_v4()),
    };
    credentials.put(&reference, secret_value)?;
    Ok(reference)
}

/// Delete a stored secret reference created for a custom agent environment variable.
pub fn delete_env_secret(credentials: &dyn CredentialStore, reference: &str) -> Result<(), String> {
    if !valid_secret_ref(reference) {
        return Err("无效的环境变量凭据引用".into());
    }
    credentials.delete(reference)
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn clean_single_line(raw: &str, max_len: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > max_len
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn validate_env_key(key: &str) -> Result<String, String> {
    let trimmed = key.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains('=')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || trimmed.as_bytes()[0].is_ascii_digit()
    {
        return Err(format!("无效的环境变量名：{trimmed}"));
    }
    Ok(trimmed.to_owned())
}

fn validate_and_normalize(mut agent: AcpCustomAgent) -> Result<AcpCustomAgent, String> {
    agent.name = clean_single_line(&agent.name, 120)
        .ok_or_else(|| "Agent 名称不能为空且不能包含控制字符".to_string())?;
    agent.command = clean_single_line(&agent.command, MAX_TEXT)
        .ok_or_else(|| "可执行命令不能为空且必须为单行路径或命令名".to_string())?;
    if agent
        .command
        .chars()
        .any(|c| matches!(c, '\n' | '\r' | ';' | '|' | '&' | '`' | '$'))
    {
        return Err("可执行命令不能包含 Shell 管道或连接符，请将参数放入参数列表".into());
    }
    if agent.args.len() > MAX_ARGS {
        return Err(format!("命令参数数量不能超过 {MAX_ARGS} 个"));
    }
    for arg in &mut agent.args {
        if arg.chars().count() > 2048 || arg.chars().any(|c| c == '\0') {
            return Err("命令参数包含非法字符或超出长度限制".into());
        }
    }
    agent.cwd = agent
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            clean_single_line(s, 1024).ok_or_else(|| "工作目录路径无效".to_string())
        })
        .transpose()?;
    if agent.env.len() > MAX_ENV_VARS {
        return Err(format!("环境变量数量不能超过 {MAX_ENV_VARS} 个"));
    }
    let mut seen_keys = std::collections::HashSet::new();
    for entry in &mut agent.env {
        entry.key = validate_env_key(&entry.key)?;
        if !seen_keys.insert(entry.key.clone()) {
            return Err(format!("存在重复的环境变量名：{}", entry.key));
        }
        let has_plain = entry.value.as_ref().is_some_and(|v| !v.is_empty());
        let has_ref = entry
            .credential_reference
            .as_ref()
            .is_some_and(|r| !r.trim().is_empty());
        if has_plain && has_ref {
            return Err(format!(
                "环境变量 {} 不能同时设置明文值与凭据引用",
                entry.key
            ));
        }
        if let Some(reference) = entry.credential_reference.as_deref() {
            let trimmed = reference.trim();
            if trimmed.is_empty() {
                entry.credential_reference = None;
            } else if !valid_secret_ref(trimmed) {
                return Err(format!(
                    "环境变量 {} 的凭据引用无效，请先通过凭据库保存",
                    entry.key
                ));
            } else {
                entry.credential_reference = Some(trimmed.to_owned());
                entry.value = None;
            }
        }
    }
    if agent.enabled && !agent.confirmed {
        return Err("首次启用自定义本地 stdio ACP Agent 前必须明确确认完整命令与来源".into());
    }
    agent.source_url = agent
        .source_url
        .as_deref()
        .and_then(|s| clean_single_line(s, 1024));
    agent.package_spec = agent
        .package_spec
        .as_deref()
        .and_then(|s| clean_single_line(s, 1024));
    agent.version = agent
        .version
        .as_deref()
        .and_then(|s| clean_single_line(s, 128));
    agent.description = agent
        .description
        .as_deref()
        .and_then(|s| clean_single_line(s, 1024));
    if agent.id.trim().is_empty() {
        agent.id = format!("custom-agent-{}", uuid::Uuid::new_v4());
    } else {
        agent.id = clean_single_line(&agent.id, 128)
            .ok_or_else(|| "自定义 Agent ID 无效".to_string())?;
    }
    agent.updated_at = unix_now_ms();
    Ok(agent)
}

fn read(db: &Database) -> Result<Document, String> {
    let raw: Option<String> = db.with_read_connection(|conn| {
        conn.query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            [APP_SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| err.to_string())
    })?;
    match raw {
        Some(text) => Document::parse(&text),
        None => Ok(Document {
            version: 1,
            agents: Vec::new(),
        }),
    }
}

fn write(db: &Database, doc: &Document) -> Result<(), String> {
    let encoded =
        serde_json::to_string(doc).map_err(|_| "无法序列化自定义 ACP Agent 配置".to_string())?;
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![APP_SETTINGS_KEY, encoded],
        )
        .map(|_| ())
        .map_err(|err| err.to_string())
    })
}

/// List all stored custom local stdio ACP agents (desktop settings).
pub fn list(db: &Database) -> Result<Vec<AcpCustomAgent>, String> {
    Ok(read(db)?.agents)
}

/// Read-only enabled & confirmed custom agents for desktop launcher and mobile `LaunchCatalog`.
/// Never leaks environment variables or credential references; returns empty on read error.
pub fn list_enabled(db: &Database) -> Vec<AcpCustomAgentSummary> {
    read(db)
        .map(|doc| {
            doc.agents
                .iter()
                .filter(|agent| agent.enabled && agent.confirmed)
                .map(AcpCustomAgentSummary::from)
                .collect()
        })
        .unwrap_or_default()
}

pub fn load(db: &Database, id: &str) -> Result<AcpCustomAgent, String> {
    let stripped = id.strip_prefix(CUSTOM_TOOL_ID_PREFIX).unwrap_or(id);
    read(db)?
        .agents
        .into_iter()
        .find(|agent| agent.id == id || agent.id == stripped)
        .ok_or_else(|| "自定义 ACP Agent 不存在，可能已被删除".to_string())
}

pub fn save(db: &Database, agent: AcpCustomAgent) -> Result<AcpCustomAgent, String> {
    save_inner(db, agent, None, BTreeMap::new())
}

/// New secrets live outside the serializable settings document. Match them by
/// the validated key and allocate fresh references only after local validation.
pub fn save_with_credentials(
    db: &Database,
    agent: AcpCustomAgent,
    credentials: &dyn CredentialStore,
    secrets: BTreeMap<String, String>,
) -> Result<AcpCustomAgent, String> {
    save_inner(db, agent, Some(credentials), secrets)
}

fn save_inner(
    db: &Database,
    agent: AcpCustomAgent,
    credentials: Option<&dyn CredentialStore>,
    secrets: BTreeMap<String, String>,
) -> Result<AcpCustomAgent, String> {
    let mut normalized = validate_and_normalize(agent)?;
    let _guard = AGENT_WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let mut doc = read(db)?;
    let position = doc.agents.iter().position(|row| row.id == normalized.id);
    if position.is_none() && doc.agents.len() >= MAX_AGENTS {
        return Err(format!("自定义 ACP Agent 数量已达上限（{MAX_AGENTS}）"));
    }
    if secrets.iter().any(|(key, value)| {
        value.is_empty() || !normalized.env.iter().any(|item| {
            &item.key == key && item.value.is_none() && item.credential_reference.is_none()
        })
    }) {
        return Err("凭据与环境变量不匹配，请检查变量名和值".into());
    }
    let mut staged = Vec::new();
    let result = (|| {
        if let Some(store) = credentials {
            for item in &mut normalized.env {
                if let Some(value) = secrets.get(&item.key) {
                    let reference = format!("{SECRET_REF_PREFIX}{}", uuid::Uuid::new_v4());
                    staged.push(reference.clone());
                    store.put(&reference, value)
                        .map_err(|_| "无法保存环境变量凭据，请检查本机凭据库后重试".to_string())?;
                    item.credential_reference = Some(reference);
                }
            }
        }
        let replaced = if let Some(index) = position {
            Some(std::mem::replace(&mut doc.agents[index], normalized.clone()))
        } else {
            doc.agents.push(normalized.clone());
            None
        };
        write(db, &doc)?;
        if let (Some(store), Some(previous)) = (credentials, replaced) {
            release_unused(store, &doc, previous);
        }
        Ok(normalized)
    })();
    if let (Some(store), Err(_)) = (credentials, &result) {
        for reference in staged {
            let _ = store.delete(&reference);
        }
    }
    result
}

pub fn delete(db: &Database, id: &str, credentials: &dyn CredentialStore) -> Result<(), String> {
    let _guard = AGENT_WRITES.lock().unwrap_or_else(|e| e.into_inner());
    let mut doc = read(db)?;
    let Some(pos) = doc.agents.iter().position(|agent| agent.id == id) else {
        return Err("自定义 ACP Agent 不存在，可能已被删除".into());
    };
    let removed = doc.agents.remove(pos);
    write(db, &doc)?;
    release_unused(credentials, &doc, removed);
    Ok(())
}

fn release_unused(credentials: &dyn CredentialStore, doc: &Document, removed: AcpCustomAgent) {
    for var in removed.env {
        if let Some(reference) = var.credential_reference {
            if reference.starts_with(SECRET_REF_PREFIX)
                && !doc.agents.iter().flat_map(|a| &a.env)
                    .any(|item| item.credential_reference.as_ref() == Some(&reference))
            {
                let _ = credentials.delete(&reference);
            }
        }
    }
}

/// Resolve environment variables for process spawn ONLY.
pub fn resolve_environment(
    agent: &AcpCustomAgent,
    credentials: &dyn CredentialStore,
) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::with_capacity(agent.env.len());
    for var in &agent.env {
        if let Some(reference) = var.credential_reference.as_deref() {
            let secret = credentials.get(reference).map_err(|_| {
                format!(
                    "无法读取环境变量 {} 对应的本机凭据，请重新在设置中保存",
                    var.key
                )
            })?;
            out.push((var.key.clone(), secret));
        } else if let Some(plain) = var.value.as_ref() {
            out.push((var.key.clone(), plain.clone()));
        }
    }
    Ok(out)
}

/// Build an `AcpStart` for launching a live local stdio ACP session using Cliora's
/// shared ACP engine, permission profiles (`AcpYolo::Client`), and timeline.
#[allow(clippy::too_many_arguments)]
pub fn build_acp_start(
    agent: &AcpCustomAgent,
    credentials: &dyn CredentialStore,
    directory: PathBuf,
    project_id: Option<String>,
    mode: LaunchMode,
    protocol: ProtocolPreference,
    initial_prompt: Option<String>,
    resume_native_id: Option<String>,
    session_environment: SessionEnvironment,
) -> Result<AcpStart, String> {
    build_acp_start_with_env(
        agent,
        credentials,
        directory,
        project_id,
        mode,
        protocol,
        initial_prompt,
        resume_native_id,
        session_environment,
        Vec::new(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_acp_start_with_env(
    agent: &AcpCustomAgent,
    credentials: &dyn CredentialStore,
    directory: PathBuf,
    project_id: Option<String>,
    mode: LaunchMode,
    protocol: ProtocolPreference,
    initial_prompt: Option<String>,
    resume_native_id: Option<String>,
    session_environment: SessionEnvironment,
    user_environment: Vec<(String, String)>,
) -> Result<AcpStart, String> {
    if !agent.confirmed {
        return Err("此自定义 ACP Agent 尚未经过安全确认，请先在设置中确认后再启动".into());
    }
    if !agent.enabled {
        return Err("此自定义 ACP Agent 已禁用，请先在设置中启用".into());
    }
    let resolved_env = resolve_environment(agent, credentials)?;
    let command = AcpCommand {
        program: PathBuf::from(&agent.command),
        args: agent.args.clone(),
        environment: resolved_env,
        remove_environment: Vec::new(),
        origin: "custom_stdio",
        yolo: Some(AcpYolo::Client),
        yolo_mode: None,
    };
    Ok(AcpStart {
        tool_id: tool_id_for(&agent.id),
        project_id,
        directory,
        mode,
        command,
        environment: Vec::new(),
        user_environment,
        remove_environment: Vec::new(),
        credential: None,
        session_markers: &[],
        initial_prompt,
        resume_native_id,
        timeout: Duration::from_secs(120),
        yolo_mode: None,
        protocol,
        session_environment,
        endpoint: None,
        remote_target: None,
        ssh_owner: None,
    })
}

/// Run a real bounded JSON-RPC `initialize` handshake against a custom stdio ACP agent
/// and close the child process cleanly. Never logs or returns resolved secret values.
pub fn test_handshake(
    agent: &AcpCustomAgent,
    credentials: &dyn CredentialStore,
    working_dir: Option<&Path>,
) -> CustomAgentHandshakeResult {
    let resolved_env = match resolve_environment(agent, credentials) {
        Ok(env) => env,
        Err(error) => {
            return CustomAgentHandshakeResult {
                ok: false,
                agent_name: None,
                agent_version: None,
                protocol_version: None,
                capabilities: None,
                error: Some(error),
                diagnostics: Vec::new(),
            };
        }
    };

    let mut cmd = Command::new(&agent.command);
    cmd.args(&agent.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = working_dir
        .map(Path::to_path_buf)
        .or_else(|| agent.cwd.as_deref().map(PathBuf::from))
    {
        if dir.is_dir() {
            cmd.current_dir(dir);
        }
    }
    for (k, v) in &resolved_env {
        cmd.env(k, v);
    }

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            let missing_binary_hint = error.kind() == std::io::ErrorKind::NotFound
                && !Path::new(&agent.command).is_absolute()
                && agent
                    .package_spec
                    .as_deref()
                    .is_some_and(|s| s.starts_with("https://") || s.starts_with("http://127.0.0.1") || s.starts_with("http://localhost"));
            let message = if missing_binary_hint {
                format!(
                    "无法启动命令 `{}`：尚未下载该 Registry Agent 的本地二进制包，请点击「下载二进制」或从 ACP Registry 重新接入（{error}）",
                    agent.command
                )
            } else {
                format!("无法启动命令 `{}`：{error}", agent.command)
            };
            return CustomAgentHandshakeResult {
                ok: false,
                agent_name: None,
                agent_version: None,
                protocol_version: None,
                capabilities: None,
                error: Some(message),
                diagnostics: Vec::new(),
            };
        }
    };

    let mut stdin = match child.stdin.take() {
        Some(stdin) => stdin,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return CustomAgentHandshakeResult {
                ok: false,
                agent_name: None,
                agent_version: None,
                protocol_version: None,
                capabilities: None,
                error: Some("无法打开子进程标准输入".into()),
                diagnostics: Vec::new(),
            };
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (tx, rx) = mpsc::channel::<Result<Value, String>>();
    if let Some(stdout) = stdout {
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(text) => {
                        let trimmed = text.trim();
                        if !trimmed.starts_with('{') {
                            continue;
                        }
                        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                            if val.get("id").and_then(Value::as_i64) == Some(1) {
                                let _ = tx.send(Ok(val));
                                return;
                            }
                        }
                    }
                    Err(err) => {
                        let _ = tx.send(Err(format!("读取握手响应失败：{err}")));
                        return;
                    }
                }
            }
            let _ = tx.send(Err("子进程在返回 initialize 响应前已退出".into()));
        });
    }

    let (err_tx, err_rx) = mpsc::channel::<Vec<String>>();
    if let Some(stderr) = stderr {
        std::thread::spawn(move || {
            let mut lines = Vec::new();
            let reader = BufReader::new(stderr);
            for line in reader.lines().take(12).flatten() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    lines.push(super::timeline::cap(trimmed, 300).0);
                }
            }
            let _ = err_tx.send(lines);
        });
    }

    let init_request = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientInfo": { "name": "cliora", "version": env!("CARGO_PKG_VERSION") },
            "clientCapabilities": {}
        }
    });
    if let Err(error) = writeln!(stdin, "{init_request}").and_then(|_| stdin.flush()) {
        let _ = child.kill();
        let _ = child.wait();
        return CustomAgentHandshakeResult {
            ok: false,
            agent_name: None,
            agent_version: None,
            protocol_version: None,
            capabilities: None,
            error: Some(format!("发送 initialize 请求失败：{error}")),
            diagnostics: Vec::new(),
        };
    }

    let outcome = rx.recv_timeout(HANDSHAKE_TIMEOUT);
    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    let diagnostics = err_rx
        .recv_timeout(Duration::from_millis(200))
        .unwrap_or_default();

    match outcome {
        Ok(Ok(reply)) => {
            if let Some(err) = reply.get("error") {
                let msg = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("initialize 返回错误");
                return CustomAgentHandshakeResult {
                    ok: false,
                    agent_name: None,
                    agent_version: None,
                    protocol_version: None,
                    capabilities: None,
                    error: Some(msg.to_owned()),
                    diagnostics,
                };
            }
            let Some(result) = reply.get("result") else {
                return CustomAgentHandshakeResult {
                    ok: false,
                    agent_name: None,
                    agent_version: None,
                    protocol_version: None,
                    capabilities: None,
                    error: Some("initialize 响应缺少 result 字段".into()),
                    diagnostics,
                };
            };
            let descriptor = if agent.probe_capabilities {
                Some(super::capabilities::agent_descriptor(result))
            } else {
                None
            };
            let protocol_version = result
                .get("protocolVersion")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok());
            let info = result
                .get("agentInfo")
                .or_else(|| result.get("info"));
            let agent_name = info
                .and_then(|i| i.get("title").or_else(|| i.get("name")))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let agent_version = info
                .and_then(|i| i.get("version"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            CustomAgentHandshakeResult {
                ok: true,
                agent_name,
                agent_version,
                protocol_version,
                capabilities: descriptor,
                error: None,
                diagnostics,
            }
        }
        Ok(Err(error)) => CustomAgentHandshakeResult {
            ok: false,
            agent_name: None,
            agent_version: None,
            protocol_version: None,
            capabilities: None,
            error: Some(error),
            diagnostics,
        },
        Err(_) => CustomAgentHandshakeResult {
            ok: false,
            agent_name: None,
            agent_version: None,
            protocol_version: None,
            capabilities: None,
            error: Some("ACP 握手超时（10 秒内未收到 initialize 响应）".into()),
            diagnostics,
        },
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    struct MemoryCredentials(Mutex<HashMap<String, String>>);

    impl CredentialStore for MemoryCredentials {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.to_owned(), secret.to_owned());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.0
                .lock()
                .unwrap()
                .get(id)
                .cloned()
                .ok_or_else(|| "missing".to_string())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    #[test]
    fn editor_credentials_are_keyed_and_rolled_back_when_the_document_cannot_be_written() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let creds = MemoryCredentials::default();
        let draft: AcpCustomAgent = serde_json::from_value(json!({
            "name": "Example", "command": "example",
            "env": [{"key": "B"}, {"key": "MODE", "value": "demo"}, {"key": "A"}]
        })).unwrap();
        let secrets = || BTreeMap::from([
            ("A".to_owned(), "canary-a".to_owned()),
            ("B".to_owned(), "canary-b".to_owned()),
        ]);
        let mut invalid = draft.clone();
        invalid.env[2].value = Some("plain".into());
        assert!(save_with_credentials(&db, invalid, &creds, secrets()).is_err());
        assert!(creds.0.lock().unwrap().is_empty());
        let saved = save_with_credentials(&db, draft, &creds, secrets()).unwrap();
        assert_eq!(resolve_environment(&saved, &creds).unwrap(), vec![
            ("B".into(), "canary-b".into()),
            ("MODE".into(), "demo".into()),
            ("A".into(), "canary-a".into()),
        ]);
        assert!(!serde_json::to_string(&read(&db).unwrap()).unwrap().contains("canary-"));
        let mut changed = saved.clone();
        changed.env[0].credential_reference = None;
        changed.env.pop();
        let replacement = || BTreeMap::from([("B".to_owned(), "replaced".to_owned())]);
        db.with_connection(|conn| conn.execute_batch("PRAGMA query_only = ON").map_err(|e| e.to_string())).unwrap();
        let result = save_with_credentials(&db, changed.clone(), &creds, replacement());
        assert!(result.is_err());
        db.with_connection(|conn| conn.execute_batch("PRAGMA query_only = OFF").map_err(|e| e.to_string())).unwrap();
        assert_eq!(creds.0.lock().unwrap().len(), 2);
        assert_eq!(load(&db, &saved.id).unwrap(), saved);
        assert_eq!(resolve_environment(&saved, &creds).unwrap()[0].1, "canary-b");
        let updated = save_with_credentials(&db, changed, &creds, replacement()).unwrap();
        assert_eq!(creds.0.lock().unwrap().len(), 1);
        assert_eq!(resolve_environment(&updated, &creds).unwrap()[0].1, "replaced");
    }

    #[test]
    fn crud_enforces_confirmation_and_credential_store_isolation() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let creds = MemoryCredentials::default();

        // Refuses enabling without explicit confirmation
        let unconfirmed = AcpCustomAgent {
            id: String::new(),
            name: "Demo Stdio".into(),
            command: "node".into(),
            args: vec!["agent.mjs".into()],
            cwd: None,
            env: Vec::new(),
            probe_capabilities: true,
            enabled: true,
            confirmed: false,
            source_url: Some("https://example.com/registry.json".into()),
            package_spec: Some("demo@1.0.0".into()),
            version: Some("1.0.0".into()),
            description: Some("Demo custom ACP agent".into()),
            updated_at: 0,
        };
        assert!(save(&db, unconfirmed.clone()).is_err());

        // Store secret env via CredentialStore reference only
        let secret_ref = store_env_secret(&creds, None, "canary-secret-value-42").unwrap();
        let mut confirmed = unconfirmed;
        confirmed.confirmed = true;
        confirmed.env = vec![
            AcpCustomAgentEnvVar {
                key: "API_TOKEN".into(),
                value: None,
                credential_reference: Some(secret_ref.clone()),
            },
            AcpCustomAgentEnvVar {
                key: "LOG_LEVEL".into(),
                value: Some("info".into()),
                credential_reference: None,
            },
        ];
        let saved = save(&db, confirmed).unwrap();
        assert!(!saved.id.is_empty());

        // Raw SQLite row must never contain the secret value
        let raw_json: String = db
            .with_read_connection(|conn| {
                conn.query_row(
                    "SELECT value FROM app_settings WHERE key = ?1",
                    [APP_SETTINGS_KEY],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert!(!raw_json.contains("canary-secret-value-42"));
        assert!(raw_json.contains(&secret_ref));

        // Read-only summary omits env & secret refs completely
        let enabled = list_enabled(&db);
        assert_eq!(enabled.len(), 1);
        assert_eq!(enabled[0].tool_id, format!("custom:{}", saved.id));
        let summary_json = serde_json::to_string(&enabled[0]).unwrap();
        assert!(!summary_json.contains("API_TOKEN"));
        assert!(!summary_json.contains(&secret_ref));

        // Resolve env at spawn time retrieves secret
        let resolved = resolve_environment(&saved, &creds).unwrap();
        assert!(resolved.contains(&("API_TOKEN".into(), "canary-secret-value-42".into())));
        assert!(resolved.contains(&("LOG_LEVEL".into(), "info".into())));

        // Delete removes both row and owned secret reference
        delete(&db, &saved.id, &creds).unwrap();
        assert!(list(&db).unwrap().is_empty());
        assert!(creds.lookup(&secret_ref).unwrap().is_none());
    }

    #[test]
    fn handshake_test_succeeds_against_synthetic_stdio_agent_and_fails_cleanly_on_missing_binary() {
        let creds = MemoryCredentials::default();
        let missing = AcpCustomAgent {
            id: "missing-1".into(),
            name: "Missing".into(),
            command: "/nonexistent/cliora-missing-acp-binary".into(),
            args: Vec::new(),
            cwd: None,
            env: Vec::new(),
            probe_capabilities: true,
            enabled: true,
            confirmed: true,
            source_url: None,
            package_spec: None,
            version: None,
            description: None,
            updated_at: 0,
        };
        let failed = test_handshake(&missing, &creds, None);
        assert!(!failed.ok);
        assert!(failed.error.is_some());

        // Synthetic stdio ACP peer via node -e (no external CLI or model needed)
        let synthetic = AcpCustomAgent {
            id: "node-mock".into(),
            name: "Node Mock".into(),
            command: "node".into(),
            args: vec![
                "-e".into(),
                "const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const m=JSON.parse(l);if(m.method==='initialize'){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentInfo:{name:'mock-stdio-acp',version:'0.2.0'},agentCapabilities:{loadSession:true}}})+'\\n');}});".into(),
            ],
            cwd: None,
            env: Vec::new(),
            probe_capabilities: true,
            enabled: true,
            confirmed: true,
            source_url: None,
            package_spec: None,
            version: None,
            description: None,
            updated_at: 0,
        };
        let res = test_handshake(&synthetic, &creds, None);
        assert!(res.ok, "handshake failed: {:?}", res.error);
        assert_eq!(res.agent_name.as_deref(), Some("mock-stdio-acp"));
        assert_eq!(res.agent_version.as_deref(), Some("0.2.0"));
        assert_eq!(res.protocol_version, Some(1));
        assert!(res.capabilities.as_ref().is_some_and(|c| c.load_session));
    }
}
