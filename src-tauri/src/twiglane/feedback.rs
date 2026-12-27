//! feedback-v1 接收：严格 URL、一次性私有文件、digest 与内存暂存。
//!
//! 协议唯一来源是 docs/integrations/twiglane-review-feedback-v1.md。这个模块只做接收侧：
//! 解析 cliora://review-feedback?v=1&...，读取并校验一次性交接文件，把有界意见读入内存供
//! 预览，然后删除文件。它不启动 CLI、不写 PTY、不写 Git；发送由命令层在用户确认后单独触发。

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::commands::ApiError;

use super::{is_uuid, ReviewState};

/// 交接目录名：两端都在各自平台的临时根目录下使用同一个子目录。
const DIRECTORY: &str = "cliora-review-feedback";
/// 入站 host。
const HOST: &str = "review-feedback";
/// 协议规定的整条 URL 上限（UTF-8 字节）。
const MAX_URL_BYTES: usize = 2048;
/// 文件与内容上限：整文件 1 MiB、单条正文 16 KiB、整批 64 条。
const MAX_FILE_BYTES: usize = 1024 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024;
const MAX_COMMENTS: usize = 64;
const MAX_PATH_CHARS: usize = 500;
const MAX_WORKTREE_CHARS: usize = 1000;
const MAX_RANGE_VERSION_CHARS: usize = 200;
/// 深链允许的六个参数名；任何其它名字、重复或空值都无效。
const PARAMS: [&str; 6] = ["v", "feedbackId", "reviewId", "sessionId", "resultRevision", "digest"];
/// JS 安全整数上限。
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// 一条意见。字段顺序即 digest 规范里的顺序，oldNo/newNo 必须显式写成 null。
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeedbackComment {
    pub id: String,
    pub path: String,
    pub hunk_index: u64,
    pub kind: String,
    pub old_no: Option<i64>,
    pub new_no: Option<i64>,
    pub body: String,
}

/// 交接文件的完整 schema。deny_unknown_fields 让任何额外字段都失败。
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeedbackFile {
    pub v: u8,
    pub feedback_id: String,
    pub review_id: String,
    pub session_id: String,
    pub result_revision: u64,
    pub worktree_path: String,
    pub range_version: String,
    pub baseline_oid: String,
    pub head_oid: String,
    pub comments: Vec<FeedbackComment>,
    pub digest: String,
}

/// digest 覆盖的正文：同一结构去掉 digest 后的紧凑序列化。字段顺序与协议第 6 节一致。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FeedbackBody<'a> {
    v: u8,
    feedback_id: &'a str,
    review_id: &'a str,
    session_id: &'a str,
    result_revision: u64,
    worktree_path: &'a str,
    range_version: &'a str,
    baseline_oid: &'a str,
    head_oid: &'a str,
    comments: &'a [FeedbackComment],
}

/// 深链携带的标识。正文、路径与代码都不出现在 URL 里。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FeedbackLink {
    pub(crate) feedback_id: String,
    pub(crate) review_id: String,
    pub(crate) session_id: String,
    pub(crate) result_revision: u64,
    pub(crate) digest: String,
}

/// 只读预览：前端展示来源、数量与逐条意见，不含任何可执行动作。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackPreview {
    pub feedback_id: String,
    pub review_id: String,
    pub session_id: String,
    pub result_revision: u64,
    pub worktree_path: String,
    pub range_version: String,
    pub comment_count: usize,
    pub comments: Vec<FeedbackCommentView>,
    /// prepared 或 written：后者表示这次反馈已经写过一次终端。
    pub state: String,
}

/// 预览里的一条意见；原样保留行定位与正文，供用户阅读与复制。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackCommentView {
    pub path: String,
    pub kind: String,
    pub old_no: Option<i64>,
    pub new_no: Option<i64>,
    pub body: String,
}

/// 一次发送的结果。written 只表示 write/flush 成功，不代表 Agent 已接受。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackSendOutcome {
    pub feedback_id: String,
    pub session_id: String,
    pub state: String,
}

/// 一次发送的四个状态。`sending` 只在写 PTY 期间存在，它让并发的第二次调用来不及再写一遍；
/// `uncertain` 表示已经尝试写入但结果未知，此后这批意见只能复制，不能再发。
pub(crate) const STATE_PREPARED: &str = "prepared";
pub(crate) const STATE_SENDING: &str = "sending";
pub(crate) const STATE_WRITTEN: &str = "written";
pub(crate) const STATE_UNCERTAIN: &str = "uncertain";

/// 已暂存的一批意见。
#[derive(Clone, Debug)]
pub(crate) struct StagedFeedback {
    pub(crate) file: Arc<FeedbackFile>,
    pub(crate) state: &'static str,
}

#[derive(Default)]
struct StoreData {
    entries: HashMap<String, StagedFeedback>,
    /// 出现过的 feedbackId：文件已消费后同一标识不能再次暂存。
    seen: HashSet<String>,
}

/// 运行期暂存。重启后自然清空：来源失效，不自动消费或发送。
#[derive(Default)]
pub(crate) struct FeedbackStore {
    data: Mutex<StoreData>,
}

fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// 参数值只含未保留字符：不接受百分号编码、加号空格或裸空白。
fn is_plain_value(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~'))
}

fn is_absolute_worktree(value: &str) -> bool {
    // The wire format accepts POSIX paths even when the receiver runs on Windows.
    if value.starts_with('/') || Path::new(value).is_absolute() {
        return true;
    }
    // Windows 盘符形式在以非 Windows 目标编译的测试里也要能判断。
    let bytes = value.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\')
}

/// 校验一条入站深链，返回其中的标识。失败返回协议里的稳定错误码。
pub(crate) fn parse_feedback_url(url: &str) -> Result<FeedbackLink, &'static str> {
    if url.len() > MAX_URL_BYTES || url.chars().any(|character| character.is_control() || character.is_whitespace()) {
        return Err("feedback_url_invalid");
    }
    let rest = url.strip_prefix("cliora://").ok_or("feedback_url_invalid")?;
    let (authority, query) = rest.split_once('?').ok_or("feedback_url_invalid")?;
    // 系统会把无路径 URL 规范化成 host 后跟一个斜杠；再多斜杠或任何路径段都不是本协议。
    if authority.strip_suffix('/').unwrap_or(authority) != HOST || query.contains('#') || query.contains('?') {
        return Err("feedback_url_invalid");
    }
    let mut params: HashMap<&str, &str> = HashMap::new();
    for part in query.split('&') {
        let (name, value) = part.split_once('=').ok_or("feedback_url_invalid")?;
        if !PARAMS.contains(&name) || !is_plain_value(value) {
            return Err("feedback_url_invalid");
        }
        if params.insert(name, value).is_some() {
            return Err("feedback_url_invalid");
        }
    }
    if params.len() != PARAMS.len() {
        return Err("feedback_url_invalid");
    }
    if params["v"] != "1" {
        return Err("feedback_unsupported_version");
    }
    let feedback_id = params["feedbackId"];
    let review_id = params["reviewId"];
    let session_id = params["sessionId"];
    if !is_uuid(feedback_id) || !is_uuid(review_id) || !is_uuid(session_id) {
        return Err("feedback_url_invalid");
    }
    let digest = params["digest"];
    if !is_lower_hex(digest, 64) {
        return Err("feedback_url_invalid");
    }
    let revision = params["resultRevision"];
    // 不接受前导零、符号或空值。
    if revision.is_empty() || (revision.len() > 1 && revision.starts_with('0')) || !revision.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("feedback_url_invalid");
    }
    let result_revision = revision.parse::<u64>().ok().filter(|value| *value <= MAX_SAFE_INTEGER).ok_or("feedback_url_invalid")?;
    Ok(FeedbackLink {
        feedback_id: feedback_id.to_owned(),
        review_id: review_id.to_owned(),
        session_id: session_id.to_owned(),
        result_revision,
        digest: digest.to_owned(),
    })
}

/// 交接文件路径固定为 temp/cliora-review-feedback/feedbackId.json；调用方不能指定路径。
pub(crate) fn feedback_file_path(feedback_id: &str) -> Result<PathBuf, &'static str> {
    if !is_uuid(feedback_id) {
        return Err("feedback_url_invalid");
    }
    Ok(std::env::temp_dir().join(DIRECTORY).join(format!("{feedback_id}.json")))
}

/// 目录必须是当前用户独占的普通目录；符号链接或宽权限一律拒绝。
fn check_directory(path: &Path) -> Result<(), &'static str> {
    let metadata = std::fs::symlink_metadata(path).map_err(|_| "feedback_read_failed")?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("feedback_read_failed");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // 0700：其他用户没有任何访问权限，等价于协议要求的当前用户隔离。
        if metadata.mode() & 0o077 != 0 {
            return Err("feedback_read_failed");
        }
    }
    Ok(())
}

fn read_file_bounded(path: &Path) -> Result<Vec<u8>, &'static str> {
    let metadata = std::fs::symlink_metadata(path).map_err(|_| "feedback_read_failed")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err("feedback_read_failed");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.mode() & 0o077 != 0 {
            return Err("feedback_read_failed");
        }
    }
    if metadata.len() > MAX_FILE_BYTES as u64 {
        return Err("feedback_too_large");
    }
    let file = std::fs::File::open(path).map_err(|_| "feedback_read_failed")?;
    let mut buffer = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_FILE_BYTES as u64 + 1).read_to_end(&mut buffer).map_err(|_| "feedback_read_failed")?;
    if buffer.len() > MAX_FILE_BYTES {
        return Err("feedback_too_large");
    }
    Ok(buffer)
}

fn digest_of(file: &FeedbackFile) -> Result<String, &'static str> {
    let body = FeedbackBody {
        v: file.v,
        feedback_id: &file.feedback_id,
        review_id: &file.review_id,
        session_id: &file.session_id,
        result_revision: file.result_revision,
        worktree_path: &file.worktree_path,
        range_version: &file.range_version,
        baseline_oid: &file.baseline_oid,
        head_oid: &file.head_oid,
        comments: &file.comments,
    };
    let serialized = serde_json::to_vec(&body).map_err(|_| "feedback_invalid")?;
    Ok(crate::hex_lower(&Sha256::digest(&serialized)))
}

fn is_relative_repo_path(value: &str) -> bool {
    let count = value.chars().count();
    (1..=MAX_PATH_CHARS).contains(&count)
        && !value.starts_with('/')
        && !value.ends_with('/')
        && !value.contains('\\')
        && !value.chars().any(char::is_control)
        && value.split('/').all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

fn is_comment_body(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_BODY_BYTES
        && !value.chars().any(|character| character.is_control() && character != '\n' && character != '\t')
}

/// 校验文件 schema 中不靠 serde 表达的约束：标识形态、行类型、路径、正文、上限与 digest。
fn validate_file(file: &FeedbackFile) -> Result<(), &'static str> {
    if file.v != 1 {
        return Err("feedback_unsupported_version");
    }
    if !is_uuid(&file.feedback_id) || !is_uuid(&file.review_id) || !is_uuid(&file.session_id) {
        return Err("feedback_invalid");
    }
    if file.result_revision > MAX_SAFE_INTEGER {
        return Err("feedback_invalid");
    }
    let worktree_chars = file.worktree_path.chars().count();
    if !(1..=MAX_WORKTREE_CHARS).contains(&worktree_chars)
        || !is_absolute_worktree(&file.worktree_path)
        || file.worktree_path.chars().any(char::is_control)
    {
        return Err("feedback_invalid");
    }
    let range_chars = file.range_version.chars().count();
    if !(1..=MAX_RANGE_VERSION_CHARS).contains(&range_chars) || file.range_version.chars().any(char::is_control) {
        return Err("feedback_invalid");
    }
    if !is_lower_hex(&file.baseline_oid, 40) || !is_lower_hex(&file.head_oid, 40) {
        return Err("feedback_invalid");
    }
    if file.comments.is_empty() || file.comments.len() > MAX_COMMENTS {
        return Err("feedback_too_large");
    }
    let mut ids = HashSet::new();
    for comment in &file.comments {
        if !is_uuid(&comment.id) || !ids.insert(comment.id.as_str()) {
            return Err("feedback_invalid");
        }
        if !is_relative_repo_path(&comment.path) || !matches!(comment.kind.as_str(), "add" | "del" | "context") {
            return Err("feedback_invalid");
        }
        if comment.old_no.is_none() && comment.new_no.is_none() {
            return Err("feedback_invalid");
        }
        if !is_comment_body(&comment.body) {
            return Err("feedback_invalid");
        }
    }
    if !is_lower_hex(&file.digest, 64) {
        return Err("feedback_invalid");
    }
    if digest_of(file)? != file.digest {
        return Err("feedback_digest_mismatch");
    }
    Ok(())
}

/// 从固定交接目录读取并校验一次性文件；删除在暂存成功之后进行（见 consume_file）。
pub(crate) fn receive_file(link: &FeedbackLink) -> Result<FeedbackFile, &'static str> {
    let path = feedback_file_path(&link.feedback_id)?;
    if let Some(directory) = path.parent() {
        check_directory(directory)?;
    }
    read_from(&path, link)
}

/// 读取、校验并核对深链声明。独立出来便于用临时目录验证一次性与上限行为。
fn read_from(path: &Path, link: &FeedbackLink) -> Result<FeedbackFile, &'static str> {
    let bytes = read_file_bounded(path)?;
    let file: FeedbackFile = serde_json::from_slice(&bytes).map_err(|_| "feedback_invalid")?;
    drop(bytes);
    validate_file(&file)?;
    // 深链只是索引：它声明的标识与 digest 必须就是文件里的那一批。
    if file.feedback_id != link.feedback_id
        || file.review_id != link.review_id
        || file.session_id != link.session_id
        || file.result_revision != link.result_revision
        || file.digest != link.digest
    {
        return Err("feedback_digest_mismatch");
    }
    Ok(file)
}

/// 文件已被读入内存后消费掉；失败时不保留暂存，保证同一文件不会被读第二次。
pub(crate) fn consume_file(feedback_id: &str) -> Result<(), &'static str> {
    consume_path(&feedback_file_path(feedback_id)?)
}

fn consume_path(path: &Path) -> Result<(), &'static str> {
    std::fs::remove_file(path).map_err(|_| "feedback_consume_failed")
}

fn canonical(path: &str) -> Option<PathBuf> {
    Path::new(path).canonicalize().ok()
}

/// 与当前来源核对：reviewId/sessionId、resultRevision、canonical worktree 与任务起点。
/// 旧结果、目录改变或来源失效都在这里失败，绝不创建替代会话。
pub(crate) fn check_source(file: &FeedbackFile, source: Option<&ReviewState>) -> Result<(), &'static str> {
    let source = source.ok_or("feedback_stale")?;
    if source.review_id != file.review_id || source.session_id != file.session_id {
        return Err("feedback_stale");
    }
    if source.result_revision != file.result_revision {
        return Err("feedback_stale");
    }
    // 审阅打开后直接写意见、还没有返回过结果，是 feedback-v1 允许的 resultRevision 0；
    // 返回过之后只认最近一次 returned。
    let first_round = source.status == super::STATUS_ACCEPTED && file.result_revision == 0;
    if source.status != super::STATUS_RETURNED && !first_round {
        return Err("feedback_stale");
    }
    if source.head_oid.is_some() && source.head_oid.as_deref() != Some(file.head_oid.as_str()) {
        return Err("feedback_stale");
    }
    if let Some(baseline) = source.baseline.as_deref() {
        if baseline != file.baseline_oid {
            return Err("feedback_stale");
        }
    }
    // 同一个工作树在不同写法下必须等价；任一路径无法解析时按字面比较（失败闭合）。
    let source_path = canonical(&source.worktree_path).unwrap_or_else(|| PathBuf::from(&source.worktree_path));
    let file_path = canonical(&file.worktree_path).unwrap_or_else(|| PathBuf::from(&file.worktree_path));
    if source_path != file_path {
        return Err("feedback_worktree_changed");
    }
    Ok(())
}

/// 一个可能的写入目标：本地、正在运行的会话及其当前目录。
pub(crate) struct SendCandidate {
    pub(crate) id: String,
    pub(crate) directory: Option<PathBuf>,
}

fn same_worktree(directory: Option<&PathBuf>, worktree_path: &str) -> bool {
    let Some(directory) = directory else { return false };
    // 任一侧无法解析时按字面比较，失败闭合而不是放宽成"都可能"。
    let left = directory.canonicalize().unwrap_or_else(|_| directory.clone());
    let right = Path::new(worktree_path).canonicalize().unwrap_or_else(|_| PathBuf::from(worktree_path));
    left == right
}

/// 恢复会创建新的会话 id 并忘记旧 id，所以发送目标不能只看批次里的 sessionId。
///
/// 批次仍然绑定原会话的审查来源（reviewId、结果版本、起点），这里只解析"写到哪一个正在运行的
/// 本地会话"：界面显式指定的会话优先，其次是原会话，最后是同一个 canonical 工作树里唯一的
/// 运行会话（恢复出来的那一个）。多于一个候选时不猜，宁可拒绝也不写错终端。
pub(crate) fn choose_target(file: &FeedbackFile, requested: Option<&str>, candidates: &[SendCandidate]) -> Result<String, &'static str> {
    let find = |id: &str| candidates.iter().find(|candidate| candidate.id == id);
    for id in [requested, Some(file.session_id.as_str())].into_iter().flatten() {
        if let Some(candidate) = find(id) {
            if !same_worktree(candidate.directory.as_ref(), &file.worktree_path) {
                return Err("feedback_worktree_changed");
            }
            return Ok(candidate.id.clone());
        }
    }
    let mut matching = candidates.iter().filter(|candidate| same_worktree(candidate.directory.as_ref(), &file.worktree_path));
    match (matching.next(), matching.next()) {
        (Some(only), None) => Ok(only.id.clone()),
        (None, _) => Err("feedback_session_ended"),
        (Some(_), Some(_)) => Err("feedback_target_ambiguous"),
    }
}

fn preview_of(file: &FeedbackFile, state: &str) -> FeedbackPreview {
    FeedbackPreview {
        feedback_id: file.feedback_id.clone(),
        review_id: file.review_id.clone(),
        session_id: file.session_id.clone(),
        result_revision: file.result_revision,
        worktree_path: file.worktree_path.clone(),
        range_version: file.range_version.clone(),
        comment_count: file.comments.len(),
        comments: file
            .comments
            .iter()
            .map(|comment| FeedbackCommentView {
                path: comment.path.clone(),
                kind: comment.kind.clone(),
                old_no: comment.old_no,
                new_no: comment.new_no,
                body: comment.body.clone(),
            })
            .collect(),
        state: state.to_owned(),
    }
}

impl FeedbackStore {
    fn lock(&self) -> std::sync::MutexGuard<'_, StoreData> {
        self.data.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 同一 feedbackId 只暂存一次：已经出现过的标识（含已发送、已取消）都视为重复。
    pub(crate) fn stage(&self, file: FeedbackFile) -> Result<FeedbackPreview, &'static str> {
        let mut data = self.lock();
        if data.seen.contains(&file.feedback_id) {
            return Err("feedback_duplicate");
        }
        data.seen.insert(file.feedback_id.clone());
        let preview = preview_of(&file, STATE_PREPARED);
        data.entries.insert(file.feedback_id.clone(), StagedFeedback { file: Arc::new(file), state: STATE_PREPARED });
        Ok(preview)
    }

    /// 这个标识是否已经接收过（含已发送与已取消），用于在读取文件之前就拒绝重复投递。
    pub(crate) fn is_known(&self, feedback_id: &str) -> bool {
        self.lock().seen.contains(feedback_id)
    }

    /// 在 store 锁内把 prepared 原子切成 sending，并交出这一批意见。
    ///
    /// 检查与占用是同一个临界区，所以两个并发调用里只有一个能拿到 `Ok`，另一个只会得到
    /// 明确的拒绝，绝不会写第二次。已发送（written）、结果未知（uncertain）和正在写入
    /// （sending）都不是可发送状态。
    pub(crate) fn begin_send(&self, feedback_id: &str) -> Result<Arc<FeedbackFile>, &'static str> {
        let mut data = self.lock();
        let entry = data.entries.get_mut(feedback_id).ok_or("feedback_unknown")?;
        match entry.state {
            STATE_PREPARED => {
                entry.state = STATE_SENDING;
                Ok(Arc::clone(&entry.file))
            }
            STATE_SENDING => Err("feedback_send_in_progress"),
            STATE_UNCERTAIN => Err("feedback_send_uncertain"),
            _ => Err("feedback_already_sent"),
        }
    }

    /// 写入结束：成功记为 written，失败或结果未知记为 uncertain。两者都不能再发。
    pub(crate) fn finish_send(&self, feedback_id: &str, written: bool) -> Option<&'static str> {
        let mut data = self.lock();
        let entry = data.entries.get_mut(feedback_id)?;
        if entry.state == STATE_SENDING {
            entry.state = if written { STATE_WRITTEN } else { STATE_UNCERTAIN };
        }
        Some(entry.state)
    }

    /// 写入之前的复核失败（会话已结束、目录变了等）没有碰过 PTY，退回 prepared 让用户恢复后重试。
    pub(crate) fn abort_send(&self, feedback_id: &str) -> Option<&'static str> {
        let mut data = self.lock();
        let entry = data.entries.get_mut(feedback_id)?;
        if entry.state == STATE_SENDING {
            entry.state = STATE_PREPARED;
        }
        Some(entry.state)
    }

    /// 取消只清掉运行期暂存；标识仍保留在 seen 里，同一批不会被再次暂存。
    pub(crate) fn dismiss(&self, feedback_id: &str) -> bool {
        self.lock().entries.remove(feedback_id).is_some()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) fn len(&self) -> usize {
        self.lock().entries.len()
    }
}

/// 写进终端的正文：只含意见定位与内容，不含反馈 ID 之外的任何路径或凭据。
pub(crate) fn prompt_text(file: &FeedbackFile) -> String {
    let mut text = format!("Twiglane 审阅意见（共 {} 条）：\n\n", file.comments.len());
    for (index, comment) in file.comments.iter().enumerate() {
        let line = comment.new_no.or(comment.old_no).map(|line| line.to_string()).unwrap_or_else(|| "-".into());
        text.push_str(&format!("{}. {}:{} ({})\n{}\n\n", index + 1, comment.path, line, comment.kind, comment.body.trim_end()));
    }
    text
}

/// 命令层统一使用的稳定错误码。日志与界面只说原因，不回显正文。
pub(crate) fn api_error(code: &'static str) -> ApiError {
    let (message, action) = match code {
        "feedback_url_invalid" => ("这条审阅意见链接不完整。", "在 Twiglane 中重新准备送回原任务。"),
        "feedback_unsupported_version" => ("这条审阅意见链接的版本不受支持。", "更新两端应用后重新准备。"),
        "feedback_invalid" => ("审阅意见文件的结构不符合协议。", "在 Twiglane 中重新准备送回原任务。"),
        "feedback_too_large" => ("这批审阅意见超过了单次上限。", "减少意见条数或缩短内容后重新准备。"),
        "feedback_duplicate" => ("这批审阅意见已经接收过。", "在 Twiglane 中重新准备一批新的意见。"),
        "feedback_digest_mismatch" => ("审阅意见内容与链接声明的摘要不一致。", "在 Twiglane 中重新准备送回原任务。"),
        "feedback_read_failed" => ("无法读取本机审阅意见文件。", "确认文件权限后重新准备送回原任务。"),
        "feedback_consume_failed" => ("审阅意见文件没有成功标记为已读。", "重新准备送回原任务，避免重复使用同一批意见。"),
        "feedback_stale" => ("这批审阅意见对应的结果已经过期。", "回到 Twiglane 重新准备，不要发送旧意见。"),
        "feedback_worktree_changed" => ("会话所在的工作树与这批意见不符。", "确认原会话的工作树后重新准备。"),
        "feedback_unknown" => ("没有找到这批审阅意见的暂存内容。", "重新从 Twiglane 准备送回原任务。"),
        "feedback_already_sent" => ("这批审阅意见已经写入过终端一次。", "不会重复写入；需要再反馈时在 Twiglane 重新准备。"),
        "feedback_send_in_progress" => ("这批审阅意见正在写入终端。", "等这次写入结束后再看结果，不会重复写入。"),
        "feedback_send_uncertain" => ("上次写入的结果未知，这批意见不会再发送。", "复制意见后确认终端是否已收到；不要重复发送，需要新一批时在 Twiglane 重新准备。"),
        "feedback_target_ambiguous" => ("同一个工作树里有多个运行中的会话，无法确定写到哪一个。", "关闭多余会话后重试，或复制意见粘贴到目标终端。"),
        // 这里查不到可写的本地会话：目标 CLI 能不能恢复由界面按适配器能力决定，所以文案不指定
        // 任何按钮，只说回到原任务继续。
        "feedback_session_ended" => ("原会话已经结束，不会自动恢复。", "在原任务中继续运行后再确认发送；也可以直接复制意见粘贴到终端。"),
        "feedback_write_failed" => ("意见没有写入终端，结果未知。", "不要重复发送；复制意见后确认终端是否已收到，需要新一批时在 Twiglane 重新准备。"),
        _ => ("反馈操作没有完成。", "确认会话和工作树状态后重试。"),
    };
    ApiError { code, message: message.into(), action, data_directory: None, remote: None, launch_stage: None }
}

