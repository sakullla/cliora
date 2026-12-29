//! WebDAV carries encrypted immutable entity versions and an encrypted, conditional manifest.
//! Login material and active bindings travel with the snapshot and are applied on receipt.
//! Sessions, usage, history files, in-progress logins and this device's WebDAV secret do not.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::blocking::{Client, Response};
use reqwest::header::{ETAG, IF_MATCH, IF_NONE_MATCH};
use reqwest::{Method, StatusCode, Url};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    apply_import, collect_snapshot, crypto, preview_import, PortableEntity, PortablePayload,
    PortableSnapshot,
};
use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::adapters::Registry;

const MAX_REMOTE: usize = 96 * 1024 * 1024;
const MAX_HEADS: usize = 8;
const EMPTY_MANIFEST_ERROR: &str =
    "远端清单 manifest.cliora 为 0 字节。请从 WebDAV 版本历史或备份恢复该文件后重试。";
#[cfg(not(test))]
static SYNC_LOCK: Mutex<()> = Mutex::new(());

// Each fixture database represents a separate application/device. Keep calls on
// that device serialized without making independent protocol fixtures wait for it.
#[cfg(test)]
fn fixture_sync_lock(db: &Database) -> Result<std::sync::Arc<Mutex<()>>, String> {
    use std::sync::{Arc, Weak};
    static LOCKS: Mutex<BTreeMap<String, Weak<Mutex<()>>>> = Mutex::new(BTreeMap::new());
    let path = db.with_connection(|conn| conn.path().map(str::to_owned).ok_or_else(|| "同步测试需要独立数据库路径".into()))?;
    let mut locks = LOCKS.lock().unwrap();
    if let Some(lock) = locks.get(&path).and_then(Weak::upgrade) { return Ok(lock); }
    let lock = Arc::new(Mutex::new(()));
    locks.insert(path, Arc::downgrade(&lock));
    Ok(lock)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfig {
    pub endpoint: String,
    pub username: String,
    pub space_id: String,
    pub enabled: bool,
    pub last_success: Option<i64>,
    pub last_error: Option<String>,
    pub retry_after: i64,
    pub failure_count: u32,
    #[serde(skip)]
    auth_secret_id: String,
    #[serde(skip)]
    space_secret_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSetup {
    pub endpoint: String,
    pub username: String,
    pub auth_password: String,
    pub encryption_password: String,
    #[serde(default)]
    pub previous_encryption_password: String,
    pub confirmed_space_id: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ConfigureResult {
    Connected(Box<SyncStatus>),
    Replacement { #[serde(rename = "replacementSpaceId")] replacement_space_id: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflict {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_key: Option<String>,
    pub label: String,
    pub local_present: bool,
    #[serde(default)]
    pub local_digest: String,
    pub remote_versions: usize,
    pub remote_deleted: bool,
    #[serde(default)]
    pub versions: Vec<SyncConflictVersion>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictVersion {
    pub id: String,
    pub digest: String,
    pub deleted: bool,
    /// Creation time (unix seconds); zero when unknown.
    #[serde(default)]
    pub at: i64,
    /// Incoming bundle body. Omitted from status responses so secrets stay out of IPC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity: Option<PortableEntity>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictVersionPreview {
    pub id: String,
    pub summary: String,
    /// Multi-line, human-readable content of this version with secrets redacted,
    /// used to show a real diff against the local version. Empty when deleted.
    #[serde(default)]
    pub content: String,
    pub deleted: bool,
    /// Creation time (unix seconds); zero when unknown (versions from old manifests or bundles).
    #[serde(default)]
    pub at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictPreview {
    pub key: String,
    pub local_summary: String,
    /// Multi-line, redacted content of the local version, the base of every diff.
    #[serde(default)]
    pub local_content: String,
    pub versions: Vec<ConflictVersionPreview>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTransfer {
    pub direction: String,
    pub key: String,
    pub label: String,
    pub kind: String,
    pub deleted: bool,
}

/// The last finished sync, kept so the panel can explain it after the window closes.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReceipt {
    pub at: i64,
    pub compared: usize,
    pub uploaded: usize,
    pub downloaded: usize,
    pub transfers: Vec<SyncTransfer>,
}

/// Live progress for the sync window. `direction` is set only when an item actually moves.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    pub phase: String,
    pub detail: String,
    pub done: usize,
    pub total: usize,
    pub key: String,
    pub direction: String,
    pub kind: String,
    pub deleted: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalOnlyItem { pub key:String, pub label:String, pub kind:String, pub reason:String }

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub local_only: Vec<LocalOnlyItem>,
    pub configured: bool,
    pub enabled: bool,
    pub endpoint: Option<String>,
    pub last_success: Option<i64>,
    pub last_error: Option<String>,
    pub retry_after: Option<i64>,
    pub uploaded: usize,
    pub downloaded: usize,
    pub pending_changes: usize,
    pub conflicts: Vec<SyncConflict>,
    #[serde(default)]
    pub blockers: Vec<super::RestoreBlocker>,
    /// Items moved by this run. Empty on a later status read; use `receipt` there.
    #[serde(default)]
    pub transfers: Vec<SyncTransfer>,
    /// How many items this run compared. Zero on a later status read.
    #[serde(default)]
    pub compared: usize,
    #[serde(default)]
    pub receipt: Option<SyncReceipt>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Version {
    id: String,
    parents: Vec<String>,
    digest: String,
    deleted: bool,
    /// Creation time (unix seconds). Zero for manifests written before timestamps existed.
    #[serde(default)]
    at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    space_id: String,
    heads: BTreeMap<String, Vec<Version>>,
    #[serde(default)]
    history: BTreeMap<String, Vec<Version>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionObject {
    key: String,
    version_id: String,
    entity: Option<PortableEntity>,
}

#[derive(Clone)]
struct LocalState {
    digest: String,
    heads: Vec<String>,
    deleted: bool,
}

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs() as i64)
}

fn endpoint(value: &str) -> Result<Url, String> {
    let mut url = Url::parse(value).map_err(|_| "WebDAV 地址无效".to_string())?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || url.username() != ""
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("WebDAV 需要 HTTPS 地址；仅本机测试允许 HTTP".into());
    }
    if !url.path().ends_with('/') {
        url.set_path(&format!("{}/", url.path()));
    }
    Ok(url)
}

/// A remote object's bytes and its ETag, when the server sent one.
type RemoteFile = (Vec<u8>, Option<String>);

struct Dav {
    client: Client,
    base: Url,
    username: String,
    password: String,
}

impl Dav {
    fn new(base: Url, username: &str, password: &str) -> Result<Self, String> {
        let client = Client::builder()
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法建立 WebDAV 连接".to_string())?;
        Ok(Self {
            client,
            base,
            username: username.into(),
            password: password.into(),
        })
    }
    fn url(&self, name: &str) -> Result<Url, String> {
        self.base.join(name).map_err(|_| "WebDAV 路径无效".into())
    }
    fn request(
        &self,
        method: Method,
        name: &str,
    ) -> Result<reqwest::blocking::RequestBuilder, String> {
        Ok(self
            .client
            .request(method, self.url(name)?)
            .basic_auth(&self.username, Some(&self.password)))
    }
    fn send(&self, request: reqwest::blocking::RequestBuilder) -> Result<Response, String> {
        request
            .send()
            .map_err(|error| format!("WebDAV 无法连接：{error}"))
    }
    fn read(&self, name: &str) -> Result<Option<RemoteFile>, String> {
        let response = self.send(self.request(Method::GET, name)?)?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(format!("WebDAV 读取失败：HTTP {}", response.status()));
        }
        let etag = response
            .headers()
            .get(ETAG)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let mut bytes = Vec::new();
        response
            .take((MAX_REMOTE + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| "WebDAV 响应读取失败".to_string())?;
        if bytes.len() > MAX_REMOTE {
            return Err("WebDAV 资料超过大小限制".into());
        }
        Ok(Some((bytes, etag)))
    }
    fn put(&self, name: &str, bytes: Vec<u8>, etag: Option<&str>) -> Result<bool, String> {
        if bytes.len() > MAX_REMOTE {
            return Err("WebDAV 资料超过大小限制".into());
        }
        let request = self
            .request(Method::PUT, name)?
            .header("content-type", "application/octet-stream")
            .body(bytes);
        let request = if let Some(etag) = etag {
            request.header(IF_MATCH, etag)
        } else {
            request.header(IF_NONE_MATCH, "*")
        };
        let response = self.send(request)?;
        if response.status() == StatusCode::PRECONDITION_FAILED {
            return Ok(false);
        }
        if !response.status().is_success() {
            return Err(format!("WebDAV 条件写入失败：HTTP {}", response.status()));
        }
        Ok(true)
    }
    fn mkdir_versions(&self) -> Result<(), String> {
        let method = Method::from_bytes(b"MKCOL").map_err(|_| "WebDAV 方法不可用".to_string())?;
        let response = self.send(self.request(method, "versions/")?)?;
        if response.status().is_success()
            || matches!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED | StatusCode::CONFLICT
            )
        {
            return Ok(());
        }
        Err(format!(
            "WebDAV 无法建立版本目录：HTTP {}",
            response.status()
        ))
    }
    fn list(&self) -> Result<(), String> {
        let method =
            Method::from_bytes(b"PROPFIND").map_err(|_| "WebDAV 方法不可用".to_string())?;
        let response = self.send(self.request(method, "")?.header("Depth", "0"))?;
        if response.status() != StatusCode::MULTI_STATUS {
            return Err(format!("WebDAV 列表不受支持：HTTP {}", response.status()));
        }
        Ok(())
    }
    fn delete(&self, name: &str, etag: &str) -> Result<(), String> {
        let response = self.send(self.request(Method::DELETE, name)?.header(IF_MATCH, etag))?;
        if !response.status().is_success() {
            return Err(format!(
                "WebDAV 测试文件清理失败：HTTP {}",
                response.status()
            ));
        }
        Ok(())
    }
}

fn test_connection(dav: &Dav) -> Result<(), String> {
    dav.list()?;
    let name = format!("test-{}.cliora", Uuid::new_v4());
    if !dav.put(&name, b"cliora-webdav-test".to_vec(), None)? {
        return Err("WebDAV 测试文件已存在".into());
    }
    let result = (|| -> Result<(), String> {
        let (bytes, etag) = dav.read(&name)?.ok_or("WebDAV 无法读取刚写入的测试文件")?;
        if bytes != b"cliora-webdav-test" {
            return Err("WebDAV 测试文件内容不一致".into());
        }
        let etag = etag.ok_or("WebDAV 未返回测试文件 ETag")?;
        if dav.put(
            &name,
            b"wrong-conditional".to_vec(),
            Some("\"cliora-wrong-etag\""),
        )? {
            return Err("WebDAV 忽略 If-Match，无法安全同步".into());
        }
        if !dav.put(&name, b"cliora-webdav-updated".to_vec(), Some(&etag))? {
            return Err("WebDAV 条件更新测试失败".into());
        }
        let (bytes, _) = dav.read(&name)?.ok_or("WebDAV 条件更新后文件丢失")?;
        if bytes != b"cliora-webdav-updated" {
            return Err("WebDAV 条件更新未生效".into());
        }
        Ok(())
    })();
    let cleanup = dav
        .read(&name)?
        .and_then(|(_, etag)| etag)
        .ok_or("WebDAV 测试文件无 ETag".to_string())
        .and_then(|etag| dav.delete(&name, &etag));
    result?;
    cleanup
}

fn validate_manifest(manifest: &Manifest, space_id: &str) -> Result<(), String> {
    if !matches!(manifest.schema_version, 1..=super::SNAPSHOT_VERSION)
        || manifest.space_id != space_id
        || manifest.heads.len() > 10_000
        || manifest.history.len() > 10_000
    {
        return Err("同步清单版本、空间或数量不受支持".into());
    }
    for (key, heads) in &manifest.heads {
        if key.len() > 300 || !key.contains(':') || heads.len() > MAX_HEADS || heads.is_empty() {
            return Err("同步清单实体无效".into());
        }
        let mut ids = BTreeSet::new();
        for head in heads
            .iter()
            .chain(manifest.history.get(key).into_iter().flatten())
        {
            if Uuid::parse_str(&head.id).is_err()
                || head.parents.len() > MAX_HEADS
                || head.digest.len() != 64
                || !head.digest.bytes().all(|byte| byte.is_ascii_hexdigit())
                || !ids.insert(&head.id)
                || head.parents.contains(&head.id)
            {
                return Err("同步清单版本无效".into());
            }
        }
    }
    if manifest
        .history
        .keys()
        .any(|key| !manifest.heads.contains_key(key))
        || manifest.history.values().map(Vec::len).sum::<usize>() > 100_000
    {
        return Err("同步清单版本历史无效".into());
    }
    Ok(())
}

fn descends_from(manifest: &Manifest, key: &str, head: &Version, ancestor: &str) -> bool {
    let versions: BTreeMap<_, _> = manifest
        .history
        .get(key)
        .into_iter()
        .flatten()
        .chain(manifest.heads.get(key).into_iter().flatten())
        .map(|version| (version.id.as_str(), version))
        .collect();
    let mut pending = vec![head.id.as_str()];
    let mut visited = BTreeSet::new();
    while let Some(id) = pending.pop() {
        if id == ancestor {
            return true;
        }
        if !visited.insert(id) {
            continue;
        }
        if let Some(version) = versions.get(id) {
            pending.extend(version.parents.iter().map(String::as_str));
        }
    }
    false
}

fn read_space(dav: &Dav, password: &str) -> Result<Option<(String, [u8; 32])>, String> {
    let Some((bytes, _)) = dav.read("space.cliora")? else {
        return Ok(None);
    };
    crypto::open_sync_space(password, &bytes).map(Some)
}

fn read_manifest(
    dav: &Dav,
    space_id: &str,
    key: &[u8; 32],
) -> Result<Option<(Manifest, String)>, String> {
    let Some((bytes, etag)) = dav.read("manifest.cliora")? else {
        return Ok(None);
    };
    let etag = etag.ok_or("WebDAV 未返回 ETag，无法安全同步")?;
    if etag.starts_with("W/") {
        return Err("WebDAV 返回弱 ETag，无法安全进行条件写入".into());
    }
    if bytes.is_empty() {
        return Err(EMPTY_MANIFEST_ERROR.into());
    }
    let plain = crypto::open_sync(key, space_id, &bytes)
        .map_err(|error| format!("读取远端清单 manifest.cliora 失败：{error}"))?;
    let manifest: Manifest =
        serde_json::from_slice(&plain).map_err(|_| "同步清单结构损坏".to_string())?;
    validate_manifest(&manifest, space_id)?;
    Ok(Some((manifest, etag)))
}

fn save_manifest(
    dav: &Dav,
    manifest: &Manifest,
    key: &[u8; 32],
    etag: Option<&str>,
) -> Result<bool, String> {
    let mut upgraded = manifest.clone();
    upgraded.schema_version = super::SNAPSHOT_VERSION;
    let manifest = &upgraded;
    validate_manifest(manifest, &manifest.space_id)?;
    let plain = serde_json::to_vec(manifest).map_err(|_| "无法整理同步清单".to_string())?;
    let bytes = crypto::seal_sync(key, &manifest.space_id, &plain)?;
    let digest = Sha256::digest(&bytes);
    if !dav.put("manifest.cliora", bytes, etag)? {
        return Ok(false);
    }
    // A successful PUT alone does not establish that the server kept the manifest.
    // Only acknowledge the outbox after reading back the encrypted bytes we published.
    match dav.read("manifest.cliora")? {
        Some((stored, _)) if stored.is_empty() => Err(EMPTY_MANIFEST_ERROR.into()),
        Some((stored, _)) if Sha256::digest(&stored) == digest => Ok(true),
        _ => Err("远端清单 manifest.cliora 写入后已变化或丢失，请重试同步".into()),
    }
}

fn read_config(db: &Database) -> Result<Option<SyncConfig>, String> {
    db.with_connection(|conn| conn.query_row(
        "SELECT endpoint,username,auth_secret_id,space_secret_id,space_id,enabled,last_success,last_error,retry_after,failure_count FROM sync_config WHERE id=1", [], |row| Ok(SyncConfig {
            endpoint: row.get(0)?, username: row.get(1)?, auth_secret_id: row.get(2)?,
            space_secret_id: row.get(3)?, space_id: row.get(4)?, enabled: row.get::<_,i64>(5)? != 0,
            last_success: row.get(6)?, last_error: row.get(7)?, retry_after: row.get(8)?,
            failure_count: row.get::<_,i64>(9)?.max(0) as u32,
        })).optional().map_err(|error| error.to_string()))
}

// Project paths, CLI login accounts and the active configuration of each scope
// belong to this device: an account is a native login directory here, and an
// active binding records what this device's native files hold and which login
// context they use. Keep legacy remote heads intact, including tombstones,
// without applying them or publishing local deletions. Configuration bundles
// retain their own scope.
fn webdav_key(key: &str) -> bool {
    !key.starts_with("project:") && !key.starts_with("workspace:") && !key.starts_with("repository:")
        && !key.starts_with("account:") && !key.starts_with("binding:")
}

/// Earlier versions synchronized accounts and active bindings. Their unfinished
/// native writes and blockers would retry forever against this device's own login
/// state; WebDAV no longer owns them, so drop that bookkeeping. Native files stay.
fn forget_device_bound(db: &Database) -> Result<(), String> {
    let device_bound = |key: &str| key.starts_with("account:") || key.starts_with("binding:");
    let blockers = super::load_blockers(db)?;
    if blockers.iter().any(|item| device_bound(&item.key)) {
        let kept: Vec<_> = blockers.into_iter().filter(|item| !device_bound(&item.key)).collect();
        super::write_blockers(db, &kept)?;
    }
    db.with_connection(|conn| {
        let pending = super::pending_native_on(conn)?;
        if !pending.iter().any(|key| device_bound(key)) { return Ok(()) }
        let kept = pending.into_iter().filter(|key| !device_bound(key)).collect();
        super::write_pending_native_on(conn, &kept)
    })
}

fn webdav_entity(entity: &PortableEntity) -> bool {
    webdav_key(&entity.key()) && match &entity.payload {
        PortablePayload::Deployment(value) => crate::accounts::selection::split_key(&value.scope_key).1 == "global",
        PortablePayload::Prompt(value) => value.item.project_id.is_none() && matches!(value.metadata.scope,crate::prompts::PromptScope::Global),
        PortablePayload::Library(value) => value.project_id.is_none(),
        PortablePayload::AcpPreset(value) => !preset_has_local_paths(value),
        PortablePayload::EnvGroup(value) => matches!(value.scope, crate::env_vars::EnvScope::Global),
        _ => true,
    }
}

fn preset_has_local_paths(preset: &super::PortableAcpLaunchPreset) -> bool {
    fn local(value: &str) -> bool {
        // Windows treats a Unix-rooted path as drive-relative. A peer may have
        // written it on Unix, so check both forms independently of this OS.
        value.starts_with(['/', '\\']) || super::looks_absolute(value)
    }
    preset.additional_directories.iter().any(|dir| local(dir))
        || preset.mcp_servers.iter().any(|server| local(&server.command) || server.args.iter().any(|arg| {
            local(arg) || arg.starts_with('-') && arg.split_once('=').is_some_and(|(_, value)| local(value))
        }))
}

fn setting_keys(conn:&Connection,name:&str)->Result<BTreeSet<String>,String>{
    let value:Option<String>=conn.query_row("SELECT value FROM app_settings WHERE key=?1",[name],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
    value.as_deref().map(serde_json::from_str).transpose().map(|value|value.unwrap_or_default()).map_err(|_|"本机同步范围记录损坏".into())
}
fn write_keys(conn:&Connection,name:&str,keys:&BTreeSet<String>)->Result<(),String>{
    conn.execute("INSERT INTO app_settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![name,serde_json::to_string(keys).map_err(|e|e.to_string())?]).map_err(|e|e.to_string())?;Ok(())
}
/// Record scope transitions before a later deletion can erase their source metadata.
pub(crate) fn remember_prompt_scope(conn:&Connection,id:&str,scope:&crate::prompts::PromptScope)->Result<(),String>{
    remember_library_scope(conn, id, !matches!(scope, crate::prompts::PromptScope::Global))
}

pub(crate) fn remember_library_scope(conn: &Connection, id: &str, local: bool) -> Result<(), String> {
    let label = conn.query_row("SELECT title FROM library_items WHERE id=?1", [id], |r| r.get::<_, String>(0))
        .optional().map_err(|e| e.to_string())?.unwrap_or_else(|| id.into());
    remember_scope(conn, LocalOnlyItem { key: format!("library:{id}"), label, kind: "library".into(),
        reason: "项目或仓库范围的资料保留在本机，可通过加密迁移包保留归属".into() }, local)
}

fn preset_item(preset: &super::PortableAcpLaunchPreset) -> LocalOnlyItem {
    LocalOnlyItem { key: format!("acp_preset:{}", preset.id), label: preset.name.clone(), kind: "acp_preset".into(),
        reason: "启动预设包含仅适用于本机的路径，可通过加密迁移包迁移".into() }
}

pub(crate) fn remember_preset_scope(conn: &Connection, preset: crate::acp_presets::AcpLaunchPreset) -> Result<(), String> {
    let portable = preset.into();
    remember_scope(conn, preset_item(&portable), preset_has_local_paths(&portable))
}

fn env_group_local_item(id: &str, name: &str) -> LocalOnlyItem {
    LocalOnlyItem {
        key: format!("env_group:{id}"),
        label: name.to_owned(),
        kind: "env_group".into(),
        reason: "项目或仓库范围的环境变量组保留在本机，可通过加密迁移包迁移".into(),
    }
}

pub(crate) fn remember_env_group_scope(
    conn: &Connection,
    id: &str,
    name: &str,
    scope: &crate::env_vars::EnvScope,
) -> Result<(), String> {
    let local = !matches!(scope, crate::env_vars::EnvScope::Global);
    remember_scope(conn, env_group_local_item(id, name), local)
}

fn remember_scope(conn: &Connection, item: LocalOnlyItem, local: bool) -> Result<(), String> {
    let key = item.key.clone();
    let mut keys=setting_keys(conn,"webdav_local_only_keys")?;
    if !local && !keys.contains(&key) { return Ok(()); }
    let text:Option<String>=conn.query_row("SELECT value FROM app_settings WHERE key='webdav_local_only_details'",[],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
    let mut details:BTreeMap<String,LocalOnlyItem>=text.as_deref().map(serde_json::from_str).transpose().map_err(|_|"本机同步保留记录损坏")?.unwrap_or_default();
    if local {
        keys.insert(key.clone());
        details.insert(key, item);
    } else { keys.remove(&key);details.remove(&key); }
    write_keys(conn,"webdav_local_only_keys",&keys)?;
    conn.execute("INSERT INTO app_settings(key,value) VALUES('webdav_local_only_details',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[serde_json::to_string(&details).map_err(|e|e.to_string())?]).map_err(|e|e.to_string())?;
    Ok(())
}

fn scoped_local_items(conn:&Connection)->Result<Vec<LocalOnlyItem>,String>{
    let rows=super::read_rows(conn,"SELECT id,title,category,project_id FROM library_items WHERE kind='prompt' ORDER BY id",|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?)))?;
    let mut result=Vec::new();
    for(id,title,category,project_id)in rows{
        let item=crate::library::LibraryItem{id:id.clone(),kind:crate::library::LibraryKind::Prompt,title:title.clone(),body:String::new(),category,project_id,version:0,updated_at:0};
        let meta=super::prompt_metadata_on(conn,&item)?;
        if item.project_id.is_some() || !matches!(meta.scope,crate::prompts::PromptScope::Global){ result.push(LocalOnlyItem{key:format!("library:{id}"),label:title,kind:"library".into(),reason:"项目、仓库或待关联范围的提示词保留在本机，当前 WebDAV 不支持此范围；可用加密迁移包保留完整归属".into()}); }
    }
    result.extend(super::read_rows(conn, "SELECT id,title FROM library_items WHERE kind='rule' AND project_id IS NOT NULL", |row|
        Ok(LocalOnlyItem { key: format!("library:{}", row.get::<_, String>(0)?), label: row.get(1)?, kind: "library".into(),
            reason: "项目规则仅保留在本机".into() }))?);
    for preset in crate::acp_presets::list_on(conn)? {
        let portable = preset.into();
        if preset_has_local_paths(&portable) { result.push(preset_item(&portable)); }
    }
    for group in crate::env_vars::list_portable_on(conn)? {
        if !matches!(group.scope, crate::env_vars::EnvScope::Global) {
            result.push(env_group_local_item(&group.id, &group.name));
        }
    }
    Ok(result)
}
fn local_only_items(db:&Database)->Result<Vec<LocalOnlyItem>,String>{
    db.with_read_connection(|conn|{
        let mut items=scoped_local_items(conn)?;
        for(kind,sql)in [("workspace","SELECT id,name FROM workspace_projects ORDER BY id"),("repository","SELECT id,name FROM workspace_repositories ORDER BY id")]{
            for(id,label)in super::read_rows(conn,sql,|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?{items.push(LocalOnlyItem{key:format!("{kind}:{id}"),label,kind:kind.into(),reason:"项目组织与工作位置仅保留在本机；使用加密迁移包迁移，或在另一产品打开同一份项目清单".into()});}
        }
        let remote=setting_keys(conn,"webdav_remote_unsupported_keys")?;
        let details:Option<String>=conn.query_row("SELECT value FROM app_settings WHERE key='webdav_local_only_details'",[],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
        let details:BTreeMap<String,LocalOnlyItem>=details.as_deref().map(serde_json::from_str).transpose().map_err(|_|"本机同步保留记录损坏")?.unwrap_or_default();
        for key in setting_keys(conn,"webdav_local_only_keys")? {
            if (key.starts_with("library:") || key.starts_with("acp_preset:") || key.starts_with("env_group:"))&&!remote.contains(&key)&&items.iter().all(|item|item.key!=key) {
                items.push(details.get(&key).cloned().unwrap_or_else(||LocalOnlyItem{label:key.clone(),key,kind:"library".into(),reason:"此前的范围提示词保留屏障仍在，未发布云端删除；请通过兼容迁移包处理".into()}));
            }
        }
        for key in remote{
            if items.iter().all(|item|item.key!=key){let kind=key.split(':').next().unwrap_or("library").to_owned();items.push(LocalOnlyItem{label:key.clone(),key,kind,reason:"远端包含当前同步范围不支持的资料，已保留原版本，未覆盖本机；请用兼容迁移包接收".into()});}
        }
        Ok(items)
    })
}
fn remember_remote_unsupported(db:&Database,keys:&BTreeSet<String>)->Result<(),String>{
    if keys.is_empty(){return Ok(());}
    db.with_connection(|conn|{let mut existing=setting_keys(conn,"webdav_remote_unsupported_keys")?;existing.extend(keys.iter().cloned());write_keys(conn,"webdav_remote_unsupported_keys",&existing)})
}

// Deployment ids are hashes, so retain the local-only scope after deletion too.
// This is device metadata, never a remote tombstone or a project mutation.
fn local_only_keys(db: &Database, additional: &BTreeSet<String>) -> Result<BTreeSet<String>, String> {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let previous: Option<String> = tx.query_row("SELECT value FROM app_settings WHERE key='webdav_local_only_keys'", [], |row| row.get(0))
            .optional().map_err(|error| error.to_string())?;
        let mut keys: BTreeSet<String> = previous.as_deref().map(serde_json::from_str).transpose()
            .map_err(|_| "本机同步范围记录损坏")?.unwrap_or_default();
        keys.extend(additional.iter().cloned());
        keys.extend(scoped_local_items(&tx)?.into_iter().map(|item|item.key));
        keys.extend(super::resources::collect(&tx)?.into_iter().filter(|entity| !webdav_entity(entity)).map(|entity| entity.key()));
        let text = serde_json::to_string(&keys).map_err(|error| error.to_string())?;
        if previous.as_deref() != Some(text.as_str()) {
            tx.execute("INSERT INTO app_settings(key,value) VALUES ('webdav_local_only_keys',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [text])
                .map_err(|error| error.to_string())?;
        }
        keys.extend(setting_keys(&tx,"webdav_remote_unsupported_keys")?);
        tx.commit().map_err(|error| error.to_string())?;
        Ok(keys)
    })
}

pub(crate) fn read_conflicts(db: &Database) -> Result<Vec<SyncConflict>, String> {
    let excluded = local_only_keys(db, &BTreeSet::new())?;
    db.with_connection(|conn| {
        let value: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key='sync_conflicts'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        value
            .map(|text| serde_json::from_str::<Vec<SyncConflict>>(&text).map_err(|_| "同步冲突记录损坏".to_string()))
            .transpose()
            .map(|value| value.unwrap_or_default().into_iter().filter(|item| webdav_key(&item.key) && !excluded.contains(&item.key)).collect())
    })
}

/// Source versions from a configuration bundle. `run` replaces `sync_conflicts` and must not own these.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleHold {
    pub key: String,
    pub label: String,
    pub local_present: bool,
    pub local_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_key: Option<String>,
    pub version_id: String,
    pub digest: String,
    /// When the hold was recorded (unix seconds); zero for holds from older versions.
    #[serde(default)]
    pub at: i64,
    pub entity: PortableEntity,
    pub secret_ids: Vec<String>,
}

pub(crate) fn read_bundle_holds(db: &Database) -> Result<Vec<BundleHold>, String> {
    db.with_connection(|conn| read_bundle_holds_on(conn))
}

pub(crate) fn read_bundle_holds_on(conn: &Connection) -> Result<Vec<BundleHold>, String> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key='bundle_conflicts'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    value
        .map(|text| serde_json::from_str(&text).map_err(|_| "配置包冲突记录损坏".to_string()))
        .transpose()
        .map(|value| value.unwrap_or_default())
}

pub(crate) fn write_bundle_holds_on(conn: &Connection, holds: &[BundleHold]) -> Result<(), String> {
    conn.execute(
        "INSERT INTO app_settings (key,value) VALUES ('bundle_conflicts',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [serde_json::to_string(holds).map_err(|error| error.to_string())?],
    )
    .map(|_| ())
    .map_err(|error| error.to_string())
}

pub(crate) fn discard_bundle_holds(db: &Database, store: &dyn CredentialStore, entity_key: &str) -> Result<(), String> {
    let holds = read_bundle_holds(db)?;
    if !holds.iter().any(|hold| hold.key == entity_key) {
        return Ok(());
    }
    let mut kept = Vec::new();
    for hold in holds {
        if hold.key == entity_key {
            for id in &hold.secret_ids {
                store.delete(id)?;
            }
        } else {
            kept.push(hold);
        }
    }
    db.with_connection(|conn| write_bundle_holds_on(conn, &kept))
}

fn remember_present(conn: &Connection, tracked: &mut BTreeSet<String>, prefix: &str, sql: &str) -> Result<(), String> {
    for id in super::read_rows(conn, sql, |row| row.get::<_, String>(0))? {
        tracked.insert(format!("{prefix}:{id}"));
    }
    Ok(())
}

/// Drop outbox rows whose item is gone locally and was never synced.
/// A deleted item that still has sync state stays, so its deletion can upload.
fn forget_untracked_outbox(db: &Database) -> Result<(), String> {
    let excluded = local_only_keys(db, &BTreeSet::new())?;
    db.with_connection(|conn| {
        let mut tracked = BTreeSet::new();
        remember_present(conn, &mut tracked, "profile", "SELECT id FROM native_profiles")?;
        remember_present(conn, &mut tracked, "common", "SELECT tool FROM common_configs")?;
        remember_present(conn, &mut tracked, "project", "SELECT id FROM projects")?;
        remember_present(conn, &mut tracked, "library", "SELECT id FROM library_items")?;
        remember_present(conn, &mut tracked, "mcp", "SELECT id FROM mcp_definitions")?;
        remember_present(conn, &mut tracked, "skill", "SELECT id FROM skill_packages")?;
        remember_present(conn, &mut tracked, "account", "SELECT id FROM auth_accounts")?;
        remember_present(conn, &mut tracked, "acp_preset", "SELECT id FROM acp_launch_presets")?;
        remember_present(conn, &mut tracked, "env_group", "SELECT id FROM env_groups")?;
        let preferences: Option<String> = conn
            .query_row("SELECT value FROM app_settings WHERE key='preferences'", [], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())?;
        if preferences.is_some() {
            tracked.insert("preferences:managed".into());
        }
        for (tool, scope) in super::read_rows(
            conn,
            "SELECT tool,scope_key FROM applied_bindings WHERE scope_key='global' OR scope_key LIKE 'project:%'",
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )? {
            tracked.insert(format!("binding:{}", super::binding_id(&tool, &scope)));
        }
        for key in super::read_rows(conn, "SELECT entity_key FROM sync_entity_state", |row| row.get::<_, String>(0))? {
            tracked.insert(key);
        }
        let ids = super::read_rows(conn, "SELECT id FROM sync_outbox", |row| row.get::<_, String>(0))?;
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        for id in ids {
            if !webdav_key(&id) || excluded.contains(&id) || !tracked.contains(&id) {
                tx.execute("DELETE FROM sync_outbox WHERE id=?1", [id])
                    .map_err(|error| error.to_string())?;
            }
        }
        tx.commit().map_err(|error| error.to_string())
    })
}

pub fn status(db: &Database) -> Result<SyncStatus, String> {
    forget_untracked_outbox(db)?;
    let config = read_config(db)?;
    let pending_rotation: Option<String> = db.with_connection(|conn| {
        conn.query_row(
            "SELECT value FROM app_settings WHERE key='sync_rotation_pending'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| error.to_string())
    })?;
    let pending_changes: usize = db.with_connection(|conn| {
        conn.query_row("SELECT count(*) FROM sync_outbox", [], |row| {
            row.get::<_, i64>(0)
        })
        .map(|count| count.max(0) as usize)
        .map_err(|error| error.to_string())
    })?;
    let mut conflicts = read_conflicts(db)?;
    for conflict in &mut conflicts {
        for version in &mut conflict.versions {
            version.entity = None;
        }
    }
    for hold in read_bundle_holds(db)? {
        let version = SyncConflictVersion {
            id: hold.version_id,
            digest: hold.digest,
            deleted: false,
            at: hold.at,
            entity: None,
        };
        if let Some(existing) = conflicts.iter_mut().find(|item| item.key == hold.key) {
            if !existing.versions.iter().any(|item| item.id == version.id) {
                existing.versions.push(version);
                existing.remote_versions = existing.versions.len();
            }
        } else {
            conflicts.push(SyncConflict {
                key: hold.key,
                local_key: hold.local_key,
                label: hold.label,
                local_present: hold.local_present,
                local_digest: hold.local_digest,
                remote_versions: 1,
                remote_deleted: false,
                versions: vec![version],
            });
        }
    }
    Ok(SyncStatus {
        local_only: local_only_items(db)?,
        configured: config.is_some(),
        enabled: config.as_ref().is_some_and(|item| item.enabled),
        endpoint: config.as_ref().map(|item| item.endpoint.clone()),
        last_success: config.as_ref().and_then(|item| item.last_success),
        last_error: config
            .as_ref()
            .and_then(|item| item.last_error.clone())
            .or(pending_rotation),
        retry_after: config.as_ref().map(|item| item.retry_after),
        uploaded: 0,
        downloaded: 0,
        pending_changes,
        conflicts,
        blockers: super::load_blockers(db).unwrap_or_default(),
        transfers: Vec::new(),
        compared: 0,
        receipt: read_receipt(db),
    })
}

fn read_receipt(db: &Database) -> Option<SyncReceipt> {
    let raw: Option<String> = db
        .with_connection(|conn| {
            conn.query_row(
                "SELECT value FROM app_settings WHERE key='sync_last_receipt'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())
        })
        .ok()
        .flatten();
    raw.and_then(|text| serde_json::from_str(&text).ok())
}

fn describe_transfer(entity: Option<&super::PortableEntity>, key: &str) -> (String, String, bool) {
    if let Some(entity) = entity {
        return (entity.label(), entity.kind().to_string(), false);
    }
    let kind = key.split(':').next().unwrap_or("item").to_string();
    (String::new(), kind, true)
}

fn report_progress(
    progress: &dyn Fn(&SyncProgress),
    phase: &str,
    detail: &str,
    done: usize,
    total: usize,
) {
    progress(&SyncProgress {
        phase: phase.to_string(),
        detail: detail.to_string(),
        done,
        total,
        key: String::new(),
        direction: String::new(),
        kind: String::new(),
        deleted: false,
    });
}

fn record_transfer(
    transfers: &mut Vec<SyncTransfer>,
    progress: &dyn Fn(&SyncProgress),
    direction: &str,
    key: &str,
    described: (String, String, bool),
    done: usize,
    total: usize,
) {
    let (label, kind, deleted) = described;
    transfers.push(SyncTransfer {
        direction: direction.to_string(),
        key: key.to_string(),
        label: label.clone(),
        kind: kind.clone(),
        deleted,
    });
    progress(&SyncProgress {
        phase: "transfer".to_string(),
        detail: if label.is_empty() { kind.clone() } else { label },
        done,
        total,
        key: key.to_string(),
        direction: direction.to_string(),
        kind,
        deleted,
    });
}

#[allow(clippy::too_many_arguments)]
fn take_remote(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    dav: &Dav,
    key: &[u8; 32],
    space_id: &str,
    entity_key: &str,
    head: &Version,
    expected_digest: &str,
    verified: &BTreeMap<(String, String), Option<PortableEntity>>,
) -> Result<(String, String, bool), String> {
    let entity = if let Some(cached) = verified.get(&(entity_key.to_string(), head.id.clone())) {
        cached.clone()
    } else {
        read_version(dav, key, space_id, entity_key, head)?
    };
    let described = describe_transfer(entity.as_ref(), entity_key);
    apply_entity(db, store, registry, entity_key, entity, expected_digest, true)?;
    Ok(described)
}

pub fn configure(
    db: &Database,
    store: &dyn CredentialStore,
    setup: SyncSetup,
) -> Result<ConfigureResult, String> {
    #[cfg(test)]
    let fixture_lock = fixture_sync_lock(db)?;
    #[cfg(test)]
    let _guard = fixture_lock.try_lock().map_err(|_| "同步正在进行，请稍后修改配置".to_string())?;
    #[cfg(not(test))]
    let _guard = SYNC_LOCK
        .try_lock()
        .map_err(|_| "同步正在进行，请稍后修改配置".to_string())?;
    let url = endpoint(&setup.endpoint)?;
    if setup.username.is_empty() || setup.auth_password.is_empty() {
        return Err("请输入 WebDAV 用户名和密码".into());
    }
    let dav = Dav::new(url.clone(), &setup.username, &setup.auth_password)?;
    let old = read_config(db)?;
    let mut encryption_password = if setup.encryption_password.is_empty() {
        setup.auth_password.clone()
    } else {
        setup.encryption_password.clone()
    };
    if encryption_password.len() < 12 {
        return Err("WebDAV 密码至少 12 位，或设置独立加密口令".into());
    }
    let previous_password = if !setup.previous_encryption_password.is_empty() {
        Some(setup.previous_encryption_password.clone())
    } else {
        None
    };
    let mut finalize_rotation = false;
    let (space_id, key, created_space) = match dav.read("space.cliora")? {
        Some((old_bytes, etag)) => {
            // A newly supplied working password repairs a locked/lost local
            // credential. Only consult the old store when rotation needs it.
            let unlock = |password: &str| crypto::open_sync_space(password, &old_bytes).ok()
                .map(|space| (space, password.to_owned()));
            let opened = unlock(&encryption_password)
                .or_else(|| previous_password.as_deref()
                    .and_then(unlock))
                .or_else(|| old.as_ref().filter(|item| item.endpoint == url.as_str())
                    .and_then(|existing| store.get(&existing.space_secret_id).ok())
                    .and_then(|password| unlock(&password)))
                .ok_or("同步空间无法用当前或旧加密口令解锁；本机连接保持不变")?;
            let ((space_id, key), working_password) = opened;
            read_manifest(&dav, &space_id, &key)?.ok_or("远端同步清单缺失；请先恢复远端备份")?;
            if setup.confirmed_space_id.as_ref().is_some_and(|id| id != &space_id) {
                return Err("确认期间远端空间已变化，请重新验证连接".into());
            }
            let replacement = old.as_ref().is_some_and(|existing| {
                existing.endpoint == url.as_str() && existing.space_id != space_id
            });
            if replacement && setup.confirmed_space_id.is_none() {
                return Ok(ConfigureResult::Replacement { replacement_space_id: space_id });
            }
            test_connection(&dav)?;
            if replacement {
                // Joining another space must not rotate its other devices' passphrases.
                encryption_password = working_password;
            } else if crypto::open_primary_sync_space(&encryption_password, &old_bytes).is_err() {
                let etag = etag.ok_or("WebDAV 未返回同步空间 ETag，无法安全轮换口令")?;
                if etag.starts_with("W/") {
                    return Err("WebDAV 返回弱 ETag，无法安全轮换口令".into());
                }
                let next = crypto::stage_sync_space_rotation(
                    &space_id,
                    &key,
                    &encryption_password,
                    &old_bytes,
                )?;
                let verified = crypto::open_sync_space(&encryption_password, &next)?;
                if verified != (space_id.clone(), key) {
                    return Err("新同步口令验证失败".into());
                }
                if !dav.put("space.cliora", next, Some(&etag))? {
                    return Err("同步空间在口令轮换期间变化；本机连接保持不变".into());
                }
                let readback = dav
                    .read("space.cliora")?
                    .ok_or("轮换后同步空间无法读取；旧本机凭据已保留")?;
                if crypto::open_primary_sync_space(&encryption_password, &readback.0)?
                    != (space_id.clone(), key)
                {
                    return Err("轮换后同步空间验证失败；旧本机凭据已保留".into());
                }
                finalize_rotation = true;
            } else if old
                .as_ref()
                .is_some_and(|existing| existing.endpoint == url.as_str())
            {
                finalize_rotation = crypto::sync_space_has_previous(&old_bytes)?;
            }
            (space_id, key, false)
        }
        None => {
            if setup.confirmed_space_id.is_some() {
                return Err("确认期间远端空间已消失，请检查地址".into());
            }
            if dav.read("manifest.cliora")?.is_some() {
                return Err(
                    "远端清单存在但空间密钥文件缺失；请先恢复远端备份，本机资料未改动".into(),
                );
            }
            let (space_id, key, space_bytes) = crypto::make_sync_space(&encryption_password)?;
            dav.mkdir_versions()?;
            if !dav.put("space.cliora", space_bytes, None)? {
                return Err("远端同步空间刚被其他设备建立，请重新连接".into());
            }
            (space_id, key, true)
        }
    };
    match read_manifest(&dav, &space_id, &key)? {
        Some(_) => {}
        None => {
            if !created_space {
                return Err("远端同步清单缺失；请先恢复远端备份，本机资料未改动".into());
            }
            let manifest = Manifest {
                schema_version: super::SNAPSHOT_VERSION,
                space_id: space_id.clone(),
                heads: BTreeMap::new(),
                history: BTreeMap::new(),
            };
            if !save_manifest(&dav, &manifest, &key, None)? {
                return Err("远端同步空间刚被其他设备建立，请重新连接".into());
            }
        }
    }
    if created_space {
        test_connection(&dav)?;
    }
    let auth_id = format!("sync-auth-{}", Uuid::new_v4());
    let space_secret_id = format!("sync-space-{}", Uuid::new_v4());
    store.put(&auth_id, &setup.auth_password)?;
    if let Err(error) = store.put(&space_secret_id, &encryption_password) {
        let _ = store.delete(&auth_id);
        return Err(error);
    }
    let result = db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        if old.as_ref().is_some_and(|item| item.space_id != space_id || item.endpoint != url.as_str()) {
            tx.execute("DELETE FROM sync_entity_state", []).map_err(|error| error.to_string())?;
            tx.execute("DELETE FROM sync_seen", []).map_err(|error| error.to_string())?;
            // Older clients mixed remote exclusions into the local set. Keep explicit
            // device-level scope decisions, including deleted items, across a switch.
            let remote = setting_keys(&tx, "webdav_remote_unsupported_keys")?;
            if !remote.is_empty() {
                let mut local = setting_keys(&tx, "webdav_local_only_keys")?;
                let retained = super::read_rows(&tx, "SELECT j.key FROM app_settings s, json_each(s.value) j WHERE s.key='webdav_local_only_details'", |row| row.get::<_, String>(0))?;
                local.retain(|key| !remote.contains(key) || retained.contains(key));
                write_keys(&tx, "webdav_local_only_keys", &local)?;
            }
            tx.execute("DELETE FROM app_settings WHERE key IN ('sync_conflicts','sync_last_receipt','webdav_remote_unsupported_keys')", []).map_err(|error| error.to_string())?;
            tx.execute("UPDATE sync_config SET last_success=NULL WHERE id=1", []).map_err(|error| error.to_string())?;
        }
        tx.execute("INSERT INTO sync_config (id,endpoint,username,auth_secret_id,space_secret_id,space_id,epoch,enabled,last_success,last_error,retry_after,failure_count)
            VALUES (1,?1,?2,?3,?4,?5,1,?6,NULL,NULL,0,0)
            ON CONFLICT(id) DO UPDATE SET endpoint=excluded.endpoint,username=excluded.username,auth_secret_id=excluded.auth_secret_id,
            space_secret_id=excluded.space_secret_id,space_id=excluded.space_id,epoch=1,enabled=excluded.enabled,
            last_error=NULL,retry_after=0,failure_count=0",
            params![url.as_str(),setup.username,auth_id,space_secret_id,space_id,setup.enabled as i64])
            .map_err(|error| error.to_string())?;
        if finalize_rotation {
            tx.execute("INSERT INTO app_settings (key,value) VALUES ('sync_rotation_pending',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                ["口令轮换待完成：请重新验证并保存连接以移除旧包装"])
                .map_err(|error| error.to_string())?;
        } else {
            tx.execute("DELETE FROM app_settings WHERE key='sync_rotation_pending'", [])
                .map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())
    });
    if let Err(error) = result {
        let _ = store.delete(&auth_id);
        let _ = store.delete(&space_secret_id);
        return Err(error);
    }
    // Once committed, the current credentials work with either staged or finalized space headers.
    if let Some(old) = old {
        let _ = store.delete(&old.auth_secret_id);
        let _ = store.delete(&old.space_secret_id);
    }
    if finalize_rotation {
        let finish = (|| -> Result<(), String> {
            let (bytes, etag) = dav
                .read("space.cliora")?
                .ok_or("口令轮换待完成：远端空间无法读取")?;
            if crypto::open_primary_sync_space(&encryption_password, &bytes)?
                != (space_id.clone(), key)
            {
                return Err("口令轮换待完成：新口令无法验证远端空间".into());
            }
            let etag = etag.ok_or("口令轮换待完成：WebDAV 未返回 ETag")?;
            if etag.starts_with("W/") {
                return Err("WebDAV 返回弱 ETag，无法安全完成口令轮换".into());
            }
            if !dav.put(
                "space.cliora",
                crypto::finish_sync_space_rotation(&bytes)?,
                Some(&etag),
            )? {
                return Err("口令轮换待完成：远端空间已变化，请重试；旧与新口令仍可恢复".into());
            }
            let final_bytes = dav
                .read("space.cliora")?
                .ok_or("口令轮换后远端空间不可读取，请重试")?
                .0;
            if crypto::open_primary_sync_space(&encryption_password, &final_bytes)?
                != (space_id.clone(), key)
            {
                return Err("口令轮换后新口令验证失败，请重试".into());
            }
            Ok(())
        })();
        if let Err(error) = finish {
            let message =
                format!("口令轮换待完成：{error}；本机新凭据已保存，请重新验证并保存连接");
            let _ = db.with_connection(|conn| {
                let tx = conn.transaction().map_err(|error| error.to_string())?;
                tx.execute(
                    "UPDATE sync_config SET last_error=?1 WHERE id=1",
                    [&message],
                )
                .map_err(|error| error.to_string())?;
                tx.execute(
                    "UPDATE app_settings SET value=?1 WHERE key='sync_rotation_pending'",
                    [&message],
                )
                .map_err(|error| error.to_string())?;
                tx.commit().map_err(|error| error.to_string())
            });
            return Err(message);
        }
        db.with_connection(|conn| {
            conn.execute(
                "DELETE FROM app_settings WHERE key='sync_rotation_pending'",
                [],
            )
            .map_err(|error| error.to_string())?;
            Ok(())
        })?;
    }
    status(db).map(|status| ConfigureResult::Connected(Box::new(status)))
}

pub fn set_enabled(db: &Database, enabled: bool) -> Result<SyncStatus, String> {
    db.with_connection(|conn| {
        if conn
            .execute(
                "UPDATE sync_config SET enabled=?1 WHERE id=1",
                [enabled as i64],
            )
            .map_err(|error| error.to_string())?
            == 0
        {
            return Err("请先配置 WebDAV".into());
        }
        Ok(())
    })?;
    status(db)
}

fn local_states(db: &Database) -> Result<BTreeMap<String, LocalState>, String> {
    db.with_connection(|conn| {
        let mut statement = conn
            .prepare("SELECT entity_key,local_digest,heads_json,deleted FROM sync_entity_state")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        let mut result = BTreeMap::new();
        for row in rows {
            let (key, digest, heads, deleted) = row.map_err(|error| error.to_string())?;
            result.insert(
                key,
                LocalState {
                    digest,
                    heads: serde_json::from_str(&heads)
                        .map_err(|_| "本机同步状态损坏".to_string())?,
                    deleted: deleted != 0,
                },
            );
        }
        Ok(result)
    })
}

fn save_state(
    db: &Database,
    entity_key: &str,
    digest: &str,
    heads: &[String],
    deleted: bool,
) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute("INSERT INTO sync_entity_state (entity_key,local_digest,heads_json,deleted) VALUES (?1,?2,?3,?4)
            ON CONFLICT(entity_key) DO UPDATE SET local_digest=excluded.local_digest,heads_json=excluded.heads_json,deleted=excluded.deleted",
            params![entity_key,digest,serde_json::to_string(heads).map_err(|error| error.to_string())?,deleted as i64])
            .map_err(|error| error.to_string())?;
        Ok(())
    })
}

fn version_path(id: &str) -> Result<String, String> {
    Uuid::parse_str(id).map_err(|_| "远端版本 ID 无效".to_string())?;
    Ok(format!("versions/{id}.cliora"))
}

fn read_version(
    dav: &Dav,
    key: &[u8; 32],
    space_id: &str,
    entity_key: &str,
    head: &Version,
) -> Result<Option<PortableEntity>, String> {
    let path = version_path(&head.id)?;
    let (bytes, _) = dav
        .read(&path)?
        .ok_or("远端版本文件缺失")?;
    let plaintext = crypto::open_sync(key, space_id, &bytes)
        .map_err(|error| format!("读取远端版本 {path} 失败：{error}"))?;
    let object: VersionObject =
        serde_json::from_slice(&plaintext).map_err(|_| "远端版本结构损坏".to_string())?;
    if object.key != entity_key
        || object.version_id != head.id
        || object.entity.is_none() != head.deleted
    {
        return Err("远端版本与同步清单不匹配".into());
    }
    if let Some(entity) = &object.entity {
        if entity.key() != entity_key || entity.digest()? != head.digest {
            return Err("远端版本内容摘要不匹配".into());
        }
        super::validate_snapshot(&PortableSnapshot {
            schema_version: super::SNAPSHOT_VERSION,
            entities: vec![entity.clone()],
        })?;
    }
    Ok(object.entity)
}

fn write_version(
    dav: &Dav,
    key: &[u8; 32],
    space_id: &str,
    entity_key: &str,
    version: &Version,
    entity: Option<PortableEntity>,
) -> Result<(), String> {
    let object = VersionObject {
        key: entity_key.into(),
        version_id: version.id.clone(),
        entity,
    };
    let plain = serde_json::to_vec(&object).map_err(|_| "无法整理同步版本".to_string())?;
    let path = version_path(&version.id)?;
    let bytes = crypto::seal_sync(key, space_id, &plain)?;
    if !dav.put(&path, bytes, None)? {
        return Err("远端版本 ID 已存在，已停止同步".into());
    }
    Ok(())
}

struct NativeRelease {
    tool: String,
    scope_key: String,
    managed: String,
}

fn active_binding_rows(tx: &rusqlite::Transaction<'_>) -> Result<Vec<(String, String, String, String)>, String> {
    let mut statement = tx.prepare("SELECT tool,scope_key,profile_id,managed FROM applied_bindings WHERE scope_key='global' OR scope_key LIKE 'project:%'")
        .map_err(|error| error.to_string())?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?)))
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())
}

fn delete_local(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    entity_key: &str,
    expected_digest: &str,
) -> Result<(), String> {
    let (kind, id) = entity_key.split_once(':').ok_or("同步实体标识无效")?;
    let (releases, retired_env_secrets) = db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let current = super::collect_snapshot_on(&tx, store, registry)?
            .snapshot
            .entities
            .into_iter()
            .find(|entity| entity.key() == entity_key);
        if current.as_ref().map(PortableEntity::digest).transpose()?.unwrap_or_default() != expected_digest {
            return Err("本机资料已变化，请重新同步后处理冲突".into());
        }
        let mut releases = Vec::new();
        let mut retired_env_secrets = Vec::new();
        match kind {
            "preferences" => {
                tx.execute("DELETE FROM app_settings WHERE key='preferences'", []).map_err(|error| error.to_string())?;
            }
            "profile" => {
                for (tool, scope_key, profile_id, managed) in active_binding_rows(&tx)? {
                    if profile_id == id {
                        releases.push(NativeRelease { tool, scope_key, managed });
                    }
                }
                tx.execute("DELETE FROM applied_bindings WHERE profile_id=?1", [id]).map_err(|error| error.to_string())?;
                tx.execute("DELETE FROM native_profiles WHERE id=?1", [id]).map_err(|error| error.to_string())?;
            }
            "common" => {
                tx.execute("DELETE FROM common_configs WHERE tool=?1", [id]).map_err(|error| error.to_string())?;
                crate::native::profile::invalidate_common_bindings(&tx, id)?;
            }
            "project" => {
                tx.execute("UPDATE library_items SET project_id=NULL WHERE project_id=?1", [id]).map_err(|error| error.to_string())?;
                tx.execute("DELETE FROM project_tool_models WHERE project_id=?1", [id]).map_err(|error| error.to_string())?;
                tx.execute("DELETE FROM projects WHERE id=?1", [id]).map_err(|error| error.to_string())?;
            }
            "account" => {
                tx.execute("DELETE FROM auth_accounts WHERE id=?1", [id]).map_err(|error| error.to_string())?;
            }
            "binding" => {
                let mut matched = None;
                for (tool, scope_key, _, managed) in active_binding_rows(&tx)? {
                    if super::binding_id(&tool, &scope_key) == id {
                        matched = Some(NativeRelease { tool, scope_key, managed });
                        break;
                    }
                }
                if let Some(release) = matched {
                    tx.execute(
                        "DELETE FROM applied_bindings WHERE tool=?1 AND (scope_key=?2 OR scope_key=?3)",
                        params![release.tool, release.scope_key, format!("context:default:{}", release.scope_key)],
                    ).map_err(|error| error.to_string())?;
                    releases.push(release);
                }
            }
            "library" => {
                tx.execute("DELETE FROM library_items WHERE id=?1", [id]).map_err(|error| error.to_string())?;
            }
            "mcp" => {
                super::resources::require_released(&tx, "mcp", id)?;
                tx.execute("DELETE FROM mcp_definitions WHERE id=?1", [id]).map_err(|error| error.to_string())?;
            }
            "skill" => {
                super::resources::require_released(&tx, "skill", id)?;
                tx.execute("DELETE FROM skill_packages WHERE id=?1", [id]).map_err(|error| error.to_string())?;
            }
            "deployment" => {
                if let Some(PortableEntity { payload: PortablePayload::Deployment(value), .. }) = current {
                    super::resources::queue(&tx, &value, true)?;
                }
            }
            "acp_preset" => {
                tx.execute("DELETE FROM acp_launch_presets WHERE id=?1", [id])
                    .map_err(|error| error.to_string())?;
            }
            "env_group" => {
                retired_env_secrets.extend(crate::env_vars::delete_on(&tx, id)?);
            }
            _ => return Err("未知同步资料类型".into()),
        }
        tx.commit().map_err(|error| error.to_string())?;
        Ok((releases, retired_env_secrets))
    })?;
    for secret_ref in retired_env_secrets {
        let _ = store.delete(&secret_ref);
    }
    for release in releases {
        // The row is already gone. A failed CLI update has to be retried on its own,
        // including when WebDAV is not configured and the entity digest will not change.
        let _ = super::note_failed_release(
            db,
            registry,
            entity_key,
            &release.tool,
            &release.scope_key,
            &release.managed,
        );
    }
    if let Some((home, _)) = super::restore_roots(db) {
        super::resources::apply_pending(db, store, registry, &home)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_remote(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    dav: &Dav,
    key: &[u8; 32],
    space_id: &str,
    entity_key: &str,
    head: &Version,
    expected_digest: &str,
) -> Result<(), String> {
    apply_entity(
        db,
        store,
        registry,
        entity_key,
        read_version(dav, key, space_id, entity_key, head)?,
        expected_digest,
        false,
    )
}

#[allow(clippy::too_many_arguments)]
fn apply_entity(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    entity_key: &str,
    entity: Option<PortableEntity>,
    expected_digest: &str,
    defer_native: bool,
) -> Result<(), String> {
    if !webdav_key(entity_key) || entity.as_ref().is_some_and(|item| !webdav_entity(item))
        || local_only_keys(db, &BTreeSet::new())?.contains(entity_key) {
        return Err("项目与项目级配置仅保留在本机，不参与 WebDAV 同步".into());
    }
    match entity {
        Some(entity) => {
            let mut draft = preview_import(
                db,
                store,
                registry,
                PortableSnapshot {
                    schema_version: super::SNAPSHOT_VERSION,
                    entities: vec![entity],
                },
            )?;
            if draft
                .baseline
                .get(entity_key)
                .and_then(|digest| digest.as_deref())
                .unwrap_or("")
                != expected_digest
            {
                return Err("本机资料已变化，请重新同步后处理冲突".into());
            }
            if defer_native {
                if let Some((local_key, _)) = draft.name_baseline.get(entity_key) {
                    if draft.items.iter().any(|item| item.key == entity_key && item.status == "conflict") {
                        return Err(format!("{}{local_key}", super::resource_names::CONFLICT));
                    }
                }
            } else if let Some(recorded) = read_conflicts(db)?.into_iter().find(|item| item.key == entity_key) {
                if let Some(key) = recorded.local_key {
                    draft.name_baseline.insert(entity_key.into(), (key, recorded.local_digest));
                } else {
                    draft.name_baseline.remove(entity_key);
                }
            }
            super::apply_import_selecting(
                db,
                store,
                registry,
                &draft,
                &BTreeSet::from([entity_key.to_owned()]),
                &BTreeSet::new(),
                false,
                !defer_native,
            )?;
        }
        None => delete_local(db, store, registry, entity_key, expected_digest)?,
    }
    Ok(())
}

fn record_local_race(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    status: &mut SyncStatus,
    entity_key: &str,
    head: &Version,
) -> Result<(), String> {
    let current = collect_snapshot(db, store, registry)?
        .entities
        .into_iter()
        .find(|entity| entity.key() == entity_key);
    status.conflicts.push(SyncConflict {
        key: entity_key.into(),
        local_key: None,
        label: current
            .as_ref()
            .map(PortableEntity::label)
            .unwrap_or_else(|| "本机资料".into()),
        local_present: current.is_some(),
        local_digest: current
            .as_ref()
            .map(PortableEntity::digest)
            .transpose()?
            .unwrap_or_default(),
        remote_versions: 1,
        remote_deleted: head.deleted,
        versions: vec![SyncConflictVersion {
            id: head.id.clone(),
            digest: head.digest.clone(),
            deleted: head.deleted,
            at: head.at,
            entity: None,
        }],
    });
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn record_name_conflict(db: &Database, store: &dyn CredentialStore, registry: &Registry, status: &mut SyncStatus, entity_key: &str, local_key: &str, head: &Version) -> Result<(), String> {
    let local = collect_snapshot(db, store, registry)?.entities.into_iter().find(|item| item.key() == local_key);
    status.conflicts.push(SyncConflict {
        key: entity_key.into(), local_key: local.as_ref().filter(|item| item.key() != entity_key).map(PortableEntity::key),
        label: local.as_ref().map(PortableEntity::label).unwrap_or_else(|| "同名资源".into()),
        local_present: local.is_some(), local_digest: local.as_ref().map(PortableEntity::digest).transpose()?.unwrap_or_default(),
        remote_versions: 1, remote_deleted: head.deleted,
        versions: vec![SyncConflictVersion { id: head.id.clone(), digest: head.digest.clone(), deleted: head.deleted, at: head.at, entity: None }],
    });
    Ok(())
}

fn seen_versions(db: &Database) -> Result<BTreeSet<String>, String> {
    db.with_connection(|conn| {
        let mut statement = conn
            .prepare("SELECT id FROM sync_seen")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<BTreeSet<_>, _>>()
            .map_err(|error| error.to_string())
    })
}

fn seen_id(entity_key: &str, version: &Version) -> String {
    // Old clients marked even skipped heads as seen, before checking project rules and preset paths.
    if entity_key.starts_with("library:") || entity_key.starts_with("acp_preset:") || entity_key.starts_with("env_group:") {
        format!("scoped:{}", version.id)
    } else {
        version.id.clone()
    }
}

fn mark_seen(db: &Database, ids: &[String]) -> Result<(), String> {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        for id in ids {
            tx.execute("INSERT OR IGNORE INTO sync_seen (id) VALUES (?1)", [id])
                .map_err(|error| error.to_string())?;
        }
        tx.commit().map_err(|error| error.to_string())
    })
}

fn outbox_tokens(db: &Database) -> Result<BTreeMap<String, String>, String> {
    db.with_connection(|conn| {
        let mut statement = conn
            .prepare("SELECT id,object_json FROM sync_outbox")
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<BTreeMap<_, _>, _>>()
            .map_err(|error| error.to_string())
    })
}

fn clear_outbox(
    db: &Database,
    keys: &BTreeSet<String>,
    tokens: &BTreeMap<String, String>,
) -> Result<(), String> {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        for key in keys {
            if let Some(token) = tokens.get(key) {
                tx.execute(
                    "DELETE FROM sync_outbox WHERE id=?1 AND object_json=?2",
                    params![key, token],
                )
                .map_err(|error| error.to_string())?;
            }
        }
        tx.commit().map_err(|error| error.to_string())
    })
}

fn acknowledge_received_writes(db: &Database, store: &dyn CredentialStore, registry: &Registry, keys: &BTreeSet<String>) -> Result<(), String> {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let pending = super::read_rows(&tx, "SELECT id FROM sync_outbox", |row| row.get::<_, String>(0))?;
        if pending.is_empty() { return Ok(()) }
        let collected = super::collect_snapshot_on(&tx, store, registry)?;
        let blocked: BTreeSet<_> = collected.blocked_entities.iter().map(|item| item.key.as_str()).collect();
        let current: BTreeMap<_, _> = collected.snapshot.entities.into_iter().map(|item| (item.key(), item)).collect();
        for key in pending {
            if !keys.contains(&key) || blocked.contains(key.as_str()) { continue; }
            let known: Option<(String, bool)> = tx.query_row("SELECT local_digest,deleted FROM sync_entity_state WHERE entity_key=?1", [&key], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional().map_err(|error| error.to_string())?;
            let Some((digest, deleted)) = known else { continue };
            let entity = current.get(&key);
            if deleted == entity.is_none() && entity.map(PortableEntity::digest).transpose()?.unwrap_or_default() == digest {
                // Receive/native-apply writes produce their own outbox tokens.
                // A matching digest is already synchronized. Recheck and clear
                // under one transaction so a concurrent user edit survives.
                tx.execute("DELETE FROM sync_outbox WHERE id=?1", [&key]).map_err(|error| error.to_string())?;
            }
        }
        tx.commit().map_err(|error| error.to_string())
    })
}

fn merge_head(heads: &mut Vec<Version>, version: Version) -> Result<(), String> {
    let parents: BTreeSet<_> = version.parents.iter().collect();
    heads.retain(|head| !parents.contains(&head.id));
    heads.push(version);
    if heads.len() > MAX_HEADS {
        return Err("远端同项版本过多，请先处理同步冲突".into());
    }
    Ok(())
}

fn run_once(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    config: &SyncConfig,
    progress: &dyn Fn(&SyncProgress),
) -> Result<SyncStatus, String> {
    forget_device_bound(db)?;
    report_progress(progress, "connect", "", 0, 0);
    let dav = Dav::new(
        endpoint(&config.endpoint)?,
        &config.username,
        &store.get(&config.auth_secret_id)?,
    )?;
    let password = store.get(&config.space_secret_id)?;
    let (space_id, key) =
        read_space(&dav, &password)?.ok_or("远端同步空间缺失，请检查地址；本机资料未改动")?;
    if space_id != config.space_id {
        return Err("远端同步空间已更换，请在「修改连接」中验证并确认新空间".into());
    }
    report_progress(progress, "read", "", 0, 0);
    let (mut manifest, etag) = read_manifest(&dav, &space_id, &key)?
        .ok_or("远端同步清单缺失，请检查地址；本机资料未改动")?;
    // Recover interrupted resource writes only after verifying the configured space and manifest.
    if let Some((home, _)) = super::restore_roots(db) {
        super::resources::apply_pending(db, store, registry, &home)?;
    }
    let pending_tokens = outbox_tokens(db)?;
    let (snapshot, blocked_entities) = super::collect_reported(db, store, registry)?;
    let skipped_accounts: BTreeSet<String> = blocked_entities.into_iter().map(|item| item.key).collect();
    let seen = seen_versions(db)?;
    let mut excluded = local_only_keys(db, &BTreeSet::new())?;
    let mut verified = BTreeMap::new();
    let mut remote_unsupported=BTreeSet::new();
    for (entity_key, heads) in &manifest.heads {
        if !webdav_key(entity_key) || excluded.contains(entity_key) {
            if entity_key.starts_with("workspace:")||entity_key.starts_with("repository:"){remote_unsupported.insert(entity_key.clone());}
            continue;
        }
        for head in heads {
            // Legacy deployment heads need their scope inspected even when seen.
            if !seen.contains(&seen_id(entity_key, head)) || entity_key.starts_with("deployment:") {
                let entity = read_version(&dav, &key, &manifest.space_id, entity_key, head)?;
                if entity.as_ref().is_some_and(|item| !webdav_entity(item)) {
                    excluded.insert(entity_key.clone());
                    remote_unsupported.insert(entity_key.clone());
                }
                verified.insert((entity_key.clone(), head.id.clone()), entity);
            }
        }
    }
    remember_remote_unsupported(db,&remote_unsupported)?;
    let mut excluded = local_only_keys(db, &BTreeSet::new())?;
    let local: BTreeMap<String, PortableEntity> = snapshot
        .entities
        .into_iter()
        .filter(|item| {
            if !webdav_entity(item) { excluded.insert(item.key()); }
            !excluded.contains(&item.key())
        })
        .map(|item| (item.key(), item))
        .collect();
    let states = local_states(db)?;
    let mut all_keys: BTreeSet<String> = local.keys().cloned().collect();
    all_keys.extend(states.keys().cloned());
    all_keys.extend(manifest.heads.keys().cloned());
    all_keys.retain(|key| webdav_key(key) && !excluded.contains(key));
    let mut status = status(db)?;
    status.conflicts.clear();
    let mut pending_states = Vec::new();
    let mut changed_manifest = false;
    let mut processed_keys = BTreeSet::new();
    let mut transfers = Vec::new();
    let compared = all_keys.len().saturating_sub(skipped_accounts.len());
    let mut seen_count = 0usize;
    report_progress(progress, "compare", "", 0, compared);
    let mut all_keys: Vec<_> = all_keys.into_iter().collect();
    // A binding must never be applied ahead of its profile/account/project;
    // lexical order used to download "binding:" before "profile:".
    all_keys.sort_by_key(|key| {
        let deleted = manifest.heads.get(key).is_some_and(|heads| heads.len() == 1 && heads[0].deleted);
        let rank = super::dependency_order(key);
        (if deleted { 0 } else { 1 }, if deleted { u8::MAX - rank } else { rank }, key.clone())
    });
    for entity_key in all_keys {
        if skipped_accounts.contains(&entity_key) {
            continue;
        }
        seen_count += 1;
        processed_keys.insert(entity_key.clone());
        // A prior receive may have coalesced an ID from this initial snapshot.
        // Do not upload that obsolete copy again later in the same run.
        let obsolete = local.get(&entity_key).map(|item| db.with_connection(|conn| super::resource_names::obsolete(conn, item))).transpose()?.unwrap_or(false);
        let current = local.get(&entity_key).filter(|_| !obsolete);
        report_progress(
            progress,
            "compare",
            current.map(PortableEntity::label).unwrap_or_default().as_str(),
            seen_count,
            compared,
        );
        let current_digest = current
            .map(PortableEntity::digest)
            .transpose()?
            .unwrap_or_default();
        let known = states.get(&entity_key);
        let remote = manifest.heads.get(&entity_key).cloned().unwrap_or_default();
        if known.is_some_and(|state| !state.heads.is_empty()) && remote.is_empty() {
            return Err("远端同步清单缺少已知版本，可能被截断；本机资料未覆盖".into());
        }
        if current.is_none() && !remote.is_empty() && remote.iter().all(|head| head.deleted) {
            save_state(db, &entity_key, "", &remote.iter().map(|head| head.id.clone()).collect::<Vec<_>>(), true)?;
            continue;
        }
        if remote.len() == 1 && !remote[0].deleted && remote[0].digest == current_digest {
            save_state(
                db,
                &entity_key,
                &current_digest,
                &[remote[0].id.clone()],
                false,
            )?;
            continue;
        }
        let local_changed = known.map_or(current.is_some(), |state| {
            state.digest != current_digest || state.deleted != current.is_none()
        });
        let remote_changed = known.map_or(!remote.is_empty(), |state| {
            remote.len() != state.heads.len()
                || remote.iter().any(|head| !state.heads.contains(&head.id))
        });
        let safe_remote_lineage = known.is_none_or(|state| {
            state.heads.iter().all(|id| {
                remote
                    .first()
                    .is_some_and(|head| descends_from(&manifest, &entity_key, head, id))
            })
        });
        if !local_changed && remote.len() == 1 && remote_changed && safe_remote_lineage {
            let outcome = take_remote(
                db,
                store,
                registry,
                &dav,
                &key,
                &manifest.space_id,
                &entity_key,
                &remote[0],
                &current_digest,
                &verified,
            );
            match outcome {
                Ok(described) => {
                    save_state(
                        db,
                        &entity_key,
                        &remote[0].digest,
                        &[remote[0].id.clone()],
                        remote[0].deleted,
                    )?;
                    record_transfer(
                        &mut transfers,
                        progress,
                        "download",
                        &entity_key,
                        described,
                        seen_count,
                        compared,
                    );
                    status.downloaded += 1;
                    continue;
                }
                Err(error) if error.starts_with("本机资料已变化") => {
                    record_local_race(db, store, registry, &mut status, &entity_key, &remote[0])?;
                    continue;
                }
                Err(error) if error.starts_with(super::resource_names::CONFLICT) => {
                    record_name_conflict(db, store, registry, &mut status, &entity_key, &error[super::resource_names::CONFLICT.len()..], &remote[0])?;
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        if known.is_none() && current.is_none() && remote.len() == 1 {
            let incoming = take_remote(
                db,
                store,
                registry,
                &dav,
                &key,
                &manifest.space_id,
                &entity_key,
                &remote[0],
                &current_digest,
                &verified,
            );
            let described = match incoming {
                Ok(described) => described,
                Err(error) if error.starts_with("本机资料已变化") => {
                    record_local_race(db, store, registry, &mut status, &entity_key, &remote[0])?;
                    continue;
                }
                Err(error) if error.starts_with(super::resource_names::CONFLICT) => {
                    record_name_conflict(db, store, registry, &mut status, &entity_key, &error[super::resource_names::CONFLICT.len()..], &remote[0])?;
                    continue;
                }
                Err(error) => return Err(error),
            };
            save_state(
                db,
                &entity_key,
                &remote[0].digest,
                &[remote[0].id.clone()],
                remote[0].deleted,
            )?;
            record_transfer(
                &mut transfers,
                progress,
                "download",
                &entity_key,
                described,
                seen_count,
                compared,
            );
            status.downloaded += 1;
            continue;
        }
        if local_changed {
            let parents = known.map(|state| state.heads.clone()).unwrap_or_default();
            let version = Version {
                id: Uuid::new_v4().to_string(),
                parents,
                digest: if current.is_none() {
                    "0".repeat(64)
                } else {
                    current_digest.clone()
                },
                deleted: current.is_none(),
                at: now(),
            };
            dav.mkdir_versions()?;
            write_version(
                &dav,
                &key,
                &manifest.space_id,
                &entity_key,
                &version,
                current.cloned(),
            )?;
            let heads = manifest.heads.entry(entity_key.clone()).or_default();
            let previous = heads.clone();
            merge_head(heads, version.clone())?;
            let removed: Vec<_> = previous
                .into_iter()
                .filter(|old| !heads.iter().any(|head| head.id == old.id))
                .collect();
            manifest
                .history
                .entry(entity_key.clone())
                .or_default()
                .extend(removed);
            pending_states.push((
                entity_key.clone(),
                current_digest.clone(),
                vec![version.id],
                current.is_none(),
            ));
            changed_manifest = true;
            record_transfer(
                &mut transfers,
                progress,
                "upload",
                &entity_key,
                describe_transfer(current, &entity_key),
                seen_count,
                compared,
            );
            status.uploaded += 1;
        }
        let heads = manifest.heads.get(&entity_key).cloned().unwrap_or_default();
        if heads.len() > 1
            || !safe_remote_lineage
            || (heads.len() == 1 && heads[0].deleted && current.is_some())
        {
            status.conflicts.push(SyncConflict {
                key: entity_key,
                local_key: None,
                label: current
                    .map(PortableEntity::label)
                    .unwrap_or_else(|| "远端资料".into()),
                local_present: current.is_some(),
                local_digest: current_digest,
                remote_versions: heads.len(),
                remote_deleted: heads.iter().any(|head| head.deleted),
                versions: heads
                    .iter()
                    .map(|head| SyncConflictVersion {
                        id: head.id.clone(),
                        digest: head.digest.clone(),
                        deleted: head.deleted,
                        at: head.at,
                        entity: None,
                    })
                    .collect(),
            });
        }
    }
    report_progress(progress, "save", "", compared, compared);
    if changed_manifest && !save_manifest(&dav, &manifest, &key, Some(&etag))? {
        return Err("远端在同步期间被其他设备更新，请稍后重试；本机资料未覆盖".into());
    }
    for (entity_key, digest, heads, deleted) in pending_states {
        save_state(db, &entity_key, &digest, &heads, deleted)?;
    }
    let all_head_ids: Vec<String> = manifest
        .heads
        .iter()
        .filter(|(key, _)| processed_keys.contains(*key))
        .flat_map(|(key, heads)| heads.iter().map(move |head| seen_id(key, head)))
        .collect();
    mark_seen(db, &all_head_ids)?;
    for conflict in &status.conflicts {
        processed_keys.remove(&conflict.key);
    }
    clear_outbox(db, &processed_keys, &pending_tokens)?;
    // Matching digests skip the entity body. They must not skip a CLI write or release
    // that failed after the saved entity was already current.
    report_progress(progress, "apply", "", compared, compared);
    super::apply_synced_bindings(db, store, registry)?;
    super::finish_pending_native(db, store, registry)?;
    acknowledge_received_writes(db, store, registry, &processed_keys)?;
    let final_status=self::status(db)?;
    status.pending_changes = final_status.pending_changes;
    status.local_only = final_status.local_only;
    status.blockers = super::load_blockers(db)?;
    status.transfers = transfers;
    status.compared = compared;
    report_progress(progress, "done", "", compared, compared);
    Ok(status)
}

pub fn run(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    background: bool,
) -> Result<SyncStatus, String> {
    run_with_progress(db, store, registry, background, &|_| {})
}

pub fn run_with_progress(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    background: bool,
    progress: &dyn Fn(&SyncProgress),
) -> Result<SyncStatus, String> {
    #[cfg(test)]
    let fixture_lock = fixture_sync_lock(db)?;
    #[cfg(test)]
    let _guard = fixture_lock.try_lock().map_err(|_| "同步正在进行，请稍后查看".to_string())?;
    #[cfg(not(test))]
    let _guard = SYNC_LOCK
        .try_lock()
        .map_err(|_| "同步正在进行，请稍后查看".to_string())?;
    let config = read_config(db)?.ok_or("请先配置 WebDAV".to_string())?;
    if background && (!config.enabled || config.retry_after > now()) {
        return status(db);
    }
    match run_once(db, store, registry, &config, progress) {
        Ok(mut result) => {
            let finished_at = now();
            let receipt = SyncReceipt {
                at: finished_at,
                compared: result.compared,
                uploaded: result.uploaded,
                downloaded: result.downloaded,
                transfers: result.transfers.clone(),
            };
            let receipt_json = serde_json::to_string(&receipt).map_err(|error| error.to_string())?;
            let complete = result.conflicts.is_empty() && result.blockers.is_empty() && result.pending_changes == 0;
            let previous_success = config.last_success;
            db.with_connection(|conn| {
                let tx = conn.transaction().map_err(|error| error.to_string())?;
                tx.execute("UPDATE sync_config SET last_success=CASE WHEN ?1 THEN ?2 ELSE last_success END,last_error=NULL,retry_after=0,failure_count=0 WHERE id=1",
                    params![complete, finished_at])
                    .map_err(|error| error.to_string())?;
                tx.execute("INSERT INTO app_settings (key,value) VALUES ('sync_conflicts',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [serde_json::to_string(&result.conflicts).map_err(|error| error.to_string())?])
                    .map_err(|error| error.to_string())?;
                tx.execute("INSERT INTO app_settings (key,value) VALUES ('sync_last_receipt',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [receipt_json])
                    .map_err(|error| error.to_string())?;
                tx.commit().map_err(|error| error.to_string())
            })?;
            result.last_success = if complete {
                Some(finished_at)
            } else {
                previous_success
            };
            let refreshed = status(db)?;
            result.conflicts = refreshed.conflicts;
            result.blockers = refreshed.blockers;
            result.local_only = refreshed.local_only;
            result.last_error = refreshed.last_error;
            result.retry_after = Some(0);
            result.receipt = refreshed.receipt;
            Ok(result)
        }
        Err(error) => {
            let failures = config.failure_count.saturating_add(1);
            let delay = (30_i64.saturating_mul(1_i64 << failures.min(7))).min(3600);
            let retry_after = now() + delay;
            let _ = db.with_connection(|conn| {
                conn.execute("UPDATE sync_config SET last_error=?1,retry_after=?2,failure_count=?3 WHERE id=1",
                    params![error,retry_after,failures as i64]).map_err(|failure| failure.to_string())?; Ok(())
            });
            Err(error)
        }
    }
}

pub fn resolve(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    entity_key: &str,
    chosen_version_id: Option<&str>,
) -> Result<SyncStatus, String> {
    #[cfg(test)]
    let fixture_lock = fixture_sync_lock(db)?;
    #[cfg(test)]
    let _guard = fixture_lock.try_lock().map_err(|_| "同步正在进行，请稍后处理冲突".to_string())?;
    #[cfg(not(test))]
    let _guard = SYNC_LOCK
        .try_lock()
        .map_err(|_| "同步正在进行，请稍后处理冲突".to_string())?;
    let holds: Vec<BundleHold> = read_bundle_holds(db)?
        .into_iter()
        .filter(|item| item.key == entity_key)
        .collect();
    let chosen_bundle = chosen_version_id.is_some_and(|id| id.starts_with("bundle:"));
    // None keeps the local row. It is not a WebDAV version id, and bundle holds are not in sync_conflicts.
    let keep_held_local = chosen_version_id.is_none() && !holds.is_empty();
    if chosen_bundle || keep_held_local || (read_config(db)?.is_none() && !holds.is_empty()) {
        return resolve_held_bundle(db, store, registry, entity_key, chosen_version_id, &holds);
    }
    if !webdav_key(entity_key) || local_only_keys(db, &BTreeSet::new())?.contains(entity_key) {
        return Err("项目与项目级配置仅保留在本机，不参与 WebDAV 同步".into());
    }
    let config = read_config(db)?.ok_or("请先配置 WebDAV".to_string())?;
    let dav = Dav::new(
        endpoint(&config.endpoint)?,
        &config.username,
        &store.get(&config.auth_secret_id)?,
    )?;
    let password = store.get(&config.space_secret_id)?;
    let (space_id, key) = read_space(&dav, &password)?.ok_or("远端同步空间缺失")?;
    if space_id != config.space_id {
        return Err("远端同步空间已更换".into());
    }
    let (mut manifest, etag) = read_manifest(&dav, &space_id, &key)?.ok_or("远端同步清单缺失")?;
    if manifest.space_id != config.space_id {
        return Err("远端同步空间已更换".into());
    }
    let heads = manifest
        .heads
        .get(entity_key)
        .cloned()
        .ok_or("远端冲突已变化，请重新同步")?;
    let previewed = read_conflicts(db)?
        .into_iter()
        .find(|item| item.key == entity_key)
        .ok_or("冲突预览已失效，请重新同步")?;
    let previewed_ids: BTreeSet<_> = previewed.versions.iter().map(|item| &item.id).collect();
    let current_ids: BTreeSet<_> = heads.iter().map(|item| &item.id).collect();
    if previewed_ids != current_ids {
        return Err("远端冲突版本已变化，请重新同步".into());
    }
    let pending_tokens = outbox_tokens(db)?;
    let snapshot = collect_snapshot(db, store, registry)?;
    let direct_digest = snapshot.entities.iter().find(|item| item.key() == entity_key)
        .map(PortableEntity::digest).transpose()?.unwrap_or_default();
    let local_key = previewed.local_key.as_deref().unwrap_or(entity_key);
    let local = snapshot.entities.into_iter().find(|item| item.key() == local_key);
    let digest = local
        .as_ref()
        .map(PortableEntity::digest)
        .transpose()?
        .unwrap_or_default();
    if previewed.local_digest != digest {
        return Err("本机资料已变化，请重新同步后处理冲突".into());
    }
    let mut chosen = if let Some(id) = chosen_version_id {
        let head = heads
            .iter()
            .find(|item| item.id == id)
            .ok_or("远端版本已变化，请重新同步")?;
        read_version(&dav, &key, &config.space_id, entity_key, head)?
    } else {
        local.clone()
    };
    if chosen_version_id.is_none() && previewed.local_key.is_some() {
        let template = read_version(&dav, &key, &config.space_id, entity_key, heads.first().ok_or("冲突版本缺失")?)?
            .ok_or("同名资源版本已删除，请重新同步")?;
        chosen = chosen.map(|value| super::resource_names::with_identity(value, &template));
    }
    if chosen.as_ref().is_some_and(|entity| !webdav_entity(entity)) {
        local_only_keys(db, &BTreeSet::from([entity_key.to_owned()]))?;
        return Err("项目与项目级配置仅保留在本机，不参与 WebDAV 同步".into());
    }
    let resolved_digest = chosen
        .as_ref()
        .map(PortableEntity::digest)
        .transpose()?
        .unwrap_or_else(|| "0".repeat(64));
    let version = Version {
        id: Uuid::new_v4().to_string(),
        parents: heads.iter().map(|head| head.id.clone()).collect(),
        digest: resolved_digest.clone(),
        deleted: chosen.is_none(),
        at: now(),
    };
    dav.mkdir_versions()?;
    write_version(
        &dav,
        &key,
        &config.space_id,
        entity_key,
        &version,
        chosen.clone(),
    )?;
    manifest
        .history
        .entry(entity_key.into())
        .or_default()
        .extend(heads);
    manifest
        .heads
        .insert(entity_key.into(), vec![version.clone()]);
    if !save_manifest(&dav, &manifest, &key, Some(&etag))? {
        return Err("远端在处理冲突时变化，请重新同步；本机资料未覆盖".into());
    }
    if chosen_version_id.is_some() || previewed.local_key.is_some() {
        apply_remote(
            db,
            store,
            registry,
            &dav,
            &key,
            &config.space_id,
            entity_key,
            &version,
            &direct_digest,
        )?;
    }
    save_state(
        db,
        entity_key,
        &resolved_digest,
        &[version.id],
        chosen.is_none(),
    )?;
    clear_outbox(
        db,
        &BTreeSet::from([entity_key.to_owned()]),
        &pending_tokens,
    )?;
    db.with_connection(|conn| {
        let text: Option<String> = conn.query_row("SELECT value FROM app_settings WHERE key='sync_conflicts'",[],|row| row.get(0))
            .optional().map_err(|error| error.to_string())?;
        let mut conflicts: Vec<SyncConflict> = text.map(|text| serde_json::from_str(&text)
            .map_err(|_| "同步冲突记录损坏".to_string())).transpose()?.unwrap_or_default();
        conflicts.retain(|item| item.key != entity_key);
        conn.execute("INSERT INTO app_settings (key,value) VALUES ('sync_conflicts',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(&conflicts).map_err(|error| error.to_string())?]).map_err(|error| error.to_string())?;
        Ok(())
    })?;
    discard_bundle_holds(db, store, entity_key)?;
    status(db)
}

fn resolve_held_bundle(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    entity_key: &str,
    chosen_version_id: Option<&str>,
    holds: &[BundleHold],
) -> Result<SyncStatus, String> {
    if holds.is_empty() {
        return Err("冲突预览已失效，请重新同步".into());
    }
    let local = collect_snapshot(db, store, registry)?
        .entities
        .into_iter()
        .find(|item| item.key() == holds[0].local_key.as_deref().unwrap_or(entity_key));
    let digest = local
        .as_ref()
        .map(PortableEntity::digest)
        .transpose()?
        .unwrap_or_default();
    if holds.iter().any(|hold| hold.local_digest != digest) {
        return Err("本机资料已变化，请重新同步后处理冲突".into());
    }
    if let Some(id) = chosen_version_id {
        let hold = holds
            .iter()
            .find(|hold| hold.version_id == id)
            .ok_or("远端版本已变化，请重新同步")?;
        let entity = super::rehydrate_conflict_entity(store, &hold.entity)?;
        if entity.key() != entity_key || entity.digest()? != hold.digest {
            return Err("冲突版本已损坏".into());
        }
        let snapshot = PortableSnapshot {
            schema_version: super::SNAPSHOT_VERSION,
            entities: vec![entity],
        };
        super::validate_snapshot(&snapshot)?;
        let mut draft = preview_import(db, store, registry, snapshot)?;
        if let Some(key) = &hold.local_key {
            draft.name_baseline.insert(entity_key.into(), (key.clone(), hold.local_digest.clone()));
        }
        apply_import(db, store, registry, &draft, &BTreeSet::from([entity_key.to_owned()]))?;
    } else if let (Some(current), Some(hold)) = (local, holds.first().filter(|hold| hold.local_key.is_some())) {
        // Keep the local content, but join the identities so accepted deployment
        // references from the same bundle can resolve without recreating it.
        let entity = super::resource_names::with_identity(current, &hold.entity);
        let snapshot = PortableSnapshot { schema_version: super::SNAPSHOT_VERSION, entities: vec![entity] };
        let mut draft = preview_import(db, store, registry, snapshot)?;
        draft.name_baseline.insert(entity_key.into(), (hold.local_key.clone().unwrap(), hold.local_digest.clone()));
        apply_import(db, store, registry, &draft, &BTreeSet::from([entity_key.to_owned()]))?;
    }
    discard_bundle_holds(db, store, entity_key)?;
    status(db)
}

fn summary(entity: Option<&PortableEntity>) -> String {
    let Some(entity) = entity else {
        return "此版本已删除".into();
    };
    match &entity.payload {
        PortablePayload::Preferences(value) => format!(
            "主题：{}；管理 {} 个 CLI",
            value.theme,
            value.managed_tools.len()
        ),
        PortablePayload::Profile(value) => format!(
            "{} · {} · {} · {}",
            value.profile.name,
            value.profile.tool,
            value
                .profile
                .connection
                .as_ref()
                .map(|item| item.interface_format.as_str())
                .unwrap_or("原生配置"),
            value
                .profile
                .connection
                .as_ref()
                .map(|item| item.model.as_str())
                .unwrap_or("默认模型")
        ),
        PortablePayload::Common(value) => {
            format!("{} · {} 个原生文件", value.tool, value.files.len())
        }
        PortablePayload::Project(value) => format!(
            "{} · {} 个模型偏好",
            value.name,
            value.model_overrides.len()
        ),
        PortablePayload::Library(value) => format!("{} · {}",value.title,value.body.chars().take(180).collect::<String>()),
        PortablePayload::Prompt(value) => format!("{} · {:?} · {}",value.item.title,value.metadata.scope,value.item.body.chars().take(180).collect::<String>()),
        PortablePayload::Workspace(value) => format!("{} · {} 个仓库",value.name,value.members.len()),
        PortablePayload::Repository(value) => format!("{} · 仓库身份",value.name),
        PortablePayload::Mcp(value) => {
            let location = match value.definition.transport {
                crate::resources::mcp::McpTransport::Stdio => value.definition.command.split_whitespace().next().unwrap_or("").chars().take(120).collect::<String>(),
                crate::resources::mcp::McpTransport::Http | crate::resources::mcp::McpTransport::Sse => Url::parse(&value.definition.url).ok().and_then(|url| url.host_str().map(str::to_owned)).unwrap_or_default(),
            };
            format!("{} · {} · {} · {} 个参数，{} 个环境变量，{} 个请求头", value.definition.name, transport_label(value.definition.transport), location,
                value.definition.args.len(), value.definition.env.len(), value.definition.headers.len())
        }
        PortablePayload::Skill(value) => format!(
            "{} · {} · {} 个文件",
            value.name,
            value.description,
            value.files.len()
        ),
        PortablePayload::Account(value) => format!("{} · {}", value.account.label, value.account.tool_id),
        PortablePayload::Binding(value) => format!("{} · {}", value.tool, value.scope_key),
        PortablePayload::Deployment(value) => format!("{} · {} · {}", value.tool, value.resource_kind, if value.enabled { "启用" } else { "停用" }),
        PortablePayload::AcpPreset(value) => {
            let protocol = match value.protocol {
                crate::acp::ProtocolPreference::V1Only => "v1",
                crate::acp::ProtocolPreference::Auto => "auto",
            };
            format!(
                "{} · {} · {} 个目录 · {} 个 MCP",
                value.name,
                protocol,
                value.additional_directories.len(),
                value.mcp_servers.len()
            )
        }
        PortablePayload::EnvGroup(value) => {
            let secret_count = value.entries.iter().filter(|entry| entry.secret).count();
            format!(
                "{} · {} 个变量（{} 个敏感）",
                value.name,
                value.entries.len(),
                secret_count
            )
        }
    }
}

/// Stable label for the remote type so a Streamable HTTP and a legacy SSE
/// definition never read the same in the conflict list.
fn transport_label(transport: crate::resources::mcp::McpTransport) -> &'static str {
    match transport {
        crate::resources::mcp::McpTransport::Stdio => "stdio",
        crate::resources::mcp::McpTransport::Http => "Streamable HTTP",
        crate::resources::mcp::McpTransport::Sse => "HTTP+SSE（旧版）",
    }
}

/// An environment reference such as `${TOKEN}` carries no secret and stays
/// readable; any literal value is hidden from public conflict details.
fn env_reference(value: &str) -> bool {
    let reference = value.strip_prefix("${").or_else(|| value.strip_prefix("{env:"));
    reference.is_some_and(|tail| tail.len() > 1 && tail.ends_with('}') && tail[..tail.len() - 1].bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'))
}

/// Mask a secret value for display: show only that it exists, never its content,
/// so the diff can reveal a credential changed without leaking the credential.
fn redact(present: bool) -> &'static str {
    if present { "（已设置，内容已隐藏）" } else { "（未设置）" }
}

/// Multi-line, human-readable content of a version for the conflict diff. Secrets
/// are redacted; the goal is to show which configuration fields differ, not to
/// reproduce credentials. An empty string means there is nothing to compare
/// (a deleted or missing version).
fn detail(entity: Option<&PortableEntity>) -> String {
    let Some(entity) = entity else { return String::new() };
    let mut lines: Vec<String> = Vec::new();
    match &entity.payload {
        PortablePayload::Preferences(value) => {
            lines.push(format!("主题: {}", value.theme));
            if let Some(language) = &value.language {
                lines.push(format!("语言: {language}"));
            }
            lines.push(format!("管理的 CLI ({}):", value.managed_tools.len()));
            for tool in &value.managed_tools {
                lines.push(format!("  - {tool}"));
            }
        }
        PortablePayload::Profile(value) => {
            lines.push(format!("名称: {}", value.profile.name));
            lines.push(format!("工具: {}", value.profile.tool));
            if let Some(connection) = value.profile.connection.as_ref() {
                lines.push(format!("接口格式: {}", connection.interface_format));
                lines.push(format!("模型: {}", connection.model));
                if !connection.base_url.is_empty() {
                    lines.push(format!("地址: {}", connection.base_url));
                }
                lines.push(format!("连接密钥: {}", redact(value.connection_secret.is_some() || connection.secret_ref.is_some())));
            } else {
                lines.push("配置方式: 原生配置".into());
            }
            if !value.native_secrets.is_empty() {
                lines.push(format!("原生密钥: {} 组{}", value.native_secrets.len(), redact(true)));
            }
        }
        PortablePayload::Common(value) => {
            lines.push(format!("工具: {}", value.tool));
            lines.push(format!("原生文件 ({}):", value.files.len()));
            for name in value.files.keys() {
                lines.push(format!("  - {name}"));
            }
        }
        PortablePayload::Project(value) => {
            lines.push(format!("名称: {}", value.name));
            if let Some(path) = &value.path {
                lines.push(format!("路径: {path}"));
            }
            lines.push(format!("模型偏好 ({}):", value.model_overrides.len()));
            for (tool, model) in &value.model_overrides {
                lines.push(format!("  {tool}: {model}"));
            }
        }
        PortablePayload::Prompt(value) => {
            lines.push(format!("标题: {}",value.item.title));
            lines.push(format!("范围: {}",serde_json::to_string(&value.metadata.scope).unwrap_or_default()));
            lines.push(format!("标签: {}",value.metadata.tags.join("、")));
            lines.push(format!("正文:\n{}",value.item.body));
        }
        PortablePayload::Workspace(value) => {
            lines.push(format!("业务项目: {} · {} 个仓库",value.name,value.members.len()));
            lines.push(serde_json::to_string_pretty(value).unwrap_or_default());
        }
        PortablePayload::Repository(value) => {lines.push(format!("仓库: {} · {}",value.name,value.id));}
        PortablePayload::Library(value) => {
            lines.push(format!("标题: {}", value.title));
            if !value.category.is_empty() {
                lines.push(format!("分类: {}", value.category));
            }
            lines.push("正文:".into());
            for line in value.body.lines() {
                lines.push(format!("  {line}"));
            }
        }
        PortablePayload::Mcp(value) => {
            lines.push(format!("名称: {}", value.definition.name));
            lines.push(format!("传输: {}", transport_label(value.definition.transport)));
            match value.definition.transport {
                crate::resources::mcp::McpTransport::Stdio => {
                    lines.push(format!("命令: {}", value.definition.command));
                    if !value.definition.cwd.is_empty() {
                        lines.push(format!("工作目录: {}", value.definition.cwd));
                    }
                    for arg in &value.definition.args {
                        lines.push(format!("  参数: {arg}"));
                    }
                }
                crate::resources::mcp::McpTransport::Http | crate::resources::mcp::McpTransport::Sse => {
                    lines.push(format!("地址: {}", value.definition.url));
                    for key in value.definition.headers.keys() {
                        lines.push(format!("  请求头: {key} = {}", redact(true)));
                    }
                }
            }
            for (key, val) in &value.definition.env {
                lines.push(format!("环境变量: {key} = {}", if env_reference(val) { val.as_str() } else { redact(!val.is_empty()) }));
            }
        }
        PortablePayload::Skill(value) => {
            lines.push(format!("名称: {}", value.name));
            lines.push(format!("描述: {}", value.description));
            lines.push(format!("文件 ({}):", value.files.len()));
            for name in value.files.keys() {
                lines.push(format!("  - {name}"));
            }
        }
        PortablePayload::Account(value) => {
            lines.push(format!("标签: {}", value.account.label));
            lines.push(format!("工具: {}", value.account.tool_id));
            lines.push(format!("登录文件 ({}): {}", value.auth_files.len(), redact(!value.auth_files.is_empty())));
        }
        PortablePayload::Binding(value) => {
            lines.push(format!("作用域: {}", value.scope_key));
            lines.push(format!("工具: {}", value.tool));
            lines.push(format!("配置: {}", value.profile_id));
        }
        PortablePayload::Deployment(value) => {
            lines.push(format!("工具: {}", value.tool));
            lines.push(format!("资源类型: {}", value.resource_kind));
            lines.push(format!("状态: {}", if value.enabled { "启用" } else { "停用" }));
        }
        PortablePayload::AcpPreset(value) => {
            lines.push(format!("名称: {}", value.name));
            lines.push(format!(
                "协议: {}",
                match value.protocol {
                    crate::acp::ProtocolPreference::V1Only => "v1",
                    crate::acp::ProtocolPreference::Auto => "auto",
                }
            ));
            if let Some(endpoint_id) = &value.endpoint_id {
                lines.push(format!("Endpoint: {endpoint_id}"));
            }
            if !value.additional_directories.is_empty() {
                lines.push(format!("附加目录 ({}):", value.additional_directories.len()));
                for dir in &value.additional_directories {
                    lines.push(format!("  - {dir}"));
                }
            }
            if let Some(prompt) = &value.system_prompt {
                lines.push(format!("系统提示 ({}):", prompt.mode.key()));
                for line in prompt.text.lines() {
                    lines.push(format!("  {line}"));
                }
            }
            if !value.mcp_servers.is_empty() {
                lines.push(format!("MCP 服务 ({}):", value.mcp_servers.len()));
                for server in &value.mcp_servers {
                    let target = match server.transport {
                        crate::acp::McpTransportKind::Stdio => server.command.as_str(),
                        crate::acp::McpTransportKind::Http | crate::acp::McpTransportKind::Sse => server.url.as_str(),
                    };
                    lines.push(format!("  - {} ({}) {}", server.name, server.transport.key(), target));
                }
            }
        }
        PortablePayload::EnvGroup(value) => {
            lines.push(format!("名称: {}", value.name));
            if !value.description.is_empty() {
                lines.push(format!("说明: {}", value.description));
            }
            lines.push(format!("范围: {}", serde_json::to_string(&value.scope).unwrap_or_default()));
            if !value.tags.is_empty() {
                lines.push(format!("标签: {}", value.tags.join("、")));
            }
            lines.push(format!("环境变量 ({}):", value.entries.len()));
            for entry in &value.entries {
                if entry.secret {
                    lines.push(format!("  {} = {}", entry.key, redact(true)));
                } else {
                    lines.push(format!("  {} = {}", entry.key, entry.value.as_deref().unwrap_or("")));
                }
            }
        }
    }
    lines.join("\n")
}

pub fn preview_conflict(
    db: &Database,
    store: &dyn CredentialStore,
    registry: &Registry,
    entity_key: &str,
) -> Result<ConflictPreview, String> {
    let holds: Vec<_> = read_bundle_holds(db)?
        .into_iter()
        .filter(|item| item.key == entity_key)
        .collect();
    let recorded = read_conflicts(db)?.into_iter().find(|item| item.key == entity_key);
    let config = read_config(db)?;
    if config.is_none() && holds.is_empty() {
        return Err("请先配置 WebDAV".into());
    }
    let local_key = recorded.as_ref().and_then(|item| item.local_key.as_deref())
        .or_else(|| holds.first().and_then(|hold| hold.local_key.as_deref())).unwrap_or(entity_key);
    let local = collect_snapshot(db, store, registry)?
        .entities
        .into_iter()
        .find(|item| item.key() == local_key);
    let local_digest = local
        .as_ref()
        .map(PortableEntity::digest)
        .transpose()?
        .unwrap_or_default();
    let mut versions = Vec::new();
    if !holds.is_empty() {
        if holds.iter().any(|hold| hold.local_digest != local_digest) {
            return Err("本机资料已变化，请重新同步".into());
        }
        for hold in &holds {
            let entity = super::rehydrate_conflict_entity(store, &hold.entity)?;
            if entity.digest()? != hold.digest {
                return Err("冲突版本已损坏".into());
            }
            versions.push(ConflictVersionPreview {
                id: hold.version_id.clone(),
                summary: summary(Some(&entity)),
                content: detail(Some(&entity)),
                deleted: false,
                at: hold.at,
            });
        }
    }
    if let Some(config) = config {
        if let Some(recorded) = recorded {
            if recorded.local_digest != local_digest {
                return Err("本机资料已变化，请重新同步".into());
            }
            let dav = Dav::new(
                endpoint(&config.endpoint)?,
                &config.username,
                &store.get(&config.auth_secret_id)?,
            )?;
            let password = store.get(&config.space_secret_id)?;
            let (space_id, key) = read_space(&dav, &password)?.ok_or("远端同步空间缺失")?;
            if space_id != config.space_id {
                return Err("远端同步空间已更换".into());
            }
            let (manifest, _) = read_manifest(&dav, &space_id, &key)?.ok_or("远端同步清单缺失")?;
            let heads = manifest.heads.get(entity_key).ok_or("远端冲突已变化")?;
            let recorded_ids: BTreeSet<_> = recorded.versions.iter().map(|item| &item.id).collect();
            if heads.iter().map(|item| &item.id).collect::<BTreeSet<_>>() != recorded_ids {
                return Err("远端冲突已变化，请重新同步".into());
            }
            for head in heads {
                let value = read_version(&dav, &key, &space_id, entity_key, head)?;
                versions.push(ConflictVersionPreview {
                    id: head.id.clone(),
                    summary: summary(value.as_ref()),
                    content: if head.deleted { String::new() } else { detail(value.as_ref()) },
                    deleted: head.deleted,
                    at: head.at,
                });
            }
        }
    }
    if versions.is_empty() {
        return Err("冲突预览已失效，请重新同步".into());
    }
    Ok(ConflictPreview {
        key: entity_key.into(),
        local_summary: summary(local.as_ref()),
        local_content: detail(local.as_ref()),
        versions,
    })
}

#[cfg(test)]
#[path = "../../tests/sync/sync.rs"]
mod tests;

#[cfg(test)]
mod env_group_sync_tests {
    use super::*;
    use crate::env_vars::{self, EnvEntryDraft, EnvGroupDraft, EnvScope, EnvSecretStatus};
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemStore(Mutex<HashMap<String, String>>);

    impl CredentialStore for MemStore {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(id.to_owned(), secret.to_owned());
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

    #[test]
    fn portable_bundle_and_webdav_sync_strip_env_secrets_and_keep_non_global_groups_local_only() {
        let temp = tempfile::tempdir().unwrap();
        let db_a = Database::open(&temp.path().join("a.db")).unwrap();
        let store_a = MemStore::default();
        let registry = Registry::builtins();

        db_a.with_connection(|conn| {
            conn.execute("INSERT INTO workspace_projects(id, name) VALUES ('ws-1', 'Work')", [])
                .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();

        let global_group = env_vars::save_with_scope_hook(
            &db_a,
            &store_a,
            &EnvGroupDraft {
                id: None,
                name: "Global Env".into(),
                description: "Synced".into(),
                scope: EnvScope::Global,
                tags: vec!["global".into()],
                entries: vec![
                    EnvEntryDraft {
                        key: "LOG_LEVEL".into(),
                        secret: false,
                        value: Some("info".into()),
                    },
                    EnvEntryDraft {
                        key: "GLOBAL_TOKEN".into(),
                        secret: true,
                        value: Some("super-secret-global-val".into()),
                    },
                ],
                auto_attach: false,
                expected_version: None,
            },
            remember_env_group_scope,
        )
        .unwrap();

        let ws_group = env_vars::save_with_scope_hook(
            &db_a,
            &store_a,
            &EnvGroupDraft {
                id: None,
                name: "Workspace Env".into(),
                description: "Local only".into(),
                scope: EnvScope::Workspace {
                    workspace_id: "ws-1".into(),
                },
                tags: vec![],
                entries: vec![EnvEntryDraft {
                    key: "WS_TOKEN".into(),
                    secret: true,
                    value: Some("super-secret-ws-val".into()),
                }],
                auto_attach: false,
                expected_version: None,
            },
            remember_env_group_scope,
        )
        .unwrap();

        let snapshot = collect_snapshot(&db_a, &store_a, &registry).unwrap();
        let snapshot_json = serde_json::to_string(&snapshot).unwrap();
        assert!(!snapshot_json.contains("super-secret-global-val"));
        assert!(!snapshot_json.contains("super-secret-ws-val"));
        assert!(!snapshot_json.contains("credentialRef"));

        let global_entity = snapshot
            .entities
            .iter()
            .find(|e| e.key() == format!("env_group:{}", global_group.id))
            .expect("global env group in portable snapshot");
        let ws_entity = snapshot
            .entities
            .iter()
            .find(|e| e.key() == format!("env_group:{}", ws_group.id))
            .expect("workspace env group in portable snapshot");

        // WebDAV syncs Global groups only; non-Global stays strictly local-only.
        assert!(webdav_entity(global_entity));
        assert!(!webdav_entity(ws_entity));
        assert!(!global_entity.pending_fields().is_empty());

        let local_only = local_only_items(&db_a).unwrap();
        assert!(local_only
            .iter()
            .any(|item| item.key == format!("env_group:{}", ws_group.id)));

        // Conflict summary & detail redact secrets and never leak plaintext.
        let conflict_text = detail(Some(global_entity));
        assert!(conflict_text.contains("LOG_LEVEL = info"));
        assert!(conflict_text.contains("GLOBAL_TOKEN = "));
        assert!(!conflict_text.contains("super-secret-global-val"));

        // Full encrypted bundle round-trip onto device B: plain restored, secret marked Missing.
        let bundle_path = temp.path().join("env-bundle.cliora");
        let selected = BTreeSet::from([format!("env_group:{}", global_group.id)]);
        super::super::export_bundle(
            &db_a,
            &store_a,
            &registry,
            "bundle-pass-1234",
            Some(&selected),
            &bundle_path,
        )
        .unwrap();

        let db_b = Database::open(&temp.path().join("b.db")).unwrap();
        let store_b = MemStore::default();
        let unlocked = super::super::unlock_bundle(&bundle_path, "bundle-pass-1234").unwrap();
        let draft = super::super::preview_import(
            &db_b,
            &store_b,
            &registry,
            unlocked,
        )
        .unwrap();
        assert_eq!(draft.items.len(), 1);
        assert!(!draft.items[0].pending_fields.is_empty());
        super::super::apply_import(&db_b, &store_b, &registry, &draft, &selected).unwrap();

        let imported = env_vars::get(&db_b, &store_b, &global_group.id, None).unwrap();
        assert_eq!(imported.entries[0].value.as_deref(), Some("info"));
        assert!(imported.entries[1].secret);
        assert_eq!(imported.entries[1].value, None);
        assert_eq!(imported.entries[1].secret_status, Some(EnvSecretStatus::Missing));
    }
}
