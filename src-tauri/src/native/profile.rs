use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::format::{self, FileKind};
use crate::database::Database;
use crate::domain::CliId;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProfileAuthentication {
    #[default]
    Native,
    ApiKey,
    #[serde(rename = "oauth")]
    OAuth { #[serde(rename = "accountId")] account_id: String },
    RebindRequired,
}

/// One native model object under the selected provider. `fields` contains only
/// keys already stored on that object; missing keys are not a request to create them.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRecord {
    pub id: String,
    pub fields: Map<String, Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub provider_id: String,
    pub interface_format: String,
    pub base_url: String,
    pub model: String,
    pub secret_ref: Option<String>,
    #[serde(default)]
    pub auth_env_var: Option<String>,
    /// Edits to model objects that already exist. Empty keeps every stored field.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_records: Vec<ModelRecord>,
}

/// Environment name used by the launcher's child process and by profiles
/// that explicitly use a native environment reference.
pub fn auth_env_name(tool: CliId, connection: &Connection) -> Option<String> {
    crate::adapters::known(tool).auth_env_name(connection)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editing: Option<crate::adapters::configuration::EditingState>,
    pub id: String,
    pub tool: CliId,
    pub name: String,
    pub version: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub revision: String,
    pub inherit_common: bool,
    pub files: BTreeMap<String, String>,
    #[serde(default)]
    pub suppressed: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub authentication: ProfileAuthentication,
    pub connection: Option<Connection>,
    /// Opaque keyring IDs for credentials removed from native file roles.
    /// The outer key is the file role; the inner key is the CLI environment name.
    #[serde(default)]
    pub native_credentials: BTreeMap<String, BTreeMap<String, String>>,
}

/// Open-ID storage shape. Legacy `NativeProfile` remains the five-tool IPC
/// facade while every registered adapter uses this same persistence shape.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editing: Option<crate::adapters::configuration::EditingState>,
    pub id: String,
    pub tool: String,
    pub name: String,
    pub version: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub revision: String,
    pub inherit_common: bool,
    pub files: BTreeMap<String, String>,
    #[serde(default)]
    pub suppressed: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub authentication: ProfileAuthentication,
    pub connection: Option<Connection>,
    #[serde(default)]
    pub native_credentials: BTreeMap<String, BTreeMap<String, String>>,
}

/// Return every keyring reference owned by a persisted profile. The references
/// are opaque IDs; this helper never reads their secrets.
pub(crate) fn credential_refs(profile: &RegisteredProfile) -> BTreeSet<String> {
    let mut refs = BTreeSet::new();
    if let Some(id) = profile
        .connection
        .as_ref()
        .and_then(|connection| connection.secret_ref.as_ref())
    {
        refs.insert(id.clone());
    }
    for credentials in profile.native_credentials.values() {
        refs.extend(credentials.values().cloned());
    }
    refs
}

impl From<NativeProfile> for RegisteredProfile {
    fn from(profile: NativeProfile) -> Self {
        Self {
            editing: profile.editing,
            id: profile.id,
            tool: profile.tool.stable_id().into(),
            name: profile.name,
            version: profile.version,
            revision: profile.revision,
            inherit_common: profile.inherit_common,
            files: profile.files,
            suppressed: profile.suppressed,
            authentication: profile.authentication,
            connection: profile.connection,
            native_credentials: profile.native_credentials,
        }
    }
}

impl TryFrom<RegisteredProfile> for NativeProfile {
    type Error = String;
    fn try_from(profile: RegisteredProfile) -> Result<Self, Self::Error> {
        Ok(Self {
            editing: profile.editing,
            id: profile.id,
            tool: CliId::from_stable_id(&profile.tool).ok_or("未注册 CLI 的配置只能只读保留")?,
            name: profile.name,
            version: profile.version,
            revision: profile.revision,
            inherit_common: profile.inherit_common,
            files: profile.files,
            suppressed: profile.suppressed,
            authentication: profile.authentication,
            connection: profile.connection,
            native_credentials: profile.native_credentials,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommonConfig {
    pub tool: CliId,
    pub version: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub revision: String,
    pub files: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredCommon {
    pub tool: String,
    pub version: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub revision: String,
    pub files: BTreeMap<String, String>,
}

impl From<CommonConfig> for RegisteredCommon {
    fn from(common: CommonConfig) -> Self {
        Self {
            tool: common.tool.stable_id().into(),
            version: common.version,
            revision: common.revision,
            files: common.files,
        }
    }
}

impl TryFrom<RegisteredCommon> for CommonConfig {
    type Error = String;
    fn try_from(common: RegisteredCommon) -> Result<Self, Self::Error> {
        Ok(Self {
            tool: CliId::from_stable_id(&common.tool).ok_or("未注册 CLI 的通用配置只能只读保留")?,
            version: common.version,
            revision: common.revision,
            files: common.files,
        })
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveFile {
    pub role: String,
    pub contents: serde_json::Value,
    pub source_by_path: BTreeMap<String, String>,
}

pub fn file_kind(tool: CliId, role: &str) -> Result<FileKind, String> {
    crate::adapters::known(tool).file_kind(role)
}

pub fn validate_registered_files(
    registry: &crate::adapters::Registry,
    id: &str,
    files: &BTreeMap<String, String>,
) -> Result<(), String> {
    let adapter = registry
        .get(id)
        .ok_or("未注册的 CLI 适配器，不能保存配置")?;
    for (role, text) in files {
        if text.len() > 2_000_000 {
            return Err("单个配置文件超过 2 MB 限制".into());
        }
        let parsed = format::parse(adapter.file_kind(role)?, text)?;
        if parsed.to_string().len() > 2_000_000 {
            return Err("单个配置文件解析后超过 2 MB 限制".into());
        }
        // The adapter owns its reference syntax: OMP reads a bare `NAME` in apiKey as an
        // environment variable, so the generic check must not call that a plaintext key.
        let port = adapter.configuration();
        reject_plaintext_secrets_with(&parsed, &|path, value| {
            port.is_some_and(|port| port.portable_reference_valid(path, &serde_json::Value::String(value.to_owned())))
        })?;
        adapter.validate_draft(role, &parsed)?;
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn validate_files(tool: CliId, files: &BTreeMap<String, String>) -> Result<(), String> {
    validate_registered_files(
        &crate::adapters::Registry::builtins(),
        tool.stable_id(),
        files,
    )
}

pub(crate) fn valid_env_name(name: &str) -> bool {
    name.chars()
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_'
        })
}

pub(crate) fn env_ref_name(value: &str) -> Option<&str> {
    let name = value
        .strip_prefix("{env:")
        .and_then(|tail| tail.strip_suffix('}'))
        .or_else(|| {
            value
                .strip_prefix("${")
                .and_then(|tail| tail.strip_suffix('}'))
        })
        .or_else(|| value.strip_prefix('$'))?;
    valid_env_name(name).then_some(name)
}

pub(crate) fn reject_plaintext_secrets(value: &serde_json::Value) -> Result<(), String> {
    reject_plaintext_secrets_with(value, &|_, _| false)
}

/// `reference` accepts an adapter-specific reference form beyond `$NAME`, `${NAME}` and `{env:NAME}`.
pub(crate) fn reject_plaintext_secrets_with(
    value: &serde_json::Value,
    reference: &dyn Fn(&[String], &str) -> bool,
) -> Result<(), String> {
    fn visit(value: &serde_json::Value, path: &mut Vec<String>, reference: &dyn Fn(&[String], &str) -> bool) -> Result<(), String> {
        match value {
            serde_json::Value::Object(map) => {
                for (key, value) in map {
                    path.push(key.clone());
                    visit(value, path, reference)?;
                    path.pop();
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    visit(item, path, reference)?;
                }
            }
            serde_json::Value::String(value) => {
                let key = path
                    .last()
                    .map(|value| value.to_ascii_lowercase())
                    .unwrap_or_default();
                let sensitive = matches!(
                    key.as_str(),
                    "apikey"
                        | "api_key"
                        | "anthropic_api_key"
                        | "anthropic_auth_token"
                        | "authorization"
                        | "password"
                        | "secret"
                        | "token"
                        | "experimental_bearer_token"
                );
                if sensitive && env_ref_name(value).is_none() && !reference(path, value) {
                    return Err(format!(
                        "原生字段 {} 可能包含明文密钥；请使用 CLI 原生登录或环境变量引用",
                        path.join(".")
                    ));
                }
            }
            _ => {}
        }
        Ok(())
    }
    visit(value, &mut Vec::new(), reference)
}

pub fn resolve_file(
    profile: &NativeProfile,
    common: Option<&CommonConfig>,
    role: &str,
) -> Result<EffectiveFile, String> {
    let registered = RegisteredProfile::from(profile.clone());
    let common = common.cloned().map(RegisteredCommon::from);
    resolve_registered_file(
        &crate::adapters::Registry::builtins(),
        &registered,
        common.as_ref(),
        role,
    )
}

pub fn resolve_registered_file(
    registry: &crate::adapters::Registry,
    profile: &RegisteredProfile,
    common: Option<&RegisteredCommon>,
    role: &str,
) -> Result<EffectiveFile, String> {
    let kind = registry
        .get(&profile.tool)
        .ok_or("未注册的 CLI 适配器，不能解析配置")?
        .file_kind(role)?;
    let own = format::parse(
        kind,
        profile.files.get(role).map(String::as_str).unwrap_or(""),
    )?;
    let base = if profile.inherit_common {
        match common {
            Some(common) if common.tool == profile.tool => format::parse(
                kind,
                common.files.get(role).map(String::as_str).unwrap_or(""),
            )?,
            _ => return Err("此配置继承通用配置，但通用配置不存在".into()),
        }
    } else {
        serde_json::json!({})
    };
    let suppressed = profile.suppressed.get(role).map(Vec::as_slice).unwrap_or(&[]);
    let adapter = registry.get(&profile.tool).ok_or("未注册的 CLI 适配器")?;
    let (contents, source_by_path) = if let Some(port) = adapter.configuration() {
        port.resolve_file(role, &base, &own, suppressed)?
    } else { format::resolve(&base, &own, suppressed)? };
    Ok(EffectiveFile {
        role: role.into(),
        contents,
        source_by_path,
    })
}

pub fn list_profiles(db: &Database, tool: CliId) -> Result<Vec<NativeProfile>, String> {
    list_registered_profiles(db, tool.stable_id())?
        .into_iter()
        .map(NativeProfile::try_from)
        .collect()
}

pub fn list_registered_profiles(
    db: &Database,
    tool: &str,
) -> Result<Vec<RegisteredProfile>, String> {
    db.with_read_connection(|conn| {
        let mut statement = conn
            .prepare("SELECT data FROM native_profiles WHERE tool = ?1 ORDER BY id")
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([tool], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.map(|row| {
            serde_json::from_str(&row.map_err(|e| e.to_string())?)
                .map_err(|e| format!("命名配置格式无法识别：{e}"))
        })
        .collect()
    })
}

pub fn get_profile(db: &Database, id: &str) -> Result<NativeProfile, String> {
    NativeProfile::try_from(get_registered_profile(db, id)?)
}

pub fn get_registered_profile(db: &Database, id: &str) -> Result<RegisteredProfile, String> {
    db.with_read_connection(|conn| {
        let json: Option<String> = conn
            .query_row(
                "SELECT data FROM native_profiles WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        serde_json::from_str(&json.ok_or("命名配置不存在")?)
            .map_err(|e| format!("命名配置格式无法识别：{e}"))
    })
}

pub(crate) fn validate_connection(connection: &Connection) -> Result<(), String> {
    if connection.provider_id.trim().is_empty() {
        return Err("供应商 ID 不能为空".into());
    }
    if connection.provider_id.len() > 80
        || !connection
            .provider_id
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_alphanumeric())
        || !connection.provider_id.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.')
        })
    {
        return Err("供应商 ID 只能使用字母、数字、点、连字符和下划线".into());
    }
    if connection.model.trim().is_empty() {
        return Err("模型 ID 不能为空".into());
    }
    if connection.model.len() > 200 || connection.model.chars().any(char::is_control) {
        return Err("模型 ID 不能包含控制字符或超过 200 个字符".into());
    }
    if connection.base_url.trim().is_empty() {
        return Err("连接地址不能为空".into());
    }
    let url = url::Url::parse(&connection.base_url).map_err(|_| "连接地址不是有效 URL")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return Err("连接地址须为不含凭据、查询和片段的 HTTP(S) URL".into());
    }
    if url.scheme() == "http"
        && !matches!(
            url.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
        )
    {
        return Err("远程供应商地址须使用 HTTPS".into());
    }
    if connection
        .auth_env_var
        .as_deref()
        .is_some_and(|value| !valid_env_name(value))
    {
        return Err("认证环境变量名称须以字母或下划线开头，且只包含字母、数字和下划线".into());
    }
    if connection
        .secret_ref
        .as_deref()
        .is_some_and(|id| !valid_connection_secret_ref(id))
    {
        return Err("连接密钥标识无效；请重新保存密钥".into());
    }
    Ok(())
}

pub(crate) fn validate_native_credentials(profile: &NativeProfile) -> Result<(), String> {
    validate_registered_native_credentials(
        &crate::adapters::Registry::builtins(),
        &RegisteredProfile::from(profile.clone()),
    )
}

pub fn validate_registered_native_credentials(
    registry: &crate::adapters::Registry,
    profile: &RegisteredProfile,
) -> Result<(), String> {
    let adapter = registry
        .get(&profile.tool)
        .ok_or("未注册的 CLI 适配器，不能使用原生凭据")?;
    for (role, credentials) in &profile.native_credentials {
        for (name, id) in credentials {
            if !adapter.accepts_native_credential(role, name) || !valid_connection_secret_ref(id) {
                return Err("原生凭据标识无效，请重新安全接入".into());
            }
        }
    }
    Ok(())
}

pub fn save_profile(
    db: &Database,
    profile: NativeProfile,
    expected_version: Option<u64>,
) -> Result<NativeProfile, String> {
    NativeProfile::try_from(save_registered_profile(
        db,
        &crate::adapters::Registry::builtins(),
        profile.into(),
        expected_version,
    )?)
}

pub fn save_registered_profile(
    db: &Database,
    registry: &crate::adapters::Registry,
    mut profile: RegisteredProfile,
    expected_version: Option<u64>,
) -> Result<RegisteredProfile, String> {
    registry
        .get(&profile.tool)
        .ok_or("未注册的 CLI 适配器，不能保存配置")?;
    if profile.name.trim().is_empty() {
        return Err("请输入配置名称".into());
    }
    if profile.name.chars().count() > 100 {
        return Err("配置名称不能超过 100 个字符".into());
    }
    super::configuration::normalize_legacy(registry, &mut profile, super::adapter::Scope::Global, None)?;
    if profile.editing.is_some() {
        let common = get_registered_common(db, &profile.tool)?;
        let mut roles: std::collections::BTreeSet<_> = profile.files.keys().cloned().collect();
        if profile.inherit_common { if let Some(common) = &common { roles.extend(common.files.keys().cloned()); } }
        let parsed = roles.into_iter().map(|role| Ok((role.clone(), resolve_registered_file(registry, &profile, common.as_ref(), &role)?.contents))).collect::<Result<_, String>>()?;
        super::configuration::validate_documents(registry, &mut profile, &parsed, super::adapter::Scope::Global)?;
    }
    match &profile.authentication {
        ProfileAuthentication::OAuth { account_id } => {
            let account = crate::accounts::get(db, account_id)?;
            if account.tool_id != profile.tool { return Err("账号属于另一个 CLI".into()); }
            if profile.connection.is_some() || !profile.native_credentials.is_empty() { return Err("OAuth 配置不能同时包含 API Key 连接或原生密钥".into()); }
        }
        ProfileAuthentication::ApiKey if profile.connection.is_none() => return Err("API Key 配置需要连接设置".into()),
        _ => (),
    }
    validate_registered_files(registry, &profile.tool, &profile.files)?;
    validate_registered_native_credentials(registry, &profile)?;
    if let Some(connection) = &profile.connection {
        validate_connection(connection)?;
    }
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        if let ProfileAuthentication::OAuth { account_id } = &profile.authentication {
            let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM auth_accounts WHERE id=?1 AND tool=?2)", params![account_id, profile.tool], |row| row.get(0)).map_err(|_| "无法检查账号引用")?;
            if !exists { return Err("账号已删除，请重新选择账号".into()); }
        }
        if profile.id.is_empty() {
            if expected_version.is_some() { return Err("新建配置不能携带旧版本".into()); }
            profile.id = Uuid::new_v4().to_string();
            profile.version = 1;
        } else {
            let old: Option<(String, i64, String)> = tx.query_row("SELECT tool, version, data FROM native_profiles WHERE id = ?1", [&profile.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).optional().map_err(|e| e.to_string())?;
            let (old_tool, current, data) = old.ok_or("命名配置不存在")?;
            let old: RegisteredProfile = serde_json::from_str(&data).map_err(|e| e.to_string())?;
            if old_tool != profile.tool { return Err("不能修改配置所属工具".into()); }
            if Some(current as u64) != expected_version || old.revision != profile.revision { return Err("命名配置已由其他操作修改，请重新读取".into()); }
            profile.version = current as u64 + 1;
        }
        if let Some(port) = registry.get(&profile.tool).and_then(|adapter| adapter.configuration()) {
            let old_profile = if profile.version > 1 {
                let data: String = tx.query_row("SELECT data FROM native_profiles WHERE id=?1", [&profile.id], |row| row.get(0)).map_err(|e| e.to_string())?;
                Some(serde_json::from_str::<RegisteredProfile>(&data).map_err(|e| e.to_string())?)
            } else { None };
            let common_data: Option<String> = tx.query_row("SELECT data FROM common_configs WHERE tool=?1", [&profile.tool], |row| row.get(0)).optional().map_err(|e| e.to_string())?;
            let common: Option<RegisteredCommon> = common_data.as_deref().map(serde_json::from_str).transpose().map_err(|e| e.to_string())?;
            let previous = if let Some(mut old) = old_profile {
                // A newly selected common source is trusted DB data as well.
                old.inherit_common = profile.inherit_common;
                Some(if old.inherit_common && common.is_some() {
                    super::configuration::effective_documents(registry, &old, common.as_ref())?
                } else { super::configuration::documents(registry, &old)? })
            } else if profile.inherit_common && common.is_some() {
                let old = RegisteredProfile { files: BTreeMap::new(), ..profile.clone() };
                Some(super::configuration::effective_documents(registry, &old, common.as_ref())?)
            } else { None };
            let next = if profile.inherit_common && common.is_some() {
                super::configuration::effective_documents(registry, &profile, common.as_ref())?
            } else { super::configuration::documents(registry, &profile)? };
            let issues = port.validate_changes(previous.as_ref(), &next, profile.editing.as_ref().ok_or("缺少编辑版本")?, super::adapter::Scope::Global);
            if !issues.is_empty() { return Err(serde_json::to_string(&issues).map_err(|e| e.to_string())?); }
        }
        profile.revision = Uuid::new_v4().to_string();
        let json = serde_json::to_string(&profile).map_err(|e| e.to_string())?;
        tx.execute("INSERT INTO native_profiles (id, tool, version, data) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET version = excluded.version, data = excluded.data", params![profile.id, profile.tool, profile.version as i64, json]).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(profile)
    })
}

pub fn valid_connection_secret_ref(id: &str) -> bool {
    id.strip_prefix("connection-")
        .is_some_and(|uuid| Uuid::parse_str(uuid).is_ok())
}

#[derive(Debug, Default)]
pub(crate) struct DeletedProfileCleanup {
    pub(crate) credential_refs: BTreeSet<String>,
    pub(crate) removed_bindings: Vec<(String, String)>,
}

pub fn delete_profile(db: &Database, id: &str, expected_version: u64, expected_revision: &str) -> Result<(), String> {
    delete_registered_profile(
        db,
        &crate::adapters::Registry::builtins(),
        id,
        expected_version,
        expected_revision,
    )
}

pub fn delete_registered_profile(
    db: &Database,
    registry: &crate::adapters::Registry,
    id: &str,
    expected_version: u64,
    expected_revision: &str,
) -> Result<(), String> {
    delete_registered_profile_with_cleanup(db, registry, id, expected_version, expected_revision)
        .map(|_| ())
}

pub(crate) fn delete_profile_with_cleanup(
    db: &Database,
    id: &str,
    expected_version: u64,
    expected_revision: &str,
) -> Result<DeletedProfileCleanup, String> {
    delete_registered_profile_with_cleanup(
        db,
        &crate::adapters::Registry::builtins(),
        id,
        expected_version,
        expected_revision,
    )
}

pub(crate) fn delete_registered_profile_with_cleanup(
    db: &Database,
    registry: &crate::adapters::Registry,
    id: &str,
    expected_version: u64,
    expected_revision: &str,
) -> Result<DeletedProfileCleanup, String> {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let data: Option<String> = tx
            .query_row(
                "SELECT data FROM native_profiles WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let data = data.ok_or("配置不存在或版本已变化")?;
        let profile: RegisteredProfile = serde_json::from_str(&data).map_err(|e| e.to_string())?;
        if registry.get(&profile.tool).is_none() {
            return Err("未注册的 CLI 适配器，只能只读保留原资料".into());
        }
        if profile.revision != expected_revision {
            return Err("配置不存在或版本已变化，请重新读取".into());
        }
        let changed = tx
            .execute(
                "DELETE FROM native_profiles WHERE id = ?1 AND version = ?2",
                params![id, expected_version as i64],
            )
            .map_err(|e| e.to_string())?;
        if changed == 0 {
            return Err("配置不存在或版本已变化".into());
        }
        let mut cleanup = DeletedProfileCleanup {
            credential_refs: credential_refs(&profile),
            removed_bindings: Vec::new(),
        };
        {
            let mut statement = tx
                .prepare("SELECT tool, scope_key, applied_profile FROM applied_bindings WHERE profile_id = ?1")
                .map_err(|e| e.to_string())?;
            let rows = statement
                .query_map([id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (tool, scope_key, applied_profile) = row.map_err(|e| e.to_string())?;
                cleanup.removed_bindings.push((tool, scope_key));
                if let Some(snapshot) = applied_profile.as_deref().and_then(|text| {
                    serde_json::from_str::<super::apply::AppliedProfileSnapshot>(text).ok()
                }) {
                    cleanup
                        .credential_refs
                        .extend(credential_refs(&snapshot.source_profile));
                    cleanup
                        .credential_refs
                        .extend(credential_refs(&snapshot.runtime_profile));
                }
            }
        }
        tx.execute("DELETE FROM applied_bindings WHERE profile_id = ?1", [id])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM project_tool_selections WHERE profile_id = ?1",
            [id],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(cleanup)
    })
}

pub fn get_common(db: &Database, tool: CliId) -> Result<Option<CommonConfig>, String> {
    get_registered_common(db, tool.stable_id())?
        .map(CommonConfig::try_from)
        .transpose()
}

pub fn get_registered_common(
    db: &Database,
    tool: &str,
) -> Result<Option<RegisteredCommon>, String> {
    db.with_read_connection(|conn| {
        let json: Option<String> = conn
            .query_row(
                "SELECT data FROM common_configs WHERE tool = ?1",
                [tool],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        json.map(|text| {
            serde_json::from_str(&text).map_err(|e| format!("通用配置格式无法识别：{e}"))
        })
        .transpose()
    })
}

pub fn save_common(
    db: &Database,
    common: CommonConfig,
    expected_version: Option<u64>,
) -> Result<CommonConfig, String> {
    CommonConfig::try_from(save_registered_common(
        db,
        &crate::adapters::Registry::builtins(),
        common.into(),
        expected_version,
    )?)
}

pub fn save_registered_common(
    db: &Database,
    registry: &crate::adapters::Registry,
    mut common: RegisteredCommon,
    expected_version: Option<u64>,
) -> Result<RegisteredCommon, String> {
    super::workspace::validate_common(registry, &common)?;
    if let Some(port) = registry.get(&common.tool).and_then(|adapter| adapter.configuration()) {
        let adapter = registry.get(&common.tool).unwrap();
        let parsed = common.files.iter().map(|(role, text)| Ok((role.clone(), format::parse(adapter.file_kind(role)?, text)?))).collect::<Result<_, String>>()?;
        let issues = port.validate(&parsed, &Default::default(), super::adapter::Scope::Global);
        if !issues.is_empty() { return Err(serde_json::to_string(&issues).map_err(|error| error.to_string())?); }
    }
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let data: Option<String> = tx.query_row("SELECT data FROM common_configs WHERE tool = ?1", [&common.tool], |row| row.get(0)).optional().map_err(|e| e.to_string())?;
        let stored = data.as_deref().map(serde_json::from_str::<RegisteredCommon>).transpose().map_err(|e| e.to_string())?;
        // Readers return the JSON document. The version column is only a cache and can lag that document.
        if stored.as_ref().map(|value| value.version) != expected_version || stored.as_ref().map(|value| value.revision.as_str()).unwrap_or("") != common.revision {
            return Err("通用配置已由其他操作修改，请重新读取".into());
        }
        if let Some(port) = registry.get(&common.tool).and_then(|adapter| adapter.configuration()) {
            let adapter = registry.get(&common.tool).unwrap();
            let parse = |files: &BTreeMap<String, String>| files.iter().map(|(role, text)| Ok((role.clone(), format::parse(adapter.file_kind(role)?, text)?))).collect::<Result<_, String>>();
            let previous = stored.as_ref().map(|old| parse(&old.files)).transpose()?;
            let next = parse(&common.files)?;
            let issues = port.validate_changes(previous.as_ref(), &next, &Default::default(), super::adapter::Scope::Global);
            if !issues.is_empty() { return Err(serde_json::to_string(&issues).map_err(|e| e.to_string())?); }
        }
        common.version = stored.as_ref().map_or(1, |value| value.version + 1);
        common.revision = Uuid::new_v4().to_string();
        let json = serde_json::to_string(&common).map_err(|e| e.to_string())?;
        tx.execute("INSERT INTO common_configs (tool, version, data) VALUES (?1, ?2, ?3) ON CONFLICT(tool) DO UPDATE SET version = excluded.version, data = excluded.data", params![common.tool, common.version as i64, json]).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(common)
    })
}

/// Incoming Common changes retain native files and invalidate only inheriting bindings.
pub(crate) fn invalidate_common_bindings(conn: &rusqlite::Connection, tool: &str) -> Result<(), String> {
    let mut statement = conn.prepare("SELECT id,data FROM native_profiles WHERE tool=?1").map_err(|e| e.to_string())?;
    let rows = statement.query_map([tool], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))).map_err(|e| e.to_string())?;
    for row in rows {
        let (id, data) = row.map_err(|e| e.to_string())?;
        let profile: RegisteredProfile = serde_json::from_str(&data).map_err(|e| e.to_string())?;
        if profile.inherit_common {
            conn.execute("UPDATE applied_bindings SET profile_version=-1 WHERE profile_id=?1", [id]).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(tool: CliId, name: &str) -> NativeProfile {
        NativeProfile {
            editing: None,
            revision: String::new(),
            id: String::new(),
            tool,
            name: name.into(),
            version: 0,
            inherit_common: false,
            files: BTreeMap::new(),
            suppressed: BTreeMap::new(),
            connection: None,
            authentication: crate::native::profile::ProfileAuthentication::Native,
            native_credentials: BTreeMap::new(),
        }
    }

    #[test]
    fn independent_named_profiles_and_optimistic_versions_survive_restart() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("app.db");
        let (codex_id, claude_id);
        {
            let db = Database::open(&path).unwrap();
            let codex = save_profile(&db, profile(CliId::Codex, "工作"), None).unwrap();
            let claude = save_profile(&db, profile(CliId::ClaudeCode, "工作"), None).unwrap();
            codex_id = codex.id.clone();
            claude_id = claude.id.clone();
            assert!(save_profile(&db, codex.clone(), None).is_err());
            let mut second = codex;
            second.name = "个人".into();
            save_profile(&db, second, Some(1)).unwrap();
        }
        let db = Database::open(&path).unwrap();
        assert_eq!(get_profile(&db, &codex_id).unwrap().version, 2);
        assert_eq!(
            get_profile(&db, &claude_id).unwrap().tool,
            CliId::ClaudeCode
        );
        assert_eq!(list_profiles(&db, CliId::Codex).unwrap().len(), 1);
    }

    #[test]
    fn deleting_active_profile_checks_version_detaches_bindings_and_keeps_native_files() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let native_file = temp.path().join("native-settings.toml");
        let native_content = "model = \"gpt-5\"\n";
        std::fs::write(&native_file, native_content).unwrap();

        let saved = save_profile(&db, profile(CliId::Codex, "工作"), None).unwrap();
        let other_tool = save_profile(&db, profile(CliId::ClaudeCode, "保留"), None).unwrap();
        let project_path = temp.path().join("repo");
        std::fs::create_dir_all(&project_path).unwrap();
        let project_scope = format!("project:{}", project_path.display());

        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO projects (id, name, path, preferred_tool, last_opened) VALUES ('proj-1', 'Repo', ?1, 'codex', 1)",
                [project_path.to_string_lossy().as_ref()],
            )
            .map_err(|error| error.to_string())?;
            for scope_key in ["global", "context:default:global", "context:acct-1:global", project_scope.as_str()] {
                conn.execute(
                    "INSERT INTO applied_bindings (scope_key, tool, profile_id, profile_version, managed, context_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![scope_key, "codex", saved.id, saved.version as i64, "{}", if scope_key.contains("acct-1") { Some("acct-1") } else { None }],
                )
                .map_err(|error| error.to_string())?;
            }
            conn.execute(
                "INSERT INTO applied_bindings (scope_key, tool, profile_id, profile_version, managed) VALUES ('global', 'claude_code', ?1, ?2, '{}')",
                params![other_tool.id, other_tool.version as i64],
            )
            .map_err(|error| error.to_string())?;
            conn.execute(
                "INSERT INTO project_tool_selections (project_id, tool, profile_id) VALUES ('proj-1', 'codex', ?1)",
                [&saved.id],
            )
            .map_err(|error| error.to_string())?;
            conn.execute(
                "INSERT INTO project_tool_selections (project_id, tool, profile_id) VALUES ('proj-1', 'claude_code', ?1)",
                [&other_tool.id],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();

        // Stale version and stale revision must still fail without touching profile or bindings.
        assert!(delete_profile(&db, &saved.id, saved.version + 1, &saved.revision)
            .unwrap_err()
            .contains("版本已变化"));
        assert!(delete_profile(&db, &saved.id, saved.version, "stale-revision")
            .unwrap_err()
            .contains("版本已变化"));
        assert_eq!(get_profile(&db, &saved.id).unwrap().version, saved.version);
        let bindings_before: i64 = db
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM applied_bindings WHERE profile_id = ?1",
                    [&saved.id],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert_eq!(bindings_before, 4);

        // Deleting the active sole profile succeeds and detaches all bindings and project selections.
        let cleanup = delete_profile_with_cleanup(&db, &saved.id, saved.version, &saved.revision).unwrap();
        assert_eq!(cleanup.removed_bindings.len(), 4);
        assert!(get_profile(&db, &saved.id).is_err());
        assert!(list_profiles(&db, CliId::Codex).unwrap().is_empty());

        let (remaining_codex_bindings, remaining_other_bindings, remaining_codex_selections, remaining_other_selections): (i64, i64, i64, i64) = db
            .with_connection(|conn| {
                Ok((
                    conn.query_row(
                        "SELECT COUNT(*) FROM applied_bindings WHERE profile_id = ?1",
                        [&saved.id],
                        |row| row.get(0),
                    )
                    .map_err(|error| error.to_string())?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM applied_bindings WHERE profile_id = ?1",
                        [&other_tool.id],
                        |row| row.get(0),
                    )
                    .map_err(|error| error.to_string())?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM project_tool_selections WHERE profile_id = ?1",
                        [&saved.id],
                        |row| row.get(0),
                    )
                    .map_err(|error| error.to_string())?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM project_tool_selections WHERE profile_id = ?1",
                        [&other_tool.id],
                        |row| row.get(0),
                    )
                    .map_err(|error| error.to_string())?,
                ))
            })
            .unwrap();
        assert_eq!(remaining_codex_bindings, 0);
        assert_eq!(remaining_other_bindings, 1);
        assert_eq!(remaining_codex_selections, 0);
        assert_eq!(remaining_other_selections, 1);
        assert_eq!(std::fs::read_to_string(&native_file).unwrap(), native_content);
    }

    #[test]
    fn deleting_active_profile_cleans_unreferenced_credentials_and_preserves_siblings() {
        use std::sync::Mutex;
        use crate::credentials::CredentialStore;

        #[derive(Default)]
        struct MemoryStore(Mutex<BTreeMap<String, String>>);
        impl CredentialStore for MemoryStore {
            fn put(&self, id: &str, value: &str) -> Result<(), String> {
                self.0.lock().unwrap().insert(id.into(), value.into());
                Ok(())
            }
            fn get(&self, id: &str) -> Result<String, String> {
                self.0.lock().unwrap().get(id).cloned().ok_or_else(|| "missing".into())
            }
            fn delete(&self, id: &str) -> Result<(), String> {
                self.0.lock().unwrap().remove(id);
                Ok(())
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let store = MemoryStore::default();
        let exclusive_current = format!("connection-{}", Uuid::new_v4());
        let exclusive_applied = format!("connection-{}", Uuid::new_v4());
        let shared_ref = format!("connection-{}", Uuid::new_v4());
        store.put(&exclusive_current, "sk-current").unwrap();
        store.put(&exclusive_applied, "sk-applied").unwrap();
        store.put(&shared_ref, "sk-shared").unwrap();

        let mut active = profile(CliId::Codex, "当前配置");
        active.authentication = ProfileAuthentication::ApiKey;
        active.connection = Some(Connection {
            provider_id: "demo".into(),
            interface_format: "openai_responses".into(),
            base_url: "https://api.example.com/v1".into(),
            model: "gpt-5".into(),
            secret_ref: Some(exclusive_current.clone()),
            auth_env_var: None,
            model_records: Vec::new(),
        });
        let active = save_profile(&db, active, None).unwrap();

        let mut sibling = profile(CliId::Codex, "备用配置");
        sibling.authentication = ProfileAuthentication::ApiKey;
        sibling.connection = Some(Connection {
            provider_id: "demo".into(),
            interface_format: "openai_responses".into(),
            base_url: "https://api.example.com/v1".into(),
            model: "gpt-5".into(),
            secret_ref: Some(shared_ref.clone()),
            auth_env_var: None,
            model_records: Vec::new(),
        });
        let sibling = save_profile(&db, sibling, None).unwrap();

        // Simulate an applied binding whose snapshot still references both an older exclusive ref and a shared ref.
        let mut applied_source = RegisteredProfile::from(active.clone());
        applied_source.connection.as_mut().unwrap().secret_ref = Some(exclusive_applied.clone());
        let mut applied_runtime = RegisteredProfile::from(active.clone());
        applied_runtime.connection.as_mut().unwrap().secret_ref = Some(shared_ref.clone());
        let snapshot = super::super::apply::AppliedProfileSnapshot {
            source_profile: applied_source,
            runtime_profile: applied_runtime,
            model_summary: None,
        };
        let snapshot_json = serde_json::to_string(&snapshot).unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO applied_bindings (scope_key, tool, profile_id, profile_version, managed, applied_profile) VALUES ('global', 'codex', ?1, ?2, '{}', ?3)",
                params![active.id, active.version as i64, snapshot_json],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();

        let deleted = delete_profile_with_cleanup(&db, &active.id, active.version, &active.revision).unwrap();
        assert!(deleted.credential_refs.contains(&exclusive_current));
        assert!(deleted.credential_refs.contains(&exclusive_applied));
        assert!(deleted.credential_refs.contains(&shared_ref));

        for secret_ref in &deleted.credential_refs {
            crate::native::workspace::cleanup_unreferenced_credential(&db, &store, secret_ref).unwrap();
        }
        assert!(store.get(&exclusive_current).is_err());
        assert!(store.get(&exclusive_applied).is_err());
        assert_eq!(store.get(&shared_ref).unwrap(), "sk-shared");

        let remaining = list_profiles(&db, CliId::Codex).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, sibling.id);
        assert!(super::super::apply::get_binding(&db, CliId::Codex, "global").unwrap().is_none());
    }

    #[test]
    fn deleting_active_profile_clears_matching_sync_blockers_only() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let active = save_profile(&db, profile(CliId::Codex, "当前配置"), None).unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO applied_bindings (scope_key, tool, profile_id, profile_version, managed) VALUES ('global', 'codex', ?1, ?2, '{}')",
                params![active.id, active.version as i64],
            )
            .map_err(|error| error.to_string())?;
            let blockers = serde_json::json!([
                {
                    "key": format!("profile:{}", active.id),
                    "label": "codex 配置",
                    "action": "retry",
                    "detail": "stale profile blocker"
                },
                {
                    "key": "binding:keep-unrelated",
                    "label": "other",
                    "action": "retry",
                    "detail": "unrelated blocker"
                }
            ]);
            conn.execute(
                "INSERT INTO app_settings (key, value) VALUES ('sync_blockers', ?1)",
                [blockers.to_string()],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })
        .unwrap();

        let deleted = delete_profile_with_cleanup(&db, &active.id, active.version, &active.revision).unwrap();
        crate::portable::clear_deleted_profile_blockers(&db, &active.id, &deleted.removed_bindings).unwrap();
        let remaining = crate::portable::load_blockers(&db).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].key, "binding:keep-unrelated");
    }

    #[test]
    fn common_inheritance_preserves_explicit_overrides() {
        let mut named = profile(CliId::Codex, "test");
        named.inherit_common = true;
        named.files.insert(
            "settings".into(),
            "model = \"own\"\nsuppress_unstable_features_warning = false\n".into(),
        );
        let common = CommonConfig {
            revision: String::new(), tool: CliId::Codex, version: 1, files: BTreeMap::from([("settings".into(), "model = \"base\"\nservice_tier = \"default\"\nsuppress_unstable_features_warning = true\n".into())]) };
        let effective = resolve_file(&named, Some(&common), "settings").unwrap();
        assert_eq!(effective.contents["model"], "own");
        assert_eq!(effective.contents["service_tier"], "default");
        assert_eq!(
            effective.contents["suppress_unstable_features_warning"],
            false
        );
    }

    #[test]
    fn profile_database_refuses_literal_native_api_keys() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let mut item = profile(CliId::Pi, "secret test");
        item.files.insert(
            "models".into(),
            r#"{"providers":{"mine":{"apiKey":"sk-private-value"}}}"#.into(),
        );
        assert!(save_profile(&db, item.clone(), None)
            .unwrap_err()
            .contains("明文密钥"));
        assert!(list_profiles(&db, CliId::Pi).unwrap().is_empty());
        item.files.insert(
            "models".into(),
            r#"{"providers":{"mine":{"apiKey":"MY_KEY"}}}"#.into(),
        );
        assert!(save_profile(&db, item.clone(), None).is_err());
        assert!(list_profiles(&db, CliId::Pi).unwrap().is_empty());
        for reference in ["$MY_KEY", "${MY_KEY}"] {
            item.files.insert(
                "models".into(),
                format!(r#"{{"providers":{{"mine":{{"apiKey":"{reference}"}}}}}}"#),
            );
            let saved = save_profile(&db, item.clone(), None).unwrap();
            assert!(saved.files["models"].contains(reference));
            delete_profile(&db, &saved.id, saved.version, &saved.revision).unwrap();
        }
        assert_eq!(env_ref_name("MY_KEY"), None);
    }

    #[test]
    fn unsafe_connection_url_does_not_enter_native_profile() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("app.db")).unwrap();
        let mut item = profile(CliId::Codex, "URL test");
        item.connection = Some(Connection {
            provider_id: "demo".into(),
            interface_format: "openai_responses".into(),
            base_url: "http://remote.example/v1?token=private".into(),
            model: "m".into(),
            secret_ref: None,
            auth_env_var: None,
            model_records: Vec::new(),
        });
        assert!(save_profile(&db, item, None).is_err());
        assert!(list_profiles(&db, CliId::Codex).unwrap().is_empty());
    }
}
