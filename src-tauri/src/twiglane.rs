//! Cliora ↔ Twiglane v3 review protocol with strict v2 compatibility.
//!
//! 协议唯一来源是 `docs/integrations/twiglane-review-v3.md`。这个模块只做四件事：
//! 生成 `twiglane://review` 链接、校验并处理回送的 `cliora://review` 事件、维护内存态
//! 审查关联，以及在目标 worktree 上用参数数组读取真实 Git 状态。
//! 它不写 Git、不改会话、不联网：所有失败都在任何仓库写入之前结束。
//!
//! New requests use v3; legacy v2 events must match a registered v2 source. No automatic fallback.
//! returned 的 Git outcome 与工作区声明正交，两者都只是待复核声明；有界的 `meta.*`
//! 只被保存，不执行、不影响核心解析与复核。

pub(crate) mod remote_review;
pub(crate) mod feedback;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::commands::ApiError;
use crate::git_status::{is_oid, run_git};

/// 出站 scheme：cliora 发起审查。
const SCHEME_OUT: &str = "twiglane";
/// 两个方向共用的 host。
const HOST: &str = "review";
/// 协议规定的整条 URL 上限（UTF-8 字节）。
pub(crate) const MAX_URL_BYTES: usize = 2048;
/// 协议规定的路径长度上限（字符）。
const MAX_PATH_CHARS: usize = 1000;
/// 协议主版本。
const VERSION: &str = "3";
/// 入站事件允许的核心查询参数名。除合法的 `meta.*` 外，任何其它名字都是无效输入。
const PARAMS: [&str; 9] =
    ["v", "event", "reviewId", "sessionId", "reason", "outcome", "headOid", "worktreeState", "resultRevision"];
/// 扩展元数据参数名的固定前缀。
const META_PREFIX: &str = "meta.";
/// 一条 returned 最多携带的 meta 个数。
const MAX_META_ENTRIES: usize = 8;
/// meta 值解码后的字符上限。
const MAX_META_VALUE_CHARS: usize = 128;
/// returned 的工作区声明只接受这三种取值。
const WORKTREE_STATES: [&str; 3] = ["clean", "dirty", "unknown"];

/// `rejected` 只接受协议第 4 节列出的稳定错误码。
const REJECT_REASONS: [&str; 5] = [
    "unsupported_version",
    "malformed_request",
    "invalid_path",
    "not_a_worktree",
    "open_failed",
];

/// `returned` 只接受这三种结果。
const OUTCOMES: [&str; 3] = ["reviewed", "committed", "merged"];

/// 审查状态只有这四种取值。
pub(crate) const STATUS_OPENING: &str = "opening";
pub(crate) const STATUS_ACCEPTED: &str = "accepted";
pub(crate) const STATUS_REJECTED: &str = "rejected";
pub(crate) const STATUS_RETURNED: &str = "returned";

/// 一次已发起的审查。字段名与前端 camelCase 契约一致。
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewState {
    #[serde(skip)]
    pub(crate) verified_head: Option<String>,
    #[serde(skip)]
    pub(crate) remote_binding: Option<crate::remote::twiglane_review::Binding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_check: Option<CodeStatus>,
    pub result_revision: u64,
    pub protocol_version: u8,
    pub workspace_id: Option<String>,
    pub repository_id: Option<String>,
    pub workspace_name: Option<String>,
    pub review_id: String,
    pub session_id: String,
    pub worktree_path: String,
    /// 会话启动时的 HEAD（见 `baseline`）；空仓库读不到时省略，Twiglane 也不会收到这个参数。
    pub baseline: Option<String>,
    pub status: String,
    pub reason: Option<String>,
    pub outcome: Option<String>,
    pub head_oid: Option<String>,
    /// Twiglane 返回时声明的工作区状态（clean/dirty/unknown）；只是声明，以真实读取为准。
    pub worktree_state: Option<String>,
    /// 返回时携带的说明性元数据（键不含 `meta.` 前缀）。只保存用于诊断，不影响任何结论。
    pub meta: BTreeMap<String, String>,
    /// 发起时刻（Unix 毫秒），前端用它判断是否已经超过 10 秒未确认。
    pub created_at: u64,
}

/// 处理一条入站链接的结果。kind 为 ignored 时其余字段只用于说明原因。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkOutcome {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_target_id: Option<String>,
    pub kind: String,
    pub session_id: Option<String>,
    pub review_id: Option<String>,
    pub outcome: Option<String>,
    pub head_oid: Option<String>,
    pub worktree_state: Option<String>,
    pub reason: Option<String>,
}

impl LinkOutcome {
    pub(crate) fn ignored(reason: &str) -> Self {
        LinkOutcome {
            remote_target_id: None,
            kind: "ignored".into(),
            session_id: None,
            review_id: None,
            outcome: None,
            head_oid: None,
            worktree_state: None,
            reason: Some(reason.into()),
        }
    }
}

/// 入站链接的三种合法语义。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LinkEvent {
    Remote { event: Box<LinkEvent>, result_revision: Option<u64> },
    Opening { review_id: String, session_id: String },
    V3 { event: Box<LinkEvent>, result_revision: Option<u64> },
    Accepted { review_id: String, session_id: String },
    Rejected { review_id: String, session_id: String, reason: String },
    Returned {
        review_id: String,
        session_id: String,
        outcome: String,
        head_oid: Option<String>,
        worktree_state: String,
        meta: BTreeMap<String, String>,
    },
}

/// 目标 worktree 的真实代码状态。state 为 unknown 时各项读取结果不可用，不能显示成 0。
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeStatus {
    pub session_id: String,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub uncommitted_files: Option<u64>,
    /// Files this session changed since it started; `None` without a start record
    /// (the session moved to another worktree, or the launch read failed).
    pub session_files: Option<u64>,
    /// HEAD when the session started in this worktree.
    pub session_base: Option<String>,
    pub state: String,
    pub reason: Option<String>,
}

impl CodeStatus {
    pub(crate) fn unknown(session_id: &str, path: Option<String>, reason: &str) -> Self {
        CodeStatus {
            session_id: session_id.into(),
            worktree_path: path,
            branch: None,
            head_oid: None,
            uncommitted_files: None,
            session_files: None,
            session_base: None,
            state: "unknown".into(),
            reason: Some(reason.into()),
        }
    }
}

/// 按协议第 2 节编码：只有未保留字符原样出现，空格是 %20，加号按字面加号处理。
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if keep {
            out.push(*byte as char);
        } else {
            out.push('%');
            out.push_str(&format!("{byte:02X}"));
        }
    }
    out
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let pair = bytes.get(index + 1..index + 3)?;
            if !pair.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            let text = std::str::from_utf8(pair).ok()?;
            out.push(u8::from_str_radix(text, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(index, byte)| match index {
        8 | 13 | 18 | 23 => *byte == b'-',
        _ => byte.is_ascii_hexdigit(),
    })
}

/// 路径必须绝对、长度受限，且不含控制字符。
fn is_valid_path(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= MAX_PATH_CHARS
        && Path::new(value).is_absolute()
        && !value.starts_with('~')
        && !value.chars().any(|character| character.is_control())
}

/// 固定 host：`review`，或系统对无路径 URL 规范化出的 `review/`（恰好一个尾斜杠）。
///
/// Windows 把 `twiglane://review?...` 交给应用时会写成 `twiglane://review/?...`，
/// 两端都必须接受；再多的斜杠或任何路径段都不是本协议。
fn is_host(authority: &str) -> bool {
    authority.strip_suffix('/').unwrap_or(authority) == HOST
}

/// `meta.<namespace>.<name>`：namespace `[a-z][a-z0-9-]{0,31}`，name `[A-Za-z][A-Za-z0-9_-]{0,31}`。
/// 参数名必须原样出现：百分号编码的名字不匹配。
fn is_meta_key(name: &str) -> bool {
    let Some(rest) = name.strip_prefix(META_PREFIX) else { return false };
    let mut parts = rest.split('.');
    let (Some(namespace), Some(key), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let namespace_ok = (1..=32).contains(&namespace.len())
        && namespace.as_bytes()[0].is_ascii_lowercase()
        && namespace.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    let key_ok = (1..=32).contains(&key.len())
        && key.as_bytes()[0].is_ascii_alphabetic()
        && key.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    namespace_ok && key_ok
}

/// meta 值：解码后 1–128 字符的单行短文本，不含任何控制字符。
fn is_meta_value(value: &str) -> bool {
    let count = value.chars().count();
    (1..=MAX_META_VALUE_CHARS).contains(&count) && !value.chars().any(char::is_control)
}

/// 一条 URL 出现控制字符或裸空白即无效（协议第 2 节）。
fn has_raw_whitespace_or_control(url: &str) -> bool {
    url.chars().any(|character| character.is_control() || character.is_whitespace())
}

/// 生成 twiglane://review?v=3&...。参数顺序固定，baseline 为空时不出现。
pub(crate) fn review_url(
    review_id: &str,
    session_id: &str,
    worktree_path: &str,
    baseline: Option<&str>,
) -> String {
    let mut url = format!(
        "{SCHEME_OUT}://{HOST}?v={VERSION}&reviewId={}&sessionId={}&worktreePath={}",
        percent_encode(review_id),
        percent_encode(session_id),
        percent_encode(worktree_path)
    );
    if let Some(baseline) = baseline {
        url.push_str("&baseline=");
        url.push_str(&percent_encode(baseline));
    }
    url
}

/// 生成链接并校验整条 URL 的 2048 字节上限（协议第 2 节）。
/// 超限时必须在这里失败：接收端只会静默丢弃超长链接，cliora 会误等 10 秒再报"环境未知"。
pub(crate) fn checked_review_url(
    review_id: &str,
    session_id: &str,
    worktree_path: &str,
    baseline: Option<&str>,
) -> Result<String, &'static str> {
    let url = review_url(review_id, session_id, worktree_path, baseline);
    // percent_encode 之后整条链接只有 ASCII，len() 就是 UTF-8 字节数。
    if url.len() > MAX_URL_BYTES {
        return Err("path_too_long");
    }
    Ok(url)
}

/// v3 source data is display-only and bounded; never include project membership or prompt content.
pub(crate) fn source_review_url(state: &ReviewState) -> Result<String, &'static str> {
    if state.remote_binding.is_some() { return remote_review::request(state); }

    let mut url = checked_review_url(&state.review_id, &state.session_id, &state.worktree_path, state.baseline.as_deref())?;
    for (key, value) in [("workspaceId", state.workspace_id.as_deref()), ("repositoryId", state.repository_id.as_deref()), ("workspaceName", state.workspace_name.as_deref())] {
        if let Some(value) = value {
            if (key != "workspaceName" && !is_uuid(value)) || (key == "workspaceName" && (value.is_empty() || value.chars().count() > 80 || value.chars().any(char::is_control))) {
                return Err("invalid_source");
            }
            url.push('&'); url.push_str(key); url.push('='); url.push_str(&percent_encode(value));
        }
    }
    if state.workspace_name.is_some() && state.workspace_id.is_none() { return Err("invalid_source"); }
    if url.len() > MAX_URL_BYTES { return Err("path_too_long"); }
    Ok(url)
}

/// 校验并解析回送的 cliora://review 事件。失败返回协议里的稳定错误码。
pub(crate) fn parse_event_url(url: &str) -> Result<LinkEvent, &'static str> {
    if remote_review::is_event_url(url) { return remote_review::event(url); }

    if url.len() > MAX_URL_BYTES || has_raw_whitespace_or_control(url) {
        return Err("malformed_request");
    }
    let rest = url.strip_prefix("cliora://").ok_or("malformed_request")?;
    // host 之后只能紧跟查询串：不接受 userinfo、端口、路径或 fragment。
    // 系统会把无路径 URL 规范化成 host 后跟一个斜杠，因此 `review` 与 `review/` 等价。
    let (authority, query) = rest.split_once('?').ok_or("malformed_request")?;
    if !is_host(authority) || query.contains('#') || query.contains('?') {
        return Err("malformed_request");
    }
    let mut params: HashMap<&str, &str> = HashMap::new();
    for part in query.split('&') {
        if part.is_empty() {
            return Err("malformed_request");
        }
        let (name, value) = part.split_once('=').ok_or("malformed_request")?;
        if name.is_empty() {
            return Err("malformed_request");
        }
        // 重复参数与未知参数都是无效输入。
        if params.insert(name, value).is_some() {
            return Err("malformed_request");
        }
    }
    // 核心参数是固定白名单；只有形状合法的 meta.* 可以作为扩展出现，且个数有界。
    if params.keys().any(|name| !PARAMS.contains(name) && !is_meta_key(name)) {
        return Err("malformed_request");
    }
    if params.keys().filter(|name| name.starts_with(META_PREFIX)).count() > MAX_META_ENTRIES {
        return Err("malformed_request");
    }
    let text = |name: &str| -> Result<Option<String>, &'static str> {
        match params.get(name) {
            Some(value) => percent_decode(value).map(Some).ok_or("malformed_request"),
            None => Ok(None),
        }
    };
    match params.get("v").copied() {
        Some("2" | "3") => {}
        // v1 与其他主版本都不得按 v2 猜测处理，也没有回退。
        Some(_) | None => return Err("unsupported_version"),
    }
    let event = text("event")?.ok_or("malformed_request")?;
    let review_id = text("reviewId")?.ok_or("malformed_request")?;
    let session_id = text("sessionId")?.ok_or("malformed_request")?;
    if !is_uuid(&review_id) || !is_uuid(&session_id) {
        return Err("malformed_request");
    }
    let reason = text("reason")?;
    let outcome = text("outcome")?;
    let head_oid = text("headOid")?;
    let worktree_state = text("worktreeState")?;
    let mut meta = BTreeMap::new();
    for (name, value) in &params {
        if let Some(key) = name.strip_prefix(META_PREFIX) {
            let value = percent_decode(value).ok_or("malformed_request")?;
            if !is_meta_value(&value) {
                return Err("malformed_request");
            }
            meta.insert(key.to_owned(), value);
        }
    }
    let revision_text = text("resultRevision")?;
    let result_revision = match (params.get("v").copied(), event.as_str(), revision_text.as_deref()) {
        (Some("3"), "returned", Some(raw)) if !raw.is_empty() && !raw.starts_with('0') && raw.bytes().all(|byte| byte.is_ascii_digit()) => {
            Some(raw.parse::<u64>().ok().filter(|revision| *revision <= 9_007_199_254_740_991).ok_or("malformed_request")?)
        }
        (Some("3"), "returned", _) => return Err("malformed_request"),
        (_, _, Some(_)) => return Err("malformed_request"),
        _ => None,
    };
    let parsed = match event.as_str() {
        "accepted" => {
            if reason.is_some() || outcome.is_some() || head_oid.is_some() || worktree_state.is_some() || !meta.is_empty() {
                return Err("malformed_request");
            }
            Ok(LinkEvent::Accepted { review_id, session_id })
        }
        "rejected" => {
            let reason = reason.ok_or("malformed_request")?;
            if !REJECT_REASONS.contains(&reason.as_str())
                || outcome.is_some()
                || head_oid.is_some()
                || worktree_state.is_some()
                || !meta.is_empty()
            {
                return Err("malformed_request");
            }
            Ok(LinkEvent::Rejected { review_id, session_id, reason })
        }
        "returned" => {
            let outcome = outcome.ok_or("malformed_request")?;
            if !OUTCOMES.contains(&outcome.as_str()) {
                return Err("malformed_request");
            }
            if reason.is_some() {
                return Err("malformed_request");
            }
            // 提交与合入必须带完整 OID；没有提交或合入的 reviewed 不得携带提交声明。
            let head_oid = match (outcome.as_str(), head_oid) {
                ("reviewed", None) => None,
                ("reviewed", Some(_)) => return Err("malformed_request"),
                (_, Some(oid)) if is_oid(&oid) => Some(oid),
                _ => return Err("malformed_request"),
            };
            // 工作区声明必填且与 outcome 正交；缺失不能默认成 clean。
            let worktree_state = worktree_state.ok_or("malformed_request")?;
            if !WORKTREE_STATES.contains(&worktree_state.as_str()) {
                return Err("malformed_request");
            }
            Ok(LinkEvent::Returned { review_id, session_id, outcome, head_oid, worktree_state, meta })
        }
        _ => Err("malformed_request"),
    }?;
    Ok(if params.get("v") == Some(&"3") { LinkEvent::V3 { event: Box::new(parsed), result_revision } } else { parsed })
}

/// 一条入站事件对注册表的结果。
enum UpdateOutcome {
    /// 该 reviewId 就是此 session 的最新审查，状态已更新。
    Applied,
    /// 注册表里从来没有这个 reviewId（应用重启后旧链接到达也走这里）。
    Unknown,
    /// 记录还在，但同一 session 已经发起了更新的审查。
    Superseded,
}

#[derive(Default)]
struct RegistryData {
    entries: HashMap<String, ReviewState>,
    latest: HashMap<String, String>,
    open_parents: HashMap<String, Option<String>>,
    /// Stable valid UUID v4 per canonical worktree path for offline directory reviews (R4).
    directory_sessions: HashMap<String, String>,
}

/// 内存态审查关联：每个 session 只认最新 reviewId，重启后自然清空。
#[derive(Default)]
pub(crate) struct ReviewRegistry {
    data: Mutex<RegistryData>,
}

impl ReviewRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, RegistryData> {
        self.data.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 记录一次新发起的审查，并使同一会话的旧 reviewId 失效。
    pub(crate) fn begin(&self, state: ReviewState) {
        let mut data = self.lock();
        let previous = data.latest.insert(state.session_id.clone(), state.review_id.clone());
        data.open_parents.insert(state.review_id.clone(), previous);
        data.entries.insert(state.review_id.clone(), state);
    }

    /// Register before exposing the URL. A running peer can receipt immediately during open_url.
    pub(crate) fn publish<F>(&self, state: ReviewState, open: F) -> Result<ReviewState, &'static str>
    where F: FnOnce() -> Result<(), ()> {
        let review_id = state.review_id.clone(); let session_id = state.session_id.clone();
        self.begin(state);
        if open().is_err() && self.rollback_open(&review_id, &session_id) { return Err("open_failed"); }
        self.lock().open_parents.remove(&review_id);
        self.latest_for_session(&session_id).ok_or("open_failed")
    }

    /// Remove only this still-unconfirmed attempt. Confirmed peer facts and concurrent newer
    /// attempts survive; dependent rollback parents skip a failed attempt rather than revive it.
    fn rollback_open(&self, review_id: &str, session_id: &str) -> bool {
        let mut data = self.lock();
        let Some(entry) = data.entries.get(review_id) else { return true; };
        if entry.session_id != session_id || entry.status != STATUS_OPENING { return false; }
        let previous = data.open_parents.remove(review_id).flatten();
        data.entries.remove(review_id);
        for parent in data.open_parents.values_mut() {
            if parent.as_deref() == Some(review_id) { *parent = previous.clone(); }
        }
        if data.latest.get(session_id).map(String::as_str) == Some(review_id) {
            if let Some(previous) = previous.filter(|id| data.entries.contains_key(id)) { data.latest.insert(session_id.into(), previous); }
            else { data.latest.remove(session_id); }
        }
        true
    }

    /// 只有当作最新 reviewId 且记录仍在时更新状态，旧请求不会被晚到的结果改写。
    /// 只有当作最新 reviewId 且记录仍在时更新状态，旧请求不会被晚到的结果改写。
    /// 完全没见过的 reviewId 与"存在但已被更新 review 取代"分开报告：前者是失效来源，
    /// 后者是迟到事件，界面上的下一步不同。
    fn update<F: FnOnce(&mut ReviewState)>(&self, review_id: &str, session_id: &str, update: F) -> UpdateOutcome {
        let mut data = self.lock();
        let Some(known_session) = data.entries.get(review_id).map(|entry| entry.session_id.clone()) else {
            return UpdateOutcome::Unknown;
        };
        if known_session != session_id {
            return UpdateOutcome::Unknown;
        }
        if data.latest.get(session_id).map(String::as_str) != Some(review_id) {
            return UpdateOutcome::Superseded;
        }
        match data.entries.get_mut(review_id) {
            Some(entry) => {
                update(entry);
                UpdateOutcome::Applied
            }
            None => UpdateOutcome::Unknown,
        }
    }

    /// 反馈接收只认这条会话当前的最新审查：被新链接取代或从未见过的 reviewId 都返回 None。
    pub(crate) fn feedback_source(&self, review_id: &str, session_id: &str) -> Option<ReviewState> {
        let data = self.lock();
        if data.latest.get(session_id).map(String::as_str) != Some(review_id) {
            return None;
        }
        data.entries.get(review_id).filter(|entry| entry.session_id == session_id).cloned()
    }

    pub(crate) fn latest_for_session(&self, session_id: &str) -> Option<ReviewState> {
        let data = self.lock();
        let review_id = data.latest.get(session_id)?;
        data.entries.get(review_id).cloned()
    }

    /// Allocate or reuse a valid UUID v4 session identifier for an offline
    /// worktree directory review so Twiglane v3 URL validation (`is_uuid`) always passes.
    pub(crate) fn session_id_for_directory(&self, canonical_path: &str) -> String {
        let mut data = self.lock();
        if let Some(existing) = data.directory_sessions.get(canonical_path) {
            return existing.clone();
        }
        let id = uuid::Uuid::new_v4().hyphenated().to_string();
        data.directory_sessions
            .insert(canonical_path.to_owned(), id.clone());
        id
    }

    /// Record only the result that requested this remote read. A newer return can finish first.
    pub(crate) fn checked_remote_return(
        &self,
        source: &ReviewState,
        status: CodeStatus,
        store: impl FnOnce(&ReviewState) -> Result<(), String>,
    ) -> Result<bool, String> {
        let mut current = Ok(false);
        self.update(&source.review_id, &source.session_id, |entry| {
            if entry.remote_binding.is_some() && entry.status == STATUS_RETURNED && entry.result_revision == source.result_revision {
                let writes_head = matches!(entry.outcome.as_deref(), Some("committed" | "merged"));
                let matches_result = |status: &CodeStatus| {
                    status.state == "ready"
                        && status.worktree_path.as_deref() == Some(entry.worktree_path.as_str())
                        && status.session_base == entry.baseline
                        && (entry.head_oid.is_none() || entry.head_oid == status.head_oid)
                        && (!writes_head || (entry.head_oid.is_some() && entry.head_oid != entry.baseline))
                        && status.uncommitted_files.is_some_and(|files| !matches!((entry.worktree_state.as_deref(), files), (Some("clean"), 1..) | (Some("dirty"), 0)))
                };
                let confirmed = matches_result(&status);
                // A second validation of the same result can finish after a
                // successful first read, even if the repository changes later.
                if !confirmed && entry.remote_check.as_ref().is_some_and(matches_result) {
                    current = Ok(true);
                    return;
                }
                if confirmed {
                    current = store(entry).map(|()| true);
                    if current.is_err() {
                        return;
                    }
                } else {
                    current = Ok(true);
                }
                entry.verified_head = if confirmed && writes_head { entry.head_oid.clone() } else { None };
                entry.remote_check = Some(status);
            }
        });
        current
    }

    /// A repeated delivery may retry remote validation only while the same
    /// source is current, and only with the same revision and payload.
    pub(crate) fn remote_return_retry(&self, event: &LinkEvent) -> Option<ReviewState> {
        let LinkEvent::Remote { event, result_revision: Some(revision) } = event else { return None; };
        let LinkEvent::Returned { review_id, session_id, outcome, head_oid, worktree_state, .. } = event.as_ref() else { return None; };
        let current = self.feedback_source(review_id, session_id)?;
        (current.remote_binding.is_some()
            && current.status == STATUS_RETURNED
            && current.result_revision == *revision
            && current.outcome.as_ref() == Some(outcome)
            && &current.head_oid == head_oid
            && current.worktree_state.as_ref() == Some(worktree_state))
            .then_some(current)
    }

    /// Record a baseline advance only after native HEAD and dirty-state verification.
    /// The UI still refreshes on every return; this protects the next review's baseline as well.
    pub(crate) fn recheck_return(&self, session_id: &str) {
        let Some(source) = self.latest_for_session(session_id) else { return; };
        if source.status != STATUS_RETURNED || !matches!(source.outcome.as_deref(), Some("committed" | "merged")) { return; }
        if source.remote_binding.is_some() { return; }
        let status = code_status(session_id, Path::new(&source.worktree_path));
        let valid = status.state == "ready" && status.head_oid == source.head_oid && source.head_oid != source.baseline
            && status.uncommitted_files.is_some_and(|files| !matches!((source.worktree_state.as_deref(), files), (Some("clean"), 1..) | (Some("dirty"), 0)));
        self.update(&source.review_id, session_id, |entry| {
            if entry.result_revision == source.result_revision && entry.head_oid == source.head_oid && entry.worktree_state == source.worktree_state && entry.outcome == source.outcome && entry.status == STATUS_RETURNED {
                entry.verified_head = if valid { source.head_oid } else { None };
            }
        });
    }

    /// 应用一条入站事件：未知或被取代的 reviewId 一律丢弃，不覆盖新结果。
    /// 未知来源回 `unknown_review`，迟到事件回 `superseded_review`，两者由调用方分别提示。
    pub(crate) fn apply(&self, event: LinkEvent) -> LinkOutcome {
        let (version, revision, event) = match event { LinkEvent::Remote { event, result_revision } => (1, result_revision, *event), LinkEvent::V3 { event, result_revision } => (3, result_revision, *event), event => (2, None, event) };
        let (review_id, session_id) = match &event {
            LinkEvent::Opening { review_id, session_id } | LinkEvent::Accepted { review_id, session_id } | LinkEvent::Rejected { review_id, session_id, .. }
            | LinkEvent::Returned { review_id, session_id, .. } => (review_id.clone(), session_id.clone()),
            LinkEvent::Remote { .. } | LinkEvent::V3 { .. } => return LinkOutcome::ignored("malformed_request"),
        };
        // Identity, ordering and mutation share one critical section. Concurrent IPC handlers
        // must not both pass a stale revision check and then overwrite each other.
        let mut data = self.lock();
        let Some(source) = data.entries.get(&review_id) else { return LinkOutcome::ignored("unknown_review"); };
        if source.session_id != session_id { return LinkOutcome::ignored("unknown_review"); }
        if data.latest.get(&session_id) != Some(&review_id) { return LinkOutcome::ignored("superseded_review"); }
        let source = data.entries.get_mut(&review_id).expect("source was checked above");
        if source.protocol_version != version { return LinkOutcome::ignored("source_version_mismatch"); }
        if version == 1 && (source.status == STATUS_REJECTED || (source.status == STATUS_ACCEPTED && !matches!(event, LinkEvent::Returned { .. })) || (matches!(event, LinkEvent::Opening { .. }) && source.status != STATUS_OPENING)) { return LinkOutcome::ignored("late_receipt"); }
        if version != 2 && source.status == STATUS_RETURNED && !matches!(event, LinkEvent::Returned { .. }) {
            return LinkOutcome::ignored("late_receipt");
        }
        if version != 2 && revision.is_some_and(|revision| revision <= source.result_revision) {
            return LinkOutcome::ignored("duplicate_result");
        }
        if let LinkEvent::Returned { outcome, .. } = &event {
            let stage = |value: &str| OUTCOMES.iter().position(|stage| *stage == value);
            if version == 1 && source.outcome.as_deref().and_then(stage) > stage(outcome) {
                return LinkOutcome::ignored("late_result");
            }
        }
        let mut result = LinkOutcome { remote_target_id: source.remote_binding.as_ref().map(|b| b.target_id.clone()), kind: String::new(), session_id: Some(session_id), review_id: Some(review_id), outcome: None, head_oid: None, worktree_state: None, reason: None };
        match event {
            LinkEvent::Remote { .. } | LinkEvent::V3 { .. } => return LinkOutcome::ignored("malformed_request"),
            LinkEvent::Opening { .. } => { source.status = "preparing".into(); result.kind = "opening".into(); }
            LinkEvent::Accepted { .. } => { source.status = STATUS_ACCEPTED.into(); result.kind = "accepted".into(); }
            LinkEvent::Rejected { reason, .. } => { source.status = STATUS_REJECTED.into(); source.reason = Some(reason.clone()); result.kind = "rejected".into(); result.reason = Some(reason); }
            LinkEvent::Returned { outcome, head_oid, worktree_state, meta, .. } => {
                source.status = STATUS_RETURNED.into(); source.result_revision = revision.unwrap_or(0); source.verified_head = None; source.remote_check = None;
                source.outcome = Some(outcome.clone()); source.head_oid = head_oid.clone(); source.worktree_state = Some(worktree_state.clone()); source.meta = meta;
                result.kind = "returned".into(); result.outcome = Some(outcome); result.head_oid = head_oid; result.worktree_state = Some(worktree_state);
            }
        }
        if result.kind != "rejected" { source.reason = None; }
        result
    }

}

fn now_millis() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as u64).unwrap_or(0)
}

/// 新建一条 opening 审查记录。每次显式发起或重试都会得到新的 reviewId。
pub(crate) fn new_review(session_id: &str, worktree_path: &str, baseline: Option<String>) -> ReviewState {
    ReviewState {
        verified_head: None,
        remote_binding: None,
        remote_check: None,
        result_revision: 0,
        protocol_version: 3,
        workspace_id: None,
        repository_id: None,
        workspace_name: None,
        review_id: uuid::Uuid::new_v4().hyphenated().to_string(),
        session_id: session_id.into(),
        worktree_path: worktree_path.into(),
        baseline,
        status: STATUS_OPENING.into(),
        reason: None,
        outcome: None,
        head_oid: None,
        worktree_state: None,
        meta: BTreeMap::new(),
        created_at: now_millis(),
    }
}

/// 远程会话在本机没有可审查的目录，必须在 native 层拒绝。
pub(crate) fn review_target(directory: Option<PathBuf>) -> Result<PathBuf, &'static str> {
    directory.ok_or("remote_session")
}

/// 工作树根目录（rev-parse --show-toplevel 的规范结果）。
pub(crate) fn worktree_root(directory: &Path) -> Result<PathBuf, &'static str> {
    let (ok, stdout) = run_git(directory, &["rev-parse", "--show-toplevel"])?;
    let text = stdout.trim_end_matches(['\r', '\n']).trim();
    if !ok || text.is_empty() {
        return Err("not_a_worktree");
    }
    PathBuf::from(text).canonicalize().map_err(|_| "invalid_path")
}

/// 目录必须就是工作树根目录：子目录、父仓库和同名仓库都不能替代。
pub(crate) fn checked_worktree(directory: &Path) -> Result<PathBuf, &'static str> {
    let canonical = directory.canonicalize().map_err(|_| "invalid_path")?;
    let root = worktree_root(&canonical)?;
    if root != canonical {
        return Err("not_a_worktree");
    }
    Ok(root)
}

/// 审查基线：会话在这个工作树启动时的 HEAD（仍是当前 HEAD 的祖先时），历史被改写后取
/// 两者的共同祖先；没有启动记录时退回发起时的 HEAD。同一会话上一次审查返回了提交或合入、
/// 且那个提交仍在当前历史里时，从那里算起，已审查过的提交不再重复出现。
/// 空仓库读不到时为 None，链接里也不会出现。
pub(crate) fn baseline(session_id: &str, root: &Path, previous: Option<&ReviewState>) -> Option<String> {
    let start = crate::session_baseline::for_root(session_id, root)
        .and_then(|start| crate::session_baseline::review_base(&start, root));
    let path = url_path(root).ok();
    let reviewed = previous
        .filter(|review| review.status == STATUS_RETURNED)
        .filter(|review| matches!(review.outcome.as_deref(), Some("committed" | "merged")))
        .filter(|review| path.as_deref() == Some(review.worktree_path.as_str()))
        .filter(|review| review.verified_head.is_some() && review.verified_head == review.head_oid)
        .and_then(|review| review.head_oid.clone())
        .filter(|oid| is_oid(oid))
        .filter(|oid| crate::session_baseline::is_ancestor(root, oid, "HEAD"))
        .filter(|oid| start.as_deref().is_none_or(|start| crate::session_baseline::is_ancestor(root, start, oid)));
    reviewed.or(start).or_else(|| head_oid(root))
}

fn head_oid(root: &Path) -> Option<String> {
    let (ok, stdout) = run_git(root, &["rev-parse", "--verify", "HEAD"]).ok()?;
    let text = stdout.trim();
    (ok && is_oid(text)).then(|| text.to_owned())
}

/// 读取目标 worktree 的真实分支、HEAD 与完整未提交文件数。
pub(crate) fn code_status(session_id: &str, directory: &Path) -> CodeStatus {
    let root = match checked_worktree(directory) {
        Ok(root) => root,
        Err(reason) => {
            let path = crate::launch::terminal_path(directory).ok();
            return CodeStatus::unknown(session_id, path, reason);
        }
    };
    let path = crate::launch::terminal_path(&root).ok();
    let start = crate::session_baseline::for_root(session_id, &root);
    match crate::git_status::read(&root) {
        Ok(snapshot) => CodeStatus {
            session_id: session_id.into(),
            worktree_path: path,
            branch: snapshot.branch,
            head_oid: snapshot.head_oid,
            uncommitted_files: Some(snapshot.files),
            session_files: start.as_ref().and_then(|start| crate::session_baseline::session_changes(start, &root).ok()),
            session_base: start.and_then(|start| start.head.clone()),
            state: "ready".into(),
            reason: None,
        },
        Err(reason) => CodeStatus::unknown(session_id, path, reason),
    }
}

/// 链接里使用的规范路径文字：DOS/UNC 形式、正斜杠分隔。
pub(crate) fn url_path(root: &Path) -> Result<String, &'static str> {
    let text = crate::launch::terminal_path(root).map_err(|_| "invalid_path")?;
    #[cfg(target_os = "windows")]
    let text = text.replace('\\', "/");
    if !is_valid_path(&text) {
        return Err("invalid_path");
    }
    Ok(text)
}

/// 命令层统一使用的稳定错误码。
pub(crate) fn api_error(code: &'static str) -> ApiError {
    let (message, action) = match code {
        "session_unknown" => ("找不到这个会话，无法发起审查。", "重新选择一个进行中的本地会话后重试。"),
        "remote_review_restart" => ("无法确认旧远端会话正在使用的工作树。", "请在目标工作树重新开启远端会话，再发起审查。"),
        "target_changed" => ("远端会话、SSH 主机或工作树的身份已变化。", "重新选择原远端会话并核对配置。"),
        "remote_session" => ("会话没有本机工作树。", "从原远端会话重新发起审查。"),
        "invalid_path" => ("会话目录已经失效或无法读取。", "确认目录仍然存在后重试。"),
        "invalid_baseline" => ("无法核实远端会话记录的 Git 基线。", "恢复原基线后重试，或在正确的工作树重新开启会话。"),
        "not_a_worktree" => ("这个目录不是 Git 工作树根目录。", "在会话所在的工作树根目录中重新发起。"),
        "git_missing" => ("找不到 Git，无法读取工作树状态。", "安装 Git 后重试。"),
        "path_too_long" => ("工作树路径太长，无法生成审查链接。", "把工作树放到更短的路径下再发起审查。"),
        "output_too_large" => ("工作树的改动太多，这次没有读完。", "在终端里整理改动后重试。"),
        "read_failed" => ("这次没有读到工作树的 Git 状态。", "稍后重试；期间显示为未知。"),
        "open_failed" => ("系统没有接受打开 Twiglane 的请求。", "确认已安装 Twiglane 后重试，或手动打开它。"),
        _ => ("审查操作没有完成。", "确认会话与工作树状态后重试。"),
    };
    ApiError { code, message: message.into(), action, data_directory: None, remote: None, launch_stage: None }
}
#[cfg(test)]
mod tests {
    use super::*;

    const REVIEW_ID: &str = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
    const SESSION_ID: &str = "0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0";
    const OID: &str = "4f3c2b1a0f9e8d7c6b5a4938271605f4e3d2c1b0";

    #[test]
    fn inbound_links_reject_version_scheme_and_parameter_violations() {
        let cases = [
            format!("cliora://review?v=4&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}"),
            format!("cliora://review?v=1&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}"),
            format!("cliora://review?v=1&event=returned&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&outcome=reviewed"),
            format!("cliora://review?event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}"),
            format!("cliora://other?v=2&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}"),
            format!("twiglane://review?v=3&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}"),
            format!("cliora://review/path?v=2&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}"),
            format!("cliora://review?v=2&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}#x"),
            format!("cliora://review?v=2&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&foo=1"),
            format!("cliora://review?v=2&event=accepted&reviewId={REVIEW_ID}&reviewId={REVIEW_ID}&sessionId={SESSION_ID}"),
            format!("cliora://review?v=2&event=accepted&reviewId=not-a-uuid&sessionId={SESSION_ID}"),
            format!("cliora://review?v=2&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&reason=open_failed"),
            format!("cliora://review?v=2&event=returned&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&worktreeState=clean&outcome=committed"),
            format!("cliora://review?v=2&event=returned&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&worktreeState=clean&outcome=reviewed&headOid={OID}"),
            format!("cliora://review?v=2&event=returned&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&worktreeState=clean&outcome=committed&headOid={OID}&reason=open_failed"),
            format!("cliora://review?v=2&event=returned&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&worktreeState=clean&outcome=merged&headOid={}", &OID[..7]),
            format!("cliora://review?v=2&event=returned&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&worktreeState=clean&outcome=merged&headOid={}", OID.to_uppercase()),
            format!("cliora://review?v=2&event=unknown&reviewId={REVIEW_ID}&sessionId={SESSION_ID}"),
            format!("cliora://review?v=2&event=rejected&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&reason=whatever"),
            format!("cliora://review?v=2&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID} "),
        ];
        for case in cases {
            assert!(parse_event_url(&case).is_err(), "should reject: {case}");
        }
    }

    #[test]
    fn an_over_long_link_is_rejected_before_parsing() {
        let padding = "a".repeat(MAX_URL_BYTES);
        let url = format!(
            "cliora://review?v=2&event=accepted&reviewId={REVIEW_ID}&sessionId={SESSION_ID}&pad={padding}"
        );
        assert_eq!(parse_event_url(&url), Err("malformed_request"));
    }

}
