//! Remote records use the same native history parsers as the local machine.
//! Each adapter names the files under its remote anchor (`RemotePathAnchor`).
//! This module calls the persistent remote agent's native Rust + rusqlite
//! `history.export` RPC (zero `python3` or shell
//! fallback), copies a bounded slice into a temporary home, and parses it
//! in memory without writing into the local index.

use std::fs;
use std::io::{BufRead, BufReader, Read};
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
    snapshot_with_loader_for_os(
        registry,
        target,
        os,
        refresh,
        Arc::new(move |adapter, target| fetch_source_for_os(adapter, target, os)),
    )
}

type SourceLoader =
    Arc<dyn Fn(&dyn CliAdapter, &RemoteTarget) -> Result<SourceSnapshot, String> + Send + Sync>;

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
    // The six native sources can start in one network round trip, with room
    // for foreground operations on the persistent connection.
    for batch in adapters.chunks(6) {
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
    if binary.is_empty() && meta.partial.is_empty() && meta.unread.is_empty() {
        return Ok(SourceSnapshot { fingerprint: meta.fingerprint, details: Arc::new(Vec::new()), warning: None });
    }
    let home = tempfile::Builder::new()
        .prefix("cliora-remote-history-")
        .tempdir()
        .map_err(|error| error.to_string())?;
    if !binary.is_empty() {
        let archive = BufReader::new(flate2::read::GzDecoder::new(binary));
        extract_archive(archive, home.path(), layout.relative)?;
    }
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

fn extract_archive(
    mut reader: impl BufRead,
    home: &Path,
    relative: &str,
) -> Result<(), String> {
    if !valid_relative(relative) {
        return Err("远程历史目录无效".into());
    }
    let mut total = 0usize;
    let mut header_bytes = 0;
    let mut line = String::new();
    let mut read_header = |reader: &mut dyn BufRead, line: &mut String| {
        line.clear();
        let length = reader.take(4098).read_line(line)
            .map_err(|error| format!("远程历史解压失败：{error}"))?;
        header_bytes += length;
        if !line.ends_with('\n') || header_bytes > 1024 * 1024 {
            return Err("远程历史归档头无效或被截断".to_owned());
        }
        line.pop();
        Ok::<_, String>(())
    };
    loop {
        read_header(&mut reader, &mut line)?;
        if line == "Z" {
            // Reading through EOF also checks the gzip footer and checksum.
            if reader.fill_buf().map_err(|error| format!("远程历史解压失败：{error}"))?.is_empty() {
                return Ok(());
            }
            return Err("远程历史归档含多余数据".into());
        }
        if line != "F" {
            return Err("远程历史归档格式无效".into());
        }
        read_header(&mut reader, &mut line)?;
        let destination = archive_destination(home, &line, relative)?;
        read_header(&mut reader, &mut line)?;
        let size: usize = line
            .parse()
            .map_err(|_| "远程历史归档格式无效".to_owned())?;
        if size > FILE_CAP {
            return Err("远程历史文件超出读取上限".into());
        }
        total = total.saturating_add(size);
        if total > ARCHIVE_CAP {
            return Err("远程历史超出读取上限".into());
        }
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("无法写入远程历史：{error}"))?;
        }
        let mut file = fs::File::create_new(&destination)
            .map_err(|error| format!("无法写入远程历史：{error}"))?;
        let written = std::io::copy(&mut (&mut reader).take(size as u64), &mut file)
            .map_err(|error| format!("远程历史解压或写入失败：{error}"))?;
        if written != size as u64 {
            return Err("远程历史归档被截断".into());
        }
    }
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

fn archive_destination(home: &Path, path: &str, relative: &str) -> Result<std::path::PathBuf, String> {
    if !archive_path_allowed(path, relative) || Path::new(path).components().any(|component| {
        matches!(component, Component::ParentDir | Component::RootDir | Component::Prefix(_))
    }) {
        return Err("远程历史路径无效".into());
    }
    Ok(home.join(path))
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
        // A remote record resumes where it ran, so it names a verifiable
        // native conversation or says why it cannot.
        let resume_block = parsed
            .native_id
            .as_deref()
            .filter(|id| super::valid_native_id(id))
            .is_none()
            .then_some(super::ResumeBlock::MissingId);
        let digest = crate::hex_lower(&Sha256::digest(format!("{}:{key}", adapter.id()).as_bytes()));
        let id = format!("remote-native:{target_id}:{}:{digest}", adapter.id());
        let message_count = parsed.messages.len();
        let usage_count = parsed.usage.len();
        let totals = totals_of(&parsed.usage);
        let effective_cwd = parsed.cwd.clone();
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
            resume_reason: resume_block.map(super::ResumeBlock::reason),
            resume_block,
            original_cwd_missing: false,
            effective_cwd,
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
    fn archive_round_trip_keeps_bytes_and_rejects_escape_paths() {
        let payload = b"hello\n\0world".to_vec();
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"F\n.codex/sessions/rollout-one.jsonl\n");
        bytes.extend_from_slice(payload.len().to_string().as_bytes());
        bytes.push(b'\n');
        bytes.extend_from_slice(&payload);
        bytes.extend_from_slice(b"Z\n");
        let home = tempfile::tempdir().unwrap();
        extract_archive(bytes.as_slice(), home.path(), ".codex").unwrap();
        assert_eq!(fs::read(home.path().join(".codex/sessions/rollout-one.jsonl")).unwrap(), payload);
        assert!(extract_archive(&b"F\n.codex/../secrets\n1\nxZ\n"[..], home.path(), ".codex").is_err());
        assert!(extract_archive(&b"F\n/root/.codex/log.jsonl\n1\nxZ\n"[..], home.path(), ".codex").is_err());
        assert!(extract_archive(&b"F\n.codex/truncated.jsonl\n4\nx"[..], home.path(), ".codex").is_err());
        assert!(extract_archive(&b"Z\nextra"[..], home.path(), ".codex").is_err());
    }

}
