//! Command Code session sources: `~/.commandcode/projects/<slug>/<uuid>.jsonl`.
//!
//! Evidence: Command Code 1.73.4 installed locally (npm `command-code`); four
//! real sessions sampled read-only (19/199/586/490 rows) plus the CLI bundle's
//! own session IO (`sessionSidecarPaths`, `isSessionTranscriptFileName`,
//! `loadV3SessionInfo`). Files are append-only JSONL: the first row is the
//! header `{type:"session",version:3,id,timestamp,cwd}` and every later row is
//! `{type:"message",id,parentId,timestamp,message:{role,content[],meta},
//! usage?,model?,effort?}`.
//!
//! ## Usage semantics (the CodeBuddy question, answered for this format)
//!
//! Unlike CodeBuddy (where the tool loop's intermediate calls log usage on
//! `function_call` rows), Command Code expresses the tool loop as alternating
//! message rows: one assistant row per billed API call (which may batch
//! several parallel `tool_use` blocks) followed by one user row aggregating
//! the `tool_result` blocks. The per-call usage object
//! `{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd}`
//! sits on the assistant row only:
//!
//! * **every billed call carries usage on its message row** — 644/644
//!   assistant rows across the four sampled real sessions carry usage, and no
//!   other row type ever does; there is no separate intermediate-call row
//!   class to hunt for;
//! * the format has **no aggregate signal** (no turn-metrics row; the
//!   `<id>.meta.json` sidecar holds model/traceIds/title only), so the
//!   reconciliation substitute is the context chain: a billed call's charged
//!   context `input + cacheRead + cacheWrite + output` must cover the previous
//!   call's context for a complete record — 97/98 consecutive pairs in the
//!   199-row session are monotonic (the single dip is consistent with a
//!   compaction/truncation event), matching a complete per-message record;
//! * `inputTokens` **excludes** cache read/write (the cache columns are
//!   explicit siblings), so every event records `input_includes_cache=false`;
//! * `costUsd` is the per-call provider cost. The shared `UsageEvent`
//!   contract has no cost channel, so cost is verified in the module tests
//!   and deliberately not surfaced into the usage pipeline.
//!
//! Titles come from the `<id>.meta.json` sidecar (`title` field). The source
//! fingerprint covers both the transcript and the sidecar, so a retitled
//! session reindexes; `.checkpoints.jsonl`/`.prompts.jsonl` sidecars never
//! affect displayed content and stay out of the fingerprint.

use std::collections::HashSet;
use std::path::Path;

use serde_json::Value;

use crate::history::usage;
use crate::history::{
    check_cancelled, discover_jsonl_controlled, read_jsonl_controlled,
    source_fingerprint_controlled, text_content, timestamp, valid_native_id, HistorySource,
    ParsedSession, UsageEvent,
};

/// The CLI's own transcript filter (`isSessionTranscriptFileName`): `.jsonl`
/// files that are neither checkpoint nor prompt logs (`.v2.bak` copies never
/// end in `.jsonl`). Project `config.json`/`mcp.json` are not JSONL.
fn session_transcript(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    path.extension().is_some_and(|value| value == "jsonl")
        && !name.contains(".checkpoints.")
        && !name.contains(".prompts.")
}

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    let root = crate::accounts::selection::history_root("command_code", || {
        super::config_root(home).join("projects")
    });
    let mut sources = discover_jsonl_controlled(&root, session_transcript, cancelled)?;
    for source in &mut sources {
        check_cancelled(cancelled)?;
        let mut parts = vec![source.fingerprint.clone()];
        let mut error = source.fingerprint_error.take();
        let sidecar = source.path.with_extension("meta.json");
        if sidecar.is_file() {
            match source_fingerprint_controlled(&sidecar, cancelled) {
                Ok(stamp) => parts.push(stamp),
                Err(message) => error = Some(message),
            }
        }
        if let Some(message) = error {
            source.fingerprint = String::new();
            source.fingerprint_error = Some(message);
        } else {
            source.fingerprint = format!("command-code-session-v2|{}", parts.join("|"));
        }
        if let Some(stem) = source.path.file_stem().and_then(|stem| stem.to_str()) {
            if valid_native_id(stem) {
                source.native_id = Some(stem.to_owned());
            }
        }
        // Title lives in the meta sidecar; a missing sidecar falls back to the
        // transcript-derived title in `finish`.
        if sidecar.is_file() {
            if let Ok(text) = std::fs::read_to_string(&sidecar) {
                if let Ok(meta) = serde_json::from_str::<Value>(&text) {
                    if let Some(title) = meta
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|title| !title.is_empty())
                    {
                        source.native_title = Some(title.chars().take(96).collect());
                    }
                }
            }
        }
    }
    Ok(sources)
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    let mut session = ParsedSession::new();
    let mut records = HashSet::<String>::new();
    let mut header_seen = false;
    let partial = read_jsonl_controlled(source, cancelled, |line, row| {
        match row.get("type").and_then(Value::as_str) {
            Some("session") => {
                if header_seen {
                    return;
                }
                header_seen = true;
                let version = row.get("version").and_then(Value::as_i64);
                if version != Some(3) {
                    session.partial = true;
                    return;
                }
                if let Some(id) = row
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| valid_native_id(id))
                {
                    session.native_id = Some(id.to_owned());
                }
                session.cwd = row
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .filter(|cwd| !cwd.trim().is_empty());
                session.started_at = row.get("timestamp").and_then(timestamp);
            }
            Some("message") => {
                let body = row.get("message").unwrap_or(&Value::Null);
                let role = body.get("role").and_then(Value::as_str).unwrap_or("");
                let time = row.get("timestamp").and_then(timestamp);
                let id = row
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("{}:line-{line}", source.key()));
                // Per-call usage: only assistant rows carry it (verified on
                // the sampled sessions), one billed API call per row.
                let counts = row.get("usage").and_then(usage_counts);
                if let Some(counts) = counts.filter(|counts| usage::active(*counts)) {
                    if records.insert(format!("command-code:usage:{id}")) {
                        let model = row
                            .get("model")
                            .and_then(Value::as_str)
                            .filter(|model| !model.is_empty())
                            .map(str::to_owned);
                        if model.is_some() {
                            session.model.clone_from(&model);
                        }
                        // costUsd has no channel in the shared UsageEvent
                        // contract; see the module docs.
                        session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
                            request_count: Some(1),
                            id: format!("command-code:usage:{id}"),
                            model,
                            timestamp: time,
                            input: Some(counts.input),
                            output: Some(counts.output),
                            cache_read: Some(counts.read),
                            cache_write: Some(counts.write),
                            // Verified semantics: stored input excludes cache.
                            input_includes_cache: false, attributions: Vec::new(),
                        });
                    }
                }
                if role != "user" && role != "assistant" {
                    return;
                }
                let text = body.get("content").map(text_content).unwrap_or_default();
                session.add_message(id, role, text, time);
            }
            _ => {}
        }
    })?;
    session.partial |= partial;
    if !header_seen {
        return Err("Command Code 会话文件缺少 version 3 会话头，格式不识别".into());
    }
    session.finish(source)
}

/// Row-level usage shape `{inputTokens, outputTokens, cacheReadTokens,
/// cacheWriteTokens, costUsd}`; cache read/write are explicit siblings of a
/// cache-exclusive input.
fn usage_counts(value: &Value) -> Option<usage::TokenCounts> {
    if !value.is_object() {
        return None;
    }
    usage::from_optional(
        usage::field(value, "inputTokens"),
        usage::field(value, "outputTokens"),
        usage::field(value, "cacheReadTokens"),
        usage::field(value, "cacheWriteTokens"),
    )
}

