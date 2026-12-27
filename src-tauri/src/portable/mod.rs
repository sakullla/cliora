pub use cliora_core::portable_crypto as crypto;
pub mod sync;
mod paths;
mod organization;
mod resources;
mod resource_names;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::library::LibraryItem;
use crate::adapters::Registry;
use crate::native::format::{self, FileKind};
use crate::native::profile::{RegisteredCommon, RegisteredProfile};
use crate::resources::mcp::McpDefinition;

pub(crate) const SNAPSHOT_VERSION: u32 = 6;
const MAX_ENTITIES: usize = 10_000;

pub(crate) fn dependency_order(key: &str) -> u8 {
    match key.split_once(':').map(|(kind, _)| kind) {
        Some("preferences") => 0,
        Some("project") => 1,
        Some("repository") => 2,
        Some("workspace") => 3,
        Some("account") => 4,
        Some("common") => 5,
        Some("profile") => 6,
        Some("mcp" | "skill" | "library" | "acp_preset") => 7,
        Some("binding") => 8,
        Some("deployment") => 9,
        _ => 10,
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortablePreferences {
    pub managed_tools: Vec<String>,
    pub theme: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tool_icons: BTreeMap<String, String>,
    /// Schema 3. Older packages omit it and must not wipe a saved language.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableProfile {
    pub profile: RegisteredProfile,
    pub connection_secret: Option<String>,
    pub native_secrets: BTreeMap<String, BTreeMap<String, String>>,
    pub pending_fields: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableProject {
    pub id: String,
    pub name: String,
    /// Absent on schema 1 and 2. Schema 3 keeps the source path text even when
    /// that directory is not on this machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub model_overrides: BTreeMap<String, String>,
}

/// Auth file bytes copied from `NativeContext.auth_files`. Paths are not a
/// catalog of CLI ids; the receiver asks the account adapter for local paths.
/// `relative` keeps the file's place under that account root when several
/// adapter paths share one file name.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableAuthFile {
    pub context_id: String,
    pub name: String,
    /// Empty for a package that only knows the file name.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub relative: String,
    pub contents: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableAccount {
    pub account: crate::accounts::AuthAccount,
    pub auth_files: Vec<PortableAuthFile>,
}

/// Which saved profile is active. Local apply bookkeeping stays out of the digest.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableBinding {
    pub scope_key: String,
    pub tool: String,
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreBlocker {
    pub key: String,
    pub label: String,
    pub action: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_path: Option<String>,
}

const MISSING_DIRECTORY_MARK: &str = "目录不存在：";

fn missing_directory(detail: &str) -> Option<&str> {
    let path = detail.split_once(MISSING_DIRECTORY_MARK)?.1.trim();
    if path.is_empty() { None } else { Some(path) }
}

impl RestoreBlocker {
    pub(crate) fn plain(
        key: impl Into<String>,
        label: impl Into<String>,
        action: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        let detail = detail.into();
        let selected_path = selected_directory(&detail).map(str::to_owned);
        let missing_path = if selected_path.is_none() {
            missing_directory(&detail).map(str::to_owned)
        } else {
            None
        };
        let code = if selected_path.is_some() {
            Some("selected_directory_write_failed".into())
        } else if missing_path.is_some() {
            Some("missing_directory".into())
        } else {
            None
        };
        Self {
            key: key.into(),
            label: label.into(),
            action: action.into(),
            detail,
            code,
            missing_path,
            selected_path,
        }
    }

    pub(crate) fn missing_dir(
        key: impl Into<String>,
        label: impl Into<String>,
        action: impl Into<String>,
        path: impl Into<String>,
    ) -> Self {
        let path = path.into();
        let detail = format!("{MISSING_DIRECTORY_MARK}{path}");
        Self {
            key: key.into(),
            label: label.into(),
            action: action.into(),
            detail,
            code: Some("missing_directory".into()),
            missing_path: Some(path),
            selected_path: None,
        }
    }

    pub(crate) fn selected_dir_write_failed(
        key: impl Into<String>,
        label: impl Into<String>,
        action: impl Into<String>,
        error: &str,
        selected_path: impl Into<String>,
    ) -> Self {
        let selected_path = selected_path.into();
        let detail = directory_write_detail(error, &selected_path);
        Self {
            key: key.into(),
            label: label.into(),
            action: action.into(),
            detail,
            code: Some("selected_directory_write_failed".into()),
            missing_path: None,
            selected_path: Some(selected_path),
        }
    }

    pub(crate) fn effective_selected_path(&self) -> Option<&str> {
        self.selected_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .or_else(|| selected_directory(&self.detail))
    }

    pub(crate) fn effective_missing_path(&self) -> Option<&str> {
        self.missing_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .or_else(|| missing_directory(&self.detail))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableSkill {
    pub id: String,
    pub name: String,
    pub description: String,
    pub files: BTreeMap<String, String>,
    pub digest: String,
    pub pending_fields: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableMcp {
    pub definition: McpDefinition,
    pub pending_fields: Vec<String>,
}

/// A versioned prompt payload keeps its library key while making scope/tags mandatory.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortablePrompt {
    #[serde(deserialize_with = "strict_library")]
    pub item: LibraryItem,
    pub metadata: crate::prompts::PromptMetadata,
}
fn strict_library<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<LibraryItem, D::Error> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Fields { id:String, kind:crate::library::LibraryKind, title:String, body:String, category:String, project_id:Option<String>, version:u64, updated_at:u64 }
    let value = Fields::deserialize(deserializer)?;
    Ok(LibraryItem { id:value.id, kind:value.kind, title:value.title, body:value.body, category:value.category, project_id:value.project_id, version:value.version, updated_at:value.updated_at })
}
/// Effective scope is not inferred from whether a metadata row happens to exist.
fn prompt_metadata_on(conn:&Connection,item:&LibraryItem)->Result<crate::prompts::PromptMetadata,String>{crate::prompts::effective_metadata(conn,item)}
fn legacy_prompt_metadata(conn:&Connection,item:&LibraryItem)->Result<crate::prompts::PromptMetadata,String>{crate::prompts::legacy_metadata(conn,item)}
fn valid_prompt_metadata(meta:&crate::prompts::PromptMetadata) -> bool {
    let valid_id=|id:&str|!id.is_empty()&&id.len()<=256&&!id.chars().any(char::is_control);
    let scope=match &meta.scope { crate::prompts::PromptScope::Global=>true,crate::prompts::PromptScope::Workspace{workspace_id}=>valid_id(workspace_id),crate::prompts::PromptScope::Repository{repository_id}=>valid_id(repository_id),crate::prompts::PromptScope::Unresolved{legacy_project_id}=>valid_id(legacy_project_id) };
    scope && (crate::prompts::normalize_tags(&meta.tags).is_ok_and(|tags|tags==meta.tags) || {let category=meta.tags.join(",");category.chars().count()<=80&&crate::prompts::legacy_tags(&category)==meta.tags})
}
/// Portable representation of an ACP launch preset. Runtime MCP credentials
/// (`environment`, `headers`) are structurally absent so secrets never enter
/// bundles or WebDAV sync.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableAcpLaunchPreset {
    pub id: String,
    pub name: String,
    pub protocol: crate::acp::ProtocolPreference,
    #[serde(default)]
    pub additional_directories: Vec<String>,
    #[serde(default)]
    pub system_prompt: Option<crate::acp_presets::StrictSystemPromptSpec>,
    #[serde(default)]
    pub mcp_servers: Vec<crate::acp_presets::AcpPresetMcpServer>,
    #[serde(default)]
    pub endpoint_id: Option<String>,
    /// Mode, model and thought level chosen before launch; omitted when empty
    /// so a preset without them keeps its earlier shape.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub initial_settings: Vec<crate::acp::AcpInitialSetting>,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_fields: Vec<String>,
}

impl From<crate::acp_presets::AcpLaunchPreset> for PortableAcpLaunchPreset {
    fn from(preset: crate::acp_presets::AcpLaunchPreset) -> Self {
        let mut pending_fields = Vec::new();
        let additional_directories = preset
            .additional_directories
            .into_iter()
            .enumerate()
            .map(|(index, dir)| {
                let encoded = paths::encode(&dir);
                if looks_absolute(&encoded) && !paths::is_portable(&encoded) {
                    pending_fields.push(format!("预设附加目录 {}", index + 1));
                }
                encoded
            })
            .collect();
        let mcp_servers = preset
            .mcp_servers
            .into_iter()
            .map(|mut server| {
                if server.transport == crate::acp::McpTransportKind::Stdio {
                    server.command = paths::command(&server.command);
                    if looks_absolute(&server.command) && !paths::is_portable(&server.command) {
                        pending_fields.push(format!("预设 MCP「{}」命令本机路径", server.name));
                    }
                    for (index, arg) in server.args.iter_mut().enumerate() {
                        *arg = paths::encode(arg);
                        if looks_absolute(arg) && !paths::is_portable(arg) {
                            pending_fields.push(format!("预设 MCP「{}」参数 {}", server.name, index + 1));
                        }
                    }
                }
                server
            })
            .collect();
        Self {
            id: preset.id,
            name: preset.name,
            protocol: preset.protocol,
            additional_directories,
            system_prompt: preset.system_prompt.map(Into::into),
            mcp_servers,
            endpoint_id: preset.endpoint_id,
            initial_settings: preset.initial_settings,
            updated_at: preset.updated_at,
            pending_fields,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case", deny_unknown_fields)]
pub enum PortablePayload {
    Preferences(PortablePreferences),
    Profile(Box<PortableProfile>),
    Common(RegisteredCommon),
    Project(PortableProject),
    Library(#[serde(deserialize_with = "strict_library")] LibraryItem),
    Prompt(PortablePrompt),
    Repository(organization::PortableRepository),
    Workspace(organization::PortableWorkspace),
    Mcp(PortableMcp),
    Skill(PortableSkill),
    Account(Box<PortableAccount>),
    Binding(PortableBinding),
    Deployment(resources::PortableDeployment),
    AcpPreset(PortableAcpLaunchPreset),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableEntity {
    pub id: String,
    pub payload: PortablePayload,
}

impl PortableEntity {
    pub fn kind(&self) -> &'static str {
        match &self.payload {
            PortablePayload::Preferences(_) => "preferences",
            PortablePayload::Profile(_) => "profile",
            PortablePayload::Common(_) => "common",
            PortablePayload::Project(_) => "project",
            PortablePayload::Library(_) | PortablePayload::Prompt(_) => "library",
            PortablePayload::Repository(_) => "repository",
            PortablePayload::Workspace(_) => "workspace",
            PortablePayload::Mcp(_) => "mcp",
            PortablePayload::Skill(_) => "skill",
            PortablePayload::Account(_) => "account",
            PortablePayload::Binding(_) => "binding",
            PortablePayload::Deployment(_) => "deployment",
            PortablePayload::AcpPreset(_) => "acp_preset",
        }
    }
    pub fn key(&self) -> String {
        format!("{}:{}", self.kind(), self.id)
    }
    pub fn digest(&self) -> Result<String, String> {
        let mut normalized = self.clone();
        match &mut normalized.payload {
            PortablePayload::Profile(value) => {
                value.pending_fields.clear();
                value.profile.revision.clear();
            }
            // Scope metadata is authoritative. A receiver cannot keep an orphaned
            // legacy project FK, but retaining it in the incoming bytes must not break idempotence.
            PortablePayload::Prompt(value) => value.item.project_id = None,
            PortablePayload::Common(value) => value.revision.clear(),
            PortablePayload::Mcp(value) => value.pending_fields.clear(),
            PortablePayload::Skill(value) => value.pending_fields.clear(),
            PortablePayload::AcpPreset(value) => value.pending_fields.clear(),
            PortablePayload::Account(value) => {
                normalize_account_digest(&mut value.account);
                // The directory is restored with the file, but it is not a second version of the login.
                for file in &mut value.auth_files {
                    file.relative.clear();
                }
            }
            _ => {}
        }
        let bytes = serde_json::to_vec(&normalized).map_err(|_| "无法核对迁移资料".to_string())?;
        Ok(crate::hex_lower(&Sha256::digest(bytes)))
    }
    pub fn label(&self) -> String {
        match &self.payload {
            PortablePayload::Preferences(_) => "管理偏好".into(),
            PortablePayload::Profile(value) => value.profile.name.clone(),
            PortablePayload::Common(value) => format!("{} 通用配置", value.tool),
            PortablePayload::Project(value) => value.name.clone(),
            PortablePayload::Library(value) => value.title.clone(),
            PortablePayload::Prompt(value) => value.item.title.clone(),
            PortablePayload::Repository(value) => value.name.clone(),
            PortablePayload::Workspace(value) => value.name.clone(),
            PortablePayload::Mcp(value) => value.definition.name.clone(),
            PortablePayload::Skill(value) => value.name.clone(),
            PortablePayload::Account(value) => value.account.label.clone(),
            PortablePayload::Binding(value) => format!("{} 活动配置", value.tool),
            PortablePayload::Deployment(value) => format!("{} · {} 启用状态", value.tool, value.resource_kind),
            PortablePayload::AcpPreset(value) => value.name.clone(),
        }
    }
    pub fn pending_fields(&self) -> Vec<String> {
        match &self.payload {
            PortablePayload::Profile(value) => value.pending_fields.clone(),
            PortablePayload::Project(value) if !value.path.as_deref().is_some_and(|path| paths::decode(path).is_ok_and(|path| Path::new(&path).is_dir())) => {
                vec!["项目本机目录".into()]
            }
            PortablePayload::Prompt(value) => match &value.metadata.scope {
                crate::prompts::PromptScope::Unresolved { legacy_project_id } => vec![format!("提示词原范围待关联：{legacy_project_id}")],
                _ => Vec::new(),
            },
            PortablePayload::Workspace(_) => vec!["工作位置按来源主机保存为提示；打开前需复核本机 Git，原共享清单需重新关联".into()],
            PortablePayload::Mcp(value) => value.pending_fields.clone(),
            PortablePayload::Skill(value) => value.pending_fields.clone(),
            PortablePayload::AcpPreset(value) => value.pending_fields.clone(),
            PortablePayload::Account(value) if value.account.context.is_none() && value.account.state == crate::accounts::AccountState::SignedIn => {
                vec!["登录材料需要在本机重新登录".into()]
            }
            _ => Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableSnapshot {
    pub schema_version: u32,
    pub entities: Vec<PortableEntity>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportItem {
    pub key: String,
    pub kind: String,
    pub tool_id: Option<String>,
    pub label: String,
    pub status: &'static str,
    pub pending_fields: Vec<String>,
    pub local_preview: Option<String>,
    pub incoming_preview: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub preview_id: String,
    pub items: Vec<ImportItem>,
    pub pending_projects: usize,
}

#[derive(Clone)]
pub struct ImportDraft {
    pub id: String,
    pub snapshot: PortableSnapshot,
    pub baseline: BTreeMap<String, Option<String>>,
    /// Same-name/aliased rows observed by the preview, checked again under the write transaction.
    pub name_baseline: BTreeMap<String, (String, String)>,
    pub items: Vec<ImportItem>,
}

fn looks_absolute(value: &str) -> bool {
    let bytes = value.as_bytes();
    Path::new(value).is_absolute()
        || value.starts_with("~/")
        || value.starts_with("~\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

fn unsafe_field(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    [
        "token",
        "secret",
        "password",
        "cookie",
        "credential",
        "auth",
        "apikey",
        "api_key",
        "session",
        "notify",
        "path",
        "directory",
        "cwd",
        "cache",
        "logfile",
        "command",
    ]
    .iter()
    .any(|fragment| key.contains(fragment))
}

fn scrub_value(value: Value, path: &str, pending: &mut Vec<String>, adapter: Option<&dyn crate::adapters::CliAdapter>, native_path: &[String]) -> Option<Value> {
    match value {
        Value::Object(object) => {
            let mut clean = serde_json::Map::new();
            for (key, value) in object {
                let location = format!("{path}.{key}");
                let mut field_path = native_path.to_vec();
                field_path.push(key.clone());
                let semantic = adapter.map_or(Default::default(), |adapter| adapter.portable_field_kind(&field_path));
                use crate::adapters::configuration::PortableFieldKind;
                let exact_secret = matches!(key.to_ascii_lowercase().as_str(), "token" | "api_key" | "apikey" | "password" | "secret" | "authorization" | "cookie" | "credential" | "access_token" | "refresh_token");
                let public_reference = semantic == PortableFieldKind::CredentialReference
                    && adapter.and_then(|adapter| adapter.configuration()).is_some_and(|port| port.portable_reference_valid(&field_path, &value));
                if (semantic == PortableFieldKind::CredentialReference && !public_reference)
                    || (exact_secret && !public_reference)
                    || matches!(semantic, PortableFieldKind::Credential | PortableFieldKind::Local)
                    || (!public_reference && semantic != PortableFieldKind::Parameter && unsafe_field(&key)) {
                    pending.push(location);
                    continue;
                }
                if let Some(value) = scrub_value(value, &location, pending, adapter, &field_path) {
                    clean.insert(key, value);
                }
            }
            Some(Value::Object(clean))
        }
        Value::Array(items) => Some(Value::Array(
            items
                .into_iter()
                .enumerate()
                .filter_map(|(index, item)| scrub_value(item, &format!("{path}[{index}]"), pending, adapter, &native_path.iter().cloned().chain([index.to_string()]).collect::<Vec<_>>()))
                .collect(),
        )),
        Value::String(text) if looks_absolute(&text) => {
            let portable = paths::encode(&text);
            if paths::is_portable(&portable) { Some(Value::String(portable)) } else {
                pending.push(path.into());
                None
            }
        }
        Value::Null => None,
        other => Some(other),
    }
}

fn portable_files(
    registry: &Registry,
    tool: &str,
    files: &BTreeMap<String, String>,
) -> Result<(BTreeMap<String, String>, Vec<String>), String> {
    let mut result = BTreeMap::new();
    let mut pending = Vec::new();
    let Some(adapter) = registry.get(tool) else {
        if !files.is_empty() {
            pending.push("未知适配器的原生字段".into());
        }
        return Ok((result, pending));
    };
    for (role, text) in files {
        let allowed = adapter.portable_root_fields(role);
        if allowed.is_empty() {
            continue;
        }
        let kind = adapter.file_kind(role)?;
        let parsed = format::parse(kind, text)?;
        let mut clean = serde_json::Map::new();
        if let Some(object) = parsed.as_object() {
            for (key, value) in object {
                if !allowed.contains(&key.as_str())
                    && (unsafe_field(key)
                        || value.to_string().contains(":\\\\")
                        || value.to_string().contains(":/"))
                {
                    pending.push(format!("{role}.{key}"));
                }
            }
            for key in allowed {
                if let Some(value) = object.get(*key).cloned() {
                    if let Some(value) = scrub_value(value, &format!("{role}.{key}"), &mut pending, Some(adapter), &[role.clone(), (*key).into()])
                    {
                        clean.insert((*key).into(), value);
                    }
                }
            }
        }
        if clean.is_empty() {
            continue;
        }
        let clean = Value::Object(clean);
        let rendered = match kind {
            FileKind::Toml => toml::to_string_pretty(&clean)
                .map_err(|_| "无法整理可迁移 TOML 字段".to_string())?,
            FileKind::Json | FileKind::Jsonc => serde_json::to_string_pretty(&clean)
                .map_err(|_| "无法整理可迁移 JSON 字段".to_string())?,
            FileKind::Yaml => serde_yaml::to_string(&clean)
                .map_err(|_| "无法整理可迁移 YAML 字段".to_string())?,
        };
        result.insert(role.clone(), rendered);
    }
    pending.sort();
    pending.dedup();
    Ok((result, pending))
}

fn references_in_text(text: &str) -> bool {
    text.split_whitespace().any(|part| {
        looks_absolute(
            part.trim_matches(|ch: char| matches!(ch, '\'' | '"' | '(' | ')' | ',' | ';')),
        )
    })
}

fn localize_entity(registry: &Registry, entity: &mut PortableEntity) -> Result<(), String> {
    fn files(registry: &Registry, tool: &str, files: &mut BTreeMap<String, String>) -> Result<(), String> {
        let Some(adapter) = registry.get(tool) else { return Ok(()) };
        for (role, text) in files {
            if !text.contains("cliora-home:/") { continue; }
            let kind = adapter.file_kind(role)?;
            let mut value = format::parse(kind, text)?;
            paths::decode_value(&mut value)?;
            *text = match kind {
                FileKind::Toml => toml::to_string_pretty(&value).map_err(|_| "无法转换迁移 TOML 路径")?,
                FileKind::Json | FileKind::Jsonc => serde_json::to_string_pretty(&value).map_err(|_| "无法转换迁移 JSON 路径")?,
                FileKind::Yaml => serde_yaml::to_string(&value).map_err(|_| "无法转换迁移 YAML 路径")?,
            };
        }
        Ok(())
    }
    match &mut entity.payload {
        PortablePayload::Profile(value) => {
            files(registry, &value.profile.tool, &mut value.profile.files)?;
            if let Some(editing) = &mut value.profile.editing {
                let mut json = serde_json::to_value(&editing).map_err(|_| "迁移编辑资料无效")?;
                paths::decode_value(&mut json)?;
                *editing = serde_json::from_value(json).map_err(|_| "迁移编辑资料无效")?;
            }
        }
        PortablePayload::Common(value) => files(registry, &value.tool, &mut value.files)?,
        PortablePayload::Project(value) => value.path = value.path.as_deref().map(paths::decode).transpose()?,
        PortablePayload::Binding(value) => value.scope_key = paths::decode_scope(&value.scope_key)?,
        PortablePayload::Mcp(value) => {
            value.definition.command = paths::decode(&paths::command(&value.definition.command))?;
            if !value.definition.cwd.is_empty() && value.definition.cwd != "<待关联路径>" { value.definition.cwd = paths::decode(&value.definition.cwd)?; }
            for arg in &mut value.definition.args { *arg = paths::decode(arg)?; }
            for value in value.definition.env.values_mut() { *value = paths::decode(value)?; }
        }
        PortablePayload::AcpPreset(value) => {
            for dir in &mut value.additional_directories {
                *dir = paths::decode(dir)?;
            }
            for server in &mut value.mcp_servers {
                if server.transport == crate::acp::McpTransportKind::Stdio {
                    server.command = paths::decode(&paths::command(&server.command))?;
                    for arg in &mut server.args {
                        *arg = paths::decode(arg)?;
                    }
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn valid_skill_files(files: &BTreeMap<String, String>) -> Result<(), String> {
    if files.is_empty() || files.len() > 256 {
        return Err("Skill 文件数量无效".into());
    }
    let mut total = 0usize;
    for (name, contents) in files {
        if name.is_empty()
            || Path::new(name)
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
            || name.contains('\\')
            || name.contains(':')
        {
            return Err("Skill 包含不安全路径".into());
        }
        let bytes = STANDARD
            .decode(contents)
            .map_err(|_| "Skill 资源编码损坏".to_string())?;
        total = total.checked_add(bytes.len()).ok_or("Skill 资源过大")?;
        if total > 12 * 1024 * 1024 {
            return Err("Skill 资源超过 12 MiB".into());
        }
    }
    if !files.contains_key("SKILL.md") {
        return Err("Skill 缺少 SKILL.md".into());
    }
    Ok(())
}

fn read_rows<T>(
    conn: &rusqlite::Connection,
    sql: &str,
    mut row: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>, String> {
    let mut statement = conn.prepare(sql).map_err(|error| error.to_string())?;
    let result = statement
        .query_map([], |entry| row(entry))
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string());
    result
}

struct Collected {
    snapshot: PortableSnapshot,
    blocked_entities: Vec<RestoreBlocker>,
    readable_entity_keys: Vec<String>,
}

enum AccountRead {
    Ready(Box<crate::accounts::AuthAccount>, Vec<PortableAuthFile>),
    Blocked(RestoreBlocker),
}

pub fn collect_snapshot(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
) -> Result<PortableSnapshot, String> {
    Ok(collect_reported(db, store, registry)?.0)
}

/// Snapshot plus entities whose credentials/auth files could not be read.
/// Incomplete profiles/accounts and their bindings are held, never exported as deletions.
fn collect_reported(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
) -> Result<(PortableSnapshot, Vec<RestoreBlocker>), String> {
    clear_orphaned_binding_blockers(db)?;
    // Materialize exact legacy scope/tag mappings before taking the portable read snapshot.
    crate::prompts::export_metadata(db)?;
    // Credentials are read one by one here; a WAL snapshot keeps the writer free meanwhile.
    let collected = db.with_read_connection(|conn| collect_snapshot_on(conn, store, registry))?;
    persist_auth_read_blockers(db, &collected)?;
    Ok((collected.snapshot, collected.blocked_entities))
}

/// An obsolete binding cannot be repaired by retrying a deleted profile. Keep
/// its ownership bookkeeping and the actual native files; do not export the
/// dangling reference or keep presenting it as an unfinished sync write.
fn clear_orphaned_binding_blockers(db: &Database) -> Result<(), String> {
    let orphaned: BTreeSet<_> = db.with_connection(|conn| {
        read_rows(conn,
            "SELECT b.tool,b.scope_key FROM applied_bindings b LEFT JOIN native_profiles p ON p.id=b.profile_id AND p.tool=b.tool WHERE p.id IS NULL",
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
    })?.into_iter().map(|(tool, scope)| format!("binding:{}", binding_id(&tool, &scope))).collect();
    if orphaned.is_empty() { return Ok(()) }
    let pending: BTreeSet<_> = load_pending_releases(db)?.into_iter().map(|item| item.key).collect();
    let mut blockers = load_blockers(db)?;
    let before = blockers.len();
    blockers.retain(|blocker| !orphaned.contains(&blocker.key) || pending.contains(&blocker.key));
    if before != blockers.len() { write_blockers(db, &blockers)?; }
    Ok(())
}

fn collect_snapshot_on(
    conn: &Connection,
    store: &dyn CredentialStore,
    registry: &Registry,
) -> Result<Collected, String> {
    let (preferences, profiles, commons, projects, models, library, mcp, skills) = {
        let preferences: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = 'preferences'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let profiles = read_rows(
            conn,
            "SELECT data FROM native_profiles ORDER BY id",
            |row| row.get::<_, String>(0),
        )?;
        let commons = read_rows(
            conn,
            "SELECT data FROM common_configs ORDER BY tool",
            |row| row.get::<_, String>(0),
        )?;
        let projects = read_rows(conn, "SELECT id,name,path FROM projects ORDER BY id", |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?))
        })?;
        let models = read_rows(
            conn,
            "SELECT project_id,tool,model FROM project_tool_models ORDER BY project_id,tool",
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )?;
        let library = read_rows(conn, "SELECT id,kind,title,body,category,project_id,version,updated_at FROM library_items ORDER BY id", |row|
            Ok((row.get::<_, String>(0)?,row.get::<_, String>(1)?,row.get::<_, String>(2)?,row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,row.get::<_, Option<String>>(5)?,row.get::<_, i64>(6)?,row.get::<_, i64>(7)?)))?;
        let mcp = read_rows(
            conn,
            "SELECT data_json FROM mcp_definitions ORDER BY id",
            |row| row.get::<_, String>(0),
        )?;
        let skills = read_rows(
            conn,
            "SELECT id,name,description,digest,files_json FROM skill_packages ORDER BY id",
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )?;
        Ok::<_, String>((
            preferences,
            profiles,
            commons,
            projects,
            models,
            library,
            mcp,
            skills,
        ))
    }?;
    let mut entities = Vec::new();
    let mut blocked_entities = Vec::new();
    let mut readable_entity_keys = Vec::new();
    // Defaults are a view fallback, not a persisted portable entity or a CAS baseline.
    if let Some(preferences) = preferences {
    let preferences: Value = serde_json::from_str(&preferences).map_err(|_| "管理偏好格式错误")?;
    entities.push(PortableEntity {
        id: "managed".into(),
        payload: PortablePayload::Preferences(PortablePreferences {
            managed_tools: preferences
                .get("managed_tools")
                .and_then(Value::as_array)
                .ok_or("管理偏好格式错误")?
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
            tool_icons: serde_json::from_value(preferences.get("tool_icons").cloned().unwrap_or_else(|| serde_json::json!({}))).map_err(|_| "图标偏好格式错误")?,
            theme: preferences
                .get("theme")
                .and_then(Value::as_str)
                .unwrap_or("system")
                .into(),
            language: preferences
                .get("language")
                .and_then(Value::as_str)
                .filter(|value| matches!(*value, "zh" | "en"))
                .map(str::to_owned),
        }),
    });
    }
    for text in profiles {
        let mut profile: RegisteredProfile =
            serde_json::from_str(&text).map_err(|_| "命名配置格式错误")?;
        if registry.get(&profile.tool).is_some() {
            crate::native::configuration::normalize_legacy(registry, &mut profile, crate::native::adapter::Scope::Global, None)?;
        }
        profile.revision.clear();
        let (files, mut pending_fields) = portable_files(registry, &profile.tool, &profile.files)?;
        profile.files = files;
        if let Some(editing) = profile.editing.as_mut() {
            editing.intents.retain_mut(|action| {
                let Ok(value) = serde_json::to_value(&*action) else { return false; };
                let adapter = registry.get(&profile.tool);
                if let Some(field) = &action.field {
                    let kind = adapter.map_or(Default::default(), |adapter| adapter.portable_field_kind(std::slice::from_ref(field)));
                    let public_reference = kind == crate::adapters::configuration::PortableFieldKind::CredentialReference
                        && action.value.as_ref().is_some_and(|value| adapter.and_then(|adapter| adapter.configuration()).is_some_and(|port| port.portable_reference_valid(std::slice::from_ref(field), value)));
                    if (kind == crate::adapters::configuration::PortableFieldKind::CredentialReference && action.value.is_some() && !public_reference)
                        || (unsafe_field(field) && kind != crate::adapters::configuration::PortableFieldKind::Parameter && !public_reference) {
                        pending_fields.push(format!("editing.intent.{field}")); return false;
                    }
                }
                let Some(clean) = scrub_value(value, "editing.intent", &mut pending_fields, adapter, &[]) else { return false; };
                if let Ok(safe) = serde_json::from_value(clean) { *action = safe; true } else {
                    pending_fields.push("不适用本机的配置编辑意图".into()); false
                }
            });
        }
        // A locked key on one profile must not prevent every unrelated item
        // from syncing, or publish a profile stripped of its credentials.
        let secrets = (|| -> Result<_, String> {
        let connection_secret = if let Some(connection) = profile.connection.as_mut() {
            let id = connection.secret_ref.take();
            id.map(|id| store.get(&id)).transpose()?
        } else {
            None
        };
        let mut native_secrets = BTreeMap::new();
        for (role, credentials) in std::mem::take(&mut profile.native_credentials) {
            let mut values = BTreeMap::new();
            for (name, id) in credentials {
                values.insert(name, store.get(&id)?);
            }
            if !values.is_empty() {
                native_secrets.insert(role, values);
            }
        }
            Ok((connection_secret, native_secrets))
        })();
        let profile_key = format!("profile:{}", profile.id);
        let (connection_secret, native_secrets) = match secrets {
            Ok(secrets) => { readable_entity_keys.push(profile_key); secrets }
            Err(error) => {
                blocked_entities.push(RestoreBlocker::plain(
                    profile_key,
                    profile.name.clone(),
                    "retry",
                    format!("配置的密钥无法读取，不能当作已导出：{error}"),
                ));
                continue;
            }
        };
        pending_fields.sort();
        pending_fields.dedup();
        entities.push(PortableEntity {
            id: profile.id.clone(),
            payload: PortablePayload::Profile(Box::new(PortableProfile {
                profile,
                connection_secret,
                native_secrets,
                pending_fields,
            })),
        });
    }
    for text in commons {
        let mut common: RegisteredCommon =
            serde_json::from_str(&text).map_err(|_| "通用配置格式错误")?;
        common.revision.clear();
        common.files = portable_files(registry, &common.tool, &common.files)?.0;
        entities.push(PortableEntity {
            id: common.tool.clone(),
            payload: PortablePayload::Common(common),
        });
    }
    let mut project_models: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for (project_id, tool, model) in models {
        project_models
            .entry(project_id)
            .or_default()
            .insert(tool, model);
    }
    for (id, name, path) in projects {
        entities.push(PortableEntity {
            id: id.clone(),
            payload: PortablePayload::Project(PortableProject {
                id: id.clone(),
                name,
                path: path.map(|path| paths::encode(&path)),
                model_overrides: project_models.remove(&id).unwrap_or_default(),
            }),
        });
    }
    for (id, kind, title, body, category, project_id, version, updated_at) in library {
        let kind = match kind.as_str() {
            "prompt" => crate::library::LibraryKind::Prompt,
            "rule" => crate::library::LibraryKind::Rule,
            _ => return Err("资料库分类无效".into()),
        };
        let item=LibraryItem { id:id.clone(),kind,title,body,category,project_id,version:version.max(0) as u64,updated_at:updated_at.max(0) as u64 };
        let payload=if kind==crate::library::LibraryKind::Prompt {
            PortablePayload::Prompt(PortablePrompt { metadata:prompt_metadata_on(conn,&item)?, item })
        } else { PortablePayload::Library(item) };
        entities.push(PortableEntity { id, payload });
    }
    for text in mcp {
        let mut definition: McpDefinition =
            serde_json::from_str(&text).map_err(|_| "MCP 定义格式错误")?;
        let mut pending_fields = Vec::new();
        definition.command = paths::command(&definition.command);
        if looks_absolute(&definition.command) {
            definition.command.clear();
            pending_fields.push("MCP 命令本机路径".into());
        }
        if !definition.cwd.is_empty() {
            // A working directory is a local path: encode a home-relative one,
            // and leave an absolute path outside home for the receiver to link.
            definition.cwd = paths::encode(&definition.cwd);
            if looks_absolute(&definition.cwd) {
                definition.cwd = "<待关联路径>".into();
                pending_fields.push("MCP 工作目录".into());
            }
        }
        for (index, arg) in definition.args.iter_mut().enumerate() {
            *arg = paths::encode(arg);
            if looks_absolute(arg) {
                *arg = "<待关联路径>".into();
                pending_fields.push(format!("MCP 参数 {}", index + 1));
            }
        }
        for (name, value) in &mut definition.env {
            *value = paths::encode(value);
            if looks_absolute(value) {
                *value = "<待关联路径>".into();
                pending_fields.push(format!("MCP 环境变量 {name}"));
            }
        }
        entities.push(PortableEntity {
            id: definition.id.clone(),
            payload: PortablePayload::Mcp(PortableMcp {
                definition,
                pending_fields,
            }),
        });
    }
    for (id, name, description, digest, files_json) in skills {
        let files: BTreeMap<String, String> =
            serde_json::from_str(&files_json).map_err(|_| "Skill 资源格式错误")?;
        valid_skill_files(&files)?;
        let mut pending_fields = Vec::new();
        for (path, data) in &files {
            let bytes = STANDARD.decode(data).map_err(|_| "Skill 资源编码损坏")?;
            if let Ok(text) = std::str::from_utf8(&bytes) {
                if references_in_text(text) {
                    pending_fields.push(format!("Skill {} 中的本机引用", path));
                }
            }
        }
        entities.push(PortableEntity {
            id: id.clone(),
            payload: PortablePayload::Skill(PortableSkill {
                id,
                name,
                description,
                files,
                digest,
                pending_fields,
            }),
        });
    }
    let accounts = read_rows(conn, "SELECT data FROM auth_accounts ORDER BY id", |row| row.get::<_, String>(0))?;
    for text in accounts {
        let account: crate::accounts::AuthAccount = serde_json::from_str(&text).map_err(|_| "账号格式错误")?;
        // A bad auth file blocks only this account. The rest of the snapshot stays usable.
        match portable_account(account) {
            AccountRead::Ready(account, auth_files) => {
                readable_entity_keys.push(format!("account:{}", account.id));
                entities.push(PortableEntity {
                    id: account.id.clone(),
                    payload: PortablePayload::Account(Box::new(PortableAccount { account: *account, auth_files })),
                });
            }
            AccountRead::Blocked(blocker) => blocked_entities.push(blocker),
        }
    }
    let bindings = read_rows(
        conn,
        "SELECT b.scope_key,b.tool,b.profile_id,b.context_id FROM applied_bindings b JOIN native_profiles p ON p.id=b.profile_id AND p.tool=b.tool WHERE b.scope_key='global' OR b.scope_key LIKE 'project:%' ORDER BY b.tool, b.scope_key",
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?)),
    )?;
    for (scope_key, tool, profile_id, context_id) in bindings {
        let scope_key = paths::encode_scope(&scope_key);
        let id = binding_id(&tool, &scope_key);
        let key = format!("binding:{id}");
        if blocked_entities.iter().any(|item| item.key == format!("profile:{profile_id}")) {
            blocked_entities.push(RestoreBlocker::plain(
                key,
                format!("{tool} 活动配置"),
                "retry",
                "活动配置的密钥尚未读取，不能当作已导出；原生文件保持可用",
            ));
            continue;
        }
        readable_entity_keys.push(key);
        entities.push(PortableEntity {
            id,
            payload: PortablePayload::Binding(PortableBinding { scope_key, tool, profile_id, context_id }),
        });
    }
    entities.extend(organization::collect(conn)?);
    entities.extend(resources::collect(conn)?);
    for preset in crate::acp_presets::list_on(conn)? {
        entities.push(PortableEntity {
            id: preset.id.clone(),
            payload: PortablePayload::AcpPreset(preset.into()),
        });
    }
    if entities.len() > MAX_ENTITIES {
        return Err("可迁移资料超过 10000 项".into());
    }
    Ok(Collected {
        snapshot: PortableSnapshot {
            schema_version: SNAPSHOT_VERSION,
            entities,
        },
        blocked_entities,
        readable_entity_keys,
    })
}

pub fn validate_snapshot(snapshot: &PortableSnapshot) -> Result<(), String> {
    if !matches!(snapshot.schema_version, 1..=SNAPSHOT_VERSION) || snapshot.entities.len() > MAX_ENTITIES {
        return Err("配置包资料版本或数量不受支持".into());
    }
    let mut keys = HashSet::new();
    let mut names = BTreeMap::new();
    let mut location_ids=BTreeMap::new();
    let mut location_paths=BTreeMap::new();
    let mut legacy_maps=BTreeMap::new();
    for entity in &snapshot.entities {
        if let PortablePayload::Workspace(workspace)=&entity.payload {
            for member in &workspace.members {for location in &member.locations {
                let tuple=(&member.repository_id,&location.host_id,&location.path);
                if location_ids.insert(&location.id,tuple).is_some_and(|previous|previous!=tuple){return Err("配置包的工作位置标识存在相互矛盾的关联".into());}
                if let Some(path)=&location.path {let identity=(&member.repository_id,&location.id);if location_paths.insert((&location.host_id,path),identity).is_some_and(|previous|previous!=identity){return Err("配置包含重复但不同身份的工作位置".into());}}
            }}
            for map in &workspace.legacy_mappings {let identity=(&workspace.id,&map.repository_id);if legacy_maps.insert(&map.project_id,identity).is_some_and(|previous|previous!=identity){return Err("配置包的旧目录映射相互冲突".into());}}
        }
        if let Some(name) = resource_names::name(entity) {
            if let Some(previous) = names.insert((entity.kind(), name), entity) {
                if !resource_names::equivalent(previous, entity) {
                    return Err("配置包包含同名但内容不同的资源；未写入本机资料".into());
                }
            }
        }
        if let PortablePayload::Profile(value) = &entity.payload {
            if let Some(editing) = &value.profile.editing {
                crate::native::configuration::validate_state(editing)?;
                if snapshot.schema_version < 2 || editing.version != crate::adapters::configuration::EDITING_VERSION {
                    return Err("配置包编辑语义版本不受支持".into());
                }
            }
        }
        if entity.id.is_empty() || entity.id.len() > 256 || !keys.insert(entity.key()) {
            return Err("配置包资料 ID 重复或无效".into());
        }
        match &entity.payload {
            PortablePayload::Preferences(value)
                if entity.id == "managed"
                    && matches!(value.theme.as_str(), "system" | "light" | "dark")
                    && value.language.as_deref().is_none_or(|language| matches!(language, "zh" | "en"))
                    && crate::domain::valid_tool_icons(&value.tool_icons) => {}
            PortablePayload::Profile(value)
                if value.profile.id == entity.id
                    && value
                        .profile
                        .connection
                        .as_ref()
                        .is_none_or(|c| c.secret_ref.is_none())
                    && value.profile.native_credentials.is_empty() => {}
            PortablePayload::Common(value) if value.tool == entity.id => {}
            PortablePayload::Project(value) if value.id == entity.id && value.name.len() <= 200 => {
            }
            PortablePayload::Library(value)
                if value.id == entity.id && value.body.len() <= 1_000_000 => {}
            PortablePayload::Prompt(value) if snapshot.schema_version>=5 && value.item.id==entity.id && value.item.kind==crate::library::LibraryKind::Prompt && value.item.body.len()<=1_000_000 && valid_prompt_metadata(&value.metadata) => {}
            PortablePayload::Repository(value) if snapshot.schema_version>=5 && value.id==entity.id && organization::validate_repository(value) => {}
            PortablePayload::Workspace(value) if snapshot.schema_version>=5 && value.id==entity.id && organization::validate_workspace(value) => {}
            PortablePayload::Mcp(value) if value.definition.id == entity.id => {}
            PortablePayload::Skill(value) if value.id == entity.id => {
                valid_skill_files(&value.files)?;
            }
            PortablePayload::Account(value)
                if snapshot.schema_version >= 3
                    && value.account.id == entity.id
                    && value.account.pending_login.is_none()
                    && value.account.context.iter().chain(&value.account.retired_contexts).all(|ctx| ctx.history_roots.is_empty())
                    && value.auth_files.iter().all(|file| valid_auth_name(&file.name) && STANDARD.decode(&file.contents).is_ok()) => {}
            PortablePayload::Binding(value)
                if snapshot.schema_version >= 3
                    && entity.id == binding_id(&value.tool, &value.scope_key)
                    && !value.profile_id.is_empty()
                    && (value.scope_key == "global" || value.scope_key.starts_with("project:")) => {}
            PortablePayload::Deployment(value) if snapshot.schema_version >= 4 && value.valid() && entity.id == value.id() => {}
            PortablePayload::AcpPreset(value)
                if snapshot.schema_version >= 6
                    && value.id == entity.id
                    && crate::acp_presets::validate_portable_preset(value).is_ok() => {}
            _ => return Err("配置包包含无效资料".into()),
        }
    }
    Ok(())
}

pub fn export_bundle(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    password: &str,
    selected: Option<&BTreeSet<String>>,
    destination: &Path,
) -> Result<usize, String> {
    let mut snapshot = collect_snapshot(db, store, registry)?;
    if let Some(keys) = selected {
        let mut keys=keys.clone();
        organization::include_dependencies(&snapshot,&mut keys);
        snapshot
            .entities
            .retain(|entity| keys.contains(&entity.key()));
    }
    validate_snapshot(&snapshot)?;
    let plaintext = serde_json::to_vec(&snapshot).map_err(|_| "无法整理可迁移资料".to_string())?;
    let bytes = crypto::seal(password, "offline", &plaintext)?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|error| format!("导出只能创建新文件：{error}"))?;
    use std::io::Write;
    file.write_all(&bytes)
        .map_err(|error| format!("无法写入配置包：{error}"))?;
    Ok(snapshot.entities.len())
}

pub fn unlock_bundle(path: &Path, password: &str) -> Result<PortableSnapshot, String> {
    let size = fs::metadata(path)
        .map_err(|_| "配置包不可读取".to_string())?
        .len();
    if size > 96 * 1024 * 1024 {
        return Err("配置包超过大小限制".into());
    }
    let bytes = fs::read(path).map_err(|_| "配置包不可读取".to_string())?;
    let plaintext = crypto::open(password, "offline", &bytes)?;
    let header:Value=serde_json::from_slice(&plaintext).map_err(|_|"配置包资料结构损坏")?;
    if !header.get("schemaVersion").and_then(Value::as_u64).is_some_and(|version|(1..=SNAPSHOT_VERSION as u64).contains(&version)) { return Err("配置包版本不受支持，请升级应用；未写入本机资料".into()); }
    let snapshot: PortableSnapshot =
        serde_json::from_value(header).map_err(|_| "配置包资料结构损坏或含不支持的字段".to_string())?;
    validate_snapshot(&snapshot)?;
    Ok(snapshot)
}

pub fn preview_import(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    snapshot: PortableSnapshot,
) -> Result<ImportDraft, String> {
    validate_snapshot(&snapshot)?;
    let mut snapshot=snapshot;
    // Old library prompts are upgraded internally without losing their legacy scope.
    for entity in &mut snapshot.entities {
        if let PortablePayload::Library(item)=&entity.payload {
            if item.kind==crate::library::LibraryKind::Prompt {
                let metadata=db.with_read_connection(|conn|legacy_prompt_metadata(conn,item))?;
                entity.payload=PortablePayload::Prompt(PortablePrompt{item:item.clone(),metadata});
            }
        }
    }
    let local = collect_snapshot(db, store, registry)?;
    let local: BTreeMap<_, _> = local
        .entities
        .into_iter()
        .map(|entity| (entity.key(), entity))
        .collect();
    // A row can exist while its auth file is unreadable. It is omitted from the snapshot, but it is not new.
    let stored_account_ids: BTreeSet<String> = db
        .with_connection(|conn| read_rows(conn, "SELECT id FROM auth_accounts", |row| row.get(0)))?
        .into_iter()
        .collect();
    let mut baseline = BTreeMap::new();
    let mut name_baseline = BTreeMap::new();
    let mut items = Vec::new();
    for entity in &snapshot.entities {
        let key = entity.key();
        let matched = db.with_connection(|conn| Ok(resource_names::matching(conn, entity, &local)?.cloned()))?;
        if let Some(named) = matched.as_ref().filter(|named| named.key() != key) {
            name_baseline.insert(key.clone(), (named.key(), named.digest()?));
        }
        let current = local.get(&key).map(PortableEntity::digest).transpose()?;
        let incoming = entity.digest()?;
        let blocked_local_account = current.is_none()
            && matches!(entity.payload, PortablePayload::Account(_))
            && stored_account_ids.contains(&entity.id);
        let association=if let PortablePayload::Workspace(workspace)=&entity.payload { db.with_read_connection(|conn|organization::conflict(conn,workspace))? } else { None };
        let status = if association.is_some() { "conflict" } else if let Some(named) = matched.as_ref().filter(|named| named.key() != key) {
            if resource_names::equivalent(named, entity) { "same" } else { "conflict" }
        } else if blocked_local_account {
            "conflict"
        } else {
            match &current {
                None => "new",
                Some(digest) if digest == &incoming => "same",
                Some(_) => "conflict",
            }
        };
        baseline.insert(key.clone(), current);
        items.push(ImportItem {
            key,
            kind: entity.kind().into(),
            tool_id: match &entity.payload {
                PortablePayload::Profile(value) => Some(value.profile.tool.clone()),
                _ => None,
            },
            label: entity.label(),
            status,
            pending_fields: {
                let mut pending=entity.pending_fields();
                if let Some(reason)=association {pending.push(reason);}
                if let PortablePayload::Prompt(prompt)=&entity.payload {
                    let target=match &prompt.metadata.scope {crate::prompts::PromptScope::Workspace{workspace_id}=>Some(("workspace",workspace_id.as_str(),"workspace_projects")),crate::prompts::PromptScope::Repository{repository_id}=>Some(("repository",repository_id.as_str(),"workspace_repositories")),_=>None};
                    if let Some((kind,id,table))=target {
                        let bundled=snapshot.entities.iter().any(|entity|entity.kind()==kind&&entity.id==id);
                        let present=db.with_read_connection(|conn|conn.query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?1)"),[id],|row|row.get::<_,bool>(0)).map_err(|e|e.to_string()))?;
                        if !bundled&&!present {pending.push(format!("提示词范围引用 {id} 尚未关联；正文、标签和原范围均保留，不会变成通用提示词"));}
                    }
                }
                pending
            },
            local_preview: matched.as_ref().map(preview_content).transpose()?,
            incoming_preview: preview_content(entity)?,
        });
    }
    Ok(ImportDraft {
        id: Uuid::new_v4().to_string(),
        snapshot,
        baseline,
        name_baseline,
        items,
    })
}

pub fn preview_dto(draft: &ImportDraft) -> ImportPreview {
    ImportPreview {
        preview_id: draft.id.clone(),
        pending_projects: draft
            .items
            .iter()
            .filter(|item| item.kind == "project")
            .count(),
        items: draft.items.clone(),
    }
}

fn credential_id() -> String {
    format!("connection-{}", Uuid::new_v4())
}

fn preview_content(entity: &PortableEntity) -> Result<String, String> {
    let mut safe = entity.clone();
    if let PortablePayload::Profile(profile) = &mut safe.payload {
        if profile.connection_secret.is_some() {
            profile.connection_secret = Some("<已设置，内容隐藏>".into());
        }
        for values in profile.native_secrets.values_mut() {
            for secret in values.values_mut() {
                *secret = "<已设置，内容隐藏>".into();
            }
        }
    }
    if let PortablePayload::Account(account) = &mut safe.payload {
        for file in &mut account.auth_files {
            file.contents = "<已设置，内容隐藏>".into();
        }
    }
    if let PortablePayload::Skill(skill) = &mut safe.payload {
        for encoded in skill.files.values_mut() {
            let bytes = STANDARD
                .decode(encoded.as_bytes())
                .map_err(|_| "Skill 资源编码损坏")?;
            *encoded = match std::str::from_utf8(&bytes) {
                Ok(text) => text.chars().take(8_000).collect(),
                Err(_) => format!(
                    "<二进制资源，{} 字节，SHA-256 {}>",
                    bytes.len(),
                    crate::hex_lower(&Sha256::digest(&bytes))
                ),
            };
        }
    }
    let text = serde_json::to_string_pretty(&safe.payload)
        .map_err(|_| "无法生成导入差异预览".to_string())?;
    let mut preview: String = text.chars().take(16_000).collect();
    if preview.len() < text.len() {
        preview.push_str("\n… 内容过长，预览已截断");
    }
    Ok(preview)
}

fn restore_library(conn:&Connection,value:&LibraryItem)->Result<(),String>{
    let kind=match value.kind {crate::library::LibraryKind::Prompt=>"prompt",crate::library::LibraryKind::Rule=>"rule"};
    let project_id=value.project_id.as_ref().filter(|id|conn.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)",[*id],|r|r.get::<_,bool>(0)).unwrap_or(false));
    conn.execute("INSERT INTO library_items(id,kind,title,body,category,project_id,version,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,title=excluded.title,body=excluded.body,category=excluded.category,project_id=excluded.project_id,version=excluded.version,updated_at=excluded.updated_at",params![value.id,kind,value.title,value.body,value.category,project_id,value.version as i64,value.updated_at as i64]).map_err(|e|e.to_string())?;
    Ok(())
}

pub fn apply_import(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    draft: &ImportDraft,
    selected: &BTreeSet<String>,
) -> Result<usize, String> {
    apply_import_selecting(db, store, registry, draft, selected, &BTreeSet::new(), false, true)
}

/// `selected` is written. `unchanged` must still match the preview baseline but is not written.
#[allow(clippy::too_many_arguments)]
fn apply_import_selecting(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    draft: &ImportDraft,
    selected: &BTreeSet<String>,
    unchanged: &BTreeSet<String>,
    remember_conflicts: bool,
    apply_native: bool,
) -> Result<usize, String> {
    if selected.iter().chain(unchanged.iter()).any(|key| !draft.baseline.contains_key(key)) {
        return Err("导入选择含未知资料".into());
    }
    let mut imported = 0;
    let mut created_secrets: Vec<String> = Vec::new();
    let mut prepared = Vec::new();
    let mut account_rows: BTreeMap<String, String> = BTreeMap::new();
    let mut issues = Vec::new();
    let roots = restore_roots(db);
    let mut ordered: Vec<_> = draft.snapshot.entities.iter().collect();
    ordered.sort_by_key(|entity| dependency_order(&entity.key()));
    for entity in ordered {
        if !selected.contains(&entity.key())
            || draft.baseline.get(&entity.key()) == Some(&Some(entity.digest()?))
        {
            continue;
        }
        let mut entity = entity.clone();
        localize_entity(registry, &mut entity)?;
        if let PortablePayload::Common(common) = &mut entity.payload {
            common.revision = Uuid::new_v4().to_string();
        }
        if let PortablePayload::Profile(portable) = &mut entity.payload {
            if registry.get(&portable.profile.tool).is_some() {
                crate::native::configuration::normalize_legacy(registry, &mut portable.profile, crate::native::adapter::Scope::Global, None)?;
            }
            portable.profile.revision = Uuid::new_v4().to_string();
            if let Some(secret) = portable.connection_secret.as_ref() {
                let id = credential_id();
                if let Err(error) = store.put(&id, secret) {
                    for old in created_secrets {
                        let _ = store.delete(&old);
                    }
                    return Err(error);
                }
                created_secrets.push(id.clone());
                if let Some(connection) = portable.profile.connection.as_mut() {
                    connection.secret_ref = Some(id);
                }
            }
            for (role, values) in &portable.native_secrets {
                for (name, secret) in values {
                    let id = credential_id();
                    if let Err(error) = store.put(&id, secret) {
                        for old in created_secrets {
                            let _ = store.delete(&old);
                        }
                        return Err(error);
                    }
                    created_secrets.push(id.clone());
                    portable
                        .profile
                        .native_credentials
                        .entry(role.clone())
                        .or_default()
                        .insert(name.clone(), id);
                }
            }
        }
        if let PortablePayload::Account(portable) = &entity.payload {
            let stored = account_without_context(&portable.account);
            account_rows.insert(entity.id.clone(), serde_json::to_string(&stored).map_err(|error| error.to_string())?);
        }
        prepared.push(entity);
    }
    let touched: BTreeSet<String> = prepared.iter().map(PortableEntity::key).collect();
    let native_changes=prepared.iter().any(|entity|!matches!(entity.payload,PortablePayload::Workspace(_)|PortablePayload::Repository(_)|PortablePayload::Prompt(_)|PortablePayload::Preferences(_)|PortablePayload::AcpPreset(_)) && !matches!(&entity.payload,PortablePayload::Library(item) if item.kind==crate::library::LibraryKind::Prompt));
    let result = db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let current: BTreeMap<_, _> = collect_snapshot_on(&tx, store, registry)?
            .snapshot
            .entities
            .into_iter()
            .map(|entity| (entity.key(), entity))
            .collect();
        for key in selected.iter().chain(unchanged.iter()) {
            let digest = current.get(key).map(PortableEntity::digest).transpose()?;
            if draft.baseline.get(key) != Some(&digest) {
                return Err("本机资料已变化，请重新预览导入".into());
            }
            if let Some(incoming) = draft.snapshot.entities.iter().find(|entity| entity.key() == *key) {
                let named = resource_names::matching(&tx, incoming, &current)?.filter(|item| item.key() != *key)
                    .map(|item| Ok::<_,String>((item.key(), item.digest()?))).transpose()?;
                if named.as_ref() != draft.name_baseline.get(key) {
                    return Err("本机资料已变化，请重新预览导入".into());
                }
            }
        }
        for entity in &mut prepared {
            let chosen_conflict = apply_native && draft.items.iter().any(|item| item.key == entity.key() && item.status == "conflict");
            resource_names::prepare(&tx, entity, chosen_conflict)?;
            match &entity.payload {
                PortablePayload::Preferences(value) => {
                    let preserved = current.get("preferences:managed").and_then(|entity| match &entity.payload {
                        PortablePayload::Preferences(existing) => existing.language.clone(),
                        _ => None,
                    });
                    let language = value.language.clone().filter(|language| matches!(language.as_str(), "zh" | "en"))
                        .or(preserved.filter(|language| matches!(language.as_str(), "zh" | "en")));
                    // Portable preferences own only these shared fields. Keep
                    // receiver-only settings such as the explicit SSH opt-in.
                    let local: Option<String> = tx.query_row(
                        "SELECT value FROM app_settings WHERE key='preferences'", [], |row| row.get(0),
                    ).optional().map_err(|error| error.to_string())?;
                    let mut body: Value = local.as_deref().map(serde_json::from_str).transpose()
                        .map_err(|_| "本机设置格式无法识别")?.unwrap_or_else(|| serde_json::json!({}));
                    if !body.is_object() { return Err("本机设置格式无法识别".into()); }
                    body["schema_version"] = serde_json::json!(1);
                    body["managed_tools"] = serde_json::json!(value.managed_tools);
                    body["theme"] = serde_json::json!(value.theme);
                    body["tool_icons"] = serde_json::json!(value.tool_icons);
                    if let Some(language) = language {
                        body["language"] = serde_json::Value::String(language);
                    }
                    tx.execute("INSERT INTO app_settings (key,value) VALUES ('preferences',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[body.to_string()]).map_err(|error| error.to_string())?;
                }
                PortablePayload::Project(value) => {
                    if draft.snapshot.schema_version >= 3 {
                        tx.execute("INSERT INTO projects (id,name,path,preferred_tool,last_opened) VALUES (?1,?2,?3,NULL,0) ON CONFLICT(id) DO UPDATE SET name=excluded.name, path=excluded.path",
                            params![value.id, value.name, value.path]).map_err(|error| error.to_string())?;
                    } else {
                        tx.execute("INSERT INTO projects (id,name,path,preferred_tool,last_opened) VALUES (?1,?2,NULL,NULL,0) ON CONFLICT(id) DO UPDATE SET name=excluded.name",
                            params![value.id,value.name]).map_err(|error| error.to_string())?;
                    }
                    tx.execute("DELETE FROM project_tool_models WHERE project_id=?1",[&value.id]).map_err(|error| error.to_string())?;
                    for (tool,model) in &value.model_overrides {
                        tx.execute("INSERT INTO project_tool_models (project_id,tool,model) VALUES (?1,?2,?3)",params![value.id,tool,model]).map_err(|error| error.to_string())?;
                    }
                }
                PortablePayload::Common(value) => {
                    tx.execute("INSERT INTO common_configs (tool,version,data) VALUES (?1,?2,?3) ON CONFLICT(tool) DO UPDATE SET version=excluded.version,data=excluded.data",
                        params![value.tool,value.version as i64,serde_json::to_string(value).map_err(|error| error.to_string())?]).map_err(|error| error.to_string())?;
                    crate::native::profile::invalidate_common_bindings(&tx, &value.tool)?;
                }
                PortablePayload::Profile(value) => {
                    let profile = &value.profile;
                    tx.execute("INSERT INTO native_profiles (id,tool,version,data) VALUES (?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET version=excluded.version,data=excluded.data",
                        params![profile.id,profile.tool,profile.version as i64,serde_json::to_string(profile).map_err(|error| error.to_string())?]).map_err(|error| error.to_string())?;
                    // The old native file remains in place until an explicit application succeeds.
                    tx.execute("UPDATE applied_bindings SET profile_version=-1 WHERE profile_id=?1", [&profile.id])
                        .map_err(|error| error.to_string())?;
                }
                PortablePayload::Library(value) => {
                    restore_library(&tx,value)?;
                    sync::remember_library_scope(&tx, &value.id, value.project_id.is_some())?;
                }
                PortablePayload::Prompt(value) => {
                    restore_library(&tx,&value.item)?;
                    crate::prompts::restore_metadata(&tx,&value.item.id,&value.metadata)?;
                }
                PortablePayload::Repository(value) => organization::restore_repository(&tx,value)?,
                PortablePayload::Workspace(value) => organization::restore_workspace(&tx,value)?,
                PortablePayload::Mcp(value) => {
                    let definition = &value.definition;
                    let updated_at = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |time| time.as_secs());
                    tx.execute("INSERT INTO mcp_definitions (id,name,transport,data_json,version,updated_at) VALUES (?1,?2,?3,?4,?5,?6)
                        ON CONFLICT(id) DO UPDATE SET name=excluded.name,transport=excluded.transport,data_json=excluded.data_json,version=excluded.version,updated_at=excluded.updated_at",
                        params![definition.id,definition.name,match definition.transport { crate::resources::mcp::McpTransport::Stdio => "stdio", crate::resources::mcp::McpTransport::Http => "http", crate::resources::mcp::McpTransport::Sse => "sse" },
                            serde_json::to_string(definition).map_err(|error| error.to_string())?,definition.version as i64,updated_at as i64]).map_err(|error| error.to_string())?;
                }
                PortablePayload::Skill(value) => {
                    tx.execute("INSERT INTO skill_packages (id,name,description,source,digest,files_json,updated_at) VALUES (?1,?2,?3,'迁移资料包',?4,?5,0)
                        ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,source=excluded.source,digest=excluded.digest,files_json=excluded.files_json,updated_at=excluded.updated_at",
                        params![value.id,value.name,value.description,value.digest,serde_json::to_string(&value.files).map_err(|error| error.to_string())?]).map_err(|error| error.to_string())?;
                }
                PortablePayload::Account(value) => {
                    let json = account_rows.get(&entity.id).cloned().ok_or("账号资料未准备好")?;
                    // The revision is this device's: keep the column and the stored account equal so
                    // a later rename, status or login write finds the revision it read.
                    tx.execute("INSERT INTO auth_accounts (id,tool,version,data) VALUES (?1,?2,1,json_set(?3,'$.version',1)) ON CONFLICT(id) DO UPDATE SET tool=excluded.tool,
                        version=MAX(auth_accounts.version,COALESCE(json_extract(auth_accounts.data,'$.version'),0))+1,
                        data=json_set(excluded.data,'$.version',MAX(auth_accounts.version,COALESCE(json_extract(auth_accounts.data,'$.version'),0))+1)",
                        params![value.account.id, value.account.tool_id, json]).map_err(|error| error.to_string())?;
                    remember_outbox(&tx, &entity.key())?;
                }
                PortablePayload::Binding(value) => {
                    // Keep the previous managed map so apply can remove owned fields. A successful
                    // apply writes the new map; a failed apply must still be able to release it.
                    tx.execute("INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed,context_id) VALUES (?1,?2,?3,-1,'{}',?4)
                        ON CONFLICT(scope_key, tool) DO UPDATE SET profile_id=excluded.profile_id, profile_version=-1, context_id=excluded.context_id",
                        params![value.scope_key, value.tool, value.profile_id, value.context_id]).map_err(|error| error.to_string())?;
                    remember_outbox(&tx, &entity.key())?;
                }
                PortablePayload::Deployment(value) => resources::queue(&tx, value, false)?,
                PortablePayload::AcpPreset(value) => crate::acp_presets::restore_on(&tx, value)?,
            }
        }
        resources::refresh_changed(&tx, &prepared)?;
        let retired_secrets = if remember_conflicts {
            retain_bundle_conflicts(&tx, store, draft, &current, selected, unchanged, &mut created_secrets)?
        } else {
            Vec::new()
        };
        if !apply_native {
            let mut pending = pending_native_on(&tx)?;
            pending.extend(touched.iter().cloned());
            write_pending_native_on(&tx, &pending)?;
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok(retired_secrets)
    });
    let retired_secrets = match result {
        Ok(retired) => retired,
        Err(error) => {
            for id in created_secrets {
                let _ = store.delete(&id);
            }
            return Err(error);
        }
    };
    for id in retired_secrets {
        let _ = store.delete(&id);
    }
    if let Some((home, base)) = roots {
        for entity in &prepared {
            let PortablePayload::Account(portable) = &entity.payload else { continue };
            let (stored, _, account_issues) = place_account(db, portable, registry, &home, &base);
            issues.extend(account_issues);
            let key = format!("account:{}", stored.id);
            let label = stored.label.clone();
            match serde_json::to_string(&stored) {
                Ok(saved) => {
                    if let Err(error) = db.with_connection(|conn| {
                        conn.execute("UPDATE auth_accounts SET version=MAX(version,COALESCE(json_extract(data,'$.version'),0))+1,
                            data=json_set(?1,'$.version',MAX(version,COALESCE(json_extract(data,'$.version'),0))+1) WHERE id=?2", params![saved, stored.id])
                            .map(|_| ()).map_err(|error| error.to_string())
                    }) {
                        issues.push(RestoreBlocker::plain(key, label, "retry", error));
                    }
                }
                Err(error) => issues.push(RestoreBlocker::plain(key, label, "retry", error.to_string())),
            }
        }
        if apply_native {
            issues.extend(apply_active_bindings(db, store, registry, &home, &touched));
        }
    }
    store_blockers(db, &touched, &issues)?;
    if apply_native && native_changes {
        if let Some((home, _)) = restore_roots(db) {
            resources::apply_pending(db, store, registry, &home)?;
        }
    }
    imported += prepared.len();
    Ok(imported)
}

/// Apply only new and identical items. A differing item keeps the local row and both versions.
pub fn restore_preview(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    draft: &ImportDraft,
) -> Result<usize, String> {
    let mut selected = BTreeSet::new();
    let mut unchanged = BTreeSet::new();
    for item in &draft.items {
        match item.status {
            "new" | "same" => { selected.insert(item.key.clone()); }
            "conflict" => { unchanged.insert(item.key.clone()); }
            _ => return Err("导入资料状态无效".into()),
        }
    }
    apply_import_selecting(db, store, registry, draft, &selected, &unchanged, true, true)
}

fn pending_native_on(conn: &Connection) -> Result<BTreeSet<String>, String> {
    let json: Option<String> = conn.query_row("SELECT value FROM app_settings WHERE key='sync_pending_native_v1'", [], |row| row.get(0))
        .optional().map_err(|error| error.to_string())?;
    json.map(|text| serde_json::from_str(&text).map_err(|_| "同步待应用记录损坏".into())).transpose().map(|keys| keys.unwrap_or_default())
}

fn write_pending_native_on(conn: &Connection, keys: &BTreeSet<String>) -> Result<(), String> {
    conn.execute("INSERT INTO app_settings(key,value) VALUES ('sync_pending_native_v1',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [serde_json::to_string(keys).map_err(|_| "无法记录同步待应用资料")?]).map(|_| ()).map_err(|error| error.to_string())
}

pub(crate) fn apply_synced_bindings(db: &Database, store: &dyn CredentialStore, registry: &Registry) -> Result<(), String> {
    let touched = db.with_connection(|conn| pending_native_on(conn))?;
    if touched.is_empty() { return Ok(()) }
    if let Some((home, _)) = restore_roots(db) {
        let issues = apply_active_bindings(db, store, registry, &home, &touched);
        // Only clear binding failures here; account-read failures still need
        // their credential/auth-file reads to succeed.
        let bindings = touched.iter().filter(|key| key.starts_with("binding:")).cloned().collect();
        store_blockers(db, &bindings, &issues)?;
        resources::apply_pending(db, store, registry, &home)?;
    }
    db.with_connection(|conn| {
        let mut pending = pending_native_on(conn)?;
        pending.retain(|key| !touched.contains(key));
        write_pending_native_on(conn, &pending)
    })?;
    Ok(())
}

/// Record conflict bodies in the same transaction as the import. WebDAV `run` replaces
/// `sync_conflicts`, so the selectable source stays in `bundle_conflicts`.
fn retain_bundle_conflicts(
    conn: &Connection,
    store: &dyn CredentialStore,
    draft: &ImportDraft,
    current: &BTreeMap<String, PortableEntity>,
    applied: &BTreeSet<String>,
    conflicts: &BTreeSet<String>,
    created: &mut Vec<String>,
) -> Result<Vec<String>, String> {
    let existing = sync::read_bundle_holds_on(conn)?;
    if existing.is_empty() && conflicts.is_empty() {
        return Ok(Vec::new());
    }
    let mut retired = Vec::new();
    let mut holds = Vec::new();
    for hold in existing {
        if applied.contains(&hold.key) || conflicts.contains(&hold.key) {
            retired.extend(hold.secret_ids.iter().cloned());
            continue;
        }
        holds.push(hold);
    }
    for key in conflicts {
        let incoming = draft.snapshot.entities.iter().find(|entity| entity.key() == *key).ok_or("冲突资料缺失")?;
        let digest = incoming.digest()?;
        let (entity, secret_ids) = seal_conflict_entity(store, incoming)?;
        created.extend(secret_ids.iter().cloned());
        let local = draft.name_baseline.get(key).and_then(|(local_key, _)| current.get(local_key)).or_else(|| current.get(key));
        holds.push(sync::BundleHold {
            key: key.clone(),
            label: local.map(PortableEntity::label).unwrap_or_else(|| incoming.label()),
            local_present: local.is_some(),
            local_digest: local.map(PortableEntity::digest).transpose()?.unwrap_or_default(),
            local_key: local.filter(|local| local.key() != *key).map(PortableEntity::key),
            version_id: format!("bundle:{digest}"),
            digest,
            at: sync::now(),
            entity,
            secret_ids,
        });
    }
    sync::write_bundle_holds_on(conn, &holds)?;
    Ok(retired)
}

fn abort_sealed(store: &dyn CredentialStore, created: &[String], error: String) -> Result<(PortableEntity, Vec<String>), String> {
    for id in created {
        let _ = store.delete(id);
    }
    Err(error)
}

/// Move connection and native secrets into the credential store. The stored entity is not
/// itself a snapshot; `rehydrate_conflict_entity` restores the original text before apply.
pub(crate) fn seal_conflict_entity(store: &dyn CredentialStore, incoming: &PortableEntity) -> Result<(PortableEntity, Vec<String>), String> {
    let mut entity = incoming.clone();
    let mut created = Vec::new();
    if let PortablePayload::Profile(portable) = &mut entity.payload {
        if let Some(secret) = portable.connection_secret.take() {
            let id = credential_id();
            if let Err(error) = store.put(&id, &secret) {
                return abort_sealed(store, &created, error);
            }
            created.push(id.clone());
            let Some(connection) = portable.profile.connection.as_mut() else {
                return abort_sealed(store, &created, "连接密钥缺少连接资料".into());
            };
            connection.secret_ref = Some(id);
        }
        for (role, values) in std::mem::take(&mut portable.native_secrets) {
            for (name, secret) in values {
                let id = credential_id();
                if let Err(error) = store.put(&id, &secret) {
                    return abort_sealed(store, &created, error);
                }
                created.push(id.clone());
                portable.profile.native_credentials.entry(role.clone()).or_default().insert(name, id);
            }
        }
    }
    Ok((entity, created))
}

pub(crate) fn rehydrate_conflict_entity(store: &dyn CredentialStore, sealed: &PortableEntity) -> Result<PortableEntity, String> {
    let mut entity = sealed.clone();
    if let PortablePayload::Profile(portable) = &mut entity.payload {
        if let Some(connection) = portable.profile.connection.as_mut() {
            if let Some(id) = connection.secret_ref.take() {
                portable.connection_secret = Some(store.get(&id)?);
            }
        }
        let credentials = std::mem::take(&mut portable.profile.native_credentials);
        for (role, names) in credentials {
            let mut values = BTreeMap::new();
            for (name, id) in names {
                values.insert(name, store.get(&id)?);
            }
            if !values.is_empty() {
                portable.native_secrets.insert(role, values);
            }
        }
    }
    Ok(entity)
}

/// Observe committed portable rows without reading secrets. Metadata-only syncs emit nothing;
/// committed rows still notify consumers when a later target or network operation fails.
pub fn with_change_notification<T, E>(db: &Database, notify: impl FnOnce(), action: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
    fn fingerprint(db: &Database) -> Result<Vec<u8>, String> {
        // Hashes every synchronized row, twice per run: never on the writer connection.
        db.with_read_connection(|conn| {
            let mut digest = Sha256::new();
            for sql in [
                "SELECT value FROM app_settings WHERE key='preferences'",
                "SELECT data FROM native_profiles ORDER BY id",
                "SELECT data FROM common_configs ORDER BY tool",
                "SELECT json_array(id,name,path,preferred_tool) FROM projects ORDER BY id",
                "SELECT json_array(project_id,tool,model) FROM project_tool_models ORDER BY project_id,tool",
                "SELECT json_array(id,kind,title,body,category,project_id,version,updated_at) FROM library_items ORDER BY id",
                "SELECT json_array(library_id,scope_json,tags_json) FROM prompt_metadata ORDER BY library_id",
                "SELECT json_array(id,name,revision) FROM workspace_projects ORDER BY id",
                "SELECT json_array(id,name) FROM workspace_repositories ORDER BY id",
                "SELECT json_array(workspace_id,repository_id,favorite) FROM workspace_members ORDER BY workspace_id,repository_id",
                "SELECT json_array(id,repository_id,host_id,path,native_project_id,target_id) FROM workspace_locations ORDER BY id",
                "SELECT json_array(workspace_id,repository_id,location_id) FROM workspace_member_locations ORDER BY workspace_id,repository_id,location_id",
                "SELECT json_array(project_id,workspace_id,repository_id) FROM workspace_legacy_map ORDER BY project_id",
                "SELECT data_json FROM mcp_definitions ORDER BY id",
                "SELECT json_array(id,name,description,digest,files_json) FROM skill_packages ORDER BY id",
                "SELECT data FROM auth_accounts ORDER BY id",
                "SELECT json_array(scope_key,tool,profile_id,context_id) FROM applied_bindings WHERE scope_key='global' OR scope_key LIKE 'project:%' ORDER BY tool, scope_key",
                "SELECT json_array(id,name,protocol,data_json,updated_at) FROM acp_launch_presets ORDER BY id",
            ] {
                digest.update(sql.as_bytes());
                for row in read_rows(conn, sql, |row| row.get::<_, String>(0))? {
                    digest.update((row.len() as u64).to_le_bytes());
                    digest.update(row.as_bytes());
                }
            }
            Ok(digest.finalize().to_vec())
        })
    }
    let before = fingerprint(db);
    let result = action();
    // If observation itself failed, refresh conservatively to expose any committed changes.
    if before.is_err() || match fingerprint(db) { Ok(after) => before.as_ref().ok() != Some(&after), Err(_) => true } {
        notify();
    }
    result
}

fn remember_outbox(conn: &Connection, key: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO sync_outbox (id,entity_key,object_json,created_at) VALUES (?1,?1,hex(randomblob(16)),strftime('%s','now')) ON CONFLICT(id) DO UPDATE SET object_json=excluded.object_json, created_at=excluded.created_at",
        [key],
    )
    .map(|_| ())
    .map_err(|error| error.to_string())
}

pub(crate) fn binding_id(tool: &str, scope_key: &str) -> String {
    let scope_key = paths::encode_scope(scope_key);
    let raw = format!("{tool}\u{1f}{scope_key}");
    if raw.len() <= 200 {
        raw
    } else {
        crate::hex_lower(&Sha256::digest(raw.as_bytes()))
    }
}

fn valid_auth_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains(':')
        && Path::new(name).components().all(|part| matches!(part, Component::Normal(_)))
}

fn normalize_account_digest(account: &mut crate::accounts::AuthAccount) {
    account.pending_login = None;
    account.version = 0;
    account.checked_at = None;
    let contexts = account.context.iter_mut().chain(account.retired_contexts.iter_mut());
    for context in contexts {
        context.history_roots.clear();
        context.root.clear();
        context.config_root.clear();
        context.resource_root.clear();
        context.environment.clear();
        context.cli_args.clear();
        context.remove_environment.clear();
        context.auth_files = context.auth_files.iter().filter_map(|path| path.file_name().map(PathBuf::from)).collect();
        context.auth_files.sort();
        context.auth_files.dedup();
    }
}

fn auth_read_blocker(account: &crate::accounts::AuthAccount, detail: String) -> RestoreBlocker {
    RestoreBlocker::plain(
        format!("account:{}", account.id),
        account.label.clone(),
        "relogin",
        detail,
    )
}

fn is_auth_read_blocker(item: &RestoreBlocker) -> bool {
    item.detail.contains("不能当作已导出")
}

fn persist_auth_read_blockers(db: &Database, collected: &Collected) -> Result<(), String> {
    let readable = &collected.readable_entity_keys;
    let blocked = &collected.blocked_entities;
    let mut current = load_blockers(db)?;
    let stale = current.iter().any(|item| {
        is_auth_read_blocker(item)
            && (readable.iter().any(|key| key == &item.key) || blocked.iter().any(|issue| issue.key == item.key))
    });
    if blocked.is_empty() && !stale {
        return Ok(());
    }
    current.retain(|item| {
        !is_auth_read_blocker(item)
            || (!readable.iter().any(|key| key == &item.key) && !blocked.iter().any(|issue| issue.key == item.key))
    });
    current.extend(blocked.iter().cloned());
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key,value) VALUES ('sync_blockers',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(&current).map_err(|error| error.to_string())?],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

fn auth_relative(root: &Path, path: &Path) -> String {
    let Ok(relative) = path.strip_prefix(root) else {
        return String::new();
    };
    if relative.as_os_str().is_empty()
        || relative.components().any(|part| !matches!(part, Component::Normal(_)))
    {
        return String::new();
    }
    let text = relative
        .components()
        .filter_map(|part| match part {
            Component::Normal(value) => value.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    if text.is_empty() || text.len() > 240 {
        String::new()
    } else {
        text
    }
}

fn safe_auth_relative(relative: &str) -> Option<PathBuf> {
    if relative.is_empty() || relative.len() > 240 || relative.contains('\\') {
        return None;
    }
    let path = Path::new(relative);
    if path.is_absolute() || path.components().any(|part| !matches!(part, Component::Normal(_))) {
        return None;
    }
    Some(path.to_path_buf())
}

fn portable_account(mut account: crate::accounts::AuthAccount) -> AccountRead {
    account.pending_login = None;
    // A credential database that also stores unrelated native state cannot be
    // copied as one auth file. Without an evidence-backed per-login selector the
    // account is held with a blocker instead of exporting the whole database.
    if let Ok(adapter) = crate::adapters::accounts::get(&account.tool_id) {
        if adapter.auth_export_policy() == crate::adapters::accounts::AuthExportPolicy::SharedDatabase
        {
            let detail = format!(
                "账号 {} 的认证材料存放在混存数据库中，无法按账号安全筛选，不能当作已导出；未复制整库。{}",
                account.label,
                adapter.capability().reason
            );
            return AccountRead::Blocked(auth_read_blocker(&account, detail));
        }
    }
    let mut auth_files = Vec::new();
    let mut listed = false;
    let label = account.label.clone();
    let contexts = account.context.iter_mut().chain(account.retired_contexts.iter_mut());
    for context in contexts {
        for path in &context.auth_files {
            listed = true;
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                return AccountRead::Blocked(auth_read_blocker(&account, format!("账号 {label} 的认证文件名无效，不能当作已导出")));
            };
            if !valid_auth_name(name) {
                return AccountRead::Blocked(auth_read_blocker(&account, format!("账号 {label} 的认证文件名无效，不能当作已导出")));
            }
            // Adapter auth lists include candidates that are not this login.
            // A missing candidate is not login material. A present file that
            // cannot be read still blocks only this account.
            let metadata = match fs::metadata(path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return AccountRead::Blocked(auth_read_blocker(&account, format!("账号 {label} 的认证文件无法读取，不能当作已导出"))),
            };
            if metadata.len() > 4 * 1024 * 1024 {
                return AccountRead::Blocked(auth_read_blocker(&account, format!("账号 {label} 的认证文件超过 4MiB，不能当作已导出")));
            }
            let bytes = match fs::read(path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return AccountRead::Blocked(auth_read_blocker(&account, format!("账号 {label} 的认证文件无法读取，不能当作已导出"))),
            };
            auth_files.push(PortableAuthFile {
                context_id: context.id.clone(),
                name: name.to_owned(),
                relative: auth_relative(&context.root, path),
                contents: STANDARD.encode(bytes),
            });
        }
    }
    if account.state == crate::accounts::AccountState::SignedIn && auth_files.is_empty() && listed {
        return AccountRead::Blocked(auth_read_blocker(&account, format!("账号 {label} 的认证文件无法读取，不能当作已导出")));
    }
    auth_files.sort_by(|left, right| {
        (&left.context_id, &left.name, &left.relative).cmp(&(&right.context_id, &right.name, &right.relative))
    });
    auth_files.dedup_by(|left, right| {
        left.context_id == right.context_id && left.name == right.name && left.relative == right.relative
    });
    normalize_account_digest(&mut account);
    AccountRead::Ready(Box::new(account), auth_files)
}

/// Re-read login files and drop a stale "cannot export" blocker once a file can be read.
pub fn refresh_auth_read_blockers(db: &Database) -> Result<(), String> {
    let texts = db.with_connection(|conn| {
        read_rows(conn, "SELECT data FROM auth_accounts ORDER BY id", |row| row.get::<_, String>(0))
    })?;
    let mut blocked = Vec::new();
    let mut readable = Vec::new();
    for text in texts {
        let account: crate::accounts::AuthAccount = serde_json::from_str(&text).map_err(|_| "账号格式错误".to_string())?;
        match portable_account(account) {
            AccountRead::Ready(account, _) => readable.push(format!("account:{}", account.id)),
            AccountRead::Blocked(blocker) => blocked.push(blocker),
        }
    }
    persist_auth_read_blockers(
        db,
        &Collected {
            snapshot: PortableSnapshot { schema_version: SNAPSHOT_VERSION, entities: Vec::new() },
            blocked_entities: blocked,
            readable_entity_keys: readable,
        },
    )
}

fn account_without_context(account: &crate::accounts::AuthAccount) -> crate::accounts::AuthAccount {
    let mut account = account.clone();
    account.pending_login = None;
    account.context = None;
    account.retired_contexts.clear();
    account.version = 1;
    account
}

fn login_executable(db: &Database, tool: &str, home: &Path) -> Option<PathBuf> {
    if let Some(path) = tool_choice(db, tool) {
        return Some(path);
    }
    // Unit tests must not probe the developer PATH. Production uses the account executable check.
    #[cfg(test)]
    {
        let _ = (db, home);
        None
    }
    #[cfg(not(test))]
    {
        crate::accounts::native::executable(db, home, tool).ok()
    }
}

fn place_account(
    db: &Database,
    portable: &PortableAccount,
    registry: &Registry,
    home: &Path,
    base: &Path,
) -> (crate::accounts::AuthAccount, Vec<PathBuf>, Vec<RestoreBlocker>) {
    let mut account = portable.account.clone();
    account.pending_login = None;
    account.version = 1;
    let mut written = Vec::new();
    let mut issues = Vec::new();
    // Importing a shared credential database as whole-file auth material would
    // write unrelated native state into a new account. Keep the account row
    // unverified and report a blocker without creating any file.
    if let Ok(adapter) = crate::adapters::accounts::get(&account.tool_id) {
        if adapter.auth_export_policy() == crate::adapters::accounts::AuthExportPolicy::SharedDatabase
        {
            let detail = format!(
                "账号 {} 的认证存储在混存数据库中，未安全筛选出该账号的认证记录，不能按整库恢复。{}",
                account.label,
                adapter.capability().reason
            );
            let mut stored = account_without_context(&account);
            stored.state = crate::accounts::AccountState::Error;
            stored.detail = Some(detail.clone());
            issues.push(RestoreBlocker::plain(
                format!("account:{}", account.id),
                account.label.clone(),
                "relogin",
                detail,
            ));
            return (stored, Vec::new(), issues);
        }
    }
    let sources: Vec<_> = account.context.iter().cloned().chain(account.retired_contexts.iter().cloned()).collect();
    let retired_ids: BTreeSet<_> = account.retired_contexts.iter().map(|context| context.id.clone()).collect();
    let primary_id = account.context.as_ref().map(|context| context.id.clone());
    let mut placed = Vec::new();
    for source in sources {
        let root = base.join("accounts").join(&source.id);
        let mut local = match crate::accounts::context::context_at_registered(registry, root, &account.tool_id, source.id.clone()) {
            Ok(local) => local,
            Err(error) => {
                issues.push(RestoreBlocker::plain(
                    format!("account:{}", account.id),
                    account.label.clone(),
                    "relogin",
                    error,
                ));
                continue;
            }
        };
        let mut rejected = Vec::new();
        let mut placed_paths = Vec::new();
        for file in portable.auth_files.iter().filter(|file| file.context_id == source.id && !file.relative.is_empty()) {
            let Some(relative) = safe_auth_relative(&file.relative) else {
                issues.push(RestoreBlocker::plain(format!("account:{}", account.id), account.label.clone(), "relogin", format!("认证文件 {} 的位置无效", file.name)));
                continue;
            };
            // AppData/XDG/macOS layouts can differ for the same CLI. Prefer
            // the receiver adapter's unique auth-file destination, not the
            // source platform's relative layout. Ambiguous names retain their
            // recorded relative location instead of overwriting another file.
            let matching: Vec<_> = local.auth_files.iter()
                .filter(|path| path.file_name().and_then(|name| name.to_str()) == Some(file.name.as_str()))
                .collect();
            let unique_source = portable.auth_files.iter()
                .filter(|other| other.context_id == source.id && other.name == file.name).count() == 1;
            let path = if unique_source && matching.len() == 1 {
                matching[0].clone()
            } else {
                local.root.join(relative)
            };
            match STANDARD.decode(&file.contents) {
                Ok(bytes) => {
                    if let Some(parent) = path.parent() {
                        if fs::create_dir_all(parent).is_err() {
                            issues.push(RestoreBlocker::plain(format!("account:{}", account.id), account.label.clone(), "relogin", format!("无法创建认证目录 {}", parent.display())));
                            continue;
                        }
                    }
                    if let Err(error) = fs::write(&path, &bytes) {
                        issues.push(RestoreBlocker::plain(format!("account:{}", account.id), account.label.clone(), "relogin", format!("无法写入认证文件：{error}")));
                    } else {
                        if !local.auth_files.iter().any(|item| item == &path) {
                            local.auth_files.push(path.clone());
                        }
                        placed_paths.push(path.clone());
                        written.push(path);
                    }
                }
                Err(_) => issues.push(RestoreBlocker::plain(format!("account:{}", account.id), account.label.clone(), "relogin", format!("认证文件 {} 损坏", file.name))),
            }
        }
        let mut claimed_names = BTreeSet::new();
        for path in &placed_paths {
            if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                claimed_names.insert(name.to_owned());
            }
        }
        let candidates = local.auth_files.clone();
        for prefer_existing in [true, false] {
            for path in &candidates {
                if placed_paths.iter().any(|item| item == path) {
                    continue;
                }
                let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                    rejected.push(path.clone());
                    continue;
                };
                if claimed_names.contains(name) {
                    if !path.is_file() {
                        rejected.push(path.clone());
                    }
                    continue;
                }
                if prefer_existing != path.is_file() {
                    continue;
                }
                // A name without its own directory is written once. Other adapter
                // paths that only share the file name stay untouched.
                let Some(file) = portable.auth_files.iter().find(|file| file.context_id == source.id && file.name == name && file.relative.is_empty()) else {
                    if !prefer_existing && !path.is_file() {
                        rejected.push(path.clone());
                    }
                    continue;
                };
                match STANDARD.decode(&file.contents) {
                    Ok(bytes) => {
                        if let Some(parent) = path.parent() {
                            if fs::create_dir_all(parent).is_err() {
                                issues.push(RestoreBlocker::plain(format!("account:{}", account.id), account.label.clone(), "relogin", format!("无法创建认证目录 {}", parent.display())));
                                rejected.push(path.clone());
                                continue;
                            }
                        }
                        if let Err(error) = fs::write(path, &bytes) {
                            issues.push(RestoreBlocker::plain(format!("account:{}", account.id), account.label.clone(), "relogin", format!("无法写入认证文件：{error}")));
                            rejected.push(path.clone());
                        } else {
                            claimed_names.insert(name.to_owned());
                            written.push(path.clone());
                        }
                    }
                    Err(_) => {
                        issues.push(RestoreBlocker::plain(format!("account:{}", account.id), account.label.clone(), "relogin", format!("认证文件 {name} 损坏")));
                        rejected.push(path.clone());
                    }
                }
            }
        }
        // A failed path must not stay on the account, or the next collect blocks on a missing file.
        local.auth_files.retain(|path| !rejected.iter().any(|item| item == path));
        placed.push(local);
    }
    account.context = primary_id.as_ref().and_then(|id| placed.iter().find(|context| &context.id == id).cloned());
    account.retired_contexts = placed.into_iter().filter(|context| retired_ids.contains(&context.id)).collect();
    if account.state == crate::accounts::AccountState::SignedIn {
        if let Some(context) = &account.context {
            if let Some(executable) = login_executable(db, &account.tool_id, home) {
                if executable.is_file() {
                    match crate::accounts::native::observe(&executable, context) {
                        Ok(observation) if observation.state == crate::accounts::AccountState::SignedIn => {}
                        Ok(observation) => issues.push(RestoreBlocker::plain(
                            format!("account:{}", account.id),
                            account.label.clone(),
                            "relogin",
                            observation.detail.unwrap_or_else(|| "登录被拒绝，材料已保留，需要重新登录".into()),
                        )),
                        Err(error) => issues.push(RestoreBlocker::plain(
                            format!("account:{}", account.id),
                            account.label.clone(),
                            "relogin",
                            format!("登录未被接受，材料已保留：{error}"),
                        )),
                    }
                }
            }
        }
    }
    (account, written, issues)
}

fn tool_choice(db: &Database, tool: &str) -> Option<PathBuf> {
    db.with_connection(|conn| {
        conn.query_row("SELECT path FROM installation_choices WHERE tool=?1", [tool], |row| row.get::<_, String>(0))
            .optional()
            .map_err(|error| error.to_string())
    }).ok().flatten().map(PathBuf::from)
}

fn apply_active_bindings(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    home: &Path,
    touched: &BTreeSet<String>,
) -> Vec<RestoreBlocker> {
    let relevant = touched.iter().any(|key| {
        key.starts_with("profile:") || key.starts_with("binding:") || key.starts_with("common:") || key.starts_with("project:") || key.starts_with("account:")
    });
    if !relevant {
        return Vec::new();
    }
    let (project_paths, account_tools) = db.with_connection(|conn| {
        let projects = read_rows(conn, "SELECT id,path FROM projects WHERE path IS NOT NULL", |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        let accounts = read_rows(conn, "SELECT id,tool FROM auth_accounts", |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        Ok::<_, String>((projects, accounts))
    }).unwrap_or_default();
    let project_paths: BTreeSet<String> = project_paths.into_iter()
        .filter(|(id, _)| touched.contains(&format!("project:{id}")))
        .map(|(_, path)| path)
        .collect();
    let account_tools: BTreeSet<String> = account_tools.into_iter()
        .filter(|(id, _)| touched.contains(&format!("account:{id}")))
        .map(|(_, tool)| tool)
        .collect();
    let rows = db.with_connection(|conn| {
        read_rows(conn, "SELECT scope_key,tool,profile_id FROM applied_bindings WHERE scope_key='global' OR scope_key LIKE 'project:%' ORDER BY tool, scope_key",
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))
    }).unwrap_or_default();
    let mut issues = Vec::new();
    for (scope_key, tool, profile_id) in rows {
        let binding_key = format!("binding:{}", binding_id(&tool, &scope_key));
        let profile_key = format!("profile:{profile_id}");
        let common_key = format!("common:{tool}");
        let selected = touched.contains(&binding_key)
            || touched.contains(&profile_key)
            || touched.contains(&common_key)
            || scope_key.strip_prefix("project:").is_some_and(|path| project_paths.contains(path))
            || account_tools.contains(&tool);
        if !selected {
            continue;
        }
        let label = format!("{tool} 活动配置");
        let scope = if scope_key == "global" {
            Ok((crate::native::adapter::Scope::Global, None))
        } else if let Some(path) = scope_key.strip_prefix("project:") {
            let path = PathBuf::from(path);
            if path.is_dir() {
                Ok((crate::native::adapter::Scope::Project, Some(path)))
            } else {
                issues.push(RestoreBlocker::missing_dir(
                    binding_key,
                    label,
                    "relink",
                    path.display().to_string(),
                ));
                continue;
            }
        } else {
            Err("不支持的活动范围".into())
        };
        let result = scope.and_then(|(scope, project)| {
            let custom = tool_choice(db, &tool);
            crate::native::apply::apply_registered_profile(registry, db, store, &tool, &profile_id, scope, home, project.as_deref(), custom.as_deref(), true)
                .map(|_| ())
        });
        if let Err(error) = result {
            issues.push(RestoreBlocker::plain(
                binding_key,
                label,
                native_failure_action(&error),
                error,
            ));
        }
    }
    issues
}

pub(crate) fn load_blockers(db: &Database) -> Result<Vec<RestoreBlocker>, String> {
    db.with_connection(|conn| {
        let value: Option<String> = conn.query_row("SELECT value FROM app_settings WHERE key='sync_blockers'", [], |row| row.get(0))
            .optional().map_err(|error| error.to_string())?;
        value.map(|text| serde_json::from_str(&text).map_err(|_| "同步阻塞记录损坏".to_string())).transpose().map(|items| items.unwrap_or_default())
    })
}

fn store_blockers(db: &Database, touched: &BTreeSet<String>, issues: &[RestoreBlocker]) -> Result<(), String> {
    let mut current = load_blockers(db)?;
    current.retain(|item| !touched.contains(&item.key) && !issues.iter().any(|issue| issue.key == item.key));
    current.extend(issues.iter().cloned());
    write_blockers(db, &current)
}

fn write_blockers(db: &Database, current: &[RestoreBlocker]) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key,value) VALUES ('sync_blockers',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(current).map_err(|error| error.to_string())?],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

/// Remove one active binding from the native file after the database row is gone.
/// Failure is reported and does not restore the deleted row.
pub(crate) fn release_native_binding(
    db: &Database,
    registry: &Registry,
    tool: &str,
    scope_key: &str,
    managed_json: &str,
) -> Result<(), String> {
    let Some((home, _)) = restore_roots(db) else { return Ok(()) };
    let (scope, project) = if scope_key == "global" {
        (crate::native::adapter::Scope::Global, None)
    } else if let Some(path) = scope_key.strip_prefix("project:") {
        let path = PathBuf::from(path);
        if !path.is_dir() {
            return Err(format!("目录不存在：{}", path.display()));
        }
        (crate::native::adapter::Scope::Project, Some(path))
    } else {
        return Ok(());
    };
    let probe = crate::native::adapter::probe_registered(registry, tool, tool_choice(db, tool).as_deref(), &home, project.as_deref(), scope)?;
    if probe.native_writes.state != "supported" {
        return Err(probe.native_writes.reason.into());
    }
    let managed: BTreeMap<String, BTreeMap<String, serde_json::Value>> = serde_json::from_str(managed_json).unwrap_or_default();
    for file in &probe.native_files {
        let Some(fields) = managed.get(file.role) else { continue };
        if !file.writable || !Path::new(&file.path).is_file() { continue; }
        let kind = match file.format { "toml" => FileKind::Toml, "yaml" => FileKind::Yaml, "jsonc" => FileKind::Jsonc, _ => FileKind::Json };
        let mut text = fs::read_to_string(&file.path).map_err(|error| error.to_string())?;
        for pointer in fields.keys() {
            let path = pointer_path(pointer);
            if path.is_empty() { continue; }
            text = format::set_path(kind, &text, &path, None)?;
        }
        fs::write(&file.path, text).map_err(|error| error.to_string())?;
    }
    Ok(())
}

const PENDING_RELEASES: &str = "sync_pending_releases";

#[derive(Clone, Debug, Deserialize, Serialize)]
struct PendingRelease {
    key: String,
    tool: String,
    scope_key: String,
    managed: String,
}

fn load_pending_releases(db: &Database) -> Result<Vec<PendingRelease>, String> {
    db.with_connection(|conn| {
        let value: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key=?1",
                [PENDING_RELEASES],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        value
            .map(|text| serde_json::from_str(&text).map_err(|_| "待释放的活动配置记录损坏".to_string()))
            .transpose()
            .map(|items| items.unwrap_or_default())
    })
}

fn store_pending_releases(db: &Database, items: &[PendingRelease]) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings (key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![PENDING_RELEASES, serde_json::to_string(items).map_err(|error| error.to_string())?],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

fn remember_pending_release(
    db: &Database,
    key: &str,
    tool: &str,
    scope_key: &str,
    managed: &str,
) -> Result<(), String> {
    let mut items = load_pending_releases(db)?;
    items.retain(|item| !(item.key == key && item.tool == tool && item.scope_key == scope_key));
    items.push(PendingRelease {
        key: key.into(),
        tool: tool.into(),
        scope_key: scope_key.into(),
        managed: managed.into(),
    });
    store_pending_releases(db, &items)
}

fn forget_pending_release(db: &Database, key: &str, tool: &str, scope_key: &str) -> Result<(), String> {
    let mut items = load_pending_releases(db)?;
    let before = items.len();
    items.retain(|item| !(item.key == key && item.tool == tool && item.scope_key == scope_key));
    if items.len() == before {
        return Ok(());
    }
    store_pending_releases(db, &items)
}

fn forget_pending_releases_for_key(db: &Database, key: &str) -> Result<(), String> {
    let mut items = load_pending_releases(db)?;
    let before = items.len();
    items.retain(|item| item.key != key);
    if items.len() == before {
        return Ok(());
    }
    store_pending_releases(db, &items)
}

fn clear_blocker(db: &Database, key: &str) -> Result<(), String> {
    let mut current = load_blockers(db)?;
    let before = current.len();
    current.retain(|item| item.key != key);
    if current.len() == before {
        return Ok(());
    }
    write_blockers(db, &current)
}

/// Clear sync/restore blockers for a locally deleted profile and its detached
/// bindings while preserving any pending native release that still needs retry.
pub(crate) fn clear_deleted_profile_blockers(
    db: &Database,
    profile_id: &str,
    removed_bindings: &[(String, String)],
) -> Result<(), String> {
    let mut keys = BTreeSet::from([format!("profile:{profile_id}")]);
    for (tool, scope_key) in removed_bindings {
        if scope_key == "global" || scope_key.starts_with("project:") {
            keys.insert(format!("binding:{}", binding_id(tool, scope_key)));
            let encoded = paths::encode_scope(scope_key);
            keys.insert(format!("binding:{}", binding_id(tool, &encoded)));
        }
    }
    let pending: BTreeSet<_> = load_pending_releases(db)?
        .into_iter()
        .map(|item| item.key)
        .collect();
    let mut blockers = load_blockers(db)?;
    let before = blockers.len();
    blockers.retain(|blocker| !keys.contains(&blocker.key) || pending.contains(&blocker.key));
    if before != blockers.len() {
        write_blockers(db, &blockers)?;
    }
    Ok(())
}

fn find_binding(db: &Database, key: &str) -> Result<Option<(String, String, String)>, String> {
    let rows = db.with_connection(|conn| {
        read_rows(
            conn,
            "SELECT scope_key,tool,profile_id FROM applied_bindings WHERE scope_key='global' OR scope_key LIKE 'project:%'",
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
        )
    })?;
    Ok(rows.into_iter().find(|(scope, tool, _)| format!("binding:{}", binding_id(tool, scope)) == key))
}

fn try_apply_binding(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    home: &Path,
    scope_key: &str,
    tool: &str,
    profile_id: &str,
) -> Result<(), String> {
    let (scope, project) = if scope_key == "global" {
        (crate::native::adapter::Scope::Global, None)
    } else if let Some(path) = scope_key.strip_prefix("project:") {
        let path = PathBuf::from(path);
        if path.is_dir() {
            (crate::native::adapter::Scope::Project, Some(path))
        } else {
            return Err(format!("目录不存在：{}", path.display()));
        }
    } else {
        return Err("不支持的活动范围".into());
    };
    let custom = tool_choice(db, tool);
    crate::native::apply::apply_registered_profile(
        registry,
        db,
        store,
        tool,
        profile_id,
        scope,
        home,
        project.as_deref(),
        custom.as_deref(),
        true,
    )
    .map(|_| ())
}

fn replace_blocker(db: &Database, key: &str, label: &str, action: &str, detail: &str) {
    record_blocker(db, RestoreBlocker::plain(key, label, action, detail));
}

/// Release one deleted binding's native fields without WebDAV.
/// Failure is remembered for a later retry. Success forgets that pending release.
/// Once the key has no pending release, its blocker is cleared — including a write
/// failure recorded before the row was deleted. A restored row is not released and
/// not cleared; the write still has to land first.
pub(crate) fn note_failed_release(
    db: &Database,
    registry: &Registry,
    entity_key: &str,
    tool: &str,
    scope_key: &str,
    managed: &str,
) -> Result<(), String> {
    if find_binding(db, entity_key)?.is_some() {
        return Ok(());
    }
    if let Err(error) = release_native_binding(db, registry, tool, scope_key, managed) {
        if let Err(remember) = remember_pending_release(db, entity_key, tool, scope_key, managed) {
            let detail = format!("{error}；未能记下待释放的活动配置：{remember}");
            replace_blocker(db, entity_key, &format!("{tool} 活动配置"), "retry", &detail);
            return Err(detail);
        }
        replace_blocker(
            db,
            entity_key,
            &format!("{tool} 活动配置"),
            native_failure_action(&error),
            &error,
        );
        return Err(error);
    }
    forget_pending_release(db, entity_key, tool, scope_key)?;
    if load_pending_releases(db)?.iter().any(|item| item.key == entity_key) {
        return Ok(());
    }
    clear_blocker(db, entity_key)
}

fn retry_pending_releases(db: &Database, registry: &Registry, blocker: &RestoreBlocker) -> Result<(), String> {
    let pending: Vec<PendingRelease> = load_pending_releases(db)?
        .into_iter()
        .filter(|item| item.key == blocker.key)
        .collect();
    if pending.is_empty() {
        return Err(blocker.detail.clone());
    }
    let mut failure = None;
    for item in pending {
        match release_native_binding(db, registry, &item.tool, &item.scope_key, &item.managed) {
            Ok(()) => forget_pending_release(db, &item.key, &item.tool, &item.scope_key)?,
            Err(error) => {
                replace_blocker(
                    db,
                    &blocker.key,
                    &format!("{} 活动配置", item.tool),
                    native_failure_action(&error),
                    &error,
                );
                failure = Some(error);
            }
        }
    }
    if load_pending_releases(db)?.iter().any(|item| item.key == blocker.key) {
        return Err(failure.unwrap_or_else(|| blocker.detail.clone()));
    }
    clear_blocker(db, &blocker.key)
}

fn retry_saved_binding(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    blocker: &RestoreBlocker,
) -> Result<(), String> {
    let Some((scope_key, tool, profile_id)) = find_binding(db, &blocker.key)? else {
        return Err(blocker.detail.clone());
    };
    let Some((home, _)) = restore_roots(db) else {
        return Err("无法定位用户目录".into());
    };
    match try_apply_binding(db, store, registry, &home, &scope_key, &tool, &profile_id) {
        Ok(()) => {
            // The restored write owns these fields now. Keeping the old release
            // would let a later retry delete them and clear a new blocker.
            forget_pending_releases_for_key(db, &blocker.key)?;
            clear_blocker(db, &blocker.key)
        }
        Err(error) => {
            replace_blocker(db, &blocker.key, &format!("{tool} 活动配置"), native_failure_action(&error), &error);
            Err(error)
        }
    }
}

fn recheck_auth_files(db: &Database, blocker: &RestoreBlocker) -> Result<(), String> {
    let id = blocker.key.strip_prefix("account:").unwrap_or(blocker.key.as_str());
    let account = crate::accounts::get(db, id)?;
    match portable_account(account) {
        AccountRead::Ready(_, _) => clear_blocker(db, &blocker.key),
        AccountRead::Blocked(next) => {
            replace_blocker(db, &next.key, &next.label, &next.action, &next.detail);
            Err(next.detail)
        }
    }
}

fn recheck_login(db: &Database, blocker: &RestoreBlocker) -> Result<(), String> {
    let id = blocker.key.strip_prefix("account:").unwrap_or(blocker.key.as_str());
    let account = crate::accounts::get(db, id)?;
    if account.pending_login.is_some() || account.state != crate::accounts::AccountState::SignedIn {
        return Err(blocker.detail.clone());
    }
    let Some(context) = account.context.as_ref() else {
        return Err(blocker.detail.clone());
    };
    let Some((home, _)) = restore_roots(db) else {
        return Err("无法定位用户目录".into());
    };
    let Some(executable) = login_executable(db, &account.tool_id, &home) else {
        return Err(blocker.detail.clone());
    };
    if !executable.is_file() {
        return Err(blocker.detail.clone());
    }
    match crate::accounts::native::observe(&executable, context) {
        Ok(observation) if observation.state == crate::accounts::AccountState::SignedIn => clear_blocker(db, &blocker.key),
        Ok(observation) => {
            let detail = observation
                .detail
                .unwrap_or_else(|| "登录被拒绝，材料已保留，需要重新登录".into());
            replace_blocker(db, &blocker.key, &blocker.label, "relogin", &detail);
            Err(detail)
        }
        Err(error) => {
            let detail = format!("登录未被接受，材料已保留：{error}");
            replace_blocker(db, &blocker.key, &blocker.label, "relogin", &detail);
            Err(detail)
        }
    }
}

/// Run the native apply or release that a blocker still owes. WebDAV is not required:
/// the saved entity is already current, and only the CLI file is unfinished.
pub(crate) fn retry_native_blocker(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    key: &str,
) -> Result<(), String> {
    let blockers = load_blockers(db)?;
    let Some(blocker) = blockers.into_iter().find(|item| item.key == key) else {
        return Ok(());
    };
    if key.starts_with("deployment:") {
        let (home, _) = restore_roots(db).ok_or("无法定位用户目录")?;
        resources::apply_pending(db, store, registry, &home)?;
        return match load_blockers(db)?.into_iter().find(|item| item.key == key) {
            Some(item) => Err(item.detail),
            None => Ok(()),
        };
    }
    if key.starts_with("profile:") && is_auth_read_blocker(&blocker) {
        collect_reported(db, store, registry)?;
        return match load_blockers(db)?.into_iter().find(|item| item.key == key) {
            Some(item) => Err(item.detail),
            None => Ok(()),
        };
    }
    if blocker.effective_selected_path().is_some() {
        return Err(blocker.detail);
    }
    // A failed release keeps the old managed fields under this same binding key.
    // Once the row is back, that release must not outrank the restored config:
    // removing the old fields is not this item finishing, and it must not clear
    // a later write failure.
    if find_binding(db, key)?.is_some() {
        return retry_saved_binding(db, store, registry, &blocker);
    }
    if load_pending_releases(db)?.iter().any(|item| item.key == key) {
        return retry_pending_releases(db, registry, &blocker);
    }
    if blocker.action == "relogin" {
        if is_auth_read_blocker(&blocker) {
            return recheck_auth_files(db, &blocker);
        }
        return recheck_login(db, &blocker);
    }
    Err(blocker.detail)
}

/// A sync whose entity digest is unchanged still has to finish native writes and releases.
pub(crate) fn finish_pending_native(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
) -> Result<(), String> {
    if let Some((home, _)) = restore_roots(db) {
        resources::apply_pending(db, store, registry, &home)?;
    }
    let keys: Vec<String> = load_blockers(db)?
        .into_iter()
        .filter(|item| {
            item.effective_selected_path().is_none()
                && matches!(item.action.as_str(), "retry" | "install")
        })
        .map(|item| item.key)
        .collect();
    for key in keys {
        let _ = retry_native_blocker(db, store, registry, &key);
    }
    Ok(())
}

fn pointer_path(pointer: &str) -> Vec<String> {
    pointer.split('/').skip(1).map(|segment| segment.replace("~1", "/").replace("~0", "~")).filter(|segment| !segment.is_empty()).collect()
}

fn directory_key(path: &str) -> String {
    let mut text = path.trim().replace('\\', "/");
    while text.len() > 1 && text.ends_with('/') {
        text.pop();
    }
    #[cfg(windows)]
    text.make_ascii_lowercase();
    text
}

const SELECTED_DIRECTORY_MARK: &str = "\n写入已选目录：";

fn selected_directory(detail: &str) -> Option<&str> {
    let path = detail.split_once(SELECTED_DIRECTORY_MARK)?.1.trim();
    if path.is_empty() { None } else { Some(path) }
}

fn native_failure_action(error: &str) -> &'static str {
    if error.contains("目录") {
        "relink"
    } else {
        apply_error_action(error)
    }
}

fn apply_error_action(error: &str) -> &'static str {
    if error.contains("未发现") || error.contains("未注册") || error.contains("不能探测") {
        "install"
    } else {
        "retry"
    }
}

fn directory_write_detail(error: &str, directory: &str) -> String {
    format!("{error}{SELECTED_DIRECTORY_MARK}{directory}")
}

fn project_bindings(db: &Database) -> Result<Vec<(String, String, String)>, String> {
    db.with_connection(|conn| {
        let mut statement = conn
            .prepare("SELECT scope_key, tool, profile_id FROM applied_bindings WHERE scope_key LIKE 'project:%' ORDER BY tool, scope_key")
            .map_err(|error| error.to_string())?;
        let collected = statement
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(collected)
    })
}

fn retarget_binding(db: &Database, tool: &str, old_scope: &str, new_scope: &str) -> Result<(), String> {
    if old_scope == new_scope {
        return Ok(());
    }
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let occupied: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM applied_bindings WHERE scope_key=?1 AND tool=?2)",
                params![new_scope, tool],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if occupied {
            tx.execute("DELETE FROM applied_bindings WHERE scope_key=?1 AND tool=?2", params![old_scope, tool])
        } else {
            tx.execute(
                "UPDATE applied_bindings SET scope_key=?1 WHERE scope_key=?2 AND tool=?3",
                params![new_scope, old_scope, tool],
            )
        }
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
}

/// A restored project binding stays on the missing directory until that project is linked.
/// Write the chosen directory first. Drop or retarget the source binding only after that
/// apply commits. A failed write leaves the source binding, so the next sync does not upload
/// a local deletion. Every failure returns the project to the old directory and keeps the
/// relink. A partial commit keeps the new directory and the CLIs that landed there. Each
/// failed CLI stays on its old scope and gets an install or retry blocker that names the
/// chosen directory, so that binding can be written there without another relink.
pub(crate) fn apply_relinked_directory(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    previous_path: &str,
    new_path: &str,
) -> Result<(), String> {
    if previous_path.trim().is_empty() {
        return Ok(());
    }
    let previous = directory_key(previous_path);
    let chosen = directory_key(new_path);
    let same_directory = previous == chosen;
    let new_scope = crate::native::apply::scope_key(
        crate::native::adapter::Scope::Project,
        Some(Path::new(new_path)),
    )?;
    let mut current = load_blockers(db)?;
    let pending_keys: BTreeSet<String> = current
        .iter()
        .filter_map(|item| {
            let path = item.effective_selected_path()?;
            (directory_key(path) == chosen).then(|| item.key.clone())
        })
        .collect();
    let rows = project_bindings(db)?;
    let matched: Vec<_> = rows
        .into_iter()
        .filter(|(scope, tool, _)| {
            let on_previous = scope.strip_prefix("project:").is_some_and(|path| directory_key(path) == previous);
            let key = format!("binding:{}", binding_id(tool, scope));
            if on_previous && scope != &new_scope {
                return true;
            }
            // A binding already on the chosen directory is committed. Include it again
            // only when a blocker still asks to write that same binding.
            if on_previous && scope == &new_scope {
                return pending_keys.contains(&key);
            }
            pending_keys.contains(&key)
        })
        .collect();
    struct FailedDirectoryWrite {
        key: String,
        tool: String,
        error: String,
    }
    let mut released_keys = Vec::new();
    let mut failures = Vec::new();
    let home = restore_roots(db).map(|(home, _)| home);
    for (scope, tool, profile_id) in &matched {
        let failure = match home.as_deref() {
            None => Some("无法定位用户目录".to_string()),
            Some(home) => {
                let custom = tool_choice(db, tool);
                crate::native::apply::apply_registered_profile(
                    registry,
                    db,
                    store,
                    tool,
                    profile_id,
                    crate::native::adapter::Scope::Project,
                    home,
                    Some(Path::new(new_path)),
                    custom.as_deref(),
                    true,
                )
                .err()
            }
        };
        // Keep the restored row until the native write commits. Deleting it first is a
        // syncable deletion even when this function still returns success.
        if let Some(error) = failure {
            failures.push(FailedDirectoryWrite {
                key: format!("binding:{}", binding_id(tool, scope)),
                tool: tool.clone(),
                error,
            });
            continue;
        }
        retarget_binding(db, tool, scope, &new_scope)?;
        released_keys.push(format!("binding:{}", binding_id(tool, scope)));
    }
    let all_written = released_keys.len() == matched.len();
    let refresh_failures = !failures.is_empty() && (same_directory || !released_keys.is_empty());
    let failed_keys: BTreeSet<String> = failures.iter().map(|item| item.key.clone()).collect();
    current.retain(|item| {
        if released_keys.iter().any(|key| key == &item.key) {
            return false;
        }
        if refresh_failures && failed_keys.contains(&item.key) {
            return false;
        }
        if (all_written || refresh_failures) && item.action == "relink" {
            if let Some(path) = item.effective_missing_path() {
                if directory_key(path) == previous {
                    return false;
                }
            }
        }
        true
    });
    if refresh_failures {
        for failure in &failures {
            current.push(RestoreBlocker::selected_dir_write_failed(
                failure.key.clone(),
                format!("{} 活动配置", failure.tool),
                apply_error_action(&failure.error),
                &failure.error,
                new_path,
            ));
        }
    }
    write_blockers(db, &current)?;
    if !matched.is_empty() && released_keys.is_empty() {
        if !same_directory {
            // relink_project already stored the new directory. Put that project back so the
            // missing-directory action can be chosen again.
            db.with_connection(|conn| {
                let mut statement = conn
                    .prepare("SELECT id, path FROM projects WHERE path IS NOT NULL")
                    .map_err(|error| error.to_string())?;
                let mut rows = statement.query([]).map_err(|error| error.to_string())?;
                let mut ids = Vec::new();
                while let Some(row) = rows.next().map_err(|error| error.to_string())? {
                    let id: String = row.get(0).map_err(|error| error.to_string())?;
                    let path: String = row.get(1).map_err(|error| error.to_string())?;
                    if directory_key(&path) == chosen {
                        ids.push(id);
                    }
                }
                drop(rows);
                for id in ids {
                    conn.execute("UPDATE projects SET path=?1 WHERE id=?2", params![previous_path, id])
                        .map_err(|error| error.to_string())?;
                }
                Ok(())
            })?;
        }
        if let Some(failure) = failures.into_iter().next() {
            return Err(failure.error);
        }
    }
    Ok(())
}

pub(crate) fn record_blocker(db: &Database, blocker: RestoreBlocker) {
    let mut current = load_blockers(db).unwrap_or_default();
    current.retain(|item| item.key != blocker.key);
    current.push(blocker);
    let _ = db.with_connection(|conn| {
        conn.execute("INSERT INTO app_settings (key,value) VALUES ('sync_blockers',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(&current).unwrap_or_else(|_| "[]".into())]).map(|_| ()).map_err(|error| error.to_string())
    });
}

#[cfg(test)]
thread_local! {
    static RESTORE_ROOTS: std::cell::RefCell<Option<(PathBuf, PathBuf)>> = const { std::cell::RefCell::new(None) };
}

fn restore_roots(db: &Database) -> Option<(PathBuf, PathBuf)> {
    #[cfg(test)]
    {
        let _ = db;
        RESTORE_ROOTS.with(|cell| cell.borrow().clone())
    }
    #[cfg(not(test))]
    {
        let home = dirs::home_dir()?;
        let base = db.with_connection(|conn| Ok(conn.path().and_then(|path| Path::new(path).parent().map(Path::to_path_buf)))).ok().flatten()?;
        Some((home, base))
    }
}

#[cfg(test)]
pub(crate) fn set_restore_roots_for_test(roots: Option<(PathBuf, PathBuf)>) {
    RESTORE_ROOTS.with(|cell| *cell.borrow_mut() = roots);
}

#[cfg(test)]
mod relink_structured_path_tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct TestCredentials(Mutex<BTreeMap<String, String>>);

    impl CredentialStore for TestCredentials {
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

    struct RootsResetGuard;
    impl Drop for RootsResetGuard {
        fn drop(&mut self) {
            set_restore_roots_for_test(None);
        }
    }

    #[test]
    fn apply_relinked_directory_matches_structured_selected_path_without_chinese_suffix() {
        let _guard = RootsResetGuard;
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("cliora.db")).unwrap();
        let credentials = TestCredentials::default();
        let home = temp.path().join("home");
        let chosen_dir = temp.path().join("chosen");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&chosen_dir).unwrap();
        set_restore_roots_for_test(Some((home, temp.path().to_path_buf())));

        let chosen_path = chosen_dir.to_string_lossy().to_string();
        let chosen_scope = crate::native::apply::scope_key(
            crate::native::adapter::Scope::Project,
            Some(Path::new(&chosen_path)),
        )
        .unwrap();
        let old_scope = "project:/missing/old-workspace".to_string();
        let codex_key = format!("binding:{}", binding_id("codex", &old_scope));

        let codex = RegisteredProfile {
            editing: None,
            authentication: crate::native::profile::ProfileAuthentication::Native,
            revision: String::new(),
            id: "codex-relink-test".into(),
            tool: "codex".into(),
            name: "Codex".into(),
            version: 1,
            inherit_common: false,
            files: BTreeMap::from([("settings".into(), "model = \"gpt-6\"\n".into())]),
            suppressed: BTreeMap::new(),
            connection: None,
            native_credentials: BTreeMap::new(),
        };
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO native_profiles (id,tool,version,data) VALUES (?1,?2,1,?3)",
                params![codex.id, codex.tool, serde_json::to_string(&codex).unwrap()],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO applied_bindings (scope_key,tool,profile_id,profile_version,managed) VALUES (?1,'codex',?2,-1,'{}')",
                params![old_scope, codex.id],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        // Blocker carries structured `selected_path` with an English `detail` and NO Chinese suffix.
        let blocker = RestoreBlocker {
            key: codex_key.clone(),
            label: "codex active config".into(),
            action: "retry".into(),
            detail: "permission denied while writing config".into(),
            code: Some("selected_directory_write_failed".into()),
            missing_path: None,
            selected_path: Some(chosen_path.clone()),
        };
        assert_eq!(selected_directory(&blocker.detail), None);
        assert_eq!(blocker.effective_selected_path(), Some(chosen_path.as_str()));
        record_blocker(&db, blocker);

        let registry = Registry::builtins().with_fixture_installation("codex", "0.160.0");
        apply_relinked_directory(&db, &credentials, &registry, &chosen_path, &chosen_path).unwrap();

        let remaining = load_blockers(&db).unwrap();
        assert!(
            !remaining.iter().any(|item| item.key == codex_key),
            "structured selected_path blocker must be matched and cleared: {remaining:?}"
        );
        let updated_scope: String = db
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT scope_key FROM applied_bindings WHERE tool='codex'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert_eq!(updated_scope, chosen_scope);
        let written = fs::read_to_string(chosen_dir.join(".codex").join("config.toml")).unwrap();
        assert!(written.contains("gpt-6"), "{written}");
    }
}

#[cfg(test)]
#[path = "../../tests/migration/migration.rs"]
mod tests;
