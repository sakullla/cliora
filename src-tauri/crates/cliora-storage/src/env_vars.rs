//! Scoped environment variable groups with hybrid SQLite + `CredentialStore` storage (R3).
//!
//! Plain entries store their `value` directly in SQLite (`env_groups.entries_json`).
//! Secret-flagged entries store ONLY an opaque `credentialRef` (`env-var-<uuid>`) in SQLite;
//! actual secret values live strictly behind `CredentialStore` and NEVER enter SQLite,
//! search/list previews, portable bundles, or WebDAV sync payloads.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use cliora_core::credentials::CredentialStore;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::database::Database;

pub const CREDENTIAL_REF_PREFIX: &str = "env-var-";
pub const MAX_NAME_CHARS: usize = 120;
pub const MAX_DESCRIPTION_CHARS: usize = 1000;
pub const MAX_TAGS: usize = 32;
pub const MAX_TAG_CHARS: usize = 80;
pub const MAX_ENTRIES: usize = 200;
pub const MAX_KEY_BYTES: usize = 128;
pub const MAX_VALUE_BYTES: usize = 64 * 1024;
const MAX_PAGE: usize = 100;
const MAX_VERSION: u64 = 9_007_199_254_740_991;

/// Ownership scope matching `PromptScope`'s JSON wire format (`global` | `workspace` | `repository`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum EnvScope {
    #[default]
    Global,
    Workspace {
        workspace_id: String,
    },
    Repository {
        repository_id: String,
    },
}

/// Availability of a secret-flagged entry in the local `CredentialStore`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EnvSecretStatus {
    Available,
    Missing,
    Unreadable,
}

/// Persisted SQLite entry representation inside `env_groups.entries_json`.
/// Invariant: `secret == true` ALWAYS has `value: None`; `secret == false` ALWAYS has `credential_ref: None`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredEnvEntry {
    pub key: String,
    #[serde(default)]
    pub secret: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,
}

/// IPC view of one variable inside an `EnvGroupDocument`.
/// Never carries a secret value; secret entries expose `secret_status` only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvEntryView {
    pub key: String,
    pub secret: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_status: Option<EnvSecretStatus>,
}

/// Write payload for one variable inside `EnvGroupDraft`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvEntryDraft {
    pub key: String,
    #[serde(default)]
    pub secret: bool,
    /// Plain entries store `value.unwrap_or_default()`.
    /// Secret entries: `Some(v)` writes `v` to `CredentialStore`; `None` preserves
    /// an existing secret entry's local `credential_ref` (or keeps an imported secret missing).
    #[serde(default)]
    pub value: Option<String>,
}

/// Create/update payload for an environment variable group.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvGroupDraft {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub scope: EnvScope,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub entries: Vec<EnvEntryDraft>,
    #[serde(default)]
    pub auto_attach: bool,
    #[serde(default)]
    pub expected_version: Option<u64>,
}

/// Full read view returned by `get_env_group` and `save_env_group`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvGroupDocument {
    pub id: String,
    pub name: String,
    pub description: String,
    pub scope: EnvScope,
    pub tags: Vec<String>,
    pub entries: Vec<EnvEntryView>,
    #[serde(default)]
    pub auto_attach: bool,
    pub version: u64,
    pub updated_at: u64,
}

/// Summary row returned by `query_env_groups` (zero secret plaintext).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvGroupSummary {
    pub id: String,
    pub name: String,
    pub description: String,
    pub scope: EnvScope,
    pub tags: Vec<String>,
    pub keys: Vec<String>,
    pub entry_count: usize,
    pub secret_count: usize,
    pub missing_secret_count: usize,
    #[serde(default)]
    pub auto_attach: bool,
    pub version: u64,
    pub updated_at: u64,
    pub favorite: bool,
    pub last_used: u64,
}

/// Filter/pagination query for `query_env_groups`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EnvGroupQuery {
    pub workspace_id: Option<String>,
    pub repository_id: Option<String>,
    pub search: String,
    pub tags: Vec<String>,
    pub scope_filter: Option<EnvScope>,
    pub include_other_scopes: bool,
    pub favorites_only: bool,
    pub recent_only: bool,
    pub auto_attach_only: bool,
    pub offset: usize,
    pub limit: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvGroupPage {
    pub items: Vec<EnvGroupSummary>,
    pub total: usize,
    #[serde(default)]
    pub default_count: usize,
    pub next_offset: Option<usize>,
    pub tags: Vec<String>,
}

/// Portable/WebDAV entry representation: structurally omits `credential_ref` and
/// strips `value` whenever `secret == true`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableEnvEntry {
    pub key: String,
    #[serde(default)]
    pub secret: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableEnvGroup {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub scope: EnvScope,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub entries: Vec<PortableEnvEntry>,
    #[serde(default)]
    pub auto_attach: bool,
    #[serde(default)]
    pub updated_at: u64,
}

/// Ephemeral per-launch inline key/value override (never persisted to disk).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InlineEnvOverride {
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub secret: bool,
}

/// Backward-compatible launch environment configuration attached to session launches and resumes.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LaunchEnvironmentSelection {
    pub group_ids: Vec<String>,
    pub inline_overrides: Vec<InlineEnvOverride>,
}

impl LaunchEnvironmentSelection {
    pub fn is_empty(&self) -> bool {
        self.group_ids.is_empty() && self.inline_overrides.is_empty()
    }
}

/// Non-secret key metadata surfaced in `LaunchPreview` and `LaunchResult`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedEnvKey {
    pub key: String,
    pub secret: bool,
    /// Group display name or `"inline"`.
    pub source: String,
}

/// Non-secret summary of user environment injection for previews and results.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchEnvSummary {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub applied_keys: Vec<AppliedEnvKey>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped_protected_keys: Vec<String>,
}

impl LaunchEnvSummary {
    pub fn is_empty(&self) -> bool {
        self.applied_keys.is_empty() && self.skipped_protected_keys.is_empty()
    }
}

/// Stored row loaded from SQLite before credential lookup.
#[derive(Clone, Debug)]
pub struct RawEnvGroup {
    pub id: String,
    pub name: String,
    pub description: String,
    pub scope: EnvScope,
    pub tags: Vec<String>,
    pub entries: Vec<StoredEnvEntry>,
    pub auto_attach: bool,
    pub version: u64,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default)]
struct UsageRow {
    favorite: bool,
    last_used: u64,
}

fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}

fn json<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|error| error.to_string())
}

fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// Strictly validates an environment variable identifier against `^[A-Za-z_][A-Za-z0-9_]*$`.
pub fn validate_env_key(key: &str) -> Result<String, String> {
    let trimmed = key.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_KEY_BYTES
        || !trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        || trimmed.as_bytes()[0].is_ascii_digit()
    {
        return Err(format!(
            "环境变量名「{trimmed}」无效：仅允许字母、数字和下划线，且不能以数字开头"
        ));
    }
    Ok(trimmed.to_owned())
}

/// Validates a variable value: no NUL bytes and bounded to 64 KiB.
pub fn validate_env_value(key: &str, value: &str) -> Result<(), String> {
    if value.contains('\0') {
        return Err(format!("环境变量 {key} 的值不能包含空字符"));
    }
    if value.len() > MAX_VALUE_BYTES {
        return Err(format!("环境变量 {key} 的值不能超过 64 KiB"));
    }
    Ok(())
}

pub fn valid_credential_ref(reference: &str) -> bool {
    let trimmed = reference.trim();
    trimmed.starts_with(CREDENTIAL_REF_PREFIX)
        && trimmed.len() > CREDENTIAL_REF_PREFIX.len()
        && trimmed.len() <= 128
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

pub fn normalize_tags(tags: &[String]) -> Result<Vec<String>, String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for tag in tags {
        let tag = tag.trim();
        if tag.is_empty() {
            continue;
        }
        if tag.chars().count() > MAX_TAG_CHARS || tag.chars().any(char::is_control) {
            return Err("标签过长或含控制字符".into());
        }
        if seen.insert(tag.to_lowercase()) {
            result.push(tag.to_owned());
        }
    }
    if result.len() > MAX_TAGS {
        return Err("标签数量过多，请精简后重试".into());
    }
    Ok(result)
}

fn normalize_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty()
        || name.chars().count() > MAX_NAME_CHARS
        || name.chars().any(char::is_control)
    {
        return Err("环境变量组名称需为 1 至 120 个字符，且不能包含控制字符".into());
    }
    Ok(name.to_owned())
}

fn normalize_description(raw: &str) -> Result<String, String> {
    let desc = raw.trim();
    if desc.chars().count() > MAX_DESCRIPTION_CHARS || desc.contains('\0') {
        return Err("说明不能超过 1000 个字符或包含空字符".into());
    }
    Ok(desc.to_owned())
}

fn validate_version(version: u64) -> Result<(), String> {
    if version == 0 || version >= MAX_VERSION {
        return Err("环境变量组版本无效".into());
    }
    Ok(())
}

fn validate_scope_on(conn: &Connection, scope: &EnvScope) -> Result<(), String> {
    let present = match scope {
        EnvScope::Global => true,
        EnvScope::Workspace { workspace_id } => conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM workspace_projects WHERE id=?1)",
                [workspace_id],
                |row| row.get(0),
            )
            .map_err(sql)?,
        EnvScope::Repository { repository_id } => conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM workspace_members WHERE repository_id=?1)",
                [repository_id],
                |row| row.get(0),
            )
            .map_err(sql)?,
    };
    if !present {
        return Err("环境变量组所属项目或仓库已不可用，请重新选择范围".into());
    }
    Ok(())
}

fn validate_query_context(db: &Database, query: &EnvGroupQuery) -> Result<(), String> {
    if let (Some(workspace), Some(repo)) = (&query.workspace_id, &query.repository_id) {
        let belongs: bool = db.with_read_connection(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=?1 AND repository_id=?2)",
                params![workspace, repo],
                |row| row.get(0),
            )
            .map_err(sql)
        })?;
        if !belongs {
            return Err("当前仓库已不属于所选项目，请刷新会话归属".into());
        }
    }
    Ok(())
}

struct RawRowFields {
    id: String,
    name: String,
    description: String,
    scope_json: String,
    tags_json: String,
    entries_json: String,
    auto_attach: bool,
    version: i64,
    updated_at: i64,
}

impl RawRowFields {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            name: row.get(1)?,
            description: row.get(2)?,
            scope_json: row.get(3)?,
            tags_json: row.get(4)?,
            entries_json: row.get(5)?,
            auto_attach: row.get::<_, i64>(6)? != 0,
            version: row.get(7)?,
            updated_at: row.get(8)?,
        })
    }

    fn into_group(self) -> Result<RawEnvGroup, String> {
        let scope: EnvScope =
            serde_json::from_str(&self.scope_json).map_err(|_| "环境变量组范围记录损坏")?;
        let tags: Vec<String> =
            serde_json::from_str(&self.tags_json).map_err(|_| "环境变量组标签记录损坏")?;
        let entries: Vec<StoredEnvEntry> =
            serde_json::from_str(&self.entries_json).map_err(|_| "环境变量组条目记录损坏")?;
        Ok(RawEnvGroup {
            id: self.id,
            name: self.name,
            description: self.description,
            scope,
            tags,
            entries,
            auto_attach: self.auto_attach,
            version: self.version.max(0) as u64,
            updated_at: self.updated_at.max(0) as u64,
        })
    }
}

fn read_raw_on(conn: &Connection, id: &str) -> Result<Option<RawEnvGroup>, String> {
    let row = conn
        .query_row(
            "SELECT id,name,description,scope_json,tags_json,entries_json,auto_attach,version,updated_at
             FROM env_groups WHERE id=?1",
            [id],
            RawRowFields::from_row,
        )
        .optional()
        .map_err(sql)?;
    row.map(RawRowFields::into_group).transpose()
}

fn list_raw_on(conn: &Connection) -> Result<Vec<RawEnvGroup>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id,name,description,scope_json,tags_json,entries_json,auto_attach,version,updated_at
             FROM env_groups ORDER BY updated_at DESC, name COLLATE NOCASE, id",
        )
        .map_err(sql)?;
    let rows = stmt
        .query_map([], RawRowFields::from_row)
        .map_err(sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql)?;
    rows.into_iter().map(RawRowFields::into_group).collect()
}

pub fn load_raw_group(db: &Database, id: &str) -> Result<Option<RawEnvGroup>, String> {
    db.with_read_connection(|conn| read_raw_on(conn, id))
}

fn secret_status_of(store: &dyn CredentialStore, credential_ref: Option<&str>) -> EnvSecretStatus {
    let Some(reference) = credential_ref.filter(|value| valid_credential_ref(value)) else {
        return EnvSecretStatus::Missing;
    };
    match store.lookup(reference) {
        Ok(Some(value)) if !value.is_empty() => EnvSecretStatus::Available,
        Ok(_) => EnvSecretStatus::Missing,
        Err(_) => EnvSecretStatus::Unreadable,
    }
}

fn to_document(raw: RawEnvGroup, store: &dyn CredentialStore) -> EnvGroupDocument {
    let entries = raw
        .entries
        .into_iter()
        .map(|entry| {
            if entry.secret {
                EnvEntryView {
                    key: entry.key,
                    secret: true,
                    value: None,
                    secret_status: Some(secret_status_of(store, entry.credential_ref.as_deref())),
                }
            } else {
                EnvEntryView {
                    key: entry.key,
                    secret: false,
                    value: Some(entry.value.unwrap_or_default()),
                    secret_status: None,
                }
            }
        })
        .collect();
    EnvGroupDocument {
        id: raw.id,
        name: raw.name,
        description: raw.description,
        scope: raw.scope,
        tags: raw.tags,
        entries,
        auto_attach: raw.auto_attach,
        version: raw.version,
        updated_at: raw.updated_at,
    }
}

fn scope_matches(scope: &EnvScope, query: &EnvGroupQuery) -> bool {
    if let Some(filter) = &query.scope_filter {
        return scope == filter;
    }
    query.include_other_scopes
        || match scope {
            EnvScope::Global => true,
            EnvScope::Workspace { workspace_id } => query.workspace_id.as_ref() == Some(workspace_id),
            EnvScope::Repository { repository_id } => {
                query.repository_id.as_ref() == Some(repository_id)
            }
        }
}

/// Context priority for sorting: Repository match > Workspace match > Global > other scopes.
fn scope_priority(scope: &EnvScope, query: &EnvGroupQuery) -> u8 {
    if query.repository_id.is_none() && query.workspace_id.is_none() {
        return 0;
    }
    match scope {
        EnvScope::Repository { repository_id }
            if query.repository_id.as_ref() == Some(repository_id) =>
        {
            3
        }
        EnvScope::Workspace { workspace_id }
            if query.workspace_id.as_ref() == Some(workspace_id) =>
        {
            2
        }
        EnvScope::Global => 1,
        _ => 0,
    }
}

fn search_matches(group: &RawEnvGroup, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    if group.name.to_lowercase().contains(needle)
        || group.description.to_lowercase().contains(needle)
        || group.tags.iter().any(|tag| tag.to_lowercase().contains(needle))
    {
        return true;
    }
    // Search entry keys and NON-SECRET values only. Secret values never exist in SQLite.
    group.entries.iter().any(|entry| {
        entry.key.to_lowercase().contains(needle)
            || (!entry.secret
                && entry
                    .value
                    .as_deref()
                    .is_some_and(|val| val.to_lowercase().contains(needle)))
    })
}

fn usage_map_on(conn: &Connection, host: &str) -> Result<BTreeMap<String, UsageRow>, String> {
    let mut stmt = conn
        .prepare("SELECT group_id,favorite,last_used FROM env_group_usage WHERE host_id=?1")
        .map_err(sql)?;
    let rows = stmt
        .query_map([host], |row| {
            Ok((
                row.get::<_, String>(0)?,
                UsageRow {
                    favorite: row.get(1)?,
                    last_used: row.get::<_, i64>(2)?.max(0) as u64,
                },
            ))
        })
        .map_err(sql)?
        .collect::<Result<BTreeMap<_, _>, _>>()
        .map_err(sql)?;
    Ok(rows)
}

pub fn query(
    db: &Database,
    store: &dyn CredentialStore,
    query: &EnvGroupQuery,
) -> Result<EnvGroupPage, String> {
    validate_query_context(db, query)?;
    let (groups, usage) = db.with_read_connection(|conn| {
        let groups = list_raw_on(conn)?;
        let usage = usage_map_on(conn, "local")?;
        Ok((groups, usage))
    })?;

    let default_count = groups.iter().filter(|group| group.auto_attach).count();
    let needle = query.search.trim().to_lowercase();
    let mut matched: Vec<RawEnvGroup> = groups
        .into_iter()
        .filter(|group| {
            let used = usage.get(&group.id);
            let favorite = used.is_some_and(|u| u.favorite);
            let last_used = used.map_or(0, |u| u.last_used);
            scope_matches(&group.scope, query)
                && (!query.favorites_only || favorite)
                && (!query.recent_only || last_used > 0)
                && (!query.auto_attach_only || group.auto_attach)
                && query
                    .tags
                    .iter()
                    .all(|tag| group.tags.iter().any(|present| present.eq_ignore_ascii_case(tag)))
                && search_matches(group, &needle)
        })
        .collect();

    matched.sort_by(|a, b| {
        let ua = usage.get(&a.id);
        let ub = usage.get(&b.id);
        let fa = ua.is_some_and(|u| u.favorite);
        let fb = ub.is_some_and(|u| u.favorite);
        let la = ua.map_or(0, |u| u.last_used);
        let lb = ub.map_or(0, |u| u.last_used);
        b.auto_attach
            .cmp(&a.auto_attach)
            .then_with(|| fb.cmp(&fa))
            .then_with(|| scope_priority(&b.scope, query).cmp(&scope_priority(&a.scope, query)))
            .then_with(|| lb.cmp(&la))
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });

    let tags: Vec<String> = matched
        .iter()
        .flat_map(|group| group.tags.iter().cloned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let total = matched.len();
    let limit = if query.limit == 0 {
        40
    } else {
        query.limit.min(MAX_PAGE)
    };
    let offset = query.offset.min(total);

    let items = matched
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|group| {
            let used = usage.get(&group.id);
            let mut secret_count = 0;
            let mut missing_secret_count = 0;
            let mut keys = Vec::with_capacity(group.entries.len());
            for entry in &group.entries {
                keys.push(entry.key.clone());
                if entry.secret {
                    secret_count += 1;
                    if secret_status_of(store, entry.credential_ref.as_deref())
                        != EnvSecretStatus::Available
                    {
                        missing_secret_count += 1;
                    }
                }
            }
            EnvGroupSummary {
                id: group.id,
                name: group.name,
                description: group.description,
                scope: group.scope,
                tags: group.tags,
                entry_count: keys.len(),
                keys,
                secret_count,
                missing_secret_count,
                auto_attach: group.auto_attach,
                version: group.version,
                updated_at: group.updated_at,
                favorite: used.is_some_and(|u| u.favorite),
                last_used: used.map_or(0, |u| u.last_used),
            }
        })
        .collect::<Vec<_>>();

    let next = offset + items.len();
    Ok(EnvGroupPage {
        items,
        total,
        default_count,
        next_offset: (next < total).then_some(next),
        tags,
    })
}

pub fn get(
    db: &Database,
    store: &dyn CredentialStore,
    id: &str,
    expected_version: Option<u64>,
) -> Result<EnvGroupDocument, String> {
    let raw = db
        .with_read_connection(|conn| read_raw_on(conn, id))?
        .ok_or_else(|| "环境变量组已不存在".to_owned())?;
    if expected_version.is_some_and(|version| version != raw.version) {
        return Err("环境变量组已更新，请重新读取".into());
    }
    Ok(to_document(raw, store))
}

pub fn save(
    db: &Database,
    store: &dyn CredentialStore,
    draft: &EnvGroupDraft,
) -> Result<EnvGroupDocument, String> {
    save_with_scope_hook(db, store, draft, |_, _, _, _| Ok(()))
}

/// Saves a group with transactional consistency between SQLite and `CredentialStore`.
///
/// New or updated secret values receive fresh `env-var-<uuid>` references written before
/// SQLite commits. If any `CredentialStore` write or SQLite commit fails, every newly
/// written credential is rolled back and existing credentials stay untouched. Retired
/// credentials (replaced, unmarked from secret, or removed) are deleted after commit.
pub fn save_with_scope_hook(
    db: &Database,
    store: &dyn CredentialStore,
    draft: &EnvGroupDraft,
    on_scope: impl FnOnce(&Connection, &str, &str, &EnvScope) -> Result<(), String>,
) -> Result<EnvGroupDocument, String> {
    let name = normalize_name(&draft.name)?;
    let description = normalize_description(&draft.description)?;
    let tags = normalize_tags(&draft.tags)?;
    if draft.entries.len() > MAX_ENTRIES {
        return Err(format!("单个环境变量组最多包含 {MAX_ENTRIES} 条变量"));
    }
    if let Some(version) = draft.expected_version {
        validate_version(version)?;
        if draft.id.is_none() {
            return Err("修改环境变量组需要原条目标识".into());
        }
    } else if draft.id.is_some() {
        return Err("修改环境变量组需要原版本，不能覆盖保存".into());
    }

    // Validate keys, duplicates, and values before touching SQLite or CredentialStore.
    let mut normalized_entries = Vec::with_capacity(draft.entries.len());
    let mut seen_keys = HashSet::new();
    for entry in &draft.entries {
        let key = validate_env_key(&entry.key)?;
        if !seen_keys.insert(key.clone()) {
            return Err(format!("同组内存在重复的环境变量名：{key}"));
        }
        if let Some(value) = entry.value.as_deref() {
            validate_env_value(&key, value)?;
        }
        normalized_entries.push(EnvEntryDraft {
            key,
            secret: entry.secret,
            value: entry.value.clone(),
        });
    }

    let mut created_refs: Vec<String> = Vec::new();
    let mut retired_refs: Vec<String> = Vec::new();

    let saved_result = db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql)?;
        validate_scope_on(&tx, &draft.scope)?;

        let existing = match draft.id.as_deref() {
            Some(id) => {
                let Some(row) = read_raw_on(&tx, id)? else {
                    return Err("环境变量组已不存在".into());
                };
                if Some(row.version) != draft.expected_version {
                    return Err("环境变量组已在其他窗口更改，请重新读取后再保存".into());
                }
                Some(row)
            }
            None => None,
        };

        let existing_secret_refs: HashMap<String, Option<String>> = existing
            .as_ref()
            .map(|row| {
                row.entries
                    .iter()
                    .filter(|entry| entry.secret)
                    .map(|entry| (entry.key.clone(), entry.credential_ref.clone()))
                    .collect()
            })
            .unwrap_or_default();

        let mut kept_refs: HashSet<String> = HashSet::new();
        let mut stored_entries = Vec::with_capacity(normalized_entries.len());

        for entry in &normalized_entries {
            if entry.secret {
                match entry.value.as_deref() {
                    Some(secret_value) => {
                        if secret_value.is_empty() {
                            return Err(format!("敏感环境变量 {} 的值不能为空", entry.key));
                        }
                        let new_ref = format!("{CREDENTIAL_REF_PREFIX}{}", Uuid::new_v4());
                        if let Err(error) = store.put(&new_ref, secret_value) {
                            return Err(format!(
                                "无法保存敏感环境变量 {} 到本机凭据库（未降级明文）：{error}",
                                entry.key
                            ));
                        }
                        created_refs.push(new_ref.clone());
                        stored_entries.push(StoredEnvEntry {
                            key: entry.key.clone(),
                            secret: true,
                            value: None,
                            credential_ref: Some(new_ref),
                        });
                    }
                    None => {
                        // Preserve existing secret entry reference (or keep missing imported state).
                        let Some(existing_ref) = existing_secret_refs.get(&entry.key) else {
                            return Err(format!("新增敏感环境变量 {} 必须填写值", entry.key));
                        };
                        if let Some(reference) = existing_ref {
                            kept_refs.insert(reference.clone());
                        }
                        stored_entries.push(StoredEnvEntry {
                            key: entry.key.clone(),
                            secret: true,
                            value: None,
                            credential_ref: existing_ref.clone(),
                        });
                    }
                }
            } else {
                stored_entries.push(StoredEnvEntry {
                    key: entry.key.clone(),
                    secret: false,
                    value: Some(entry.value.clone().unwrap_or_default()),
                    credential_ref: None,
                });
            }
        }

        // Any previous secret ref not preserved by the updated group is retired after commit.
        for reference in existing_secret_refs.into_values().flatten() {
            if !kept_refs.contains(&reference) {
                retired_refs.push(reference);
            }
        }

        let id = draft
            .id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let now = timestamp() as i64;
        let scope_json = json(&draft.scope)?;
        let tags_json = json(&tags)?;
        let entries_json = json(&stored_entries)?;

        if let Some(version) = draft.expected_version {
            let changed = tx
                .execute(
                    "UPDATE env_groups
                     SET name=?2, description=?3, scope_json=?4, tags_json=?5, entries_json=?6,
                         auto_attach=?7, version=version+1, updated_at=?8
                     WHERE id=?1 AND version=?9",
                    params![
                        id,
                        name,
                        description,
                        scope_json,
                        tags_json,
                        entries_json,
                        i64::from(draft.auto_attach),
                        now,
                        version as i64
                    ],
                )
                .map_err(sql)?;
            if changed != 1 {
                return Err("环境变量组已在其他窗口更改，请重新读取后再保存".into());
            }
        } else {
            tx.execute(
                "INSERT INTO env_groups
                   (id, name, description, scope_json, tags_json, entries_json, auto_attach, version, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8)",
                params![
                    id,
                    name,
                    description,
                    scope_json,
                    tags_json,
                    entries_json,
                    i64::from(draft.auto_attach),
                    now
                ],
            )
            .map_err(sql)?;
        }

        on_scope(&tx, &id, &name, &draft.scope)?;
        let raw = read_raw_on(&tx, &id)?.ok_or_else(|| "环境变量组保存后读取失败".to_owned())?;
        tx.commit().map_err(sql)?;
        Ok(raw)
    });

    match saved_result {
        Ok(raw) => {
            for old_ref in retired_refs {
                let _ = store.delete(&old_ref);
            }
            Ok(to_document(raw, store))
        }
        Err(error) => {
            for new_ref in created_refs {
                let _ = store.delete(&new_ref);
            }
            Err(error)
        }
    }
}

pub fn delete(
    db: &Database,
    store: &dyn CredentialStore,
    id: &str,
    expected_version: Option<u64>,
) -> Result<(), String> {
    if let Some(version) = expected_version {
        validate_version(version)?;
    }
    let retired_refs = db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql)?;
        let Some(existing) = read_raw_on(&tx, id)? else {
            return Err("环境变量组已不存在".into());
        };
        if let Some(version) = expected_version {
            if existing.version != version {
                return Err("环境变量组已在其他窗口更改，请重新读取后再删除".into());
            }
        }
        let refs = delete_on(&tx, id)?;
        tx.commit().map_err(sql)?;
        Ok(refs)
    })?;
    for reference in retired_refs {
        let _ = store.delete(&reference);
    }
    Ok(())
}

/// Deletes an env group inside an existing transaction and returns any owned
/// `credential_ref` IDs that the caller should clean up from `CredentialStore` after commit.
pub fn delete_on(tx: &Transaction<'_>, id: &str) -> Result<Vec<String>, String> {
    let refs = read_raw_on(tx, id)?
        .map(|row| {
            row.entries
                .into_iter()
                .filter(|entry| entry.secret)
                .filter_map(|entry| entry.credential_ref)
                .filter(|reference| valid_credential_ref(reference))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    tx.execute("DELETE FROM env_group_usage WHERE group_id=?1", [id])
        .map_err(sql)?;
    tx.execute("DELETE FROM env_groups WHERE id=?1", [id])
        .map_err(sql)?;
    Ok(refs)
}

/// Toggles whether an environment variable group is default-attached to new sessions.
pub fn set_auto_attach(
    db: &Database,
    store: &dyn CredentialStore,
    id: &str,
    auto_attach: bool,
) -> Result<EnvGroupDocument, String> {
    let raw = db.with_connection(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql)?;
        let Some(existing) = read_raw_on(&tx, id)? else {
            return Err("环境变量组已不存在".into());
        };
        if existing.auto_attach != auto_attach {
            let now = timestamp() as i64;
            tx.execute(
                "UPDATE env_groups
                 SET auto_attach=?2, version=version+1, updated_at=?3
                 WHERE id=?1",
                params![id, i64::from(auto_attach), now],
            )
            .map_err(sql)?;
        }
        let updated = read_raw_on(&tx, id)?.ok_or_else(|| "环境变量组保存后读取失败".to_owned())?;
        tx.commit().map_err(sql)?;
        Ok(updated)
    })?;
    Ok(to_document(raw, store))
}

/// Returns the ordered list of `auto_attach` group IDs applicable to the given
/// launch context. Order is least-specific to most-specific (`Global` -> `Workspace` -> `Repository`)
/// so more specific scopes override broader defaults deterministically.
pub fn default_group_ids(
    db: &Database,
    workspace_id: Option<&str>,
    repository_id: Option<&str>,
) -> Result<Vec<String>, String> {
    let groups = db.with_read_connection(list_raw_on)?;
    let mut applicable: Vec<(u8, String, String)> = groups
        .into_iter()
        .filter(|group| group.auto_attach)
        .filter_map(|group| {
            let tier = match &group.scope {
                EnvScope::Global => Some(0),
                EnvScope::Workspace { workspace_id: wid }
                    if workspace_id == Some(wid.as_str()) =>
                {
                    Some(1)
                }
                EnvScope::Repository { repository_id: rid }
                    if repository_id == Some(rid.as_str()) =>
                {
                    Some(2)
                }
                _ => None,
            }?;
            Some((tier, group.name.to_lowercase(), group.id))
        })
        .collect();
    applicable.sort();
    Ok(applicable.into_iter().map(|(_, _, id)| id).collect())
}

/// Resolves `(workspace_id, repository_id)` for a legacy `project_id`, if mapped.
pub fn resolve_project_scope(
    db: &Database,
    project_id: &str,
) -> Result<(Option<String>, Option<String>), String> {
    db.with_read_connection(|conn| {
        if let Some((ws, repo)) = conn
            .query_row(
                "SELECT workspace_id, repository_id FROM workspace_legacy_map WHERE project_id=?1",
                [project_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(sql)?
        {
            return Ok((Some(ws), Some(repo)));
        }
        if let Some((ws, repo)) = conn
            .query_row(
                "SELECT wm.workspace_id, wl.repository_id
                 FROM workspace_locations wl
                 LEFT JOIN workspace_members wm ON wm.repository_id = wl.repository_id
                 WHERE wl.native_project_id=?1
                 LIMIT 1",
                [project_id],
                |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(sql)?
        {
            return Ok((ws, Some(repo)));
        }
        Ok((None, None))
    })
}

pub fn record_usage(
    db: &Database,
    host: &str,
    id: &str,
    favorite: Option<bool>,
    used: bool,
) -> Result<(), String> {
    db.with_connection(|conn| {
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM env_groups WHERE id=?1)",
                [id],
                |row| row.get(0),
            )
            .map_err(sql)?;
        if !exists {
            return Err("环境变量组已不存在".into());
        }
        conn.execute(
            "INSERT INTO env_group_usage(host_id, group_id, favorite, last_used)
             VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(host_id, group_id) DO UPDATE SET
               favorite = CASE WHEN ?5 THEN excluded.favorite ELSE env_group_usage.favorite END,
               last_used = CASE WHEN ?6 THEN excluded.last_used ELSE env_group_usage.last_used END",
            params![
                host,
                id,
                favorite.unwrap_or(false),
                if used { timestamp() as i64 } else { 0 },
                favorite.is_some(),
                used
            ],
        )
        .map_err(sql)?;
        Ok(())
    })
}

/// On-demand reveal for a single secret entry in the editor.
pub fn reveal_secret(
    db: &Database,
    store: &dyn CredentialStore,
    id: &str,
    key: &str,
) -> Result<String, String> {
    let key = validate_env_key(key)?;
    let raw = db
        .with_read_connection(|conn| read_raw_on(conn, id))?
        .ok_or_else(|| "环境变量组已不存在".to_owned())?;
    let entry = raw
        .entries
        .iter()
        .find(|entry| entry.key == key && entry.secret)
        .ok_or_else(|| "环境变量不存在或不是敏感变量".to_owned())?;
    let reference = entry
        .credential_ref
        .as_deref()
        .filter(|value| valid_credential_ref(value))
        .ok_or_else(|| "该敏感变量尚未在本机填写值，请重新填写".to_owned())?;
    match store.lookup(reference) {
        Ok(Some(value)) if !value.is_empty() => Ok(value),
        Ok(_) => Err("本机凭据库中缺少该敏感变量的值，请重新填写".into()),
        Err(_) => Err("无法从本机凭据库读取该敏感变量".into()),
    }
}

/// Converts all stored groups into secret-stripped `PortableEnvGroup` records.
pub fn list_portable_on(conn: &Connection) -> Result<Vec<PortableEnvGroup>, String> {
    let rows = list_raw_on(conn)?;
    Ok(rows
        .into_iter()
        .map(|row| PortableEnvGroup {
            id: row.id,
            name: row.name,
            description: row.description,
            scope: row.scope,
            tags: row.tags,
            entries: row
                .entries
                .into_iter()
                .map(|entry| {
                    if entry.secret {
                        PortableEnvEntry {
                            key: entry.key,
                            secret: true,
                            value: None,
                        }
                    } else {
                        PortableEnvEntry {
                            key: entry.key,
                            secret: false,
                            value: Some(entry.value.unwrap_or_default()),
                        }
                    }
                })
                .collect(),
            auto_attach: row.auto_attach,
            updated_at: row.updated_at,
        })
        .collect())
}

pub fn validate_portable_group(group: &PortableEnvGroup) -> Result<(), String> {
    if group.id.is_empty() || group.id.len() > 256 || group.id.chars().any(char::is_control) {
        return Err("环境变量组标识无效".into());
    }
    normalize_name(&group.name)?;
    normalize_description(&group.description)?;
    let normalized_tags = normalize_tags(&group.tags)?;
    if normalized_tags != group.tags {
        return Err("环境变量组标签格式无效".into());
    }
    let valid_scope_id = |id: &str| !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control);
    match &group.scope {
        EnvScope::Global => {}
        EnvScope::Workspace { workspace_id } if valid_scope_id(workspace_id) => {}
        EnvScope::Repository { repository_id } if valid_scope_id(repository_id) => {}
        _ => return Err("环境变量组作用域无效".into()),
    }
    if group.entries.len() > MAX_ENTRIES {
        return Err("环境变量组条目数量超过上限".into());
    }
    let mut seen = HashSet::new();
    for entry in &group.entries {
        let key = validate_env_key(&entry.key)?;
        if key != entry.key || !seen.insert(key) {
            return Err("环境变量组包含重复或无效键名".into());
        }
        if entry.secret {
            if entry.value.is_some() {
                return Err("便携或同步数据中的敏感环境变量不得携带明文值".into());
            }
        } else if let Some(value) = entry.value.as_deref() {
            validate_env_value(&entry.key, value)?;
        }
    }
    Ok(())
}

/// Restores a portable/synced env group inside an active transaction.
///
/// Secret entries never import plaintext values or remote credential refs.
/// If this device already holds a local `credential_ref` for the same secret key
/// in the same group, it is preserved; otherwise `credential_ref` is `None` (status `Missing`).
/// Returns retired local `credential_ref`s (removed or un-marked secret keys) for post-commit cleanup.
pub fn restore_portable_on(
    tx: &Transaction<'_>,
    portable: &PortableEnvGroup,
) -> Result<Vec<String>, String> {
    validate_portable_group(portable)?;
    let existing = read_raw_on(tx, &portable.id)?;
    let existing_refs: HashMap<String, String> = existing
        .as_ref()
        .map(|row| {
            row.entries
                .iter()
                .filter(|entry| entry.secret)
                .filter_map(|entry| {
                    entry
                        .credential_ref
                        .as_deref()
                        .filter(|reference| valid_credential_ref(reference))
                        .map(|reference| (entry.key.clone(), reference.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default();

    let mut kept_refs = HashSet::new();
    let stored_entries: Vec<StoredEnvEntry> = portable
        .entries
        .iter()
        .map(|entry| {
            if entry.secret {
                let preserved = existing_refs.get(&entry.key).cloned();
                if let Some(reference) = &preserved {
                    kept_refs.insert(reference.clone());
                }
                StoredEnvEntry {
                    key: entry.key.clone(),
                    secret: true,
                    value: None,
                    credential_ref: preserved,
                }
            } else {
                StoredEnvEntry {
                    key: entry.key.clone(),
                    secret: false,
                    value: Some(entry.value.clone().unwrap_or_default()),
                    credential_ref: None,
                }
            }
        })
        .collect();

    let retired_refs: Vec<String> = existing_refs
        .into_values()
        .filter(|reference| !kept_refs.contains(reference))
        .collect();

    let now = if portable.updated_at > 0 {
        portable.updated_at as i64
    } else {
        timestamp() as i64
    };
    tx.execute(
        "INSERT INTO env_groups
           (id, name, description, scope_json, tags_json, entries_json, auto_attach, version, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,
           description=excluded.description,
           scope_json=excluded.scope_json,
           tags_json=excluded.tags_json,
           entries_json=excluded.entries_json,
           auto_attach=excluded.auto_attach,
           version=env_groups.version + 1,
           updated_at=excluded.updated_at",
        params![
            portable.id,
            portable.name.trim(),
            portable.description.trim(),
            json(&portable.scope)?,
            json(&portable.tags)?,
            json(&stored_entries)?,
            i64::from(portable.auto_attach),
            now
        ],
    )
    .map_err(sql)?;
    Ok(retired_refs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemoryStore {
        values: Mutex<HashMap<String, String>>,
        fail_put_on: Mutex<Option<usize>>,
        put_calls: Mutex<usize>,
    }

    impl MemoryStore {
        fn count(&self) -> usize {
            self.values.lock().unwrap().len()
        }

        fn fail_on_put_call(&self, call_number: usize) {
            *self.fail_put_on.lock().unwrap() = Some(call_number);
        }
    }

    impl CredentialStore for MemoryStore {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            let mut calls = self.put_calls.lock().unwrap();
            *calls += 1;
            if self.fail_put_on.lock().unwrap().is_some_and(|n| n == *calls) {
                return Err("simulated store failure".into());
            }
            self.values
                .lock()
                .unwrap()
                .insert(id.to_owned(), secret.to_owned());
            Ok(())
        }

        fn get(&self, id: &str) -> Result<String, String> {
            self.values
                .lock()
                .unwrap()
                .get(id)
                .cloned()
                .ok_or_else(|| "missing".into())
        }

        fn delete(&self, id: &str) -> Result<(), String> {
            self.values.lock().unwrap().remove(id);
            Ok(())
        }
    }

    fn temp_db() -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("env.db")).unwrap();
        (dir, db)
    }

    #[test]
    fn hybrid_secret_crud_optimistic_lock_reveal_and_cleanup() {
        let (_dir, db) = temp_db();
        let store = MemoryStore::default();

        // Create group with mixed plain + secret entries.
        let created = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: None,
                name: "Backend Dev".into(),
                description: "Local API".into(),
                scope: EnvScope::Global,
                tags: vec!["api".into(), "API".into(), "dev".into()],
                entries: vec![
                    EnvEntryDraft {
                        key: "RUST_LOG".into(),
                        secret: false,
                        value: Some("debug".into()),
                    },
                    EnvEntryDraft {
                        key: "CUSTOM_TOKEN".into(),
                        secret: true,
                        value: Some("top-secret-xyz".into()),
                    },
                ],
                auto_attach: false,
                expected_version: None,
            },
        )
        .unwrap();

        assert_eq!(created.version, 1);
        assert_eq!(created.tags, vec!["api", "dev"]);
        assert_eq!(created.entries.len(), 2);
        assert_eq!(created.entries[0].value.as_deref(), Some("debug"));
        assert_eq!(created.entries[1].value, None);
        assert_eq!(created.entries[1].secret_status, Some(EnvSecretStatus::Available));
        assert_eq!(store.count(), 1);

        // Secret plaintext must NEVER appear in SQLite or query/get responses.
        let raw_entries_json: String = db
            .with_read_connection(|conn| {
                conn.query_row(
                    "SELECT entries_json FROM env_groups WHERE id=?1",
                    [&created.id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .unwrap();
        assert!(!raw_entries_json.contains("top-secret-xyz"));
        assert!(raw_entries_json.contains("credentialRef"));

        // Search must NOT match secret plaintext, only key/name/plain value.
        let secret_search = query(
            &db,
            &store,
            &EnvGroupQuery {
                search: "top-secret-xyz".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(secret_search.total, 0);

        let key_search = query(
            &db,
            &store,
            &EnvGroupQuery {
                search: "CUSTOM_TOKEN".into(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(key_search.total, 1);
        assert_eq!(key_search.items[0].secret_count, 1);
        assert_eq!(key_search.items[0].missing_secret_count, 0);

        // On-demand reveal returns the exact secret value.
        assert_eq!(
            reveal_secret(&db, &store, &created.id, "CUSTOM_TOKEN").unwrap(),
            "top-secret-xyz"
        );
        assert!(reveal_secret(&db, &store, &created.id, "RUST_LOG").is_err());

        // Optimistic lock rejects stale version.
        let stale = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: Some(created.id.clone()),
                name: "Stale".into(),
                description: String::new(),
                scope: EnvScope::Global,
                tags: vec![],
                entries: vec![],
                auto_attach: false,
                expected_version: Some(99),
            },
        );
        assert!(stale.is_err());

        // Updating without providing value preserves the existing secret ref.
        let preserved = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: Some(created.id.clone()),
                name: "Backend Dev v2".into(),
                description: "Updated".into(),
                scope: EnvScope::Global,
                tags: vec!["api".into()],
                entries: vec![
                    EnvEntryDraft {
                        key: "RUST_LOG".into(),
                        secret: false,
                        value: Some("info".into()),
                    },
                    EnvEntryDraft {
                        key: "CUSTOM_TOKEN".into(),
                        secret: true,
                        value: None,
                    },
                ],
                auto_attach: false,
                expected_version: Some(1),
            },
        )
        .unwrap();
        assert_eq!(preserved.version, 2);
        assert_eq!(store.count(), 1);
        assert_eq!(
            reveal_secret(&db, &store, &created.id, "CUSTOM_TOKEN").unwrap(),
            "top-secret-xyz"
        );

        // Unmarking secret -> plain deletes the old CredentialStore entry.
        let unmarked = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: Some(created.id.clone()),
                name: "Backend Dev v3".into(),
                description: String::new(),
                scope: EnvScope::Global,
                tags: vec![],
                entries: vec![EnvEntryDraft {
                    key: "CUSTOM_TOKEN".into(),
                    secret: false,
                    value: Some("now-plain".into()),
                }],
                auto_attach: false,
                expected_version: Some(2),
            },
        )
        .unwrap();
        assert_eq!(unmarked.version, 3);
        assert_eq!(store.count(), 0);

        // Re-mark as secret, then delete group -> CredentialStore entry cleaned up.
        let re_secret = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: Some(created.id.clone()),
                name: "Backend Dev v4".into(),
                description: String::new(),
                scope: EnvScope::Global,
                tags: vec![],
                entries: vec![EnvEntryDraft {
                    key: "NEW_SECRET".into(),
                    secret: true,
                    value: Some("secret-2".into()),
                }],
                auto_attach: false,
                expected_version: Some(3),
            },
        )
        .unwrap();
        assert_eq!(store.count(), 1);
        delete(&db, &store, &re_secret.id, Some(4)).unwrap();
        assert_eq!(store.count(), 0);
        assert!(get(&db, &store, &re_secret.id, None).is_err());
    }

    #[test]
    fn failed_credential_store_write_rolls_back_without_plaintext_fallback() {
        let (_dir, db) = temp_db();
        let store = MemoryStore::default();
        store.fail_on_put_call(2);

        let err = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: None,
                name: "Atomic Group".into(),
                description: String::new(),
                scope: EnvScope::Global,
                tags: vec![],
                entries: vec![
                    EnvEntryDraft {
                        key: "SECRET_ONE".into(),
                        secret: true,
                        value: Some("first-val".into()),
                    },
                    EnvEntryDraft {
                        key: "SECRET_TWO".into(),
                        secret: true,
                        value: Some("second-val".into()),
                    },
                ],
                auto_attach: false,
                expected_version: None,
            },
        )
        .unwrap_err();
        assert!(err.contains("未降级明文"));
        // First credential was rolled back and SQLite has zero rows.
        assert_eq!(store.count(), 0);
        assert_eq!(query(&db, &store, &EnvGroupQuery::default()).unwrap().total, 0);
    }

    #[test]
    fn validation_rejects_invalid_keys_duplicates_nul_and_oversized_values() {
        let (_dir, db) = temp_db();
        let store = MemoryStore::default();

        for bad_key in ["", "1BAD", "HAS SPACE", "A=B", "A-B", "A\nB"] {
            assert!(validate_env_key(bad_key).is_err(), "expected invalid key: {bad_key:?}");
        }
        assert!(validate_env_key("VALID_KEY_123").is_ok());
        assert!(validate_env_value("K", "has\0nul").is_err());
        assert!(validate_env_value("K", &"x".repeat(MAX_VALUE_BYTES + 1)).is_err());

        // Duplicate keys rejected.
        let dup = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: None,
                name: "Dup".into(),
                description: String::new(),
                scope: EnvScope::Global,
                tags: vec![],
                entries: vec![
                    EnvEntryDraft {
                        key: "FOO".into(),
                        secret: false,
                        value: Some("1".into()),
                    },
                    EnvEntryDraft {
                        key: "FOO".into(),
                        secret: false,
                        value: Some("2".into()),
                    },
                ],
                auto_attach: false,
                expected_version: None,
            },
        );
        assert!(dup.is_err());
    }

    #[test]
    fn portable_strips_secrets_and_restore_marks_imported_secrets_missing() {
        let (_dir, db_a) = temp_db();
        let store_a = MemoryStore::default();
        let saved = save(
            &db_a,
            &store_a,
            &EnvGroupDraft {
                id: None,
                name: "Shared Env".into(),
                description: "Global".into(),
                scope: EnvScope::Global,
                tags: vec!["shared".into()],
                entries: vec![
                    EnvEntryDraft {
                        key: "MODE".into(),
                        secret: false,
                        value: Some("staging".into()),
                    },
                    EnvEntryDraft {
                        key: "API_SECRET".into(),
                        secret: true,
                        value: Some("never-exported-secret".into()),
                    },
                ],
                auto_attach: false,
                expected_version: None,
            },
        )
        .unwrap();

        let portable = db_a
            .with_read_connection(list_portable_on)
            .unwrap();
        assert_eq!(portable.len(), 1);
        let serialized = serde_json::to_string(&portable[0]).unwrap();
        assert!(!serialized.contains("never-exported-secret"));
        assert!(!serialized.contains("credentialRef"));
        assert!(serialized.contains("\"key\":\"API_SECRET\",\"secret\":true"));

        // Reject tampered portable payload containing a secret plaintext value.
        let mut tampered = portable[0].clone();
        tampered.entries[1].value = Some("leaked".into());
        assert!(validate_portable_group(&tampered).is_err());

        // Restore onto device B -> secret is marked Missing, plain value intact.
        let (_dir_b, db_b) = temp_db();
        let store_b = MemoryStore::default();
        db_b.with_connection(|conn| {
            let tx = conn.transaction().unwrap();
            let retired = restore_portable_on(&tx, &portable[0])?;
            assert!(retired.is_empty());
            tx.commit().unwrap();
            Ok(())
        })
        .unwrap();

        let restored = get(&db_b, &store_b, &saved.id, None).unwrap();
        assert_eq!(restored.entries[0].value.as_deref(), Some("staging"));
        assert!(restored.entries[1].secret);
        assert_eq!(restored.entries[1].value, None);
        assert_eq!(restored.entries[1].secret_status, Some(EnvSecretStatus::Missing));

        // User fills in secret on device B, then a subsequent sync updates plain entry -> local secret preserved!
        save(
            &db_b,
            &store_b,
            &EnvGroupDraft {
                id: Some(saved.id.clone()),
                name: restored.name.clone(),
                description: restored.description.clone(),
                scope: restored.scope.clone(),
                tags: restored.tags.clone(),
                entries: vec![
                    EnvEntryDraft {
                        key: "MODE".into(),
                        secret: false,
                        value: Some("staging".into()),
                    },
                    EnvEntryDraft {
                        key: "API_SECRET".into(),
                        secret: true,
                        value: Some("device-b-local-secret".into()),
                    },
                ],
                auto_attach: false,
                expected_version: Some(restored.version),
            },
        )
        .unwrap();

        let mut updated_portable = portable[0].clone();
        updated_portable.entries[0].value = Some("prod".into());
        db_b.with_connection(|conn| {
            let tx = conn.transaction().unwrap();
            let retired = restore_portable_on(&tx, &updated_portable)?;
            assert!(retired.is_empty());
            tx.commit().unwrap();
            Ok(())
        })
        .unwrap();

        let after_sync = get(&db_b, &store_b, &saved.id, None).unwrap();
        assert_eq!(after_sync.entries[0].value.as_deref(), Some("prod"));
        assert_eq!(after_sync.entries[1].secret_status, Some(EnvSecretStatus::Available));
        assert_eq!(
            reveal_secret(&db_b, &store_b, &saved.id, "API_SECRET").unwrap(),
            "device-b-local-secret"
        );
    }

    #[test]
    fn query_prioritizes_favorites_scope_context_and_recent_usage() {
        let (_dir, db) = temp_db();
        let store = MemoryStore::default();
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO workspace_projects(id, name) VALUES ('ws-1', 'WS')",
                [],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO workspace_repositories(id, name) VALUES ('repo-1', 'Repo')",
                [],
            )
            .map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO workspace_members(workspace_id, repository_id) VALUES ('ws-1', 'repo-1')",
                [],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        let g_global = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: None,
                name: "Global Group".into(),
                description: String::new(),
                scope: EnvScope::Global,
                tags: vec![],
                entries: vec![],
                auto_attach: false,
                expected_version: None,
            },
        )
        .unwrap();
        let g_ws = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: None,
                name: "Workspace Group".into(),
                description: String::new(),
                scope: EnvScope::Workspace {
                    workspace_id: "ws-1".into(),
                },
                tags: vec![],
                entries: vec![],
                auto_attach: false,
                expected_version: None,
            },
        )
        .unwrap();
        let g_repo = save(
            &db,
            &store,
            &EnvGroupDraft {
                id: None,
                name: "Repo Group".into(),
                description: String::new(),
                scope: EnvScope::Repository {
                    repository_id: "repo-1".into(),
                },
                tags: vec![],
                entries: vec![],
                auto_attach: false,
                expected_version: None,
            },
        )
        .unwrap();

        let page = query(
            &db,
            &store,
            &EnvGroupQuery {
                workspace_id: Some("ws-1".into()),
                repository_id: Some("repo-1".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let ordered_ids: Vec<&str> = page.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ordered_ids, vec![g_repo.id.as_str(), g_ws.id.as_str(), g_global.id.as_str()]);

        // Marking global as favorite moves it to the top.
        record_usage(&db, "local", &g_global.id, Some(true), true).unwrap();
        let fav_page = query(
            &db,
            &store,
            &EnvGroupQuery {
                workspace_id: Some("ws-1".into()),
                repository_id: Some("repo-1".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(fav_page.items[0].id, g_global.id);
        assert!(fav_page.items[0].favorite);
        assert!(fav_page.items[0].last_used > 0);
    }

    #[test]
    fn auto_attach_toggle_scope_resolution_and_portable_roundtrip() {
        let (_dir, db) = temp_db();
        let store = MemoryStore::default();
        db.with_connection(|conn| {
            conn.execute("INSERT INTO workspace_projects(id, name) VALUES ('ws-1', 'WS')", [])
                .map_err(|e| e.to_string())?;
            conn.execute("INSERT INTO workspace_repositories(id, name) VALUES ('repo-1', 'Repo')", [])
                .map_err(|e| e.to_string())?;
            conn.execute("INSERT INTO workspace_members(workspace_id, repository_id) VALUES ('ws-1', 'repo-1')", [])
                .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        let g_global = save(
            &db,
            &store,
            &EnvGroupDraft {
                name: "Global Default".into(),
                scope: EnvScope::Global,
                auto_attach: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(g_global.auto_attach);

        let g_ws = save(
            &db,
            &store,
            &EnvGroupDraft {
                name: "WS Default".into(),
                scope: EnvScope::Workspace { workspace_id: "ws-1".into() },
                auto_attach: false,
                ..Default::default()
            },
        )
        .unwrap();
        let g_repo = save(
            &db,
            &store,
            &EnvGroupDraft {
                name: "Repo Default".into(),
                scope: EnvScope::Repository { repository_id: "repo-1".into() },
                auto_attach: true,
                ..Default::default()
            },
        )
        .unwrap();

        // Toggle workspace group to auto_attach via set_auto_attach.
        let toggled = set_auto_attach(&db, &store, &g_ws.id, true).unwrap();
        assert!(toggled.auto_attach);
        assert_eq!(toggled.version, 2);

        // Default resolution order: Global -> Workspace -> Repository.
        assert_eq!(
            default_group_ids(&db, Some("ws-1"), Some("repo-1")).unwrap(),
            vec![g_global.id.clone(), g_ws.id.clone(), g_repo.id.clone()]
        );
        // Unrelated workspace gets Global only.
        assert_eq!(
            default_group_ids(&db, Some("ws-other"), None).unwrap(),
            vec![g_global.id.clone()]
        );

        // Query filter `auto_attach_only` and `default_count`.
        let only_defaults = query(
            &db,
            &store,
            &EnvGroupQuery {
                include_other_scopes: true,
                auto_attach_only: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(only_defaults.total, 3);
        assert_eq!(only_defaults.default_count, 3);

        // Portable export/restore preserves `auto_attach`.
        let portable = db.with_read_connection(list_portable_on).unwrap();
        let exported_global = portable.iter().find(|g| g.id == g_global.id).unwrap();
        assert!(exported_global.auto_attach);
        let (_dir_b, db_b) = temp_db();
        db_b.with_connection(|conn| {
            let tx = conn.transaction().unwrap();
            restore_portable_on(&tx, exported_global)?;
            tx.commit().unwrap();
            Ok(())
        })
        .unwrap();
        let restored = get(&db_b, &store, &g_global.id, None).unwrap();
        assert!(restored.auto_attach);
    }
}
