//! OMP session v3 history: the 256-byte title slot, tree entries, message and
//! `model_usage` accounting, and native `--resume` identity.
//!
//! Native facts checked against oh-my-pi 18.20.2 (`src/session`):
//! `sessions/<project>/<uuid>.jsonl` is a JSONL file whose first line is a
//! fixed-width 256-byte title slot (`type: "title"`, `v: 1`, `title`, optional
//! `source: "auto" | "user"`, `updatedAt`, `pad`) followed by a
//! `type: "session"` header (`version: 3`; v1 has no version and no entry ids)
//! and tree entries with `id`/`parentId`/`activeLeafId`. Assistant messages and
//! standalone `model_usage` entries carry `usage.input/output/cacheRead/
//! cacheWrite` plus a locally priced `cost`. The slot wins over the header
//! title, and an empty slot title clears it instead of falling back.
//!
//! This module only reads. It never rewrites the JSONL body or the title slot,
//! and preserves the native USD cost alongside each deduplicated call.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::history::usage::{self, RequestUsage};
use crate::history::{
    discover_jsonl_controlled, read_jsonl_controlled, text_content, timestamp, valid_native_id,
    HistorySource, ParsedSession, UsageEvent,
};

pub(crate) const AVAILABLE_REASON: &str =
    "可只读索引 OMP session v3 的标题槽与本地用量，并用 --resume 恢复指定会话";

/// Native JSONL is never opened for writing by this module.
#[allow(dead_code)]
const TITLE_SLOT_BYTES: usize = 256;
const SUPPORTED_VERSIONS: std::ops::RangeInclusive<u64> = 1..=3;

pub(crate) fn supported() -> bool {
    true
}

pub(crate) fn facet() -> crate::adapters::Facet {
    crate::adapters::Facet {
        state: "available",
        reason: AVAILABLE_REASON,
    }
}

fn environment() -> BTreeMap<String, String> {
    ["OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR"]
        .iter()
        .filter_map(|name| {
            env::var(name)
                .ok()
                .map(|value| ((*name).to_owned(), value))
        })
        .collect()
}

/// Session root for one explicit environment map. `configuration::resolve_root`
/// owns the default/named Profile rules; OMP stores sessions below that agent
/// directory. Invalid profile or config-dir values stay errors instead of
/// guessing a location.
fn sessions_root_with(
    home: &Path,
    environment: &BTreeMap<String, String>,
) -> Result<PathBuf, String> {
    let config_dir = environment
        .get("PI_CONFIG_DIR")
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from);
    let coding_agent_dir = environment
        .get("PI_CODING_AGENT_DIR")
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from);
    let resolved = super::configuration::resolve_agent_root(
        home,
        environment.get("OMP_PROFILE").map(String::as_str),
        environment.get("PI_PROFILE").map(String::as_str),
        config_dir.as_deref(),
        coding_agent_dir.as_deref(),
    )?;
    Ok(resolved.root.join("sessions"))
}

/// Effective session root: the active account context wins over the environment
/// root, exactly like the configuration editor and MCP/Skills/Agents roots.
fn sessions_root(home: &Path) -> Result<PathBuf, String> {
    let fallback = sessions_root_with(home, &environment())?;
    Ok(crate::accounts::selection::history_root(super::ID, || fallback))
}

pub(crate) fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    let root = sessions_root(home)?;
    let mut sources = discover_jsonl_controlled(
        &root,
        |path| {
            // OMP stores a tool-change journal beside the transcript. Its
            // call/change rows have no session header.
            path.extension().is_some_and(|extension| extension == "jsonl")
                && path.file_name().is_some_and(|name| name != "changes.jsonl")
        },
        &|| false,
    )?;
    // A title-only rewrite keeps the file size but changes mtime/change-time;
    // the explicit prefix also rebuilds indexes written by the pre-title parser.
    for source in &mut sources {
        source.fingerprint = format!("omp-native-cost-v2|{}", source.fingerprint);
    }
    Ok(sources)
}

#[derive(Clone, Debug)]
struct Slot {
    title: String,
    /// Kept so auto/user semantics stay inspectable; the slot title itself is
    /// already the authoritative value for display.
    #[allow(dead_code)]
    source: Option<String>,
}

#[derive(Clone, Debug)]
struct Header {
    version: u64,
    id: Option<String>,
    title: Option<String>,
    timestamp: Option<i64>,
    cwd: Option<String>,
}

#[derive(Clone, Debug)]
struct UsageSample {
    counts: usage::TokenCounts,
    cost: Option<f64>,
    model: Option<String>,
    timestamp: Option<i64>,
}

#[derive(Clone, Debug)]
enum EntryKind {
    Ignore,
    Message {
        role: String,
        text: String,
        timestamp: Option<i64>,
        usage: Option<UsageSample>,
    },
    ModelUsage(UsageSample),
    System {
        text: String,
        timestamp: Option<i64>,
    },
}

#[derive(Clone, Debug)]
struct Entry {
    line: usize,
    id: Option<String>,
    parent: Option<String>,
    /// `None` = field absent, `Some(None)` = explicit null leaf.
    active_leaf: Option<Option<String>>,
    timestamp: Option<i64>,
    model: Option<String>,
    kind: EntryKind,
}

fn number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 0.0)
}

/// Native per-call cost, as OMP writes `usage.cost.total` (or component sums in
/// older files). Missing prices stay unknown rather than becoming zero.
fn cost_total(usage: &Value) -> Option<f64> {
    let cost = usage.get("cost")?;
    if let Some(total) = number(cost.get("total")) {
        return Some(total);
    }
    if let Some(total) = number(Some(cost)) {
        return Some(total);
    }
    let parts = ["input", "output", "cacheRead", "cacheWrite"];
    let mut sum = 0.0;
    let mut seen = false;
    for part in parts {
        if let Some(value) = number(cost.get(part)) {
            sum += value;
            seen = true;
        }
    }
    (seen && sum.is_finite()).then_some(sum)
}

fn model_identifier(provider: Option<&str>, model: Option<&str>) -> Option<String> {
    let model = model.map(str::trim).filter(|model| !model.is_empty())?;
    let provider = provider.map(str::trim).filter(|provider| !provider.is_empty());
    Some(match provider {
        Some(provider) if !model.starts_with(&format!("{provider}/")) => {
            format!("{provider}/{model}")
        }
        _ => model.to_owned(),
    })
}

fn usage_sample(
    usage: &Value,
    provider: Option<&str>,
    model: Option<&str>,
    timestamp: Option<i64>,
) -> Option<UsageSample> {
    let counts = usage::from_optional(
        usage::field(usage, "input"),
        usage::field(usage, "output"),
        usage::field(usage, "cacheRead"),
        usage::field(usage, "cacheWrite"),
    )?;
    if !usage::active(counts) {
        return None;
    }
    Some(UsageSample {
        counts,
        cost: cost_total(usage),
        model: model_identifier(provider, model),
        timestamp,
    })
}

/// Parse the fixed-width title slot. The native reader accepts the shape; the
/// 256-byte width is a writer invariant verified by tests and fixtures.
fn parse_slot(row: &Value) -> Option<Slot> {
    if row.get("type").and_then(Value::as_str) != Some("title") {
        return None;
    }
    if row.get("v").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let title = row.get("title")?.as_str()?;
    // Both fields are required by OMP's own slot parser.
    row.get("updatedAt")?.as_str()?;
    row.get("pad")?.as_str()?;
    let source = row
        .get("source")
        .and_then(Value::as_str)
        .filter(|source| ["auto", "user"].contains(source))
        .map(str::to_owned);
    Some(Slot {
        title: title.to_owned(),
        source,
    })
}

fn entry_leaf(row: &Value) -> Option<Option<String>> {
    match row.get("activeLeafId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(id)) => Some(Some(id.clone())),
        // A non-string marker cannot name a leaf; treat it as a cleared leaf.
        _ => Some(None),
    }
}

fn role(value: &str) -> Option<&'static str> {
    match value {
        "user" => Some("user"),
        "assistant" => Some("assistant"),
        // OMP persists tool results as `toolResult`; the reader shows `tool`.
        "toolResult" => Some("tool"),
        "system" | "developer" => Some("system"),
        // `hookMessage` is the v2 spelling migrated to `custom` and is not a
        // conversation turn; unknown roles stay out instead of being guessed.
        _ => None,
    }
}

fn new_entry(line: usize, row: &Value, kind: EntryKind) -> Entry {
    Entry {
        line,
        id: row.get("id").and_then(Value::as_str).map(str::to_owned),
        parent: row.get("parentId").and_then(Value::as_str).map(str::to_owned),
        active_leaf: entry_leaf(row),
        timestamp: row.get("timestamp").and_then(timestamp),
        model: row.get("model").and_then(Value::as_str).map(str::to_owned),
        kind,
    }
}

fn message_entry(line: usize, row: &Value, message: &Value) -> Entry {
    let entry_timestamp = row.get("timestamp").and_then(timestamp);
    let message_timestamp = message.get("timestamp").and_then(timestamp);
    let effective_time = message_timestamp.or(entry_timestamp);
    let raw_role = message.get("role").and_then(Value::as_str).unwrap_or("");
    let text = message.get("content").map(text_content).unwrap_or_default();
    let provider = message.get("provider").and_then(Value::as_str);
    let model = message.get("model").and_then(Value::as_str);
    // Usage is kept even when an interrupted assistant turn has no text left.
    let usage = if raw_role == "assistant" {
        message
            .get("usage")
            .and_then(|usage| usage_sample(usage, provider, model, effective_time))
    } else {
        None
    };
    let kind = match role(raw_role) {
        Some(role) => EntryKind::Message {
            role: role.to_owned(),
            text,
            timestamp: effective_time,
            usage,
        },
        _ => EntryKind::Ignore,
    };
    let mut entry = new_entry(line, row, kind);
    // Assistant messages carry the resolved provider/model; `model_change`
    // entries below already carry the `provider/id` spelling.
    entry.model = model_identifier(provider, model);
    entry
}

/// The active branch, resolved exactly like OMP's `resolveSessionLeafId`:
/// the last entry selects itself unless an `activeLeafId` was recorded, an
/// explicit null clears the leaf, and an unknown captured leaf falls back to the
/// newest self-selecting entry. Cycles and missing parents stop the walk.
fn active_path(entries: &[Entry]) -> (Vec<usize>, bool) {
    if entries.is_empty() {
        return (Vec::new(), false);
    }
    let mut by_id = HashMap::new();
    for (index, entry) in entries.iter().enumerate() {
        if let Some(id) = entry.id.as_deref().filter(|id| !id.is_empty()) {
            // OMP's loader lets the last entry with an id win.
            by_id.insert(id, index);
        }
    }
    // v1 files, and unindexed entries OMP would migrate, have no tree.
    if by_id.is_empty() {
        return ((0..entries.len()).collect(), false);
    }
    let last = entries.last().expect("non-empty");
    let captured = match &last.active_leaf {
        Some(None) => None,
        Some(Some(id)) => Some(id.as_str()),
        None => last.id.as_deref(),
    };
    let leaf = match captured {
        Some(id) if by_id.contains_key(id) => Some(id),
        _ => entries
            .iter()
            .rev()
            .find(|entry| match &entry.active_leaf {
                None => entry.id.as_deref().is_some_and(|id| by_id.contains_key(id)),
                Some(Some(id)) => entry.id.as_deref() == Some(id.as_str()),
                Some(None) => false,
            })
            .and_then(|entry| entry.id.as_deref()),
    };
    let Some(leaf) = leaf else {
        return (Vec::new(), false);
    };
    let mut path = Vec::new();
    let mut seen = HashSet::new();
    let mut damaged = false;
    let mut current = Some(leaf);
    while let Some(id) = current {
        if !seen.insert(id) {
            damaged = true;
            break;
        }
        let Some(&index) = by_id.get(id) else {
            damaged = true;
            break;
        };
        path.push(index);
        current = entries[index].parent.as_deref();
        if current.is_some_and(|parent| !by_id.contains_key(parent)) {
            damaged = true;
            break;
        }
    }
    path.reverse();
    (path, damaged)
}

fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    let mut header: Option<Header> = None;
    let mut fatal: Option<String> = None;
    let mut slot: Option<Slot> = None;
    let mut entries: Vec<Entry> = Vec::new();
    let mut first_record = true;
    let mut damaged = false;

    let partial = read_jsonl_controlled(source, cancelled, |line, row| {
        if fatal.is_some() {
            return;
        }
        let kind = row.get("type").and_then(Value::as_str).unwrap_or("");
        if header.is_none() {
            if first_record {
                first_record = false;
                if kind == "title" {
                    match parse_slot(&row) {
                        Some(parsed) => {
                            slot = Some(parsed);
                            return;
                        }
                        None => {
                            // A damaged slot is one damaged record; the next
                            // readable record can still be the session header.
                            damaged = true;
                            return;
                        }
                    }
                }
            }
            if kind != "session" {
                fatal = Some("无法识别的 OMP 会话头：首条记录不是 session".into());
                return;
            }
            let version = match row.get("version") {
                None => 1,
                Some(value) => match value.as_u64() {
                    Some(version) => version,
                    None => {
                        fatal = Some("无法识别的 OMP 会话头：版本不是整数".into());
                        return;
                    }
                },
            };
            if !SUPPORTED_VERSIONS.contains(&version) {
                fatal = Some(format!(
                    "不支持的 OMP session 版本：{version}；当前解析器仅支持 1–3"
                ));
                return;
            }
            let id = row
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
            if id.is_none() {
                fatal = Some("无法识别的 OMP 会话头：缺少会话 ID".into());
                return;
            }
            header = Some(Header {
                version,
                id,
                title: row
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .filter(|title| !title.trim().is_empty()),
                timestamp: row.get("timestamp").and_then(timestamp),
                cwd: row
                    .get("cwd")
                    .and_then(Value::as_str)
                    .filter(|cwd| !cwd.trim().is_empty())
                    .map(str::to_owned),
            });
            return;
        }

        let entry_timestamp = row.get("timestamp").and_then(timestamp);
        let entry = match kind {
            "message" => match row.get("message") {
                Some(message) => message_entry(line, &row, message),
                None => new_entry(line, &row, EntryKind::Ignore),
            },
            "model_usage" => {
                let sample = row.get("usage").and_then(|usage| {
                    usage_sample(
                        usage,
                        row.get("provider").and_then(Value::as_str),
                        row.get("model").and_then(Value::as_str),
                        entry_timestamp,
                    )
                });
                new_entry(
                    line,
                    &row,
                    sample.map_or(EntryKind::Ignore, EntryKind::ModelUsage),
                )
            }
            "compaction" | "branch_summary" => new_entry(
                line,
                &row,
                EntryKind::System {
                    text: row
                        .get("summary")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_default(),
                    timestamp: entry_timestamp,
                },
            ),
            "custom_message" => new_entry(
                line,
                &row,
                EntryKind::System {
                    text: row.get("content").map(text_content).unwrap_or_default(),
                    timestamp: entry_timestamp,
                },
            ),
            _ => new_entry(line, &row, EntryKind::Ignore),
        };
        entries.push(entry);
    })?;

    if let Some(error) = fatal {
        return Err(error);
    }
    let Some(header) = header else {
        return Err("未找到可识别的 OMP session 头".into());
    };
    // The slot is authoritative: an empty slot title clears a header title.
    let explicit_title = match &slot {
        Some(slot) => slot.title.trim().to_owned(),
        None => header.title.clone().unwrap_or_default(),
    };
    let mut session = ParsedSession::new();
    session.native_id = header.id.as_deref().filter(|id| valid_native_id(id)).map(str::to_owned);
    if session.native_id.is_none() {
        damaged = true;
    }
    session.title = explicit_title;
    session.cwd = header.cwd.clone();
    session.started_at = header.timestamp;
    session.model = None;

    // v1 is the pre-tree format; OMP migrates it into a linear chain.
    let (path, path_damaged) = if header.version == 1 {
        ((0..entries.len()).collect::<Vec<_>>(), false)
    } else {
        active_path(&entries)
    };
    damaged |= path_damaged;
    let mut active_model: Option<String> = None;
    // Updated time covers diagnostics and usage too, not only transcript rows.
    let mut latest_time = header.timestamp;
    for entry in &entries {
        latest_time = latest_time.max(entry.timestamp.or_else(|| entry_time(entry)));
    }
    for index in path {
        crate::history::check_cancelled(cancelled)?;
        let entry = &mut entries[index];
        let key = entry_key(entry);
        if let Some(model) = entry.model.as_ref() {
            active_model = Some(model.clone());
        }
        match &mut entry.kind {
            EntryKind::Message {
                role,
                text,
                timestamp,
                ..
            } => {
                session.add_message(
                    key,
                    role,
                    std::mem::take(text),
                    *timestamp,
                );
            }
            EntryKind::System { text, timestamp } if !text.trim().is_empty() => {
                session.add_message(
                    format!("system:{key}"),
                    "system",
                    std::mem::take(text),
                    *timestamp,
                );
            }
            _ => {}
        }
    }
    session.model = active_model;

    let mut events = BTreeMap::<String, RequestUsage>::new();
    let source_key = source.key();
    for entry in &entries {
        crate::history::check_cancelled(cancelled)?;
        let sample = match &entry.kind {
            EntryKind::Message { usage: Some(sample), .. } => Some(sample),
            EntryKind::ModelUsage(sample) => Some(sample),
            _ => None,
        };
        let Some(sample) = sample else {
            continue;
        };
        usage::keep_largest_output(
            &mut events,
            format!("{source_key}:{}", entry_key(entry)),
            RequestUsage {
                native_cost_usd: sample.cost,
                counts: sample.counts,
                model: sample.model.clone(),
                timestamp: sample.timestamp,
            },
        );
    }
    session.usage = events
        .into_iter()
        .map(|(id, event)| UsageEvent {
            native_cost_usd: event.native_cost_usd,
            native_usage: None,
            request_count: Some(1),
            id,
            model: event.model,
            timestamp: event.timestamp,
            input: Some(event.counts.input),
            output: Some(event.counts.output),
            cache_read: Some(event.counts.read),
            cache_write: Some(event.counts.write),
            input_includes_cache: false,
            attributions: Vec::new(),
        })
        .collect();
    session.updated_at = latest_time;
    session.partial |= partial || damaged;
    if session.messages.is_empty() && session.usage.is_empty() && session.title.trim().is_empty() {
        return Err(crate::history::EMPTY_SESSION.into());
    }
    session.finish(source)
}

fn entry_key(entry: &Entry) -> String {
    entry
        .id
        .clone()
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| format!("line-{}", entry.line))
}

fn entry_time(entry: &Entry) -> Option<i64> {
    match &entry.kind {
        EntryKind::Message { timestamp, .. } | EntryKind::System { timestamp, .. } => *timestamp,
        EntryKind::ModelUsage(sample) => sample.timestamp,
        EntryKind::Ignore => None,
    }
}

pub(crate) fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/history")
        .join(name)
}

fn checks(entries: Vec<(String, bool, String)>) -> Value {
    let failed = entries.iter().any(|(_, passed, _)| !passed);
    serde_json::json!({
        "passed": !failed,
        "checks": entries
            .into_iter()
            .map(|(name, passed, detail)| serde_json::json!({ "name": name, "passed": passed, "detail": detail }))
            .collect::<Vec<_>>(),
    })
}

fn fixture_source(name: &str) -> HistorySource {
    HistorySource {
        native_title: None,
        path: fixture_path(name),
        native_id: None,
        fingerprint: "fixture".into(),
        fingerprint_error: None,
    }
}

fn aggregate(parsed: &ParsedSession) -> (u64, u64, u64, u64, Vec<String>) {
    let mut input = 0;
    let mut output = 0;
    let mut read = 0;
    let mut write = 0;
    let mut models: Vec<String> = Vec::new();
    for event in &parsed.usage {
        input += event.input.unwrap_or(0);
        output += event.output.unwrap_or(0);
        read += event.cache_read.unwrap_or(0);
        write += event.cache_write.unwrap_or(0);
        if let Some(model) = event
            .model
            .as_ref()
            .filter(|model| !models.iter().any(|item| item == *model))
        {
            models.push(model.clone());
        }
    }
    (input, output, read, write, models)
}

fn expect_session(
    case: &Value,
    entries: &mut Vec<(String, bool, String)>,
) -> Result<(), String> {
    let name = case
        .get("fixture")
        .and_then(Value::as_str)
        .ok_or("history 用例缺少 fixture")?;
    let parsed = parse(&fixture_source(name)).map_err(|error| format!("{name}：{error}"))?;
    let expect = case
        .get("expect")
        .and_then(Value::as_object)
        .ok_or("session 用例缺少 expect")?;
    fn compare(
        entries: &mut Vec<(String, bool, String)>,
        field: &str,
        actual: String,
        expected: &str,
    ) {
        entries.push((
            field.to_owned(),
            actual == expected,
            format!("实际 {actual}，期望 {expected}"),
        ));
    }
    if let Some(expected) = expect.get("title").and_then(Value::as_str) {
        compare(entries, "title", parsed.title.clone(), expected);
    }
    if let Some(expected) = expect.get("nativeId").and_then(Value::as_str) {
        compare(
            entries,
            "nativeId",
            parsed.native_id.clone().unwrap_or_default(),
            expected,
        );
    }
    if let Some(expected) = expect.get("cwd").and_then(Value::as_str) {
        compare(
            entries,
            "cwd",
            parsed.cwd.clone().unwrap_or_default(),
            expected,
        );
    }
    if let Some(expected) = expect.get("partial").and_then(Value::as_bool) {
        entries.push(("partial".into(), parsed.partial == expected, format!("实际 {}", parsed.partial)));
    }
    if let Some(expected) = expect.get("messages").and_then(Value::as_array) {
        let actual: Vec<String> = parsed.messages.iter().map(|message| message.text.clone()).collect();
        let expected: Vec<String> = expected.iter().filter_map(Value::as_str).map(str::to_owned).collect();
        entries.push((
            "messages".into(),
            actual == expected,
            format!("实际 {actual:?}，期望 {expected:?}"),
        ));
    }
    if let Some(expected) = expect.get("usageCount").and_then(Value::as_u64) {
        entries.push((
            "usageCount".into(),
            parsed.usage.len() as u64 == expected,
            format!("实际 {}", parsed.usage.len()),
        ));
    }
    let (input, output, read, write, models) = aggregate(&parsed);
    for (field, actual) in [
        ("input", input),
        ("output", output),
        ("cacheRead", read),
        ("cacheWrite", write),
    ] {
        if let Some(expected) = expect.get(field).and_then(Value::as_u64) {
            entries.push((field.into(), actual == expected, format!("实际 {actual}，期望 {expected}")));
        }
    }
    if let Some(expected) = expect.get("models").and_then(Value::as_array) {
        let expected: Vec<String> = expected.iter().filter_map(Value::as_str).map(str::to_owned).collect();
        entries.push(("models".into(), models == expected, format!("实际 {models:?}")));
    }
    Ok(())
}

pub(crate) fn verify_case(
    case: &Value,
    _context: &super::verify::CaseContext,
) -> Result<Value, super::verify::CaseError> {
    let action = case
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| super::verify::CaseError::Failed("history 用例缺少 action".into()))?;
    let mut entries = Vec::new();
    match action {
        "session" => {
            expect_session(case, &mut entries).map_err(super::verify::CaseError::Failed)?;
            Ok(serde_json::json!({ "kind": action, "result": checks(entries) }))
        }
        "unsupported" => {
            let name = case
                .get("fixture")
                .and_then(Value::as_str)
                .ok_or_else(|| super::verify::CaseError::Failed("unsupported 用例缺少 fixture".into()))?;
            let error = parse(&fixture_source(name))
                .err()
                .ok_or_else(|| super::verify::CaseError::Failed(format!("{name} 应不可用")))?;
            let expected = case
                .get("errorContains")
                .and_then(Value::as_str)
                .unwrap_or("版本");
            entries.push((
                "errorContains".into(),
                error.contains(expected),
                error,
            ));
            Ok(serde_json::json!({ "kind": action, "result": checks(entries) }))
        }
        "resume" => {
            let id = case
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| super::verify::CaseError::Failed("resume 用例缺少 id".into()))?;
            let args = super::lifecycle::launch_args(Some(id), crate::adapters::LaunchMode::Normal)
                .map_err(super::verify::CaseError::Failed)?;
            let expected: Vec<String> = case
                .get("args")
                .and_then(Value::as_array)
                .map(|values| values.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                .unwrap_or_else(|| vec!["--resume".into(), id.into()]);
            entries.push(("args".into(), args == expected, format!("实际 {args:?}")));
            entries.push((
                "no-pi-session".into(),
                !args.iter().any(|arg| arg == "--session"),
                "OMP 不得使用 Pi 的 --session".into(),
            ));
            if case.get("latest").and_then(Value::as_bool).unwrap_or(false) {
                let latest = super::lifecycle::resume_latest_args(crate::adapters::LaunchMode::Normal)
                    .map_err(super::verify::CaseError::Failed)?;
                entries.push((
                    "latest".into(),
                    latest == ["--continue"],
                    format!("实际 {latest:?}"),
                ));
            }
            Ok(serde_json::json!({ "kind": action, "result": checks(entries) }))
        }
        other => Err(super::verify::CaseError::Failed(format!(
            "未知的 history 用例 action：{other}；应为 session/unsupported/resume"
        ))),
    }
}

