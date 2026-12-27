//! Kiro CLI session sources: legacy `sessions/cli/<uuid>.jsonl`, V2
//! `<data-root>/<workspace>/sess_<id>/messages.jsonl` and V3
//! `<data-root>/sessions/<workspace-hash>/sess_<id>/messages.jsonl`
//! (recursive discovery covers both current layouts unchanged).
//!
//! [RE] Evidence class: the legacy and V2 layouts come from community
//! reverse engineering (agentsview kiro.go, threadle) cross-checked with AWS
//! Builder blog material; the V3 shapes below were read off a real local
//! install (kiro-cli 2.34.2, `chat.agentEngine: v3`; 01-exploration.md §2)
//! and are recorded as observed evidence. Per the [RE] policy an unknown row
//! kind or malformed shape degrades to `partial` and is never guessed;
//! compatibility is declared only for the shapes recorded here.
//!
//! * Legacy sessions live in `<root>/sessions/cli/<uuid>.jsonl` with a sibling
//!   `<uuid>.json` metadata file `{session_id, cwd, title, created_at,
//!   updated_at}`; rows are `{kind, data}` with kind ∈ Prompt |
//!   AssistantMessage | ToolResults and content blocks text | toolUse |
//!   toolResult. Only text blocks are conversation turns.
//! * Current sessions (V2 and V3) hold `messages.jsonl` plus a sibling
//!   `session.json` `{title, createdAt, lastModifiedAt, workspacePaths,
//!   modelId}`; rows are `{id, payload, timestamp}` with payload types user |
//!   assistant | tool_call | tool_result | session_metadata | usage_summary
//!   plus the structural kinds below. The assistant model rides in
//!   `reasoningModelId`; `session.json.modelId` is only the fallback when no
//!   row ever carried one.
//! * V3 `session_metadata` rows `{key, value, executionId}` with key
//!   `contextUsage` carry `value.usagePercentage`, the context occupancy
//!   percent of the session; it is emitted as a native usage event with unit
//!   `context-usage-percent` (never converted to tokens or money). No token
//!   field exists in any format, so no token usage is ever produced. Other
//!   `session_metadata` keys have no recorded shape.
//! * V3 `usage_summary` rows `{promptTurnSummaries: [{unit, unitPlural,
//!   usage, usedTools}], elapsedTime, status, ...}` carry per-turn native
//!   credit consumption; each entry with a usable `unit`/`usage` becomes a
//!   native usage event (aggregate, request count unknown). No token or
//!   monetary field exists in any format.
//! * V3 structural/metadata rows that never enter the conversation timeline
//!   and are ignored as known shapes: `agent_note` (internal session-context
//!   snapshot), `turn_start`, `turn_end`, `session_start` (system prompt),
//!   `session_event`, `steering_inclusion`, `pending_interaction`,
//!   `interaction_resolved`.
//! * `.history` and `.snapshots` directories are internal rollups, never
//!   session sources. The V3 snapshot rollup is a dotless `snapshots/`
//!   directory of hash-named subdirectories holding file snapshots and a
//!   `.hash` marker; observed shapes contain no `messages.jsonl`, so they
//!   never become session sources.
//! * `data.sqlite3` (`conversations_v2`) is a persistent archive; its table
//!   shape (key/conversation_id/value/created_at/updated_at) was read off a
//!   real Windows install, but that install holds zero rows, so the `value`
//!   payload shape has no evidence. It is deliberately NOT indexed (known
//!   limitation recorded in the adapter descriptor; never guessed).

use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::history::{
    check_cancelled, discover_jsonl_controlled, read_jsonl_controlled,
    source_fingerprint_controlled, text_content, timestamp, valid_native_id, HistorySource,
    NativeUsage, ParsedSession, UsageEvent,
};

/// Parser/fingerprint version: existing indexes are rebuilt once per parser
/// change even when the native files themselves have not changed. v2 adds the
/// V3 `session_metadata` row kind (contextUsage native usage) and the
/// `session.json.modelId` fallback.
const FINGERPRINT_PREFIX: &str = "kiro-session-v2";

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    // Both formats hang off one data root (see `data_root` in the adapter
    // module for the Windows candidate resolution).
    let root = crate::accounts::selection::history_root("kiro", || super::data_root(home));
    let mut sources = discover_jsonl_controlled(
        &root.join("sessions").join("cli"),
        |path| {
            path.extension().is_some_and(|value| value == "jsonl")
                && path
                    .file_stem()
                    .and_then(|value| value.to_str())
                    .is_some_and(legacy_session_stem)
                && !inside_excluded_directory(path)
        },
        cancelled,
    )?;
    sources.extend(discover_jsonl_controlled(
        &root,
        |path| {
            path.file_name().and_then(|value| value.to_str()) == Some("messages.jsonl")
                && path
                    .parent()
                    .and_then(|parent| parent.file_name())
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("sess_"))
                && !inside_excluded_directory(path)
        },
        cancelled,
    )?);
    annotate(&mut sources, cancelled)?;
    Ok(sources)
}

/// Internal rollup directories that never hold session sources.
fn inside_excluded_directory(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component.as_os_str().to_str(),
            Some(".history") | Some(".snapshots")
        )
    })
}

/// Legacy session files are named `<uuid>.jsonl` (36 chars, hyphens at
/// 8/13/18/23); the charset check alone would also accept free-form names.
fn legacy_session_stem(name: &str) -> bool {
    const UUID_SHAPE: [usize; 4] = [8, 13, 18, 23];
    name.len() == 36
        && UUID_SHAPE.iter().all(|at| name.as_bytes()[*at] == b'-')
        && valid_native_id(name)
}

/// Fold the sibling metadata file into the fingerprint so a metadata change
/// (title/cwd/timestamps) reindexes the session, and attach the native id
/// (legacy metadata `session_id`, otherwise the file or `sess_<id>` identity).
fn annotate(sources: &mut [HistorySource], cancelled: &dyn Fn() -> bool) -> Result<(), String> {
    for source in sources.iter_mut() {
        check_cancelled(cancelled)?;
        source.native_id = native_id_of(&source.path);
        let mut parts = vec![source.fingerprint.clone()];
        let mut error = source.fingerprint_error.take();
        if let Some(metadata) = metadata_path(&source.path).filter(|path| path.is_file()) {
            match source_fingerprint_controlled(&metadata, cancelled) {
                Ok(stamp) => parts.push(stamp),
                Err(message) => error = Some(message),
            }
        }
        if let Some(message) = error {
            source.fingerprint = String::new();
            source.fingerprint_error = Some(message);
        } else {
            source.fingerprint = format!("{FINGERPRINT_PREFIX}|{}", parts.join("|"));
        }
    }
    Ok(())
}

/// Sibling metadata of one session log: `sess_<id>/session.json` for the
/// current format, `<uuid>.json` for the legacy format.
fn metadata_path(log: &Path) -> Option<PathBuf> {
    if is_current_log(log) {
        return log.parent().map(|parent| parent.join("session.json"));
    }
    let stem = log.file_stem()?.to_str()?;
    log.parent().map(|parent| parent.join(format!("{stem}.json")))
}

fn is_current_log(log: &Path) -> bool {
    log.file_name().and_then(|name| name.to_str()) == Some("messages.jsonl")
}

/// Native session identity: the `sess_<id>` directory for the current format,
/// the uuid file stem for the legacy format (the metadata `session_id`
/// refines the legacy id at parse time when present).
fn native_id_of(log: &Path) -> Option<String> {
    let candidate = if is_current_log(log) {
        log.parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
        } else {
            log.file_stem().and_then(|stem| stem.to_str())
    }?;
    valid_native_id(candidate).then(|| candidate.to_owned())
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    if is_current_log(&source.path) {
        parse_current(source, cancelled)
    } else {
        parse_legacy(source, cancelled)
    }
}

/// Conversation text of one row payload: content blocks keep only text
/// blocks; toolUse/toolResult blocks never enter the transcript.
fn block_text(data: &Value) -> String {
    if let Some(text) = data.as_str() {
        return text.to_owned();
    }
    data.get("content").map(text_content).unwrap_or_default()
}

/// `None` when no sibling metadata file exists (older sessions wrote none);
/// `Some(None)` when a file is present but unreadable or malformed, which
/// degrades the session to partial instead of being guessed.
fn read_metadata(log: &Path) -> Option<Option<Value>> {
    let path = metadata_path(log)?;
    if !path.is_file() {
        return None;
    }
    Some(
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok()),
    )
}

fn parse_legacy(source: &HistorySource, cancelled: &dyn Fn() -> bool) -> Result<ParsedSession, String> {
    check_cancelled(cancelled)?;
    let mut session = ParsedSession::new();
    match read_metadata(&source.path) {
        Some(Some(meta)) => {
            if let Some(id) = meta
                .get("session_id")
                .and_then(Value::as_str)
                .filter(|id| valid_native_id(id))
            {
                session.native_id = Some(id.to_owned());
            }
            if let Some(title) = meta
                .get("title")
                .and_then(Value::as_str)
                .filter(|title| !title.trim().is_empty())
            {
                session.title = title.chars().take(96).collect();
            }
            if let Some(cwd) = meta
                .get("cwd")
                .and_then(Value::as_str)
                .filter(|cwd| !cwd.trim().is_empty())
            {
                session.cwd = Some(cwd.to_owned());
            }
            session.started_at = meta.get("created_at").and_then(timestamp);
            session.updated_at = meta.get("updated_at").and_then(timestamp);
        }
        Some(None) => session.partial = true,
        None => {}
    }
    if session.native_id.is_none() {
        session.native_id = native_id_of(&source.path);
    }
    let partial = read_jsonl_controlled(source, cancelled, |line, row| {
        let kind = row.get("kind").and_then(Value::as_str).unwrap_or("");
        let data = row.get("data").unwrap_or(&Value::Null);
        match kind {
            "Prompt" => session.add_message(
                format!("line-{line}"),
                "user",
                block_text(data),
                None,
            ),
            "AssistantMessage" => session.add_message(
                format!("line-{line}"),
                "assistant",
                block_text(data),
                None,
            ),
            // Tool results never carry conversation turns.
            "ToolResults" => {}
            // Unknown kinds are future/native shapes without [RE] evidence.
            _ => session.partial = true,
        }
    })?;
    session.partial |= partial;
    check_cancelled(cancelled)?;
    session.finish(source)
}

fn parse_current(source: &HistorySource, cancelled: &dyn Fn() -> bool) -> Result<ParsedSession, String> {
    check_cancelled(cancelled)?;
    let mut session = ParsedSession::new();
    session.native_id = native_id_of(&source.path);
    match read_metadata(&source.path) {
        Some(Some(meta)) => {
            if let Some(title) = meta
                .get("title")
                .and_then(Value::as_str)
                .filter(|title| !title.trim().is_empty())
            {
                session.title = title.chars().take(96).collect();
            }
            if let Some(cwd) = meta
                .get("workspacePaths")
                .and_then(Value::as_array)
                .and_then(|paths| paths.first())
                .and_then(Value::as_str)
                .filter(|cwd| !cwd.trim().is_empty())
            {
                session.cwd = Some(cwd.to_owned());
            }
            session.started_at = meta.get("createdAt").and_then(timestamp);
            session.updated_at = meta.get("lastModifiedAt").and_then(timestamp);
            // Fallback only: a later `reasoningModelId` row overwrites it.
            if session.model.is_none() {
                if let Some(model) = meta
                    .get("modelId")
                    .and_then(Value::as_str)
                    .filter(|model| !model.trim().is_empty())
                {
                    session.model = Some(model.to_owned());
                }
            }
        }
        Some(None) => session.partial = true,
        None => {}
    }
    let partial = read_jsonl_controlled(source, cancelled, |line, row| {
        let time = row.get("timestamp").and_then(timestamp);
        let Some(payload) = row.get("payload") else {
            session.partial = true;
            return;
        };
        let kind = payload.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "user" => session.add_message(
                format!("line-{line}"),
                "user",
                block_text(payload),
                time,
            ),
            "assistant" => {
                if let Some(model) = payload
                    .get("reasoningModelId")
                    .and_then(Value::as_str)
                    .filter(|model| !model.is_empty())
                {
                    session.model = Some(model.to_owned());
                }
                session.add_message(
                    format!("line-{line}"),
                    "assistant",
                    block_text(payload),
                    time,
                )
            }
            // Tool traffic never carries conversation turns.
            "tool_call" | "tool_result" => {}
            // V3 structural rows: internal snapshots, turn/session
            // boundaries, system prompts and approval bookkeeping. Known
            // shapes that never enter the conversation timeline.
            "agent_note" | "turn_start" | "turn_end" | "session_start"
            | "session_event" | "steering_inclusion" | "pending_interaction"
            | "interaction_resolved" => {}
            // V3 session-level metadata; only the contextUsage shape is
            // recorded (see the module header for its evidence class).
            "session_metadata" => match payload.get("key").and_then(Value::as_str) {
                Some("contextUsage") => match payload
                    .get("value")
                    .and_then(|value| value.get("usagePercentage"))
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite() && *value >= 0.0)
                {
                    Some(percent) => {
                        // Row ids are session-scoped counters, never assumed
                        // globally unique across sessions.
                        let scope = session
                            .native_id
                            .clone()
                            .unwrap_or_else(|| source.key());
                        let row_id = row
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|id| valid_native_id(id))
                            .map(str::to_owned)
                            .unwrap_or_else(|| format!("line-{line}"));
                        session.usage.push(UsageEvent {
                            native_cost_usd: None,
                            native_usage: Some(NativeUsage {
                                unit: "context-usage-percent".into(),
                                value: percent,
                                original_value: None,
                                billable: None,
                            }),
                            request_count: None,
                            id: format!("context:{scope}:{row_id}"),
                            model: None,
                            timestamp: time,
                            input: None,
                            output: None,
                            cache_read: None,
                            cache_write: None,
                            input_includes_cache: false,
                            attributions: Vec::new(),
                        });
                    }
                    // A contextUsage row without a finite percentage is a new
                    // native shape; never guessed.
                    None => session.partial = true,
                },
                // Other metadata keys have no recorded shape.
                _ => session.partial = true,
            },
            // V3 per-turn native credit consumption; an aggregate summary, so
            // the request count stays unknown. Each entry needs a usable
            // native `unit` and finite non-negative `usage`; anything else is
            // a new native shape and is never guessed.
            "usage_summary" => match payload.get("promptTurnSummaries") {
                Some(Value::Array(summaries)) => {
                    for (index, entry) in summaries.iter().enumerate() {
                        let unit = entry.get("unit").and_then(Value::as_str);
                        let value = entry
                            .get("usage")
                            .and_then(Value::as_f64)
                            .filter(|value| value.is_finite() && *value >= 0.0);
                        match (unit.filter(|unit| !unit.trim().is_empty()), value) {
                            (Some(unit), Some(value)) => {
                                // Row ids are session-scoped counters, never
                                // assumed globally unique across sessions.
                                let scope = session
                                    .native_id
                                    .clone()
                                    .unwrap_or_else(|| source.key());
                                let row_id = row
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .filter(|id| valid_native_id(id))
                                    .map(str::to_owned)
                                    .unwrap_or_else(|| format!("line-{line}"));
                                session.usage.push(UsageEvent {
                                    native_cost_usd: None,
                                    native_usage: Some(NativeUsage {
                                        unit: unit.to_owned(),
                                        value,
                                        original_value: None,
                                        billable: None,
                                    }),
                                    request_count: None,
                                    id: format!("usage:{scope}:{row_id}-{index}"),
                                    model: None,
                                    timestamp: time,
                                    input: None,
                                    output: None,
                                    cache_read: None,
                                    cache_write: None,
                                    input_includes_cache: false,
                                    attributions: Vec::new(),
                                });
                            }
                            _ => session.partial = true,
                        }
                    }
                }
                _ => session.partial = true,
            },
            // Unknown payload types are future/native shapes without [RE]
            // evidence.
            _ => session.partial = true,
        }
    })?;
    session.partial |= partial;
    check_cancelled(cancelled)?;
    session.finish(source)
}

