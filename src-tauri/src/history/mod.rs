use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::database::{Database, WRITE_SLICE};
use crate::domain::CliId;
use crate::adapters::{CliAdapter, Registry};
use crate::adapters::{RemoteOperation, RemoteOperationResult};
use crate::remote::RemoteTarget;

pub(crate) mod models_dev;
mod report;
pub(crate) mod usage;
pub(crate) mod source_cache;
pub(crate) mod remote_native;

pub use report::{usage_report, UsageReport};

/// Usage lives at the end of long sessions, so whole files are streamed. The cap only
/// protects against devices or runaway files, not ordinary large rollouts.
const MAX_SOURCE_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 256 * 1024 * 1024;
const MAX_RETAINED_LINE_BYTES: usize = 1024 * 1024;
/// Line filters only look at this many leading bytes before deciding to skip a row.
const LINE_PREFIX_BYTES: usize = 1024;
pub(crate) const MAX_SOURCES: usize = 5_000;
pub(crate) const MAX_MESSAGES: usize = 2_000;
const MAX_MESSAGE_CHARS: usize = 16_000;
/// A source that parsed cleanly but holds nothing to show is skipped, not a failure.
pub const EMPTY_SESSION: &str = "会话没有可展示的内容";

/// Registry-driven remote history consumer. Parsed history remains isolated to
/// the target/source selected by the adapter and carries source/integrity
/// metadata in the typed operation result.
pub fn remote_history(
    registry: &Registry,
    adapter_id: &str,
    target: &RemoteTarget,
    args: &[String],
) -> Result<RemoteOperationResult, String> {
    let adapter = registry
        .get(adapter_id)
        .ok_or_else(|| format!("未知 CLI 适配器：{adapter_id}"))?;
    adapter.remote_operation(
        target,
        &RemoteOperation::History {
            args: args.to_vec(),
        },
    )
}

#[derive(Clone, Debug)]
pub struct HistorySource {
    pub native_title: Option<String>,
    pub path: PathBuf,
    pub native_id: Option<String>,
    pub fingerprint: String,
    pub fingerprint_error: Option<String>,
}

impl HistorySource {
    pub fn key(&self) -> String {
        format!(
            "{}#{}",
            self.path.display(),
            self.native_id.as_deref().unwrap_or("")
        )
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMessage {
    pub id: String,
    pub role: String,
    pub text: String,
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub timestamp_source: MessageTimeSource,
    #[serde(default)]
    pub kind: HistoryMessageKind,
    /// The skill whose instructions are this whole message, as its adapter read it from the log. An
    /// optional field beside `ProjectContext`: a release that does not know it still reads the index.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_name: Option<String>,
}

/// Missing metadata in an old index must not imply a precise native clock.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageTimeSource {
    Native,
    Turn,
    Session,
    #[default]
    Unknown,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryMessageKind {
    #[default]
    Conversation,
    ProjectContext,
    EnvironmentContext,
    /// Result of another agent that the CLI injected as a user message.
    AgentNotification,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeUsage {
    pub unit: String,
    pub value: f64,
    pub original_value: Option<f64>,
    pub billable: Option<bool>,
}

impl NativeUsage {
    pub fn valid(&self) -> bool {
        !self.unit.trim().is_empty() && self.unit.len() <= 64
            && self.value.is_finite() && self.value >= 0.0
            && self.original_value.is_none_or(|value| value.is_finite() && value >= 0.0)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEvent {
    /// Per-call cost in USD recorded by the CLI, including an explicit zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_cost_usd: Option<f64>,
    /// Native units are independent from tokens and monetary estimates.
    #[serde(default)]
    pub native_usage: Option<NativeUsage>,
    /// Native calls represented by this record; None means aggregate/legacy unknown.
    #[serde(default)]
    pub request_count: Option<u64>,
    /// Unique across this tool's sources: reports deduplicate by (tool, id).
    /// Adapters must scope session-local counters/line numbers to their native
    /// session or source, while preserving globally unique response IDs.
    pub id: String,
    pub model: Option<String>,
    pub timestamp: Option<i64>,
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cache_read: Option<u64>,
    pub cache_write: Option<u64>,
    pub input_includes_cache: bool,
    /// Native roles for this one call. Empty stored JSON means unknown, not a guessed agent.
    /// A session key opens a child and is not a display name.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attributions: Vec<UsageAttribution>,
}

/// Role taken from the native log. Missing or blank names stay unknown.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    Main,
    Subagent,
    #[default]
    Unknown,
}

/// One native role attached to a usage event. Several can share one event when
/// the same call was observed on both the parent and a child log.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageAttribution {
    pub kind: AgentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Internal key of a direct child session. Absent means there is no jump.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
}

/// Direct child of a parent session. Its messages are not part of the parent transcript.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSession {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub messages: Vec<HistoryMessage>,
    /// False when the native body could not be read. Messages are then empty.
    #[serde(default)]
    pub readable: bool,
    #[serde(default)]
    pub children: Vec<ChildSession>,
}

#[derive(Clone, Debug)]
pub struct ParsedSession {
    pub native_id: Option<String>,
    pub title: String,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub started_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub messages: Vec<HistoryMessage>,
    pub usage: Vec<UsageEvent>,
    /// Direct child sessions. Not written into `messages` or `history_sessions` rows.
    pub children: Vec<ChildSession>,
    pub partial: bool,
}

impl Default for ParsedSession {
    fn default() -> Self {
        Self::new()
    }
}

struct EncodedSession {
    metadata: ParsedSession,
    message_count: usize,
    messages: String,
    usage: String,
    children: String,
}

impl EncodedSession {
    fn new(mut parsed: ParsedSession) -> Result<Self, String> {
        prepare_stored_session(&mut parsed)?;
        let message_count = parsed.messages.len();
        // The writer only needs the serialized transcript and child sessions.
        // Release their parsed copies before waiting for SQLite.
        let messages = serde_json::to_string(&std::mem::take(&mut parsed.messages))
            .map_err(|error| error.to_string())?;
        let children = serde_json::to_string(&std::mem::take(&mut parsed.children))
            .map_err(|error| error.to_string())?;
        let usage = serde_json::to_string(&parsed.usage).map_err(|error| error.to_string())?;
        Ok(Self { metadata: parsed, message_count, messages, usage, children })
    }

    fn bytes(&self) -> usize {
        self.messages.len() + self.usage.len() + self.children.len()
    }
}

type ParsedFile = Result<EncodedSession, String>;

impl ParsedSession {
    pub fn new() -> Self {
        Self {
            native_id: None,
            title: String::new(),
            cwd: None,
            model: None,
            started_at: None,
            updated_at: None,
            messages: Vec::new(),
            usage: Vec::new(),
            children: Vec::new(),
            partial: false,
        }
    }
    pub fn add_message(&mut self, id: String, role: &str, text: String, time: Option<i64>) {
        self.add_classified_message(id, role, text, time, HistoryMessageKind::Conversation);
    }
    pub fn add_classified_message(&mut self, id: String, role: &str, text: String, time: Option<i64>, kind: HistoryMessageKind) {
        if text.trim().is_empty() {
            return;
        }
        if self.messages.len() >= MAX_MESSAGES {
            self.partial = true;
            return;
        }
        let mut text = text;
        if text.chars().count() > MAX_MESSAGE_CHARS {
            text = text.chars().take(MAX_MESSAGE_CHARS).collect();
            self.partial = true;
        }
        if self.title.is_empty() && role == "user" && kind == HistoryMessageKind::Conversation {
            self.title = text
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("")
                .chars()
                .take(96)
                .collect();
        }
        self.messages.push(HistoryMessage {
            id,
            role: role.to_owned(),
            text,
            timestamp: time,
            timestamp_source: if time.is_some() { MessageTimeSource::Native } else { MessageTimeSource::Unknown },
            kind,
            skill_name: None,
        });
    }
    /// Instructions of a skill that the CLI put into the conversation as a message of their own.
    pub fn add_skill_message(&mut self, id: String, role: &str, text: String, time: Option<i64>, name: &str) {
        let before = self.messages.len();
        self.add_classified_message(id, role, text, time, HistoryMessageKind::ProjectContext);
        if self.messages.len() > before {
            self.messages[before].skill_name = clean_label(Some(name));
        }
    }
    /// The title a full parse would keep for this row. A light recovery read
    /// uses it so the picker shows the same title without keeping messages.
    pub fn title_from_message(&mut self, role: &str, text: &str, kind: HistoryMessageKind) {
        if self.title.is_empty() && role == "user" && kind == HistoryMessageKind::Conversation {
            self.title = text
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("")
                .chars()
                .take(96)
                .collect();
        }
    }
    pub fn finish(mut self, source: &HistorySource) -> Result<Self, String> {
        if self.native_id.is_none() {
            self.native_id = source.native_id.clone();
        }
        if let Some(title) = source.native_title.as_deref().filter(|title| !title.trim().is_empty()) {
            self.title = title.trim().to_owned();
        }
        if self.title.is_empty() {
            self.title = "未命名会话".into();
        }
        if self.updated_at.is_none() {
            self.updated_at = self
                .messages
                .iter()
                .filter_map(|item| item.timestamp)
                .max()
                .or(self.started_at);
        }
        if self.started_at.is_none() {
            self.started_at = self
                .messages
                .iter()
                .filter_map(|item| item.timestamp)
                .min()
                .or(self.updated_at);
        }
        if self.messages.is_empty() && self.usage.is_empty() && self.native_id.is_none() {
            return Err(if self.partial { "未识别到可展示的会话记录" } else { EMPTY_SESSION }.into());
        }
        Ok(self)
    }
}

/// The only fields a restore match needs from a native source. A dedicated
/// type keeps a recovery identity from being mistaken for a parsed transcript
/// whose messages are merely missing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionIdentity {
    pub native_id: Option<String>,
    pub title: String,
    pub cwd: Option<String>,
    pub started_at: Option<i64>,
    pub updated_at: Option<i64>,
}

impl SessionIdentity {
    pub fn from_parsed(parsed: ParsedSession) -> Self {
        Self {
            native_id: parsed.native_id,
            title: parsed.title,
            cwd: parsed.cwd,
            started_at: parsed.started_at,
            updated_at: parsed.updated_at,
        }
    }
}

/// Indexed identities for one tool. Stale rows are dropped here rather than
/// being filtered by every caller.
fn cached_identities(
    conn: &Connection,
    tool: &str,
) -> Result<HashMap<String, (String, SessionIdentity)>, String> {
    let mut statement = conn
        .prepare(
            "SELECT source_key, source_fingerprint, native_id, title, cwd, started_at, updated_at
             FROM history_sessions WHERE tool = ?1 AND stale = 0",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([tool], |row| {
            Ok((
                row.get::<_, String>(0)?,
                (
                    row.get::<_, String>(1)?,
                    SessionIdentity {
                        native_id: row.get(2)?,
                        title: row.get(3)?,
                        cwd: row.get(4)?,
                        started_at: row.get(5)?,
                        updated_at: row.get(6)?,
                    },
                ),
            ))
        })
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<HashMap<_, _>, _>>()
        .map_err(|error| error.to_string())
}

/// Recovery identities for an already discovered source set. The scan index is
/// a cache, never an authority: an entry answers only while its fingerprint
/// still matches the live source, and every other source goes through the
/// adapter recovery identity port, which defaults to a full parse. A changed
/// or unreadable source, and a source no index row names, are never trusted
/// from the cache alone.
pub fn restore_identities(
    db: &Database,
    adapter: &dyn CliAdapter,
    sources: &[HistorySource],
) -> Result<Vec<SessionIdentity>, String> {
    let cached = db.with_read_connection(|conn| cached_identities(conn, adapter.id()))?;
    let mut identities = Vec::with_capacity(sources.len());
    for source in sources {
        let reusable = cached
            .get(&source.key())
            .filter(|(fingerprint, _)| {
                !source.fingerprint.is_empty()
                    && source.fingerprint_error.is_none()
                    && fingerprint == &source.fingerprint
            });
        if let Some((_, identity)) = reusable {
            identities.push(identity.clone());
            continue;
        }
        match adapter.restore_identity(source) {
            Ok(identity) => identities.push(identity),
            Err(error) if error == EMPTY_SESSION => {}
            Err(error) => return Err(error),
        }
    }
    Ok(identities)
}

pub fn timestamp(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => number.as_i64().map(|time| {
            if time < 10_000_000_000 {
                time * 1000
            } else {
                time
            }
        }),
        Value::String(text) => DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|date| date.timestamp_millis()),
        _ => None,
    }
}

pub fn at(value: &Value, path: &[&str]) -> Option<Value> {
    let mut current = value;
    for part in path {
        current = current.get(*part)?;
    }
    Some(current.clone())
}

pub fn text_content(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| {
                let kind = part.get("type").and_then(Value::as_str).unwrap_or("");
                if ["text", "input_text", "output_text"].contains(&kind) {
                    part.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub fn valid_native_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
}

pub fn source_fingerprint(path: &Path) -> Result<String, String> {
    source_fingerprint_controlled(path, &|| false)
}

#[test]
#[ignore = "read-only history benchmark; writes only a temporary index"]
fn performance_selected_history_sources() {
    let home = dirs::home_dir().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("history-bench.db")).unwrap();
    let registry = Registry::builtins();
    for tool in ["antigravity", "codebuddy", "open_code", "codex", "claude_code", "pi"] {
        let adapter = registry.get(tool).unwrap();
        for pass in ["cold", "warm"] {
            let start = std::time::Instant::now();
            let sources = adapter.history_sources(&home);
            let discovery_ms = start.elapsed().as_millis();
            let report = scan_adapter_sources(&db, adapter, sources);
            eprintln!("history {tool} {pass}: discovery={discovery_ms}ms total={}ms sources={} failed={}", start.elapsed().as_millis(), report.source_count, report.failed_count);
            assert_eq!(report.failed_count, 0);
        }
    }
}

#[test]
#[ignore = "read-only local performance check; native files are read, index is temporary"]
fn performance_readonly_local() {
    let home = dirs::home_dir().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("performance.db")).unwrap();
    let registry = Registry::builtins();
    for adapter in registry.iter().filter(|adapter| adapter.history_supported()) {
        for pass in ["cold", "warm"] {
            let start = std::time::Instant::now();
            let sources = adapter.history_sources(&home);
            let discovery_ms = start.elapsed().as_millis();
            let report = scan_adapter_sources(&db, adapter, sources);
            eprintln!("history {} {pass}: discovery={discovery_ms}ms total={}ms sources={} failed={}",
                adapter.id(), start.elapsed().as_millis(), report.source_count, report.failed_count);
        }
    }
    let start = std::time::Instant::now();
    let sessions = list(&db, &HistoryFilter::default()).unwrap();
    eprintln!("session list: {}ms rows={}", start.elapsed().as_millis(), sessions.len());
    let start = std::time::Instant::now();
    let _ = usage_report(&db, &HistoryFilter::default()).unwrap();
    eprintln!("usage report: {}ms", start.elapsed().as_millis());
    for id in ["zcode", "deepseek", "qoder_cn", "kimi_code", "codebuddy"] {
        let start = std::time::Instant::now();
        let probe = crate::native::adapter::probe_registered_summary(&registry, id, None, &home, None, crate::native::adapter::Scope::Global).unwrap();
        eprintln!("probe {id}: {}ms installed={} version={:?}", start.elapsed().as_millis(), probe.selected_path.is_some(), probe.installations.first().and_then(|i| i.version.as_deref()));
        if registry.get(id).unwrap().plugins().is_none() { continue; }
        let target = crate::resources::plugins::PluginTarget { tool_id: id.into(), scope: crate::native::adapter::Scope::Global, project_path: None, context_id: None };
        let start = std::time::Instant::now();
        let plugins = crate::resources::plugins::scan(&db, &home, &target);
        eprintln!("plugins {id}: {}ms entries={:?}", start.elapsed().as_millis(), plugins.as_ref().ok().map(|p| p.entries.len()));
        assert!(plugins.is_ok(), "plugin scan failed: {id}");
        if registry.get(id).unwrap().agents().is_some() {
            let start = std::time::Instant::now();
            let agents = crate::resources::agents::scan(&db, &home, &target);
            eprintln!("agents {id}: {}ms entries={:?}", start.elapsed().as_millis(), agents.as_ref().ok().map(|a| a.entries.len()));
            assert!(agents.is_ok(), "agent scan failed: {id}");
        }
    }
}

#[test]
#[ignore = "read-only local refresh benchmark; writes only a temporary index"]
fn performance_refresh_readonly_local() {
    let home = dirs::home_dir().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("refresh.db")).unwrap();
    let registry = Registry::builtins();
    let managed: Vec<_> = registry.iter().map(|adapter| adapter.id().to_owned()).collect();
    for pass in ["cold-index", "unchanged", "unchanged-repeat"] {
        let start = std::time::Instant::now();
        let reports = refresh_controlled(&db, &registry, &home, &managed, &|| false).unwrap();
        eprintln!("refresh {pass}: {}ms sources={} failed={}", start.elapsed().as_millis(),
            reports.iter().map(|report| report.source_count).sum::<usize>(),
            reports.iter().map(|report| report.failed_count).sum::<usize>());
        let start = std::time::Instant::now();
        let report = usage_report(&db, &HistoryFilter::default()).unwrap();
        eprintln!("report {pass}: {}ms records={} sessions={}", start.elapsed().as_millis(),
            report.totals.usage_records, report.totals.sessions);
    }
}

pub fn check_cancelled(cancelled: &dyn Fn() -> bool) -> Result<(), String> {
    if cancelled() { Err("扫描已取消，原索引已保留".into()) } else { Ok(()) }
}

/// Native history paths are read-only; do not cross a link/junction into a
/// different tree. Missing leaves are allowed for discovery of empty stores.
pub(crate) fn check_source_path(path: &Path) -> Result<(), String> {
    for ancestor in path.ancestors() {
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) => {
                #[cfg(windows)]
                let reparse = { use std::os::windows::fs::MetadataExt; metadata.file_attributes() & 0x400 != 0 };
                #[cfg(not(windows))]
                let reparse = false;
                if (metadata.file_type().is_symlink() || reparse) && !crate::path_policy::is_platform_directory_alias(ancestor) {
                    return Err("会话路径包含链接，已跳过".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

pub fn source_fingerprint_controlled(path: &Path, cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    check_cancelled(cancelled)?;
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if metadata.file_type().is_symlink() {
        return Err("会话源为符号链接，已跳过".into());
    }
    let modified = metadata
        .modified()
        .ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    // History caching uses metadata, including change-time so a same-size edit
    // with a restored mtime is still re-indexed. Native write/CAS hashes are separate.
    let changed = source_change_time(path, &metadata, cancelled)?;
    Ok(format!("m3:{}:{modified}:{changed}", metadata.len()))
}

fn source_change_time(_path: &Path, metadata: &fs::Metadata, _cancelled: &dyn Fn() -> bool) -> Result<String, String> {
    #[cfg(windows)] {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::fs::OpenOptionsExt;
        #[repr(C)] struct BasicInfo { creation:i64, accessed:i64, written:i64, changed:i64, attributes:u32 }
        #[link(name="kernel32")] unsafe extern "system" {
            fn GetFileInformationByHandleEx(handle:*mut std::ffi::c_void, class:i32, info:*mut std::ffi::c_void, size:u32) -> i32;
        }
        // Query change-time without opening the log for content reads. On
        // Windows a data-access open can trigger antivirus work for each log.
        let file = fs::OpenOptions::new().access_mode(0x80) // FILE_READ_ATTRIBUTES
            .custom_flags(0x0020_0000) // FILE_FLAG_OPEN_REPARSE_POINT
            .open(_path).map_err(|e| e.to_string())?;
        let mut info = BasicInfo {creation:0,accessed:0,written:0,changed:0,attributes:0};
        if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), 0, (&mut info as *mut BasicInfo).cast(), std::mem::size_of::<BasicInfo>() as u32) } != 0 {
            return Ok(info.changed.to_string());
        }
    }
    #[cfg(unix)] {
        use std::os::unix::fs::MetadataExt;
        return Ok(format!("{}:{}",metadata.ctime(),metadata.ctime_nsec()));
    }
    // Fail over to content hashing when the filesystem cannot report change-time.
    #[allow(unreachable_code)] {
        let _ = metadata;
        let mut file = fs::File::open(_path).map_err(|e| e.to_string())?;
        let mut digest = Sha256::new(); let mut buffer = [0u8;64*1024];
        loop { check_cancelled(_cancelled)?; let count = file.read(&mut buffer).map_err(|e| e.to_string())?; if count == 0 {break;} digest.update(&buffer[..count]); }
        Ok(crate::hex_lower(&digest.finalize()))
    }
}

pub fn discover_jsonl(
    root: &Path,
    accept: impl Fn(&Path) -> bool,
) -> Result<Vec<HistorySource>, String> {
    discover_jsonl_with(root, accept, source_fingerprint)
}

pub fn discover_jsonl_controlled(root: &Path, accept: impl Fn(&Path) -> bool, cancelled: &dyn Fn() -> bool) -> Result<Vec<HistorySource>, String> {
    discover_jsonl_controlled_in(root, accept, cancelled, |_| true)
}

/// `descend` returns false for directories that are not session containers.
/// Child-log directories stay out of this walk so a listing failure there does
/// not fail discovery of the parent session or look like a missing session.
pub(crate) fn discover_jsonl_controlled_in(
    root: &Path,
    accept: impl Fn(&Path) -> bool,
    cancelled: &dyn Fn() -> bool,
    descend: impl Fn(&Path) -> bool,
) -> Result<Vec<HistorySource>, String> {
    discover_jsonl_with_control(root, accept, |path| source_fingerprint_controlled(path, cancelled), cancelled, &descend)
}

pub(crate) fn discover_jsonl_with(
    root: &Path,
    accept: impl Fn(&Path) -> bool,
    fingerprint: impl Fn(&Path) -> Result<String, String>,
) -> Result<Vec<HistorySource>, String> {
    discover_jsonl_with_control(root, accept, fingerprint, &|| false, &|_| true)
}

pub(crate) fn discover_jsonl_with_control(
    root: &Path,
    accept: impl Fn(&Path) -> bool,
    fingerprint: impl Fn(&Path) -> Result<String, String>,
    cancelled: &dyn Fn() -> bool,
    descend: &dyn Fn(&Path) -> bool,
) -> Result<Vec<HistorySource>, String> {
    check_cancelled(cancelled)?;
    if !root.exists() {
        return Ok(Vec::new());
    }
    if !root.is_dir() || root.is_symlink() {
        return Err("会话根目录不可读取".into());
    }
    let mut pending = vec![(root.to_path_buf(), 0usize)];
    let mut sources = Vec::new();
    while let Some((directory, depth)) = pending.pop() {
        check_cancelled(cancelled)?;
        for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
            check_cancelled(cancelled)?;
            let entry = entry.map_err(|error| error.to_string())?;
            let file_type = entry.file_type().map_err(|error| error.to_string())?;
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() && depth < 5 && descend(&path) {
                pending.push((path, depth + 1));
            } else if file_type.is_file() && accept(&path) {
                let checked = fingerprint(&path);
                check_cancelled(cancelled)?;
                sources.push(HistorySource { native_title: None,
                    fingerprint: checked.as_ref().cloned().unwrap_or_default(),
                    fingerprint_error: checked.err(),
                    path,
                    native_id: None,
                });
                if sources.len() > MAX_SOURCES {
                    return Err("会话源超过 5000 个，本次未删除旧索引".into());
                }
            }
        }
    }
    Ok(sources)
}

pub fn read_jsonl(
    source: &HistorySource,
    consume: impl FnMut(usize, Value),
) -> Result<bool, String> {
    read_jsonl_controlled(source, &|| false, consume)
}

pub fn read_jsonl_controlled(source: &HistorySource, cancelled: &dyn Fn() -> bool, consume: impl FnMut(usize, Value)) -> Result<bool, String> {
    read_jsonl_filtered(source, cancelled, |_| false, consume)
}

/// Streams every row. `skip` sees at most the first `LINE_PREFIX_BYTES` of a row and
/// may drop rows that are known to carry neither text nor usage (tool output, compaction
/// snapshots) without allocating or parsing them. Row indexes still count skipped rows,
/// so line-based ids stay stable.
pub fn read_jsonl_filtered(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
    skip: impl Fn(&[u8]) -> bool,
    consume: impl FnMut(usize, Value),
) -> Result<bool, String> {
    read_jsonl_fields(source, cancelled, skip, None, consume)
}

/// Adapters can retain only the top-level fields their parser consumes. Ignored
/// subtrees are validated without allocating Value trees for tool/debug payloads.
pub fn read_jsonl_fields(
    source: &HistorySource,
    cancelled: &dyn Fn() -> bool,
    skip: impl Fn(&[u8]) -> bool,
    fields: Option<&[&str]>,
    mut consume: impl FnMut(usize, Value),
) -> Result<bool, String> {
    check_cancelled(cancelled)?;
    let size = fs::metadata(&source.path)
        .map_err(|error| error.to_string())?
        .len();
    if size > MAX_SOURCE_BYTES {
        return Err("会话文件超过 8 GiB，未读取".into());
    }
    let file = fs::File::open(&source.path).map_err(|error| error.to_string())?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut partial = false;
    let mut line = Vec::new();
    let mut index = 0usize;
    loop {
        check_cancelled(cancelled)?;
        let row = read_row(&mut reader, &mut line, &skip, |line| {
            let text = line.strip_suffix(b"\r").unwrap_or(line);
            if !text.iter().all(u8::is_ascii_whitespace) {
                match parse_json_fields(text, fields) {
                    Ok(value) => consume(index, value),
                    Err(_) => partial = true,
                }
            }
        }).map_err(|error| error.to_string())?;
        match row {
            Row::End => break,
            Row::Skipped | Row::Kept => {}
            Row::TooLong => partial = true,
        }
        if line.capacity() > MAX_RETAINED_LINE_BYTES {
            // A single large row should not pin its allocation for the rest
            // of the file, especially with several parsers running in parallel.
            line = Vec::new();
        }
        index += 1;
    }
    check_cancelled(cancelled)?;
    Ok(partial)
}

fn parse_json_fields(text: &[u8], fields: Option<&[&str]>) -> Result<Value, serde_json::Error> {
    use serde::de::{DeserializeSeed, IgnoredAny, MapAccess, Visitor};
    let Some(fields) = fields else { return serde_json::from_slice(text); };
    struct Selected<'a>(&'a [&'a str]);
    impl<'de> Visitor<'de> for Selected<'_> {
        type Value = Value;
        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result { formatter.write_str("a history JSON object") }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
            let mut result = serde_json::Map::new();
            while let Some(key) = map.next_key::<String>()? {
                if self.0.contains(&key.as_str()) { result.insert(key, map.next_value()?); }
                else { map.next_value::<IgnoredAny>()?; }
            }
            Ok(Value::Object(result))
        }
    }
    impl<'de> DeserializeSeed<'de> for Selected<'_> {
        type Value = Value;
        fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> { deserializer.deserialize_map(self) }
    }
    let mut deserializer = serde_json::Deserializer::from_slice(text);
    let value = Selected(fields).deserialize(&mut deserializer)?;
    deserializer.end()?;
    Ok(value)
}

enum Row {
    End,
    Kept,
    Skipped,
    TooLong,
}

fn read_row(
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
    skip: &dyn Fn(&[u8]) -> bool,
    consume: impl FnOnce(&[u8]),
) -> std::io::Result<Row> {
    line.clear();
    let mut read_any = false;
    let mut checked = false;
    let mut dropped = None;
    loop {
        let buffer = match reader.fill_buf() {
            Ok(buffer) => buffer,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if buffer.is_empty() {
            break;
        }
        read_any = true;
        let newline = memchr::memchr(b'\n', buffer);
        let end = newline.unwrap_or(buffer.len());
        // Most rows fit in the reader buffer. Parse them in place. The scratch
        // vector is only needed when a row crosses a reader-buffer boundary.
        if !checked && line.is_empty() && dropped.is_none() && newline.is_some() {
            let row = if skip(&buffer[..end.min(LINE_PREFIX_BYTES)]) {
                Row::Skipped
            } else if end > MAX_LINE_BYTES {
                Row::TooLong
            } else {
                consume(&buffer[..end]);
                Row::Kept
            };
            reader.consume(end + 1);
            return Ok(row);
        }
        if dropped.is_none() {
            let prefix_end = if checked { 0 } else { end.min(LINE_PREFIX_BYTES.saturating_sub(line.len())) };
            line.extend_from_slice(&buffer[..prefix_end]);
            if !checked && (newline.is_some() || line.len() >= LINE_PREFIX_BYTES) {
                checked = true;
                if skip(&line[..line.len().min(LINE_PREFIX_BYTES)]) {
                    dropped = Some(Row::Skipped);
                }
            }
            if dropped.is_none() { line.extend_from_slice(&buffer[prefix_end..end]); }
            if line.len() > MAX_LINE_BYTES {
                dropped = Some(Row::TooLong);
            }
            if dropped.is_some() {
                line.clear();
            }
        }
        reader.consume(newline.map_or(end, |at| at + 1));
        if newline.is_some() {
            break;
        }
    }
    if !read_any {
        return Ok(Row::End);
    }
    if let Some(row) = dropped {
        return Ok(row);
    }
    if !checked && skip(line) {
        return Ok(Row::Skipped);
    }
    consume(line);
    Ok(Row::Kept)
}

pub(crate) fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    find_bytes(haystack, needle).is_some()
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    memchr::memmem::find(haystack, needle)
}

/// The string that follows the first occurrence of `marker` (for example `"type":"`).
pub(crate) fn raw_string_after<'a>(raw: &'a [u8], marker: &[u8]) -> Option<&'a [u8]> {
    let start = find_bytes(raw, marker)? + marker.len();
    let length = memchr::memchr(b'"', &raw[start..])?;
    Some(&raw[start..start + length])
}

fn stable_id(tool: &str, key: &str) -> String {
    crate::hex_lower(&Sha256::digest(format!("{tool}:{key}").as_bytes()))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanStatus {
    pub tool_id: String,
    pub scanned_at: i64,
    pub source_count: usize,
    pub failed_count: usize,
    pub incomplete: bool,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySession {
    pub id: String,
    pub tool_id: String,
    pub native_id: Option<String>,
    pub title: String,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub project_id: Option<String>,
    pub started_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub favorite: bool,
    pub partial: bool,
    pub stale: bool,
    pub message_count: usize,
    pub usage_count: usize,
}

/// What a recorded session lacks to be continued. The UI picks the way out from this
/// instead of reading the message.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ResumeBlock {
    MissingId,
    MissingDirectory,
    SourceUnreadable,
}

/// A refused resume plan. `stage` is set when the launch planner refused it.
#[derive(Debug)]
pub struct ResumePlanError {
    pub stage: Option<crate::launch::LaunchStage>,
    pub message: String,
}

impl From<String> for ResumePlanError {
    fn from(message: String) -> Self {
        Self { stage: None, message }
    }
}

impl From<&str> for ResumePlanError {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

/// A missing directory has the same way out as one the launch planner cannot open; the other blocks
/// are not a launch stage.
impl From<ResumeBlock> for ResumePlanError {
    fn from(block: ResumeBlock) -> Self {
        let stage = (block == ResumeBlock::MissingDirectory).then_some(crate::launch::LaunchStage::ProjectDirectory);
        Self { stage, message: block.reason() }
    }
}

impl From<crate::launch::LaunchPlanError> for ResumePlanError {
    fn from(error: crate::launch::LaunchPlanError) -> Self {
        Self { stage: Some(error.stage), message: error.message }
    }
}

impl std::fmt::Display for ResumePlanError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryDetail {
    pub session: HistorySession,
    pub messages: Vec<HistoryMessage>,
    pub usage: Vec<UsageEvent>,
    /// Direct child sessions. Export omits this so child bodies stay out of the file.
    pub children: Vec<ChildSession>,
    pub resume_reason: Option<String>,
    pub resume_block: Option<ResumeBlock>,
    pub original_cwd_missing: bool,
    pub effective_cwd: Option<String>,
    pub totals: report::UsageTotals,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFilter {
    pub tool_id: Option<String>,
    pub model: Option<String>,
    pub project_id: Option<String>,
    pub search: Option<String>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    #[serde(default)]
    pub favorite_only: bool,
    pub tools: Option<Vec<String>>,
    /// Optional result cap for lightweight consumers such as the command palette.
    /// The records page leaves this unset so its existing infinite rendering and
    /// filtering behavior stays unchanged.
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPrice {
    pub tool_id: String,
    pub model: String,
    pub currency: String,
    pub input_per_million: f64,
    pub output_per_million: f64,
    pub cache_read_per_million: f64,
    pub cache_write_per_million: f64,
    pub source: String,
    pub updated_at: i64,
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// Projects are matched to session directories once per scan instead of once per row.
fn project_paths(conn: &Connection) -> Result<HashMap<String, String>, String> {
    let mut statement = conn
        .prepare("SELECT id, path FROM projects WHERE path IS NOT NULL")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(|error| error.to_string())?;
    let mut paths = HashMap::new();
    for row in rows {
        let (id, path) = row.map_err(|error| error.to_string())?;
        paths.entry(path.to_ascii_lowercase()).or_insert(id);
    }
    Ok(paths)
}

pub(crate) fn model_label(model: Option<String>) -> Option<String> {
    let model = model?;
    let label = usage::stored_model_id(model.trim());
    (!label.is_empty()).then_some(label)
}

/// Claude Code writes `<synthetic>` on local command and placeholder rows. Those are not model calls.
fn billable_usage_model(model: Option<&str>) -> bool {
    model != Some("<synthetic>")
}

const MAX_CHILD_DEPTH: usize = 32;
const MAX_CHILD_NODES: usize = 2_000;

fn clean_label(value: Option<&str>) -> Option<String> {
    value.map(str::trim).filter(|text| !text.is_empty()).map(|text| text.chars().take(256).collect())
}

fn valid_child_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 512 && key.chars().all(|ch| !ch.is_control())
}

fn sanitize_attributions(items: Vec<UsageAttribution>) -> Vec<UsageAttribution> {
    items
        .into_iter()
        .map(|item| UsageAttribution {
            kind: item.kind,
            name: clean_label(item.name.as_deref()),
            session_key: item.session_key.as_deref().map(str::trim).filter(|key| !key.is_empty()).map(str::to_owned),
        })
        .collect()
}

fn bound_messages(messages: &[HistoryMessage], partial: &mut bool) -> Vec<HistoryMessage> {
    let mut bounded = Vec::new();
    for message in messages {
        if bounded.len() >= MAX_MESSAGES {
            *partial = true;
            break;
        }
        let mut text = message.text.clone();
        if text.trim().is_empty() {
            continue;
        }
        if text.chars().count() > MAX_MESSAGE_CHARS {
            text = text.chars().take(MAX_MESSAGE_CHARS).collect();
            *partial = true;
        }
        bounded.push(HistoryMessage { text, ..message.clone() });
    }
    bounded
}

/// Child bodies stay on the parent row's own JSON. They do not become sessions or usage rows.
fn sanitize_children(
    nodes: &[ChildSession],
    partial: &mut bool,
    seen: &mut HashSet<String>,
    depth: usize,
    count: &mut usize,
) -> Result<Vec<ChildSession>, String> {
    if depth > MAX_CHILD_DEPTH {
        *partial = true;
        return Ok(Vec::new());
    }
    let mut stored = Vec::new();
    for node in nodes {
        if *count >= MAX_CHILD_NODES {
            *partial = true;
            break;
        }
        let key = node.key.trim();
        if !valid_child_key(key) {
            return Err("子会话内部键无效".into());
        }
        if !seen.insert(key.to_owned()) {
            return Err("子会话内部键重复".into());
        }
        *count += 1;
        let children = sanitize_children(&node.children, partial, seen, depth + 1, count)?;
        stored.push(ChildSession {
            key: key.to_owned(),
            name: clean_label(node.name.as_deref()),
            messages: if node.readable { bound_messages(&node.messages, partial) } else { Vec::new() },
            readable: node.readable,
            children,
        });
    }
    Ok(stored)
}

fn prepare_stored_session(parsed: &mut ParsedSession) -> Result<(), String> {
    let nodes = std::mem::take(&mut parsed.children);
    let mut seen = HashSet::new();
    let mut count = 0;
    parsed.children = sanitize_children(&nodes, &mut parsed.partial, &mut seen, 0, &mut count)?;
    for event in &mut parsed.usage {
        event.attributions = sanitize_attributions(std::mem::take(&mut event.attributions));
    }
    Ok(())
}

/// A missing attribution field is unknown and has no child jump. Names are not invented.
fn present_usage(usage: Vec<UsageEvent>) -> Vec<UsageEvent> {
    usage
        .into_iter()
        .map(|mut event| {
            event.attributions = sanitize_attributions(std::mem::take(&mut event.attributions));
            if event.attributions.is_empty() {
                event.attributions.push(UsageAttribution { kind: AgentKind::Unknown, name: None, session_key: None });
            }
            event
        })
        .collect()
}

fn present_children(nodes: Vec<ChildSession>) -> Vec<ChildSession> {
    nodes
        .into_iter()
        .filter_map(|mut node| {
            let key = node.key.trim().to_owned();
            if !valid_child_key(&key) {
                return None;
            }
            if !node.readable {
                node.messages.clear();
            }
            node.key = key;
            node.name = clean_label(node.name.as_deref());
            node.children = present_children(node.children);
            Some(node)
        })
        .collect()
}

fn decode_children(raw: Option<&str>) -> Result<Vec<ChildSession>, String> {
    match raw.map(str::trim).filter(|text| !text.is_empty()) {
        None => Ok(Vec::new()),
        Some(text) => serde_json::from_str::<Vec<ChildSession>>(text)
            .map(present_children)
            .map_err(|_| "子会话缓存损坏".into()),
    }
}

#[cfg(test)]
fn store_session(
    conn: &Connection,
    tool: &str,
    source: &HistorySource,
    parsed: &ParsedSession,
    projects: &HashMap<String, String>,
) -> Result<(), String> {
    let encoded = EncodedSession::new(parsed.clone())?;
    store_encoded_session(conn, tool, source, &encoded, projects)
}

/// The stored columns of one usage event, without its keys.
#[derive(PartialEq)]
struct UsageRow {
    model: Option<String>,
    timestamp: Option<i64>,
    input: Option<i64>,
    output: Option<i64>,
    cache_read: Option<i64>,
    cache_write: Option<i64>,
    input_includes_cache: i64,
    request_count: Option<i64>,
    native_usage: Option<String>,
    native_cost_usd: Option<f64>,
}

fn stored_usage(conn: &Connection, session: &str) -> rusqlite::Result<HashMap<String, UsageRow>> {
    let mut statement = conn.prepare_cached(
        "SELECT event_id,model,timestamp,input,output,cache_read,cache_write,input_includes_cache,request_count,native_usage_json,native_cost_usd
         FROM history_usage WHERE session_id = ?1",
    )?;
    let rows = statement.query_map([session], |row| {
        Ok((row.get(0)?, UsageRow {
            model: row.get(1)?,
            timestamp: row.get(2)?,
            input: row.get(3)?,
            output: row.get(4)?,
            cache_read: row.get(5)?,
            cache_write: row.get(6)?,
            input_includes_cache: row.get(7)?,
            request_count: row.get(8)?,
            native_usage: row.get(9)?,
            native_cost_usd: row.get(10)?,
        }))
    })?;
    rows.collect()
}

fn store_encoded_session(
    conn: &Connection,
    tool: &str,
    source: &HistorySource,
    encoded: &EncodedSession,
    projects: &HashMap<String, String>,
) -> Result<(), String> {
    let parsed = &encoded.metadata;
    let key = source.key();
    let id = stable_id(tool, &key);
    let project_id = parsed
        .cwd
        .as_deref()
        .and_then(|cwd| projects.get(&cwd.to_ascii_lowercase()).cloned());
    let session_model = model_label(parsed.model.clone());
    conn.execute(
        "INSERT INTO history_sessions (id, tool, source_key, source_path, source_fingerprint, native_id, title, cwd, model, started_at, updated_at, messages_json, usage_json, children_json, message_count, usage_count, partial, stale, project_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,0,?18)
         ON CONFLICT(id) DO UPDATE SET source_fingerprint=excluded.source_fingerprint, native_id=excluded.native_id,
         title=excluded.title, cwd=excluded.cwd, model=excluded.model, started_at=excluded.started_at,
         updated_at=excluded.updated_at, messages_json=excluded.messages_json, usage_json=excluded.usage_json,
         children_json=excluded.children_json,
         message_count=excluded.message_count, usage_count=excluded.usage_count,
         partial=excluded.partial, stale=0, project_id=COALESCE(history_sessions.project_id, excluded.project_id)",
        params![id,tool,key,source.path.display().to_string(),source.fingerprint,parsed.native_id,parsed.title,
            parsed.cwd,session_model,parsed.started_at,parsed.updated_at,encoded.messages,encoded.usage,encoded.children,
            encoded.message_count as i64,parsed.usage.len() as i64,parsed.partial as i64,project_id])
        .map_err(|error| error.to_string())?;
    // A long session has thousands of events and four indexes to maintain. Reading it again
    // mostly finds the same events, so only the differences are written.
    let mut previous = stored_usage(conn, &id).map_err(|error| error.to_string())?;
    let mut insert = conn
        .prepare_cached(
            "INSERT OR REPLACE INTO history_usage (session_id,event_id,tool,model,timestamp,input,output,cache_read,cache_write,input_includes_cache,request_count,native_usage_json,native_cost_usd)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        )
        .map_err(|error| error.to_string())?;
    for event in &parsed.usage {
        if event.native_usage.as_ref().is_some_and(|usage| !usage.valid()) {
            return Err("原生单位用量无效".into());
        }
        let model = model_label(event.model.clone());
        if !billable_usage_model(model.as_deref()) {
            continue;
        }
        let row = UsageRow {
            model,
            timestamp: event.timestamp,
            input: event.input.map(|value| value as i64),
            output: event.output.map(|value| value as i64),
            cache_read: event.cache_read.map(|value| value as i64),
            cache_write: event.cache_write.map(|value| value as i64),
            input_includes_cache: event.input_includes_cache as i64,
            request_count: event.request_count.map(|value| value.min(i64::MAX as u64) as i64),
            native_usage: event.native_usage.as_ref().map(serde_json::to_string).transpose().map_err(|error| error.to_string())?,
            native_cost_usd: event.native_cost_usd,
        };
        // A repeated id is absent the second time, so its last event is written as before.
        if previous.remove(&event.id).is_some_and(|stored| stored == row) {
            continue;
        }
        insert
            .execute(params![
                id,
                event.id,
                tool,
                row.model,
                row.timestamp,
                row.input,
                row.output,
                row.cache_read,
                row.cache_write,
                row.input_includes_cache,
                row.request_count,
                row.native_usage,
                row.native_cost_usd
            ])
            .map_err(|error| error.to_string())?;
    }
    let mut remove = conn
        .prepare_cached("DELETE FROM history_usage WHERE session_id = ?1 AND event_id = ?2")
        .map_err(|error| error.to_string())?;
    for event in previous.keys() {
        remove.execute(params![id, event]).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn cached_fingerprints(conn: &Connection, tool: &str) -> Result<HashMap<String, (String, bool)>, String> {
    let mut statement = conn
        .prepare("SELECT source_key, source_fingerprint, stale FROM history_sessions WHERE tool = ?1")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([tool], |row| {
            Ok((row.get::<_, String>(0)?, (row.get::<_, String>(1)?, row.get::<_, i64>(2)? != 0)))
        })
        .map_err(|error| error.to_string())?;
    rows.collect::<Result<HashMap<_, _>, _>>()
        .map_err(|error| error.to_string())
}

#[cfg(test)]
fn scan_adapter_sources(
    db: &Database,
    adapter: &dyn CliAdapter,
    discovered: Result<Vec<HistorySource>, String>,
) -> ScanStatus {
    scan_adapter_sources_controlled(db, adapter, discovered, &|| false)
}

const CANCELLED_DETAIL: &str = "扫描已取消，原索引已保留";
const WRITE_BATCH: usize = 64;

/// Writes sessions from the front of `batch` until the slice is used up, and returns how many
/// it took with the sources that failed. Every slice is one transaction and a session is never
/// split, so a stop between slices leaves whole sessions; the rest keep their old fingerprint
/// and are read again by the next scan.
fn write_slice(
    db: &Database,
    tool: &str,
    sources: &[HistorySource],
    projects: &HashMap<String, String>,
    batch: &[(usize, ParsedFile)],
) -> Result<(usize, Vec<(String, String)>), String> {
    db.with_background_connection(|conn| {
        let started = std::time::Instant::now();
        let mut transaction = conn.transaction().map_err(|error| error.to_string())?;
        let mut failures = Vec::new();
        let mut taken = 0;
        for (index, parsed) in batch {
            let source = &sources[*index];
            let outcome = parsed.as_ref().map_err(String::clone).and_then(|encoded| {
                let savepoint = transaction.savepoint().map_err(|error| error.to_string())?;
                store_encoded_session(&savepoint, tool, source, encoded, projects)?;
                savepoint.commit().map_err(|error| error.to_string())
            });
            if let Err(error) = outcome {
                failures.push((source.key(), error));
            }
            taken += 1;
            if started.elapsed() >= WRITE_SLICE {
                break;
            }
        }
        transaction.commit().map_err(|error| error.to_string())?;
        Ok((taken, failures))
    })
}

/// Sessions are parsed on worker threads and written by this thread in batched
/// transactions, so one slow file does not hold up the others and the database
/// is not committed once per session.
fn parse_and_store(
    db: &Database,
    adapter: &dyn CliAdapter,
    sources: &[HistorySource],
    projects: &HashMap<String, String>,
    cancelled: &(dyn Fn() -> bool + Sync),
    progress: &dyn Fn(usize),
) -> Result<Vec<(String, String)>, ()> {
    let mut failures = Vec::new();
    if sources.is_empty() {
        return Ok(failures);
    }
    let workers = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4)
        .clamp(1, 8)
        .min(sources.len());
    let next = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let halted = || stop.load(Ordering::Relaxed) || cancelled();
    let (sender, receiver) = std::sync::mpsc::sync_channel::<(usize, ParsedFile)>(workers * 2);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            let sender = sender.clone();
            let (next, halted) = (&next, &halted);
            scope.spawn(move || loop {
                let index = next.fetch_add(1, Ordering::Relaxed);
                if index >= sources.len() || halted() {
                    break;
                }
                let parsed = adapter.parse_history_controlled(&sources[index], halted).and_then(EncodedSession::new);
                if sender.send((index, parsed)).is_err() {
                    break;
                }
            });
        }
        drop(sender);
        let mut done = 0usize;
        let mut aborted = false;
        while let Ok(first) = receiver.recv() {
            let mut batch = vec![first];
            // Give concurrent parsers a short, bounded window to fill a write
            // batch instead of fsyncing a separate transaction for each file.
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(4);
            let encoded_size = |item: &(usize, ParsedFile)| {
                item.1.as_ref().map_or(0, EncodedSession::bytes)
            };
            let mut bytes = encoded_size(&batch[0]);
            while batch.len() < WRITE_BATCH && bytes < 16 * 1024 * 1024 && !cancelled() {
                match receiver.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
                    Ok(item) => { bytes += encoded_size(&item); batch.push(item); }
                    Err(_) => break,
                }
            }
            let mut rest = batch.as_slice();
            while !rest.is_empty() {
                if cancelled() {
                    aborted = true;
                    break;
                }
                let taken = match write_slice(db, adapter.id(), sources, projects, rest) {
                    Ok((taken, slice_failures)) => {
                        failures.extend(slice_failures);
                        taken
                    }
                    Err(error) => {
                        failures.extend(rest.iter().map(|(index, _)| (sources[*index].key(), error.clone())));
                        rest.len()
                    }
                };
                done += taken;
                progress(done);
                rest = &rest[taken..];
            }
            if aborted {
                break;
            }
        }
        if aborted {
            stop.store(true, Ordering::Relaxed);
        }
        drop(receiver);
        if aborted { Err(()) } else { Ok(failures) }
    })
}

fn scan_adapter_sources_controlled(db: &Database, adapter: &dyn CliAdapter, discovered: Result<Vec<HistorySource>, String>, cancelled: &(impl Fn() -> bool + Sync)) -> ScanStatus {
    let mut report = ScanStatus {
        tool_id: adapter.id().into(),
        scanned_at: now_ms(),
        source_count: 0,
        failed_count: 0,
        incomplete: false,
        detail: String::new(),
    };
    let sources = match discovered {
        Ok(sources) => sources,
        Err(error) => {
            report.incomplete = true;
            report.failed_count = 1;
            report.detail = error;
            return report;
        }
    };
    report.source_count = sources.len();
    let (cached, projects) = match db.with_read_connection(|conn| Ok((cached_fingerprints(conn, adapter.id())?, project_paths(conn)?))) {
        Ok(value) => value,
        Err(error) => {
            report.incomplete = true;
            report.detail = error;
            return report;
        }
    };
    let seen: HashSet<String> = sources.iter().map(HistorySource::key).collect();
    let mut failures = Vec::new();
    let mut pending = Vec::new();
    for source in sources {
        if let Some(error) = source.fingerprint_error.as_ref() {
            failures.push((source.key(), format!("{}：{error}", source.path.display())));
            continue;
        }
        let unchanged = source.fingerprint != "0"
            && !source.fingerprint.is_empty()
            && cached.get(&source.key()).is_some_and(|(fingerprint, stale)| {
                !stale && history_fingerprints_match(fingerprint, &source.fingerprint)
            });
        if !unchanged {
            pending.push(source);
        }
    }
    let settled = report.source_count - pending.len();
    let total = report.source_count;
    set_scan_progress(true, adapter.id(), settled, total);
    let progress = |done: usize| set_scan_progress(true, adapter.id(), settled + done, total);
    let parsed = parse_and_store(db, adapter, &pending, &projects, cancelled, &progress);
    if cancelled() || parsed.is_err() {
        report.incomplete = true;
        report.detail = CANCELLED_DETAIL.into();
        return report;
    }
    failures.extend(parsed.unwrap_or_default().into_iter().filter(|(_, error)| error != EMPTY_SESSION));
    report.failed_count = failures.len();
    if !failures.is_empty() {
        report.incomplete = true;
        // The records page shows every failed source, not only the first one.
        // `key` is `path#native-id`; parse errors do not name the file, while a
        // fingerprint error already starts with its path.
        const MAX_FAILURE_DETAILS: usize = 40;
        let mut lines: Vec<String> = failures
            .iter()
            .take(MAX_FAILURE_DETAILS)
            .map(|(key, error)| {
                let path = key.split('#').next().unwrap_or(key);
                if error.contains(path) {
                    error.clone()
                } else {
                    format!("{path}：{error}")
                }
            })
            .collect();
        if failures.len() > MAX_FAILURE_DETAILS {
            lines.push(format!(
                "另有 {} 个失败来源未展开",
                failures.len() - MAX_FAILURE_DETAILS
            ));
        }
        report.detail = lines.join("\n");
    }
    let failed: Vec<&str> = failures.iter().map(|(key, _)| key.as_str()).collect();
    let removed: Vec<&str> = cached.keys().filter(|key| !seen.contains(*key)).map(String::as_str).collect();
    if let Err(error) = settle_sources(db, "UPDATE history_sessions SET stale = 1 WHERE source_key = ?1", &failed, cancelled)
        .and_then(|()| settle_sources(db, "DELETE FROM history_sessions WHERE source_key = ?1", &removed, cancelled))
    {
        report.incomplete = true;
        report.detail = error;
    }
    report
}

/// Marks or removes index rows in slices. Deleting a session also deletes its usage rows, so a
/// removed directory with many sessions takes long. Each row stands alone: a stop part way
/// leaves the others for the next scan.
fn settle_sources(db: &Database, sql: &str, keys: &[&str], cancelled: &dyn Fn() -> bool) -> Result<(), String> {
    let mut rest = keys;
    while !rest.is_empty() {
        let taken = db.with_background_connection(|conn| {
            let started = std::time::Instant::now();
            let transaction = conn.transaction().map_err(|error| error.to_string())?;
            let mut taken = 0;
            for key in rest {
                check_cancelled(cancelled)?;
                transaction.execute(sql, [key]).map_err(|error| error.to_string())?;
                taken += 1;
                if started.elapsed() >= WRITE_SLICE {
                    break;
                }
            }
            transaction.commit().map_err(|error| error.to_string())?;
            Ok(taken)
        })?;
        rest = &rest[taken..];
    }
    Ok(())
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress { pub running: bool, pub tool_id: String, pub completed_sources: usize, pub total_sources: usize }
static SCAN_PROGRESS: std::sync::OnceLock<std::sync::Mutex<ScanProgress>> = std::sync::OnceLock::new();
fn set_scan_progress(running: bool, tool: &str, completed: usize, total: usize) {
    if let Ok(mut value) = SCAN_PROGRESS.get_or_init(Default::default).lock() { *value = ScanProgress {running,tool_id:tool.into(),completed_sources:completed,total_sources:total}; }
}
pub fn scan_progress() -> ScanProgress { SCAN_PROGRESS.get_or_init(Default::default).lock().map(|value| value.clone()).unwrap_or_default() }
fn history_fingerprints_match(cached: &str, current: &str) -> bool {
    cached == current
}
pub fn refresh(db: &Database, registry: &Registry, home: &Path) -> Result<Vec<ScanStatus>, String> {
    let managed: Vec<String> = CliId::ALL.iter().map(|tool| tool.stable_id().to_owned()).collect();
    refresh_controlled(db, registry, home, &managed, &|| false)
}
pub fn refresh_controlled(db: &Database, registry: &Registry, home: &Path, managed: &[String], cancelled: &(impl Fn() -> bool + Sync)) -> Result<Vec<ScanStatus>, String> {
    struct Finish;
    impl Drop for Finish { fn drop(&mut self) { let state = scan_progress(); set_scan_progress(false, &state.tool_id, state.completed_sources, state.total_sources); } }
    let _finish = Finish;
    let accounts = crate::accounts::list(db)?;
    let adapters: Vec<_> = registry.descriptors().into_iter()
        .filter(|descriptor| managed.iter().any(|tool| tool == descriptor.id))
        .filter_map(|descriptor| registry.get(descriptor.id))
        .filter(|adapter| adapter.history_supported())
        .collect();
    let mut reports = Vec::new();
    // Overlap independent native-directory reads with indexing. Keep only three
    // discoveries in flight and retain one database writer / bounded parser pool.
    for batch in adapters.chunks(3) {
        check_cancelled(cancelled)?;
        set_scan_progress(true, batch[0].id(), 0, 0);
        std::thread::scope(|scope| -> Result<(), String> {
            let handles: Vec<_> = batch.iter().map(|&adapter| {
                let accounts = &accounts;
                scope.spawn(move || -> Result<Vec<HistorySource>, String> {
                    check_cancelled(cancelled)?;
                    let _native = crate::accounts::selection::enter(None);
                    let mut sources = adapter.history_sources_controlled(home, cancelled)?;
                    for account in accounts.iter().filter(|account| account.tool_id == adapter.id()) {
                        for context in account.context.iter().chain(&account.retired_contexts) {
                            check_cancelled(cancelled)?;
                            crate::accounts::context::check_path(&context.root)?;
                            let _context = crate::accounts::selection::enter(Some(context.clone()));
                            sources.extend(adapter.history_sources_controlled(home, cancelled)?);
                        }
                    }
                    let mut seen = HashSet::new();
                    sources.retain(|source| seen.insert(source.key()));
                    Ok(sources)
                })
            }).collect();
            for (&adapter, handle) in batch.iter().zip(handles) {
                set_scan_progress(true, adapter.id(), 0, 0);
                let sources = handle.join().unwrap_or_else(|_| Err("会话来源读取中断，原索引已保留".into()));
                check_cancelled(cancelled)?;
                let report = scan_adapter_sources_controlled(db, adapter, sources, cancelled);
                check_cancelled(cancelled)?;
                db.with_connection(|conn| conn.execute(
                    "INSERT INTO history_scan_state (tool,scanned_at,source_count,failed_count,incomplete,detail) VALUES (?1,?2,?3,?4,?5,?6)
                     ON CONFLICT(tool) DO UPDATE SET scanned_at=excluded.scanned_at, source_count=excluded.source_count,
                     failed_count=excluded.failed_count, incomplete=excluded.incomplete, detail=excluded.detail",
                    params![report.tool_id,report.scanned_at,report.source_count as i64,report.failed_count as i64,report.incomplete as i64,report.detail])
                    .map(|_| ()).map_err(|error| error.to_string()))?;
                reports.push(report);
            }
            Ok(())
        })?;
    }
    Ok(reports)
}

pub fn scans(db: &Database) -> Result<Vec<ScanStatus>, String> {
    db.with_read_connection(|conn| {
        let mut statement = conn.prepare("SELECT tool,scanned_at,source_count,failed_count,incomplete,detail FROM history_scan_state ORDER BY tool")
            .map_err(|error| error.to_string())?;
        let rows = statement.query_map([],|row| Ok(ScanStatus { tool_id:row.get(0)?, scanned_at:row.get(1)?, source_count:row.get::<_,i64>(2)? as usize,
            failed_count:row.get::<_,i64>(3)? as usize, incomplete:row.get::<_,i64>(4)?!=0, detail:row.get(5)? }))
            .map_err(|error| error.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|error| error.to_string())?;
        Ok(rows)
    })
}

fn row_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<HistorySession> {
    Ok(HistorySession {
        id: row.get(0)?,
        tool_id: row.get(1)?,
        native_id: row.get(2)?,
        title: row.get(3)?,
        cwd: row.get(4)?,
        model: row.get(5)?,
        project_id: row.get(6)?,
        started_at: row.get(7)?,
        updated_at: row.get(8)?,
        favorite: row.get::<_, i64>(9)? != 0,
        partial: row.get::<_, i64>(10)? != 0,
        stale: row.get::<_, i64>(11)? != 0,
        message_count: row.get::<_, i64>(12)? as usize,
        usage_count: row.get::<_, i64>(13)? as usize,
    })
}

pub(crate) fn search_pattern(search: Option<&str>) -> Option<String> {
    search.filter(|text| !text.trim().is_empty()).map(|text| {
        format!("%{}%", text.trim().replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))
    })
}

pub fn list(db: &Database, filter: &HistoryFilter) -> Result<Vec<HistorySession>, String> {
    let search = search_pattern(filter.search.as_deref());
    let model = filter.model.as_deref().filter(|model| !model.is_empty());
    let tools: Vec<&String> = filter.tools.as_ref().map(|list| list.iter().filter(|tool| !tool.is_empty()).collect()).unwrap_or_default();
    db.with_read_connection(|conn| {
        // A session belongs to a date range when it was last active there or when any
        // of its model calls happened there, so long sessions show up on every day used.
        // Browsing needs only metadata. For a multi-tool list SQLite otherwise
        // probes idx_history_tool_time, visits transcript rows and sorts them.
        let source = if search.is_none() && filter.tool_id.is_none() && tools.len() > 1 {
            "history_sessions s INDEXED BY idx_history_list"
        } else {
            "history_sessions s"
        };
        let mut sql = format!(
            "SELECT id,tool,native_id,title,cwd,model,project_id,started_at,updated_at,favorite,partial,stale,message_count,usage_count
             FROM {source} WHERE (?1 IS NULL OR tool = ?1)
             AND (?2 IS NULL OR project_id = ?2 OR (?2 = '__unknown__' AND project_id IS NULL))
             AND ((?4 IS NULL AND ?5 IS NULL)
               OR ((?4 IS NULL OR updated_at >= ?4) AND (?5 IS NULL OR updated_at < ?5))
               OR EXISTS (SELECT 1 FROM history_usage u WHERE u.session_id = s.id
                 AND (?4 IS NULL OR u.timestamp >= ?4) AND (?5 IS NULL OR u.timestamp < ?5)))
             AND (?6 = 0 OR favorite = 1)
             AND (?7 IS NULL
               OR (?7 = '__unknown__' AND (model IS NULL OR EXISTS (SELECT 1 FROM history_usage u WHERE u.session_id = s.id AND u.model IS NULL)))
               OR model = ?7
               OR EXISTS (SELECT 1 FROM history_usage u WHERE u.session_id = s.id AND u.model = ?7))");
        if search.is_some() {
            sql.push_str(" AND (title LIKE ?3 ESCAPE '\\' OR native_id LIKE ?3 ESCAPE '\\' OR messages_json LIKE ?3 ESCAPE '\\')");
        }
        if !tools.is_empty() {
            let placeholders = (0..tools.len()).map(|index| format!("?{}", index + 8)).collect::<Vec<_>>().join(",");
            sql.push_str(&format!(" AND tool IN ({placeholders})"));
        }
        sql.push_str(" ORDER BY favorite DESC, updated_at DESC, id");
        let limit = filter.limit.map(|value| value.clamp(1, 5_000) as i64);
        if limit.is_some() { sql.push_str(" LIMIT ?"); }
        let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
        let mut values: Vec<&dyn rusqlite::ToSql> = vec![&filter.tool_id, &filter.project_id, &search, &filter.from_ms, &filter.to_ms, &filter.favorite_only, &model];
        for tool in &tools { values.push(*tool); }
        if let Some(limit) = &limit { values.push(limit); }
        let rows = statement
            .query_map(rusqlite::params_from_iter(values), row_session)
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())
    })
}

pub(crate) fn is_original_cwd_missing(session_cwd: Option<&str>) -> bool {
    session_cwd
        .map(str::trim)
        .filter(|cwd| !cwd.is_empty())
        .is_some_and(|cwd| !Path::new(cwd).is_dir())
}

pub(crate) fn effective_resume_path(
    session_cwd: Option<&str>,
    linked_project_path: Option<&str>,
) -> Option<String> {
    if let Some(cwd) = session_cwd.map(str::trim).filter(|cwd| !cwd.is_empty()) {
        if Path::new(cwd).is_dir() {
            return Some(cwd.to_owned());
        }
    }
    if let Some(linked) = linked_project_path
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        if Path::new(linked).is_dir() {
            return Some(linked.to_owned());
        }
    }
    None
}

fn validate_recreatable_directory(path: &Path) -> Result<PathBuf, String> {
    crate::safe_fs::check_syntax(path)?;
    let mut normal_count = 0usize;
    for component in path.components() {
        match component {
            std::path::Component::ParentDir => {
                return Err("原目录路径包含非法上级目录遍历（..），已拒绝重建".into());
            }
            std::path::Component::Normal(_) => {
                normal_count += 1;
            }
            _ => {}
        }
    }
    if normal_count == 0 {
        return Err("不能重建文件系统根目录".into());
    }
    let mut prefix = PathBuf::new();
    for component in path.components() {
        prefix.push(component.as_os_str());
        if let Ok(meta) = fs::symlink_metadata(&prefix) {
            #[cfg(windows)]
            let reparse = {
                use std::os::windows::fs::MetadataExt;
                meta.file_attributes() & 0x400 != 0
            };
            #[cfg(not(windows))]
            let reparse = false;
            let is_dir = if meta.file_type().is_symlink() || reparse {
                if !crate::path_policy::is_platform_directory_alias(&prefix) {
                    return Err("原目录路径包含符号链接，出于安全考虑已拒绝重建".into());
                }
                fs::metadata(&prefix).is_ok_and(|target| target.is_dir())
            } else {
                meta.is_dir()
            };
            if !is_dir {
                if prefix == path {
                    return Err("原目录路径已存在且不是目录，无法重建".into());
                }
                return Err("原目录的上级路径不是有效目录，无法重建".into());
            }
        }
    }
    let canonical = crate::safe_fs::canonical_target(path)?;
    if crate::safe_fs::is_protected(&canonical, &crate::safe_fs::protected_roots()) {
        return Err(crate::safe_fs::PROTECTED_MESSAGE.into());
    }
    Ok(canonical)
}

pub fn recreate_missing_directory(db: &Database, id: &str) -> Result<PathBuf, String> {
    if id.starts_with("remote-native:") {
        return Err("不支持在本地重建远程会话的原目录".into());
    }
    let cwd: Option<String> = db
        .with_read_connection(|conn| {
            conn.query_row(
                "SELECT cwd FROM history_sessions WHERE id = ?1",
                [id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|error| error.to_string())
        })?
        .ok_or("会话已从本机索引移除")?;
    let raw = cwd
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("该会话没有记录原项目目录，无法重建")?;
    let path = Path::new(raw);
    let canonical = validate_recreatable_directory(path)?;
    if !path.is_dir() {
        fs::create_dir_all(&canonical)
            .map_err(|error| format!("无法重建原目录（{}）：{error}", path.display()))?;
    }
    if !canonical.is_dir() {
        return Err("重建原目录后路径仍不可访问".into());
    }
    Ok(canonical)
}

fn resume_block(native_id: Option<&str>, path: Option<&str>, stale: bool) -> Option<ResumeBlock> {
    if native_id.is_none() {
        Some(ResumeBlock::MissingId)
    } else if path.is_none_or(|cwd| !Path::new(cwd).is_dir()) {
        Some(ResumeBlock::MissingDirectory)
    } else if stale {
        Some(ResumeBlock::SourceUnreadable)
    } else {
        None
    }
}

impl ResumeBlock {
    pub(crate) fn reason(self) -> String {
        match self {
            Self::MissingId => "原始记录没有可验证的恢复 ID",
            Self::MissingDirectory => "原项目目录不存在，请先关联有效目录",
            Self::SourceUnreadable => "会话源最近读取失败，请修复后刷新索引",
        }
        .into()
    }
}

pub fn detail(db: &Database, id: &str) -> Result<HistoryDetail, String> {
    let session = db.with_read_connection(|conn| conn.query_row(
        "SELECT id,tool,native_id,title,cwd,model,project_id,started_at,updated_at,favorite,partial,stale,message_count,usage_count,messages_json,usage_json,children_json
         FROM history_sessions WHERE id = ?1",[id], |row| Ok((row_session(row)?,row.get::<_,String>(14)?,row.get::<_,String>(15)?,row.get::<_,Option<String>>(16)?)))
         .optional().map_err(|error| error.to_string()))?.ok_or("会话已从本机索引移除")?;
    let messages = serde_json::from_str(&session.1).map_err(|_| "会话正文缓存损坏")?;
    let usage = present_usage(serde_json::from_str(&session.2).map_err(|_| "会话用量缓存损坏")?);
    let children = decode_children(session.3.as_deref())?;
    let linked_path = session
        .0
        .project_id
        .as_deref()
        .map(|project_id| {
            db.with_read_connection(|conn| {
                conn.query_row(
                    "SELECT path FROM projects WHERE id = ?1",
                    [project_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .map_err(|error| error.to_string())
            })
        })
        .transpose()?
        .flatten()
        .flatten();
    let original_cwd_missing = is_original_cwd_missing(session.0.cwd.as_deref());
    let effective_cwd = effective_resume_path(session.0.cwd.as_deref(), linked_path.as_deref());
    let block = resume_block(
        session.0.native_id.as_deref(),
        effective_cwd.as_deref(),
        session.0.stale,
    );
    Ok(HistoryDetail {
        session: session.0,
        messages,
        usage,
        children,
        resume_reason: block.map(ResumeBlock::reason),
        resume_block: block,
        original_cwd_missing,
        effective_cwd,
        totals: report::session_totals(db, id)?,
    })
}

pub fn set_favorite(db: &Database, id: &str, favorite: bool) -> Result<(), String> {
    db.with_connection(|conn| {
        if conn
            .execute(
                "UPDATE history_sessions SET favorite = ?2 WHERE id = ?1",
                params![id, favorite as i64],
            )
            .map_err(|error| error.to_string())?
            == 0
        {
            return Err("会话不存在".into());
        }
        Ok(())
    })
}

pub fn set_project(db: &Database, id: &str, project_id: Option<&str>) -> Result<(), String> {
    if let Some(project_id) = project_id {
        let exists: bool = db.with_connection(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id = ?1)",
                [project_id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())
        })?;
        if !exists {
            return Err("所选项目不存在".into());
        }
    }
    db.with_connection(|conn| {
        if conn
            .execute(
                "UPDATE history_sessions SET project_id = ?2 WHERE id = ?1",
                params![id, project_id],
            )
            .map_err(|error| error.to_string())?
            == 0
        {
            return Err("会话不存在".into());
        }
        Ok(())
    })
}

pub fn prices(db: &Database) -> Result<Vec<HistoryPrice>, String> {
    db.with_read_connection(|conn| {
        let mut statement = conn.prepare("SELECT tool,model,currency,input_per_million,output_per_million,cache_read_per_million,cache_write_per_million,source,updated_at FROM history_prices ORDER BY tool,model")
            .map_err(|error| error.to_string())?;
        let rows = statement.query_map([],|row| Ok(HistoryPrice {tool_id:row.get(0)?,model:row.get(1)?,currency:row.get(2)?,
            input_per_million:row.get(3)?,output_per_million:row.get(4)?,cache_read_per_million:row.get(5)?,
            cache_write_per_million:row.get(6)?,source:row.get(7)?,updated_at:row.get(8)?}))
            .map_err(|error| error.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|error| error.to_string())?;
        Ok(rows)
    })
}

pub fn save_price(
    db: &Database,
    registry: &Registry,
    mut price: HistoryPrice,
) -> Result<HistoryPrice, String> {
    if registry.get(&price.tool_id).is_none()
        || price.model.trim().is_empty()
        || price.model.len() > 200
        || price.source.trim().is_empty()
        || price.source.len() > 500
        || price.currency.len() != 3
        || !price
            .currency
            .chars()
            .all(|value| value.is_ascii_uppercase())
        || [
            price.input_per_million,
            price.output_per_million,
            price.cache_read_per_million,
            price.cache_write_per_million,
        ]
        .iter()
        .any(|value| !value.is_finite() || *value < 0.0 || *value > 1_000_000.0)
    {
        return Err("价格、币种或来源无效".into());
    }
    price.updated_at = now_ms();
    db.with_connection(|conn| conn.execute(
        "INSERT INTO history_prices (tool,model,currency,input_per_million,output_per_million,cache_read_per_million,cache_write_per_million,source,updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(tool,model) DO UPDATE SET currency=excluded.currency,
         input_per_million=excluded.input_per_million,output_per_million=excluded.output_per_million,
         cache_read_per_million=excluded.cache_read_per_million,cache_write_per_million=excluded.cache_write_per_million,
         source=excluded.source,updated_at=excluded.updated_at",
        params![price.tool_id,price.model,price.currency,price.input_per_million,price.output_per_million,
            price.cache_read_per_million,price.cache_write_per_million,price.source,price.updated_at])
        .map(|_| ()).map_err(|error| error.to_string()))?;
    Ok(price)
}

/// Short-context public rates, per million tokens: input, cached input, cache write, output.
/// Requests above 272K input tokens use 2x input-side rates and 1.5x output.
pub(crate) fn published_rate(tool_id: &str, model: &str) -> Option<HistoryPrice> {
    let (input, cached, write, output, source) = match model {
        "gpt-6-astra" => (10.0, 1.0, 12.5, 50.0, "OpenAI 公开价"),
        "gpt-6.1-sol" => (2.0, 0.10, 2.5, 10.0, "OpenAI 公开价"),
        "gpt-6-luna" => (0.10, 0.01, 0.125, 0.50, "OpenAI 公开价"),
        "gpt-5.6-sol" => (4.0, 0.40, 5.0, 20.0, "OpenAI 公开价"),
        "gpt-5.6-cyber" => (12.5, 1.25, 15.625, 75.0, "OpenAI 公开价"),
        "big-pickle" => (0.0, 0.0, 0.0, 0.0, "OpenCode 公开价"),
        _ => return None,
    };
    Some(HistoryPrice {
        tool_id: tool_id.to_owned(),
        model: model.to_owned(),
        currency: "USD".into(),
        input_per_million: input,
        output_per_million: output,
        cache_read_per_million: cached,
        cache_write_per_million: write,
        source: source.into(),
        updated_at: 0,
    })
}

pub fn unique_session_id(db: &Database, tool: &str, native: &str) -> Result<Option<String>,String> {
    let ids:Vec<String>=db.with_connection(|conn|{let mut query=conn.prepare("SELECT id FROM history_sessions WHERE tool=?1 AND native_id=?2 LIMIT 2").map_err(|e|e.to_string())?; let rows=query.query_map(params![tool,native],|row|row.get(0)).map_err(|e|e.to_string())?; rows.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())})?;
    if ids.len()>1 {return Err("多个账号含相同原生会话 ID，请从历史列表选择具体记录恢复".into());}
    Ok(ids.into_iter().next())
}

pub fn native_session_directory(db: &Database, tool: &str, native_id: &str) -> Result<Option<PathBuf>, String> {
    let id: Option<String> = db.with_connection(|conn| conn.query_row(
        "SELECT id FROM history_sessions WHERE tool = ?1 AND native_id = ?2 ORDER BY updated_at DESC LIMIT 1",
        params![tool, native_id], |row| row.get(0),
    ).optional().map_err(|error| error.to_string()))?;
    let Some(id) = id else { return Ok(None); };
    let detail = detail(db, &id)?;
    if let Some(reason) = detail.resume_reason { return Err(reason); }
    detail
        .effective_cwd
        .map(PathBuf::from)
        .map(Some)
        .ok_or_else(|| "原会话没有工作目录".into())
}

pub fn resume_plan(
    db: &Database,
    registry: &Registry,
    home: &Path,
    id: &str,
    mode: crate::adapters::LaunchMode,
) -> Result<crate::launch::LaunchPlan, String> {
    resume_plan_with_directory(db, registry, home, id, mode, None).map_err(|error| error.message)
}

pub fn resume_plan_with_directory(
    db: &Database,
    registry: &Registry,
    home: &Path,
    id: &str,
    mode: crate::adapters::LaunchMode,
    directory_override: Option<&str>,
) -> Result<crate::launch::LaunchPlan, ResumePlanError> {
    staged_resume_plan(db, registry, home, id, mode, directory_override, None)
}

pub fn resume_plan_with_options(
    db: &Database,
    registry: &Registry,
    home: &Path,
    id: &str,
    mode: crate::adapters::LaunchMode,
    directory_override: Option<&str>,
    initial_prompt: Option<&str>,
) -> Result<crate::launch::LaunchPlan, String> {
    staged_resume_plan(db, registry, home, id, mode, directory_override, initial_prompt)
        .map_err(|error| error.message)
}

fn staged_resume_plan(
    db: &Database,
    registry: &Registry,
    home: &Path,
    id: &str,
    mode: crate::adapters::LaunchMode,
    directory_override: Option<&str>,
    initial_prompt: Option<&str>,
) -> Result<crate::launch::LaunchPlan, ResumePlanError> {
    // Rendering the resume button needs launch metadata only. The transcript
    // and its usage report have already been loaded by the session reader.
    let (tool_id, native_id, project_id, session_cwd, project_path, stale, source_path) = db.with_read_connection(|conn| {
        conn.query_row(
            "SELECT s.tool, s.native_id, s.project_id, s.cwd, p.path, s.stale, s.source_path
             FROM history_sessions s LEFT JOIN projects p ON p.id = s.project_id WHERE s.id = ?1",
            [id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?, row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?, row.get::<_, bool>(5)?, row.get::<_, String>(6)?)),
        ).optional().map_err(|error| error.to_string())
    })?.ok_or("会话已从本机索引移除")?;
    let override_dir = directory_override
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let cwd = if let Some(override_dir) = override_dir {
        let checked = crate::projects::checked_directory(override_dir)?;
        if let Some(block) = resume_block(native_id.as_deref(), checked.to_str(), stale) {
            return Err(block.into());
        }
        checked
    } else {
        let effective = effective_resume_path(session_cwd.as_deref(), project_path.as_deref());
        if let Some(block) = resume_block(native_id.as_deref(), effective.as_deref(), stale) {
            return Err(block.into());
        }
        PathBuf::from(effective.ok_or("原会话没有工作目录")?)
    };
    let mut context=None;
    for account in crate::accounts::list(db)?.into_iter().filter(|account|account.tool_id==tool_id) {
        for ctx in account.context.iter().chain(&account.retired_contexts) {
            if ctx.history_roots.iter().any(|root|Path::new(&source_path).starts_with(root)) {
                context=Some((account.id.clone(),crate::accounts::resolve_retained(db,home,&account.id,&account.tool_id,&ctx.id)?));
            }
        }
    }
    let clean_prompt = initial_prompt
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    crate::launch::plan_history_context(
        db,
        registry,
        home,
        crate::launch::LaunchRequest {
            tool_id,
            project_id,
            session_id: native_id,
            directory: None,
            initial_prompt: clean_prompt,
            mode,
            resume_latest: false, remote_intent: None, agent: None,
            session_options: None,
            // A history resume continues an existing CLI conversation, so it is
            // a terminal even when the stored preference is ACP.
            interaction: Some(crate::launch::InteractionMode::Terminal),
        },
        &cwd,
        context,
    )
    .map_err(ResumePlanError::from)
}

pub fn copy_resume_command(
    db: &Database,
    registry: &Registry,
    home: &Path,
    id: &str,
    mode: crate::adapters::LaunchMode,
) -> Result<String, String> {
    copy_resume_command_with_directory(db, registry, home, id, mode, None)
        .map_err(|error| error.message)
}

pub fn copy_resume_command_with_directory(
    db: &Database,
    registry: &Registry,
    home: &Path,
    id: &str,
    mode: crate::adapters::LaunchMode,
    directory_override: Option<&str>,
) -> Result<String, ResumePlanError> {
    let plan = resume_plan_with_directory(db, registry, home, id, mode, directory_override)?;
    Ok(crate::launch::native_command(&plan)?)
}

fn attribution_label(attribution: &UsageAttribution) -> String {
    let kind = match attribution.kind {
        AgentKind::Main => "主代理",
        AgentKind::Subagent => "子代理",
        AgentKind::Unknown => "未知",
    };
    match attribution.name.as_deref() {
        Some(name) => format!("{kind}：{name}"),
        None if attribution.kind == AgentKind::Subagent => format!("{kind}（名称未知）"),
        None => kind.to_owned(),
    }
}

pub fn export(db: &Database, id: &str, format: &str, destination: &Path) -> Result<String, String> {
    if !matches!(format, "markdown" | "json") {
        return Err("请选择 Markdown 或 JSON 格式".into());
    }
    if destination.file_name().is_none() || destination.is_dir() {
        return Err("请选择导出文件".into());
    }
    // A new file is required even when the chosen destination is an unindexed native source.
    // create_new also closes the check-then-write race and refuses symlinks and hard links.
    let target = destination
        .parent()
        .ok_or("请选择导出目录")?
        .canonicalize()
        .map_err(|error| format!("导出目录不可用：{error}"))?
        .join(destination.file_name().ok_or("请选择导出文件")?);
    let native_directories: Vec<String> = db.with_connection(|conn| {
        let mut statement = conn
            .prepare("SELECT DISTINCT source_path FROM history_sessions")
            .map_err(|error| error.to_string())?;
        let paths = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(paths)
    })?;
    if native_directories.iter().any(|path| {
        let source = Path::new(path)
            .canonicalize()
            .unwrap_or_else(|_| PathBuf::from(path));
        source.is_dir() && target.starts_with(source)
    }) {
        return Err("不能导出到原生会话目录".into());
    }
    let detail = detail(db, id)?;
    let contents = if format == "json" {
        // Child bodies stay on the parent detail. Export keeps attribution only.
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ExportedHistory<'a> {
            session: &'a HistorySession,
            messages: &'a [HistoryMessage],
            usage: &'a [UsageEvent],
            resume_reason: &'a Option<String>,
            totals: &'a report::UsageTotals,
        }
        serde_json::to_string_pretty(&ExportedHistory {
            session: &detail.session,
            messages: &detail.messages,
            usage: &detail.usage,
            resume_reason: &detail.resume_reason,
            totals: &detail.totals,
        }).map_err(|error| error.to_string())?
    } else {
        let mut text = format!(
            "# {}\n\n工具：{}\n\n原生会话 ID：{}\n\n项目目录：{}\n\n",
            detail.session.title,
            detail.session.tool_id,
            detail.session.native_id.as_deref().unwrap_or("未知"),
            detail.session.cwd.as_deref().unwrap_or("未知")
        );
        if detail.session.partial || detail.session.stale {
            text.push_str("> 本地记录不完整或最近读取失败，以下内容仅为已索引部分。\n\n");
        }
        if detail.totals.usage_records > 0 {
            let token_note = if detail.totals.unknown_token_records == detail.totals.usage_records { "未知".into() }
                else { format!("{}（另有 {} 条记录 token 未知）", detail.totals.total, detail.totals.unknown_token_records) };
            text.push_str(&format!("## 用量\n\nToken：{token_note}\n\n"));
            if let Some(cost) = detail.totals.native_cost_usd {
                text.push_str(&format!("CLI 原生费用：USD {cost}\n\n"));
            }
            for usage in &detail.totals.native_usage {
                let status = match usage.billable { Some(true) => "原生标记可计费", Some(false) => "原生标记未计费", None => "计费状态未知" };
                text.push_str(&format!("- {}：{}；原始值：{}；{}；原始值未知记录：{}\n", usage.unit, usage.value,
                    usage.original_value.map(|value| value.to_string()).unwrap_or_else(|| "未知".into()), status, usage.unknown_original_records));
            }
            if !detail.totals.native_usage.is_empty() { text.push_str("\n原生单位用量不表示余额或金额。\n\n"); }
        }
        if detail.usage.iter().any(|event| !event.attributions.is_empty()) {
            text.push_str("## 归属\n\n");
            for event in &detail.usage {
                for attribution in &event.attributions {
                    text.push_str(&format!("- 归属：{}\n", attribution_label(attribution)));
                }
            }
            text.push('\n');
        }
        for message in detail.messages {
            text.push_str(&format!("## {}\n\n{}\n\n", message.role, message.text));
        }
        text
    };
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|error| format!("导出只能创建新文件，不能覆盖现有文件：{error}"))?;
    file.write_all(contents.as_bytes())
        .map_err(|error| format!("无法导出会话：{error}"))?;
    Ok(destination.display().to_string())
}

#[cfg(test)]
#[path = "../../../tests/history/history.rs"]
mod tests;
/// The recovery index is a cache. These cases pin that it answers only while
/// the row is not stale and its fingerprint still matches the live source.
#[cfg(test)]
mod restore_identity_tests {
    use super::*;
    use crate::adapters::Registry;

    const STAMP: &str = "2026-09-29T08:00:00Z";
    const NATIVE: &str = "11111111-1111-4111-8111-111111111111";

    fn fixture(home: &Path) -> PathBuf {
        let root = home.join(".codex").join("sessions");
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("rollout-one.jsonl");
        std::fs::write(
            &path,
            format!(
                "{}\n",
                serde_json::json!({"timestamp": STAMP, "type": "session_meta", "payload": {"id": NATIVE, "cwd": "/fixture/project", "cli_version": "0.165.0"}})
            ),
        )
        .unwrap();
        path
    }

    #[test]
    fn a_live_index_row_answers_and_a_stale_or_changed_source_does_not() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let db = Database::open(&home.join("index.db")).unwrap();
        let path = fixture(home);
        let adapter = &crate::adapters::CODEX;
        refresh(&db, &Registry::builtins(), home).unwrap();
        let sources = adapter.history_sources(home).unwrap();
        assert_eq!(sources.len(), 1);
        let identity = |sources: &[HistorySource]| restore_identities(&db, adapter, sources).unwrap();

        // A matching, non-stale row is the answer.
        db.with_connection(|conn| conn.execute("UPDATE history_sessions SET native_id='cached'", []).map(|_| ()).map_err(|error| error.to_string())).unwrap();
        assert_eq!(identity(&sources)[0].native_id.as_deref(), Some("cached"));

        // A stale row is not.
        db.with_connection(|conn| conn.execute("UPDATE history_sessions SET stale=1", []).map(|_| ()).map_err(|error| error.to_string())).unwrap();
        assert_eq!(identity(&sources)[0].native_id.as_deref(), Some(NATIVE));

        // A changed source invalidates the row even while it is not stale.
        db.with_connection(|conn| conn.execute("UPDATE history_sessions SET stale=0", []).map(|_| ()).map_err(|error| error.to_string())).unwrap();
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push('\n');
        std::fs::write(&path, text).unwrap();
        let changed = adapter.history_sources(home).unwrap();
        assert_ne!(changed[0].fingerprint, sources[0].fingerprint);
        assert_eq!(identity(&changed)[0].native_id.as_deref(), Some(NATIVE));

        // A source no row names is read from the adapter.
        std::fs::remove_file(&path).unwrap();
        let empty = adapter.history_sources(home).unwrap();
        assert!(identity(&empty).is_empty());
    }

    #[test]
    fn a_source_without_an_index_row_is_read_by_the_adapter_port() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let db = Database::open(&home.join("index.db")).unwrap();
        fixture(home);
        let adapter = &crate::adapters::CODEX;
        let sources = adapter.history_sources(home).unwrap();
        let identity = restore_identities(&db, adapter, &sources).unwrap();
        assert_eq!(identity[0].native_id.as_deref(), Some(NATIVE));
        assert_eq!(identity[0].cwd.as_deref(), Some("/fixture/project"));
    }
}

#[cfg(test)]
mod missing_dir_tests {
    use super::*;
    use crate::adapters::{LaunchMode, Registry};

    const STAMP: &str = "2026-10-01T08:00:00Z";
    const NATIVE_ID: &str = "22222222-2222-4222-8222-222222222222";

    fn setup_codex_env(home: &Path, session_cwd: &str) -> (Database, Registry, PathBuf, String) {
        let db = Database::open(&home.join("history.db")).unwrap();
        let registry = Registry::builtins().with_fixture_installation("codex", "0.165.0");

        let sessions_dir = home.join(".codex").join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let rollout = sessions_dir.join("rollout-missing-dir.jsonl");
        let content = format!(
            "{}\n{}\n",
            serde_json::json!({
                "timestamp": STAMP,
                "type": "session_meta",
                "payload": { "id": NATIVE_ID, "cwd": session_cwd, "cli_version": "0.165.0" }
            }),
            serde_json::json!({
                "timestamp": STAMP,
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{ "type": "input_text", "text": "Continue from missing dir" }]
                }
            })
        );
        fs::write(&rollout, &content).unwrap();
        refresh(&db, &registry, home).unwrap();
        let rows = list(&db, &HistoryFilter::default()).unwrap();
        assert_eq!(rows.len(), 1);
        (db, registry, rollout, rows[0].id.clone())
    }

    #[test]
    fn missing_original_cwd_falls_back_to_linked_project_and_override() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let missing = home.join("deleted-workspace");
        let linked = home.join("linked-workspace");
        let picked = home.join("picked-workspace");
        fs::create_dir_all(&linked).unwrap();
        fs::create_dir_all(&picked).unwrap();

        let (db, registry, rollout, id) = setup_codex_env(home, &missing.display().to_string());
        let before_rollout = fs::read(&rollout).unwrap();

        // Missing original cwd without a linked project reports original_cwd_missing and blocks default resume.
        let initial = detail(&db, &id).unwrap();
        assert!(initial.original_cwd_missing);
        assert_eq!(initial.effective_cwd, None);
        assert!(initial.resume_reason.is_some());
        assert_eq!(initial.resume_block, Some(ResumeBlock::MissingDirectory));
        // The refusal names the directory, so a page that opened before the deletion offers one too.
        let refused = resume_plan_with_directory(&db, &registry, home, &id, LaunchMode::Normal, None).unwrap_err();
        assert_eq!(refused.stage, Some(crate::launch::LaunchStage::ProjectDirectory));
        assert_eq!(refused.message, ResumeBlock::MissingDirectory.reason());
        let copied = copy_resume_command_with_directory(&db, &registry, home, &id, LaunchMode::Normal, None).unwrap_err();
        assert_eq!(copied.stage, Some(crate::launch::LaunchStage::ProjectDirectory));
        assert_eq!(ResumePlanError::from(ResumeBlock::SourceUnreadable).stage, None);

        // Explicit directory_override allows planning and copying resume command even while original cwd is missing.
        let override_plan = resume_plan_with_directory(
            &db,
            &registry,
            home,
            &id,
            LaunchMode::Normal,
            Some(&picked.display().to_string()),
        )
        .unwrap();
        assert_eq!(override_plan.directory, picked.canonicalize().unwrap());
        let override_cmd = copy_resume_command_with_directory(
            &db,
            &registry,
            home,
            &id,
            LaunchMode::Normal,
            Some(&picked.display().to_string()),
        )
        .unwrap();
        assert!(override_cmd.contains(NATIVE_ID));

        // Invalid override directory fails with clear error.
        assert!(resume_plan_with_directory(
            &db,
            &registry,
            home,
            &id,
            LaunchMode::Normal,
            Some(&home.join("does-not-exist").display().to_string()),
        )
        .is_err());

        // launch::plan with session_id and explicit directory override succeeds even when original cwd is missing.
        let direct_override = crate::launch::plan(
            &db,
            &registry,
            home,
            crate::launch::LaunchRequest {
                tool_id: "codex".into(),
                project_id: None,
                session_id: Some(NATIVE_ID.into()),
                directory: Some(picked.display().to_string()),
                initial_prompt: None,
                mode: LaunchMode::Normal,
                resume_latest: false,
                remote_intent: None,
                agent: None,
                session_options: None,
                interaction: Some(crate::launch::InteractionMode::Terminal),
            },
        )
        .unwrap();
        assert_eq!(direct_override.directory, picked.canonicalize().unwrap());

        // Linking a valid project unblocks resume instead of deadlocking on COALESCE(s.cwd, p.path).
        let project = crate::projects::add(
            &db,
            &registry,
            &linked.display().to_string(),
            Some("Linked"),
            None,
        )
        .unwrap();
        set_project(&db, &id, Some(&project.id)).unwrap();
        let linked_detail = detail(&db, &id).unwrap();
        assert!(linked_detail.original_cwd_missing);
        assert_eq!(
            linked_detail.effective_cwd.as_deref(),
            project.path.as_deref()
        );
        assert_eq!(linked_detail.resume_reason, None);
        assert_eq!(linked_detail.resume_block, None);

        let resolved_dir = native_session_directory(&db, "codex", NATIVE_ID)
            .unwrap()
            .unwrap();
        assert_eq!(resolved_dir.canonicalize().unwrap(), linked.canonicalize().unwrap());

        let linked_plan = resume_plan(&db, &registry, home, &id, LaunchMode::Normal).unwrap();
        assert_eq!(linked_plan.directory, linked.canonicalize().unwrap());

        // Native CLI rollout on disk is untouched.
        assert_eq!(fs::read(&rollout).unwrap(), before_rollout);
    }

    #[test]
    fn refused_resume_names_the_launch_stage_or_the_missing_fact() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let workspace = home.join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let (db, registry, _rollout, id) = setup_codex_env(home, &workspace.display().to_string());
        assert_eq!(detail(&db, &id).unwrap().resume_block, None);

        // The CLI is no longer installed: the planner refuses at the tool stage.
        let registry = registry.with_fixture_not_installed("codex");
        let refused = copy_resume_command_with_directory(&db, &registry, home, &id, LaunchMode::Normal, None).unwrap_err();
        assert_eq!(refused.stage, Some(crate::launch::LaunchStage::Tool), "{refused}");

        // A record that cannot be continued at all is not a launch failure.
        for (column, value, block) in [
            ("stale", "1", ResumeBlock::SourceUnreadable),
            ("native_id", "NULL", ResumeBlock::MissingId),
        ] {
            db.with_connection(|conn| {
                conn.execute(&format!("UPDATE history_sessions SET {column} = {value} WHERE id = ?1"), [&id])
                    .map(|_| ())
                    .map_err(|error| error.to_string())
            })
            .unwrap();
            let shown = detail(&db, &id).unwrap();
            assert_eq!(shown.resume_block, Some(block));
            assert_eq!(shown.resume_reason, Some(block.reason()));
            let refused = resume_plan_with_directory(&db, &registry, home, &id, LaunchMode::Normal, None).unwrap_err();
            assert_eq!(refused.stage, None);
        }
        assert_eq!(serde_json::to_value(ResumeBlock::MissingId).unwrap(), "missing_id");
    }

    #[test]
    fn recreate_missing_directory_creates_valid_dir_and_rejects_unsafe_paths() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let missing = home.join("recreate-me").join("nested");
        let (db, registry, rollout, id) = setup_codex_env(home, &missing.display().to_string());
        let before_rollout = fs::read(&rollout).unwrap();

        assert!(!missing.exists());
        let recreated = recreate_missing_directory(&db, &id).unwrap();
        assert!(missing.is_dir());
        assert_eq!(recreated, missing.canonicalize().unwrap());

        let after = detail(&db, &id).unwrap();
        assert!(!after.original_cwd_missing);
        assert_eq!(after.effective_cwd.as_deref(), Some(missing.to_str().unwrap()));
        assert_eq!(after.resume_reason, None);
        let plan = resume_plan(&db, &registry, home, &id, LaunchMode::Normal).unwrap();
        assert_eq!(plan.directory, missing.canonicalize().unwrap());
        assert_eq!(fs::read(&rollout).unwrap(), before_rollout);

        // Remote session IDs are refused locally.
        assert!(recreate_missing_directory(&db, "remote-native:host:codex:abc").is_err());

        // Relative path, parent traversal, root path, and existing file are all refused.
        let unsafe_cases = [
            "relative/path".to_owned(),
            format!("{}/../escape", home.display()),
            "/".to_owned(),
        ];
        for bad in unsafe_cases {
            db.with_connection(|conn| {
                conn.execute(
                    "UPDATE history_sessions SET cwd = ?2 WHERE id = ?1",
                    params![id, bad],
                )
                .map(|_| ())
                .map_err(|error| error.to_string())
            })
            .unwrap();
            assert!(
                recreate_missing_directory(&db, &id).is_err(),
                "expected refusal for unsafe path: {bad}"
            );
        }

        // Existing regular file at target path is refused.
        let regular_file = home.join("not-a-directory");
        fs::write(&regular_file, "file").unwrap();
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE history_sessions SET cwd = ?2 WHERE id = ?1",
                params![id, regular_file.display().to_string()],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
        })
        .unwrap();
        assert!(recreate_missing_directory(&db, &id).is_err());

        #[cfg(unix)]
        {
            let real_dir = home.join("real-target");
            fs::create_dir_all(&real_dir).unwrap();
            let link_dir = home.join("symlink-parent");
            std::os::unix::fs::symlink(&real_dir, &link_dir).unwrap();
            let through_link = link_dir.join("child");
            db.with_connection(|conn| {
                conn.execute(
                    "UPDATE history_sessions SET cwd = ?2 WHERE id = ?1",
                    params![id, through_link.display().to_string()],
                )
                .map(|_| ())
                .map_err(|error| error.to_string())
            })
            .unwrap();
            assert!(recreate_missing_directory(&db, &id).is_err());
        }
    }
}
