//! Qoder CN 1.1.74: projects/<slug>/<uuid>.jsonl and sibling subagent wires.
//! Credits are native usage, not currency or remaining balance. Zero token
//! buckets in this release are placeholders and cannot establish a token price.
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::history::{self, AgentKind, ChildSession, HistoryMessage, HistoryMessageKind, HistorySource, MessageTimeSource, NativeUsage, ParsedSession, UsageAttribution, UsageEvent};

#[path = "history_transcript.rs"]
mod transcript;

fn session_stem(value: &str) -> bool {
    value.len() == 36 && value.bytes().enumerate().all(|(index, byte)| {
        if [8, 13, 18, 23].contains(&index) { byte == b'-' } else { byte.is_ascii_hexdigit() }
    })
}

pub fn sources(home: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<HistorySource>, String> {
    let root = super::QODER_CN.config_root(home)?.join("projects");
    history::check_source_path(&root)?;
    let mut sources = history::discover_jsonl_controlled_in(&root, |path| {
        path.strip_prefix(&root).is_ok_and(|relative| relative.components().count() == 2)
            && path.extension().is_some_and(|extension| extension == "jsonl")
            && path.file_stem().and_then(|stem| stem.to_str()).is_some_and(session_stem)
    }, cancelled, |path| path.file_name().is_none_or(|name| name != "subagents"))?;
    for source in &mut sources {
        source.native_id = source.path.file_stem().and_then(|stem| stem.to_str()).map(str::to_owned);
        // The parent file's own fingerprint failure still skips the scan.
        // Child listing and fingerprint failures do not: they stay in the
        // parent stamp so a later readable child is rescanned.
        if source.fingerprint_error.is_some() {
            continue;
        }
        let mut parts = vec![source.fingerprint.clone()];
        parts.extend(child_fingerprint_parts(&source.path, cancelled)?);
        history::check_cancelled(cancelled)?;
        source.fingerprint = format!("qoder-cn-session-v4|{}", parts.join("|"));
    }
    Ok(sources)
}

fn child_fingerprint_parts(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<String>, String> {
    match subagents(path, cancelled) {
        Ok(wires) => {
            let mut parts = Vec::with_capacity(wires.len());
            for wire in wires {
                if let Some(error) = &wire.fingerprint_error {
                    if cancelled() || scan_cancelled(error) {
                        return Err(error.clone());
                    }
                    parts.push(format!("{}:{}", wire.key(), unread_material_stamp(&wire.path)));
                } else if fs::File::open(&wire.path).is_err() {
                    // Metadata can be stamped while the body is still locked.
                    if cancelled() { return Err("扫描已取消，原索引已保留".into()); }
                    parts.push(format!("{}:unread:{}", wire.key(), wire.fingerprint));
                } else {
                    parts.push(format!("{}:{}", wire.key(), wire.fingerprint));
                }
            }
            Ok(parts)
        }
        Err(error) if cancelled() || scan_cancelled(&error) => Err(error),
        Err(_) => {
            let directory = subagent_directory(path).unwrap_or_else(|| path.to_path_buf());
            Ok(vec![format!("children-unread:{}", unread_material_stamp(&directory))])
        }
    }
}

fn scan_cancelled(error: &str) -> bool {
    error.contains("扫描已取消")
}

fn unread_material_stamp(path: &Path) -> String {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return format!("unread:{}", path.display());
    };
    let modified = metadata.modified().ok().and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok()).map(|value| value.as_nanos()).unwrap_or(0);
    format!("unread:{}:{modified}:{}", metadata.len(), path.display())
}

fn subagent_directory(path: &Path) -> Option<PathBuf> {
    let parent = path.parent()?;
    let stem = path.file_stem().and_then(|stem| stem.to_str()).filter(|stem| session_stem(stem))?;
    Some(parent.join(stem).join("subagents"))
}

fn subagents(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<Vec<HistorySource>, String> {
    let parent = path.parent().ok_or("Qoder CN 会话目录无效")?;
    let stem = path.file_stem().and_then(|stem| stem.to_str()).filter(|stem| session_stem(stem)).ok_or("Qoder CN 会话 ID 无效")?;
    let root: PathBuf = parent.join(stem).join("subagents");
    history::check_source_path(&root)?;
    // Direct agent wires only. Nested directories are not child sessions, and
    // listing one of them must not hide the wires that can be read.
    let mut wires = history::discover_jsonl_controlled_in(&root, |path| {
        path.parent() == Some(root.as_path()) && path.extension().is_some_and(|extension| extension == "jsonl")
            && path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.starts_with("agent-"))
    }, cancelled, |_| false)?;
    wires.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(wires)
}

fn text(content: &Value) -> String {
    if let Some(value) = content.as_str() { return value.to_owned(); }
    content.as_array().into_iter().flatten()
        .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>().join("\n")
}

struct UsageObservation {
    index: usize,
    credits: Option<f64>,
    original: Option<f64>,
    billable: Option<bool>,
}

#[allow(clippy::too_many_arguments)]
fn record_usage(session: &mut ParsedSession, seen: &mut HashMap<String, UsageObservation>, row: &Value, source: &HistorySource, line: usize, time: Option<i64>, model: Option<String>, attribution: UsageAttribution) {
    let Some(message) = row.get("message") else { return; };
    let Some(usage) = message.get("usage").filter(|value| value.is_object()) else { return; };
    let number = |field: &str| usage.get(field).and_then(Value::as_f64).filter(|value| value.is_finite() && *value >= 0.0);
    if ["credits", "original_credits"].iter().any(|field| usage.get(field).is_some_and(|value| !value.is_null()) && number(field).is_none()) {
        session.partial = true;
    }
    let fields = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
    let mut tokens = fields.map(|field| usage.get(field).and_then(Value::as_u64));
    // Only positive native token evidence disambiguates placeholder buckets.
    if !tokens.iter().flatten().any(|value| *value > 0) { tokens = [None; 4]; }
    let request = usage.get("request_id").and_then(Value::as_str).filter(|id| !id.trim().is_empty());
    let message_id = message.get("id").and_then(Value::as_str).filter(|id| !id.trim().is_empty());
    let native_session = row.get("sessionId").and_then(Value::as_str).filter(|id| history::valid_native_id(id))
        .or(source.native_id.as_deref());
    if number("credits").is_none() && tokens.iter().all(Option::is_none)
        && request.is_none() && (message_id.is_none() || native_session.is_none()) { return; }
    let (id, request_count) = if let Some(request) = request { (format!("request:{request}"), Some(1)) }
        // Message counters are not assumed globally unique across sessions.
        else if let (Some(id), Some(native_session)) = (message_id, native_session) { (format!("message:{native_session}:{id}"), Some(1)) }
        else {
            let identity = row.get("uuid").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| format!("line-{line}"));
            (format!("{}:{identity}", source.key()), None)
        };
    let observed = seen.entry(id.clone()).or_insert_with(|| {
        let index = session.usage.len();
        session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None, request_count, id, model, timestamp: time,
            input: None, output: None, cache_read: None, cache_write: None, input_includes_cache: false, attributions: Vec::new() });
        UsageObservation { index, credits: None, original: None, billable: None }
    });
    // Each field is an independent observation, including metadata arriving
    // before Credits. Missing/null fields never erase earlier known values;
    // explicit zero/false remain updates. Main and subagents share this map.
    observed.credits = number("credits").or(observed.credits);
    observed.original = number("original_credits").or(observed.original);
    observed.billable = usage.get("billable").and_then(Value::as_bool).or(observed.billable);
    let event = &mut session.usage[observed.index];
    if !event.attributions.iter().any(|item| item == &attribution) { event.attributions.push(attribution); }
    event.native_usage = observed.credits.map(|value| NativeUsage {
        unit: "credits".into(), value, original_value: observed.original, billable: observed.billable,
    });
    event.input = tokens[0].or(event.input); event.output = tokens[1].or(event.output);
    event.cache_read = tokens[2].or(event.cache_read); event.cache_write = tokens[3].or(event.cache_write);
}

fn qoder_agent_name(row: &Value) -> Option<String> {
    for key in ["agentName", "subagentName"] {
        if let Some(name) = row.get(key).and_then(Value::as_str).map(str::trim).filter(|name| !name.is_empty()) {
            return Some(name.chars().take(256).collect());
        }
    }
    None
}

fn distinct_session_id(row: &Value, parent: Option<&str>) -> Option<String> {
    let id = row.get("sessionId").and_then(Value::as_str).filter(|id| history::valid_native_id(id))?;
    if parent == Some(id) { return None; }
    Some(id.to_owned())
}

fn wire_key(path: &Path) -> String {
    path.file_name().and_then(|name| name.to_str()).filter(|name| !name.is_empty() && name.len() <= 512).unwrap_or("child").to_owned()
}

fn claim_child_key(used: &mut HashSet<String>, native: Option<String>, fallback: String) -> String {
    let preferred = native.filter(|key| !key.is_empty() && key.len() <= 512).unwrap_or_else(|| fallback.clone());
    if used.insert(preferred.clone()) { return preferred; }
    if used.insert(fallback.clone()) { return fallback; }
    let mut n = 2u32;
    loop {
        let key = format!("{fallback}#{n}");
        if used.insert(key.clone()) { return key; }
        n += 1;
    }
}

fn push_child_message(messages: &mut Vec<HistoryMessage>, id: String, role: &str, text: String, time: Option<i64>) {
    if text.trim().is_empty() { return; }
    messages.push(HistoryMessage {
        id, role: role.to_owned(), text, timestamp: time,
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
                if item.name.is_none() { item.name = name.map(str::to_owned); }
            }
        }
        let mut kept = Vec::new();
        for item in event.attributions.drain(..) {
            if !kept.iter().any(|other: &UsageAttribution| other == &item) { kept.push(item); }
        }
        event.attributions = kept;
    }
}

pub fn parse(source: &HistorySource, cancelled: &dyn Fn() -> bool) -> Result<ParsedSession, String> {
    history::check_source_path(&source.path)?;
    let mut session = ParsedSession::new();
    session.native_id = source.path.file_stem().and_then(|stem| stem.to_str()).filter(|stem| session_stem(stem)).map(str::to_owned);
    let mut seen = HashMap::new();
    let mut transcript = transcript::Transcript::default();
    let mut title = None;
    let mut recognized = false;
    let partial = history::read_jsonl_controlled(source, cancelled, |line, row| {
        let kind = row.get("type").and_then(Value::as_str).unwrap_or_default();
        if !transcript::valid_row(&row) { session.partial = true; return; }
        recognized = true;
        transcript.record(&row, line);
        let time = row.get("timestamp").and_then(history::timestamp);
        match kind {
            "runtime-config" => { session.model = row.get("model").and_then(Value::as_str).map(str::to_owned); recognized = true; }
            "ai-title" => { title = row.get("aiTitle").and_then(Value::as_str).filter(|title| !title.trim().is_empty()).map(|title| title.chars().take(96).collect::<String>()); recognized = true; }
            "user" | "assistant" => {
                recognized = true;
                let model = row.pointer("/message/model").and_then(Value::as_str).map(str::to_owned).or_else(|| session.model.clone());
                if model.is_some() { session.model = model.clone(); }
                if let Some(cwd) = row.get("cwd").and_then(Value::as_str) { session.cwd = Some(cwd.into()); }
                if let Some(time) = time {
                    session.started_at = Some(session.started_at.map_or(time, |old| old.min(time)));
                    session.updated_at = Some(session.updated_at.map_or(time, |old| old.max(time)));
                }
                if kind == "assistant" {
                    record_usage(&mut session, &mut seen, &row, source, line, time, model, UsageAttribution {
                        kind: AgentKind::Main, name: qoder_agent_name(&row), session_key: None,
                    });
                }
            }
            _ => {}
        }
    })?;
    session.partial |= partial;
    if !recognized { return Err("未识别到 Qoder CN 会话记录".into()); }
    transcript.append(&mut session, cancelled)?;
    if let Some(title) = title { session.title = title; }
    let mut used_keys = HashSet::new();
    let wires = match subagents(&source.path, cancelled) {
        Ok(wires) => wires,
        Err(error) if cancelled() || scan_cancelled(&error) => return Err(error),
        Err(_) => {
            session.partial = true;
            let key = claim_child_key(&mut used_keys, None, "child".into());
            session.children.push(ChildSession { key, name: None, messages: Vec::new(), readable: false, children: Vec::new() });
            Vec::new()
        }
    };
    for wire in wires {
        if history::check_source_path(&wire.path).is_err() {
            session.partial = true;
            let key = claim_child_key(&mut used_keys, None, wire_key(&wire.path));
            session.children.push(ChildSession { key, name: None, messages: Vec::new(), readable: false, children: Vec::new() });
            continue;
        }
        let path_key = wire_key(&wire.path);
        if wire.fingerprint_error.is_some() {
            session.partial = true;
            let key = claim_child_key(&mut used_keys, None, path_key);
            session.children.push(ChildSession { key, name: None, messages: Vec::new(), readable: false, children: Vec::new() });
            continue;
        }
        let mut messages = Vec::new();
        let mut native_key = None;
        let mut native_name = None;
        let parent_id = session.native_id.clone();
        let read = history::read_jsonl_controlled(&wire, cancelled, |line, row| {
            if !transcript::valid_row(&row) { session.partial = true; return; }
            if native_key.is_none() { native_key = distinct_session_id(&row, parent_id.as_deref()); }
            if native_name.is_none() { native_name = qoder_agent_name(&row); }
            let kind = row.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(kind, "user" | "assistant") && !["isMeta", "isSidechain", "isCompactSummary"].iter().any(|key| row.get(*key).and_then(Value::as_bool) == Some(true)) {
                let id = row.get("uuid").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| format!("line-{line}"));
                push_child_message(&mut messages, id, kind, row.pointer("/message/content").map(text).unwrap_or_default(), row.get("timestamp").and_then(history::timestamp));
            }
            if kind != "assistant" { return; }
            let time = row.get("timestamp").and_then(history::timestamp);
            let model = row.pointer("/message/model").and_then(Value::as_str).map(str::to_owned);
            record_usage(&mut session, &mut seen, &row, &wire, line, time, model, UsageAttribution {
                kind: AgentKind::Subagent, name: native_name.clone(), session_key: Some(path_key.clone()),
            });
        });
        match read {
            Ok(partial) => {
                session.partial |= partial;
                let key = claim_child_key(&mut used_keys, native_key.clone(), path_key.clone());
                retarget_child(&mut session, &path_key, &key, native_name.as_deref());
                session.children.push(ChildSession { key, name: native_name, messages, readable: true, children: Vec::new() });
            }
            Err(error) => {
                if cancelled() || scan_cancelled(&error) {
                    return Err(error);
                }
                session.partial = true;
                let key = claim_child_key(&mut used_keys, None, path_key);
                session.children.push(ChildSession { key, name: None, messages: Vec::new(), readable: false, children: Vec::new() });
            }
        }
    }
    if let Some(time) = session.usage.iter().filter_map(|event| event.timestamp).max() {
        session.updated_at = Some(session.updated_at.map_or(time, |old| old.max(time)));
    }
    if session.messages.is_empty() && session.usage.is_empty() {
        return Err(if recognized && !session.partial { history::EMPTY_SESSION } else { "未识别到 Qoder CN 会话记录" }.into());
    }
    session.finish(source)
}

