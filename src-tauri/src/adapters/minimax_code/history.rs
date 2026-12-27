//! MiniMax Code (`mcode`) sessions, read-only.
//!
//! Verified layout under the data directory (`MINIMAX_DATA_DIR`, else
//! `MAVIS_DATA_DIR`, else `~/.minimax`):
//! `v2/sessions/YYYY/MM/DD/<stamp>-session_<token>/`.
//!
//! `manifest.json` is schema 1, layout `v2-final-dated-session`, source
//! `local-runtime`. `sessionId` is `mvs_` plus 32 hex digits and is the id
//! `--session` accepts. `messages.jsonl` rows are `{message_id, message}`.
//! User text is `canonicalTextRange` inside the text blocks. The surrounding
//! `system-reminder`, `agent-context`, `media-output-reminder`, and
//! `mcode-tools-master-reminder` tags are wrappers, not the request.
//! Assistant `thinking` blocks are not shown.
//!
//! Token buckets live on the assistant message `usage` object: `input`,
//! `output`, `cacheRead`, and `cacheWrite`. On the checked file they sum to
//! `totalTokens`, so input does not include cache. `usage.cost` is all zeros
//! and is not a price. A message without those four buckets contributes no
//! usage row, so the usage tab stays unknown instead of showing 0.
//!
//! Title and working directory are not in the transcript. They are
//! `local_runtime_sessions.title` and `workspace_dir` (else
//! `project_workspace_dir`) in `v2/sqlite/runtime-state.sqlite`, opened
//! read-only. Only those identity columns are selected. Archived, hidden,
//! and non-conversation rows stay out of the list. A non-empty
//! `parent_session_id` leaves that directory out of the list only when the
//! identity database can be read. Its transcript is attached to that direct
//! parent, and a further direct child is attached under its own parent.
//! Usage from each attached transcript is counted once on the root session.
//! A missing identity file does not invent a parent link, so the directory
//! stays its own session. If the file exists but cannot be read, discovery
//! still indexes each directory as its own session and does not invent a
//! parent link. A later listing in the same refresh, while an account context
//! is active, reuses that snapshot and does not read or replace it. The next
//! listing without an account context reads again. Parsing keeps the snapshot
//! from the listing even if the identity file disappears. Cancellation still
//! stops the scan. A parent id cycle is not followed. `auth/`,
//! `llm-call.json`, and the runtime token table are not opened.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{data_dir, DataDir};
use crate::history::source_cache::RevisionCache;
use crate::history::usage;
use crate::history::{
    check_cancelled, read_jsonl_filtered, source_fingerprint_controlled, timestamp, valid_native_id,
    AgentKind, ChildSession, HistorySource, ParsedSession, UsageAttribution, UsageEvent, MAX_SOURCES,
};

const PARSER_VERSION: &str = "minimax-code-session-v4";
const LAYOUT: &str = "v2-final-dated-session";
const LOCAL_SOURCE: &str = "local-runtime";
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;

const WRAPPERS: [&str; 4] = [
    "system-reminder",
    "agent-context",
    "media-output-reminder",
    "mcode-tools-master-reminder",
];

struct Manifest {
    id: String,
    created_at: Option<i64>,
    updated_at: Option<i64>,
}

#[derive(Clone, Debug)]
struct Identity {
    title: Option<String>,
    cwd: Option<String>,
    include: bool,
    /// Set only when the identity row has a non-empty parent id.
    parent: Option<String>,
    /// True when the row would be a normal conversation if it had no parent.
    linkable: bool,
}

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    match data_dir(home) {
        DataDir::Unavailable => Err("MiniMax Code 数据目录不是安全的绝对路径".into()),
        DataDir::Directory(root) => sources_in(&root, cancelled),
    }
}

fn sources_in(root: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    let sessions = root.join("v2").join("sessions");
    if !sessions.exists() {
        return Ok(Vec::new());
    }
    if !is_real_dir(&sessions) {
        return Err("MiniMax Code 会话目录不可读取".into());
    }
    let mut directories = Vec::new();
    collect_sessions(&sessions, cancelled, &mut directories)?;
    directories.sort();
    let identities = discovery_identities(&sessions, cancelled)?;
    let mut ready = Vec::new();
    let mut result = Vec::new();
    for directory in directories {
        check_cancelled(cancelled)?;
        let manifest_path = directory.join("manifest.json");
        if !is_real_file(&manifest_path) {
            continue;
        }
        match read_manifest(&manifest_path) {
            Ok(None) => continue,
            Ok(Some(manifest)) => {
                let identity = identities.get(&manifest.id);
                let messages = directory.join("messages.jsonl");
                let path = if is_real_file(&messages) { messages } else { manifest_path };
                let title = identity.and_then(|item| item.title.clone());
                let cwd = identity.and_then(|item| item.cwd.clone());
                let stamp = source_fingerprint_controlled(&path, cancelled);
                ready.push(ReadySession {
                    id: manifest.id,
                    path,
                    title,
                    cwd,
                    include: identity.is_none_or(|item| item.include),
                    stamp,
                });
            }
            Err(error) => result.push(HistorySource {
                native_title: None,
                path: manifest_path,
                native_id: None,
                fingerprint: String::new(),
                fingerprint_error: Some(error),
            }),
        }
    }
    let mut ready_by_id: HashMap<&str, &ReadySession> = HashMap::new();
    for item in &ready {
        ready_by_id.insert(item.id.as_str(), item);
    }
    // Identity links, not only directories that exist today. A missing
    // intermediate directory still contributes its descendant stamp.
    let mut children_of: HashMap<String, Vec<String>> = HashMap::new();
    for (id, item) in identities.iter() {
        if item.linkable {
            if let Some(parent) = &item.parent {
                children_of.entry(parent.clone()).or_default().push(id.clone());
            }
        }
    }
    for item in &ready {
        if !item.include {
            continue;
        }
        let mut child_stamps = Vec::new();
        let mut visiting = HashSet::new();
        descendant_stamps(
            &item.id,
            identities.as_ref(),
            &ready_by_id,
            &children_of,
            &mut visiting,
            &mut child_stamps,
        );
        child_stamps.sort();
        let child_stamp = crate::hex_lower(&Sha256::digest(child_stamps.join("\n").as_bytes()));
        let (fingerprint, fingerprint_error) = match &item.stamp {
            Ok(value) => (
                format!(
                    "{PARSER_VERSION}|{value}|{}|{child_stamp}",
                    identity_stamp(item.title.as_deref(), item.cwd.as_deref())
                ),
                None,
            ),
            Err(error) => (String::new(), Some(error.clone())),
        };
        result.push(HistorySource {
            native_title: item.title.clone(),
            path: item.path.clone(),
            native_id: Some(item.id.clone()),
            fingerprint,
            fingerprint_error,
        });
        if result.len() > MAX_SOURCES {
            return Err("MiniMax Code 会话源超过 5000 个，本次未删除旧索引".into());
        }
    }
    Ok(result)
}

struct ReadySession {
    id: String,
    path: PathBuf,
    title: Option<String>,
    cwd: Option<String>,
    include: bool,
    stamp: Result<String, String>,
}

fn descendant_stamps(
    id: &str,
    identities: &HashMap<String, Identity>,
    ready_by_id: &HashMap<&str, &ReadySession>,
    children_of: &HashMap<String, Vec<String>>,
    visiting: &mut HashSet<String>,
    stamps: &mut Vec<String>,
) {
    if !visiting.insert(id.to_owned()) {
        return;
    }
    if let Some(child_ids) = children_of.get(id) {
        for child_id in child_ids {
            if visiting.contains(child_id) {
                continue;
            }
            let title = identities.get(child_id).and_then(|item| item.title.as_deref()).unwrap_or("");
            let material = match ready_by_id.get(child_id.as_str()) {
                Some(child) => match &child.stamp {
                    Ok(value) => value.clone(),
                    Err(error) => format!("error:{error}"),
                },
                None => "missing".to_owned(),
            };
            stamps.push(format!("{child_id}|{title}|{material}"));
            descendant_stamps(child_id, identities, ready_by_id, children_of, visiting, stamps);
        }
    }
    visiting.remove(id);
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    check_cancelled(cancelled)?;
    if source.path.is_symlink() {
        return Err("MiniMax Code 会话文件为符号链接，已跳过".into());
    }
    let directory = session_directory(&source.path).ok_or("MiniMax Code 会话目录无法定位")?;
    let manifest = read_manifest(&directory.join("manifest.json"))
        .map_err(|error| format!("MiniMax Code 会话清单无法读取：{error}"))?
        .ok_or("MiniMax Code 会话清单版本未核对")?;
    if source
        .native_id
        .as_deref()
        .is_some_and(|id| id != manifest.id)
    {
        return Err("会话 ID 与清单不一致".into());
    }
    let identities = match identity_database(directory) {
        Some(path) => identities_for_parse(&path, cancelled)?,
        None => Arc::new(HashMap::new()),
    };
    let identity = identities.get(&manifest.id);
    let mut session = ParsedSession::new();
    session.native_id = Some(manifest.id);
    session.started_at = manifest.created_at;
    session.updated_at = manifest.updated_at;
    if let Some(identity) = identity.as_ref() {
        session.title = identity.title.clone().unwrap_or_default();
        session.cwd = identity.cwd.clone();
    }
    if source.path.file_name().and_then(|name| name.to_str()) == Some("messages.jsonl") {
        let partial = read_jsonl_filtered(source, cancelled, |_| false, |index, row| {
            consume_row(&mut session, index, &row);
        })?;
        session.partial |= partial;
    }
    if let Some(parent_id) = session.native_id.clone() {
        attach_direct_children(&mut session, directory, &parent_id, identities.as_ref(), cancelled)?;
    }
    session.finish(source)
}

fn collect_sessions(
    sessions: &Path,
    cancelled: &dyn Fn() -> bool,
    found: &mut Vec<PathBuf>,
) -> Result<(), String> {
    for year in read_children(sessions)? {
        check_cancelled(cancelled)?;
        if !is_digits(&year, 4) {
            continue;
        }
        let year_path = sessions.join(&year);
        if !is_real_dir(&year_path) {
            continue;
        }
        for month in read_children(&year_path)? {
            check_cancelled(cancelled)?;
            if !is_digits(&month, 2) {
                continue;
            }
            let month_path = year_path.join(&month);
            if !is_real_dir(&month_path) {
                continue;
            }
            for day in read_children(&month_path)? {
                check_cancelled(cancelled)?;
                if !is_digits(&day, 2) {
                    continue;
                }
                let day_path = month_path.join(&day);
                if !is_real_dir(&day_path) {
                    continue;
                }
                for name in read_children(&day_path)? {
                    let path = day_path.join(&name);
                    if is_real_dir(&path) && name.contains("-session_") {
                        found.push(path);
                    }
                }
            }
        }
    }
    Ok(())
}

fn consume_row(session: &mut ParsedSession, index: usize, row: &Value) {
    let message = row.get("message").filter(|value| value.is_object()).unwrap_or(row);
    let role = message.get("role").and_then(Value::as_str).unwrap_or("");
    if role != "user" && role != "assistant" {
        if !role.is_empty() {
            session.partial = true;
        }
        return;
    }
    let id = row
        .get("message_id")
        .and_then(Value::as_str)
        .filter(|id| valid_native_id(id))
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{}:line-{index}", session.native_id.as_deref().unwrap_or("unknown")));
    let time = message.get("timestamp").and_then(timestamp);
    let text = if role == "user" {
        user_text(session, message)
    } else {
        joined_text(message.get("content").unwrap_or(&Value::Null))
    };
    session.add_message(id.clone(), role, text, time);
    if role == "assistant" {
        add_usage(session, &id, time, message);
    }
}

fn add_usage(session: &mut ParsedSession, id: &str, time: Option<i64>, message: &Value) {
    let Some(usage) = message.get("usage") else {
        return;
    };
    if !usage.is_object() {
        session.partial = true;
        return;
    }
    let input = usage::field(usage, "input");
    let output = usage::field(usage, "output");
    let read = usage::field(usage, "cacheRead");
    let write = usage::field(usage, "cacheWrite");
    // A missing bucket would be stored as NULL and later displayed as 0.
    // Keep the event only when the file itself has all four disjoint buckets.
    let (Some(input), Some(output), Some(read), Some(write)) = (input, output, read, write) else {
        session.partial = true;
        return;
    };
    if let Some(total) = usage::field(usage, "totalTokens") {
        if input.saturating_add(output).saturating_add(read).saturating_add(write) != total {
            session.partial = true;
        }
    }
    let model = message
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_owned);
    if session.model.is_none() {
        session.model.clone_from(&model);
    }
    session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
        request_count: Some(1),
        id: id.to_owned(),
        model,
        timestamp: time,
        input: Some(input),
        output: Some(output),
        cache_read: Some(read),
        cache_write: Some(write),
        input_includes_cache: false, attributions: Vec::new(),
    });
}

fn user_text(session: &mut ParsedSession, message: &Value) -> String {
    let full = joined_text(message.get("content").unwrap_or(&Value::Null));
    let Some(span) = message.get("canonicalTextRange") else {
        return outside_wrappers(&full).trim().to_owned();
    };
    match canonical_slice(&full, span) {
        Some(text) => text.trim().to_owned(),
        None => {
            session.partial = true;
            String::new()
        }
    }
}

fn canonical_slice(text: &str, span: &Value) -> Option<String> {
    let start = offset(span.get("startOffset")?)?;
    let end = offset(span.get("endOffset")?)?;
    let count = text.chars().count();
    if start > end || end > count {
        return None;
    }
    Some(text.chars().skip(start).take(end - start).collect())
}

fn offset(value: &Value) -> Option<usize> {
    value.as_u64().and_then(|value| usize::try_from(value).ok())
}

fn joined_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| {
                let kind = part.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(kind, "text" | "input_text" | "output_text") {
                    part.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect(),
        _ => String::new(),
    }
}

fn outside_wrappers(text: &str) -> String {
    let mut current = text.to_owned();
    for tag in WRAPPERS {
        let open = format!("<{tag}>");
        let close = format!("</{tag}>");
        let mut next = String::new();
        let mut rest = current.as_str();
        while let Some(start) = rest.find(&open) {
            next.push_str(&rest[..start]);
            let after = &rest[start + open.len()..];
            if let Some(end) = after.find(&close) {
                rest = &after[end + close.len()..];
            } else {
                rest = "";
                break;
            }
        }
        next.push_str(rest);
        current = next;
    }
    current
}

fn read_manifest(path: &Path) -> Result<Option<Manifest>, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Ok(None);
    }
    if metadata.len() > MAX_MANIFEST_BYTES {
        return Err("会话清单过大，未读取".into());
    }
    let text = fs::read_to_string(path).map_err(|error| error.to_string())?;
    let value: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(_) => return Err("会话清单无法解析".into()),
    };
    if value.get("schemaVersion").and_then(Value::as_i64) != Some(1)
        || value.get("layout").and_then(Value::as_str) != Some(LAYOUT)
        || value.get("source").and_then(Value::as_str) != Some(LOCAL_SOURCE)
    {
        return Ok(None);
    }
    let id = value.get("sessionId").and_then(Value::as_str).unwrap_or("");
    if !valid_session_id(id) {
        return Err("会话 ID 无效".into());
    }
    Ok(Some(Manifest {
        id: id.to_owned(),
        created_at: value.get("createdAtMs").and_then(timestamp),
        updated_at: value.get("updatedAtMs").and_then(timestamp),
    }))
}

fn valid_session_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("mvs_") else {
        return false;
    };
    valid_native_id(id) && rest.len() == 32 && rest.chars().all(|character| character.is_ascii_hexdigit())
}

fn identity_database(start: &Path) -> Option<PathBuf> {
    let mut current = start;
    loop {
        if current.file_name().and_then(|name| name.to_str()) == Some("v2") {
            return Some(current.join("sqlite").join("runtime-state.sqlite"));
        }
        current = current.parent()?;
    }
}

fn discovery_identities(
    sessions: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Arc<HashMap<String, Identity>>, String> {
    let Some(path) = identity_database(sessions) else {
        return Ok(Arc::new(HashMap::new()));
    };
    // Refresh lists once with no account context, then again for each saved
    // context. Those later calls must keep the snapshot behind the first
    // fingerprints. A missing file or a failed open must not replace it.
    if account_context_active() && held_database(&path) {
        check_cancelled(cancelled)?;
        return Ok(pinned_snapshot(&path).unwrap_or_else(|| Arc::new(HashMap::new())));
    }
    let snapshot = if !is_real_file(&path) {
        // No file is an empty snapshot for this discovery. Replace any older
        // pin so a file created before parse cannot add links the listing missed.
        let empty = Arc::new(HashMap::new());
        pin_identities(&path, empty.clone());
        empty
    } else {
        match identities(&path, cancelled) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                // Cancellation drops the pin. Drop the hold too so a later
                // context listing cannot pretend that discarded snapshot exists.
                clear_hold();
                return Err(error);
            }
        }
    };
    hold_database(&path);
    Ok(snapshot)
}

fn account_context_active() -> bool {
    crate::accounts::selection::current("minimax_code").is_some()
}

thread_local! {
    static HELD_DATABASE: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
}

fn held_database(path: &Path) -> bool {
    HELD_DATABASE.with(|held| held.borrow().as_ref().is_some_and(|held_path| held_path == path))
}

fn hold_database(path: &Path) {
    HELD_DATABASE.with(|held| *held.borrow_mut() = Some(path.to_path_buf()));
}

fn clear_hold() {
    HELD_DATABASE.with(|held| *held.borrow_mut() = None);
}

fn session_directory(path: &Path) -> Option<&Path> {
    let directory = path.parent()?;
    let name = directory.file_name().and_then(|name| name.to_str())?;
    name.contains("-session_").then_some(directory)
}

struct IdentityStore {
    cache: RevisionCache<Arc<HashMap<String, Identity>>>,
    pinned: Mutex<HashMap<PathBuf, Arc<HashMap<String, Identity>>>>,
}

fn identity_store() -> &'static IdentityStore {
    static STORE: LazyLock<IdentityStore> = LazyLock::new(|| IdentityStore {
        cache: RevisionCache::new(),
        pinned: Mutex::new(HashMap::new()),
    });
    &STORE
}

fn clear_identity_pin(database: &Path) {
    identity_store()
        .pinned
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(database);
}

fn pin_identities(database: &Path, value: Arc<HashMap<String, Identity>>) {
    identity_store()
        .pinned
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(database.to_owned(), value);
}

fn identities(database: &Path, cancelled: &dyn Fn() -> bool) -> Result<Arc<HashMap<String, Identity>>, String> {
    // Discovery primes this shared cache before the concurrent session parsers.
    // Arc avoids copying every identity for each transcript. The shared cache
    // checks both DB and WAL revisions and never retains failed reads.
    // A successful read is pinned so later parsers in this scan reuse it.
    // A failed read replaces that pin with an empty snapshot: directories stay
    // independent and parse does not attach links this discovery did not see.
    // Cancellation still fails the scan and drops the pin.
    let result = identity_store().cache.read(database, cancelled, || {
        read_identities(database, cancelled).map(Arc::new)
    });
    if let Err(error) = check_cancelled(cancelled) {
        clear_identity_pin(database);
        return Err(error);
    }
    match result {
        Ok(value) => {
            pin_identities(database, value.clone());
            Ok(value)
        }
        Err(error) if error.contains("取消") => {
            clear_identity_pin(database);
            Err(error)
        }
        Err(_) => {
            let empty = Arc::new(HashMap::new());
            pin_identities(database, empty.clone());
            Ok(empty)
        }
    }
}

fn identities_for_parse(
    database: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Arc<HashMap<String, Identity>>, String> {
    // The listing pinned the snapshot that produced this source. Keep it even
    // when the identity file has since disappeared; do not start a new empty table.
    if let Some(snapshot) = pinned_snapshot(database) {
        check_cancelled(cancelled)?;
        return Ok(snapshot);
    }
    if !is_real_file(database) {
        return Ok(Arc::new(HashMap::new()));
    }
    identities(database, cancelled)
}

fn pinned_snapshot(database: &Path) -> Option<Arc<HashMap<String, Identity>>> {
    identity_store()
        .pinned
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(database)
        .cloned()
}

fn read_identities(database: &Path, cancelled: &dyn Fn() -> bool) -> Result<HashMap<String, Identity>, String> {
    let mut found = HashMap::new();
    let connection = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ).map_err(|error| error.to_string())?;
    connection.busy_timeout(Duration::from_millis(500)).map_err(|error| error.to_string())?;
    connection.pragma_update(None, "query_only", 1).map_err(|error| error.to_string())?;
    let mut statement = connection.prepare(
        "SELECT session_id, title, workspace_dir, project_workspace_dir, session_kind, visibility, archived, parent_session_id
         FROM local_runtime_sessions",
    ).map_err(|error| error.to_string())?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, Option<i64>>(6)?,
            row.get::<_, Option<String>>(7)?,
        ))
    }).map_err(|error| error.to_string())?;
    for row in rows {
        check_cancelled(cancelled)?;
        let (id, title, workspace, project, kind, visibility, archived, parent) = match row {
            Ok(row) => row,
            // Preserve the previous per-row tolerance without caching actual
            // database read failures or losing other rows' visibility rules.
            Err(rusqlite::Error::InvalidColumnType(..)
                | rusqlite::Error::FromSqlConversionFailure(..)
                | rusqlite::Error::IntegralValueOutOfRange(..)) => continue,
            Err(error) => return Err(error.to_string()),
        };
        if !valid_session_id(&id) {
            continue;
        }
        let parent = parent.and_then(|value| {
            let trimmed = value.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        });
        let linkable = include_session(kind.as_deref(), visibility.as_deref(), archived, None);
        found.insert(
            id,
            Identity {
                title: clean_title(title),
                cwd: safe_workspace(workspace).or_else(|| safe_workspace(project)),
                include: linkable && parent.is_none(),
                parent,
                linkable,
            },
        );
    }
    Ok(found)
}

struct AttachState<'a> {
    known: &'a HashMap<String, Identity>,
    locations: &'a HashMap<String, PathBuf>,
    usage: &'a mut Vec<UsageEvent>,
    partial: &'a mut bool,
    visiting: HashSet<String>,
    cancelled: &'a dyn Fn() -> bool,
}

fn attach_direct_children(
    session: &mut ParsedSession,
    directory: &Path,
    parent_id: &str,
    known: &HashMap<String, Identity>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    if direct_children_of(known, parent_id, &HashSet::new()).is_empty() {
        return Ok(());
    }
    let locations = match sessions_root(directory) {
        Some(root) => index_manifests(&root, cancelled)?,
        None => HashMap::new(),
    };
    let mut state = AttachState {
        known,
        locations: &locations,
        usage: &mut session.usage,
        partial: &mut session.partial,
        visiting: HashSet::new(),
        cancelled,
    };
    attach_children(&mut session.children, parent_id, &mut state)
}

fn direct_children_of(
    known: &HashMap<String, Identity>,
    parent_id: &str,
    visiting: &HashSet<String>,
) -> Vec<(String, Identity)> {
    let mut children: Vec<(String, Identity)> = known
        .iter()
        .filter(|(id, item)| {
            item.linkable
                && item.parent.as_deref() == Some(parent_id)
                && id.as_str() != parent_id
                && !visiting.contains(id.as_str())
        })
        .map(|(id, item)| (id.clone(), item.clone()))
        .collect();
    children.sort_by(|left, right| left.0.cmp(&right.0));
    children
}

fn attach_children(
    nodes: &mut Vec<ChildSession>,
    parent_id: &str,
    state: &mut AttachState<'_>,
) -> Result<(), String> {
    if !state.visiting.insert(parent_id.to_owned()) {
        return Ok(());
    }
    for (id, identity) in direct_children_of(state.known, parent_id, &state.visiting) {
        check_cancelled(state.cancelled)?;
        let name = identity.title.clone();
        let mut node = match load_child_transcript(&id, state)? {
            Some(mut child) => {
                for event in &mut child.usage {
                    event.id = format!("child:{id}:{}", event.id);
                    event.attributions = vec![UsageAttribution {
                        kind: AgentKind::Subagent,
                        name: name.clone(),
                        session_key: Some(id.clone()),
                    }];
                }
                state.usage.append(&mut child.usage);
                ChildSession {
                    key: id.clone(),
                    name,
                    messages: child.messages,
                    readable: true,
                    children: Vec::new(),
                }
            }
            None => unreadable_child(&id, name),
        };
        attach_children(&mut node.children, &id, state)?;
        nodes.push(node);
    }
    state.visiting.remove(parent_id);
    Ok(())
}

fn load_child_transcript(id: &str, state: &mut AttachState<'_>) -> Result<Option<ParsedSession>, String> {
    let Some(child_dir) = state.locations.get(id) else {
        return Ok(None);
    };
    let messages = child_dir.join("messages.jsonl");
    if !is_real_file(&messages) {
        return Ok(None);
    }
    match read_body(id, &messages, state.cancelled) {
        Ok(child) => {
            if child.partial {
                *state.partial = true;
            }
            Ok(Some(child))
        }
        Err(error) if error.contains("取消") => Err(error),
        Err(_) => {
            *state.partial = true;
            Ok(None)
        }
    }
}

fn unreadable_child(id: &str, name: Option<String>) -> ChildSession {
    ChildSession {
        key: id.to_owned(),
        name,
        messages: Vec::new(),
        readable: false,
        children: Vec::new(),
    }
}

fn read_body(id: &str, path: &Path, cancelled: &dyn Fn() -> bool) -> Result<ParsedSession, String> {
    let mut session = ParsedSession::new();
    session.native_id = Some(id.to_owned());
    let source = HistorySource {
        native_title: None,
        path: path.to_path_buf(),
        native_id: Some(id.to_owned()),
        fingerprint: String::new(),
        fingerprint_error: None,
    };
    let partial = read_jsonl_filtered(&source, cancelled, |_| false, |index, row| {
        consume_row(&mut session, index, &row);
    })?;
    session.partial |= partial;
    Ok(session)
}

fn sessions_root(start: &Path) -> Option<PathBuf> {
    let mut current = start;
    loop {
        if current.file_name().and_then(|name| name.to_str()) == Some("sessions")
            && current.parent().and_then(|parent| parent.file_name()).and_then(|name| name.to_str()) == Some("v2")
        {
            return Some(current.to_path_buf());
        }
        current = current.parent()?;
    }
}

fn index_manifests(sessions: &Path, cancelled: &dyn Fn() -> bool) -> Result<HashMap<String, PathBuf>, String> {
    let mut directories = Vec::new();
    collect_sessions(sessions, cancelled, &mut directories)?;
    let mut found = HashMap::new();
    for directory in directories {
        check_cancelled(cancelled)?;
        let manifest = directory.join("manifest.json");
        if !is_real_file(&manifest) {
            continue;
        }
        if let Ok(Some(manifest)) = read_manifest(&manifest) {
            found.insert(manifest.id, directory);
        }
    }
    Ok(found)
}

fn include_session(kind: Option<&str>, visibility: Option<&str>, archived: Option<i64>, parent: Option<&str>) -> bool {
    if parent.is_some_and(|value| !value.trim().is_empty()) || archived.unwrap_or(0) != 0 {
        return false;
    }
    if visibility.is_some_and(|value| {
        let value = value.trim();
        !value.is_empty() && value != "visible"
    }) {
        return false;
    }
    if kind.is_some_and(|value| {
        let value = value.trim();
        !value.is_empty() && value != "conversation"
    }) {
        return false;
    }
    true
}

fn clean_title(value: Option<String>) -> Option<String> {
    let value = value?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(512).collect())
}

fn safe_workspace(value: Option<String>) -> Option<String> {
    let value = value?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() || path.components().any(|part| matches!(part, Component::ParentDir)) {
        return None;
    }
    Some(trimmed.to_owned())
}

fn identity_stamp(title: Option<&str>, cwd: Option<&str>) -> String {
    crate::hex_lower(&Sha256::digest(format!("{}\n{}", title.unwrap_or(""), cwd.unwrap_or("")).as_bytes()))
}

fn read_children(path: &Path) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for entry in fs::read_dir(path).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if let Some(name) = entry.file_name().to_str() {
            names.push(name.to_owned());
        }
    }
    Ok(names)
}

fn is_digits(name: &str, length: usize) -> bool {
    name.len() == length && name.chars().all(|character| character.is_ascii_digit())
}

fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .ok()
        .is_some_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
}

fn is_real_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .ok()
        .is_some_and(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
}

