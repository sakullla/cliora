//! Kimi Code session indexing: `sessions/<workDirKey>/<sessionId>/state.json`
//! plus the append-only `agents/<agentId>/wire.jsonl` event streams. Field
//! shapes verified on the local 0.31.1 install: state.json carries title,
//! workDir (`cwd` in older schemas) and RFC3339 timestamps; the wire stream
//! records user prompts as
//! `context.append_message`, assistant text as `content.part` loop events and
//! per-call token totals as `usage.record` with `inputOther`/`output`/
//! `inputCacheRead`/`inputCacheCreation` (cache buckets separate from input).

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::config_dir;
use crate::history::usage;
use crate::history::{
    check_cancelled, read_jsonl_filtered, source_fingerprint, source_fingerprint_controlled,
    text_content, timestamp, valid_native_id, AgentKind, ChildSession, HistoryMessage,
    HistoryMessageKind, HistorySource, MessageTimeSource, ParsedSession, UsageAttribution,
    UsageEvent, MAX_SOURCES,
};

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_with(home, source_fingerprint, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    sources_with(
        home,
        |path| source_fingerprint_controlled(path, cancelled),
        cancelled,
    )
}

fn sources_with(
    home: &Path,
    fingerprint: impl Fn(&Path) -> Result<String, String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    let root = config_dir(home).join("sessions");
    if !root.exists() {
        return Ok(Vec::new());
    }
    let mut result = Vec::new();
    for work in fs::read_dir(&root).map_err(|error| error.to_string())? {
        check_cancelled(cancelled)?;
        let work = work.map_err(|error| error.to_string())?;
        if !work.file_type().map_err(|error| error.to_string())?.is_dir() {
            continue;
        }
        for session in fs::read_dir(work.path()).map_err(|error| error.to_string())? {
            check_cancelled(cancelled)?;
            let session = session.map_err(|error| error.to_string())?;
            let path = session.path();
            if !session.file_type().map_err(|error| error.to_string())?.is_dir() {
                continue;
            }
            let state = path.join("state.json");
            if !state.is_file() || state.is_symlink() {
                continue;
            }
            let native_id = path
                .file_name()
                .and_then(|value| value.to_str())
                .filter(|id| valid_native_id(id))
                .map(str::to_owned);
            // state.json and agents/main/wire.jsonl are the parent material.
            // A main-wire stamp or read failure is this session's fingerprint
            // error so the scan does not replace a stored parent with an empty
            // one. Child wires and agents listing failures stay in the stamp.
            // Cancellation still stops the scan.
            let source = match fingerprint(&state) {
                Ok(state_stamp) => {
                    let mut parts = vec![state_stamp];
                    let loaded = match load_agent_wires(&path, cancelled) {
                        Ok(loaded) => loaded,
                        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
                        Err(error) => {
                            result.push(HistorySource {
                                native_title: None,
                                path,
                                native_id,
                                fingerprint: String::new(),
                                fingerprint_error: Some(error),
                            });
                            if result.len() > MAX_SOURCES {
                                return Err("Kimi Code 会话源超过 5000 个，本次未删除旧索引".into());
                            }
                            continue;
                        }
                    };
                    let (wires, unlistable) = loaded;
                    let mut parent_error = None;
                    for wire in &wires {
                        if is_main_wire(wire) {
                            match parent_wire_stamp(wire, &fingerprint, cancelled) {
                                Ok(stamp) => parts.push(stamp),
                                Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
                                Err(error) => {
                                    parent_error = Some(error);
                                    break;
                                }
                            }
                        } else {
                            parts.push(wire_stamp(wire, &fingerprint, cancelled)?);
                        }
                    }
                    if unlistable {
                        parts.push(format!(
                            "children-unread:{}",
                            unread_material_stamp(&path.join("agents"))
                        ));
                    }
                    if let Some(error) = parent_error {
                        HistorySource {
                            native_title: None,
                            path,
                            native_id,
                            fingerprint: String::new(),
                            fingerprint_error: Some(error),
                        }
                    } else {
                        HistorySource {
                            native_title: None,
                            path,
                            native_id,
                            fingerprint: format!("kimi-session-v4|{}", parts.join("|")),
                            fingerprint_error: None,
                        }
                    }
                }
                Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
                Err(error) => HistorySource {
                    native_title: None,
                    path,
                    native_id,
                    fingerprint: String::new(),
                    fingerprint_error: Some(error),
                },
            };
            result.push(source);
            if result.len() > MAX_SOURCES {
                return Err("Kimi Code 会话源超过 5000 个，本次未删除旧索引".into());
            }
        }
    }
    Ok(result)
}

struct AgentListing {
    wires: Vec<PathBuf>,
    unlistable: bool,
}

fn main_wire_path(session: &Path) -> PathBuf {
    session.join("agents").join("main").join("wire.jsonl")
}

fn is_main_wire(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()) == Some("wire.jsonl")
        && path
            .parent()
            .and_then(|dir| dir.file_name())
            .and_then(|name| name.to_str())
            == Some("main")
}

/// `Ok(false)` is a missing path or a non-file. Stat failures of `agents/main/wire.jsonl`
/// are parent-material failures: the scan must not commit an empty parent.
fn regular_file(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<bool, String> {
    check_cancelled(cancelled)?;
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) if cancelled() || scan_cancelled(&error.to_string()) => Err(error.to_string()),
        Err(error) => Err(error.to_string()),
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => Ok(false),
        Ok(_) => Ok(true),
    }
}

fn load_agent_wires(
    session: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<(Vec<PathBuf>, bool), String> {
    let (mut wires, unlistable) = match agent_wires(session, cancelled) {
        Ok(listing) => (listing.wires, listing.unlistable),
        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
        Err(_) => (Vec::new(), true),
    };
    // Listing can fail while the known main path is still readable.
    if unlistable && !wires.iter().any(|wire| is_main_wire(wire))
        && regular_file(&main_wire_path(session), cancelled)? {
            wires.push(main_wire_path(session));
        }
    wires.sort();
    Ok((wires, unlistable))
}

fn agent_wires(session: &Path, cancelled: &dyn Fn() -> bool) -> Result<AgentListing, String> {
    check_cancelled(cancelled)?;
    let agents = session.join("agents");
    match fs::symlink_metadata(&agents) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AgentListing { wires: Vec::new(), unlistable: false });
        }
        Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
        Err(error) => return Err(error.to_string()),
        Ok(metadata) => {
            let directory = if metadata.file_type().is_symlink() {
                agents.is_dir()
            } else {
                metadata.is_dir()
            };
            if !directory {
                return Ok(AgentListing { wires: Vec::new(), unlistable: false });
            }
        }
    }
    let mut wires = Vec::new();
    let mut unlistable = false;
    let entries = match fs::read_dir(&agents) {
        Ok(entries) => entries,
        Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
        Err(error) => return Err(error.to_string()),
    };
    for agent in entries {
        check_cancelled(cancelled)?;
        let agent = match agent {
            Ok(agent) => agent,
            Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
            Err(_) => {
                unlistable = true;
                continue;
            }
        };
        let kind = match agent.file_type() {
            Ok(kind) => kind,
            Err(error) if cancelled() || scan_cancelled(&error.to_string()) => return Err(error.to_string()),
            Err(_) => {
                unlistable = true;
                continue;
            }
        };
        if !kind.is_dir() {
            continue;
        }
        let wire = agent.path().join("wire.jsonl");
        if agent.file_name().to_str() == Some("main") {
            // A stat failure here is the parent log, not a missing child.
            match regular_file(&wire, cancelled) {
                Ok(true) => wires.push(wire),
                Ok(false) => {}
                Err(error) => return Err(error),
            }
        } else {
            // NotFound and non-files are absent. Any other stat error keeps
            // agents/{id}/wire.jsonl so the unread stamp and empty child survive.
            match regular_file(&wire, cancelled) {
                Ok(true) => wires.push(wire),
                Ok(false) => {}
                Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
                Err(_) if agent.file_name().to_str().is_some() => wires.push(wire),
                Err(_) => unlistable = true,
            }
        }
    }
    wires.sort();
    Ok(AgentListing { wires, unlistable })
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

fn wire_stamp(
    path: &Path,
    fingerprint: &impl Fn(&Path) -> Result<String, String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<String, String> {
    check_cancelled(cancelled)?;
    // Attribute metadata can succeed while a sharing lock still blocks the
    // body. The unread prefix keeps the parent fingerprint different until
    // the body can be opened again. A readable wire keeps the historical stamp.
    // Main wires do not use this path: their failure is a parent fingerprint error.
    let stamp = match fingerprint(path) {
        Ok(stamp) => stamp,
        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
        Err(_) => return Ok(unread_material_stamp(path)),
    };
    if fs::File::open(path).is_ok() {
        Ok(stamp)
    } else if cancelled() {
        Err("扫描已取消，原索引已保留".into())
    } else {
        Ok(format!("unread:{stamp}"))
    }
}

fn parent_wire_stamp(
    path: &Path,
    fingerprint: &impl Fn(&Path) -> Result<String, String>,
    cancelled: &dyn Fn() -> bool,
) -> Result<String, String> {
    check_cancelled(cancelled)?;
    let stamp = fingerprint(path)?;
    match fs::File::open(path) {
        Ok(_) => Ok(stamp),
        Err(_) if cancelled() => Err("扫描已取消，原索引已保留".into()),
        Err(error) => Err(error.to_string()),
    }
}

fn read_json(path: &Path) -> Result<Value, String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if metadata.is_symlink() {
        return Err("Kimi Code 会话资料为链接".into());
    }
    if metadata.len() > 64 * 1024 * 1024 {
        return Err("Kimi Code 会话资料过大".into());
    }
    serde_json::from_slice(&fs::read(path).map_err(|error| error.to_string())?)
        .map_err(|_| "Kimi Code 会话资料格式无法识别".into())
}

/// One assistant turn accumulates consecutive `content.part` events of the
/// same turnId so a segmented reply stays a single message.
struct AssistantTurn {
    turn: Option<String>,
    time: Option<i64>,
    text: String,
}

/// Verified wires have no agent display name. The directory name stays a path key only.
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

fn agent_attribution(main: bool, child_key: Option<&str>) -> Vec<UsageAttribution> {
    vec![UsageAttribution {
        kind: if main { AgentKind::Main } else { AgentKind::Subagent },
        name: None,
        session_key: child_key.map(str::to_owned),
    }]
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    check_cancelled(cancelled)?;
    let state = read_json(&source.path.join("state.json"))?;
    let mut session = ParsedSession::new();
    session.native_id = source.native_id.clone();
    session.title = state
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(96)
        .collect();
    // Older state.json schema recorded the working directory as `cwd` before
    // the field was renamed to `workDir`; both shapes are accepted so legacy
    // sessions do not list as unattributed.
    session.cwd = state
        .get("workDir")
        .and_then(Value::as_str)
        .or_else(|| state.get("cwd").and_then(Value::as_str))
        .filter(|cwd| !cwd.trim().is_empty())
        .map(str::to_owned);
    session.started_at = state.get("createdAt").and_then(timestamp);
    session.updated_at = state.get("updatedAt").and_then(timestamp);
    let (wires, unlistable) = load_agent_wires(&source.path, cancelled)?;
    for wire in wires {
        check_cancelled(cancelled)?;
        let agent_dir = wire
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str());
        let is_main = agent_dir == Some("main");
        // Non-main wires are direct children. parentAgentId is not a verified link.
        let child_key = agent_dir
            .filter(|_| !is_main)
            .map(|name| format!("agents/{name}"));
        let wire_source = HistorySource { native_title: None,
            path: wire,
            native_id: None,
            fingerprint: String::new(),
            fingerprint_error: None,
        };
        let mut assistant_turns: Vec<AssistantTurn> = Vec::new();
        let mut child_messages: Vec<HistoryMessage> = Vec::new();
        let mut usage_index = 0usize;
        let read = read_jsonl_filtered(&wire_source, cancelled, |prefix| {
            // Skip the known repeated request/context snapshots before JSON
            // allocation; unknown and differently formatted rows still parse.
            let prefix = prefix.trim_ascii_start();
            let kind = prefix.strip_prefix(b"{\"type\":\"")
                .and_then(|rest| rest.split(|byte| *byte == b'"').next());
            matches!(kind, Some(b"llm.request" | b"llm.tools_snapshot" | b"mcp.tools_discovered"))
        }, |line, row| {
            match row.get("type").and_then(Value::as_str) {
                Some("profile.bind" | "config.update") if session.model.is_none() => {
                    session.model = row.get("modelAlias").or_else(|| row.get("model"))
                        .and_then(Value::as_str).map(str::to_owned);
                }
                // Parent transcript is the main agent stream. Other streams stay on the child.
                Some("context.append_message") => {
                    let message = row.get("message").unwrap_or(&Value::Null);
                    if message.get("role").and_then(Value::as_str) == Some("user") {
                        let text = message
                            .get("content")
                            .map(text_content)
                            .unwrap_or_default();
                        let id = format!("line-{line}");
                        let time = row.get("time").and_then(timestamp);
                        if is_main {
                            session.add_message(id, "user", text, time);
                        } else if child_key.is_some() {
                            push_child_message(&mut child_messages, id, "user", text, time);
                        }
                    }
                }
                Some("context.append_loop_event") => {
                    let event = row.get("event").unwrap_or(&Value::Null);
                    if event.get("type").and_then(Value::as_str) == Some("content.part")
                        && event
                            .get("part")
                            .and_then(|part| part.get("type"))
                            .and_then(Value::as_str)
                            == Some("text")
                    {
                        let text = event
                            .get("part")
                            .and_then(|part| part.get("text"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if text.trim().is_empty() {
                            return;
                        }
                        let turn = event
                            .get("turnId")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        match assistant_turns.last_mut() {
                            Some(last) if last.turn == turn => last.text.push('\n'),
                            _ => assistant_turns.push(AssistantTurn {
                                turn,
                                time: row.get("time").and_then(timestamp),
                                text: String::new(),
                            }),
                        }
                        if let Some(last) = assistant_turns.last_mut() {
                            last.text.push_str(text);
                        }
                    }
                }
                // No native request id: each usage.record stays its own event.
                // inputOther excludes the cache buckets.
                Some("usage.record") => {
                    let counts = usage::from_optional(
                        usage::field(row.get("usage").unwrap_or(&Value::Null), "inputOther"),
                        usage::field(row.get("usage").unwrap_or(&Value::Null), "output"),
                        usage::field(row.get("usage").unwrap_or(&Value::Null), "inputCacheRead"),
                        usage::field(
                            row.get("usage").unwrap_or(&Value::Null),
                            "inputCacheCreation",
                        ),
                    );
                    let Some(counts) = counts.filter(|counts| usage::active(*counts)) else {
                        return;
                    };
                    if session.model.is_none() {
                        session.model = row
                            .get("model")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                    }
                    // Wire-scoped ids: history_usage keys on (session_id,
                    // event_id) with INSERT OR REPLACE, so a session-level id
                    // would let one agent stream silently overwrite another's
                    // token events.
                    session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
                        request_count: Some(1),
                        id: format!("{}:usage-{usage_index}", wire_source.key()),
                        model: row.get("model").and_then(Value::as_str).map(str::to_owned),
                        timestamp: row.get("time").and_then(timestamp),
                        input: Some(counts.input),
                        output: Some(counts.output),
                        cache_read: Some(counts.read),
                        cache_write: Some(counts.write),
                        input_includes_cache: false,
                        attributions: agent_attribution(is_main, child_key.as_deref()),
                    });
                    usage_index += 1;
                }
                _ => {}
            }
        });
        let readable = match read {
            Ok(partial) => {
                session.partial |= partial;
                true
            }
            Err(error) if cancelled() || scan_cancelled(&error) || is_main => return Err(error),
            Err(_) => {
                session.partial = true;
                false
            }
        };
        if is_main {
            for (index, turn) in assistant_turns.into_iter().enumerate() {
                session.add_message(
                    format!("{}:assistant-{index}", wire_source.key()),
                    "assistant",
                    turn.text,
                    turn.time,
                );
            }
        } else if let Some(key) = child_key {
            if readable {
                for (index, turn) in assistant_turns.into_iter().enumerate() {
                    push_child_message(
                        &mut child_messages,
                        format!("{}:assistant-{index}", wire_source.key()),
                        "assistant",
                        turn.text,
                        turn.time,
                    );
                }
            } else {
                child_messages.clear();
            }
            session.children.push(ChildSession {
                key,
                name: None,
                messages: child_messages,
                readable,
                children: Vec::new(),
            });
        }
    }
    if unlistable {
        session.partial = true;
        session.children.push(ChildSession {
            key: "child".into(),
            name: None,
            messages: Vec::new(),
            readable: false,
            children: Vec::new(),
        });
    }
    check_cancelled(cancelled)?;
    session.finish(source)
}

