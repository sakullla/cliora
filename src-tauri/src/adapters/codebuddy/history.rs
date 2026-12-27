use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::history::usage::{self, TokenCounts};
use crate::history::{
    check_cancelled, discover_jsonl_controlled_in, raw_string_after, read_jsonl_fields,
    source_fingerprint_controlled, text_content, timestamp, valid_native_id, AgentKind,
    ChildSession, HistoryMessage, HistoryMessageKind, HistorySource, MessageTimeSource,
    ParsedSession, UsageAttribution, UsageEvent,
};

/// Sessions live in `~/.codebuddy/projects/<workspace-slug>/<session-id>.jsonl`
/// (verified on 2.161.1). The session's subagent streams live in the sibling
/// `<session-id>/subagents/agent-*.jsonl` wires and are folded into the parent
/// session for usage. The sibling `<session-id>/tool-results` directories
/// never hold session logs, and the top-level `history.jsonl` is a prompt
/// history, not a session transcript, so only uuid-named files are accepted.
const HISTORY_FIELDS: &[&str] = &["timestamp", "providerData", "id", "type", "role", "sessionId", "cwd", "content", "aiTitle"];

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    let root = crate::accounts::selection::history_root("codebuddy", || {
        if dirs::home_dir().as_deref() == Some(home) { super::config_root(home).join("projects") }
        else { home.join(".codebuddy/projects") }
    });
    let mut sources = discover_jsonl_controlled_in(
        &root,
        |path| {
            path.extension().is_some_and(|value| value == "jsonl")
                && path
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .is_some_and(session_file_stem)
        },
        cancelled,
        // Child logs are not sessions. Listing them here would fail every
        // parent when that directory cannot be read.
        |path| path.file_name().is_none_or(|name| name != "subagents"),
    )?;
    // Adapter-local parser version: existing indexes are rebuilt once per
    // parser change even when the native file itself has not changed. The
    // fingerprint also covers the session's subagent wires, so a later
    // subagent run reindexes the parent session. A child listing or
    // fingerprint failure is not a parent fingerprint_error: the scan must
    // still parse the parent, and the extra changes when the child can be
    // read again.
    for source in &mut sources {
        if source.fingerprint_error.is_some() {
            continue;
        }
        let mut parts = vec![source.fingerprint.clone()];
        parts.extend(child_fingerprint_parts(&source.path, cancelled)?);
        source.fingerprint = format!("codebuddy-session-v5|{}", parts.join("|"));
    }
    Ok(sources)
}

fn child_fingerprint_parts(session_file: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<String>, String> {
    let wires = match subagent_wires(session_file, cancelled) {
        Ok(wires) => wires,
        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
        Err(_) => {
            let Some(directory) = subagent_directory(session_file) else {
                return Ok(Vec::new());
            };
            return Ok(vec![format!("children-unread:{}", unread_material_stamp(&directory))]);
        }
    };
    let mut parts = Vec::with_capacity(wires.len());
    for wire in wires {
        parts.push(child_material_stamp(&wire, cancelled)?);
    }
    Ok(parts)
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

fn child_material_stamp(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    check_cancelled(cancelled)?;
    // Attribute metadata can succeed while a sharing lock still blocks the
    // body. The unread prefix keeps the parent fingerprint different until
    // the body can be opened again. A readable wire keeps the historical
    // metadata stamp so an unchanged child does not force another rescan.
    let stamp = match source_fingerprint_controlled(path, cancelled) {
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

/// Subagent wires of one session: `projects/<slug>/<session-id>/subagents/
/// agent-*.jsonl`. Rows inside carry the subagent's own session id, so the
/// parent linkage is positional (the session-id directory name).
fn subagent_directory(session_file: &Path) -> Option<PathBuf> {
    let stem = session_file.file_stem().and_then(|value| value.to_str())?;
    Some(session_file.parent()?.join(stem).join("subagents"))
}

fn subagent_wires(session_file: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<PathBuf>, String> {
    check_cancelled(cancelled)?;
    let Some(directory) = subagent_directory(session_file) else {
        return Ok(Vec::new());
    };
    if !directory.is_dir() {
        return Ok(Vec::new());
    }
    let mut wires = Vec::new();
    for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
        check_cancelled(cancelled)?;
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        if entry.file_type().map_err(|error| error.to_string())?.is_file()
            && path.extension().is_some_and(|value| value == "jsonl")
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("agent-"))
        {
            wires.push(path);
        }
    }
    wires.sort();
    Ok(wires)
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

/// Rows that never carry conversation text or per-call usage on any verified
/// 2.161.1 session (6.4k+ usage rows sampled locally): tool results, reasoning
/// blobs, file snapshots, per-turn aggregates and duplicate summaries.
/// `function_call` rows MUST be parsed: the tool loop's intermediate API calls
/// log their `providerData.usage` only there, while assistant messages carry
/// the turn-final call. `turn-metrics.tokenDelta` equals the sum of all usage
/// rows (parent plus subagent wires) on verified sessions, but stays a
/// cross-check only: it is an aggregate without per-call model/cache detail.
fn skip_row(raw: &[u8]) -> bool {
    let Some(kind) = raw_string_after(raw, b"\"type\":\"") else {
        return false;
    };
    matches!(
        kind,
        b"function_call_result"
            | b"reasoning"
            | b"file-history-snapshot"
            | b"turn-metrics"
            | b"summary"
    )
}

/// Usage is per API call and may sit on any row carrying `providerData.usage`
/// (assistant messages and `function_call` rows). Row ids are unique per call,
/// so forked copies of the same row collapse to one usage event.
/// `conversationRequestId` is a turn id shared by many billed rows. Together
/// with `messageId` it identifies one call, including the same call repeated
/// in a child log. Without that pair, the row id stays the identity.
#[allow(clippy::too_many_arguments)]
fn record_usage(
    session: &mut ParsedSession,
    records: &mut HashSet<String>,
    calls: &mut HashMap<String, usize>,
    event: String,
    provider: Option<&Value>,
    model: Option<String>,
    time: Option<i64>,
    attribution: UsageAttribution,
) {
    let Some(counts) = provider
        .and_then(|data| data.get("usage"))
        .and_then(usage_counts)
        .map(usage::clamp_cache_inside_input)
        .filter(|counts| usage::active(*counts))
    else {
        return;
    };
    let identity = call_identity(provider, &event);
    if let Some(&index) = calls.get(&identity) {
        attach(&mut session.usage[index], attribution);
        return;
    }
    if !records.insert(event.clone()) {
        if let Some(index) = session.usage.iter().position(|item| item.id == event) {
            attach(&mut session.usage[index], attribution);
            calls.insert(identity, index);
        }
        return;
    }
    let index = session.usage.len();
    session.usage.push(UsageEvent {
        native_cost_usd: None,
        native_usage: None,
        request_count: Some(1),
        id: event,
        model,
        timestamp: time,
        input: Some(counts.input),
        output: Some(counts.output),
        cache_read: Some(counts.read),
        cache_write: Some(counts.write),
        input_includes_cache: true,
        attributions: vec![attribution],
    });
    calls.insert(identity, index);
}

fn call_identity(provider: Option<&Value>, event: &str) -> String {
    let request = provider
        .and_then(|data| data.get("conversationRequestId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let message = provider
        .and_then(|data| data.get("messageId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());
    match (request, message) {
        (Some(request), Some(message)) => format!("request:{request}:{message}"),
        _ => format!("row:{event}"),
    }
}

fn attach(event: &mut UsageEvent, attribution: UsageAttribution) {
    if !event.attributions.iter().any(|item| item == &attribution) {
        event.attributions.push(attribution);
    }
}

fn agent_name(provider: Option<&Value>) -> Option<String> {
    provider
        .and_then(|data| data.get("agent"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| name.chars().take(256).collect())
}

fn distinct_session_id(row: &Value, parent: Option<&str>) -> Option<String> {
    let id = row.get("sessionId").and_then(Value::as_str)?;
    if !valid_native_id(id) || parent == Some(id) {
        return None;
    }
    Some(id.to_owned())
}

fn wire_key(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty() && name.len() <= 512)
        .unwrap_or("child")
        .to_owned()
}

fn push_child_message(messages: &mut Vec<HistoryMessage>, id: String, role: &str, text: String, time: Option<i64>) {
    if text.trim().is_empty() {
        return;
    }
    messages.push(HistoryMessage {
        id,
        role: role.to_owned(),
        text,
        timestamp: time,
        timestamp_source: if time.is_some() { MessageTimeSource::Native } else { MessageTimeSource::Unknown },
        kind: HistoryMessageKind::Conversation,
        skill_name: None,
    });
}

fn retarget_child(session: &mut ParsedSession, from_key: &str, to_key: &str, name: Option<&str>) {
    for event in &mut session.usage {
        for item in &mut event.attributions {
            if item.kind == AgentKind::Subagent && item.session_key.as_deref() == Some(from_key) {
                item.session_key = Some(to_key.to_owned());
                if item.name.is_none() {
                    item.name = name.map(str::to_owned);
                }
            }
        }
        let mut kept = Vec::new();
        for item in event.attributions.drain(..) {
            if !kept.iter().any(|other: &UsageAttribution| other == &item) {
                kept.push(item);
            }
        }
        event.attributions = kept;
    }
}

/// Normalized provider usage on assistant messages (verified shape):
/// `{inputTokens, outputTokens, inputTokensDetails[{cached_tokens}],
/// outputTokensDetails[{reasoning_tokens}]}`. `inputTokens` includes the
/// cached share and `outputTokens` includes reasoning (OpenAI-style), matching
/// the on-disk totals on the verified session.
fn usage_counts(value: &Value) -> Option<TokenCounts> {
    if !value.is_object() {
        return None;
    }
    let read = value.get("inputTokensDetails").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(|item| usage::field(item, "cached_tokens"))
            .sum::<u64>()
    });
    usage::from_optional(
        usage::field(value, "inputTokens"),
        usage::field(value, "outputTokens"),
        read,
        None,
    )
}

/// Session files are named `<uuid>.jsonl` (36 chars, hyphens at 8/13/18/23);
/// the charset check alone would also accept free-form names like "notes".
fn session_file_stem(name: &str) -> bool {
    const UUID_SHAPE: [usize; 4] = [8, 13, 18, 23];
    name.len() == 36
        && UUID_SHAPE.iter().all(|at| name.as_bytes()[*at] == b'-')
        && valid_native_id(name)
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    let mut session = ParsedSession::new();
    let mut model: Option<String> = None;
    let mut records = HashSet::<String>::new();
    let mut calls = HashMap::<String, usize>::new();
    let partial = read_jsonl_fields(source, cancelled, skip_row, Some(HISTORY_FIELDS), |line, row| {
        let time = row.get("timestamp").and_then(timestamp);
        let provider = row.get("providerData");
        // Per-call usage is counted from every row carrying providerData.usage,
        // not only assistant messages: the tool loop's intermediate calls log
        // their usage on the function_call rows.
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{}:line-{line}", source.key()));
        let row_model = provider
            .and_then(|data| data.get("model"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| model.clone());
        record_usage(
            &mut session,
            &mut records,
            &mut calls,
            format!("codebuddy:usage:{id}"),
            provider,
            row_model,
            time,
            UsageAttribution { kind: AgentKind::Main, name: agent_name(provider), session_key: None },
        );
        match row.get("type").and_then(Value::as_str) {
            Some("message") => {
                let role = row.get("role").and_then(Value::as_str).unwrap_or("");
                if role != "user" && role != "assistant" {
                    return;
                }
                // providerData.skipRun marks local command echoes (for example
                // /model round trips), not conversation turns.
                if provider
                    .and_then(|data| data.get("skipRun"))
                    .and_then(Value::as_bool)
                    == Some(true)
                {
                    return;
                }
                if let Some(id) = row
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|id| valid_native_id(id))
                {
                    session.native_id = Some(id.to_owned());
                }
                if let Some(cwd) = row.get("cwd").and_then(Value::as_str) {
                    session.cwd = Some(cwd.to_owned());
                }
                if let Some(current) = provider
                    .and_then(|data| data.get("model"))
                    .and_then(Value::as_str)
                {
                    model = Some(current.to_owned());
                    session.model = model.clone();
                }
                let body = row.get("content").map(text_content).unwrap_or_default();
                session.add_message(id, role, body, time);
            }
            Some("ai-title") => {
                if let Some(id) = row
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|id| valid_native_id(id))
                {
                    session.native_id = Some(id.to_owned());
                }
                if let Some(title) = row
                    .get("aiTitle")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .filter(|title| !title.trim().is_empty())
                {
                    session.title = title.chars().take(96).collect();
                }
            }
            _ => {}
        }
    })?;
    session.partial |= partial;
    // Subagent wires keep their own session id and body. Usage still joins the
    // parent total. A call already seen on the parent (same conversation
    // request and message id, or the same row id) is not counted again.
    let mut used_keys = HashSet::new();
    let wires = match subagent_wires(&source.path, cancelled) {
        Ok(wires) => wires,
        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
        Err(_) => {
            session.partial = true;
            let key = claim_child_key(&mut used_keys, None, "child".into());
            session.children.push(ChildSession {
                key,
                name: None,
                messages: Vec::new(),
                readable: false,
                children: Vec::new(),
            });
            Vec::new()
        }
    };
    for wire in wires {
        check_cancelled(cancelled)?;
        let agent = wire
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("agent")
            .to_owned();
        let path_key = wire_key(&wire);
        let wire_source = HistorySource {
            native_title: None,
            path: wire,
            native_id: None,
            fingerprint: String::new(),
            fingerprint_error: None,
        };
        let mut messages = Vec::new();
        let mut native_key = None;
        let mut native_name = None;
        let parent_id = session.native_id.clone();
        let read = read_jsonl_fields(&wire_source, cancelled, skip_row, Some(HISTORY_FIELDS), |line, row| {
            let provider = row.get("providerData");
            if native_key.is_none() {
                native_key = distinct_session_id(&row, parent_id.as_deref());
            }
            if native_name.is_none() {
                native_name = agent_name(provider);
            }
            let row_model = provider
                .and_then(|data| data.get("model"))
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| session.model.clone());
            let id = row
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{}:line-{line}", wire_source.key()));
            record_usage(
                &mut session,
                &mut records,
                &mut calls,
                format!("{agent}:usage:{id}"),
                provider,
                row_model,
                row.get("timestamp").and_then(timestamp),
                UsageAttribution {
                    kind: AgentKind::Subagent,
                    name: native_name.clone(),
                    session_key: Some(path_key.clone()),
                },
            );
            if row.get("type").and_then(Value::as_str) != Some("message") {
                return;
            }
            let role = row.get("role").and_then(Value::as_str).unwrap_or("");
            if role != "user" && role != "assistant" {
                return;
            }
            if provider.and_then(|data| data.get("skipRun")).and_then(Value::as_bool) == Some(true) {
                return;
            }
            let body = row.get("content").map(text_content).unwrap_or_default();
            push_child_message(&mut messages, id, role, body, row.get("timestamp").and_then(timestamp));
        });
        match read {
            Ok(agent_partial) => {
                session.partial |= agent_partial;
                let key = claim_child_key(&mut used_keys, native_key.clone(), path_key.clone());
                retarget_child(&mut session, &path_key, &key, native_name.as_deref());
                session.children.push(ChildSession {
                    key,
                    name: native_name,
                    messages,
                    readable: true,
                    children: Vec::new(),
                });
            }
            Err(error) => {
                if cancelled() || scan_cancelled(&error) {
                    return Err(error);
                }
                session.partial = true;
                let key = claim_child_key(&mut used_keys, None, path_key);
                session.children.push(ChildSession {
                    key,
                    name: None,
                    messages: Vec::new(),
                    readable: false,
                    children: Vec::new(),
                });
            }
        }
    }
    session.finish(source)
}

fn claim_child_key(used: &mut HashSet<String>, native: Option<String>, fallback: String) -> String {
    let preferred = native.filter(|key| !key.is_empty() && key.len() <= 512).unwrap_or_else(|| fallback.clone());
    if used.insert(preferred.clone()) {
        return preferred;
    }
    if used.insert(fallback.clone()) {
        return fallback;
    }
    let mut n = 2u32;
    loop {
        let key = format!("{fallback}#{n}");
        if used.insert(key.clone()) {
            return key;
        }
        n += 1;
    }
}

