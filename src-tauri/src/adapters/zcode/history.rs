//! ZCode session sources: the internal session database, the bundled agent's
//! model-io rollout logs and the legacy task snapshot files.
//!
//! Three on-disk artifacts are indexed read-only:
//!
//! * `~/.zcode/cli/db/db.sqlite` — the CLI's own session store (`session` +
//!   `model_usage`, plus `message` + `part` on current installs). It is the
//!   complete session list with real working directories (`session.directory`)
//!   and the authoritative per-request usage: `computed_total_tokens = input +
//!   output` with cached input inside `input_tokens`, and cancelled/error
//!   rows are exactly the all-zero rows. Conversation text lives in `part`
//!   rows of type `text`, attached to `message` rows (`role` user/assistant).
//!   Tool, reasoning and step parts stay out of the transcript. Reading is
//!   fail-soft: a missing, locked or unrecognized database falls back to the
//!   rollout/snapshot discovery below instead of failing the scan.
//! * `~/.zcode/cli/rollout/model-io-sess_<id>.jsonl` — one file per session,
//!   one JSON row per model call with `sessionId`, `startedAt`,
//!   `model.modelId`, the request body and `response.usage`
//!   (`inputTokens`/`outputTokens`/`totalTokens`/`cacheReadTokens`/
//!   `cacheWriteTokens`, matching the official `ZCodeUsage` fields). Rollouts
//!   proved incomplete and transient on real machines (files are pruned while
//!   the internal database keeps every billed request). They supply the
//!   transcript only when that database has no `message`/`part` text.
//! * `~/.zcode/v2/sessions/{workspaceHash}/{taskId}.json` — the legacy task
//!   snapshot format (`ZCodeSessionFile`: `meta` + `messages`), still written
//!   for imported/legacy tasks. Snapshots carry no token counters, so a
//!   snapshot-only session lists without usage instead of inventing numbers.
//! * `querySource` on model-io rows is not parent/child identity and is not read.
//!
//! `~/.zcode/v2/tasks-index.sqlite` is deliberately not read (ADR-10: avoid
//! coupling the internal schema).

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::history::usage::{self, RequestUsage};
use crate::history::{
    check_cancelled, discover_jsonl_controlled, read_jsonl_filtered, source_fingerprint_controlled,
    timestamp, valid_native_id, HistorySource, ParsedSession, UsageEvent, MAX_SOURCES,
};

const ROLLOUT_PREFIX: &str = "model-io-";

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    let root = super::data_root(home);
    let mut sources = Vec::new();
    let mut seen = HashSet::new();
    // The internal database wins when readable: it knows every session with
    // its real working directory and the complete billed usage.
    let database = root.join("cli").join("db").join("db.sqlite");
    if let Ok(index) = internal_index(&database, cancelled) {
        for (id, stamp) in index.sessions {
            if seen.insert(id.clone()) {
                sources.push(HistorySource { native_title: None,
                    path: database.clone(),
                    native_id: Some(id),
                    fingerprint: format!("zcode-session-v5|{stamp}"),
                    fingerprint_error: None,
                });
                if sources.len() > MAX_SOURCES {
                    return Err("ZCode 会话源超过 5000 个，本次未删除旧索引".into());
                }
            }
        }
    }
    // Rollout logs come next: they carry the conversation transcript, and they
    // stand in completely when the internal database is unreadable. They win
    // over a legacy snapshot with the same native id.
    for mut source in discover_jsonl_controlled(
        &root.join("cli").join("rollout"),
        |path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(ROLLOUT_PREFIX) && name.ends_with(".jsonl"))
        },
        cancelled,
    )? {
        source.native_id = rollout_native_id(&source.path);
        if source
            .native_id
            .as_deref()
            .is_some_and(|id| seen.insert(id.to_owned()))
        {
            sources.push(source);
        }
    }
    for mut source in discover_jsonl_controlled(
        &root.join("v2").join("sessions"),
        |path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".json") && !name.ends_with(".deleted.json"))
        },
        cancelled,
    )? {
        source.native_id = source
            .path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .filter(|id| valid_native_id(id))
            .map(str::to_owned);
        if source
            .native_id
            .as_deref()
            .is_some_and(|id| seen.insert(id.to_owned()))
        {
            sources.push(source);
        }
    }
    Ok(sources)
}

fn rollout_native_id(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let id = name
        .strip_prefix(ROLLOUT_PREFIX)?
        .strip_suffix(".jsonl")?;
    valid_native_id(id).then(|| id.to_owned())
}

#[derive(Clone)]
struct InternalIndex {
    sessions: Vec<(String, String)>,
}

fn open_internal(database: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| format!("ZCode 内部数据库无法只读打开：{error}"))
}

/// Read the internal session store's session list. Any failure (missing file,
/// lock, schema drift) is reported as an error so discovery can fall back to
/// the rollout/snapshot artifacts instead of failing the whole scan.
fn internal_index(database: &Path, cancelled: &dyn Fn() -> bool) -> Result<InternalIndex, String> {
    static CACHE: std::sync::LazyLock<crate::history::source_cache::RevisionCache<InternalIndex>> = std::sync::LazyLock::new(crate::history::source_cache::RevisionCache::new);
    let mut index = CACHE.read(database, cancelled, || internal_database_index(database, cancelled))?;
    // Rollout files have an independent lifetime; always check their revisions.
    for (id, stamp) in &mut index.sessions {
        if let Some(path) = rollout_sibling(database, id).filter(|path| path.is_file()) {
            stamp.push('|');
            stamp.push_str(&source_fingerprint_controlled(&path, cancelled)?);
        }
    }
    Ok(index)
}

fn internal_database_index(database: &Path, cancelled: &dyn Fn() -> bool) -> Result<InternalIndex, String> {
    check_cancelled(cancelled)?;
    if !database.is_file() {
        return Err("ZCode 内部数据库不存在".into());
    }
    let connection = open_internal(database)?;
    connection
        .busy_timeout(std::time::Duration::from_millis(500))
        .map_err(|error| error.to_string())?;
    let connection = connection.unchecked_transaction().map_err(|error| error.to_string())?;
    let tables = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('session','model_usage')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| format!("ZCode 内部数据库结构无法识别：{error}"))?;
    if tables != 2 {
        return Err("ZCode 内部数据库缺少 session/model_usage 表".into());
    }
    let mut statement = connection
        .prepare("SELECT id, json_array(directory,title,time_created,time_updated) FROM session ORDER BY id")
        .map_err(|error| format!("ZCode 内部数据库结构无法识别：{error}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut hashes = BTreeMap::<String, Sha256>::new();
    for row in rows {
        check_cancelled(cancelled)?;
        let (id, metadata) = row.map_err(|error| error.to_string())?;
        if valid_native_id(&id) {
            if hashes.len() >= MAX_SOURCES { return Err("ZCode 会话源超过 5000 个".into()); }
            let mut hash = Sha256::new();
            hash.update(metadata.as_bytes());
            hashes.insert(id, hash);
        }
    }
    // Read the consumed columns once, including committed WAL records. Changes
    // to one session must not reparse every other session and its rollout.
    let mut statement = connection.prepare(
        "SELECT session_id, json_array(id,model_id,started_at,input_tokens,output_tokens,
            cache_read_input_tokens,cache_creation_input_tokens) FROM model_usage ORDER BY session_id,id"
    ).map_err(|error| error.to_string())?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|error| error.to_string())?;
    for row in rows {
        check_cancelled(cancelled)?;
        let (id, usage) = row.map_err(|error| error.to_string())?;
        if let Some(hash) = hashes.get_mut(&id) { hash.update(usage.as_bytes()); }
    }
    fold_transcript_revision(&connection, &mut hashes, cancelled)?;
    let sessions = hashes.into_iter().map(|(id, hash)| (id, crate::hex_lower(&hash.finalize()))).collect();
    Ok(InternalIndex { sessions })
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    let name = source
        .path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if name.starts_with(ROLLOUT_PREFIX) {
        parse_rollout(source, cancelled)
    } else if name == "db.sqlite" {
        parse_internal(source, cancelled)
    } else {
        parse_snapshot(source, cancelled)
    }
}

/// Internal-database session: identity, working directory and the billed
/// per-request usage come from `session`/`model_usage`. Conversation text
/// comes from `message`/`part` when those tables exist; a sibling rollout log
/// fills in only when the database has no readable text for this session.
fn parse_internal(source: &HistorySource, cancelled: &dyn Fn() -> bool) -> Result<ParsedSession, String> {
    check_cancelled(cancelled)?;
    let id = source
        .native_id
        .clone()
        .ok_or("ZCode 内部数据库会话缺少 id")?;
    let connection = open_internal(&source.path)?;
    let (directory, title, created, updated) = connection
        .query_row(
            "SELECT directory, title, time_created, time_updated FROM session WHERE id = ?1",
            [&id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                ))
            },
        )
        .map_err(|_| "ZCode 内部数据库 session 行缺失或结构变化".to_string())?;
    let mut session = ParsedSession::new();
    session.native_id = Some(id.clone());
    if let Some(title) = title.filter(|title| !title.trim().is_empty()) {
        session.title = title.chars().take(96).collect();
    }
    session.cwd = directory.filter(|directory| !directory.trim().is_empty());
    session.started_at = created;
    session.updated_at = updated;
    {
        let mut statement = connection
            .prepare(
                "SELECT id, model_id, started_at, input_tokens, output_tokens,
                        cache_read_input_tokens, cache_creation_input_tokens
                 FROM model_usage WHERE session_id = ?1 ORDER BY started_at",
            )
            .map_err(|_| "ZCode 内部数据库 model_usage 结构变化".to_string())?;
        let rows = statement
            .query_map([&id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        for row in rows {
            check_cancelled(cancelled)?;
            let (usage_id, model, started, input, output, read, write) =
                row.map_err(|error| error.to_string())?;
            let count = |value: Option<i64>| value.map(|value| value.max(0) as u64);
            let Some(counts) = usage::from_optional(
                count(input),
                count(output),
                count(read),
                count(write),
            )
            .map(usage::clamp_cache_inside_input) else {
                continue;
            };
            // Cancelled/error requests are exactly the all-zero rows, so the
            // active check drops them without trusting the status column.
            if !usage::active(counts) {
                continue;
            }
            if session.model.is_none() {
                session.model.clone_from(&model);
            }
            session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
                request_count: Some(1),
                id: usage_id,
                timestamp: started,
                model,
                input: Some(counts.input),
                output: Some(counts.output),
                cache_read: Some(counts.read),
                cache_write: Some(counts.write),
                // computed_total_tokens = input_tokens + output_tokens, so the
                // cached share is inside input_tokens.
                input_includes_cache: true, attributions: Vec::new(),
            });
        }
    }
    let from_database = database_transcript(&connection, &id, cancelled, &mut session)?;
    if !from_database {
        if let Some(rollout) = rollout_sibling(&source.path, &id).filter(|path| path.is_file()) {
            let partial = rollout_transcript(&rollout, cancelled, &mut session)?;
            session.partial |= partial;
        }
    }
    session.finish(source)
}

/// Hash message identity and text-part bodies so a transcript edit rescans
/// that session only. Databases from before `message`/`part` existed skip
/// this and keep the rollout fingerprint.
fn fold_transcript_revision(
    connection: &Connection,
    hashes: &mut BTreeMap<String, Sha256>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    let Ok(mut statement) = connection.prepare(
        "SELECT session_id, id, IFNULL(json_extract(data, '$.role'), ''), IFNULL(time_updated, 0), IFNULL(sequence, -1)
         FROM message ORDER BY session_id, id",
    ) else {
        return Ok(());
    };
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, i64>(3)?, row.get::<_, i64>(4)?)))
        .map_err(|error| error.to_string())?;
    for row in rows {
        check_cancelled(cancelled)?;
        let (id, message_id, role, updated, sequence) = row.map_err(|error| error.to_string())?;
        if let Some(hash) = hashes.get_mut(&id) {
            hash.update(message_id.as_bytes());
            hash.update(role.as_bytes());
            hash.update(updated.to_string().as_bytes());
            hash.update(sequence.to_string().as_bytes());
        }
    }
    let Ok(mut statement) = connection.prepare(
        "SELECT session_id, id, IFNULL(json_extract(data, '$.text'), '')
         FROM part WHERE json_extract(data, '$.type') = 'text' ORDER BY session_id, id",
    ) else {
        return Ok(());
    };
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))
        .map_err(|error| error.to_string())?;
    for row in rows {
        check_cancelled(cancelled)?;
        let (id, part_id, text) = row.map_err(|error| error.to_string())?;
        if let Some(hash) = hashes.get_mut(&id) {
            hash.update(part_id.as_bytes());
            hash.update(text.as_bytes());
        }
    }
    Ok(())
}

/// Read user and assistant text parts. Returns whether any conversation text
/// was stored. A missing `message` or `part` table means the older rollout
/// fallback should run; tool, reasoning and step parts are not transcript.
fn database_transcript(
    connection: &Connection,
    session_id: &str,
    cancelled: &dyn Fn() -> bool,
    session: &mut ParsedSession,
) -> Result<bool, String> {
    let Ok(mut statement) = connection.prepare(
        "SELECT m.id, m.time_created, json_extract(m.data, '$.role'), json_extract(p.data, '$.text')
         FROM message m
         LEFT JOIN part p ON p.message_id = m.id AND json_extract(p.data, '$.type') = 'text'
         WHERE m.session_id = ?1
         ORDER BY m.sequence IS NULL, m.sequence, m.time_created, m.id,
                  p.sequence IS NULL, p.sequence, p.time_created, p.id",
    ) else {
        return Ok(false);
    };
    let rows = statement
        .query_map([session_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut current: Option<(String, String, Option<i64>, Vec<String>)> = None;
    let mut stored = false;
    let flush = |pending: Option<(String, String, Option<i64>, Vec<String>)>, session: &mut ParsedSession, stored: &mut bool| {
        let Some((id, role, time, texts)) = pending else { return; };
        let text = texts.join("\n\n");
        let before = session.messages.len();
        session.add_message(id, &role, text, time);
        *stored |= session.messages.len() > before;
    };
    for row in rows {
        check_cancelled(cancelled)?;
        let (id, time, role, text) = row.map_err(|error| error.to_string())?;
        let Some(role) = role.filter(|role| role == "user" || role == "assistant") else { continue; };
        if current.as_ref().is_none_or(|pending| pending.0 != id) {
            flush(current.take(), session, &mut stored);
            current = Some((id, role, time, Vec::new()));
        }
        if let Some(text) = text.filter(|text| !text.trim().is_empty()) {
            if let Some(pending) = current.as_mut() { pending.3.push(text); }
        }
    }
    flush(current.take(), session, &mut stored);
    Ok(stored)
}

/// `db.sqlite` lives at `<root>/cli/db/db.sqlite` and the rollout logs at
/// `<root>/cli/rollout/`, so the sibling log for a database session is one
/// ancestors() hop away from the database root.
fn rollout_sibling(database: &Path, id: &str) -> Option<PathBuf> {
    database
        .ancestors()
        .nth(3)
        .map(|root| root.join("cli").join("rollout").join(format!("{ROLLOUT_PREFIX}{id}.jsonl")))
}

/// Legacy task snapshot (`ZCodeSessionFile`): meta + persisted messages. The
/// format has no token counters, so usage stays empty.
fn parse_snapshot(source: &HistorySource, cancelled: &dyn Fn() -> bool) -> Result<ParsedSession, String> {
    check_cancelled(cancelled)?;
    let text = std::fs::read_to_string(&source.path).map_err(|error| error.to_string())?;
    let value: Value =
        serde_json::from_str(&text).map_err(|error| format!("ZCode 任务快照不是有效 JSON：{error}"))?;
    let meta = value
        .get("meta")
        .ok_or("ZCode 任务快照缺少 meta 字段")?;
    let mut session = ParsedSession::new();
    session.native_id = meta
        .get("taskId")
        .and_then(Value::as_str)
        .filter(|id| valid_native_id(id))
        .map(str::to_owned)
        .or_else(|| source.native_id.clone());
    if let Some(title) = meta.get("title").and_then(Value::as_str) {
        session.title = title.to_owned();
    }
    session.cwd = meta
        .get("workspacePath")
        .and_then(Value::as_str)
        .map(str::to_owned);
    session.model = meta
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_owned);
    session.started_at = meta.get("createdAt").and_then(timestamp);
    session.updated_at = meta.get("updatedAt").and_then(timestamp);
    if let Some(messages) = value.get("messages").and_then(Value::as_array) {
        for (index, message) in messages.iter().enumerate() {
            let role = message.get("role").and_then(Value::as_str).unwrap_or("");
            if role != "user" && role != "assistant" {
                continue;
            }
            let Some(content) = message.get("content").and_then(Value::as_str) else {
                continue;
            };
            let id = message
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("message-{index}"));
            session.add_message(id, role, content.to_owned(), message.get("timestamp").and_then(timestamp));
            if session.model.is_none() {
                session.model = message
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
        }
    } else {
        session.partial = true;
    }
    session.finish(source)
}

/// Fold a rollout log's conversation into `session`. Request bodies repeat the
/// whole conversation on every model call, so only each row's newest user
/// prompt is recorded, plus non-empty assistant response texts.
fn rollout_transcript(
    path: &Path,
    cancelled: &dyn Fn() -> bool,
    session: &mut ParsedSession,
) -> Result<bool, String> {
    let source = HistorySource { native_title: None,
        path: path.to_path_buf(),
        native_id: None,
        fingerprint: String::new(),
        fingerprint_error: None,
    };
    let mut seen_prompts = HashSet::new();
    read_jsonl_filtered(&source, cancelled, |_| false, |line, row| {
        if row.get("type").and_then(Value::as_str) != Some("model_io") {
            return;
        }
        let time = row.get("startedAt").and_then(timestamp);
        if let Some(prompt) = newest_user_prompt(&row) {
            if seen_prompts.insert(prompt.clone()) {
                session.add_message(format!("line-{line}-user"), "user", prompt, time);
            }
        }
        if let Some(text) = row
            .pointer("/response/text")
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty())
        {
            session.add_message(
                format!("line-{line}-assistant"),
                "assistant",
                text.to_owned(),
                time,
            );
        }
    })
}

/// Model-io rollout log standing in for the whole session: transcript plus
/// usage. Every row with a non-empty `response.usage` becomes one usage event.
/// `inputTokens` already contains the cached input (`totalTokens = input +
/// output`), which the shared report normalizes through
/// `input_includes_cache`.
fn parse_rollout(source: &HistorySource, cancelled: &dyn Fn() -> bool) -> Result<ParsedSession, String> {
    let mut session = ParsedSession::new();
    session.native_id = source.native_id.clone();
    let partial = rollout_transcript(&source.path, cancelled, &mut session)?;
    session.partial |= partial;
    let mut events: BTreeMap<String, RequestUsage> = BTreeMap::new();
    let partial = read_jsonl_filtered(source, cancelled, |_| false, |line, row| {
        if row.get("type").and_then(Value::as_str) != Some("model_io") {
            return;
        }
        let model = row
            .get("model")
            .and_then(|model| model.get("modelId"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        if model.is_some() {
            session.model.clone_from(&model);
        }
        let response = row.get("response").unwrap_or(&Value::Null);
        let Some(counts) = response.get("usage").and_then(usage_counts) else {
            return;
        };
        if !usage::active(counts) {
            return;
        }
        let key = row
            .get("requestId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("line-{line}"));
        usage::keep_largest_output(
            &mut events,
            key,
            RequestUsage {
                native_cost_usd: None,
                counts,
                model,
                timestamp: row.get("startedAt").and_then(timestamp),
            },
        );
    })?;
    session.partial |= partial;
    session.usage = events
        .into_iter()
        .map(|(id, event)| UsageEvent { native_cost_usd: None, native_usage: None,
            request_count: Some(1),
            id,
            model: event.model,
            timestamp: event.timestamp,
            input: Some(event.counts.input),
            output: Some(event.counts.output),
            cache_read: Some(event.counts.read),
            cache_write: Some(event.counts.write),
            input_includes_cache: true, attributions: Vec::new(),
        })
        .collect();
    session.finish(source)
}

fn usage_counts(usage: &Value) -> Option<crate::history::usage::TokenCounts> {
    // An empty usage object (failed/streaming row) is not a billed call.
    if !usage.as_object().is_some_and(|fields| !fields.is_empty()) {
        return None;
    }
    usage::from_optional(
        usage::field(usage, "inputTokens"),
        usage::field(usage, "outputTokens"),
        usage::field(usage, "cacheReadTokens"),
        usage::field(usage, "cacheWriteTokens"),
    )
}

/// The newest user text of a row's request body: the last `user` message whose
/// content has a plain text block (tool results and nested history are not
/// re-recorded).
fn newest_user_prompt(row: &Value) -> Option<String> {
    let messages = row
        .get("request")
        .and_then(|request| request.get("body"))
        .and_then(|body| body.get("messages"))
        .and_then(Value::as_array)?;
    messages.iter().rev().find_map(|message| {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            return None;
        }
        match message.get("content") {
            Some(Value::String(text)) => (!text.trim().is_empty()).then(|| text.clone()),
            Some(Value::Array(blocks)) => blocks.iter().find_map(|block| {
                if block.get("type").and_then(Value::as_str) != Some("text") {
                    return None;
                }
                block
                    .get("text")
                    .and_then(Value::as_str)
                    .filter(|text| !text.trim().is_empty())
                    .map(str::to_owned)
            }),
            _ => None,
        }
    })
}

