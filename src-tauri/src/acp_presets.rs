//! Persistent ACP launch presets: protocol preference, additional directories,
//! system prompt, non-sensitive MCP server descriptors and optional endpoint id.
//!
//! Security boundary: runtime MCP secrets (`environment`, `headers`) and URL
//! credentials are never stored in SQLite, never returned over IPC and never
//! exported into portable bundles or WebDAV sync.

use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use url::Url;
use uuid::Uuid;

use crate::acp::{
    sanitize_initial_settings, AcpInitialSetting, McpServerSpec, McpTransportKind, ProtocolPreference, SystemPromptMode,
    SystemPromptSpec,
};
use crate::database::Database;
use crate::portable::PortableAcpLaunchPreset;

const MAX_ID_CHARS: usize = 128;
const MAX_NAME_CHARS: usize = 200;
const MAX_ADDITIONAL_DIRECTORIES: usize = 16;
const MAX_PATH_CHARS: usize = 4_096;
const MAX_SYSTEM_PROMPT_CHARS: usize = 20_000;
const MAX_MCP_SERVERS: usize = 32;
const MAX_MCP_ARGS: usize = 128;
const MAX_URL_CHARS: usize = 4_096;

/// Non-sensitive MCP server descriptor stored inside an ACP launch preset.
/// `environment` and `headers` are structurally absent so credentials can never
/// be persisted or synced.
#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcpPresetMcpServer {
    pub name: String,
    #[serde(default)]
    pub transport: McpTransportKind,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
}

/// Strict system-prompt shape used in portable bundles (`deny_unknown_fields`).
#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StrictSystemPromptSpec {
    pub text: String,
    #[serde(default)]
    pub mode: SystemPromptMode,
}

impl From<SystemPromptSpec> for StrictSystemPromptSpec {
    fn from(spec: SystemPromptSpec) -> Self {
        Self { text: spec.text, mode: spec.mode }
    }
}

impl From<StrictSystemPromptSpec> for SystemPromptSpec {
    fn from(spec: StrictSystemPromptSpec) -> Self {
        Self { text: spec.text, mode: spec.mode }
    }
}

/// Stored ACP launch preset shared across SQLite, Tauri IPC and TypeScript.
#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpLaunchPreset {
    pub id: String,
    pub name: String,
    pub protocol: ProtocolPreference,
    pub additional_directories: Vec<String>,
    pub system_prompt: Option<SystemPromptSpec>,
    pub mcp_servers: Vec<AcpPresetMcpServer>,
    pub endpoint_id: Option<String>,
    /// Mode, model and thought level chosen before launch. Absent in a preset
    /// saved before the field existed, which reads as empty.
    #[serde(default)]
    pub initial_settings: Vec<AcpInitialSetting>,
    pub updated_at: u64,
}

/// Input payload for creating or updating an ACP launch preset.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpLaunchPresetDraft {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub protocol: ProtocolPreference,
    #[serde(default)]
    pub additional_directories: Vec<String>,
    #[serde(default)]
    pub system_prompt: Option<SystemPromptSpec>,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerSpec>,
    #[serde(default)]
    pub endpoint_id: Option<String>,
    #[serde(default)]
    pub initial_settings: Vec<AcpInitialSetting>,
}

/// JSON body persisted in `acp_launch_presets.data_json`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PresetBody {
    #[serde(default)]
    additional_directories: Vec<String>,
    #[serde(default)]
    system_prompt: Option<SystemPromptSpec>,
    #[serde(default)]
    mcp_servers: Vec<AcpPresetMcpServer>,
    #[serde(default)]
    endpoint_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    initial_settings: Vec<AcpInitialSetting>,
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn protocol_text(protocol: ProtocolPreference) -> &'static str {
    match protocol {
        ProtocolPreference::V1Only => "v1",
        ProtocolPreference::Auto => "auto",
    }
}

fn parse_protocol(text: &str) -> Result<ProtocolPreference, String> {
    match text {
        "v1" => Ok(ProtocolPreference::V1Only),
        "auto" => Ok(ProtocolPreference::Auto),
        _ => Err("预设协议版本无效".into()),
    }
}

fn validate_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("预设 ID 不能为空".into());
    }
    if trimmed.chars().count() > MAX_ID_CHARS || trimmed.chars().any(char::is_control) {
        return Err("预设 ID 格式无效".into());
    }
    Ok(trimmed.to_owned())
}

fn validate_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("预设名称不能为空".into());
    }
    if trimmed.chars().count() > MAX_NAME_CHARS {
        return Err(format!("预设名称过长（最多 {MAX_NAME_CHARS} 字符）"));
    }
    if trimmed.chars().any(char::is_control) {
        return Err("预设名称不能包含控制字符".into());
    }
    Ok(trimmed.to_owned())
}

fn sanitize_directories(directories: &[String]) -> Result<Vec<String>, String> {
    let mut clean = Vec::new();
    let mut seen = HashSet::new();
    for directory in directories {
        let trimmed = directory.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_PATH_CHARS || trimmed.chars().any(char::is_control) {
            return Err("附加目录路径包含无效字符或过长".into());
        }
        if seen.insert(trimmed.to_owned()) {
            clean.push(trimmed.to_owned());
        }
    }
    if clean.len() > MAX_ADDITIONAL_DIRECTORIES {
        return Err(format!("附加目录最多 {MAX_ADDITIONAL_DIRECTORIES} 个"));
    }
    Ok(clean)
}

fn sanitize_system_prompt(prompt: Option<SystemPromptSpec>) -> Result<Option<SystemPromptSpec>, String> {
    let Some(spec) = prompt else {
        return Ok(None);
    };
    if spec.text.contains('\0') {
        return Err("系统提示词不能包含空字节".into());
    }
    if spec.text.chars().count() > MAX_SYSTEM_PROMPT_CHARS {
        return Err(format!("系统提示词过长（最多 {MAX_SYSTEM_PROMPT_CHARS} 字符）"));
    }
    let trimmed = spec.text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    Ok(Some(SystemPromptSpec {
        text: trimmed.to_owned(),
        mode: spec.mode,
    }))
}

fn validate_http_url(raw: &str, transport: McpTransportKind) -> Result<String, String> {
    let trimmed = raw.trim();
    let kind = if transport == McpTransportKind::Http { "HTTP" } else { "SSE" };
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_URL_CHARS
        || trimmed.chars().any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(format!("{kind} MCP 服务地址无效"));
    }
    let parsed = Url::parse(trimmed).map_err(|_| format!("{kind} MCP 服务需要有效的 http 或 https 地址"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(format!("{kind} MCP 服务需要 http 或 https 地址"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("MCP 服务地址不能包含内嵌凭据".into());
    }
    Ok(trimmed.to_owned())
}

fn sanitize_mcp_server(
    name: &str,
    transport: McpTransportKind,
    command: &str,
    args: &[String],
    url: &str,
    seen_names: &mut HashSet<String>,
) -> Result<AcpPresetMcpServer, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("MCP 服务名称不能为空".into());
    }
    if name.chars().count() > MAX_NAME_CHARS || name.chars().any(char::is_control) {
        return Err("MCP 服务名称无效或过长".into());
    }
    if !seen_names.insert(name.to_owned()) {
        return Err(format!("MCP 服务名称重复：{name}"));
    }
    match transport {
        McpTransportKind::Stdio => {
            let command = command.trim();
            if command.is_empty() {
                return Err(format!("stdio MCP 服务「{name}」需要可执行命令"));
            }
            if command.chars().count() > MAX_PATH_CHARS || command.chars().any(char::is_control) {
                return Err(format!("stdio MCP 服务「{name}」命令格式无效"));
            }
            if args.len() > MAX_MCP_ARGS {
                return Err(format!("MCP 服务「{name}」参数过多（最多 {MAX_MCP_ARGS} 个）"));
            }
            let mut clean_args = Vec::with_capacity(args.len());
            for arg in args {
                if arg.chars().count() > MAX_PATH_CHARS || arg.chars().any(char::is_control) {
                    return Err(format!("MCP 服务「{name}」参数包含无效字符或过长"));
                }
                clean_args.push(arg.clone());
            }
            Ok(AcpPresetMcpServer {
                name: name.to_owned(),
                transport,
                command: command.to_owned(),
                args: clean_args,
                url: String::new(),
            })
        }
        McpTransportKind::Http | McpTransportKind::Sse => {
            let clean_url = validate_http_url(url, transport)?;
            Ok(AcpPresetMcpServer {
                name: name.to_owned(),
                transport,
                command: String::new(),
                args: Vec::new(),
                url: clean_url,
            })
        }
    }
}

fn sanitize_mcp_specs(servers: &[McpServerSpec]) -> Result<Vec<AcpPresetMcpServer>, String> {
    if servers.len() > MAX_MCP_SERVERS {
        return Err(format!("MCP 服务最多 {MAX_MCP_SERVERS} 个"));
    }
    let mut seen = HashSet::new();
    servers
        .iter()
        .map(|server| {
            // `server.environment` and `server.headers` are deliberately ignored
            // so runtime secrets are never written to SQLite or sync bundles.
            sanitize_mcp_server(
                &server.name,
                server.transport,
                &server.command,
                &server.args,
                &server.url,
                &mut seen,
            )
        })
        .collect()
}

fn sanitize_preset_mcp_servers(servers: &[AcpPresetMcpServer]) -> Result<Vec<AcpPresetMcpServer>, String> {
    if servers.len() > MAX_MCP_SERVERS {
        return Err(format!("MCP 服务最多 {MAX_MCP_SERVERS} 个"));
    }
    let mut seen = HashSet::new();
    servers
        .iter()
        .map(|server| {
            sanitize_mcp_server(
                &server.name,
                server.transport,
                &server.command,
                &server.args,
                &server.url,
                &mut seen,
            )
        })
        .collect()
}

fn sanitize_endpoint_id(endpoint_id: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = endpoint_id else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_ID_CHARS || trimmed.chars().any(char::is_control) {
        return Err("Endpoint ID 格式无效".into());
    }
    Ok(Some(trimmed.to_owned()))
}

fn row_to_preset(
    id: String,
    name: String,
    protocol: String,
    data_json: String,
    updated_at: i64,
) -> Result<AcpLaunchPreset, String> {
    let protocol = parse_protocol(&protocol)?;
    let body: PresetBody =
        serde_json::from_str(&data_json).map_err(|_| "ACP 预设数据格式无法识别".to_string())?;
    Ok(AcpLaunchPreset {
        id,
        name,
        protocol,
        additional_directories: body.additional_directories,
        system_prompt: body.system_prompt,
        mcp_servers: body.mcp_servers,
        endpoint_id: body.endpoint_id,
        initial_settings: body.initial_settings,
        updated_at: updated_at.max(0) as u64,
    })
}

pub fn list_on(conn: &Connection) -> Result<Vec<AcpLaunchPreset>, String> {
    let mut statement = conn
        .prepare(
            "SELECT id, name, protocol, data_json, updated_at
             FROM acp_launch_presets
             ORDER BY updated_at DESC, name ASC, id ASC",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    rows.into_iter()
        .map(|(id, name, protocol, data_json, updated_at)| {
            row_to_preset(id, name, protocol, data_json, updated_at)
        })
        .collect()
}

pub fn list(db: &Database) -> Result<Vec<AcpLaunchPreset>, String> {
    db.with_read_connection(list_on)
}

pub fn get(db: &Database, id: &str) -> Result<Option<AcpLaunchPreset>, String> {
    let id = validate_id(id)?;
    db.with_read_connection(|conn| get_on(conn, &id))
}

fn get_on(conn: &Connection, id: &str) -> Result<Option<AcpLaunchPreset>, String> {
    let row: Option<(String, String, String, String, i64)> = conn
        .query_row(
            "SELECT id, name, protocol, data_json, updated_at
             FROM acp_launch_presets
             WHERE id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    row.map(|(id, name, protocol, data_json, updated_at)| {
        row_to_preset(id, name, protocol, data_json, updated_at)
    })
    .transpose()
}

fn record_sync_scope(conn: &Connection, id: &str) -> Result<(), String> {
    if let Some(preset) = get_on(conn, id)? {
        crate::portable::sync::remember_preset_scope(conn, preset)?;
    }
    Ok(())
}

pub fn save(db: &Database, draft: AcpLaunchPresetDraft) -> Result<AcpLaunchPreset, String> {
    let id = match draft.id.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => validate_id(raw)?,
        _ => format!("acp-preset-{}", Uuid::new_v4()),
    };
    let name = validate_name(&draft.name)?;
    let additional_directories = sanitize_directories(&draft.additional_directories)?;
    let system_prompt = sanitize_system_prompt(draft.system_prompt)?;
    let mcp_servers = sanitize_mcp_specs(&draft.mcp_servers)?;
    let endpoint_id = sanitize_endpoint_id(draft.endpoint_id.as_deref())?;
    let initial_settings = sanitize_initial_settings(&draft.initial_settings)?;
    let updated_at = now_millis();

    let body = PresetBody {
        additional_directories: additional_directories.clone(),
        system_prompt: system_prompt.clone(),
        mcp_servers: mcp_servers.clone(),
        endpoint_id: endpoint_id.clone(),
        initial_settings: initial_settings.clone(),
    };
    let data_json = serde_json::to_string(&body).map_err(|_| "无法整理预设配置".to_string())?;
    let protocol = draft.protocol;

    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO acp_launch_presets (id, name, protocol, data_json, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               protocol = excluded.protocol,
               data_json = excluded.data_json,
               updated_at = excluded.updated_at",
            params![
                id,
                name,
                protocol_text(protocol),
                data_json,
                updated_at.min(i64::MAX as u64) as i64,
            ],
        )
        .map_err(|error| error.to_string())?;
        record_sync_scope(&tx, &id)?;
        tx.commit().map_err(|e| e.to_string())
    })?;

    Ok(AcpLaunchPreset {
        id,
        name,
        protocol,
        additional_directories,
        system_prompt,
        mcp_servers,
        endpoint_id,
        initial_settings,
        updated_at,
    })
}

pub fn delete(db: &Database, id: &str) -> Result<(), String> {
    let id = validate_id(id)?;
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        record_sync_scope(&tx, &id)?;
        let affected = tx
            .execute("DELETE FROM acp_launch_presets WHERE id = ?1", [&id])
            .map_err(|error| error.to_string())?;
        if affected == 0 {
            return Err("预设不存在，可能已被删除".into());
        }
        tx.commit().map_err(|e| e.to_string())
    })
}

/// Validate a portable preset payload before preview or import.
pub(crate) fn validate_portable_preset(value: &PortableAcpLaunchPreset) -> Result<(), String> {
    validate_id(&value.id)?;
    validate_name(&value.name)?;
    sanitize_directories(&value.additional_directories)?;
    sanitize_system_prompt(value.system_prompt.clone().map(Into::into))?;
    sanitize_preset_mcp_servers(&value.mcp_servers)?;
    sanitize_endpoint_id(value.endpoint_id.as_deref())?;
    sanitize_initial_settings(&value.initial_settings)?;
    Ok(())
}

/// Restore a validated & localized portable preset inside an active transaction,
/// preserving its `updated_at` timestamp so re-imports remain idempotent.
pub(crate) fn restore_on(conn: &Connection, value: &PortableAcpLaunchPreset) -> Result<(), String> {
    let id = validate_id(&value.id)?;
    let name = validate_name(&value.name)?;
    let additional_directories = sanitize_directories(&value.additional_directories)?;
    let system_prompt = sanitize_system_prompt(value.system_prompt.clone().map(Into::into))?;
    let mcp_servers = sanitize_preset_mcp_servers(&value.mcp_servers)?;
    let endpoint_id = sanitize_endpoint_id(value.endpoint_id.as_deref())?;
    let initial_settings = sanitize_initial_settings(&value.initial_settings)?;
    let body = PresetBody {
        additional_directories,
        system_prompt,
        mcp_servers,
        endpoint_id,
        initial_settings,
    };
    let data_json = serde_json::to_string(&body).map_err(|_| "无法整理迁移预设配置".to_string())?;
    conn.execute(
        "INSERT INTO acp_launch_presets (id, name, protocol, data_json, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           protocol = excluded.protocol,
           data_json = excluded.data_json,
           updated_at = excluded.updated_at",
        params![
            id,
            name,
            protocol_text(value.protocol),
            data_json,
            value.updated_at.min(i64::MAX as u64) as i64,
        ],
    )
    .map_err(|error| error.to_string())?;
    record_sync_scope(conn, &id)
}

