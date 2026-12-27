//! Cline session sources: the SQLite index plus per-session directories.
//!
//! [src] Evidence: cline/cline@main (2026-10-07). The CLI is not installed
//! locally, so exactly the shapes pinned by the source summary are parsed;
//! anything else fails the session as a parse error instead of being guessed.
//!
//! Layout under the data root (`~/.cline/data`, `CLINE_DATA_DIR`):
//!
//! * `db/sessions.db` — SQLite session index. The `sessions` table carries at
//!   least `session_id` and a `metadata_json` TEXT column whose JSON holds
//!   `usage`/`aggregateUsage`
//!   `{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalCost}`
//!   session aggregates. It is opened read-only and used for listing; a
//!   missing database falls back to enumerating session directories, a
//!   present-but-unreadable one fails the scan.
//! * `sessions/<id>/` — one directory per session:
//!   * `<id>.json` manifest (zod v1 schema: `session_id/source/pid/
//!     started_at/ended_at/exit_code/status/interactive/provider/model/cwd/
//!     workspace_root/prompt/metadata/messages_path/compaction_path`);
//!   * `<id>.messages.json` — an array file of `StoredMessageWithMetadata[]`;
//!     each message may carry `metrics{inputTokens,outputTokens,
//!     cacheReadTokens,cacheWriteTokens,cost}`;
//!   * `<id>.compaction.json` — compaction snapshot, preserved read-only and
//!     never counted as usage or transcript;
//!   * subagent/team stems `<agentId>__<teamTaskId>.*.messages.json` in the
//!     same directory: their billed metrics fold into the parent session's
//!     usage while their transcript stays out of the main timeline.
//!
//! Usage semantics: stored `metrics.inputTokens` EXCLUDES cache read/write
//! and both cache directions are explicit columns → `input_includes_cache`
//! is false on every event. `metrics.cost` has no channel in the shared
//! `UsageEvent` contract; it is cross-checked in module tests only. A session
//! whose message files yield no per-message metrics falls back to ONE
//! aggregate event from `metadata_json` (`request_count: None` marks the
//! aggregate/unknown semantics). providers.json never enters this pipeline.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::history::usage;
use crate::history::{
    check_cancelled, text_content, timestamp, valid_native_id, AgentKind, ChildSession,
    HistoryMessage, HistoryMessageKind, HistorySource, MessageTimeSource, ParsedSession,
    UsageAttribution, UsageEvent, MAX_SOURCES,
};

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    let sessions_root = super::data_root(home).join("sessions");
    let database = super::sessions_db(home);
    let mut revisions = std::collections::HashMap::new();
    let ids: Vec<String> = if database.is_file() {
        let connection = open(&database)?;
        let mut statement = connection
            .prepare("SELECT session_id, json_array(title,started_at,ended_at,metadata_json) FROM sessions ORDER BY rowid DESC LIMIT ?1")
            .map_err(|error| format!("Cline 会话库结构无法识别：{error}"))?;
        let rows = statement
            .query_map([MAX_SOURCES as i64 + 1], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|error| error.to_string())?;
        let mut ids = Vec::new();
        for row in rows {
            check_cancelled(cancelled)?;
            let (id, metadata) = row.map_err(|error| error.to_string())?;
            revisions.insert(id.clone(), hex(&md5_hex(metadata.as_bytes())));
            ids.push(id);
        }
        drop(statement);
        ids
    } else if sessions_root.is_dir() {
        // No index database yet: enumerate the verified session-directory
        // layout directly.
        let mut ids = Vec::new();
        for entry in fs::read_dir(&sessions_root).map_err(|error| error.to_string())? {
            check_cancelled(cancelled)?;
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry.file_type().map_err(|error| error.to_string())?.is_dir() {
                continue;
            }
            let id = entry.file_name().to_string_lossy().into_owned();
            if valid_native_id(&id) {
                ids.push(id);
            }
        }
        ids
    } else {
        return Ok(Vec::new());
    };
    if ids.len() > MAX_SOURCES {
        return Err("Cline 会话源超过 5000 个，本次未删除旧索引".into());
    }
    let mut sources = Vec::new();
    for id in ids {
        check_cancelled(cancelled)?;
        if !valid_native_id(&id) {
            continue;
        }
        let manifest = sessions_root.join(&id).join(format!("{id}.json"));
        let checked = if manifest.is_file() {
            fingerprint_directory(manifest.parent().unwrap(), cancelled)
                .map(|stamp| format!("{stamp}|{}", revisions.get(&id).map(String::as_str).unwrap_or("no-index")))
        } else {
            Err("Cline 会话目录或清单缺失".into())
        };
        sources.push(HistorySource {
            native_title: None,
            path: manifest,
            native_id: Some(id),
            fingerprint: checked.as_ref().cloned().unwrap_or_default(),
            fingerprint_error: checked.err(),
        });
    }
    Ok(sources)
}

fn open(path: &Path) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("Cline 会话库无法只读打开：{error}"))?;
    connection
        .busy_timeout(std::time::Duration::from_millis(500))
        .map_err(|error| error.to_string())?;
    let tables = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='sessions'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| format!("Cline 会话库结构无法识别：{error}"))?;
    if tables != 1 {
        return Err("Cline 会话库缺少 sessions 表".into());
    }
    Ok(connection)
}

fn md5_hex(bytes: &[u8]) -> [u8; 16] {
    // A stable, dependency-free digest is enough here: the fingerprint only
    // needs to change when the underlying files change, not resist attacks.
    let mut hash: [u8; 16] = [0u8; 16];
    for (index, byte) in bytes.iter().enumerate() {
        hash[index % 16] ^= *byte;
        hash[(index + 7) % 16] = hash[(index + 7) % 16].wrapping_add(*byte);
        hash[(index * 3 + 1) % 16] = hash[(index * 3 + 1) % 16].rotate_left(1);
    }
    hash
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Folds name and shared change-time revision of every regular file in the session directory
/// into one order-independent digest, so any append to the messages file, a
/// new subagent stem or a rewritten manifest reindexes that session only.
/// A child-file stamp or a directory listing failure stays in that digest.
/// The manifest and the main transcript still fail the parent fingerprint.
fn fingerprint_directory(dir: &Path, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    check_cancelled(cancelled)?;
    let session_id = dir.file_name().and_then(|name| name.to_str()).unwrap_or("");
    let mut rows = Vec::new();
    let mut list_failed = false;
    match fs::read_dir(dir) {
        Ok(entries) => {
            for entry in entries {
                check_cancelled(cancelled)?;
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(error) if cancelled() || scan_cancelled(&error.to_string()) => {
                        return Err(error.to_string())
                    }
                    Err(_) => {
                        list_failed = true;
                        continue;
                    }
                };
                let kind = match entry.file_type() {
                    Ok(kind) => kind,
                    Err(error) if cancelled() || scan_cancelled(&error.to_string()) => {
                        return Err(error.to_string())
                    }
                    Err(_) => {
                        list_failed = true;
                        continue;
                    }
                };
                if !kind.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                rows.push(fingerprint_row(&entry.path(), &name, session_id, cancelled)?);
            }
        }
        Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
        Err(_) => list_failed = true,
    }
    if list_failed {
        rows.push(format!("children-unread:{}", unread_material_stamp(dir)));
        for name in known_parent_files(session_id) {
            if rows.iter().any(|row| row.starts_with(&format!("{name}:"))) {
                continue;
            }
            let path = dir.join(&name);
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                continue;
            }
            let stamp = crate::history::source_fingerprint_controlled(&path, cancelled)?;
            rows.push(format!("{name}:{stamp}"));
        }
    }
    fold_fingerprint(rows)
}

fn known_parent_files(session_id: &str) -> [String; 3] {
    [
        format!("{session_id}.json"),
        format!("{session_id}.messages.json"),
        format!("{session_id}.compaction.json"),
    ]
}

fn child_messages_name(name: &str, session_id: &str) -> bool {
    name.strip_suffix(".messages.json")
        .is_some_and(|stem| stem != session_id && stem.contains("__"))
}

fn fingerprint_row(
    path: &Path,
    name: &str,
    session_id: &str,
    cancelled: &dyn Fn() -> bool,
) -> Result<String, String> {
    let child = child_messages_name(name, session_id);
    let stamp = match crate::history::source_fingerprint_controlled(path, cancelled) {
        Ok(stamp) => stamp,
        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
        Err(_) if child => return Ok(format!("{name}:{}", unread_material_stamp(path))),
        Err(error) => return Err(error),
    };
    if child && fs::File::open(path).is_err() {
        if cancelled() {
            return Err("扫描已取消，原索引已保留".into());
        }
        return Ok(format!("{name}:unread:{stamp}"));
    }
    Ok(format!("{name}:{stamp}"))
}

fn fold_fingerprint(rows: Vec<String>) -> Result<String, String> {
    if rows.is_empty() {
        return Err("Cline 会话目录没有可指纹的文件".into());
    }
    let mut combined = [0u8; 16];
    let mut count = 0usize;
    for row in rows {
        for (slot, byte) in combined.iter_mut().zip(md5_hex(row.as_bytes())) {
            *slot ^= byte;
        }
        count += 1;
    }
    Ok(format!("cline-session-v3|{count}|{}", hex(&combined)))
}

fn scan_cancelled(error: &str) -> bool {
    error.contains("扫描已取消")
}

fn unread_material_stamp(path: &Path) -> String {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return format!("unread:{}", path.display());
    };
    let modified = metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    format!("unread:{}:{modified}:{}", metadata.len(), path.display())
}

/// The index database path for a session directory:
/// `<data>/sessions/<id>` → `<data>/db/sessions.db`.
struct ChildMessages {
    files: Vec<(String, PathBuf)>,
    unread_keys: Vec<String>,
    layer_unread: bool,
}

fn unreadable_child(key: &str) -> ChildSession {
    ChildSession {
        key: key.to_owned(),
        name: None,
        messages: Vec::new(),
        readable: false,
        children: Vec::new(),
    }
}

fn child_message_files(
    session_dir: &Path,
    id: &str,
    cancelled: &dyn Fn() -> bool,
) -> Result<ChildMessages, String> {
    check_cancelled(cancelled)?;
    let entries = match fs::read_dir(session_dir) {
        Ok(entries) => entries,
        Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
        Err(error) => return Err(error.to_string()),
    };
    let mut files = Vec::new();
    let mut unread_keys = Vec::new();
    let mut layer_unread = false;
    for entry in entries {
        check_cancelled(cancelled)?;
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
            Err(_) => {
                layer_unread = true;
                continue;
            }
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(stem) = name.strip_suffix(".messages.json") else {
            continue;
        };
        if stem == id || !stem.contains("__") {
            continue;
        }
        let kind = match entry.file_type() {
            Ok(kind) => kind,
            Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
            Err(_) => {
                unread_keys.push(stem.to_owned());
                continue;
            }
        };
        if !kind.is_file() {
            continue;
        }
        match fs::symlink_metadata(entry.path()) {
            Ok(metadata) if !metadata.file_type().is_symlink() && metadata.is_file() => {
                files.push((stem.to_owned(), entry.path()));
            }
            Ok(_) => {}
            Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
            Err(_) => unread_keys.push(stem.to_owned()),
        }
    }
    files.sort();
    unread_keys.sort();
    unread_keys.dedup();
    Ok(ChildMessages { files, unread_keys, layer_unread })
}

fn database_for(session_dir: &Path) -> Option<PathBuf> {
    session_dir
        .parent()
        .and_then(Path::parent)
        .map(|data| data.join("db").join("sessions.db"))
}

fn message_id(session: &str, stem: &str, fallback_index: usize, explicit: Option<&str>) -> String {
    explicit
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{session}#{stem}#{fallback_index}"))
}

fn push_child_message(
    messages: &mut Vec<HistoryMessage>,
    id: String,
    role: &str,
    text: String,
    time: Option<i64>,
) {
    if text.trim().is_empty() {
        return;
    }
    messages.push(HistoryMessage {
        id,
        role: role.to_owned(),
        text,
        timestamp: time,
        timestamp_source: if time.is_some() {
            MessageTimeSource::Native
        } else {
            MessageTimeSource::Unknown
        },
        kind: HistoryMessageKind::Conversation,
        skill_name: None,
    });
}

/// Verified message rows have no agent display name. The stem is only the path key.
fn path_attribution(main_line: bool, stem: &str) -> Vec<UsageAttribution> {
    vec![UsageAttribution {
        kind: if main_line { AgentKind::Main } else { AgentKind::Subagent },
        name: None,
        session_key: if main_line { None } else { Some(stem.to_owned()) },
    }]
}

/// One messages array file → transcript entries (main line or one child) and
/// billed usage events. Subagent stems do not join the parent transcript.
fn read_messages(
    session: &mut ParsedSession,
    path: &Path,
    stem: &str,
    main_line: bool,
    model: &Option<String>,
    mut child_messages: Option<&mut Vec<HistoryMessage>>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    check_cancelled(cancelled)?;
    let id = session
        .native_id
        .clone()
        .unwrap_or_else(|| stem.to_owned());
    let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
    let Ok(rows) = serde_json::from_str::<Vec<Value>>(&text) else {
        return Err("Cline messages 文件不是 JSON 数组".into());
    };
    for (index, message) in rows.into_iter().enumerate() {
        check_cancelled(cancelled)?;
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let time = message.get("ts").and_then(timestamp);
        if role == "user" || role == "assistant" {
            let body = match &message {
                Value::Object(fields) => fields
                    .get("text")
                    .cloned()
                    .unwrap_or_else(|| fields.get("content").cloned().unwrap_or(Value::Null)),
                _ => Value::Null,
            };
            let body = if body.is_string() {
                body.as_str().unwrap_or_default().to_owned()
            } else {
                text_content(&body)
            };
            if !body.trim().is_empty() {
                let message_key = message_id(
                    &id,
                    stem,
                    index,
                    message.get("id").and_then(Value::as_str),
                );
                if main_line {
                    session.add_message(message_key, &role, body, time);
                } else if let Some(bucket) = child_messages.as_mut() {
                    push_child_message(bucket, message_key, &role, body, time);
                }
            }
        }
        let Some(metrics) = message.get("metrics") else {
            continue;
        };
        let Some(counts) = usage::from_optional(
            usage::field(metrics, "inputTokens"),
            usage::field(metrics, "outputTokens"),
            usage::field(metrics, "cacheReadTokens"),
            usage::field(metrics, "cacheWriteTokens"),
        ) else {
            continue;
        };
        if !usage::active(counts) {
            continue;
        }
        // metrics.cost has no shared-pipeline channel; see the module docs.
        session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
            request_count: Some(1),
            id: message_id(&id, stem, index, message.get("id").and_then(Value::as_str)),
            model: message
                .get("model")
                .and_then(Value::as_str)
                .filter(|model| !model.is_empty())
                .map(str::to_owned)
                .or_else(|| model.clone()),
            timestamp: time,
            input: Some(counts.input),
            output: Some(counts.output),
            cache_read: Some(counts.read),
            cache_write: Some(counts.write),
            // Verified source semantics: input excludes cache read/write.
            // Rows have no native request id, so each metrics object stays one event.
            input_includes_cache: false,
            attributions: path_attribution(main_line, stem),
        });
    }
    Ok(())
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    check_cancelled(cancelled)?;
    let id = source
        .native_id
        .clone()
        .ok_or("Cline 会话缺少会话 ID")?;
    let session_dir = source
        .path
        .parent()
        .ok_or("Cline 会话源缺少目录")?
        .to_path_buf();
    let manifest_text =
        fs::read_to_string(&source.path).map_err(|error| format!("Cline 会话清单缺失：{error}"))?;
    let manifest = serde_json::from_str::<Value>(&manifest_text)
        .map_err(|_| "Cline 会话清单不是 JSON 对象".to_string())?;
    if manifest.get("session_id").and_then(Value::as_str) != Some(id.as_str()) {
        return Err("Cline 清单 session_id 与会话目录不一致".into());
    }
    // Optional index row: richer title/times and the metadata_json aggregate.
    let mut row_title = None;
    let mut row_metadata: Option<Value> = None;
    let mut row_times: (Option<i64>, Option<i64>) = (None, None);
    if let Some(database) = database_for(&session_dir) {
        if database.is_file() {
            let connection = open(&database)?;
            let mut statement = connection
                .prepare("SELECT title, started_at, ended_at, metadata_json FROM sessions WHERE session_id = ?1")
                .map_err(|error| format!("Cline 会话库结构无法识别：{error}"))?;
            let row = statement
                .query_row([&id], |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                    ))
                })
                .map_err(|error| error.to_string());
            if let Ok((title, started, ended, metadata)) = row {
                row_title = title.filter(|title| !title.trim().is_empty());
                row_times = (started, ended);
                row_metadata = metadata
                    .and_then(|text| serde_json::from_str::<Value>(&text).ok());
            }
        }
    }
    let mut session = ParsedSession::new();
    session.native_id = Some(id.clone());
    let prompt_title = manifest
        .get("prompt")
        .and_then(Value::as_str)
        .map(|prompt| {
            prompt
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("")
                .chars()
                .take(96)
                .collect::<String>()
        })
        .filter(|title| !title.is_empty());
    session.title = row_title.or(prompt_title).unwrap_or_default();
    session.cwd = manifest
        .get("cwd")
        .or_else(|| manifest.get("workspace_root"))
        .and_then(Value::as_str)
        .filter(|cwd| !cwd.trim().is_empty())
        .map(str::to_owned);
    session.started_at = manifest
        .get("started_at")
        .and_then(timestamp)
        .or(row_times.0);
    session.updated_at = manifest
        .get("ended_at")
        .and_then(timestamp)
        .or(row_times.1);
    session.model = manifest
        .get("model")
        .and_then(Value::as_str)
        .filter(|model| !model.trim().is_empty())
        .map(str::to_owned);
    // messages_path/compaction_path values are recorded by the product with
    // unverified semantics; the pinned same-directory layout is used instead.
    let messages = session_dir.join(format!("{id}.messages.json"));
    let manifest_model = session.model.clone();
    if messages.is_file() {
        read_messages(&mut session, &messages, &id, true, &manifest_model, None, cancelled)
            .map_err(|error| format!("Cline 主消息文件无法解析：{error}"))?;
    } else {
        session.partial = true;
    }
    // Subagent/team stems: usage folds into this conversation; the transcript
    // of the internal task line stays out of the main timeline. Failing to
    // list this directory keeps the parent messages already read.
    let listed = match child_message_files(&session_dir, &id, cancelled) {
        Ok(listed) => listed,
        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
        Err(_) => {
            session.partial = true;
            session.children.push(unreadable_child("child"));
            ChildMessages { files: Vec::new(), unread_keys: Vec::new(), layer_unread: false }
        }
    };
    if listed.layer_unread {
        session.partial = true;
        session.children.push(unreadable_child("child"));
    }
    for key in listed.unread_keys {
        session.partial = true;
        session.children.push(unreadable_child(&key));
    }
    for (stem, path) in listed.files {
        let mut child_messages = Vec::new();
        let readable = match read_messages(
            &mut session,
            &path,
            &stem,
            false,
            &manifest_model,
            Some(&mut child_messages),
            cancelled,
        ) {
            Ok(()) => true,
            Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
            Err(_) => false,
        };
        if !readable {
            session.partial = true;
            child_messages.clear();
        }
        session.children.push(ChildSession {
            key: stem,
            name: None,
            messages: child_messages,
            readable,
            children: Vec::new(),
        });
    }
    check_cancelled(cancelled)?;
    // Aggregate fallback: a session whose message files carry no per-message
    // metrics still reports the sessions.db aggregate as ONE event.
    if session.usage.is_empty() {
        if let Some(aggregate) = row_metadata
            .as_ref()
            .and_then(|metadata| metadata.get("aggregateUsage").or_else(|| metadata.get("usage")))
        {
            if let Some(counts) = usage::from_optional(
                usage::field(aggregate, "inputTokens"),
                usage::field(aggregate, "outputTokens"),
                usage::field(aggregate, "cacheReadTokens"),
                usage::field(aggregate, "cacheWriteTokens"),
            ) {
                if usage::active(counts) {
                    session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
                        request_count: None,
                        id: format!("cline-aggregate-{id}"),
                        model: session.model.clone(),
                        timestamp: session.updated_at,
                        input: Some(counts.input),
                        output: Some(counts.output),
                        cache_read: Some(counts.read),
                        cache_write: Some(counts.write),
                        input_includes_cache: false, attributions: Vec::new(),
                    });
                }
            }
        }
    }
    session.finish(source)
}

