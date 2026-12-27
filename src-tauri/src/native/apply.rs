use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::adapter::{self, NativeFile, Scope};
use super::auth;
use super::format;
use super::profile::{self, NativeProfile, RegisteredCommon, RegisteredProfile};
use super::transaction::{self, ApplyOutcome, FieldChange, FilePatch};
use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::domain::CliId;

type Managed = BTreeMap<String, BTreeMap<String, Value>>;

const SECRET_HASH: &str = "__cliora_secret_sha256";
const REMOVED_FIELD: &str = "__cliora_removed_field";

#[derive(Debug, Default)]
pub struct NativeSecrets {
    values: BTreeMap<String, BTreeMap<String, String>>,
    removals: BTreeMap<String, BTreeSet<String>>,
}

impl NativeSecrets {
    pub(crate) fn apply_text(&self, role:&str, kind:format::FileKind, mut text:String)->Result<String,String>{
        if let Some(paths)=self.removals.get(role){for path in paths{text=format::set_path(kind,&text,&path_from_pointer(path),None)?;}}
        if let Some(values)=self.values.get(role){for(path,value)in values{text=format::set_path(kind,&text,&path_from_pointer(path),Some(&Value::String(value.clone())))?;}}
        Ok(text)
    }
    pub(crate) fn put(&mut self, role: &str, path: &[&str], value: String) {
        let pointer = pointer(
            &path
                .iter()
                .map(|part| (*part).to_owned())
                .collect::<Vec<_>>(),
        );
        if let Some(removals) = self.removals.get_mut(role) {
            removals.remove(&pointer);
        }
        self.values
            .entry(role.into())
            .or_default()
            .insert(pointer, value);
    }

    pub(crate) fn remove(&mut self, role: &str, path: &[&str]) {
        let pointer = pointer(
            &path
                .iter()
                .map(|part| (*part).to_owned())
                .collect::<Vec<_>>(),
        );
        if let Some(values) = self.values.get_mut(role) {
            values.remove(&pointer);
        }
        self.removals
            .entry(role.into())
            .or_default()
            .insert(pointer);
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.values.values().all(|values| values.is_empty())
            && self.removals.values().all(|paths| paths.is_empty())
    }
}

pub(crate) fn read_secret(id: &str, credentials: &dyn CredentialStore) -> Result<String, String> {
    if !profile::valid_connection_secret_ref(id) {
        return Err("原生密钥引用无效，请重新安全接入".into());
    }
    let secret = credentials
        .lookup(id)?
        .ok_or("本机凭据库中找不到原生密钥，请重新安全接入")?;
    if secret.is_empty() {
        return Err("原生密钥为空，请重新安全接入".into());
    }
    Ok(secret)
}

fn native_secrets_for_documents(registry: &crate::adapters::Registry, profile: &RegisteredProfile, scope: Scope, credentials: &dyn CredentialStore, documents: &BTreeMap<String, Value>) -> Result<NativeSecrets, String> {
    let adapter = registry
        .get(&profile.tool)
        .ok_or("未注册的 CLI 适配器，不能应用")?;
    for (role, entries) in &profile.native_credentials {
        for (name, id) in entries {
            if !adapter.accepts_native_credential(role, name)
                || !profile::valid_connection_secret_ref(id)
            {
                return Err("原生凭据标识无效，请重新安全接入".into());
            }
        }
    }
    let mut result = NativeSecrets::default();
    if matches!(profile.authentication, profile::ProfileAuthentication::OAuth { .. }) {
        if profile.connection.is_some() || !profile.native_credentials.is_empty() { return Err("OAuth 配置不能包含 API Key".into()); }
        if profile.tool == "claude_code" {
            for role in ["settings", "local_settings"].into_iter().filter(|role| *role == "settings" || scope == Scope::Project) {
                for name in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"] { result.remove(role, &["env",name]); }
                result.remove(role, &["apiKeyHelper"]);
            }
        }
        return Ok(result);
    }
    adapter.restore_imported_secrets(profile, scope, credentials, &mut result)?;
    adapter.write_connection_secret_for_documents(profile, scope, credentials, &mut result, documents)?;
    Ok(result)
}

fn managed_value(value: Option<&Value>, marker: Option<&Value>, integrity: &[u8; 32]) -> bool {
    match marker {
        Some(Value::Object(map)) if map.get(REMOVED_FIELD) == Some(&Value::Bool(true)) => {
            value.is_none()
        }
        Some(Value::Object(map))
            if map.len() == 1 && map.get(SECRET_HASH).and_then(Value::as_str).is_some() =>
        {
            value.and_then(Value::as_str).is_some_and(|secret| {
                map.get(SECRET_HASH).and_then(Value::as_str)
                    == Some(transaction::keyed_fingerprint(integrity, secret.as_bytes()).as_str())
            })
        }
        _ => value == marker,
    }
}

/// Advisory status only. Use the fields actually committed by apply, not a newly
/// projected profile. Do not read credentials or compare secret hashes for a badge;
/// a secret slot is judged only by the adapter's shape check against the applied connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AppliedFileState { Unchecked, Unchanged, Changed, Unknown }

pub fn applied_file_state(adapter: &dyn crate::adapters::CliAdapter, binding: Option<&AppliedBinding>, files: &[NativeFile]) -> AppliedFileState {
    let Some(binding) = binding.filter(|binding| binding.applied_profile_available && binding.profile_version > 0) else {
        return AppliedFileState::Unchecked;
    };
    let connection = binding.applied_profile.as_ref().and_then(|snapshot| snapshot.runtime_profile.connection.as_ref());
    let mut checked = false;
    let mut unknown = false;
    for (role, fields) in &binding.managed {
        let (mut secrets, visible): (Vec<_>, Vec<_>) = fields.iter().partition(|(_, value)| value.get(SECRET_HASH).is_some());
        if connection.is_none() { secrets.clear(); }
        if visible.is_empty() && secrets.is_empty() { continue; }
        // Secret slots alone never make the state unknown; they only add the adapter's shape check.
        let required = !visible.is_empty();
        let Some(file) = files.iter().find(|file| file.role == role && !file.sensitive) else {
            unknown |= required;
            continue;
        };
        let kind = match file.format {
            "toml" => format::FileKind::Toml,
            "json" => format::FileKind::Json,
            "jsonc" => format::FileKind::Jsonc,
            "yaml" => format::FileKind::Yaml,
            _ => { unknown |= required; continue; }
        };
        let document = transaction::read_native(Path::new(&file.path))
            .and_then(|text| format::parse(kind, text.trim_start_matches('\u{feff}')));
        let Ok(document) = document else { unknown |= required; continue; };
        checked |= required;
        for (pointer, expected) in visible {
            let path = path_from_pointer(pointer);
            let actual = path.iter().try_fold(&document, |value, part| value.get(part));
            let matches = if expected.get(REMOVED_FIELD) == Some(&Value::Bool(true)) {
                actual.is_none()
            } else { actual == Some(expected) };
            if !matches { return AppliedFileState::Changed; }
        }
        if let Some(connection) = connection {
            for (pointer, _) in secrets {
                let path = path_from_pointer(pointer);
                let actual = path.iter().try_fold(&document, |value, part| value.get(part));
                if actual.is_some_and(|value| adapter.outdated_applied_secret(connection, role, &path, value)) {
                    return AppliedFileState::Changed;
                }
            }
        }
    }
    if unknown { AppliedFileState::Unknown }
    else if checked { AppliedFileState::Unchanged }
    else { AppliedFileState::Unchecked }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedBinding {
    pub scope_key: String,
    pub context_id: Option<String>,
    pub tool: String,
    pub profile_id: String,
    pub profile_version: u64,
    pub managed: Managed,
    #[serde(default)]
    pub common_version: Option<u64>,
    #[serde(default)]
    pub common_revision: Option<String>,
    #[serde(default, skip_serializing)]
    pub applied_profile: Option<AppliedProfileSnapshot>,
    pub applied_profile_available: bool,
    pub applied_summary: Option<AppliedSummary>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
pub struct AppliedSummary {
    pub authentication: profile::ProfileAuthentication,
    pub provider_id: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub context_id: Option<String>,
    pub profile_version: u64,
    pub profile_revision: String,
}

/// One last-success snapshot, never a profile history. Runtime fields are
/// frozen effective values; source fields retain the original inheritance layer.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedProfileSnapshot {
    pub source_profile: RegisteredProfile,
    pub runtime_profile: RegisteredProfile,
    #[serde(default)]
    pub model_summary: Option<super::configuration::ModelSummary>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePreview {
    pub documents: BTreeMap<String, Value>,
    pub rendered: BTreeMap<String, String>,
    pub sources: BTreeMap<String, BTreeMap<String, String>>,
}

fn pointer(path: &[String]) -> String {
    path.iter()
        .map(|segment| format!("/{}", segment.replace('~', "~0").replace('/', "~1")))
        .collect()
}

fn path_from_pointer(pointer: &str) -> Vec<String> {
    pointer
        .split('/')
        .skip(1)
        .map(|segment| segment.replace("~1", "/").replace("~0", "~"))
        .collect()
}

pub(crate) fn flatten(value: &Value, path: &mut Vec<String>, output: &mut BTreeMap<String, Value>) {
    match value {
        Value::Object(map) if !map.is_empty() => {
            for (key, value) in map {
                path.push(key.clone());
                flatten(value, path, output);
                path.pop();
            }
        }
        _ if !path.is_empty() => {
            output.insert(pointer(path), value.clone());
        }
        _ => {}
    }
}

pub(crate) fn set_json(root: &mut Value, path: &[&str], value: Value) {
    let mut cursor = root;
    for segment in &path[..path.len() - 1] {
        if !cursor.get(*segment).is_some_and(Value::is_object) {
            cursor
                .as_object_mut()
                .unwrap()
                .insert((*segment).into(), json!({}));
        }
        cursor = cursor.get_mut(*segment).unwrap();
    }
    cursor
        .as_object_mut()
        .unwrap()
        .insert(path.last().unwrap().to_string(), value);
}

fn prune_empty_entries(root: &mut Value, collections: &[&str]) -> Vec<Vec<String>> {
    let mut removed = Vec::new();
    for collection in collections {
        if let Some(entries) = root.get_mut(*collection).and_then(Value::as_object_mut) {
            entries.retain(|name, entry| {
                if entry.as_object().is_some_and(serde_json::Map::is_empty) {
                    removed.push(vec![(*collection).into(), name.clone()]);
                    false
                } else {
                    true
                }
            });
        }
    }
    removed
}

#[cfg(test)]
#[allow(dead_code)]
fn connection_documents(
    tool: CliId,
    connection: &profile::Connection,
    scope: Scope,
) -> Result<BTreeMap<String, Value>, String> {
    crate::adapters::known(tool).connection_documents(connection, scope)
}

pub(crate) fn scope_key(scope: Scope, project: Option<&Path>) -> Result<String, String> {
    match scope {
        Scope::Global => Ok("global".into()),
        Scope::Project => {
            let path = project
                .ok_or("请选择项目目录")?
                .canonicalize()
                .map_err(|_| "项目目录不存在或无法访问")?;
            if !path.is_dir() {
                return Err("项目路径不是目录".into());
            }
            Ok(format!("project:{}", path.display()))
        }
    }
}

pub fn get_binding(
    db: &Database,
    tool: CliId,
    key: &str,
) -> Result<Option<AppliedBinding>, String> {
    get_registered_binding(db, tool.stable_id(), key)
}

pub fn get_registered_binding(
    db: &Database,
    tool: &str,
    key: &str,
) -> Result<Option<AppliedBinding>, String> {
    db.with_connection(|conn| {
        let row: Option<BindingRow> = conn.query_row("SELECT profile_id, profile_version, managed, context_id,common_version,common_revision,applied_profile FROM applied_bindings WHERE scope_key = ?1 AND tool = ?2", params![key, tool], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?,row.get(4)?,row.get(5)?,row.get(6)?))).optional().map_err(|e| e.to_string())?;
        row.map(|(profile_id, profile_version, managed, context_id,common_version,common_revision,applied_profile)| {
            let snapshot:Option<AppliedProfileSnapshot>=applied_profile.as_deref().map(serde_json::from_str).transpose().map_err(|_|"最后应用快照不兼容，请明确重新应用")?;
            let applied_summary=snapshot.as_ref().map(|snapshot|{
                let runtime=&snapshot.runtime_profile;
                let model_summary = snapshot.model_summary.clone().or_else(|| super::configuration::model_summary(&crate::adapters::Registry::builtins(), runtime, None).ok().flatten());
                let authentication=if matches!(runtime.authentication,profile::ProfileAuthentication::Native)&&runtime.connection.as_ref().is_some_and(|connection|connection.secret_ref.is_some()) {profile::ProfileAuthentication::ApiKey}else{runtime.authentication.clone()};
                AppliedSummary{authentication,provider_id:model_summary.as_ref().and_then(|summary|summary.provider_id.clone()).or_else(||runtime.connection.as_ref().map(|connection|connection.provider_id.clone())),base_url:runtime.connection.as_ref().map(|connection|connection.base_url.clone()),model:model_summary.map(|summary|summary.model),context_id:context_id.clone(),profile_version:snapshot.source_profile.version,profile_revision:snapshot.source_profile.revision.clone()}
            });
            Ok(AppliedBinding { context_id, scope_key: key.into(), tool: tool.into(), profile_id, profile_version: profile_version.max(0) as u64, managed: serde_json::from_str(&managed).map_err(|_| "活动配置记录损坏")?,common_version:common_version.map(|version|version.max(0) as u64),common_revision,
                applied_profile_available:snapshot.is_some(),applied_summary,applied_profile:snapshot })
        }).transpose()
    })
}

pub fn desired_documents(
    profile: &NativeProfile,
    common: Option<&profile::CommonConfig>,
    scope: Scope,
) -> Result<BTreeMap<String, Value>, String> {
    let registered = RegisteredProfile::from(profile.clone());
    let common = common.cloned().map(RegisteredCommon::from);
    desired_registered_documents(
        &crate::adapters::Registry::builtins(),
        &registered,
        common.as_ref(),
        scope,
    )
}

pub fn desired_registered_documents(
    registry: &crate::adapters::Registry,
    profile: &RegisteredProfile,
    common: Option<&RegisteredCommon>,
    scope: Scope,
) -> Result<BTreeMap<String, Value>, String> {
    let mut normalized = profile.clone();
    desired_documents_with_projection(registry, &mut normalized, common, scope, None)
}

/// The mutable projection and the document are resolved together. Application
/// keeps its original DB snapshot separately for the final transaction CAS.
/// `native_form` carries the caller-resolved form token for version-gated
/// configuration adapters; `None` keeps persisted states untouched.
fn desired_documents_with_projection(
    registry: &crate::adapters::Registry,
    profile: &mut RegisteredProfile,
    common: Option<&RegisteredCommon>,
    scope: Scope,
    native_form: Option<&str>,
) -> Result<BTreeMap<String, Value>, String> {
    super::configuration::normalize_legacy(registry, profile, scope, native_form)?;
    let adapter = registry
        .get(&profile.tool)
        .ok_or("未注册的 CLI 适配器，不能应用")?;
    let mut roles: BTreeSet<String> = profile.files.keys().cloned().collect();
    if profile.inherit_common {
        if let Some(common) = common {
            roles.extend(common.files.keys().cloned());
        }
    }
    if profile.connection.is_some() {
        for role in adapter.connection_roles() {
            roles.insert((*role).into());
        }
    }
    let mut result = BTreeMap::new();
    for role in roles {
        adapter.validate_role_scope(&role, scope)?;
        let effective = profile::resolve_registered_file(registry, profile, common, &role)?;
        result.insert(role, effective.contents);
    }
    if let Some(connection) = &profile.connection {
        if profile.editing.is_none() {
        for (role, overlay) in adapter.connection_documents_for_existing_for_version(connection, scope, &result, native_form)? {
            let existing = result.entry(role).or_insert_with(|| json!({}));
            let (merged, _) = format::resolve(existing, &overlay, &[])?;
            *existing = merged;
        }
        }
    }
    if matches!(profile.authentication, profile::ProfileAuthentication::OAuth { .. }) {
        adapter.accounts().ok_or("此 CLI 未提供账号适配")?.prepare_documents(&mut result)?;

    }
    for (role, document) in &mut result {
        adapter.normalize_applied_document(role, document);
        prune_empty_entries(document, adapter.empty_entry_collections(role));
    }
    adapter.validate_documents(scope, &result)?;
    if profile.editing.is_some() {
        super::configuration::validate_documents(registry, profile, &result, scope)?;
        return adapter.configuration().ok_or("配置编辑能力暂不可用")?.managed_documents(result, profile, scope);
    }
    Ok(result)
}

pub fn preview(
    profile: &NativeProfile,
    common: Option<&profile::CommonConfig>,
    scope: Scope,
) -> Result<NativePreview, String> {
    let registered = RegisteredProfile::from(profile.clone());
    let common = common.cloned().map(RegisteredCommon::from);
    preview_registered(
        &crate::adapters::Registry::builtins(),
        &registered,
        common.as_ref(),
        scope,
    )
}

pub fn preview_registered(
    registry: &crate::adapters::Registry,
    profile: &RegisteredProfile,
    common: Option<&RegisteredCommon>,
    scope: Scope,
) -> Result<NativePreview, String> {
    profile::validate_registered_files(registry, &profile.tool, &profile.files)?;
    profile::validate_registered_native_credentials(registry, profile)?;
    let documents = desired_registered_documents(registry, profile, common, scope)?;
    let mut sources = BTreeMap::new();
    for role in documents.keys() {
        sources.insert(
            role.clone(),
            profile::resolve_registered_file(registry, profile, common, role)?.source_by_path,
        );
    }
    if let Some(connection) = &profile.connection {
        for (role, root) in registry
            .get(&profile.tool)
            .ok_or("未注册的 CLI 适配器")?
            .connection_documents(connection, scope)?
        {
            let mut fields = BTreeMap::new();
            flatten(&root, &mut Vec::new(), &mut fields);
            let entry = sources.entry(role).or_default();
            for path in fields.keys() {
                entry.insert(path.clone(), "连接设置".into());
            }
        }
    }
    let adapter = registry.get(&profile.tool).ok_or("未注册的 CLI 适配器")?;
    let mut rendered = BTreeMap::new();
    for (role, document) in &documents {
        let kind = adapter.file_kind(role).unwrap_or(format::FileKind::Json);
        rendered.insert(role.clone(), format::render(kind, document)?);
    }
    Ok(NativePreview { documents, rendered, sources })
}

#[allow(clippy::too_many_arguments)]
pub fn apply_validated(
    db: &Database,
    credentials: &dyn CredentialStore,
    profile: &NativeProfile,
    common: Option<&profile::CommonConfig>,
    native_files: &[NativeFile],
    key: &str,
    scope: Scope,
    allow_takeover: bool,
) -> Result<ApplyOutcome, String> {
    let registered = RegisteredProfile::from(profile.clone());
    let common = common.cloned().map(RegisteredCommon::from);
    apply_registered_validated(
        &crate::adapters::Registry::builtins(),
        db,
        credentials,
        &registered,
        common.as_ref(),
        native_files,
        key,
        scope,
        allow_takeover,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn apply_registered_validated(
    registry: &crate::adapters::Registry,
    db: &Database,
    credentials: &dyn CredentialStore,
    profile: &RegisteredProfile,
    common: Option<&RegisteredCommon>,
    native_files: &[NativeFile],
    key: &str,
    scope: Scope,
    allow_takeover: bool,
) -> Result<ApplyOutcome, String> {
    apply_registered_validated_inner(registry,db,credentials,profile,common,native_files,key,scope,allow_takeover,None,None,None)
}

#[allow(clippy::too_many_arguments)]
fn apply_registered_validated_compared(
    registry:&crate::adapters::Registry,db:&Database,credentials:&dyn CredentialStore,
    profile:&RegisteredProfile,common:Option<&RegisteredCommon>,native_files:&[NativeFile],
    key:&str,scope:Scope,allow_takeover:bool,comparison:Option<&BTreeMap<String,String>>,
    native_form: Option<&str>,
)->Result<ApplyOutcome,String>{
    apply_registered_validated_inner(registry,db,credentials,profile,common,native_files,key,scope,allow_takeover,comparison,None,native_form)
}

/// Native form token for application, resolved from the probe the caller
/// already ran. Version-gated configuration adapters refuse to write when the
/// selected installation's form cannot be verified.
fn probed_native_form(
    registry: &crate::adapters::Registry,
    tool: &str,
    probe: &adapter::ToolProbe,
) -> Result<Option<String>, String> {
    let Some(port) = registry.get(tool).and_then(|adapter| adapter.configuration()) else {
        return Ok(None);
    };
    if !port.configuration_requires_version() {
        return Ok(None);
    }
    let version = super::configuration::probe_version(probe);
    port.native_form_for_version(version.as_deref())
        .map(Some)
        .ok_or_else(|| "此 CLI 的安装版本尚未核验（未验证）；已拒绝写入原生配置".into())
}

/// Field-level writes an application would make. Planning reads native files and
/// credentials but commits nothing, so comparison previews show the real outcome.
struct ApplyPlan {
    profile: RegisteredProfile,
    new_managed: Managed,
    patches: Vec<FilePatch>,
    matching_baselines: Vec<(std::path::PathBuf, String)>,
    context_key: String,
    previous_credentials: BTreeSet<String>,
    secret_pointers: BTreeMap<String, BTreeSet<String>>,
}

#[allow(clippy::too_many_arguments)]
fn apply_registered_validated_inner(
    registry: &crate::adapters::Registry, db: &Database, credentials: &dyn CredentialStore,
    profile: &RegisteredProfile, common: Option<&RegisteredCommon>, native_files: &[NativeFile],
    key: &str, scope: Scope, allow_takeover: bool, comparison: Option<&BTreeMap<String,String>>,
    binding_expectation: Option<&AppliedBinding>, native_form: Option<&str>,
) -> Result<ApplyOutcome,String> {
    let snapshot_profile = profile;
    let ApplyPlan { profile, new_managed, patches, matching_baselines, context_key, previous_credentials, .. } =
        plan_registered_application(registry, db, credentials, profile, common, native_files, key, scope, allow_takeover, comparison, native_form, false)?;
    let profile = &profile;
    commit_registered_plan(registry, db, credentials, snapshot_profile, profile, common, native_files, key, scope, binding_expectation, new_managed, patches, matching_baselines, context_key, previous_credentials)
}

/// `preview` plans for display only: it never rejects a previously managed field
/// that changed outside Cliora, because the user is about to decide explicitly.
#[allow(clippy::too_many_arguments)]
fn plan_registered_application(
    registry: &crate::adapters::Registry, db: &Database, credentials: &dyn CredentialStore,
    profile: &RegisteredProfile, common: Option<&RegisteredCommon>, native_files: &[NativeFile],
    key: &str, scope: Scope, allow_takeover: bool, comparison: Option<&BTreeMap<String,String>>,
    native_form: Option<&str>, preview: bool,
) -> Result<ApplyPlan,String> {
    let snapshot_profile = profile;
    let adapter = registry
        .get(&profile.tool)
        .ok_or("未注册的 CLI 适配器，不能应用")?;
    // Scope/credential policy runs before parsing or planning any native writes.
    adapter.reject_new_secret(snapshot_profile, scope)?;
    let mut normalized = profile.clone();
    // The apply-time installation is authoritative for the target native form;
    // a draft edited under another form must be reopened instead of mixed.
    if let Some(form) = native_form {
        if let Some(state) = normalized.editing.as_mut() {
            if state.native_form.as_deref().is_some_and(|existing| existing != form) {
                return Err("安装主版本与配置草稿的编辑形态不一致；请重新打开草稿后再保存".into());
            }
            state.native_form = Some(form.to_owned());
        }
    }
    // Legacy modelRecords meant edits to the selected supplier's existing
    // native models. At explicit application, materialize that native baseline
    // before the one-time document upgrade; never do this while viewing/saving.
    if normalized.editing.is_none() && adapter.configuration().is_some() {
        if let Some(connection) = &normalized.connection {
            let mut existing = super::configuration::documents(registry, &normalized)?;
            for role in adapter.connection_roles() {
                if !existing.contains_key(*role) || existing.get(*role).is_some_and(|value|value.as_object().is_some_and(serde_json::Map::is_empty)) {
                    if let Some(file) = native_files.iter().find(|file|file.role == *role && !file.sensitive) {
                        let text = transaction::read_native(Path::new(&file.path))?;
                        existing.insert((*role).into(), format::parse(adapter.file_kind(role)?, &text)?);
                    }
                }
            }
            for (role, overlay) in adapter.connection_documents_for_existing_for_version(connection, scope, &existing, native_form)? {
                let own = format::parse(adapter.file_kind(&role)?, normalized.files.get(&role).map(String::as_str).unwrap_or(""))?;
                let merged = format::resolve(&own, &overlay, &[])?.0;
                normalized.files.insert(role.clone(), format::render(adapter.file_kind(&role)?, &merged)?);
            }
            profile::validate_registered_files(registry, &normalized.tool, &normalized.files)?;
        }
    }
    let desired = desired_documents_with_projection(registry, &mut normalized, common, scope, native_form)?;
    let profile = &normalized;
    if let Some(previous) = &snapshot_profile.connection {
        let same_identity = profile.connection.as_ref().is_some_and(|current| {
            current.provider_id == previous.provider_id
                && current.interface_format == previous.interface_format
                && current.base_url == previous.base_url
        });
        if !same_identity && (previous.secret_ref.is_some() || previous.auth_env_var.is_some()) {
            return Err("连接身份已变化；请重新选择此目标的凭据后再应用".into());
        }
    }
    let secrets = native_secrets_for_documents(registry, profile, scope, credentials, &desired)?;
    let integrity = transaction::integrity_key(db, credentials)?;
    let context=crate::accounts::selection::current(&profile.tool);
    let context_key = if key.starts_with("project:") { key.to_owned() } else { format!("context:{}:{key}",context.as_ref().map(|ctx|ctx.id.as_str()).unwrap_or("default")) };
    let old = get_registered_binding(db, &profile.tool, &context_key)?;
    let old = if old.is_none() && context.is_none() { get_registered_binding(db,&profile.tool,key)?.filter(|binding|binding.context_id.is_none()) } else { old };
    let previous_credentials = old
        .as_ref()
        .and_then(|binding| binding.applied_profile.as_ref())
        .map(|snapshot| {
            profile::credential_refs(&snapshot.source_profile)
                .into_iter()
                .chain(profile::credential_refs(&snapshot.runtime_profile))
                .collect::<BTreeSet<_>>()
        })
        .unwrap_or_default();
    let mut new_managed = Managed::new();
    for (role, root) in &desired {
        let mut fields = BTreeMap::new();
        flatten(root, &mut Vec::new(), &mut fields);
        new_managed.insert(role.clone(), fields);
    }
    for (role, fields) in &secrets.values {
        for (pointer, secret) in fields {
            new_managed.entry(role.clone()).or_default().insert(
                pointer.clone(),
                json!({SECRET_HASH: transaction::keyed_fingerprint(&integrity, secret.as_bytes())}),
            );
        }
    }
    for (role, pointers) in &secrets.removals {
        for pointer in pointers {
            new_managed
                .entry(role.clone())
                .or_default()
                .insert(pointer.clone(), json!({REMOVED_FIELD: true}));
        }
    }
    let old_managed = old.as_ref().map(|value| &value.managed);
    let roles: BTreeSet<_> = new_managed
        .keys()
        .chain(old_managed.into_iter().flat_map(|managed| managed.keys()))
        .cloned()
        .collect();
    let mut patches = Vec::new();
    let mut matching_baselines = Vec::new();
    for role in roles {
        let native = native_files
            .iter()
            .find(|file| file.role == role)
            .ok_or_else(|| format!("当前范围没有 {role} 文件"))?;
        if !native.writable || native.sensitive {
            return Err(native.reason.unwrap_or("原生文件不可安全写入").into());
        }
        let kind = match native.format {
            "toml" => format::FileKind::Toml,
            "json" => format::FileKind::Json,
            "jsonc" => format::FileKind::Jsonc,
            "yaml" => format::FileKind::Yaml,
            _ => return Err("原生文件格式不受支持".into()),
        };
        let file_path = Path::new(&native.path);
        let baseline = transaction::read_native(file_path)?;
        if comparison.is_some_and(|files|files.get(&role)!=Some(&baseline)) {
            return Err("原生文件在比较后又发生变化，请重新比较；未覆盖任何文件".into());
        }
        matching_baselines.push((file_path.to_path_buf(), baseline.clone()));
        let original = format::parse(kind, &baseline)?;
        let mut released = Vec::new();
        if profile.editing.is_some() {
            let empty = json!({});
            let managed = adapter.configuration().ok_or("配置编辑能力暂不可用")?.managed_fields(&role, &original, desired.get(&role).unwrap_or(&empty), profile)?;
            released = managed.released;
            let fields = new_managed.entry(role.clone()).or_default();
            *fields = managed.fields.into_iter().map(|(path, value)| (path, value.unwrap_or_else(|| json!({REMOVED_FIELD: true})))).collect();
            // Credential policy remains service-owned and is applied after adapter semantics.
            if let Some(values) = secrets.values.get(&role) {
                for (path, value) in values { fields.insert(path.clone(), json!({SECRET_HASH: transaction::keyed_fingerprint(&integrity, value.as_bytes())})); }
            }
            if let Some(paths) = secrets.removals.get(&role) {
                for path in paths { fields.insert(path.clone(), json!({REMOVED_FIELD: true})); }
            }
            for path in &released {
                if secrets.values.get(&role).is_some_and(|values| values.keys().any(|key| key == path || key.starts_with(&format!("{path}/"))))
                    || secrets.removals.get(&role).is_some_and(|values| values.iter().any(|key| key == path || key.starts_with(&format!("{path}/")))) {
                    return Err("配置取消覆盖不能绕过共享凭据策略".into());
                }

            }
        } else if let Some(fields) = new_managed.get_mut(&role) { adapter.preserve_native_fields(&role, &original, fields, profile)?; }
        let detached = if profile.editing.is_some() {
            adapter.configuration().ok_or("配置编辑能力暂不可用")?.unmanaged_paths(&role, &original, desired.get(&role).unwrap_or(&json!({})), profile)?
        } else { Vec::new() };
        for path in &detached {
            let covers = |key: &String| key == path || key.starts_with(&format!("{path}/"));
            if secrets.values.get(&role).is_some_and(|values| values.keys().any(covers))
                || secrets.removals.get(&role).is_some_and(|values| values.iter().any(covers)) {
                return Err("解除配置所有权不能绕过共享凭据策略".into());
            }
            if let Some(fields) = new_managed.get_mut(&role) { fields.retain(|key, _| !covers(key)); }
        }
        let next_fields = new_managed.get(&role);
        let previous_fields = old_managed.and_then(|managed| managed.get(&role));
        let pointers: BTreeSet<_> = next_fields
            .into_iter()
            .flat_map(|map| map.keys())
            .chain(previous_fields.into_iter().flat_map(|map| map.keys()))
            .cloned()
            .collect();
        let mut changes = Vec::new();
        for pointer in pointers {
            if detached.iter().any(|path| &pointer == path || pointer.starts_with(&format!("{path}/"))) { continue; }
            let released_path = released.iter().any(|path| &pointer == path || pointer.starts_with(&format!("{path}/")));
            let path = path_from_pointer(&pointer);
            let current = path
                .iter()
                .try_fold(&original, |value, part| value.get(part));
            let old_value = previous_fields.and_then(|fields| fields.get(&pointer));
            let new_value = next_fields.and_then(|fields| fields.get(&pointer));
            // A reset restores the effective inherited value, or removes an
            // owned override to use the CLI default. Never delete an unowned native value.
            if released_path && old_value.is_none() && new_value.is_none() { continue; }
            let native_new = secrets
                .values
                .get(&role)
                .and_then(|fields| fields.get(&pointer))
                .map(|value| Value::String(value.clone()));
            let removed = new_value.is_some_and(|value| value.get(REMOVED_FIELD) == Some(&Value::Bool(true))) || secrets
                .removals
                .get(&role)
                .is_some_and(|pointers| pointers.contains(&pointer));
            let expected_new = if removed {
                None
            } else {
                native_new.as_ref().or(new_value)
            };
            if let Some(old_value) = old_value {
                if comparison.is_none() && !preview && !managed_value(current, Some(old_value), &integrity) && current != expected_new {
                    return Err(format!("上次管理的字段已被外部修改：{role}{pointer}"));
                }
            } else if current.is_some() && current != expected_new && !allow_takeover {
                return Err(format!(
                    "原生文件已有不同的字段值：{role}{pointer}；请确认接管"
                ));
            }
            if current != expected_new {
                changes.push(FieldChange {
                    path,
                    value: expected_new.cloned(),
                });
            }
        }
        if profile.editing.is_some() && adapter.configuration()
            .is_some_and(|port| port.cleanup_removed_parents())
        {
            let mut parents = BTreeSet::new();
            for change in &changes {
                if change.value.is_none() && previous_fields
                    .is_some_and(|fields| fields.contains_key(&pointer(&change.path)))
                {
                    for length in 1..change.path.len() {
                        parents.insert(change.path[..length].to_vec());
                    }
                }
            }
            let mut parents = parents.into_iter().collect::<Vec<_>>();
            parents.sort_by_key(|path| std::cmp::Reverse(path.len()));
            if !parents.is_empty() {
                let candidate = changes.iter().try_fold(baseline.clone(), |text, change|
                    format::set_path(kind, &text, &change.path, change.value.as_ref()))?;
                let mut candidate = format::parse(kind, &candidate)?;
                for path in parents {
                    let encoded = pointer(&path);
                    let related = |other: &String| other == &encoded
                        || other.starts_with(&format!("{encoded}/"))
                        || encoded.starts_with(&format!("{other}/"));
                    if desired.get(&role).and_then(|root| root.pointer(&encoded)).is_some()
                        || detached.iter().any(related)
                        || secrets.values.get(&role).is_some_and(|values| values.keys().any(related))
                        || secrets.removals.get(&role).is_some_and(|values| values.iter().any(related))
                    { continue; }
                    if candidate.pointer(&encoded).and_then(Value::as_object).is_some_and(|object| object.is_empty()) {
                        let parent = if path.len() == 1 { Some(&mut candidate) }
                            else { candidate.pointer_mut(&pointer(&path[..path.len() - 1])) };
                        if let Some(parent) = parent.and_then(Value::as_object_mut) {
                            parent.remove(path.last().unwrap());
                        }
                        changes.push(FieldChange { path, value: None });
                    }
                }
            }
        }
        let collections = adapter.empty_entry_collections(&role);
        if !collections.is_empty() {
            // Inspect the final candidate after all field edits. Removing an entry
            // earlier could discard native fields or a provider being repopulated.
            let candidate = changes.iter().try_fold(baseline.clone(), |text, change| {
                format::set_path(kind, &text, &change.path, change.value.as_ref())
            })?;
            let mut candidate = format::parse(kind, &candidate)?;
            for path in prune_empty_entries(&mut candidate, collections) {
                changes.push(FieldChange { path, value: None });
            }
        }
        // Schema repair on the final candidate: removing an owned member can leave its parent
        // in a shape the CLI rejects at startup, and older writes may have left such residue.
        if !changes.is_empty() || !baseline.trim().is_empty() {
            let candidate = changes.iter().try_fold(baseline.clone(), |text, change| {
                format::set_path(kind, &text, &change.path, change.value.as_ref())
            })?;
            let candidate = format::parse(kind, &candidate)?;
            for path in adapter.invalid_native_paths(&role, &candidate) {
                if path.is_empty() { return Err("原生文档修复不能删除整个文档".into()); }
                if !changes.iter().any(|change| change.path == path && change.value.is_none()) {
                    changes.push(FieldChange { path, value: None });
                }
            }
        }
        if profile.editing.is_some() {
            let empty_entities = adapter.configuration().ok_or("配置编辑能力暂不可用")?.empty_deleted_entities(&role, profile)?;
            if !empty_entities.is_empty() {
                let candidate = changes.iter().try_fold(baseline.clone(), |text, change| format::set_path(kind, &text, &change.path, change.value.as_ref()))?;
                let candidate = format::parse(kind, &candidate)?;
                fn empty_objects(value: &Value) -> bool { value.as_object().is_some_and(|object| object.values().all(empty_objects)) }
                for path in empty_entities {
                    if path.is_empty() { return Err("实体清理不能删除整个原生文档".into()); }
                    let encoded = pointer(&path);
                    let related = |other: &String| other == &encoded || other.starts_with(&format!("{encoded}/")) || encoded.starts_with(&format!("{other}/"));
                    if detached.iter().any(related)
                        || secrets.values.get(&role).is_some_and(|values| values.keys().any(related))
                        || secrets.removals.get(&role).is_some_and(|values| values.iter().any(related)) {
                        return Err("实体清理不能覆盖已解除的所有权或共享凭据计划".into());
                    }
                    if path.iter().try_fold(&candidate, |value, part| value.get(part)).is_some_and(empty_objects) {
                        changes.push(FieldChange { path, value: None });
                    }
                }
            }
        }
        let sensitive = secrets
            .values
            .get(&role)
            .is_some_and(|fields| !fields.is_empty())
            || previous_fields.is_some_and(|fields| {
                fields
                    .values()
                    .any(|value| value.get(SECRET_HASH).is_some())
            })
            || adapter.has_native_secret(&role, &original);
        if !changes.is_empty() || (sensitive && file_path.is_file()) {
            patches.push(FilePatch {
                path: file_path.to_path_buf(),
                kind,
                baseline,
                changes,
                sensitive,
                force_restrict: sensitive,
            });
        }
    }
    let secret_pointers = secrets.values.iter().map(|(role, fields)| (role.clone(), fields.keys().cloned().collect())).collect();
    Ok(ApplyPlan { profile: profile.clone(), new_managed, patches, matching_baselines, context_key, previous_credentials, secret_pointers })
}

#[allow(clippy::too_many_arguments)]
fn commit_registered_plan(
    registry: &crate::adapters::Registry, db: &Database, credentials: &dyn CredentialStore,
    snapshot_profile: &RegisteredProfile, profile: &RegisteredProfile, common: Option<&RegisteredCommon>,
    native_files: &[NativeFile], key: &str, scope: Scope, binding_expectation: Option<&AppliedBinding>,
    new_managed: Managed, patches: Vec<FilePatch>, matching_baselines: Vec<(std::path::PathBuf, String)>,
    context_key: String, previous_credentials: BTreeSet<String>,
) -> Result<ApplyOutcome,String> {
    let mut runtime_profile=profile.clone();
    runtime_profile.files=configuration_runtime_files(registry,profile,common,scope)?;
    runtime_profile.inherit_common=false;runtime_profile.suppressed.clear();
    let model_summary = super::configuration::model_summary(registry, &runtime_profile, None)?;
    let applied_profile=serde_json::to_string(&AppliedProfileSnapshot { source_profile:snapshot_profile.clone(),runtime_profile,model_summary }).map_err(|error|error.to_string())?;
    let common_version=if snapshot_profile.inherit_common {common.map(|common|common.version as i64)}else{None};
    let common_revision=if snapshot_profile.inherit_common {common.map(|common|common.revision.as_str())}else{None};
    let result = if patches.is_empty() {
        transaction::commit_matching(db, &matching_baselines, |tx| {
            check_apply_snapshot(tx, snapshot_profile, common)?;
            if let Some(expected)=binding_expectation {check_binding_snapshot(tx,expected)?;}
            let json = serde_json::to_string(&new_managed).map_err(|e| e.to_string())?;
            let context = crate::accounts::selection::current(&profile.tool);
            for target_key in [&context_key, &key.to_owned()] {
                tx.execute("INSERT INTO applied_bindings (scope_key, tool, profile_id, profile_version, managed, context_id,common_version,common_revision,applied_profile) VALUES (?1, ?2, ?3, ?4, ?5, ?6,?7,?8,?9) ON CONFLICT(scope_key, tool) DO UPDATE SET profile_id=excluded.profile_id, profile_version=excluded.profile_version, managed=excluded.managed, context_id=excluded.context_id,common_version=excluded.common_version,common_revision=excluded.common_revision,applied_profile=excluded.applied_profile", params![target_key, profile.tool, profile.id, profile.version as i64, json, context.as_ref().map(|ctx|&ctx.id),common_version,common_revision,applied_profile]).map_err(|e|e.to_string())?;
            }
            Ok(())
        })
    } else {
        crate::adapters::commit_registered_patches(
        registry,
        &profile.tool,
        native_files,
        db,
        credentials,
        &patches,
        |tx| {
            check_apply_snapshot(tx, snapshot_profile, common)?;
            if let Some(expected)=binding_expectation {check_binding_snapshot(tx,expected)?;}
            let json = serde_json::to_string(&new_managed).map_err(|e| e.to_string())?;
            let context = crate::accounts::selection::current(&profile.tool);
            for target_key in [&context_key, &key.to_owned()] {
                tx.execute("INSERT INTO applied_bindings (scope_key, tool, profile_id, profile_version, managed, context_id,common_version,common_revision,applied_profile) VALUES (?1, ?2, ?3, ?4, ?5, ?6,?7,?8,?9) ON CONFLICT(scope_key, tool) DO UPDATE SET profile_id=excluded.profile_id, profile_version=excluded.profile_version, managed=excluded.managed, context_id=excluded.context_id,common_version=excluded.common_version,common_revision=excluded.common_revision,applied_profile=excluded.applied_profile", params![target_key, profile.tool, profile.id, profile.version as i64, json, context.as_ref().map(|ctx|&ctx.id),common_version,common_revision,applied_profile]).map_err(|e|e.to_string())?;
            }
            Ok(())
        },
        )
    };
    if result.is_ok() {
        let current_credentials = profile::credential_refs(profile);
        for id in previous_credentials.difference(&current_credentials) {
            let _ = super::workspace::cleanup_unreferenced_credential(db, credentials, id);
        }
    }
    result
}

/// Common application supplies both trusted DB snapshots and an expected binding.
#[allow(clippy::too_many_arguments)]
pub fn apply_registered_validated_expected(
    registry:&crate::adapters::Registry,db:&Database,credentials:&dyn CredentialStore,
    profile:&RegisteredProfile,common:Option<&RegisteredCommon>,native_files:&[NativeFile],
    key:&str,scope:Scope,expected:&AppliedBinding,
)->Result<ApplyOutcome,String>{
    apply_registered_validated_inner(registry,db,credentials,profile,common,native_files,key,scope,false,None,Some(expected),None)
}
/// `applied_bindings` columns: profile_id, profile_version, managed, context_id,
/// common_version, common_revision, applied_profile.
type BindingRow = (String, i64, String, Option<String>, Option<i64>, Option<String>, Option<String>);

fn check_binding_snapshot(tx:&rusqlite::Transaction<'_>,expected:&AppliedBinding)->Result<(),String>{
    let row:Option<BindingRow>=tx.query_row(
        "SELECT profile_id,profile_version,managed,context_id,common_version,common_revision,applied_profile FROM applied_bindings WHERE tool=?1 AND scope_key=?2",
        params![expected.tool,expected.scope_key],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?,row.get(5)?,row.get(6)?))).optional().map_err(|error|error.to_string())?;
    let Some((id,version,managed,context,common_version,common_revision,snapshot))=row else{return Err("应用范围已变化，请重新查看影响范围".into());};
    let fields:Managed=serde_json::from_str(&managed).map_err(|_|"活动配置记录损坏")?;
    let snapshot:Option<AppliedProfileSnapshot>=snapshot.as_deref().map(serde_json::from_str).transpose().map_err(|_|"应用快照不兼容")?;
    if id!=expected.profile_id||version.max(0) as u64!=expected.profile_version||context!=expected.context_id
        ||common_version.map(|value|value.max(0) as u64)!=expected.common_version||common_revision!=expected.common_revision||fields!=expected.managed
        ||serde_json::to_value(snapshot).ok()!=serde_json::to_value(&expected.applied_profile).ok()
    {return Err("应用范围在提交前已变化，修改已回滚".into());}
    Ok(())
}

fn configuration_runtime_files(registry:&crate::adapters::Registry,profile:&RegisteredProfile,common:Option<&RegisteredCommon>,scope:Scope)->Result<BTreeMap<String,String>,String>{
    let adapter=registry.get(&profile.tool).ok_or("适配器未注册")?;
    let documents=if profile.inherit_common && common.is_none(){super::configuration::documents(registry,profile)?}
        else{super::configuration::effective_documents(registry,profile,common)?};
    let mut files=BTreeMap::new();
    for(role,value)in documents {adapter.validate_role_scope(&role,scope)?;files.insert(role.clone(),format::render(adapter.file_kind(&role)?,&value)?);}
    Ok(files)
}

#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct ApplyComparisonFile { pub role:String, pub format:String, pub current:String, pub proposed:Value, pub proposed_text:String }
#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct ApplyComparison { #[serde(default)] pub context_id: Option<String>, pub profile:RegisteredProfile, pub common:Option<RegisteredCommon>, pub files:Vec<ApplyComparisonFile> }

/// Credential values never enter a comparison; a planned credential write shows this.
const PREVIEW_SECRET: &str = "••••••";

/// The text each native file would hold after applying the plan. Unmanaged native
/// fields stay as they are, matching the field-level write the application makes.
fn planned_texts(plan:&ApplyPlan,native:&[NativeFile])->Result<BTreeMap<String,String>,String> {
    let mut texts=BTreeMap::new();
    for patch in &plan.patches {
        let Some(file)=native.iter().find(|file|Path::new(&file.path)==patch.path) else {continue};
        let secrets=plan.secret_pointers.get(file.role);
        let text=patch.changes.iter().try_fold(patch.baseline.clone(),|text,change|{
            let masked=change.value.is_some() && secrets.is_some_and(|pointers|pointers.contains(&pointer(&change.path)));
            let value=if masked {Some(Value::String(PREVIEW_SECRET.into()))} else {change.value.clone()};
            format::set_path(patch.kind,&text,&change.path,value.as_ref())
        })?;
        texts.insert(file.role.to_owned(),text);
    }
    Ok(texts)
}

#[cfg(test)]
fn comparison_files(native:&[NativeFile],documents:&BTreeMap<String,Value>,required:&BTreeSet<String>)->Result<Vec<ApplyComparisonFile>,String> {
    comparison_files_planned(native,documents,required,None)
}

fn comparison_files_planned(native:&[NativeFile],documents:&BTreeMap<String,Value>,required:&BTreeSet<String>,planned:Option<&BTreeMap<String,String>>)->Result<Vec<ApplyComparisonFile>,String> {
    // Writable files stay in the snapshot so apply can detect a later edit.
    // A file this profile does not own keeps its current text. An empty stand-in
    // would look like a request to delete unmanaged content such as mcpServers.
    // Dedicated native identity/credential files stay outside this editor.
    let roles:BTreeSet<_>=required.iter().cloned().chain(native.iter().filter(|file|file.writable && !file.sensitive).map(|file|file.role.to_owned())).collect();
    let mut files=Vec::new();
    for role in roles {
        let file=native.iter().find(|file|file.role==role && !file.sensitive).ok_or("当前范围的原生文件不可编辑")?;
        let kind = match file.format {
            "toml" => format::FileKind::Toml,
            "jsonc" => format::FileKind::Jsonc,
            "yaml" => format::FileKind::Yaml,
            _ => format::FileKind::Json,
        };
        let current = transaction::read_native(Path::new(&file.path))?;
        let (proposed, proposed_text) = if let Some(planned) = planned {
            let text = planned.get(&role).cloned().unwrap_or_else(|| current.clone());
            (format::parse(kind, &text).unwrap_or_else(|_| json!({})), text)
        } else if let Some(value) = documents.get(&role) {
            (value.clone(), format::render(kind, value)?)
        } else {
            (format::parse(kind, &current).unwrap_or_else(|_| json!({})), current.clone())
        };
        files.push(ApplyComparisonFile { role: role.clone(), format: file.format.into(), current, proposed, proposed_text });
    }
    Ok(files)
}

pub fn compare_registered_application(registry:&crate::adapters::Registry,db:&Database,credentials:&dyn CredentialStore,home:&Path,scope:Scope,project:Option<&Path>,profile_id:&str)->Result<ApplyComparison,String> {
    let profile=profile::get_registered_profile(db,profile_id)?;
    let _context = crate::accounts::selection::enter(crate::accounts::selection::for_profile(db, home, &profile)?);
    let common=profile::get_registered_common(db,&profile.tool)?;
    let adapter=registry.get(&profile.tool).ok_or("未注册的 CLI")?;
    let documents=desired_registered_documents(registry,&profile,common.as_ref(),scope)?;
    let previous=get_registered_binding(db,&profile.tool,&crate::accounts::selection::key(&scope_key(scope,project)?))?;
    let roles:BTreeSet<_>=documents.keys().chain(previous.iter().flat_map(|binding|binding.managed.keys())).cloned().collect();
    let native=adapter.native_files(scope,home,project,true);
    // Show what the application would really write. Without a plan (for example a
    // credential that cannot be read yet) fall back to the rendered documents.
    let planned=plan_registered_application(registry,db,credentials,&profile,common.as_ref(),&native,&scope_key(scope,project)?,scope,true,None,None,true)
        .and_then(|plan|planned_texts(&plan,&native)).ok();
    let files=comparison_files_planned(&native,&documents,&roles,planned.as_ref())?;
    Ok(ApplyComparison{context_id:crate::accounts::selection::current(&profile.tool).map(|ctx|ctx.id),profile,common,files})
}

#[allow(clippy::too_many_arguments)]
pub fn apply_compared_application(registry:&crate::adapters::Registry,db:&Database,credentials:&dyn CredentialStore,comparison:&ApplyComparison,home:&Path,scope:Scope,project:Option<&Path>,custom:Option<&Path>)->Result<ApplyOutcome,String> {
    super::maintenance::ensure_not_replacing(registry,&comparison.profile.tool)?;
    let profile=profile::get_registered_profile(db,&comparison.profile.id)?;
    let _context = crate::accounts::selection::enter(crate::accounts::selection::for_profile(db, home, &profile)?);
    if crate::accounts::selection::current(&profile.tool).map(|ctx|ctx.id)!=comparison.context_id {return Err("账号上下文已变化，请重新比较".into());}
    let common=profile::get_registered_common(db,&profile.tool)?;
    if serde_json::to_value(&profile).unwrap()!=serde_json::to_value(&comparison.profile).unwrap() || profile.inherit_common && serde_json::to_value(&common).unwrap()!=serde_json::to_value(&comparison.common).unwrap() {return Err("配置资料在比较后变化，请重新比较".into());}
    if let Some(connection)=&profile.connection {auth::verify_stored_credential(connection,credentials)?;}
    let probe=adapter::probe_registered(registry,&profile.tool,custom,home,project,scope)?;
    if probe.native_writes.state!="supported" {return Err(probe.native_writes.reason.into());}
    let native_form=probed_native_form(registry,&profile.tool,&probe)?;
    let mut baselines=BTreeMap::new();
    for file in &comparison.files {if file.current.len()>1024*1024 || baselines.insert(file.role.clone(),file.current.clone()).is_some(){return Err("比较文件无效".into());}}
    apply_registered_validated_compared(registry,db,credentials,&profile,common.as_ref(),&probe.native_files,&scope_key(scope,project)?,scope,true,Some(&baselines),native_form.as_deref())
}

/// The snapshot can become stale during probe, credential reads or file preparation.
/// Check it in the same transaction that commits the binding so imports cannot erase
/// pending state between this check and the commit. A rejected file write rolls back.
fn check_apply_snapshot(
    tx: &rusqlite::Transaction<'_>,
    profile: &RegisteredProfile,
    common: Option<&RegisteredCommon>,
) -> Result<(), String> {
    crate::accounts::validate_reapply_transaction(tx,profile)?;
    if let profile::ProfileAuthentication::OAuth { account_id } = &profile.authentication {
        let context = crate::accounts::selection::current(&profile.tool).ok_or("OAuth 应用缺少上下文")?;
        let data: String = tx.query_row("SELECT data FROM auth_accounts WHERE id=?1", [account_id], |row|row.get(0)).map_err(|_|"账号已被移除")?;
        let account: crate::accounts::AuthAccount=serde_json::from_str(&data).map_err(|_|"账号格式异常")?;
        if account.state != crate::accounts::AccountState::SignedIn || account.pending_login.is_some() || account.context.as_ref().map(|ctx|&ctx.id)!=Some(&context.id) {return Err("账号在应用期间变化，请重新应用".into());}
    }
    let current: Option<String> = tx.query_row(
        "SELECT data FROM native_profiles WHERE id=?1", [&profile.id], |row| row.get(0),
    ).optional().map_err(|error| error.to_string())?;
    let current: Option<RegisteredProfile> = current.as_deref().map(serde_json::from_str)
        .transpose().map_err(|_| "命名配置格式无法识别")?;
    let unchanged = current.as_ref().map(serde_json::to_value).transpose().map_err(|error| error.to_string())?
        == Some(serde_json::to_value(profile).map_err(|error| error.to_string())?);
    if !unchanged {
        return Err("配置资料在应用期间已变化，请重新读取后应用".into());
    }
    if profile.inherit_common {
        let current: Option<String> = tx.query_row(
            "SELECT data FROM common_configs WHERE tool=?1", [&profile.tool], |row| row.get(0),
        ).optional().map_err(|error| error.to_string())?;
        let current: Option<RegisteredCommon> = current.as_deref().map(serde_json::from_str)
            .transpose().map_err(|_| "通用配置格式无法识别")?;
        if current.as_ref().map(serde_json::to_value).transpose().map_err(|error| error.to_string())?
            != common.map(serde_json::to_value).transpose().map_err(|error| error.to_string())? {
            return Err("配置资料在应用期间已变化，请重新读取后应用".into());
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn apply_profile(
    db: &Database,
    credentials: &dyn CredentialStore,
    tool: CliId,
    profile_id: &str,
    scope: Scope,
    home: &Path,
    project: Option<&Path>,
    custom_path: Option<&Path>,
    allow_takeover: bool,
) -> Result<ApplyOutcome, String> {
    apply_registered_profile(
        &crate::adapters::Registry::builtins(),
        db,
        credentials,
        tool.stable_id(),
        profile_id,
        scope,
        home,
        project,
        custom_path,
        allow_takeover,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn apply_registered_profile(
    registry: &crate::adapters::Registry,
    db: &Database,
    credentials: &dyn CredentialStore,
    tool: &str,
    profile_id: &str,
    scope: Scope,
    home: &Path,
    project: Option<&Path>,
    custom_path: Option<&Path>,
    allow_takeover: bool,
) -> Result<ApplyOutcome, String> {
    super::maintenance::ensure_not_replacing(registry, tool)?;
    let profile = profile::get_registered_profile(db, profile_id)?;
    crate::accounts::validate_reapply_profile(db,&profile,scope,project)?;
    let _context = crate::accounts::selection::enter(crate::accounts::selection::for_profile(db, home, &profile)?);
    if profile.tool != tool {
        return Err("配置属于另一个 CLI".into());
    }
    if let Some(connection) = &profile.connection {
        auth::verify_stored_credential(connection, credentials)?;
    }
    let common = profile::get_registered_common(db, tool)?;
    let key = scope_key(scope, project)?;
    let probe = adapter::probe_registered(registry, tool, custom_path, home, project, scope)?;
    if probe.native_writes.state != "supported" {
        return Err(probe.native_writes.reason.into());
    }
    let native_form = probed_native_form(registry, tool, &probe)?;
    apply_registered_validated_inner(
        registry,
        db,
        credentials,
        &profile,
        common.as_ref(),
        &probe.native_files,
        &key,
        scope,
        allow_takeover,
        None,
        None,
        native_form.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::profile::Connection;
    use std::collections::HashMap;
    use std::fs;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemoryStore(Mutex<HashMap<String, String>>);
    impl CredentialStore for MemoryStore {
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
                .ok_or("missing".into())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    // File/credential fixtures now also represent the persisted application snapshot.
    #[allow(clippy::too_many_arguments)]
    fn apply_fixture(
        db: &Database, store: &dyn CredentialStore, snapshot: &NativeProfile,
        common: Option<&profile::CommonConfig>, files: &[NativeFile], key: &str,
        scope: Scope, allow_takeover: bool,
    ) -> Result<ApplyOutcome, String> {
        db.with_connection(|conn| {
            conn.execute("INSERT INTO native_profiles (id,tool,version,data) VALUES (?1,?2,?3,?4)
                ON CONFLICT(id) DO UPDATE SET data=excluded.data,version=excluded.version",
                params![snapshot.id,snapshot.tool.stable_id(),snapshot.version as i64,serde_json::to_string(snapshot).unwrap()]).unwrap();
            if let Some(common) = common {
                conn.execute("INSERT INTO common_configs (tool,version,data) VALUES (?1,?2,?3)
                    ON CONFLICT(tool) DO UPDATE SET data=excluded.data,version=excluded.version",
                    params![common.tool.stable_id(),common.version as i64,serde_json::to_string(common).unwrap()]).unwrap();
            }
            Ok(())
        })?;
        super::apply_validated(db, store, snapshot, common, files, key, scope, allow_takeover)
    }

    fn secret_profile(tool: CliId, name: &str, provider: &str, id: &str) -> NativeProfile {
        NativeProfile {
            editing: None,
            revision: String::new(),
            id: name.into(),
            tool,
            name: name.into(),
            version: 1,
            inherit_common: false,
            files: BTreeMap::new(),
            suppressed: BTreeMap::new(),
            authentication: crate::native::profile::ProfileAuthentication::Native,
            native_credentials: BTreeMap::new(),
            connection: Some(Connection {
                provider_id: provider.into(),
                interface_format: if tool == CliId::ClaudeCode {
                    "anthropic_messages"
                } else {
                    "openai_responses"
                }
                .into(),
                base_url: "https://example.test/v1".into(),
                model: "model-a".into(),
                secret_ref: Some(id.into()),
                auth_env_var: None,
                model_records: Vec::new(),
            }),
        }
    }

    fn native_role(role: &'static str, path: &Path, format: &'static str) -> NativeFile {
        NativeFile {
            role,
            path: path.display().to_string(),
            format,
            writable: true,
            reason: None,
            sensitive: false,
        }
    }

    #[test]
    fn all_five_cli_credentials_are_native_and_never_enter_bindings_or_journal_plaintext() {
        let id = "connection-00000000-0000-4000-8000-000000000001";
        let cases = [
            (CliId::Codex, "toml", "experimental_bearer_token"),
            (CliId::ClaudeCode, "json", "ANTHROPIC_API_KEY"),
            (CliId::Grok, "toml", "api_key"),
            (CliId::Pi, "json", "apiKey"),
            (CliId::OpenCode, "json", "apiKey"),
        ];
        for (tool, format, field) in cases {
            let temp = tempfile::tempdir().unwrap();
            let db = Database::open(&temp.path().join("app.db")).unwrap();
            let store = MemoryStore::default();
            let secret = format!("test-only-{tool:?}-private-key");
            store.put(id, &secret).unwrap();
            let settings = temp.path().join(if format == "toml" {
                "settings.toml"
            } else {
                "settings.json"
            });
            let models = temp.path().join("models.json");
            let mut files = vec![native_role("settings", &settings, format)];
            if tool == CliId::Pi {
                files.push(native_role("models", &models, "jsonc"));
            }
            let profile = secret_profile(tool, "first", "demo", id);
            apply_fixture(
                &db,
                &store,
                &profile,
                None,
                &files,
                "global",
                Scope::Global,
                false,
            )
            .unwrap();
            let registry=crate::adapters::Registry::builtins();
            let registered=RegisteredProfile::from(profile.clone());
            let documents=desired_registered_documents(&registry,&registered,None,Scope::Global).unwrap();
            let mut declared=files.clone();let mut identity=native_role("auth",&temp.path().join("identity.json"),"json");identity.sensitive=true;declared.push(identity);
            let comparison=comparison_files(&declared,&documents,&documents.keys().cloned().collect()).unwrap();
            assert!(!comparison.iter().any(|file|file.role=="auth"));
            let baselines=comparison.into_iter().map(|file|(file.role,file.current)).collect();
            let native_text = fs::read_to_string(if tool == CliId::Pi {
                &models
            } else {
                &settings
            })
            .unwrap();
            let matching = apply_registered_validated_compared(&registry,&db,&store,&registered,None,&files,"global",Scope::Global,true,Some(&baselines), None).unwrap();
            assert_eq!(matching.status, "written_for_next_session", "{tool:?}");
            assert!(
                matching.changed_files.iter().any(|path| path
                    == &if tool == CliId::Pi {
                        models.display().to_string()
                    } else {
                        settings.display().to_string()
                    }),
                "{tool:?}"
            );
            assert!(native_text.contains(field), "{tool:?}");
            assert!(native_text.contains(&secret), "{tool:?}");
            let binding =
                serde_json::to_string(&get_binding(&db, tool, "global").unwrap()).unwrap();
            assert!(!binding.contains(&secret), "{tool:?}");
            assert!(
                !binding.contains(&transaction::fingerprint(secret.as_bytes())),
                "{tool:?}"
            );
            db.with_connection(|conn| {
                let mut statement = conn
                    .prepare("SELECT data FROM native_transactions")
                    .map_err(|e| e.to_string())?;
                let data: Vec<String> = statement
                    .query_map([], |row| row.get(0))
                    .map_err(|e| e.to_string())?
                    .collect::<Result<_, _>>()
                    .map_err(|e| e.to_string())?;
                for journal in data {
                    assert!(!journal.contains(&secret), "{tool:?}");
                    assert!(
                        !journal.contains(&transaction::fingerprint(native_text.as_bytes())),
                        "{tool:?}"
                    );
                    assert!(journal.contains("h1:"), "{tool:?}");
                }
                Ok(())
            })
            .unwrap();
        }
    }

    fn registered(tool: &str, provider: &str, model: &str, secret: Option<&str>, records: Vec<profile::ModelRecord>) -> RegisteredProfile {
        RegisteredProfile {
            editing: None,
            id: format!("{tool}-save"),
            tool: tool.into(),
            name: tool.into(),
            version: 1,
            revision: String::new(),
            inherit_common: false,
            files: BTreeMap::new(),
            suppressed: BTreeMap::new(),
            authentication: profile::ProfileAuthentication::Native,
            native_credentials: BTreeMap::new(),
            connection: Some(Connection {
                provider_id: provider.into(),
                interface_format: "openai_responses".into(),
                base_url: "https://example.test/v1".into(),
                model: model.into(),
                secret_ref: secret.map(str::to_owned),
                auth_env_var: None,
                model_records: records,
            }),
        }
    }

    #[test]
    fn new_secrets_are_rejected_before_files_change_and_stored_keys_stay() {
        let registry = crate::adapters::Registry::builtins();
        let cases = [
            ("codex", Scope::Project, "Codex 项目层不能写入供应商密钥；请使用全局配置"),
            ("open_code", Scope::Project, "OpenCode 项目共享配置不能写入明文密钥；请使用全局配置或原生登录"),
            ("pi", Scope::Project, "Pi 项目层不能写入供应商密钥；请使用全局配置"),
            ("grok", Scope::Project, "Grok 项目层不能写入供应商密钥；请使用全局配置"),
            ("kimi_code", Scope::Project, "Kimi Code 密钥只在用户级 config.toml 管理"),
            ("zcode", Scope::Global, "ZCode 凭据由产品加密保管（credentials.json），不提供凭据管理"),
            ("zcode", Scope::Project, "ZCode 凭据由产品加密保管（credentials.json），不提供凭据管理"),
            ("qoder_cn", Scope::Global, "Qoder CN 凭据由产品登录态管理，Cliora 不读取或复制账号令牌"),
            ("deepseek", Scope::Project, "DeepSeek Harness 凭据管理不交付：.credentials.yaml 由官方 dsh-credentials-local 插件管理，适配器不读取也不改写"),
        ];
        for (tool, scope, reason) in cases {
            let temp = tempfile::tempdir().unwrap();
            let db = Database::open(&temp.path().join("app.db")).unwrap();
            let store = MemoryStore::default();
            let secret_id = "connection-00000000-0000-4000-8000-000000000099";
            let secret = format!("stored-{tool}-key");
            store.put(secret_id, &secret).unwrap();
            let path = temp.path().join("target.txt");
            let sentinel = format!("sentinel-{tool}-unchanged\n");
            fs::write(&path, &sentinel).unwrap();
            let profile = registered(tool, "demo", "model-a", Some(secret_id), Vec::new());
            let error = apply_registered_validated(&registry, &db, &store, &profile, None, &[native_role("settings", &path, "json")], "project:rejected", scope, true).unwrap_err();
            assert!(error.contains(reason), "{tool}: {error}");
            assert_eq!(fs::read_to_string(&path).unwrap(), sentinel, "{tool}");
            assert_eq!(store.get(secret_id).unwrap(), secret, "{tool}");
        }
        let mut without_key = registered("codex", "demo", "model-a", None, Vec::new());
        registry.get("codex").unwrap().reject_new_secret(&without_key, Scope::Project).unwrap();
        without_key.connection.as_mut().unwrap().secret_ref = Some(String::new());
        registry.get("codex").unwrap().reject_new_secret(&without_key, Scope::Project).unwrap();
        let claude = registered("claude_code", "anthropic", "model-a", Some("connection-00000000-0000-4000-8000-000000000099"), Vec::new());
        registry.get("claude_code").unwrap().reject_new_secret(&claude, Scope::Project).unwrap();
    }

}
