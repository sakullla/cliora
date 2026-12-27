//! Antigravity session sources: `conversation_summaries.db` index,
//! `brain/<id>/transcript_full.jsonl` transcripts and per-conversation
//! `conversations/<id>.db` usage rows, read from two native layouts.
//!
//! [RE] evidence: third-party reverse engineering (codeburn against `agy`
//! 1.2.x; no 1.3-era install has produced data to desensitize, so every
//! legacy fixture is hand-built from the documented schema — 02 ADR-2
//! evidence policy) plus the 1.5.9 layout captured on the authorized remote
//! (`docs/verification/remote-workflow/agy-1.5.9/`, fixture
//! `tests/fixtures/history/antigravity-cli-1.5.9/sessions.json`), and the
//! 1.5.28 usage-row shapes read on a local Windows install (fixture
//! `tests/fixtures/history/antigravity-cli-1.5.28/sessions.json`).
//!
//! Data roots, both read-only and deduplicated by native conversation id
//! (the 1.5.9 root is scanned first, so an id stored in both roots keeps its
//! live copy and each source stays attributed to its own root's index):
//!
//! * legacy `~/.gemini/antigravity/` — `conversation_summaries` rows
//!   (`id`, `title`, `workspace`, `status`, `parent_conversation_id`).
//! * 1.5.9 `~/.gemini/antigravity-cli/` (the CLI settings directory after
//!   the native migration; the legacy root then stays empty with a
//!   `~/.gemini/config/.migrated` marker) — the index renames `id` to
//!   `conversation_id` and `workspace` to `workspace_uris` (a JSON array of
//!   paths), stamps `CASCADE_RUN_STATUS_*` statuses, adds columns
//!   (`preview`, `step_count`, `agent_name`, `nesting_depth`, …) and a
//!   `conversation_parents(conversation_id, parent_id)` table next to FTS5
//!   search tables; per-conversation databases add executor/trajectory
//!   tables beside `gen_metadata`.
//!
//! Sessions: a direct parent link (`parent_conversation_id`, plus the 1.5.9
//! `conversation_parents` table) attaches the child to that parent; it is
//! never an independent session. The child transcript is readable on its
//! own. A missing, unreadable, or failed usage database omits that child's
//! usage and leaves an already read transcript in place. A missing,
//! symlinked, or unreadable transcript keeps the node unreadable with an
//! empty body. The parent remains either way. Deeper descendants are not
//! merged.
//!
//! * `brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`
//!   — one JSON object per line: `{step_index, source, type, status,
//!   created_at, content, thinking?}`. Legacy rows type ∈ `USER_INPUT` /
//!   `PLANNER_RESPONSE` / `AGENT_RESPONSE`; 1.5.9 rows type ∈ `USER_INPUT` /
//!   `PLANNER_RESPONSE` / `GENERIC` / `SYSTEM_MESSAGE` / `ERROR_MESSAGE` /
//!   `CHECKPOINT`. Only the documented user/planner rows of each layout map
//!   to the timeline; the 1.5.9-only types have no verified timeline
//!   meaning and stay out rather than being guessed in. `thinking` stays
//!   out on both layouts.
//! * `conversations/<id>.db` — SQLite with a `gen_metadata` table of
//!   protobuf blobs (see [`protobuf`]): field 1 `ChatModel` → field 4
//!   `ModelUsageStats` (`exa.codeium_common_pb`: 2 input_tokens UNCACHED,
//!   3 output_tokens = 9 + 10, 4 cache_write_tokens, 5 cache_read_tokens,
//!   9 thinking_output_tokens, 10 response_output_tokens, 11 response_id),
//!   ChatModel 19 model config id, 21 display name; row field 4 generation
//!   uuid. Field 2 (stepIndices) is a bare varint in the legacy [RE] shape
//!   and length-delimited (packed/repeated) in every sampled 1.5.x row; its
//!   first entry names the transcript row of the same call. 1.5.9 also
//!   stamps a new unknown top-level field 8 (~0.3 KB), skipped as an
//!   ordinary unknown field.
//! * 1.5.9 transcripts carry a second, transcript-side usage source:
//!   `PLANNER_RESPONSE` rows hold `input_tokens`, `output_tokens`,
//!   `cache_read_tokens` and `model`. Those counters substitute for
//!   `gen_metadata` only when the conversation's usage database is missing,
//!   so one call is never counted from both sources; a present-but-drifted
//!   database degrades partial instead of being silently replaced.
//!
//! Usage semantics: stored `input_tokens` EXCLUDES cache read/write →
//! `input_includes_cache` is false on every event; stored `output_tokens`
//! already includes thinking output (field 3 = field 9 + field 10,
//! verified per row and treated as drift when it disagrees); duplicates are
//! dropped by `response_id`. Transcript-side events mirror the captured
//! counter semantics (the sanitized fixture records the same call with the
//! same three counters in both sources); they carry no cache-write field,
//! so that bucket stays unknown instead of zero. Strict degradation per the
//! [RE] policy: any structural mismatch (missing stats/response_id,
//! unexpected wire type, truncated blob, malformed transcript line, missing
//! own conversation database) skips that row and marks the session partial.
//! A direct child's missing usage database omits only that child's events.
//! Fields are never guessed. One 1.5.28 shape is not drift: a row attached
//! to no step, naming no response and holding no counters is a generation
//! outside the conversation and adds nothing.
//!
//! Event time (1.5.28 local capture, see [`transcript_time`]): the legacy [RE]
//! shape reads ChatModel 9 → 4, but no sampled 1.5.28 row carries that field —
//! ChatModel 9 holds fields 1, 2 and 10 there and no clock — so a database
//! row alone is untimed and the usage report drops it from every date
//! range. On the CLI layout the row therefore takes the `created_at` of the
//! transcript `PLANNER_RESPONSE` row it verifiably names: the same
//! `step_index` and all three equal counters. A row without such a match
//! keeps whatever time the database holds, or none.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use super::protobuf::{Mismatch, Reader};
use crate::history::{
    check_cancelled, text_content, timestamp as parse_timestamp, valid_native_id, AgentKind,
    ChildSession, HistorySource, ParsedSession, UsageAttribution, UsageEvent, MAX_SOURCES,
};

const MAX_TRANSCRIPT_LINES: usize = 4_000;

/// Which native layout an index (and its rows) follows. Detected from the
/// index columns, never from a version probe: `conversation_summaries` uses
/// `id`/`workspace` through 1.3.x and `conversation_id`/`workspace_uris`
/// since 1.5.9.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Layout {
    /// Legacy `~/.gemini/antigravity/` ([RE] agy 1.2.x schema).
    Legacy,
    /// 1.5.9 `~/.gemini/antigravity-cli/` (remote-evidenced schema).
    Cli,
}

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    // The 1.5.9 root is scanned first: a migrated machine keeps its live ids
    // there while the legacy root stays empty, and one id stored in both
    // roots keeps the live copy — never two entries. Each source's path
    // attributes it to the root's own index.
    let cli_root = super::cli_data_root(home);
    let legacy_root = super::data_root(home);
    scan_root(&cli_root, cancelled, &mut out, &mut seen)?;
    if legacy_root != cli_root {
        scan_root(&legacy_root, cancelled, &mut out, &mut seen)?;
    }
    Ok(out)
}

fn scan_root(
    root: &Path,
    cancelled: &dyn Fn() -> bool,
    out: &mut Vec<HistorySource>,
    seen: &mut HashSet<String>,
) -> Result<(), String> {
    let index = root.join("conversation_summaries.db");
    if !index.is_file() {
        return Ok(());
    }
    let (connection, layout) = open_summaries(&index)?;
    let summaries = read_summaries(&connection, layout, cancelled)?;
    let children_of = children_map(&connection, layout, &summaries)?;
    // Every id linked as a direct child (column or parents table) stays with
    // its parent instead of listing independently.
    let linked_children: HashSet<&str> = children_of
        .values()
        .flatten()
        .map(|(id, _)| id.as_str())
        .collect();
    for row in &summaries {
        check_cancelled(cancelled)?;
        // An empty or blank parent column means a root conversation (1.5.9 writes '').
        if linked_parent(row.parent.as_deref()).is_some()
            || linked_children.contains(row.id.as_str())
            || !valid_native_id(&row.id)
        {
            continue;
        }
        if !seen.insert(row.id.clone()) {
            // Already listed from the earlier (live) root: a duplicate id
            // must not appear twice.
            continue;
        }
        if out.len() >= MAX_SOURCES {
            return Err("Antigravity 会话源超过 5000 个，本次未删除旧索引".into());
        }
        let id = &row.id;
        let title = &row.title;
        let workspace = &row.workspace;
        let status = &row.status;
        // Discovery reads only revisions, never every transcript/protobuf blob.
        // Only this conversation's own transcript and usage database can set
        // fingerprint_error. A direct child's stamp or open failure stays in
        // the parent stamp so the scan still parses the parent.
        let prefix = match layout {
            Layout::Legacy => "antigravity-session-v3",
            // v2 gives usage rows their event time, so every session indexed
            // by the untimed v1 parser is parsed again once.
            Layout::Cli => "antigravity-session-cli-v2",
        };
        let checked = (|| -> Result<String, String> {
            let transcript = crate::history::source_cache::optional_stamp(&transcript_path(root, id), cancelled)?;
            let usage = usage_stamp(root, id, cancelled)?;
            let mut children = Vec::new();
            for (child_id, child_title) in children_of.get(id).into_iter().flatten() {
                children.push(child_revision(child_id, child_title, root, cancelled)?);
            }
            children.sort();
            Ok(format!(
                "{prefix}|{id}|{title:?}|{workspace:?}|{status:?}|{transcript}|{usage}|{}",
                children.join(",")
            ))
        })();
        out.push(HistorySource {
            native_title: title.clone().filter(|title| !title.trim().is_empty()),
            path: index.clone(),
            native_id: Some(id.clone()),
            fingerprint: checked.as_ref().cloned().unwrap_or_default(),
            fingerprint_error: checked.err(),
        });
    }
    Ok(())
}

fn read_summaries(
    connection: &Connection,
    layout: Layout,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<SummaryRow>, String> {
    let sql = match layout {
        Layout::Legacy => "SELECT id, title, workspace, status, parent_conversation_id
             FROM conversation_summaries ORDER BY rowid DESC",
        Layout::Cli => "SELECT conversation_id, title, workspace_uris, status, parent_conversation_id
             FROM conversation_summaries ORDER BY rowid DESC",
    };
    let mut statement = connection
        .prepare(sql)
        .map_err(|error| format!("Antigravity 会话索引结构无法识别：{error}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok(SummaryRow {
                id: row.get(0)?,
                title: row.get(1)?,
                workspace: row.get(2)?,
                status: row.get(3)?,
                parent: row.get(4)?,
            })
        })
        .map_err(|error| format!("Antigravity 会话索引结构无法识别：{error}"))?;
    let mut summaries = Vec::new();
    for row in rows {
        check_cancelled(cancelled)?;
        summaries.push(row.map_err(|error| error.to_string())?);
    }
    Ok(summaries)
}

/// Parent id → direct children (id, title), built from one index.
type ChildLinks = HashMap<String, Vec<(String, Option<String>)>>;

/// Direct-child map for one index. Both layouts link through the
/// `parent_conversation_id` column; 1.5.9 additionally records links in the
/// `conversation_parents(conversation_id, parent_id)` table (empty on the
/// evidence machine, but a native link wherever present). A child linked in
/// both places is attached once.
fn children_map(
    connection: &Connection,
    layout: Layout,
    summaries: &[SummaryRow],
) -> Result<ChildLinks, String> {
    let mut children_of: ChildLinks = HashMap::new();
    for row in summaries {
        if let Some(parent) = linked_parent(row.parent.as_deref()) {
            if valid_native_id(&row.id) && valid_native_id(parent) {
                children_of
                    .entry(parent.to_owned())
                    .or_default()
                    .push((row.id.clone(), row.title.clone()));
            }
        }
    }
    if layout != Layout::Cli {
        return Ok(children_of);
    }
    for (child, parent) in parent_links(connection)? {
        if !valid_native_id(&child) || !valid_native_id(&parent) {
            continue;
        }
        let entry = children_of.entry(parent).or_default();
        if entry.iter().any(|(id, _)| id == &child) {
            continue;
        }
        let title = summaries
            .iter()
            .find(|row| row.id == child)
            .and_then(|row| row.title.clone());
        entry.push((child, title));
    }
    Ok(children_of)
}

/// All rows of the 1.5.9 `conversation_parents` table; an absent table is no
/// extra links, not an error.
fn parent_links(connection: &Connection) -> Result<Vec<(String, String)>, String> {
    let exists = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='conversation_parents'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| format!("Antigravity 会话索引结构无法识别：{error}"))?;
    if exists != 1 {
        return Ok(Vec::new());
    }
    let mut statement = connection
        .prepare("SELECT conversation_id, parent_id FROM conversation_parents ORDER BY conversation_id, parent_id")
        .map_err(|error| format!("Antigravity 会话索引结构无法识别：{error}"))?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|error| format!("Antigravity 会话索引结构无法识别：{error}"))?;
    Ok(rows.flatten().collect())
}

struct SummaryRow {
    id: String,
    title: Option<String>,
    workspace: Option<String>,
    status: Option<String>,
    parent: Option<String>,
}

fn linked_parent(parent: Option<&str>) -> Option<&str> {
    parent.map(str::trim).filter(|value| !value.is_empty())
}

fn usage_stamp(root: &Path, id: &str, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    let database = conversation_db(root, id);
    if database.is_file() {
        crate::history::source_cache::database_stamp(&database, cancelled)
    } else {
        Ok("missing".into())
    }
}

fn child_revision(
    child_id: &str,
    child_title: &Option<String>,
    root: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<String, String> {
    let transcript = child_file_stamp(&transcript_path(root, child_id), cancelled)?;
    let usage = child_usage_stamp(root, child_id, cancelled)?;
    Ok(format!("{child_id}|{child_title:?}|{transcript}|{usage}"))
}

fn scan_cancelled(error: &str) -> bool {
    error.contains("扫描已取消")
}

fn unread_material_stamp(path: &Path) -> String {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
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

/// Keeps a child stamp failure out of the parent `fingerprint_error`.
/// `missing` stays `missing`. Cancellation is not turned into an unread stamp.
fn isolate_child_stamp(
    path: &Path,
    stamp: Result<String, String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<String, String> {
    let stamp = match stamp {
        Ok(stamp) => stamp,
        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
        Err(_) => return Ok(unread_material_stamp(path)),
    };
    if stamp == "missing" {
        return Ok(stamp);
    }
    // Attribute metadata can succeed while a sharing lock still blocks the
    // body. The unread prefix keeps the parent fingerprint different until
    // the body can be opened again.
    match std::fs::File::open(path) {
        Ok(_) => Ok(stamp),
        Err(_) if cancelled() => Err("扫描已取消，原索引已保留".into()),
        Err(_) => Ok(format!("unread:{stamp}")),
    }
}

fn child_file_stamp(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    check_cancelled(cancelled)?;
    isolate_child_stamp(path, crate::history::source_cache::optional_stamp(path, cancelled), cancelled)
}

fn child_usage_stamp(root: &Path, id: &str, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    check_cancelled(cancelled)?;
    let database = conversation_db(root, id);
    match std::fs::symlink_metadata(&database) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok("missing".into()),
        Err(error) if cancelled() || scan_cancelled(&error.to_string()) => Err(error.to_string()),
        Err(_) => Ok(unread_material_stamp(&database)),
        Ok(metadata) if metadata.file_type().is_symlink() => Ok(unread_material_stamp(&database)),
        Ok(metadata) if !metadata.is_file() => Ok("missing".into()),
        Ok(_) => isolate_child_stamp(
            &database,
            crate::history::source_cache::database_stamp(&database, cancelled),
            cancelled,
        ),
    }
}

/// Child material counts only as a real file. A link or a stat failure is not
/// readable, so parsing does not follow it or invent a body.
fn regular_child_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .ok()
        .is_some_and(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
}

/// The usage database and its WAL must both be real files before usage rows
/// are read. A missing WAL is normal. A link, a non-file, or a stat failure
/// omits that child's usage; it does not decide whether the transcript opens.
fn child_usage_readable(database: &Path) -> bool {
    if !regular_child_file(database) {
        return false;
    }
    let mut wal = database.as_os_str().to_os_string();
    wal.push("-wal");
    match std::fs::symlink_metadata(Path::new(&wal)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Ok(metadata) => metadata.is_file() && !metadata.file_type().is_symlink(),
        Err(_) => false,
    }
}

/// Usage material is present but cannot be read: a link, a stat failure, or a
/// real database whose WAL is not an ordinary file. A missing database is not
/// this case; there is then no child usage to attach.
fn child_usage_unreadable(database: &Path) -> bool {
    if child_usage_readable(database) {
        return false;
    }
    match std::fs::symlink_metadata(database) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Ok(metadata) if !metadata.file_type().is_symlink() && !metadata.is_file() => false,
        _ => true,
    }
}

fn transcript_path(root: &Path, id: &str) -> PathBuf {
    root.join("brain")
        .join(id)
        .join(".system_generated")
        .join("logs")
        .join("transcript_full.jsonl")
}

fn conversation_db(root: &Path, id: &str) -> PathBuf {
    root.join("conversations").join(format!("{id}.db"))
}

fn open_summaries(path: &Path) -> Result<(Connection, Layout), String> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("Antigravity 会话索引无法只读打开：{error}"))?;
    connection
        .busy_timeout(std::time::Duration::from_millis(500))
        .map_err(|error| error.to_string())?;
    let tables = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='conversation_summaries'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| format!("Antigravity 会话索引结构无法识别：{error}"))?;
    if tables != 1 {
        return Err("Antigravity 会话索引缺少 conversation_summaries 表".into());
    }
    let layout = detect_layout(&connection)?;
    Ok((connection, layout))
}

/// Layout by index shape: the 1.5.9 index renamed `id` to
/// `conversation_id`. An index with neither or both shapes is drift and is
/// not guessed onto either parser.
fn detect_layout(connection: &Connection) -> Result<Layout, String> {
    let mut statement = connection
        .prepare("PRAGMA table_info(conversation_summaries)")
        .map_err(|error| format!("Antigravity 会话索引结构无法识别：{error}"))?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|error| format!("Antigravity 会话索引结构无法识别：{error}"))?;
    let mut legacy = false;
    let mut cli = false;
    for name in names.flatten() {
        match name.as_str() {
            "id" => legacy = true,
            "conversation_id" => cli = true,
            _ => {}
        }
    }
    match (legacy, cli) {
        (true, false) => Ok(Layout::Legacy),
        (false, true) => Ok(Layout::Cli),
        _ => Err("Antigravity 会话索引缺少已知的会话 ID 列（id/conversation_id）".into()),
    }
}

fn open_conversation(path: &Path) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("Antigravity 会话用量库无法只读打开：{error}"))?;
    connection
        .busy_timeout(std::time::Duration::from_millis(500))
        .map_err(|error| error.to_string())?;
    let tables = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='gen_metadata'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| format!("Antigravity 会话用量库结构无法识别：{error}"))?;
    if tables != 1 {
        return Err("Antigravity 会话用量库缺少 gen_metadata 表".into());
    }
    Ok(connection)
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
        .ok_or("Antigravity 会话缺少 conversation id")?;
    let (connection, layout) = open_summaries(&source.path)?;
    let (title, workspace): (Option<String>, Option<String>) = match layout {
        Layout::Legacy => connection
            .query_row(
                "SELECT title, workspace FROM conversation_summaries
                 WHERE id = ?1 AND (parent_conversation_id IS NULL OR trim(parent_conversation_id) = '')",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|_| "Antigravity 会话索引行缺失或结构变化".to_string())?,
        Layout::Cli => {
            let (title, uris): (Option<String>, Option<String>) = connection
                .query_row(
                    "SELECT title, workspace_uris FROM conversation_summaries
                     WHERE conversation_id = ?1 AND (parent_conversation_id IS NULL OR trim(parent_conversation_id) = '')",
                    [&id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(|_| "Antigravity 会话索引行缺失或结构变化".to_string())?;
            (title, uris.and_then(first_workspace_uri))
        }
    };
    let mut session = ParsedSession::new();
    session.native_id = Some(id.clone());
    if let Some(title) = title.filter(|title| !title.trim().is_empty()) {
        session.title = title.chars().take(96).collect();
    }
    session.cwd = workspace.filter(|workspace| !workspace.trim().is_empty());
    // The source path is <data root>/conversation_summaries.db; transcripts and
    // the usage database live beside it under the same root.
    let root = source
        .path
        .parent()
        .ok_or("Antigravity 会话索引路径无效")?
        .to_path_buf();
    // Transcript: only each layout's documented user/planner rows enter the
    // timeline; 1.5.9 PLANNER_RESPONSE rows also expose their counters.
    let transcript = transcript_path(&root, &id);
    let mut transcript_usage = Vec::new();
    match read_transcript(&id, &transcript, layout, &mut transcript_usage, cancelled) {
        Ok(body) => {
            session.partial |= body.partial;
            session.messages = body.messages;
            if body.model.is_some() {
                session.model = body.model;
            }
        }
        Err(error) if error == "missing" => session.partial = true,
        Err(error) => return Err(format!("Antigravity 会话记录无法读取：{error}")),
    }
    check_cancelled(cancelled)?;
    // Usage: protobuf rows in conversations/<id>.db, strictly validated.
    let mut seen = HashSet::new();
    let usage_db = conversation_db(&root, &id);
    if !usage_db.is_file() {
        session.partial = true;
        if layout == Layout::Cli {
            // The 1.5.9 transcript counters stand in only for a missing
            // database, so a readable gen_metadata source is never
            // double-counted.
            record_transcript_usage(&mut session, &mut seen, &id, &transcript_usage, None);
        }
    } else {
        // A root usage database that cannot be opened is still a parse failure.
        // A child database omits that child's usage and keeps its transcript.
        append_usage(&mut session, &usage_db, layout, &mut seen, None, &transcript_times(&transcript_usage), cancelled)?;
    }
    attach_direct_children(&mut session, &connection, layout, &root, &id, &mut seen, cancelled)?;
    check_cancelled(cancelled)?;
    session.finish(source)
}

/// 1.5.9 stores workspaces as a JSON array of path strings. Only the first
/// non-empty entry becomes the working directory; an empty, non-array, or
/// unparseable value is no cwd rather than a guess.
fn first_workspace_uri(value: String) -> Option<String> {
    let parsed: Value = serde_json::from_str(&value).ok()?;
    parsed.as_array()?.iter().find_map(|item| {
        item.as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .and_then(workspace_path)
    })
}

/// A workspace entry is either a plain path or a `file://` URI (percent-encoded,
/// optionally with a UNC host or a Windows drive). Other schemes are not a cwd.
fn workspace_path(entry: &str) -> Option<String> {
    if !entry.starts_with("file:") {
        return Some(entry.to_owned());
    }
    let parsed = url::Url::parse(entry).ok()?;
    if parsed.scheme() != "file" {
        return None;
    }
    let path = percent_encoding::percent_decode_str(parsed.path()).decode_utf8().ok()?;
    if let Some(host) = parsed.host_str().filter(|host| !host.is_empty() && *host != "localhost") {
        return Some(format!("//{host}{path}"));
    }
    let path = if path.starts_with('/') && path.as_bytes().get(2) == Some(&b':') { &path[1..] } else { &path };
    (!path.is_empty()).then(|| path.to_owned())
}

/// The 1.5.9 transcript-side counters of one PLANNER_RESPONSE row.
struct TranscriptUsage {
    /// The transcript row's `step_index`; a gen_metadata row names it as the
    /// first entry of its own step indices.
    step_index: Option<u64>,
    line: usize,
    input: u64,
    output: u64,
    cache_read: u64,
    model: Option<String>,
    timestamp: Option<i64>,
}

fn read_transcript(
    id: &str,
    transcript: &Path,
    layout: Layout,
    usage: &mut Vec<TranscriptUsage>,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    if !transcript.is_file() {
        return Err("missing".into());
    }
    let text = std::fs::read_to_string(transcript).map_err(|error| error.to_string())?;
    let mut session = ParsedSession::new();
    for (index, line) in text.lines().enumerate() {
        check_cancelled(cancelled)?;
        if index >= MAX_TRANSCRIPT_LINES {
            session.partial = true;
            break;
        }
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            session.partial = true;
            continue;
        };
        let kind = row.get("type").and_then(Value::as_str);
        // The latest named model on any row is the session's model, even when that
        // row carries no usage counters.
        if let Some(model) = row.get("model").and_then(Value::as_str).filter(|model| !model.is_empty()) {
            session.model = Some(model.to_owned());
        }
        // Each layout admits only its documented row types; the 1.5.9-only
        // GENERIC/SYSTEM_MESSAGE/ERROR_MESSAGE/CHECKPOINT rows have no
        // verified timeline meaning and stay out of it.
        let role = match (layout, kind) {
            (_, Some("USER_INPUT")) => Some("user"),
            (_, Some("PLANNER_RESPONSE")) | (Layout::Legacy, Some("AGENT_RESPONSE")) => {
                Some("assistant")
            }
            _ => None,
        };
        if layout == Layout::Cli && kind == Some("PLANNER_RESPONSE") {
            match transcript_usage_row(&row, index) {
                Ok(event) => usage.push(event),
                Err(Mismatch) => session.partial = true,
            }
        }
        let Some(role) = role else {
            continue;
        };
        let content = row.get("content").cloned().unwrap_or(Value::Null);
        session.add_message(
            format!("{id}:{index}"),
            role,
            text_content(&content),
            row.get("created_at").and_then(parse_timestamp),
        );
    }
    Ok(session)
}

/// All three documented counter fields are required on a 1.5.9
/// PLANNER_RESPONSE row; a partial or non-numeric block is drift (partial
/// degrade, no guessed values). `model` is absent on one observed row shape
/// and stays None then.
fn transcript_usage_row(row: &Value, line: usize) -> Result<TranscriptUsage, Mismatch> {
    let counter = |name: &str| -> Result<u64, Mismatch> {
        row.get(name).and_then(Value::as_u64).ok_or(Mismatch)
    };
    Ok(TranscriptUsage {
        step_index: row.get("step_index").and_then(Value::as_u64),
        line,
        input: counter("input_tokens")?,
        output: counter("output_tokens")?,
        cache_read: counter("cache_read_tokens")?,
        model: row
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_owned),
        timestamp: row.get("created_at").and_then(parse_timestamp),
    })
}

/// Records the transcript-side counters as usage events. They substitute for
/// gen_metadata only when that database is missing, so the same call is
/// never counted twice. There is no cache-write field on the transcript
/// side; that bucket stays unknown instead of zero.
fn record_transcript_usage(
    session: &mut ParsedSession,
    seen: &mut HashSet<String>,
    conversation: &str,
    usage: &[TranscriptUsage],
    attribution: Option<UsageAttribution>,
) {
    for event in usage {
        record_usage(
            session,
            seen,
            UsageEvent {
                native_cost_usd: None,
                native_usage: None,
                request_count: Some(1),
                id: format!("{conversation}:tr:{}", event.line),
                model: event.model.clone(),
                timestamp: event.timestamp,
                input: Some(event.input),
                output: Some(event.output),
                cache_read: Some(event.cache_read),
                cache_write: None,
                // The captured transcript counters mirror the gen_metadata
                // split: input excludes the separately reported cache read.
                input_includes_cache: false,
                attributions: attribution.clone().into_iter().collect(),
            },
        );
    }
}

/// Transcript `PLANNER_RESPONSE` rows by step index, for lending a database
/// usage row its time.
type TranscriptTimes<'a> = HashMap<u64, Vec<&'a TranscriptUsage>>;

fn transcript_times(usage: &[TranscriptUsage]) -> TranscriptTimes<'_> {
    let mut times: TranscriptTimes<'_> = HashMap::new();
    for event in usage {
        if let Some(step_index) = event.step_index {
            times.entry(step_index).or_default().push(event);
        }
    }
    times
}

/// The time of the transcript row behind one database usage row. Only a row
/// with the same step index and all three equal counters is that call; any
/// other row lends nothing, so the event stays untimed instead of borrowing
/// a neighbour's time.
fn transcript_time(times: &TranscriptTimes<'_>, event: &GenerationUsage) -> Option<i64> {
    times
        .get(&event.step_index?)?
        .iter()
        .find(|row| row.input == event.input && row.output == event.output && row.cache_read == event.cache_read)
        .and_then(|row| row.timestamp)
}

fn append_usage(
    session: &mut ParsedSession,
    usage_db: &Path,
    layout: Layout,
    seen: &mut HashSet<String>,
    attribution: Option<UsageAttribution>,
    times: &TranscriptTimes<'_>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    let usage = open_conversation(usage_db)?;
    let mut statement = usage
        .prepare("SELECT data FROM gen_metadata ORDER BY rowid")
        .map_err(|_| "Antigravity 会话用量库 gen_metadata 结构变化".to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, Vec<u8>>(0))
        .map_err(|error| error.to_string())?;
    for blob in rows.flatten() {
        check_cancelled(cancelled)?;
        match parse_generation(&blob, layout) {
            Ok(None) => {}
            Ok(Some(event)) => {
                let response_id = event.response_id.clone();
                // The transcript row verified as the same call is the
                // observed 1.5.x clock; the database's own time stands in
                // only for a row no transcript row names.
                let timestamp = transcript_time(times, &event).or(event.timestamp);
                record_usage(session, seen, UsageEvent {
                    native_cost_usd: None,
                    native_usage: None,
                    request_count: Some(1),
                    id: response_id,
                    model: event.model,
                    timestamp,
                    input: Some(event.input),
                    output: Some(event.output),
                    cache_read: Some(event.cache_read),
                    cache_write: Some(event.cache_write),
                    // Verified [RE] semantics: field 2 counts only the uncached share.
                    input_includes_cache: false,
                    attributions: attribution.clone().into_iter().collect(),
                });
            }
            Err(Mismatch) => session.partial = true,
        }
    }
    Ok(())
}

fn record_usage(session: &mut ParsedSession, seen: &mut HashSet<String>, event: UsageEvent) {
    if !seen.insert(event.id.clone()) {
        // The same response_id on a child log is still one call. Keep the
        // child jump on that existing event instead of adding a second row.
        if let Some(existing) = session.usage.iter_mut().find(|item| item.id == event.id) {
            for attribution in event.attributions {
                if attribution.session_key.is_some()
                    && !existing.attributions.iter().any(|item| item.session_key == attribution.session_key)
                {
                    existing.attributions.push(attribution);
                }
            }
        }
        return;
    }
    if session.model.is_none() {
        session.model.clone_from(&event.model);
    }
    session.usage.push(event);
}

fn attach_direct_children(
    session: &mut ParsedSession,
    conversation_index: &Connection,
    layout: Layout,
    root: &Path,
    parent: &str,
    seen: &mut HashSet<String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    let sql = match layout {
        Layout::Legacy => "SELECT id, title FROM conversation_summaries
             WHERE parent_conversation_id = ?1 ORDER BY id",
        Layout::Cli => "SELECT conversation_id, title FROM conversation_summaries
             WHERE parent_conversation_id = ?1 ORDER BY conversation_id",
    };
    let mut statement = conversation_index
        .prepare(sql)
        .map_err(|_| "Antigravity 会话索引行缺失或结构变化".to_string())?;
    let rows = statement
        .query_map([parent], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))
        .map_err(|error| error.to_string())?;
    let mut children: Vec<(String, Option<String>)> = Vec::new();
    for row in rows {
        check_cancelled(cancelled)?;
        children.push(row.map_err(|error| error.to_string())?);
    }
    // 1.5.9 also links children through conversation_parents; a child linked in
    // both places is attached once. An index without that table has no extra links.
    let has_parents_table = layout == Layout::Cli
        && conversation_index
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='conversation_parents'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|_| "Antigravity 会话索引行缺失或结构变化".to_string())?
            == 1;
    if has_parents_table {
        let mut extra = conversation_index
            .prepare(
                "SELECT p.conversation_id, s.title FROM conversation_parents p
                 LEFT JOIN conversation_summaries s
                   ON s.conversation_id = p.conversation_id
                 WHERE p.parent_id = ?1 ORDER BY p.conversation_id",
            )
            .map_err(|_| "Antigravity 会话索引行缺失或结构变化".to_string())?;
        let linked = extra
            .query_map([parent], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|error| error.to_string())?;
        for row in linked {
            check_cancelled(cancelled)?;
            let (id, title) = row.map_err(|error| error.to_string())?;
            if !children.iter().any(|(existing, _)| existing == &id) {
                children.push((id, title));
            }
        }
    }
    children.sort_by(|a, b| a.0.cmp(&b.0));
    for (id, title) in children {
        check_cancelled(cancelled)?;
        if !valid_native_id(&id) {
            continue;
        }
        let name = title.and_then(|title| {
            let trimmed = title.trim();
            (!trimmed.is_empty()).then(|| trimmed.chars().take(256).collect())
        });
        let transcript = transcript_path(root, &id);
        let usage_db = conversation_db(root, &id);
        // Readability is the transcript alone. Usage never clears a body that
        // was already read, and a missing usage database adds no events.
        let mut readable = false;
        let mut messages = Vec::new();
        let mut child_usage = Vec::new();
        if regular_child_file(&transcript) {
            match read_transcript(&id, &transcript, layout, &mut child_usage, cancelled) {
                Ok(body) => {
                    session.partial |= body.partial;
                    messages = body.messages;
                    readable = true;
                }
                Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
                Err(_) => session.partial = true,
            }
        }
        if child_usage_readable(&usage_db) {
            let attribution = UsageAttribution {
                kind: AgentKind::Subagent,
                name: name.clone(),
                session_key: Some(id.clone()),
            };
            match append_usage(session, &usage_db, layout, seen, Some(attribution), &transcript_times(&child_usage), cancelled) {
                Ok(()) => {}
                Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
                Err(_) => session.partial = true,
            }
        } else if child_usage_unreadable(&usage_db) {
            session.partial = true;
        } else if layout == Layout::Cli {
            // Missing 1.5.9 child database: the child transcript's own
            // PLANNER_RESPONSE counters attribute its calls; there is no
            // gen_metadata copy to double-count against.
            let attribution = UsageAttribution {
                kind: AgentKind::Subagent,
                name: name.clone(),
                session_key: Some(id.clone()),
            };
            record_transcript_usage(session, seen, &id, &child_usage, Some(attribution));
        }
        session.children.push(ChildSession {
            key: id,
            name,
            messages: if readable { messages } else { Vec::new() },
            readable,
            children: Vec::new(),
        });
    }
    Ok(())
}

/// A strictly parsed `gen_metadata` usage row.
#[derive(Debug, PartialEq)]
struct GenerationUsage {
    response_id: String,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    model: Option<String>,
    timestamp: Option<i64>,
    /// The first step index of the row (1.5.x): the transcript
    /// `PLANNER_RESPONSE` row it belongs to. A legacy row never has one.
    step_index: Option<u64>,
}

/// Walks one `gen_metadata` blob. `Ok(None)` means the row carries no usage
/// stats; `Err(Mismatch)` means structural drift — the caller skips the row
/// and marks the session partial, never guessing a field.
fn parse_generation(blob: &[u8], layout: Layout) -> Result<Option<GenerationUsage>, Mismatch> {
    let mut chat_model: Option<&[u8]> = None;
    let mut step_index = None;
    let mut reader = Reader::new(blob);
    while !reader.done() {
        let (number, _, field) = reader.next()?;
        // Documented row fields: 1 ChatModel (message), 2 stepIndices, 4
        // generation uuid (string). Field 2 is a bare varint in the legacy
        // [RE] shape and packed (length-delimited) in every sampled 1.5.x
        // row; a documented number arriving with the layout's wrong wire
        // type is drift. The first 1.5.x entry names the transcript row.
        match number {
            1 => chat_model = Some(field.as_bytes()?),
            2 => match layout {
                Layout::Legacy => {
                    field.as_varint()?;
                }
                Layout::Cli => {
                    let packed = field.as_bytes()?;
                    if step_index.is_none() {
                        step_index = Reader::first_varint(packed);
                    }
                }
            },
            4 => {
                field.as_bytes()?;
            }
            // Unknown numbers (1.5.9's new field 8 among them) are skipped
            // by wire type.
            _ => {}
        }
    }
    let Some(chat_model) = chat_model else {
        // No ChatModel wrapper: nothing billable in this row.
        return Ok(None);
    };
    let mut stats: Option<&[u8]> = None;
    let mut timestamp_wrapper: Option<&[u8]> = None;
    let mut model_id: Option<String> = None;
    let mut display_name: Option<String> = None;
    let mut reader = Reader::new(chat_model);
    while !reader.done() {
        let (number, _, field) = reader.next()?;
        match number {
            4 => stats = Some(field.as_bytes()?),
            9 => timestamp_wrapper = Some(field.as_bytes()?),
            19 => model_id = Some(decode_string(field.as_bytes()?)?),
            21 => display_name = Some(decode_string(field.as_bytes()?)?),
            _ => {}
        }
    }
    let Some(stats) = stats else {
        return Ok(None);
    };
    let mut input_tokens = None;
    let mut output_tokens = None;
    let mut cache_write_tokens = None;
    let mut cache_read_tokens = None;
    let mut thinking_output_tokens = None;
    let mut response_output_tokens = None;
    let mut response_id = None;
    let mut reader = Reader::new(stats);
    while !reader.done() {
        let (number, _, field) = reader.next()?;
        match number {
            2 => input_tokens = Some(field.as_varint()?),
            3 => output_tokens = Some(field.as_varint()?),
            4 => cache_write_tokens = Some(field.as_varint()?),
            5 => cache_read_tokens = Some(field.as_varint()?),
            9 => thinking_output_tokens = Some(field.as_varint()?),
            10 => response_output_tokens = Some(field.as_varint()?),
            11 => response_id = Some(decode_string(field.as_bytes()?)?),
            _ => {}
        }
    }
    let response_id = response_id.filter(|id| !id.is_empty());
    if input_tokens.is_none()
        && output_tokens.is_none()
        && cache_write_tokens.is_none()
        && cache_read_tokens.is_none()
    {
        if layout == Layout::Cli && step_index.is_none() && response_id.is_none() {
            // 1.5.28 evidence: a row attached to no step and naming no
            // response is a generation outside the conversation (six of
            // 10185 rows, each in a conversation whose transcript has exactly
            // that many fewer PLANNER_RESPONSE rows). It holds nothing
            // countable and is not drift.
            return Ok(None);
        }
        // The stats submessage exists but holds none of the documented token
        // counters on a row that belongs to the conversation: drift, not a
        // zero-cost call.
        return Err(Mismatch);
    }
    // Documented identity: field 3 = field 9 + field 10. Disagreement means
    // the [RE] schema no longer holds for this row.
    if let (Some(output), Some(thinking), Some(response)) =
        (output_tokens, thinking_output_tokens, response_output_tokens)
    {
        if output != thinking.saturating_add(response) {
            return Err(Mismatch);
        }
    }
    // The response_id is the documented dedup key; without it the row cannot
    // be accounted for honestly.
    let Some(response_id) = response_id else {
        return Err(Mismatch);
    };
    let mut timestamp = None;
    if let Some(wrapper) = timestamp_wrapper {
        let mut reader = Reader::new(wrapper);
        while !reader.done() {
            let (number, _, field) = reader.next()?;
            if number == 4 {
                timestamp = Some(field.as_varint()? as i64);
            }
        }
    }
    let model = model_id
        .filter(|id| !id.is_empty())
        .or_else(|| display_name.filter(|name| !name.is_empty()));
    Ok(Some(GenerationUsage {
        response_id,
        input: input_tokens.unwrap_or(0),
        output: output_tokens.unwrap_or(0),
        cache_read: cache_read_tokens.unwrap_or(0),
        cache_write: cache_write_tokens.unwrap_or(0),
        model,
        timestamp,
        step_index,
    }))
}

fn decode_string(bytes: &[u8]) -> Result<String, Mismatch> {
    String::from_utf8(bytes.to_vec()).map_err(|_| Mismatch)
}

