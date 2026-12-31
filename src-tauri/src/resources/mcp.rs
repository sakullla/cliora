use std::collections::BTreeSet;
use std::path::Path;

use indexmap::IndexMap;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::native::adapter::{self, Scope};
use crate::adapters::{McpLocation, Registry};
use crate::native::{format, transaction};
use crate::projects;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum McpTransport {
    Stdio,
    /// Streamable HTTP, the current remote transport.
    Http,
    /// Legacy standalone HTTP+SSE; only identified and preserved where a target maps it.
    Sse,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDefinition {
    pub id: String,
    pub name: String,
    pub transport: McpTransport,
    pub command: String,
    pub args: Vec<String>,
    /// stdio working directory; empty means unspecified (native default).
    #[serde(default)]
    pub cwd: String,
    pub url: String,
    pub env: IndexMap<String, String>,
    pub headers: IndexMap<String, String>,
    #[serde(default = "default_in_library")]
    pub in_library: bool,
    pub version: u64,
    /// Last-write time (Unix seconds) lives in the table column only, never in
    /// data_json, so portable digests stay content-based; legacy rows carry none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDraft {
    pub id: Option<String>,
    pub name: String,
    pub transport: McpTransport,
    pub command: String,
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: String,
    pub url: String,
    pub env: IndexMap<String, String>,
    pub headers: IndexMap<String, String>,
    #[serde(default = "default_in_library")]
    pub in_library: bool,
    pub expected_version: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDraftPreview {
    pub draft: McpDraft,
    pub definition: McpDefinition,
    pub targets: Vec<McpTargetResult>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCommitResult {
    pub definition: McpDefinition,
    pub targets: Vec<McpTargetResult>,
}

fn default_in_library() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTargetRequest {
    #[serde(default)]
    pub context_id: Option<String>,
    pub tool_id: String,
    pub scope: Scope,
    pub project_path: Option<String>,
    pub enabled: bool,
    #[serde(default)]
    pub baseline_hash: Option<String>,
    #[serde(default)]
    pub allow_replace: bool,
    #[serde(default)]
    pub preview_token: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum McpTargetOperation {
    #[default]
    Write,
    Remove,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDraftTargetRequest {
    #[serde(flatten)]
    pub target: McpTargetRequest,
    #[serde(default)]
    pub operation: McpTargetOperation,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTargetResult {
    pub operation: McpTargetOperation,
    pub context_id: Option<String>,
    pub tool_id: String,
    pub scope: Scope,
    pub project_path: Option<String>,
    pub path: Option<String>,
    pub status: &'static str,
    pub detail: String,
    pub baseline_hash: Option<String>,
    pub preview_token: Option<String>,
    pub existing: Option<Value>,
    pub proposed: Option<Value>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMcpEntry {
    pub name: String,
    pub transport: McpTransport,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub url: String,
    pub env: IndexMap<String, String>,
    pub headers: IndexMap<String, String>,
    pub enabled: bool,
    pub protected_values: bool,
    /// Display label of a read-only foreign source; absent for CLI-owned entries.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// True for a server discovered from another tool or plugin package.
    #[serde(default)]
    pub read_only: bool,
    /// Native file or package that owns a read-only entry.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Per-entry parse/schema problem; other entries stay visible.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
    /// Read-only source with a CLI-owned enable/disable override.
    #[serde(default)]
    pub switchable: bool,
}

/// One unreadable or malformed foreign MCP source.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMcpIssue {
    pub kind: &'static str,
    pub source: String,
    pub path: String,
    pub message: String,
}

/// Native entries plus per-source read errors. Valid entries remain visible
/// when one foreign file cannot be read or parsed.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMcpStore {
    pub entries: Vec<NativeMcpEntry>,
    pub issues: Vec<NativeMcpIssue>,
}

impl std::ops::Deref for NativeMcpStore {
    type Target = [NativeMcpEntry];
    fn deref(&self) -> &Self::Target {
        &self.entries
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 80
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Why this adapter cannot faithfully write the definition, if it cannot.
/// A non-empty cwd or legacy SSE is never dropped or rewritten silently.
fn capability_gap(adapter: &dyn crate::adapters::CliAdapter, definition: &McpDefinition) -> Option<String> {
    if !definition.cwd.is_empty() && !adapter.mcp_supports_cwd() {
        return Some("此 CLI 没有已确认的 MCP 工作目录（cwd）映射，未写入".into());
    }
    if definition.transport == McpTransport::Sse && !adapter.mcp_supports_sse() {
        return Some("此 CLI 没有已确认的旧版 HTTP+SSE 映射，未改写为 Streamable HTTP，未写入".into());
    }
    None
}

fn timestamp() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

pub(crate) fn is_reference(value: &str) -> bool {
    let value = value.strip_prefix("Bearer ").unwrap_or(value);
    let reference = value
        .strip_prefix("${")
        .or_else(|| value.strip_prefix("{env:"));
    reference.is_some_and(|tail| {
        tail.ends_with('}')
            && tail[..tail.len() - 1]
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            && tail.len() > 1
    })
}

pub(crate) fn sensitive_key(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    ["key", "token", "secret", "authorization", "password"]
        .iter()
        .any(|word| name.contains(word))
}

fn validate(draft: &McpDraft) -> Result<(), String> {
    if !valid_name(&draft.name) {
        return Err("MCP 名称只可用 1–80 个字母、数字、连字符或下划线".into());
    }
    match draft.transport {
        McpTransport::Stdio if draft.command.trim().is_empty() => {
            return Err("stdio MCP 需要命令".into())
        }
        McpTransport::Http | McpTransport::Sse => {
            let url = url::Url::parse(&draft.url).map_err(|_| "MCP 地址无效")?;
            if !["http", "https"].contains(&url.scheme()) {
                return Err("MCP 地址只支持 HTTP 或 HTTPS".into());
            }
        }
        _ => {}
    }
    if draft.transport != McpTransport::Stdio && !draft.cwd.trim().is_empty() {
        return Err("工作目录只适用于 stdio MCP".into());
    }
    if draft.cwd.chars().any(char::is_control) {
        return Err("MCP 工作目录包含无效字符".into());
    }
    for (name, value) in draft.env.iter().chain(draft.headers.iter()) {
        if name.trim().is_empty()
            || name.chars().any(char::is_control)
            || value.chars().any(char::is_control)
        {
            return Err("MCP 环境变量或请求头包含无效字符".into());
        }
    }
    Ok(())
}

pub fn list_definitions(db: &Database) -> Result<Vec<McpDefinition>, String> {
    db.with_connection(|conn| {
        let mut statement = conn
            // Name order keeps rows in place when an edit or CLI placement bumps updated_at.
            .prepare("SELECT data_json, updated_at FROM mcp_definitions ORDER BY name COLLATE NOCASE, name")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?))
            })
            .map_err(|error| error.to_string())?
            .map(|row| {
                let (text, updated_at) = row.map_err(|error| error.to_string())?;
                let mut definition: McpDefinition = serde_json::from_str(&text)
                    .map_err(|_| "MCP 资料格式无法识别".to_string())?;
                definition.updated_at = updated_at.map(|value| value.max(0) as u64);
                Ok(definition)
            })
            .collect();
        rows
    })
}

pub fn get_definition(db: &Database, id: &str) -> Result<McpDefinition, String> {
    db.with_connection(|conn| {
        let row: Option<(String, Option<i64>)> = conn
            .query_row(
                "SELECT data_json, updated_at FROM mcp_definitions WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let (text, updated_at) = row.ok_or("MCP 定义不存在")?;
        let mut definition: McpDefinition = serde_json::from_str(&text)
            .map_err(|_| "MCP 资料格式无法识别")?;
        definition.updated_at = updated_at.map(|value| value.max(0) as u64);
        Ok(definition)
    })
}

/// Exports a definition as standard MCP JSON (`{"mcpServers": {...}}`) with
/// literal sensitive values replaced by `${KEY}` references. Reference-shaped
/// and non-sensitive values pass through unchanged; key order follows the
/// definition (IndexMap).
pub fn export_definition(db: &Database, id: &str) -> Result<String, String> {
    let definition = get_definition(db, id)?;
    let mut server = serde_json::Map::new();
    match definition.transport {
        McpTransport::Stdio => {
            server.insert("command".into(), Value::String(definition.command.clone()));
            server.insert("args".into(), serde_json::json!(definition.args));
            if !definition.cwd.is_empty() {
                server.insert("cwd".into(), Value::String(definition.cwd.clone()));
            }
            if !definition.env.is_empty() {
                server.insert("env".into(), Value::Object(masked_export_map(&definition.env)));
            }
        }
        McpTransport::Http | McpTransport::Sse => {
            let kind = if definition.transport == McpTransport::Sse { "sse" } else { "http" };
            server.insert("type".into(), Value::String(kind.into()));
            server.insert("url".into(), Value::String(definition.url.clone()));
            if !definition.headers.is_empty() {
                server.insert(
                    "headers".into(),
                    Value::Object(masked_export_map(&definition.headers)),
                );
            }
        }
    }
    let mut servers = serde_json::Map::new();
    servers.insert(definition.name.clone(), Value::Object(server));
    let mut root = serde_json::Map::new();
    root.insert("mcpServers".into(), Value::Object(servers));
    serde_json::to_string_pretty(&Value::Object(root)).map_err(|error| error.to_string())
}

fn masked_export_map(values: &IndexMap<String, String>) -> serde_json::Map<String, Value> {
    values
        .iter()
        .map(|(key, value)| {
            let exported = if sensitive_key(key) && !is_reference(value) {
                format!("${{{key}}}")
            } else {
                value.clone()
            };
            (key.clone(), Value::String(exported))
        })
        .collect()
}

fn candidate_definition(draft: &McpDraft) -> Result<McpDefinition, String> {
    validate(draft)?;
    let id = draft.id.clone().unwrap_or_else(|| Uuid::new_v4().to_string());
    let version = draft.expected_version.map_or(1, |old| old + 1);
    let (command, args) = match draft.transport {
        McpTransport::Stdio => stdio_command(&draft.command, &draft.args),
        McpTransport::Http | McpTransport::Sse => (draft.command.trim().into(), draft.args.clone()),
    };
    Ok(McpDefinition {
        id,
        name: draft.name.trim().into(),
        transport: draft.transport,
        command,
        args,
        cwd: draft.cwd.trim().into(),
        url: draft.url.trim().into(),
        env: draft.env.clone(),
        headers: draft.headers.clone(),
        in_library: draft.in_library,
        version,
        updated_at: None,
    })
}

pub fn save_definition(db: &Database, draft: McpDraft) -> Result<McpDefinition, String> {
    let mut definition = candidate_definition(&draft)?;
    if draft.expected_version.is_some() {
        let id = draft.id.as_deref().ok_or("MCP 候选预览已失效，请重新预览")?;
        let previous = get_definition(db, id)?;
        if previous.name != draft.name.trim() {
            let installed: bool = db.with_connection(|conn| {
                conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM mcp_targets WHERE definition_id = ?1)",
                    [id],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })?;
            if installed {
                return Err("已分发的 MCP 暂不能更名；请新建定义，避免留下旧原生条目".into());
            }
        }
    }
    let id = definition.id.clone();
    let version = definition.version;
    let data = serde_json::to_string(&definition).map_err(|error| error.to_string())?;
    let now = timestamp();
    db.with_connection(|conn| {
        let changed = match draft.expected_version {
            Some(old) => conn.execute("UPDATE mcp_definitions SET name = ?2, transport = ?3, data_json = ?4, version = ?5, updated_at = ?6 WHERE id = ?1 AND version = ?7",
                params![id, definition.name, format!("{:?}", definition.transport), data, version as i64, now as i64, old as i64]),
            None => conn.execute("INSERT INTO mcp_definitions (id, name, transport, data_json, version, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, definition.name, format!("{:?}", definition.transport), data, version as i64, now as i64]),
        }.map_err(|error| format!("无法保存 MCP 定义；名称可能已被使用：{error}"))?;
        if changed != 1 { return Err("MCP 定义已被修改，请重新读取".into()); }
        Ok(())
    })?;
    definition.updated_at = Some(now);
    Ok(definition)
}

pub fn delete_definition(db: &Database, id: &str, expected_version: u64) -> Result<(), String> {
    db.with_connection(|conn| {
        let changed = conn.execute(
            "DELETE FROM mcp_definitions WHERE id = ?1 AND version = ?2",
            params![id, expected_version as i64],
        ).map_err(|error| error.to_string())?;
        if changed != 1 { return Err("MCP 定义已被修改或不存在，请重新读取".into()); }
        Ok(())
    })
}

pub fn remove_native(
    db: &Database,
    credentials: &dyn CredentialStore,
    registry: &Registry,
    home: &Path,
    target: &McpTargetRequest,
    name: &str,
) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() { return Err("请选择要删除的 MCP".into()); }
    let (location, scope_key, _) = target_location(db, registry, target, home, true)?;
    let (baseline, parsed) = parse_native(&location)?;
    let adapter = registry.get(&target.tool_id).ok_or("此 CLI 尚无注册适配器")?;
    let name_owned = name.to_owned();
    let tool = target.tool_id.clone();
    let commit = move |tx: &rusqlite::Transaction<'_>| {
        tx.execute("DELETE FROM mcp_targets WHERE tool = ?1 AND scope_key = ?2 AND definition_id IN (SELECT id FROM mcp_definitions WHERE name = ?3)",
            params![tool, scope_key, name_owned]).map(|_| ()).map_err(|error| error.to_string())
    };
    if adapter.mcp_entries(&parsed, &location)?.contains_key(name) {
        let change = adapter.mcp_change(&parsed, &location, name, None)?;
        transaction::apply(db, credentials, &[transaction::FilePatch {
            path: location.path.clone(), kind: location.kind, baseline,
            changes: vec![change],
            sensitive: false, force_restrict: false,
        }], commit)?;
    } else {
        // An external deletion already achieved the requested native state.
        // Recheck the baseline under the write lock before dropping stale ownership.
        transaction::commit_matching(db, &[(location.path, baseline)], commit)?;
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPlacement {
    pub context_id: Option<String>,
    pub definition_id: String,
    pub tool_id: String,
    pub scope: Scope,
    pub project_path: Option<String>,
    pub enabled: bool,
}

pub fn list_placements(db: &Database) -> Result<Vec<McpPlacement>, String> {
    db.with_connection(|conn| {
        let mut statement = conn.prepare("SELECT definition_id, tool, scope_key, enabled FROM mcp_targets ORDER BY tool, scope_key").map_err(|error| error.to_string())?;
        let rows = statement.query_map([], |row| {
            let scope_key: String = row.get(2)?;
            let (scope, project_path) = if let Some(path) = scope_key.strip_prefix("project:") {
                (Scope::Project, Some(path.to_string()))
            } else {
                (Scope::Global, None)
            };
            Ok(McpPlacement { context_id:crate::accounts::selection::split_key(&scope_key).0.map(str::to_owned), definition_id: row.get(0)?, tool_id: row.get(1)?, scope, project_path, enabled: row.get::<_, i64>(3)? != 0 })
        }).map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())
    })
}

pub fn managed_enabled(db: &Database, definition_id: &str, target: &McpTargetRequest) -> Result<Option<bool>,String> {
    let key=match target.scope { Scope::Global=>"global".into(), Scope::Project=>format!("project:{}",projects::checked_directory(target.project_path.as_deref().ok_or("请选择项目目录")?)?.display()) };
    let binding = crate::native::apply::get_registered_binding(db,&target.tool_id,&key)?;
    let key=if target.scope==Scope::Global { binding.and_then(|binding|binding.context_id).map(|id|format!("context:{id}:{key}")).unwrap_or(key) } else {key};
    db.with_connection(|conn|conn.query_row("SELECT enabled FROM mcp_targets WHERE definition_id=?1 AND tool=?2 AND scope_key=?3",params![definition_id,target.tool_id,key],|row|row.get(0)).optional().map_err(|e|e.to_string()))
}

fn target_location(
    db: &Database,
    registry: &Registry,
    target: &McpTargetRequest,
    home: &Path,
    for_write: bool,
) -> Result<(McpLocation, String, Option<String>), String> {
    let _context = crate::accounts::selection::enter_bound(db, home, &target.tool_id, target.scope, target.project_path.as_deref().map(Path::new))?;
    crate::accounts::selection::validate_expected(&target.tool_id,target.context_id.as_deref())?;
    let cli = registry
        .get(&target.tool_id)
        .ok_or("此 CLI 尚无注册适配器")?;
    if for_write && target.scope == Scope::Project && !cli.mcp_project_scope_effective(home)? {
        return Err(format!(
            "{} 配置 mcp.enableProjectConfig=false；项目 MCP 来源未生效，已拒绝写入",
            cli.name()
        ));
    }
    let project = match target.scope {
        Scope::Global => None,
        Scope::Project => Some(projects::checked_directory(
            target.project_path.as_deref().ok_or("请选择项目目录")?,
        )?),
    };
    let version = if cli.mcp_requires_version() {
        let custom: Option<String> = db.with_connection(|conn| {
            conn.query_row(
                "SELECT path FROM installation_choices WHERE tool = ?1",
                [&target.tool_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())
        })?;
        let probe = adapter::probe_registered(
            registry,
            &target.tool_id,
            custom.as_deref().map(Path::new),
            home,
            project.as_deref(),
            target.scope,
        )?;
        probe
            .selected_path
            .as_ref()
            .and_then(|selected| {
                probe
                    .installations
                    .iter()
                    .find(|item| &item.path == selected)
            })
            .and_then(|item| item.version.clone())
    } else {
        None
    };
    let location = cli
        .mcp_location_for_version(target.scope, home, project.as_deref(), version.as_deref())
        .ok_or("此 CLI 的 MCP 配置版本尚未确认；请先确认安装或保留可识别的原生配置")?;
    let key = project.as_ref().map_or_else(
        || "global".to_owned(),
        |path| format!("project:{}", path.display()),
    );
    Ok((location, crate::accounts::selection::key(&key), version))
}

fn parse_native(location: &McpLocation) -> Result<(String, Value), String> {
    let text = transaction::read_native(&location.path)?;
    let parsed = format::parse(location.kind, &text)?;
    Ok((text, parsed))
}

fn entry_hash(value: Option<&Value>) -> Result<String, String> {
    // Key order is a presentation detail (files may legitimately reorder keys, e.g.
    // TOML emits scalar values before sub-tables), so the fingerprint is computed
    // over a recursively key-sorted form, matching the pre-IndexMap BTreeMap order.
    fn sorted(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let mut entries: Vec<_> = map.iter().collect();
                entries.sort_by(|a, b| a.0.cmp(b.0));
                Value::Object(
                    entries
                        .into_iter()
                        .map(|(key, value)| (key.clone(), sorted(value)))
                        .collect(),
                )
            }
            Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
            other => other.clone(),
        }
    }
    Ok(transaction::fingerprint(
        &serde_json::to_vec(&value.map(sorted)).map_err(|error| error.to_string())?,
    ))
}

fn preview_token(
    definition: &McpDefinition,
    operation: McpTargetOperation,
    target: &McpTargetRequest,
    location: &McpLocation,
    scope_key: &str,
    actual: &str,
) -> Result<String, String> {
    let mut content = definition.clone();
    // Saving assigns the wall-clock timestamp; it is not candidate content.
    content.updated_at = None;
    let bound = serde_json::to_vec(&(
        content,
        operation,
        target.tool_id.as_str(),
        scope_key,
        location.path.to_string_lossy(),
        target.enabled,
        actual,
    ))
    .map_err(|error| error.to_string())?;
    Ok(transaction::fingerprint(&bound))
}

fn visible_entry(value: Option<&Value>, redact: bool) -> Option<Value> {
    let value = value?;
    if !redact {
        return Some(value.clone());
    }
    Some(redact_mcp_value(value))
}

pub(crate) fn redact_mcp_value(value: &Value) -> Value {
    let Some(object) = value.as_object() else {
        return value.clone();
    };
    let mut map = object.clone();
    for field in ["env", "environment", "envs", "headers", "http_headers"] {
        if let Some(Value::Object(entries)) = map.get_mut(field) {
            entries.retain(|key, item| {
                !(sensitive_key(key) && item.as_str().is_some_and(|text| !is_reference(text)))
            });
        }
        if matches!(map.get(field), Some(Value::Object(entries)) if entries.is_empty()) {
            map.remove(field);
        }
    }
    Value::Object(map)
}

fn managed_hash(
    db: &Database,
    id: &str,
    tool: &str,
    scope_key: &str,
) -> Result<Option<String>, String> {
    db.with_connection(|conn| conn.query_row(
        "SELECT managed_hash FROM mcp_targets WHERE definition_id = ?1 AND tool = ?2 AND scope_key = ?3",
        params![id, tool, scope_key], |row| row.get(0)).optional().map_err(|error| error.to_string()))
}

fn visible_secret_map(value: Option<&Value>, redact: bool) -> (IndexMap<String, String>, bool) {
    let mut protected = false;
    let map = value
        .and_then(Value::as_object)
        .map(|items| {
            items
                .iter()
                .filter_map(|(key, value)| {
                    let text = value.as_str()?;
                    if redact && sensitive_key(key) && !is_reference(text) {
                        protected = true;
                        return None;
                    }
                    Some((key.clone(), text.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default();
    (map, protected)
}

pub fn list_native(
    db: &Database,
    registry: &Registry,
    home: &Path,
    target: &McpTargetRequest,
) -> Result<NativeMcpStore, String> {
    let (location, _, _) = target_location(db, registry, target, home, false)?;
    let (_, parsed) = parse_native(&location)?;
    let adapter = registry.get(&target.tool_id).ok_or("此 CLI 尚无注册适配器")?;
    let entries = adapter.mcp_entries(&parsed, &location)?;
    let redact = adapter.mcp_redacts_secrets();
    let project = match target.scope {
        Scope::Global => None,
        Scope::Project => Some(projects::checked_directory(
            target.project_path.as_deref().ok_or("请选择项目目录")?,
        )?),
    };
    let mut issues: Vec<NativeMcpIssue> = Vec::new();
    let project_effective = match target.scope {
        Scope::Global => true,
        Scope::Project => match adapter.mcp_project_scope_effective(home) {
            Ok(effective) => effective,
            Err(error) => {
                issues.push(NativeMcpIssue {
                    kind: "mcp_project_config",
                    source: adapter.name().to_owned(),
                    path: location.path.display().to_string(),
                    message: format!(
                        "{} 无法确认 mcp.enableProjectConfig：{error}；项目来源按可能生效显示",
                        adapter.name()
                    ),
                });
                true
            }
        },
    };
    if !project_effective {
        issues.push(NativeMcpIssue {
            kind: "mcp_project_disabled",
            source: adapter.name().to_owned(),
            path: location.path.display().to_string(),
            message: format!(
                "{} 配置 mcp.enableProjectConfig=false；项目 MCP 来源未生效",
                adapter.name()
            ),
        });
    }
    let mut native: Vec<NativeMcpEntry> = entries
        .iter()
        .map(|(name, raw)| {
            let mut entry = visible_entry_of(name, &adapter.mcp_entry_view(raw), redact);
            if !project_effective {
                entry.enabled = false;
                entry.issue = Some(
                    entry
                        .issue
                        .map(|issue| {
                            format!("{issue}；OMP mcp.enableProjectConfig=false，项目条目未生效")
                        })
                        .unwrap_or_else(|| {
                            "OMP mcp.enableProjectConfig=false，项目条目未生效".into()
                        }),
                );
            }
            entry
        })
        .collect();
    let switchable = adapter
        .mcp_external_switch(target.scope, home, project.as_deref())
        .is_some();
    match adapter.mcp_observations(target.scope, home, project.as_deref()) {
        Ok(found) => {
            issues.extend(found.issues.into_iter().map(|issue| NativeMcpIssue {
                kind: "mcp_source",
                source: issue.source.to_owned(),
                path: issue.path.display().to_string(),
                message: issue.message,
            }));
            for observation in found.servers {
                if native.iter().any(|entry| entry.name == observation.name) {
                    continue;
                }
                // External entries are never validated with this CLI's own
                // native transport rules; their provider owns the schema.
                // Literal env/header secrets stay out of the public view.
                let mut entry =
                    visible_entry_of(&observation.name, &observation.entry, true);
                entry.enabled = observation.enabled;
                entry.read_only = true;
                entry.switchable = switchable;
                entry.source = Some(observation.source.to_owned());
                entry.detail = Some(
                    if observation.detail.is_empty() {
                        observation.path.display().to_string()
                    } else {
                        format!("{} · {}", observation.detail, observation.path.display())
                    },
                );
                native.push(entry);
            }
        }
        Err(error) => issues.push(NativeMcpIssue {
            kind: "mcp_observation",
            source: adapter.name().to_owned(),
            path: location.path.display().to_string(),
            message: error,
        }),
    }
    Ok(NativeMcpStore {
        entries: native,
        issues,
    })
}

/// Backend-only helper for on-demand MCP probing: resolves a native or observed
/// entry without redacting env/header values so the server process receives its
/// configured credentials. The caller MUST redact all sensitive values from
/// any diagnostic output or error messages before returning over IPC.
pub(crate) fn resolve_native_entry_for_probe(
    db: &Database,
    registry: &Registry,
    home: &Path,
    target: &McpTargetRequest,
    name: &str,
) -> Result<NativeMcpEntry, String> {
    let (location, _, _) = target_location(db, registry, target, home, false)?;
    let (_, parsed) = parse_native(&location)?;
    let adapter = registry.get(&target.tool_id).ok_or("此 CLI 尚无注册适配器")?;
    let entries = adapter.mcp_entries(&parsed, &location)?;
    if let Some(raw) = entries.get(name) {
        return Ok(visible_entry_of(name, &adapter.mcp_entry_view(raw), false));
    }
    let project = match target.scope {
        Scope::Global => None,
        Scope::Project => Some(projects::checked_directory(
            target.project_path.as_deref().ok_or("请选择项目目录")?,
        )?),
    };
    if let Ok(found) = adapter.mcp_observations(target.scope, home, project.as_deref()) {
        if let Some(observation) = found.servers.into_iter().find(|obs| obs.name == name) {
            return Ok(visible_entry_of(&observation.name, &observation.entry, false));
        }
    }
    Err(format!("在当前范围内未找到名为 {name} 的 MCP 条目"))
}

/// Enable or disable one imported MCP server through the CLI's own override.
/// The foreign source file is located only to prove ownership; it is never the
/// write target.
pub fn set_external_mcp_enabled(
    db: &Database,
    credentials: &dyn CredentialStore,
    registry: &Registry,
    home: &Path,
    target: &McpTargetRequest,
    name: &str,
    enabled: bool,
) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("请选择要启停的外部 MCP".into());
    }
    let (location, _, _) = target_location(db, registry, target, home, true)?;
    let adapter = registry
        .get(&target.tool_id)
        .ok_or("此 CLI 尚无注册适配器")?;
    let (_, parsed) = parse_native(&location)?;
    if adapter.mcp_entries(&parsed, &location)?.contains_key(name) {
        return Err("这是本 CLI 自有条目，请在条目设置中启停".into());
    }
    let project = match target.scope {
        Scope::Global => None,
        Scope::Project => Some(projects::checked_directory(
            target.project_path.as_deref().ok_or("请选择项目目录")?,
        )?),
    };
    let found = adapter.mcp_observations(target.scope, home, project.as_deref())?;
    let observation = found
        .servers
        .into_iter()
        .find(|observation| observation.name == name)
        .ok_or("当前生效列表中找不到这个外部 MCP，请重新扫描")?;
    let source_enabled = observation
        .entry
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let switch = adapter
        .mcp_external_switch(target.scope, home, project.as_deref())
        .ok_or_else(|| format!("{} 没有可用的外部 MCP 启停覆盖", adapter.name()))?;
    if switch.path == observation.path {
        return Err("启停覆盖指向第三方来源文件，已拒绝写入".into());
    }
    let baseline = transaction::read_native(&switch.path)?;
    let parsed_overlay = format::parse(switch.kind, &baseline)?;
    let changes = adapter
        .mcp_external_changes(&parsed_overlay, name, enabled, source_enabled)
        .ok_or_else(|| format!("{} 没有可用的外部 MCP 启停字段", adapter.name()))?;
    if changes.is_empty() {
        return Ok(());
    }
    transaction::apply(
        db,
        credentials,
        &[transaction::FilePatch {
            path: switch.path,
            kind: switch.kind,
            baseline,
            changes,
            sensitive: true,
            force_restrict: false,
        }],
        |_| Ok(()),
    )?;
    Ok(())
}

fn visible_entry_of(
    name: &str,
    view: &Value,
    redact: bool,
) -> NativeMcpEntry {
    let raw = view.as_object();
    let raw = match raw {
        Some(raw) => raw,
        None => {
            return NativeMcpEntry {
                name: name.to_owned(),
                transport: McpTransport::Stdio,
                command: String::new(),
                args: Vec::new(),
                cwd: String::new(),
                url: String::new(),
                env: IndexMap::new(),
                headers: IndexMap::new(),
                enabled: false,
                protected_values: false,
                source: None,
                read_only: false,
                detail: None,
                issue: Some("MCP 条目不是对象".into()),
                switchable: false,
            }
        }
    };
    let command = raw.get("command");
    let (command, args) = match command {
        Some(Value::String(command)) => (
            command.clone(),
            raw.get("args")
                .and_then(Value::as_array)
                .map(|args| {
                    args.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
        ),
        Some(Value::Array(command)) => {
            let mut parts = command.iter().filter_map(Value::as_str);
            (
                parts.next().unwrap_or("").to_owned(),
                parts.map(str::to_owned).collect(),
            )
        }
        _ => (String::new(), Vec::new()),
    };
    let url = raw
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let (env, env_protected) =
        visible_secret_map(raw.get("env").or_else(|| raw.get("environment")), redact);
    let (headers, header_protected) =
        visible_secret_map(raw.get("headers").or_else(|| raw.get("http_headers")), redact);
    let raw_type = raw
        .get("type")
        .or_else(|| raw.get("transport"))
        .and_then(Value::as_str);
    let transport = if matches!(raw_type, Some("sse")) {
        McpTransport::Sse
    } else if !url.is_empty() {
        McpTransport::Http
    } else {
        McpTransport::Stdio
    };
    NativeMcpEntry {
        name: name.to_owned(),
        transport,
        command,
        args,
        cwd: raw
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        url,
        env,
        headers,
        enabled: raw
            .get("enabled")
            .and_then(Value::as_bool)
            .or_else(|| raw.get("disabled").and_then(Value::as_bool).map(|value| !value))
            .unwrap_or(true),
        protected_values: env_protected || header_protected,
        source: None,
        read_only: false,
        detail: None,
        issue: raw
            .get("issue")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                let raw_type = raw_type?;
                (!matches!(
                    raw_type,
                    "stdio" | "http" | "sse" | "streamable-http" | "local" | "remote"
                ))
                .then(|| format!("未知的 MCP 传输类型：{raw_type}"))
            }),
        switchable: false,
    }
}

pub fn preview_targets(
    db: &Database,
    registry: &Registry,
    home: &Path,
    definition_id: &str,
    targets: Vec<McpTargetRequest>,
) -> Vec<McpTargetResult> {
    let definition = get_definition(db, definition_id);
    preview_definition(db, registry, home, &definition, targets.into_iter().map(|target| McpDraftTargetRequest { target, operation: McpTargetOperation::Write }).collect())
}

fn preview_definition(
    db: &Database,
    registry: &Registry,
    home: &Path,
    definition: &Result<McpDefinition, String>,
    targets: Vec<McpDraftTargetRequest>,
) -> Vec<McpTargetResult> {
    targets.into_iter().map(|request| {
        let operation = request.operation;
        let mut target = request.target;
        if target.context_id.is_none() {
            if let Ok(Some((_,context)))=crate::accounts::selection::bound(db,home,&target.tool_id,target.scope,target.project_path.as_deref().map(Path::new),false) {target.context_id=Some(context.id);}
        }
        let mut result = McpTargetResult { operation, context_id:target.context_id.clone(), tool_id: target.tool_id.clone(), scope: target.scope,
            project_path: target.project_path.clone(), path: None, status: "unsupported", detail: String::new(), baseline_hash: None, preview_token: None, existing: None, proposed: None };
        match target_location(db, registry, &target, home, true) {
            Ok((location, scope_key, version)) => {
                result.path = Some(location.path.display().to_string());
                if operation == McpTargetOperation::Write {
                    if let (Ok(definition), Some(adapter)) = (definition.as_ref(), registry.get(&target.tool_id)) {
                        if let Some(gap) = capability_gap(adapter, definition) {
                            result.detail = gap;
                            return result;
                        }
                    }
                }
                let inspected = (|| {
                    let definition = definition.as_ref().map_err(Clone::clone)?;
                    let (_, parsed) = parse_native(&location)?;
                    let adapter = registry.get(&target.tool_id).ok_or("此 CLI 尚无注册适配器")?;
                    let entries = adapter.mcp_entries(&parsed, &location)?;
                    let existing = entries.get(&definition.name);
                    let actual = entry_hash(existing)?;
                    let owned = managed_hash(db, &definition.id, &target.tool_id, &scope_key)?;
                    let proposal = match operation {
                        McpTargetOperation::Write => adapter.mcp_document_for_version(definition, target.enabled, existing, &location, version.as_deref())?,
                        McpTargetOperation::Remove => None,
                    };
                    let redact = adapter.mcp_redacts_secrets();
                    let token = preview_token(definition, operation, &target, &location, &scope_key, &actual)?;
                    Ok::<_, String>((existing.is_some(), actual, owned, visible_entry(existing, redact), visible_entry(proposal.as_ref(), redact), token))
                })();
                match inspected {
                    Ok((exists, actual, owned, before, after, token)) => {
                        result.baseline_hash = Some(actual.clone());
                        result.preview_token = Some(token);
                        result.existing = before;
                        result.proposed = after;
                        result.status = if exists && owned.as_deref() != Some(&actual) { "conflict" } else { "ready" };
                        result.detail = if result.status == "conflict" {
                            match operation {
                                McpTargetOperation::Write => "同名原生条目未由当前定义管理，或已被外部修改；确认替换前请检查原生内容",
                                McpTargetOperation::Remove => "同名原生条目未由当前定义管理，或已被外部修改；确认移除前请检查原生内容",
                            }.into()
                        } else {
                            match (operation, exists) {
                                (McpTargetOperation::Remove, true) => "将移除当前受管理的原生条目".into(),
                                (McpTargetOperation::Remove, false) => "原生条目已不存在；确认后清理管理记录".into(),
                                (McpTargetOperation::Write, true) => "将更新当前受管理的原生条目".into(),
                                (McpTargetOperation::Write, false) => "将创建 CLI 原生条目".into(),
                            }
                        };
                        if operation == McpTargetOperation::Write && !target.enabled {
                            if let Some(description) = registry.get(&target.tool_id).and_then(|adapter| adapter.mcp_disabled_description_for_version(version.as_deref())) {
                                result.detail.push('；');
                                result.detail.push_str(description);
                            }
                        }
                    }
                    Err(error) => { result.status = "failed"; result.detail = error; }
                }
            }
            Err(error) => result.detail = error,
        }
        result
    }).collect()
}

pub fn preview_draft(
    db: &Database,
    registry: &Registry,
    home: &Path,
    mut draft: McpDraft,
    targets: Vec<McpDraftTargetRequest>,
) -> Result<McpDraftPreview, String> {
    let definition = candidate_definition(&draft)?;
    draft.id = Some(definition.id.clone());
    let targets = preview_definition(db, registry, home, &Ok(definition.clone()), targets);
    Ok(McpDraftPreview { draft, definition, targets })
}

pub fn commit_draft(
    db: &Database,
    credentials: &dyn CredentialStore,
    registry: &Registry,
    home: &Path,
    draft: McpDraft,
    targets: Vec<McpDraftTargetRequest>,
) -> Result<McpCommitResult, String> {
    if draft.id.is_none() {
        return Err("MCP 候选预览已失效，请重新预览".into());
    }
    let candidate = candidate_definition(&draft)?;
    let inspected = preview_definition(db, registry, home, &Ok(candidate), targets.clone());
    for (request, current) in targets.iter().zip(&inspected) {
        let request = &request.target;
        let preview_matches = request.preview_token == current.preview_token
            && request.baseline_hash == current.baseline_hash;
        if matches!(current.status, "ready" | "conflict") {
            if request.preview_token.is_none() || !preview_matches {
                return Err("MCP 候选、目标上下文或原生条目在预览后变化；请重新预览".into());
            }
        } else if request.preview_token.is_some() || request.baseline_hash.is_some() {
            return Err("MCP 候选、目标上下文或原生条目在预览后变化；请重新预览".into());
        }
    }

    // Saving is deliberately separate from native writes: later per-target
    // failures are reported alongside the saved definition, not fake a rollback.
    let definition = save_definition(db, draft)?;
    let mut results = commit_targets(db, credentials, registry, home, &definition.id, targets.clone());
    for ((result, current), request) in results.iter_mut().zip(inspected).zip(&targets) {
        let request = &request.target;
        if current.status == "unsupported"
            || (current.status == "conflict" && !request.allow_replace)
        {
            result.status = if current.status == "unsupported" { "unsupported" } else { "conflict" };
            if current.status == "unsupported" {
                result.detail = current.detail;
            }
        }
    }
    Ok(McpCommitResult { definition, targets: results })
}

pub fn distribute(
    db: &Database,
    credentials: &dyn CredentialStore,
    registry: &Registry,
    home: &Path,
    definition_id: &str,
    targets: Vec<McpTargetRequest>,
) -> Vec<McpTargetResult> {
    commit_targets(db, credentials, registry, home, definition_id, targets.into_iter().map(|target| McpDraftTargetRequest { target, operation: McpTargetOperation::Write }).collect())
}

fn commit_targets(
    db: &Database,
    credentials: &dyn CredentialStore,
    registry: &Registry,
    home: &Path,
    definition_id: &str,
    targets: Vec<McpDraftTargetRequest>,
) -> Vec<McpTargetResult> {
    let definition = get_definition(db, definition_id);
    targets.into_iter().map(|request| {
        let operation = request.operation;
        let target = request.target;
        let mut result = McpTargetResult { operation, context_id:target.context_id.clone(), tool_id: target.tool_id.clone(), scope: target.scope,
            project_path: target.project_path.clone(), path: None, status: "failed", detail: String::new(), baseline_hash: None, preview_token: None, existing: None, proposed: None };
        let attempt = (|| {
            let definition = definition.as_ref().map_err(Clone::clone)?;
            let (location, scope_key, version) = target_location(db, registry, &target, home, true)?;
            result.path = Some(location.path.display().to_string());
            if operation == McpTargetOperation::Write {
                if let Some(adapter) = registry.get(&target.tool_id) {
                    if let Some(gap) = capability_gap(adapter, definition) {
                        return Ok(("unsupported", gap));
                    }
                }
            }
            let (baseline, parsed) = parse_native(&location)?;
            let adapter = registry.get(&target.tool_id).ok_or("此 CLI 尚无注册适配器")?;
            let entries = adapter.mcp_entries(&parsed, &location)?;
            let existing = entries.get(&definition.name);
            let actual_hash = entry_hash(existing)?;
            result.baseline_hash = Some(actual_hash.clone());
            let token = preview_token(definition, operation, &target, &location, &scope_key, &actual_hash)?;
            if target.preview_token.as_deref() != Some(token.as_str()) || target.baseline_hash.as_deref() != Some(actual_hash.as_str()) {
                return Err("MCP 定义、目标范围或原生条目在预览后变化；请重新预览".into());
            }
            let owned = managed_hash(db, definition_id, &target.tool_id, &scope_key)?;
            if existing.is_some() && owned.as_deref() != Some(&actual_hash)
                && !target.allow_replace {
                    return Err(match operation {
                    McpTargetOperation::Write => "同名原生条目未受当前定义管理或已被外部修改；请预览后确认替换".into(),
                    McpTargetOperation::Remove => "同名原生条目未受当前定义管理或已被外部修改；请预览后确认移除".into(),
                });
                }
            if operation == McpTargetOperation::Remove {
                let commit = |tx: &rusqlite::Transaction<'_>| {
                    let current: i64 = tx.query_row("SELECT version FROM mcp_definitions WHERE id = ?1", [&definition.id], |row| row.get(0)).map_err(|error| error.to_string())?;
                    if current != definition.version as i64 { return Err("MCP 定义在预览后变化；请重新预览".into()); }
                    tx.execute("DELETE FROM mcp_targets WHERE definition_id = ?1 AND tool = ?2 AND scope_key = ?3", params![definition.id, target.tool_id, scope_key]).map(|_| ()).map_err(|error| error.to_string())
                };
                let outcome = if existing.is_some() {
                    let change = adapter.mcp_change(&parsed, &location, &definition.name, None)?;
                    transaction::apply(db, credentials, &[transaction::FilePatch {
                        path: location.path, kind: location.kind, baseline,
                        changes: vec![change], sensitive: false, force_restrict: false,
                    }], commit)?
                } else {
                    transaction::commit_matching(db, &[(location.path, baseline)], commit)?
                };
                return Ok(("removed", outcome.status.to_owned()));
            }
            let retained_id = if adapter.mcp_redacts_secrets() {
                Some(retained_mcp_secret_id(&target.tool_id, &scope_key, &definition.name)?)
            } else {
                None
            };
            let retained = read_retained(credentials, retained_id.as_deref())?;
            let existing_owned = existing.cloned();
            let staged = if target.enabled {
                None
            } else {
                stage_disabled_secrets(existing_owned.as_ref(), retained.as_ref())
            };
            if let (Some(id), Some(staged_value)) = (retained_id.as_deref(), staged.as_ref()) {
                if retained.as_ref() != Some(staged_value) {
                    let encoded = serde_json::to_string(staged_value)
                        .map_err(|_| "无法保存受保护的 MCP 值")?;
                    credentials.put(id, &encoded)?;
                }
            }
            let source = if target.enabled {
                merge_missing_secrets(existing_owned.as_ref(), retained.as_ref(), definition)
            } else {
                existing_owned.clone()
            };
            let document = adapter.mcp_document_for_version(definition, target.enabled, source.as_ref(), &location, version.as_deref())?;
            let written_hash = entry_hash(document.as_ref())?;
            // Value equality ignores object key order, but key order is part of the
            // desired native state (R3): a pure reorder must still reach the disk.
            // Byte comparison over preserve_order serialization is order-sensitive.
            let unchanged = match (existing, document.as_ref()) {
                (Some(existing), Some(document)) => {
                    serde_json::to_vec(existing).ok() == serde_json::to_vec(document).ok()
                }
                (None, None) => true,
                _ => false,
            };
            let change = adapter.mcp_change(&parsed, &location, &definition.name, document.clone())?;
            let commit = |tx: &rusqlite::Transaction<'_>| {
                let current: i64 = tx.query_row("SELECT version FROM mcp_definitions WHERE id = ?1", [&definition.id], |row| row.get(0)).map_err(|error| error.to_string())?;
                if current != definition.version as i64 { return Err("MCP 定义在预览后变化；请重新预览".into()); }
                tx.execute("INSERT INTO mcp_targets (definition_id, tool, scope_key, enabled, managed_hash) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(definition_id, tool, scope_key) DO UPDATE SET enabled = excluded.enabled, managed_hash = excluded.managed_hash",
                    params![definition.id, target.tool_id, scope_key, target.enabled as i64, written_hash])
                    .map_err(|error| error.to_string())?;
                Ok(())
            };
            let outcome = if unchanged {
                transaction::commit_matching(db, &[(location.path.clone(), baseline)], commit)?
            } else {
                transaction::apply(db, credentials, &[transaction::FilePatch {
                    path: location.path, kind: location.kind, baseline,
                    changes: vec![change], sensitive: false, force_restrict: false,
                }], commit)?
            };
            let settle_from = if target.enabled {
                retained.as_ref()
            } else {
                staged.as_ref().or(retained.as_ref())
            };
            settle_retained(
                credentials,
                retained_id.as_deref(),
                settle_from,
                document.as_ref().filter(|_| target.enabled),
                definition,
            )?;
            Ok(("written", outcome.status.to_owned()))
        })();
        match attempt {
            Ok((status, detail)) => {
                result.status = status;
                result.detail = detail;
            }
            Err(error) => result.detail = error,
        }
        result
    }).collect()
}

fn retained_mcp_secret_id(tool: &str, scope_key: &str, name: &str) -> Result<String, String> {
    if !valid_name(name)
        || tool.is_empty()
        || tool.len() > 64
        || !tool
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err("无法为受保护的 MCP 值建立凭据标识".into());
    }
    let digest = transaction::fingerprint(format!("{tool}\n{scope_key}\n{name}").as_bytes());
    let id = format!("mcp-retain-{digest}");
    if id.len() > 128
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("无法为受保护的 MCP 值建立凭据标识".into());
    }
    Ok(id)
}

fn merge_protected(existing: &Value, fields: &[&str]) -> serde_json::Map<String, Value> {
    let mut merged = serde_json::Map::new();
    for field in fields {
        for (key, value) in protected_values(Some(existing), field) {
            merged.entry(key).or_insert(value);
        }
    }
    merged
}

/// Only literal secrets. References and ordinary values stay out of the credential copy.
fn retained_secret_document(existing: &Value) -> Value {
    let mut root = serde_json::Map::new();
    let env = merge_protected(existing, &["env", "environment", "envs"]);
    let headers = merge_protected(existing, &["headers", "http_headers"]);
    if !env.is_empty() {
        root.insert("env".into(), Value::Object(env));
    }
    if !headers.is_empty() {
        root.insert("headers".into(), Value::Object(headers));
    }
    Value::Object(root)
}

fn read_retained(
    credentials: &dyn CredentialStore,
    id: Option<&str>,
) -> Result<Option<Value>, String> {
    let Some(id) = id else {
        return Ok(None);
    };
    let text = match credentials.lookup(id) {
        Ok(Some(text)) => text,
        Ok(None) => return Ok(None),
        Err(error) => return Err(format!("受保护的 MCP 值无法读取，已停止写回：{error}")),
    };
    parse_retained(&text)
        .map(Some)
        .ok_or_else(|| "受保护的 MCP 值无法读取，已停止写回".into())
}

/// Copies disk literals into the retained document without dropping keys the disk entry no longer has.
fn stage_disabled_secrets(existing: Option<&Value>, retained: Option<&Value>) -> Option<Value> {
    let mut root = retained
        .cloned()
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    if let Some(existing) = existing {
        overlay_secret_document(&mut root, &retained_secret_document(existing));
    }
    if root.as_object().is_some_and(|map| map.is_empty()) {
        None
    } else {
        Some(root)
    }
}

fn overlay_secret_document(target: &mut Value, incoming: &Value) {
    let Some(target_map) = target.as_object_mut() else {
        return;
    };
    let Some(incoming_map) = incoming.as_object() else {
        return;
    };
    for field in ["env", "headers"] {
        let Some(entries) = incoming_map.get(field).and_then(Value::as_object) else {
            continue;
        };
        if entries.is_empty() {
            continue;
        }
        let slot = target_map
            .entry(field)
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        let Some(slot_map) = slot.as_object_mut() else {
            continue;
        };
        for (key, value) in entries {
            slot_map.insert(key.clone(), value.clone());
        }
    }
}

/// Fills keys missing from both the disk entry and the definition. Neither source is overwritten.
fn merge_missing_secrets(
    existing: Option<&Value>,
    retained: Option<&Value>,
    definition: &McpDefinition,
) -> Option<Value> {
    let Some(retained) = retained else {
        return existing.cloned();
    };
    let mut base = existing
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    let Some(root) = base.as_object_mut() else {
        return existing.cloned();
    };
    let mut added = false;
    for (field, defined, aliases) in [
        ("env", &definition.env, &["env", "environment", "envs"][..]),
        ("headers", &definition.headers, &["headers", "http_headers"][..]),
    ] {
        let Some(incoming) = retained.get(field).and_then(Value::as_object) else {
            continue;
        };
        let occupied = field_keys(existing, aliases);
        let mut target = root
            .get(field)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for (key, value) in incoming {
            if occupied.contains(key) || defined.contains_key(key) || target.contains_key(key) {
                continue;
            }
            target.insert(key.clone(), value.clone());
            added = true;
        }
        if !target.is_empty() {
            root.insert(field.to_owned(), Value::Object(target));
        }
    }
    if added || existing.is_none() {
        Some(base)
    } else {
        existing.cloned()
    }
}

fn field_keys(value: Option<&Value>, fields: &[&str]) -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    let Some(root) = value.and_then(Value::as_object) else {
        return keys;
    };
    for field in fields {
        if let Some(map) = root.get(*field).and_then(Value::as_object) {
            keys.extend(map.keys().cloned());
        }
    }
    keys
}

fn entry_has_literal(entry: Option<&Value>, fields: &[&str], key: &str, literal: &str) -> bool {
    let Some(root) = entry.and_then(Value::as_object) else {
        return false;
    };
    fields.iter().any(|field| {
        root.get(*field)
            .and_then(Value::as_object)
            .and_then(|map| map.get(key))
            .and_then(Value::as_str)
            == Some(literal)
    })
}

/// Drops a retained key only after the written entry contains that literal, or the definition clears it.
fn prune_retained(
    retained: &Value,
    written: Option<&Value>,
    definition: &McpDefinition,
) -> Option<Value> {
    let mut root = serde_json::Map::new();
    for (field, defined, aliases) in [
        ("env", &definition.env, &["env", "environment", "envs"][..]),
        ("headers", &definition.headers, &["headers", "http_headers"][..]),
    ] {
        let Some(entries) = retained.get(field).and_then(Value::as_object) else {
            continue;
        };
        let mut kept = serde_json::Map::new();
        for (key, value) in entries {
            let Some(literal) = value.as_str() else {
                continue;
            };
            let cleared = defined.get(key).is_some_and(|text| text.is_empty());
            if cleared || entry_has_literal(written, aliases, key, literal) {
                continue;
            }
            kept.insert(key.clone(), value.clone());
        }
        if !kept.is_empty() {
            root.insert(field.to_owned(), Value::Object(kept));
        }
    }
    if root.is_empty() {
        None
    } else {
        Some(Value::Object(root))
    }
}

fn settle_retained(
    credentials: &dyn CredentialStore,
    id: Option<&str>,
    before: Option<&Value>,
    written: Option<&Value>,
    definition: &McpDefinition,
) -> Result<(), String> {
    let (Some(id), Some(before)) = (id, before) else {
        return Ok(());
    };
    match prune_retained(before, written, definition) {
        Some(next) if &next != before => {
            let encoded = serde_json::to_string(&next).map_err(|_| "无法保存受保护的 MCP 值")?;
            credentials.put(id, &encoded)
        }
        Some(_) => Ok(()),
        None => credentials.delete(id),
    }
}

fn parse_retained(text: &str) -> Option<Value> {
    if text.len() > 64 * 1024 {
        return None;
    }
    let value: Value = serde_json::from_str(text).ok()?;
    let object = value.as_object()?;
    if object.keys().any(|key| key != "env" && key != "headers") {
        return None;
    }
    let mut clean = serde_json::Map::new();
    for field in ["env", "headers"] {
        let Some(entries) = object.get(field) else {
            continue;
        };
        let entries = entries.as_object()?;
        let mut kept = serde_json::Map::new();
        for (key, item) in entries {
            let literal = item.as_str()?;
            if !sensitive_key(key) || is_reference(literal) || literal.chars().any(char::is_control) {
                return None;
            }
            kept.insert(key.clone(), Value::String(literal.to_owned()));
        }
        if !kept.is_empty() {
            clean.insert(field.into(), Value::Object(kept));
        }
    }
    if clean.is_empty() {
        None
    } else {
        Some(Value::Object(clean))
    }
}

pub fn stdio_doc(
    definition: &McpDefinition,
    existing: Option<&Value>,
) -> serde_json::Map<String, Value> {
    stdio_doc_with_env(definition, existing, "env")
}

/// Keeps a sensitive value already on disk when this definition does not mention that key.
/// A value in the definition replaces it. An empty value removes it.
fn protected_values(existing: Option<&Value>, field: &str) -> serde_json::Map<String, Value> {
    existing
        .and_then(Value::as_object)
        .and_then(|map| map.get(field))
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter(|(key, value)| {
                    sensitive_key(key) && value.as_str().is_some_and(|text| !is_reference(text))
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default()
}

/// Grok and Codex execute `command` and pass `args` separately. A pasted line such as
/// `npx -y chrome-devtools-mcp@latest` is one token to them and the process never starts.
pub fn stdio_command(command: &str, args: &[String]) -> (String, Vec<String>) {
    let args: Vec<String> = args
        .iter()
        .map(|arg| arg.trim().to_owned())
        .filter(|arg| !arg.is_empty())
        .collect();
    if !args.is_empty() {
        return (command.trim().to_owned(), args);
    }
    let (program, rest) = split_command_line(command.trim());
    if program.is_empty() {
        (command.trim().to_owned(), Vec::new())
    } else {
        (program, rest)
    }
}

fn split_command_line(input: &str) -> (String, Vec<String>) {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    for ch in input.chars() {
        match quote {
            Some(mark) if ch == mark => quote = None,
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            None => current.push(ch),
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    let mut tokens = tokens.into_iter();
    (
        tokens.next().unwrap_or_default(),
        tokens.collect(),
    )
}

pub fn stdio_doc_with_env(
    definition: &McpDefinition,
    existing: Option<&Value>,
    field: &str,
) -> serde_json::Map<String, Value> {
    let mut map = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    map.remove("url");
    map.remove("headers");
    map.remove("http_headers");
    map.remove("env");
    map.remove("environment");
    let (command, args) = stdio_command(&definition.command, &definition.args);
    map.insert("command".into(), Value::String(command));
    map.insert("args".into(), serde_json::json!(args));
    let mut env = protected_values(existing, field);
    for (key, value) in &definition.env {
        if value.is_empty() {
            env.remove(key);
        } else {
            env.insert(key.clone(), Value::String(value.clone()));
        }
    }
    if !env.is_empty() {
        map.insert(field.into(), Value::Object(env));
    }
    map
}

/// Writes or clears the stdio working directory for adapters that declare mcp_supports_cwd.
pub fn apply_cwd(map: &mut serde_json::Map<String, Value>, definition: &McpDefinition) {
    if definition.cwd.is_empty() {
        map.remove("cwd");
    } else {
        map.insert("cwd".into(), Value::String(definition.cwd.clone()));
    }
}

pub fn http_doc(
    definition: &McpDefinition,
    existing: Option<&Value>,
    header_field: &str,
) -> serde_json::Map<String, Value> {
    let mut map = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    map.remove("command");
    map.remove("args");
    map.remove("env");
    map.remove("environment");
    map.remove("headers");
    map.remove("http_headers");
    map.insert("url".into(), Value::String(definition.url.clone()));
    let mut headers = protected_values(existing, header_field);
    for (key, value) in &definition.headers {
        if value.is_empty() {
            headers.remove(key);
        } else {
            headers.insert(key.clone(), Value::String(value.clone()));
        }
    }
    if !headers.is_empty() {
        map.insert(header_field.into(), Value::Object(headers));
    }
    map
}

#[cfg(test)]
#[path = "../../../tests/resources/mcp.rs"]
mod tests;


