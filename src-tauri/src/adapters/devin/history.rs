//! Devin session sources: the ATIF transcript files under
//! `%APPDATA%\devin\cli\transcripts\<slug>.json`.
//!
//! Evidence: local install 3000.11.3 (structure-only inspection of the real
//! transcripts on this machine, sanitized into
//! `tests/fixtures/history/devin-3000-transcript.json`). The ATIF-v1.7
//! transcript is a single JSON document:
//!
//! * `schema_version` — exact protocol tag `ATIF-v1.7`; any other value fails
//!   the session as a parse error instead of being guessed (ADR-5 keeps
//!   protocol versions exact).
//! * `session_id` — the slug-style native session id, the same id `devin
//!   --resume <id>` accepts.
//! * `agent` — `{name, version, model_name, tool_definitions[], extra}`; the
//!   model metadata comes from `model_name` and the per-step `model_name`.
//! * `steps[]` — `{step_id, timestamp, source, message, extra}` rows;
//!   `source` is `system`, `user` or `agent`, and agent steps additionally
//!   carry `model_name`, `reasoning_content`, `tool_calls[]`,
//!   `observation{results[]}` and `metrics`. System prompts never enter the
//!   indexed transcript.
//! * `final_metrics` — session aggregate counters.
//!
//! Usage events come from the per-agent-step `metrics` and are cross-checked
//! against `final_metrics`. The semantics were determined against all 8 real
//! local 3000.11.3 transcripts (read-only, devin-usage 2026-10-08):
//!
//! * `prompt_tokens` is the FULL step context and INCLUDES `cached_tokens`:
//!   in every file each step N+1's `cached_tokens` equals step N's
//!   `prompt_tokens` minus a small constant (the previous context re-read from
//!   cache), `cached_tokens <= prompt_tokens` holds on every step, and
//!   Σ`prompt_tokens` == `final_metrics.total_prompt_tokens` exactly (8/8). So
//!   events are stored OpenAI-style with `input_includes_cache = true`,
//!   `input = prompt_tokens`, `cache_read = cached_tokens`; the report layer
//!   carves the mutually exclusive buckets out of the inclusive input.
//! * `metrics.extra.cache_creation_input_tokens` (present in 3/8 real files)
//!   is always <= `prompt_tokens - cached_tokens` — the freshly written cache
//!   inside the non-cached portion — and maps to `cache_write`; steps without
//!   it store 0. `final_metrics` carries no creation total, so the write
//!   bucket is pinned only by the per-step invariant.
//! * Each agent step with well-formed metrics is one request
//!   (`request_count = 1`); Σ per session equals the `final_metrics` totals
//!   exactly in all 8 files.
//!
//! The transcript itself has no working directory. `cli/sessions.db` does:
//! `sessions.working_directory` is the cwd for the matching session id. That
//! table is opened read-only and only those two columns are read. Message
//! rows, prompt history, and `credentials.toml` stay unread.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::history::{
    check_cancelled, text_content, timestamp, valid_native_id, HistorySource, ParsedSession,
    UsageEvent, MAX_SOURCES,
};

/// The only verified ATIF protocol tag; protocol versions stay exact.
const SCHEMA_VERSION: &str = "ATIF-v1.7";

pub(crate) fn transcripts_dir(home: &Path) -> PathBuf {
    super::config_root(home).join("cli").join("transcripts")
}

fn sessions_database(transcript: &Path) -> Option<PathBuf> {
    let database = transcript.parent()?.parent()?.join("sessions.db");
    (database.is_file() && !database.is_symlink()).then_some(database)
}

/// Read-only `id` → `working_directory`. Any failure leaves cwd unknown.
fn working_directories(database: &Path) -> HashMap<String, String> {
    let mut found = HashMap::new();
    let Ok(connection) = Connection::open_with_flags(
        database,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return found;
    };
    if connection.busy_timeout(std::time::Duration::from_millis(500)).is_err() {
        return found;
    }
    let Ok(mut statement) = connection.prepare("SELECT id, working_directory FROM sessions") else {
        return found;
    };
    let Ok(rows) = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) else {
        return found;
    };
    for row in rows.flatten() {
        let (id, path) = row;
        let path = path.trim();
        if valid_native_id(&id) && !path.is_empty() {
            found.insert(id, path.to_owned());
        }
    }
    found
}

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    let root = transcripts_dir(home);
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    // read_dir order is filesystem-dependent; sort by path so listings (and
    // their tests) are deterministic on every platform.
    let mut paths = Vec::new();
    for entry in fs::read_dir(&root).map_err(|error| error.to_string())? {
        check_cancelled(cancelled)?;
        let entry = entry.map_err(|error| error.to_string())?;
        paths.push(entry.path());
    }
    paths.sort();
    let directories = root
        .parent()
        .map(|cli| cli.join("sessions.db"))
        .filter(|path| path.is_file() && !path.is_symlink())
        .map(|path| working_directories(&path))
        .unwrap_or_default();
    let mut sources = Vec::new();
    for path in paths {
        check_cancelled(cancelled)?;
        if !path.is_file()
            || path.extension().and_then(|value| value.to_str()) != Some("json")
            || path.is_symlink()
        {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if !valid_native_id(stem) {
            continue;
        }
        // v4 scopes step IDs to the session; v3 added the working directory.
        let directory = directories.get(stem).map(String::as_str).unwrap_or("");
        let fingerprint = crate::history::source_fingerprint_controlled(&path, cancelled)
            .map(|value| format!("devin-transcript-v4|{value}|{directory}"));
        let source = match &fingerprint {
            Ok(_) => HistorySource {
                native_title: None,
                fingerprint: fingerprint.as_ref().unwrap().clone(),
                fingerprint_error: None,
                native_id: Some(stem.to_owned()),
                path,
            },
            Err(error) => HistorySource {
                native_title: None,
                fingerprint: String::new(),
                fingerprint_error: Some(error.clone()),
                native_id: Some(stem.to_owned()),
                path,
            },
        };
        sources.push(source);
        if sources.len() > MAX_SOURCES {
            return Err("Devin 会话源超过 5000 个，本次未删除旧索引".into());
        }
    }
    Ok(sources)
}

/// Emits one UsageEvent per agent step with well-formed metrics.
///
/// Verified semantics (8 real local 3000.11.3 transcripts): `prompt_tokens`
/// is the full step context and includes `cached_tokens`, so the event is
/// stored OpenAI-style (`input_includes_cache = true`) and the report layer
/// derives the exclusive buckets; `metrics.extra.cache_creation_input_tokens`
/// is the freshly written cache inside the non-cached portion and maps to
/// `cache_write`. A malformed or self-inconsistent metrics object (or a
/// cache-creation counter exceeding the fresh portion) degrades the session
/// to partial instead of being guessed.
fn add_usage(session: &mut ParsedSession, id: &str, time: Option<i64>, step: &Value) {
    let Some(metrics) = step.get("metrics") else {
        return;
    };
    let fields = metrics
        .get("prompt_tokens")
        .and_then(Value::as_u64)
        .zip(metrics.get("completion_tokens").and_then(Value::as_u64))
        // ATIF omits zero-valued cached_tokens on uncached calls. Native
        // final_metrics totals confirm these calls still bill prompt/output.
        .zip(match metrics.get("cached_tokens") {
            None => Some(0),
            Some(value) => value.as_u64(),
        });
    let Some(((prompt, completion), cached)) = fields else {
        session.partial = true;
        return;
    };
    let cache_write = metrics
        .get("extra")
        .and_then(|extra| extra.get("cache_creation_input_tokens"));
    let cache_write = match cache_write {
        None => 0,
        Some(value) => match value.as_u64() {
            Some(value) => value,
            None => {
                session.partial = true;
                return;
            }
        },
    };
    if cached > prompt || cache_write > prompt - cached {
        session.partial = true;
        return;
    }
    session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
        request_count: Some(1),
        id: format!("step-{id}"),
        model: step
            .get("model_name")
            .and_then(Value::as_str)
            .filter(|model| !model.is_empty())
            .map(str::to_owned)
            .or_else(|| session.model.clone()),
        timestamp: time,
        input: Some(prompt),
        output: Some(completion),
        cache_read: Some(cached),
        cache_write: Some(cache_write),
        input_includes_cache: true, attributions: Vec::new(),
    });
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
        return Err("Devin transcript 为符号链接，已跳过".into());
    }
    let text = fs::read_to_string(&source.path)
        .map_err(|error| format!("Devin transcript 无法读取：{error}"))?;
    let root: Value =
        serde_json::from_str(&text).map_err(|error| format!("Devin transcript 无法解析：{error}"))?;
    check_cancelled(cancelled)?;
    if root.get("schema_version").and_then(Value::as_str) != Some(SCHEMA_VERSION) {
        return Err(format!(
            "Devin transcript 协议版本不是已验证的 {SCHEMA_VERSION}，拒绝猜测解析"
        ));
    }
    let mut session = ParsedSession::new();
    session.native_id = root
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|id| valid_native_id(id))
        .map(str::to_owned)
        .or_else(|| source.native_id.clone());
    if let Some(model) = root
        .get("agent")
        .and_then(|agent| agent.get("model_name"))
        .and_then(Value::as_str)
        .filter(|model| !model.is_empty())
    {
        session.model = Some(model.to_owned());
    }
    let Some(steps) = root.get("steps").and_then(Value::as_array) else {
        return Err("Devin transcript 缺少 steps 数组".into());
    };
    for step in steps {
        check_cancelled(cancelled)?;
        let Some(step_id) = step.get("step_id") else {
            session.partial = true;
            continue;
        };
        let id = match step_id {
            Value::Number(number) => number.to_string(),
            Value::String(text) => text.clone(),
            _ => {
                session.partial = true;
                continue;
            }
        };
        let time = step.get("timestamp").and_then(timestamp);
        match step.get("source").and_then(Value::as_str) {
            Some("user") => session.add_message(
                format!("step-{id}"),
                "user",
                step.get("message").map(text_content).unwrap_or_default(),
                time,
            ),
            Some("agent") => {
                if let Some(model) = step
                    .get("model_name")
                    .and_then(Value::as_str)
                    .filter(|model| !model.is_empty())
                {
                    session.model = Some(model.to_owned());
                }
                session.add_message(
                    format!("step-{id}"),
                    "assistant",
                    step.get("message").map(text_content).unwrap_or_default(),
                    time,
                );
                add_usage(&mut session, &id, time, step);
            }
            // System prompts (and any unknown source) stay out of the indexed
            // transcript; unknown sources only mark the session partial.
            Some("system") => {}
            _ => session.partial = true,
        }
    }
    check_cancelled(cancelled)?;
    let scope = session.native_id.clone().unwrap_or_else(|| source.key());
    for event in &mut session.usage {
        event.id = format!("devin:{scope}:{}", event.id);
    }
    if let Some(id) = session.native_id.as_deref() {
        if let Some(database) = sessions_database(&source.path) {
            if let Some(directory) = working_directories(&database).get(id) {
                session.cwd = Some(directory.clone());
            }
        }
    }
    session.finish(source)
}

