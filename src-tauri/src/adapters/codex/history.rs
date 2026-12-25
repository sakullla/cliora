use std::path::Path;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use sha2::{Digest, Sha256};

use serde_json::Value;

use crate::history::usage::{self, TokenCounts};
use crate::history::{
    discover_jsonl_with_control, raw_string_after, read_jsonl_fields, text_content, timestamp,
    valid_native_id, HistoryMessageKind, HistorySource, ParsedSession, SessionIdentity, UsageEvent,
};

const HISTORY_FIELDS: &[&str] = &["type", "timestamp", "payload"];

pub fn sources(home: &Path) -> Result<Vec<HistorySource>, String> {
    sources_controlled(home, &|| false)
}

pub fn sources_controlled(
    home: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<HistorySource>, String> {
    discover_sources(home, cancelled, true)
}

/// Memory exclusions need paths, without log fingerprints or the title catalog.
pub fn exclusion_paths(home: &Path) -> Result<Vec<std::path::PathBuf>, String> {
    Ok(discover_sources(home, &|| false, false)?.into_iter().map(|source| source.path).collect())
}

fn discover_sources(home: &Path, cancelled: &dyn Fn() -> bool, metadata: bool) -> Result<Vec<HistorySource>, String> {
    let fingerprint = |path: &Path| if metadata {
        crate::history::source_fingerprint_controlled(path, cancelled)
    } else { Ok(String::new()) };
    let root = crate::accounts::selection::config_root("codex", || {
        if dirs::home_dir().as_deref() == Some(home) {
            std::env::var_os("CODEX_HOME").map(Into::into).unwrap_or_else(|| home.join(".codex"))
        } else { home.join(".codex") }
    });
    let mut sources = discover_jsonl_with_control(
        &crate::accounts::selection::history_root("codex", || {
            // Keep the established source path spelling so existing stable IDs
            // and favorites survive the title-catalog upgrade on Windows.
            if root == home.join(".codex") { home.join(".codex/sessions") }
            else { root.join("sessions") }
        }),
        |path| {
            path.extension().is_some_and(|value| value == "jsonl")
                && path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .is_some_and(|value| value.starts_with("rollout-"))
        },
        fingerprint,
        cancelled,
        &|_| true,
    )?;
    if let Some(context) = crate::accounts::selection::current("codex") {
        for root in context.history_roots.iter().skip(1) {
            sources.extend(discover_jsonl_with_control(
                root,
                |path| path.extension().is_some_and(|ext| ext == "jsonl"),
                fingerprint,
                cancelled,
                &|_| true,
            )?);
        }
    }
    if !metadata { return Ok(sources); }
    // Adapter-local parser version: existing indexes are rebuilt once, even if
    // the original rollout has not changed. Other CLIs keep their own cache.
    let titles = native_titles(&root, cancelled)?;
    for source in &mut sources {
        let id = source.path.file_stem().and_then(|stem| stem.to_str()).and_then(|stem| stem.get(stem.len().saturating_sub(36)..));
        source.native_title = id.and_then(|id| titles.get(id)).cloned();
        let title_hash = crate::hex_lower(&Sha256::digest(source.native_title.as_deref().unwrap_or("").as_bytes()));
        source.fingerprint = format!("codex-context-v4|{title_hash}|{}", source.fingerprint);
    }
    Ok(sources)
}

// Native display names are stored outside rollouts. Read each catalog once,
// and bind only the matching thread title into its incremental fingerprint.
type TitleCache = HashMap<PathBuf, (String, Arc<HashMap<String, String>>)>;
static NATIVE_TITLE_CACHE: OnceLock<Mutex<TitleCache>> = OnceLock::new();

fn native_title_database(root: &Path) -> Option<PathBuf> {
    std::fs::read_dir(root).ok().into_iter().flatten().filter_map(Result::ok)
        .map(|entry| entry.path()).filter(|path| !path.is_symlink())
        .filter_map(|path| {
            let generation = path.file_stem()?.to_str()?.strip_prefix("state_")?.parse::<u32>().ok()?;
            (path.extension().is_some_and(|extension| extension == "sqlite")).then_some((generation, path))
        }).max_by_key(|(generation, _)| *generation).map(|(_, path)| path)
}

fn native_title_stamp(root: &Path, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    use crate::history::source_cache::{database_stamp, optional_stamp};
    let index = optional_stamp(&root.join("session_index.jsonl"), cancelled)?;
    let database = native_title_database(root).map(|path| database_stamp(&path, cancelled)).transpose()?.unwrap_or_else(|| "missing".into());
    Ok(format!("{index}|{database}"))
}

fn native_titles(root: &Path, cancelled: &dyn Fn() -> bool) -> Result<Arc<HashMap<String, String>>, String> {
    let stamp = match native_title_stamp(root, cancelled) {
        Ok(stamp) => stamp,
        Err(error) if cancelled() => return Err(error),
        // Optional title catalogs never hide otherwise readable rollouts.
        Err(_) => return native_titles_uncached(root, cancelled).map(Arc::new),
    };
    let cache = NATIVE_TITLE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((cached_stamp, titles)) = cache.lock().unwrap_or_else(|error| error.into_inner()).get(root).cloned() {
        if cached_stamp == stamp { return Ok(titles); }
    }
    let titles = Arc::new(native_titles_uncached(root, cancelled)?);
    let mut values = cache.lock().unwrap_or_else(|error| error.into_inner());
    if values.len() >= 16 { values.clear(); }
    if native_title_stamp(root, cancelled)? == stamp { values.insert(root.to_owned(), (stamp, titles.clone())); }
    Ok(titles)
}

fn native_titles_uncached(root: &Path, cancelled: &dyn Fn() -> bool) -> Result<HashMap<String, String>, String> {
    let mut titles = HashMap::new();
    if let Some(path) = native_title_database(root) {
        if let Ok(db) = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) {
            let _ = db.busy_timeout(std::time::Duration::from_millis(100));
            if let Ok(mut statement) = db.prepare("SELECT id,title FROM threads") {
                if let Ok(rows) = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))) {
                    for row in rows {
                        crate::history::check_cancelled(cancelled)?;
                        if let Ok((id, title)) = row { if valid_native_id(&id) && !title.trim().is_empty() { titles.insert(id, title); } }
                    }
                }
            }
        }
    }
    let path = root.join("session_index.jsonl");
    if !path.is_symlink() {
        if let Ok(file) = std::fs::File::open(path) {
            let mut reader = BufReader::new(file);
            let mut line = String::new();
            loop {
                crate::history::check_cancelled(cancelled)?;
                line.clear();
                let Ok(count) = reader.by_ref().take(1024 * 1024 + 1).read_line(&mut line) else { break; };
                if count == 0 || count > 1024 * 1024 { break; }
                let Ok(row) = serde_json::from_str::<Value>(&line) else { continue; };
                if let (Some(id), Some(title)) = (row.get("id").and_then(Value::as_str), row.get("thread_name").and_then(Value::as_str)) {
                    if valid_native_id(id) && !title.trim().is_empty() { titles.insert(id.into(), title.trim().into()); }
                }
            }
        }
    }
    Ok(titles)
}

fn environment_context(text: &str) -> bool {
    text.strip_prefix("<environment_context>")
        .and_then(|rest| rest.split_once("</environment_context>"))
        .is_some_and(|(_, tail)| tail.trim().is_empty())
}

/// The JSON must span everything between the outer tags, so a damaged payload,
/// surrounding text or a second block stays an ordinary message.
fn agent_notification(text: &str) -> bool {
    text.strip_prefix("<subagent_notification>")
        .and_then(|rest| rest.strip_suffix("</subagent_notification>"))
        .is_some_and(|body| serde_json::from_str::<serde_json::Map<String, Value>>(body).is_ok())
}

/// Name of the skill when the whole message is its instructions: one block that opens with the name
/// and the path of the file. Text beside the block, or a second block, stays an ordinary message.
fn skill_name(role: &str, text: &str) -> Option<String> {
    if role != "user" {
        return None;
    }
    let body = text.trim().strip_prefix("<skill>\n<name>")?.strip_suffix("</skill>")?;
    let (name, rest) = body.split_once("</name>\n<path>")?;
    let (path, instructions) = rest.split_once("</path>\n")?;
    let single_line = |value: &str| !value.trim().is_empty() && !value.contains(['\n', '<', '>']);
    (single_line(name) && single_line(path) && !instructions.contains("</skill>\n<skill>")).then(|| name.trim().to_owned())
}

fn message_kind(role: &str, text: &str) -> HistoryMessageKind {
    if role != "user" {
        return HistoryMessageKind::Conversation;
    }
    if skill_name(role, text).is_some() {
        return HistoryMessageKind::ProjectContext;
    }
    let text = text.trim();
    if environment_context(text) {
        return HistoryMessageKind::EnvironmentContext;
    }
    if agent_notification(text) {
        return HistoryMessageKind::AgentNotification;
    }
    if let Some(rest) = text.strip_prefix("# AGENTS.md instructions for ") {
        if let Some((path, body)) = rest.split_once('\n') {
            if !path.trim().is_empty() {
                if let Some((_, tail)) = body
                    .trim_start()
                    .strip_prefix("<INSTRUCTIONS>")
                    .and_then(|value| value.split_once("</INSTRUCTIONS>"))
                {
                    if tail.trim().is_empty() || environment_context(tail.trim()) {
                        return HistoryMessageKind::ProjectContext;
                    }
                }
            }
        }
    }
    HistoryMessageKind::Conversation
}

fn token_counts(value: &Value) -> Option<TokenCounts> {
    if !value.is_object() {
        return None;
    }
    usage::from_optional(
        usage::field(value, "input_tokens"),
        usage::field(value, "output_tokens"),
        usage::field(value, "cached_input_tokens"),
        usage::field(value, "cache_write_input_tokens"),
    )
}

pub fn parse(source: &HistorySource) -> Result<ParsedSession, String> {
    parse_controlled(source, &|| false)
}

/// Rows that never carry visible text or usage. Tool output, reasoning blobs and
/// compaction snapshots make up most of a long rollout, so they are dropped from the
/// leading bytes without being parsed. Unknown shapes are always parsed.
fn skip_row(raw: &[u8]) -> bool {
    let Some(kind) = raw_string_after(raw, b"\"type\":\"") else {
        return false;
    };
    match kind {
        b"compacted" | b"world_state" => true,
        b"response_item" => raw_string_after(raw, b"\"payload\":{\"type\":\"")
            .is_some_and(|payload| payload != b"message"),
        b"event_msg" => raw_string_after(raw, b"\"payload\":{\"type\":\"")
            .is_some_and(|payload| payload != b"token_count"),
        _ => false,
    }
}

pub fn parse_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<ParsedSession, String> {
    let mut session = ParsedSession::new();
    let mut high_water: Option<TokenCounts> = None;
    let mut previous_snapshot: Option<(TokenCounts, TokenCounts)> = None;
    let mut model: Option<String> = None;
    let mut records = std::collections::HashSet::<String>::new();
    let partial = read_jsonl_fields(source, cancelled, skip_row, Some(HISTORY_FIELDS), |line, row| {
        let time = row.get("timestamp").and_then(timestamp);
        let payload = row.get("payload").unwrap_or(&Value::Null);
        match row.get("type").and_then(Value::as_str) {
            Some("session_meta") => {
                let id = payload
                    .get("id")
                    .or_else(|| payload.get("session_id"))
                    .and_then(Value::as_str);
                session.native_id = id.filter(|id| valid_native_id(id)).map(str::to_owned);
                session.cwd = payload
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                session.started_at = payload.get("timestamp").and_then(timestamp).or(time);
            }
            Some("turn_context") => {
                model = payload
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or(model.take());
                session.model = model.clone();
            }
            Some("response_item")
                if payload.get("type").and_then(Value::as_str) == Some("message") =>
            {
                let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
                if role == "user" || role == "assistant" {
                    let body = payload.get("content").map(text_content).unwrap_or_default();
                    let id = payload
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("line-{line}"));
                    if let Some(name) = skill_name(role, &body) {
                        session.add_skill_message(id, role, body, time, &name);
                        return;
                    }
                    let kind = message_kind(role, &body);
                    session.add_classified_message(id, role, body, time, kind);
                }
            }
            // Newer rollouts write one record per model response. The response id is
            // global, so forked or resumed copies of the same call collapse to one.
            Some("token_usage_record") => {
                let Some(counts) = payload.get("usage").and_then(token_counts) else {
                    return;
                };
                let counts = usage::clamp_cache_inside_input(counts);
                let id = payload
                    .get("response_id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .map(|id| format!("codex:response:{id}"))
                    .unwrap_or_else(|| format!("{}:record-{line}", source.key()));
                if !usage::active(counts) || !records.insert(id.clone()) {
                    return;
                }
                session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
                    request_count: Some(1),
                    id,
                    model: model.clone(),
                    timestamp: time,
                    input: Some(counts.input),
                    output: Some(counts.output),
                    cache_read: Some(counts.read),
                    cache_write: Some(counts.write),
                    input_includes_cache: true, attributions: Vec::new(),
                });
            }
            // `token_count` repeats the record above; it is only the source of truth
            // for rollouts written before per-response records existed.
            Some("event_msg")
                if payload.get("type").and_then(Value::as_str) == Some("token_count")
                    && records.is_empty() =>
            {
                let info = payload.get("info").unwrap_or(&Value::Null);
                let last = info.get("last_token_usage").and_then(token_counts);
                let total = info.get("total_token_usage").and_then(token_counts);
                let Some(request) = last.filter(|counts| usage::active(*counts)).or(total) else {
                    return;
                };
                let snapshot = (last.unwrap_or(request), total.unwrap_or(request));
                if previous_snapshot == Some(snapshot) {
                    return;
                }
                previous_snapshot = Some(snapshot);
                // `last_token_usage` is this request. `total_token_usage` is a running
                // counter shared across turns, so subtracting it recounts or drops
                // everything after the counter stalls.
                let delta = if last.is_some_and(usage::active) {
                    if let Some(total) = total {
                        if high_water.is_some_and(|high| total.input < high.input) {
                            high_water = Some(total);
                        } else {
                            let _ = usage::cumulative_delta(&mut high_water, total);
                        }
                    }
                    usage::clamp_cache_inside_input(request)
                } else {
                    usage::clamp_cache_inside_input(usage::cumulative_delta(
                        &mut high_water,
                        request,
                    ))
                };
                if !usage::active(delta) {
                    return;
                }
                session.usage.push(UsageEvent { native_cost_usd: None, native_usage: None,
                    request_count: last.filter(|counts| usage::active(*counts)).map(|_| 1),
                    id: format!("{}:token-{line}", source.key()),
                    model: model.clone(),
                    timestamp: time,
                    input: Some(delta.input),
                    output: Some(delta.output),
                    cache_read: Some(delta.read),
                    cache_write: Some(delta.write),
                    input_includes_cache: true, attributions: Vec::new(),
                });
            }
            _ => {}
        }
    })?;
    session.partial |= partial;
    session.finish(source)
}

pub fn identity(source: &HistorySource) -> Result<SessionIdentity, String> {
    identity_controlled(source, &|| false)
}

/// Recovery reads the same rows, skips the same rows and applies the same
/// timestamp rules as a full parse, but keeps only the matching fields: no
/// message bodies, no usage accounting. The default adapter port would parse
/// everything and throw it away.
pub fn identity_controlled(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
) -> Result<SessionIdentity, String> {
    let mut session = ParsedSession::new();
    let mut accepted = 0usize;
    let mut earliest: Option<i64> = None;
    let mut latest: Option<i64> = None;
    let partial = read_jsonl_fields(source, cancelled, skip_row, Some(HISTORY_FIELDS), |_line, row| {
        let time = row.get("timestamp").and_then(timestamp);
        let payload = row.get("payload").unwrap_or(&Value::Null);
        match row.get("type").and_then(Value::as_str) {
            Some("session_meta") => {
                let id = payload
                    .get("id")
                    .or_else(|| payload.get("session_id"))
                    .and_then(Value::as_str);
                session.native_id = id.filter(|id| valid_native_id(id)).map(str::to_owned);
                session.cwd = payload
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                session.started_at = payload.get("timestamp").and_then(timestamp).or(time);
            }
            Some("response_item")
                if payload.get("type").and_then(Value::as_str) == Some("message") =>
            {
                let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
                if role == "user" || role == "assistant" {
                    // A full parse drops a row whose text is blank and ignores
                    // every row past the message cap, so the title, the
                    // timestamps and the cap are applied the same way here.
                    if accepted >= crate::history::MAX_MESSAGES {
                        return;
                    }
                    let body = payload.get("content").map(text_content).unwrap_or_default();
                    if body.trim().is_empty() {
                        return;
                    }
                    accepted += 1;
                    if let Some(time) = time {
                        earliest = Some(earliest.map_or(time, |value| value.min(time)));
                        latest = Some(latest.map_or(time, |value| value.max(time)));
                    }
                    if role == "user" && session.title.is_empty() {
                        session.title_from_message(role, &body, message_kind(role, &body));
                    }
                }
            }
            _ => {}
        }
    })?;
    session.partial |= partial;
    let updated = latest.or(session.started_at);
    session.started_at = session.started_at.or(earliest).or(updated);
    session.updated_at = updated;
    session.finish(source).map(SessionIdentity::from_parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Recovery reads a light path; the fields it returns must equal what a
    /// full parse keeps, including the timestamp fallbacks and the title.
    #[test]
    fn title_catalog_reuses_shared_values_and_observes_wal_updates() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let db = rusqlite::Connection::open(root.join("state_5.sqlite")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT); INSERT INTO threads VALUES ('fixture-thread','first title');").unwrap();
        let first = native_titles(root, &|| false).unwrap();
        let same = native_titles(root, &|| false).unwrap();
        assert!(Arc::ptr_eq(&first, &same));
        db.execute("UPDATE threads SET title='updated in WAL'", []).unwrap();
        let updated = native_titles(root, &|| false).unwrap();
        assert!(!Arc::ptr_eq(&first, &updated));
        assert_eq!(updated["fixture-thread"], "updated in WAL");
    }

    #[test]
    fn recovery_identity_equals_full_parse_identity() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".codex").join("sessions");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rollout-identity.jsonl");
        let lines = [
            json!({"timestamp":"2026-09-29T08:00:00Z","type":"session_meta","payload":{"id":"11111111-1111-4111-8111-111111111111","cwd":"/fixture/project","cli_version":"0.165.0"}}),
            json!({"timestamp":"2026-09-29T08:00:01Z","type":"turn_context","payload":{"model":"gpt-6-astra"}}),
            // Blank bodies are not messages for a full parse, so they must not
            // move the timestamps of the recovery identity either.
            json!({"timestamp":"2026-09-29T07:59:00Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"   "}]}}),
            json!({"timestamp":"2026-09-29T08:00:02Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"请检查恢复链路"}]}}),
            json!({"timestamp":"2026-09-29T08:00:03Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"已核对"}]}}),
            json!({"timestamp":"2026-09-29T08:00:44Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[]}}),
            json!({"timestamp":"2026-09-29T08:00:09Z","type":"response_item","payload":{"type":"reasoning","content":[]}}),
            json!({"timestamp":"2026-09-29T08:00:10Z","type":"token_usage_record","payload":{"response_id":"resp-1","usage":{"input_tokens":10,"cached_input_tokens":4,"cache_write_input_tokens":0,"output_tokens":2}}}),
            json!({"type":"unknown-shape","payload":{}}),
        ];
        let text = lines.iter().map(|line| line.to_string()).collect::<Vec<_>>().join("\n") + "\n";
        std::fs::write(&path, text).unwrap();
        let found = sources(home.path()).unwrap();
        let full = parse(&found[0]).unwrap();
        assert!(!full.messages.is_empty(), "the full parse still carries messages");
        let light = identity(&found[0]).unwrap();
        assert_eq!(SessionIdentity::from_parsed(full), light);
        assert_eq!(light.native_id.as_deref(), Some("11111111-1111-4111-8111-111111111111"));
        assert_eq!(light.cwd.as_deref(), Some("/fixture/project"));
    }

    #[test]
    fn only_a_whole_parseable_notification_is_classified() {
        let notice = r#"<subagent_notification>{"agent_path":"/root/demo","status":{"completed":"done"}}</subagent_notification>"#;
        let accepted = [
            notice.to_owned(),
            format!("\n  {notice}\n"),
            // The report may quote its own closing tag.
            r#"<subagent_notification>{"status":{"completed":"see </subagent_notification> here"}}</subagent_notification>"#.into(),
        ];
        for text in &accepted {
            assert_eq!(message_kind("user", text), HistoryMessageKind::AgentNotification, "{text}");
            assert_eq!(message_kind("assistant", text), HistoryMessageKind::Conversation, "{text}");
        }
        let rejected = [
            r#"<subagent_notification>{"agent_path":"/root/demo","status":</subagent_notification>"#.to_owned(),
            "<subagent_notification></subagent_notification>".into(),
            "<subagent_notification>\"text\"</subagent_notification>".into(),
            r#"<subagent_notification>{"agent_path":"/root/demo"}"#.into(),
            format!("请解释 {notice}"),
            format!("{notice}\n请继续"),
            format!("{notice}\n{notice}"),
            "<subagent_notification> 是什么？".into(),
        ];
        for text in &rejected {
            assert_eq!(message_kind("user", text), HistoryMessageKind::Conversation, "{text}");
        }
    }

    #[test]
    fn only_a_whole_skill_block_is_folded_and_named() {
        let skill = "<skill>\n<name>demo:clarify</name>\n<path>/fixture/skills/clarify/SKILL.md</path>\n---\nname: clarify\n---\n\n# Clarify\n</skill>";
        for text in [skill.to_owned(), format!("\n{skill}\n")] {
            assert_eq!(skill_name("user", &text).as_deref(), Some("demo:clarify"), "{text}");
            assert_eq!(message_kind("user", &text), HistoryMessageKind::ProjectContext, "{text}");
            assert_eq!(message_kind("assistant", &text), HistoryMessageKind::Conversation, "{text}");
        }
        for text in [
            format!("请解释 {skill}"),
            format!("{skill}\n请继续"),
            format!("{skill}\n{skill}"),
            skill.replace("</skill>", ""),
            skill.replace("<name>demo:clarify</name>", "<name></name>"),
            skill.replace("<path>/fixture/skills/clarify/SKILL.md</path>\n", ""),
            "<skill> 标签有什么用？</skill>".into(),
        ] {
            assert_eq!(skill_name("user", &text), None, "{text}");
            assert_eq!(message_kind("user", &text), HistoryMessageKind::Conversation, "{text}");
        }
    }

    #[test]
    fn notification_titles_agree_between_recovery_and_full_parse() {
        let fixture = include_str!("../../../../tests/fixtures/history/codex-subagent-notification.jsonl");
        // Whole file, then only the notification with no question to fall back to.
        let only_notice = fixture.lines().take(2).collect::<Vec<_>>().join("\n") + "\n";
        for (text, title) in [(fixture, "请核对示例模块"), (only_notice.as_str(), "未命名会话")] {
            let home = tempfile::tempdir().unwrap();
            let dir = home.path().join(".codex/sessions");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("rollout-notification.jsonl"), text).unwrap();
            let found = sources(home.path()).unwrap();
            let light = identity(&found[0]).unwrap();
            assert_eq!(SessionIdentity::from_parsed(parse(&found[0]).unwrap()), light);
            assert_eq!(light.title, title);
        }
    }

    /// The full parse stops recording messages at the cap, so the light path
    /// must stop counting their timestamps at the same row.
    #[test]
    fn recovery_identity_stops_at_the_message_cap_like_a_full_parse() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".codex").join("sessions");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rollout-cap.jsonl");
        let mut lines = vec![
            json!({"timestamp":"2026-09-29T08:00:00Z","type":"session_meta","payload":{"id":"11111111-1111-4111-8111-111111111111","cwd":"/fixture/project","cli_version":"0.165.0"}}),
        ];
        for index in 0..crate::history::MAX_MESSAGES + 5 {
            let second = 1 + index % 59;
            let minute = index / 59;
            lines.push(json!({
                "timestamp": format!("2026-09-29T09:{minute:02}:{second:02}Z"),
                "type": "response_item",
                "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": format!("第 {index} 行")}]},
            }));
        }
        let text = lines.iter().map(|line| line.to_string()).collect::<Vec<_>>().join("
") + "
";
        std::fs::write(&path, text).unwrap();
        let found = sources(home.path()).unwrap();
        let full = parse(&found[0]).unwrap();
        assert_eq!(full.messages.len(), crate::history::MAX_MESSAGES);
        assert_eq!(SessionIdentity::from_parsed(full), identity(&found[0]).unwrap());
    }

    #[test]
    fn memory_exclusions_match_rollouts_without_loading_metadata_or_titles() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join(".codex/sessions/2026/10");
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("rollout-exclusion.jsonl");
        std::fs::write(&path, "fixture").unwrap();
        std::fs::write(root.join("other.jsonl"), "not a rollout").unwrap();
        let listed = discover_sources(home.path(), &|| false, false).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].fingerprint.is_empty());
        assert!(listed[0].native_title.is_none());
        let excluded = exclusion_paths(home.path()).unwrap();
        let sources = sources(home.path()).unwrap();
        assert_eq!(excluded, sources.into_iter().map(|source| source.path).collect::<Vec<_>>());
        assert_eq!(excluded[0].canonicalize().unwrap(), path.canonicalize().unwrap());
    }

    #[test]
    fn unverified_link_fields_do_not_create_parent_child_sessions() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join(".codex").join("sessions");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rollout-association.jsonl");
        let lines = [
            json!({"timestamp":"2026-09-29T08:00:00Z","type":"session_meta","payload":{"id":"11111111-1111-4111-8111-111111111111","cwd":"/fixture","parentId":"parent-session","delegationDepth":2,"agentPreset":"reviewer","source":"agent"}}),
            json!({"timestamp":"2026-09-29T08:00:02Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"父会话仍可读"}],"parentId":"m0","source":"agent","delegationDepth":2,"agentPreset":"reviewer"}}),
            json!({"timestamp":"2026-09-29T08:00:03Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"用量仍在这一条"}],"parentId":"m1","source":"agent"}}),
            json!({"timestamp":"2026-09-29T08:00:04Z","type":"token_usage_record","payload":{"response_id":"resp-assoc","parentId":"parent-session","delegationDepth":2,"agentPreset":"reviewer","source":"agent","usage":{"input_tokens":100,"cached_input_tokens":40,"cache_write_input_tokens":0,"output_tokens":5}}}),
            json!({"timestamp":"2026-09-29T08:00:05Z","type":"agent","source":"agent","parentId":"child-log","delegationDepth":2,"agentPreset":"reviewer","payload":{"text":"不应成为子会话"}}),
        ];
        let text = lines.iter().map(|row| row.to_string()).collect::<Vec<_>>().join("\n") + "\n";
        std::fs::write(&path, text).unwrap();
        let found = sources(home.path()).unwrap();
        assert_eq!(found.len(), 1, "未核对字段不新增会话源");
        assert!(found[0].fingerprint.starts_with("codex-context-v4|"));
        let parsed = parse(&found[0]).unwrap();
        assert_eq!(parsed.native_id.as_deref(), Some("11111111-1111-4111-8111-111111111111"));
        assert!(parsed.messages.iter().any(|message| message.text == "父会话仍可读"));
        assert!(parsed.messages.iter().any(|message| message.text == "用量仍在这一条"));
        assert!(parsed.messages.iter().all(|message| message.text != "不应成为子会话"));
        assert_eq!(parsed.usage.len(), 1);
        assert_eq!(parsed.usage[0].input, Some(100));
        assert_eq!(parsed.usage[0].cache_read, Some(40));
        assert!(parsed.children.is_empty());
        assert!(parsed.usage.iter().all(|event| event.attributions.is_empty()));
        assert!(!parsed.partial);
    }
}