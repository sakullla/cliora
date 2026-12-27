use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::history::usage::{self, RequestUsage};
use crate::history::{
    check_cancelled, contains_bytes, discover_jsonl_controlled_in, discover_jsonl_with_control,
    read_jsonl_fields, source_fingerprint_controlled, text_content, timestamp, valid_native_id,
    AgentKind, ChildSession, HistoryMessage, HistoryMessageKind, HistorySource, MessageTimeSource,
    ParsedSession, SessionIdentity, UsageAttribution, UsageEvent,
};

const HISTORY_FIELDS: &[&str] = &["type", "timestamp", "uuid", "message", "sessionId", "cwd", "customTitle", "aiTitle", "requestId", "agentName", "subagentName", "subagent_type", "isMeta"];

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

fn projects_root(home: &Path) -> PathBuf {
    crate::accounts::selection::history_root("claude_code", || home.join(".claude/projects"))
}

fn session_transcript(path: &Path) -> bool {
    path.extension().is_some_and(|value| value == "jsonl")
        && !path
            .components()
            .any(|part| part.as_os_str() == "subagents")
}

/// Child logs are not sessions. Listing them here would fail every parent
/// when that directory cannot be read.
fn descend_sessions(path: &Path) -> bool {
    path.file_name().is_none_or(|name| name != "subagents")
}

/// Paths memory must keep away from. Same files as `sources`, without opening
/// or fingerprinting transcripts and child logs.
pub fn exclusion_paths(home: &Path) -> Result<Vec<PathBuf>, String> {
    let sources = discover_jsonl_with_control(
        &projects_root(home),
        session_transcript,
        |_| Ok(String::new()),
        &|| false,
        &descend_sessions,
    )?;
    Ok(sources.into_iter().map(|source| source.path).collect())
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    let mut sources = discover_jsonl_controlled_in(
        &projects_root(home),
        session_transcript,
        cancelled,
        descend_sessions,
    )?;
    for source in &mut sources {
        // v2 rereads sessions once so stored rows gain child bodies and attribution, v3 so skill
        // instructions and task notifications are told apart from what the user wrote.
        source.fingerprint = format!("claude-title-v3|{}", source.fingerprint);
        if source.fingerprint_error.is_some() {
            continue;
        }
        // A child fingerprint or listing failure stays out of fingerprint_error
        // so the scan still parses this parent. The extra still changes when
        // the child material changes or becomes readable again.
        if let Some(extra) = subagent_fingerprint(&source.path, cancelled)? {
            source.fingerprint = format!("{}|{extra}", source.fingerprint);
        }
    }
    Ok(sources)
}

fn subagent_root(session_file: &Path) -> Option<PathBuf> {
    let stem = session_file.file_stem()?.to_str()?;
    let root = session_file.parent()?.join(stem).join("subagents");
    (root.is_dir() && !root.is_symlink()).then_some(root)
}

struct ListedSubagents {
    files: Vec<PathBuf>,
    unlistable: Vec<PathBuf>,
}

fn list_subagents(session_file: &Path, cancelled: &dyn Fn() -> bool) -> Result<ListedSubagents, String> {
    let Some(root) = subagent_root(session_file) else {
        return Ok(ListedSubagents { files: Vec::new(), unlistable: Vec::new() });
    };
    let mut files = Vec::new();
    let mut unlistable = Vec::new();
    let mut pending = vec![(root, 0usize)];
    while let Some((directory, depth)) = pending.pop() {
        check_cancelled(cancelled)?;
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) => {
                if scan_cancelled(&error.to_string()) {
                    return Err(error.to_string());
                }
                unlistable.push(directory);
                continue;
            }
        };
        for entry in entries {
            check_cancelled(cancelled)?;
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    if scan_cancelled(&error.to_string()) {
                        return Err(error.to_string());
                    }
                    if !unlistable.iter().any(|item| item == &directory) {
                        unlistable.push(directory.clone());
                    }
                    continue;
                }
            };
            let kind = match entry.file_type() {
                Ok(kind) => kind,
                Err(_) => {
                    if !unlistable.iter().any(|item| item == &directory) {
                        unlistable.push(directory.clone());
                    }
                    continue;
                }
            };
            if kind.is_symlink() {
                continue;
            }
            let path = entry.path();
            if kind.is_dir() && depth < 6 {
                pending.push((path, depth + 1));
            } else if kind.is_file() && path.extension().is_some_and(|value| value == "jsonl") {
                files.push(path);
            }
        }
    }
    files.sort();
    unlistable.sort();
    Ok(ListedSubagents { files, unlistable })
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
    // the body can be opened again.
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

fn subagent_fingerprint(
    session_file: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Option<String>, String> {
    let listed = list_subagents(session_file, cancelled)?;
    if listed.files.is_empty() && listed.unlistable.is_empty() {
        return Ok(None);
    }
    let mut digest = Sha256::new();
    for path in &listed.unlistable {
        check_cancelled(cancelled)?;
        digest.update(b"unread-dir");
        digest.update(path.to_string_lossy().as_bytes());
        digest.update(unread_material_stamp(path).as_bytes());
    }
    for path in &listed.files {
        check_cancelled(cancelled)?;
        digest.update(path.to_string_lossy().as_bytes());
        digest.update(child_material_stamp(path, cancelled)?.as_bytes());
    }
    Ok(Some(crate::hex_lower(&digest.finalize())))
}

/// What a user row holds when nobody typed it: the instructions of a skill, which Claude Code marks
/// `isMeta` and opens with the skill's directory, or one whole `<task-notification>`.
fn injected(role: &str, row: &Value, text: &str) -> (HistoryMessageKind, Option<String>) {
    let text = text.trim();
    if role == "user" && row.get("isMeta").and_then(Value::as_bool) == Some(true) {
        let directory = text.strip_prefix("Base directory for this skill: ").and_then(|rest| rest.split_once('\n')).map(|(path, _)| path.trim());
        if let Some(name) = directory.and_then(|path| path.rsplit(['/', '\\']).find(|part| !part.is_empty())) {
            return (HistoryMessageKind::ProjectContext, Some(name.to_owned()));
        }
    }
    let notification = role == "user" && text.strip_prefix("<task-notification>\n<task-id>")
        .and_then(|rest| rest.strip_suffix("</task-notification>"))
        .is_some_and(|body| !body.contains("</task-notification>"));
    (if notification { HistoryMessageKind::AgentNotification } else { HistoryMessageKind::Conversation }, None)
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

/// Tool results are user rows whose content is only `tool_result` blocks. They hold most
/// of a transcript's bytes but never visible text or usage, so they are not parsed.
fn skip_row(raw: &[u8]) -> bool {
    contains_bytes(raw, b"\"type\":\"user\"")
        && contains_bytes(raw, b"\"type\":\"tool_result\"")
        && !contains_bytes(raw, b"\"type\":\"text\"")
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    let mut session = ParsedSession::new();
    let mut events = BTreeMap::<String, RequestUsage>::new();
    let mut attributions = BTreeMap::<String, Vec<UsageAttribution>>::new();
    let mut seen = HashSet::new();
    let partial = read_jsonl_fields(source, cancelled, skip_row, Some(HISTORY_FIELDS), |line, row| {
        let kind = row.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(kind, "ai-title" | "custom-title") {
            if let Some(title) = row.get("customTitle").or_else(|| row.get("aiTitle")).and_then(Value::as_str).filter(|title| !title.trim().is_empty()) {
                session.title = title.trim().to_owned();
            }
            return;
        }
        if kind != "user" && kind != "assistant" {
            return;
        }
        let time = row.get("timestamp").and_then(timestamp);
        let message = row.get("message").unwrap_or(&Value::Null);
        let body = message.get("content").map(text_content).unwrap_or_default();
        let id = row
            .get("uuid")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("line-{line}"));
        if seen.insert(id.clone()) {
            match injected(kind, &row, &body) {
                (_, Some(name)) => session.add_skill_message(id, kind, body, time, &name),
                (class, None) => session.add_classified_message(id, kind, body, time, class),
            }
        }
        if session.native_id.is_none() {
            session.native_id = row
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|id| valid_native_id(id))
                .map(str::to_owned);
        }
        if session.cwd.is_none() {
            session.cwd = row.get("cwd").and_then(Value::as_str).map(str::to_owned);
        }
        if kind != "assistant" {
            return;
        }
        let attribution = UsageAttribution {
            kind: AgentKind::Main,
            name: claude_agent_name(&row),
            session_key: None,
        };
        if !fold_assistant(&mut events, "", &row, &mut session.model, &mut attributions, &attribution) {
            session.partial = true;
        }
    })?;
    session.partial |= partial;
    let mut used_keys = HashSet::new();
    let listed = list_subagents(&source.path, cancelled)?;
    let root = subagent_root(&source.path);
    for path in listed.files {
                let path_key = root
                    .as_ref()
                    .map(|root| relative_key(root, &path))
                    .filter(|key| valid_child_key(key))
                    .unwrap_or_else(|| "child".into());
                let nested = HistorySource {
                    native_title: None,
                    path,
                    native_id: None,
                    fingerprint: String::new(),
                    fingerprint_error: None,
                };
                let mut messages = Vec::new();
                let mut seen_ids = HashSet::new();
                let mut native_key = None;
                let mut native_name = None;
                let parent_id = session.native_id.clone();
                let read = read_jsonl_fields(&nested, cancelled, skip_row, Some(HISTORY_FIELDS), |line, row| {
                    if native_key.is_none() {
                        native_key = distinct_session_id(&row, parent_id.as_deref());
                    }
                    if native_name.is_none() {
                        native_name = claude_agent_name(&row);
                    }
                    let kind = row.get("type").and_then(Value::as_str).unwrap_or("");
                    if kind == "user" || kind == "assistant" {
                        let time = row.get("timestamp").and_then(timestamp);
                        let message = row.get("message").unwrap_or(&Value::Null);
                        let body = message.get("content").map(text_content).unwrap_or_default();
                        let id = row
                            .get("uuid")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("line-{line}"));
                        if seen_ids.insert(id.clone()) {
                            let injected = injected(kind, &row, &body);
                            push_child_message(&mut messages, id, kind, body, time, injected);
                        }
                    }
                    if kind != "assistant" {
                        return;
                    }
                    let attribution = UsageAttribution {
                        kind: AgentKind::Subagent,
                        name: native_name.clone(),
                        session_key: Some(path_key.clone()),
                    };
                    if !fold_assistant(&mut events, &path_key, &row, &mut session.model, &mut attributions, &attribution) {
                        session.partial = true;
                    }
                });
                match read {
                    Ok(nested_partial) => {
                        session.partial |= nested_partial;
                        let key = claim_child_key(&mut used_keys, native_key.clone(), path_key.clone());
                        retarget_child(&mut attributions, &path_key, &key, native_name.as_deref());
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
    for _path in listed.unlistable {
        session.partial = true;
        let key = claim_child_key(&mut used_keys, None, "child".into());
        session.children.push(ChildSession {
            key,
            name: None,
            messages: Vec::new(),
            readable: false,
            children: Vec::new(),
        });
    }
    session.usage = events
        .into_iter()
        .map(|(id, event)| UsageEvent {
            native_cost_usd: None,
            native_usage: None,
            request_count: Some(1),
            id: id.clone(),
            model: event.model,
            timestamp: event.timestamp,
            input: Some(event.counts.input),
            output: Some(event.counts.output),
            cache_read: Some(event.counts.read),
            cache_write: Some(event.counts.write),
            input_includes_cache: false,
            attributions: attributions.remove(&id).unwrap_or_default(),
        })
        .collect();
    session.finish(source)
}

pub fn identity(source: &HistorySource) -> Result<SessionIdentity, String> {
    identity_controlled(source, &|| false)
}

/// Recovery reads the parent transcript only. It applies the same row filter,
/// the same duplicate-id rule and the same timestamp rules as a full parse, but
/// never assembles message text, folds usage or walks the subagent logs, all of
/// which a restore match discards anyway.
pub fn identity_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<SessionIdentity, String> {
    let mut session = ParsedSession::new();
    let mut seen = HashSet::new();
    let mut accepted = 0usize;
    let mut earliest: Option<i64> = None;
    let mut latest: Option<i64> = None;
    let partial = read_jsonl_fields(source, cancelled, skip_row, Some(HISTORY_FIELDS), |line, row| {
        let kind = row.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(kind, "ai-title" | "custom-title") {
            if let Some(title) = row
                .get("customTitle")
                .or_else(|| row.get("aiTitle"))
                .and_then(Value::as_str)
                .filter(|title| !title.trim().is_empty())
            {
                session.title = title.trim().to_owned();
            }
            return;
        }
        if kind != "user" && kind != "assistant" {
            return;
        }
        let time = row.get("timestamp").and_then(timestamp);
        let id = row
            .get("uuid")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("line-{line}"));
        // Identity fields are read from every user/assistant row, exactly as a
        // full parse does. The cap and the blank-body rule below only stop the
        // message bookkeeping, never the identity.
        if session.native_id.is_none() {
            session.native_id = row
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|id| valid_native_id(id))
                .map(str::to_owned);
        }
        if session.cwd.is_none() {
            session.cwd = row.get("cwd").and_then(Value::as_str).map(str::to_owned);
        }
        if seen.insert(id) {
            // A full parse drops a row whose text is blank and ignores every
            // row past the message cap, so title, timestamps and the cap are
            // applied the same way here.
            if accepted >= crate::history::MAX_MESSAGES {
                return;
            }
            let body = row.get("message").and_then(|message| message.get("content")).map(text_content).unwrap_or_default();
            if body.trim().is_empty() {
                return;
            }
            accepted += 1;
            if let Some(time) = time {
                earliest = Some(earliest.map_or(time, |value| value.min(time)));
                latest = Some(latest.map_or(time, |value| value.max(time)));
            }
            if kind == "user" && session.title.is_empty() {
                session.title_from_message(kind, &body, injected(kind, &row, &body).0);
            }
        }
    })?;
    session.partial |= partial;
    let updated = latest.or(session.started_at);
    session.started_at = session.started_at.or(earliest).or(updated);
    session.updated_at = updated;
    session.finish(source).map(SessionIdentity::from_parsed)
}

fn valid_child_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 512 && key.chars().all(|ch| !ch.is_control())
}

fn relative_key(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|part| part.as_os_str().to_string_lossy().replace('\\', "/"))
        .collect::<Vec<_>>()
        .join("/")
}

/// A child session id is its own identity. The parent id is not a child key,
/// and a file name is never used as the display name.
fn distinct_session_id(row: &Value, parent: Option<&str>) -> Option<String> {
    let id = row.get("sessionId").and_then(Value::as_str)?;
    if !valid_native_id(id) || parent == Some(id) {
        return None;
    }
    Some(id.to_owned())
}

/// Verified child rows have no agent name. Only an explicit native name is kept.
fn claude_agent_name(row: &Value) -> Option<String> {
    for key in ["agentName", "subagentName", "subagent_type"] {
        if let Some(name) = row.get(key).and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty()) {
            return Some(name.chars().take(256).collect());
        }
    }
    None
}

fn claim_child_key(used: &mut HashSet<String>, native: Option<String>, fallback: String) -> String {
    let preferred = native.filter(|key| valid_child_key(key)).unwrap_or_else(|| fallback.clone());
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

fn retarget_child(attributions: &mut BTreeMap<String, Vec<UsageAttribution>>, from_key: &str, to_key: &str, name: Option<&str>) {
    for items in attributions.values_mut() {
        for item in items.iter_mut() {
            if item.kind == AgentKind::Subagent && item.session_key.as_deref() == Some(from_key) {
                item.session_key = Some(to_key.to_owned());
                if item.name.is_none() {
                    item.name = name.map(str::to_owned);
                }
            }
        }
        let mut kept = Vec::new();
        for item in items.drain(..) {
            if !kept.iter().any(|other: &UsageAttribution| other == &item) {
                kept.push(item);
            }
        }
        *items = kept;
    }
}

fn push_child_message(messages: &mut Vec<HistoryMessage>, id: String, role: &str, text: String, time: Option<i64>, (class, skill_name): (HistoryMessageKind, Option<String>)) {
    if text.trim().is_empty() {
        return;
    }
    messages.push(HistoryMessage {
        id,
        role: role.to_owned(),
        text,
        timestamp: time,
        timestamp_source: if time.is_some() { MessageTimeSource::Native } else { MessageTimeSource::Unknown },
        kind: class,
        skill_name,
    });
}

fn remember(attributions: &mut BTreeMap<String, Vec<UsageAttribution>>, key: &str, attribution: &UsageAttribution) {
    let items = attributions.entry(key.to_owned()).or_default();
    if !items.iter().any(|item| item == attribution) {
        items.push(attribution.clone());
    }
}

fn request_key(message_id: Option<&str>, request_id: Option<&str>) -> Option<String> {
    match (message_id, request_id) {
        (Some(message), Some(request)) => Some(format!("{message}:{request}")),
        (Some(message), None) => Some(message.to_owned()),
        (None, Some(request)) => Some(request.to_owned()),
        (None, None) => None,
    }
}

fn cache_write(usage: &Value) -> Option<u64> {
    let flat = usage::field(usage, "cache_creation_input_tokens");
    let nested = usage.get("cache_creation").map(|value| {
        usage::field(value, "ephemeral_5m_input_tokens").unwrap_or(0)
            + usage::field(value, "ephemeral_1h_input_tokens").unwrap_or(0)
    });
    match (flat, nested) {
        (None, None) => None,
        (flat, nested) => Some(flat.unwrap_or(0).max(nested.unwrap_or(0))),
    }
}

/// Returns false when an assistant row has usage but no request identity.
fn fold_assistant(
    events: &mut BTreeMap<String, RequestUsage>,
    prefix: &str,
    row: &Value,
    session_model: &mut Option<String>,
    attributions: &mut BTreeMap<String, Vec<UsageAttribution>>,
    attribution: &UsageAttribution,
) -> bool {
    let message = row.get("message").unwrap_or(&Value::Null);
    let model = message
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if model.as_deref() == Some("<synthetic>") {
        return true;
    }
    if let Some(model) = model.clone() {
        *session_model = Some(model);
    }
    let Some(usage) = message.get("usage") else {
        return true;
    };
    let request_id = row.get("requestId").and_then(Value::as_str).filter(|id| !id.trim().is_empty());
    let Some(key) = request_key(message.get("id").and_then(Value::as_str), request_id) else {
        return usage.as_object().is_none_or(|fields| fields.is_empty());
    };
    // requestId is one call even when the child log repeats it. Without that
    // id, the file key keeps a different log from collapsing into this one.
    let key = if prefix.is_empty() || request_id.is_some() {
        key
    } else {
        format!("{prefix}:{key}")
    };
    let time = row.get("timestamp").and_then(timestamp);
    if let Some(counts) = usage::from_optional(
        usage::field(usage, "input_tokens"),
        usage::field(usage, "output_tokens"),
        usage::field(usage, "cache_read_input_tokens"),
        cache_write(usage),
    ) {
        if usage::active(counts) {
            usage::keep_largest_output(
                events,
                key.clone(),
                RequestUsage {
                    native_cost_usd: None,
                    counts,
                    model: model.clone(),
                    timestamp: time,
                },
            );
            remember(attributions, &key, attribution);
        }
    }
    // `iterations[].type == "message"` is already inside the top-level counters.
    // Each `advisor_message` is a separate billed call and is not.
    let Some(iterations) = usage.get("iterations").and_then(Value::as_array) else {
        return true;
    };
    let mut advisor = 0u32;
    for iteration in iterations {
        if iteration.get("type").and_then(Value::as_str) != Some("advisor_message") {
            continue;
        }
        let Some(counts) = usage::from_optional(
            usage::field(iteration, "input_tokens"),
            usage::field(iteration, "output_tokens"),
            usage::field(iteration, "cache_read_input_tokens"),
            cache_write(iteration),
        ) else {
            continue;
        };
        if !usage::active(counts) {
            continue;
        }
        let advisor_model = iteration
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| model.clone());
        let advisor_key = format!("{key}:advisor:{advisor}");
        usage::keep_largest_output(
            events,
            advisor_key.clone(),
            RequestUsage {
                native_cost_usd: None,
                counts,
                model: advisor_model,
                timestamp: time,
            },
        );
        remember(attributions, &advisor_key, attribution);
        advisor += 1;
    }
    true
}

