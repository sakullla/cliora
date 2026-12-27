//! MiMo Code session sources: the single SQLite store `mimocode.db`.
//!
//! [src] Evidence: XiaomiMiMo/MiMo-Code 0.1.15
//! `packages/cli/src/storage/schema.ts` + `session/session.sql.ts`
//! (`session`/`message`/`part` tables), `session/session.ts` (`fromRow`,
//! root sessions are `parent_id IS NULL`; child sessions exist only for peer
//! actor subagents, the checkpoint-writer host and the `/ask` fork-query host —
//! `Session.fork` does NOT set `parent_id`) and `session/message-v2.ts`
//! (`message.data` JSON: role/modelID/providerID/agent/cost and
//! `tokens{total?,input,output,reasoning,cache{read,write}}`).
//!
//! Usage semantics, pinned by `session/processor.ts` (`stepTokensIn =
//! tokens.input + tokens.cache.read + tokens.cache.write`) and
//! `session/session.ts getUsage` (`adjustedInputTokens = inputTokens −
//! cacheRead − cacheWrite`; `output = outputTokens − reasoningTokens`):
//!
//! * stored `tokens.input` EXCLUDES cache read/write → `input_includes_cache`
//!   is false on every event;
//! * stored `tokens.output` EXCLUDES reasoning; both are generated tokens and
//!   are summed through `usage::generated`, matching the shared OpenCode
//!   normalization;
//! * `message.data.cost` accumulates the per-step provider cost of the message
//!   (provider price table × token split). The shared `UsageEvent` contract has
//!   no cost channel, so cost is verified in the module tests and deliberately
//!   not surfaced into the usage pipeline;
//! * `step-finish` parts repeat the message's token object; parts never
//!   contribute usage, each assistant message row is one billed call.
//!
//! Attribution: `message.agent_id` (column, default "main") records the actor
//! on that usage event and does not open a child. `main` is the primary line;
//! any other id is a subagent. The display name comes only from `data.agent`.
//! Direct `session.parent_id` children are child nodes: their part text stays
//! out of the parent transcript, and their billed messages stay on the parent
//! usage list once. Empty `parent_id` forks and grandchildren are not linked.
//! The database is opened read-only and any schema drift fails that session
//! as a parse error instead of guessing.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::history::usage;
use crate::history::{
    check_cancelled, text_content, valid_native_id, AgentKind, ChildSession, HistorySource,
    ParsedSession, UsageAttribution, UsageEvent, MAX_SOURCES,
};

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    let path = super::data_root(home).join("mimocode.db");
    if !path.is_file() {
        return Ok(Vec::new());
    }
    static CACHE: std::sync::LazyLock<crate::history::source_cache::RevisionCache<Vec<HistorySource>>> = std::sync::LazyLock::new(crate::history::source_cache::RevisionCache::new);
    CACHE.read(&path, cancelled, || discover_database(&path, cancelled))
}

fn discover_database(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<HistorySource>, String> {
    let connection = open(path)?;
    let connection = connection.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut sources = Vec::new();
    // Root sessions only: child rows are peer actor hosts folded into their
    // parent below, never listed as independent conversations.
    let mut statement = connection
        .prepare(
            "SELECT id, json_array(id, project_id, parent_id, directory, title, version,
                                    time_created, time_updated)
             FROM session WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT ?1",
        )
        .map_err(|error| format!("MiMo Code 会话库结构无法识别：{error}"))?;
    let rows = statement
        .query_map([MAX_SOURCES as i64 + 1], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut hashes = std::collections::BTreeMap::<String, (u64, [u8; 16])>::new();
    for row in rows {
        check_cancelled(cancelled)?;
        let (id, metadata) = row.map_err(|error| error.to_string())?;
        if valid_native_id(&id) {
            if hashes.len() >= MAX_SOURCES {
                return Err("MiMo Code 会话源超过 5000 个，本次未删除旧索引".into());
            }
            let hash = md5_hex(metadata.as_bytes());
            hashes.insert(id, (0, hash));
        }
    }
    drop(statement);
    // Fold message digests into the owning root session (a session and its
    // direct children share one fingerprint) so a change to one conversation
    // never reparses the others.
    let mut statement = connection
        .prepare(
            "SELECT s.parent_id, m.session_id, json_array(m.id, m.agent_id, m.data, m.time_created)
             FROM message m JOIN session s ON s.id = m.session_id
             ORDER BY m.session_id, m.time_created, m.id",
        )
        .map_err(|error| format!("MiMo Code 会话库结构无法识别：{error}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    for row in rows {
        check_cancelled(cancelled)?;
        let (parent, session, digest) = row.map_err(|error| error.to_string())?;
        let owner = parent.unwrap_or(session);
        if let Some((count, hash)) = hashes.get_mut(&owner) {
            *count += 1;
            for (slot, byte) in hash.iter_mut().zip(md5_hex(digest.as_bytes())) {
                *slot ^= byte;
            }
        }
    }
    drop(statement);
    // Direct-child parts fold into the parent fingerprint. A grandchild's
    // parent id is the child, which is not a listed root, so it stays out.
    let mut statement = connection.prepare(
        "SELECT COALESCE(s.parent_id, p.session_id), json_array(p.id, p.message_id, p.data, p.time_created)
         FROM part p JOIN session s ON s.id = p.session_id
         ORDER BY p.session_id, p.id",
    ).map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|error| error.to_string())?;
    for row in rows {
        check_cancelled(cancelled)?;
        let (owner, data) = row.map_err(|error| error.to_string())?;
        if let Some((count, hash)) = hashes.get_mut(&owner) {
            *count += 1;
            for (slot, byte) in hash.iter_mut().zip(md5_hex(data.as_bytes())) {
                *slot ^= byte;
            }
        }
    }
    drop(statement);
    let mut statement = connection
        .prepare(
            "SELECT parent_id, json_array(id, title, time_created, time_updated)
             FROM session WHERE parent_id IS NOT NULL",
        )
        .map_err(|error| format!("MiMo Code 会话库结构无法识别：{error}"))?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|error| error.to_string())?;
    for row in rows {
        check_cancelled(cancelled)?;
        let (parent, digest) = row.map_err(|error| error.to_string())?;
        if let Some((count, hash)) = hashes.get_mut(&parent) {
            *count += 1;
            for (slot, byte) in hash.iter_mut().zip(md5_hex(digest.as_bytes())) {
                *slot ^= byte;
            }
        }
    }
    for (id, (count, hash)) in hashes {
        sources.push(HistorySource {
            native_title: None,
            path: path.to_path_buf(),
            native_id: Some(id),
            fingerprint: format!("mimo-session-v3|{count}|{}", hex(&hash)),
            fingerprint_error: None,
        });
    }
    Ok(sources)
}

fn open(path: &Path) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("MiMo Code 会话库无法只读打开：{error}"))?;
    connection
        .busy_timeout(std::time::Duration::from_millis(500))
        .map_err(|error| error.to_string())?;
    let tables = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('session','message','part')",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|error| format!("MiMo Code 会话库结构无法识别：{error}"))?;
    if tables != 3 {
        return Err("MiMo Code 会话库缺少 session/message/part 表".into());
    }
    Ok(connection)
}

fn md5_hex(bytes: &[u8]) -> [u8; 16] {
    // A stable, dependency-free digest is enough here: the fingerprint only
    // needs to change when the underlying rows change, not to resist attacks.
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
        .ok_or("MiMo Code 会话缺少 id")?;
    let connection = open(&source.path)?;
    let (title, directory, created, updated): (String, Option<String>, Option<i64>, Option<i64>) =
        connection
            .query_row(
                "SELECT title, directory, time_created, time_updated FROM session WHERE id = ?1 AND parent_id IS NULL",
                [&id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                    ))
                },
            )
            .map_err(|_| "MiMo Code 会话行缺失或结构变化".to_string())?;
    let mut session = ParsedSession::new();
    session.native_id = Some(id.clone());
    if !title.trim().is_empty() {
        session.title = title.chars().take(96).collect();
    }
    session.cwd = directory.filter(|directory| !directory.trim().is_empty());
    session.started_at = created;
    session.updated_at = updated;
    let children = direct_children(&connection, &id)?;
    let child_ids: HashSet<String> = children.iter().map(|(child_id, _)| child_id.clone()).collect();
    // Root session plus direct children (peer actor subagents). One billed
    // assistant message row is one usage event; the message primary key is
    // globally unique so parent and child events never collide.
    let mut statement = connection
        .prepare(
            "SELECT m.id, m.session_id, m.agent_id, m.data, m.time_created
             FROM message m
             WHERE m.session_id = ?1 OR m.session_id IN
                   (SELECT id FROM session WHERE parent_id = ?1)
             ORDER BY m.time_created, m.id",
        )
        .map_err(|_| "MiMo Code 会话库 message 结构变化".to_string())?;
    let rows = statement
        .query_map([&id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<i64>>(4)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut roles = HashMap::<String, (String, Option<i64>)>::new();
    for row in rows {
        check_cancelled(cancelled)?;
        let (message_id, message_session, agent_id, data, time) =
            row.map_err(|error| error.to_string())?;
        let Ok(message) = serde_json::from_str::<Value>(&data) else {
            session.partial = true;
            continue;
        };
        let role = message
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        // agent_id selects the kind only. In-session rows keep a null session
        // key, so the id does not become a jump. Direct child rows point at
        // that child and are still one billed call on this parent.
        if role == "user" || role == "assistant" {
            roles.insert(message_id.clone(), (role.clone(), time));
        }
        if role != "assistant" {
            continue;
        }
        let model = message
            .get("modelID")
            .and_then(Value::as_str)
            .filter(|model_id| !model_id.is_empty())
            .map(str::to_owned);
        if message_session == id && model.is_some() {
            session.model.clone_from(&model);
        }
        let Some(tokens) = message.get("tokens") else {
            continue;
        };
        let cache = tokens.get("cache").unwrap_or(&Value::Null);
        let Some(counts) = usage::from_optional(
            usage::field(tokens, "input"),
            usage::generated(usage::field(tokens, "output"), usage::field(tokens, "reasoning")),
            usage::field(cache, "read"),
            usage::field(cache, "write"),
        ) else {
            continue;
        };
        if !usage::active(counts) {
            continue;
        }
        let session_key = child_ids.contains(&message_session).then(|| message_session.clone());
        // message.data.cost (per-message provider cost accumulation) has no
        // channel in the shared UsageEvent contract; see the module docs.
        session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
            request_count: Some(1),
            id: message_id,
            model,
            timestamp: time,
            input: Some(counts.input),
            output: Some(counts.output),
            cache_read: Some(counts.read),
            cache_write: Some(counts.write),
            // Verified source semantics: stored input already excludes cache.
            input_includes_cache: false,
            attributions: vec![attribution(&agent_id, &message, session_key)],
        });
    }
    drop(statement);
    // Root parts stay on the parent transcript, including in-session subagent
    // text. Direct-child parts become that child's body. Non-text parts
    // (including step-finish rows that repeat token counters) never enter the
    // transcript or the usage.
    append_text_parts(&connection, &mut session, &id, &roles, cancelled)?;
    for (child_id, title) in children {
        let mut body = ParsedSession::new();
        append_text_parts(&connection, &mut body, &child_id, &roles, cancelled)?;
        if body.partial {
            session.partial = true;
        }
        session.children.push(ChildSession {
            key: child_id,
            name: title,
            messages: body.messages,
            readable: true,
            children: Vec::new(),
        });
    }
    check_cancelled(cancelled)?;
    session.finish(source)
}

fn direct_children(connection: &Connection, parent: &str) -> Result<Vec<(String, Option<String>)>, String> {
    let mut statement = connection
        .prepare("SELECT id, title FROM session WHERE parent_id = ?1 ORDER BY time_created, id")
        .map_err(|_| "MiMo Code 会话库 session 结构变化".to_string())?;
    let rows = statement
        .query_map([parent], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|error| error.to_string())?;
    let mut children = Vec::new();
    for row in rows {
        let (id, title) = row.map_err(|error| error.to_string())?;
        if !valid_native_id(&id) {
            continue;
        }
        let name = {
            let trimmed = title.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.chars().take(256).collect())
            }
        };
        children.push((id, name));
    }
    Ok(children)
}

/// `agent_id` is an id, never the display name. `data.agent` is the native name.
fn attribution(agent_id: &str, message: &Value, session_key: Option<String>) -> UsageAttribution {
    let kind = match agent_id.trim() {
        "" => AgentKind::Unknown,
        "main" => AgentKind::Main,
        _ => AgentKind::Subagent,
    };
    let name = message
        .get("agent")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| name.chars().take(256).collect());
    UsageAttribution { kind, name, session_key }
}

fn append_text_parts(
    connection: &Connection,
    target: &mut ParsedSession,
    session_id: &str,
    roles: &HashMap<String, (String, Option<i64>)>,
    cancelled: &dyn Fn() -> bool,
) -> Result<(), String> {
    let mut statement = connection
        .prepare(
            "SELECT id, message_id, data, time_created FROM part WHERE session_id = ?1
             ORDER BY time_created, id LIMIT 4001",
        )
        .map_err(|_| "MiMo Code 会话库 part 结构变化".to_string())?;
    let rows = statement
        .query_map([session_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<i64>>(3)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    for (index, row) in rows.enumerate() {
        check_cancelled(cancelled)?;
        if index >= 4000 {
            target.partial = true;
            break;
        }
        let (part_id, message_id, data, time) = row.map_err(|error| error.to_string())?;
        let Ok(part) = serde_json::from_str::<Value>(&data) else {
            target.partial = true;
            continue;
        };
        if part.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        let (role, message_time) = roles.get(&message_id).cloned().unwrap_or_default();
        if role == "user" || role == "assistant" {
            target.add_message(
                part_id,
                &role,
                part.get("text").map(text_content).unwrap_or_default(),
                time.or(message_time),
            );
        }
    }
    Ok(())
}

