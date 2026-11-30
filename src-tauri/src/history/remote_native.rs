//! Remote records use the same native history parsers as the local machine.
//! Each adapter names the files under its remote anchor (`RemotePathAnchor`).
//! This module calls the persistent remote agent's native Rust + rusqlite
//! `history.presence` and `history.export` RPCs (zero `python3` or shell
//! fallback), copies a bounded slice into a temporary home, and parses it
//! in memory without writing into the local index.

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path};
use std::sync::Arc;

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::report::UsageTotals;
use super::{
    model_label, present_children, present_usage, HistoryDetail, HistorySession, EMPTY_SESSION,
};
use crate::adapters::{CliAdapter, Registry, RemoteHistoryLayout, RemoteOs, RemotePathAnchor};
use crate::remote::read_cache::CacheDomain;
use crate::remote::RemoteTarget;

const FILE_CAP: usize = 12 * 1024 * 1024;
const ARCHIVE_CAP: usize = 48 * 1024 * 1024;

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFailure {
    pub tool_id: String,
    pub message: String,
    pub remote: Option<crate::remote::operations::Failure>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySnapshot {
    pub sessions: Vec<HistorySession>,
    pub source_failures: Vec<SourceFailure>,
    pub available_sources: Vec<String>,
}

#[derive(Clone, serde::Serialize)]
struct SourceSnapshot {
    fingerprint: String,
    details: Arc<Vec<HistoryDetail>>,
    warning: Option<String>,
}

impl From<Vec<HistoryDetail>> for SourceSnapshot {
    fn from(details: Vec<HistoryDetail>) -> Self {
        Self {
            fingerprint: String::new(),
            details: Arc::new(details),
            warning: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryPresenceResponse {
    present: BTreeMap<String, bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryExportResponse {
    status: String,
    fingerprint: String,
    #[serde(default)]
    partial: Vec<String>,
    #[serde(default)]
    unread: Vec<String>,
}

pub fn list(
    registry: &Registry,
    target: &RemoteTarget,
    refresh: bool,
) -> Result<Vec<HistorySession>, String> {
    let snapshot = list_snapshot(registry, target, refresh)?;
    if snapshot.sessions.is_empty() && !snapshot.source_failures.is_empty() {
        return Err(snapshot
            .source_failures
            .into_iter()
            .map(|failure| format!("{}: {}", failure.tool_id, failure.message))
            .collect::<Vec<_>>()
            .join("；"));
    }
    Ok(snapshot.sessions)
}

pub fn list_snapshot(
    registry: &Registry,
    target: &RemoteTarget,
    refresh: bool,
) -> Result<HistorySnapshot, String> {
    let os = crate::remote::target_os(target).map_err(|error| error.to_string())?;
    let (sessions, source_failures) = snapshot_for_os(registry, target, os, refresh)?;
    let available_sources = registry
        .iter()
        .filter(|adapter| {
            adapter.history_supported() && adapter.remote_history_layout_for(os).is_some()
        })
        .map(|adapter| adapter.id().to_owned())
        .collect();
    Ok(HistorySnapshot {
        sessions,
        source_failures,
        available_sources,
    })
}

pub fn detail(
    registry: &Registry,
    target: &RemoteTarget,
    id: &str,
) -> Result<HistoryDetail, String> {
    let tool = id
        .strip_prefix(&format!("remote-native:{}:", target.id))
        .and_then(|suffix| suffix.split(':').next())
        .ok_or("会话不属于当前主机")?;
    let adapter = registry
        .get(tool)
        .filter(|adapter| {
            adapter.history_supported()
                && [RemoteOs::Linux, RemoteOs::MacOs, RemoteOs::Windows]
                    .into_iter()
                    .any(|os| adapter.remote_history_layout_for(os).is_some())
        })
        .ok_or("当前历史来源不可用")?;
    let owned = target.clone();
    let details = crate::remote::read_cache::read_shared_in_domain(
        target,
        CacheDomain::History,
        &format!("history:{}", adapter.id()),
        false,
        move || fetch_source(adapter, &owned).map_err(crate::remote::RemoteError::Storage),
    )
    .map_err(|error| error.to_string())?;
    details
        .details
        .iter()
        .find(|item| item.session.id == id)
        .cloned()
        .ok_or_else(|| "会话已从当前主机的记录中移除".to_owned())
}

fn snapshot_for_os(
    registry: &Registry,
    target: &RemoteTarget,
    os: RemoteOs,
    refresh: bool,
) -> Result<(Vec<HistorySession>, Vec<SourceFailure>), String> {
    let present = source_presence(registry, target, os, refresh)?;
    snapshot_with_loader_for_os(
        registry,
        target,
        os,
        refresh,
        Arc::new(move |adapter, target| {
            if present.get(adapter.id()) == Some(&false) {
                Ok(Vec::new().into())
            } else {
                fetch_source_for_os(adapter, target, os)
            }
        }),
    )
}

fn source_presence(
    registry: &Registry,
    target: &RemoteTarget,
    os: RemoteOs,
    refresh: bool,
) -> Result<BTreeMap<String, bool>, String> {
    let mut sources = Vec::new();
    for adapter in registry.iter().filter(|adapter| adapter.history_supported()) {
        let Some(layout) = adapter.remote_history_layout_for(os) else {
            continue;
        };
        let anchor = adapter.remote_history_anchor_for(os);
        let alternatives: Vec<&str> = std::iter::once(layout.relative)
            .chain(layout.fallbacks.iter().copied())
            .collect();
        if alternatives.iter().any(|relative| !valid_relative(relative)) {
            return Err("远程历史来源无效".into());
        }
        sources.push(serde_json::json!({
            "id": adapter.id(),
            "anchor": anchor,
            "alternatives": alternatives,
        }));
    }
    if sources.is_empty() {
        return Ok(BTreeMap::new());
    }
    let owned = target.clone();
    crate::remote::read_cache::read_in_domain(
        target,
        CacheDomain::History,
        "history:source-presence",
        refresh,
        move || {
            let response = crate::remote::agent_call(
                &owned,
                "history.presence",
                &serde_json::json!({ "sources": sources }),
                &[],
            )?;
            let parsed: HistoryPresenceResponse = serde_json::from_value(response.meta)
                .map_err(|_| crate::remote::RemoteError::Storage("远程历史目录响应无效".into()))?;
            Ok(parsed.present)
        },
    )
    .map_err(|error| error.to_string())
}

type SourceLoader =
    Arc<dyn Fn(&dyn CliAdapter, &RemoteTarget) -> Result<SourceSnapshot, String> + Send + Sync>;

#[cfg(test)]
fn snapshot_with_loader(
    registry: &Registry,
    target: &RemoteTarget,
    refresh: bool,
    loader: SourceLoader,
) -> Result<(Vec<HistorySession>, Vec<SourceFailure>), String> {
    snapshot_with_loader_for_os(registry, target, RemoteOs::Linux, refresh, loader)
}

fn snapshot_with_loader_for_os(
    registry: &Registry,
    target: &RemoteTarget,
    os: RemoteOs,
    refresh: bool,
    loader: SourceLoader,
) -> Result<(Vec<HistorySession>, Vec<SourceFailure>), String> {
    let context = crate::remote::operations::current().unwrap_or_else(|| {
        crate::remote::operations::Context::local(
            crate::remote::operations::Kind::Read,
            std::time::Duration::from_secs(40),
        )
    });
    context.bind(target).map_err(|error| error.to_string())?;
    let adapters: Vec<_> = registry
        .iter()
        .filter(|adapter| {
            adapter.history_supported() && adapter.remote_history_layout_for(os).is_some()
        })
        .collect();
    let mut details = Vec::new();
    let mut failures = Vec::new();
    // Persistent multiplexed agent supports up to 8 concurrent RPCs per host;
    // running 4 sources concurrently keeps refresh fast while leaving foreground slots free.
    for batch in adapters.chunks(4) {
        let results = std::thread::scope(|scope| {
            let jobs: Vec<_> = batch
                .iter()
                .map(|adapter| {
                    let context = context.read_child(
                        std::time::Duration::from_secs(20).min(context.remaining()),
                    );
                    let loader = loader.clone();
                    let adapter = *adapter;
                    scope.spawn(move || {
                        crate::remote::operations::scoped(context, || {
                            let target_owned = target.clone();
                            crate::remote::read_cache::read_shared_in_domain(
                                target,
                                CacheDomain::History,
                                &format!("history:{}", adapter.id()),
                                refresh,
                                move || {
                                    loader(adapter, &target_owned)
                                        .map_err(crate::remote::RemoteError::Storage)
                                },
                            )
                            .map_err(|error| error.to_string())
                        })
                    })
                })
                .collect();
            jobs.into_iter()
                .map(|job| {
                    job.join()
                        .unwrap_or_else(|_| Err("历史来源读取意外中断".into()))
                })
                .collect::<Vec<_>>()
        });
        for (adapter, result) in batch.iter().zip(results) {
            match result {
                Ok(rows) => {
                    details.extend(rows.details.iter().map(|row| row.session.clone()));
                    if let Some(message) = &rows.warning {
                        failures.push(SourceFailure {
                            tool_id: adapter.id().into(),
                            message: message.clone(),
                            remote: None,
                        });
                    }
                }
                Err(message) => {
                    let remote = message
                        .strip_prefix("cliora:remote:")
                        .and_then(|encoded| {
                            serde_json::from_str::<crate::remote::operations::Failure>(encoded).ok()
                        });
                    let message = remote
                        .as_ref()
                        .map(|failure| format!("{} {}", failure.message, failure.action))
                        .unwrap_or(message);
                    if let Some(previous) =
                        crate::remote::read_cache::previous_shared::<SourceSnapshot>(
                            target,
                            &format!("history:{}", adapter.id()),
                        )
                    {
                        details.extend(previous.details.iter().map(|detail| {
                            let mut session = detail.session.clone();
                            session.stale = true;
                            session
                        }));
                    }
                    failures.push(SourceFailure {
                        tool_id: adapter.id().into(),
                        message,
                        remote,
                    });
                }
            }
        }
        context.check().map_err(|error| error.to_string())?;
    }
    details.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| left.id.cmp(&right.id))
    });
    Ok((details, failures))
}

pub(crate) fn resume_sessions(
    adapter: &dyn CliAdapter,
    target: &RemoteTarget,
) -> Result<Vec<HistorySession>, String> {
    let snapshot = fetch_source(adapter, target)?;
    if let Some(warning) = snapshot.warning {
        return Err(warning);
    }
    Ok(snapshot
        .details
        .iter()
        .map(|detail| detail.session.clone())
        .collect())
}

fn fetch_source(
    adapter: &dyn CliAdapter,
    target: &RemoteTarget,
) -> Result<SourceSnapshot, String> {
    let os = crate::remote::target_os(target).map_err(|error| error.to_string())?;
    fetch_source_for_os(adapter, target, os)
}

fn build_export_params(
    layout: RemoteHistoryLayout,
    anchor: RemotePathAnchor,
    previous: &str,
) -> Result<serde_json::Value, String> {
    if !valid_relative(layout.relative)
        || layout.fallbacks.len() > 4
        || layout
            .fallbacks
            .iter()
            .any(|path| !valid_relative(path))
        || previous.len() > 64
        || !previous.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("远程历史来源无效".into());
    }
    let mut layout_json = serde_json::to_value(layout).map_err(|error| error.to_string())?;
    if let Some(obj) = layout_json.as_object_mut() {
        obj.insert(
            "anchor".into(),
            serde_json::to_value(anchor).map_err(|error| error.to_string())?,
        );
    }
    Ok(serde_json::json!({
        "layout": layout_json,
        "previous": previous,
    }))
}

fn fetch_source_for_os(
    adapter: &dyn CliAdapter,
    target: &RemoteTarget,
    os: RemoteOs,
) -> Result<SourceSnapshot, String> {
    let layout = adapter
        .remote_history_layout_for(os)
        .ok_or("未声明远程历史来源")?;
    let anchor = adapter.remote_history_anchor_for(os);
    let previous = crate::remote::read_cache::previous_shared::<SourceSnapshot>(
        target,
        &format!("history:{}", adapter.id()),
    );
    let stamp = previous
        .as_ref()
        .filter(|previous| previous.warning.is_none())
        .map(|previous| previous.fingerprint.as_str())
        .unwrap_or("");
    let params = build_export_params(layout, anchor, stamp)?;
    let response = crate::remote::agent_call(target, "history.export", &params, &[])
        .map_err(|error| error.to_string())?;
    decode_rpc_source(
        adapter,
        layout,
        target,
        response.meta,
        &response.binary,
        previous.as_deref(),
    )
}

fn decode_rpc_source(
    adapter: &dyn CliAdapter,
    layout: RemoteHistoryLayout,
    target: &RemoteTarget,
    meta_value: serde_json::Value,
    binary: &[u8],
    previous: Option<&SourceSnapshot>,
) -> Result<SourceSnapshot, String> {
    let meta: HistoryExportResponse =
        serde_json::from_value(meta_value).map_err(|_| "远程历史归档头无效".to_owned())?;
    if meta.status == "unchanged" {
        return previous
            .filter(|prev| prev.fingerprint == meta.fingerprint)
            .cloned()
            .ok_or_else(|| "远程历史缓存已失效，请刷新".into());
    }
    if meta.status != "exported" {
        return Err("远程历史导出状态无效".into());
    }
    if meta.fingerprint.len() != 64 || !meta.fingerprint.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("远程历史版本无效".into());
    }
    let mut archive = Vec::new();
    if !binary.is_empty() {
        let limit = ARCHIVE_CAP + 1024 * 1024;
        flate2::read::GzDecoder::new(binary)
            .take(limit as u64 + 1)
            .read_to_end(&mut archive)
            .map_err(|error| format!("远程历史解压失败：{error}"))?;
        if archive.len() > limit {
            return Err("远程历史解压超出上限".into());
        }
    }
    let home = tempfile::Builder::new()
        .prefix("cliora-remote-history-")
        .tempdir()
        .map_err(|error| error.to_string())?;
    let files = decode_archive(&archive, layout.relative)?;
    write_tree(home.path(), &files)?;
    let (mut details, errors) = sessions_from_home_report(
        adapter,
        home.path(),
        &target.id,
        &meta.partial,
        layout.sqlite.is_none(),
    )?;
    if !errors.is_empty() {
        if let Some(previous) = previous {
            let found = details
                .iter()
                .map(|detail| detail.session.id.clone())
                .collect::<std::collections::HashSet<_>>();
            details.extend(
                previous
                    .details
                    .iter()
                    .filter(|detail| !found.contains(&detail.session.id))
                    .map(|detail| {
                        let mut retained = detail.clone();
                        retained.session.stale = true;
                        retained
                    }),
            );
        }
    }
    let warning = errors
        .first()
        .map(|error| format!("{} 条会话读取失败：{error}", errors.len()))
        .or_else(|| {
            meta.unread
                .first()
                .map(|path| format!("{} 个历史附属文件未能读取：{path}", meta.unread.len()))
        });
    Ok(SourceSnapshot {
        fingerprint: meta.fingerprint,
        details: Arc::new(details),
        warning,
    })
}

fn valid_relative(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.starts_with('/')
        && !value.contains('\\')
        && value.split('/').all(|segment| {
            !segment.is_empty()
                && segment != "."
                && segment != ".."
                && segment
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        })
}

pub(crate) fn decode_archive<'a>(
    bytes: &'a [u8],
    relative: &str,
) -> Result<Vec<(String, &'a [u8])>, String> {
    if !valid_relative(relative) {
        return Err("远程历史目录无效".into());
    }
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    let mut rest = bytes;
    let mut total = 0usize;
    loop {
        if rest.is_empty() || rest.starts_with(b"Z\n") {
            break;
        }
        if !rest.starts_with(b"F\n") {
            return Err("远程历史归档格式无效".into());
        }
        rest = &rest[2..];
        let path_end = rest
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or("远程历史归档被截断")?;
        let path =
            std::str::from_utf8(&rest[..path_end]).map_err(|_| "远程历史路径无效".to_owned())?;
        if !archive_path_allowed(path, relative) {
            return Err("远程历史路径无效".into());
        }
        rest = &rest[path_end + 1..];
        let size_end = rest
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or("远程历史归档被截断")?;
        let size_text = std::str::from_utf8(&rest[..size_end])
            .map_err(|_| "远程历史归档格式无效".to_owned())?;
        let size: usize = size_text
            .parse()
            .map_err(|_| "远程历史归档格式无效".to_owned())?;
        if size > FILE_CAP {
            return Err("远程历史文件超出读取上限".into());
        }
        rest = &rest[size_end + 1..];
        if rest.len() < size {
            return Err("远程历史归档被截断".into());
        }
        total = total.saturating_add(size);
        if total > ARCHIVE_CAP {
            return Err("远程历史超出读取上限".into());
        }
        files.push((path.to_owned(), &rest[..size]));
        rest = &rest[size..];
    }
    Ok(files)
}

fn archive_path_allowed(path: &str, relative: &str) -> bool {
    if path.contains('\\') || path.starts_with('/') || path.contains('\0') {
        return false;
    }
    if path
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return false;
    }
    path == relative || path.starts_with(&format!("{relative}/"))
}

fn write_tree(home: &Path, files: &[(String, &[u8])]) -> Result<(), String> {
    for (path, bytes) in files {
        let relative = Path::new(path);
        if relative.is_absolute()
            || relative.components().any(|component| {
                matches!(
                    component,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return Err("远程历史路径无效".into());
        }
        let destination = home.join(relative);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("无法写入远程历史：{error}"))?;
        }
        fs::write(&destination, bytes).map_err(|error| format!("无法写入远程历史：{error}"))?;
    }
    Ok(())
}

#[cfg(test)]
fn sessions_from_home(
    adapter: &dyn CliAdapter,
    home: &Path,
    target_id: &str,
) -> Result<Vec<HistoryDetail>, String> {
    let clear_usage_when_clipped = adapter
        .remote_history_layout_for(RemoteOs::current())
        .is_some_and(|layout| layout.sqlite.is_none());
    sessions_from_home_report(adapter, home, target_id, &[], clear_usage_when_clipped)
        .map(|(details, _)| details)
}

fn sessions_from_home_report(
    adapter: &dyn CliAdapter,
    home: &Path,
    target_id: &str,
    truncated: &[String],
    clear_usage_when_clipped: bool,
) -> Result<(Vec<HistoryDetail>, Vec<String>), String> {
    // A local account context must never redirect a remote mirror into local files.
    let _account_context = crate::accounts::selection::enter(None);
    let context = crate::remote::operations::current();
    let cancelled = || context.as_ref().is_some_and(|context| context.check().is_err());
    let sources = adapter.history_sources_controlled(home, &cancelled)?;
    let mut details = Vec::new();
    let mut errors = Vec::new();
    for source in sources {
        if let Some(context) = &context {
            context.check().map_err(|error| error.to_string())?;
        }
        if !source.path.starts_with(home) {
            errors.push("会话源不属于远程快照".into());
            continue;
        }
        if let Some(error) = &source.fingerprint_error {
            errors.push(error.clone());
            continue;
        }
        let parsed = adapter.parse_history_controlled(&source, &cancelled);
        if let Some(context) = &context {
            context.check().map_err(|error| error.to_string())?;
        }
        let mut parsed = match parsed {
            Ok(parsed) => parsed,
            Err(error) if error == EMPTY_SESSION => continue,
            Err(error) => {
                errors.push(error);
                continue;
            }
        };
        let relative = source
            .path
            .strip_prefix(home)
            .unwrap_or(source.path.as_path());
        let relative_key = relative
            .components()
            .map(|part| part.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/");
        let identities = parsed
            .native_id
            .iter()
            .map(String::as_str)
            .chain(parsed.children.iter().map(|child| child.key.as_str()))
            .collect::<Vec<_>>();
        let clipped = truncated.iter().any(|path| {
            path == &relative_key
                || path.split('/').any(|segment| {
                    identities.contains(&segment)
                        || identities.contains(&segment.trim_end_matches(".db"))
                })
        });
        parsed.partial |= clipped;
        if clipped && clear_usage_when_clipped {
            parsed.usage.clear();
        }
        let key = parsed.native_id.clone().unwrap_or(relative_key);
        let digest = format!(
            "{:x}",
            Sha256::digest(format!("{}:{key}", adapter.id()).as_bytes())
        );
        let id = format!("remote-native:{target_id}:{}:{digest}", adapter.id());
        let message_count = parsed.messages.len();
        let usage_count = parsed.usage.len();
        let totals = totals_of(&parsed.usage);
        details.push(HistoryDetail {
            session: HistorySession {
                id,
                tool_id: adapter.id().to_owned(),
                native_id: parsed.native_id,
                title: parsed.title,
                cwd: parsed.cwd,
                model: model_label(parsed.model),
                project_id: None,
                started_at: parsed.started_at,
                updated_at: parsed.updated_at,
                favorite: false,
                partial: parsed.partial,
                stale: false,
                message_count,
                usage_count,
            },
            messages: parsed.messages,
            usage: present_usage(parsed.usage),
            children: present_children(parsed.children),
            resume_reason: None,
            totals,
        });
    }
    Ok((details, errors))
}

fn totals_of(usage: &[super::UsageEvent]) -> UsageTotals {
    let mut totals = UsageTotals {
        sessions: 1,
        ..UsageTotals::default()
    };
    for event in usage {
        totals.usage_records += 1;
        totals.requests += event.request_count.unwrap_or(1);
        let input = event.input.unwrap_or(0);
        let cache_read = event.cache_read.unwrap_or(0);
        let cache_write = event.cache_write.unwrap_or(0);
        let fresh = if event.input_includes_cache {
            input
                .saturating_sub(cache_read)
                .saturating_sub(cache_write)
        } else {
            input
        };
        if let Some(cost) = event.native_cost_usd {
            *totals.native_cost_usd.get_or_insert(0.0) += cost;
        } else {
            totals.unpriced_tokens +=
                fresh + event.output.unwrap_or(0) + cache_read + cache_write;
        }
        totals.input += fresh;
        totals.output += event.output.unwrap_or(0);
        totals.cache_read += cache_read;
        totals.cache_write += cache_write;
    }
    totals.total = totals.input + totals.output + totals.cache_read + totals.cache_write;
    totals.cost = totals.native_cost_usd;
    totals
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::adapters::RemoteHistoryOrder;

    fn fixture_target() -> RemoteTarget {
        RemoteTarget {
            id: uuid::Uuid::new_v4().to_string(),
            name: "history fixture".into(),
            host: "fixture.invalid".into(),
            port: 22,
            user: "fixture".into(),
            auth_method: "key".into(),
            identity_file: None,
            ssh_config: None,
            default_path: None,
            enabled: true,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[cfg(unix)]
    fn export_via_agent(
        target: &RemoteTarget,
        layout: RemoteHistoryLayout,
        previous: &str,
    ) -> crate::remote::agent_protocol::RpcResponse {
        let params = build_export_params(layout, RemotePathAnchor::Home, previous).unwrap();
        crate::remote::agent_call(target, "history.export", &params, &[]).unwrap()
    }

    #[test]
    #[cfg(unix)]
    fn modern_agy_snapshot_reads_live_wal_and_reuses_unchanged_parsed_content() {
        let target = fixture_target();
        crate::remote::tests::with_local_transport(&target, |home_str| {
            let home = Path::new(home_str);
            let root = home.join(".gemini/antigravity-cli");
            fs::create_dir_all(root.join("brain/fixture-id/.system_generated/logs")).unwrap();
            fs::create_dir_all(root.join("conversations")).unwrap();
            fs::write(root.join("antigravity-oauth-token"), "must never be exported").unwrap();
            let db = rusqlite::Connection::open(root.join("conversation_summaries.db")).unwrap();
            db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, status TEXT, parent_conversation_id TEXT, last_modified_time TEXT); INSERT INTO conversation_summaries VALUES ('fixture-id','Modern fixture','[\"file:///srv/demo%20project\"]','CASCADE_RUN_STATUS_IDLE','','2026-11-15 16:00:00+00:00');").unwrap();
            let usage = rusqlite::Connection::open(root.join("conversations/fixture-id.db")).unwrap();
            usage.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER); CREATE TABLE unrelated_private(value TEXT); INSERT INTO unrelated_private VALUES ('must never be exported');").unwrap();
            fs::write(root.join("brain/fixture-id/.system_generated/logs/transcript_full.jsonl"), "{\"type\":\"USER_INPUT\",\"content\":\"fixture question\",\"created_at\":\"2026-11-15T16:00:00Z\"}\n{\"type\":\"PLANNER_RESPONSE\",\"content\":\"fixture answer\",\"model\":\"fixture-model\",\"created_at\":\"2026-11-15T16:00:01Z\"}\n").unwrap();
            let adapter = &crate::adapters::ANTIGRAVITY;
            let layout = adapter.remote_history_layout().unwrap();

            let cold = export_via_agent(&target, layout, "");
            let snapshot =
                decode_rpc_source(adapter, layout, &target, cold.meta, &cold.binary, None).unwrap();
            assert_eq!(snapshot.details.len(), 1);
            assert_eq!(snapshot.details[0].messages.len(), 2);
            assert_eq!(
                snapshot.details[0].session.cwd.as_deref(),
                Some("/srv/demo project")
            );
            assert_eq!(
                snapshot.details[0].session.model.as_deref(),
                Some("fixture-model")
            );
            assert!(snapshot.warning.is_none());

            let hot = export_via_agent(&target, layout, &snapshot.fingerprint);
            assert!(hot.binary.is_empty(), "unchanged export returns zero binary payload");
            let reused = decode_rpc_source(
                adapter,
                layout,
                &target,
                hot.meta,
                &hot.binary,
                Some(&snapshot),
            )
            .unwrap();
            assert!(Arc::ptr_eq(&snapshot.details, &reused.details));

            db.execute("UPDATE conversation_summaries SET title='changed in WAL'", [])
                .unwrap();
            let updated_resp = export_via_agent(&target, layout, &snapshot.fingerprint);
            let changed = decode_rpc_source(
                adapter,
                layout,
                &target,
                updated_resp.meta,
                &updated_resp.binary,
                Some(&snapshot),
            )
            .unwrap();
            assert_eq!(changed.details[0].session.title, "changed in WAL");
            assert_ne!(changed.fingerprint, snapshot.fingerprint);
            assert!(!Arc::ptr_eq(&changed.details, &snapshot.details));

            drop(usage);
            drop(db);
            fs::rename(&root, home.join(".gemini/antigravity")).unwrap();
            let legacy_resp = export_via_agent(&target, layout, "");
            let legacy_root = decode_rpc_source(
                adapter,
                layout,
                &target,
                legacy_resp.meta,
                &legacy_resp.binary,
                None,
            )
            .unwrap();
            assert_eq!(
                legacy_root.details[0].session.id,
                snapshot.details[0].session.id
            );
            assert_eq!(legacy_root.details[0].session.title, "changed in WAL");
        });
    }

    #[test]
    #[cfg(unix)]
    fn file_exports_cover_registered_jsonl_sources_and_unchanged_reads_are_empty() {
        for (adapter, relative, fixture) in [
            (
                &crate::adapters::CODEX as &dyn CliAdapter,
                ".codex/sessions/rollout-fixture.jsonl",
                include_str!("../../../tests/fixtures/history/codex-0.158.jsonl"),
            ),
            (
                &crate::adapters::CLAUDE,
                ".claude/projects/demo/fixture.jsonl",
                include_str!("../../../tests/fixtures/history/claude-2.1.jsonl"),
            ),
            (
                &crate::adapters::CODEBUDDY,
                ".codebuddy/projects/demo/11111111-2222-3333-4444-555555555555.jsonl",
                include_str!("../../../tests/fixtures/history/codebuddy-2.161.1-session.jsonl"),
            ),
            (
                &crate::adapters::PI,
                ".pi/agent/sessions/demo/fixture.jsonl",
                include_str!("../../../tests/fixtures/history/pi-0.87-v3.jsonl"),
            ),
        ] {
            let target = fixture_target();
            crate::remote::tests::with_local_transport(&target, |home_str| {
                let path = Path::new(home_str).join(relative);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(&path, fixture).unwrap();
                let layout = adapter.remote_history_layout().unwrap();
                let cold = export_via_agent(&target, layout, "");
                let snapshot = decode_rpc_source(
                    adapter,
                    layout,
                    &target,
                    cold.meta,
                    &cold.binary,
                    None,
                )
                .unwrap();
                assert_eq!(
                    snapshot.details.len(),
                    1,
                    "{}: {:?}",
                    adapter.id(),
                    snapshot.warning
                );
                assert!(!snapshot.details[0].messages.is_empty(), "{}", adapter.id());
                let hot = export_via_agent(&target, layout, &snapshot.fingerprint);
                assert!(hot.binary.is_empty(), "{}", adapter.id());
                assert_eq!(hot.meta["status"], "unchanged");
            });
        }
    }

    #[test]
    #[cfg(unix)]
    fn malformed_remote_record_retains_last_readable_body_until_clean_refresh() {
        let target = fixture_target();
        crate::remote::tests::with_local_transport(&target, |home_str| {
            let root = Path::new(home_str).join(".codex/sessions");
            fs::create_dir_all(&root).unwrap();
            let path = root.join("rollout-fixture.jsonl");
            fs::write(
                &path,
                include_str!("../../../tests/fixtures/history/codex-0.158.jsonl"),
            )
            .unwrap();
            let adapter = &crate::adapters::CODEX;
            let layout = adapter.remote_history_layout().unwrap();
            let first = export_via_agent(&target, layout, "");
            let previous =
                decode_rpc_source(adapter, layout, &target, first.meta, &first.binary, None)
                    .unwrap();
            fs::write(&path, "{broken JSON").unwrap();
            let second = export_via_agent(&target, layout, "");
            let failed = decode_rpc_source(
                adapter,
                layout,
                &target,
                second.meta,
                &second.binary,
                Some(&previous),
            )
            .unwrap();
            assert!(failed.warning.is_some());
            assert_eq!(failed.details.len(), 1);
            assert!(failed.details[0].session.stale);
            assert_eq!(
                failed.details[0].messages.len(),
                previous.details[0].messages.len()
            );
            fs::remove_file(path).unwrap();
            let third = export_via_agent(&target, layout, "");
            let removed = decode_rpc_source(
                adapter,
                layout,
                &target,
                third.meta,
                &third.binary,
                Some(&failed),
            )
            .unwrap();
            assert!(removed.warning.is_none());
            assert!(removed.details.is_empty());
        });
    }

    #[test]
    #[cfg(unix)]
    fn unreadable_optional_catalog_keeps_codex_transcripts_and_reports_the_gap() {
        let target = fixture_target();
        crate::remote::tests::with_local_transport(&target, |home_str| {
            let root = Path::new(home_str).join(".codex");
            fs::create_dir_all(root.join("sessions")).unwrap();
            fs::write(
                root.join("sessions/rollout-fixture.jsonl"),
                include_str!("../../../tests/fixtures/history/codex-0.158.jsonl"),
            )
            .unwrap();
            fs::write(root.join("state_5.sqlite"), "broken optional catalog").unwrap();
            let adapter = &crate::adapters::CODEX;
            let layout = adapter.remote_history_layout().unwrap();
            let resp = export_via_agent(&target, layout, "");
            let snapshot =
                decode_rpc_source(adapter, layout, &target, resp.meta, &resp.binary, None).unwrap();
            assert_eq!(snapshot.details.len(), 1);
            assert!(!snapshot.details[0].messages.is_empty());
            assert!(snapshot
                .warning
                .as_deref()
                .unwrap()
                .contains("state_5.sqlite"));
        });
    }

    #[test]
    #[cfg(unix)]
    fn oversized_jsonl_keeps_readable_context_without_inventing_usage_totals() {
        use std::io::Write;
        let target = fixture_target();
        crate::remote::tests::with_local_transport(&target, |home_str| {
            let root = Path::new(home_str).join(".codex/sessions");
            fs::create_dir_all(&root).unwrap();
            let fixture = include_str!("../../../tests/fixtures/history/codex-0.158.jsonl");
            let mut file = fs::File::create(root.join("rollout-large.jsonl")).unwrap();
            file.write_all(fixture.as_bytes()).unwrap();
            file.write_all(b"\n{\"type\":\"debug\",\"blob\":\"").unwrap();
            for _ in 0..13 {
                file.write_all(&vec![b'x'; 1024 * 1024]).unwrap();
            }
            file.write_all(b"\"}\n").unwrap();
            file.write_all(fixture.as_bytes()).unwrap();
            drop(file);
            let adapter = &crate::adapters::CODEX;
            let layout = adapter.remote_history_layout().unwrap();
            let resp = export_via_agent(&target, layout, "");
            let snapshot =
                decode_rpc_source(adapter, layout, &target, resp.meta, &resp.binary, None).unwrap();
            assert_eq!(snapshot.details.len(), 1);
            assert!(!snapshot.details[0].messages.is_empty());
            assert!(snapshot.details[0].session.partial);
            assert!(snapshot.details[0].usage.is_empty());
        });
    }

    #[test]
    #[cfg(unix)]
    fn sqlite_projection_keeps_recent_opencode_sessions_and_related_rows() {
        let target = fixture_target();
        crate::remote::tests::with_local_transport(&target, |home_str| {
            let root = Path::new(home_str).join(".local/share/opencode");
            fs::create_dir_all(&root).unwrap();
            let db = rusqlite::Connection::open(root.join("opencode.db")).unwrap();
            db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE session_v2 (id TEXT PRIMARY KEY,title TEXT,directory TEXT,time_created INTEGER,time_updated INTEGER,version TEXT,model TEXT); CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,data TEXT,time_created INTEGER,time_updated INTEGER); CREATE TABLE private_credentials (value TEXT); INSERT INTO private_credentials VALUES ('never export');").unwrap();
            for index in 0..65 {
                let id = format!("session-{index}");
                db.execute(
                    "INSERT INTO session_v2 VALUES (?1,?1,'/srv/project',?2,?2,'2.0.29','{\"id\":\"fixture-model\"}')",
                    rusqlite::params![id, index + 100],
                )
                .unwrap();
                db.execute(
                    "INSERT INTO session_message VALUES (?1,?2,'user',1,'{\"text\":\"fixture question\"}',100,100)",
                    rusqlite::params![format!("message-{index}"), id],
                )
                .unwrap();
            }
            let adapter = &crate::adapters::OPENCODE;
            let layout = adapter.remote_history_layout().unwrap();
            let resp = export_via_agent(&target, layout, "");
            let snapshot =
                decode_rpc_source(adapter, layout, &target, resp.meta, &resp.binary, None).unwrap();
            assert_eq!(snapshot.details.len(), 60, "{:?}", snapshot.warning);
            assert!(snapshot
                .details
                .iter()
                .all(|detail| !detail.messages.is_empty()));
            assert!(snapshot
                .details
                .iter()
                .all(|detail| detail.session.native_id.as_deref() != Some("session-0")));
            assert!(snapshot
                .details
                .iter()
                .any(|detail| detail.session.native_id.as_deref() == Some("session-64")));
        });
    }

    #[test]
    #[cfg(unix)]
    fn sqlite_export_contract_accepts_new_table_names_without_service_dispatch() {
        use crate::adapters::{RemoteHistorySqlite, RemoteHistoryTable};
        let target = fixture_target();
        crate::remote::tests::with_local_transport(&target, |home_str| {
            let root = Path::new(home_str).join(".extension/history");
            fs::create_dir_all(&root).unwrap();
            let db = rusqlite::Connection::open(root.join("catalog.db")).unwrap();
            db.execute_batch("CREATE TABLE runs (run_key TEXT PRIMARY KEY,updated INTEGER,unused_secret TEXT); CREATE TABLE wires (run_key TEXT,body TEXT); CREATE TABLE credentials (secret TEXT); INSERT INTO runs VALUES ('one',1,'never export'); INSERT INTO wires VALUES ('one','selected'),('unselected','excluded'); INSERT INTO credentials VALUES ('never export');").unwrap();
            let layout = RemoteHistoryLayout {
                relative: ".extension/history",
                fallbacks: &[],
                pinned: &[],
                sessions: &["catalog.db"],
                companion: None,
                order: RemoteHistoryOrder::MtimeDesc,
                catalogs: &[],
                sqlite: Some(RemoteHistorySqlite {
                    index: "catalog.db",
                    files: &[],
                    file_tables: &[],
                    tables: &[
                        RemoteHistoryTable {
                            name: "runs",
                            query: "SELECT run_key,updated FROM runs ORDER BY updated DESC LIMIT :limit",
                            required_columns: &["run_key", "updated"],
                            id: Some("run_key"),
                            link: None,
                        },
                        RemoteHistoryTable {
                            name: "wires",
                            query: "",
                            required_columns: &["run_key"],
                            id: None,
                            link: Some("run_key"),
                        },
                    ],
                }),
            };
            let resp = export_via_agent(&target, layout, "");
            let mut raw = Vec::new();
            flate2::read::GzDecoder::new(&resp.binary[..])
                .read_to_end(&mut raw)
                .unwrap();
            let mirror = tempfile::tempdir().unwrap();
            write_tree(mirror.path(), &decode_archive(&raw, layout.relative).unwrap()).unwrap();
            let copied =
                rusqlite::Connection::open(mirror.path().join(".extension/history/catalog.db"))
                    .unwrap();
            assert_eq!(
                copied
                    .query_row("SELECT body FROM wires", [], |row| row.get::<_, String>(0))
                    .unwrap(),
                "selected"
            );
            assert_eq!(
                copied
                    .query_row(
                        "SELECT count(*) FROM sqlite_master WHERE name='credentials'",
                        [],
                        |row| row.get::<_, i64>(0)
                    )
                    .unwrap(),
                0
            );
            assert!(copied.prepare("SELECT unused_secret FROM runs").is_err());
        });
    }

    #[test]
    #[cfg(unix)]
    fn list_snapshot_uses_single_persistent_channel_for_presence_and_all_sources() {
        let target = fixture_target();
        crate::remote::tests::with_local_transport_and_spawns(&target, |home_str, spawns| {
            let codex_dir = Path::new(home_str).join(".codex/sessions");
            fs::create_dir_all(&codex_dir).unwrap();
            fs::write(
                codex_dir.join("rollout-fixture.jsonl"),
                include_str!("../../../tests/fixtures/history/codex-0.158.jsonl"),
            )
            .unwrap();
            let snap = list_snapshot(&Registry::builtins(), &target, true).unwrap();
            assert_eq!(snap.sessions.len(), 1);
            assert!(snap.source_failures.is_empty());
            assert_eq!(spawns(), 1, "presence + exports must reuse the single persistent channel");
        });
    }

    #[test]
    fn independent_sources_keep_success_report_failure_reuse_detail_and_reject_replaced_host() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let home = tempfile::tempdir().unwrap();
        let sessions = home.path().join(".codex/sessions");
        fs::create_dir_all(&sessions).unwrap();
        fs::write(
            sessions.join("rollout-cache.jsonl"),
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"cache-session\",\"cwd\":\"/fixture\"}}\n{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"nonempty source\"}]}}\n",
        )
        .unwrap();
        let target = fixture_target();
        let codex = Arc::new(AtomicUsize::new(0));
        let claude = Arc::new(AtomicUsize::new(0));
        let codex_calls = codex.clone();
        let claude_calls = claude.clone();
        let path = home.path().to_owned();
        let loader: SourceLoader = Arc::new(move |adapter, target| {
            if adapter.id() == "codex" {
                codex_calls.fetch_add(1, Ordering::SeqCst);
                sessions_from_home(adapter, &path, &target.id).map(Into::into)
            } else if adapter.id() == "claude_code" {
                claude_calls.fetch_add(1, Ordering::SeqCst);
                Err("fixture permission failure".into())
            } else {
                Ok(Vec::new().into())
            }
        });
        let registry = Registry::builtins();
        let (cold, failures) =
            snapshot_with_loader(&registry, &target, false, loader.clone()).unwrap();
        assert_eq!(cold.len(), 1);
        assert!(cold[0].message_count > 0);
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].tool_id, "claude_code");
        assert!(failures[0].message.contains("permission failure"));
        assert_eq!(
            detail(&registry, &target, &cold[0].id)
                .unwrap()
                .messages
                .len(),
            cold[0].message_count
        );
        let (hot, _) = snapshot_with_loader(&registry, &target, false, loader.clone()).unwrap();
        assert_eq!(hot.len(), 1);
        assert_eq!(codex.load(Ordering::SeqCst), 1);
        assert_eq!(claude.load(Ordering::SeqCst), 2);
        let failing: SourceLoader = Arc::new(|_, _| Err("refresh failed".into()));
        let (stale, failed) = snapshot_with_loader(&registry, &target, true, failing).unwrap();
        assert_eq!(stale.len(), 1);
        assert!(stale[0].stale);
        assert_eq!(
            failed.len(),
            registry
                .iter()
                .filter(|adapter| adapter.remote_history_layout().is_some())
                .count()
        );
        let mut changed = target.clone();
        changed.host = "replacement.invalid".into();
        changed.updated_at += 1;
        let (replaced, _) = snapshot_with_loader(
            &registry,
            &changed,
            false,
            Arc::new(|_, _| Err("offline replacement".into())),
        )
        .unwrap();
        assert!(
            replaced.is_empty(),
            "same ID cannot expose the old host's cached history"
        );
        crate::remote::read_cache::invalidate(&target.id);
        assert!(
            crate::remote::read_cache::previous::<SourceSnapshot>(&target, "history:codex")
                .is_none()
        );
    }

    #[test]
    fn structured_source_failures_keep_outer_subscriber_identity() {
        use crate::remote::operations::{self, Kind, Priority, Request};
        let target = RemoteTarget {
            updated_at: 17,
            ..fixture_target()
        };
        for reason in ["authentication", "permission"] {
            let request_id = uuid::Uuid::new_v4().to_string();
            let lease = operations::register(
                "source-test",
                Request {
                    expected_files: std::collections::BTreeMap::new(),
                    request_id: request_id.clone(),
                    cancel_token: uuid::Uuid::new_v4().to_string(),
                    target_id: target.id.clone(),
                    target_revision: Some(17),
                    kind: Kind::Read,
                    priority: Priority::Interactive,
                    refresh: true,
                    deadline_unix_ms: std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_millis() as u64
                        + 3000,
                    deadline_ceiling_ms: None,
                },
                Kind::Read,
            )
            .unwrap();
            let loader: SourceLoader = Arc::new(move |_, _| {
                let context = operations::current().unwrap();
                context.dispatched();
                Err(context.failure(reason, "source denied").to_string())
            });
            let (_, failures) = operations::scoped(lease.context.clone(), || {
                snapshot_with_loader(&Registry::builtins(), &target, true, loader)
            })
            .unwrap();
            assert_eq!(
                failures.len(),
                Registry::builtins()
                    .iter()
                    .filter(|adapter| adapter.remote_history_layout().is_some())
                    .count()
            );
            for source in failures {
                let failure = source.remote.expect("structured source failure");
                assert_eq!(failure.stage, reason);
                assert_eq!(failure.reason, reason);
                assert_eq!(failure.request_id.as_deref(), Some(request_id.as_str()));
                assert_eq!(failure.target_id.as_deref(), Some(target.id.as_str()));
                assert_eq!(failure.target_revision, Some(17));
            }
            lease.context.cancel();
            let crate::remote::RemoteError::Operation(failure) =
                lease.context.check().unwrap_err()
            else {
                panic!("structured cancellation")
            };
            assert_eq!(failure.stage, "process_wait");
            assert_eq!(failure.request_id, Some(request_id));
        }
    }

    #[test]
    fn archive_round_trip_keeps_bytes_and_rejects_escape_paths() {
        let payload = b"hello\n\0world".to_vec();
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"F\n.codex/sessions/rollout-one.jsonl\n");
        bytes.extend_from_slice(payload.len().to_string().as_bytes());
        bytes.push(b'\n');
        bytes.extend_from_slice(&payload);
        bytes.extend_from_slice(b"Z\n");
        let files = decode_archive(&bytes, ".codex").unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].1, payload);
        let start = files[0].1.as_ptr() as usize;
        assert!(
            (bytes.as_ptr() as usize..bytes.as_ptr() as usize + bytes.len()).contains(&start),
            "archive payload must borrow the input buffer"
        );

        let mut escaped = b"F\n.codex/../secrets\n1\nxZ\n".to_vec();
        assert!(decode_archive(&escaped, ".codex").is_err());
        escaped = b"F\n/root/.codex/sessions/rollout-one.jsonl\n1\nxZ\n".to_vec();
        assert!(decode_archive(&escaped, ".codex").is_err());
        assert!(decode_archive(b"", ".codex").unwrap().is_empty());
    }

    #[test]
    fn mirrored_codex_tree_keeps_the_native_title_and_transcript() {
        let home = tempfile::tempdir().unwrap();
        let sessions = home.path().join(".codex/sessions");
        fs::create_dir_all(&sessions).unwrap();
        let id = "11111111-2222-4333-8444-555555555555";
        let log = format!(
            "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\",\"cwd\":\"/srv/app\"}}}}\n{{\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"user\",\"content\":[{{\"type\":\"input_text\",\"text\":\"fix the remote history\"}}]}}}}\n{{\"type\":\"response_item\",\"payload\":{{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{{\"type\":\"output_text\",\"text\":\"parsed transcript\"}}]}}}}\n"
        );
        fs::write(sessions.join(format!("rollout-2026-10-26-{id}.jsonl")), log).unwrap();
        fs::write(
            home.path().join(".codex/session_index.jsonl"),
            serde_json::json!({"id": id, "thread_name": "Native generated title"}).to_string(),
        )
        .unwrap();
        let details = sessions_from_home(&crate::adapters::CODEX, home.path(), "target-1").unwrap();
        assert_eq!(details.len(), 1);
        assert_eq!(details[0].session.title, "Native generated title");
        assert_eq!(details[0].session.cwd.as_deref(), Some("/srv/app"));
        assert_eq!(details[0].session.tool_id, "codex");
        assert!(details[0].session.message_count >= 2);
        assert!(details[0]
            .messages
            .iter()
            .any(|message| message.text.contains("fix the remote history")));
        assert!(details[0]
            .messages
            .iter()
            .any(|message| message.text.contains("parsed transcript")));
        assert!(details[0].session.id.starts_with("remote-native:target-1:codex:"));
        assert!(details[0].resume_reason.is_none());
    }

    #[test]
    fn mirrored_claude_tree_keeps_the_transcript_and_child_log() {
        let home = tempfile::tempdir().unwrap();
        let id = "22222222-2222-4222-8222-222222222222";
        let child_id = "33333333-3333-4333-8333-333333333333";
        let project = home.path().join(".claude/projects/-src-project");
        let wires = project.join(id).join("subagents");
        fs::create_dir_all(&wires).unwrap();
        fs::write(
            project.join(format!("{id}.jsonl")),
            format!(
                "{{\"type\":\"custom-title\",\"customTitle\":\"远端 Claude 会话\"}}\n{{\"type\":\"user\",\"uuid\":\"u1\",\"sessionId\":\"{id}\",\"cwd\":\"/src/project\",\"timestamp\":\"2026-10-31T08:00:00Z\",\"message\":{{\"role\":\"user\",\"content\":\"远端会话正文\"}}}}\n{{\"type\":\"assistant\",\"uuid\":\"a1\",\"requestId\":\"req-main\",\"sessionId\":\"{id}\",\"timestamp\":\"2026-10-31T08:00:01Z\",\"message\":{{\"id\":\"msg-main\",\"model\":\"claude-opus\",\"content\":\"远端回复\",\"usage\":{{\"input_tokens\":5,\"output_tokens\":4,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}}}}\n"
            ),
        )
        .unwrap();
        fs::write(
            wires.join("agent.jsonl"),
            format!(
                "{{\"type\":\"user\",\"uuid\":\"c-user\",\"sessionId\":\"{child_id}\",\"timestamp\":\"2026-10-31T08:00:02Z\",\"message\":{{\"role\":\"user\",\"content\":\"子日志正文\"}}}}\n"
            ),
        )
        .unwrap();
        let details =
            sessions_from_home(&crate::adapters::CLAUDE, home.path(), "target-1").unwrap();
        assert_eq!(details.len(), 1);
        assert_eq!(details[0].session.title, "远端 Claude 会话");
        assert_eq!(details[0].session.cwd.as_deref(), Some("/src/project"));
        assert_eq!(details[0].session.tool_id, "claude_code");
        assert!(details[0]
            .messages
            .iter()
            .any(|message| message.text.contains("远端会话正文")));
        assert!(details[0]
            .messages
            .iter()
            .any(|message| message.text.contains("远端回复")));
        assert!(details[0]
            .messages
            .iter()
            .all(|message| !message.text.contains("子日志正文")));
        assert!(details[0]
            .children
            .iter()
            .any(|child| child.messages.iter().any(|message| message.text.contains("子日志正文"))));
        assert!(details[0]
            .session
            .id
            .starts_with("remote-native:target-1:claude_code:"));
    }
}
