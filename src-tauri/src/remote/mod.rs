//! Shared remote target and persistent SSH agent transport primitives.
//!
//! Remote support uses the user's OpenSSH installation as the single-channel
//! transport for the cross-platform `cliora-remote-agent` binary. All
//! non-terminal operations run over multiplexed `cliora-agent-v1` RPCs without
//! falling back to legacy per-command SSH/SFTP shell scripts. Interactive
//! terminal PTY, ACP stdio, and Twiglane remain independent per R6.

pub mod prompts;

use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
#[cfg(not(windows))]
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::adapters::{CliAdapter, RemoteOs, RemotePathAnchor};
use crate::database::Database;
use crate::native::profile::{RegisteredCommon, RegisteredProfile};

pub mod twiglane;
pub mod twiglane_sync;
pub(crate) mod twiglane_review;
mod twiglane_config;
mod twiglane_peer;
mod twiglane_trust;
pub mod password;
pub mod proxy;
pub mod operations;
pub mod read_cache;
pub mod agent_protocol;
pub mod agent_store;
pub mod agent_bootstrap;
pub mod agent_pool;
pub mod transactions;
pub mod directory_receipts;
pub mod upload_records;
pub mod uploads;
pub(crate) mod plugin_resources;

use read_cache::CacheDomain;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteToolStore {
    #[serde(default)]
    pub profiles: Vec<RegisteredProfile>,
    pub common: Option<RegisteredCommon>,
    #[serde(default)]
    pub current_files: BTreeMap<String, String>,
}

// ---------------------------------------------------------------------------
// Persistent Agent Dispatch Boundary & Shared RPC DTOs
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleReadResponse {
    pub files: Vec<BundleFileEntry>,
    #[serde(default)]
    pub scans: Vec<BundleScanResult>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleFileEntry {
    pub key: String,
    #[allow(dead_code)]
    pub path: String,
    #[allow(dead_code)]
    pub resolved_path: String,
    pub status: String,
    pub sha256: String,
    pub byte_offset: usize,
    pub byte_len: usize,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleScanResult {
    pub key: String,
    #[allow(dead_code)]
    pub root: String,
    #[allow(dead_code)]
    pub resolved_root: String,
    pub entries: Vec<BundleScannedFile>,
    #[serde(default)]
    pub directories: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BundleScannedFile {
    pub path: String,
    pub resolved_path: String,
    #[allow(dead_code)]
    pub sha256: String,
    pub byte_offset: usize,
    pub byte_len: usize,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SysProbeResult {
    #[allow(dead_code)]
    protocol: u32,
    agent_version: String,
    os: String,
    #[allow(dead_code)]
    arch: String,
    system: String,
    identity: String,
    home: String,
    path_sep: String,
    drives: Vec<String>,
    #[serde(default)]
    default_path_check: Option<PathCheckResult>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathCheckResult {
    ok: bool,
    #[allow(dead_code)]
    #[serde(default)]
    resolved_path: Option<String>,
    #[allow(dead_code)]
    #[serde(default)]
    error_code: Option<String>,
    #[serde(default)]
    detail: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadFileResponse {
    missing: bool,
    #[allow(dead_code)]
    size: usize,
    #[allow(dead_code)]
    sha256: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeBatchResult {
    probes: Vec<CliProbeItem>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliProbeItem {
    tool_id: String,
    executable: String,
    installed: bool,
    #[serde(default)]
    raw_version: Option<String>,
    #[serde(default)]
    detail: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecOwnedResult {
    exit_code: i32,
    stdout_len: usize,
    stderr_len: usize,
    timed_out: bool,
}

pub(crate) fn agent_call<P: Serialize>(
    target: &RemoteTarget,
    method: &str,
    params: &P,
    binary: &[u8],
) -> Result<agent_protocol::RpcResponse, RemoteError> {
    validate_target(target)?;
    #[cfg(test)]
    if let Some(pool) = tests::local_pool(target) {
        return pool.call(target, method, params, binary);
    }
    agent_pool::call(target, method, params, binary)
}

pub(crate) fn agent_call_rpc<P: Serialize>(
    target: &RemoteTarget,
    method: &str,
    params: &P,
    binary: &[u8],
) -> Result<agent_protocol::RpcResponse, agent_pool::AgentRpcFailure> {
    if let Err(error) = validate_target(target) {
        return Err(agent_pool::AgentRpcFailure::Remote(error));
    }
    #[cfg(test)]
    if let Some(pool) = tests::local_pool(target) {
        return pool.call_rpc(target, method, params, binary);
    }
    agent_pool::call_rpc(target, method, params, binary)
}

pub(crate) fn agent_welcome(
    target: &RemoteTarget,
) -> Result<agent_protocol::WelcomeMessage, RemoteError> {
    validate_target(target)?;
    #[cfg(test)]
    if let Some(pool) = tests::local_pool(target) {
        return pool.welcome(target);
    }
    agent_pool::welcome(target)
}

/// Returns the remote host's OS reported by the persistent agent handshake.
pub fn target_os(target: &RemoteTarget) -> Result<RemoteOs, RemoteError> {
    Ok(RemoteOs::from_agent_os(&agent_welcome(target)?.os))
}

fn bundle_slice<'a>(
    entry: &BundleFileEntry,
    binary: &'a [u8],
) -> Result<Option<&'a [u8]>, RemoteError> {
    match entry.status.as_str() {
        "missing" => Ok(None),
        "ok" => {
            let end = entry
                .byte_offset
                .checked_add(entry.byte_len)
                .filter(|end| *end <= binary.len())
                .ok_or_else(|| RemoteError::Storage("远程批量读取载荷越界".into()))?;
            Ok(Some(&binary[entry.byte_offset..end]))
        }
        "too_large" => Err(RemoteError::Storage("远程文件超出读取上限".into())),
        "unsafe" | "error" => Err(RemoteError::Transport {
            stage: "directory_access",
            detail: entry
                .error
                .clone()
                .unwrap_or_else(|| "远程文件不可读取或不是普通文件".into()),
        }),
        _ => Err(RemoteError::Storage("远程批量读取返回未知状态".into())),
    }
}

fn scanned_slice<'a>(
    entry: &BundleScannedFile,
    binary: &'a [u8],
) -> Result<&'a [u8], RemoteError> {
    let end = entry
        .byte_offset
        .checked_add(entry.byte_len)
        .filter(|end| *end <= binary.len())
        .ok_or_else(|| RemoteError::Storage("远程目录扫描载荷越界".into()))?;
    Ok(&binary[entry.byte_offset..end])
}

// ---------------------------------------------------------------------------
// Cross-OS Path Validation & Joining (POSIX + Windows Drive + Anchored)
// ---------------------------------------------------------------------------

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub(crate) fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

pub(crate) fn valid_windows_segment(segment: &str) -> bool {
    if segment.is_empty() || segment == "." || segment == ".." {
        return false;
    }
    if segment.ends_with(' ') || segment.ends_with('.') {
        return false;
    }
    if segment
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return false;
    }
    let stem = segment.split('.').next().unwrap_or(segment);
    let upper = stem.to_ascii_uppercase();
    !WINDOWS_RESERVED_NAMES.contains(&upper.as_str())
}

pub(crate) fn split_anchor_prefix(path: &str) -> Option<(RemotePathAnchor, &str)> {
    for (prefix, anchor) in [
        ("$HOME", RemotePathAnchor::Home),
        ("$APPDATA", RemotePathAnchor::AppData),
        ("$LOCALAPPDATA", RemotePathAnchor::LocalAppData),
        ("$PROGRAMDATA", RemotePathAnchor::ProgramData),
    ] {
        if path == prefix {
            return Some((anchor, ""));
        }
        if let Some(rest) = path.strip_prefix(prefix) {
            if let Some(sub) = rest.strip_prefix('/').or_else(|| rest.strip_prefix('\\')) {
                return Some((anchor, sub));
            }
        }
    }
    None
}

pub(crate) fn valid_remote_relative(relative: &str) -> bool {
    if !valid_text(relative, 1024)
        || relative.starts_with('/')
        || relative.ends_with('/')
        || relative.starts_with('\\')
        || relative.ends_with('\\')
        || relative.contains('\\')
        || relative.contains("//")
    {
        return false;
    }
    relative.split('/').all(|segment| {
        !segment.is_empty()
            && segment != "."
            && segment != ".."
            && !segment.starts_with(' ')
            && !segment.ends_with(' ')
            && valid_windows_segment(segment)
    })
}

/// Validates a remote file or directory path for both POSIX and Windows targets:
/// - Anchored paths (`$HOME/...`, `$APPDATA/...`, `$LOCALAPPDATA/...`, `$PROGRAMDATA/...`)
/// - Canonical POSIX absolute paths (`/...`)
/// - Canonical Windows drive paths (`C:\...` or `C:/...`, rejecting UNC `\\...` and reserved names)
pub(crate) fn valid_remote_path(path: &str, max_len: usize) -> bool {
    if !valid_text(path, max_len) || path.starts_with('~') {
        return false;
    }
    if let Some((_, rest)) = split_anchor_prefix(path) {
        return rest.is_empty() || valid_remote_relative(rest);
    }
    if path.starts_with('$') {
        return false;
    }
    if path.starts_with("\\\\") || path.starts_with("//") {
        return false;
    }
    if is_windows_drive_path(path) {
        let rest = &path[3..];
        return rest
            .split(['\\', '/'])
            .filter(|segment| !segment.is_empty())
            .all(valid_windows_segment);
    }
    if path.starts_with('/') {
        return !path.contains('\\')
            && !path.split('/').any(|segment| segment == "..");
    }
    false
}

pub(crate) fn valid_remote_project_path(path: &str) -> bool {
    valid_remote_path(path, 4096) && !path.starts_with('$') && !path.starts_with('~')
}

pub(crate) fn join_remote_path(base: &str, relative: &str) -> String {
    let rel = relative.trim_matches(['/', '\\']);
    if is_windows_drive_path(base) {
        let mut root = base.trim_end_matches(['\\', '/']).to_owned();
        if root.len() == 2 && root.ends_with(':') {
            root.push('\\');
        }
        if rel.is_empty() {
            return root;
        }
        let win_rel = rel.replace('/', "\\");
        if root.ends_with('\\') {
            format!("{root}{win_rel}")
        } else {
            format!("{root}\\{win_rel}")
        }
    } else {
        let root = if base == "/" {
            "/"
        } else {
            base.trim_end_matches('/')
        };
        if rel.is_empty() {
            return root.to_owned();
        }
        if root == "/" {
            format!("/{rel}")
        } else {
            format!("{root}/{rel}")
        }
    }
}

fn anchor_for_resource(adapter: &dyn CliAdapter, os: RemoteOs) -> RemotePathAnchor {
    adapter.remote_resource_anchor_for(os)
}

// ---------------------------------------------------------------------------
// Remote Resources (MCP, Skills, Agents, Plugins, Opaque Stores)
// ---------------------------------------------------------------------------

/// Remote resource data is kept on the target host. The value is deliberately
/// opaque here: each adapter/resource UI owns its schema, while the agent layer
/// provides atomic JSON read/write and never falls back to the local DB.
pub fn load_resource_store(
    target: &RemoteTarget,
    tool_id: &str,
    kind: &str,
) -> Result<serde_json::Value, RemoteError> {
    load_scoped_resource_store(target, tool_id, kind, None)
}

pub fn load_scoped_resource_store(
    target: &RemoteTarget,
    tool_id: &str,
    kind: &str,
    project: Option<&str>,
) -> Result<serde_json::Value, RemoteError> {
    if project.is_some_and(|path| !valid_remote_project_path(path)) {
        return Err(RemoteError::InvalidPath);
    }
    let plugin_cli = crate::adapters::Registry::builtins().get(tool_id)
        .filter(|cli| cli.plugins().is_some_and(|adapter| adapter.remote_inventory().is_some()));
    let Some(cli) = plugin_cli.filter(|_| matches!(kind, "skills" | "agents" | "plugins")) else {
        return load_raw_resource_store(target, tool_id, kind, project);
    };
    let os = target_os(target)?;
    if kind == "plugins" {
        return Ok(serde_json::json!({
            "snapshot": plugin_resources::snapshot(target, cli, os, project, false)?,
        }));
    }
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Read, SSH_COMMAND_DEADLINE));
    let (mut store, inventory) = std::thread::scope(|threads| {
        let scan = threads.spawn(|| operations::scoped(context.clone(), || {
            plugin_resources::load(target, cli, os, project)
        }));
        let store = load_raw_resource_store(target, tool_id, kind, project);
        let inventory = scan.join().map_err(|_| RemoteError::Storage("远程插件扫描意外中断".into()))?;
        Ok::<_, RemoteError>((store?, inventory?))
    })?;
    merge_plugin_resources(&mut store, kind, &inventory);
    Ok(store)
}

fn resource_target(tool_id: &str, project: Option<&str>) -> crate::resources::plugins::PluginTarget {
    crate::resources::plugins::PluginTarget {
        tool_id: tool_id.to_owned(),
        scope: if project.is_some() { crate::native::adapter::Scope::Project } else { crate::native::adapter::Scope::Global },
        project_path: project.map(str::to_owned),
        context_id: None,
    }
}

fn merge_plugin_resources(store: &mut serde_json::Value, kind: &str, inventory: &plugin_resources::Inventory) {
    if kind == "skills" {
        if let Some(entries) = store.get_mut("entries").and_then(serde_json::Value::as_array_mut) {
            entries.extend(inventory.skills.iter().cloned());
            if !inventory.skill_documents.is_empty() {
                store["pluginDocuments"] = serde_json::json!(inventory.skill_documents);
            }
        }
    } else if let Some(entries) = store.pointer_mut("/snapshot/entries").and_then(serde_json::Value::as_array_mut) {
        entries.extend(inventory.agents.iter().map(|entry| serde_json::json!(entry)));
    }
}

fn load_raw_resource_store(
    target: &RemoteTarget,
    tool_id: &str,
    kind: &str,
    project: Option<&str>,
) -> Result<serde_json::Value, RemoteError> {
    let key = format!("load_resource_store:{:?}", (tool_id, kind, project));
    let owned = target.clone();
    let tool_id_owned = tool_id.to_owned();
    let kind_owned = kind.to_owned();
    let project = project.map(str::to_owned);
    read_cache::read_in_domain(
        target,
        CacheDomain::resources(tool_id, kind),
        &key,
        false,
        move || load_resource_store_uncached(&owned, &tool_id_owned, &kind_owned, project.as_deref()),
    )
}

fn load_resource_store_uncached(
    target: &RemoteTarget,
    tool_id: &str,
    kind: &str,
    project: Option<&str>,
) -> Result<serde_json::Value, RemoteError> {
    if !valid_resource_token(tool_id, 120) || !valid_resource_token(kind, 80) {
        return Err(RemoteError::InvalidPath);
    }
    if kind == "skills" {
        if let Some(project) = project {
            return read_project_skills(target, tool_id, project);
        }
    }
    if matches!(kind, "mcp" | "skills") {
        let bundle = load_resource_stores_uncached(target, &[tool_id.to_owned()], kind)?;
        return bundle
            .get("stores")
            .and_then(|stores| stores.get(tool_id))
            .cloned()
            .ok_or_else(|| RemoteError::Storage("远程资源读取结果无效".into()));
    }
    if kind == "agents" {
        return seed_remote_agents(target, tool_id, project);
    }
    if kind == "plugins" {
        return seed_remote_plugins(target, tool_id, project);
    }
    let path = format!("$HOME/.cliora/resources/{tool_id}/{kind}.json");
    let response = agent_call(
        target,
        "fs.read_file",
        &serde_json::json!({
            "path": path,
            "allowMissing": true,
            "rejectSymlink": true,
        }),
        &[],
    )?;
    let meta: ReadFileResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程资源读取响应无法解析".into()))?;
    if meta.missing {
        transactions::observe(&path, None);
        return Ok(serde_json::json!({}));
    }
    transactions::observe(&path, Some(&response.binary));
    let raw = String::from_utf8(response.binary)
        .map_err(|_| RemoteError::Storage("远程资源不是有效 UTF-8 内容".into()))?;
    if raw.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    serde_json::from_str(&raw)
        .map_err(|error| RemoteError::Storage(format!("远程资源格式无效：{error}")))
}

/// Read every managed CLI's resource store and native files in a single
/// `fs.bundle_read` RPC over the persistent agent channel.
pub fn load_resource_stores(
    target: &RemoteTarget,
    tool_ids: &[String],
    kind: &str,
) -> Result<serde_json::Value, RemoteError> {
    let key = format!("load_resource_stores:{:?}", (tool_ids, kind));
    let owned = target.clone();
    let tool_ids_owned = tool_ids.to_vec();
    let kind_owned = kind.to_owned();
    let domains: Vec<CacheDomain> = tool_ids
        .iter()
        .map(|id| CacheDomain::resources(id, kind))
        .collect();
    read_cache::read_in_domains(target, domains, &key, false, move || {
        load_resource_stores_uncached(&owned, &tool_ids_owned, &kind_owned)
    })
}

fn load_resource_stores_uncached(
    target: &RemoteTarget,
    tool_ids: &[String],
    kind: &str,
) -> Result<serde_json::Value, RemoteError> {
    if !valid_resource_token(kind, 80) || !matches!(kind, "mcp" | "skills") {
        return Err(RemoteError::InvalidPath);
    }
    let os = target_os(target)?;
    let mut accepted = Vec::new();
    for tool_id in tool_ids {
        if !valid_resource_token(tool_id, 120) {
            return Err(RemoteError::InvalidPath);
        }
        if kind == "skills" {
            validate_remote_skills_for(skill_adapter(tool_id)?, os)?;
        }
        if !accepted.iter().any(|existing: &String| existing == tool_id) {
            accepted.push(tool_id.clone());
        }
    }
    if accepted.len() > 64 {
        return Err(RemoteError::Storage("一次最多读取 64 个 CLI 的远程资料".into()));
    }
    if accepted.is_empty() {
        return Ok(serde_json::json!({ "stores": {} }));
    }

    let mut file_reqs: Vec<serde_json::Value> = Vec::new();
    let mut scan_reqs: Vec<serde_json::Value> = Vec::new();
    let mut skill_root_meta: BTreeMap<String, (String, usize)> = BTreeMap::new();

    for tool_id in &accepted {
        let store_path = format!("$HOME/.cliora/resources/{tool_id}/{kind}.json");
        file_reqs.push(serde_json::json!({
            "key": format!("store:{tool_id}"),
            "path": store_path,
            "rejectSymlink": true,
            "checkAncestors": false,
        }));
        if kind == "mcp" {
            if let Some(mcp_path) = mcp_seed_path_for(tool_id, os) {
                file_reqs.push(serde_json::json!({
                    "key": format!("config:{tool_id}"),
                    "path": mcp_path,
                    "rejectSymlink": true,
                    "checkAncestors": false,
                }));
            }
        } else if kind == "skills" {
            if let Ok(adapter) = skill_adapter(tool_id) {
                let anchor = anchor_for_resource(adapter, os);
                for (index, root) in adapter_skill_roots_for(adapter, os).iter().enumerate() {
                    let scan_key = format!("skill:{tool_id}:{index}");
                    let root_path = anchor.join(&root.relative);
                    skill_root_meta.insert(scan_key.clone(), (tool_id.clone(), index));
                    scan_reqs.push(serde_json::json!({
                        "key": scan_key,
                        "root": root_path,
                        "mode": "skill_md",
                        "maxEntries": 128,
                        "maxFileBytes": 1_048_576,
                        "rejectRootSymlink": true,
                        "checkAncestors": true,
                    }));
                }
            }
        }
    }

    // Batch if scan requests exceed the agent's 128-scan per-call cap.
    let mut file_map: BundleFileMap = BTreeMap::new();
    let mut scan_map: BTreeMap<String, Vec<(usize, String, String)>> = BTreeMap::new();

    if scan_reqs.len() <= 128 && file_reqs.len() <= 512 {
        execute_resource_bundle_rpc(
            target,
            &file_reqs,
            &scan_reqs,
            &skill_root_meta,
            &mut file_map,
            &mut scan_map,
        )?;
    } else {
        for chunk in file_reqs.chunks(256) {
            execute_resource_bundle_rpc(
                target,
                chunk,
                &[],
                &skill_root_meta,
                &mut file_map,
                &mut scan_map,
            )?;
        }
        for chunk in scan_reqs.chunks(100) {
            execute_resource_bundle_rpc(
                target,
                &[],
                chunk,
                &skill_root_meta,
                &mut file_map,
                &mut scan_map,
            )?;
        }
    }

    let single_tool = accepted.len() == 1;
    let mut stores = serde_json::Map::new();
    for tool_id in &accepted {
        let store_path = format!("$HOME/.cliora/resources/{tool_id}/{kind}.json");
        let stored_bytes = match file_map.remove(&format!("store:{tool_id}")) {
            Some((_, Ok(bytes))) => bytes,
            Some((_, Err(error))) => return Err(error),
            None => None,
        };
        let config_entry = if kind == "mcp" {
            file_map.remove(&format!("config:{tool_id}"))
        } else {
            None
        };
        if single_tool {
            if let Some((_, Err(error))) = config_entry {
                return Err(error);
            }
        }
        transactions::observe(&store_path, stored_bytes.as_deref());
        let stored = stored_bytes
            .as_deref()
            .and_then(|bytes| std::str::from_utf8(bytes).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok());

        let value = if kind == "mcp" {
            match config_entry {
                Some((path, Err(error))) => {
                    // Multi-tool MCP inventory: surface explicit stale+issues
                    // for this tool without recording `missing` in CAS.
                    let entries = stored
                        .as_ref()
                        .and_then(|val| val.get("entries"))
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!([]));
                    let definitions = stored
                        .as_ref()
                        .and_then(|val| val.get("definitions"))
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!([]));
                    serde_json::json!({
                        "entries": entries,
                        "definitions": definitions,
                        "stale": true,
                        "issues": [{
                            "kind": "mcp_read",
                            "path": mcp_seed_path_for(tool_id, os).unwrap_or(path),
                            "message": error.to_string(),
                        }],
                    })
                }
                config_entry => {
                    let config_bytes = match config_entry {
                        Some((_, Ok(bytes))) => bytes,
                        _ => None,
                    };
                    if let Some(mcp_path) = mcp_seed_path_for(tool_id, os) {
                        transactions::observe(&mcp_path, config_bytes.as_deref());
                    }
                    let config_text = config_bytes
                        .as_deref()
                        .and_then(|bytes| std::str::from_utf8(bytes).ok())
                        .unwrap_or_default();
                    reconcile_mcp_store_for(
                        tool_id,
                        os,
                        stored.as_ref().unwrap_or(&serde_json::json!({})),
                        config_text,
                    )
                }
            }
        } else if kind == "skills" {
            let scanned = scan_map.remove(tool_id).unwrap_or_default();
            let live = skill_store_from_files_for(tool_id, os, &scanned);
            reconcile_skill_metadata_for(tool_id, os, stored.as_ref(), live)
        } else {
            stored.unwrap_or_else(|| empty_resource_store(kind))
        };
        stores.insert(tool_id.clone(), value);
    }

    Ok(serde_json::json!({ "stores": stores }))
}

type BundleFileMap = BTreeMap<String, (String, Result<Option<Vec<u8>>, RemoteError>)>;

fn execute_resource_bundle_rpc(
    target: &RemoteTarget,
    files: &[serde_json::Value],
    scans: &[serde_json::Value],
    skill_root_meta: &BTreeMap<String, (String, usize)>,
    file_map: &mut BundleFileMap,
    scan_map: &mut BTreeMap<String, Vec<(usize, String, String)>>,
) -> Result<(), RemoteError> {
    let response = agent_call(
        target,
        "fs.bundle_read",
        &serde_json::json!({
            "consistent": false,
            "maxTotalBytes": 16 * 1024 * 1024,
            "files": files,
            "scans": scans,
        }),
        &[],
    )?;
    let parsed: BundleReadResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程资源批量读取响应无法解析".into()))?;
    for entry in parsed.files {
        let outcome = bundle_slice(&entry, &response.binary).map(|opt| opt.map(|b| b.to_vec()));
        file_map.insert(entry.key, (entry.path, outcome));
    }
    for scan in parsed.scans {
        let Some((tool_id, root_index)) = skill_root_meta.get(&scan.key) else {
            continue;
        };
        let bucket = scan_map.entry(tool_id.clone()).or_default();
        for entry in scan.entries {
            if bucket.len() >= 128 {
                break;
            }
            let Ok(bytes) = scanned_slice(&entry, &response.binary) else {
                continue;
            };
            let Ok(text) = std::str::from_utf8(bytes) else {
                continue;
            };
            let display_path = if entry.resolved_path.is_empty() {
                entry.path
            } else {
                entry.resolved_path
            };
            bucket.push((*root_index, display_path, text.to_owned()));
        }
    }
    Ok(())
}

struct SkillScanRoot {
    relative: String,
    read_only: bool,
    detail: String,
}

fn safe_home_relative(relative: &str) -> bool {
    valid_remote_relative(relative)
}

fn skill_adapter(tool_id: &str) -> Result<&'static dyn CliAdapter, RemoteError> {
    crate::adapters::Registry::builtins()
        .get(tool_id)
        .ok_or_else(|| RemoteError::Storage("适配器未注册".into()))
}

fn validate_remote_skills_for(
    adapter: &dyn CliAdapter,
    os: RemoteOs,
) -> Result<(), RemoteError> {
    let roots = adapter.remote_skill_directories_for(os);
    if roots.is_empty() {
        return Err(RemoteError::Storage("此适配器不支持远程 Skills 读取".into()));
    }
    if roots.iter().any(|root| !safe_home_relative(root.relative)) {
        return Err(RemoteError::InvalidPath);
    }
    if let Some(write) = adapter.remote_resource_layout_for(os).skill_root {
        if !safe_home_relative(write)
            || !roots
                .iter()
                .any(|root| root.relative == write && !root.read_only)
        {
            return Err(RemoteError::Storage(
                "远程 Skills 写入目录未声明为可写读取目录".into(),
            ));
        }
    }
    Ok(())
}

fn adapter_skill_roots_for(adapter: &dyn CliAdapter, os: RemoteOs) -> Vec<SkillScanRoot> {
    adapter
        .remote_skill_directories_for(os)
        .iter()
        .filter(|root| safe_home_relative(root.relative))
        .map(|root| SkillScanRoot {
            relative: root.relative.into(),
            read_only: root.read_only,
            detail: root.detail.into(),
        })
        .collect()
}

/// The longest declared root wins, so `.codex/skills/.system` stays bundled
/// instead of being treated as a writable skill under `.codex/skills`.
fn skill_root_index(path: &str, roots: &[SkillScanRoot]) -> usize {
    let normalized = path.replace('\\', "/");
    roots
        .iter()
        .enumerate()
        .filter(|(_, root)| normalized.contains(&format!("/{}/", root.relative)))
        .max_by_key(|(_, root)| root.relative.len())
        .map(|(index, _)| index)
        .unwrap_or(0)
}

fn assemble_adapter_skill_store_for(
    adapter: &dyn CliAdapter,
    os: RemoteOs,
    located: &[(usize, String)],
    contents: &BTreeMap<String, String>,
) -> serde_json::Value {
    let roots = adapter_skill_roots_for(adapter, os);
    if roots.is_empty() {
        return empty_resource_store("skills");
    }
    let mut documents = serde_json::Map::new();
    let entries = located
        .iter()
        .take(128)
        .map(|(index, path)| {
            let normalized = path.replace('\\', "/");
            let name = normalized
                .strip_suffix("/SKILL.md")
                .and_then(|value| value.rsplit('/').next())
                .unwrap_or(path.as_str());
            let index = if roots.get(*index).is_some() {
                *index
            } else {
                skill_root_index(path, &roots)
            };
            let root = roots.get(index).unwrap_or(&roots[0]);
            let text = contents.get(path);
            if let Some(text) = text {
                if let Ok((canonical, _)) = adapter_skill_document_path_for(adapter, os, path) {
                    transactions::observe(&canonical, Some(text.as_bytes()));
                }
                documents.insert(path.clone(), serde_json::Value::String(text.clone()));
            }
            let manifest = text.map(|value| crate::resources::skill_manifest::analyze(value, name));
            let issues = manifest
                .as_ref()
                .map(|manifest| manifest.issue_codes())
                .unwrap_or_default();
            let description = manifest
                .map(|manifest| manifest.description)
                .unwrap_or_default();
            let detail = if root.read_only {
                if description.is_empty() {
                    root.detail.clone()
                } else {
                    format!("{} · {description}", root.detail)
                }
            } else if description.is_empty() {
                root.detail.clone()
            } else {
                description
            };
            let source = if root.read_only { "read_only" } else { "writable" };
            let state = if root.read_only { "read_only" } else { "external" };
            serde_json::json!({
                "name": name,
                "path": path,
                "digest": null,
                "state": state,
                "detail": detail,
                "packageId": null,
                "source": source,
                "pluginName": null,
                "pluginEnabled": null,
                "issues": issues,
            })
        })
        .collect::<Vec<_>>();
    serde_json::json!({ "entries": entries, "documents": documents })
}

fn read_project_skills(target: &RemoteTarget, tool_id: &str, project: &str) -> Result<serde_json::Value, RemoteError> {
    let adapter = skill_adapter(tool_id)?;
    let probe = Path::new("/cliora-project");
    let Some(relative) = adapter.skill_root(crate::native::adapter::Scope::Project, probe, Some(probe))
        .and_then(|path| path.strip_prefix(probe).ok().map(|path| path.to_string_lossy().replace('\\', "/")))
        .filter(|path| valid_remote_relative(path))
    else { return Ok(empty_resource_store("skills")); };
    let response = agent_call(target, "fs.bundle_read", &serde_json::json!({
        "scans": [{"key": "skills", "root": join_remote_path(project, &relative),
            "mode": "skill_md", "maxEntries": 128, "maxFileBytes": 256 * 1024}],
    }), &[])?;
    let bundle: BundleReadResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程 Skills 读取响应无法解析".into()))?;
    let mut entries = Vec::new();
    let mut documents = serde_json::Map::new();
    for item in bundle.scans.into_iter().flat_map(|scan| scan.entries) {
        let content = std::str::from_utf8(scanned_slice(&item, &response.binary)?)
            .map_err(|_| RemoteError::Storage("远程 Skill 不是有效 UTF-8".into()))?;
        let name = item.resolved_path.rsplit(['/', '\\']).nth(1).unwrap_or_default();
        let manifest = crate::resources::skill_manifest::analyze(content, name);
        entries.push(serde_json::json!({
            "name": name, "path": item.resolved_path, "digest": null, "state": "read_only",
            "source": "read_only", "packageId": null, "detail": manifest.description,
            "issues": manifest.issue_codes(),
        }));
        documents.insert(item.resolved_path, serde_json::json!(content));
    }
    Ok(serde_json::json!({ "entries": entries, "documents": documents }))
}

fn seed_remote_agents(
    target: &RemoteTarget,
    tool_id: &str,
    project: Option<&str>,
) -> Result<serde_json::Value, RemoteError> {
    let mut capability = match crate::adapters::agents::capability(tool_id) {
        Ok(capability) => capability,
        Err(_) => return Ok(serde_json::json!({})),
    };
    let os = target_os(target)?;
    let layout = resource_layout_for(tool_id, os);
    if layout.agent_root.is_none() {
        capability.supported = false;
        capability.detail = "此适配器未声明远程 Agent 目录和格式";
    }
    let extension = if capability.format == "toml" { "toml" } else { "md" };
    let mut detail = "来自当前主机的原生定义".to_owned();
    let store_path = format!("$HOME/.cliora/resources/{tool_id}/agents.json");

    let mut scans = Vec::new();
    let scope = if project.is_some() { "project" } else { "global" };
    if let Some(enabled) = remote_agent_root_for(tool_id, os, scope, project) {
        let disabled = remote_disabled_agent_root(&enabled);
        for (key, root) in [("enabled", enabled), ("disabled", disabled)] {
            scans.push(serde_json::json!({
                "key": key,
                "root": root,
                "mode": "glob_ext",
                "extension": extension,
                "maxEntries": 80,
                "maxFileBytes": 262_144,
                "rejectRootSymlink": false,
                "checkAncestors": false,
            }));
        }
    }

    // Single RPC: read the management store (for CAS observation) AND scan
    // both enabled and disabled native agent directories together.
    let mut files_with_contents: Vec<(String, String, String)> = Vec::new();
    match agent_call(
        target,
        "fs.bundle_read",
        &serde_json::json!({
            "consistent": false,
            "files": [{
                "key": "store",
                "path": store_path,
                "rejectSymlink": true,
                "checkAncestors": false,
            }],
            "scans": scans,
        }),
        &[],
    ) {
        Ok(response) => {
            let parsed: BundleReadResponse = serde_json::from_value(response.meta)
                .map_err(|_| RemoteError::Storage("远程 Agent 读取响应无法解析".into()))?;
            if let Some(store_entry) = parsed.files.iter().find(|item| item.key == "store") {
                let bytes = bundle_slice(store_entry, &response.binary)?;
                transactions::observe(&store_path, bytes);
            }
            for scan in parsed.scans {
                for entry in scan.entries {
                    if files_with_contents.len() >= 80 {
                        break;
                    }
                    let Ok(bytes) = scanned_slice(&entry, &response.binary) else {
                        continue;
                    };
                    let Ok(content) = std::str::from_utf8(bytes) else {
                        continue;
                    };
                    let display = if entry.resolved_path.is_empty() {
                        entry.path.clone()
                    } else {
                        entry.resolved_path.clone()
                    };
                    files_with_contents.push((entry.path, display, content.to_owned()));
                }
            }
        }
        Err(error) => {
            if is_agent_lifecycle_error(&error) {
                return Err(error);
            }
            detail = error.to_string();
        }
    }

    Ok(assemble_remote_agents_for(
        tool_id,
        os,
        project,
        &files_with_contents,
        capability,
        detail,
    ))
}

fn is_agent_lifecycle_error(error: &RemoteError) -> bool {
    matches!(
        error,
        RemoteError::Operation(failure)
            if matches!(
                failure.reason.as_str(),
                "agent_unsupported_platform"
                    | "agent_download_failed"
                    | "agent_verify_failed"
                    | "agent_remote_permission"
                    | "agent_handshake_failed"
                    | "authentication"
                    | "host_key"
                    | "cancelled"
                    | "timeout"
            )
    )
}

fn assemble_remote_agents_for(
    tool_id: &str,
    os: RemoteOs,
    project: Option<&str>,
    files: &[(String, String, String)],
    capability: crate::adapters::agents::AgentCapability,
    detail: String,
) -> serde_json::Value {
    let extension = resource_layout_for(tool_id, os)
        .agent_extension
        .unwrap_or("md");
    let agent_adapter = crate::adapters::Registry::builtins()
        .get(tool_id)
        .and_then(|adapter| adapter.agents());
    let dir_named = agent_adapter.is_some_and(|adapter| adapter.directory_name_matches_definition());
    let mut entries = Vec::new();
    let scope = if project.is_some() { "project" } else { "global" };
    for (canonical_hint, display_path, content) in files {
        let normalized_display = display_path.replace('\\', "/");
        let path_for_meta = Path::new(&normalized_display);
        let fallback = if dir_named {
            let Some(name) = agent_adapter.and_then(|adapter| adapter.definition_fallback(path_for_meta)) else {
                continue;
            };
            name
        } else {
            agent_adapter
                .and_then(|adapter| adapter.definition_fallback(path_for_meta))
                .unwrap_or_else(|| {
                    path_for_meta
                        .file_stem()
                        .and_then(|stem| stem.to_str())
                        .unwrap_or("agent")
                        .to_owned()
                })
        };
        if let Some(root) = remote_agent_root_for(tool_id, os, scope, project) {
            let disabled = remote_disabled_agent_root(&root);
            if let Some(canonical) = canonical_agent_path(canonical_hint, &root)
                .or_else(|| canonical_agent_path(canonical_hint, &disabled))
                .or_else(|| canonical_agent_path(display_path, &root))
                .or_else(|| canonical_agent_path(display_path, &disabled))
            {
                transactions::observe(&canonical, Some(content.as_bytes()));
            }
        }
        let normalized_hint = canonical_hint.replace('\\', "/");
        let enabled = !normalized_display.contains("/.cliora-disabled-agents/")
            && !normalized_hint.contains("/.cliora-disabled-agents/");
        let format = if extension == "toml" { "toml" } else { "markdown" };
        entries.push(crate::resources::agents::entry(
            tool_id,
            Path::new(display_path),
            format,
            content.clone(),
            &fallback,
            enabled,
            "独立定义",
        ));
    }
    let snapshot = crate::resources::agents::AgentSnapshot {
        target: resource_target(tool_id, project),
        capability,
        entries,
        baseline: "remote".into(),
        detail,
    };
    serde_json::json!({ "snapshot": snapshot })
}

fn seed_remote_plugins(
    target: &RemoteTarget,
    tool_id: &str,
    project: Option<&str>,
) -> Result<serde_json::Value, RemoteError> {
    let registry = crate::adapters::Registry::builtins();
    let Some(cli) = registry.get(tool_id) else {
        return Ok(serde_json::json!({}));
    };
    let Some(plugins) = cli.plugins() else {
        return Ok(serde_json::json!({}));
    };
    let os = target_os(target)?;
    let mut capability = serde_json::to_value(plugins.capability())
        .map_err(|error| RemoteError::Storage(error.to_string()))?;
    if let Some(object) = capability.as_object_mut() {
        object.insert("actions".into(), serde_json::json!([]));
    }
    let program = cli.remote_command(os);
    let args = plugins.list_command_args();
    let command_ok = valid_text(program, 80)
        && args
            .iter()
            .all(|arg| valid_text(arg, 80) && !arg.contains(' '));
    let mut detail = "来自当前主机的原生插件列表".to_owned();
    let mut entries = Vec::new();
    if command_ok && project.is_none() {
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        match exec_owned_program_raw(target, program, &arg_refs) {
            Ok(result) => {
                if result.exit_code == 0 {
                    match serde_json::from_str::<serde_json::Value>(result.stdout.trim()) {
                        Ok(value) => {
                            let listed = plugins.parse_list(
                                &value,
                                &resource_target(tool_id, project),
                            );
                            match listed {
                                Ok(parsed) => entries = parsed,
                                Err(error) => detail = error,
                            }
                        }
                        Err(_) => {
                            detail = if result.stderr.trim().is_empty() {
                                "原生插件输出格式不兼容".into()
                            } else {
                                result.stderr.trim().chars().take(500).collect()
                            }
                        }
                    }
                } else {
                    detail = result.stderr.trim().chars().take(500).collect();
                    if detail.is_empty() {
                        detail = result.stdout.trim().chars().take(500).collect();
                    }
                    if entries.is_empty() {
                        entries = configured_plugin_entries(target, tool_id, os);
                    }
                }
            }
            Err(error) => {
                if is_agent_lifecycle_error(&error) {
                    return Err(error);
                }
                detail = error.to_string();
                entries = configured_plugin_entries(target, tool_id, os);
            }
        }
    }
    let entries = serde_json::to_value(entries)
        .map_err(|error| RemoteError::Storage(error.to_string()))?;
    Ok(serde_json::json!({
        "snapshot": {
            "target": resource_target(tool_id, project),
            "capability": capability,
            "entries": entries,
            "baseline": "remote",
            "detail": detail,
        }
    }))
}

fn configured_plugin_entries(
    target: &RemoteTarget,
    tool_id: &str,
    os: RemoteOs,
) -> Vec<crate::resources::plugins::PluginEntry> {
    let Some(path) = native_config_path_for(tool_id, os) else {
        return Vec::new();
    };
    let Ok(response) = agent_call(
        target,
        "fs.read_file",
        &serde_json::json!({
            "path": path,
            "allowMissing": true,
            "rejectSymlink": true,
        }),
        &[],
    ) else {
        return Vec::new();
    };
    let Ok(meta) = serde_json::from_value::<ReadFileResponse>(response.meta) else {
        return Vec::new();
    };
    if meta.missing {
        return Vec::new();
    }
    let Ok(raw) = String::from_utf8(response.binary) else {
        return Vec::new();
    };
    let Ok(document) = raw.parse::<toml::Value>() else {
        return Vec::new();
    };
    plugin_entries_from_document(&document)
}

fn plugin_entries_from_document(
    document: &toml::Value,
) -> Vec<crate::resources::plugins::PluginEntry> {
    let Some(table) = document.get("plugins").and_then(toml::Value::as_table) else {
        return Vec::new();
    };
    table
        .iter()
        .filter(|(_, value)| value.is_table())
        .map(|(name, value)| {
            let enabled = value
                .as_table()
                .and_then(|item| item.get("enabled"))
                .and_then(toml::Value::as_bool);
            crate::resources::plugins::PluginEntry {
                id: name.clone(),
                name: name.clone(),
                source: name.clone(),
                version: None,
                scope: "user".into(),
                enabled,
                state: "installed_load_unknown".into(),
                policy: "config.toml".into(),
                read_only: true,
                root: None,
                resources: Vec::new(),
            }
        })
        .collect()
}

pub fn save_resource_store(
    target: &RemoteTarget,
    tool_id: &str,
    kind: &str,
    value: &serde_json::Value,
) -> Result<(), RemoteError> {
    if !valid_resource_token(tool_id, 120) || !valid_resource_token(kind, 80) {
        return Err(RemoteError::InvalidPath);
    }
    let os = target_os(target)?;
    let project = (kind == "agents").then(|| value.pointer("/snapshot/target/projectPath")
        .or_else(|| value.pointer("/target/projectPath")).and_then(serde_json::Value::as_str)).flatten();
    if project.is_some_and(|path| !valid_remote_project_path(path)) {
        return Err(RemoteError::InvalidPath);
    }
    let previous = if matches!(kind, "agents" | "skills") {
        Some(load_raw_resource_store(target, tool_id, kind, project)?)
    } else {
        None
    };
    let mut value = value.clone();
    if kind == "skills" {
        if let Some(object) = value.as_object_mut() {
            object.remove("pluginDocuments");
        }
        if let Some(entries) = value.get_mut("entries").and_then(serde_json::Value::as_array_mut) {
            entries.retain(|entry| entry.get("source").and_then(serde_json::Value::as_str) != Some("plugin"));
        }
    } else if kind == "agents" {
        let entries = if value.get("snapshot").is_some() { value.pointer_mut("/snapshot/entries") } else { value.get_mut("entries") };
        if let Some(entries) = entries.and_then(serde_json::Value::as_array_mut) {
            entries.retain(|entry| !entry.get("id").and_then(serde_json::Value::as_str).is_some_and(|id| id.starts_with("plugin:")));
        }
    }
    let value = &value;
    let json = serde_json::to_vec_pretty(value)
        .map_err(|error| RemoteError::Storage(error.to_string()))?;
    if json.len() > 8_000_000 {
        return Err(RemoteError::Storage("远程资源过大".into()));
    }
    let path = format!("$HOME/.cliora/resources/{tool_id}/{kind}.json");
    let mut upload = if kind == "mcp" {
        materialize_remote_mcp_for(target, tool_id, os, value)?
    } else if kind == "skills" {
        materialize_adapter_skills_for(skill_adapter(tool_id)?, os, previous.as_ref(), value)?
    } else if kind == "agents" {
        materialize_remote_agents_for(tool_id, os, previous.as_ref(), value)?
    } else {
        prepare_upload(&[], &[])?
    };
    upload.files.push((path, json));
    apply_upload(target, &upload)?;
    let mut domains = vec![CacheDomain::resources(tool_id, kind)];
    if kind == "mcp" {
        // MCP config may share the native settings document (e.g. config.toml).
        domains.push(CacheDomain::tool_store(tool_id));
    }
    read_cache::invalidate_domains(&target.id, &domains);
    Ok(())
}

/// Upload one local Skills directory to the selected host.
pub fn import_skill_directory(
    target: &RemoteTarget,
    tool_id: &str,
    source: &str,
) -> Result<(), RemoteError> {
    let (name, description, documents) =
        crate::resources::skills::local_documents(source).map_err(RemoteError::Storage)?;
    let os = target_os(target)?;
    let mut value = load_raw_resource_store(target, tool_id, "skills", None)?;
    let mut entries = value
        .get("entries")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut stored = value
        .get("documents")
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    let root = adapter_skill_write_root_for(skill_adapter(tool_id)?, os)?;
    entries.retain(|entry| {
        entry.get("name").and_then(serde_json::Value::as_str) != Some(name.as_str())
    });
    let issues = documents
        .get("SKILL.md")
        .map(|text| crate::resources::skill_manifest::analyze(text, &name).issue_codes())
        .unwrap_or_default();
    for (path, text) in documents {
        stored.insert(
            format!("{root}/{name}/{path}"),
            serde_json::Value::String(text),
        );
    }
    entries.push(serde_json::json!({
        "name": name,
        "path": format!("{root}/{name}/SKILL.md"),
        "digest": null,
        "state": "external",
        "detail": description,
        "packageId": null,
        "source": "writable",
        "pluginName": null,
        "pluginEnabled": null,
        "issues": issues,
    }));
    value = serde_json::json!({ "entries": entries, "documents": stored });
    save_resource_store(target, tool_id, "skills", &value)
}

fn materialize_remote_mcp_for(
    target: &RemoteTarget,
    tool_id: &str,
    os: RemoteOs,
    value: &serde_json::Value,
) -> Result<PreparedUpload, RemoteError> {
    let registry = crate::adapters::Registry::builtins();
    let adapter = registry
        .get(tool_id)
        .ok_or_else(|| RemoteError::Storage("适配器未注册".into()))?;
    let path = mcp_seed_path_for(tool_id, os)
        .ok_or_else(|| RemoteError::Storage("适配器未声明远程 MCP 能力".into()))?;
    let response = agent_call(
        target,
        "fs.read_file",
        &serde_json::json!({
            "path": path,
            "allowMissing": true,
            "rejectSymlink": true,
        }),
        &[],
    )?;
    let meta: ReadFileResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程 MCP 配置读取响应无法解析".into()))?;
    let raw = if meta.missing {
        String::new()
    } else {
        String::from_utf8(response.binary)
            .map_err(|_| RemoteError::Storage("远程 MCP 配置不是有效 UTF-8".into()))?
    };
    check_remote_mcp_cwd(
        adapter.mcp_supports_cwd(),
        adapter.parse_remote_mcp(&raw).ok().as_ref(),
        value,
    )
    .map_err(RemoteError::Storage)?;
    let text = adapter
        .render_remote_mcp(&raw, value)
        .map_err(RemoteError::Storage)?;
    prepare_upload(&[], &[(path, text)])
}

/// Capability gate for remote MCP `cwd`, kept in this shared service so the
/// codecs stay format-only.
fn check_remote_mcp_cwd(
    supports_cwd: bool,
    on_disk: Option<&serde_json::Value>,
    value: &serde_json::Value,
) -> Result<(), String> {
    if supports_cwd {
        return Ok(());
    }
    let existing = |name: &str| {
        on_disk
            .and_then(|doc| doc.get("entries"))
            .and_then(serde_json::Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .find(|item| item.get("name").and_then(serde_json::Value::as_str) == Some(name))
            })
            .and_then(|item| item.get("cwd"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    for item in value
        .get("entries")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(name) = item.get("name").and_then(serde_json::Value::as_str) else {
            continue;
        };
        if matches!(
            item.get("transport").and_then(serde_json::Value::as_str),
            Some("http" | "sse")
        ) {
            continue;
        }
        let cwd = item
            .get("cwd")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        if !cwd.is_empty() && cwd != existing(name) {
            return Err(format!(
                "MCP「{name}」的工作目录（cwd）此 CLI 没有已确认的映射，未写入"
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
fn render_toml_mcp(config_text: &str, value: &serde_json::Value) -> Result<Vec<u8>, RemoteError> {
    crate::adapters::remote_resources::render_toml_mcp_table(config_text, value, "mcp_servers")
        .map_err(RemoteError::Storage)
}

fn valid_resource_token(value: &str, max: usize) -> bool {
    valid_text(value, max)
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))
}

fn empty_resource_store(kind: &str) -> serde_json::Value {
    match kind {
        "mcp" => serde_json::json!({"entries": [], "definitions": []}),
        "skills" => serde_json::json!({"entries": [], "documents": {}}),
        _ => serde_json::json!({}),
    }
}

fn resource_layout_for(tool_id: &str, os: RemoteOs) -> crate::adapters::RemoteResourceLayout {
    crate::adapters::Registry::builtins()
        .get(tool_id)
        .map(|a| a.remote_resource_layout_for(os))
        .unwrap_or_default()
}

fn mcp_seed_path_for(tool_id: &str, os: RemoteOs) -> Option<String> {
    let adapter = crate::adapters::Registry::builtins().get(tool_id)?;
    let anchor = anchor_for_resource(adapter, os);
    adapter
        .remote_resource_layout_for(os)
        .mcp
        .filter(|layout| safe_home_relative(layout.relative))
        .map(|layout| anchor.join(layout.relative))
}

fn reconcile_mcp_store_for(
    tool_id: &str,
    os: RemoteOs,
    stored: &serde_json::Value,
    config_text: &str,
) -> serde_json::Value {
    let Some(seed) = mcp_seed_path_for(tool_id, os) else {
        return empty_resource_store("mcp");
    };
    let native = match mcp_store_from_config_text(tool_id, config_text) {
        Ok(native) => native,
        Err(error) => {
            let entries = stored
                .get("entries")
                .cloned()
                .unwrap_or_else(|| serde_json::json!([]));
            let definitions = stored
                .get("definitions")
                .cloned()
                .unwrap_or_else(|| serde_json::json!([]));
            return serde_json::json!({
                "entries": entries,
                "definitions": definitions,
                "stale": true,
                "issues": [{
                    "kind": "mcp_parse",
                    "path": seed,
                    "message": error,
                }],
            });
        }
    };
    let native_entries = native
        .get("entries")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let names: HashSet<String> = native_entries
        .iter()
        .filter_map(|entry| {
            entry
                .get("name")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        })
        .collect();
    let definitions: Vec<serde_json::Value> = stored
        .get("definitions")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| {
            item.get("name")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|name| names.contains(name))
        })
        .cloned()
        .collect();
    let stored_entries = stored.get("entries").and_then(serde_json::Value::as_array);
    let entries: Vec<serde_json::Value> = native_entries
        .into_iter()
        .map(|mut entry| {
            let name = entry
                .get("name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_owned();
            let marked = stored_entries.and_then(|items| {
                items.iter().find(|item| {
                    item.get("name").and_then(serde_json::Value::as_str) == Some(name.as_str())
                })
            });
            let in_library = marked
                .and_then(|item| item.get("inLibrary"))
                .and_then(serde_json::Value::as_bool)
                == Some(true)
                || definitions.iter().any(|item| {
                    item.get("name").and_then(serde_json::Value::as_str) == Some(name.as_str())
                        && item
                            .get("inLibrary")
                            .and_then(serde_json::Value::as_bool)
                            != Some(false)
                });
            if let Some(object) = entry.as_object_mut() {
                object.insert("inLibrary".into(), serde_json::json!(in_library));
            }
            entry
        })
        .collect();
    serde_json::json!({ "entries": entries, "definitions": definitions, "issues": [] })
}

fn mcp_store_from_config_text(
    tool_id: &str,
    config_text: &str,
) -> Result<serde_json::Value, String> {
    let adapter = crate::adapters::Registry::builtins()
        .get(tool_id)
        .ok_or_else(|| "适配器未注册".to_owned())?;
    adapter.parse_remote_mcp(config_text)
}

fn skill_store_from_files_for(
    tool_id: &str,
    os: RemoteOs,
    files: &[(usize, String, String)],
) -> serde_json::Value {
    let Ok(adapter) = skill_adapter(tool_id) else {
        return empty_resource_store("skills");
    };
    let mut located = Vec::new();
    let mut contents = BTreeMap::new();
    for (index, path, text) in files.iter().take(128) {
        located.push((*index, path.clone()));
        contents.insert(path.clone(), text.clone());
    }
    assemble_adapter_skill_store_for(adapter, os, &located, &contents)
}

struct PreparedUpload {
    removes: Vec<String>,
    files: Vec<(String, Vec<u8>)>,
}

fn prepare_upload(
    removes: &[String],
    files: &[(String, Vec<u8>)],
) -> Result<PreparedUpload, RemoteError> {
    Ok(PreparedUpload {
        removes: removes.to_vec(),
        files: files.to_vec(),
    })
}

fn apply_upload(target: &RemoteTarget, upload: &PreparedUpload) -> Result<(), RemoteError> {
    transactions::commit(target, &upload.removes, &upload.files)
}

fn adapter_skill_write_root_for(
    adapter: &dyn CliAdapter,
    os: RemoteOs,
) -> Result<String, RemoteError> {
    validate_remote_skills_for(adapter, os)?;
    let relative = adapter
        .remote_resource_layout_for(os)
        .skill_root
        .ok_or_else(|| RemoteError::Storage("此适配器未声明远程 Skills 写入能力".into()))?;
    Ok(anchor_for_resource(adapter, os).join(relative))
}

fn reconcile_skill_metadata_for(
    tool_id: &str,
    os: RemoteOs,
    stored: Option<&serde_json::Value>,
    mut live: serde_json::Value,
) -> serde_json::Value {
    let Ok(adapter) = skill_adapter(tool_id) else {
        return live;
    };
    let previous = stored
        .and_then(|value| value.get("entries"))
        .and_then(serde_json::Value::as_array);
    if let Some(entries) = live
        .get_mut("entries")
        .and_then(serde_json::Value::as_array_mut)
    {
        for entry in entries {
            let path = entry
                .get("path")
                .and_then(serde_json::Value::as_str)
                .and_then(|path| adapter_skill_document_path_for(adapter, os, path).ok())
                .map(|value| value.0);
            let prior = previous.into_iter().flatten().find(|old| {
                old.get("path")
                    .and_then(serde_json::Value::as_str)
                    .and_then(|path| adapter_skill_document_path_for(adapter, os, path).ok())
                    .map(|value| value.0)
                    == path
            });
            if let (Some(prior), Some(object)) = (prior, entry.as_object_mut()) {
                for key in ["packageId", "inLibrary", "digest"] {
                    if let Some(value) = prior.get(key) {
                        object.insert(key.into(), value.clone());
                    }
                }
            }
        }
    }
    live
}

fn adapter_skill_document_path_for(
    adapter: &dyn CliAdapter,
    os: RemoteOs,
    path: &str,
) -> Result<(String, bool), RemoteError> {
    validate_remote_skills_for(adapter, os)?;
    let anchor = anchor_for_resource(adapter, os);
    let prefix = anchor.prefix();
    let roots = adapter_skill_roots_for(adapter, os);
    let normalized = path.replace('\\', "/");
    let found = roots
        .iter()
        .filter_map(|root| {
            let marker = format!("/{}/", root.relative);
            let relative = if normalized.starts_with('/')
                || normalized.starts_with('$')
                || is_windows_drive_path(&normalized)
            {
                normalized
                    .split_once(&marker)
                    .map(|(_, relative)| relative)
            } else {
                normalized.strip_prefix(&format!("{}/", root.relative))
            };
            relative.map(|relative| (root, relative))
        })
        .max_by_key(|(root, _)| root.relative.len());
    let (root, relative) = if let Some((root, relative)) = found {
        (format!("{prefix}/{}", root.relative), relative)
    } else {
        if normalized.starts_with('/')
            || normalized.starts_with('$')
            || is_windows_drive_path(&normalized)
        {
            return Err(RemoteError::InvalidPath);
        }
        (adapter_skill_write_root_for(adapter, os)?, normalized.as_str())
    };
    if !relative_allowed(relative) {
        return Err(RemoteError::InvalidPath);
    }
    let destination = format!("{root}/{relative}");
    let read_only = roots
        .iter()
        .filter(|root| destination.starts_with(&format!("{prefix}/{}/", root.relative)))
        .max_by_key(|root| root.relative.len())
        .map(|root| root.read_only)
        .ok_or(RemoteError::InvalidPath)?;
    Ok((destination, read_only))
}

fn canonical_skill_documents_for<'a>(
    adapter: &dyn CliAdapter,
    os: RemoteOs,
    value: &'a serde_json::Value,
) -> Result<BTreeMap<String, (bool, &'a str)>, RemoteError> {
    let documents = value
        .get("documents")
        .and_then(serde_json::Value::as_object)
        .ok_or_else(|| RemoteError::Storage("Skills 文档格式无效".into()))?;
    let mut canonical = BTreeMap::new();
    for (path, body) in documents {
        let text = body.as_str().ok_or(RemoteError::InvalidPath)?;
        if text.len() > 1_000_000 {
            return Err(RemoteError::InvalidPath);
        }
        let (destination, read_only) = adapter_skill_document_path_for(adapter, os, path)?;
        if let Some(previous) = canonical.insert(destination, (read_only, text)) {
            if previous != (read_only, text) {
                return Err(RemoteError::Storage(
                    "同一 Skills 文件的路径别名内容冲突".into(),
                ));
            }
        }
    }
    Ok(canonical)
}

fn materialize_adapter_skills_for(
    adapter: &dyn CliAdapter,
    os: RemoteOs,
    previous: Option<&serde_json::Value>,
    value: &serde_json::Value,
) -> Result<PreparedUpload, RemoteError> {
    validate_remote_skills_for(adapter, os)?;
    let documents = canonical_skill_documents_for(adapter, os, value)?;
    let old = previous
        .map(|value| canonical_skill_documents_for(adapter, os, value))
        .transpose()?
        .unwrap_or_default();
    let mut upload = prepare_upload(&[], &[])?;
    for (path, (read_only, _)) in &old {
        if !documents.contains_key(path) {
            if *read_only {
                return Err(RemoteError::Storage("只读 Skills 目录不能删除".into()));
            }
            upload.removes.push(path.clone());
        }
    }
    for (destination, (read_only, text)) in documents {
        if read_only {
            if old.get(&destination) != Some(&(true, text)) {
                return Err(RemoteError::Storage("只读 Skills 目录不能修改".into()));
            }
        } else {
            upload.files.push((destination, text.as_bytes().to_vec()));
        }
    }
    Ok(upload)
}

fn materialize_remote_agents_for(
    tool_id: &str,
    os: RemoteOs,
    previous: Option<&serde_json::Value>,
    value: &serde_json::Value,
) -> Result<PreparedUpload, RemoteError> {
    let snapshot = value.get("snapshot").unwrap_or(value);
    let entries = snapshot
        .get("entries")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let previous_entries = previous
        .and_then(|item| item.get("snapshot").or(Some(item)))
        .and_then(|item| item.get("entries"))
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let scope = snapshot
        .pointer("/target/scope")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("global");
    let project = snapshot
        .pointer("/target/projectPath")
        .and_then(serde_json::Value::as_str);
    let root = remote_agent_root_for(tool_id, os, scope, project).ok_or(RemoteError::InvalidPath)?;
    let disabled = remote_disabled_agent_root(&root);
    let mut removes = Vec::new();
    for old in &previous_entries {
        if old.get("readOnly").and_then(serde_json::Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(path) = old
            .get("path")
            .and_then(serde_json::Value::as_str)
            .and_then(|path| {
                canonical_agent_path(path, &root)
                    .or_else(|| canonical_agent_path(path, &disabled))
            })
        {
            removes.push(path);
        }
    }
    let mut files = Vec::new();
    for entry in entries {
        if entry.get("readOnly").and_then(serde_json::Value::as_bool) == Some(true) {
            if !previous_entries.contains(&entry) {
                return Err(RemoteError::Storage("只读 Agent 定义不能修改".into()));
            }
            continue;
        }
        let Some(content) = entry.get("content").and_then(serde_json::Value::as_str) else {
            continue;
        };
        if content.len() > 256 * 1024 {
            return Err(RemoteError::InvalidPath);
        }
        let name = entry
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        if !valid_agent_name(name) {
            return Err(RemoteError::InvalidPath);
        }
        let extension = resource_layout_for(tool_id, os)
            .agent_extension
            .ok_or_else(|| RemoteError::Storage("此适配器未声明远程 Agent 格式".into()))?;
        let enabled = entry
            .get("enabled")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true);
        let destination = if enabled { &root } else { &disabled };
        let agent_adapter = crate::adapters::Registry::builtins()
            .get(tool_id)
            .and_then(|adapter| adapter.agents());
        let dir_named =
            agent_adapter.is_some_and(|adapter| adapter.directory_name_matches_definition());
        let generated = remote_agent_target_path(agent_adapter, destination, name, extension)?;
        let path = if dir_named {
            generated
        } else {
            entry
                .get("path")
                .and_then(serde_json::Value::as_str)
                .and_then(|path| canonical_agent_path(path, destination))
                .unwrap_or(generated)
        };
        files.push((path, content.as_bytes().to_vec()));
    }
    prepare_upload(&removes, &files)
}

fn remote_agent_target_path(
    agent_adapter: Option<&dyn crate::adapters::agents::AgentAdapter>,
    destination: &str,
    name: &str,
    extension: &str,
) -> Result<String, RemoteError> {
    if let Some(adapter) =
        agent_adapter.filter(|adapter| adapter.directory_name_matches_definition())
    {
        let probe_root = Path::new("/cliora-root");
        let built = adapter
            .writable_definition(probe_root, name)
            .map_err(RemoteError::Storage)?;
        let mut relative = built
            .strip_prefix(probe_root)
            .map_err(|_| RemoteError::InvalidPath)?;
        if let Some(dir) = adapter.definition_dirs().first() {
            if let Ok(stripped) = relative.strip_prefix(dir) {
                relative = stripped;
            }
        }
        let suffix = relative.to_string_lossy().replace('\\', "/");
        if suffix.is_empty() || suffix.starts_with('/') || suffix.contains("..") {
            return Err(RemoteError::InvalidPath);
        }
        return Ok(join_remote_path(destination, &suffix));
    }
    Ok(join_remote_path(destination, &format!("{name}.{extension}")))
}

fn valid_agent_name(name: &str) -> bool {
    valid_text(name, 120)
        && name != "."
        && name != ".."
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn remote_agent_root_for(
    tool_id: &str,
    os: RemoteOs,
    scope: &str,
    project: Option<&str>,
) -> Option<String> {
    let adapter = crate::adapters::Registry::builtins().get(tool_id)?;
    let dir = adapter.remote_resource_layout_for(os).agent_root?;
    if !safe_home_relative(dir) {
        return None;
    }
    if scope == "project" {
        let project = project?.trim();
        if !valid_remote_project_path(project) {
            return None;
        }
        let relative =
            remote_project_agent_relative(tool_id).unwrap_or_else(|| dir.to_owned());
        if !safe_home_relative(&relative) {
            return None;
        }
        Some(join_remote_path(project, &relative))
    } else {
        Some(anchor_for_resource(adapter, os).join(dir))
    }
}

fn remote_project_agent_relative(tool_id: &str) -> Option<String> {
    let adapter = crate::adapters::Registry::builtins().get(tool_id)?.agents()?;
    let probe_project = Path::new("/cliora-project");
    let root = adapter
        .root(
            crate::native::adapter::Scope::Project,
            Path::new("/cliora-home"),
            Some(probe_project),
        )
        .ok()?;
    let rel_root = root.strip_prefix(probe_project).ok()?;
    let dir = adapter.definition_dirs().first().copied().unwrap_or("agents");
    let full = rel_root.join(dir);
    let text = full.to_string_lossy().replace('\\', "/");
    (!text.is_empty()).then_some(text)
}

fn remote_disabled_agent_root(root: &str) -> String {
    let trimmed = root.trim_end_matches(['/', '\\']);
    let parent = trimmed
        .strip_suffix("/agents")
        .or_else(|| trimmed.strip_suffix("\\agents"))
        .unwrap_or(trimmed);
    let base = if parent.is_empty() && root.starts_with('/') {
        "/".to_owned()
    } else if parent.len() == 2
        && parent.as_bytes()[0].is_ascii_alphabetic()
        && parent.as_bytes()[1] == b':'
    {
        format!("{parent}\\")
    } else {
        parent.to_owned()
    };
    join_remote_path(&base, ".cliora-disabled-agents/agents")
}

fn canonical_agent_path(path: &str, root: &str) -> Option<String> {
    let normalized = path.replace('\\', "/");
    let normalized_root = root.replace('\\', "/");
    let canonicalize = |candidate: String| -> Option<String> {
        let (formatted, canonical_root) = if is_windows_drive_path(root) {
            (
                candidate.replace('/', "\\"),
                normalized_root.replace('/', "\\"),
            )
        } else {
            (candidate, normalized_root.clone())
        };
        (remote_agent_path_allowed(&formatted, &canonical_root)
            && valid_remote_path(&formatted, 4096))
        .then_some(formatted)
    };
    if remote_agent_path_allowed(&normalized, &normalized_root) {
        return canonicalize(normalized);
    }
    let (_, relative_root) = split_anchor_prefix(&normalized_root)?;
    let (_, suffix) = normalized.split_once(&format!("/{relative_root}/"))?;
    let candidate = format!("{normalized_root}/{suffix}");
    if remote_agent_path_allowed(&candidate, &normalized_root) {
        canonicalize(candidate)
    } else {
        None
    }
}

fn remote_agent_path_allowed(path: &str, root: &str) -> bool {
    valid_text(path, 4096)
        && (path == root
            || path.starts_with(&format!("{root}/"))
            || path.starts_with(&format!("{root}\\")))
        && !path.contains("..")
        && !path.contains('\0')
}

// ---------------------------------------------------------------------------
// Remote Native Documents & Tool Stores (Single-RPC Bundle Reads)
// ---------------------------------------------------------------------------

struct ResolvedNativeDocument {
    role: &'static str,
    path: String,
    format: &'static str,
}

fn relative_allowed(relative: &str) -> bool {
    valid_remote_relative(relative)
}

fn resolved_native_documents_for(
    tool_id: &str,
    os: RemoteOs,
    scope: &str,
    project: Option<&str>,
) -> Result<Vec<ResolvedNativeDocument>, RemoteError> {
    let Some(adapter) = crate::adapters::Registry::builtins().get(tool_id) else {
        return Ok(Vec::new());
    };
    let anchor = adapter.remote_native_anchor_for(os);
    let mut documents = Vec::new();
    let mut seen = HashSet::new();
    for document in adapter.remote_native_documents_for(os) {
        if document.scope != scope {
            continue;
        }
        if !matches!(document.format, "json" | "jsonc" | "toml" | "yaml")
            || !relative_allowed(document.relative)
            || !document
                .role
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        {
            return Err(RemoteError::InvalidPath);
        }
        if !seen.insert(document.role) {
            return Err(RemoteError::InvalidPath);
        }
        let path = if scope == "global" {
            anchor.join(document.relative)
        } else if scope == "project" {
            let project = project.unwrap_or("").trim();
            if !valid_remote_project_path(project) {
                return Err(RemoteError::InvalidPath);
            }
            join_remote_path(project, document.relative)
        } else {
            return Err(RemoteError::InvalidPath);
        };
        documents.push(ResolvedNativeDocument {
            role: document.role,
            path,
            format: document.format,
        });
    }
    Ok(documents)
}

/// TOML settings documents stay the seed for remote plugin readers.
fn native_config_path_for(tool_id: &str, os: RemoteOs) -> Option<String> {
    resolved_native_documents_for(tool_id, os, "global", None)
        .ok()?
        .into_iter()
        .find(|document| document.role == "settings" && document.format == "toml")
        .map(|document| document.path)
}

pub fn read_scope_native(
    target: &RemoteTarget,
    tool_id: &str,
    scope: &str,
    project: Option<&str>,
) -> Result<BTreeMap<String, String>, RemoteError> {
    let key = format!("read_scope_native:{:?}", (tool_id, scope, project));
    let owned = target.clone();
    let tool_id_owned = tool_id.to_owned();
    let scope_owned = scope.to_owned();
    let project_owned = project.map(str::to_owned);
    read_cache::read_in_domain(
        target,
        CacheDomain::tool_store(tool_id),
        &key,
        false,
        move || {
            read_scope_native_uncached(
                &owned,
                &tool_id_owned,
                &scope_owned,
                project_owned.as_deref(),
            )
        },
    )
}

fn read_scope_native_uncached(
    target: &RemoteTarget,
    tool_id: &str,
    scope: &str,
    project: Option<&str>,
) -> Result<BTreeMap<String, String>, RemoteError> {
    let os = target_os(target)?;
    let documents = resolved_native_documents_for(tool_id, os, scope, project)?;
    if documents.is_empty() {
        return Ok(BTreeMap::new());
    }
    let file_reqs: Vec<serde_json::Value> = documents
        .iter()
        .map(|doc| {
            serde_json::json!({
                "key": doc.role,
                "path": doc.path,
                "rejectSymlink": true,
                "checkAncestors": false,
            })
        })
        .collect();
    let response = agent_call(
        target,
        "fs.bundle_read",
        &serde_json::json!({
            "consistent": false,
            "files": file_reqs,
            "scans": [],
        }),
        &[],
    )?;
    let parsed: BundleReadResponse = serde_json::from_value(response.meta).map_err(|_| {
        RemoteError::Transport {
            stage: "remote_config",
            detail: "远程原生配置响应无法解析".into(),
        }
    })?;
    decode_native_documents(&documents, &parsed.files, &response.binary, "")
}

fn decode_native_documents(
    documents: &[ResolvedNativeDocument],
    entries: &[BundleFileEntry],
    binary: &[u8],
    key_prefix: &str,
) -> Result<BTreeMap<String, String>, RemoteError> {
    let mut files = BTreeMap::new();
    for document in documents {
        let lookup = format!("{key_prefix}{}", document.role);
        let entry = entries.iter().find(|item| item.key == lookup);
        let Some(entry) = entry else {
            transactions::observe(&document.path, None);
            continue;
        };
        let bytes = bundle_slice(entry, binary)?;
        transactions::observe(&document.path, bytes);
        if let Some(bytes) = bytes {
            let mut text = String::from_utf8(bytes.to_vec()).map_err(|_| {
                RemoteError::Transport {
                    stage: "remote_config",
                    detail: "远程原生配置不是 UTF-8".into(),
                }
            })?;
            if text.is_empty() && matches!(document.format, "json" | "jsonc") {
                text = "{}".into();
            }
            files.insert(document.role.to_owned(), text);
        }
    }
    Ok(files)
}

fn prepare_scope_native_for(
    tool_id: &str,
    os: RemoteOs,
    scope: &str,
    project: Option<&str>,
    files: &BTreeMap<String, String>,
) -> Result<PreparedUpload, RemoteError> {
    let documents = resolved_native_documents_for(tool_id, os, scope, project)?;
    let mut payload = Vec::new();
    if files
        .keys()
        .any(|role| !documents.iter().any(|document| document.role == role))
    {
        return Err(RemoteError::Storage(
            "适配器未声明此远程原生文档；没有写入任何文件".into(),
        ));
    }
    for document in documents {
        let Some(text) = files.get(document.role) else {
            continue;
        };
        if text.len() > 1_000_000 {
            return Err(RemoteError::Storage("远程原生配置过大".into()));
        }
        payload.push((document.path, text.as_bytes().to_vec()));
    }
    prepare_upload(&[], &payload)
}

pub fn write_scope_native(
    target: &RemoteTarget,
    tool_id: &str,
    scope: &str,
    project: Option<&str>,
    files: &BTreeMap<String, String>,
) -> Result<(), RemoteError> {
    let os = target_os(target)?;
    apply_upload(
        target,
        &prepare_scope_native_for(tool_id, os, scope, project, files)?,
    )?;
    read_cache::invalidate_domains(
        &target.id,
        &[
            CacheDomain::tool_store(tool_id),
            CacheDomain::resources(tool_id, "mcp"),
        ],
    );
    Ok(())
}

fn remote_store_path(tool_id: &str) -> Result<String, RemoteError> {
    if !valid_resource_token(tool_id, 120) {
        return Err(RemoteError::InvalidPath);
    }
    Ok(format!("$HOME/.cliora/registered-tools/{tool_id}.json"))
}

pub fn load_tool_store(
    target: &RemoteTarget,
    tool_id: &str,
) -> Result<RemoteToolStore, RemoteError> {
    let key = format!("load_tool_store:{:?}", (tool_id,));
    let owned = target.clone();
    let tool_id_owned = tool_id.to_owned();
    read_cache::read_in_domain(
        target,
        CacheDomain::tool_store(tool_id),
        &key,
        false,
        move || load_scoped_tool_store_bundle(&owned, &tool_id_owned, "global", None),
    )
}

pub fn load_scoped_tool_store(
    target: &RemoteTarget,
    tool_id: &str,
    scope: &str,
    project: Option<&str>,
) -> Result<RemoteToolStore, RemoteError> {
    let key = format!("load_scoped_tool_store:{:?}", (tool_id, scope, project));
    let owned = target.clone();
    let tool_id_owned = tool_id.to_owned();
    let scope_owned = scope.to_owned();
    let project_owned = project.map(str::to_owned);
    read_cache::read_in_domain(
        target,
        CacheDomain::tool_store(tool_id),
        &key,
        false,
        move || {
            load_scoped_tool_store_bundle(
                &owned,
                &tool_id_owned,
                &scope_owned,
                project_owned.as_deref(),
            )
        },
    )
}

/// Single `fs.bundle_read` RPC replacing the former 2-3 serial SSH calls for
/// `load_tool_store` / `load_scoped_tool_store`.
fn load_scoped_tool_store_bundle(
    target: &RemoteTarget,
    tool_id: &str,
    scope: &str,
    project: Option<&str>,
) -> Result<RemoteToolStore, RemoteError> {
    let store_path = remote_store_path(tool_id)?;
    let os = target_os(target)?;
    let global_docs = resolved_native_documents_for(tool_id, os, "global", None)?;
    let project_docs = if scope == "project" {
        resolved_native_documents_for(tool_id, os, "project", project)?
    } else {
        Vec::new()
    };

    let mut file_reqs = Vec::with_capacity(1 + global_docs.len() + project_docs.len());
    file_reqs.push(serde_json::json!({
        "key": "store",
        "path": store_path,
        "rejectSymlink": true,
        "checkAncestors": false,
    }));
    for doc in &global_docs {
        file_reqs.push(serde_json::json!({
            "key": format!("global:{}", doc.role),
            "path": doc.path,
            "rejectSymlink": true,
            "checkAncestors": false,
        }));
    }
    for doc in &project_docs {
        file_reqs.push(serde_json::json!({
            "key": format!("project:{}", doc.role),
            "path": doc.path,
            "rejectSymlink": true,
            "checkAncestors": false,
        }));
    }

    let response = agent_call(
        target,
        "fs.bundle_read",
        &serde_json::json!({
            "consistent": false,
            "files": file_reqs,
            "scans": [],
        }),
        &[],
    )?;
    let parsed: BundleReadResponse = serde_json::from_value(response.meta).map_err(|_| {
        RemoteError::Transport {
            stage: "remote_config",
            detail: "远程配置响应无法解析".into(),
        }
    })?;

    let store_entry = parsed.files.iter().find(|entry| entry.key == "store");
    let store_bytes = match store_entry {
        Some(entry) => bundle_slice(entry, &response.binary)?,
        None => None,
    };
    transactions::observe(&store_path, store_bytes);
    let mut store = match store_bytes {
        None | Some([]) => RemoteToolStore::default(),
        Some(bytes) => serde_json::from_slice(bytes).map_err(|_| RemoteError::Transport {
            stage: "remote_config",
            detail: "远程配置文件格式无效".into(),
        })?,
    };

    let global_native =
        decode_native_documents(&global_docs, &parsed.files, &response.binary, "global:")?;
    if !global_native.is_empty() {
        store.current_files = global_native;
    }
    if store.common.is_none() && !store.current_files.is_empty() {
        store.common = Some(RegisteredCommon {
            tool: tool_id.to_owned(),
            version: 0,
            revision: String::new(),
            files: store.current_files.clone(),
        });
    }
    if scope == "project" {
        store.current_files =
            decode_native_documents(&project_docs, &parsed.files, &response.binary, "project:")?;
    }
    Ok(store)
}

pub fn save_tool_store(
    target: &RemoteTarget,
    tool_id: &str,
    store: &RemoteToolStore,
) -> Result<(), RemoteError> {
    write_tool_store(target, tool_id, store, true)
}

fn write_tool_store(
    target: &RemoteTarget,
    tool_id: &str,
    store: &RemoteToolStore,
    write_native: bool,
) -> Result<(), RemoteError> {
    let path = remote_store_path(tool_id)?;
    let bytes = serde_json::to_vec_pretty(store).map_err(|error| RemoteError::Transport {
        stage: "remote_config",
        detail: error.to_string(),
    })?;
    let mut upload = if write_native {
        let os = target_os(target)?;
        prepare_scope_native_for(tool_id, os, "global", None, &store.current_files)?
    } else {
        prepare_upload(&[], &[])?
    };
    upload.files.push((path, bytes));
    apply_upload(target, &upload)?;
    let mut domains = vec![CacheDomain::tool_store(tool_id)];
    if write_native {
        domains.push(CacheDomain::resources(tool_id, "mcp"));
    }
    read_cache::invalidate_domains(&target.id, &domains);
    Ok(())
}

/// Project application writes the project files and keeps the global file in use.
pub fn save_scoped_tool_store(
    target: &RemoteTarget,
    tool_id: &str,
    store: &RemoteToolStore,
    scope: &str,
    project: Option<&str>,
) -> Result<(), RemoteError> {
    if scope == "project" {
        let os = target_os(target)?;
        let mut upload =
            prepare_scope_native_for(tool_id, os, "project", project, &store.current_files)?;
        let mut persisted = load_tool_store(target, tool_id)?;
        persisted.profiles = store.profiles.clone();
        persisted.common = store.common.clone();
        let bytes = serde_json::to_vec_pretty(&persisted)
            .map_err(|e| RemoteError::Storage(e.to_string()))?;
        upload.files.push((remote_store_path(tool_id)?, bytes));
        apply_upload(target, &upload)?;
        read_cache::invalidate_domains(
            &target.id,
            &[
                CacheDomain::tool_store(tool_id),
                CacheDomain::resources(tool_id, "mcp"),
            ],
        );
        return Ok(());
    }
    save_tool_store(target, tool_id, store)
}

pub fn delete_tool_profile(
    target: &RemoteTarget,
    tool_id: &str,
    profile_id: &str,
) -> Result<(), RemoteError> {
    let mut store = load_tool_store(target, tool_id)?;
    let before = store.profiles.len();
    store.profiles.retain(|profile| profile.id != profile_id);
    if store.profiles.len() == before {
        return Ok(());
    }
    write_tool_store(target, tool_id, &store, false)
}

// ---------------------------------------------------------------------------
// Remote Targets, Projects, Probes & CLI Execution
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTarget {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth_method: String,
    pub identity_file: Option<String>,
    pub ssh_config: Option<String>,
    pub default_path: Option<String>,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProject {
    pub id: String,
    pub target_id: String,
    pub name: String,
    pub path: String,
    pub preferred_tool: Option<String>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbe {
    pub target_id: String,
    pub stage: String,
    pub reachable: bool,
    pub identity: Option<String>,
    pub system: Option<String>,
    pub home: Option<String>,
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path_sep: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drives: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_version: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCliProbe {
    pub target_id: String,
    pub tool_id: String,
    pub executable: String,
    pub installed: bool,
    pub version: Option<String>,
    pub detail: Option<String>,
}

/// Probe a set of registered CLIs concurrently via one `cli.probe_batch` RPC.
/// Each CLI's executable name and extra search paths are resolved for the
/// remote host's actual OS (`RemoteOs`) through the adapter registry.
pub fn probe_clis(
    target: &RemoteTarget,
    tools: &[(String, String)],
) -> Result<Vec<RemoteCliProbe>, RemoteError> {
    let key = format!("probe_clis:{:?}", (tools,));
    let owned = target.clone();
    let tools_owned = tools.to_vec();
    read_cache::read_in_domain(target, CacheDomain::CliProbes, &key, false, move || {
        probe_clis_uncached(&owned, &tools_owned)
    })
}

pub fn probe_cli(target: &RemoteTarget, tool_id: &str) -> Result<RemoteCliProbe, RemoteError> {
    let adapter = crate::adapters::Registry::builtins()
        .get(tool_id)
        .ok_or_else(|| RemoteError::Storage("未注册的 CLI 不能探测".into()))?;
    let key = format!("probe_cli:{tool_id}");
    let owned = target.clone();
    let tool_id_owned = tool_id.to_owned();
    let fallback_exec = adapter.command().to_owned();
    read_cache::read_in_domain(target, CacheDomain::CliProbes, &key, false, move || {
        let probes = probe_clis_uncached(&owned, &[(tool_id_owned.clone(), fallback_exec.clone())])?;
        Ok(probes.into_iter().next().unwrap_or(RemoteCliProbe {
            target_id: owned.id.clone(),
            tool_id: tool_id_owned,
            executable: fallback_exec,
            installed: false,
            version: None,
            detail: Some("远程探测响应无法解析".into()),
        }))
    })
}

fn probe_clis_uncached(
    target: &RemoteTarget,
    tools: &[(String, String)],
) -> Result<Vec<RemoteCliProbe>, RemoteError> {
    validate_target(target)?;
    if tools.is_empty() {
        return Ok(Vec::new());
    }
    let os = target_os(target)?;
    let registry = crate::adapters::Registry::builtins();
    let mut specs = Vec::with_capacity(tools.len());
    let mut extra_dirs: Vec<String> = Vec::new();
    for (tool_id, fallback_exec) in tools {
        if !valid_text(tool_id, 120) || !valid_text(fallback_exec, 256) {
            return Err(RemoteError::InvalidPath);
        }
        let executable = registry
            .get(tool_id)
            .map(|adapter| adapter.remote_command(os).to_owned())
            .unwrap_or_else(|| fallback_exec.clone());
        if let Some(adapter) = registry.get(tool_id) {
            for dir in adapter.remote_extra_path_dirs(os) {
                if !extra_dirs.contains(&dir) {
                    extra_dirs.push(dir);
                }
            }
        }
        specs.push(serde_json::json!({
            "toolId": tool_id,
            "executable": executable,
            "versionArgs": ["--version"],
        }));
    }
    probe_specs(target, os, &specs, &extra_dirs)
}

pub(crate) fn probe_executables_with_extra(
    target: &RemoteTarget,
    tools: &[(String, String)],
    extra_dirs: &[String],
) -> Result<Vec<RemoteCliProbe>, RemoteError> {
    validate_target(target)?;
    if tools.is_empty() {
        return Ok(Vec::new());
    }
    let os = target_os(target)?;
    let specs: Vec<serde_json::Value> = tools
        .iter()
        .map(|(tool_id, executable)| {
            serde_json::json!({
                "toolId": tool_id,
                "executable": executable,
                "versionArgs": ["--version"],
            })
        })
        .collect();
    probe_specs(target, os, &specs, extra_dirs)
}

fn probe_specs(
    target: &RemoteTarget,
    os: RemoteOs,
    specs: &[serde_json::Value],
    extra_dirs: &[String],
) -> Result<Vec<RemoteCliProbe>, RemoteError> {
    let response = agent_call(
        target,
        "cli.probe_batch",
        &serde_json::json!({
            "tools": specs,
            "extraPathDirs": extra_dirs,
        }),
        &[],
    )?;
    let parsed: ProbeBatchResult = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程探测响应无法解析".into()))?;
    let registry = crate::adapters::Registry::builtins();
    let mut probes = Vec::with_capacity(parsed.probes.len());
    for item in parsed.probes {
        let raw = item
            .raw_version
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let version = raw.and_then(|value| match registry.get(&item.tool_id) {
            Some(adapter) => {
                crate::adapters::remote_version_from_output(adapter, os, &item.executable, value)
            }
            None => Some(value.to_owned()),
        });
        probes.push(RemoteCliProbe {
            target_id: target.id.clone(),
            tool_id: item.tool_id,
            executable: item.executable,
            installed: item.installed,
            version,
            detail: item.detail,
        });
    }
    Ok(probes)
}

/// Run an adapter-owned executable directly over `cli.exec_owned`, returning
/// an error on non-zero exit code (exit 127 maps to `dependency`).
pub fn exec_owned_program(
    target: &RemoteTarget,
    program: &str,
    args: &[&str],
) -> Result<RemoteCommandResult, RemoteError> {
    let result = exec_owned_program_raw(target, program, args)?;
    ensure_exec_success(result)
}

pub(crate) fn exec_owned_program_raw(
    target: &RemoteTarget,
    program: &str,
    args: &[&str],
) -> Result<RemoteCommandResult, RemoteError> {
    let response = agent_call(
        target,
        "cli.exec_owned",
        &serde_json::json!({
            "program": program,
            "args": args,
            "useUserPath": true,
        }),
        &[],
    )?;
    decode_exec_owned(target, response)
}

/// Run an adapter-owned shell command over `cli.exec_owned`, returning an error
/// on non-zero exit code.
pub fn exec_owned_shell(
    target: &RemoteTarget,
    command: &str,
    shell: Option<&str>,
) -> Result<RemoteCommandResult, RemoteError> {
    let result = exec_owned_shell_raw(target, command, shell)?;
    ensure_exec_success(result)
}

pub(crate) fn exec_owned_shell_raw(
    target: &RemoteTarget,
    command: &str,
    shell: Option<&str>,
) -> Result<RemoteCommandResult, RemoteError> {
    let mut params = serde_json::json!({
        "shellCommand": command,
        "useUserPath": true,
    });
    if let Some(shell) = shell {
        params["shell"] = serde_json::json!(shell);
    }
    let response = agent_call(target, "cli.exec_owned", &params, &[])?;
    decode_exec_owned(target, response)
}

fn decode_exec_owned(
    target: &RemoteTarget,
    response: agent_protocol::RpcResponse,
) -> Result<RemoteCommandResult, RemoteError> {
    let meta: ExecOwnedResult = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程命令响应无法解析".into()))?;
    let end = meta
        .stdout_len
        .checked_add(meta.stderr_len)
        .filter(|end| *end <= response.binary.len())
        .ok_or_else(|| RemoteError::Storage("远程命令输出长度无效".into()))?;
    let stdout = String::from_utf8_lossy(&response.binary[..meta.stdout_len]).into_owned();
    let stderr =
        String::from_utf8_lossy(&response.binary[meta.stdout_len..end]).into_owned();
    if meta.timed_out {
        let context = operations::current()
            .unwrap_or_else(|| operations::Context::local(operations::Kind::Read, SSH_COMMAND_DEADLINE));
        return Err(context.failure("timeout", "远程命令执行超时"));
    }
    Ok(RemoteCommandResult {
        target_id: target.id.clone(),
        exit_code: meta.exit_code,
        stdout,
        stderr,
    })
}

fn ensure_exec_success(result: RemoteCommandResult) -> Result<RemoteCommandResult, RemoteError> {
    if result.exit_code == 0 {
        return Ok(result);
    }
    let context = operations::current().unwrap_or_else(|| {
        operations::Context::local(operations::Kind::Read, SSH_COMMAND_DEADLINE)
    });
    let stage = if result.exit_code == 127 {
        "dependency"
    } else {
        classify_ssh_failure(&result.stderr, Some(result.exit_code))
    };
    let detail = if result.stderr.trim().is_empty() {
        result.stdout.trim()
    } else {
        result.stderr.trim()
    };
    Err(context.failure_with_exit(stage, detail, Some(result.exit_code)))
}

/// Check persistent terminal names in one agent `cli.exec_owned` call.
pub fn active_session_ids(
    target: &RemoteTarget,
    session_ids: &[String],
) -> Result<HashSet<String>, RemoteError> {
    validate_target(target)?;
    if session_ids.is_empty() {
        return Ok(HashSet::new());
    }
    for id in session_ids {
        if !valid_text(id, 256) || id.chars().any(|ch| ch.is_control()) {
            return Err(RemoteError::InvalidPath);
        }
    }
    let os = target_os(target)?;
    if os.is_windows() {
        return Ok(HashSet::new());
    }
    let mut script = String::from("set +e; ");
    for id in session_ids {
        script.push_str("printf '%s\\n' ");
        script.push_str(&shell_quote(&format!("__CLIORA_SESSION__{id}")));
        script.push_str("; if (command -v tmux >/dev/null 2>&1 && tmux has-session -t ");
        script.push_str(&shell_quote(id));
        script.push_str(" 2>/dev/null) || (command -v screen >/dev/null 2>&1 && screen -list | grep -Fq ");
        script.push_str(&shell_quote(&format!(".{id}")));
        script.push_str(" ); then printf '%s\\n' active; else printf '%s\\n' inactive; fi; ");
    }
    let result = exec_owned_shell(target, &script, Some("sh"))?;
    let mut active = HashSet::new();
    let mut lines = result.stdout.lines();
    for id in session_ids {
        let marker = lines.next().unwrap_or_default();
        let state = lines.next().unwrap_or_default();
        if marker == format!("__CLIORA_SESSION__{id}") && state == "active" {
            active.insert(id.clone());
        }
    }
    Ok(active)
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCommandResult {
    pub target_id: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Clone, Debug)]
pub enum RemoteError {
    Operation(Box<operations::Failure>),
    InvalidName,
    InvalidHost,
    InvalidUser,
    InvalidPath,
    NotFound,
    Disabled,
    Transport { stage: &'static str, detail: String },
    Storage(String),
}

impl std::error::Error for RemoteError {}
impl std::fmt::Display for RemoteError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Operation(failure) => failure.fmt(formatter),
            Self::Transport { stage, detail } => {
                let context = operations::current().unwrap_or_else(|| {
                    operations::Context::local(operations::Kind::Write, Duration::from_secs(40))
                });
                context.failure(stage, detail).fmt(formatter)
            }
            Self::InvalidName => write!(formatter, "远程目标名称不能为空"),
            Self::InvalidHost => write!(formatter, "远程主机地址无效"),
            Self::InvalidUser => write!(formatter, "远程用户无效"),
            Self::InvalidPath => write!(formatter, "远程路径无效"),
            Self::NotFound => write!(formatter, "远程目标不存在"),
            Self::Disabled => write!(formatter, "远程 SSH 功能尚未启用，请在设置中开启"),
            Self::Storage(detail) => write!(formatter, "{detail}"),
        }
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && !value.chars().any(|ch| ch == '\0' || ch.is_control())
}

pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(crate) const REMOTE_USER_PATH: &str = "export PATH=\"$HOME/.local/bin:$HOME/bin:$PATH\"";

pub(crate) const LINUX_TMUX_INSTALL: &str = "if ! command -v tmux >/dev/null 2>&1 && ! command -v screen >/dev/null 2>&1 && [ \"$(uname -s)\" = Linux ]; then if [ \"$(id -u)\" -eq 0 ]; then CLIORA_PRIV=; elif command -v sudo >/dev/null 2>&1; then CLIORA_PRIV='sudo -n'; else CLIORA_PRIV=:; fi; if command -v apt-get >/dev/null 2>&1; then $CLIORA_PRIV env DEBIAN_FRONTEND=noninteractive apt-get update -qq && $CLIORA_PRIV env DEBIAN_FRONTEND=noninteractive apt-get install -y tmux; elif command -v dnf >/dev/null 2>&1; then $CLIORA_PRIV dnf install -y tmux; elif command -v yum >/dev/null 2>&1; then $CLIORA_PRIV yum install -y tmux; elif command -v pacman >/dev/null 2>&1; then $CLIORA_PRIV pacman -Sy --noconfirm tmux; elif command -v apk >/dev/null 2>&1; then $CLIORA_PRIV apk add --no-cache tmux; elif command -v zypper >/dev/null 2>&1; then $CLIORA_PRIV zypper --non-interactive install tmux; fi; hash -r 2>/dev/null || true; fi";

pub(crate) fn with_remote_user_path(command: &str) -> String {
    format!("{REMOTE_USER_PATH}; {command}")
}

#[cfg(test)]
pub(crate) fn with_linux_session_prep(command: &str) -> String {
    format!("{LINUX_TMUX_INSTALL}; {REMOTE_USER_PATH}; {command}")
}

fn hide_console_window(command: &mut Command) {
    #[cfg(not(windows))]
    let _ = command;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

pub fn quote_command_arg(value: &str) -> String {
    shell_quote(value)
}

/// Shared OpenSSH connection arguments used by interactive terminal PTY,
/// ACP stdio, and Twiglane bridges (R6).
pub fn connection_args(target: &RemoteTarget) -> Vec<String> {
    connection_args_with_pool(target, true, true)
}

pub(crate) fn workbench_connection_args(target: &RemoteTarget) -> Vec<String> {
    connection_args_with_pool(target, false, true)
}

fn connection_args_with_pool(target: &RemoteTarget, pool: bool, app_proxy: bool) -> Vec<String> {
    let mut args = vec![
        "-o".into(),
        "StrictHostKeyChecking=yes".into(),
        "-o".into(),
        "ConnectionAttempts=1".into(),
        "-o".into(),
        "ConnectTimeout=12".into(),
        "-o".into(),
        "ServerAliveInterval=15".into(),
        "-o".into(),
        "ServerAliveCountMax=4".into(),
        "-o".into(),
        "IPQoS=none".into(),
        "-o".into(),
        format!("Port={}", target.port),
    ];
    if target.auth_method == "password" {
        args.extend([
            "-o".into(),
            "BatchMode=no".into(),
            "-o".into(),
            "PreferredAuthentications=password".into(),
            "-o".into(),
            "PubkeyAuthentication=no".into(),
            "-o".into(),
            "GSSAPIAuthentication=no".into(),
        ]);
    } else {
        args.extend([
            "-o".into(),
            "GSSAPIAuthentication=no".into(),
            "-o".into(),
            "PreferredAuthentications=publickey".into(),
        ]);
        if let Some(identity_file) = target
            .identity_file
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            args.extend([
                "-o".into(),
                "IdentitiesOnly=yes".into(),
                "-i".into(),
                identity_file.into(),
            ]);
        }
    }
    if let Some(config) = target.ssh_config.as_deref() {
        args.extend(["-F".into(), config.into()]);
    }
    let socket = control_path(target);
    if let Some(path) = socket {
        args.extend([
            "-o".into(),
            if pool { "ControlMaster=auto" } else { "ControlMaster=no" }.into(),
            "-o".into(),
            if pool { "ControlPersist=60" } else { "ControlPersist=no" }.into(),
            "-o".into(),
            format!("ControlPath={path}"),
        ]);
    } else if !pool || cfg!(not(windows)) {
        args.extend([
            "-o".into(),
            "ControlMaster=no".into(),
            "-o".into(),
            "ControlPath=none".into(),
        ]);
        if !pool {
            args.extend(["-o".into(), "ControlPersist=no".into()]);
        }
    }
    if app_proxy {
        if let Some(option) = proxy::ssh_option(target) {
            args.extend(["-o".into(), option]);
        }
    }
    args.push(format!("{}@{}", target.user, target.host));
    args
}

#[cfg(windows)]
fn control_path(_target: &RemoteTarget) -> Option<String> {
    None
}

#[cfg(not(windows))]
fn control_socket_path(root: &Path, target: &RemoteTarget) -> Option<String> {
    let identity = serde_json::to_vec(&(
        &target.user,
        &target.host,
        target.port,
        &target.auth_method,
        &target.ssh_config,
        &target.identity_file,
    ))
    .ok()?;
    let digest = format!("{:x}", Sha256::digest(identity));
    let path = root.join(format!("ctl-{}", &digest[..32]));
    let path = path.to_str()?;
    if path.len() > 80 {
        return None;
    }
    Some(path.replace('%', "%%"))
}

#[cfg(not(windows))]
fn control_path(target: &RemoteTarget) -> Option<String> {
    let root = dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("cliora")
        .join("ssh");
    let path = control_socket_path(&root, target)?;
    std::fs::create_dir_all(&root).ok()?;
    let metadata = std::fs::symlink_metadata(&root).ok()?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).ok()?;
    }
    Some(path)
}

fn classify_ssh_failure(stderr: &str, exit_code: Option<i32>) -> &'static str {
    let detail = stderr.to_ascii_lowercase();
    let remote_exit = matches!(exit_code, Some(1..=254));
    if detail.trim_start().starts_with("usage: sftp ")
        || detail.trim_start().starts_with("usage: ssh ")
    {
        "client_arguments"
    } else if detail.contains("remote host identification has changed")
        || detail.contains("host key verification failed")
        || detail.contains("no matching host key")
    {
        "host_key"
    } else if !remote_exit
        && !detail.contains("__cliora_remote_started__")
        && (detail.contains("permission denied")
            || detail.contains("could not authenticate")
            || detail.contains("too many authentication failures"))
    {
        "authentication"
    } else if detail.contains("cliora:directory-missing") {
        "directory_missing"
    } else if detail.contains("cliora:directory-type") {
        "directory_type"
    } else if detail.contains("cliora:directory-access") {
        "directory_access"
    } else if detail.contains("cliora:remote-path-failed") {
        "remote_path"
    } else if detail.contains("permission denied") || detail.contains("operation not permitted") {
        "permission"
    } else if exit_code == Some(127) || detail.contains("cliora:missing-") {
        "dependency"
    } else if remote_exit {
        "remote_command"
    } else {
        "connect"
    }
}

pub fn validate_target(target: &RemoteTarget) -> Result<(), RemoteError> {
    if !valid_text(&target.name, 120) {
        return Err(RemoteError::InvalidName);
    }
    if !valid_text(&target.host, 253)
        || target
            .host
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '/' | '\\'))
    {
        return Err(RemoteError::InvalidHost);
    }
    if !valid_text(&target.user, 64)
        || target
            .user
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '/' | '\\' | '@'))
    {
        return Err(RemoteError::InvalidUser);
    }
    if !matches!(target.auth_method.as_str(), "key" | "password") {
        return Err(RemoteError::InvalidPath);
    }
    for path in [
        target.identity_file.as_deref(),
        target.ssh_config.as_deref(),
        target.default_path.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !valid_text(path, 4096) {
            return Err(RemoteError::InvalidPath);
        }
    }
    Ok(())
}

const TARGET_COLUMNS: &str = "id,name,host,port,user_name,auth_method,identity_file,ssh_config,default_path,enabled,created_at,updated_at";

fn target_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RemoteTarget> {
    Ok(RemoteTarget {
        id: row.get(0)?,
        name: row.get(1)?,
        host: row.get(2)?,
        port: row.get::<_, i64>(3)?.try_into().unwrap_or(22),
        user: row.get(4)?,
        auth_method: row.get(5)?,
        identity_file: row.get(6)?,
        ssh_config: row.get(7)?,
        default_path: row.get(8)?,
        enabled: row.get::<_, i64>(9)? != 0,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn lookup_target(
    conn: &rusqlite::Connection,
    id: &str,
) -> rusqlite::Result<Option<RemoteTarget>> {
    conn.query_row(
        &format!("SELECT {TARGET_COLUMNS} FROM remote_targets WHERE id=?1"),
        [id],
        target_row,
    )
    .optional()
}

pub fn list_targets(db: &Database) -> Result<Vec<RemoteTarget>, RemoteError> {
    db.with_read_connection(|conn| {
        let mut statement = conn
            .prepare(&format!(
                "SELECT {TARGET_COLUMNS} FROM remote_targets ORDER BY name COLLATE NOCASE,id"
            ))
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], target_row)
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    })
    .map_err(RemoteError::Storage)
}

pub fn target(db: &Database, id: &str) -> Result<RemoteTarget, RemoteError> {
    db.with_read_connection(|conn| lookup_target(conn, id).map_err(|e| e.to_string()))
        .map_err(RemoteError::Storage)?
        .ok_or(RemoteError::NotFound)
}

// ---------------------------------------------------------------------------
// Remote Library & Rules (Single-RPC Bundle Reads & Domain Invalidation)
// ---------------------------------------------------------------------------

fn library_json(
    target: &RemoteTarget,
) -> Result<Vec<crate::library::LibraryItem>, RemoteError> {
    let owned = target.clone();
    read_cache::read_in_domain(
        target,
        CacheDomain::LibraryAndRules,
        "library_json",
        false,
        move || library_json_uncached(&owned),
    )
}

fn library_json_uncached(
    target: &RemoteTarget,
) -> Result<Vec<crate::library::LibraryItem>, RemoteError> {
    let response = agent_call(
        target,
        "fs.read_file",
        &serde_json::json!({
            "path": "$HOME/.cliora/library.json",
            "allowMissing": true,
            "rejectSymlink": true,
        }),
        &[],
    )?;
    let meta: ReadFileResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程资料库响应无法解析".into()))?;
    if meta.missing {
        transactions::observe("$HOME/.cliora/library.json", None);
        return Ok(Vec::new());
    }
    transactions::observe("$HOME/.cliora/library.json", Some(&response.binary));
    let text = String::from_utf8(response.binary)
        .map_err(|_| RemoteError::Storage("远程资料库不是有效 UTF-8 内容".into()))?;
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&text)
        .map_err(|error| RemoteError::Storage(format!("远程资料库格式无效：{error}")))
}

fn write_library_json(
    target: &RemoteTarget,
    items: &[crate::library::LibraryItem],
    affects_prompts: bool,
) -> Result<(), RemoteError> {
    let json = serde_json::to_string(items)
        .map_err(|error| RemoteError::Storage(error.to_string()))?;
    apply_upload(
        target,
        &prepare_upload(&[], &[("$HOME/.cliora/library.json".into(), json.into_bytes())])?,
    )?;
    let mut domains = vec![CacheDomain::LibraryAndRules];
    if affects_prompts {
        domains.push(CacheDomain::Prompts);
    }
    read_cache::invalidate_domains(&target.id, &domains);
    Ok(())
}

pub fn list_library(
    target: &RemoteTarget,
    kind: crate::library::LibraryKind,
    search: &str,
) -> Result<Vec<crate::library::LibraryItem>, RemoteError> {
    let needle = search.trim().to_lowercase();
    Ok(library_json(target)?
        .into_iter()
        .filter(|item| {
            item.kind == kind
                && (needle.is_empty()
                    || item.title.to_lowercase().contains(&needle)
                    || item.body.to_lowercase().contains(&needle)
                    || item.category.to_lowercase().contains(&needle))
        })
        .collect())
}

pub fn save_library(
    target: &RemoteTarget,
    draft: crate::library::LibraryDraft,
) -> Result<crate::library::LibraryItem, RemoteError> {
    if !valid_text(&draft.title, 240)
        || draft.body.len() > 1_000_000
        || draft.category.len() > 400
    {
        return Err(RemoteError::InvalidPath);
    }
    let affects_prompts = draft.kind == crate::library::LibraryKind::Prompt;
    let mut items = library_json(target)?;
    let now = now() as u64;
    if let Some(id) = draft.id.as_deref() {
        let item = items
            .iter_mut()
            .find(|item| item.id == id)
            .ok_or(RemoteError::NotFound)?;
        if draft.expected_version != Some(item.version) {
            return Err(RemoteError::Storage(
                "远程资料库版本已变化，请刷新后重试".into(),
            ));
        }
        item.title = draft.title;
        item.body = draft.body;
        item.category = draft.category;
        item.project_id = draft.project_id;
        item.version = item.version.saturating_add(1);
        item.updated_at = now;
        let saved = item.clone();
        write_library_json(target, &items, affects_prompts)?;
        return Ok(saved);
    }
    let item = crate::library::LibraryItem {
        id: uuid::Uuid::new_v4().to_string(),
        kind: draft.kind,
        title: draft.title,
        body: draft.body,
        category: draft.category,
        project_id: draft.project_id,
        version: 1,
        updated_at: now,
    };
    items.push(item.clone());
    write_library_json(target, &items, affects_prompts)?;
    Ok(item)
}

pub fn delete_library(
    target: &RemoteTarget,
    id: &str,
    expected_version: u64,
) -> Result<(), RemoteError> {
    let os = target_os(target)?;
    let mut snapshot = read_rule_snapshot(target, &[])?;
    let index = snapshot
        .items
        .iter()
        .position(|item| item.id == id)
        .ok_or(RemoteError::NotFound)?;
    if snapshot.items[index].version != expected_version {
        return Err(RemoteError::Storage(
            "远程资料库版本已变化，请刷新后重试".into(),
        ));
    }
    let removed = snapshot.items.remove(index);
    if removed.kind != crate::library::LibraryKind::Rule {
        return write_library_json(
            target,
            &snapshot.items,
            removed.kind == crate::library::LibraryKind::Prompt,
        );
    }
    let pairs = placed_rule_pairs(&snapshot.state, &removed.id);
    let located = locate_rule_files_for(&pairs, os)?;
    if !located.is_empty() {
        snapshot.files = read_rule_files(target, &located)?;
    }
    let outcome = crate::resources::rules::plan_host_rule_release(
        &snapshot.items,
        &snapshot.state,
        &snapshot.files,
        &removed.id,
    );
    write_rule_materials(target, Some(&snapshot.items), &snapshot.state, &outcome)
}

pub fn list_rule_placements(
    target: &RemoteTarget,
) -> Result<Vec<crate::resources::rules::RulePlacement>, RemoteError> {
    let owned = target.clone();
    read_cache::read_in_domain(
        target,
        CacheDomain::LibraryAndRules,
        "list_rule_placements",
        false,
        move || list_rule_placements_uncached(&owned),
    )
}

fn list_rule_placements_uncached(
    target: &RemoteTarget,
) -> Result<Vec<crate::resources::rules::RulePlacement>, RemoteError> {
    let os = target_os(target)?;
    let snapshot = read_rule_snapshot(target, &[])?;
    let pairs = snapshot
        .state
        .placements
        .iter()
        .map(|item| (item.tool_id.clone(), item.scope_key.clone()))
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    let pairs = pairs
        .into_iter()
        .filter(|item| seen.insert(item.clone()))
        .collect::<Vec<_>>();
    let located = locate_rule_files_for(&pairs, os)?;
    let files = if located.is_empty() {
        Vec::new()
    } else {
        read_rule_files(target, &located)?
    };
    Ok(crate::resources::rules::host_placement_view(
        &snapshot.items,
        &snapshot.state,
        &files,
    ))
}

pub fn sync_rules(
    target: &RemoteTarget,
    rule_id: &str,
    expected_version: u64,
    selection: crate::resources::rules::RuleClientSelection,
) -> Result<Vec<crate::resources::rules::RuleSyncResult>, RemoteError> {
    let os = target_os(target)?;
    let key =
        crate::resources::rules::host_scope_key(selection.scope, selection.project_path.as_deref())
            .map_err(RemoteError::Storage)?;
    let mut tools: Vec<String> = selection
        .tool_ids
        .iter()
        .filter(|id| !id.is_empty())
        .cloned()
        .collect();
    tools.sort();
    tools.dedup();
    let mut requests = Vec::new();
    let mut unresolved = Vec::new();
    for tool in &tools {
        match remote_rule_target_for(tool, selection.scope, selection.project_path.as_deref(), os) {
            Ok(path) => requests.push((tool.clone(), key.clone(), path)),
            Err(error) => unresolved.push(failed_rule(tool, error)),
        }
    }
    let mut snapshot = read_rule_snapshot(target, &requests)?;
    let mut extra = Vec::new();
    for place in &snapshot.state.placements {
        if place.rule_id != rule_id
            || requests
                .iter()
                .any(|item| item.0 == place.tool_id && item.1 == place.scope_key)
        {
            continue;
        }
        extra.push((place.tool_id.clone(), place.scope_key.clone()));
    }
    let located = locate_rule_files_for(&extra, os)?;
    if !located.is_empty() {
        snapshot.files.extend(read_rule_files(target, &located)?);
    }
    let outcome = crate::resources::rules::plan_host_rule_sync(
        &snapshot.items,
        &snapshot.state,
        &snapshot.files,
        &unresolved,
        rule_id,
        expected_version,
        &selection,
    )
    .map_err(RemoteError::Storage)?;
    if outcome.commit {
        write_rule_materials(target, None, &snapshot.state, &outcome)?;
    }
    Ok(outcome.results)
}

fn failed_rule(tool: &str, detail: String) -> crate::resources::rules::RuleSyncResult {
    crate::resources::rules::RuleSyncResult {
        tool_id: tool.to_owned(),
        path: None,
        status: "failed",
        detail,
        existing: String::new(),
        proposed: String::new(),
    }
}

fn placed_rule_pairs(
    state: &crate::resources::rules::RuleHostState,
    rule_id: &str,
) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = state
        .placements
        .iter()
        .filter(|item| item.rule_id == rule_id)
        .map(|item| (item.tool_id.clone(), item.scope_key.clone()))
        .collect();
    pairs.sort();
    pairs.dedup();
    pairs
}

fn locate_rule_files_for(
    pairs: &[(String, String)],
    os: RemoteOs,
) -> Result<Vec<(String, String, String)>, RemoteError> {
    let mut located = Vec::new();
    for (tool, scope_key) in pairs {
        let (scope, project) = if let Some(path) = scope_key.strip_prefix("project:") {
            (crate::native::adapter::Scope::Project, Some(path.to_owned()))
        } else {
            (crate::native::adapter::Scope::Global, None)
        };
        match remote_rule_target_for(tool, scope, project.as_deref(), os) {
            Ok(path) => located.push((tool.clone(), scope_key.clone(), path)),
            Err(_) => continue,
        }
    }
    Ok(located)
}

fn remote_rule_target_for(
    tool_id: &str,
    scope: crate::native::adapter::Scope,
    project_path: Option<&str>,
    os: RemoteOs,
) -> Result<String, String> {
    use crate::native::adapter::Scope;
    let registry = crate::adapters::Registry::builtins();
    let adapter = registry.get(tool_id).ok_or("此 CLI 尚无注册适配器")?;
    let relative = adapter
        .remote_rule_relative_for(scope, os)
        .ok_or_else(|| {
            adapter
                .rule_unavailable_reason(scope)
                .unwrap_or("此 CLI 在当前范围没有已确认的原生规则文件")
                .to_owned()
        })?;
    if !crate::adapters::safe_rule_relative(&relative) {
        return Err("此 CLI 在当前范围没有已确认的原生规则文件".into());
    }
    match scope {
        Scope::Global => Ok(adapter.remote_rule_anchor_for(scope, os).join(&relative)),
        Scope::Project => {
            let key = crate::resources::rules::host_scope_key(scope, project_path)?;
            let project = key.strip_prefix("project:").unwrap_or("");
            Ok(join_remote_path(project, &relative))
        }
    }
}

fn rule_path_allowed(path: &str) -> bool {
    if let Some((_, relative)) = split_anchor_prefix(path) {
        return crate::adapters::safe_rule_relative(relative);
    }
    valid_remote_project_path(path)
}

struct RuleSnapshot {
    items: Vec<crate::library::LibraryItem>,
    state: crate::resources::rules::RuleHostState,
    files: Vec<crate::resources::rules::HostRuleFile>,
}

fn files_from_texts(
    requests: &[(String, String, String)],
    texts: &BTreeMap<String, String>,
) -> Vec<crate::resources::rules::HostRuleFile> {
    requests
        .iter()
        .map(|(tool, scope_key, path)| crate::resources::rules::HostRuleFile {
            tool_id: tool.clone(),
            scope_key: scope_key.clone(),
            path: path.clone(),
            existing: texts.get(path).cloned().unwrap_or_default(),
        })
        .collect()
}

type RuleBundleRead = (
    Vec<crate::library::LibraryItem>,
    crate::resources::rules::RuleHostState,
    BTreeMap<String, String>,
);

fn read_rule_bundle(
    target: &RemoteTarget,
    paths: &[String],
    include_library: bool,
) -> Result<RuleBundleRead, RemoteError> {
    let mut file_reqs = Vec::new();
    if include_library {
        file_reqs.push(serde_json::json!({
            "key": "library",
            "path": "$HOME/.cliora/library.json",
            "rejectSymlink": true,
            "checkAncestors": false,
        }));
        file_reqs.push(serde_json::json!({
            "key": "state",
            "path": "$HOME/.cliora/rule-state.json",
            "rejectSymlink": true,
            "checkAncestors": false,
        }));
    }
    for (index, path) in paths.iter().enumerate() {
        if !rule_path_allowed(path) {
            return Err(RemoteError::InvalidPath);
        }
        file_reqs.push(serde_json::json!({
            "key": format!("rule:{index}"),
            "path": path,
            "rejectSymlink": true,
            "checkAncestors": false,
        }));
    }
    let response = agent_call(
        target,
        "fs.bundle_read",
        &serde_json::json!({
            "consistent": false,
            "files": file_reqs,
            "scans": [],
        }),
        &[],
    )?;
    let parsed: BundleReadResponse = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程规则读取响应无法解析".into()))?;

    let (items, state) = if include_library {
        let lib_entry = parsed.files.iter().find(|e| e.key == "library");
        let lib_bytes = match lib_entry {
            Some(entry) => bundle_slice(entry, &response.binary)?,
            None => None,
        };
        transactions::observe("$HOME/.cliora/library.json", lib_bytes);
        let items = match lib_bytes {
            None | Some([]) => Vec::new(),
            Some(bytes) => {
                let text = std::str::from_utf8(bytes)
                    .map_err(|_| RemoteError::Storage("远程资料库不是有效 UTF-8".into()))?;
                serde_json::from_str(text)
                    .map_err(|error| RemoteError::Storage(format!("远程资料库格式无效：{error}")))?
            }
        };

        let state_entry = parsed.files.iter().find(|e| e.key == "state");
        let state_bytes = match state_entry {
            Some(entry) => bundle_slice(entry, &response.binary)?,
            None => None,
        };
        transactions::observe("$HOME/.cliora/rule-state.json", state_bytes);
        let state = match state_bytes {
            None | Some([]) => crate::resources::rules::RuleHostState::default(),
            Some(bytes) => {
                let text = std::str::from_utf8(bytes)
                    .map_err(|_| RemoteError::Storage("远程规则记录不是有效 UTF-8".into()))?;
                serde_json::from_str(text).map_err(|error| {
                    RemoteError::Storage(format!("远程规则记录格式无效：{error}"))
                })?
            }
        };
        (items, state)
    } else {
        (Vec::new(), crate::resources::rules::RuleHostState::default())
    };

    let mut texts = BTreeMap::new();
    for (index, path) in paths.iter().enumerate() {
        let key = format!("rule:{index}");
        let entry = parsed.files.iter().find(|e| e.key == key);
        let bytes = match entry {
            Some(entry) => bundle_slice(entry, &response.binary)?,
            None => None,
        };
        transactions::observe(path, bytes);
        let existing = bytes
            .and_then(|b| std::str::from_utf8(b).ok())
            .unwrap_or_default()
            .to_owned();
        texts.insert(path.clone(), existing);
    }
    Ok((items, state, texts))
}

fn read_rule_snapshot(
    target: &RemoteTarget,
    requests: &[(String, String, String)],
) -> Result<RuleSnapshot, RemoteError> {
    let paths = requests
        .iter()
        .map(|item| item.2.clone())
        .collect::<Vec<_>>();
    let (items, state, texts) = read_rule_bundle(target, &paths, true)?;
    Ok(RuleSnapshot {
        items,
        state,
        files: files_from_texts(requests, &texts),
    })
}

fn read_rule_files(
    target: &RemoteTarget,
    requests: &[(String, String, String)],
) -> Result<Vec<crate::resources::rules::HostRuleFile>, RemoteError> {
    let paths = requests
        .iter()
        .map(|item| item.2.clone())
        .collect::<Vec<_>>();
    let (_, _, texts) = read_rule_bundle(target, &paths, false)?;
    Ok(files_from_texts(requests, &texts))
}

fn write_rule_materials(
    target: &RemoteTarget,
    items: Option<&[crate::library::LibraryItem]>,
    original: &crate::resources::rules::RuleHostState,
    outcome: &crate::resources::rules::HostRuleSync,
) -> Result<(), RemoteError> {
    let mut files = Vec::new();
    for write in &outcome.writes {
        if !rule_path_allowed(&write.path) {
            return Err(RemoteError::InvalidPath);
        }
        files.push((write.path.clone(), write.contents.clone().into_bytes()));
    }
    if outcome.state != *original {
        let json = serde_json::to_vec(&outcome.state)
            .map_err(|error| RemoteError::Storage(error.to_string()))?;
        files.push(("$HOME/.cliora/rule-state.json".into(), json));
    }
    if let Some(items) = items {
        let json = serde_json::to_vec(items)
            .map_err(|error| RemoteError::Storage(error.to_string()))?;
        files.push(("$HOME/.cliora/library.json".into(), json));
    }
    apply_upload(target, &prepare_upload(&[], &files)?)?;
    read_cache::invalidate_domain(&target.id, &CacheDomain::LibraryAndRules);
    Ok(())
}

// ---------------------------------------------------------------------------
// Target & Project Persistence
// ---------------------------------------------------------------------------

pub fn save_target(db: &Database, target: RemoteTarget) -> Result<RemoteTarget, RemoteError> {
    save_target_with_auth_change(db, target, false)
}

pub fn save_target_with_auth_change(
    db: &Database,
    mut target: RemoteTarget,
    auth_changed: bool,
) -> Result<RemoteTarget, RemoteError> {
    validate_target(&target)?;
    if target.id.trim().is_empty() {
        target.id = Uuid::new_v4().to_string();
    }
    let (saved, should_disconnect) = db
        .with_connection(|conn| {
            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|e| e.to_string())?;
            let previous = lookup_target(&tx, &target.id).map_err(|e| e.to_string())?;
            write_target(&tx, &mut target, previous.as_ref(), auth_changed)?;
            tx.commit().map_err(|e| e.to_string())?;
            let should_disconnect = !target.enabled
                || auth_changed
                || previous
                    .as_ref()
                    .is_some_and(|old| old.updated_at != target.updated_at);
            Ok((target, should_disconnect))
        })
        .map_err(RemoteError::Storage)?;
    if should_disconnect {
        agent_pool::disconnect_target(&saved.id);
    }
    Ok(saved)
}

fn write_target(
    conn: &rusqlite::Connection,
    target: &mut RemoteTarget,
    previous: Option<&RemoteTarget>,
    auth_changed: bool,
) -> Result<(), String> {
    let timestamp = now();
    target.created_at = previous.map_or(timestamp, |old| old.created_at);
    target.updated_at = previous.map_or(timestamp, |old| {
        let mut comparison = target.clone();
        comparison.name.clone_from(&old.name);
        comparison.updated_at = old.updated_at;
        if !auth_changed && old.name != target.name && comparison == *old {
            old.updated_at
        } else {
            timestamp.max(old.created_at.max(old.updated_at).saturating_add(1))
        }
    });
    conn.execute(
        "INSERT INTO remote_targets (id,name,host,port,user_name,auth_method,identity_file,ssh_config,default_path,enabled,created_at,updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name,host=excluded.host,port=excluded.port,user_name=excluded.user_name,
         auth_method=excluded.auth_method,identity_file=excluded.identity_file,ssh_config=excluded.ssh_config,default_path=excluded.default_path,enabled=excluded.enabled,updated_at=excluded.updated_at",
        params![
            target.id,
            target.name,
            target.host,
            target.port,
            target.user,
            target.auth_method,
            target.identity_file,
            target.ssh_config,
            target.default_path,
            target.enabled as i64,
            target.created_at,
            target.updated_at
        ],
    )
    .map_err(|error| error.to_string())?;
    Ok(())
}

pub fn delete_target(db: &Database, id: &str) -> Result<(), RemoteError> {
    if id.trim().is_empty() {
        return Err(RemoteError::NotFound);
    }
    db.with_connection(|conn| {
        let changed = conn
            .execute("DELETE FROM remote_targets WHERE id=?1", [id])
            .map_err(|error| error.to_string())?;
        if changed == 0 {
            return Err(RemoteError::NotFound.to_string());
        }
        Ok(())
    })
    .map_err(RemoteError::Storage)?;
    agent_pool::disconnect_target(id);
    Ok(())
}

pub fn list_projects(
    db: &Database,
    target_id: Option<&str>,
) -> Result<Vec<RemoteProject>, RemoteError> {
    db.with_connection(|conn| {
        let mut statement = if target_id.is_some() {
            conn.prepare("SELECT id,target_id,name,path,preferred_tool,updated_at FROM remote_projects WHERE target_id=?1 ORDER BY name COLLATE NOCASE,id").map_err(|error| error.to_string())?
        } else {
            conn.prepare("SELECT id,target_id,name,path,preferred_tool,updated_at FROM remote_projects ORDER BY updated_at DESC,id").map_err(|error| error.to_string())?
        };
        let rows = match target_id {
            Some(target_id) => statement.query_map([target_id], project_row),
            None => statement.query_map([], project_row),
        }.map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())
    }).map_err(RemoteError::Storage)
}

fn project_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RemoteProject> {
    Ok(RemoteProject {
        id: row.get(0)?,
        target_id: row.get(1)?,
        name: row.get(2)?,
        path: row.get(3)?,
        preferred_tool: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

pub fn save_project(
    db: &Database,
    mut project: RemoteProject,
) -> Result<RemoteProject, RemoteError> {
    if !valid_text(&project.name, 120) || !valid_remote_project_path(&project.path) {
        return Err(RemoteError::InvalidPath);
    }
    if project.id.trim().is_empty() {
        project.id = Uuid::new_v4().to_string();
    }
    project.updated_at = now();
    db.with_connection(|conn| {
        let target_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM remote_targets WHERE id=?1)",
                [&project.target_id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if !target_exists {
            return Err(RemoteError::NotFound.to_string());
        }
        conn.execute(
            "INSERT INTO remote_projects (id,target_id,name,path,preferred_tool,updated_at) VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(id) DO UPDATE SET target_id=excluded.target_id,name=excluded.name,path=excluded.path,preferred_tool=excluded.preferred_tool,updated_at=excluded.updated_at",
            params![
                project.id,
                project.target_id,
                project.name,
                project.path,
                project.preferred_tool,
                project.updated_at
            ],
        )
        .map_err(|error| error.to_string())?;
        Ok(project)
    })
    .map_err(RemoteError::Storage)
}

pub fn delete_project(db: &Database, id: &str) -> Result<(), RemoteError> {
    let changed = db
        .with_connection(|conn| {
            conn.execute("DELETE FROM remote_projects WHERE id=?1", [id])
                .map_err(|error| error.to_string())
        })
        .map_err(RemoteError::Storage)?;
    if changed == 0 {
        return Err(RemoteError::NotFound);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Remote Host Probe (`sys.probe`)
// ---------------------------------------------------------------------------

/// Probe remote host reachability, OS/home/drives, and optional default path
/// through the persistent remote agent (`sys.probe`). Never falls back to
/// legacy per-command SSH.
pub fn probe_target(target: &RemoteTarget) -> Result<RemoteProbe, RemoteError> {
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Read, SSH_COMMAND_DEADLINE));
    operations::scoped(context, || probe_target_inner(target, target))
}

pub fn probe_target_using_credentials(
    target: &RemoteTarget,
    credentials: &RemoteTarget,
) -> Result<RemoteProbe, RemoteError> {
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Read, SSH_COMMAND_DEADLINE));
    operations::scoped(context, || probe_target_inner(target, credentials))
}

fn probe_uses_ephemeral_pool(target: &RemoteTarget, credentials: &RemoteTarget) -> bool {
    credentials.id != target.id || target.id.trim().is_empty()
}

fn probe_target_inner(
    target: &RemoteTarget,
    credentials: &RemoteTarget,
) -> Result<RemoteProbe, RemoteError> {
    validate_target(target)?;
    let params = serde_json::json!({
        "defaultPath": target.default_path,
    });
    let response = if !probe_uses_ephemeral_pool(target, credentials) {
        agent_call(target, "sys.probe", &params, &[])?
    } else {
        // Ephemeral "test before save" target (unsaved key-auth target with
        // empty id, or temporary password credentials): run in a throwaway pool
        // so it never lingers in the global pool.
        #[cfg(test)]
        if let Some(pool) = tests::local_pool(credentials) {
            pool.call(credentials, "sys.probe", &params, &[])?
        } else {
            let pool = agent_pool::AgentPool::default();
            let res = pool.call(credentials, "sys.probe", &params, &[]);
            let _ = pool.shutdown_all();
            res?
        }
        #[cfg(not(test))]
        {
            let pool = agent_pool::AgentPool::default();
            let res = pool.call(credentials, "sys.probe", &params, &[]);
            let _ = pool.shutdown_all();
            res?
        }
    };
    let probed: SysProbeResult = serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远端主机探测响应无法解析".into()))?;
    if let Some(check) = &probed.default_path_check {
        if !check.ok {
            return Err(RemoteError::Transport {
                stage: "remote_path",
                detail: check
                    .detail
                    .clone()
                    .unwrap_or_else(|| "默认目录不存在或不可访问".into()),
            });
        }
    }
    Ok(RemoteProbe {
        target_id: target.id.clone(),
        stage: "ready".into(),
        reachable: true,
        identity: (!probed.identity.is_empty()).then_some(probed.identity),
        system: (!probed.system.is_empty()).then_some(probed.system),
        home: (!probed.home.is_empty()).then_some(probed.home),
        detail: None,
        os: (!probed.os.is_empty()).then_some(probed.os),
        path_sep: (!probed.path_sep.is_empty()).then_some(probed.path_sep),
        drives: Some(probed.drives),
        agent_version: (!probed.agent_version.is_empty()).then_some(probed.agent_version),
    })
}

// ---------------------------------------------------------------------------
// R6 Standalone Helpers (Interactive Terminal Control & ACP Version Probe)
// ---------------------------------------------------------------------------

const SSH_COMMAND_DEADLINE: Duration = Duration::from_secs(40);

fn wait_for_output(
    command: &mut Command,
    deadline: Duration,
) -> Result<std::process::Output, RemoteError> {
    wait_for_output_with_stdin(command, deadline, None)
}

fn ssh_command(target: &RemoteTarget, binary: &str) -> Command {
    let mut command = Command::new(binary);
    hide_console_window(&mut command);
    command.args(connection_args(target));
    password::apply(target, &mut command);
    command
}

/// R6-isolated `ssh` process that runs `command_line` on the target. The ACP
/// terminal service uses it so the only local process a remote command starts
/// is the transport itself; the wrapper it carries is built from quoted data.
pub(crate) fn terminal_command(target: &RemoteTarget, command_line: &str) -> Command {
    let mut command = ssh_command(
        target,
        &std::env::var("CLIORA_SSH_BINARY").unwrap_or_else(|_| "ssh".into()),
    );
    command.arg(command_line);
    command
}

/// R6-isolated test-only local stand-in for ACP remote terminal commands.
#[cfg(test)]
pub(crate) fn local_terminal_command(target: &RemoteTarget, command_line: &str) -> Option<Command> {
    tests::local_terminal_command(target, command_line)
}

/// R6-isolated test-only fixture transport for ACP remote SSH service tests.
#[cfg(test)]
pub(crate) fn with_fixture_target(target: &RemoteTarget, body: impl FnOnce(&str)) {
    tests::with_acp_fixture_transport(target, body)
}

fn ensure_remote_command(command_line: &str) -> Result<(), RemoteError> {
    if valid_text(command_line, 32_000) {
        Ok(())
    } else {
        Err(RemoteError::Transport {
            stage: "command",
            detail: "远程命令过长".into(),
        })
    }
}

fn acp_command_output(
    target: &RemoteTarget,
    command_line: &str,
    stdin_payload: Option<&[u8]>,
) -> Result<std::process::Output, RemoteError> {
    validate_target(target)?;
    ensure_remote_command(command_line)?;
    #[cfg(test)]
    if let Some(output) = tests::local_acp_transport(target, command_line, stdin_payload) {
        return Ok(output);
    }
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Read, SSH_COMMAND_DEADLINE));
    context.bind(target)?;
    let _slot = operations::acquire(target, &context)?;
    let command_line = format!("printf '%s\\n' '__CLIORA_REMOTE_STARTED__' >&2; {command_line}");
    let mut command = ssh_command(
        target,
        &std::env::var("CLIORA_SSH_BINARY").unwrap_or_else(|_| "ssh".into()),
    );
    command.arg(&command_line);
    let payload = stdin_payload.map(|bytes| bytes.to_vec());
    operations::scoped(context, || {
        wait_for_output_with_stdin(&mut command, SSH_COMMAND_DEADLINE, payload)
    })
}

fn acp_command_result(
    target: &RemoteTarget,
    output: std::process::Output,
) -> Result<RemoteCommandResult, RemoteError> {
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let exit_code = output.status.code().unwrap_or(255);
    if !output.status.success() {
        return Err(RemoteError::Transport {
            stage: classify_ssh_failure(&stderr, output.status.code()),
            detail: stderr.trim().chars().take(500).collect(),
        });
    }
    Ok(RemoteCommandResult {
        target_id: target.id.clone(),
        exit_code,
        stdout,
        stderr,
    })
}

/// R6-isolated ACP remote command runner (used exclusively by `acp::target`).
pub(crate) fn run_command(
    target: &RemoteTarget,
    command_line: &str,
) -> Result<RemoteCommandResult, RemoteError> {
    let output = acp_command_output(target, command_line, None)?;
    acp_command_result(target, output)
}

/// R6-isolated ACP remote binary command runner (used exclusively by `acp::target`).
pub(crate) fn run_command_bytes(
    target: &RemoteTarget,
    command_line: &str,
) -> Result<Vec<u8>, RemoteError> {
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Read, SSH_COMMAND_DEADLINE));
    operations::scoped(context, || {
        let output = acp_command_output(target, command_line, None)?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(RemoteError::Transport {
                stage: classify_ssh_failure(&stderr, output.status.code()),
                detail: stderr.trim().chars().take(500).collect(),
            });
        }
        Ok(output.stdout)
    })
}

/// R6-isolated ACP remote stdin command runner (used exclusively by `acp::target`).
pub(crate) fn run_command_with_stdin(
    target: &RemoteTarget,
    command_line: &str,
    stdin_payload: &[u8],
) -> Result<RemoteCommandResult, RemoteError> {
    let output = acp_command_output(target, command_line, Some(stdin_payload))?;
    acp_command_result(target, output)
}

/// R6-isolated lightweight version probe used exclusively by
/// `launch::remote_acp_plan` when an ACP entry declares a `version_range`.
/// Intentionally bypasses `agent_pool` and `agent_store` so ACP launch never
/// depends on the non-terminal remote agent.
pub(crate) fn run_acp_version_probe(
    target: &RemoteTarget,
    executable: &str,
) -> Result<RemoteCommandResult, RemoteError> {
    validate_target(target)?;
    if !valid_text(executable, 256) {
        return Err(RemoteError::InvalidPath);
    }
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Read, SSH_COMMAND_DEADLINE));
    context.bind(target)?;
    let _slot = operations::acquire(target, &context)?;
    let binary = std::env::var_os("CLIORA_SSH_BINARY").unwrap_or_else(|| "ssh".into());
    let mut command = Command::new(binary);
    hide_console_window(&mut command);
    command.args([
        "-T",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ClearAllForwardings=yes",
    ]);
    command.args(workbench_connection_args(target));
    password::apply(target, &mut command);
    let script = with_remote_user_path(&format!("{} --version", shell_quote(executable)));
    command.arg(script);
    let output = operations::scoped(context.clone(), || {
        wait_for_output(&mut command, SSH_COMMAND_DEADLINE)
    })?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let exit_code = output.status.code().unwrap_or(255);
    if !output.status.success() {
        return Err(context.failure_with_exit(
            classify_ssh_failure(&stderr, output.status.code()),
            stderr.trim(),
            output.status.code(),
        ));
    }
    Ok(RemoteCommandResult {
        target_id: target.id.clone(),
        exit_code,
        stdout,
        stderr,
    })
}

/// One bounded control attempt for interactive terminal session termination (R6).
pub(crate) fn run_session_control(
    binary: &Path,
    args: &[String],
    environment: &[(String, String)],
) -> Result<std::process::Output, RemoteError> {
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Write, SSH_COMMAND_DEADLINE));
    let _slot = operations::acquire_bound(&context)?;
    let mut command = Command::new(binary);
    command
        .args(args)
        .envs(environment.iter().map(|(key, value)| (key, value)));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    operations::scoped(context.clone(), || {
        let output = wait_for_output(&mut command, SSH_COMMAND_DEADLINE)?;
        if output.status.code() == Some(255) {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(context.failure_with_exit(
                classify_ssh_failure(&stderr, output.status.code()),
                &format!("远程结束连接失败（退出码 255）：{}", stderr.trim()),
                output.status.code(),
            ));
        }
        Ok(output)
    })
}

#[cfg(unix)]
fn kill_owned_process_group(child_id: u32) {
    let Ok(group) = i32::try_from(child_id) else {
        return;
    };
    if group <= 1 {
        return;
    }
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    unsafe {
        kill(-group, 9);
    }
}

fn wait_for_output_with_stdin(
    command: &mut Command,
    deadline: Duration,
    stdin_payload: Option<Vec<u8>>,
) -> Result<std::process::Output, RemoteError> {
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Write, deadline));
    context.check()?;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    if stdin_payload.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0004); // CREATE_NO_WINDOW | CREATE_SUSPENDED
    }
    let mut child = command
        .spawn()
        .map_err(|_| context.failure("launch", "无法启动远程连接进程"))?;
    #[cfg(windows)]
    let mut process_job = {
        match crate::session_host::process_tree::Job::resume_child(&mut child) {
            Ok(job) => Some(job),
            Err(detail) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(context.failure("launch", detail));
            }
        }
    };
    context.dispatched();
    let stdin_pipe = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdout_task = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_task = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let mut stdin_task = match stdin_payload {
        Some(payload) => Some(std::thread::spawn(move || {
            if let Some(mut pipe) = stdin_pipe {
                let _ = pipe.write_all(&payload);
                let _ = pipe.flush();
            }
        })),
        None => {
            drop(stdin_pipe);
            None
        }
    };
    let status = loop {
        let failure = context.check().err();
        if let Some(error) = failure {
            #[cfg(windows)]
            let cleaned = process_job.take().is_none_or(|job| job.terminate_and_wait());
            #[cfg(unix)]
            kill_owned_process_group(child.id());
            let _ = child.kill();
            let _ = child.wait();
            if let Some(task) = stdin_task.take() {
                let _ = task.join();
            }
            let _ = stdout_task.join();
            let _ = stderr_task.join();
            #[cfg(windows)]
            if !cleaned {
                return Err(context.failure(
                    "cleanup",
                    "远程等待已停止，但无法确认本地子进程已全部回收",
                ));
            }
            return Err(error);
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => std::thread::sleep(Duration::from_millis(10).min(context.remaining())),
            Err(_) => {
                #[cfg(windows)]
                let cleaned = process_job.take().is_none_or(|job| job.terminate_and_wait());
                #[cfg(unix)]
                kill_owned_process_group(child.id());
                let _ = child.kill();
                let _ = child.wait();
                if let Some(task) = stdin_task.take() {
                    let _ = task.join();
                }
                let _ = stdout_task.join();
                let _ = stderr_task.join();
                #[cfg(windows)]
                if !cleaned {
                    return Err(context.failure(
                        "cleanup",
                        "进程等待失败，无法确认本地子进程已全部回收",
                    ));
                }
                return Err(context.failure("launch", "无法等待远程进程退出"));
            }
        }
    };
    #[cfg(windows)]
    let cleaned = process_job.take().is_none_or(|job| job.terminate_and_wait());
    #[cfg(unix)]
    kill_owned_process_group(child.id());
    if let Some(task) = stdin_task.take() {
        let _ = task.join();
    }
    let output = std::process::Output {
        status,
        stdout: stdout_task.join().unwrap_or_default(),
        stderr: stderr_task.join().unwrap_or_default(),
    };
    #[cfg(windows)]
    if !cleaned {
        return Err(context.failure(
            "cleanup",
            "远程命令已返回，但无法确认本地子进程已全部回收；请核查结果",
        ));
    }
    Ok(output)
}

// ---------------------------------------------------------------------------
// Directory Listing, Creation & File Reading (`fs.*`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub parent: String,
    pub items: Vec<String>,
    pub truncated: bool,
}

pub fn list_directories(
    target: &RemoteTarget,
    parent: &str,
) -> Result<DirectoryListing, RemoteError> {
    let key = format!("list_directories:{:?}", (parent,));
    let owned = target.clone();
    let parent_owned = parent.to_owned();
    read_cache::read_in_domain(
        target,
        CacheDomain::Directories,
        &key,
        false,
        move || list_directories_uncached(&owned, &parent_owned),
    )
}

fn list_directories_uncached(
    target: &RemoteTarget,
    parent: &str,
) -> Result<DirectoryListing, RemoteError> {
    if !parent.is_empty() && !valid_remote_path(parent, 4096) {
        return Err(RemoteError::InvalidPath);
    }
    let response = agent_call(
        target,
        "fs.list_dirs",
        &serde_json::json!({
            "parent": parent,
            "limit": 200,
        }),
        &[],
    )?;
    serde_json::from_value(response.meta)
        .map_err(|_| RemoteError::Storage("远程目录列表响应无法解析".into()))
}

/// Create one direct child of an existing writable directory (`fs.create_dir`).
pub fn create_directory(target: &RemoteTarget, path: &str) -> Result<(), RemoteError> {
    if !valid_remote_path(path, 4096) || path.starts_with('~') {
        return Err(RemoteError::InvalidPath);
    }
    let context = operations::current()
        .unwrap_or_else(|| operations::Context::local(operations::Kind::Write, SSH_COMMAND_DEADLINE));
    operations::scoped(context.clone(), || {
        agent_call_rpc(
            target,
            "fs.create_dir",
            &serde_json::json!({ "path": path }),
            &[],
        )
    })
    .map_err(|err| match err {
        agent_pool::AgentRpcFailure::Remote(remote) => remote,
        agent_pool::AgentRpcFailure::Rpc(rpc) => match rpc.code.as_str() {
            "already_exists" => context.failure("remote_command", &rpc.message),
            _ => agent_pool::map_rpc_error(&context, rpc),
        },
    })?;
    read_cache::invalidate_domain(&target.id, &CacheDomain::Directories);
    Ok(())
}

/// Read one remote file directly through the persistent agent (`fs.read_file`),
/// returning raw binary contents without Base64 expansion or SFTP subprocesses.
pub fn read_file(target: &RemoteTarget, remote_path: &str) -> Result<Vec<u8>, RemoteError> {
    validate_target(target)?;
    if !valid_remote_path(remote_path, 4096) {
        return Err(RemoteError::InvalidPath);
    }
    let response = agent_call(
        target,
        "fs.read_file",
        &serde_json::json!({
            "path": remote_path,
            "allowMissing": false,
            "rejectSymlink": false,
        }),
        &[],
    )?;
    Ok(response.binary)
}

pub fn ensure_enabled(db: &Database) -> Result<(), RemoteError> {
    db.preferences()
        .map_err(RemoteError::Storage)?
        .remote_ssh_enabled
        .then_some(())
        .ok_or(RemoteError::Disabled)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    #[cfg(unix)]
    use std::path::PathBuf;
    use std::sync::Arc;

    fn local_pools() -> &'static std::sync::Mutex<BTreeMap<String, Arc<agent_pool::AgentPool>>> {
        static POOLS: std::sync::OnceLock<
            std::sync::Mutex<BTreeMap<String, Arc<agent_pool::AgentPool>>>,
        > = std::sync::OnceLock::new();
        POOLS.get_or_init(Default::default)
    }

    // R6-isolated local POSIX fixture transport for ACP remote SSH service tests.
    fn local_homes() -> &'static std::sync::Mutex<BTreeMap<String, String>> {
        static HOMES: std::sync::OnceLock<std::sync::Mutex<BTreeMap<String, String>>> =
            std::sync::OnceLock::new();
        HOMES.get_or_init(Default::default)
    }

    pub(crate) fn local_terminal_command(
        target: &RemoteTarget,
        command_line: &str,
    ) -> Option<Command> {
        let home = local_homes()
            .lock()
            .unwrap()
            .get(&operations::target_identity(target))
            .cloned()?;
        let mut command = Command::new("sh");
        command
            .env_clear()
            .env("HOME", &home)
            .env(
                "PATH",
                format!("{home}/.local/bin:{home}/bin:/usr/local/bin:/usr/bin:/bin"),
            )
            .arg("-c")
            .arg(format!("export HOME={}\n{command_line}", shell_quote(&home)));
        Some(command)
    }

    fn posix_output(script: &str) -> std::process::Output {
        let mut command = if cfg!(windows) {
            let mut command = Command::new("wsl.exe");
            command.args(["--exec", "sh", "-s"]);
            command
        } else {
            let mut command = Command::new("sh");
            command.arg("-s");
            command
        };
        hide_console_window(&mut command);
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("local POSIX transport");
        let sent = child.stdin.take().unwrap().write_all(script.as_bytes());
        let mut output = child.wait_with_output().unwrap();
        if let Err(error) = sent {
            assert_eq!(
                error.kind(),
                std::io::ErrorKind::BrokenPipe,
                "fixture stdin failed: {error}; exit {:?}; {}",
                output.status.code(),
                String::from_utf8_lossy(&output.stderr)
            );
            output
                .stderr
                .extend_from_slice(b"\nfixture stdin closed early; child exit and output preserved\n");
            assert!(
                !output.status.success(),
                "fixture stdin incomplete despite exit 0; stdout: {}; stderr: {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        output
    }

    pub(super) fn local_acp_transport(
        target: &RemoteTarget,
        command: &str,
        stdin: Option<&[u8]>,
    ) -> Option<std::process::Output> {
        let home = local_homes()
            .lock()
            .unwrap()
            .get(&operations::target_identity(target))
            .cloned();
        home.map(|home| {
            let script = if let Some(bytes) = stdin {
                assert_eq!(command, "sh -s");
                String::from_utf8(bytes.to_vec()).unwrap()
            } else {
                command.to_owned()
            };
            posix_output(&format!(
                "export HOME={}\nexport PATH=\"$HOME/.local/bin:$HOME/bin:$PATH\"\n{script}",
                shell_quote(&home)
            ))
        })
    }

    pub(super) fn with_acp_fixture_transport(target: &RemoteTarget, run: impl FnOnce(&str)) {
        let result = posix_output("mktemp -d /tmp/cliora-local-transport-XXXXXX");
        assert!(result.status.success());
        let home = String::from_utf8(result.stdout).unwrap().trim().to_owned();
        assert!(
            home.starts_with("/tmp/cliora-local-transport-")
                && home
                    .rsplit('/')
                    .next()
                    .unwrap()
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-')
        );
        struct Cleanup(String, String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                local_homes().lock().unwrap().remove(&self.1);
                assert!(
                    posix_output(&format!("rm -rf -- {}", shell_quote(&self.0)))
                        .status
                        .success()
                );
            }
        }
        let identity = operations::target_identity(target);
        let _cleanup = Cleanup(home.clone(), identity.clone());
        assert!(local_homes().lock().unwrap().insert(identity, home.clone()).is_none());
        run(&home);
    }

    #[test]
    fn local_transport_early_stdin_exit_retains_failure_and_rejects_partial_success() {
        let padding = "# fixture padding\n".repeat(100_000);
        let failed = posix_output(&format!("exit 70\n{padding}"));
        assert_eq!(failed.status.code(), Some(70));
        assert!(
            String::from_utf8_lossy(&failed.stderr)
                .contains("child exit and output preserved")
        );
        let partial = std::panic::catch_unwind(|| posix_output(&format!("exit 0\n{padding}")));
        assert!(
            partial.is_err(),
            "incomplete successful-exit scripts must not become successful fixture operations"
        );
    }

    pub(super) fn local_pool(target: &RemoteTarget) -> Option<Arc<agent_pool::AgentPool>> {
        local_pools()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&operations::target_identity(target))
            .cloned()
    }

    #[cfg(unix)]
    fn real_agent_binary() -> PathBuf {
        static AGENT_BIN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        AGENT_BIN
            .get_or_init(|| {
                let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
                let agent_dir = manifest_dir.join("../remote-agent");
                let agent_target_dir = agent_dir.join("target");
                let bin_name = if cfg!(windows) {
                    "cliora-remote-agent.exe"
                } else {
                    "cliora-remote-agent"
                };
                let debug_bin = agent_target_dir.join("debug").join(bin_name);
                if debug_bin.is_file() {
                    return debug_bin;
                }
                let release_bin = agent_target_dir.join("release").join(bin_name);
                if release_bin.is_file() {
                    return release_bin;
                }
                let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
                let manifest_path = agent_dir.join("Cargo.toml");
                let output = Command::new(&cargo)
                    .arg("build")
                    .arg("--locked")
                    .arg("--manifest-path")
                    .arg(&manifest_path)
                    .arg("--target-dir")
                    .arg(&agent_target_dir)
                    .env_remove("CARGO_TARGET_DIR")
                    .output()
                    .unwrap_or_else(|error| {
                        panic!(
                            "failed to invoke cargo to build remote-agent ({}): {error}",
                            manifest_path.display()
                        )
                    });
                assert!(
                    output.status.success(),
                    "failed to build remote-agent ({}):\nstdout: {}\nstderr: {}",
                    manifest_path.display(),
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr),
                );
                assert!(
                    debug_bin.is_file(),
                    "remote-agent build succeeded but binary is missing at {}",
                    debug_bin.display()
                );
                debug_bin
            })
            .clone()
    }

    #[cfg(unix)]
    fn write_executable(path: &Path, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(path, script).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    pub(crate) fn with_local_transport_and_spawns(
        target: &RemoteTarget,
        run: impl FnOnce(&str, &dyn Fn() -> usize),
    ) {
        let agent_bin = real_agent_binary();
        let fixture = tempfile::tempdir().unwrap();
        let home_dir = fixture.path().join("home");
        std::fs::create_dir_all(&home_dir).unwrap();
        let spawn_log = fixture.path().join("spawns.log");
        let ssh_script = fixture.path().join("fake-ssh.sh");

        write_executable(
            &ssh_script,
            &format!(
                "#!/bin/sh\nset -eu\nprintf 'spawn\\n' >> {}\nlast=''\nfor arg in \"$@\"; do last=\"$arg\"; done\nexport HOME={}\nexec sh -c \"$last\"\n",
                shell_quote(&spawn_log.to_string_lossy()),
                shell_quote(&home_dir.to_string_lossy()),
            ),
        );

        let store = agent_store::AgentStoreConfig {
            cache_root: fixture.path().join("cache"),
            allow_download: false,
            dev_binary_override: Some(agent_bin),
            ..agent_store::AgentStoreConfig::default()
        };
        let pool = Arc::new(agent_pool::AgentPool::new(
            store,
            Duration::from_secs(60),
            Some(ssh_script.to_string_lossy().into_owned()),
        ));

        let identity = operations::target_identity(target);
        assert!(local_pools()
            .lock()
            .unwrap()
            .insert(identity.clone(), pool.clone())
            .is_none());

        struct Cleanup(String, Arc<agent_pool::AgentPool>);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                local_pools().lock().unwrap().remove(&self.0);
                let _ = self.1.shutdown_all();
            }
        }
        let _cleanup = Cleanup(identity, pool);
        let spawns = || {
            std::fs::read_to_string(&spawn_log)
                .map(|text| text.lines().filter(|l| !l.is_empty()).count())
                .unwrap_or(0)
        };
        let home_str = home_dir.to_string_lossy().into_owned();
        run(&home_str, &spawns);
    }

    #[cfg(unix)]
    pub(crate) fn with_local_transport(target: &RemoteTarget, run: impl FnOnce(&str)) {
        with_local_transport_and_spawns(target, |home, _| run(home));
    }

    #[cfg(unix)]
    pub(super) fn write_with_versions(
        target: &RemoteTarget,
        versions: transactions::Versions,
        run: impl FnOnce(),
    ) {
        let request = operations::Request {
            request_id: Uuid::new_v4().to_string(),
            cancel_token: Uuid::new_v4().to_string(),
            target_id: target.id.clone(),
            target_revision: Some(target.updated_at),
            kind: operations::Kind::Write,
            priority: operations::Priority::Interactive,
            deadline_unix_ms: (SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_millis()
                + 120_000) as u64,
            refresh: true,
            expected_files: versions,
            deadline_ceiling_ms: None,
        };
        let lease =
            operations::register("local-transport-test", request, operations::Kind::Write).unwrap();
        operations::scoped(lease.context.clone(), run);
    }

    fn gate_target(host: &str) -> RemoteTarget {
        RemoteTarget {
            id: host.into(),
            name: host.into(),
            host: host.into(),
            port: 22,
            user: "root".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[cfg(unix)]
    #[test]
    fn claude_remote_plugins_use_native_files_and_commands_on_the_selected_host() {
        let target = gate_target(&format!("claude-plugins-{}.invalid", Uuid::new_v4()));
        with_local_transport(&target, |home| {
            let root = format!("{home}/.claude/plugins/review");
            for folder in [".claude-plugin", "agents", "skills/check", "hooks"] {
                std::fs::create_dir_all(format!("{root}/{folder}")).unwrap();
            }
            std::fs::write(format!("{root}/.claude-plugin/plugin.json"), r#"{"description":"Review tools","author":{"name":"Fixture"}}"#).unwrap();
            let agent = format!("{root}/agents/reviewer.md");
            std::fs::write(&agent, "---\nname: reviewer\ndescription: Review changes\n---\nreview body").unwrap();
            std::fs::write(format!("{root}/skills/check/SKILL.md"), "---\nname: check\n---\ncheck body").unwrap();
            std::fs::write(format!("{root}/hooks/hooks.json"), r#"{"hooks":{"PostToolUse":[{}]}}"#).unwrap();
            std::fs::write(format!("{home}/.claude/plugins/installed_plugins.json"), serde_json::json!({
                "version": 2, "plugins": {"review@market": [{"scope": "user", "installPath": root}]},
            }).to_string()).unwrap();
            std::fs::create_dir_all(format!("{home}/.local/bin")).unwrap();
            write_executable(Path::new(&format!("{home}/.local/bin/claude")), r#"#!/bin/sh
set -eu
if [ "$1" = "--version" ]; then printf '2.1.332 (Claude Code)\n'; exit 0; fi
[ "$PWD" = "$HOME" ]
[ "$CLAUDE_CONFIG_DIR" = "$HOME/.claude" ]
[ "$*" = "plugin disable review@market --scope user --json" ]
printf '{"enabledPlugins":{"review@market":false}}' > "$CLAUDE_CONFIG_DIR/settings.json"
"#);
            let snapshot = load_resource_store(&target, "claude_code", "plugins").unwrap();
            let mut request: crate::resources::plugins::PluginRequest = serde_json::from_value(serde_json::json!({
                "target": snapshot["snapshot"]["target"], "baseline": snapshot["snapshot"]["baseline"],
                "action": "disable", "source": "review@market", "trusted": false,
            })).unwrap();
            let detail = plugin_resources::inspect(&target, &request.target, "review@market", "user", None).unwrap();
            assert_eq!(detail["manifest"]["author"], "Fixture");
            assert_eq!(detail["items"].as_array().unwrap().len(), 3);
            assert!(detail["items"].as_array().unwrap().iter().any(|item| item["name"] == "PostToolUse"));
            let file = plugin_resources::inspect(&target, &request.target, "review@market", "user", Some(&agent)).unwrap();
            assert!(file["content"].as_str().unwrap().ends_with("review body"));
            assert!(plugin_resources::inspect(&target, &request.target, "review@market", "user", Some("/etc/passwd")).is_err());
            let result = plugin_resources::operate(&target, &request).unwrap();
            assert_eq!(result.status, "native_command_completed");
            assert_eq!(result.snapshot.unwrap().entries[0].enabled, Some(false));
            assert!(plugin_resources::operate(&target, &request).is_err());
            request.baseline.clear();
            assert!(plugin_resources::operate(&target, &request).is_err());
        });
    }

    #[cfg(unix)]
    #[test]
    fn single_persistent_channel_serves_probe_dirs_tools_resources_rules_and_reads() {
        let target = gate_target(&format!("e2e-reuse-{}.invalid", Uuid::new_v4()));
        with_local_transport_and_spawns(&target, |home, spawns| {
            let probe = probe_target(&target).unwrap();
            assert!(probe.reachable);
            assert_eq!(probe.home.as_deref(), Some(home));
            assert_eq!(probe.os.as_deref(), Some("linux"));
            assert_eq!(spawns(), 1);

            let project = format!("{home}/workspace");
            create_directory(&target, &project).unwrap();
            let listed = list_directories(&target, home).unwrap();
            assert!(listed.items.contains(&project));

            // Load and save tool store with CAS observation in single bundle RPC.
            let ctx = operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
            let mut store = operations::scoped(ctx.clone(), || {
                load_scoped_tool_store(&target, "codex", "global", None)
            })
            .unwrap();
            let versions = ctx.file_versions();
            store
                .current_files
                .insert("settings".into(), "model = \"gpt-5\"\n".into());
            write_with_versions(&target, versions, || {
                save_tool_store(&target, "codex", &store).unwrap();
            });
            let loaded = load_tool_store(&target, "codex").unwrap();
            assert_eq!(
                loaded.current_files.get("settings").map(String::as_str),
                Some("model = \"gpt-5\"\n")
            );

            // Read raw file directly via fs.read_file.
            let bytes = read_file(&target, &format!("{home}/.codex/config.toml")).unwrap();
            assert_eq!(bytes, b"model = \"gpt-5\"\n");

            // All of the above reused the EXACT same single persistent SSH channel.
            assert_eq!(
                spawns(),
                1,
                "multiple non-terminal RPCs must reuse one persistent ssh -T channel"
            );
        });
    }

    #[cfg(unix)]
    #[test]
    fn missing_and_empty_resource_management_files_read_then_save_with_matching_versions() {
        let target = gate_target(&format!("first-resource-{}.invalid", Uuid::new_v4()));
        with_local_transport(&target, |home| {
            for kind in ["mcp", "skills"] {
                let path = format!("$HOME/.cliora/resources/codex/{kind}.json");
                for empty in [false, true] {
                    let _ = std::fs::remove_dir_all(format!("{home}/.cliora/resources"));
                    let _ = std::fs::remove_dir_all(format!("{home}/.codex"));
                    std::fs::create_dir_all(format!("{home}/.cliora/resources/codex")).unwrap();
                    if empty {
                        std::fs::write(
                            format!("{home}/.cliora/resources/codex/{kind}.json"),
                            b"",
                        )
                        .unwrap();
                    }
                    read_cache::invalidate(&target.id);
                    let context =
                        operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
                    let mut store = operations::scoped(context.clone(), || {
                        load_resource_store(&target, "codex", kind)
                    })
                    .unwrap();
                    let versions = context.file_versions();
                    assert_eq!(
                        versions[&path],
                        if empty {
                            transactions::digest(b"")
                        } else {
                            "missing".into()
                        }
                    );
                    if kind == "skills" {
                        store["documents"] = serde_json::json!({
                            "$HOME/.codex/skills/first/SKILL.md": "---\nname: first\ndescription: first skill\n---\nbody"
                        });
                    } else {
                        store = serde_json::json!({
                            "entries": [{"name": "first", "transport": "stdio", "command": "node", "args": []}]
                        });
                    }
                    write_with_versions(&target, versions, || {
                        save_resource_store(&target, "codex", kind, &store).unwrap()
                    });
                    let saved = load_resource_store(&target, "codex", kind).unwrap();
                    assert_eq!(
                        saved["entries"].as_array().unwrap().len(),
                        1,
                        "{kind}, empty={empty}"
                    );
                }
            }
        });
    }

    #[cfg(unix)]
    #[test]
    fn two_full_skill_inventories_use_canonical_versions_and_allow_single_cli_save() {
        let target = gate_target(&format!("large-skills-{}.invalid", Uuid::new_v4()));
        with_local_transport(&target, |home| {
            for cli in ["codex", "grok"] {
                for i in 0..128 {
                    let dir = format!("{home}/.{cli}/skills/skill-{i}");
                    std::fs::create_dir_all(&dir).unwrap();
                    std::fs::write(
                        format!("{dir}/SKILL.md"),
                        format!("---\nname: skill-{i}\ndescription: fixture\n---\nbody"),
                    )
                    .unwrap();
                }
            }
            let context =
                operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
            let inventory = operations::scoped(context.clone(), || {
                load_resource_stores(&target, &["codex".into(), "grok".into()], "skills")
            })
            .unwrap();
            let versions = context.file_versions();
            assert_eq!(versions.len(), 258);
            assert!(versions.keys().all(|path| path.starts_with("$HOME/")));
            let mut store = inventory["stores"]["codex"].clone();
            assert_eq!(store["entries"].as_array().unwrap().len(), 128);
            let key = store["documents"]
                .as_object()
                .unwrap()
                .keys()
                .next()
                .unwrap()
                .clone();
            store["documents"][&key] =
                serde_json::json!("---\nname: changed\ndescription: changed\n---\nchanged body");
            write_with_versions(&target, versions, || {
                save_resource_store(&target, "codex", "skills", &store).unwrap()
            });
            let updated = std::fs::read_to_string(&key).unwrap();
            assert!(updated.ends_with("changed body"));
        });
    }

    #[cfg(unix)]
    #[test]
    fn write_domain_invalidation_keeps_unrelated_domains_warm() {
        let target = gate_target(&format!("domain-cache-{}.invalid", Uuid::new_v4()));
        with_local_transport(&target, |home| {
            let sub = format!("{home}/proj");
            std::fs::create_dir_all(&sub).unwrap();
            let first_dirs = list_directories(&target, home).unwrap();
            assert!(first_dirs.items.contains(&sub));

            // Save a library item: should invalidate LibraryAndRules ONLY, leaving Directories warm.
            let ctx = operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
            let _ = operations::scoped(ctx.clone(), || {
                list_library(&target, crate::library::LibraryKind::Rule, "")
            })
            .unwrap();
            let versions = ctx.file_versions();
            write_with_versions(&target, versions, || {
                save_library(
                    &target,
                    crate::library::LibraryDraft {
                        id: None,
                        kind: crate::library::LibraryKind::Rule,
                        title: "Rule 1".into(),
                        body: "Body 1".into(),
                        category: "ops".into(),
                        project_id: None,
                        expected_version: None,
                    },
                )
                .unwrap();
            });

            // Mutate filesystem behind cache; Directories cache must still serve cached list!
            std::fs::create_dir_all(format!("{home}/unseen-while-cached")).unwrap();
            let cached_dirs = list_directories(&target, home).unwrap();
            assert_eq!(
                cached_dirs.items,
                first_dirs.items,
                "saving library must not evict Directories cache"
            );

            // Creating a directory invalidates Directories cache so the new listing reflects both.
            create_directory(&target, &format!("{home}/created")).unwrap();
            let refreshed = list_directories(&target, home).unwrap();
            assert!(refreshed.items.iter().any(|p| p.ends_with("/created")));
            assert!(refreshed
                .items
                .iter()
                .any(|p| p.ends_with("/unseen-while-cached")));
        });
    }

    #[cfg(unix)]
    #[test]
    fn remote_agents_read_and_write_in_single_bundle_without_n_plus_1() {
        let target = gate_target(&format!("agents-bundle-{}.invalid", Uuid::new_v4()));
        with_local_transport_and_spawns(&target, |home, spawns| {
            let dir = format!("{home}/.claude/agents");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(format!("{dir}/reviewer.md"), "---\nname: reviewer\n---\nbody").unwrap();

            let ctx = operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
            let value = operations::scoped(ctx.clone(), || {
                load_resource_store(&target, "claude_code", "agents")
            })
            .unwrap();
            let entries = value["snapshot"]["entries"].as_array().unwrap();
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0]["name"], "reviewer");
            assert_eq!(spawns(), 1);
        });
    }

    #[test]
    fn remote_cwd_fails_by_name_on_undeclared_adapters_and_keeps_unchanged_cwd() {
        let on_disk = serde_json::json!({
            "entries": [{"name": "existing", "transport": "stdio", "command": "node", "cwd": "/srv/work"}]
        });
        let unchanged = serde_json::json!({
            "entries": [{"name": "existing", "transport": "stdio", "command": "node", "cwd": "/srv/work"}]
        });
        assert!(check_remote_mcp_cwd(false, Some(&on_disk), &unchanged).is_ok());

        let added = serde_json::json!({
            "entries": [{"name": "new-srv", "transport": "stdio", "command": "node", "cwd": "/srv/other"}]
        });
        let err = check_remote_mcp_cwd(false, Some(&on_disk), &added).unwrap_err();
        assert!(err.contains("new-srv"));
        assert!(check_remote_mcp_cwd(true, Some(&on_disk), &added).is_ok());
    }

    #[test]
    fn saving_mcp_replaces_only_the_server_table() {
        let original = "model = \"gpt-5\"\n[mcp_servers.old]\ncommand = \"old\"\n";
        let value = serde_json::json!({
            "entries": [{"name": "fresh", "transport": "stdio", "command": "node", "args": ["a.js"]}]
        });
        let rendered = String::from_utf8(render_toml_mcp(original, &value).unwrap()).unwrap();
        assert!(rendered.contains("model = \"gpt-5\""));
        assert!(rendered.contains("fresh"));
        assert!(!rendered.contains("old"));
    }

    #[test]
    fn malformed_native_mcp_is_an_issue_and_keeps_cached_entries() {
        let stored = serde_json::json!({
            "entries": [{"name": "cached"}],
            "definitions": [{"name": "cached"}]
        });
        let reconciled = reconcile_mcp_store_for("codex", RemoteOs::Linux, &stored, "not = [toml");
        assert_eq!(reconciled["stale"], true);
        assert_eq!(reconciled["entries"][0]["name"], "cached");
        assert_eq!(reconciled["issues"][0]["kind"], "mcp_parse");
    }

    #[test]
    fn ssh_abnormal_exit_keeps_dispatched_writes_uncertain() {
        for exit_code in [Some(-1), None, Some(255), Some(256), Some(i32::MIN)] {
            let stage =
                classify_ssh_failure("Connection to fixture closed by remote host.", exit_code);
            assert_eq!(stage, "connect");
            for kind in [operations::Kind::Read, operations::Kind::Write] {
                let context = operations::Context::local(kind, Duration::from_secs(1));
                context.dispatched();
                let RemoteError::Operation(failure) =
                    context.failure_with_exit(stage, "Connection closed", exit_code)
                else {
                    panic!("missing typed failure");
                };
                assert_eq!(failure.reason, "connect");
                assert_eq!(
                    failure.outcome,
                    if kind == operations::Kind::Write {
                        "unknown"
                    } else {
                        "failed"
                    }
                );
            }
        }
    }

    #[test]
    fn rejects_shell_sensitive_target_fields() {
        let mut target = gate_target("ok.example.com");
        assert!(validate_target(&target).is_ok());
        target.host = "bad host".into();
        assert!(matches!(validate_target(&target), Err(RemoteError::InvalidHost)));
        target.host = "ok.example.com".into();
        target.user = "bad@user".into();
        assert!(matches!(validate_target(&target), Err(RemoteError::InvalidUser)));
    }

    #[test]
    fn saves_and_lists_target_and_project_including_windows_paths() {
        let db = Database::open(Path::new(":memory:")).unwrap();
        let saved = save_target(&db, gate_target("win.example.com")).unwrap();
        assert_eq!(list_targets(&db).unwrap().len(), 1);

        let win_project = save_project(
            &db,
            RemoteProject {
                id: String::new(),
                target_id: saved.id.clone(),
                name: "Win Repo".into(),
                path: "C:\\Users\\Alice\\My Repo".into(),
                preferred_tool: None,
                updated_at: 0,
            },
        )
        .unwrap();
        assert_eq!(win_project.path, "C:\\Users\\Alice\\My Repo");

        let posix_project = save_project(
            &db,
            RemoteProject {
                id: String::new(),
                target_id: saved.id.clone(),
                name: "Linux Repo".into(),
                path: "/srv/my repo".into(),
                preferred_tool: None,
                updated_at: 0,
            },
        )
        .unwrap();
        assert_eq!(posix_project.path, "/srv/my repo");

        assert!(save_project(
            &db,
            RemoteProject {
                id: String::new(),
                target_id: saved.id.clone(),
                name: "Bad".into(),
                path: "~/relative".into(),
                preferred_tool: None,
                updated_at: 0,
            },
        )
        .is_err());

        delete_project(&db, &win_project.id).unwrap();
        delete_target(&db, &saved.id).unwrap();
        assert!(list_targets(&db).unwrap().is_empty());
    }

    #[test]
    fn remote_rule_targets_resolve_anchors_per_remote_os() {
        assert_eq!(
            remote_rule_target_for("devin", crate::native::adapter::Scope::Global, None, RemoteOs::Windows).unwrap(),
            "$APPDATA/devin/AGENTS.md"
        );
        assert_eq!(
            remote_rule_target_for("devin", crate::native::adapter::Scope::Global, None, RemoteOs::Linux).unwrap(),
            "$HOME/.config/devin/AGENTS.md"
        );
        assert_eq!(
            remote_rule_target_for(
                "claude_code",
                crate::native::adapter::Scope::Project,
                Some("C:\\Users\\Alice\\My App"),
                RemoteOs::Windows
            )
            .unwrap(),
            "C:\\Users\\Alice\\My App\\CLAUDE.md"
        );
    }

    #[test]
    fn linux_session_prep_is_a_single_remote_command() {
        let prepared = with_linux_session_prep("codex --version");
        assert!(!prepared.contains('\n'));
        assert!(prepared.contains("tmux"));
        assert!(prepared.ends_with("codex --version"));
    }

    #[cfg(not(windows))]
    #[test]
    fn control_socket_paths_fit_macos_including_openssh_temporary_suffix() {
        let root = Path::new("/tmp/cliora/ssh");
        let path = control_socket_path(root, &gate_target("host.example")).unwrap();
        assert!(path.len() <= 80);
    }

    #[test]
    fn connection_args_use_one_auth_method_and_tolerate_a_slow_path() {
        let args = connection_args(&gate_target("host.example"));
        assert!(args.iter().any(|a| a == "StrictHostKeyChecking=yes"));
        assert!(args.iter().any(|a| a == "PreferredAuthentications=publickey"));
        assert!(args.iter().any(|a| a == "ServerAliveInterval=15"));
    }

    #[test]
    fn windows_project_scope_agents_keep_canonical_backslash_disabled_and_enabled_paths() {
        let enabled_root = "C:\\Users\\Alice\\My App\\.claude\\agents";
        let disabled_root = remote_disabled_agent_root(enabled_root);
        assert_eq!(
            disabled_root,
            "C:\\Users\\Alice\\My App\\.claude\\.cliora-disabled-agents\\agents"
        );
        assert_eq!(
            remote_disabled_agent_root("C:\\agents"),
            "C:\\.cliora-disabled-agents\\agents"
        );
        assert_eq!(
            remote_disabled_agent_root("/srv/app/.claude/agents"),
            "/srv/app/.claude/.cliora-disabled-agents/agents"
        );
        assert_eq!(
            canonical_agent_path(
                "C:/Users/Alice/My App/.claude/agents/reviewer.md",
                enabled_root
            )
            .as_deref(),
            Some("C:\\Users\\Alice\\My App\\.claude\\agents\\reviewer.md")
        );
        assert_eq!(
            canonical_agent_path(
                "C:\\Users\\Alice\\My App\\.claude\\agents/reviewer.md",
                enabled_root
            )
            .as_deref(),
            Some("C:\\Users\\Alice\\My App\\.claude\\agents\\reviewer.md")
        );

        let previous = serde_json::json!({
            "snapshot": {
                "target": {
                    "toolId": "claude_code",
                    "scope": "project",
                    "projectPath": "C:\\Users\\Alice\\My App"
                },
                "entries": [{
                    "name": "reviewer",
                    "path": "C:/Users/Alice/My App/.claude/agents/reviewer.md",
                    "enabled": true,
                    "readOnly": false,
                    "content": "---\nname: reviewer\n---\nbody"
                }]
            }
        });
        let next = serde_json::json!({
            "snapshot": {
                "target": {
                    "toolId": "claude_code",
                    "scope": "project",
                    "projectPath": "C:\\Users\\Alice\\My App"
                },
                "entries": [{
                    "name": "reviewer",
                    "path": "C:/Users/Alice/My App/.claude/agents/reviewer.md",
                    "enabled": false,
                    "readOnly": false,
                    "content": "---\nname: reviewer\n---\nbody"
                }]
            }
        });
        let upload = materialize_remote_agents_for(
            "claude_code",
            RemoteOs::Windows,
            Some(&previous),
            &next,
        )
        .unwrap();
        assert_eq!(
            upload.removes,
            vec!["C:\\Users\\Alice\\My App\\.claude\\agents\\reviewer.md".to_owned()]
        );
        assert_eq!(upload.files.len(), 1);
        assert_eq!(
            upload.files[0].0,
            "C:\\Users\\Alice\\My App\\.claude\\.cliora-disabled-agents\\agents\\reviewer.md"
        );
    }

    #[test]
    fn probe_uses_ephemeral_pool_for_unsaved_key_and_temp_password_targets() {
        let mut unsaved = gate_target("unsaved.example");
        unsaved.id = String::new();
        assert!(probe_uses_ephemeral_pool(&unsaved, &unsaved));

        let mut whitespace = gate_target("blank.example");
        whitespace.id = "   ".into();
        assert!(probe_uses_ephemeral_pool(&whitespace, &whitespace));

        let saved = gate_target("saved.example");
        let mut temp_creds = saved.clone();
        temp_creds.id = "temp-cred-id".into();
        assert!(probe_uses_ephemeral_pool(&saved, &temp_creds));
        assert!(!probe_uses_ephemeral_pool(&saved, &saved));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_resource_store_or_mcp_config_never_silently_observes_missing() {
        let target = gate_target(&format!("symlink-resource-{}.invalid", Uuid::new_v4()));
        with_local_transport(&target, |home| {
            let store_dir = format!("{home}/.cliora/resources/codex");
            std::fs::create_dir_all(&store_dir).unwrap();
            let decoy = format!("{home}/decoy.json");
            std::fs::write(&decoy, "{}").unwrap();

            // 1. Symlinked store file must return an error and never record `missing` in CAS.
            let store_file = format!("{store_dir}/mcp.json");
            std::os::unix::fs::symlink(&decoy, &store_file).unwrap();
            let ctx = operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
            let res = operations::scoped(ctx.clone(), || {
                load_resource_store(&target, "codex", "mcp")
            });
            assert!(res.is_err(), "symlinked store file must fail loudly");
            assert!(
                !ctx.file_versions()
                    .contains_key("$HOME/.cliora/resources/codex/mcp.json"),
                "unsafe store must not be observed as missing in CAS"
            );

            // 2. Replace store with a regular file, symlink the native MCP config.
            std::fs::remove_file(&store_file).unwrap();
            std::fs::write(
                &store_file,
                r#"{"entries":[{"name":"cached"}],"definitions":[{"name":"cached"}]}"#,
            )
            .unwrap();
            std::fs::create_dir_all(format!("{home}/.codex")).unwrap();
            let mcp_config = format!("{home}/.codex/config.toml");
            std::os::unix::fs::symlink(&decoy, &mcp_config).unwrap();

            // Single-tool read propagates the error without observing `missing`.
            read_cache::invalidate(&target.id);
            let ctx = operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
            let single = operations::scoped(ctx.clone(), || {
                load_resource_store(&target, "codex", "mcp")
            });
            assert!(single.is_err(), "single-tool symlinked MCP config must fail");
            assert!(
                !ctx.file_versions().contains_key("$HOME/.codex/config.toml"),
                "unsafe MCP config must not be observed as missing in CAS"
            );

            // Multi-tool MCP inventory surfaces explicit stale + mcp_read issue for codex
            // without recording `missing` in CAS, while keeping other tools readable.
            read_cache::invalidate(&target.id);
            let ctx = operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
            let multi = operations::scoped(ctx.clone(), || {
                load_resource_stores(
                    &target,
                    &["codex".into(), "claude_code".into()],
                    "mcp",
                )
            })
            .unwrap();
            assert_eq!(multi["stores"]["codex"]["stale"], true);
            assert_eq!(multi["stores"]["codex"]["issues"][0]["kind"], "mcp_read");
            assert_eq!(multi["stores"]["codex"]["entries"][0]["name"], "cached");
            assert!(
                !ctx.file_versions().contains_key("$HOME/.codex/config.toml"),
                "multi-tool unsafe MCP config must not be observed as missing in CAS"
            );

            // 3. Symlinked agents store in seed_remote_agents must also fail loudly.
            let agents_dir = format!("{home}/.cliora/resources/claude_code");
            std::fs::create_dir_all(&agents_dir).unwrap();
            std::os::unix::fs::symlink(&decoy, format!("{agents_dir}/agents.json")).unwrap();
            read_cache::invalidate(&target.id);
            let ctx = operations::Context::local(operations::Kind::Read, Duration::from_secs(40));
            let agents_res = operations::scoped(ctx.clone(), || {
                load_resource_store(&target, "claude_code", "agents")
            });
            assert!(agents_res.is_err(), "symlinked agents store must fail loudly");
            assert!(
                !ctx.file_versions()
                    .contains_key("$HOME/.cliora/resources/claude_code/agents.json"),
                "unsafe agents store must not be observed as missing in CAS"
            );
        });
    }
}
