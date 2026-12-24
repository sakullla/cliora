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

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::sync::Mutex;

    use super::*;
    use crate::acp::InitialSettingSelector;
    use crate::adapters::Registry;
    use crate::credentials::CredentialStore;
    use crate::portable::{
        apply_import, collect_snapshot, export_bundle, preview_import, restore_preview,
        unlock_bundle, validate_snapshot, PortableEntity, PortablePayload, PortableSnapshot,
        SNAPSHOT_VERSION,
    };

    #[derive(Default)]
    struct MemoryCredentials(Mutex<BTreeMap<String, String>>);

    impl CredentialStore for MemoryCredentials {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.into(), secret.into());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.0
                .lock()
                .unwrap()
                .get(id)
                .cloned()
                .ok_or_else(|| "missing secret".into())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    fn open_temp_db(dir: &std::path::Path, name: &str) -> Database {
        Database::open(&dir.join(name)).unwrap()
    }

    fn sample_draft(name: &str) -> AcpLaunchPresetDraft {
        AcpLaunchPresetDraft {
            id: None,
            name: name.into(),
            protocol: ProtocolPreference::Auto,
            additional_directories: vec!["/srv/shared".into(), "/srv/docs".into()],
            system_prompt: Some(SystemPromptSpec {
                mode: SystemPromptMode::Append,
                text: "Be concise and cite files.".into(),
            }),
            mcp_servers: vec![
                McpServerSpec {
                    name: "filesystem".into(),
                    transport: McpTransportKind::Stdio,
                    command: "npx".into(),
                    args: vec!["-y".into(), "@modelcontextprotocol/server-filesystem".into()],
                    environment: BTreeMap::from([("SECRET_TOKEN".into(), "must-not-persist".into())]),
                    url: "https://ignored-for-stdio.example".into(),
                    headers: BTreeMap::from([("Authorization".into(), "Bearer secret".into())]),
                },
                McpServerSpec {
                    name: "docs".into(),
                    transport: McpTransportKind::Http,
                    command: "ignored-cmd".into(),
                    args: vec!["ignored".into()],
                    environment: BTreeMap::new(),
                    url: "https://mcp.example.test/v1".into(),
                    headers: BTreeMap::from([("X-Api-Key".into(), "top-secret".into())]),
                },
            ],
            endpoint_id: Some("endpoint-main".into()),
            initial_settings: vec![
                AcpInitialSetting { selector: InitialSettingSelector::Model, config_id: Some("model".into()), value: " opus ".into() },
                AcpInitialSetting { selector: InitialSettingSelector::ThoughtLevel, config_id: Some("effort".into()), value: "high".into() },
            ],
        }
    }

    #[test]
    fn v40_database_migrates_to_v41_with_acp_launch_presets_and_sync_triggers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cliora.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                crate::database::remove_later_fixture_tables(conn, 40)
                    .map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 40;")
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }
        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, crate::database::LATEST_VERSION);
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM acp_launch_presets", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(count, 0);
            Ok(())
        })
        .unwrap();

        let saved = save(&db, sample_draft("Migrated Preset")).unwrap();
        db.with_connection(|conn| {
            let outbox_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sync_outbox WHERE entity_key = ?1",
                    [format!("acp_preset:{}", saved.id)],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(outbox_count, 1, "INSERT trigger must enqueue acp_preset into sync_outbox");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn crud_roundtrip_strips_secrets_and_persists_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("presets.db");
        let created = {
            let db = Database::open(&path).unwrap();
            assert!(list(&db).unwrap().is_empty());

            let created = save(&db, sample_draft("  Backend Review  ")).unwrap();
            assert!(created.id.starts_with("acp-preset-"));
            assert_eq!(created.name, "Backend Review");
            assert_eq!(created.protocol, ProtocolPreference::Auto);
            assert_eq!(created.additional_directories, vec!["/srv/shared", "/srv/docs"]);
            assert_eq!(
                created.system_prompt,
                Some(SystemPromptSpec {
                    mode: SystemPromptMode::Append,
                    text: "Be concise and cite files.".into(),
                })
            );
            assert_eq!(created.endpoint_id.as_deref(), Some("endpoint-main"));
            assert_eq!(created.initial_settings.len(), 2);
            assert_eq!(created.initial_settings[0].value, "opus", "values are trimmed");
            assert!(created.updated_at > 0);
            assert_eq!(created.mcp_servers.len(), 2);
            assert_eq!(created.mcp_servers[0].url, "");
            assert_eq!(created.mcp_servers[1].command, "");
            assert!(created.mcp_servers[1].args.is_empty());

            // Verify raw SQLite row contains zero secrets.
            let raw_json: String = db
                .with_read_connection(|conn| {
                    conn.query_row(
                        "SELECT data_json FROM acp_launch_presets WHERE id = ?1",
                        [&created.id],
                        |row| row.get(0),
                    )
                    .map_err(|error| error.to_string())
                })
                .unwrap();
            assert!(!raw_json.contains("SECRET_TOKEN"));
            assert!(!raw_json.contains("must-not-persist"));
            assert!(!raw_json.contains("Authorization"));
            assert!(!raw_json.contains("top-secret"));
            assert!(!raw_json.contains("environment"));
            assert!(!raw_json.contains("headers"));

            // Verify camelCase IPC serialization.
            let ipc = serde_json::to_value(&created).unwrap();
            assert_eq!(ipc["protocol"], "auto");
            assert_eq!(ipc["endpointId"], "endpoint-main");
            assert_eq!(ipc["additionalDirectories"][0], "/srv/shared");
            assert_eq!(ipc["systemPrompt"]["mode"], "append");
            assert_eq!(ipc["initialSettings"][0]["selector"], "model");
            assert_eq!(ipc["initialSettings"][0]["configId"], "model");
            assert_eq!(ipc["initialSettings"][1]["selector"], "thought_level");
            assert_eq!(ipc["initialSettings"][1]["value"], "high");
            assert!(ipc["updatedAt"].as_u64().unwrap() > 0);
            assert!(ipc["mcpServers"][0].get("environment").is_none());
            assert!(ipc["mcpServers"][1].get("headers").is_none());
            created
        };

        // Reopen database, update, verify persistence, then delete.
        let db = Database::open(&path).unwrap();
        let loaded = list(&db).unwrap();
        assert_eq!(loaded, vec![created.clone()]);

        let updated = save(
            &db,
            AcpLaunchPresetDraft {
                id: Some(created.id.clone()),
                name: "Backend Review v2".into(),
                protocol: ProtocolPreference::V1Only,
                additional_directories: vec![" /srv/a ".into(), "".into(), "/srv/a".into(), "/srv/b".into()],
                system_prompt: Some(SystemPromptSpec {
                    mode: SystemPromptMode::Override,
                    text: "   ".into(),
                }),
                mcp_servers: vec![],
                endpoint_id: Some("   ".into()),
                initial_settings: Vec::new(),
            },
        )
        .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.name, "Backend Review v2");
        assert_eq!(updated.protocol, ProtocolPreference::V1Only);
        assert_eq!(updated.additional_directories, vec!["/srv/a", "/srv/b"]);
        assert_eq!(updated.system_prompt, None);
        assert_eq!(updated.endpoint_id, None);
        assert!(updated.initial_settings.is_empty(), "an update without settings clears them");
        assert!(updated.updated_at >= created.updated_at);

        let fetched = get(&db, &created.id).unwrap().unwrap();
        assert_eq!(fetched, updated);

        delete(&db, &created.id).unwrap();
        assert!(list(&db).unwrap().is_empty());
        assert!(delete(&db, &created.id).is_err());
    }

    #[test]
    fn validation_rejects_empty_and_invalid_names_urls_and_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_temp_db(dir.path(), "validate.db");

        // Empty / whitespace name
        assert!(save(&db, sample_draft("")).is_err());
        assert!(save(&db, sample_draft("   \t  ")).is_err());
        // Control characters in name
        assert!(save(&db, sample_draft("Bad\nName")).is_err());
        assert!(save(&db, sample_draft("Bad\0Name")).is_err());
        // Too-long name
        assert!(save(&db, sample_draft(&"a".repeat(MAX_NAME_CHARS + 1))).is_err());

        // Duplicate MCP server names
        let mut dup = sample_draft("Dup MCP");
        dup.mcp_servers[1].name = "filesystem".into();
        assert!(save(&db, dup).is_err());

        // Stdio without command
        let mut missing_cmd = sample_draft("Missing Cmd");
        missing_cmd.mcp_servers[0].command = "   ".into();
        assert!(save(&db, missing_cmd).is_err());

        // HTTP with bad scheme or embedded credentials
        let mut bad_scheme = sample_draft("Bad URL");
        bad_scheme.mcp_servers[1].url = "ftp://example.test/mcp".into();
        assert!(save(&db, bad_scheme).is_err());

        let mut cred_url = sample_draft("Cred URL");
        cred_url.mcp_servers[1].url = "https://user:pass@example.test/mcp".into();
        assert!(save(&db, cred_url).is_err());

        // Initial settings: one per selector, non-empty single-line values
        let mut twice = sample_draft("Twice");
        twice.initial_settings[1].selector = InitialSettingSelector::Model;
        assert!(save(&db, twice).is_err());
        let mut blank = sample_draft("Blank");
        blank.initial_settings[0].value = "  ".into();
        assert!(save(&db, blank).is_err());
        let mut control = sample_draft("Control");
        control.initial_settings[0].value = "a\nb".into();
        assert!(save(&db, control).is_err());

        // Empty delete id
        assert!(delete(&db, "   ").is_err());
    }

    #[test]
    fn a_preset_saved_before_initial_settings_reads_with_none_and_an_empty_list_is_not_written() {
        let dir = tempfile::tempdir().unwrap();
        let db = open_temp_db(dir.path(), "legacy.db");
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO acp_launch_presets (id, name, protocol, data_json, updated_at)
                 VALUES ('acp-preset-old', 'Old', 'v1', '{\"additionalDirectories\":[\"/srv\"]}', 1)",
                [],
            )
            .map_err(|error| error.to_string())
            .map(|_| ())
        })
        .unwrap();
        let old = get(&db, "acp-preset-old").unwrap().unwrap();
        assert!(old.initial_settings.is_empty());
        assert_eq!(serde_json::to_value(&old).unwrap()["initialSettings"], serde_json::json!([]));

        let mut plain = sample_draft("Plain");
        plain.initial_settings.clear();
        let saved = save(&db, plain).unwrap();
        let raw: String = db
            .with_read_connection(|conn| {
                conn.query_row("SELECT data_json FROM acp_launch_presets WHERE id = ?1", [&saved.id], |row| row.get(0))
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        assert!(!raw.contains("initialSettings"), "an empty list keeps the earlier body shape");
        let portable: PortableAcpLaunchPreset = saved.into();
        assert!(serde_json::to_value(&portable).unwrap().get("initialSettings").is_none());
    }

    #[test]
    fn portable_export_import_merge_and_conflict_handling_for_acp_presets() {
        let dir = tempfile::tempdir().unwrap();
        let source = open_temp_db(dir.path(), "source.db");
        let target = open_temp_db(dir.path(), "target.db");
        let store = MemoryCredentials::default();
        let registry = Registry::builtins();

        let preset_a = save(&source, sample_draft("Shared Preset")).unwrap();
        let preset_b = save(
            &source,
            AcpLaunchPresetDraft {
                id: Some("preset-fixed-b".into()),
                name: "V1 Minimal".into(),
                protocol: ProtocolPreference::V1Only,
                additional_directories: vec![],
                system_prompt: Some(SystemPromptSpec {
                    mode: SystemPromptMode::Override,
                    text: "Strict mode".into(),
                }),
                mcp_servers: vec![],
                endpoint_id: None,
                initial_settings: Vec::new(),
            },
        )
        .unwrap();

        // Export encrypted bundle and verify zero secrets inside unlocked snapshot.
        let bundle = dir.path().join("presets.cliora");
        export_bundle(&source, &store, &registry, "synthetic-passphrase", None, &bundle).unwrap();
        let snapshot = unlock_bundle(&bundle, "synthetic-passphrase").unwrap();
        assert_eq!(snapshot.schema_version, SNAPSHOT_VERSION);
        let raw_snapshot = serde_json::to_string(&snapshot).unwrap();
        assert!(!raw_snapshot.contains("must-not-persist"));
        assert!(!raw_snapshot.contains("top-secret"));
        assert!(snapshot.entities.iter().any(|e| e.key() == format!("acp_preset:{}", preset_a.id)));
        assert!(snapshot.entities.iter().any(|e| e.key() == format!("acp_preset:{}", preset_b.id)));

        // Pre-populate target with a conflicting version of preset_b and an unrelated local preset.
        let target_only = save(
            &target,
            AcpLaunchPresetDraft {
                id: Some("preset-local-only".into()),
                name: "Local Only".into(),
                protocol: ProtocolPreference::V1Only,
                additional_directories: vec![],
                system_prompt: None,
                mcp_servers: vec![],
                endpoint_id: None,
                initial_settings: Vec::new(),
            },
        )
        .unwrap();
        save(
            &target,
            AcpLaunchPresetDraft {
                id: Some(preset_b.id.clone()),
                name: "V1 Minimal (Local Edit)".into(),
                protocol: ProtocolPreference::V1Only,
                additional_directories: vec![],
                system_prompt: None,
                mcp_servers: vec![],
                endpoint_id: None,
                initial_settings: Vec::new(),
            },
        )
        .unwrap();

        // Preview merge: preset_a is "new", preset_b is "conflict".
        let draft = preview_import(&target, &store, &registry, snapshot.clone()).unwrap();
        let item_a = draft
            .items
            .iter()
            .find(|item| item.key == format!("acp_preset:{}", preset_a.id))
            .unwrap();
        let item_b = draft
            .items
            .iter()
            .find(|item| item.key == format!("acp_preset:{}", preset_b.id))
            .unwrap();
        assert_eq!(item_a.status, "new");
        assert_eq!(item_a.kind, "acp_preset");
        assert_eq!(item_b.status, "conflict");

        // `restore_preview` merges new items without overwriting conflicting local rows.
        let imported = restore_preview(&target, &store, &registry, &draft).unwrap();
        assert_eq!(imported, 1);
        assert_eq!(get(&target, &preset_a.id).unwrap(), Some(preset_a.clone()));
        assert_eq!(get(&target, &preset_b.id).unwrap().unwrap().name, "V1 Minimal (Local Edit)");
        assert_eq!(get(&target, &target_only.id).unwrap(), Some(target_only));

        // Explicit `apply_import` on preset_b overwrites with incoming version.
        let draft2 = preview_import(&target, &store, &registry, snapshot.clone()).unwrap();
        assert_eq!(
            draft2
                .items
                .iter()
                .find(|i| i.key == format!("acp_preset:{}", preset_a.id))
                .unwrap()
                .status,
            "same"
        );
        apply_import(
            &target,
            &store,
            &registry,
            &draft2,
            &BTreeSet::from([format!("acp_preset:{}", preset_b.id)]),
        )
        .unwrap();
        assert_eq!(get(&target, &preset_b.id).unwrap(), Some(preset_b.clone()));

        // Re-previewing the same snapshot is completely idempotent ("same").
        let draft3 = preview_import(&target, &store, &registry, snapshot).unwrap();
        assert!(draft3.items.iter().all(|item| item.status == "same"));
        assert_eq!(restore_preview(&target, &store, &registry, &draft3).unwrap(), 0);

        // Older schema_version (< 6) must reject AcpPreset entities.
        let collected = collect_snapshot(&source, &store, &registry).unwrap();
        let preset_entity: PortableEntity = collected
            .entities
            .into_iter()
            .find(|e| matches!(e.payload, PortablePayload::AcpPreset(_)))
            .unwrap();
        assert!(validate_snapshot(&PortableSnapshot {
            schema_version: 5,
            entities: vec![preset_entity],
        })
        .is_err());
    }
}
