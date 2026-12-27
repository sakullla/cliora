//! dsh session logs: append-only JSONL under
//! `~/.dsh/sessions/<workspace>/session-<uuid>/session.v4.jsonl.zstd` where
//! every appended record is compressed as its own zstd frame, so a finalized
//! log is a stream of concatenated frames.
//!
//! Layout implemented from the first real machine sample (0.2.x line, header
//! version 4):
//! - row 0: `{"type":"session","version":4,"id","createdAt","cwd",...}`
//! - every later row is an event envelope `{"type","seq","time","data"}`
//! - conversation rides on `user/message` / `assistant/message` rows and
//!   usage rides on the assistant payload itself (there is no separate usage
//!   record); `session/title` rows carry the display title and
//!   `agent/inbox/spliced` mirrors inbox mutations, folded only for messages
//!   the canonical rows lack (both share the same message ids)
//!
//! Unknown event types are skipped. A header version outside the sampled
//! family, a broken or torn frame stream or a missing header row rejects the
//! whole session file: the parser is read-only and never rewrites the log.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use serde_json::Value;

use crate::history::usage::{self, RequestUsage};
use crate::history::{
    check_cancelled, discover_jsonl_controlled, text_content, timestamp, valid_native_id,
    HistoryMessageKind, HistorySource, ParsedSession, UsageEvent,
};

const ZSTD_MAGIC: [u8; 4] = [0x28, 0xb5, 0x2f, 0xfd];
const KNOWN_VERSIONS: [u64; 1] = [4];

fn session_file(path: &Path) -> bool {
    let name = path.file_name().and_then(|value| value.to_str()).unwrap_or("");
    if !name.ends_with(".jsonl.zstd") {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut header = [0u8; 4];
    file.read_exact(&mut header).is_ok() && header == ZSTD_MAGIC
}

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    let root = crate::accounts::selection::history_root("deepseek", || super::dsh_home(home));
    // The sessions tree nests by workspace and session id, so discovery sniffs
    // the zstd magic instead of trusting a fixed depth or exact file name.
    let mut sources = discover_jsonl_controlled(&root.join("sessions"), session_file, cancelled)?;
    // Rebuild old indexes whose turn/step IDs collided across sessions.
    for source in &mut sources {
        source.fingerprint = format!("deepseek-session-v2|{}", source.fingerprint);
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
    check_cancelled(cancelled)?;
    let file = fs::File::open(&source.path).map_err(|error| error.to_string())?;
    let decoder = zstd::stream::read::Decoder::new(file)
        .map_err(|_| "dsh 会话文件不是有效的 zstd 帧流；原文件未更改".to_string())?;
    let mut reader = BufReader::with_capacity(256 * 1024, decoder);
    let mut session = ParsedSession::new();
    let mut events = BTreeMap::<String, RequestUsage>::new();
    let mut seen = HashSet::<String>::new();
    let mut header = false;
    let mut partial = false;
    let mut line = Vec::new();
    let mut next_index = 0usize;
    let mut total = 0u64;
    loop {
        check_cancelled(cancelled)?;
        line.clear();
        let count = reader.by_ref().take(256 * 1024 * 1024 + 1).read_until(b'\n', &mut line)
            .map_err(|_| "dsh 会话文件不是有效的 zstd 帧流；原文件未更改".to_string())?;
        if count == 0 { break; }
        total += count as u64;
        if count > 256 * 1024 * 1024 || total > 8 * 1024 * 1024 * 1024 {
            return Err("dsh 会话解压内容超过读取上限；原索引保留".into());
        }
        let index = next_index;
        next_index += 1;
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(row) = serde_json::from_slice::<Value>(&line) else {
            partial = true;
            continue;
        };
        let kind = row.get("type").and_then(Value::as_str).unwrap_or("");
        if !header {
            if kind != "session" {
                return Err(
                    "dsh 会话日志缺少 session 头行，不是已验证的会话格式；原文件未更改".into(),
                );
            }
            let version = row.get("version").and_then(Value::as_u64);
            if !version.is_some_and(|value| KNOWN_VERSIONS.contains(&value)) {
                return Err(format!(
                    "dsh 会话日志版本 {version:?} 不在已验证的 0.2.x 样本族内；原文件未更改"
                ));
            }
            header = true;
            if let Some(id) = row.get("id").and_then(Value::as_str) {
                if valid_native_id(id) {
                    session.native_id = Some(id.to_owned());
                }
            }
            session.started_at = row.get("createdAt").and_then(timestamp);
            session.cwd = row.get("cwd").and_then(Value::as_str).map(str::to_owned);
        }
        let time = row.get("time").and_then(timestamp);
        if time.is_some_and(|value| session.updated_at.is_none_or(|current| value > current)) {
            session.updated_at = time;
        }
        match kind {
            "session/title" => {
                if let Some(title) = row.pointer("/data/title").and_then(Value::as_str) {
                    if !title.trim().is_empty() {
                        session.title = title.to_owned();
                    }
                }
            }
            "user/message" => {
                fold_message(row.get("data").unwrap_or(&Value::Null), index, time, &mut session, &mut seen);
            }
            "assistant/message" => {
                let data = row.get("data").unwrap_or(&Value::Null);
                if let Some(message) = data.get("message") {
                    fold_message(message, index, time, &mut session, &mut seen);
                }
                fold_usage(data, index, time, &mut session, &mut events);
            }
            "agent/inbox/spliced" => {
                if let Some(inserted) = row.pointer("/data/inserted").and_then(Value::as_array) {
                    for item in inserted {
                        fold_message(item, index, time, &mut session, &mut seen);
                    }
                }
            }
            "request/context" if session.model.is_none() => {
                session.model = row
                    .pointer("/data/model")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
            _ => {}
        }
    }
    if !header {
        return Err("dsh 会话日志缺少 session 头行，不是已验证的会话格式；原文件未更改".into());
    }
    session.partial |= partial;
    let scope = session.native_id.clone().unwrap_or_else(|| source.key());
    session.usage = events
        .into_iter()
        .map(|(id, event)| UsageEvent { native_cost_usd: None, native_usage: None,
            request_count: Some(1),
            id: format!("deepseek:{scope}:{id}"),
            model: event.model,
            timestamp: event.timestamp,
            input: Some(event.counts.input),
            output: Some(event.counts.output),
            cache_read: Some(event.counts.read),
            cache_write: Some(event.counts.write),
            // TokenUsage semantics: inputTokens excludes cached input, so the
            // four buckets stay disjoint (billed input = input + cacheRead +
            // cacheWrite; reasoning tokens are already inside outputTokens).
            input_includes_cache: false, attributions: Vec::new(),
        })
        .collect();
    session.finish(source)
}

fn message_kind(item: &Value) -> HistoryMessageKind {
    match item.pointer("/source/kind").and_then(Value::as_str) {
        Some("runtime-context") => HistoryMessageKind::EnvironmentContext,
        Some("skill-catalog") => HistoryMessageKind::ProjectContext,
        _ => HistoryMessageKind::Conversation,
    }
}

/// Canonical `user/message` rows and `agent/inbox/spliced` mirrors share the
/// same message ids, so the first sighting of an id wins and replays never
/// duplicate a message.
fn fold_message(
    item: &Value,
    index: usize,
    time: Option<i64>,
    session: &mut ParsedSession,
    seen: &mut HashSet<String>,
) {
    let role = item.get("role").and_then(Value::as_str).unwrap_or("");
    if role != "user" && role != "assistant" {
        return;
    }
    let body = item.get("content").map(text_content).unwrap_or_default();
    if body.trim().is_empty() {
        return;
    }
    let id = item
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("line-{index}"));
    if !seen.insert(id.clone()) {
        return;
    }
    let kind = message_kind(item);
    session.add_classified_message(id, role, body, time, kind);
    if session.model.is_none() {
        session.model = item
            .pointer("/source/model")
            .and_then(Value::as_str)
            .map(str::to_owned);
    }
}

/// "There is no separate usage record": usage rides on the assistant message
/// payload itself. Turn/step identify the request; replayed rows for one
/// request keep the largest snapshot instead of double counting.
fn fold_usage(
    data: &Value,
    index: usize,
    time: Option<i64>,
    session: &mut ParsedSession,
    events: &mut BTreeMap<String, RequestUsage>,
) {
    let Some(usage_value) = data.get("usage") else {
        return;
    };
    let Some(counts) = usage::from_optional(
        usage::field(usage_value, "inputTokens"),
        usage::field(usage_value, "outputTokens"),
        usage::field(usage_value, "cacheReadTokens"),
        usage::field(usage_value, "cacheWriteTokens"),
    ) else {
        return;
    };
    if !usage::active(counts) {
        return;
    }
    let key = match (
        data.get("turn").and_then(Value::as_u64),
        data.get("step").and_then(Value::as_u64),
    ) {
        (Some(turn), Some(step)) => format!("{turn}:{step}"),
        _ => format!("line-{index}"),
    };
    usage::keep_largest_output(
        events,
        key,
        RequestUsage {
            native_cost_usd: None,
            counts,
            model: data.pointer("/message/source/model")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or_else(|| session.model.clone()),
            timestamp: time,
        },
    );
}

